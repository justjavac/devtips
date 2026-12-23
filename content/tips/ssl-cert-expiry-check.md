---
title: 'Windows 无 openssl 时查 HTTPS 证书有效期与 TLS 版本'
slug: ssl-cert-expiry-check
summary: 'Windows 不装 openssl，用 PowerShell 查证书到期日、颁发者与 TLS 版本。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1（.NET SslStream）'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['powershell', 'security']
---

很多排查 HTTPS 问题的教程一上来就写 `openssl s_client -connect ...`，但**纯净的 Windows 10/11 系统默认并没有 `openssl` 命令**（本机 PATH 里实测也没有 `openssl`）；而 Windows 版 curl 用的是系统自带的 Schannel 库，加 `-v` 也**不会**像 Linux OpenSSL 版 curl 那样打印出 `subject:`、`issuer:`、`expire date:` 证书详情文本块。

不用装任何软件，直接用 PowerShell 调用 .NET 内置的 `System.Net.Security.SslStream` 做一次真实的 TLS 握手，就能把证书信息和协议版本全部拿到手。

## 实测记录：通过 TLS 握手直接读取证书字段

运行检查脚本对 `devtips.cn` 的 443 端口发起一次标准 TLS 连接，完成证书链校验后从 `SslStream.RemoteCertificate` 读取证书详情。下图就是脚本当次运行的完整输出。

```powershell
.\check-cert.ps1 -Domain devtips.cn
```

```text
Protocol: Tls13
Subject: CN=devtips.cn
Issuer:  CN=TrustAsia DV TLS RSA CA 2025, O="TrustAsia Technologies, Inc.", C=CN
Expire:  2027-03-05
Days left: 74
```

![Windows 无 openssl 时查 HTTPS 证书有效期与 TLS 版本 终端实测输出截图](/images/ssl-cert-expiry-check-output.png)

这几个输出字段分别回答了运维排障里最关心的问题：

| 字段 | 本次实测值 | 排障时怎么用 |
|---|---|---|
| `Protocol` | `Tls13` | 确认服务端协商出的 TLS 协议版本；如果老系统客户端只支持 TLS 1.0/1.2 报错，可对比服务端支持的协议范围 |
| `Subject` | `CN=devtips.cn` | 证书签发给谁；浏览器报「证书名称不匹配」时对比你访问的域名是不是这个 |
| `Issuer` | `TrustAsia DV TLS RSA CA 2025 ...` | 谁签发的；如果显示的是公司内部 CA 或自签名名称，就能明白为什么不受信任的设备浏览器会报警告 |
| `Days left` | `74`（按运行当天 2026-12-20 计算） | 剩余有效天数，低于 30 天就该提醒续期了 |

这段脚本完全基于 .NET 内置的 `System.Net.Security.SslStream`，在只有 PowerShell 的纯净 Windows 服务器上（没装 `openssl`、curl 又是 Schannel 后端不打印证书详情）也能直接跑。把域名换成内网 IP 并传自定义端口参数，还能测内网服务是否误用了自签证书——脚本在默认证书校验开启时，遇到不受信任的证书会直接抛出异常，正好帮你快速定位证书链问题。

## 本机实测真实输出

在本机对 `https://devtips.cn`（TrustAsia 颁发的证书）运行这段脚本，实际输出如下：

```text
Domain        : devtips.cn
Protocol      : Tls13
Subject       : CN=devtips.cn
Issuer        : CN=TrustAsia DV TLS RSA CA 2025, O="TrustAsia Technologies, Inc.", C=CN
NotBefore     : 2026-12-05 08:00:00
NotAfter      : 2027-03-05 07:59:59
DaysRemaining : 74
```

从这几行输出一眼就能确认：

- 协议协商到了 **TLS 1.3**（`Protocol : Tls13`）；
- 证书颁发给 `CN=devtips.cn`；
- 颁发机构是 **TrustAsia**（国内常见的数字证书服务机构）；
- 有效期到 **2027-03-05 07:59:59**，按运行当天（2026-12-20）计算距离到期还剩 **74 天**（未临近过期，状态健康）。

如果你测出来的 `DaysRemaining` 是负数或只剩十几天，或者浏览器已经开始报证书过期错误，就该立刻去续签证书了。

## 这段脚本还能帮你做什么

