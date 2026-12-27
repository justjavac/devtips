---
title: BASH_SUBSHELL 与 SHLVL：子 shell 层级对照
slug: bash-subshell-depth-shlvl-contrast
summary: BASH_SUBSHELL 随子 shell 递增，SHLVL 随 bash 进程递增，算术不变。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-17'
publishedAt: '2026-08-17'
tags:
- bash
- shell
- subshell
- environment
---

区分 Bash 中两个长得像「嵌套层级计数器」的特殊变量 BASH_SUBSHELL 与 SHLVL，核心抓手是认清它们统计的根本不是同一维度：前者数当前 shell 相对本进程的 fork 子 shell 深度，后者数 Bash 进程实例的嵌套层级，因此在括号子 shell、命令替换、算术展开、点源脚本和派生子 bash 中走势截然不同。

很多脚本作者第一次看到这两个变量名，会以为它们只是同一概念的两个别名，或者看到某个场景里数值一起变就想当然推断在别处也同步。实测结果会直接打破这种直觉：在单层括号子 shell ( ... ) 里，BASH_SUBSHELL 相对主 shell 基准精确加 1，而直接读取的 SHLVL 变量值却原地不动；到了双层 ( ( ... ) ) 里，BASH_SUBSHELL 变成基准加 2，SHLVL 依然不动；一旦换成启动一个全新的 bash 子进程，局面立刻反转——新进程里的 BASH_SUBSHELL 直接重置回 0，而 SHLVL 相对主 shell 基准加了 1。一个度量「当前进程内分叉了几层子执行环境」，另一个度量「启动了几代真正的 bash 程序实例」，用这一条主线就能把八种场景全部串起来。

本篇结论均在 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS）双端多轮实跑一致。SHLVL 断言全部写成相对入口基准 sl_main 的差值或相等关系，不硬编码 sl_main 等于 1，因为外层 shell 或 CI 环境不同会让入口读数变成 2 或 3，只有相对偏移稳定。脚本开头用 shopt -u lastpipe 关闭 lastpipe，保证管道段默认在 fork 子 shell 运行。进程 PID 与目录栈不在本篇展开。

本篇最硬核的发现藏在「从子 shell 里再启动子 bash」这个组合场景里。新 bash 子进程的 BASH_SUBSHELL 依然从 0 起步，但当它是括号子 shell 里的唯一/末尾命令时，它的 SHLVL 实测等于主基准 sl_main 而不是 sl_main 加 1——这背后是因为 Bash 为子 shell 末尾直接 exec 的外部命令准备环境时，导出的 SHLVL 数值被下调了 1，新 bash 启动自增 1 后刚好抵消回到原值；而如果子 bash 命令在子 shell 中处于非末尾位置（后面还要继续执行别的命令、由子 shell 再 fork 一次子进程来跑它），派生出的新 bash 里 SHLVL 又会变成 sl_main 加 1。把这一层「变量读数 vs 导出环境值 vs 子进程自增」以及「末尾直接 exec vs 非末尾额外 fork」的机制讲透，以后读到任何嵌套层级都能一眼看穿。

## 操作与核心参数

下面这段核心代码先记录主基准 sl_main 与 bs_main 并关闭 lastpipe，用直接重定向测括号子 shell 与命令替换深度，再对照算术赋值副作用、source 点源以及主 shell 和子 shell 派生子 bash 的差值。条件失败立即非零退出，全过才打印固定英文摘要。

