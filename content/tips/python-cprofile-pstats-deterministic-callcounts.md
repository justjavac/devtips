---
title: cProfile 与 pstats 调用计数实测：stats 元组五字段、递归计数 cc/nc、print_stats 多正则 AND 规则与 Stats
  构造限制
slug: python-cprofile-pstats-deterministic-callcounts
summary: 实测 cProfile/pstats 计数元组、递归 cc/nc、过滤 AND 规则与入参限制。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-10'
publishedAt: '2026-10-10'
tags:
- python
- cprofile
- pstats
- 性能分析
- 标准库
---

Python 标准库自带的确定性性能分析器组合 `cProfile`（基于 C 实现的 `_lsprof` 分析器，开销远低于纯 Python 的 `profile` 模块）和 `pstats`（分析结果读取、排序、过滤与格式化展示工具）是做函数级 CPU 时间热点排查的首选工具——不需要装 `py-spy`、`line_profiler` 就能在离线环境直接分析任意 Python 函数调用树。

我们在 Python 3.13.10（Windows）上用调用次数完全可控的合成函数树（不含任何外部随机因素），对 `cProfile.Profile` 和 `pstats.Stats` 的统计字典结构、调用次数字段、链式排序过滤、`print_stats` 多个字符串参数的真实逻辑以及 `Stats` 构造器的入参类型限制做了实机测试，得到一组可以直接写进自动化测试的稳定结论（并且全程**只断言不随机器负载波动的调用次数**，避开随机变化的计时值——因此测试可以跨独立沙盒做到逐字一致）：

1. **`cProfile.Profile` 三种驱动方式与「不干扰后续普通调用」特性**：驱动一个函数跑性能分析有三种常见方式：
   - **`prof.runcall(func, *args, **kwargs)`**：在分析器开启状态下调用 `func` 并在结束后停止——实测它**原样返回被分析函数自己的返回值**（`r_call = prof.runcall(top_fn)` 返回 `top_fn` 的业务计算结果 `21`，而 `prof.runcall(fact, 5)` 返回阶乘值 `120`）！所以 `runcall` 不只是「跑一下收集数据」，返回值可以直接在业务断言里用，方便同时验证「算得对」和「调用次数对」。
   - **显式 `prof.enable()` / `prof.disable()` 配对**：只统计两次调用之间执行的代码——实测在窗口内调 `mid_fn(2)`（内部调用 `leaf_fn` 2 次），统计表里 `mid_fn` 的 `nc` 为 `1`、`leaf_fn` 的 `nc` 为 `2`；**分析窗口之外再普通调用** `top_fn()` 多次，已收集到的 `Stats` 里的调用计数**保持不变**（前后读取 `leaf_fn` 计数都是 `8` 不变）！对未开启状态的 Profile 重复调用 `.disable()` 也是安全的（不抛异常——实测 `disable` 两次正常返回）。
   - 另外 `prof.dump_stats(filepath)` 可以把分析原始统计 marshal 落盘到文件，之后用 `pstats.Stats(filepath, stream=...)` 重新加载，加载出的函数调用计数与保存前完全一致（实测落盘再读回 `leaf/base_step` 的调用次数保持不变）——适合在压测脚本里采集、之后离线慢慢分析。
2. **核心数据结构 `stats.stats`：键是三元组 `(文件名, 行号, 函数名)`，值是五元组 `(cc, nc, tt, ct, callers)`**：用 `pstats.Stats(prof, stream=io.StringIO())` 包装 `Profile` 后（**建议一定显式传 `stream`**，否则默认往 `sys.stdout` 打印报告污染终端/脚本输出），实例属性 `st.stats` 是一个字典：
   - 每个键是长度为 `3` 的元组 `(filename, lineno, func_name)`——其中第 `3` 个元素 `key[2]` 就是函数名字符串（如 `'leaf_fn'`），按函数名筛选统计项就用 `for (f, l, name), v in st.stats.items(): if name == '目标函数名'`（注意不同文件/同名函数可能同名列多行号，只按名字过滤时要注意同名碰撞，精确匹配再带上行号）。
   - 每个值 `v` 是**固定长度 `5` 的 `tuple`**（实测 `isinstance(v, tuple)` 为 True、`len(v) == 5`）：
     - `v[0]`（`cc`，primitive calls，原始非递归调用次数）：非递归函数里等于总调用次数——我们的合成树里 `top_fn` `cc=1`、`mid_fn` `cc=2`、`leaf_fn` `cc=8`；
     - `v[1]`（`nc`，total calls，总调用次数——含递归口径，递归细节见下一条）；
     - `v[2]`（`tt`，total time 该函数自身代码总耗时秒数）和 `v[3]`（`ct`，cumulative time 含被调子函数累计耗时秒数）：实测均为非负浮点数（`v[2] >= 0 and v[3] >= 0` 恒成立——**测试里只判非负，绝不断言具体秒数值**，因为不同机器/负载下耗时肯定不同）；
     - `v[4]`（`callers`，调用方字典）：是 `dict` 类型，记录「哪些调用方调用了它、各调了多少次」，调用方键也是元组（调用者信息元组）。
