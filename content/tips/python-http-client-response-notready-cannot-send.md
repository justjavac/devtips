---
title: http.client 状态机异常与 IncompleteRead 实测
slug: python-http-client-response-notready-cannot-send
summary: 分清 http.client 两类状态异常，掌握 IncompleteRead 与断连恢复规则
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-11'
publishedAt: '2026-09-11'
tags:
- python
- http-client
- http
- socket
- stdlib
---

http.client 的低层状态机把请求发送与响应读取严格串行化，很多调用方却把「未发请求先取响应」「未读响应再发新请求」「响应字节数不够」混成同一种网络故障处理；本文用只绑定回环地址的假 TCP 服务端逐条实测 Python 3.13 的异常类型、消息文本与连接残留状态，帮你写出能安全重试且不误判的捕获逻辑。

http.client 的连接对象在构造时完全不碰网络：只记录主机、端口与超时，sock 属性保持 None，内部状态处于 Idle，TCP 连接延迟到第一次 request 发送数据时才建立。因此在 request 之前直接调用 getresponse，抛出的是本地状态检查拦截的 ResponseNotReady，消息文本就是状态名 Idle，且抛异常后 sock 仍为 None，说明根本没发起网络连接，应按本地调用顺序错误处理而不是重试。

最易混淆的是 CannotSendRequest 与 ResponseNotReady 这对兄弟异常：二者都继承 ImproperConnectionState，互不继承。request 后未 getresponse 就再发 request，抛前者；非 Request-sent 状态或前序响应未关就再调 getresponse，才抛后者。两者构造参数都是内部状态字符串，str(e) 是 Idle 或 Request-sent 而非英文解释，不能按消息文本分类。

读响应也有反直觉点：只有无参 read() 在长度不足时走 _safe_read 抛 IncompleteRead 并保留 partial 与 expected，带参数的 read(amt) 遇提前 EOF 只返回短字节。另外，RemoteDisconnected 同时继承 ConnectionResetError 与 BadStatusLine；普通 BadStatusLine 则不是 ConnectionError，捕获后内部状态会卡在 Request-sent 不自动复位。

## 操作与核心参数

下面这段代码内嵌一个只绑定回环地址、临时端口号为 0 的一次性 TCP 假服务端，不依赖任何外部网站。它依次演示构造函数懒连接、未发请求先取响应、未读响应再发第二个请求，以及 Content-Length 不足时的 IncompleteRead，运行后只输出固定布尔与字节结果，可直接复制执行。

```python
import http.client
import socket
import threading
import time

def serve(raw):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(('127.0.0.1', 0)); srv.listen(4); srv.settimeout(4)
    port = srv.getsockname()[1]
    def worker():
        try:
            conn, _ = srv.accept(); conn.settimeout(4)
            try:
                data = b''
                while b'\r\n\r\n' not in data:
                    data += conn.recv(4096)
                conn.sendall(raw)
            finally:
                conn.shutdown(socket.SHUT_WR); time.sleep(0.05); conn.close()
        finally:
            srv.close()
    t = threading.Thread(target=worker, daemon=True); t.start()
    return port, t

c = http.client.HTTPConnection('127.0.0.1', 9, timeout=4)
print('ctor sock None:', c.sock is None)
try:
    c.getresponse()
except http.client.ResponseNotReady as e:
    print('early getresponse:', type(e).__name__, 'sock None:', c.sock is None)
c.close()

port, t = serve(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
c = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
c.request('GET', '/1')
try:
    c.request('GET', '/2')
except http.client.CannotSendRequest as e:
    print('2nd request:', type(e).__name__, 'is ResponseNotReady:', isinstance(e, http.client.ResponseNotReady))
print('1st body:', c.getresponse().read())
c.close(); t.join(5)

port, t = serve(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nshort')
c = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
c.request('GET', '/')
try:
    c.getresponse().read()
except http.client.IncompleteRead as e:
    print('partial:', e.partial, 'expected:', e.expected)
c.close(); t.join(5)
```

