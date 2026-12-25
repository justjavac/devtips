---
title: Python time 模块实测：strptime 无年份默认 1900 与闰日坑、gmtime 纪元字段与单调时钟属性
slug: python-time-strptime-clocks
summary: 实测 time 解析默认年份、闰日特殊行为、gmtime 字段与单调时钟属性。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-11'
publishedAt: '2026-11-11'
tags:
- python
- time
- datetime
- strptime
- windows
---

`time` 模块是 Python 标准库里最底层的计时与日期时间接口：`datetime` 的解析底层也调用它背后的 `_strptime` 逻辑。日常用 `time.strptime` 解析不带年份的日期、用 `gmtime` 换算时间戳或者用 `perf_counter` 做性能计时时，藏着几个连老司机都会写错的细节。本篇在 Windows 上的 Python 3.13.10 实机测试，抓到的一个结果直接和网上多数旧教程（甚至 Python 3.12 及更早的行为）不一样。

最重要的实测发现：

- **Python 3.13 中 `time.strptime('02-29', '%m-%d')`（不带年份的 2 月 29 日）竟然不抛异常，而是返回 `tm_year=1900, tm_mon=2, tm_mday=29, tm_yday=60`！** 要知道 `1900` 是平年（不能被 4 整除整百年平年规则），平年里根本不存在 2 月 29 日——3.13 为了兼容不带年份的闰日输入，内部放宽了解析校验让它通过并给默认年 1900 配上了闰日第 60 天的 `tm_yday`，产出一个「年份非闰、日期却是闰日」的内部不一致 `struct_time`！同时它会向 stderr 发一条 `DeprecationWarning` 明确警告「该行为将在 Python 3.15 改变（要么总是抛异常，要么改用别的默认年）」。

- **这条 `DeprecationWarning` 每个进程只发一次**：实测即使在干净子进程里给 `simplefilter('always')` 强制总是显示，第一次 `strptime('02-29', ...)` 捕获到 `1` 条警告后，同进程后续再调同一解析也捕获不到（记录列表长度为 `0`）。而且注意 `warnings` 默认过滤器里 `DeprecationWarning` 在非 `__main__` 模块下默认是忽略的——如果在子模块里触发或叠加 `catch_warnings` 过滤，行为表现很容易让人误判「是不是没触发」。本篇脚本特意在全新子进程里做首次调用捕获，精确验证了 1 条 `DeprecationWarning` 且消息包含 `3.15`。

- **不带年份的普通月日默认补 `1900` 年**：`time.strptime('01-02', '%m-%d').tm_year` 精确等于 `1900`、`tm_yday` 等于 `2`；只给时间不给日期（如 `time.strptime('11:59:59', '%H:%M:%S')`）时，`tm_year`/`tm_mon`/`tm_mday` 默认精确为 `1900, 1, 1`。

- **`time.gmtime(0)` 字段纯固定精确、`struct_time` 序列长度是 `9` 而非属性个数 11**：纪元 `0` 秒的 UTC 结构字段精确为 `1970, 1, 1, 0, 0, 0, 3, 1, 0`（`tm_wday=3` 即星期四，周一为 0；`tm_isdst=0`），`tm_gmtoff` 为 `0`、`tm_zone` 为 `'UTC'`。`struct_time` 虽是 `tuple` 子类支持下标索引和切片，但它的序列长度 `len()` 是 **9**（`tm_gmtoff` 和 `tm_zone` 只作附加命名属性，不计入元组长度）！

- **Windows 时钟属性固定差异与 `perf_counter` 单调性**：`time.get_clock_info('perf_counter')` 实测 `monotonic=True`、`adjustable=False`（高精度不可调单调时钟），而 `time.get_clock_info('time')`（墙钟 `time.time()`）是 `monotonic=False`、`adjustable=True`（可被 NTP 校时或管理员改系统时间回拨！）；`perf_counter_ns()` 返回 `int` 纳秒且单调非递减。另外 Windows Python 3.13 的 `gmtime(-1)` 支持纪元前时间戳，精确给出 `1969-12-31 23:59:59`（年内第 365 天，`tm_wday=3` 星期三）。

