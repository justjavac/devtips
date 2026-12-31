---
title: wsgiref.util 拼 URI 与 FileWrapper 边界实测
slug: python-wsgiref-util-request-uri-application-uri-filewrapper
summary: HTTP_HOST 优先且空查询串不加问号，FileWrapper 不自动关流也不支持 with。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-31'
publishedAt: '2026-12-31'
tags:
- python
- wsgi
- pep3333
- stdlib
---

在 Python 标准库 wsgiref.util 中，request_uri、application_uri 与 FileWrapper 分别负责由 WSGI environ 还原请求地址、计算应用挂载根地址以及把文件式流包装成可迭代响应体，本文用纯内存最小 environ 与假流实测三者的边界契约。

凭经验猜 URI 拼接逻辑很容易踩坑：以为总读 SERVER_NAME 与 SERVER_PORT，以为挂载点缺斜杠会自动补齐。读源码可知 request_uri 只是先取 application_uri，再拼转义后的 PATH_INFO 与可选查询串，因此 HTTP_HOST 非空就完全接管 authority 并忽略 SERVER_PORT，连默认端口省略规则都不套用。挂载边界上两段路径直接首尾相连，既不补斜杠也不折叠重复斜杠，格式偏差会原样进入最终地址。

编码约定同样反直觉。PEP 3333 规定 PATH_INFO 是原始路径字节按 latin-1 解码后的 str，而 request_uri 的 quote 编码参数正是 latin-1：先编码回原始字节再做百分号转义，恰好还原 UTF-8 序列。若直接塞入原生中文 Unicode 字符串，超出 255 的码点会在 latin-1 编码时抛 UnicodeEncodeError。SCRIPT_NAME 则按默认安全字符集处理，空格变百分号 20，已有百分号被二次转义成百分号 25。

FileWrapper 的实现比名字更精简：类上没有定义 close 方法，只在构造时检测底层有 close 才把它绑成实例属性，底层没有 close 包装器也就没有 close。迭代器就是包装器自身，每次 next 只调一次 read 并原样返回；遇到空结果抛 StopIteration 时不会自动关流，且对象不支持上下文管理协议，写 with 会抛 TypeError。手动消费必须配合 try 与 finally 调 close，交给 WSGI 服务器托管时则由容器按规范负责关闭。

## 操作与核心参数

核心代码手工构造最小 environ 字典，依次打印完整请求地址、去查询串地址、应用挂载地址，以及 HTTP_HOST 覆盖、80 端口省略、空查询串和 UTF-8 字节 latin-1 路径的实际结果。

随后用 io.BytesIO 演示按 4 字节切块与手动关闭时序，并捕获 with 语句抛出的异常类型名。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import io
import wsgiref.util as wu

env = {
    'wsgi.version': (1, 0), 'wsgi.url_scheme': 'http', 'REQUEST_METHOD': 'GET',
    'SERVER_NAME': 'example.test', 'SERVER_PORT': '8080',
    'SCRIPT_NAME': '/app', 'PATH_INFO': '/items/42', 'QUERY_STRING': 'a=1&b=2',
}
lines = []
lines.append('request_uri: ' + wu.request_uri(dict(env)))
lines.append('no_query: ' + wu.request_uri(dict(env), include_query=False))
lines.append('app_uri: ' + wu.application_uri(dict(env)))
lines.append('http_host: ' + wu.request_uri(dict(env, HTTP_HOST='api.example.test')))
lines.append('port_80: ' + wu.request_uri(dict(env, SERVER_PORT='80')))
lines.append('empty_query: ' + wu.request_uri(dict(env, QUERY_STRING='')))
raw_path = b'/caf\xc3\xa9/\xe4\xb8\xad'
env_l1 = dict(env, SCRIPT_NAME='', PATH_INFO=raw_path.decode('latin-1'))
lines.append('latin1_path: ' + wu.request_uri(env_l1))
buf = io.BytesIO(b'abcdefghij')
fw = wu.FileWrapper(buf, blksize=4)
try:
    chunks = [c.decode('ascii') for c in fw]
    closed_after_iter = buf.closed
finally:
    fw.close()
lines.append('fw_chunks: ' + ','.join(chunks))
lines.append('fw_auto_closed_on_iter: ' + str(closed_after_iter))
lines.append('fw_closed_after_manual_close: ' + str(buf.closed))
try:
    with wu.FileWrapper(io.BytesIO(b'ab')) as f:
        list(f)
except Exception as e:
    lines.append('with_error_type: ' + type(e).__name__)
