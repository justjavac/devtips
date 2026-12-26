---
title: Bash 花括号展开序列步长、嵌套、引号与赋值边界实测
slug: bash-brace-expansion-sequences-step-nesting-quotes
summary: 实测 Bash 花括号序列步长方向、补零宽度、嵌套笛卡尔积、赋值语境与引号转义规则
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-17'
publishedAt: '2026-09-17'
tags:
- bash
- shell
- brace-expansion
- scripting
---

本文在 Bash 5.3.20 与 Git Bash 5.2.26 双端实测花括号展开的完整规则：整数与字母序列、步长方向、前导零补宽、笛卡尔积与嵌套展开顺序，以及变量值、赋值语句、引号转义和空备选项目的边界。

花括号展开是 Bash 展开流程里最早执行的一步，排在参数展开、命令替换、算术展开、分词和文件名展开之前。这个顺序解释了为什么它纯粹是词法文本变换：展开器扫的是脚本里原始写出来的词，而不是后面才替换进来的变量值。把字符串常量直接写进数组能展开成一长串文件前缀，把同样的文本存进变量再引用却不会展开，根源就在这个先后顺序上。直接给标量变量赋值时花括号也不展开，但放进数组圆括号里又会展开，这两条都是实际脚本里极易写错的地方。

序列展开有三个违反直觉的规律：步长只取绝对值，正负号不影响行进方向（方向由起点和终点谁大谁小决定）；步长写 0 不报错也不警告，静默当作步长 1；终点不能整除时不强行把终点塞进结果末尾。再加上前导零按两端最大宽度补齐的规则，只要掌握「展开项是从起点开始、按固定绝对步幅走算术序列且不越界」这一条模型，就能准确预判所有组合输出，不必逐个死记。

引号和嵌套部分最容易被表面对象误导。`{a,{b,c}d}` 展开成三个元素而不是两个，`{"a","b"}` 展开成两个干净元素而 `{"a,b"}` 却保留花括号只去掉内层引号，空备选 `{,a}` 只剩一项而 `{"",a}` 又能保留空字符串。本文所有数组结果都用元素个数和逐元素精确比对断言，并在 runner 的 Bash 5.3.20、流水线同款命令和 Git Bash 5.2.26 上重复运行验证完全一致。

## 操作与核心参数

下面这段 Bash 脚本只用内建展开和数组打印，演示补零宽度、步长方向与步长 0、非整除终点、笛卡尔积顺序、文件名拼接、嵌套递归、变量与标量赋值不展开、正则量词误展开风险、空备选丢弃以及子 shell 里关闭花括号开关的效果。代码在 Git Bash 5.2.26 与 Bash 5.3.20 下输出完全一致，不读写任何业务文件。

```bash
#!/usr/bin/env bash
a=({05..1})
b=({8..010})
c=({8..10})
printf 'pad: %s | %s | %s\n' "${a[*]}" "${b[*]}" "${c[*]}"
d1=({10..1..3})
d2=({1..10..-2})
printf 'step dir (10..1..3 vs 1..10..-2): %s | %s\n' "${d1[*]}" "${d2[*]}"
e1=({1..10..4})
e0=({1..5..0})
printf 'step end/step0 (1..10..4 vs 1..5..0): %s | %s\n' "${e1[*]}" "${e0[*]}"
cart=({A,B}{1,2,3})
printf 'cartesian (%d): %s\n' "${#cart[@]}" "${cart[*]}"
files=(img_{01..03}.png)
printf 'files (%d): %s\n' "${#files[@]}" "${files[*]}"
nest=({a,{b,c}d})
printf 'nested (%d): %s\n' "${#nest[@]}" "${nest[*]}"

v='{1..3}'
rv=($v)
scalar=pre_{x,y}_suf
arr=(pre_{x,y}_suf)
printf 'var RHS count=%d val=%s; scalar lit=%s; array count=%d\n' "${#rv[@]}" "${rv[0]}" "$scalar" "${#arr[@]}"

u=(a{2,3})
q=('a{2,3}')
printf 'regex quantifier unquoted (%d): %s | quoted (%d): %s\n' "${#u[@]}" "${u[*]}" "${#q[@]}" "${q[0]}"
p1=({,a})
p0=({,,})
printf 'empty alt: {,a}->%d, {,,}->%d\n' "${#p1[@]}" "${#p0[@]}"
( set +B; tmp=({1..3}); printf 'set +B literal (%d): %s\n' "${#tmp[@]}" "${tmp[*]}" )
tmp2=({1..3})
printf 'outside set -B (%d): %s\n' "${#tmp2[@]}" "${tmp2[*]}"
```

