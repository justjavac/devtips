---
title: Bash alias 展开时机、尾部空格与递归防护实测
slug: bash-alias-expand-timing-trailing-space-recursion
summary: 非交互默认不展开 alias，同行定义后立即调用也不展开，BASH_ALIASES 用 unset 删不掉。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-21'
publishedAt: '2026-09-21'
tags:
- bash
- shell
- alias
- shopt
---

这篇用子进程隔离实验拆解 Bash alias 在非交互脚本里的展开开关、解析时机、尾部空格规则、非自递归保护以及数组视图的删除怪癖。

很多人在脚本里写了 `alias` 就以为能像交互终端一样直接调用，结果 `shopt -q expand_aliases` 返回非零、命令找不到——非交互 Bash 默认只保存别名定义而不展开它。即便手动打开开关，把别名定义和调用放在同一行用分号串起来也照样报 command not found，因为 Bash 先把整行解析并做完别名展开，然后才执行里面的赋值和 alias 内建命令；而函数名在运行时才查找，所以函数同一行定义后立刻调用反而成功。

别名尾部空格常被误解成让别名链式展开的第二级开关，实测它真正作用的是紧随其后的下一个单词：带尾部空格时下一个参数单词也会尝试别名展开，但展开出来的文本如果落在参数位置，仍然只是参数而不是新命令。而同名别名不会无限自递归，展开结果里的同名首词不再二次别名展开，会直接落入正常命令查找。

命令绕过方式与删除方式同样有反直觉实测结论：反斜杠加引号只跳过别名仍保留函数查找，command 则连函数一起跳过直调外部文件；BASH_ALIASES 关联数组赋值能建别名，但对它 unset 元素返回成功却静默删不掉别名，真正删除只能用 unalias。全部核心结论均在 Bash 5.3.20 与 Git Bash 5.2.26 子进程交叉复核一致。

## 操作与核心参数

下面代码在非交互 Bash 下先打印 `expand_aliases` 默认关闭的返回值，再用独立子进程对比同行定义后立即调用（失败）与换行调用（成功）、同行函数定义立即调用（成功）的差别，并演示尾部空格对下一个参数单词的作用以及反斜杠和 `command` 两种绕过方式，所有子进程 stderr 都收进临时目录。

