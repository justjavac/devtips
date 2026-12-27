---
title: Python date 序数边界、combine 时区三态与日期算术截断陷阱
slug: python-date-ordinal-combine-arithmetic-bounds
summary: date 序数上下界报错文案不同，加 timedelta 只取整天数，combine 显式传 None 会剥掉时区
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-05'
publishedAt: '2026-08-05'
tags:
- python
- datetime
- stdlib
- date
---

这篇聚焦 datetime 标准库里 date 类型的公历序数换算、date 与 datetime 及 timedelta 混合运算的精确返回规则、越界异常类型，以及 datetime.combine 处理 tzinfo 的三态语义和 date 与其子类 datetime 之间相等性、哈希与排序断裂的问题，所有数值与报错文案都在 Python 3.13.10 Windows 实机逐条断言通过。

日常业务里处理日期看似只有加减天数，实际坑点密集分布在类型边界上。比如 `date.fromordinal` 传入超出上界 1 的序数 3652060 时，抛出的虽然是 ValueError，但消息文本是 year 10000 is out of range，与传入 0 时的 ordinal must be >= 1 完全不同，统一按一句文案匹配错误的代码会直接漏判。更隐蔽的是布尔值 `True` 因为继承自 `int` 且数值等于 1，传给 `date.fromordinal` 不会触发类型检查异常，而是静默返回公元 1 年 1 月 1 日，把上游标志位错误放大成合法日期继续流入下游报表与对账系统。

算术运算的坑则集中在「精度静默截断」与「异常类型分裂」两处。`date + timedelta` 在 CPython 实现里只读取 timedelta 的 days 字段，完全忽略 hours、minutes、seconds 与 microseconds：把 1 天 23 小时 59 分的时长加给 1 月 1 日，结果只到 1 月 2 日而不是接近月底，只加 23 小时更是原地不动。而在边界外推时，`date.max` 加一天或 `date.min` 减一天抛的是 OverflowError 且消息为 date value out of range，它和 ValueError 在继承树上互不隶属，只捕获 ValueError 的兜底函数根本接不住它。同样反直觉的是 `date` 与它的子类 `datetime` 明明 `isinstance` 为真，双向相减却都抛 TypeError。

组合日期与时间时的 `datetime.combine` 是三态而不是两态开关：省略 `tzinfo` 参数时继承第二参 `time` 自带的时区，显式把 `tzinfo` 传为 None 时反而强制剥成无时区对象，显式传一个时区对象时则直接贴标签覆盖而不换算墙上时钟。把封装函数默认参数写成 tzinfo=None 再原样透传给 `combine`，会让「没传就继承」的预期彻底落空。本篇还会用沙盒实测展示把同一天的 `date` 与午夜 `datetime` 放进同一个 `set` 时，因为相等与哈希双双不成立而保留两条重复记录，以及纯外推格里高利历下 1582 年 10 月标签步进的真实天数关系。

## 操作与核心参数

下面这段纯内存核心代码不依赖 `__file__`，在任意临时工作目录用 python -X utf8 -c 即可执行，不读写文件也不留垃圾。代码分四组演示：先打印最小最大序数、Unix 纪元锚点序数与 `fromordinal` 在 0、越界值和布尔值上的返回或报错；再对比 1582 年 10 月 4 日到 15 日的标签差与加 1 天步进，演示带 23 小时 59 分尾数的 `timedelta` 只按整天数推进日期；随后展示 `combine` 省略时区、显式固定偏移时区与显式传 None 三种 `isoformat()` 结果；最后打印上界越界异常与混合 `set` 大小。

所有输出均为固定可打印 ASCII 文本，跨多次执行逐字节一致，报错经辅助函数整理成 类型名加消息 的单行文本，不把堆栈打到 stderr，退出码保持 0。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import datetime as dt


def err_name(fn):
    try:
        fn()
        return 'NO_ERROR'
    except Exception as e:
        return type(e).__name__ + ': ' + str(e)


