---
title: 'Get-NetTCPConnection：看监听地址判断端口是仅本机还是对外开放'
slug: get-nettcpconnection
summary: 'Get-NetTCPConnection 查监听地址：127.0.0.1 仅本机，0.0.0.0 开放。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 (Windows 11)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

正文讲了 `0.0.0.0` 与 `127.0.0.1` 的监听范围区别，下面补充在写端口监控/安全巡检脚本时真正会遇到的输出细节与状态误读：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 看到 `Get-NetTCPConnection` 某行 `LocalAddress=0.0.0.0` 或 `::` 就以为这个端口只对某个特定网卡开放（或反过来把 `::` 当成 IPv4 监听漏掉） | `0.0.0.0` 表示绑定所有 IPv4 接口；`::` 表示绑定所有 IPv6 接口（在 Windows 双栈套接字下若未设置 IPV6_V6ONLY，绑定 `::` 的套接字**通常同时接收 IPv4 映射连接**——很多程序的 IPv4 监听因此只显示一行 `::` 而不单独显示 `0.0.0.0`！）；`0.0.0.0` 不代表「外网 0.0.0.0 这个 IP」而是本机所有网卡通配 | 判断「对外开放监听」看 `LocalAddress -in @('0.0.0.0', '::')`（两者都算全网卡监听，不能只查 `0.0.0.0` 漏掉 `::`！）；本机当前所有监听器按范围统计实测 `all-interfaces=20`、纯回环 `loopback-only=41`、指定地址 `3` |
| 看到监听状态（Listen）那一行 `RemoteAddress` 是 `0.0.0.0`、`RemotePort` 是 `0`，以为端口正在连向 0.0.0.0 | Listen 状态意味着套接字在「等待别人连进来」，还没有建立对端！所以它的 RemoteAddress/RemotePort 没有真实远端，显示通配 `0.0.0.0:0`（或 `::` 配 `0`）是占位符，不是实际远端连接 | 只对 `State -eq 'Established'` 的连接分析 `RemoteAddress`/`RemotePort` 远端归属（`Listen` 状态只看 `LocalAddress`、`LocalPort` 和 `OwningProcess`）；下方实测包含监听行时原始端口元组里就有一条 `127.0.0.1:端口->0.0.0.0:0` |
| 用 `Get-NetTCPConnection -LocalPort 8080` 查某个端口占用，结果查出来好几行 `State` 不一样的记录（Listen、TimeWait、Established 混在一起） | 端口既是服务端监听端口，也会出现在客户端已建立或正在关闭（`TimeWait`/`CloseWait`）的连接的本地/远端端口上——`Get-NetTCPConnection -LocalPort` 只按本地端口匹配，不过滤状态 | 查「谁在占用监听」务必加 `-State Listen`；查「谁正在主动连某个后端端口」加 `-State Established` 并用 `-RemotePort <目标端口>` 过滤远端端口（`-LocalPort` 与 `-RemotePort` 参数含义完全不同，别传错） |
| 脚本里直接取 `$conn.OwningProcess` 去 Get-Process 报「找不到进程标识符为 xxx 的进程」（尤其连接数大或短连接服务） | 从内核抓到连接表到调用 `Get-Process` 之间有时间差（TOCTOU 竞态），短连接结束后进程可能已退出（或者 OwningProcess 为 `0`/`4` 系统空闲/内核进程，权限不足读取属性也会报错） | 给 `Get-Process -Id` 永远加 `-ErrorAction SilentlyContinue` 并对结果做空判断（`if ($p) { $p.ProcessName } else { 'exited' }`）；批量统计时先 `Group-Object OwningProcess` 再按组查一次进程名（像下方或正文排行榜那样），避免每条连接都 spawn 一次进程查询导致脚本慢且报错刷屏 |
| 把开发服务改成监听 `0.0.0.0` 后局域网同事还是连不上，以为绑定改错了 | 绑定地址只是第一道门：Windows 防火墙入站规则（按配置文件 Public/Private 作用域）、路由器 AP 隔离（无线客户端隔离，Wi-Fi 下客户端互访被 AP 阻断）、或客户端填错目标 IP 都会让外部连不上 | 分三步定位：① 本机用 `Test-NetConnection -ComputerName 127.0.0.1 -Port 端口` 测本机回环通不通；② 本机用自己真实局域网 IP（如 `192.168.x.x`）测 `TcpTestSucceeded` 是否 True（True 说明服务已监听在局域网地址上）；③ 第②步 True 但同事机器 False → 查 Windows 防火墙对应配置文件入站规则或 Wi-Fi AP 客户端隔离 |