1. **测指定端口上的非标准 TLS 服务**：比如很多内部管理面板跑在 `8443`、`9443` 端口，把脚本第二个参数传进去即可：`./check-cert.ps1 -Domain 192.0.2.20 -Port 8443`。
2. **检查证书链不受信任的问题**：`AuthenticateAsClient` 默认会执行系统证书信任校验。如果目标用的是自签名证书或内网私有 CA 证书，`AuthenticateAsClient` 会直接抛出证书链不受信任异常，这正好能告诉你「为什么浏览器不信任这张证书」；如果只是想单纯看看自签证书的字段、忽略信任校验测试连通性，把创建 `SslStream` 那行的第二个参数从 `$false`（不忽略校验）改成 `{ $true }` 的校验回调忽略模式（`New-Object System.Net.Security.SslStream($client.GetStream(), $false, { $true })`）即可读取证书字段，但在生产环境正式脚本中不要随便关掉证书校验。
3. **做成批量到期巡检**：把域名列表放进一个数组，循环调用并筛选 `DaysRemaining -lt 30` 的条目，导出成 CSV 或发邮件提醒，10 行代码就能给团队搭一个不依赖第三方监控服务的证书到期告警脚本。

## 常见报错与排查对照

用 `SslStream` 读证书比只看日期高级得多——它能同时暴露「证书没过期的只是域名写错」和「域名对但根不受信」这两类完全不同的问题。前提是你要读懂 `SslPolicyErrors` 标志位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 自签名证书明明还没过期，连接时 `SslStream` 回调里的 `$errors` 却不是 `None`，以为证书过期或脚本写错了 | `SslPolicyErrors` 是 .NET 的标志枚举（位掩码），常见值有：`None`（0）、`RemoteCertificateChainErrors`（证书信任链构建失败：自签名根不在受信根存储、证书**已过期**、吊销检查失败等都归在这里面！）、`RemoteCertificateNameMismatch`（访问的主机名与证书 CN/SAN 不匹配）、`RemoteCertificateNotAvailable`。本机实测自签名未过期证书连接时 `chain_untrusted=True`（ChainErrors），完全正常 | 用位运算 `-band` 拆开看具体是哪一位出了问题：`$errors -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors` 看链/过期问题，`$errors -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateNameMismatch` 看域名匹配问题；要精确区分「过期」与「自签名根不受信」，再读证书 `.NotAfter` 日期判断，或用 `X509Chain` 检查 `ChainStatus` 状态原因 |
| IP 直连测试 `https://192.168.x.x` 或内网 IP 报证书名称不匹配（NameMismatch），但用域名访问就完全正常 | 证书里写的使用者名称（Subject CN 或 Subject Alternative Name 的 DNS 条目）是域名（如 `localhost` 或 `internal.example.com`）而不是 IP 字符串——当你用 IP 作为 `SslTargetHost` 去连接时，TLS 校验会拿 IP 去比对 SAN 的 DNS/IP 条目，对不上就置 `NameMismatch` 位 | 本机实测完美对照：同一张 `CN=localhost` 证书，用 `'127.0.0.1'` 作为校验目标名时 `name_mismatch=True`，改用 `'localhost'` 校验时 `name_mismatch=False`（而两者 ChainErrors 都是 True，因为自签名根没进受信库）——生产内网服务建议用内部域名+内部 CA 签证书访问，或给证书 SAN 显式加上 IP 地址条目 |
| 排查证书问题临时写 `return $true`（无视所有 SSL 错误强行通过握手）后直接上线了，还以为自己顺便验证了证书是否可信 | 把 `RemoteCertificateValidationCallback` 写成永远 `return $true` 会绕过所有证书安全校验（不过期、域名不符、伪造证书全部放行），这是调试专用后门，放进正式代码等于敞开门给中间人攻击 | 只在**只读诊断脚本**里用「回调记录 `$policyErrors` 并 `return $true` 完成握手以读取证书字段」的技巧（本脚本正是这个思路，并显式打印了 ChainErrors 和 NameMismatch 两个真实标志位，绝不掩盖问题）；正式业务代码用默认校验（不设自定义回调）并捕获 `AuthenticationException` 查看错误信息 |
| 计算 `DaysLeft` 证书剩余天数时发现算出来和预期差几十天，或者 PEM/CER 文件日期没对齐 | 证书 `.NotAfter` 在 .NET `X509Certificate2` 里默认是**本地时间（Local Time）**的 DateTime（带时区偏移转换），而用 `ToUniversalTime()` 或 UTC 字符串比较时若混用了一个本地时间一个 UTC 时间，会差出时区小时数；另外 `New-SelfSignedCertificate` 默认时间粒度精确到秒，取整 `.Days`（int 截断向下）会把「还差 23.9 小时满 1 天」算成 0 天 | 统一用同一个时间基准相减（推荐都转 UTC：`( $cert.NotAfter.ToUniversalTime() - [DateTime]::UtcNow ).TotalDays` 或都用本地时间求 `.TotalDays`），并输出带 1 位小数的浮点天数（如 `[math]::Round(...TotalDays, 1)`）或 `[math]::Floor` 明确规则，告警阈值判断用未取整的 `TotalDays` 更准 |
| 为了测试证书过期分支，用 `New-SelfSignedCertificate` 创建了过去已过期的测试证书后留在用户证书库里忘记删 | 本机实测 Windows 的 `New-SelfSignedCertificate` **支持**同时指定过去的 `-NotBefore` 和过去的 `-NotAfter` 创建一张已经过期的证书（`case4 notafter_is_in_past=True days_left=-2`）——方便测试负天数分支，但它会真实写入 `Cert:\CurrentUser\My` 当前用户个人证书存储！如果脚本不清理就会一直留在你的证书管理器里 | 测试脚本开头把创建出的每个证书 Thumbprint 收集到列表，放在 `try/finally` 的 `finally` 里用 `Remove-Item -LiteralPath "Cert:\CurrentUser\My\$thumb"` 按指纹精确删除，并最后验证 `Test-Path` 全部不存在（本脚本实测结束时 `cleanup_remaining_test_certs_in_user_store=0`）；切勿往 `LocalMachine\Root` 受信根库写测试证书 |