d_epoch = dt.date(1970, 1, 1)
lines = []
lines.append('min_ordinal=' + str(dt.date.min.toordinal()))
lines.append('max_ordinal=' + str(dt.date.max.toordinal()))
lines.append('epoch_ordinal=' + str(d_epoch.toordinal()))
lines.append('from_ordinal_min=' + dt.date.fromordinal(1).isoformat())
lines.append('from_ordinal_0=' + err_name(lambda: dt.date.fromordinal(0)))
lines.append('from_ordinal_over=' + err_name(lambda: dt.date.fromordinal(3652060)))
lines.append('from_ordinal_bool=' + repr(dt.date.fromordinal(True)))
d4 = dt.date(1582, 10, 4)
lines.append('oct4_to_oct15_days=' + str((dt.date(1582, 10, 15) - d4).days))
lines.append('oct4_plus_1day=' + (d4 + dt.timedelta(days=1)).isoformat())
td = dt.timedelta(days=1, hours=23, minutes=59)
lines.append('add_47h59m_to_jan1=' + (dt.date(2024, 1, 1) + td).isoformat())
lines.append('add_23h_to_jan1=' + (dt.date(2024, 1, 1) + dt.timedelta(hours=23)).isoformat())
lines.append('max_plus_1day=' + err_name(lambda: dt.date.max + dt.timedelta(days=1)))
d0 = dt.date(2024, 5, 6)
t_utc = dt.time(7, 8, 9, 123456, tzinfo=dt.timezone.utc)
tz8 = dt.timezone(dt.timedelta(hours=8))
lines.append('combine_omit=' + dt.datetime.combine(d0, t_utc).isoformat())
lines.append('combine_tz8=' + dt.datetime.combine(d0, t_utc, tzinfo=tz8).isoformat())
lines.append('combine_none=' + dt.datetime.combine(d0, t_utc, tzinfo=None).isoformat())
s = {d0, dt.datetime(2024, 5, 6, 0, 0)}
lines.append('mixed_set_len=' + str(len(s)))
lines.append('weekday_mon_sun=' + str(dt.date(2024, 1, 1).weekday()) + ',' + str(dt.date(2024, 1, 7).weekday()))
sys.stdout.write('\n'.join(lines) + '\n')
```

| 实测边界与踩坑点 | 正常契约与默认值 | 实测边界与踩坑点 |
|---|---|---|
| `date.min.toordinal()` 与 `date.max.toordinal()` | 分别返回 1 和 3652059，公历序数从公元 1 年 1 月 1 日起算 | date.max 与 date.min 相减得 days 为 3652058 的 timedelta |
| `date.fromordinal(n)` | 接收整数序数并还原为对应 date，支持闰日与跨世纪往返 | 0 报 ValueError 称 ordinal must be >= 1，3652060 报 year 10000 is out of range |
| `date + timedelta` 或 `timedelta + date` | 返回新的 date，支持交换加法，天数按 timedelta.days 取整 | 忽略小时分秒微秒：1 天 23 小时 59 分加给 1 月 1 日只得到 1 月 2 日 |
| `timedelta - date` 与 `date + int` | 均不受支持，直接抛 TypeError 指明操作数类型名 | 不能用整数直接加减天数，必须先包成 timedelta(days=n) |
| `date - date` 与 `date - datetime` | 两个纯 date 相减返回 timedelta；与 datetime 双向相减都抛 TypeError | 先把 datetime 转成 `.date()` 再相减，或统一用 combine 补齐到同一类型 |
| `date.max + timedelta(days=1)` | 超出 9999-12-31 上界时抛 OverflowError | 消息精确为 date value out of range，不是 ValueError |
| `datetime.combine(d, t[, tzinfo])` | 省略 tzinfo 继承 time 的 tzinfo；显式给 tzinfo 对象则覆盖 | 显式传 None 强制得到 naive datetime，与省略参数语义相反 |
| `d.weekday()` 与 `d.isoweekday()` | 实例方法分别返回 0 到 6（周一为 0）与 1 到 7（周一为 1） | 两套编号恒相差 1，对接 Excel 或 ISO 序号时先用 isoweekday 对齐 |

## 对账平台跨系统日期锚点与混合来源去重

想象一个接入多套外部系统的日终对账任务：一套老系统只传「从公元 1 年起的序数整数」，一套系统传带时区的 `datetime`，还有一套只传 `date`，中间经过一层内部封装函数把日期与截断后的时间拼成带时区的 `datetime` 再入仓。最容易出问题的地方是各层各自做了「看起来等价」的假设：上游以为时区在透传时会被保留，中间层以为加 1 天 23 小时的时长能把日期推到后天，清洗层则把 `date` 和午夜 `datetime` 直接丢进 `set` 去重。结果到了对账日，同一笔业务出现两条记录，或者带时区时间被悄悄剥成无时区时间。

第一步先做入口类型清洗。所有序数入参先过一道显式校验：类型必须是精确的 `int`（用 `type(x) is int` 或同时排除 `isinstance(x, bool)`），拒绝浮点、字符串与布尔标志位，再调用 `date.fromordinal`。捕获异常时不要只写一句笼统的 `except Exception` 了事，而是区分 ValueError 与 TypeError 并记录实际 `str(e)` 分类——下界 0 报 ordinal must be >= 1，上界 3652060 报 year 10000 is out of range，运维看到消息就能立刻判断是基准偏移错了一格还是数据年份溢出了四位年份上限。若业务锚点是 Unix 纪元，记住 1970-01-01 对应序数 719163，其它系统若把 1970-01-01 当第 0 天，两者换算要加 719163 而不是加 719164。实测锚点关系还可以顺手推出一组好用的零基边界：序数减 1 后 1970-01-01 对应 719162，而外部零基天数 n 的有效区间是从 -719162（对应序数 1，即 0001-01-01）到 2932896（对应序数 3652059，即 9999-12-31）。用公式 `date.fromordinal(719163 + n)` 还原之前，先算 `o = 719163 + n` 并在纯整数域判断 `1 <= o <= 3652059`，既能把越界拦截在构造之前，又能保留原始整数 n 方便日志回溯；注意 n 本身若来自 JSON 解析，也要先确认它不是被解析成了浮点数或布尔值。

第二步统一时间类型后再做加减与拼接。收到 `datetime` 先显式调 `.date()` 落到纯 `date`，不要让 `date - datetime` 在半路抛 TypeError；做天数偏移时把偏移量先规整成整数天数（例如业务明确规定向下取整天数再构造 `timedelta(days=...)`），不要把带 23 小时余量的 `timedelta` 直接喂给 `date` 然后以为时分秒参与了比较。需要跨 9999-12-31 边界的安全滑动窗口时，封装一个同时捕获 `(ValueError, OverflowError)` 的加法函数，越界时返回明确的空值或错误码，让调用方走补偿分支。

第三步拼接 `date` 与带时区的 `time` 时，把「是否传入时区」用哨兵对象区分开，不要拿 None 当 `tzinfo` 的默认占位值。例如定义模块级 `_UNSET = object()`，让封装参数的 `tzinfo` 默认值等于 `_UNSET`：只有调用方显式传值时才把 `tzinfo` 关键字传给 `datetime.combine`，未传时直接调用两参形式让 `time` 自带的 UTC 时区自然继承。入仓去重前统一把 `datetime` 归一成 `.date()` 或把纯 `date` 统一转成固定时刻的 `datetime`，不要混装后直接依赖 `set` 长度。按这套流程改造后，本机沙盒里混合集合从 2 个元素收敛为 1 个，`combine` 默认继承与显式剥离三条路径的输出也都与预期逐字一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import datetime as dt


def catch_exc(fn):
    try:
        return ('OK', fn())
    except Exception as e:
        return (type(e).__name__, str(e))


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_ordinal_bounds_epoch_match():
    return (
        dt.date.min.toordinal() == 1
        and dt.date.max.toordinal() == 3652059
        and dt.date(1970, 1, 1).toordinal() == 719163
        and dt.date(1, 1, 1).toordinal() == 1
        and dt.date.fromordinal(1).isoformat() == '0001-01-01'
        and dt.date.fromordinal(3652059).isoformat() == '9999-12-31'
        and dt.date.fromordinal(dt.date(2024, 2, 29).toordinal()) == dt.date(2024, 2, 29)
        and dt.date.min.isoformat() == '0001-01-01'
        and dt.date.max.isoformat() == '9999-12-31'
        and repr(dt.date.resolution) == 'datetime.timedelta(days=1)'
    )


def c_fromordinal_bounds_msg_split():
    lo = catch_exc(lambda: dt.date.fromordinal(0))
    hi = catch_exc(lambda: dt.date.fromordinal(3652060))
    fl = catch_exc(lambda: dt.date.fromordinal(1.5))
    return (
        lo == ('ValueError', 'ordinal must be >= 1')
        and hi == ('ValueError', 'year 10000 is out of range')
        and fl == ('TypeError', "'float' object cannot be interpreted as an integer")
        and lo != hi
    )


def c_fromordinal_bool_coercion():
    r = catch_exc(lambda: dt.date.fromordinal(True))
    return (
        r == ('OK', dt.date(1, 1, 1))
        and repr(dt.date.fromordinal(True)) == 'datetime.date(1, 1, 1)'
        and isinstance(True, int)
        and isinstance(True, bool)
        and dt.date.fromordinal(True).toordinal() == int(True)
    )


def c_proleptic_oct_step_continuous():
    d4 = dt.date(1582, 10, 4)
    d15 = dt.date(1582, 10, 15)
    return (
        (d15 - d4).days == 11
        and (d4 + dt.timedelta(days=1)).isoformat() == '1582-10-05'
        and dt.date.fromordinal(d4.toordinal() + 1).isoformat() == '1582-10-05'
        and d4.toordinal() + 1 == dt.date(1582, 10, 5).toordinal()
    )


def c_sub_leap_and_span_days():
    diff_leap = dt.date(2024, 3, 1) - dt.date(2024, 2, 28)
    diff_flat = dt.date(2023, 3, 1) - dt.date(2023, 2, 28)
    return (
        type(diff_leap) is dt.timedelta
        and diff_leap.days == 2
        and diff_flat.days == 1
        and (dt.date.max - dt.date.min).days == 3652058
        and (dt.date.max - dt.date.min) == dt.timedelta(days=3652058)
    )


def c_timedelta_subday_truncated():
    td = dt.timedelta(days=1, hours=23, minutes=59)
    return (
        td.days == 1
        and int(td.total_seconds()) == 172740
        and (dt.date(2024, 1, 1) + td).isoformat() == '2024-01-02'
        and (dt.date(2024, 1, 1) + dt.timedelta(hours=23)).isoformat() == '2024-01-01'
    )


def c_timedelta_operand_order_rules():
    radd = (dt.timedelta(days=5) + dt.date(2024, 1, 1)).isoformat() == '2024-01-06'
    rsub = catch_exc(lambda: dt.timedelta(days=5) - dt.date(2024, 1, 1))
    addi = catch_exc(lambda: dt.date(2024, 1, 1) + 1)
    return (
        radd
        and rsub == ('TypeError', "unsupported operand type(s) for -: 'datetime.timedelta' and 'datetime.date'")
        and addi[0] == 'TypeError'
        and "'datetime.date' and 'int'" in addi[1]
    )


def c_date_datetime_sub_rejected():
    s1 = catch_exc(lambda: dt.date(2024, 1, 1) - dt.datetime(2024, 1, 1))
    s2 = catch_exc(lambda: dt.datetime(2024, 1, 1) - dt.date(2024, 1, 1))
    fixed = (dt.datetime(2024, 1, 2, 15, 30).date() - dt.date(2024, 1, 1)).days
    return (
        s1 == ('TypeError', "unsupported operand type(s) for -: 'datetime.date' and 'datetime.datetime'")
        and s2 == ('TypeError', "unsupported operand type(s) for -: 'datetime.datetime' and 'datetime.date'")
        and fixed == 1
    )


def c_overflow_sibling_of_valueerror():
    hi = catch_exc(lambda: dt.date.max + dt.timedelta(days=1))
    lo = catch_exc(lambda: dt.date.min - dt.timedelta(days=1))
    ve_only_caught = True
    try:
        dt.date.max + dt.timedelta(days=1)
    except ValueError:
        ve_only_caught = True
    except OverflowError:
        ve_only_caught = False
    return (
        hi == ('OverflowError', 'date value out of range')
        and lo == ('OverflowError', 'date value out of range')
        and ve_only_caught is False
        and not issubclass(OverflowError, ValueError)
    )


def c_weekday_isoweekday_offset_one():
    mon = dt.date(2024, 1, 1)
    sun = dt.date(2024, 1, 7)
    seq_ok = all(
        (mon + dt.timedelta(days=i)).isoweekday() == (mon + dt.timedelta(days=i)).weekday() + 1
        for i in range(14)
    )
    return (
        mon.weekday() == 0
        and sun.weekday() == 6
        and mon.isoweekday() == 1
        and sun.isoweekday() == 7
        and seq_ok
    )


results = [
    ('ordinal_bounds_epoch_match', run_check(c_ordinal_bounds_epoch_match)),
    ('fromordinal_bounds_msg_split', run_check(c_fromordinal_bounds_msg_split)),
    ('fromordinal_bool_coercion', run_check(c_fromordinal_bool_coercion)),
    ('proleptic_oct_step_continuous', run_check(c_proleptic_oct_step_continuous)),
    ('sub_leap_and_span_days', run_check(c_sub_leap_and_span_days)),
    ('timedelta_subday_truncated', run_check(c_timedelta_subday_truncated)),
    ('timedelta_operand_order_rules', run_check(c_timedelta_operand_order_rules)),
    ('date_datetime_sub_rejected', run_check(c_date_datetime_sub_rejected)),
    ('overflow_sibling_of_valueerror', run_check(c_overflow_sibling_of_valueerror)),
    ('weekday_isoweekday_offset_one', run_check(c_weekday_isoweekday_offset_one)),
]
failed = [k for k, v in results if v is not True]
assert not failed and len(results) == 10 and len({k for k, _ in results}) == 10, failed
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ordinal_bounds_epoch_match=true
fromordinal_bounds_msg_split=true
fromordinal_bool_coercion=true
proleptic_oct_step_continuous=true
sub_leap_and_span_days=true
timedelta_subday_truncated=true
timedelta_operand_order_rules=true
date_datetime_sub_rejected=true
overflow_sibling_of_valueerror=true
weekday_isoweekday_offset_one=true
```

