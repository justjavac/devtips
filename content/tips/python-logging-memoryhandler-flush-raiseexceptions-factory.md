---
title: MemoryHandler 级别绕过与 raiseExceptions 容错实测
slug: python-logging-memoryhandler-flush-raiseexceptions-factory
summary: MemoryHandler 转发绕过目标级别，自研 Handler 异常不受 raiseExceptions 保护
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-29'
publishedAt: '2026-12-29'
tags:
- python
- logging
- memoryhandler
- raiseexceptions
---

本文围绕 Python 标准库日志框架的底层分发契约，实测内存缓冲转发、处理器异常兜底、过滤管道顺序、全局禁用阈值与记录工厂五个底层机制及边界。

写业务日志时，大家习惯给 logger 或输出处理器设置级别，并默认生产环境把 logging.raiseExceptions 关掉后，日志子系统故障就不会波及主流程。但 CPython 把分发拆成了职责不同的两层：Logger 的分发循环负责逐个遍历挂载的处理器并比较 record.levelno 与处理器 level，而基类 Handler.handle 只做 filter 过滤、加锁、调用 emit 并在 finally 释放锁，既不读 self.level，也不捕获 emit 异常。logging.handlers.MemoryHandler 刷新缓冲时逐条调用目标的 handle，没有重新走 Logger 分发循环，于是目标处理器的级别比较被跳过，只有目标过滤器在 handle 内照常执行。同理，handleError 是由 StreamHandler 这类具体子类在自己的 emit 捕获异常后主动调用的；自研继承 logging.Handler 的处理器若让 emit 异常直接冒出，错误会穿透 logger 原样抛给业务调用方，logging.raiseExceptions 取 False 也完全无效。理解这一分工，才能解释为什么级别形同虚设或日志把下单流程打崩。

导入与构造也有容易踩的细节。只写 import logging 后直接引用 logging.handlers.MemoryHandler，在 Python 3.13.10 下会抛 AttributeError，必须显式 import logging.handlers 才会加载子模块并绑定到包属性。MemoryHandler 构造函数只收 capacity、flushLevel、target、flushOnClose 四项，多传 level 关键字实测抛 TypeError；其初始自身级别是 NOTSET（整数 0），要限制进入缓冲的记录需在构造后 setLevel。内部 emit 先把记录 append 进缓冲再调 shouldFlush：容量判断是缓冲长度大于等于 capacity，级别判断是记录级别大于等于 flushLevel。触发刷新的那条高优先级记录先入缓冲再整批交付，所以目标列表里它排在同批普通记录之后，不插队。手动 flush 返回 None；close 默认在 flushOnClose 为 True 时先冲刷再置空 target，而 flushOnClose 为 False 时静默丢弃投递机会，把 target 置 None 后内部缓冲仍留记录，之后再调 flush 也因无 target 不再发出。

过滤管道与全局开关同样有严格顺序。日志先过 logger 自身级别门禁与 logger 过滤器，再按挂载列表顺序遍历处理器，每个处理器内部先比 level 再跑它的 filter；logger 过滤器返回 False 一票否决后续全部处理器。而 handler 过滤器若修改了记录属性并返回 False，排在后面的处理器仍会看到这份修改，因为整条链传递同一个 LogRecord 实例；Python 3.12 起过滤器还能直接返回新的 LogRecord 替换原对象。logging.disable 则是全局闭区间禁用：小于等于阈值的所有级别都失效，调用 logging.disable(logging.ERROR) 时连 40 级 ERROR 自身的 isEnabledFor 都是 False，只有 50 级 CRITICAL 幸存，语义方向与 setLevel 相反。它会同步清理各 logger 的启用判断缓存，用完必须在 finally 恢复 logging.NOTSET。最后 setLogRecordFactory 是进程级全局工厂钩子，包装时务必用 *args 与 **kwargs 转发原工厂：实测本版本以 9 个位置参数、0 个关键字参数调用工厂，调用点的 extra 业务字段在工厂返回记录之后才写入属性。测试后必须在 finally 恢复原工厂引用。

## 操作与核心参数

下面的核心代码用纯内存自定义 ListH 收集记录，不碰任何磁盘文件日志，分四段演示关键对照。第一段构造容量 10、flushLevel 为 ERROR、目标级别为 WARNING 的 MemoryHandler，先发 INFO 再发 ERROR 触发刷新，打印 mem_bypass 可以看到目标同时收到 low 与 high 且缓冲清零，直接呈现转发调用 target.handle 时绕过目标级别的事实。第二段让写入必抛 RuntimeError 的 BadS 流交给内置 StreamHandler，分别令 raiseExceptions 为 True 与 False，并用 redirect_stderr 把内置诊断截进内存 StringIO，打印 diag 布尔值对比 stderr 是否出现 stream_boom 文本，同时验证业务调用都不抛异常。

第三段调用 logging.disable(logging.ERROR) 打印 10 到 50 五个标准级别的 isEnabledFor 向量，输出前四项 False、末项 True 的闭区间特征，并在 finally 立即恢复 NOTSET。第四段包装原工厂记录调用位置参数个数，并传 extra 业务字段，打印 factory 结果、args_len 为 [9] 以及 restored 为 True，确认业务字段在工厂返回后挂上、位置参数个数为 9 且工厂引用已还原。整段代码运行后外层标准错误保持零字节，所有临时目录、全局级别开关、禁用阈值与工厂引用都在 finally 中恢复，适合直接复制到干净解释器里反复执行核对。

```python
import contextlib, io, logging, logging.handlers, shutil, sys, tempfile
sys.stdout.reconfigure(newline='\n')
class ListH(logging.Handler):
    def __init__(self, lv=0): super().__init__(level=lv); self.msgs = []
    def emit(self, r): self.msgs.append(r.getMessage())

td = tempfile.mkdtemp(prefix='core_mh_')
orig_f, orig_raise = logging.getLogRecordFactory(), logging.raiseExceptions
lg = logging.getLogger('core_mh_demo')
try:
    lg.setLevel(logging.DEBUG)
    tw = ListH(logging.WARNING); mh = logging.handlers.MemoryHandler(10, logging.ERROR, tw)
    lg.addHandler(mh)
    lg.info('low'); lg.error('high')
    print('mem_bypass:', tw.msgs, 'buf:', len(mh.buffer))
    lg.handlers.clear(); mh.close()
    class BadS(io.StringIO):
        def write(self, s): raise RuntimeError('stream_boom')
    for flag in (True, False):
        logging.raiseExceptions = flag
        sh = logging.StreamHandler(BadS()); lg.addHandler(sh)
        cap = io.StringIO()
        with contextlib.redirect_stderr(cap): lg.error('x')
        lg.removeHandler(sh)
        print('stream_flag:', flag, 'diag:', 'stream_boom' in cap.getvalue())
    logging.raiseExceptions = orig_raise
    logging.disable(logging.ERROR)
    try:
        vec = [lg.isEnabledFor(lv) for lv in (10, 20, 30, 40, 50)]
    finally:
        logging.disable(logging.NOTSET)
    print('disable_error_vec:', vec)
    seen, fcalls = [], []
    def fac(*a, **kw):
        fcalls.append(len(a)); return orig_f(*a, **kw)
    class CapH(logging.Handler):
        def emit(self, r): seen.append((r.biz, r.getMessage()))
    lg.addHandler(CapH())
    logging.setLogRecordFactory(fac)
    try:
        lg.info('m', extra={'biz': 'B1'})
    finally:
        logging.setLogRecordFactory(orig_f)
    print('factory:', seen, 'args_len:', fcalls, 'restored:', logging.getLogRecordFactory() is orig_f)
finally:
    lg.handlers.clear(); shutil.rmtree(td, ignore_errors=True)
    logging.setLogRecordFactory(orig_f); logging.raiseExceptions = orig_raise; logging.disable(logging.NOTSET)
```

