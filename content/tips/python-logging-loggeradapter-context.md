---
title: logging.LoggerAdapter 实测：extra 覆盖调用方 extra 的坑、嵌套适配器覆盖顺序、process 合并与 KeyError
  保留字
slug: python-logging-loggeradapter-context
summary: 实测 LoggerAdapter extra 注入与覆盖语义、嵌套行为、process 定制与过滤器配合。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-15'
publishedAt: '2026-10-15'
tags:
- python
- logging
- loggeradapter
- 日志
- 上下文
---

`logging.LoggerAdapter` 是标准库 `logging` 里的轻量上下文包装器：给它一个底层 logger 和一个 `extra` 字典，之后通过它打日志时，这些 `extra` 字段会被塞进每条 `LogRecord` 的属性里，供格式化字符串（如 `'%(request_id)s %(message)s'`）或日志处理器读取。

如果你以为「适配器的 `extra` 是底层 extra，调用时传的 `extra=` 是单次 extra，两者自然合并、调用方同名键覆盖默认值」，那你写出的日志里会**悄悄丢掉所有调用点单次传入的字段**！我们用自定义内存 Handler 捕获真实 `LogRecord` 对象，在 Python 3.13.10 上做了一组实验，发现了三个文档不太显眼、线上排查极其头疼的真实行为：

第一，**默认 `process()` 是「整体替换」而不是合并 `extra`**。它的默认实现就是 `kwargs["extra"] = self.extra`。因此 `adapter.info("msg", extra={"request_id": "call-99", "extra_tag": "t1"})` 传进去的 `extra` **会被整个丢弃**：落进 `LogRecord` 的 `request_id` 仍是适配器里的 `'req-123'`，而单次传的 `extra_tag` **根本没出现在 record 上**（实测为 `None`）！想让单次 `extra` 生效或合并，必须自己子类化重写 `process`（本文给出实测通过的合并写法）。

第二，**嵌套包装 `LoggerAdapter(内层adapter, 外层extra)` 时，默认也是内层 `extra` 覆盖外层 `extra`**！链路上每次 `process` 都把 `kwargs['extra']` 重写成自己的 `self.extra`，外层先写进 `kwargs['extra']` 的内容传到内层时又被内层 `process` 整个替换掉。实测外层设 `{'layer': 'outer'}`、内层设 `{'request_id': ..., 'user': ...}` 包装后打日志，最终 record 上有 `request_id` 和 `user`，**唯独外层的 `layer` 不见了**（同时 `外层实例.extra` 属性字典本身只含自己的 `{'layer': 'outer'}`，内存里并没有合并字典）！

第三，**`extra` 里放了 `LogRecord` 保留属性名（如 `'name'`、`'levelname'`、`'message'`）会当场抛 `KeyError` 且整条日志不发射**：实测 `extra` 含 `'name'` 时抛出 `KeyError`，`exc.args[0]` 精确为 `"Attempt to overwrite 'name' in LogRecord"`，底层 Handler 根本没收到这条 record。此外 `super().process(msg, kwargs)` 返回的 `kwargs['extra']` 指向的是 **`self.extra` 字典本身（没有拷贝）**——在自定义 `process` 里往它原地写键会反过来污染适配器的共享字典！

本文全部结论均来自内存 Handler 捕获的真实 `LogRecord`（不碰文件、不发网络日志），覆盖级别方法、`isEnabledFor`、格式化参数与 `process` 顺序、`exc_info`/`stack_info` 透传、过滤器读取 `extra` 字段、`propagate` 传播以及调用点 `funcName` 归属。

## 操作与核心参数

核心示例用内存 Handler 捕获真实 `LogRecord`，对比默认覆盖与自定义合并 `process`，并演示保留字冲突报错：

```python
import logging

class ListHandler(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []
    def emit(self, record):
        self.records.append(record)

lg = logging.getLogger('demo_loggeradapter_core')
old_handlers = list(lg.handlers)
old_level, old_prop = lg.level, lg.propagate
h = ListHandler()
lg.handlers[:] = [h]
lg.setLevel(logging.DEBUG)
lg.propagate = False
try:
    ad = logging.LoggerAdapter(lg, {'request_id': 'adapter-rid', 'user': 'alice'})
    ad.info('hello %s', 'world', extra={'request_id': 'caller-rid', 'once_tag': 'ONLY_ONCE'})
    r0 = h.records[-1]
    print('msg:', r0.getMessage(), 'request_id:', r0.request_id, 'has once_tag:', hasattr(r0, 'once_tag'))

    class MergeAdapter(logging.LoggerAdapter):
        def process(self, msg, kwargs):
            kw = dict(kwargs)
            ex = dict(self.extra)
            ex.update(kw.get('extra') or {})
            kw['extra'] = ex
            return msg, kw

    ma = MergeAdapter(lg, {'request_id': 'adapter-rid', 'service': 'billing'})
    ma.info('pay %d', 99, extra={'request_id': 'caller-rid', 'once_tag': 'KEPT'})
    r1 = h.records[-1]
    print('merged msg:', r1.getMessage(), 'request_id:', r1.request_id, 'service:', r1.service, 'once_tag:', r1.once_tag)

    na = logging.LoggerAdapter(ad, {'outer_layer': 'OUT'})
    na.info('nested test')
    r2 = h.records[-1]
    print('nested inner rid:', r2.request_id, 'has outer_layer:', hasattr(r2, 'outer_layer'))

    try:
        logging.LoggerAdapter(lg, {'name': 'bad'}).info('bad key')
    except KeyError as exc:
        print('reserved key KeyError args0:', exc.args[0])
finally:
    lg.handlers[:] = old_handlers
    lg.setLevel(old_level)
    lg.propagate = old_prop
```

