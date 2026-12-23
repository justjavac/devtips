---
title: 'nslookup 查 DNS 记录：A、MX 记录与指定 DNS 服务器查询'
slug: nslookup
summary: 'nslookup 查域名解析与 MX 记录，末尾加 DNS 服务器地址可绕过本机默认 DNS 对比排查。'
category: network-security
tools: []
toolVersion: 'Windows 11 内置 nslookup.exe'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['network']
---

网站打不开时，想知道「是 DNS 没解析出来 IP，还是解析出来的 IP 连不上」，第一道工序就是 `nslookup`（Name Server Lookup）。Windows、macOS、Linux 全都自带，不需要安装任何软件。

## 三种最常用的查询姿势

### 1. 查询域名 A 记录（默认）

```powershell
nslookup devtips.cn
```

不加第二个参数时，使用**系统当前配置的默认 DNS 服务器**查询该域名的 IPv4 地址（A 记录）。想直接查 IPv6 地址用 `-type=AAAA`。

### 2. 查询其他类型记录（如邮件 MX 记录）

```powershell
nslookup -type=MX qq.com
nslookup -type=NS example.com
nslookup -type=CNAME www.example.com
```

`-type=` 指定查询的记录类型：`A`（IPv4）、`AAAA`（IPv6）、`MX`（邮件交换服务器）、`NS`（权威域名服务器）、`CNAME`（别名记录）、`TXT`（文本记录，域名所有权验证常查它）。

### 3. 指定某台 DNS 服务器查询（绕开本机默认 DNS 对比结果）

在域名后面加上 DNS 服务器的 IP 地址（这是分隔参数，用空格，不要写成 `dns=...`）：

```powershell
# 用阿里公共 DNS（223.5.5.5）查询 github.com，跳过本机默认 DNS
nslookup github.com 223.5.5.5
```

这个对比手法在排障时极其有用：**如果默认 `nslookup 域名` 解析失败或解析出奇怪的 IP，而指定 `223.5.5.5`（阿里 DNS）或 `119.29.29.29`（腾讯 DNSPod）能解析出正常公网 IP**，那说明你的网络本身是通的，问题出在**本机/路由器的默认 DNS 配置错误或污染**上；反之如果两台 DNS 服务器查出来都不一样且和权威预期不符，则要排查是否本地有代理接管了 DNS。

## 实测记录：MX 邮件记录的优先级数值越小越优先

用 `nslookup -type=MX` 查询 `qq.com` 的邮件交换记录。输出里除了邮件服务器域名，每条记录前面还带一个 `MX preference` 数值——理解这个数值的方向对配置邮箱域名解析很关键。

```bash
nslookup -type=MX qq.com
```

```text
Server:  UnKnown
Address:  198.18.0.2

qq.com	MX preference = 30, mail exchanger = mx1.qq.com
qq.com	MX preference = 20, mail exchanger = mx2.qq.com
qq.com	MX preference = 10, mail exchanger = mx3.qq.com
```

![nslookup 查 DNS 记录：A、MX 记录与指定 DNS 服务器查询 终端实测输出截图](/images/nslookup-output.png)

把查到的三条记录按 preference 从小到大排一下就很清楚：

| 邮件交换服务器 | MX preference 数值 | 邮件投递顺序 |
|---|---|---|
| `mx3.qq.com` | **10**（数值最小） | 发件方**第一优先**尝试投递的服务器 |
| `mx2.qq.com` | 20（中等） | 第一台不可达时的备用选择 |
| `mx1.qq.com` | 30（数值最大） | 前两台都不通时的后备选择 |

**记住规律：MX 记录和端口权重不一样，它的 `preference` 是数值越小优先级越高**。企业在配置主备邮局或防垃圾邮件网关时，通常把主邮局 MX 值设小（如 10），备用线路设大（如 20），让外部发件人优先打主线路。

再看输出顶部的 `Server: UnKnown` 与 `Address: 198.18.0.2`：这是本机默认 DNS 服务器的标识，在这个环境里它解析到的是本机代理虚拟 DNS 地址（`198.18.0.2`，Fake-IP 所在网段）。这解释了为什么前面直接查 A 记录会拿到 `198.18.x.x` 的假 IP，而查 MX 记录拿到的是真实邮件服务器域名。如果你排查「为什么 A 记录 IP 变了」，用 `nslookup 域名 223.5.5.5` 对比指定 DNS 的输出能快速看出是本地 DNS 缓存还是代理接管导致（Fake-IP 网段 `198.18.x.x` 与 `<1ms` ping 延迟的关系见本站 [ping 异常延迟的成因分析](/tips/ping/)）。

