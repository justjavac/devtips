---
title: Bash case 分支穿透符、退出状态码与变量模式引号陷阱实测
slug: bash-case-fallthrough-double-semicolon-ampersand
summary: case 中 ;& 跳过模式判断直接执行下一分支体，;;& 继续测试后续模式，无匹配返回码是 0 不是 1。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-23'
publishedAt: '2026-09-23'
tags:
- bash
- shell
- case
- git-bash
---

Bash 的 case 语句除了常见的双分号 `;;`，还支持 `;&` 与 `;;&` 两种穿透终止符；它们看似只差一个符号，实际控制流却分别作用在“语句体”和“模式测试”两个不同阶段，再叠加退出状态码、glob 模式语义与 extglob 解析时机，写错时既不报错又难排查。

先把三种终止符的分工一句话说透。`;;` 执行完当前分支语句体后立即跳出整个 case。`;&`（fall-through）会**无条件跳进紧邻的下一个分支的语句体执行，完全不拿输入词去测试下一个分支的模式**，执行完后按那个分支自己的终止符继续往下走——本机实测输入 `b` 进入 `b)` 后用 `;&` 串起 `c)`、`d)`，输出依次是 `B`、`C`、`D`，哪怕模式 `d` 根本不等于输入 `b` 也照样执行了 `d)` 的语句体。`;;&`（continue matching）则是**放弃当前语句体的后续执行，但继续向后测试剩余分支的模式**：只有后续分支的模式真正匹配输入词才会执行它的语句体。实测 `case b in b) 输出 ONE ;;& z) 输出 Z ;;& b*) 输出 THREE ;; esac` 只输出 `ONE` 和 `THREE` 两行，中间模式 `z` 被跳过。

更烧脑的是三种终止符混用时的组合规则，核心口诀是：**决定“接下来怎么走”的，是你当前所在分支尾巴上的那个终止符，而不是你是怎么进来的。** 本机实测两组对照最能说明问题：第一组 `b) 输出 HIT ;;& z) 输出 Z ;& y) 输出 Y ;;` 对输入 `b` 只输出 `HIT`——因为 `;;&` 之后去测 `z` 模式不匹配 `b`，`z)` 的语句体根本没执行，挂在 `z)` 尾巴上的 `;&` 自然也不会触发。第二组 `b) 输出 ONE ;& z) 输出 TWO ;;& z*) 输出 THREE ;;` 对输入 `b` 输出 `ONE` 和 `TWO`——虽然 `z)` 是被 `;&` 强行跳进来的，但 `z)` 自己的终止符 `;;&` 仍然生效，于是接着去测下一个模式 `z*` 是否匹配原始输入 `b`，结果 `z*` 不匹配 `b`，`THREE` 被跳过；如果把最后一个模式改成 `b*`，同样的结构就会输出 `ONE`、`TWO`、`THREE` 三个 token。

退出码与模式匹配方面也有几处与直觉相反的实测结果。整个 `case` 没有任何分支匹配时退出状态码是 **0 而不是 1**（哪怕进入 case 之前上一条命令刚返回非 0，无匹配 case 也会把 `$?` 归 0），所以指望 `case ... esac || 兜底命令` 来处理“未命中分支”永远触发不了兜底。有分支执行时 case 的状态码等于**最后实际执行的那条命令**的状态码——例如 `b) false ;;& b*) true ;;` 整体返回 0，而 `x) false ;;& z) true ;;`（`z` 未命中导致 `true` 没跑）整体却返回 1。模式匹配本身是 shell glob 而不是正则（`.`、`+` 都是字面字符），模式位置变量加不加双引号直接决定变量里的 `*` 是通配符还是字面星号；`@(...)` 这类 extglob 扩展模式在解析阶段就要求开启 `shopt -s extglob`，甚至在 `bash -c 'shopt -s extglob; case ...'` 单行写法里也会因“先整体解析、后执行 shopt”而报语法错误退出码 2。本文所有核心用例都同时在 Bash 5.3.20 与 Git Bash 5.2.26 下做了子进程复核。

## 操作与核心参数

下面的 Bash 演示代码兼容 Bash 5.2 与 5.3，不需要任何临时文件，直接复制运行即可看清三类现象：`;&` 与 `;;&` 对同一输入的不同输出序列、变量模式加双引号与否的三种匹配结果、无匹配与分支内 false 的返回码对比，以及通过位置参数个数分发命令的常见写法。输出全部为单行确定字符串，末尾脚本整体退出码为 0 且 stderr 为空。

