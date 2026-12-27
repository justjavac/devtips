---
title: PowerShell PSCredential 避坑：Domain 拆分规则、缓存实例共享与 SecureString 持久化
slug: ps-pscredential-networkcredential-domain
summary: 实测 PSCredential 域拆分、缓存共享副作用与加密持久化差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-03'
publishedAt: '2026-10-03'
tags:
- powershell
- pscredential
- securestring
- security
---

PowerShell 的 PSCredential 调用 GetNetworkCredential() 返回的是内部共享缓存实例、UPN 形式的邮箱账号不会拆出 Domain，而 SecureString 的 IsReadOnly 不加括号拿到的是方法对象而不是布尔值，这三点经常让自动化脚本踩坑。

在 Windows 运维与 CI 脚本里，只要涉及 SMB 共享、WinRM 远程、计划任务或服务账号登录，几乎都会用 `[pscredential]` 包一层用户名和密码。它把密码藏在 `System.Security.SecureString` 里，并提供 `GetNetworkCredential()` 桥接到 .NET 的 `System.Net.NetworkCredential` 供底层 API 调用。

一旦你开始拆解 `DOMAIN\user`、UPN 邮箱账号或把凭证落盘加密保存，实测行为就会偏离直觉：`bob@example.com` 拆出来的 Domain 是空字符串而不是 `example.com`；`.\localuser` 的 Domain 是字面量一个点 `.`；多个反斜杠 `a\b\c` 只切第一个变成 Domain 为 `a`、UserName 为 `b\c`；同一个 PSCredential 实例每次调 `GetNetworkCredential()` 拿到的是同一个对象引用，你临时改了它的 `Password` 属性，下次再调还是改后的值——但原始 SecureString 又没变。

本篇在 Windows PowerShell 5.1（版本 5.1.26100.10248）上把构造器重载、字段拆分矩阵、缓存共享副作用、异常链、DPAPI 与显式 AES Key 加解密、Export-Clixml 持久化以及 PS 5.1 参数差异全部实测一遍。

## 操作与核心参数

下面这段核心脚本演示了域名拆分对照、PSCredential 自身属性边界、GetNetworkCredential 缓存共享与修改副作用，以及 SecureString IsReadOnly 的方法调用方式。

全部测试账号都是硬编码的假密码，只在内存中构造对象，不落盘、不访问网络，保存为 `.ps1` 即可用 Windows PowerShell 5.1 运行：

```powershell
$ErrorActionPreference = 'Stop'

function New-DemoCred([string]$u, [string]$plain) {
    $sec = ConvertTo-SecureString -String $plain -AsPlainText -Force
    return [System.Management.Automation.PSCredential]::new($u, $sec)
}

# 1. 反斜杠、UPN、纯用户名三种格式的 Domain/UserName 拆分差异
foreach ($name in @('DOMAIN\alice', 'bob@example.com', 'plainuser', '.\local', 'a\b\c')) {
    $nc = (New-DemoCred $name 'Pw!12345').GetNetworkCredential()
    Write-Output ("input=[" + $name + "] -> Domain=[" + $nc.Domain + "] UserName=[" + $nc.UserName + "]")
}

# 2. PSCredential 自身没有 Domain 属性，Domain 只来自 NetworkCredential
$c = New-DemoCred 'CORP\bob' 'OrigSecret!9'
Write-Output ("PSCredential has Domain property = " + ($null -ne $c.PSObject.Properties['Domain']))

# 3. GetNetworkCredential() 返回缓存共享实例：改它会影响后续读取，但不动原 SecureString
$nc1 = $c.GetNetworkCredential()
$nc2 = $c.GetNetworkCredential()
$nc1.Password = 'MutatedCachePw'
$rebuilt = [System.Management.Automation.PSCredential]::new($c.UserName, $c.Password)
Write-Output ("same cached instance = " + [object]::ReferenceEquals($nc1, $nc2))
Write-Output ("cache password now = " + $c.GetNetworkCredential().Password)
Write-Output ("original secure string still intact = " + ($rebuilt.GetNetworkCredential().Password -eq 'OrigSecret!9'))

# 4. SecureString 的 IsReadOnly 是方法而非属性，必须加括号调用
$sec = $c.Password
Write-Output ("IsReadOnly via member access type = " + $sec.IsReadOnly.GetType().Name)
Write-Output ("IsReadOnly() call result = " + $sec.IsReadOnly())
```