| Python 3.13.10 实测精确行为 | 直觉预期 | Python 3.13.10 实测精确行为 |
|---|---|---|
| 构造与基础字段注入 | `ad = logging.LoggerAdapter(logger, extra_dict)` 后调用 `ad.info(...)` | 通过 `ad.info('hello %s', 'world')` 产生的 `LogRecord`：`.getMessage()` 为格式化后的 `'hello world'`，`.msg` 仍是**未格式化的原始模板** `'hello %s'`，`.args` 是元组 `('world',)`，`.request_id`、`.user` 等于适配器 `extra` 中的值；`ad.logger` 指向传入的底层 logger（直接包 Logger 时 `ad.logger is lg` 为 True），`ad.manager is lg.manager` 为 True，record 的 `.name` 等于底层 logger 名字 |
| 调用时额外传 `extra=` 关键字参数 | 以为会合并进 `self.extra`，同名键以调用方为准 | **默认完全不合并**：`ad.warning("warn", extra={"extra_tag": "t1", "request_id": "req-override"})` 后 record 的 `request_id` 仍是适配器固定值 `'req-123'`，适配器的 `user` 仍为 `'alice'`，而调用方传的 `extra_tag` **在 record 上不存在**（`getattr(r, 'extra_tag', None)` 为 `None`）！原因是默认 `process(msg, kwargs)` 直接执行 `kwargs["extra"] = self.extra` |
| 重写 `process(self, msg, kwargs)` 做合并 | 子类自定义合并逻辑 | 重写 `process` 返回 `(msg, kwargs)` 元组即可控制最终下发内容：先复制 `dict(self.extra)` 再用 `ex.update(kwargs.get('extra') or {})` 合并调用方 `extra`（让调用方同名键优先），写进新 `kw` 副本返回——实测合并后 `service` 保留适配器值、`request_id` 变成调用方的 `'call-rid'`、单次 `custom_k` 也在；调用方完全没传 `extra` 时只写 `kw.get('extra') or {}` 也不会报 `KeyError` |
| `process` 修改消息模板文本 | 在 `process` 里给消息加前缀 | 返回 `f"[{self.extra['request_id']}] {msg}"` 形式的字符串后，消息前缀会进入最终 record；同时 **`process` 收到的 `msg` 是尚未做 `%` 参数格式化的原始模板**（实测收到 `'raw %s value'` 而不是 `'raw 42 value'`），只要 `args` 参数正常传递，返回的修改后模板仍会按原参数格式化（如前缀后 `code=%d` 最终变成 `[p9] code=...` 对应值） |
| `debug`/`info`/`warning`/`error`/`critical` 级别与 `isEnabledFor` | 级别与底层 logger 一致 | 五个级别方法依次发出的 `record.levelno` 精确为 `[10, 20, 30, 40, 50]`；`ad.isEnabledFor(level)` 委托底层 logger 判断：把底层 logger `setLevel(WARNING)` 后 `isEnabledFor(DEBUG)` 为 False、`isEnabledFor(WARNING)` 为 True（`ad.manager` 与底层 `lg.manager` 相同）；用空 `extra` `{}` 包装时不会往 record 塞多余字段，record 的 `name` 仍是底层 logger 名 |
| 嵌套包装 `LoggerAdapter(inner_ad, outer_extra)` | 以为两层 `extra` 自动合并都能保留 | 实测链路：外层实例 `.logger` 是内层适配器（`na.logger is ad` True，而 `na.logger.logger is lg` 直达底层 Logger）；`na.extra` 属性字典本身只有外层自己的字典（如 `{'layer': 'outer'}`）。但打日志时外层 `process` 先把 `kwargs['extra']` 设成外层 extra，调用内层适配器时内层默认 `process` 又把它覆盖成内层 extra——最终 record 上**只有内层字段（`request_id`、`user`），外层的 `layer` 字段丢失**！ |
| `extra` 键撞上 `LogRecord` 内建字段名 | 以为自定义字段名随便起都能塞进去 | 若 `self.extra` 含 `'name'`（其他在初始化时写入 `LogRecord.__dict__` 的字段如 `levelno`、`lineno`、`pathname`、`msg`、`args` 等同理会冲突；完整保留键可用 `logging.makeLogRecord({}).__dict__` 查看），`Logger.makeRecord` 组装 record 时会抛 **`KeyError`**，其 `args[0]` 精确为 `Attempt to overwrite 'name' in LogRecord`（`str(exc)` 外层多一层 repr 引号）；并且异常发生在 record 交给 Handler 之前，**Handler 收不到这条日志**，捕获后已有 Handler 的记录数不变！ |
| `exc_info=True` 与 `stack_info=True` 透传 | 包装器会不会把异常堆栈参数吃掉？ | 默认 `process` 只替换 `kwargs['extra']`，**不动 `kwargs` 里的其他键**，因此 `exc_info` 与 `stack_info` 原样透传：在真实 `try/except ValueError` 块里调 `ad.error('caught', exc_info=True)`，record `.exc_info` 非空、首元素 `is ValueError` 且异常对象 `str` 为原始消息；`ad.info(..., stack_info=True)` 后 `record.stack_info` 是非空字符串且含 `'Stack'` 栈文本 |
| `process` 中 `super().process` 的字典引用共享陷阱 | 以为 `super().process(msg, kwargs)` 返回的 `kwargs['extra']` 是独立副本 | 默认 `process` 直接把 `self.extra` 对象赋给 `kwargs['extra']`，**不做拷贝**：在子类 `process` 中 `super()` 返回后比较 `kwargs['extra'] is self.extra` 实测为 **True**；如果你在子类里直接往这个字典原地塞新键（如 `kwargs['extra']['touched'] = True`），**适配器的 `self.extra` 字典本身也被加上了这个键**，后续所有日志都会带着它！所以自定义 `process` 里改字典前务必先 `kwargs['extra'] = dict(kwargs['extra'])` 拷贝一份（只改 `kwargs` 键绑定而不原地改字典内容才不会污染） |
| 反向隔离：`LogRecord` 上的字段修改不影响 `self.extra` | record 的字段与 `self.extra` 是不是同一存储？ | 虽然 `kwargs['extra']` 指向 `self.extra`，但 `Logger.makeRecord` 是把 `extra` 字典里的键值**逐项复制进 `record.__dict__`** 的——所以日志发出后修改 `record.orig_k = 'changed'`，再查适配器 `self.extra['orig_k']` 仍是原值 `'initial_v'`，单向复制互不污染 |
| 重赋值 `ad.extra = 新字典` 的作用范围 | 换 `extra` 字典会不会改写历史 record？ | 重赋值 `ad.extra` 属性只影响**之后**发出的日志：换字典前发出的 record 仍保留旧字段 `old_k`，之后发出的 record 带新字段 `new_ctx` 且不再含 `old_k`（因为 record 已经拿到自己的一份键值拷贝，而后续 `process` 每次读取当前 `self.extra`） |
| 调用者位置信息（`funcName`）与 Logger 过滤器 | 包装一层后日志显示的函数名会不会变成 `logger.py` 内部函数？过滤器能看到 `extra` 字段吗？ | 实测封装在辅助函数 `emit_via_helper` 里调用 `ad.info(...)`，record 的 `.funcName` 精确等于 `'emit_via_helper'`（调用点定位穿透了适配器内部帧，正确指向业务调用函数）；给底层 logger 添加 `logger.addFilter(fn)` 后，过滤器收到的 `record` 上**已经带有 `extra` 字段**（过滤器里直接读 `getattr(rec, 'tenant', None)` 判断丢弃/放行有效——实测被过滤掉的 record 根本不进 Handler） |
| `propagate` 传播到父 logger | 适配器日志会不会沿 logger 树向上冒泡？ | `LoggerAdapter` 本身不处理 `propagate`，日志最终由底层 logger 发射并遵循底层 `lg.propagate`：底层 logger 挂自己的 Handler 时，`propagate=False` 只进自己的 Handler（父级/root Handler 计数不变），把 `lg.propagate` 改成 True 后同一条适配器日志同时送达父级（如 root）Handler（实测父级捕获数从 0 变 1） |