![Python date 序数边界、combine 时区三态与日期算术截断陷阱 终端实测输出截图](/images/python-date-ordinal-combine-arithmetic-bounds-output.png)

basic 脚本一共十项断言。`ordinal_bounds_epoch_match=true` 验证 `date.min.toordinal()` 精确等于 1、`date.max.toordinal()` 等于 3652059，1970-01-01 序数为 719163，`fromordinal(1)` 与 `fromordinal(3652059)` 还原为 0001-01-01 与 9999-12-31；闰日 2024-02-29 往返相等，`date.resolution` 的 repr 为 datetime.timedelta(days=1)。`fromordinal_bounds_msg_split=true` 钉死三种非法输入分叉：序数 0 抛 ValueError 且消息为 ordinal must be >= 1，3652060 同样抛 ValueError 但消息是 year 10000 is out of range，浮点 1.5 则抛 TypeError，消息为 float object cannot be interpreted as an integer（类型名带单引号）。下界按序数文案报错、上界按年份文案报错，差异一目了然。`fromordinal_bool_coercion=true` 演示最危险的一点：`date.fromordinal(True)` 不抛错而返回 datetime.date(1, 1, 1)，因为 `bool` 是 `int` 子类且值为 1；同理 `False` 会落入序数 0 的 ValueError。