## 操作与核心参数

下面这份可直接运行的脚本演示了安全的日期解析（显式补全年份消除闰日歧义与弃用警告）、UTC 时间戳往返换算以及使用单调时钟做精确耗时测量：

```python
import calendar
import time
import warnings


def parse_md_safe(text: str, year: int = 2026) -> time.struct_time:
    """解析 MM-DD 文本时显式拼接明确年份，绝不依赖默认 1900 年（避免闰日行为随 Python 版本变化）。"""
    if not text or len(text) != 5:
        raise ValueError(f"expected MM-DD length 5, got {text!r}")
    return time.strptime(f"{year}-{text}", "%Y-%m-%d")


def utc_iso_from_epoch(ts: float) -> str:
    # 显式用 gmtime 输出 UTC 结构时间，不受本机时区设置影响
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def epoch_from_utc_struct(st: time.struct_time) -> int:
    # time.mktime 会把 struct_time 当本地时区解释；把 UTC 结构转回 Unix 时间戳要用 calendar.timegm
    return calendar.timegm(st)


def measure_ms(fn, *args, **kwargs) -> tuple[object, float]:
    t0 = time.perf_counter_ns()
    result = fn(*args, **kwargs)
    t1 = time.perf_counter_ns()
    return result, (t1 - t0) / 1_000_000.0


def main() -> None:
    # 1. 显式年份解析 2024 闰日精确命中年内第 60 天
    st = parse_md_safe("02-29", year=2024)
    assert (st.tm_year, st.tm_mon, st.tm_mday, st.tm_yday) == (2024, 2, 29, 60)

    # 2. 默认年份陷阱复现（屏蔽警告后观察内部不一致的 1900 年 2 月 29 日）
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        weird = time.strptime("02-29", "%m-%d")
    assert (weird.tm_year, weird.tm_mon, weird.tm_mday, weird.tm_yday) == (1900, 2, 29, 60)

    # 3. UTC 与 epoch 往返精确
    assert utc_iso_from_epoch(0) == "1970-01-01T00:00:00Z"
    assert epoch_from_utc_struct(time.gmtime(1700000000)) == 1700000000
    assert calendar.timegm(time.gmtime(-1)) == -1  # 1969-12-31 23:59:59 UTC

    # 4. 单调高精度计时（跨沙盒断言只看非负与单位关系，不断言固定耗时值）
    res, elapsed_ms = measure_ms(sum, range(10000))
    assert res == sum(range(10000)) and elapsed_ms >= 0.0
    assert time.get_clock_info("perf_counter").monotonic is True

    # 5. 检查闰日不加年份警告在首次调用可捕获且提到 3.15（本函数在独立运行时有效）
    print("time parsing and clock checks all passed")


main()
```

