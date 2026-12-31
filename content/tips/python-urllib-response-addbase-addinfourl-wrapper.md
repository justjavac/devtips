---
title: urllib 的 addbase 与 addinfourl 包装契约实测
slug: python-urllib-response-addbase-addinfourl-wrapper
summary: addbase 委托底层流且非 IOBase；addinfourl 省略 code 时状态码为 None。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-30'
publishedAt: '2026-12-30'
tags:
- python
- urllib
- response
- wrapper
---

本篇用纯内存的 io.BytesIO 离线拆解 urllib.response 中 addbase 与 addinfourl 两个底层响应包装类的继承、委托、游标、关闭和元数据契约。

很多开发者只在处理高层网络请求返回对象的层面接触过这两个类，或者在自定义处理器里见过返回 addinfourl 对象的写法，却很少留意它们并不是常见的 io 流子类。实测 addbase 的继承链只有 addbase、_TemporaryFileWrapper、object 三层，连 io.IOBase 都不是它的基类，类定义自身更是只有四个双下划线方法，read、readline、closed、fileno 全部依赖继承来的 __getattr__ 动态转发到被包装的底层流。理解这一点，就能明白为什么 IDE 补全列表里没有 read，运行时调用却完全正常，以及为什么第一次调用前后实例的 dir 结果会发生变化。

第二层反直觉来自流位置与资源归属：包装器自己没有读缓冲，也没有独立游标，所有 read 和 readline 操作都直接推动底层 BytesIO 的指针，外部同时读 buf.tell() 能看到完全同步的字节偏移。关闭包装器时底层流也会被一并关闭且操作幂等，但退出 with 块后 geturl、getcode、status、info 这些读取包装器自有属性的方法依然可用。readline(0) 返回空字节却不推进游标这一点，更常让按空返回判 EOF 的循环提前退出；而迭代包装器拿到的是一个独立的生成器，既不是返回包装器自身，也不是直接转发底层流的迭代器对象。

对 addinfourl 而言，最容易写错业务判断的是 code 的默认值与 status 的真实形态：省略第 4 个构造参数时 getcode、code、status 三个口径全部返回 None 而不是 HTTP 默认的 200，显式传 0 又完整保留整数 0；status 是由 property 实现的动态视图，与 getcode() 一样实时读取 self.code。headers 则通过 info() 与 headers 属性暴露同一个字典引用，外部修改会立即穿透。本篇全部结论都在 Python 3.13.10 Windows 上用纯内存脚本实测复现，不引入网络请求、不触碰请求层 API，读者可以直接把断言脚本改造成自己的离线响应测试夹具。

## 操作与核心参数

这段代码在内存里演示两条主线：前半段用 addbase 包三行字节流，打印 MRO、IOBase 判定、readline 前后 dir 差异、共享游标位置与双重 close 结果；后半段用 code=201 构造 addinfourl，打印状态三口径、info 引用同一性、with 读取与退出后双侧关闭状态。输出全为纯 ASCII 固定文本。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import io
from urllib.response import addbase, addinfourl

buf = io.BytesIO(b'alpha\nbeta\ngamma\n')
b = addbase(buf)
mro_names = ','.join(c.__name__ for c in addbase.__mro__)
print('mro=' + mro_names)
print('is_iobase=' + str(isinstance(b, io.IOBase)))
print('dir_has_readline_before=' + str('readline' in dir(b)))
first = b.readline()
part = b.readline(2)
print('cursor_tuple=' + str((first, part, buf.tell())))
print('dir_has_readline_after=' + str('readline' in dir(b)))
b.close()
b.close()
print('closed_both=' + str(b.closed and buf.closed))

fp = io.BytesIO(b'payload')
hdrs = {'Content-Type': 'text/plain'}
r = addinfourl(fp, hdrs, 'https://example.test/demo', code=201)
print('code_triplet=' + str((r.getcode(), r.code, r.status)))
print('info_same_ref=' + str(r.info() is hdrs))
with r as entered:
    print('with_self=' + str(entered is r) + ' body=' + r.read().decode('ascii'))
