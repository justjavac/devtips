---
title: Bash 稀疏数组负下标：按最大下标偏移与空洞判存
slug: bash-sparse-array-negative-index-indices
summary: 稀疏数组负下标按最大下标加一偏移换算，可能落洞，遍历应走索引键列表。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-15'
publishedAt: '2026-08-15'
tags:
- bash
- array
- shell
- sparse
---

Bash 索引数组允许用带方括号下标的赋值形式在任意非负整数位置放元素，形成下标不连续的稀疏数组；它的负下标并不是「倒数第几个已存在的元素」，而是先按当前最大下标加一再加偏移量换算出目标整数下标，这个换算规则直接决定了读洞、写入、追加和判存的全部行为。

很多写惯了 Python 列表或 JavaScript 稠密数组的人在 Bash 里遇到负下标时，会下意识套用「倒数第 1 个、倒数第 2 个元素」的直觉，再用数组长度去循环遍历下标，结果在稀疏数组上频频算错位置。举个最典型的反差例子：当数组只在下标 0、3、5、10 上有元素时，负一下标确实指到下标 10 的元素，但负二下标换算出来是 9，而下标 9 根本没有元素，所以读负二下标得到的是空串且判存为假——真正倒数第二个有值的元素明明在下标 5！只要数组一直是稠密连续的，负一下标和负二下标恰好对应最后两个元素，这个差异就被掩盖了；只有稀疏非连续下标才能把 Bash 负下标的真实坐标系照出来。同理，数组的追加和单下标删除也都不按「元素个数」和「紧凑列表」思维工作，它们操作的是稀疏整数下标空间。

本篇在 Bash 5.3.20 与 Git Bash 5.2.26 两个版本上双端实测核对，所有用例保持默认 IFS 不变并把 LC_ALL 导出为 C（普通文字记法即 LC_ALL=C，不在正文反引号里当输出 token 引用），保证索引列表按空格分隔展开的结果逐字节一致。文章主角是普通索引数组，像按行读入用的 mapfile 起始偏移、nameref 引用名展开、declare 全标志清单、管道状态与 pipefail 都各有专文或属于相邻主题，这里只用一句话划界不展开；关联数组也只在最后做最小对照，用来证明负下标算术不适用关联数组的字符串键。全文聚焦五个核心问题：索引枚举与元素计数为什么不等于最大下标加一、负下标按最大下标加一偏移的精确公式、追加与删除对空洞的影响、判存运算符 -v 如何区分空串槽位与真空洞，以及负下标换算后非负合法与真正为负越界时各自的退出码和 stderr 表现。

读完之后你会得到一张可以直接查表的心智模型：索引列表展开永远按数值下标升序给出当前真实存在的槽位；下标位置遇到负数时先算「当前最大下标加一偏移」；换算结果大于等于零就是合法槽位（是洞读空、写洞填值），换算结果小于零才发生下标越界诊断；而遍历稀疏数组唯一稳妥的方式是遍历键列表展开，绝不是从零循环到元素个数减一。掌握这几条之后，写批处理映射表、稀疏缓存或按槽位归档任务时就不会再被空洞和负偏移绕晕。

## 操作与核心参数

下面这段核心 Bash 脚本先设置 LC_ALL 为 C，并用 mktemp -d 创建专属临时目录供捕获预期错误的标准错误输出，退出时通过 trap 自动删除临时目录，保证脚本自身 stderr 干净。脚本先创建只在 0、5、10 三个位置有值的稀疏数组并观察索引列表与计数，随后往空洞下标 3 插入元素展示数值升序枚举，接着读取负一下标和负二下标并用 -v 检查负二下标是否已绑定，直观展示负二下标落在空洞上这一核心事实。

后半段依次执行负一下标覆盖写、追加两个元素、删除下标 0，打印每一步的索引列表和星号展开的值序列；再用显式赋空串的槽位和未赋值的空洞对比 -v 判存差异；最后把最大下标只有 2 的数组放到子 shell 里做换算结果为负数的写入并捕获退出码与 stderr 文件是否非空。脚本没有使用 set -e 或 set -u，因此读取空洞得到空值以及预期的非零返回码都不会打断演示流程，输出全部为固定英文标签加确定性值，可直接在 Git Bash 或现代 Bash 下重复运行。读输出时建议重点对照三处顺序：初始的索引列表与计数之比说明稀疏跨度、追加后的新索引落点说明尾部游标规则、最后越界子 shell 的返回码与 stderr 非空标志一起出现才构成完整的失败证据，单看其中一个数字都容易得出片面结论。

