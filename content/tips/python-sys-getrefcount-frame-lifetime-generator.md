---
title: sys.getrefcount 引用差值：生成器暂停与异常回溯帧
slug: python-sys-getrefcount-frame-lifetime-generator
summary: 用 getrefcount 差值看清别名、生成器暂停帧与异常回溯的引用持有。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-19'
publishedAt: '2026-08-19'
tags:
- python
- cpython
- refcount
- generator
---

用 `sys.getrefcount` 的相对差值把变量别名、容器槽位、函数局部帧、生成器 `yield` 暂停态与异常回溯链对对象寿命的影响逐一量化出来，全程只靠纯引用计数解释对象何时被立即释放。

在 CPython 里，一个非循环引用对象的生死由指向它的强引用计数决定：只要引用计数降到零，解释器立刻执行析构，不需要等分代垃圾回收器扫描，也不需要手动调用 `gc.collect()`。问题在于日常代码里很多引用是“看不见”的——你以为函数已经返回了、临时变量早就不用了，实际上生成器的执行帧还停在 `yield` 上，或者列表里存的一个异常对象正通过 `__traceback__` 抓着出错时的帧不放。这些隐藏引用用肉眼读代码很容易漏算，但 `sys.getrefcount` 能把它们变成精确的整数差值。

测量工具有一个必须先接受的“观察者效应”：在 Python 表达式里调用 `sys.getrefcount(obj)` 时，实参求值本身会在求值栈上临时多压入一个对象引用，所以单次读数通常比直观想象的引用数多 1；如果再包一层 `def helper(x): return sys.getrefcount(x)`，辅助函数的形参 `x` 又会额外占 1 个引用。本机实测 `helper(o)` 比外层直接调用恰好大 1。因此工程上从不拿不同作用域的原始读数硬编码比较，而是在同一作用域记录基线 `r0`，再比较 `r1 - r0` 的增量或前后相等关系，把外层本来就持有对象的那部分固定基数自动抵消掉。

本篇所有精确差值断言都只在 Python 3.13.10（Windows）的新鲜可变堆对象上做，测试主体优先用新建空列表 `[]`，不用 `None`、小整数或短字符串字面量——后者可能属于驻留对象或 PEP 683 永生对象，引用计数行为特殊。对于弱引用回收实验，因为内置 `list` 不支持 `weakref.ref`（本机实测直接抛 `TypeError: cannot create weak reference to 'list' object`），改用带属性的新鲜自定义类实例观测引用归零后弱引用立即失效。读者读完可以掌握一套可复用的差值测量模板，准确判断内存驻留究竟来自哪里。

## 操作与核心参数

下面这段核心代码只用 `sys` 模块和内存对象演示四组最基础的差值关系：别名绑定每次精确增加 1 次引用、`del` 立即减回；辅助函数形参额外带来 1 次引用；无参生成器读取外层全局列表并在 `yield` 暂停时多出 1 次局部引用、`.close()` 后立即回落；异常对象存入列表后即使捕获它的内部函数已经返回，对象引用数仍比基线多出 2，清空列表后无需垃圾回收立刻回到原基线。注意 `sys.getrefcount` 数的是“有多少个强引用指着它”，和测量单对象字节占用、站内另有专文介绍的 `sys.getsizeof` 完全是两回事：一个小空列表的引用计数和一个大列表的引用计数在结构上没有任何区别，差别只在于外面有多少名字或槽位指着它。

代码里的每个断言都通过 `assert` 硬性校验，全部成立才打印四行固定的 ASCII 结果。运行时不创建文件、不访问网络，也不调用任何 `gc` 函数。你可以把 `keep_me` 那一行删掉，再观察 `held - b0` 从 2 变成 1，亲手验证“多一个局部绑定就多拽住一份引用”的规律。

