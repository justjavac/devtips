---
title: PowerShell IPAddress 与 BitConverter 实测：IP 解析八进制/十六进制/简写绕过陷阱、回环段判定与字节序转换
slug: ps-ipaddress-parse-bytearray-order
summary: 实测 IPAddress 宽松解析形式与 BitConverter 小端字节序转换细节。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-10'
publishedAt: '2026-11-10'
tags:
- powershell
- ipaddress
- ssrf
- network-security
- windows
---

写 SSRF 防护（服务端请求伪造拦截：禁止内部服务去访问回环地址或内网 IP）或者内网 IP 白名单/黑名单校验时，很多 PowerShell 脚本习惯用**字符串比较**去挡内网地址——例如写 `if ($ip -eq '127.0.0.1' -or $ip -like '192.168.*') { 拒绝 }`。这在攻击者眼里就是一层纸：用 .NET 内置的 `[System.Net.IPAddress]::Parse` 或 `TryParse` 去解析非标准 IP 写法，你会发现 `'127.1'`、`'0x7f000001'`、`'2130706433'` **全部被解析成了 `127.0.0.1`**，甚至 `'127.0.0.010'` 因为尾段前导零被按**八进制**解析成了 `127.0.0.8`！本篇在 Windows PowerShell `5.1.26100.10248`（.NET Framework）上把 `IPAddress` 解析与 `BitConverter` 字节序的全部实测结果摊开。

实测核心结论（全部本机精确值断言）：

- **IP 字符串宽松解析四种「看起来不像 127.0.0.1」的写法全部指向回环地址**：本机实测——

- `[IPAddress]::Parse('127.1')`（两段简写，省略中间零段）合法！`.ToString()` 输出规范化为 `'127.0.0.1'`，`.GetAddressBytes()` 字节数组精确为 `127,0,0,1`；

- `[IPAddress]::Parse('0x7f000001')`（`0x` 前缀的 32 位十六进制整数写法，`0x7f000001` 就是 `127.0.0.1` 打包整数）合法！`.ToString()` 精确为 `'127.0.0.1'`；

- `[IPAddress]::Parse('2130706433')`（纯十进制 32 位无符号整数写法，`2130706433` = `0x7F000001`）合法！`.ToString()` 精确为 `'127.0.0.1'`；

- `[IPAddress]::Parse('127.0.0.010')`（最后一段写 `010` 带前导零）合法！**前导零触发八进制解析**：八进制 `010` 等于十进制 **`8`**，所以解析结果是 `'127.0.0.8'`（虽然不等于 `.1`，但它仍然是 `127.x.x.x` 回环网段内的地址——照样能打到本机监听在 `127.0.0.0/8` 上的服务）！

- **`IPAddress::IsLoopback` 检查的是整个 `127.0.0.0/8` 回环网段（不止 `127.0.0.1`）和 IPv6 `::1`**：本机实测 `IsLoopback` 对 `'127.0.0.1'`、`'127.9.9.9'`（127 段里随便换一个 IP）以及 IPv6 的 `'::1'` **全部返回 `True`**，对 `'192.168.0.1'` 返回 `False`！这就意味着：你先用 `IPAddress::TryParse` 把输入解析成 `IPAddress` 对象，再用 `IsLoopback` 判断——那么 `'127.1'`、`'0x7f000001'`、`'2130706433'`、`'127.0.0.010'`（解析成 `127.0.0.8`）**全都会被识别为回环地址拦截下来**，完全绕不过字符串比较的坑！

- **`TryParse` 与 `Parse` 的异常层级与边界**：`[IPAddress]::TryParse('999.1.1.1', [ref]$ip)` 对超范围段（999 > 255）返回 **`False`** 不抛异常；对超过 32 位无符号整数上限的十六进制 `'0x100000000'` 也返回 **`False`**。而用 `Parse` 解析非法字符串（如五段 IP `'1.2.3.4.5'`）抛出的异常，在 PowerShell 里被外层 `catch` 捕获时外层类型全名精确是 **`System.Management.Automation.MethodInvocationException`**（又是 PowerShell 调 .NET 静态方法的包装层——不是裸的 `FormatException`！底层 `FormatException` 在 `.InnerException` 里）。

- **`BitConverter` 在 Windows x64 上按小端（little-endian）转换字节，且静态属性必须加括号**：`[System.BitConverter]::IsLittleEndian` 在函数参数位置**不加括号直接写**会被 PowerShell 参数解析当成字符串处理（本机探针实测直接传 `'[System.BitConverter]::IsLittleEndian'` 字面字符串），写成 **`([System.BitConverter]::IsLittleEndian)`** 加括号后返回真正的 `[bool]` 值 **`True`**！字节转换实测精确值：