| 参数 / 成员 / 调用 | 默认值与作用 | 实测行为与边界 |
|---|---|---|
| MemoryHandler 构造参数列表 | 参数为 capacity、flushLevel、target、flushOnClose；刷新级别默认 40，关闭刷新默认开启 | 不接受 level 关键字参数，多传抛 TypeError；初始自身 level 为 0，需要限制入缓冲级别时用 setLevel 设置 |
| shouldFlush(record) 与容量触发 | 判断缓冲长度是否达到 capacity 或记录级别是否大于等于 flushLevel，返回布尔值 | 先 append 再判断刷新；容量为 1 时每条立即入目标且缓冲清零，flushLevel 为 INFO 时 INFO 也触发 |
| 手动 flush() 与 setTarget() | flush 把缓冲记录逐条交给当前 target.handle 并返回 None；setTarget 在锁内替换目标引用 | target 为 None 时 flush 不清空缓冲；先缓冲后 setTarget 再 flush 能完整补投之前保留的记录 |
| close() 与 flushOnClose | 关闭处理器并在 flushOnClose 为 True 时先冲刷剩余缓冲，最后把 target 设为 None | flushOnClose 为 False 时剩余记录不发给目标；close 后内部缓冲中的未清记录不会被再次投递 |
| Handler.handle(record) | 执行 self.filter(record)，结果非假则加锁调用 self.emit(record)，在 finally 中释放锁并返回过滤结果 | 不检查 self.level；全通过时返回 LogRecord 实例，被拒时返回 False；过滤器返回替代 LogRecord 时替换处理对象 |
| logging.raiseExceptions 与 handleError | 布尔全局开关默认 True；handleError 在开关为 True 且 stderr 可用时输出诊断，False 时静默忽略 | 仅具体子类在 emit 内捕获异常并主动调用 handleError 才生效；基类 handle 不捕获异常，裸自研 Handler 抛错外传 |
| setLogRecordFactory 与 getLogRecordFactory | 进程级全局记录工厂读写函数，getLogRecordFactory 返回当前可调用的工厂对象供包装委托 | 本版本 makeRecord 以 9 个位置参数调用工厂且关键字参数为空；extra 业务字段在返回后写入，用后须恢复原引用 |

## 为订单链路配置内存缓冲与故障隔离日志

想象你在维护订单履约服务：业务希望普通 INFO 轨迹先暂存在内存里，等凑够批量或出现异常时一次性交给下游输出器，减少瞬时输出抖动；进程里还挂着团队自研的指标上报 Handler。配置时最常见的两个误区，一是下游输出器明明设了 WARNING 级别，就以为缓冲里的 INFO 永远不会写出去；二是运维听说把 raiseExceptions 设为 False 日志出错就不影响业务，便允许自研上报 Handler 在 emit 里直接让网络或序列化异常冒出。这两个假设在 CPython 3.13 下都不成立。本文 basic 脚本在纯内存里为每个场景新建独立 logger 与 ListHandler，先测容量达到 3 条自动刷新、ERROR 触发刷新、手动 flush 与两种 flushOnClose 的差异，再用 WARNING 级目标观察 INFO 穿透级别。脚本同时设置对照组：把同级别的处理器直接挂到另一个 logger 上时只收到高级别消息，证明目标 level 属性本身是好的，差异来自刷新路径调用了 target.handle。

接着脚本并排比较两类处理器的出错路径。自研 BareBoomHandler 在 emit 中抛 RuntimeError 并单独重写 handleError 计数，分别在 raiseExceptions 为 False 与 True 时发日志：业务调用两次都捕获到消息为 bare_emit_boom 的 RuntimeError，emit 计数递增而 handleError 计数始终是 0。换成内置 StreamHandler 包装 write 必抛错的 BadStream 后，两种开关下业务调用都不再抛异常；区别只在 stderr：为 True 时内存缓冲区非空且含 stream_write_boom_msg，为 False 时缓冲区严格为空串。这给排障带来两条反向结论：自研裸 Handler 必须自己在 emit 内 try/except Exception 并调用 self.handleError，不能指望全局开关救场；而内置 StreamHandler 在 raiseExceptions 为 False 时会静默吞掉写失败，业务照常跑却一行提示也没有。

实际排查可以按四步固化。第一步查导入与构造：确认 import logging.handlers 已显式执行，缓冲器用 setLevel 控制入缓冲级别，不靠下游 target.level 过滤转发。第二步查刷新与关闭：短脚本退出或切换目标前先手动 flush 并确认 target 非空；若业务允许丢弃尾部缓冲，明确选择 flushOnClose 为 False 并理解它静默丢弃剩余项的语义。第三步查过滤与全局禁用：用带 tag 的 logger 过滤器与不同级别的 handler 过滤器记录调用轨迹，定位记录在哪一层被拒；临时调整 logging.disable 时用 try/finally 包裹并在退出时恢复 NOTSET，避免误伤整个进程的日志。第四步查工厂钩子：先保存 getLogRecordFactory() 原引用，自定义工厂只写 *args 与 **kwargs 原样转发，业务扩展字段交给 extra 在工厂返回后挂载，验证后立刻恢复原工厂。按这四步操作，缓冲条数、投递顺序、异常去向与全局状态恢复都有可重复的断言依据。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
import logging

sys.stdout.reconfigure(newline='\n')
handlers_loaded_by_plain_logging = 'logging.handlers' in sys.modules
import logging.handlers

import contextlib
import io
import os
import shutil
import tempfile

LEVELS5 = [logging.DEBUG, logging.INFO, logging.WARNING, logging.ERROR, logging.CRITICAL]
ORIG_FACTORY = logging.getLogRecordFactory()


class ListHandler(logging.Handler):
    def __init__(self, level=logging.NOTSET):
        super().__init__(level=level)
        self.items = []

    def emit(self, record):
        self.items.append((record.levelno, record.getMessage()))


def make_logger(name, level=logging.DEBUG):
    lg = logging.getLogger(name)
    lg.handlers.clear()
    lg.filters.clear()
    lg.propagate = False
    lg.setLevel(level)
    return lg


def check_mh_init_and_capacity_flush():
    try:
        t = ListHandler(level=logging.INFO)
        mh = logging.handlers.MemoryHandler(capacity=3, flushLevel=logging.ERROR, target=t)
        lg = make_logger('devtips_mhb_cap', logging.DEBUG)
        try:
            init_ok = (mh.capacity, mh.flushLevel, mh.target is t, mh.flushOnClose, len(mh.buffer), mh.level) == (3, 40, True, True, 0, 0)
            def_mh = logging.handlers.MemoryHandler(capacity=2)
            default_fl = def_mh.flushLevel == logging.ERROR and def_mh.flushOnClose is True
            def_mh.close()
            lg.addHandler(mh)
            r1 = lg.info('i1')
            lg.info('i2')
            after2 = (len(mh.buffer), [x[1] for x in t.items])
            lg.info('i3')
            after3 = ([x[1] for x in t.items], len(mh.buffer))
            ok = (not handlers_loaded_by_plain_logging and hasattr(logging, 'handlers') and init_ok and default_fl and r1 is None
                  and after2 == (2, []) and after3 == (['i1', 'i2', 'i3'], 0))
            return ok, (init_ok, after2, after3)
        finally:
            lg.handlers.clear()
            mh.close()
            t.close()
    except Exception as e:
        return False, type(e).__name__