```bash
#!/usr/bin/env bash
shopt -q expand_aliases
printf 'default expand_aliases rc: %s (1 means off)\n' "$?"

td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT

out=$(bash -c 'shopt -s expand_aliases; alias hi="echo ALIAS_OK"; hi' 2>"$td/same.err")
rc=$?
printf 'same-line alias: rc=%s stdout_empty=%s\n' "$rc" "$([ -z "$out" ] && echo yes || echo no)"

cat > "$td/ok.sh" <<'EOS'
shopt -s expand_aliases
alias hi="echo ALIAS_OK"
hi
EOS
out2=$(bash "$td/ok.sh" 2>"$td/multi.err")
rc2=$?
printf 'newline alias: rc=%s out=%s\n' "$rc2" "$out2"

out3=$(bash -c 'f(){ echo FN_SAME; }; f' 2>"$td/fn.err")
printf 'function same-line: out=%s\n' "$out3"

cat > "$td/ts.sh" <<'EOS'
shopt -s expand_aliases
alias pre="echo FIRST"
alias hello="echo HELLO"
alias withSp="pre "
withSp hello
EOS
out4=$(bash "$td/ts.sh" 2>"$td/ts.err")
printf 'trailing space next word: %s\n' "$out4"

d="$td/bin"
mkdir -p "$d"
printf '#!/usr/bin/env bash\necho EXTERNAL_F\n' > "$d/f"
chmod +x "$d/f"
cat > "$td/bp.sh" <<'EOS'
shopt -s expand_aliases
f() { echo FUNC_F; }
alias f="echo ALIAS_F"
printf 'alias=[%s] bs=[%s] cmd=[%s]\n' "$(f)" "$(\f)" "$(command f)"
EOS
out5=$(PATH="$d:$PATH" bash "$td/bp.sh" 2>"$td/bp.err")
printf 'lookup bypass: %s\n' "$out5"
printf 'child stderr files bytes: %s\n' "$(cat "$td"/*.err | wc -c | tr -d ' ')"
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| shopt -s/-q 控制与查询 expand_aliases 开关 | 开启别名展开或用 -q 静默查询当前开关状态 | 非交互脚本默认关闭且查询 rc 为 1；开启后查询 rc 为 0，开关与定义互不影响 |
| alias 名称定义与不带参数列表的输出格式 | 定义别名或按标准格式列出当前已存别名文本 | 输出格式为 alias 加名称加单引号值；expand_aliases 关闭时也照样能存 |
| eval 在运行时重新解析命令字符串参数 | 把传入字符串参数当作新脚本输入再解析执行一次 | 同行定义别名后用 eval 调用能展开成功，因 eval 在运行期做第二次词法解析 |
| alias 别名替换文本末尾空格的展开触发规则 | 别名展开后让紧随其后的下一个 shell 单词也尝试展开 | 只发起对下一词的展开尝试；结果若落在参数位置仍作为普通参数而不当命令跑 |
| 反斜杠、单双引号与 command 三种绕过方式 | 抑制当前命令词别名展开或直接指定查找方式 | 反斜杠与引号仍保留同名函数查找；只有 command 前缀才连函数一起跳过直调外部程序 |
| BASH_ALIASES 特殊关联数组的写入视图 | 通过下标赋值方式创建或更新已注册别名定义 | 赋值与更新立即生效；但 unset 单个元素返回 rc 0 却静默删不掉，别名仍存在 |
| unalias 指定名称删除与 -a 清空全部别名 | 真正从当前 shell 别名表中移除指定或全部别名定义 | unalias 后查询别名 rc 变 1；删除不存在的别名时返回 rc 1 并报 not found |

## 在 Shell 脚本与包装函数里可靠使用命令缩写

团队常有人把交互终端里的 alias 习惯带进 CI 或部署脚本，结果在非交互 shell 报 command not found；有人把别名写进初始化文件 source 后，发现同一行立刻调用失败，或函数体里后补的短别名没展开。这正是「非交互默认不展开 + 解析期宏展开 + 函数体定义时解析」三条规则叠加的结果。

写可移植脚本优先用函数或独立包装脚本替代 alias：函数同行定义后立即可用、参数语义清晰。若确实要用 alias，先显式开启 expand_aliases 开关，把定义与调用换行分隔（或用 eval 强制重解析），函数体内的别名务必在函数定义之前就存在。排查命令名解析结果时，临时用反斜杠或引号跳过别名，用 command 跳过函数直调外部二进制；清理别名统一用 unalias 而不是去 unset BASH_ALIASES 元素，避免静默删不掉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

BASH52="C:/Program Files/Git/bin/bash.exe"
td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT

run_script() {
  local bin="$1" file="$2" tag="$3"
  local rc=0
  "$bin" "$file" >"$td/${tag}.out" 2>"$td/${tag}.err"
  rc=$?
  printf '%s\n' "$rc" >"$td/${tag}.rc"
}

run_c() {
  local bin="$1" code="$2" tag="$3"
  local rc=0
  "$bin" -c "$code" >"$td/${tag}.out" 2>"$td/${tag}.err"
  rc=$?
  printf '%s\n' "$rc" >"$td/${tag}.rc"
}

read_out() { cat "$td/$1.out"; }
read_rc() { cat "$td/$1.rc"; }
read_err() { cat "$td/$1.err"; }

c1_off_stored_no_expand() {
  shopt -q expand_aliases
  local shopt_rc=$?
  cat > "$td/c1.sh" <<'EOF'
alias hi="echo OK"
alias hi
hi
EOF
  run_script "$BASH" "$td/c1.sh" c1
  local rc out err
  rc=$(read_rc c1)
  out=$(read_out c1)
  err=$(read_err c1)
  [ "$shopt_rc" -eq 1 ] && [ "$rc" -eq 127 ] && [ "$out" = "alias hi='echo OK'" ] && [[ "$err" == *"command not found"* ]]
}

c2_same_newline_eval() {
  run_c "$BASH" 'shopt -s expand_aliases; alias hi="echo ALIAS_OK"; hi' c2_same
  cat > "$td/c2_multi.sh" <<'EOF'
shopt -s expand_aliases
alias hi="echo ALIAS_OK"
hi
EOF
  run_script "$BASH" "$td/c2_multi.sh" c2_multi
  run_c "$BASH" 'shopt -s expand_aliases; alias hi="echo ALIAS_OK"; eval hi' c2_eval
  local rs1 rs2 rs3 o2 o3 e1
  rs1=$(read_rc c2_same); o1=$(read_out c2_same); e1=$(read_err c2_same)
  rs2=$(read_rc c2_multi); o2=$(read_out c2_multi)
  rs3=$(read_rc c2_eval); o3=$(read_out c2_eval)
  [ "$rs1" -eq 127 ] && [ -z "$o1" ] && [[ "$e1" == *"command not found"* ]] && [ "$rs2" -eq 0 ] && [ "$o2" = "ALIAS_OK" ] && [ "$rs3" -eq 0 ] && [ "$o3" = "ALIAS_OK" ] && [ -z "$(read_err c2_eval)" ] && [ -z "$(read_err c2_multi)" ]
}

c3_func_same_line_runtime() {
  run_c "$BASH" 'f(){ echo FN_SAME_LINE; }; f' c3_fn
  run_c "$BASH" 'shopt -s expand_aliases; alias f="echo ALIAS_F"; f' c3_al
  [ "$(read_rc c3_fn)" -eq 0 ] && [ "$(read_out c3_fn)" = "FN_SAME_LINE" ] && [ -z "$(read_err c3_fn)" ] && [ "$(read_rc c3_al)" -eq 127 ] && [[ "$(read_err c3_al)" == *"command not found"* ]]
}

c4_func_body_alias_order() {
  cat > "$td/c4a.sh" <<'EOF'
shopt -s expand_aliases
myf(){ late_alias; }
alias late_alias="echo LATE_OK"
myf
EOF
  cat > "$td/c4b.sh" <<'EOF'
shopt -s expand_aliases
alias late_alias="echo LATE_OK"
myf(){ late_alias; }
myf
EOF
  run_script "$BASH" "$td/c4a.sh" c4a
  run_script "$BASH" "$td/c4b.sh" c4b
  [ "$(read_rc c4a)" -eq 127 ] && [[ "$(read_err c4a)" == *"late_alias"* ]] && [[ "$(read_err c4a)" == *"command not found"* ]] && [ "$(read_rc c4b)" -eq 0 ] && [ "$(read_out c4b)" = "LATE_OK" ] && [ -z "$(read_err c4b)" ]
}

c5_chain_non_self_recursion() {
  cat > "$td/c5a.sh" <<'EOF'
shopt -s expand_aliases
alias a1="a2"
alias a2="echo CHAINED"
a1
EOF
  cat > "$td/c5b.sh" <<'EOF'
shopt -s expand_aliases
b() { printf "FUNC_B argc=%s arg1=%s\n" "$#" "${1:-NONE}"; }
alias b="b -x"
b
EOF
  cat > "$td/c5c.sh" <<'EOF'
shopt -s expand_aliases
alias a="a echo_self"
a X
EOF
  run_script "$BASH" "$td/c5a.sh" c5a
  run_script "$BASH" "$td/c5b.sh" c5b
  run_script "$BASH" "$td/c5c.sh" c5c
  [ "$(read_rc c5a)" -eq 0 ] && [ "$(read_out c5a)" = "CHAINED" ] && [ "$(read_rc c5b)" -eq 0 ] && [ "$(read_out c5b)" = "FUNC_B argc=1 arg1=-x" ] && [ -z "$(read_err c5b)" ] && [ "$(read_rc c5c)" -eq 127 ] && [[ "$(read_err c5c)" == *"a: command not found"* ]]
}

c6_trailing_space_next_word() {
  cat > "$td/c6.sh" <<'EOF'
shopt -s expand_aliases
alias pre="echo FIRST"
alias hello="echo HELLO_ALIAS"
alias noSp="pre"
alias withSp="pre "
printf '<%s>\n' "$(noSp hello)"
printf '<%s>\n' "$(withSp hello)"
EOF
  run_script "$BASH" "$td/c6.sh" c6
  local expected
  expected=$(printf '<FIRST hello>\n<FIRST echo HELLO_ALIAS>')
  [ "$(read_rc c6)" -eq 0 ] && [ "$(read_out c6)" = "$expected" ] && [ -z "$(read_err c6)" ]
}

c7_bypass_and_type_order() {
  cat > "$td/c7.sh" <<'EOF'
shopt -s expand_aliases
d=$(mktemp -d)
printf '#!/usr/bin/env bash\necho EXTERNAL_F\n' > "$d/f"
chmod +x "$d/f"
export PATH="$d:$PATH"
f() { echo "FUNC_F arg1=${1:-none}"; }
alias f="echo ALIAS_F"
printf 'plain=[%s]\n' "$(f)"
printf 'bs=[%s]\n' "$(\f)"
printf 'sq=[%s]\n' "$('f')"
printf 'dq=[%s]\n' "$("f")"
printf 'cmd=[%s]\n' "$(command f)"
mapfile -t tt < <(type -t -a f)
printf 'types=%s\n' "$(IFS=,; printf '%s' "${tt[*]}")"
unalias f
printf 'after_unalias=[%s]\n' "$(f)"
unset -f f
printf 'after_unset_fn=[%s]\n' "$(f)"
rm -rf "$d"
EOF
  run_script "$BASH" "$td/c7.sh" c7
  local expected
  expected=$(printf 'plain=[ALIAS_F]\nbs=[FUNC_F arg1=none]\nsq=[FUNC_F arg1=none]\ndq=[FUNC_F arg1=none]\ncmd=[EXTERNAL_F]\ntypes=alias,function,file\nafter_unalias=[FUNC_F arg1=none]\nafter_unset_fn=[EXTERNAL_F]')
  [ "$(read_rc c7)" -eq 0 ] && [ "$(read_out c7)" = "$expected" ] && [ -z "$(read_err c7)" ]
}

c8_bash_aliases_unset_quirk() {
  cat > "$td/c8.sh" <<'EOF'
shopt -s expand_aliases
BASH_ALIASES[foo]="echo FROM_ARRAY"
BASH_ALIASES["foo"]="echo FROM_ARRAY2"
unset "BASH_ALIASES[foo]"
printf 'unset_rc=%s\n' "$?"
alias foo
printf 'expanded=[%s]\n' "$(foo)"
unalias foo
alias foo >/dev/null 2>&1
printf 'after_unalias_qrc=%s\n' "$?"
EOF
  run_script "$BASH" "$td/c8.sh" c8
  local expected
  expected=$(printf 'unset_rc=0\nalias foo=\x27echo FROM_ARRAY2\x27\nexpanded=[FROM_ARRAY2]\nafter_unalias_qrc=1')
  [ "$(read_rc c8)" -eq 0 ] && [ "$(read_out c8)" = "$expected" ] && [ -z "$(read_err c8)" ]
}

c9_unalias_and_listing() {
  cat > "$td/c9.sh" <<'EOF'
alias g="echo a b"
alias zz="echo z"
alias aa="echo a"
alias
unalias not_exist_xyz_0921
printf 'missing_rc=%s\n' "$?"
unalias -a
printf 'after_all_lines=%s\n' "$(alias | wc -l | tr -d ' ')"
EOF
  run_script "$BASH" "$td/c9.sh" c9
  local expected
  expected=$(printf "alias aa='echo a'\nalias g='echo a b'\nalias zz='echo z'\nmissing_rc=1\nafter_all_lines=0")
  [ "$(read_rc c9)" -eq 0 ] && [ "$(read_out c9)" = "$expected" ] && [[ "$(read_err c9)" == *"unalias:"* ]] && [[ "$(read_err c9)" == *"not found"* ]]
}

c10_cross_check_52() {
  local v53 v52
  v53=$("$BASH" -c 'printf "%s" "${BASH_VERSION%%(*}"')
  v52=$("$BASH52" -c 'printf "%s" "${BASH_VERSION%%(*}"' 2>/dev/null)
  [[ "$v53" == 5.3.* ]] || return 1
  [[ "$v52" == 5.2.* ]] || return 1

  local i rc53 rc52 out53 out52 err53 err52
  local cases=(0 1 2 3 4)
  for i in "${cases[@]}"; do
    case "$i" in
      0) code=$'shopt -s expand_aliases\nalias hi="echo ALIAS_OK"\nhi' ;;
      1) code='shopt -s expand_aliases; alias hi="echo ALIAS_OK"; hi' ;;
      2) code=$'shopt -s expand_aliases\nalias pre="echo FIRST"\nalias hello="echo HELLO_ALIAS"\nalias withSp="pre "\nwithSp hello' ;;
      3) code=$'shopt -s expand_aliases\nBASH_ALIASES[foo]="echo FROM_ARRAY"\nfoo' ;;
      4) code=$'shopt -s expand_aliases\nb() { echo "FB:$1"; }\nalias b="b -x"\nb' ;;
    esac
    rc53=0; rc52=0
    out53=$("$BASH" -c "$code" 2>"$td/x53_${i}.err") || rc53=$?
    out52=$("$BASH52" -c "$code" 2>"$td/x52_${i}.err") || rc52=$?
    [ "$rc53" -eq "$rc52" ] && [ "$out53" = "$out52" ] || return 1
    if [ "$i" -eq 1 ]; then
      [ "$rc53" -eq 127 ] || return 1
      [[ "$(cat "$td/x53_${i}.err")" == *"command not found"* ]] || return 1
      [[ "$(cat "$td/x52_${i}.err")" == *"command not found"* ]] || return 1
    else
      [ "$rc53" -eq 0 ] || return 1
      [ ! -s "$td/x53_${i}.err" ] || return 1
      [ ! -s "$td/x52_${i}.err" ] || return 1
      case "$i" in
        0) [ "$out53" = "ALIAS_OK" ] || return 1 ;;
        2) [ "$out53" = "FIRST echo HELLO_ALIAS" ] || return 1 ;;
        3) [ "$out53" = "FROM_ARRAY" ] || return 1 ;;
        4) [ "$out53" = "FB:-x" ] || return 1 ;;
      esac
    fi
  done
  return 0
}

names=(
  noninteractive_alias_stored_not_expanded
  sameline_vs_newline_and_eval
  function_runtime_vs_alias_parse_time
  function_body_alias_definition_order
  alias_chain_and_non_self_recursion
  trailing_space_expands_next_word
  bypass_backslash_quote_command_and_type
  bash_aliases_array_unset_quirk
  unalias_missing_and_sorted_listing
  cross_check_git_bash_52_core_cases
)

vals=()
checks=(c1_off_stored_no_expand c2_same_newline_eval c3_func_same_line_runtime c4_func_body_alias_order c5_chain_non_self_recursion c6_trailing_space_next_word c7_bypass_and_type_order c8_bash_aliases_unset_quirk c9_unalias_and_listing c10_cross_check_52)
all_ok=1
for fn in "${checks[@]}"; do
  if "$fn"; then
    vals+=("true")
  else
    vals+=("false")
    all_ok=0
  fi
done

for i in "${!names[@]}"; do
  printf '%s=%s\n' "${names[$i]}" "${vals[$i]}"
done

rm -rf "$td"
trap - EXIT
if [ "$all_ok" -eq 1 ]; then exit 0; else exit 1; fi
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
noninteractive_alias_stored_not_expanded=true
sameline_vs_newline_and_eval=true
function_runtime_vs_alias_parse_time=true
function_body_alias_definition_order=true
alias_chain_and_non_self_recursion=true
trailing_space_expands_next_word=true
bypass_backslash_quote_command_and_type=true
bash_aliases_array_unset_quirk=true
unalias_missing_and_sorted_listing=true
cross_check_git_bash_52_core_cases=true
```

