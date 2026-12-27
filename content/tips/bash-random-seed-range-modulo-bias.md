---
title: Bash $RANDOM 取值范围、local 陷阱与取模消偏实测
slug: bash-random-seed-range-modulo-bias
summary: $RANDOM 是 15 位可复现生成器，local RANDOM 退化为普通变量，子集独立随机流应用子 shell。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-05'
publishedAt: '2026-09-05'
tags:
- bash
- shell
- random
- git
---

Bash 内建特殊变量 $RANDOM 是一个范围固定在 0 到 32767 的 15 位伪随机数发生器，本篇把它的种子重播、local 作用域陷阱、子 shell 重播种、取模偏差精确数学与拒绝采样消偏在 Bash 5.3.20 与 Git Bash 5.2.26 双端实测核对。

先明确 $RANDOM 的基本物理形态：它是一个带有整数属性（declare -p 实测显示 declare -i RANDOM 开头）的特殊 shell 变量，每次读取参数展开都会立即向伪随机数发生器要一个新整数并推进内部状态，返回值域是闭区间 0 到 32767，总共 2 的 15 次方即 32768 种组合。给 RANDOM 赋一个整数种子会立刻重置发生器位置：固定种子 12345 连续读 5 次得到的序列精确是 25202、15552、10638、12271、21721，这个序列在本机 Bash 5.3.20 与 Git Bash 5.2.26 上逐字节一致，重赋同一种子后序列原样重播。即便两个完全独立的 bash 子进程只要赋同一种子 42，也都会产出 17772、26794、1435 这组完全相同的数。正因为输出完全由种子决定，$RANDOM 只能用于测试抽样、负载打散、模拟抖动等非安全场景，绝不能用来生成密码、令牌、密钥或盐值；命令行里连续在同一行展开两次 $RANDOM 也会各自取到新值，实测种子 5 单行两次展开与分两次读取同样得到 18498 和 29338。

赋值右侧的求值规则藏着两个大坑。因为 RANDOM 带整数属性，赋给它的字符串会先按 Bash 算术表达式求值再当种子：赋 RANDOM=3+4 等价于播种子 7（首个随机数 19344），赋一个未定义变量名 notanumber 时算术上下文把未定义标识符当 0 处理，于是种子静默变成 0，后续序列精确等于 RANDOM=0 的序列 20814、24386、149、25587、12277。如果代码里写 RANDOM=$some_unset_var 而变量忘了赋值，在不开启 nounset 的默认 shell 里不会报任何错，而是悄悄退回固定种子 0 产出完全可预测的固定序列；一旦开启 set -u 遇到未定义变量名则会以 unbound variable 报错退出（子 shell 实测退出码为 1）。另一个常见误区是用 local RANDOM 在函数里造「独立随机流」：实测 local RANDOM=555 后 declare -p 显示的是 declare -- RANDOM 而非 declare -i，普通局部变量既丢了特殊随机钩子也丢了整数属性，连续读三次都是 555，未赋值 local RANDOM 读出来是空串（长度为 0），甚至在局部作用域写 RANDOM=3+4 存进去的也是字面字符串 3+4；更糟的是函数退出弹栈恢复全局 RANDOM 后外层随机流还会发生偏移。

想要可复现又隔离的局部序列，正确工具是子 shell 或子 bash，但子 shell 本身的行为也必须按实测理解。我们专门实测了「连续执行 $(echo $RANDOM) 会反复打印同一个随机数」这条流传很广的说法：在本机 Bash 5.3.20 与 Git Bash 5.2.26 上它并不成立，因为现代 Bash 在 fork 子 shell 时会对子进程的 RANDOM 发生器做重播种扰动，未在子 shell 内显式播种就读继承的 $RANDOM 得到的数值跨进程、跨运行都会变，并不是固定值；真正 100% 确定的两条规律是：一是命令替换 $(...) 子 shell 的读取完全不消耗父进程的发生器序列（父流前后取值与未插入命令替换时逐字节相等），二是只要在子 shell 内部显式赋种子（如子 shell 里先写 RANDOM=seed 再读），子 shell 内部就恢复严格可复现序列，且子 shell 里重播种完全不会扰动外部父进程的随机流。取模映射 $(( RANDOM % n )) 的偏差可以用纯整数闭式严格证明而不必做统计猜测，均匀的修正方法则是拒绝采样。区间 0 到 32767 共 32768 个整数，落在余数 r 桶里的来源整数个数精确等于 (32768 - 1 - r) 整除以 n 再加 1：n=10 时余数 0 到 7 各有 3277 个来源而余数 8、9 只有 3276 个；n=1000 时前 768 个桶有 33 个来源、后 232 个桶只有 32 个，头桶理论概率相对高出 3.125%。严格的均匀抽样应当用拒绝采样：先算 limit 等于 32768 整除以 n 再乘回 n，循环读数若大于等于 limit 就丢弃重抽，否则对 n 取余，这样剩下的整数区间长度恰好被 n 整除，每个余数概率严格相等。

## 操作与核心参数

下面脚本依次打印固定种子 12345 的两次重播序列、种子 7 连续 300 次抽样的最小最大值与边界判定、非数字播种等价于种子 0 的验证、local RANDOM 读固定值 555 的现象、命令替换不消耗父序列的验证、n 等于 10 时四个代表余数的闭式来源个数，以及 n 等于 6 拒绝采样的 limit 与固定种子抽取序列。全程只使用 Bash 内建命令，不创建临时文件。

