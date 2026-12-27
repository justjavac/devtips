---
title: Bash ANSI-C 引号：NUL 截断与 locale 依赖
slug: bash-ansi-c-quoting-escape-bytes-locale-unicode
summary: 实测 Bash ANSI-C 引号转义、NUL 截断与 Unicode 转义随 locale 变化的规则。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-08'
publishedAt: '2026-08-08'
tags:
- bash
- shell
- quoting
- locale
- utf8
---

本篇专讲 Bash 词法解析阶段的 `$'...'`（ANSI-C 引号）展开机制：它的转义字节生成、位数与模 256 截断、NUL 字节截断、非特殊转义的反斜杠保留、词法引号保护，以及 `\u` 与 `\U` 对进程**启动时 locale** 的强依赖，文中规则全部在本机 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS）双端实测且逐字节一致，聚焦引号展开本身而不涉及 `echo` 的运行期转义开关。

先澄清一个最常见的混淆：`$'...'` 是 shell 读入源码分词阶段做的引号翻译，产出的结果是一个已经完成转义、且自带引号保护属性的词，跟 `echo -e` 的运行时开关完全是两套机制。普通的 `\n` 在 `$'\n'` 里直接变成单字节换行（hex 为 `0a`），`\e` 和 `\E` 都变成 ESC 字节 `1b`，`\'`、`\"`、`\\` 分别产出 `27`、`22`、`5c`，而 `\?` 连反斜杠都去掉得到 `3f`。它与 `printf` 格式串解释相近却不完全相同，凭印象迁移容易在生成协议字节时写错。

字节类转义有三条最容易被忽视的铁律。第一，八进制最多吃 3 位且按模 256 截断：`\1012` 前 3 位产 `A`、第 4 位 `2` 原样保留成 hex `4132`，而 `\777` 是十进制 511 模 256 得到 `ff`。第二，NUL（零字节）会把整个 Bash 字符串从该位置起截断——Bash 变量底层是 C 字符串， `$'a\x00b'` 只剩 `'a'`（hex `61`），`\000` 与 `\400` 长度都是 0。第三，只有小写 `x` 触发 hex 转义且最多两位：大写 `\X41` 保留成四字节 `5c583431`，`\x` 后没 hex 位时整段保留 `5c78` 而不是变成零字节。同时 `\q`、`\ `、`\-` 这类非特殊转义不删反斜杠，分别保留两字节 `5c71`、`5c20`、`5c2d`。

`\u` 和 `\U` 则是跨 CI 环境翻车率最高的部分：Bash 在启动那一刻决定 ANSI-C 多字节转换模式。在 `LC_ALL=C` 启动的 shell 里，码点不超过 255 的 `\u00e9` 直接展开成单字节 Latin-1 值 `e9`（不是 UTF-8 的 `c3a9`），而超过 255 的 `\u4f60` 不转中文也不报错，只把 hex 字母大写规范化后留下字面文本 `\u4F60`（hex `5c7534463630`）；在运行中的子 shell 里 `export LC_ALL=C.UTF-8` 不会改变当前 shell 的这个模式，只有用 `LC_ALL=C.UTF-8` 作环境前缀启动新子 bash 进程时，`\u` 才输出真正的 UTF-8 多字节编码。引号保护则保证展开结果不再二次展开。

## 操作与核心参数

下面的 `coreCode` 用纯 Bash 内建函数 `to_hex` 把变量逐字节转成两位十六进制再打印，因此 stdout 永远不会出现换行字节、ESC 序列、非 UTF-8 字节或中文原文，跨端比对完全干净。前四行打印常规转义、八进制模 256、NUL 截断和大写 X 保留原文的精确 hex。第五行在自建小子目录里创建两个占位文件后执行 `set -- $'a b*c'`，打印参数个数 `argc_ansic` 为 1 与参数 hex `6120622a63`，直接证明引号保护了空格与星号。

脚本末尾自建子脚本 `child_u.sh`，分别用 `LC_ALL=C` 和 `LC_ALL=C.UTF-8` 作环境前缀启动两个独立子 bash 进程并用 `"$BASH"` 调用，stderr 重定向到文件并断言为空。对比两行可见：C locale 下 é 是单字节 `e9` 而汉字留字面 hex，UTF-8 locale 下输出多字节 `e4bda0` 并把 `\uD800` 编成 `eda080`。临时子目录自动清理，多轮输出逐字节一致。

```bash
#!/usr/bin/env bash
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
work="./.core_ansic_$$"
mkdir -p "$work" || exit 1
trap 'rm -rf "$work"' EXIT
v_n=$'\n'; v_e=$'\e'; v_E=$'\E'; v_q=$'\?'
printf 'single_esc n=%s e=%s E=%s quest=%s\n' "$(to_hex "$v_n")" "$(to_hex "$v_e")" "$(to_hex "$v_E")" "$(to_hex "$v_q")"
o_mid=$'a\x00b'; o_777=$'\777'; o_1012=$'\1012'
printf 'octal_nul o777_hex=%s o1012_hex=%s nul_len=%s nul_hex=%s\n' "$(to_hex "$o_777")" "$(to_hex "$o_1012")" "${#o_mid}" "$(to_hex "$o_mid")"
x_up=$'\X41'; x_tail=$'\x1b2'; q_sp=$'\ '
printf 'hex_and_misc upperX=%s x1b2=%s backslash_space=%s\n' "$(to_hex "$x_up")" "$(to_hex "$x_tail")" "$(to_hex "$q_sp")"
: > "$work/a1.txt"; : > "$work/a2.txt"
set -- $'a b*c'
printf 'lexical_protection argc_ansic=%s arg_hex=%s\n' "$#" "$(to_hex "$1")"
cat > "$work/child_u.sh" <<'EOF_CHILD'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
u1=$'\u00ff'; u2=$'\u00e9'; u3=$'\u4f60'; u4=$'\U0001F600'; u5=$'\uD800'
printf 'u00ff=%s u00e9=%s u4f60=%s U1F600=%s D800=%s' \
  "$(to_hex "$u1")" "$(to_hex "$u2")" "$(to_hex "$u3")" "$(to_hex "$u4")" "$(to_hex "$u5")"
EOF_CHILD
printf 'c_locale '
LC_ALL=C "$BASH" "$work/child_u.sh" > "$work/out_c" 2> "$work/err_c" || exit 2
[[ ! -s "$work/err_c" ]] || exit 3
cat "$work/out_c"; printf '\n'
printf 'utf8_locale '
LC_ALL=C.UTF-8 "$BASH" "$work/child_u.sh" > "$work/out_u" 2> "$work/err_u" || exit 4
[[ ! -s "$work/err_u" ]] || exit 5
cat "$work/out_u"; printf '\n'
rm -rf "$work"
trap - EXIT
```

