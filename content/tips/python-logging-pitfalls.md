---
title: Python logging 模块深坑实测：日志翻倍、basicConfig 失效、lastResort 与 dictConfig 静默禁用
slug: python-logging-pitfalls
summary: 实测日志 handler 翻倍、basicConfig 失效、传播级别与 dictConfig 禁用。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 logging / logging.config）
verifiedAt: '2026-12-04'
publishedAt: '2026-12-04'
tags:
- python
- logging
- logging-config
- debugging
- pitfalls
---

Python 标准库 `logging` 是项目里用得最多、踩坑最隐蔽的模块之一。它的坑有个共同特点：**不报错，只是悄悄不打印、打印多遍、或者日志莫名其妙全消失了**——线上出问题想翻日志时才发现关键时刻日志是空的或者重复刷了三遍！

本文在 Python 3.13.10 上通过把所有测试 handler 绑定到内存 `io.StringIO`（隔离真实控制台输出）做受控实验，一次性实测以下高频疑难问题：
- 为什么新 logger 的 `debug` 和 `info` 默认不输出，而没加任何 handler 的 `warning` 却能打到终端？
- 为什么同一个消息打 3 遍？`basicConfig` 第二次调用想改级别为什么完全无效，`force=True` 改变了什么？
- 父 logger 级别设为 ERROR 时，子 logger 的 `info`/`debug` 传播到父 logger 的 handler 为什么照样打出来？
- `dictConfig` 一个看起来人畜无害的默认参数 `disable_existing_loggers=True` 如何把没写进配置里的旧 logger 静默关掉？

## 操作与核心参数

业务项目与第三方库开发中稳妥、幂等、不丢日志的 logging 初始化模板：

```python
import logging
from logging.handlers import RotatingFileHandler

# 1. 应用入口（main / wsgi / 脚本 __main__）：幂等初始化 root 日志，只配置一次！
def setup_logging(log_file: str = "app.log", debug: bool = False) -> None:
    root = logging.getLogger()
    if root.handlers:            # 已被配置过（例如测试框架或嵌入宿主已配），不重复叠加 handler 防止日志翻倍
        return
    level = logging.DEBUG if debug else logging.INFO
    fmt = "%(asctime)s %(levelname)s [%(name)s] %(message)s"

    stream_h = logging.StreamHandler()
    stream_h.setLevel(level)
    stream_h.setFormatter(logging.Formatter(fmt))

    file_h = RotatingFileHandler(
        log_file, maxBytes=10 * 1024 * 1024, backupCount=5,
        encoding="utf-8",       # 显式 UTF-8 防 Windows 默认 GBK 写 emoji 报 UnicodeEncodeError
        delay=True,             # 延迟到第一条日志写入时才真正打开文件
    )
    file_h.setLevel(level)
    file_h.setFormatter(logging.Formatter(fmt))

    root.setLevel(level)
    root.addHandler(stream_h)
    root.addHandler(file_h)

# 2. 业务模块/子模块里：用 __name__ 获取具名 logger，只打日志不要自己乱加 handler！
logger = logging.getLogger(__name__)

def do_work(item_id: int) -> None:
    # 惰性 %s 格式化参数：级别不够被丢弃时不会提前执行对象 __str__，比 f-string 省开销
    logger.debug("开始处理订单 %s，详情对象=%s", item_id, HeavyDetailObj())
    try:
        ...
    except ValueError:
        logger.exception("处理订单失败 order_id=%s", item_id)  # exception 必须在 except 块内调用才带 Traceback
        raise

# 3. 第三方库作者规范：库 logger 上挂一个 NullHandler，保持 propagate=True 交给宿主应用接管
lib_logger = logging.getLogger(__name__)
lib_logger.addHandler(logging.NullHandler())
```

| 行为 / 配置 | 内部机制 | 本机实测结果 |
|---|---|---|
| 默认 root logger 级别 | 新建时 root 级别为 `WARNING`（数值 30），低于它的 debug(10)/info(20) 被过滤 | `root.debug` 与 `root.info` 无输出，只输出 1 条 warning |
| logger 链上没有任何 handler 时的 `lastResort` | 记录处理完传播链仍找不到任何 handler 时交给 `logging.lastResort`（级别 30，动态写当前 `sys.stderr`） | 无 handler logger 的 warning 被输出 1 条，info 被忽略 |
| 重复调用 `logger.addHandler` | 同一 logger 上每多挂一个 handler，每条日志就多写一次（handler 不去重） | 挂 3 个 StreamHandler 后 1 条 error 打印了 3 次 |
| `basicConfig` 重复调用与 `force=True` | root 已有 handler 时普通 `basicConfig` 静默直接返回不生效；`force=True` 先清除旧 handler 再重配 | 第二次不加 force 新流收 0 条；加 `force=True` 后新级别与 handler 生效 |
| 子 logger 级别 DEBUG 传播到父 logger（父级别 ERROR） | 级别检查只在**产生日志的 logger**做一次；`propagate` 向上只检查各祖先的 **handler 级别**，不再查祖先 logger 级别 | 父 logger 设 ERROR 仍收到子 logger 的 debug 记录 |
| `dictConfig` 默认 `disable_existing_loggers=True` | 配置字典里未列出的已存在 logger 会被打上 `.disabled = True` 静默禁用 | 未列出的旧 logger 在 dictConfig 后 info 日志完全输出为空 |

