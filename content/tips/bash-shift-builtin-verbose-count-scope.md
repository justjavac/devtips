---
title: Bash shift 失败原子性、shift_verbose 与跨版本差异
slug: bash-shift-builtin-verbose-count-scope
summary: shift 越界失败参数不变；非数字计数返回码跨版本不同，函数位置参数独立不继承外层。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-21'
publishedAt: '2026-08-21'
tags:
- bash
- shell
- parameters
---

本篇系统讲 Bash 内建命令 shift（按计数左移消费位置参数）与 shopt 开关 shift_verbose 的真实行为：默认移 1、恰好移空、越界与负数或非数字失败时的位置参数原子不变性、stderr 诊断何时静默、返回码在 Bash 5.2 与 5.3 之间的差异，以及函数、子 shell 与管道里的参数作用域隔离。

先划清与选项解析专文的边界：getopts 循环解析短选项、静默模式与 OPTIND 递进已有 bash-getopts-silent-optind-optarg-cases 专文详细展开，这里只用一句话点明两者关系——getopts 只递增 OPTIND 索引而不自动从 $@ 中移走参数，所以 getopts 循环结束后常见的收尾惯例是执行一次 shift 加算术展开（把 OPTIND 减 1 作为要移掉的个数，形如 shift "$((OPTIND - 1))"），本篇不展开 getopts 本身，专攻内建 shift 消费位置参数的语义。shift 只改变 $1 到 $@ 这一串位置参数，脚本名或调用名 $0 永远不在移动范围内（实测 shift 前后 $0 字符串完全相等）。它不带 n 时默认移动 1 个，n 为 0 时是返回 0 且参数不变的成功空操作，n 恰好等于当前参数个数 $# 时正常成功并把 $@ 清空，只有 n 大于 $# 才是越界失败。

shift 最容易让脚本作者放松警惕的特点是：默认状态下越界失败是完全静默的。在默认关闭的 shift_verbose 下，对 3 个参数执行 shift 5 或者在空参数列表上执行 shift 1，返回码非零但 stderr 一个字节都不写，而且位置参数 $#、$1 到末尾一个都没少——失败是原子的，不会先弹掉一部分再报错。打开 shopt -s shift_verbose 后，这类纯数值越界失败才会在 stderr 输出诊断，返回码和参数不变性保持不变。但请注意开关只管得住这一类失败：负数 shift -1、加双横线后的 shift -- -1 以及非数字字符串 shift abc 在 shift_verbose 关闭时照样往 stderr 输出诊断信息，因为它们触发的是选项解析或操作数非法检查，不走越界静默分支。

跨版本与作用域是另外两个实战重灾区。返回码方面，本机双端实测 Bash 5.3.20 与 Git Bash 5.2.26 在数值越界和负数计数失败时都返回 1，但对非数字字符串（如 shift abc）、十六进制外观字符串（shift 0x2）以及超出整数范围的超大数字，Bash 5.3.20 返回 2 而 Git Bash 5.2.26 返回 1——写可移植脚本必须只判断返回码非零，绝不能死记等于 1 或打印原始码当固定输出。作用域方面，函数有自己独立的位置参数栈帧，调用时不传实参函数内 $# 直接从 0 开始，传 "$@" 拿到的也是副本；哪怕在函数里执行 set -- 或失败 shift 后用 printf 把返回码刷成 0，外层参数和函数返回状态也都有明确规则可循，这些本篇全部用直接调用重定向到临时文件的方式实测分离清楚。

## 操作与核心参数

核心代码在 mktemp -d 临时目录与 EXIT trap 保护下演示：无参 shift 默认移 1，越界 shift 5 在开关关闭时静默且参数不变、开启后有诊断，负数与非数字失败（非数字只打印非零布尔不打印原始码），函数传 "$@" 直接调用重定向的内层与外层隔离，子 shell 继承隔离，以及奇数参数连续 3 次 shift 2 仍剩同一尾参的非收敛现象。全部 8 行为固定 ASCII 短行，Bash 5.3.20 与 Git Bash 5.2.26 输出逐字节一致且 stderr 为空。

```bash
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
shopt -u shift_verbose
set -- a b c
shift 2>"$tmp/err_def"
printf 'default_shift: n=%s first=%s\n' "$#" "$1"
set -- a b c
shift 5 2>"$tmp/err_off"
rc_off=$?
esz_off=$(wc -c < "$tmp/err_off")
printf 'overrun_off: rc_nonzero=%s n=%s silent=%s\n' "$([[ $rc_off -ne 0 ]] && echo 1 || echo 0)" "$#" "$([[ $esz_off -eq 0 ]] && echo 1 || echo 0)"
shopt -s shift_verbose
shift 5 2>"$tmp/err_on"
esz_on=$(wc -c < "$tmp/err_on")
shopt -u shift_verbose
printf 'overrun_on: n=%s noisy=%s\n' "$#" "$([[ $esz_on -gt 0 ]] && echo 1 || echo 0)"
set -- r s t
shift -1 2>"$tmp/err_neg"
esz_neg=$(wc -c < "$tmp/err_neg")
printf 'neg_count: n=%s has_diag=%s\n' "$#" "$([[ $esz_neg -gt 0 ]] && echo 1 || echo 0)"
set -- m n
shift abc 2>"$tmp/err_str"
rc_str=$?
printf 'nonnumeric: rc_nonzero=%s n=%s\n' "$([[ $rc_str -ne 0 ]] && echo 1 || echo 0)" "$#"
set -- A B C
f_demo() { shift 2>"$tmp/err_f"; printf 'in:%s:%s' "$#" "$1"; }
f_demo "$@" >"$tmp/f_out"
printf 'fn_direct: text=%s outer_n=%s outer_1=%s\n' "$(cat "$tmp/f_out")" "$#" "$1"
set -- X Y Z
( shift 2 2>"$tmp/err_sub"; printf 'in:%s:%s' "$#" "$1" ) >"$tmp/s_out"
printf 'subshell: text=%s outer_n=%s outer_1=%s\n' "$(cat "$tmp/s_out")" "$#" "$1"
set -- --mode fast --tail
for _ in 1 2 3; do shift 2 2>"$tmp/err_loop" || true; done
printf 'naive_loop_3_iters: still_n=%s still_1=%s\n' "$#" "$1"
shopt -u shift_verbose
```

