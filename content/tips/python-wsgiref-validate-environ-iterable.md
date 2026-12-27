---
title: wsgiref 离线自检 WSGI 应用：validator 告警与断言边界
slug: python-wsgiref-validate-environ-iterable
summary: setup_testing_defaults 返回 None 且不覆盖原键，validator 分级告警或抛断言。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-31'
publishedAt: '2026-08-31'
tags:
- python
- wsgi
- wsgiref
- testing
- stdlib
---

用标准库 `wsgiref.util.setup_testing_defaults` 与 `wsgiref.validate.validator` 在纯内存里搭建 WSGI 应用的合规自检闭环，不起端口也能一次抓出状态行、响应头、迭代块与流接口的违规细节。

日常调试 Flask、Django 或自写 WSGI 小服务时，很多人的第一反应是启动 `wsgiref.simple_server` 或正式开发服务器，再用浏览器或 curl 手点几个路径。这种方式能验证「路由通不通」，却很难自动断言 PEP 3333 的底层契约：比如 `setup_testing_defaults` 把环境字典填成了什么协议版本、`start_response` 传了字节类型的响应头值会在哪一层被拦下、返回块混进 `str` 时异常抛在调用阶段还是迭代阶段。本篇完全不监听任何端口，全部在内存里用 `validator` 包住应用，用一份统一的调用台同时记录异常类型、响应体、内层 `start_response` 调用次数、首个状态码和 `warnings` 告警分类。

实测最容易踩空的三点先摆在前面：第一，`setup_testing_defaults` 是原地修改字典并返回 `None`，写 `env = setup_testing_defaults({})` 会直接把 `env` 变成 `None`，而它已经存在的键又不会被覆盖；第二，它填出的默认协议是 `HTTP/1.0` 而不是直觉里的 `HTTP/1.1`，并且故意不填 `QUERY_STRING`，缺省调用会被 validator 记一条 `WSGIWarning`；第三，validator 对违规并非一律抛错，状态串少写 reason phrase 这类格式瑕疵只发警告、照常返回响应体，而 header 值为 `bytes` 或响应块为 `str` 才会硬抛 `AssertionError`。搞清「警告放行」与「断言拦截」的分界，比盲目写 `try/except` 重要得多。

我们的内存调用台还有一个保证脚本输出干净的关键设计：全过程包在 `warnings.catch_warnings(record=True)` 配合 `simplefilter('always')` 里收集告警分类名，并在 `finally` 中显式对返回迭代器调用 `close()`。后者不仅符合 PEP 3333 对服务器端的要求、能触发应用生成器的 `finally` 资源清理，还能避免 `wsgiref.validate` 的迭代器包装类在垃圾回收时发现未关闭而向 `sys.stderr` 写入报错文本。配合这个方法，离线单测既能断言业务返回，又能把协议违规当成可断言的普通数据来处理。

## 操作与核心参数

下面这段核心代码在纯内存中演示 `setup_testing_defaults` 的原地填充语义与精确默认值，随后用同一个 `run_app` 调用台运行合法应用与四类典型违规应用。阅读结果时重点对比三组信息：响应块里是否拿到了业务字节、内层 `sr` 被调用了几次（区分拦截发生在响应头阶段还是迭代阶段）、告警列表是空还是包含 `WSGIWarning`，以及自定义迭代器的 `close` 方法是否在 `finally` 中被触发。

```python
import io
import warnings
import wsgiref.util as wu
import wsgiref.validate as wv
def run_app(app):
    env = {}
    wu.setup_testing_defaults(env)
    env['QUERY_STRING'] = ''
    calls, chunks = [], []
    def sr(status, headers, exc_info=None): calls.append(status); return lambda data: None
    it, err = None, None
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter('always')
        try:
            it = wv.validator(app)(env, sr)
            for chunk in it: chunks.append(chunk)
        except Exception as exc:
            err = type(exc).__name__
        finally:
            if it is not None and hasattr(it, 'close'): it.close()
    wnames = sorted({w.category.__name__ for w in ws})
    return (err, b''.join(chunks), len(calls), wnames)
def good(e, sr):
    sr('200 OK', [('Content-Type', 'text/plain; charset=utf-8'), ('Content-Length', '5')])
    return [b'hello']
def bad_header(e, sr): sr('200 OK', [('Content-Type', b'text/plain')]); return [b'x']
def bad_chunk(e, sr): sr('200 OK', [('Content-Type', 'text/plain')]); return ['hello_str']
def short_status(e, sr): sr('200', [('Content-Type', 'text/plain')]); return [b'x']
closed = []
def gen_close(e, sr):
    sr('200 OK', [('Content-Type', 'text/plain')])
    try:
        yield b'ok'
    finally:
        closed.append(True)
env = {'REQUEST_METHOD': 'POST'}
ret = wu.setup_testing_defaults(env)
fresh = {}
wu.setup_testing_defaults(fresh)
print('setup_ok=' + str(ret is None and env['REQUEST_METHOD'] == 'POST' and fresh['SERVER_PROTOCOL'] == 'HTTP/1.0'))
print('input_bytesio=' + str(isinstance(fresh['wsgi.input'], io.BytesIO)))
print('valid=' + repr(run_app(good)))
print('bytes_header=' + repr(run_app(bad_header)))
print('str_chunk=' + repr(run_app(bad_chunk)))
print('short_status=' + repr(run_app(short_status)))
run_app(gen_close)
print('close_called=' + str(closed == [True]))
```