```bash
#!/usr/bin/env bash

demo_amp() {
  case "$1" in
    b) printf 'B ' ;&
    c) printf 'C ' ;&
    d) printf 'D\n'
      ;;
  esac
}

demo_semi_amp() {
  case "$1" in
    b) printf 'ONE ' ;;&
    z) printf 'Z ' ;;&
    b*) printf 'THREE\n'
      ;;
  esac
}

printf 'amp(b): '; demo_amp b
printf 'amp(c): '; demo_amp c
printf 'semi_amp(b): '; demo_semi_amp b

pat='a*'
r_unq=$(case abc in $pat) printf 'MATCH' ;; *) printf 'NO' ;; esac)
r_q=$(case abc in "$pat") printf 'MATCH' ;; *) printf 'NO' ;; esac)
r_qlit=$(case 'a*' in "$pat") printf 'MATCH' ;; *) printf 'NO' ;; esac)
printf 'pattern tokens: unquoted=%s quoted=%s literal=%s\n' "$r_unq" "$r_q" "$r_qlit"

case nomatch_xyz in a) false ;; esac
printf 'no_match_rc=%d\n' "$?"

case b in b) false ;; esac
printf 'match_false_rc=%d\n' "$?"

case b in b) false ;& z) true ;; esac
printf 'chain_last_cmd_rc=%d\n' "$?"

arg_count() {
  case $# in
    0) printf 'ZERO' ;;
    1) printf 'ONE' ;;
    *) printf 'MANY' ;;
  esac
}
printf 'arg_count cases: %s %s %s\n' "$(arg_count)" "$(arg_count a)" "$(arg_count a b)"
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `;;` 标准终止符立即跳出整个 case 语句 | 执行完当前匹配分支的语句体后立即结束整个 case 语句 | 后续分支不再测试也不执行；当前分支最后一条命令的退出码即整个 case 的退出码 |
| `;&` 无条件穿透进入下一分支语句块执行 | 跳到紧邻的下一分支语句体执行，跳过对下一分支模式的匹配测试 | 对输入 b 配 b 到 c 再到 d 链实测输出 B C D；落点分支自己的终止符决定后续行为 |
| `;;&` 结束本段并继续匹配后续各模式 | 结束当前分支语句体执行，继续测试后续分支的模式是否匹配输入 | 只执行模式真正匹配的后续分支，未命中分支跳过且其自带终止符不会被触发 |
| `case` 语句退出状态码具体返回规则 | 返回最后实际执行的那条命令的状态码，无分支匹配时返回 0 | 无匹配返回 0 导致后置失败兜底不触发；空分支体被执行会重置状态码为 0，set -e 下 false 立即退出 |
| `case` 模式位置变量的展开与引号规则 | 不加双引号时变量值作为 glob 模式参与匹配，加双引号后按字面字符串匹配 | pat 值为 `a*` 时未加引号匹配 abc，加双引号不匹配 abc 但匹配字面 `a*`；变量中的竖线不是分隔符 |
| `case` 模式列表分隔符与可选左括号语法 | 在同一分支标签里用竖线分隔多个候选模式，模式前可写左括号 | `png` 或 `jpg` 多模式可共用语句体；`case a in (a)` 合法；空 case `case a in esac` 合法返回 0 |
| `shopt` 的 `extglob` 扩展模式组 | 提供 `@(...)`、`+(...)`、`*(...)` 等扩展 glob 组模式语法 | 默认关闭时字面写进代码报语法错 rc=2；需用脚本换行写 shopt 或用 `bash -O extglob` 启动子 shell |

## 多格式构建参数分发脚本的防漏分支场景

设想你在维护一个跨平台构建脚本，需要把用户传入的子命令和格式参数分发到不同处理函数：比如 `build` 和 `deploy` 都需要先执行一段通用环境检查（但 `deploy` 还要额外走上线准备），图片压缩子命令要支持多种图片后缀（含大写后缀），未知选项要明确报错退出非零，而普通用户忘记传参数时也要给出用法提示。

很多脚本作者用 if-elif 写这类分发没问题，一旦换成 `case` 混用 `;&` 和 `;;&` 就容易写出“多执行了一段代码”或“该执行的后置步骤被跳过”的 bug。第一种典型错误是把 `;&` 当成 `;;&` 用：本来只想让输入同时匹配多个模式时叠加执行处理逻辑（例如 `b` 既走通用逻辑又走 `b*` 逻辑），结果误写 `;&` 跳进了模式 `z)` 的分支，哪怕输入根本不是 `z` 也执行了 `z` 的语句体。反过来，如果你的需求确实是“当命中某分支后，无条件追加执行下一个分支的处理段”（例如 `preview` 之后紧接着复用 `build` 的构建步骤），那恰恰该用 `;&`：写 `preview)` 做预览准备后接 `;&` 落到 `build)`，无需让输入去匹配 `build` 模式本身就能进入构建段；但若 `build)` 末尾又写了 `;;&`，它还会继续测试后续模式，所以设计穿透链时要**把链上每个分支自己的终止符一并规划好**，不要只盯着你手动写的那一个跳转点。

第二种典型错误是退出码误判。脚本外层常常写 `case "$cmd" in ... esac || die "未知子命令: $cmd"`，作者以为找不到分支时 `case` 会像 grep 找不到匹配那样返回非零——实测无匹配时 `case` 返回 **0**，这条 `||` 后面的 `die` 根本不会运行，未知子命令被静默放过！正确写法是在 `case` 模式列表里显式加上 `*)` 兜底分支，在 `*)` 中明确返回或退出非零状态码（例如在函数内写 `return 2`，脚本顶层写 `exit 2` 或用 `printf ... >&2` 输出到 stderr 后 `exit 1`）。同理，子句里放 `false` 之类返回非零的命令时，若 case 是在普通命令位置执行（不在 `if` 条件里），一旦用户环境开了 `set -e`，shell 会当场退出，后面用 `;;&` 安排的“救援分支”根本没机会执行——本文在子进程里实测 `set -e; case b in b) false ;;& b*) echo OK ;; esac` 退出码为 1 且 `OK` 完全没打印。所以分支内可能失败的探测命令应当主动写 `cmd || true`（或者干脆在 `if case ...` 条件语境中运行 case，明确处理退出码），不要依赖 `;;&` 在 `set -e` 下救命。

第三种容易踩的是动态模式与扩展模式。运维同学经常把一组后缀配置在变量里，例如写 `pat='jpg|png'` 然后 `case "$ext" in $pat)`，期待它能像字面 `jpg|png)` 那样匹配两种后缀——实测**匹配失败**，`jpg` 落进了 `*)` 分支！原因是 `|` 作为模式列表分隔符只在 Bash 解析器读取字面语法时生效，等参数展开把 `|` 带进 `$pat` 时，它只会被当成模式里的一个字面竖线字符去匹配；未加引号的 `$pat` 里能被当成通配符的只有 `*`、`?` 和方括号字符组这类匹配期 glob 符号。如果一定要复用多模式列表，要么把分支条件写成未加引号的 `case "$ext" in $pat)` 但传入只含 glob 通配符的模式（如 `*.jpg`），要么直接用 `shopt -s extglob` 配合 extglob 分组，要么老实用 `case "$ext" in jpg|png)` 明确列出来。若你的模式里还包含 `a@(bc|x)d)` 这种 extglob 字面写法，切记不要在 `bash -c` 字符串里把 `shopt -s extglob;` 写在同一行 `case` 前面——本机在 Bash 5.3.20 和 Git Bash 5.2.26 上都实测这种写法直接报 `syntax error near unexpected token '('` 退出码 2；应把 `shopt -s extglob` 放在脚本文件单独一行、放在下一行 `case` 之前执行，或者用 `bash -O extglob` 启动子 shell。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT
gitbash='C:/Program Files/Git/bin/bash.exe'

tokens_of_lines() {
  tr '\n' ' ' | sed 's/ *$//'
}

check_double_semicolon_stops_immediately() {
  local r1 r2
  r1=$(case b in b) printf 'B' ;; c) printf 'C' ;; *) printf 'STAR' ;; esac)
  r2=$(case b in b) printf 'B1 ' ;; *) printf 'STAR ' ;; esac; printf 'END\n' | sed 's/ *$//')
  [ "$r1" = "B" ] && [ "$r2" = "B1 END" ]
}

check_amp_fallthrough_skips_pattern_test() {
  local r1 r2 r3 r4
  r1=$(case b in b) printf 'B ' ;& c) printf 'C ' ;& d) printf 'D\n' ;; esac | tokens_of_lines)
  r2=$(case c in b) printf 'B ' ;& c) printf 'C ' ;& d) printf 'D\n' ;; esac | tokens_of_lines)
  r3=$(case x in b) printf 'B ' ;& c) printf 'C ' ;; *) printf 'STAR\n' ;; esac | tokens_of_lines)
  r4=$(case b in b) printf 'B ' ;& z) printf 'Z ' ;& q) printf 'Q\n' ;; esac | tokens_of_lines)
  [ "$r1" = "B C D" ] && [ "$r2" = "C D" ] && [ "$r3" = "STAR" ] && [ "$r4" = "B Z Q" ]
}

check_double_semi_amp_tests_later_patterns() {
  local r1 r2 r3
  r1=$(case b in b) printf 'ONE ' ;;& z) printf 'Z ' ;;& b*) printf 'THREE\n' ;; esac | tokens_of_lines)
  r2=$(case b in b) printf 'ONLY ' ;;& z) printf 'Z\n' ;; esac | tokens_of_lines)
  r3=$(case q in a) printf 'A ' ;;& b) printf 'B ' ;; esac | tokens_of_lines)
  [ "$r1" = "ONE THREE" ] && [ "$r2" = "ONLY" ] && [ "$r3" = "" ]
}

check_mixed_amp_and_double_semi_amp() {
  local r1 r2 r3 r4
  r1=$(case b in b) printf 'HIT\n' ;;& z) printf 'Z\n' ;& y) printf 'Y\n' ;; esac | tokens_of_lines)
  r2=$(case b in b) printf 'ONE ' ;& z) printf 'TWO ' ;;& z*) printf 'THREE\n' ;; esac | tokens_of_lines)
  r3=$(case b in b) printf 'ONE ' ;& z) printf 'TWO ' ;;& b*) printf 'THREE\n' ;; esac | tokens_of_lines)
  r4=$(case b in z) printf 'Z ' ;& b*) printf 'BST ' ;& q) printf 'Q\n' ;; esac | tokens_of_lines)
  [ "$r1" = "HIT" ] && [ "$r2" = "ONE TWO" ] && [ "$r3" = "ONE TWO THREE" ] && [ "$r4" = "BST Q" ]
}

check_case_exit_status_last_executed_command() {
  local rc1 rc2 rc3 rc4 rc5 rc6 rc7 r_fb
  (case xyz in a) false ;; esac); rc1=$?
  (case a in a) false ;; esac); rc2=$?
  (case a in a) true ;; esac); rc3=$?
  (false; case a in a) ;; esac); rc4=$?
  (false; case q in a) true ;; esac); rc5=$?
  (case b in b) false ;;& b*) true ;; esac); rc6=$?
  (case b in b) true ;& z) false ;; esac); rc7=$?
  r_fb=$(case xyz in a) printf 'A' ;; esac || printf 'FALLBACK')
  [ "$rc1" -eq 0 ] && [ "$rc2" -eq 1 ] && [ "$rc3" -eq 0 ] && [ "$rc4" -eq 0 ] && [ "$rc5" -eq 0 ] && [ "$rc6" -eq 0 ] && [ "$rc7" -eq 1 ] && [ -z "$r_fb" ]
}

check_set_e_aborts_inside_case_body() {
  local o1 r1 o2 r2 o3 r3
  o1=$(bash -c 'set -e; case b in b) false ;;& b*) printf "OK\n" ;; esac; printf "AFTER\n"' 2>"$tmpd/e1"); r1=$?
  o2=$(bash -c 'set -e; case q in b) false ;; esac; printf "AFTER\n"' 2>"$tmpd/e2"); r2=$?
  o3=$(bash -c 'case b in b) false ;;& b*) printf "OK\n" ;; esac; printf "AFTER\n"' 2>"$tmpd/e3"); r3=$?
  [ "$r1" -eq 1 ] && [ -z "$o1" ] && [ ! -s "$tmpd/e1" ] &&
  [ "$r2" -eq 0 ] && [ "$o2" = "AFTER" ] && [ ! -s "$tmpd/e2" ] &&
  [ "$r3" -eq 0 ] && [ "$o3" = "$(printf 'OK\nAFTER')" ] && [ ! -s "$tmpd/e3" ]
}

check_glob_not_regex_and_literal_metachars() {
  local r1 r2 r3 r4 r5 r6
  r1=$(case 'a.c' in a.c) printf 'DOT' ;; *) printf 'NO' ;; esac)
  r2=$(case 'axc' in a.c) printf 'DOT' ;; *) printf 'NO' ;; esac)
  r3=$(case 'a+c' in a+c) printf 'PLUS' ;; *) printf 'NO' ;; esac)
  r4=$(case 'aaac' in a+c) printf 'PLUS' ;; *) printf 'NO' ;; esac)
  r5=$(case 'a(b)' in 'a(b)') printf 'P' ;; *) printf 'NO' ;; esac)
  if [[ 'axc' =~ a.c ]]; then r6=RE_MATCH; else r6=RE_NO; fi
  [ "$r1" = "DOT" ] && [ "$r2" = "NO" ] && [ "$r3" = "PLUS" ] && [ "$r4" = "NO" ] && [ "$r5" = "P" ] && [ "$r6" = "RE_MATCH" ]
}

check_quoted_vs_unquoted_variable_pattern() {
  local pat='a*' r1 r2 r3 r4 p2='png|jpg' p5 p6 p7
  r1=$(case abc in $pat) printf 'MATCH' ;; *) printf 'NO' ;; esac)
  r2=$(case abc in "$pat") printf 'MATCH' ;; *) printf 'NO' ;; esac)
  r3=$(case 'a*' in "$pat") printf 'MATCH' ;; *) printf 'NO' ;; esac)
  r4=$(case 'a*' in $pat) printf 'MATCH' ;; *) printf 'NO' ;; esac)
  p5=$(case jpg in $p2) printf 'IMG' ;; *) printf 'NO' ;; esac)
  p6=$(case 'png|jpg' in $p2) printf 'LIT' ;; *) printf 'NO' ;; esac)
  p7=$(case jpg in png|jpg) printf 'IMG' ;; *) printf 'NO' ;; esac)
  [ "$r1" = "MATCH" ] && [ "$r2" = "NO" ] && [ "$r3" = "MATCH" ] && [ "$r4" = "MATCH" ] &&
  [ "$p5" = "NO" ] && [ "$p6" = "LIT" ] && [ "$p7" = "IMG" ]
}

check_extglob_parse_time_and_syntax_rc2() {
  local code_off code_on_inline code_var o r1 r2 r3 r4
  code_off='shopt -u extglob; case abcd in a@(bc|x)d) printf "EXT\n" ;; esac'
  code_on_inline='shopt -s extglob; case abcd in a@(bc|x)d) printf "EXT\n" ;; esac'
  code_var='pat="a@(bc|x)d"; case abcd in $pat) printf "EXT\n" ;; *) printf "NO\n" ;; esac'

  o=$(bash -c 'case abcd in a@(bc|x)d) printf "EXT\n" ;; esac' 2>"$tmpd/eg_def.err"); r1=$?
  o2=$(bash -c "$code_off" 2>"$tmpd/eg_off.err"); r2=$?
  o3=$(bash -c "$code_on_inline" 2>"$tmpd/eg_inline.err"); r3=$?
  o4=$(bash -c "$code_var" 2>"$tmpd/eg_var.err"); r4=$?

  printf 'shopt -s extglob\ncase abcd in a@(bc|x)d) printf "FILE_EXT\\n" ;;\nesac\n' > "$tmpd/ext_file.sh"
  local of rf ef o5 r5 og rg
  of=$(bash "$tmpd/ext_file.sh" 2>"$tmpd/eg_file.err"); rf=$?
  o5=$(bash -O extglob -c 'case abcd in a@(bc|x)d) printf "OPT_EXT\n" ;; esac' 2>"$tmpd/eg_opt.err"); rg=$?

  [ "$r1" -eq 2 ] && [ -z "$o" ] && [ -s "$tmpd/eg_def.err" ] &&
  [ "$r2" -eq 2 ] && [ -z "$o2" ] && [ -s "$tmpd/eg_off.err" ] &&
  [ "$r3" -eq 2 ] && [ -z "$o3" ] && [ -s "$tmpd/eg_inline.err" ] &&
  [ "$r4" -eq 0 ] && [ "$o4" = "NO" ] && [ ! -s "$tmpd/eg_var.err" ] &&
  [ "$rf" -eq 0 ] && [ "$of" = "FILE_EXT" ] && [ ! -s "$tmpd/eg_file.err" ] &&
  [ "$rg" -eq 0 ] && [ "$o5" = "OPT_EXT" ] && [ ! -s "$tmpd/eg_opt.err" ]
}

check_git_bash_52_core_cases_match() {
  local c1 c2 c3 c4 c5
  c1='case b in b) printf "B " ;& c) printf "C " ;& d) printf "D\n" ;; esac'
  c2='case b in b) printf "ONE " ;;& z) printf "Z " ;;& b*) printf "THREE\n" ;; esac'
  c3='case b in b) printf "ONE " ;& z) printf "TWO " ;;& b*) printf "THREE\n" ;; esac'
  c4='pat="a*"; case abc in $pat) printf "U " ;; esac; case abc in "$pat") printf "Q " ;; esac; printf "END\n"'
  c5='case xyz in a) printf "A " ;; esac; printf "rc=%d\n" "$?"'
  local expected=('B C D' 'ONE THREE' 'ONE TWO THREE' 'U END' 'rc=0')
  local codes=("$c1" "$c2" "$c3" "$c4" "$c5")
  local i c o52 o53 r52 r53
  for i in 0 1 2 3 4; do
    c="${codes[$i]}"
    o52=$("$gitbash" -c "$c" 2>"$tmpd/g52_$i.err")
    r52=$?
    o53=$(bash -c "$c" 2>"$tmpd/g53_$i.err")
    r53=$?
    [ "$r52" -eq 0 ] && [ "$r53" -eq 0 ] || return 1
    [ ! -s "$tmpd/g52_$i.err" ] && [ ! -s "$tmpd/g53_$i.err" ] || return 1
    [ "$o52" = "${expected[$i]}" ] && [ "$o53" = "${expected[$i]}" ] || return 1
  done
  return 0
}

flags=()
names=(
  double_semicolon_stops_immediately
  amp_fallthrough_skips_pattern_test
  double_semi_amp_tests_later_patterns
  mixed_amp_and_double_semi_amp
  case_exit_status_last_executed_command
  set_e_aborts_inside_case_body
  glob_not_regex_and_literal_metachars
  quoted_vs_unquoted_variable_pattern
  extglob_parse_time_and_syntax_rc2
  git_bash_52_core_cases_match
)
ok_double_semicolon_stops_immediately=false
if check_double_semicolon_stops_immediately >"$tmpd/double_semicolon_stops_immediately.out" 2>"$tmpd/double_semicolon_stops_immediately.err" && [ ! -s "$tmpd/double_semicolon_stops_immediately.err" ]; then
  ok_double_semicolon_stops_immediately=true
fi
flags+=("$ok_double_semicolon_stops_immediately")
ok_amp_fallthrough_skips_pattern_test=false
if check_amp_fallthrough_skips_pattern_test >"$tmpd/amp_fallthrough_skips_pattern_test.out" 2>"$tmpd/amp_fallthrough_skips_pattern_test.err" && [ ! -s "$tmpd/amp_fallthrough_skips_pattern_test.err" ]; then
  ok_amp_fallthrough_skips_pattern_test=true
fi
flags+=("$ok_amp_fallthrough_skips_pattern_test")
ok_double_semi_amp_tests_later_patterns=false
if check_double_semi_amp_tests_later_patterns >"$tmpd/double_semi_amp_tests_later_patterns.out" 2>"$tmpd/double_semi_amp_tests_later_patterns.err" && [ ! -s "$tmpd/double_semi_amp_tests_later_patterns.err" ]; then
  ok_double_semi_amp_tests_later_patterns=true
fi
flags+=("$ok_double_semi_amp_tests_later_patterns")
ok_mixed_amp_and_double_semi_amp=false
if check_mixed_amp_and_double_semi_amp >"$tmpd/mixed_amp_and_double_semi_amp.out" 2>"$tmpd/mixed_amp_and_double_semi_amp.err" && [ ! -s "$tmpd/mixed_amp_and_double_semi_amp.err" ]; then
  ok_mixed_amp_and_double_semi_amp=true
fi
flags+=("$ok_mixed_amp_and_double_semi_amp")
ok_case_exit_status_last_executed_command=false
if check_case_exit_status_last_executed_command >"$tmpd/case_exit_status_last_executed_command.out" 2>"$tmpd/case_exit_status_last_executed_command.err" && [ ! -s "$tmpd/case_exit_status_last_executed_command.err" ]; then
  ok_case_exit_status_last_executed_command=true
fi
flags+=("$ok_case_exit_status_last_executed_command")
ok_set_e_aborts_inside_case_body=false
if check_set_e_aborts_inside_case_body >"$tmpd/set_e_aborts_inside_case_body.out" 2>"$tmpd/set_e_aborts_inside_case_body.err" && [ ! -s "$tmpd/set_e_aborts_inside_case_body.err" ]; then
  ok_set_e_aborts_inside_case_body=true
fi
flags+=("$ok_set_e_aborts_inside_case_body")
ok_glob_not_regex_and_literal_metachars=false
if check_glob_not_regex_and_literal_metachars >"$tmpd/glob_not_regex_and_literal_metachars.out" 2>"$tmpd/glob_not_regex_and_literal_metachars.err" && [ ! -s "$tmpd/glob_not_regex_and_literal_metachars.err" ]; then
  ok_glob_not_regex_and_literal_metachars=true
fi
flags+=("$ok_glob_not_regex_and_literal_metachars")
ok_quoted_vs_unquoted_variable_pattern=false
if check_quoted_vs_unquoted_variable_pattern >"$tmpd/quoted_vs_unquoted_variable_pattern.out" 2>"$tmpd/quoted_vs_unquoted_variable_pattern.err" && [ ! -s "$tmpd/quoted_vs_unquoted_variable_pattern.err" ]; then
  ok_quoted_vs_unquoted_variable_pattern=true
fi
flags+=("$ok_quoted_vs_unquoted_variable_pattern")
ok_extglob_parse_time_and_syntax_rc2=false
if check_extglob_parse_time_and_syntax_rc2 >"$tmpd/extglob_parse_time_and_syntax_rc2.out" 2>"$tmpd/extglob_parse_time_and_syntax_rc2.err" && [ ! -s "$tmpd/extglob_parse_time_and_syntax_rc2.err" ]; then
  ok_extglob_parse_time_and_syntax_rc2=true
fi
flags+=("$ok_extglob_parse_time_and_syntax_rc2")
ok_git_bash_52_core_cases_match=false
if check_git_bash_52_core_cases_match >"$tmpd/git_bash_52_core_cases_match.out" 2>"$tmpd/git_bash_52_core_cases_match.err" && [ ! -s "$tmpd/git_bash_52_core_cases_match.err" ]; then
  ok_git_bash_52_core_cases_match=true
fi
flags+=("$ok_git_bash_52_core_cases_match")
all_ok=true
for f in "${flags[@]}"; do
  [ "$f" = "true" ] || all_ok=false
done
if [ "$all_ok" != "true" ]; then
  exit 1
fi
printf "%s=true\n" "double_semicolon_stops_immediately"
printf "%s=true\n" "amp_fallthrough_skips_pattern_test"
printf "%s=true\n" "double_semi_amp_tests_later_patterns"
printf "%s=true\n" "mixed_amp_and_double_semi_amp"
printf "%s=true\n" "case_exit_status_last_executed_command"
printf "%s=true\n" "set_e_aborts_inside_case_body"
printf "%s=true\n" "glob_not_regex_and_literal_metachars"
printf "%s=true\n" "quoted_vs_unquoted_variable_pattern"
printf "%s=true\n" "extglob_parse_time_and_syntax_rc2"
printf "%s=true\n" "git_bash_52_core_cases_match"
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
double_semicolon_stops_immediately=true
amp_fallthrough_skips_pattern_test=true
double_semi_amp_tests_later_patterns=true
mixed_amp_and_double_semi_amp=true
case_exit_status_last_executed_command=true
set_e_aborts_inside_case_body=true
glob_not_regex_and_literal_metachars=true
quoted_vs_unquoted_variable_pattern=true
extglob_parse_time_and_syntax_rc2=true
git_bash_52_core_cases_match=true
```

