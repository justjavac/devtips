---
title: poplib 离线协议测试：点透明性还原与 error_proto 异常分裂
slug: python-poplib-offline-getlongresp-dot-unescape
summary: 用 __new__ 与内存流离线测试 poplib，掌握点还原、octets 口径与异常参数分裂。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-11'
publishedAt: '2026-08-11'
tags:
- python
- poplib
- pop3
- protocol
- testing
---

在完全不创建 socket、不连接任何邮件服务器的前提下，用内存二进制流直接驱动 Python 标准库 poplib 的底层协议引擎，把点透明性还原、行字节计数与协议异常边界做成可重复的单测。

很多团队想给 POP3 收信脚本补单元测试时，第一反应是起一个本地模拟 SMTP 或 POP3 服务进程，结果既引入端口占用和防火墙干扰，又在 CI 沙盒里被安全策略拦截。实际上 poplib 把「网络传输」和「协议解析」分得很开：底层读行只依赖实例上的 file 对象提供 readline，发送只依赖 sock 对象的 sendall。只要用 POP3.__new__(POP3) 分配裸实例并手工挂接 io.BytesIO 与记录字节的假套接字，就能把整套状态判断逻辑从网络层里干净剥离出来，毫秒级跑完几十组畸形报文。

真正容易在测试和业务代码里栽跟头的，不是连接本身，而是 poplib 三个反直觉细节。第一是计数口径：_getline 和 _getlongresp 返回的 octets 并不是剥掉换行后的净正文长度，而是包含原始行尾字节、且只对点转义减一的字节总数。第二是行长上限：内部 _MAXLINE 为 2048，限制的是连同 CRLF 在内的原始行字节数，所以 CRLF 行尾下正文最多放 2046 字节。第三是同一个异常类 poplib.error_proto 的参数类型分裂：本地断流和超长时 args[0] 是字符串 str，而服务器发回 -ERR 或非加号应答时 args[0] 却是原始字节 bytes。

本篇全部结论都在 Windows 上的 Python 3.13.10 实跑核对，脚本运行结果固定输出十行布尔检查通过标记。你会看到下划线内部方法与公开 user、pass_、noop、quit 的对应关系，也会看到为什么裸 EOF 不加换行时 _getline 会悄悄削掉最后一个真实字符。文中的私有方法用于协议层白盒回归测试最合适；业务项目若跨大版本升级 Python，建议把断言同时落在公开方法行为与线上字节样本回放两层上。

## 操作与核心参数

下面这段代码用不到四十行核心逻辑演示离线测试骨架：FakeSock 只实现 sendall、shutdown、close 三个方法记录字节与状态，make_pop 用 POP3.__new__ 绕开会联网的构造函数，并固定 _debugging 为 0。

运行后依次验证 CRLF 行 octets 计数、2046 字节正文过线与 2047 字节拒线、EOF 与服务器 -ERR 的 args[0] 类型差异、多行响应点还原后的 octets 公式，以及公共 quit 触发的 shutdown 参数。所有含特殊字符的展示都走 ASCII repr，直接复制到任意目录用 python 运行即可，临时文件随上下文管理器自动清理。

```python
import poplib, io, socket, sys, tempfile
from pathlib import Path
sys.stdout.reconfigure(newline=chr(10))

class FakeSock:
    def __init__(self):
        self.sent, self.closed, self.shutdown_how = bytearray(), False, None
    def sendall(self, b): self.sent.extend(b)
    def shutdown(self, how): self.shutdown_how = how
    def close(self): self.closed = True

def make_pop(script_bytes):
    p = poplib.POP3.__new__(poplib.POP3)
    p.sock, p.file, p._debugging, p.encoding = FakeSock(), io.BytesIO(script_bytes), 0, 'utf-8'
    return p

def catch_proto(fn):
    try: fn()
    except poplib.error_proto as e: return e
    raise AssertionError('expected error_proto')
def as_text(e):
    a = e.args[0]
    return a.decode('utf-8') if isinstance(a, bytes) else a

with tempfile.TemporaryDirectory() as td:
    line, octets = make_pop(b'+OK hi\r\nPLAIN\r\n')._getline()
    assert (line, octets) == (b'+OK hi', 8)
    l2046, o2048 = make_pop(b'a' * 2046 + b'\r\n')._getline()
    assert len(l2046) == 2046 and o2048 == 2048
    e_long = catch_proto(lambda: make_pop(b'a' * 2047 + b'\r\n')._getline())
    assert e_long.args[0] == 'line too long'
    e_eof = catch_proto(lambda: make_pop(b'')._getline())
    e_err = catch_proto(lambda: make_pop(b'-ERR nope\r\n')._getresp())
    assert type(e_eof.args[0]) is str and type(e_err.args[0]) is bytes
    p = make_pop(b'+OK list\r\n..dot\r\nplain\r\n.\r\nNEXT\r\n')
    head, rows, total_octets = p._getlongresp()
    assert (head, rows, total_octets) == (b'+OK list', [b'.dot', b'plain'], 13)
    assert total_octets == sum(len(x) + 2 for x in rows)
    assert p._getline()[0] == b'NEXT'
    pq = make_pop(b'+OK bye\r\n')
    sock_ref = pq.sock
    assert pq.quit() == b'+OK bye' and sock_ref.shutdown_how == socket.SHUT_RDWR
    log_file = Path(td) / 'summary.txt'
    log_file.write_text('offline poplib checks passed\n', encoding='ascii')
    assert log_file.read_text(encoding='ascii').endswith('passed\n')
    print(f'line_octets={octets} maxline_2046_ok={len(l2046)}')
    print(f'arg_types={type(e_eof.args[0]).__name__},{type(e_err.args[0]).__name__} texts={as_text(e_eof)},{as_text(e_err)}')
    print(f'long_rows={len(rows)} octets={total_octets} unstuffed_first={rows[0]!r}')
    print(f'quit_sent={bytes(sock_ref.sent)!r} shutdown={sock_ref.shutdown_how}')
```