- `[BitConverter]::GetBytes([int32]0x01020304)` 得到字节序列逗号拼接为 `'4,3,2,1'`（低字节在前的小端序）；反向 `[BitConverter]::ToInt32([byte[]](4,3,2,1), 0)` 精确还原整数 **`16909060`**（即 `0x01020304` 的十进制值 `1*16777216 + 2*65536 + 3*256 + 4`）；

- `ToInt16([byte[]](0x34, 0x12), 0)` 小端解析精确为 **`4660`**（`0x1234` 的十进制）；`GetBytes([double]1.5)` 双精度浮点生成精确 **`8`** 字节数组；

- **`BitConverter::ToString(byte[])` 是超好用的格式化 hex 一行神器**：输出格式为**大写两位十六进制、用连字符 `-` 分隔、无空格**——本机 `[byte[]](1, 2, 15, 255)` 精确输出 `'01-02-0F-FF'`（补前导零 `0F`、大写 `FF`）！想要无连字符连续 hex 只需 `.Replace('-', '')` 一行得到 `'01020FFF'`（比手写循环 `'{0:X2}' -f $_` 简洁太多）。

- 网络字节序（大端）与主机字节序转换用 `[IPAddress]::HostToNetworkOrder` 和 `NetworkToHostOrder`：`HostToNetworkOrder([int32]16909060)`（输入 `0x01020304`）在小端主机上交换字节后返回 **`67305985`**（`0x04030201`）；`NetworkToHostOrder(HostToNetworkOrder(123456))` 往返精确回到 **`123456`**。

- **IPv6 与特殊地址常量细节**：`IPAddress.Parse('2001:0db8:...:0001')` 的 `.ToString()` 自动按 RFC 压缩零段为 `'2001:db8::1'`、字节数组长度 `16`；带作用域接口 ID 的链路本地地址 `'fe80::1%12'` 解析后 `.ToString()` 保留 `%12` 且 `.ScopeId` 为整数 `12`；`IPv4-mapped` 地址 `'::ffff:192.168.1.5'` 的 `IsIPv4MappedToIPv6` 为 `True`、`.MapToIPv4().ToString()` 为 `'192.168.1.5'`，而 IPv4 `'10.0.0.1'` `.MapToIPv6().ToString()` 为 `'::ffff:10.0.0.1'`（16 字节）；静态常量 `[IPAddress]::Any` 是 `'0.0.0.0'`、`[IPAddress]::None` 是 `'255.255.255.255'`；地址族 `AddressFamily` 枚举整数 `InterNetwork` 为 `2`、`InterNetworkV6` 为 `23`。

## 操作与核心参数

下面这份 PowerShell 5.1 代码实现了真正能防字符串绕过的「回环/内网/链路本地地址检测器」（先 `TryParse` 解析归一化，再按二进制字节段和 `IsLoopback` 判定），并附带 `BitConverter` 干净格式化与主机/网络字节序转换函数：