## 实测场景：在 Web 服务里给每个请求的日志自动注入 `request_id` 与用户信息，同时支持业务点补充单次上下文

假设你的 Python Web 服务（Flask/Django/自研框架均可）希望在处理请求 A 时打的所有日志都自动带上 `request_id` 和 `user_id`，格式化成 JSON 或键值对输出到日志平台方便按请求链路检索。用 `LoggerAdapter` 做请求级日志包装非常自然，但结合上面实测的坑，要按下面四点落地才不会翻车。

**1. 不要用「嵌套多层默认 LoggerAdapter」来叠加多层上下文（如全局层 → 请求层 → 模块层）。** 直觉上你可能会写 `req_logger = LoggerAdapter(base_logger, {'request_id': rid})`，然后某个子模块里再包一层 `sub_logger = LoggerAdapter(req_logger, {'module': 'payment'})`，以为打日志出来同时有 `request_id` 和 `module`——实测**外层的 `module` 会丢**（默认 `process` 整体替换 `kwargs['extra']`，内层覆盖外层）！同样**不要在调用 `adapter.info(...)` 时传 `extra={'step': ...}` 期望合并**——默认会把单次传的 `step` 整个丢掉！这两种「静默丢字段」最危险的地方在于：开发时如果你只看了 `request_id` 有没有，没注意单次传的字段没出来，上线后查问题才发现关键业务标签全没了。