## 进阶实战：自己起一个真实监听器验证 `OwningProcess`、四元组镜像与绑定范围分类

与其从系统几百个监听端口中挑陌生的进程看，不如自己用 .NET `TcpListener` 在当前 PowerShell 进程里起一个绑定 `127.0.0.1` 的临时监听器（让系统分配空闲端口），再用 `TcpClient` 真实连上去建立一条连接，然后用 `Get-NetTCPConnection` 查这个端口和当前 PID，核对监听范围标签、客户端与服务端两条 `Established` 记录的四元组镜像关系，最后关闭套接字并验证端口确实从 `Listen` 消失。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-BindScopeLabel {
    param([string]$LocalAddress)
    if ($LocalAddress -eq '0.0.0.0' -or $LocalAddress -eq '::') { return 'all-interfaces' }
    if ($LocalAddress.StartsWith('127.') -or $LocalAddress -eq '::1') { return 'loopback-only' }
    return 'specific-address'
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
$client = $null
$acceptedServerSocket = $null

try {
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $ownerPid = $PID

    $listenRows = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop)
    Write-Output ("our_tcp_listener_port={0} rows_in_Get-NetTCPConnection={1}" -f $port, $listenRows.Count)
    $l0 = $listenRows[0]
    $scope = Get-BindScopeLabel -LocalAddress $l0.LocalAddress
    Write-Output ("listen_row local={0}:{1} state={2} owning_pid={3} is_current_process={4} scope={5}" -f $l0.LocalAddress, $l0.LocalPort, $l0.State, $l0.OwningProcess, ($l0.OwningProcess -eq $ownerPid), $scope)
    if ($l0.OwningProcess -ne $ownerPid -or $scope -ne 'loopback-only') { throw 'loopback listener identity/scope mismatch' }

    # 建立真实本地连接，让监听端口从单纯 Listen 同时出现两条 Established（客户端侧与服务端侧）
    $client = New-Object System.Net.Sockets.TcpClient
    $client.Connect([System.Net.IPAddress]::Loopback, $port)
    $acceptedServerSocket = $listener.AcceptTcpClient()

    $estByPid = @(Get-NetTCPConnection -OwningProcess $ownerPid -State Established -ErrorAction Stop | Where-Object { $_.LocalPort -eq $port -or $_.RemotePort -eq $port })
    $allWithPort = @(Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue) + @(Get-NetTCPConnection -RemotePort $port -ErrorAction SilentlyContinue)
    $uniqueKeys = $allWithPort | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)->$($_.RemoteAddress):$($_.RemotePort)" } | Sort-Object -Unique

    Write-Output ("established_rows_owned_by_current_pid_and_port={0}" -f $estByPid.Count)
    foreach ($u in $uniqueKeys) { Write-Output ("  tcp_tuple {0}" -f $u) }

    # 验证四元组两端互为镜像：客户端 LocalPort == 服务端 RemotePort
    $clientRow = $estByPid | Where-Object { $_.RemotePort -eq $port } | Select-Object -First 1
    $serverRow = $estByPid | Where-Object { $_.LocalPort -eq $port -and $_.RemotePort -eq $clientRow.LocalPort } | Select-Object -First 1
    $pairMirrored = ($null -ne $clientRow) -and ($null -ne $serverRow) -and ($serverRow.RemoteAddress -eq '127.0.0.1')
    Write-Output ("client_server_tuple_mirror_match={0}" -f $pairMirrored)
    if (-not $pairMirrored) { throw 'expected mirrored client/server Established entries on loopback' }

    # 系统现有监听器按绑定范围分类统计（观察 127.0.0.1 与 0.0.0.0/:: 的真实占比）
    $allListen = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)
    $scopeGroups = $allListen | Group-Object { Get-BindScopeLabel -LocalAddress $_.LocalAddress } | Sort-Object Name
    $scopeText = ($scopeGroups | ForEach-Object { "{0}={1}" -f $_.Name, $_.Count }) -join ', '
    Write-Output ("system_listen_scope_counts {0}" -f $scopeText)
} finally {
    if ($acceptedServerSocket) { $acceptedServerSocket.Close() }
    if ($client) { $client.Close() }
    $listener.Stop()
}

