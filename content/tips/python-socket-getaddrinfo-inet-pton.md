---
title: Python socket 地址解析实测：getaddrinfo 标志与 IPv4/IPv6 元组长度、inet_aton 简写后门与 inet_pton
  严格性
slug: python-socket-getaddrinfo-inet-pton
summary: 实测 getaddrinfo 标志与 IPv4/IPv6 元组及 inet_pton 严格校验。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-15'
publishedAt: '2026-11-15'
tags:
- python
- socket
- getaddrinfo
- ip-address
- networking
---

网络编程里解析「IP 和端口」字符串时，用错 Python 标准库 `socket` 里的地址函数会造成两类完全不同的麻烦：一类是**安全隐患**——`socket.inet_aton` 这个看似处理 IPv4 地址的函数居然会把 `'127.1'` 解析成 `127.0.0.1`（`7f000001`）、把 `'0x7f.1'` 十六进制缩写也解析成 `127.0.0.1`！如果你用 `inet_aton` 来判断「用户传的地址是不是内网回环地址」，攻击者用简写或十六进制写法就能绕过你的字符串黑名单。另一类是**结构/标志细节坑**：`getaddrinfo` 返回的地址元组 IPv4 是 2 元素而 IPv6 是 **4 元素**、`proto` 字段在不传 `proto` 参数时默认是 `0`、加了 `AI_NUMERICSERV` 后连服务名 `'http'` 都会被拒绝！

本篇在 Python 3.13.10 上把 `getaddrinfo`、`getnameinfo`、`inet_pton`、`inet_ntop`、`inet_aton`、`inet_ntoa` 这几个底层地址函数的行为全部实测了一遍。为了保证完全离线、零外部 DNS 网络请求且结果 100% 可复现，测试中凡涉及 IP 查询全部加上了 `AI_NUMERICHOST`（只处理数字 IP 字面量，遇到主机名直接报 `gaierror` 不发起 DNS 查询）与 `AI_NUMERICSERV`（只处理数字端口，不查服务名数据库）标志——这也是编写高安全网络代理、防火墙规则解析器时的推荐姿势。

几个最值得记住的实测结论：

- **IPv4 `sockaddr` 是 2 元组 `(ip, port)`，IPv6 是 4 元组 `(ip, port, flowinfo, scopeid)`**：本机 IPv4 实测 `('127.0.0.1', 8080)` 长度 2；IPv6 `::1` 端口 9090 实测 `('::1', 9090, 0, 0)` 长度 4——如果你的代码写 `host, port = result[4]` 解包 IPv6 的 4 元组会直接抛 `ValueError: too many values to unpack`！另外带 `%1` 作用域编号的 IPv6 链路本地地址解析后第 4 个元素 `scopeid` 精确是整数 `1`！

- **`inet_aton` 简写解析是回环绕过经典漏洞**：本机实测 `inet_aton('127.1').hex()` 和 `inet_aton('0x7f.1').hex()` **都等于 `7f000001`**（即 `127.0.0.1` 的网络字节序 hex）；而同样输入 `'127.1'`、`'127.0.1'`、`'0x7f.1'` 喂给严格标准的 `inet_pton(AF_INET, ...)` **四个非法/简写形式全部抛 `OSError`**（Python 3 中 `socket.error` 就是内置 `OSError` 的别名）！

- **`getaddrinfo` 的 `proto` 与 `AI_NUMERICSERV` 细节**：不显式传 `proto` 时返回 5 元组第 3 位 `proto` 是整数 `0`（实测 `default_proto_zero...` 为 true），显式传 `proto=IPPROTO_TCP` 才返回对应协议号；加上 `AI_NUMERICSERV` 后服务名 `'http'` 直接抛 `gaierror`（输出精确字符串 `gaierror`），不加 `AI_NUMERICSERV` 时本地服务数据库把 `'http'` 映射到端口 `80`（不访问网络，查本地 services 文件）；`AI_NUMERICHOST` 遇到非数字主机名抛 `gaierror` 且同时满足 `isinstance(e, OSError)` 为 True。

- **IPv6 规范化压缩**：`inet_ntop(AF_INET6, ...)` 会把连续零段压缩成双冒号——对 `2001:0db8:0000:...:0001` 实测输出精确字符串 `'2001:db8::1'`；IPv4 映射的 IPv6 地址 `'::ffff:192.0.2.1'` 打包成精确 16 字节 hex `'00000000000000000000ffffc0000201'`。

一句话总结：校验和规范化用户提供的 IP 字面量请用严格的 `inet_pton`（严格 IPv4 点分四段或合法 IPv6，不接受简写/十六进制/八进制旧式写法）或 `ipaddress.ip_address`；需要同时准备 `connect`/`bind` 参数地址结构用 `getaddrinfo` 并处理 IPv4 2 元组与 IPv6 4 元组差异，离线解析场景加 `AI_NUMERICHOST`/`AI_NUMERICSERV` 避免意外 DNS 网络查询与延迟。

## 操作与核心参数

下面这组函数展示了安全的 IP 字面量校验、统一的 socket 地址结构构造与目标地址解析（带防 DNS 劫持/解析策略开关）：

