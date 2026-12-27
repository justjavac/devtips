---
title: smtplib 能力字典与 sendmail 拒收语义实测
slug: python-smtplib-esmtp-features-recipients-refused
summary: smtplib 扩展字典值是字符串且裸扩展为空串，部分拒收返回字典，全拒才抛异常。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-10'
publishedAt: '2026-09-10'
tags:
- python
- smtplib
- smtp
- esmtp
---

在 Python 3.13 里用 smtplib 对接 SMTP 服务器时，这篇文章实测 ESMTP 能力字典结构、sendmail 对收件人拒收的分级处理、EHLO 回退 HELO 以及连接断开异常的真实边界。

很多发送脚本只写了 try/except 包住 sendmail，以为只要没抛异常邮件就发出去了，或者拿返回值的真值性去判断 esmtp_features 里有没有某个扩展。本机用只绑定 127.0.0.1 随机端口的假 SMTP 服务端逐字节对话后确认：服务器广告了裸扩展 SMTPUTF8 时，字典里对应值是空字符串，用真值判断反而得到未支持；而部分收件人被 550 拒绝时 sendmail 正常返回非空字典并把邮件正文投递给被接受的地址，全程不抛任何异常。

会话收尾与失败路径也有明确的协议动作。显式调用过 ehlo 或 helo 后，sendmail 不会重复打招呼；EHLO 收到 502 时会自动补发 HELO 并把 esmtp_features 保持为空字典。所有收件人都被拒时，客户端先发 RSET 复位信封再抛 SMTPRecipientsRefused，连接套接字此时仍然存活，可以在 with 块内捕获异常后继续由上下文管理器发出 QUIT。

文中所有对话都在本机回环完成，客户端固定 local_hostname 为 dt-client.test，虚构地址只用 example.com，服务端按 CRLF 切行、DATA 阶段读到结束标记为止并记录收到的命令动词序列。基础脚本验证能力字典、部分拒收与 EHLO 回退，进阶脚本深入异常继承关系、RSET 与 RSET 后存活连接、底层 mail 方法不抛异常以及 QUIT 阶段断连时 with 块的退出行为，方便直接迁移到投递重试与退信统计代码中。

## 操作与核心参数

下面代码内嵌一个只监听 127.0.0.1 端口 0 的单会话假 SMTP 服务端线程，客户端通过 smtplib.SMTP 连回环完成一次完整对话。假服务端对 EHLO 回复四行 250 多行响应（含 SIZE、8BITMIME、裸 SMTPUTF8），对 ok@example.com 回 250，其余 RCPT 一律回 550，并在 DATA 阶段收下正文记录长度。

阅读输出时重点看五行：第一行确认 ehlo 返回二元组的第二项是 bytes 且 size 值是字符串；第二行对照裸扩展空串真值与 has_extn 的区别；第三行展示部分拒收返回字典的键和错误码；第四、五行核对服务端实际看到的协议动词序列（含一次 EHLO、两次 RCPT、一次 DATA 和一次 QUIT）以及 quit 后 sock 变为 None。

```python
import socket, smtplib, threading
def serve_one(ls):
    conn, _ = ls.accept(); conn.settimeout(5)
    buf, verbs, bodies = b'', [], []
    conn.sendall(b'220 dt.test ESMTP ready\r\n')
    try:
        while True:
            i = buf.find(b'\r\n')
            if i < 0:
                d = conn.recv(4096)
                if not d: break
                buf += d; continue
            line, buf = buf[:i], buf[i + 2:]
            verb = line.split(b' ', 1)[0].decode().upper(); verbs.append(verb)
            if verb == 'EHLO':
                conn.sendall(b'250-dt.test\r\n250-SIZE 10485760\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n')
            elif verb == 'MAIL':
                conn.sendall(b'250 2.1.0 Ok\r\n')
            elif verb == 'RCPT':
                ok = b'ok@example.com' in line
                conn.sendall(b'250 2.1.1 Ok\r\n' if ok else b'550 5.1.1 No such user here\r\n')
            elif verb == 'DATA':
                conn.sendall(b'354 Go ahead\r\n')
                while b'\r\n.\r\n' not in buf:
                    buf += conn.recv(4096)
                pos = buf.find(b'\r\n.\r\n')
                bodies.append(buf[:pos]); buf = buf[pos + 5:]
                conn.sendall(b'250 2.0.0 Queued\r\n')
            elif verb == 'QUIT':
                conn.sendall(b'221 2.0.0 Bye\r\n'); break
    finally:
        conn.close()
    return verbs, bodies

ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
ls.bind(('127.0.0.1', 0)); ls.listen(1); ls.settimeout(5)
box = {}
t = threading.Thread(target=lambda: box.update(r=serve_one(ls)), daemon=True)
t.start()
s = smtplib.SMTP('127.0.0.1', ls.getsockname()[1], local_hostname='dt-client.test', timeout=5)
code, msg = s.ehlo(); f = s.esmtp_features
print(f'ehlo={code} msg_type={type(msg).__name__} keys={sorted(f)} size={f["size"]}')
print(f'bare={f["smtputf8"]!r} bool_bare={bool(f["smtputf8"])} has_smtputf8={s.has_extn("smtputf8")} starttls={s.has_extn("starttls")}')
refused = s.sendmail('from@example.com', ['ok@example.com', 'bad@example.com'], 'Subject: Demo\r\n\r\nhi\r\n')
print(f'refused_keys={sorted(refused)} code={refused["bad@example.com"][0]} types={type(refused["bad@example.com"][0]).__name__}/{type(refused["bad@example.com"][1]).__name__}')
qc = s.quit(); ls.close(); t.join(timeout=5)
verbs, bodies = box['r']
print(f'verbs={verbs} data_len={len(bodies)}')
print(f'quit_code={qc[0]} sock_none={s.sock is None} done={not t.is_alive()}')
```

