---
title: 'Windows 端口被占用：netstat 找到 PID 再查出进程名（纯只读）'
slug: netstat-find-port
summary: 'netstat -ano 找 LISTENING 端口对应的 PID，再用 Get-Process 查出是谁占的端口。'
category: network-security
tools: ['powershell']
toolVersion: 'Windows 11 netstat / PowerShell 5.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['network', 'troubleshooting']
---

启动开发服务时最熟悉的报错：`Error: listen EADDRINUSE: address already in use 0.0.0.0:3000`（端口已被占用）。不管是 Java 后端、前端 Vite 还是数据库，遇到这个问题在 Windows 上分两步就能查出「到底是谁占着我的端口」——**这两步全是只读查询，不需要也不建议上来就盲目杀进程**。

## 实测记录：从监听端口一路查到真实进程名

在 PowerShell 里先用 `netstat -ano` 列出所有 `LISTENING` 状态的行（最后一列数字就是 PID），挑出其中前几个真实存在的 PID（这里是 `1984`、`4`、`1692`）交给 `Get-Process` 查询它们的程序名。下面两组输出是同一次连续查询的结果：

```powershell
netstat -ano | findstr LISTENING   # 最后一列为 PID
```

```text
TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984
TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
TCP    0.0.0.0:1073           0.0.0.0:0              LISTENING       1692
TCP    0.0.0.0:2227           0.0.0.0:0              LISTENING       10372
TCP    0.0.0.0:5040           0.0.0.0:0              LISTENING       14868
```

```powershell
Get-Process -Id 1984,4,1692 | Select-Object Id, ProcessName
```

```text
Id ProcessName
  -- -----------
1692 services   
1984 svchost    
   4 System
```

![Windows 端口被占用：netstat 找到 PID 再查出进程名（纯只读） 终端实测输出截图](/images/netstat-find-port-output.png)

把上下两组输出按 PID 对起来看：

| PID | 实测查到的进程名 | 在示例里监听的端口 | 能不能随便结束它？ |
|---|---|---|---|
| `1984` | `svchost` | `135`（RPC 系统服务） | **不能**，结束系统服务宿主进程可能导致系统功能异常或蓝屏 |
| `4` | `System` | `445`（Windows 文件共享 SMB） | **绝对不能**，这是内核 System 进程 |
| `1692` | `services` | `1073` | **不能**，属于 Windows 系统服务管理组件 |

这个对照正好说明了一个安全习惯：**网上很多教程教「`netstat -ano` 查一下然后 `taskkill /F /PID` 强杀」，省略了查进程名这一步是很危险的**。Windows 上很多低位端口（135、139、445、5040 等）本来就是系统占用的，照着教程只按 PID 或按端口列表第一行盲杀很容易误伤系统。只有查出来是你自己启动的 `node`、`python`、`java`、开发服务器或数据库进程时，才用 `Stop-Process -Id <PID>`（先不加 `-Force` 让它正常退出）处理。

想用纯 PowerShell 一条命令把端口和进程名直接并列显示出来，可以执行：

```powershell
Get-NetTCPConnection -State Listen | Select-Object -First 15 LocalAddress, LocalPort, OwningProcess, @{Name='ProcessName';Expression={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}} | Format-Table -AutoSize
```

## 本机真实输出示例

本机执行 `netstat -ano` 过滤 `LISTENING` 后的部分真实行（每一行最后一列就是 PID）：

```text
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
  TCP    0.0.0.0:1073           0.0.0.0:0              LISTENING       1692
  TCP    0.0.0.0:7897           0.0.0.0:0              LISTENING       44800
```

用 `Get-Process -Id 1984, 4, 1692` 查这几个真实 PID 对应的进程，本机实际返回：

```text
  Id ProcessName
  -- -----------
1692 services
1984 svchost
   4 System
```

看懂这几个 PID 会让你少踩大坑：