**2. 一劳永逸的正确解法：统一实现一个合并语义的自定义 `ContextAdapter`。** 写一个小型公共子类继承 `LoggerAdapter`，重写 `process` 时始终用**新字典**合并而不是原地修改 `self.extra`：
- 把 `self.extra` 拷贝到新字典 `merged_extra = dict(self.extra)`；
- 把调用方传进来的 `extra = kwargs.get('extra')`（若存在且是字典）用 `merged_extra.update(extra)` 覆盖合并（约定好「单次调用优先」还是「固定字段不可被单次覆盖」——通常让调用方覆盖更方便临时排查）；
- 同时如果你还想支持嵌套 `LoggerAdapter`（别人传进来的底层 `logger` 可能也是 `LoggerAdapter`），确保 `process` 链上每层都在 `kwargs['extra']` 上做**累积合并**而不是替换：在子类里先让 `kwargs['extra'] = merged_extra`（此时含当前层合并值）再交给底层 `.log`（若底层还是适配器，下一层 `process` 也按合并逻辑处理，外层字段就不会被内层冲掉）——但注意：如果内层仍是未重写的**标准** `LoggerAdapter`，它最后还是会整体覆盖！所以最稳的工程纪律是：**项目里统一只用你自定义的合并版适配器类，禁止把未改造的原生 `LoggerAdapter` 混进包装链**，或者干脆在入口一次性 `ContextAdapter(base_logger, all_context_dict)` 扁平构造（推荐最外层用扁平 `dict` 合并出完整上下文构造一层适配器，避免多层嵌套链）。

**3. 键名避开 `LogRecord` 保留属性，用统一前缀防冲突。** 既然 `extra` 里放 `'name'`、`'levelno'`、`'msg'`、`'args'`、`'pathname'`、`'lineno'`、`'funcName'` 等 `LogRecord` 初始化已存在的内建字段名会抛 `KeyError` 导致**日志整条丢失**（完整字段集可用 `logging.makeLogRecord({}).__dict__.keys()` 打印核对），业务自定义字段建议加统一前缀（例如 `ctx_request_id`、`ctx_user_id`、`ctx_tenant`），或者在自定义 `process` 里检查键名是否与保留集合冲突并在开发环境给出醒目提示，比线上静默吞日志好得多。格式化器里同步写 `'%(ctx_request_id)s %(message)s'`（注意若日志格式串引用了 `extra` 里才有的键，那么**绕过适配器直接用原生 logger 打的日志没有这个键**，格式化时会报 `KeyError` 格式化异常——所以同一条 logger 上混用「带适配器日志」和「不带适配器直接 logger.info」时，格式串里引用的上下文键要么全logger都带，要么使用 JSON 序列化器对缺失字段给默认值/空串，或者在 logger 上配一个给默认值的过滤器先补齐缺失键！）。这一点非常重要：标准 `logging` 的 `%(key)s` 格式化要求**每条 record 都有该键**，过滤器里用 `if not hasattr(record, 'ctx_request_id'): record.ctx_request_id = '-'` 给裸 logger 日志补默认值是生产上极常用的防炸手段。

**4. `exc_info`、异常堆栈与异步并发上下文注意事项。** 在 `except` 块里排查问题时，直接用 `adapter.error('处理失败', exc_info=True)` 或 `adapter.exception('处理失败')`（`LoggerAdapter` 也支持 `.exception(...)` 便捷方法，级别为 ERROR 且带异常堆栈），实测 `exc_info=True` 会原样透传给底层 logger 并完整记录 `record.exc_info`——不要因为重写了 `process` 时随手 `kwargs = {'extra': ...}` 新建了只含 `extra` 的字典而**把 `exc_info` 参数漏丢了**！自定义 `process` 里务必像我们示例那样写 `kw = dict(kwargs)`（保留 `kwargs` 里已有的 `exc_info`、`stack_info` 等全部原始键）再改 `kw['extra']`。

最后提醒跨请求并发场景：`LoggerAdapter` 实例本身持有 `self.extra` 字典，**千万不要把同一个全局单例适配器在并发请求间共享、然后每个请求去改它的 `.extra` 属性**——多线程/协程交错时请求 A 会串到请求 B 的 `request_id`！正确做法是每个请求上下文（或每次任务）**新建一个独立的适配器实例**（轻量对象，构造只是存引用和字典，开销极小），或者基于 `contextvars` 在自定义 `process` 中读取当前协程上下文变量动态生成 `extra`（这样连每个请求新建适配器都省了，天然按异步上下文隔离）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import logging


class ListHandler(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)


class MergeAdapter(logging.LoggerAdapter):
    def process(self, msg, kwargs):
        kw = dict(kwargs)
        ex = dict(self.extra)
        user_ex = kw.get('extra') or {}
        ex.update(user_ex)
        kw['extra'] = ex
        return msg, kw


class PrefixAdapter(logging.LoggerAdapter):
    def process(self, msg, kwargs):
        return f"[{self.extra['request_id']}] {msg}", kwargs