```python
import sys
o = []
r0 = sys.getrefcount(o)
a1 = o
r1 = sys.getrefcount(o)
a2 = o
r2 = sys.getrefcount(o)
del a1
r3 = sys.getrefcount(o)
del a2
r4 = sys.getrefcount(o)
assert (r1 - r0, r2 - r0, r3 - r0, r4 - r0) == (1, 2, 1, 0)
def helper(x):
    return sys.getrefcount(x)
extra = helper(o) - sys.getrefcount(o)
gobj = []
gb = sys.getrefcount(gobj)
def g_keep():
    tmp = gobj
    yield 'pause'
g = g_keep()
assert next(g) == 'pause'
paused = sys.getrefcount(gobj)
g.close()
closed = sys.getrefcount(gobj)
def probe_exc(obj):
    b0 = sys.getrefcount(obj)
    store = []
    def inner(p):
        keep_me = p
        try:
            raise ValueError('demo')
        except ValueError as e:
            store.append(e)
    inner(obj)
    held = sys.getrefcount(obj)
    store.clear()
    freed = sys.getrefcount(obj)
    return held - b0, freed == b0
exc_delta, exc_freed = probe_exc([])
assert extra == 1 and paused - gb == 1 and closed == gb and (exc_delta, exc_freed) == (2, True)
print(f'alias_steps={r1 - r0},{r2 - r0},{r3 - r0},{r4 - r0}')
print(f'helper_extra_ref={extra}')
print(f'gen_paused_delta={paused - gb} closed_back={closed == gb}')
print(f'exc_held_delta={exc_delta} clear_back={exc_freed}')
```

| 本机实测结论与使用要点 | 引用计数变化规律 | 本机实测结论与使用要点 |
|---|---|---|
| `sys.getrefcount(obj)` 单次直接读数 | 包含求值栈上 1 个临时参数引用，跨作用域绝对值不稳定 | 只取同作用域差值或前后相等比较，不硬编码绝对读数 |
| 外层别名赋值与 `del` 名称删除 | 每新增 1 个别名 `+1`，每 `del` 1 个名称立即 `-1` | 本机依次实测增量为 `+1`、`+2`，两次删除后回到基线 |
| 列表与字典容器的值槽位持有引用 | 每个值槽位独立持引用；清空或删除对应槽位即扣减 | 字典要区分“删一个键回到剩一槽读数”与“删整个字典回总基线” |
| 函数调用帧内局部形参与别名绑定 | 函数执行中每个局部名各占 1 引用，函数返回帧销毁全部释放 | 单参数函数内测得 `+1`，参数加别名两个绑定测得 `+2` |
| `return [x, x]` 返回容器接棒 | 返回列表的两个槽位各持 1 引用，接棒调用方对象所有权 | 持有返回列表期间比删除后多 2 引用，`del` 返回列表后立即回基线 |
| 生成器 `yield` 暂停与 `.close()` 关闭 | 挂起帧保留已绑定局部变量；未启动生成器尚未绑定局部变量 | 暂停到第一个 `yield` 为 `+1` 或 `+2` 取决于绑定数，`.close()` 立即回基线 |
| 异常 `__traceback__` 与 `store.clear()` 清理 | 异常拽住 traceback 再拽住出错帧；隐式 `del e` 破环使清除立即生效 | 内部函数已返回仍多 2 引用，清空异常列表后不跑 GC 也立即回基线 |

## 长驻服务里流式生成器提前中断与异常缓存排查

想象一个处理日志分片的 Python 服务：解析函数里打开了一批大缓冲列表，逐块 `yield` 给上层消费者。上游在发现关键字匹配后提前 `break` 退出循环，但函数局部变量还顺手保存着生成器对象 `g`，准备后面写进诊断上下文；与此同时，错误处理代码把捕获到的异常实例塞进全局 `errors` 列表，期望事后查看报错文本。表面看循环已经结束、函数早已退出，内存曲线却一路只涨不降。很多同事第一反应是去调 `gc.collect()`，结果非循环引用场景下要么完全没变化，要么偶尔变化让人更困惑——因为问题根本不在循环引用，而在于还有活着的普通强引用。

排查时第一步不是盲目收 GC，而是像本篇脚本那样构造最小复现：用新建空列表作为被观测对象，记录调用前基线，分别在生成器首次 `next` 后、消费到自然耗尽后、`.close()` 后读差值。你会看到提前停在 `yield` 且仍被外部变量引用的生成器让引用计数比基线多出绑定数份；一旦 `.close()` 或者删到生成器最后一个引用，局部帧立即销毁，引用计数瞬间回落。若只是想释放局部大对象但还要继续产出后续轻量数据，可以在不再使用大临时对象的位置显式 `del tmp`——本篇进阶脚本验证推进到下一个 `yield` 时该局部引用已经释放。