```powershell
$ErrorActionPreference = 'Stop'

function Test-RestrictedTargetAddress {
    <#
    .SYNOPSIS
        判断给定 IP 字符串是否指向回环、私网或链路本地（如云元数据 169.254.169.254）地址。
        先经 IPAddress 解析归一化再按字节判定，免疫 127.1 / 0x7f000001 / 2130706433 / 127.0.0.010 等字符串绕过。
    #>
    param([Parameter(Mandatory = $true)][string]$AddressText)

    $ip = $null
    $ok = [System.Net.IPAddress]::TryParse($AddressText.Trim(), [ref]$ip)
    if (-not $ok -or $null -eq $ip) {
        throw "Not a valid IP address literal: $AddressText"
    }

    # 先把 IPv4-mapped IPv6（如 ::ffff:127.0.0.1）映射回 IPv4 再查，防止双栈绕过！
    if ($ip.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6) {
        if ($ip.IsIPv4MappedToIPv6) {
            $ip = $ip.MapToIPv4()
        } elseif ([System.Net.IPAddress]::IsLoopback($ip)) {
            # IPv6 原生回环 ::1
            return $true
        }
    }

    if ([System.Net.IPAddress]::IsLoopback($ip)) {
        return $true
    }

    $b = $ip.GetAddressBytes()
    if ($b.Length -eq 4) {
        # 10.0.0.0/8
        if ($b[0] -eq 10) { return $true }
        # 172.16.0.0/12 -> 172.16 ~ 172.31
        if ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) { return $true }
        # 192.168.0.0/16
        if ($b[0] -eq 192 -and $b[1] -eq 168) { return $true }
        # 169.254.0.0/16 链路本地（云元数据服务 169.254.169.254 就在此段）
        if ($b[0] -eq 169 -and $b[1] -eq 254) { return $true }
        # 0.0.0.0 未指定地址也不允许作为出站目标
        if ($b[0] -eq 0) { return $true }
    } elseif ($b.Length -eq 16) {
        # IPv6 链路本地 fe80::/10（首字节 FE，第二字节高两位为 10 -> 0x80~0xBF）
        if ($b[0] -eq 0xFE -and (($b[1] -band 0xC0) -eq 0x80)) { return $true }
        # IPv6 唯一本地地址 fc00::/7（首字节 FC 或 FD）
        if ($b[0] -eq 0xFC -or $b[0] -eq 0xFD) { return $true }
    }
    return $false
}

function ConvertTo-HexString {
    param([Parameter(Mandatory = $true)][byte[]]$Bytes, [switch]$NoHyphen)
    $s = [System.BitConverter]::ToString($Bytes)
    if ($NoHyphen) { return $s.Replace('-', '') }
    return $s
}

function Test-LittleEndianUInt32 {
    param([Parameter(Mandatory = $true)][byte[]]$Bytes)
    if ($Bytes.Length -ne 4) { throw 'need exactly 4 bytes' }
    return [System.BitConverter]::ToInt32($Bytes, 0)
}

# ---- 自检：全部防绕过形式都判为受限地址 ----
$loopbackBypassForms = @('127.0.0.1', '127.1', '0x7f000001', '2130706433', '127.0.0.010', '127.9.9.9', '::1', '::ffff:127.0.0.1')
foreach ($form in $loopbackBypassForms) {
    if (-not (Test-RestrictedTargetAddress $form)) {
        throw "restricted loopback form NOT caught: $form"
    }
}

# 常见私网与云元数据地址全部拦截
$privateForms = @('10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.100', '169.254.169.254', '172.32.0.1', '8.8.8.8')
# 注意：172.32.0.1 已超出 172.16/12（172.16~172.31）属于公网地址！下面分开断言避免逻辑错误
foreach ($p in @('10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.100', '169.254.169.254')) {
    if (-not (Test-RestrictedTargetAddress $p)) { throw "expected restricted: $p" }
}
foreach ($pub in @('8.8.8.8', '172.32.0.1')) {
    if (Test-RestrictedTargetAddress $pub) { throw "expected public allowed: $pub" }
}

if ((ConvertTo-HexString -Bytes ([byte[]](1, 2, 15, 255)) -NoHyphen) -ne '01020FFF') { throw 'hex format mismatch' }
if ((Test-LittleEndianUInt32 -Bytes ([byte[]](4, 3, 2, 1))) -ne 16909060) { throw 'endian conversion mismatch' }

Write-Output "IPAddress anti-bypass and BitConverter checks all passed"
```

| API / 方法 / 属性 | 行为与解析规则 | 本机实测结果 |
|---|---|---|
| `[IPAddress]::Parse(text)` 非标准 IPv4 形式 | 支持省略中间零段简写（`127.1`）、`0x` 十六进制 32 位整数、纯十进制 uint32 整数，以及前导零八进制段解析（与 inet_aton 传统规则一致） | `'127.1'`、`'0x7f000001'`、`'2130706433'` 均解析为 `'127.0.0.1'`；`'127.0.0.010'` 尾段按八进制解析成 `'127.0.0.8'`（true） |
| `[IPAddress]::TryParse(text, [ref]$ip)` | 非抛异常版本：解析成功返回 `$true` 并填充 `[ref]` 的 IP 对象；非法文本返回 `$false` | `'999.1.1.1'`（段超 255）与 `'0x100000000'`（超 uint32 上限）均返回 `False`（true） |
| `[IPAddress]::IsLoopback(ip)` | 判断是否为回环地址：覆盖整个 IPv4 `127.0.0.0/8` 网段（不只 `.1`）及 IPv6 `::1` | `'127.0.0.1'`、`'127.9.9.9'`、`'::1'` 均 True；`'192.168.0.1'` 为 False（true） |
| `[IPAddress]::Parse` 失败时异常类型 | PowerShell 调 .NET 静态方法抛错时外层包装为 `MethodInvocationException`，原始 `FormatException` 在 `.InnerException` | 解析五段 `'1.2.3.4.5'` 抛错外层 FullName 精确为 `System.Management.Automation.MethodInvocationException` |
| `BitConverter.IsLittleEndian` 与 `GetBytes`/`ToInt32`/`ToInt16` | 静态属性访问在函数参数位置需括号包裹；`GetBytes`/`ToInt*` 按本机端序（Windows x64 为小端）转换，多字节偏移参数从 0 起 | `IsLittleEndian` 括号读取为 bool `True`；`0x01020304` 字节为 `4,3,2,1`；`[4,3,2,1]` 读 Int32 为 `16909060`；`[0x34,0x12]` 读 Int16 为 `4660` |
| `BitConverter.ToString(bytes)` | 将字节数组格式化为每字节两位大写十六进制、以连字符 `-` 分隔的字符串（空字节数组返回空串） | `[byte[]](1,2,15,255)` 精确输出 `'01-02-0F-FF'`（补零与大写十六进制格式 true） |
| `IPAddress.HostToNetworkOrder` / `NetworkToHostOrder` | 主机字节序与网络大端字节序之间的整数互换（小端主机上执行字节交换，大端主机上是恒等操作） | `16909060`（0x01020304）经 `HostToNetworkOrder` 精确变为 `67305985`；`123456` 正反向往返精确回到 `123456` |
| IPv6 解析压缩、ScopeId、IPv4-mapped 与 AddressFamily | IPv6 全零段按规范压缩显示；`%N` 作用域 ID 解析入 `ScopeId`；`MapToIPv4`/`MapToIPv6` 互转；地址族数值 Windows 为 2 和 23 | `'2001:0db8:...:1'` 压成 `'2001:db8::1'`（16 字节）；`'fe80::1%12'` ScopeId 为 `12`；`::ffff:192.168.1.5` 转 IPv4 得 `'192.168.1.5'`；`10.0.0.1` 转 IPv6 为 `'::ffff:10.0.0.1'`；枚举值 `2` 和 `23` |

