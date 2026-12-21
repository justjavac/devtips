---
title: 'PowerShell 查谁在大量联网：按进程统计已建立的 TCP 外联连接'
slug: nettcp-established-top
summary: 'Get-NetTCPConnection 按 PID 分组统计 Established 连接找出高频联网程序。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