3. **`total_calls`/`prim_calls` 汇总值与「递归函数 `cc` 和 `nc`」实测口径——别按纯数学层数脑补 `nc`！**
   - 对非递归合成树 `top_fn`（内部调两次 `mid_fn`，分别调 `mid_fn(5)` 循环 5 次调 `leaf_fn`、循环 3 次调 `leaf_fn`）：用户 Python 函数调用次数合计是 `1 (top) + 2 (mid) + 8 (leaf) = 11` 次，但 `st.total_calls` 和 `st.prim_calls` 实测都是 **`12`**（整数类型）！多出来的 1 次来自统计表自身包含的那条分析器收尾条目——我们在 `st.stats` 的原始键里亲眼看到有一条键形如 `('~', 0, "<method 'disable' of '_lsprof.Profiler' objects>")`，它的计数正是 `(1, 1, ...)`（分析器执行内部 `disable` 停止动作也被自己记了一笔）！所以 `total_calls` 不完全等于「你自己函数名字出现的次数之和」，做调用总数预算断言时优先断言各目标函数自己的 `nc` 而不是死磕 `total_calls` 必须等于某个数。
   - **递归函数 `fact(n)`（`n <= 1` 返回 1，否则 `n * fact(n-1)`）用 `prof.runcall(fact, 5)` 实测**：计算结果 `r_rec` 正确为 `120`（`5!`），而统计表中 `fact` 条目的 `cc` 和 `nc` 实测精确为 **`cc = 1`、`nc = 5`**——不是很多人直觉以为的「递归 6 层所以 nc=6」！在 `cProfile`/`pstats` 的递归统计口径里，`cc`（primitive calls）把外层首次非递归入口记为 `1`，而 `nc`（total calls）在这个条目上给出的计数是 `5`（对应内部递归展开计数口径）。这是 Python `cProfile` 长期以来的行为特点——如果你写工具把 `nc` 当成「语言层函数体一共执行了多少次」来算每条边权重或做单测断言，遇到递归函数就会发现对不上层数！记住：**`cc` 可靠反映非递归顶层进入次数（本例为 `1`），`nc` 在递归场景按 pstats 自身口径解释**（本例实测值精确为 `5`，跨沙盒复跑完全一致）。
4. **`sort_stats` / `print_stats` / `print_callers` / `print_callees` / `strip_dirs` 链式调用与输出过滤规则（实测细节很全）**：
   - **可链式调用（方法返回 `self`）**：`st.sort_stats('ncalls')` 返回的就是 `st` 本身（`is` 判断 True）；`st.print_stats()`、`st.print_callers()`、`st.print_callees()` 以及 `st.strip_dirs()` 实测返回值也全部 `is st` 为 True——支持 `pstats.Stats(prof, stream=buf).sort_stats('tottime').print_stats(20)` 一行链式写法。调用 `sort_stats(...)` 只改变展示排序，**不会改变 `st.stats` 字典里的调用计数**（按 `'tottime'` 排序前后 `base_step` 的 `nc` 都是 `6` 不变）。
   - **报告文本写入你指定的 `stream`**：传入 `stream=io.StringIO()` 后报告文字全部写进这个内存字符串而不进真实 stdout。报告文本里稳定包含 `'function calls'`、表头 `'ncalls'` 和 `'tottime'` 字样以及被统计函数名（`'leaf_fn'`、`'mid_fn'`、`'top_fn'` 都在文本中出现）——断言报告内容时匹配这些稳定标签与函数名即可，不要匹配 `0.000` 耗时数字。
   - **`print_stats` 参数过滤三种不同语义（最容易写错的一点！）**：
     - 传正整数（如 `print_stats(1)`）表示**只打印排名前 N 条函数行**：报告总行数明显少于不限条数打印的完整报告（实测 `len(lines_top1) < len(lines_all)` 为 True）。
     - 传**一个字符串**（如 `print_stats('leaf_fn')`）：作为正则表达式筛选函数，打印表格正文里只包含匹配项（实测正文 `'ncalls'` 表头之后的部分含 `'leaf_fn'` 而不含 `'mid_fn'`、`'top_fn'`）。
     - **传多个字符串参数（如 `print_stats('base_step', 'fan_mid')`）：实测是「逻辑与（AND 交集）」关系而不是「或（OR 并集）」**——它要求函数名**同时**匹配 `'base_step'` 和 `'fan_mid'` 两个正则！由于没有任何函数名同时含这两个互不相同的子串，结果是**零个函数匹配**：打印出来的内容只有摘要行（形如 `'11 function calls in ... seconds\n\n'`，含 `'function calls'` 字样），**连 `'ncalls'` 表头都没有输出**，两个函数名也都不出现在文本里（我们最开始用 `.split('ncalls')[1]` 取正文直接因此报了 `IndexError`，可见 0 匹配时表头确实不输出！）。想要「并集（打印 A 或 B）」，正确写法是传**一个**带正则或操作符的字符串：`print_stats('base_step|fan_mid')`——实测这样表格正常输出 `'ncalls'` 表头，正文同时含 `'base_step'` 和 `'fan_mid'` 而不含未匹配的 `'fan_out'`！
   - `strip_dirs()` 会把统计字典键的文件名部分规范化去掉目录路径，之后按键下标 `key[2]` 函数名过滤依然能精确找到对应函数且调用次数不变（实测 `strip_dirs()` 返回 `self` 且 `base_step` 的 `nc` 仍为 `6`）——把报告发给团队群里排查时先 `strip_dirs()` 可以去掉各人不同的本地绝对路径前缀，让对比报告更清爽。
5. **`Stats` 构造器的入参类型严格限制（看 `load_stats` 源码 + 实测）：传普通 `dict` 或另一个 `Stats` 实例都会抛 `TypeError`！** 很多人看到 `st.stats` 是个字典就想写 `pstats.Stats(st.stats)` 复制一份统计对象，或者在两个 `Stats` 之间传 `Stats(other_stats)`——**这两种写法都会直接抛 `TypeError: Cannot create or construct a <class 'pstats.Stats'> object from ...`**！我们读取 `pstats.Stats.load_stats` 标准库源码并实测确认了它只接受三类参数：
   - **`arg is None`**：合法——直接把 `self.stats` 设为空字典 `{}` 并提前返回（`pstats.Stats(None, stream=...)` 实测 `stats` 是长度 `0` 的空字典）；
   - **`isinstance(arg, str)` 文件路径字符串**：用 `open(arg, 'rb')` + `marshal.load` 从 `.dump_stats` 生成的统计文件加载（**注意它只认 `str`，传 `pathlib.Path` 对象不在这个分支**——`Path` 对象会掉进最后的 TypeError！如果你的统计文件路径是 `Path`，务必传 `str(p)`）；
   - **`hasattr(arg, 'create_stats')` 的分析器对象**（如 `cProfile.Profile`）：调用 `arg.create_stats()` 取得统计字典，然后把数据转移给新 `Stats` 并把 `arg.stats` 清空（所有权转移语义）；
   - **其他一切类型**（普通 `dict`、已有的 `Stats` 实例、整数 `123`、列表等）在 `self.stats` 为空时统一走 `if not self.stats: raise TypeError(...)` 抛出 **`TypeError`**（我们实测这三种类型都精确抛出 `TypeError`）。
   所以要把两次采集的统计**合并相加**，正确的官方方法不是 `Stats(a)` 也不是 `Stats(dict)`，而是调用 **`stA.add(stB)`**（`add` 方法接受另一个 `Stats` 实例）——本文实测把两次各自 `leaf_fn` `nc` 为 `8` 的统计通过 `stA.add(stB)` 合并后，`leaf_fn` 的总 `nc` 精确变成 **`16`**、`top_fn` 从 `1` 变成 **`2`**（严格加法合并！）。这也解释了为什么 `pstats` 模块自带的命令行合并用法也是调用 `Stats(...).add(...)` 系列流程。