第二步排查异常缓存。用 `store.append(e)` 保存完整异常实例后，即使内部出错函数早已被 `try/except` 吞掉异常并正常返回，`sys.getrefcount` 仍比基线高出出错帧里绑定该对象的局部名个数（例如参数加别名两个绑定就是 `+2`）。顺着 `store[0].__traceback__.tb_frame.f_code.co_name` 能直接确认拽住对象的帧名正是内部函数。处理办法按需求三选一：只留排查信息就存 `(type(e).__name__, str(e))` 字符串摘要；还想保留异常实例备查就用 `store[0] = store[0].with_traceback(None)` 摘掉回溯链（异常类型与 `args` 参数仍完整保留，帧引用立刻回落到基线）；排查彻底结束后清空列表即可让对象立即释放。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
import weakref

assert sys.implementation.name == 'cpython'


def check_alias_delta():
    o = []
    r0 = sys.getrefcount(o)
    a1 = o
    r1 = sys.getrefcount(o)
    a2 = o
    r2 = sys.getrefcount(o)
    del a1
    r3 = sys.getrefcount(o)
    del a2
    r4 = sys.getrefcount(o)
    return (r1 - r0 == 1 and r2 - r0 == 2 and r3 == r1 and r4 == r0)


def check_list_slots():
    o = []
    r0 = sys.getrefcount(o)
    box = [o, o]
    rb1 = sys.getrefcount(o)
    box.append(o)
    rb2 = sys.getrefcount(o)
    box.clear()
    rb3 = sys.getrefcount(o)
    return (rb1 - r0 == 2 and rb2 - r0 == 3 and rb3 == r0)


def check_dict_slots_and_baseline():
    o = []
    r0 = sys.getrefcount(o)
    d = {10: o}
    rd1 = sys.getrefcount(o)
    d[20] = o
    rd2 = sys.getrefcount(o)
    d.pop(20)
    rd3 = sys.getrefcount(o)
    del d
    rd4 = sys.getrefcount(o)
    return (rd1 - r0 == 1 and rd2 - r0 == 2 and rd3 == rd1 and rd3 != r0 and rd4 == r0)


def observer_helper(x):
    return sys.getrefcount(x)


def check_observer_offset():
    o = []
    return observer_helper(o) - sys.getrefcount(o) == 1


def one_local(fn_arg):
    return sys.getrefcount(fn_arg)


def two_locals(fn_arg):
    loc = fn_arg
    return sys.getrefcount(fn_arg)


def check_function_bindings():
    fresh = []
    a_after = sys.getrefcount(fresh)
    d_one = one_local(fresh)
    d_two = two_locals(fresh)
    a_end = sys.getrefcount(fresh)
    return (d_one - a_after == 1 and d_two - a_after == 2 and a_end == a_after)


def return_same_obj(x):
    return [x, x]


def check_return_container():
    fresh = []
    r_base = sys.getrefcount(fresh)
    ret_list = return_same_obj(fresh)
    r_with_ret = sys.getrefcount(fresh)
    del ret_list
    r_after_ret_del = sys.getrefcount(fresh)
    return (r_with_ret - r_base == 2 and r_after_ret_del == r_base)


def del_local_early(f_arg):
    tmp_v = f_arg
    before_del = sys.getrefcount(f_arg)
    del tmp_v
    after_del = sys.getrefcount(f_arg)
    return before_del - after_del


def check_del_local_early():
    fresh = []
    base = sys.getrefcount(fresh)
    diff = del_local_early(fresh)
    end = sys.getrefcount(fresh)
    return (diff == 1 and end == base)


gobj = []


def g_one():
    tmp = gobj
    yield 'p'
    tmp2 = tmp


def check_gen_suspend_close():
    global gobj
    gobj = []
    gb = sys.getrefcount(gobj)
    g = g_one()
    g_unstarted = sys.getrefcount(gobj)
    first_val = next(g)
    gp = sys.getrefcount(gobj)
    g.close()
    after_close = sys.getrefcount(gobj)
    return (g_unstarted == gb and first_val == 'p' and gp - gb == 1 and after_close == gb)


gobj2 = []


def g_two():
    t1 = gobj2
    t2 = gobj2
    yield 1


def check_gen_exhaustion():
    global gobj2
    gobj2 = []
    gb2 = sys.getrefcount(gobj2)
    g2 = g_two()
    next(g2)
    mid2 = sys.getrefcount(gobj2)
    exhausted = False
    try:
        next(g2)
    except StopIteration:
        exhausted = True
    end2 = sys.getrefcount(gobj2)
    return (mid2 - gb2 == 2 and exhausted and end2 == gb2)


