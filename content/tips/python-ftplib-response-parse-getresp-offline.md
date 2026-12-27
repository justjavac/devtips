---
title: ftplib 离线应答解析：getresp 状态机与参数异常陷阱
slug: python-ftplib-response-parse-getresp-offline
summary: 离线实测 ftplib 四个解析函数与 getresp/voidresp 状态机分层。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-12'
publishedAt: '2026-08-12'
tags:
- python
- ftplib
- ftp
- protocol
- stdlib
---

本篇在完全不建立任何网络连接的前提下，用 Python 标准库 ftplib 的纯解析函数与内存文本流实测 FTP 控制通道应答解析、状态码分派与异常类精确分层。

很多开发者第一次接触 ftplib 内部机制，是想排查自定义代理、抓包回放或单元测试里的应答处理问题，但官方文档对这些底层函数的边角行为写得很少：parse227 端口究竟是不是整数、超范围数字会不会被拒绝，parse257 解析不到路径时返回空串还是 None，parse229 为什么要传第二个参数 peer，传字符串 IP 会发生什么，四个 parse 函数抛出的异常到底是 error_proto 还是 error_reply。这些细节如果靠猜，很容易在容错分支里写错异常类型或用错空值判断，导致该拦的畸形应答被静默放过。

更底层的协议状态机同样充满反直觉细节。直接用无参 FTP() 构造实例时不会创建套接字，把实例的 file 属性指向内存文本流后，真实的 getline、getresp、voidresp 方法原封不动地跑在字符串流上。实测发现 getresp 对首字符为 1、2、3 的响应一律正常返回完整字符串，不自动跳过 1xx 预备应答，也不会剥掉三位状态码；4xx 与 5xx 分别抛 error_temp 与 error_perm，而且在抛错前就已经更新了 lastresp。多行应答则以三位码加连字符开始、以同码加空格的行结束，用单个换行符拼接且保留所有前缀。

本篇严格限定在离线协议解析层：不登录任何 FTP 服务器、不测试被动或主动数据套接字、不展开目录列表流与 TLS 握手。全文所有断言都在 Python 3.13.10 上实跑通过，为测试实例额外挂载了抛错的 connect 守卫桩，并用 io.StringIO 提供文本行输入，确保连一次真实网络连接尝试都不会发生。读完后你能拿到一张精确到异常类名、模块归属、args 内容与 lastresp 值的速查表，以及一套可直接复用的离线重放测试夹具。

## 操作与核心参数

下面这段核心代码演示最精简的零网络测试骨架：用无参 FTP() 创建实例、用会立即抛 RuntimeError 的函数覆盖 connect 属性、把 io.StringIO 文本流赋给 file 属性，再依次跑四个模块级解析函数与三层应答读取方法。输出全部是固定的 ASCII 标签行，不包含随机临时路径、端口或时间戳，多次运行逐字节一致。

阅读结果时重点看三处对照：第一行展示 parse150、parse227、parse229、parse257 各自的原生返回结构（整数、二元组与字符串）；第二行展示 getresp 遇到 150 与 200 时按顺序读出两行而不是自动合并或跳过 1xx；后两行展示 5xx 在 getresp 层抛 error_perm，而 331 与 150 这类非 2xx 在 voidresp 层被改判为 error_reply，同时 voidresp 成功时返回的是应答字符串而非 None。

```python
import ftplib
import io

def guard_connect(*a, **k):
    raise RuntimeError('CONNECT_FORBIDDEN')

def make_ftp(text):
    f = ftplib.FTP()
    f.connect = guard_connect
    f.file = io.StringIO(text)
    return f

p150 = ftplib.parse150('150 Opening BINARY mode data connection (4096 bytes).')
p227 = ftplib.parse227('227 Entering Passive Mode (192,168,1,10,195,80).')
p229 = ftplib.parse229('229 Entering Extended Passive Mode (|||6446|)', ('203.0.113.7', 21))
p257 = ftplib.parse257('257 "/a""b" created.')
assert p150 == 4096 and p227 == ('192.168.1.10', 50000)
assert p229 == ('203.0.113.7', 6446) and p257 == '/a"b'
assert ftplib.parse257('257 no quotes here') == ''
print(f'parse_ok size={p150} port={p227[1]} epsv={p229[1]} path={p257}')

f = make_ftp('150 Data open\r\n200 Final OK\r\n')
r1 = f.getresp()
assert r1 == '150 Data open' and f.lastresp == '150'
r2 = f.getresp()
assert r2 == '200 Final OK' and f.lastresp == '200'
print('getresp_lines_and_1xx_kept_ok')

try:
    make_ftp('530 Not logged in\r\n').getresp()
    raise AssertionError('expected error_perm')
except ftplib.error_perm as e:
    assert str(e) == '530 Not logged in'
print('getresp_5xx_raises_error_perm_ok')

try:
    make_ftp('331 Need pass\r\n').voidresp()
    raise AssertionError('expected error_reply')
except ftplib.error_reply as e:
    assert str(e) == '331 Need pass'
ok_226 = make_ftp('226 Transfer done\r\n').voidresp()
assert ok_226 == '226 Transfer done'
print('voidresp_only_2xx_returns_string_ok')
```