```bash
export LC_ALL=C
td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT

a=([0]='z0' [5]='z5' [10]='z10')
echo "initial indices: ${!a[@]} | count: ${#a[@]}"
a[3]='z3'
echo "after a[3] indices: ${!a[@]} | count: ${#a[@]}"
echo "a[-1]=${a[-1]}"
if [[ -v 'a[-2]' ]]; then
  echo "a[-2] bound: yes"
else
  echo "a[-2] bound: no (hole)"
fi

a[-1]='UPDATED_TOP'
echo "after a[-1] update -> a[10]=${a[10]} indices: ${!a[@]}"
a+=('tail1' 'tail2')
echo "after append indices: ${!a[@]}"
unset 'a[0]'
echo "after unset a[0] indices: ${!a[@]} values: ${a[*]}"

h=([4]='')
if [[ -v 'h[4]' ]]; then v4=yes; else v4=no; fi
if [[ -v 'h[5]' ]]; then v5=yes; else v5=no; fi
echo "-v h[4] empty-string slot: $v4, -v h[5] hole: $v5"

s=([2]='elem2')
( s[-5]='attempt' ) 2>"$td/err"
rc=$?
if [[ -s "$td/err" ]]; then eflag=yes; else eflag=no; fi
echo "underflow subshell rc=$rc stderr_nonempty=$eflag s[2]=${s[2]}"
```

| 实测结果与边界条件 | 下标与坐标换算规则 | 实测结果与边界条件 |
|---|---|---|
| `"${!a[@]}"` 索引展开 | 双引号内按数值下标升序逐个展开已存在的键名 | 稀疏数组返回当前真实槽位列表，而非从 0 起的连续序号 |
| `${#a[@]}` 元素计数 | 统计已绑定槽位的总个数而非最大下标的跨度长度 | 下标为 `0 5 10` 时计数为 3，最大下标却是 10 |
| 负下标读取或赋值 | 先取当前最大下标加一再叠加负偏移量换算目标 | 换算结果非负即合法槽位，落在洞上读空、写入即填洞 |
| 换算结果为负下标 | 换算后的目标整数下标小于 0 属真正越界情况 | 子 shell 写入返回码为 1 且 stderr 有诊断，原数组不变 |
| `a+=(...)` 追加形式 | 新元素从当前最大下标加一的位置往后依次落位 | 不填补前方空洞；删掉最大元素后按剩余最大下标重算 |
| `unset` 指定单下标 | 只移除指定下标槽位，其余元素原下标保持不动 | 不做紧凑重排；支持负下标参数并加单引号防通配 |
| `[[ -v ... ]]` 判存 | 先解析下标算术再检查目标槽位是否已被设置 | 空串槽位返回真、空洞返回假；负下标表达式同样适用 |
| 关联数组下标对照 | 关联数组下标是字符串键名，不做负下标算术偏移 | `m[-1]` 取键名字符串负一对应的值，不走最大下标规则 |

## 批量任务按编号归档与稀疏槽位遍历

设想你写一个 Bash 批处理调度脚本：上游给每个子任务分配一个业务编号，编号可能不连续，比如只下发了编号 0、5、10 三个任务，中间有些编号被取消了。你想把每个任务产出的状态标签存进一个以编号为下标的 Bash 数组，之后支持两种操作：一是按编号更新某个已有槽位的状态或从尾部追加新任务；二是统计当前一共有多少个有效槽位、列出所有槽位编号并逐个取出对应值。如果用普通稠密列表思维写这个脚本，第一处错就会出在统计循环上：看到元素个数是 3 就写从零循环到二的三次循环去访问下标 0、1、2，结果只读到了 0 号元素，把 1 和 2 两个空洞当成空值处理，而排在后面下标 5 和 10 上的两个真实任务被彻底漏掉！

正确姿势是始终用双引号包裹的索引键列表展开 `"${!a[@]}"` 来遍历。实测当初始数组只有下标 0、5、10 时，它展开为字符串 0 5 10（双引号包裹下按单词逐个分隔为三个键），而元素计数为 3；随后往中间空洞下标 3 塞入一个新值，索引列表立刻变成按数值从小到大排好的 0 3 5 10——注意它不是按你赋值的先后顺序排在最后，也不是按字符串字典序把 10 排在 3 前面，Bash 对索引数组键的枚举始终按数值升序。往后如果你执行 `a+=(...)` 追加新元素，要清楚它们落在当前最大下标加一的位置：在最大下标为 10 的数组上追加两个元素会落在 11 和 12 上，前边的 1、2、4 空洞一个都不会被自动填上。若再执行 `unset` 删除下标 0，下标 3 还是 3、5 还是 5、10 还是 10，数组不会自动把后面的元素往前挪紧凑。

