---
title: PowerShell RSACryptoServiceProvider 实测：SHA256 签名验签参数顺序、XML 密钥导出、PKCS1/OAEP
  加密边界
slug: ps-rsa-sign-encrypt
summary: 实测 PowerShell RSA 签名验签、密钥导出与加解密填充边界。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-30'
publishedAt: '2026-10-30'
tags:
- powershell
- rsa
- cryptography
- signature
- dotnet
---

在 Windows PowerShell 5.1 里做接口报文签名、 license 授权令牌签发/验签、敏感小数据非对称加解密或公钥离线分发时，.NET Framework 经典的 `System.Security.Cryptography.RSACryptoServiceProvider` 开箱即用（纯本地 CPU 运算，不依赖任何外部服务或证书安装）。但它在 PS 5.1 里新旧重载并存（既有老式的 `(data, object hashAlg)` 字符串参数签名法，又有 .NET 4.6+ 的 `HashAlgorithmName` + `RSASignaturePadding` 枚举重载），一不小心就会因为**参数顺序记错**（验签把签名数组传到第二个参数位置！）报类型转换错；或者把只导出了公钥的对象拿去签名报 `CryptographicException`、加密超过 245/214 字节报异常。本篇在 Windows PowerShell 5.1.26100.10248 中把每一组重载、XML 密钥字段、加解密填充最大字节边界与精确异常类型全部实机测清楚。

## 操作与核心参数

下面这份 Windows PowerShell 5.1 脚本演示一套基于 XML 密钥导出的「私钥签名 + 公钥验签、公钥加密 + 私钥解密」完整通信模型：用统一的现代 `HashAlgorithmName` 和 `RSASignaturePadding` 重载消除参数顺序歧义，并用 `try/finally` 确保释放加密对象：

```powershell
$ErrorActionPreference = 'Stop'

function New-RsaKeyPairXml {
    param([int]$KeySize = 2048)
    $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new($KeySize)
    try {
        return @{
            PublicXml = $rsa.ToXmlString($false)
            PrivateXml = $rsa.ToXmlString($true)
        }
    } finally {
        $rsa.Dispose()
    }
}

function Invoke-RsaSign([byte[]]$Data, [string]$PrivateXml) {
    $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new()
    try {
        $rsa.FromXmlString($PrivateXml)
        $hashAlg = [System.Security.Cryptography.HashAlgorithmName]::SHA256
        $pad = [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
        return ,($rsa.SignData($Data, $hashAlg, $pad))
    } finally {
        $rsa.Dispose()
    }
}

function Test-RsaVerify([byte[]]$Data, [byte[]]$Signature, [string]$PublicXml) {
    $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new()
    try {
        $rsa.FromXmlString($PublicXml)
        $hashAlg = [System.Security.Cryptography.HashAlgorithmName]::SHA256
        $pad = [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
        return [bool]($rsa.VerifyData($Data, $Signature, $hashAlg, $pad))
    } finally {
        $rsa.Dispose()
    }
}

function Protect-RsaData([byte[]]$PlainBytes, [string]$PublicXml) {
    $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new()
    try {
        $rsa.FromXmlString($PublicXml)
        return ,($rsa.Encrypt($PlainBytes, $true))  # OAEP padding
    } finally {
        $rsa.Dispose()
    }
}

function Unprotect-RsaData([byte[]]$CipherBytes, [string]$PrivateXml) {
    $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new()
    try {
        $rsa.FromXmlString($PrivateXml)
        return ,($rsa.Decrypt($CipherBytes, $true))
    } finally {
        $rsa.Dispose()
    }
}

function main {
    $keys = New-RsaKeyPairXml -KeySize 2048
    $payload = [System.Text.Encoding]::UTF8.GetBytes('hello devtips signed message')

    $sig = Invoke-RsaSign -Data $payload -PrivateXml $keys.PrivateXml
    if ($sig.Length -ne 256) { throw "Signature length should be 256 for RSA-2048, got $($sig.Length)" }
    if (-not (Test-RsaVerify -Data $payload -Signature $sig -PublicXml $keys.PublicXml)) {
        throw 'Valid signature failed public verification'
    }

    $tampered = [byte[]]$payload.Clone()
    $tampered[0] = $tampered[0] -bxor 1
    if (Test-RsaVerify -Data $tampered -Signature $sig -PublicXml $keys.PublicXml) {
        throw 'Tampered payload must not verify'
    }

    $cipher = Protect-RsaData -PlainBytes $payload -PublicXml $keys.PublicXml
    $plainBack = Unprotect-RsaData -CipherBytes $cipher -PrivateXml $keys.PrivateXml
    if (($plainBack -join ',') -ne ($payload -join ',')) { throw 'OAEP encrypt/decrypt roundtrip mismatch' }

    # Public-only key cannot sign or decrypt (throws inner CryptographicException):
    $pubOnly = [System.Security.Cryptography.RSACryptoServiceProvider]::new()
    try {
        $pubOnly.FromXmlString($keys.PublicXml)
        $threwSign = $false
        try { $null = $pubOnly.SignData($payload, 'SHA256') } catch { $threwSign = $_.Exception.InnerException -is [System.Security.Cryptography.CryptographicException] }
        if (-not $threwSign) { throw 'Public-only key SignData should fail' }

        $encByPub = $pubOnly.Encrypt($payload, $false)
        $threwDec = $false
        try { $null = $pubOnly.Decrypt($encByPub, $false) } catch { $threwDec = $_.Exception.InnerException -is [System.Security.Cryptography.CryptographicException] }
        if (-not $threwDec) { throw 'Public-only key Decrypt should fail' }
    } finally {
        $pubOnly.Dispose()
    }

    Write-Output 'RSA sign/verify and public-private encrypt/decrypt model checks passed'
}

main
```

