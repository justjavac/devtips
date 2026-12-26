---
title: Bash 内省实战：BASHPID、调用栈数组与 caller 坑
slug: bash-bashpid-dollar-dollar-bash-source-lineno-caller
summary: 子 shell 里 $$ 仍是主进程号；顶层 FUNCNAME 为空；caller 无参与传参格式不同。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-20'
publishedAt: '2026-09-20'
tags:
- bash
- shell
- git
- debugging
---

本文聚焦 Bash 脚本内省中最常用的几组特殊参数与调用栈工具：`$$` 与 `$BASHPID`、`$!`、`lastpipe`，以及 `FUNCNAME`、`BASH_SOURCE`、`BASH_LINENO` 三个数组与 `caller` 内建命令、`source` 加载行为，在 Bash 5.3.20 与 Git Bash 5.2.26 两个版本上做了交叉实测。

写过后台或管道任务的工程师大多被 `$$` 骗过：为了在子 shell 里记录自己的进程号把 `$$` 写进 pidfile，最后 kill 这个文件杀死的居然是外层主脚本。原因是 Bash 为兼容 POSIX 让 `$$` 在子 shell 里仍展开为顶层主 shell 的 PID，只有 `$BASHPID` 才是当前真实子进程号。同理管道右侧 `read` 或 `while` 默认在子进程里跑，累加的变量在主 shell 纹丝不动。

调用栈数组的陷阱同样反直觉：在脚本最外层直接读 `FUNCNAME`，它不是包含 `main` 的单元素数组而是长度为 0 的空数组，而 `BASH_SOURCE` 与 `BASH_LINENO` 长度都是 1，三者长度在顶层并不相等；只有在函数调用栈内部 `FUNCNAME` 底部才会出现字面量 `main`，此时 `BASH_LINENO` 最后一项却是 `0`。把 `BASH_LINENO` 的每个值都当成脚本文本的合法下标去索引就会算错或取空。

`caller` 命令的输出格式也比常见教程写的微妙：在脚本顶层执行无参 `caller` 输出两段 `0 NULL` 且退出码为 0，而显式写 `caller 0` 在顶层却输出为空且退出码为 1；同一个被顶层直接调用的函数里，无参 `caller` 输出两段而 `caller 0` 输出三段并带 `main` 字样。本文不仅把这些精确格式做成布尔断言，还给出跨文件 `source` 场景下的栈追踪方法与库内定位自身资源目录的可靠写法。

## 操作与核心参数

下面这段 Bash 代码不打印具体 PID 数字而只输出稳定的关系结论：主进程与子 shell、后台 `$!` 的 PID 参数关系，`lastpipe` 与进程替换对循环变量的影响；并打印顶层数组长度、嵌套 `FUNCNAME` 栈、无参 `caller` 与 `caller 0` 的字段数差异以及 `caller 99` 越界行为。

```bash
tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT

if [[ "$$" == "$BASHPID" ]]; then printf 'main $$ == BASHPID: yes\n'; fi
( printf '%s|%s\n' "$$" "$BASHPID" > "$tmpd/sub.txt" )
IFS='|' read -r s_dd s_bp < "$tmpd/sub.txt"
if [[ "$s_dd" == "$$" && "$s_bp" != "$BASHPID" ]]; then
  printf 'subshell keeps $$ and gets its own BASHPID: yes\n'
fi

( sleep 0.05; printf '%s\n' "$BASHPID" > "$tmpd/bg.txt" ) &
bg_pid=$!
wait "$bg_pid"
bg_bp=$(cat "$tmpd/bg.txt")
if [[ "$bg_pid" == "$bg_bp" ]]; then printf 'background $! equals child BASHPID: yes\n'; fi

shopt -u lastpipe
v_off=''
printf '42\n' | read -r v_off
printf 'lastpipe off -> main variable empty after pipe read: %s\n' "$([[ -z "$v_off" ]] && printf yes || printf no)"
if [[ $- != *m* ]]; then
  shopt -s lastpipe
  v_on=''
  printf '42\n' | read -r v_on
  printf 'lastpipe on (monitor off) -> main variable keeps value 42: %s\n' "$([[ "$v_on" == '42' ]] && printf yes || printf no)"
  shopt -u lastpipe
fi
n_keep=0
while IFS= read -r line; do n_keep=$((n_keep + 1)); done < <(printf 'x\ny\n')
printf 'process substitution loop keeps count in main shell: %s\n' "$n_keep"

printf 'top-level lengths FUNCNAME=%s BASH_SOURCE=%s\n' "${#FUNCNAME[@]}" "${#BASH_SOURCE[@]}"
inner_demo() { printf 'nested FUNCNAME: %s | caller words: %s\n' "${FUNCNAME[*]}" "$(wc -w <<< "$(caller 0)")"; }
outer_demo() { inner_demo; }
outer_demo
top_called() {
  printf 'top-called func bare caller words=%s | caller 0 words=%s\n' "$(wc -w <<< "$(caller)")" "$(wc -w <<< "$(caller 0)")"
}
top_called

c99=$(caller 99 2>"$tmpd/c99.err")
c99_rc=$?
printf 'caller 99 beyond stack: rc=%s stdout_empty=%s stderr_file_empty=%s\n' "$c99_rc" "$([[ -z "$c99" ]] && printf yes || printf no)" "$([[ ! -s "$tmpd/c99.err" ]] && printf yes || printf no)"
rm -rf "$tmpd"
exit 0
```

| 实测行为与边界 | 核心语义 | 实测行为与边界 |
|---|---|---|
| `$$` 与 `$BASHPID` 进程号参数 | `$$` 是顶层主 shell PID，`$BASHPID` 是当前进程真实 PID | 主脚本顶层二者相等；子 shell、命令替换与管道段里 `$$` 不变而 `$BASHPID` 变成子进程号 |
| `$!` 最近一次后台启动任务进程号特殊参数 | 外层最近一次以后台方式启动的子 shell 或命令的进程号 | 实测与后台子 shell 内部写出的 `$BASHPID` 完全相等，在外层取值稳定 |
| `shopt -s lastpipe` 选项 | 允许管道最后一个命令段在当前 shell 直接执行的 shopt 选项 | 非交互且 monitor 关闭时生效，末段 read 结果保留且末段 BASHPID 等于主进程 BASHPID |
| `FUNCNAME` 函数调用栈名称数组变量 | 当前函数调用栈各层函数名组成的数组，按从里到外顺序排列 | 脚本顶层长度为 0 且无第 0 项；进入函数后末项为字符串 main |
| `BASH_SOURCE` 栈帧源文件路径数组变量 | 记录各栈帧所在源文件路径的数组，索引与调用栈层级对应 | 顶层长度为 1；source 顶层为 2；函数内与 FUNCNAME 等长 |
| `BASH_LINENO` 与 `$LINENO` | `$LINENO` 是当前执行行号，`BASH_LINENO[i]` 是第 i 层调用点行号 | 顶层 `BASH_LINENO[0]` 为 0；函数内栈底 `main` 对应的末项也是 0，不能盲目拿来索引脚本行 |
| `caller` 调用点位置打印内建命令工具 | 打印调用当前函数的位置，可选传一个整数作为栈帧深度参数 | 无参与传 0 的输出格式和退出码在不同层级下不同；越界返回非 0 |
| `source` 点命令脚本加载内建命令工具 | 在当前 shell 作用域内读取并执行目标脚本文件的命令 | 被加载文件内 `$0` 仍是主脚本路径而 `BASH_SOURCE[0]` 是库文件路径 |

## 跨文件 Shell 库的排障日志与后台任务清理

想象你维护一套由入口脚本加多个共享库组成的 Bash 部署工具：入口脚本 `main.sh` 通过 `source` 加载 `lib/deploy.sh` 与 `lib/util.sh`，中间再启动后台任务并接上若干条处理日志的管道。某天线上任务卡住需要清理后台子进程，同时报错日志里只打印了函数名却不知道这个函数定义在哪个库里、调用点又在哪一行——这正是把 `BASHPID`、`BASH_SOURCE` 与 `BASH_LINENO` 用对之后一次解决的两个运维痛点。