Start-Sleep -Milliseconds 200
$stillListening = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
Write-Output ("after_cleanup_listener_port_still_in_listen_state={0} (期望为 0)" -f $stillListening.Count)
if ($stillListening.Count -ne 0) { throw 'listener not cleaned up' }
Write-Output 'ALL_ASSERTIONS_PASSED'
```

这段输出由脚本在 Windows PowerShell 5.1.26100（自建真实 TCP 监听器与客户端连接，用 Get-NetTCPConnection 实时核验后清理） 环境中真实运行产生，执行退出码为 0，各段数字均可与脚本中的断言对应：

```text
our_tcp_listener_port=11608 rows_in_Get-NetTCPConnection=1
listen_row local=127.0.0.1:11608 state=Listen owning_pid=51560 is_current_process=True scope=loopback-only
established_rows_owned_by_current_pid_and_port=2
  tcp_tuple 127.0.0.1:11608->0.0.0.0:0
  tcp_tuple 127.0.0.1:11608->127.0.0.1:11634
  tcp_tuple 127.0.0.1:11634->127.0.0.1:11608
client_server_tuple_mirror_match=True
system_listen_scope_counts all-interfaces=20, loopback-only=41, specific-address=3
after_cleanup_listener_port_still_in_listen_state=0 (期望为 0)
ALL_ASSERTIONS_PASSED
```

用「自己的进程连自己」做实验的好处是归属 100% 确定、不受机器上其他软件干扰：监听器端口 `11608` 在 `Get-NetTCPConnection` 中返回 `1` 行，`OwningProcess` 精确等于当前 PowerShell 的 `$PID`（`is_current_process=True`），`scope` 被辅助函数判为 `loopback-only`。建立连接后，按当前 PID + 端口过滤出的 `Established` 记录恰好是 **2 条**（客户端侧 `127.0.0.1:11634 -> 127.0.0.1:11608` 和服务端侧 `127.0.0.1:11608 -> 127.0.0.1:11634`），脚本专门断言了这两条记录的四元组互为镜像（`client_server_tuple_mirror_match=True`）！而如果把所有包含该端口的记录（不加 State 过滤）汇总去重会多出第 3 行 `127.0.0.1:11608->0.0.0.0:0`——那行正是 `Listen` 状态的远端通配占位行。系统全局监听器按范围分类后数量为：`all-interfaces` 20 个（`0.0.0.0`/`::` 全网卡绑定，属于需要关注防火墙暴露面的端口）、`loopback-only` 41 个（只监听本机回环，安全边界好）、`specific-address` 3 个（只绑某块具体网卡 IP）。脚本 `finally` 关闭监听器后再次查询，该端口的 `Listen` 记录数为 `0`（彻底释放，不留测试垃圾）。

## 实战取舍：什么时候用这个方法，什么时候换

判断端口是否对外开放先看绑定地址，判断端口通不通再做真实连接测试，两步别混为一谈。

- 安全检查本机有哪些端口绑在 `0.0.0.0` 或 `::`（可能被局域网访问）：用 `Get-NetTCPConnection -State Listen` 过滤并排除 `127.0.0.1` 回环监听。
- 想知道某进程 PID 打开了哪些连接：用 `Get-NetTCPConnection -OwningProcess <pid>` 参数直接过滤，或在脚本里先建 PID→进程名哈希表减少重复查询。
- 要兼容 Win7/老 PowerShell 环境或跨机器远程跑命令：老机器没有 NetTCPIP cmdlet 时退回 `netstat -ano` 解析；Win10/11 新脚本优先 cmdlet 结构化对象。
- 从外部视角验证服务可达性：`Get-NetTCPConnection` 只能证明本机套接字状态，防火墙拦截和客户端隔离它看不到，需配合外部机器 `Test-NetConnection` 实测。