print('after_with_closed=' + str(r.closed and fp.closed))
```

| 类 / 方法 / 属性 | 定义位置与默认值 | 本机实测行为与边界 |
|---|---|---|
| addbase(fp) 构造函数与继承链 | 继承 tempfile._TemporaryFileWrapper，以 delete=False 初始化 | MRO 只有 addbase、_TemporaryFileWrapper、object 三层，不是 io.IOBase 子类 |
| addbase 的 __getattr__(name) | 在 _TemporaryFileWrapper 中实现，查找 self.file 同名属性 | 可调用的方法会被包一层函数并缓存进实例字典，返回值参与后续 dir 列表 |
| closed 属性与 close() 方法 | closed 经委托读取底层流，close 调 _closer.close() | close 幂等且返回 None，连带关闭底层流；bool 属于 int 子类所以 closed 不被缓存 |
| readline(size) 与 read(size) | 经 __getattr__ 直接调用底层流方法，无包装器私有缓冲 | 游标与底层 BytesIO 完全共享；size 为 0 返回 b 空串但不推进位置，也不代表 EOF |
| __enter__ 与 __exit__ 协议 | addbase 自身重写，退出时固定调用 self.close() | 进入时若 fp 已关闭抛 ValueError；正常返回自身，块内异常退出也会关闭并向外抛出 |
| addinfourl 的 code 与 status | 构造第 4 参 code 默认 None，status 是只读 property | getcode、code、status 三者实时读取同一 self.code；未传 code 时全是 None 而非 200 |
| info()、headers 与 geturl() | info 定义在 addinfo 上，返回 self.headers 引用 | 不复制 headers 字典，外部改字典或替换 r.headers 都会实时反映到 info() 返回值 |

## 离线构造自定义响应对象并接入统一读取代码

假设你在写可插拔的数据抓取层：正式环境由客户端返回文件样响应流，测试环境要求完全离线、零网络。最常见的测试替身错误是直接返回裸 BytesIO，导致上层调用 geturl、getcode 或 info 时抛 AttributeError；或者改返回字典，又丢掉 readline、迭代与 with 协议。用 BytesIO 配合 addinfourl，可以在内存里拼出同时满足文件接口与响应元数据的对象。

操作步骤是：把固定测试正文包成 BytesIO 作为 fp，准备 headers 字典与 URL 字符串，并显式传入第 4 参 code（如 200 或 201），不要依赖省略时默认为 200 的想象，因为实测默认是 None。之后上层无论按 getcode 分支、读 info 取 Content-Type、逐行 readline，还是 with 包住整体读取，都走同一套生产代码路径。

接入前确认两个边界：其一，关闭包装器会连带关闭底层 BytesIO，若外部还要复用该缓冲区，应先复制 bytes 再新建独立流；其二，info() 返回共享字典引用而非快照，上层不要随意修改返回对象。预期结果是测试与生产共用同一读取协议，离开 with 后两侧流均关闭，状态码判断稳定一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import io
from urllib.response import addbase, addinfourl


def ok(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_mro_chain():
    m1 = [c.__name__ for c in addbase.__mro__]
    m2 = [c.__name__ for c in addinfourl.__mro__]
    return m1 == ['addbase', '_TemporaryFileWrapper', 'object'] and m2 == ['addinfourl', 'addinfo', 'addbase', '_TemporaryFileWrapper', 'object'] and not issubclass(addbase, io.IOBase) and not issubclass(addinfourl, io.IOBase)


def c_getattr_delegation():
    b = addbase(io.BytesIO(b'abc\n'))
    try:
        v0 = sorted(vars(b).keys())
        dir_before = 'readline' not in dir(b)
        cls_no_read = not hasattr(addbase, 'read')
        _ = b.closed
        _ = b.closed
        r = b.readline()
        dir_after = 'readline' in dir(b)
        hasattr_inst = hasattr(b, 'readline')
        return cls_no_read and dir_before and dir_after and hasattr_inst and v0 == ['_closer', 'file', 'fp', 'name'] and r == b'abc\n' and ('readline' in vars(b)) and ('closed' not in vars(b)) and b.name == '<urllib response>' and b.file is b.fp
    finally:
        b.close()


def c_shared_cursor():
    buf = io.BytesIO(b'line1\nline2\nline3\n')
    b = addbase(buf)
    try:
        got = (b.readline(), b.readline(3), buf.tell(), b.readlines(), buf.tell())
        return got == (b'line1\n', b'lin', 9, [b'e2\n', b'line3\n'], 18) and len(buf.getvalue()) == 18
    finally:
        b.close()


def c_readline_size_boundaries():
    buf = io.BytesIO(b'abc\ndef\n')
    b = addbase(buf)
    try:
        got = (b.readline(0), buf.tell(), b.readline(2), b.readline(), b.readline(), b.read())
        return got == (b'', 0, b'ab', b'c\n', b'def\n', b'')
    finally:
        b.close()


def c_eof_empty_bytes():
    b = addbase(io.BytesIO(b'x\n'))
    try:
        b.read()
        vals = (b.read(), b.readline(), b.read(10), b.readline(10), b.read(0), b.readline(0))
        return vals == (b'', b'', b'', b'', b'', b'') and all(type(v) is bytes for v in vals)
    finally:
        b.close()


def c_fileno_unsupported():
    b = addbase(io.BytesIO(b'x'))
    try:
        try:
            b.fileno()
            return False
        except Exception as e:
            return type(e) is io.UnsupportedOperation and str(e) == 'fileno' and isinstance(e, OSError) and isinstance(e, ValueError) and issubclass(io.UnsupportedOperation, OSError) and issubclass(io.UnsupportedOperation, ValueError)
    finally:
        b.close()


def c_close_idempotent_and_read_closed():
    buf = io.BytesIO(b'xyz')
    b = addbase(buf)
    r1 = b.close()
    r2 = b.close()
    try:
        b.read()
        read_raised = False
    except Exception as e:
        read_raised = type(e) is ValueError and str(e) == 'I/O operation on closed file.'
    try:
        b.__enter__()
        enter_raised = False
    except Exception as e:
        enter_raised = type(e) is ValueError and str(e) == 'I/O operation on closed file'
    return r1 is None and r2 is None and b.closed is True and buf.closed is True and read_raised and enter_raised


def c_context_manager_closes():
    buf1 = io.BytesIO(b'abcdef\n')
    w = addbase(buf1)
    with w as f:
        inside_ok = (f.closed is False and f.read(3) == b'abc')
    normal_ok = inside_ok and f is w and w.closed is True and buf1.closed is True
    buf2 = io.BytesIO(b'abcdef\n')
    w2 = addbase(buf2)
    caught = False
    try:
        with w2 as f2:
            _ = f2.read(2)
            raise RuntimeError('boom')
    except RuntimeError as e:
        caught = str(e) == 'boom'
    return normal_ok and caught and w2.closed is True and buf2.closed is True


def c_iteration_generator_and_stop():
    b = addbase(io.BytesIO(b'a\nb\nc\n'))
    try:
        it = iter(b)
        if not (type(it).__name__ == 'generator' and it is not b):
            return False
        first = next(it)
        mid = b.readline()
        rest = list(it)
        try:
            next(it)
            stopped = False
        except Exception as e:
            stopped = type(e).__name__ == 'StopIteration' and str(e) == ''
        return first == b'a\n' and mid == b'b\n' and rest == [b'c\n'] and stopped and b.readline() == b''
    finally:
        b.close()


def c_addinfourl_defaults():
    fp = io.BytesIO(b'hello world\n')
    hdrs = {'Content-Type': 'text/plain'}
    url = 'https://example.test/api/items'
    r = addinfourl(fp, hdrs, url)
    try:
        keys = sorted(vars(r).keys())
        hdrs['X-Extra'] = '7'
        mro_names = [c.__name__ for c in type(r).__mro__]
        return (keys == ['_closer', 'code', 'file', 'fp', 'headers', 'name', 'url'] and r.geturl() == url and r.url == url and r.getcode() is None and r.code is None and r.status is None and hasattr(r, 'status') and r.info() is hdrs and r.headers is hdrs and r.info()['X-Extra'] == '7' and r.fp is fp and r.file is fp and not isinstance(r, io.IOBase) and mro_names == ['addinfourl', 'addinfo', 'addbase', '_TemporaryFileWrapper', 'object'] and 'info' in type(r).__mro__[1].__dict__)
    finally:
        r.close()


results = [
    ('mro_chain_matches_tempfile_wrapper', ok(c_mro_chain)),
    ('getattr_delegates_and_caches_methods', ok(c_getattr_delegation)),
    ('shared_cursor_and_readlines_rest', ok(c_shared_cursor)),
    ('readline_size_zero_keeps_cursor', ok(c_readline_size_boundaries)),
    ('eof_returns_empty_bytes', ok(c_eof_empty_bytes)),
    ('fileno_unsupported_on_bytesio', ok(c_fileno_unsupported)),
    ('close_idempotent_and_closes_fp', ok(c_close_idempotent_and_read_closed)),
    ('context_manager_closes_on_exception', ok(c_context_manager_closes)),
    ('iter_generator_shares_cursor_and_stops', ok(c_iteration_generator_and_stop)),
    ('addinfourl_defaults_and_shared_info', ok(c_addinfourl_defaults)),
]
assert len(results) == 10 and all(v is True for _, v in results), results
assert len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
mro_chain_matches_tempfile_wrapper=true
getattr_delegates_and_caches_methods=true
shared_cursor_and_readlines_rest=true
readline_size_zero_keeps_cursor=true
eof_returns_empty_bytes=true
fileno_unsupported_on_bytesio=true
close_idempotent_and_closes_fp=true
context_manager_closes_on_exception=true
iter_generator_shares_cursor_and_stops=true
addinfourl_defaults_and_shared_info=true
```