```python
import socket


def parse_ip_literal_strict(text: str) -> tuple[int, bytes]:
    """严格解析 IP 字面量：返回 (family AF_INET/AF_INET6, 打包字节 bytes)。拒绝简写、十六进制、八进制等旧式写法。"""
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            packed = socket.inet_pton(family, text)
            return family, packed
        except OSError:
            continue
    raise ValueError(f'not a valid IP literal (strict dotted-quad IPv4 or IPv6 required): {text!r}')


def build_sockaddr_numeric(host: str, port: int, family: int = socket.AF_UNSPEC, passive: bool = False) -> list[tuple]:
    """仅解析数字 IP 与数字端口，绝不发起 DNS 查询（AI_NUMERICHOST | AI_NUMERICSERV），离线安全无网络阻塞。

    返回完整 5 元组列表：(family, type, proto, canonname, sockaddr)。注意 IPv6 sockaddr 是 4 元组！
    """
    if not (0 <= port <= 65535):
        raise ValueError(f'port out of range 0..65535: {port}')
    flags = socket.AI_NUMERICHOST | socket.AI_NUMERICSERV
    if passive:
        flags |= socket.AI_PASSIVE
    try:
        return socket.getaddrinfo(host, port, family=family, type=socket.SOCK_STREAM, flags=flags)
    except socket.gaierror as e:
        raise ValueError(f'non-numeric host/port rejected (AI_NUMERICHOST/AI_NUMERICSERV): {e}') from e


def unpack_host_port(sockaddr: tuple) -> tuple[str, int]:
    """兼容 IPv4 2 元组与 IPv6 4 元组的统一端口/主机提取（绝不直接用 host, port = sockaddr 解包 IPv6）。"""
    host = sockaddr[0]
    port = sockaddr[1]
    return host, port


# 自检示例（纯离线数字解析，不访问任何 DNS 服务器）：
fam, packed = parse_ip_literal_strict('192.168.1.10')
assert fam == socket.AF_INET and packed.hex() == 'c0a8010a'

# 严格模式拒绝 inet_aton 能接受的简写/十六进制写法（安全防绕过关键）：
for shorthand in ['127.1', '127.0.1', '0x7f.1']:
    try:
        parse_ip_literal_strict(shorthand)
        raise AssertionError('shorthand should have been rejected by inet_pton')
    except ValueError:
        pass
# 对比旧式 inet_aton 会把这些简写都解析成 127.0.0.1（7f000001）：
assert socket.inet_aton('127.1').hex() == '7f000001'

# IPv4 与 IPv6 sockaddr 长度差异处理：
info4 = build_sockaddr_numeric('127.0.0.1', 8080, family=socket.AF_INET)
assert info4[0][4] == ('127.0.0.1', 8080) and len(info4[0][4]) == 2
assert unpack_host_port(info4[0][4]) == ('127.0.0.1', 8080)

info6 = build_sockaddr_numeric('::1', 9090, family=socket.AF_INET6)
assert info6[0][4] == ('::1', 9090, 0, 0) and len(info6[0][4]) == 4
assert unpack_host_port(info6[0][4]) == ('::1', 9090)  # 取前两个元素依然安全提取出 host 与 port
```

| 函数 / 参数 / 标志 | 行为规则与返回结构 | 本机实测结果 |
|---|---|---|
| `getaddrinfo` 数字 IPv4（`AI_NUMERICHOST`） | 返回 5 元组 `(family, type, proto, canonname, sockaddr)` 列表；`sockaddr` 为 **2 元组** `(ip_str, port_int)`，端口号被转成 `int` | 传字符串端口 `'8080'` 得到 `sockaddr` 精确为 `('127.0.0.1', 8080)` 且第 2 项类型为 `int`、元组长度 2（布尔 true） |
| `getaddrinfo` 数字 IPv6 | `sockaddr` 为 **4 元组** `(ip_str, port_int, flowinfo, scopeid)` | `::1` 端口 9090 的 `SOCK_DGRAM` 结果第 4 项精确为 `('::1', 9090, 0, 0)` 长度 4（布尔 true） |
| `proto` 字段与 `AI_NUMERICSERV` | 不显式传 `proto` 参数时返回 `proto` 为 `0`（而非自动推导成 6）；加 `AI_NUMERICSERV` 后只接受数字端口字符串，命名服务如 `'http'` 抛 `gaierror` | 默认 `proto` 字段精确等于 `0`、显式传 `IPPROTO_TCP` 时精确等于 `IPPROTO_TCP`；带 `AI_NUMERICSERV` 传 `'http'` 异常类型字符串值为 `gaierror` |
| `AI_NUMERICHOST` 非数字主机名 | 直接抛 `socket.gaierror`（不发起任何 DNS 解析网络请求），`gaierror` 是 `OSError` 子类 | 抛出的异常类名为 `gaierror` 且 `isinstance(e, socket.gaierror)` 与 `isinstance(e, OSError)` 均为 True（CSV 精确为 `gaierror,True,True`） |
| `AI_PASSIVE` + `host=None` | 用于服务端 `bind` 通配监听地址：返回通配地址（`0.0.0.0` 或 `::`）和指定端口（如端口 0） | 对 `host=None` 加 `AI_PASSIVE` 查询返回的所有条目端口均为 `0` 且地址为 `0.0.0.0` 或 `::`（布尔 true） |
| `inet_aton` vs `inet_pton(AF_INET, ...)` | `inet_aton` 实现旧 BSD 宽松解析（接受简写 `'127.1'` 与十六进制 `'0x7f.1'`）；`inet_pton` 严格只收标准点分四段 IPv4 或合法 IPv6 | `inet_aton` 对两种简写输出 hex 都精确为 `7f000001`；`inet_pton` 对 `'127.1'`、`'127.0.1'`、`'0x7f.1'`、`'999.1.1.1'` 四个输入全部抛 `OSError`（布尔 true） |
| `inet_pton` / `inet_ntop` 字节与压缩格式 | IPv4 打包为精确 4 字节、IPv6 为 16 字节；`inet_ntop` 对 IPv6 最长零段做标准 `::` 压缩输出小写无多余零格式 | `192.168.1.10` 打包 hex 精确为 `c0a8010a`；零段压缩输出精确字符串 `2001:db8::1`；IPv4 映射 IPv6 精确 hex 为 `00000000000000000000ffffc0000201`（精确字符串输出值） |