class Payload:
    pass


def check_weakref_immediate_free():
    target = Payload()
    target.tag = 'fresh_heap_obj'
    fired = []
    wr = weakref.ref(target, lambda ref: fired.append('freed'))
    alias = target
    alive_with_alias = wr() is target
    del target
    still_alive = wr() is alias and wr().tag == 'fresh_heap_obj'
    del alias
    return (alive_with_alias and still_alive and wr() is None and fired == ['freed'])


results = [
    ('alias_delta_exact', check_alias_delta()),
    ('list_slot_delta_exact', check_list_slots()),
    ('dict_slot_baseline_exact', check_dict_slots_and_baseline()),
    ('observer_helper_offset', check_observer_offset()),
    ('func_local_binding_count', check_function_bindings()),
    ('return_container_takes_over', check_return_container()),
    ('del_local_early_drops', check_del_local_early()),
    ('gen_suspend_holds_one', check_gen_suspend_close()),
    ('gen_exhaustion_releases_two', check_gen_exhaustion()),
    ('refcount_zero_weakref_gone', check_weakref_immediate_free()),
]
assert len(results) == 10 and all(v is True for _, v in results)
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
alias_delta_exact=true
list_slot_delta_exact=true
dict_slot_baseline_exact=true
observer_helper_offset=true
func_local_binding_count=true
return_container_takes_over=true
del_local_early_drops=true
gen_suspend_holds_one=true
gen_exhaustion_releases_two=true
refcount_zero_weakref_gone=true
```

![sys.getrefcount 引用差值：生成器暂停与异常回溯帧 终端实测输出截图](/images/python-sys-getrefcount-frame-lifetime-generator-output.png)

基础脚本的前三行输出 `alias_delta_exact=true`、`list_slot_delta_exact=true` 与 `dict_slot_baseline_exact=true`，对应名称绑定和容器槽位的精确算术。新建 `o = []` 后先记基线 `r0`，连续执行 `a1 = o` 与 `a2 = o`，差值依次是 `1` 和 `2`，执行 `del a1` 回到 `r1`、`del a2` 回到 `r0`。列表 `box = [o, o]` 里两个槽位各占一份引用使差值为 2，`append(o)` 后变 3，`box.clear()` 后瞬间回到 `r0`。字典组特意用整数键 `10` 和 `20` 避免键本身指向 `o`：`d = {10: o}` 时差值为 1，`d[20] = o` 后差值为 2，`d.pop(20)` 后读数是 `rd3 == rd1` 而不是 `rd3 == r0`——因为 `d[10]` 那个槽位还在持引用。只有 `del d` 把存活的字典整个删掉，才会回到最初基线 `r0`。这组对照提醒我们：比较引用计数前必须先写清楚参照基线是哪一刻的快照。

中间四行 `observer_helper_offset=true`、`func_local_binding_count=true`、`return_container_takes_over=true`、`del_local_early_drops=true` 解释函数帧里的引用去向。`observer_helper(x)` 比外层 `sys.getrefcount(o)` 大 1，原因是它自己的形参 `x` 占了一个局部槽位引用；至于 `sys.getrefcount(x)` 实参本身的临时引用，在辅助函数内外都存在，相减时恰好抵消。`one_local(fn_arg)` 只有形参一个绑定所以 `d_one - a_after == 1`，`two_locals(fn_arg)` 多做一步 `loc = fn_arg` 就有 `fn_arg` 和 `loc` 两个局部绑定所以 `d_two - a_after == 2`，两个函数返回后外层 `sys.getrefcount(fresh)` 都恢复原值。`return_same_obj` 返回 `[x, x]` 把对象装进新列表交还给调用方，两个列表槽位稳定贡献 `+2`，`del ret_list` 后立刻归还。`del_local_early` 则证明 `del tmp_v` 不必等函数返回：函数还没退出，只要删掉名字那一行执行完，差值就已经从 1 扣回 0。

生成器相关的 `gen_suspend_holds_one=true` 与 `gen_exhaustion_releases_two=true` 是本篇最核心的帧生命周期证据。`g_one` 函数体写的是先 `tmp = gobj` 再 `yield 'p'` 然后才 `tmp2 = tmp`，所以刚执行 `g = g_one()` 还没调用 `next` 时生成器体一行都没跑，局部 `tmp` 尚未绑定，读数等于基线 `gb`（脚本同时断言了 `g_unstarted == gb`）；推进到第一个 `yield` 暂停时只有 `tmp` 一个绑定生效，差值是 `gp - gb == 1`，此时调用 `g.close()` 关闭生成器帧，`tmp` 立刻解绑，读数回到 `gb`。另一个 `g_two` 在 `yield` 前同时绑定了 `t1` 和 `t2` 两个名字，暂停时 `mid2 - gb2 == 2`；再次 `next(g2)` 抛 `StopIteration` 自然耗尽，帧正常终结，两个局部绑定一起释放，`end2 == gb2` 为真。注意两者差别完全来自“暂停点之前执行了几个局部绑定”，而不是 `yield` 这个关键字本身固定加减多少。

最后一行 `refcount_zero_weakref_gone=true` 用弱引用给出了“引用归零即析构”的直接证据，全程没有调用 `gc.collect()`。内置 `list` 类型本身不支持弱引用（本机实测 `weakref.ref([])` 抛 `TypeError`），所以这里新建用户类实例 `Payload()` 并挂上字符串属性，让 `target` 与 `alias` 两个名字同时指向它：只删 `target` 时弱引用 `wr()` 仍然指向 `alias` 且属性值不变；再 `del alias` 切断最后一个强引用，下一行立即读到 `wr() is None`，并且弱引用回调同步触发了恰好一次。这条闭环说明：在纯引用计数可达零的非循环场景里，Python 不需要垃圾回收器介入就已经把对象释放干净了；反过来说，只要读数显示还有额外引用没归零，对象没被释放就不能怪垃圾回收器“偷懒”。

## 常见报错与排查对照

引用计数观测本身不会抛业务异常，但初学者常因为比较基准混乱、对象驻留特性或解释器差异得出相反结论。下面按实际排查中遇到的现象列出原因与处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 跨函数比较 `getrefcount` 差出好几分 | 形参绑定与调用栈临时参数引用层层叠加，绝对读数口径不同 | 只在同一作用域记基线算增量，用 `r1 - r0` 差值替代绝对值 |
| 拿小整数或 `None` 测别名增量不符预期 | 小整数、`None` 等属于驻留或永生对象，引用计数机制特殊 | 改用每次新建的空列表 `[]` 或自定义类实例做被测对象 |
| 生成器消费提前 `break` 后对象仍不释放 | 外层变量仍引用挂起的生成器对象，帧局部绑定一直存活 | 提前退出时调用 `.close()` 或删净生成器引用，不再用的大局部变量及时 `del` |
| 函数已 `return` 但局部对象仍被引用 | 异常对象被列表等容器持有，`__traceback__` 拽住已退出帧 | 只存类型名与消息摘要，或用 `with_traceback(None)` 去除回溯后保存 |
| 用 `==` 硬编码绝对引用次数断言失败 | 外层新增临时变量或调试器求值改变当前引用基数 | 断言写差值等式或“前后读数相等”关系，不依赖魔法常数 |
| 非 CPython 解释器上读数与文档不符 | `getrefcount` 是 CPython 实现细节，其他运行时语义不同 | 脚本开头先断言 `sys.implementation.name` 为 `cpython` |
| 删异常列表后仍误以为要手动跑回收 | 担心 `frame` 与 `exception` 成环而强依赖 `gc.collect()` | 确认 `except ... as e` 结束已自动隐式 `del e` 破环，非循环链直接归零 |

## 参数残留绑定、回溯帧深度与弱引用联动进阶

进阶脚本在基础差值之上再推进一层，专门拆解那些写进代码评审意见里也容易说错的情形：生成器里 `del tmp` 之后为什么有时还没回基线（参数本身还在绑定）、嵌套函数调用链上三个帧同时出现在回溯里为什么净增恰好是 4 而不是 6、`yield from` 委托外层帧会不会额外多一份对象引用、以及只删掉挂起生成器的外部引用而不显式 `.close()` 会发生什么。

这些实验继续坚守三条纪律：只用新鲜堆对象、全程不调 `gc.collect()`、所有期望值用差值与相等关系表达。运行结果 10 行全部是 `=true`，下面按语义分组对照解读。

```python
import sys