| 实测边界与返回口径 | 源码机制与参数 | 实测边界与返回口径 |
|---|---|---|
| `_getline()` 底层读行 | 调用 file.readline(_MAXLINE + 1) 读一行原始字节，依次按 CRLF、行首 CR、去末字节规则剥离并检查长度。 | 返回 `(去行尾 bytes, 原始含 EOL 字节数)`；空流抛 `error_proto`，args[0] 为 str 的 `-ERR EOF`。 |
| `_getresp()` 短应答 | 基于 `_getline` 读一行并要求以 `b'+'` 开头，非加号应答统一包装为协议异常抛出。 | 成功返回保留 `+` 前缀的 bytes；`-ERR` 或空行抛 `error_proto`，args[0] 为 bytes。 |
| `_getlongresp()` 多行响应 | 先 `_getresp` 读首行，再循环 `_getline` 直到线上原始行为 `b'.'`，对 `b'..'` 开头行剥一个点。 | 返回 `(首行 bytes, 数据行 bytes 列表, octets)`；CRLF 下 octets 等于各行 len 加 2 之和。 |
| `_putline(line)` 发字节 | 接收 bytes 行并执行 `sock.sendall(line + CRLF)`，自身不做编码转换也不检查内容。 | 每次调用在发送缓冲末尾精确追加 `\r\n`；传入 str 会在 bytes 拼接处抛 `TypeError`。 |
| `_putcmd(line)` 发命令 | 先按 `self.encoding` 编码成 bytes，再调 `_putline` 补 CRLF 发送，受 `_debugging` 打印开关控制。 | 非 ASCII 按实例编码发出；设为 `ascii` 遇到非 ASCII 文本时发送前抛 `UnicodeEncodeError`。 |
| `_shortcmd(line)` 短命令 | 组合 `_putcmd(line)` 与 `_getresp()`，同步发出一条命令并读取一条短应答。 | 服务器拒绝时命令字节已经发出；多行响应不会被它收集，调用方需自行改用长响应接口。 |
| `POP3._MAXLINE` 常量 | 模块内部整型常量 2048，`readline` 最多预读 2049 字节后以 `len(line) > 2048` 判定超长。 | 限制含行尾的原始字节数：CRLF 下内容上限 2046 字节，纯 LF 下内容上限 2047 字节。 |
| `poplib.error_proto` | poplib 唯一协议异常类，直接继承内置 `Exception`，模块名为 `poplib`，不继承 `OSError`。 | 本地错误 args[0] 是 str，远端非加号行是 bytes；裸 socket 或读行系统错误另按 OSError 处理。 |

## 离线回放线上邮箱抓包字节的协议回归测试

假设你维护一个邮件归档前置工具，需要在批量抓取邮件列表和主题头之前先处理邮箱统计与状态确认。线上偶尔出现三类偶发故障：某老旧邮件服务器只用 LF 换行、部分邮件正文的行以句点开头导致统计字节数对不上、以及多行响应传到一半网络断开。直接在测试里连真实邮箱既慢又可能触发密码锁定，手工改 monkeypatch 公开 retr 又测不到点透明性这一层。

落地做法是把线上脱敏后的原始响应字节保存成 `.bytes` 样本文件，测试夹具读取文件字节塞进 `io.BytesIO` 并挂到 `POP3.__new__` 实例上，同时把 `host` 设为无意义的离线占位名、`port` 设为常量 110、`encoding` 显式指定。对于每一组样本，除了断言返回的首行、行列表和 octets 数字，还要立刻再调一次 `_getline` 读取紧跟其后的下一条应答，证明多行循环恰好在单独句点终止行停下、既没多吃下一行也没把终止行塞进列表。

对于 `-ERR` 场景，断言要把「异常类型与 args[0] 字节内容」和「实例 file 剩余未读字节」分开核对：首行即拒绝时后续字节必须原样留在流里，而多行读到一半 EOF 时函数以异常退出、调用方拿不到内部已收集的部分列表。最后用 FakeSock 的 sent 缓冲核对发出的每条命令都严格是命令文本加一组 CRLF，确保测试替身本身没有掩盖协议字节错误。整套夹具不触网、不依赖管理员权限，放进持续集成每次提交跑一遍也就几百毫秒。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import poplib, io, inspect, sys

results = []

def run_check(key, fn):
    try:
        fn()
        results.append((key, True, ''))
    except Exception as e:
        results.append((key, False, type(e).__name__ + ': ' + str(e)))

class FakeSock:
    def __init__(self):
        self.sent = bytearray()
        self.closed = False
    def sendall(self, b):
        self.sent.extend(b)
    def close(self):
        self.closed = True

def make_pop(script_bytes):
    p = poplib.POP3.__new__(poplib.POP3)
    p.sock = FakeSock()
    p.file = io.BytesIO(script_bytes)
    p._debugging = 0
    p.encoding = 'utf-8'
    p.host = 'offline.invalid'
    p.port = poplib.POP3_PORT
    return p