| 本机实测结果 | 调用约定与规则 | 本机实测结果 |
|---|---|---|
| 密钥尺寸与默认属性 | `new(2048)` 创建 2048 位 RSA 密钥；默认 `SignatureAlgorithm` 为 XML 命名空间 SHA-1 标识串、`KeyExchangeAlgorithm` 为 `'RSA-PKCS1-KeyEx'` | `KeySize` 为 `2048`，`LegalKeySizes[0]` 范围 `MinSize=384`、`MaxSize=16384`；`SignatureAlgorithm` 精确 `'http://www.w3.org/2000/09/xmldsig#rsa-sha1'`，签名/密文长度跟密钥位数直接相关（2048 位 = `256` 字节，1024 位 = `128` 字节） |
| 签名与验签的传统重载 | `SignData(byte[] data, object halg)` 传 `'SHA256'` 字符串可用；`VerifyData(byte[] data, object halg, byte[] signature)` 是**三个参数且哈希算法在第 2 位、签名在第 3 位**（跟直觉 data, sig, hash 顺序相反！） | `SignData($data, 'SHA256')` 返回 256 字节签名；`VerifyData($data, 'SHA256', $sig)` 正确返回 True、篡改数据返回 False；若误写 `VerifyData($data, $sig, 'SHA256')` 把第 2 个参数当哈希算法转换直接抛参数转换错误（找不到/转换失败报错） |
| 现代枚举重载（推荐） | `SignData(byte[], HashAlgorithmName, RSASignaturePadding)` 与 `VerifyData(byte[], byte[], HashAlgorithmName, RSASignaturePadding)`——4 参验签第 2 参数是签名；流式重载 `SignData(Stream, HashAlgorithmName, RSASignaturePadding)` 和 `VerifyData(Stream, byte[], HashAlgorithmName, RSASignaturePadding)` 同样配对 | `HashAlgorithmName::SHA256` + `RSASignaturePadding::Pkcs1` 签验往返 True 签名长 256；Stream 四参重载配 `MemoryStream` 签名 256 字节且跨实例验签 True；注意流式 `VerifyData` **没有 `(Stream, string, byte[])` 三参重载**（传三参报 `MethodException` 找不到重载） |
| `ToXmlString($includePrivate)` 与 `FromXmlString` | `$false` 只导出公钥参数（含 `<Modulus>`、`<Exponent>`，不含 `<D>`/`<P>` 私钥参数）；`$true` 导出完整私钥参数（多 `<D>`、`<P>` 等私有元素，XML 更长） | 公钥 XML 长度短于私钥 XML（2048 位公钥约 415 字符、私钥约 1679 字符），公钥不含 `<D>`/`<P>` 而私钥含 `<D>` 和 `<P>`；导出私钥 XML 导入第二个实例后跨实例验签、解密、加密全部通过 |
| `ExportParameters($bool)` 结构体导出 | 返回 `RSAParameters` 结构体，`.Modulus` 为模数字节数组（2048 位精确 256 字节）；`.D` 私钥指数仅请求私钥时非空有值 | `ExportParameters($false)` 的 `Modulus.Length` 为 `256` 且 `D` 为空/null，而 `ExportParameters($true)` 的 `D.Length` 大于 `0`（非空私钥指数） |
| `Encrypt(data, $fOAEP)` / `Decrypt(cipher, $fOAEP)` 参数含义 | 第二个布尔参数 **`$false` 表示 PKCS#1 v1.5 填充、`$true` 表示 OAEP 填充**（不是「是否加密」开关——Encrypt 本身就是加密，这个布尔是选填充模式！） | 同一 2048 密钥下 `Encrypt(..., $false)` 与 `Decrypt(..., $false)` 往返精确；`$true` OAEP 也往返精确，且 OAEP 两次加密同一明文产生**不同**密文（随机填充），PKCS1 与 OAEP 密文不同 |
| 2048 位 RSA 明文最大长度边界（溢出报异常） | PKCS1 填充最多 `k - 11` 字节（256-11=245）；OAEP（本机 .NET Framework 传统布尔重载使用 SHA-1 哈希）最多 `k - 2*20 - 2` = `214` 字节；超 1 字节即抛 `CryptographicException` | PKCS1 传 `245` 字节数组成功、`246` 字节抛内层 `CryptographicException`；OAEP 传 `214` 字节成功、`215` 字节抛内层 `CryptographicException` |
| 公钥/私钥权限边界与错误填充解密 | 只有公钥的对象可 `VerifyData` 和 `Encrypt`，不能 `SignData` 也不能 `Decrypt`；用错误填充模式解密抛异常而不是返回乱码 | 公钥对象 `SignData` 与 `Decrypt` 的 `$_.Exception.InnerException` 类型全名均为 `'System.Security.Cryptography.CryptographicException'`；PKCS1 密文用 OAEP 参数 `$true` 解密也抛内层 `CryptographicException` |