| 本机实测行为与边界 | 作用与签名要点 | 本机实测行为与边界 |
|---|---|---|
| `parse150(resp)` 大小预解析 | 从 150 应答括号里提取文件字节数，只有一个必填参数 resp | 有数字字节段时返回 Python int（如 12345、4096），结尾句号可有可无；没有大小信息时返回 None |
| `parse227(resp)` PASV 解析 | 解析被动模式括号内六个数字，前四位拼主机后两位算端口 | 返回二元组 (主机字符串, 端口 int)；不校验单段是否超 255 或端口是否超 65535；格式不符抛 error_proto |
| `parse229(resp, peer)` EPSV 解析 | 解析扩展被动模式端口；第二参 peer 必填且源码取 peer[0] | peer 应传 (主机, 端口) 元组；误传字符串会取首字符当主机且不报错；非数字端口抛内置 ValueError |
| `parse257(resp)` 路径解析 | 解析 257 应答双引号内路径，把连续两个双引号还原成一个 | 返回 str；双引号转义与空格和中文都保留，反斜杠原样保留；无引号或仅单引号时静默返回空串 |
| `getline()` 读单行 | 从 self.file 文本流读一行并剥离行尾 CRLF 或单独 LF | 要求 file 为文本流（io.StringIO 或文本套接字文件），喂 BytesIO 抛 TypeError；读到末尾抛内置 EOFError |
| `getresp()` 单应答分派 | 读一个单行或多行逻辑应答并按首字符类别返回或抛错 | 1、2、3 类首字符返回原串并更新 lastresp；4xx 抛 error_temp、5xx 抛 error_perm、其它抛 error_proto |
| `voidresp()` 完成态校验 | 内部调用 getresp，再额外要求结果必须是 2xx 完成类 | 2xx 时原样返回响应字符串（不是 None）；对 getresp 本可接受的 1xx 与 3xx 改抛 error_reply |

## 回放抓包日志定位 FTP 代理异常

假设你在维护一个企业内网 FTP 网关或抓包排障工具，线上偶发两类问题：一类是大文件传输偶发超时，怀疑服务器返回了带多个 1xx 预备应答的序列；另一类是客户端偶发把控制连接读崩，怀疑中间代理改写了 EPSV 或 PASV 应答括号。直接拿生产 FTP 服务器做实验既慢又危险，还可能把不可信服务器返回的畸形地址拿去发起二次连接。此时最稳妥的做法是把抓包得到的控制通道文本行原样存成回放素材，在本机离线驱动 ftplib 原生状态机复现。

具体步骤如下：先用无参 FTP() 实例并立刻覆盖其 connect 属性为抛错守卫，再把实例 file 指向按顺序拼好的 io.StringIO 字符串（每行末尾保留真实的 CRLF）。回放多行 123 开头的应答时，把终止行写错成 123 加连字符还是 123 加空格，会立刻改变状态机停在第几行：只有遇到同三位码紧跟空格的那一行才算结束，之前混入的其它状态码行或普通文本行都会被当作多行正文收进去。若把 100 或 150 放在 200 前面并只调用一次 getresp，你会亲眼看到它先返回 1xx 而把 200 留在流里，这正是自定义控制流程漏写循环时最常见的错位根因。

解析 PASV 或 EPSV 参数时，把抓到的 227、229 字符串交给对应的 parse 函数并显式分类捕获异常：parse227 格式坏会抛 error_proto，parse229 状态码前缀不是 229 却抛 error_reply，括号结构不合法抛 error_proto，端口写成非数字字母又变成内置 ValueError。如果你在网关日志里只统一捕获 ftplib.Error，非数字端口那一支就会直接穿透异常处理器。建议外层统一捕获元组 ftplib.Error、ValueError、TypeError 与 EOFError，再按细分类型记录指标与告警级别；同时绝不把 parse227 返回的 host 直接拿去连接，必须核对它是否等于控制连接的对端 IP，并校验端口在合法范围内，避免把客户端变成 FTP bounce 跳板。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import ftplib
import inspect
import io

def guard_connect(*a, **k):
    raise RuntimeError('CONNECT_FORBIDDEN')

def make_ftp(text):
    f = ftplib.FTP()
    f.connect = guard_connect
    f.file = io.StringIO(text)
    return f

def cap(fn):
    try:
        return ('RET', fn())
    except Exception as e:
        msg = str(e)
        return ('RAISE', type(e).__name__, type(e).__module__, msg if msg.isascii() else 'NONASCII')

results = []