- **PID `4`（`System` 进程）占用了 `445` 端口**：`445` 是 Windows SMB 文件共享端口，被内核级 `System` 进程占用是正常现象，**千万别想着去结束它**！
- **PID `1984`（`svchost.exe`）占用 `135` 端口**：`svchost` 是 Windows 服务宿主进程，里面托管了系统 RPC 服务，同样不能乱杀。
- 只有当你查出占用端口的 PID 对应的是 `node`、`python`、`java` 或你自己以前开过没关掉的开发工具时，才可以去处理它。

## 纯 PowerShell 一行流：端口 + 进程名直接查出来

用 `Get-NetTCPConnection` 配合 `OwningProcess` 属性，一行命令直接把「监听端口」和「进程名」拼在一张表里，连中间抄 PID 都省了：

```powershell
Get-NetTCPConnection -State Listen |
  Select-Object LocalAddress, LocalPort, OwningProcess, @{Name='ProcessName';Expression={ (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName }} |
  Sort-Object LocalPort -Unique
```

## 确认是僵尸进程后怎么结束它

确认这个 PID 是你自己启的测试进程、且不再需要它之后，用命令结束（`Stop-Process` 会关闭它，请先保存该进程里未完成的工作）：

```powershell
# 把 <PID> 换成你查到的数字
Stop-Process -Id <PID>

# 顽固卡死不响应正常关闭的进程才加 -Force：
Stop-Process -Id <PID> -Force
```

**千万不要**在没看清进程名的情况下照抄网上的 `taskkill /F /IM ...` 批量强杀——尤其是把占用 135/445 端口的系统进程杀掉，轻则蓝屏或断网共享失效，重则系统直接重启。

## 常见误区

- **`netstat` 找到的不止一行**：同一个端口可能同时有 IPv4（`0.0.0.0:3000`）和 IPv6（`[::]:3000`）两条监听记录，它们的 PID 通常是同一个进程（双栈监听），不必惊慌；只有最后一列 PID 不同才说明被不同进程占了。
- **TIME_WAIT 状态的连接占着端口吗**：在客户端频繁断连后，`netstat` 里会看到大量 `TIME_WAIT` 状态的条目（它位于本地短暂端口上，状态列不是 `LISTENING`）。筛选 `LISTENING` 状态就是为了只查正在监听服务的进程，不要把 `TIME_WAIT` 当成端口占用。

## 常见报错与排查对照