![urllib 的 addbase 与 addinfourl 包装契约实测 终端实测输出截图](/images/python-urllib-response-addbase-addinfourl-wrapper-output.png)

先看类型与反射相关的两组结果：`mro_chain_matches_tempfile_wrapper=true` 与 `getattr_delegates_and_caches_methods=true`。本机 Python 3.13.10 上，addbase 的 MRO 类名序列精确是 addbase、_TemporaryFileWrapper、object 三项，addinfourl 则是 addinfourl、addinfo、addbase、_TemporaryFileWrapper、object 五项，二者 issubclass 检查 io.IOBase 均为 False。读标准库源码可以看到 addbase 类体里除了文档字符串只写了 __init__、__repr__、__enter__、__exit__ 四个方法，连 close 都不是自己定义的，而是继承自 _TemporaryFileWrapper。它的 __init__ 调用父类初始化时传入固定名字字符串 <urllib response> 和 delete=False，所以实例初始自有属性 vars 恰好是 _closer、file、fp、name 四个键，其中 file 与 fp 指向同一个底层流，name 就是那个固定提示字符串。

为什么 hasattr(addbase, "read") 是 False，实例却能正常调用 readline？奥秘在 _TemporaryFileWrapper.__getattr__。当正常属性查找失败时，它从 self.__dict__ 取出 file（注意它读的是 file 而不是 fp，fp 只是 addbase 额外保留的历史兼容别名），执行 getattr(file, name) 拿到底层流的真实属性；如果该属性可调用，就用 functools.wraps 包一层转发函数，把包装器的 _closer 挂到函数的 _closer 属性上，让底层文件在包装器存活期间不会被误回收关闭，随后只要不是 int 类型就执行 setattr(self, name, 结果) 缓存在实例字典里。这里有个非常妙的 Python 类型细节：bool 是 int 的子类，所以 closed 返回 True 或 False 时 isinstance(a, int) 成立，不会被缓存，每次都实时读取底层流状态；而 readline 这类方法对象会被缓存。缓存又带来第二个可观测现象：首次调用前 readline 不在实例 vars 里，所以 "readline" in dir(b) 为 False；一旦调用过 b.readline()，名字进入实例字典，dir(b) 会把实例字典键合并进来，之后 "readline" in dir(b) 就变成 True。这正解释了脚本里先记录 dir_before 为假、读完一行后记录 dir_after 为真的断言顺序，也解释了为什么静态代码补全和 isinstance IOBase 检查会漏掉它——它走的是鸭子类型协议，不是 IOBase 继承体系。

