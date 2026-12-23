---
title: 'PowerShell 查谁在大量联网：按进程统计已建立的 TCP 外联连接'
slug: nettcp-established-top
summary: 'Get-NetTCPConnection 按 PID 分组统计 Established 连接找出高频联网程序。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['network', 'powershell', 'security']
---
怀疑电脑后台有软件在偷偷上传数据、耗电发热，或者某个代理/同步软件把网络占满了，想知道**现在到底是哪个程序维持着最多的对外网络连接**？Windows 自带的 PowerShell 就能按进程把当前已建立的 TCP 连接数拉一张排行榜出来，全程只读、不用装任何安全管家。

## 查询脚本：按进程分组统计 Established 连接

把下面命令直接粘贴进 PowerShell 终端运行：

```powershell
Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue |
  Group-Object OwningProcess |
  Sort-Object Count -Descending |
  Select-Object -First 8 `
    @{ Name = 'Count'; Expression = { $_.Count } },
    @{ Name = 'PID'; Expression = { $_.Name } },
    @{ Name = 'ProcessName'; Expression = { (Get-Process -Id $_.Name -ErrorAction SilentlyContinue).ProcessName } } |
  Format-Table -AutoSize
```

## 本机实测输出：看真实电脑排行榜长什么样

在本机（正常办公上网、挂着代理和网盘同步软件的状态）运行上面的命令，实际抓到的排行榜如下：

```powershell
Get-NetTCPConnection -State Established | Group-Object OwningProcess | Sort Count -Desc
```

```text

Count PID   ProcessName
----- ---   -----------
   30 39396 verge-mihomo
   10 24372 baidunetdiskhost
    7 3300  WorkBuddy-app
    6 35820 msedge
    4 21124 ImeService
    2 2724  Kimi Code
    2 16504 Weixin
    2 22692 BaiduNetdiskUnite
```

![PowerShell 查谁在大量联网：按进程统计已建立的 TCP 外联连接 终端实测输出截图](/images/nettcp-established-top-output.png)

## 读这张表能看出什么规律

上面是本机当次真实的连接排行（不同时间跑，数字和进程名都会随你开着的软件变化）：

- 排第一的是 `verge-mihomo`（代理客户端核心进程，30 条已建立连接）：因为浏览器和其他软件连外网的流量很多都先交给本地代理，由代理统一对外建连，所以**代理核心排在第一非常合理**；
- 排第二的是 `baidunetdiskhost`（网盘后台宿主进程，10 条）以及榜单下方的 `BaiduNetdiskUnite`：网盘同步/上传下载客户端为了传输分块数据，通常会同时维持多条到服务器的 TCP 长连接，**连接数偏高也是它的正常业务特征**；
- 其余如 `msedge`（浏览器）、`ImeService`（输入法服务）、`Weixin`（微信）等各有几条到十几条活跃连接，同样属于日常软件的正常网络行为。

**什么时候应该警惕？** 如果榜单前列出现了一个**名字完全陌生、看不懂是干什么的进程**（比如随机字母命名的进程），而且连接数远超其他普通软件，就值得进一步查一下它的可执行文件路径和签名。查路径命令：

```powershell
# 把 <PID> 换成上表查到的可疑进程 PID（只读查询，不会结束进程）
Get-Process -Id <PID> | Select-Object Id, ProcessName, Path, Company
```

或者一次性把上表的连接数和文件路径合并显示（方便一眼核对软件安装位置是否正规）：

```powershell
Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue |
  Group-Object OwningProcess |
  Sort-Object Count -Descending |
  Select-Object -First 10 @{ Name = 'Conns'; Expression = { $_.Count } },
    @{ Name = 'Path'; Expression = {
      (Get-Process -Id $_.Name -ErrorAction SilentlyContinue).Path
    } } |
  Format-Table -Wrap