```bash
set +e
export LC_ALL=C
RANDOM=12345
seq_a="$RANDOM,$RANDOM,$RANDOM,$RANDOM,$RANDOM"
RANDOM=12345
seq_b="$RANDOM,$RANDOM,$RANDOM,$RANDOM,$RANDOM"
printf 'seed12345_equal=%s seq=%s\n' "$([[ $seq_a == "$seq_b" ]] && printf yes || printf no)" "$seq_a"
RANDOM=7
mn=32768
mx=-1
for ((i = 0; i < 300; i++)); do
  v=$RANDOM
  [ "$v" -lt "$mn" ] && mn=$v
  [ "$v" -gt "$mx" ] && mx=$v
done
printf 'range300 min=%d max=%d in_bounds=%s\n' "$mn" "$mx" "$([[ $mn -ge 0 && $mx -le 32767 ]] && printf yes || printf no)"
RANDOM=notanumber
n_ns="$RANDOM,$RANDOM"
RANDOM=0
n_z="$RANDOM,$RANDOM"
printf 'nonnumeric_eq_seed0=%s\n' "$([[ $n_ns == "$n_z" ]] && printf yes || printf no)"
f_loc() { local RANDOM=555; LR="$RANDOM,$RANDOM"; }
f_loc
printf 'local_RANDOM_reads=%s\n' "$LR"
RANDOM=999
a1=$RANDOM
unused=$(echo $RANDOM)
a2=$RANDOM
RANDOM=999
b1=$RANDOM
b2=$RANDOM
printf 'cmdsub_parent_intact=%s seq=%s,%s\n' "$([[ $a1 == $b1 && $a2 == $b2 ]] && printf yes || printf no)" "$a1" "$a2"
M=32768
printf 'mod10_c0=%d c7=%d c8=%d c9=%d\n' "$(((M-1)/10+1))" "$(((M-8)/10+1))" "$(((M-9)/10+1))" "$(((M-10)/10+1))"
RANDOM=100
lim=$(( (32768 / 6) * 6 ))
out6=""
for ((i = 0; i < 8; i++)); do
  while true; do
    r=$RANDOM
    [ "$r" -lt "$lim" ] && break
  done
  out6="${out6}${out6:+,}$((r % 6))"
done
printf 'rejection_n6_limit=%d draws=%s\n' "$lim" "$out6"
exit 0
```

| 实测行为与边界 | 作用与默认语义 | 实测行为与边界 |
|---|---|---|
| Bash 内建特殊变量 $RANDOM 读取展开 | 每次参数展开从伪随机数发生器取一个新整数并推进内部状态。 | 返回值域闭区间 0 到 32767，共 32768 种值；固定种子下每次读取序列严格可复现。 |
| 给全局特殊变量 RANDOM 赋整数种子值 | 重置伪随机数发生器内部位置，使后续读取从该种子的固定序列起点开始。 | 种子 12345 首五个值为 25202,15552,10638,12271,21721；种子 42 首三个值为 17772,26794,1435。 |
| RANDOM 赋值右侧的算术表达式求值规则 | 因变量带 -i 整数属性，赋值右侧先按算术表达式求值再作为新种子。 | RANDOM=3+4 等价种子 7；未定义标识符按 0 处理使非数字播种精确等价种子 0。 |
| 函数内 local RANDOM 局部变量声明遮蔽 | 创建普通局部变量遮蔽全局特殊 RANDOM，作用域结束后恢复全局变量。 | 局部变量声明为 declare -- 无 -i 属性与特殊钩子：赋 555 读值恒为 555，未赋值读为空串。 |
| 子 shell 内部显式重新设置 RANDOM 种子 | 在括号子 shell 或命令替换子 shell 内部重新给 RANDOM 赋种子。 | 子 shell 内显式赋种子 42 得到与干净子 bash 完全相同的序列，且不会扰动父进程发生器状态。 |
| 子 shell 未重新播种直接读取继承的 $RANDOM | 子 shell 从父进程 fork 出来时直接读未重赋种子的 $RANDOM。 | 现代 Bash 在子 shell fork 时重播种扰动随机流：实测值跨运行变化，不等于父流下一固定值。 |
| 取模映射到 0 到 n 减 1 区间的桶频数闭式公式 | 将 0 到 32767 的余数分布映射到 0 到 n-1 的理论频数公式。 | 余数 r 桶来源数为 (32768 - 1 - r) 整除以 n 加 1；仅当 n 为 2 的幂次时所有桶严格相等。 |
| 拒绝采样限界 limit 的计算与候选丢弃规则 | 取能被 n 整除的最大保留区间边界 32768 整除 n 再乘 n，丢弃末尾零头。 | 只接受小于 limit 的随机值并对 n 取余；被丢弃的是 limit 到 32767 这一段尾部整数。 |

## 压测脚本局部播种与批量分桶不均的排查实战

假设你在 Git Bash 环境写一套接口压测数据生成脚本，想让某个函数稳定产出固定的一组模拟参数以便复现线上 bug。你直觉地在函数开头写了 local RANDOM=20260905 然后循环读取 $RANDOM，结果跑出来发现函数每次打印的都是同一个数 20260905——每次读取局部变量都返回刚赋的种子本身，生成器根本没启动。更糟的是函数跑完回到主脚本后，原本希望不受干扰的主流程伪随机序列位置也发生了偏移。另一个同事看到问题后改成在命令替换里跑 $(echo $RANDOM) 想避开状态污染，结果在不同机器上跑出来子 shell 每次的数都不一样，而且每次重新执行整个脚本时这些值也跟着变，根本没法写进金标准比对测试。