`proleptic_oct_step_continuous=true` 澄清历史改历与外推历法的差异。Python 的 `date` 采用连续外推格里高利历，不模拟 1582 年 10 月删去 10 天的断层：实测 `date(1582, 10, 15) - date(1582, 10, 4)` 的 days 是 11，因为这两个公历标签在日历网格上本就相隔 11 格；而给 10 月 4 日加 `timedelta(days=1)` 或把序数加 1 再 `fromordinal`，得到的都是 1582-10-05，之后每个标签连续占用序数。把「标签步进一天时序数恒加 1」与「两个具体标签的网格天数差」分开，就不会误写成「4 日加 1 天到 15 日」或「只差 1 天」。

中间四项覆盖算术类型矩阵。`sub_leap_and_span_days=true` 确认纯 `date` 相减类型精确为 `timedelta`：2024 年 2 月 28 日到 3 月 1 日跨闰日差 2 天，2023 年同区间差 1 天，`date.max - date.min` 的 days 为 3652058。`timedelta_subday_truncated=true` 是最实用的警告：`timedelta(days=1, hours=23, minutes=59)` 的 `.days` 为 1，`int(td.total_seconds())` 为 172740，加给 2024-01-01 却只得到 2024-01-02；加 `timedelta(hours=23)` 时 `.days` 为 0，结果仍是 2024-01-01。CPython 的 date 加法只读 `timedelta` 的 days 字段，不考虑时分秒进位。`timedelta_operand_order_rules=true` 验证只有加法交换成立：`timedelta(days=5) + date(2024, 1, 1)` 经 `__radd__` 得 2024-01-06，反向相减抛 TypeError（消息含 datetime.timedelta and datetime.date），`date + 1` 也抛 TypeError 并含 datetime.date and int。`date_datetime_sub_rejected=true` 证明子类身份救不了减法：`date - datetime` 与 `datetime - date` 双向都抛 TypeError；先对 `datetime(2024, 1, 2, 15, 30)` 取 `.date()` 再相减，立刻恢复正常并差 1 天。