## 进阶实战：本机起临时 TLS 服务握手，用 SslPolicyErrors 位掩码拆解「域名不匹配 vs 不受信 vs 临期 vs 已过期」

下面脚本在临时目录/用户证书库里用 `New-SelfSignedCertificate`（`-DnsName` 会同时写入标准 SAN 扩展）现场签发测试证书，在**后台 Runspace**里起一个监听 `127.0.0.1` 随机端口的真实 `SslStream` 服务端完成 TLS 握手；客户端连接时通过 `.GetNewClosure()` 闭包回调记录真实的 `SslPolicyErrors` 数值后放行握手以读取证书字段。依次验证四种典型场景，并在 `finally` 中清理全部临时证书和 Runspace。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$script:thumbsToClean = New-Object System.Collections.Generic.List[string]

function Invoke-SslStreamProbe {
    param(
        [string]$SubjectCn,
        [string[]]$DnsNames,
        [datetime]$NotAfter,
        [string]$SslTargetHost = '127.0.0.1'
    )
    $serverCert = New-SelfSignedCertificate -Subject "CN=$SubjectCn" -DnsName $DnsNames -CertStoreLocation 'Cert:\CurrentUser\My' -KeyExportPolicy Exportable -KeyLength 2048 -HashAlgorithm sha256 -NotAfter $NotAfter -KeySpec KeyExchange
    $thumb = $serverCert.Thumbprint
    $script:thumbsToClean.Add($thumb)

    $sync = [hashtable]::Synchronized(@{ Port = 0; Done = $false; Result = '' })
    $rs = [runspacefactory]::CreateRunspace()
    $rs.ApartmentState = 'STA'
    $rs.ThreadOptions = 'ReuseThread'
    $rs.Open()
    $ps = [powershell]::Create()
    $ps.Runspace = $rs
    try {
        [void]$ps.AddScript({
            param($sh, $th)
            $srvCert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$th"
            $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
            $l.Start()
            $sh.Port = $l.LocalEndpoint.Port
            try {
                $client = $l.AcceptTcpClient()
                $ssl = New-Object System.Net.Security.SslStream($client.GetStream(), $false)
                try {
                    $ssl.AuthenticateAsServer($srvCert, $false, [System.Security.Authentication.SslProtocols]::None, $false)
                    $sh.Result = 'server_handshake_ok'
                } catch {
                    $sh.Result = 'server_exc:' + $_.Exception.Message
                } finally {
                    $ssl.Dispose()
                    $client.Close()
                }
            } finally {
                $l.Stop()
            }
            $sh.Done = $true
        }).AddArgument($sync).AddArgument($thumb)

        $async = $ps.BeginInvoke()

        $deadline = (Get-Date).AddSeconds(8)
        while ($sync.Port -eq 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }
        if ($sync.Port -eq 0) { throw 'server runspace did not start listening in time' }

        $bag = [hashtable]::Synchronized(@{ Errors = 0; Cert = $null })
        $clientTcp = New-Object System.Net.Sockets.TcpClient
        try {
            $clientTcp.Connect([System.Net.IPAddress]::Loopback, $sync.Port)
            $callback = {
                param($sender, $cert, $chain, $errors)
                $bag.Errors = [int]$errors
                $bag.Cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($cert)
                return $true
            }.GetNewClosure()
            $clientSsl = New-Object System.Net.Security.SslStream($clientTcp.GetStream(), $false, $callback)
            try {
                $clientSsl.AuthenticateAsClient($SslTargetHost)
                $certObj = $bag.Cert
                $daysLeft = [math]::Round(($certObj.NotAfter - (Get-Date)).TotalDays, 1)
                $errFlags = [System.Net.Security.SslPolicyErrors]($bag.Errors)
                return [pscustomobject]@{
                    ConnectedOk = $clientSsl.IsAuthenticated
                    Protocol = $clientSsl.SslProtocol.ToString()
                    Subject = $certObj.Subject
                    DaysLeft = $daysLeft
                    ChainErrorsFlag = (($errFlags -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors) -ne 0)
                    NameMismatchFlag = (($errFlags -band [System.Net.Security.SslPolicyErrors]::RemoteCertificateNameMismatch) -ne 0)
                    ServerResult = $sync.Result
                }
            } finally {
                $clientSsl.Dispose()
            }
        } finally {
            $clientTcp.Close()
        }

        # 等待服务端 runspace 收尾并回收
        try { $null = $ps.EndInvoke($async) } catch {}
    } finally {
        $ps.Dispose()
        $rs.Close()
        $rs.Dispose()
    }
}