| 实测结果与边界提醒 | 默认行为与调用方式 | 实测结果与边界提醒 |
|---|---|---|
| `setup_testing_defaults(environ)` | 原地填充最小 WSGI environ，返回 `None`；已存在的键保留不覆盖 | 切勿写成赋值接收返回值；需要先放自定义键或事后改键都可以，填充本身不会冲掉已有项 |
| `wsgiref.validate.validator(app)` | 返回包装后的 WSGI 应用可调用对象，调用时拦截并替换 environ 流与回调 | 模块 `dir()` 实测没有 `Validator` 类名，公开入口就是函数 `validator` |
| `SERVER_PROTOCOL` 与 `wsgi.version` | 默认协议串为 `HTTP/1.0`，`wsgi.version` 为 `(1, 0)` 元组 | 不要凭 HTTP/1.1 经验硬编码断言；多线程与多进程标记是整数 `0` 而非 `False` |
| `QUERY_STRING` 缺省行为 | `setup_testing_defaults` 不填该键，validator 缺它时发 `WSGIWarning` | 自测环境建议显式 `environ["QUERY_STRING"] = ""` 或填具体查询串以消除非业务告警 |
| 状态码与 reason phrase | `check_status` 要求 3 位状态码数字且不小于 100；缺空格与说明走告警 | 传 `'200'` 不抛异常，body 正常产出，warnings 分类出现 `WSGIWarning` |
| 响应头类型与禁用名 | headers 必须是 list、每项是二元 tuple，键与值必须都是 `str` | 值传 `bytes` 抛 `AssertionError`，内层 `sr` 调用数为 `0`；`Status` 头名同样被禁 |
| 204 与 304 的 Content-Type | 状态码属于 204 或 304 时禁止带 `Content-Type`，其余状态必须提供 | 204 带 `Content-Type` 会在 `sr` 阶段抛 `AssertionError`；204 空头加空列表正常通过 |
| 可迭代返回与 `close()` | 产出块必须 `type(v) is bytes`；`IteratorWrapper.close` 会级联调用底层 `close` | 生成器在迭代中途出错后，测试端 `finally` 里的 `it.close()` 仍会执行其 `finally` 清理 |

## 离线为自研 WSGI 中间件写合规回归单测

假设团队维护一个给旧系统做鉴权与响应头改写的 WSGI 中间件，CI 环境不允许绑定固定端口（容器端口冲突或网络策略限制），同时要求每次提交都能自动发现中间件拼写错误、误把状态码写成不带空格的 `'200'`、或者从上游字典直接透传了 `bytes` 类型的 header 值。把这套中间件放到 `validator` 下面跑纯内存回归，正好不用引入外部 Web 框架测试客户端就能覆盖 PEP 3333 接口层。

具体步骤是：先封装一个固定返回五元组或六元组的 `call_wsgi(app, extra_env=None)` 测试台，内部新建空字典调用 `setup_testing_defaults`，随后补上 `QUERY_STRING = ''` 并把 `wsgi.input` 换成装有所需请求字节的 `io.BytesIO`、把 `wsgi.errors` 换成自备的 `io.StringIO`（保留外部变量引用，方便事后 `.getvalue()` 读取诊断文本，因为 validator 会把字典里的值替换成没有 `getvalue` 方法的 `ErrorWrapper`）。测试台里的 `start_response` 记录 `(status, list(headers))`，返回一个把字节块追加进缓冲列表的 `write` 闭包；若 `exc_info` 非空且响应体已经开始产出，则按服务器契约抛出 `exc_info[1]`。

然后编写基准应用与变体应用两组用例。基准应用断言返回元组精确等于零告警形态，并检查请求体能被 `wsgi.input.read(3)` 分段读完；变体应用分别构造字节 header 值、`str` 响应块、缺 `Content-Type`、非法状态码 `'200'`、204 状态误带 `Content-Type` 等输入。跑测试时根据「异常类型 + `sr` 调用次数 + 告警分类列表」三件套直接定位出错层：调用次数为 `0` 说明问题出在 `start_response` 参数校验，调用次数为 `1` 且首状态已记录则说明响应头已过检、是迭代产出阶段出了问题。最后确认所有测试迭代器都被 `close()`，临时 `BytesIO` 与 `StringIO` 均只在内存中使用，整个用例集毫秒级跑完且不产生任何端口或文件残留。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import warnings
import wsgiref.util as wu
import wsgiref.validate as wv