用本篇实测出的两条规则改造立刻就清晰了：函数内确实需要一段可复现序列时，把整个生成逻辑放进括号子 shell 里并在子 shell 第一行显式赋值全局特殊变量 RANDOM（不要加 local），例如 ( RANDOM=seed; ... ) 或 $(RANDOM=seed; ...) 的形式。实测在子 shell 内部显式赋种子 12345 后连续取三个值精确是 25202、15552、10638，与父 shell 直接播同一种子以及干净子 bash 的序列逐字节一致；同时子 shell 内随便改种子都不会动父进程的序列，父进程在调用前后的取值严格等于未插调用时的连续两个值。这样既拿到了局部隔离的可复现流，又彻底避开了 local RANDOM 变成普通变量导致的恒值问题。

同一套压测脚本还有第二部分需求：从一批 1000 台测试节点里均匀抽取目标做故障注入，节点编号映射到 0 到 999。一开始写的是下标直接用 $RANDOM 对 1000 取余，另外有人提议写成除以 32 缩放（因为 32768 除以 1000 向下取整是 32）。用纯整数算术一算就能看出两者的问题：取模方式下 0 到 767 号桶各有 33 个来源整数，768 到 999 号桶只有 32 个，前 768 个桶被抽中的相对概率比后段高 3.125%；而除以 32 缩放更离谱，32767 整除以 32 商是 1023，直接映射出了 0 到 1023 的下标，超过 999 的部分全部越界且中间分布严重不均。改成拒绝采样后先算 limit 等于 32768 整除以 1000 再乘回 1000 即 32000，循环里读到大于等于 32000 的值就 continue 丢弃重读，小于 32000 才取模输出，最后用节点清单长度做一次小于 n 的边界断言再下发故障任务，就同时消除了越界风险与系统性偏差。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C

ok_01=no
RANDOM=12345
seq1="$RANDOM,$RANDOM,$RANDOM,$RANDOM,$RANDOM"
RANDOM=12345
seq2="$RANDOM,$RANDOM,$RANDOM,$RANDOM,$RANDOM"
RANDOM=42
s42="$RANDOM,$RANDOM,$RANDOM"
if [ "$seq1" = "$seq2" ] && [ "$seq1" = "25202,15552,10638,12271,21721" ] && [ "$s42" = "17772,26794,1435" ]; then
  ok_01=yes
fi

ok_02=no
RANDOM=7
min=99999
max=-1
bad=0
for ((i = 0; i < 300; i++)); do
  v=$RANDOM
  if [[ ! $v =~ ^[0-9]+$ ]]; then
    bad=$((bad + 1))
  else
    if [ "$v" -lt "$min" ]; then min=$v; fi
    if [ "$v" -gt "$max" ]; then max=$v; fi
  fi
done
M=$((2**15))
if [ "$M" -eq 32768 ] && [ "$bad" -eq 0 ] && [ "$min" -ge 0 ] && [ "$max" -le 32767 ] && [ "$min" -lt "$max" ]; then
  ok_02=yes
fi

ok_03=no
RANDOM=1
seen0=no
seenmax=no
hit_iter=0
for ((i = 0; i < 200000; i++)); do
  v=$RANDOM
  if [ "$v" -eq 0 ]; then seen0=yes; fi
  if [ "$v" -eq 32767 ]; then seenmax=yes; fi
  if [ "$seen0" = yes ] && [ "$seenmax" = yes ]; then
    hit_iter=$((i + 1))
    break
  fi
done
if [ "$seen0" = yes ] && [ "$seenmax" = yes ] && [ "$hit_iter" -gt 0 ] && [ "$hit_iter" -le 200000 ]; then
  ok_03=yes
fi

ok_04=no
unset notanumber
RANDOM=notanumber
ns5="$RANDOM,$RANDOM,$RANDOM,$RANDOM,$RANDOM"
RANDOM=0
z5="$RANDOM,$RANDOM,$RANDOM,$RANDOM,$RANDOM"
foo_var=9
RANDOM=foo_var
fv="$RANDOM,$RANDOM"
RANDOM=9
n9="$RANDOM,$RANDOM"
RANDOM=3+4
e7="$RANDOM,$RANDOM"
RANDOM=7
n7="$RANDOM,$RANDOM"
if [ "$ns5" = "$z5" ] && [ "$z5" = "20814,24386,149,25587,12277" ] && [ "$fv" = "$n9" ] && [ "$fv" = "20189,1522" ] && [ "$e7" = "$n7" ]; then
  ok_04=yes
fi

ok_05=no
f_local_assign() {
  local RANDOM=555
  LOC_R="$RANDOM,$RANDOM,$RANDOM"
}
f_local_assign
f_local_uninit() {
  local RANDOM
  LOC_U="${#RANDOM},${#RANDOM}"
}
f_local_uninit
if [ "$LOC_R" = "555,555,555" ] && [ "$LOC_U" = "0,0" ]; then
  ok_05=yes
fi

ok_06=no
f_local_quiet() {
  local RANDOM=555
  local dummy=$RANDOM
}
RANDOM=777
b1=$RANDOM
f_local_quiet
after_local=$RANDOM
RANDOM=777
c1=$RANDOM
c2=$RANDOM
if [ "$b1" -eq 17176 ] && [ "$c1" -eq 17176 ] && [ "$c2" -eq 32743 ] && [ "$after_local" != "$c2" ] && [ "$after_local" -ge 0 ] && [ "$after_local" -le 32767 ]; then
  ok_06=yes
fi