assert sys.implementation.name == 'cpython'

g_del_obj = []


def g_del_local():
    tmp = g_del_obj
    yield 1
    del tmp
    yield 2


def check_gen_del_local():
    global g_del_obj
    g_del_obj = []
    gb = sys.getrefcount(g_del_obj)
    g = g_del_local()
    next(g)
    at_y1 = sys.getrefcount(g_del_obj)
    next(g)
    at_y2 = sys.getrefcount(g_del_obj)
    g.close()
    after_close = sys.getrefcount(g_del_obj)
    return (at_y1 - gb == 1 and at_y2 == gb and after_close == gb)


def g_del_param(obj):
    tmp = obj
    yield 1
    del tmp
    yield 2


def check_gen_del_param():
    gobj_p = []
    gbp = sys.getrefcount(gobj_p)
    gp = g_del_param(gobj_p)
    next(gp)
    p_y1 = sys.getrefcount(gobj_p)
    next(gp)
    p_y2 = sys.getrefcount(gobj_p)
    gp.close()
    after_close = sys.getrefcount(gobj_p)
    return (p_y1 - gbp == 2 and p_y2 - gbp == 1 and after_close == gbp)


def outer_two_bindings(o):
    b0 = sys.getrefcount(o)
    store = []

    def inner(o2):
        keep_me = o2
        try:
            raise ValueError('boom')
        except ValueError as e:
            store.append(e)

    inner(o)
    held = sys.getrefcount(o)
    tb_still_attached = store[0].__traceback__ is not None
    store.clear()
    freed = sys.getrefcount(o)
    return (held - b0, tb_still_attached, freed == b0)


