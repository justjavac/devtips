---
title: Bash 子 shell 与花括号组：作用域、exit 与重定向
slug: bash-subshell-brace-group-scope-exit-redirection
summary: 花括号组在当前 shell 改状态且 exit 退全进程，子 shell 隔离变量与退出码
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-16'
publishedAt: '2026-09-16'
tags:
- bash
- shell
- subshell
- redirection
---

Bash 脚本里最常见的两种分组写法是圆括号子 shell 与花括号组，它们都能把多条命令打包成一个执行单元，但在是否 fork 子进程、变量与目录改动是否保留、exit 和 break 的影响范围以及重定向生命周期上截然不同。

语法层面的差别最先让人困惑：花括号组的左右花括号是保留字而不是运算符，左花括号后必须跟空白分隔、右花括号前必须有分号或换行把它隔成独立词；圆括号则是控制运算符，紧贴命令名也合法。执行语义上，前台非管道的花括号组就在当前 shell 里原样依次执行命令，组里修改变量、切换工作目录、导出环境变量都会直接留在当前 shell；子 shell 则在子进程里跑，三重状态修改在子 shell 结束时全部销毁。

流程控制与重定向的边界同样关键：子 shell 里的 exit 只结束子 shell，花括号组里的 exit 会直接终结整个脚本；组末尾命令的退出码就是整个组的退出码，前面失败后面接个 echo 就会把失败掩盖掉；把重定向写在闭合符号之后只打开截断文件一次，而每条命令各自重定向会反复覆盖文件——这正是循环写日志只剩最后一行的经典根因。

## 操作与核心参数

下面这段核心脚本在 Bash 5.2 与 5.3 上均可直接运行，用临时文件和子进程依次演示花括号语法检查、变量作用域差异、子 shell 与花括号组中 exit 的不同杀伤力、组尾状态码与局部严格模式，以及逐条重定向覆盖和整块统一重定向写日志的对比。

```bash
D0=$(pwd -P)
TD="$D0/core_group_demo"
rm -rf "$TD"
mkdir -p "$TD"
trap 'cd "$D0"; rm -rf "$TD"' EXIT

printf '%s\n' '{ echo hi }' > "$TD/bad.sh"
printf '%s\n' '{ echo hi; }' > "$TD/good.sh"
bash -n "$TD/bad.sh" 2> "$TD/bad.err"; rc_bad=$?
bash -n "$TD/good.sh" 2> "$TD/good.err"; rc_good=$?
echo "bash -n: 缺分号 rc=$rc_bad, 正确写法 rc=$rc_good"

v=ORIG
( v=SUB; cd "$TD" )
echo "子 shell 后父变量 v=$v（子 shell 内已改为 SUB）"
{ v=GRP; }
echo "花括号组后父变量 v=$v（组内修改直接生效）"

( echo BEFORE_EXIT; exit 5; echo NEVER_SUB ) > "$TD/sub.out" 2> "$TD/sub.err"; rc_sub=$?
echo "子 shell exit 5: rc=$rc_sub 输出行数=$(wc -l < "$TD/sub.out") 父脚本继续运行"

bash -c '{ echo G_PRE; exit 9; echo NEVER_GRP; }' > "$TD/g.out" 2> "$TD/g.err"; rc_grp=$?
echo "花括号组 exit 9 在子进程: rc=$rc_grp 输出=$(tr '\n' ',' < "$TD/g.out")"

{ false; echo recovered; } > /dev/null; rc_last=$?
( set -e; false; echo NEVER_STRICT ) > "$TD/se.out" 2> "$TD/se.err"; rc_se=$?
echo "组尾命令决定状态码 rc=$rc_last；子 shell 局部 set -e 中止 rc=$rc_se"

for i in 1 2 3; do echo "row$i" > "$TD/bad.log"; done
{ for i in 1 2 3; do echo "row$i"; done; } > "$TD/good.log"
echo "每条命令各自 > 覆盖只剩 $(wc -l < "$TD/bad.log") 行；整块重定向一次保留 $(wc -l < "$TD/good.log") 行"
echo "整块日志内容: $(tr '\n' ' ' < "$TD/good.log")"
```

| 本机实测作用与适用场景 | Shell 执行位置与解析规则 | 本机实测作用与适用场景 |
|---|---|---|
| 花括号组的分号分隔与多行换行语法规则说明 | `{` 与 `}` 是保留字，闭合前需 `;` 或换行分隔并留词间空白 | `{ echo hi; }` 与多行独占 `}` 写法均通过语法检查返回 0 |
| 子 shell 圆括号作为控制运算符的分组写法 | 圆括号是控制运算符，内部命令末尾无需分号也可紧贴圆括号 | 带空格写法与紧贴命令名写法均通过语法检查并独立执行 |
| 前台且非管道花括号组的当前 shell 内联环境 | 在当前 shell 进程内联依次执行，不创建子 shell | 组内赋值、改目录和导出环境变量在组结束后全部保留在当前 shell |
| 圆括号子 shell 独立 fork 子进程执行环境说明 | fork 子进程继承当前环境快照后运行，结束即销毁 | 变量、cwd、export 改动与子 shell 内的选项开关均不污染父 shell |
| 花括号组与圆括号子 shell 内 exit 杀伤力差异 | 花括号组穿透当前 shell 退出；子 shell 只退出子进程 | 组内退出码为 N 且后续语句全不执行；子 shell 只返回 N 给父脚本 |
| 写在闭合符号之后的整块文件重定向打开方式 | 块执行前打开一次目标文件，块内命令继承同一文件描述 | stdout 与 stderr 合并写入同一文件且不会互相截断覆盖 |
| 块内单条命令自带独立重定向的优先级与范围 | 该命令重定向优先于外层块重定向，仅作用该条命令 | 单独写某文件或改指 `/dev/null` 的内容不会进入外层组重定向文件 |
| 后台运行或接入管道时花括号组的子进程环境 | 后台与默认非末管道语义下由异步或管道子 shell 执行 | 一旦脱离前台非管道环境，组内变量修改不再传回主 shell |

## 写发布脚本时用分组控制目录切换与循环日志

假设你在维护一套跨 Windows Git Bash 与 Linux 服务器的发布脚本：需要先进入某个构建产物子目录打包归档，再回到项目根目录跑上传工具，中间调用一段第三方提供的脚本片段（你无法保证里面没写 exit），最后把几十条检查命令的标准输出与报错合并写进同一份构建日志供失败排查。如果不用分组隔离，最常见的三种事故是：脚本中途某个子步骤 exit 把发布主流程直接杀掉；在子目录里执行了压缩或移动后忘了切回根目录导致后面相对路径全错；用循环逐条追加日志时误写成每条 `> log` 覆盖，最后打开日志只剩最后一行让人无从下手。

落地时把目录切换和第三方代码交给圆括号子 shell：把 `( cd "$BUILD_DIR" && tar -cf "$PKG" . )` 写成子 shell，里面无论打包成功失败、有没有忘了 `cd` 回来，甚至里面 `source` 的第三方脚本里写了 `exit 23`，子 shell 退出后主脚本的工作目录和流程控制权都完好无损——第三方脚本用 `( source ./third_party.sh )` 包一层就能防住它内部 exit 连带杀掉你的主控脚本。想让一组步骤失败就提前中止而又不污染外层严格模式开关，用 `( set -e; cmd1; cmd2 )` 开一个局部严格模式沙箱（但注意别把它放在 `||` 左侧或 `if` 条件里，否则 `-e` 会被 Bash 整体忽略，这一点进阶部分有实测对照）。而需要汇总成单份日志的循环检查则用花括号组：写成 `{ for item in "${ITEMS[@]}"; do check_one "$item"; echo "checked $item"; done; } > build.log 2>&1`，重定向只执行一次，循环里所有命令共享同一个文件描述连续写入，`check_one` 里单独往标准错误打印的诊断也会通过 `2>&1` 合并进去；如果组内某条命令需要输出到单独的明细文件，在那条命令上单独写 `> detail.txt` 即可覆盖外层组重定向而不影响其他行。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
D0=$(pwd -P)
TD="$D0/bash_basic_sandbox"
rm -rf "$TD"
mkdir -p "$TD"

syn_rc() {
  printf '%b\n' "$1" > "$TD/syn_check.sh"
  "$BASH" -n "$TD/syn_check.sh" 2> "$TD/syn_check.err"
  echo $?
}

