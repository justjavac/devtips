---
title: Bash 关联下标二次展开、BASH_COMPAT 与空键退出码
slug: bash-assoc-expand-once-bash-compat-subscript-expansion
summary: 算术关联下标在 5.1 兼容级且关选项时会二次展开；空下标读取与写入退出码相反
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-05'
publishedAt: '2026-08-05'
tags:
- bash
- shell
- arrays
- bashcompat
---

这篇专攻 Bash 关联数组下标的二次展开机制：`shopt` 选项 assoc_expand_once 与兼容级别变量 BASH_COMPAT 如何共同决定算术上下文里的关联下标是否被解释两次，BASH_COMPAT 紧凑数字写法、越界警告退出码与版本天花板的跨端差异，空关联下标在 set -e 开关下读取、默认值、写入和存在性测试的退出码反转，以及关联字符串键和索引数组算术后下标的本质区别，所有断言均在 Bash 5.3.20 与 Git Bash 5.2.26 双端各连跑多轮且输出逐字节一致。

关联数组键看起来是字符串，但在 `$(( arr[$k] ))` 或 `(( arr[$k]++ ))` 这类算术求值上下文里，Bash 对 `$k` 展开后的文本还要不要接着做一次参数或变量展开，历史上随版本改过默认值。Bash 5.2 起默认行为转向单次展开，而显式设置 BASH_COMPAT 为 5.1 的旧兼容脚本会恢复二次展开语义；`assoc_expand_once` 则是显式强制单次展开的开关，而且默认是关闭的——本机 `shopt -q assoc_expand_once` 默认退出码为 1（shopt 查询选项开启返回 0、关闭返回 1，别把返回码读反）。两者叠加出来的六格矩阵非常反直觉：BASH_COMPAT 未设置时开关怎么拨都得 42；BASH_COMPAT 设为 5.1 且开关关闭时却变成 23；再把开关打开又回到 42。键 `x` 对应值 23、字面键 `$x` 对应值 42，读错一个数字就是取错元素。

BASH_COMPAT 自身的赋值规则也不按常规变量直觉走。把 BASH_COMPAT 赋成不带小数点的紧凑整数 51，赋值命令退出码是 0，随后读 `$BASH_COMPAT` 变量字符串看到的却是原样保存的 51，而 Bash 内部按 5.1 兼容级别解析。更坑的是超出当前版本支持的兼容上限时——比如给两端都赋 5.9 或 99——Bash 会往 stderr 打包含 out of range 的警告，但赋值子命令退出码仍然是 0。这意味着脚本里用退出码检查兼容级别是否设置成功完全靠不住。而 5.3 这个具体边界在两端还不一样：Bash 5.3.20 接受 5.3 不报警告，Git Bash 5.2.26 因自身只支持到 5.2 而打印越界警告（退出码依然都是 0），跨端测试必须用 `${BASH_VERSINFO[1]}` 判断当前 minor 版本分别断言。

空关联下标（下标变量是空串）则把退出码、标准错误和 set -e 搅成一团。不开 set -e 时读取空下标 `${m[$ek]}` 的子 shell 退出码居然是 0，尽管 stderr 明明写了 bad array subscript——用 `if` 判断这条读取命令会把失败误判为成功。加 `:-DEF` 默认值能拿到 stdout 的 DEF，但 stderr 的 bad array subscript 照样打印。一旦打开 set -e，同样一行读取立刻以退出码 1 中止子 shell 并跳过后续语句；而写入 `m[$ek]=...` 无论开不开 set -e 都返回非零退出码 1。还有一条最实用的工程纪律：展开期报错发生在简单命令自身重定向生效之前，直接写 `echo "${m[$ek]}" 2>file` 会把错误泄漏到外层 stderr，必须包在子 shell 里在外层重定向 `( ... ) 2>file` 才能截干净。

## 操作与核心参数

下面这段 Bash 核心代码顶部显式关闭 set -e 并把 `LC_ALL` 固定为 `C`（保证英文诊断文案稳定），用 `mktemp -d` 建独立临时目录并切进去，通过 EXIT trap 先切回原目录再删除临时目录，不留垃圾文件。代码内置一个 `cell` 函数在子 shell 里设置 BASH_COMPAT 与 assoc_expand_once 组合后计算关联下标值，stderr 全部重定向到临时目录内的文件再检查内容或大小，绝不把 stderr 原文打到 stdout。

脚本共打印 9 行纯 ASCII 可读结果：默认开关查询退出码、四组代表性兼容矩阵单元值、紧凑写法 51 的变量回读字符串与 stderr 是否为空、5.9 越界警告存在与否、按当前 minor 版本动态核对 5.3 边界的一致性布尔、空下标普通读取退出码与诊断子串匹配、默认值输出与 stderr 非空并存、`set -e` 下读取中止退出码与后续标记文件是否生成，以及同一个下标字符串在关联数组与索引数组里的取值对照。全部行在 Bash 5.3.20 与 Git Bash 5.2.26 双端逐字节一致，退出码均为 0 且 stderr 严格为空。