![Bash alias 展开时机、尾部空格与递归防护实测 终端实测输出截图](/images/bash-alias-expand-timing-trailing-space-recursion-output.png)

前三行先把非交互开关与「同行陷阱」用对照实验钉死。`noninteractive_alias_stored_not_expanded=true` 里，主脚本一开头查询 `shopt -q expand_aliases` 得到返回码 1（非交互默认关闭；交互式终端才默认开），随后在关闭状态下子进程里定义 `hi` 别名再执行 `alias hi` 查询：查询返回码是 0，标准输出精确是 「alias hi='echo OK'」——证明 `alias` 内建命令定义和保存别名的动作本身完全正常，跟是否展开无关；紧接着下一行调用 `hi` 时子进程退出码变成 **127**，标准输出为空，捕获的错误流里含 `command not found`。这就是脚本新手最常见困惑「明明 alias 执行成功了为什么还说找不到命令」的完整答案。`sameline_vs_newline_and_eval=true` 对比三种写法：同样先 `shopt -s` 打开开关再 `alias hi` 定义，把三条命令用换行写进临时脚本文件后调用 `hi`，返回码 0 且输出 `ALIAS_OK`；而把三句用分号放在同一行（包括 `bash -c` 单行字符串或文件单行），返回码 **127**、标准输出为空、stderr 报 command not found；把同一行最后的调用改成 `eval hi` 后，返回码立刻变回 0 并输出 `ALIAS_OK`。根因是 Bash 按完整命令列表读入并做词法与别名展开，同一行分号列表在解析那一刻 `alias hi` 还没执行，`hi` 尚未注册为别名，展开阶段早已结束；之后执行到列表末尾的 `hi` 时不会回头重扫这一行。`eval` 之所以有效，是因为它在运行时把参数字符串当作全新输入再次送进解析器，这时前面的 `alias` 定义早已生效。`function_runtime_vs_alias_parse_time=true` 给出最一针见血的对照：同一行写 `f(){ echo FN_SAME_LINE; }; f` 返回码 0 且输出 `FN_SAME_LINE`——函数名查找发生在运行时而不是解析期宏替换，所以同一行定义函数后马上调用没问题，别名却在解析期就要查表。