parse_names = sorted(n for n in dir(ftplib) if n.startswith('parse'))
sigs = {n: list(inspect.signature(getattr(ftplib, n)).parameters.keys()) for n in parse_names}
sig_bind = list(inspect.signature(ftplib.parse229).bind('x', 'p').arguments.keys())
ok1 = (
    parse_names == ['parse150', 'parse227', 'parse229', 'parse257']
    and all(getattr(ftplib, n).__module__ == 'ftplib' for n in parse_names)
    and sigs == {'parse150': ['resp'], 'parse227': ['resp'], 'parse229': ['resp', 'peer'], 'parse257': ['resp']}
    and sig_bind == ['resp', 'peer']
)
results.append(('parse_exports_and_sigs_ok', ok1))

err_names = sorted(n for n in dir(ftplib) if n.startswith('error_'))
err_cls = [ftplib.error_perm, ftplib.error_temp, ftplib.error_reply, ftplib.error_proto]
f0 = ftplib.FTP()
f0.connect = guard_connect
ok2 = (
    err_names == ['error_perm', 'error_proto', 'error_reply', 'error_temp']
    and all(issubclass(c, ftplib.Error) and issubclass(c, Exception) and c.__module__ == 'ftplib' for c in err_cls)
    and not issubclass(ftplib.Error, OSError)
    and f0.sock is None and f0.file is None
    and f0.encoding == 'utf-8' and f0.debugging == 0
    and 'lastresp' not in f0.__dict__ and getattr(f0, 'lastresp', None) is None
)
results.append(('error_hierarchy_and_default_ftp_ok', ok2))

r_std = ftplib.parse227('227 Entering Passive Mode (192,168,1,10,195,80).')
r_ext = ftplib.parse227('227 some text before (10,20,30,40,1,2) trailing words')
r_max = ftplib.parse227('227 (1,2,3,4,255,255)')
ok3 = (
    r_std == ('192.168.1.10', 50000) and isinstance(r_std, tuple) and type(r_std[1]) is int
    and r_ext == ('10.20.30.40', 258)
    and r_max == ('1.2.3.4', 65535)
)
results.append(('parse227_ports_and_types_ok', ok3))

big227 = '227 (300,1,1,1,300,400)'
five227 = '227 Passive (1,2,3,4,5)'
nop227 = '227 plain text without parens'
ok4 = (
    ftplib.parse227(big227) == ('300.1.1.1', 77200)
    and cap(lambda: ftplib.parse227(five227)) == ('RAISE', 'error_proto', 'ftplib', five227)
    and cap(lambda: ftplib.parse227(nop227)) == ('RAISE', 'error_proto', 'ftplib', nop227)
)
results.append(('parse227_over255_and_proto_err_ok', ok4))

try:
    ftplib.parse227(five227)
    err_args_ok = False
except ftplib.error_proto as e:
    err_args_ok = (e.args == (five227,) and not isinstance(e, (ValueError, OSError)))
results.append(('parse227_error_args_and_family_ok', err_args_ok))

r_uni = ftplib.parse257('257 "/home/测试目录" ok')
ok6 = (
    ftplib.parse257('257 "/home/user" is current directory.') == '/home/user'
    and ftplib.parse257('257 "/a""b/sub" created.') == '/a"b/sub'
    and ftplib.parse257('257 "/dir with spaces/file name.txt" ...') == '/dir with spaces/file name.txt'
    and r_uni == '/home/测试目录'
    and ftplib.parse257('257 Directory created without quotes') == ''
    and ftplib.parse257("257 '/home/single' created") == ''
    and ftplib.parse257('257 "C:\\path\\dir" windows-like') == 'C:\\path\\dir'
)
results.append(('parse257_quotes_and_fallback_ok', ok6))

s150a = ftplib.parse150('150 Opening BINARY mode data connection for f.txt (12345 bytes).')
s150b = ftplib.parse150('150 Opening data connection (4096 bytes)')
s150c = ftplib.parse150('150 Opening ASCII mode data connection for f.txt.')
s150d = ftplib.parse150('150 Here comes the directory listing.')
ok7 = s150a == 12345 and type(s150a) is int and s150b == 4096 and type(s150b) is int and s150c is None and s150d is None
results.append(('parse150_optional_int_ok', ok7))

fg = make_ftp('220 First line\r\n220 Second LF only\n')
l1, l2 = fg.getline(), fg.getline()
try:
    fg.getline()
    eof_t = None
except Exception as e:
    eof_t = (type(e).__name__, type(e).__module__, e.args, str(e))
ok8 = l1 == '220 First line' and l2 == '220 Second LF only' and eof_t == ('EOFError', 'builtins', (), '')
results.append(('getline_strips_crlf_lf_and_eof_ok', ok8))

fb = ftplib.FTP()
fb.connect = guard_connect
fb.file = io.BytesIO(b'220 OK\r\n')
try:
    fb.getline()
    b_err = None
except Exception as e:
    b_err = (type(e).__name__, str(e))
ok9 = b_err == ('TypeError', "'in <string>' requires string as left operand, not bytes") and fb.sock is None
results.append(('getline_bytesio_type_error_ok', ok9))

fguard = make_ftp('220 Ready\r\n')
try:
    fguard.connect('127.0.0.1', 21)
    g_err = None