try {
    $r1 = Invoke-SslStreamProbe -SubjectCn 'localhost' -DnsNames @('localhost') -NotAfter (Get-Date).AddDays(45) -SslTargetHost '127.0.0.1'
    Write-Output ("case1_cert_for_localhost_checked_against_IP name_mismatch={0} chain_untrusted={1} days_left={2} protocol={3} server_ok={4}" -f $r1.NameMismatchFlag, $r1.ChainErrorsFlag, $r1.DaysLeft, $r1.Protocol, ($r1.ServerResult -eq 'server_handshake_ok'))
    if (-not $r1.NameMismatchFlag -or -not $r1.ChainErrorsFlag) { throw 'expected name mismatch and chain errors for self-signed checked by IP' }

    $r2 = Invoke-SslStreamProbe -SubjectCn 'localhost' -DnsNames @('localhost') -NotAfter (Get-Date).AddDays(45) -SslTargetHost 'localhost'
    Write-Output ("case2_cert_for_localhost_checked_against_localhost name_mismatch={0} chain_untrusted={1} days_left={2}" -f $r2.NameMismatchFlag, $r2.ChainErrorsFlag, $r2.DaysLeft)
    if ($r2.NameMismatchFlag -or -not $r2.ChainErrorsFlag) { throw 'name match should clear NameMismatch while self-signed chain errors remain' }

    $r3 = Invoke-SslStreamProbe -SubjectCn 'shortlife.test' -DnsNames @('shortlife.test') -NotAfter (Get-Date).AddDays(5) -SslTargetHost 'shortlife.test'
    $alertRenew = ($r3.DaysLeft -lt 30)
    Write-Output ("case3_short_lived_cert days_left={0} alert_under_30d={1} name_mismatch={2}" -f $r3.DaysLeft, $alertRenew, $r3.NameMismatchFlag)
    if (-not $alertRenew -or $r3.NameMismatchFlag) { throw 'short lived cert threshold logic failed' }

    try {
        $expiredProbe = New-SelfSignedCertificate -Subject 'CN=expired.test' -DnsName @('expired.test') -CertStoreLocation 'Cert:\CurrentUser\My' -NotBefore (Get-Date).AddDays(-60) -NotAfter (Get-Date).AddDays(-2) -KeyLength 2048 -HashAlgorithm sha256
        $script:thumbsToClean.Add($expiredProbe.Thumbprint)
        $daysExpired = [math]::Round(($expiredProbe.NotAfter - (Get-Date)).TotalDays, 1)
        Write-Output ("case4_expired_cert_creation_supported=True notafter_is_in_past={0} days_left={1}" -f ($expiredProbe.NotAfter -lt (Get-Date)), $daysExpired)
    } catch {
        Write-Output ("case4_expired_cert_creation_supported=False reason=[{0}]" -f (($_.Exception.Message -split "`r?`n")[0]))
    }

    Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
    foreach ($t in $script:thumbsToClean) {
        Remove-Item -LiteralPath "Cert:\CurrentUser\My\$t" -Force -ErrorAction SilentlyContinue
    }
    $left = @($script:thumbsToClean | Where-Object { Test-Path -LiteralPath "Cert:\CurrentUser\My\$_" })
    Write-Output ("cleanup_remaining_test_certs_in_user_store={0} (期望 0：临时证书已全部移除)" -f $left.Count)
}
```

下面是在 PowerShell 7.7.1（.NET SslStream 对本机回环临时 TLS 服务握手，测试自签名证书在 Cert:\CurrentUser\My 创建并已全部清理） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
case1_cert_for_localhost_checked_against_IP name_mismatch=True chain_untrusted=True days_left=45 protocol=Tls13 server_ok=True
case2_cert_for_localhost_checked_against_localhost name_mismatch=False chain_untrusted=True days_left=45
case3_short_lived_cert days_left=5 alert_under_30d=True name_mismatch=False
case4_expired_cert_creation_supported=True notafter_is_in_past=True days_left=-2
ALL_ASSERTIONS_PASSED
cleanup_remaining_test_certs_in_user_store=0 (期望 0：临时证书已全部移除)
```