最后两项看异常族与星期编号。`overflow_sibling_of_valueerror=true` 同时测 `date.max + timedelta(days=1)` 与 `date.min - timedelta(days=1)`，都抛 OverflowError 且消息为 date value out of range，`issubclass(OverflowError, ValueError)` 为 False；脚本里只用 `except ValueError` 捕获上界溢出时，OverflowError 直接穿透到外层被辅助函数接住，说明只兜 ValueError 必漏越界。`weekday_isoweekday_offset_one=true` 检查实例方法：2024-01-01（周一）的 `weekday()` 为 0、`isoweekday()` 为 1，2024-01-07（周日）分别为 6 和 7，连续 14 天恒满足 ISO 序号比 `weekday` 序号大 1。

## 常见报错与排查对照

下面把本篇实测中出现的高频报错与反直觉现象整理成对照表，覆盖异常类型、精确文案、触发条件与立即可落地的处理写法，便于在日志检索与代码评审时快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: ordinal must be >= 1 | 向 fromordinal 传入了 0、负数，或把布尔 False 当序数传入 | 检查序数范围在 1 到 3652059 之间，并用 type(x) is int 排除布尔值 |
| ValueError: year 10000 is out of range | 向 fromordinal 传入了 3652060 或更大的序数 | 单独匹配上界文案或直接用大于 3652059 的前置范围判断，勿与下界共用文案断言 |
| `TypeError: 'float' object cannot be interpreted as an integer` | 序数参数传入了 1.5 等浮点值而非整数 | 先显式确认业务取整规则后用 int 转换并做范围校验，拒绝隐式截断未定义输入 |
| date + timedelta 结果少算小时或原地不动 | 传入的 timedelta 带有 hours、minutes 等不足一天的零头被忽略 | 先决定业务上的取整规则，显式构造只含 days 的 timedelta(days=n) 再加到日期上 |
| OverflowError: date value out of range | 对 date.max 再加正天数，或对 date.min 再减负天数 | 同时捕获 (ValueError, OverflowError)，或提前用 toordinal 比较上下界序数 |
| TypeError: date and datetime 不支持减法或小于比较 | 把 date 子类 datetime 与 date 混在同一个算式或排序比较里 | 统一先调 `.date()` 转成纯 date，或统一转成同类型 datetime 后再计算 |
| set 去重后同一天的 date 与午夜 datetime 同时存在 | 两者 `==` 为 False 且哈希值不同，即使时刻都指零点也不相等 | 入集合前统一用 isinstance(x, datetime) 判断并调 `.date()` 归一类型 |
| combine 结果丢失 time 自带的时区变 naive | 封装函数默认参数写了 tzinfo=None 并无条件透传给 combine | 默认参数改用模块级哨兵对象，未传参时不传 tzinfo 关键字让 combine 继承 |