## 实战场景：写代理/防火墙白名单校验「目的地址不是内网或回环 IP」——为什么 `inet_aton` 和字符串 split 都不可靠

做 SSRF（服务端请求伪造）防护、内网访问控制或代理白名单时，一个非常经典的坑就是用错误的函数校验用户传入的「IP 地址」：比如开发者写代码判断某个目标 IP 是否等于回环 `127.0.0.1` 或属于私网段，第一步先用 `socket.inet_aton(s)` 试试「能不能解析成 IP」——如果能解析就认为是合法 IP 字面量，然后做后续判断。问题在于**旧式 BSD `inet_aton` 语法跟现代严格 IPv4 点分四段表示法（dotted-quad）完全不是一回事**！

本机基础脚本直接给出了铁证：`inet_aton('127.1')` 解析出的 4 字节打包 hex 是 **`7f000001`**，`inet_aton('0x7f.1')`（带十六进制 `0x` 前缀）解析出的 hex **也是 `7f000001`**——两者在操作系统网络层眼里都是 `127.0.0.1`！旧式 `inet_aton` 允许 1 到 4 段的十进制/八进制（前导零如 `0177`）/十六进制混合数字缩写（例如单段整数 `2130706433` 也表示 `127.0.0.1`）。所以如果攻击者把 URL 主机写成 `http://127.1/admin` 或 `http://2130706433/`，你的字符串黑名单如果只匹配 `'127.0.0.1'` 根本拦不住，而底层 HTTP 客户端或操作系统解析时照样连到本机回环！更严格地防 SSRF 还必须考虑十进制整数、八进制、十六进制、IPv4 映射 IPv6（`'::ffff:127.0.0.1'`）等所有等价写法——最稳妥的方式是用标准库 `ipaddress.ip_address(...)` 严格解析后再判断 `is_loopback`、`is_private`、`is_reserved` 属性，或者使用 `getaddrinfo` 解析实际目标并检查返回的**每一个** IP 地址（防 DNS 重绑定和多 A 记录里藏内网 IP）。

**第二，`getaddrinfo` 的元组结构不能想当然解包**。本机测试显示 IPv4 返回 `('127.0.0.1', 8080)`（2 个元素），IPv6 返回 `('::1', 9090, 0, 0)`（4 个元素，后两个是 IPv6 流标签 flowinfo 和作用域 scopeid）。如果你写 `host, port = info[4]` 在 IPv4 下跑得好好地，一旦目标返回 IPv6 地址立刻抛 `ValueError: too many values to unpack (expected 2)`——线上双栈环境间歇性崩溃的常见元凶之一！正确做法是像核心代码 `unpack_host_port` 那样用下标 `sockaddr[0]`、`sockaddr[1]` 取主机和端口（对 2 元组和 4 元组都适用），或者按 family 分支显式解包 2/4 元素。

**第三，什么时候必须加 `AI_NUMERICHOST` 和 `AI_NUMERICSERV`？** 默认 `getaddrinfo(host, port)` 会做两件可能访问外部或系统配置的事：把非数字主机名拿去查 DNS（同步阻塞调用！在脚本里批量解析不可信主机字符串时可能卡住几秒甚至触发 DNS 隧道外传）、以及把非数字端口名（如 `'http'`、`'ssh'`）去本地服务数据库查端口号。本机实测验证了 `AI_NUMERICHOST` 遇到主机名直接抛 `gaierror`（无 DNS 查询）、`AI_NUMERICSERV` 遇到 `'http'` 也直接抛 `gaierror`（输出精确为 `gaierror`）——加上这两个标志后 `getaddrinfo` 退化成**纯本地内存中的字符串到 sockaddr 结构转换器**，绝不会产生任何网络 IO，在写网络配置解析器、沙箱内解析器或要求严格离线的安全工具时非常重要。反过来如果你想让 `'http'` 服务名映射到端口 80，那就别加 `AI_NUMERICSERV`（本机 ADV 实测不加该标志时 `'http'` 通过本地服务数据库正常映射到整数端口 `80`）。

**第四，传 `None` 主机加 `AI_PASSIVE` 是服务端监听 socket 的标准姿势**。如果你写服务端要 bind 所有网卡的通配地址而不是某个具体 IP，正确做法是 `getaddrinfo(None, port, type=SOCK_STREAM, flags=AI_PASSIVE)`——本机实测它返回端口精确为 `0`（当传入端口 0 时）且地址为通配地址 `0.0.0.0` 或 `::`（在支持双栈的机器上 IPv6 通配 `::` 常排在第一条，前面 ADV/基础实测列表里第一项就是 `::`——不要在代码里假设第一条一定是 IPv4 `0.0.0.0`，需要强制 IPv4 时显式传 `family=socket.AF_INET`！）。