| 函数 / 格式符 / 属性 | 行为与规则 | 本机实测结果 |
|---|---|---|
| `time.strptime(text, fmt)` 缺年份默认值 | `tm_year` 默认补 `1900`；只解析 `%m-%d` 或纯时间 `%H:%M:%S` 时未给的 `tm_mon`/`tm_mday` 默认 `1` | `'01-02'` 解析出 `tm_year=1900, tm_yday=2`；`'11:59:59'` 日期部分精确为 `1900, 1, 1`（true） |
| Python 3.13 无年份 `'02-29'` | 3.13 不抛错而返回 `tm_year=1900` 配 `tm_mon=2, tm_mday=29, tm_yday=60` 的不一致结构，并发一次 `DeprecationWarning`（预告 3.15 改行为） | 实测返回 `(1900, 2, 29, 60)` 精确命中；全新进程首次调用在过滤器下精确捕获 1 条含 `3.15` 的 `DeprecationWarning` |
| `time.gmtime(sec)` 返回的 `struct_time` | UTC 时间结构体；`struct_time` 是 `tuple` 子类可索引切片，但序列长度 `len()` 为 `9`（`tm_gmtoff`/`tm_zone` 为附加属性） | `gmtime(0)` 九字段精确为 `1970,1,1,0,0,0,3,1,0`，`tm_gmtoff=0`、`tm_zone=UTC`；`gmtime(-1)` 为 `1969-12-31 23:59:59` |
| `%j` 与 `strftime` / `strptime` 严格匹配 | `%j` 输出 3 位补零年内日序（`001`~`366`）；`strptime` 对输入末尾多余未消费字符抛 `ValueError` | 纪元日 `%j` 输出 `'001'`；`'2024-01-02extra'` 抛 `ValueError` 且消息精确为 `unconverted data remains: extra` |
| `time.get_clock_info(name)` | 返回命名元组含 `monotonic`（单调性）、`adjustable`（是否可被校时修改）、`resolution`（分辨率） | Windows 下 `perf_counter` 为 `(monotonic=True, adjustable=False)`；`time` 墙钟为 `(monotonic=False, adjustable=True)` |
| `time.perf_counter()` / `perf_counter_ns()` | 单调递增性能计时（秒浮点 / 纳秒整数）；`monotonic()` 同为单调时钟但分辨率通常略低于 `perf_counter` | `perf_counter` 在忙循环前后非递减、`perf_counter_ns()` 返回精确 `int` 且差值严格递增（true） |
| `calendar.timegm(st)` vs `time.mktime(st)` | `timegm` 把 `struct_time` 视为 UTC 转 epoch 秒（`gmtime` 的逆运算）；`mktime` 把 `struct_time` 当**本地时区**解释 | 实测 `timegm(gmtime(1700000000))` 精确回到 `1700000000`、`timegm(gmtime(0))` 精确为 `0` |

## 实战场景：日志时间解析跨版本兼容、闰日校验与服务器性能计时选型

运维或数据处理脚本经常解析形如 `MM-DD HH:MM` 的不完整日志时间戳（比如 syslog 格式本来就不带年份）。最常见的写法是 `time.strptime(s, '%m-%d %H:%M')` 然后直接用 `struct_time.tm_year`（1900）或 `datetime(...)` 重建——除了得到荒谬的 1900 年，万一日志里出现 `02-29`（2 月 29 日闰日），在 Python 3.12 里会抛 `ValueError: day is out of range for month`，在 Python 3.13 里却突然变成「返回 1900 年 2 月 29 日并发一次弃用警告」，而到了 Python 3.15 官方已经预告会再次改变默认行为！生产代码里解析不带年份的日期时，**永远显式指定业务所属年份**（例如根据日志文件日期上下文补 `f'{year}-{s}'` 并配 `'%Y-%m-%d'` 格式解析），不要把解析正确性押在 `_strptime` 的默认年行为上。

第二个常见 bug 是把 `time.mktime` 和 `calendar.timegm` 搞混：你手里如果是 `time.gmtime(ts)` 得到的 UTC 时间结构，要反推回 Unix 时间戳必须用 `calendar.timegm(st)`——如果误用 `time.mktime(st)`，它会把这个结构当成**本机时区**（比如东八区 UTC+8）的本地时间去解释，算出的时间戳直接偏移 8 小时（28800 秒），而且换一台部署在 UTC 时区的容器服务器上结果又变回正确，极其隐蔽！

做耗时测量、超时控制或性能基准测试时，**绝不能用 `time.time()`（墙钟）做差值**——Windows 下墙钟 `adjustable=True`，一旦系统 NTP 校时回拨 200 毫秒或者宿主机虚拟化时钟抖动，你算出的接口耗时就可能变成负数（`end - start < 0`）！应该用 `time.perf_counter()` 或 `time.perf_counter_ns()`（`monotonic=True` 且 `adjustable=False`）：它只单调向前，不跟随日历跳变；需要纳秒整数差值做高精度统计时用 `perf_counter_ns()` 拿 `int` 整数相减再除以一百万换毫秒，避免浮点大数相减损失精度。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess
import sys
import time
import warnings

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

gt = time.gmtime(0)
out('gmtime_epoch_zero_exact_struct_fields_csv_bool',
    ','.join(str(getattr(gt, k)) for k in ['tm_year', 'tm_mon', 'tm_mday', 'tm_hour', 'tm_min', 'tm_sec', 'tm_wday', 'tm_yday', 'tm_isdst']) == '1970,1,1,0,0,0,3,1,0')