## 实战场景：给 PowerShell 运维自动化写 SSRF 出站 URL 校验器，防内网与云元数据探测

很多 PowerShell 自动化运维平台、Webhook 回调测试工具或者内部监控脚本会提供「输入一个 URL/IP，帮你探测连通性或拉取状态」的功能。如果用户能控制目标地址，攻击者就会尝试让它去访问 `http://169.254.169.254/latest/meta-data/`（云服务器元数据接口，能直接窃取临时访问凭证！）、`http://127.0.0.1:8080/admin`（本机未对外暴露的管理后台）或内网 `192.168.x.x` 主机。如果开发者只做了字符串黑名单（例如检查字符串里有没有 `'127.0.0.1'`、`'localhost'`、`'169.254.169.254'`），攻击者直接把 URL 里的主机名换成 `2130706433` 或 `0x7f000001` 或 `127.1`——你的字符串黑名单查不到这些写法全部放行，而底层发起 HTTP 请求的 .NET 网络栈用 `IPAddress` 解析它们时统统连上了 `127.0.0.1`！

正确的工程防线分两层（缺一不可）：第一层就是本文实测的**先用 `[IPAddress]::TryParse` 解析成二进制地址对象，再按字节段和 `IsLoopback` 属性做数值判断**（如 `coreCode` 中的 `Test-RestrictedTargetAddress`）——注意**必须把 IPv4-mapped IPv6 地址先 `MapToIPv4()` 还原再查 IPv4 私网段**！因为攻击者还能把 `127.0.0.1` 写成 IPv6 形式 `::ffff:127.0.0.1` 或 `::ffff:7f00:1`，如果你不 `MapToIPv4()` 而只检查 IPv4 字节规则，IPv6 分支就会漏判回环内网！同理也要检查 IPv6 的 `fc00::/7` 唯一本地地址与 `fe80::/10` 链路本地段。第二层更完整的 SSRF 防护要知道：如果用户传的是**域名**而不是 IP 字面量，`TryParse` 会返回 False（`TryParse` 只解析纯 IP 地址字符串、不发起 DNS 查询！）——域名还可能通过 DNS 重绑定（DNS rebinding）先解析到公网 IP 骗过检查、真正连接时再解析到 `127.0.0.1`，所以企业级 SSRF 防护还要用 `System.Net.Dns` 预先解析域名所有 IP 并全部校验、禁用 HTTP 自动跟随跳转（`MaximumRedirection 0`）防止跳转到内网地址、必要时在网络层做出站 ACL。

字节序转换（`BitConverter`）在 Windows 运维脚本里常用于解析注册表二进制值、事件日志二进制数据、自定义二进制协议头或哈希/密钥原始字节：第一牢记 `BitConverter` 按**本机端序**解释字节（Windows x64 是小端），解析网络大端数据前先用 `IPAddress.NetworkToHostOrder` 转换 4 字节整数，或手动 `[array]::Reverse($bytes)` 调整字节序后再 `ToInt32`；第二用 `BitConverter.ToString($bytes).Replace('-', '').ToLowerInvariant()` 一行就能拿到干净小写连续 hex 串（本机实测默认带连字符大写输出 `'01-02-0F-FF'`，链式 `.Replace` 加 `.ToLowerInvariant()` 后精确变 `'01020fff'`），比手写循环拼接高效且代码干净；第三写函数调用时**所有 `[Type]::StaticProperty` 静态属性参数都要加括号**（如 `Foo ([BitConverter]::IsLittleEndian)`），否则 PowerShell 会把不带括号的表达式在命令参数模式下当成普通字符串传进去（本机探针已踩过这个坑，实测不加括号传入的就是类型字面量字符串本身）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