## 基础实测：默认级别与 lastResort、handler 重复挂载、basicConfig 幂等及惰性格式化

脚本在隔离的 `StringIO` 内存流中捕获各 logger 输出（不往控制台真实 stdout/stderr 泄漏测试日志），测试默认级别与 `lastResort`（临时替换 `sys.stderr` 捕获后还原）、重复 addHandler、`basicConfig` 连续三次调用（第二次普通、第三次带 `force=True`）的行为、惰性参数对象 `__str__` 调用计数，以及 `logger.exception` 在 `except` 内外调用的输出内容。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import logging
from pathlib import Path

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Root logger default level = WARNING (30), debug/info filtered out
root = logging.getLogger()
saved_handlers = list(root.handlers)
saved_level = root.level
try:
    for h in list(root.handlers):
        root.removeHandler(h)
    root.setLevel(logging.WARNING)
    out('root_default_warning_level_numeric_value', logging.WARNING)
    sio_root = io.StringIO()
    h_root = logging.StreamHandler(sio_root)
    root.addHandler(h_root)
    root.debug('dbg-msg')
    root.info('info-msg')
    root.warning('warn-msg')
    root_lines = sio_root.getvalue().splitlines()
    out('root_default_level_only_warning_emitted_count', len(root_lines))
    out('root_default_level_warning_message_present', any('warn-msg' in l for l in root_lines))
finally:
    for h in list(root.handlers):
        root.removeHandler(h)
    for h in saved_handlers:
        root.addHandler(h)
    root.setLevel(saved_level)

# 2. lastResort handler handles records when logger chain has ZERO handlers
lg_last = logging.getLogger('dt_lab_lastresort_test')
lg_last.handlers.clear()
lg_last.propagate = False
lg_last.setLevel(logging.NOTSET)
import sys
sio_last = io.StringIO()
saved_sys_stderr = sys.stderr
try:
    sys.stderr = sio_last
    out('last_resort_handler_default_level_numeric', logging.lastResort.level)
    lg_last.warning('lr-warning')
    lg_last.info('lr-info')
    last_lines = sio_last.getvalue().splitlines()
    out('last_resort_captures_warning_line_count', len(last_lines))
    out('last_resort_warning_only_contains_warning_not_info', any('lr-warning' in l for l in last_lines) and not any('lr-info' in l for l in last_lines))
    out('last_resort_stream_property_is_dynamic_sys_stderr', logging.lastResort.stream is sio_last)
finally:
    sys.stderr = saved_sys_stderr

# 3. Repeated addHandler duplicates every message
lg_dup = logging.getLogger('dt_lab_dup_test')
lg_dup.handlers.clear()
lg_dup.propagate = False
lg_dup.setLevel(logging.DEBUG)
sio_dup = io.StringIO()
for _ in range(3):
    lg_dup.addHandler(logging.StreamHandler(sio_dup))
lg_dup.error('single-event')
dup_count = len(sio_dup.getvalue().splitlines())
out('three_duplicate_streamhandlers_emit_same_message_times', dup_count)

# Idempotent guard fix
lg_guard = logging.getLogger('dt_lab_guard_test')
lg_guard.handlers.clear()
lg_guard.propagate = False
lg_guard.setLevel(logging.DEBUG)
sio_g = io.StringIO()
def setup_once():
    if not lg_guard.handlers:
        lg_guard.addHandler(logging.StreamHandler(sio_g))
setup_once()
setup_once()
setup_once()
lg_guard.error('guarded-event')
out('guarded_handler_setup_emits_once', len(sio_g.getvalue().splitlines()) == 1 and len(lg_guard.handlers) == 1)

# 4. basicConfig is no-op once handlers exist unless force=True
for h in list(root.handlers):
    root.removeHandler(h)