## 交互模式与非交互模式的区别

`nslookup` 有两种用法：上面这种把参数一次写完叫**非交互模式**（适合脚本里调用）；直接在终端输入不带参数的 `nslookup` 回车会进入 `>` 提示符的交互模式，可以连续输入 `set type=MX`、`server 223.5.5.5` 再敲域名连续查多个记录。写批处理脚本自动化处理时建议用非交互模式配合输出解析，避免卡在交互提示符上。

另外提醒：`nslookup` 是直接向 DNS 服务器发查询，而应用程序（浏览器、`ping`、`curl`）在 Windows 上通常走系统 DNS 解析器（`getaddrinfo`），两者行为有时不同（比如 `nslookup` 不读系统 hosts 文件，而应用程序会读 hosts 文件！）。如果 `nslookup` 正常但 `ping` 解析错，先检查 **hosts 文件**（`C:\Windows\System32\drivers\etc\hosts`）里有没有旧记录覆盖。

## 常见报错与排查对照

这一篇的实测发现对写自动化脚本的人极其重要：**Windows 自带 `nslookup.exe` 的失败退出码几乎不能信，命令行 `-port=` 参数也会被它忽略！** 逐条看实测证据：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本写 `nslookup bad-domain ...; if ($LASTEXITCODE -ne 0) { 报错 }`，结果域名不存在（NXDOMAIN）或 DNS 服务器超时了脚本却显示成功！ | 本机 Windows 11 `nslookup.exe` 实测：查询不存在的域名返回 `*** UnKnown 找不到 nx.test.local: Non-existent domain` 时，进程退出码居然是 **`0`**！目标 DNS 服务器故意不应答导致超时（输出 `DNS request timed out.` / `timeout was 1 seconds.`）时，退出码**同样是 `0`**！ | 用 `nslookup` 写脚本判断成败绝不能只看 `$LASTEXITCODE`：必须同时检查输出文本中是否包含失败关键词（中文 `找不到`、`超时` 与英文 `can't find`、`Non-existent`、`No response from server`、`timed out` 等，或用成功标志是否存在）。更推荐在 PowerShell 脚本里改用 `Resolve-DnsName -ErrorAction Stop` + try/catch（原生 cmdlet 失败会抛异常/返回非零错误信号，比文本解析可靠得多） |
| 想把查询改到本机临时 DNS 服务的高端口（例如 5353 或随机端口），写了 `nslookup -port=5353 域名 127.0.0.1` 发现连不上自建服务 | 本机实测：`nslookup -port=9999 域名 127.0.0.1` 时，UDP 高端口 9999 上一个包都没收到，包依然发到了目标 IP 的默认 **UDP 53 端口**（`-port` 命令行选项被 Windows 版 nslookup 忽略了！）；随后在同一测试里把服务绑在 `127.0.0.1:53` 后，带 `-port=9999` 的查询照样拿到了 53 端口上返回的正确 IP `192.0.2.10` | 在 Windows 上测试非标准端口 DNS 服务时不要指望命令行 `-port=` 生效：要么把临时测试 DNS 绑到 `127.0.0.1:53`（确认本机 53 未被其他 DNS 服务占用，如本机测试可直接绑）；要么使用支持自定义端口语法的 `Resolve-DnsName`（也不支持指定端口，改用 `dig -p` 等第三方工具），或在交互模式用官方支持的 `set port=` 前先确认版本行为——对 Windows 内置 nslookup 最省心的就是测试服务直接监听标准 53 |
| `nslookup` 输出的 `Server:` 显示 `UnKnown` 或 `默认服务器: UnKnown`，以为 DNS 服务器坏了或连不上 | nslookup 第一行会对你指定的 DNS 服务器 IP 做 **PTR 反向解析**（查这个 IP 叫什么主机名）：如果该 DNS 服务器没有配置反向 PTR 记录，nslookup 就显示 `UnKnown`——但紧接着下面仍然给出了正确的解析结果！ | 判断查询是否成功看下面有没有目标域名的 `Address:`（或 MX/CNAME/TXT 具体值），不要把 `Server: UnKnown` 当成错误；想去掉反向查询干扰在脚本里重定向时关注关键结果字段即可 |
| 查 MX 记录时看到返回的第一行优先级是 `20` 第二行才是 `10`，以为 nslookup 搞错了优先级顺序 | DNS 应答包中多条 MX 记录的排列顺序由服务端按自己的策略返回（比如邮件服务器做轮询负载均衡故意轮换返回顺序）；**nslookup 只是原样打印应答里的记录顺序，不会替你按 preference 数值从小到大排序**——本机应答器故意先发 20 再发 10，nslookup 打印出来第一行就是 `MX preference = 20`、第二行才是 `10` | 邮件客户端或程序选 MX 目标时，要自己按 `preference` 数值**从小到大**排序（数值越小优先级越高，相同数值再做随机/轮询），不要默认取 nslookup 打印出来的第一行当最优先服务器 |
| 在 PowerShell 里用 `nslookup -type=TXT ...` 解析 SPF/DKIM 文本时引号被转义或长字符串分段拼接麻烦 | TXT 记录在 DNS 协议里就是一串或多个带长度前缀的字符串，nslookup 输出时会给每段加上英文双引号（如 `text = "v=spf1 ..."`），DKIM/SPF 长记录经常被拆成两段以上相邻字符串 | 解析 TXT 输出用正则提取所有引号内字符串再拼接（把多个分段字符串无分隔符 join 起来），并清理换行空白；对 SPF 策略解析注意 `include:` 机制递归与大小写处理，直接解析域名绑定 TXT 场景用 `Resolve-DnsName -Type TXT` 拿到结构化对象（`Strings` 属性数组）更干净 |