def main():
    checks = {}
    lg = logging.getLogger('devtips_loggeradapter_basic_unique')
    h = ListHandler()
    old_handlers = list(lg.handlers)
    old_level = lg.level
    old_prop = lg.propagate
    lg.handlers[:] = [h]
    lg.setLevel(logging.DEBUG)
    lg.propagate = False
    try:
        ad = logging.LoggerAdapter(lg, {'request_id': 'req-123', 'user': 'alice'})
        ad.info('hello %s', 'world')
        r0 = h.records[-1]
        checks['adapter_injects_extra_fields_and_keeps_msg_template_and_args_tuple_bool'] = (
            len(h.records) == 1 and r0.getMessage() == 'hello world'
            and r0.msg == 'hello %s' and r0.args == ('world',)
            and r0.request_id == 'req-123' and r0.user == 'alice'
        )

        ad.warning('warn msg', extra={'extra_tag': 't1', 'request_id': 'req-override'})
        r1 = h.records[-1]
        checks['default_process_replaces_caller_extra_entirely_with_adapter_extra_bool'] = (
            r1.request_id == 'req-123' and r1.user == 'alice' and getattr(r1, 'extra_tag', None) is None
        )

        h.records.clear()
        ad.debug('d')
        ad.info('i')
        ad.warning('w')
        ad.error('e')
        ad.critical('c')
        levelnos = [r.levelno for r in h.records]
        checks['level_methods_emit_debug_info_warning_error_critical_levelnos_bool'] = (
            levelnos == [10, 20, 30, 40, 50]
        )

        lg.setLevel(logging.WARNING)
        not_dbg = not ad.isEnabledFor(logging.DEBUG)
        yes_warn = ad.isEnabledFor(logging.WARNING)
        lg.setLevel(logging.DEBUG)
        checks['isenabledfor_respects_underlying_logger_level_and_manager_shared_bool'] = (
            not_dbg and yes_warn and ad.isEnabledFor(logging.DEBUG)
            and ad.manager is lg.manager and ad.logger is lg
        )

        ma = MergeAdapter(lg, {'service': 'auth', 'request_id': 'base-rid'})
        ma.info('op %d', 7, extra={'request_id': 'call-rid', 'custom_k': 'cv'})
        rm = h.records[-1]
        checks['custom_process_merges_extras_with_call_site_extra_winning_key_conflicts_bool'] = (
            rm.getMessage() == 'op 7' and rm.service == 'auth'
            and rm.request_id == 'call-rid' and rm.custom_k == 'cv'
        )

        pa = PrefixAdapter(lg, {'request_id': 'p9'})
        pa.error('boom')
        rp = h.records[-1]
        checks['custom_process_can_rewrite_message_prefix_before_emission_bool'] = (
            rp.getMessage() == '[p9] boom'
        )

        na = logging.LoggerAdapter(ad, {'layer': 'outer'})
        na.info('nested msg')
        rn = h.records[-1]
        checks['nested_default_adapters_inner_extra_wins_and_outer_extra_dropped_bool'] = (
            na.logger is ad and na.logger.logger is lg
            and rn.request_id == 'req-123' and rn.user == 'alice'
            and not hasattr(rn, 'layer')
        )

        checks['outer_adapter_extra_dict_attribute_only_contains_own_outer_dict_bool'] = (
            dict(na.extra) == {'layer': 'outer'}
            and ad.extra.get('request_id') == 'req-123' and ad.extra.get('user') == 'alice'
        )

        ad_bad = logging.LoggerAdapter(lg, {'name': 'bad-name'})
        count_before_bad = len(h.records)
        bad_err = None
        try:
            ad_bad.info('collides with LogRecord.name')
        except Exception as exc:
            bad_err = exc
        checks['reserved_logrecord_name_key_in_extra_raises_keyerror_without_emitting_bool'] = (
            isinstance(bad_err, KeyError)
            and len(bad_err.args) == 1
            and bad_err.args[0] == "Attempt to overwrite 'name' in LogRecord"
            and len(h.records) == count_before_bad
        )

        ad_empty = logging.LoggerAdapter(lg, {})
        ad_empty.info('plain through empty adapter')
        re0 = h.records[-1]
        lg.info('direct logger call')
        r_direct = h.records[-1]
        checks['empty_extra_adapter_adds_no_extra_fields_and_record_name_matches_logger_bool'] = (
            not hasattr(re0, 'request_id') and not hasattr(re0, 'user')
            and r_direct.name == lg.name and re0.name == lg.name
        )
    finally:
        lg.handlers[:] = old_handlers
        lg.setLevel(old_level)
        lg.propagate = old_prop

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
adapter_injects_extra_fields_and_keeps_msg_template_and_args_tuple_bool=true
default_process_replaces_caller_extra_entirely_with_adapter_extra_bool=true
level_methods_emit_debug_info_warning_error_critical_levelnos_bool=true
isenabledfor_respects_underlying_logger_level_and_manager_shared_bool=true
custom_process_merges_extras_with_call_site_extra_winning_key_conflicts_bool=true
custom_process_can_rewrite_message_prefix_before_emission_bool=true
nested_default_adapters_inner_extra_wins_and_outer_extra_dropped_bool=true
outer_adapter_extra_dict_attribute_only_contains_own_outer_dict_bool=true
reserved_logrecord_name_key_in_extra_raises_keyerror_without_emitting_bool=true
empty_extra_adapter_adds_no_extra_fields_and_record_name_matches_logger_bool=true
```

![logging.LoggerAdapter 实测：extra 覆盖调用方 extra 的坑、嵌套适配器覆盖顺序、process 合并与 KeyError 保留字 终端实测输出截图](/images/python-logging-loggeradapter-context-output.png)

基础脚本通过自定义 `ListHandler(logging.Handler)` 在 `emit` 中把真实 `LogRecord` 追加到列表捕获日志，在 `try/finally` 中完整恢复底层 logger 的 `handlers`、`level`、`propagate` 原值，共 10 个检查键全部为 `true`。

前三条验证默认注入与核心覆盖坑：`adapter_injects_extra_fields_and_keeps_msg_template_and_args_tuple_bool=true` 验证 `getMessage()`、`msg` 模板、`args` 元组与 `extra` 字段全部正确；`default_process_replaces_caller_extra_entirely_with_adapter_extra_bool=true` 明确证实调用方传的 `extra` 被整体替换（`request_id` 仍是适配器的、单次 `extra_tag` 丢失）；`level_methods_emit_debug_info_warning_error_critical_levelnos_bool=true` 核对五个级别方法 `levelno` 序列精确为 `[10, 20, 30, 40, 50]`。

第四条检查启用判断与内部委托：`isenabledfor_respects_underlying_logger_level_and_manager_shared_bool=true` 切换底层 logger 级别验证 `isEnabledFor` 跟随变化，同时确认 `manager` 共享与 `.logger` 指向。

第五到第八条验证 `process` 定制与嵌套：`custom_process_merges_extras_with_call_site_extra_winning_key_conflicts_bool=true` 证明自定义 `process` 合并后适配器字段与单次字段都在且同名冲突由调用方获胜；`custom_process_can_rewrite_message_prefix_before_emission_bool=true` 验证消息模板前缀改写生效；`nested_default_adapters_inner_extra_wins_and_outer_extra_dropped_bool=true` 同时确认嵌套链 `.logger` 引用关系和最终 record 内层 `extra` 留存、外层 `layer` 缺失；`outer_adapter_extra_dict_attribute_only_contains_own_outer_dict_bool=true` 核对 `na.extra` 字典本身只存外层字典。

最后两条看保留字冲突与空上下文基线：`reserved_logrecord_name_key_in_extra_raises_keyerror_without_emitting_bool=true` 捕获精确 `KeyError`（`args[0]` 等于保留字提示消息）且 Handler 未多收 record；`empty_extra_adapter_adds_no_extra_fields_and_record_name_matches_logger_bool=true` 确认空 `extra` 与裸 logger 日志不混入上下文键、record 名等于底层 logger 名。

## 常见报错与排查对照

使用 `LoggerAdapter` 时最常见的六个坑（前三个是静默丢数据重灾区）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `adapter.info(msg, extra={...})` 传单次上下文字段 | 默认 `process` 执行 `kwargs["extra"] = self.extra` 把传入的 `extra` 整个覆盖掉，单次字段静默丢失 | 自定义 `process` 显式合并 `self.extra` 与 `kwargs.get("extra")`（拷贝新字典后 `update`） |
| 多层嵌套包装 `LoggerAdapter(LoggerAdapter(base, e1), e2)` 期望 e1、e2 都在日志里 | 每层默认 `process` 都整体替换 `kwargs["extra"]`，最终内层 extra 覆盖外层 extra，外层字段丢失 | 避免混用原生默认适配器多层嵌套；统一用自定义合并 `process` 的子类，或在入口处一次性把上下文字典合并成一层 |
| 自定义 `process` 里为了省事写 `kwargs = {"extra": self.extra}` 返回 | 把原 `kwargs` 里的 `exc_info`、`stack_info` 等其他日志参数全部丢掉了 | 先 `kw = dict(kwargs)` 浅拷贝原参数字典，再只修改 `kw["extra"]`，最后返回 `(msg, kw)` |
| 在子类 `process` 里调了 `super().process` 后直接往 `kwargs["extra"]` 原地加键 | `super().process` 没拷贝字典，`kwargs["extra"]` 就是 `self.extra` 本体，原地写会永久污染适配器后续所有日志 | 始终先 `ex = dict(kwargs["extra"])` 拷贝字典，修改 `ex` 后再写回 `kw["extra"] = ex` |
| 给 `extra` 传 `'name'`、`'levelno'` 或 `'msg'` 等 `LogRecord` 内建字段名 | `makeRecord` 抛 `KeyError`（`Attempt to overwrite ... in LogRecord`），这条日志根本到不了 Handler 直接丢失 | 业务 `extra` 字段统一加项目/上下文前缀（如 `ctx_`、`biz_`）避开 `LogRecord` 内建字段名 |
| 格式化字符串里写了 `%(request_id)s`，但同一 logger 上还有直接 `logger.info()` 或没合并到该键的日志 | 缺该键的 record 在 `format` 阶段触发格式化 `KeyError` | JSON/键值格式化器对上下文键给默认值，或加一个给缺失上下文键设默认值（如 `'-'`）的 logger Filter 统一补齐 |

## 进阶验证：无 `extra` 调用合并、`process` 原始模板、`exc_info`/`stack_info` 透传、`extra` 换绑、调用点归属、`super()` 引用共享实证、过滤器与 `propagate`

进阶脚本用内存列表 Handler（并对 root logger 挂临时捕获 Handler 测传播）在隔离 logger 上验证 10 个进阶行为，所有对 logger 全局/共享状态的改动（handlers、filters、level、propagate、root handlers）均在 `finally` 中恢复原状。10 行输出全部为 `true`。

```python
import logging