```bash
sl_main="$SHLVL"
bs_main="$BASH_SUBSHELL"
shopt -u lastpipe
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

[[ "$sl_main" =~ ^[0-9]+$ ]] || exit 1

( printf '%s\n' "$BASH_SUBSHELL" > "$tmp/p1_bs"; printf '%s\n' "$SHLVL" > "$tmp/p1_sl" )
[[ "$(<"$tmp/p1_bs")" == "$((bs_main + 1))" ]] || exit 1
[[ "$(<"$tmp/p1_sl")" == "$sl_main" ]] || exit 1
printf 'paren_subshell: bs_plus1_sl_unchanged\n'

cs=$(printf '%s' "$BASH_SUBSHELL")
[[ "$cs" == "$((bs_main + 1))" ]] || exit 1
x=$((BASH_SUBSHELL))
[[ "$x" == "$bs_main" ]] || exit 1
printf 'cmdsubst_plus1_arith_zero_offset\n'

n=10
xa=$((n+=1))
[[ "$xa" == "11" && "$n" == "11" ]] || exit 1
n=10
y=$(n=$((n+1)); printf '%s' "$n")
[[ "$n" == "10" && "$y" == "11" ]] || exit 1
printf 'arith_mutates_vs_cmdsubst_isolates\n'

printf '%s\n' 'src_bs="$BASH_SUBSHELL"' > "$tmp/s.sh"
source "$tmp/s.sh"
[[ "$src_bs" == "$bs_main" ]] || exit 1
printf 'source_current_shell_depth_unchanged\n'

printf '%s\n' 'printf "%s\n" "$BASH_SUBSHELL" > "$OUT_BS"' 'printf "%s\n" "$SHLVL" > "$OUT_SL"' > "$tmp/c.sh"
export OUT_BS="$tmp/m_bs" OUT_SL="$tmp/m_sl"
"$BASH" --norc "$tmp/c.sh"
[[ "$(<"$tmp/m_bs")" == "0" && "$(( $(<"$tmp/m_sl") - sl_main ))" == "1" ]] || exit 1
export OUT_BS="$tmp/s_bs" OUT_SL="$tmp/s_sl"
( "$BASH" --norc "$tmp/c.sh" )
[[ "$(<"$tmp/s_bs")" == "0" && "$(( $(<"$tmp/s_sl") - sl_main ))" == "0" ]] || exit 1
printf 'child_main_sl_plus1_child_in_sub_sl_same\n'
```

| SHLVL 表现与机制说明 | BASH_SUBSHELL 相对基准 | SHLVL 表现与机制说明 |
|---|---|---|
| 主 shell 脚本顶层基准变量读数记录 | 等于主基准 bs_main（脚本入口正常为 0） | 等于主基准 sl_main（非负整数，绝对值随启动环境而变） |
| 括号子 shell 单层与双层括号嵌套调用 | 单层偏移 +1，双层 ( ( ) ) 偏移 +2 | 内部直接读 SHLVL 变量均保持 sl_main 不变，不随子 shell 层数增加 |
| 命令替换 `$( ... )` 内部求值位置 | 内层直接执行命令时深度偏移 +1 层，详见脚本实测断言 | 内部读变量为 sl_main；注意外层再套 $( ) 会多算一层子 shell |
| 管道左侧子 shell 段的内部深度读数 | lastpipe 关闭时偏移 +1（fork 子 shell） | 左段内部读数为 sl_main；开启 lastpipe 可能改变特定段运行位置 |
| 算术展开 `$(( ... ))` 求值位置 | 不 fork 新子 shell，在所在上下文求值 | SHLVL 不变；变量自增等算术赋值直接修改当前上下文里的变量 |
| `source` 点命令执行脚本时的上下文 | 借用调用处上下文，主 shell 调用偏移 0 | SHLVL 不变；被 source 文件里赋值变量直接留在当前 shell 变量表 |
| 主 shell 直接派生新 bash 子进程 | 新启动 bash 子进程内部深度变量重置为 0 | 新进程内 SHLVL 为 sl_main 加 1（继承环境后启动自增 1） |
| 子 shell 内派生子 bash（末尾/唯一） | 子 shell 内新 bash 子进程深度变量重置为 0 | 实测子进程内为 sl_main：子 shell 导出环境值下调 1 抵消启动自增 |

## Shell 脚本里判断能否安全修改全局状态的环境自检

设想你在维护一套 Shell 函数库：其中清理工作区的函数只能在当前顶层 shell 执行（它要设置全局变量供后续步骤使用），若被误放进括号子 shell、命令替换或管道段里跑，函数内部改完的全局变量会随子 shell 退出全部丢失，后续步骤读到旧值而静默失败。

自检第一步用 BASH_SUBSHELL 而不是 SHLVL 判断子 shell：在当前上下文读取 BASH_SUBSHELL 与入口基准 bs_main 比较，若大于 bs_main 说明正处于 fork 子 shell 分支。为什么不能用 SHLVL 判子 shell？因为实测括号子 shell 内的 SHLVL 变量读数与主 shell 完全相同，用它判断会直接漏判。自检第二步区分「新 exec 的 bash 进程」：新 bash 进程里 BASH_SUBSHELL 重新从 0 开始，而从主 shell 直接派生的新 bash 其 SHLVL 为 sl_main 加 1，两个信号互补。

写检测代码时避免用多层嵌套命令替换包括号子 shell 测值（会把包装层算进去），并注意 lastpipe 状态，必要时显式 shopt -u lastpipe 固定。预期结果是全局状态修改函数一旦在子 shell 分支被调用就明确报错退出，不再静默丢配置。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
sl_main="$SHLVL"
bs_main="$BASH_SUBSHELL"
shopt -u lastpipe
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