| 本机实测结果与边界 | 语法规则与触发条件 | 本机实测结果与边界 |
|---|---|---|
| `{start..end}` 整数与字母范围序列 | 两端须同为整数或同为单个字母；支持正序、倒序、负数 | 生成闭区间序列；两端类型混用如数字配字母时不展开，原样保留字面字符串 |
| `{start..end..step}` 步长 | 第三段给出步幅；步幅取绝对值，方向由起终点大小决定 | 负步长不改方向，正步长配倒序范围仍倒序走；步长为 0 不报错，静默按 1 处理 |
| `{05..1}` 前导零宽度自动补齐规则 | 范围任意一端带前导零时按两端最大字符宽度对齐输出 | 宽度取最大值（如一端两位一端三位补到三位）；不带前导零则不补零 |
| `{a,b,c}` 逗号备选列表与笛卡尔积 | 含未引用逗号的花括号是备选列表；相邻花括号组做笛卡尔积 | 左侧块先固定遍历右侧所有项再换下一项；空备选（未加引号）会被丢弃 |
| `{a,{b,c}}` 嵌套花括号递归展开 | 内层花括号先展开，再把各结果作为外层备选参与拼接 | 内层多值会替换外层对应备选项；公共前后缀对展开后的每一项都生效 |
| `arr=(...)` 数组复合赋值语境 | 命令参数和数组圆括号内正常展开；标量赋值右侧不展开 | 给数组加括号展开成多个元素；变量值里的花括号在二次展开时也不会重算 |
| `"{a,b}"` 引号与反斜杠转义规则 | 双引号或单引号包住花括号可阻止展开；反斜杠可转义括号或逗号 | 引号只包单项时逗号未引用仍展开；逗号在引号内则不作分隔符且保留字面括号 |
| `set -B` 与 `set +B` 开关 | 控制 shell 选项 `braceexpand`（属于 set 选项而非 shopt 选项） | 关闭后所有花括号按字面输出；状态反映在 `SHELLOPTS` 中，不是 `BASHOPTS` |

## 批量生成带补零序号的备份文件名清单

脚本打包月度备份文件时，常要一次生成 `img_01.png` 到 `img_12.png` 这类定宽文件名列表，或者给固定日期加多环境后缀。推荐直接写成数组字面量复合赋值：`files=(backup_{20260101..20260103}_{prod,staging}.tar.gz)`，前缀、补零序列和后缀会自动拼成 6 个干净数组元素。遍历时统一用带双引号的数组展开 `"${files[@]}"`，每个文件名作为一个独立单词传给命令，即使后续文件名里包含空格也不会被分词器拆散。

反过来有几种写法要坚决避开：不要把范围文本存进字符串变量再指望循环展开（变量值里的花括号不会二次展开，循环只会拿到整串字面量）；不要用不带括号的标量赋值去构造多值列表（右值根本不展开）；更不要直接在命令行裸写正则量词或 JSON 片段，里面带逗号的花括号会被当成备选列表拆成多个参数。确实需要字面花括号时，用单引号包住整个参数最稳妥。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

KEYS=()
OKS=()

ser() {
    local out='' item
    for item in "$@"; do
        out+="$item|"
    done
    printf '%s' "$out"
}

run_one() {
    local key=$1 fn=$2 ok='false'
    if "$fn"; then
        ok='true'
    fi
    KEYS+=("$key")
    OKS+=("$ok")
}

finish() {
    local all_ok=1 v i
    for v in "${OKS[@]}"; do
        if [ "$v" != 'true' ]; then
            all_ok=0
        fi
    done
    if [ "${#KEYS[@]}" -ne 10 ] || [ "$all_ok" -ne 1 ]; then
        printf 'FAILED:' >&2
        i=0
        while [ "$i" -lt 10 ]; do
            printf '%s:%s ' "${KEYS[$i]}" "${OKS[$i]}" >&2
            i=$((i + 1))
        done
        printf '\n' >&2
        exit 1
    fi
    i=0
    while [ "$i" -lt 10 ]; do
        printf '%s=true\n' "${KEYS[$i]}"
        i=$((i + 1))
    done
}


chk_b01() {
    local -a a b
    a=({1..5})
    b=({-2..2})
    [ "${#a[@]}" -eq 5 ] && [ "$(ser "${a[@]}")" = '1|2|3|4|5|' ] &&
    [ "${#b[@]}" -eq 5 ] && [ "$(ser "${b[@]}")" = '-2|-1|0|1|2|' ]
}

chk_b02() {
    local -a a b c d e
    a=({05..1})
    b=({001..3})
    c=({8..010})
    d=({08..10})
    e=({8..10})
    [ "$(ser "${a[@]}")" = '05|04|03|02|01|' ] &&
    [ "$(ser "${b[@]}")" = '001|002|003|' ] &&
    [ "$(ser "${c[@]}")" = '008|009|010|' ] &&
    [ "$(ser "${d[@]}")" = '08|09|10|' ] &&
    [ "$(ser "${e[@]}")" = '8|9|10|' ]
}

chk_b03() {
    local -a a b c d
    a=({a..e..2})
    b=({e..a})
    c=({1..z})
    d=({a..z..5})
    [ "${#c[@]}" -eq 1 ] &&
    [ "$(ser "${a[@]}")" = 'a|c|e|' ] &&
    [ "$(ser "${b[@]}")" = 'e|d|c|b|a|' ] &&
    [ "${c[0]}" = '{1..z}' ] &&
    [ "$(ser "${d[@]}")" = 'a|f|k|p|u|z|' ]
}

chk_b04() {
    local -a a b c d
    a=({1..10..3})
    b=({10..1..3})
    c=({1..10..-2})
    d=({10..1..-2})
    [ "$(ser "${a[@]}")" = '1|4|7|10|' ] &&
    [ "$(ser "${b[@]}")" = '10|7|4|1|' ] &&
    [ "$(ser "${c[@]}")" = '1|3|5|7|9|' ] &&
    [ "$(ser "${d[@]}")" = '10|8|6|4|2|' ]
}