class ListHandler(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)


class MergeAdapter(logging.LoggerAdapter):
    def process(self, msg, kwargs):
        kw = dict(kwargs)
        ex = dict(self.extra)
        user_ex = kw.get('extra') or {}
        ex.update(user_ex)
        kw['extra'] = ex
        return msg, kw


class CaptureProcessAdapter(logging.LoggerAdapter):
    def __init__(self, logger, extra, sink):
        super().__init__(logger, extra)
        self.sink = sink

    def process(self, msg, kwargs):
        self.sink.append((msg, list(kwargs.keys())))
        return super().process(msg, kwargs)


class MutateSuperExtraAdapter(logging.LoggerAdapter):
    def __init__(self, logger, extra, same_ref_sink):
        super().__init__(logger, extra)
        self.same_ref_sink = same_ref_sink

    def process(self, msg, kwargs):
        msg, kwargs = super().process(msg, kwargs)
        self.same_ref_sink.append(kwargs.get('extra') is self.extra)
        if 'injected_by_process' not in self.extra:
            kwargs['extra']['injected_by_process'] = True
        return msg, kwargs


def emit_via_helper(adapter):
    adapter.info('from helper')


def main():
    checks = {}
    lg = logging.getLogger('devtips_loggeradapter_adv_unique')
    h = ListHandler()
    root_h = ListHandler()
    old_handlers = list(lg.handlers)
    old_filters = list(lg.filters)
    old_level = lg.level
    old_prop = lg.propagate
    old_root_handlers = list(logging.root.handlers)
    lg.handlers[:] = [h]
    lg.filters[:] = []
    lg.setLevel(logging.DEBUG)
    lg.propagate = False
    try:
        ma = MergeAdapter(lg, {'service': 'auth', 'request_id': 'base-rid'})
        h.records.clear()
        ma.info('no call extra')
        r = h.records[-1]
        checks['merge_process_handles_absent_caller_extra_without_keyerror_bool'] = (
            len(h.records) == 1 and r.service == 'auth' and r.request_id == 'base-rid'
        )

        seen = []
        ca = CaptureProcessAdapter(lg, {'fixed': 'F'}, seen)
        h.records.clear()
        ca.info('raw %s value', 42, extra={'k': 'v'})
        checks['process_receives_unformatted_msg_template_and_kwargs_containing_extra_bool'] = (
            len(seen) == 1 and seen[0][0] == 'raw %s value'
            and 'extra' in seen[0][1] and h.records[-1].getMessage() == 'raw 42 value'
        )

        ad = logging.LoggerAdapter(lg, {'request_id': 'req-e'})
        h.records.clear()
        try:
            raise ValueError('inner boom')
        except ValueError:
            ad.error('caught err', exc_info=True)
        r_ex = h.records[-1]
        checks['exc_info_true_inside_except_forwarded_and_attached_to_record_bool'] = (
            r_ex.exc_info is not None and r_ex.exc_info[0] is ValueError
            and str(r_ex.exc_info[1]) == 'inner boom'
        )

        h.records.clear()
        ad.info('with stack', stack_info=True)
        r_st = h.records[-1]
        checks['stack_info_true_forwarded_and_recorded_as_nonempty_stack_text_bool'] = (
            isinstance(r_st.stack_info, str) and len(r_st.stack_info) > 20 and 'Stack' in r_st.stack_info
        )

        ad2 = logging.LoggerAdapter(lg, {'old_k': 'old_v'})
        h.records.clear()
        ad2.info('before replace')
        rb = h.records[-1]
        ad2.extra = {'new_ctx': 'v2'}
        ad2.info('after replace')
        ra = h.records[-1]
        checks['reassigning_adapter_extra_attribute_affects_future_records_only_bool'] = (
            rb.old_k == 'old_v' and ra.new_ctx == 'v2' and not hasattr(ra, 'old_k')
        )

        ad3 = logging.LoggerAdapter(lg, {})
        h.records.clear()
        emit_via_helper(ad3)
        rf = h.records[-1]
        checks['record_caller_funcname_points_to_user_helper_not_adapter_frame_bool'] = (
            rf.funcName == 'emit_via_helper' and rf.name == lg.name
        )

        same_ref = []
        mse = MutateSuperExtraAdapter(lg, {'base_k': 1}, same_ref)
        mse.info('mutate test')
        checks['super_process_passes_self_extra_dict_by_reference_without_copying_bool'] = (
            same_ref == [True] and 'injected_by_process' in mse.extra and mse.extra['injected_by_process'] is True
        )

        ad4 = logging.LoggerAdapter(lg, {'orig_k': 'initial_v'})
        h.records.clear()
        ad4.info('record isolation test')
        r_rec = h.records[-1]
        r_rec.orig_k = 'changed_on_record'
        checks['mutating_logrecord_attribute_does_not_mutate_adapter_extra_dict_bool'] = (
            ad4.extra['orig_k'] == 'initial_v'
        )

        def tenant_filter(rec):
            return getattr(rec, 'tenant', None) != 'blocked-tenant'
        lg.addFilter(tenant_filter)
        h.records.clear()
        ad_block = logging.LoggerAdapter(lg, {'tenant': 'blocked-tenant'})
        ad_ok = logging.LoggerAdapter(lg, {'tenant': 'ok-tenant'})
        ad_block.error('should be filtered out')
        after_block_len = len(h.records)
        ad_ok.info('should pass filter')
        checks['logger_filters_inspect_extra_fields_and_block_matching_records_before_emit_bool'] = (
            after_block_len == 0 and len(h.records) == 1 and h.records[0].tenant == 'ok-tenant'
        )
        lg.filters[:] = []

        logging.root.handlers[:] = [root_h]
        ad5 = logging.LoggerAdapter(lg, {'k': 'v'})
        lg.propagate = False
        ad5.info('propagate off')
        root_after_off = len(root_h.records)
        lg.propagate = True
        ad5.info('propagate on')
        root_after_on = len(root_h.records)
        checks['propagate_false_vs_true_controls_delivery_to_parent_logger_handlers_bool'] = (
            root_after_off == 0 and root_after_on == 1 and lg.propagate is True
        )
    finally:
        lg.handlers[:] = old_handlers
        lg.filters[:] = old_filters
        lg.setLevel(old_level)
        lg.propagate = old_prop
        logging.root.handlers[:] = old_root_handlers

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
merge_process_handles_absent_caller_extra_without_keyerror_bool=true
process_receives_unformatted_msg_template_and_kwargs_containing_extra_bool=true
exc_info_true_inside_except_forwarded_and_attached_to_record_bool=true
stack_info_true_forwarded_and_recorded_as_nonempty_stack_text_bool=true
reassigning_adapter_extra_attribute_affects_future_records_only_bool=true
record_caller_funcname_points_to_user_helper_not_adapter_frame_bool=true
super_process_passes_self_extra_dict_by_reference_without_copying_bool=true
mutating_logrecord_attribute_does_not_mutate_adapter_extra_dict_bool=true
logger_filters_inspect_extra_fields_and_block_matching_records_before_emit_bool=true
propagate_false_vs_true_controls_delivery_to_parent_logger_handlers_bool=true
```

前三条看 `process` 输入与特殊参数透传：`merge_process_handles_absent_caller_extra_without_keyerror_bool=true` 验证调用方完全没传 `extra` 时自定义合并逻辑正常只落适配器字段；`process_receives_unformatted_msg_template_and_kwargs_containing_extra_bool=true` 证明 `process` 收到的 `msg` 是未格式化模板 `'raw %s value'`、`kwargs` 中含 `'extra'`，而最终 record `getMessage()` 是格式化后的 `'raw 42 value'`；`exc_info_true_inside_except_forwarded_and_attached_to_record_bool=true` 在捕获真实 `ValueError('inner boom')` 的 `except` 块里验证 `record.exc_info[0] is ValueError` 且异常消息正确。配合第四条 `stack_info_true_forwarded_and_recorded_as_nonempty_stack_text_bool=true`，确认两类诊断 kwarg 均不被默认 `process` 吞掉。

第五、六条验证属性重赋值隔离与调用者定位：`reassigning_adapter_extra_attribute_affects_future_records_only_bool=true` 先打一条日志后把 `ad.extra` 换成新字典，前后两条 record 各自保留当时的字段互不污染；`record_caller_funcname_points_to_user_helper_not_adapter_frame_bool=true` 验证通过辅助函数打日志时 `record.funcName` 精确是业务辅助函数名 `'emit_via_helper'` 而不是 logging 内部帧名。

第七、八条把字典「引用 vs 拷贝」方向彻底测清：`super_process_passes_self_extra_dict_by_reference_without_copying_bool=true` 在子类里调 `super().process` 后检查 `kwargs.get('extra') is self.extra` 为 True 并原地写入测试键，确认适配器自身的 `self.extra` 字典随后真的多了这个键——铁证共享引用；`mutating_logrecord_attribute_does_not_mutate_adapter_extra_dict_bool=true` 则反向修改发出的 `LogRecord` 上的同名属性，确认适配器 `self.extra` 原值不变（说明 `makeRecord` 已做单向键值复制）。

最后两条覆盖过滤与传播链路：`logger_filters_inspect_extra_fields_and_block_matching_records_before_emit_bool=true` 给底层 logger 加按 `tenant` 字段过滤的 Filter，验证 `tenant` 设为 `'blocked-tenant'` 的日志在进 Handler 前就被拦下（0 条），另一租户 `'ok-tenant'` 正常发出（1 条且字段正确）；`propagate_false_vs_true_controls_delivery_to_parent_logger_handlers_bool=true` 切换底层 `propagate` 验证 `False` 时 root Handler 收 0 条、`True` 时 root Handler 收到 1 条（而底层自身 Handler 两条都正常收）。

## 注意事项与适用边界

- 本文实测基于 Python 3.13.10 标准库 `logging`；`LoggerAdapter` 的默认 `process` 长期采用直接设置 `kwargs["extra"] = self.extra` 的方式，但若跨版本升级，建议用文中的内存 Handler 测试脚本对你的目标 Python 版本跑一遍确认合并行为未变。
- 不要在多线程或多协程间共享同一个可变 `self.extra` 字典并并发改它的键值——共享上下文对象加适配器默认引用传递容易串数据；优先为每个请求/任务创建独立适配器实例，或在 `process` 里基于 `contextvars` 读取当前执行上下文构造全新 `extra` 字典。
- 自定义 `process` 若返回了包含非字符串类型值的 `msg`（例如返回了一个字典对象想记录结构化字段），标准文本 Formatter 会按对象字符串处理；需要结构化 JSON 日志时建议配合自定义 Formatter 从 `record` 属性或特定字段序列化输出。
- 若日志 Handler 配了 `QueueHandler` 异步投递，传给队列的 `LogRecord` 在入队前已完成 `extra` 属性填充，但某些 Handler 序列化策略（如自定义 pickle）对不可 pickle 的 `extra` 值（如数据库连接、锁对象）会报错——`extra` 里尽量放字符串、数字、布尔等轻量可序列化值。