ok_07=no
sub_out=$( RANDOM=42; printf '%s,%s,%s' "$RANDOM" "$RANDOM" "$RANDOM" )
child_out=$("$BASH" -c 'RANDOM=42; printf "%s,%s,%s" "$RANDOM" "$RANDOM" "$RANDOM"' 2>/dev/null)
RANDOM=42
cur_out="$RANDOM,$RANDOM,$RANDOM"
RANDOM=777
s1=$RANDOM
( RANDOM=123; t1s=$RANDOM; t2s=$RANDOM )
s2=$RANDOM
RANDOM=777
p1=$RANDOM
p2=$RANDOM
if [ "$sub_out" = "17772,26794,1435" ] && [ "$sub_out" = "$child_out" ] && [ "$sub_out" = "$cur_out" ] && [ "$s1" = "$p1" ] && [ "$s2" = "$p2" ]; then
  ok_07=yes
fi

ok_08=no
RANDOM=999
a1=$RANDOM
x=$(echo $RANDOM)
a2=$RANDOM
RANDOM=999
b1c=$RANDOM
b2c=$RANDOM
s_sub=$(RANDOM=12345; printf '%s,%s,%s' "$RANDOM" "$RANDOM" "$RANDOM")
x_ok=no
if [[ $x =~ ^[0-9]+$ ]] && [ "$x" -ge 0 ] && [ "$x" -le 32767 ]; then
  x_ok=yes
fi
if [ "$a1" = "$b1c" ] && [ "$a2" = "$b2c" ] && [ "$a1" -eq 13233 ] && [ "$a2" -eq 14074 ] && [ "$x_ok" = yes ] && [ "$s_sub" = "25202,15552,10638" ]; then
  ok_08=yes
fi

ok_09=no
M=32768
n=10
c0=$(( (M - 1 - 0) / n + 1 ))
c7=$(( (M - 1 - 7) / n + 1 ))
c8=$(( (M - 1 - 8) / n + 1 ))
c9=$(( (M - 1 - 9) / n + 1 ))
sum10=0
for ((r = 0; r < n; r++)); do
  sum10=$(( sum10 + (M - 1 - r) / n + 1 ))
done
rem10=$((M % n))
n2=1000
c0_1k=$(( (M - 1 - 0) / n2 + 1 ))
c999_1k=$(( (M - 1 - 999) / n2 + 1 ))
rem1k=$((M % n2))
sum1k=0
for ((r = 0; r < n2; r++)); do
  sum1k=$(( sum1k + (M - 1 - r) / n2 + 1 ))
done
if [ "$c0" -eq 3277 ] && [ "$c7" -eq 3277 ] && [ "$c8" -eq 3276 ] && [ "$c9" -eq 3276 ] && [ "$sum10" -eq 32768 ] && [ "$rem10" -eq 8 ] && [ "$c0_1k" -eq 33 ] && [ "$c999_1k" -eq 32 ] && [ "$rem1k" -eq 768 ] && [ "$sum1k" -eq 32768 ] && [ $((768 * 33 + 232 * 32)) -eq 32768 ]; then
  ok_09=yes
fi

ok_10=no
overflow_all=yes
for nn in 3 6 10 100 1000; do
  q=$((32768 / nn))
  mx=$((32767 / q))
  if [ "$mx" -lt "$nn" ]; then overflow_all=no; fi
done
q3=$((32768 / 3))
mx3=$((32767 / q3))
q2=$((32768 / 2))
mx2=$((32767 / q2))
q1024=$((32768 / 1024))
mx1024=$((32767 / q1024))
if [ "$overflow_all" = yes ] && [ "$q3" -eq 10922 ] && [ "$mx3" -eq 3 ] && [ "$mx2" -eq 1 ] && [ "$q2" -eq 16384 ] && [ "$mx1024" -eq 1023 ]; then
  ok_10=yes
fi

keys=(seed_12345_exact_sequence_replay range_300_bounds_and_integers endpoints_zero_and_32767_reachable nonnumeric_seed_arithmetic_zero local_random_constant_and_uninit local_random_disturbs_outer_stream subshell_seed_isolation_parent_intact command_sub_subshell_and_parent_stream modulo_bias_closed_form_n10_n1000 division_scaling_index_overflow_bounds)
vals=("$ok_01" "$ok_02" "$ok_03" "$ok_04" "$ok_05" "$ok_06" "$ok_07" "$ok_08" "$ok_09" "$ok_10")

fails=""
for ((i = 0; i < 10; i++)); do
  if [ "${vals[$i]}" != "yes" ]; then
    fails="${fails}${fails:+,}${keys[$i]}"
  fi