```bash
export LC_ALL=C
set +e
start_pwd=$PWD
td=$(mktemp -d) || exit 1
cd "$td" || exit 1
trap 'cd "$start_pwd" && rm -rf "$td"' EXIT
shopt -q assoc_expand_once
printf 'default_assoc_expand_once_rc=%s\n' "$?"
cell() {
  (
    if [ "$1" = unset ]; then unset BASH_COMPAT; else BASH_COMPAT="$1"; fi
    if [ "$2" = off ]; then shopt -u assoc_expand_once; else shopt -s assoc_expand_once; fi
    declare -rA assoc_array=( [x]=23 ['$x']=42 )
    x='x'; subscript='$x'
    printf '%s' "$(( assoc_array[$subscript] ))"
  ) 2>"$td/cell.err"
}
printf 'cells u_off=%s 51_off=%s 51_on=%s 52_off=%s\n' "$(cell unset off)" "$(cell 5.1 off)" "$(cell 5.1 on)" "$(cell 5.2 off)"
( BASH_COMPAT=51 ) >"$td/o51" 2>"$td/e51"
r51=$?
v51=$( ( BASH_COMPAT=51; printf '%s' "$BASH_COMPAT" ) 2>"$td/e51v" )
printf 'bc_num_51 rc=%s val=%s err_empty=%s\n' "$r51" "$v51" "$([ ! -s "$td/e51" ] && [ ! -s "$td/e51v" ] && printf yes || printf no)"
( BASH_COMPAT=5.9 ) >"$td/o59" 2>"$td/e59"
r59=$?
e59=$(<"$td/e59")
h59=no; case "$e59" in *"out of range"*) h59=yes ;; esac
printf 'bc_59 rc=%s out_of_range=%s\n' "$r59" "$h59"
( BASH_COMPAT=5.3 ) >"$td/o53" 2>"$td/e53"
r53=$?; minor="${BASH_VERSINFO[1]}"
c53=no; if { [ "$minor" -ge 3 ] && [ ! -s "$td/e53" ]; } || { [ "$minor" -lt 3 ] && [ -s "$td/e53" ]; }; then [ "$r53" -eq 0 ] && c53=yes; fi
printf 'bc_53_boundary_consistent=%s\n' "$c53"
declare -A m=( ['x']='XVAL' )
ek=''
( echo "${m[$ek]}" >/dev/null ) 2>"$td/er.txt"
r_read=$?; e_r=$(<"$td/er.txt"); has_bad=no; case "$e_r" in *"bad array subscript"*) has_bad=yes ;; esac
printf 'empty_read rc=%s bad_subscript_msg=%s\n' "$r_read" "$has_bad"
out_d=$( ( echo "${m[$ek]:-DEF}" ) 2>"$td/ed.txt" )
printf 'empty_default out=%s err_nonempty=%s\n' "$out_d" "$([ -s "$td/ed.txt" ] && printf yes || printf no)"
( set -e; echo "${m[$ek]}" >/dev/null; printf AFTER > "$td/se_mark" ) 2>"$td/ese.txt"
r_se=$?; printf 'empty_sete rc=%s after_executed=%s\n' "$r_se" "$([ -f "$td/se_mark" ] && printf yes || printf no)"
declare -A ms=( ['1+1']='expr_key' ['2']='two_val' ); declare -a ai=(10 20 30); ks='1+1'
printf 'assoc_key_1plus1=%s indexed_key_1plus1=%s\n' "${ms[$ks]}" "${ai[$ks]}"
```

| 实测边界与陷阱 | 默认契约与作用 | 实测边界与陷阱 |
|---|---|---|
| `shopt -q assoc_expand_once` 查询 | 查询选项状态：开启返回退出码 0，关闭返回退出码 1 | 本机默认关闭故返回 1；查询只取退出码，不要去解析对齐空格 |
| `shopt -s` 与 `shopt -u` 开关设置 | 分别开启与关闭 assoc_expand_once 单次展开选项 | 只影响当前 shell 作用域，测试放子 shell 里避免污染主脚本状态 |
| `$(( arr[$k] ))` 算术下标求值 | 在算术上下文里对关联数组下标求值并返回元素数值 | BASH_COMPAT 为 5.1 且关 assoc_expand_once 时二次展开 `$k` 的文本 |
| `BASH_COMPAT` 变量赋值与字符串回读 | 当前 shell 或子 shell 变量赋值即生效，无需 export | 紧凑数字 51 赋值 rc 为 0 且变量字符串就是 51，内部对应 5.1 级 |
| 越界 BASH_COMPAT 赋值与告警 | 超出当前 Bash 版本支持上限时向 stderr 打警告 | 退出码仍为 0；5.9 在 5.2 与 5.3 两端都越界，5.3 只在 5.2 上越界 |
| `${m[$ek]}` 空关联下标读取操作 | 下标变量为空串时触发 bad array subscript 诊断 | 不开 set -e 子 shell 退出码为 0；开 set -e 变 1 并跳过后续命令 |
| `:-` 默认值与 `[[ -v ... ]]` | 前者给缺省 stdout 值，后者测试元素是否存在 | 空下标下默认值兜不住 stderr 诊断；-v 返回 1 且 stderr 为空 |
| `${m[$k]}` 与 `${a[$k]}` 对比 | 关联数组把展开文本当字符串键，索引数组做算术求值 | 同一变量 k 为 1+1 时关联取键 1+1，索引算成下标 2 取到第三个元素 |

## 老脚本跨 Bash 版本迁移与插件键解析