| 常见使用注意 | GetNetworkCredential 实测拆分结果 | 常见使用注意 |
|---|---|---|
| DOMAIN\alice | Domain = `DOMAIN`，UserName = `alice`，PSCredential.UserName 仍保留完整 `DOMAIN\alice` | 经典 NetBIOS 域格式，拆得最直观 |
| bob@example.com | Domain = 空字符串 `''`，UserName = 完整 `bob@example.com` | UPN 格式不拆 @ 后半段；对方只要纯用户名时别直接用 UPN |
| plainuser 或 .\localuser | 前者 Domain 为 `''`；后者 Domain 为 `.`，UserName 为 `localuser` | 点号反斜杠代表本机，本地管理员场景常用 |
| sub.corp.com\jdoe 或 a\b\c | 前者 Domain 为 `sub.corp.com`；后者按首个反斜杠切成 Domain `a`、UserName `b\c` | DNS 形式域名前缀同样支持，多重反斜杠不会逐段切 |
| GetNetworkCredential() | 同一 PSCredential 实例多次调用返回引用相等的同一个 NetworkCredential | 把返回对象当临时视图用，别当成每次新建的快照 |
| ConvertTo-SecureString -AsPlainText -Force | 把明文转成 SecureString；反向 `ConvertFrom-SecureString` 在 PS 5.1 没有 `-AsPlainText` | PS 5.1 取明文走 `GetNetworkCredential().Password` 或 BSTR |

## 运维脚本里「改一下临时密码把别人坑了」的真实事故链

想象你在维护一个内网部署脚本，函数接收外部传进来的 `[pscredential]$Cred`。某段排障代码为了测试备用凭据，顺手写了 `$nc = $Cred.GetNetworkCredential(); $nc.Password = 'TempGuess123'`，后面又写 `$Cred.GetNetworkCredential().Password` 去拿「原密码」拼另一条连接串，结果拿到的是 `'TempGuess123'`——因为第一次 `$nc` 和第二次 `$Cred.GetNetworkCredential()` 是**同一个对象**（ReferenceEquals 为 True）！而如果你换成 `New-Object System.Net.NetworkCredential($Cred.UserName, $Cred.Password)` 自己新建实例，或者干脆只读不改，就不会污染 `$Cred` 的内部缓存。

有意思的是这种污染并不对称：把 `$nc.Password` 改掉后，`$Cred.Password`（SecureString）本身完全没变——我们用 `$Cred.UserName` 和这个原 SecureString 重新 new 一个 PSCredential 再取明文，依然得到最初的密码；`$nc.UserName` 被改也不会改 `$Cred.UserName`。也就是说缓存的 NetworkCredential 是从 PSCredential 同步出明文凭据后的独立可变对象，只是 PSCredential 把这个可变对象缓存起来反复返回。

另一个持久化大坑来自 PS 5.1 与 PowerShell 7 的参数差异。很多人从博客抄 `ConvertFrom-SecureString $sec -AsPlainText` 想还原明文，在本机 Windows PowerShell 5.1 里直接报 `NamedParameterNotFound`（找不到参数 AsPlainText）——这个参数是 PowerShell 6+ 才加的！在 PS 5.1 里要拿明文要么走 `$cred.GetNetworkCredential().Password`，要么用 `Marshal::SecureStringToBSTR` + `PtrToStringBSTR` 再 `ZeroFreeBSTR` 标准三步（用后必须释放 BSTR 内存）。默认不带 `-Key` 的 `ConvertFrom-SecureString` 走的是当前 Windows 用户的 DPAPI 加密（本机输出 492 位十六进制字符串），换机器或换用户解不开；加 `-Key`（32 字节密钥）走 AES 密钥加密（本机测试串输出 276 位十六进制），才能跨机器传递。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function New-Cred([string]$u, [string]$p) {
    $sec = ConvertTo-SecureString -String $p -AsPlainText -Force
    return [System.Management.Automation.PSCredential]::new($u, $sec)
}