![Bash case 分支穿透符、退出状态码与变量模式引号陷阱实测 终端实测输出截图](/images/bash-case-fallthrough-double-semicolon-ampersand-output.png)

基础输出前三行把三种终止符最纯粹的行为分开了。`double_semicolon_stops_immediately=true` 确认 `;;` 执行完当前分支就立即结束 case，输入 `b` 只得到 `B` 而不会带出 `c` 分支内容；同时验证了紧跟普通语句块时不会有多余字符粘连。`amp_fallthrough_skips_pattern_test=true` 验证了 `;&` 链式穿透：同一组 `b)`、`c)`、`d)` 分支下，输入 `b` 输出 `B C D`（一路穿到底），输入 `c` 则先由模式匹配进入 `c)` 输出 `C` 再穿到 `d)` 输出 `C D`（不会回头执行 `b)`），输入 `x` 不命中前几个模式而落到 `*)` 输出 `STAR`；最关键的是 `b)` 配 `z)`、`q)` 且输入 `b` 时输出 `B Z Q`，证明中间模式 `z` 和 `q` 根本没被拿来和 `b` 比对，它们的语句体照样执行了。`double_semi_amp_tests_later_patterns=true` 则对照出 `;;&` 的差别：同样输入 `b`，`b)` 输出 `ONE`、`;;&` 后模式 `z` 不匹配被跳过、最后模式 `b*` 匹配所以输出 `THREE`，最终 token 是 `ONE THREE`；若只有 `b)` 命中而后续 `z` 未命中，结果就只有 `ONLY`；首模式就不命中时 `;;&` 链整体输出为空字符串。