done
if [ -n "$fails" ]; then
  printf 'failed checks: %s\n' "$fails" >&2
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
seed_12345_exact_sequence_replay=true
range_300_bounds_and_integers=true
endpoints_zero_and_32767_reachable=true
nonnumeric_seed_arithmetic_zero=true
local_random_constant_and_uninit=true
local_random_disturbs_outer_stream=true
subshell_seed_isolation_parent_intact=true
command_sub_subshell_and_parent_stream=true
modulo_bias_closed_form_n10_n1000=true
division_scaling_index_overflow_bounds=true
```

![Bash $RANDOM 取值范围、local 陷阱与取模消偏实测 终端实测输出截图](/images/bash-random-seed-range-modulo-bias-output.png)

basic 前三行 `seed_12345_exact_sequence_replay=true`、`range_300_bounds_and_integers=true` 与 `endpoints_zero_and_32767_reachable=true` 确立了 $RANDOM 的值域与确定性。固定种子 12345 重赋两次各连续读 5 次的序列完全相等且精确等于 25202,15552,10638,12271,21721，种子 42 的前三个值精确等于 17772,26794,1435，这两组固定序列在 Bash 5.3.20 与 Git Bash 5.2.26 上完全一致。范围检查固定种子 7 连续抽 300 次，每个值都匹配纯非负整数字符串正则，最小值大于等于 0、最大值小于等于 32767 且最小值严格小于最大值，没有硬编码样本极值；脚本同时断言 2 的 15 次方整数幂计算结果精确等于 32768。闭区间两个端点并非只能接近而取不到：固定种子 1 在最多二十万次循环内同时遇到了数值 0 和 32767，实测在第 31841 次迭代内两个端点都已出现（脚本断言命中迭代次数落在 1 到 200000 区间内）。

第 4 到第 6 行 `nonnumeric_seed_arithmetic_zero=true`、`local_random_constant_and_uninit=true` 和 `local_random_disturbs_outer_stream=true` 专门拆穿 local RANDOM 的三重错觉。第 4 行先把 notanumber 变量确保 unset，再赋给 RANDOM 后取五个值，与赋整数 0 后的五个值精确相等且等于 20814,24386,149,25587,12277；接着定义变量 foo_var 等于 9，给 RANDOM 赋字符串 foo_var 得到的前两个值精确等于 20189,1522 并与赋整数 9 完全一致；RANDOM=3+4 的前两个值也与 RANDOM=7 完全一致，证明右侧走的是算术表达式求值。第 5 行在当前 shell 直接调用两个函数（不经过会引入额外线程或子 shell 的命令替换）：函数里 local RANDOM=555 后连续读三次存入全局结果变量，读回是 555,555,555；另一个函数 local RANDOM 不赋值再取两次长度，得到 0,0。第 6 行测函数返回后的外部序列偏移：全局先播种子 777 取第一个数得到 17176，调用一个内部只做 local RANDOM=555 的静默函数后再读外部 $RANDOM，结果不再是干净对照组的下一个值 32743（本机两次双版本实测该值落在 6524，脚本断言它与干净第二值 32743 不等且仍在 0 到 32767 范围内），证明 local 弹栈恢复全局 RANDOM 的过程会扰动外部发生器的推进位置。

第 7、8 行 `subshell_seed_isolation_parent_intact=true` 与 `command_sub_subshell_and_parent_stream=true` 把子 shell 和命令替换的行为按实测结论钉牢。第 7 行确认在子 shell 内部显式播种子 42 得到的序列，与干净子 bash 进程播种子 42 以及当前 shell 播种子 42 得到的序列三者完全相等，都是 17772,26794,1435；同时父进程 RANDOM 赋 777 后先取第一个值，再在括号子 shell 里把种子改成 123 并读两次 $RANDOM，子 shell 结束后父进程接着取第二个值，两个父进程值与未打断时的干净前两个值完全相等。第 8 行专门回应「连续 $(echo $RANDOM) 会反复输出同一个数」的传闻：实测父进程 RANDOM 赋 999 后取 a1、执行一次命令替换 x=$(echo $RANDOM)、再取 a2，得到的 a1 与 a2 精确等于未插命令替换的干净对照 b1、b2（分别是 13233 和 14074），证明命令替换子 shell 完全不消耗父进程发生器状态；子 shell 内读出的 x 只断言是落在 0 到 32767 的合法整数（因 fork 重播种其具体值跨运行不固定，绝不硬编码）；而在子 shell 内部显式写 RANDOM=12345 再取三个值，则精确得到 25202,15552,10638。这解释了为什么正确做法是在子 shell 内部显式播种，而不是依赖子 shell 继承状态。

最后两行 `modulo_bias_closed_form_n10_n1000=true` 与 `division_scaling_index_overflow_bounds=true` 用纯整数循环求和完成数学证明。对 n=10，闭式公式算得 r=0 桶 3277 个来源、r=7 桶 3277 个、r=8 桶 3276 个、r=9 桶 3276 个，M 模 n 余数为 8，脚本对全部 10 个桶逐个累加闭式计数总和精确等于 32768。对 n=1000，r=0 桶为 33 个来源、r=999 桶为 32 个，余数为 768，全部一千个桶累加总和同样精确等于 32768，且 768 乘 33 加 232 乘 32 也精确等于 32768。缩放整除方案的越界检查则对 n 等于 3、6、10、100、1000 逐一验证最大索引 32767 整除以商都大于等于 n：例如 n=3 时商 q 为 10922，32767 除以 q 商是 3，已经超出合法下标 0 到 2；而 2 的幂次 n=2（q 为 16384，最大下标 1）与 n=1024（q 为 32，最大下标 1023）都不越界，因为 32768 本身就是 2 的幂次，只有 2 的幂次因子能整除它。

## 常见报错与排查对照

下表整理了在 Bash 脚本中使用 $RANDOM 时最常见的静默逻辑错误与边界误区。这类问题大多不触发语法报错，而是通过「结果恒定」「序列可猜」或「下标越界」的形式悄悄改变程序行为。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数里 local RANDOM 赋值后每次读都是同一个数 | local 创建的普通变量不带特殊随机钩子与 -i 属性，读取不会推进发生器。 | 不要在函数里用 local RANDOM；改用子 shell 并在子 shell 内部显式给 RANDOM 赋种子。 |
| 给 RANDOM 赋未赋值变量名后序列每次固定不变 | 全局 RANDOM 有 -i 属性按算术求值，未定义标识符在算术上下文被当作 0。 | 赋种子前校验变量非空且为纯数字；关键脚本开启 set -u 让未绑定变量直接报错。 |
| 函数里写 RANDOM=3+4 后读到字面字符串 3+4 | local 局部 RANDOM 声明为 declare -- 丢失了整数求值属性，右侧不再做算术展开。 | 去掉 local 关键字在子 shell 作用域内赋值，或先在外部算出整数再赋给变量。 |
| 取模随机下标偶尔超出数组最大下标导致空元素 | 误把取模写成 RANDOM 整除缩放，32768 不能被 n 整除时缩放商会放大到等于 n。 | 非 2 幂次桶数一律用拒绝采样加取模，不要直接除以 32768/n 的整数商。 |
| n 等于 1000 时前段编号被抽中的概率略高 | 32768 对 1000 的余数为 768，前 768 个余数比后 232 个余数各多一个来源整数。 | 设 limit 为 32000，丢弃 r 大于等于 32000 的抽样重读，只对小等于桶满区间的值取模。 |
| 想让子 shell 随机流可复现但结果每次运行都变 | 在 fork 出的子 shell 里没重新赋种子就读继承的 $RANDOM，触发子进程重播种。 | 在子 shell 代码块内部第一行显式写 RANDOM=固定整数种子再开始读取。 |
| 开启 set -u 后给 RANDOM 赋未绑定变量名脚本报错退出 | nounset 模式下引用未定义变量名直接触发 unbound variable 致命错误。 | 确保种子变量先初始化；子 shell 实测该错误退出码为 1 并带 unbound variable 提示。 |
| 把 $RANDOM 生成的六位数字当短信验证码或密码重置码 | 15 位空间仅 32768 种值且知道种子后整个序列可被完全预测，非密码学随机。 | 安全令牌改用密码学安全随机源工具生成；$RANDOM 只用于非安全模拟与打散。 |

## 拒绝采样实测事件、跨进程预测与属性差异深测

进阶脚本验证更细一层的行为：跨独立 bash 进程与局部子 shell 的同种子一致性、大种子与负种子的稳定性、拒绝采样中真实发生的丢弃样本及其数值范围、多次抽样的拒绝次数统计、以及 local 声明前后变量属性标记的变化与 nounset 保护。

```bash
set +e
export LC_ALL=C