## 实战场景：在 PowerShell 脚本/内部工具间实现报文防篡改签名与小秘密加密传递时的常见陷阱

先分清「签名验签」和「加密解密」各自的用途与方向，很多人混着用导致安全模型反了：**数字签名是「发送方用私钥 `SignData` 签名，所有人拿公钥 `VerifyData` 验签」**——它保证数据没被篡改且确实来自持有私钥的一方，**内容本身不保密**（payload 原文还是公开的）；而 **RSA 公钥加密（`Encrypt`）是「任何人拿公钥加密，只有持私钥的人能 `Decrypt` 解开」**——保证内容保密但不自动证明发送者身份（谁都能用公钥加密一段东西发给你）。所以如果你要同时实现「防篡改 + 保密 + 身份确认」，标准做法是两者配合或外层包签名（先用接收方公钥加密、再用自己私钥签名，或者反过来先签名再加密），并且记住 RSA 非对称加密**只能加密很短的数据**（本机实测 2048 位密钥下 PKCS1 最多 245 字节、OAEP-SHA1 最多 214 字节，超 1 字节立刻抛 `CryptographicException`）——千万不要拿 RSA 去加密整个文件或几 KB 的 JSON！要加密大数据正确模式是「**混合加密**」：用随机对称密钥（如 AES-256-GCM）加密大文件正文，然后用 RSA 公钥只加密那把 32 字节的 AES 密钥（几 KB 根本用不上 RSA 的场景恰好 RSA 最擅长），解密端用 RSA 私钥解出 AES 密钥再解密数据。在 PowerShell 5.1 里生成随机 AES 密钥并用 AES 加密也是标准库直接支持的能力。