k_syntax_rules() {
  local rc err
  rc=$(syn_rc '{ echo hi }'); err=$(cat "$TD/syn_check.err")
  [ "$rc" = "2" ] || return 1
  printf '%s' "$err" | grep -q 'syntax error' || return 1
  printf '%s' "$err" | grep -q 'unexpected end of file' || return 1

  [ "$(syn_rc '{ echo hi; }')" = "0" ] || return 1
  [ -s "$TD/syn_check.err" ] && return 1
  [ "$(syn_rc '{ echo hi;}')" = "0" ] || return 1
  [ "$(syn_rc '{echo hi;}')" = "2" ] || return 1
  [ "$(syn_rc '{ echo hi; }echo after')" = "2" ] || return 1
  [ "$(syn_rc '( echo hi )')" = "0" ] || return 1
  [ "$(syn_rc '(echo hi)')" = "0" ] || return 1
  [ "$(syn_rc '{ { echo hi; }; }')" = "0" ] || return 1
  [ "$(syn_rc '{{ echo hi; }; }')" = "2" ] || return 1

  printf '{\n  echo hi\n}\n' > "$TD/multi.sh"
  "$BASH" -n "$TD/multi.sh" 2> "$TD/multi_n.err" || return 1
  local out
  out=$("$BASH" "$TD/multi.sh" 2> "$TD/multi_run.err") || return 1
  [ "$out" = "hi" ] && [ ! -s "$TD/multi_run.err" ]
}

k_scope_isolation_and_sharing() {
  mkdir -p "$D0/inner_dir"
  local d_start inner_pwd inner_v
  d_start=$(pwd -P)
  local v='ORIG' EXP_V='parent_val'
  export EXP_V
  (
    v='IN_SUB'
    cd "$D0/inner_dir" || exit 99
    export EXP_V='sub_val'
    printf '%s' "$v" > "$TD/sub_v.txt"
    pwd -P > "$TD/sub_pwd.txt"
    printf '%s' "$EXP_V" > "$TD/sub_env.txt"
  ) || return 1
  [ "$v" = 'ORIG' ] || return 1
  [ "$(pwd -P)" = "$d_start" ] || return 1
  [ "$EXP_V" = 'parent_val' ] || return 1
  [ "$(cat "$TD/sub_v.txt")" = 'IN_SUB' ] || return 1
  [ "$(cat "$TD/sub_pwd.txt")" = "$D0/inner_dir" ] || return 1
  local seen_sub
  seen_sub=$(EXP_V='parent_val' "$BASH" -c 'printf "%s" "$EXP_V"') || return 1
  [ "$seen_sub" = 'parent_val' ] || return 1

  {
    v='IN_GRP'
    cd "$D0/inner_dir" || return 1
    export EXP_V='grp_val'
  }
  [ "$v" = 'IN_GRP' ] || return 1
  [ "$(pwd -P)" = "$D0/inner_dir" ] || return 1
  [ "$EXP_V" = 'grp_val' ] || return 1
  local seen_grp
  seen_grp=$("$BASH" -c 'printf "%s" "$EXP_V"') || return 1
  cd "$d_start" || return 1
  [ "$(pwd -P)" = "$d_start" ] && [ "$seen_grp" = 'grp_val' ]
}

k_exit_subshell_and_source_isolated() {
  ( echo BEFORE_EXIT; exit 5; echo AFTER_EXIT ) > "$TD/sub_exit.out" 2> "$TD/sub_exit.err"
  local rc=$?
  [ "$rc" -eq 5 ] || return 1
  [ "$(wc -l < "$TD/sub_exit.out")" -eq 1 ] || return 1
  [ "$(cat "$TD/sub_exit.out")" = 'BEFORE_EXIT' ] || return 1
  [ ! -s "$TD/sub_exit.err" ] || return 1

  printf '%s\n' 'echo LIB_START' 'exit 23' 'echo LIB_END' > "$TD/lib_exit.sh"
  ( source "$TD/lib_exit.sh" ) > "$TD/src_sub.out" 2> "$TD/src_sub.err"
  local src_rc=$?
  [ "$src_rc" -eq 23 ] || return 1
  [ ! -s "$TD/src_sub.err" ] || return 1
  [ "$(tr '\n' ',' < "$TD/src_sub.out")" = 'LIB_START,' ] || return 1

  "$BASH" -c "source '$TD/lib_exit.sh'; echo NEVER_DIRECT" > "$TD/src_dir.out" 2> "$TD/src_dir.err"
  local drc=$?
  [ "$drc" -eq 23 ] || return 1
  [ "$(tr '\n' ',' < "$TD/src_dir.out")" = 'LIB_START,' ]
}

k_exit_group_kills_whole_shell() {
  printf '%s\n' '{ echo G_PRE; exit 9; echo G_POST; }' 'echo AFTER_GROUP' > "$TD/g_exit.sh"
  "$BASH" "$TD/g_exit.sh" > "$TD/g.out" 2> "$TD/g.err"
  local grc=$?
  [ "$grc" -eq 9 ] || return 1
  [ "$(tr '\n' ',' < "$TD/g.out")" = 'G_PRE,' ] || return 1
  [ ! -s "$TD/g.err" ] || return 1
  ( exit 7 ) 2> "$TD/e7.err"
  local r7=$?
  [ "$r7" -eq 7 ] && [ ! -s "$TD/e7.err" ]
}

k_return_function_vs_toplevel_script() {
  f() { { echo A; return 4; echo B; }; echo INSIDE_F_AFTER; }
  local fout frc
  fout=$(f 2> "$TD/f.err")
  frc=$?
  [ "$frc" -eq 4 ] || return 1
  [ "$fout" = 'A' ] || return 1
  [ ! -s "$TD/f.err" ] || return 1

  printf '%s\n' '{ echo PRE_RET; return 3; echo POST_RET; }' 'echo AFTER_TOP_RET' > "$TD/top_ret.sh"
  "$BASH" "$TD/top_ret.sh" > "$TD/tr.out" 2> "$TD/tr.err"
  local trc=$?
  [ "$trc" -eq 0 ] || return 1
  [ "$(tr '\n' ',' < "$TD/tr.out")" = 'PRE_RET,POST_RET,AFTER_TOP_RET,' ] || return 1
  grep -q 'return' "$TD/tr.err"
}

k_break_continue_boundaries() {
  local og
  og=$(for i in 1 2 3; do { [ "$i" = 2 ] && break; echo "g:$i"; } done)
  [ "$og" = 'g:1' ] || return 1

  printf '%s\n' 'for i in 1 2 3; do ( [ "$i" = 2 ] && break; echo "s:$i" ); done' > "$TD/loop_b.sh"
  "$BASH" "$TD/loop_b.sh" > "$TD/lb.out" 2> "$TD/lb.err"
  [ $? -eq 0 ] || return 1
  [ "$(tr '\n' ',' < "$TD/lb.out")" = 's:1,s:2,s:3,' ] || return 1
  grep -q 'only meaningful in a' "$TD/lb.err" || return 1

  printf '%s\n' 'for i in 1 2 3; do ( [ "$i" = 2 ] && continue; echo "c:$i" ); done' > "$TD/loop_c.sh"
  "$BASH" "$TD/loop_c.sh" > "$TD/lc.out" 2> "$TD/lc.err"
  [ $? -eq 0 ] || return 1
  [ "$(tr '\n' ',' < "$TD/lc.out")" = 'c:1,c:2,c:3,' ] || return 1
  grep -q 'only meaningful in a' "$TD/lc.err"
}

k_last_status_and_local_errexit() {
  { true; false; } >/dev/null; local s1=$?
  { false; true; } >/dev/null; local s2=$?
  { false; echo recovered >/dev/null; } >/dev/null; local s3=$?
  ( false; true ) >/dev/null; local s4=$?
  { :; } >/dev/null; local s5=$?
  { false && true; } >/dev/null; local s6=$?
  { false || true; } >/dev/null; local s7=$?
  [ "$s1" = "1" ] && [ "$s2" = "0" ] && [ "$s3" = "0" ] && [ "$s4" = "0" ] && [ "$s5" = "0" ] && [ "$s6" = "1" ] && [ "$s7" = "0" ] || return 1

  ( set -e; false; echo NEVER_SUB ) > "$TD/se.out" 2> "$TD/se.err"
  local serc=$?
  [ "$serc" -ne 0 ] || return 1
  [ ! -s "$TD/se.out" ] || return 1
  case $- in *e*) return 1 ;; esac

  local o_sub o_grp
  o_sub=$("$BASH" -c '( set -e; true ); case $- in *e*) echo HAS_E;; *) echo NO_E;; esac' 2> "$TD/os.err")
  o_grp=$("$BASH" -c '{ set -e; true; }; case $- in *e*) echo HAS_E;; *) echo NO_E;; esac' 2> "$TD/og.err")
  [ "$o_sub" = 'NO_E' ] && [ "$o_grp" = 'HAS_E' ]
}