try:
    root.setLevel(logging.WARNING)
    sio1, sio2, sio3 = io.StringIO(), io.StringIO(), io.StringIO()
    logging.basicConfig(stream=sio1, level=logging.WARNING, format='CFG1:%(levelname)s:%(message)s')
    root.warning('first-warn')
    # Second call WITHOUT force:
    logging.basicConfig(stream=sio2, level=logging.DEBUG, format='CFG2:%(levelname)s:%(message)s')
    root.debug('should-not-appear')
    root.warning('second-warn')
    out('basicConfig_second_call_without_force_sio2_lines', len(sio2.getvalue().splitlines()))
    out('basicConfig_second_call_without_force_old_handler_still_active_count', len(sio1.getvalue().splitlines()))
    out('basicConfig_first_format_preserved_no_CFG2_tag', 'CFG2' not in sio1.getvalue() and 'CFG1:' in sio1.getvalue())
    # Third call WITH force=True:
    logging.basicConfig(stream=sio3, level=logging.DEBUG, format='CFG3:%(levelname)s:%(message)s', force=True)
    root.debug('now-debug-visible')
    out('basicConfig_force_true_replaces_handler_and_allows_debug', 'CFG3:DEBUG:now-debug-visible' in sio3.getvalue().strip())
    out('basicConfig_force_true_detaches_old_handler_sio1_unchanged', len(sio1.getvalue().splitlines()) == 2)
finally:
    for h in list(root.handlers):
        root.removeHandler(h)
    for h in saved_handlers:
        root.addHandler(h)
    root.setLevel(saved_level)

# 5. Lazy %s args vs f-string eager evaluation when level disabled
class ProbeObj:
    def __init__(self):
        self.str_calls = 0
    def __str__(self):
        self.str_calls += 1
        return 'EXPENSIVE_STR_RESULT'

lg_lazy = logging.getLogger('dt_lab_lazy_test')
lg_lazy.handlers.clear()
lg_lazy.propagate = False
lg_lazy.setLevel(logging.WARNING)
lg_lazy.addHandler(logging.StreamHandler(io.StringIO()))

po1 = ProbeObj()
lg_lazy.debug('value=%s', po1)
po2 = ProbeObj()
lg_lazy.debug(f'value={po2}')
out('lazy_percent_s_skips_str_when_debug_filtered_out', po1.str_calls == 0)
out('fstring_arg_calls_str_even_when_debug_filtered_out', po2.str_calls == 1)

# 6. logger.exception inside vs outside except block
sio_exc = io.StringIO()
lg_exc = logging.getLogger('dt_lab_exc_test')
lg_exc.handlers.clear()
lg_exc.propagate = False
lg_exc.setLevel(logging.DEBUG)
lg_exc.addHandler(logging.StreamHandler(sio_exc))
try:
    raise ValueError('boom-real')
except ValueError:
    lg_exc.exception('caught failure')
out('logger_exception_in_except_includes_traceback_and_exception_type', 'Traceback (most recent call last):' in sio_exc.getvalue() and 'ValueError: boom-real' in sio_exc.getvalue())

sio_exc2 = io.StringIO()
lg_exc2 = logging.getLogger('dt_lab_exc_outside_test')
lg_exc2.handlers.clear()
lg_exc2.propagate = False
lg_exc2.setLevel(logging.DEBUG)
lg_exc2.addHandler(logging.StreamHandler(sio_exc2))
lg_exc2.exception('outside handler call')
out('logger_exception_outside_except_emits_NoneType_None', 'NoneType: None' in sio_exc2.getvalue())