一个原本跑在老版本 Bash 上的运维框架要同时支持打包环境里的 Git Bash 5.2 与新版 Bash 5.3，框架里大量用关联数组做配置表，并在算术表达式里统计计数器，例如 `$(( cnt[$key] + 1 ))` 或 `$(( m[$sub] ))`。框架启动脚本为了对齐旧行为设了兼容级别，某个插件又往键变量里塞了带 `$` 前缀的名字，结果同一套配置在新旧环境下取到的值不一样；与此同时，另一个清理脚本遍历配置键时如果某个键变量意外为空，读取语句在非 set -e 函数里返回 0，清理循环以为读到了空值就继续执行删除动作。这类 bug 单看每一行 Bash 都像对的，只有把展开阶段与退出码阶段拆开测才能复现。

第一步先把兼容级别和展开选项纳入显式管理，不靠默认值漂移。在脚本或独立作用域开头明确 `shopt -s assoc_expand_once`，让所有算术关联下标都走单次展开语义——本机实测即便 BASH_COMPAT 设为 5.1，开启 assoc_expand_once 后六格矩阵里对应单元也从 23 恢复到 42，与未设置兼容级别时完全一致。如果必须兼容要求 BASH_COMPAT 为旧值的第三方库，就用子 shell `( ... )` 隔离，或者保存旧值后恢复、用完 `unset BASH_COMPAT`（实测 unset 后立即从 23 回到 42 且变量处于未设置状态），绝不让库函数里的临时赋值泄漏给调用方。

第二步排查与设置 BASH_COMPAT 时绝不只看 `$?`。脚本里要给兼容赋值写专门的校验函数：赋值放进子 shell 并把 stderr 重定向到临时文件，先记录退出码，再读 stderr 文件判断是否含 `out of range`，同时回读 `$BASH_COMPAT` 字符串确认保存值；对版本天花板（如 5.3）则先取 minor 变量的值为 `${BASH_VERSINFO[1]}`（数组下标花括号一定不能省，写成 `$BASH_VERSINFO[1]` 会展开成类似 `5[1]` 的字面字符串）按当前版本分支判断预期。对于 `assoc_expand_once` 本身则用 `shopt -q assoc_expand_once` 的退出码判断开关（0 开 1 关），不要解析列表输出里的空格对齐。

第三步给键读取加非空前置校验和正确的错误捕获。在访问任何关联数组前，先用 `[[ -n $ek ]]` 明确拒绝空下标字符串——不要指望 `${m[$ek]:-DEF}` 的默认值帮你静默兜底，默认值只改 stdout 不改 stderr；也不要单靠 `[[ -v m[$ek] ]]` 区分空键和不存在键，因为空下标下 `-v` 返回 1 且 stderr 干净，和普通缺键返回值一样。确实需要捕获下标展开诊断时，统一写成 `( ... ) 2>"$tmp/err.txt"` 子 shell 外层重定向，读文件内容用 `$(<...)` 存变量后做 `case` 子串匹配，只判断包含不包含 bad array subscript，绝不把含行号的错误原文回显到标准输出。最后确认每个关联数组声明确实是 `declare -A`（可用 `declare -p` 输出前缀核对），别把关联表误声明成 `declare -a` 让 `1+1` 这类键被当成算术表达式算成索引 2。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
export LC_ALL=C
set +e
start_pwd=$PWD
td=$(mktemp -d) || exit 1
cd "$td" || exit 1
trap 'cd "$start_pwd" && rm -rf "$td"' EXIT

shopt -q assoc_expand_once
rc_def=$?
(
  shopt -s assoc_expand_once
  shopt -q assoc_expand_once
) 2>"$td/sh1.err"
rc_sub_on=$?
(
  shopt -u assoc_expand_once
  shopt -q assoc_expand_once
) 2>"$td/sh2.err"
rc_sub_off=$?
shopt -q assoc_expand_once
rc_after=$?
ok1=0
if [ "$rc_def" -eq 1 ] && [ "$rc_sub_on" -eq 0 ] && [ "$rc_sub_off" -eq 1 ] && [ "$rc_after" -eq 1 ]; then
  ok1=1
fi

run_cell() {
  local bc="$1" ao="$2"
  (
    if [ "$bc" = unset ]; then unset BASH_COMPAT; else BASH_COMPAT="$bc"; fi
    if [ "$ao" = off ]; then shopt -u assoc_expand_once; else shopt -s assoc_expand_once; fi
    f() {
      local -rAi assoc_array=( [x]=23 ['$x']=42 )
      local -r x='x'
      local -r subscript='$x'
      local v
      v=$(( assoc_array[$subscript] ))
      printf '%s' "$v"
    }
    f
  )
}

v_u_off=$(run_cell unset off 2>"$td/m_uo.err")
v_u_on=$(run_cell unset on 2>"$td/m_uon.err")
ok2=0
if [ "$v_u_off" = 42 ] && [ "$v_u_on" = 42 ] && [ ! -s "$td/m_uo.err" ] && [ ! -s "$td/m_uon.err" ]; then
  ok2=1
fi

v_51_off=$(run_cell 5.1 off 2>"$td/m_51o.err")
ok3=0
if [ "$v_51_off" = 23 ] && [ ! -s "$td/m_51o.err" ]; then
  ok3=1
fi