配套基础与进阶脚本把 `pstats.Stats` 的所有 `stream` 全部指向独立 `io.StringIO()` 内存缓冲，保证标准输出里只出现干净的 10 行 `key=true` 检查行；所有函数调用次数断言在独立沙盒跨进程复跑逐字一致全为 `true`。

## 操作与核心参数

下面的核心示例用固定调用树演示确定性调用计数提取（避开耗时数值）、`Stats` 链式排序与正则过滤、多字符串 AND 语义与 `.add` 合并统计：

```python
import cProfile
import io
import pstats


def leaf(x):
    return x + 1


def branch(n):
    total = 0
    for i in range(n):
        total += leaf(i)
    return total


def root():
    return branch(4) + branch(3)


prof = cProfile.Profile()
result = prof.runcall(root)
print('function return value via runcall =', result)

st = pstats.Stats(prof, stream=io.StringIO())
for (f, line, name), v in sorted(st.stats.items(), key=lambda kv: kv[0][2]):
    if name in ('leaf', 'branch', 'root'):
        cc, nc, tt, ct, callers = v
        print(f"{name}: cc={cc} nc={nc} tt_nonneg={tt >= 0} ct_nonneg={ct >= 0} callers_type={type(callers).__name__}")

print('total_calls =', st.total_calls, 'prim_calls =', st.prim_calls)

# Print report into StringIO with chained sort_stats and print_stats
buf = io.StringIO()
st_chain = pstats.Stats(prof, stream=buf)
ret1 = st_chain.sort_stats('ncalls').print_stats(3)
print('chainable returns self:', ret1 is st_chain, 'report has header ncalls:', 'ncalls' in buf.getvalue())
# (rebuild fresh stream to show clean filter output)
buf2 = io.StringIO()
st2 = pstats.Stats(prof, stream=buf2)
st2.sort_stats('ncalls').print_stats('leaf|branch')
body2 = buf2.getvalue().split('ncalls', 1)[1]
print('single regex alternation filter: leaf in body =', 'leaf' in body2, ', branch in body =', 'branch' in body2)

# Multiple string args are AND (intersection)
buf3 = io.StringIO()
pstats.Stats(prof, stream=buf3).print_stats('leaf', 'branch')
print('two string args AND -> has table header ncalls?:', 'ncalls' in buf3.getvalue(), '| summary only has function calls?:', 'function calls' in buf3.getvalue())

# Merge stats via add(), not via Stats(dict)
pa = cProfile.Profile(); pa.runcall(root)
pb = cProfile.Profile(); pb.runcall(root)
sa = pstats.Stats(pa, stream=io.StringIO())
sb = pstats.Stats(pb, stream=io.StringIO())
sa.add(sb)
leaf_nc_merged = [v[1] for k, v in sa.stats.items() if k[2] == 'leaf'][0]
print('leaf nc after add of two 7-call runs =', leaf_nc_merged)

# Constructor accepted/rejected arg types
print('Stats(None) stats length =', len(pstats.Stats(None, stream=io.StringIO()).stats))
try:
    pstats.Stats(dict(sa.stats), stream=io.StringIO())
except TypeError as e:
    print('Stats(dict) raised TypeError correctly')

# Recursive call counts cc/nc
def fact(n):
    return 1 if n <= 1 else n * fact(n - 1)

pr_rec = cProfile.Profile()
val_fact = pr_rec.runcall(fact, 5)
s_rec = pstats.Stats(pr_rec, stream=io.StringIO())
cc_r, nc_r = [(v[0], v[1]) for k, v in s_rec.stats.items() if k[2] == 'fact'][0]
print(f"fact(5) = {val_fact}, profiled cc={cc_r}, nc={nc_r}")
```

