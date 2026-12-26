---
title: Bash getopts 静默模式与 OPTIND 边界实测
slug: bash-getopts-silent-optind-optarg-cases
summary: 静默 getopts 区分冒号与问号错误，非静默清空 OPTARG，多轮解析须重置 OPTIND
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-26'
publishedAt: '2026-09-26'
tags:
- bash
- shell
- getopts
- posix
---

Bash 内置命令 getopts 是解析短选项的标准工具，但在 5.3.20（Cygwin 构建）与 Git Bash 5.2.26（MSYS 构建）实测对照中，它在静默与非静默报错时的 OPTARG 状态、聚簇中间位置的 OPTIND 数值、子类循环结束后的变量残留以及前导字符处理上，有不少与常见教程简化说法不一致的细节。

很多人第一次写选项解析时默认两件事：报错分支里 OPTARG 一定装着出错的选项字母，以及 getopts 出错时退出状态是非零。这两条在非静默模式下都不成立。当 optstring 不以冒号开头（非静默模式）时，无论是非法选项 `-z` 还是选项 `-b` 缺参数，getopts 自身的退出状态都返回 0，返回给 name 变量的字符统一是问号 `?`，而且会把 OPTARG 显式取消设置——哪怕进入循环前你特意把 OPTARG 预置成字符串 PREV，调用完它也会变成未定义（用 `[[ -v OPTARG ]]` 判定为假）。与此同时真正的错误说明被写到标准错误流（分别是 illegal option 加字母和 option requires an argument 加字母），OPTIND 照样向前推进。只有在 optstring 以冒号开头进入静默模式后，标准错误流才被完全压掉（实测捕获文件 0 字节），非法选项走 `?` 分支并把 OPTARG 设为非法字母，而缺参数走单独的冒号分支 `:` 并把 OPTARG 设为缺参选项字母。这也解释了为什么静默模式的 case 语句必须同时写 `a`、`b`、`:`、`?` 四个分支：漏掉冒号分支时，缺参数的选项不会进入正常选项分支执行——实测 `-z -a -b` 只写 a、b 分支时计数结果只有 `a` 命中，缺参的 b 整个动作被静默跳过而循环照常推进到结束。

OPTIND 与 OPTARG 的时间线同样有讲究。OPTIND 初值是 1，但它表示的是「当前或下一个待处理的参数词位置（1 起）」，不是「已经完整消费了多少个词」。解析聚簇 `-ab`（配合要求参数的 b 与后续词 foo）时，刚返回 `a` 的那一轮 OPTIND 仍然停在 1，因为光标还在第一个词内部；等 b 把下一个词 foo 吃掉后 OPTIND 直接跳到 3。因此循环体内做 `shift` 再手动把 OPTIND 改回 1 会在聚簇上死循环——shift 量算出来是 0 个词，光标又回到第一个词开头，有界模拟三次读到的全是 `a`。安全的做法永远是循环外一次性执行 `shift $((OPTIND - 1))`。另外无参数选项 `a` 每次命中都会取消 OPTARG 绑定，开启 `set -u` 后直接展开 `$OPTARG` 会让子 shell 以状态码 1 中止，应该用 `${OPTARG-}` 或先判 `[[ -v OPTARG ]]`；而循环正常结束时 getopts 会把 name 变量改写成 `?` 并取消 OPTARG，所以在 while 循环外面再读 `$opt` 得到的往往是问号而不是最后一个选项。

第三个维度是位置参数停止规则、内置调用错误码与子 shell 作用域。Bash 内置 getopts 从不做 GNU 外部命令 getopt 那种非选项参数重排：遇到普通非选项词立刻停住并保留当前 OPTIND（非选项之后的选项不会再被解析），单独一个减号也被当作普通操作数处理（OPTIND 原地不动停在 1）；只有独立位置的 `--` 才终止解析并把自己消费掉使 OPTIND 指向其后一个词（若 `--` 紧跟在需要参数的选项后面，它会被当成该选项的参数吃掉）。开启 `POSIXLY_CORRECT` 或给 optstring 加前导 `+` 都不会开启重排，而给 optstring 加前导 `-` 会直接触发状态码 2 的用法错误。内置参数本身传错时也有两套非零码：缺参或只传一个参数返回状态码 2 并打印 usage；变量名非法（空串或数字开头标识符）返回状态码 1——和「正常读完所有选项」的状态码一模一样，只能靠标准错误流是否含 not a valid identifier 或提前校验变量名区分。最后，函数里不加 `local OPTIND` 直接连续调用两次会泄漏全局游标让第二次解析为空；用命令替换捕获函数输出虽然返回了字符串，却因运行在子 shell 里顺带掩盖了全局 OPTIND 被改的事实；管道右侧大括号组同样跑在子 shell 里导致计数变量和 OPTIND 修改在管道结束后全部丢失。

## 操作与核心参数

下面这段 Bash 代码会在 Git Bash 5.2.26（主进程实测同环境）和 5.3 系列下直接运行，输出静默模式完整解析轨迹、循环结束后 OPTIND 与剩余位置参数、静默缺参与非静默非法选项的 OPTARG 是否存在及标准错误差异、选项参数以减号开头甚至被 `--` 占位的现象，以及函数内 local OPTIND 隔离重解析的效果。

```bash
set +u
export LC_ALL=C

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

OPTIND=1
set -- -ab foo -z -- -b
trace=""
while getopts ":ab:" o; do
    if [[ -v OPTARG ]]; then oa="$OPTARG"; else oa="none"; fi
    trace+="$o($oa)@$OPTIND "
done
shift $((OPTIND - 1))
echo "silent trace: $trace"
echo "after loop: OPTIND=$OPTIND leftover=$* opt_var=$o"

OPTIND=1
getopts ":ab:" o -b 2>"$tmp/e1"
err1=$(<"$tmp/e1")
if [[ -z "$err1" ]]; then clean=yes; else clean=no; fi
echo "silent missing: opt=[$o] OPTARG=$OPTARG stderr_empty=$clean"

OPTIND=1
OPTARG=PREV
getopts "ab:" o -z 2>"$tmp/e2"
err2=$(<"$tmp/e2")
if [[ -v OPTARG ]]; then oset=yes; else oset=no; fi
if [[ -n "$err2" ]]; then has_err=yes; else has_err=no; fi
echo "non-silent illegal: opt=$o optarg_set=$oset stderr_nonempty=$has_err"

OPTIND=1
getopts ":f:" o -f -x 2>"$tmp/e3"
echo "dash option arg: opt=$o OPTARG=$OPTARG OPTIND=$OPTIND"

OPTIND=1
getopts ":f:" o -f -- 2>"$tmp/e4"
echo "dashdash as option arg: opt=$o OPTARG=$OPTARG OPTIND=$OPTIND"

parse_two() {
    local OPTIND=1 o acc=""
    while getopts ":ab:" o "$@" 2>/dev/null; do acc+="$o"; done
    printf '%s' "$acc"
}
OPTIND=9
echo "function local OPTIND results: $(parse_two -a -b 1) $(parse_two -a -b 2) outer_OPTIND=$OPTIND"
```