sys.stdout.write('\n'.join(lines) + '\n')
```

| 函数或属性 | 签名与默认行为 | 本机实测要点 |
|---|---|---|
| request_uri 的 include_query 参数 | 默认值为 True，仅在查询串非空且该开关为真时追加问号和原文查询串 | 空字符串或缺失键不补问号，非空时原样拼接不再二次编码 |
| HTTP_HOST 优先级与默认端口省略规则 | HTTP_HOST 非空时优先作为整个 authority 使用，不再读取服务名与端口 | 不带端口的 HTTP_HOST 连非默认 SERVER_PORT 也一并忽略，带端口则原样保留 |
| application_uri 返回根地址范围 | 由协议、authority 与转义后的 SCRIPT_NAME 组成，不含 PATH_INFO 与查询串 | 只到应用挂载点，根挂载时末尾自带斜杠而非根挂载不额外补尾斜杠 |
| SCRIPT_NAME 与剩余路径拼接边界规则 | 为空或缺失时 application_uri 回退为斜杠，request_uri 拼路径时去掉转义路径首字符 | 挂载点与 PATH_INFO 之间从不主动插入斜杠，尾斜杠叠加会产生双斜杠 |
| PATH_INFO 的 quote 安全字符集合 | 安全字符集合为斜杠、分号、等号、逗号，编码参数固定为 latin-1 | 百分号会被二次编码成 25，非安全字节转成大写十六进制百分号形式 |
| FileWrapper 构造参数与块大小 | 签名为 filelike 加 blksize，默认块大小 8192，保存为实例属性 | 只有底层流具有 close 时才设置实例 close，类本身不提供 close 方法 |
| FileWrapper 迭代协议与关闭方式 | __iter__ 返回自身，__next__ 每次 read 一块，读到空结果抛 StopIteration | 耗尽迭代不自动关流，with 抛 TypeError，手动 close 直接调用底层 close |

## 反向代理挂载子应用时的地址拼装与文件响应

设想内网管理面板挂在反向代理的子路径下，后端要拼外部回调地址与下载链接。不能盲目把 Host 头、挂载前缀和剩余路径直接相加：Host 可能自带端口，代理又可能给挂载前缀留了尾斜杠。先用 application_uri 取应用根地址、用 request_uri 取当前完整地址，能清楚区分跳转目标是应用入口还是具体资源。

排查环境差异时手工构造最小 environ 字典，按需覆盖 HTTP_HOST、SERVER_PORT、协议与两个路径键反复对比。重点看三个信号：HTTP_HOST 非空后 SERVER_PORT 是否被忽略、两段路径斜杠是否叠成双斜杠、已编码查询串是否被二次转义。无需启动 HTTP 服务，字典推导式即可批量覆盖组合。

文件下载接口把二进制流交给 WSGI 服务器前，可用 FileWrapper 固定读取块大小，并在自己的辅助代码里显式安排关闭。临时消费包装器时既不能用 with，也不能假设 for 循环跑完流就关了；先读取所需内容、再在 finally 中调用 close，才能兼顾句柄释放与服务器接管职责。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import inspect
import io
import wsgiref.util as wu

BASE = {
    'wsgi.version': (1, 0), 'wsgi.url_scheme': 'http', 'REQUEST_METHOD': 'GET',
    'SERVER_NAME': 'example.test', 'SERVER_PORT': '8080',
    'SCRIPT_NAME': '/app', 'PATH_INFO': '/items/42', 'QUERY_STRING': 'a=1&b=2',
}

class CounterStream:
    def __init__(self, data=b'abcdefghij'):
        self.data = data
        self.pos = 0
        self.close_count = 0
        self.read_sizes = []
    def read(self, n):
        self.read_sizes.append(n)
        chunk = self.data[self.pos:self.pos + n]
        self.pos += len(chunk)
        return chunk
    def close(self):
        self.close_count += 1

def guard(fn):
    try:
        return fn() is True
    except Exception:
        return False

def check_signatures():
    s1 = str(inspect.signature(wu.request_uri))
    s2 = str(inspect.signature(wu.application_uri))
    s3 = str(inspect.signature(wu.FileWrapper.__init__))
    d = inspect.signature(wu.FileWrapper.__init__).parameters['blksize'].default
    return s1 == '(environ, include_query=True)' and s2 == '(environ)' and s3 == '(self, filelike, blksize=8192)' and d == 8192

def check_base_uri_split():
    env = dict(BASE)
    snap = dict(env)
    r1 = wu.request_uri(env)
    r2 = wu.request_uri(env, include_query=False)
    a1 = wu.application_uri(env)
    return (r1 == 'http://example.test:8080/app/items/42?a=1&b=2'
            and r2 == 'http://example.test:8080/app/items/42'
            and a1 == 'http://example.test:8080/app'
            and env == snap)

def check_http_host_override():
    e1 = wu.request_uri(dict(BASE, HTTP_HOST='api.example.test'))
    e2 = wu.request_uri(dict(BASE, HTTP_HOST='api.example.test:9000'))
    e3 = wu.request_uri({**BASE, 'wsgi.url_scheme': 'https', 'HTTP_HOST': 'sec.test:443', 'SERVER_PORT': '8443'})
    e4 = wu.request_uri(dict(BASE, HTTP_HOST='', SERVER_PORT='8080'))
    e5 = wu.request_uri(dict(BASE, HTTP_HOST='EXAMPLE.test:80'))
    return (e1 == 'http://api.example.test/app/items/42?a=1&b=2'
            and e2 == 'http://api.example.test:9000/app/items/42?a=1&b=2'
            and e3 == 'https://sec.test:443/app/items/42?a=1&b=2'
            and e4 == 'http://example.test:8080/app/items/42?a=1&b=2'
            and e5 == 'http://EXAMPLE.test:80/app/items/42?a=1&b=2')

def check_default_ports():
    c1 = wu.request_uri(dict(BASE, SERVER_PORT='80'))
    c2 = wu.application_uri(dict(BASE, SERVER_PORT='80'))
    c3 = wu.request_uri({**BASE, 'wsgi.url_scheme': 'https', 'SERVER_PORT': '443'})
    c4 = wu.request_uri({**BASE, 'wsgi.url_scheme': 'https', 'SERVER_PORT': '8443'})
    c5 = wu.request_uri({**BASE, 'wsgi.url_scheme': 'https', 'SERVER_PORT': '80'})
    c6 = wu.request_uri(dict(BASE, SERVER_PORT='443'))
    c7 = wu.request_uri({**BASE, 'wsgi.url_scheme': 'ftp', 'SERVER_PORT': '80'})
    return (c1 == 'http://example.test/app/items/42?a=1&b=2'
            and c2 == 'http://example.test/app'
            and c3 == 'https://example.test/app/items/42?a=1&b=2'
            and c4 == 'https://example.test:8443/app/items/42?a=1&b=2'
            and c5 == 'https://example.test:80/app/items/42?a=1&b=2'
            and c6 == 'http://example.test:443/app/items/42?a=1&b=2'
            and c7 == 'ftp://example.test/app/items/42?a=1&b=2')

def check_query_rules():
    e_empty = dict(BASE, QUERY_STRING='')
    e_missing = {k: v for k, v in BASE.items() if k != 'QUERY_STRING'}
    no_q = 'http://example.test:8080/app/items/42'
    return (wu.request_uri(e_empty, True) == no_q
            and wu.request_uri(e_empty, False) == no_q
            and wu.request_uri(e_missing, True) == no_q
            and wu.request_uri(dict(BASE, QUERY_STRING='a='), True) == no_q + '?a='
            and wu.request_uri(dict(BASE, QUERY_STRING='a=1+2&%E4%B8%AD=1'), True) == no_q + '?a=1+2&%E4%B8%AD=1'
            and wu.request_uri(dict(BASE, QUERY_STRING='a'), True) == no_q + '?a'
            and wu.request_uri(dict(BASE, QUERY_STRING='a=1'), False) == no_q)

def check_pep3333_latin1_path():
    raw = b'/caf\xc3\xa9/\xe4\xb8\xad'
    path_l1 = raw.decode('latin-1')
    u1 = wu.request_uri(dict(BASE, SCRIPT_NAME='', PATH_INFO=path_l1))
    u2 = wu.request_uri(dict(BASE, SCRIPT_NAME='/app', PATH_INFO=path_l1, QUERY_STRING=''))
    a1 = wu.application_uri(dict(BASE, SCRIPT_NAME='/my app'))
    a2 = wu.application_uri(dict(BASE, SCRIPT_NAME='/s%20'))
    return (u1 == 'http://example.test:8080/caf%C3%A9/%E4%B8%AD?a=1&b=2'
            and u2 == 'http://example.test:8080/app/caf%C3%A9/%E4%B8%AD'
            and a1 == 'http://example.test:8080/my%20app'
            and a2 == 'http://example.test:8080/s%2520')

def check_mount_and_safe_chars():
    u1 = wu.request_uri(dict(BASE, SCRIPT_NAME='', PATH_INFO='abc', QUERY_STRING=''))
    u2 = wu.request_uri(dict(BASE, SCRIPT_NAME='/app/', PATH_INFO='/x', QUERY_STRING=''))
    u3 = wu.request_uri(dict(BASE, SCRIPT_NAME='/s', PATH_INFO='/a=b,c;d:f+g?h', QUERY_STRING=''))
    u4 = wu.request_uri(dict(BASE, SCRIPT_NAME='', PATH_INFO='', QUERY_STRING=''))
    return (u1 == 'http://example.test:8080/bc'
            and u2 == 'http://example.test:8080/app//x'
            and u3 == 'http://example.test:8080/s/a=b,c;d%3Af%2Bg%3Fh'
            and u4 == 'http://example.test:8080/')

def check_fw_chunks():
    buf = io.BytesIO(b'abcdefghij')
    fw = wu.FileWrapper(buf, blksize=4)
    chunks = list(fw)
    again_stop = False
    try:
        next(fw)
    except StopIteration:
        again_stop = True
    return (chunks == [b'abcd', b'efgh', b'ij']
            and all(type(c) is bytes for c in chunks)
            and iter(fw) is fw
            and hasattr(fw, '__next__')
            and fw.blksize == 4
            and fw.filelike is buf
            and again_stop
            and buf.closed is False)

def check_fw_close_binding():
    cs = CounterStream(b'abcdef')
    fw = wu.FileWrapper(cs, blksize=3)
    hc_class = hasattr(wu.FileWrapper, 'close')
    bound = fw.close == cs.close
    ret1 = fw.close()
    ret2 = fw.close()
    ro = type('ReadOnly', (), {'read': lambda self, n: b''})()
    fw_ro = wu.FileWrapper(ro)
    default_bw = wu.FileWrapper(io.BytesIO(b'x'))
    return (not hc_class and hasattr(fw, 'close') and bound
            and ret1 is None and ret2 is None and cs.close_count == 2
            and not hasattr(fw_ro, 'close') and default_bw.blksize == 8192)

def check_fw_no_with_and_try_finally():
    s1 = io.BytesIO(b'abcdef')
    with_err = False
    try:
        with wu.FileWrapper(s1, blksize=2) as f:
            list(f)
    except Exception as e:
        with_err = type(e).__name__ == 'TypeError' and str(e) == "'FileWrapper' object does not support the context manager protocol"
    fw = wu.FileWrapper(s1, blksize=4)
    try:
        chunks = list(fw)
        closed_before_manual = s1.closed
    finally:
        fw.close()
    return (with_err and not hasattr(wu.FileWrapper, '__enter__') and not hasattr(wu.FileWrapper, '__exit__')
            and chunks == [b'abcd', b'ef'] and closed_before_manual is False and s1.closed is True)

CHECKS = [
    ('signatures_match', check_signatures),
    ('base_uri_split_matches', check_base_uri_split),
    ('http_host_override_omits_port', check_http_host_override),
    ('default_port_omission_rules', check_default_ports),
    ('empty_or_missing_query_no_mark', check_query_rules),
    ('pep3333_latin1_path_utf8_quote', check_pep3333_latin1_path),
    ('mount_and_safe_chars_rules', check_mount_and_safe_chars),
    ('filewrapper_chunks_and_iteration', check_fw_chunks),
    ('filewrapper_close_binding_rules', check_fw_close_binding),
    ('filewrapper_no_with_try_finally', check_fw_no_with_and_try_finally),
]

results = [(name, guard(fn)) for name, fn in CHECKS]
failed = [name for name, ok in results if not ok]
if failed:
    raise SystemExit('FAILED: ' + ','.join(failed))
assert len(results) == 10 and len({k for k, _ in results}) == 10
sys.stdout.write(''.join(f'{name}=true\n' for name, _ in results))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signatures_match=true
base_uri_split_matches=true
http_host_override_omits_port=true
default_port_omission_rules=true
empty_or_missing_query_no_mark=true
pep3333_latin1_path_utf8_quote=true
mount_and_safe_chars_rules=true
filewrapper_chunks_and_iteration=true
filewrapper_close_binding_rules=true
filewrapper_no_with_try_finally=true
```