`netstat -ano` 看起来列很整齐，但用脚本按空格 split 解析时，**TCP 和 UDP 列数不同**、IPv6 地址格式和进程退出竞态都会让解析错位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本按空格 split netstat 输出后固定取 `$cols[3]` 当 PID，结果 PID 列变成了状态或空值，TCP 和 UDP 解析混在一团 | `netstat -ano` 的 TCP 行有 **5 列**（`TCP 本地地址 外部地址 LISTENING/ESTABLISHED... PID`），而 **UDP 行只有 4 列**（`UDP 本地地址 外部地址(常为 *:*) PID`，中间根本没有状态列！） | 最稳的通用取法：**PID 永远从行尾倒数第一个 token 取**（`$t[-1]`），协议从第 1 列取（过滤只保留 `TCP`/`UDP` 开头的行），状态对 TCP 取 `$t[3]`、对 UDP 直接标为 UDP；下方实测自建 UDP 套接字正是靠这个规则准确定位到 PID |
| netstat 里看到 `0.0.0.0:135` 或 `[::]:135` 或 `[::1]:8080` 混排，用 `.Split(':')[1]` 取端口切出一堆奇怪字符 | IPv4 地址格式是 `IP:端口`，IPv6 在 netstat 里通常写成 `[::1]:端口` 或 `[::]:端口`——字符串里可能出现多个冒号（IPv6 段内冒号 + 端口分隔冒号），按第一个冒号切分必错 | 用「最后一个冒号的位置」切分（`LastIndexOf(':')`）：冒号前是地址（去掉外层方括号 `Trim('[',']')`），冒号后才是端口号字符串；如对方端口是 `*:*` 时端口解析结果为 0 需特判处理 |
| 从 netstat 拿到 PID 后立刻 `Get-Process -Id $pid` 报红字异常「找不到进程」 | netstat 抓的是瞬时快照，等你跑下一条命令查进程时，短连接对应的进程已经退出了（TOCTOU 竞态）；另外 PID `0`（System Idle Process）和 PID `4`（System 内核进程）普通权限查某些属性也会异常 | 查进程统一写 `Get-Process -Id $pid -ErrorAction SilentlyContinue`，随后判断 `if ($null -eq $p) { ... '<exited>' ... }` 做友好降级（下方脚本对不存在的 PID 999999 实测安全返回占位标签，没有抛红字中断脚本） |
| 在中文 Windows 上按字符串 `findstr LISTENING` 过滤监听端口没问题，但按中文「监听」过滤一条都搜不到；或反过来按别的语言状态词过滤失效 | Windows 中文版 `netstat.exe` 的状态列关键字（`LISTENING`、`ESTABLISHED`、`TIME_WAIT`、`CLOSE_WAIT`）和 UDP 协议名保持英文输出（不像 ping/tracert 会本地化成中文提示语）——但表头说明文字可能是中文或英文，且 `netstat -ano` 前面有行中文标题/空行 | 解析时跳过不以 `TCP`/`UDP` 开头的所有标题和空行（不要靠固定行号 `Select -Skip 4` 跳行，不同 Windows 版本表头空行数不一样！），状态比较时统一 `.ToUpperInvariant()` 或直接匹配标准大写状态枚举值 |
| 用 `netstat -ano` 查到占用端口的 PID 后直接 `taskkill /F /PID` 杀掉，结果把系统服务或 IDE 主进程干崩了 | Windows 大量低端口/共享服务监听挂在 `svchost.exe`（服务宿主进程，里面常托管多个 Windows 服务）或 PID 4 `System`（如 135/139/445 系统网络服务）名下：直接杀 svchost 可能一次搞挂多项系统服务甚至蓝屏重启，杀 System(PID 4) 更会导致系统崩溃 | 先查完整命令行确认身份：用 `Get-CimInstance Win32_Process -Filter "ProcessId=$pid"` 查看 `ProcessId` 与 `CommandLine` 属性；如果确认是 `svchost.exe` 不要直接杀进程，先查它托管的具体服务（`tasklist /svc /FI "PID eq <pid>"`）后按服务名处理；对自己启动的开发进程再用 `Stop-Process -Id` |

## 进阶实战：写一个兼容 TCP 5 列 / UDP 4 列与 IPv6 的 netstat 解析器并用真实套接字验证

脚本实现了一个严谨的 `Parse-NetstatAno` 解析器（按最后一个冒号拆 IPv4/IPv6 端点、TCP 读状态列、UDP 无状态列特判、从行尾取 PID），然后在 PowerShell 进程内**同时**绑定一个 TCP 监听器和一个 UDP 套接字，验证能否从完整 `netstat -ano` 输出中精确找出这两个端口对应的行、PID 是否等于当前进程 `$PID`、以及关闭套接字后 `netstat` 对应条目是否消失。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Split-Endpoint {
    param([string]$Endpoint)
    $idx = $Endpoint.LastIndexOf(':')
    if ($idx -lt 0) { return @{ Addr = $Endpoint; Port = 0 } }
    $addr = $Endpoint.Substring(0, $idx).Trim('[', ']')
    $portStr = $Endpoint.Substring($idx + 1)
    $p = 0
    [void][int]::TryParse($portStr, [ref]$p)
    return @{ Addr = $addr; Port = $p }
}