| 实测行为与状态影响 | 触发条件与默认值 | 实测行为与状态影响 |
|---|---|---|
| `HTTPConnection(host, port)` | 构造连接对象，port 默认取 HTTP_PORT 80，不会立即连接 | 构造后 `sock` 为 None，内部状态为 Idle，TCP 连接延迟到发送时建立 |
| `request(method, url)` | 在 Idle 状态发起完整请求并把状态推进到 Request-sent | 未读响应再发请求抛 `CannotSendRequest`；响应标记 will_close 时先释放旧连接 |
| `getresponse()` 获取响应方法 | 要求内部状态为 Request-sent 且没有未关闭的前序响应对象 | 未发请求或前序响应未关抛 `ResponseNotReady`，报错文本就是当前状态字符串 |
| `resp.read()` 与 `read(amt)` | 不传 amt 读满 Content-Length 或到 EOF；传 amt 最多读指定字节 | 只有 `read()` 走 `_safe_read` 抛 `IncompleteRead`；`read(amt)` 短读直接返回已有字节 |
| `IncompleteRead` 异常属性说明 | 固定长度读取提前结束时抛出，构造器签名为 partial 与可选 expected | `partial` 存已读字节，`expected` 存差额字节数，而 `args` 里只包含 partial 一项 |
| `will_close` 与 `isclosed()` | will_close 由协议版本、Connection 头与长度信息计算；isclosed 检查 fp | HTTP/1.1 带 close 或 HTTP/1.0 默认 will_close 为真，且 getresponse 返回前连接 socket 已移交 |
| `getheader` 与 `getheaders()` | 按键名大小写不敏感读取单个响应头或全部响应头 | 缺失键无默认值返回 None、有默认值返回默认值；getheaders 返回二元组列表 |
| `version` 与 `chunked` | 状态行协议版本整数编码与是否按分块编码传输 | HTTP/1.1 的 version 是整数 11，HTTP/1.0 是整数 10；chunked 响应自动去除帧头与尾帧 |

## 回环假服务端下的 HTTP 客户端回归测试

想象你在维护一个内网网关的轻量 HTTP 客户端封装：上层调用方要求接口要么返回完整响应体，要么抛出可分类的异常；绝对不允许把半截响应当成成功返回，也不能在收到畸形状态行后把内部状态卡在半关闭状态，导致后续所有请求都误报 CannotSendRequest。为了在没有外网、没有真实后端服务的情况下把异常矩阵测全，最稳妥的办法是自己写一次性假 TCP 服务端：用 socket 绑定 127.0.0.1 和端口 0，由操作系统分配临时端口，把监听套接字句柄留在主线程，后台 daemon 线程负责 accept 并写预置的原始响应字节。客户端全部使用 GET 请求且不携带请求体，这样服务端只要循环 recv 直到看见 \r\n\r\n 头部结束标记，就能把客户端发来的全部字节读完，不会因为接收缓冲区残留未读请求字节而在 close 时触发 Windows TCP RST（WinError 10054）。

具体到每个测试场景，建议坚持一条连接只对应一个独立服务端实例，或者明确指定服务端 accept 的连接数，并在每个套接字上调用 settimeout(4)。服务端写完响应后，先调用 shutdown(socket.SHUT_WR) 发送半关闭 FIN 标志，再短暂 sleep 0.05 秒给客户端留出读取时间，最后 close 并 join 服务端线程。这样做的好处是响应里的 Content-Length、Transfer-Encoding、Connection 头完全由你掌控：你可以精确构造 5 字节正文配 100 字节 Content-Length 的截断响应，也可以先写 HTTP/1.1 100 Continue 再写 HTTP/1.1 201 Created 验证 1xx 临时响应自动跳过，还可以在读完请求头后一个字节都不发直接关闭，稳定复现 RemoteDisconnected。

写重试逻辑时，本文实测结论能直接帮你画出一张准确的状态恢复表。对于本地状态误用（CannotSendRequest、ResponseNotReady、CannotSendHeader），连接本身和已发出的请求都没有损坏，纠正调用顺序后继续用原响应对象读取即可。对于 RemoteDisconnected，由于它属于 ConnectionError，getresponse 内部已经替你执行了 self.close()，状态自动回到 Idle、sock 变为 None，下一次 request 会自动重新发起 TCP 连接。但对于 BadStatusLine（非 RemoteDisconnected 的畸形状态行），getresponse 不会调用连接的 close，内部状态仍是 Request-sent、sock 也不为空，你必须在 except 分支里显式调用 conn.close() 再重试，否则下一次 request 会立刻再次失败。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import http.client
import socket
import threading
import time


def read_head(conn):
    buf = b''
    while b'\r\n\r\n' not in buf:
        chunk = conn.recv(4096)
        if not chunk:
            break
        buf += chunk
    return buf