第四、五行深入解析时机在函数体内的延伸与别名展开链。`function_body_alias_definition_order=true` 实测了比同行更隐蔽的一层规则：函数体是在**函数定义被读取解析的那一刻**完成别名展开的，之后调用函数时不会重新解析函数体去展开新别名。实验 A 先 `shopt -s` 打开开关，先写函数 `myf`（体内调用 `late_alias`），再定义 `late_alias` 别名，最后调用 `myf`——结果子进程返回码 127，错误流里既有 `late_alias` 也有 `command not found`；实验 B 保持完全相同的三个动作只是把顺序换成「先定义 `late_alias` 别名，再定义函数 `myf`」，调用 `myf` 就正常输出 `LATE_OK` 且返回码 0、stderr 为空。这也解释了为什么 source 完函数库再追加 alias 后调用库函数常常不生效：函数库定义时那一轮解析已经把函数体固定下来了。`alias_chain_and_non_self_recursion=true` 把链式展开与防自递归保护一起测清：不同名字构成链 `a1` 展开为 `a2`、`a2` 展开为 `echo CHAINED` 时，调用 `a1` 最终输出 `CHAINED`——处在命令位置的替换首词会继续尝试别名展开直到不再是别名；接着看非自递归保护：先定义 shell 函数 `b`，再定义别名 `b` 值为 `b -x`，调用 `b` 输出 「FUNC_B argc=1 arg1=-x」——外层 `b` 展开成 `b -x` 后，替换文本里的第一个词 `b` **不会再次做别名展开**（Bash 记录当前正在展开的别名名以打断自引用循环），于是它进入正常命令查找，命中了同名函数 `b` 并收到参数 `-x`；如果环境里既没有函数 `b` 也没有同名外部命令，像第三个子用例 `alias a` 值为 `a echo_self` 再调用 `a X`，内层 `a` 同样不二次展开，shell 直接拿字面命令名 `a` 去 `PATH` 找外部程序，找不到便返回 127、stderr 含 `a: command not found` 而**不会卡死或无限循环**——这套保护让自引用别名可以安全存在。

第六、七行把别名尾部空格与命令查找优先级彻底拆开。`trailing_space_expands_next_word=true` 用对照组精确展示尾部空格作用在哪里：先设背景别名 `pre`（值为 `echo FIRST`）和 `hello`（值为 `echo HELLO_ALIAS`），再设不带尾部空格的 `noSp`（值为 `pre`）与带尾部空格的 `withSp`（值为 `pre ` 多一个尾随空格）。调用 `noSp hello` 输出 `<FIRST hello>`：`noSp` 在命令位置展开成 `echo FIRST` 后，`hello` 处于参数位置，它自己的别名 `hello` **不被展开**，作为普通参数传给 `echo` 打印出字面 `hello`。调用 `withSp hello` 输出 `<FIRST echo HELLO_ALIAS>`：因为 `withSp` 展开值末尾有空格，Bash 会把紧跟其后的下一个 shell 单词 `hello` 也拿去做一次别名展开，`hello` 被替换为它的别名文本 `echo HELLO_ALIAS`；而这两个新单词出现在整条命令的**参数位置**（前面已经有 `echo FIRST` 作为命令部分），所以它们不会作为新命令执行，而是作为字面参数一起被 `echo` 打印成 `echo HELLO_ALIAS`。经典 「alias sudo='sudo '」 让 `sudo vim` 里第二个词的 `vim` 别名继续展开成 `nvim` 正是利用这一条：包装器名字后跟空格放行对下一个词的别名检查，下一词替换成什么若仍在参数位就只是参数，若包装器本身是用函数实现转发则由函数接收这些词。`bypass_backslash_quote_command_and_type=true` 在临时目录造一个输出 `EXTERNAL_F` 的可执行脚本 `f` 并把目录放到 `PATH` 最前，同时定义同名函数 `f` 和同名别名 `f`，在同一子进程里跑六种解析方式并与实测输出逐字比对：直接写 `f` 得到 `ALIAS_F`（别名最先截胡，同名函数也被挡住）；写反斜杠 `\f` 得到 「FUNC_F arg1=none」（反斜杠取消该词别名展开，但仍按正常优先级命中**函数** `f`）；单引号 `'f'` 和双引号包住 `f` 也都得到 「FUNC_F arg1=none」（引号词不做别名展开）；而 `command f` 得到 `EXTERNAL_F`（`command` 内建不仅绕过别名还跳过函数，直接找 `PATH` 外部程序——这是它和 `\f` 的核心区别）。`type -t -a f` 的输出依次为 `alias`、`function`、`file` 三行，直接画出查找优先级；随后 `unalias f` 后调用 `f` 变成 「FUNC_F arg1=none」，再 `unset -f f` 后变成 `EXTERNAL_F`，层层剥离证明了这条链没有隐藏环节。