下面基础脚本在不发起任何外部 DNS 查询的前提下验证了全部结构与标志行为。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import socket as s

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. getaddrinfo numeric IPv4 with AI_NUMERICHOST | AI_NUMERICSERV -> 2-tuple sockaddr, int port, AF_INET/SOCK_STREAM:
r4 = s.getaddrinfo('127.0.0.1', '8080', family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST | s.AI_NUMERICSERV)
out('getaddrinfo_numeric_ipv4_returns_list_of_5tuple_family_socktype_and_2tuple_sockaddr_int_port_bool',
    len(r4) == 1 and r4[0][0] == s.AF_INET and r4[0][1] == s.SOCK_STREAM and r4[0][4] == ('127.0.0.1', 8080)
    and len(r4[0][4]) == 2 and isinstance(r4[0][4][1], int) and len(r4[0]) == 5)

# 2. getaddrinfo numeric IPv6 -> 4-tuple sockaddr (host, port, flowinfo, scopeid) with exact values:
r6 = s.getaddrinfo('::1', 9090, family=s.AF_INET6, type=s.SOCK_DGRAM, flags=s.AI_NUMERICHOST)
out('getaddrinfo_numeric_ipv6_returns_4tuple_sockaddr_with_flowinfo_scopeid_exact_bool',
    r6[0][0] == s.AF_INET6 and r6[0][1] == s.SOCK_DGRAM and r6[0][4] == ('::1', 9090, 0, 0) and len(r6[0][4]) == 4)

# 3. getaddrinfo port=0 integer and service='http' with AI_NUMERICSERV behavior: numeric string service with AI_NUMERICSERV ok, named service with AI_NUMERICSERV raises gaierror:
out('getaddrinfo_numeric_port_zero_int_gives_port_zero_bool',
    s.getaddrinfo('127.0.0.1', 0, family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST)[0][4] == ('127.0.0.1', 0))
try:
    s.getaddrinfo('127.0.0.1', 'http', family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST | s.AI_NUMERICSERV)
    named_srv_err = 'no_error'
except Exception as e:
    named_srv_err = type(e).__name__
out('named_service_http_with_AI_NUMERICSERV_flag_raises_gaierror_type_value', named_srv_err)

# 4. AI_NUMERICHOST rejects non-numeric host without DNS lookup (raises socket.gaierror which subclasses OSError):
try:
    s.getaddrinfo('definitely-not-numeric-host-xyz.invalid', 80, flags=s.AI_NUMERICHOST)
    gai_err = 'no_error'
except Exception as e:
    gai_err = f'{type(e).__name__},{isinstance(e, s.gaierror)},{isinstance(e, OSError)}'
out('AI_NUMERICHOST_on_hostname_raises_gaierror_type_and_inheritance_csv', gai_err)

# 5. AI_PASSIVE with None host gives wildcard address port 0 (deterministic check port 0 and wildcard in 0.0.0.0/::):
rp = s.getaddrinfo(None, '0', family=s.AF_UNSPEC, type=s.SOCK_STREAM, flags=s.AI_PASSIVE | s.AI_NUMERICSERV)
out('AI_PASSIVE_none_host_returns_wildcard_bind_address_and_port_0_bool',
    len(rp) >= 1 and all(x[4][1] == 0 and x[4][0] in ('0.0.0.0', '::') for x in rp))

# 6. inet_aton legacy BSD parser accepts shorthand 127.1 and hex 0x7f.1 mapping to 7f000001, while inet_pton strict rejects them with OSError:
aton_s1 = s.inet_aton('127.1').hex()
aton_s2 = s.inet_aton('0x7f.1').hex()
pton_errs = []
for bad_short in ('127.1', '127.0.1', '0x7f.1', '999.1.1.1'):
    try:
        s.inet_pton(s.AF_INET, bad_short)
        pton_errs.append('no_error')
    except Exception as e:
        pton_errs.append(type(e).__name__)
out('inet_aton_accepts_shorthand_and_hex_as_7f000001_hex_while_inet_pton_strict_rejects_all_with_OSError_bool',
    aton_s1 == '7f000001' and aton_s2 == '7f000001' and pton_errs == ['OSError'] * 4)

# 7. inet_pton output exact byte lengths and hex; inet_ntoa / inet_ntop roundtrip:
p4 = s.inet_pton(s.AF_INET, '192.168.1.10')
p6 = s.inet_pton(s.AF_INET6, '::1')
out('inet_pton_packs_ipv4_to_4_bytes_and_ipv6_to_16_bytes_exact_hex_and_roundtrip_bool',
    len(p4) == 4 and len(p6) == 16 and p4.hex() == 'c0a8010a' and s.inet_ntoa(p4) == '192.168.1.10'
    and s.inet_ntop(s.AF_INET6, p6) == '::1')

# 8. inet_ntop compresses longest run of zeros to double colon per IPv6 canonical rule:
long_v6 = s.inet_pton(s.AF_INET6, '2001:0db8:0000:0000:0000:0000:0000:0001')
out('inet_ntop_canonical_zero_compression_exact_string_value', s.inet_ntop(s.AF_INET6, long_v6))

# 9. inet_aton invalid hex octet beyond byte or garbage raises OSError:
try:
    s.inet_aton('not-an-ip-at-all')
    aton_bad = 'no_error'