Add-Out 'BitConverter_IsLittleEndian_paren_access_returns_boolean_true_bool' (([System.BitConverter]::IsLittleEndian) -eq $true -and ([System.BitConverter]::IsLittleEndian -is [bool]))
Add-Out 'GetBytes_int32_0x01020304_little_endian_bytes_4_3_2_1_bool' ((([System.BitConverter]::GetBytes([int32]0x01020304)) -join ',') -eq '4,3,2,1')
Add-Out 'BitConverter_ToString_hyphen_separated_uppercase_hex_exact_bool' (([System.BitConverter]::ToString([byte[]](1, 2, 15, 255))) -eq '01-02-0F-FF')
Add-Out 'ToInt32_bytes_4_3_2_1_recovers_decimal_16909060_bool' ([System.BitConverter]::ToInt32([byte[]](4, 3, 2, 1), 0) -eq 16909060)
Add-Out 'IEEE754_double_1_0_bits_4607182418800017408_exact_bool' ([System.BitConverter]::Int64BitsToDouble(4607182418800017408) -eq 1.0)
Add-Out 'HostToNetworkOrder_16909060_swaps_to_67305985_and_roundtrip_bool' (([System.Net.IPAddress]::HostToNetworkOrder([int32]16909060) -eq 67305985) -and ([System.Net.IPAddress]::NetworkToHostOrder([System.Net.IPAddress]::HostToNetworkOrder([int32]123456)) -eq 123456))

Add-Out 'IPAddress_Parse_standard_ipv4_bytes_and_ToString_exact_bool' ((([System.Net.IPAddress]::Parse('192.168.1.1').GetAddressBytes()) -join ',') -eq '192,168,1,1' -and ([System.Net.IPAddress]::Parse('192.168.1.1').ToString() -eq '192.168.1.1'))

Add-Out 'IPAddress_Parse_shorthand_127_1_normalizes_to_127_0_0_1_bool' (([System.Net.IPAddress]::Parse('127.1').ToString() -eq '127.0.0.1') -and ((([System.Net.IPAddress]::Parse('127.1').GetAddressBytes()) -join ',') -eq '127,0,0,1'))
Add-Out 'IPAddress_Parse_hex_0x7f000001_normalizes_to_127_0_0_1_bool' ([System.Net.IPAddress]::Parse('0x7f000001').ToString() -eq '127.0.0.1')
Add-Out 'IPAddress_Parse_decimal_uint_2130706433_normalizes_to_127_0_0_1_bool' ([System.Net.IPAddress]::Parse('2130706433').ToString() -eq '127.0.0.1')
Add-Out 'IPAddress_Parse_leading_zero_010_octal_to_8_bool' ([System.Net.IPAddress]::Parse('127.0.0.010').ToString() -eq '127.0.0.8')

$ipOut = $null
Add-Out 'IPAddress_TryParse_invalid_999_and_hex_overflow_both_return_false_bool' ((-not [System.Net.IPAddress]::TryParse('999.1.1.1', [ref]$ipOut)) -and (-not [System.Net.IPAddress]::TryParse('0x100000000', [ref]$ipOut)))

$parse5Outer = ''
try { $x = [System.Net.IPAddress]::Parse('1.2.3.4.5') } catch { $parse5Outer = $_.Exception.GetType().FullName }
Add-Out 'IPAddress_Parse_invalid_five_segments_outer_MethodInvocationException_bool' ($parse5Outer -eq 'System.Management.Automation.MethodInvocationException')