def grab_err(fn, exc_type=poplib.error_proto):
    try:
        fn()
    except exc_type as e:
        return e
    raise AssertionError('expected exception not raised')

def t_constants():
    assert poplib.POP3_PORT == 110 and poplib.POP3_SSL_PORT == 995
    assert poplib.CRLF == b'\r\n' and type(poplib.CRLF) is bytes
    assert poplib.LF == b'\n' and type(poplib.LF) is bytes
    assert poplib.CR == b'\r' and type(poplib.CR) is bytes
    assert poplib._MAXLINE == 2048
    assert issubclass(poplib.error_proto, Exception) is True
    assert issubclass(poplib.error_proto, OSError) is False
    assert poplib.error_proto.__bases__[0].__name__ == 'Exception'
    assert poplib.error_proto.__module__ == 'poplib'

def t_sigs():
    want = {
        '_getline': ['self'], '_getresp': ['self'], '_getlongresp': ['self'],
        '_shortcmd': ['self', 'line'], '_putline': ['self', 'line'], '_putcmd': ['self', 'line'],
    }
    for name, params in want.items():
        assert list(inspect.signature(getattr(poplib.POP3, name)).parameters.keys()) == params

def t_getline_crlf_lf():
    p = make_pop(b'+OK first\r\nPLAIN second\n+OK third\r\n')
    got = (p._getline(), p._getline(), p._getline())
    assert got == ((b'+OK first', 11), (b'PLAIN second', 13), (b'+OK third', 11))

def t_leading_cr_branch():
    assert make_pop(b'\rBODY_XYZ\r\n')._getline() == (b'\rBODY_XYZ', 11)
    assert make_pop(b'\rBODY_XYZ\n')._getline() == (b'BODY_XYZ', 10)

def t_eof_error_proto_str():
    e = grab_err(lambda: make_pop(b'')._getline())
    assert type(e).__name__ == 'error_proto' and not isinstance(e, EOFError)
    assert type(e.args[0]) is str and e.args[0] == '-ERR EOF' and str(e) == '-ERR EOF'

def t_maxline_crlf():
    line, o = make_pop(b'a' * 2046 + b'\r\n')._getline()
    assert len(line) == 2046 and o == 2048
    e = grab_err(lambda: make_pop(b'a' * 2047 + b'\r\n')._getline())
    assert type(e.args[0]) is str and e.args[0] == 'line too long' and str(e) == 'line too long'

def t_getresp_types():
    r = make_pop(b'+OK server ready\r\n')._getresp()
    assert type(r) is bytes and r == b'+OK server ready'
    e1 = grab_err(lambda: make_pop(b'-ERR bad command\r\n')._getresp())
    assert type(e1.args[0]) is bytes and e1.args[0] == b'-ERR bad command'
    assert e1.args[0].hex() == '2d4552522062616420636f6d6d616e64' and str(e1) == "b'-ERR bad command'"
    e2 = grab_err(lambda: make_pop(b'\r\n')._getresp())
    assert type(e2.args[0]) is bytes and e2.args[0] == b'' and str(e2) == "b''"

def t_put_and_encode():
    p = make_pop(b'')
    p._putline(b'USER alice')
    assert bytes(p.sock.sent) == b'USER alice\r\n'
    p._putcmd('PASS s3cr3t')
    assert bytes(p.sock.sent) == b'USER alice\r\nPASS s3cr3t\r\n'
    p2 = make_pop(b'')
    p2._putcmd('SUBJ café')
    assert bytes(p2.sock.sent).hex() == '5355424a20636166c3a90d0a'
    p3 = make_pop(b'')
    p3.encoding = 'ascii'
    e = grab_err(lambda: p3._putcmd('é'), UnicodeEncodeError)
    assert type(e).__name__ == 'UnicodeEncodeError' and e.args[0] == 'ascii'
    assert bytes(p3.sock.sent) == b''

def t_shortcmd_order():
    p = make_pop(b'+OK NOOP pong\r\n')
    assert p._shortcmd('NOOP') == b'+OK NOOP pong' and bytes(p.sock.sent) == b'NOOP\r\n'
    p2 = make_pop(b'-ERR unknown cmd\r\n')
    e = grab_err(lambda: p2._shortcmd('BOGUS'))
    assert type(e.args[0]) is bytes and e.args[0] == b'-ERR unknown cmd'
    assert bytes(p2.sock.sent) == b'BOGUS\r\n'

def t_getlongresp_main():
    script = (
        b'+OK 2 messages\r\n'
        b'line one plain\r\n'
        b'..leading dot escaped\r\n'
        b'.single dot not double\r\n'
        b'...triple dots\r\n'
        b'.\r\n'
        b'+OK AFTER_UNREAD\r\n'
    )
    p = make_pop(script)
    lr = p._getlongresp()
    assert lr[0] == b'+OK 2 messages'
    assert lr[1] == [b'line one plain', b'.leading dot escaped', b'.single dot not double', b'..triple dots']
    assert lr[2] == 77 and sum(len(x) for x in lr[1]) == 69
    assert lr[2] == sum(len(x) + 2 for x in lr[1])
    assert p._getline()[0] == b'+OK AFTER_UNREAD'
    pe = make_pop(b'+OK empty list\r\n.\r\n')
    le = pe._getlongresp()
    assert le[0] == b'+OK empty list' and le[1] == [] and le[2] == 0