except Exception as e:
    g_err = (type(e).__name__, str(e))
ok10 = g_err == ('RuntimeError', 'CONNECT_FORBIDDEN') and fguard.sock is None and fguard.getline() == '220 Ready'
results.append(('connect_guard_and_no_socket_ok', ok10))

assert len(results) == 10 and len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parse_exports_and_sigs_ok=true
error_hierarchy_and_default_ftp_ok=true
parse227_ports_and_types_ok=true
parse227_over255_and_proto_err_ok=true
parse227_error_args_and_family_ok=true
parse257_quotes_and_fallback_ok=true
parse150_optional_int_ok=true
getline_strips_crlf_lf_and_eof_ok=true
getline_bytesio_type_error_ok=true
connect_guard_and_no_socket_ok=true
```

![ftplib 离线应答解析：getresp 状态机与参数异常陷阱 终端实测输出截图](/images/python-ftplib-response-parse-getresp-offline-output.png)

第一组三行对应模块导出契约、异常族谱与离线夹具安全性：`parse_exports_and_sigs_ok=true` 验证了 dir(ftplib) 下以 parse 开头的模块函数精确为 parse150、parse227、parse229、parse257 四个，四者的 `__module__` 都是 ftplib；用 inspect.signature 读出的参数名列表分别是单参数 resp，唯独 parse229 是 resp 与 peer 两个参数，用 signature.bind 模拟绑定两个位置实参后键顺序同样是 resp、peer。这也解释了为什么前三个解析函数的直觉经验不能照搬到第四个上——签名层面它就是多一个必填参数。紧随的 `error_hierarchy_and_default_ftp_ok=true` 同时锁死了两类常被写错的继承关系：error_perm、error_temp、error_reply、error_proto 按字母序排列在模块里，四个类都继承自 ftplib.Error（进而继承 Exception）且所属模块都是 ftplib，但 ftplib.Error 本身不是 OSError 的子类，所以 except OSError 接不住任何 ftplib 协议异常。另外无参 FTP() 构造后 sock 与 file 都是 None，encoding 默认 utf-8，debugging 为 0，实例字典里还没有 lastresp 键、getattr 读取为 None，证明构造阶段完全没有套接字动作。

中间三行把 parse227 与 parse257 的精确转换规则钉死。`parse227_ports_and_types_ok=true` 断言了标准输入 227 Entering Passive Mode (192,168,1,10,195,80). 返回元组 (192.168.1.10, 50000)（文本中主机为字符串、端口为 int），端口算法是 p1 乘 256 加 p2，即 195 乘 256 加 80 等于 50000；前后带额外说明文字也能识别括号（返回 10.20.30.40 与 1 乘 256 加 2 即 258），边界值 255、255 则算出 65535。`parse227_over255_and_proto_err_ok=true` 专门验证了最容易被忽视的安全边界：输入 (300,1,1,1,300,400) 居然原样返回 300.1.1.1 和 77200，解析器既不校验 IP 段是否在 0 到 255，也不校验端口是否超过 65535，它只做正则匹配数字组与算术拼接；而只有五个数字或完全没有括号时，抛的是 ftplib.error_proto 且异常消息参数原样等于传入响应。`parse227_error_args_and_family_ok=true` 进一步确认这个异常的 args 是单元素元组且内容就是原始行，同时实例检查不是 ValueError 也不是 OSError。`parse257_quotes_and_fallback_ok=true` 覆盖了路径解析的六种形态：标准路径返回纯字符串而不是元组、连续两个双引号还原成一个双引号得到 /a"b/sub、路径内空格保留、中文路径 /home/测试目录 精确相等、Windows 风格反斜杠 C:\path\dir 原样保留不被当转义符；最关键的是无引号文本与用单引号包路径两种输入都静默返回空字符串而非 None，因此调用方判断解析失败应写 if not path 或比较空串，写 is None 会漏判。

`parse150_optional_int_ok=true` 区分了 150 应答里有没有字节数声明：带 (12345 bytes). 与不带句号的 (4096 bytes) 都返回真正的 int（用 type 精确是 int 断言），而 ASCII 文本模式开启提示与目录列表提示都不含字节数，统一返回 None（用 is None 断言）。业务侧如果直接拿返回值当进度条分母，遇到 None 就会抛 TypeError，正确姿势是先判 size is not None 再启用百分比进度，否则退化为仅显示已收字节数的不确定进度。这条返回值类型设计也与 parse257 的永不返回 None 形成鲜明对照：标准库里两个相邻 parse 函数对缺失信息的约定并不统一，必须逐个以实测为准。

最后四行验证离线状态机的输入介质、EOF 与网络物理隔离。`getline_strips_crlf_lf_and_eof_ok=true` 说明 getline 对 CRLF 换行与单独 LF 换行都干净剥离，返回 220 First line 与 220 Second LF only 两个不含换行符的字符串；第三次读空流时抛出的是内置 EOFError（模块 builtins），其 args 是空元组、字符串化后是空字符串。由于 EOFError 也不属于 ftplib.Error，写底层读取循环时兜底元组里必须单独列上它。`getline_bytesio_type_error_ok=true` 复现了主进程实测踩过的坑：把 file 换成 io.BytesIO 后第一行读取立刻抛 TypeError，消息精确是引号包裹 in <string> 那一整段英文（源码做的是字符串切片与字符串常量 CRLF 的包含判断，遇到 bytes 左操作数直接类型不符），因为真实 FTP 套接字在底层是用 makefile 文本模式打开的，self.file 契约就是文本流。`connect_guard_and_no_socket_ok=true` 则证明给实例 connect 赋的守卫函数一旦以主机和端口调用立即抛我们指定的 RuntimeError 且 sock 仍为 None，而同实例的内存 getline 照常工作——整套测试没有任何路径能触达真实网络。

## 常见报错与排查对照

下面这张对照表汇总了离线回放 ftplib 应答与调用四个解析函数时最常见的报错或错值现象、触发根因以及可以直接套用的处理方法，便于排障时按异常类名和消息关键字快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| parse229 报 missing 参数 TypeError | 按 parse150、parse227 的习惯只传了一个响应字符串，漏掉必填第二参 peer | 先检查签名，第二参传套接字 getpeername 那样的主机与端口元组，例如 (ip, 21) 形式 |
| parse229 返回主机变成单个字符 | 第二参直接传了字符串形式的 IP，源码执行 host 等于 peer[0] 取到首字符 | 检查调用参数类型，改传索引 0 为完整主机字符串的元组；封装解析器时拒绝字符串 peer |
| parse229 端口处抛 ValueError | 括号结构与五段切分都合法但端口段是 abc 等非数字，int 转换原生失败 | 捕获时同时包含 ValueError 与 ftplib.Error，或先校验端口段是否全为十进制数字再调用 |
| parse227 返回非法 IP 或超大端口 | 解析器只匹配括号数字不校验数值范围，超 255 的段照样拼进字符串与端口 | 业务层拿到结果后强制校验四段均在 0 到 255、端口在 1 到 65535，并核对与对端 IP 一致 |
| parse257 结果拼进路径变成 None 拼接 | 误以为解析失败会返回 None 或抛异常，实际无引号或单引号时返回空字符串 | 统一用 if not path 判断未解析到路径，必要时回退默认目录或显式报协议异常 |
| getline 读取报 left operand TypeError | 把 self.file 设成了 io.BytesIO 二进制流，内部字符串 CRLF 包含判断遇到 bytes | 改用 io.StringIO 文本流；模拟真实连接时用 makefile 文本模式文件对象并保持编码一致 |
| getresp 漏接 EOFError 导致进程崩溃 | 多行应答未收齐终止行就断流，或空流首次读取，直接抛内置 EOFError 而非 ftplib 异常 | 把 EOFError 加入底层读取的 except 元组，与 ftplib.Error 分开记录断流指标 |

## getresp 多行状态机与 voidresp 进阶边界

进阶脚本把重点推进到最需要逐字节核对的深层协议行为：parse229 的四类失败分层与 peer 静默错值、getresp 全部 20 个代表状态码的分派与 lastresp 更新时机、多行应答的精确拼接格式与终止行位置、1xx 不自动跳过的流内残留、畸形超短行与非数字行边界，以及 voidresp 对非 2xx 的改判规则。

这组实验特别适合用来校准你对底层状态机的假设：例如很多人以为 getresp 会自动把 1xx 吞掉、多行结果会去掉首三位数字码、抛异常时 lastresp 保持旧值，或者 voidresp 顾名思义会返回 None。进阶脚本用逐项精确相等断言把这些假设逐一证伪或证实，所有输入仍然只来自内存 StringIO，每次用全新实例隔离测试互不影响。

```python
import ftplib
import io