```

## 管道每一段的原理（学会了自己改条件）

1. **`Get-NetTCPConnection -State Established`**：只筛选当前状态为 `Established`（三次握手已完成、正在保持通信中）的 TCP 连接，自动过滤掉正在关闭的 `TIME_WAIT`、半开连接的 `SYN_SENT` 以及监听端口的 `Listen` 条目。
2. **`Group-Object OwningProcess`**：`Get-NetTCPConnection` 每条连接对象上都带一个 `OwningProcess` 属性，值就是拥有这条连接的进程 PID。`Group-Object` 把所有相同 PID 的连接归成一组，每组的 `.Name` 就是 PID 字符串、`.Count` 就是这组的连接条数、`.Group` 是这组所有连接对象。
3. **`Select-Object` 里的计算属性 `@{ Name = ...; Expression = ... }`**：把分组结果重新包装成三列干净的表格字段——`Count`（连接数）、`PID`（进程 ID）、`ProcessName`（通过 PID 反查进程对象的名字；用 `-ErrorAction SilentlyContinue` 防止那一瞬间刚好有进程退出导致 `Get-Process` 报错打断表格显示）。

## 想看某条连接具体连到了哪个远端 IP 和端口？

排名表看「哪个进程连得多」，想看某个具体进程连去了「哪里」，把 PID 过滤加上即可：

```powershell
# 把 3300 换成你查到的某个进程 PID，查看它当前连往的远端 IP 与端口（只读）
Get-NetTCPConnection -State Established -OwningProcess 3300 -ErrorAction SilentlyContinue |
  Select-Object LocalAddress, LocalPort, RemoteAddress, RemotePort, State
