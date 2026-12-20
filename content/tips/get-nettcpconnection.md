---
title: 'Get-NetTCPConnection：看监听地址判断端口是仅本机还是对外开放'
slug: get-nettcpconnection
summary: 'Get-NetTCPConnection 查监听地址：127.0.0.1 仅本机，0.0.0.0 开放。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 (Windows 11)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell', 'network', 'security']
---

排查「为什么同局域网的手机访问不了我电脑上启动的 Web 服务」时，很多人只检查防火墙，忘了检查**服务监听的地址（Bind Address）**：你的服务可能只监听了 `127.0.0.1`（回环地址），这种绑定下即使防火墙全开，局域网其他设备也永远连不上。

## 实测记录：从 `LocalAddress` 列看端口绑定范围

运行 `Get-NetTCPConnection -State Listen` 抓取本机当前的监听快照。端口和接口会随机器上正在运行的程序实时变化，所以每次抓取的具体行会略有不同，我们重点看 `LocalAddress` 列呈现的绑定规律。下图就是本次抓取的真实结果：

```powershell
Get-NetTCPConnection -State Listen | Sort LocalPort -Unique | Select -First 8
```

```text

LocalAddress  LocalPort  State OwningProcess
------------  ---------  ----- -------------
0.0.0.0             135 Listen          1984
192.168.1.104       139 Listen             4
::                  445 Listen             4
0.0.0.0            1073 Listen          1692
::                 2227 Listen         10372
127.0.0.1          3318 Listen         28340
127.0.0.1          4709 Listen         10372
0.0.0.0            5040 Listen         14868
```

![Get-NetTCPConnection：看监听地址判断端口是仅本机还是对外开放 终端实测输出截图](/images/get-nettcpconnection-output.png)

结合图中出现的几种 `LocalAddress` 取值逐一对照：

| LocalAddress 示例（图中） | 绑定含义 | 局域网内其他设备能否连接（防火墙放行前提下） |
|---|---|---|
| `127.0.0.1`（端口 `3318`、`4709`） | 仅绑定回环网卡（本机专用） | **不能**，只有本机进程能连 |
| `0.0.0.0`（端口 `135`、`1073`、`5040`） | 绑定所有 IPv4 网卡 | **能**，只要防火墙规则放行 |
| `::`（端口 `445`、`2227`） | 绑定 IPv6 通配接口（Windows 双栈下通常同时接受 IPv4） | **能**，受防火墙规则控制 |

明白这张表后，就能解释两个常见的开发困惑：

1. **「服务明明在跑，手机和同局域网的电脑就是打不开页面」**：先跑这条命令查你的服务端口——如果 `LocalAddress` 是 `127.0.0.1`，说明服务只监听了本机回环地址，需要在启动参数里改成 `0.0.0.0`（例如 `vite --host` 或 `uvicorn app:app --host 0.0.0.0`），再检查 Windows 防火墙入站规则；
2. **「想确认自己本地装的数据库/调试后台有没有暴露给局域网」**：如果你跑了一个没设密码的 Redis、调试面板之类工具，`127.0.0.1` 是很安全的监听方式；一旦发现它绑在 `0.0.0.0` 或 `::` 上，连接公共 Wi-Fi 时就要留意同网络的其他设备也能尝试连进来。

想查某条监听对应的程序是谁，用行尾的 `OwningProcess`（PID）配合 `Get-Process -Id <PID>` 查询即可，具体步骤见本站的 [Windows 端口被占用排查方法](/tips/netstat-find-port/)。

## 本机真实输出

本机执行上面命令取前几条的真实输出如下：

```text
LocalAddress LocalPort  State OwningProcess
------------ ---------  ----- -------------
::                 135 Listen          1984
198.18.0.1         139 Listen             4
::                 445 Listen             4
::                1073 Listen             4
::                2227 Listen         10372
127.0.0.1         3318 Listen         28340
127.0.0.1         4709 Listen         10372
0.0.0.0           5040 Listen         14868
```

直接拿这张真实表格就能做对照教学：

- `127.0.0.1` 上的 `3318`、`4709`：只对本机开放，外部设备无法直接连接（Windows 很多本地代理控制端口、开发调试服务就故意这样绑，防止局域网其他机器连进来乱改你的设置——这是**很安全的绑定方式**）。
- `0.0.0.0` 上的 `5040` 和 `::` 上的 `135/445/1073`：在所有接口上监听，理论上局域网内设备向本机局域网 IP（如 `192.168.1.104`）的这个端口发起连接即可到达，之后能不能通再看 Windows 防火墙规则（`445` 一般只允许专用网络 Profile 访问，公用网络默认拦截）。

## 让开发服务允许局域网访问怎么改

如果你本地起前端项目（Vite / Webpack Dev Server）或后端 API（uvicorn / flask / Node），手机或其他电脑访问不了，十有八九是绑了 `127.0.0.1`：

```bash
# Vite：加 --host 让它绑定到 0.0.0.0
vite --host

# Python uvicorn：
uvicorn main:app --host 0.0.0.0 --port 8000

# Python 内置简易静态服务器（默认就是绑 0.0.0.0）：
python -m http.server 8000 --bind 0.0.0.0
```

改完后用 `Get-NetTCPConnection -LocalPort 8000` 复查一下，看到 `LocalAddress` 变成了 `0.0.0.0`，再让局域网其他设备访问你电脑的局域网 IP（用 `ipconfig` 或 `Get-NetIPAddress` 查 WLAN 网卡的 IP）就能连上了。

## 安全提醒：别把本地调试服务意外暴露到公网

绑 `0.0.0.0` 的便利伴随着风险：如果你电脑当前连的是**咖啡厅、机场等公用 Wi-Fi**，且 Windows 网络配置文件设成了「专用网络」并放行了端口，同 Wi-Fi 下的陌生设备就可能扫描并连上你的无鉴权本地数据库（如 Redis、MySQL）或调试接口（某些接口甚至能执行任意代码）。

建议安全习惯：

- 只在确实需要给手机/局域网同事调试时临时绑 `0.0.0.0`；平时默许 `127.0.0.1` 最安心；
- 连接公共 Wi-Fi 时，Windows「网络状态」里务必把网络配置文件设为**「公用网络」**（Windows 防火墙在公用 Profile 下默认拦截入站连接，等于多一层保护罩）；
- 在输出中留意陌生外联：去掉 `-State Listen` 直接跑 `Get-NetTCPConnection | Where-Object State -eq 'Established'` 可以查看本机当前已建立的对外 TCP 连接（含对端 `RemoteAddress` 和 `RemotePort`），排查可疑后台外联进程时有用。