for k, fn in [
    ('constants_and_error_class_ok', t_constants),
    ('method_signatures_match_ok', t_sigs),
    ('getline_crlf_lf_octets_ok', t_getline_crlf_lf),
    ('getline_leading_cr_order_ok', t_leading_cr_branch),
    ('eof_raises_error_proto_str_ok', t_eof_error_proto_str),
    ('maxline_crlf_boundary_ok', t_maxline_crlf),
    ('getresp_bytes_arg_split_ok', t_getresp_types),
    ('putline_putcmd_encoding_ok', t_put_and_encode),
    ('shortcmd_send_before_err_ok', t_shortcmd_order),
    ('getlongresp_dot_octets_ok', t_getlongresp_main),
]:
    run_check(k, fn)

bad = [(k, m) for k, ok, m in results if not ok]
if bad or len(results) != 10:
    for k, m in bad:
        print(k + ' FAILED: ' + m, file=sys.stderr)
    raise SystemExit(1)
for k, _, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
constants_and_error_class_ok=true
method_signatures_match_ok=true
getline_crlf_lf_octets_ok=true
getline_leading_cr_order_ok=true
eof_raises_error_proto_str_ok=true
maxline_crlf_boundary_ok=true
getresp_bytes_arg_split_ok=true
putline_putcmd_encoding_ok=true
shortcmd_send_before_err_ok=true
getlongresp_dot_octets_ok=true
```

![poplib 离线协议测试：点透明性还原与 error_proto 异常分裂 终端实测输出截图](/images/python-poplib-offline-getlongresp-dot-unescape-output.png)

基础脚本十项检查全部通过，先看模块骨架层面的 `constants_and_error_class_ok=true` 与 `method_signatures_match_ok=true`。实测 `POP3_PORT` 是整数 110、`POP3_SSL_PORT` 是 995，而 `CRLF`、`LF`、`CR` 三个模块常量全部是 bytes 类型而不是 str，这一点直接决定了 `self.file` 必须提供二进制字节。`_MAXLINE` 精确为 2048。异常类 `error_proto` 直接基类是 `Exception`，不是 `OSError` 的子类，模块归属是 `poplib`，这与 socket 层的连接错误在继承树上就分开了。六个内部方法的参数签名核对也全部吻合：三个读取方法只有 `self`，三个发送或短命令方法多一个 `line` 参数，因此离线替身只需围绕这一组参数准备输入输出。

第二项核心证据来自 `_getline` 的元组结构。`getline_crlf_lf_octets_ok=true` 对应的连续三行输入里，`+OK first` 内容 9 字节加 CRLF 2 字节返回 octets 11，`PLAIN second` 内容 12 字节加裸 LF 1 字节返回 octets 13，第三条又是 11。也就是说第二个返回值精确包含行尾字节本身：遇到 CRLF 算 2，遇到单独 LF 算 1。很多人拿返回值长度去和服务器公告的 octets 对账时漏算了换行宽度，或者拿裸 LF 流去套 CRLF 公式，根源都在这个口径上。

`getline_leading_cr_order_ok=true` 验证了源码分支判断顺序，这里最容易望文生义。源码先判断末尾两个字符是不是 `CRLF` 并剥掉末尾两字节，再判断行首是不是 `CR` 并走 `line[1:-1]`，最后兜底执行 `line[:-1]`。因此以 `\r` 开头且以 `\r\n` 结尾的行先命中末尾 CRLF 分支，开头的 `\r` 被原样保留在内容里，实测返回 `(b'\rBODY_XYZ', 11)`；而当同一内容改成以单独 `\n` 结尾时，末尾不是 CRLF 就落入行首 CR 分支，首尾的 `\r` 和 `\n` 都被去掉，返回 `(b'BODY_XYZ', 10)`。这两组对照把条件顺序讲得清清楚楚。

接下来两项把行长与 EOF 规则钉死。`eof_raises_error_proto_str_ok=true` 说明空流读到 `b''` 时抛的是 `error_proto` 而不是内置 `EOFError`，其 `args[0]` 类型是 `str`、值精确为 `-ERR EOF`，`str(e)` 也正好是这三个连字符开头的文本。若业务代码习惯性写 `except EOFError:`，在这里会完全抓空。`maxline_crlf_boundary_ok=true` 则证明 2046 字节正文加 2 字节 CRLF 共 2048 字节时放行并返回 `(2046 长度内容, octets 2048)`，而 2047 字节正文加 CRLF 变成原始 2049 字节，在 `readline(2049)` 后触发 `len(line) > 2048` 拒绝，抛出的 `args[0]` 同样是 `str` 类型的 `line too long`。

`getresp_bytes_arg_split_ok=true` 是排错价值最高的一条：正常 `+OK server ready` 返回 bytes 且保留前缀；服务器 `-ERR bad command` 抛出的异常里 `args[0]` 是 bytes，十六进制摘要精确等于 `2d4552522062616420636f6d6d616e64`，而 `str(e)` 打印出来却变成带 `b'...'` 外壳的字符串；服务器只发一个空行 `\r\n` 时，`_getline` 认为读到了非空原始行而不算 EOF，剥掉行尾后交给 `_getresp` 的 resp 是空 bytes，不以 `b'+'` 开头同样抛错，此时 `args[0]` 是空字节串 `b''`、`str(e)` 为 `"b''"`。这解释了为什么线上日志里同一个 `error_proto` 有的显示纯文本有的带 b 前缀。

出站方向的 `putline_putcmd_encoding_ok=true` 展示了发送链路的两步分工：先调 `_putline(b'USER alice')` 缓冲里精确出现 `b'USER alice\r\n'`，再调 `_putcmd('PASS s3cr3t')` 后拼成连续的 `b'USER alice\r\nPASS s3cr3t\r\n'`。非 ASCII 字符串在默认 UTF-8 编码下把 `SUBJ café` 编成十六进制 `5355424a20636166c3a90d0a`，可以看到 `é` 占 `c3 a9` 两个字节且结尾补了 `0d 0a`。而把实例 `encoding` 改成 `ascii` 再发 `é` 时，在 `bytes(line, self.encoding)` 阶段就抛 `UnicodeEncodeError`（其 `args[0]` 为编码名 `ascii`），FakeSock 的 sent 缓冲长度一点没增加，证明编码失败的命令根本没有发到网络上。

最后两条覆盖同步命令与多行块主流程。`shortcmd_send_before_err_ok=true` 一方面确认 `_shortcmd('NOOP')` 返回 `b'+OK NOOP pong'` 且只发了 `b'NOOP\r\n'`，另一方面证明服务器回 `-ERR unknown cmd` 时虽然抛 bytes 型参数的 `error_proto`，但 FakeSock 里早已有 `b'BOGUS\r\n'`。`getlongresp_dot_octets_ok=true` 则把点透明性与 octets 公式合在一起验证：四个数据行还原后依次为普通行、去掉一个前导点的 `.leading dot escaped`、保持不变的单点后接字母行、去掉一个点的 `..triple dots`，净内容总长 69 字节，返回 octets 为 77，恰好等于每行长度加回 2 字节 CRLF 的总和 `69 + 4*2`；紧接着再读一行拿到的是 `b'+OK AFTER_UNREAD'`，空多行列表则返回空列表和 octets 0。

## 常见报错与排查对照

下面把离线测试和线上排查中最常遇到的 poplib 报错、异常误捕、字节流类型混用与假套接字替身陷阱整理成对照表。每一行都给出具体触发机制与可落地的修复动作，方便你在阅读测试失败日志或线上告警时按症状直接定位根因，而不用临时翻源码猜测分支走向。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 行尾比较不兼容 | 误把返回 str 的 `io.StringIO` 赋给 `p.file`，poplib 拿 bytes 常量做比较。 | 改用返回 bytes 的 `io.BytesIO`，注意这与 ftplib 的文本流用法正好相反。 |
| `except EOFError` 抓不到断流 | poplib 空流抛 `error_proto`，其 `args[0]` 为 str 的 `-ERR EOF`。 | 捕获 `poplib.error_proto`，再检查 `args[0]` 的类型与具体文本分流。 |
| `AttributeError` str 无 decode | 对本地 EOF 或超长错误的 str 型 `args[0]` 直接调用 `.decode`。 | 先判断 `isinstance(raw, bytes)`，是 bytes 才 decode，否则直接用 str。 |
| `str(e)` 带 `b'...'` 外壳 | 服务器拒绝行以 bytes 作为异常参数，异常字符串化时套了 repr。 | 日志与监控不要直接用 `str(e)` 做匹配，统一从 `args[0]` 规范化出文本。 |
| 超长报 `line too long` | 原始行连 CRLF 超过 2048 字节；CRLF 下正文 2047 字节就已触线。 | 控制服务端或代理单行长度，CRLF 正文按不超过 2046 字节预算。 |
| `quit()` 在假套接字上报错 | 最小 FakeSock 只有 `sendall` 和 `close`，缺少 `shutdown` 方法。 | 替身补齐 `shutdown(self, how)` 记录参数；缺它时收尾阶段抛 `AttributeError`。 |
| 标准输出混入 `*cmd*` 文本 | 实例 `_debugging` 非零：1 会打印发出命令，2 以上还会打印读取行。 | 协议测试固定 `p._debugging = 0`；临时排错时用 `redirect_stdout` 接住。 |
| 多行测试样本的终止点行格式写错 | 样本终止行写成了 `..` 或点后有尾随空格，未匹配精确 `b'.'`。 | 样本终止行严格用 `b'.' + b'\r'`，并加测紧跟一条应答验证剩余字节。 |

## 进阶对照：断流截断、调试打印与 quit 关闭语义

进阶脚本把视角从常规成功路径推向故障中间态和公开方法边界：补齐带 `shutdown` 记录的 FakeSock 后跑通公共 `quit`，并测试纯 LF 行长上限、三档 `_debugging` 标准输出捕获、`..` 行还原后不终止的精确规则，以及无换行 EOF 首行为何会被削掉最后一个字节。

这些用例同样零网络、毫秒级完成，全部通过内存 `redirect_stdout` 接住内部调试打印，不会往进程 stdout 泄漏任何额外字符。

```python
import poplib, io, socket, contextlib