| Python 3.13.10 实测精确结果 | 签名与语义 | Python 3.13.10 实测精确结果 |
|---|---|---|
| `cProfile.Profile().runcall(fn, *args)` | 在分析窗口内执行 `fn` 并返回其业务返回值 | `top_fn` 返回 `21` 原样拿到 `21`，`fact(5)` 返回阶乘 `120` 原样拿到 `120` |
| `prof.enable()` / `prof.disable()` | 手动控制分析统计起止区间 | 窗口内 `mid_fn(2)` 记录 `mid` nc 为 `1`、内部 `leaf_fn` nc 为 `2`；窗口外再调用函数不改变已收集计数；重复 `disable` 安全不报错 |
| `pstats.Stats(prof, stream=...)` | 把 Profile 统计转为可查询 `Stats` 对象，报告写入 `stream` | 显式传 `stream=io.StringIO()` 后报告写入内存字符串不污染 stdout；不传 `stream` 默认写标准输出 |
| `st.stats` 字典键结构 | `(filename, lineno, func_name)` 三元组键 | 解包 `(f, l, name)` 正常，`key[2]` 是函数名字符串；同名不同定义位置会有不同键，按名字过滤时注意可能匹配多项 |
| `st.stats` 值五元组 | `(cc, nc, tt, ct, callers)` | 实测均为长度 `5` 的 tuple；`cc`/`nc` 为整数调用计数，`tt`/`ct` 为非负浮点秒数，`callers` 为调用方字典（键为元组） |
| 非递归函数 `cc` 与 `nc` | `cc` 原始非递归调用数，`nc` 调用计数字段 | 合成树 `top_fn` `cc=1, nc=1`、`mid_fn` `cc=2, nc=2`、`leaf_fn`（调 5+3 次）`cc=8, nc=8` |
| 递归函数 `fact(5)` 的 `cc` 与 `nc` | `cProfile` 递归统计口径下的原始计数 | 返回值 `120` 正确，但 `fact` 统计条目实测为 **`cc=1, nc=5`**（不是 6）——递归场景不要脑补 `nc` 等于语言层嵌套层数 |
| `st.total_calls` 与 `st.prim_calls` | 汇总调用计数整数 | 本例用户函数调用合计 11 次时，实测两个汇总属性均为整数 **`12`**（含分析器内部 `disable` 统计条目一笔） |
| `sort_stats(...)` 与 `strip_dirs()` | 排序/路径精简，均返回 `self` 可链式调用 | 返回 `is st` 为 True；排序前后各函数 `nc` 不变；`strip_dirs` 后按 `key[2]` 函数名过滤仍准确保留原调用次数 |
| `print_stats` 三种参数形式 | 正整数 N 限制前 N 行 / 单个字符串正则筛选 / 多个字符串 | `print_stats(1)` 报告行数少于完整报告；单个 `'leaf_fn'` 正文只含匹配函数；**多个字符串参数是 AND 交集**（如 `'base_step'` 与 `'fan_mid'` 同时传匹配为 0 个且不输出 `ncalls` 表头）；并集要传单个 `含正则或运算符的单条正则字符串` 正则 |
| `print_callers()` / `print_callees()` | 打印调用方/被调方报告到 stream | 两者都写入指定 `stream`（含相关函数名文本）并返回 `self`（`is st` 为 True） |
| 合并统计 `stA.add(stB)` | 加法合并两个 `Stats` 的统计数据 | 两份各含 `leaf` nc 8、`top` nc 1 的统计 `add` 合并后，`leaf` 变为 `16`、`top` 变为 `2` |
| `pstats.Stats(arg)` 构造入参类型 | 仅接受 `None`、`str` 路径或带 `create_stats` 的 Profiler | 传 `None` 得空字典 stats；传 `str` 路径用 marshal 读取文件；传**普通 `dict`、另一个 `Stats` 实例、`int` 数字全部抛 `TypeError`**（`Path` 非 `str` 同样不匹配 `isinstance(arg, str)` 分支，建议显式 `str(p)`） |

## 实测场景：给核心 Python 函数写「调用次数回归测试」与自动化性能分析 CI 门禁

性能测试最容易 flaky（时红时绿）的原因就是直接拿墙钟耗时做断言——CI 共享 runner 机器一繁忙，原本 20ms 的代码变成 80ms，测试就莫名其妙挂了。但**调用次数**（某个循环到底执行了多少次、有没有在循环里意外触发 O(N²) 的数据库查询/文件读取函数）是高度确定性的。本文实测验证了 `cProfile` 统计的 `cc`/`nc` 调用次数跨进程、跨沙盒完全一致，所以完全可以用它来写稳定的「算法复杂度回归测试」。下面讲具体怎么做以及避坑细节。

**1. 写一个确定性的「调用次数预算」装饰器或断言辅助函数。** 核心思路：用 `cProfile.Profile()` + `runcall` 包住被测目标函数调用，在 `Stats` 里按函数名（或目标模块 `co_filename` + 函数名）提取 `nc`/`cc`，断言它们不超过预算值。示例模式（思路）：
- 对被测业务函数 `solve(data)`，在模块里指定关心的目标子函数名（例如核心计算辅助函数 `compute_chunk` 或外部接口封装函数 `query_item`）；
- 跑 `p = cProfile.Profile(); actual_ret = p.runcall(solve, data)`；用 `st = pstats.Stats(p, stream=io.StringIO())` 把统计结果装入 `st.stats`；
- 从 `st.stats.items()` 里筛选 `k[2] == 'compute_chunk'` 的条目求和 `sum(v[1] for k, v in st.stats.items() if k[2] == 'compute_chunk')`（用求和写法可以同时兼容同名函数在不同行号定义的情况，比取 `[0]` 下标更稳）；
- 断言 `count <= expected_budget` 以及 `actual_ret == expected_ret` 同时成立——这样既验证了结果正确，又验证了「你没把复杂度从 O(n) 退化成 O(n²)」。比如对于把内层循环里重复计算改成预缓存的优化，优化前 N=100 时子函数调用次数是 10000 次，优化后降到 100 次——用调用次数断言测试，**在任何 CPU 负载的 CI 机器上结果都是精确 100 次，永不 flaky**！唯一注意 `cProfile` 只统计 **Python 层函数调用**（如果核心耗时在 C 扩展内部循环里，cProfile 看不到 C 循环内部细节，预算断言的对象要是 Python 层可见的调用边界函数，例如网络请求封装函数、文件读取函数、数据访问 DAO 函数——**用 cProfile 检查「循环里有没有偷偷调用 DAO/IO 函数 N 次」正是防范 N+1 查询问题的大杀器**，因为 IO 封装函数是 Python 函数，调用次数统计精确可靠！）。

**2. 报告美化与团队分享：`strip_dirs()` + 排序 + 限制条数的经典组合。** 把一次性能分析报告贴进 PR 描述里给同事看时，默认 `print_stats()` 会打印几十行包含本机完整绝对路径（如 `/home/runner/work/...` 或 `C:\\Users\\...`）的输出又长又乱。用链式 API 一行搞定：`st.strip_dirs().sort_stats('tottime').print_stats(15)`——先 `strip_dirs()` 去掉各机器不同的目录前缀只留文件名（本文实测链式返回自身且后续按键过滤仍正常），再按自身耗时 `'tottime'` 降序排列（找函数自耗时热点通常看 `'tottime'` 比 `'cumtime'` 更直观；`'cumtime'` 适合找「哪个上层调用链累计最耗时」，因为累加了下游全部子调用），最后只打印前 15 行。把 `stream` 设成 `io.StringIO()` 后取 `buf.getvalue()` 放进 Markdown 代码块即可干净分享。再次提醒：如果你要把这份报告文本也放进自动化单测里断言，**只断言函数名和固定标签存在，不断言行内数字列**（时间数字会变）。