[[ "$sl_main" =~ ^[0-9]+$ ]] || exit 1
[[ "$bs_main" =~ ^[0-9]+$ ]] || exit 1
[[ "$SHLVL" == "$sl_main" && "$BASH_SUBSHELL" == "$bs_main" ]] || exit 1

(
  printf '%s\n' "$BASH_SUBSHELL" > "$tmp/p1_bs"
  printf '%s\n' "$SHLVL" > "$tmp/p1_sl"
)
( (
  printf '%s\n' "$BASH_SUBSHELL" > "$tmp/p2_bs"
  printf '%s\n' "$SHLVL" > "$tmp/p2_sl"
) )

p1_bs=$(<"$tmp/p1_bs"); p1_sl=$(<"$tmp/p1_sl")
p2_bs=$(<"$tmp/p2_bs"); p2_sl=$(<"$tmp/p2_sl")
[[ "$p1_bs" == "$((bs_main + 1))" && "$p1_sl" == "$sl_main" ]] || exit 1
[[ "$p2_bs" == "$((bs_main + 2))" && "$p2_sl" == "$sl_main" ]] || exit 1

cs_bs=$(printf '%s' "$BASH_SUBSHELL")
cs_dummy=$(printf '%s' "$SHLVL" > "$tmp/cs_sl")
cs_sl=$(<"$tmp/cs_sl")
[[ "$cs_bs" == "$((bs_main + 1))" && "$cs_sl" == "$sl_main" ]] || exit 1

{ printf '%s\n' "$BASH_SUBSHELL" > "$tmp/pipe_bs"
  printf '%s\n' "$SHLVL" > "$tmp/pipe_sl"
  printf 'go'
} | cat > "$tmp/pipe_sink"
pipe_bs=$(<"$tmp/pipe_bs"); pipe_sl=$(<"$tmp/pipe_sl"); sink=$(<"$tmp/pipe_sink")
[[ "$pipe_bs" == "$((bs_main + 1))" && "$pipe_sl" == "$sl_main" && "$sink" == "go" ]] || exit 1
[[ "$(shopt -p lastpipe)" == "shopt -u lastpipe" ]] || exit 1

x=$((BASH_SUBSHELL))
[[ "$x" == "$bs_main" ]] || exit 1
(( BASH_SUBSHELL == bs_main )) || exit 1

n=10
xa=$((n+=1))
[[ "$n" == "11" && "$xa" == "11" ]] || exit 1

n=10
y=$(n=$((n+1)); printf '%s' "$n")
[[ "$n" == "10" && "$y" == "11" ]] || exit 1

printf '%s\n' 'src_bs_seen="$BASH_SUBSHELL"' 'src_sl_seen="$SHLVL"' 'src_token="from_src"' > "$tmp/src.sh"
source "$tmp/src.sh"
[[ "$src_bs_seen" == "$bs_main" && "$src_sl_seen" == "$sl_main" && "$src_token" == "from_src" ]] || exit 1

printf '%s\n' 'printf "%s\n" "$BASH_SUBSHELL" > "$OUT_BS"' 'printf "%s\n" "$SHLVL" > "$OUT_SL"' > "$tmp/child.sh"
export OUT_BS="$tmp/cm_bs" OUT_SL="$tmp/cm_sl"
"$BASH" --norc "$tmp/child.sh"
cm_bs=$(<"$tmp/cm_bs"); cm_sl=$(<"$tmp/cm_sl")
[[ "$cm_bs" == "0" && "$((cm_sl - sl_main))" == "1" ]] || exit 1

printf '%s=true\n' \
  'main_baseline_integer' \
  'paren_single_bs_plus1_sl_same' \
  'paren_double_bs_plus2_sl_same' \
  'cmdsubst_bs_plus1_sl_same' \
  'pipeline_left_bs_plus1_lastpipe_off' \
  'arith_reads_main_bs_zero_offset' \
  'arith_assignment_mutates_current_shell' \
  'cmdsubst_assignment_isolated' \
  'source_runs_in_current_shell' \
  'child_bash_from_main_resets_bs_raises_sl'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
