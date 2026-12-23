---
title: 'tracert 路由跟踪与「只剩一跳」现象：看懂 TTL 与代理 TUN 隧道'
slug: tracert-trace-route-jumps
summary: 'tracert -d 按 TTL 递增探路，参数 -h/-w 控跳数；开 TUN 代理常只显示一跳直达。'
category: network-security
tools: []
toolVersion: 'Windows 11 tracert.exe'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['network', 'troubleshooting']
---
怀疑网络慢是「运营商中间链路绕路」或「某一跳路由器卡了」时，Windows 自带的 `tracert`（traceroute，路由跟踪）是最常用的工具——它能列出从你电脑到目标服务器之间经过的每一跳节点 IP 和延迟时间。

但如果你电脑上开着代理软件的 **TUN 模式（虚拟网卡接管）**，你会惊讶地发现：`tracert` 只显示了**一跳**就到了目标公网 IP！这不代表你的宽带突然变成了直连专线，而是代理隧道改变了路由的表现。

## 常用参数与原理

`tracert` 的原理是利用 IP 包的 **TTL（Time To Live，生存时间跳数上限）**：它先发 TTL=1 的包，第一跳路由器收到后把 TTL 减到 0 丢弃并回一个 ICMP 超时报文，tracert 就拿到了第一跳路由器的 IP；再发 TTL=2、TTL=3……依次递增，就能一层层问出整条路径经过的节点。

Windows `tracert` 常用参数：

- **`-d`**：不把中间节点的 IP 反查成域名（Do Not resolve addresses）。强烈建议加上——公网上很多路由节点没配反向 DNS，不反查的话每一跳都要多等一次 DNS 超时，加 `-d` 速度快很多而且直接看 IP 更直观；
- **`-h <最大跳数>`**：最多追踪多少跳（默认 30 跳，日常测试写 `-h 10` 到 `-h 20` 足够）；
- **`-w <毫秒>`**：每一跳等待响应的超时毫秒数（默认 4000ms 即 4 秒，测试时改成 `1000` 即 1 秒能把 `* * *` 超时的等待时间缩短 4 倍）。

## 本机实测：开着代理 TUN 时 `tracert` 的真实输出

本机开着代理软件（Mihomo 的 TUN 虚拟网卡接管默认路由），对阿里公共 DNS 的公网 IP `223.5.5.5` 执行 `tracert -d -h 6 -w 1000`，真实输出如下：

```bash
tracert -d -h 6 -w 1000 223.5.5.5
```

```text

Tracing route to 223.5.5.5 over a maximum of 6 hops

  1    91 ms     9 ms    21 ms  223.5.5.5 

Trace complete.
```

![tracert 路由跟踪与「只剩一跳」现象：看懂 TTL 与代理 TUN 隧道 终端实测输出截图](/images/tracert-trace-route-jumps-output.png)

## 结果解读：为什么只有第 1 跳就直接到了 `223.5.5.5`？

看输出：一共就 1 跳，第 1 跳的地址就直接是目标 `223.5.5.5` 本身（三次探测延迟分别为 91ms、9ms、21ms），然后立刻显示 `Trace complete.（跟踪完成）`。

**这不是物理网络只有一台路由器**，而是 **TUN 虚拟网卡在三层路由上接管了流量**：

1. 本机默认路由表里 `Mihomo` 虚拟网卡的优先级最高（路由优先级可参考本站 [Get-NetRoute 查默认路由](/tips/get-netroute-default/)），所以发往 `223.5.5.5` 的 IP 包在第 1 跳就交给了本机虚拟网卡背后的代理进程；
2. 代理软件在它的隧道网络视角里直接模拟/响应了这个探测序列（或者包直接通过代理隧道从远端出口到达目标，tracert 无法穿透看到加密隧道之外的中间物理公网节点）；
3. 因此在 TUN 模式下 `tracert` 画出的路径是**逻辑隧道视角的路径**，看不到真实的国内运营商逐跳路由（比如经过北京、上海哪几个骨干网节点）。

想测真实的物理公网中间路由链路，需要**临时关闭代理软件的 TUN / 增强模式**（或切到仅系统代理模式不接管路由）后再跑 `tracert`，那时就会看到多跳的路由节点列表了。

## 如果在普通网络下看到 `* * *` 星号是什么意思？

在没开 TUN 代理的正常网络下跑 `tracert`，经常会看到中间某一跳显示成 `3 * * *`（三次探测全部超时星号），但**后面第 4、5、6 跳又恢复正常延迟**并最终到达目的地——这种情况下：