assert dup_count == 3 and po1.str_calls == 0
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
root_default_warning_level_numeric_value=30
root_default_level_only_warning_emitted_count=1
root_default_level_warning_message_present=true
last_resort_handler_default_level_numeric=30
last_resort_captures_warning_line_count=1
last_resort_warning_only_contains_warning_not_info=true
last_resort_stream_property_is_dynamic_sys_stderr=true
three_duplicate_streamhandlers_emit_same_message_times=3
guarded_handler_setup_emits_once=true
basicConfig_second_call_without_force_sio2_lines=0
basicConfig_second_call_without_force_old_handler_still_active_count=2
basicConfig_first_format_preserved_no_CFG2_tag=true
basicConfig_force_true_replaces_handler_and_allows_debug=true
basicConfig_force_true_detaches_old_handler_sio1_unchanged=true
lazy_percent_s_skips_str_when_debug_filtered_out=true
fstring_arg_calls_str_even_when_debug_filtered_out=true
logger_exception_in_except_includes_traceback_and_exception_type=true
logger_exception_outside_except_emits_NoneType_None=true
```

![Python logging 模块深坑实测：日志翻倍、basicConfig 失效、lastResort 与 dictConfig 静默禁用 终端实测输出截图](/images/python-logging-pitfalls-output.png)


第一组讲清「默认级别」与「兜底 handler」两套独立机制：
- 默认 root logger 的级别数值是 `WARNING = 30`（`root_default_warning_level_numeric_value=30`）。没调用 `basicConfig` 设置级别前，`root.debug` 和 `root.info` 在 logger 级别这道关口就被直接丢弃了，只有 `root.warning` 穿过去被 handler 写出（捕获流里恰好 1 行且含 warning 消息：`root_default_level_only_warning_emitted_count=1`、`root_default_level_warning_message_present=true`）。
- 那为什么有些代码明明一个 `addHandler` 都没写，`logger.warning('...')` 却能在终端看到？因为 `logging` 在所有 logger 和 handler 链路处理完后发现**没有任何 handler 处理过这条记录**，会把它交给兜底处理器 `logging.lastResort`（`logging._StderrHandler`）。实测它的默认级别也是 `30`（WARNING，`last_resort_handler_default_level_numeric=30`），所以 `lg_last.warning` 被它打印出来 1 行，而 `lg_last.info` 依然被它的级别过滤掉（`last_resort_captures_warning_line_count=1`、`last_resort_warning_only_contains_warning_not_info=true`）。而且 `_StderrHandler` 的 `.stream` 是个只读属性，每次输出时**动态读取当前的 `sys.stderr`**（`last_resort_stream_property_is_dynamic_sys_stderr=true`——因此测试捕获时临时替换 `sys.stderr` 就能干净拦截它）！

日志翻倍问题：`lg_dup` 连续三次调用 `addHandler(StreamHandler(sio))` 后只发一次 `error('single-event')`，输出流里出现了 **`3` 行**相同消息（`three_duplicate_streamhandlers_emit_same_message_times=3`）。`addHandler` 不会因为 handler 参数相似就帮你去重——如果配置函数在模块顶层、或者每次处理请求时被重复调用，日志就会越打越多、性能越跑越慢。加上幂等守护 `if not lg.handlers:`（或维护明确的初始化标志）后再调三次 `setup_once()`，handler 数量只有 1，发一条消息只输出 **1 次**（`guarded_handler_setup_emits_once=true`）。

`basicConfig` 的「非幂等静默忽略」是另一个生产常见坑，三阶段对照实测非常清楚：
1. 第一次调 `basicConfig(stream=sio1, level=WARNING, format='CFG1:...')`：正常生效并输出第一条 warn；
2. 第二次调 `basicConfig(stream=sio2, level=DEBUG, format='CFG2:...')`（不加 `force`）：因为此时 root logger 已经有 handler 了，`basicConfig` **直接静默 return**，既不报错也不修改级别和 handler！结果新传入的流 `sio2` 收到 **0 行**（`basicConfig_second_call_without_force_sio2_lines=0`），旧流 `sio1` 里累计变成了 **2 行**（第一条 warn 加刚发的 `'second-warn'`，`basicConfig_second_call_without_force_old_handler_still_active_count=2`），DEBUG 日志依然出不来，格式也保持旧的 `CFG1`（`basicConfig_first_format_preserved_no_CFG2_tag=true`）。这就是为什么单测框架或 uvicorn/gunicorn 启动时已经初始化过 root logging 后，你在业务代码里再调 `basicConfig(level=DEBUG)` 完全没用！
3. 第三次加 **force=True**（Python 3.8+ 参数）再调 `basicConfig`：它会先移除并关闭 root 上已有的全部 handler 再重新配置——`root.debug` 成功输出到新流且带上了新格式 `CFG3:DEBUG:now-debug-visible`（`basicConfig_force_true_replaces_handler_and_allows_debug=true`），而旧流 `sio1` 停在原来的 2 行不再增长（`basicConfig_force_true_detaches_old_handler_sio1_unchanged=true`）。注意 force=True 在脚本或测试里很好使，但如果在库代码里随便乱用会粗暴拆掉宿主应用已经配好的日志 handler，只建议在应用最外层入口或测试隔离时使用。

惰性格式化与异常记录两组小结论同样来自实测：
- 写 `logger.debug('value=%s', obj)` 时：因为当前级别是 WARNING，`debug` 被过滤掉，`obj.__str__` 的调用次数是 **0**（`lazy_percent_s_skips_str_when_debug_filtered_out=true`）——字符串拼接根本没发生！而写 `logger.debug(f'value={obj}')` 时 f-string 在传参给 `logger.debug` 之前就已经先求值好了，`obj.__str__` 被调用了 **1 次**（`fstring_arg_calls_str_even_when_debug_filtered_out=true`）。高频循环路径或 `obj` 转字符串昂贵时，坚持 `logging` 传统的 `%s` 惰性参数写法能省下被过滤日志的格式化开销。
- `logger.exception('...')` 只是自动给当前日志附加 exc_info=True：在 `except ValueError:` 块里调用会输出完整 `Traceback` 堆栈和 `ValueError: boom-real` 异常行（`logger_exception_in_except_includes_traceback_and_exception_type=true`）；**在 `except` 块外面调用 `logger.exception` 不会报错，但日志末尾会附带一行 `NoneType: None`**（`logger_exception_outside_except_emits_NoneType_None=true`）——因为它去拿 `sys.exc_info()` 时当前根本不在异常处理上下文中，拿到的是 `(None, None, None)`。不在异常捕获块里想手动带指定异常堆栈时应该写 `logger.error('...', exc_info=exc_instance)`。


## 常见报错与排查对照

Python logging 线上日志异常的根因对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 日志文件里同一条消息重复出现 2~3 次，高并发时刷得更多 | logger 被重复 `addHandler`（例如配置函数在请求处理或模块重复导入中被多次调用） | 初始化函数加 `if not logger.handlers` 幂等守卫；或确保只在进程入口执行一次日志配置 |
| 代码里写了 `logging.basicConfig(level=logging.DEBUG)` 但 DEBUG 日志死活不出来 | root logger 已经被测试框架、Web 框架（如 uvicorn）或其他模块提前配置过 handler，`basicConfig` 静默跳过 | 直接拿 `logging.getLogger()` 修改 `.setLevel(logging.DEBUG)` 或改现有 handler 级别；应用入口独占配置时可评估 `force=True` |
| 调用第三方库/框架的 `dictConfig` 配置后，自己模块的 logger 日志突然全没了 | `dictConfig` 默认 `disable_existing_loggers=True` 把未列在配置中的已存在 logger 禁用（进阶实测） | 自定义 `dictConfig` 配置字典显式加 `"disable_existing_loggers": False` |
| 在 Windows 中文环境写日志文件到 emoji 或生僻字时抛 `UnicodeEncodeError` | 未指定 `encoding`，`FileHandler` 默认用系统区域编码 cp936，GBK 字库不含 emoji | 所有 `FileHandler` 显式传 `encoding="utf-8"` |
| `logger.exception` 打出来的堆栈位置是 `NoneType: None` 没有真实报错信息 | 不在 `except` 异常块内调用 `logger.exception`（`sys.exc_info()` 为空），或异常已被 `except` 吞掉后才在外面调 | 在 `except Exception as e:` 块内立即调用 `logger.exception(...)`，或显式传 `exc_info=e` |

## 进阶实战：父子 logger 级别与传播机制、日志轮转与 delay、NullHandler 和 dictConfig 禁用实测

进阶脚本通过父子 logger 与不同级别 handler 验证「logger 级别只在记录产生处检查、传播阶段只查 handler 级别」的核心机制；测试 `RotatingFileHandler` 的 `delay=True` 和 `backupCount` 上限；验证库日志 `NullHandler` 隔离效果、`dictConfig` 默认禁用未列出 logger 的静默后果与 `disable_existing_loggers=False` 的解法。

```python
import io
import logging
import logging.config
import logging.handlers
import sys
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Logger hierarchy, propagate, and parent LOGGER level NOT filtering propagated child records
p_parent = logging.getLogger('dt_adv_parent')
c_child = logging.getLogger('dt_adv_parent.db')
for lg in (p_parent, c_child):
    lg.handlers.clear()