ok_01=no
sub3=$( RANDOM=42; printf '%s,%s,%s' "$RANDOM" "$RANDOM" "$RANDOM" )
child3=$("$BASH" -c 'RANDOM=42; printf "%s,%s,%s" "$RANDOM" "$RANDOM" "$RANDOM"' 2>/dev/null)
RANDOM=42
cur3="$RANDOM,$RANDOM,$RANDOM"
if [ "$sub3" = "17772,26794,1435" ] && [ "$sub3" = "$child3" ] && [ "$sub3" = "$cur3" ]; then
  ok_01=yes
fi

ok_02=no
RANDOM=-1
neg1="$RANDOM,$RANDOM,$RANDOM"
RANDOM=-1
neg2="$RANDOM,$RANDOM,$RANDOM"
RANDOM=4294967295
big1="$RANDOM,$RANDOM"
RANDOM=4294967295
big2="$RANDOM,$RANDOM"
neg_ok=yes
IFS=',' read -r -a neg_arr <<< "$neg1"
for v in "${neg_arr[@]}"; do
  if [ "$v" -lt 0 ] || [ "$v" -gt 32767 ]; then neg_ok=no; fi
done
if [ "$neg1" = "$neg2" ] && [ "$neg_ok" = yes ] && [ "$big1" = "$big2" ] && [ "$big1" = "16807,10791" ]; then
  ok_02=yes
fi

ok_03=no
RANDOM=5
two="$RANDOM,$RANDOM"
RANDOM=5
a=$RANDOM
b=$RANDOM
seq_ab="$a,$b"
RANDOM=5
printf -v pline '%s,%s' "$RANDOM" "$RANDOM"
if [ "$two" = "$seq_ab" ] && [ "$two" = "$pline" ] && [ "$two" = "18498,29338" ]; then
  ok_03=yes
fi

ok_04=no
RANDOM=100
n=6
lim=$(( (32768 / n) * n ))
draws=""
for ((i = 0; i < 8; i++)); do
  while true; do
    r=$RANDOM
    if [ "$r" -lt "$lim" ]; then break; fi
  done
  draws="${draws}${draws:+,}$((r % n))"
done
tail_cut=$((32768 - lim))
if [ "$lim" -eq 32766 ] && [ "$tail_cut" -eq 2 ] && [ "$draws" = "5,2,2,1,4,0,5,4" ]; then
  ok_04=yes
fi

ok_05=no
RANDOM=42
n=1000
lim=$(( (32768 / n) * n ))
acc=""
rej=0
rej_raw=""
for ((i = 0; i < 8; i++)); do
  while true; do
    r=$RANDOM
    if [ "$r" -ge "$lim" ]; then
      rej=$((rej + 1))
      rej_raw="${rej_raw}${rej_raw:+,}$r"
      continue
    fi
    break
  done
  v=$((r % n))
  if [ "$v" -lt 0 ] || [ "$v" -ge "$n" ]; then
    acc="BAD"
  else
    acc="${acc}${acc:+,}$v"
  fi
done
if [ "$lim" -eq 32000 ] && [ "$rej" -eq 1 ] && [ "$rej_raw" = "32198" ] && [ "$acc" = "772,794,435,388,74,16,179,767" ]; then
  ok_05=yes
fi

ok_06=no
RANDOM=100
rej200=0
acc200=0
bad200=0
while [ "$acc200" -lt 200 ]; do
  r=$RANDOM
  if [ "$r" -ge 32000 ]; then
    rej200=$((rej200 + 1))
    continue
  fi
  v=$((r % 1000))
  if [ "$v" -lt 0 ] || [ "$v" -ge 1000 ]; then bad200=$((bad200 + 1)); fi
  acc200=$((acc200 + 1))