def check_mh_flushlevel_includes_trigger():
    try:
        t = ListHandler()
        mh = logging.handlers.MemoryHandler(capacity=3, flushLevel=logging.ERROR, target=t)
        lg = make_logger('devtips_mhb_fl', logging.DEBUG)
        t_eq = ListHandler()
        mh_eq = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.INFO, target=t_eq)
        lg_eq = make_logger('devtips_mhb_fleq', logging.DEBUG)
        try:
            lg.addHandler(mh)
            lg.info('low_a')
            mid = ([x[1] for x in t.items], len(mh.buffer))
            lg.error('high_b')
            end = ([x[1] for x in t.items], len(mh.buffer))
            sf_info = mh.shouldFlush(logging.LogRecord('x', logging.INFO, 'p', 1, 'm', (), None))
            sf_err = mh.shouldFlush(logging.LogRecord('x', logging.ERROR, 'p', 1, 'm', (), None))
            lg_eq.addHandler(mh_eq)
            lg_eq.info('exact20')
            eq_ok = [x[1] for x in t_eq.items] == ['exact20'] and len(mh_eq.buffer) == 0
            ok = mid == ([], 1) and end == (['low_a', 'high_b'], 0) and sf_info is False and sf_err is True and eq_ok
            return ok, (mid, end, sf_info, sf_err, eq_ok)
        finally:
            lg.handlers.clear()
            lg_eq.handlers.clear()
            mh.close()
            mh_eq.close()
            t.close()
            t_eq.close()
    except Exception as e:
        return False, type(e).__name__


def check_mh_manual_flush_and_close_flags():
    try:
        t1 = ListHandler()
        mh1 = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.CRITICAL, target=t1)
        mh1.handle(logging.LogRecord('x', logging.INFO, 'p', 1, 'manual1', (), None))
        mh1.handle(logging.LogRecord('x', logging.INFO, 'p', 2, 'manual2', (), None))
        before_ret = len(mh1.buffer)
        f_ret = mh1.flush()
        manual_ok = (f_ret is None and before_ret == 2 and len(mh1.buffer) == 0
                     and [x[1] for x in t1.items] == ['manual1', 'manual2'])
        mh1.close()

        t_y = ListHandler()
        mhy = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.CRITICAL, target=t_y, flushOnClose=True)
        mhy.handle(logging.LogRecord('x', logging.INFO, 'p', 1, 'close_y', (), None))
        mhy.close()

        t_n = ListHandler()
        mhn = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.CRITICAL, target=t_n, flushOnClose=False)
        mhn.handle(logging.LogRecord('x', logging.INFO, 'p', 1, 'close_n', (), None))
        mhn.close()
        mhn.flush()
        close_ok = ([x[1] for x in t_y.items] == ['close_y'] and t_n.items == []
                    and mhy.target is None and mhn.target is None and len(mhn.buffer) == 1)
        t1.close(); t_y.close(); t_n.close()
        return manual_ok and close_ok, (manual_ok, close_ok)
    except Exception as e:
        return False, type(e).__name__


def check_target_level_bypassed_on_flush():
    try:
        tw = ListHandler(level=logging.WARNING)
        mh = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.ERROR, target=tw)
        lg = make_logger('devtips_mhb_tlvl', logging.DEBUG)
        lg_direct = make_logger('devtips_mhb_tlvl_direct', logging.DEBUG)
        t_direct = ListHandler(level=logging.WARNING)
        try:
            lg_direct.addHandler(t_direct)
            lg_direct.info('direct_low')
            lg_direct.error('direct_high')
            lg.addHandler(mh)
            lg.info('low_info')
            lg.error('high_err')
            ok = ([x[1] for x in tw.items] == ['low_info', 'high_err'] and tw.level == logging.WARNING
                  and [x[1] for x in t_direct.items] == ['direct_high'] and t_direct.level == logging.WARNING)
            return ok, ([x[1] for x in tw.items], [x[1] for x in t_direct.items])
        finally:
            lg.handlers.clear()
            lg_direct.handlers.clear()
            mh.close()
            tw.close()
            t_direct.close()
    except Exception as e:
        return False, type(e).__name__


def check_target_filter_and_direct_handle():
    try:
        tf = ListHandler(level=logging.DEBUG)
        fcalls = []
        def deny_filter(record):
            fcalls.append(record.getMessage())
            return False
        tf.addFilter(deny_filter)
        mh = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.ERROR, target=tf)
        lg = make_logger('devtips_mhb_tflt', logging.DEBUG)
        try:
            lg.addHandler(mh)
            lg.info('f_info')
            lg.error('f_err')
            flt_ok = [x[1] for x in tf.items] == [] and fcalls == ['f_info', 'f_err']

            hd = ListHandler(level=logging.WARNING)
            rec_low = logging.LogRecord('direct', logging.INFO, 'probe.py', 1, 'direct_low_msg', (), None)
            rv = hd.handle(rec_low)
            veto_h = ListHandler(level=logging.DEBUG)
            veto_h.addFilter(lambda r: 0)
            rec_v = logging.LogRecord('direct', logging.INFO, 'probe.py', 1, 'veto_msg', (), None)
            rv_veto = veto_h.handle(rec_v)
            direct_ok = (rv is rec_low and [x[1] for x in hd.items] == ['direct_low_msg'] and hd.level == logging.WARNING
                         and rv_veto is False and veto_h.items == [])
            hd.close(); veto_h.close()
            return flt_ok and direct_ok, (flt_ok, direct_ok, rv is rec_low, rv_veto is False)
        finally:
            lg.handlers.clear()
            mh.close()
            tf.close()
    except Exception as e:
        return False, type(e).__name__


class BareBoomHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.emit_calls = 0
        self.handle_error_calls = 0

    def emit(self, record):
        self.emit_calls += 1
        raise RuntimeError('bare_emit_boom')

    def handleError(self, record):
        self.handle_error_calls += 1


def check_bare_emit_ignores_raiseexceptions():
    bh = BareBoomHandler()
    lg = make_logger('devtips_mhb_bare', logging.DEBUG)
    orig_flag = logging.raiseExceptions
    try:
        lg.addHandler(bh)
        outcomes = []
        for flag in (False, True):
            logging.raiseExceptions = flag
            try:
                lg.info('boom_' + str(flag))
                outcomes.append(('NO_RAISE', (bh.emit_calls, bh.handle_error_calls)))
            except RuntimeError as e:
                outcomes.append(('CAUGHT:' + str(e), (bh.emit_calls, bh.handle_error_calls)))
        logging.raiseExceptions = False
        rec_d = logging.LogRecord('x', logging.INFO, 'p', 1, 'direct_boom', (), None)
        try:
            bh.handle(rec_d)
            direct_raised = False
        except RuntimeError:
            direct_raised = True
        ok = (outcomes == [('CAUGHT:bare_emit_boom', (1, 0)), ('CAUGHT:bare_emit_boom', (2, 0))]
              and direct_raised and bh.emit_calls == 3 and bh.handle_error_calls == 0)
        return ok, (outcomes, direct_raised)
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.raiseExceptions = orig_flag
        lg.handlers.clear()
        bh.close()


class BadStream(io.StringIO):
    def write(self, s):
        raise RuntimeError('stream_write_boom_msg')


def check_streamhandler_flag_controls_stderr_only():
    lg = make_logger('devtips_mhb_stream', logging.DEBUG)
    orig_flag = logging.raiseExceptions
    res = {}
    try:
        for flag in (True, False):
            logging.raiseExceptions = flag
            sh = logging.StreamHandler(stream=BadStream())
            lg.addHandler(sh)
            err_cap = io.StringIO()
            with contextlib.redirect_stderr(err_cap):
                try:
                    lg.error('msg_to_bad_stream')
                    raised = False
                except Exception:
                    raised = True
            txt = err_cap.getvalue()
            lg.removeHandler(sh)
            sh.close()
            res[flag] = (raised, len(txt) > 0, 'stream_write_boom_msg' in txt, txt == '')
        ok = (res[True] == (False, True, True, False) and res[False] == (False, False, False, True)
              and logging.raiseExceptions is False)
        return ok, res
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.raiseExceptions = orig_flag
        lg.handlers.clear()


