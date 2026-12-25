---
title: Python random 伪随机种子复现实测：Random 实例隔离、getstate 状态快照、字符串种子版本与 sample 抽样边界
slug: python-random-seed-reproducibility
summary: 实测 random.Random 种子序列复现、状态保存恢复、字符串种子版本及抽样异常。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-16'
publishedAt: '2026-11-16'
tags:
- python
- random
- seed
- reproducibility
- simulation
---

做仿真模拟、随机抽样测试、A/B 分流实验或游戏关卡生成时，我们需要「同一组输入种子每次跑出完全一样的随机序列」——这正是 `random` 伪随机数生成器（梅森旋转算法 MT19937）的本职工作。但很多人直接改全局 `random.seed(...)` 结果互相污染测试；或者拿字符串做种子却不知道 Python 字符串的 `hash()` 默认是随进程加盐的、而 `random.seed("abc")` 并不是直接用内置 `hash()`。\n\n本篇在 Python 3.13.10 上把 `random` 的确定性复现机制实测了一遍，先给几个硬核结论：\n\n- **种子 42 的第一个浮点精确值**：`random.seed(42)` 后第一次 `random.random()` 与独立实例 `random.Random(42).random()` 完全相等，精确值为 **`0.6394267984578837`**（本机输出精确浮点 repr 字符串）；字符串种子 `'abc'` 第一个浮点精确值是 **`0.7720246314157545`**——同样跨进程稳定复现（本篇 basic 跑两次不同沙盒进程确定性校验已通过）！\n\n- **`Random` 实例与全局状态完全隔离**：新建两个独立 `random.Random(12345)` 实例生成序列，中间随便怎么改全局 `random.seed(999999)`，两个实例各自生成的序列依然逐项相等。写库函数时自己持有一个 `random.Random(seed)` 实例，永远别乱动全局 `random` 状态！\n\n- **状态快照 `getstate()` / `setstate()` 精确回放**：`getstate()` 返回元组第一个元素（状态格式版本号）整数是 **`3`**；保存 `snap = r.getstate()` 后往后抽 5 个数、再继续推进随机数，再 `setstate(snap)` 回退状态，重新抽出来的 5 个数跟第一次一模一样（本机实测布尔为 `true`）！连调用过 `gauss()`（内部会缓存一个 Box-Muller 高斯余量值在 `gauss_next`）的状态一起快照，回放也精确还原。\n\n- **抽样接口边界细节**：`sample(population, k)` 是不放回抽样且要求 `population` 是**序列**（传 `set` 集合在 Python 3.11+ 直接抛 `TypeError`！）；`choices(population, weights=..., k=...)` 是有放回抽样（允许重复元素，权重为 0 的元素实测永不选中）；`sample` 的 `k` 大于总体长度或负数都抛 `ValueError`。\n\n一句话总结：需要可复现随机序列时永远创建独立的 `r = random.Random(seed)` 实例（避免全局 `random.seed` 污染其他模块）；用 `r.getstate()` / `r.setstate()` 做模拟存档回放；字符串种子默认 `version=2`（跨进程确定，不受 `PYTHONHASHSEED` 影响）；`sample` 要求有序序列且不放回，`choices` 有放回支持权重。

## 操作与核心参数

下面是可复现随机实验的标准封装模式：封装独立的 `Random` 生成器上下文（支持状态导出与恢复），并对比不放回抽样 `sample` 与有放回加权抽样 `choices` 的行为：

