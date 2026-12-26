---
title: Bash select 菜单 stderr 与 REPLY 状态实测避坑
slug: bash-select-menu-ps3-reply-stderr-eof
summary: 掌握 select 菜单走 stderr、非法与空行输入差异、REPLY 与 EOF 退出码规则。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-25'
publishedAt: '2026-09-25'
tags:
- bash
- select
- shell
- ps3
- terminal
---

本篇拆解 Bash 内置 `select` 菜单循环在脚本与重定向环境下的真实行为，重点讲清 `PS3` 提示符与菜单的输出去向、`REPLY` 和循环变量的赋值时机、空行与非法输入的不同分支，以及 EOF 和 `set -e` 共同作用时的退出状态规则。

很多人第一次用 `select` 时默认它像普通 `read` 一样工作：非数字就报错、敲回车就进入循环体、循环自然结束返回 0。实测恰好相反——`select` 的整套菜单和 `PS3` 提示默认全部写到 stderr，stdout 只出现循环体自己打印的内容；非法编号把循环变量清空成空字符串却照常执行循环体；单独一个空行反而跳过循环体并重印整张菜单。

本篇在 runner 默认的 Cygwin Bash 5.3.20 上编写断言，并把核心用例子进程交给 `C:/Program Files/Git/bin/bash.exe`（MSYS Git Bash 5.2.26）复核字节级一致性。你会看到 `PS3` 未设置与设为空字符串的区别、输入末尾缺换行符时的特殊处理、`set -e` 对循环复合命令与函数返回值的差异、多列菜单与 `COLUMNS` 的关系，以及嵌套 `select` 争抢同一个标准输入 fd 的经典事故。

## 操作与核心参数

下面这份 Bash 脚本把交互菜单与标准输出彻底分开运行：把 `select` 的 stderr（菜单和 `PS3` 提示）重定向到临时日志文件，把循环体收集的选择结果单独打印出来，并依次展示有效输入、越界编号、空行输入之后的 `REPLY` 与循环变量变化、EOF 与 `break` 的退出码差异，以及 `set -e` 下循环本身的免疫行为。所有临时文件在退出时自动清理。

```bash
#!/usr/bin/env bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

printf '2\n99\n\n1\n' > "$tmp/answers.txt"
PS3="Pick> "
select item in alpha beta gamma; do
    printf 'item=[%s] reply=[%s]\n' "$item" "$REPLY" >> "$tmp/body.log"
done < "$tmp/answers.txt" 2>"$tmp/menu.log" >"$tmp/sel_stdout.log"
eof_rc=$?

cat "$tmp/body.log"
printf 'eof_loop_rc=%s\n' "$eof_rc"
menu_occ=$(grep -o '1) alpha' "$tmp/menu.log" | wc -l)
prompt_cnt=$(grep -o 'Pick> ' "$tmp/menu.log" | wc -l)
printf 'menu_occurrences=%s prompt_prints=%s\n' "$((menu_occ))" "$((prompt_cnt))"
sel_out_bytes=$(wc -c < "$tmp/sel_stdout.log")
printf 'select_own_stdout_bytes_on_eof=%s\n' "$((sel_out_bytes))"

printf '2\n' > "$tmp/one.txt"
select x in red green blue; do
    printf 'break_pick=[%s] reply=[%s]\n' "$x" "$REPLY"
    break
done < "$tmp/one.txt" 2>"$tmp/menu_break.log"
break_rc=$?
printf 'break_loop_rc=%s\n' "$break_rc"

select x in a b; do
    printf 'unreachable\n'
done < /dev/null 2>"$tmp/empty_menu.log" >"$tmp/empty_out.log" || printf 'done_or_branch_ran=true\n'

(
    set -e
    PS3="Strict> "
    select y in a b; do :; done < /dev/null 2>"$tmp/strict_menu.log" >"$tmp/strict_out.log"
    printf 'set_e_survived_loop_eof=true\n'
)

exit 0
```

| 本机实测行为（5.3.20 与 5.2.26） | 作用与默认值 | 本机实测行为（5.3.20 与 5.2.26） |
|---|---|---|
| `PS3` 提示符变量及其未设置时的回退提示 | 控制每次读取输入前打印的提示文本，默认回退为井号加问号的提示形式 | 非交互 Bash 初始未设置 `PS3`，此时打印 `#? `；显式设为空字符串则完全不打印提示，只打印菜单 |
| `select` 菜单与提示的 stderr 输出流 | 由编号序号、右括号空格与菜单单词共同组成的多行菜单文本 | 整张菜单和 `PS3` 全部写到 stderr（fd 2）；`select` 在 EOF 退出时还会往 stdout 额外写一个换行符 |
| `select` 循环变量名与特殊变量 `REPLY` | 循环变量接收选中的词，`REPLY` 接收用户输入的原始文本内容 | 合法输入设两者；非法输入把循环变量置为空串但保留原始 `REPLY`；循环变量若命名成 `REPLY` 则覆盖原输入 |
| `select` 空行输入与含空白的非空行分支 | 用户只敲回车产生纯空行；含有空格字符的行属于非空输入行 | 纯空行不执行循环体、重印完整菜单加提示；两个空格的行被当作非法输入，照常执行循环体且循环变量为空 |
| `EOF` 输入耗尽与 `break` 主动跳出循环 | stdin 耗尽触发 EOF；在循环体里执行 `break` 则主动跳出当前循环 | EOF 使循环状态码为 1、清空 `REPLY` 但保留上次循环变量；`break` 使状态码为 0 且保留 `REPLY` 与循环变量 |
| `done` 之后的输入重定向与管道位置语法 | 循环默认从标准输入 stdin（文件描述符 0）读取用户输入的答案 | 重定向或逻辑或必须写在 `done` 之后（如 `done < file`）；管道喂入会让循环在子 shell 运行导致变量修改丢失 |
| `in` 词列表展开方式与 `COLUMNS` 列宽变量 | `in` 后面的单词列表决定菜单项数量与文字；`COLUMNS` 影响横向排布 | 未加引号变量按单词拆分多列项，加双引号变成单个含空格菜单项；`COLUMNS=40` 出现按列编号的多列布局 |

## 批处理脚本中的交互确认菜单改造与排错

假设你在给团队写一个清理过期构建产物的运维脚本，需要列出候选目录让操作者选一个处理，同时希望脚本里用管道收集执行结果、或者把操作记录写到标准输出再重定向到日志文件。同事最初把菜单信息当成普通输出理解，写了类似 `menu_result=$(run_menu)` 的命令替换去捕获用户选择，结果发现捕获回来的内容里混着循环体输出和莫名其妙的空行，而菜单本身在终端上直接刷屏，还有同事测试时发现明明输入了 99 却走进了默认分支把循环变量当成空目录名去拼路径。

正确的交互式管道架构应当利用 `select` 把界面（菜单与 `PS3`）写到 stderr、把业务结果写到 stdout 的天然分工：循环体内只做结构化记录或把最终结果写到指定的输出文件描述符，不要在循环体里混入未经约定的调试 echo；对每一次循环迭代先用 `case "$REPLY" in` 显式分流——空输入之外的非法文本（非数字、0、负数、超出范围的数字）对应循环变量为空但 `REPLY` 保留原文，可以统一提示「输入无效，请重新选择」并 `continue`；如果希望支持直接输入字母 `q` 退出，就在 `case` 里增加 `q|quit` 分支主动 `break`，因为输入 `q` 时循环变量为空而 `REPLY` 正好是字母 q，配合 `case` 处理非常自然。