function Get-ErrChain([scriptblock]$sb) {
    try {
        $null = & $sb
        return 'NO_ERROR'
    } catch {
        $names = New-Object System.Collections.Generic.List[string]
        $ex = $_.Exception
        while ($null -ne $ex) {
            $names.Add($ex.GetType().Name)
            $ex = $ex.InnerException
        }
        return ($names -join '>')
    }
}

Add-Check 'ctor_overloads_password_securestring_and_username_string' {
    $c = New-Cred 'DOM\alice' 'FakePass!234'
    $ctors = [System.Management.Automation.PSCredential].GetConstructors().Count
    return ($ctors -eq 2 -and $c.GetType().FullName -eq 'System.Management.Automation.PSCredential' -and $c.UserName -is [string] -and $c.Password -is [System.Security.SecureString] -and $c.Password.Length -eq 12)
}

Add-Check 'password_property_is_same_securestring_reference_and_plain_in_nc' {
    $sec = ConvertTo-SecureString -String 'FakePass!234' -AsPlainText -Force
    $c = [System.Management.Automation.PSCredential]::new('u1', $sec)
    return ([object]::ReferenceEquals($c.Password, $sec) -and $c.GetNetworkCredential().Password -eq 'FakePass!234')
}

Add-Check 'domain_backslash_splits_domain_and_user' {
    $a = (New-Cred 'DOMAIN\alice' 'pw').GetNetworkCredential()
    $b = (New-Cred 'sub.corp.com\jdoe' 'pw').GetNetworkCredential()
    return ($a.UserName -eq 'alice' -and $a.Domain -eq 'DOMAIN' -and $b.UserName -eq 'jdoe' -and $b.Domain -eq 'sub.corp.com')
}

Add-Check 'upn_at_form_not_split_domain_is_empty_string' {
    $nc = (New-Cred 'bob@example.com' 'pw').GetNetworkCredential()
    return ($nc.UserName -eq 'bob@example.com' -and $nc.Domain -eq '' -and $nc.Domain.Length -eq 0)
}

Add-Check 'plain_username_and_dot_backslash_local_prefix_cases' {
    $p = (New-Cred 'plainuser' 'pw').GetNetworkCredential()
    $l = (New-Cred '.\localuser' 'pw').GetNetworkCredential()
    return ($p.UserName -eq 'plainuser' -and $p.Domain -eq '' -and $l.UserName -eq 'localuser' -and $l.Domain -eq '.')
}

Add-Check 'multiple_backslashes_split_only_at_first_backslash' {
    $nc = (New-Cred 'a\b\c' 'pw').GetNetworkCredential()
    return ($nc.Domain -eq 'a' -and $nc.UserName -eq 'b\c')
}

Add-Check 'networkcredential_type_properties_and_securepassword_populated' {
    $c = New-Cred 'D\u' 'FakePass!234'
    $nc = $c.GetNetworkCredential()
    $names = ($nc | Get-Member -MemberType Property).Name -join ','
    return ($nc.GetType().FullName -eq 'System.Net.NetworkCredential' -and $names -eq 'Domain,Password,SecurePassword,UserName' -and $nc.SecurePassword -is [System.Security.SecureString] -and $nc.SecurePassword.Length -eq 12)
}