![wsgiref.util 拼 URI 与 FileWrapper 边界实测 终端实测输出截图](/images/python-wsgiref-util-request-uri-application-uri-filewrapper-output.png)

basic 脚本先用三条断言确立 URI 主干规则。`signatures_match=true` 核对签名：request_uri 是 environ 加 include_query=True，application_uri 只收 environ，FileWrapper 初始化第三个参数 blksize 默认整数 8192。`base_uri_split_matches=true` 在协议 http、服务名 example.test、端口 8080、挂载路径 app、剩余路径 items/42、两键查询串的基准字典上实测：request_uri 得到 http://example.test:8080/app/items/42?a=1&b=2，关掉 include_query 后去掉问号与查询串，application_uri 只返回 http://example.test:8080/app。这说清了 application_uri 是应用入口地址而非当前资源地址，且调用前后 environ 未被修改。第三条 `http_host_override_omits_port=true` 展示 authority 优先级：HTTP_HOST 设为 api.example.test 时即使 SERVER_PORT 仍是 8080，结果也是 http://api.example.test/app/items/42?a=1&b=2，端口被整个略去；HTTP_HOST 写成带 9000 端口则保留 9000；https 下给 HTTP_HOST 显式写 443 同样保留冒号 443，不被默认端口规则剥掉。源码里只要 environ.get(HTTP_HOST) 为真值就直接拼接该字符串，不再进入读取 SERVER_NAME 与 SERVER_PORT 的分支；HTTP_HOST 为空字符串则判断为假并回退到服务名端口分支。