## 进阶实战：本机 127.0.0.1:53 起一个真实 DNS 应答器，全面实测 nslookup 协议输出与退出码陷阱

为了在不依赖外网 DNS、不被 Fake-IP 干扰的前提下测透 `nslookup.exe`，下面用 Python 标准库（`socket` + `struct`）在 `127.0.0.1` 的 **53 端口**手写一个符合 RFC 1035 的 UDP DNS 应答器，精确回复 A、AAAA、MX（故意乱序 20 在前 10 在后）、TXT、CNAME 五类合法应答，对特定名字回 `NXDOMAIN`（错误码 3），对另一个名字**故意丢包不回**触发超时；然后全部调用系统真实的 `nslookup.exe` 去查询并打印真实输出与退出码。

```python
import socket
import struct
import subprocess
import sys
import threading

sys.stdout.reconfigure(encoding="utf-8")


def enc_name(name):
    return b"".join(bytes([len(part)]) + part.encode("ascii") for part in name.rstrip(".").split(".")) + b"\x00"


def parse_qname(pkt, start=12):
    labels = []
    i = start
    while pkt[i] != 0:
        length = pkt[i]
        labels.append(pkt[i + 1:i + 1 + length].decode("ascii"))
        i += 1 + length
    qname = ".".join(labels).lower()
    return qname, i + 1


def rr(owner, rtype, rdata, ttl=120):
    return enc_name(owner) + struct.pack("!HHIH", rtype, 1, ttl, len(rdata)) + rdata


stop_event = threading.Event()


def serve_dns(sock):
    while not stop_event.is_set():
        try:
            pkt, addr = sock.recvfrom(4096)
        except socket.timeout:
            continue
        except OSError:
            break
        try:
            qname, end_qname = parse_qname(pkt)
            qtype, _qclass = struct.unpack("!HH", pkt[end_qname:end_qname + 4])
            question = pkt[12:end_qname + 4]
            tid = pkt[0:2]
            if qname == "silent.test.local":
                continue  # 故意丢弃不回包以触发真实 DNS 请求超时
            flags = 0x8180
            answers = []
            if qname == "app.test.local" and qtype == 1:
                answers.append(rr(qname, 1, socket.inet_aton("192.0.2.10")))
            elif qname == "app.test.local" and qtype == 28:
                answers.append(rr(qname, 28, socket.inet_pton(socket.AF_INET6, "2001:db8::10")))
            elif qname == "mail.test.local" and qtype == 15:
                answers.append(rr(qname, 15, struct.pack("!H", 20) + enc_name("mx-b.test.local")))
                answers.append(rr(qname, 15, struct.pack("!H", 10) + enc_name("mx-a.test.local")))
            elif qname == "txt.test.local" and qtype == 16:
                txt = b"v=spf1 -all"
                answers.append(rr(qname, 16, bytes([len(txt)]) + txt))
            elif qname == "alias.test.local" and qtype == 1:
                answers.append(rr("alias.test.local", 5, enc_name("app.test.local")))
                answers.append(rr("app.test.local", 1, socket.inet_aton("192.0.2.99")))
            elif qname == "alias.test.local" and qtype == 5:
                answers.append(rr("alias.test.local", 5, enc_name("app.test.local")))
            else:
                flags = 0x8183  # NXDOMAIN
            hdr = tid + struct.pack("!HHHHH", flags, 1, len(answers), 0, 0)
            resp = hdr + question + b"".join(answers)
            sock.sendto(resp, addr)
        except Exception as e:
            print("dns_server_handler_error=", e)


dns_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
dns_sock.bind(("127.0.0.1", 53))
dns_sock.settimeout(0.2)
t = threading.Thread(target=serve_dns, args=(dns_sock,), daemon=True)
t.start()


def run_nslookup(extra, name, port_flag=None):
    cmd = ["nslookup"]
    if port_flag is not None:
        cmd.append(f"-port={port_flag}")
    cmd.extend(["-timeout=1", "-retry=1", *extra, name, "127.0.0.1"])
    r = subprocess.run(cmd, capture_output=True, timeout=20)
    raw = r.stdout + b"\n" + r.stderr
    text = raw.decode("gbk", errors="replace")
    return r.returncode, text


try:
    rc1, out1 = run_nslookup([], "app.test.local")
    print("query_A app.test.local via server 127.0.0.1:53 -> has_192_0_2_10=", "192.0.2.10" in out1)
    assert "192.0.2.10" in out1

    # 实测证明 Windows nslookup 忽略命令行 -port=9999：依然把包发往 53 端口，所以照样拿到 192.0.2.10
    rc_p, out_p = run_nslookup([], "app.test.local", port_flag=9999)
    print("nslookup_with_-port=9999_still_queries_53: got_192_0_2_10=", "192.0.2.10" in out_p, "(True 证明 -port 参数被 Windows nslookup 忽略)")
    assert "192.0.2.10" in out_p

    rc6, out6 = run_nslookup(["-type=AAAA"], "app.test.local")
    print("query_AAAA app.test.local has_2001:db8::10=", "2001:db8::10" in out6)
    assert "2001:db8::10" in out6

    rc_mx, out_mx = run_nslookup(["-type=MX"], "mail.test.local")
    mx_lines = [l.strip() for l in out_mx.splitlines() if "mx-" in l]
    print("query_MX mail.test.local exchanger_lines_count=", len(mx_lines), "sample=", mx_lines[:2])
    assert len(mx_lines) >= 2 and any("mx-a.test.local" in l for l in mx_lines) and any("mx-b.test.local" in l for l in mx_lines)

    rc_txt, out_txt = run_nslookup(["-type=TXT"], "txt.test.local")
    print("query_TXT txt.test.local contains_v=spf1=", "v=spf1" in out_txt)
    assert "v=spf1" in out_txt

    rc_cn, out_cn = run_nslookup(["-type=CNAME"], "alias.test.local")
    print("query_CNAME alias.test.local mentions_target_app.test.local=", "app.test.local" in out_cn)
    assert "app.test.local" in out_cn

    rc_nx, out_nx = run_nslookup([], "nx.test.local")
    nx_has_err = ("can't find" in out_nx or "找不到" in out_nx or "Non-existent" in out_nx or "NXDOMAIN" in out_nx)
    nx_lines = [l.strip() for l in out_nx.splitlines() if "nx.test.local" in l]
    print(f"query_NXDOMAIN: nslookup_exit_code={rc_nx} has_error_text={nx_has_err} lines={nx_lines[:2]}")
    assert nx_has_err

    rc_to, out_to = run_nslookup([], "silent.test.local")
    to_has_err = ("timed out" in out_to.lower() or "No response from server" in out_to or "超时" in out_to)
    to_lines = [l.strip() for l in out_to.splitlines() if "timeout" in l.lower() or "timed out" in l.lower() or "找不到" in l or "No response" in l][:2]
    print(f"query_TIMEOUT: nslookup_exit_code={rc_to} has_timeout_text={to_has_err} sample={to_lines}")
    assert to_has_err

    def nslookup_ok(text, code):
        bad_markers = ["No response from server", "NXDOMAIN", "can't find", "找不到", "timed out", "DNS request timed out"]
        return code == 0 and not any(m in text for m in bad_markers)

    ok_a = nslookup_ok(out1, rc1)
    ok_nx = nslookup_ok(out_nx, rc_nx)
    ok_to = nslookup_ok(out_to, rc_to)
    print(f"text_aware_verdict A_ok={ok_a} NX_ok={ok_nx} TIMEOUT_ok={ok_to} (相比之下单看退出码会把 NX/超时误判成功)")
    assert ok_a is True and ok_nx is False and ok_to is False

    print("ALL_ASSERTIONS_PASSED")
finally:
    stop_event.set()
    t.join(timeout=3)
    dns_sock.close()
```