最后三行覆盖 `BASH_ALIASES` 怪癖、列表输出规范与双版本一致性。`bash_aliases_array_unset_quirk=true` 在子进程里先通过 `BASH_ALIASES` 下标赋值创建 `foo` 别名再更新其值，随后执行 `unset` 删除 `BASH_ALIASES` 里的 `foo` 元素：实测 `unset` 返回码精确为 **0**，整个脚本 stderr 为空，没有任何报错，但紧接着 `alias foo` 查询依然输出 「alias foo='echo FROM_ARRAY2'」——别名根本没被删掉！同时别名本身功能完全正常（在开启展开下调用 `foo` 输出了 `FROM_ARRAY2`），直到改用真正的 `unalias foo` 删除后，`alias foo` 查询退出码才变成 1（别名不存在）。我们在探针里还顺手测过把整个 `BASH_ALIASES` 赋成空数组，别名照样没被清掉——所以 `BASH_ALIASES` 只是一个「写入即映射到别名表」的特殊视图，删除操作请老老实实走 `unalias`，不要写 `unset` 后自欺欺人不检查返回值之外的实际效果（这里连返回值都是骗人的 0）。`unalias_missing_and_sorted_listing=true` 验证日常列表与错误输出：定义 `g`、`zz`、`aa` 三个别名后执行不带参数的 `alias`，输出按字典序排列成三行标准 「alias 名称='值'」 格式（`aa`、`g`、`zz`），值里的空格被包在单引号内原样保留；对不存在的名字调 `unalias` 返回非零（捕获到脚本继续往下打印的 `missing_rc` 为 1），stderr 里同时含 `unalias:` 和 `not found` 字样，由主脚本重定向到临时文件读取所以主进程 stderr 干干净净；最后执行 `unalias -a` 清空全部别名后，再跑 `alias` 的行数为 **0**。`cross_check_git_bash_52_core_cases=true` 做了跨版本硬核对：先分别确认主解释器版本前缀是 `5.3.`（runner 的 Bash 5.3.20）与 `C:/Program Files/Git/bin/bash.exe` 版本前缀是 `5.2.`（Git Bash 5.2.26），再把 5 组核心用例（换行展开、同行失败、尾部空格展开、`BASH_ALIASES` 赋值展开、别名非自递归转函数调用）分别在两个二进制子进程里执行，断言两边退出码完全一致、stdout 逐字节相等且与预期字面量相等；对非报错用例两边子进程 stderr 文件大小必须为 0，对同行失败用例两边 stderr 都含 `command not found` 而标准输出为空，证明本篇核心结论在 5.2 和 5.3 之间没有任何差异。

## 常见报错与排查对照

下面七条对照整理 Bash 脚本里 alias 失效、展开结果怪异、误删不掉或绕过错误等高频现象，按触发机制和立即可用的修正手段归类，便于在 CI 日志里快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| hi: command not found 但 alias 查询有定义 | 非交互 shell 默认 expand_aliases 关闭，只存不展开 | 脚本开头显式 shopt -s expand_aliases 或直接改用 shell 函数替代别名 |
| 同一行 alias 定义后立即调用报 command not found | 整行先解析并做别名展开后才执行 alias 内建命令 | 定义与调用换行写，或在调用处改用 eval 强制运行时重新解析 |
| 函数体内别名没展开但外层直接写却展开 | 函数体在定义那一刻解析，调用后才定义的别名不在解析时表内 | 先定义所需 alias 再定义函数体，或函数体内改用函数调用与运行时求值 |
| 把下一词替换成了别名字符串但没当命令跑 | 上一别名带尾部空格触发参数位展开，结果落在参数位置 | 理解展开结果仍在原参数位置；若要让函数接收展开后的词可用包装函数转发 |
| 想用反斜杠绕过同名函数结果仍调到函数 | 反斜杠只抑制别名展开，命令查找顺序仍是函数优先于外部文件 | 需要跳过函数直调外部二进制时改用 command 前缀而不是反斜杠 |
| unset BASH_ALIASES 元素返回 0 别名却还在 | BASH_ALIASES 特殊数组视图的 unset 元素删除被静默忽略 | 删除单个别名用 unalias 名称，清空全部别名用 unalias -a |
| 子 bash -c 里别名全部丢失且开关也关了 | 子进程不继承父进程内存中的别名表，非交互默认也不展开 | 子脚本显式写 alias 并开 shopt；仅需传递 shopt 开关可考虑 BASHOPTS 导出影响 |

## 继承边界、词法重解析与复合命令展开时机

进阶脚本在独立临时脚本文件里验证更底层的展开机制：子 shell 与新 exec 子进程的继承差异、`BASHOPTS` 导出对子进程开关的影响、命令位置判定上下文、别名体的词法重分词、`command` 与 `builtin` 绕过链，以及 `shopt` 动态切换在逐行读取和 `{ ...; }` 复合组里的不同生效点，并再次对照 5.2 与 5.3。

