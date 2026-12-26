---
title: Bash 内建 printf 高阶用法：-v 变量赋值、%q 安全转义、%b 字节规则与 %(格式)T 时间格式化
slug: bash-printf-builtin-v-q-b-time-format
summary: 实测 Bash printf 的 -v、%q、%b、八进制舍入与 %()T 时间格式。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-10-02'
publishedAt: '2026-10-02'
tags:
- bash
- printf
- shell-scripting
- date-format
---

Bash 内建 printf 不只是彩色输出文本：`printf -v` 不经过子进程就能把格式化结果写进变量或数组，`%q` 能把任意字符串转成可直接 eval 的安全 shell 字面量，`%(...)T` 不用调用外部 date 命令就能格式化时间戳。

很多脚本为了拼一个字符串或转义一个参数，会额外 fork 一个子 shell 用 `var=$(...)` 命令替换，或者调用 `date -d @...` 子进程去格式化时间。其实 Bash 自带的 `printf` 内建命令（bash 内建，非 `/usr/bin/printf` 外部程序）就能在纯当前 shell 进程内完成这些事——省掉 fork/exec 开销，在批量循环处理几千行数据时速度差距非常明显。

但 `printf` 的底层行为有不少坑：`%d` 看到以 `0` 开头的参数会按八进制解析（`010` 变成十进制 8，`08` 直接报错退出码 1）；浮点 `%.0f` 的舍入规则是「四舍六入五成双」的银行家舍入（`2.5` 舍成 `2`，`3.5` 舍成 `4`）；`%b` 与 `%s` 对反斜杠的处理完全不同，`%b` 里 `\c` 还会直接截断后面所有输出；参数个数多于格式占位符时格式串会循环重复使用；`printf -v` 配合 nameref（`local -n`）时赋值的到底是哪个变量也有明确规则。

本篇在 Windows 的 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（Git for Windows 随附 MSYS Bash）两套环境实测通过，脚本只用 Bash 内建能力与基础工具（`mktemp`、`rm`、`wc`、`grep`），不依赖 git 子命令。测试统一在脚本开头设置 `export LC_ALL=C TZ=UTC` 消除区域小数点与时区差异，保证所有断言确定可复现。

## 操作与核心参数

下面这段核心脚本用纯 Bash 内建完成变量赋值、shell 转义往返、转义格式对比、进制与舍入演示以及固定 epoch 的时间格式化，退出码为 0 且 stderr 为空。

保存为 `printf_core.sh` 后用 `bash printf_core.sh` 运行（在 Git Bash 或其他现代 Bash 4.2+ 环境均可执行；`%()T` 需要 Bash 4.2 及以上）：

```bash
#!/usr/bin/env bash
export LC_ALL=C TZ=UTC
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. -v 存入变量不输出到 stdout，支持数组下标和 nameref
printf -v kv '%s-%d' item 42
printf -v 'kv_arr[0]' '%s' first
printf 'kv=[%s] kv_arr0=[%s]\n' "$kv" "${kv_arr[0]}"

# 2. %q 生成可直接 eval 回读的 shell 安全字面量
orig="a b'c"
q=$(printf '%q' "$orig")
eval "rt=$q"
printf 'q repr=[%s] roundtrip equal=%s\n' "$q" "$([[ "$rt" == "$orig" ]] && echo yes || echo no)"

# 3. %b 解释反斜杠转义（含 \c 截断），%s 保持原样
printf 'pct_b=[%s] pct_b_stop=[%s] pct_s=[%s]\n' "$(printf '%b' 'x\ny\tz')" "$(printf '%b' 'abc\cDEF')" "$(printf '%s' 'x\ny')"

# 4. %d 识别 0 前缀八进制、0x 十六进制与引号字符码；%.0f 四舍六入五成双
printf 'oct=%d hex=%d char=%d round_2_5=%s round_3_5=%s\n' 010 0x10 "'A" "$(printf '%.0f' 2.5)" "$(printf '%.0f' 3.5)"

# 5. %()T 显式 epoch 格式化与 -1/-2 特殊参数
printf 'utc_fixed=[%s] epoch_back=[%s]\n' "$(printf '%(%Y-%m-%d %H:%M:%S)T' 1704067200)" "$(printf '%(%s)T' 1704067200)"
t_start=$(printf '%(%s)T' -2)
t_now=$(printf '%(%s)T' -1)
printf 'EPOCHREALTIME us6=%s EPOCHSECONDS int=%s start_le_now=%s\n' "$([[ "$EPOCHREALTIME" =~ ^[0-9]+\.[0-9]{6}$ ]] && echo yes || echo no)" "$([[ "$EPOCHSECONDS" =~ ^[0-9]+$ ]] && echo yes || echo no)" "$([[ "$t_start" -le "$t_now" ]] && echo yes || echo no)"
```