第 4 行 `mixed_amp_and_double_semi_amp=true` 是理解混用规则的核心矩阵，四个子结果放在一起看逻辑完全自洽。第一组 `b) HIT ;;& z) Z ;& y) Y ;;` 只得到 `HIT`：`;;&` 去测 `z` 模式没匹配上 `b`，`z)` 语句体没运行，所以 `z)` 尾巴上的 `;&` 形同虚设。第二组 `b) ONE ;& z) TWO ;;& z*) THREE ;;` 得到 `ONE TWO`：`;&` 强行落进 `z)` 执行了 `ONE` 和 `TWO`（注：这里子句打印的是 `ONE` 和 `TWO`，其中 `ONE` 来自 `b)`，`TWO` 来自 `z)`），随后按 `z)` 自己的 `;;&` 继续测试下一个模式 `z*`——它匹配的对象始终是原始输入词 `b`，`b` 不匹配 `z*`，所以 `THREE` 被跳过。第三组把末尾模式换成 `b*` 后得到 `ONE TWO THREE`，因为 `b` 确实匹配 `b*`。第四组 `z)` 在前、`b*)` 在后的用例得到 `BST Q`：开头 `z)` 本身未命中输入 `b`，因此 `z)` 后面的 `;&` 不会触发，控制流正常顺序前进到 `b*)` 因 `b` 匹配 `b*` 而执行，随后 `b*)` 尾巴上的 `;&` 又无条件把执行带进 `q)` 输出 `Q`。