def check_exc_holds_two():
    return outer_two_bindings([]) == (2, True, True)


def probe_tb_code_name(o):
    b0 = sys.getrefcount(o)
    store = []

    def inner(o2):
        keep_me = o2
        try:
            raise ValueError('frame_tag')
        except ValueError as e:
            store.append(e)

    inner(o)
    held = sys.getrefcount(o)
    code_name = store[0].__traceback__.tb_frame.f_code.co_name
    store.clear()
    freed = sys.getrefcount(o)
    return (held - b0, code_name, freed == b0)


def check_tb_frame_name():
    return probe_tb_code_name([]) == (2, 'inner', True)


def probe_with_traceback_none(o):
    b0 = sys.getrefcount(o)
    store = []

    def inner(o2):
        keep_me = o2
        try:
            raise ValueError('boom')
        except ValueError as e:
            store.append(e)

    inner(o)
    held = sys.getrefcount(o)
    store[0] = store[0].with_traceback(None)
    after_wt = sys.getrefcount(o)
    exc_kept = store[0].__traceback__ is None and type(store[0]).__name__ == 'ValueError' and store[0].args[0] == 'boom'
    store.clear()
    after_clear = sys.getrefcount(o)
    return (held - b0 == 2 and after_wt == b0 and exc_kept and after_clear == b0)


def check_with_traceback_none():
    return probe_with_traceback_none([])


def probe_nested_chain(o):
    b0 = sys.getrefcount(o)
    store = []

    def leaf(p):
        lk = p
        raise ValueError('leaf_fail')

    def mid(p):
        mk = p
        leaf(p)

    try:
        mid(o)
    except ValueError as e:
        store.append(e)

    cnt = 0
    cur = store[0].__traceback__
    while cur is not None:
        cnt += 1
        cur = cur.tb_next
    held = sys.getrefcount(o)
    store.clear()
    freed = sys.getrefcount(o)
    return (cnt == 3 and held - b0 == 4 and freed == b0)


def check_nested_tb_chain():
    return probe_nested_chain([])


def probe_string_summary(o):
    b0 = sys.getrefcount(o)
    store = []

    def inner(o2):
        keep_me = o2
        try:
            raise ValueError('plain_summary')
        except ValueError as e:
            store.append((type(e).__name__, str(e)))

    inner(o)
    held = sys.getrefcount(o)
    summary_ok = store[0] == ('ValueError', 'plain_summary')
    store.clear()
    freed = sys.getrefcount(o)
    return (held == b0 and summary_ok and freed == b0)


def check_string_summary():
    return probe_string_summary([])


sub_obj = []


def sub_gen():
    s_tmp = sub_obj
    yield 'a'
    yield 'b'


def outer_gen():
    yield from sub_gen()


def check_yield_from_close():
    global sub_obj
    sub_obj = []
    gb = sys.getrefcount(sub_obj)
    g = outer_gen()
    first = next(g)
    mid = sys.getrefcount(sub_obj)
    g.close()
    after_close = sys.getrefcount(sub_obj)
    return (first == 'a' and mid - gb == 1 and after_close == gb)