中间四组输出 `shared_cursor_and_readlines_rest=true`、`readline_size_zero_keeps_cursor=true`、`eof_returns_empty_bytes=true`、`fileno_unsupported_on_bytesio=true` 把底层流位置与异常行为钉死了。用总长 18 字节的 b"line1
line2
line3
" 做流内容：第一次 readline 返回 6 字节的 b"line1
"，紧接着 readline(3) 只取下一行前 3 字节 b"lin"，此时直接查外部 buf.tell() 得到 9，说明包装器没有任何私有读缓冲或独立游标；再调 readlines() 得到 [b"e2
", b"line3
"]，第一行正是上一行剩下的后半截，最后 buf.tell() 到达末尾 18。readline(0) 是极易误判的边界：在流位置 0 调它返回 b""，但随后 buf.tell() 仍然是 0，后面 readline(2) 仍读到 b"ab"、再读得到 b"c
" 和 b"def
"——size 为 0 只是「最多读 0 字节」，空返回并不代表 EOF。真正到 EOF 后，read()、readline()、带正数参数的 read(10)、readline(10) 以及 read(0)、readline(0) 六个调用全部返回空 bytes，类型严格是 bytes 而不是 None。对无操作系统文件描述符的 BytesIO 调 b.fileno() 会原样抛出底层流的 io.UnsupportedOperation，文本精确是 fileno；这个异常类同时继承 OSError 和 ValueError，所以用 except OSError 或 except ValueError 都能捕获到它，排查磁盘文件与内存流差异时这一点很实用。