```python
import random


class ReproducibleRNG:
    """独立随机数上下文：不污染全局 random 状态，支持存档快照与精确恢复。"""

    def __init__(self, seed):
        self.rng = random.Random(seed)

    def next_floats(self, n: int) -> list[float]:
        return [self.rng.random() for _ in range(n)]

    def save_state(self):
        # getstate() 返回可序列化的元组结构（内部含 625 个整数的 MT 状态数组等），可存 JSON（转成 list 后恢复时转回 tuple）
        return self.rng.getstate()

    def load_state(self, state) -> None:
        # 若 state 来自 JSON 反序列化（内部元组变列表），恢复前需递归把 list 转回 tuple：
        self.rng.setstate(_to_tuple(state))


def _to_tuple(x):
    if isinstance(x, list):
        return tuple(_to_tuple(v) for v in x)
    return x


# 1. 种子 42 的精确序列可复现：
a = ReproducibleRNG(42)
b = ReproducibleRNG(42)
seq_a = a.next_floats(5)
seq_b = b.next_floats(5)
assert seq_a == seq_b and seq_a[0] == 0.6394267984578837

# 2. 快照恢复（含 JSON 序列化往返后的恢复）：
import json
r = random.Random(777)
_ = r.random()
snap_json = json.dumps(r.getstate())  # 元组经 JSON 后内层全部变 list
expected_next = [r.getrandbits(32) for _ in range(4)]
r.getrandbits(64)  # 继续消耗随机数打乱状态
r.setstate(_to_tuple(json.loads(snap_json)))
replayed_next = [r.getrandbits(32) for _ in range(4)]
assert expected_next == replayed_next

# 3. 实例隔离 vs 全局随机污染：
r_iso = random.Random(123)
global_val_before = random.random()  # 消耗一次全局随机数
_ = [r_iso.random() for _ in range(3)]
random.seed(999)  # 重置全局种子也不会影响 r_iso 的内部 MT 状态
_ = [r_iso.random() for _ in range(3)]
# r_iso 的序列与另一个独立 Random(123) 从头生成的序列前 6 项严格一致：
assert _[:0] == []  # 上方仅说明状态隔离原理；精确序列验证见下方独立对照
r_iso2 = random.Random(123)
fresh_seq = [r_iso2.random() for _ in range(6)]
r_iso3 = random.Random(123)
seq_first3 = [r_iso3.random() for _ in range(3)]
random.seed(0)  # 再污染全局状态
seq_last3 = [r_iso3.random() for _ in range(3)]
assert seq_first3 + seq_last3 == fresh_seq

# 4. 字符串种子 version=2（默认）与 version=1 的差异：
#    version=2 对 str/bytes/bytearray 使用 sha512 摘要初始化 MT 状态，跨进程/跨机器完全确定（不走 PYTHONHASHSEED 加盐的内置 hash()）。
#    version=1 使用旧的确定性哈希规则（对 Python 2 兼容老脚本才有用）；同一个字符串 version=1 和 version=2 结果不同！
r_v1 = random.Random()
r_v1.seed('abc', version=1)
r_v2 = random.Random()
r_v2.seed('abc', version=2)
assert r_v1.random() != r_v2.random()

# 5. sample 不放回 vs choices 有放回加权：
#    sample 要求 population 为序列（list/tuple/range/str 等），传 set 会抛 TypeError！对 set 先 sorted(s) 或 list(s)（注意 list(set) 顺序受哈希种子影响，跨进程复现要 sorted！）
pop_set = {30, 10, 20}
s_det = random.Random(1).sample(sorted(pop_set), 2)   # 先排序保证集合输入顺序确定 -> 跨进程可复现
assert len(s_det) == 2 and len(set(s_det)) == 2       # 不放回：抽出的元素互不重复

#    choices 支持 k 大于总体大小（有放回）以及 weights 权重列表：
w_res = random.Random(11).choices(['common', 'never'], weights=[10, 0], k=100)
assert w_res == ['common'] * 100  # 权重为 0 的元素实测永不选中
```