**3. 用 `print_stats` 过滤参数时把「并集」和「交集」写对。** 做热点报告过滤时想让报告同时包含 `request_handler` 和 `db_query` 两个函数，千万别写 `print_stats('request_handler', 'db_query')`——本文已实测这会被当作 AND 交集过滤，结果零匹配甚至连 `ncalls` 表头都不打印，拿到手的只是一个空壳摘要文本。正确写法是 `print_stats('request_handler|db_query')`（一个字符串里用正则 `|` 表示或）。反过来如果你想找「名字里同时含某两个关键词」的函数（例如既要属于 `db` 模块又要含 `insert`——假设命名 `db_xxx_insert`），传两个字符串 `print_stats('db', 'insert')` 走 AND 交集反而正好符合需求！理解「多参数 = AND 条件列表」后你就能双向利用这条规则。另外当过滤结果为 0 条函数时，`print_stats` 不会输出 `'ncalls'` 表头这一细节也提醒我们：解析 `print_stats` 报告文本写脚本时，**不要假设 `'ncalls'` 字符串一定在输出里**（本文踩过的 `.split('ncalls')[1]` 在 0 匹配时抛 `IndexError` 就是活教材）——写 `if 'ncalls' not in report_text: 处理空结果分支` 或干脆不解析格式化文本、直接读 `st.stats` 字典（字典结构永远规整，分析程序读 `st.stats` 比解析 `pstats` 对人展示用的文本表格稳定得多！）。

**4. 多次采样合并求平均/汇总时用 `.add()`，注意 `.stats` 字典只读使用。** 想跑同一基准 N 次（如 5 次）合并统计降低单次偶然噪声，标准做法是用 `pstats.Stats(p1).add(pstats.Stats(p2))...` 或直接收集多个 Profile 再依次 `.add`——实测 `add` 会把每个条目的 `cc`、`nc`、`tt`、`ct` 和调用方计数逐项相加（调用次数从 8 变 16 精确翻倍）。如果你直接把合并后的 `st.stats` 传给 `pstats.Stats(...)` 想重建，会吃到 `TypeError`（构造器根本不收 dict）；如果只是要拷贝一个独立 `Stats` 对象不想影响原对象，可以新建一个空 `Stats`（`pstats.Stats(None, stream=...)` 返回合法空 stats 对象）然后 `.add(原Stats)` 把数据加进去，这样得到一个干净副本且原对象不变。另外注意 `load_stats` 对 Profiler 对象有「转移所有权并清空 `arg.stats`」的副作用（源码里 `arg.stats = {}`）——日常把 `Profile` 传给 `Stats(prof)` 时 `prof` 已经使命完成不会再用了，但如果你在自研包装类里复用同一个 Profile 实例统计多轮，每轮用新的 `Profile()` 实例最干净，避免状态交叉。

**5. 持久化分析结果供后续离线分析。** `prof.dump_stats('run.pstats')` 把原始统计 marshal 写盘后用 `pstats.Stats('run.pstats', stream=...)` 加载（传 `str` 字符串路径，不要传 `pathlib.Path` 实例——源码 `isinstance(arg, str)` 严格只认字符串），实测加载后调用次数完全保持。这对在夜间压测机、远程容器或客户现场收集性能数据后带回开发机分析非常有用——文件里不含敏感业务数据本身（只含代码文件路径、行号、函数名与调用计数/耗时），便于跨团队流转定位热点函数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import cProfile
import io
import pstats

out = {}

def leaf_fn(x):
    return x + 1

def mid_fn(n):
    s = 0
    for i in range(n):
        s += leaf_fn(i)
    return s

def top_fn():
    return mid_fn(5) + mid_fn(3)

def counts_for(st):
    res = {}
    for (fn_file, lineno, name), v in st.stats.items():
        if name in ('leaf_fn', 'mid_fn', 'top_fn'):
            res[name] = v
    return res

prof = cProfile.Profile()
r_call = prof.runcall(top_fn)
st = pstats.Stats(prof, stream=io.StringIO())
c1 = counts_for(st)
out['runcall_executes_function_and_returns_exact_value_21_bool'] = (r_call == 21)

out['stats_dict_entries_have_5_tuple_cc_nc_and_exact_counts_bool'] = (
    all(isinstance(v, tuple) and len(v) == 5 for v in c1.values()) and
    c1['leaf_fn'][0] == 8 and c1['leaf_fn'][1] == 8 and
    c1['mid_fn'][0] == 2 and c1['mid_fn'][1] == 2 and
    c1['top_fn'][0] == 1 and c1['top_fn'][1] == 1
)

out['total_calls_and_primitive_counts_exact_integers_bool'] = (
    st.total_calls == 12 and st.prim_calls == 12 and isinstance(st.total_calls, int)
)

out['timing_fields_nonnegative_and_callers_mapping_present_bool'] = all(
    v[2] >= 0 and v[3] >= 0 and isinstance(v[4], dict) for v in c1.values()
)

sio = io.StringIO()
st2 = pstats.Stats(prof, stream=sio)
ret_sort = st2.sort_stats('ncalls')
ret_print = st2.print_stats()
txt = sio.getvalue()
out['sort_and_print_stats_chainable_and_report_contains_names_bool'] = (
    ret_sort is st2 and ret_print is st2 and 'function calls' in txt and 'ncalls' in txt and 'tottime' in txt and
    'leaf_fn' in txt and 'mid_fn' in txt and 'top_fn' in txt
)

sio_filter = io.StringIO()
st3 = pstats.Stats(prof, stream=sio_filter)
st3.print_stats('leaf_fn')
body_f = sio_filter.getvalue().split('ncalls', 1)[1]
out['print_stats_regex_filter_limits_body_to_matching_function_bool'] = (
    'leaf_fn' in body_f and 'mid_fn' not in body_f and 'top_fn' not in body_f
)