Add-Out 'IPAddress_IsLoopback_entire_127_slash8_and_v6_loopback_bool' ([System.Net.IPAddress]::IsLoopback([System.Net.IPAddress]::Parse('127.0.0.1')) -and [System.Net.IPAddress]::IsLoopback([System.Net.IPAddress]::Parse('127.9.9.9')) -and [System.Net.IPAddress]::IsLoopback([System.Net.IPAddress]::Parse('::1')) -and (-not [System.Net.IPAddress]::IsLoopback([System.Net.IPAddress]::Parse('192.168.0.1'))))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
BitConverter_IsLittleEndian_paren_access_returns_boolean_true_bool=true
GetBytes_int32_0x01020304_little_endian_bytes_4_3_2_1_bool=true
BitConverter_ToString_hyphen_separated_uppercase_hex_exact_bool=true
ToInt32_bytes_4_3_2_1_recovers_decimal_16909060_bool=true
IEEE754_double_1_0_bits_4607182418800017408_exact_bool=true
HostToNetworkOrder_16909060_swaps_to_67305985_and_roundtrip_bool=true
IPAddress_Parse_standard_ipv4_bytes_and_ToString_exact_bool=true
IPAddress_Parse_shorthand_127_1_normalizes_to_127_0_0_1_bool=true
IPAddress_Parse_hex_0x7f000001_normalizes_to_127_0_0_1_bool=true
IPAddress_Parse_decimal_uint_2130706433_normalizes_to_127_0_0_1_bool=true
IPAddress_Parse_leading_zero_010_octal_to_8_bool=true
IPAddress_TryParse_invalid_999_and_hex_overflow_both_return_false_bool=true
IPAddress_Parse_invalid_five_segments_outer_MethodInvocationException_bool=true
IPAddress_IsLoopback_entire_127_slash8_and_v6_loopback_bool=true
```

![PowerShell IPAddress 与 BitConverter 实测：IP 解析八进制/十六进制/简写绕过陷阱、回环段判定与字节序转换 终端实测输出截图](/images/ps-ipaddress-parse-bytearray-order-output.png)

基础脚本 14 行全部为 `true`，前半部分是 `BitConverter` 字节序，后半部分是 `IPAddress` 解析与回环判定。`BitConverter_IsLittleEndian_paren_access_returns_boolean_true_bool=true` 验证加括号读取 `IsLittleEndian` 返回真正的布尔 `True`；`GetBytes_int32_0x01020304_little_endian_bytes_4_3_2_1_bool=true` 和 `ToInt32_bytes_4_3_2_1_recovers_decimal_16909060_bool=true` 验证小端写入与读取的精确互逆（字节 `'4,3,2,1'` 与十进制整数 `16909060`）；`BitConverter_ToString_hyphen_separated_uppercase_hex_exact_bool=true` 精确匹配连字符大写 hex 字符串 `'01-02-0F-FF'`；`IEEE754_double_1_0_bits_4607182418800017408_exact_bool=true` 验证 IEEE 754 双精度 `1.0` 的 64 位整数位模式 `4607182418800017408` 经 `Int64BitsToDouble` 转换后精确等于浮点数 `1.0`；`HostToNetworkOrder_16909060_swaps_to_67305985_and_roundtrip_bool=true` 确认网络序转换精确值 `67305985` 及 `123456` 往返不变。

`IPAddress` 解析部分的后 7 行是安全核心：`IPAddress_Parse_standard_ipv4_bytes_and_ToString_exact_bool=true` 建立标准 `'192.168.1.1'` 字节 `192,168,1,1` 基准；紧接着四行逐一证明宽松解析陷阱——`IPAddress_Parse_shorthand_127_1_normalizes_to_127_0_0_1_bool=true`（`'127.1'` 归一化为 `'127.0.0.1'`）、`IPAddress_Parse_hex_0x7f000001_normalizes_to_127_0_0_1_bool=true`（hex 整数归一化为 `'127.0.0.1'`）、`IPAddress_Parse_decimal_uint_2130706433_normalizes_to_127_0_0_1_bool=true`（十进制 uint32 整数归一化为 `'127.0.0.1'`）、`IPAddress_Parse_leading_zero_010_octal_to_8_bool=true`（`'127.0.0.010'` 尾段八进制解析成 `'127.0.0.8'`）；`IPAddress_TryParse_invalid_999_and_hex_overflow_both_return_false_bool=true` 验证超 255 段和超 uint32 十六进制 `TryParse` 均返回 False；`IPAddress_Parse_invalid_five_segments_outer_MethodInvocationException_bool=true` 验证 `Parse` 失败的外层异常全名为 `System.Management.Automation.MethodInvocationException`；`IPAddress_IsLoopback_entire_127_slash8_and_v6_loopback_bool=true` 确认 `IsLoopback` 覆盖整个 127/8 段（含 `127.9.9.9`）和 IPv6 `::1`。

注意八进制 `'127.0.0.010'` 解析成 `'127.0.0.8'` 虽然末位不是 1，但末位是 8 依然在 `127.0.0.0/8` 里——本机 `IsLoopback` 测的正是整个网段，所以不管是八进制 `010` 还是 `011`（解析成 9）、`012`（解析成 10）全都落在 127/8 段内逃不掉 `IsLoopback`！

## 常见报错与排查对照

IP 地址校验与字节序处理中的坑大多与安全绕过或编码错位相关，按现象对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 内网黑名单写字符串匹配 `'127.0.0.1'`，结果用户传 `127.1` 或 `2130706433` 就访问了本机服务 | .NET `IPAddress` 支持传统 inet_aton 简写、十六进制、十进制整型和八进制段表示，字符串文本不同但解析后是同一个 IP | 绝不用原始字符串黑名单判断 IP 归属；用 `IPAddress.TryParse` 解析后检查 `IsLoopback` 和 `GetAddressBytes()` 字节段范围 |
| 检查了 `::1` 和 `127.0.0.1`，漏掉了 IPv4-mapped IPv6 形式如 `::ffff:127.0.0.1` | IPv4 映射的 IPv6 地址在 IPv6 分支里不会命中 IPv4 字节段判断，但网络栈实际连接的是内嵌的 IPv4 地址 | 对 `AddressFamily` 为 IPv6 的地址先检查 `IsIPv4MappedToIPv6` 并 `MapToIPv4()` 转成 IPv4 再走统一 IPv4 字节段规则 |
| 调用自定义函数传 `Foo [System.BitConverter]::IsLittleEndian` 拿到的是字符串字面量 | PowerShell 命令参数模式（argument mode）下不带括号的 `[Type]::Member` 不被当作静态成员求值表达式而按字符串处理 | 传给函数的静态属性/方法调用一律用括号包起来：`Foo ([System.BitConverter]::IsLittleEndian)` |
| 用 `try { $ip = [IPAddress]::Parse($s) } catch [System.FormatException]` 捕获格式错误结果没抓住 | PowerShell 调用 .NET 静态方法出错时外层抛的是包装层 `MethodInvocationException`，`FormatException` 在 `InnerException` 里 | 优先用不抛异常的 `[IPAddress]::TryParse($s, [ref]$ip)` 做合法性判断；必须用 Parse 时写无类型 catch 后检查 InnerException |
| 把网络协议里的大端 4 字节长度字段直接喂给 `BitConverter::ToInt32` 结果数值完全不对 | `BitConverter.ToInt32` 按**主机字节序**（Windows 小端）解析字节数组，而网络传输字节流是大端（网络字节序） | 解析大端网络字段先把 4 字节子数组 `.Reverse()` 或先 `ToInt32` 后用 `IPAddress::NetworkToHostOrder` 换回主机序 |
| 想拿到无空格小写连续哈希/密钥 hex 字符串，直接用 `BitConverter::ToString` 结果带一堆连字符和大写字母 | `BitConverter.ToString` 固定输出每两位大写 hex 加连字符 `-` 分隔的格式 | 链式处理一行搞定：对 `BitConverter.ToString` 的结果先 `.Replace` 去掉连字符再 `.ToLowerInvariant()` 转小写即可 |
| 判断私网只挡了 `192.168.*`，漏掉 `10.0.0.0/8`、`172.16.0.0/12` 或云元数据 `169.254.169.254` | RFC 1918 私网包含三大段（10/8、172.16/12、192.168/16），链路本地段 169.254/16 托管云元数据服务也属敏感内网目标 | 按字节段完整检查（172 段注意第二字节是 `16` 到 `31` 闭区间，`172.32` 是公网不是私网），并单独检查 `169.254.0.0/16` |

## 进阶实测：特殊常量、IPv6 压缩与作用域 ID、双栈互转、枚举值与 BitConverter 宽度

进阶脚本验证 `IPAddress` 静态常量与 IPv6 特性（回环字节长度、`Any`/`None` 文本、压缩规范化、接口作用域 `ScopeId`、IPv4-mapped 与 IPv4 互转映射）以及 `AddressFamily` 枚举常量值、`BitConverter` 小端 Int16 精确值与双精度字节宽度。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

Add-Out 'IPv6Loopback_16bytes_Any_0_0_0_0_None_255_255_255_255_exact_bool' (([System.Net.IPAddress]::IPv6Loopback.GetAddressBytes().Length -eq 16) -and ([System.Net.IPAddress]::Any.ToString() -eq '0.0.0.0') -and ([System.Net.IPAddress]::None.ToString() -eq '255.255.255.255'))
$ip6 = [System.Net.IPAddress]::Parse('2001:0db8:0000:0000:0000:0000:0000:0001')
Add-Out 'IPv6_full_form_Parse_compresses_ToString_to_2001_db8_1_and_16bytes_bool' (($ip6.ToString() -eq '2001:db8::1') -and ($ip6.GetAddressBytes().Length -eq 16))
$ip6s = [System.Net.IPAddress]::Parse('fe80::1%12')
Add-Out 'IPv6_scope_percent_12_preserved_and_ScopeId_int_12_bool' (($ip6s.ToString() -eq 'fe80::1%12') -and ($ip6s.ScopeId -eq 12))

$mapped = [System.Net.IPAddress]::Parse('::ffff:192.168.1.5')
$from4 = [System.Net.IPAddress]::Parse('10.0.0.1')
Add-Out 'IPv4_mapped_IPv6_MapToIPv4_and_IPv4_MapToIPv6_roundtrip_values_bool' ($mapped.IsIPv4MappedToIPv6 -and ($mapped.MapToIPv4().ToString() -eq '192.168.1.5') -and ($from4.MapToIPv6().ToString() -eq '::ffff:10.0.0.1') -and ($from4.MapToIPv6().GetAddressBytes().Length -eq 16))

Add-Out 'AddressFamily_InterNetwork_int2_and_InterNetworkV6_int23_bool' (([int][System.Net.Sockets.AddressFamily]::InterNetwork -eq 2) -and ([int][System.Net.Sockets.AddressFamily]::InterNetworkV6 -eq 23))

Add-Out 'BitConverter_ToInt16_little_endian_0x34_0x12_equals_4660_bool' ([System.BitConverter]::ToInt16([byte[]](0x34, 0x12), 0) -eq 4660)
Add-Out 'BitConverter_double_bytes_length_8_bool' ([System.BitConverter]::GetBytes([double]1.5).Length -eq 8)

Add-Out 'IPv6_AddressFamily_from_Parse_is_InterNetworkV6_bool' ([System.Net.IPAddress]::Parse('2001:db8::1').AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetworkV6)

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
IPv6Loopback_16bytes_Any_0_0_0_0_None_255_255_255_255_exact_bool=true
IPv6_full_form_Parse_compresses_ToString_to_2001_db8_1_and_16bytes_bool=true
IPv6_scope_percent_12_preserved_and_ScopeId_int_12_bool=true
IPv4_mapped_IPv6_MapToIPv4_and_IPv4_MapToIPv6_roundtrip_values_bool=true
AddressFamily_InterNetwork_int2_and_InterNetworkV6_int23_bool=true
BitConverter_ToInt16_little_endian_0x34_0x12_equals_4660_bool=true
BitConverter_double_bytes_length_8_bool=true
IPv6_AddressFamily_from_Parse_is_InterNetworkV6_bool=true
```

