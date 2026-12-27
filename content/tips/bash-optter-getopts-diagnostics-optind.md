---
title: Bash getopts：OPTERR 真值规则与 OPTIND 状态精算
slug: bash-optter-getopts-diagnostics-optind
summary: getopts 非静默遇错返回码为 0；OPTERR 按 atoi 判定，非空且为 0 才抑制 stderr。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-10'
publishedAt: '2026-08-10'
tags:
- bash
- getopts
- shell
- terminal
---

写健壮的 Bash 短选项解析器时，除了记住前导冒号静默模式，还必须吃透 OPTERR 的 atoi 真值判定、非静默报错返回 0 的状态三元组、循环结束码 1 对变量的覆写以及 OPTIND 在合并短选项簇内的滞后规律。

很多脚本作者以为 getopts 遇到未知选项就会返回非零让 `while getopts` 循环停下来，结果在 plain（非静默）模式下写了循环后整批错误参数都被吞进循环体继续跑。本机在 Cygwin Bash 5.3.20 与 Git Bash 5.2.26 双端实测完全一致：只要 optstring 不以冒号开头，遇到未知选项或缺少必需参数时，`getopts` 的退出码都是 `0`，选项变量被写成问号 `?`，于是循环体照常执行一次；而循环真正走到参数末尾返回 `1` 时，`getopts` 也会把 `ch` 覆写成 `?`。如果循环结束后还去读 `$ch`，看到问号根本分不清刚才是报错还是正常结束。

诊断输出开关 `OPTERR` 的规则比「零或非零」细腻得多。它初始值为 `1`，真值判断走的是 C 库 `atoi` 语义而不是 shell 算术求值：空字符串 `""` 会打印错误，`abc`、`0x0`、`0.9` 却抑制错误，而 `1.5` 因为 `atoi` 在点号处停下得到 1 反而会打印错误。与此同时 `OPTERR` 不会被导出给子 bash 继承，也不会在报错后变成子进程的同名变量。`OPTARG` 的状态同样藏着细节：plain 模式下遇到错误时它并不是简单被赋成空字符串，而是被直接 unset（原本预置了值也会被抹成未设置状态），这一点用 `[[ -v OPTARG ]]` 一测便知。

本篇把重心放在既有 getopts 入门文章未覆盖的诊断通道和状态机微观细节上：包括 21 组 `OPTERR` 取值的双端真值表、静默模式与前导冒号的绝对压制、`?` 字符作为合法选项名时的歧义、簇内 `OPTIND` 停驻、`OPTIND` 异常初值与越界重置、`POSIXLY_CORRECT` 不引发参数重排，以及双冒号 `a::` 与命令替换子 shell 叠加产生的典型假象。所有 `.sh` 断言和核心代码都在 Bash 5.3.20 与 5.2.26 上多轮跑通且输出逐字节一致。

## 操作与核心参数

下面这段核心脚本用一个内部辅助函数 `show_case` 在函数局部作用域内重设 `OPTIND`、`OPTARG` 和 `OPTERR`，把 `getopts` 的 stderr 重定向到临时文件再读回，因此屏幕上每一行都是干净的汇总状态而不是混杂的报错。八组对照依次展示 plain 未知选项、`OPTERR` 为 `0` 抑制、`OPTERR` 为空串仍打印、`0x0` 抑制、`1.5` 打印、plain 缺参，以及静默模式压掉一切 stderr 并把出错字母放进 `OPTARG` 的行为。

最后用合并簇 `-abVAL` 演示 `OPTIND` 在第一步 `a` 后仍停在 `1`、第二步 `b` 消费附着参数后才推进到 `2`、第三次结束返回 `1` 的过程。所有预期状态先通过 `[[ ... ]]` 硬断言再统一打印，临时目录通过 `trap` 自动清理，在 Bash 5.3.20 和 5.2.26 上输出的每一行都逐字节相同。

```bash
#!/usr/bin/env bash
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

show_case() {
  local label=$1 os=$2 ov=$3
  shift 3
  local OPTIND=1 OPTARG='INIT' ch='START' OPTERR=$ov
  set -- "$@"
  : >"$TMPD/err"
  getopts "$os" ch 2>"$TMPD/err"
  local rc=$?
  local oset=no
  [[ -v OPTARG ]] && oset=yes
  local e
  e=$(<"$TMPD/err")
  e=${e#*: }
  printf '%s rc=%s ch=%s oset=%s arg=[%s] ind=%s err=[%s]\n' "$label" "$rc" "$ch" "$oset" "${OPTARG-}" "$OPTIND" "$e"
}

l1=$(show_case plain_unknown 'ab:' 1 -z)
l2=$(show_case oterr_zero_suppress 'ab:' 0 -z)
l3=$(show_case oterr_empty_prints 'ab:' '' -z)
l4=$(show_case oterr_hex_zero 'ab:' 0x0 -z)
l5=$(show_case oterr_float_one 'ab:' 1.5 -z)
l6=$(show_case plain_missing_arg 'ab:' 1 -b)
l7=$(show_case silent_unknown ':ab:' 1 -z)
l8=$(show_case silent_missing ':ab:' 1 -b)

[[ "$l1" == *'rc=0 ch=? oset=no'* && "$l1" == *'err=[illegal option -- z]' ]] || exit 1
[[ "$l2" == *'err=[]' && "$l3" == *'err=[illegal option -- z]' ]] || exit 1
[[ "$l4" == *'err=[]' && "$l5" == *'err=[illegal option -- z]' ]] || exit 1
[[ "$l6" == *'ch=? oset=no'* && "$l6" == *'err=[option requires an argument -- b]' ]] || exit 1
[[ "$l7" == *'ch=? oset=yes arg=[z]'* && "$l7" == *'err=[]' ]] || exit 1
[[ "$l8" == *'ch=: oset=yes arg=[b]'* && "$l8" == *'err=[]' ]] || exit 1

OPTIND=1; OPTARG='X'; set -- -abVAL
getopts 'ab:' ca 2>"$TMPD/ec"; ind1=$OPTIND
getopts 'ab:' cb 2>"$TMPD/ec"; ind2=$OPTIND; arg2=$OPTARG
getopts 'ab:' cc 2>"$TMPD/ec"; rc3=$?; ind3=$OPTIND
[[ "$ind1" == 1 && "$ind2" == 2 && "$arg2" == 'VAL' && "$rc3" == 1 && "$cc" == '?' ]] || exit 1

printf '%s\n' "$l1" "$l2" "$l3" "$l4"
printf '%s\n' "$l5" "$l6" "$l7" "$l8"
printf 'cluster step1 ch=%s ind=%s | step2 ch=%s ind=%s arg=%s | end rc=%s ch=%s ind=%s\n' 'a' "$ind1" "$cb" "$ind2" "$arg2" "$rc3" "$cc" "$ind3"
```