class TraceFilter(logging.Filter):
    def __init__(self, tag, allow=True, sink=None):
        super().__init__()
        self.tag = tag
        self.allow = allow
        self.sink = sink

    def filter(self, record):
        self.sink.append(self.tag)
        return self.allow


def check_pipeline_level_before_filter_order():
    trace = []
    lg2 = make_logger('devtips_mhb_pipe', logging.INFO)
    hA = ListHandler(level=logging.WARNING)
    hB = ListHandler(level=logging.DEBUG)
    hA.addFilter(TraceFilter('hfA_true', True, trace))
    hB.addFilter(TraceFilter('hfB_false', False, trace))
    lg2.addFilter(TraceFilter('lf_true', True, trace))
    try:
        lg2.addHandler(hA)
        lg2.addHandler(hB)
        trace.clear(); lg2.info('m_info')
        s1 = (list(trace), len(hA.items), len(hB.items))
        trace.clear(); lg2.warning('m_warn')
        s2 = (list(trace), len(hA.items), len(hB.items))
        lg2.filters.clear(); lg2.addFilter(TraceFilter('lf_false', False, trace))
        trace.clear(); lg2.error('m_err_blocked')
        s3 = (list(trace), len(hA.items), len(hB.items))
        ok = (s1 == (['lf_true', 'hfB_false'], 0, 0)
              and s2 == (['lf_true', 'hfA_true', 'hfB_false'], 1, 0)
              and s3 == (['lf_false'], 1, 0))
        return ok, (s1, s2, s3)
    except Exception as e:
        return False, type(e).__name__
    finally:
        lg2.handlers.clear()
        lg2.filters.clear()
        hA.close()
        hB.close()


def check_disable_closed_interval_and_reset():
    trace = []
    lg2 = make_logger('devtips_mhb_dis', logging.INFO)
    hA = ListHandler(level=logging.WARNING)
    hB = ListHandler(level=logging.DEBUG)
    hA.addFilter(TraceFilter('hfA_true', True, trace))
    hB.addFilter(TraceFilter('hfB_false', False, trace))
    lg2.addFilter(TraceFilter('lf_t', True, trace))
    lg2.addHandler(hA); lg2.addHandler(hB)
    lg_fresh = make_logger('devtips_mhb_dis_fresh', logging.DEBUG)
    try:
        v_before = [lg2.isEnabledFor(lv) for lv in LEVELS5]
        logging.disable(logging.ERROR)
        try:
            v_dis_err = [lg2.isEnabledFor(lv) for lv in LEVELS5]
            lg2.warning('suppressed_warn')
            items_during = len(hA.items)
        finally:
            logging.disable(logging.NOTSET)
        v_after = [lg2.isEnabledFor(lv) for lv in LEVELS5]
        trace.clear(); lg2.warning('after_reset_warn')
        t_after = list(trace)

        logging.disable(logging.WARNING)
        try:
            v_fresh_dis = [lg_fresh.isEnabledFor(lv) for lv in LEVELS5]
        finally:
            logging.disable(logging.NOTSET)
        v_fresh_after = [lg_fresh.isEnabledFor(lv) for lv in LEVELS5]
        ok = (v_before == [False, True, True, True, True]
              and v_dis_err == [False, False, False, False, True]
              and items_during == 0 and v_after == v_before
              and t_after == ['lf_t', 'hfA_true', 'hfB_false']
              and v_fresh_dis == [False, False, False, True, True]
              and v_fresh_after == [True, True, True, True, True]
              and lg2.isEnabledFor(logging.WARNING) is True and lg_fresh.isEnabledFor(logging.DEBUG) is True)
        return ok, (v_before, v_dis_err, v_fresh_dis, items_during)
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.disable(logging.NOTSET)
        lg2.handlers.clear(); lg2.filters.clear()
        lg_fresh.handlers.clear(); lg_fresh.filters.clear()
        hA.close(); hB.close()


def check_factory_hook_fields_and_restore():
    recs = []
    fpos = []
    fkw = []
    class CapRec(logging.Handler):
        def emit(self, record):
            recs.append(record)
    lg3 = make_logger('devtips_mhb_fac', logging.INFO)
    cap_h = CapRec()
    def custom_factory(*args, **kwargs):
        fpos.append(len(args))
        fkw.append(len(kwargs))
        rec = ORIG_FACTORY(*args, **kwargs)
        rec.factory_tag = 'FTAG'
        return rec
    try:
        lg3.addHandler(cap_h)
        logging.setLogRecordFactory(custom_factory)
        try:
            lg3.info('factory_msg', extra={'biz_id': 'B77'})
        finally:
            logging.setLogRecordFactory(ORIG_FACTORY)
        fields = (len(recs), recs[0].factory_tag, recs[0].biz_id, recs[0].getMessage(),
                  isinstance(recs[0], logging.LogRecord), list(fpos), list(fkw))
        restored = logging.getLogRecordFactory() is ORIG_FACTORY
        logging.raiseExceptions = True
        ok = fields == (1, 'FTAG', 'B77', 'factory_msg', True, [9], [0]) and restored and logging.raiseExceptions is True
        return ok, (fields, restored)
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.setLogRecordFactory(ORIG_FACTORY)
        logging.raiseExceptions = True
        logging.disable(logging.NOTSET)
        lg3.handlers.clear()
        cap_h.close()