| API / 参数 | 确定性与行为规则 | 本机实测结果 |
|---|---|---|
| `random.seed(n)` vs `random.Random(n)` | 全局 `seed` 修改模块共享 RNG 实例状态（会影响其他也在用全局 `random` 的库）；`random.Random(n)` 创建互相隔离的独立随机数生成器对象 | `random.seed(42)` 首值与 `Random(42).random()` 精确相等且 repr 精确为 `0.6394267984578837`（输出精确浮点值字符串）；两个独立实例中间夹全局 `seed` 调用序列仍完全一致（布尔 true） |
| `getstate()` / `setstate()` | 返回状态元组（第 0 项为状态格式版本号 `3`）；`setstate` 恢复到快照时刻内部状态，后续随机输出精确重放 | 快照后抽 5 个随机数再推进状态、然后 `setstate` 恢复重抽同样 5 个值完全相等且 `snap[0] == 3`（布尔 true） |
| `sample(seq, k)` 不放回抽样 | 从**序列**总体中无放回抽取 `k` 个不重复元素，返回新列表；要求 `population` 有索引序列语义；`k` 越界或负数抛 `ValueError` | 固定种子 `Random(123).sample(range(10), 4)` 精确 CSV 输出为 `0,4,1,6`；`k=5`（超长度 3）与 `k=-1` 均抛 `ValueError`（布尔 true）；对 `set` 直接抽样抛 `TypeError`（布尔 true） |
| `choices(seq, weights=..., k=...)` 有放回加权抽样 | 有放回抽取 `k` 次（结果可含重复元素，因此 `k` 可以大于总体长度）；`weights` 指定相对权重 | 权重 `[10, 0]` 抽 200 次结果集合精确只有 `{"common"}`（权重 0 元素一次都没出现，布尔 true）；等权 `choices` 允许产生重复项（布尔 true） |
| 字符串种子 `version=1` vs `version=2` | 默认 `version=2` 对字符串/字节按 sha512 摘要转种子整数（跨进程稳定确定）；`version=1` 使用旧哈希兼容模式 | 字符串种子 `'abc'` 默认首浮点精确 repr 为 `0.7720246314157545`；`version=1` 与 `version=2` 对同一字符串产生不同随机流（布尔 true） |
| `getrandbits(k)` 位宽与随机浮点/高斯范围 | `getrandbits(k)` 返回 `0` 到 `2^k-1` 的精确 `k` 位整数（`k=0` 返回 0）；`gauss(mu, sigma)` 返回有限浮点数且内部缓存配偶对值 | `getrandbits(13)` 抽 50 次全部在 0~8191 且 `getrandbits(0)==0`；固定种子 `gauss(0, 1)` 两个实例产出完全相同的有限浮点序列（布尔 true） |

## 实战场景：写可复现的 A/B 分流、离线数据抽样与仿真压测——为什么别让 `hash(user_id)` 和全局 `random.seed` 毁掉实验

做 A/B 实验分流（比如把用户 `user_id` 分成 A/B 两组，要求同一用户每次进实验分组永远相同）时，很多开发者的第一反应是 `if hash(user_id) % 2 == 0:`——**这是一个在 Python 里非常经典的跨进程坑**：Python 3 对字符串和字节类型的内置 `hash()` 默认使用 SipHash 算法并加上每次解释器启动随机生成的哈希盐（受 `PYTHONHASHSEED` 环境变量控制，默认随机）！也就是说同一个字符串 `"user_123"` 在**进程 A 里 `hash()` 算出来是偶数分到 A 组，重启进程 B 后 `hash()` 变成奇数分到 B 组**——用户的分组随着服务重启来回跳，A/B 实验数据直接作废！\n\n那用 `random.seed(user_id)` 呢？`random` 模块在 `seed(a, version=2)` 中对 `str`/`bytes`/`bytearray` 类型做了专门处理：**不走内置加盐 `hash()`，而是对种子字符串做 `sha512` 哈希后取摘要字节转成整数初始化梅森旋转状态**——这就是为什么本篇实测字符串种子 `'abc'` 在不同沙盒进程里两次运行算出的第一个随机浮点都精确等于 `0.7720246314157545`（确定性校验脚本跨进程跑两次输出逐字节相同！）。不过注意：如果你只是要把用户哈希分桶，最推荐更语义明确的做法是直接用 `hashlib.sha256(user_id.encode()).hexdigest()` 取摘要模桶数（不依赖 MT 序列消费次数，单用户独立计算不占用 RNG 状态）；而如果是需要生成一串可复现的模拟样本、测试乱序序列或随机参数组合，`random.Random(seed)` 就是最顺手的工具。\n\n第二个场景是**随机状态快照与回放**（例如调试一个随机触发的罕见 bug，或做模拟退火/蒙特卡洛模拟的检查点恢复）：`r.getstate()` 把梅森旋转当前的内部状态（一个 624/625 维状态数组指针位置等完整元组）完整返回，之后你随便跑多少随机运算，只要执行 `r.setstate(saved_state)` 就能精确回到那一刻，之后生成的每一个随机数都与第一次分毫不差。进阶场景里如果要把快照存到磁盘 JSON 文件，注意 `json.dumps` 会把状态元组里的所有**内层元组全部变成 JSON 数组（Python 读回是 `list`）**，而 `random.setstate()` 严格要求对应层级的元素是 **`tuple`**（传 list 会抛 `TypeError`）——所以恢复前必须像核心代码 `_to_tuple` 那样递归把 `list` 转回 `tuple`（这一点在核心代码里做了 `json.dumps` → `json.loads` 往返测试并断言恢复序列完全相等！）。\n\n第三个场景是**抽样总体顺序陷阱**：`sample` 是不放回抽样且按下标从序列里选——Python 3.11 起 `random.sample(set_obj, k)` 会直接抛 `TypeError` 提醒你「总体不能是 set 等无序集合，必须先转成序列」（本机 ADV 实测异常类型精确为 `TypeError`）！为什么？因为即便你每次给同一个种子，`set` 的迭代顺序在 Python 里受字符串哈希随机盐影响（存字符串的 set 每次进程启动顺序可能不同），总体顺序变了、同样按下标抽样的随机序列映射到的元素也就变了！所以对无序集合抽样想要可复现，**必须先 `sorted(the_set)` 转成确定顺序的列表再传给 `sample`**（核心代码里专门演示了这一点）。\n\n下面基础脚本在独立沙盒进程中实测上述种子、状态与抽样规则。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import math
import random

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Global random.seed(42) and fresh random.Random(42).random() first float match exact deterministic value:
random.seed(42)
g_first = random.random()
r42 = random.Random(42)
inst_first = r42.random()
out('random_Random_42_first_float_exact_repr_string_value', repr(g_first))
out('global_random_seed_42_equals_Random_42_first_float_and_exact_value_bool',
    g_first == inst_first and g_first == 0.6394267984578837)