def call_wsgi(app, extra_env=None, omit_qs=False, body_input=b''):
    environ = {}
    wu.setup_testing_defaults(environ)
    if not omit_qs:
        environ['QUERY_STRING'] = ''
    environ['wsgi.input'] = io.BytesIO(body_input)
    err_buf = io.StringIO()
    environ['wsgi.errors'] = err_buf
    if extra_env:
        environ.update(extra_env)
    calls = []
    written = []
    yielded = []
    state = {'body_started': False}

    def sr(status, headers, exc_info=None):
        if exc_info is not None and state['body_started']:
            raise exc_info[1]
        calls.append((status, list(headers)))

        def write(data):
            state['body_started'] = True
            written.append(data)

        return write

    it = None
    err_name = None
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter('always')
        try:
            it = wv.validator(app)(environ, sr)
            for chunk in it:
                state['body_started'] = True
                yielded.append(chunk)
        except Exception as exc:
            err_name = type(exc).__name__
        finally:
            if it is not None and hasattr(it, 'close'):
                try:
                    it.close()
                except Exception:
                    pass
    wnames = sorted(set(w.category.__name__ for w in ws))
    first_status = calls[0][0] if calls else None
    body = b''.join(written + yielded)
    return (err_name, body, len(calls), first_status, wnames, err_buf.getvalue())


def ok_app(environ, sr):
    sr('200 OK', [('Content-Type', 'text/plain; charset=utf-8'), ('Content-Length', '5')])
    return [b'hello']


def c01():
    env = {'REQUEST_METHOD': 'POST', 'QUERY_STRING': 'a=1', 'CUSTOM_FLAG': 'keep'}
    ret = wu.setup_testing_defaults(env)
    return (ret is None and env['REQUEST_METHOD'] == 'POST'
            and env['QUERY_STRING'] == 'a=1' and env['CUSTOM_FLAG'] == 'keep'
            and env['SERVER_PROTOCOL'] == 'HTTP/1.0')


def c02():
    env = {}
    wu.setup_testing_defaults(env)
    return (env['REQUEST_METHOD'] == 'GET' and env['SERVER_PROTOCOL'] == 'HTTP/1.0'
            and env['wsgi.version'] == (1, 0) and env['wsgi.url_scheme'] == 'http'
            and env['wsgi.multithread'] == 0 and type(env['wsgi.multithread']) is int
            and env['wsgi.multiprocess'] == 0 and type(env['wsgi.multiprocess']) is int
            and isinstance(env['wsgi.input'], io.BytesIO)
            and isinstance(env['wsgi.errors'], io.StringIO)
            and 'QUERY_STRING' not in env)

def c03():
    return call_wsgi(ok_app, omit_qs=True) == (None, b'hello', 1, '200 OK', ['WSGIWarning'], '')


def c04():
    return call_wsgi(ok_app) == (None, b'hello', 1, '200 OK', [], '')


def c05():
    def app(environ, sr):
        sr('200', [('Content-Type', 'text/plain')])
        return [b'x']
    return call_wsgi(app) == (None, b'x', 1, '200', ['WSGIWarning'], '')


def c06():
    def app(environ, sr):
        sr('200 OK', [('Content-Type', b'text/plain')])
        return [b'x']
    return call_wsgi(app) == ('AssertionError', b'', 0, None, [], '')