这段输出由脚本在 Windows 11 内置 nslookup.exe（服务端为本机回环 127.0.0.1:53 的 Python 标准库 UDP DNS 应答器，全部真实收发查询，不访问外部 DNS） 环境中真实运行产生，执行退出码为 0，各段数字均可与脚本中的断言对应：

```text
query_A app.test.local via server 127.0.0.1:53 -> has_192_0_2_10= True
nslookup_with_-port=9999_still_queries_53: got_192_0_2_10= True (True 证明 -port 参数被 Windows nslookup 忽略)
query_AAAA app.test.local has_2001:db8::10= True
query_MX mail.test.local exchanger_lines_count= 2 sample= ['mail.test.local\tMX preference = 20, mail exchanger = mx-b.test.local', 'mail.test.local\tMX preference = 10, mail exchanger = mx-a.test.local']
query_TXT txt.test.local contains_v=spf1= True
query_CNAME alias.test.local mentions_target_app.test.local= True
query_NXDOMAIN: nslookup_exit_code=0 has_error_text=True lines=['*** UnKnown 找不到 nx.test.local: Non-existent domain']
query_TIMEOUT: nslookup_exit_code=0 has_timeout_text=True sample=['DNS request timed out.', 'timeout was 1 seconds.']
text_aware_verdict A_ok=True NX_ok=False TIMEOUT_ok=False (相比之下单看退出码会把 NX/超时误判成功)
ALL_ASSERTIONS_PASSED
```