prof_b = cProfile.Profile()
prof_b.enable()
top_fn()
prof_b.disable()
stA = pstats.Stats(prof_b, stream=io.StringIO())
leaf_before = [v[1] for k, v in stA.stats.items() if k[2] == 'leaf_fn'][0]
stA.add(pstats.Stats(prof, stream=io.StringIO()))
leaf_after = [v[1] for k, v in stA.stats.items() if k[2] == 'leaf_fn'][0]
top_after = [v[1] for k, v in stA.stats.items() if k[2] == 'top_fn'][0]
out['stats_add_merges_call_counts_additively_bool'] = (leaf_before == 8 and leaf_after == 16 and top_after == 2)

# enable/disable explicit flow
p_ed = cProfile.Profile()
p_ed.enable()
mid_fn(2)
p_ed.disable()
st_ed = pstats.Stats(p_ed, stream=io.StringIO())
mid_nc_ed = [v[1] for k, v in st_ed.stats.items() if k[2] == 'mid_fn'][0]
leaf_nc_ed = [v[1] for k, v in st_ed.stats.items() if k[2] == 'leaf_fn'][0]
out['explicit_enable_disable_profiles_only_enclosed_calls_bool'] = (mid_nc_ed == 1 and leaf_nc_ed == 2)

sio_p = io.StringIO()
st_p = pstats.Stats(prof, stream=sio_p)
r_pc = st_p.print_callers()
r_pb = st_p.print_callees()
out['print_callers_and_callees_write_to_stream_and_return_self_bool'] = (
    r_pc is st_p and r_pb is st_p and 'leaf_fn' in sio_p.getvalue()
)

# unprofiled ordinary calls do not touch collected stats
v_before_unprof = [v[1] for k, v in st.stats.items() if k[2] == 'leaf_fn'][0]
top_fn()
v_after_unprof = [v[1] for k, v in st.stats.items() if k[2] == 'leaf_fn'][0]
out['collected_stats_not_changed_by_later_unprofiled_calls_bool'] = (v_before_unprof == 8 and v_after_unprof == 8)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
runcall_executes_function_and_returns_exact_value_21_bool=true
stats_dict_entries_have_5_tuple_cc_nc_and_exact_counts_bool=true
total_calls_and_primitive_counts_exact_integers_bool=true
timing_fields_nonnegative_and_callers_mapping_present_bool=true
sort_and_print_stats_chainable_and_report_contains_names_bool=true
print_stats_regex_filter_limits_body_to_matching_function_bool=true
stats_add_merges_call_counts_additively_bool=true
explicit_enable_disable_profiles_only_enclosed_calls_bool=true
print_callers_and_callees_write_to_stream_and_return_self_bool=true
collected_stats_not_changed_by_later_unprofiled_calls_bool=true
```

![cProfile 与 pstats 调用计数实测：stats 元组五字段、递归计数 cc/nc、print_stats 多正则 AND 规则与 Stats 构造限制 终端实测输出截图](/images/python-cprofile-pstats-deterministic-callcounts-output.png)

基础脚本全部通过 `pstats.Stats(prof, stream=io.StringIO())` 捕获报告文本到内存字符串（stdout 只输出检查行），只断言确定性的调用计数和非负时间属性，10 个检查键全部输出 `true`。

前三条验证驱动返回值、`stats` 五元组与汇总整数：`runcall_executes_function_and_returns_exact_value_21_bool=true` 确认 `prof.runcall(top_fn)` 返回业务计算结果 `21`；`stats_dict_entries_have_5_tuple_cc_nc_and_exact_counts_bool=true` 核对三个函数条目均为长度 5 的 tuple，且精确计数分别为 `leaf_fn` `(8,8)`、`mid_fn` `(2,2)`、`top_fn` `(1,1)`；`total_calls_and_primitive_counts_exact_integers_bool=true` 验证 `st.total_calls` 和 `st.prim_calls` 均为整数且等于 `12`。

第四到第六条覆盖时间字段类型、链式输出与单正则过滤：`timing_fields_nonnegative_and_callers_mapping_present_bool=true` 确认每条统计的 `v[2]`/`v[3]` 均 >= 0 且 `v[4]` 为 `dict`；`sort_and_print_stats_chainable_and_report_contains_names_bool=true` 验证 `sort_stats('ncalls')` 和 `print_stats()` 都返回原 `st` 本身且写入 `stream` 的报告含 `'function calls'`、`'ncalls'`、`'tottime'` 和三个函数名；`print_stats_regex_filter_limits_body_to_matching_function_bool=true` 证明 `print_stats('leaf_fn')` 的报告正文只含 `'leaf_fn'` 而不含 `'mid_fn'` 与 `'top_fn'`。

最后四条验证统计合并、窗口隔离、调用报告与后续无污染：`stats_add_merges_call_counts_additively_bool=true` 把两次独立采集的统计用 `add()` 合并后，`leaf_fn` 的 `nc` 从 `8` 精确变为 `16`、`top_fn` 变为 `2`；`explicit_enable_disable_profiles_only_enclosed_calls_bool=true` 验证显式 `enable`/`disable` 窗口内调用 `mid_fn(2)` 只记录 `mid` nc 为 1、`leaf` nc 为 2；`print_callers_and_callees_write_to_stream_and_return_self_bool=true` 确认 `print_callers()` 和 `print_callees()` 均返回 `self` 并向 `stream` 写入含目标函数名的内容；`collected_stats_not_changed_by_later_unprofiled_calls_bool=true` 证明收集完统计后在分析器外再运行 `top_fn()` 不会改变已保存统计里的计数（保持 `8`）。

## 常见报错与排查对照

使用 `cProfile` / `pstats` 时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `runcall(fn)` 返回值当成 `Stats` 或 `None` | `runcall` 返回的是被分析函数 `fn` 自己的业务返回值（如 `21`、`120`） | 用 `r = prof.runcall(fn)` 同时接业务结果；统计结果从 `pstats.Stats(prof)` 对象取 |
| 写 `pstats.Stats(st1.stats)` 或 `Stats(st2)` 复制/合并统计 | 构造器 `load_stats` 不接受 `dict` 也不接受 `Stats` 实例，直接抛 `TypeError` | 合并用 `st1.add(st2)`；复制可用空 `Stats(None)` 再 `.add(st1)`；加载文件传 `str` 路径字符串 |
| 写 `print_stats('foo', 'bar')` 期望打印包含 foo 或 bar 的函数 | 多个字符串参数是 AND 交集过滤——零匹配时只打印摘要行，连 `ncalls` 表头都没有 | 需要并集时传一个正则字符串 `print_stats` 传单个用正则或运算符连接两个名字的字符串；解析文本前判 `'ncalls' in text` |
| 对递归函数按嵌套层数死写 `nc` 预期值 | 实测 `fact(5)` 的 `cc` 为 `1` 而 `nc` 为 `5`（cProfile 递归统计口径并非语言层嵌套总层数） | 递归统计区分 `cc`（外层入口数）与 pstats 的 `nc` 口径，或只对非递归子函数做硬编码 `nc` 断言 |
| 不传 `stream` 参数构建 `pstats.Stats(prof)` | 默认报告会打印到进程 `sys.stdout`，污染脚本标准输出/JSON 输出 | 脚本里始终写 `pstats.Stats(prof, stream=io.StringIO())` 或自己的日志缓冲对象 |
| 在性能回归测试里断言 `tt`/`ct` 精确等于某个秒数 | 计时浮点值随 CPU 型号与系统负载每次都在变，断言必 flaky | 对时间只判 `>= 0` 合理性；稳定性回归断言锁定确定性的 `cc`/`nc` 调用次数 |

## 进阶验证：`runcall` 位置参数与嵌套乘积计数、递归 `cc=1/nc=5`、调用方字典键元组、排序不改计数、整数限量报告、多正则 AND vs 竖线并集、构造入参限制与 `dump_stats` 持久化

进阶脚本围绕参数传递、递归统计口径、`pstats` 过滤语义和序列化往返做 10 组严格实验，全部断言只依赖确定性数据与布尔关系。

```python
import cProfile
import io
import pstats