端口与查询串两组边界由 `default_port_omission_rules=true` 和 `empty_or_missing_query_no_mark=true` 覆盖。默认端口测试确认：没有 HTTP_HOST 时，http 协议配 80 端口省略冒号端口得到 http://example.test/app/items/42?a=1&b=2，https 配 443 同样省略，而 https 配 8443、http 配 443、https 配 80 都会保留端口。值得注意的是源码把非 https 协议统一放进 else 分支去比较字符串 80，所以进阶脚本里 ftp 配 80 也会省掉 80，说明这里的省略规则并不是按 RFC 各协议注册表查出来的，而是写死的一个条件分支。查询串一侧，源码判断条件是 include_query 与 environ.get(QUERY_STRING) 同时成立才执行 url 加问号加原串：当 QUERY_STRING 是空字符串或者整个键从字典里拿掉时，即使 include_query 传 True 也不会拼出空问号，输出与 include_query=False 完全相同。反过来说，只要字符串非空就会照拼，例如 QUERY_STRING 为 a= 时末尾带问号与 a=，为单独的字母 a 时带问号和 a，甚至含有已经百分号编码的中文参数与加号时也原封不动保留，request_uri 不会对 QUERY_STRING 再做一次 quote。

路径转义与拼接是 PEP 3333 最容易出乱码的地方，对应 `pep3333_latin1_path_utf8_quote=true` 与 `mount_and_safe_chars_rules=true`。测试把字节串 b 加斜杠、/caf、/e4、b8、ad 这组 UTF-8 字节用 latin-1 解码成 str 放进根挂载的 PATH_INFO，request_uri 返回的正是 http://example.test:8080/caf%C3%A9/%E4%B8%AD?a=1&b=2，十六进制字母全部大写，而在 SCRIPT_NAME 为 app 时前缀则正确拼成 app 下同样的百分号路径。同时 application_uri 对 SCRIPT_NAME 调用的是默认 safe 仅为斜杠的 quote，所以 SCRIPT_NAME 里的空格变成 %20，原本就有的百分号序列变成 %25 开头。`mount_and_safe_chars_rules` 进一步验证了源码里那句容易被忽视的分支：对 PATH_INFO 调 quote 时 safe 参数写死为斜杠、分号、等号、逗号四个字符，因此路径里的等号、逗号、分号不转义，冒号、加号、问号、井号、百分号分别变成对应的十六进制转义。更关键的是当 SCRIPT_NAME 为假值时，代码把 path_info 切片成从索引 1 开始的子串再拼到已经以斜杠结尾的 url 后面：符合规范的 PATH_INFO 以斜杠开头时这正好去掉重复斜杠，但若不规范地传入首字母是字母的路径，首字符会被切掉；若 SCRIPT_NAME 为 app 加尾斜杠且 PATH_INFO 以斜杠开头，输出里就会保留两个连续斜杠。由此可以理解为什么代理层与应用层都必须严格保证 SCRIPT_NAME 与 PATH_INFO 的斜杠形态符合 PEP 3333。