| 操作 / 选项开关 | 作用与默认行为 | 实测结果与跨版本边界 |
|---|---|---|
| 裸 `shift`（省略计数） | 默认移动 1 个位置参数，$0 不动 | a b c 移动后剩 2 个且 $1 为 b，返回码 0，stderr 为 0 字节 |
| `shift 0` 与 `shift $#` | 零计数为不动空操作；移满当前个数则清空参数 | shift 0 后参数与个数不变且返回 0；恰好移完所有参数返回 0 且 $# 变 0 |
| 数值越界 `shift 5` | 要求移动的个数大于当前 $# 时失败，位置参数原子不变 | shift_verbose 关闭时 stderr 为 0 字节；开启后 stderr 大于 0 字节；两种状态 $# 均不变 |
| 空参数下 `shift 1` | $# 已为 0 时继续移动同样原子失败 | 开关关闭时静默失败且 $# 保持 0；开关开启时 stderr 有诊断，参数不变 |
| 负数与双横线负数 | 负数计数不允许；以短横线开头先走内建选项解析 | shift -1 与 shift -- -1 在开关两种状态下 stderr 都大于 0，$# 不变，双端实测返回码均为 1 |
| 非数字与溢出计数 | 非整数字符串、0x2 外观串或超大整数作为计数被拒绝 | 两端 stderr 均大于 0 且参数不变；返回码 Bash 5.3.20 为 2、Git Bash 5.2.26 为 1，脚本只判非零 |
| `shift_verbose` 开关 | shopt 管理的 shell 选项，控制数值越界失败的诊断输出 | 默认关闭；只控制 stderr 是否输出越界诊断，不改变失败返回码，也不改变失败时参数不变性 |

## 解析成对选项参数并防止奇数落单引发静默死循环

设想你在写一个支持成对参数的内部部署包装脚本，调用方按名称值对传参，例如脚本参数依次是模式名与模式值、端口名与端口号，末尾偶尔还可能跟一个单独的收尾标志参数。脚本里用循环每次取前两个参数做校验后调用内层函数，然后执行 shift 2 消费这一对。某一天测试环境只传了三个参数（一对完整参数加一个单独的尾部参数名），CI 任务突然卡死直到超时，而且标准错误里一片空白、看不到任何报错，最后只能靠外部超时杀掉进程——这正是奇数参数配未检查的 shift 2 导致的典型静默死循环。

根因在 Bash 的默认设计里环环相扣：循环条件写成只看参数个数大于 0 时，只要尾部还剩 1 个落单参数，条件就持续为真；循环体末尾执行 shift 2 要求移走 2 个但只剩 1 个，属于数值越界失败，返回码非零却不改变位置参数（剩的还是那 1 个参数），又因为 shift_verbose 默认关闭，stderr 一个字节都没有；如果 shift 失败状态没有被立即检查，后面的 printf 或日志语句还会把当前命令退出码刷成 0，连 set -e 之类的环境都救不了这种被掩盖的失败。本套沙盒脚本用有界 3 次迭代安全复现了这一状态不收敛：3 次之后参数个数仍是 1、第一个参数仍是原来的尾部参数，每次 stderr 都是 0 字节。

生产环境的正确改法是把「先验长度、先读值、再移位、查状态」四步固定下来。循环条件保留参数个数大于 0，但进入循环体第一件事是检查剩余参数是否足够当前消费单元：若 $# 小于 2（例如不满足成对参数最小长度 2），立即把这唯一的落单参数记录为参数缺失值错误并退出非零状态或跳出循环交由上层报错，绝不让循环空转；若长度足够，先把 $1 和 $2 读入两个局部变量保存，然后执行 shift 2 并在同一行立即检查它的退出状态（例如失败时立刻报错返回，注意把诊断输出重定向到临时文件或明确的错误日志流，不要留下未检查的中间命令把状态码刷掉）。作为额外防线，可以在脚本参数解析段开启 shopt -s shift_verbose，让开发期调试时的越界错误直接在终端暴露原因，但上线逻辑正确性必须依靠显式长度判断和状态检查，不能依赖人眼去看 stderr。收尾时若之前临时改过 shell 选项，记得恢复 shopt -u shift_verbose 并用 trap 清理临时目录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

shopt -u shift_verbose