| 本机实测行为与边界 | 作用与默认值 | 本机实测行为与边界 |
|---|---|---|
| s.ehlo()（发起 EHLO 协商） | 发送 EHLO 并协商 ESMTP 能力，返回二元组 | 返回状态 250 与字节串消息的二元组，消息为多行去前缀后用换行拼接的字节内容 |
| s.esmtp_features（能力字典） | EHLO 成功后解析出的扩展字典，键名统一转为小写 | size 的值是字符串 10485760，裸扩展 smtputf8 的值是空字符串而非布尔值 |
| s.has_extn(name)（能力查询） | 按扩展名判断服务端是否广告该能力，函数内部忽略大小写 | 传入大写 SIZE 返回 True，未广告的 starttls 返回 False，最适合裸扩展判断 |
| s.sendmail()（高层投递方法） | 执行信封 MAIL、逐个 RCPT 与 DATA 投递并返回被拒字典 | 全部被接收返回空字典而非 None；部分被拒返回被拒字典且正文照样投递给成功地址 |
| s.helo()（HELO 协议降级方法） | 降级为传统非 ESMTP 的 HELO 打招呼命令 | EHLO 回 502 时 sendmail 自动调用它；显式调过 helo 后 sendmail 不再重复发 EHLO |
| s.quit()（主动退出 SMTP 会话方法） | 发送 QUIT 命令并关闭底层套接字，返回状态二元组 | 返回状态码 221 与字节消息元组，调用后套接字属性变为 None 不能直接复用 |
| s.mail(from_addr)（底层命令） | 只发送单条底层 MAIL FROM 命令并原样返回响应元组 | 服务端回 550 时返回状态与字节消息元组而不抛异常，当前连接继续保持打开 |
| with smtplib.SMTP 上下文管理器语法 | 上下文管理器包裹会话，退出时尝试发送 QUIT 并关闭连接 | 块内捕获业务异常后正常退出会发 QUIT；QUIT 阶段断连异常被吞掉并关闭套接字 |

## 批量投递中按拒收字典统计退信与重连

假设你在一个内部通知服务里向一批内部域或合作方地址投递纯文本通知，传输层选 smtplib。最常见的事故写法是用 with smtplib.SMTP(...) as s 包住 sendmail，外面只写一个 except smtplib.SMTPException 记日志：一旦某批名单里十个地址有九个被接收、一个被 550 拒绝，sendmail 根本不会进入 except，投递函数正常返回字典，上层逻辑把这一批全部标记为发送成功，唯一的失败地址就这么悄悄丢了。反过来，如果服务端广告了 SIZE 扩展，你还想自己控制附件或正文体积上限，直接拿 esmtp_features 里的 size 值和字节数比较也会因 str 与 int 比较抛 TypeError。

按本篇实测结论改造投递函数时，可以分四步做。先建立连接并用固定或配置明确的 local_hostname 发 EHLO；读取 esmtp_features 时只用 has_extn 或 in 判断能力有无，需要尺寸上限时对 size 键对应的字符串做 int 转换并自行处理格式异常，裸扩展如 smtputf8 绝不能写成 if features 值判断。接着把 sendmail 的返回值赋给变量 refused，只要 refused 非空就把字典里每个地址及其 (错误码, 字节消息) 记入逐地址投递结果表，空字典才代表本批所有收件人都被接收。只有全部被拒时才会进入 SMTPRecipientsRefused 分支，此时用异常对象的 recipients 字典同样能拿到逐地址明细。

重连与降级策略要和异常类型一一对应。遇到 SMTPSenderRefused 说明发件人地址本身被服务端拒绝且 sendmail 已发 RSET，当前 TCP 连接还活着，换发件人可在新事务前直接复用或主动重建连接；遇到 SMTPServerDisconnected 说明连接层断开，套接字已经被库关闭，不要再对它调用 quit 或重试同一对象，必须新建 SMTP 实例重连。EHLO 502 的场景由库自动回退 HELO，但回退后 esmtp_features 为空，像 SIZE 这类 ESMTP 扩展参数不会再随 sendmail 自动附加，因此依赖扩展能力的功能要检查 s.esmtp_features 或 s.has_extn 后再启用。联调与回归测试不必占用真实邮件服务器，更不该往外部域名发测试邮件。像本文脚本与核心代码一样，在本机起一个只监听 127.0.0.1 端口 0 的 TCP 服务端线程，所有 socket 设超时，按 CRLF 解析行缓冲，DATA 阶段读到 CRLF 点 CRLF 结束标记后回 250，就能零外网、确定性地复现部分拒收、全拒、EHLO 502、MAIL 阶段直接断连和 QUIT 阶段断连五类场景，断言只比对固定命令序列、状态码整数、字典键集合与布尔值，不打印随机端口号也能逐字节稳定复跑。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import re
import socket
import smtplib
import sys
import threading