第二处容易出事的场景是运维脚本里用负下标去「取最后一个状态」或「改最后一个状态」。负一下标读取和写入在稀疏数组上确实指向当前最大下标那个槽位，比如最大下标 10 时负一下标就读写 10 号元素；但如果你顺手写负二下标以为是在改倒数第二个有值的任务，实测它换算到下标 9，下标 9 恰好是空洞，读出来是空串、判存为假，往里写值反而是在 9 号空洞里新建一个槽位！更微妙的是负数越界与否的判定：在最大下标为 7 的数组里写负五下标，换算出来是 3（大于等于零），这不会报错而是正常把 3 号空洞填上值、返回码为 0、stderr 为空；只有当最大下标很小（比如只有下标 2 一个元素）导致换算结果是负四这样的负数时，赋值才真正越界，子 shell 里返回码变成 1、stderr 输出 bad array subscript 诊断，原数组保持原样。

最后把「槽位是空串」和「槽位根本没赋值」区分开，在这类状态归档脚本里非常重要：某个任务可能刚初始化被显式赋了空字符串，代表「槽位已占位但还没跑完」，而从未赋值的下标代表「这个编号根本不存在」。用字符串为空或值长度为零去判断会把这两种状态混成一谈，应当用 `[[ -v ... ]]` 判断槽位是否已设置——实测对显式赋了空串的下标 4 判存为真、对未赋值的空洞 5 判存为假，对最大下标是空串时负一下标的判存也正确返回真。另外读取或判存越界负下标时要注意 stderr 信号：实测换算为负的下标在 -v 判断里返回假的同时也会往 stderr 写 bad array subscript，而读取展开进 printf 时外层退出码仍可能是 0；所以批处理脚本里做负下标异常路径探测时，养成放进子 shell 并把 stderr 重定向到临时文件再检查的习惯，既不让报错污染终端日志，也能准确拿到返回码和诊断内容。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
export LC_ALL=C

td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT

failed_keys=''
mark() {
  if [[ "$2" != "1" ]]; then
    failed_keys="${failed_keys}${1},"
  fi
}