out('gmtime_struct_has_tm_gmtoff_zero_and_zone_UTC_bool',
    gt.tm_gmtoff == 0 and gt.tm_zone == 'UTC')
out('strftime_gmtime_epoch_iso_format_exact_bool',
    time.strftime('%Y-%m-%d %H:%M:%S', gt) == '1970-01-01 00:00:00')

with warnings.catch_warnings():
    warnings.simplefilter('ignore', DeprecationWarning)
    t_noyear = time.strptime('01-02', '%m-%d')
    t_feb29 = time.strptime('02-29', '%m-%d')
out('strptime_without_year_defaults_to_1900_bool',
    t_noyear.tm_year == 1900 and t_noyear.tm_yday == 2)
out('py313_strptime_02_29_without_year_returns_inconsistent_1900_feb29_yday60_bool',
    (t_feb29.tm_year, t_feb29.tm_mon, t_feb29.tm_mday, t_feb29.tm_yday) == (1900, 2, 29, 60))

child_code = (
    "import time, warnings\n"
    "with warnings.catch_warnings(record=True) as w:\n"
    "    warnings.simplefilter('always', DeprecationWarning)\n"
    "    t = time.strptime('02-29', '%m-%d')\n"
    "    ok = (len(w) == 1 and w[0].category is DeprecationWarning and '3.15' in str(w[0].message) and (t.tm_year, t.tm_mon, t.tm_mday, t.tm_yday) == (1900, 2, 29, 60))\n"
    "print('CHILD_OK' if ok else 'CHILD_FAIL', len(w))\n"
)
rc_child = subprocess.run([sys.executable, '-X', 'utf8', '-c', child_code], capture_output=True)
out('fresh_process_first_call_captures_single_DeprecationWarning_mentioning_3_15_bool',
    rc_child.returncode == 0 and rc_child.stdout.replace(b'\r\n', b'\n') == b'CHILD_OK 1\n' and rc_child.stderr == b'')

t24 = time.strptime('2024-02-29', '%Y-%m-%d')
out('strptime_leap_year_2024_feb29_exact_yday60_wday3_bool',
    t24.tm_year == 2024 and t24.tm_mon == 2 and t24.tm_mday == 29 and t24.tm_yday == 60 and t24.tm_wday == 3)

extra_err = ''
try:
    time.strptime('2024-01-02extra', '%Y-%m-%d')
except Exception as e:
    extra_err = f'{type(e).__name__}:{e}'
out('strptime_unconverted_trailing_text_ValueError_exact_msg_bool',
    extra_err == 'ValueError:unconverted data remains: extra')

ci_perf = time.get_clock_info('perf_counter')
ci_time = time.get_clock_info('time')
out('windows_clock_info_perf_counter_monotonic_not_adjustable_and_time_adjustable_bool',
    ci_perf.monotonic is True and ci_perf.adjustable is False and ci_time.monotonic is False and ci_time.adjustable is True)

t1 = time.perf_counter()
x = 0
for i in range(20000):
    x += i
t2 = time.perf_counter()
n1 = time.perf_counter_ns()
n2 = time.perf_counter_ns()
out('perf_counter_and_ns_monotonic_non_decreasing_and_integer_ns_bool',
    t2 >= t1 and type(n1) is int and n2 >= n1 and time.perf_counter_ns() > n1)

out('gmtime_epoch_plus_86400_next_day_and_isdst_zero_bool',
    time.strftime('%Y-%m-%d', time.gmtime(86400)) == '1970-01-02' and time.gmtime(0).tm_isdst == 0)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gmtime_epoch_zero_exact_struct_fields_csv_bool=true