第 5、6 两行讲清退出状态码与 `set -e` 的坑。`case_exit_status_last_executed_command=true` 一次性断言了 7 个返回码：无匹配返回 `0`（rc1=0）、命中后跑 `false` 返回 `1`、跑 `true` 返回 `0`、先前执行 `false` 但随后进入空语句体的匹配分支 `a) ;;` 返回 `0`、先前执行 `false` 但随后无分支匹配的 case 也返回 `0`、链式 `false ;;&` 后接命中 `true` 返回 `0`、而 `true ;&` 落到 `false` 返回 `1`。末尾还验证了 `r_fb` 为空——无匹配 `case` 后面接 `|| printf FALLBACK` 并不会触发兜底输出，证明无匹配返回 0 不是猜测。`set_e_aborts_inside_case_body=true` 在独立 `bash -c` 子进程里对比：开启 `set -e` 后执行 `b) false ;;& b*) ...`，子 shell 直接以退出码 **1** 终止且标准输出为空（`OK` 和 `AFTER` 都没来得及打印），stderr 文件也为空（`false` 内建命令本身不打印错误信息）；同样的子进程若不开启 `set -e` 则退出码为 0 并完整输出 `OK` 与 `AFTER`；而 `set -e` 下 case 无匹配因为返回 0，不会触发 `errexit`，后面的 `AFTER` 正常打印。

最后四行聚焦模式语义与 extglob 解析时机。`glob_not_regex_and_literal_metachars=true` 验证 `a.c` 在 case 里匹配 `'a.c'` 而不匹配 `'axc'`、`a+c` 匹配 `'a+c'` 而不匹配 `'aaac'`（点和加号在 glob 里都是普通字面字符），而同样字符串 `'axc'` 放进正则测试 `[[ 'axc' =~ a.c ]]` 却返回真（`RE_MATCH`）——从正则切到 case 最容易误写的就是把正则元字符习惯带过来。`quoted_vs_unquoted_variable_pattern=true` 把变量 pat='a*' 的四种组合一次说清：`$pat` 不加引号匹配 `abc` 返回 `MATCH`，加双引号 `"$pat"` 匹配 `abc` 返回 `NO`，加双引号去匹配字面字符串 `'a*'` 返回 `MATCH`，不加引号去匹配 `'a*'` 也返回 `MATCH`（因为通配模式 `a*` 同样能匹配包含星号字符的字符串 `a*`）。同时验证了 `|` 在变量模式里的特殊之处：p2='png|jpg' 时未加引号 `$p2` 匹配 `jpg` 得到 `NO`，匹配字面 `'png|jpg'` 得到 `LIT`，而字面语法 `png|jpg`（文中以分隔符形式书写）匹配 `jpg` 得 `IMG`——说明 `|` 只在语法解析阶段当模式分隔符，变量展开带进来的 `|` 只是普通字符。`extglob_parse_time_and_syntax_rc2=true` 证实未开启 extglob 时字面 `a@(bc|x)d` 模式在 `bash -c` 里退出码一律为 **2**、标准输出为空、错误输出非空（默认状态、`shopt -u extglob` 显式关闭、甚至同一 `-c` 字符串内先写 `shopt -s extglob;` 再写 `case` 这三种都返回 2）；而把 `shopt -s extglob` 单独放在脚本文件第一行再写 `case` 就正常退出 0 输出 `FILE_EXT`，用启动参数 `bash -O extglob -c` 也正常输出 `OPT_EXT`，另外把 `a@(bc|x)d` 放进变量再未加引号引用并不会触发语法错误而是按普通模式匹配返回 `NO`。`git_bash_52_core_cases_match=true` 最后把 5 组核心用例分别放到 `C:/Program Files/Git/bin/bash.exe`（Git Bash 5.2.26）与当前 runner 的 Bash 5.3.20 中执行，确认两边退出码都为 0、stderr 文件都为空、空格分隔的 token 字符串与预期字面量逐字节一致。

## 常见报错与排查对照

下表汇总了 Bash case 在穿透控制、退出码、`set -e`、变量模式与 extglob 语法上最常见的异常现象。注意 extglob 语法错误发生在解析阶段，必须在独立子进程中测试才不会拖垮整个主脚本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| case 未命中任何分支却不执行失败兜底命令 | Bash 的 case 在没有任何模式匹配时返回状态码 0 而非非零 | 不要靠 `case ... esac` 的非零状态兜底；在 case 内显式写 `*)` 分支并执行 `exit 1` 或 `return 2` |
| 期望只跳过不匹配的中间分支，结果执行了它的语句体 | 把 `;;&`（继续测试模式）误写成了 `;&`（无条件执行下一分支语句体） | 需要后续模式匹配才执行时改用 `;;&`；确认只有当前分支想强行串联下一固定步骤时才用 `;&` |
| 匹配分支里跑了 false，但整个 case 最后返回 0 | case 返回的是最后实际执行命令的退出码，后续穿透分支里的命令成功覆盖了状态 | 需要保留失败状态时把关键命令放在最后，或分支内显式捕获并保存 rc 后主动 `return` / `exit` |
| 开启 set -e 后进入 case 穿透分支前脚本直接退出 | case 不抑制 errexit，子句体内失败命令立即触发 `set -e` 终止，后续的 `;;&` 来不及执行 | 对允许失败的命令追加或运算忽略失败（命令或 true），或在 if 条件里运行 case，别指望穿透救援 |
| `case abc in "$pat")` 在 pat 为 `a*` 时不匹配 | 双引号把模式里的 `*` 转义成了字面星号，不再作为通配符展开 | 需要变量内容作为 glob 通配模式时写成未加双引号的 `$pat`（注意做词切分以外的模式语义） |
| 左括号处报 syntax error 且退出码为 2 | 未开启 `shopt -s extglob` 就在代码字面量里写了 `@(...)` 等扩展模式，在解析期失败 | 把 `shopt -s extglob` 单独放脚本前一行或用 `bash -O extglob`，测试放进 `bash -c` 捕获 stderr |
| `;` 和 `&` 之间多写空格写成 `; &` 报语法错误 rc=2 | `;&` 是一个整体终止符 token，拆开后分号加后台运算符在语法上不合法 | 终止符紧贴连写为 `;&` 或 `;;&`，中间不要插入空格 |

## nocasematch、解析期特性与跨版本穿透边界进阶

进阶脚本在独立子 shell 与跨版本子进程中进一步验证：nocasematch 对字面模式与变量模式的影响及子 shell 隔离性、case 在当前 shell 内修改外部变量的特性、更深层的空分支体与穿透退出码组合、通过 `bash -O extglob` 开启后的各类扩展模式组、dotglob 对 case 模式是否生效，以及 Git Bash 5.2.26 在语法错误与 extglob 上的表现是否与 5.3 完全一致。