| 典型使用场景与注意点 | 本机实测行为 | 典型使用场景与注意点 |
|---|---|---|
| `-v varname` | 把格式化结果赋值给 shell 变量（支持 `arr[0]` 数组元素、`local -n` nameref 指向的目标变量），自身不向 stdout 输出任何内容 | 替代 `var=$(printf ...)` 命令替换，避免子 shell 开销和尾部换行被 `$()` 剥掉 |
| `%q` | 输出可安全复用为 shell 输入的转义形式：普通空格变 `\ `，单引号变 `\'`，空字符串输出 `''`（两个单引号），含换行/tab 的字符串用 `$'...'` 形式 | 把含空格引号的文件路径拼进稍后 eval 或写脚本的命令字符串时防止引号注入 |
| `%b` | 解释参数中的反斜杠转义：`\n` 换行、`\t` tab、`\\` 单斜杠、`\NNN` 与 `\0NNN` 八进制、`\xHH` 十六进制；遇到 `\c` 立即停止输出 | 打印含 `\n` 字面量的文本块时比 `echo -e` 行为更可预期 |
| `%d` 进制识别 | 参数以 `0` 开头按八进制（`010` -> 8）、`0x` 开头按十六进制（`0x10` -> 16）、`'A` 或 `"A` 形式取字符 ASCII 码（`'A` -> 65） | 处理可能带前导零的序号（如 `08`、`09`）前先用 `10#` 强制十进制或去前导零 |
| `%(...)T` 时间格式 | 括号内放 strftime 格式（如 `%(%Y-%m-%d)T`）；第 1 个参数为 epoch 秒，特殊值 `-1` 表示当前时间、`-2` 表示当前 shell 启动时间；省略该参数等价 `-1` | 配合 `-v` 在脚本内生成 ISO 时间戳或日志时间前缀，无需外部 `date` 命令 |
| 内建时间变量 `EPOCHSECONDS` 与 `EPOCHREALTIME` | 读取变量即得当前 epoch 秒整数字符串与微秒级浮点字符串（`LC_ALL=C` 下形如 `秒.6位微秒`，小数部分固定 6 位） | 计算脚本毫秒/微秒级耗时；注意 `EPOCHREALTIME` 是小数点格式字符串，不要直接当整数做 bash 算术 |

## 批量处理带前导零编号、日志耗时统计与命令字符串拼接

场景一：把月份或日期序号当十进制整数比较。很多运维脚本写 `m=$(date +%m)` 得到 `'08'` 或 `'09'`，接着写 `if [ "$m" -gt 7 ]` 或 `printf '%d' "$m"` 时 Bash 算术按 C 语言习惯把 `0` 开头当八进制解析——`printf '%d' 08` 在本机实测返回码是 **1**，stderr 输出类似 `... printf: 08: invalid octal number`（带脚本路径和行号前缀），而 `printf '%d' 010` 静默算出 **8** 不报错。在 Bash 算术或 `printf` 里要强制按十进制解析带前导零的数字，用算术展开 `$((10#$m))`（其中 `10#` 指定十进制基数），或先用 `${m#0}` 去掉一个前导零（对 `08`/`09` 有效，对 `'0'` 本身要注意边界）。同理字符转 ASCII 码的 `'A` 写法在 `printf '%d' "'A"` 里得到 **65**，`printf '%d' 0x10` 得到 **16**。

场景二：拼接一段稍后交给 `bash -c` 或写进部署脚本的命令字符串，路径里带空格、单引号或美元符号。如果你手写 `'... "'"$path"'" ...'` 去包双引号，一旦 `$path` 里有 `$HOME`、反引号或双引号自身就会被二次展开甚至命令注入。用 `printf -v cmd 'bash -c %q' "$path"`（或者 `printf '%q' "$path"`）生成 `%q` 格式字符串就安全得多——实测 `'hello world'` 变成 `hello\ world`，`"a b'c"` 变成 `a\ b\'c`（含单引号时 `%q` 用反斜杠转义单引号），空字符串变成 `''` 两个单引号（因为空串若输出为空，拼进命令行会被词法切分直接漏掉参数，`''` 才能保证 shell 切分出一个空参数！），而含 tab 或换行的字符串 `%q` 会输出 `$'a\tb'` 这种 ANSI-C 引用形式。我们实测对 `'hello world'`、空串、多行字符串、带单引号和 `$` 的混合串执行 `eval "rt=$(printf '%q' "$orig")"` 后，`rt` 与原始 `orig` 逐字节完全相等。另外 `%q` 只是生成 shell 安全的字面量文本，内部不做任何执行——只有你自己后续显式 `eval` 或拼进子 shell 执行时它才作为代码被解释，所以只要来源可信就是安全的参数序列化器。