第二个具体代码坑是 **`RSACryptoServiceProvider` 重载参数顺序与类型转换**——本篇探针和 runner 都实际踩出了精确错误：如果你按直觉写 `$rsa.VerifyData($data, $sig, 'SHA256')`（把签名放第二参、哈希名放第三参），在 PS 5.1 里它想匹配重载时会把 `$sig` 往第二参数类型（哈希算法标识对象）里转，或者报「无法将签名值转换为 Byte」这类 `MethodArgumentConversionInvalidCastArgument` 类型转换错误——你看着报错去查密钥是不是坏了，其实只是参数顺序写反了！传统字符串重载的正确顺序是 **`SignData($data, 'SHA256')` 两参、`VerifyData($data, 'SHA256', $sig)` 三参（哈希名在中间、签名在最后）**。而更推荐直接统一用**现代枚举重载**（`HashAlgorithmName` 和 `RSASignaturePadding` 对象）：签名写 `$rsa.SignData($data, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)`，验签写 `$rsa.VerifyData($data, $sig, $hashAlg, $pad)`（4 个参数顺序 data、signature、hash、padding 跟其他现代 .NET 加密 API 命名习惯一致），并且**代码一眼能看清用的是什么哈希和填充方式**（传统 `'SHA256'` 字符串走老重载在底层默认配的是 PKCS1 签名填充，而 `SignatureAlgorithm` 默认属性显示的却还是 `rsa-sha1` 字符串——那只是对象的默认标识属性字符串，不代表你调用 `SignData(..., 'SHA256')` 时用了 SHA-1，本机用 SHA-256 签出的签名用 `'SHA512'` 去验会失败、用 `'SHA256'` 验通过）。同时流式重载也要注意：本机实测 `SignData($stream, $shaName, $pkcsPad)` 四参可用，但 `VerifyData` 流式重载同样要传 4 个参数 `VerifyData($stream, $sig, $hashAlg, $pad)`（没有 `(Stream, 'SHA256', $sig)` 三参重载，乱凑三参会抛 `MethodException` `MethodCountCouldNotFindBest`）。另外 `VerifyData` 对验签失败（内容篡改、签名被改位、消息不同）都是**返回布尔 `False` 不抛异常**（本机验证翻转签名字节或换一字节消息 `VerifyData` 均返回 False），只有参数格式错误或密钥不含私钥无法执行操作时才抛异常——脚本里用 `if (-not $rsa.VerifyData(...)) { throw 'Signature verification failed' }` 把 False 显式转成业务失败，别写 `$rsa.VerifyData(...)` 裸调用不检查结果！

第三个关于 **XML 密钥保管和 `CryptographicException` 异常链**的细节：用 `ToXmlString($true)` 导出私钥 XML 非常方便（纯文本字符串可直接存进加密配置文件或密码管理器），但要清楚**包含 `<D>`、`<P>`、`<Q>` 等私钥分量的 XML 就是完整私钥本身**——谁拿到这段字符串谁就能以你的身份签名和解密！分发出去给客户端或合作伙伴验签/加密用的 XML 必须是 **`ToXmlString($false)`（公钥 XML，不含 `<D>` 和 `<P>`）**。本机实测公钥 XML 导入的对象 `VerifyData` 和 `Encrypt` 完全正常，但拿去 `SignData` 或 `Decrypt` 会抛异常，捕获异常时注意在 PowerShell 中直接调用 .NET 方法抛出的异常外层常被包装一层（`MethodInvocationException` 或 `RuntimeException`），**真正的 `System.Security.Cryptography.CryptographicException` 在 `$_.Exception.InnerException` 里**（本机全部用 `$_.Exception.InnerException.GetType().FullName` 精确核对到这个全名——写 `try/catch` 判断加密失败原因时要像核心代码那样读内层异常或 `-is [System.Security.Cryptography.CryptographicException]` 同时检查内外层）。用完后养成调 `$rsa.Dispose()` 释放非托管密钥句柄的习惯（放在 `finally` 块里确保中途抛错也释放），比依赖 GC 终结器及时释放更安全（Windows 的 CAPI 密钥容器句柄长时间不释放还可能锁住临时密钥文件）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    $s = [string]$v
    if ($v -is [bool]) { $s = $v.ToString().ToLower() }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new(2048)