v_51_on=$(run_cell 5.1 on 2>"$td/m_51on.err")
ok4=0
if [ "$v_51_on" = 42 ] && [ ! -s "$td/m_51on.err" ]; then
  ok4=1
fi

v_52_off=$(run_cell 5.2 off 2>"$td/m_52o.err")
v_52_on=$(run_cell 5.2 on 2>"$td/m_52on.err")
ok5=0
if [ "$v_52_off" = 42 ] && [ "$v_52_on" = 42 ] && [ ! -s "$td/m_52o.err" ] && [ ! -s "$td/m_52on.err" ]; then
  ok5=1
fi

( BASH_COMPAT=51 ) >"$td/bc51.out" 2>"$td/bc51.err"
r51=$?
v51=$( ( BASH_COMPAT=51; printf '%s' "$BASH_COMPAT" ) 2>"$td/bc51v.err" )
ok6=0
if [ "$r51" -eq 0 ] && [ "$v51" = 51 ] && [ ! -s "$td/bc51.err" ] && [ ! -s "$td/bc51v.err" ]; then
  ok6=1
fi

( BASH_COMPAT=99 ) >"$td/o99" 2>"$td/e99"
r99=$?
e99=$(<"$td/e99")
ok7=0
case "$e99" in
  *"out of range"*) [ "$r99" -eq 0 ] && ok7=1 ;;
esac

( BASH_COMPAT=5.9 ) >"$td/o59" 2>"$td/e59"
r59=$?
e59=$(<"$td/e59")
ok8=0
case "$e59" in
  *"out of range"*) [ "$r59" -eq 0 ] && ok8=1 ;;
esac

( BASH_COMPAT=5.3 ) >"$td/o53" 2>"$td/e53"
r53=$?
e53=$(<"$td/e53")
minor="${BASH_VERSINFO[1]}"
ok9=0
if [ "$r53" -eq 0 ]; then
  if [ "$minor" -ge 3 ]; then
    [ ! -s "$td/e53" ] && ok9=1
  else
    case "$e53" in
      *"out of range"*) ok9=1 ;;
    esac
  fi
fi

declare -A m=( ['1+1']='expr_key' ['2']='two_val' )
declare -a a=(10 20 30)
k='1+1'
dm=$(declare -p m 2>"$td/dm.err")
da=$(declare -p a 2>"$td/da.err")
v_assoc="${m[$k]}"
v_idx="${a[$k]}"
ok10=0
if [ "$v_assoc" = expr_key ] && [ "$v_idx" = 30 ]; then
  case "$dm" in
    "declare -A "*) case "$da" in "declare -a "*) ok10=1 ;; esac ;;
  esac
fi