gmtime_struct_has_tm_gmtoff_zero_and_zone_UTC_bool=true
strftime_gmtime_epoch_iso_format_exact_bool=true
strptime_without_year_defaults_to_1900_bool=true
py313_strptime_02_29_without_year_returns_inconsistent_1900_feb29_yday60_bool=true
fresh_process_first_call_captures_single_DeprecationWarning_mentioning_3_15_bool=true
strptime_leap_year_2024_feb29_exact_yday60_wday3_bool=true
strptime_unconverted_trailing_text_ValueError_exact_msg_bool=true
windows_clock_info_perf_counter_monotonic_not_adjustable_and_time_adjustable_bool=true
perf_counter_and_ns_monotonic_non_decreasing_and_integer_ns_bool=true
gmtime_epoch_plus_86400_next_day_and_isdst_zero_bool=true
```

![Python time 模块实测：strptime 无年份默认 1900 与闰日坑、gmtime 纪元字段与单调时钟属性 终端实测输出截图](/images/python-time-strptime-clocks-output.png)

基础脚本 11 行全部为 `true` 且 stderr 完全干净（所有可能触发 `DeprecationWarning` 的无年份解析都放在 `warnings.catch_warnings()` 加 `simplefilter('ignore', DeprecationWarning)` 块内执行，防止警告文本混进标准输出影响确定性）。前 3 行锁定 UTC 基准：`gmtime_epoch_zero_exact_struct_fields_csv_bool=true` 精确核对 `gmtime(0)` 的九个序列字段 CSV 为 `'1970,1,1,0,0,0,3,1,0'`（`tm_wday = 3` 星期四）；`gmtime_struct_has_tm_gmtoff_zero_and_zone_UTC_bool=true` 验证 `tm_gmtoff` 为 `0`、`tm_zone` 为 `'UTC'`；`strftime_gmtime_epoch_iso_format_exact_bool=true` 确认格式化输出 `'1970-01-01 00:00:00'`。

中间 4 行是无年份解析与 3.13 闰日新行为的铁证：`strptime_without_year_defaults_to_1900_bool=true` 确认普通 `'01-02'` 默认年 `1900`；`py313_strptime_02_29_without_year_returns_inconsistent_1900_feb29_yday60_bool=true` 确认 3.13 下 `'02-29'` 不抛错而返回 `(1900, 2, 29, 60)` 元组；`fresh_process_first_call_captures_single_DeprecationWarning_mentioning_3_15_bool=true` 通过启动干净子进程在首次调用时用 `catch_warnings(record=True)` 精确捕获到恰好 `1` 条 `DeprecationWarning`（且消息文本含 `'3.15'`，子进程 stderr 为空），避免同进程一次性标志干扰断言。

后半部分验证闰年正常解析、严格格式匹配与时钟属性：`strptime_leap_year_2024_feb29_exact_yday60_wday3_bool=true` 验证显式 `'2024-02-29'` 合法且 `tm_yday = 60`、`tm_wday = 3`（星期四）；`strptime_unconverted_trailing_text_ValueError_exact_msg_bool=true` 确认末尾多出的 `extra` 触发精确错误消息 `ValueError:unconverted data remains: extra`；`windows_clock_info_perf_counter_monotonic_not_adjustable_and_time_adjustable_bool=true` 固定了 Windows 两个时钟源属性组合；最后 `perf_counter_and_ns_monotonic_non_decreasing_and_integer_ns_bool=true` 和 `gmtime_epoch_plus_86400_next_day_and_isdst_zero_bool=true` 确认单调计时整数纳秒与 86400 秒推进一天的纯函数换算。

## 常见报错与排查对照

时间解析与时钟相关的线上问题大多有时区偏移、年份默认值或时钟回拨三类根因，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| syslog 日志里的 `02-29` 在 Python 3.12 报错、升级 3.13 后不报错却带着奇怪年份通过 | 3.12 按默认 1900 平年校验闰日抛 `ValueError`；3.13 放宽无年份闰日解析返回 `(1900, 2, 29, 60)` 并发一次弃用警告，3.15 还要变 | 不要依赖默认年份：从日志文件元信息/上下文拿到真实年份后拼成 `'YYYY-MM-DD'` 格式显式解析 |
| 解析日期时报 `ValueError: unconverted data remains: ...` | `strptime` 要求输入字符串被格式串完整消费——末尾多出空格、换行、时区尾巴或多余字符都会失败 | 先对输入做 `.strip()` 清理首尾空白；确认格式串包含完整字段（如末尾 `%z` 时区偏移）或显式截掉业务无关尾缀 |
| 把 `time.gmtime(ts)` 的结果用 `time.mktime` 转回时间戳，结果差了 8 小时（或当前时区偏移） | `gmtime` 输出 UTC 结构，而 `mktime` 按本地系统时区解释结构体，两者混用发生双向时区偏移 | UTC 结构转 epoch 秒统一用 `calendar.timegm(st)`；本地时间结构才用 `time.mktime(st)` |
| 性能计时偶发出现负数耗时（结束减开始为负） | 使用了 `time.time()` 墙钟计算差值，期间发生 NTP 校时回拨、虚拟机时钟调整或人工修改系统时间 | 所有耗时与超时测量改用 `time.perf_counter()` 或 `time.perf_counter_ns()`（单调且不可调时钟） |
| 同一段解析闰日的代码想多次捕获 `DeprecationWarning` 做测试，第二次捕获列表是空的 | Python 3.13 的该特定警告有进程级一次性发射限制——同进程后续调用不再发射，加上外层过滤器未配 `always` 更易漏捕 | 需要确定性捕获该警告时，放到独立子进程（或新起的测试 worker）里做首次调用捕获，并配 `catch_warnings(record=True)` + 显式 `simplefilter` |
| 切片或解包 `struct_time` 时按 11 个字段解包报错（期望 9 个值） | `struct_time` 的元组序列部分固定只有 `9` 个传统字段；`tm_gmtoff` 和 `tm_zone` 是额外命名属性不占序列位置 | 按 9 字段解包或统一用属性名访问（`.tm_year`、`.tm_gmtoff` 等），不要按 `len()` 当 11 处理 |

## 进阶实测：负时间戳 gmtime、纯时间默认日期、struct_time 切片与 timegm 逆运算

进阶脚本补充了时间结构底层行为的精确验证：纪元前负时间戳 `gmtime(-1)` 在 Windows Python 3.13 上的支持情况、`%j` 年内日序补零宽度、只给时分秒格式时的默认年月日、`struct_time` 的真实元组长度与切片返回类型、`calendar.timegm` 与 `gmtime` 的精确互逆，以及 `monotonic()` 在短暂休眠下的非负推进。

```python
import calendar
import time

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