$pubOnly = $null
try {
    $pubOnly = [System.Security.Cryptography.RSACryptoServiceProvider]::new(2048)
    Add-Out 'RSA_2048_KeySize_legal_range_and_default_algorithm_names_bool' (($rsa.KeySize -eq 2048) -and ($rsa.LegalKeySizes[0].MinSize -eq 384) -and ($rsa.LegalKeySizes[0].MaxSize -eq 16384) -and ($rsa.SignatureAlgorithm -eq 'http://www.w3.org/2000/09/xmldsig#rsa-sha1') -and ($rsa.KeyExchangeAlgorithm -eq 'RSA-PKCS1-KeyEx'))

    $data = [System.Text.Encoding]::UTF8.GetBytes('devtips payload message')
    $sig = $rsa.SignData($data, 'SHA256')
    $vOk = $rsa.VerifyData($data, 'SHA256', $sig)
    $dTamper = [byte[]]$data.Clone()
    $dTamper[0] = $dTamper[0] -bxor 1
    $vBad = $rsa.VerifyData($dTamper, 'SHA256', $sig)
    Add-Out 'SignData_SHA256_signature_is_256_bytes_and_VerifyData_legacy_arg_order_true_vs_false_bool' (($sig -is [byte[]]) -and ($sig.Length -eq 256) -and $vOk -and (-not $vBad))

    $shaName = [System.Security.Cryptography.HashAlgorithmName]::SHA256
    $pkcsPad = [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    $sigMod = $rsa.SignData($data, $shaName, $pkcsPad)
    $vMod = $rsa.VerifyData($data, $sigMod, $shaName, $pkcsPad)
    Add-Out 'modern_HashAlgorithmName_and_RSASignaturePadding_Pkcs1_overload_sign_verify_roundtrip_bool' (($sigMod.Length -eq 256) -and $vMod)

    $xmlPub = $rsa.ToXmlString($false)
    $xmlPriv = $rsa.ToXmlString($true)
    Add-Out 'ToXmlString_public_vs_private_XML_includes_D_P_only_in_private_and_Modulus_in_both_bool' (($xmlPriv.Length -gt $xmlPub.Length) -and (-not $xmlPub.Contains('<D>')) -and (-not $xmlPub.Contains('<P>')) -and ($xmlPub.Contains('<Modulus>')) -and ($xmlPub.Contains('<Exponent>')) -and $xmlPriv.Contains('<D>') -and $xmlPriv.Contains('<P>'))

    $pubOnly.FromXmlString($xmlPub)
    $verPub = $pubOnly.VerifyData($data, 'SHA256', $sig)
    $pubSignInner = ''
    try { $null = $pubOnly.SignData($data, 'SHA256') } catch { $pubSignInner = $_.Exception.InnerException.GetType().FullName }
    Add-Out 'public_only_key_import_can_VerifyData_but_cannot_SignData_throws_CryptographicException_bool' ($verPub -and ($pubSignInner -eq 'System.Security.Cryptography.CryptographicException'))

    $secret = [System.Text.Encoding]::UTF8.GetBytes('top secret bytes 123')
    $encP = $pubOnly.Encrypt($secret, $false)
    $decP = $rsa.Decrypt($encP, $false)
    Add-Out 'PKCS1_encrypt_decrypt_false_roundtrip_exact_bytes_and_ciphertext_256_bytes_bool' (($encP.Length -eq 256) -and (($decP -join ',') -eq ($secret -join ',')))

    $encO1 = $pubOnly.Encrypt($secret, $true)
    $encO2 = $pubOnly.Encrypt($secret, $true)
    $decO = $rsa.Decrypt($encO1, $true)
    Add-Out 'OAEP_encrypt_decrypt_true_roundtrip_and_randomized_padding_different_ciphertexts_bool' (($decO -join ',') -eq ($secret -join ',') -and (($encO1 -join ',') -ne ($encO2 -join ',')) -and (($encO1 -join ',') -ne ($encP -join ',')))

    $pubDecInner = ''
    try { $null = $pubOnly.Decrypt($encP, $false) } catch { $pubDecInner = $_.Exception.InnerException.GetType().FullName }
    $wrongPadInner = ''
    try { $null = $rsa.Decrypt($encP, $true) } catch { $wrongPadInner = $_.Exception.InnerException.GetType().FullName }
    Add-Out 'public_only_decrypt_and_wrong_padding_decrypt_both_throw_CryptographicException_bool' (($pubDecInner -eq 'System.Security.Cryptography.CryptographicException') -and ($wrongPadInner -eq 'System.Security.Cryptography.CryptographicException'))

    $okPkcsMax = $true
    try { $null = $rsa.Encrypt((New-Object byte[] 245), $false) } catch { $okPkcsMax = $false }
    $pkcsOverThrew = $false
    try { $null = $rsa.Encrypt((New-Object byte[] 246), $false) } catch { $pkcsOverThrew = ($_.Exception.InnerException.GetType().FullName -eq 'System.Security.Cryptography.CryptographicException') }
    $okOaepMax = $true
    try { $null = $rsa.Encrypt((New-Object byte[] 214), $true) } catch { $okOaepMax = $false }
    $oaepOverThrew = $false
    try { $null = $rsa.Encrypt((New-Object byte[] 215), $true) } catch { $oaepOverThrew = ($_.Exception.InnerException.GetType().FullName -eq 'System.Security.Cryptography.CryptographicException') }
    Add-Out 'RSA2048_PKCS1_max_plaintext_245_OAEP_SHA1_max_plaintext_214_overflow_throws_CryptographicException_bool' ($okPkcsMax -and $pkcsOverThrew -and $okOaepMax -and $oaepOverThrew)
} finally {
    $rsa.Dispose()
    if ($null -ne $pubOnly) { $pubOnly.Dispose() }
}

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
RSA_2048_KeySize_legal_range_and_default_algorithm_names_bool=true
SignData_SHA256_signature_is_256_bytes_and_VerifyData_legacy_arg_order_true_vs_false_bool=true
modern_HashAlgorithmName_and_RSASignaturePadding_Pkcs1_overload_sign_verify_roundtrip_bool=true
ToXmlString_public_vs_private_XML_includes_D_P_only_in_private_and_Modulus_in_both_bool=true
public_only_key_import_can_VerifyData_but_cannot_SignData_throws_CryptographicException_bool=true
PKCS1_encrypt_decrypt_false_roundtrip_exact_bytes_and_ciphertext_256_bytes_bool=true
OAEP_encrypt_decrypt_true_roundtrip_and_randomized_padding_different_ciphertexts_bool=true
public_only_decrypt_and_wrong_padding_decrypt_both_throw_CryptographicException_bool=true
RSA2048_PKCS1_max_plaintext_245_OAEP_SHA1_max_plaintext_214_overflow_throws_CryptographicException_bool=true
```

![PowerShell RSACryptoServiceProvider 实测：SHA256 签名验签参数顺序、XML 密钥导出、PKCS1/OAEP 加密边界 终端实测输出截图](/images/ps-rsa-sign-encrypt-output.png)

基础脚本 9 行全部为 `true`（纯本地 CPU 运算，所有 RSA 实例在 `finally` 中 `Dispose`）。第 1 行核对 2048 位密钥尺寸、合法尺寸范围 384/16384 与两个默认算法标识字符串；第 2 行验证 `SignData(data,'SHA256')` 产生 256 字节签名及传统 `VerifyData(data,'SHA256',sig)` 正确 True 篡改 False；第 3 行验证 `HashAlgorithmName::SHA256` 加 `RSASignaturePadding::Pkcs1` 现代重载签验通过；第 4 行对比 XML 导出公钥无私钥参数 `<D>`/`<P>` 而私钥包含它们且 XML 更长；第 5 行验证公钥实例可验签不可签名（内层 `CryptographicException`）；第 6 行验证 PKCS1 密文 256 字节且往返字节完全相等；第 7 行验证 OAEP 往返一致且随机填充使同明文两次密文不同；第 8 行验证公钥解密与错填充解密的内层异常均为 `CryptographicException`；第 9 行精确验证 2048 位下 PKCS1 最大 245/超限 246 和 OAEP 最大 214/超限 215 的边界与异常类型。

## 常见报错与排查对照

PowerShell 中调用 `RSACryptoServiceProvider` 的常见坑，对照下表解决：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调 `VerifyData($data, $sig, "SHA256")` 报参数转换异常或找不到重载 | 传统三参 VerifyData 参数顺序是 `(data, halg, signature)`（签名在第三个参数），写成了 `(data, signature, hash)` | 改成 `$rsa.VerifyData($data, "SHA256", $sig)`，或直接统一使用现代四参枚举重载避免歧义 |
| 给 `Encrypt` 传第二个布尔参数以为 `$false` 是不加密/`$true` 是加密，其实搞反了填充模式 | `Encrypt(byte[], bool fOAEP)` 的第二参数是「是否使用 OAEP 填充」：`$false`=PKCS#1 v1.5，`$true`=OAEP | 加密方和解密方必须约定一致的布尔值（或统一用显式 `RSAEncryptionPadding` 重载命名清楚），两端都传 `$false` 或都传 `$true` |
| 对方用 PKCS1 加密的数据拿 OAEP 去解（或反过来），期望能解出原文 | 不同填充方案解码格式校验不兼容，OAEP 还会做哈希完整性校验 | 用与加密时相同的填充参数解密；跨填充尝试只会抛 `CryptographicException` |
| 加密几百字节配置或证书文件时报 `CryptographicException`（数据太长） | 2048 位 RSA 单块 PKCS1 上限 245 字节、OAEP-SHA1 上限 214 字节 | 大载荷改用 AES 对称加密正文 + RSA 公钥只加密随机 AES 密钥的混合加密模式 |
| 把 `ToXmlString($true)` 导出的 XML 发给对方验签，事后发现泄露了完整私钥 | `ToXmlString($true)` 包含 `<D>`、`<P>` 等全部私钥参数，等同于直接交出私钥 | 对外分发只传 `ToXmlString($false)` 的公钥 XML；私钥 XML 按密钥机密等级加密保存 |
| catch 里判断 `$_.Exception -is [CryptographicException]` 结果为 False 没拦住预期错误 | PowerShell 调用 .NET 方法抛异常时外层包装了 `MethodInvocationException` 等宿主异常，内层才是 CryptographicException | 检查 `$_.Exception.InnerException`（或用 `-is` 同时判断内层异常类型，如核心代码中的写法） |

## 进阶实测：跨实例私钥导入互操作、签名翻转验证为 False、SHA512 签名长度、结构体导出与流式重载

进阶脚本 6 项检查全部为 `true`，覆盖密钥导出导入互操作与多组重载边界细节。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    $s = [string]$v
    if ($v -is [bool]) { $s = $v.ToString().ToLower() }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new(2048)
$rsaB = $null
try {
    $rsaB = [System.Security.Cryptography.RSACryptoServiceProvider]::new(2048)
    $xmlPriv = $rsa.ToXmlString($true)
    $rsaB.FromXmlString($xmlPriv)

    $msg = [System.Text.Encoding]::UTF8.GetBytes('cross-instance payload')
    $sigA = $rsa.SignData($msg, 'SHA256')
    $verB = $rsaB.VerifyData($msg, 'SHA256', $sigA)
    $encByB = $rsaB.Encrypt($msg, $false)
    $decByA = $rsa.Decrypt($encByB, $false)
    Add-Out 'private_XML_key_export_import_into_second_instance_cross_sign_verify_and_encrypt_decrypt_bool' ($verB -and (($decByA -join ',') -eq ($msg -join ',')))

    $sigFlip = [byte[]]$sigA.Clone()
    $sigFlip[10] = $sigFlip[10] -bxor 0xFF
    $verSigFlip = $rsa.VerifyData($msg, 'SHA256', $sigFlip)
    $msg2 = [System.Text.Encoding]::UTF8.GetBytes('cross-instance payloae')
    $verOtherMsg = $rsa.VerifyData($msg2, 'SHA256', $sigA)
    Add-Out 'tampered_signature_bytes_or_different_message_returns_False_from_VerifyData_bool' ((-not $verSigFlip) -and (-not $verOtherMsg))

    $sig512 = $rsa.SignData($msg, 'SHA512')
    $ver512 = $rsaB.VerifyData($msg, 'SHA512', $sig512)
    Add-Out 'SHA512_sign_still_256_byte_signature_for_2048bit_key_and_cross_verifies_bool' (($sig512.Length -eq 256) -and $ver512)

    $parPub = $rsa.ExportParameters($false)
    $parPriv = $rsa.ExportParameters($true)
    Add-Out 'ExportParameters_Modulus_256_bytes_D_present_only_when_private_requested_bool' (($parPub.Modulus.Length -eq 256) -and ($null -ne $parPub.D -and $parPub.D.Length -eq 0 -or $null -eq $parPub.D) -and ($parPriv.Modulus.Length -eq 256) -and ($parPriv.D.Length -gt 0))

    $shaName = [System.Security.Cryptography.HashAlgorithmName]::SHA256
    $pkcsPad = [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    $msIn = [System.IO.MemoryStream]::new($msg)
    $sigStream = $rsa.SignData($msIn, $shaName, $pkcsPad)
    $msIn.Dispose()
    $msVer = [System.IO.MemoryStream]::new($msg)
    $verStream = $rsaB.VerifyData($msVer, $sigStream, $shaName, $pkcsPad)
    $msVer.Dispose()
    Add-Out 'SignData_and_VerifyData_Stream_input_overloads_produce_and_verify_signature_bool' (($sigStream.Length -eq 256) -and $verStream)

    $p256Key = [System.Security.Cryptography.RSACryptoServiceProvider]::new(1024)
    try {
        $smallSig = $p256Key.SignData($msg, 'SHA256')
        Add-Out '1024bit_RSA_key_produces_128_byte_signature_length_matching_keysize_bytes_bool' (($p256Key.KeySize -eq 1024) -and ($smallSig.Length -eq 128))
    } finally {
        $p256Key.Dispose()
    }
} finally {
    $rsa.Dispose()
    if ($null -ne $rsaB) { $rsaB.Dispose() }
}

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
private_XML_key_export_import_into_second_instance_cross_sign_verify_and_encrypt_decrypt_bool=true
tampered_signature_bytes_or_different_message_returns_False_from_VerifyData_bool=true
SHA512_sign_still_256_byte_signature_for_2048bit_key_and_cross_verifies_bool=true
ExportParameters_Modulus_256_bytes_D_present_only_when_private_requested_bool=true
SignData_and_VerifyData_Stream_input_overloads_produce_and_verify_signature_bool=true
1024bit_RSA_key_produces_128_byte_signature_length_matching_keysize_bytes_bool=true
```

`private_XML_key_export_import_into_second_instance_cross_sign_verify_and_encrypt_decrypt_bool=true` 把 A 实例私钥 XML 导入全新 B 实例后验证 A 签名 B 能验通过、B 用公钥参数加密的密文 A 用私钥能精确解回原字节；`tampered_signature_bytes_or_different_message_returns_False_from_VerifyData_bool=true` 验证把签名数组第 10 字节异或 `0xFF` 或把消息最后一字节改动后 `VerifyData` 都返回 `False`（布尔 False 而非抛异常）；`SHA512_sign_still_256_byte_signature_for_2048bit_key_and_cross_verifies_bool=true` 确认换 `'SHA512'` 哈希算法签名仍是 256 字节（签名长度由 RSA 模数长度决定而非哈希输出长度）且跨实例验签通过；`ExportParameters_Modulus_256_bytes_D_present_only_when_private_requested_bool=true` 核对 `ExportParameters` 导出的 `Modulus` 精确 256 字节、公钥结构体 `D` 为空/零长度而私钥 `D` 非空。`SignData_and_VerifyData_Stream_input_overloads_produce_and_verify_signature_bool=true` 使用流式重载（四参带 HashAlgorithmName 和 Pkcs1 padding）对 `MemoryStream` 输入签名 256 字节并在独立验证流上跨实例验签 True；`1024bit_RSA_key_produces_128_byte_signature_length_matching_keysize_bytes_bool=true` 额外创建 1024 位密钥验证签名长度严格等于密钥字节长度（1024/8 = 128 字节）。

## 注意事项与适用边界

- `RSACryptoServiceProvider` 的布尔 `Encrypt/Decrypt` 重载中 `$true`（OAEP）在 .NET Framework 经典 CAPI 下使用的是 **OAEP-SHA1**（不是 OAEP-SHA256）——如果对方系统是 Java/OpenSSL 默认配置成 OAEP-SHA256，跨语言互通要显式确认 OAEP 哈希算法一致，或在支持的平台上用 `RSAEncryptionPadding` 明确指定 `OaepSHA256` 重载。
- 2048 位 RSA 目前仍是普遍可接受的最低安全基线；1024 位 RSA 已不推荐用于高安全场景（本机测试 1024 位只是为了展示签名长度随密钥字节长度变化的纯算术规律），新系统建议直接使用 2048 位或更高。
- PKCS#1 v1.5 加密存在历史上的 Bleichenbacher 填充预言机攻击风险——新设计加密场景优先选 OAEP（本机布尔 `$true` 或现代 OAEP padding），并且解密失败对外返回统一模糊错误不要区分「填充错误」和「其他解密错误」细节。
- PowerShell 5.1 的 `RSACryptoServiceProvider` 属于 .NET Framework CAPI 包装类；若在 PowerShell 7（跨平台 .NET 8）上跑，`RSACryptoServiceProvider` 在 Linux/macOS 支持受限——跨平台 PS 7 脚本可改用抽象基类 `[System.Security.Cryptography.RSA]::Create()` 获取对应平台的实现再调用通用方法。