最后四组结果 `close_idempotent_and_closes_fp=true`、`context_manager_closes_on_exception=true`、`iter_generator_shares_cursor_and_stops=true`、`addinfourl_defaults_and_shared_info=true` 覆盖资源生命周期与高层接口。连续调两次 b.close() 返回值都是 None，包装器与底层 BytesIO 的 closed 同时变 True；关闭后再 read 抛 ValueError（文本为 I/O operation on closed file. 末尾带句点），关闭后手动调 __enter__ 也抛 ValueError，但 addbase 源码里那句文本没有末尾句点（I/O operation on closed file），两处细微差别都来自本机真实运行。with 语句在块内让 f.closed 保持 False，退出时无论正常结束还是块内主动 raise RuntimeError 都会执行 close，并且异常不会被吞掉而是继续向外传播，捕获到的运行时错误原文仍是 boom。迭代方面，iter(b) 返回的不是 b 本身，而是 _TemporaryFileWrapper.__iter__ 生成的一个新 generator 对象，源码特意写成 for line in self.file: yield line 而不写 yield from self.file，注释说明是为了避开生成器销毁时连带关闭文件的问题；因此 next 取走 b"a
" 后紧接着 b.readline() 读走的是同一游标上的 b"b
"，再把生成器 list 完只剩 [b"c
"]，耗尽后 next 抛文本为空串的 StopIteration。addinfourl 默认构造（省略第 4 参）时，sorted(vars(r)) 精确多出 code、headers、url 三键而凑齐七键（含 _closer、file、fp），url 属性与 geturl() 相等，getcode()、code、status 三者都是 None 而绝不是 200；status 是类上的 property 所以不在实例 vars 中。info() 与 r.headers 都是传入字典的同一引用，外部往 hdrs 里加 X-Extra 键，r.info() 立刻能读到。

## 常见报错与排查对照

下面把手工构造与使用这两个包装器时最容易遇到的异常和反常现象集中列出。表中异常类型名来自本机 Python 3.13.10 实跑捕获结果，第三列给出不改架构前提下的具体改法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| isinstance 检查 io.IOBase 返回 False 但 read 可用 | addbase 继承 _TemporaryFileWrapper 而非 IOBase，走鸭子类型委托 | 上层改用 hasattr 检查所需方法或按协议写类型注解，不要硬卡 IOBase 继承 |
| 在类上 dir 或 hasattr 找不到 read 方法 | read 系列未定义在类体里，由实例 __getattr__ 动态转发 | 反射扫描放在实例上进行，或直接按协议调用，别拿 dir(addbase) 当方法全集 |
| readline 传 size 为 0 返回空串后逻辑误判 EOF | size=0 语义是最多读 0 字节，流位置不动，底层游标仍在原处 | 循环判结束用无参或正数 size 读取，或对返回空串后再查 tell 是否变化 |
| 调用 fileno 抛 io.UnsupportedOperation: fileno | 被包装的底层对象是 BytesIO 等内存流，没有操作系统文件描述符 | 需要 fileno 时改用真实文件对象；内存流场景直接捕获 OSError 或 ValueError |
| 关闭包装器后外部持有的 BytesIO 也被关闭 | close 经由 _closer 直接关闭 self.file，包装器不隔离底层句柄 | 共享缓冲区先 copy 或 getvalue 后重建独立 BytesIO，避免多方共用一个流 |
| 省略第 4 参构造后 if getcode 等于 200 判断不成立 | addinfourl 的 code 参数默认值是 None，不会自动补成 200 | 构造时显式传 code；分支判断同时处理 None 与非 200 整数码 |
| 打印 repr 后发现两次运行地址不同或泄露内部信息 | __repr__ 拼接了 id(self) 十进制值与底层流对象的 repr | 日志只记录 geturl 与 getcode 等稳定字段，不要把对象 repr 做快照比对 |

## 进阶实测：状态码动态绑定、流方法委托与鸭子类型边界

基础部分验证了 addbase 的委托骨架，进阶脚本把视线移到 addinfourl 的属性联动与更宽的文件方法面上：状态码和 headers 在运行期被修改后 getter 是否跟着变，seek、tell、readinto、带提示值的 readlines 是否原样落到同一底层流，以及包装器关闭后元数据方法与文件方法为何表现不同。最后还用一个不继承任何标准流基类的自定义对象验证鸭子类型边界。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import io
from urllib.response import addbase, addinfourl