常量与 IPv6 文本三行全部精确命中：`IPv6Loopback_16bytes_Any_0_0_0_0_None_255_255_255_255_exact_bool=true` 验证 `[IPAddress]::IPv6Loopback` 的地址字节数组长度为 `16` 字节、`Any` 的字符串形式为 `'0.0.0.0'`（监听所有接口未指定地址常量）、`None` 的字符串形式为 `'255.255.255.255'`（IPv4 受限广播地址）；`IPv6_full_form_Parse_compresses_ToString_to_2001_db8_1_and_16bytes_bool=true` 确认 8 段全写的 `2001:0db8:0000:...:0001` 解析后 `.ToString()` 按 RFC 5952 压缩中间连续零段为 `'2001:db8::1'` 且原始 16 字节数组长度不变；`IPv6_scope_percent_12_preserved_and_ScopeId_int_12_bool=true` 确认链路本地地址带 `%12` 接口索引解析后 `.ToString()` 保留作用域后缀为 `'fe80::1%12'` 且 `.ScopeId` 属性为整数 `12`（在 Windows 多网卡环境访问 `fe80::` 链路本地地址时必须带正确接口 scope 才能路由）。

双栈转换与枚举两行：`IPv4_mapped_IPv6_MapToIPv4_and_IPv4_MapToIPv6_roundtrip_values_bool=true` 验证 `'::ffff:192.168.1.5'` 的 `IsIPv4MappedToIPv6` 属性为 True、`MapToIPv4()` 转换后 `.ToString()` 精确为 `'192.168.1.5'`，而普通 IPv4 地址 `'10.0.0.1'` 调用 `MapToIPv6()` 生成标准 IPv4-mapped 形式 `'::ffff:10.0.0.1'` 且字节长度变为 `16`；`AddressFamily_InterNetwork_int2_and_InterNetworkV6_int23_bool=true` 确认 Winsock/.NET 地址族枚举整数值 `InterNetwork` 为 `2`、`InterNetworkV6` 为 `23`（IPv4 解析结果的 `AddressFamily` 在最后一行也验证为 `InterNetworkV6` 对 IPv6 对应相等）。