批量非交互测试或自动化回放时，不要写成 `select x in a b < answers.txt; do`（会在 `<` 处直接报语法错误），而要写成 `select x in a b; do ... done < answers.txt` 或在外层调用脚本时用 `< answers.txt` 重定向 stdin，并保证答案文件的每一行都以换行符结尾（用 `printf '2\n'` 而不是 `printf '2'`），否则最后一行没有换行符会被 `select` 当作 EOF 之前的残行跳过循环体。若外层还有 `while read` 也在读同一个 stdin，要给外层文件单独开文件描述符（如 fd 3 配合 `read -u 3`）读取，避免内层 `select` 把外层的下一行数据悄悄吃掉；在 `set -e` 脚本里调用以 `select` 结尾的函数时，用 `if 函数名; then ... else ... fi` 显式接住 EOF 返回的非零状态。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
export LC_ALL=C
WORK=$(mktemp -d "D:/tmp/bf/subagent_0925/sel_w.XXXXXX") || exit 1
trap 'rm -rf "$WORK"' EXIT
GIT_BASH="C:/Program Files/Git/bin/bash.exe"

expect_bytes() {
  local got
  got=$(cat "$2"; printf '\001') || return 1
  got=${got%$'\001'}
  if [[ "$got" != "$1" ]]; then
    printf 'MISMATCH %s exp=[%s] got=[%s]\n' "$2" "$1" "$got" >&2
    return 1
  fi
}
run_inner() {
  local tag="$1" bin="$2" script="$3"
  shift 3
  if [[ $# -gt 0 ]]; then
    "$bin" "$script" "$@" < "$1" > "$WORK/$tag.out" 2> "$WORK/$tag.err"
  else
    "$bin" "$script" < /dev/null > "$WORK/$tag.out" 2> "$WORK/$tag.err"
  fi
  local rc=$?
  printf '%s' "$rc"
}
make_in() { printf '%s' "$2" > "$WORK/$1.in"; }


c1() {
  make_in c1 $'2\n'
  cat > "$WORK/c1.sh" <<'EOF'
PS3="Pick> "
select x in alpha beta gamma; do
  printf 'picked=%s raw=%s\n' "$x" "$REPLY"
  break
done
EOF
  local rc; rc=$(run_inner c1 bash "$WORK/c1.sh" "$WORK/c1.in")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'picked=beta raw=2\n' "$WORK/c1.out" || return 1
  expect_bytes $'1) alpha\n2) beta\n3) gamma\nPick> ' "$WORK/c1.err"
}

c2() {
  cat > "$WORK/c2.sh" <<'EOF'
[[ -z "${PS3+x}" ]] || exit 9
select x in aa bb; do printf 'G:%s\n' "$x"; break; done < "$1" 2>"$2"
PS3=""
select x in aa bb; do printf 'G:%s\n' "$x"; break; done < "$3" 2>"$4"
EOF
  make_in c2a $'1\n'; make_in c2b $'2\n'
  local rc; rc=$(run_inner c2 bash "$WORK/c2.sh" "$WORK/c2a.in" "$WORK/c2a.err" "$WORK/c2b.in" "$WORK/c2b.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'G:aa\nG:bb\n' "$WORK/c2.out" || return 1
  expect_bytes $'1) aa\n2) bb\n#? ' "$WORK/c2a.err" || return 1
  expect_bytes $'1) aa\n2) bb\n' "$WORK/c2b.err"
}

c3() {
  make_in c3 $'2\n99\nabc\n'
  cat > "$WORK/c3.sh" <<'EOF'
PS3="P> "
select x in alpha beta gamma; do
  printf 'B:[%s]:[%s]\n' "$x" "$REPLY"
done
printf 'loop_rc=%s REPLY=[%s] x=[%s]\n' "$?" "$REPLY" "$x"
EOF
  local rc; rc=$(run_inner c3 bash "$WORK/c3.sh" "$WORK/c3.in")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'B:[beta]:[2]\nB:[]:[99]\nB:[]:[abc]\n\nloop_rc=1 REPLY=[] x=[]\n' "$WORK/c3.out" || return 1
  expect_bytes $'1) alpha\n2) beta\n3) gamma\nP> P> P> P> ' "$WORK/c3.err"
}

c4() {
  cat > "$WORK/c4.sh" <<'EOF'
PS3="P> "
select x in aa bb; do printf 'A_BODY:%s\n' "$x"; done < "$1" 2>"$2"
printf 'a_rc=%s\n' "$?"
select x in aa bb; do printf 'B_BODY:%s\n' "$x"; done < "$3" 2>"$4"
printf 'b_rc=%s\n' "$?"
EOF
  make_in c4a $'\n\n'; make_in c4b $'\n2\n'
  local rc; rc=$(run_inner c4 bash "$WORK/c4.sh" "$WORK/c4a.in" "$WORK/c4a.err" "$WORK/c4b.in" "$WORK/c4b.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'\na_rc=1\nB_BODY:bb\n\nb_rc=1\n' "$WORK/c4.out" || return 1
  expect_bytes $'1) aa\n2) bb\nP> 1) aa\n2) bb\nP> 1) aa\n2) bb\nP> ' "$WORK/c4a.err" || return 1
  expect_bytes $'1) aa\n2) bb\nP> 1) aa\n2) bb\nP> P> ' "$WORK/c4b.err"
}

c5() {
  cat > "$WORK/c5.sh" <<'EOF'
PS3="P> "
select x in one two three; do printf 'V:%s:%s\n' "$x" "$REPLY"; done < "$1" 2>"$2"
printf 'rc=%s reply=[%s] x=[%s]\n' "$?" "$REPLY" "$x"
select x in one two three; do printf 'W:%s:%s\n' "$x" "$REPLY"; break; done < "$3" 2>"$4"
printf 'rc=%s reply=[%s] x=[%s]\n' "$?" "$REPLY" "$x"
EOF
  make_in c5a $'1\n'; make_in c5b $'3\n'
  local rc; rc=$(run_inner c5 bash "$WORK/c5.sh" "$WORK/c5a.in" "$WORK/c5a.err" "$WORK/c5b.in" "$WORK/c5b.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'V:one:1\n\nrc=1 reply=[] x=[one]\nW:three:3\nrc=0 reply=[3] x=[three]\n' "$WORK/c5.out" || return 1
  expect_bytes $'1) one\n2) two\n3) three\nP> P> ' "$WORK/c5a.err" || return 1
  expect_bytes $'1) one\n2) two\n3) three\nP> ' "$WORK/c5b.err"
}

c6() {
  cat > "$WORK/c6.sh" <<'EOF'
PS3="P> "
select x in aa bb cc; do printf 'A:%s\n' "$x"; done < "$1" 2>"$2"
printf 'arc=%s xset=%s reply=[%s]\n' "$?" "${x+set}" "$REPLY"
select x in aa bb cc; do printf 'B:%s:%s\n' "$x" "$REPLY"; done < "$3" 2>"$4"
printf 'brc=%s x=[%s] reply=[%s]\n' "$?" "$x" "$REPLY"
EOF
  make_in c6a '2'; make_in c6b $'2\n3'
  local rc; rc=$(run_inner c6 bash "$WORK/c6.sh" "$WORK/c6a.in" "$WORK/c6a.err" "$WORK/c6b.in" "$WORK/c6b.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'\narc=1 xset= reply=[2]\nB:bb:2\n\nbrc=1 x=[bb] reply=[3]\n' "$WORK/c6.out" || return 1
  expect_bytes $'1) aa\n2) bb\n3) cc\nP> ' "$WORK/c6a.err" || return 1
  expect_bytes $'1) aa\n2) bb\n3) cc\nP> P> ' "$WORK/c6b.err"
}

c7() {
  make_in c7 $' 2 \n+1\n0\n  \n-1\n'
  cat > "$WORK/c7.sh" <<'EOF'
PS3="P> "
select x in alpha beta; do printf 'B:[%s]:[%s]\n' "$x" "$REPLY"; done
printf 'loop_rc=%s\n' "$?"
EOF
  local rc; rc=$(run_inner c7 bash "$WORK/c7.sh" "$WORK/c7.in")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'B:[beta]:[ 2 ]\nB:[alpha]:[+1]\nB:[]:[0]\nB:[]:[  ]\nB:[]:[-1]\n\nloop_rc=1\n' "$WORK/c7.out" || return 1
  expect_bytes $'1) alpha\n2) beta\nP> P> P> P> P> P> ' "$WORK/c7.err"
}

c8() {
  make_in c8ans $'3\n'
  cat > "$WORK/c8.sh" <<'EOF'
PS3="P> "
select x in red green blue; do printf 'sel=%s\n' "$x"; break; done < "$1"
printf 'after x=[%s] R=[%s]\n' "$x" "$REPLY"
EOF
  bash "$WORK/c8.sh" "$WORK/c8ans.in" < /dev/null > "$WORK/c8.out" 2> "$WORK/c8.err"
  [[ $? -eq 0 ]] || return 1
  expect_bytes $'sel=blue\nafter x=[blue] R=[3]\n' "$WORK/c8.out" || return 1
  expect_bytes $'1) red\n2) green\n3) blue\nP> ' "$WORK/c8.err" || return 1
  bash -n -c 'select x in a b; do :; done < foo' > "$WORK/n1.out" 2> "$WORK/n1.err" || return 1
  [[ ! -s "$WORK/n1.err" ]] || return 1
  bash -n -c 'select x in a b < foo; do :; done' > "$WORK/n2.out" 2> "$WORK/n2.err"
  [[ $? -eq 2 ]] || return 1
  bash -n -c 'select x in a b || break; do :; done' > "$WORK/n3.out" 2> "$WORK/n3.err"
  [[ $? -eq 2 ]] || return 1
  local e2 e3
  e2=$(cat "$WORK/n2.err"); e3=$(cat "$WORK/n3.err")
  [[ "$e2" == *'syntax error near unexpected token'* && "$e3" == *'syntax error near unexpected token'* ]]
}

c9() {
  make_in c9 $'2\n'
  cat > "$WORK/c9.sh" <<'EOF'
x=orig; REPLY=origR; PS3="P> "
cat "$1" | select x in a b; do printf 'pipe_body:%s\n' "$x"; done 2>"$2"
printf 'after_pipe x=[%s] R=[%s]\n' "$x" "$REPLY"
select x in a b; do x="redir_mod_$x"; break; done < "$1"
printf 'after_redir x=[%s] R=[%s]\n' "$x" "$REPLY"
EOF
  bash "$WORK/c9.sh" "$WORK/c9.in" "$WORK/c9p.err" < /dev/null > "$WORK/c9.out" 2> "$WORK/c9.err"
  [[ $? -eq 0 ]] || return 1
  expect_bytes $'pipe_body:b\n\nafter_pipe x=[orig] R=[origR]\nafter_redir x=[redir_mod_b] R=[2]\n' "$WORK/c9.out" || return 1
  expect_bytes $'1) a\n2) b\nP> ' "$WORK/c9.err" || return 1
  expect_bytes $'1) a\n2) b\nP> P> ' "$WORK/c9p.err"
}

c10() {
  [[ "$BASH_VERSION" == 5.3.* && -x "$GIT_BASH" ]] || return 1
  local gv; gv=$("$GIT_BASH" -c 'printf %s "$BASH_VERSION"') || return 1
  [[ "$gv" == 5.2.* ]] || return 1
  cat > "$WORK/x1.sh" <<'EOF'
PS3="P> "
i=0
select x in alpha beta gamma; do i=$((i+1)); printf 'iter%s:x=[%s],R=[%s]\n' "$i" "$x" "$REPLY"; done
printf 'LOOP_END rc=%s i=%s\n' "$?" "$i"
EOF
  make_in x1 $'2\n99\n\n1\n'
  local rc1 rc2
  rc1=$(run_inner x1c bash "$WORK/x1.sh" "$WORK/x1.in")
  rc2=$(run_inner x1g "$GIT_BASH" "$WORK/x1.sh" "$WORK/x1.in")
  [[ "$rc1" == 0 && "$rc2" == 0 ]] || return 1
  cmp -s "$WORK/x1c.out" "$WORK/x1g.out" && cmp -s "$WORK/x1c.err" "$WORK/x1g.err" || return 1
  expect_bytes $'iter1:x=[beta],R=[2]\niter2:x=[],R=[99]\niter3:x=[alpha],R=[1]\n\nLOOP_END rc=1 i=3\n' "$WORK/x1c.out" || return 1
  expect_bytes $'1) alpha\n2) beta\n3) gamma\nP> P> P> 1) alpha\n2) beta\n3) gamma\nP> P> ' "$WORK/x1c.err" || return 1
  cat > "$WORK/x2.sh" <<'EOF'
unset PS3
select x in aa bb; do printf 'G:%s\n' "$x"; break; done
EOF
  make_in x2 $'1\n'
  rc1=$(run_inner x2c bash "$WORK/x2.sh" "$WORK/x2.in")
  rc2=$(run_inner x2g "$GIT_BASH" "$WORK/x2.sh" "$WORK/x2.in")
  [[ "$rc1" == 0 && "$rc2" == 0 ]] || return 1
  cmp -s "$WORK/x2c.out" "$WORK/x2g.out" && cmp -s "$WORK/x2c.err" "$WORK/x2g.err" || return 1
  expect_bytes $'1) aa\n2) bb\n#? ' "$WORK/x2c.err"
}

declare -a names=() oks=()
run_check() {
  names+=("$1")
  if ( "$2" ); then oks+=(1); else oks+=(0); printf 'FAILED_CHECK %s\n' "$1" >&2; fi
}
run_check select_menu_ps3_on_stderr_only_bool c1
run_check ps3_unset_default_hash_vs_empty_ps3_bool c2
run_check invalid_input_empty_var_keeps_reply_bool c3
run_check empty_line_skips_body_reprints_menu_bool c4
run_check break_rc_zero_vs_eof_rc_one_bool c5
run_check partial_line_without_newline_skips_body_bool c6
run_check whitespace_sign_zero_input_rules_bool c7
run_check stdin_redirection_after_done_and_syntax_bool c8
run_check pipe_subshell_vs_redirect_current_shell_bool c9
run_check git_bash_5226_matches_533_basic_cases_bool c10

if [[ ${#names[@]} -ne 10 ]]; then exit 1; fi
for ok in "${oks[@]}"; do [[ "$ok" -eq 1 ]] || exit 1; done
for n in "${names[@]}"; do printf '%s=true\n' "$n"; done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
select_menu_ps3_on_stderr_only_bool=true
ps3_unset_default_hash_vs_empty_ps3_bool=true
invalid_input_empty_var_keeps_reply_bool=true
empty_line_skips_body_reprints_menu_bool=true
break_rc_zero_vs_eof_rc_one_bool=true
partial_line_without_newline_skips_body_bool=true
whitespace_sign_zero_input_rules_bool=true
stdin_redirection_after_done_and_syntax_bool=true
pipe_subshell_vs_redirect_current_shell_bool=true
git_bash_5226_matches_533_basic_cases_bool=true
```

![Bash select 菜单 stderr 与 REPLY 状态实测避坑 终端实测输出截图](/images/bash-select-menu-ps3-reply-stderr-eof-output.png)

前三项检查验证菜单去向、`PS3` 默认值与非法输入行为。`select_menu_ps3_on_stderr_only_bool=true` 在 PS3="Pick> " 下输入 `2` 后 `break`，捕获的 stdout 精确只有一行 picked=beta raw=2，stderr 精确为 `1) alpha` 到 `3) gamma` 三行菜单加不带换行的 `Pick> `，证明菜单和提示完全不沾 stdout。`ps3_unset_default_hash_vs_empty_ps3_bool=true` 在同一内层脚本里先断言 `PS3` 初始未设置（用 `${PS3+x}` 判空）再运行第一个循环，随后把 `PS3` 设为空字符串再跑第二个循环，两段 stdout 拼起来为 `G:aa` 与 `G:bb` 两行；而两个循环各自的 stderr 日志显示：未设置时 stderr 以 `#? ` 结尾，显式设成空串后 stderr 只剩菜单两行、没有任何提示符字符。Bash 判断提示符回退用的是变量是否设置，而不是变量字符串非空。`invalid_input_empty_var_keeps_reply_bool=true` 依次输入 `2`、`99`、`abc` 再 EOF：循环体执行 3 次，输出依次为 `B:[beta]:[2]`、`B:[]:[99]`、`B:[]:[abc]`——非法编号把循环变量清成空字符串而不是保留上次的 `beta`，`REPLY` 保留原始输入原文；循环结束状态码为 1，干净 EOF 后 `REPLY` 被清空为空串而 `x` 保留最后的空值；stderr 中完整菜单只出现 1 次，`P> ` 出现 4 次（初始 1 次加每次非空输入后的提示，没有任何额外报错文本）。

第四、第五项聚焦空行与 EOF 对照。`empty_line_skips_body_reprints_menu_bool=true` 先喂连续两个纯空行：第一段循环体一次都没执行，stdout 开头是 `select` 自己在 EOF 时写出的那一个换行，接着打印 a_rc=1；stderr 里 `1) aa` 加 `2) bb` 的完整菜单和 `P> ` 连续出现了 3 次（初始 1 次加两个空行各触发 1 次菜单重印）。再对先空行后输入 2 的第二段循环观察，stdout 出现 `B_BODY:bb` 后接换行与 b_rc=1，证明空行只是跳过本次循环体并重印菜单，既不退出循环也不吞掉后面的有效输入。`break_rc_zero_vs_eof_rc_one_bool=true` 做精确对照：输入 `1` 走到 EOF 时循环 `$?` 为 1、`REPLY` 被清空、`x` 保留 `'one'`，对应段 stdout 在 `V:one:1` 后多出 1 个来自 `select` 的换行；输入 `3` 后循环体里 `break` 时循环 `$?` 为 0、`REPLY` 仍是 `'3'`、`x` 为 `'three'`，`W:three:3` 与下一行状态紧挨着没有额外换行，且第二段 stderr 只有一个 `P> `（break 立即退出不再重印提示符）。

`partial_line_without_newline_skips_body_bool=true` 和 `whitespace_sign_zero_input_rules_bool=true` 进一步细看输入字节解析。前者用末尾无换行的 `2` 和 `2` 加换行再接无尾换行 `3` 两组输入测试：第一组循环体 0 次执行、循环变量 `x` 保持未设置状态（`${x+set}` 展开为空），但 `REPLY` 已被写入部分读到的 `'2'`，`arc` 为 1；第二组先正常执行一次输出 `B:bb:2`，随后残行 `3` 只更新了 `REPLY` 为 `'3'`，既不更新 `x`（仍是 `bb`）也不执行循环体，最终 brc=1。后者依次输入 `' 2 '`（前后带空格）、`'+1'`、`'0'`、两个空格组成的行、`'-1'`：带空格的 `' 2 '` 和带正号的 `'+1'` 都被当作有效数字索引（分别选中 `beta` 和 `alpha`，而 `REPLY` 原样保留空格或加号）；`0` 与 `-1` 越界使 `x` 为空；最关键的是只含两个空格的非空行不被视为空行，它照常触发了一次循环体（`x` 为空、`REPLY` 为两个空格）且不重印菜单，stderr 里始终只有初始一张菜单和 6 次 `P> ` 提示。

最后三项覆盖语法位置、管道子 shell 与跨版本一致性。`stdin_redirection_after_done_and_syntax_bool=true` 把答案文件放在 `done < file` 后面并把外层 stdin 重定向自 `/dev/null`，`select` 照样从指定文件读到 `blue` 正常执行并留在当前 shell；同时用 `bash -n` 语法检查验证：合法的 `done < file` 退出码为 0 且 stderr 为空，而把 `<` 或 `||` 写在 `do` 之前的两种写法退出码都为 2 且 stderr 含 `syntax error near unexpected token`。`pipe_subshell_vs_redirect_current_shell_bool=true` 用 `cat` 经管道喂入对比 `< file` 重定向：管道右侧循环体内的 `printf` 打印了 `pipe_body:b`，但循环结束后外层变量 `x` 仍是 `'orig'`、`REPLY` 仍是 `'origR'`（管道右侧在子 shell 中执行，变量赋值随子 shell 消亡）；改用重定向 `< file` 后变量修改 `redir_mod_b` 和 REPLY='2' 在当前 shell 完整保留。`git_bash_5226_matches_533_basic_cases_bool=true` 先断言当前 `$BASH_VERSION` 以 `5.3.` 开头并检查 Git Bash 二进制版本以 `5.2.` 开头，再把两组核心用例——`2`、`99`、空行、`1` 的混合序列（含循环计数与 EOF 状态）以及未设置 `PS3` 的 `#? ` 默认提示——分别交给两个 Bash 二进制运行，断言两者的 stdout、stderr 和退出码两两逐字节相等，同时还断言精确的预期字节串。

## 常见报错与排查对照

下表汇总 `select` 在非交互测试与日常运维脚本中最常见的异常表现、背后的机制原因以及经过本机实测验证的具体修复方式与改写模板，便于对照排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 菜单和 `PS3` 混进 `$(...)` 命令替换结果 | 误以为菜单在 stdout；实际菜单在 stderr，stdout 捕获到的是循环体输出 | 用变量或文件传递选择结果，需要屏蔽界面时对循环加 `2>/dev/null` 或重定向到日志 |
| 输入非法数字后循环变量变成空串却继续执行 | Bash `select` 对非空非法输入的设计就是置空循环变量并执行一次循环体 | 在循环体开头检查 `[[ -z "$opt" ]]` 并用 `case "$REPLY" in` 处理重试或报错 |
| 敲回车后循环体不执行、菜单刷屏重印 | 纯空行被 `select` 特判为重新显示列表，跳过循环体 | 理解这是内建行为；若需记录空行重试次数可在提示层说明或统计 stderr 菜单次数 |
| 脚本最后一行答案 `printf '2'` 没有被处理 | 输入文件末尾缺少换行符，残行只更新 `REPLY` 不进入循环体 | 生成答案文件时用 `printf '2\n'` 确保以换行结尾；自动化测试优先用换行完整的多行文本 |
| `select x in a b < file; do` 报语法错误 | 把文件重定向写在了 `do` 之前，Bash 语法不允许该位置重定向 | 把重定向移到循环末尾 `done < file`；逻辑或兜底命令同样接在 `done` 之后而不是 `do` 之前 |
| 用管道把答案文件喂给 `select` 后变量全没变 | 管道右侧循环在子 shell 执行，`REPLY` 与变量修改不会传回父 shell | 改用输入重定向 `select ... done < file`，或在子 shell 内直接完成后续业务动作 |
| EOF 后脚本以状态码 1 结束（函数或脚本末条命令） | `select` 因 EOF 退出时循环状态码为 1，作为函数最后命令时成为函数返回值 | 循环末尾补 `return 0` 或逻辑或兜底命令，或用 `if 函数名` 包住显式处理 EOF 分支 |
| 菜单项含空格时只显示一行或顺序错乱 | 对词列表变量加了双引号导致整串成为一个菜单项，或未加引号被意外分词 | 用 Bash 数组保存各菜单项并写 `select x in "${items[@]}"` 显式按元素展开 |

## 嵌套循环输入争抢、动态作用域污染与控制流

进阶脚本深入复合命令与 `set -e` 的交互、空列表短路、`COLUMNS` 多列格式、嵌套 `select` 的动态作用域与提示符继承、内外层循环共享 fd 0 的输入争抢与 fd 3 隔离方案，以及 `case "$REPLY"` 派发器的工程写法，并再次用 Git Bash 5.2.26 复核关键结论。

```bash
#!/usr/bin/env bash
export LC_ALL=C
WORK=$(mktemp -d "D:/tmp/bf/subagent_0925/sel_w.XXXXXX") || exit 1
trap 'rm -rf "$WORK"' EXIT
GIT_BASH="C:/Program Files/Git/bin/bash.exe"

expect_bytes() {
  local got
  got=$(cat "$2"; printf '\001') || return 1
  got=${got%$'\001'}
  if [[ "$got" != "$1" ]]; then
    printf 'MISMATCH %s exp=[%s] got=[%s]\n' "$2" "$1" "$got" >&2
    return 1
  fi
}
run_inner() {
  local tag="$1" bin="$2" script="$3"
  shift 3
  if [[ $# -gt 0 ]]; then
    "$bin" "$script" "$@" < "$1" > "$WORK/$tag.out" 2> "$WORK/$tag.err"
  else
    "$bin" "$script" < /dev/null > "$WORK/$tag.out" 2> "$WORK/$tag.err"
  fi
  local rc=$?
  printf '%s' "$rc"
}
make_in() { printf '%s' "$2" > "$WORK/$1.in"; }


c1() {
  make_in c1 ''
  cat > "$WORK/c1.sh" <<'EOF'
M1="$1"; M2="$2"; M3="$3"
(
  set -e
  PS3="P> "
  select x in a b; do printf 'body:%s\n' "$x"; done < /dev/null 2>"$M1"
  printf 'after_loop_status=%s\n' "$?"
)
printf 'sub1_rc=%s\n' "$?"
g() { PS3="P> "; select x in a b; do printf 'g:%s\n' "$x"; done < /dev/null 2>"$M2"; }
(
  set -e
  if g; then printf 'IF_THEN\n'; else printf 'IF_ELSE status=%s\n' "$?"; fi
  printf 'SURVIVED_IF\n'
)
printf 'sub2_rc=%s\n' "$?"
h() { PS3="P> "; select x in a b; do :; done < /dev/null 2>"$M3"; return 0; }
( set -e; h; printf 'SURVIVED_H\n' )
printf 'sub3_rc=%s\n' "$?"
EOF
  local rc; rc=$(run_inner c1 bash "$WORK/c1.sh" "$WORK/c1.in" "$WORK/m1.err" "$WORK/m2.err" "$WORK/m3.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'\nafter_loop_status=1\nsub1_rc=0\n\nIF_ELSE status=1\nSURVIVED_IF\nsub2_rc=0\n\nSURVIVED_H\nsub3_rc=0\n' "$WORK/c1.out" || return 1
  cat > "$WORK/c1b.sh" <<'EOF'
g() { PS3="P> "; select x in a b; do :; done; }
( set -e; g; printf 'UNREACHED\n' )
printf 'bare_rc=%s\n' "$?"
EOF
  rc=$(run_inner c1b bash "$WORK/c1b.sh" "$WORK/c1.in")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'\nbare_rc=1\n' "$WORK/c1b.out"
}

c2() {
  cat > "$WORK/c2.sh" <<'EOF'
PS3="P> "
select x in a b; do printf 'GOT:%s\n' "$x"; done < "$1" 2>"$2" || printf 'OR_LEFT_RAN status=%s\n' "$?"
printf 'final_status=%s\n' "$?"
n=0
select x in a b c; do
  n=$((n+1)); printf 'top:%s:%s\n' "$x" "$n"
  if [[ "$REPLY" == 1 ]]; then continue; fi
  printf 'bottom:%s\n' "$x"
done < "$3" 2>"$4"
printf 'loop_rc=%s n=%s\n' "$?" "$n"
EOF
  make_in c2a $'1\n'; make_in c2b $'1\n2\n'
  local rc; rc=$(run_inner c2 bash "$WORK/c2.sh" "$WORK/c2a.in" "$WORK/c2a.err" "$WORK/c2b.in" "$WORK/c2b.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'GOT:a\n\nOR_LEFT_RAN status=1\nfinal_status=0\ntop:a:1\ntop:b:2\nbottom:b\n\nloop_rc=1 n=2\n' "$WORK/c2.out"
}

c3() {
  make_in c3 $'1\n'
  cat > "$WORK/c3.sh" <<'EOF'
PS3="EmptyP> "; REPLY=keepme; words=()
select x in "${words[@]}"; do printf 'BODY\n'; done 2>"$2"
printf 'rc=%s reply=[%s] xset=[%s]\n' "$?" "$REPLY" "${x+set}"
PS3="P> "; words=(solo duo)
select x in "${words[@]}"; do printf 'G:%s:%s\n' "$x" "$REPLY"; break; done < "$1" 2>"$3"
EOF
  local rc; rc=$(run_inner c3 bash "$WORK/c3.sh" "$WORK/c3.in" "$WORK/c3e.err" "$WORK/c3n.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'rc=0 reply=[keepme] xset=[]\nG:solo:1\n' "$WORK/c3.out" || return 1
  [[ ! -s "$WORK/c3e.err" ]] || return 1
  expect_bytes $'1) solo\n2) duo\nP> ' "$WORK/c3n.err"
}

c4() {
  make_in c4 $'1\n1\n'
  cat > "$WORK/c4.sh" <<'EOF'
COLUMNS=40; PS3="P> "
select x in alpha beta gamma delta epsilon zeta; do break; done
COLUMNS=20
select x in alpha beta gamma delta epsilon zeta; do break; done
EOF
  local rc; rc=$(run_inner c4 bash "$WORK/c4.sh" "$WORK/c4.in")
  [[ "$rc" == 0 && ! -s "$WORK/c4.out" ]] || return 1
  local exp=$'1) alpha    3) gamma\t5) epsilon\n2) beta\t    4) delta\t6) zeta\nP> 1) alpha\n2) beta\n3) gamma\n4) delta\n5) epsilon\n6) zeta\nP> '
  expect_bytes "$exp" "$WORK/c4.err" || return 1
  rc=$(run_inner c4g "$GIT_BASH" "$WORK/c4.sh" "$WORK/c4.in")
  [[ "$rc" == 0 ]] || return 1
  cmp -s "$WORK/c4.out" "$WORK/c4g.out" && cmp -s "$WORK/c4.err" "$WORK/c4g.err"
}

c5() {
  cat > "$WORK/c5.sh" <<'EOF'
PS3="Outer> "
select outer in a b; do
  printf 'OUTER1 outer=[%s] R=[%s]\n' "$outer" "$REPLY"
  PS3="Inner> "
  select outer in x y; do printf 'INNER outer=[%s] R=[%s]\n' "$outer" "$REPLY"; break; done < "$2" 2>"$3"
  printf 'OUTER2 outer=[%s] R=[%s] PS3=[%s]\n' "$outer" "$REPLY" "$PS3"
  break
done < "$1" 2>"$6"
F_IN="$4"; F_MENU="$5"
f() {
  local outer REPLY PS3; PS3="Func> "
  select outer in m n; do printf 'FUNC outer=[%s] R=[%s] PS3=[%s]\n' "$outer" "$REPLY" "$PS3"; break; done < "$F_IN" 2>"$F_MENU"
}
outer=g_outer; REPLY=g_reply; PS3="Global> "
f
printf 'GLOBAL_AFTER outer=[%s] R=[%s] PS3=[%s]\n' "$outer" "$REPLY" "$PS3"
EOF
  make_in o $'1\n'; make_in i $'2\n'; make_in fn $'2\n'
  bash "$WORK/c5.sh" "$WORK/o.in" "$WORK/i.in" "$WORK/im.err" "$WORK/fn.in" "$WORK/fm.err" "$WORK/om.err" < /dev/null > "$WORK/c5.out" 2> "$WORK/c5.err"
  [[ $? -eq 0 ]] || return 1
  expect_bytes $'OUTER1 outer=[a] R=[1]\nINNER outer=[y] R=[2]\nOUTER2 outer=[y] R=[2] PS3=[Inner> ]\nFUNC outer=[n] R=[2] PS3=[Func> ]\nGLOBAL_AFTER outer=[g_outer] R=[g_reply] PS3=[Global> ]\n' "$WORK/c5.out" || return 1
  [[ ! -s "$WORK/c5.err" ]] || return 1
  expect_bytes $'1) a\n2) b\nOuter> ' "$WORK/om.err" || return 1
  expect_bytes $'1) x\n2) y\nInner> ' "$WORK/im.err" || return 1
  expect_bytes $'1) m\n2) n\nFunc> ' "$WORK/fm.err"
}

c6() {
  cat > "$WORK/c6a.sh" <<'EOF'
PS3="P> "
while IFS= read -r line; do
  printf 'OUTER_READ [%s]\n' "$line"
  select c in x y; do printf 'INNER_SELECT c=[%s] R=[%s]\n' "$c" "$REPLY"; break; done 2>"$2"
done < "$1"
printf 'while_rc=%s\n' "$?"
EOF
  make_in c6o $'menu1\n2\nmenu2\n2\n'
  local rc; rc=$(run_inner c6a bash "$WORK/c6a.sh" "$WORK/c6o.in" "$WORK/cm.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'OUTER_READ [menu1]\nINNER_SELECT c=[y] R=[2]\nOUTER_READ [menu2]\nINNER_SELECT c=[y] R=[2]\nwhile_rc=0\n' "$WORK/c6a.out" || return 1
  make_in c6L $'L1\nL2\n'; make_in c6ans $'5\n'
  cat > "$WORK/c6b.sh" <<'EOF'
PS3="P> "; : > "$3"; exec 3< "$1"
while IFS= read -r -u 3 line; do
  printf 'OUTER3 [%s]\n' "$line"
  select c in x y z a b; do printf 'INNER_FD0 c=[%s] R=[%s]\n' "$c" "$REPLY"; break; done < "$2" 2>>"$3"
done
exec 3<&-
EOF
  bash "$WORK/c6b.sh" "$WORK/c6L.in" "$WORK/c6ans.in" "$WORK/c6menu.log" < /dev/null > "$WORK/c6b.out" 2> "$WORK/c6b.err"
  [[ $? -eq 0 ]] || return 1
  expect_bytes $'OUTER3 [L1]\nINNER_FD0 c=[b] R=[5]\nOUTER3 [L2]\nINNER_FD0 c=[b] R=[5]\n' "$WORK/c6b.out" || return 1
  [[ ! -s "$WORK/c6b.err" ]] || return 1
  expect_bytes $'1) x\n2) y\n3) z\n4) a\n5) b\nP> 1) x\n2) y\n3) z\n4) a\n5) b\nP> ' "$WORK/c6menu.log"
}

c7() {
  cat > "$WORK/c7.sh" <<'EOF'
PS3=$'Choose line1:\n> '
select x in a b; do printf 'B1:%s\n' "$x"; break; done < "$1" 2>"$3"
PS3="First> "
select x in a b; do printf 'B:[%s]\n' "$x"; PS3="Next> "; done < "$2" 2>"$4"
EOF
  make_in c7a $'1\n'; make_in c7b $'1\n2\n'
  local rc; rc=$(run_inner c7 bash "$WORK/c7.sh" "$WORK/c7a.in" "$WORK/c7b.in" "$WORK/c7a.err" "$WORK/c7b.err")
  [[ "$rc" == 1 ]] || return 1
  expect_bytes $'B1:a\nB:[a]\nB:[b]\n\n' "$WORK/c7.out" || return 1
  expect_bytes $'1) a\n2) b\nChoose line1:\n> ' "$WORK/c7a.err" || return 1
  expect_bytes $'1) a\n2) b\nFirst> Next> Next> ' "$WORK/c7b.err"
}

c8() {
  cat > "$WORK/c8.sh" <<'EOF'
PS3="P> "
select REPLY in alpha beta; do printf 'body REPLY=[%s]\n' "$REPLY"; break; done < "$1" 2>"$2"
printf 'after REPLY=[%s]\n' "$REPLY"
items="alpha beta gamma"
select x in $items; do printf 'UNQUOTED x=[%s] R=[%s]\n' "$x" "$REPLY"; break; done < "$1" 2>"$3"
select y in "$items"; do printf 'QUOTED y=[%s] R=[%s]\n' "$y" "$REPLY"; break; done < "$4" 2>"$5"
EOF
  make_in c8a $'2\n'; make_in c8b $'1\n'
  local rc; rc=$(run_inner c8 bash "$WORK/c8.sh" "$WORK/c8a.in" "$WORK/c8a.err" "$WORK/c8b.err" "$WORK/c8b.in" "$WORK/c8d.err")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'body REPLY=[beta]\nafter REPLY=[beta]\nUNQUOTED x=[beta] R=[2]\nQUOTED y=[alpha beta gamma] R=[1]\n' "$WORK/c8.out" || return 1
  expect_bytes $'1) alpha\n2) beta\nP> ' "$WORK/c8a.err" || return 1
  expect_bytes $'1) alpha\n2) beta\n3) gamma\nP> ' "$WORK/c8b.err" || return 1
  expect_bytes $'1) alpha beta gamma\nP> ' "$WORK/c8d.err"
}

c9() {
  make_in c9 $'abc\n1\nq\n'
  cat > "$WORK/c9.sh" <<'EOF'
PS3="Action> "
select opt in build test quit; do
  case $REPLY in
    q|quit) printf 'QUIT raw=%s\n' "$REPLY"; break ;;
    1) printf 'RUN item=%s raw=%s\n' "$opt" "$REPLY" ;;
    *) printf 'INVALID raw=[%s] opt=[%s]\n' "$REPLY" "$opt" ;;
  esac
done
printf 'after_loop opt=[%s] REPLY=[%s] rc=%s\n' "$opt" "$REPLY" "$?"
EOF
  local rc; rc=$(run_inner c9 bash "$WORK/c9.sh" "$WORK/c9.in")
  [[ "$rc" == 0 ]] || return 1
  expect_bytes $'INVALID raw=[abc] opt=[]\nRUN item=build raw=1\nQUIT raw=q\nafter_loop opt=[] REPLY=[q] rc=0\n' "$WORK/c9.out" || return 1
  expect_bytes $'1) build\n2) test\n3) quit\nAction> Action> Action> ' "$WORK/c9.err"
}

c10() {
  local gv; gv=$("$GIT_BASH" -c 'printf %s "$BASH_VERSION"') || return 1
  [[ "$gv" == 5.2.* ]] || return 1
  cat > "$WORK/y1.sh" <<'EOF'
M_PATH="$1"
g() { PS3="P> "; select x in a b; do printf 'g:%s\n' "$x"; done < /dev/null 2>"$M_PATH"; }
( set -e; if g; then printf 'T\n'; else printf 'E:%s\n' "$?"; fi )
printf 'rc=%s\n' "$?"
EOF
  make_in y1 ''
  local r1 r2
  r1=$(run_inner y1c bash "$WORK/y1.sh" "$WORK/y1.in" "$WORK/y1c.m")
  r2=$(run_inner y1g "$GIT_BASH" "$WORK/y1.sh" "$WORK/y1.in" "$WORK/y1g.m")
  [[ "$r1" == 0 && "$r2" == 0 ]] || return 1
  cmp -s "$WORK/y1c.out" "$WORK/y1g.out" && cmp -s "$WORK/y1c.err" "$WORK/y1g.err" || return 1
  expect_bytes $'\nE:1\nrc=0\n' "$WORK/y1c.out" || return 1
  cat > "$WORK/y2.sh" <<'EOF'
PS3="EmptyP> "; REPLY=keepme; words=()
select x in "${words[@]}"; do printf 'BODY\n'; done
printf 'rc=%s reply=[%s]\n' "$?" "$REPLY"
EOF
  make_in y2 $'1\n'
  r1=$(run_inner y2c bash "$WORK/y2.sh" "$WORK/y2.in")
  r2=$(run_inner y2g "$GIT_BASH" "$WORK/y2.sh" "$WORK/y2.in")
  [[ "$r1" == 0 && "$r2" == 0 && ! -s "$WORK/y2c.err" && ! -s "$WORK/y2g.err" ]] || return 1
  cmp -s "$WORK/y2c.out" "$WORK/y2g.out" || return 1
  cat > "$WORK/y3.sh" <<'EOF'
PS3="P> "
select x in a b || true; do printf 'BAD\n'; done
EOF
  r1=$(run_inner y3c bash "$WORK/y3.sh" "$WORK/y1.in")
  r2=$(run_inner y3g "$GIT_BASH" "$WORK/y3.sh" "$WORK/y1.in")
  [[ "$r1" == 2 && "$r2" == 2 ]] || return 1
  cmp -s "$WORK/y3c.err" "$WORK/y3g.err"
}

declare -a names=() oks=()
run_check() {
  names+=("$1")
  if ( "$2" ); then oks+=(1); else oks+=(0); printf 'FAILED_CHECK %s\n' "$1" >&2; fi
}
run_check set_e_loop_exempt_but_function_return_triggers_bool c1
run_check loop_done_or_true_and_continue_flow_bool c2
run_check empty_words_list_zero_rc_no_menu_bool c3
run_check columns_multi_column_menu_on_stderr_bool c4
run_check nested_select_dynamic_scope_and_local_bool c5
run_check nested_select_stdin_steal_and_fd3_isolation_bool c6
run_check ps3_newline_and_dynamic_change_prompt_bool c7
run_check reply_as_loop_var_and_word_splitting_bool c8
run_check case_reply_dispatch_q_quit_pattern_bool c9
run_check git_bash_5226_matches_533_advanced_bool c10

if [[ ${#names[@]} -ne 10 ]]; then exit 1; fi
for ok in "${oks[@]}"; do [[ "$ok" -eq 1 ]] || exit 1; done
for n in "${names[@]}"; do printf '%s=true\n' "$n"; done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
set_e_loop_exempt_but_function_return_triggers_bool=true
loop_done_or_true_and_continue_flow_bool=true
empty_words_list_zero_rc_no_menu_bool=true
columns_multi_column_menu_on_stderr_bool=true
nested_select_dynamic_scope_and_local_bool=true
nested_select_stdin_steal_and_fd3_isolation_bool=true
ps3_newline_and_dynamic_change_prompt_bool=true
reply_as_loop_var_and_word_splitting_bool=true
case_reply_dispatch_q_quit_pattern_bool=true
git_bash_5226_matches_533_advanced_bool=true
```

前两项把 `set -e`、状态码组合与 `continue` 规则讲透。`set_e_loop_exempt_but_function_return_triggers_bool=true` 厘清了最容易误判的一层关系：在 `( set -e; ... )` 子 shell 里裸跑一个因 EOF 结束（状态码 1）的 `select` 循环后，紧跟其后的 after_loop_status=1 仍然被打印出来，子 shell 最终状态码为 0——因为 `errexit` 按 Bash 规则豁免循环复合命令本身的失败状态，不会因 `while` 或 `select` 读尽输入返回非零就中止脚本。但函数 `g` 的最后一条命令是这个 `select` 循环时，`g` 的返回值就是 1；在 `set -e` 下裸调用 `g`（脚本第二段 `c1b`）会让 shell 立即退出，后面的 `UNREACHED` 完全没打印，外层只拿到子 shell 退出码 1。防护方法也都实测有效：用 `if g; then ... else ... fi` 把函数放进条件判断后走 `else` 分支拿到 IF_ELSE status=1 且继续打印 `SURVIVED_IF`；在函数 `h` 末尾显式加 `return 0` 后裸调用同样存活并打印 `SURVIVED_H`（注意这两个函数的 `select` 都因 EOF 退出，stdout 里它们各自贡献了 1 个空行换行）。`loop_done_or_true_and_continue_flow_bool=true` 验证在 `done` 后接逻辑或分支时，左侧 `select` 因 EOF 返回 1 触发 OR_LEFT_RAN status=1 执行，执行完整体 `$?` 被右侧命令重置为 0；随后 `continue` 用例在 `REPLY` 为 `'1'` 时跳过本次剩余的 `bottom` 打印直接提示下一次，第二次输入 `'2'` 正常输出 `top:b:2` 和 `bottom:b`，最终 n=2 且循环状态码为 1。

第三到第五项处理空列表短路、`COLUMNS` 列格式与嵌套动态作用域。`empty_words_list_zero_rc_no_menu_bool=true` 显示当 words=() 时执行 `select x in "${words[@]}"`，即使 stdin 里还有未读的 `1` 加换行输入且 `PS3` 非空，循环也立即以状态码 0 结束：它的 stderr 日志文件字节数为 0（不打印菜单也不打印提示）、`REPLY` 保持 `'keepme'` 不变、`x` 保持未设置，后续非空数组 words=(solo duo) 则正常打印 `G:solo:1` 和一张菜单。`columns_multi_column_menu_on_stderr_bool=true` 对比 COLUMNS=40 与 COLUMNS=20：40 列时 6 个选项排成 2 行 3 列且按列编号（第一行 `1) alpha` 后接空格与 `3) gamma` 和制表符再到 `5) epsilon`），20 列时退回 6 行单列格式，两种情况下 stdout 均为 0 字节，且 Git Bash 5.2.26 的 stderr 与 5.3.20 逐字节相等（探索时实测 COLUMNS=80 对这 6 个词也是单列，可见列数启发式并非简单线性公式，切勿用脚本解析菜单格式反推编号）。`nested_select_dynamic_scope_and_local_bool=true` 先让外层 `outer` 选中 `'a'`，循环体内把 `PS3` 改成 `Inner> ` 并内嵌 `select outer in x y`：内层输入 `2` 后外层变量 `outer` 被覆盖成 `'y'`、`REPLY` 变成 `'2'`，回到外层体后读到 OUTER2 outer=[y] R=[2] PS3=[Inner> ]（变量与 `PS3` 都没有自动恢复）；随后函数 `f` 用 `local outer REPLY PS3` 声明局部变量后，函数内选到 `n` 并打印 `Func> `，函数返回后全局的 `outer`、`REPLY`、`PS3` 完好保持为 `g_outer`、`g_reply`、`Global>`——交互函数务必显式 `local`。

第六到第八项解决输入争抢、`PS3` 动态求值与命名展开坑。`nested_select_stdin_steal_and_fd3_isolation_bool=true` 给出两组对照：第一组外层 while IFS= read -r line 从 fd 0 读取文件，内层 `select` 也默认读 fd 0，在共享同一个打开文件描述的读取偏移下，外层只读到 `menu1` 和 `menu2`，中间夹着的 `'2'` 行被内层 `select` 抢走解析成了选项 `y`；第二组把外层输入绑定到专用描述符 3（`exec 3< file` 配 `read -r -u 3`），内层用 `done < answers` 重定向自己的输入文件，两轮外层完整拿到 `L1` 和 `L2`，内层每轮独立从答案文件读到 `5` 选中第 5 个词 `b`（c=[b] R=[5]），外层 stderr 完全干净且菜单日志按预期追加记录了两轮菜单。这种显式分 fd 的办法不依赖控制终端，比在无 tty 环境容易失败的 `/dev/tty` 方案更稳。`ps3_newline_and_dynamic_change_prompt_bool=true` 先给 `PS3` 赋含换行的双行提示（`Choose line1:` 换行再接 `> `），`select` 原样写到 stderr 不加修饰；随后在循环体内每次把 `PS3` 从 `First> ` 改为 `Next> `，两次输入后 stderr 精确以 `First> Next> Next> ` 结尾（初次用旧值，之后每次读前用最新值），且整段因 EOF 结束使内层脚本返回码为 1。

最后两项讲变量命名、引号展开与工程派发模板，再由跨版本检查收尾。`reply_as_loop_var_and_word_splitting_bool=true` 验证两个坑：循环变量直接命名为 `REPLY`（`select REPLY in alpha beta`）时输入 `2`，循环体里 `REPLY` 是选中的单词 `'beta'` 而不是原始输入 `'2'`（循环变量赋值覆盖了原始输入），会让依赖 `REPLY` 存原始输入的 `case` 判断失灵；而定义 items="alpha beta gamma" 后，`select x in $items`（未加引号）按空格分词生成 3 个菜单项，输入 `2` 得到 UNQUOTED x=[beta] R=[2]，加双引号的 `select y in "$items"` 只生成 1 个菜单项 `1) alpha beta gamma`，输入 `1` 得到 QUOTED y=[alpha beta gamma] R=[1]——列表变量应当放进数组并用 `"${items[@]}"` 展开。`case_reply_dispatch_q_quit_pattern_bool=true` 给出健壮的派发模板：菜单项为 `build test quit`，用户依次输入 `abc`、`1`、`q`，循环体内用 `case $REPLY in` 按原始输入分支：`abc` 命中兜底打印 INVALID raw=[abc] opt=[]，`1` 打印 RUN item=build raw=1，字母 `q` 命中 `q` 分支打印 QUIT raw=q 并 `break`；循环以状态码 0 结束且 `REPLY` 保留为 `'q'`，stderr 只有 1 次菜单和 3 次 `Action> ` 提示。最后一项 `git_bash_5226_matches_533_advanced_bool=true` 再把三组进阶用例——`if g` 在 `set -e` 下接住函数返回的 EOF 状态 1（两边 stdout 都是换行加 `E:1` 与 rc=0）、空数组 `select` 零 stderr 返回 0、以及 `||` 写在 `done` 之前导致两边 `bash` 子脚本退出码都为 2 且 stderr 语法错误文本逐字节相同——放到 Git Bash 5.2.26 与 5.3.20 上对照，全部一致通过。

## 注意事项与适用边界

- CRLF 输入在 Windows 两套 Bash 上不同：实测 Cygwin 5.3.20 把 `1\r` 认作选项 1，Git Bash 5.2.26 判非法并使 `x` 为空；跨环境脚本统一用 LF 换行输入。
- EOF 终止的 `select` 会往 stdout 写一个额外换行符，而 `break` 终止不会；若循环体不打印内容，EOF 时 stdout 仍可能有 1 字节换行，比对空输出时建议写文件或判字节长度。
- < /dev/tty 需要进程拥有控制终端；在 CI、管道或无 tty 的重定向环境里打开失败甚至行为未定义，优先使用显式 fd 3 读取外层文件、循环重定向 `done < file` 的方式隔离输入。
- 菜单布局受 `COLUMNS` 与词宽启发式影响且含制表符，不要用脚本解析 stderr 里的菜单文本来自动判断选项编号；编号与词的映射应由你的词数组下标确定。