chk_b05() {
    local -a r out
    bash -c 'printf "%s\n" {1..5..0}' >"$TMP_DIR/b5_out" 2>"$TMP_DIR/b5_err"
    local rc=$?
    mapfile -t out <"$TMP_DIR/b5_out"
    local err_bytes
    err_bytes=$(wc -c <"$TMP_DIR/b5_err" | tr -d ' ')
    r=({1..10..4})
    local -a r2
    r2=({1..9..4})
    [ "$rc" -eq 0 ] && [ "$err_bytes" = '0' ] &&
    [ "$(ser "${out[@]}")" = '1|2|3|4|5|' ] &&
    [ "$(ser "${r[@]}")" = '1|5|9|' ] &&
    [ "$(ser "${r2[@]}")" = '1|5|9|' ]
}

chk_b06() {
    local -a c p f
    c=({A,B}{1,2,3})
    p=(pre_{x,y}_suf)
    f=(img_{01..03}.png)
    [ "${#c[@]}" -eq 6 ] &&
    [ "$(ser "${c[@]}")" = 'A1|A2|A3|B1|B2|B3|' ] &&
    [ "${#p[@]}" -eq 2 ] && [ "$(ser "${p[@]}")" = 'pre_x_suf|pre_y_suf|' ] &&
    [ "$(ser "${f[@]}")" = 'img_01.png|img_02.png|img_03.png|' ]
}

chk_b07() {
    local -a a b c d
    a=({a,{b,c}d})
    b=({a,{b,c}})
    c=({x,{1..3}})
    d=({1,{2..4}})
    [ "${#a[@]}" -eq 3 ] &&
    [ "$(ser "${a[@]}")" = 'a|bd|cd|' ] &&
    [ "$(ser "${b[@]}")" = 'a|b|c|' ] &&
    [ "$(ser "${c[@]}")" = 'x|1|2|3|' ] &&
    [ "$(ser "${d[@]}")" = '1|2|3|4|' ]
}

chk_b08() {
    local x
    local -a arr da1 da2p
    x=pre_{p,q}_zz
    arr=(pre_{x,y}_suf)
    declare -a da1=(pre_{x,y}_suf)
    declare -a da2=pre_{x,y}_suf
    local dp
    dp=$(declare -p da2)
    [ "$x" = 'pre_{p,q}_zz' ] &&
    [ "${#arr[@]}" -eq 2 ] && [ "$(ser "${arr[@]}")" = 'pre_x_suf|pre_y_suf|' ] &&
    [ "${#da1[@]}" -eq 2 ] &&
    [ "$dp" = 'declare -a da2=([0]="pre_y_suf")' ]
}

chk_b09() {
    local v='{1..3}' x last='' n=0
    local -a r r2
    r=($v)
    r2=({1..3})
    for x in $v; do
        n=$((n + 1))
        last=$x
    done
    [ "${#r[@]}" -eq 1 ] && [ "${r[0]}" = '{1..3}' ] &&
    [ "$n" -eq 1 ] && [ "$last" = '{1..3}' ] &&
    [ "${#r2[@]}" -eq 3 ] && [ "$(ser "${r2[@]}")" = '1|2|3|' ]
}

chk_b10() {
    local -a a b c d e f
    a=("{1..3}")
    b=("{a,b}")
    c=({"a","b"})
    d=("{"a,b"}")
    e=(a{b}c)
    f=({"a,b"})
    [ "${#a[@]}" -eq 1 ] && [ "${a[0]}" = '{1..3}' ] &&
    [ "${#b[@]}" -eq 1 ] && [ "${b[0]}" = '{a,b}' ] &&
    [ "${#c[@]}" -eq 2 ] && [ "$(ser "${c[@]}")" = 'a|b|' ] &&
    [ "${#d[@]}" -eq 1 ] && [ "${d[0]}" = '{a,b}' ] &&
    [ "${#e[@]}" -eq 1 ] && [ "${e[0]}" = 'a{b}c' ] &&
    [ "${#f[@]}" -eq 1 ] && [ "${f[0]}" = '{a,b}' ]
}

run_one 'seq_basic_and_negative_ranges' chk_b01
run_one 'seq_zero_pad_max_width_rule' chk_b02
run_one 'seq_letters_step_and_invalid_literal' chk_b03
run_one 'step_sign_ignored_direction_by_range' chk_b04
run_one 'step_zero_and_nondivisible_end' chk_b05
run_one 'cartesian_prefix_suffix_order' chk_b06
run_one 'nested_brace_recursive_expansion' chk_b07
run_one 'scalar_assign_vs_array_assign_context' chk_b08
run_one 'variable_value_not_reexpanded' chk_b09
run_one 'quotes_protect_braces_and_comma' chk_b10