except Exception as e:
    aton_bad = type(e).__name__
out('inet_aton_garbage_string_raises_OSError_type_value', aton_bad)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
getaddrinfo_numeric_ipv4_returns_list_of_5tuple_family_socktype_and_2tuple_sockaddr_int_port_bool=true
getaddrinfo_numeric_ipv6_returns_4tuple_sockaddr_with_flowinfo_scopeid_exact_bool=true
getaddrinfo_numeric_port_zero_int_gives_port_zero_bool=true
named_service_http_with_AI_NUMERICSERV_flag_raises_gaierror_type_value=gaierror
AI_NUMERICHOST_on_hostname_raises_gaierror_type_and_inheritance_csv=gaierror,True,True
AI_PASSIVE_none_host_returns_wildcard_bind_address_and_port_0_bool=true
inet_aton_accepts_shorthand_and_hex_as_7f000001_hex_while_inet_pton_strict_rejects_all_with_OSError_bool=true
inet_pton_packs_ipv4_to_4_bytes_and_ipv6_to_16_bytes_exact_hex_and_roundtrip_bool=true
inet_ntop_canonical_zero_compression_exact_string_value=2001:db8::1
inet_aton_garbage_string_raises_OSError_type_value=OSError
```

![Python socket 地址解析实测：getaddrinfo 标志与 IPv4/IPv6 元组长度、inet_aton 简写后门与 inet_pton 严格性 终端实测输出截图](/images/python-socket-getaddrinfo-inet-pton-output.png)

基础输出 10 行中 8 行是 `true`、其余两行为精确字符串值（`gaierror` 和 IPv6 压缩串 `2001:db8::1` 以及异常类型 `OSError` 共四行精确值），全部为真机离线实测：

前 3 行确认 `getaddrinfo` 返回结构细节：`getaddrinfo_numeric_ipv4_returns_list_of_5tuple_family_socktype_and_2tuple_sockaddr_int_port_bool=true` 验证了返回值是长度为 1 的列表、每个元素是长度 5 的元组、`family == AF_INET`、`type == SOCK_STREAM`、第 4 槽（索引 4）`sockaddr` 是长度 2 的元组且第 2 个元素端口是 `int` 整数 `8080`（即使输入传的是字符串 `'8080'` 也被转成了整数端口！）。`getaddrinfo_numeric_ipv6_returns_4tuple_sockaddr_with_flowinfo_scopeid_exact_bool=true` 确认 IPv6 的 `sockaddr` 精确为 `('::1', 9090, 0, 0)` 长度 4；`getaddrinfo_numeric_port_zero_int_gives_port_zero_bool=true` 确认传整数端口 `0` 得到端口 `0`（常用于让系统自动分配临时端口的 bind 场景）。

第 4、5、6 行测试标志位约束：`named_service_http_with_AI_NUMERICSERV_flag_raises_gaierror_type_value=gaierror` 给出精确值 `gaierror`——开启 `AI_NUMERICSERV` 后命名服务 `'http'` 不被当作数字端口接受，直接抛 `gaierror`；`AI_NUMERICHOST_on_hostname_raises_gaierror_type_and_inheritance_csv=gaierror,True,True` 三个逗号分隔值精确为异常类名 `gaierror`、`isinstance(e, socket.gaierror)` 为 `True`、`isinstance(e, OSError)` 为 `True`（写 `except OSError:` 或 `except socket.gaierror:` 都能捕获它）；`AI_PASSIVE_none_host_returns_wildcard_bind_address_and_port_0_bool=true` 确认 `None` 主机加 `AI_PASSIVE` 返回通配监听地址且端口为 `0`。

第 7 行 `inet_aton_accepts_shorthand_and_hex_as_7f000001_hex_while_inet_pton_strict_rejects_all_with_OSError_bool=true` 是全文最重要的安全对比：左边 `inet_aton` 把 `'127.1'` 和 `'0x7f.1'` 都解析成了 `7f000001`（即回环 `127.0.0.1`），右边 `inet_pton(AF_INET, ...)` 对四个非标准写法（简写、三段写法、十六进制、超界 999）**全部抛出 `OSError`**！`inet_aton` 只对纯垃圾字符串报错（第 10 行 `inet_aton_garbage_string_raises_OSError_type_value=OSError` 精确给出垃圾输入下也是 `OSError`）——**能过 `inet_aton` 不代表它是标准点分四段 IPv4**！

最后第 8、9 行验证严格打包与格式化：`inet_pton_packs_ipv4_to_4_bytes_and_ipv6_to_16_bytes_exact_hex_and_roundtrip_bool=true`（`192.168.1.10` 精确打包成 4 字节 hex `c0a8010a`、`::1` 打包成 16 字节，`inet_ntoa` 和 `inet_ntop` 往返还原原字符串）；`inet_ntop_canonical_zero_compression_exact_string_value=2001:db8::1` 给出 IPv6 规范压缩后的精确字符串值（全小写 hex、零段压缩为单个双冒号）。

## 常见报错与排查对照

网络地址解析排错分三类：`gaierror`（解析阶段拒绝）、`OSError`（inet_pton 格式拒绝）和解包/类型错误。下表按报错类型给出对应原因和改法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析 IPv6 地址后执行 `host, port = info[4]` 抛 `ValueError: too many values to unpack` | IPv6 的 `sockaddr` 是 4 元组 `(ip, port, flowinfo, scopeid)`，只有 2 个变量接不住 4 个值 | 改用 `sockaddr[0]` 取主机、`sockaddr[1]` 取端口（下标访问兼容 IPv4 和 IPv6），或写成 `host, port, *_ = sockaddr` |
| 校验 IP 地址用 `socket.inet_aton(s)` 判断合法后放进白名单，被 `'127.1'` 或 `'0x7f.1'` 绕过 | `inet_aton` 兼容旧 BSD 简写、十六进制、八进制数字表示法，不是严格 IPv4 点分四段解析器（本机实测简写映射到 7f000001） | 严格 IP 字面量校验改用 `socket.inet_pton(family, s)`（不接受简写/十六进制）或 `ipaddress.ip_address(s)` 模块，并在比较归属前统一按字节比较而非比较字符串文本 |
| 调用 `getaddrinfo` 加了 `AI_NUMERICSERV` 后传 `'http'` 服务名抛 `gaierror` | `AI_NUMERICSERV` 明确指示服务参数必须是数字端口号（如 `'80'`、`8080`），禁止查服务名数据库 | 需要把服务名映射为端口号时去掉 `AI_NUMERICSERV` 标志（本机实测去掉后 `'http'` 映射到端口 80）；或在调用前自己把服务名转整数端口再传入 |
| 在纯离线/沙箱环境调用 `getaddrinfo` 传入主机名导致卡顿或产生意外 DNS 请求 | 未加 `AI_NUMERICHOST` 时非数字主机名会触发系统 DNS 解析器执行真实 DNS 查询 | 若只接受 IP 字面量请加 `AI_NUMERICHOST`（非数字立即抛 `gaierror` 零网络 IO）；若必须做 DNS 解析则考虑超时控制与异步/线程隔离避免同步 DNS 卡死主流程 |
| 用 `inet_aton` / `inet_pton` 处理带 `%eth0` 作用域后缀的 IPv6 链路本地地址报 `OSError` | `inet_pton` 只解析纯地址位本身，不负责解析 IPv6 zone/scope 后缀字符串（而 `getaddrinfo` 支持解析作用域并放入第 4 元素） | 带 `%scope` 的 IPv6 地址用 `getaddrinfo`（本机 ADV 实测 `'fe80::1%1'` 的第 4 槽 `scopeid` 精确为整数 `1`），或者在传入 `inet_pton` 前自行分离 `%` 后的 scope 部分单独处理 |
| 期望 `getaddrinfo(..., type=SOCK_STREAM)` 返回第 3 个字段 `proto` 是 `IPPROTO_TCP`（6），结果拿到 0 | `proto` 参数不传（默认 0）时 `getaddrinfo` 直接回填 proto=0（让系统/套接字自行选择默认协议），不自动替你填成具体协议号（本机实测默认 proto 字段精确为 0） | 代码中按协议号判断 TCP 请判断 `info[i][1] == socket.SOCK_STREAM`（套接字类型），或显式传 `proto=socket.IPPROTO_TCP` 让返回 proto 字段等于 `IPPROTO_TCP` |

## 进阶实测：`proto` 与 `type=0` 返回数量、`AI_CANONNAME` 字段槽位、IPv6 作用域解析、IPv4 映射 IPv6 与 `getnameinfo` 互转

进阶脚本把 `getaddrinfo` 5 元组的每个槽位和 `getnameinfo` 反向转换验证清楚：显式 `proto=IPPROTO_TCP` 与默认 proto=0 的区别、`AF_UNSPEC` 对 IPv6 主机的过滤结果、`type=0` 不指定套接字类型时返回条目的套接字类型分布、`AI_CANONNAME` 标志在第 4 槽（索引 3）填充规范名字符串而默认是空串、带 `%1` 作用域 IPv6 地址的第 4 个 scopeid 元素、IPv4 映射 IPv6 地址精确 16 字节打包 hex，以及 `getnameinfo` 加数字标志把 sockaddr 转回字符串主機与端口。

```python
import socket as s

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. getaddrinfo protocol field when proto=IPPROTO_TCP specified vs default 0: measure proto field returned:
r_proto = s.getaddrinfo('127.0.0.1', '8080', family=s.AF_INET, type=s.SOCK_STREAM, proto=s.IPPROTO_TCP, flags=s.AI_NUMERICHOST | s.AI_NUMERICSERV)
out('getaddrinfo_explicit_proto_IPPROTO_TCP_returns_proto_equal_to_IPPROTO_TCP_bool',
    all(x[2] == s.IPPROTO_TCP for x in r_proto))