```bash
#!/usr/bin/env bash

BASH52="C:/Program Files/Git/bin/bash.exe"
td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT

run_script() {
  local bin="$1" file="$2" tag="$3"
  local rc=0
  "$bin" "$file" "$td" >"$td/${tag}.out" 2>"$td/${tag}.err"
  rc=$?
  printf '%s\n' "$rc" >"$td/${tag}.rc"
}

read_out() { cat "$td/$1.out"; }
read_rc() { cat "$td/$1.rc"; }
read_err() { cat "$td/$1.err"; }

a1_subshell_inherit_child_isolated() {
  cat > "$td/a1.sh" <<'EOF'
shopt -s expand_aliases
alias hi="echo HI_ALIAS"
printf 'sub=%s\n' "$( (hi) )"
printf 'cmdsub=%s\n' "$(hi)"
bash -c 'shopt -q expand_aliases; printf "child_shopt_rc=%s\n" "$?"; alias hi >/dev/null 2>&1 || printf "child_alias_missing\n"' > "$1/a1_inner.out" 2>"$1/a1_inner.err"
cat "$1/a1_inner.out"
printf 'inner_err_empty=%s\n' "$( [ -s "$1/a1_inner.err" ] && echo 0 || echo 1 )"
EOF
  run_script "$BASH" "$td/a1.sh" a1
  local expected
  expected=$(printf 'sub=HI_ALIAS\ncmdsub=HI_ALIAS\nchild_shopt_rc=1\nchild_alias_missing\ninner_err_empty=1')
  [ "$(read_rc a1)" -eq 0 ] && [ "$(read_out a1)" = "$expected" ] && [ -z "$(read_err a1)" ]
}

a2_bashopts_exports_shopt_not_alias() {
  cat > "$td/a2.sh" <<'EOF'
shopt -s expand_aliases
case ":$BASHOPTS:" in *:expand_aliases:*) printf 'bashopts_has=1\n' ;; *) printf 'bashopts_has=0\n' ;; esac
alias hi="echo HI_ALIAS"
export BASHOPTS
bash -c 'shopt -q expand_aliases; printf "child_shopt_rc=%s\n" "$?"; alias hi >/dev/null 2>&1 || printf "child_alias_missing\n"' > "$1/a2_inner.out" 2>"$1/a2_inner.err"
cat "$1/a2_inner.out"
printf 'inner_err_empty=%s\n' "$( [ -s "$1/a2_inner.err" ] && echo 0 || echo 1 )"
EOF
  run_script "$BASH" "$td/a2.sh" a2
  local expected
  expected=$(printf 'bashopts_has=1\nchild_shopt_rc=0\nchild_alias_missing\ninner_err_empty=1')
  [ "$(read_rc a2)" -eq 0 ] && [ "$(read_out a2)" = "$expected" ] && [ -z "$(read_err a2)" ]
}

a3_command_position_contexts() {
  cat > "$td/a3.sh" <<'EOF'
shopt -s expand_aliases
alias hi="echo HI_ALIAS"
alias cat2="cat"
printf 'arg_pos=%s\n' "$(echo hi)"
printf 'bang=%s\n' "$(! hi)"
printf 'assign_prefix=%s\n' "$(FOO=1 hi)"
printf 'pipe_rhs=%s\n' "$(echo PIPE_DATA | cat2)"
EOF
  run_script "$BASH" "$td/a3.sh" a3
  local expected
  expected=$(printf 'arg_pos=hi\nbang=HI_ALIAS\nassign_prefix=HI_ALIAS\npipe_rhs=PIPE_DATA')
  [ "$(read_rc a3)" -eq 0 ] && [ "$(read_out a3)" = "$expected" ] && [ -z "$(read_err a3)" ]
}

a4_quote_style_definition_time() {
  cat > "$td/a4.sh" <<'EOF'
shopt -s expand_aliases
V='FIRST_VAL'
alias dq="echo $V"
alias sq='echo $V'
V='SECOND_VAL'
printf 'dq=[%s] sq=[%s]\n' "$(dq)" "$(sq)"
EOF
  run_script "$BASH" "$td/a4.sh" a4
  [ "$(read_rc a4)" -eq 0 ] && [ "$(read_out a4)" = "dq=[FIRST_VAL] sq=[SECOND_VAL]" ] && [ -z "$(read_err a4)" ]
}

a5_retokenize_positional_args() {
  cat > "$td/a5.sh" <<'EOF'
shopt -s expand_aliases
show_args() { printf 'n=%s first=[%s]\n' "$#" "$1"; }
alias ll="show_args 'a b'"
ll
alias app='echo'
printf 'app=[%s]\n' "$(app X Y)"
set -- one two
alias cnt='echo $#'
printf 'cnt=[%s]\n' "$(cnt)"
EOF
  run_script "$BASH" "$td/a5.sh" a5
  local expected
  expected=$(printf 'n=1 first=[a b]\napp=[X Y]\ncnt=[2]')
  [ "$(read_rc a5)" -eq 0 ] && [ "$(read_out a5)" = "$expected" ] && [ -z "$(read_err a5)" ]
}

a6_alias_body_command_backslash_builtin() {
  cat > "$td/a6.sh" <<'EOF'
shopt -s expand_aliases
d=$(mktemp -d)
printf '#!/usr/bin/env bash\necho EXTERNAL_F\n' > "$d/f"
chmod +x "$d/f"
export PATH="$d:$PATH"
f() { echo "FUNC_F"; }
alias f_cmd="command f"
printf 'cmd_body=%s\n' "$(f_cmd)"
alias f="\f"
printf 'bs_self=%s\n' "$(f)"
alias echo="echo ALIASED_ECHO"
printf 'alias_echo=%s\n' "$(echo X)"
printf 'builtin_out=%s\n' "$(builtin echo BUILTIN_OK)"
rm -rf "$d"
EOF
  run_script "$BASH" "$td/a6.sh" a6
  local expected
  expected=$(printf 'cmd_body=EXTERNAL_F\nbs_self=FUNC_F\nalias_echo=ALIASED_ECHO X\nbuiltin_out=BUILTIN_OK')
  [ "$(read_rc a6)" -eq 0 ] && [ "$(read_out a6)" = "$expected" ] && [ -z "$(read_err a6)" ]
}

a7_trailing_space_chain_and_quotes() {
  cat > "$td/a7.sh" <<'EOF'
shopt -s expand_aliases
alias pre="echo FIRST"
alias hello="echo HELLO_ALIAS"
alias withSp="pre "
alias pre_mid="mid "
alias mid="echo FIRST "
printf 'chain=[%s]\n' "$(pre_mid hello)"
printf 'unq=[%s]\n' "$(withSp hello)"
printf 'sq=[%s]\n' "$(withSp 'hello')"
printf 'dq=[%s]\n' "$(withSp "hello")"
printf 'bs=[%s]\n' "$(withSp \hello)"
EOF
  run_script "$BASH" "$td/a7.sh" a7
  local expected
  expected=$(printf 'chain=[FIRST echo HELLO_ALIAS]\nunq=[FIRST echo HELLO_ALIAS]\nsq=[FIRST hello]\ndq=[FIRST hello]\nbs=[FIRST hello]')
  [ "$(read_rc a7)" -eq 0 ] && [ "$(read_out a7)" = "$expected" ] && [ -z "$(read_err a7)" ]
}

a8_shopt_toggle_and_compound_group() {
  cat > "$td/a8.sh" <<'EOF'
shopt -s expand_aliases
alias hi="echo HI_ONE"
printf 'L1=[%s]\n' "$(hi)"
shopt -u expand_aliases
hi > "$1/dyn_hi.out" 2>"$1/dyn_hi.err"
printf 'L2_rc=%s nf=%s\n' "$?" "$(grep -c 'command not found' "$1/dyn_hi.err" || true)"
shopt -s expand_aliases
printf 'L3=[%s]\n' "$(hi)"
{ shopt -u expand_aliases; alias h2="echo H2"; h2; } > "$1/grp_h2.out" 2>"$1/grp_h2.err"
printf 'grp_rc=%s nf=%s\n' "$?" "$(grep -c 'command not found' "$1/grp_h2.err" || true)"
EOF
  run_script "$BASH" "$td/a8.sh" a8
  local expected
  expected=$(printf 'L1=[HI_ONE]\nL2_rc=127 nf=1\nL3=[HI_ONE]\ngrp_rc=127 nf=1')
  [ "$(read_rc a8)" -eq 0 ] && [ "$(read_out a8)" = "$expected" ] && [ -z "$(read_err a8)" ]
}

a9_source_line_vs_sameline() {
  cat > "$td/src_ok.sh" <<'EOF'
alias sh1="echo SRC_OK"
sh1
EOF
  cat > "$td/src_bad.sh" <<'EOF'
alias sh2="echo SRC_TWO" ; sh2
EOF
  cat > "$td/a9.sh" <<'EOF'
shopt -s expand_aliases
source "$1/src_ok.sh"
source "$1/src_bad.sh" > "$1/src_bad.out" 2>"$1/src_bad.err"
printf 'bad_src_rc=%s nf=%s out_empty=%s\n' "$?" "$(grep -c 'command not found' "$1/src_bad.err" || true)" "$( [ -s "$1/src_bad.out" ] && echo 0 || echo 1 )"
EOF
  run_script "$BASH" "$td/a9.sh" a9
  local expected
  expected=$(printf 'SRC_OK\nbad_src_rc=127 nf=1 out_empty=1')
  [ "$(read_rc a9)" -eq 0 ] && [ "$(read_out a9)" = "$expected" ] && [ -z "$(read_err a9)" ]
}

a10_cross_check_52_adv() {
  local v53 v52
  v53=$("$BASH" -c 'printf "%s" "${BASH_VERSION%%(*}"')
  v52=$("$BASH52" -c 'printf "%s" "${BASH_VERSION%%(*}"' 2>/dev/null)
  [[ "$v53" == 5.3.* ]] || return 1
  [[ "$v52" == 5.2.* ]] || return 1

  local tags=(a1 a2 a4 a6 a7 a8)
  local t rc53 rc52
  for t in "${tags[@]}"; do
    run_script "$BASH" "$td/${t}.sh" "x53_${t}"
    run_script "$BASH52" "$td/${t}.sh" "x52_${t}"
    rc53=$(read_rc "x53_${t}")
    rc52=$(read_rc "x52_${t}")
    [ "$rc53" -eq 0 ] && [ "$rc52" -eq 0 ] || return 1
    [ "$(read_out "x53_${t}")" = "$(read_out "x52_${t}")" ] || return 1
    [ ! -s "$td/x53_${t}.err" ] || return 1
    [ ! -s "$td/x52_${t}.err" ] || return 1
    [ "$(read_out "x53_${t}")" = "$(read_out "$t")" ] || return 1
  done
  return 0
}

names=(
  adv_subshell_cmdsub_inherit_not_child
  adv_bashopts_exports_shopt_not_alias
  adv_command_position_contexts
  adv_double_vs_single_quote_definition
  adv_retokenize_and_positional_args
  adv_alias_body_command_backslash_builtin
  adv_trailing_space_chain_and_quotes
  adv_shopt_toggle_and_compound_group
  adv_source_newline_vs_sameline
  adv_cross_check_git_bash_52
)

checks=(a1_subshell_inherit_child_isolated a2_bashopts_exports_shopt_not_alias a3_command_position_contexts a4_quote_style_definition_time a5_retokenize_positional_args a6_alias_body_command_backslash_builtin a7_trailing_space_chain_and_quotes a8_shopt_toggle_and_compound_group a9_source_line_vs_sameline a10_cross_check_52_adv)

vals=()
all_ok=1
for fn in "${checks[@]}"; do
  if "$fn"; then
    vals+=("true")
  else
    vals+=("false")
    all_ok=0
  fi
done

for i in "${!names[@]}"; do
  printf '%s=%s\n' "${names[$i]}" "${vals[$i]}"
done

rm -rf "$td"
trap - EXIT
if [ "$all_ok" -eq 1 ]; then exit 0; else exit 1; fi
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_subshell_cmdsub_inherit_not_child=true
adv_bashopts_exports_shopt_not_alias=true
adv_command_position_contexts=true
adv_double_vs_single_quote_definition=true
adv_retokenize_and_positional_args=true
adv_alias_body_command_backslash_builtin=true
adv_trailing_space_chain_and_quotes=true
adv_shopt_toggle_and_compound_group=true
adv_source_newline_vs_sameline=true
adv_cross_check_git_bash_52=true
```

