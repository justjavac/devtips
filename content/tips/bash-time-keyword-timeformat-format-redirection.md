---
title: Bash time 保留字与 TIMEFORMAT 格式、重定向实测
slug: bash-time-keyword-timeformat-format-redirection
summary: time 是保留字而非内建命令，计时走 stderr，捕获要用花括号组重定向。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-13'
publishedAt: '2026-08-13'
tags:
- bash
- time
- timeformat
- redirection
---

Bash 的 `time` 是词法阶段的 shell 保留字（keyword）而不是普通内建命令，它按 `TIMEFORMAT` 把计时报告写到标准错误流，理解它的保留字识别条件、占位符语法和重定向归属规则，才能稳定拿到计时数据而不丢报告或改变被测脚本行为。

先明确全篇最核心的词法事实：运行 `type -t time` 输出的是 `keyword`，`type time` 输出精确文本 `time is a shell keyword`。这意味着 `time` 不是外部 `/usr/bin/time` 那样的独立可执行程序，也不是像 `cd`、`printf` 那样的 shell builtin。正因为它是语法保留字，才会出现一连串反直觉现象：给 `time` 加引号、用反斜杠转义成 `\time` 或用变量展开 `$tv` 间接拼出 `time`，都会让它丢掉保留字身份退化成普通命令名去 PATH 查找；定义 `time()` 括号函数是语法错误，而 `function time` 却能通过语法检查；别名 `alias time` 还能直接遮蔽计时保留字。把这些现象串到「保留字只在词法读入未加引号的命令起始词时识别」这一条主线上，就不再需要死记硬背。

第二个工程重灾区是计时输出的重定向归属。无数人在终端或脚本里写 `time ./run.sh 2>timing.log`，随后打开 `timing.log` 发现文件是 0 字节，计时报告却照样刷在终端屏幕上。原因并不是 Bash 忽略了重定向，而是写在命令尾部的 `2>timing.log` 只作用于被计时命令自身的 stderr；计时器是在命令跑完后由外层 shell 打印报告的。要捕获计时，必须把整段写成 `{ time ./run.sh; } 2>timing.log`，用花括号命令组把计时结构和重定向包在一起。同理，裸写 `time >o 2>e`（后面没有任何命令）时两个文件都会建成 0 字节，计时照样走到外层 stderr。

第三个容易混淆的点是 `TIMEFORMAT` 的格式规则既不是 `printf` 格式串，也不是所有版本都一样：双百分号 `%%` 会转成一个字面百分号，但反斜杠加字母 `n` 的两字符序列不会被转义成换行（想多行必须在变量值里放真实换行符）；精度上限在 Bash 5.3 是 6 位小数而在 5.2 只有 3 位，写两位精度 `%10R` 属于非法格式字符（不过被计时命令照样正常执行并保留 stdout）；`time -p` 则完全忽略 `TIMEFORMAT` 固定输出 POSIX 三行格式。本文所有计时测试都在 Bash 5.3.20 与 Git Bash 5.2.26 双端各跑通，并且严格只用固定字面标签或数字位归一化骨架做断言，不把任何真实耗时数字打印出来。若你想格式化的是墙钟日历时间而非命令耗时，那属于 Bash `printf` 时间格式化主题的范畴，不在本篇展开。

## 操作与核心参数

下面这段 Bash 代码既能在 Bash 5.3.20 运行，也能在 Git Bash 5.2.26 直接运行。脚本在开头用 `mktemp` 建临时目录并通过 `trap` 在退出时清理，全程把每组 `time` 测试的 stderr 用花括号组或子脚本外层重定向接住，保证外层标准错误严格为空。它演示六个场景：固定字面 `TIMEFORMAT` 分流、`TIMEFORMAT` 空串零字节抑制、`%P` 配 `%%` 生成单个尾置百分号、`time cmd 2>文件` 计时绕过的反例、忽略自定义格式的 `time -p` 三行键名，以及 `%%` 转义成单个百分号。

终端输出固定为六行以 `core_` 开头的英文标签，绝不打印真实耗时数字。每个标签之前都有对应的条件检查，只要文件字节、行数、标签顺序或字符串形状不符脚本立即以非零状态退出；连续多次或跨 Bash 版本运行时，这六行标签逐字节相同。

```bash
set +e
orig="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig" 2>/dev/null; rm -rf "$tmp" 2>/dev/null' EXIT
cd "$tmp" || exit 1
TIMEFORMAT='CORE_FIXED_TF'
out="$({ time printf 'CMD_LINE\n'; } 2>e_lit)"
[[ "$out" == 'CMD_LINE' && "$(<e_lit)" == 'CORE_FIXED_TF' ]] || exit 1
printf 'core_literal_split_ok\n'
TIMEFORMAT=''
{ time : >/dev/null; } 2>e_empty
[[ ! -s e_empty ]] || exit 1
printf 'core_empty_tf_silent_ok\n'
TIMEFORMAT='CPU=%P%%'
{ time ( for ((i=0;i<20000;i++)); do ((x=i*i)); done ); } >/dev/null 2>e_cpu
cpu="$(<e_cpu)"
[[ "$cpu" =~ ^CPU=[0-9]+\.[0-9]+%$ ]] || exit 1
printf 'core_cpu_percent_format_ok\n'
cat > bare.sh <<'EOF'
TIMEFORMAT='CORE_BARE_TF'
time printf 'B_OUT\n' 2>e_cmd
EOF
so_b="$("$BASH" bare.sh 2>e_parent)"
[[ "$so_b" == 'B_OUT' && ! -s e_cmd && "$(<e_parent)" == 'CORE_BARE_TF' ]] || exit 1
printf 'core_bare_redir_bypass_ok\n'
TIMEFORMAT='CORE_P_IGNORED'
{ time -p : >/dev/null; } 2>e_p
mapfile -t pl < e_p
[[ "${#pl[@]}" -eq 3 && "${pl[0]%% *}" == 'real' && "${pl[1]%% *}" == 'user' && "${pl[2]%% *}" == 'sys' && "${pl[*]}" != *CORE_P_IGNORED* ]] || exit 1
printf 'core_posix_p_three_keys_ok\n'
TIMEFORMAT='PCT_TF=%%'
{ time : >/dev/null; } 2>e_pct
[[ "$(<e_pct)" == 'PCT_TF=%' ]] || exit 1
printf 'core_double_percent_escape_ok\n'
```

| 本机双端实测行为 | 作用与书写位置 | 本机双端实测行为 |
|---|---|---|
| `TIMEFORMAT`（未设置） | 默认计时格式变量，使用 `unset TIMEFORMAT` 恢复默认 | stderr 输出 4 行：第 1 行空行，随后 real、user、sys 三行用 Tab 分隔长格式时间 |
| `TIMEFORMAT` 设为 `''` | 变量已设置但值为空字符串（`-v` 判断为已设置） | 完全抑制计时输出，stderr 为 0 字节且不留空行，命令照常执行 |
| `%R`、`%U`、`%S` 与 `l` 修饰 | 默认秒数浮点格式；字母 `l` 开启带分秒单位的长格式 | 不带 `l` 默认形如 3 位小数秒数；`%lR` 等长格式带 `m` 与 `s` 后缀 |
| 精度数字 `p`（`0`–`9`） | 写在 `%` 后、`l` 与格式字母前的单个数字，控制小数位数 | `%0R` 无小数点；`p=0` 到 `3` 两端一致，4 到 6 位上限在 5.3 有效、5.2 仍停留 3 位 |
| `%P` 与 `%%` | CPU 占用百分比占位符与字面百分号转义 | `%P` 只产浮点数字不带 `%` 尾缀；`%%` 输出一个 `%`，`CPU=%P%%` 实测尾部只有一个 `%` |
| `time -p` | POSIX 计时选项，跟在 `time` 后作为第一个词 | 完全忽略 `TIMEFORMAT`（含空串设置），固定输出空格分隔的 real、user、sys 三行 |
| `{ time cmd; } 2>file` | 用花括号组把 `time` 整体包住再在组尾重定向 stderr | 计时完整进 `file` 且不外泄到外层 stderr；命令自身 stdout 默认不受影响 |
| `time` 位于管道最前 | 对整条 pipeline 计时，写在整个管道命令链的开头 | 只输出一份计时报告；写到 管道符 后面的中段 `time` 会退化成普通命令查找 |

## 脚本采集基准耗时却抓不到计时日志