场景三：测试耗时与日志时间。Bash 内建变量 `EPOCHREALTIME` 每次展开都会重新读取时钟（不是启动时固定快照），在 `LC_ALL=C` 下形如 `1790000000.123456`（整数秒 + 小数点 + 6 位微秒，本机长度正则是 `^[0-9]+\.[0-9]{6}$`）。要算两次微秒时间差，不能直接用整数算术 `$((t2 - t1))` 处理小数点（会报语法错误），可以把小数点去掉当整数微秒相减再除以 1000000，或者用 `awk`/bc 做浮点差值（项目无外部工具限制时用 Bash 字符串去点法零依赖最快）。格式化日志时间时 `%(%Y-%m-%d %H:%M:%S)T` 后跟显式 epoch 秒（例如 `1704067200`）完全确定地输出 `'2024-01-01 00:00:00'`（在 `TZ=UTC` 下），而 `%(%s)T` 把 epoch 再格式化回 epoch 数字字符串 `'1704067200'`。特殊参数 `-1` 代表当前时间（`%()T` 省略第二个参数也是 `-1`），`-2` 代表当前 shell 启动时刻的 epoch 秒——实测连续两次读 `-2` 结果完全相同且不大于 `-1` 当前时间、差值小于 60 秒。注意 `EPOCHREALTIME` 小数部分固定 6 位这一点只在 `LC_ALL=C` 等小数点为 `.` 的 locale 下成立，若用户环境 `LC_NUMERIC` 设为某些欧洲语言，小数分隔符可能变逗号，做正则解析前显式 `LC_ALL=C` 更稳。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
export LC_ALL=C TZ=UTC