class FakeSMTP:
    def __init__(self, rcpt_codes=None, ehlo_502=False):
        self.rcpt_codes = rcpt_codes or {}
        self.ehlo_502 = ehlo_502
        self.verbs = []
        self.mail_lines = []
        self.data_bodies = []
        self.errs = []
        self.ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.ls.bind(('127.0.0.1', 0))
        self.ls.listen(4)
        self.ls.settimeout(5)
        self.port = self.ls.getsockname()[1]
        self.t = threading.Thread(target=self._serve, daemon=True)

    def start(self):
        self.t.start()

    def stop(self):
        try:
            self.ls.close()
        except OSError:
            pass
        self.t.join(timeout=6)

    def _serve(self):
        conn = None
        try:
            conn, _addr = self.ls.accept()
            conn.settimeout(5)
            self._session(conn)
        except Exception as e:
            self.errs.append(type(e).__name__)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except OSError:
                    pass

    def _session(self, conn):
        conn.sendall(b'220 dt.test ESMTP Fake ready\r\n')
        buf = b''
        while True:
            idx = buf.find(b'\r\n')
            if idx < 0:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                buf += chunk
                continue
            line, buf = buf[:idx], buf[idx + 2:]
            if not line:
                return
            verb = line.split(b' ', 1)[0].decode('ascii', 'replace').upper()
            self.verbs.append(verb)
            if verb == 'EHLO':
                if self.ehlo_502:
                    conn.sendall(b'502 5.5.1 EHLO not implemented\r\n')
                else:
                    conn.sendall(b'250-dt.test\r\n250-SIZE 10485760\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n')
            elif verb == 'HELO':
                conn.sendall(b'250 dt.test\r\n')
            elif verb == 'MAIL':
                self.mail_lines.append(line)
                conn.sendall(b'250 2.1.0 Ok\r\n')
            elif verb == 'RCPT':
                addr = ''
                if b'<' in line and b'>' in line:
                    addr = line.split(b'<', 1)[1].split(b'>', 1)[0].decode('ascii', 'replace')
                code = self.rcpt_codes.get(addr, 250)
                if code == 550:
                    conn.sendall(b'550 5.1.1 No such user here\r\n')
                else:
                    conn.sendall(b'250 2.1.1 Ok\r\n')
            elif verb == 'DATA':
                conn.sendall(b'354 End data with CRLF.CRLF\r\n')
                while True:
                    end_idx = buf.find(b'\r\n.\r\n')
                    if end_idx >= 0:
                        self.data_bodies.append(buf[:end_idx])
                        buf = buf[end_idx + 5:]
                        break
                    chunk = conn.recv(4096)
                    if not chunk:
                        return
                    buf += chunk
                conn.sendall(b'250 2.0.0 Ok: queued\r\n')
            elif verb == 'RSET':
                conn.sendall(b'250 2.0.0 Reset\r\n')
            elif verb == 'QUIT':
                conn.sendall(b'221 2.0.0 Bye\r\n')
                return
            else:
                conn.sendall(b'250 Ok\r\n')


def make_client(port):
    return smtplib.SMTP('127.0.0.1', port, local_hostname='dt-client.test', timeout=5)


def run_session(fn, **kw):
    fs = FakeSMTP(**kw)
    fs.start()
    res = False
    try:
        res = bool(fn(fs))
    except Exception:
        res = False
    finally:
        fs.stop()
    return res and fs.errs == [] and not fs.t.is_alive()


def check_ehlo_tuple_code_bytes():
    def body(fs):
        s = make_client(fs.port)
        try:
            r = s.ehlo()
        finally:
            s.close()
        code, msg = r
        return (isinstance(r, tuple) and len(r) == 2 and type(code) is int and code == 250
                and isinstance(msg, bytes) and msg == b'dt.test\nSIZE 10485760\n8BITMIME\nSMTPUTF8'
                and s.ehlo_resp == msg)
    return run_session(body)


def check_esmtp_keys_lowercase_str_values():
    def body(fs):
        with make_client(fs.port) as s:
            s.ehlo()
            keys = sorted(s.esmtp_features.keys())
            sz = s.esmtp_features.get('size')
            return (keys == ['8bitmime', 'size', 'smtputf8'] and all(k == k.lower() for k in keys)
                    and type(sz) is str and sz == '10485760' and int(sz) == 10485760)
    return run_session(body)


def check_bare_extn_value_empty_str():
    def body(fs):
        with make_client(fs.port) as s:
            s.ehlo()
            val = s.esmtp_features['smtputf8']
            return (val == '' and type(val) is str and bool(val) is False
                    and ('smtputf8' in s.esmtp_features) and s.has_extn('smtputf8') is True)
    return run_session(body)


def check_has_extn_case_and_missing():
    def body(fs):
        with make_client(fs.port) as s:
            s.ehlo()
            return (s.has_extn('SIZE') is True and s.has_extn('size') is True
                    and s.has_extn('8bitmime') is True and s.has_extn('starttls') is False
                    and s.has_extn('smtputf8') is True)
    return run_session(body)


def check_partial_refusal_returns_dict():
    def body(fs):
        with make_client(fs.port) as s:
            r = s.sendmail('from@example.com', ['ok@example.com', 'bad@example.com'],
                           'Subject: Partial\r\n\r\npartial-body-marker\r\n')
            return (type(r) is dict and sorted(r.keys()) == ['bad@example.com']
                    and r['bad@example.com'][0] == 550 and type(r['bad@example.com'][0]) is int
                    and isinstance(r['bad@example.com'][1], bytes)
                    and len(fs.data_bodies) == 1
                    and b'Subject: Partial' in fs.data_bodies[0]
                    and b'partial-body-marker' in fs.data_bodies[0]
                    and fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'RCPT', 'DATA'])
    return run_session(body, rcpt_codes={'bad@example.com': 550})


def check_all_accepted_returns_empty_dict():
    def body(fs):
        with make_client(fs.port) as s:
            r = s.sendmail('from@example.com', ['ok@example.com'], 'Subject: All\r\n\r\nbody\r\n')
            return (r == {} and type(r) is dict and r is not None
                    and fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'DATA']
                    and len(fs.data_bodies) == 1)
    return run_session(body)