k_block_redirect_no_truncate() {
  printf 'l1\n' > "$TD/per_cmd.log"
  printf 'l2\n' > "$TD/per_cmd.log"
  printf 'l3\n' > "$TD/per_cmd.log"
  [ "$(wc -l < "$TD/per_cmd.log")" -eq 1 ] || return 1
  [ "$(cat "$TD/per_cmd.log")" = 'l3' ] || return 1

  { printf 'l1\n'; printf 'l2\n'; printf 'l3\n'; } > "$TD/grp.log"
  ( printf 'l1\n'; printf 'l2\n'; printf 'l3\n' ) > "$TD/sub.log"
  [ "$(tr '\n' ',' < "$TD/grp.log")" = 'l1,l2,l3,' ] || return 1
  [ "$(tr '\n' ',' < "$TD/sub.log")" = 'l1,l2,l3,' ] || return 1

  for i in 1 2 3; do printf 'row%s\n' "$i" > "$TD/bad_loop.log"; done
  { for i in 1 2 3; do printf 'row%s\n' "$i"; done; } > "$TD/good_loop.log"
  [ "$(wc -l < "$TD/bad_loop.log")" -eq 1 ] && [ "$(tr '\n' ',' < "$TD/good_loop.log")" = 'row1,row2,row3,' ]
}

k_inner_redirect_overrides_and_order() {
  ( { echo out1; echo err1 >&2; echo out2 > "$TD/inner_ovr.txt"; } > "$TD/group_all.txt" 2>&1 ) 2> "$TD/outer_err_check.txt"
  [ ! -s "$TD/outer_err_check.txt" ] || return 1
  [ "$(tr '\n' ',' < "$TD/group_all.txt")" = 'out1,err1,' ] || return 1
  [ "$(tr '\n' ',' < "$TD/inner_ovr.txt")" = 'out2,' ] || return 1

  ( cd "$TD" && "$BASH" -c '{ echo out; echo err >&2; } 2>&1 > r2.txt' > c_out.txt 2> c_err.txt ) || return 1
  [ "$(cat "$TD/r2.txt")" = 'out' ] || return 1
  [ "$(cat "$TD/c_out.txt")" = 'err' ] || return 1
  [ ! -s "$TD/c_err.txt" ] || return 1

  ( cd "$TD" && "$BASH" -c '{ echo out; echo err >&2; } > r1.txt 2>&1' > c1_out.txt 2> c1_err.txt ) || return 1
  [ "$(tr '\n' ',' < "$TD/r1.txt")" = 'out,err,' ] && [ ! -s "$TD/c1_out.txt" ] && [ ! -s "$TD/c1_err.txt" ]
}

k_background_and_pipeline_groups_subshell() {
  local vbg='before' wrc
  { vbg='after_in_bg'; } > "$TD/bg1.out" 2> "$TD/bg1.err" &
  local bgpid=$!
  wait $bgpid
  wrc=$?
  [ "$wrc" -eq 0 ] && [ "$vbg" = 'before' ] || return 1

  { printf 'bg_data\n'; } > "$TD/bg_data.txt" 2> "$TD/bg2.err" &
  local p2=$!
  wait $p2 || return 1
  [ "$(cat "$TD/bg_data.txt")" = 'bg_data' ] && [ ! -s "$TD/bg2.err" ] || return 1

  shopt -q lastpipe && return 1
  local count=0
  { count=5; } | cat > /dev/null
  [ "$count" = '0' ] || return 1

  ( exit 3 ) > "$TD/sub_bg.out" 2> "$TD/sub_bg.err" &
  local p3=$!
  wait $p3
  local w3=$?
  [ "$w3" -eq 3 ] && [ ! -s "$TD/sub_bg.err" ]
}

KEYS=(
  brace_reserved_word_vs_paren_operator_syntax
  scope_variable_cwd_export_isolation_and_sharing
  exit_subshell_and_source_isolated
  exit_group_kills_whole_shell
  return_function_vs_toplevel_script
  break_continue_boundaries
  last_status_and_local_errexit
  block_redirect_no_truncate
  inner_redirect_overrides_and_order
  background_and_pipeline_groups_subshell
)

FUNCS=(
  k_syntax_rules
  k_scope_isolation_and_sharing
  k_exit_subshell_and_source_isolated
  k_exit_group_kills_whole_shell
  k_return_function_vs_toplevel_script
  k_break_continue_boundaries
  k_last_status_and_local_errexit
  k_block_redirect_no_truncate
  k_inner_redirect_overrides_and_order
  k_background_and_pipeline_groups_subshell
)

FAILED_LIST=""
for i in "${!KEYS[@]}"; do
  (
    "${FUNCS[$i]}"
  ) > "$TD/chk_${i}.out" 2> "$TD/chk_${i}.err"
  rc=$?
  if [ "$rc" -ne 0 ] || [ -s "$TD/chk_${i}.err" ]; then
    FAILED_LIST="${FAILED_LIST}${KEYS[$i]},"
  fi
done

cd "$D0"
rm -rf "$TD" "$D0/inner_dir"

if [ -n "$FAILED_LIST" ]; then
  printf 'FAILED:%s\n' "${FAILED_LIST%,}"
  exit 1
fi

for k in "${KEYS[@]}"; do
  printf '%s=true\n' "$k"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