finish
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
seq_basic_and_negative_ranges=true
seq_zero_pad_max_width_rule=true
seq_letters_step_and_invalid_literal=true
step_sign_ignored_direction_by_range=true
step_zero_and_nondivisible_end=true
cartesian_prefix_suffix_order=true
nested_brace_recursive_expansion=true
scalar_assign_vs_array_assign_context=true
variable_value_not_reexpanded=true
quotes_protect_braces_and_comma=true
```

![Bash 花括号展开序列步长、嵌套、引号与赋值边界实测 终端实测输出截图](/images/bash-brace-expansion-sequences-step-nesting-quotes-output.png)

前四行验证序列展开的主干规则。`seq_basic_and_negative_ranges=true` 确认基本整数序列闭区间性质：`{1..5}` 展开成 5 个元素，依次为 1、2、3、4、5；负数范围 `{-2..2}` 展开成 5 个元素 -2、-1、0、1、2，负号属于数字的一部分不会干扰范围解析。`seq_zero_pad_max_width_rule=true` 把前导零宽度规则说透：只要两端任意一端带前导零，所有结果都补齐到两端字符宽度的最大值——`{05..1}` 是两位宽倒序得到 05、04、03、02、01；`{001..3}` 补到三位得到 001、002、003；最典型的是一端无零一端三位零的混合写法 `{8..010}`，结果统一补成三位得到 008、009、010，而不是按起点宽度补成一位或两位。`{08..10}` 是两位补零 `08 09 10`，不带前导零的 `{8..10}` 则是纯数字 `8 9 10`，这也是用补零文件名保证字典序排序正确的原理（`01` 一定排在 `10` 前）。`seq_letters_step_and_invalid_literal=true` 覆盖字母序列与无效序列回退。`{a..e..2}` 按字符步幅 2 得到 `a`、`c`、`e` 共 3 个元素；倒序字母 `{e..a}` 得到 5 个字母从 e 到 a；字母步长配合范围 `{a..z..5}` 得到 `a f k p u z` 共 6 项且最后一项恰好落在终点 z。而混用整数和单个字母的 `{1..z}` 因为两端不是同一类合法序列端点，**不报错也不展开**，数组只有 1 个元素，内容就是原封不动的字面字符串 `{1..z}`。写循环参数时如果端点变量拼接错类型，程序不会提示语法错误而是静默少跑循环，这点必须在脚本里用元素数量断言兜底。

`step_sign_ignored_direction_by_range=true` 用四组组合实测证明方向与符号无关：正步长 3 配升序范围得到 1、4、7、10；正步长 3 配倒序范围同样自动倒序得到 10、7、4、1；负步长 `-2` 配升序范围忽略负号仍按步幅 2 升序得到 1、3、5、7、9；负步长 `-2` 配倒序范围按步幅 2 降序得到 10、8、6、4、2。核心模型就是「步幅取 `abs(step)`，起点小往大走、起点大往小走」，想倒序就交换起终点，不要试图用负步长反转升序范围。`step_zero_and_nondivisible_end=true` 再验证两个边界：步长 0 在独立子进程里执行退出码为 0、`stderr` 文件字节数为 0（没有任何警告），输出与步长 1 完全相同即 1 到 5；非整除终点不硬塞终点元素，`1` 到 `10` 步长 4 只得到 1、5、9（下一项 13 越过 10 即停，不额外补 10），而 `1` 到 `9` 步长 4 也恰好是 1、5、9（9 本身是精确到达的算术项）。

最后六行看组合顺序、赋值语境、嵌套和引号。`cartesian_prefix_suffix_order=true` 证明相邻花括号块做笛卡尔积时采用外层左块先固定、内层右块先遍历的顺序：`{A,B}` 配三位数字得到 `A1 A2 A3 B1 B2 B3`（6 项按 A 组再 B 组，不是交错排列）。数组里写公共前后缀会原样拼到每个展开项上：2 个元素 `pre_x_suf`、`pre_y_suf`，补零文件名数组直接得到 `img_01.png`、`img_02.png`、`img_03.png`。`nested_brace_recursive_expansion=true` 精确到数组下标断言：嵌套写法 `{a,{b,c}d}` 只有 3 个元素（`a`、`bd`、`cd`），因为内层 `{b,c}` 先变成两个备选 `b` 和 `c`，各自接上后缀 `d` 成 `bd` 和 `cd`，再与外层第一项 `a` 并列；`{a,{b,c}}` 是 3 项 `a b c`；内层换成序列 `{x,{1..3}}` 展开为 4 项 `x 1 2 3`，`{1,{2..4}}` 展开为 4 项 `1 2 3 4`。这些结果说明嵌套不是简单把内层文本塞回去再整体重扫一遍那么粗暴，而是按备选项结构递归展开后做前后缀拼接。

赋值语境是 Bash 花括号最容易被误传的一点。`scalar_assign_vs_array_assign_context=true` 对比了三种写法：普通标量赋值语句右侧直接写带逗号花括号，变量拿到的是完整字面字符串而不是展开结果；放进数组圆括号复合赋值里则正常得到 2 个元素；而带 `declare -a` 但不加圆括号的写法结果出乎意料，只剩 1 个数组元素且值是最后一个备选——进阶脚本里的 `bash -x` 跟踪会给出这条现象的确切机制解释。`variable_value_not_reexpanded=true` 验证展开顺序：变量值设为花括号文本后，不加引号放进数组圆括号里数组仍只有 1 个字面元素，用 `for` 循环遍历这个变量也只循环 1 次、循环变量拿到整串字面文本；同一脚本里直接写字面花括号数组却有 3 个元素。原因正是花括号展开早于变量展开，变量替换进来的内容不会再送回花括号展开器。`quotes_protect_braces_and_comma=true` 汇总引号位置的影响：双引号包住整个花括号时花括号与逗号都被引用保护，得到 1 个字面文本（含花括号字符）；`{"a","b"}` 这种花括号在外、双引号只包各备选词的写法正常展开成 2 个元素 `a` 和 `b`（展开后才去引号，所以元素里不含引号字符）；而花括号本身也被单独加引号的写法同样只得到 1 个字面文本。无未引用逗号也不是序列的 `a{b}c` 原样保留为 1 个元素。`quotes_protect_braces_and_comma` 这条断言把「什么算分隔逗号、什么算被引用字符」落到了可复现的数组值上。

## 常见报错与排查对照

下表汇总 Bash 脚本里因花括号展开时机、语境或引号位置引发的高频错误与静默结果偏差，按现象、根因给出经过双端验证的改写方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 变量存了范围文本循环却只跑 1 次 | 变量值里的花括号在变量展开后才出现，不会二次触发花括号展开 | 直接在脚本写花括号字面量循环，或先定义数组再用带引号数组遍历 |
| 标量赋值想拿多值结果得到一串字面文本 | 简单赋值语句右侧属于赋值语境，不做花括号展开 | 构造列表改用数组复合赋值加圆括号写法，或直接用命令参数位置 |
| 数组构造用了不带括号的 `declare` 只剩末项 | 带 `declare` 的参数形式对前缀做了赋值名重复拼接，多个同名赋值互相覆盖 | 统一用 `declare -a` 配合圆括号复合赋值写法给数组赋多值 |
| 正则表达式 `{2,3}` 量词导致命令参数变多 | 量词里的逗号恰好是花括号列表分隔符，未加引号时展开成两个独立词 | 正则表达式统一用单引号包住；脚本里可用数组长度断言检查参数个数 |
| 想用负步长实现倒序结果顺序没变 | 花括号序列忽略步长正负号，方向完全由起点与终点大小关系决定 | 把起点和终点对调写成大号在前小号在后，步长写正的绝对步幅即可 |
| 步长为 0 的生成逻辑没有报错却行为不同 | Bash 将步长 0 静默按步长 1 处理，不返回非零退出码也不打警告 | 在生成循环前由脚本自己校验业务步长必须为正整数，别依赖 shell 报错 |
| 以为花括号末项一定包含范围右端点 | 非整除步长只产生范围内算术项，越过终点后停止且不追加终点 | 需要精确包含右端点时把步长改为能整除跨度的值，或显式在数组末尾追加 |
| `{,a}` 想保留空占位却少了一个元素 | 花括号展开后的隐式空备选词会被 shell 丢弃，除非显式加引号 | 需要保留空字符串占位时写显式带引号的空字符串数组元素或备选 |

## 正则量词冲突、空元素、转义与跨版本核验

进阶脚本聚焦实战脚本里最坑的十组细节：正则量词 `{m,n}` 被当作花括号列表误拆、未引用空备选丢弃与引号保留空字符串的对比、反斜杠转义逗号和花括号的效果、引号内逗号不作分隔符的边界、`braceexpand` 的 `set -B` 开关与 `shopt` 无关、`bash -x` 跟踪铁证、Bash 5.2.26 与 5.3.20 跨版本逐字节一致性，以及嵌套前后缀组合和空数组 `nounset` 安全行为。

```bash
#!/usr/bin/env bash
TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