| 双端实测状态与典型坑点 | 精确语义与触发条件 | 双端实测状态与典型坑点 |
|---|---|---|
| `OPTERR` 诊断开关变量 | 初值为字符串 `1`；已设置且非空且 C `atoi` 结果为 `0` 时抑制 stderr | 空串打印错误；`abc`、`0x0`、`0.9` 抑制而 `1.5`、`01` 打印；不做算术求值且不传给子 bash |
| plain 模式（无 leading `:`）报错 | `getopts` 返回码为 `0`，选项变量写入 `?`，`OPTIND` 前进一位 | `-z` 与缺参 `-b` 都返回 `rc` 为 0、`ch` 为 `?`；`OPTARG` 变为 unset，`OPTIND` 通常从 1 变 2 |
| 静默模式（optstring 前导冒号 `:`） | 忽略 `OPTERR` 强制不打印 stderr；用返回字母区分错误种类 | 未知 `-z` 返回 `ch` 为 `?`、`OPTARG` 为 `z`；缺参 `-b` 返回 `ch` 为 `:`、`OPTARG` 为 `b` |
| 返回码 `rc` 为 1 的循环终止状态 | 没有更多选项可解析时返回 `1` 结束 `while` 循环 | 此时 `ch` 会被写成 `?`、`OPTIND` 停在末尾位置、`OPTARG` 保持 unset，循环外读 `ch` 无诊断意义 |
| `OPTIND` 在合并短选项簇内 | 簇内还有字符未消费完时，`OPTIND` 仍指向当前 argv 词 | 解析 `-abVAL` 的 `a` 后 `OPTIND` 仍为 `1`；分离参数 `-ab VAL` 消费 `b` 后 `OPTIND` 直接跳到 `3` |
| `OPTIND` 重置与异常初值 | 设 `1` 或 `0` 干净重置内部扫描状态；非数字串也会从头解析 | `abc`、`-1`、空串都从头得 `ch` 为 `a`；越界设 `5` 或 `99` 返回 `1` 并把 `OPTIND` 收拢到参数总数加 1 |
| optstring 双冒号 `a::` | Bash 内建 getopts 不支持 GNU 风格可选参数语法 | 行为与 `a:` 完全一致：`a` 必须带参数，有值时正常写入 `OPTARG`，无值时报 `option requires an argument` |

## 命令行包装脚本的诊断分流与余参切分

假设你要给一个内部运维命令写一层 Bash 包装脚本，要求对用户输入做严格校验：遇到非法选项或漏传参数值时不能继续执行后面的部署动作，更不能把错误悄悄混进正常输出；同时团队里有人习惯把选项写成合并簇 `-abVALUE`，也有人习惯写 `-ab VALUE`，后面再跟普通位置参数 `tail1`、`tail2`。如果直接写普通的 `while getopts "ab:" ch` 并在循环里只判断 `$ch` 是否为 `?`，你会撞上两个反直觉事实：第一，plain 模式下报错返回码是 `0`，`while` 循环根本不会因为你调用报错分支就自动退出；第二，正常循环结束时 `getopts` 也把 `$ch` 写成 `?`，所以把判断写在循环体外会误报。

工业级写法应当直接采用前导冒号静默模式（例如 `optstr` 为 `:ab:`），完全不依赖 `OPTERR` 去压制 stderr——因为前导冒号本身就已经让 stderr 恒为空，设不设 `OPTERR` 都一样干净。在循环体内按三分支处理：拿到 `:` 说明是缺参数，此时 `OPTARG` 里装的是缺参选项字母 `b`；拿到 `?` 且要区分是否未知字符时看 `OPTARG`（静默未知选项把它设为 `z`，而如果 optstring 里没声明 `?`，未声明的 `-?` 也把 `OPTARG` 设为 `?`），随后打印自己的错误提示并用 `return` 或 `exit` 明确退出非零码，绝不让错误继续进入业务逻辑。另外切记不要在循环体里把 `getopts` 包进 `$(getopts ...)` 命令替换里调用——命令替换会另起子 shell，变量修改根本不会传回父 shell。