| 双版本实测结果与边界 | 作用与语法规则 | 双版本实测结果与边界 |
|---|---|---|
| getopts optstring name [args...] | 解析 optstring 指定的短选项并把当前选项字符写入 name 变量 | 显式给了 args 就解析 args；省略时回退解析当前 shell 或函数的位置参数 |
| getopts 前导冒号静默模式与分支约定 | optstring 以冒号开头时抑制内置错误输出并细分错误分支 | 非法选项返回问号且 OPTARG 为字母，缺参数返回冒号且 OPTARG 为字母 |
| Bash getopts 非静默模式错误返回规则 | optstring 不以冒号开头时把详细原因打印到标准错误流 | 非法与缺参都返回问号字符且 getopts 状态为 0，同时把 OPTARG 取消设置 |
| 聚簇短选项参数写法与 OPTIND 游标位置 | 一个短横线单词里连续携带多个选项，带参选项可紧贴参数 | 聚簇内处理中间字符时 OPTIND 仍指当前词位置，消费整词后才前进 |
| OPTIND 手动重置方式与特殊取值边界规则 | 手动重置 OPTIND 游标以支持函数内局部解析或多轮复用 | 设为 0 或非数字按重置处理；设成超过参数个数的值会立即返回假并截断游标 |
| 双减号终止符、单减号操作数与非选项停止规则 | 用双减号终止选项解析，或测试非选项参数对解析顺序的影响 | 双减号被消费后 OPTIND 跳过它；单减号停在原地；普通非选项直接停止不重排 |
| optstring 前导加号与减号前缀特殊含义 | 测试 POSIX 风格加号前缀或试图开启排列的减号前缀效果 | 前导加号被忽略仍非静默；前导减号直接判非法用法返回状态码 2 且不推进游标 |
| getopts 内置调用的三种返回状态码含义 | 区分正常处理选项、读完选项与调用方式错误三种状态 | 逐选项处理返回 0，读完返回 1，参数个数错或前导减号 optstring 返回 2 |

## 命令行包装脚本二次解析漏参修复

运维常写 Bash 包装脚本用 getopts 提取 `-e` 环境、`-f` 配置与 `-v` 开关，再把剩余参数透传给子命令。新手常在循环体内做移位导致聚簇漏参，或者把解析封成函数连续调用两次却不重置 OPTIND，第二次因全局游标已在末尾而静默得到空结果；也有人非静默报错时在问号分支去读 OPTARG，因它已被清空而提示空白甚至触发严格模式退出。

稳妥写法是用前导冒号静默 optstring 如 `':vf:'` 并写全正常字母、冒号分支与问号分支（后两者里都能从 OPTARG 可靠拿到选项字母），函数首行声明局部 OPTIND 并设为 1 后从函数位置参数解析；循环外只做一次基于 OPTIND 的移位。传剩余参数给外部程序时用数组收集并加双引号，自己的选项放在非选项参数之前或用双减号分隔，这套组合在 5.3.20 与 5.2.26 下结果一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
set +u
export LC_ALL=C

td=".go_basic_$$"
mkdir "$td" 2>/dev/null || exit 1
trap 'rm -rf "$td" >/dev/null 2>&1' EXIT

git_bash="C:/Program Files/Git/bin/bash.exe"

parse_collect() {
    local ostr="$1"
    shift
    local OPTIND=1
    local o oa out=""
    while getopts "$ostr" o "$@" 2>/dev/null; do
        if [[ -v OPTARG ]]; then oa="$OPTARG"; else oa="<U>"; fi
        out+="[$o:$oa@$OPTIND]"
    done
    printf '%s|%s' "$out" "$OPTIND"
}

fn_cluster() {
    local OPTIND=1
    local got=""
    while [[ $OPTIND -lt 4 ]]; do
        getopts "ab:" o -ab foo -bbar 2>/dev/null || break
        got+="$o:$OPTIND,"
    done
    [[ "$got" == "a:1,b:3," ]]
}

fn_default_cluster() {
    [[ "$OPTIND" -eq 1 ]] || return 1
    local sig
    sig=$(parse_collect 'ab:' -ab foo -bbar -a)
    [[ "$sig" == '[a:<U>@1][b:foo@3][b:bar@4][a:<U>@5]|5' ]]
}