在性能对比或 CI 基准脚本里，经常要把一组命令的耗时追加到构建产物目录下的 `timing.log`，同时让命令自身的业务输出继续打印到标准输出供后续步骤消费。最典型的失败写法是 `time ./bench.sh 2>timing.log`：跑完一看日志文件确实被创建出来了，但字节数是 0，终端上却照样出现了 `real`、`user`、`sys` 三行计时。更隐蔽的是有人把 `time` 写进管道中段，比如 `producer | time consumer`，语法检查 `bash -n` 居然能通过（返回码 0），跑起来却报 `time: command not found` 返回 127，排查半天怀疑是不是 PATH 坏了。

用本文实测结论改写法只需动结构，不用动被测命令：计时整条命令并只把计时报告写入文件，写成 `{ time ./bench.sh; } 2>timing.log`——花括号组把 `time` 关键字和内部命令包成一个整体命令单元，组尾的 `2>` 重定向的是这个组的 stderr，而计时报告正好走这个 stderr 通道，所以 `timing.log` 里会完整落下计时文本，外层 stderr 0 字节泄漏，被测命令的 stdout 依然照常输出。如果还想把命令自身的错误日志和计时一起收进文件，可在组内先对命令单独处理 stderr，或按需要调整组内重定向顺序，原则是不要指望挂在 `time cmd` 尾部的那一个 `2>` 去截住计时器。

如果既想要计时又不想污染标准错误（例如 CI 日志平台只解析非零 stderr 判告警），最干净的办法就是在临时作用域里把 `TIMEFORMAT` 设为 `''`。实测设为空字符串后计时 stderr 文件是精确的 0 字节（不是输出一个空行），而命令退出码不受影响；测试结束要恢复默认三行格式时必须用 `unset TIMEFORMAT`，因为留着空字符串等于一直关闭计时显示。但要注意：如果你某段代码用的是 `time -p`，设 `TIMEFORMAT` 设为 `''` 并不管用——我们实测 `time -p` 配空 `TIMEFORMAT` 仍然输出 `real`、`user`、`sys` 三行，因为 POSIX 模式根本不看 `TIMEFORMAT`。这种情况必须直接在重定向上处理 stderr，或者不要用 `-p`。

自定义团队统一的计时格式时，按占位符规则写可以避免格式报错混进 stderr：普通秒数用 `%R`（默认 3 位小数、纯数字无单位后缀），需要带分秒可读单位用 `%lR`（形如 `0m0.000s` 的长格式）；想控制小数位数就在 `%` 后写一个 `0` 到 `9` 的单个数字，例如 `%1R` 保留 1 位、`%2R` 保留 2 位、`%0R` 只输出整数秒且不带小数点。百分比占位符 `%P` 本身只输出数字不加 `%` 符号，所以想要带百分号后缀就自己在后面写 `%%`，组合写法（前缀文字加 `%P%%`）实测尾部恰好是一个 `%`。同时记住跨版本上限：同一份写 `%4R` 或 `%6R` 的脚本在 Bash 5.3.20 上确实输出 4 位或 6 位小数，拿到 Git Bash 5.2.26 上会自动回落成默认 3 位小数——如果下游解析器死扣固定小数位数，要考虑到 5.2 的精度上限或直接用 `time -p` 的两列布局再自行解析数值列。

最后给一条上线前的自检流程：先用 `bash -n` 检查脚本语法（但记住 `| time ...` 中段写法能通过 `-n`，还要实际跑一遍确认状态码是 0 而不是 127）；用 `type time` 或 `alias time` 确认当前交互或 CI 环境里没有被同名 alias 把计时关键字替换掉；所有计时命令统一写成 `{ time ...; } 2>目标文件`；需要格式化精度高于 3 位时显式检查 `BASH_VERSINFO` 的主次版本号。这四步能挡住本文实测过的绝大多数「计时丢了」「格式不对」「莫名其妙 127」故障。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir" 2>/dev/null; rm -rf "$tmp" 2>/dev/null' EXIT
cd "$tmp" || exit 1
empty_bin="$tmp/empty_bin"
mkdir -p "$empty_bin"
export EMPTY_BIN_DIR="$empty_bin"

b1=0
if [[ "$(type -t time)" == 'keyword' && "$(type time 2>/dev/null)" == 'time is a shell keyword' ]]; then b1=1; fi

TIMEFORMAT='CUSTOM_FIXED_TIMING_LINE'
out_lit="$({ time printf 'CMD_STDOUT_B\n'; } 2>e_lit)"
b2=0
if [[ "$out_lit" == 'CMD_STDOUT_B' && "$(<e_lit)" == 'CUSTOM_FIXED_TIMING_LINE' ]]; then b2=1; fi

cat > c_def.sh <<'BSH_EOF'
unset TIMEFORMAT
u_ok=0
[[ ! -v TIMEFORMAT ]] && u_ok=1
{ time : >/dev/null; } 2>e_def
mapfile -t dl < e_def
ok=1
[[ "$u_ok" == 1 && "${#dl[@]}" -eq 4 && -z "${dl[0]}" ]] || ok=0
[[ "${dl[1]%%[[:space:]]*}" == 'real' && "${dl[2]%%[[:space:]]*}" == 'user' && "${dl[3]%%[[:space:]]*}" == 'sys' ]] || ok=0
[[ "${dl[1]:4:1}" == $'\t' && "${dl[2]:4:1}" == $'\t' && "${dl[3]:3:1}" == $'\t' ]] || ok=0
TIMEFORMAT=''
v_ok=0
[[ -v TIMEFORMAT ]] && v_ok=1
{ time : >/dev/null; } 2>e_empty
[[ "$v_ok" == 1 && ! -s e_empty ]] || ok=0
if [[ "$ok" == 1 ]]; then printf 'DEF_OK\n'; else printf 'DEF_BAD\n'; fi
BSH_EOF
dout="$("$BASH" c_def.sh 2>e_def_outer)"
b3=0
if [[ "$dout" == 'DEF_OK' && ! -s e_def_outer ]]; then b3=1; fi

TIMEFORMAT='PCT_A=%%'
{ time : >/dev/null; } 2>e_pct
TIMEFORMAT='BS_A\nBS_B'
{ time : >/dev/null; } 2>e_bs
mapfile -t bl < e_bs
TIMEFORMAT=$'ML_A\nML_B'
{ time : >/dev/null; } 2>e_ml
mapfile -t ml < e_ml
b4=0
if [[ "$(<e_pct)" == 'PCT_A=%' && "$(<e_bs)" == 'BS_A\nBS_B' && "${#bl[@]}" -eq 1 && "$(<e_ml)" == $'ML_A\nML_B' && "${#ml[@]}" -eq 2 && "${ml[0]}" == 'ML_A' && "${ml[1]}" == 'ML_B' ]]; then b4=1; fi