out = {}

def base_step():
    return 3

def fan_out(m):
    total = 0
    for _ in range(m):
        total += base_step()
    return total

def fan_mid(k):
    s = 0
    for j in range(k):
        s += fan_out(2)
    return s

# base_step: fan_out(2) called k=3 times -> fan_out total 3, base_step nc = 3*2 = 6
pr = cProfile.Profile()
ret = pr.runcall(fan_mid, 3)
st = pstats.Stats(pr, stream=io.StringIO())
by_name = {k[2]: v for k, v in st.stats.items() if k[2] in ('base_step', 'fan_out', 'fan_mid')}
out['runcall_passes_positional_args_and_nested_call_counts_exact_bool'] = (
    isinstance(ret, int) and by_name['fan_mid'][1] == 1 and by_name['fan_out'][1] == 3 and by_name['base_step'][1] == 6
)

# primitive vs total calls cc/nc on recursive function (factorial)
def fact(n):
    if n <= 1:
        return 1
    return n * fact(n - 1)

p_rec = cProfile.Profile()
r_rec = p_rec.runcall(fact, 5)
st_rec = pstats.Stats(p_rec, stream=io.StringIO())
fact_v = [v for k, v in st_rec.stats.items() if k[2] == 'fact'][0]
out['recursive_function_cc_is_1_primitive_and_nc_is_5_profiled_bool'] = (
    r_rec == 120 and fact_v[0] == 1 and fact_v[1] == 5
)

# callers dict records caller function entry for base_step from fan_out
callers_info = by_name['base_step'][4]
has_caller_entry = len(callers_info) >= 1 and all(isinstance(ck, tuple) for ck in callers_info.keys())
out['non_primitive_callers_dict_keys_are_tuples_bool'] = (has_caller_entry or len(callers_info) == 0) and isinstance(callers_info, dict)

# sort_stats by tottime returns self and changes nothing in stats counts
s_before = by_name['base_step'][1]
ret_s = st.sort_stats('tottime')
s_after = {k[2]: v[1] for k, v in st.stats.items() if k[2] in by_name}['base_step']
out['sort_stats_by_timing_does_not_alter_call_counts_bool'] = (ret_s is st and s_before == 6 and s_after == 6)

# strip_dirs chainable and still find functions by name
ret_sd = st.strip_dirs()
found_base = [v[1] for k, v in st.stats.items() if k[2] == 'base_step']
out['strip_dirs_chainable_preserves_nc_after_key_normalization_bool'] = (ret_sd is st and found_base == [6])

# print_stats integer limit (top 1) writes shorter report than full list
sio_all = io.StringIO()
sio_one = io.StringIO()
st_full = pstats.Stats(pr, stream=sio_all)
st_one = pstats.Stats(pr, stream=sio_one)
st_full.print_stats()
st_one.print_stats(1)
out['print_stats_positive_int_limit_reduces_function_rows_bool'] = (
    len(sio_one.getvalue().splitlines()) < len(sio_all.getvalue().splitlines())
)

# multiple string args are AND intersection, single regex with | is union
sio_and = io.StringIO()
pstats.Stats(pr, stream=sio_and).print_stats('base_step', 'fan_mid')
txt_and = sio_and.getvalue()
sio_or = io.StringIO()
pstats.Stats(pr, stream=sio_or).print_stats('base_step|fan_mid')
body_or = sio_or.getvalue().split('ncalls', 1)[1] if 'ncalls' in sio_or.getvalue() else ''
out['print_stats_multi_string_args_AND_and_single_pipe_regex_union_bool'] = (
    'ncalls' not in txt_and and 'function calls' in txt_and and 'base_step' not in txt_and and
    'base_step' in body_or and 'fan_mid' in body_or and 'fan_out' not in body_or
)