results = []

def run_check(key, fn):
    try:
        fn()
        results.append((key, True, ''))
    except Exception as e:
        results.append((key, False, type(e).__name__ + ': ' + str(e)))

class FakeSock:
    def __init__(self, with_shutdown=True):
        self.sent = bytearray()
        self.closed = False
        self.shutdown_args = []
        self._with_shutdown = with_shutdown
        if not with_shutdown:
            self.shutdown = None
    def sendall(self, b):
        self.sent.extend(b)
    def close(self):
        self.closed = True
    def shutdown(self, how):
        self.shutdown_args.append(how)

class BareSock:
    def __init__(self):
        self.sent = bytearray()
        self.closed = False
    def sendall(self, b):
        self.sent.extend(b)
    def close(self):
        self.closed = True

def make_pop(script_bytes, sock=None):
    p = poplib.POP3.__new__(poplib.POP3)
    p.sock = sock if sock is not None else FakeSock()
    p.file = io.BytesIO(script_bytes)
    p._debugging = 0
    p.encoding = 'utf-8'
    p.host = 'offline.invalid'
    p.port = poplib.POP3_PORT
    return p

def grab_err(fn, exc_type=Exception):
    try:
        fn()
    except exc_type as e:
        return e
    raise AssertionError('expected exception not raised')