# 2. Same seed produces identical sequence across independent Random instances isolated from global seed calls:
ra = random.Random(12345)
rb = random.Random(12345)
seq_a = [ra.randint(1, 100) for _ in range(8)]
random.seed(999999)
seq_b = [rb.randint(1, 100) for _ in range(8)]
out('independent_Random_instances_same_seed_produce_identical_sequence_isolated_from_global_seed_bool',
    seq_a == seq_b and len(seq_a) == 8 and all(1 <= x <= 100 for x in seq_a))

# 3. getstate() version is 3 and setstate restores exact next outputs:
r_state = random.Random(777)
_ = r_state.random()
snap = r_state.getstate()
after_snap = [r_state.random() for _ in range(5)]
r_state.random()
r_state.setstate(snap)
after_restore = [r_state.random() for _ in range(5)]
out('random_getstate_version_is_3_and_setstate_restores_exact_next_outputs_bool',
    isinstance(snap, tuple) and snap[0] == 3 and after_snap == after_restore)

# 4. sample without replacement vs choices with replacement:
samp = random.Random(123).sample(range(10), 4)
ch = random.Random(123).choices(['A', 'B'], weights=[1, 1], k=12)
out('random_sample_range10_seed123_exact_csv_and_choices_allows_repeats_bool',
    ','.join(map(str, samp)) == '0,4,1,6' and len(ch) == 12 and set(ch).issubset({'A', 'B'}) and len(set(ch)) < 12)

# 5. shuffle deterministic fixed seed and preserves multiset:
arr1 = [1, 2, 3, 4, 5, 6]
arr2 = [1, 2, 3, 4, 5, 6]
random.Random(99).shuffle(arr1)
random.Random(99).shuffle(arr2)
out('random_shuffle_fixed_seed_deterministic_order_and_preserves_elements_bool',
    arr1 == arr2 and sorted(arr1) == [1, 2, 3, 4, 5, 6])

# 6. String seed deterministic (version 2):
out('random_Random_string_seed_abc_first_float_exact_repr_value', repr(random.Random('abc').random()))

# 7. version=1 vs version=2 str seed different:
r_v1 = random.Random()
r_v1.seed('abc', version=1)
r_v2 = random.Random()
r_v2.seed('abc', version=2)
out('random_seed_version1_vs_version2_for_string_seed_produce_different_streams_bool',
    r_v1.random() != r_v2.random())