[ "$ok1" -eq 1 ] || exit 11
[ "$ok2" -eq 1 ] || exit 12
[ "$ok3" -eq 1 ] || exit 13
[ "$ok4" -eq 1 ] || exit 14
[ "$ok5" -eq 1 ] || exit 15
[ "$ok6" -eq 1 ] || exit 16
[ "$ok7" -eq 1 ] || exit 17
[ "$ok8" -eq 1 ] || exit 18
[ "$ok9" -eq 1 ] || exit 19
[ "$ok10" -eq 1 ] || exit 20
printf '%s\n' \
  shopt_default_off_and_toggle=true \
  matrix_default_unset_42_42=true \
  matrix_bc51_off_double_23=true \
  matrix_bc51_on_single_42=true \
  matrix_bc52_42_42=true \
  bcompat_numeric_51_literal_str=true \
  bcompat_99_warn_but_rc0=true \
  bcompat_59_warn_but_rc0=true \
  bcompat_53_ceiling_minor_aware=true \
  assoc_string_vs_index_arith_key=true
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
shopt_default_off_and_toggle=true
matrix_default_unset_42_42=true
matrix_bc51_off_double_23=true
matrix_bc51_on_single_42=true
matrix_bc52_42_42=true
bcompat_numeric_51_literal_str=true
bcompat_99_warn_but_rc0=true
bcompat_59_warn_but_rc0=true
bcompat_53_ceiling_minor_aware=true
assoc_string_vs_index_arith_key=true
```

![Bash 关联下标二次展开、BASH_COMPAT 与空键退出码 终端实测输出截图](/images/bash-assoc-expand-once-bash-compat-subscript-expansion-output.png)

basic 前两项先确认开关语义。`shopt_default_off_and_toggle=true` 验证主脚本里 `shopt -q assoc_expand_once` 默认退出码为 1（关闭），在子 shell 里 `shopt -s` 后查询退出码变 0、`shopt -u` 后变 1，而回到主脚本查询仍为 1——证明子 shell 设置不外泄，且 shopt 查询的 0 和 1 分别代表开和关。第二到第五项的测试夹具是同一个只读关联数组：键 `x` 的值是 23，字面键 `$x`（由单引号保护声明、实际含美元符和字母 x 两个字符）的值是 42；变量 `x` 值为 `x`，变量 `subscript` 值为字面字符串 `$x`。`matrix_default_unset_42_42=true` 验证不设置 BASH_COMPAT 时无论 `assoc_expand_once` 关还是开，`$(( assoc_array[$subscript] ))` 都算出 42（命中字面键 `$x`），且对应 stderr 文件为空，说明现代默认行为就是单次展开。

`matrix_bc51_off_double_23=true` 是整篇机制的核心证据：把 BASH_COMPAT 设为 5.1、保持 assoc_expand_once 关闭时，结果从 42 变成 23 且 stderr 为空。原因是第一遍下标展开把 `$subscript` 替换成字符串 `$x`，进入算术求值阶段后这串文本里的 `$x` 又被当成 shell 变量引用展开成 `x`，于是查表键变成 `x`、命中值 23。`matrix_bc51_on_single_42=true` 紧接着证明补救手段有效：保持 BASH_COMPAT 为 5.1 不变，只把 assoc_expand_once 打开，结果立刻回到 42——单次展开选项压过了 5.1 兼容级别的二次展开倾向。`matrix_bc52_42_42=true` 再验证 BASH_COMPAT 设为 5.2 时开关无论开关结果都是 42 且 stderr 为空，确认 5.2 兼容档已经切到单次展开默认行为。三组合起来就是一张完整的二因子控制表。

第六到九项测试 BASH_COMPAT 变量本身的赋值怪癖。`bcompat_numeric_51_literal_str=true` 验证在子 shell 里赋紧凑整数 51 时赋值退出码为 0，stderr 为空，而紧接着读 `$BASH_COMPAT` 得到的字符串精确为 `51`（不是带小数点的 5.1）——字符串原样保存，兼容级解析在内部完成。`bcompat_99_warn_but_rc0=true` 和 `bcompat_59_warn_but_rc0=true` 分别对 99 和 5.9 做子 shell 外层 stderr 重定向：两次赋值退出码都精确为 0，但 stderr 文件都非空且包含子串 `out of range`。5.9 高于 5.2 和 5.3，因此在两端都必然越界，是最稳的跨端告警样本；这也解释了为什么用 `if BASH_COMPAT=...` 判断设置成功与否会永远走进成功分支。

`bcompat_53_ceiling_minor_aware=true` 处理了唯一一个两端原生 stderr 不同的档位：BASH_COMPAT 赋 5.3 时子 shell 退出码同样为 0，但在 Bash 5.3.20 上 stderr 为空（自身支持 5.3 级），在 Git Bash 5.2.26 上 stderr 含 `out of range`（5.3 超出 5.2 上限）。脚本读取 `${BASH_VERSINFO[1]}` 作为 minor 值，大于等于 3 时断言 stderr 文件大小为 0，否则断言 stderr 含 `out of range`，两边最终 ok 都置 1，所以跨端输出依然逐字节一致。最后一项 `assoc_string_vs_index_arith_key=true` 验证声明类型差异：`declare -A m` 里键 `1+1` 的值是 expr_key、键 `2` 的值是 two_val，`declare -a a` 是 10、20、30，当 `k` 为字符串 `1+1` 时 `${m[$k]}` 得到 `expr_key`（字符串键查找），而 `${a[$k]}` 得到 `30`（算术求值 1+1 得索引 2）；`declare -p` 前缀也分别核对为 `declare -A` 与 `declare -a`。

## 常见报错与排查对照

下表归纳关联下标二次展开、BASH_COMPAT 告警和空下标展开在实战中的八类典型故障现象，给出触发机制与可直接落地的修复手段。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 算术下标取到 23 而期望 42 | BASH_COMPAT 为 5.1 且 assoc_expand_once 关闭，下标文本被二次展开 | 脚本开头执行 shopt -s assoc_expand_once，或避免旧兼容级别泄漏 |
| BASH_COMPAT 越界却只看到退出码 0 | 超出支持范围的兼容赋值只向 stderr 写 out of range 警告 | 额外检查 stderr 诊断或回读变量值并做行为探针，别只判断 $? |
| BASH_COMPAT 赋 5.3 在 Git Bash 5.2 报警告 | 当前 Bash 为 5.2 系，5.3 超出其支持的最大兼容级别 | 先用 BASH_VERSINFO 次版本号判断上限，跨端脚本只写公共档位 |
| 空下标读取被 if 判断为成功 | 未开 set -e 时展开失败命令被跳过，子 shell 最终退出码为 0 | 访问前用 [[ -n $k ]] 校验非空，并检查 stderr 而非只看退出码 |
| 默认值 DEF 生效但日志仍报 bad array subscript | :-DEF 只决定 stdout 取值，不抑制空下标展开期 stderr 诊断 | 先判空再用参数展开，不要指望默认值屏蔽错误输出 |
| 空下标语句后几行未执行就提前退出 | 开启 set -e 后空下标展开错误触发 errexit 立即中止子 shell | 在非致命探测场景显式包在 if 或临时 set +e 子 shell 中处理 |
| 把 bad array subscript 泄漏到了脚本外 | 只在简单命令尾部加 2>/dev/null，展开错误早于重定向发生 | 改成子 shell 外层重定向：`( cmd ) 2>file` 截获展开期 stderr |
| 键 1+1 在索引数组里取到第三个元素 | 漏写 -A 把关联数组声明成索引数组，下标被当算术式求值 | 用 declare -A 声明并可用 declare -p 前缀核对类型 |

## 进阶：空下标矩阵与存在性测试对照

进阶脚本把基础矩阵之外的深层行为串成十组检查：空下标在不开 set -e、加默认值、开 set -e、写入赋值和 `-v` 存在性测试下的完整退出码与 stderr 组合；`-v` 对带变量下标的三种引号写法；六格矩阵一次性复算；算术上下文 `$(( ... ))` 与普通参数展开 `${m[$k]}` 在同一组键上的对照；负数与 0 字符串键的关联/索引差异；以及运行时 `unset BASH_COMPAT` 的动态恢复效果。所有检查在 Bash 5.3.20 与 5.2.26 双端验证输出完全一致。

```bash
export LC_ALL=C
set +e
start_pwd=$PWD
td=$(mktemp -d) || exit 1
cd "$td" || exit 1
trap 'cd "$start_pwd" && rm -rf "$td"' EXIT