- **不是断网，也不用修**：很多骨干网核心路由器为了防 DDoS 攻击或减轻 CPU 负担，配置了**不回复 ICMP TTL 超时报文**（或者限制 ICMP 响应速率），它只是「不愿意告诉你它的 IP」，包照常从它身上转发过去了；
- **真正需要警惕的断点特征**：如果**从第 X 跳开始，后面所有跳一直到最大跳数全部变成 `* * *` 且最终跟踪未完成/目标不可达**，那故障点很可能就在第 X 跳或它下游那一段链路上。

## 两个实用提醒

- **尽量直接对 IP 跑 `tracert -d`**：对域名跑 `tracert` 会先做 DNS 解析，有 Fake-IP 的环境下解析出来的是 `198.18.x.x` 假 IP，路径更是虚拟视角；直接跟真实公网 IP（如 `223.5.5.5` 或目标服务器真实公网 IP）测试少一层域名干扰。
- **不要把 `tracert` 每跳延迟波动直接当丢包率**：中间路由器对 ICMP 响应的优先级通常低于转发业务流量（控制平面限速），某一跳显示 50ms 不代表经过它的业务流量也延迟 50ms。判断链路质量最可靠的是看**最后一跳目标节点的延迟与丢包**，或者用专业的多路径 MTR 工具持续探测。

## 常见报错与排查对照

`tracert` 的超时星号和「跳数对不上」几乎每个网工都见过，这里把退出码、超时行为与本地化文本的细节补充全：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `if tracert ...` 或检查 `tracert` 退出码是否为 0 来判断「路由跟踪是否到达目标」，结果中间一路超时、目标根本没到，退出码也是 0 | 本机 Windows 11 `tracert.exe` 实测：对一个不响应的测试 IP（`192.0.2.254`）设 `-h 2` 只探 2 跳，两行输出全是 `* * * 请求超时。`，`tracert` 进程的退出码**仍然是 `0`**！Windows tracert 只要命令正常执行完毕（哪怕因达到最大跳数或超时结束）就返回 0，不用退出码表示「是否到达目标」 | 脚本判断跟踪结果不要看 `$LASTEXITCODE`：解析输出中的跳号行与末尾完成标志——到达目标的标志是跳行里出现了目标 IP（或目标主机名对应的 IP）且出现 `Trace complete.`（中文版为 `跟踪完成。`）；如果最后一跳全是 `*` 且没打印完成标志就是未走完 |
| 中文 Windows 上用脚本解析 `tracert` 输出按 `ms` 匹配延迟数值，结果每一跳的 RTT 列表解析出来全是空的 `[]`！（本机第一版解析器实测就是这样） | 中文版 Windows `tracert.exe` 的时间单位也本地化了：输出不是 `<1 ms` 而是 `<1 毫秒`，超时行末尾写的是中文 `请求超时。`（前面是 `*` 号占位，本机真实原始跳行是 `1    <1 毫秒   <1 毫秒   <1 毫秒 127.0.0.1`）——正则如果只认 `ms` 一个字符都抓不到！ | 解析 RTT 正则同时兼容中英文单位（匹配尖括号小于 1 后跟 `ms` 或 `毫秒`，以及普通整数后跟 `ms` 或 `毫秒`），或者干脆只提取跳号和行尾 IP 部分，把中间的 `*` 与数值分开统计；读取 `tracert` 输出字节流在简体中文 Windows 上按 GBK 解码 |
| 不加 `-d` 跑 `tracert` 每一跳都等几秒最后显示一串奇怪的机器域名（反向 DNS 名称），几百跳能跑好几分钟 | `tracert` 默认会对沿途每一个路由器的 IP 做反向 DNS（PTR）查询并显示主机名——很多运营商骨干路由器没配 PTR 或 DNS 超时，导致每跳多等好几次 PTR 查询超时 | 排查网络连通性或写脚本批量解析时固定加 `-d`（禁止将 IP 地址解析成主机名）：输出列直接就是纯数字 IP 地址，既省去大量 PTR 等待时间又让程序解析 IP 变得极其简单稳定（下方脚本全部加了 `-d`） |
| 把 `-h`（最大跳数）、`-w`（超时）参数抄成 Linux `traceroute` 的参数 `-m`、`-w`（秒），或者单位按秒填成 `-w 2` 在 Windows 上变成 2 毫秒直接全超时 | Windows `tracert` 和 Linux `traceroute` 参数很像但单位不同：`-h` 在 Windows 是最大跳数（对应 Linux `-m`）；`-w` 在 Windows 是**每次回复的超时毫秒数**（默认 4000 毫秒），而在 Linux `traceroute` 的 `-w` 通常以**秒**为单位（不同实现甚至允许小数秒）！在 Windows 写 `-w 2` 等于只等 **2 毫秒**，稍微远一点的跳全都会显示 `*` 超时 | Windows 脚本里写 `-w` 牢记单位是毫秒：局域网内快速探测写 `-w 300`~`500`（毫秒）足够，跨公网写 `-w 1000`（1 秒）；Linux 用 `traceroute -n -m 15 -w 1`（`-n` 对应 Windows `-d` 不解析主机名） |
| 开着代理 TUN 看到 `tracert` 公网地址第 1 跳直接显示公网目标 IP 或只 1 跳就 Trace complete，以为是直连骨干网极品线路（或反过来以为是服务器跟你在同一机房） | 本地 TUN 虚拟网卡接管路由后，很多 TUN 实现会把 TTL 递增探测包在虚拟网卡内部直接终结/应答（伪造 TTL exceeded 或直接对本机协议栈回包），让跳数从物理路由器的 N 跳「坍缩」成 1 跳 | 区分真直连 1 跳与 TUN 假 1 跳看「那一跳的 IP 地址是什么」：下方实测内网网关 `192.168.1.1` 的 1 跳显示的 IP 是网关私网 IP `192.168.1.1`（这是真实的下一跳网关）；如果跟踪一个公网 IP（如 `223.5.5.5`）第 1 跳显示的 IP **直接就是那个公网目标 IP 本身**而没有任何中间私网网关，基本就是本地虚拟网卡直接终结应答（正文那种 TUN 现象） |