brace_reserved_word_vs_paren_operator_syntax=true
scope_variable_cwd_export_isolation_and_sharing=true
exit_subshell_and_source_isolated=true
exit_group_kills_whole_shell=true
return_function_vs_toplevel_script=true
break_continue_boundaries=true
last_status_and_local_errexit=true
block_redirect_no_truncate=true
inner_redirect_overrides_and_order=true
background_and_pipeline_groups_subshell=true
```

![Bash 子 shell 与花括号组：作用域、exit 与重定向 终端实测输出截图](/images/bash-subshell-brace-group-scope-exit-redirection-output.png)

这十个布尔结果全部来自沙盒脚本本机实测，且同样内容在 runner 的 Bash 5.3.20 与主进程测 `coreCode` 所用的 Git Bash 5.2.26 上分别跑过均完全一致。所有语法非法的片段都是先写入临时文件再交给子进程 `bash -n` 检查，绝不让主脚本自己触发语法错误；所有刻意抛错或退出的子用例都放在子进程里并把 stderr 重定向到临时文件检查内容，因此主脚本本身 stderr 为空、退出码为 0。每项检查又各自包在一个独立子 shell 中运行并断言其外层 stderr 文件大小为 0 字节，既隔离了 `cd`、`set -e` 和变量修改，又杜绝了任何意外输出漏到主标准错误。 第一项 `brace_reserved_word_vs_paren_operator_syntax=true` 把语法细节用 `bash -n` 退出码钉死了。`{ echo hi }` 检查返回 `2`，stderr 同时包含 `'syntax error'` 与 `'unexpected end of file'`（5.3 的报错后面还会补充 `from '{' command on line 1` 提示来自哪个保留字，5.2 直接以 `unexpected end of file` 结尾，两个版本共有的 `syntax error` 和 `unexpected end of file` 子串都能稳定匹配）。写成 `{ echo hi; }` 返回 `0`；紧接着右花括号不空格只留分号的 `{ echo hi;}` 也返回 `0`——可见真正必须卡在 `}` 前面的是分号或换行这个命令终止符，而不是分号与 `}` 之间的空格。反过来左花括号紧贴命令词的 `{echo hi;}` 返回 `2`，因为 `{` 是保留字，只有后面紧跟空白或分隔符时才被识别为分组起始保留字，否则 `echo` 前面的 `{` 会跟 `echo` 粘成一个普通单词 `{echo`；闭合后没有分隔直接接下一个词的 `{ echo hi; }echo after` 同样返回 `2`，因为 `}echo` 也不再是独立的 `}` 保留字。对照之下 `( echo hi )` 与完全紧贴的 `(echo hi)` 都返回 `0`，圆括号作为控制运算符自己就是独立 token 不要求周围空格。嵌套写法 `{ { echo hi; }; }` 返回 `0` 且执行输出 `hi`，而少空格的 `{{ echo hi; }; }` 返回 `2`；多行 `{\n  echo hi\n}` 换行代替分号语法检查返回 `0`，实际执行标准输出精确为 `'hi'` 且 stderr 文件为空。

作用域三要素在 `scope_variable_cwd_export_isolation_and_sharing=true` 里用内外双向证据验证。测试前设变量 `v` 为 `'ORIG'`、导出环境变量为 `'parent_val'` 并记录物理路径 `pwd -P`：子 shell 内把 `v` 改成 `'IN_SUB'`、切进子目录、导出环境变量为 `'sub_val'`，并把子 shell 内部的 `$v`、物理路径和环境变量写进临时文件留证。子 shell 退出后，父 shell 的 `v` 仍是 `'ORIG'`、`pwd -P` 仍是原目录、环境变量仍是 `'parent_val'`，从父 shell 再启动外部子进程读到的环境变量也还是 `'parent_val'`；而留证文件证明子 shell 内这三项确实都变成了新值（物理路径精确等于原目录加 `/inner_dir`）——改动真实发生了，只是随子进程退出一起销毁没有传回父进程。随后在同一个检查里执行花括号组 `{ v = 'IN_GRP' ... }`（对应脚本中的连续赋值、`cd` 与 `export`），组结束后父 shell 的 `v` 变成 `'IN_GRP'`、物理路径变成子目录、`EXP_V` 变成 `'grp_val'`，外部新子进程读环境变量也拿到 `'grp_val'`，随后脚本 `cd` 回原目录确认路径恢复。这直观证明花括号组不创建子进程，所有修改直接作用于当前 shell。 `exit` 的杀伤力对比由 `exit_subshell_and_source_isolated=true` 和 `exit_group_kills_whole_shell=true` 坐实。子 shell 跑 `echo BEFORE_EXIT; exit 5; echo AFTER_EXIT` 时返回码是 `5`，输出文件行数精确为 `1`（只有 `'BEFORE_EXIT'`），`exit` 后面的 `'AFTER_EXIT'` 没执行，stderr 文件为空，而外层主脚本照常继续执行后续断言。更实用的场景是引入外部脚本片段：临时库文件里依次写打印、`exit 23` 和结束打印，用 `( source ... )` 在子 shell 里 source 它，子 shell 返回码精确为 `23`，输出只有 `LIB_START` 一行、结束标记没执行，主 shell 安然无恙；作为对照，在独立的 `"$BASH" -c` 子进程里**直接** source 同一文件，子进程退出码也是 `23` 但连它 source 后面的打印都没来得及执行——证明直接在当前 shell `source` 含 `exit` 的外部脚本会把宿主脚本一起杀掉，而 `( source ... )` 相当于给主流程加了一层防 `exit` 隔离舱。反观花括号组，在子脚本里执行 `{ echo G_PRE; exit 9; echo G_POST; }` 后整行后续内容全部终止，子脚本进程退出码变成 `9`，标准输出文件只有 `G_PRE` 一行，组后面的 `'AFTER_GROUP'` 也没机会执行——花括号组不是沙箱，组内 `exit` 穿透组直接结束整个当前 shell。

`return`、`break`、`continue` 这三条流程控制命令的边界在 `return_function_vs_toplevel_script=true` 与 `break_continue_boundaries=true` 里出现了两处特别值得纠正直觉的实测结果。函数 `f` 内写 `{ echo A; return 4; echo B; }` 并在组后紧跟函数内另一条打印 `'INSIDE_F_AFTER'` 时，函数返回码是 `4`，但捕获的函数标准输出只有 `'A'` 一个字母——不只是组里的 `'B'` 没执行，**连组后面那句函数内的打印也一起被跳过了**！原因是 `return` 的语义是退出它所在的**整个函数**，而不是「只提前结束当前这个花括号组」；调用方在函数返回后继续往下走不受影响。那在非 sourced 的脚本顶层花括号组里写 `return 3` 呢？实测子脚本退出码居然是 **`0`**，输出依次包含 `PRE_RET`、`POST_RET` 和 `AFTER_TOP_RET` 三行（一条都没少），只是 stderr 里多了一句包含 `'return'` 的诊断提示——在不被 source 的脚本顶层，`return` 只会向 stderr 打一条「只能在函数或 sourced 脚本里 return」的告警然后**继续往下执行下一条命令**，根本不会提前退出脚本！循环控制也是类似的边界错位：外层 `for` 循环里用花括号组写 `[ "$i" = 2 ] && break` 时循环输出只有 `'g:1'`，因为 `break` 穿透同 shell 内的组直接跳出了外层循环；而改成 `for i in 1 2 3; do ( [ "$i" = 2 ] && break; echo "s:$i" ); done` 时，标准输出却是 `'s:1'`、`'s:2'`、`'s:3'` 三个值全齐，stderr 文件里则记录了包含 `'only meaningful in a'` 的告警文本——`break` 和 `continue` **都无法跨越子 shell 进程边界去控制父 shell 的外层循环**，子 shell 里没有它自己的内层循环可跳，只打出循环控制告警，而外层 `for` 继续跑完 `2` 和 `3`（整体子脚本退出码仍是 `0`，因为最后一轮 `echo` 成功）。`continue` 在子 shell 内同样打印全部三个 `'c:'` 值并在 stderr 报循环上下文告警。

状态码与重定向由后四项收尾：`last_status_and_local_errexit=true`、`block_redirect_no_truncate=true`、`inner_redirect_overrides_and_order=true` 和 `background_and_pipeline_groups_subshell=true` 把日常脚本最实用的规则一次验证完。状态码方面，组与子 shell 的整体退出码默认取**最后执行的那条命令**：`{ true; false; }` 为 `1`，`{ false; true; }` 为 `0`，`{ false; echo recovered; }` 也是 `0`（末尾 `echo` 把前面失败洗白了），`( false; true )` 为 `0`，空命令 `{ :; }` 为 `0`；`&&` 短路列表 `{ false && true; }` 返回 `1`，`||` 列表 `{ false || true; }` 返回 `0`。所以单靠组整体 `$?` 判断组内所有步骤都成功是不可靠的，关键步骤要用 `&&` 串联。局部严格模式方面，`( set -e; false; echo NEVER_SUB )` 子 shell 立即以非零码 `1` 中止、`NEVER_SUB` 没有输出，且主脚本自身的 `$-` 里**没有** `e`（父 shell 不受子 shell `set -e` 影响，继续在普通模式下跑）；子进程对照进一步确认花括号组内 `{ set -e; true; }` 之后当前 shell `$-` 带 `e` 而子 shell `( set -e; true )` 之后当前 shell `$-` 不带 `e`——组内 `set` 开关直接改当前 shell，子 shell 内的开关改动隔离在子进程内。 重定向部分是经典线上 bug 的根治演示。先用三条独立 `printf 'lX' > file` 写同一个文件，文件只剩 `1` 行内容 `'l3'`（每次 `>` 打开都截断清零重写到开头）；改成 `{ printf ...; ...; } > grp.log` 或子 shell `( ... ) > sub.log` 把重定向放到闭合符外面，文件都是完整 `3` 行 `'l1,l2,l3'`。循环版对照更直白：`for i in 1 2 3; do ... > bad_loop.log; done` 循环结束文件只有 `1` 行，而把重定向放到 `{ for ...; done; } > good_loop.log` 组外面，文件完整保留 `'row1,row2,row3'` 三行——原因正是外层 `>` 只在块开始前打开并截断一次文件描述，块内所有命令继承同一个 fd 共享文件偏移连续往后写，不会互相覆盖。内层重定向优先级方面，组内同时写 `echo out1`、往 stderr 打 `echo err1 >&2`、再单独重定向 `echo out2 > inner_ovr.txt`，外层组用 `> group_all.txt 2>&1`：结果 `group_all.txt` 行拼接恰好是 `'out1,err1,'`（stdout 和 stderr 被外层 `2>&1` 干净合并进同一文件），而 `inner_ovr.txt` 内容是 `'out2'`，`group_all.txt` 里没有 `'out2'`——单条命令自己的重定向优先于外层组重定向，外层脚本 stderr 检查文件大小为 `0`。重定向顺序也不能颠倒：子进程里写 `{ echo out; echo err >&2; } 2>&1 > r2.txt` 时，`2>&1` 先把 fd2 复制到**当时** fd1 指向的位置（子进程标准输出），随后 `> r2.txt` 只改 fd1 到文件，所以 `r2.txt` 里只有 `'out'`，而 `'err'` 出现在子进程捕获的标准输出里、子进程 stderr 文件反而为空；交换顺序写 `> r1.txt 2>&1` 后 `r1.txt` 才是 `'out,err,'` 且外部标准输出和标准错误文件都是空的。最后纠正「花括号组一定改当前变量」的绝对化说法：给组加后台 `&` 执行再 `wait` 时，`wait` 返回码 `0` 而父 shell 的前台变量保持原值不变，因为后台任务本身 fork 了异步子进程运行，后台组内打印到重定向文件的输出则正常落盘；默认 `lastpipe` 关闭的非交互脚本里，管道左侧花括号组 `{ count = 5 ... }`（对应脚本中的赋值）经管道交给 `cat` 后父 shell 计数变量仍为 `'0'`；后台子 shell `( exit 3 ) &` 用 `wait` 收回的退出码精确为 `3` 而父进程不受影响。一句话精确限定：**只有前台、非管道的花括号组才在当前 shell 内联修改状态**。

## 常见报错与排查对照

下表整理了在 Bash 5.2 与 5.3 双版本实测中常见的花括号组、子 shell、流程控制与重定向踩坑现象，给出触发原因与稳妥改法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行报 syntax error 或 EOF 错误 | 花括号写成缺分号的 `{ echo hi }` 或左括号后没空格 | 左花括号后留空格，右花括号前写分号或换行，嵌套花括号同样留空格 |
| 组里 `cd` 后后续相对路径全错 | 花括号组在当前 shell 执行，`cd` 直接改变了脚本当前目录 | 临时切目录操作用子 shell 包裹，或组结束后显式 `cd` 回原目录 |
| 组里一句 `exit` 把主脚本杀了 | 花括号组无进程隔离，`exit` 直接退出当前整个 shell | 可能提前退出的逻辑放进子 shell，或函数内改用 `return` 并理解其范围 |
| 函数里写 `return` 组后代码没跑 | `return` 退出整个函数，不是只退出花括号组本身 | 需要组后逻辑继续时拆成两个函数或用条件判断包裹，勿指望局部返回 |
| 脚本顶层 `return` 后仍在往下跑 | 非 source 脚本顶层 `return` 只打告警不退出且后续返回码可被覆盖 | 用独立子 shell 加 `exit` 或函数封装返回状态，不在顶层用 `return` 退出 |
| 循环里子 shell 写 `break` 没跳出 | `break` 不能跨越子 shell 边界作用于外层循环并报循环告警 | 把 `break` 直接写在外层循环当前 shell 的花括号组里，不要套多余子 shell |
| 判断整个组执行成功但组内前序步骤已失败 | 组整体退出码只取最后执行命令的退出码，后续成功命令掩盖失败 | 关键步骤用 `&&` 串联，或在子 shell 局部开启严格模式再检查返回码 |
| 循环写同一个日志文件最后却只剩一行 | 循环体内每条命令各自用覆盖模式重定向同一文件反复截断 | 把重定向移到花括号组闭合符后一次性打开，多条命令共享同一文件描述 |

## 严格模式陷阱、文件偏移共享与 EXIT 陷阱边界

进阶脚本进一步验证组合语义下的深层规则：为什么把带 `set -e` 的子 shell 放进 `||` 或 `if` 条件会让 `-e` 失效、组的最后命令状态如何穿透 `pipefail`、子 shell 对继承 fd 文件偏移的共享与隔离边界、`EXIT` trap 在子 shell 与组内的继承和覆盖差异，以及命令替换、标准输入争抢与退出码截断。

```bash
#!/usr/bin/env bash
D0=$(pwd -P)
TD="$D0/bash_adv_sandbox"
rm -rf "$TD"
mkdir -p "$TD"
B="$BASH"

a_errexit_ignored_when_status_tested() {
  printf '%s\n' '( set -e; false; echo IN_OR_SUB ) || true' 'echo AFTER_OR' > "$TD/or_test.sh"
  "$B" "$TD/or_test.sh" > "$TD/or.out" 2> "$TD/or.err" || return 1
  [ "$(tr '\n' ',' < "$TD/or.out")" = 'IN_OR_SUB,AFTER_OR,' ] || return 1
  [ ! -s "$TD/or.err" ] || return 1

  printf '%s\n' '( set -e; false; echo SHOULD_NOT_RUN )' 'echo PARENT_KEEPS_RUNNING' > "$TD/plain_sub.sh"
  "$B" "$TD/plain_sub.sh" > "$TD/ps.out" 2> "$TD/ps.err" || return 1
  [ "$(tr '\n' ',' < "$TD/ps.out")" = 'PARENT_KEEPS_RUNNING,' ] || return 1

  local in_if
  in_if=$("$B" -c 'if ( set -e; false; echo IN_IF_SUB ); then echo IF_TRUE; else echo IF_FALSE; fi' 2> "$TD/ifi.err")
  [ "$in_if" = $'IN_IF_SUB\nIF_TRUE' ] && [ ! -s "$TD/ifi.err" ]
}

a_pipefail_and_pipestatus_group_status() {
  "$B" -c 'set -o pipefail; { false; echo hi; } | cat >/dev/null' 2> "$TD/pf1.err"
  local pf1=$?
  "$B" -c 'set -o pipefail; { echo hi; false; } | cat >/dev/null' 2> "$TD/pf2.err"
  local pf2=$?
  [ "$pf1" -eq 0 ] && [ "$pf2" -eq 1 ] || return 1
  [ ! -s "$TD/pf1.err" ] && [ ! -s "$TD/pf2.err" ] || return 1

  "$B" -c 'set -o pipefail; { false; } | cat >/dev/null' 2> "$TD/pf3.err"
  local pf3=$?
  "$B" -c '{ false; } | cat >/dev/null' 2> "$TD/pf4.err"
  local pf4=$?
  [ "$pf3" -eq 1 ] && [ "$pf4" -eq 0 ] || return 1

  local psline
  psline=$("$B" -c '{ false; echo ok; } | { cat >/dev/null; } >/dev/null; printf "%s|%s,%s" "$?" "${PIPESTATUS[0]}" "${PIPESTATUS[1]}"' 2> "$TD/ps.err")
  [ "$psline" = '0|0,0' ] || return 1
  local psline2
  psline2=$("$B" -c '{ false; } | { cat >/dev/null; } >/dev/null; printf "%s|%s,%s" "$?" "${PIPESTATUS[0]}" "${PIPESTATUS[1]}"' 2> "$TD/ps2.err")
  [ "$psline2" = '0|1,0' ] && [ ! -s "$TD/ps.err" ] && [ ! -s "$TD/ps2.err" ]
}

a_fd_offset_shared_vs_fresh_open() {
  printf 'a\nb\nc\nd\n' > "$TD/lines.txt"
  { read -r x; ( read -r y; printf '%s' "$y" > "$TD/inner_sub.txt" ); read -r z; printf '%s,%s,%s' "$x" "${y:-EMPTY}" "$z" > "$TD/outer_grp.txt"; } < "$TD/lines.txt" 2> "$TD/fd1.err"
  [ ! -s "$TD/fd1.err" ] || return 1
  [ "$(cat "$TD/outer_grp.txt")" = 'a,EMPTY,c' ] || return 1
  [ "$(cat "$TD/inner_sub.txt")" = 'b' ] || return 1

  { ( read -r sx < "$TD/lines.txt"; printf '%s' "$sx" > "$TD/fresh_inner.txt" ); read -r sz; printf '%s' "$sz" > "$TD/fresh_outer.txt"; } < "$TD/lines.txt" 2> "$TD/fd2.err"
  [ ! -s "$TD/fd2.err" ] || return 1
  [ "$(cat "$TD/fresh_inner.txt")" = 'a' ] && [ "$(cat "$TD/fresh_outer.txt")" = 'a' ]
}

a_exit_trap_inheritance_and_replacement() {
  local t_plain t_sub_own t_grp
  t_plain=$("$B" -c "trap 'echo ORIG_EXIT' EXIT; ( echo IN_SUB ); echo OUT_SUB" 2> "$TD/t1.err")
  [ "$(printf '%s\n' "$t_plain" | tr '\n' ',')" = 'IN_SUB,OUT_SUB,ORIG_EXIT,' ] || return 1

  t_sub_own=$("$B" -c "trap 'echo ORIG_EXIT' EXIT; ( trap 'echo NEW_SUB_EXIT' EXIT; echo S_BODY ); echo S_AFTER" 2> "$TD/t2.err")
  [ "$(printf '%s\n' "$t_sub_own" | tr '\n' ',')" = 'S_BODY,NEW_SUB_EXIT,S_AFTER,ORIG_EXIT,' ] || return 1

  t_grp=$("$B" -c "trap 'echo ORIG_EXIT' EXIT; { trap 'echo NEW_EXIT' EXIT; echo G_BODY; }; echo G_AFTER" 2> "$TD/t3.err")
  [ "$(printf '%s\n' "$t_grp" | tr '\n' ',')" = 'G_BODY,G_AFTER,NEW_EXIT,' ] || return 1

  local t_sub_trap_list t_grp_trap_list
  t_sub_trap_list=$("$B" -c "trap 'echo ORIG_EXIT' EXIT; ( trap -p EXIT > '$TD/sub_trap.txt' ); trap -p EXIT" 2> "$TD/t4.err")
  local sub_trap_content
  sub_trap_content=$(cat "$TD/sub_trap.txt")
  [ -n "$sub_trap_content" ] || return 1
  case "$sub_trap_content" in *ORIG_EXIT*) ;; *) return 1 ;; esac
  case "$t_sub_trap_list" in *ORIG_EXIT*) ;; *) return 1 ;; esac

  local t_sub_exit_explicit
  t_sub_exit_explicit=$("$B" -c "trap 'echo ORIG_EXIT' EXIT; ( echo IN_SUB_E; exit 3 ); echo OUTER_E" 2> "$TD/t5.err")
  [ "$(printf '%s\n' "$t_sub_exit_explicit" | tr '\n' ',')" = 'IN_SUB_E,OUTER_E,ORIG_EXIT,' ] && [ ! -s "$TD/t5.err" ] || return 1
  [ ! -s "$TD/t1.err" ] && [ ! -s "$TD/t2.err" ] && [ ! -s "$TD/t3.err" ] && [ ! -s "$TD/t4.err" ]
}