FileWrapper 的三条断言 `filewrapper_chunks_and_iteration=true`、`filewrapper_close_binding_rules=true`、`filewrapper_no_with_try_finally=true` 刻画了它的完整生命周期。用长度 10 字节的 io.BytesIO 配 blksize 为 4 构造包装器，list 消费得到的是三个 bytes 块 abcd、efgh、ij，所有元素类型都是 bytes；包装器满足 iter(fw) 就是自身，带有 __next__ 方法，实例 blksize 属性为 4，filelike 属性指向原流对象；迭代耗尽后再调 next 仍然抛 StopIteration，而此刻底层 BytesIO 的 closed 标志依然是 False，证明迭代耗尽不会自动触发关闭。关闭相关的断言揭示了实现上的一个反直觉点：FileWrapper 类对象本身没有 close 属性，实例上的 close 是在构造时检测到 filelike 有 close 后执行 self.close 等于 filelike.close 得到的绑定方法，所以 fw.close 与底层流的 close 相等，调用返回 None 并原样转调底层 close，连续调用两次底层计数会累加两次而不是被包装器拦截。若底层对象只提供 read 而没有 close，包装出来的对象同样没有 close 属性。最后一条断言验证 with 语句确实抛出 TypeError，类型名精确为 TypeError，且类上不存在 __enter__ 与 __exit__；改用先取出 FileWrapper、在 try 中迭代、finally 中调用 close 的写法后，所有字节块完整读出且底层流在 finally 结束后确实处于关闭状态，这也是手动消费场景下最稳妥的模板。

## 常见报错与排查对照

实际把 wsgiref.util 接进测试桩、反向代理适配层或文件下载响应时，报错与偏差大多集中在编码约定、environ 必填键和流关闭三件事上，下面按现象、原因与处理办法对照列出排查路径。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| PATH_INFO 含中文时抛 UnicodeEncodeError | 把真实 Unicode 中文直接放进 PATH_INFO，超出了 latin-1 可编码的 255 上限 | 先取原始 UTF-8 字节再按 latin-1 解码成 str 存入 PATH_INFO，勿存原生 Unicode |
| 中文路径被编成二次乱码或双重转义 | 对已经含百分号的 PATH_INFO 再手动 quote，或把 UTF-8 百分号文本先 unquote 再传 | 直接保留 PEP 3333 原始字节 latin-1 解码结果，交给 request_uri 一次完成转义 |
| HTTP_HOST 存在时端口与预期不符 | HTTP_HOST 非空时源码完全忽略 SERVER_PORT，端口只能由 HTTP_HOST 自带 | 需要非默认端口就把端口写进 HTTP_HOST，或置空 HTTP_HOST 让服务名端口生效 |
| 挂载点拼接后少首字母或出双斜杠 | 根挂载下 PATH_INFO 不以斜杠开头会被切首字符，尾斜杠叠加不会被归一化 | 确保 SCRIPT_NAME 不以尾斜杠收尾且非空时 PATH_INFO 以斜杠开头 |
| KeyError 提示缺少服务名或端口键 | environ 缺少 wsgi.url_scheme、SERVER_NAME 或 SERVER_PORT 且未设 HTTP_HOST | 手工补全协议、服务名和端口字符串，仅在显式配置 HTTP_HOST 时可省后两者 |
| TypeError 提示不支持上下文管理器 | 对 FileWrapper 使用 with 语句，类上没有实现 __enter__ 与 __exit__ | 改为 fw 等于 FileWrapper 后配合 try 与 finally 显式调用 close |
| 下载结束后文件句柄或内存流未关闭 | 误以为 for 循环迭代完 FileWrapper 会自动关闭底层流，实际只触发迭代结束 | 由 WSGI 服务器按规范关闭响应可迭代对象，手动消费则在 finally 中 close |

## 矩阵化覆盖协议端口、路径转义与流边界行为

进阶脚本把基础篇的结论扩展成可核对的组合矩阵：横向铺开协议、端口与 HTTP_HOST 的组合，纵向遍历根挂载、斜杠挂载与尾斜杠挂载和空 PATH_INFO 的拼接结果。

同时用带读取次数与关闭计数器的自定义流追踪 FileWrapper 每一次 read 与 close 的真实调用序列，确认常规文档很少写明的边界条件。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import io
import wsgiref.util as wu

BASE = {
    'wsgi.version': (1, 0), 'wsgi.url_scheme': 'http', 'REQUEST_METHOD': 'GET',
    'SERVER_NAME': 'example.test', 'SERVER_PORT': '8080',
    'SCRIPT_NAME': '/app', 'PATH_INFO': '/items/42', 'QUERY_STRING': 'a=1&b=2',
}

class TrackStream:
    def __init__(self, data):
        self.data = data
        self.pos = 0
        self.close_count = 0
        self.read_sizes = []
    def read(self, n):
        self.read_sizes.append(n)
        out = self.data[self.pos:self.pos + n]
        self.pos += len(out)
        return out
    def close(self):
        self.close_count += 1

def guard(fn):
    try:
        return fn() is True
    except Exception:
        return False