set -- a b c
z0_before=$0
shift 2>"$tmp/err_default"
rc_def=$?
esz_def=$(wc -c < "$tmp/err_default")
ok_1=0
if [[ $rc_def -eq 0 && $# -eq 2 && "$1" == "b" && "$0" == "$z0_before" && "$esz_def" -eq 0 ]]; then
  ok_1=1
fi

set -- p q r
shift 2 2>"$tmp/err_two"
rc_two=$?
n_two=$#
first_two=$1
shift 0 2>"$tmp/err_zero"
rc_zero=$?
n_zero=$#
first_zero=$1
esz_two=$(wc -c < "$tmp/err_two")
esz_zero=$(wc -c < "$tmp/err_zero")
ok_2=0
if [[ $rc_two -eq 0 && $n_two -eq 1 && "$first_two" == "r" && $rc_zero -eq 0 && $n_zero -eq 1 && "$first_zero" == "r" && "$esz_two" -eq 0 && "$esz_zero" -eq 0 ]]; then
  ok_2=1
fi

set -- one two
shift 2 2>"$tmp/err_exact_all"
rc_all=$?
n_all=$#
esz_all=$(wc -c < "$tmp/err_exact_all")
ok_3=0
if [[ $rc_all -eq 0 && $n_all -eq 0 && "$esz_all" -eq 0 ]]; then
  ok_3=1
fi

shopt -u shift_verbose
set -- a b c
shift 5 2>"$tmp/err_over_off"
rc_off=$?
n_off=$#
esz_off=$(wc -c < "$tmp/err_over_off")
words_off="$1 $2 $3"
shopt -s shift_verbose
shift 5 2>"$tmp/err_over_on"
rc_on=$?
n_on=$#
esz_on=$(wc -c < "$tmp/err_over_on")
words_on="$1 $2 $3"
shopt -u shift_verbose
ok_4=0
if [[ $rc_off -ne 0 && $n_off -eq 3 && $esz_off -eq 0 && $rc_on -ne 0 && $n_on -eq 3 && $esz_on -gt 0 && "$words_off" == "a b c" && "$words_on" == "a b c" ]]; then
  ok_4=1
fi

shopt -u shift_verbose
set --
shift 1 2>"$tmp/err_emp_off"
rc_eoff=$?
esz_eoff=$(wc -c < "$tmp/err_emp_off")
shopt -s shift_verbose
shift 1 2>"$tmp/err_emp_on"
rc_eon=$?
n_eon=$#
esz_eon=$(wc -c < "$tmp/err_emp_on")
shopt -u shift_verbose
ok_5=0
if [[ $rc_eoff -ne 0 && $esz_eoff -eq 0 && $rc_eon -ne 0 && $n_eon -eq 0 && $esz_eon -gt 0 && $# -eq 0 ]]; then
  ok_5=1
fi

shopt -u shift_verbose
set -- r s t
shift -1 2>"$tmp/err_neg_off"
rc_noff=$?
esz_noff=$(wc -c < "$tmp/err_neg_off")
shopt -s shift_verbose
shift -1 2>"$tmp/err_neg_on"
rc_non=$?
esz_non=$(wc -c < "$tmp/err_neg_on")
shopt -u shift_verbose
ok_6=0
if [[ $rc_noff -ne 0 && $rc_non -ne 0 && $# -eq 3 && "$1" == "r" && $esz_noff -gt 0 && $esz_non -gt 0 ]]; then
  ok_6=1
fi

shopt -u shift_verbose
set -- m n
shift abc 2>"$tmp/err_str_off"
rc_soff=$?
esz_soff=$(wc -c < "$tmp/err_str_off")
shopt -s shift_verbose
shift abc 2>"$tmp/err_str_on"
rc_son=$?
esz_son=$(wc -c < "$tmp/err_str_on")
shopt -u shift_verbose
ok_7=0
if [[ $rc_soff -ne 0 && $rc_son -ne 0 && $# -eq 2 && "$1" == "m" && "$2" == "n" && $esz_soff -gt 0 && $esz_son -gt 0 ]]; then
  ok_7=1
fi

set -- A B C
f_noarg() { shift 2>"$tmp/err_fn_noarg"; printf 'fn_n=%s' "$#"; }
f_noarg >"$tmp/out_fn_noarg"
f_noarg_rc=$?
f2() { shift 2>"$tmp/err_f2"; printf 'in:%s:%s' "$#" "$1"; }
f2 "$@" >"$tmp/out_f2"
f2_rc=$?
fn_text=$(cat "$tmp/out_fn_noarg")
f2_text=$(cat "$tmp/out_f2")
ok_8=0
if [[ "$fn_text" == "fn_n=0" && $f_noarg_rc -eq 0 && "$f2_text" == "in:2:B" && $f2_rc -eq 0 && $# -eq 3 && "$1" == "A" ]]; then
  ok_8=1
fi

set -- A B C
f_set() { set -- Z Y; printf 'inner:%s:%s' "$#" "$1" >"$tmp/out_fs"; }
f_set
fs_text=$(cat "$tmp/out_fs")
fs_outer_n=$#
fs_outer_1=$1
f_mask() { shift 2>"$tmp/err_fmask"; printf 'done' >"$tmp/out_fmask"; }
f_mask
rc_mask=$?
f_keep() { shift 2>"$tmp/err_fkeep" || return; }
f_keep
rc_keep=$?
ok_9=0
if [[ "$fs_text" == "inner:2:Z" && $fs_outer_n -eq 3 && "$fs_outer_1" == "A" && $rc_mask -eq 0 && $rc_keep -ne 0 ]]; then
  ok_9=1
fi

set -- X Y Z
( shift 2 2>"$tmp/err_sub"; printf 'sub_n=%s sub_1=%s\n' "$#" "$1" ) >"$tmp/out_sub"
sub_rc=$?
sub_text=$(cat "$tmp/out_sub")
esz_sub=$(wc -c < "$tmp/err_sub")
shopt -u shift_verbose
shopt -q shift_verbose
verbose_off_rc=$?
ok_10=0
if [[ $sub_rc -eq 0 && "$sub_text" == "sub_n=1 sub_1=Z" && $# -eq 3 && "$1" == "X" && $esz_sub -eq 0 && $verbose_off_rc -ne 0 ]]; then
  ok_10=1
fi

failed=""
[[ $ok_1 -eq 1 ]] || failed="$failed 1"
[[ $ok_2 -eq 1 ]] || failed="$failed 2"
[[ $ok_3 -eq 1 ]] || failed="$failed 3"
[[ $ok_4 -eq 1 ]] || failed="$failed 4"
[[ $ok_5 -eq 1 ]] || failed="$failed 5"
[[ $ok_6 -eq 1 ]] || failed="$failed 6"
[[ $ok_7 -eq 1 ]] || failed="$failed 7"
[[ $ok_8 -eq 1 ]] || failed="$failed 8"
[[ $ok_9 -eq 1 ]] || failed="$failed 9"
[[ $ok_10 -eq 1 ]] || failed="$failed 10"

if [[ -n "$failed" ]]; then
  printf 'failed basic indices:%s\n' "$failed"
  exit 1
fi

shopt -u shift_verbose
printf '%s\n' \
  default_shift_one_ok=true \
  shift_two_and_zero_count_ok=true \
  shift_exact_all_clears_ok=true \
  overrun_atomic_and_verbose_ok=true \
  empty_positional_shift_verbose_ok=true \
  negative_count_stderr_behavior_ok=true \
  nonnumeric_count_portable_nonzero_ok=true \
  function_scope_direct_call_ok=true \
  function_set_and_return_mask_ok=true \
  subshell_inherits_and_isolates_ok=true
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_shift_one_ok=true
shift_two_and_zero_count_ok=true
shift_exact_all_clears_ok=true
overrun_atomic_and_verbose_ok=true
empty_positional_shift_verbose_ok=true
negative_count_stderr_behavior_ok=true
nonnumeric_count_portable_nonzero_ok=true
function_scope_direct_call_ok=true
function_set_and_return_mask_ok=true
subshell_inherits_and_isolates_ok=true
```

![Bash shift 失败原子性、shift_verbose 与跨版本差异 终端实测输出截图](/images/bash-shift-builtin-verbose-count-scope-output.png)

第 1 行 `default_shift_one_ok=true` 验证省略参数的默认行为：set -- a b c 后裸写 shift 返回码为 0，剩余 $# 精确为 2 且 $1 变为 b；脚本同时记录并比较了前后的 $0（脚本名本身）字符串完全一致，并检查 stderr 重定向文件字节数为 0——shift 只移动 $1 到 $@ 的位置参数，永远不会把 $0 移掉。 第 2 行 `shift_two_and_zero_count_ok=true` 覆盖显式计数与零计数：对 p q r 执行 shift 2 后返回码为 0、$# 精确为 1 且 $1 为 r；紧接着执行 shift 0，返回码仍为 0，$# 仍是 1 且 $1 仍是 r 没有变化，shift 2 与 shift 0 两次重定向到的 stderr 文件字节数都精确等于 0。shift 0 是一个完全无副作用的成功空操作。 第 3 行 `shift_exact_all_clears_ok=true` 核对「恰好移完」与「越界失败」的清晰分界：只有两个参数 one two 时执行 shift 2，返回码为 0、$# 变为 0 且 stderr 重定向文件为 0 字节——要求移动的数量恰好等于当前 $# 时属于正常成功并把 $@ 清空，只有要求移动的数量严格大于当前 $# 才算越界失败，两者绝不可混为一谈。

第 4 行 `overrun_atomic_and_verbose_ok=true` 是失败原子性与诊断开关的核心证据：在 3 个参数 a b c 上执行 shift 5，shift_verbose 关闭时返回码非零（实测 1），$# 仍为 3 且 $1、$2、$3 拼回仍是原样的 a b c，而 stderr 重定向文件字节数精确为 0（完全静默）；随后开启 shopt -s shift_verbose 再执行 shift 5，返回码与 $# 和参数内容依然不变，但 stderr 文件字节数变为大于 0。测试结束脚本显式 shopt -u shift_verbose 恢复了默认关闭状态。 第 5 行 `empty_positional_shift_verbose_ok=true` 把原子失败放到 $# 已经为 0 的边界：先用 set -- 清空位置参数，在 shift_verbose 关闭时执行 shift 1，返回码非零、stderr 字节数为 0；开启后再执行 shift 1，返回码仍非零、$# 仍为 0，但 stderr 字节数大于 0。可见空列表上的失败同样不改变位置参数，唯一被开关控制的是数值越界诊断是否写 stderr。

第 6 行 `negative_count_stderr_behavior_ok=true` 纠正「shift_verbose 关掉后所有 shift 失败都静默」的误解：在 r s t 三个参数上测试 shift -1，无论 shift_verbose 关闭还是开启，$# 都保持 3、$1 保持 r，但 stderr 字节数在两种开关状态下都大于 0。原因是 -1 以连字符开头，会先进入内建命令的选项解析路径产生非法选项或用法诊断，不走纯数值越界那条受 shift_verbose 静默的分支。 第 7 行 `nonnumeric_count_portable_nonzero_ok=true` 处理非数字计数并遵守跨版本纪律：在 m n 上执行 shift abc，开关关闭与开启时返回码都非零、$# 都为 2 且两个原参数不变、stderr 字节数都大于 0。注意同一台机器上 Bash 5.3.20 给它的返回码是 2，而 Git Bash 5.2.26 是 1，所以脚本只断言 rc 非零而不断言具体整数，也绝不把原始返回码整数打印到标准输出，保证两端 10 行输出逐字节相同。 第 8 行 `function_scope_direct_call_ok=true` 用重定向到临时文件的直接调用（不用命令替换包起来）证明函数位置参数独立。外层 set -- A B C 后，不传实参直接调用 f_noarg（函数内先 shift 再打印 $#）得到文本 fn_n=0——函数内起始 $# 是 0 而非继承外层的 3，空参数上的 shift 失败后紧跟 printf 还把函数最终返回码刷成了 0。把外层参数以 f2 "$@" 传给第二个函数再直接调用，函数内 shift 后打印 in:2:B，外层 $# 仍是 3、$1 仍是 A，证明隔离来自函数自身保存恢复的位置参数栈帧，而不是子 shell。

第 9 行 `function_set_and_return_mask_ok=true` 从两个细节加固函数边界：函数 f_set 内部执行 set -- Z Y 并打印 inner:2:Z，返回后外层仍是 $# 为 3、$1 为 A——函数内重设位置参数同样只改自己的位置参数栈；返回码对比组里 f_mask 在失败的 shift 后紧跟成功的 printf，外层拿到的函数返回码是 0（典型失败被后续命令掩盖），而 f_keep 写成 shift 失败后立刻 || return，外层拿到非零返回码，证明检查或透传退出状态码必须紧跟 shift 本身。 第 10 行 `subshell_inherits_and_isolates_ok=true` 与函数形成鲜明对照：外层 set -- X Y Z 后执行子 shell ( shift 2 ... ) 重定向输出到临时文件，子 shell 内一开始继承了外层的 3 个参数，移动 2 个后子 shell 内文本为 sub_n=1 sub_1=Z；子 shell 结束后外层 $# 仍为 3、$1 仍为 X，且子 shell 内 shift 2 的 stderr 字节数为 0。脚本最后还用 shopt -q shift_verbose 确认开关已恢复关闭（查询返回非零），清理 EXIT trap 自动删除整个临时目录。

## 常见报错与排查对照

下面这张排查表列出 shift 在越界、负数、非数字、跨版本返回码、函数返回码掩盖和循环消费上的常见症状与根因，便于按现象快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 循环卡死不退、stderr 无报错且剩余参数一直不变 | 奇数参数下执行 shift 2 越界静默失败，循环条件仍只看参数个数大于 0 | 循环开头先查 $# 是否大于等于 2，不足时显式报缺值错误并退出；同时开启 shift_verbose 辅助定位 |
| shift 明明失败了但外层检查函数返回值却是 0 | 函数内 shift 失败后紧跟了 printf 或赋值等返回 0 的命令 | 把 shift 结果用失败即返回分支立即接住（或先把状态码存进局部变量），不要让后续命令覆盖 |
| 以为函数内 shift 只会因 subshell 才不影响外层 | 误把函数局部位置参数隔离当成命令替换子 shell 隔离 | 直接调用函数并把输出重定向到文件（不包命令替换）验证：外层参数不变是因为函数参数栈帧独立 |
| 写了判断返回码等于 1 的脚本换 Bash 版本后失效 | 非数字或溢出计数的返回码在 Bash 5.3 为 2、在 Bash 5.2 为 1 | 统一用非零判断（或条件取反形式）检查失败，不把具体非零数字写死进可移植脚本 |
| 误以为给 shift 加双横线后 -1 就能倒着移动参数 | shift 不支持负数计数，-- 只结束选项标志解析不改变数值约束 | shift -- -1 仍失败且参数不变；回退位置参数请重新 set -- 保存的参数列表而非负数 shift |
| 子 shell 里 shift 有效、函数里裸调却发现参数没了 | 混淆了子 shell 继承外层 $@ 与函数默认拿独立空参数集两条规则 | 记住子 shell 继承位置参数但隔离修改；函数需要外层参数时必须显式传 "$@"，函数内再 shift |
| 管道里花括号组移位后外层参数也变了或相反 | 误判花括号组是否运行在子 shell：接管道与纯花括号行为不同 | 纯花括号组在当前 shell 执行会直接改外层；管道左侧组默认在子 shell 执行，改动不传到外层 |

## 数值解析边界、管道与函数嵌套下的位置参数隔离

进阶脚本在 Bash 5.3.20 与 Git Bash 5.2.26 双端各跑多轮验证逐字节一致：覆盖 --、前导正号与前导零的计数解析、十六进制外观与整数溢出的跨版本非零契约、双横线后负数仍报错，并用三层嵌套函数精确记录位置参数栈帧的保存恢复、对比管道花括号组与纯花括号组、界定部分成功后失败的原子参照点，最后给出安全终止的成对消费循环。

```bash
#!/usr/bin/env bash

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

shopt -u shift_verbose

set -- a b c d e
shift -- 2 2>"$tmp/err_dd2"
rc_dd2=$?
n_dd2=$#
first_dd2=$1
esz_dd2=$(wc -c < "$tmp/err_dd2")
set -- a b c d e
shift +2 2>"$tmp/err_plus2"
rc_p2=$?
n_p2=$#
first_p2=$1
esz_p2=$(wc -c < "$tmp/err_plus2")
ok_1=0
if [[ $rc_dd2 -eq 0 && $n_dd2 -eq 3 && "$first_dd2" == "c" && "$esz_dd2" -eq 0 && $rc_p2 -eq 0 && $n_p2 -eq 3 && "$first_p2" == "c" && "$esz_p2" -eq 0 ]]; then
  ok_1=1
fi

set -- a b c d e
shift 02 2>"$tmp/err_lz02"
rc_lz=$?
n_lz=$#
first_lz=$1
esz_lz=$(wc -c < "$tmp/err_lz02")
ok_2=0
if [[ $rc_lz -eq 0 && $n_lz -eq 3 && "$first_lz" == "c" && "$esz_lz" -eq 0 ]]; then
  ok_2=1
fi

shopt -u shift_verbose
set -- a b c d e
shift 0x2 2>"$tmp/err_hex"
rc_hex=$?
n_hex=$#
esz_hex=$(wc -c < "$tmp/err_hex")
shift 99999999999999999999 2>"$tmp/err_big"
rc_big=$?
n_big=$#
esz_big=$(wc -c < "$tmp/err_big")
shopt -s shift_verbose
shift 99999999999999999999 2>"$tmp/err_big_on"
rc_big_on=$?
esz_big_on=$(wc -c < "$tmp/err_big_on")
shopt -u shift_verbose
ok_3=0
if [[ $rc_hex -ne 0 && $n_hex -eq 5 && $esz_hex -gt 0 && $rc_big -ne 0 && $n_big -eq 5 && $esz_big -gt 0 && $rc_big_on -ne 0 && $# -eq 5 && $esz_big_on -gt 0 && "$1" == "a" ]]; then
  ok_3=1
fi

shopt -u shift_verbose
set -- a b c d
shift -- -1 2>"$tmp/err_ddneg_off"
rc_ddn_off=$?
esz_ddn_off=$(wc -c < "$tmp/err_ddneg_off")
shopt -s shift_verbose
shift -- -1 2>"$tmp/err_ddneg_on"
rc_ddn_on=$?
esz_ddn_on=$(wc -c < "$tmp/err_ddneg_on")
shopt -u shift_verbose
ok_4=0
if [[ $rc_ddn_off -ne 0 && $rc_ddn_on -ne 0 && $# -eq 4 && "$1" == "a" && $esz_ddn_off -gt 0 && $esz_ddn_on -gt 0 ]]; then
  ok_4=1
fi

shopt -u shift_verbose
set -- L1 L2 L3
inner_f() { shift 2>"$tmp/err_inner"; printf 'inner_n=%s inner_1=%s' "$#" "${1-}"; }
mid_f() {
  printf 'mid_start:%s:%s|' "$#" "$1" >"$tmp/nest_log"
  inner_f >>"$tmp/nest_log"
  printf '|mid_after_bare:%s:%s|' "$#" "$1" >>"$tmp/nest_log"
  inner_f "$@" >>"$tmp/nest_log"
  printf '|mid_end:%s:%s' "$#" "$1" >>"$tmp/nest_log"
}
mid_f X1 X2
nest_log=$(cat "$tmp/nest_log")
esz_inner=$(wc -c < "$tmp/err_inner")
ok_5=0
if [[ "$nest_log" == "mid_start:2:X1|inner_n=0 inner_1=|mid_after_bare:2:X1|inner_n=1 inner_1=X2|mid_end:2:X1" && $# -eq 3 && "$1" == "L1" && $esz_inner -eq 0 ]]; then
  ok_5=1
fi

set -- a b c
{ shift 2 2>"$tmp/err_pipe"; printf 'pipe_in:%s:%s' "$#" "$1"; } | cat >"$tmp/pipe_out"
pipe_text=$(cat "$tmp/pipe_out")
pipe_outer_n=$#
pipe_outer_1=$1
esz_pipe=$(wc -c < "$tmp/err_pipe")
set -- a b c
{ shift 1 2>"$tmp/err_brace"; }
brace_n=$#
brace_1=$1
esz_brace=$(wc -c < "$tmp/err_brace")
ok_6=0
if [[ "$pipe_text" == "pipe_in:1:c" && $pipe_outer_n -eq 3 && "$pipe_outer_1" == "a" && $esz_pipe -eq 0 && $brace_n -eq 2 && "$brace_1" == "b" && $esz_brace -eq 0 ]]; then
  ok_6=1
fi

set -- a b c d e
shift 2 2>"$tmp/err_s2"
rc_s2=$?
n_after_s2=$#
first_after_s2=$1
shopt -u shift_verbose
shift 5 2>"$tmp/err_s5"
rc_s5=$?
n_after_s5=$#
first_after_s5=$1
esz_s5=$(wc -c < "$tmp/err_s5")
shift 3 2>"$tmp/err_s3"
rc_s3=$?
n_after_s3=$#
ok_7=0
if [[ $rc_s2 -eq 0 && $n_after_s2 -eq 3 && "$first_after_s2" == "c" && $rc_s5 -ne 0 && $n_after_s5 -eq 3 && "$first_after_s5" == "c" && "$esz_s5" -eq 0 && $rc_s3 -eq 0 && $n_after_s3 -eq 0 ]]; then
  ok_7=1
fi

shopt -u shift_verbose
set -- --mode fast --tail
iters_off=0
for i in 1 2 3; do
  shift 2 2>"$tmp/err_naive_off_$i" || true
  iters_off=$((iters_off + 1))
done
n_naive_off=$#
esz_n1=$(wc -c < "$tmp/err_naive_off_1")
esz_n3=$(wc -c < "$tmp/err_naive_off_3")
shopt -s shift_verbose
shift 2 2>"$tmp/err_naive_on_1" || true
esz_naive_on=$(wc -c < "$tmp/err_naive_on_1")
shopt -u shift_verbose
ok_8=0
if [[ $iters_off -eq 3 && $n_naive_off -eq 1 && "$1" == "--tail" && $esz_n1 -eq 0 && $esz_n3 -eq 0 && $esz_naive_on -gt 0 ]]; then
  ok_8=1
fi

set -- --mode fast --port 8080 --tail
pairs=0
leftover_detected=0
shift_ok=1
while [[ $# -gt 0 ]]; do
  if [[ $# -lt 2 ]]; then
    leftover_detected=1
    break
  fi
  shift 2 2>"$tmp/err_safe_guard" || { shift_ok=0; break; }
  pairs=$((pairs + 1))
done
safe_n=$#
safe_1=$1
esz_safe=$(wc -c < "$tmp/err_safe_guard")
set -- a 1 b 2
ok_count=0
while [[ $# -gt 0 ]]; do
  shift 2 2>"$tmp/err_okp" || break
  ok_count=$((ok_count + 1))
done
even_rem_n=$#
ok_9=0
if [[ $pairs -eq 2 && $leftover_detected -eq 1 && $shift_ok -eq 1 && $safe_n -eq 1 && "$safe_1" == "--tail" && $esz_safe -eq 0 && $ok_count -eq 2 && $even_rem_n -eq 0 ]]; then
  ok_9=1
fi

shopt -u shift_verbose
set -- only
shift 1 2>"$tmp/err_one_exact"
rc_one=$?
n_one=$#
set -- single
shift 2 2>"$tmp/err_two_over"
rc_two_over=$?
n_two_over=$#
esz_one=$(wc -c < "$tmp/err_one_exact")
esz_two_over=$(wc -c < "$tmp/err_two_over")
shopt -q shift_verbose
verbose_still_off=$?
ok_10=0
if [[ $rc_one -eq 0 && $n_one -eq 0 && $rc_two_over -ne 0 && $n_two_over -eq 1 && $esz_one -eq 0 && $esz_two_over -eq 0 && $verbose_still_off -ne 0 ]]; then
  ok_10=1
fi

failed=""
[[ $ok_1 -eq 1 ]] || failed="$failed 1"
[[ $ok_2 -eq 1 ]] || failed="$failed 2"
[[ $ok_3 -eq 1 ]] || failed="$failed 3"
[[ $ok_4 -eq 1 ]] || failed="$failed 4"
[[ $ok_5 -eq 1 ]] || failed="$failed 5"
[[ $ok_6 -eq 1 ]] || failed="$failed 6"
[[ $ok_7 -eq 1 ]] || failed="$failed 7"
[[ $ok_8 -eq 1 ]] || failed="$failed 8"
[[ $ok_9 -eq 1 ]] || failed="$failed 9"
[[ $ok_10 -eq 1 ]] || failed="$failed 10"

if [[ -n "$failed" ]]; then
  printf 'failed adv indices:%s\n' "$failed"
  exit 1
fi

shopt -u shift_verbose
printf '%s\n' \
  end_of_options_and_plus_count_ok=true \
  leading_zero_two_moves_two_ok=true \
  hex_and_overflow_portable_nonzero_ok=true \
  double_dash_negative_still_fails_ok=true \
  nested_function_positional_stack_ok=true \
  pipeline_vs_brace_scope_ok=true \
  prior_success_kept_on_later_failure_ok=true \
  naive_odd_pair_loop_nonprogress_ok=true \
  guarded_pair_loop_terminates_ok=true \
  exact_boundary_and_verbose_restored_ok=true
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
end_of_options_and_plus_count_ok=true
leading_zero_two_moves_two_ok=true
hex_and_overflow_portable_nonzero_ok=true
double_dash_negative_still_fails_ok=true
nested_function_positional_stack_ok=true
pipeline_vs_brace_scope_ok=true
prior_success_kept_on_later_failure_ok=true
naive_odd_pair_loop_nonprogress_ok=true
guarded_pair_loop_terminates_ok=true
exact_boundary_and_verbose_restored_ok=true
```

第 1 行 `end_of_options_and_plus_count_ok=true` 实测计数前的选项终止标记与前导正号：在 5 个参数 a b c d e 上分别执行 shift -- 2 和 shift +2，两端（Bash 5.3.20 与 Git Bash 5.2.26）返回码都为 0，$# 都变成 3、$1 都变成 c，stderr 文件字节数都为 0。-- 明确告诉内建命令后面不再是开关选项，+2 则被正常解析为移动个数 2。 第 2 行 `leading_zero_two_moves_two_ok=true` 验证带前导零的计数写法：在 a b c d e 上执行 shift 02，双端返回码均为 0、剩余 $# 为 3、第一个参数为 c、stderr 字节数为 0。脚本只对实测确认的 02 写精确断言，不凭猜测推广其它带前导零或进制的写法。 第 3 行 `hex_and_overflow_portable_nonzero_ok=true` 把非十进制外观与整数溢出放在一起测跨版本一致性：shift 0x2 与 shift 99999999999999999999 在两种 Bash 上都失败、$# 保持 5、$1 保持 a 且 stderr 有诊断字节；超大整数在 shift_verbose 开启时同样失败且 stderr 大于 0。关键差异是这两个非数值计数失败在 Bash 5.3.20 返回码为 2、在 Git Bash 5.2.26 为 1，所以脚本统一断言非零而不断言 1 或 2。

第 4 行 `double_dash_negative_still_fails_ok=true` 测试 shift -- -1：加上 -- 后 -1 不再被当作选项标志解析，但仍属于不允许的负数移动个数，双端返回码均非零（实测均为 1），$# 保持 4 且 $1 仍为 a；无论在 shift_verbose 关闭还是开启状态，stderr 重定向文件字节数都大于 0——即使绕过选项解析，负数值本身依然会打印诊断。 第 5 行 `nested_function_positional_stack_ok=true` 用三层调用栈精确还原位置参数的保存与恢复：外层脚本 set -- L1 L2 L3，以 X1 X2 调用 mid_f，mid_f 先记录 mid_start:2:X1；随后 mid_f 裸调 inner_f（不传参数）时内层 $# 从 0 开始（inner_n=0 inner_1= 为空，说明函数内也不继承调用者函数的参数），inner_f 里失败的 shift 在 verbose 关闭下 stderr 字节数为 0。mid_f 恢复后仍记录 mid_after_bare:2:X1；接着 inner_f "$@" 拿到参数副本移动 1 个得 inner_n=1 inner_1=X2，inner_f 返回后 mid_f 仍恢复为 2 与 X1（mid_end:2:X1），mid_f 返回后脚本外层仍是 3 与 L1——整条日志字符串与脚本里硬编码的精确期望值逐字符相等。

第 6 行 `pipeline_vs_brace_scope_ok=true` 对比极易混淆的花括号作用域：默认未开启 lastpipe 时，{ shift 2 ...; } | cat 的左侧花括号组作为管道一段运行在子 shell 中，组内 shift 后打印 pipe_in:1:c，但管道外外层仍是 $# 为 3、$1 为 a；紧接着不接管道的纯花括号组 { shift 1; } 在当前 shell 内直接执行，外层 $# 立刻变成 2、$1 变成 b。同样一对花括号接不接管道，一个隔离一个直接改当前位置参数。 第 7 行 `prior_success_kept_on_later_failure_ok=true` 精确界定原子性的参照点：5 个参数 a b c d e 先成功 shift 2（剩 3 个、$1 为 c），随后 shift 5 失败（返回码非零、stderr 在 verbose 关闭下为 0 字节），此时 $# 仍是 3、$1 仍是 c——失败调用只保证回退到本次调用前的状态，不会撤销更早之前已经成功的 shift 2；紧接着再执行 shift 3 成功返回 0 并把 $# 清到 0，证明那 3 个参数一个都没少。 第 8 行 `naive_odd_pair_loop_nonprogress_ok=true` 用有界 3 次迭代安全证明死循环根因（脚本绝不会真写死循环）：对 3 个参数 --mode fast --tail 连续做 3 次循环体等价操作 shift 2 并忽略返回码，3 次之后 $# 仍然是 1、$1 仍然是 --tail，且 shift_verbose 关闭时第 1 次与第 3 次的 stderr 文件字节数都是 0。若外层条件是 while [[ $# -gt 0 ]]，条件永远为真而状态永不收敛，脚本就会静默空转卡死；随后开启 shift_verbose 做一次 shift 2，stderr 字节数立刻大于 0，证明诊断开关能让空转显形但救不了循环逻辑。

第 9 行 `guarded_pair_loop_terminates_ok=true` 给出实测通过的两种安全循环写法。带前置长度保护的循环处理 5 个参数 --mode fast --port 8080 --tail 时，开头先判断 [[ $# -ge 2 ]]：成功移走两对后 pairs 为 2，最后一轮剩 1 个参数触发 leftover_detected = 1 并 break 退出，最终 shift_ok 为 1、剩余 $# 为 1 且 $1 为 --tail、stderr 字节数为 0（可以把剩余的落单参数名打印进自己的错误报告）。另一组直接检查 shift 返回码的写法对偶数参数 a 1 b 2 循环执行 shift 2 || break，ok_count 精确为 2 且最终 $# 为 0，正常完整消费后退出。注意实战业务循环应当先读取当前 $1 和 $2 的值再执行受保护的 shift，本脚本为隔离验证位移不变量只观察 $#。 第 10 行 `exact_boundary_and_verbose_restored_ok=true` 复核精确边界与收尾清洁度：只有 1 个参数 only 时执行 shift 1 返回 0、$# 变 0、stderr 为 0 字节；重新 set -- single 后执行 shift 2 返回非零、$# 仍为 1、stderr 在 shift_verbose 关闭下为 0 字节；最后用 shopt -q shift_verbose 验证该开关仍处于关闭状态（查询返回非零），保证脚本退出时 shell 选项环境干净。

## 注意事项与适用边界

- shift 失败默认静默（数值越界在 shift_verbose 关闭时 stderr 为 0 字节）且参数不变；成对消费奇数参数时若不检查返回值和剩余个数，while 循环会永久空转。
- shift -1 和 shift abc 不受静默待遇：即使关闭 shift_verbose，stderr 也有诊断字节。写外层脚本批量断言 stderr 为空时，所有预期失败调用都要单独重定向 stderr 到临时文件。
- 非数字、0x2 外观或超大整数计数的返回码在 Bash 5.3.20 为 2、Git Bash 5.2.26 为 1；可移植脚本和测试断言只判断非零，绝不硬编码等于 1 或 2。
- 函数不继承外层或外层函数的位置参数（不传实参时函数内 $# 从 0 起），子 shell 和默认管道段会继承但修改不外传；向函数传参用 "$@" 保留含空白的参数边界。