a_nested_block_redirection_composition() {
  { ( echo s1; echo s2 > "$TD/sub_inner.txt" ); echo g1; } > "$TD/mix.txt" 2> "$TD/mix.err"
  [ "$(tr '\n' ',' < "$TD/mix.txt")" = 's1,g1,' ] || return 1
  [ "$(tr '\n' ',' < "$TD/sub_inner.txt")" = 's2,' ] || return 1
  [ ! -s "$TD/mix.err" ] || return 1

  { echo a; echo b >> "$TD/both.txt"; } > "$TD/both.txt" 2> "$TD/bt.err"
  [ "$(tr '\n' ',' < "$TD/both.txt")" = 'a,b,' ] || return 1
  [ ! -s "$TD/bt.err" ] || return 1

  ( cd "$TD" && "$B" -c '{ echo o1; echo o2; } > f_outer.txt; echo o3 > f_outer.txt; { echo a1; } >> f_outer.txt' > ro1.out 2> ro1.err )
  [ "$(tr '\n' ',' < "$TD/f_outer.txt")" = 'o3,a1,' ] || return 1
  [ ! -s "$TD/ro1.err" ]
}

a_status_lists_and_errexit_boundaries() {
  ( exit 4 ) && echo never_ran > "$TD/and.out"
  local r_and=$?
  ( exit 4 ) || echo fallback_ran > "$TD/or.out"
  local r_or=$?
  [ "$r_and" -eq 4 ] && [ ! -s "$TD/and.out" ] || return 1
  [ "$r_or" -eq 0 ] && [ "$(cat "$TD/or.out")" = 'fallback_ran' ] || return 1

  local oe
  oe=$("$B" -c 'set -e; { false; echo GROUP_OR; } || true; echo OUTER_OK' 2> "$TD/oe.err")
  [ "$oe" = $'GROUP_OR\nOUTER_OK' ] || return 1
  [ ! -s "$TD/oe.err" ] || return 1

  "$B" -c 'set -e; { false; echo NEVER_AFTER_FALSE; }; echo NEVER_AFTER_GROUP' > "$TD/ge.out" 2> "$TD/ge.err"
  local ger=$?
  [ "$ger" -ne 0 ] && [ ! -s "$TD/ge.out" ] && [ ! -s "$TD/ge.err" ]
}