解析结束后的剩余位置参数切分也有固定公式。由于合并簇内 `OPTIND` 会停驻（例如处理 `-ab VAL tail1 tail2` 时，循环体里看到的 `OPTIND` 序列是 `1` 然后 `3`，跳过了参数词 `VAL`），循环中途绝不能拿 `$OPTIND` 去索引剩余参数。应当等 `while` 循环彻底结束后，再执行 `shift $((OPTIND - 1))`：本机实测结束后 `OPTIND` 为 `3`，左移 2 位后 `$#` 精确变为 `2`，`$1` 是 `tail1`、`$2` 是 `tail2`。同时记住 Bash 内建 `getopts` 遇到第一个非选项词（比如第一个参数是普通词 `foo`，或单独一个横线 `-`）就立刻停止，哪怕设置了 POSIXLY_CORRECT=1 或取消它，结果都是一样停在原地，不会像 GNU 外部 `getopt` 默认那样把后面的 `-a` 置换提前；遇到 `--` 结束符时 `getopts` 会自动跨过它并把 `OPTIND` 指向 `--` 之后的第一个参数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
top_opterr=${OPTERR-<unset>}
top_oset=no
if [[ -v OPTERR ]]; then top_oset=yes; fi

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

rg() {
  local os=$1 ov=$2
  shift 2
  local OPTIND=1 OPTARG='INIT' ch='BEFORE' OPTERR
  OPTERR=$ov
  set -- "$@"
  : >"$TMPD/err"
  getopts "$os" ch 2>"$TMPD/err"
  RG_RC=$?
  RG_CH=$ch
  RG_IND=$OPTIND
  if [[ -v OPTARG ]]; then RG_OSET=yes; RG_ARG=$OPTARG; else RG_OSET=no; RG_ARG=''; fi
  RG_ERR=$(<"$TMPD/err")
  RG_ERR=${RG_ERR#*: }
}

ok1=0
if [[ "$top_opterr" == '1' && "$top_oset" == 'yes' ]]; then ok1=1; fi

sup_vals=('0' ' 0' '+0' '-0' '00' '0x0' '0.9' 'abc' 'false' 'abc2' 'x_opt+1' '0abc')
ok2=1
for ov in "${sup_vals[@]}"; do
  rg 'ab:' "$ov" -z
  if [[ -n "$RG_ERR" || "$RG_RC" != 0 || "$RG_CH" != '?' || "$RG_OSET" != 'no' || "$RG_IND" != '2' ]]; then ok2=0; fi
  rg 'ab:' "$ov" -b
  if [[ -n "$RG_ERR" || "$RG_RC" != 0 || "$RG_CH" != '?' || "$RG_OSET" != 'no' || "$RG_IND" != '2' ]]; then ok2=0; fi
done

pr_vals=('1' '2' '-1' '' ' 1' '+1' '01' '1.5' '2abc')
ok3=1
for ov in "${pr_vals[@]}"; do
  rg 'ab:' "$ov" -z
  if [[ "$RG_ERR" != 'illegal option -- z' || "$RG_RC" != 0 || "$RG_CH" != '?' || "$RG_OSET" != 'no' ]]; then ok3=0; fi
  rg 'ab:' "$ov" -b
  if [[ "$RG_ERR" != 'option requires an argument -- b' || "$RG_RC" != 0 || "$RG_CH" != '?' || "$RG_OSET" != 'no' ]]; then ok3=0; fi
done

ok4=0
: >"$TMPD/eu"
u_line=$(
  unset OPTERR
  OPTIND=1
  set -- -z
  getopts 'ab:' ch 2>"$TMPD/eu"
  printf '%s|%s|%s|%s' "$?" "$ch" "$OPTIND" "$([[ -v OPTARG ]] && echo yes || echo no)"
)
u_err=$(<"$TMPD/eu")
u_err=${u_err#*: }
x_opt=5
rg 'ab:' '$x_opt' -z
if [[ "$u_line" == '0|?|2|no' && "$u_err" == 'illegal option -- z' && -z "$RG_ERR" && "$RG_CH" == '?' && "$x_opt" == '5' ]]; then ok4=1; fi

ok5=0
rg 'ab:' 1 -z
c1="$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND|$RG_ERR"
rg 'ab:' 1 '-?'
c2="$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND|$RG_ERR"
rg '' 1 -a
c3="$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND|$RG_ERR"
if [[ "$c1" == '0|?|no||2|illegal option -- z' && "$c2" == '0|?|no||2|illegal option -- ?' && "$c3" == '0|?|no||2|illegal option -- a' ]]; then ok5=1; fi

ok6=0
rg 'ab:' 1 -b
m1="$RG_RC|$RG_CH|$RG_OSET|$RG_IND|$RG_ERR"
OPTIND=1; OPTARG='INIT'; ch=''
set -- -a -b
: >"$TMPD/eseq"
getopts 'ab:' ch 2>"$TMPD/eseq"
s1="$?|$ch|$OPTIND"
getopts 'ab:' ch 2>"$TMPD/eseq2"
s2="$?|$ch|$OPTIND"
e_seq=$(<"$TMPD/eseq2"); e_seq=${e_seq#*: }
if [[ "$m1" == '0|?|no|2|option requires an argument -- b' && "$s1" == '0|a|2' && "$s2" == '0|?|3' && "$e_seq" == 'option requires an argument -- b' ]]; then ok6=1; fi

silent_vals=('1' '0' '2' '-1' '' 'abc' '0abc')
ok7=1
for ov in "${silent_vals[@]}"; do
  rg ':ab:' "$ov" -z
  if [[ "$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND" != '0|?|yes|z|2' || -n "$RG_ERR" ]]; then ok7=0; fi
  rg ':ab:' "$ov" -b
  if [[ "$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND" != '0|:|yes|b|2' || -n "$RG_ERR" ]]; then ok7=0; fi
done

ok8=0
rg 'ab?' 1 '-?'
q1="$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND"
q1e=$RG_ERR
rg ':a?b' 1 '-?'
q2="$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND"
q2e=$RG_ERR
rg ':ab' 1 '-?'
q3="$RG_RC|$RG_CH|$RG_OSET|$RG_ARG|$RG_IND"
q3e=$RG_ERR
rg ':ab' 1 '-a'
q4="$RG_RC|$RG_CH|$RG_OSET|$RG_IND"
q4e=$RG_ERR
if [[ "$q1" == '0|?|no||2' && -z "$q1e" && "$q2" == '0|?|yes|?|2' && -z "$q2e" && "$q3" == '0|?|yes|?|2' && -z "$q3e" && "$q4" == '0|a|no|2' && -z "$q4e" ]]; then ok8=1; fi

ok9=0
rg 'ab:' 1 -a
a1="$RG_RC|$RG_CH|$RG_OSET|$RG_IND"
rg ':ab:' 1 -a
a2="$RG_RC|$RG_CH|$RG_OSET|$RG_IND"
rg 'ab:' 0 -a
a3="$RG_ERR"
if [[ "$a1" == '0|a|no|2' && "$a2" == '0|a|no|2' && -z "$a3" ]]; then ok9=1; fi

printf '%s\n' 'printf "%s" "${OPTERR-<unset>}"' >"$TMPD/child_opt.sh"
c_out=$(
  export OPTERR=0
  "$BASH" "$TMPD/child_opt.sh" 2>"$TMPD/cerr"
)
ok10=0
if [[ "$c_out" == '1' && ! -s "$TMPD/cerr" && "${OPTERR-<unset>}" == '1' ]]; then ok10=1; fi

keys=(opterr_initial_is_one opterr_suppress_atoi_zero opterr_print_nonzero_empty opterr_unset_and_no_arith plain_unknown_rc0_triple plain_missing_rc0_triple silent_colon_overrides_opterr qmark_option_vs_silent_optarg valid_option_unsets_optarg opterr_not_inherited_by_child)
flags=("$ok1" "$ok2" "$ok3" "$ok4" "$ok5" "$ok6" "$ok7" "$ok8" "$ok9" "$ok10")
for i in "${!keys[@]}"; do
  if [[ "${flags[$i]}" != '1' ]]; then
    printf 'CHECK_FAILED: %s\n' "${keys[$i]}" >&2
    exit 1
  fi
done
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
opterr_initial_is_one=true
opterr_suppress_atoi_zero=true
opterr_print_nonzero_empty=true
opterr_unset_and_no_arith=true
plain_unknown_rc0_triple=true
plain_missing_rc0_triple=true
silent_colon_overrides_opterr=true
qmark_option_vs_silent_optarg=true
valid_option_unsets_optarg=true
opterr_not_inherited_by_child=true
```

![Bash getopts：OPTERR 真值规则与 OPTIND 状态精算 终端实测输出截图](/images/bash-optter-getopts-diagnostics-optind-output.png)

基础脚本第一行记录脚本刚启动时的原始状态，`opterr_initial_is_one=true` 验证 `${OPTERR-<unset>}` 输出 `1` 且 `[[ -v OPTERR ]]` 为真（已设置而非未定义）。第二行 `opterr_suppress_atoi_zero=true` 用 12 个值在 `optstring` 为 `ab:` 的 plain 模式下同时测 `-z` 与 `-b`：`0`、` 0`、`+0`、`-0`、`00`（前导空格与正负零按 `atoi` 都得 0）、`0x0`（十进制解析读到 `x` 停止得 0）、`0.9`（读到小数点停止得 0）以及首字符非数字得 0 的 `abc`、`false`、`abc2`、`x_opt+1`、`0abc` 全部让 stderr 文件完全为空，同时保持 `rc` 为 0、`ch` 为 `?`、`OPTIND` 为 2。第三行 `opterr_print_nonzero_empty=true` 则验证 9 个打印值：`1`、`2`、`-1` 非零整数，空字符串 `""`（说明空串有专门分支而不是按 atoi 0 抑制），以及 ` 1`、`+1`、`01`、`1.5`（点号前解析出 1）、`2abc`（前导 2 非零）——这些值下 `-z` 的 stderr 规范化后精确为 `illegal option -- z`，`-b` 精确为 `option requires an argument -- b`。

第四行把「未设置」与「不做算术求值」合在一起测。`opterr_unset_and_no_arith=true` 先在子 shell 里 `unset OPTERR` 再解析 `-z`，确认 stderr 照样打印完整报错且三元组是 `rc` 0、`ch` 为 `?`、`OPTIND` 为 2、`OPTARG` 未设置（这补全了抑制条件的最后一块拼图：变量必须已设置、非空且 atoi 为 0 才抑制）；随后设全局 `x_opt` 为 `5` 并把 `OPTERR` 设成字面字符串 `$x_opt`（源码单引号防止 shell 展开），`getopts` 依然按 `atoi` 首字符非数字得 0 抑制了 stderr，而变量 `x_opt` 保持 `5` 不变。第十行 `opterr_not_inherited_by_child=true` 在子 shell 里导出 `OPTERR` 并赋值为 `0` 后运行 `"$BASH"` 执行一个只输出 `${OPTERR-<unset>}` 的子脚本文件，子脚本打印出来的却是 `1` 且子进程 stderr 为空——说明 `OPTERR` 不是普通的环境变量配置，子 bash 启动时会忽略环境里导入的值重新初始化为 `1`，而父 shell 自身的 `OPTERR` 也没被改动仍是 `1`。

第五到第七行对比 plain 与静默模式的返回三元组。`plain_unknown_rc0_triple=true` 验证未知 `-z` 与 `-?`（`?` 不在 `ab` 中）在 plain 模式下都得到 `rc` 为 0、`ch` 为 `?`、`OPTIND` 为 2，且`OPTARG` 被变成未设置状态（展开为空串）；连空 optstring `""` 对 `-a` 也一样返回 `rc` 0、`ch` 为 `?` 并打印 `illegal option -- a`——空 optstring 的意思是「没有任何合法短选项」而不是「全部允许」。`plain_missing_rc0_triple=true` 验证缺参 `-b` 在 plain 下同样返回 `ch` 为 `?`（绝不是冒号）、`OPTARG` 为 unset、`OPTIND` 为 2，stderr 为 `option requires an argument -- b`；连续解析 `-a -b` 时第一次得 `a` 且 `OPTIND` 为 2，第二次缺参得 `?` 且 `OPTIND` 推进到 3。`silent_colon_overrides_opterr=true` 把 `OPTERR` 依次设为 `1`、`0`、`2`、`-1`、空串、`abc`、`0abc` 七种值跑静默模式 `:ab:`，确认 stderr 在**所有**取值下都是空的（前导冒号优先级高于 `OPTERR`），且未知 `-z` 固定返回 `rc` 0、`ch` 为 `?`、`OPTARG` 已设置且值为 `z`，缺参 `-b` 固定返回 `ch` 为 `:`、`OPTARG` 为 `b`，`OPTIND` 均为 2。

最后两行处理 `?` 字符与正常选项的特殊状态。`qmark_option_vs_silent_optarg=true` 揭示了一个很少见但实测 100% 复现的边界：当 optstring 里**真的声明了** `?`（plain 的 `ab?`）并传 `-?` 时，它作为合法无参选项返回 `ch` 为 `?`、`OPTARG` 为 unset、stderr 为空——这组变量状态跟 plain 未知 `-?` 报错的变量状态一模一样，只能靠 stderr 有无来区分！而在静默模式下无论 `?` 是否声明在 optstring 中（`:a?b` 与 `:ab` 都测了），传 `-?` 都得到 `ch` 为 `?`、`OPTARG` 已设置为 `?`——跟静默未知 `-z` 返回 `OPTARG` 为 `z` 的规律完全同构，所以想在静默模式区分「合法问号选项」与「未知问号错误」同样做不到，工程上最好干脆别把 `?` 当自定义短选项名。`valid_option_unsets_optarg=true` 则确认合法无参选项 `-a` 在 plain `ab:` 和静默 `:ab:` 下都把`OPTARG` 清成 unset（`[[ -v OPTARG ]]` 为假），`rc` 为 0、`OPTIND` 为 2，连 `OPTERR` 设为 `0` 时合法选项 stderr 也为空。

## 常见报错与排查对照

使用 `getopts` 时最常见的 bug 不是语法写错，而是把返回码、变量状态和 stderr 输出三者的触发条件张冠李戴。下表按双端实测的真实组合给出定位与修正方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `while getopts` 遇未知选项不退出循环 | plain 模式报错时 `getopts` 返回码是 `0`，循环条件仍成立 | 改用前导冒号静默模式，或在循环体内检查 `ch` 为问号时主动非零退出 |
| 循环结束后看到 `ch` 是问号误以为出错 | 循环终止返回 `rc` 为 `1` 时 `getopts` 会把 `ch` 写成 `?` | 只在循环体内（拿到 `rc` 为 0 时）判断选项字符，循环外只读 `OPTIND` |
| 设置 `OPTERR` 为空串想关掉报错却失败 | 空字符串不满足非空条件，`getopts` 仍然打印 stderr | 非静默模式要抑制应设 `OPTERR` 为 `0`，更推荐直接用静默模式 |
| 把 `OPTERR` 设为算术表达式字符串没按预期求值 | `OPTERR` 走 C `atoi` 十进制解析而不是 shell 算术求值 | 只赋整数 `0` 或 `1`，不要写变量名或算式字符串 |
| 导出 `OPTERR` 给子 bash 脚本无效 | 子 bash 启动时把 `OPTERR` 重置为 `1`，忽略导入环境值 | 子脚本内部自行设置局部 `OPTERR`，不要依赖 export 传递 |
| 合并短选项簇中途用 `OPTIND` 取下标错位 | 簇内未消费完时 `OPTIND` 停在当前词下标不前进 | 循环结束后再执行 `shift` 偏移参数，用 `OPTIND` 减一作为偏移量 |
| 用 `a::` 模拟 GNU 可选参数拿到怪结果 | Bash 内建不支持 `::` 可选参数，按必带参数处理 | 需要可选参数时用显式 `case` 预处理下一个参数词，不用双冒号 |

## 簇内状态滞后与 OPTIND 重置精算

进阶脚本在当前 shell 的局部变量环境下连续调用 `getopts`（刻意不把状态断言包进会丢失修改的命令替换里），精确记录每一次调用后的返回码、`ch`、`OPTIND` 和 `[[ -v OPTARG ]]` 是否成立。重点覆盖 `rc` 为 1 结束状态、`-ab` 合并簇在附着参数与分离参数下的差异、`OPTIND` 各种异常初值的收拢规则，以及非选项与 `--` 的行为。

最后一项检查还专门把「在当前 shell 运行 `"a::"`」与「把 `getopts` 放进 `$()` 子 shell 运行」并排对比，直观展示子 shell 隔离如何让父 shell 的 `OPTIND` 和 `OPTARG` 保持原值不动。

```bash
#!/usr/bin/env bash
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

ok1=0
OPTIND=1; OPTARG='INIT'; ch='BEFORE'; set -- -a
getopts 'a' ch 2>"$TMPD/e1"
rc1=$?; c1=$ch; i1=$OPTIND; o1=$([[ -v OPTARG ]] && echo yes || echo no)
ch='KEEPME'
getopts 'a' ch 2>"$TMPD/e2"
rc2=$?; c2=$ch; i2=$OPTIND; o2=$([[ -v OPTARG ]] && echo yes || echo no)
if [[ "$rc1|$c1|$i1|$o1" == '0|a|2|no' && "$rc2|$c2|$i2|$o2" == '1|?|2|no' && ! -s "$TMPD/e1" && ! -s "$TMPD/e2" ]]; then ok1=1; fi

ok2=0
set -- -a -a; OPTIND=1; ch=''; res=''
while getopts 'a' ch 2>"$TMPD/ew1"; do res+="$ch"; done
w1="$res|$ch|$OPTIND"
set -- -z -a; OPTIND=1; ch=''; res=''
while getopts 'ab' ch; do res+="$ch"; done 2>"$TMPD/ew2"
w2="$res|$ch|$OPTIND"
e_w2=$(<"$TMPD/ew2"); e_w2=${e_w2#*: }
if [[ "$w1" == 'aa|?|3' && "$w2" == '?a|?|3' && "$e_w2" == 'illegal option -- z' && ! -s "$TMPD/ew1" ]]; then ok2=1; fi

ok3=0
OPTIND=1; OPTARG='X'; set -- -abVAL
getopts 'ab:' c1 2>"$TMPD/e"
r1=$?; i1=$OPTIND; o1=$([[ -v OPTARG ]] && echo yes || echo no); a1=${OPTARG-}
getopts 'ab:' c2 2>"$TMPD/e"
r2=$?; i2=$OPTIND; o2=$([[ -v OPTARG ]] && echo yes || echo no); a2=${OPTARG-}
getopts 'ab:' c3 2>"$TMPD/e"
r3=$?; c3v=$c3; i3=$OPTIND
if [[ "$r1|$c1|$i1|$o1|$a1" == '0|a|1|no|' && "$r2|$c2|$i2|$o2|$a2" == '0|b|2|yes|VAL' && "$r3|$c3v|$i3" == '1|?|2' ]]; then ok3=1; fi

ok4=0
OPTIND=1; OPTARG='X'; set -- -ab VAL
getopts 'ab:' d1 2>"$TMPD/e"
dr1=$?; di1=$OPTIND; da1=${OPTARG-}
getopts 'ab:' d2 2>"$TMPD/e"
dr2=$?; di2=$OPTIND; da2=${OPTARG-}
OPTIND=1; OPTARG='X'; set -- -abc
getopts 'abc' t1 2>"$TMPD/e"; ti1=$OPTIND
getopts 'abc' t2 2>"$TMPD/e"; ti2=$OPTIND
getopts 'abc' t3 2>"$TMPD/e"; tr3=$?; ti3=$OPTIND
getopts 'abc' t4 2>"$TMPD/e"; tr4=$?; ti4=$OPTIND
if [[ "$dr1|$d1|$di1" == '0|a|1' && -z "$da1" && "$dr2|$d2|$di2|$da2" == '0|b|3|VAL' && "$t1|$ti1|$t2|$ti2" == 'a|1|b|1' && "$tr3|$t3|$ti3" == '0|c|2' && "$tr4|$ti4" == '1|2' ]]; then ok4=1; fi

ok5=0
set -- -ab VAL tail1 tail2; OPTIND=1; res=''; inds=''
while getopts 'ab:' ch 2>"$TMPD/es"; do res+="$ch"; inds+="$OPTIND,"; done
ind_end=$OPTIND
shift $((OPTIND - 1))
if [[ "$res" == 'ab' && "$inds" == '1,3,' && "$ind_end" == '3' && "$#" == '2' && "$1" == 'tail1' && "$2" == 'tail2' ]]; then ok5=1; fi

ok6=0
OPTIND=1; set -- -a -a -a
getopts 'a' x1 2>"$TMPD/e"; getopts 'a' x2 2>"$TMPD/e"
after_two=$OPTIND
set -- -b zz; OPTIND=1
getopts 'ab:' x3 2>"$TMPD/e"
r_a="$x1|$x2|$after_two|$x3|${OPTARG-}|$OPTIND"
set -- -b zz2 -a; OPTIND=0
getopts 'ab:' y1 2>"$TMPD/e0"
r_b="$y1|${OPTARG-}|$OPTIND"
if [[ "$r_a" == 'a|a|3|b|zz|3' && "$r_b" == 'b|zz2|3' ]]; then ok6=1; fi

ok7=1
for iv in abc -1 '' 0; do
  (
    OPTIND=$iv; OPTARG=''
    set -- -a -a
    getopts 'a' ch 2>"$TMPD/ef_$iv"
    printf '%s|%s|%s' "$?" "$ch" "$OPTIND" >"$TMPD/of_$iv"
  )
  got=$(<"$TMPD/of_$iv")
  if [[ "$got" != '0|a|2' || -s "$TMPD/ef_$iv" ]]; then ok7=0; fi
done
for iv in 5 99 3; do
  (
    OPTIND=$iv
    set -- -a -a
    getopts 'a' ch 2>"$TMPD/eg_$iv"
    printf '%s|%s|%s' "$?" "$ch" "$OPTIND" >"$TMPD/og_$iv"
  )
  got=$(<"$TMPD/og_$iv")
  if [[ "$got" != '1|?|3' ]]; then ok7=0; fi
done

ok8=0
unset POSIXLY_CORRECT
OPTIND=1; set -- foo -a bar; res=''
while getopts 'ab' ch 2>"$TMPD/ep1"; do res+="$ch"; done
u_res="$res|$OPTIND"
export POSIXLY_CORRECT=1
OPTIND=1; set -- foo -a bar; res=''
while getopts 'ab' ch 2>"$TMPD/ep2"; do res+="$ch"; done
p_res="$res|$OPTIND"
unset POSIXLY_CORRECT
OPTIND=1; set -- - -a; ch=''
getopts 'a' ch 2>"$TMPD/eld"
l_res="$?|$ch|$OPTIND"
OPTIND=1; set -- -a foo -b; res=''
while getopts 'ab' ch 2>"$TMPD/ep3"; do res+="$ch"; done
m_res="$res|$OPTIND"
if [[ "$u_res" == '|1' && "$p_res" == '|1' && "$l_res" == '1|?|1' && "$m_res" == 'a|2' ]]; then ok8=1; fi

ok9=0
unset POSIXLY_CORRECT
OPTIND=1; set -- -a -- -b; res=''
while getopts 'ab' ch 2>"$TMPD/edd"; do res+="$ch"; done
ind_before=$OPTIND
shift $((OPTIND - 1))
d1="$res|$ind_before|$#|$1"
OPTIND=1; set -- -- -a; res=''
while getopts 'a' ch 2>"$TMPD/edd2"; do res+="$ch"; done
d2="$res|$OPTIND"
if [[ "$d1" == 'a|3|1|-b' && "$d2" == '|2' ]]; then ok9=1; fi

ok10=0
: >"$TMPD/ed_e"; : >"$TMPD/ed_1"
g1=$(
  OPTIND=1; OPTARG=''
  set -- -a
  getopts '' ch 2>"$TMPD/ed_e"
  e1=$(<"$TMPD/ed_e")
  printf '%s|%s|%s|%s|%s' "$?" "$ch" "$OPTIND" "${OPTARG-}" "${e1#*: }"
)
g2=$(
  OPTIND=1; OPTARG=''
  set -- -a
  getopts 'a::' ch 2>"$TMPD/ed_1"
  e2=$(<"$TMPD/ed_1")
  printf '%s|%s|%s|%s|%s' "$?" "$ch" "$OPTIND" "${OPTARG-}" "${e2#*: }"
)
OPTIND=1; OPTARG='INIT'
set -- -a foo
g3=$(
  getopts 'a::' ch 2>"$TMPD/ed_2"
  printf '%s|%s|%s|%s' "$?" "$ch" "$OPTIND" "${OPTARG-}"
)
g4="$OPTIND|${OPTARG-}"
if [[ "$g1" == '0|?|2||illegal option -- a' && "$g2" == '0|?|2||option requires an argument -- a' && "$g3" == '0|a|3|foo' && "$g4" == '1|INIT' && ! -s "$TMPD/ed_2" ]]; then
  ok10=1
fi

keys=(end_rc1_ch_qmark_optarg_unset while_loop_rc0_vs_rc1_exit cluster_attached_optind_lag cluster_separate_triple_steps after_loop_shift_remainder optind_reset_one_zero_reuse optind_nonnumeric_and_clamp nonoption_lone_dash_posix_stop dashdash_skips_and_shift optstring_empty_doublecolon_subshell)
flags=("$ok1" "$ok2" "$ok3" "$ok4" "$ok5" "$ok6" "$ok7" "$ok8" "$ok9" "$ok10")
for i in "${!keys[@]}"; do
  if [[ "${flags[$i]}" != '1' ]]; then
    printf 'CHECK_FAILED: %s\n' "${keys[$i]}" >&2
    exit 1
  fi
done
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
end_rc1_ch_qmark_optarg_unset=true
while_loop_rc0_vs_rc1_exit=true
cluster_attached_optind_lag=true
cluster_separate_triple_steps=true
after_loop_shift_remainder=true
optind_reset_one_zero_reuse=true
optind_nonnumeric_and_clamp=true
nonoption_lone_dash_posix_stop=true
dashdash_skips_and_shift=true
optstring_empty_doublecolon_subshell=true
```

前两行解释为什么判断错误必须在循环体内完成。`end_rc1_ch_qmark_optarg_unset=true` 先设 `OPTIND` 为 1、`OPTARG` 为 INIT 并只留一个参数 `-a`：第一次调用后 `ch` 为 `a`、`OPTIND` 变为 2 且 `OPTARG` 已 unset；接着把 `ch` 预置成 KEEPME 再调第二次，返回码精确为 `1` 而 `ch` 被强制改写成 `?`、`OPTIND` 仍为 2、`OPTARG` 依然 unset。`while_loop_rc0_vs_rc1_exit=true` 在 `while` 循环里跑了两次对照：正常 `-a -a` 循环结束后拼接结果 `res` 为 `aa`，但循环外的 `$ch` 已经变成 `?`、`OPTIND` 为 3；而 plain 模式下输入 `-z -a` 时，第一次遇未知 `-z` 返回 `rc` 为 0 进入循环体把 `?` 拼进 `res`，第二次又拿到合法 `a` 拼进去，最终 `res` 是 `?a`、`OPTIND` 为 3，且循环 stderr 文件规范化后恰好是单行 `illegal option -- z`——这直接证明了 plain 模式下 `while` 循环遇错**不会自动中止**。

第三、四行拆解合并短选项簇的 `OPTIND` 滞后机制。`cluster_attached_optind_lag=true` 对 `set -- -abVAL`（optstring 为 `ab:`）连调三次：第 1 次拿到 `a` 时 `rc` 为 0、`OPTIND` **仍为 1**、`OPTARG` 处于 unset（打印展开为空串）；第 2 次消费簇尾附着的参数 `VAL` 后 `ch` 为 `b`、`OPTIND` 推进到 2、`OPTARG` 已设置且值为 `VAL`；第 3 次返回 `rc` 为 1、`ch` 为 `?`、`OPTIND` 保持 2。`cluster_separate_triple_steps=true` 先测分离写法 `set -- -ab VAL`：第 1 步 `a` 的 `OPTIND` 为 1 且参数展开为空，第 2 步 `b` 连同下一个独立词 `VAL` 一起吞掉，`OPTIND` 直接跳到 3 且 `OPTARG` 为 `VAL`；再测三个纯无参选项组成的 `-abc`（optstring 为 `abc`），`a` 之后 `OPTIND` 为 1、`b` 之后**依然是 1**、`c` 之后（注意第 3 次仍返回 `rc` 0 因为 `c` 是合法选项）才推进到 2，第 4 次才返回 `rc` 1。原因很直观：`OPTIND` 记录的是「下一个待检查的 argv 词」的下标，只要还在当前 `-abc` 这个词内部逐字符扫描，它就不会加一。

第五至第七行给出切分余参的安全公式与 `OPTIND` 状态重置规则。`after_loop_shift_remainder=true` 用 `set -- -ab VAL tail1 tail2` 跑完整个循环，记录循环体内看到的 `OPTIND` 依次拼成 `1,3,`（第一次停在簇内为 1，第二次跳过 `VAL` 到 3），循环完全结束后 `OPTIND` 为 `3`；执行 `shift $((OPTIND - 1))`（即左移 2 个位置参数）后 `$#` 精确为 `2`、`$1` 为 `tail1`、`$2` 为 `tail2`——公式成立的前提是 Bash 位置参数从 1 开始编号，而 `OPTIND` 此时恰好指向第一个未消费参数的位置。`optind_reset_one_zero_reuse=true` 先在 `-a -a -a` 上连调两次让 `OPTIND` 到 3，随后换参数 `-b zz` 并设 `OPTIND` 为 1，调用 `ab:` 干净拿到 `b`、参数 `zz` 且结束 `OPTIND` 为 3；再换 `-b zz2 -a` 设 `OPTIND` 为 `0` 也得到相同的 `b` 和 `zz2` 且 `OPTIND` 为 3——设 `0` 和设 `1` 都能彻底重置内部游标。`optind_nonnumeric_and_clamp=true` 把 `OPTIND` 分别设成 `abc`、`-1`、空串和 `0`，对 `-a -a` 首次解析全部得到 `rc` 0、`ch` 为 `a`、`OPTIND` 为 2 且 stderr 为空（非数字与负数在内部转换时回退成从头扫描）；而把 `OPTIND` 设为越界的 `5`、`99` 或刚好末尾的 `3` 时，对 `-a -a` 调用返回 `rc` 1、`ch` 为 `?`，并且 `OPTIND` 被规整为 `3`（即 `$# + 1`），而不是保留荒唐的 99。

第八至第十行覆盖参数边界词、双冒号与子 shell 隔离。`nonoption_lone_dash_posix_stop=true` 验证 `set -- foo -a bar` 时无论 `POSIXLY_CORRECT` unset 还是设为 `1`，`while getopts` 循环体一次都不执行（`res` 为空）、`OPTIND` 保持 1；设 `set -- -a foo -b` 时也停在 `foo` 处得到 `res` 为 `a`、`OPTIND` 为 2——说明 Bash 内建 `getopts` **不做参数置换**，跟 `POSIXLY_CORRECT` 无关；单独一个横线 `set -- - -a` 被当作非选项，`getopts` 直接返回 `rc` 1、`ch` 为 `?`、`OPTIND` 为 1。`dashdash_skips_and_shift=true` 对 `set -- -a -- -b` 跑循环只收集到 `a`，`getopts` 遇到 `--` 自动跨过它结束并留下循环结束时的 `OPTIND` 为 `3`，执行左移后 `$1` 正好是 `-b`、`$#` 为 1；而把 `--` 放在最前面 `set -- -- -a` 时 `res` 为空且 `OPTIND` 变为 2（跳过了 `--` 但保留了后面的 `-a`）。`optstring_empty_doublecolon_subshell=true` 先确认空 optstring 对 `-a` 报 `illegal option -- a`，再验证 `"a::"` 对单独 `-a` 报 `option requires an argument -- a`（`rc` 0、`ch` 为 `?`、`OPTARG` 为 unset、`OPTIND` 为 2），行为与 `"a:"` 完全相同。随后把 `OPTIND` 为 1、`OPTARG` 为 INIT、参数 `-a foo` 的现场放在 `$()` 子 shell 里跑 `getopts "a::"`：子 shell 内打印出的状态是 `rc` 0、`ch` 为 `a`、`OPTIND` 为 3、`OPTARG` 已更新为 `foo`（证明 `a::` 有参时正常赋值，毫无可选参数作用）；而父 shell 的 `OPTIND` 与 `OPTARG` 仍保持 `1` 和 INIT！这个对照不仅纠正了「`a::` 不赋值给 OPTARG」的误读，也揭示了为什么任何在 `$( getopts ... )` 里做的选项解析都无法更新调用方状态。

## 注意事项与适用边界

- plain 模式遇错返回码是 0 且 `ch` 为问号，正常结束返回 1 也把 `ch` 写成问号；务必只在循环体内分支判断，错误时主动退出。
- 抑制报错若用 `OPTERR`，必须设成非空且 `atoi` 为 0 的字符串（最稳妥写整数 `0`）；空字符串仍会打印，且 `OPTERR` 不会被导出的子 bash 继承。
- 合并短选项簇内部 `OPTIND` 会停在当前参数词上；解析结束后用 `shift $((OPTIND - 1))` 切余参，不要照搬循环中途的 `OPTIND`。
- Bash `getopts` 不支持 `a::` 可选参数语义，也不会像 GNU 外部 getopt 那样按 `POSIXLY_CORRECT` 重排参数；并且绝不要用 `$()` 包住 `getopts` 指望修改父 shell 变量。