main_baseline_integer=true
paren_single_bs_plus1_sl_same=true
paren_double_bs_plus2_sl_same=true
cmdsubst_bs_plus1_sl_same=true
pipeline_left_bs_plus1_lastpipe_off=true
arith_reads_main_bs_zero_offset=true
arith_assignment_mutates_current_shell=true
cmdsubst_assignment_isolated=true
source_runs_in_current_shell=true
child_bash_from_main_resets_bs_raises_sl=true
```

![BASH_SUBSHELL 与 SHLVL：子 shell 层级对照 终端实测输出截图](/images/bash-subshell-depth-shlvl-contrast-output.png)

`main_baseline_integer=true` 是整篇测量的锚点：脚本第一行就捕获 sl_main 保存主 shell 的 SHLVL、bs_main 保存主基准 BASH_SUBSHELL，断言两者都匹配纯数字正则（sl_main 为非负整数字符串，不断言它等于 1），并确认紧接着读 $SHLVL 和 $BASH_SUBSHELL 仍与基准一致。为什么反复强调相对基准？因为 bash 启动新实例时会把自己环境里的 SHLVL 数值加 1 再放进 shell 变量，而 runner 或你的外层终端本身也有 SHLVL，脚本接手到的绝对值取决于外层环境；但「往下走一层 fork 子 shell 加多少、启动一代新 bash 加多少」的差值规则与绝对起点无关。脚本还在开头执行 shopt -u lastpipe 并用 shopt -p lastpipe 的输出确认选项保持关闭，排除管道实现优化对读数的干扰。

接下来三行展示了 fork 子 shell 家族的标准签名。`paren_single_bs_plus1_sl_same=true` 验证单层括号子 shell：脚本没有把读数包进嵌套命令替换，而是直接在 ( ... ) 里用 printf 把 BASH_SUBSHELL 和 SHLVL 普通重定向写到两个临时文件，随后在外层读取文件内容比对——单层括号内 BASH_SUBSHELL 精确等于 bs_main 加 1，SHLVL 精确等于 sl_main。`paren_double_bs_plus2_sl_same=true` 用 ( ( ... ) ) 双层嵌套证明 BASH_SUBSHELL 是严格的层数计数器：每多 fork 一层括号子 shell 就再精确加 1（变为 bs_main 加 2），而 SHLVL 依然纹丝不动保持 sl_main。`cmdsubst_bs_plus1_sl_same=true` 验证命令替换同属子 shell 家族：cs 由命令替换内直接作为唯一命令执行的 printf 输出得到（cs 的值就是内层 printf 打印的 BASH_SUBSHELL），结果精确为 bs_main 加 1；同时用普通重定向把内层 SHLVL 写进文件，读出仍等于 sl_main。`pipeline_left_bs_plus1_lastpipe_off=true` 把同一结论推广到管道：左侧大括号组向文件写两个值并往管道里 printf 字符 go 供右侧 cat 消费，在 lastpipe 关闭的前提下，左段内部 BASH_SUBSHELL 等于 bs_main 加 1、SHLVL 等于 sl_main，右侧 sink 文件收到的字符恰好是 go，且测完后 shopt -p lastpipe 依然确认选项关闭未被改变。

中间三行戳破「$(( ... )) 双括号算术和 $( ... ) 命令替换是一家人」的经典错觉。`arith_reads_main_bs_zero_offset=true` 验证在主 shell 直接执行 x 赋值为算术展开 $((BASH_SUBSHELL)) 的结果，得到的 x 等于主基准 bs_main，而且算术命令 (( BASH_SUBSHELL == bs_main )) 返回成功退出状态——算术展开根本不在 fork 出来的子 shell 里运行，它就在当前 shell 的上下文里直接求值，所以主 shell 里读到主基准值。但请注意这个结论的准确表述是「算术展开在哪层上下文就在哪层读数」，而不是「算术展开强制返回 0」：进阶脚本会马上展示在子 shell 里做算术展开会读到子 shell 的深度。`arith_assignment_mutates_current_shell=true` 把这个「不隔离」从读数推到写副作用：初始化 n 为 10 后执行算术自增赋值（n 加 1 并赋给 xa），外层 n 变成 11，xa 也是 11——因为算术求值没有子 shell 边界，对变量 n 的修改直接落在当前 shell 的变量表里。`cmdsubst_assignment_isolated=true` 给出针锋相对的镜像结果：同样从 n 为 10 出发，把同样的 n 加 1 逻辑放进 $( ... ) 命令替换里执行并让内层打印新 n 的值，命令替换输出的 y 是 11，但外层变量 n 读完依然是 10！因为命令替换发生在 fork 出的子 shell 里，子 shell 对变量表的任何修改随着子 shell 退出全部丢弃，外层只能拿到通过标准输出传回来的字符串结果。理解这一点，就能明白为什么 $( ) 里 cd 目录或 export 变量不会影响主脚本，而算术自增、算术赋值会立刻影响外层循环计数器。

最后两行分别对照点源执行与新进程派生。`source_runs_in_current_shell=true` 在被测目录生成 src.sh，内容包含把 BASH_SUBSHELL 赋给变量、把 SHLVL 赋给变量以及设置一个标记字符串，然后在主 shell 用 source 执行它：读回两个变量分别等于 bs_main 和 sl_main（偏移都是 0），而且 src.sh 里赋值的标记字符串在外层直接可见——这从变量副作用和深度读数两方面证明 source（或等价点命令）既不 fork 子 shell 也不启动新 bash，它就是「把文件内容逐行拿到当前 shell 里直接执行」。顺带的安全推论是：被 source 文件里的 cd 会改当前目录、变量赋值会覆盖当前变量，所以测试脚本里绝不要在被 source 文件里写退出整个 shell 的命令。`child_bash_from_main_resets_bs_raises_sl=true` 则启动真正的子进程：脚本用单引号外层字符串写出 child.sh（防止 $BASH_SUBSHELL 和 $SHLVL 在外层生成文件时就被提前展开成主 shell 的值），预先 export 输出文件路径变量 OUT_BS 与 OUT_SL，然后调用 "$BASH" --norc 加脚本文件路径——不用 -c 多行字符串，避免引号转义歧义。结果子 bash 自己写出的 BASH_SUBSHELL 是字符串 0（新进程有自己的顶层执行上下文，从 0 重新计数），而它写出的 SHLVL 减去 sl_main 的差值精确为 1（主 shell 环境 SHLVL 为 sl_main，新 bash 启动自增 1 得到 sl_main 加 1）。至此两组变量的核心分歧一目了然：fork 子 shell 加 BASH_SUBSHELL 不加 SHLVL，新 bash 进程重置 BASH_SUBSHELL 并加 SHLVL。

## 常见报错与排查对照

下表整理了排查 BASH_SUBSHELL 与 SHLVL 读数时最容易遇到的测量污染、环境差异与语义误读问题，按现象、原因与修正办法逐项对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 子 shell 读数比预期多 1（如得 2） | 用外层 $( ... ) 包住括号子 shell 去读值，多套了一层命令替换子 shell | 改为在目标上下文内把 printf 结果直接重定向到文件，或用内层唯一命令直接测 |
| 子 shell 内 SHLVL 与主 shell 同值 | 以为 SHLVL 在每个 fork 子 shell 内都会自增 | 测 fork 子 shell 深度用 BASH_SUBSHELL 相对偏移；SHLVL 只跟踪 bash 进程层级 |
| 主 shell 入口 SHLVL 不是 1 报错 | 脚本由更外层 bash 或 CI 代理启动，继承的环境 SHLVL 已大于 0 | 只断言 sl_main 为非负整数，后续全部用 sl_main 的相对差值或相等关系 |
| 算术自增赋值之后外层变量也跟着改变 | 在 $(( ... )) 里写变量赋值，以为它和命令替换一样隔离作用域 | 算术展开在当前 shell 直接求值有副作用；需要隔离副作用时用子 shell 或命令替换 |
| 管道段改全局变量后主脚本读不到 | 默认 lastpipe 关闭时管道左侧段在 fork 子 shell 中执行 | 调整数据流传递方式避免依赖管道段写主 shell 变量；先确认 lastpipe 配置 |
| 生成子脚本后子 bash 测出的深度全是 0 | 外层生成脚本用了双引号字符串，提前把内层变量展开成了外层值 | 生成脚本内容的 printf 参数用单引号包起来，让变量留给子脚本运行时再展开 |
| 子 shell 内子 bash 的 SHLVL 不固定 | 末尾直接 exec 与非末尾额外 fork 传给子进程的环境 SHLVL 不同 | 理解 sl_main 与 sl_main 加 1 两种实测场景边界，不硬编码未实测嵌套绝对值 |

## 导出环境下调机制、末尾 exec 差异与测量陷阱复现

进阶脚本深入三组进阶现场：第一组把「算术展开在子 shell 内读到子 shell 深度」与嵌套命令替换多算一层、lastpipe 前后状态不变量放在一起交叉验证；第二组系统对照新 bash 子进程在主 shell、唯一命令子 shell、非末尾子 shell、双层子 shell 中拿到的 SHLVL；第三组验证子 shell 内的 source 与变量修改隔离。

```bash
sl_main="$SHLVL"
bs_main="$BASH_SUBSHELL"
shopt -u lastpipe
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