def start_server(handler, nconn=1):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(('127.0.0.1', 0))
    srv.listen(8)
    srv.settimeout(4)
    port = srv.getsockname()[1]
    errs = []

    def worker():
        try:
            for i in range(nconn):
                conn, _ = srv.accept()
                conn.settimeout(4)
                try:
                    handler(conn, i)
                finally:
                    try:
                        conn.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    time.sleep(0.05)
                    try:
                        conn.close()
                    except OSError:
                        pass
        except Exception as exc:
            errs.append(type(exc).__name__)
        finally:
            try:
                srv.close()
            except OSError:
                pass

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    return port, t, errs


def static_handler(raw):
    def handler(conn, idx):
        read_head(conn)
        conn.sendall(raw)
    return handler


def make_conn(port):
    return http.client.HTTPConnection('127.0.0.1', port, timeout=4)


results = []


def check(name, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


def c1():
    c = http.client.HTTPConnection('127.0.0.1', 9, timeout=4)
    ok = c.sock is None and c._HTTPConnection__state == 'Idle'
    c.close()
    return ok


def c2():
    c = http.client.HTTPConnection('127.0.0.1', 9, timeout=4)
    err = None
    try:
        c.getresponse()
    except Exception as exc:
        err = exc
    ok = isinstance(err, http.client.ResponseNotReady) and str(err) == 'Idle' and c.sock is None and c._HTTPConnection__state == 'Idle'
    c.close()
    return ok


def c3():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'))
    c = make_conn(port)
    c.request('GET', '/1')
    err = None
    try:
        c.request('GET', '/2')
    except Exception as exc:
        err = exc
    ok1 = isinstance(err, http.client.CannotSendRequest) and not isinstance(err, http.client.ResponseNotReady) and str(err) == 'Request-sent'
    r = c.getresponse()
    ok2 = r.status == 200 and r.read() == b'ok'
    c.close()
    t.join(5)
    return ok1 and ok2 and errs == []


def c4():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'))
    c = make_conn(port)
    c.request('GET', '/1')
    r = c.getresponse()
    err = None
    try:
        c.getresponse()
    except Exception as exc:
        err = exc
    ok1 = isinstance(err, http.client.ResponseNotReady) and str(err) == 'Idle'
    body = r.read()
    ok2 = body == b'ok' and r.isclosed() and r.will_close is False
    c.close()
    t.join(5)
    return ok1 and ok2 and errs == []


def c5():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nshort'))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    err = None
    try:
        r.read()
    except Exception as exc:
        err = exc
    ok = isinstance(err, http.client.IncompleteRead) and err.partial == b'short' and err.expected == 95 and err.args == (b'short',)
    ok = ok and repr(err) == 'IncompleteRead(5 bytes read, 95 more expected)' and r.isclosed() and c.sock is None
    c.close()
    t.join(5)
    return ok and errs == []


def c6():
    def h(conn, idx):
        read_head(conn)
    port, t, errs = start_server(h)
    c = make_conn(port)
    c.request('GET', '/')
    err = None
    try:
        c.getresponse()
    except Exception as exc:
        err = exc
    ok = type(err) is http.client.RemoteDisconnected
    ok = ok and isinstance(err, http.client.BadStatusLine) and isinstance(err, ConnectionResetError) and isinstance(err, OSError)
    ok = ok and str(err) == 'Remote end closed connection without response' and c.sock is None and c._HTTPConnection__state == 'Idle'
    c.close()
    t.join(5)
    return ok and errs == []


def c7():
    raw = b'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n'
    port, t, errs = start_server(static_handler(raw))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    body = r.read()
    ok = body == b'hello world' and len(body) == 11 and r.chunked is True and r.will_close is True and r.isclosed()
    c.close()
    t.join(5)
    return ok and errs == []


def c8():
    raw = b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\nX-Mixed-Header: ValA\r\n\r\nhi'
    port, t, errs = start_server(static_handler(raw))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    hdrs = r.getheaders()
    body = r.read()
    ok = r.getheader('x-mixed-header') == 'ValA' and r.getheader('X-MIXED-HEADER') == 'ValA'
    ok = ok and r.getheader('X-Missing', 'FB') == 'FB' and r.getheader('X-Missing') is None
    ok = ok and isinstance(hdrs, list) and all(isinstance(item, tuple) and len(item) == 2 for item in hdrs) and body == b'hi'
    c.close()
    t.join(5)
    return ok and errs == []


def c9():
    raw = b'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndone'
    port, t, errs = start_server(static_handler(raw))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    ok = r.status == 201 and r.version == 11 and type(r.version) is int and r.reason == 'Created' and r.read() == b'done'
    c.close()
    t.join(5)
    return ok and errs == []


def c10():
    raw = b'HTTP/1.0 200 OK\r\nContent-Length: 3\r\n\r\nabc'
    port, t, errs = start_server(static_handler(raw))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    ok = r.version == 10 and type(r.version) is int and r.will_close is True and r.read() == b'abc' and r.isclosed()
    c.close()
    t.join(5)
    return ok and errs == []


check('ctor_lazy_sock_none', c1)
check('early_getresponse_response_not_ready', c2)
check('second_request_cannot_send_request', c3)
check('second_getresponse_response_not_ready', c4)
check('incomplete_read_partial_expected', c5)
check('remote_disconnected_multiple_inheritance', c6)
check('chunked_body_decoded', c7)
check('header_lookup_helpers', c8)
check('interim_100_skipped_version_int', c9)
check('http10_version_10_will_close', c10)

assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctor_lazy_sock_none=true
early_getresponse_response_not_ready=true
second_request_cannot_send_request=true
second_getresponse_response_not_ready=true
incomplete_read_partial_expected=true
remote_disconnected_multiple_inheritance=true
chunked_body_decoded=true
header_lookup_helpers=true
interim_100_skipped_version_int=true
http10_version_10_will_close=true
```

![http.client 状态机异常与 IncompleteRead 实测 终端实测输出截图](/images/python-http-client-response-notready-cannot-send-output.png)

先看前四项输出 `ctor_lazy_sock_none=true`、`early_getresponse_response_not_ready=true`、`second_request_cannot_send_request=true` 与 `second_getresponse_response_not_ready=true`（四项在 runner 输出里均以 true 结尾）。构造 HTTPConnection 后 sock 就是 None，此时直接调 getresponse 会抛出 ResponseNotReady 且 str(e) 恰好等于字符串 Idle，抛完后 sock 仍然是 None，证明异常完全发生在本地状态检查阶段，没有消耗任何网络往返。紧接着用真实回环假服务端测试：第一次 request 把内部状态改成 Request-sent，第二次 request 在 putrequest 入口处检查状态不为 Idle 而抛出 CannotSendRequest，它的 str(e) 是 Request-sent。关键点是这次失败的第二次调用没有破坏第一次请求——脚本随后照常调用 getresponse 拿到了 200 状态码并读出 b'ok'。第四项里服务器回了一个不带 Connection: close 的 HTTP/1.1 响应，will_close 为 False，第一次 getresponse 后连接内部记录 __response 指向该响应对象，第二次 getresponse 因为 __response 非空而抛 ResponseNotReady，其 str(e) 是已经回到 Idle 的内部状态，之后对第一个响应对象调用 read() 依然完整读到 b'ok' 并关闭响应流。

第五、第六项输出 `incomplete_read_partial_expected=true` 与 `remote_disconnected_multiple_inheritance=true` 对应两类网络侧异常。服务端声明 Content-Length 为 100 却只写 5 字节的 short，然后带 Connection: close 正常关闭。客户端无参 read() 内部走 _safe_read(100)，发现实际只拿到 5 字节，抛出 IncompleteRead(partial, expected)，断言确认 partial 恰好是 b'short'、expected 恰好是 95，而异常对象的 args 元组只有 (b'short',) 一项，repr 文本是固定的 IncompleteRead(5 bytes read, 95 more expected)。同时 read() 在 except IncompleteRead 分支里调用了响应的 _close_conn()，因此 r.isclosed() 为真；又因为响应头带 Connection: close 使 will_close 为真，getresponse 返回前已经把底层 socket 移交给响应对象并从连接上摘走，所以 conn.sock 已经是 None。第六项服务端读完 GET 请求头后一个字节不回直接关闭，客户端抛出的类型精确为 RemoteDisconnected，isinstance 检查它同时是 BadStatusLine、ConnectionResetError 与 OSError 的实例，消息固定为 Remote end closed connection without response。也正因为它是 ConnectionError，getresponse 里捕获 ConnectionError 的处理器执行了 self.close()，把连接状态复位为 Idle 并清空 sock。

第七到第十项输出 `chunked_body_decoded=true`、`header_lookup_helpers=true`、`interim_100_skipped_version_int=true`、`http10_version_10_will_close=true` 覆盖了常见的协议解析细节。分块响应里写了 5 字节的 hello 和 6 字节的空格加 world，read() 自动剥掉每段前面的十六进制长度、CRLF 分隔以及最后的 0 长度尾帧，直接返回 11 字节的 b'hello world'，且 r.chunked 与 r.will_close 都为真。响应头查询方面，X-Mixed-Header 的值 ValA 用大写或小写键名去 getheader 都能取到，未存在的头不带默认值时返回 None、传入 FB 默认值时原样返回 FB，getheaders() 则是由长度为 2 的 tuple 组成的 list。100 Continue 场景里服务端先写临时响应再写 201 Created，begin 循环自动跳过 100 状态行与空行，返回的响应 status 是整数 201、reason 是字符串 Created、version 是整数 11（类型精确为 int 而非字符串），正文读出 b'done'。最后一项 HTTP/1.0 200 OK 即使没写 Connection: close，_check_close 也默认 will_close 为 True，version 为整数 10，读完 3 字节 abc 后响应流关闭。

## 常见报错与排查对照

下面这张排查表把低层 http.client 在状态机误用、响应截断、对端提前断开和头格式异常时的典型表现集中列出，方便你在写 except 分支或排查线上偶发报错时按异常类型与属性快速定位。所有条目均来自本机 Python 3.13.10 实测或对应标准库执行路径。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| getresponse 抛 ResponseNotReady | 尚未调用 request，或前序响应未关闭，或状态不在 Request-sent | 先检查调用顺序并读尽并关闭上一个响应体；确认内部状态字符串再决定是否重试 |
| request 抛 CannotSendRequest | 上一次 request 后未调 getresponse，或前一次 BadStatusLine 残留了 Request-sent 状态 | 不要把连接当成网络断开盲目重连；先确认前序响应，若遇协议解析异常先显式 close |
| read 抛 IncompleteRead | Content-Length 声明字节数大于服务端实际发送并在 EOF 前提供的字节数 | 检查 e.partial 已收到的字节和 e.expected 差额；业务上应视为不完整响应丢弃或整体重试 |
| getresponse 抛 RemoteDisconnected | 服务端读完请求后未写任何响应字节就关闭连接，且它多重继承自 ConnectionError 与 BadStatusLine | except 顺序把它放在 BadStatusLine 与 OSError 之前单独处理；此时连接已自动 close 可直接重试 |
| putheader 或 endheaders 抛 CannotSendHeader | 在 endheaders 完成之后继续添加请求头，或重复调用 endheaders | 它属于 ImproperConnectionState 兄弟分支而非 CannotSendRequest；当前已发请求不受影响 |
| read(amt) 读到短数据却没报错 | 显式传入长度参数走普通 fp.read 分支，只有空返回才关闭响应流，不走 _safe_read | 需要严格校验长度时使用无参 read() 或自己累计字节数到预期长度后再判失败 |
| 重试脚本里第二次请求总报 CannotSendRequest | 捕获了 BadStatusLine 或 HTTPException 后未调用 conn.close() 就原地复用同一连接对象 | 在协议解析类异常的 except 分支中先执行 conn.close() 复位内部状态，再发起下一次请求 |

## 深挖响应读取边界、连接所有权移交与内部状态残留

基础脚本覆盖了最常用的状态与异常分支，进阶脚本进一步对照标准库 http/client.py 的实现，验证异常继承树的精确结构、低层 putrequest/endheaders 接口的状态约束、BadStatusLine 与 RemoteDisconnected 在连接清理上的分叉、will_close 响应的套接字所有权移交时机，以及 read(amt)、无参 read() 与 chunked 截断之间非常容易被忽视的清理差异。理解这些机制后，你就能解释为什么同一个连接对象有时可以直接重试、有时必须显式 close，避免凭经验写重试代码。

```python
import http.client
import socket
import threading
import time


def read_head(conn):
    buf = b''
    while b'\r\n\r\n' not in buf:
        chunk = conn.recv(4096)
        if not chunk:
            break
        buf += chunk
    return buf


def start_server(handler, nconn=1):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(('127.0.0.1', 0))
    srv.listen(8)
    srv.settimeout(4)
    port = srv.getsockname()[1]
    errs = []

    def worker():
        try:
            for i in range(nconn):
                conn, _ = srv.accept()
                conn.settimeout(4)
                try:
                    handler(conn, i)
                finally:
                    try:
                        conn.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    time.sleep(0.05)
                    try:
                        conn.close()
                    except OSError:
                        pass
        except Exception as exc:
            errs.append(type(exc).__name__)
        finally:
            try:
                srv.close()
            except OSError:
                pass

    t = threading.Thread(target=worker, daemon=True)
    t.start()
    return port, t, errs


def static_handler(raw):
    def handler(conn, idx):
        read_head(conn)
        conn.sendall(raw)
    return handler


def make_conn(port):
    return http.client.HTTPConnection('127.0.0.1', port, timeout=4)


results = []


def check(name, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


def a1():
    cs, rn, hd, imp = (
        http.client.CannotSendRequest,
        http.client.ResponseNotReady,
        http.client.CannotSendHeader,
        http.client.ImproperConnectionState,
    )
    bs = http.client.BadStatusLine
    rd = http.client.RemoteDisconnected
    mro = rd.__mro__
    return (
        issubclass(cs, imp) and issubclass(rn, imp) and issubclass(hd, imp)
        and not issubclass(cs, rn) and not issubclass(rn, cs)
        and imp.__bases__ == (http.client.HTTPException,)
        and issubclass(bs, http.client.HTTPException) and not issubclass(bs, ConnectionError)
        and mro.index(ConnectionResetError) < mro.index(bs)
        and issubclass(rd, OSError)
    )


def a2():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'))
    c = make_conn(port)
    c.putrequest('GET', '/low')
    s1 = c._HTTPConnection__state == 'Request-started'
    e1 = None
    try:
        c.putrequest('GET', '/again')
    except Exception as exc:
        e1 = exc
    c.putheader('X-K', 'V')
    c.endheaders()
    s2 = c._HTTPConnection__state == 'Request-sent'
    e2 = None
    e3 = None
    try:
        c.putheader('X-Late', '1')
    except Exception as exc:
        e2 = exc
    try:
        c.endheaders()
    except Exception as exc:
        e3 = exc
    ok = s1 and s2
    ok = ok and isinstance(e1, http.client.CannotSendRequest) and str(e1) == 'Request-started'
    ok = ok and type(e2) is http.client.CannotSendHeader and type(e3) is http.client.CannotSendHeader
    ok = ok and str(e2) == '' and isinstance(e2, http.client.ImproperConnectionState) and not isinstance(e2, http.client.CannotSendRequest)
    ok = ok and c.getresponse().read() == b'ok'
    c.close()
    t.join(5)
    return ok and errs == []


def a3():
    port, t, errs = start_server(static_handler(b'NOTHTTP garbage\r\n\r\n'))
    c = make_conn(port)
    c.request('GET', '/')
    e1 = None
    try:
        c.getresponse()
    except Exception as exc:
        e1 = exc
    sticky = c._HTTPConnection__state == 'Request-sent' and c.sock is not None
    e2 = None
    try:
        c.request('GET', '/2')
    except Exception as exc:
        e2 = exc
    c.close()
    reset_ok = c._HTTPConnection__state == 'Idle' and c.sock is None
    t.join(5)
    return (
        type(e1) is http.client.BadStatusLine and e1.line == 'NOTHTTP garbage\r\n'
        and sticky and isinstance(e2, http.client.CannotSendRequest) and str(e2) == 'Request-sent'
        and reset_ok and errs == []
    )


def a4():
    def h(conn, idx):
        read_head(conn)
        if idx == 1:
            conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
    port, t, errs = start_server(h, nconn=2)
    c = make_conn(port)
    c.request('GET', '/')
    e1 = None
    try:
        c.getresponse()
    except Exception as exc:
        e1 = exc
    ok1 = type(e1) is http.client.RemoteDisconnected and c.sock is None and c._HTTPConnection__state == 'Idle'
    c.request('GET', '/again')
    r = c.getresponse()
    ok2 = r.status == 200 and r.read() == b'ok'
    c.close()
    t.join(5)
    return ok1 and ok2 and errs == []


def a5():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi'))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    before = (
        r.will_close is True and c.sock is None and c._HTTPConnection__state == 'Idle'
        and r.fp is not None and not r.isclosed()
    )
    body = r.read()
    after = r.isclosed()
    c.close()
    t.join(5)
    return before and body == b'hi' and after and errs == []


def a6():
    def h(conn, idx):
        read_head(conn)
        conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\none')
        read_head(conn)
        conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\ntwo')
    port, t, errs = start_server(h)
    c = make_conn(port)
    c.request('GET', '/1')
    r1 = c.getresponse()
    s_keep = r1.will_close is False and c.sock is not None and c._HTTPConnection__state == 'Idle'
    c.request('GET', '/2')
    e_pipe = None
    try:
        c.getresponse()
    except Exception as exc:
        e_pipe = exc
    ok_pipe = isinstance(e_pipe, http.client.ResponseNotReady) and str(e_pipe) == 'Request-sent'
    b1 = r1.read()
    r2 = c.getresponse()
    b2 = r2.read()
    c.close()
    t.join(5)
    return s_keep and ok_pipe and b1 == b'one' and b2 == b'two' and errs == []


def a7():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort'), nconn=2)
    c1 = make_conn(port)
    c1.request('GET', '/a')
    r1 = c1.getresponse()
    parts = [r1.read(3), r1.read(50), r1.read(50), r1.read(50)]
    closed1 = r1.isclosed()
    c1.close()
    c2 = make_conn(port)
    c2.request('GET', '/b')
    r2 = c2.getresponse()
    whole = r2.read(100)
    c2.close()
    t.join(5)
    return parts == [b'sho', b'rt', b'', b''] and closed1 and whole == b'short' and errs == []


def a8():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort'))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    first = r.read(3)
    e = None
    try:
        r.read()
    except Exception as exc:
        e = exc
    c.close()
    t.join(5)
    return first == b'sho' and isinstance(e, http.client.IncompleteRead) and e.partial == b'rt' and e.expected == 95 and errs == []


def a9():
    raw = b'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\nwor'
    port, t, errs = start_server(static_handler(raw))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    e = None
    try:
        r.read()
    except Exception as exc:
        e = exc
    is_open = not r.isclosed()
    r.close()
    now_closed = r.isclosed()
    c.close()
    t.join(5)
    return (
        isinstance(e, http.client.IncompleteRead) and e.partial == b'hello'
        and e.expected is None and repr(e) == 'IncompleteRead(5 bytes read)'
        and is_open and now_closed and errs == []
    )


def a10():
    port, t, errs = start_server(static_handler(b'HTTP/1.1 200 OK\r\n\r\ntill_eof'))
    c = make_conn(port)
    c.request('GET', '/')
    r = c.getresponse()
    meta_ok = r.will_close is True and r.length is None and r.chunked is False and r.getheader('Content-Length') is None
    body = r.read()
    c.close()
    t.join(5)
    return meta_ok and body == b'till_eof' and r.isclosed() and errs == []


check('exception_sibling_mro_tree', a1)
check('putrequest_endheaders_cannot_send_header', a2)
check('bad_status_line_sticky_request_sent_state', a3)
check('remote_disconnected_auto_reconnect_next_request', a4)
check('will_close_socket_detached_before_body_read', a5)
check('keepalive_pipelining_second_request_allowed', a6)
check('bounded_read_amt_silently_truncates', a7)
check('unbounded_read_after_bounded_partial_bytes', a8)
check('chunked_incomplete_expected_none_fp_open', a9)
check('no_length_no_chunked_reads_till_eof', a10)

assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
exception_sibling_mro_tree=true
putrequest_endheaders_cannot_send_header=true
bad_status_line_sticky_request_sent_state=true
remote_disconnected_auto_reconnect_next_request=true
will_close_socket_detached_before_body_read=true
keepalive_pipelining_second_request_allowed=true
bounded_read_amt_silently_truncates=true
unbounded_read_after_bounded_partial_bytes=true
chunked_incomplete_expected_none_fp_open=true
no_length_no_chunked_reads_till_eof=true
```

第一组验证异常层级与低层接口：`exception_sibling_mro_tree=true` 确认 CannotSendRequest、ResponseNotReady、CannotSendHeader 三者都直接继承 ImproperConnectionState，而该类的唯一直接基类是 HTTPException，且 CannotSendRequest 与 ResponseNotReady 互不为子类；同时确认 BadStatusLine 继承 HTTPException 但不是 ConnectionError 的子类，RemoteDisconnected 的 __mro__ 里 ConnectionResetError 排在 BadStatusLine 之前，并且它是 OSError 的子类。`putrequest_endheaders_cannot_send_header=true` 演示手工组包接口：putrequest 后内部状态变为 Request-started，此时再调 putrequest 抛 CannotSendRequest 且消息为 Request-started；调用 endheaders 后状态变为 Request-sent，再继续 putheader 或重复 endheaders 抛出的都是 CannotSendHeader，其 str(e) 为空字符串，且完全不干扰已发出的请求，后面 getresponse 仍正常读出 b'ok'。

第二组对比断连与畸形状态行的恢复路径，是进阶脚本最值得写进团队规范的结果。`bad_status_line_sticky_request_sent_state=true` 构造服务端回一行非法状态文本 NOTHTTP garbage：客户端抛出 BadStatusLine，e.line 属性保留完整原始行（含末尾 CRLF 字符），抛异常后内部状态仍卡在 Request-sent，而且 conn.sock 不为 None。此时立刻再调 request 会抛出 CannotSendRequest，只有显式调用 conn.close() 才能把状态清回 Idle、把 sock 置为 None。`remote_disconnected_auto_reconnect_next_request=true` 则验证了相反的一面：服务端第一次 accept 后读完请求直接关闭不发一字节，第二次 accept 正常回 200。客户端第一次 getresponse 捕获 RemoteDisconnected 后，conn.sock 已经是 None、状态已经是 Idle，随后不调用任何 close 直接发起第二次 request，库内部自动 connect 到新连接并拿到 200 和 b'ok'。两者的根本差异就在 getresponse 中那段 except ConnectionError: self.close()——BadStatusLine 不是 ConnectionError，所以漏掉了这次自动清理。

第三组揭示套接字所有权与「看似管道化」的行为。`will_close_socket_detached_before_body_read=true` 证明：只要响应的 will_close 为 True（这里是 Connection: close 配 Content-Length 为 2），getresponse 在返回响应对象之前就已经执行了 self.close()，所以响应体还一字节未读、r.isclosed() 还是 False、r.fp 仍非空时，conn.sock 已经变成 None、连接内部状态已回到 Idle。`keepalive_pipelining_second_request_allowed=true` 则展示 keep-alive 响应（will_close 为 False）下的另一面：getresponse 返回后内部状态回到 Idle，但 __response 保留着 r1，此时再调 request('/2') 竟然是被允许的（putrequest 只看 __state 是否为 Idle），内部状态随之变为 Request-sent；随后立刻调第二个 getresponse 会抛 ResponseNotReady（str(e) 为 Request-sent），直到先把 r1.read() 读完使 r1.isclosed() 变为真，下一次 getresponse 在入口清掉已关闭的 __response 引用后，才顺利返回第二个响应 r2 并读出 b'two'。这说明 http.client 允许你把第二个请求字节先发出去，但绝不许你跨过前一个未读完的响应去读它的响应头。

第四组专门纠正响应体长度校验与截断清理的误区。`bounded_read_amt_silently_truncates=true` 对 Content-Length 100 而实际只有 5 字节 short 的响应连续调用 read(3)、read(50)、read(50)、read(50)，四次返回值依次是 b'sho'、b'rt'、b''、b''，全程不抛 IncompleteRead，直到读到空字节那次响应流才关闭；另起连接直接 read(100) 也只返回 5 字节 b'short'。`unbounded_read_after_bounded_partial_bytes=true` 接着验证混用场景：先 read(3) 拿走 b'sho'（内部剩余长度 length 减到 97），再调无参 read() 触发 _safe_read(97)，这次抛出的 IncompleteRead 的 partial 只有本次读到的 b'rt' 两字节（不含上一次已消费的 b'sho'），expected 则是 95。`chunked_incomplete_expected_none_fp_open=true` 显示分块传输截断时异常构造器只收到 partial 一个参数：partial 为已解出的 b'hello'、expected 为 None，repr 没有差额后缀，并且 _read_chunked 出错时不会自动调用 _close_conn，所以 r.isclosed() 仍是 False，需要手动 r.close() 后才关闭——与固定长度 read() 出错后自动关闭响应流形成鲜明对比。最后 `no_length_no_chunked_reads_till_eof=true` 确认 HTTP/1.1 响应既没有 Content-Length 也没有 chunked 时，库会强制把 will_close 设为 True、length 置 None、chunked 置 False，正文按读到连接 EOF 为止的语义完整读出。

## 注意事项与适用边界

- Windows 假服务端绑回环地址与端口 0，客户端只发无正文 GET，服务端读完请求头后先 shutdown(SHUT_WR) 再稍候约 50ms 关闭，避免残留字节在 close 时触发 WinError 10054 重置。
- RemoteDisconnected 同时继承 BadStatusLine 与 ConnectionResetError，要放在宽异常之前捕获；普通 BadStatusLine 捕获后须显式 close 复位状态，否则重试会一直抛状态异常。
- 严格校验响应长度请用无参 read()：带参数 read(amt) 提前 EOF 只返回短字节不抛 IncompleteRead；分块传输抛出 IncompleteRead 后响应流也不自动关闭，必要时手动 close 释放资源。
- 脚本读取私有 __state 只为提供确定性断言证据；生产代码优先用公开的 sock 是否为 None、响应 isclosed()、will_close 和公开异常类型判断状态，避免跨小版本绑定内部字段名。