def guard_connect(*a, **k):
    raise RuntimeError('CONNECT_FORBIDDEN')

def make_ftp(text):
    f = ftplib.FTP()
    f.connect = guard_connect
    f.file = io.StringIO(text)
    return f

def cap(fn):
    try:
        return ('RET', fn())
    except Exception as e:
        msg = str(e)
        return ('RAISE', type(e).__name__, type(e).__module__, msg if msg.isascii() else 'NONASCII')

results = []

t_msg = "parse229() missing 1 required positional argument: 'peer'"
ok1 = (
    cap(lambda: ftplib.parse229('229 Entering Extended Passive Mode (|||6446|)')) == ('RAISE', 'TypeError', 'builtins', t_msg)
    and cap(lambda: ftplib.parse229('229 Extended (!!!54321!)')) == ('RAISE', 'TypeError', 'builtins', t_msg)
)
results.append(('parse229_missing_peer_type_error_ok', ok1))

ok2 = (
    ftplib.parse229('229 Entering Extended Passive Mode (|||6446|)', ('203.0.113.7', 21)) == ('203.0.113.7', 6446)
    and ftplib.parse229('229 Extended (!!!12345!)', ('198.51.100.9', 21)) == ('198.51.100.9', 12345)
    and ftplib.parse229('229 Extended (|||7777|)', ('198.51.100.9', 21)) == ('198.51.100.9', 7777)
    and ftplib.parse229('229 Entering Extended Passive Mode (|||8080|) extra words after', ('203.0.113.7', 21)) == ('203.0.113.7', 8080)
)
results.append(('parse229_tuple_peer_exact_tuples_ok', ok2))