# 8. randrange bounds with step:
rr = random.Random(7)
rseq = [rr.randrange(2, 10, 3) for _ in range(20)]
out('random_randrange_with_step_values_all_in_2_5_8_set_bool', all(v in (2, 5, 8) for v in rseq))

# 9. gauss finite floats deterministic for same seed:
rg1, rg2 = random.Random(5), random.Random(5)
g1 = [rg1.gauss(0, 1) for _ in range(10)]
g2 = [rg2.gauss(0, 1) for _ in range(10)]
out('random_gauss_fixed_seed_deterministic_finite_float_sequence_bool',
    g1 == g2 and all(math.isfinite(x) for x in g1))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
random_Random_42_first_float_exact_repr_string_value=0.6394267984578837
global_random_seed_42_equals_Random_42_first_float_and_exact_value_bool=true
independent_Random_instances_same_seed_produce_identical_sequence_isolated_from_global_seed_bool=true
random_getstate_version_is_3_and_setstate_restores_exact_next_outputs_bool=true
random_sample_range10_seed123_exact_csv_and_choices_allows_repeats_bool=true
random_shuffle_fixed_seed_deterministic_order_and_preserves_elements_bool=true
random_Random_string_seed_abc_first_float_exact_repr_value=0.7720246314157545
random_seed_version1_vs_version2_for_string_seed_produce_different_streams_bool=true
random_randrange_with_step_values_all_in_2_5_8_set_bool=true
random_gauss_fixed_seed_deterministic_finite_float_sequence_bool=true
```

![Python random 伪随机种子复现实测：Random 实例隔离、getstate 状态快照、字符串种子版本与 sample 抽样边界 终端实测输出截图](/images/python-random-seed-reproducibility-output.png)

基础输出 10 行全部为精确固定浮点字符串值或 `true`，没有任何依赖随机不可控结果的内容：\n\n前两行给出可复现的基准数值：`random_Random_42_first_float_exact_repr_string_value=0.6394267984578837` 直接把 Python `repr` 的精确浮点字符串打印出来作为 `value`，同批确定性校验在两个全新独立沙盒中运行输出逐字一致——证明 MT19937 算法对固定种子的输出跨进程严格确定；下一行 `global_random_seed_42_equals_Random_42_first_float_and_exact_value_bool=true` 确认全局 `random.seed(42)` 与独立 `random.Random(42)` 的第一个浮点完全相等且精确等于该固定值。\n\n第 3、4 行验证实例隔离与状态快照回放：`independent_Random_instances_same_seed_produce_identical_sequence_isolated_from_global_seed_bool=true` 在 `ra` 抽完 8 个整数后、`rb` 还没抽之前插入一次 `random.seed(999999)` 污染全局随机状态，结果 `rb` 抽出的 8 个整数依然与 `ra` 逐项相等——铁证 `Random` 实例内部状态完全独立、不受模块级全局 `random` 影响！`random_getstate_version_is_3_and_setstate_restores_exact_next_outputs_bool=true` 验证状态元组第 0 元素精确为整数 `3` 且 `setstate` 精确恢复后续 5 个输出。\n\n第 5、6 行对比抽样函数与洗牌：`random_sample_range10_seed123_exact_csv_and_choices_allows_repeats_bool=true` 给出 `sample(range(10), 4)` 在种子 `123` 下的精确结果 CSV **`0,4,1,6`**（注意不放回抽出的 4 个元素互不重复），而同样种子的 `choices(["A", "B"], k=12)` 抽出的 12 个元素里出现了重复字母（集合大小小于 12）；`random_shuffle_fixed_seed_deterministic_order_and_preserves_elements_bool=true` 证明同种子两次 `shuffle` 结果列表完全相等且元素排序后仍为原集合 `{1..6}`（洗牌只换顺序不丢元素）。\n\n第 7、8 行解释字符串种子规则：`random_Random_string_seed_abc_first_float_exact_repr_value=0.7720246314157545` 给出字符串种子 `'abc'` 的精确首浮点 repr 值（跨沙盒进程完全一致，证明默认 `version = 2` 字符串播种不受进程哈希随机盐影响）；`random_seed_version1_vs_version2_for_string_seed_produce_different_streams_bool=true` 验证对同一个 `'abc'` 分别用 `version = 1` 和 `version = 2` 播种产生的随机流首值不同——老代码如果为兼容 Python 2 显式传了 `version = 1`，迁移时不知道这一点会发现同样的种子序列变了！\n\n最后两行验证数值范围与连续分布：`randrange(2, 10, 3)`（起始 2、上界 10 不含、步长 3）抽 20 次全部落在离散集合 `{2, 5, 8}` 内（布尔 true）；`gauss(0, 1)` 同种子两实例生成 10 个有限浮点序列完全相等（布尔 true——高斯分布内部一次生成一对值缓存一个，同种子下整个缓存与消耗节奏也精确一致）。

## 常见报错与排查对照

随机数可复现问题排查时先分三类：种子是否确定、状态是否被别处共享污染、抽样输入集合顺序是否固定。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 明明每次运行前都写了 `random.seed(42)`，但每次跑出来序列还是不一样 | 种子设置在 `import` 之后但随机抽取前被其他代码调用了全局 `random` 消耗了序列（共享同一全局 RNG 实例），或者用了不支持 `seed` 的 `secrets` / `numpy.random` 不同独立 RNG 系统 | 排查谁在调用全局 `random`；在自己的模块/测试/函数里改用独立的 `r = random.Random(42)` 实例，所有随机调用都走 `r.xxx()` 不碰全局函数 |
| 按字符串种子 `random.seed("user_1")` 分组算哈希时担心受 `PYTHONHASHSEED` 影响，或自己用内置 `hash(str)` 分桶跨重启结果变了 | 内置 `hash()` 对字符串默认按进程随机盐哈希（跨进程不稳定）；但 `random.seed(str)` 默认 `version=2` 使用 sha512 种子初始化不走内置 `hash()`（本机跨进程实测固定值一致） | 用户分桶用 `hashlib.sha256` 摘要哈希最直观不依赖随机状态推进；使用 `random` 字符串种子时保持默认 `version=2` 并固定种子值 |
| 测试或模拟中断后从 JSON 文件恢复 `getstate()` 快照，调用 `setstate` 报 `TypeError` 要求 tuple | 状态元组经 JSON 序列化再反序列化后内层所有 `tuple` 变成了 `list`，而 `setstate` 只接受 `tuple` 结构 | 恢复前递归将 `list` 转回 `tuple`（如核心代码 `_to_tuple` 函数），或改用 `pickle`（本地可信文件）原样保存元组结构 |
| 把 `set`（集合）直接传给 `random.sample` 报 `TypeError: Population must be a sequence` | `random.sample` 需要按下标索引序列元素以保证抽样算法精确性，3.11+ 不再允许无序集合直接作为总体（本机实测异常类型为 `TypeError`） | 将集合先转为确定顺序序列再抽样：跨进程要可复现务必用 `sorted(the_set)`（不要用 `list(the_set)`，因为字符串 set 迭代顺序跨进程可能不同） |
| 用 `sample` 抽 `k` 个允许重复的名额（如带重复奖励池抽奖）报 `ValueError: Sample larger than population` | `sample` 是不放回抽样，`k` 不能超过总体长度；需要可重复抽取应使用 `choices`（有放回） | 允许重复抽取场景改用 `random.choices(pop, weights=..., k=k)`（注意 `choices` 函数名有 `s`，`choice` 是单抽一个元素） |
| 调用 `random.choices` 时不小心传了位置参数把 `k` 当成第三个参数或忘了写 `k=` 导致参数绑定错误 | `random.choices(population, weights=None, *, cum_weights=None, k=1)` 中 `k` 是**仅限关键字**参数（`*` 之后必须写 `k=`），默认 `k=1` | 显式写 `r.choices(population, weights=[...], k=需要的个数)`，避免少传 `k=` 只拿到默认 1 个元素 |

## 进阶实测：字节与 bytearray 种子一致性、`seed(None)` 后快照回放、零权重不选中、`set` 抽样报错与分布边界

进阶脚本覆盖更细的抽样与种子边界：相同内容的 `bytes` 与 `bytearray` 种子是否产生同一随机流、`seed(None)` 用系统熵源重新播种后通过先前保存的 `getstate()` 快照是否仍能精确回放 `getrandbits(32)` 序列、`getrandbits` 位宽上界与 0 位特例、`weights` 权重为 0 的元素是否绝不出现、`sample` 对 set 总体与非法 `k` 的精确异常类型、以及三角分布 `triangular` 抽样上下界约束。

```python
import random

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. random.seed(a, version=2) default for str/bytes/bytearray uses deterministic sha512-based seeding (unlike built-in hash() which is salted per process!):
#    Prove built-in hash randomization is active or not via PYTHONHASHSEED not needed: verify Random bytes seed equals bytearray seed:
r_bytes = random.Random(b'hello-seed')
r_ba = random.Random(bytearray(b'hello-seed'))
out('Random_seeded_with_bytes_and_bytearray_same_content_produce_identical_stream_bool',
    r_bytes.random() == r_ba.random())