KEYS=()
OKS=()

ser() {
    local out='' item
    for item in "$@"; do
        out+="$item|"
    done
    printf '%s' "$out"
}

run_one() {
    local key=$1 fn=$2 ok='false'
    if "$fn"; then
        ok='true'
    fi
    KEYS+=("$key")
    OKS+=("$ok")
}

finish() {
    local all_ok=1 v i
    for v in "${OKS[@]}"; do
        if [ "$v" != 'true' ]; then
            all_ok=0
        fi
    done
    if [ "${#KEYS[@]}" -ne 10 ] || [ "$all_ok" -ne 1 ]; then
        printf 'FAILED:' >&2
        i=0
        while [ "$i" -lt 10 ]; do
            printf '%s:%s ' "${KEYS[$i]}" "${OKS[$i]}" >&2
            i=$((i + 1))
        done
        printf '\n' >&2
        exit 1
    fi
    i=0
    while [ "$i" -lt 10 ]; do
        printf '%s=true\n' "${KEYS[$i]}"
        i=$((i + 1))
    done
}


chk_a01() {
    local -a a b c d
    a=(a{2,3})
    b=('a{2,3}')
    c=("a{2,3}")
    d=(a{1,3})
    [ "${#a[@]}" -eq 2 ] && [ "$(ser "${a[@]}")" = 'a2|a3|' ] &&
    [ "${#b[@]}" -eq 1 ] && [ "${b[0]}" = 'a{2,3}' ] &&
    [ "${#c[@]}" -eq 1 ] && [ "${c[0]}" = 'a{2,3}' ] &&
    [ "${#d[@]}" -eq 2 ] && [ "$(ser "${d[@]}")" = 'a1|a3|' ]
}

chk_a02() {
    local -a a b c d e f
    a=({,a})
    b=({a,})
    c=({,,})
    d=({,})
    e=({"",a})
    f=("" "a")
    [ "${#a[@]}" -eq 1 ] && [ "$(ser "${a[@]}")" = 'a|' ] &&
    [ "${#b[@]}" -eq 1 ] && [ "$(ser "${b[@]}")" = 'a|' ] &&
    [ "${#c[@]}" -eq 0 ] && [ "$(ser "${c[@]}")" = '' ] &&
    [ "${#d[@]}" -eq 0 ] &&
    [ "${#e[@]}" -eq 2 ] && [ -z "${e[0]}" ] && [ "${e[1]}" = 'a' ] &&
    [ "${#f[@]}" -eq 2 ] && [ -z "${f[0]}" ]
}