[[ "$sl_main" =~ ^[0-9]+$ ]] || exit 1

printf '%s\n' "$SHLVL" > "$tmp/main_sl"
( printf '%s\n' "$SHLVL" > "$tmp/sub_sl" )
( ( printf '%s\n' "$SHLVL" > "$tmp/sub2_sl" ) )
cs_dummy=$(printf '%s\n' "$SHLVL" > "$tmp/cs_sl")
[[ "$(<"$tmp/main_sl")" == "$sl_main" ]] || exit 1
[[ "$(<"$tmp/sub_sl")" == "$sl_main" && "$(<"$tmp/sub2_sl")" == "$sl_main" && "$(<"$tmp/cs_sl")" == "$sl_main" ]] || exit 1

( printf '%s\n' "$((BASH_SUBSHELL))" > "$tmp/ar_in_sub_bs" )
ar_in_sub=$(<"$tmp/ar_in_sub_bs")
[[ "$ar_in_sub" == "$((bs_main + 1))" ]] || exit 1
ar_main=$((BASH_SUBSHELL))
[[ "$ar_main" == "$bs_main" ]] || exit 1

cs1=$(printf '%s' "$BASH_SUBSHELL")
cs2=$( ( printf '%s' "$BASH_SUBSHELL" ) )
[[ "$cs1" == "$((bs_main + 1))" && "$cs2" == "$((bs_main + 2))" ]] || exit 1