def main():
    work_dir = tempfile.mkdtemp(prefix='devtips_mhb_')
    results = []
    try:
        checks = [
            ('mh_init_and_capacity_flush', check_mh_init_and_capacity_flush),
            ('mh_flushlevel_includes_trigger', check_mh_flushlevel_includes_trigger),
            ('mh_manual_flush_and_close_flags', check_mh_manual_flush_and_close_flags),
            ('target_level_bypassed_on_flush', check_target_level_bypassed_on_flush),
            ('target_filter_and_direct_handle', check_target_filter_and_direct_handle),
            ('bare_emit_ignores_raiseexceptions', check_bare_emit_ignores_raiseexceptions),
            ('streamhandler_flag_controls_stderr_only', check_streamhandler_flag_controls_stderr_only),
            ('pipeline_level_before_filter_order', check_pipeline_level_before_filter_order),
            ('disable_closed_interval_and_reset', check_disable_closed_interval_and_reset),
            ('factory_hook_fields_and_restore', check_factory_hook_fields_and_restore),
        ]
        for key, fn in checks:
            ok, detail = fn()
            results.append((key, ok is True, detail))
        bad = [r for r in results if not r[1]]
        if bad or len(results) != 10:
            for k, ok, detail in results:
                d = str(detail).encode('ascii', 'backslashreplace').decode('ascii')
                sys.stderr.write(f'FAIL {k} {ok} {d}\n')
            sys.exit(1)
        sys.stdout.write(''.join(f'{k}=true\n' for k, _, _ in results))
    finally:
        logging.setLogRecordFactory(ORIG_FACTORY)
        logging.raiseExceptions = True
        logging.disable(logging.NOTSET)
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
mh_init_and_capacity_flush=true
mh_flushlevel_includes_trigger=true
mh_manual_flush_and_close_flags=true
target_level_bypassed_on_flush=true
target_filter_and_direct_handle=true
bare_emit_ignores_raiseexceptions=true
streamhandler_flag_controls_stderr_only=true
pipeline_level_before_filter_order=true
disable_closed_interval_and_reset=true
factory_hook_fields_and_restore=true
```

![MemoryHandler 级别绕过与 raiseExceptions 容错实测 终端实测输出截图](/images/python-logging-memoryhandler-flush-raiseexceptions-factory-output.png)

前三条输出对应缓冲触发与关闭：`mh_init_and_capacity_flush=true` 验证初始属性元组为容量 3、flushLevel 40、目标身份一致、flushOnClose 为 True、缓冲 0 且自身 level 为 0；发两条 INFO 后缓冲为 2 目标为空，第三条 INFO 到容量后目标得到 i1、i2、i3 且缓冲清零。`mh_flushlevel_includes_trigger=true` 证明刷新级别用大于等于判断：缓冲 1 条 low_a 时目标为空，发 high_b 后目标按序收到两条；空缓冲 shouldFlush 对 INFO 为 False、对 ERROR 为 True，flushLevel 设为 INFO 时 INFO 记录自身也立即刷新。`mh_manual_flush_and_close_flags=true` 显示手动 flush 返回 None、清空缓冲并投递两条消息；flushOnClose 为 True 的 close 后目标拿到 close_y，False 的 close 后目标为空、target 为 None，再调 flush 仍无投递，内部残留缓冲长度为 1。

中间两条锁定级别与过滤职责：`target_level_bypassed_on_flush=true` 里目标 level 是 30（WARNING），缓冲一条 INFO 再发 ERROR 刷新后目标却收到 low_info 与 high_err，且 level 属性没变；同级别的对照处理器直接挂 logger 时只收到 direct_high，说明级别拦截发生在 Logger 分发层而非 handle。`target_filter_and_direct_handle=true` 中目标 level 放开为 DEBUG 但过滤器拒绝时，目标 items 为空而过滤器依次收到 f_info、f_err，证明走的是 target.handle 而非直接 emit。直接调用 level 30 处理器的 handle 传 INFO 记录时返回同一个 LogRecord 对象并写入 items，而过滤器返回 0 时 handle 返回 False 且不发射。

异常对照两条：`bare_emit_ignores_raiseexceptions=true` 中 BareBoomHandler 在 emit 抛 RuntimeError，开关 False 与 True 下业务都捕获到 bare_emit_boom，emit 与 handleError 计数依次为 (1, 0) 与 (2, 0)，直接调 handle 抛错也同样不触发 handleError。`streamhandler_flag_controls_stderr_only=true` 则用 BadStream 展示内置容错：raiseExceptions 为 True 时元组为未抛出、stderr 非空、含错误原文三项全真，为 False 时变为未抛出、stderr 为空且无错误文本。前者证明 handleError 从未被基类自动调用，后者证明内置处理器自己捕获了写流异常，开关只控制是否往 sys.stderr 写诊断；沙盒全程用 StringIO 截住并在 finally 恢复开关为 True。

收尾三条验证管道顺序、禁用与工厂：`pipeline_level_before_filter_order=true` 中 hA 级别 30 过滤器放行，hB 级别 10 过滤器拒绝，INFO 时痕迹仅 lf_true 与 hfB_false（hA 级别不足先跳过 filter），WARNING 时痕迹依次三标签且 hA 发射 1 条，logger 过滤器拒绝后只剩 lf_false 且计数不变。`disable_closed_interval_and_reset=true` 中禁用 ERROR 前后向量从仅 DEBUG 为 False 变为仅 CRITICAL 为 True 再复原，期间发日志处理器计数不变；新 logger 在禁用 WARNING 时前三级全 False，恢复 NOTSET 后过滤管道正常输出三标签轨迹。`factory_hook_fields_and_restore=true` 给出记录数 1、factory_tag 为 FTAG、biz_id 为 B77、消息 factory_msg、标准 LogRecord 类型、args 长度 [9]、kwargs 长度 [0]，且工厂恢复引用相同：工厂一次调用造出记录，extra 业务键在返回后挂载共存。

## 常见报错与排查对照

下面把沙盒实测与 CPython 3.13 源码核对中出现的典型异常类型、反常现象和触发层级整理成排查对照表，覆盖导入缺失、构造参数错误、自定义抛错穿透、静默写失败与全局禁用误伤等场景，方便在排查时按现象快速锁定原因与处理动作。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| AttributeError: module 'logging' has no attribute 'handlers' | 只写了 import logging，标准库未自动加载 handlers 子模块到包属性上 | 在脚本顶部显式写 import logging.handlers，再访问其中的 MemoryHandler 类 |
| TypeError（MemoryHandler 构造传入 level 关键字） | MemoryHandler 构造函数签名只有容量、刷新级别、目标与关闭刷新四项参数 | 先不传 level 构造实例，再调用 setLevel 设置进入缓冲前的处理器级别 |
| RuntimeError（自研 Handler 抛错中断业务主流程） | 继承了基类 handle 的默认实现，emit 内未捕获异常也未调用 handleError | 在自定义 emit 内捕获 Exception 并转交 self.handleError，或在调用侧隔离 |
| StreamHandler 写失败且 stderr 完全空白 | 处理器的 emit 内部捕获了写流异常，而 raiseExceptions 被设为 False 关闭诊断 | 临时把 raiseExceptions 恢复为 True 观察诊断，或重写 handleError 做监控上报 |
| 低于目标 level 的缓冲记录被写入下游目标 | MemoryHandler.flush 调用 target.handle，绕过了 Logger 层对 target.level 的比较 | 在 MemoryHandler 自身 setLevel 或挂过滤器，或包装目标处理逻辑前补级别判断 |
| 调用 logging.disable 后阈值级别本身也被禁用 | 全局 disable 采用小于等于阈值的闭区间判断，与 setLevel 的下限方向相反 | 需要保留某级别时把阈值调到比它低一档，并在 finally 中恢复为 logging.NOTSET |
| 自定义工厂内读不到 extra 传入的业务字段 | 工厂先被调用生成记录，Logger 的 makeRecord 在工厂返回后才写入 extra 字段 | 业务字段放 extra 传给日志调用并在下游读取，工厂内只添加基础扩展属性 |

## 缓冲目标重绑定、过滤器替换记录与工厂子类化实测

进阶脚本在 basic 主线上继续拆解 CPython 3.13 日志源码里十个更细的执行细节，全部封装成返回布尔的检查函数，任何一项不符都会非零退出并输出诊断。第一组聚焦 MemoryHandler 的策略与生命周期：容量 1 与重写 shouldFlush 自定义刷新策略、构造 level 参数报 TypeError 与 setLevel 隔离效果、target 为 None 时保留缓冲并用 setTarget 事后补投。第二组深入 Handler 过滤与对象流：过滤器返回 LogRecord 替换原记录、truthy 非记录值与 falsy 值的返回差异与短路、logger 级别先于 logger 过滤器拦截、前一处理器否决时属性修改仍传给后一个处理器。

第三组关注故障恢复与全局状态：emit 抛错后锁是否经 finally 释放、裸抛错处理器排在前面是否阻断后面的正常处理器、在 emit 内捕获并转交 handleError 的正确兜底写法。同时测试基类 handleError 在真实异常上下文中对 stderr 的输出条件、子类重写 handleError 不调用父类实现后的行为接管，以及 disable 极端阈值与缓存失效、自定义 LogRecord 子类工厂与级别前置拦截。最后用同一个 StreamHandler 跨多次调用动态切换 raiseExceptions，并配合 setLevel 对照目标 level 在 logger 分发路径上仍然生效，形成完整的边界闭环。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import contextlib
import io
import logging
import logging.handlers
import shutil
import tempfile

ORIG_FACTORY = logging.getLogRecordFactory()


class ListHandler(logging.Handler):
    def __init__(self, level=logging.NOTSET):
        super().__init__(level=level)
        self.items = []

    def emit(self, record):
        self.items.append(record)


def make_logger(name, level=logging.DEBUG):
    lg = logging.getLogger(name)
    lg.handlers.clear()
    lg.filters.clear()
    lg.propagate = False
    lg.setLevel(level)
    return lg


def rec_at(level, msg, lineno=1):
    return logging.LogRecord('adv', level, 'adv.py', lineno, msg, (), None)


def check_mh_cap_one_and_custom_shouldflush():
    t1 = ListHandler()
    m1 = logging.handlers.MemoryHandler(capacity=1, flushLevel=logging.ERROR, target=t1)
    lg1 = make_logger('devtips_mha_cap1')
    lg1.addHandler(m1)
    try:
        lg1.info('c1')
        mid = (len(m1.buffer), [r.getMessage() for r in t1.items])
        lg1.info('c2')
        end = (len(m1.buffer), [r.getMessage() for r in t1.items])
        sf_i = m1.shouldFlush(rec_at(logging.INFO, 'sf_i'))
        sf_e = m1.shouldFlush(rec_at(logging.ERROR, 'sf_e'))
    finally:
        lg1.handlers.clear()
        m1.close()
        t1.close()

    class OnlyTwo(logging.handlers.MemoryHandler):
        def shouldFlush(self, record):
            return len(self.buffer) >= 2

    t2 = ListHandler()
    m2 = OnlyTwo(capacity=10, flushLevel=logging.DEBUG, target=t2)
    lg2 = make_logger('devtips_mha_ontwo')
    lg2.addHandler(m2)
    try:
        lg2.error('err_one')
        b1 = (len(m2.buffer), [r.getMessage() for r in t2.items])
        lg2.info('info_two')
        b2 = (len(m2.buffer), [r.getMessage() for r in t2.items])
        ok = (mid == (0, ['c1']) and end == (0, ['c1', 'c2']) and sf_i is False and sf_e is True
              and b1 == (1, []) and b2 == (0, ['err_one', 'info_two']))
        return ok, (mid, end, sf_i, sf_e, b1, b2)
    except Exception as e:
        return False, type(e).__name__
    finally:
        lg2.handlers.clear()
        m2.close()
        t2.close()


def check_mh_level_kwarg_typeerror_and_setlevel():
    kw_err = None
    try:
        m_bad = logging.handlers.MemoryHandler(capacity=10, level=logging.WARNING)
        m_bad.close()
        kw_err = 'NO_ERR'
    except Exception as e:
        kw_err = type(e).__name__

    t = ListHandler(level=logging.DEBUG)
    mh = logging.handlers.MemoryHandler(capacity=10, flushLevel=logging.CRITICAL, target=t)
    def_level = mh.level
    mh.setLevel(logging.WARNING)
    lg = make_logger('devtips_mha_mhlvl', logging.DEBUG)
    lg.addHandler(mh)
    try:
        lg.info('skip_by_mh_level')
        after_lg_info = (len(mh.buffer), len(t.items))
        rec_low = rec_at(logging.INFO, 'direct_low')
        rv = mh.handle(rec_low)
        after_direct = len(mh.buffer)
        mh.flush()
        ok = (kw_err == 'TypeError' and def_level == 0 and after_lg_info == (0, 0)
              and rv is rec_low and after_direct == 1
              and [r.getMessage() for r in t.items] == ['direct_low'] and mh.level == logging.WARNING)
        return ok, (kw_err, def_level, after_lg_info, after_direct)
    except Exception as e:
        return False, type(e).__name__
    finally:
        lg.handlers.clear()
        mh.close()
        t.close()


def check_mh_target_none_and_settarget_replay():
    mh = logging.handlers.MemoryHandler(capacity=10, target=None)
    t = ListHandler()
    try:
        mh.handle(rec_at(logging.INFO, 'r1'))
        mh.handle(rec_at(logging.INFO, 'r2'))
        rv = mh.flush()
        retained = len(mh.buffer)
        mh.setTarget(t)
        mh.flush()
        after_set = (len(mh.buffer), [r.getMessage() for r in t.items])
        mh.close()
        target_none_after_close = mh.target is None
        ok = (rv is None and retained == 2 and after_set == (0, ['r1', 'r2']) and target_none_after_close)
        return ok, (retained, after_set, target_none_after_close)
    except Exception as e:
        return False, type(e).__name__
    finally:
        mh.close()
        t.close()


def check_filter_record_replacement_and_short_circuit():
    orig_rec = rec_at(logging.INFO, 'orig_msg')
    new_rec = rec_at(logging.INFO, 'repl_msg')
    h = ListHandler()
    seen_second = []
    h.addFilter(lambda r: new_rec)
    h.addFilter(lambda r: (seen_second.append(r), True)[1])
    rv = h.handle(orig_rec)

    h_int = ListHandler()
    h_int.addFilter(lambda r: 7)
    rec_int = rec_at(logging.INFO, 'int_msg')
    rv_int = h_int.handle(rec_int)

    h_v = ListHandler()
    order = []
    h_v.addFilter(lambda r: order.append('veto') or 0)
    h_v.addFilter(lambda r: (order.append('never'), True)[1])
    rv_v = h_v.handle(rec_at(logging.INFO, 'veto_me'))
    try:
        ok = (rv is new_rec and seen_second == [new_rec] and len(h.items) == 1 and h.items[0] is new_rec
              and h_int.items == [rec_int] and rv_int is rec_int
              and not rv_v and rv_v is False and h_v.items == [] and order == ['veto'])
        return ok, (rv is new_rec, seen_second == [new_rec], rv_int is rec_int, rv_v is False, order)
    finally:
        h.close(); h_int.close(); h_v.close()


def check_logger_level_gate_and_shared_record_mutation():
    lg_g = make_logger('devtips_mha_lggate', logging.WARNING)
    tr = []
    lg_g.addFilter(lambda r: (tr.append(r.getMessage()), True)[1])
    hg = ListHandler()
    lg_g.addHandler(hg)
    try:
        lg_g.info('below_lg_level')
        gate_res = (list(tr), len(hg.items))
    finally:
        lg_g.handlers.clear(); lg_g.filters.clear()
        hg.close()

    ids_seen = []
    tags_seen = []
    def f_first(r):
        ids_seen.append(id(r))
        r.mut_tag = getattr(r, 'mut_tag', '') + 'X'
        return False
    def f_second(r):
        ids_seen.append(id(r))
        tags_seen.append(getattr(r, 'mut_tag', 'NONE'))
        return True
    h1 = ListHandler(); h1.addFilter(f_first)
    h2 = ListHandler(); h2.addFilter(f_second)
    lg = make_logger('devtips_mha_sharedrec', logging.DEBUG)
    lg.addHandler(h1); lg.addHandler(h2)
    try:
        lg.info('shared_obj_msg')
        ok = (gate_res == ([], 0) and h1.items == [] and len(h2.items) == 1
              and h2.items[0].getMessage() == 'shared_obj_msg'
              and tags_seen == ['X'] and len(ids_seen) == 2 and ids_seen[0] == ids_seen[1])
        return ok, (gate_res, tags_seen, len(ids_seen) == 2 and ids_seen[0] == ids_seen[1])
    except Exception as e:
        return False, type(e).__name__
    finally:
        lg.handlers.clear()
        h1.close(); h2.close()


class BoomValue(logging.Handler):
    def emit(self, record):
        raise ValueError('adv_boom_value')


class SafeBoom(logging.Handler):
    def __init__(self):
        super().__init__()
        self.he_calls = 0
    def emit(self, record):
        try:
            raise ValueError('safe_boom_value')
        except ValueError:
            self.handleError(record)
    def handleError(self, record):
        self.he_calls += 1


def check_emit_exception_lock_release_and_loop_abort():
    boom = BoomValue()
    good = ListHandler()
    lg1 = make_logger('devtips_mha_ord1')
    lg1.addHandler(boom); lg1.addHandler(good)
    raised1 = False
    try:
        lg1.error('first_order')
    except ValueError:
        raised1 = True
    finally:
        lg1.handlers.clear()

    lock_free = boom.lock.acquire(blocking=False)
    if lock_free:
        boom.release()

    boom2 = BoomValue()
    good2 = ListHandler()
    lg2 = make_logger('devtips_mha_ord2')
    lg2.addHandler(good2); lg2.addHandler(boom2)
    raised2 = False
    try:
        lg2.error('second_order')
    except ValueError:
        raised2 = True
    finally:
        lg2.handlers.clear()

    safe = SafeBoom()
    good3 = ListHandler()
    lg3 = make_logger('devtips_mha_safe')
    lg3.addHandler(safe); lg3.addHandler(good3)
    try:
        ret = lg3.error('safe_call')
        ok = (raised1 and len(good.items) == 0 and lock_free
              and raised2 and len(good2.items) == 1
              and ret is None and safe.he_calls == 1 and len(good3.items) == 1)
        return ok, (raised1, len(good.items), lock_free, raised2, len(good2.items), safe.he_calls, len(good3.items))
    except Exception as e:
        return False, type(e).__name__
    finally:
        lg3.handlers.clear()
        boom.close(); good.close(); boom2.close(); good2.close(); safe.close(); good3.close()


class BadStream(io.StringIO):
    def write(self, s):
        raise RuntimeError('stream_write_boom_msg')


class CustomHEStream(logging.StreamHandler):
    def __init__(self, stream):
        super().__init__(stream)
        self.he_calls = 0
    def handleError(self, record):
        self.he_calls += 1


def check_handleerror_context_and_custom_override():
    base_h = logging.Handler()
    rec = rec_at(logging.ERROR, 'he_msg_token', lineno=7)
    orig_flag = logging.raiseExceptions
    out = {}
    try:
        for flag in (True, False):
            logging.raiseExceptions = flag
            cap = io.StringIO()
            with contextlib.redirect_stderr(cap):
                try:
                    raise ValueError('inner_he_boom')
                except ValueError:
                    rv = base_h.handleError(rec)
            txt = cap.getvalue()
            out[flag] = (rv is None, '--- Logging error ---' in txt, 'Traceback' in txt, 'ValueError' in txt, 'he_msg_token' in txt, txt == '')
        logging.raiseExceptions = True
        chs = CustomHEStream(BadStream())
        lg = make_logger('devtips_mha_chs')
        lg.addHandler(chs)
        cap2 = io.StringIO()
        with contextlib.redirect_stderr(cap2):
            lg.error('trigger_custom_he')
        custom_ok = (chs.he_calls == 1 and cap2.getvalue() == '' and logging.raiseExceptions is True)
        chs.close()
        lg.handlers.clear()
        ok = (out[True] == (True, True, True, True, True, False)
              and out[False] == (True, False, False, False, False, True) and custom_ok)
        base_h.close()
        return ok, out
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.raiseExceptions = orig_flag


def check_disable_extremes_and_cache_invalidation():
    lg = make_logger('devtips_mha_disx', 1)
    levels7 = [5, logging.DEBUG, logging.INFO, logging.WARNING, logging.ERROR, logging.CRITICAL, 60]
    lg2 = make_logger('devtips_mha_discache', logging.WARNING)
    try:
        v_base = [lg.isEnabledFor(lv) for lv in levels7]
        logging.disable(logging.CRITICAL)
        try:
            v_crit = [lg.isEnabledFor(lv) for lv in levels7]
        finally:
            logging.disable(logging.NOTSET)
        v_rest1 = [lg.isEnabledFor(lv) for lv in levels7]
        logging.disable(5)
        try:
            v_5 = [lg.isEnabledFor(lv) for lv in levels7]
        finally:
            logging.disable(logging.NOTSET)
        v_rest2 = [lg.isEnabledFor(lv) for lv in levels7]

        w_pair = [lg2.isEnabledFor(logging.INFO), lg2.isEnabledFor(logging.WARNING)]
        logging.disable(logging.WARNING)
        try:
            w_dis = [lg2.isEnabledFor(logging.INFO), lg2.isEnabledFor(logging.WARNING)]
        finally:
            logging.disable(logging.NOTSET)
        w_rest = [lg2.isEnabledFor(logging.INFO), lg2.isEnabledFor(logging.WARNING)]
        ok = (v_crit == [False, False, False, False, False, False, True]
              and v_5 == [False, True, True, True, True, True, True]
              and v_rest1 == v_base and v_rest2 == v_base
              and w_pair == [False, True] and w_dis == [False, False] and w_rest == w_pair)
        return ok, (v_crit, v_5, w_dis, v_base, v_rest1)
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.disable(logging.NOTSET)


def check_factory_positional_subclass_and_level_gate():
    calls = []
    got = []
    class BizRec(logging.LogRecord):
        pass
    class CapH(logging.Handler):
        def emit(self, record):
            got.append(record)
    def fac(*args, **kwargs):
        calls.append((len(args), len(kwargs)))
        return BizRec(*args)
    lg = make_logger('devtips_mha_facx', logging.ERROR)
    ch = CapH()
    lg.addHandler(ch)
    try:
        logging.setLogRecordFactory(fac)
        try:
            lg.info('below_gate')
            after_info = len(calls)
            lg.error('take_rec', extra={'biz_id': 'B9'})
            after_err = len(calls)
        finally:
            logging.setLogRecordFactory(ORIG_FACTORY)
        ok = (after_info == 0 and after_err == 1 and calls == [(9, 0)] and len(got) == 1
              and isinstance(got[0], BizRec) and got[0].biz_id == 'B9' and got[0].getMessage() == 'take_rec'
              and logging.getLogRecordFactory() is ORIG_FACTORY)
        return ok, (after_info, after_err, calls, isinstance(got[0], BizRec))
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.setLogRecordFactory(ORIG_FACTORY)
        lg.handlers.clear()
        ch.close()


class CountingBadStream(io.StringIO):
    def __init__(self):
        super().__init__()
        self.attempts = 0
    def write(self, s):
        self.attempts += 1
        raise RuntimeError('stream_write_boom_msg')


def check_streamhandler_dynamic_flag_and_handler_level():
    cs = CountingBadStream()
    sh = logging.StreamHandler(stream=cs)
    lg = make_logger('devtips_mha_shdyn', logging.DEBUG)
    lg.addHandler(sh)
    orig_flag = logging.raiseExceptions
    res = {}
    try:
        for flag in (False, True):
            logging.raiseExceptions = flag
            cap = io.StringIO()
            with contextlib.redirect_stderr(cap):
                try:
                    lg.error('dynamic_flag_msg')
                    raised = False
                except Exception:
                    raised = True
            res[flag] = (raised, cap.getvalue() == '', 'stream_write_boom_msg' in cap.getvalue())
        a_err = cs.attempts
        logging.raiseExceptions = False
        sh.setLevel(logging.CRITICAL)
        with contextlib.redirect_stderr(io.StringIO()):
            lg.error('below_sh_level')
        a_crit_skip = cs.attempts
        with contextlib.redirect_stderr(io.StringIO()):
            lg.critical('at_sh_level')
        a_crit_hit = cs.attempts
        ok = (res[False] == (False, True, False) and res[True] == (False, False, True)
              and a_err == 2 and a_crit_skip == 2 and a_crit_hit == 3 and sh.level == logging.CRITICAL)
        return ok, (res, a_err, a_crit_skip, a_crit_hit)
    except Exception as e:
        return False, type(e).__name__
    finally:
        logging.raiseExceptions = orig_flag
        lg.handlers.clear()
        sh.close()


def main():
    work_dir = tempfile.mkdtemp(prefix='devtips_mha_')
    results = []
    try:
        checks = [
            ('mh_cap_one_and_custom_shouldflush', check_mh_cap_one_and_custom_shouldflush),
            ('mh_level_kwarg_typeerror_and_setlevel', check_mh_level_kwarg_typeerror_and_setlevel),
            ('mh_target_none_and_settarget_replay', check_mh_target_none_and_settarget_replay),
            ('filter_record_replacement_and_short_circuit', check_filter_record_replacement_and_short_circuit),
            ('logger_level_gate_and_shared_record_mutation', check_logger_level_gate_and_shared_record_mutation),
            ('emit_exception_lock_release_and_loop_abort', check_emit_exception_lock_release_and_loop_abort),
            ('handleerror_context_and_custom_override', check_handleerror_context_and_custom_override),
            ('disable_extremes_and_cache_invalidation', check_disable_extremes_and_cache_invalidation),
            ('factory_positional_subclass_and_level_gate', check_factory_positional_subclass_and_level_gate),
            ('streamhandler_dynamic_flag_and_handler_level', check_streamhandler_dynamic_flag_and_handler_level),
        ]
        for key, fn in checks:
            ok, detail = fn()
            results.append((key, ok is True, detail))
        bad = [r for r in results if not r[1]]
        if bad or len(results) != 10:
            for k, ok, detail in results:
                d = str(detail).encode('ascii', 'backslashreplace').decode('ascii')
                sys.stderr.write(f'FAIL {k} {ok} {d}\n')
            sys.exit(1)
        sys.stdout.write(''.join(f'{k}=true\n' for k, _, _ in results))
    finally:
        logging.setLogRecordFactory(ORIG_FACTORY)
        logging.raiseExceptions = True
        logging.disable(logging.NOTSET)
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mh_cap_one_and_custom_shouldflush=true
mh_level_kwarg_typeerror_and_setlevel=true
mh_target_none_and_settarget_replay=true
filter_record_replacement_and_short_circuit=true
logger_level_gate_and_shared_record_mutation=true
emit_exception_lock_release_and_loop_abort=true
handleerror_context_and_custom_override=true
disable_extremes_and_cache_invalidation=true
factory_positional_subclass_and_level_gate=true
streamhandler_dynamic_flag_and_handler_level=true
```