def check_host_port_scheme_matrix():
    rows = [
        ('http', '80', None, 'http://example.test'),
        ('http', '8080', None, 'http://example.test:8080'),
        ('https', '443', None, 'https://example.test'),
        ('https', '8443', None, 'https://example.test:8443'),
        ('http', '443', None, 'http://example.test:443'),
        ('https', '80', None, 'https://example.test:80'),
        ('http', '8080', 'api.test', 'http://api.test'),
        ('https', '8443', 'sec.test', 'https://sec.test'),
        ('https', '8443', 'sec.test:443', 'https://sec.test:443'),
        ('http', '80', 'api.test:8080', 'http://api.test:8080'),
        ('http', '8080', '', 'http://example.test:8080'),
    ]
    for scheme, port, host, auth in rows:
        env = dict(BASE, **{'wsgi.url_scheme': scheme, 'SERVER_PORT': port, 'SCRIPT_NAME': '/m'})
        if host is not None:
            env['HTTP_HOST'] = host
        if wu.application_uri(env) != auth + '/m':
            return False
        if wu.request_uri(env, include_query=False) != auth + '/m/items/42':
            return False
    return True

def check_mount_join_edge_matrix():
    cases = [
        ('', '', 'http://example.test:8080/', 'http://example.test:8080/'),
        ('', '/', 'http://example.test:8080/', 'http://example.test:8080/'),
        ('', '/x', 'http://example.test:8080/x', 'http://example.test:8080/'),
        ('/', '/x', 'http://example.test:8080//x', 'http://example.test:8080/'),
        ('/app/', '/x', 'http://example.test:8080/app//x', 'http://example.test:8080/app/'),
        ('/app/', '', 'http://example.test:8080/app/', 'http://example.test:8080/app/'),
        ('/app', '', 'http://example.test:8080/app', 'http://example.test:8080/app'),
    ]
    for sn, pi, exp_r, exp_a in cases:
        env = dict(BASE, SCRIPT_NAME=sn, PATH_INFO=pi, QUERY_STRING='')
        if wu.request_uri(env) != exp_r or wu.application_uri(env) != exp_a:
            return False
    e_no_sn = {k: v for k, v in dict(BASE, QUERY_STRING='', PATH_INFO='/x').items() if k != 'SCRIPT_NAME'}
    e_no_pi = {k: v for k, v in dict(BASE, QUERY_STRING='', SCRIPT_NAME='/app').items() if k != 'PATH_INFO'}
    return (wu.request_uri(e_no_sn) == 'http://example.test:8080/x'
            and wu.request_uri(e_no_pi) == 'http://example.test:8080/app')

def check_required_keyerrors_and_host_shortcut():
    for key in ('SERVER_NAME', 'SERVER_PORT', 'wsgi.url_scheme'):
        env = {k: v for k, v in BASE.items() if k != key}
        for fn in (wu.request_uri, wu.application_uri):
            caught = False
            try:
                fn(env)
            except Exception as e:
                caught = type(e).__name__ == 'KeyError' and len(e.args) == 1 and e.args[0] == key
            if not caught:
                return False
    shortcut = {k: v for k, v in BASE.items() if k not in ('SERVER_NAME', 'SERVER_PORT')}
    shortcut['HTTP_HOST'] = 'h.test'
    return wu.request_uri(shortcut) == 'http://h.test/app/items/42?a=1&b=2' and wu.application_uri(shortcut) == 'http://h.test/app'

def check_reserved_and_percent_escaping():
    pi = '/a%20b?x#y\\z+c=d,e;f'
    u = wu.request_uri(dict(BASE, PATH_INFO=pi, QUERY_STRING='q=%E4%B8%AD&r=a+b'))
    zh_l1 = '\u4e2d\u6587'.encode('utf-8').decode('latin-1')
    u2 = wu.request_uri(dict(BASE, SCRIPT_NAME='', PATH_INFO='/' + zh_l1, QUERY_STRING=''))
    return (u == 'http://example.test:8080/app/a%2520b%3Fx%23y%5Cz%2Bc=d,e;f?q=%E4%B8%AD&r=a+b'
            and u2 == 'http://example.test:8080/%E4%B8%AD%E6%96%87')

def check_native_unicode_pathinfo_rejected():
    native = '/\u4e2d\u6587'
    for fn in (lambda: wu.request_uri(dict(BASE, PATH_INFO=native)),
               lambda: wu.application_uri(dict(BASE, SCRIPT_NAME=native))):
        ok = False
        try:
            fn()
        except Exception as e:
            ok = type(e).__name__ == 'UnicodeEncodeError'
        if not ok:
            return False
    safe_uni = '/caf\xe9'
    return wu.request_uri(dict(BASE, SCRIPT_NAME='', PATH_INFO=safe_uni, QUERY_STRING='')) == 'http://example.test:8080/caf%E9'

def check_fw_read_call_pattern():
    specs = [
        (0, 4, [], 1),
        (4, 4, [4], 2),
        (8, 4, [4, 4], 3),
        (10, 4, [4, 4, 2], 4),
        (3, 1, [1, 1, 1], 4),
        (9000, 8192, [8192, 808], 3),
    ]
    for size, bs, exp_lens, exp_reads in specs:
        data = bytes((i % 97) + 1 for i in range(size))
        ts = TrackStream(data)
        fw = wu.FileWrapper(ts, blksize=bs)
        chunks = list(fw)
        if ([len(c) for c in chunks] != exp_lens
                or b''.join(chunks) != data
                or ts.read_sizes != [bs] * exp_reads
                or ts.close_count != 0):
            return False
    return True

def check_fw_default_block_and_small_blksize():
    ts = TrackStream(b'x' * 9000)
    fw = wu.FileWrapper(ts)
    ch = list(fw)
    s1 = io.BytesIO(b'abc')
    c1 = list(wu.FileWrapper(s1, blksize=1))
    c2 = list(wu.FileWrapper(io.BytesIO(b'abc'), blksize=100))
    return ([len(c) for c in ch] == [8192, 808]
            and ts.read_sizes == [8192, 8192, 8192]
            and fw.blksize == 8192
            and c1 == [b'a', b'b', b'c']
            and c2 == [b'abc'])