def c07():
    def app(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain')])
        return ['hello_str']
    return call_wsgi(app) == ('AssertionError', b'', 1, '200 OK', [], '')


def c08():
    def app(environ, sr):
        sr('200 OK', [('Content-Length', '1')])
        return [b'x']
    return call_wsgi(app) == ('AssertionError', b'', 0, None, [], '')


def c09():
    def app(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain'), ('Status', '200 OK')])
        return [b'x']
    return call_wsgi(app) == ('AssertionError', b'', 0, None, [], '')


def c10():
    class TrackIter:
        def __init__(self):
            self.done = False
            self.closed = False

        def __iter__(self):
            return self

        def __next__(self):
            if self.done:
                raise StopIteration
            self.done = True
            return b'part1'

        def close(self):
            self.closed = True

    holder = {}

    def app(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain')])
        t = TrackIter()
        holder['iter'] = t
        return t

    res = call_wsgi(app)
    return res == (None, b'part1', 1, '200 OK', [], '') and holder['iter'].closed is True


CHECKS = [
    ('setup_returns_none_keeps_existing', c01),
    ('setup_defaults_exact_types', c02),
    ('missing_query_string_warns', c03),
    ('valid_app_zero_warning', c04),
    ('status_without_reason_warns_only', c05),
    ('bytes_header_fails_before_sr', c06),
    ('str_chunk_fails_after_sr', c07),
    ('missing_content_type_fails_early', c08),
    ('status_header_name_forbidden', c09),
    ('close_propagates_to_app_iterable', c10),
]


def main():
    results = []
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
    if len(results) != 10 or not all(v for _, v in results):
        raise SystemExit(1)
    for key, _ in results:
        print(key + '=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
setup_returns_none_keeps_existing=true
setup_defaults_exact_types=true
missing_query_string_warns=true
valid_app_zero_warning=true
status_without_reason_warns_only=true
bytes_header_fails_before_sr=true
str_chunk_fails_after_sr=true
missing_content_type_fails_early=true
status_header_name_forbidden=true
close_propagates_to_app_iterable=true
```

![wsgiref 离线自检 WSGI 应用：validator 告警与断言边界 终端实测输出截图](/images/python-wsgiref-validate-environ-iterable-output.png)

先看 `setup_testing_defaults` 与基准调用的前四行结果。`setup_returns_none_keeps_existing=true` 证明两件事同时成立：返回值确实是 `None`，且预先放进字典的 「REQUEST_METHOD='POST'」、「QUERY_STRING='a=1'」 与自定义键都被完整保留，没有被默认值冲掉。这意味着 `setup_testing_defaults` 的填充逻辑是「只补缺省项」而不是全量重置——你可以先放自定义键再调用它，也可以先调用再修改业务键，两种顺序都安全；真正危险的是把它的返回值赋回 `env` 变量。`setup_defaults_exact_types=true` 进一步钉死了精确默认值：`REQUEST_METHOD` 为 `'GET'`、`SERVER_PROTOCOL` 是 `'HTTP/1.0'`、`wsgi.version` 是 `(1, 0)`、`wsgi.url_scheme` 是 `'http'`、`wsgi.multithread` 与 `wsgi.multiprocess` 都是类型为 `int` 的 `0`（所以用 `== 0` 断言，不要用 `is False`），`wsgi.input` 是 `io.BytesIO` 实例，`wsgi.errors` 是 `io.StringIO` 实例，而 `'QUERY_STRING' not in env` 确实为真。

接着看告警与正常路径的对照。`missing_query_string_warns=true` 对应的结果元组是 `(None, b'hello', 1, '200 OK', ['WSGIWarning'], '')`：当 `setup_testing_defaults` 没填 `QUERY_STRING` 且我们故意不补这个键时，validator 在环境检查阶段调用 `warnings.warn` 发出 `WSGIWarning`，但**并没有中止执行**——应用照常收到调用、`start_response` 被调一次、响应体完整拿到 `b'hello'`。如果你平时跑 pytest 或自写脚本默认把 warning 过滤掉，或者没看 stderr，这类不合规环境提示就会被静默吞掉。补上 `environ['QUERY_STRING'] = ''` 后，`valid_app_zero_warning=true` 对应的五元组（含诊断串则为六元组）变为零告警：`errType` 为 `None`、body 为 `b'hello'`、`sr` 调用计数为 `1`、状态 `'200 OK'`、warnings 分类列表为 `[]`。这就是合法 WSGI 应用应该对齐的基准线。

第五到第九行展示了 validator 最核心的「软硬分级」与「拦截位置」。`status_without_reason_warns_only=true` 对应的元组是 `(None, b'x', 1, '200', ['WSGIWarning'], '')`：对照 `check_status` 的实现可以看到，它先用 `status.split(None, 1)[0]` 取出前三位状态码，断言长度等于 3 且转整数不小于 100，然后才检查 `len(status) < 4 or status[3] != ' '`——不满足这一条时走 `warnings.warn` 而不是 `assert`。所以状态串 `'200'` 虽然缺了空格和说明文字，依然通过硬断言并把 `b'x'` 正常交给我们。与之形成鲜明对比的是 `bytes_header_fails_before_sr=true` 与 `str_chunk_fails_after_sr=true`：前者传 `('Content-Type', b'text/plain')`，结果是 `('AssertionError', b'', 0, None, [], '')`，注意 `sr` 计数是 **`0`**、首状态是 `None`，因为 `check_headers` 里的 `check_string_type` 只接受精确 `str` 类型，断言失败发生在 `start_response_wrapper` 内部、还没调到我们传入的内层 `sr`；后者先合法调用 `sr('200 OK', ...)` 再返回 `['hello_str']`，结果是 `('AssertionError', b'', 1, '200 OK', [], '')`，`sr` 计数变成 **`1`** 且状态 `'200 OK'` 已记录，但非法 chunk 还没进入累积列表所以 body 仍是 `b''`。同样 `sr` 计数为 `0` 的还有 `missing_content_type_fails_early=true`（200 状态缺 `Content-Type`，由 `check_content_type` 硬断言拦截）和 `status_header_name_forbidden=true`（响应头里自带 `Status` 头名与 CGI 冲突，`check_headers` 明确 `assert_(name.lower() != 'status', ...)`）。用 `sr` 调用次数为 0 还是 1 来二分定位，是这套测试台最实用的排错信号。

最后一行 `close_propagates_to_app_iterable=true` 验证了服务器端资源契约。我们的应用返回了一个实现了 `__iter__`、`__next__` 和 `close` 的自定义迭代器实例，测试台只从它身上消费到 `b'part1'`，随后在 `finally` 中执行 `it.close()`。由于 `wv.validator` 返回给我们的 `it` 是 `IteratorWrapper`，它的 `close()` 会先把自己标记为已关闭，再检查原始迭代器是否有 `close` 属性并代为调用——实测自定义迭代器的 `closed` 标志最终为 `True`。对照源码还能看到为什么这一步绝不能省：`IteratorWrapper.__del__` 里写着如果垃圾回收时 `self.closed` 仍为假，会先往 `sys.stderr` 写一行未关闭提示再触发断言。也就是说，测试脚本忘了在 `finally` 里关闭迭代器，轻则让生成器里的连接或文件句柄清理逻辑不执行，重则在被回收时污染测试进程的 stderr。把这四件事——原地填充、补全 `QUERY_STRING`、捕获 warnings、显式 close——固化进测试台模板，后面所有用例都能复用。

## 常见报错与排查对照

把上面实测中触发告警、硬断言以及「看着违规却能通过」的现象汇总成下表。排查时先对照第一列看自己的现象属于哪一类，再看第二列对应的 `validator` 内部检查函数与触发条件，最后按第三列给出的写法修正应用或测试台。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `setup_testing_defaults` 后 `env` 变成 `None` | 误把原地修改函数的返回值重新赋给 environ 字典 | 改为单独一行调用 `setup_testing_defaults(env)`，保留原字典变量 |
| 合法应用也冒出 `WSGIWarning` 且提到查询串 | `setup_testing_defaults` 默认不填充 `QUERY_STRING` | 测试台里显式补 `environ["QUERY_STRING"] = ""` 或用例所需查询串 |
| 状态码传 `'200'` 没有报错但审查不通过 | 状态串缺空格与说明仅触发 `WSGIWarning`，不走 `assert` | 状态写成 `'200 OK'` 形式，并在测试中用 `catch_warnings` 断言无告警 |
| header 值为 `bytes` 报 `AssertionError` 且计数为 0 | `check_string_type` 要求精确 `str`，在包装层拦截未进内层 `sr` | 把 header 名与值统一解码成 `str` 再传给 `start_response` |
| 返回列表混有 `str` 导致迭代中断 | `IteratorWrapper.__next__` 要求 `type(v) is bytes` | 文本先 `.encode("utf-8")` 编码成字节再放进返回列表或 yield |
| 204 或 304 响应因 Content-Type 被拒 | `check_content_type` 对 204 与 304 禁止出现该响应头 | 204 与 304 去掉 `Content-Type` 并返回空字节序列 |
| 在应用里调用 `environ["wsgi.input"].read()` 报断言错 | `InputWrapper.read` 断言参数个数 `len(args) == 1`，不支持无参读全部 | 显式传入读取字节数如 `.read(size)` 或按 `CONTENT_LENGTH` 读取 |
| 未调用 `it.close()` 后 stderr 出现垃圾回收报错 | `IteratorWrapper.__del__` 检测未关闭会向 `sys.stderr` 写文本并断言 | 测试端在 `finally` 里检查 `hasattr(it, "close")` 并调用 `it.close()` |

## environ 包装流、exc_info 与校验盲区

进阶脚本不再停留在「合法与非法」的表层，而是直接检查 validator 在调用过程中对 `environ` 字典做了什么包装、`wsgi.input` 和 `wsgi.errors` 暴露了哪些反直觉限制，以及它究竟有哪些「看起来该管却完全放行」的边界。阅读进阶输出时，可以把这 10 项分成四组：流包装与读写限制（前 5 项）、协议盲区与无正文状态（第 6、7 项）、`exc_info` 与迭代器契约（第 8 到第 10 项）。下面逐组结合真实返回元组说明原因。

```python
import io
import warnings
import wsgiref.util as wu
import wsgiref.validate as wv


def call_wsgi(app, extra_env=None, omit_qs=False, body_input=b''):
    environ = {}
    wu.setup_testing_defaults(environ)
    if not omit_qs:
        environ['QUERY_STRING'] = ''
    environ['wsgi.input'] = io.BytesIO(body_input)
    err_buf = io.StringIO()
    environ['wsgi.errors'] = err_buf
    if extra_env:
        environ.update(extra_env)
    calls = []
    written = []
    yielded = []
    state = {'body_started': False}

    def sr(status, headers, exc_info=None):
        if exc_info is not None and state['body_started']:
            raise exc_info[1]
        calls.append((status, list(headers)))

        def write(data):
            state['body_started'] = True
            written.append(data)

        return write

    it = None
    err_name = None
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter('always')
        try:
            it = wv.validator(app)(environ, sr)
            for chunk in it:
                state['body_started'] = True
                yielded.append(chunk)
        except Exception as exc:
            err_name = type(exc).__name__
        finally:
            if it is not None and hasattr(it, 'close'):
                try:
                    it.close()
                except Exception:
                    pass
    wnames = sorted(set(w.category.__name__ for w in ws))
    first_status = calls[0][0] if calls else None
    body = b''.join(written + yielded)
    return (err_name, body, len(calls), first_status, wnames, err_buf.getvalue())


def ok_app(environ, sr):
    sr('200 OK', [('Content-Type', 'text/plain; charset=utf-8'), ('Content-Length', '5')])
    return [b'hello']


def c01():
    env = {'REQUEST_METHOD': 'POST', 'QUERY_STRING': 'a=1', 'CUSTOM_FLAG': 'keep'}
    ret = wu.setup_testing_defaults(env)
    return (ret is None and env['REQUEST_METHOD'] == 'POST'
            and env['QUERY_STRING'] == 'a=1' and env['CUSTOM_FLAG'] == 'keep'
            and env['SERVER_PROTOCOL'] == 'HTTP/1.0')


def c02():
    env = {}
    wu.setup_testing_defaults(env)
    return (env['REQUEST_METHOD'] == 'GET' and env['SERVER_PROTOCOL'] == 'HTTP/1.0'
            and env['wsgi.version'] == (1, 0) and env['wsgi.url_scheme'] == 'http'
            and env['wsgi.multithread'] == 0 and type(env['wsgi.multithread']) is int
            and env['wsgi.multiprocess'] == 0 and type(env['wsgi.multiprocess']) is int
            and isinstance(env['wsgi.input'], io.BytesIO)
            and isinstance(env['wsgi.errors'], io.StringIO)
            and 'QUERY_STRING' not in env)

def c01():
    seen = {}

    def app(environ, sr):
        seen['input'] = type(environ['wsgi.input']).__name__
        seen['errors'] = type(environ['wsgi.errors']).__name__
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [b'ok']

    env0 = {}
    wu.setup_testing_defaults(env0)
    res = call_wsgi(app)
    return (type(env0['wsgi.input']).__name__ == 'BytesIO'
            and type(env0['wsgi.errors']).__name__ == 'StringIO'
            and seen == {'input': 'InputWrapper', 'errors': 'ErrorWrapper'}
            and res == (None, b'ok', 1, '200 OK', [], ''))


def c02():
    def app(environ, sr):
        data = environ['wsgi.input'].read()
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [data]

    return call_wsgi(app, body_input=b'abc') == ('AssertionError', b'', 0, None, [], '')


def c03():
    def app(environ, sr):
        data = environ['wsgi.input'].read(3)
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [data, environ['wsgi.input'].read(3)]

    return call_wsgi(app, body_input=b'abcdef') == (None, b'abcdef', 1, '200 OK', [], '')


def c04():
    def app_close_input(environ, sr):
        environ['wsgi.input'].close()
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [b'x']

    def app_close_errors(environ, sr):
        environ['wsgi.errors'].close()
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [b'x']

    def app_bytes_errors(environ, sr):
        environ['wsgi.errors'].write(b'raw')
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [b'x']

    expected = ('AssertionError', b'', 0, None, [], '')
    return (call_wsgi(app_close_input) == expected
            and call_wsgi(app_close_errors) == expected
            and call_wsgi(app_bytes_errors) == expected)


def c05():
    def app(environ, sr):
        environ['wsgi.errors'].write('diag line')
        sr('200 OK', [('Content-Type', 'text/plain')])
        return [b'x']

    return call_wsgi(app) == (None, b'x', 1, '200 OK', [], 'diag line')


def c06():
    def app_hop(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain'), ('Connection', 'keep-alive')])
        return [b'x']

    def app_cl_mismatch(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain'), ('Content-Length', '10')])
        return [b'abc']

    def app_cl_bad(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain'), ('Content-Length', 'abc')])
        return [b'x']

    return (call_wsgi(app_hop) == (None, b'x', 1, '200 OK', [], '')
            and call_wsgi(app_cl_mismatch) == (None, b'abc', 1, '200 OK', [], '')
            and call_wsgi(app_cl_bad) == (None, b'x', 1, '200 OK', [], ''))


def c07():
    def app_204_ct(environ, sr):
        sr('204 No Content', [('Content-Type', 'text/plain')])
        return []

    def app_304_ct(environ, sr):
        sr('304 Not Modified', [('Content-Type', 'text/plain')])
        return []

    def app_204_clean(environ, sr):
        sr('204 No Content', [])
        return []

    expected_err = ('AssertionError', b'', 0, None, [], '')
    return (call_wsgi(app_204_ct) == expected_err
            and call_wsgi(app_304_ct) == expected_err
            and call_wsgi(app_204_clean) == (None, b'', 1, '204 No Content', [], ''))


def c08():
    def app_first_exc(environ, sr):
        sr('500 Oops', [('Content-Type', 'text/plain')], (ValueError, ValueError('boom'), None))
        return [b'x']

    def gen_exc_after_yield(environ, sr):
        sr('200 OK', [('Content-Type', 'text/plain')])
        yield b'first'
        sr('500 Err', [('Content-Type', 'text/plain')], (ValueError, ValueError('boom'), None))
        yield b'second'

    return (call_wsgi(app_first_exc) == (None, b'x', 1, '500 Oops', [], '')
            and call_wsgi(gen_exc_after_yield) == ('ValueError', b'first', 1, '200 OK', [], ''))


def c09():
    cleanup = []

    def gen_bad_midway(environ, sr):
        try:
            sr('200 OK', [('Content-Type', 'text/plain')])
            yield b'good1'
            yield 'bad_str'
        finally:
            cleanup.append('cleaned')

    res = call_wsgi(gen_bad_midway)
    return res == ('AssertionError', b'good1', 1, '200 OK', [], '') and cleanup == ['cleaned']


def c10():
    def app_write_only(environ, sr):
        w = sr('200 OK', [('Content-Type', 'text/plain')])
        w(b'part_a')
        w(b'part_b')
        return []

    def app_no_sr_nonempty(environ, sr):
        return [b'no_sr']

    def app_no_sr_empty(environ, sr):
        return iter(())

    return (call_wsgi(app_write_only) == (None, b'part_apart_b', 1, '200 OK', [], '')
            and call_wsgi(app_no_sr_nonempty) == ('AssertionError', b'', 0, None, [], '')
            and call_wsgi(app_no_sr_empty) == (None, b'', 0, None, [], ''))


CHECKS = [
    ('environ_wrappers_inside_app', c01),
    ('input_read_no_size_rejected', c02),
    ('input_read_with_size_ok', c03),
    ('stream_close_and_bytes_err_rejected', c04),
    ('str_error_write_captured_cleanly', c05),
    ('hop_header_and_content_length_pass', c06),
    ('no_body_status_content_type_rules', c07),
    ('exc_info_first_ok_after_body_reraise', c08),
    ('midway_error_keeps_partial_and_close', c09),
    ('write_callback_and_missing_sr_rules', c10),
]


def main():
    results = []
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
    if len(results) != 10 or not all(v for _, v in results):
        raise SystemExit(1)
    for key, _ in results:
        print(key + '=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
environ_wrappers_inside_app=true
input_read_no_size_rejected=true
input_read_with_size_ok=true
stream_close_and_bytes_err_rejected=true
str_error_write_captured_cleanly=true
hop_header_and_content_length_pass=true
no_body_status_content_type_rules=true
exc_info_first_ok_after_body_reraise=true
midway_error_keeps_partial_and_close=true
write_callback_and_missing_sr_rules=true
```

第一组关于 environ 里的流对象与包装器，对应前四行 `environ_wrappers_inside_app=true`、`input_read_no_size_rejected=true`、`input_read_with_size_ok=true` 和 `stream_close_and_bytes_err_rejected=true`。用 `setup_testing_defaults` 刚填好的原始字典里，`wsgi.input` 类型名是 `'BytesIO'`、`wsgi.errors` 类型名是 `'StringIO'`；但一旦经过 `validator` 调用进入应用函数内部，我们实测记录到的两个类型名变成了 `'InputWrapper'` 与 `'ErrorWrapper'`——validator 直接替换了传给应用的 environ 字典里的对应项。看 `InputWrapper` 源码就能理解后面两个结果：`read(self, *args)` 第一行就是 `assert_(len(args) == 1)`，所以应用写无参的 `.read()` 想读全部请求体时直接抛 `AssertionError`（结果 `('AssertionError', b'', 0, None, [], '')`，`sr` 计数为 0）；而 `.read(3)` 传了显式字节数则正常通过，还断言返回值 `type(v) is bytes`，两次各读 3 字节拼出完整的 `b'abcdef'`（对应 `input_read_with_size_ok=true`）。同理 `ErrorWrapper.write` 断言 `type(s) is str`，往 `wsgi.errors` 写 `b'raw'` 字节会抛 `AssertionError`；而 `InputWrapper.close` 与 `ErrorWrapper.close` 在源码里直接写着 `assert_(0, ...)`，服务器拥有的流不允许应用关闭，因此 `input.close()`、`errors.close()` 和 `errors.write(bytes)` 三个动作在 `stream_close_and_bytes_err_rejected=true` 里全部得到相同的 `('AssertionError', b'', 0, None, [], '')`。第五行 `str_error_write_captured_cleanly=true` 则给出正确做法：应用用 `str` 调用 `environ['wsgi.errors'].write('diag line')`，`ErrorWrapper` 原样转发给我们事先放进 environ 的 `io.StringIO`，最终元组末尾的诊断文本精确为 `'diag line'`，同时脚本真实 stderr 保持零输出。注意要把这个 `StringIO` 的外部变量引用保存好，事后用它调 `.getvalue()`，不要去调 `environ['wsgi.errors'].getvalue()`——那个位置已经被换成没有 `getvalue` 方法的 `ErrorWrapper` 了。

第二组聚焦「validator 不是什么都能查出来」，对应 `hop_header_and_content_length_pass=true` 与 `no_body_status_content_type_rules=true`。我们在同一检查里跑的三个应用——带 `Connection: keep-alive` 跳转头的应用、`Content-Length` 写 `10` 却只产出 3 字节 `b'abc'` 的应用、甚至 `Content-Length` 直接写成非数字 `'abc'` 的应用——实测全部正常返回且无一条告警：元组分别为 `(None, b'x', 1, '200 OK', [], '')`、`(None, b'abc', 1, '200 OK', [], '')` 和 `(None, b'x', 1, '200 OK', [], '')`，汇总布尔即 `hop_header_and_content_length_pass=true`。源码也印证了这一点：`check_headers` 只校验头部语法、类型、`Status` 禁用名和控制字符，并没有拦截 `Connection` 头名的分支；`check_content_type` 也只检查 `Content-Type` 在特定状态下「有没有」，根本不解析或核对 `Content-Length` 数值与迭代产出的总字节数。此外补测中还验证了 `'304 Not Modified'` 不带 `Content-Type` 但返回 `[b'body']` 同样拿到 `(None, b'body', 1, '304 Not Modified', [], [])`、非 Latin-1 的字符串 header 值也能通过。结论很明确：`wsgiref.validate` 是 PEP 3333 接口契约检查器，不是完整的 HTTP/1.1 语义网关或代理安全防火墙，跳过头、实体长度一致性这些语义问题仍要靠服务器配置或专门测试把关。而 `no_body_status_content_type_rules=true` 确认它对 `Content-Type` 的有无规则执行得很死：204 带 `Content-Type`、304 带 `Content-Type` 都得到 `('AssertionError', b'', 0, None, [], '')`，而 `sr('204 No Content', [])` 配 `return []` 则干净通过为 `(None, b'', 1, '204 No Content', [], '')`。

第三组看 `exc_info` 的真实触发条件。很多人以为「应用没抛异常就传非 None 的 `exc_info`」会被 validator 判错，实测 `exc_info_first_ok_after_body_reraise=true` 覆盖了两种相反结果：第一次在响应体还没产出时调用 `sr('500 Oops', [('Content-Type', 'text/plain')], (ValueError, ValueError('boom'), None))`，结果是正常的 `(None, b'x', 1, '500 Oops', [], '')`。原因在源码 `check_exc_info` 里写得明明白白：它只有一句 `assert_(exc_info is None or type(exc_info) is tuple, ...)`，根本不追踪应用此前是否真的抛出过异常。那什么情况下会真的把原异常抛出来？是在响应体已经开始输出之后再次带 `exc_info` 调用 `start_response`——按照 PEP 3333 规范，此时**服务器端**的 `start_response` 必须重新抛出 `exc_info` 中的异常。我们的测试台在 `sr` 里实现了这条服务器契约（`body_started` 为真时执行 `raise exc_info[1]`），所以生成器先 yield 了 `b'first'` 再调 `sr('500 Err', ..., exc_info)` 时，测试台收到 `('ValueError', b'first', 1, '200 OK', [], '')`：异常类型是应用塞进去的 `ValueError`，body 保留了出错前已产出的 `b'first'`，而 `sr` 正常记录数仍是 `1`（因为重抛发生在记录第二次调用之前）。顺带说明，如果把测试台的 `sr` 写成不实现重抛的简单记录函数，validator 自身会允许第二次调用透传并把后续 `b'second'` 也产出（我们预探针实测 body 会变成 `b'firstsecond'`、计数变 2）——所以测试台里 `sr` 写得越贴近真实服务器语义，测出来的行为越可靠。

最后一组 `midway_error_keeps_partial_and_close=true` 与 `write_callback_and_missing_sr_rules=true` 补齐迭代器生命周期与 `write` 回调。`midway_error_keeps_partial_and_close=true` 让生成器先 yield 合法的 `b'good1'` 再 yield 非法的 `'bad_str'`，并用 `try/finally` 包住 yield 过程：调用台拿到的结果是 `('AssertionError', b'good1', 1, '200 OK', [], '')`——注意 `b'good1'` 是在遇到非法块**之前**已经追加进列表的，所以失败时保留了部分响应体，不要看到异常就误以为 body 一定为空；同时因为测试台在 `finally` 里执行了 `it.close()`，`IteratorWrapper.close` 级联调用了原始生成器的 `close()`，生成器内部的 `finally` 分支确实执行了，`cleanup` 列表精确变为 `['cleaned']`。最后 `write_callback_and_missing_sr_rules=true` 验证了三件事：一是 `start_response` 返回的写回调仍然可用，应用调用 `w(b'part_a')` 与 `w(b'part_b')` 后返回空列表，最终拼出 `b'part_apart_b'`（中间经过 `WriteWrapper` 校验 `type(s) is bytes`）；二是应用完全不调用 `start_response` 就返回非空列表 `[b'no_sr']` 时，在第一次迭代取元素阶段抛 `AssertionError`（结果是 `('AssertionError', b'', 0, None, [], '')`，对应 `IteratorWrapper.__next__` 里的 `check_start_response` 断言）；三是如果返回的是空迭代器 `iter(())`，连 `start_response` 都没调用却能以 `(None, b'', 0, None, [], '')` 静默通过——因为 `IteratorWrapper.__next__` 是先执行 `next(self.iterator)` 抛出 `StopIteration`，轮不到后面的 `start_response` 检查。理解这个「空迭代器提前终止」的细节，就能明白为什么测试 WSGI 应用时除了断言不报错，还必须断言 `sr` 被调用过且状态符合预期。

## 注意事项与适用边界

- 触发 `WSGIWarning` 的用例必须放进 `warnings.catch_warnings(record=True)` 并设 `simplefilter("always")`，否则警告写入 stderr 会导致脚本失败。
- `setup_testing_defaults` 不填充 `QUERY_STRING` 且返回 `None`，但会保留字典里已有的同名键；测试台应显式补空查询串或指定值，切勿用返回值重新赋值 environ。
- 测试端必须在 `finally` 里对 validator 返回的迭代器调用 `close()`，否则除了漏掉生成器资源清理，其包装对象的析构函数还可能向 `sys.stderr` 输出未关闭报错。
- 通过 `validator` 不代表 HTTP 语义全部正确：`Connection` 跳转头和错误的 `Content-Length` 实测都不会触发告警，上线前仍需服务器层或专门 HTTP 语义测试兜底。