先看缓冲策略扩展与目标绑定：`mh_cap_one_and_custom_shouldflush=true` 确认容量 1 时每条记录立即入目标且缓冲为 0，shouldFlush 对空缓冲 INFO 为 False、ERROR 为 True；子类把 shouldFlush 改为仅看缓冲满 2 条后，尽管构造 flushLevel 给的是 DEBUG 极低值，单条 ERROR 仍留缓冲，直到第二条 INFO 进入才按序交付两条。这说明 BufferingHandler.emit 先 append 再调 self.shouldFlush，重写该方法能完全接管默认触发条件。`mh_level_kwarg_typeerror_and_setlevel=true` 验证多传 level 抛 TypeError、默认 level 为 0，setLevel(WARNING) 后 logger.info 被 Logger 层拦下缓冲为 0，而手工 handle 传 INFO 返回原记录并入缓冲，flush 后送达目标。`mh_target_none_and_settarget_replay=true` 显示 target 为 None 时 flush 返回 None 且缓冲保留 2 条，setTarget 后 flush 交付 r1、r2 并清零缓冲，close 后 target 为 None。

接下来两条讲过滤器返回协议与记录共享：`filter_record_replacement_and_short_circuit=true` 中首个过滤器返回新 LogRecord 后，后续过滤器与 emit 都拿到替换对象且 handle 返回它；返回整数 7 时 handle 返回原 LogRecord；返回 0 时立即短路返回 False，后续过滤器与 emit 均不执行。`logger_level_gate_and_shared_record_mutation=true` 中 logger 级别 WARNING 时 info 连 logger 过滤器都没触发；另一个 logger 上第一个过滤器写入 mut_tag 为 X 后返回 False，第二个过滤器仍读到 X 并放行，两次过滤对象 id 相同，证明共享同一记录实例。`emit_exception_lock_release_and_loop_abort=true` 显示裸抛错处理器在前时业务收到 ValueError、后一个正常处理器收 0 条，而处理器锁可立即非阻塞获取说明 finally 已释放锁；正常处理器在前则先收 1 条。换成 emit 内捕获异常并转交 handleError 的 SafeBoom 在前时，logger 调用正常返回、handleError 计 1 次，后续正常处理器照常收到记录。