def to_text(err):
    raw = err.args[0]
    return raw.decode('utf-8', 'replace') if isinstance(raw, bytes) else str(raw)

def t_arg_type_split():
    e_eof = grab_err(lambda: make_pop(b'')._getline())
    e_long = grab_err(lambda: make_pop(b'a' * 2047 + b'\r\n')._getline())
    e_err = grab_err(lambda: make_pop(b'-ERR denied\r\n')._getresp())
    assert type(e_eof.args[0]) is str and to_text(e_eof) == '-ERR EOF'
    assert type(e_long.args[0]) is str and to_text(e_long) == 'line too long'
    assert type(e_err.args[0]) is bytes and to_text(e_err) == '-ERR denied'
    assert isinstance(e_err.args[0], bytes) and e_err.args[0].startswith(b'-ERR')
    assert not (isinstance(e_eof.args[0], bytes) and e_eof.args[0].startswith(b'-'))
    e_attr = grab_err(lambda: e_eof.args[0].decode('utf-8'), AttributeError)
    assert type(e_attr).__name__ == 'AttributeError'

def t_lf_only_boundary():
    line, o = make_pop(b'b' * 2047 + b'\n')._getline()
    assert len(line) == 2047 and o == 2048
    e = grab_err(lambda: make_pop(b'b' * 2048 + b'\n')._getline())
    assert e.args[0] == 'line too long' and type(e.args[0]) is str

def t_debug_levels():
    p0 = make_pop(b'+OK hi\r\n')
    p0._debugging = 0
    b0 = io.StringIO()
    with contextlib.redirect_stdout(b0):
        p0._putcmd('NOOP')
        p0._getresp()
    assert b0.getvalue() == ''
    p1 = make_pop(b'+OK hi\r\n')
    p1._debugging = 1
    b1 = io.StringIO()
    b1b = io.StringIO()
    with contextlib.redirect_stdout(b1):
        p1._putcmd('NOOP')
    with contextlib.redirect_stdout(b1b):
        p1._getline()
    assert b1.getvalue() == "*cmd* 'NOOP'\n" and b1b.getvalue() == ''
    p2 = make_pop(b'+OK hi\r\n')
    p2._debugging = 2
    b2 = io.StringIO()
    with contextlib.redirect_stdout(b2):
        p2._getline()
    assert b2.getvalue() == "*get* b'+OK hi\\r\\n'\n"

def t_shortcmd_local_encode_fail():
    p = make_pop(b'+OK later\r\n')
    p.encoding = 'ascii'
    e = grab_err(lambda: p._shortcmd('NOOP café'), UnicodeEncodeError)
    assert type(e).__name__ == 'UnicodeEncodeError' and bytes(p.sock.sent) == b''
    assert p.file.read() == b'+OK later\r\n'
    p2 = make_pop(b'+OK bob\r\n')
    assert p2._shortcmd('USER bob') == b'+OK bob' and bytes(p2.sock.sent) == b'USER bob\r\n'

def t_public_user_pass_noop():
    p = make_pop(b'+OK u\r\n+OK p\r\n+OK n\r\n')
    assert p.user('alice') == b'+OK u'
    assert p.pass_('secret') == b'+OK p'
    assert p.noop() == b'+OK n'
    assert bytes(p.sock.sent) == b'USER alice\r\nPASS secret\r\nNOOP\r\n'

def t_longresp_initial_err():
    p = make_pop(b'-ERR no mailbox\r\nSHOULD_STAY\r\n')
    e = grab_err(lambda: p._getlongresp(), poplib.error_proto)
    assert type(e.args[0]) is bytes and e.args[0] == b'-ERR no mailbox'
    assert p.file.read() == b'SHOULD_STAY\r\n' and bytes(p.sock.sent) == b''

def t_longresp_mid_eof():
    p = make_pop(b'+OK partial\r\nline1\r\nline2\r\n')
    e = grab_err(lambda: p._getlongresp(), poplib.error_proto)
    assert type(e.args[0]) is str and e.args[0] == '-ERR EOF' and not isinstance(e, EOFError)
    assert p.file.read() == b''

def t_dot_wire_terminator_vs_stuffed():
    p = make_pop(b'+OK dots\r\n..\r\n....\r\n.\r\nAFTER\r\n')
    lr = p._getlongresp()
    assert lr == (b'+OK dots', [b'.', b'...'], 8)
    assert lr[2] == sum(len(x) + 2 for x in lr[1])
    assert p._getline()[0] == b'AFTER'

def t_no_eol_eof_byte_slice():
    p = make_pop(b'+OK partial-line-no-eol')
    first = p._getline()
    assert first == (b'+OK partial-line-no-eo', 23)
    e = grab_err(lambda: p._getline(), poplib.error_proto)
    assert e.args[0] == '-ERR EOF' and type(e.args[0]) is str