前两行把「谁能继承别名」与「谁能继承展开开关」分成了两件事，结论非常清晰。`adv_subshell_cmdsub_inherit_not_child=true` 在同一子进程脚本里先开 `expand_aliases` 并定义 `hi` 别名：圆括号子 shell `(hi)` 和命令替换 `$(hi)` 分别输出 `HI_ALIAS` 和 `HI_ALIAS`——它们本质上是 fork 出的当前 shell 副本，共享父 shell 内存里的别名表和 `shopt` 设置，所以在它们内部别名照常展开；紧接着用 `bash -c` 拉起一个全新的子进程去查 `expand_aliases` 状态，得到退出码 **1**（新进程里开关又回到了非交互默认关闭），查别名 `hi` 也失败输出 `child_alias_missing`，内部 stderr 文件为空。别名存放在 shell 进程私有内存的数据结构里，不像环境变量那样随 execve 自动传给子进程。`adv_bashopts_exports_shopt_not_alias=true` 进一步拆开「开关」与「别名表」的传播路径：`shopt -s` 打开 `expand_aliases` 后，只读冒号分隔列表 `BASHOPTS` 里确实包含 `expand_aliases`（注意 `shopt` 选项归 `BASHOPTS`，而 `set -o` 选项才归 `SHELLOPTS`——探针里导出 `SHELLOPTS` 给子进程开关仍是关的 rc=1）；执行 `export BASHOPTS` 把该环境变量导出后，子 `bash -c` 启动时会读取 `BASHOPTS` 恢复开关状态，实测子进程的 `shopt -q expand_aliases` 返回码变成了 **0**（开关被继承打开了！），但子进程里 `alias hi` 查询仍然失败、别名依然缺失。这是一个非常实用的环境排错点：如果你在 CI 里发现子 `bash` 莫名其妙开启了 `expand_aliases` 这种非交互默认关闭的选项，去检查父进程环境是不是把 `BASHOPTS` 导出出去了；但即使开关传过去了，具体别名名值也不会自动出现在子进程里。本篇这两段 adv 脚本随后立刻在独立子脚本内运行，不会把导出的 `BASHOPTS` 泄漏回主测试脚本环境。

第三、四、五行剖析词法上下文与重分词规则。`adv_command_position_contexts=true` 测四种位置上下文：把别名 `hi` 放在 `echo` 后面当参数时输出字面 `hi`（参数位置默认不做别名展开）；前面加取反保留字 `!` 后输出 `HI_ALIAS`（`!` 是管道列表前的保留控制词，`hi` 仍处于命令位置，展开照常发生）；在命令词前加环境变量赋值前缀（用变量名 `FOO` 赋值的临时前缀形式）后调用 `hi` 同样展开并输出 `HI_ALIAS`、返回码 0（前置临时环境变量赋值不影响对后面命令词的别名识别）；管道右侧放一个值为 `cat` 的别名命令接在 `echo PIPE_DATA` 后，输出 `PIPE_DATA`，说明管道每一段的起始命令词都独立满足命令位置条件。`adv_double_vs_single_quote_definition=true` 展示定义时引号决定变量展开时机：先把变量 `V` 设为 `FIRST_VAL`，分别用双引号定义别名 `dq` 的值、用单引号定义别名 `sq` 的值，然后把 `V` 改成 `SECOND_VAL` 再调用两个别名——`dq` 打印 `FIRST_VAL` 而 `sq` 打印 `SECOND_VAL`。双引号在 `alias` 赋值那一刻就让外层 shell 把 `$V` 展开成死字符串存进了别名表，之后调用只是 echo 静态文本；单引号把 `$V` 两个字符原样存进别名体，等每次执行别名展开后才在当前 shell 上下文里做参数扩展，所以看到的是当时的最新值。`adv_retokenize_and_positional_args=true` 三连实验揭示别名本质是「纯文本替换加重新词法分词」而非函数形参绑定：给 `alias ll` 的定义值里写一个带单引号的 `'a b'` 调用参数打印函数 `show_args`，实际输出 「n=1 first=[a b]」——别名体里的引号在替换后参与 shell 重新分词，`a b` 被合成**一个**参数（`n` 为 1）而不是两个字，引号本身也不会作为字面字符留下；给一个简单 `echo` 别名追加调用方参数 `X Y` 后输出 `X Y`，因为调用方跟在原别名后面的词直接按文本接在展开结果后面再统一分词；先用 `set --` 设置两个位置参数再定义值含 `$#` 的别名，调用时输出 `2`——`$#` 是在执行期对当前 shell 位置参数求值，别名本身并不会像函数那样给每次调用新开一套独立的参数作用域或拦截多余实参。