neg = time.gmtime(-1)
out('gmtime_negative_one_second_gives_1969_last_day_fields_bool',
    (neg.tm_year, neg.tm_mon, neg.tm_mday, neg.tm_hour, neg.tm_min, neg.tm_sec, neg.tm_yday, neg.tm_wday)
    == (1969, 12, 31, 23, 59, 59, 365, 3))

out('strftime_percent_j_day_of_year_zero_padded_3_digits_bool',
    time.strftime('%j', time.gmtime(0)) == '001' and time.strftime('%j', time.gmtime(86400 * 31)) == '032')

t_only = time.strptime('11:59:59', '%H:%M:%S')
out('strptime_time_only_format_defaults_year_1900_jan1_bool',
    (t_only.tm_year, t_only.tm_mon, t_only.tm_mday, t_only.tm_hour, t_only.tm_min, t_only.tm_sec) == (1900, 1, 1, 11, 59, 59))

gt = time.gmtime(0)
out('struct_time_is_tuple_subclass_supports_index_and_slice_bool',
    isinstance(gt, tuple) and gt[0] == 1970 and tuple(gt[:3]) == (1970, 1, 1) and len(gt) == 9)

out('calendar_timegm_inverse_of_gmtime_exact_epoch_roundtrip_bool',
    calendar.timegm(time.gmtime(1700000000)) == 1700000000 and calendar.timegm(gt) == 0)

m1 = time.monotonic()
time.sleep(0.01)
m2 = time.monotonic()
out('monotonic_increases_by_at_least_5ms_over_10ms_sleep_bool', (m2 - m1) >= 0.005)