```bash
tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT
gitbash='C:/Program Files/Git/bin/bash.exe'

tokens_of_lines() {
  tr '\n' ' ' | sed 's/ *$//'
}

check_nocasematch_subshell_isolation() {
  local o1 o2 o3 o4
  o1=$(case ABC in abc) printf 'YES' ;; *) printf 'NO' ;; esac)
  o2=$(
    shopt -u nocasematch
    case ABC in abc) printf 'YES' ;; *) printf 'NO' ;; esac
    printf '|'
    shopt -s nocasematch
    case ABC in abc) printf 'YES' ;; *) printf 'NO' ;; esac
    printf '|'
    pat='abc'
    case ABC in $pat) printf 'VAR_YES' ;; *) printf 'NO' ;; esac
  )
  o3=$(shopt -s nocasematch; case ABC in abc) printf 'SUB_YES' ;; *) printf 'NO' ;; esac)
  o4=$(case ABC in abc) printf 'YES' ;; *) printf 'NO' ;; esac)
  [ "$o1" = "NO" ] && [ "$o2" = "NO|YES|VAR_YES" ] && [ "$o3" = "SUB_YES" ] && [ "$o4" = "NO" ]
}

check_case_runs_in_current_shell_scope() {
  local v=0 after_fn
  case go in go) v=42 ;; esac
  f_args() {
    case $# in
      0) printf 'ZERO' ;;
      1) printf 'ONE' ;;
      *) printf 'MANY' ;;
    esac
  }
  after_fn=$(f_args; printf '|'; f_args a; printf '|'; f_args a b c)
  local side=0
  case $side in 0) side=99 ;; esac
  [ "$v" -eq 42 ] && [ "$after_fn" = "ZERO|ONE|MANY" ] && [ "$side" -eq 99 ]
}

check_git_bash52_more_patterns() {
  local d1='shopt -s nocasematch; case ABC in abc) printf "NOCASE " ;; esac; shopt -u nocasematch; case ABC in abc) printf "CASE " ;; esac; printf "END\n"'
  local d2='case ".hidden" in *.hidden) printf "DOT " ;; esac; case "a|b" in a\|b) printf "ESC " ;; esac; printf "END\n"'
  local d3='x="JpG"; case "${x,,}" in jpg|png) printf "LOW:%s\n" "${x,,}" ;; esac'
  local d4='case b in (b) printf "PAREN " ;; esac; case a in esac; printf "rc=%d\n" "$?"'
  local codes=("$d1" "$d2" "$d3" "$d4")
  local expected=('NOCASE END' 'DOT ESC END' 'LOW:jpg' 'PAREN rc=0')
  local i c o52 o53 r52 r53
  for i in 0 1 2 3; do
    c="${codes[$i]}"
    o52=$("$gitbash" -c "$c" 2>"$tmpd/a52_$i.err")
    r52=$?
    o53=$(bash -c "$c" 2>"$tmpd/a53_$i.err")
    r53=$?
    [ "$r52" -eq 0 ] && [ "$r53" -eq 0 ] || return 1
    [ ! -s "$tmpd/a52_$i.err" ] && [ ! -s "$tmpd/a53_$i.err" ] || return 1
    [ "$o52" = "${expected[$i]}" ] && [ "$o53" = "${expected[$i]}" ] || return 1
  done
  return 0
}

check_double_semi_amp_chain_exit_codes() {
  local rc1 rc2 rc3 rc4 rc5
  (case x in x) false ;;& z) true ;; esac); rc1=$?
  (case x in x) false ;& z) ;; esac); rc2=$?
  (case x in x) false ;;& z) ;; esac); rc3=$?
  (case x in x) false ;;& y) false ;;& x*) true ;; esac); rc4=$?
  (case x in x) printf 'A' ;& z) false ;; esac); rc5=$?
  [ "$rc1" -eq 1 ] && [ "$rc2" -eq 0 ] && [ "$rc3" -eq 1 ] && [ "$rc4" -eq 0 ] && [ "$rc5" -eq 1 ]
}

check_extglob_operators_via_startup_flag() {
  local code o52 o53
  code='
for s in abcd axd abd; do
  case "$s" in a@(bc|x)d) printf "M1 " ;; *) printf "N1 " ;; esac
done
printf "|"
for s in abc abbbc a; do
  case "$s" in ab*(b)c) printf "M2 " ;; *) printf "N2 " ;; esac
done
printf "|"
for s in abc abbc axc; do
  case "$s" in a+(b)c) printf "M3 " ;; *) printf "N3 " ;; esac
done
printf "\n"'
  local r53 r52
  o53=$(bash -O extglob -c "$code" 2>"$tmpd/x53.err" | tokens_of_lines)
  r53=$?
  o52=$("$gitbash" -O extglob -c "$code" 2>"$tmpd/x52.err" | tokens_of_lines)
  r52=$?
  local exp='M1 M1 N1 |M2 M2 N2 |M3 M3 N3'
  [ "$r53" -eq 0 ] && [ "$r52" -eq 0 ] && [ ! -s "$tmpd/x53.err" ] && [ ! -s "$tmpd/x52.err" ] &&
  [ "$o53" = "$exp" ] && [ "$o52" = "$exp" ]
}

check_case_glob_classes_and_dotglob_independence() {
  local r1 r2 r3 r4
  r1=$(case b in [abc]) printf 'CLS' ;; *) printf 'NO' ;; esac)
  r2=$(case d in [!abc]) printf 'NEG' ;; *) printf 'NO' ;; esac)
  r3=$( shopt -u dotglob; case '.bashrc' in *.bashrc) printf 'DOT_ON_' ;; *) printf 'NO_' ;; esac; shopt -q dotglob >/dev/null 2>&1; printf '%s' "$?" )
  r4=$( shopt -s dotglob; case '.bashrc' in *.bashrc) printf 'DOT_OFF_' ;; *) printf 'NO_' ;; esac; shopt -q dotglob >/dev/null 2>&1; printf '%s' "$?" )
  [ "$r1" = "CLS" ] && [ "$r2" = "NEG" ] && [ "$r3" = "DOT_ON_1" ] && [ "$r4" = "DOT_OFF_0" ]
}

check_terminator_syntax_and_command_sub_pattern() {
  local r1 r2 r3 r4
  r1=$(bash -c 'case a in a) printf "A\n"; & esac' 2>"$tmpd/sp.err"; printf 'rc=%d' "$?")
  r2=$(case 'ab' in $(printf 'a*')) printf 'CS' ;; *) printf 'NO' ;; esac)
  r3=$(case 'a(b)' in $'a(b)') printf 'P1' ;; *) printf 'NO' ;; esac)
  pat='a(b)'
  r4=$(case 'a(b)' in $pat) printf 'PV' ;; *) printf 'NO' ;; esac)
  [ "$r1" = "rc=2" ] && [ -s "$tmpd/sp.err" ] && [ "$r2" = "CS" ] && [ "$r3" = "P1" ] && [ "$r4" = "PV" ]
}

check_variable_expansion_and_optional_paren_patterns() {
  local r1 r2 r3
  pat='png'
  r1=$(case 'png' in $pat | jpg) printf 'MIX' ;; *) printf 'NO' ;; esac)
  r2=$(case 'a$b' in 'a$b') printf 'DOLLAR_LIT' ;; *) printf 'NO' ;; esac)
  r3=$(b='x'; case 'ax' in a$b) printf 'EXPAND' ;; *) printf 'NO' ;; esac)
  r5=$(b='x'; case 'a$b' in a$b) printf 'EXPAND' ;; *) printf 'NO' ;; esac)
  [ "$r1" = "MIX" ] && [ "$r2" = "DOLLAR_LIT" ] && [ "$r3" = "EXPAND" ] && [ "$r5" = "NO" ]
}

check_case_dispatcher_pipeline_in_for_loop() {
  local out='' tok
  for tok in start -v stop --verbose -x extra; do
    case "$tok" in
      start|stop) out="${out:+$out }CMD:$tok" ;;
      -v|--verbose) out="${out:+$out }VERB" ;;
      -*) out="${out:+$out }FLAG:$tok" ;;
      *) out="${out:+$out }ARG:$tok" ;;
    esac
  done
  local cnt_out
  cnt_out=$(
    set --
    case $# in 0) printf 'ZERO' ;; esac
    set -- one
    case $# in 1) printf '|ONE' ;; esac
    set -- one two three
    case $# in *) printf '|MANY:%d' "$#" ;; esac
  )
  [ "$out" = "CMD:start VERB CMD:stop VERB FLAG:-x ARG:extra" ] && [ "$cnt_out" = "ZERO|ONE|MANY:3" ]
}

check_git_bash52_syntax_rc2_and_extglob_match() {
  local off='shopt -u extglob; case abcd in a@(bc|x)d) printf "EXT\n" ;; esac'
  local o52 r52 o53 r53 on52 on53 sp52 rsp52
  o52=$("$gitbash" -c "$off" 2>"$tmpd/so52.err"); r52=$?
  o53=$(bash -c "$off" 2>"$tmpd/so53.err"); r53=$?
  local ron52 ron53
  on52=$("$gitbash" -O extglob -c 'case abcd in a@(bc|x)d) printf "G52_EXT\n" ;; esac' 2>"$tmpd/on52.err")
  ron52=$?
  on53=$(bash -O extglob -c 'case abcd in a@(bc|x)d) printf "G52_EXT\n" ;; esac' 2>"$tmpd/on53.err")
  ron53=$?
  sp52=$("$gitbash" -c 'case a in a) printf "A\n"; & esac' 2>"$tmpd/sp52.err"); rsp52=$?

  [ "$r52" -eq 2 ] && [ "$r53" -eq 2 ] && [ -z "$o52" ] && [ -z "$o53" ] && [ -s "$tmpd/so52.err" ] && [ -s "$tmpd/so53.err" ] &&
  [ "$ron52" -eq 0 ] && [ "$ron53" -eq 0 ] && [ "$on52" = "G52_EXT" ] && [ "$on53" = "G52_EXT" ] && [ ! -s "$tmpd/on52.err" ] && [ ! -s "$tmpd/on53.err" ] &&
  [ "$rsp52" -eq 2 ] && [ -z "$sp52" ] && [ -s "$tmpd/sp52.err" ]
}

flags=()
names=(
  nocasematch_subshell_isolation
  case_runs_in_current_shell_scope
  git_bash52_more_patterns
  double_semi_amp_chain_exit_codes
  extglob_operators_via_startup_flag
  case_glob_classes_and_dotglob_independence
  terminator_syntax_and_command_sub_pattern
  variable_expansion_and_optional_paren_patterns
  case_dispatcher_pipeline_in_for_loop
  git_bash52_syntax_rc2_and_extglob_match
)
ok_nocasematch_subshell_isolation=false
if check_nocasematch_subshell_isolation >"$tmpd/nocasematch_subshell_isolation.out" 2>"$tmpd/nocasematch_subshell_isolation.err" && [ ! -s "$tmpd/nocasematch_subshell_isolation.err" ]; then
  ok_nocasematch_subshell_isolation=true
fi
flags+=("$ok_nocasematch_subshell_isolation")
ok_case_runs_in_current_shell_scope=false
if check_case_runs_in_current_shell_scope >"$tmpd/case_runs_in_current_shell_scope.out" 2>"$tmpd/case_runs_in_current_shell_scope.err" && [ ! -s "$tmpd/case_runs_in_current_shell_scope.err" ]; then
  ok_case_runs_in_current_shell_scope=true
fi
flags+=("$ok_case_runs_in_current_shell_scope")
ok_git_bash52_more_patterns=false
if check_git_bash52_more_patterns >"$tmpd/git_bash52_more_patterns.out" 2>"$tmpd/git_bash52_more_patterns.err" && [ ! -s "$tmpd/git_bash52_more_patterns.err" ]; then
  ok_git_bash52_more_patterns=true
fi
flags+=("$ok_git_bash52_more_patterns")
ok_double_semi_amp_chain_exit_codes=false
if check_double_semi_amp_chain_exit_codes >"$tmpd/double_semi_amp_chain_exit_codes.out" 2>"$tmpd/double_semi_amp_chain_exit_codes.err" && [ ! -s "$tmpd/double_semi_amp_chain_exit_codes.err" ]; then
  ok_double_semi_amp_chain_exit_codes=true
fi
flags+=("$ok_double_semi_amp_chain_exit_codes")
ok_extglob_operators_via_startup_flag=false
if check_extglob_operators_via_startup_flag >"$tmpd/extglob_operators_via_startup_flag.out" 2>"$tmpd/extglob_operators_via_startup_flag.err" && [ ! -s "$tmpd/extglob_operators_via_startup_flag.err" ]; then
  ok_extglob_operators_via_startup_flag=true
fi
flags+=("$ok_extglob_operators_via_startup_flag")
ok_case_glob_classes_and_dotglob_independence=false
if check_case_glob_classes_and_dotglob_independence >"$tmpd/case_glob_classes_and_dotglob_independence.out" 2>"$tmpd/case_glob_classes_and_dotglob_independence.err" && [ ! -s "$tmpd/case_glob_classes_and_dotglob_independence.err" ]; then
  ok_case_glob_classes_and_dotglob_independence=true
fi
flags+=("$ok_case_glob_classes_and_dotglob_independence")
ok_terminator_syntax_and_command_sub_pattern=false
if check_terminator_syntax_and_command_sub_pattern >"$tmpd/terminator_syntax_and_command_sub_pattern.out" 2>"$tmpd/terminator_syntax_and_command_sub_pattern.err" && [ ! -s "$tmpd/terminator_syntax_and_command_sub_pattern.err" ]; then
  ok_terminator_syntax_and_command_sub_pattern=true
fi
flags+=("$ok_terminator_syntax_and_command_sub_pattern")
ok_variable_expansion_and_optional_paren_patterns=false
if check_variable_expansion_and_optional_paren_patterns >"$tmpd/variable_expansion_and_optional_paren_patterns.out" 2>"$tmpd/variable_expansion_and_optional_paren_patterns.err" && [ ! -s "$tmpd/variable_expansion_and_optional_paren_patterns.err" ]; then
  ok_variable_expansion_and_optional_paren_patterns=true
fi
flags+=("$ok_variable_expansion_and_optional_paren_patterns")
ok_case_dispatcher_pipeline_in_for_loop=false
if check_case_dispatcher_pipeline_in_for_loop >"$tmpd/case_dispatcher_pipeline_in_for_loop.out" 2>"$tmpd/case_dispatcher_pipeline_in_for_loop.err" && [ ! -s "$tmpd/case_dispatcher_pipeline_in_for_loop.err" ]; then
  ok_case_dispatcher_pipeline_in_for_loop=true
fi
flags+=("$ok_case_dispatcher_pipeline_in_for_loop")
ok_git_bash52_syntax_rc2_and_extglob_match=false
if check_git_bash52_syntax_rc2_and_extglob_match >"$tmpd/git_bash52_syntax_rc2_and_extglob_match.out" 2>"$tmpd/git_bash52_syntax_rc2_and_extglob_match.err" && [ ! -s "$tmpd/git_bash52_syntax_rc2_and_extglob_match.err" ]; then
  ok_git_bash52_syntax_rc2_and_extglob_match=true
fi
flags+=("$ok_git_bash52_syntax_rc2_and_extglob_match")
all_ok=true
for f in "${flags[@]}"; do
  [ "$f" = "true" ] || all_ok=false
done
if [ "$all_ok" != "true" ]; then
  exit 1
fi
printf "%s=true\n" "nocasematch_subshell_isolation"
printf "%s=true\n" "case_runs_in_current_shell_scope"
printf "%s=true\n" "git_bash52_more_patterns"
printf "%s=true\n" "double_semi_amp_chain_exit_codes"
printf "%s=true\n" "extglob_operators_via_startup_flag"
printf "%s=true\n" "case_glob_classes_and_dotglob_independence"
printf "%s=true\n" "terminator_syntax_and_command_sub_pattern"
printf "%s=true\n" "variable_expansion_and_optional_paren_patterns"
printf "%s=true\n" "case_dispatcher_pipeline_in_for_loop"
printf "%s=true\n" "git_bash52_syntax_rc2_and_extglob_match"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nocasematch_subshell_isolation=true
case_runs_in_current_shell_scope=true
git_bash52_more_patterns=true
double_semi_amp_chain_exit_codes=true
extglob_operators_via_startup_flag=true
case_glob_classes_and_dotglob_independence=true
terminator_syntax_and_command_sub_pattern=true
variable_expansion_and_optional_paren_patterns=true
case_dispatcher_pipeline_in_for_loop=true
git_bash52_syntax_rc2_and_extglob_match=true
```