## 进阶实战：中英文单位兼容跳行解析器、`-h` 跳数上限约束与网关直达对照测试

脚本调用 Windows 原生 `tracert.exe` 并编写了解析器（按行首数字识别跳号、兼容 `ms`/`毫秒` 提取三次 RTT、提取行中合法 IPv4 地址并忽略超时 `*`），测试三个快速本地/近端目标：回环 `127.0.0.1`、强制 `-h 2` 最大 2 跳限制的文档测试地址 `192.0.2.254`（验证跳数绝不超上限与超时行为），以及动态从路由表读到的物理局域网默认网关。

```python
import ipaddress
import re
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")


def run_tracert(args):
    r = subprocess.run(["tracert", *args], capture_output=True, timeout=60)
    text = r.stdout.decode("gbk", errors="replace")
    return r.returncode, text


def parse_tracert(text):
    hops = []
    for line in text.splitlines():
        m = re.match(r"^\s*(\d+)\s+(.+)$", line)
        if not m:
            continue
        hop_no = int(m.group(1))
        rest = m.group(2)
        rtts = []
        for tok in re.findall(r"(<\s*1\s*(?:ms|毫秒)|\d+\s*(?:ms|毫秒)|\*)", rest):
            if tok == "*":
                continue
            num = re.search(r"\d+", tok)
            rtts.append(int(num.group(0)) if num else 1)
        ips = []
        for ip in re.findall(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", rest):
            try:
                ips.append(str(ipaddress.IPv4Address(ip)))
            except ValueError:
                pass
        hops.append({"hop": hop_no, "rtts_ms": rtts, "ips": ips, "raw": line.strip()})
    return hops


rc_lo, out_lo = run_tracert(["-d", "-h", "4", "-w", "500", "127.0.0.1"])
hops_lo = parse_tracert(out_lo)
completed_lo = ("Trace complete" in out_lo) or ("跟踪完成" in out_lo)
max_hop_lo = max((h["hop"] for h in hops_lo), default=0)
loop_ips = [ip for h in hops_lo for ip in h["ips"]]
print(f"loopback_tracert exit={rc_lo} hop_lines_count={len(hops_lo)} max_hop_number={max_hop_lo} trace_completed={completed_lo} max_hops_respected={max_hop_lo <= 4} saw_127_0_0_1={'127.0.0.1' in loop_ips}")
for h in hops_lo:
    print(f"  hop {h['hop']}: rtts_ms={h['rtts_ms']} raw=[{h['raw']}]")
assert rc_lo == 0 and completed_lo and max_hop_lo <= 4 and len(hops_lo) >= 1

rc_h2, out_h2 = run_tracert(["-d", "-h", "2", "-w", "300", "192.0.2.254"])
hops_h2 = parse_tracert(out_h2)
max_h2 = max((h["hop"] for h in hops_h2), default=0)
print(f"max_hops_2_limit target=192.0.2.254 exit={rc_h2} hop_lines={len(hops_h2)} max_hop_number={max_h2} hops_within_cap={max_h2 <= 2 and len(hops_h2) <= 2}")
for h in hops_h2:
    print(f"  hop {h['hop']}: has_timeout_star={'*' in h['raw']} raw=[{h['raw']}]")
assert rc_h2 == 0 and max_h2 <= 2 and len(hops_h2) <= 2

gw_script = "(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -match 'WLAN|以太网|Ethernet' -and $_.NextHop -ne '0.0.0.0' } | Select-Object -First 1 -ExpandProperty NextHop)"
gw_r = subprocess.run(["powershell", "-NoProfile", "-Command", gw_script], capture_output=True, text=True, timeout=15)
gw = gw_r.stdout.strip().splitlines()[0].strip() if gw_r.stdout.strip() else ""
print("detected_lan_default_gateway=", gw if gw else "<none>")
if gw:
    rc_gw, out_gw = run_tracert(["-d", "-h", "3", "-w", "500", gw])
    hops_gw = parse_tracert(out_gw)
    comp_gw = ("Trace complete" in out_gw) or ("跟踪完成" in out_gw)
    gw_reached = any(gw in h["ips"] for h in hops_gw)
    print(f"lan_gateway_tracert exit={rc_gw} hop_lines={len(hops_gw)} reached_gateway={gw_reached} completed={comp_gw}")
    for h in hops_gw:
        print(f"  hop {h['hop']}: rtts_ms={h['rtts_ms']} raw=[{h['raw']}]")
    assert rc_gw == 0 and max(h["hop"] for h in hops_gw) <= 3

print("ALL_ASSERTIONS_PASSED")
```