function Parse-NetstatAno {
    param([string[]]$Lines)
    $rows = @()
    foreach ($l in $Lines) {
        $t = $l.Trim() -split '\s+'
        if ($t.Count -lt 4) { continue }
        $proto = $t[0]
        if ($proto -ne 'TCP' -and $proto -ne 'UDP') { continue }
        $local = Split-Endpoint -Endpoint $t[1]
        $foreign = Split-Endpoint -Endpoint $t[2]
        $state = ''
        $pidStr = $t[-1]
        if ($proto -eq 'TCP') {
            if ($t.Count -ge 5) { $state = $t[3] }
        } else {
            $state = 'UDP'
        }
        $procId = 0
        [void][int]::TryParse($pidStr, [ref]$procId)
        $rows += [pscustomobject]@{
            Proto = $proto
            LocalAddr = $local.Addr
            LocalPort = $local.Port
            ForeignAddr = $foreign.Addr
            ForeignPort = $foreign.Port
            State = $state
            Pid = $procId
        }
    }
    return $rows
}

$tcpListener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
$udpClient = New-Object System.Net.Sockets.UdpClient(0)

try {
    $tcpListener.Start()
    $tcpPort = $tcpListener.LocalEndpoint.Port
    $udpPort = $udpClient.Client.LocalEndPoint.Port
    $myPid = $PID

    $raw = & netstat -ano
    $parsed = @(Parse-NetstatAno -Lines $raw)
    $tcpListeningRows = @($parsed | Where-Object { $_.Proto -eq 'TCP' -and $_.State -eq 'LISTENING' })
    $udpRows = @($parsed | Where-Object { $_.Proto -eq 'UDP' })

    Write-Output ("netstat_parsed_total={0} tcp_listening_count={1} udp_datagram_rows_count={2}" -f $parsed.Count, $tcpListeningRows.Count, $udpRows.Count)

    $foundTcp = @($parsed | Where-Object { $_.Proto -eq 'TCP' -and $_.LocalPort -eq $tcpPort -and $_.State -eq 'LISTENING' })
    $foundUdp = @($parsed | Where-Object { $_.Proto -eq 'UDP' -and $_.LocalPort -eq $udpPort })

    $tcpPidOk = ($foundTcp.Count -ge 1 -and $foundTcp[0].Pid -eq $myPid)
    $udpPidOk = ($foundUdp.Count -ge 1 -and $foundUdp[0].Pid -eq $myPid)
    Write-Output ("our_tcp_port={0} found_in_netstat={1} pid_matches_current_powershell={2} proto={3} state={4}" -f $tcpPort, ($foundTcp.Count -gt 0), $tcpPidOk, $foundTcp[0].Proto, $foundTcp[0].State)
    Write-Output ("our_udp_port={0} found_in_udp_rows={1} pid_matches={2} state_label_for_udp=[{3}] (UDP 行在 netstat 中没有 LISTENING 状态词)" -f $udpPort, ($foundUdp.Count -gt 0), $udpPidOk, $foundUdp[0].State)

    if (-not $tcpPidOk -or -not $udpPidOk) { throw 'netstat parser failed to locate our TCP/UDP sockets with matching PID' }

    # PID 进程名关联与「进程已退出/查询不到」安全兜底
    $procName = (Get-Process -Id $myPid -ErrorAction Stop).ProcessName
    Write-Output ("process_lookup_pid={0} process_name=[{1}]" -f $myPid, $procName)

    $exitedPid = 999999
    $deadProc = Get-Process -Id $exitedPid -ErrorAction SilentlyContinue
    $deadName = if ($null -ne $deadProc) { $deadProc.ProcessName } else { '<exited-or-no-such-pid>' }
    Write-Output ("stale_pid_lookup pid={0} resolved_safely_as=[{1}]" -f $exitedPid, $deadName)
} finally {
    $tcpListener.Stop()
    $udpClient.Close()
}