进阶前两行验证了 shell 选项的作用范围与 case 的执行上下文。`nocasematch_subshell_isolation=true` 显示：默认 `nocasematch` 关闭时 `case ABC in abc)` 输出 `NO`；在同一个子命令序列里先 `shopt -u nocasematch` 得到 `NO`，再 `shopt -s nocasematch` 后得到 `YES`，并且在开启状态下未加引号的变量模式 `$pat`（值 `abc`）匹配大写输入 `ABC` 也得到 `VAR_YES`——说明 `nocasematch` 不仅作用于字面模式，也作用于模式匹配阶段的变量展开值；序列末尾变成 `NO|YES|VAR_YES` 三个 token。把它放进 `( shopt -s nocasematch; case ... )` 子 shell 里执行得到 `SUB_YES`，子 shell 结束后外层再测 `case ABC in abc)` 又恢复 `NO`，证明 `shopt` 修改被安全隔离在子 shell 内没有污染外层脚本选项。`case_runs_in_current_shell_scope=true` 证明 `case` 本身在当前 shell 内直接执行、**不开子 shell**：在分支里给外部变量 `v` 赋值 `42` 后，case 结束 `v` 依然是 `42`（这点和管道右侧的 `while` 循环在子 shell 里改不动外部变量形成鲜明对比）；同时 `case $#` 对函数实参个数 0、1、多个分别给出 `ZERO`、`ONE`、`MANY`，且函数内局部 `case` 不影响外部变量。