先处理后台与管道计数：后台子 shell 里写 pidfile 时一定写 `$BASHPID` 而不是 `$$`，在外层启动后保存 `$!` 并核对它与子进程写出的号一致，退出清理时 `kill` 这个真实子进程号并 `wait` 回收退出状态，避免留下孤儿进程。统计日志行数时不要把累加器放进普通管道的 `while read` 右侧指望结束后还能读到累加结果——要么开 `shopt -s lastpipe` 且确认当前非交互 monitor 关闭，要么更通用地把循环写成 `done < <(命令)` 的进程替换形式，把循环本体留在当前 shell 里跑。如果读取过程中需要记住最后一行内容，在循环体内部另赋值给汇总变量，因为正常读到 EOF 的那一次失败 `read` 会把循环变量本身清空。

再写一个库文件自带的迷你调用栈打印器：在报错处理函数里遍历 `0` 到 `${#FUNCNAME[@]}-1` 的索引，第 `i` 帧打印函数名 `FUNCNAME[i]` 与定义文件 `BASH_SOURCE[i]`，如果需要调用点位置则取行号 `BASH_LINENO[i]`（先判断大于 0）和调用方文件 `BASH_SOURCE[i+1]`（先判断 `i+1` 小于 `BASH_SOURCE` 长度）。放在被 `source` 的库里时，这套数组天然同时给出库定义文件与主脚本调用文件，比单纯调用 `caller` 更易自己控制格式，也能避免无参与带参 `caller` 输出列数不一致带来的解析混乱。最后提醒库作者定位库旁边的配置模板时一律基于 `${BASH_SOURCE[0]}` 取 `dirname` 再转物理绝对路径，不要基于 `$0`——实测 `source` 场景下 `$0` 指向的是入口主脚本所在目录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
work_win=$(cd "$work" && pwd -W)
self_abs_posix="$(cd "$(dirname "$0")" >/dev/null 2>&1 && pwd)/$(basename "$0")"
mapfile -t self_lines < "$self_abs_posix"