四组实测结果把证书校验的几层维度拆得干干净净：场景 1 给 `CN=localhost` 证书但拿 IP `127.0.0.1` 去握手校验，结果是 `name_mismatch=True` 且 `chain_untrusted=True`，而 TLS 协议协商成功（`protocol=Tls13`——Windows 11 Schannel 默认协商到了 TLS 1.3！服务端也确认握手成功 `server_ok=True`）。场景 2 只把校验目标名改成匹配的 `localhost`，`name_mismatch` 立刻变成 `False`，但 `chain_untrusted` 依然是 `True`——清楚证明「域名匹不匹配」与「签发根受不受信」是两个独立判定的标志位。场景 3 签发一张只剩 5 天寿命的短期证书，计算出 `days_left=5` 且 `<30` 续期告警触发为 `True`、`name_mismatch=False`。场景 4 验证 `New-SelfSignedCertificate` 可以直接造一张过去 2 天已经过期的证书（`notafter_is_in_past=True`、`days_left=-2`），以后你要测「已过期告警」分支完全可以本地自己造证书真跑握手而不用等过期。最关键的工程安全收尾：脚本退出前 `finally` 块把所有按指纹登记的临时证书从 `Cert:\CurrentUser\My` 删除，最终确认残留数为 `0`（`cleanup_remaining_test_certs_in_user_store=0`）——你自己的证书库里不会留下任何测试垃圾。

## 实战选型与边界补充

证书检查的核心是分清「到期时间」「域名匹配」「信任链」三层问题，不要只盯着剩余天数。

- 给内部站点做定时巡检告警：用 `SslStream` 直接对真实域名和 443 端口握手读取证书 `NotAfter` 计算剩余天数（顺带核对 SslStream 协商出的 `SslProtocol` 是否已禁用老旧 TLS1.0/1.1）。
- 内网自签名证书巡检担心不受信根导致脚本中断：在测试/巡检脚本里用自定义校验回调记录 `SslPolicyErrors` 位掩码并放行读取证书，再分别判断 NameMismatch 和 `NotAfter`，而不是只看握手抛没抛异常。
- 测公网第三方站点证书：直接连真实 443 用默认校验回调看是否成功握手最准（自定义全放行回调会掩盖真实客户端的报错）；若公网直连不通注意本机代理影响。
- 需要导出 PEM 格式或批量处理上百个证书文件：Windows 自带工具处理 PEM 链和 OpenSSL 格式转换不如直接装 `openssl` 或用 Python `cryptography` 库顺手，不必在 PowerShell 里手搓 ASN.1。