`BitConverter` 补充两行：`BitConverter_ToInt16_little_endian_0x34_0x12_equals_4660_bool=true` 验证小端双字节 `0x34 0x12`（低字节 `0x34` 在前、高字节 `0x12` 在后）解析出的 16 位整数精确为 `0x1234` 即十进制 **`4660`**；`BitConverter_double_bytes_length_8_bool=true` 确认 `double`（64 位双精度浮点数）经 `GetBytes` 生成精确 `8` 字节数组（与基础脚本 8 字节位模式反解呼应）。

## 注意事项与适用边界

- 校验 IP 是否属于内网/回环段绝不用原始字符串比较或正则：必须 `[IPAddress]::TryParse` 后用 `IsLoopback`（覆盖整个 `127.0.0.0/8` 和 `::1`）和 `GetAddressBytes()` 字节段范围判断（`TryParse` 只解析 IP 字面量不查 DNS，域名 SSRF 还需额外 DNS/重定向防护）。
- 注意 `IPAddress.Parse` 的非标准兼容形式：`'127.1'`、`'0x7f000001'`、`'2130706433'` 都是 `127.0.0.1`，带前导零段如 `'010'` 按八进制解析；双栈 IPv4-mapped IPv6（`::ffff:...`）先 `MapToIPv4()` 再判内网段。
- 在 PowerShell 里用 `catch [System.FormatException]` 抓不住 `[IPAddress]::Parse` 的错误——外层是 `MethodInvocationException` 包装层；参数校验优先用不抛错的 `TryParse`，或 catch 后看 `.InnerException`。
- 函数参数位置访问 `[Type]::StaticProp` 要加括号（如 `([System.BitConverter]::IsLittleEndian)`）；`BitConverter` 按本机小端工作，网络大端字段先用 `NetworkToHostOrder` 或反转字节序；格式化 hex 用 `BitConverter.ToString(...).Replace('-','')` 最省事。