a=([0]='z0' [5]='z5' [10]='z10')
ok=0
if [[ "${!a[@]}" == '0 5 10' && ${#a[@]} -eq 3 && "${a[10]}" == 'z10' ]]; then ok=1; fi
mark sparse_indices_sorted_and_count "$ok"

a[3]='z3'
ok=0
if [[ "${!a[@]}" == '0 3 5 10' && ${#a[@]} -eq 4 ]]; then ok=1; fi
mark insert_hole_numeric_sort_order "$ok"

ok=0
if [[ "${a[-1]}" == 'z10' && "${a[-1]}" == "${a[10]}" && ${#a[-1]} -eq 3 ]]; then ok=1; fi
mark negative_one_reads_max_index "$ok"

ok=0
if [[ -z "${a[-2]}" ]] && [[ ! -v 'a[-2]' ]] && [[ -v 'a[5]' ]] && [[ "${a[5]}" == 'z5' ]]; then ok=1; fi
mark negative_two_hits_hole_not_second_last "$ok"

a[-1]='UPDATED_TOP'
ok=0
if [[ "${a[10]}" == 'UPDATED_TOP' && "${a[-1]}" == 'UPDATED_TOP' && "${!a[@]}" == '0 3 5 10' && ${#a[@]} -eq 4 ]]; then ok=1; fi
mark negative_assign_updates_resolved_slot "$ok"

a+=('tail1' 'tail2')
ok=0
if [[ "${!a[@]}" == '0 3 5 10 11 12' && ${#a[@]} -eq 6 && "${a[11]}" == 'tail1' && "${a[12]}" == 'tail2' ]] && [[ ! -v 'a[1]' ]] && [[ ! -v 'a[2]' ]] && [[ ! -v 'a[4]' ]]; then ok=1; fi
mark append_after_max_not_fill_holes "$ok"

unset 'a[0]'
ok=0
if [[ "${!a[@]}" == '3 5 10 11 12' && ${#a[@]} -eq 5 && "${a[*]}" == 'z3 z5 UPDATED_TOP tail1 tail2' ]]; then ok=1; fi
mark unset_keeps_indices_no_repack "$ok"

b=([2]='b2' [7]='b7')
b[-5]='NEG' 2>"$td/b_err"
rc=$?
ok=0
if [[ $rc -eq 0 && ! -s "$td/b_err" && "${b[3]}" == 'NEG' && "${b[7]}" == 'b7' && "${!b[@]}" == '2 3 7' ]]; then ok=1; fi
mark negative_far_nonnegative_resolution_ok "$ok"

s=([2]='elem2')
( s[-5]='attempt' ) 2>"$td/s_err"
rc=$?
serr_content=$(<"$td/s_err")
ok=0
if [[ $rc -eq 1 && -s "$td/s_err" && "$serr_content" == *bad*subscript* && "${s[2]}" == 'elem2' && "${!s[@]}" == '2' && ${#s[@]} -eq 1 ]]; then ok=1; fi
mark negative_underflow_subshell_rc1_stderr "$ok"

h=([4]='')
h2=([3]='v3' [8]='')
ok=0
if [[ -v 'h[4]' ]] && [[ ! -v 'h[5]' ]] && [[ ${#h[4]} -eq 0 ]] && [[ -v 'h2[-1]' ]] && [[ ${#h2[-1]} -eq 0 ]]; then ok=1; fi
mark v_bound_distinguishes_empty_from_hole "$ok"

if [[ -n "$failed_keys" ]]; then
  printf 'basic failed: %s\n' "$failed_keys" >&2
  exit 1
fi

printf '%s\n' \
  'sparse_indices_sorted_and_count=true' \
  'insert_hole_numeric_sort_order=true' \
  'negative_one_reads_max_index=true' \
  'negative_two_hits_hole_not_second_last=true' \
  'negative_assign_updates_resolved_slot=true' \
  'append_after_max_not_fill_holes=true' \
  'unset_keeps_indices_no_repack=true' \
  'negative_far_nonnegative_resolution_ok=true' \
  'negative_underflow_subshell_rc1_stderr=true' \
  'v_bound_distinguishes_empty_from_hole=true'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sparse_indices_sorted_and_count=true
insert_hole_numeric_sort_order=true
negative_one_reads_max_index=true
negative_two_hits_hole_not_second_last=true
negative_assign_updates_resolved_slot=true
append_after_max_not_fill_holes=true
unset_keeps_indices_no_repack=true
negative_far_nonnegative_resolution_ok=true
negative_underflow_subshell_rc1_stderr=true
v_bound_distinguishes_empty_from_hole=true
```

![Bash 稀疏数组负下标：按最大下标偏移与空洞判存 终端实测输出截图](/images/bash-sparse-array-negative-index-indices-output.png)

基础脚本严格按一条连续演进的数组生命周期推进，每步条件不满足就记录失败键，只有十项全部成立才打印十行固定结果，全程 stderr 为空。前两行 `sparse_indices_sorted_and_count=true` 与 `insert_hole_numeric_sort_order=true` 建立索引与计数基准：初始数组在下标 0、5、10 放了三个值，双引号内 `"${!a[@]}"` 展开得到的字符串精确等于 0 5 10（一个空格分隔），元素个数精确为 3——最大下标 10 和计数 3 之间的差距正好说明数组里存在 8 个空洞槽位。接着把值 z3 放进下标 3 这个原本的空洞后，索引列表变为 0 3 5 10、计数变为 4：新插进去的 3 排在了 0 和 5 中间，证明了数值升序枚举而不是按赋值先后排队，同时也不是把键当字符串做字典序比较（否则 10 会排在 3 和 5 前面）。

接下来四行是全篇最核心的负下标几何学。`negative_one_reads_max_index=true` 检查负一下标的值精确等于 z10、等于 `${a[10]}` 且长度也是 3 个字符——在最大下标为 10 时按「最大下标加一减一」算出来正好还是 10，负一下标落在了最大下标槽位上。`negative_two_hits_hole_not_second_last=true` 则是本篇最有辨识度的铁证：负二下标按公式换算为 11 减 2 等于下标 9，脚本断言 `a[-2]` 展开结果为空字符串、对负二下标做 `[[ -v ... ]]` 判断为假（槽位未设置），同时紧邻断言下标 5 的 -v 为真且下标 5 的值是 z5。这清楚表明倒数第二个有值元素明明是下标 5 的 z5，负二下标却根本没去读它，而是去读虚拟坐标线上换算出来的下标 9 空洞。

随后 `negative_assign_updates_resolved_slot=true` 验证负下标赋值的目标槽位：对负一下标赋予新字符串 UPDATED_TOP 后，`${a[10]}` 精确变成 UPDATED_TOP，再读负一下标也是同一个新值，而索引列表依然是 0 3 5 10、元素个数仍为 4——修改一个已经存在槽位的值不会改变槽位集合或下标顺序。再往后 `append_after_max_not_fill_holes=true` 与 `unset_keeps_indices_no_repack=true` 把追加和删除的规律一次跑完：在索引为 0 3 5 10 的数组上用 `a+=(...)` 追加 tail1 和 tail2 后，索引列表变成 0 3 5 10 11 12，计数变成 6，下标 11 和 12 的值分别是这两个新值，同时检查下标 1、2、4 的 -v 全部为假（前面的洞一个都没被顺手填上）；紧接着执行单引号包住的 `unset` 删除下标 0 后，索引列表变为 3 5 10 11 12、计数变 5，而 `"${a[*]}"` 按默认空格拼出的值序列精确等于 z3、z5、UPDATED_TOP、tail1、tail2——既验证了下标不重排，也验证了星号展开的值顺序同样严格按数值下标升序而非赋值顺序。

倒数第二组 `negative_far_nonnegative_resolution_ok=true` 纠正「负偏移太大就一定报错」的误解：在最大下标为 7 的数组 b 上对 `b[-5]` 赋值为 NEG 时，换算结果是 7 加 1 减 5 等于下标 3——下标 3 虽然原本是个空洞，但换算出来的整数 3 大于等于零，所以这是一次完全合法的写入。实测脚本记录到返回码为 0、重定向到临时文件里的 stderr 字节长度为零（完全没报错）、`${b[3]}` 被成功写入为 NEG、`${b[7]}` 仍是 b7，整个数组索引列表变为 2 3 7。它紧挨着的 `negative_underflow_subshell_rc1_stderr=true` 展示了真正的越界情形：对最大下标只有 2 的数组 s 在子 shell 里执行 `( s[-5]='attempt' )` 并把 stderr 重定向进文件，换算为 3 减 5 等于负四，负数下标越界后返回码精确为 1，stderr 临时文件非空且内容里确实含有 bad array subscript 字样，而父 shell 里的原数组完全没被改动（下标 2 值仍是 elem2、索引列表仍是 2、长度仍为 1）。

收尾一行 `v_bound_distinguishes_empty_from_hole=true` 把判存语义钉牢：对显式赋了空字符串的下标 4，写 `[[ -v 'h[4]' ]]` 判断为真且值长度 `${#h[4]}` 为 0；对从未赋值的空洞下标 5，`[[ -v 'h[5]' ]]` 为假；再看最大下标 8 的值本身就是空串的数组，负一下标虽然读出来的值长度为 0，但 `[[ -v 'h2[-1]' ]]` 依然为真——说明 -v 对负下标表达式也是先做下标换算再查槽位绑定状态，和值是不是空串没有关系。

## 常见报错与排查对照

稀疏数组与负下标的问题常常表现为「静默读到空串」或「下标跳号」，比直接报错更难发现，因为 Bash 默认不会在你读一个空洞槽位时抛出异常或中断脚本。排查这类逻辑偏差时建议同时观察三样东西：索引键列表的真实内容、目标槽位的 -v 绑定状态，以及负偏移换算后的整数下标究竟落在哪个位置上。下面这张表按实测异常现象、触发原因与修正写法整理对照，帮助大家把看似随机的空值和跳号现象一一对应回具体的下标坐标规则。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 按 0 到 len-1 循环漏掉高编号元素 | 把元素个数当成最大下标加一，忽略稀疏空洞跨度 | 改用 `for k in "${!a[@]}"` 遍历真实索引键列表再按下标取值 |
| 负二下标读到空串而非倒数第二值 | 负二偏移换算到下标空洞而非倒数第二个已设置槽位 | 先展开 `"${!a[@]}"` 取倒数第二个键，或直接写正整数下标 |
| 追加新元素落点远大于元素计数 | `+=` 从当前最大下标加一分配新下标而不填补空洞 | 需要连续编号时先重建稠密数组，或显式计算目标下标赋值 |
| 删除单元素后其余下标仍然跳号 | `unset` 只移除单个槽位不做列表式紧凑重排 | 把稀疏键收集成新数组重排，或直接用键列表按需访问 |
| 子 shell 写负下标报下标非法诊断 | 负偏移换算后的结果小于零构成越界负下标写入操作 | 检查当前最大下标保证换算非负，并用子 shell 配 stderr 重定向 |
| 判存返回假且 stderr 有下标诊断文本 | 对换算结果为负数的越界下标执行 `-v` 判存检查 | 判存前确认下标非负，或对越界探测加重定向把 stderr 写入文件 |
| 空串槽位被误当成不存在的空洞 | 用字符串为空或长度为零判断槽位是否已设置 | 统一改用 `[[ -v ... ]]` 检查槽位绑定状态而非检查值内容 |
| 给关联数组用负下标预期取末尾值 | 关联数组把下标当字面字符串键，不做负数偏移算术 | 关联数组按精确字符串键名读取，负偏移规则仅用于索引数组 |

## 越界诊断流、当前最大下标重算与键类型

进阶脚本深入负下标规则的边角组合：带空格的值与键遍历配对、0 到计数减一稠密循环在稀疏数组上的真实命中率、同一数组上多个负偏移的连续线性换算、越界负下标在 -v 和读取展开时的 stderr 与退出码差异、unset 支持负下标及删除最大下标后的动态重算、全空数组追加起点，以及关联数组字符串键与三种空值状态的精确区分。

脚本同样在 Bash 5.3.20 与 Git Bash 5.2.26 双端跑通，所有可能产生 bad array subscript 诊断的命令都把标准错误重定向进 mktemp 临时目录下的文件里再断言文件内容，保证外层进程 stderr 完全干净且输出跨版本逐字节一致。之所以特别强调双端一致，是因为不同构建渠道的 Bash 在文件路径格式、信号处理和内置字符串排序环境上可能存在差异，而下标算术属于 Bash 核心求值器规则，双端输出完全相同才能证明本文总结的坐标换算公式是稳定的语言语义而非某个构建版本的偶然实现细节。同时脚本避免引入管道状态与外部进程排序工具，全部用纯 Bash 内建的循环、`[[ ]]` 判断和字符串拼接完成计数与比较，消除了外部命令退出码干扰，也让脚本在毫秒级内跑完。

```bash
export LC_ALL=C

td=$(mktemp -d)
trap 'rm -rf "$td"' EXIT

failed_keys=''
mark() {
  if [[ "$2" != "1" ]]; then
    failed_keys="${failed_keys}${1},"
  fi
}

w=([2]='two words' [9]='nine val')
pair_str=''
for k in "${!w[@]}"; do
  pair_str+="${k}:${w[$k]};"
done
ok=0
if [[ "$pair_str" == '2:two words;9:nine val;' && "${w[*]}" == 'two words nine val' && ${#w[@]} -eq 2 ]]; then ok=1; fi
mark keys_and_values_iteration_order_pairing "$ok"

s=([3]='z3' [5]='z5' [10]='z10' [11]='t1' [12]='t2')
dense_hits=0
d_out=''
for ((i=0; i<${#s[@]}; i++)); do
  if [[ -v "s[$i]" ]]; then
    dense_hits=$((dense_hits + 1))
    d_out="${d_out:+$d_out }$i"
  fi
done
key_hits=0
k_out=''
for k in "${!s[@]}"; do
  key_hits=$((key_hits + 1))
  k_out="${k_out:+$k_out }$k"
done
ok=0
if [[ $dense_hits -eq 1 && $key_hits -eq 5 && "$d_out" == '3' && "$k_out" == '3 5 10 11 12' ]]; then ok=1; fi
mark dense_range_loop_misses_sparse_indices "$ok"

g=([2]='x' [5]='y')
ok=0
if [[ "${g[-1]}" == 'y' && "${g[-4]}" == 'x' && -z "${g[-3]}" ]] && [[ ! -v 'g[-3]' ]] && [[ -v 'g[-4]' ]]; then ok=1; fi
mark negative_offsets_linear_on_sparse_holes "$ok"

v_src=([2]='elem2')
v_rc=0
[[ -v 'v_src[-5]' ]] 2>"$td/v_err" || v_rc=$?
ok=0
if [[ $v_rc -eq 1 && -s "$td/v_err" && "${v_src[2]}" == 'elem2' && "${!v_src[@]}" == '2' ]]; then ok=1; fi
mark v_on_underflow_negative_false_stderr_redirected "$ok"

s2=([2]='elem2')
val=$( { printf '%s' "${s2[-5]}"; } 2>"$td/r_err" )
rc=$?
rerr_content=$(<"$td/r_err")
ok=0
if [[ $rc -eq 0 && -z "$val" && -s "$td/r_err" && "$rerr_content" == *bad*subscript* && "${s2[2]}" == 'elem2' && "${!s2[@]}" == '2' ]]; then ok=1; fi
mark read_underflow_empty_and_stderr_message "$ok"

u=([0]='a' [5]='b' [10]='c')
unset 'u[-1]' 2>"$td/u_err"
rc=$?
u_first_ok=0
if [[ $rc -eq 0 && ! -s "$td/u_err" && "${!u[@]}" == '0 5' && ${#u[@]} -eq 2 ]]; then u_first_ok=1; fi
unset 'u[0]'
ok=0
if [[ $u_first_ok -eq 1 && "${u[-1]}" == 'b' && "${!u[@]}" == '5' ]]; then ok=1; fi
mark unset_negative_offset_resolves_current_max "$ok"

declare -A m=()
m['-1']='STR_KEY_VAL'
m['10']='TEN_KEY'
ok=0
if [[ "${m[-1]}" == 'STR_KEY_VAL' && "${m['-1']}" == 'STR_KEY_VAL' && ${#m[@]} -eq 2 && -z "${m[-2]}" ]] && [[ -v 'm[-1]' ]]; then ok=1; fi
mark assoc_array_minus_one_literal_key "$ok"

z=([1]='0' [4]='')
ok=0
if [[ "${z[1]}" == '0' && -z "${z[4]}" && -z "${z[0]}" && ${#z[4]} -eq 0 && ${#z[@]} -eq 2 && "${!z[@]}" == '1 4' ]] && [[ -v 'z[1]' ]] && [[ -v 'z[4]' ]] && [[ ! -v 'z[0]' ]]; then ok=1; fi
mark empty_string_zero_and_hole_three_states "$ok"

z0=([0]='only0')
z0_before_ok=0
if [[ "${z0[-1]}" == 'only0' ]] && [[ -v 'z0[-1]' ]]; then z0_before_ok=1; fi
z0[-1]='changed0'
ok=0
if [[ $z0_before_ok -eq 1 && "${z0[0]}" == 'changed0' && "${!z0[@]}" == '0' && ${#z0[@]} -eq 1 ]]; then ok=1; fi
mark max_index_zero_negative_one_wraps_zero "$ok"

t=([0]='x' [10]='y')
unset 't[10]'
t_neg_after_unset="${t[-1]}"
t+=('n1')
t2=([5]='solo')
unset 't2[5]'
t2_len_before=${#t2[@]}
t2+=('fresh0')
ok=0
if [[ "$t_neg_after_unset" == 'x' && "${!t[@]}" == '0 1' && "${t[1]}" == 'n1' && $t2_len_before -eq 0 && "${!t2[@]}" == '0' && "${t2[0]}" == 'fresh0' ]]; then ok=1; fi
mark append_cursor_after_unset_max_recomputes "$ok"

if [[ -n "$failed_keys" ]]; then
  printf 'adv failed: %s\n' "$failed_keys" >&2
  exit 1
fi

printf '%s\n' \
  'keys_and_values_iteration_order_pairing=true' \
  'dense_range_loop_misses_sparse_indices=true' \
  'negative_offsets_linear_on_sparse_holes=true' \
  'v_on_underflow_negative_false_stderr_redirected=true' \
  'read_underflow_empty_and_stderr_message=true' \
  'unset_negative_offset_resolves_current_max=true' \
  'assoc_array_minus_one_literal_key=true' \
  'empty_string_zero_and_hole_three_states=true' \
  'max_index_zero_negative_one_wraps_zero=true' \
  'append_cursor_after_unset_max_recomputes=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
keys_and_values_iteration_order_pairing=true
dense_range_loop_misses_sparse_indices=true
negative_offsets_linear_on_sparse_holes=true
v_on_underflow_negative_false_stderr_redirected=true
read_underflow_empty_and_stderr_message=true
unset_negative_offset_resolves_current_max=true
assoc_array_minus_one_literal_key=true
empty_string_zero_and_hole_three_states=true
max_index_zero_negative_one_wraps_zero=true
append_cursor_after_unset_max_recomputes=true
```

前三行先把「键与值配对」和「稀疏坐标线」夯实。`keys_and_values_iteration_order_pairing=true` 构造下标 2 放字符串 two words、下标 9 放 nine val 的稀疏数组——元素值内部自带空格：用 `for k in "${!w[@]}"` 双引号遍历键并按下标取对应值，拼出的配对串精确等于 2:two words 加分号再接 9:nine val 加分号，星号展开的值列表也精确按数值顺序给出 two words nine val。这证明遍历 `"${!w[@]}"` 时只要坚持双引号包裹键展开、再用键名索引取对应值，即使元素值里有空格也能严格一一配对，不会出现键和值错位的现象。

`dense_range_loop_misses_sparse_indices=true` 把错误的稠密区间循环量化给你看：在索引恰好为 3、5、10、11、12 共五个元素（计数 5、最大下标 12）的数组上，按 i 从 0 小于计数 5 循环并用 -v 判存计数，结果命中次数只有 1 次、收集到的键字符串只有孤零零的 3（因为 i 等于 0、1、2、4 时下标槽位全是洞，唯一落在 0 到 4 范围内的真实槽位只有 3）；而遍历索引键列表的循环命中次数是 5、收集到的键序列是完整的 3 5 10 11 12。一次循环漏掉 5 个真实元素里的 4 个，这就是稀疏数组绝不能按元素个数当下标上界的直接数值证据。`negative_offsets_linear_on_sparse_holes=true` 则在最大下标为 5 的同一数组上连测三个不同负偏移：负一换算到 5 读到值 y，负四换算到 2 读到值 x，负三换算到 3 落到空洞读空且 -v 为假，同时负四目标的 -v 为真——所有换算结果都在非负范围内所以没有任何 stderr 诊断，清晰展示负偏移就是在虚拟整数坐标线上做纯加减法，中间经过几个空洞完全不影响偏移步数。

接下来两行是本次实测挖出来的高价值诊断差异，很多老脚本在这里栽跟头却完全不自知。`v_on_underflow_negative_false_stderr_redirected=true` 对最大下标只有 2 的数组用 `[[ -v 'v_src[-5]' ]]` 判存并把 stderr 重定向进临时文件：条件判断走了假分支且取到的返回码是 1，看起来「好像只是普通的不存在判断」，但重定向文件里其实写进了非空的 bad array subscript 诊断文本，原数组的值和键都未变！再看 `read_underflow_empty_and_stderr_message=true`：对同一个越界负五下标做 `${s2[-5]}` 参数展开传给 printf 输出，外层捕获到的变量值是空字符串，外层命令的返回码居然是 0（因为 printf 本身打印空串成功了），可是临时 stderr 文件里依然非空、明确包含 bad array subscript 字样，原数组依旧完好。把这两行放在一起看结论非常清晰：越界负下标在 -v 判存和读取展开两种场景下都会发出 stderr 诊断，但调用处的退出码并不总能如实反映这个诊断（-v 返回 1，而经 printf 输出的读取返回 0）；所以如果你的脚本通过管道或日志收集运行、又完全没看 stderr，只靠退出码会把一次越界负下标读取误判为「正常读到一个空值」。

随后三行验证「最大下标」永远是当前实时最大已用下标而不是历史高水位，以及字符串键和三种空状态的区分。`unset_negative_offset_resolves_current_max=true` 先建索引为 0、5、10 的数组，执行 `unset 'u[-1]'`——实测 unset 的参数也接受负下标解析：返回码为 0、stderr 为空，索引 10 被精准删掉，剩余索引为 0 5；接着再删掉下标 0 只剩索引 5 一个元素后，再读负一下标得到的值是 b 而不是原来的 c——因为此刻当前最大下标已经变成了 5，负一换算自然指向 5 号槽位。`append_cursor_after_unset_max_recomputes=true` 把这一规则延伸到追加与空数组：从索引 0 和 10 的数组里删掉最大的 10 之后，立刻读负一下标已经变成索引 0 的 x，接着用 `+=` 追加 n1 落在下标 1 上使索引列表变为 0 1；另一个原本只有下标 5 的数组删光后元素计数先变为 0，此时再 `+=` 追加 fresh0 直接落在下标 0 上。可见 Bash 每次追加和解析负下标时都是按当前数组里现存元素的最大下标实时计算的，空数组没有现存下标时追加从零号开始。

最后三行相关断言划出适用边界与特殊小下标情形。`assoc_array_minus_one_literal_key=true` 对 `declare -A` 声明的关联数组分别写入字符串键负一和字符串键 10 后，`${m[-1]}` 和 `${m['-1']}` 两种写法返回的都精确是 STR_KEY_VAL——关联数组方括号里的内容不是按索引数组的公式换算，而是作为字符串键去查表，键名负一对它来说只是普通字符组合。`empty_string_zero_and_hole_three_states=true` 用同时含字符零下标 1 和空串下标 4 的数组验证三种状态：下标 1 的值是字符零且 -v 为真，下标 4 的值是空串但 -v 也为真（长度为零），从未赋值的下标 0 展开也是空串但 -v 为假，三个槽位的绑定状态和长度组合互不混淆。最后 `max_index_zero_negative_one_wraps_zero=true` 验证只在下标 0 放了一个元素的数组：负一下标换算为 0 加 1 减 1 仍等于下标 0，读取、-v 判存以及用负一下标赋值覆盖 0 号槽位全部正常，索引列表保持单个 0。

## 注意事项与适用边界

- 稀疏数组负下标按当前最大下标加一做线性偏移换算，不按已存在元素的倒数序号定位；最大下标附近有洞时负二下标可能直接落到空洞。
- 遍历稀疏数组一律写 `for idx in "${!a[@]}"`，绝不用 0 到计数减一的循环当槽位下标，否则会漏掉高编号元素并多读空洞。
- 测预期失败的负下标越界赋值时用子 shell 括号包裹并配 stderr 重定向；越界判存和读取的返回码与 stderr 诊断并不总是一致。
- 负下标算术只适用于索引数组；关联数组里负一下标查的是字符串键。开启 nounset 严格模式时空洞直接展开更需谨慎并先判存。