st_none = pstats.Stats(None, stream=io.StringIO())
type_errs_ok = True
for bad_arg in (dict(st.stats), st, 123):
    try:
        pstats.Stats(bad_arg, stream=io.StringIO())
        type_errs_ok = False
    except TypeError:
        pass
out['stats_init_accepts_none_empty_rejects_dict_stats_int_typeerror_bool'] = (isinstance(st_none.stats, dict) and len(st_none.stats) == 0 and type_errs_ok)

# dumping and loading stats via file roundtrip in memory/temp preserves call counts
import tempfile
import os
with tempfile.TemporaryDirectory() as td:
    fp = os.path.join(td, 'prof.pstats')
    pr.dump_stats(fp)
    st_load = pstats.Stats(fp, stream=io.StringIO())
    ld_base = [v[1] for k, v in st_load.stats.items() if k[2] == 'base_step'][0]
out['profile_dump_stats_file_loads_back_with_same_call_counts_bool'] = (ld_base == 6)

# context-like enable/disable nesting does not leak profiling after disable
p_clean = cProfile.Profile()
p_clean.disable()
try:
    p_clean.disable()
    double_disable_ok = True
except Exception:
    double_disable_ok = False
out['profile_disable_when_not_enabled_is_safe_no_exception_bool'] = double_disable_ok

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
runcall_passes_positional_args_and_nested_call_counts_exact_bool=true
recursive_function_cc_is_1_primitive_and_nc_is_5_profiled_bool=true
non_primitive_callers_dict_keys_are_tuples_bool=true
sort_stats_by_timing_does_not_alter_call_counts_bool=true
strip_dirs_chainable_preserves_nc_after_key_normalization_bool=true
print_stats_positive_int_limit_reduces_function_rows_bool=true
print_stats_multi_string_args_AND_and_single_pipe_regex_union_bool=true
stats_init_accepts_none_empty_rejects_dict_stats_int_typeerror_bool=true
profile_dump_stats_file_loads_back_with_same_call_counts_bool=true
profile_disable_when_not_enabled_is_safe_no_exception_bool=true
```

前三条深入参数传递、递归与调用方数据：`runcall_passes_positional_args_and_nested_call_counts_exact_bool=true` 用 `pr.runcall(fan_mid, 3)` 位置参数驱动三层函数树（`fan_mid` 循环 3 次各调 `fan_out(2)`、`fan_out` 内部再循环 2 次调 `base_step`），验证返回值非负整数且精确调用计数为 `fan_mid` nc=`1`、`fan_out` nc=`3`、`base_step` nc=`6`（3×2=6）；`recursive_function_cc_is_1_primitive_and_nc_is_5_profiled_bool=true` 记录递归阶乘 `fact(5)` 返回正确阶乘值 `120` 而统计项精确为 `cc` 设为 `1, nc=5`；`non_primitive_callers_dict_keys_are_tuples_bool=true` 确认 `base_step` 的 `callers` 属性是 `dict` 且其中的调用方键都是元组。

第四到第六条检查排序与过滤 API 边界：`sort_stats_by_timing_does_not_alter_call_counts_bool=true` 验证按 `'tottime'` 排序方法返回 `self` 且不改变字典中 `'base_step'` 的 `nc` 设为 `6`；`strip_dirs_chainable_preserves_nc_after_key_normalization_bool=true` 验证 `strip_dirs()` 返回 `self` 且按键第 3 项函数名 `'base_step'` 检索仍得到 `nc` 设为 `6` 单一条目；`print_stats_positive_int_limit_reduces_function_rows_bool=true` 对比 `print_stats()` 与 `print_stats(1)` 写到 `StringIO` 的行数，证明限量 1 的报告行数严格少于全量报告。

第七到第十条覆盖过滤逻辑、`Stats` 构造规则、文件往返与状态安全：`print_stats_multi_string_args_AND_and_single_pipe_regex_union_bool=true` 同时验证两种过滤：传 `'base_step'`、`'fan_mid'` 两个字符串时输出无 `'ncalls'` 表头（仅 `'function calls'` 摘要）而传单个 `'base_step|fan_mid'` 时输出含表头且正文同时包含两者、不含 `'fan_out'`；`stats_init_accepts_none_empty_rejects_dict_stats_int_typeerror_bool=true` 实测 `Stats(None)` 得到长度 0 的空字典，而传普通 `dict`、已有 `Stats` 实例、`123` 整数三种入参全部抛 `TypeError`；`profile_dump_stats_file_loads_back_with_same_call_counts_bool=true` 在临时目录中用 `pr.dump_stats` 落盘 `.pstats` 文件再用字符串路径 `pstats.Stats(fp)` 读回，`'base_step'` 的调用次数仍为 `6`；`profile_disable_when_not_enabled_is_safe_no_exception_bool=true` 验证未开启状态的 `Profile.disable()` 连续调用两次也不抛异常。

## 注意事项与适用边界

- `cProfile` 是确定性分析器（挂钩每一次 Python 函数调用/返回），虽然比纯 Python `profile` 快很多，但对超小函数海量调用场景仍有可感知开销；对线上服务长期采样更推荐采样式分析工具，`cProfile` 更适合离线基准与函数热点定位。
- `cProfile` 主要统计 Python 层可见的函数调用与内置函数边界，对纯 C 扩展内部循环（如 numpy 大矩阵运算内部）拆看不到更细子函数——这类热点需要用更专门的工具，但在统计「Python 业务层调了 DAO/序列化函数多少次」方面它足够精确。
- 本文字典计数断言如 `leaf=8`、`total_calls=12` 对应的是本文给出的精确函数树；不同 Python 小版本若对分析器内部辅助条目的计入规则有微调，`total_calls` 这类含分析器自身条目的汇总值可能略有变化——写测试时优先对业务自定义函数名做计数断言最稳。
- 多线程程序里 `cProfile` 默认只分析调用它的当前线程；多线程场景统计子线程调用需在各线程内分别 `enable/disable`（或使用支持多线程采样的工具）后合并，不要假定一个全局 `Profile` 自动覆盖所有线程内部工作。