def t_public_quit_full_and_min_sock():
    sk = FakeSock()
    p = make_pop(b'+OK bye\r\n', sock=sk)
    fl = p.file
    ret = p.quit()
    assert ret == b'+OK bye' and bytes(sk.sent) == b'QUIT\r\n'
    assert sk.closed is True and fl.closed is True
    assert sk.shutdown_args == [socket.SHUT_RDWR] and socket.SHUT_RDWR == 2
    assert p.sock is None and p.file is None
    bare = BareSock()
    p2 = make_pop(b'+OK bye\r\n', sock=bare)
    e = grab_err(lambda: p2.quit(), AttributeError)
    assert type(e).__name__ == 'AttributeError'

for k, fn in [
    ('err_arg_str_bytes_normalizer_ok', t_arg_type_split),
    ('lf_only_2048_boundary_ok', t_lf_only_boundary),
    ('debug_flag_stdout_levels_ok', t_debug_levels),
    ('shortcmd_encode_fail_unsent_ok', t_shortcmd_local_encode_fail),
    ('public_user_pass_noop_bytes_ok', t_public_user_pass_noop),
    ('longresp_init_err_keeps_stream', t_longresp_initial_err),
    ('longresp_mid_eof_str_err_ok', t_longresp_mid_eof),
    ('dot_wire_terminator_unescape_ok', t_dot_wire_terminator_vs_stuffed),
    ('eof_no_eol_last_byte_sliced_ok', t_no_eol_eof_byte_slice),
    ('public_quit_shutdown_lifecycle_ok', t_public_quit_full_and_min_sock),
]:
    run_check(k, fn)

bad = [(k, m) for k, ok, m in results if not ok]
if bad or len(results) != 10:
    import sys
    for k, m in bad:
        print(k + ' FAILED: ' + m, file=sys.stderr)
    raise SystemExit(1)