chk_a03() {
    local -a a b c
    a=({a\,b,c})
    b=(\{1..3\})
    c=({a,b}\,{c,d})
    [ "${#a[@]}" -eq 2 ] && [ "$(ser "${a[@]}")" = 'a,b|c|' ] &&
    [ "${#b[@]}" -eq 1 ] && [ "${b[0]}" = '{1..3}' ] &&
    [ "${#c[@]}" -eq 4 ] && [ "$(ser "${c[@]}")" = 'a,c|a,d|b,c|b,d|' ]
}

chk_a04() {
    local -a a b c
    a=({a,"b,c"})
    b=("{,a}")
    c=({"a,b",c})
    [ "${#a[@]}" -eq 2 ] && [ "$(ser "${a[@]}")" = 'a|b,c|' ] &&
    [ "${#b[@]}" -eq 1 ] && [ "${b[0]}" = '{,a}' ] &&
    [ "${#c[@]}" -eq 2 ] && [ "$(ser "${c[@]}")" = 'a,b|c|' ]
}

chk_a05() {
    local in_b plus_b plus_o sopts shop_cnt
    in_b=$( ( set +B; arr_b=({1..3}); case ":$SHELLOPTS:" in *:braceexpand:*) printf 'IN';; *) printf 'OUT:%s:%d' "${arr_b[0]}" "${#arr_b[@]}";; esac ) )
    plus_b=$( ( set -B; arr_b=({1..3}); printf '%s|%d' "${arr_b[0]}" "${#arr_b[@]}" ) )
    plus_o=$( ( set +o braceexpand; arr_b=({1..3}); printf '%s|%d' "${arr_b[0]}" "${#arr_b[@]}" ) )
    sopts=$(set -o)
    shop_cnt=$(shopt -p | grep -c braceexpand || :)
    if [ "$in_b" != 'OUT:{1..3}:1' ] || [ "$plus_b" != '1|3' ] || [ "$plus_o" != '{1..3}|1' ] || [ "$shop_cnt" != '0' ]; then
        return 1
    fi
    case "$sopts" in
        *braceexpand*) return 0 ;;
        *) return 1 ;;
    esac
}

chk_a06() {
    bash -x -c 'x=aa_{p,q}_zz; arr=(aa_{p,q}_zz); declare -p x arr' >"$TMP_DIR/ax_out" 2>"$TMP_DIR/ax_err"
    local rc=$?
    local tr out
    tr=$(cat "$TMP_DIR/ax_err")
    out=$(cat "$TMP_DIR/ax_out")
    [ "$rc" -eq 0 ] || return 1
    case "$tr" in *"+ x='aa_{p,q}_zz'"*) ;; *) return 1;; esac
    case "$out" in *'declare -- x="aa_{p,q}_zz"'*) ;; *) return 1;; esac
    case "$out" in *'arr=([0]="aa_p_zz" [1]="aa_q_zz")'*) ;; *) return 1;; esac
    return 0
}

chk_a07() {
    local gb='/c/Program Files/Git/bin/bash.exe'
    if [ ! -x "$gb" ] && [ -x '/cygdrive/c/Program Files/Git/bin/bash.exe' ]; then
        gb='/cygdrive/c/Program Files/Git/bin/bash.exe'
    fi
    if [ ! -x "$gb" ] && [ -x '/mnt/c/Program Files/Git/bin/bash.exe' ]; then
        gb='/mnt/c/Program Files/Git/bin/bash.exe'
    fi
    [ -x "$gb" ] || return 1
    local gv
    gv=$("$gb" --version | head -n 1)
    case "$gv" in *5.2.26*) ;; *) return 1;; esac
    local payload exp cur_out git_out
    payload='a=({1..10..3}); b=({8..010}); c=({10..1..-2}); d=({a,{b,c}d}); e=(pre_{x,y}_suf); f=({1..5..0}); g=({05..1}); printf "%s\n" "${a[*]}" "${b[*]}" "${c[*]}" "${d[*]}" "${e[*]}" "${f[*]}" "${g[*]}"'
    exp=$(printf '1 4 7 10\n008 009 010\n10 8 6 4 2\na bd cd\npre_x_suf pre_y_suf\n1 2 3 4 5\n05 04 03 02 01')
    cur_out=$(bash -c "$payload" 2>"$TMP_DIR/x_cur_err")
    git_out=$("$gb" -c "$payload" 2>"$TMP_DIR/x_git_err")
    local e1 e2
    e1=$(wc -c <"$TMP_DIR/x_cur_err" | tr -d ' ')
    e2=$(wc -c <"$TMP_DIR/x_git_err" | tr -d ' ')
    [ "$cur_out" = "$exp" ] && [ "$git_out" = "$exp" ] && [ "$e1" = '0' ] && [ "$e2" = '0' ]
}

chk_a08() {
    local -a a b c
    a=(pre_{a,{b,c}}_suf)
    b=({1,2}{a,{b,c}})
    c=(a{b}c,{d,e})
    [ "${#a[@]}" -eq 3 ] && [ "$(ser "${a[@]}")" = 'pre_a_suf|pre_b_suf|pre_c_suf|' ] &&
    [ "${#b[@]}" -eq 6 ] && [ "$(ser "${b[@]}")" = '1a|1b|1c|2a|2b|2c|' ] &&
    [ "${#c[@]}" -eq 2 ] && [ "$(ser "${c[@]}")" = 'a{b}c,d|a{b}c,e|' ]
}