def check_fw_partial_consume_and_close_then_read():
    buf = io.BytesIO(b'0123456789')
    fw = wu.FileWrapper(buf, blksize=3)
    a = next(fw)
    b = next(fw)
    ret_c = fw.close()
    is_closed = buf.closed
    val_err = False
    try:
        next(fw)
    except Exception as e:
        val_err = type(e).__name__ == 'ValueError'
    buf2 = io.BytesIO(b'abcdefgh')
    fw2 = wu.FileWrapper(buf2, blksize=2)
    seen = []
    try:
        for part in fw2:
            seen.append(part)
            break
    finally:
        fw2.close()
    return a == b'012' and b == b'345' and ret_c is None and is_closed and val_err and seen == [b'ab'] and buf2.closed

def check_fw_double_close_and_underlying_identity():
    cs = TrackStream(b'abcdefgh')
    fw = wu.FileWrapper(cs, blksize=4)
    before_close_attr = 'close' in fw.__dict__
    list(fw)
    extra_stops = 0
    for _ in range(3):
        try:
            next(fw)
        except StopIteration:
            extra_stops += 1
    after_iter_closes = cs.close_count
    fw.close()
    fw.close()
    buf = io.BytesIO(b'zz')
    fwb = wu.FileWrapper(buf)
    fwb.close()
    fwb.close()
    return (before_close_attr and fw.filelike is cs and fw.close == cs.close
            and after_iter_closes == 0 and extra_stops == 3
            and cs.close_count == 2 and buf.closed)

def check_app_uri_independence_and_non_mutation():
    e1 = dict(BASE, SCRIPT_NAME='/app', PATH_INFO='/p1', QUERY_STRING='x=1')
    e2 = dict(BASE, SCRIPT_NAME='/app', PATH_INFO='/p2/long', QUERY_STRING='other=2')
    snap = dict(e1)
    a1 = wu.application_uri(e1)
    a2 = wu.application_uri(e2)
    r_no_q = wu.request_uri(e1, include_query=False)
    r_yes_q = wu.request_uri(e1, include_query=True)
    return (a1 == a2 == 'http://example.test:8080/app'
            and r_no_q == a1 + '/p1'
            and r_yes_q == a1 + '/p1?x=1'
            and e1 == snap)

CHECKS = [
    ('host_port_scheme_matrix', check_host_port_scheme_matrix),
    ('mount_join_edge_matrix', check_mount_join_edge_matrix),
    ('required_keyerrors_and_host_shortcut', check_required_keyerrors_and_host_shortcut),
    ('reserved_and_percent_escaping', check_reserved_and_percent_escaping),
    ('native_unicode_pathinfo_rejected', check_native_unicode_pathinfo_rejected),
    ('fw_read_call_pattern', check_fw_read_call_pattern),
    ('fw_default_block_and_small_blksize', check_fw_default_block_and_small_blksize),
    ('fw_partial_consume_and_close_then_read', check_fw_partial_consume_and_close_then_read),
    ('fw_double_close_and_underlying_identity', check_fw_double_close_and_underlying_identity),
    ('app_uri_independence_and_non_mutation', check_app_uri_independence_and_non_mutation),
]

results = [(name, guard(fn)) for name, fn in CHECKS]
failed = [name for name, ok in results if not ok]
if failed:
    raise SystemExit('FAILED: ' + ','.join(failed))