def check_del_generator_drops_frame():
    obj = []
    base = sys.getrefcount(obj)

    def gen():
        t = obj
        yield 1

    g = gen()
    next(g)
    during = sys.getrefcount(obj)
    del g
    after_del = sys.getrefcount(obj)
    return (during - base == 1 and after_del == base)


def rec(k, target):
    hold = target
    if k == 1:
        return sys.getrefcount(target)
    return rec(k - 1, target)


def check_recursion_bindings():
    fresh = []
    outside_base = sys.getrefcount(fresh)
    inside = rec(4, fresh)
    after_ret = sys.getrefcount(fresh)
    return (inside - outside_base == 8 and after_ret == outside_base)


results = [
    ('gen_del_tmp_drops_local', check_gen_del_local()),
    ('gen_del_param_still_holds', check_gen_del_param()),
    ('exc_traceback_holds_frame_two', check_exc_holds_two()),
    ('exc_tb_frame_code_name', check_tb_frame_name()),
    ('exc_with_traceback_none_keeps_summary', check_with_traceback_none()),
    ('exc_nested_chain_depth_four', check_nested_tb_chain()),
    ('exc_string_summary_no_frame', check_string_summary()),
    ('yield_from_delegates_ref_and_close', check_yield_from_close()),
    ('del_generator_ref_releases_frame', check_del_generator_drops_frame()),
    ('recursion_frame_bindings_scale', check_recursion_bindings()),
]
assert len(results) == 10 and all(v is True for _, v in results)
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
gen_del_tmp_drops_local=true
gen_del_param_still_holds=true
exc_traceback_holds_frame_two=true
exc_tb_frame_code_name=true
exc_with_traceback_none_keeps_summary=true
exc_nested_chain_depth_four=true
exc_string_summary_no_frame=true
yield_from_delegates_ref_and_close=true
del_generator_ref_releases_frame=true
recursion_frame_bindings_scale=true
```

前两行 `gen_del_tmp_drops_local=true` 与 `gen_del_param_still_holds=true` 放在一起看最有冲击力，它们纠正了“在生成器里 `del tmp` 就一定能释放大对象”这种过度简化的建议。第一个生成器 `g_del_local` 无参数、从模块全局读 `g_del_obj` 赋给局部 `tmp`：推进到第一个 `yield` 时帧里只有 `tmp` 一个局部绑定，所以 `at_y1 - gb == 1`；再 `next` 一次执行 `del tmp` 后停在第二个 `yield`，帧里已经没有任何名字绑定到该对象，于是 `at_y2 == gb` 立即成立。第二个生成器 `g_del_param(obj)` 把对象作为形参传进来，帧里从一开始就同时有参数 `obj` 和别名 `tmp` 两个绑定，所以第一个 `yield` 处是 `p_y1 - gbp == 2`；执行 `del tmp` 后到第二个 `yield` 处只减掉了别名那份，参数 `obj` 还稳稳绑在帧上，实测 `p_y2 - gbp == 1`，直到 `.close()` 后帧销毁才回到 `gbp`。结论非常明确：想靠 `del` 在 `yield` 之间释放引用，必须数清帧里到底绑了哪些名字，参数别名没删干净就还会留着一份。

接下来三行 `exc_traceback_holds_frame_two=true`、`exc_tb_frame_code_name=true`、`exc_with_traceback_none_keeps_summary=true` 把异常持有链拆到对象层级。内部函数 `inner(o2)` 里 `keep_me = o2` 使 `inner` 帧有两个局部名指向外部对象；异常在 `inner` 内被捕获并放进外层 `store` 列表后，`inner` 正常返回，但外部读数仍比基线多 2（`held - b0 == 2`），同时 `__traceback__` 非空。脚本读取 `store[0].__traceback__.tb_frame.f_code.co_name` 精确得到字符串 `'inner'`，直接证明链条是“列表 `store` → 异常实例 → `__traceback__` 回溯对象 → `tb_frame` 帧对象 → 帧局部槽位 `o2` 与 `keep_me` → 被测对象”。清理方式有两种：直接 `store.clear()` 删掉异常引用后 `freed == b0`；或者只执行 `store[0] = store[0].with_traceback(None)` 而不清空列表，`after_wt == b0` 就已经成立，同时异常对象还活着、`type` 仍是 `ValueError`、`args[0]` 仍是 `'boom'`。也就是说 `with_traceback(None)` 精准切断了“回溯到帧”的那一环，留下异常本体供日志查询，而不需要连异常摘要一起扔掉。之所以能不用 GC 立刻回落，是因为 Python 编译器在 `except ValueError as e:` 块结束时按语言语义自动执行了隐式 `del e`，帧局部变量里已经不再留着指回异常 `e` 的引用，整条链不存在环。

第 6 到第 8 行 `exc_nested_chain_depth_four=true`、`exc_string_summary_no_frame=true`、`yield_from_delegates_ref_and_close=true` 展示深度与委托场景下的精细账本。嵌套链实验里 `probe_chain` 调用 `mid(p)`（内部绑了 `mk = p`），`mid` 再调用 `leaf(p)`（内部绑了 `lk = p`），异常从 `leaf` 抛出穿过 `mid` 到 `probe_chain` 的 `try` 被捕获存入 `store`。用 `while cur is not None` 遍历 `__traceback__` 并数节点数得到 `cnt == 3`（三个帧的回溯节点都在链上），但引用计数只净增 4（`held - b0 == 4`）而不是 6。关键在于 `probe_chain` 这一帧本身还在执行，它的形参 `o` 在记基线 `b0` 时就已经绑定了 `o`，所以它的局部槽位对差值贡献是零；真正多出来的只有已经退出栈的 `mid` 帧两个绑定加 `leaf` 帧两个绑定。算清这笔账后再 `store.clear()`，读数精确回到 `b0`。相对地，若 `inner` 捕获异常时只往 `store` 里存 `(type(e).__name__, str(e))` 元组 `('ValueError', 'plain_summary')`，完全不保存异常实例，那么函数返回后 `held == b0` 当场成立，连清理都不需要。`yield from` 委托测试则显示外层 `outer_gen` 用 `yield from sub_gen()` 转发时，子生成器帧里的 `s_tmp` 贡献 `+1` 而外层委托帧并不额外多绑一份 `sub_obj`（`mid - gb == 1`），对外层生成器调 `.close()` 会把关闭动作传递给子生成器，最终 `after_close == gb`。

最后两行 `del_generator_ref_releases_frame=true` 与 `recursion_frame_bindings_scale=true` 补齐对象释放与栈帧深度的边界。`del_generator_ref_releases_frame` 在一个函数里创建局部列表 `obj`，启动一个只绑定局部 `t` 的生成器 `g` 并推进到 `yield`，确认 `during - base == 1` 后直接 `del g` 而不调用 `g.close()`：由于 `g` 是生成器对象的最后一个强引用（生成器局部变量 `t` 指向的是 `obj` 而不是生成器自己，没有自引用环），`del g` 让生成器对象引用计数归零，CPython 立即析构生成器并清理帧，`after_del == base` 为真。这解释了“消费方提前 `break` 后只要不再持有生成器变量也能释放”的原因，同时也反过来提醒：只要把生成器赋给长寿命变量存着，`del` 临时名就断不掉它。最后的递归测试 `rec(k, target)` 每层同时绑定形参 `target` 和局部别名 `hold`，从 `k = 4` 递归到 `k = 1` 时调用栈上有 4 个活着的 `rec` 帧，共 4 × 2 = 8 个绑定指向 `fresh`，实测 `inside - outside_base == 8`，而递归全部返回后 `after_ret == outside_base`。把生成器、递归和异常回溯放在一起看，底层其实是同一条规则：只要执行帧或保存下来的帧对象还活着，帧里的每一个名字绑定就都是一份实打实的强引用。

## 注意事项与适用边界

- `sys.getrefcount` 是 CPython 特有实现细节，脚本应先断言 `sys.implementation.name == 'cpython'`；PyPy 等运行时缓存策略不同，不能照搬差值断言。
- 测试对象务必每次新建（如空列表或新类实例），不要用 `None`、小整数或字面量短字符串测精确增量，驻留与永生对象的引用计数不遵循普通差值直觉。
- 生成器 `.close()`、自然耗尽、`del` 局部名与清空异常列表的立即释放都建立在非循环引用前提上；本篇刻意不调 `gc.collect()` 以证明纯引用计数即时生效。
- 生产代码不要长期缓存完整异常实例或大生成器对象；记录错误优先保存类型名与字符串摘要，确需保留异常实例时可用 `with_traceback(None)` 断开帧引用。