if shopt -q lastpipe; then exit 1; fi
{ printf '%s\n' "$BASH_SUBSHELL" > "$tmp/pb2"; printf 'ok'; } | cat > "$tmp/sink2"
[[ "$(<"$tmp/pb2")" == "$((bs_main + 1))" && "$(<"$tmp/sink2")" == "ok" ]] || exit 1
if shopt -q lastpipe; then exit 1; fi

printf '%s\n' 'printf "%s\n" "$BASH_SUBSHELL" > "$OUT_BS"' 'printf "%s\n" "$SHLVL" > "$OUT_SL"' > "$tmp/child.sh"

export OUT_BS="$tmp/s1_bs" OUT_SL="$tmp/s1_sl"
( "$BASH" --norc "$tmp/child.sh" )
s1_bs=$(<"$tmp/s1_bs"); s1_sl=$(<"$tmp/s1_sl")
[[ "$s1_bs" == "0" ]] || exit 1
[[ "$((s1_sl - sl_main))" == "0" ]] || exit 1

export OUT_BS="$tmp/snl_bs" OUT_SL="$tmp/snl_sl"
( "$BASH" --norc "$tmp/child.sh"; : )
snl_bs=$(<"$tmp/snl_bs"); snl_sl=$(<"$tmp/snl_sl")
[[ "$snl_bs" == "0" && "$((snl_sl - sl_main))" == "1" ]] || exit 1

export OUT_BS="$tmp/s2_bs" OUT_SL="$tmp/s2_sl"
( ( "$BASH" --norc "$tmp/child.sh" ) )
s2_bs=$(<"$tmp/s2_bs"); s2_sl=$(<"$tmp/s2_sl")
[[ "$s2_bs" == "0" && "$((s2_sl - sl_main))" == "0" ]] || exit 1

printf '%s\n' 'printf "%s\n" "$BASH_SUBSHELL" > "$SRC_BS_OUT"' 'printf "%s\n" "$SHLVL" > "$SRC_SL_OUT"' > "$tmp/src_in.sh"
export SRC_BS_OUT="$tmp/src_bs_out" SRC_SL_OUT="$tmp/src_sl_out"
( source "$tmp/src_in.sh" )
[[ "$(<"$tmp/src_bs_out")" == "$((bs_main + 1))" && "$(<"$tmp/src_sl_out")" == "$sl_main" ]] || exit 1

k=7
( k=$((k+1)); printf '%s\n' "$k" > "$tmp/sub_k" )
[[ "$(<"$tmp/sub_k")" == "8" && "$k" == "7" ]] || exit 1

export OUT_BS="$tmp/m1_bs" OUT_SL="$tmp/m1_sl"
"$BASH" --norc "$tmp/child.sh"
m1_bs=$(<"$tmp/m1_bs"); m1_sl=$(<"$tmp/m1_sl")
[[ "$m1_bs" == "0" && "$((m1_sl - sl_main))" == "1" ]] || exit 1
# Contrast main child (sl_main+1) with sole-command subshell child (sl_main) in one explicit check
[[ "$((m1_sl - s1_sl))" == "1" ]] || exit 1