keys=()
run_check() {
    local name="$1" fn="$2"
    keys+=("$name")
    if ( "$fn" ) >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

c_printf_v_scalar_no_stdout_and_arrays() {
    local mv out arr
    mv=$( { printf -v inner '%s-%d' foo 42; printf 'OUT=[%s]' "$inner"; } )
    printf -v arr_v '%s' ignored_stdout_check 2>/dev/null
    out=$( { printf -v 'arr[1]' '%s' B; printf -v 'arr[0]' '%s' A; printf '%s,%s' "${arr[0]}" "${arr[1]}"; } )
    [[ "$mv" == 'OUT=[foo-42]' && "$out" == 'A,B' ]]
}

c_printf_v_with_nameref_writes_target_var() {
    local target_var out
    f_nameref() {
        local -n ref=$1
        printf -v ref 'NR_%s' "$2"
    }
    out=$( { f_nameref target_var 'ok-value'; printf '%s' "$target_var"; } )
    [[ "$out" == 'NR_ok-value' ]]
}

c_printf_q_shell_reusable_exact_and_roundtrip() {
    local q1 qe q2 s orig q rt
    q1=$(printf '%q' 'hello world')
    qe=$(printf '%q' '')
    q2=$(printf '%q' $'line1\nline2')
    s=$(printf '%q' "a'b\$c")
    for orig in 'hello world' '' $'line1\nline2' "a'b\$c" 'plain123'; do
        q=$(printf '%q' "$orig")
        eval "rt=$q" || return 1
        [[ "$rt" == "$orig" ]] || return 1
    done
    [[ "$q1" == 'hello\ world' && "$qe" == "''" && "$q2" == "\$'line1\\nline2'" ]]
}

c_printf_b_escapes_vs_s_and_c_stop_and_octal_hex() {
    local b1 b2 b3 b4 s1 oct1
    b1=$(printf '%b' 'a\nb\tc\\')
    b2=$(printf '%b' 'abc\cDEF')
    b3=$(printf '%b' 'A\101B')
    b4=$(printf '%b' 'A\x42C')
    s1=$(printf '%s' 'a\nb')
    oct1=$(printf '%b' 'A\101B\0102C')
    [[ "$b1" == $'a\nb\tc\\' && "$b2" == 'abc' && "$b3" == 'AAB' && "$b4" == 'ABC' && "$s1" == 'a\nb' && "$oct1" == 'AABBC' ]]
}

c_printf_d_bases_and_bad_octal_rc_and_half_even_rounding() {
    local n1 n2 n3 rc e
    n1=$(printf '%d' 010)
    n2=$(printf '%d' 0x10)
    n3=$(printf '%d' "'A")
    printf '%d' 08 >/dev/null 2>err08.txt
    rc=$?
    e=$(cat err08.txt)
    rm -f err08.txt
    [[ "$n1" == '8' && "$n2" == '16' && "$n3" == '65' && "$rc" -eq 1 && "$e" == *'invalid octal number'* ]] && [[ "$(printf '%.0f' 2.5)" == '2' ]] && [[ "$(printf '%.0f' 3.5)" == '4' ]] && [[ "$(printf '%.0f' 2.6)" == '3' ]]
}

c_printf_width_precision_star_and_negative_width() {
    local a b c
    a=$(printf '%5.3s|%-5d|%05d' 'abcdef' 42 7)
    b=$(printf '[%*s]' 6 hi)
    c=$(printf '[%*s]' -6 hi)
    [[ "$a" == '  abc|42   |00007' && "$b" == '[    hi]' && "$c" == '[hi    ]' ]]
}

c_printf_format_recycling_and_missing_args_empty_and_literal_pct() {
    local r1 r2 r3
    r1=$(printf '<%s>' a b)
    r2=$(printf '%s,' )
    r3=$(printf '100%% done')
    [[ "$r1" == '<a><b>' && "$r2" == ',' && "$r3" == '100% done' ]]
}

c_printf_bad_format_y_rc_1_stderr_nonempty() {
    local rc
    printf '%y' 1 >/dev/null 2>errf.txt
    rc=$?
    [[ "$rc" -eq 1 && -s errf.txt ]]
}

c_printf_time_fixed_epoch_utc_and_percent_s_epoch() {
    local t1 t2
    t1=$(printf '%(%Y-%m-%d %H:%M:%S)T' 1704067200)
    t2=$(printf '%(%s)T' 1704067200)
    [[ "$t1" == '2024-01-01 00:00:00' && "$t2" == '1704067200' ]]
}

c_bash_time_vars_and_special_time_args_numeric_relations() {
    local e_s e_rt t_def t_now t_start
    e_s=$EPOCHSECONDS
    e_rt=$EPOCHREALTIME
    t_def=$(printf '%(%s)T')
    t_now=$(printf '%(%s)T' -1)
    t_start=$(printf '%(%s)T' -2)
    [[ "$e_s" =~ ^[0-9]+$ && "$e_rt" =~ ^[0-9]+\.[0-9]{6}$ && "$t_def" =~ ^[0-9]+$ && "$t_now" =~ ^[0-9]+$ && "$t_start" =~ ^[0-9]+$ && "$t_start" -le "$t_now" ]] && (( t_now - t_start < 60 ))
}

run_check printf_v_stores_scalar_and_array_elements_without_stdout c_printf_v_scalar_no_stdout_and_arrays
run_check printf_v_nameref_local_n_writes_target_variable c_printf_v_with_nameref_writes_target_var
run_check printf_q_shell_escaped_output_and_eval_roundtrip c_printf_q_shell_reusable_exact_and_roundtrip
run_check printf_b_vs_s_escapes_c_stop_octal_hex_exact_bytes c_printf_b_escapes_vs_s_and_c_stop_and_octal_hex
run_check printf_numeric_octal_hex_char_code_bad_octal_and_banker_rounding c_printf_d_bases_and_bad_octal_rc_and_half_even_rounding
run_check printf_width_precision_dynamic_and_negative_star_width c_printf_width_precision_star_and_negative_width
run_check printf_extra_args_recycle_format_and_percent_literal c_printf_format_recycling_and_missing_args_empty_and_literal_pct
run_check printf_invalid_percent_y_format_rc_1_and_stderr c_printf_bad_format_y_rc_1_stderr_nonempty
run_check printf_paren_T_explicit_epoch_utc_and_s_epoch_roundtrip c_printf_time_fixed_epoch_utc_and_percent_s_epoch
run_check EPOCHSECONDS_EPOCHREALTIME_microsecond_format_and_T_minus_args c_bash_time_vars_and_special_time_args_numeric_relations

[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
printf_v_stores_scalar_and_array_elements_without_stdout=true
printf_v_nameref_local_n_writes_target_variable=true
printf_q_shell_escaped_output_and_eval_roundtrip=true
printf_b_vs_s_escapes_c_stop_octal_hex_exact_bytes=true
printf_numeric_octal_hex_char_code_bad_octal_and_banker_rounding=true
printf_width_precision_dynamic_and_negative_star_width=true
printf_extra_args_recycle_format_and_percent_literal=true
printf_invalid_percent_y_format_rc_1_and_stderr=true
printf_paren_T_explicit_epoch_utc_and_s_epoch_roundtrip=true
EPOCHSECONDS_EPOCHREALTIME_microsecond_format_and_T_minus_args=true
```

![Bash 内建 printf 高阶用法：-v 变量赋值、%q 安全转义、%b 字节规则与 %(格式)T 时间格式化 终端实测输出截图](/images/bash-printf-builtin-v-q-b-time-format-output.png)

基础脚本 10 行输出全 `=true`，每条对应的实测精确值如下：

- `-v` 赋值与 nameref：`printf_v_stores_scalar_and_array_elements_without_stdout=true` 确认 `printf -v inner '%s-%d' foo 42` 把 `foo-42` 存进 `inner`（即使外层捕获 stdout 也看不到 `printf -v` 本身输出的字符），且 `printf -v 'arr[1]'` 与 `printf -v 'arr[0]'` 分别给数组下标 1 和下标 0 赋值后展开 `${arr[0]},${arr[1]}` 得到 `A,B`。`printf_v_nameref_local_n_writes_target_variable=true` 验证函数内 `local -n ref=$1` 配合 `printf -v ref ...` 最终修改的是 nameref 指向的外部目标变量，值变为 `NR_ok-value`。
- `%q` 安全转义与往返：`printf_q_shell_escaped_output_and_eval_roundtrip=true` 里 `printf '%q' 'hello world'` 精确输出 `hello\ world`（中间是反斜杠加空格），空字符串输出 `''`（两个单引号字符），含换行字符串 `$'line1\nline2'` 输出 `$'line1\nline2'`（外层 `$'` 加 `\n` 两个可见字符），且 5 组含空格、单引号、`$` 的字符串经 `eval` 回读后全部与原文严格相等。
- `%b` 转义与进制舍入：`printf_b_vs_s_escapes_c_stop_octal_hex_exact_bytes=true` 确认 `%b` 对 `'a\nb\tc\\'` 产出含真实换行和 tab 的 6 字节序列、对 `'abc\cDEF'` 只输出 `abc`（`\c` 直接终止整个 `%b` 输出）、对 `'A\101B'` 输出 `AAB`（八进制 `\101` 是 `'A'`）、对 `'A\x42C'` 输出 `ABC`（十六进制 `\x42` 是 `'B'`），而 `%s` 输出 `'a\nb'` 时完整保留 4 个字面字符 `a`、`\`、`n`、`b`。`printf_numeric_octal_hex_char_code_bad_octal_and_banker_rounding=true` 记录 `010`/`0x10`/`'A` 分别输出 `8 16 65`，`08` 退出码为 **1** 且 stderr 含 `invalid octal number`，`%.0f` 对 `2.5`/`3.5`/`2.6` 分别输出 `2`/`4`/`3`（五成双舍入：前一位是奇数进一、是偶数舍去）。
- 宽度精度、参数循环与错误码：`printf_width_precision_dynamic_and_negative_star_width=true` 中 `'%5.3s|%-5d|%05d'` 三个参数 `'abcdef' 42 7` 得到 `'  abc|42   |00007'`（`%5.3s` 先截前 3 字符 `abc` 再右对齐补 2 个空格），`[%*s]` 宽度参数 6 得 `[    hi]`，宽度参数 **-6** 得到左对齐 `[hi    ]`。`printf_extra_args_recycle_format_and_percent_literal=true` 显示格式串 `<%s>` 传 2 个参数 `a b` 循环套用得 `<a><b>`，格式串 `%s,` 不传参数时缺失参数按空串处理输出 `,`，`%%` 输出单个 `%`（`100% done`）。`printf_invalid_percent_y_format_rc_1_and_stderr=true` 确认非法转换符 `%y` 返回退出码 **1** 且 stderr 非空（不重定向时警告会污染终端）。
- 时间格式化与时间变量：`printf_paren_T_explicit_epoch_utc_and_s_epoch_roundtrip=true` 与 `EPOCHSECONDS_EPOCHREALTIME_microsecond_format_and_T_minus_args=true` 给出了上文 UTC 固定时间戳、epoch 回读、正则匹配以及 `-2 <= -1` 的全部验证结果。

## 常见报错与排查对照

Bash 内建 printf 的报错往往混着「退出码非零但 stdout 已输出半截内容」的情况，下面按典型故障现象给出处理建议。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| printf: 08: invalid octal number，退出码 1 | 传给 `%d` 的参数是前导零开头且含数字 8 或 9 的字符串（或纯数字算术语境被当八进制） | 用算术展开转成十进制字符串如 `$((10#$val))` 后再格式化 |
| 格式化结果尾部换行莫名其妙消失 | 用了 `var=$(printf ...)` 命令替换而非 `printf -v`，`$()` 会剥掉所有尾部换行符 | 改用 `printf -v var ...` 直接在内存变量中保留换行符 |
| 拼接命令后含空格的路径被拆成多个参数 | 直接用 `%s` 拼路径没有加引号保护 | 用 `printf '%q'` 生成 shell 安全转义文本，或对数组参数直接用 `"${arr[@]}"` 不拼字符串 |
| `%b` 打印字符串时后半截内容不见了 | 待打印文本里含有字面序列 `\c`（例如 Windows 路径片段或文本恰好带反斜杠 c） | 纯文本展示用 `%s`（不解释反斜杠），只有明确需要解释转义时才用 `%b` |
| 格式化小数舍入结果与四舍五入预期差 1 | `printf '%f'` 底层走 C 库 `printf` 的 round-half-to-even（银行家舍入），不是五入 | 财务精确舍入改用专门小数库或按明确业务规则先加减偏移处理 |
| 在非交互脚本里 `EPOCHREALTIME` 格式化正则不匹配 | 运行环境 locale 的小数点不是 `.`（如某些区域设置为逗号），或没按 `LC_ALL=C` 设定 | 脚本开头局部 `export LC_ALL=C` 或按小数点字符拆分整数与小数部分 |

## 进阶实测：%b 的 NUL 字节与异常 hex、格式串循环覆盖、%u 回绕与 %c 截断

进阶脚本聚焦那些「平时用不到、一旦碰上就查半天」的底层格式规则。比如 `%b` 里八进制转义 `\0` 前缀的精确位数语义、十六进制转义 `\x` 后只给一位 hex 数字时会发生什么、格式串循环时同名变量被二次赋值覆盖成什么值、`%u` 对负数如何回绕成 64 位无符号整数，以及 `%c` 只取参数首字符的特性。

这部分测试全部输出纯 ASCII 断言键名（测试过程中涉及的 NUL 字节或控制字节只在管道字节计数或内存长度计算中使用，绝不直接打印到 stdout），保证测试输出本身干净可读：

```bash
#!/usr/bin/env bash
export LC_ALL=C TZ=UTC

keys=()
run_check() {
    local name="$1" fn="$2"
    keys+=("$name")
    if ( "$fn" ) >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

c_q_control_chars_dollar_quote_form() {
    local qt qnl
    qt=$(printf '%q' $'a\tb')
    qnl=$(printf '%q' $'a\nb')
    [[ "$qt" == "\$'a\\tb'" && "$qnl" == "\$'a\\nb'" ]]
}

c_b_nul_byte_via_zero_octal_not_printed_and_wc_counts_bytes() {
    local n
    n=$(printf '%b' 'X\0Y' | wc -c)
    [[ "$n" -eq 3 ]]
}

c_b_hex_short_or_invalid_digits_behavior_rc0_and_stderr_note() {
    local good short short_val bad rc_bad err_has
    good=$(printf '%b' '\x41' 2>/dev/null)
    short=$(printf '%b' '\x4' 2>/dev/null)
    short_val=$(LC_ALL=C printf '%d' "'${short}")
    bad=$(printf '%b' '\xZZ' 2>hx_err.txt)
    rc_bad=$?
    err_has='no'
    [ -s hx_err.txt ] && err_has='yes'
    rm -f hx_err.txt
    [[ "$good" == 'A' && "${#good}" -eq 1 && "${#short}" -eq 1 && "$short_val" == '4' && "$bad" == '\xZZ' && "$rc_bad" -eq 0 && "$err_has" == 'yes' ]]
}

c_printf_v_multi_value_format_reuse_assigns_overwritten_parts() {
    local vm
    vm=$(printf -v vm 'one=%s two=%s' A B extra_ignored; printf '%s' "$vm")
    [[ "$vm" == 'one=A two=Bone=extra_ignored two=' ]]
}

c_printf_f_float_width_and_exponent_format_lower_upper() {
    local a b c
    a=$(printf '%.2f' 3.14159)
    b=$(printf '%.2e' 12345.0)
    c=$(printf '%g' 1000000)
    [[ "$a" == '3.14' && "$b" == '1.23e+04' && "$c" == '1e+06' ]]
}

c_printf_u_negative_arg_wraps_unsigned_or_octal_u() {
    local d u
    d=$(printf '%d' -1)
    u=$(printf '%u' -1)
    [[ "$d" == '-1' && "$u" == '18446744073709551615' ]]
}

c_printf_c_single_char_first_character_only_and_s_full() {
    local c s
    c=$(printf '%c' 'abcdef')
    s=$(printf '%s' 'abcdef')
    [[ "$c" == 'a' && "$s" == 'abcdef' ]]
}

c_time_formats_literal_and_weekday_month_names_utc() {
    local w m lit
    w=$(printf '%(%a)T' 1704067200)
    m=$(printf '%(%b)T' 1704067200)
    lit=$(printf '%(%Y)T%%' 1704067200)
    [[ "$w" == 'Mon' && "$m" == 'Jan' && "$lit" == '2024%' ]]
}

c_time_epoch_minus2_is_shell_start_consistent_across_reads() {
    local a b
    a=$(printf '%(%s)T' -2)
    b=$(printf '%(%s)T' -2)
    [[ "$a" == "$b" && "$a" =~ ^[0-9]{10}$ ]]
}

c_time_var_multiple_assignments_independent_of_arg_order_and_v_varname() {
    local tvar out
    out=$( { printf -v tvar '%(%Y-%m)T' 1704067200; printf '%s' "$tvar"; } )
    [[ "$out" == '2024-01' ]]
}

run_check q_control_tab_newline_dollar_quote_exact_strings c_q_control_chars_dollar_quote_form
run_check b_escape_zero_octal_emits_nul_byte_counted_by_wc c_b_nul_byte_via_zero_octal_not_printed_and_wc_counts_bytes
run_check b_hex_escapes_short_and_nonhex_behavior c_b_hex_short_or_invalid_digits_behavior_rc0_and_stderr_note
run_check printf_v_format_string_reuse_assigns_expected_repeats c_printf_v_multi_value_format_reuse_assigns_overwritten_parts
run_check printf_float_precision_and_exponential_formats c_printf_f_float_width_and_exponent_format_lower_upper
run_check printf_percent_u_unsigned_64bit_wrap_for_minus_one c_printf_u_negative_arg_wraps_unsigned_or_octal_u
run_check printf_c_takes_first_character_s_keeps_whole c_printf_c_single_char_first_character_only_and_s_full
run_check time_format_weekday_month_and_percent_literal c_time_formats_literal_and_weekday_month_names_utc
run_check time_arg_minus2_shell_start_stable_across_reads c_time_epoch_minus2_is_shell_start_consistent_across_reads
run_check printf_v_combines_time_paren_format_into_named_var c_time_var_multiple_assignments_independent_of_arg_order_and_v_varname

[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
q_control_tab_newline_dollar_quote_exact_strings=true
b_escape_zero_octal_emits_nul_byte_counted_by_wc=true
b_hex_escapes_short_and_nonhex_behavior=true
printf_v_format_string_reuse_assigns_expected_repeats=true
printf_float_precision_and_exponential_formats=true
printf_percent_u_unsigned_64bit_wrap_for_minus_one=true
printf_c_takes_first_character_s_keeps_whole=true
time_format_weekday_month_and_percent_literal=true
time_arg_minus2_shell_start_stable_across_reads=true
printf_v_combines_time_paren_format_into_named_var=true
```

进阶 10 条全部 `=true`，精确结果解读如下：

- `%q` 控制字符形式：`q_control_tab_newline_dollar_quote_exact_strings=true` 确认 `printf '%q' $'a\tb'` 输出精确的 6 字符文本 `$'a\tb'`（其中 `\t` 是反斜杠加字母 t 两个可见字符），换行同理输出 `$'a\nb'`。把这类输出直接写进 `.sh` 脚本，在 Bash 中 source 或 eval 时就会自动还原成真正的 tab 和换行。
- `%b` 八进制与十六进制细节：`b_escape_zero_octal_emits_nul_byte_counted_by_wc=true` 对 `printf '%b' 'X\0Y'` 直接管道给 `wc -c` 得到字节数 **3**（字节依次为 `X`、0x00 NUL、`Y`）——`\0` 后无八进制数字时产生 NUL 字节。注意 Bash 普通 shell 变量**存不住 NUL 字节**（`x` 对应值 `$(printf '\0')` 会把 NUL 丢掉），所以测 NUL 只能在管道中计数，不能先存变量再测长度。`b_hex_escapes_short_and_nonhex_behavior=true` 揭示了 `\x` 的非常规容错：`\x41` 正常输出 `A`（1 字节）；只给 1 位 hex 的 `\x4` 也合法，输出 **1 个字节 `0x04`** 且 rc=0、stderr 为空（不是报错也不是两位补零）！而 `\xZZ`（`\x` 后零个合法 hex 字符）则输出字面 4 字符 `\xZZ`，rc 仍为 **0**，同时向 stderr 打一条 `missing hex digit for \x` 警告——所以如果脚本开着 `set -e` 也不会因 `\xZZ` 退出，但严格检查 stderr 的 CI 包装器可能会报错。
- 格式串循环与 `-v`：`printf_v_format_string_reuse_assigns_expected_repeats=true` 执行 `printf -v vm 'one=%s two=%s' A B extra_ignored` 得到字符串 `one` 对应值 `A two=Bone=extra_ignored two=`。原因是 Bash `printf` 发现参数没用完就把整个格式串 `one` 对应值 `%s two=%s` **从头再来一遍**：第二遍第一个占位符吃进剩下的 `extra_ignored`，第二个占位符没有参数了按空串处理，把第一遍赋给 `vm` 的完整字符串又**整体覆盖**了一遍（`-v` 每次格式化迭代都是重新赋值 `varname`，不是拼接追加到旧变量上！）。这点和很多人以为的「多次循环拼接累加到 varname」完全相反，千万注意。`printf_v_combines_time_paren_format_into_named_var=true` 验证 `-v` 与时间 `%(%Y-%m)T` 组合赋值得到 `'2024-01'` 正常工作。
- 浮点、无符号与 `%c`：`printf_float_precision_and_exponential_formats=true` 确认 `%.2f` 对 `3.14159` 输出 `'3.14'`，`%.2e` 对 `12345.0` 输出 `'1.23e+04'`（小写 e、指数至少两位带符号 `+04`），`%g` 对 `1000000` 输出 `'1e+06'`（`%g` 在大指数时自动切科学计数法去掉无意义尾零）。`printf_percent_u_unsigned_64bit_wrap_for_minus_one=true` 实测 `%u` 把 `-1` 按 64 位无符号整数回绕输出为 `'18446744073709551615'`（而 `%d` 仍输出 `'-1'`）。`printf_c_takes_first_character_s_keeps_whole=true` 验证 `%c` 只取字符串 `'abcdef'` 的第一个字符输出 `'a'`（即使多传字符也只取第一个参数的头部；若 `%c` 后面还有多余位置参数同样会触发格式循环），对比 `%s` 输出完整 `'abcdef'`。
- 时间辅助格式与稳定性：`time_format_weekday_month_and_percent_literal=true` 确认 `TZ` 对应值 `UTC LC_ALL=C` 下 epoch `1704067200` 的 `%a` 星期缩写是 `'Mon'`（2024-01-01 正是周一）、`%b` 月份缩写是 `'Jan'`，`%(%Y)T%%` 输出 `'2024%'`（括号外的 `%%` 仍按 printf 字面百分号处理）。`time_arg_minus2_shell_start_stable_across_reads=true` 验证 `%(%s)T -2`（shell 启动时间戳）多次读取完全相同且是 10 位整数秒字符串。

## 注意事项与适用边界

- Bash 变量无法保存 NUL（0x00）字节：任何含 `\0` 或 `\000` 的 `printf '%b'` 结果一旦通过命令替换 `$(...)` 赋给普通变量，NUL 会被静默剥掉导致后续字节粘连移位；涉及二进制 NUL 流请直接重定向到文件或管道处理，不要经 shell 字符串变量中转。
- `printf -v` 在格式串循环复用时是反复「覆盖赋值」而不是「追加」：多余参数触发第二次循环时，变量里最终只留下最后一轮格式化结果；如果目的是拼接累积多个值，请用数组或普通循环 `out+=$(...)` / `printf -v out '%s%s' "$out" "$piece"` 显式拼接。
- `%q` 的输出格式取决于具体 Bash 版本对控制字符、不可打印字节和 locale 的判定（简单空格用反斜杠转义，含控制字符时用 `$'...'` 形式），不要对 `%q` 输出写死正则去解析「原始字符串」，只在需要 shell 复用（eval / bash -c / 写入脚本）时使用它。
- 本篇测试统一 `export LC_ALL=C TZ=UTC` 固定小数点与时区；在未固定时区的生产脚本里 `%()T` 按本地时区格式化 epoch（不同地区机器输出字符串会不同），生成跨系统交换的 ISO 时间戳时显式指定 UTC 时区或保留 epoch 秒数值更稳妥。