| 实测 hex 或行为边界 | 解析与转换规则 | 实测 hex 或行为边界 |
|---|---|---|
| \n \t \r \a \b \f \v 七个控制转义 | 常见 C 语言控制字符转义，各产出单字节 | hex 依次为 `0a`、`09`、`0d`、`07`、`08`、`0c`、`0b`，长度全为 1 |
| \e、\E 与引号反斜杠问号转义 | ESC 大小写等价；反斜杠与引号自转义；问号去掉反斜杠 | \e 与 \E 均为 `1b`；反斜杠为 `5c`、单引号为 `27`、双引号为 `22`、`\?` 为 `3f` |
| 八进制 `\nnn`（最多 3 位） | 1 至 3 位八进制数字，数值按模 256 截断为单字节 | \1 为 `01`、\101 为 `41`、`\1012` 为 `4132`、\777（511）为 `ff`、\7777 为 `ff37` |
| NUL 零字节来源 | 展开值含零字节时，整个 Bash 字符串从首个 NUL 处截断 | \000 与 \400 长度均为 0；`$'a\x00b'` 只剩 `'a'`（长度 1、hex `61`）；\c@ 长度也为 0 |
| 十六进制 `\xHH` 与大写 `\X` | 仅小写 `x` 识别，后跟 1 至 2 位 hex 数字；hex 数字字母可大小写 | \x4 为 `04`、\xFF 为 `ff`；`\x1b2` 为 `1b32`；\X41 不识别保留 4 字节 `5c583431` |
| 无有效 hex 数字的 `\x` | `x` 后第一位不是 hex 数字时保留反斜杠原文，不当作零字节 | \x 为 `5c78`（长度 2）；\xzz 为 `5c787a7a`（长度 4）；\x0g 先产 NUL 整串长度变 0 |
| 控制字符 `\cX` | 按控制字符映射转换，对常见字母和 ASCII 符号有效 | \cA 与 \ca 为 `01`、\c? 为 `7f`、\c[ 为 `1b`、\c\\ 为 `1c`、\c_ 为 `1f`、\c 空格产 NUL 长度 0 |
| 非特殊转义与双反斜杠 | 未定义转义保留反斜杠与后字符；双反斜杠先转义成单个反斜杠 | \q 为 `5c71`、\ 空格为 `5c20`、`\-` 为 `5c2d`；`\\n` 得到字面两字符（hex `5c6e`） |
| \u 与 \U 受启动 locale 支配 | \u 取 1–4 位 hex，\U 最多取 8 位 hex；C locale 下阈值 255 | C locale 下 \u00e9 为单字节 `e9`、\u4f60 为字面大写规范化 `\u4F60`；UTF-8 locale 下分别为 `c3a9` 和 `e4bda0` |
| 词法引号保护与双引号嵌套 | `$'...'` 本身是引号词：结果不分词、不通配、不做参数或命令展开 | `set -- $'a b*c'` 参数个数为 1；内部 `$var` 或 `$(...)` 全是字面；双引号里嵌 `$'...'` 是字面字符 |

## 跨容器协议分隔符生成与 Unicode 环境避坑

设想你要写一段在精简 Linux 容器、开发机和 Git for Windows 里都能稳定运行的 Bash 脚本：需要生成记录分隔符 `0x1c`、ESC `0x1b`、换行字节以及带非 ASCII 字符的协议标记。最容易踩的不是转义名字写错，而是低估了 NUL 和模 256 的破坏力——实测 `$'prefix\x00suffix'` 赋给变量后 `suffix` 会连同 NUL 一起消失；八进制 `\400` 和 `\777` 因模 256 分别得到零和 `0xff`，前者直接把字符串清成空串。拼装特殊字节时应先用内建 `to_hex` 核对长度与 hex，别把含控制字节的结果直接打到终端。

第二步是分词与通配安全。假设分隔符通过 `$'\t'` 构造，你希望精确控制参数词边界。实测 `$'...'` 结果词自带引号保护：目录里放着 `a1.txt`、`a2.txt` 时执行未加外层双引号的 `set -- $'a b*c'`，位置参数仍是 1 个 `'a b*c'`，空格不拆、星号也不展开成文件名；而同样内容放进普通变量 `plain` 再执行 `set -- $plain` 就会被 IFS 拆成两个词。即使 `IFS` 设为 TAB，`$'a\tb'` 仍保持单参数。写 `set --` 组装参数列表或数组字面量时，直接用 `$'...'` 书写每项就能保证词边界由你的引号决定而非内容决定。

第三步是跨环境守门 `\u` 与 `\U`：脚本可能运行在 `LANG=C` 容器或默认 `C.UTF-8` 环境。代码里写 `$'\u4f60'` 在 C locale 启动的 bash 里得到的不是汉字「你」，而是 6 个 ASCII 字符 `\u4F60`（hex 字母被自动大写化）；`$'\u00e9'` 在 C locale 下得到单字节 `0xE9`（Latin-1 原始字节），在 UTF-8 locale 下才是 `c3a9` 两字节，写进文件后解码结果截然不同。稳妥做法是直接用 UTF-8 源码写非 ASCII 字面量，或用 `LC_ALL=C.UTF-8` 前缀启动子 bash 生成。切记不要指望在运行途中 `export LC_ALL=C.UTF-8` 就让当前 shell 后续的 `$'...'` 自动切换成 UTF-8 模式。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
# Pure ASCII source; no set -e; explicit rc/stderr assertions.

to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
assert_hex() { [[ "$2" == "$3" ]] || fail "$1 expected $3 got $2"; }

work_rel=".bf_ansic_$$"
mkdir -p "$work_rel" || fail 'mkdir_work'
trap 'rm -rf "$work_rel"' EXIT

# 1. single char escapes
for spec in 'n:0a' 't:09' 'r:0d' 'a:07' 'b:08' 'f:0c' 'v:0b' 'e:1b' 'E:1b'; do
  tag=${spec%%:*}; want=${spec##*:}
  case "$tag" in
    n) v=$'\n' ;; t) v=$'\t' ;; r) v=$'\r' ;; a) v=$'\a' ;; b) v=$'\b' ;;
    f) v=$'\f' ;; v) v=$'\v' ;; e) v=$'\e' ;; E) v=$'\E' ;;
  esac
  [[ ${#v} -eq 1 ]] || fail "sc_len_$tag"
  assert_hex "sc_$tag" "$(to_hex "$v")" "$want"
done
vbs=$'\\'; vsq=$'\''; vdq=$'\"'; vqu=$'\?'
assert_hex bs "$(to_hex "$vbs")" '5c'
assert_hex sq "$(to_hex "$vsq")" '27'
assert_hex dq "$(to_hex "$vdq")" '22'
assert_hex qu "$(to_hex "$vqu")" '3f'
ve=$'\e'; vE=$'\E'
[[ "$ve" == "$vE" ]] || fail 'e_eq_E'
k1=1

# 2. octal & NUL truncation
o1=$'\1'; o12=$'\12'; o101=$'\101'; o1012=$'\1012'; o777=$'\777'; o400=$'\400'; o000=$'\000'; nulm=$'a\x00b'
assert_hex o1 "$(to_hex "$o1")" '01'
assert_hex o12 "$(to_hex "$o12")" '0a'
assert_hex o101 "$(to_hex "$o101")" '41'
assert_hex o1012 "$(to_hex "$o1012")" '4132'; [[ ${#o1012} -eq 2 ]] || fail 'o1012_len'
assert_hex o777 "$(to_hex "$o777")" 'ff'; [[ ${#o777} -eq 1 ]] || fail 'o777_len'
[[ ${#o400} -eq 0 && ${#o000} -eq 0 ]] || fail 'nul_len'
[[ "$nulm" == 'a' && ${#nulm} -eq 1 ]] || fail 'nul_mid_str'
assert_hex nulm "$(to_hex "$nulm")" '61'
k2=1

# 3. hex escapes
h41=$'\x41'; h4=$'\x4'; h1b2=$'\x1b2'; hempty=$'\x'; hxzz=$'\xzz'; hupper=$'\X41'
assert_hex h41 "$(to_hex "$h41")" '41'
assert_hex h4 "$(to_hex "$h4")" '04'
assert_hex h1b2 "$(to_hex "$h1b2")" '1b32'; [[ ${#h1b2} -eq 2 ]] || fail 'h1b2_len'
assert_hex hempty "$(to_hex "$hempty")" '5c78'; [[ ${#hempty} -eq 2 ]] || fail 'hempty_len'
assert_hex hxzz "$(to_hex "$hxzz")" '5c787a7a'; [[ ${#hxzz} -eq 4 ]] || fail 'hxzz_len'
assert_hex hupper "$(to_hex "$hupper")" '5c583431'; [[ ${#hupper} -eq 4 ]] || fail 'hupper_len'
k3=1

# 4. ctrl & non-special escapes
cA=$'\cA'; ca=$'\ca'; cq=$'\c?'; cbr=$'\c['; cat0=$'\c@'; cbs=$'\c\\'
assert_hex cA "$(to_hex "$cA")" '01'
assert_hex ca "$(to_hex "$ca")" '01'
assert_hex cq "$(to_hex "$cq")" '7f'
assert_hex cbr "$(to_hex "$cbr")" '1b'
assert_hex cbs "$(to_hex "$cbs")" '1c'
[[ ${#cat0} -eq 0 && -z "$(to_hex "$cat0")" ]] || fail 'cat_nul'
q=$'\q'; z=$'\z'; d=$'\d'; sp=$'\ '; hy=$'\-'
assert_hex q "$(to_hex "$q")" '5c71'
assert_hex z "$(to_hex "$z")" '5c7a'
assert_hex d "$(to_hex "$d")" '5c64'
assert_hex sp "$(to_hex "$sp")" '5c20'; [[ ${#sp} -eq 2 ]] || fail 'sp_len'
assert_hex hy "$(to_hex "$hy")" '5c2d'
k4=1

# 5. lexical quote protection vs unquoted parameter split/glob
: > "$work_rel/a1.txt"; : > "$work_rel/a2.txt"
lex_out=$( (
  cd "$work_rel" || exit 9
  set -- $'a b*c'
  [[ $# -eq 1 && "$1" == 'a b*c' ]] || exit 2
  plain='a b*c'
  set -- $plain
  [[ $# -eq 2 && "$1" == 'a' && "$2" == 'b*c' ]] || exit 3
  printf '%s' 'LEX_OK'
) 2>"$work_rel/e_lex" )
[[ "$lex_out" == 'LEX_OK' && ! -s "$work_rel/e_lex" ]] || fail 'lex_protection'
k5=1

# 6. no inner expansion & literal inside double quotes
inner_x='EXPANDED'
no_exp=$'$inner_x $(printf BAD) `printf BAD2` ~/path'
[[ "$no_exp" == '$inner_x $(printf BAD) `printf BAD2` ~/path' ]] || fail 'no_inner_exp'
dq_exp="$inner_x"
[[ "$dq_exp" == 'EXPANDED' ]] || fail 'dq_inner_exp'
in_dq="$'\n'"
[[ ${#in_dq} -eq 5 ]] || fail 'in_dq_len'
assert_hex in_dq "$(to_hex "$in_dq")" '24275c6e27'
k6=1

# 7. concatenation, empty word, backslash-newline literal
adj='pre'$'\n''post'
[[ ${#adj} -eq 8 ]] || fail 'adj_len'
assert_hex adj "$(to_hex "$adj")" '7072650a706f7374'
set -- $''
[[ $# -eq 1 && -z "$1" ]] || fail 'empty_ansic_word'
e_val=$''
[[ ${#e_val} -eq 0 && -z "$e_val" ]] || fail 'empty_assign'
lc_test=$'ab\
cd'
[[ ${#lc_test} -eq 6 ]] || fail 'lc_len'
assert_hex lc "$(to_hex "$lc_test")" '61625c0a6364'
k7=1

# 8. C locale \u / \U branch (explicit startup LC_ALL=C child)
cat > "$work_rel/child_c.sh" <<'CHILD_C'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
ck() { [[ "$(to_hex "$1")" == "$2" ]] || exit 5; }
a=$'\u00e9'; ck "$a" 'e9' && [[ ${#a} -eq 1 ]] || exit 11
b=$'\u00ff'; ck "$b" 'ff' && [[ ${#b} -eq 1 ]] || exit 12
c=$'\u4f60'; ck "$c" '5c7534463630' && [[ ${#c} -eq 6 ]] || exit 13
d=$'\u0100'; ck "$d" '5c7530313030' && [[ ${#d} -eq 6 ]] || exit 14
e=$'\U0001F600'; ck "$e" '5c553030303146363030' && [[ ${#e} -eq 10 ]] || exit 15
f=$'\uD800'; ck "$f" '5c7544383030' && [[ ${#f} -eq 6 ]] || exit 16
g=$'\u0ff'; ck "$g" 'ff' || exit 17
h=$'\u041'; ck "$h" '41' || exit 18
i=$'\U000000411'; ck "$i" '4131' && [[ ${#i} -eq 2 ]] || exit 19
printf '%s' 'C_MODE_OK'
CHILD_C
out_c=$(LC_ALL=C "$BASH" "$work_rel/child_c.sh" 2>"$work_rel/e_c")
rc_c=$?
[[ $rc_c -eq 0 && ! -s "$work_rel/e_c" && "$out_c" == 'C_MODE_OK' ]] || fail 'c_locale_child'
k8=1

# 9. export LC_ALL inside running subshell does NOT switch ANSI-C mode of that shell
cat > "$work_rel/child_sub.sh" <<'CHILD_SUB'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
res=$( (
  export LC_ALL=C.UTF-8
  y=$'\u4f60'
  y2=$'\u00e9'
  printf '%s|%s' "$(to_hex "$y")" "$(to_hex "$y2")"
) )
[[ "$res" == '5c7534463630|e9' ]] || exit 4
printf '%s' 'SUBSHELL_STILL_C'
CHILD_SUB
out_s=$(LC_ALL=C "$BASH" "$work_rel/child_sub.sh" 2>"$work_rel/e_s")
rc_s=$?
[[ $rc_s -eq 0 && ! -s "$work_rel/e_s" && "$out_s" == 'SUBSHELL_STILL_C' ]] || fail 'subshell_export_mode'
k9=1

# 10. child started with UTF-8 locale expands \u/\U to UTF-8 bytes across 3 locale names
cat > "$work_rel/child_u.sh" <<'CHILD_U'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
ck() { [[ "$(to_hex "$1")" == "$2" ]] || exit 7; }
ck $'\u00ff' 'c3bf' || exit 21
ck $'\u0100' 'c480' || exit 22
ck $'\u00e9' 'c3a9' || exit 23
ck $'\u4f60' 'e4bda0' || exit 24
ck $'\U0001F600' 'f09f9880' || exit 25
ck $'\uD800' 'eda080' || exit 26
ck $'\u0ff' 'c3bf' || exit 27
ck $'\u041' '41' || exit 28
printf '%s' 'UTF8_OK'
CHILD_U
k10=1
for loc in C.UTF-8 zh_CN.UTF-8 en_US.UTF-8; do
  LC_ALL="$loc" "$BASH" "$work_rel/child_u.sh" >"$work_rel/o_u" 2>"$work_rel/e_u" || fail "utf8_rc_$loc"
  [[ ! -s "$work_rel/e_u" ]] || fail "utf8_err_$loc"
  [[ "$(< "$work_rel/o_u")" == 'UTF8_OK' ]] || fail "utf8_out_$loc"
done

[[ -n "$k1$k2$k3$k4$k5$k6$k7$k8$k9$k10" ]] || fail 'flags'
printf '%s=true\n' \
  single_char_escapes_hex \
  octal_mod256_and_nul_trunc \
  hex_lowercase_x_max_two_digits \
  ctrl_map_and_non_special_keep_slash \
  lexical_quote_no_split_no_glob \
  no_inner_expansion_and_dq_literal \
  concat_empty_quoted_and_line_backslash \
  c_locale_unicode_byte_vs_literal \
  inplace_export_not_switch_mode \
  utf8_child_locales_utf8_bytes
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
single_char_escapes_hex=true
octal_mod256_and_nul_trunc=true
hex_lowercase_x_max_two_digits=true
ctrl_map_and_non_special_keep_slash=true
lexical_quote_no_split_no_glob=true
no_inner_expansion_and_dq_literal=true
concat_empty_quoted_and_line_backslash=true
c_locale_unicode_byte_vs_literal=true
inplace_export_not_switch_mode=true
utf8_child_locales_utf8_bytes=true
```

![Bash ANSI-C 引号：NUL 截断与 locale 依赖 终端实测输出截图](/images/bash-ansi-c-quoting-escape-bytes-locale-unicode-output.png)

前三项 `single_char_escapes_hex=true`、`octal_mod256_and_nul_trunc=true`、`hex_lowercase_x_max_two_digits=true` 给出常用转义与字节宽度边界。七项控制转义 hex 依次为 `0a` 到 `0b` 对应值，`\e` 与 `\E` 同为 `1b`，反斜杠与引号分别为 `5c`、`27`、`22`，`\?` 为 `3f`。八进制项确认 1 位和 2 位写法也合法（`\1` 为 `01`、`\12` 为 `0a`），最多消费 3 位所以 `\1012` 得到两字节 `4132`；`\777` 按模 256 得到单字节 `ff`；`\400` 和 `\000` 长度均为 0，而 `$'a\x00b'` 精确等于 `'a'`（长度 1、hex `61`），铁证 NUL 后的 `'b'` 一并被截掉。hex 项验证 1 位数字 `\x4` 得 `04`、最多两位使 `\x1b2` 得 `1b32`；`\x` 后无 hex 位时完整保留两字节 `5c78`，`\xzz` 保留四字节 `5c787a7a`，大写 `\X41` 完全不触发 hex 解析而保留 `5c583431` 四字节。

接下来三项 `ctrl_map_and_non_special_keep_slash=true`、`lexical_quote_no_split_no_glob=true`、`no_inner_expansion_and_dq_literal=true` 检验控制映射、反斜杠保留与引号保护。控制转义里 `\cA` 和 `\ca` 同为 `01`，`\c?` 特殊映射为 DEL 字节 `7f`，`\c[` 为 `1b`，`\c\\` 为 `1c`，而 `\c@` 映射到零字节导致整串长度归零。非特殊转义这组最能纠正「反斜杠总被吃掉」的直觉：`\q`、`\z`、`\d`、`\ `、`\-` 的结果分别是 `5c71`、`5c7a`、`5c64`、`5c20`、`5c2d`——反斜杠加空格是 `5c20` 两个字节，和普通引号外 `\ ` 转义成单个空格完全不同。词法保护项在建好占位文件的子目录里对照：`set -- $'a b*c'` 后 `$#` 为 1 且唯一参数 hex 精确是 `6120622a63`（不拆词不通配）；换成未加引号的 `$plain` 后 `$#` 变 2，stderr 为空。内部零展开项把变量引用、命令替换、反引号和 `~/path` 写进 `$'...'`，结果与纯字面字符串逐字符相等（没有任何命令被执行）；双引号里写 `"$'\n'"` 得长度 5、hex `24275c6e27`，证明双引号内不展开 `$'...'`。

`concat_empty_quoted_and_line_backslash=true` 集中核对相邻拼接、空词和「反斜杠加物理换行」。`'pre'$'\n''post'` 无空格相邻写时合并成同一个词，长度 8、hex `7072650a706f7374`，与普通单双引号相邻拼接规则一致。空 `$''` 赋给变量后长度 0 且 `-z` 为真，但作为独立词执行 `set -- $''` 时 `$#` 是 **1**——空引号词保留为 1 个空参数，这和未加引号空变量展开成 0 个参数截然不同。第三点最容易写岔：在 `$'ab\` 后紧跟真实物理换行再接 `cd'` 时，实测长度是 **6**、hex `61625c0a6364`，结果里同时含反斜杠字节 `5c` 和换行字节 `0a`。这打破了「行尾反斜杠是续行符会被删掉」的惯性：在 `$'...'` 内反斜杠加换行不被当作行连接消除，而是两个字符都进结果。跨行拼接不想要换行时应把相邻引号段直接并排写。

最后三项 `c_locale_unicode_byte_vs_literal=true`、`inplace_export_not_switch_mode=true`、`utf8_child_locales_utf8_bytes=true` 全部用显式 `LC_ALL` 前缀启动子 bash 来测 `\u` 和 `\U`，不受外部宿主环境变量影响。C locale 子进程内部断言九项精确值后只回传固定标记：`u00e9` 展开为单字节 `e9`、`u00ff` 为 `ff`；`u4f60` 变成字面大写 hex 文本 `\u4F60`（hex `5c7534463630`、长度 6），`u0100` 保留为 `5c7530313030`，`U0001F600` 留下 10 字节文本 `\U0001F600`（hex `5c553030303146363030`），孤立代理码点转义同样保留字面 `\uD800` 的 hex `5c7544383030` 且 stderr 为空。位数边界上，\u0ff 与 \u041 分别展开为 `ff` 与 `41`；9 位 hex 的 U000000411 只取前 8 位得字节 `41`，余下 `'1'` 接上成 `4131`。

`inplace_export_not_switch_mode=true` 的子进程以 C locale 启动，在内部子 shell 里 `export` 设 `LC_ALL` 为 C.UTF-8 之后**当场解析**两个 `\u` 转义：`\u4f60` 仍是字面 `5c7534463630`、`\u00e9` 仍是单字节 `e9`，且 stderr 文件为空——这证明当前已运行的 bash 多字节翻译模式在启动时就固定了，运行期改环境变量不会重配本进程的词法器。与之相对 `utf8_child_locales_utf8_bytes=true` 分别用 `C.UTF-8`、`zh_CN.UTF-8` 和 `en_US.UTF-8` 三种 UTF-8 locale 作为**启动环境变量前缀**拉起全新子 bash，三次全部退出码为 0、stderr 文件为空且输出完全一致：`\u00ff` 编成 `c3bf`、`\u0100` 编成 `c480`、`\u00e9` 为 `c3a9`、`\u4f60` 为 `e4bda0`、`\U0001F600` 为四字节 `f09f9880`，`u0ff` 为 `c3bf`、`u041` 为 `41`。最值得注意的是 `\uD800` 在 UTF-8 locale 下直接输出 `eda080` 不报错——`\u` 不校验 Unicode 标量合法性，拼接 JSON 时须自己把关。

## 常见报错与排查对照

下面这张表汇总 `$'...'` 词法展开阶段的高频误判。排查时先养成一个习惯：不要直接往终端打印含 `\x`、`\c`、`\e` 或 `\u` 的原始结果去用眼睛看，而是先用纯内建 `to_hex` 转成十六进制再核对字节数——这些边界全都不会打印警告。涉及 locale 的差异一律看子进程**启动环境**里的 `LC_ALL`、`LC_CTYPE` 和 `LANG`，而不是看运行中临时改的值。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 生成的字符串尾部内容莫名丢失 | 转义产生了 NUL 字节（如 \000、\400、\x00、\c@），Bash 变量按 C 字符串截断 | 字符串变量里避免放零字节；二进制协议改用文件字节写入或外部编码工具处理 |
| 八进制后面的数字被吞或值超预期 | 八进制最多消费 3 位且按 256 取模，如 `\1012` 吃前三位、\777 超 255 | 固定写 3 位且控制在八进制 000–377 内，或改用两位十六进制 `\xHH` 更直观 |
| 写 `\x0g` 或 `\x00` 后整串变空 | `0` 本身是合法 hex 位会生成 NUL 字节，后续字符随 NUL 一起被截断 | 需要字面反斜杠加 x 文本时用双反斜杠转义反斜杠，不让零字节进入字符串变量 |
| \u4f60 变成反斜杠文本 \u4F60 | bash 启动时处于 C locale，多字节模式未启用，超 255 码点保留原文并大写 hex | 用 `LC_ALL` 为 C.UTF-8 环境前缀启动新 bash 解析，或直接在 UTF-8 源码里写字面汉字 |
| \u00e9 写进文件后是 e9 不是 c3a9 | C locale 下码点不超过 255 时按单字节原始值输出而非 UTF-8 编码 | 核对 `LC_ALL`/`LC_CTYPE` 是否为 UTF-8 locale，不要假设转义固定产 UTF-8 |
| 子 shell 中 export UTF-8 后当前词仍不变 | 当前 bash 的 ANSI-C 多字节模式启动时已定型，运行期改环境只传给子进程 | 在 export 之后重新 spawn 子 bash，在新子 bash 内再做 `$'...'` 展开 |
| \X41、\x、\xzz 没按 hex 展开 | 大写 X 不识别；小写 x 后无 hex 数字时保留反斜杠原文而不置零 | 严格用小写 `x` 紧跟 1–2 位合法 hex 数字，结果先用 `to_hex` 转 hex 校验 |
| `"$'...'"` 输出带 `$'` 的字面文本 | 双引号内部不触发 ANSI-C 引号识别，内容是普通字面字符 | 把 `$'...'` 移出双引号与相邻段直接拼接，例如双引号段与 `$'...'` 段并排写 |

## 转义边界矩阵、locale 优先级与拼接截断进阶

进阶脚本把字节生成和 locale 机制做成更密的交叉矩阵：补齐 `\7777`、`\200`、`\x0g`、`\x1g` 等跨界位数与部分合法 hex 后缀，扩展验证 `\c]`、`\c^`、`\c_`、`\c `、`\c8`、`\c!`、`\c~` 等控制映射，并确认双反斜杠 `\\u` 在任何 locale 下都只是产出一个字面反斜杠，不再触发 Unicode 转换。

随后深入两个 locale 层面：一是「运行中 export 后 spawn 孙进程」与「只改当前子 shell 变量」的对比；二是启动环境里 `LC_ALL`、`LC_CTYPE`、`LANG` 同时设置（含 `LC_ALL` 为空串）时的精确优先级。后半部分检验字符数与字节 hex 长度差异、IFS 分词隔离、命令替换剥尾换行、数组词形和 NUL 拼接截断范围。

```bash
#!/usr/bin/env bash
# Pure ASCII advanced checks for $'...' ANSI-C quoting.

to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}

fail() { printf 'ADV_FAIL: %s\n' "$1" >&2; exit 1; }
assert_hex() { [[ "$2" == "$3" ]] || fail "$1 expected $3 got $2"; }

work_rel=".bf_ansic_adv_$$"
mkdir -p "$work_rel" || fail 'mkdir_work'
trap 'rm -rf "$work_rel"' EXIT

# 1. extra octal boundaries
o7777=$'\7777'; o200=$'\200'; o377=$'\377'; o012=$'\012'; o0=$'\0'; a0b=$'a\0b'
assert_hex o7777 "$(to_hex "$o7777")" 'ff37'; [[ ${#o7777} -eq 2 ]] || fail 'o7777_len'
assert_hex o200 "$(to_hex "$o200")" '80'; [[ ${#o200} -eq 1 ]] || fail 'o200_len'
assert_hex o377 "$(to_hex "$o377")" 'ff'
assert_hex o012 "$(to_hex "$o012")" '0a'
[[ ${#o0} -eq 0 ]] || fail 'o0_len'
[[ "$a0b" == 'a' && ${#a0b} -eq 1 ]] || fail 'a0b'
assert_hex a0b "$(to_hex "$a0b")" '61'

# 2. hex NUL and partial hex tails
x0=$'\x0'; x00=$'\x00'; x01=$'\x01'; xff=$'\xff'; xFF=$'\xFF'; x80=$'\x80'; x0g=$'\x0g'; x1g=$'\x1g'; x7f=$'\x7f'
[[ ${#x0} -eq 0 && ${#x00} -eq 0 && ${#x0g} -eq 0 ]] || fail 'hex_nul_zero_len'
assert_hex x01 "$(to_hex "$x01")" '01'
assert_hex xff "$(to_hex "$xff")" 'ff'
assert_hex xFF "$(to_hex "$xFF")" 'ff'; [[ ${#xFF} -eq 1 ]] || fail 'xFF_len'
assert_hex x80 "$(to_hex "$x80")" '80'
assert_hex x1g "$(to_hex "$x1g")" '0167'; [[ ${#x1g} -eq 2 ]] || fail 'x1g_len'
assert_hex x7f "$(to_hex "$x7f")" '7f'

# 3. extended ctrl table
cZ=$'\cZ'; cbr=$'\c]'; ch=$'\c^'; cu=$'\c_'; csp=$'\c '; c8=$'\c8'; cbang=$'\c!'; ctl=$'\c~'
assert_hex cZ "$(to_hex "$cZ")" '1a'
assert_hex cbr "$(to_hex "$cbr")" '1d'
assert_hex ch "$(to_hex "$ch")" '1e'
assert_hex cu "$(to_hex "$cu")" '1f'
[[ ${#csp} -eq 0 ]] || fail 'csp_nul'
assert_hex c8 "$(to_hex "$c8")" '18'
assert_hex cbang "$(to_hex "$cbang")" '01'
assert_hex ctl "$(to_hex "$ctl")" '1e'

# 4. double backslash prevents escape recognition even in UTF-8 locale
bs1=$'\\n'; bs2=$'\\x41'; bs3=$'\\u0041'
assert_hex bs1 "$(to_hex "$bs1")" '5c6e'; [[ ${#bs1} -eq 2 ]] || fail 'bs1_len'
assert_hex bs2 "$(to_hex "$bs2")" '5c783431'; [[ ${#bs2} -eq 4 ]] || fail 'bs2_len'
assert_hex bs3 "$(to_hex "$bs3")" '5c7530303431'; [[ ${#bs3} -eq 6 ]] || fail 'bs3_len'
cat > "$work_rel/child_dbs.sh" <<'EOF_DBS'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
v=$'\\u4f60'
[[ ${#v} -eq 6 ]] || exit 3
printf '%s' "$(to_hex "$v")"
EOF_DBS
dbs_out=$(LC_ALL=C.UTF-8 "$BASH" "$work_rel/child_dbs.sh" 2>"$work_rel/e_dbs")
[[ $dbs_out == '5c7534663630' && ! -s "$work_rel/e_dbs" ]] || fail 'dbs_utf8'

# 5. in-shell export does not change own mode but child spawned after export gets UTF-8 mode
cat > "$work_rel/child_u4f.sh" <<'EOF_C4'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
y=$'\u4f60'
printf '%s' "$(to_hex "$y")"
EOF_C4
cat > "$work_rel/runner_c.sh" <<'EOF_RC'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
child_dir="$1"
res=$( (
  y_local=$'\u4f60'
  before=$(to_hex "$y_local")
  export LC_ALL=C.UTF-8
  y_after=$'\u4f60'
  after=$(to_hex "$y_after")
  child=$("$BASH" "$child_dir/child_u4f.sh" 2> "$child_dir/e_inner_c")
  child_err_empty=no
  [[ ! -s "$child_dir/e_inner_c" ]] && child_err_empty=yes
  printf '%s|%s|%s|%s' "$before" "$after" "$child" "$child_err_empty"
) 2> "$child_dir/e_sub_c" )
[[ ! -s "$child_dir/e_sub_c" ]] || exit 8
printf '%s' "$res"
EOF_RC
rc_out=$(LC_ALL=C "$BASH" "$work_rel/runner_c.sh" "$work_rel" 2>"$work_rel/e_rc")
[[ ! -s "$work_rel/e_rc" ]] || fail 'runner_c_err'
[[ "$rc_out" == '5c7534463630|5c7534463630|e4bda0|yes' ]] || fail "runner_c_out got $rc_out"

# 6. LC_ALL / LC_CTYPE / LANG priority at process startup
cat > "$work_rel/child_loc.sh" <<'EOF_LOC'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
v=$'\u00e9'
w=$'\u4f60'
printf '%s,%s' "$(to_hex "$v")" "$(to_hex "$w")"
EOF_LOC
check_loc_case() {
  local a="$1" b="$2" c="$3" want="$4" tag="$5"
  local got errf="$work_rel/e_loc_$tag"
  got=$(LC_ALL="$a" LC_CTYPE="$b" LANG="$c" "$BASH" "$work_rel/child_loc.sh" 2>"$errf")
  [[ ! -s "$errf" ]] || fail "loc_err_$tag"
  [[ "$got" == "$want" ]] || fail "loc_out_$tag expected $want got $got"
}
check_loc_case 'C.UTF-8' 'C' 'C' 'c3a9,e4bda0' 't1'
check_loc_case 'C' 'C.UTF-8' 'C.UTF-8' 'e9,5c7534463630' 't2'
check_loc_case '' 'C.UTF-8' 'C' 'c3a9,e4bda0' 't3'
check_loc_case '' 'C' 'C.UTF-8' 'e9,5c7534463630' 't4'
check_loc_case 'C.UTF-8' 'C' 'en_US.UTF-8' 'c3a9,e4bda0' 't5'

# 7. character length vs byte hex length under UTF-8 locale vs C locale
cat > "$work_rel/child_cnt.sh" <<'EOF_CNT'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
if [[ "$1" == 'u' ]]; then
  s=$'\u4f60\u00e9'
  h=$(to_hex "$s")
  [[ ${#s} -eq 2 && ${#h} -eq 10 && "$h" == 'e4bda0c3a9' ]] || exit 4
  printf '%s' 'CNT_U_OK'
else
  s=$'\u4f60'
  h=$(to_hex "$s")
  [[ ${#s} -eq 6 && ${#h} -eq 12 && "$h" == '5c7534463630' ]] || exit 5
  printf '%s' 'CNT_C_OK'
fi
EOF_CNT
cnt_u=$(LC_ALL=C.UTF-8 "$BASH" "$work_rel/child_cnt.sh" u 2>"$work_rel/e_cnt_u")
cnt_c=$(LC_ALL=C "$BASH" "$work_rel/child_cnt.sh" c 2>"$work_rel/e_cnt_c")
[[ "$cnt_u" == 'CNT_U_OK' && ! -s "$work_rel/e_cnt_u" ]] || fail 'cnt_u'
[[ "$cnt_c" == 'CNT_C_OK' && ! -s "$work_rel/e_cnt_c" ]] || fail 'cnt_c'

# 8. IFS splitting on quoted $'...' result vs unquoted variable expansion
ifs_out=$( (
  IFS=$'\t'
  set -- $'a\tb'
  [[ $# -eq 1 ]] || exit 2
  v=$'a\tb'
  set -- $v
  [[ $# -eq 2 ]] || exit 3
  printf '%s' 'IFS_OK'
) 2>"$work_rel/e_ifs" )
[[ "$ifs_out" == 'IFS_OK' && ! -s "$work_rel/e_ifs" ]] || fail 'ifs_split'
qtab=$'a\tb'
assert_hex qtab "$(to_hex "$qtab")" '610962'

# 9. command substitution strips trailing newlines + array literal elements
arr_out=$( (
  got=$(printf '%s' $'tail\n\n')
  [[ ${#got} -eq 4 && "$got" == 'tail' ]] || exit 2
  got2=$(printf '%s' $'\n\n')
  [[ ${#got2} -eq 0 ]] || exit 3
  got3=$(printf '%s' $'a\nb')
  [[ ${#got3} -eq 3 && "$got3" == $'a\nb' ]] || exit 4
  arr=($'a b' $'c\td' '')
  [[ ${#arr[@]} -eq 3 && "${arr[0]}" == 'a b' && -z "${arr[2]}" ]] || exit 5
  printf '%s' 'CSUB_ARR_OK'
) 2>"$work_rel/e_cs" )
[[ "$arr_out" == 'CSUB_ARR_OK' && ! -s "$work_rel/e_cs" ]] || fail 'csub_arr'
got_check=$(printf '%s' $'tail\n\n')
assert_hex got_hex "$(to_hex "$got_check")" '7461696c'

# 10. NUL truncation inside concatenated words and multibyte UTF-8 text
v1=$'head\x00tail'
v2=$'\x00after'
v3="pre"$'a\x00b'"post"
[[ "$v1" == 'head' && ${#v1} -eq 4 ]] || fail 'v1_nul'
[[ ${#v2} -eq 0 ]] || fail 'v2_nul_start'
[[ "$v3" == 'preapost' && ${#v3} -eq 8 ]] || fail 'v3_concat_after_nul'
assert_hex v3 "$(to_hex "$v3")" '70726561706f7374'
cat > "$work_rel/child_nul_u.sh" <<'EOF_NU'
to_hex() {
  local s="$1" i b hex=''
  local LC_ALL=C
  for (( i=0; i<${#s}; i++ )); do
    printf -v b '%02x' "'${s:i:1}"
    hex+="$b"
  done
  printf '%s' "$hex"
}
m=$'\u4f60\x00\u597d'
[[ ${#m} -eq 1 ]] || exit 6
printf '%s' "$(to_hex "$m")"
EOF_NU
nu_out=$(LC_ALL=C.UTF-8 "$BASH" "$work_rel/child_nul_u.sh" 2>"$work_rel/e_nu")
[[ "$nu_out" == 'e4bda0' && ! -s "$work_rel/e_nu" ]] || fail 'utf8_nul_trunc'

printf '%s=true\n' \
  octal_extra_boundaries \
  hex_nul_and_partial_hex_tails \
  ctrl_extended_table \
  double_backslash_literal_text \
  spawn_child_after_export_gets_utf8 \
  locale_env_priority_matrix \
  utf8_char_count_vs_byte_hex_len \
  ifs_word_split_quoted_vs_var \
  cmdsubst_trailing_nl_and_array_words \
  nul_trunc_concat_and_utf8_prefix
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
octal_extra_boundaries=true
hex_nul_and_partial_hex_tails=true
ctrl_extended_table=true
double_backslash_literal_text=true
spawn_child_after_export_gets_utf8=true
locale_env_priority_matrix=true
utf8_char_count_vs_byte_hex_len=true
ifs_word_split_quoted_vs_var=true
cmdsubst_trailing_nl_and_array_words=true
nul_trunc_concat_and_utf8_prefix=true
```

前四项 `octal_extra_boundaries=true`、`hex_nul_and_partial_hex_tails=true`、`ctrl_extended_table=true`、`double_backslash_literal_text=true` 把转义表的外沿扫干净。八进制扩展项确认 `\7777` 前三位模 256 得 `ff`、第 4 位 `'7'` 接上成 `ff37`（长度 2），`\200` 为 `80`、`\377` 为 `ff`，单独 `\0` 和 `'a\0b'` 同样触发 NUL 截断。hex 边界项里 `\x0` 和 `\x00` 长度都是 0；`\xff` 与 `\xFF` 都得到 `ff`——注意只有字母 `x` 必须小写，后面的 hex 数字字母大小写都行！`\x0g` 先吃掉合法的 `0` 产 NUL 把 `g` 截没（长度 0），而 `\x1g` 产字节 `01` 再接 `'g'`（ASCII `67`）合成 `0167`。控制扩展表验证了 `\cZ` 为 `1a`、`\c]` 为 `1d`、`\c^` 为 `1e`、`\c_` 为 `1f`，`\c8` 为 `18`、`\c!` 为 `01`、`\c~` 为 `1e`，而 `\c `（加空格）也产 NUL 使长度归零。双反斜杠项证明第一层转义先消费 `\\`：`\\n` 得两字节 `5c6e`、`\\x41` 得四字节 `5c783431`；在 `C.UTF-8` 子 bash 里测 `\\u4f60` 也得到纯字面小写 f 的 `\u4f60`（hex `5c7534663630`），因为根本没有形成 `\u` 序列。

`spawn_child_after_export_gets_utf8=true` 和 `locale_env_priority_matrix=true` 把「当前 shell 改环境」与「新进程启动环境」对照得明明白白。`spawn_child_after_export` 启动一个 C locale 中间脚本，它内部子 shell 先测 `\u4f60` 得字面 `5c7534463630`，`export` 设 `LC_ALL` 为 C.UTF-8 后再在当前子 shell 里写 `\u4f60` 仍是 `5c7534463630`，紧接着不再覆盖 `LC_ALL` 直接用 `"$BASH"` 启动孙进程脚本，孙进程里的 `\u4f60` 却输出 UTF-8 的 `e4bda0`，且所有层级 stderr 文件全空——同一条 `export` 对当前进程的后续词法翻译无效，对之后 spawn 的子进程启动环境有效。优先级矩阵给三个变量同时赋值后测 `\u00e9` 与 `\u4f60`：结果四组依次为：`c3a9,e4bda0`（LC_ALL 为 UTF-8）、`e9,5c7534463630`（LC_ALL 为 C 压过 UTF-8 的 LC_CTYPE）、`c3a9,e4bda0`（LC_ALL 为空串回退到 LC_CTYPE）、`e9,5c7534463630`（LC_CTYPE 为 C 压过 UTF-8 的 LANG）。印证非空 `LC_ALL` 优先于 `LC_CTYPE`、`LC_CTYPE` 优先于 `LANG`。

计数与分词两项 `utf8_char_count_vs_byte_hex_len=true` 和 `ifs_word_split_quoted_vs_var=true` 直接关系到日常文本处理正确性。字符计数项在 `C.UTF-8` 子进程里拼 `s` 为 `\u4f60` 加 `\u00e9` 两个码点，实测 `${#s}` 是 **2**（按 locale 字符数计），而 `to_hex` 函数内部声明了 `local` 设 `LC_ALL` 为 C 强制按字节遍历，转出的 hex 字符串 `e4bda0c3a9` 长度是 **10**（对应 5 个字节）；对照 C locale 子进程里 `\u4f60` 未展开是 6 个 ASCII 字符，所以 `${#s}` 为 `6`、hex 长度 `12`。故用 `${#var}` 估字节偏移在 UTF-8 下会算成字符数，须先换算。`IFS` 分词项把子 shell 的 `IFS` 设为 TAB：直接 `set -- $'a\tb'` 时 `$#` 为 **1**，因为 `$'...'` 结果词有引号保护不做 IFS 分词；而把值存进变量 `v` 再写未加引号的 `set -- $v` 后 `$#` 立刻变 **2**（拆成 `'a'` 与 `'b'`），TAB 串 hex 为 `610962`，外层 `IFS` 不受影响。

最后两项 `cmdsubst_trailing_nl_and_array_words=true` 和 `nul_trunc_concat_and_utf8_prefix=true` 处理命令替换、数组与 NUL 的复合效应。命令替换测试里 `got` 由 `printf` 命令替换生成（输入 `$'tail\n\n'`） 虽然 `$'...'` 产出了两个尾换行，但 `$()` 会剥掉所有末尾换行，结果 `got` 只剩 `'tail'`（长度 4、hex `7461696c`）；若 `$'...'` 全是换行则 `$()` 结果长度直接为 0；夹在中间的 `$'a\nb'` 换行则完整保留（长度 3）。同一项里数组字面 `arr` 依次放三个元素词（含空格的 `'a b'`、含 TAB 的 `'c\td'` 和空词 `''`），实测数组长度恰为 **3**：第一项 `'a b'` 没被空格拆开，中间项保留 TAB 字节，末项空串正常占位存在。NUL 拼接项确认中间与开头零字节都截断后，最关键的是 `"pre"$'a\x00b'"post"`——`$'a\x00b'` 在 ANSI-C 词自身翻译阶段就已截成 `'a'`（NUL 并未留在词里），再和前后独立词段拼起来得到 `'preapost'`（长度 **8**、hex `70726561706f7374`），后面的 `"post"` **不会**被前段曾经的 NUL 截掉！UTF-8 下汉字码点夹 NUL 再接汉字也只留首个汉字的 `e4bda0`（字符数 1），stderr 为空。

## 注意事项与适用边界

- 用 `$'...'` 拼装二进制数据时严禁夹带 NUL（`\x00`、`\000`、`\400`、`\c@`）：Bash 变量按 C 字符串处理，首个零字节后内容会静默消失且不报错，写入前先用 `to_hex` 核对字节长度与 hex。
- 跨 CI 或容器使用 `\u`/`\U` 时务必确认 bash **启动时**的 `LC_ALL`/`LC_CTYPE`/`LANG`：脚本中途 `export` UTF-8 locale 不改变当前 shell 的多字节模式，须重开子 bash 或直接在 UTF-8 源码里写非 ASCII 字面量。
- 测试脚本文件请保持 UTF-8 无 BOM 纯 ASCII 源码（测试非 ASCII 值一律用 `\u` 转义写法，不直接写汉字源码），含控制字节的中间值先用纯内建 `to_hex` 转成十六进制字符串再比较或打印，防止污染标准输出。
- UTF-8 locale 下 `\u` 会把孤立代理码点 `\uD800` 编成 `eda080` 而不报错，下游标准 UTF-8 解码器可能拒解或替换成 U+FFFD；不要把 `$'\u...'` 当成带 Unicode 标量合法性校验的编码器。