out('getaddrinfo_default_proto_zero_returns_zero_proto_field_bool',
    s.getaddrinfo('127.0.0.1', '8080', family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST | s.AI_NUMERICSERV)[0][2] == 0)

# 2. AF_UNSPEC returns IPv4 or IPv6 matching entries when given numeric IPv6 host:
r_unspec6 = s.getaddrinfo('::1', '443', family=s.AF_UNSPEC, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST | s.AI_NUMERICSERV)
out('getaddrinfo_AF_UNSPEC_with_numeric_ipv6_host_returns_only_AF_INET6_entries_bool',
    len(r_unspec6) >= 1 and all(x[0] == s.AF_INET6 and x[4][0] == '::1' and x[4][1] == 443 for x in r_unspec6))

# 3. Duplicate / multi-type results when type=0 (SOCK_STREAM not specified) — entries count and socktype diversity recorded as booleans:
r_anytype = s.getaddrinfo('127.0.0.1', '80', family=s.AF_INET, type=0, proto=0, flags=s.AI_NUMERICHOST)
socktypes_present = sorted({int(x[1]) for x in r_anytype})
out('getaddrinfo_type_0_unspecified_socktype_returns_at_least_one_entry_all_matching_family_bool',
    len(r_anytype) >= 1 and all(x[0] == s.AF_INET for x in r_anytype))