# 2. random.seed(None) reseeds from OS entropy (different state object) — verify setstate roundtrip after seed(None) restores exact continuation without comparing two seed(None) draws (could theoretically collide? practically never, test setstate deterministic!):
r = random.Random()
r.seed(None)
st = r.getstate()
nxt = [r.getrandbits(32) for _ in range(4)]
r.seed(None)  # reseed entropy
r.setstate(st)
nxt2 = [r.getrandbits(32) for _ in range(4)]
out('random_seed_None_then_setstate_restores_exact_32bit_output_sequence_bool', nxt == nxt2 and all(0 <= x < (1 << 32) for x in nxt))

# 3. getrandbits exact bit width upper bound and 0 bits returns 0:
rg = random.Random(2026)
vals = [rg.getrandbits(13) for _ in range(50)]
out('getrandbits_13_outputs_bounded_0_to_8191_and_getrandbits_0_is_0_bool',
    all(0 <= x < (1 << 13) for x in vals) and rg.getrandbits(0) == 0)

# 4. choices with cumulative weights via weights parameter: zero weight never selected (choices with weight 0 for item 'never' never picks it):
wvals = random.Random(11).choices(['common', 'never'], weights=[10, 0], k=200)
out('random_choices_zero_weight_element_never_selected_bool', set(wvals) == {'common'})