ok3 = (
    ftplib.parse229('229 Entering Extended Passive Mode (|||6446|)', '203.0.113.7') == ('2', 6446)
    and ftplib.parse229('229 Extended Passive (!!!12345!)', '198.51.100.9') == ('1', 12345)
    and ftplib.parse229('229 Extended (!!!54321!)', '2001:db8::1') == ('2', 54321)
    and ftplib.parse229('229 Entering Extended Passive Mode (|||8080|) extra words after', '203.0.113.7') == ('2', 8080)
)
results.append(('parse229_string_peer_first_char_pitfall_ok', ok3))

v_msg = "invalid literal for int() with base 10: 'abc'"
c229 = [
    cap(lambda: ftplib.parse229('220 Hello (|||1234|)', ('10.0.0.1', 21))),
    cap(lambda: ftplib.parse229('229 Extended (|||1234', '203.0.113.7')),
    cap(lambda: ftplib.parse229('229 Extended (|||1234!)', ('10.0.0.1', 21))),
    cap(lambda: ftplib.parse229('229 Extended (|||abc|)', '203.0.113.7')),
]
exp229 = [
    ('RAISE', 'error_reply', 'ftplib', '220 Hello (|||1234|)'),
    ('RAISE', 'error_proto', 'ftplib', '229 Extended (|||1234'),
    ('RAISE', 'error_proto', 'ftplib', '229 Extended (|||1234!)'),
    ('RAISE', 'ValueError', 'builtins', v_msg),
]
caught_all = 0
for fn in (
    lambda: ftplib.parse229('220 Hello (|||1234|)', ('10.0.0.1', 21)),
    lambda: ftplib.parse229('229 Extended (|||abc|)', '203.0.113.7'),
):
    try:
        fn()
    except (ftplib.Error, ValueError, TypeError):
        caught_all += 1
ok4 = c229 == exp229 and caught_all == 2 and not issubclass(ValueError, ftplib.Error)
results.append(('parse229_error_layering_ok', ok4))

ret_lines = [
    '100 Continue preliminary',
    '110 Restart marker',
    '150 File status okay about to open data connection',
    '200 Command okay',
    '211 System status reply',
    '220 Service ready for new user',
    '226 Closing data connection transfer complete',
    '227 Entering Passive Mode (127,0,0,1,4,1).',
    '230 User logged in proceed',
    '250 Requested file action okay completed',
    '257 "/tmp" created',
    '300 Multi',
    '331 User name okay need password',
    '350 Requested file action pending further info',
]
all_ret_ok = True
for txt in ret_lines:
    f = make_ftp(txt + '\r\n')
    r = cap(lambda f=f: f.getresp())
    if r != ('RET', txt) or f.lastresp != txt[:3]:
        all_ret_ok = False
results.append(('getresp_1_2_3_classes_return_ok', all_ret_ok and len(ret_lines) == 14))

err_cases = [
    ('421 Service not available closing control connection', 'error_temp'),
    ('450 Requested file action not taken busy', 'error_temp'),
    ('500 Syntax error command unrecognized', 'error_perm'),
    ('530 Not logged in', 'error_perm'),
    ('600 Unknown class six', 'error_proto'),
    ('999 Unknown class nine', 'error_proto'),
]
all_err_ok = True
for txt, ename in err_cases:
    f = make_ftp(txt + '\r\n')
    r = cap(lambda f=f: f.getresp())
    if r != ('RAISE', ename, 'ftplib', txt) or f.lastresp != txt[:3]:
        all_err_ok = False
results.append(('getresp_4_5_other_raise_and_lastresp_ok', all_err_ok))

f1a = make_ftp('100 Continue preliminary\r\n200 Now final OK\r\n')
r_a = f1a.getresp()
rem_a = f1a.file.read()
f1b = make_ftp('100 Continue preliminary\r\n200 Now final OK\r\n')
r_b1 = f1b.getresp()
r_b2 = f1b.getresp()
rem_b = f1b.file.read()
f2 = make_ftp('100 First\r\n101 Second\r\n200 Done\r\n')
r2_a = f2.getresp()
rem_2 = f2.file.read()
ok7 = (
    r_a == '100 Continue preliminary' and f1a.lastresp == '100' and rem_a == '200 Now final OK\r\n'
    and r_b1 == '100 Continue preliminary' and r_b2 == '200 Now final OK' and rem_b == ''
    and r2_a == '100 First' and rem_2 == '101 Second\r\n200 Done\r\n'
)
results.append(('getresp_does_not_auto_skip_1xx_ok', ok7))