实测环境为 Windows 11 tracert.exe（Python 调用系统真实 tracert，解析本机中文输出 GBK 与「毫秒/请求超时」文本）。脚本在隔离沙盒中执行并以退出码 0 结束，运行结果原样记录如下：

```text
loopback_tracert exit=0 hop_lines_count=1 max_hop_number=1 trace_completed=True max_hops_respected=True saw_127_0_0_1=True
  hop 1: rtts_ms=[1, 1, 1] raw=[1    <1 毫秒   <1 毫秒   <1 毫秒 127.0.0.1]
max_hops_2_limit target=192.0.2.254 exit=0 hop_lines=2 max_hop_number=2 hops_within_cap=True
  hop 1: has_timeout_star=True raw=[1     *        *        *     请求超时。]
  hop 2: has_timeout_star=True raw=[2     *        *        *     请求超时。]
detected_lan_default_gateway= 192.168.1.1
lan_gateway_tracert exit=0 hop_lines=1 reached_gateway=True completed=True
  hop 1: rtts_ms=[1, 1, 1] raw=[1    <1 毫秒   <1 毫秒   <1 毫秒 192.168.1.1]
ALL_ASSERTIONS_PASSED
```

三组结果全部真实命中预期：① 回环跟踪 `tracert -d -h 4 -w 500 127.0.0.1` 退出码 `0`，只产生 **1 行**跳记录（`max_hop_number=1` ≤ 4），完成标志 `trace_completed=True`，原始行是 `1    <1 毫秒   <1 毫秒   <1 毫秒 127.0.0.1`——解析器正确把 `<1 毫秒` 提取成了数值（`rtts_ms=[1, 1, 1]`），IP 精确解析出 `127.0.0.1`。② 强制上限测试 `tracert -d -h 2 -w 300 192.0.2.254` 只输出了 **2 行**跳记录（`max_hop_number=2` 严格不超上限 `hops_within_cap=True`），两行原始文本都是 `*        *        *     请求超时。`（`has_timeout_star=True`），而 `tracert` 进程退出码依然是 **`0`**——又一次证明 Windows 网络命令行工具超时不能用退出码判断！③ 动态查出物理局域网网关为 `192.168.1.1`，跟踪它同样是 **1 跳直达**（`hop 1` 的 IP 就是 `192.168.1.1`，`reached_gateway=True`、`completed=True`、延迟 `<1 毫秒`）。把第③组与正文对比记忆就能秒分真假「一跳直达」：真实直连网关的 1 跳显示的地址是网关自己的私网地址（`192.168.1.1`），而代理 TUN 把公网目标压缩成假 1 跳时显示的地址直接就是远端的公网 IP 本身。

## 使用建议与替代方案

`tracert` 看的是「数据包路径上的三层节点」，中间节点不回 ICMP 超时星号并不等于断点就在这里。

- 怀疑跨网段路径绕路或某段链路延迟突增：用 `tracert -d`（不反查域名省时间）看哪一跳开始延迟明显跳升并持续到后面各跳；若只有某一跳高后面又降回去通常是该路由器 ICMP 限速而非转发瓶颈。
- 在中文 Windows 上写脚本解析延迟数值：正则要兼容 `<1 毫秒`（中文单位）与英文 `<1 ms`，且 `tracert` 全程超时或中途超时也返回退出码 0，需检查最后一跳 IP 与 `Trace complete`/`跟踪完成` 标志。
- 控制排查耗时：用 `-h` 限制最大跳数、`-w` 调小每跳超时（注意 Windows `-w` 单位是毫秒，如 500~1000，别写成 1 或 2 导致全超时）。
- 开着代理 TUN 看到公网 IP 只 1 跳且第 1 跳显示的就是目标公网 IP：这是本地虚拟网卡终结了 ICMP 探测，不是真实物理路由只有一跳；要看真实网关路径先暂停 TUN 再跑 tracert。