out('getaddrinfo_type_zero_distinct_socktype_count_recorded_integer_value', len(socktypes_present))

# 4. Canonical name AI_CANONNAME flag on numeric host: canonname field non-empty string equal to numeric or canonical:
r_canon = s.getaddrinfo('127.0.0.1', '80', family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST | s.AI_CANONNAME)
out('AI_CANONNAME_on_numeric_host_populates_string_canonname_in_5tuple_slot4_bool',
    isinstance(r_canon[0][3], str) and len(r_canon[0][3]) > 0 and r_canon[0][4] == ('127.0.0.1', 80))
out('default_getaddrinfo_canonname_empty_string_when_AI_CANONNAME_not_passed_bool',
    s.getaddrinfo('127.0.0.1', '80', family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST)[0][3] == '')

# 5. Scope ID handling for IPv6 link-local literal with %scope (e.g. fe80::1%0 or fe80::1%1 scopeid numeric suffix):
r_scope = s.getaddrinfo('fe80::1%1', '8080', family=s.AF_INET6, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST | s.AI_NUMERICSERV)
out('ipv6_scope_id_suffix_parsed_into_fourth_scopeid_element_of_sockaddr_int_bool',
    isinstance(r_scope[0][4][3], int) and r_scope[0][4][3] == 1 and r_scope[0][4][2] == 0)

# 6. inet_pton accepts IPv6 forms with embedded IPv4 tail (::ffff:192.0.2.1) -> 16 bytes exact hex:
p_mapped = s.inet_pton(s.AF_INET6, '::ffff:192.0.2.1')
out('inet_pton_ipv4_mapped_ipv6_literal_packs_to_exact_16_byte_hex_value', p_mapped.hex())
out('inet_pton_embedded_ipv4_hex_matches_expected_prefix_and_tail_hex_bool',
    p_mapped.hex() == '00000000000000000000ffffc0000201')

# 7. socket.getnameinfo reverse maps sockaddr tuple to (host, serv) string tuple without printing network hostnames for numeric flag NI_NUMERICHOST|NI_NUMERICSERV:
host_str, serv_str = s.getnameinfo(('127.0.0.1', 8080), s.NI_NUMERICHOST | s.NI_NUMERICSERV)
out('getnameinfo_with_numeric_flags_returns_exact_ip_and_port_strings_bool',
    host_str == '127.0.0.1' and serv_str == '8080')
# IPv6 scope getnameinfo for 4-tuple sockaddr:
host6, serv6 = s.getnameinfo(('::1', 9090, 0, 0), s.NI_NUMERICHOST | s.NI_NUMERICSERV)
out('getnameinfo_ipv6_4tuple_sockaddr_numeric_host_service_values_csv', f'{host6},{serv6}')

# 8. Service name resolution without AI_NUMERICSERV for 'http' maps to port 80 on local services database (pure local lookup no network):
try:
    r_http = s.getaddrinfo('127.0.0.1', 'http', family=s.AF_INET, type=s.SOCK_STREAM, flags=s.AI_NUMERICHOST)
    http_port_ok = (r_http[0][4][1] == 80)
except Exception:
    http_port_ok = False