第六、七、八行看别名体里的绕过词、尾部空格与引号交互，以及复合命令边界。`adv_alias_body_command_backslash_builtin=true` 验证三种把绕过手段写进别名值的做法：别名 `f_cmd` 的值里带 `command f` 时调用它输出 `EXTERNAL_F`（`command` 内建跳过了同名函数 `f` 直接执行外部文件）；而自名别名 `f` 的值设为反斜杠加 `f` 时调用 `f` 输出 `FUNC_F`（外层 `f` 展开一次得到 `\f`，词首反斜杠在展开输出中继续起引用作用，禁止对该词再做别名展开，同时落到正常查找的函数 `f` 上——这就是经典防同名别名/函数循环惯用法的实测依据，若目标是绕过函数拿外部二进制则应用 `command` 版本）；再定义会改变 `echo` 输出的别名后，`$(echo X)` 输出 `ALIASED_ECHO X`（调用方参数 `X` 被文本拼接在别名展开值之后），而 `builtin echo BUILTIN_OK` 输出 `BUILTIN_OK`——`builtin` 内建直接调同名 shell 内建命令，既跳过别名也跳过同名函数包装。`adv_trailing_space_chain_and_quotes=true` 进一步补齐尾部空格的复合规则：第一，连续两级带尾部空格的别名 `pre_mid` 展开为 `mid ` 再链到带尾空格的 `mid` 时，`pre_mid hello` 的最终输出是 「chain=[FIRST echo HELLO_ALIAS]」，展开文本仍按词位置落入命令或参数槽位；第二也是更精细的一点——当前面别名带尾部空格时，对下一个词的别名展开是「发起一次尝试」而不是「无视引用强替」：给 `withSp hello` 的 `hello` 分别套单引号、双引号或在词首加反斜杠后，三种写法输出全部变成 `FIRST hello`（与没展开参数时一致），只有不带引号裸写 `hello` 才输出 `FIRST echo HELLO_ALIAS`！也就是说引号/反斜杠对当前词的抑制规则优先级高于上一别名尾部空格触发的展开尝试。`adv_shopt_toggle_and_compound_group=true` 揭示 `shopt` 开关动态生效的解析粒度：在逐行简单命令组成的脚本里，打开开关调用 `hi` 得 `HI_ONE`，单独一行执行 `shopt -u` 关闭后，下一行 `hi` 立即报 `command not found`（退出码 127、stderr 命中标记 1），再单独一行 `shopt -s` 打开后下一行 `hi` 又恢复输出 `HI_ONE`——Bash 从脚本文件读取非复合简单命令是一条读完执行一条，下一行解析时上一行 `shopt` 已生效，而别名定义在关闭期间一直留在表里没被清除。但一旦把 `shopt -u`、`alias h2` 和调用 `h2` 三句全放进同一行的花括号复合组 `{ ...; }` 里，结果立刻变成 grp_rc 结果为 127（同样报 command not found）：整个花括号组是一个**完整复合命令**，Bash 在执行组内第一条命令之前就把整个组读完并完成词法别名扫描了——这与同行分号串失败的机理完全同源，只是作用域从「一行」扩大到了「整个复合结构」。

最后两行验证 `source` 与跨版本复核。`adv_source_newline_vs_sameline=true` 准备两份被 source 的脚本文件：一份把别名定义与调用写在相邻两行，另一份在同一行用分号串起定义与调用；在当前开启了 `expand_aliases` 的子脚本里先后 `source` 它们——两份文件都被**当前 shell 自己**读取执行（不像子 `bash 脚本文件` 那样新开进程隔离环境），因此第一份的别名直接在当前上下文注册并执行，标准输出先得到 `SRC_OK`；第二份因为定义和调用在同一行解析单元里，调用时报 `command not found`，标准输出为空，源命令的返回码是 **127**，stderr 捕获文件里命中标记为 1。这清楚区分了 `source` 的两个维度：在**作用域**上它与当前 shell 共享别名表和变量，而在**解析时机**上它和直接执行脚本文件遵循完全相同的逐行读取解析规则，同行定义立即调用照样不展开。`adv_cross_check_git_bash_52=true` 把本篇进阶脚本里六个包含复杂子 shell、环境变量导出、别名体绕过与复合组行为的测试脚本文件原封不动地分别在 runner Bash 5.3.20 与 Git Bash 5.2.26 下各跑一遍，并再与本轮 5.3.20 首次结果对照：六个脚本在两个版本下退出码全部为 0，外层 stderr 文件全部为空（脚本内部的预期报错早已重定向进各自的临时子文件），且 5.2.26 与 5.3.20 产出的 stdout 逐字节完全一致——包括子 shell 继承输出、`BASHOPTS` 导出后子进程开关开而别名仍缺、单双引号定义时机差异、别名体内 `command` 与反斜杠加 `builtin` 结果、尾部空格链加引号抑制组合，以及动态 `shopt` 切换与花括号组失败对照。结论可以安心推广到这两个常见 Git Bash 与 Cygwin Bash 版本线。

## 注意事项与适用边界

- 脚本里需要带参数逻辑或条件分支时优先用函数而非 alias，函数在运行期解析名字且同行定义可调用；alias 是纯文本替换，复杂逻辑极易踩词法边界坑。
- BASH_ALIASES 赋值虽能建改别名，但 unset 元素在 5.2 与 5.3 均静默无效；通过 BASH_ALIASES 或直接 alias 定义的别名统一用 unalias 删除并在脚本里检查后续 alias 查询结果。
- 非交互默认关闭 expand_aliases 且别名不跨 exec 子进程继承；若导出 BASHOPTS 会把 shopt 开关带进子 bash，排查子进程展开行为异常时应一并检查环境变量。
- 尾部空格只触发下一个单词的别名展开尝试，被引号或反斜杠保护的单词仍不展开；展开文本若落在参数位置也不会变成新命令，写包装别名时需按此设计。