## 进阶：combine 时区三态与日期子类契约实测

进阶脚本把视角推进到类型组合与对象身份层面，集中验证两组在生产代码里最难靠肉眼 review 发现的问题：一组是 `datetime.combine` 对省略参数、显式时区对象、显式 None 以及首参传入 `datetime` 子类时的真实取值逻辑，并现场对比「None 默认参数透传」与「哨兵默认参数封装」两种写法的输出差异；另一组是 `date` 与 `datetime` 在继承、相等、哈希、大小比较和集合去重上的契约断裂，外加安全滑动日期窗口的防御式封装。全部十组检查都在纯内存中完成。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import datetime as dt

_UNSET = object()


def catch_exc(fn):
    try:
        return ('OK', fn())
    except Exception as e:
        return (type(e).__name__, str(e))


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def combine_wrap(d, t, tzinfo=_UNSET):
    if tzinfo is _UNSET:
        return dt.datetime.combine(d, t)
    return dt.datetime.combine(d, t, tzinfo=tzinfo)


def combine_default_none(d, t, tzinfo=None):
    return dt.datetime.combine(d, t, tzinfo=tzinfo)


def strict_add_days(d, n):
    if type(n) is not int:
        return None
    try:
        return d + dt.timedelta(days=n)
    except (ValueError, OverflowError):
        return None


D0 = dt.date(2024, 5, 6)
T_UTC = dt.time(7, 8, 9, 123456, tzinfo=dt.timezone.utc)
TZ8 = dt.timezone(dt.timedelta(hours=8))


def c_combine_omit_inherits_timetz():
    c1 = dt.datetime.combine(D0, T_UTC)
    return (
        c1.isoformat() == '2024-05-06T07:08:09.123456+00:00'
        and c1.tzinfo is dt.timezone.utc
        and c1.microsecond == 123456
    )


def c_combine_explicit_tz_label_only():
    c2 = dt.datetime.combine(D0, T_UTC, tzinfo=TZ8)
    return (
        c2.isoformat() == '2024-05-06T07:08:09.123456+08:00'
        and c2.tzinfo is TZ8
        and (c2.hour, c2.minute, c2.second, c2.microsecond) == (7, 8, 9, 123456)
        and (c2.day, c2.month, c2.year) == (6, 5, 2024)
    )


def c_combine_explicit_none_strips_tz():
    c3 = dt.datetime.combine(D0, T_UTC, tzinfo=None)
    return (
        c3.isoformat() == '2024-05-06T07:08:09.123456'
        and c3.tzinfo is None
        and c3.utcoffset() is None
    )


def c_combine_wrapper_sentinel_fix():
    naive_bad = combine_default_none(D0, T_UTC)
    inherit_ok = combine_wrap(D0, T_UTC)
    strip_ok = combine_wrap(D0, T_UTC, tzinfo=None)
    override_ok = combine_wrap(D0, T_UTC, tzinfo=TZ8)
    return (
        naive_bad.tzinfo is None
        and inherit_ok.tzinfo is dt.timezone.utc
        and strip_ok.tzinfo is None
        and override_ok.tzinfo is TZ8
        and inherit_ok.microsecond == 123456
    )


def c_combine_dt_first_drops_time_tz():
    dt_utc = dt.datetime(2020, 1, 2, 3, 4, 5, tzinfo=dt.timezone.utc)
    c4 = dt.datetime.combine(dt_utc, dt.time(6, 7))
    c5 = dt.datetime.combine(dt_utc, dt.time(6, 7, tzinfo=TZ8), tzinfo=None)
    return (
        c4.isoformat() == '2020-01-02T06:07:00'
        and c4.tzinfo is None
        and c5.isoformat() == '2020-01-02T06:07:00'
        and c5.tzinfo is None
    )