ml_text = '123-First line text\r\nraw continuation line\r\n999 different code line\r\n123-Still middle\r\n123 Final line text\r\nAFTER_TRAILING_LINE\r\n'
fm = make_ftp(ml_text)
mret = fm.getresp()
leftover = fm.getline()
unclosed = cap(lambda: make_ftp('123-Start multiline\r\nmore text\r\n').getresp())
empty_r = cap(lambda: make_ftp('').getresp())
exp_ml = '123-First line text\nraw continuation line\n999 different code line\n123-Still middle\n123 Final line text'
ok8 = (
    mret == exp_ml and fm.lastresp == '123' and leftover == 'AFTER_TRAILING_LINE'
    and unclosed == ('RAISE', 'EOFError', 'builtins', '')
    and empty_r == ('RAISE', 'EOFError', 'builtins', '')
)
results.append(('multiline_assembly_stop_and_eof_ok', ok8))

fs = make_ftp('2\r\n')
short_r = fs.getresp()
fn = make_ftp('ABC text\r\n')
nd_r = cap(lambda: fn.getresp())
ok9 = (
    short_r == '2' and fs.lastresp == '2'
    and nd_r == ('RAISE', 'error_proto', 'ftplib', 'ABC text') and fn.lastresp == 'ABC'
)
results.append(('getresp_short_and_nondigit_edges_ok', ok9))

void_expect = [
    ('200 OK', ('RET', '200 OK'), '200'),
    ('211 Status', ('RET', '211 Status'), '211'),
    ('226 Transfer done', ('RET', '226 Transfer done'), '226'),
    ('331 Need pass', ('RAISE', 'error_reply', 'ftplib', '331 Need pass'), '331'),
    ('150 Data open', ('RAISE', 'error_reply', 'ftplib', '150 Data open'), '150'),
]
all_v_ok = True
for txt, exp_r, exp_last in void_expect:
    f = make_ftp(txt + '\r\n')
    r = cap(lambda f=f: f.voidresp())
    if r != exp_r or f.lastresp != exp_last:
        all_v_ok = False
results.append(('voidresp_accepts_only_2xx_returns_str_ok', all_v_ok))