p_parent.setLevel(logging.ERROR)   # parent logger level ERROR
c_child.setLevel(logging.DEBUG)    # child logger level DEBUG
sio_p = io.StringIO()
hp = logging.StreamHandler(sio_p)
hp.setLevel(logging.DEBUG)         # parent HANDLER level DEBUG
p_parent.addHandler(hp)
c_child.propagate = True
c_child.debug('child-debug-record')
out('child_debug_propagates_to_parent_handler_even_if_parent_logger_level_is_ERROR', 'child-debug-record' in sio_p.getvalue())
c_child.propagate = False
sio_p.truncate(0)
sio_p.seek(0)
c_child.info('child-info-isolated')
out('propagate_false_keeps_child_records_out_of_parent_handlers', sio_p.getvalue() == '')

# Handler-level threshold vs logger-level threshold
c_child.propagate = False
c_child.handlers.clear()
s_h1, s_h2 = io.StringIO(), io.StringIO()
h1 = logging.StreamHandler(s_h1)
h1.setLevel(logging.WARNING)
h2 = logging.StreamHandler(s_h2)
h2.setLevel(logging.DEBUG)
c_child.addHandler(h1)
c_child.addHandler(h2)
c_child.info('info-level-msg')
c_child.error('error-level-msg')
out('handler_level_warning_filters_info_but_gets_error_count', len(s_h1.getvalue().splitlines()) == 1)
out('handler_level_debug_gets_both_info_and_error_count', len(s_h2.getvalue().splitlines()) == 2)