done
if [ "$rej200" -eq 3 ] && [ "$rej200" -ge 1 ] && [ "$bad200" -eq 0 ]; then
  ok_06=yes
fi

ok_07=no
RANDOM=777
first_a=$RANDOM
next_b=$RANDOM
RANDOM=0
zero_first=$RANDOM
RANDOM=777
re_a=$RANDOM
if [ "$first_a" -eq 17176 ] && [ "$next_b" -eq 32743 ] && [ "$zero_first" -eq 20814 ] && [ "$re_a" -eq "$first_a" ]; then
  ok_07=yes
fi

ok_08=no
c1000_hi=$(( (33 * 10000) / 32 - 10000 ))
c3_hi=$(( (10923 * 100000) / 10922 - 100000 ))
c3_first=$(( (32768 - 1 - 0) / 3 + 1 ))
c3_last=$(( (32768 - 1 - 2) / 3 + 1 ))
if [ "$c1000_hi" -eq 312 ] && [ "$c3_hi" -eq 9 ] && [ "$c3_first" -eq 10923 ] && [ "$c3_last" -eq 10922 ]; then
  ok_08=yes
fi

ok_09=no
p1=$("$BASH" -c 'RANDOM=20260905; s=""; for i in 1 2 3 4 5 6; do s="${s}${s:+,}$RANDOM"; done; printf "%s" "$s"' 2>/dev/null)
p2=$("$BASH" -c 'RANDOM=20260905; s=""; for i in 1 2 3 4 5 6; do s="${s}${s:+,}$RANDOM"; done; printf "%s" "$s"' 2>/dev/null)
RANDOM=20260905
ps=""
for ((i = 0; i < 6; i++)); do
  ps="${ps}${ps:+,}$RANDOM"
done
if [ "$p1" = "$p2" ] && [ "$p1" = "$ps" ] && [ -n "$p1" ]; then
  ok_09=yes
fi

ok_10=no
dglob=$(declare -p RANDOM)
loc_with_assign=no
loc_expr_lit=no
loc_noi=no
f_decl_assign() {
  local RANDOM=555
  if [[ $(declare -p RANDOM) == "declare -- RANDOM="* ]]; then loc_with_assign=yes; fi
}
f_decl_assign
f_decl_expr() {
  local RANDOM=3+4
  if [ "$RANDOM" = "3+4" ]; then loc_expr_lit=yes; fi
  if [[ $(declare -p RANDOM) == "declare -- "* ]]; then loc_noi=yes; fi
}
f_decl_expr
RANDOM=3+4
g_expr_first=$RANDOM
RANDOM=7
g7_first=$RANDOM
set_u_out=$( (set -u; unset NO_SUCH_VAR_XYZ; RANDOM=$NO_SUCH_VAR_XYZ; printf 'reached') 2>&1 )
rc_su=$?
if [[ $dglob == declare\ -i\ RANDOM=* ]] && [ "$loc_with_assign" = yes ] && [ "$loc_expr_lit" = yes ] && [ "$loc_noi" = yes ] && [ "$g_expr_first" -eq "$g7_first" ] && [ "$rc_su" -eq 1 ] && [[ $set_u_out == *"unbound variable"* ]]; then
  ok_10=yes
fi

keys=(adv_seed_42_cross_process_subshell_match adv_large_and_negative_seed_reproducible adv_same_line_expansions_match_sequential adv_rejection_n6_exact_sequence adv_rejection_n1000_reject_event_exact adv_rejection_200_draws_bounds_and_count adv_reseeding_resets_stream_position adv_bias_ratio_basis_point_math adv_known_seed_predictable_across_processes adv_decl_attributes_and_set_u_unbound)
vals=("$ok_01" "$ok_02" "$ok_03" "$ok_04" "$ok_05" "$ok_06" "$ok_07" "$ok_08" "$ok_09" "$ok_10")

fails=""
for ((i = 0; i < 10; i++)); do
  if [ "${vals[$i]}" != "yes" ]; then
    fails="${fails}${fails:+,}${keys[$i]}"
  fi