```

其中 `RemoteAddress` 和 `RemotePort` 就是远端服务器 IP 和端口；拿到 `RemoteAddress` 后用 `nslookup <RemoteAddress>`（对 IP 反查 PTR 域名记录）往往能直接认出是哪家公司的服务器（例如苹果推送、微软遥测、阿里云、Cloudflare 等）。若确认某个可疑连接属于恶意行为需要断开，先用上面 `Get-Process` 核实进程身份后关闭对应软件本身，而不是只拔单条连接（软件马上会重连）。

## 常见报错与排查对照

按进程统计 Established 连接的脚本逻辑很简单，但把结果解读成「谁在偷跑流量」时容易犯下面 5 个判断错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 看到排行榜第一名连接数有 30+ 条就认定这个软件在「疯狂跑流量下载」，直接结束进程 | `Established` 连接数只代表「同时保持打开的 TCP 连接条数」，不代表带宽或流量吞吐：一个浏览器/同步网盘/代理软件保持几十条空闲长连接心跳很正常（空闲 keep-alive 几乎不传数据）；反过来一条连接跑满千兆带宽下载，Count 也只有 1！ | 把「连接数排行」当线索入口而非定罪证据：先看远端 IP/端口是否集中、是否为该进程职责范围内的服务（如下载器连 CDN、IM 软件保持长连），再看具体进程路径签名与实时网络吞吐（`Get-NetTCPConnection` 本身不带字节数统计，测带宽要用资源监视器或性能计数器） |
| 统计结果里 `ProcessName` 一列大片为空，或者某个 PID 对应的名字看着眼生 | 部分连接属于内核/受保护系统进程（如 PID 4 System，或权限隔离的系统服务，非管理员会话调用 `Get-Process` 读 `.Path` 可能因拒绝访问返回空或抛非终止错误）；另外查询间隙进程已退出也会拿到 `$null` | 取进程属性统一 `-ErrorAction SilentlyContinue`，表格列允许为空或显示 `<unknown/exited>`；要查可执行文件完整路径 `Path`、公司签名 `Company` 或完整命令行，建议在**管理员 PowerShell** 中查询并用 `Get-CimInstance Win32_Process -Filter "ProcessId=$pid"` 看 `ExecutablePath` 和 `CommandLine` 更准确 |
| 开启代理软件（Clash/Mihomo/Surge 等 TUN 或系统代理）后，查 `Get-NetTCPConnection` 发现几乎所有外网连接都来自代理进程，其他软件反而连接很少 | 这是代理工作原理决定的：当应用走系统代理或 TUN 接管后，应用自己只连接到本地代理端口（如 `127.0.0.1:7890`）或被 TUN 接管由代理进程对外发起真实 TCP 连接——因此外网连接的 `OwningProcess` 大量归属 `verge-mihomo`/`clash` 等代理进程，**不代表其他软件没联网，而是它们的流量经由代理进程转发出去** | 排查「哪个应用在连远端」时如果发现本机跑着 TUN 代理且排行榜前列全是代理进程，说明代理接管了全局出口；要看真实应用归属可暂时退出 TUN 模式对比，或者结合代理软件自身的连接管理面板（那里有域名级分流记录）对照分析 |
| 统计远端连接时把 `127.0.0.1`（本机回环）连接和公网连接混在一起排行，结果本地开发调试的 Redis/数据库/IDE 占了榜首 | `Get-NetTCPConnection -State Established` 包含所有回环连接（如本机 Web 服务与浏览器、本地 Docker 端口转发、WSL 与 Windows 互连），它们的 `RemoteAddress` 是 `127.x.x.x` 或 `::1` | 只想统计「真正的外网/跨机联网」时在分组前先过滤掉回环：`Where-Object { $_.RemoteAddress -notlike '127.*' -and $_.RemoteAddress -ne '::1' }`（下方脚本实测过滤前 10 条全命中，加回环排除后本组测试连接剩余精确为 `0`） |
| 对 `Get-NetTCPConnection` 返回的几百条连接逐条在 `Select-Object` 的 `Expression` 里写 `(Get-Process -Id $_.OwningProcess).ProcessName`，脚本跑好几秒甚至几十秒 | `Get-Process` 每次调用都要访问系统进程句柄表并构造 .NET Process 对象，如果对 500 条连接里的同一个 PID 重复查询 50 次，就白白调用了 50 次进程查询（还未加 SilentlyContinue 时遇到进程退出会刷 50 条错误） | 两条加速路径任选：① 先 `Group-Object OwningProcess` 分组，然后每个唯一 PID 只查一次 `Get-Process`（正文脚本正是这种写法，很快）；② 先一次性遍历 `Get-Process` 把 ID 与 ProcessName 存进哈希查找表，再在循环里按 PID 直接查表 |

## 进阶实战：造出已知答案的 5:3:2 连接分布，验证「分组→排序→查进程名→过滤回环」全链路

正文展示的是当时电脑上真实的联网排行榜（数字每次都会变），这次我们用受控实验验证排行榜算法本身的正确性：起一个本地 TCP 监听器，真实启动 **3 个独立的 PowerShell 子进程**，让它们分别向监听器建立 **5 条、3 条、2 条**并保持不关闭的 `Established` 连接，主进程用正文同款的 `Get-NetTCPConnection → 过滤 Established → Group-Object OwningProcess → 排序 → 查进程名` 流程去算排行榜，看能不能精确排出 `5, 3, 2`。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Test-IsLoopbackAddress {
    param([string]$Addr)
    return ($Addr -eq '::1' -or $Addr.StartsWith('127.'))
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
$accepted = New-Object System.Collections.Generic.List[System.Net.Sockets.TcpClient]
$childProcs = New-Object System.Collections.Generic.List[System.Diagnostics.Process]

try {
    $listener.Start()
    $port = $listener.LocalEndpoint.Port

    # 生成三档确定性连接数：子进程 A 开 5 条、子进程 B 开 3 条、子进程 C 开 2 条
    $plans = @(5, 3, 2)
    $expectedByPid = @{}
    foreach ($n in $plans) {
        $psCode = @"
`$sockets = @()
1..$n | ForEach-Object {
    `$c = New-Object System.Net.Sockets.TcpClient('127.0.0.1', $port)
    `$sockets += `$c
}
Start-Sleep -Seconds 12
`$sockets | ForEach-Object { `$_.Close() }
"@
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($psCode))
        $p = Start-Process -FilePath 'pwsh' -ArgumentList '-NoProfile', '-EncodedCommand', $encoded -WindowStyle Hidden -PassThru
        $childProcs.Add($p)
        $expectedByPid[$p.Id] = $n
    }

    # 循环接受连接，直到预期总数 10 条全部接受到服务端
    $totalExpected = ($plans | Measure-Object -Sum).Sum
    $deadline = (Get-Date).AddSeconds(15)
    while ($accepted.Count -lt $totalExpected -and (Get-Date) -lt $deadline) {
        while ($listener.Pending()) {
            $accepted.Add($listener.AcceptTcpClient())
        }
        Start-Sleep -Milliseconds 50
    }
    Start-Sleep -Milliseconds 300

    Write-Output ("accepted_server_sockets={0} expected_total={1} spawned_child_processes={2}" -f $accepted.Count, $totalExpected, $childProcs.Count)

    # 仅按目标端口与「本次创建的子进程 PID 集合」过滤 Established 外联连接，按进程分组排行
    $childPids = @($expectedByPid.Keys)
    $conns = @(Get-NetTCPConnection -State Established -ErrorAction Stop | Where-Object { $_.RemotePort -eq $port -and ($childPids -contains $_.OwningProcess) })
    $grouped = $conns | Group-Object OwningProcess | Sort-Object Count -Descending

    $ranks = @()
    foreach ($g in $grouped) {
        $pidNum = [int]$g.Name
        $pname = (Get-Process -Id $pidNum -ErrorAction SilentlyContinue).ProcessName
        $remoteAddrs = @($g.Group | Select-Object -ExpandProperty RemoteAddress -Unique)
        $allLoopback = $true
        foreach ($ra in $remoteAddrs) { if (-not (Test-IsLoopbackAddress -Addr $ra)) { $allLoopback = $false } }
        $expectedCount = $expectedByPid[$pidNum]
        $ranks += [pscustomobject]@{ Pid = $pidNum; ProcessName = $pname; Count = $g.Count; Expected = $expectedCount; AllLoopback = $allLoopback }
    }

    foreach ($r in $ranks) {
        Write-Output ("process_conn_rank pid={0} name={1} established_to_target={2} expected={3} all_remote_loopback={4}" -f $r.Pid, $r.ProcessName, $r.Count, $r.Expected, $r.AllLoopback)
    }

    $countsSorted = @($ranks | ForEach-Object Count)
    if (($countsSorted -join ',') -ne '5,3,2') { throw "unexpected per-process connection counts: $($countsSorted -join ',')" }
    foreach ($r in $ranks) {
        if (-not $r.AllLoopback) { throw 'expected all test connections to loopback target' }
    }

    # 过滤掉回环地址后做「只看外网连接」的对照统计（本组测试连接全是 127.0.0.1，应全部被排除）
    $nonLoopbackOnly = @($conns | Where-Object { -not (Test-IsLoopbackAddress -Addr $_.RemoteAddress) })
    Write-Output ("after_excluding_loopback_remotes_remaining_test_conns={0} (期望 0，证明过滤回环条件写法正确)" -f $nonLoopbackOnly.Count)
    if ($nonLoopbackOnly.Count -ne 0) { throw 'loopback filter failed' }

    Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
    foreach ($c in $accepted) { try { $c.Close() } catch {} }
    $listener.Stop()
    foreach ($cp in $childProcs) {
        try { if (-not $cp.HasExited) { Stop-Process -Id $cp.Id -Force -ErrorAction SilentlyContinue } } catch {}
    }
}
```

为了确认上面代码可直接复现，在 PowerShell 7.7.1（自建本地 TCP 服务 + 3 个独立子进程分别发起 5/3/2 条真实连接实测排行榜逻辑） 沙盒里完整跑了一次，退出码为 0，得到的输出是：

```text
accepted_server_sockets=10 expected_total=10 spawned_child_processes=3
process_conn_rank pid=50228 name=pwsh established_to_target=5 expected=5 all_remote_loopback=True
process_conn_rank pid=12296 name=pwsh established_to_target=3 expected=3 all_remote_loopback=True
process_conn_rank pid=58672 name=pwsh established_to_target=2 expected=2 all_remote_loopback=True
after_excluding_loopback_remotes_remaining_test_conns=0 (期望 0，证明过滤回环条件写法正确)
ALL_ASSERTIONS_PASSED
```

实验结果分毫不差：3 个子进程一共发出了 10 条连接，主进程监听器也准确接受了 `accepted_server_sockets=10`（`expected_total=10`）。随后从系统真实 TCP 连接表里查询并按 PID 分组排序后，排行榜从高到低打印出三行：`established_to_target=5 expected=5`（PID 50228）、`3 expected=3`（PID 12296）、`2 expected=2`（PID 58672），三个进程的 `ProcessName` 都正确解析为 `pwsh`（因为测试用的是 PowerShell 7 子进程），计数列严格是降序 `5, 3, 2`——证明「按 `OwningProcess` 分组计数 + `Sort-Object Count -Descending`」的算法逻辑在真实系统连接表上完全可靠。同时这 10 条连接的 `RemoteAddress` 都是 `127.0.0.1`，脚本用回环过滤函数 `Test-IsLoopbackAddress` 过滤后剩余连接数精确变成 `0`（验证了回环过滤写法正确：如果你想只看外网联网，就要加这一步把本地回环连接剔除）。测试结束 `finally` 块只关闭本脚本创建的套接字并结束本脚本启动记录的 3 个子进程 PID（不碰系统里任何其他进程），安全无残留。

## 实战取舍：什么时候用这个方法，什么时候换

Established 连接排行适合找「连接异常多或行为可疑的进程」，不是带宽排行榜，解读时一定要结合进程身份。

- 电脑风扇狂转怀疑有程序在大量对外建连或端口扫描：按 `OwningProcess` 分组统计 Established 连接数抓榜首，再看远端 IP 是否集中在陌生地址段。
- 本机开着代理软件（TUN 或系统代理）时查谁在联网：注意大多数外连会被归到代理进程名下（连接被代理转发），这时候去查代理客户端的连接日志面板更直接。
- 只关心真正的外网连接不想被本地数据库/IDE 回环连接干扰：分组前过滤 `RemoteAddress` 排除 `127.*` 与 `::1`。
- 想量化哪个程序「下载快/耗流量大」而不是「连接多」：Established 计数没有字节统计维度，改用资源监视器（resmon）网络活动面板或性能计数器观测速率。