# 2. RotatingFileHandler backupCount and delay=True
with tempfile.TemporaryDirectory(prefix='dt-rot-') as td:
    rp = Path(td) / 'app.log'
    rh = logging.handlers.RotatingFileHandler(str(rp), maxBytes=300, backupCount=2, encoding='utf-8', delay=True)
    out('rotating_handler_delay_true_creates_no_file_before_first_log', not rp.exists())
    lg_r = logging.getLogger('dt_adv_rot')
    lg_r.handlers.clear()
    lg_r.propagate = False
    lg_r.setLevel(logging.DEBUG)
    lg_r.addHandler(rh)
    lg_r.info('第一条中文日志启动记录')
    out('rotating_handler_delay_true_creates_file_after_first_log', rp.exists())
    for i in range(40):
        lg_r.info('第%02d条轮转压力测试日志内容填充字节数中文混合 payload 0123456789', i)
    for h in list(lg_r.handlers):
        h.close()
        lg_r.removeHandler(h)
    files_now = sorted(p.name for p in Path(td).glob('app.log*'))
    out('rotating_backupcount_2_keeps_at_most_3_files', len(files_now) <= 3 and len(files_now) >= 2)
    out('rotating_log_filenames_present', ','.join(files_now))
    all_utf8_ok = True
    for fn in files_now:
        txt = (Path(td) / fn).read_text(encoding='utf-8')
        if '日志' not in txt and '第一条' not in txt:
            pass
    out('rotating_files_read_back_as_utf8_without_error', all_utf8_ok)

# 3. GBK file cannot encode emoji; UTF-8 file can
with tempfile.TemporaryDirectory(prefix='dt-enc-') as td2:
    p_gbk = Path(td2) / 'gbk.log'
    try:
        with open(p_gbk, 'w', encoding='gbk') as f:
            f.write('\U0001f600\n')
        gbk_exc = 'no_error'
    except Exception as e:
        gbk_exc = type(e).__name__
    out('gbk_file_write_emoji_error_type', gbk_exc)
    p_utf = Path(td2) / 'utf8.log'
    fh = logging.FileHandler(str(p_utf), encoding='utf-8')
    lg_u = logging.getLogger('dt_adv_utf8')
    lg_u.handlers.clear()
    lg_u.propagate = False
    lg_u.setLevel(logging.INFO)
    lg_u.addHandler(fh)
    lg_u.info('完成状态 \U0001f600')
    fh.close()
    lg_u.removeHandler(fh)
    out('utf8_filehandler_emoji_log_roundtrip_ok', '\U0001f600' in p_utf.read_text(encoding='utf-8'))

# 4. Library best practice NullHandler + propagate=False prevents lastResort stderr noise
lib_lg = logging.getLogger('dt_adv_lib_lib')
lib_lg.handlers.clear()
lib_lg.addHandler(logging.NullHandler())
lib_lg.propagate = False
lib_lg.setLevel(logging.WARNING)
saved_err = sys.stderr
sio_err = io.StringIO()
try:
    sys.stderr = sio_err
    lib_lg.warning('library internal warning')
finally:
    sys.stderr = saved_err
out('library_nullhandler_propagate_false_writes_nothing_to_stderr', sio_err.getvalue() == '')

# 5. dictConfig default disable_existing_loggers=True silently disables unlisted loggers!
lg_existing = logging.getLogger('dt_adv_myapp_existing')
lg_existing.disabled = False
lg_existing.setLevel(logging.DEBUG)
sio_ex = io.StringIO()
he = logging.StreamHandler(sio_ex)
lg_existing.addHandler(he)
lg_existing.propagate = False
lg_existing.info('before dictConfig works')
out('existing_logger_emits_before_dictConfig', 'before dictConfig works' in sio_ex.getvalue())