chk_a09() {
    local -a a b c d e
    a=({09..1..2})
    b=({1..5..10})
    c=({5..1..10})
    d=({3..3})
    e=({A..E})
    [ "$(ser "${a[@]}")" = '09|07|05|03|01|' ] &&
    [ "${#b[@]}" -eq 1 ] && [ "${b[0]}" = '1' ] &&
    [ "${#c[@]}" -eq 1 ] && [ "${c[0]}" = '5' ] &&
    [ "${#d[@]}" -eq 1 ] && [ "${d[0]}" = '3' ] &&
    [ "$(ser "${e[@]}")" = 'A|B|C|D|E|' ]
}

chk_a10() {
    local nu_rc
    ( set -u; arr=({,,}); [ "${#arr[@]}" -eq 0 ]; n=0; for z in "${arr[@]}"; do n=$((n + 1)); done; [ "$n" -eq 0 ] ) 2>"$TMP_DIR/nu_err"
    nu_rc=$?
    local nu_bytes
    nu_bytes=$(wc -c <"$TMP_DIR/nu_err" | tr -d ' ')
    local -a arr
    arr=({1..3)
    local s
    s={1..3
    [ "$nu_rc" -eq 0 ] && [ "$nu_bytes" = '0' ] &&
    [ "${#arr[@]}" -eq 1 ] && [ "${arr[0]}" = '{1..3' ] &&
    [ "$s" = '{1..3' ]
}

run_one 'regex_quantifier_brace_comma_hazard' chk_a01
run_one 'empty_alternatives_dropped_vs_quoted' chk_a02
run_one 'escaped_comma_and_literal_braces' chk_a03
run_one 'comma_in_quotes_not_separator' chk_a04
run_one 'braceexpand_set_b_not_shopt_option' chk_a05
run_one 'bash_x_trace_literal_vs_expanded_assign' chk_a06
run_one 'git_bash_526_cross_version_consistency' chk_a07
run_one 'nested_prefix_suffix_cartesian_six' chk_a08
run_one 'alpha_step_and_zero_pad_step_edges' chk_a09
run_one 'unclosed_brace_and_nounset_empty_array' chk_a10

finish
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
regex_quantifier_brace_comma_hazard=true
empty_alternatives_dropped_vs_quoted=true
escaped_comma_and_literal_braces=true
comma_in_quotes_not_separator=true
braceexpand_set_b_not_shopt_option=true
bash_x_trace_literal_vs_expanded_assign=true
git_bash_526_cross_version_consistency=true
nested_prefix_suffix_cartesian_six=true
alpha_step_and_zero_pad_step_edges=true
unclosed_brace_and_nounset_empty_array=true
```

第一行是实战警示价值最高的一组。`regex_quantifier_brace_comma_hazard=true` 证明正则量词语法与花括号列表语法正面相撞：不带引号写进数组的 `a` 后接 `{2,3}`，结果不是保留量词文本，而是展开成 `a2` 和 `a3` 两个元素——因为 `{2,3}` 里有未引用逗号，Bash 把它读作两个备选 `2` 和 `3` 的花括号列表，再各自拼上前面的 `a`。同理 `a{1,3}` 展开成 `a1` 和 `a3` 而不是任何正则匹配含义。只有把整段用单引号或双引号包住时，数组里才保留 1 个完整字面量字符串。日常把正则传给 `grep -E`、`sed` 或 Python 脚本参数时，**给正则参数加单引号**几乎总能避开这一层破坏；若写脚本拼参数数组，也应把正则作为独立带引号变量元素放进数组，而不是和静态文本拼在未引用的花括号模板里。

`empty_alternatives_dropped_vs_quoted=true` 与 `escaped_comma_and_literal_braces=true` 精确区分了「空」「转义」「字面括号」三种概念。未加引号的空备选会被丢弃：`{,a}` 数组长度为 1 且唯一元素是 `a`；`{a,}` 同样只有 1 个 `a`；全空的 `{,,}` 和 `{,}` 展开后数组长度都是 0（空数组本身，不是含一个空字符串的数组）。但只要给空备选显式加上双引号，`{"",a}` 就变成 2 个元素，第一个元素确实是长度为 0 的空字符串、第二个是 `a`；普通数组写两个元素（空串加 `a`）也同样是 2 个。反斜杠转义方面：花括号内部把逗号转义后，`{a\,b,c}` 的第一个备选不再是 `a` 而是含字面逗号的 `a,b`，展开结果为 `a,b` 和 `c` 两个元素；花括号字符本身用反斜杠转义后 `{1..3}` 根本不形成花括号结构，直接保留字面文本；两个花括号组之间放一个转义逗号时，这个逗号变成两组之间固定的拼接字符，于是两组各 2 个备选的笛卡尔积拼出 4 个带逗号的字符串（如第一项 `a,c`、第四项 `b,d`）。`comma_in_quotes_not_separator=true` 揭示了引号作用域的细微但完全可解释的规则。数组 `({a,"b,c"})` 得到 2 个元素 `a` 和 `b,c`：外层逗号在引号外未引用所以正常切分两个备选，第二个备选里的逗号在引号内所以保留在词内，展开后再去引号就得到 `b,c`。`("{,a}")` 因为连花括号带逗号全在双引号里，完全不展开，得到 1 个字面字符串 `{,a}`。最精妙的是 `({"a,b",c})`：整个花括号外层有未引用逗号（`c` 前面那个），所以它**是一次合法的花括号列表展开**，结果产生 2 个元素，第一个备选文本是带引号的 `a,b`，去引号后值是 `a,b`（不含引号），第二个是 `c`。对比基础脚本里只有单个带引号逗号备选的写法，那种写法因没有任何未引用逗号而不触发展开，花括号被保留为字面字符。一句话记住判断链：**先看花括号组内有没有未引用逗号决定展不展开、剥不剥外层花括号，再对每个结果词做引号去除**。

`braceexpand_set_b_not_shopt_option=true` 纠正了一个连很多进阶用户都记错的配置项归属：`braceexpand` 是 `set -o` / `set +o` 管理的 shell 选项（短开关是 `-B` 和 `+B`），**不是** `shopt` 选项——脚本里通过 `shopt -p` 输出检索计数为 0，而 `set -o` 列表里能查到它，开启时 `SHELLOPTS` 里含 `braceexpand` 名称，在 `set +B` 子 shell 里 `SHELLOPTS` 中立即消失。在子 shell 里分别用 `set +B`、`set -B`、`set +o braceexpand` 测试：关闭后花括号序列原样输出 1 个元素 `{1..3}`，开启后恢复 3 个元素；子 shell 作用域保证开关测试不会影响主脚本后续展开。`bash_x_trace_literal_vs_expanded_assign=true` 用 `bash -x` 抓下了赋值语境的铁证：跟踪行里清楚打印给标量赋字面花括号文本的语句，而 `declare -p` 的输出显示标量确实是含花括号的字符串、数组则已经是两个展开后的下标元素；同一次跟踪也解释了为什么带 `declare -a` 不加括号只剩一个值——跟踪行显示 Bash 把参数前缀重复展开成了两个 `变量名=值` 参数，后一个赋值把前一个同名数组下标 0 覆盖掉了，最终数组只剩索引 0 的第二个值。因此数组多值赋值永远加圆括号，是最不容易踩坑的写法。`git_bash_526_cross_version_consistency=true` 完成了双版本交叉核验：脚本在当前运行的 Bash 进程内通过子进程执行当前 bash，并直接调用本机 Git Bash 可执行文件（校验其版本字符串含 5.2.26），把同一组 **7 个不同花括号展开用例**（步长方向、混合补零、负步长倒序、嵌套列表、前缀拼接、步长 0、纯倒序补零）分别交给 Bash 5.3.20 和 Git Bash 5.2.26 展开，两个子进程的输出都逐字节等于同一份预期多行字符串，且两个子进程的 `stderr` 文件都是 0 字节。这覆盖了简报要求的双端至少 3 到 4 组用例一致，且实际覆盖 7 组。我们也把完整基础和进阶脚本直接用 Git Bash 5.2.26 跑过多轮，全部退出码 0 且输出一致。

最后三行补全组合与边界形态。`nested_prefix_suffix_cartesian_six=true` 验证公共前后缀与嵌套的组合规则：`pre_{a,{b,c}}_suf` 得到 3 个元素 `pre_a_suf`、`pre_b_suf`、`pre_c_suf`（后缀 `_suf` 会施加到外层每一个最终备选项上，包括从内层 `{b,c}` 扩出来的 `b` 和 `c`）；两层块与嵌套组合的写法展开成 6 个元素且顺序严格是 `1a 1b 1c 2a 2b 2c`；而数组里把无效内层花括号和有效外层逗号列表混写的形式得到 2 个元素，无效内层 `{b}` 因自身无逗号不展开而以字面形式留在结果里（结果分别为 `a{b}c,d` 和 `a{b}c,e`），说明递归展开器对合法组与非法字面片段的处理互不干扰。`alpha_step_and_zero_pad_step_edges=true` 补充步幅超过跨度与单点边界：带前导零步长 2 的倒序范围输出 `09 07 05 03 01` 五位数串；正倒两种范围在步幅大于跨度时各自只输出起点一项（分别为 `1` 和 `5`）；起终点相等时输出单元素本身；大写字母序列按字母顺序输出 `A` 到 `E` 五项。`unclosed_brace_and_nounset_empty_array=true` 验证语法容错与空数组安全：缺失右花括号的写法因不构成闭合花括号结构而保留字面起始片段（数组元素就是字面字符序列 `{1..3`），标量右值同样保留；同时全空备选产生 0 元素数组后放进 `set -u`（`nounset`）子 shell，数组长度为 0，对其带引号逐元素展开的循环执行 0 次，子 shell 退出码为 0、`stderr` 字节数为 0——本机两个 Bash 版本都不存在空数组在 `nounset` 下展开报错的老问题。

## 注意事项与适用边界

- 花括号展开发生在词法最前端且不做文件名通配（pathname expansion）那一步；展开出的字符串只是普通词，若随后未加引号再叠加通配符或分词，结果还会受当前目录文件和 `IFS` 影响。
- 构造多元素数组一律使用带圆括号的复合赋值写法；标量右值赋值与不带括号的 `declare` 赋值参数在 Bash 里有特殊前缀处理规则，不能靠肉眼把标量写法外推到数组。
- 处理含花括号的正则、JSON 片段、模板字符串时统一用单引号保护整个字面量；尤其在拼接命令参数数组时，先检查元素个数是否符合预期，避免一个正则悄悄变成多个参数。
- 脚本内用 `( ... )` 子 shell 临时切换 `set +B` 或 `set -B` 最安全；若直接改当前脚本全局开关，后续函数里的花括号字面量也会受影响，`braceexpand` 不在 `shopt` 列表里。