Add-Check 'getnetworkcredential_returns_shared_cached_instance' {
    $c = New-Cred 'DOM\alice' 'OrigPw!123'
    $nc1 = $c.GetNetworkCredential()
    $nc2 = $c.GetNetworkCredential()
    $nc1.UserName = 'MUTATED_USER'
    $uAfter = $c.GetNetworkCredential().UserName
    return ([object]::ReferenceEquals($nc1, $nc2) -and $uAfter -eq 'MUTATED_USER' -and $c.UserName -eq 'DOM\alice')
}

Add-Check 'cached_networkcredential_password_mutation_leaves_credential_securestring_intact' {
    $c = New-Cred 'DOM\alice' 'OrigPw!123'
    $nc = $c.GetNetworkCredential()
    $nc.Password = 'HACKED_PASSWORD'
    $rebuilt = [System.Management.Automation.PSCredential]::new($c.UserName, $c.Password)
    return ($c.GetNetworkCredential().Password -eq 'HACKED_PASSWORD' -and $rebuilt.GetNetworkCredential().Password -eq 'OrigPw!123' -and $c.Password.Length -eq 10)
}

Add-Check 'constructor_invalid_inputs_throw_expected_exception_chains' {
    $cEmpty = Get-ErrChain { $null = [System.Management.Automation.PSCredential]::new('', (ConvertTo-SecureString 'x' -AsPlainText -Force)) }
    $cNullPw = Get-ErrChain { $null = [System.Management.Automation.PSCredential]::new('u', $null) }
    $cStrPw = Get-ErrChain { $null = [System.Management.Automation.PSCredential]::new('u', 'plain-string-pw') }
    return ($cEmpty.StartsWith('MethodInvocationException') -and $cEmpty.Contains('PSArgumentException') -and $cNullPw.StartsWith('MethodInvocationException') -and $cNullPw.Contains('PSArgumentNullException') -and $cStrPw.StartsWith('MethodException'))
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctor_overloads_password_securestring_and_username_string=true
password_property_is_same_securestring_reference_and_plain_in_nc=true
domain_backslash_splits_domain_and_user=true
upn_at_form_not_split_domain_is_empty_string=true
plain_username_and_dot_backslash_local_prefix_cases=true
multiple_backslashes_split_only_at_first_backslash=true
networkcredential_type_properties_and_securepassword_populated=true
getnetworkcredential_returns_shared_cached_instance=true
cached_networkcredential_password_mutation_leaves_credential_securestring_intact=true
constructor_invalid_inputs_throw_expected_exception_chains=true
```

![PowerShell PSCredential 避坑：Domain 拆分规则、缓存实例共享与 SecureString 持久化 终端实测输出截图](/images/ps-pscredential-networkcredential-domain-output.png)

基础脚本 10 行全部输出 `=true`，覆盖日常最常用也最疑惑的几类断言：

- 构造与引用：`ctor_overloads_password_securestring_and_username_string=true` 确认公开实例构造器恰好 2 个，标准 `(string, SecureString)` 构造后 `.Password` 是 SecureString 且 `.Password.Length` 是字符长度（12）。`password_property_is_same_securestring_reference_and_plain_in_nc=true` 证明 `.Password` 属性直接返回构造时传入的那个 SecureString 引用，没有额外复制包装。
- 拆分矩阵：`domain_backslash_splits_domain_and_user=true`、`upn_at_form_not_split_domain_is_empty_string=true`、`plain_username_and_dot_backslash_local_prefix_cases=true` 与 `multiple_backslashes_split_only_at_first_backslash=true` 四条把六种常见格式全验了一遍，记住核心规律——只按**第一个反斜杠**拆，拆不到反斜杠就 Domain 为空串，完全不看 `@` 符号。
- 类型与缓存副作用：`networkcredential_type_properties_and_securepassword_populated=true` 显示 `GetNetworkCredential()` 返回 `System.Net.NetworkCredential`，公开属性正好是 `Domain,Password,SecurePassword,UserName` 四个，其中 `SecurePassword` 也是 SecureString 且长度一致。`getnetworkcredential_returns_shared_cached_instance=true` 与 `cached_networkcredential_password_mutation_leaves_credential_securestring_intact=true` 分别验证了缓存实例共享与「改缓存密码不影响原 SecureString」两件事同时成立。
- 参数校验异常：`constructor_invalid_inputs_throw_expected_exception_chains=true` 记录了三种非法入参的真实异常链：空用户名字符串抛 `MethodInvocationException`（内层 `PSArgumentException`），密码传 `$null` 抛 `MethodInvocationException`（内层 `PSArgumentNullException`），密码直接传普通字符串 `'plain-string-pw'` 因找不到匹配重载抛 `MethodException`。

## 常见报错与排查对照

下面整理 PSCredential 在构造、拆分、序列化和明文转换阶段最常见的报错与现象，方便直接在 try/catch 日志里对照定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| MethodException: 找不到参数计数为 2 的重载或类型不匹配 | 第二个参数直接传了普通字符串明文密码而不是 SecureString | 先 `ConvertTo-SecureString -AsPlainText -Force` 转成 SecureString 再传入 |
| MethodInvocationException 内层 PSArgumentException（或 Null） | 用户名为空字符串、或密码参数传了 `$null` | 构造前显式检查用户名非空与 SecureString 非空，给出友好错误提示 |
| `$nc.Domain` 为空导致 SMB 路径或域认证拼错 | 用户名是 `user@domain.com` UPN 格式或纯用户名，不拆 Domain | 如果 API 要求显式 Domain 参数，UPN 账号直接传 `Domain=''` 并把完整 UPN 放 UserName |
| ConvertFrom-SecureString 报 NamedParameterNotFound AsPlainText | 在 Windows PowerShell 5.1 里用了 PowerShell 6+ 才支持的参数 | 改用 `$cred.GetNetworkCredential().Password` 或 BSTR Marshal 三步骤 |
| DPAPI 密文换机器或换服务账号后解密失败 | 默认 `ConvertFrom-SecureString` 用当前登录用户上下文 DPAPI 加密 | 跨机器场景用 `-Key` 指定 32 字节 AES 密钥，并在解密端传同一把 `-Key` |
| 错误密钥解密抛 CryptographicException | `-Key` 加密后拿错误长度正确的密钥（如全 0 的 32 字节）去 `ConvertTo-SecureString -Key` | 捕获 `System.Security.Cryptography.CryptographicException` 并提示密钥不匹配，不要静默重试 |

## 进阶实测：AES Key 加解密、Clixml 落盘与引用相等语义

进阶脚本把安全存储与对象语义挖得更深：DPAPI 与 AES `-Key` 两种密文的长度和错误密钥异常、PS 5.1 命令参数集合的真实元数据、BSTR 往返、Export-Clixml / Import-Clixml 在同一台机器同一用户下的往返保真、SecureString 的 `IsReadOnly` 反射验证与 `Copy()` 隔离，以及单参数 `(PSObject)` 构造器的实际行为。

需要特别说明单参数构造器：反射能看到 `PSCredential` 有 `(PSObject)` 构造重载，但我们拿手工拼的 `New-Object PSObject -Property @{ UserName = ...; Password = ... }`（无论 Password 放 SecureString 还是普通字符串）去喂它，两种都抛外层 `MethodInvocationException`、内层 `InvalidCastException`。这个重载主要服务于 PowerShell 内部反序列化管线，日常构造凭证请始终用标准的双参数构造器。

```powershell
$ErrorActionPreference = 'Stop'

$script:order = New-Object System.Collections.Generic.List[string]
$script:results = @{}

function Add-Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $res = @(& $Body)
        $ok = ($res.Count -eq 1 -and [bool]$res[0])
    } catch {
        $ok = $false
    }
    $script:order.Add($Name)
    $script:results[$Name] = $ok
}