(
  declare -A m=( ['x']='XVAL' )
  ek=''
  ( echo "${m[$ek]}" >/dev/null ) 2>"$td/err_r.txt"
  printf '%s' "$?" >"$td/rc_r.txt"
) 2>"$td/outer_r.err"
rc_r=$(<"$td/rc_r.txt")
er_r=$(<"$td/err_r.txt")
ok1=0
case "$er_r" in
  *"bad array subscript"*) [ "$rc_r" -eq 0 ] && [ ! -s "$td/outer_r.err" ] && ok1=1 ;;
esac

out_d=$( ( declare -A m=( ['x']='XVAL' ); ek=''; echo "${m[$ek]:-DEF}" ) 2>"$td/err_d.txt" )
rc_d=$?
er_d=$(<"$td/err_d.txt")
ok2=0
case "$er_d" in
  *"bad array subscript"*) [ "$out_d" = DEF ] && [ "$rc_d" -eq 0 ] && ok2=1 ;;
esac

(
  declare -A m=( ['x']='XVAL' )
  ek=''
  ( set -e; echo "${m[$ek]}" >/dev/null; printf 'AFTER' > "$td/se_marker.txt" ) 2>"$td/err_se.txt"
  printf '%s' "$?" >"$td/rc_se.txt"
) 2>"$td/outer_se.err"
rc_se=$(<"$td/rc_se.txt")
er_se=$(<"$td/err_se.txt")
se_marker=no
[ -f "$td/se_marker.txt" ] && se_marker=yes
ok3=0
case "$er_se" in
  *"bad array subscript"*) [ "$rc_se" -eq 1 ] && [ "$se_marker" = no ] && [ ! -s "$td/outer_se.err" ] && ok3=1 ;;
esac

( declare -A m=( ['x']='XVAL' ); ek=''; m[$ek]='v' ) >"$td/w.out" 2>"$td/err_w.txt"
rc_w=$?
er_w=$(<"$td/err_w.txt")
ok4=0
case "$er_w" in
  *"bad array subscript"*) [ "$rc_w" -eq 1 ] && ok4=1 ;;
esac

( declare -A m=( ['x']='XVAL' ); ek=''; [[ -v m[$ek] ]] ) >"$td/v.out" 2>"$td/err_v.txt"
rc_v=$?
esz_v=$(wc -c < "$td/err_v.txt" | tr -d ' ')
if ( declare -A m=( ['x']='XVAL' ); [[ -v m[x] ]] ) 2>"$td/ve_ok.err"; then b_has=1; else b_has=0; fi
if ( declare -A m=( ['x']='XVAL' ); [[ -v m[nope] ]] ) 2>"$td/ve_no.err"; then b_no=1; else b_no=0; fi
ok5=0
if [ "$rc_v" -eq 1 ] && [ "$esz_v" -eq 0 ] && [ "$b_has" -eq 1 ] && [ "$b_no" -eq 0 ] && [ ! -s "$td/ve_ok.err" ] && [ ! -s "$td/ve_no.err" ]; then
  ok5=1
fi

declare -A m=( ['exists']='yes_v' )
k='exists'
if [[ -v 'm[$k]' ]] 2>"$td/b1.err" && [[ -v m[$k] ]] 2>>"$td/b1.err" && [[ -v "m[$k]" ]] 2>>"$td/b1.err"; then g_all=1; else g_all=0; fi
k='missing'
if [[ -v 'm[$k]' ]] 2>"$td/b2.err" || [[ -v m[$k] ]] 2>>"$td/b2.err" || [[ -v "m[$k]" ]] 2>>"$td/b2.err"; then m_any=1; else m_any=0; fi
ok6=0
if [ "$g_all" -eq 1 ] && [ "$m_any" -eq 0 ] && [ ! -s "$td/b1.err" ] && [ ! -s "$td/b2.err" ]; then
  ok6=1
fi

one_arith_cell() {
  (
    local bc="$1" ao="$2"
    if [ "$bc" = unset ]; then unset BASH_COMPAT; else BASH_COMPAT="$bc"; fi
    if [ "$ao" = off ]; then shopt -u assoc_expand_once; else shopt -s assoc_expand_once; fi
    local -rA assoc_array=( [x]=23 ['$x']=42 )
    local -r x='x'
    local -r subscript='$x'
    printf '%s' "$(( assoc_array[$subscript] ))"
  )
}

one_param_cell() {
  (
    local bc="$1" ao="$2"
    if [ "$bc" = unset ]; then unset BASH_COMPAT; else BASH_COMPAT="$bc"; fi
    if [ "$ao" = off ]; then shopt -u assoc_expand_once; else shopt -s assoc_expand_once; fi
    local -rA assoc_array=( [x]=23 ['$x']=42 )
    local -r x='x'
    local -r subscript='$x'
    printf '%s' "${assoc_array[$subscript]}"
  )
}