def check_explicit_ehlo_no_re_ehlo():
    def body(fs):
        with make_client(fs.port) as s:
            s.ehlo()
            s.sendmail('from@example.com', ['ok@example.com'], 'Subject: OneEhlo\r\n\r\nb\r\n')
            return fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'DATA'] and fs.verbs.count('EHLO') == 1
    return run_session(body)


def check_size_option_auto_added():
    msg = 'Subject: Size\r\n\r\nbody\r\n'

    def body(fs):
        with make_client(fs.port) as s:
            r = s.sendmail('from@example.com', ['ok@example.com'], msg)
            m = re.search(rb'size=(\d+)', fs.mail_lines[0].lower()) if fs.mail_lines else None
            return r == {} and m is not None and int(m.group(1)) == len(msg.encode('ascii'))
    return run_session(body)


def check_quit_closes_socket_221():
    def body(fs):
        s = make_client(fs.port)
        try:
            s.ehlo()
            r = s.quit()
            after = s.sock
        finally:
            s.close()
        return (type(r) is tuple and r[0] == 221 and type(r[0]) is int and isinstance(r[1], bytes)
                and after is None and fs.verbs == ['EHLO', 'QUIT'])
    return run_session(body)


def check_ehlo_502_fallback_helo():
    def body(fs):
        with make_client(fs.port) as s:
            r = s.sendmail('from@example.com', ['ok@example.com'], 'Subject: H\r\n\r\nb\r\n')
            return (r == {} and fs.verbs == ['EHLO', 'HELO', 'MAIL', 'RCPT', 'DATA']
                    and s.helo_resp == b'dt.test'
                    and s.ehlo_resp == b'5.5.1 EHLO not implemented'
                    and s.esmtp_features == {} and s.has_extn('size') is False
                    and len(fs.data_bodies) == 1)
    return run_session(body, ehlo_502=True)


CHECKS = [
    ('ehlo_tuple_code_bytes', check_ehlo_tuple_code_bytes),
    ('esmtp_keys_lowercase_str_values', check_esmtp_keys_lowercase_str_values),
    ('bare_extn_value_empty_str', check_bare_extn_value_empty_str),
    ('has_extn_case_and_missing', check_has_extn_case_and_missing),
    ('partial_refusal_returns_dict', check_partial_refusal_returns_dict),
    ('all_accepted_returns_empty_dict', check_all_accepted_returns_empty_dict),
    ('explicit_ehlo_no_re_ehlo', check_explicit_ehlo_no_re_ehlo),
    ('size_option_auto_added', check_size_option_auto_added),
    ('quit_closes_socket_221', check_quit_closes_socket_221),
    ('ehlo_502_fallback_helo', check_ehlo_502_fallback_helo),
]