def c_date_dt_subclass_inequal():
    d = dt.date(2024, 5, 6)
    midnight = dt.datetime(2024, 5, 6, 0, 0)
    return (
        isinstance(midnight, dt.date)
        and issubclass(dt.datetime, dt.date)
        and (d == midnight) is False
        and (midnight == d) is False
        and (d != midnight) is True
        and isinstance(midnight, dt.datetime)
    )


def c_mixed_ordering_typeerrors():
    d = dt.date(2024, 5, 6)
    lt = catch_exc(lambda: d < dt.datetime(2024, 5, 6, 1, 0))
    le = catch_exc(lambda: d <= dt.datetime(2024, 5, 6))
    gt = catch_exc(lambda: d > dt.datetime(2024, 5, 6, 1, 0))
    pure_date_ok = dt.date(2024, 5, 6) < dt.date(2024, 5, 7)
    return (
        lt == ('TypeError', "'<' not supported between instances of 'datetime.date' and 'datetime.datetime'")
        and le == ('TypeError', "'<=' not supported between instances of 'datetime.date' and 'datetime.datetime'")
        and gt[0] == 'TypeError'
        and '>' in gt[1]
        and pure_date_ok
    )


def c_mixed_set_keeps_both_until_norm():
    d = dt.date(2024, 5, 6)
    midnight = dt.datetime(2024, 5, 6, 0, 0)
    s = {d, midnight}
    norm = {x if not isinstance(x, dt.datetime) else x.date() for x in s}
    return (
        hash(d) != hash(midnight)
        and len(s) == 2
        and len(norm) == 1
        and d in s
        and midnight in s
    )


def c_ordinal_week_shift_keeps_dow():
    base = dt.date(2024, 2, 26)
    oks = []
    for k in (-3, -1, 0, 1, 4):
        shifted = dt.date.fromordinal(base.toordinal() + 7 * k)
        oks.append(shifted.weekday() == base.weekday() and shifted.isoweekday() == base.isoweekday())
    roundtrip = dt.date.fromordinal(dt.date.fromordinal(base.toordinal()).toordinal()) == base
    return all(oks) and roundtrip


def c_strict_date_add_guard_catches_both():
    leaked = catch_exc(lambda: strict_add_days(dt.date.max, 1))
    normal = strict_add_days(dt.date(2024, 1, 1), 5)
    near_min = strict_add_days(dt.date.min, -1)
    bool_arg = strict_add_days(dt.date(2024, 1, 1), True)
    str_arg = strict_add_days(dt.date(2024, 1, 1), '5')
    return (
        leaked == ('OK', None)
        and normal == dt.date(2024, 1, 6)
        and near_min is None
        and bool_arg is None
        and str_arg is None
        and strict_add_days(dt.date(2024, 2, 28), 1) == dt.date(2024, 2, 29)
    )