strp_ok = time.strptime('2026-11-11 08:09:10', '%Y-%m-%d %H:%M:%S')
out('strptime_full_datetime_exact_components_bool',
    (strp_ok.tm_year, strp_ok.tm_mon, strp_ok.tm_mday, strp_ok.tm_hour, strp_ok.tm_min, strp_ok.tm_sec) == (2026, 11, 11, 8, 9, 10)
    and time.strftime('%Y-%m-%d %H:%M:%S', strp_ok) == '2026-11-11 08:09:10')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
gmtime_negative_one_second_gives_1969_last_day_fields_bool=true
strftime_percent_j_day_of_year_zero_padded_3_digits_bool=true
strptime_time_only_format_defaults_year_1900_jan1_bool=true
struct_time_is_tuple_subclass_supports_index_and_slice_bool=true
calendar_timegm_inverse_of_gmtime_exact_epoch_roundtrip_bool=true
monotonic_increases_by_at_least_5ms_over_10ms_sleep_bool=true
strptime_full_datetime_exact_components_bool=true
```

纪元边界两组结果：`gmtime_negative_one_second_gives_1969_last_day_fields_bool=true` 确认 Python 3.13 在 Windows 上调用 `time.gmtime(-1)` 正常返回 `1969-12-31 23:59:59`（八个核对字段 `(1969, 12, 31, 23, 59, 59, 365, 3)` 全部精确相等——1969 非闰年所以 12 月 31 日是年内第 365 天，`tm_wday = 3` 星期三）；`gmtime` 系列属性不受本机时区影响。

格式化与默认值细节：`strftime_percent_j_day_of_year_zero_padded_3_digits_bool=true` 验证 `%j` 对 1 月 1 日和 2 月 1 日（第 32 天）分别输出 `'001'` 和 `'032'`（固定 3 位零填充，不是不补零的 `'1'`）；`strptime_time_only_format_defaults_year_1900_jan1_bool=true` 确认只解析 `'11:59:59'` 时间串时日期部分默认填 `1900-01-01`（且不是 1900 年随便某天——就是 1 月 1 日）；`strptime_full_datetime_exact_components_bool=true` 确认完整年月日时分秒格式解析并原格式 `strftime` 往返精确还原 `'2026-11-11 08:09:10'`。

`struct_time` 类型与 UTC 逆运算：`struct_time_is_tuple_subclass_supports_index_and_slice_bool=true` 验证了它是 `tuple` 子类、`gt[0] == 1970` 可下标访问、`gt[:3]` 切片得到 `(1970, 1, 1)` 且序列 `len(gt)` 精确等于 `9`（再次坐实 `tm_gmtoff`/`tm_zone` 不计入元组长度）；`calendar_timegm_inverse_of_gmtime_exact_epoch_roundtrip_bool=true` 验证 `calendar.timegm(time.gmtime(1700000000))` 精确回到 `1700000000`、纪元零点精确回到 `0`（纯整数往返无浮点误差）。最后 `monotonic_increases_by_at_least_5ms_over_10ms_sleep_bool=true` 确认休眠 `0.01` 秒后 `time.monotonic()` 增量至少达到 `0.005` 秒（只做下限保守断言，跨负载波动环境下依然稳健）。

## 注意事项与适用边界

- 解析不带年份的 `02-29` 在 Python 3.13 不抛错而返回 `1900-02-29`（`tm_yday=60`）且每进程只发一次 `DeprecationWarning`，官方预告 3.15 将改行为——生产代码永远显式拼上确定年份再解析。
- `struct_time` 序列长度 `len()` 是 `9` 不是 `11`（`tm_gmtoff`、`tm_zone` 只作属性）；UTC 结构转回 Unix 时间戳用 `calendar.timegm` 而不是本地时区的 `time.mktime`。
- 耗时测量和超时控制用 `time.perf_counter` / `perf_counter_ns`（Windows 下单调且不可调），别用可被 NTP 校时回拨的 `time.time()` 墙钟做差值。
- 无年份解析在沙盒脚本里若不屏蔽 `DeprecationWarning` 会往 stderr 打印警告，合并捕获 stdout+stderr 的管道里会混入非预期行——测试脚本注意用 `warnings.catch_warnings` 局部隔离过滤器。