function New-Cred([string]$u, [string]$p) {
    $sec = ConvertTo-SecureString -String $p -AsPlainText -Force
    return [System.Management.Automation.PSCredential]::new($u, $sec)
}

function Get-PlainFromSecure([System.Security.SecureString]$s) {
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

Add-Check 'equals_and_hashcode_use_reference_semantics_not_value' {
    $c1 = New-Cred 'sameuser' 'samepw123'
    $c2 = New-Cred 'sameuser' 'samepw123'
    return (-not $c1.Equals($c2) -and $c1.GetHashCode() -ne $c2.GetHashCode() -and $c1 -ne $c2)
}

Add-Check 'credential_itself_has_no_domain_property_only_networkcredential_exposes_it' {
    $c = New-Cred 'CORP\bob' 'pw12345'
    return ($null -eq $c.PSObject.Properties['Domain'] -and $c.GetNetworkCredential().Domain -eq 'CORP' -and ($c.PSObject.Properties.Name -contains 'UserName') -and ($c.PSObject.Properties.Name -contains 'Password'))
}

Add-Check 'convertfrom_securestring_default_dpapi_hex_and_same_user_roundtrip' {
    $sec = ConvertTo-SecureString -String 'FakePass!234' -AsPlainText -Force
    $hex = ConvertFrom-SecureString -SecureString $sec
    $dec = ConvertTo-SecureString $hex
    $plain = Get-PlainFromSecure $dec
    return ($hex -is [string] -and $hex.Length -eq 492 -and $hex -match '^[0-9a-fA-F]+$' -and -not $hex.Contains('FakePass') -and $plain -eq 'FakePass!234')
}

Add-Check 'convertfrom_securestring_with_32byte_key_aes_and_wrong_key_cryptographicexception' {
    $sec = ConvertTo-SecureString -String 'FakePass!234' -AsPlainText -Force
    $keyBytes = [byte[]]::new(32)
    for ($i = 0; $i -lt 32; $i++) { $keyBytes[$i] = [byte]($i + 1) }
    $encKey = ConvertFrom-SecureString -SecureString $sec -Key $keyBytes
    $wrongKey = [byte[]]::new(32)
    $wrongThrew = $false
    try {
        $null = ConvertTo-SecureString $encKey -Key $wrongKey
    } catch {
        $wrongThrew = ($_.Exception.GetType().FullName -eq 'System.Security.Cryptography.CryptographicException')
    }
    $decRight = ConvertTo-SecureString $encKey -Key $keyBytes
    $okRight = ((Get-PlainFromSecure $decRight) -eq 'FakePass!234')
    return ($encKey.Length -eq 276 -and $encKey -ne (ConvertFrom-SecureString -SecureString $sec) -and $wrongThrew -and $okRight)
}

Add-Check 'ps51_convertfrom_securestring_has_no_asplaintext_parameter_but_to_has_it' {
    $fromParams = (Get-Command ConvertFrom-SecureString).Parameters
    $toParams = (Get-Command ConvertTo-SecureString).Parameters
    return (-not $fromParams.ContainsKey('AsPlainText') -and $fromParams.ContainsKey('Key') -and $toParams.ContainsKey('AsPlainText') -and $toParams.ContainsKey('Key'))
}

Add-Check 'bstr_marshal_roundtrip_and_zerofreebstr_cleanup' {
    $c = New-Cred 'u1' 'BstrPw!99'
    $plain = Get-PlainFromSecure $c.Password
    return ($plain -eq 'BstrPw!99' -and $plain.Length -eq 9)
}

Add-Check 'export_import_clixml_same_machine_preserves_credential_and_password' {
    $c = New-Cred 'clixml_user' 'ClixmlPw!77'
    $f = Join-Path ([System.IO.Path]::GetTempPath()) ('pscred_clixml_' + [guid]::NewGuid().ToString('N') + '.xml')
    try {
        $null = $c | Export-Clixml -Path $f
        $rawText = [System.IO.File]::ReadAllText($f)
        $c2 = Import-Clixml -Path $f
        return ($c2 -is [System.Management.Automation.PSCredential] -and $c2.UserName -eq 'clixml_user' -and $c2.GetNetworkCredential().Password -eq 'ClixmlPw!77' -and -not $rawText.Contains('ClixmlPw'))
    } finally {
        Remove-Item $f -Force -ErrorAction SilentlyContinue
    }
}

Add-Check 'securestring_isreadonly_is_method_not_property_and_copyMakerReadOnly_isolates' {
    $sec = ConvertTo-SecureString -String 'ro_pw_test' -AsPlainText -Force
    $hasProp = ($null -ne $sec.GetType().GetProperty('IsReadOnly'))
    $methodObj = ($sec.IsReadOnly -is [System.Management.Automation.PSMethod])
    $callBefore = ($sec.IsReadOnly() -eq $false)
    $cp = $sec.Copy()
    $cp.MakeReadOnly()
    return (-not $hasProp -and $methodObj -and $callBefore -and $cp.IsReadOnly() -eq $true -and $sec.IsReadOnly() -eq $false)
}

Add-Check 'psobject_single_arg_ctor_throws_inner_invalidcastexception_on_adhoc_object' {
    $sec = ConvertTo-SecureString -String 'pw' -AsPlainText -Force
    $o1 = New-Object PSObject -Property @{ UserName = 'psobj_user'; Password = $sec }
    $o2 = New-Object PSObject -Property @{ UserName = 'u2'; Password = 'plain_pw_string' }
    $r1 = ''
    $r2 = ''
    try { $null = [System.Management.Automation.PSCredential]::new($o1) } catch {
        $r1 = $_.Exception.GetType().Name + ':' + $_.Exception.InnerException.GetType().Name
    }
    try { $null = [System.Management.Automation.PSCredential]::new($o2) } catch {
        $r2 = $_.Exception.GetType().Name + ':' + $_.Exception.InnerException.GetType().Name
    }
    return ($r1 -eq 'MethodInvocationException:InvalidCastException' -and $r2 -eq 'MethodInvocationException:InvalidCastException')
}

Add-Check 'securepassword_in_networkcredential_independent_securestring_length_matches' {
    $c = New-Cred 'D\u' 'LenCheck!123'
    $nc = $c.GetNetworkCredential()
    $p1 = Get-PlainFromSecure $c.Password
    $p2 = Get-PlainFromSecure $nc.SecurePassword
    return ($c.Password.Length -eq 12 -and $nc.SecurePassword.Length -eq 12 -and $p1 -eq $p2 -and $p2 -eq 'LenCheck!123')
}

if ($script:order.Count -ne 10) { throw "Expected 10 checks, got $($script:order.Count)" }
foreach ($k in $script:order) {
    $v = if ($script:results[$k]) { 'true' } else { 'false' }
    Write-Output "$k=$v"
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
equals_and_hashcode_use_reference_semantics_not_value=true
credential_itself_has_no_domain_property_only_networkcredential_exposes_it=true
convertfrom_securestring_default_dpapi_hex_and_same_user_roundtrip=true
convertfrom_securestring_with_32byte_key_aes_and_wrong_key_cryptographicexception=true
ps51_convertfrom_securestring_has_no_asplaintext_parameter_but_to_has_it=true
bstr_marshal_roundtrip_and_zerofreebstr_cleanup=true
export_import_clixml_same_machine_preserves_credential_and_password=true
securestring_isreadonly_is_method_not_property_and_copyMakerReadOnly_isolates=true
psobject_single_arg_ctor_throws_inner_invalidcastexception_on_adhoc_object=true
securepassword_in_networkcredential_independent_securestring_length_matches=true
```

进阶 10 行输出全为 `true`，具体实测数值与推论如下：

- 对象比较与属性面：`equals_and_hashcode_use_reference_semantics_not_value=true` 说明两个用户名密码完全相同的 PSCredential 实例 `.Equals()` 为 False、`GetHashCode()` 不同——它按引用相等比较，所以用 `HashSet` 或字典去重凭证不能靠它自带相等性。`credential_itself_has_no_domain_property_only_networkcredential_exposes_it=true` 再次从属性列表层面确认 PSCredential 只有 `UserName` 和 `Password` 等成员，没有 `Domain` 属性。
- 加密存储格式与密钥：`convertfrom_securestring_default_dpapi_hex_and_same_user_roundtrip=true` 里对 12 字符密码 `'FakePass!234'` 默认加密得到长 **492** 的纯十六进制字符串，不含明文子串，同机同用户解密后精确还原；`convertfrom_securestring_with_32byte_key_aes_and_wrong_key_cryptographicexception=true` 里同一密码用 32 字节 `-Key` 得到长 **276** 的密文（与 DPAPI 不同），用全零错误密钥解抛 `System.Security.Cryptography.CryptographicException`，正确密钥解回原文完全一致。
- PS 5.1 参数与 Clixml：`ps51_convertfrom_securestring_has_no_asplaintext_parameter_but_to_has_it=true` 用 `Get-Command ... .Parameters` 字典客观验证：`ConvertTo-SecureString` 有 `AsPlainText` 和 `Key`，而 `ConvertFrom-SecureString` 有 `Key` 却没有 `AsPlainText`。`bstr_marshal_roundtrip_and_zerofreebstr_cleanup=true` 验证 BSTR 三步法准确还原 9 字符密码并安全释放。`export_import_clixml_same_machine_preserves_credential_and_password=true` 把凭证 Export-Clixml 到临时文件再 Import-Clixml 回来，类型仍是 `PSCredential`、密码可正常解开且 XML 明文文本里搜不到原密码（注意：Clixml 里 SecureString 字段存的同样是 DPAPI 密文，所以跨机器/跨用户恢复同样受 DPAPI 限制）。
- SecureString 与单参构造：`securestring_isreadonly_is_method_not_property_and_copyMakerReadOnly_isolates=true` 确认 `.GetType().GetProperty('IsReadOnly')` 返回 `$null`（反射找不到属性），不加括号的 `$sec.IsReadOnly` 是 `PSMethod` 对象（在布尔上下文中恒为真，判断只读状态必须写 `$sec.IsReadOnly()`！），而 `$sec.Copy()` 得到的副本调 `MakeReadOnly()` 只影响副本自身。`psobject_single_arg_ctor_throws_inner_invalidcastexception_on_adhoc_object=true` 与 `securepassword_in_networkcredential_independent_securestring_length_matches=true` 补全了异常链和 SecurePassword 长度一致性验证。

## 注意事项与适用边界

- 不要直接输出 `$sec.IsReadOnly` 或把它放进 `if (...)` 判断只读状态：PowerShell 成员访问语法对方法不带括号时返回 PSMethod 对象（非空恒真）；正确写法是带括号的 `$sec.IsReadOnly()`。
- 把 PSCredential 导出到 Clixml 或默认 `ConvertFrom-SecureString` 落盘都绑定本机当前用户 DPAPI 上下文：以服务账号（如 SYSTEM、IIS AppPool、服务运行账户）运行解密时，必须保证加密和解密是同一个用户上下文，否则解密失败。
- 用 `GetNetworkCredential().Password` 或 BSTR 拿到的明文字符串在 .NET 托管堆里无法主动清零（string 不可变且驻留 GC 堆），用完尽量缩短生命周期、不要写进日志或异常消息，并优先把 SecureString / PSCredential 直接传给支持它的 API。
- 修改 `GetNetworkCredential()` 返回对象的 `Password` 或 `UserName` 会污染该 PSCredential 后续所有缓存读取；如需基于原凭证派生临时用户名/密码组合，请新建独立的 `System.Net.NetworkCredential` 实例，不要就地改缓存对象。