第 3、4 两行继续深挖跨版本一致性与退出码细节。`git_bash52_more_patterns=true` 把 4 组进阶片段放到 Git Bash 5.2.26 与 Bash 5.3.20 中分别执行，输出 token 完全一致且 stderr 全为空：开启 `nocasematch` 匹配 `NOCASE` 后关闭再测 `ABC` 不匹配输出结束标记得到 `NOCASE END`；隐藏文件名 `.hidden` 被 `*.hidden` 匹配以及转义竖线 `a\|b` 匹配字面 `'a|b'` 得到 `DOT ESC END`；参数小写展开 `${x,,}` 把 `'JpG'` 转成小写后命中 `jpg` 输出 `LOW:jpg`；可选左括号写法 `case b in (b)` 与空分支列表 `case a in esac` 组合输出 `PAREN rc=0`。`double_semi_amp_chain_exit_codes=true` 用五个精准用例把“返回最后执行命令状态码”推到了极致，特别是第 1 与第 3 的对比：`case x in x) false ;;& z) true ;; esac` 返回 **1**（因为 `z` 不匹配，`true` 根本没执行，最后跑过的命令还是 `false`），而 `case x in x) false ;& z) ;; esac` 返回 **0**（`;&` 无条件执行 `z)` 分支，哪怕 `z)` 语句体为空也会把当前状态归 0）；反过来 `case x in x) false ;;& z) ;; esac` 返回 **1**（`;;&` 测了 `z` 不匹配就跳过了 `z)` 空分支体，状态保留在 `false` 的 1）。第 4 个断言 `false ;;& false ;& true` 链返回 0 则再次确认只要后续确实有分支被执行并最终跑到 `true`，早期失败命令的状态就会被覆盖。

第 5 到第 8 行覆盖模式匹配的扩展语法与词法细节。`extglob_operators_via_startup_flag=true` 使用启动选项 `bash -O extglob -c`（和 Git Bash `-O extglob`）开启扩展模式后一次性测三类扩展组：精确一次匹配的 `@(...)` 用模式 `a` 加 `@(bc 或 x)` 加 `d` 测 `'abcd'`、`'axd'`、`'abd'` 得到 `M1 M1 N1`（前两个匹配，第三个不匹配）；零次或多次匹配的 `*(...)` 得到 `M2 M2 N2`（`'abc'` 与 `'abbbc'` 匹配，`'a'` 不匹配）；一次或多次匹配的 `+(...)` 得到 `M3 M3 N3`（`'abc'`、`'abbc'` 匹配，`'axc'` 不匹配）。所有测试片段都放在 `bash -O extglob` 子进程里解析运行，主脚本本身不含裸 `@(` 字面模式，因此绝不会触发主脚本解析失败。`case_glob_classes_and_dotglob_independence=true` 验证了方括号字符组 `[abc]` 匹配 `'b'` 得 `CLS`、否定字符组 `[!abc]` 匹配 `'d'` 得 `NEG`；更有意义的是 `dotglob` 独立性测试：`case '.bashrc' in *.bashrc)` 在 `shopt -u dotglob`（关闭 dotglob，`shopt -q` 返回 1）时输出 `DOT_ON_1`，在 `shopt -s dotglob`（开启 dotglob，`shopt -q` 返回 0）时输出 `DOT_OFF_0`——**`dotglob` 对 case 的模式匹配完全不起作用**，case 里的 `*` 和 `?` 不受文件名展开中“不能匹配前导点文件”规则的限制，始终能匹配以点开头的字符串。

`terminator_syntax_and_command_sub_pattern=true` 验证了三类边界语法：把终止符拆开写成 `; &` 放进 `bash -c` 子进程运行得到退出码 rc=2、错误文件非空（证明 `;&` 不可拆开写空格）；模式位置直接写命令替换 `$(printf 'a*')` 时，替换结果会像未加引号变量一样作为 glob 模式参与匹配，输入 `'ab'` 匹配成功输出 `CS`；ANSI-C 引用 `$'a(b)'` 和变量 `pat` 形式都能让带圆括号的字面字符串正确匹配输出 `P1` 与 `PV`（避免裸写圆括号破坏语法结构）。`variable_expansion_and_optional_paren_patterns=true` 再确认两点：变量与字面候选混写在模式列表里（`$pat` 后跟字面候选分支）可以正常命中输出 `MIX`；模式里写 `a$b` 且 b='x' 时匹配的是展开后的 `'ax'` 输出 `EXPAND` 而不是字面 `'a$b'`（对字面 `'a$b'` 返回 `NO`），而单引号包裹的 `'a$b'` 则按纯字面精确匹配返回 `DOLLAR_LIT`。

最后两行做了实用组合与跨版本语法兜底。`case_dispatcher_pipeline_in_for_loop=true` 模拟一个真实的命令分发循环：对 `start`、`-v`、`stop`、`--verbose`、`-x`、`extra` 六个输入 token 分别用多模式分支和 `-*)` 通配分支归类，累加结果精确等于 `CMD:start VERB CMD:stop VERB FLAG:-x ARG:extra`（注意这里 `start` 和 `stop` 共享分支、`-v` 和 `--verbose` 共享分支而无需任何 `;&` 穿透——说明大多数需求用 `|` 模式列表就够了，不必滥用穿透）；同时演示了 `set --` 改变位置参数后 `case $#` 依次输出 `ZERO|ONE|MANY:3` 的惯用法。`git_bash52_syntax_rc2_and_extglob_match=true` 最后在 `C:/Program Files/Git/bin/bash.exe`（5.2.26）上复核：显式关闭 `extglob` 后解析 `@(...)` 字面模式返回 rc=2、stdout 为空、stderr 非空，与 Bash 5.3.20 完全一致；两边用 `-O extglob` 启动后执行同一模式都返回 0 并输出 `G52_EXT` 且 stderr 为空；把终止符拆成 `; &` 在 Git Bash 5.2.26 下同样报语法错 rc=2、stdout 为空、stderr 非空。

## 注意事项与适用边界

- `case` 无分支匹配时退出码是 0 而非 1，`case ... esac` 后的失败兜底不会执行；需要拒绝未知输入时请显式写 `*)` 分支并返回非零状态。
- `;&` 跳过下一分支的模式测试直接执行其语句体，`;;&` 才会继续测试后续模式；混用时看的是“当前所在分支”末尾的终止符，不要把链上行为想反。
- 变量模式只有未加双引号时 `*`、`?` 才当通配符，而变量值里的竖线或 `@(...)` 不会被当成模式分隔符或扩展组语法，只当普通字符参与匹配。
- 含 `@(...)` 的 extglob 测试不要写进主脚本顶层；放进 `bash -c` 子进程测 rc=2 语法错，或用脚本换行 `shopt` 与 `bash -O extglob` 测开启效果。