a_nested_scope_and_env_chain() {
  local v='L0'
  local outer_seen inner_seen
  inner_seen=$(
    v='S1'
    {
      v='G1'
      printf '%s' "$v" > "$TD/sub_inner_v.txt"
    }
    printf '%s' "$v"
  )
  # outer group and subshell combination
  local combo_out
  combo_out=$(
    v='OUT_G'
    ( v='IN_SUB'; { v='IN_GRP'; }; printf '%s,' "$v" > "$TD/nested_sub_v.txt" )
    printf '%s' "$v"
  )
  [ "$combo_out" = 'OUT_G' ] || return 1
  [ "$(cat "$TD/nested_sub_v.txt")" = 'IN_GRP,' ] || return 1
  [ "$v" = 'L0' ] || return 1

  export EV='EV_L0'
  local child_ev
  child_ev=$(
    export EV='EV_S'
    { export EV='EV_G'; }
    "$B" -c 'printf "%s" "$EV"'
  )
  local parent_ev
  parent_ev=$("$B" -c 'printf "%s" "$EV"')
  [ "$child_ev" = 'EV_G' ] && [ "$parent_ev" = 'EV_L0' ]
}

a_command_substitution_is_subshell() {
  local v='before'
  local out
  out=$( v='inside'; printf '%s' "$v" )
  [ "$out" = 'inside' ] && [ "$v" = 'before' ] || return 1

  mkdir -p "$TD/cs_dir"
  local d_before d_cs
  d_before=$(pwd -P)
  out=$( cd "$TD/cs_dir" && pwd -P )
  d_cs=$(pwd -P)
  [ "$d_cs" = "$d_before" ] && [ "$out" = "$TD/cs_dir" ] || return 1

  local x y
  x=$(exit 42); local xrc=$?
  y=$(printf hello); local yrc=$?
  [ "$xrc" -eq 42 ] && [ -z "$x" ] && [ "$yrc" -eq 0 ] && [ "$y" = 'hello' ] || return 1

  local mix
  mix=$( ( cd "$TD/cs_dir"; pwd -P ) )
  [ "$mix" = "$TD/cs_dir" ] && [ "$(pwd -P)" = "$d_before" ]
}

a_loop_stdin_consumption_and_safe_redirect() {
  printf '1\n2\n3\n4\n' > "$TD/four.txt"
  local eaten safe
  eaten=$( { while IFS= read -r line; do { read -r extra; }; printf '%s:%s,' "$line" "${extra:-none}"; done; } < "$TD/four.txt" 2> "$TD/eat.err" )
  [ ! -s "$TD/eat.err" ] || return 1
  [ "$eaten" = '1:2,3:4,' ] || return 1

  safe=$( while IFS= read -r line; do { read -r extra < /dev/null || true; }; printf '%s:%s,' "$line" "${extra:-EMPTY}"; done < "$TD/four.txt" 2> "$TD/safe.err" )
  [ ! -s "$TD/safe.err" ] || return 1
  [ "$safe" = '1:EMPTY,2:EMPTY,3:EMPTY,4:EMPTY,' ]
}

a_exit_code_range_and_nested_status_masking() {
  ( exit 260 ) 2> "$TD/e260.err"; local e260=$?
  ( exit 257 ) 2> "$TD/e257.err"; local e257=$?
  "$B" -c 'exit -1' 2> "$TD/eneg.err"; local eneg=$?
  "$B" -c '{ exit 258; }' 2> "$TD/e258.err"; local e258=$?
  [ "$e260" -eq 4 ] && [ "$e257" -eq 1 ] && [ "$eneg" -eq 255 ] && [ "$e258" -eq 2 ] || return 1
  [ ! -s "$TD/e260.err" ] && [ ! -s "$TD/e257.err" ] && [ ! -s "$TD/eneg.err" ] && [ ! -s "$TD/e258.err" ] || return 1

  ( { ( exit 6 ); } ) 2> "$TD/n1.err"; local n1=$?
  ( { ( exit 6 ); echo still; } ) > /dev/null 2> "$TD/n2.err"; local n2=$?
  ( { ( exit 6 ); exit; } ) 2> "$TD/n3.err"; local n3=$?
  [ "$n1" -eq 6 ] && [ "$n2" -eq 0 ] && [ "$n3" -eq 6 ] || return 1
  [ ! -s "$TD/n1.err" ] && [ ! -s "$TD/n2.err" ] && [ ! -s "$TD/n3.err" ]
}

KEYS=(
  errexit_ignored_when_subshell_status_tested
  pipefail_and_pipestatus_group_status
  fd_offset_shared_vs_fresh_open
  exit_trap_inheritance_and_replacement
  nested_block_redirection_composition
  status_lists_and_errexit_boundaries
  nested_scope_and_env_chain
  command_substitution_is_subshell
  loop_stdin_consumption_and_safe_redirect
  exit_code_range_and_nested_status_masking
)

FUNCS=(
  a_errexit_ignored_when_status_tested
  a_pipefail_and_pipestatus_group_status
  a_fd_offset_shared_vs_fresh_open
  a_exit_trap_inheritance_and_replacement
  a_nested_block_redirection_composition
  a_status_lists_and_errexit_boundaries
  a_nested_scope_and_env_chain
  a_command_substitution_is_subshell
  a_loop_stdin_consumption_and_safe_redirect
  a_exit_code_range_and_nested_status_masking
)

FAILED_LIST=""
for i in "${!KEYS[@]}"; do
  (
    "${FUNCS[$i]}"
  ) > "$TD/chk_${i}.out" 2> "$TD/chk_${i}.err"
  rc=$?
  if [ "$rc" -ne 0 ] || [ -s "$TD/chk_${i}.err" ]; then
    FAILED_LIST="${FAILED_LIST}${KEYS[$i]},"
  fi
done

cd "$D0"
rm -rf "$TD"

if [ -n "$FAILED_LIST" ]; then
  printf 'FAILED:%s\n' "${FAILED_LIST%,}"
  exit 1
fi

for k in "${KEYS[@]}"; do
  printf '%s=true\n' "$k"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