assert len(results) == 10 and len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
parse229_missing_peer_type_error_ok=true
parse229_tuple_peer_exact_tuples_ok=true
parse229_string_peer_first_char_pitfall_ok=true
parse229_error_layering_ok=true
getresp_1_2_3_classes_return_ok=true
getresp_4_5_other_raise_and_lastresp_ok=true
getresp_does_not_auto_skip_1xx_ok=true
multiline_assembly_stop_and_eof_ok=true
getresp_short_and_nondigit_edges_ok=true
voidresp_accepts_only_2xx_returns_str_ok=true
```

前三行全部围绕 parse229 的参数契约展开。`parse229_missing_peer_type_error_ok=true` 确认只传一个位置参数时根本没进入函数体，Python 参数绑定阶段就抛出内置 TypeError（模块 builtins），消息逐字为 parse229() missing 1 required positional argument: 'peer'。补上第二参后，`parse229_tuple_peer_exact_tuples_ok=true` 证明它返回的是二元组而不是裸端口整数：标准 `229` 三竖线括号串配元组 (203.0.113.7, 21) 得到 (203.0.113.7, 6446)，把定界符换成感叹号的 (!!!12345!) 配元组得到 (198.51.100.9, 12345)，因为定界符取自左括号后的第一个字符，要求右括号前最后一个字符与之一致、且按它切分后恰好五段（形如空、空、空、端口、空），端口取自第四段转整数；闭括号之后追加英文说明文字也不影响括号内解析，仍返回 203.0.113.7 与 8080。与之形成强烈反差的是 `parse229_string_peer_first_char_pitfall_ok=true`：源码直接取 `peer[0]` 却完全不检查 peer 类型，传入字符串 203.0.113.7 得到 (2, 6446)，传 198.51.100.9 得到 (1, 12345)，传 IPv6 字符串 2001:db8::1 同样取到首字符 2，四种输入全都不报错、不告警地返回错主机。这类静默错值比异常危险得多，若下游不校验主机合法性就可能拿着单字符主机去解析或连接。`parse229_error_layering_ok=true` 把四类失败并排锁死：响应前三个字符不是 229（例如 220 开头）抛 error_reply 而不是 error_proto；缺闭合定界符或左右定界符不一致抛 error_proto；两者消息参数都是原始响应串。而括号结构合法、端口段写成 abc 时，检查全部通过后才走到 int 转换，于是抛内置 ValueError（模块 builtins，消息精确为 invalid literal for int() with base 10 后接单引号包裹 abc 的英文文本），ValueError 不属于 ftplib.Error。脚本专门验证了用 (ftplib.Error, ValueError, TypeError) 联合捕获能把不同层级的失败一次接住，这在写容错解析封装时是硬性要求。

接下来两行汇总 getresp 对状态码首字符的分派规律。`getresp_1_2_3_classes_return_ok=true` 一次断言了 14 个代表行（100、110、150 三个 1xx，200、211、220、226、227、230、250、257 八个 2xx，以及 300、331、350 三个 3xx）：它们全部正常返回完整原行字符串——开头三位数字码和前缀空格都保留，比如 257 行返回的是整行而不是路径字符串（要提取路径得另外调 parse257），而 331 这种要求继续输密码的 3xx 在 getresp 里根本不抛异常，行尾的 CRLF 已被 getline 去掉，调用后 lastresp 等于前三位字符。`getresp_4_5_other_raise_and_lastresp_ok=true` 断言了其余六行：421 和 450 抛 error_temp，500 和 530 抛 error_perm，600 和 999 这两个超出标准首字符类别的数字行抛 error_proto，异常消息同样是原行字符串，而且最关键的是抛异常之后读取实例 lastresp 已经是刚收到的 421、450、500 等码——因为源码先写好 self.lastresp 再进入分支 raise。这个顺序给异常处理器留了关键信息：你在 except ftplib.error_temp 或 error_perm 里不需要重新去流里找码，直接读 ftp.lastresp 就能做监控打点；重试策略上，4xx（error_temp，服务暂不可用或文件被占用）适合指数退避有限次重试，5xx（error_perm，未登录或权限路径拒绝）盲目重试只会刷错误日志。

`getresp_does_not_auto_skip_1xx_ok=true` 是协议状态机最容易误用的一条：往流里放 100 Continue preliminary 紧跟 200 Now final OK 两行，调一次 getresp 返回的是 100 那一整行、lastresp 为 100，随后直接读底层流剩余内容能原样读到 200 Now final OK 那一行（说明它没被预读或丢弃）；换新实例连调两次 getresp 才依次拿到 100 与 200 且第二次后流彻底读空。连续两个 1xx 再接 200 的流同理，第一次只拿走 100 First，101 与 200 完整留在后面。所以底层 getresp 的契约是读一个逻辑应答而不是等一个最终完成码；在自定义传输流程里如果期望最终状态，必须写循环判断返回码首字符是否为 1，是就继续调 getresp，直到拿到非 1 开头的应答，高层传输方法正是在外层替你做了这件事。

最后三行覆盖多行结构、畸形行与 voidresp。`multiline_assembly_stop_and_eof_ok=true` 断言了精确返回值：首行 123 加连字符开启多行后，普通文本行、999 开头的其它码行、以及继续以 123 加连字符的中间行全部照收（所以别误以为只有连字符行才收或换码行会终止），直到以 123 加单个空格开头的终止行出现才停止；返回字符串保留首行与终止行的原始前缀，各行之间统一用单个 LF 字符连接成一整段，不带首尾换行，lastresp 为 123，紧接着调 getline 精确读到 AFTER_TRAILING_LINE 证明没有多吞下一行。同一行还验证了只写了起始行和中间行就断流时不会包装成 error_proto，而是原样传播内置 EOFError（args 为空元组），空流直接调 getresp 同样抛 EOFError。`getresp_short_and_nondigit_edges_ok=true` 记录了两个非标准输入边界：只含单个字符 2 的短行居然正常返回字符串 2 且 lastresp 被截成单字符 2（因为分派只看首字符、lastresp 只做前三个字符切片，不过滤长度），所以来自非标准代理或脏数据的 lastresp 不能盲信恒为三位；而以 ABC text 开头的非数字行抛 error_proto、args 为该文本且 lastresp 被设为 ABC。`voidresp_accepts_only_2xx_returns_str_ok=true` 则给出第三层契约：200 OK、211 Status、226 Transfer done 都原样返回响应字符串本身（明确不是 None），lastresp 分别为 200、211、226；而 331 Need pass 与 150 Data open 虽然能在 getresp 层正常返回，到了 voidresp 层却因不属于 2xx 被改判抛出 ftplib.error_reply，消息为原行，lastresp 为 331 或 150。这就是 void 系列方法的语义：不承载业务数据对象、只负责确认命令已完成到 2xx，适合跟在预期 226、200 或 250 收尾的命令后面，而登录密码中间态必须走能容忍 3xx 的 getresp 或上层流程。

## 注意事项与适用边界

- 离线回放必须把 FTP 实例的 connect 替换为抛错守卫且不调用 login 或任何数据传输方法，self.file 只能用 io.StringIO 等文本流，不能传 BytesIO。
- parse227 不校验 IP 段与端口数值范围，parse229 会直接取 peer[0]；两者结果用于连接前必须自行校验端口范围并核对主机地址与预期对端一致。
- 解析器容错捕获建议覆盖 ftplib.Error、内置 ValueError 与 EOFError（必要时再带 TypeError）；只写 except OSError 或 except ValueError 会漏接协议异常。
- 底层 getresp 不会自动跳过 1xx 也不会剥状态码前缀，多行模式遇 EOF 直接抛内置 EOFError；若需最终完成态请循环消费 1xx 或按场景选用 voidresp。