`handleerror_context_and_custom_override=true` 验证 handleError 的上下文与接管：在捕获 ValueError 的 except 块内调用基类 handleError，开关为 True 时返回 None 且内存 stderr 同时含 Logging error 标记、Traceback、异常类名与记录文本，False 时 stderr 为空也返回 None。子类重写 handleError 只计数不调父类后，即使开关为 True，写流失败也只计 1 次且 stderr 全空。`disable_extremes_and_cache_invalidation=true` 中 logger 级别设为自定义 1 排除父级干扰，预热缓存后 disable(CRITICAL) 得到仅 60 级为 True 的向量（50 本身被禁），disable(5) 得到仅 5 被禁的向量，恢复后都与基线一致；另一台 WARNING 级 logger 在禁用 WARNING 时已缓存为 True 的 30 级判断立刻变 False，证明缓存被同步清理。`factory_positional_subclass_and_level_gate=true` 里 logger 级别 ERROR 时 info 不触发工厂（计数 0），error 触发一次且记录为 9 位置参数 0 关键字参数；返回 BizRec 子类后下游拿到该子类实例且 extra 的 biz_id 已写入，原工厂引用已恢复。

最后 `streamhandler_dynamic_flag_and_handler_level=true` 用同一个 StreamHandler 实例先后切开关验证动态读取：False 时 stderr 为空、True 时 stderr 非空含 stream_write_boom_msg，两次业务都不抛异常，说明开关在每次 handleError 时现读，不是构造时快照。随后把该 StreamHandler 的 level 调为 CRITICAL，在开关 False 下发 ERROR 写流尝试次数不变，发 CRITICAL 恰好增加 1 次，证明经 Logger 分发时目标自身 level 正常工作。把这条与 basic 的缓冲转发对照，整套级别模型就彻底清晰了：经过 Logger 分发的记录依次受 logger 级别、全局 disable 与目标处理器 level 约束；而绕过 Logger 分发直接调 handle 的路径（含 MemoryHandler 刷新与手工调用），处理器 level 不再参与判断，只有过滤器、emit 实现与 handleError 约定继续生效。工程实践中写自定义 Handler，建议在 emit 内做纯粹发送并自己捕获 Exception 调 self.handleError，监控上报走独立不抛错的通道，测试收尾统一恢复 raiseExceptions、disable 与工厂引用三个全局状态，避免跨用例污染。

## 注意事项与适用边界

- 观察缓冲条数时脚本读取了内部 buffer 列表长度，Python 3.13 实测稳定，跨大版本升级建议优先断言目标可见输出与发射次数。
- 测试中所有 logger 均使用独立名称并隔离了向根 logger 冒泡，清理时同步移除挂载与过滤器；生产复用 logger 前先检查残留挂载。
- handleError 默认实现读取当前活动异常并遍历调用栈，必须在异常处理块内调用；在 except 外手动调用会因无活动异常抛 AttributeError。
- 自定义 Handler 在 emit 里捕获异常并上报监控时，上报通道本身不能再抛错，否则二次异常会沿基类 handle 直接抛回业务主流程。