def main():
    results = []
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
    if not (len(results) == 10 and all(v is True for _, v in results)):
        sys.stderr.write('failed: ' + ','.join(k for k, v in results if not v) + '\n')
        sys.exit(1)
    for k, _v in results:
        print(f'{k}=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ehlo_tuple_code_bytes=true
esmtp_keys_lowercase_str_values=true
bare_extn_value_empty_str=true
has_extn_case_and_missing=true
partial_refusal_returns_dict=true
all_accepted_returns_empty_dict=true
explicit_ehlo_no_re_ehlo=true
size_option_auto_added=true
quit_closes_socket_221=true
ehlo_502_fallback_helo=true
```

![smtplib 能力字典与 sendmail 拒收语义实测 终端实测输出截图](/images/python-smtplib-esmtp-features-recipients-refused-output.png)

先看能力协商三条断言输出。`ehlo_tuple_code_bytes=true` 对应的是 s.ehlo 的返回值：它是一个二元 tuple，首元素是整数 250，次元素是 bytes 类型，而且值并不是带着 250 连字符前缀的原始多行文本，而是库把多行响应的状态行前缀剥掉后用换行符拼接好的字节内容 b'dt.test\nSIZE 10485760\n8BITMIME\nSMTPUTF8'，同时赋给了 s.ehlo_resp。这一点解释了为什么把 ehlo 返回值直接当字符串 decode 前必须先确认它是 bytes：在 Python 3 里它是字节串而不是 str，直接和 str 比较会恒为 False。紧接着 `esmtp_keys_lowercase_str_values=true` 验证了字典解析规则：服务端广告的 SIZE、8BITMIME、SMTPUTF8 在字典里的键统一转成小写，排序后精确为 8bitmime、size、smtputf8 三个键；而 size 键对应的值是字符串 '10485760' 而不是整数，需要数值上限判断时必须自己调用 int 转换并处理异常输入。

裸扩展与 has_extn 的两条结果纠正了一个高频误判。`bare_extn_value_empty_str=true` 显示无参数的裸扩展 SMTPUTF8 在 esmtp_features 里的值是空字符串 ''，空串在 Python 里布尔值为 False，但 'smtputf8' in 字典为 True 且 s.has_extn('smtputf8') 为 True。也就是说，写 if s.esmtp_features.get('smtputf8'): 会把明明支持 SMTPUTF8 的服务器判成不支持；判断能力有无永远用 has_extn 或键存在性，只有带参数扩展才继续读取非空值。`has_extn_case_and_missing=true` 进一步说明 has_extn 内部对传入名称做大小写归一：传 'SIZE' 大写和 'size' 小写都返回 True，8bitmime 返回 True，而假服务端没有广告的 starttls 返回 False。这与真实外网邮件服务器即便支持 STARTTLS 也必须先确认再 starttls 的安全顺序相呼应：未协商出能力前不要盲发扩展命令。

投递结果部分重点对照返回类型而非只看异常。`partial_refusal_returns_dict=true` 的输入里两个收件人中 ok@example.com 得 250、bad@example.com 得 550，结果是 sendmail 正常返回，类型精确为 dict，排序后的键只有 bad@example.com，对应值是 (550, 字节消息) 二元组，错误码是 int，消息是 bytes。更关键的是假服务端侧记录：DATA 命令确实出现且只出现一次，收到的正文字节里同时包含 Subject 行和正文标记，说明被拒的地址没有阻断给其余被接受地址的投递。若代码只写 try 包住 sendmail 再 except SMTPException 记日志，这次部分失败会被完全吞掉，必须把返回值接住并遍历键。相对地，`all_accepted_returns_empty_dict=true` 表明全部收件人被 250 接收时 sendmail 返回的是空字典 {}，既不是 None 也不是 False 以外的其它哨兵，所以用 len(refused) == 0 或 if not refused: 判断全部成功是成立的，但判断返回类型时要知道它是 dict。

会话状态与握手顺序由后四条断言固定下来。`explicit_ehlo_no_re_ehlo=true` 先手动调用 s.ehlo 再 sendmail，服务端收到的动词序列精确是 EHLO、MAIL、RCPT、DATA 四个，EHLO 只出现一次，证明 sendmail 开头的 ehlo_or_helo_if_needed 检测到已有响应后不会重复发 EHLO。`size_option_auto_added=true` 展示当服务端广告了 size 扩展时，sendmail 会自动在 MAIL FROM 命令参数里附加 size=字节数，正则解析 MAIL 行拿到的数字与传入 ASCII 字符串编码后的字节长度完全一致——也就是说 MESSAGE 大小参数不需要手工拼 mail_options 也会自动带上，前提是你没有改掉库的自动协商流程。随后 `quit_closes_socket_221=true` 实测显式 quit 返回状态码 221 的字节元组且 s.sock 立刻变成 None，TCP 套接字已关闭，之后想再发信必须重新实例化 SMTP 对象。最后 `ehlo_502_fallback_helo=true` 覆盖降级路径：服务端对 EHLO 回 502 时，未预先调 ehlo 的 sendmail 自动改发 HELO，动词序列精确为 EHLO、HELO、MAIL、RCPT、DATA，投递照常成功并返回空字典；此时 s.helo_resp 为 b'dt.test' 非 None，s.ehlo_resp 保留了 502 的错误正文 b'5.5.1 EHLO not implemented' 便于事后诊断，而 esmtp_features 保持空字典、has_extn('size') 为 False。

## 常见报错与排查对照

下面按「现象 / 报错信息、常见原因、处理方法」三列汇总 SMTP 客户端在能力判断、拒收处理与断连时最容易踩中的故障及对应排查动作。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 裸扩展被真值判断误判为不支持功能 | 直接用 esmtp_features 字典值的真值性判断 SMTPUTF8 这类无参数扩展 | 改用 has_extn 或键成员判断存在性，只在带参数时才读字典值 |
| 部分地址退信却标记整批投递成功 | 以为 sendmail 遇到 550 收件人一定抛异常，忽略了返回的非空 dict | 接住 sendmail 返回字典并逐地址记录失败码，非空即统计失败地址 |
| 异常类型收窄导致漏捕全拒收件人异常 | 只 except SMTPResponseException，而全拒异常不继承该子类 | 单独捕获 SMTPRecipientsRefused 并读取其 recipients 字典 |
| 访问不存在的 smtp_code 报属性错 | 对 SMTPRecipientsRefused 访问 smtp_code，它只有 recipients 属性 | 逐地址从 recipients 字典值元组的第 0 项取整数错误码 |
| 低层 mail 返回 550 却未进异常分支 | 直接调用底层 s.mail 而非 sendmail，底层只返回状态元组 | 底层调用检查返回元组首元素是否 250，高层投递用 sendmail 捕获 SMTPSenderRefused |
| 断连后继续对旧连接调用 quit 报错 | SMTPServerDisconnected 后套接字已被库关闭，s.sock 已是 None | 捕获 SMTPServerDisconnected 后直接新建 SMTP 连接重试，不复用旧实例 |
| 测试服务端超时挂起或 stderr 污染 | 假服务端缓冲初始化成 str、未设 socket 超时或线程未 join | 缓冲用 bytes、所有 socket settimeout、线程 daemon 并限时 join 后断言已退出 |

## 拒收分级异常树、RSET 时机与断连清理边界

进阶脚本在保持纯回环假服务端的前提下，专门验证收件人全部被拒、发件人被拒、对端静默断连和 QUIT 阶段断开这四类失败路径的异常继承关系、RSET 自动复位、套接字存活状态以及上下文管理器退出时的真实动作。

```python
import socket
import smtplib
import sys
import threading


class FakeSMTP:
    def __init__(self, rcpt_codes=None, mail_status=250, drop_on_mail=False, drop_on_quit=False):
        self.rcpt_codes = rcpt_codes or {}
        self.mail_status = mail_status
        self.drop_on_mail = drop_on_mail
        self.drop_on_quit = drop_on_quit
        self.verbs = []
        self.data_bodies = []
        self.errs = []
        self.ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.ls.bind(('127.0.0.1', 0))
        self.ls.listen(4)
        self.ls.settimeout(5)
        self.port = self.ls.getsockname()[1]
        self.t = threading.Thread(target=self._serve, daemon=True)

    def start(self):
        self.t.start()

    def stop(self):
        try:
            self.ls.close()
        except OSError:
            pass
        self.t.join(timeout=6)

    def _serve(self):
        conn = None
        try:
            conn, _addr = self.ls.accept()
            conn.settimeout(5)
            self._session(conn)
        except Exception as e:
            self.errs.append(type(e).__name__)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except OSError:
                    pass

    def _session(self, conn):
        conn.sendall(b'220 dt.test ESMTP Fake ready\r\n')
        buf = b''
        while True:
            idx = buf.find(b'\r\n')
            if idx < 0:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                buf += chunk
                continue
            line, buf = buf[:idx], buf[idx + 2:]
            if not line:
                return
            verb = line.split(b' ', 1)[0].decode('ascii', 'replace').upper()
            self.verbs.append(verb)
            if verb == 'EHLO':
                conn.sendall(b'250-dt.test\r\n250-SIZE 10485760\r\n250 8BITMIME\r\n')
            elif verb == 'HELO':
                conn.sendall(b'250 dt.test\r\n')
            elif verb == 'MAIL':
                if self.drop_on_mail:
                    return
                if self.mail_status != 250:
                    conn.sendall(b'550 5.1.0 Bad sender\r\n')
                else:
                    conn.sendall(b'250 2.1.0 Ok\r\n')
            elif verb == 'RCPT':
                addr = ''
                if b'<' in line and b'>' in line:
                    addr = line.split(b'<', 1)[1].split(b'>', 1)[0].decode('ascii', 'replace')
                code = self.rcpt_codes.get(addr, 250)
                if code == 550:
                    conn.sendall(b'550 5.1.1 No such user here\r\n')
                elif code == 551:
                    conn.sendall(b'551 5.1.6 User not local\r\n')
                else:
                    conn.sendall(b'250 2.1.1 Ok\r\n')
            elif verb == 'DATA':
                conn.sendall(b'354 End data with CRLF.CRLF\r\n')
                while True:
                    end_idx = buf.find(b'\r\n.\r\n')
                    if end_idx >= 0:
                        self.data_bodies.append(buf[:end_idx])
                        buf = buf[end_idx + 5:]
                        break
                    chunk = conn.recv(4096)
                    if not chunk:
                        return
                    buf += chunk
                conn.sendall(b'250 2.0.0 Ok: queued\r\n')
            elif verb == 'RSET':
                conn.sendall(b'250 2.0.0 Reset\r\n')
            elif verb == 'QUIT':
                if self.drop_on_quit:
                    return
                conn.sendall(b'221 2.0.0 Bye\r\n')
                return
            else:
                conn.sendall(b'250 Ok\r\n')


def make_client(port):
    return smtplib.SMTP('127.0.0.1', port, local_hostname='dt-client.test', timeout=5)


def run_session(fn, **kw):
    fs = FakeSMTP(**kw)
    fs.start()
    res = False
    try:
        res = bool(fn(fs))
    except Exception:
        res = False
    finally:
        fs.stop()
    return res and fs.errs == [] and not fs.t.is_alive()


def check_all_refused_raises_type():
    def body(fs):
        s = make_client(fs.port)
        caught = None
        try:
            s.sendmail('from@example.com', ['x@example.com', 'y@example.com'], 'Subject: X\r\n\r\nb\r\n')
        except smtplib.SMTPRecipientsRefused as e:
            caught = e
        finally:
            s.close()
        if caught is None:
            return False
        rec = caught.recipients
        codes = sorted(v[0] for v in rec.values())
        return (type(rec) is dict and sorted(rec.keys()) == ['x@example.com', 'y@example.com']
                and codes == [550, 551] and all(type(c) is int for c in codes)
                and all(isinstance(v[1], bytes) for v in rec.values()))
    return run_session(body, rcpt_codes={'x@example.com': 550, 'y@example.com': 551})


def check_all_refused_not_smtp_response_exc():
    def body(fs):
        s = make_client(fs.port)
        caught = None
        try:
            s.sendmail('from@example.com', ['x@example.com'], 'Subject: X\r\n\r\nb\r\n')
        except Exception as e:
            caught = e
        finally:
            s.close()
        return (isinstance(caught, smtplib.SMTPRecipientsRefused)
                and not isinstance(caught, smtplib.SMTPResponseException)
                and issubclass(smtplib.SMTPRecipientsRefused, smtplib.SMTPResponseException) is False
                and not hasattr(caught, 'smtp_code')
                and isinstance(caught, smtplib.SMTPException) and isinstance(caught, OSError))
    return run_session(body, rcpt_codes={'x@example.com': 550})


def check_all_refused_no_data_and_rset():
    def body(fs):
        s = make_client(fs.port)
        sock_alive_after_exc = False
        caught = None
        try:
            s.sendmail('from@example.com', ['x@example.com', 'y@example.com'], 'Subject: X\r\n\r\nb\r\n')
        except smtplib.SMTPRecipientsRefused as e:
            caught = e
            sock_alive_after_exc = s.sock is not None
        finally:
            s.close()
        return (caught is not None and sock_alive_after_exc
                and 'DATA' not in fs.verbs and fs.data_bodies == []
                and fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'RCPT', 'RSET'])
    return run_session(body, rcpt_codes={'x@example.com': 550, 'y@example.com': 550})