for k, _, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
err_arg_str_bytes_normalizer_ok=true
lf_only_2048_boundary_ok=true
debug_flag_stdout_levels_ok=true
shortcmd_encode_fail_unsent_ok=true
public_user_pass_noop_bytes_ok=true
longresp_init_err_keeps_stream=true
longresp_mid_eof_str_err_ok=true
dot_wire_terminator_unescape_ok=true
eof_no_eol_last_byte_sliced_ok=true
public_quit_shutdown_lifecycle_ok=true
```

第一项 `err_arg_str_bytes_normalizer_ok=true` 把 `.args[0]` 类型分裂落到了可执行的规范化函数上：本地 EOF 的 `-ERR EOF` 与超长 `line too long` 都是 str，而服务器 `-ERR denied` 是 bytes，前两者 `isinstance(raw, bytes)` 为假、后者为真且可用 `startswith(b'-')` 判定为服务器线路拒绝。脚本还专门验证了直接对 EOF 的 str 参数调 `.decode('utf-8')` 会抛 `AttributeError`（类型名精确核对），而统一走「bytes 先 decode、非 bytes 转 str」的转换函数后四种错误都能得到干净文本。写监控系统告警聚合时，这个规范化层应当放在最外层，否则一半告警在格式化阶段就会二次崩溃。

`lf_only_2048_boundary_ok=true` 补齐了非 CRLF 服务器的行长边界：当换行只有 1 字节 LF 时，2047 字节内容加 1 字节换行正好凑满原始 2048 字节，`_getline` 正常返回 2047 字节内容且 octets 为 2048；再多 1 字节内容凑成 2049 原始字节就被 `line too long` 拒绝。对比 CRLF 下内容上限 2046 字节，可以得出通用公式：净内容最大长度等于 `_MAXLINE` 减去实际行尾字节宽度。若上游网关会在 CRLF 与 LF 之间做规范化，同一份报文能否通过行长检查也会随之改变。

调试位行为由 `debug_flag_stdout_levels_ok=true` 精确钉住，这里纠正一个常见印象：`poplib` 并不是所有打印都看同一个阈值。实测 `_debugging = 0` 时 `_putcmd` 与 `_getresp` 在 `redirect_stdout` 里捕获到的字符串是空串；`_debugging = 1` 时 `_putcmd('NOOP')` 往 stdout 打印精确的一行 `"*cmd* 'NOOP'\n"`，而紧接着 `_getline` 捕获到的长度仍是 0，说明读行打印不受级别 1 触发；把 `_debugging` 调到 2 再读 `+OK hi` 行时，捕获到精确文本 `"*get* b'+OK hi\r\n'\n"`，即以 `*get*` 开头并附带原始 bytes 的 repr。所以只开级别 1 排查「服务器回了什么」会以为服务器没回数据，其实它只是没打印读行；而在把 stdout 当结构化输出通道的工具里开调试位又会直接污染管道协议，这两类坑互为镜像。

接下来三项把发送时机与状态一致性串成对照矩阵。`shortcmd_encode_fail_unsent_ok=true` 证明 `_shortcmd` 在本地编码失败时不仅 `sock.sent` 仍是空 bytes，连输入流里的应答样本都一个字节没读走（`p.file.read()` 原样读回完整 `+OK later` 行），属于「发送前失败、远端状态未改变」。`public_user_pass_noop_bytes_ok=true` 则验证公开方法 `user('alice')`、`pass_('secret')`、`noop()` 确实只是 `_shortcmd` 的薄封装：依次返回三行 `+OK` bytes，底层发出的字节流精确拼接为 `b'USER alice\r\nPASS secret\r\nNOOP\r\n'`。值得注意的是 `pass_` 底层就是明文发送 `PASS` 命令字节，POP3 在 110 端口没有传输加密时凭据会明文出现在线路上，生产环境若处理真实密码应走 TLS 通道，本篇离线测试只断言协议字节拼装本身。

多行响应的两类中途失败结果差异很大。`longresp_init_err_keeps_stream=true` 表明输入 `-ERR no mailbox` 紧跟一行后续数据时，`_getlongresp` 在开头 `_getresp()` 阶段就立即抛 bytes 型 `error_proto`，根本没进数据行循环，随后读取 `p.file.read()` 得到的正是分毫不差的 `b'SHOULD_STAY\r\n'`，同时发送缓冲为空。相反，`longresp_mid_eof_str_err_ok=true` 模拟首行 `+OK` 已成功、数据行收到两行后流提前结束时，循环里的下一次 `_getline` 触发 `error_proto` 且 `args[0]` 是 str 型 `-ERR EOF`。关键工程结论是 `_getlongresp` 属于「攒满整批再一次返回」的全量收集实现，不是逐行 yield 的生成器：一旦中途异常，函数不会返回半截元组，已经读进局部列表的数据行全部拿不到，而且流位置已经向后推进，外层想重试也没有干净的断点。做超大邮箱列表抓取时，要么保证连接稳定，要么控制单批规模。

点透明性的判定顺序由 `dot_wire_terminator_unescape_ok=true` 给出了非常漂亮的一锤定音证据。输入首行 `+OK dots` 后放 `b'..\r\n'`、`b'....\r\n'`、终止行 `b'.\r\n'` 和 `AFTER` 行，结果数据列表精确是 `[b'.', b'...']` 而不是遇到还原后的单点就提前退出。这说明循环判断终止时比对的是**剥完 EOL 但尚未去掉转义点的线上原始行**：线上恰好一个点的行才是结束标志，线上两个点的行还原成正文里的一个单点字符并正常收进列表。对应的 octets 为 8：第一行还原后 `b'.'` 长 1 加 CRLF 2 得 3，第二行还原后 `b'...'` 长 3 加 CRLF 2 得 5，合计 8，再次满足「还原后各行长度加 2 字节行尾之和」公式。测试结束后紧接着读到的下一行是 `AFTER`，终止边界严丝合缝。

最后两项揭示了底层读行兜底逻辑与关闭语义。`eof_no_eol_last_byte_sliced_ok=true` 的结果最值得警惕：输入流里只有 `b'+OK partial-line-no-eol'`（共 23 字节、末尾无 CRLF 也无 LF）时，第一次 `_getline` **不抛错**，而是返回 `(b'+OK partial-line-no-eo', 23)`，末尾字母 `l` 被悄悄削掉，octets 却是完整的 23；第二次再调 `_getline` 因为读到空字节才抛 str 型 `-ERR EOF`。原因是 `_getline` 第三个兜底分支直接执行 `line[:-1]`，它默认「只要读到了非空字节且不以 CRLF 结尾、也不以 CR 开头，那最后一个字节就一定是 LF 换行符」，对半包尾行不做判断。服务端若被截断在半行处，客户端会拿到一条内容残缺但看似正常的响应行；防御办法是测试样本和线上抓包都检查完整性，或在上层严格校验协议应答格式。

`public_quit_shutdown_lifecycle_ok=true` 把公共 `quit` 在假套接字上的完整收尾动作闭环核实了：补齐 `shutdown(self, how)` 方法后，`p.quit()` 返回 `b'+OK bye'`，发送缓冲精确为 `b'QUIT\r\n'`，底层 socket 的 `close` 与 file 流的 `close` 都被执行且关闭标志为真，`shutdown` 收到的参数恰好是 `socket.SHUT_RDWR`（整数值 2），随后实例上的 `p.sock` 和 `p.file` 两个属性都被置为 `None`。因此如果你在 `quit()` 之后再去访问 `p.sock.sent` 会撞上 `NoneType` 没有该属性的错误，正确做法是像本测试一样提前用局部变量保存替身引用。同时脚本再次确认只实现 `sendall` 和 `close` 的极简 BareSock 在 `quit` 收尾时确实因缺 `shutdown` 抛 `AttributeError`。这个实测提醒所有给 `poplib` 写 mock 的人：替身接口集合必须覆盖到关闭路径上的 `sendall`、`shutdown`、`close` 三个方法，而不能只实现发包方法。

## 注意事项与适用边界

- 下划线方法属于模块内部实现接口，单测能精确锁定协议算法，但跨 Python 大版本升级时应同时跑公开 user、pass_、noop、quit 的字节回放断言以防签名微调。
- `octets` 在 CRLF 下等于各行还原后字节数加 2 的总和，不是不含换行的净正文长度；若服务器发 LF 换行，每行差值会变成 1，做长度校验必须先明确换行类型。
- 对 `poplib.error_proto` 统一按 `e.args[0]` 的 `isinstance(raw, bytes)` 分流处理；直接用 `str(e)` 匹配 `-ERR` 前缀会漏掉带 bytes 的 repr 外壳形式。
- 公共 `quit()` 在关闭 socket 前还会调用 `shutdown` 并把 `p.sock` 与 `p.file` 置为 `None`，假套接字测试须在调用前保存引用并给替身补齐 `shutdown` 方法。