errexit_ignored_when_subshell_status_tested=true
pipefail_and_pipestatus_group_status=true
fd_offset_shared_vs_fresh_open=true
exit_trap_inheritance_and_replacement=true
nested_block_redirection_composition=true
status_lists_and_errexit_boundaries=true
nested_scope_and_env_chain=true
command_substitution_is_subshell=true
loop_stdin_consumption_and_safe_redirect=true
exit_code_range_and_nested_status_masking=true
```

严格模式 `set -e` 和管道状态码的组合是 Bash 脚本翻车重灾区，`errexit_ignored_when_subshell_status_tested=true` 与 `pipefail_and_pipestatus_group_status=true` 给出了 Bash 手册里明文规定但在实战中极容易忘的两条硬规则。第一条是 `-e` 的忽略上下文传播：把子 shell 放在 `||` 左侧时（临时脚本里写 `( set -e; false; echo IN_OR_SUB ) || true`），即使你在子 shell 里**显式写了** `set -e`，`false` 失败后子 shell 依然继续执行并打印了 `'IN_OR_SUB'`，随后执行 `|| true` 和下一行 `'AFTER_OR'`，脚本整体退出码 `0`。因为 Bash 手册规定：只要复合命令或函数的返回值处在被测试的上下文里（`||` 或 `&&` 列表左侧、`if`/`while`/`until` 条件、`!` 后面），`-e` 就对它内部所有命令失效，连内部显式 `set -e` 也救不回来。`if` 条件版同样验证了这一点：`if ( set -e; false; echo IN_IF_SUB ); then ...` 打印出 `'IN_IF_SUB'` 后条件判断为真并打出 `'IF_TRUE'`（因为 `echo` 是子 shell 最后一条命令且返回 `0`，外层条件自然为真）。对照不放 `||`/`if` 的普通独立子 shell `( set -e; false; echo SHOULD_NOT_RUN )`，子 shell 确实在 `false` 处中止了、危险语句没打印，而外层脚本自身没开 `-e` 所以继续打印了 `'PARENT_KEEPS_RUNNING'`。这对写「可复用严格函数/子 shell 包装器」的人是个重要警告：调用方一旦用 `result` 捕获结果后经 `||` 接兜底命令的调用方式 或 `if your_strict_subshell; then` 包住它，里面的 `-e` 就被静默关掉了，组内命令必须自己用 `&&` 显式短路或显式判断返回码。 `pipefail` 与 `PIPESTATUS` 在分组面前的表现也很值得细看。子进程开 `set -o pipefail` 后跑 `{ false; echo hi; } | cat >/dev/null` 管道整体退出码是 **`0`**，而 `{ echo hi; false; } | cat >/dev/null` 管道退出码是 `1`——原因不是 `pipefail` 失灵，而是管道每个阶段的退出码本身就是这个组的退出码：`{ false; echo hi; }` 作为当前 shell 的一段代码组执行完后，最后一句 `echo hi` 返回 `0`，这个阶段的退出码就已经变成 `0` 了，`pipefail` 只能看到各阶段最终的退出码，看不到组内部曾经失败过的单条命令。对简单失败的 `{ false; } | cat` 则验证了开 `pipefail` 时返回 `1`、不开时返回 `0` 的正常对照。`PIPESTATUS` 数组的实测值同样说明问题：`{ false; echo ok; } | { cat >/dev/null; }` 这条管道不带 `pipefail` 时 `$?` 为 `0` 且 `PIPESTATUS` 两个元素拼出 `'0,0'`；而 `{ false; } | { cat >/dev/null; }` 的 `$?` 仍为 `0`（只看最后一个阶段的 `cat` 成功），但 `PIPESTATUS` 是 `'1,0'`——第一个阶段退出码是 `1` 被完整记录在 `PIPESTATUS[0]` 里只是没反映到整体 `$?` 上。注意 `PIPESTATUS` 数组在下一条任意命令执行后就会被刷新，读取或保存它的元素必须紧跟在目标管道之后的下一条命令里完成（本测试就是同一条 `printf` 参数展开里立即取出的，双版本结果一致）。

文件描述偏移共享与 `trap` 继承打破了「子 shell 完全隔离一切」的朴素想象，对应 `fd_offset_shared_vs_fresh_open=true` 和 `exit_trap_inheritance_and_replacement=true`。看文件偏移实验：四行文本文件依次是 `a`、`b`、`c`、`d`，外层花括号组用 `< lines.txt` 把标准输入重定向到该文件后，先 `read -r x` 读到 `'a'`，接着子 shell 内 `( read -r y ... )` 读一行并写入内部留证文件，最后组内再 `read -r z`：结果外层组捕获到的字符串是 `'a,EMPTY,c'`——`x` 是 `'a'`，中间 `y` 没有传回外层组所以外层变量展开默认占位为 `EMPTY`，而组内接着读到的 `z` 居然是 **`'c'` 而不是 `'b'`**！子 shell 内写出的留证文件内容是 `'b'`，证明子 shell 确实读走了第二行。原因是子 shell 通过 `fork` 继承了父 shell 已经打开的同一个**打开文件描述（open file description）**，父子进程共享同一个内核文件偏移指针：子 shell `read` 把偏移推过了 `b`，子 shell 变量 `y` 虽然隔离销毁了，但**文件指针的前进是内核级共享的不可逆副作用**！如果改成子 shell 内自己重新打开文件 `( read -r sx < lines.txt ... )` 呢？实测留证内层读到了 `'a'`，而外层组随后读 `sz` **也读到了 `'a'`**——因为子 shell 里的 `< 文件名` 重新 `open` 创建了一个独立的打开文件描述（偏移从 0 开始），根本没有动父组继承的那个 fd 的内核偏移。这条规律同样解释了循环读文件时的位置漂移问题。 `EXIT` trap 的继承与触发规则更是把「陷阱表继承」和「退出时是否执行」两件事分得清清楚楚。在父 shell 设置 `trap 'echo ORIG_EXIT' EXIT` 后，普通子 shell `( echo IN_SUB )` 的输出顺序是 `'IN_SUB'`、`'OUT_SUB'`、`'ORIG_EXIT'`——`ORIG_EXIT` **只出现一次**（在父 shell 最终退出时执行），子 shell 结束时**没有**执行它；即便子 shell 内显式写 `exit 3` 退出（脚本捕获外层整体输出为 `IN_SUB_E`、`OUTER_E`、最后单个 `ORIG_EXIT` 拼接）也一样不在子 shell 触发继承来的 EXIT trap。但你在子 shell 里运行 `trap -p EXIT` 打印陷阱定义时，输出的字符串里**确实包含** `'ORIG_EXIT'`，而且子 shell 结束后父 shell 的 `trap -p EXIT` 里也仍有 `'ORIG_EXIT'`——也就是说子 shell **继承了 EXIT trap 的定义（所以 `trap -p` 看得到），但 Bash 只会在子 shell 内被显式重新设置 EXIT trap 时才在子 shell 退出时执行它**。一旦子 shell 内自己写了 `trap 'echo NEW_SUB_EXIT' EXIT`，执行序列立刻变成 `S_BODY`、`NEW_SUB_EXIT`、`S_AFTER`、`ORIG_EXIT`：子 shell 自己的新 EXIT trap 在子 shell 结束时执行，父 shell 原来的 EXIT trap 完好保留并在父 shell 结束时执行。花括号组则完全相反：组内 `{ trap 'echo NEW_EXIT' EXIT; ...; }` 是在当前 shell 直接改 trap 表，结果输出为 `G_BODY`、`G_AFTER`、`NEW_EXIT`——**原先的 `ORIG_EXIT` 彻底消失了**，因为它被新 trap 覆盖替换，永远不再执行。所以实践口诀很直接：想给一个代码块配一个用完即焚的临时 `EXIT` 清理 trap，就用子 shell `( trap '...' EXIT; ... )` 包起来，千万别在共享主 shell 的花括号组里随手覆盖 `EXIT` trap，否则会把调用方已有的清理钩子弄丢。

重定向嵌套与条件列表的组合规则由 `nested_block_redirection_composition=true` 和 `status_lists_and_errexit_boundaries=true` 验证。嵌套重定向测试 `{ ( echo s1; echo s2 > sub_inner.txt ); echo g1; } > mix.txt` 中，外层组先把 fd1 指到 `mix.txt`；里面的子 shell 继承了组的 fd1，子 shell 里没单独重定向的 `echo s1` 自然写进 `mix.txt`，而 `echo s2 > sub_inner.txt` 的独立重定向覆盖该命令 fd1 写进 `sub_inner.txt`；子 shell 结束后外层组继承的 fd1 依然是 `mix.txt`，所以 `'g1'` 接着写在 `'s1'` 后面——最终 `mix.txt` 行拼接是 `'s1,g1,'`，`sub_inner.txt` 只有 `'s2,'`，stderr 文件为 `0` 字节，内层命令重定向的局部覆盖绝不外溢到组后续命令。同一文件内外重定向与追加符交互中，`{ echo a; echo b >> both.txt; } > both.txt` 的结果是 `'a,b,'`（外层 `>` 打开时截断一次并定位在文件头，`echo a` 写入一行后内层 `>>` 以追加模式独立打开同一文件在末尾写入 `'b'`，两者顺序拼接）；而按顺序执行组写 `> f_outer.txt`、再单条 `echo o3 > f_outer.txt`、再组追加 `>> f_outer.txt` 后，`f_outer.txt` 内容是 `'o3,a1,'`——中间那次独立的 `>` 把前一组写的 `o1, o2` 截断清掉只留下 `o3`，最后组 `>>` 把 `a1` 追加在末尾。再次印证：**是否截断取决于每一次文件打开动作，只有共享同一次重定向打开的代码块才不会互相覆盖**。 状态码与 `&&`/`||` 及外层 `-e` 的组合也全部实测钉死。`( exit 4 ) && echo never_ran` 执行后 `never_ran` 没写进文件（文件 0 字节），紧接着读 `$?` 得到 **`4`**——`&&` 列表左侧失败短路时整个列表状态就是左侧的失败状态 `4`，不会被清成 `0`。`( exit 4 ) || echo fallback_ran` 执行后文件里是 `'fallback_ran'` 且 `$?` 为 `0`（`||` 触发了兜底命令，最后执行的是返回 `0` 的 `echo`）。在子进程外层开 `set -e` 再跑 `set -e; { false; echo GROUP_OR; } || true; echo OUTER_OK` 时，输出精确包含 `'GROUP_OR'` 和 `'OUTER_OK'` 两行——花括号组放在 `||` 左侧同样让整个组内 `-e` 失效（与第一项子 shell 的规则完全一致）；而把组独立放在外层 `-e` 下执行 `{ false; echo NEVER_AFTER_FALSE; }` 时，子进程退出码非零，标准输出文件为 `0` 字节（`NEVER_AFTER_FALSE` 和后面的 `NEVER_AFTER_GROUP` 一个都没执行）、stderr 也为 `0` 字节（内建 `false` 命令本身静默失败不打印文本）——独立花括号组不隔离 `-e`，`-e` 触发时会连同当前 shell 一起在组内失败命令处终止。

嵌套作用域与命令替换把 `{}`、`()` 和 `$(...)` 放进同一个模型就能全部串起来，对应 `nested_scope_and_env_chain=true` 和 `command_substitution_is_subshell=true`。先看三层嵌套：外层命令替换 `$( ... )` 内先把变量设为 `'OUT_G'`，再进子 shell 改成 `'IN_SUB'`，子 shell 内又进花括号组改成 `'IN_GRP'` 并写入留证文件，退出子 shell 后外层命令替换打印当前变量。实测打印结果是 `'OUT_G'`，而留证文件里是 `'IN_GRP,'`——花括号组改变的是**它所在的那一层当前 shell**：直接写在主脚本里时改主 shell，嵌在 `( ... )` 子 shell 里时就改子 shell 的变量（把子 shell 的 `'IN_SUB'` 改成了 `'IN_GRP'`），退出这层子 shell 后外层自然恢复为自己的 `'OUT_G'`，最外面主脚本的原变量 `'L0'` 也一点没变。环境变量导出链同样自洽：主脚本 `export` 值 `'EV_L0'`，子 shell 改成 `'EV_S'` 后组内再导出 `'EV_G'`，在组后子 shell 内启动的外部 `bash -c` 子进程读到的是 `'EV_G'`，回到主脚本再启动外部 `bash -c` 读到的仍是 `'EV_L0'`——环境变量沿「父进程 -> 子进程」方向继承传递，组在同一进程内直接改写，子 shell 改完不会影响上一级进程。 命令替换 `$( ... )` 本质上就是子 shell，除了改变量不传出（`v` 保持 `'before'` 而 `out` 是 `'inside'`）、在里面 `cd` 到子目录后主 shell 的 `pwd -P` 完全不变（`out` 拿到子目录绝对路径而主 shell 物理目录仍是原目录，多套一层嵌套子 shell 的 `mix` 变量承接嵌套子 shell 目录输出的写法 也同样保持主目录不变）之外，它还带一条纯赋值语句退出码规则：`x = $(exit 42)` 形式的纯赋值命令（即左侧赋值后面不接任何普通命令）执行完读取 `$?` 得到 **`42`**，`x` 为空字符串；而 RHS 命令成功的 `y = $(printf hello)` 返回码 `0` 且 `y` 为 `'hello'`。这条规则衍生出一个几乎所有 Bash 老手都踩过的坑：如果在函数里写一行 `local x=$(exit 42)`，本机双版本实测下一行立刻读 `$?` 得到的是 **`0`**！因为带上 `local`（或 `export`、`declare`）后这行就不再是「纯赋值命令」而是调用 `local` 内建命令，内建命令自身执行成功返回 `0` 把命令替换的 `42` 盖掉了；而拆成两行先 `local x` 再写纯赋值 `x = $(exit 42)`，下一行 `$?` 就是准确的 **`42`**（本机已实测分别为 `0` 和 `42`）。所以函数内捕获命令输出与状态码时，务必「先声明变量、再单独赋值、马上读 `$?`」三步分开写。 最后两项处理循环输入流争抢与退出码范围边界，`loop_stdin_consumption_and_safe_redirect=true` 和 `exit_code_range_and_nested_status_masking=true` 在双版本上结果一致。标准输入争抢测试把含 `1` 到 `4` 四行的文件重定向给整个花括号组里的 `while read` 循环，循环体里又调了一句不带独立输入重定向的内层 `read extra`：结果循环拼接输出是 `'1:2,3:4,'` 且 stderr 为空——外层的 `read line` 读了第 `1` 行后，内层花括号组里的 `read extra` 因为**共享同一个标准输入 fd 0** 直接从流里抢走了第 `2` 行，下一轮外层 `read` 拿到第 `3` 行又被内层抢走第 `4` 行，四行数据一轮配对后循环直接读到 EOF 结束！这就是在 `while read` 循环里调用 `ssh`、数据库客户端或某些会读 stdin 的工具时循环莫名少跑一半迭代的同一根因（不是分组出了问题，是内层程序偷吃了循环的输入流）。给内层命令加上自己的 `< /dev/null` 输入重定向后，对照结果立刻变成 `'1:EMPTY,2:EMPTY,3:EMPTY,4:EMPTY,'`——内层从 `/dev/null` 读立即 EOF 不消费外层输入，外层循环完整处理了全部 `4` 行。工程做法是把循环里所有不需要标准输入的命令或工具调用统一重定向输入，或者用花括号组把要隔离 stdin 的一组命令包起来统一加 `< /dev/null`，千万别指望加花括号组就能挡住子命令读 stdin。 退出码范围与嵌套状态传播也有精确的数字边界。本机实测 `( exit 260 )` 的 `$?` 是 **`4`**（`260` 除以 `256` 取余）、`( exit 257 )` 是 **`1`**、`exit -1` 是 **`255`**、花括号组 `{ exit 258; }` 子进程退出码是 **`2`**（`258 mod 256`）——进程退出码在交给外层 `$?` 时被截断为 `0` 到 `255` 的无符号 8 位整数，自定义业务退出码不要设计超过 `255` 的值（并注意 Bash 惯例里大于 `128` 的值常用于表示被信号终止，自定义码选在 `1` 到 `125` 区间更稳妥）。嵌套状态屏蔽的三连对照更是清晰：`( { ( exit 6 ); } )` 返回 `6`（内层子 shell 的 `6` 是内层组最后执行的命令状态，又是外层子 shell 最后执行的命令状态，一路原样传出来）；`( { ( exit 6 ); echo still; } )` 返回 `0`（外层组在内层子 shell 退出 `6` 后又执行了成功的 `echo still`，把组的退出码刷新成了 `0`）；而写成 `( { ( exit 6 ); exit; } )` 时返回码精确恢复为 **`6`**——**不带参数的裸 `exit` 会沿用执行 `exit` 之前上一条命令的 `$?` 作为退出状态**，在捕获到失败命令后紧跟一句裸 `exit` 就能把刚刚那个失败码原封不动地带出子 shell 或脚本，不需要另开变量保存，比中间隔了其他命令再写 `exit $?` 可靠得多。

## 注意事项与适用边界

- 「花括号组改当前 shell 变量与目录」仅在组前台且不在管道中成立；一旦加 `&` 后台执行或放进默认管道左侧，实际都在子进程环境里跑。
- 子 shell 隔离变量、目录和 `set` 开关，但不隔离已继承文件描述的内核读写偏移，也不撤销已发生的打印、写文件等外部副作用。
- 用子 shell 局部开启严格模式时，不要让它处于或短路列表左侧、与列表非末位或条件判断位置，否则 Bash 会在内部忽略严格退出开关。
- 函数内写 `local x=$(cmd)` 会把 `$?` 变成内建 `local` 的 `0`，掩盖命令失败码；应拆成先声明再纯赋值两行后立即读取状态码。