def check_catch_inside_with_sends_quit():
    def body(fs):
        seen = False
        with make_client(fs.port) as s:
            try:
                s.sendmail('from@example.com', ['x@example.com'], 'Subject: X\r\n\r\nb\r\n')
            except smtplib.SMTPRecipientsRefused:
                seen = True
        return seen and s.sock is None and fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'RSET', 'QUIT']
    return run_session(body, rcpt_codes={'x@example.com': 550})


def check_partial_mixed_codes_and_ok_delivery():
    def body(fs):
        with make_client(fs.port) as s:
            r = s.sendmail('from@example.com',
                           ['b550@example.com', 'ok@example.com', 'b551@example.com'],
                           'Subject: Mix\r\n\r\nmix-body\r\n')
            return (type(r) is dict and sorted(r.keys()) == ['b550@example.com', 'b551@example.com']
                    and r['b550@example.com'][0] == 550 and r['b551@example.com'][0] == 551
                    and len(fs.data_bodies) == 1 and b'mix-body' in fs.data_bodies[0]
                    and fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'RCPT', 'RCPT', 'DATA'])
    return run_session(body, rcpt_codes={'b550@example.com': 550, 'b551@example.com': 551})


def check_raw_mail_returns_tuple_no_raise():
    def body(fs):
        s = make_client(fs.port)
        s.ehlo()
        r = s.mail('a@example.com')
        alive = s.sock is not None
        qr = s.quit()
        return (type(r) is tuple and r == (550, b'5.1.0 Bad sender') and alive
                and qr[0] == 221 and s.sock is None
                and fs.verbs == ['EHLO', 'MAIL', 'QUIT'])
    return run_session(body, mail_status=550)