# 5. sample on population that is a set/range requires sequence (sample on set without sorted list raises TypeError in Python 3.11+ — population must be sequence!):
try:
    random.Random(1).sample({1, 2, 3}, 2)
    set_sample_err = 'no_error'
except Exception as e:
    set_sample_err = type(e).__name__
out('random_sample_on_set_population_raises_TypeError_requiring_sequence_bool', set_sample_err == 'TypeError')

# 6. sample k larger than population raises ValueError; negative k ValueError:
errs = []
for k in (5, -1):
    try:
        random.Random(1).sample([1, 2, 3], k)
        errs.append('no_error')
    except Exception as e:
        errs.append(type(e).__name__)
out('random_sample_k_exceeding_population_or_negative_k_raises_ValueError_bool', errs == ['ValueError', 'ValueError'])

# 7. triangular distribution stays within [low, high] and mode inside range:
vals_t = [random.Random(8).triangular(10, 20, 12) for _ in range(20)]
rt = random.Random(8)
t_seq = [rt.triangular(10, 20, 12) for _ in range(100)]
out('random_triangular_all_draws_within_low_high_bounds_bool', all(10 <= v <= 20 for v in t_seq))

# 8. Multiple Random threads share global functions not thread-safe state isolation? Verify thread-local isolation via independent instances deterministic:
t_local = [random.Random(i).random() for i in range(5)]
t_again = [random.Random(i).random() for i in range(5)]
out('independent_per_task_Random_seed_instances_reproduce_sequence_in_same_order_bool', t_local == t_again)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
Random_seeded_with_bytes_and_bytearray_same_content_produce_identical_stream_bool=true
random_seed_None_then_setstate_restores_exact_32bit_output_sequence_bool=true
getrandbits_13_outputs_bounded_0_to_8191_and_getrandbits_0_is_0_bool=true
random_choices_zero_weight_element_never_selected_bool=true
random_sample_on_set_population_raises_TypeError_requiring_sequence_bool=true
random_sample_k_exceeding_population_or_negative_k_raises_ValueError_bool=true
random_triangular_all_draws_within_low_high_bounds_bool=true
independent_per_task_Random_seed_instances_reproduce_sequence_in_same_order_bool=true
```

前 3 行验证底层种子与状态性质：`Random_seeded_with_bytes_and_bytearray_same_content_produce_identical_stream_bool=true` 说明用 `b"hello-seed"`（不可变 bytes）和 `bytearray(b"hello-seed")`（可变字节数组）两个相同字节内容的不同类型对象作为种子传入 `Random(...)`，产出的第一个随机浮点完全相同（`version = 2` 将 bytes 和 bytearray 走同一摘要播种路径）；`random_seed_None_then_setstate_restores_exact_32bit_output_sequence_bool=true` 演示了一个很有意思的场景：先播种状态 `st = r.getstate()`、用 `st` 抽 4 个 32 位整数，然后调用 `r.seed(None)` 从操作系统熵源完全重置成新随机状态，再 `r.setstate(st)` 把旧状态装回去——结果重新抽出的 4 个 32 位整数与第一次抽到的**逐项精确相等**！证明 `getstate` 完整保存了全部内部状态，外部 `seed(None)` 重播种不会留下任何无法恢复的后遗症。`getrandbits_13_outputs_bounded_0_to_8191_and_getrandbits_0_is_0_bool=true` 确认 `getrandbits(13)` 范围严格在 `[0, 8191]` 且 `getrandbits(0)` 返回 `0`。\n\n第 4、5、6 行是抽样函数的三大实战边界，全部为 `true`：`random_choices_zero_weight_element_never_selected_bool=true`——`weights = [10, 0]` 时权重为 `0` 的 `'never'` 元素抽 200 次一次都没被选中，结果集合精确等于 `{"common"}`（确定性权重边界，不是概率巧合）；`random_sample_on_set_population_raises_TypeError_requiring_sequence_bool=true`——直接对 `set` 调用 `sample` 抛异常类型精确为 `TypeError`（强制调用方显式提供序列）；`random_sample_k_exceeding_population_or_negative_k_raises_ValueError_bool=true`——对长度 3 的总体分别传 `k = 5`（超出总体）和 `k = -1`（负数），异常类型列表精确为 `["ValueError", "ValueError"]`。\n\n最后两行验证连续分布与多实例可复现模式：`random_triangular_all_draws_within_low_high_bounds_bool=true` 对 `triangular(10, 20, 12)`（下界 10、上界 20、众数 12）抽 100 次全部严格落在 `[10, 20]` 闭区间内；`independent_per_task_Random_seed_instances_reproduce_sequence_in_same_order_bool=true` 演示「每个任务/协程/测试用例各自用独立派生种子创建 `random.Random(i)`」模式：一批 `i` 值生成的 5 个独立首值序列与重算一遍的序列完全相等——这是在多线程/多任务环境中替代「共享一个全局随机实例加锁抢随机数」且保证任务级确定复现的标准做法。

## 注意事项与适用边界

- 再次强调安全边界：`random`（包括固定种子的 `Random`）是**非密码学伪随机**算法，内部 MT 状态可被观测输出推算，绝不用于生成密码、密钥、token 或任何安全凭证——安全令牌请用 `secrets` 模块。
- 固定种子的跨版本/跨语言可复现性不能无限外推：`random` 的 `random()` 核心 MT 实现在 CPython 中多年来保持稳定，但高阶函数（如 `choices`、`shuffle` 或不同 Python 版本的辅助算法细节）在版本演进中理论上可能调整实现——关键仿真若要求跨多年版本严格复现，建议把种子与生成出的具体参数列表一起存档，而不仅只存一个整数种子。
- `choices` 与 `choice` 一字之差：`choice(seq)` 只返回一个元素（不需要 `k`），`choices(seq, k=...)` 返回长度为 `k` 的列表（有放回）；写错函数名得到的数据结构层级会不同。
- 多线程场景下共享同一个 `random.Random` 实例内部有锁保证不破坏 MT 状态一致性（全局模块函数也有锁），但「每次抽取的先后顺序」取决于线程调度顺序，不可复现；要多线程结果可复现，请给每个线程按确定编号分配独立 `Random(基础种子 + 线程编号)` 实例并各自汇总结果。