printf '%s=true\n' \
  'shlvl_shell_var_unchanged_in_subshells' \
  'arith_inside_sub_reads_sub_depth' \
  'nested_cmdsubst_parens_extra_layer_trap' \
  'lastpipe_off_verified_before_and_after' \
  'child_from_sub_resets_bash_subshell_zero' \
  'child_sole_in_sub_shlvl_offset_zero' \
  'child_nonlast_in_sub_shlvl_offset_plus1' \
  'child_in_double_sub_shlvl_offset_zero' \
  'source_inside_sub_reads_sub_bs' \
  'subshell_assignment_isolated_main_child_plus1'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
shlvl_shell_var_unchanged_in_subshells=true
arith_inside_sub_reads_sub_depth=true
nested_cmdsubst_parens_extra_layer_trap=true
lastpipe_off_verified_before_and_after=true
child_from_sub_resets_bash_subshell_zero=true
child_sole_in_sub_shlvl_offset_zero=true
child_nonlast_in_sub_shlvl_offset_plus1=true
child_in_double_sub_shlvl_offset_zero=true
source_inside_sub_reads_sub_bs=true
subshell_assignment_isolated_main_child_plus1=true
```

`shlvl_shell_var_unchanged_in_subshells=true` 先把各 fork 分支里的 SHLVL 变量读数一次性汇总核对：主 shell 文件、单层括号子 shell 写入文件的值、双层括号子 shell 写入文件的值，以及通过命令替换重定向写文件的值，四者全部精确等于 sl_main。结合 basic 已经测到的 BASH_SUBSHELL 偏移 +1、+2，这再次坐实了「BASH_SUBSHELL 在 fork 子 shell 内逐层累加、SHLVL 变量读数保持父 shell 数值」的基本盘。`arith_inside_sub_reads_sub_depth=true` 修正了只看主 shell 结果容易产生的一个过度概括：在主 shell 里 x 等于算术展开 $((BASH_SUBSHELL)) 的值（等于 bs_main，偏移 0），而在括号子 shell ( ... ) 内用算术展开读取 BASH_SUBSHELL 再写文件，读到的值却是 bs_main 加 1！原因很简单：算术展开本身从不创建新的子 shell，它在「它所处的那个执行上下文」里求值——在主 shell 求值自然读到主 shell 的 bs_main，在括号子 shell 求值自然读到子 shell 的 bs_main 加 1。所以学这一条时记「算术不 fork、就地读上下文」比死记「算术展开恒为 0」准确得多。

`nested_cmdsubst_parens_extra_layer_trap=true` 和 `lastpipe_off_verified_before_and_after=true` 是测量纪律的实证。前者并排跑了两种写法：cs1 直接让 printf 作为 $( ... ) 内的唯一命令输出 BASH_SUBSHELL，得到 bs_main 加 1（即脚本环境里 1）；cs2 写成外层 $( ... ) 里面再包一层括号子 shell ( printf ... )，结果精确变成 bs_main 加 2（脚本环境里 2）——多出来的那一层正是外层命令替换自己 fork 的命令替换子 shell！很多教程或同事排错脚本之所以得出「单层括号子 shell 深度是 2」的错误结论，十有八九就是写了 $( ( ... ) ) 这种双重包装再去打印内层变量。后者验证管道场景稳定性：在 shopt -u lastpipe 之后先用 shopt -q lastpipe 查询（返回非零状态码表示选项未开启）确认关闭，再跑左侧大括号写值加右侧 cat 消费的管道，确认左段 BASH_SUBSHELL 为 bs_main 加 1 且 sink 收到 ok，管道跑完后再次用 shopt -q lastpipe 确认选项没有被测试过程悄悄改动。这样既证明了管道左段子 shell 性质，也证明了测试本身对环境配置无残留。

接下来四行是全篇最硬核的彩蛋矩阵，每一行都经过双端 Bash 和不同初始 SHLVL 多轮复核。先用单引号外层 printf 生成统一的 child.sh（内部运行时把自身 BASH_SUBSHELL 和 SHLVL 写到预先 export 的路径变量指向的文件），保证四种派生方式跑的是同一个干净子脚本。`child_from_sub_resets_bash_subshell_zero=true` 验证无论子 shell 自身 BASH_SUBSHELL 是 bs_main 加 1，从单层括号子 shell 里派生的新 bash 子进程内部读到的 BASH_SUBSHELL 依然是 0——因为它是全新的 bash 进程实例，有自己的顶层调用栈与执行状态，不会继承父 shell 的子 shell 深度计数器。`child_sole_in_sub_shlvl_offset_zero=true` 验证当 ( ... ) 子 shell 里只有这一条子 bash 命令时，子进程内 SHLVL 减去主基准 sl_main 的差值精确为 0（即等于 sl_main）。而 `child_nonlast_in_sub_shlvl_offset_plus1=true` 立刻给出对照：把子 shell 写成先跑子 bash 再跟一条冒号空命令（也就是子 bash 在子 shell 里处于非末尾位置），子进程内 BASH_SUBSHELL 仍为 0，但 SHLVL 相对 sl_main 的偏移变成了 +1（即 sl_main 加 1）！

为什么同是在括号子 shell 里启动同一个 bash 脚本，唯一/末尾命令得到 sl_main 而非末尾命令得到 sl_main 加 1？这里给出经非 bash 子进程环境字典交叉核实后的精确机制。我们在预探针里用 Python 子进程直接读取自身 os.environ 里的 SHLVL 字符串（Python 不是 bash，自身绝不会修改这个变量）：当它作为括号子 shell 的唯一/末尾命令被直接 exec 时，读到的环境 SHLVL 是 sl_main 减 1；而当它在子 shell 里处于非末尾位置、后面还有其他命令要跑时，它读到的环境 SHLVL 是 sl_main。再结合 Bash 自身的两条基础事实——子 shell 内部 shell 变量 $SHLVL 读数始终不变为 sl_main，以及新 bash 进程启动时会把继承到的环境 SHLVL 加 1——整条因果链就闭合了：唯一/末尾外部命令走的是在子 shell 进程里直接 exec 的路径，继承了子 shell 对外环境下调 1 后的 SHLVL（sl_main 减 1），新 bash 启动自增 1 恰好回到 sl_main；非末尾外部命令由子 shell 额外 fork 子进程执行，子进程拿到的是恢复同步后的 SHLVL（sl_main），新 bash 自增后就是 sl_main 加 1。这正是很多人在网上看到「子 shell 里跑子 bash，SHLVL 有的加 1 有的不加」互相争论的根源。`child_in_double_sub_shlvl_offset_zero=true` 进一步验证双层括号 ( ( 子 bash ) ) 且每层内都处唯一/末尾位置时，同样满足 BASH_SUBSHELL 归 0 而 SHLVL 偏移为 0。

收尾两组对照把 source 与变量隔离补齐。`source_inside_sub_reads_sub_bs=true` 把记录深度的脚本放到括号子 shell 里用 source 执行：被 source 文件写出的 BASH_SUBSHELL 等于 bs_main 加 1（即子 shell 的深度），写出的 SHLVL 等于 sl_main。这完美印证了「source 借用调用处当前上下文」的本质——在主 shell 里 source 就读到主 shell 深度 0，在子 shell 里 source 就借宿在子 shell 里读到子 shell 深度，source 自己从不改变深度计数。`subshell_assignment_isolated_main_child_plus1=true` 同时验证两件事：一是变量隔离，k 在主 shell 初值为 7，在括号子 shell 内自增写成 8 并记录到文件，子 shell 结束后文件里读到 8 而外层变量 k 仍然是 7——把这条与 basic 里「主 shell 直接算术自增让 n 变 11」放在一起看，因果链非常清楚：改变量的不是算术展开，而是算术展开执行时所处的 shell 上下文有没有被 fork 隔离；二是末尾再次从主 shell 直接派生子 bash 得到 m1 的 SHLVL 与前面单层子 shell 派生的 s1 之差精确为 1（主 shell 派生是 sl_main 加 1，唯一命令子 shell 派生是 sl_main），在同一进程内把两条分支放到同一个算术表达式里对比，彻底排除环境基准误差。

## 注意事项与适用边界

- 脚本入口 SHLVL 绝对值取决于外层环境，写测试与业务判断时用相对 sl_main 的差值关系；BASH_SUBSHELL 在 fork 子 shell 内每嵌套一层精确加 1。
- lastpipe 选项开启时管道末段或特定段可能在当前 shell 执行，本篇管道数值对应默认关闭状态；跨机器复现前建议显式 shopt -u lastpipe 固定行为。
- 被 source 的脚本在当前上下文执行，里面的变量赋值、目录切换乃至退出指令都会直接影响调用方 shell，source 不可信脚本前务必审查内容。
- 子 shell 内启动子 bash 时 SHLVL 偏移受末尾直接 exec 与非末尾额外 fork 影响（实测分别为 sl_main 与 sl_main 加 1），不要把某一种写法当成普遍恒等式硬编码。