def check_sendmail_sender_refused_exc():
    def body(fs):
        s = make_client(fs.port)
        caught = None
        try:
            s.sendmail('bad-sender@example.com', ['ok@example.com'], 'Subject: x\r\n\r\ny\r\n')
        except smtplib.SMTPSenderRefused as e:
            caught = e
        alive_after = s.sock is not None
        qr = s.quit()
        return (caught is not None and isinstance(caught, smtplib.SMTPResponseException)
                and caught.smtp_code == 550 and type(caught.smtp_code) is int
                and caught.smtp_error == b'5.1.0 Bad sender' and isinstance(caught.smtp_error, bytes)
                and caught.sender == 'bad-sender@example.com' and not hasattr(caught, 'recipient')
                and alive_after and qr[0] == 221
                and fs.verbs == ['EHLO', 'MAIL', 'RSET', 'QUIT'])
    return run_session(body, mail_status=550)


def check_mail_drop_disconnect_exc():
    def body(fs):
        s = make_client(fs.port)
        s.ehlo()
        caught = None
        try:
            s.mail('a@example.com')
        except Exception as e:
            caught = e
        sock_none = s.sock is None
        s.close()
        return (isinstance(caught, smtplib.SMTPServerDisconnected)
                and not isinstance(caught, smtplib.SMTPResponseException)
                and sock_none and fs.verbs == ['EHLO', 'MAIL'])
    return run_session(body, drop_on_mail=True)


def check_explicit_helo_skips_ehlo():
    def body(fs):
        with make_client(fs.port) as s:
            hr = s.helo()
            r = s.sendmail('from@example.com', ['ok@example.com'], 'Subject: H\r\n\r\nb\r\n')
            return (hr[0] == 250 and s.helo_resp is not None and s.ehlo_resp is None
                    and r == {} and 'EHLO' not in fs.verbs
                    and fs.verbs == ['HELO', 'MAIL', 'RCPT', 'DATA']
                    and s.esmtp_features == {} and not s.has_extn('size'))
    return run_session(body)


def check_with_exit_swallows_quit_drop():
    def body(fs):
        r = None
        clean = False
        with make_client(fs.port) as s:
            r = s.sendmail('from@example.com', ['ok@example.com'], 'Subject: D\r\n\r\nbody\r\n')
        clean = True
        return clean and r == {} and s.sock is None and fs.verbs == ['EHLO', 'MAIL', 'RCPT', 'DATA', 'QUIT']
    return run_session(body, drop_on_quit=True)


CHECKS = [
    ('all_refused_raises_type', check_all_refused_raises_type),
    ('all_refused_not_smtp_response_exc', check_all_refused_not_smtp_response_exc),
    ('all_refused_no_data_and_rset', check_all_refused_no_data_and_rset),
    ('catch_inside_with_sends_quit', check_catch_inside_with_sends_quit),
    ('partial_mixed_codes_and_ok_delivery', check_partial_mixed_codes_and_ok_delivery),
    ('raw_mail_returns_tuple_no_raise', check_raw_mail_returns_tuple_no_raise),
    ('sendmail_sender_refused_exc', check_sendmail_sender_refused_exc),
    ('mail_drop_disconnect_exc', check_mail_drop_disconnect_exc),
    ('explicit_helo_skips_ehlo', check_explicit_helo_skips_ehlo),
    ('with_exit_swallows_quit_drop', check_with_exit_swallows_quit_drop),
]