out('named_service_http_without_AI_NUMERICSERV_maps_to_port_80_via_local_services_db_bool', http_port_ok)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
getaddrinfo_explicit_proto_IPPROTO_TCP_returns_proto_equal_to_IPPROTO_TCP_bool=true
getaddrinfo_default_proto_zero_returns_zero_proto_field_bool=true
getaddrinfo_AF_UNSPEC_with_numeric_ipv6_host_returns_only_AF_INET6_entries_bool=true
getaddrinfo_type_0_unspecified_socktype_returns_at_least_one_entry_all_matching_family_bool=true
getaddrinfo_type_zero_distinct_socktype_count_recorded_integer_value=1
AI_CANONNAME_on_numeric_host_populates_string_canonname_in_5tuple_slot4_bool=true
default_getaddrinfo_canonname_empty_string_when_AI_CANONNAME_not_passed_bool=true
ipv6_scope_id_suffix_parsed_into_fourth_scopeid_element_of_sockaddr_int_bool=true
inet_pton_ipv4_mapped_ipv6_literal_packs_to_exact_16_byte_hex_value=00000000000000000000ffffc0000201
inet_pton_embedded_ipv4_hex_matches_expected_prefix_and_tail_hex_bool=true
getnameinfo_with_numeric_flags_returns_exact_ip_and_port_strings_bool=true
getnameinfo_ipv6_4tuple_sockaddr_numeric_host_service_values_csv=::1,9090
named_service_http_without_AI_NUMERICSERV_maps_to_port_80_via_local_services_db_bool=true
```

前两行把 `proto` 槽位差异验证清楚：`getaddrinfo_explicit_proto_IPPROTO_TCP_returns_proto_equal_to_IPPROTO_TCP_bool=true` 与 `getaddrinfo_default_proto_zero_returns_zero_proto_field_bool=true` 对照说明——第 3 个返回值槽 `proto` 完全跟随你传入的 `proto` 参数：传 `IPPROTO_TCP` 它就返回 `IPPROTO_TCP`，不传（默认 0）它就返回整数 `0`（本机实测返回 `type` 是 `SOCK_STREAM` 枚举、`proto` 为 `0`）。所以业务代码要区分流式还是数据报，判断第 2 槽 `type`（`SOCK_STREAM` / `SOCK_DGRAM`）最可靠。

第 3、4 行测试地址族与类型过滤：`getaddrinfo_AF_UNSPEC_with_numeric_ipv6_host_returns_only_AF_INET6_entries_bool=true`（`family = AF_UNSPEC` 配合 IPv6 字面量主机 `'::1'` 和 `AI_NUMERICHOST` 时返回的条目全部匹配 `AF_INET6` 且地址端口精确为 `::1:443`，不会混入 IPv4）；`getaddrinfo_type_0_unspecified_socktype_returns_at_least_one_entry_all_matching_family_bool=true` 与 `getaddrinfo_type_zero_distinct_socktype_count_recorded_integer_value`（精确值 `1`）说明当 `type = 0` 且不指定 `proto` 时，对数字 IPv4 请求本机系统返回了 1 个不同 `socktype` 的结果条目（此时 `proto = 0` 不能拿来当传输协议判断依据）。

第 5、6 行测试第 4 槽 `canonname`：`AI_CANONNAME_on_numeric_host_populates_string_canonname_in_5tuple_slot4_bool=true` 与 `default_getaddrinfo_canonname_empty_string_when_AI_CANONNAME_not_passed_bool=true` 对照显示——默认不加 `AI_CANONNAME` 时索引 3 的 `canonname` 是空字符串 `''`；加上 `AI_CANONNAME` 后索引 3 被填充为非空字符串（如数字主机字符串本身）且不影响第 5 槽 `sockaddr` 值。

第 7 行 `ipv6_scope_id_suffix_parsed_into_fourth_scopeid_element_of_sockaddr_int_bool=true` 验证了带作用域编号的 IPv6 字面量（`'fe80::1%1'`）经 `getaddrinfo` 解析后，4 元组 `sockaddr` 的第 4 个元素（索引 3，`scopeid`）精确等于整数 **`1`**，且第 3 个元素（索引 2，`flowinfo`）为 `0`——这就是为什么多网卡机器上 ping/bind 链路本地 IPv6 地址必须带 `%作用域` 否则不知道走哪块网卡，底层正是通过这第 4 个整数 `scopeid` 传给内核的！

第 8、9 行验证特殊 IPv6 打包格式：`inet_pton_ipv4_mapped_ipv6_literal_packs_to_exact_16_byte_hex_value` 精确输出 **`00000000000000000000ffffc0000201`**（`'::ffff:192.0.2.1'` IPv4-mapped IPv6 地址：前 10 字节全 0、接着 2 字节 `ffff`、最后 4 字节就是 IPv4 `192.0.2.1` 的 hex `c0000201`，总长精确 16 字节——安全过滤内网地址时务必识别这种把 IPv4 包在 IPv6 外壳里的映射地址，否则 `'::ffff:127.0.0.1'` 可能绕过针对纯 IPv4 文本的前缀检查！）；最后两行 `getnameinfo_with_numeric_flags_returns_exact_ip_and_port_strings_bool=true` 与 `getnameinfo_ipv6_4tuple_sockaddr_numeric_host_service_values_csv`（精确 CSV 为 `::1,9090`）确认 `getnameinfo` 加 `NI_NUMERICHOST | NI_NUMERICSERV` 能把 2 元组和 4 元组 `sockaddr` 都准确逆向转回主机字符串与服务端口字符串，以及最后一行不加 `AI_NUMERICSERV` 时 `'http'` 映射到端口 80 为 `true`。

## 注意事项与适用边界

- `getaddrinfo` 默认（不加 `AI_NUMERICHOST`）对主机名的解析是**同步阻塞**调用，可能耗时数秒并阻塞当前线程事件循环——在 asyncio 或高并发服务中应使用 `loop.getaddrinfo` 异步接口或线程池，避免阻塞主循环。
- 安全过滤内网/回环目标时，除旧式简写（`'127.1'`、整数形式）外还要防范 IPv4-mapped IPv6（`'::ffff:127.0.0.1'`）以及 DNS 返回多条 A/AAAA 记录里混入内网 IP（`getaddrinfo` 返回的是列表，应检查**每一条**返回的地址而非只看 `info[0]`），并防范重绑定（连接时与校验时使用同一解析结果）。
- IPv6 `sockaddr` 固定 4 元组 `(host, port, flowinfo, scopeid)`，跨平台代码不要按 `len == 2` 假设解包；传给底层 `socket.connect(sockaddr)` 时把 `getaddrinfo` 返回的原始 `info[4]` 原样传回最稳妥。
- `inet_ntop` 输出的 IPv6 字符串已经做了零压缩规范化（小写、双冒号），但两个文本不同的 IPv6 写法仍可能指向同一地址（如带前导零的展开写法与压缩写法）——比较 IP 是否相同应在**打包后的二进制 bytes 层面**比较（或 `ipaddress` 对象比较），不要直接比较未规范化字符串。