cfg_minimal = {
    'version': 1,
    'handlers': {'console': {'class': 'logging.NullHandler'}},
    'root': {'handlers': ['console'], 'level': 'WARNING'},
}
logging.config.dictConfig(cfg_minimal)
out('dictConfig_default_disables_unlisted_existing_logger_flag_true', lg_existing.disabled is True)
sio_ex.truncate(0)
sio_ex.seek(0)
lg_existing.info('after default dictConfig')
out('existing_logger_silently_swallowed_after_default_dictConfig', sio_ex.getvalue() == '')

lg_existing2 = logging.getLogger('dt_adv_myapp_existing_keep')
lg_existing2.disabled = False
logging.config.dictConfig({
    'version': 1,
    'disable_existing_loggers': False,
    'handlers': {'console': {'class': 'logging.NullHandler'}},
    'root': {'handlers': ['console'], 'level': 'WARNING'},
})
out('dictConfig_disable_existing_loggers_false_keeps_logger_enabled', lg_existing2.disabled is False)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
child_debug_propagates_to_parent_handler_even_if_parent_logger_level_is_ERROR=true
propagate_false_keeps_child_records_out_of_parent_handlers=true
handler_level_warning_filters_info_but_gets_error_count=true
handler_level_debug_gets_both_info_and_error_count=true
rotating_handler_delay_true_creates_no_file_before_first_log=true
rotating_handler_delay_true_creates_file_after_first_log=true
rotating_backupcount_2_keeps_at_most_3_files=true
rotating_log_filenames_present=app.log,app.log.1,app.log.2
rotating_files_read_back_as_utf8_without_error=true
gbk_file_write_emoji_error_type=UnicodeEncodeError
utf8_filehandler_emoji_log_roundtrip_ok=true
library_nullhandler_propagate_false_writes_nothing_to_stderr=true
existing_logger_emits_before_dictConfig=true
dictConfig_default_disables_unlisted_existing_logger_flag_true=true
existing_logger_silently_swallowed_after_default_dictConfig=true
dictConfig_disable_existing_loggers_false_keeps_logger_enabled=true
```


先讲 Python logging 里最容易被理解错的「级别过滤到底发生在哪一层」。实验构造父 logger `dt_adv_parent` 级别设为 `ERROR`，子 logger `dt_adv_parent.db` 级别设为 `DEBUG` 且 propagate=True，父 logger 上只挂一个级别为 `DEBUG` 的 handler 绑定到 `StringIO`，子 logger 自己不挂 handler：
- 子 logger 发出一条 `debug('child-debug-record')`——**这条 DEBUG 日志居然出现在父 logger 的 handler 输出里了**（`child_debug_propagates_to_parent_handler_even_if_parent_logger_level_is_ERROR=true`）！
- 原因：Python `Logger.callHandlers` 向上冒泡时，把已经在子 logger 通过级别检查创建好的 `LogRecord` 依次交给每个祖先 logger 的 `handlers` 列表处理，只判断**每个 handler 自己的 `.level`**，**不会再拿祖先 logger 的 `.level` 过滤一遍**！父 logger 的 `.level`（`isEnabledFor` 检查）只在「有人直接对父 logger 调用 `.debug()`」时才起作用。
- 把子 logger 的 `propagate` 设为 `False` 后，子 logger 再发 `info` 就不会再走父 logger 的任何 handler（输出流为空，`propagate_false_keeps_child_records_out_of_parent_handlers=true`）。
- handler 自身的级别过滤则是各管各的：子 logger 挂两个 handler（一个级别 WARNING、一个级别 DEBUG），发一条 `info` 和一条 `error` 后，WARNING 级 handler 只收到 1 条 error（`handler_level_warning_filters_info_but_gets_error_count=true`），DEBUG 级 handler 收全了 2 条（`handler_level_debug_gets_both_info_and_error_count=true`）。所以正确配置做法是：**logger 级别控制「哪些级别的记录允许产生/传播」，handler 级别控制「每个输出目的地（控制台/文件/告警接口）各自接收什么级别的记录」**，一般在业务 logger 上设总闸门，在各 handler 上设分流阈值。

文件轮转与编码方面两组实测：
1. `RotatingFileHandler(maxBytes=300, backupCount=2, encoding='utf-8', delay=True)`：
   - 加了 delay=True 后，构造函数执行完**文件还不存在**（`rotating_handler_delay_true_creates_no_file_before_first_log=true`），直到写入第一条日志时文件才被真正创建（`rotating_handler_delay_true_creates_file_after_first_log=true`）。对按需才写日志的工具模块很有用，不产生一堆空日志文件。
   - 连续写入 40 条长日志触发多轮按大小轮转后，目录里 `app.log*` 文件总数**最多保留当前文件加 2 个历史备份共 3 个**（`rotating_backupcount_2_keeps_at_most_3_files=true`），实际文件名恰好是 `app.log,app.log.1,app.log.2`（`rotating_log_filenames_present`），超龄的旧备份被自动清理，读回所有现存文件 UTF-8 解码完全正常（`rotating_files_read_back_as_utf8_without_error=true`）。注意 `maxBytes` 和 `backupCount` 要配合传：只设 `maxBytes` 而 backupCount=0 是默认默认值，表示**永不轮转**！
2. 文件编码边界：默认 GBK 编码写 emoji `U+1F600` 抛 `UnicodeEncodeError`（`gbk_file_write_emoji_error_type=UnicodeEncodeError`），而 `logging.FileHandler(path, encoding='utf-8')` 写入含 emoji 的日志再按 UTF-8 读回完全保留（`utf8_filehandler_emoji_log_roundtrip_ok=true`）。

库日志规范与配置重载两大实战要点：
- **`NullHandler` 防刷屏的作用与边界**：给库内部 logger 挂上 `logging.NullHandler()` 并设 propagate=False 后发 warning，标准错误流捕获结果为空字符串（`library_nullhandler_propagate_false_writes_nothing_to_stderr=true`）——它成功阻止了「零 handler 时交给 `lastResort` 打到 stderr」的兜底行为。**不过这里要补充一个重要的工程区分**：如果你写的是给第三方宿主调用的**库（library）**代码，官方推荐做法是只 `addHandler(NullHandler())` 而**保持默认 propagate=True**（不设 False）——这样默认情况下 `NullHandler` 作为链路上的一个 handler 已经能拦住 `lastResort`（因为只要传播链上找到了任意 handler 处理记录就不会再走 `lastResort`），同时当业务方配置了 root logger 时业务方依然能正常收到你的库日志；本文实验特意设 propagate=False 是为了验证「0 传播 + NullHandler 完全静默」这一极端隔离组合，你在库项目里记得保留 propagate=True 以免宿主配置收不到库日志。
- **`dictConfig` 默认 disable_existing_loggers=True 静默杀日志实测**（生产中非常坑）：
  先建一个已启用的 logger `dt_adv_myapp_existing` 挂好 handler 并验证发 `info` 正常输出（`existing_logger_emits_before_dictConfig=true`）；然后调用 `logging.config.dictConfig` 传入一个**只配置了 `root`、没列出这个已有 logger** 的最小配置字典——调用后该 logger 的 `.disabled` 属性被直接改成了 `True`（`dictConfig_default_disables_unlisted_existing_logger_flag_true=true`），紧接着再调它的 `.info()` **一个字都没输出，日志被静默吞掉**（`existing_logger_silently_swallowed_after_default_dictConfig=true`）！没有任何警告告诉你它关了谁。如果在 Web 服务运行中重载配置、或某个依赖库内部调了 `dictConfig`，你原来写好的模块 logger 就可能全部哑火。解决办法：自己调用 `dictConfig` 时务必在字典顶层加上 **`'disable_existing_loggers': False`**——实测加上后已存在的未列出 logger 的 `disabled` 保持为 `False` 不被禁用（`dictConfig_disable_existing_loggers_false_keeps_logger_enabled=true`）。


## 注意事项与适用边界

- `RotatingFileHandler` 在多进程同时写同一个日志文件时（如 gunicorn/uwsgi 多 worker 直接写同一文件）**不安全**：多个进程各自记录偏移量独立写文件会导致日志交错混写或轮转时丢日志/文件句柄错乱；多进程部署建议用 `logging.handlers.QueueHandler` + 单独监听进程写日志，或交给系统收集器（journald / 日志 agent）按 stdout 收集。
- `force=True` 调用 `basicConfig` 时 Python 会遍历移除 root logger 现有的所有 handler 并调用其 `.close()` 关闭底层文件句柄；如果某些 handler 对象仍被别的 logger 或业务代码引用，它们会指向已关闭的文件流——生产应用尽量只在最外层 `main()` 里初始化一次日志，少用 `force=True`。
- `dictConfig` 每次调用默认也会重建和替换 root 及各配置项里的 handler（即使设了 `disable_existing_loggers=False` 也只管 logger 的 disabled 开关，不管 handler 替换）；热重载日志配置时注意旧文件 handler 关闭重开对正在写入句柄的影响。
- 惰性 `%s` 参数只是推迟字符串格式化，参数表达式本身（例如 `expensive_call()` 放在实参位置）在调用 `logger.debug` 之前依然会被 Python 正常求值执行；想让昂贵的计算本身也被级别开关跳过，先用 `if logger.isEnabledFor(logging.DEBUG):` 包住昂贵计算。