def main():
    results = []
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
    if not (len(results) == 10 and all(v is True for _, v in results)):
        sys.stderr.write('failed: ' + ','.join(k for k, v in results if not v) + '\n')
        sys.exit(1)
    for k, _v in results:
        print(f'{k}=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
all_refused_raises_type=true
all_refused_not_smtp_response_exc=true
all_refused_no_data_and_rset=true
catch_inside_with_sends_quit=true
partial_mixed_codes_and_ok_delivery=true
raw_mail_returns_tuple_no_raise=true
sendmail_sender_refused_exc=true
mail_drop_disconnect_exc=true
explicit_helo_skips_ehlo=true
with_exit_swallows_quit_drop=true
```

第一组对照全部拒收的异常层次，纠正「SMTP 出错都能用 SMTPResponseException 接」的习惯。`all_refused_raises_type=true` 显示两个收件人分别回 550 和 551 时抛出 SMTPRecipientsRefused，其 recipients 属性是 dict，两个失败地址为键，值元组首元素分别是整数 550 和 551、次元素为 bytes 消息。而 `all_refused_not_smtp_response_exc=true` 进一步验证它的 MRO：SMTPRecipientsRefused 直接继承 SMTPException 再往上是 OSError，并不是 SMTPResponseException 的子类，实例上没有 smtp_code 属性，isinstance 检查 SMTPResponseException 结果为 False。这意味着你写 except smtplib.SMTPResponseException 想统一处理状态码错误时，会把整批被拒的情况漏掉；稳妥写法是把 SMTPRecipientsRefused 放在前面单独 except，再处理 SMTPSenderRefused、SMTPDataError 这类带 smtp_code 的响应异常。

被拒之后服务端到底执行了什么、连接还能不能用，是进阶脚本里最有价值的三条实测。`all_refused_no_data_and_rset=true` 记录全拒时服务端收到的完整命令序列是 EHLO、MAIL、RCPT、RCPT、RSET：没有 DATA，正文也没被投递（data_bodies 为空），但库在抛出异常前主动发了一次 RSET 把服务器上未完成的邮件事务复位，并且异常被捕获时 s.sock 仍然不是 None，TCP 连接保持打开。正因如此 `catch_inside_with_sends_quit=true` 得以成立：把 try/except SMTPRecipientsRefused 写在 with 块内部并捕获它，程序正常走到 with 块末尾，__exit__ 执行退出清理发出 QUIT，服务端动词序列变成 EHLO、MAIL、RCPT、RSET、QUIT 五个，s.sock 变为 None。若把异常抛出到 with 外面而不在内部处理，__exit__ 同样会尝试发 QUIT 清理，只是你的上层如果直接把连接当废连接丢弃，就浪费了库已帮你做好的会话复位。

区分底层命令与高层编排能看出异常到底由哪一层抛出。`partial_mixed_codes_and_ok_delivery=true` 用三种不同结果混合的地址列表（550、250、551）验证：sendmail 返回的字典只包含两个失败键，分别保留各自的 550 和 551 错误码，不会把 551 统一改写成 550，同时服务端仍收到一次 DATA 并把含 mix-body 的正文收下，服务端命令动词为 EHLO、MAIL 加三次 RCPT 再 DATA。接着 `raw_mail_returns_tuple_no_raise=true` 直接调用低层 s.mail 并令服务端回 550，结果没有任何异常抛出，返回的精确元组是 (550, b'5.1.0 Bad sender')，连接依然存活，随后手动调 quit 拿到 221 且动词序列只有 EHLO、MAIL、QUIT，没有自动 RSET。相比之下 `sendmail_sender_refused_exc=true` 走高层 sendmail 遇到发件人 550：库在抛 SMTPSenderRefused 前先发了 RSET 再抛异常（动词序列 EHLO、MAIL、RSET），异常是 SMTPResponseException 的子类，带整数 smtp_code 550、bytes 类型 smtp_error 以及字符串属性 sender 等于发件人地址（没有 recipient 属性），此后连接仍活着且再调 quit 仍返回 221。这也解释了为什么早期脚本误把 s.mail 当会抛异常的发信接口时会漏判失败：SMTPSenderRefused 是 sendmail 检查 mail 返回码后主动构造抛出的。

最后两条验证连接断开时机与上下文管理器的保护边界。`mail_drop_disconnect_exc=true` 让服务端在 EHLO 成功后读到 MAIL 命令不回包直接关闭套接字，客户端 s.mail 抛出 SMTPServerDisconnected，它不属于 SMTPResponseException 体系（不带 smtp_code），同时库内部已经把 s.sock 置为 None。因此重连逻辑必须在 except smtplib.SMTPServerDisconnected 里新建客户端对象，而不是接着调用旧对象的 quit，本例随后对旧对象调用 close 也只是安全幂等收尾，服务端命令序列停在 EHLO、MAIL。`explicit_helo_skips_ehlo=true` 补充非 ESMTP 老服务器的另一种前置路径：先显式调 s.helo 拿到 250 且 helo_resp 非 None 后，sendmail 既不发 EHLO 也不重发 HELO，直接走 MAIL、RCPT、DATA，返回空字典且 ehlo_resp 仍为 None。`with_exit_swallows_quit_drop=true` 则验证 QUIT 阶段断连：假服务端正常回完 DATA 的 250，但在收到客户端 QUIT 时不回 221 直接断开连接；sendmail 本身已正常返回空字典，走出 with 块时 __exit__ 内部发 QUIT 遇到的 SMTPServerDisconnected 被其 except 分支捕获忽略并在 finally 里 close，于是整个 with 语句干净结束无异常逃逸，s.sock 为 None，服务端看到的最后一个动词正是 QUIT。

## 注意事项与适用边界

- esmtp_features 的键是小写而值一律是字符串，裸扩展值为空串；判断支持与否用 has_extn，别把空串真值当成不支持，也别把 size 字符串直接与整数比较。
- sendmail 只在全部被拒时抛 SMTPRecipientsRefused，部分被拒只返回非空字典；该异常不继承 SMTPResponseException 且没有 smtp_code，要读 recipients。
- SMTPRecipientsRefused 抛出前库会发 RSET 且连接通常仍存活，但 SMTPServerDisconnected 发生时会关闭套接字并把 sock 置 None，重连必须新建 SMTP 实例。
- 自建回环测试服务端必须只绑定 127.0.0.1 端口 0，客户端固定 local_hostname 并传 timeout，所有套接字设超时、线程 daemon 化并限时 join，禁止连真实公网 SMTP。