results = [
    ('combine_omit_inherits_timetz', run_check(c_combine_omit_inherits_timetz)),
    ('combine_explicit_tz_label_only', run_check(c_combine_explicit_tz_label_only)),
    ('combine_explicit_none_strips_tz', run_check(c_combine_explicit_none_strips_tz)),
    ('combine_wrapper_sentinel_fix', run_check(c_combine_wrapper_sentinel_fix)),
    ('combine_dt_first_drops_time_tz', run_check(c_combine_dt_first_drops_time_tz)),
    ('date_dt_subclass_inequal', run_check(c_date_dt_subclass_inequal)),
    ('mixed_ordering_typeerrors', run_check(c_mixed_ordering_typeerrors)),
    ('mixed_set_keeps_both_until_norm', run_check(c_mixed_set_keeps_both_until_norm)),
    ('ordinal_week_shift_keeps_dow', run_check(c_ordinal_week_shift_keeps_dow)),
    ('strict_date_add_guard_catches_both', run_check(c_strict_date_add_guard_catches_both)),
]
failed = [k for k, v in results if v is not True]
assert not failed and len(results) == 10 and len({k for k, _ in results}) == 10, failed
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
combine_omit_inherits_timetz=true
combine_explicit_tz_label_only=true
combine_explicit_none_strips_tz=true
combine_wrapper_sentinel_fix=true
combine_dt_first_drops_time_tz=true
date_dt_subclass_inequal=true
mixed_ordering_typeerrors=true
mixed_set_keeps_both_until_norm=true
ordinal_week_shift_keeps_dow=true
strict_date_add_guard_catches_both=true
```

前三项把 `combine` 的 tzinfo 三态拆开。基准数据是 `d0 = date(2024, 5, 6)`、`t_utc`（07:08:09.123456 且时区为 `timezone.utc`）和固定偏移 `tz8`（正 8 小时）。`combine_omit_inherits_timetz=true` 表明两参调用得到 `isoformat()` 为 2024-05-06T07:08:09.123456+00:00 的结果，`.tzinfo is timezone.utc` 为 True，微秒 123456 保留。`combine_explicit_tz_label_only=true` 验证显式把 `tzinfo` 设为 `tz8` 后得到 +08:00 后缀，`.tzinfo is tz8` 为 True，而年月日时分秒微秒原封不动——`combine` 只贴时区标签，不做时刻换算；已有 aware datetime 想换显示时区应走专门换算函数而非拆开重拼。`combine_explicit_none_strips_tz=true` 与第一项相反：显式把 `tzinfo` 传 `None` 时得到无后缀的 2024-05-06T07:08:09.123456，`.tzinfo is None` 为 True。CPython 用私有哨兵区分「未传参」与「传了 None」，所以两条路径语义相反。

第四、五项检验封装场景。`combine_wrapper_sentinel_fix=true` 对比两种封装：默认参数为 None 的 `combine_default_none` 无条件透传 `tzinfo`，调用方省略参数也把带 UTC 的 `time` 剥成 naive；用模块级 `_UNSET = object()` 哨兵的 `combine_wrap` 在省略参数时走两参分支正确继承 `timezone.utc`，显式传 `None` 或 `tz8` 时又能按需剥离或覆盖。默认 None 表「未指定」的习惯在 `combine` 上失效，正因为 None 本身是有效参数值。`combine_dt_first_drops_time_tz=true` 验证首参传 `dt_utc`（2020-01-02 03:04:05 带 UTC）：与 `time(6, 7)` 组合后得到 2020-01-02T06:07:00 且 `.tzinfo is None`；第二参换成带 `tz8` 的 `time` 并显式把 `tzinfo` 传 `None`，结果仍是同一个 naive 字符串。`datetime` 虽是 `date` 子类能通过首参检查，但 `combine` 只取它的年月日，时分秒与首参时区全被忽略。

第六、七、八项拆解子类契约断裂。`date_dt_subclass_inequal=true` 显示 `isinstance` 与 `issubclass` 对 `datetime` 和 `date` 都为 True，但 `date(2024, 5, 6)` 与 `datetime(2024, 5, 6, 0, 0)` 双向 `==` 都是 False，不等判断为 True，哪怕时间恰为午夜零点。`mixed_ordering_typeerrors=true` 验证 `d < datetime(2024, 5, 6, 1, 0)` 抛 TypeError，消息含 not supported between instances of 与两侧类型名；`<=` 和 `>` 同样抛 TypeError，而纯 `date` 之间 `<` 正常为 True，混装列表直接 `sorted()` 会中途报错。`mixed_set_keeps_both_until_norm=true` 展示清洗后果：实测两者哈希值不同，`{d, midnight}` 长度精确为 2；用推导式把 `datetime` 映射成 `.date()` 后再建集合，长度立刻收敛为 1，说明 `set` 完全不会帮你合并这两种对象。

最后两项回到可复用的防御写法。`ordinal_week_shift_keeps_dow=true` 从 2024-02-26 给序数加减 7 的整数倍（含 -21、-7、0、7、28）再 `fromordinal`，`.weekday()` 与 `.isoweekday()` 均与原日期一致，多次往返也相等，因为公历星期严格 7 天循环。`strict_date_add_guard_catches_both=true` 演示 `strict_add_days(d, n)`：先用 `type(n) is not int` 把布尔 `True`、字符串 `5` 等非精确整数挡在门外返回 None，再执行 `d + timedelta(days=n)` 并同时捕获 `(ValueError, OverflowError)`。实测加 5 天得 2024-01-06，2024-02-28 加 1 天到闰日 2024-02-29，`date.max` 加 1 天与 `date.min` 减 1 天都返回 None（OK 包装下的 None），既不漏 OverflowError 也不让布尔值蒙混过关。

## 注意事项与适用边界

- 跨语言或对接外部系统交换序数时，先确认对方纪元起点是否真为公元 1 年 1 月 1 日且含当天为 1：Unix 时间戳按秒换算天数对应的纪元日期序数是 719163，不要与从 0 起算的相对天数直接混用。
- 给 date 做偏移前先把 timedelta 归一成整数天数或显式取 days 字段，并在业务代码里写清对不足一天零头的取舍策略；直接把含小时分钟的 timedelta 加给 date 不会触发任何警告。
- 父链式或区间滑动日期循环要同时防越界与死循环：上界之外抛的是 OverflowError 而非 ValueError，范围过滤与异常捕获都应把 OverflowError 和 ValueError 一起纳入处理。
- 本文时区部分只讨论 combine 的标签贴附与 tzinfo 继承三态，固定偏移对象 timezone(timedelta(hours=8)) 也不做夏令时推导；涉及时刻换算或历史时区偏移查询请使用专门的时区转换流程。