six=$( (
  for bcompat in unset 5.1 5.2; do
    for aopt in off on; do
      printf '%s ' "$(one_arith_cell "$bcompat" "$aopt")"
    done
  done
) 2>"$td/six.err" )
six_trim="${six% }"
ok7=0
if [ "$six_trim" = '42 42 23 42 42 42' ] && [ ! -s "$td/six.err" ]; then
  ok7=1
fi

seq_p=$( (
  for spec in unset:off 5.1:off 5.1:on 5.2:off; do
    printf '%s ' "$(one_param_cell "${spec%:*}" "${spec#*:}")"
  done
) 2>"$td/seqp.err" )
seq_a=$( (
  for spec in unset:off 5.1:off 5.1:on 5.2:off; do
    printf '%s ' "$(one_arith_cell "${spec%:*}" "${spec#*:}")"
  done
) 2>"$td/seqa.err" )
seq_lit=$( (
  BASH_COMPAT=5.1
  shopt -u assoc_expand_once
  declare -rA assoc_array=( [x]=23 ['$x']=42 )
  printf '%s' "${assoc_array['$x']}"
) 2>"$td/seql.err" )
ok8=0
if [ "${seq_p% }" = '42 42 42 42' ] && [ "${seq_a% }" = '42 23 42 42' ] && [ "$seq_lit" = 42 ] && [ ! -s "$td/seqp.err" ] && [ ! -s "$td/seqa.err" ] && [ ! -s "$td/seql.err" ]; then
  ok8=1
fi

declare -A mn=( ['0']='zero_key' ['-1']='neg_key' )
declare -a an=(10 20 30)
k='-1'
mn_neg="${mn[$k]}"
an_neg="${an[$k]}"
k='0'
mn_zero="${mn[$k]}"
an_zero="${an[$k]}"
ok9=0
if [ "$mn_neg" = neg_key ] && [ "$an_neg" = 30 ] && [ "$mn_zero" = zero_key ] && [ "$an_zero" = 10 ]; then
  ok9=1
fi

unst=$( (
  BASH_COMPAT=5.1
  shopt -u assoc_expand_once
  declare -rA assoc_array=( [x]=23 ['$x']=42 )
  x='x'
  subscript='$x'
  v1=$(( assoc_array[$subscript] ))
  unset BASH_COMPAT
  v2=$(( assoc_array[$subscript] ))
  if [ -z "${BASH_COMPAT+x}" ]; then is_unset=1; else is_unset=0; fi
  printf '%s %s %s' "$v1" "$v2" "$is_unset"
) 2>"$td/unst.err" )
ok10=0
if [ "$unst" = '23 42 1' ] && [ ! -s "$td/unst.err" ]; then
  ok10=1
fi

[ "$ok1" -eq 1 ] || exit 11
[ "$ok2" -eq 1 ] || exit 12
[ "$ok3" -eq 1 ] || exit 13
[ "$ok4" -eq 1 ] || exit 14
[ "$ok5" -eq 1 ] || exit 15
[ "$ok6" -eq 1 ] || exit 16
[ "$ok7" -eq 1 ] || exit 17
[ "$ok8" -eq 1 ] || exit 18
[ "$ok9" -eq 1 ] || exit 19
[ "$ok10" -eq 1 ] || exit 20
printf '%s\n' \
  empty_read_noerrexit_rc0_err=true \
  empty_default_out_def_err_still=true \
  empty_errexit_rc1_skips_next=true \
  empty_assign_rc1_even_noerrexit=true \
  empty_v_test_rc1_clean_stderr=true \
  v_test_var_expands_in_quotes=true \
  matrix_six_tuple_exact=true \
  param_expand_vs_arith_context=true \
  neg_and_zero_key_type_diff=true \
  unset_bcompat_restores_modern_default=true
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
empty_read_noerrexit_rc0_err=true
empty_default_out_def_err_still=true
empty_errexit_rc1_skips_next=true
empty_assign_rc1_even_noerrexit=true
empty_v_test_rc1_clean_stderr=true
v_test_var_expands_in_quotes=true
matrix_six_tuple_exact=true
param_expand_vs_arith_context=true
neg_and_zero_key_type_diff=true
unset_bcompat_restores_modern_default=true
```

前五项把空关联下标的行为拆成五个维度，每个维度都和直觉有出入。`empty_read_noerrexit_rc0_err=true` 验证在未开 set -e 时执行 `( echo "${m[$ek]}" >/dev/null )` 外层捕获的退出码是 0，但 stderr 文件里包含 `bad array subscript` 子串且外层 stderr 仍为空——展开失败的那条简单命令被 bash 跳过了，子 shell 后面没有别的失败语句，最终状态就落回 0。`empty_default_out_def_err_still=true` 验证 `${m[$ek]:-DEF}` 捕获到的 stdout 精确等于 `DEF`、退出码也是 0，同时 stderr 文件非空且含 `bad array subscript`：默认值表达式是在展开失败后作为替代文本继续求值的，诊断信息照样先发出来了。`empty_errexit_rc1_skips_next=true` 在子 shell 内开 `set -e` 后同样读取空下标，外层拿到退出码 1，脚本内预备写的 AFTER 标记文件根本不存在（`se_marker` 为 no），证明后续语句被 errexit 硬切断。

`empty_assign_rc1_even_noerrexit=true` 对比读写不对称：未开 set -e 做写入 `m[$ek]=v` 时，子 shell 退出码直接是 1（不像读取那样回到 0），stderr 同样含 `bad array subscript`。也就是说在关闭 errexit 的上下文里，读空下标能返回 0 而写空下标返回 1，把一段读取+写入混在一起的逻辑放进同一个 `if` 条件判断里会得到分裂的结果。`empty_v_test_rc1_clean_stderr=true` 则验证 `[[ -v m[$ek] ]]` 返回退出码 1 且 stderr 文件大小精确为 0（没有任何 bad array subscript 输出）；同时非空已存在键 `[[ -v m[x] ]]` 返回条件真（`b_has` 为 1）、非空缺失键 `[[ -v m[nope] ]]` 返回条件假（`b_no` 为 0），且这两条非空测试 stderr 也都为空。所以 `-v` 把空下标当成「测试为假」安静处理，不会替你区分「键不存在」与「键名为空串非法」。

`v_test_var_expands_in_quotes=true` 解决 `-v` 写法的引号困惑。对 `declare -A m` 里存在的键 exists，当 `k` 等于 `exists` 时，`[[ -v m[$k] ]]` 不加引号、外层双引号包整个表达式、以及外层单引号包整个表达式三种写法在 `-v` 测试里全部返回条件真（`g_all` 为 1）；把 `k` 改成 `missing` 后三种写法又全部返回条件假（`m_any` 为 0），且临时 stderr 文件全为空。最容易误解的是单引号写法：即便在条件表达式外面套了单引号阻止当前词法阶段展开，`-v` 内部解析数组下标时依然会处理 `$k` 变量，并不是把 `$k` 三个字符当成字面键名去查。写脚本时用 `if ...; then ... else ...` 结构接住条件结果，避免裸 `[[ ... ]]` 假值影响脚本末尾退出码。

`matrix_six_tuple_exact=true` 在独立子 shell 里按 `unset`、5.1、5.2 与 `off`、`on` 嵌套循环完整复算六格算术矩阵，拼出的字符串精确等于 `42 42 23 42 42 42` 且 stderr 为空，与 basic 逐项断言完全互证。`param_expand_vs_arith_context=true` 则是本片进阶最有新意的上下文对照：固定四种组合顺序（未设/off、5.1/off、5.1/on、5.2/off），普通参数展开 `${assoc_array[$subscript]}` 输出的序列是 `42 42 42 42`，而算术求值 `$(( assoc_array[$subscript] ))` 输出的序列是 `42 23 42 42`；另外在 BASH_COMPAT 为 5.1 且关 assoc_expand_once 的子 shell 里直接写字面键访问，关联数组照样返回 42（对应 `seq_lit` 变量），stderr 全为空。这说明在本文这组 `$subscript` 值为字面 `$x` 的样本上，「二次展开错位」精准出现在算术求值上下文，而普通字符串参数展开四格都按一次展开后的键 `$x` 命中了值 42——所以讨论这个坑时不要把普通字符串取下标和算术上下文混为一谈，纯字符串查表优先用普通参数展开，涉及算术上下文再配合 assoc_expand_once。

最后两项补齐键类型与运行时兼容状态切换。`neg_and_zero_key_type_diff=true` 设关联数组 `mn` 含键 `0`（值 zero_key）和键 `-1`（值 neg_key），索引数组 `an` 为 10、20、30：当 `k` 为字符串 `-1` 时，关联数组读出 `neg_key`（纯字符串键匹配），索引数组读出 `30`（负数索引表示倒数第一个元素）；当 `k` 为 `0` 时关联读出 `zero_key`、索引读出 `10`。字符串键 `-1` 和算术相对索引 `-1` 语义完全不同。`unset_bcompat_restores_modern_default=true` 在同一个子 shell 里先设 BASH_COMPAT 为 5.1 并关 assoc_expand_once，算出 `v1` 为 23；随后执行 `unset BASH_COMPAT` 再算同一下标，`v2` 立刻变回 42，同时检查 `${BASH_COMPAT+x}` 展开为空确认变量确实回到未设置状态（`is_unset` 为 1），输出 `23 42 1` 且 stderr 为空。兼容行为是运行时可变的动态状态而非只读编译常量，这就是为什么临时修改它的库代码必须用子 shell 隔离或显式恢复。

## 注意事项与适用边界

- 关联数组要求 Bash 4 及以上；本文矩阵在 Bash 5.3.20 与 Git Bash 5.2.26 双端复核一致，更老的 Bash 4.x 默认展开行为可能不同，不要在老环境直接照搬默认值结论。
- 本文只用数值键值演示二次展开错位，刻意不运行任何命令替换载荷；防御不可信键输入时应坚持单次展开选项、非空与白名单字符校验，并避免把外部输入直接拼进算术求值。
- 脚本顶部不建议全局开 set -e 后裸跑空下标探测：set -e 在条件上下文和子 shell 里还有额外忽略规则，关键分支显式用 if 判断并捕获 stderr 更可控。
- 读取 stderr 文件断言时只匹配稳定的英文子串如 bad array subscript 或 out of range，不要把带行号和临时路径的整行错误文本写进断言或打印到标准输出。