cat > c_prec.sh <<'BSH_EOF'
pd_shape() {
  local s
  s="$(<"$1")"
  s="${s//$'\r'/}"
  local out="" c i
  for ((i=0; i<${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" == [0-9] ]]; then out+='d'; else out+="$c"; fi
  done
  printf '%s' "$out"
}
run_sp() {
  TIMEFORMAT="$2"
  { time ( for ((i=0;i<50;i++)); do :; done ); } >/dev/null 2>"$1"
  pd_shape "$1"
}
printf '%s\n' "$(run_sp f1 '%R')"
printf '%s\n' "$(run_sp f2 '%lR')"
printf '%s\n' "$(run_sp f3 '%U')"
printf '%s\n' "$(run_sp f4 '%S')"
printf '%s\n' "$(run_sp f5 '%lU')"
printf '%s\n' "$(run_sp f6 '%lS')"
printf '%s\n' "$(run_sp f7 '%0R')"
printf '%s\n' "$(run_sp f8 '%0lR')"
printf '%s\n' "$(run_sp f9 '%1R')"
printf '%s\n' "$(run_sp f10 '%2lR')"
TIMEFORMAT='%P'
{ time ( for ((i=0;i<20000;i++)); do ((x=i*i)); done ); } >/dev/null 2>fp
pline="$(<fp)"
re_p='^[0-9]+\.[0-9]+$'
if [[ "$pline" =~ $re_p ]]; then printf 'P_OK\n'; else printf 'P_BAD\n'; fi
TIMEFORMAT='CPU=%P%%'
{ time ( for ((i=0;i<20000;i++)); do ((x=i*i)); done ); } >/dev/null 2>fcpu
cpu_line="$(<fcpu)"
re_cpu='^CPU=[0-9]+\.[0-9]+%$'
if [[ "$cpu_line" =~ $re_cpu ]]; then printf 'CPU_OK\n'; else printf 'CPU_BAD\n'; fi
BSH_EOF
prec_out="$("$BASH" c_prec.sh 2>e_prec_outer)"
expected_prec=$'d.ddd\ndmd.ddds\nd.ddd\nd.ddd\ndmd.ddds\ndmd.ddds\nd\ndmds\nd.d\ndmd.dds\nP_OK\nCPU_OK'
b5=0
if [[ "$prec_out" == "$expected_prec" && ! -s e_prec_outer ]]; then b5=1; fi

TIMEFORMAT='IGNORE_ME_POSIX_P'
{ time -p : >/dev/null; } 2>e_tp
mapfile -t tp < e_tp
TIMEFORMAT=''
{ time -p : >/dev/null; } 2>e_tp2
mapfile -t tp2 < e_tp2
b6=0
if [[ "${#tp[@]}" -eq 3 && "${tp[0]%% *}" == 'real' && "${tp[1]%% *}" == 'user' && "${tp[2]%% *}" == 'sys' && "${tp[*]}" != *IGNORE_ME_POSIX_P* ]]; then
  if [[ "${#tp2[@]}" -eq 3 && "${tp2[0]%% *}" == 'real' && "${tp2[1]%% *}" == 'user' && "${tp2[2]%% *}" == 'sys' ]]; then b6=1; fi
fi

cat > sub_bare_t.sh <<'BSH_EOF'
TIMEFORMAT='TF_REDIR_MARKER'
time printf 'A_STDOUT_LINE\n' 2>e_cmd_only
BSH_EOF
so_bare="$("$BASH" sub_bare_t.sh 2>e_parent_bare)"
b7=0
if [[ ! -s e_cmd_only && "$(<e_parent_bare)" == 'TF_REDIR_MARKER' && "$so_bare" == 'A_STDOUT_LINE' ]]; then b7=1; fi

cat > sub_grp_t.sh <<'BSH_EOF'
TIMEFORMAT='TF_REDIR_MARKER'
{ time printf 'G_STDOUT_LINE\n'; } 2>e_grp_only
BSH_EOF
so_grp="$("$BASH" sub_grp_t.sh 2>e_parent_grp)"
TIMEFORMAT='TF_MERGE_MARK'
{ time printf 'M_OUT\n'; } >all.log 2>&1
mapfile -t mlog < all.log
b8=0
if [[ "$(<e_grp_only)" == 'TF_REDIR_MARKER' && ! -s e_parent_grp && "$so_grp" == 'G_STDOUT_LINE' && "${#mlog[@]}" -eq 2 && "${mlog[0]}" == 'M_OUT' && "${mlog[1]}" == 'TF_MERGE_MARK' ]]; then b8=1; fi

TIMEFORMAT='PIPE_ONE_MARK'
p_out="$({ time printf 'HELLO_TF\n' | tr 'A-Z' 'a-z'; } 2>e_pipe_one)"
printf 'printf "x\\n" | time cat\n' > syn_mid.sh
"$BASH" -n syn_mid.sh 2>syn_mid_e
rc_syn_mid=$?
cat > run_mid.sh <<'BSH_EOF'
TIMEFORMAT='MID_TF'
{ printf 'X\n' | time cat; }
BSH_EOF
so_mid="$("$BASH" run_mid.sh 2>e_mid_run)"
rc_mid_run=$?
e_mid_txt="$(<e_mid_run)"
b9=0
if [[ "$p_out" == 'hello_tf' && "$(<e_pipe_one)" == 'PIPE_ONE_MARK' && "$rc_syn_mid" -eq 0 && ! -s syn_mid_e && "$rc_mid_run" -eq 127 && "$so_mid" == '' && "$e_mid_txt" == *'time: command not found'* && "$e_mid_txt" != *'MID_TF'* ]]; then b9=1; fi

cat > c_lex.sh <<'BSH_EOF'
TIMEFORMAT='LEX_TF'
{ time : >/dev/null; } 2>e_lit_lex
rc_lit=$?
( export PATH="$EMPTY_BIN_DIR"; 'time' : ) >o_q 2>e_q
rc_q=$?
( export PATH="$EMPTY_BIN_DIR"; tv='time'; $tv : ) >o_v 2>e_v
rc_v=$?
q_err="$(<e_q)"
v_err="$(<e_v)"
ok=1
[[ "$rc_lit" -eq 0 && "$(<e_lit_lex)" == 'LEX_TF' ]] || ok=0
[[ "$rc_q" -eq 127 && "$q_err" != *'LEX_TF'* && "$q_err" == *'command not found'* ]] || ok=0
[[ "$rc_v" -eq 127 && "$v_err" != *'LEX_TF'* && "$v_err" == *'command not found'* ]] || ok=0
if [[ "$ok" == 1 ]]; then printf 'LEX_OK\n'; else printf 'LEX_BAD\n'; fi
BSH_EOF
lex_out="$("$BASH" c_lex.sh 2>e_lex_out)"
b10=0
if [[ "$lex_out" == 'LEX_OK' && ! -s e_lex_out ]]; then b10=1; fi

for bv in "$b1" "$b2" "$b3" "$b4" "$b5" "$b6" "$b7" "$b8" "$b9" "$b10"; do
  if [[ "$bv" != 1 ]]; then
    exit 1
  fi
done
printf 'time_keyword_type_exact=true\nliteral_tf_stream_separation=true\ndefault_tf_four_lines_and_empty_suppress=true\ntf_escape_three_rules=true\ntimeformat_precision_and_percent_shapes=true\nposix_p_ignores_timeformat=true\nredir_bare_cmd_stderr_misses_timing=true\nredir_group_captures_timing_clean=true\npipeline_head_once_and_mid_127=true\nlexical_quoted_var_vs_literal_time=true\n'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
time_keyword_type_exact=true
literal_tf_stream_separation=true
default_tf_four_lines_and_empty_suppress=true
tf_escape_three_rules=true
timeformat_precision_and_percent_shapes=true
posix_p_ignores_timeformat=true
redir_bare_cmd_stderr_misses_timing=true
redir_group_captures_timing_clean=true
pipeline_head_once_and_mid_127=true
lexical_quoted_var_vs_literal_time=true
```

![Bash time 保留字与 TIMEFORMAT 格式、重定向实测 终端实测输出截图](/images/bash-time-keyword-timeformat-format-redirection-output.png)

basic 第一行 `time_keyword_type_exact=true` 奠定了全篇的词法基础：`type -t time` 的输出精确是字符串 `'keyword'`，`type time` 的输出精确是 `'time is a shell keyword'`（stderr 无输出）。如果 `time` 是普通内建命令，`type -t` 会报告 `builtin`；如果是外部 GNU time 二进制则会报告 `file`。报告为 `keyword` 说明 Bash 解析器在词法与语法分析阶段就把它当成语法结构的一部分处理，计时行为挂在 shell 执行管道的逻辑里，这也是后面引号、变量展开、转义和别名行为都与普通命令不同的总根源。

第二行 `literal_tf_stream_separation=true` 验证了最纯净的计时格式——纯字面量模板。把 `TIMEFORMAT` 设为不含任何 `%` 占位符的 `'CUSTOM_FIXED_TIMING_LINE'` 后，用花括号组运行 `{ time printf 'CMD_STDOUT_B\n'; } 2>e_lit`：捕获到的标准输出精确为 `'CMD_STDOUT_B'`，计时文件 `e_lit` 读入变量后的内容精确等于 `'CUSTOM_FIXED_TIMING_LINE'`，进程退出码为 0。两点值得注意：一是计时报告写到 stderr，不会混进被计时命令的 stdout 数据流，所以 stdout 上的业务数据保持原样；二是 `TIMEFORMAT` 里不含 `%` 占位符时内容原样透传，不会自动附加 `real` 标签或耗时数字。

第三行 `default_tf_four_lines_and_empty_suppress=true` 对照了默认未设置与设置为空字符串两种常被混淆的状态。先 `unset TIMEFORMAT`，用内建条件 `-v` 检查确认变量处于未设置状态后运行计时：stderr 文件经内建 `mapfile` 按行读入得到**恰好 4 个元素**，第 1 个元素长度为空字符串（也就是说文件以一个前导换行符 `\n` 开头，先空一行再打印计时，方便在终端把计时块和上一条命令输出隔开），第 2、3、4 行去掉行首空白前的标签分别精确是 `real`、`user`、`sys`，并且标签之后第 4、4、3 个字符位置（按各标签长度偏移）实测是 Tab 制表符。参考探针里把连续数字段折叠成大写 `D`、Tab 替换成标记后得到的形状是首空行接三行长格式时间（含 `m` 分钟和 `s` 秒单位后缀），runner 只锁定空首行、4 行数、三个标签和 Tab 分隔符，绝不断言具体耗时数字。

紧接着把同一个变量赋成空字符串 `TIMEFORMAT` 设为 `''`（此时 `-v` 检查为真，变量是「已设置但值为空」，与 `unset` 完全不同）：计时 stderr 文件大小为 0 字节（`! -s` 条件为真，一个换行符都没有），计时输出被完全静默抑制。因此临时关闭某段计时显示最简洁的办法就是赋空字符串，而恢复内建默认格式要用 `unset` 而不是赋别的值——赋 `'default'` 或别的普通字符串只会把那个字符串当字面格式原样打印出来。

第四行 `tf_escape_three_rules=true` 揭示 `TIMEFORMAT` 与 Bash `printf` 格式串最关键的转义差异。第一组把 `TIMEFORMAT` 设为 `'PCT_A=%%'`（纯文本形式即 PCT_A=%%），计时输出文件内容精确是 PCT_A=%——`%%` 被折叠成单个字面 `%`，因为 `%` 在 `TIMEFORMAT` 里是占位符引导符，要输出 `%` 自身必须双写。第二组在单引号里写 `'BS_A\nBS_B'`（这里值里是反斜杠加字母 `n` 两个可见字符，不是换行）：输出文件按行统计精确为 **1 行**，文件读入内容精确等于带反斜杠的字面字符串（runner 里与 `'BS_A\nBS_B'` 逐字符相等且行数为 1），反斜杠原样保留、没有被当成 C 语言 `\n` 转义序列解释成换行！第三组改用 Bash ANSI-C 引号 `$'ML_A\nML_B'`：`\n` 在赋值前已被 shell 转成真实换行字符放进变量值，计时输出文件精确为 **2 行**，第 1 行 `ML_A`、第 2 行 `ML_B`。结论非常清晰：变量值里存真实换行符就能输出多行，存反斜杠加 `n` 两字符只会原样打出这两个字符；而 `printf` 会对 `\n` 做转义展开，两者格式串规则不要混用。

第五行 `timeformat_precision_and_percent_shapes=true` 用逐位数字归一化法（把每个 `[0-9]` 数字字符单独替换为小写字母 `d`，这样小数点前后每一位都变成一个 `d`，能精确锁定小数位数而不依赖具体耗时值）测定了十种占位符的精确骨架。输入负载是远小于 1 秒的短循环，因此整数秒位恒为一位 `0`：`%R`、`%U`、`%S` 三个不带 `l` 的纯秒格式骨架全部精确为 `'d.ddd'`——形如 `0.001` 的十进制秒数浮点，没有分钟 `m`、没有结尾 `s` 字母；而带 `l` 长格式修饰的 `%lR`、`%lU`、`%lS` 骨架全部精确为 `'dmd.ddds'`——形如 `0m0.001s`，字母 `l` 让输出带上了分钟和秒单位后缀。`l` 修饰符插在 `%` 与格式字母 `R`/`U`/`S` 之间，名字里的 `l` 对应长格式单位样式。

同一行还测了精度前缀 `p` 和 `%P` 的真实形状：`%1R` 骨架是 `'d.d'`（1 位小数）；`%2lR` 骨架是 `'dmd.dds'`（长格式 2 位小数）；`%0R` 骨架是 `'d'`（0 位小数时**小数点也完全消失**，只剩整数位数字）；`%0lR` 骨架是 `'dmds'`（对应形如 `0m0s` 的整数分秒格式，没有小数点）。以上公共骨架在 Bash 5.3.20 与 Git Bash 5.2.26 两端逐一相等。`%P`（CPU 占用百分比）实测输出匹配正则 `^[0-9]+\.[0-9]+$`——只是数字字符串，末尾没有 `%` 百分号字符；自定义前缀文字与 `%P%%` 的组合格式实测匹配 `^CPU=[0-9]+\.[0-9]+%$`，尾部恰好是一个 `%`，因为 `%P` 提供数字部分、后面的 `%%` 转义提供一个 `%`。

第六行 `posix_p_ignores_timeformat=true` 验证了 `time -p` 的 POSIX 固定布局。把 `TIMEFORMAT` 设成自定义标记 `'IGNORE_ME_POSIX_P'` 后运行 `{ time -p : >/dev/null; } 2>e_tp`：stderr 文件精确为 **3 行**，三行按空格分割后的第一个字段依次精确为 `real`、`user`、`sys`，自定义标记字符串在整个输出里一次都不出现（被完全忽略）。POSIX 模式没有默认格式那个前导空行，也不用 Tab 和 `m`/`s` 后缀，而是用空格分隔的两列（标签加数值），方便脚本用固定列解析。脚本还额外实测了把 `TIMEFORMAT` 设为 `''` 空串再跑 `time -p`：依然输出 `real`、`user`、`sys` 三行，说明 `-p` 不仅忽略非空 `TIMEFORMAT`，也绕过空串抑制规则。

第七、八行 `redir_bare_cmd_stderr_misses_timing=true` 与 `redir_group_captures_timing_clean=true` 是工程上最值钱的一对正反例。第七行把测试放进子脚本 `sub_bare_t.sh`，内容为设置 `TIMEFORMAT` 设为 `'TF_REDIR_MARKER'` 后直接写 `time printf 'A_STDOUT_LINE\n' 2>e_cmd_only`，外层 runner 再用 `"$BASH" sub_bare_t.sh` 捕获子脚本外层 stdout 与 stderr。结果三件事同时成立：文件 `e_cmd_only` 是 **0 字节空文件**（命令本身不写 stderr，计时也没进去）；命令标准输出精确为 `'A_STDOUT_LINE'`（stdout 不受 `2>` 影响照常输出）；外层捕获的子脚本 stderr 内容精确为 `'TF_REDIR_MARKER'`（计时报告跑到了外层 shell 的 stderr 上）。机理是尾部 `2>` 属于被计时命令内部的重定向，而计时器是在命令结束后由 shell 在恢复/外层 stderr 上下文里打印的，这就是 `time cmd 2>timing.log` 文件为空的根本原因。

第八行换成标准姿势 `{ time printf 'G_STDOUT_LINE\n'; } 2>e_grp_only`：计时文本完整落进 `e_grp_only`（内容精确 `'TF_REDIR_MARKER'`），子脚本外层 stderr 捕获文件为 0 字节（没有任何外漏），stdout 文件捕获精确 `'G_STDOUT_LINE'`。另外脚本还实测了合并日志写法：设 `TIMEFORMAT` 设为 `'TF_MERGE_MARK'` 后执行 `{ time printf 'M_OUT\n'; } >all.log 2>&1`，`all.log` 按行读入恰好 **2 行**，第 1 行是 `'M_OUT'`，第 2 行是 `'TF_MERGE_MARK'`。因为组 stdout 先被重定向到 `all.log`，组尾 `2>&1` 再把组 stderr（承载计时报告）合并到同一个文件描述符，命令先跑完输出在前、计时报告随后在后，顺序与文件字节都干净确定。

第九行 `pipeline_head_once_and_mid_127=true` 对比了 `time` 在管道首端与中段的天壤之别。首端写法 `{ time printf 'HELLO_TF\n' | tr 'A-Z' 'a-z'; } 2>e_pipe_one` 捕获到 stdout 精确为转换后的 `'hello_tf'`，计时 stderr 文件内容精确等于单串 `'PIPE_ONE_MARK'`——只对整条管道出了一份计时报告，不是每个管道阶段各计时一次（若逐阶段计时这里会出现多行标记而不是精确单串）。Bash 的 `time pipeline` 语法对象就是整条并发流水线，想单独测某一阶段要单独给那一阶段套花括号计时组。

中段写法 `printf "x\n" | time cat` 先用 `"$BASH" -n` 做语法预检，退出码是 **0**、语法检查 stderr 为空——说明它在语法上是合法的命令行；但实际运行 `{ printf 'X\n' | time cat; }`（子脚本内 `TIMEFORMAT` 设为 `'MID_TF'`）时，整体退出码精确为 **127**，stdout 捕获为空串 `''`，stderr 文本里包含 `'time: command not found'` 且不包含计时标记 `'MID_TF'`。按实测解释：管道符 管道符之后的 `time` 没有被当作计时保留字，而是退化成了普通命令名 `'time'` 去 PATH 查找并把 `cat` 当参数；本机 PATH 下没有外部 `time` 可执行文件，于是 shell 报找不到命令返回 127，不带 `pipefail` 时管道整体退出码取最后一个阶段状态也是 127，前段 `printf` 的输出也因读取端未正常消费而没有到达组 stdout。补充工程提醒：在装有 GNU `/usr/bin/time` 的机器上，这个位置可能调到外部 GNU time 程序，结果又不是 Bash 关键字计时——所以计时整条管道一定要把 `time` 写在最开头。

第十行 `lexical_quoted_var_vs_literal_time=true` 验证了保留字识别的词法时点。子脚本先在正常环境下确认未加引号字面 `time` 运行 `{ time : >/dev/null; }` 退出码为 0 且计时 stderr 精确为 `'LEX_TF'`；随后在子 shell 里临时把 `PATH` 设为空目录 `empty_bin`（只改子 shell 环境，子 shell 退出后外层 PATH 不受影响，且读文件用内建 `$(<file)` 不依赖外部命令），分别运行 `'time' :`（给 `time` 加单引号）和 `tv` 赋值为 `'time'` 后执行 `$tv :`（把保留字字符串放进变量再展开）。两者结果完全对称：退出码都为 **127**，各自 stderr 文件都包含 `'command not found'` 且都不包含 `'LEX_TF'` 计时标记。原因是引号把单词标成普通已引用单词抑制保留字属性，而变量展开发生在词法切分之后、展开出来的 `'time'` 不会再被送回词法器重判保留字。正面推论是用户变量内容不会通过 `$var` 意外注入 `time`、`if` 这类保留字语法；反面推论是想动态开关计时不能靠 `$var` 拼关键字，得用普通函数包装（见进阶第十行）。

## 常见报错与排查对照

这张对照表汇总了 Bash `time` 与 `TIMEFORMAT` 在计时捕获、格式书写、保留字识别和跨版本兼容上的高频故障。每行第一列给出可直接观察到的现象或错误文本关键词，第二列解释对应的语法或执行机理，第三列给出经过双端实测的改写方法。建议排查时先用第二列区分是「重定向位置错」「保留字身份丢失」还是「版本精度差异」，再套用第三列的改法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `2>timing.log` 文件 0 字节，计时仍刷到终端 | 重定向写在 `time cmd` 尾部只作用于被计时命令 stderr，计时报告走 shell 外层 stderr | 改用花括号组整体包裹：`{ time ./cmd; } 2>timing.log` 在组尾重定向 stderr |
| 裸写 `time >o 2>e` 后两个文件都是 0 字节 | `time` 后无命令只有重定向时作用于空命令管道，计时仍写到原 shell stderr | 写成 `{ time; } >o 2>e` 或 `{ time :; } >o 2>e`，用花括号组把重定向包住计时结构 |
| 管道中 管道符 后出现 `time: command not found`（退出码 127） | 管道中段的 `time` 未被识别为计时保留字，退化为命令名去 PATH 查找，本机无外部 time | 把 `time` 移到整条管道最开头对整体计时，或单独用花括号组包住想计时的单个阶段 |
| 写 `\time` 绕别名后没有计时反而报 127 | 反斜杠属于 quoting，既阻止了别名展开也抹掉了保留字身份，且本机无外部 time 命令兜底 | 临时 `shopt -u expand_aliases` 关闭别名展开或执行 `unalias time` 删除冲突别名，不要用反斜杠 |
| 自定义格式里写 `\n` 结果没换行，或 `%P` 后没 `%` | `TIMEFORMAT` 不解释 `\n` C 转义；`%P` 只输出数字浮点本身不带百分号尾缀 | 多行用 `$'行1\n行2'` 在赋值前生成真实换行；需要尾置 `%` 时在 `%P` 后补写 `%%` |
| stderr 出现 `TIMEFORMAT:` 和 `invalid format character` | 写了 `%10R` 等两位数字精度或未知格式字母；注意此错不改变被计时命令退出码 | 精度只写单个数字 `0` 到 `9` 并按 `BASH_VERSINFO` 留意上限；不要只看退出码，检查计时 stderr 文件 |
| 设了 `TIMEFORMAT` 却不起作用或输出格式完全不符 | 使用了 `time -p`（忽略 `TIMEFORMAT`），或交互/脚本里存在同名 alias `time` 抢先替换 | 需要自定义格式时去掉 `-p`；用 `alias time` 检查并 `unalias time` 或关 `expand_aliases` |
| 定义 `time()` 报语法错误，而加引号调用行为不对 | `time` 是保留字不能直接放在 `name()` 定义位；`'time'` 加引号会绕过计时转去调函数或命令 | 需要同名函数时写 `function time { ...; }`；日常计时保持未加引号字面 `time`，包装函数用别的名字 |

## 转义与别名链式展开、精度上限及函数封装

进阶脚本深入保留字与普通命令命名空间的交界地带：裸 `time` 带重定向与组内裸 `time` 的差异，`\time` 为何同时丢失别名绕过和关键字计时，同名函数 `function time` 与 `time()` 的语法分歧，别名遮蔽与两种恢复路径，`alias t` 展开成关键字以及二次链式别名覆盖，精度位数在 5.2 与 5.3 的分支差异与 `%10R` 错误隔离，变量导出与复合命令计时，以及包装函数的稳定实现。

所有别名测试都写成独立的子 `.sh` 脚本文件，把 `alias` 定义放在单独一行、使用别名的命令放在下一行，并显式用 `shopt -s expand_aliases` 开启非交互别名展开。这避开了 Bash 按行解析时的两个经典陷阱：同一分号行内先定义后使用别名不会展开，以及把定义与调用塞进同一个预先解析的花括号组导致别名延迟失效。

```bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir" 2>/dev/null; rm -rf "$tmp" 2>/dev/null' EXIT
cd "$tmp" || exit 1
empty_bin="$tmp/empty_bin"
mkdir -p "$empty_bin"
export EMPTY_BIN_DIR="$empty_bin"

cat > sub_tonly.sh <<'BSH_EOF'
TIMEFORMAT='TA_BARE_TF'
time >o1 2>e1
BSH_EOF
ot_out="$("$BASH" sub_tonly.sh 2>e_parent_tonly)"
TIMEFORMAT='GE_TF'
{ time; } >go 2>ge
b1=0
if [[ "$ot_out" == '' && ! -s e1 && ! -s o1 && "$(<e_parent_tonly)" == 'TA_BARE_TF' && ! -s go && "$(<ge)" == 'GE_TF' ]]; then b1=1; fi

cat > c_esc.sh <<'BSH_EOF'
shopt -s expand_aliases
TIMEFORMAT='ESC_TF'
alias time='printf "ALIAS_SHADOW_RAN\n"'
( export PATH="$EMPTY_BIN_DIR"; \time : ) >o_esc 2>e_esc
rc_esc=$?
esc_txt="$(<e_esc)"
ok=1
[[ "$esc_txt" != *'ALIAS_SHADOW_RAN'* && "$esc_txt" != *'ESC_TF'* ]] || ok=0
[[ "$rc_esc" -eq 127 && "$esc_txt" == *'time: command not found'* ]] || ok=0
if [[ "$ok" == 1 ]]; then printf 'ESC_OK\n'; else printf 'ESC_BAD\n'; fi
BSH_EOF
esc_out="$("$BASH" c_esc.sh 2>e_esc_parent)"
b2=0
if [[ "$esc_out" == 'ESC_OK' && ! -s e_esc_parent ]]; then b2=1; fi

printf 'function time { :; }\n' > fkw.sh
"$BASH" -n fkw.sh >o_fkw 2>e_fkw
rc_fkw=$?
printf 'time() { :; }\n' > fpar.sh
"$BASH" -n fpar.sh >o_fpar 2>e_fpar
rc_fpar=$?
cat > c_fn_t.sh <<'BSH_EOF'
function time { printf 'FN_TIME_BODY_RAN\n'; }
out_q="$('time')"
TIMEFORMAT='FN_UNQ_TF'
{ time; } >u_o 2>u_e
if [[ "$out_q" == 'FN_TIME_BODY_RAN' && ! -s u_o && "$(<u_e)" == 'FN_UNQ_TF' ]]; then printf 'FN_OK\n'; else printf 'FN_BAD\n'; fi
BSH_EOF
fn_out="$("$BASH" c_fn_t.sh 2>e_cfn_t)"
b3=0
if [[ "$rc_fkw" -eq 0 && ! -s e_fkw && "$rc_fpar" -eq 2 && -s e_fpar && "$fn_out" == 'FN_OK' && ! -s e_cfn_t ]]; then b3=1; fi

cat > c_al_one.sh <<'BSH_EOF'
shopt -s expand_aliases
TIMEFORMAT='AL1_TF'
alias time='printf "ALIAS_SHADOW_RAN\n"'
time >o_a 2>e_a
alias time='printf "ALIAS_SHADOW_RAN\n"'
shopt -u expand_aliases
{ time printf 'SHOPT_OFF_OK\n'; } >o_b 2>e_b
shopt -s expand_aliases
unalias time
{ time printf 'UNALIAS_OK\n'; } >o_c 2>e_c
ok=1
[[ "$(<o_a)" == 'ALIAS_SHADOW_RAN' && ! -s e_a ]] || ok=0
[[ "$(<o_b)" == 'SHOPT_OFF_OK' && "$(<e_b)" == 'AL1_TF' ]] || ok=0
[[ "$(<o_c)" == 'UNALIAS_OK' && "$(<e_c)" == 'AL1_TF' ]] || ok=0
if [[ "$ok" == 1 ]]; then printf 'AL1_OK\n'; else printf 'AL1_BAD\n'; fi
BSH_EOF
al1_out="$("$BASH" c_al_one.sh 2>e_al_one)"
b4=0
if [[ "$al1_out" == 'AL1_OK' && ! -s e_al_one ]]; then b4=1; fi

cat > c_al_two.sh <<'BSH_EOF'
shopt -s expand_aliases
TIMEFORMAT='AL2_TF'
alias t='time'
{ t printf 'T_CMD_OK\n'; } >o_t 2>e_t
t >o_t2 2>e_t2
if [[ "$(<o_t)" == 'T_CMD_OK' && "$(<e_t)" == 'AL2_TF' && ! -s e_t2 && ! -s o_t2 ]]; then printf 'AL2_OK\n'; else printf 'AL2_BAD\n'; fi
BSH_EOF
al2_out="$("$BASH" c_al_two.sh 2>e_al_two_parent)"
cat > c_al_chain.sh <<'BSH_EOF'
shopt -s expand_aliases
alias t='time'
alias time='printf "CHAIN_SHADOW\n"'
t printf 'SHOULD_NOT_PRINT\n' >o_ch 2>e_ch
printf '%s' "$(<o_ch)"
BSH_EOF
chain_out="$("$BASH" c_al_chain.sh 2>e_chain_parent)"
b5=0
if [[ "$al2_out" == 'AL2_OK' && "$(<e_al_two_parent)" == 'AL2_TF' && "$chain_out" == 'CHAIN_SHADOW' && ! -s e_chain_parent ]]; then b5=1; fi

cat > c_prec_adv.sh <<'BSH_EOF'
pd_shape() {
  local s
  s="$(<"$1")"
  s="${s//$'\r'/}"
  local out="" c i
  for ((i=0; i<${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" == [0-9] ]]; then out+='d'; else out+="$c"; fi
  done
  printf '%s' "$out"
}
TIMEFORMAT='%4R'; { time : >/dev/null; } >/dev/null 2>f4
TIMEFORMAT='%9R'; { time : >/dev/null; } >/dev/null 2>f9
s4="$(pd_shape f4)"; s9="$(pd_shape f9)"
max_ok=false
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3) )); then
  [[ "$s4" == 'd.dddd' && "$s9" == 'd.dddddd' ]] && max_ok=true
else
  [[ "$s4" == 'd.ddd' && "$s9" == 'd.ddd' ]] && max_ok=true
fi
TIMEFORMAT='%10R'
{ time printf 'TEN_P_OUT\n'; } >o10 2>e10
rc10=$?
e10_txt="$(<e10)"
inv_ok=false
[[ "$e10_txt" == *'TIMEFORMAT:'* && "$e10_txt" == *'invalid format character'* ]] && inv_ok=true
if [[ "$max_ok" == true && "$inv_ok" == true && "$rc10" -eq 0 && "$(<o10)" == 'TEN_P_OUT' ]]; then printf 'PREC_ADV_OK\n'; else printf 'PREC_ADV_BAD\n'; fi
BSH_EOF
prec_adv_out="$("$BASH" c_prec_adv.sh 2>e_prec_adv_outer)"
b6=0
if [[ "$prec_adv_out" == 'PREC_ADV_OK' && ! -s e_prec_adv_outer ]]; then b6=1; fi

cat > c_scope_child.sh <<'BSH_EOF'
mapfile -t tl < <({ time : >/dev/null; } 2>&1)
if [[ "${tl[0]}" == 'ENV_TF_MARK' ]]; then printf 'gotEnv\n'; elif [[ "${tl[0]}" == 'LOCAL_ONLY_TF' ]]; then printf 'gotLocalUnexpected\n'; else printf 'n=%s\n' "${#tl[@]}"; fi
BSH_EOF
cat > c_scope_outer.sh <<'BSH_EOF'
TIMEFORMAT='LOCAL_ONLY_TF'
"$BASH" c_scope_child.sh
export TIMEFORMAT
TIMEFORMAT='ENV_TF_MARK'
"$BASH" c_scope_child.sh
BSH_EOF
TIMEFORMAT='PARENT_TF'
( TIMEFORMAT='SUB_TF'; { time : >/dev/null; } 2>e_sub )
{ time : >/dev/null; } 2>e_par
scope_child_out="$("$BASH" c_scope_outer.sh 2>e_scope_outer_err)"
b7=0
if [[ "$(<e_sub)" == 'SUB_TF' && "$(<e_par)" == 'PARENT_TF' && "$scope_child_out" == $'n=4\ngotEnv' && ! -s e_scope_outer_err ]]; then b7=1; fi

syn_ok=1
for body in 'time for i in 1 2; do :; done' 'time while false; do :; done' 'time { :; }' 'time ( : )' 'time if true; then :; fi' 'time ! true'; do
  printf '%s\n' "$body" > syn_c.sh
  "$BASH" -n syn_c.sh 2>e_syn_c
  rc_sc=$?
  if [[ "$rc_sc" -ne 0 || -s e_syn_c ]]; then syn_ok=0; fi
done
TIMEFORMAT='CMP_TF'
{ time for i in 1 2; do :; done; } >o_c1 2>e_c1
r_c1=$?
{ time if true; then :; fi; } >o_c2 2>e_c2
r_c2=$?
{ time ! true; } >o_c3 2>e_c3
r_c3=$?
b8=0
if [[ "$syn_ok" == 1 && "$r_c1" -eq 0 && "$r_c2" -eq 0 && "$r_c3" -eq 1 && "$(<e_c1)" == 'CMP_TF' && "$(<e_c2)" == 'CMP_TF' && "$(<e_c3)" == 'CMP_TF' && ! -s o_c1 && ! -s o_c2 && ! -s o_c3 ]]; then b8=1; fi

TIMEFORMAT='POS_TF'
{ if true; then time : >/dev/null; fi; } 2>e_then
{ for i in 1; do time : >/dev/null; done; } 2>e_do
:; { time : >/dev/null; } 2>e_semi
true && { time : >/dev/null; } 2>e_and
b9=0
if [[ "$(<e_then)" == 'POS_TF' && "$(<e_do)" == 'POS_TF' && "$(<e_semi)" == 'POS_TF' && "$(<e_and)" == 'POS_TF' ]]; then b9=1; fi

time_cmd() { time "$@"; }
TIMEFORMAT='FN_WRAP_TF'
{ time_cmd printf 'FW_OUT\n'; time_cmd :; } >o_fw 2>e_fw
mapfile -t fwl < e_fw
b10=0
if [[ "$(<o_fw)" == 'FW_OUT' && "${#fwl[@]}" -eq 2 && "${fwl[0]}" == 'FN_WRAP_TF' && "${fwl[1]}" == 'FN_WRAP_TF' ]]; then b10=1; fi

for bv in "$b1" "$b2" "$b3" "$b4" "$b5" "$b6" "$b7" "$b8" "$b9" "$b10"; do
  if [[ "$bv" != 1 ]]; then
    exit 1
  fi
done
printf 'bare_time_only_redirect_bypasses_files=true\nbackslash_time_loses_both_mechanisms=true\nfunction_time_decl_and_call_split=true\nalias_time_shadow_and_restore=true\nalias_t_expand_and_chain_override=true\nprecision_max_version_and_ten_err=true\nsubshell_and_export_tf_scope=true\ncompound_commands_time_syntax_and_run=true\ntime_keyword_after_command_introducers=true\ntime_cmd_wrapper_function_stable=true\n'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
bare_time_only_redirect_bypasses_files=true
backslash_time_loses_both_mechanisms=true
function_time_decl_and_call_split=true
alias_time_shadow_and_restore=true
alias_t_expand_and_chain_override=true
precision_max_version_and_ten_err=true
subshell_and_export_tf_scope=true
compound_commands_time_syntax_and_run=true
time_keyword_after_command_introducers=true
time_cmd_wrapper_function_stable=true
```

第一行 `bare_time_only_redirect_bypasses_files=true` 把 basic 的重定向规律推到了「无命令裸 `time`」形态。子脚本写 `TIMEFORMAT` 设为 `'TA_BARE_TF'` 后单独一行执行 `time >o1 2>e1`（`time` 后面只有重定向没有任何命令）：返回码为 0，stdout 捕获为空串，`o1` 和 `e1` 两个文件都被正常创建出来，但**大小都是 0 字节**——计时文本既没进 `o1` 也没进 `e1`，而是完整落在子脚本外层 stderr 捕获文件里，内容精确等于 `'TA_BARE_TF'`。原理是空管道/null command 的重定向只作用于这个空命令，计时器仍往 shell 原本的外层 stderr 写报告。同一行脚本又测试了把裸 `time` 放进花括号组 `{ time; } >go 2>ge`：结果 `go` 依然 0 字节，而 `ge` 内容精确为 `'GE_TF'`！这组对照用最小字数证明了通用法则：不管 `time` 后面有没有命令，只要把重定向挂在 `{ ...; }` 花括号组尾部，就一定能准确接到计时报告。

第二行 `backslash_time_loses_both_mechanisms=true` 击碎了很多 Bash 老手的肌肉记忆「`\cmd` 可以绕别名」。子脚本开启 `shopt -s expand_aliases`、定义 `alias time` 为打印替换标记的 `printf`，设好 `TIMEFORMAT` 后，在子 shell 临时把 `PATH` 指向空目录（确保外部 `time` 不存在）执行 `\time :`：结果退出码精确为 **127**，stderr 文件里包含 `'time: command not found'`，既**没有**别名展开输出的 `ALIAS_SHADOW_RAN` 文本，也**没有** `TIMEFORMAT` 计时标记。

为什么 `\time` 两头落空？因为反斜杠在 Bash 里本质上是 quoting（给紧随字符加引号，优先级在词法阶段）。普通命令如 `ls` 用 `\ls` 绕别名之所以好使，是因为词法器不再发 alias 相关处理的同时，后续的**命令查找阶段**还有内建命令或外部 `/bin/ls` 可执行文件兜底；而 `time` 根本没有同名内建命令——它在未加引号时走的是词法保留字 token，一旦被 `\` 转义，词法器只看到一个普通的字符串单词 `time`，语法解析器拿不到 `time` 保留字 token，别名展开器也不会展开被引用的词，最后只能按普通命令名去 PATH 找一个叫 `time` 的外部程序，找不到就返回 127。所以跳过 `time` 别名的正确姿势是 `shopt -u expand_aliases` 或 `unalias time`，绝不是 `\time`。

第三行 `function_time_decl_and_call_split=true` 展示了 `time` 作为保留字在函数命名和调用上的分裂规则。先用 `"$BASH" -n` 对两个独立文件做语法预检：`time() { :; }` 这种 `name()` 括号函数定义返回码精确是 **2**，语法错误文件非空——因为 `name()` 语法要求函数名位置的词不能被当成保留字关键字；而 `function time { :; }` 用显式 `function` 关键字后接名字，语法预检返回码精确为 **0** 且语法 stderr 文件为 0 字节，说明 Bash 明确允许用 `function` 关键字定义名为 `time` 的函数。

定义了 `function time { printf 'FN_TIME_BODY_RAN\n'; }` 之后，两种调用方式各走各的路。带引号调用 `'time'`：引号消除了保留字属性，命令进入普通查找流程找到你定义的同名 shell 函数并执行函数体，stdout 精确为 `'FN_TIME_BODY_RAN'`。不加引号直接写裸 `time`（单独一个关键字不带参数，包在 `{ time; }` 里）：仍然走计时保留字路径，不会调用同名函数——输出文件 `u_o` 为 0 字节（没有出现函数体打印的字符串），计时 stderr 文件 `u_e` 内容精确为 `'FN_UNQ_TF'`。顺便验证了裸 `time` 不带任何参数直接当一条命令写在语法上是合法的（等价于计时一个 null command，正常返回 0 并输出计时报告）。工程含义：脚本里写未加引号字面 `time cmd` 不会被用户环境里同名 `time` 函数劫持（但会被同名 alias 遮蔽，见下一行）；反过来排查「加了引号怎么不走了计时」时，就要想到它转去调函数了。

第四行 `alias_time_shadow_and_restore=true` 演示了同名别名对计时关键字的遮蔽与两种恢复法。测试前提是脚本里先 `shopt -s expand_aliases`（非交互 shell 默认关闭别名展开，不开这个选项定义了 alias 也不会生效）。第一幕定义 `alias time` 把 `time` 替换成打印 `'ALIAS_SHADOW_RAN'` 的 `printf`，下一行执行 `time >o_a 2>e_a`：结果 `o_a` 内容精确为 `'ALIAS_SHADOW_RAN'`，`e_a` 为 0 字节空文件——别名展开发生在保留字确定之前，命令词 `time` 被替换成了 `printf`，执行的根本不再是计时结构！这就是为什么在交互 shell 里敲 `time ls` 有时输出格式完全不受 `TIMEFORMAT` 控制：环境（如某些配置文件）里可能定义了 `alias time`（比如把它别名到外部 `/usr/bin/time` 加参数），排查第一步就查 `alias time`。

第二幕保留这个 `time` 别名但执行 `shopt -u expand_aliases` 关闭别名展开，再运行 `{ time printf 'SHOPT_OFF_OK\n'; }`：stdout 精确为 `'SHOPT_OFF_OK'`、计时 stderr 文件精确为 `'AL1_TF'`，计时关键字恢复。第三幕重新打开 `shopt -s expand_aliases` 但执行 `unalias time` 删除该别名，再运行同样结构：stdout 为 `'UNALIAS_OK'`、计时 stderr 同样精确为 `'AL1_TF'`，也恢复计时。两种恢复路径都通过实测确认有效，区别是前者在当前 shell 会话里临时关掉所有别名展开（函数封装或子 shell 局部处理更好），后者只精准移除 `time` 这一个名字的别名、不影响其他别名。

第五行 `alias_t_expand_and_chain_override=true` 把「别名展开出的 `time`」的正反两种结果都测了出来。先看只定义 `alias t='time'`（刻意不同时定义 `time` 别名）：执行 `{ t printf 'T_CMD_OK\n'; }`，结果 stdout 文件精确为 `'T_CMD_OK'`、计时 stderr 文件精确为 `'AL2_TF'`——说明 `t` 展开成字符串 `time` 后，**会继续被词法器识别为 `time` 保留字**！这与前面 `$tv` 变量展开得到 `time` 返回 127 形成决定性对比：别名展开发生在词法分词和保留字判定阶段内部，展开结果会重新作为 token 流进入词法分析；而参数展开是解析阶段之后的文本替换，不回炉分词。裸写 `t >o_t2 2>e_t2`（别名展开后相当于裸 `time` 带重定向无命令）也完全复刻字面裸 `time` 的行为：`o_t2`、`e_t2` 都是 0 字节，计时文本 `'AL2_TF'` 落到子脚本外层 stderr 捕获文件里。

第五行后半的链式别名补充测试揭示了一个更隐蔽的二次展开：同时定义 `alias t='time'` 和 `alias time='printf "CHAIN_SHADOW\n"'`（两条 alias 各占一行先执行完），下一行执行 `t printf 'SHOULD_NOT_PRINT\n'`，结果 stdout 文件精确是 `'CHAIN_SHADOW'`，stderr 文件为空（预期的 `SHOULD_NOT_PRINT` 根本没被打印，计时也没发生）。也就是说 `t` 先被展开成 `time`，展开出来的这个词 `time` 又继续匹配到了 `time` 别名做第二次展开！Bash 的防无限循环规则只是禁止「同一个别名名在它自己的直接展开结果里无限自展开」（例如 `alias ls='ls -l'` 里的 `ls` 不会无限展开下去），换成不同名字的下一个别名 `time` 是完全允许继续展开的。实践建议：想要 `t` 稳定代表计时就不要同时定义冲突的 `time` 别名，或者干脆用不含冲突名的函数封装。

第六行 `precision_max_version_and_ten_err=true` 用 `BASH_VERSINFO` 分支把跨版本精度差异写得既严格又能在双端稳定通过。判断条件是主版本大于 5，或主版本等于 5 且次版本大于等于 3。在 **Bash 5.3.20** 分支断言 `%4R` 的逐位 `d` 骨架精确为 `'d.dddd'`（4 位小数）、`%9R` 精确为 `'d.dddddd'`（封顶在 **6 位小数**，写 7、8、9 都不再增加）；在 **Git Bash 5.2.26** 分支断言 `%4R` 与 `%9R` 骨架都为 `'d.ddd'`（**最大只支持到默认 3 位小数**，写 4 到 9 都停留在 3 位）。这解释了为什么有人把 Bash 5.3 脚本里调好的 `%6R` 高精度格式拷到老版本 Git Bash 5.2 的 Windows 机器上跑，小数位数突然少了三位——不是格式串写错，而是底层版本精度上限从 3 提到了 6。两个分支最终都走向同一组成功标签，保证双端标准输出逐字节一致。

第六行后半的 `%10R` 测试说明「两位数字精度」根本不存在：在 `%` 后连写两位数字 `10` 不会被解析成「精度 10 位」，而是被当成非法格式字符处理。子脚本设置 `TIMEFORMAT` 设为 `'%10R'` 后运行 `{ time printf 'TEN_P_OUT\n'; } >o10 2>e10`（stderr 用花括号组重定向进 `e10`）：整个组退出码精确为 **0**，`o10` 文件内容完好保留为 `'TEN_P_OUT'`（被计时命令正常跑完且 stdout 完整保留），`e10` 文本里同时包含关键片段 `'TIMEFORMAT:'` 和 `'invalid format character'`（完整形态类似 `<脚本名>: line <行号>: TIMEFORMAT: ` 后接以引号包住的 `10` 和 `invalid format character`，runner 只断言两个稳定关键子串、不断言行号或脚本路径）。子脚本外层 stderr 文件为 0 字节，没有外泄。实战教训是：计时格式渲染失败与被计时命令执行完全解耦——命令照常执行成功且退出码为 0，如果你的监控只看退出码不看 stderr，格式写错会被无声忽略。

第七行 `subshell_and_export_tf_scope=true` 用三组对照厘清了 `TIMEFORMAT` 的作用域与环境继承。第一组：父 shell 设 `TIMEFORMAT` 设为 `'PARENT_TF'`，在子 shell 括号 `( TIMEFORMAT='SUB_TF'; { time : >/dev/null; } 2>e_sub )` 内改成 `'SUB_TF'`，子 shell 内的计时 stderr 精确为 `'SUB_TF'`，子 shell 结束后父 shell 再计时输出精确为 `'PARENT_TF'`——子 shell 只拿到变量值拷贝，内部修改不回传父进程。第二、三组区分了「普通未导出 shell 变量」与「环境变量」传给新启动子 `bash` 进程的差异：外层脚本里只写普通赋值 `TIMEFORMAT` 设为 `'LOCAL_ONLY_TF'`（不加 `export`）再运行 `"$BASH" c_scope_child.sh`，子 bash 里计时输出的是**默认 4 行格式**而不是 `'LOCAL_ONLY_TF'` 字面量——未导出的 shell 变量不会进入环境，新 bash 子进程读不到它，只有 fork 出的 `( ... )` 子 shell 才共享拷贝。随后 `export TIMEFORMAT` 并赋值为 `'ENV_TF_MARK'` 再启动子 bash，子 bash 计时 stderr 第一行就精确等于 `'ENV_TF_MARK'`。这也顺带解释了 命令前缀 `TIMEFORMAT` 赋 `'VAL'` 后调用子 Bash 的写法 这种「变量赋值前缀写在命令前面」的形式：前缀赋值本身就是把变量临时放进这条命令的环境表里（相当于只对这一条命令临时导出），与脚本里单独一行普通赋值再调用命令是两回事。

第八行 `compound_commands_time_syntax_and_run=true` 确认 `time` 可以直接修饰 shell 复合命令而不必先包成外部脚本。六种写法经 `"$BASH" -n` 语法检查全部退出码为 0 且语法 stderr 为空：`time for i in 1 2; do :; done`、`time while false; do :; done`、`time { :; }`（注意花括号内分号齐全）、`time ( : )`、`time if true; then :; fi` 和 `time ! true`。因为 `time` 在语法上接收的是一条流水线命令单元，而循环、`if`、花括号组、子 shell 和 `!` 取反管道本身就是 shell 命令单元，直接加 `time` 前缀就行，不需要为此额外 fork 一层 `bash -c` 字符串。

实际运行验证里我们还看到了 `time` 对退出码的透明传递规则：固定 `TIMEFORMAT` 为 `'CMP_TF'` 后用组级 stderr 重定向分别跑 `time for` 循环、`time if` 和 `time ! true`，三者计时文件内容都精确是单份 `'CMP_TF'`（各出一次计时报告），但退出码依次为 **0、0、1**！前两者命令体正常成功返回 0；而 `time ! true` 里 `! true` 管道先把 `true` 的 0 取反成失败状态 1，`time` 报完计时后原样返回这条被计时流水线的状态 `1`。这是一个很实用的工程性质：`time` 只是计时修饰器，不会把被测命令的失败吞掉或改成 0（上面 `%10R` 格式错例子中命令本身成功所以是 0，而命令自身失败时 `time` 返回命令的失败码）。因此把原脚本里的 `./deploy.sh` 改成 `time ./deploy.sh` 在状态码语义上是透明的，外层调用方的成败判断照常有效。

第九行 `time_keyword_after_command_introducers=true` 把「命令起始位置识别保留字」用四组实测位置具体化。固定 `TIMEFORMAT` 设为 `'POS_TF'` 后分别运行：花括号组里的 `if true; then time : >/dev/null; fi`（`then` 之后紧跟 `time`）、`for i in 1; do time : >/dev/null; done`（`do` 之后紧跟 `time`）、`:;` 分号列表后新起命令位置的 `time`、以及 `true &&` 逻辑与右侧命令起始位置的 `time`，四处都使用组级 stderr 捕获计时，四个 stderr 文件内容全部精确等于 `'POS_TF'`（各计时一次、正常识别为保留字）。把这一行和 basic 的失败案例放在一起，保留字识别图景就完整了：未加引号字面 `time` 出现在**命令起始位置**（如 `then`、`do`、`;`、`&&` 之后的新命令开头或整条管道开头）时被识别为计时关键字；而在 管道符 管道符后的中段、被单引号包住、被反斜杠转义、或由变量 `$tv` 展开产生时，都不会走这条保留字路径。掌握这一条规则，前面所有看似孤立的怪现象都能自己推导出来。

第十行 `time_cmd_wrapper_function_stable=true` 给出了既保留 `time` 保留字语义、又能像普通函数一样动态传参的标准封装。定义 `time_cmd() { time "$@"; }`：函数名用的是普通标识符 `time_cmd`（不碰保留字命名冲突，也不要求 `function` 特殊语法），函数体内部的 `time` 是写在函数定义源码里的**未加引号字面词且位于命令起始位置**，所以每次调用函数时它都稳定被当作计时保留字执行；`"$@"` 双引号包裹的特殊参数则把调用方传入的每个参数连同空格边界原样传给被计时命令（避免无引号 `$@` 造成的分词和通配展开问题）。脚本固定 `TIMEFORMAT` 设为 `'FN_WRAP_TF'`，把两次连续调用 `{ time_cmd printf 'FW_OUT\n'; time_cmd :; } >o_fw 2>e_fw` 放进同一个花括号组并用组级重定向分别收 stdout 和 stderr：结果 `o_fw` 内容精确为 `'FW_OUT'`（第一次调用的 `printf` 输出进入 stdout，第二次调用的 `:` 无 stdout），计时文件 `e_fw` 经 `mapfile` 读入行数精确为 **2 行**，且第 1 行和第 2 行内容都精确是 `'FN_WRAP_TF'`。连续两次调用每次恰好产出一份计时报告，互不串扰也不漏抓。相比之下用变量 `$tv` 拼 `time` 会报 127、用 `'time'` 加引号会失去计时，只有这种函数体内写字面 `time "$@"` 的封装能在保留全部参数边界的同时稳定保留关键字计时；若还想集中开关计时格式，调用方统一管理或临时调整 `TIMEFORMAT` 即可，所有调用点无需逐个改动。

## 注意事项与适用边界

- 捕获计时务必写 `{ time ...; } 2>file`，不要把 `2>file` 直接挂在 `time cmd` 尾部，也不要给计时内部命令乱加 `2>/dev/null` 期待顺手吞掉计时报告。
- 计时报告含真实耗时数字，测试或快照比较时绝不要硬编码毫秒/小数具体值；断言格式时用固定字面 `TIMEFORMAT` 标签，或用把每个数字字符替换为同一字母的归一化骨架。
- 精度位数存在跨版本差异：Bash 5.3 最高支持 6 位小数，5.2 最高 3 位；跨平台脚本若对精度位数敏感，用 `BASH_VERSINFO` 判断或退回统一的 `time -p` 再解析数值列。
- 非交互脚本里测别名必须开 `shopt -s expand_aliases` 并把 alias 定义与调用分写在不同行；排查线上 `time` 行为反常先查 `alias time` 是否把保留字替换成了别的命令。