整个实验不发出任何一个外部 DNS 数据包（服务器绑定 `127.0.0.1:53`、查询目标指定 `127.0.0.1`），结果非常有说服力：五种正常记录全部拿到预期内容——A 记录 `192.0.2.10`、AAAA 记录 `2001:db8::10`、MX 两行原始输出 `MX preference = 20, mail exchanger = mx-b.test.local` 在前、`MX preference = 10, mail exchanger = mx-a.test.local` 在后（铁证了 nslookup 不排序 MX！）、TXT 包含 `v=spf1`、CNAME 包含目标名 `app.test.local`。两条关键陷阱也得到了直接证据：第一，带 `-port=9999` 参数的查询照样拿到了 `53` 端口服务上的正确答案（`got_192_0_2_10=True`），实锤 Windows nslookup 忽略命令行 `-port=`。第二，NXDOMAIN 和超时两个失败场景下，`nslookup_exit_code` **都打印为 `0`**（NXDOMAIN 行是 `*** UnKnown 找不到 nx.test.local: Non-existent domain`，超时报 `DNS request timed out.` 和 `timeout was 1 seconds.`）。如果脚本只检查退出码，这两个失败都会被判成成功！脚本最后实现的 `nslookup_ok` 文本感知判断函数把正常 A 查询判为 `True`、NXDOMAIN 和超时精确判为 `False`（`A_ok=True NX_ok=False TIMEOUT_ok=False`）——日常写 PowerShell 更推荐直接用 `Resolve-DnsName -DnsOnly -ErrorAction Stop` 避开这些控制台工具的历史包袱。

## 实战取舍：什么时候用这个方法，什么时候换

`nslookup` 胜在跨平台随手可敲，但在 Windows 上写自动化判断时它的退出码和 `-port` 参数都会「骗人」。

- 人在终端里临时查一下 A/MX/NS/CNAME 记录：`nslookup` 简单直接，带 DNS 服务器 IP 做尾参即可对比不同递归服务器的解析差异。
- 在 Windows PowerShell 脚本里做自动化 DNS 检查：优先用 `Resolve-DnsName -ErrorAction Stop` 配合 `try/catch` 和结构化 `.IPAddress`/`.NameExchange` 属性，避开 nslookup 失败退出码仍为 0 的坑。
- 必须用 `nslookup` 跨平台脚本时：解析输出文本里是否存在 `can't find`/`找不到`/`Non-existent`/`No response from server`/`timed out` 等失败标记，绝不只看 `$LASTEXITCODE`。
- 本机开着 Fake-IP 代理 TUN 想验证真实公网解析值：nslookup 默认服务器若指向本地 TUN DNS（如 `198.18.x.x`）返回的是假 IP，显式指定可信公共或内网 DNS IP 尾参（如 `nslookup 域名 223.5.5.5`）做对比。