top_fn_len=${#FUNCNAME[@]}
top_fn0=${FUNCNAME[0]-}
top_bs_len=${#BASH_SOURCE[@]}
top_bs0=${BASH_SOURCE[0]-}
top_bl_len=${#BASH_LINENO[@]}
top_bl0=${BASH_LINENO[0]-missing}
top_caller_out=$(caller)
top_dollar=$$
top_bashpid=$BASHPID

inner_f() {
  inner_fn_join="${FUNCNAME[*]}"
  inner_fn_len=${#FUNCNAME[@]}
  inner_bs_len=${#BASH_SOURCE[@]}
  inner_bl_len=${#BASH_LINENO[@]}
  inner_bl0=${BASH_LINENO[0]}
  inner_bl1=${BASH_LINENO[1]}
  inner_last_i=$((inner_bl_len - 1))
  inner_bl_last=${BASH_LINENO[$inner_last_i]}
  inner_cur_ln=$LINENO # cur_line_marker
  inner_bs0=${BASH_SOURCE[0]}
  inner_bs1=${BASH_SOURCE[1]}
}

outer_f() {
  inner_f # call_inner_marker
}
outer_f # call_outer_marker

check_main_pid_vars_equal() {
  [[ "$top_dollar" == "$top_bashpid" ]] || return 1
  [[ "$top_dollar" =~ ^[0-9]+$ ]] || return 1
  [[ "$$" == "$top_bashpid" && "$BASHPID" == "$top_bashpid" ]] || return 1
  [[ $- != *m* ]] || return 1
  return 0
}

check_subshell_and_cmdsubst_pids() {
  ( printf '%s|%s\n' "$$" "$BASHPID" > "$work/sub.txt" )
  local s_dd s_bp cs_dd cs_bp cs_pair
  IFS='|' read -r s_dd s_bp < "$work/sub.txt"
  cs_pair=$(printf '%s|%s' "$$" "$BASHPID")
  IFS='|' read -r cs_dd cs_bp <<< "$cs_pair"
  [[ "$s_dd" == "$top_dollar" && "$s_bp" != "$top_bashpid" ]] || return 1
  [[ "$s_bp" =~ ^[0-9]+$ ]] || return 1
  [[ "$cs_dd" == "$top_dollar" && "$cs_bp" != "$top_bashpid" ]] || return 1
  [[ "$cs_bp" =~ ^[0-9]+$ ]] || return 1
  return 0
}

check_bg_job_bang_matches_bashpid() {
  ( sleep 0.08; printf '%s|%s\n' "$$" "$BASHPID" > "$work/bg.txt" ) &
  local bg_pid=$!
  local wrc=0
  wait "$bg_pid" 2>"$work/wait_err.txt" || wrc=$?
  [[ "$wrc" -eq 0 && ! -s "$work/wait_err.txt" ]] || return 1
  local bg_dd bg_bp
  IFS='|' read -r bg_dd bg_bp < "$work/bg.txt"
  [[ "$bg_pid" == "$bg_bp" ]] || return 1
  [[ "$bg_bp" != "$top_bashpid" && "$bg_dd" == "$top_dollar" ]] || return 1
  return 0
}

check_pipeline_stages_own_pids() {
  shopt -u lastpipe
  if shopt -q lastpipe; then return 1; fi
  printf 'x\n' | { printf '%s\n' "$BASHPID" > "$work/p1.txt"; cat >/dev/null; } | { printf '%s\n' "$BASHPID" > "$work/p2.txt"; cat >/dev/null; }
  local p1 p2
  p1=$(cat "$work/p1.txt")
  p2=$(cat "$work/p2.txt")
  [[ "$p1" =~ ^[0-9]+$ && "$p2" =~ ^[0-9]+$ ]] || return 1
  [[ "$p1" != "$p2" && "$p1" != "$top_bashpid" && "$p2" != "$top_bashpid" ]] || return 1
  return 0
}

check_pipe_loop_lost_vs_process_subst() {
  shopt -u lastpipe
  local count=0 v_pipe='init' count_ps=0 ps_bp=''
  printf 'a\nb\nc\n' | while IFS= read -r line; do count=$((count + 1)); done
  [[ "$count" -eq 0 ]] || return 1
  printf '42\n' | read -r v_pipe
  [[ "$v_pipe" == 'init' ]] || return 1
  local line l_pid
  while IFS= read -r line; do count_ps=$((count_ps + 1)); done < <(printf 'x\ny\n')
  [[ "$count_ps" -eq 2 ]] || return 1
  while IFS= read -r l_pid; do ps_bp=$l_pid; done < <(printf '%s\n' "$BASHPID")
  [[ "$ps_bp" =~ ^[0-9]+$ && "$ps_bp" != "$top_bashpid" ]] || return 1
  return 0
}

check_lastpipe_keeps_var_in_main() {
  [[ $- != *m* ]] || return 1
  shopt -s lastpipe
  shopt -q lastpipe || return 1
  local v_lp='init'
  printf '42\n' | { read -r v_lp; printf '%s\n' "$BASHPID" > "$work/lp_bp.txt"; }
  local lp_bp
  lp_bp=$(cat "$work/lp_bp.txt")
  shopt -u lastpipe
  [[ "$v_lp" == '42' ]] || return 1
  [[ "$lp_bp" == "$BASHPID" ]] || return 1
  if shopt -q lastpipe; then return 1; fi
  return 0
}

check_top_level_stack_arrays() {
  [[ "$top_fn_len" -eq 0 && -z "$top_fn0" ]] || return 1
  [[ "$top_bs_len" -eq 1 && "$top_bs0" == "$0" ]] || return 1
  [[ "$top_bl_len" -eq 1 && "$top_bl0" == '0' ]] || return 1
  [[ "$top_caller_out" == '0 NULL' ]] || return 1
  return 0
}

check_function_stack_and_lineno() {
  [[ "$inner_fn_len" -eq 3 && "$inner_fn_join" == 'inner_f outer_f main' ]] || return 1
  [[ "$inner_bs_len" -eq 3 && "$inner_bl_len" -eq 3 ]] || return 1
  [[ "$inner_bl_last" == '0' ]] || return 1
  [[ "$inner_bs0" == "$0" && "$inner_bs1" == "$0" ]] || return 1
  local bl0_line bl1_line cur_line
  bl0_line=${self_lines[$((inner_bl0 - 1))]}
  bl1_line=${self_lines[$((inner_bl1 - 1))]}
  cur_line=${self_lines[$((inner_cur_ln - 1))]}
  [[ "$bl0_line" == *inner_f* && "$bl0_line" == *call_inner_marker* ]] || return 1
  [[ "$bl1_line" == *outer_f* && "$bl1_line" == *call_outer_marker* ]] || return 1
  [[ "$cur_line" == *cur_line_marker* && "$inner_cur_ln" -ne "$inner_bl0" ]] || return 1
  return 0
}

check_exec_pid_invariance() {
  cat > "$work/exec_child.sh" <<'EOF'
first=$BASHPID
export FIRST_PID_FOR_EXEC="$first"
exec bash -c 'printf "%s|%s\n" "$FIRST_PID_FOR_EXEC" "$BASHPID"'
EOF
  local rc=0 e_first e_second exec_out
  "$BASH" "$work/exec_child.sh" > "$work/exec_out.txt" 2> "$work/exec_err.txt" || rc=$?
  [[ "$rc" -eq 0 && ! -s "$work/exec_err.txt" ]] || return 1
  exec_out=$(cat "$work/exec_out.txt")
  IFS='|' read -r e_first e_second <<< "$exec_out"
  [[ -n "$e_first" && "$e_first" == "$e_second" ]] || return 1
  [[ "$e_first" =~ ^[0-9]+$ ]] || return 1
  return 0
}

check_git_bash52_basic_core_parity() {
  local gb='C:/Program Files/Git/bin/bash.exe'
  cat > "$work/gb_basic_child.sh" <<'EOF'
top_dd=$$
top_bp=$BASHPID
[[ "${BASH_VERSINFO[0]}" -eq 5 && "${BASH_VERSINFO[1]}" -eq 2 ]] || exit 11
[[ "$top_dd" == "$top_bp" ]] || exit 12
sub=$(printf '%s|%s' "$$" "$BASHPID")
IFS='|' read -r s_dd s_bp <<< "$sub"
[[ "$s_dd" == "$top_dd" && "$s_bp" != "$top_bp" ]] || exit 13
( sleep 0.05; printf '%s|%s\n' "$$" "$BASHPID" > bg_child.txt ) &
bgp=$!
wait "$bgp" || exit 14
IFS='|' read -r bg_dd bg_bp < bg_child.txt
[[ "$bgp" == "$bg_bp" && "$bg_bp" != "$top_bp" && "$bg_dd" == "$top_dd" ]] || exit 15
[[ $- != *m* ]] || exit 16
shopt -s lastpipe
v_lp='init'
printf '42\n' | { read -r v_lp; printf '%s\n' "$BASHPID" > lp_last.txt; }
shopt -u lastpipe
lp_pid=$(cat lp_last.txt)
[[ "$v_lp" == '42' && "$lp_pid" == "$top_bp" ]] || exit 17
[[ "${#FUNCNAME[@]}" -eq 0 ]] || exit 18
ib() { printf '%s' "${FUNCNAME[*]}" > fn_child.txt; }
ia() { ib; }
ia
fn_val=$(cat fn_child.txt)
[[ "$fn_val" == 'ib ia main' ]] || exit 19
printf 'gb_ver_52=yes\n'
printf 'gb_main_pid_eq=yes\n'
printf 'gb_sub_pid_split=yes\n'
printf 'gb_bg_bang_eq_bp=yes\n'
printf 'gb_lastpipe_main=yes\n'
printf 'gb_funcname_main_bottom=yes\n'
rm -f bg_child.txt lp_last.txt fn_child.txt
EOF
  ( cd "$work" && "$gb" "$work_win/gb_basic_child.sh" > "$work/gb_out.txt" 2> "$work/gb_err.txt" )
  local rc=$?
  [[ "$rc" -eq 0 && ! -s "$work/gb_err.txt" ]] || return 1
  local got
  got=$(cat "$work/gb_out.txt")
  local expected
  expected=$(printf 'gb_ver_52=yes\ngb_main_pid_eq=yes\ngb_sub_pid_split=yes\ngb_bg_bang_eq_bp=yes\ngb_lastpipe_main=yes\ngb_funcname_main_bottom=yes')
  [[ "$got" == "$expected" ]] || return 1
  return 0
}

keys=(
  main_pid_vars_equal
  subshell_cmdsubst_pid_split
  bg_bang_matches_sub_bashpid
  pipeline_stages_own_pids
  pipe_loop_lost_proc_subst_keeps
  lastpipe_keeps_var_in_main
  top_stack_arrays_shape
  func_stack_and_lineno_targets
  exec_preserves_pid
  git_bash52_basic_parity
)
fns=(
  check_main_pid_vars_equal
  check_subshell_and_cmdsubst_pids
  check_bg_job_bang_matches_bashpid
  check_pipeline_stages_own_pids
  check_pipe_loop_lost_vs_process_subst
  check_lastpipe_keeps_var_in_main
  check_top_level_stack_arrays
  check_function_stack_and_lineno
  check_exec_pid_invariance
  check_git_bash52_basic_core_parity
)

failed=()
for i in "${!keys[@]}"; do
  if ! "${fns[$i]}"; then
    failed+=("${keys[$i]}")
  fi
done
rm -rf "$work"
if [ "${#failed[@]}" -gt 0 ]; then
  for fk in "${failed[@]}"; do
    printf 'FAILED_KEY=%s\n' "$fk" >&2
  done
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
main_pid_vars_equal=true
subshell_cmdsubst_pid_split=true
bg_bang_matches_sub_bashpid=true
pipeline_stages_own_pids=true
pipe_loop_lost_proc_subst_keeps=true
lastpipe_keeps_var_in_main=true
top_stack_arrays_shape=true
func_stack_and_lineno_targets=true
exec_preserves_pid=true
git_bash52_basic_parity=true
```

![Bash 内省实战：BASHPID、调用栈数组与 caller 坑 终端实测输出截图](/images/bash-bashpid-dollar-dollar-bash-source-lineno-caller-output.png)

基础脚本的前三项把进程号铁三角钉死。`main_pid_vars_equal=true` 验证在脚本主进程顶层 `$$` 与 `$BASHPID` 完全相等、都是纯数字 PID，进入顶层调用的检查函数后依然相等，同时确认当前非交互脚本没有开启 job control（`$-` 中无 `m`，monitor 关闭）。`subshell_cmdsubst_pid_split=true` 验证了同步子 shell `( ... )` 与命令替换 `$( ... )` 的内部表现：子 shell 里写出的 `$$` 等于外层主 shell 的 PID，而 `$BASHPID` 变成了另一个不同的数字 PID；命令替换内部同样如此。原因就是 Bash 为 POSIX 兼容把 `$$` 固定为顶层 shell PID，只有 `$BASHPID` 跟随 fork 后的真实进程变化——因此在子 shell 里写 `echo $$` 到 pidfile 记下的其实是父进程号，外部按这个号 kill 会误杀主脚本。`bg_bang_matches_sub_bashpid=true` 验证后台铁三角关系：后台子 shell `( ... ) &` 启动后保存 `$!` 到 `bg_pid`，子 shell 内部写出自己的 `$$` 与 `$BASHPID` 后 `wait` 正常结束（返回码 0 且 wait 错误文件为空），文件里读出的 `$BASHPID` 与 `bg_pid` 逐字相等，同时这个后台 `BASHPID` 不等于主 shell PID、而文件里 `$$` 依然等于主 shell PID。一句话记牢：子进程里记录自身真实 PID 用 `$BASHPID`，父进程拿到刚启动的后台进程号用 `$!`，二者天然相等。

管道三剑客解释了为什么循环变量会丢以及怎么救。`pipeline_stages_own_pids=true` 在显式关闭 `lastpipe` 后让两个管道段各把自己的 `$BASHPID` 写进临时文件，读回发现两个 PID 都是数字、彼此不同且都不等于主 shell `$BASHPID`，`shopt -q lastpipe` 返回非 0 确认选项确实关闭——默认管道每个段都在独立 fork 的子进程里跑。`pipe_loop_lost_proc_subst_keeps=true` 把后果直接测了出来：把三行文本管道喂给右侧 `while` 循环累加 `count`，循环结束后主 shell 的 `count` 依然是 `0`；同理先设哨兵 `v_pipe` 为字符串 `init`，执行 `printf '42\n' | read -r v_pipe` 后主 shell 里的 `v_pipe` 仍然是 `init` 原封不动（`read` 只改了管道右侧子进程内的副本）。换成进程替换写法 `while ...; done < <(printf ...)` 后，`count_ps` 正常累加到 `2` 保留在主 shell 中；同时进程替换右侧 `< <(...)` 里的 `printf` 仍运行在子进程里（循环读到的 `$BASHPID` 字符串不等于主进程 PID），形成「循环变量留在主 shell、生产者代码在子进程」的清晰分工。脚本里读取循环额外把读到的值赋给独立汇总变量，是因为实测若循环体不写累加只用空语句冒号，循环结束后被 `read` 的变量会在 EOF 空读时被清成空串。`lastpipe_keeps_var_in_main=true` 则验证官方内置开关的威力：在非交互 monitor 关闭前提下 `shopt -s lastpipe`，同样 `printf` 接 `{ read ...; }` 后 `$v_lp` 在主 shell 里变成了 `'42'`，而且大括号内记录的 `$BASHPID` 等于主 shell 的 `$BASHPID`——管道最后一个段没有 fork 子进程而是直接在当前 shell 执行；`shopt -u` 关掉后选项查询再次为假。

栈数组与行号三组证据纠正了网上最常见的「顶层 FUNCNAME 是 main」误传。`top_stack_arrays_shape=true` 的采样值都在脚本最外层直接读取：顶层 `${#FUNCNAME[@]}` 是 `0`，`FUNCNAME[0]` 取默认空值也是空串，而 `BASH_SOURCE` 长度是 `1` 且 `BASH_SOURCE[0]` 等于 `$0` 原样字符串，`BASH_LINENO` 长度也是 `1` 且 `BASH_LINENO[0]` 为 `0`，顶层无参 `caller` 输出精确字符串 `0 NULL`。这意味着在顶层写按 `FUNCNAME` 长度遍历 `BASH_SOURCE` 的循环会一帧都跑不到。`func_stack_and_lineno_targets=true` 对比函数内的栈（该采样由顶层直接调用 `outer_f` 触发）：`inner_f` 里读到的 `FUNCNAME` 拼接串精确是 `inner_f outer_f main`（长度为 3，`main` 只在这种函数被调用时的栈底帧里出现），`BASH_SOURCE` 与 `BASH_LINENO` 长度也都是 `3`（函数内部三者等长！），而 `BASH_LINENO` 的最后一项 `0` 说明最底层 `main` 帧没有调用行号，拿它减一索引脚本行数组会越界得到空串。脚本用 `mapfile` 预读自身文件行数组验证行号指向：`BASH_LINENO[0]` 指向的那行原文恰好是 `outer_f` 里调用 `inner_f` 的带标记行，`BASH_LINENO[1]` 指向的那行原文恰好是顶层调用 `outer_f` 的带标记行，而 `$LINENO` 指向的是 `inner_f` 函数体内当前正在执行的那一行，与 `BASH_LINENO[0]` 数值不同。一句话总结坐标系：`$LINENO` 管当前行，`BASH_LINENO[0]` 管上一层调用当前函数的语句所在行。

基础最后两项验证进程替换语义与跨版本一致性。`exec_preserves_pid=true` 在子脚本里先把当前 `$BASHPID` 存进导出环境变量，再执行 `exec bash -c ...` 输出新进程的 `$BASHPID`：子进程正常退出码为 0、错误文件为空，前后两个 PID 字符串完全相等。`exec` 直接用新程序替换当前进程映像而不 fork 新进程，所以 PID 保持不变（这也是容器入口脚本用 exec 交接主进程身份的底层原因）。`git_bash52_basic_parity=true` 用显式路径调用本机 `C:/Program Files/Git/bin/bash.exe` 子进程复核核心用例：子脚本自检 `BASH_VERSINFO` 主版本 5、次版本 2 后执行六项断言——主进程 `$$` 等于 `$BASHPID`、子 shell `$$` 保持而 `$BASHPID` 变化、后台 `$!` 等于子 shell `$BASHPID` 且 `$$` 不变、`lastpipe` 下末段变量保留且 PID 属于主进程、顶层 `FUNCNAME` 长度为 0、两层函数嵌套内 `FUNCNAME` 拼接为 `ib ia main`；子进程退出码为 0、stderr 重定向文件大小为 0，父脚本逐行比对 6 行固定标记输出全部相等。这说明本篇基础结论在 runner 的 Bash 5.3.20 与 Git Bash 5.2.26 上完全一致。

## 常见报错与排查对照

Bash 内省与进程控制 rarely 报一条现成的「内省错误」，更多时候表现为脚本逻辑静默跑偏：PID 杀错进程、变量加完变空、行号对不上代码或清理钩子没执行。下表把八类最常见的现象、触发根因与可操作的修复办法按实测行为整理成对照，方便你快速判断该换变量、开选项还是改子进程测试方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| kill pidfile 杀掉了主脚本或找不到子进程 | 在子 shell 或后台子 shell 内用 $$ 写入 pidfile，记到的是外层主 shell PID | 子进程内部改写 $BASHPID，外层启动后台任务时直接用 $! 获取并核对一致 |
| 管道循环结束后统计变量仍是 0 | 管道右侧循环段在子 shell 执行，变量修改随子进程退出而消失 | 改用 < <(命令) 进程替换把循环放主 shell，或在非交互 monitor 关闭时开启 lastpipe |
| 顶层读 FUNCNAME[0] 拿不到 main 字符串 | 脚本全局顶层 FUNCNAME 是长度 0 的空数组，main 只在函数调用栈内出现 | 判断是否在函数内用 ${#FUNCNAME[@]} 是否大于 0，顶层路径用 BASH_SOURCE[0] |
| 用 BASH_LINENO 末尾值索引文件取到空行 | 函数内 BASH_LINENO 最末帧对应全局调用上下文，数值为 0 | 使用前判断行号大于 0，或遍历时跳过末尾帧；行号减一前先确认它是合法正整数 |
| 解析 caller 输出字段数时多列或少列 | 无参 caller 与 caller 0 分支格式不同，函数内调用位置与全局调用位置列数也不同 | 解析时只取首列行号和末列文件路径，中间列按字段数 2 或 3 分支处理 |
| set -e 测试块没有按预期中止函数 | 函数整体放在 if 或逻辑或条件列表中执行时，Bash 会抑制函数体内的 errexit 行为 | 测试 set -e 时放到独立子 bash 脚本里运行并检查子进程退出码与重定向文件 |
| source 库文件里读 $0 找配置找不到 | 被 source 文件内 $0 仍是主入口脚本路径，不指向库文件自身目录 | 改用 ${BASH_SOURCE[0]} 的 dirname 并 cd 后 pwd 规范化出库的绝对目录 |
| 子 shell 或子脚本错误把主脚本 stderr 弄脏 | 预期的 set -u 未绑定变量或除零报错直接打印到了脚本标准错误流 | 用临时文件或 2>文件接住 stderr 检查非空，只在最后统一输出干净的 10 行断言标记 |

## caller 精确格式与 source 跨文件栈追踪

进阶脚本聚焦调用栈与文件加载协议：实测无参 `caller` 与 `caller 0`、`caller 1` 在顶层、顶层直调函数和嵌套函数内的字段数与退出码，验证按首尾列解析的兼容解析器；通过真实主脚本与库文件实测 `source` 下各栈数组与 `$0` 的关系，对比自定义栈打印器与 `caller` 的结果，并在 Git Bash 5.2.26 下复核。

```bash
set +e
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
work_win=$(cd "$work" && pwd -W)
self_abs_posix="$(cd "$(dirname "$0")" >/dev/null 2>&1 && pwd)/$(basename "$0")"
mapfile -t self_lines < "$self_abs_posix"

top_caller_plain=$(caller)
top_caller_plain_rc=$?
top_caller_0=$(caller 0)
top_caller_0_rc=$?
top_caller_1=$(caller 1)
top_caller_1_rc=$?
sub_caller_plain=$( (caller) 2>"$work/sc_err.txt" )
sub_caller_plain_rc=$?

parse_caller_fields() {
  local txt=$1
  local words
  read -r -a words <<< "$txt"
  local nf=${#words[@]}
  local last_i=$((nf - 1))
  local first=${words[0]}
  local file=${words[$last_i]}
  local fn='GLOBAL'
  if [ "$nf" -ge 3 ]; then fn=${words[1]}; fi
  printf '%s|%s|%s' "$first" "$fn" "$file"
}

f_direct() {
  direct_bl0=${BASH_LINENO[0]}
  direct_bs1=${BASH_SOURCE[1]}
  direct_fn_join="${FUNCNAME[*]}"
  direct_c_plain=$(caller)
  direct_c0=$(caller 0)
  direct_c1=$(caller 1)
  direct_c1_rc=$?
}

adv_f2() {
  adv_bl0=${BASH_LINENO[0]}
  adv_bl1=${BASH_LINENO[1]}
  adv_bs0=${BASH_SOURCE[0]}
  adv_fn1=${FUNCNAME[1]}
  adv_fn2=${FUNCNAME[2]}
  adv_c0=$(caller 0)
  adv_c1=$(caller 1)
  adv_c99='nonempty'
  adv_c99=$(caller 99 2>"$work/c99_err.txt")
  adv_c99_rc=$?
}

adv_f1() {
  adv_f2 # adv_f2_in_f1_marker
}

tr_f3() {
  tr_fn0=${FUNCNAME[0]-}
  tr_fn1=${FUNCNAME[1]-}
  tr_fn2=${FUNCNAME[2]-}
  tr_fn3=${FUNCNAME[3]-}
  tr_fn_len=${#FUNCNAME[@]}
  tr_bs_len=${#BASH_SOURCE[@]}
  tr_bl_len=${#BASH_LINENO[@]}
  tr_bl_last_idx=$((tr_bl_len - 1))
  tr_bl_last=${BASH_LINENO[$tr_bl_last_idx]}
  tr_bl0=${BASH_LINENO[0]}
  tr_bl1=${BASH_LINENO[1]}
  tr_c0=$(caller 0)
  tr_c1=$(caller 1)
  tr_fns_join=$(IFS='|'; printf '%s' "${FUNCNAME[*]}")
}

tr_f2() {
  tr_f3 # tr_f3_in_tr_f2_marker
}

tr_f1() {
  tr_f2 # tr_f2_in_tr_f1_marker
}

f_direct # f_direct_call_site
adv_f1 # adv_f1_top_marker
tr_f1 # tr_f1_top_marker

check_caller_top_noarg_vs_explicit_arg() {
  [[ "$top_caller_plain" == '0 NULL' && "$top_caller_plain_rc" -eq 0 ]] || return 1
  [[ -z "$top_caller_0" && "$top_caller_0_rc" -eq 1 ]] || return 1
  [[ -z "$top_caller_1" && "$top_caller_1_rc" -eq 1 ]] || return 1
  [[ "$sub_caller_plain" == '0 NULL' && "$sub_caller_plain_rc" -eq 0 && ! -s "$work/sc_err.txt" ]] || return 1
  return 0
}

check_caller_top_called_func_noarg_vs_arg0() {
  [[ "$direct_fn_join" == 'f_direct main' ]] || return 1
  local wp w0 w1
  read -r -a wp <<< "$direct_c_plain"
  read -r -a w0 <<< "$direct_c0"
  [[ "${#wp[@]}" -eq 2 && "${wp[0]}" == "$direct_bl0" && "${wp[1]}" == "$direct_bs1" ]] || return 1
  [[ "${#w0[@]}" -eq 3 && "${w0[0]}" == "$direct_bl0" && "${w0[1]}" == 'main' && "${w0[2]}" == "$direct_bs1" ]] || return 1
  [[ -z "$direct_c1" && "$direct_c1_rc" -eq 1 ]] || return 1
  local line_text=${self_lines[$((direct_bl0 - 1))]}
  [[ "$line_text" == *f_direct_call_site* ]] || return 1
  return 0
}

check_caller_nested_arg0_arg1_and_beyond() {
  local w0 w1
  read -r -a w0 <<< "$adv_c0"
  read -r -a w1 <<< "$adv_c1"
  [[ "${#w0[@]}" -eq 3 && "${w0[0]}" == "$adv_bl0" && "${w0[1]}" == 'adv_f1' && "${w0[2]}" == "$adv_bs0" ]] || return 1
  [[ "${#w1[@]}" -eq 3 && "${w1[0]}" == "$adv_bl1" && "${w1[1]}" == 'main' && "${w1[2]}" == "$adv_bs0" ]] || return 1
  [[ "$adv_fn1" == 'adv_f1' && "$adv_fn2" == 'main' ]] || return 1
  local t0=${self_lines[$((adv_bl0 - 1))]}
  local t1=${self_lines[$((adv_bl1 - 1))]}
  [[ "$t0" == *adv_f2_in_f1_marker* && "$t1" == *adv_f1_top_marker* ]] || return 1
  [[ "$adv_c99_rc" -eq 1 && -z "$adv_c99" && ! -s "$work/c99_err.txt" ]] || return 1
  return 0
}

check_caller_positional_parse_rule() {
  local p_plain p_c0 p_c1
  p_plain=$(parse_caller_fields "$direct_c_plain")
  p_c0=$(parse_caller_fields "$direct_c0")
  p_c1=$(parse_caller_fields "$adv_c0")
  [[ "$p_plain" == "$direct_bl0|GLOBAL|$direct_bs1" ]] || return 1
  [[ "$p_c0" == "$direct_bl0|main|$direct_bs1" ]] || return 1
  [[ "$p_c1" == "$adv_bl0|adv_f1|$adv_bs0" ]] || return 1
  return 0
}

check_source_top_level_arrays_and_lineno() {
  cat > "$work/lib_top.sh" <<'EOF'
src_cur_ln=$LINENO # lib_lineno_probe
{
  printf '%s\n' "${BASH_SOURCE[0]}"
  printf '%s\n' "${BASH_SOURCE[1]}"
  printf '%s\n' "${#BASH_SOURCE[@]}"
  printf '%s\n' "${#FUNCNAME[@]}"
  printf '%s\n' "${#BASH_LINENO[@]}"
  printf '%s\n' "${BASH_LINENO[0]-missing}"
  printf '%s\n' "$0"
  printf '%s\n' "$src_cur_ln"
} > "$LIB_TOP_OUT"
EOF
  cat > "$work/main_top.sh" <<'EOF'
#!/usr/bin/env bash
source "$SRC_LIB_WIN"
EOF
  local main_win="$work_win/main_top.sh"
  local lib_win="$work_win/lib_top.sh"
  SRC_LIB_WIN="$lib_win" LIB_TOP_OUT="$work/lib_top_info.txt" "$BASH" "$main_win" > "$work/mt_stdout.txt" 2> "$work/mt_stderr.txt"
  local rc=$?
  [[ "$rc" -eq 0 && ! -s "$work/mt_stderr.txt" && ! -s "$work/mt_stdout.txt" ]] || return 1
  local v
  mapfile -t v < "$work/lib_top_info.txt"
  [[ "${#v[@]}" -eq 8 ]] || return 1
  [[ "${v[0]}" == "$lib_win" && "${v[1]}" == "$main_win" ]] || return 1
  [[ "${v[2]}" == '2' && "${v[3]}" == '0' && "${v[4]}" == '2' ]] || return 1
  [[ "${v[6]}" == "$main_win" && "${v[6]}" != "${v[0]}" ]] || return 1
  mapfile -t mlines < "$main_win"
  mapfile -t llines < "$lib_win"
  local bl0=${v[5]} lline=${v[7]}
  [[ "$bl0" =~ ^[0-9]+$ && "$lline" =~ ^[0-9]+$ ]] || return 1
  local msrc=${mlines[$((bl0 - 1))]}
  local lcur=${llines[$((lline - 1))]}
  [[ "$msrc" == *source* && "$msrc" == *SRC_LIB_WIN* ]] || return 1
  [[ "$lcur" == *lib_lineno_probe* ]] || return 1
  return 0
}

check_sourced_func_definition_vs_caller_files() {
  cat > "$work/lib_fn.sh" <<'EOF'
lib_inner() {
  {
    printf '%s\n' "${#FUNCNAME[@]}"
    printf '%s\n' "${FUNCNAME[0]-}"
    printf '%s\n' "${FUNCNAME[1]-}"
    printf '%s\n' "${FUNCNAME[2]-}"
    printf '%s\n' "${BASH_SOURCE[0]-}"
    printf '%s\n' "${BASH_SOURCE[1]-}"
    printf '%s\n' "${BASH_SOURCE[2]-}"
    printf '%s\n' "${BASH_LINENO[0]-}"
    printf '%s\n' "${BASH_LINENO[1]-}"
    printf '%s\n' "${#BASH_LINENO[@]}"
    printf '%s\n' "${#BASH_SOURCE[@]}"
  } > "$LIB_FN_OUT"
}
lib_outer() {
  lib_inner # lib_inner_in_outer_marker
}
EOF
  cat > "$work/main_call.sh" <<'EOF'
#!/usr/bin/env bash
source "$SRC_LIB_WIN"
lib_outer # lib_outer_in_main_marker
EOF
  local main_win="$work_win/main_call.sh"
  local lib_win="$work_win/lib_fn.sh"
  SRC_LIB_WIN="$lib_win" LIB_FN_OUT="$work/lib_fn_info.txt" "$BASH" "$main_win" > "$work/mc_stdout.txt" 2> "$work/mc_stderr.txt"
  local rc=$?
  [[ "$rc" -eq 0 && ! -s "$work/mc_stderr.txt" && ! -s "$work/mc_stdout.txt" ]] || return 1
  local v
  mapfile -t v < "$work/lib_fn_info.txt"
  [[ "${#v[@]}" -eq 11 ]] || return 1
  [[ "${v[0]}" == '3' && "${v[1]}" == 'lib_inner' && "${v[2]}" == 'lib_outer' && "${v[3]}" == 'main' ]] || return 1
  [[ "${v[4]}" == "$lib_win" && "${v[5]}" == "$lib_win" && "${v[6]}" == "$main_win" ]] || return 1
  [[ "${v[9]}" == '3' && "${v[10]}" == '3' ]] || return 1
  mapfile -t mlines < "$main_win"
  mapfile -t llines < "$lib_win"
  local t0=${llines[$((v[7] - 1))]}
  local t1=${mlines[$((v[8] - 1))]}
  [[ "$t0" == *lib_inner_in_outer_marker* && "$t1" == *lib_outer_in_main_marker* ]] || return 1
  return 0
}

check_mini_tracer_matches_caller() {
  [[ "$tr_fn_len" -eq 4 && "$tr_bs_len" -eq 4 && "$tr_bl_len" -eq 4 ]] || return 1
  [[ "$tr_fn0" == 'tr_f3' && "$tr_fn1" == 'tr_f2' && "$tr_fn2" == 'tr_f1' && "$tr_fn3" == 'main' ]] || return 1
  [[ "$tr_fns_join" == 'tr_f3|tr_f2|tr_f1|main' && "$tr_bl_last" == '0' ]] || return 1
  local w0 w1
  read -r -a w0 <<< "$tr_c0"
  read -r -a w1 <<< "$tr_c1"
  [[ "${w0[0]}" == "$tr_bl0" && "${w0[1]}" == 'tr_f2' ]] || return 1
  [[ "${w1[0]}" == "$tr_bl1" && "${w1[1]}" == 'tr_f1' ]] || return 1
  local t2line=${self_lines[$((tr_bl0 - 1))]}
  local t1line=${self_lines[$((tr_bl1 - 1))]}
  [[ "$t2line" == *tr_f3_in_tr_f2_marker* && "$t1line" == *tr_f2_in_tr_f1_marker* ]] || return 1
  return 0
}

check_bash_source_resource_dir_vs_dollar_zero() {
  mkdir -p "$work/pkg_res"
  printf 'PAYLOAD_42\n' > "$work/pkg_res/data.txt"
  cat > "$work/pkg_res/lib_res.sh" <<'EOF'
dir_bs=$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -W)
dir_z=$(cd "$(dirname "$0")" >/dev/null 2>&1 && pwd -W)
bs_base=$(basename "$dir_bs")
content=''
if [ -f "$dir_bs/data.txt" ]; then
  content=$(tr -d '\r' < "$dir_bs/data.txt")
fi
zero_has=0
if [ -f "$dir_z/data.txt" ]; then
  zero_has=1
fi
printf '%s|%s|%s|%s\n' "$bs_base" "$content" "$zero_has" "$([ "$dir_bs" = "$dir_z" ] && printf SAME || printf DIFF)" > "$RES_INFO_OUT"
EOF
  cat > "$work/main_res.sh" <<'EOF'
#!/usr/bin/env bash
source "$RES_LIB_WIN"
EOF
  local res_win="$work_win/pkg_res/lib_res.sh"
  local main_win="$work_win/main_res.sh"
  RES_LIB_WIN="$res_win" RES_INFO_OUT="$work/res_info.txt" "$BASH" "$main_win" > "$work/mr_out.txt" 2> "$work/mr_err.txt"
  local rc=$?
  [[ "$rc" -eq 0 && ! -s "$work/mr_err.txt" && ! -s "$work/mr_out.txt" ]] || return 1
  local got expected
  got=$(tr -d '\r' < "$work/res_info.txt")
  expected='pkg_res|PAYLOAD_42|0|DIFF'
  [[ "$got" == "$expected" ]] || return 1
  return 0
}

check_err_tests_stderr_contained() {
  cat > "$work/nu_child.sh" <<'EOF'
set -u
printf '%s\n' "${BF_CHILD_UNSET_VAR}"
EOF
  cat > "$work/se_on_child.sh" <<'EOF'
set -e
false
printf 'AFTER_MARKER\n'
EOF
  cat > "$work/se_off_child.sh" <<'EOF'
set +e
false
printf 'AFTER_MARKER\n'
EOF
  cat > "$work/ar_child.sh" <<'EOF'
(( 10 / 0 ))
EOF
  local nu_rc=0 se_on_rc=0 se_off_rc=0 ar_rc=0
  "$BASH" "$work/nu_child.sh" > "$work/nu_o.txt" 2> "$work/nu_e.txt" || nu_rc=$?
  "$BASH" "$work/se_on_child.sh" > "$work/se_on_o.txt" 2> "$work/se_on_e.txt" || se_on_rc=$?
  "$BASH" "$work/se_off_child.sh" > "$work/se_off_o.txt" 2> "$work/se_off_e.txt" || se_off_rc=$?
  "$BASH" "$work/ar_child.sh" > "$work/ar_o.txt" 2> "$work/ar_e.txt" || ar_rc=$?
  [[ "$nu_rc" -ne 0 && ! -s "$work/nu_o.txt" && -s "$work/nu_e.txt" ]] || return 1
  [[ "$se_on_rc" -ne 0 && ! -s "$work/se_on_o.txt" ]] || return 1
  [[ "$se_off_rc" -eq 0 && "$(tr -d '\r' < "$work/se_off_o.txt")" == 'AFTER_MARKER' ]] || return 1
  [[ "$ar_rc" -ne 0 && ! -s "$work/ar_o.txt" && -s "$work/ar_e.txt" ]] || return 1
  return 0
}

check_git_bash52_adv_caller_source_parity() {
  local gb='C:/Program Files/Git/bin/bash.exe'
  cat > "$work/gb_adv_lib.sh" <<'EOF'
{
  printf '%s\n' "${BASH_SOURCE[0]}"
  printf '%s\n' "${BASH_SOURCE[1]}"
  printf '%s\n' "${BASH_LINENO[0]}"
  printf '%s\n' "${#FUNCNAME[@]}"
} > gb_src_top.txt
gb_lib_fn() {
  printf '%s\n' "${FUNCNAME[*]}" > gb_fn_call.txt
}
EOF
  cat > "$work/gb_adv_child.sh" <<'EOF'
#!/usr/bin/env bash
[[ "${BASH_VERSINFO[0]}" -eq 5 && "${BASH_VERSINFO[1]}" -eq 2 ]] || exit 21
top_fn_len=${#FUNCNAME[@]}
top_bl0=${BASH_LINENO[0]}
top_c=$(caller)
top_c0=$(caller 0)
[[ "$top_fn_len" -eq 0 && "$top_bl0" == '0' && "$top_c" == '0 NULL' && -z "$top_c0" ]] || exit 22
fd() {
  printf '%s\n' "$(caller)" > c_direct_plain.txt
  printf '%s\n' "$(caller 0)" > c_direct_0.txt
}
fd
read -r -a dp < c_direct_plain.txt
read -r -a d0 < c_direct_0.txt
[[ "${#dp[@]}" -eq 2 && "${#d0[@]}" -eq 3 && "${d0[1]}" == 'main' ]] || exit 23
outer_g() { inner_g; }
inner_g() { printf '%s\n' "$(caller 0)" > c_nested.txt; }
outer_g
read -r -a n_words < c_nested.txt
[[ "${#n_words[@]}" -eq 3 && "${n_words[1]}" == 'outer_g' ]] || exit 24
gb_self_win=$(cygpath -m "$0")
gb_self_dir=${gb_self_win%/*}
export GB_LIB_WIN="$gb_self_dir/gb_adv_lib.sh"
source "$GB_LIB_WIN"
gb_lib_fn
src_bs0=$(sed -n '1p' gb_src_top.txt)
src_bs1=$(sed -n '2p' gb_src_top.txt)
src_bl0=$(sed -n '3p' gb_src_top.txt)
src_fnlen=$(sed -n '4p' gb_src_top.txt)
[[ "$src_bs0" == "$GB_LIB_WIN" && "$src_fnlen" == '0' ]] || exit 25
[[ "$src_bs1" == "$gb_self_win" && "$src_bl0" =~ ^[0-9]+$ ]] || exit 26
mapfile -t slines < "$0"
src_line_txt=${slines[$((src_bl0 - 1))]}
[[ "$src_line_txt" == *source* && "$src_line_txt" == *GB_LIB_WIN* ]] || exit 28
fn_called=$(cat gb_fn_call.txt)
[[ "$fn_called" == 'gb_lib_fn main' ]] || exit 27
printf 'gb52_top_caller_null_and_arg0_empty=yes\n'
printf 'gb52_top_func_plain_vs_arg0=yes\n'
printf 'gb52_nested_caller_3f=yes\n'
printf 'gb52_source_bs_and_line_text=yes\n'
printf 'gb52_source_funcname_zero=yes\n'
printf 'gb52_lib_func_stacks=yes\n'
rm -f c_direct_plain.txt c_direct_0.txt c_nested.txt gb_src_top.txt gb_fn_call.txt
EOF
  ( cd "$work" && "$gb" "$work_win/gb_adv_child.sh" > "$work/gba_out.txt" 2> "$work/gba_err.txt" )
  local rc=$?
  [[ "$rc" -eq 0 && ! -s "$work/gba_err.txt" ]] || return 1
  local got expected
  got=$(cat "$work/gba_out.txt")
  expected=$(printf 'gb52_top_caller_null_and_arg0_empty=yes\ngb52_top_func_plain_vs_arg0=yes\ngb52_nested_caller_3f=yes\ngb52_source_bs_and_line_text=yes\ngb52_source_funcname_zero=yes\ngb52_lib_func_stacks=yes')
  [[ "$got" == "$expected" ]] || return 1
  return 0
}

keys=(
  caller_top_noarg_vs_arg_rc
  caller_top_func_plain_vs_arg0
  caller_nested_arg0_arg1_beyond
  caller_positional_parse_rule
  source_top_arrays_and_lineno
  sourced_func_bs_def_vs_call
  mini_tracer_matches_caller
  resource_dir_bs_source_vs_zero
  err_tests_stderr_contained
  git_bash52_adv_parity
)
fns=(
  check_caller_top_noarg_vs_explicit_arg
  check_caller_top_called_func_noarg_vs_arg0
  check_caller_nested_arg0_arg1_and_beyond
  check_caller_positional_parse_rule
  check_source_top_level_arrays_and_lineno
  check_sourced_func_definition_vs_caller_files
  check_mini_tracer_matches_caller
  check_bash_source_resource_dir_vs_dollar_zero
  check_err_tests_stderr_contained
  check_git_bash52_adv_caller_source_parity
)

failed=()
for i in "${!keys[@]}"; do
  if ! "${fns[$i]}"; then
    failed+=("${keys[$i]}")
  fi
done
rm -rf "$work"
if [ "${#failed[@]}" -gt 0 ]; then
  for fk in "${failed[@]}"; do
    printf 'FAILED_KEY=%s\n' "$fk" >&2
  done
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
caller_top_noarg_vs_arg_rc=true
caller_top_func_plain_vs_arg0=true
caller_nested_arg0_arg1_beyond=true
caller_positional_parse_rule=true
source_top_arrays_and_lineno=true
sourced_func_bs_def_vs_call=true
mini_tracer_matches_caller=true
resource_dir_bs_source_vs_zero=true
err_tests_stderr_contained=true
git_bash52_adv_parity=true
```

最颠覆常识的发现来自 `caller` 的无参与带参差异。`caller_top_noarg_vs_arg_rc=true` 在脚本顶层采样确认：执行无参 `caller` 得到字符串 `0 NULL` 且退出码为 `0`；而显式执行 `caller 0` 得到的是空字符串且退出码为 `1`，`caller 1` 在顶层同样输出为空且退出码为 `1`；在顶层子 shell `( caller )` 里跑无参 `caller` 依然得到 `0 NULL`、退出码为 `0` 且重定向 stderr 文件为空。也就是说在 Bash 里「无参 `caller`」与「`caller 0`」并不是简单完全等价的别名，尤其在脚本全局作用域内两者返回结果与退出码截然相反（这些行为在 5.3.20 和 5.2.26 上都已核实）。`caller_top_func_plain_vs_arg0=true` 进一步对比同一个由顶层直接调用的函数 `f_direct`（内部 `FUNCNAME` 拼接为 `f_direct main`）：在函数内运行无参 `caller` 得到两段 `行号 文件路径`，首段行号等于 `BASH_LINENO[0]` 且对应脚本行原文包含顶层调用标记 `f_direct_call_site`，末段文件路径等于 `BASH_SOURCE[1]`；但在同一函数内运行 `caller 0` 却得到三段 `行号 main 文件路径`（第二段明确出现 `main`）！而函数内 `caller 1` 因已越过栈底上下文而返回空字符串、退出码为 `1`。`caller_nested_arg0_arg1_beyond=true` 验证两层嵌套 `adv_f1 -> adv_f2` 内的情况：在 `adv_f2` 里 `caller 0` 输出 3 段且函数名是 `adv_f1`、行号对应 `adv_f2` 调用点行文本标记，`caller 1` 输出 3 段且中间名字是 `main`、行号对应顶层调用 `adv_f1` 的行文本标记（与 `FUNCNAME[2]` 为 `main` 一致）；越界查询 `caller 99` 退出码精确为 `1`、标准输出为空、stderr 文件字节数为 `0`。`caller_positional_parse_rule=true` 展示了稳健解析策略：按空白分词后永远只信任首元素 `words[0]` 作为行号、末元素作为文件路径（最后一列下标用元素个数减一算出），仅当字段数大于等于 3 时才把第二列当函数名，否则回退到我们自定义的 `GLOBAL` 标签。实测三种样本分别解析成首段数字、标签 `GLOBAL` 配路径（对应无参 caller 两段输出），首段数字、`main` 配路径（对应同一点的 `caller 0` 三段输出）以及数字、`adv_f1` 配路径，全部与预期完全相等。注意这里的 `GLOBAL` 是解析器自定义占位标签，Bash 自身并没有在输出里打印它；另外这种空格分词只适合不含空格的沙盒路径，含空格文件路径下 `caller` 本身也没有做 shell 引号转义，解析需额外谨慎。

`source` 顶层的三数组关系在 `source_top_arrays_and_lineno=true` 中通过真实文件加载测得（主脚本第 2 行执行 `source` 加载临时库文件，库内把各值按固定顺序写入结果文件供父脚本读取）：被加载库文件里 `BASH_SOURCE[0]` 精确等于传给 `source` 的路径字符串，`BASH_SOURCE[1]` 等于主脚本路径，且 `BASH_SOURCE` 长度是 `2`；`BASH_LINENO` 长度同样是 `2` 而 `BASH_LINENO[0]` 的值指向主脚本里 `source` 语句所在的那一行（父脚本回读主脚本该下标减一的行文本，确认同时含 `source` 与变量名标记）；与此同时 `FUNCNAME` 的长度依然是 `0`——source 不会在 `FUNCNAME` 里压入一个 `source` 函数帧，它只扩充了 `BASH_SOURCE` 与 `BASH_LINENO`！库内的 `$0` 依然等于主脚本路径而不等于 `BASH_SOURCE[0]`，证明 `source` 时 `$0` 没有被替换；库内的 `$LINENO` 则是相对于库文件自身的行号（回读库文件对应行确认是带 `lib_lineno_probe` 标记的第 1 行代码）。这解释了一个很容易漏算的现象：在 `source` 文件顶层同时出现 `FUNCNAME` 长度为 0 而 `BASH_SOURCE` 长度为 2 的情况，所以跨文件栈工具绝不能用 `FUNCNAME` 一个数组的长度去硬套另外两个数组。

函数从库中定义、从主脚本调用的跨文件场景由 `sourced_func_bs_def_vs_call=true` 拆解清楚。库文件 `lib_fn.sh` 定义了 `lib_outer` 和 `lib_inner`（`lib_outer` 调用 `lib_inner`），主脚本 source 该库后调用 `lib_outer`。在 `lib_inner` 内采样：`FUNCNAME` 长度为 `3`，前三项依次是 `lib_inner`、`lib_outer`、`main`，完全不包含字符串 `source`；`BASH_SOURCE` 的第 0 项和第 1 项竟然都等于 `lib_fn.sh` 的路径（因为 `lib_inner` 和 `lib_outer` 两个函数的函数体都定义在 `lib_fn.sh` 这个文件里），而 `BASH_SOURCE[2]` 才是主脚本 `main_call.sh` 的路径；`BASH_LINENO` 与 `BASH_SOURCE` 长度也都等于 `3`。行号与文件的配对关系通过回读真实文件行文本双重验证：`BASH_LINENO[0]` 用来索引 `lib_fn.sh`（即 `BASH_SOURCE[1]`）的行数组，取到的那行恰好是 `lib_outer` 里调用 `lib_inner` 的标记行；`BASH_LINENO[1]` 用来索引主脚本 `main_call.sh`（即 `BASH_SOURCE[2]`）的行数组，取到的那行恰好是顶层调用 `lib_outer` 的标记行。由此得出写跨文件栈打印器的黄金公式：第 `i` 帧的函数名是 `FUNCNAME[i]`、函数所在文件是 `BASH_SOURCE[i]`，而它的调用点位置在「调用方文件 `BASH_SOURCE[i+1]` 的第 `BASH_LINENO[i]` 行」（仅当 `BASH_LINENO[i]` 大于 0 且 `i+1` 在数组范围内时成立）。`mini_tracer_matches_caller=true` 在三层函数链 `tr_f1 -> tr_f2 -> tr_f3`（顶层直调）里验证了这套纯数组推导与 `caller` 内建命令的一致性：此时 `FUNCNAME`、`BASH_SOURCE`、`BASH_LINENO` 长度都是 `4`，`FUNCNAME` 竖线拼接串精确是 `tr_f3|tr_f2|tr_f1|main`，栈底 `BASH_LINENO` 末项仍为 `0`；而在里两层函数帧上，`caller 0` 拆出的行号等于 `BASH_LINENO[0]`、名字等于 `tr_f2`（对应 `FUNCNAME[1]`），`caller 1` 拆出的行号等于 `BASH_LINENO[1]`、名字等于 `tr_f1`（对应 `FUNCNAME[2]`），并且两处行号回读脚本原文分别包含 `tr_f3` 和 `tr_f2` 的调用行标记。这证明纯参数展开拼栈不仅不依赖循环调用外部 `caller` 进程，还能正确处理 `'source'` 不出现在 `FUNCNAME` 里的跨文件帧。

最后三项测试把工程落地边界补齐。`resource_dir_bs_source_vs_zero=true` 搭建了一个真实目录结构：子目录 `pkg_res` 里放 `lib_res.sh` 与同目录数据文件 `data.txt`（内容为 `PAYLOAD_42`），外层目录的 `main_res.sh` 通过 source 加载它。在库内部用 `dirname` 加 `cd` 后 `pwd -W` 解析目录：基于 `${BASH_SOURCE[0]}` 得到的目录 basename 是 `pkg_res`，目录下 `data.txt` 存在且读出的文本精确是 `PAYLOAD_42`；而基于 `$0` 得到的目录是外层主脚本所在目录，该目录下没有 `data.txt`（不存在标志为 `0`），两个目录字符串不相等（`DIFF`）。实测汇总串精确等于 `pkg_res` 加内容标记组成的固定结果，铁证了库内资源定位必须用 `${BASH_SOURCE[0]}` 而非 `$0`。`err_tests_stderr_contained=true` 测试三类预期会失败的 Bash 行为时，不把它们放在当前 shell 函数里的 `set -e` 子句中直接跑，而是各自写成独立子 bash 脚本并用 `"$BASH"` 启动子进程，把 stdout 与 stderr 分别重定向到临时目录文件：带 `set -u` 访问未绑定变量的脚本退出码非 0、stdout 文件为空、stderr 文件非空；带 `set -e` 在 `false` 后打印标记的脚本退出码非 0 且 stdout 文件完全为空（`false` 之后根本没执行），作为对照不带 `-e` 的对照脚本退出码为 `0` 且 stdout 内容精确是 `AFTER_MARKER`；算术除零 `(( 10 / 0 ))` 子脚本退出码非 0、stdout 为空且 stderr 文件非空。这里坚持放到独立子进程里测 `-e` 的原因，正是基础排障表提到过的 Bash 规则：函数在 `if` 或 `||` 条件上下文中被调用时，Bash 会抑制函数体及其内部子 shell 的 `errexit` 效果，只有独立子脚本顶层执行才能保证 `set -e` 按真实语义生效。`git_bash52_adv_parity=true` 最后把全部进阶关键结论在 Git Bash 5.2.26 子进程里复跑了一遍：子进程验证自身版本为 5.2 后确认顶层 `FUNCNAME` 为 0 长、`BASH_LINENO[0]` 为 `0`、无参 `caller` 输出 `0 NULL` 而 `caller 0` 输出为空；顶层直调函数 `fd` 内无参 `caller` 为 2 段而 `caller 0` 为 3 段且第 2 段为 `main`；嵌套函数内 `caller 0` 为 3 段且调用者名为 `outer_g`；`source` 库内 `BASH_SOURCE[0]` 是库路径而 `BASH_SOURCE[1]` 是主脚本路径、`FUNCNAME` 长度为 `0`、`BASH_LINENO[0]` 指向的行文本含 `source`（通过 `cygpath -m` 转前斜杠路径后比对，`mapfile` 回读行文本自证无需硬编码行号）；被加载库中定义的 `gb_lib_fn` 被主脚本调用时 `FUNCNAME` 拼接为 `gb_lib_fn main`。子进程 stderr 文件大小为 0，父脚本收到的 6 行固定 `=yes` 标记与期望逐字相等。

## 注意事项与适用边界

- $$ 在子 shell 中保留顶层 PID 是 Bash 的 POSIX 兼容设计而非 bug，在后台或管道段里记录自身 PID 永远用 $BASHPID 或外层 $!，不要用 $$ 写子进程 pidfile。
- lastpipe 只在非交互且 monitor（job control）关闭时把末段放进当前 shell；若脚本可能被交互式 source 或跨平台运行，优先用进程替换循环而不是强依赖 lastpipe。
- caller 输出以空格分隔且不对文件路径做 shell 引号转义，路径含空格时按空白分词会切碎路径；且顶层 caller 与 caller 0 行为不同，调用后务必检查退出码和字段数。
- 在 source 的库顶层 FUNCNAME 长度为 0 而 BASH_SOURCE 长度为 2，在函数内三者长度才相等；写栈打印循环时按目标数组各自边界判断并跳过 BASH_LINENO 为 0 的栈底项。