class MiniStream:
    def __init__(self, chunks):
        self._chunks = list(chunks)
        self.closed = False

    def read(self, n=-1):
        if not self._chunks:
            return b''
        return self._chunks.pop(0)

    def close(self):
        self.closed = True


def ok(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_explicit_code201():
    fp = io.BytesIO(b'body')
    r = addinfourl(fp, {'Content-Type': 'text/plain'}, 'https://example.test/x', code=201)
    try:
        return (r.getcode(), r.code, r.status, r.geturl(), r.url) == (201, 201, 201, 'https://example.test/x', 'https://example.test/x') and type(r.status) is int
    finally:
        r.close()


def c_status_reads_live_code():
    r = addinfourl(io.BytesIO(b'x'), {}, 'https://example.test/live', code=200)
    try:
        before = (r.getcode(), r.status)
        r.code = 204
        after = (r.getcode(), r.code, r.status)
        return before == (200, 200) and after == (204, 204, 204) and type(addinfourl).__dict__.get('status') is None and isinstance(addinfourl.__dict__['status'], property)
    finally:
        r.close()


def c_code_zero_and_none_distinct():
    r1 = addinfourl(io.BytesIO(b'a'), {}, 'u1')
    r2 = addinfourl(io.BytesIO(b'b'), {}, 'u2', code=0)
    try:
        return (r1.getcode(), r1.status) == (None, None) and (r2.getcode(), r2.code, r2.status) == (0, 0, 0)
    finally:
        r1.close()
        r2.close()


def c_info_and_headers_live_ref():
    h1 = {'A': '1'}
    r = addinfourl(io.BytesIO(b'z'), h1, 'https://example.test/h')
    try:
        same_initial = r.info() is h1 and r.headers is h1 and r.info() == {'A': '1'}
        h1['B'] = '2'
        sees_mutation = r.info()['B'] == '2'
        h2 = {'C': '3'}
        r.headers = h2
        return same_initial and sees_mutation and r.info() is h2 and r.info()['C'] == '3'
    finally:
        r.close()


def c_addinfourl_with_reads_body():
    fp = io.BytesIO(b'body')
    r = addinfourl(fp, {'K': 'V'}, 'https://example.test/w', code=201)
    with r as entered:
        inside = (entered is r, r.closed, fp.closed, entered.read())
    after = (r.closed, fp.closed, r.getcode(), r.geturl())
    return inside == (True, False, False, b'body') and after == (True, True, 201, 'https://example.test/w')


def c_seek_tell_readinto_delegate():
    buf = io.BytesIO(b'0123456789')
    b = addbase(buf)
    try:
        t0 = b.tell()
        s1 = b.seek(3)
        t1 = b.tell()
        r2 = b.read(2)
        m = bytearray(3)
        n = b.readinto(m)
        pos_mid = buf.tell()
        send = b.seek(0, 2)
        return (t0, s1, t1, r2, n, bytes(m), pos_mid, send) == (0, 3, 3, b'34', 3, b'567', 8, 10)
    finally:
        b.close()


def c_readlines_sizehint_delegates():
    buf = io.BytesIO(b'ab\ncd\nef\n')
    b = addbase(buf)
    try:
        return b.readlines(5) == [b'ab\n', b'cd\n'] and b.readlines() == [b'ef\n'] and b.readlines() == []
    finally:
        b.close()


def c_method_wrapper_and_repr_shape():
    fp = io.BytesIO(b'abc\n')
    b = addbase(fp)
    try:
        m = b.readline
        rp = repr(b)
        return (hasattr(m, '_closer') and m._closer is b._closer and m.__name__ == 'readline' and m.__wrapped__.__self__ is fp and m() == b'abc\n' and rp.startswith('<addbase at ') and ' whose fp = ' in rp and rp.endswith('>'))
    finally:
        b.close()


def c_meta_readable_after_close():
    fp = io.BytesIO(b'payload')
    r = addinfourl(fp, {'H': '1'}, 'https://example.test/closed', code=202)
    r.read(2)
    r.close()
    r.close()
    try:
        r.read(1)
        read_err = False
    except Exception as e:
        read_err = type(e) is ValueError
    meta = (r.geturl(), r.getcode(), r.status, r.info())
    return r.closed and fp.closed and read_err and meta == ('https://example.test/closed', 202, 202, {'H': '1'}) and 'geturl' not in vars(r)


def c_custom_duck_stream_works():
    ms = MiniStream([b'one', b'two'])
    b = addbase(ms)
    got = (b.read(), b.read(), b.read())
    before = b.closed
    b.close()
    b.close()
    return got == (b'one', b'two', b'') and before is False and b.closed is True and ms.closed is True and not isinstance(b, io.IOBase)


results = [
    ('explicit_code201_aligns_all_three', ok(c_explicit_code201)),
    ('status_property_reads_live_code', ok(c_status_reads_live_code)),
    ('code_zero_and_none_not_confused', ok(c_code_zero_and_none_distinct)),
    ('info_and_headers_share_live_ref', ok(c_info_and_headers_live_ref)),
    ('with_reads_body_and_closes_both', ok(c_addinfourl_with_reads_body)),
    ('seek_tell_readinto_delegate_to_fp', ok(c_seek_tell_readinto_delegate)),
    ('readlines_sizehint_delegates', ok(c_readlines_sizehint_delegates)),
    ('delegated_wrapper_and_repr_shape', ok(c_method_wrapper_and_repr_shape)),
    ('metadata_survives_wrapper_close', ok(c_meta_readable_after_close)),
    ('custom_duck_stream_not_iobase', ok(c_custom_duck_stream_works)),
]
assert len(results) == 10 and all(v is True for _, v in results), results
assert len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
explicit_code201_aligns_all_three=true
status_property_reads_live_code=true
code_zero_and_none_not_confused=true
info_and_headers_share_live_ref=true
with_reads_body_and_closes_both=true
seek_tell_readinto_delegate_to_fp=true
readlines_sizehint_delegates=true
delegated_wrapper_and_repr_shape=true
metadata_survives_wrapper_close=true
custom_duck_stream_not_iobase=true
```

第一组四个键 `explicit_code201_aligns_all_three=true`、`status_property_reads_live_code=true`、`code_zero_and_none_not_confused=true`、`info_and_headers_share_live_ref=true` 把状态与元数据的绑定方式说透了。显式传 code=201 时，getcode()、code 属性、status 属性返回值全是整数 201，且 type(r.status) 严格为 int；省略 code 时三者全是 None，显式传 code=0 时三者又精确等于整数 0 而不是被当成假值替换成默认值——这说明构造器与访问器都没有做 or 200 之类的兜底，完全原样保存 self.code。再看源码，addinfourl 类里 status 是一个 property，函数体就是 return self.code，getcode 方法同样 return self.code，geturl 则 return self.url，没有任何私有缓存副本。所以脚本在构造后把 r.code 从 200 改成 204，下一次读 getcode()、code、status 立刻全部变成 204。headers 也是同理：addinfo.info 的函数体只有一句 return self.headers，初始时 r.info() is r.headers 为 True，外部往原字典 h1 里加键能立即被读到；如果把 r.headers 重新赋值为另一个字典 h2，r.info() 也跟着返回新字典 h2 的引用。注意区分「改原字典内容」与「重新赋值属性」两条路径：前者是共享可变对象的自然结果，后者是实例属性查找在运行时解析的结果。也正因为这三者都是实例属性或读实例属性的 property，它们在底层字节流 EOF 时照样返回 201 或 204，不会返回空。

第二组三个键 `with_reads_body_and_closes_both=true`、`seek_tell_readinto_delegate_to_fp=true`、`readlines_sizehint_delegates=true` 演示上下文管理与随机访问、批量读委托。在 with r as entered 块里，entered is r 为 True，这来自 addbase 自己重写的 __enter__（父类 _TemporaryFileWrapper 的 __enter__ 会调底层 file.__enter__ 并拿到底层对象，所以 addbase 必须重写以保证 as 拿到包装器本身），块内 r.closed 与 fp.closed 都还是 False，r.read() 原样读出 b"body"；一出 with 块，__exit__ 调 self.close()，r.closed 和 fp.closed 同时变 True。底层流方法委托与直接用 BytesIO 完全等价：在内容 b"0123456789" 上初始 tell() 为 0，seek(3) 返回新位置 3，read(2) 返回 b"34"，随后准备长度为 3 的 bytearray 调 readinto 返回写入字节数 3 且缓冲内容变成 b"567"，此刻立刻读底层 buf.tell() 得到 8，再执行 seek(0, 2)（即相对末尾偏移 0）返回总长 10。这里脚本特意把 seek 末尾之前的位置先存进变量再组元组，避免 Python 元组从左到右求值顺序掩盖中间位置。readlines(sizehint) 也一样直接转发给 BytesIO：对 b"ab
cd
ef
" 调 readlines(5)，它读第一行累计 3 字节还不到提示值 5，继续读第二行累计 6 字节后停止，所以返回 [b"ab
", b"cd
"]；接着无参 readlines() 返回剩余的 [b"ef
"]，到底后再调 readlines() 返回空列表 []。对比 read 系到 EOF 返回空 bytes，readlines 系到 EOF 返回空 list，做类型严格校验时不要把两者混为一谈。

第三组两个键 `delegated_wrapper_and_repr_shape=true` 与 `metadata_survives_wrapper_close=true` 揭示包装器对象与底层流对象的状态分离。先看委托生成的方法对象：触发一次属性查找拿到 m = b.readline 后，这个函数除了保留原方法名 __name__ 为 readline（靠 functools.wraps），还带有一个自定义属性 _closer，且 m._closer is b._closer 为 True，__wrapped__.__self__ 正是底层 BytesIO。这样即使外部暂时删掉对 b 的引用，只要手里还拿着这个委托方法引用，_closer 链路就能避免底层文件被提前回收关闭，这也是 CPython 源码注释里明确写的设计意图。repr(b) 则由 addbase.__repr__ 拼出，形如尖括号包住类名、at 加十进制 id、whose fp 加底层流 repr；因为含对象身份标识，脚本只断言它以 <addbase at 开头、含 whose fp 分隔片段并以大于号结尾，正文与日志都不该对它做跨进程相等假设。再看关闭后的不对称现象：r 读完前两个字节后连调两次 close()，r.closed 和 fp.closed 都为 True，随后 r.read(1) 立刻抛 ValueError，但 r.geturl() 仍返回原 URL，r.getcode() 与 r.status 仍返回 202，r.info() 仍返回原 headers 字典；甚至 r.geturl 本身也不在 vars(r) 里，因为它是定义在类上的普通方法而非 __getattr__ 动态缓存进实例字典的方法。原因在于这些元数据存在包装器自己的 __dict__ 中（url、code、headers），读它们完全不需要触碰已关闭的 fp；而 read 被委托给 fp.read，底层 BytesIO 关闭后自然会拒绝读写。工程上这意味着关闭响应后再排查 getcode 或 info 不会二次报错，但千万别试图关流后继续读正文。

最后一个键 `custom_duck_stream_not_iobase=true` 检验了包装器的协议假设边界。脚本定义了一个普通类 MiniStream，不继承 io.IOBase 也不继承 BytesIO，只实现三个成员：保存剩余片段列表并在 read 时依次弹出 b"one"、b"two"（耗尽后返回 b""）的 read 方法、把实例属性 closed 置 True 的 close 方法，以及初始为 False 的布尔属性 closed。把它交给 addbase 后，连续三次 read 精确得到 (b"one", b"two", b"")，关闭前 b.closed 为 False，连续调两次 b.close() 后 b.closed 和底层 ms.closed 都变成 True，同时 isinstance(b, io.IOBase) 依然是 False。整条链路能跑通，是因为 addbase 构造时从不做 IOBase 类型检查，_TemporaryFileWrapper 只要求底层对象有 close 方法并保存为 file，close 动作通过 _closer 调用底层 close，而读操作通过 __getattr__ 转发到自定义对象的 read。不过 MiniStream 没有实现 fileno、seek 或 readline，若对包装器调这些方法，__getattr__ 里的 getattr(file, name) 会直接抛 AttributeError——委托只是透明转发，不会凭空给底层对象增加能力。这一点对写自定义响应流替身特别重要：上层代码用到哪些方法，你的底层流替身就必须真实实现哪些方法；而只要实现文件读写关闭这几个核心方法，addbase 与 addinfourl 就能把它包装得像一个标准响应一样工作。

## 注意事项与适用边界

- 关闭 addbase 或 addinfourl 会连带关闭底层流对象，如果底层是多方共享的缓冲区或外部已打开的流，先用 getvalue 复制字节再包独立 BytesIO。
- status 属性是定义在 addinfourl 上的 property 而非实例字典键，反射遍历 vars(r) 时看不到 status，要用 hasattr 或直接属性访问确认存在。
- readline(0) 返回空字节但不移动流位置，readlines() 在 EOF 返回空列表而 readline 在 EOF 返回空字节，写循环与断言时要区分三种空值语义。
- 委托方法会被 __getattr__ 缓存到实例字典，导致调用前后 dir(实例) 结果不同；自定义底层流若重绑定同名方法属性，已缓存的包装方法不会自动刷新。