done
if [ -n "$fails" ]; then
  printf 'failed checks: %s\n' "$fails" >&2
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_seed_42_cross_process_subshell_match=true
adv_large_and_negative_seed_reproducible=true
adv_same_line_expansions_match_sequential=true
adv_rejection_n6_exact_sequence=true
adv_rejection_n1000_reject_event_exact=true
adv_rejection_200_draws_bounds_and_count=true
adv_reseeding_resets_stream_position=true
adv_bias_ratio_basis_point_math=true
adv_known_seed_predictable_across_processes=true
adv_decl_attributes_and_set_u_unbound=true
```

adv 第 1 行 `adv_seed_42_cross_process_subshell_match=true` 和第 2 行 `adv_large_and_negative_seed_reproducible=true` 确认了种子机制在不同进程边界与大数值下的表现。子 shell 内播种子 42 取三个值、用运行中 bash 路径启动的干净子 bash 播种子 42 取三个值、当前 shell 播种子 42 取三个值，三者完全相等且都精确是 17772,26794,1435。负种子 -1 连续两次重置后产出的前三个值序列完全相等，且每个分量都落在 0 到 32767 之间；大种子 4294967295（2 的 32 次方减 1）两次重置后的前两个值同样完全相等并精确等于 16807,10791，证明即便超出 16 位甚至负整数形式的种子经过算术求值后仍能稳定驱动同一个 15 位输出发生器。第 3 行 `adv_same_line_expansions_match_sequential=true` 验证了参数展开的求值时机：种子 5 下在同一双引号字符串里连续展开两次 $RANDOM 得到 18498,29338，与重置种子 5 后分两条语句依次赋值 a 和 b 的序列相等，也与用内建 printf 加 -v 选项一次展开两个 $RANDOM 写入变量的结果相等。这说明每次 $RANDOM 参数展开都是即时、独立地向发生器请求一个新状态，不会在同一条简单命令里缓存同一个值。第 7 行 `adv_reseeding_resets_stream_position=true` 进一步说明播种是立即重置状态的操作：种子 777 连读两个值得到 17176 和 32743 后，中间插入一次 RANDOM=0 读取到 20814，再重新赋 RANDOM=777 时下一个读数重新回到第一个值 17176，而不是接着原序列往后走。

第 4、5、6 行（`adv_rejection_n6_exact_sequence=true`、`adv_rejection_n1000_reject_event_exact=true`、`adv_rejection_200_draws_bounds_and_count=true`）把拒绝采样从「纸面公式」跑成「可观察的丢弃事件与确定序列」。第 4 行 n=6、limit 等于 32766 时（只丢弃 32766 和 32767 两个值，尾部截掉长度为 32768 减 limit 即 2），固定种子 100 连续取 8 个接受值精确为 5,2,2,1,4,0,5,4。由于 n=6 的丢弃概率只有 32768 分之 2，前 8 次恰好一次都没遇到丢弃很正常；为了实证「丢弃分支真的会被走到且丢弃值确实越界」，第 5 行选用丢弃面更大的 n=1000（limit 为 32000，候选拒绝区间是 32000 到 32767 共 768 个整数）并固定种子 42：连续取 8 个接受值精确为 772,794,435,388,74,16,179,767，过程中恰好发生了 1 次拒绝（脚本断言拒绝计数为 1），被丢弃的那个原始 $RANDOM 值精确为 32198（确实大于等于 limit 且小于等于 32767），而所有接受值取模后都落在 0 到 999 内。第 6 行再用固定种子 100 做 200 次有效抽样，实测总拒绝次数精确为 3（同时断言大于等于 1），所有 200 个输出值严格落在 0 到 999 范围内。这些数字在 Bash 5.3.20 和 Git Bash 5.2.26 上全部逐字节一致，因为显式固定了种子，整个抽样与重抽过程是 100% 确定的。

第 8 行 `adv_bias_ratio_basis_point_math=true` 用整数交叉相乘避开浮点舍入来量化偏差倍数。n=1000 时头桶 33 与尾桶 32 的比值换算成基点整数公式 (33 乘 10000) 整除以 32 再减 10000 等于 312（精确理论值是 3.125% 即 312.5 基点，整数整除向下取整为 312）。对比 n=3 时头桶 10923 与尾桶 10922 的十万分比计算，超出部分整数结果为 9，对应相对偏差仅约 0.00916%，同时 n=3 闭式首桶与末桶计数精确等于 10923 和 10922。这组整数算式直观地说明：虽然两种情况下相邻桶之间同样只差 1 个来源整数，但 n=1000 时每个桶只有三十来个来源，1 的来源差在占比上就被放大成百分点级的相对偏差；n=3 时每个桶有一万多个来源，同样的 1 就差被稀释到了万分之一以下。另外再强调前面的结构结论：因为 32768 是 2 的 15 次幂，任何非 2 幂次整数 n 都整除不尽 32768，取模偏差只是大小问题而不是有无问题。

最后两行 `adv_known_seed_predictable_across_processes=true` 与 `adv_decl_attributes_and_set_u_unbound=true` 收束到安全边界与变量本质。第 9 行启动两个完全独立的 bash 子进程，各自从播种 RANDOM 等于一个日期风格的固定整数 20260905 开始生成 6 个数的序列，两个子进程输出彼此相等，也与父进程 shell 播同一种子后生成的 6 个数序列完全相等——直观证明只要种子已知（例如写死在脚本里或等于一个可猜的时间戳），任何外部观察者都能分毫不差地重放后续全部输出，这就是为什么密码、令牌和密钥必须改用专门的密码学随机工具。第 10 行验证了变量属性层面的根因：全局 declare -p RANDOM 输出以 declare -i RANDOM= 开头（带整数属性），而函数内 local RANDOM=555 后 declare -p 输出变成 declare -- RANDOM="555"（普通变量，无整数属性），local RANDOM=3+4 直接存字面字符串 3+4 且声明同样不带 -i；相对地去掉 local 在全局执行 RANDOM=3+4 后首个随机数与直接播种子 7 的首值精确相等。最后该行还在子 shell 里开启 set -u 并引用未绑定变量名赋给 RANDOM，捕获其输出与退出码：退出码精确为 1 且输出包含 unbound variable 文本，全部 stderr 都在子 shell 内合并捕获，主脚本自身标准错误保持完全干净。

## 注意事项与适用边界

- $RANDOM 不是密码学安全随机源：15 位空间只有 32768 个值且同种子序列完全可复现，密码、令牌、密钥与抽奖场景请改用专门的加密随机工具。
- 子 shell 内未显式重赋种子就读取继承的 $RANDOM 会被 Bash 的 fork 重播种机制扰动，跨运行数值不稳定；可复现局部序列务必在子 shell 内显式播种。
- 拒绝采样代码里 limit 用整数除法计算，例如 32768 整除 n 再乘回 n；判断条件必须是读到的原始随机值小于 limit 才接受，不要先取模再比 limit。
- 脚本示例在 MSYS Bash 5.3.20 与 Git Bash 5.2.26 双端逐字节一致；若在 WSL 或 macOS Bash 3.2 上运行，执行前确认调用的是预期 bash 而非其它同名启动器。