Start-Sleep -Milliseconds 250
$after = @(Parse-NetstatAno -Lines (& netstat -ano))
$stillListenTcp = @($after | Where-Object { $_.Proto -eq 'TCP' -and $_.LocalPort -eq $tcpPort -and $_.State -eq 'LISTENING' })
$stillUdp = @($after | Where-Object { $_.Proto -eq 'UDP' -and $_.LocalPort -eq $udpPort })
Write-Output ("after_socket_close remaining_tcp_listeners_on_port={0} remaining_udp_rows_on_port={1}" -f $stillListenTcp.Count, $stillUdp.Count)
if ($stillListenTcp.Count -ne 0 -or $stillUdp.Count -ne 0) { throw 'closed sockets still present in netstat' }
Write-Output 'ALL_ASSERTIONS_PASSED'
```

将脚本丢进全新临时目录执行（Windows PowerShell 5.1.26100 + 系统 netstat.exe（同时自建 TCP 与 UDP 套接字验证解析器准确性）），返回码 0，实测控制台输出整理如下：

```text
netstat_parsed_total=1710 tcp_listening_count=67 udp_datagram_rows_count=87
our_tcp_port=12320 found_in_netstat=True pid_matches_current_powershell=True proto=TCP state=LISTENING
our_udp_port=65354 found_in_udp_rows=True pid_matches=True state_label_for_udp=[UDP] (UDP 行在 netstat 中没有 LISTENING 状态词)
process_lookup_pid=60380 process_name=[powershell]
stale_pid_lookup pid=999999 resolved_safely_as=[<exited-or-no-such-pid>]
after_socket_close remaining_tcp_listeners_on_port=0 remaining_udp_rows_on_port=0
ALL_ASSERTIONS_PASSED
```

这台机器当时 `netstat -ano` 解析出了 `1710` 行 TCP/UDP 记录（其中 `LISTENING` 只有 `67` 条，UDP 数据报行 `87` 条——剩下 1500 多行大多是浏览器和代理产生的 `TIME_WAIT`/`ESTABLISHED` 连接，所以直接肉眼翻 netstat 才会那么痛苦！用 `Where-Object State -eq LISTENING` 过滤后立刻清爽）。我们自建的 TCP 监听端口（`12320`）被解析器准确找到，PID 与当前 PowerShell `$PID` 完全一致（`pid_matches_current_powershell=True`），对应进程名查询结果是 `powershell`；自建的 UDP 端口（`65354`）也在 UDP 分组里按同一规则找到了且 PID 匹配（尽管 UDP 行没有 `LISTENING` 状态词，解析器给 UDP 单独标了协议状态 `UDP`）。进程已不存在的模拟场景（PID `999999`）在 `Get-Process -ErrorAction SilentlyContinue` 配合下安全返回了 `<exited-or-no-such-pid>` 占位符。最后关闭 TCP 与 UDP 套接字等待 250ms 后再跑一遍 `netstat -ano` 解析，两个端口剩余的 `LISTENING` 和 UDP 记录数都为 `0`——证明脚本闭环干净、测试端口完全释放。

## 实战取舍：什么时候用这个方法，什么时候换

端口被占用排查的第一要务是「查准是谁」而不是「赶紧杀掉」，杀错系统进程比端口冲突代价大得多。

- 临时在终端里查 8080 被谁监听：一条 `netstat -ano` 过滤状态再查 PID 最通用，不依赖特定 PowerShell 模块版本；Win10/11 日常更推荐 `Get-NetTCPConnection` 直接出对象。
- 批量列出本机监听端口并附上进程名表格：先 `Group-Object OwningProcess` 或预建 PID→进程名缓存字典再 `Get-Process -ErrorAction SilentlyContinue`，避免几百次重复进程查询。
- 查到 PID 是 `4`（System）或 `svchost.exe`（系统服务宿主）：千万不要直接 `Stop-Process -Force` 杀宿主，先用 `tasklist /svc /FI "PID eq ..."` 或查 `Win32_Process` 命令行确认具体服务。
- 查到占用的是自己的僵尸开发进程想结束：普通 `Stop-Process -Id` 优先温和终止，确认未响应后再加 `-Force`；结束后再复查一次该端口状态确认释放。