fn_attached_sep_dasharg_empty() {
    local OPTIND=1 o
    getopts ':b:' o -bfoo 2>/dev/null || return 1
    [[ "$o" == "b" && "$OPTARG" == "foo" && "$OPTIND" -eq 2 ]] || return 1
    OPTIND=1
    getopts ':b:' o -b foo 2>/dev/null || return 1
    [[ "$o" == "b" && "$OPTARG" == "foo" && "$OPTIND" -eq 3 ]] || return 1
    OPTIND=1
    getopts ':f:' o -f -x 2>/dev/null || return 1
    [[ "$o" == "f" && "$OPTARG" == "-x" && "$OPTIND" -eq 3 ]] || return 1
    OPTIND=1
    getopts ':f:' o -f "" 2>/dev/null || return 1
    [[ "$o" == "f" && -v OPTARG && ${#OPTARG} -eq 0 && "$OPTIND" -eq 3 ]] || return 1
    return 0
}

fn_ddash_dash_empty_optind() {
    local OPTIND=1 cnt o
    cnt=0
    while getopts ':ab:' o "$@" 2>/dev/null; do cnt=$((cnt+1)); done
    printf '%s:%s' "$cnt" "$OPTIND"
}

fn_dd_case1() {
    local r1 r2 r3 r4
    r1=$(fn_dd_case1_sub -- -a)
    r2=$(fn_dd_case1_sub -a -- -b)
    r3=$(fn_dd_case1_sub - -a)
    r4=$(fn_dd_case1_sub)
    [[ "$r1" == "0:2" && "$r2" == "1:3" && "$r3" == "0:1" && "$r4" == "0:1" ]] || return 1

    local OPTIND=1 o
    set -- -- -a
    while getopts ':ab:' o "$@" 2>/dev/null; do :; done
    [[ "$OPTIND" -eq 2 ]] || return 1
    local n=$((OPTIND - 1))
    if [[ $n -le $# ]]; then shift "$n"; fi
    [[ $# -eq 1 && "$1" == "-a" ]] || return 1
    return 0
}

fn_dd_case1_sub() {
    local OPTIND=1 cnt=0 o
    while getopts ':ab:' o "$@" 2>/dev/null; do cnt=$((cnt+1)); done
    printf '%s:%s' "$cnt" "$OPTIND"
}

fn_silent_illegal_missing() {
    local errf="$td/e_silent.txt"
    local OPTIND=1 o

    OPTARG=PREV
    getopts ':ab:' o -z 2>"$errf"; local rc=$?
    [[ $rc -eq 0 && "$o" == "?" && -v OPTARG && "$OPTARG" == "z" && "$OPTIND" -eq 2 && ! -s "$errf" ]] || return 1

    OPTIND=1; OPTARG=PREV
    getopts ':ab:' o -b 2>"$errf"; rc=$?
    [[ $rc -eq 0 && "$o" == ":" && -v OPTARG && "$OPTARG" == "b" && "$OPTIND" -eq 2 && ! -s "$errf" ]] || return 1

    local sig
    sig=$(parse_collect ':ab:' -z -a -b)
    [[ "$sig" == '[?:z@2][a:<U>@3][::b@4]|4' ]] || return 1

    OPTIND=1
    local hit=""
    while getopts ':ab:' o -z -a -b 2>/dev/null; do
        case "$o" in
            a) hit+="a" ;;
            b) hit+="b" ;;
        esac
    done
    [[ "$hit" == "a" ]] || return 1
    return 0
}

fn_nonsilent_errors_unset_optarg() {
    local errf="$td/e_non.txt"
    local OPTIND=1 o

    OPTARG=PREV
    getopts 'ab:' o -z 2>"$errf"; local rc=$?
    local err
    err=$(<"$errf")
    [[ $rc -eq 0 && "$o" == "?" && ! -v OPTARG && "$OPTIND" -eq 2 ]] || return 1
    [[ $err == *"illegal option -- z"* ]] || return 1

    OPTIND=1; OPTARG=PREV
    getopts 'ab:' o -b 2>"$errf"; rc=$?
    err=$(<"$errf")
    [[ $rc -eq 0 && "$o" == "?" && ! -v OPTARG && "$OPTIND" -eq 2 ]] || return 1
    [[ $err == *"option requires an argument -- b"* ]] || return 1

    OPTIND=1
    local hit=""
    while getopts 'ab:' o -z -a 2>/dev/null; do
        case "$o" in
            a) hit+="a" ;;
            b) hit+="b" ;;
        esac
    done
    [[ "$hit" == "a" ]] || return 1
    return 0
}

fn_nonoption_stops_no_perm() {
    local r1 r2
    r1=$(parse_collect ':ab:' foo -a bar -b x)
    [[ "$r1" == '|1' ]] || return 1

    (
        export POSIXLY_CORRECT=1
        OPTIND=1
        local o out=""
        while getopts ':ab:' o foo -a bar -b x 2>/dev/null; do out+="$o"; done
        [[ "$out" == "" && "$OPTIND" -eq 1 ]] || return 1
        OPTIND=1
        out=""
        while getopts '+ab:' o foo -a bar -b x 2>/dev/null; do out+="$o"; done
        [[ "$out" == "" && "$OPTIND" -eq 1 ]] || return 1
    ) || return 1

    local OPTIND=1 o
    set -- -a foo -b x
    local seen=""
    while getopts ':ab:' o "$@" 2>/dev/null; do seen+="$o"; done
    [[ "$seen" == "a" && "$OPTIND" -eq 2 ]] || return 1
    shift $((OPTIND - 1))
    [[ $# -eq 3 && "$*" == "foo -b x" ]] || return 1
    return 0
}

fn_optind_reset_rounds() {
    local OPTIND=1 o r1="" r2="" r3=""
    while getopts ':ab:' o -a -b x 2>/dev/null; do r1+="$o"; done
    local ind1=$OPTIND
    while getopts ':ab:' o -a -b y 2>/dev/null; do r2+="$o"; done
    local ind2=$OPTIND
    OPTIND=1
    while getopts ':ab:' o -a -b z 2>/dev/null; do r3+="$o"; done
    local ind3=$OPTIND
    [[ "$r1" == "ab" && "$ind1" -eq 4 && "$r2" == "" && "$ind2" -eq 4 && "$r3" == "ab" && "$ind3" -eq 4 ]] || return 1

    OPTIND=0
    getopts 'ab:' o -a -a 2>/dev/null || return 1
    [[ "$o" == "a" && "$OPTIND" -eq 2 ]] || return 1

    OPTIND=99
    o="KEEP"
    getopts 'ab:' o -a -b 2>/dev/null
    local rc99=$?
    [[ $rc99 -eq 1 && "$o" == "?" && "$OPTIND" -eq 3 ]] || return 1

    OPTIND=1
    getopts 'ab:' o -a -b x 2>/dev/null || return 1
    [[ "$o" == "a" && "$OPTIND" -eq 2 ]] || return 1
    OPTIND=1
    getopts 'ab:' o -a -b x 2>/dev/null || return 1
    [[ "$o" == "a" && "$OPTIND" -eq 2 ]] || return 1
    return 0
}

fn_gitbash_case1() {
    local code='body=""
OPTIND=1
while getopts "ab:" o "$@" 2>/dev/null; do
  if [[ -v OPTARG ]]; then oa=$OPTARG; else oa=U; fi
  body+="${o}:${oa}:${OPTIND},"
done
printf "%s|%s\n" "$body" "$OPTIND"
printf "VER=%s\n" "${BASH_VERSION%%(*}"
'
    local lout gout errf="$td/err_gb1.txt" lerrf="$td/err_l1.txt"
    lout=$( ( set -- -ab foo -bbar; eval "$code" ) 2>"$lerrf" )
    local lrc=$?
    gout=$("$git_bash" -c "$code" _ -ab foo -bbar 2>"$errf")
    local grc=$?
    local lbody=${lout%%$'\n'*} gbody=${gout%%$'\n'*} gver=${gout#*$'\n'}
    [[ $lrc -eq 0 && $grc -eq 0 && ! -s "$lerrf" && ! -s "$errf" ]] || return 1
    [[ "$lbody" == "$gbody" && "$lbody" == 'a:U:1,b:foo:3,b:bar:4,|4' ]] || return 1
    [[ "$gver" == VER=5.2.* ]] || return 1
    return 0
}

fn_gitbash_case2() {
    local code='body=""
OPTIND=1
while getopts ":ab:" o "$@" 2>/dev/null; do
  if [[ -v OPTARG ]]; then oa=$OPTARG; else oa=U; fi
  body+="${o}:${oa}@${OPTIND}|"
done
printf "%s%s\n" "$body" "$OPTIND"
printf "VER=%s\n" "${BASH_VERSION%%(*}"
'
    local lout gout errf="$td/err_gb2.txt" lerrf="$td/err_l2.txt"
    lout=$( ( set -- -z -a -b; eval "$code" ) 2>"$lerrf" )
    local lrc=$?
    gout=$("$git_bash" -c "$code" _ -z -a -b 2>"$errf")
    local grc=$?
    local lbody=${lout%%$'\n'*} gbody=${gout%%$'\n'*} gver=${gout#*$'\n'}
    [[ $lrc -eq 0 && $grc -eq 0 && ! -s "$lerrf" && ! -s "$errf" ]] || return 1
    [[ "$lbody" == "$gbody" && "$lbody" == '?:z@2|a:U@3|::b@4|4' ]] || return 1
    [[ "$gver" == VER=5.2.* ]] || return 1
    return 0
}

fn_gitbash_case3() {
    local code='parse_local() {
  local OPTIND=1 o
  local acc=""
  while getopts ":ab:" o "$@" 2>/dev/null; do acc+="$o"; done
  printf "%s:%s" "$acc" "$OPTIND"
}
parse_leak() {
  local o acc=""
  while getopts ":ab:" o "$@" 2>/dev/null; do acc+="$o"; done
  G_LAST="$acc"
}
OPTIND=1
a1=$(parse_local -a -b 1)
a2=$(parse_local -a -b 2)
g_after_local=$OPTIND
OPTIND=1
parse_leak -a -b 1
l1="$G_LAST:$OPTIND"
parse_leak -a -b 2
l2="$G_LAST:$OPTIND"
printf "%s,%s,%s|%s,%s\n" "$a1" "$a2" "$g_after_local" "$l1" "$l2"
printf "VER=%s\n" "${BASH_VERSION%%(*}"
'
    local lout gout errf="$td/err_gb3.txt" lerrf="$td/err_l3.txt"
    lout=$( ( eval "$code" ) 2>"$lerrf" )
    local lrc=$?
    gout=$("$git_bash" -c "$code" _ 2>"$errf")
    local grc=$?
    local lbody=${lout%%$'\n'*} gbody=${gout%%$'\n'*} gver=${gout#*$'\n'}
    [[ $lrc -eq 0 && $grc -eq 0 && ! -s "$lerrf" && ! -s "$errf" ]] || return 1
    [[ "$lbody" == "$gbody" && "$lbody" == 'ab:4,ab:4,1|ab:4,:4' ]] || return 1
    [[ "$gver" == VER=5.2.* ]] || return 1
    return 0
}

names=(
    default_cluster_optind_optarg
    attached_separate_dasharg_empty
    double_dash_dash_single_dash_optind
    silent_illegal_missing_colon
    nonsilent_errors_unset_optarg_stderr
    nonoption_stops_no_permutation
    optind_reset_and_out_of_range
    gitbash_52_cluster_consistency
    gitbash_52_silent_error_consistency
    gitbash_52_scope_consistency
)
fns=(
    fn_default_cluster
    fn_attached_sep_dasharg_empty
    fn_dd_case1
    fn_silent_illegal_missing
    fn_nonsilent_errors_unset_optarg
    fn_nonoption_stops_no_perm
    fn_optind_reset_rounds
    fn_gitbash_case1
    fn_gitbash_case2
    fn_gitbash_case3
)

pass_keys=()
failed_names=""
for i in "${!names[@]}"; do
    if ( "${fns[$i]}" ); then
        pass_keys+=("${names[$i]}")
    else
        failed_names+="${names[$i]},"
    fi
done

if (( ${#pass_keys[@]} != 10 )) || [[ -n "$failed_names" ]]; then
    printf 'failed: %s\n' "$failed_names" >&2
    exit 1
fi

printf '%s=true\n' "${pass_keys[@]}"
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_cluster_optind_optarg=true
attached_separate_dasharg_empty=true
double_dash_dash_single_dash_optind=true
silent_illegal_missing_colon=true
nonsilent_errors_unset_optarg_stderr=true
nonoption_stops_no_permutation=true
optind_reset_and_out_of_range=true
gitbash_52_cluster_consistency=true
gitbash_52_silent_error_consistency=true
gitbash_52_scope_consistency=true
```

![Bash getopts 静默模式与 OPTIND 边界实测 终端实测输出截图](/images/bash-getopts-silent-optind-optarg-cases-output.png)

第一段解析聚簇参数与 OPTIND 精确轨迹。`default_cluster_optind_optarg=true` 记录 `ab:` 解析 `-ab foo -bbar -a` 的完整轨迹：`a` 命中时 OPTARG 未绑定且 OPTIND 仍是 1，`b` 吃掉下一个词 foo 后 OPTIND 变为 3，`-bbar` 紧贴参数让 `b` 拿到 bar 后 OPTIND 到 4，最后的独立 `-a` 使 OPTIND 到 5，四步拼装串精确符合脚本断言。`attached_separate_dasharg_empty=true` 对照参数写法的差异：`-bfoo` 紧贴写法一轮消费一个词所以 OPTIND 从 1 到 2，`-b foo` 分开写法消费两个词所以 OPTIND 从 1 到 3；`f` 要求参数时传 `-f -x` 会把 `-x` 当作普通字符串参数收下（OPTARG 为 `-x`、OPTIND 到 3），而显式传空字符串参数 `-f ''` 时 OPTARG 处于已定义状态且长度精确为 0——这证明「显式传了空参数」与「根本没传参数」在 getopts 眼里是两种完全不同的状态。`double_dash_dash_single_dash_optind=true` 测了四种终止与边界输入：开头就是 `-- -a` 时循环零次且 OPTIND 为 2，把 `--` 消费掉了所以随后 shift 一个位置参数后剩下的是 `-a`；`-a -- -b` 跑一轮后停在 OPTIND 3；单独一个减号 `- -a` 被当普通非选项处理，循环零次 OPTIND 留在 1；通过函数传空位置参数时也是零次 OPTIND 为 1（同时避免了未加引号的空变量展开消失后意外回退解析脚本外层 `$@` 的坑）。

第二段对比静默与非静默两种报错模式的核心差异。`silent_illegal_missing_colon=true` 确认冒号开头的 `:ab:` 下所有报错输出都被吞掉：预置 OPTARG 为 PREV 后传 `-z`，getopts 返回状态码 0，`opt` 得到 `?`、OPTARG 被设为 `'z'`、OPTIND 到 2，错误文件为空文件；传缺参的 `-b` 时 `opt` 变成冒号 `:`、OPTARG 为 `'b'`、OPTIND 到 2、标准错误依然为空。完整循环跑 `-z -a -b` 三个词得到精确序列 `?:z`、`a`（OPTARG 未定义）、冒号配 `b`，结束 OPTIND 为 4；而故意只写 a、b 两个 case 分支不写 `:` 和 `?` 时，记录变量最终只有 `'a'`，缺参的 `b` 对应动作没有执行。`nonsilent_errors_unset_optarg_stderr=true` 则是本篇纠正常见误解的关键证据：在非静默 `ab:` 下先手动设置 OPTARG 为 PREV 再跑 `getopts` 解析 `-z` 或 `-b`，返回状态码同样是 0、`opt` 同样是 `?`、OPTIND 同样到 2，但 `[[ ! -v OPTARG ]]` 成立——OPTARG 被清成了未设置状态（即便之前赋值过也被取消），详细原因只能从捕获的标准错误文本里验证（分别包含 `illegal option -- z` 和 `option requires an argument -- b`）；非静默下若 case 不写 `?` 分支，遇到 `-z -a` 只会执行到 `a` 分支而完全不给用户任何提示（因为脚本测试里把 stderr 重定向掉了，用户重定向终端时虽然能看见 stderr 却拿不到结构化标志）。非静默报错分支里读 OPTARG 期望拿到选项字母是不成立的，这正是推荐静默加显式分支的根本原因。

第三段分析停止规则、OPTIND 重置与跨版本复核。`nonoption_stops_no_permutation=true` 把位置参数边界验得清清楚楚：`-a` 前出现普通词 foo 时默认模式、开启 `POSIXLY_CORRECT` 环境变量、optstring 加前导 `+` 三种组合下都一个选项都不解析、OPTIND 停在 1；`-a foo -b x` 只解析出 `a` 就停在 foo 前，OPTIND 为 2，循环外执行 `shift $((OPTIND - 1))` 后剩下的位置参数精确是三个词组成的 `foo -b x`（foo 后面的 `-b` 不会被补解析）。`optind_reset_and_out_of_range=true` 验证多轮解析与游标边界：连续两轮 while 不重置 OPTIND 时第一轮正常得到 `ab` 且 OPTIND 停在 4，第二轮在同样长度的参数上零次迭代保持空串，显式把 OPTIND 设回 1 后第三轮又正常得到 `ab`；把 OPTIND 设为 0 等价于从头重置（首轮拿到 `a` 后 OPTIND 为 2）；把 OPTIND 设为 99 超出参数个数后调用立即返回状态 1、name 变量被写成 `?` 且 OPTIND 被整理为参数个数加一的值 3；另外手动在单步调用之间把 OPTIND 设回 1 可以让同一段参数反复从头解析。末尾三项 `gitbash_52_cluster_consistency=true`、`gitbash_52_silent_error_consistency=true` 和 `gitbash_52_scope_consistency=true` 分别把聚簇游标序列、静默三态错误序列（`?:z` 加 `a` 加冒号缺参 b）、以及局部 OPTIND 函数与泄漏函数对比三段代码，通过真实子进程调用 `C:/Program Files/Git/bin/bash.exe` 跑在 5.2.26 上，每个子进程标准错误都捕获确认为空，断言子进程输出主体字符串与当前 5.3.20 shell 计算结果逐字节相等且等于固定期望值，同时核对子进程版本行确实来自 5.2 系列。

## 常见报错与排查对照

下表整理 Bash getopts 在解析循环、错误分支处理、OPTIND 管理、函数作用域和内置参数调用中最常见的坑与对应症状，按现象、根因和可直接套用的修复方式列出，适用于 Bash 5.2 与 5.3 两个版本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 非静默问号分支里读不到选项字母 | 非静默模式报非法或缺参时 getopts 会把 OPTARG 取消绑定置为未设置 | 改用前导冒号静默模式，在冒号分支和问号分支里读 OPTARG 拿选项字母 |
| 静默模式缺参时没有任何提示或处理 | 缺参走的是冒号分支而非问号分支，case 漏写冒号分支就会静默跳过 | 静默 optstring 的 case 必须同时写正常字母、冒号、问号与默认兜底分支 |
| set -u 下 OPTARG 未绑定报错 | 无参数选项命中时 OPTARG 处于未设置状态，开启严格模式后禁止裸展开 | 使用带默认值的展开写法如美元花括号 OPTARG 减号或先判 -v OPTARG 是否已设置 |
| 循环结束后读取选项变量得到问号字符 | getopts 返回状态 1 结束解析时会把 name 变量覆写成问号字符 | 只在循环体内使用选项变量，循环后判断位置参数用 OPTIND 和剩余参数列表 |
| 函数第二次调用选项解析结果为空 | 函数内未声明 local OPTIND 污染了全局游标导致第二轮从末尾之后开始 | 函数开头写 local OPTIND=1，并避免在循环体内做 shift 操作 |
| 前导减号 optstring 返回状态码 2 | bash 内置 getopts 不支持以减号开头的 GNU 排列式 optstring 写法 | 去掉前导减号改用合法字母或冒号开头，不要把外部 getopt 语法混进来 |
| 非法变量名报错返回状态码 1 难分辨 | getopts 对非法标识符返回 1 与正常读完选项的状态码数值相同 | 调用前用正则校验变量名合法性，或把 stderr 重定向到文件检查是否含标识符报错 |

## 函数作用域泄漏与用法错误码进阶

进阶脚本验证函数作用域与位置参数隐式读取、直接调用 OPTIND 泄漏与命令替换屏蔽的差异、循环内移位卡聚簇、optstring 前导加减号含义、内置参数错误码 2 与非法变量名码 1 的区别、空 optstring 与双减号终止、非数字 OPTIND、set -u 下 OPTARG 展开安全写法、管道子 shell 与进程替换作用域差异，并追加一组 Git Bash 5.2.26 边界序列一致性对照。

```bash
#!/usr/bin/env bash
set +u
export LC_ALL=C

td=".go_adv_$$"
mkdir "$td" 2>/dev/null || exit 1
trap 'rm -rf "$td" >/dev/null 2>&1' EXIT

git_bash="C:/Program Files/Git/bin/bash.exe"

fn_adv_repeat_scalar_vs_array() {
    local OPTIND=1 last='' o
    local arr=()
    while getopts 'f:' o -f one -f two -f three 2>/dev/null; do
        last="$OPTARG"
        arr+=("$OPTARG")
    done
    local ind_after=$OPTIND
    local cnt_unreset=0
    while getopts 'a' o -a -a -a 2>/dev/null; do cnt_unreset=$((cnt_unreset+1)); done
    OPTIND=1
    local cnt_a=0
    while getopts 'a' o -a -a -a 2>/dev/null; do cnt_a=$((cnt_a+1)); done
    [[ "$last" == "three" && ${#arr[@]} -eq 3 && "${arr[*]}" == "one two three" && "$ind_after" -eq 7 && "$cnt_unreset" -eq 0 && "$cnt_a" -eq 3 ]] || return 1
    return 0
}

fn_adv_func_implicit_args_local() {
    fn_args() {
        local OPTIND=1 o oa
        getopts ':b:' o 2>/dev/null || return 1
        if [[ -v OPTARG ]]; then oa="$OPTARG"; else oa="U"; fi
        printf '%s:%s:%s' "$o" "$oa" "$OPTIND"
    }
    OPTIND=7
    local r1 r2 r3 g1 g2
    r1=$(fn_args -b hello)
    g1=$OPTIND
    r2=$(fn_args -b)
    g2=$OPTIND
    r3=$(fn_args)
    [[ "$r1" == "b:hello:3" && "$r2" == "::b:2" && "$g1" -eq 7 && "$g2" -eq 7 && "$OPTIND" -eq 7 ]] || return 1
    return 0
}

parse_leak_adv() {
    local o acc=""
    while getopts 'ab:' o "$@" 2>/dev/null; do acc+="$o"; done
    G_OUT="$acc"
}

fn_adv_func_leak_direct_vs_sub() {
    G_OUT="SENT"
    OPTIND=1
    parse_leak_adv -a -b 1
    local out1="$G_OUT" ind1=$OPTIND
    parse_leak_adv -a -b 2
    local out2="$G_OUT" ind2=$OPTIND

    OPTIND=1
    G_OUT="SENT"
    local sub_out
    sub_out=$(parse_leak_adv -a -b 1)
    local after_sub_ind=$OPTIND after_sub_g="$G_OUT"
    [[ "$out1" == "ab" && "$ind1" -eq 4 && "$out2" == "" && "$ind2" -eq 4 ]] || return 1
    [[ "$sub_out" == "" && "$after_sub_ind" -eq 1 && "$after_sub_g" == "SENT" ]] || return 1
    return 0
}

fn_adv_shift_in_loop_vs_outside() {
    local OPTIND=1 o
    set -- -ab foo
    local s_out="" n
    for _ in 1 2 3; do
        getopts 'ab:' o 2>/dev/null || break
        s_out+="$o"
        n=$((OPTIND - 1))
        if (( n > 0 && n <= $# )); then shift "$n"; fi
        OPTIND=1
    done
    [[ "$s_out" == "aaa" ]] || return 1

    OPTIND=1
    set -- -ab foo -a rest
    local seen=""
    while getopts 'ab' o "$@" 2>/dev/null; do seen+="$o"; done
    local before_shift_ind=$OPTIND
    n=$((OPTIND - 1))
    if (( n > 0 && n <= $# )); then shift "$n"; fi
    [[ "$seen" == "ab" && "$before_shift_ind" -eq 2 && "$*" == "foo -a rest" ]] || return 1

    OPTIND=1
    set -- -a -b val rest
    local seen2=""
    while getopts ':ab:' o "$@" 2>/dev/null; do seen2+="$o"; done
    n=$((OPTIND - 1))
    if (( n > 0 && n <= $# )); then shift "$n"; fi
    [[ "$seen2" == "ab" && "$*" == "rest" ]] || return 1
    return 0
}

fn_adv_optstring_leading_chars() {
    local errf="$td/e_lead.txt"
    local OPTIND=1 o
    OPTIND=1
    getopts '+ab:' o -a 2>"$errf"; local r1=$?
    [[ $r1 -eq 0 && "$o" == "a" && "$OPTIND" -eq 2 ]] || return 1

    OPTIND=1
    getopts '+ab:' o -z 2>"$errf"; local r2=$?
    local err
    err=$(<"$errf")
    [[ $r2 -eq 0 && "$o" == "?" && ! -v OPTARG && $err == *"illegal option -- z"* ]] || return 1

    OPTIND=1
    getopts ':+ab:' o -z 2>"$errf"; local r3=$?
    [[ $r3 -eq 0 && "$o" == "?" && -v OPTARG && "$OPTARG" == "z" && ! -s "$errf" ]] || return 1

    OPTIND=1; OPTARG=PREV
    getopts '-xyz:' o -a 2>"$errf"; local r4=$?
    err=$(<"$errf")
    [[ $r4 -eq 2 && "$OPTIND" -eq 1 && -v OPTARG && "$OPTARG" == "PREV" && $err == *"usage: getopts"* ]] || return 1
    return 0
}

fn_adv_builtin_usage_and_var_errs() {
    local errf="$td/e_use.txt"
    getopts 2>"$errf"; local r0=$?
    local err0 err1 err2 err3
    err0=$(<"$errf")
    getopts ab: 2>"$errf"; local r1=$?
    err1=$(<"$errf")
    getopts ab: '' -a 2>"$errf"; local r2=$?
    err2=$(<"$errf")
    getopts ab: '1x' -a 2>"$errf"; local r3=$?
    err3=$(<"$errf")
    [[ $r0 -eq 2 && $err0 == *"usage: getopts optstring name [arg ...]"* ]] || return 1
    [[ $r1 -eq 2 && $err1 == *"usage: getopts optstring name [arg ...]"* ]] || return 1
    [[ $r2 -eq 1 && $err2 == *"not a valid identifier"* ]] || return 1
    [[ $r3 -eq 1 && $err3 == *"not a valid identifier"* ]] || return 1
    return 0
}

fn_adv_empty_optstr_and_fallback() {
    local errf="$td/e_empty.txt"
    OPTIND=1
    getopts '' o -a 2>"$errf"; local r1=$?
    local err1
    err1=$(<"$errf")
    [[ $r1 -eq 0 && "$o" == "?" && ! -v OPTARG && $err1 == *"illegal option -- a"* ]] || return 1

    OPTIND=1
    getopts '' o -- 2>"$errf"; local r2=$?
    [[ $r2 -eq 1 && "$o" == "?" && ! -v OPTARG && "$OPTIND" -eq 2 && ! -s "$errf" ]] || return 1

    local r3
    r3=$( ( set -- -b val; OPTIND=1; getopts ':b:' o 2>/dev/null; printf '%s:%s:%s' "$o" "$OPTARG" "$OPTIND" ) )
    [[ "$r3" == "b:val:3" ]] || return 1
    return 0
}

fn_adv_nonnumeric_optind_and_setu() {
    local r1
    r1=$(
        set +u
        OPTIND=nonnum
        local o
        getopts 'ab:' o -a -a 2>/dev/null || return 1
        local a="$o:$OPTIND"
        getopts 'ab:' o -a -a 2>/dev/null || return 1
        local b="$o:$OPTIND"
        printf '%s,%s' "$a" "$b"
    )
    [[ "$r1" == "a:2,a:3" ]] || return 1

    ( set -u; getopts 'ab' o -a 2>/dev/null; printf '%s' "$OPTARG" ) >/dev/null 2>&1
    local rc_bare=$?
    ( set -u; getopts 'ab' o -a 2>/dev/null; printf '%s' "${OPTARG-}" ) >/dev/null 2>&1
    local rc_def=$?
    [[ $rc_bare -ne 0 && $rc_def -eq 0 ]] || return 1
    return 0
}

fn_adv_pipe_subshell_vs_procsub() {
    OPTIND=5
    CNT=10
    printf 'x\n' | { OPTIND=1; while getopts ':a' o -a 2>/dev/null; do CNT=$((CNT+1)); done; OPTIND=99; }
    [[ "$OPTIND" -eq 5 && "$CNT" -eq 10 ]] || return 1

    { OPTIND=1; while getopts ':a' o -a 2>/dev/null; do CNT=$((CNT+1)); done; } < <(printf 'x\n')
    [[ "$OPTIND" -eq 2 && "$CNT" -eq 11 ]] || return 1

    OPTIND=3
    ( OPTIND=1; getopts ':a' o -a 2>/dev/null )
    [[ "$OPTIND" -eq 3 ]] || return 1
    return 0
}

fn_adv_gitbash_edge_consistency() {
    local code='OPTIND=0
getopts ":f:" o -f -x 2>/dev/null
s1="$o:$OPTARG:$OPTIND"
OPTIND=1
getopts ":f:" o -f "" 2>/dev/null
s2="$o:${#OPTARG}:$OPTIND"
OPTIND=1
getopts ":f:" o -- -f z 2>/dev/null
rc_dd=$?
if [[ -v OPTARG ]]; then oa=$OPTARG; else oa=U; fi
printf "%s|%s|%s:%s:%s:%s\n" "$s1" "$s2" "$o" "$oa" "$OPTIND" "$rc_dd"
printf "VER=%s\n" "${BASH_VERSION%%(*}"
'
    local lout gout errf="$td/err_gb_adv.txt" lerrf="$td/err_l_adv.txt"
    lout=$( ( eval "$code" ) 2>"$lerrf" )
    local lrc=$?
    gout=$("$git_bash" -c "$code" _ 2>"$errf")
    local grc=$?
    local lbody=${lout%%$'\n'*} gbody=${gout%%$'\n'*} gver=${gout#*$'\n'}
    [[ $lrc -eq 0 && $grc -eq 0 && ! -s "$lerrf" && ! -s "$errf" ]] || return 1
    [[ "$lbody" == "$gbody" && "$lbody" == 'f:-x:3|f:0:3|?:U:2:1' ]] || return 1
    [[ "$gver" == VER=5.2.* ]] || return 1
    return 0
}

names=(
    adv_repeat_scalar_vs_array
    adv_func_implicit_args_local
    adv_func_optind_leak_direct_vs_sub
    adv_shift_in_loop_vs_outside
    adv_optstring_leading_chars
    adv_builtin_usage_and_var_errs
    adv_empty_optstr_and_fallback
    adv_nonnumeric_optind_and_setu
    adv_pipe_subshell_vs_procsub
    adv_gitbash_edge_consistency
)
fns=(
    fn_adv_repeat_scalar_vs_array
    fn_adv_func_implicit_args_local
    fn_adv_func_leak_direct_vs_sub
    fn_adv_shift_in_loop_vs_outside
    fn_adv_optstring_leading_chars
    fn_adv_builtin_usage_and_var_errs
    fn_adv_empty_optstr_and_fallback
    fn_adv_nonnumeric_optind_and_setu
    fn_adv_pipe_subshell_vs_procsub
    fn_adv_gitbash_edge_consistency
)

pass_keys=()
failed_names=""
for i in "${!names[@]}"; do
    if ( "${fns[$i]}" ); then
        pass_keys+=("${names[$i]}")
    else
        failed_names+="${names[$i]},"
    fi
done

if (( ${#pass_keys[@]} != 10 )) || [[ -n "$failed_names" ]]; then
    printf 'failed: %s\n' "$failed_names" >&2
    exit 1
fi

printf '%s=true\n' "${pass_keys[@]}"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_repeat_scalar_vs_array=true
adv_func_implicit_args_local=true
adv_func_optind_leak_direct_vs_sub=true
adv_shift_in_loop_vs_outside=true
adv_optstring_leading_chars=true
adv_builtin_usage_and_var_errs=true
adv_empty_optstr_and_fallback=true
adv_nonnumeric_optind_and_setu=true
adv_pipe_subshell_vs_procsub=true
adv_gitbash_edge_consistency=true
```

第一组聚焦重复选项与函数内位置参数。`adv_repeat_scalar_vs_array=true` 用 `-f one -f two -f three` 跑同一循环：普通标量变量每轮被新 OPTARG 覆盖最后只剩 `'three'`，改用数组追加写法能收集到完整三个值（数量为 3、展开为 `one two three`），六词参数全部消费完循环结束时 OPTIND 为 7；随后对比同一个游标不重置就接着跑 `-a -a -a` 计数结果为 0（游标还在 7），显式把 OPTIND 设回 1 后同样参数计数才是 3——脚本用自己的代码亲身验证了重置遗漏的后果。`adv_func_implicit_args_local=true` 验证函数内调用 getopts 不写额外参数列表时解析的是函数自己的位置参数：传 `-b hello` 得到选项 `b`、OPTARG 为 hello 且 OPTIND 为 3（消费了函数两个词位置参数）；传只有 `-b` 的缺参调用得到 `::b:2`（第一个冒号是冒号选项字符本身、第二个冒号是格式分隔符，拼出来即 OPTARG 为 b、游标为 2）；函数外层 OPTIND 预置为 7 后，两次调用与空参调用前后全局 OPTIND 始终保持 7，`local OPTIND=1` 隔离彻底。

第二组把直接调用与命令替换造成的现象差异拆开。`adv_func_optind_leak_direct_vs_sub` 先定义不带 `local OPTIND` 的函数把结果写到全局变量：在 `OPTIND` 赋 1 下第一次直接调用解析出 `ab` 并把全局 OPTIND 推到 4，紧接着第二次直接调用同样结构的参数时因为游标已在词表末尾之外，循环零次执行、结果为空字符串且 OPTIND 被整理在 4。接着把同样函数放进命令替换 `$()` 里运行，虽然子 shell 内部完整解析了一轮，但回到外层后全局 OPTIND 仍为 1、外层预置的结果变量也保持原封不动——这就是为什么很多开发者用 命令替换捕获函数结果 写单测时测不出 OPTIND 泄漏，一旦改成直接调用函数就翻车。`adv_shift_in_loop_vs_outside=true` 给出循环内移位的定量证据：在聚簇 `-ab` 上每次循环体里执行移位再把 OPTIND 设回 1，有界跑三轮得到的串是 `'aaa'`（死循环的宏观特征）；改成在循环外一次性移位，对 `'ab'` 两个纯开关选项解析 `-ab foo -a rest` 时，聚簇内 a 阶段游标为 1、b 完成后游标到 2，随后遇到非选项词 foo 停止循环，循环后移位再保留剩余参数 `'foo -a rest'`（含未解析的后续选项词），而带参数的 `':ab:'` 解析 `-a -b val rest` 循环后移位则精确只剩 `'rest'`。

第三组深入 optstring 前导字符与内置错误码矩阵。`adv_optstring_leading_chars=true` 确认前导 `+` 的行为：`+ab:` 解析 `-a` 正常返回 `a`（说明加号被忽略而不是当成普通选项或触发排列），传 `-z` 仍走非静默问号分支（OPTARG 未绑定、stderr 含 illegal option 文本）；而 `:+ab:` 同时有前导冒号和加号时静默生效（OPTARG 设为 `z` 且 stderr 文件为空）；`-xyz:` 前导减号则是硬错误——返回状态码 2、OPTIND 不动停在 1、预置的 OPTARG 为 PREV 原样保留完全不被触碰，标准错误里同时出现 invalid option 和 usage 行。`adv_builtin_usage_and_var_errs=true` 精确核对四类返回码与报错内容：完全不给参数调用 getopts 和只给一个 optstring 参数调用都返回状态码 2 并输出 `usage: getopts optstring name [arg ...]`；传空字符串变量名或 `1x` 这种数字开头非法变量名时返回状态码 1，stderr 都含 `not a valid identifier`——再次强调返回码 1 与正常结束解析同码，脚本或 CI 里必须结合 stderr 或提前校验变量名。

第四组看特殊输入、严格模式与并发子 shell 边界及跨版本总对照。`adv_empty_optstr_and_fallback=true` 测空 optstring：传空字符串作 optstring 再传 `-a` 时一切带减号的选项都变非法（状态 0、name 为问号、OPTARG 未设置、stderr 含 illegal option），但传 `--` 时依然按终止符正常消费（返回状态 1、name 变为问号、OPTIND 到 2、stderr 为空）；子 shell 里先 `set --` 设置位置参数再省略额外参数调 getopts 正常解析出对应选项和参数（回退机制明确）。`adv_nonnumeric_optind_and_setu` 验证把 OPTIND 设为非数字单词（关闭 `-u` 时算术求值把未定义变量名按 0 处理）同样起到重置作用，连续两次读都从头拿到 `a`（游标依次为 2 和 3）；而在开启 `set -u` 的子 shell 中，无参选项后裸展开 `$OPTARG` 以非零状态码 1 退出，改用 `${OPTARG-}` 默认展开则状态码为 0。`adv_pipe_subshell_vs_procsub=true` 做了一组干净对照：预置 OPTIND 为 5、计数器为 10，管道右侧大括号块内执行 getopts 循环并修改这两个变量后，管道结束在外层读它们仍是 5 和 10（修改全部随子 shell 消失）；改用进程替换 `< <(...)` 给大括号块喂输入时块体在当前 shell 执行，游标和计数器真实变成了 2 和 11——同时普通圆括号子 shell 修改 OPTIND 也不影响父 shell（预置 3 保持 3）。最后的 `adv_gitbash_edge_consistency=true` 把 OPTIND 设为 0 的重置效果、选项参数紧跟 `-x` 或 `--` 的吞参行为与 `--` 终止符共三种边界打包在一段代码里，同时放进当前 Bash 与 Git Bash 5.2.26 子进程运行，断言两边 stderr 全空、版本确认属于 5.2、输出正文完全一致且等于期望串 `f:-x:3`、`f:0:3` 与结束段组合。

## 注意事项与适用边界

- Bash 内置 getopts 在 5.3.20 与 Git Bash 5.2.26 已对照一致，不要与外部 GNU getopt 命令混用。
- 非静默 stderr 前缀随脚本路径与行号变化，断言只匹配核心短语，不要比对整条完整字符串。
- 开启 set -e 的严格脚本里直接手写 `getopts ...; rc=$?` 单步探测循环结束（返回码 1）会提前中止脚本，需要把调用放进 if 条件或 while 条件里，或者单独临时关闭 errexit 处理返回码。
- 通过 getopts 读取的选项参数可能带任意前导减号（包括单独减号和双减号）和空格，透传给子命令时务必用数组收集并保持双引号引用，避免后续未加引号展开导致单词拆分和通配符展开。

