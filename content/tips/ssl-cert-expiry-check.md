---
title: 'Windows 无 openssl 时查 HTTPS 证书有效期与 TLS 版本'
slug: ssl-cert-expiry-check
summary: 'Windows 不装 openssl，用 PowerShell 查证书到期日、颁发者与 TLS 版本。'
category: network-security
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1（.NET SslStream）'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell', 'security']
---

很多排查 HTTPS 问题的教程一上来就写 `openssl s_client -connect ...`，但**纯净的 Windows 10/11 系统默认并没有 `openssl` 命令**（本机 PATH 里实测也没有 `openssl`）；而 Windows 版 curl 用的是系统自带的 Schannel 库，加 `-v` 也**不会**像 Linux OpenSSL 版 curl 那样打印出 `subject:`、`issuer:`、`expire date:` 证书详情文本块。

不用装任何软件，直接用 PowerShell 调用 .NET 内置的 `System.Net.Security.SslStream` 做一次真实的 TLS 握手，就能把证书信息和协议版本全部拿到手。

## 直接可运行的检查脚本

把下面内容保存为 `check-cert.ps1`（或者直接粘贴进 PowerShell 终端执行）：

```powershell
param(
    [string]$Domain = 'devtips.cn',
    [int]$Port = 443
)

$client = New-Object System.Net.Sockets.TcpClient($Domain, $Port)
$ssl = New-Object System.Net.Security.SslStream($client.GetStream(), $false)

try {
    # 参数分别为：目标主机名（用于证书 CN/SAN 校验）、证书吊销检查模式（默认无）、本地证书（无）
    $ssl.AuthenticateAsClient($Domain)
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)

    [pscustomobject]@{
        Domain        = $Domain
        Protocol      = $ssl.SslProtocol.ToString()
        Subject       = $cert.Subject
        Issuer        = $cert.Issuer
        NotBefore     = $cert.NotBefore.ToString('yyyy-MM-dd HH:mm:ss')
        NotAfter      = $cert.NotAfter.ToString('yyyy-MM-dd HH:mm:ss')
        DaysRemaining = [int]($cert.NotAfter - (Get-Date)).TotalDays
    } | Format-List
} finally {
    $ssl.Dispose()
    $client.Dispose()
}
```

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