assert len(results) == 10 and len({k for k, _ in results}) == 10
sys.stdout.write(''.join(f'{name}=true\n' for name, _ in results))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
host_port_scheme_matrix=true
mount_join_edge_matrix=true
required_keyerrors_and_host_shortcut=true
reserved_and_percent_escaping=true
native_unicode_pathinfo_rejected=true
fw_read_call_pattern=true
fw_default_block_and_small_blksize=true
fw_partial_consume_and_close_then_read=true
fw_double_close_and_underlying_identity=true
app_uri_independence_and_non_mutation=true
```

进阶前两组矩阵 `host_port_scheme_matrix=true` 与 `mount_join_edge_matrix=true` 把前面分散的规律压成了确定表。在 authority 矩阵里我们逐一比较 application_uri 与 request_uri 去掉查询串后的结果，http 80、https 443 都收敛到不带端口的主机名，http 443、https 80、https 8443 保留各自端口，而只要 HTTP_HOST 非空，不管 SERVER_PORT 原本是 8080 还是 8443 都不再生效：例如 https 配 8443 同时给 sec.test 时输出 authority 是 https://sec.test，给 sec.test:443 时则保留 https://sec.test:443，给 HTTP_HOST 为空串时又回到 http://example.test:8080。挂载矩阵验证了 application_uri 与 request_uri 在空值上的精确分工：SCRIPT_NAME 与 PATH_INFO 都为空串时两者都得到带尾斜杠的根地址 http://example.test:8080/；PATH_INFO 为单斜杠时结果一样；SCRIPT_NAME 为根斜杠且 PATH_INFO 为 /x 时 request_uri 出现双斜杠 //x；SCRIPT_NAME 为 /app/ 且 PATH_INFO 为 /x 时 request_uri 是 /app//x 而 application_uri 停在 /app/；SCRIPT_NAME 为 /app 而 PATH_INFO 为空串时两者都恰好是 /app 无尾斜杠。如果把 SCRIPT_NAME 键整个删掉，PATH_INFO 为 /x 时同样得到根下的 /x，把 PATH_INFO 删掉而保留 /app 时则停在 /app，说明源码对这两个可选路径键统一使用 environ.get 默认值空串处理。

键缺失、保留字符与编码拒绝三组检查 `required_keyerrors_and_host_shortcut=true`、`reserved_and_percent_escaping=true` 和 `native_unicode_pathinfo_rejected=true` 给出了清晰的边界契约。依次从基准 environ 中删除 SERVER_NAME、SERVER_PORT、wsgi.url_scheme，对 request_uri 和 application_uri 分别调用共六次，每次都抛出 KeyError，异常 args 恰好只有一个元素且就是缺失的那个键名字符串，证明这三个键在没有替代值时属于硬依赖；但只要 HTTP_HOST 非空，把 SERVER_NAME 与 SERVER_PORT 都删掉也能正常返回 http://h.test/app/items/42?a=1&b=2，因为源码在 host 分支里根本不会触碰这两个键。保留字符测试把包含百分号 20 序列、问号、井号、反斜杠、加号以及安全字符混合的 PATH_INFO 交给 request_uri，百分号全部变成 %25，问号和井号变成 %3F 与 %23 而不再能截断路径或注入片段，反斜杠变成 %5C，加号变成 %2B，等号逗号分号保留原样，而 QUERY_STRING 里的中文百分号序列和加号仍然原样不动。native_unicode_pathinfo_rejected 对比了两类非 ASCII 输入：直接放入真实 Unicode 中文路径会让 request_uri 和 application_uri 双双抛 UnicodeEncodeError，因为编码参数是 latin-1 无法容纳汉字码点；而放一个 latin-1 范围内的单字符 U+00E9 时能成功编码成单字节百分号 %E9，再次说明 PATH_INFO 期待的是原始字节的 latin-1 视图，不能拿它当普通 Unicode 字符串容器。

读取模式两条断言 `fw_read_call_pattern=true` 与 `fw_default_block_and_small_blksize=true` 用 TrackStream 记录的 read 尺寸序列揭示了 FileWrapper 停止迭代的精确时机。空流配 blksize 为 4 时块列表为空，但 read 仍被调用过一次，记录到的尺寸列表就是长度为 1 的全 4 列表；恰好 4 字节时块长度列表是单个 4，read 被调用 2 次；8 字节块列表是 4、4，read 调用 3 次；10 字节块长度列表是 4、4、2，read 调用 4 次；3 字节配 blksize 为 1 得到三个单字节块且 read 4 次；9000 字节配 blksize 为 8192 得到长度 8192 与 808 两块且 read 3 次。所有场景里每次传给 read 的参数都精确等于 blksize，最后一次 read 返回空字节串才触发 StopIteration，且整个迭代过程 close_count 始终为 0，拼接全部块后与原数据逐字节相等。默认块大小测试不传 blksize 处理同样的 9000 字节流，实例 blksize 为 8192，切出两块长度 8192 与 808，三次 read 参数都是 8192；blksize 取 1 时三字节流被拆成三个独立 bytes 块，blksize 取 100 大于数据总长时一次就把全部内容读出为单块。这里没有任何隐藏的内部缓冲或预读逻辑，包装器只是忠实地把 blksize 透传给底层 read。

最后三条进阶断言 `fw_partial_consume_and_close_then_read=true`、`fw_double_close_and_underlying_identity=true` 与 `app_uri_independence_and_non_mutation=true` 把部分消费、重复关闭与纯函数性质补齐。部分消费测试中先连续 next 两次分别拿到 b 引号 012 和 345 两块，调用 close 返回 None 且底层 BytesIO 关闭，随后再 next 时底层 read 抛出 ValueError 异常类型名；另一个循环里 for 迭代刚拿到第一块 ab 就 break，靠 finally 中的 close 依然让底层流 closed 变为 True。这提醒我们包装器自身并不维护一个独立的已关闭状态，close 后直接对包装器继续迭代会发生什么，完全取决于底层流的 read 在被关闭后是抛错还是仍能读。重复关闭测试先确认实例字典里确实存在 close 键、filelike 指向原流、fw.close 与 cs.close 相等，完整迭代后再额外调三次 next 都稳定抛 StopIteration 而底层关闭计数仍是 0，随后连续两次调用 fw.close 会让自定义计数流 close_count 变成 2，说明包装器层没有防重入保护，不过真实的 io.BytesIO 连续 close 两次也能安全忍受不抛异常。最后一条断言再次确认 application_uri 完全不受 PATH_INFO 和 QUERY_STRING 变化影响：同样 SCRIPT_NAME 下换路径、换查询串两个 application_uri 完全相等且都是挂载根地址，request_uri 关闭查询开关时恰等于挂载地址拼接 PATH_INFO，开启时再多出原样查询串，且调用前后 environ 快照完全相等，可在多线程共享配置模板时放心传入只读字典副本。

## 注意事项与适用边界

- 手工构造 environ 时 wsgi.url_scheme、SERVER_NAME、SERVER_PORT 三个键要有对应值，缺键直接抛 KeyError，而 SCRIPT_NAME 与 PATH_INFO 允许缺省为空。
- 不要把已经包含百分号编码的路径先 unquote 成原生中文再交给 request_uri，非 latin-1 码点会触发 UnicodeEncodeError，正确做法是保留原始字节 latin-1 解码形态。
- FileWrapper 只在底层流有 close 时才暴露 close 属性，手动关闭前先确认属性存在；自定义计数型流上重复 close 会重复调用底层 close，不是幂等接口。
- 本机验证版本为 Windows 上的 Python 3.13.10，wsgiref.util 属于标准库纯 Python 实现，行为不依赖网络与区域设置，但仍应避免依赖未文档化的私有辅助函数。

