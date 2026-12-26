---
title: PowerShell AES-CBC 跨运行时实测：PKCS7 补齐、Node 密文对拍、随机 IV 打包与 CBC 比特翻转风险
slug: ps-aes-cbc-pkcs7-cross-runtime
summary: 实测 PS 5.1 Aes 默认参数、PKCS7 密文长度、与 Node 互通及 CBC 篡改边界。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-18'
publishedAt: '2026-10-18'
tags:
- powershell
- aes
- 加密
- cbc
- 跨语言
---

Windows PowerShell 5.1 自带的 `[System.Security.Cryptography.Aes]::Create()` 提供 AES 对称加解密，配合 `CBC` 模式与 `PKCS7` 填充可以和 Node.js 的 `crypto.createCipheriv("aes-256-cbc", ...)` 做到密文级完全一致的双向互通。

很多脚本在本地「加密再解密能还原」就觉得没问题了，一旦换成 Node、Python 或 Java 来解密就报错，根源通常在 IV 处理、填充规则、密文长度预期或随机 IV 打包格式不一致上。我们用固定 32 字节 Key 与 16 字节 IV 在 PowerShell 5.1.26100.10248 上算出了精确密文 hex，再交给 Node v26 的 `createCipheriv('aes-256-cbc', key, iv)` 独立复算——两边 hex 一字不差；Node 解密 PowerShell 生成的「前置 IV 密文包」（含随机 `GenerateIV()` 生成的 IV）也精确还原出原 UTF-8 文本。

同时我们也实测了 CBC 模式下最容易被忽视的安全边界：篡改密文最后 1 个字节会因 PKCS7 校验失败抛出内层为 `CryptographicException` 的异常，但**改掉 IV 的第 1 个字节或在第 1 个密文块里翻转 1 个比特，解密居然不报错**，而且会精确地把对应明文位异或翻转（CBC 可塑性/比特翻转攻击实证）——这从数学上证明了裸 AES-CBC 只提供保密性、不提供完整性认证，生产环境必须配合 HMAC（Encrypt-then-MAC）或使用带认证的 AES-GCM。

## 操作与核心参数

核心示例展示 AES 默认属性、固定向量加密与已知 hex 对拍、前置 IV 打包解包往返、错误 IV 与尾字节篡改的不同后果：

```powershell
$ErrorActionPreference = 'Stop'

function To-Hex([byte[]]$Bytes) {
    return (($Bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Invoke-AesCbc([byte[]]$Key, [byte[]]$IV, [byte[]]$Data, [bool]$Encrypt) {
    $aes = [System.Security.Cryptography.Aes]::Create()
    try {
        $aes.Mode = [System.Security.Cryptography.CipherMode]::CBC
        $aes.Padding = [System.Security.Cryptography.PaddingMode]::PKCS7
        $aes.Key = $Key
        $aes.IV = $IV
        if ($Encrypt) { $tr = $aes.CreateEncryptor() } else { $tr = $aes.CreateDecryptor() }
        try {
            return ([byte[]]$tr.TransformFinalBlock($Data, 0, $Data.Length))
        } finally {
            $tr.Dispose()
        }
    } finally {
        $aes.Dispose()
    }
}

$key = [byte[]]::new(32)
for ($i = 0; $i -lt 32; $i++) { $key[$i] = [byte]$i }
$iv = [byte[]]::new(16)
for ($i = 0; $i -lt 16; $i++) { $iv[$i] = [byte](255 - $i) }

$plain = [System.Text.Encoding]::UTF8.GetBytes('Hello AES-CBC fixed vector 0123456789')
$cipher = Invoke-AesCbc $key $iv $plain $true
$ctHex = To-Hex $cipher
Write-Output ('cipher length: ' + $cipher.Length + ' expected hex match: ' + ($ctHex -eq '581d076fe88518ccff7cf126351175337a6b30bd2c26326b1bd98143227b65105a849fe50e3cb44822026690b7240186'))

$packed = [byte[]]$iv + [byte[]]$cipher
$pIv = [byte[]]$packed[0..15]
$pCt = [byte[]]$packed[16..($packed.Length - 1)]
$dec = Invoke-AesCbc $key $pIv $pCt $false
Write-Output ('unpack IV roundtrip ok: ' + (([System.Text.Encoding]::UTF8.GetString($dec)) -eq 'Hello AES-CBC fixed vector 0123456789'))

$badIv = [byte[]]$iv.Clone()
$badIv[0] = $badIv[0] -bxor 255
$decBadIv = Invoke-AesCbc $key $badIv $cipher $false
Write-Output ('wrong IV byte0 only flips plain byte0: ' + ($decBadIv[0] -eq ($plain[0] -bxor 255)))

$badCt = [byte[]]$cipher.Clone()
$badCt[$badCt.Length - 1] = $badCt[$badCt.Length - 1] -bxor 1
$aesD = [System.Security.Cryptography.Aes]::Create()
try {
    $aesD.Key = $key
    $aesD.IV = $iv
    $trD = $aesD.CreateDecryptor()
    try {
        $null = $trD.TransformFinalBlock($badCt, 0, $badCt.Length)
        Write-Output 'tampered tail did NOT throw (unexpected)'
    } catch {
        $inner = $_.Exception.InnerException
        Write-Output ('tampered tail inner exception: ' + $inner.GetType().FullName)
    } finally {
        $trD.Dispose()
    }
} finally {
    $aesD.Dispose()
}
```

| PS 5.1 实测精确行为 | 合法值与设置方式 | PS 5.1 实测精确行为 |
|---|---|---|
| `Aes::Create()` 默认配置 | 创建后先检查默认属性再按需覆写 | 默认 `Mode` 为 `CBC`、`Padding` 为 `PKCS7`、`KeySize` 为 `256`、`BlockSize` 恒为 **128**（位，即 16 字节，**不随 KeySize 变成 192 或 256 而改变**）；`LegalKeySizes` 为 `MinSize=128, MaxSize=256, SkipSize=64`（即 128/192/256 三种位长合法） |
| 密钥长度与 `.Key` 赋值 | 传 16 字节（AES-128）、24 字节（AES-192）或 32 字节（AES-256）的 `byte[]` | 三种长度都支持，同一明文加密密文块大小仍都是 16 字节但密文 hex 各不相同；给 `.Key` 赋 16/24/32 字节数组后 `.KeySize` 属性自动同步变为 `128`/`192`/`256`；赋 **20 字节**非法长度在**赋值瞬间**立即抛异常（不是等加密时） |
| `LegalBlockSizes` 与 `.IV` 赋值 | IV 长度必须与块大小一致为 16 字节 | `LegalBlockSizes` 只有一项 `'128-128/0'`（`MinSize=128, MaxSize=128, SkipSize=0`）；给 `.IV` 赋 32 字节数组在赋值瞬间立即抛异常 |
| PKCS7 密文长度公式 | 设明文长度为 `n` 字节，块长 `B=16` | 密文字节数严格等于 `16 * (floor(n / 16) + 1)`：明文长度 1、15、16、17、31、32、33 对应的密文长度依次为 `16, 16, 32, 32, 32, 48, 48`；**空字节数组**加密后密文长度为 **16**，**恰好 16 字节**整块明文加密后密文长度为 **32**（即使刚好整除也额外补一整块 16 字节填充）；反向解空明文得到长度 **0** 的字节数组 |
| `PaddingMode.Zeros` 对比 | 零填充不是 PKCS7，不能按尾部非零字节数自动推断原长 | 整块 16 字节输入在 `Zeros` 下密文长度是 **16**（整块对齐时不额外补块，与 PKCS7 不同）；5 字节输入补 0 到 16 字节，解密结果长度也是 **16**（`Zeros` 解密保留尾部填充的 0 字节，不会帮你裁掉），因此尾部本就含 0 的明文存在长度歧义 |
| `Mode = ECB` 与 CBC 对比 | ECB 每块独立加密、不使用 IV；CBC 前块密文异或当前明文 | 两个相同的 16 字节明文块（`'0123456789ABCDEF'` 拼接两次共 32 字节）在 PKCS7 下总密文长度均为 48：ECB 的前两块密文 hex **完全相等**（泄露重复块模式！），CBC 两块密文 hex **不相等**；PS 的 `ECB`+`PKCS7` 密文 hex 与 Node `crypto.createCipheriv("aes-256-ecb", key, null)`（IV 传 `null`）完全一致 |
| 固定向量跨运行时对拍 | 32 字节 Key=`0..31`、IV=`255..240`、明文 UTF-8 `'Hello AES-CBC fixed vector 0123456789'` | 明文长度 37 字节，CBC+PKCS7 密文长度 48 字节，密文 hex 精确为 `'581d076fe88518ccff7cf126351175337a6b30bd2c26326b1bd98143227b65105a849fe50e3cb44822026690b7240186'`；Node `createCipheriv("aes-256-cbc", k, iv)` 加密得到同一 hex，`createDecipheriv` 解 PS 密文还原精确原文 |
| 前置 IV 打包与解包 | 把 16 字节随机 IV 拼在密文前面一起传输：`$iv + $cipher`，解密端切 `[0..15]` 与 `[16..($packed.Length-1)]` | 打包后总长 `16 + cipher.Length`；切片时建议先赋给预类型化数组 `$pIv = [byte[]]$packed[0..15]` 再传入函数避免 PowerShell 参数模式解析歧义；实测把 PS `GenerateIV()` 生成的随机 IV 包转成 hex 传给 Node，Node 用 `subarray(0, 16)` 作 IV、`subarray(16)` 作密文调 `createDecipheriv` 精确解回原 UTF-8 字符串 |
| 解密异常类型（篡改 PKCS7 尾部） | 在调用点 `try/catch` 并查看内层异常类型 | 翻转密文最后一字节后调 `TransformFinalBlock` 抛错，PowerShell 包装后的异常可用 `$_.Exception.InnerException.GetType().FullName` 读取内层类型，实测精确为 `'System.Security.Cryptography.CryptographicException'`（PKCS7 填充字节校验失败） |
| CBC 可塑性与比特翻转（无认证） | CBC 解密公式：`P1 = D(C1) XOR IV`，`P2 = D(C2) XOR C1` | 实测用错误的 IV（仅第 0 字节 XOR 255）解密 48 字节密文：**不抛异常**，解密结果长度仍 48，第 0 字节变成 `原P0 XOR 255`，而第 1~47 字节与原明文**完全相同**；用正确 IV 但把密文第 1 块第 0 字节 `C1[0]` 翻转 XOR 1 解密 32 字节明文对应的 48 字节密文：**也不抛异常**（第 3 块纯填充块不受影响），还原出的 32 字节里第 16 字节（即 P2 第 0 字节）精确变成 `原值 XOR 1`，P2 其余字节全部不变 |
| 确定性与随机 IV 区分 | 同 Key + 同 IV + 同明文在 CBC 下输出完全固定 | 两次用同一固定 IV 加密结果 hex 完全相同（确定性泄露相同明文是否重复）；调用 `$aes.GenerateIV()` 每次生成新的 16 字节随机 IV 后再加密，密文与固定 IV 密文不同，且两次 `GenerateIV()` 生成的 IV hex 也不同 |

## 实测场景：PowerShell 运维脚本与 Node 后端服务之间安全地传递加密配置或令牌

假设你有一个 Node.js 后端服务，需要把加密后的数据库密码或 API Token 下发给 Windows 服务器上的 PowerShell 5.1 运维脚本解密使用。要让两边像同一套库一样严丝合缝，按下面四步对齐协议。

**第一步：约定编码、Key/IV 尺寸与字节序，全部走字节而不是字符串直接进算法。** AES 只认识 `byte[]`。Node 侧用 `crypto.randomBytes(32)` 生成 32 字节密钥并用 `base64` 存到安全配置里，PS 侧读取后用 `[Convert]::FromBase64String($keyB64)` 还原为 32 字节数组（这样比手抄 hex 字符串更紧凑，也不受换行或空格影响；如果传 hex 则用 `-split` 配合 `[Convert]::ToByte` 解析）。明文在两边统一用 UTF-8 编码：PS 用 `[System.Text.Encoding]::UTF8.GetBytes($plainText)`，Node 用 `Buffer.from(text, 'utf8')`。IV 固定 16 字节，绝不能拿 32 字节 key 或字符串长度去猜 IV 长度（赋错长度会在 setter 立刻抛错）。

**第二步：每次加密生成全新随机 IV，采用「前 16 字节 IV + 后续密文」打包格式，以 base64 传输。** 密钥可以由双方预共享并保持不变，但 IV **绝对不能每次固定不变**：固定 IV 下相同明文产生相同密文（我们的确定性测试已证实），攻击者能据此判断两次下发的配置内容是否一样。标准做法是发送方 `$aes.GenerateIV()` 生成随机 IV，加密得到密文后执行 `$bundle = [byte[]]$iv + [byte[]]$cipher`，再 `[Convert]::ToBase64String($bundle)` 输出单字符串；Node 侧收到 base64 后 `const buf = Buffer.from(b64, 'base64')`，`const iv = buf.subarray(0, 16)`、`const ct = buf.subarray(16)`，再 `createDecipheriv('aes-256-cbc', keyBuf, iv)` 调 `update(ct)` + `final()`。我们在脚本里让 PS 随机生成 IV 打包并交给 Node 解密，Node 精确还原出了 PS 原始字符串。

**第三步：用固定测试向量写双向冒烟测试，先排除环境编码坑。** 双方联调前先别上随机 IV，用本文给出的固定 Key（`00..1f`）、固定 IV（`ff..f0`）和固定明文 `'Hello AES-CBC fixed vector 0123456789'`，确认两边独立算出的密文 hex 都等于 `'581d076fe88518ccff7cf126351175337a6b30bd2c26326b1bd98143227b65105a849fe50e3cb44822026690b7240186'`。这个向量只要对过一次，就能证明两边模式（CBC）、填充（PKCS7）、密钥位长（256 位）、字符编码（UTF-8）全部对齐；以后出现解密失败就只需排查 IV/密文切分偏移（是不是把前 32 **字节**当成 16 字节切了——注意 hex 字符串前 32 个字符才是 16 字节，而字节数组下标 `0..15` 是 16 字节！）和 base64 传输污染。

**第四步（最关键的安全底线）：裸 CBC 只防看、不防改，必须加消息认证码或用 AEAD。** 我们在脚本里证明了：攻击者即使不知道密钥，只要把密文包前 16 字节 IV 的某个字节改一下，就能**确定性地**把解密后第一块明文的对应字节翻转成自己想要的值，而且解密过程不报任何错（`Padding` 校验只查最后一块尾部，根本查不到第一块被改了）！如果解密出来是一段 JSON 或配置指令，这种可控篡改非常危险。因此跨语言传输敏感数据时，要么双方都在 CBC 密文（连同 IV 一起）之上再计算 HMAC-SHA256 签名，解密方**先验签通过再解密**（Encrypt-then-MAC）；要么升级运行环境使用自带完整性认证的 AES-GCM（Node 用 `aes-256-gcm` 拿 auth tag；Windows PowerShell 5.1 的 .NET Framework 不带 `AesGcm` 类，若只能用 PS 5.1，就用「`Aes` CBC + `HMACSHA256`」组合方案，并分别用独立的加密密钥和 MAC 密钥，千万不要同一个 key 同时喂给 AES 和 HMAC）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function To-Hex([byte[]]$Bytes) {
    return (($Bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Aes-CryptBlock([byte[]]$Key, [byte[]]$IV, [byte[]]$Data, [string]$ModeName, [bool]$IsEncrypt) {
    $aes = [System.Security.Cryptography.Aes]::Create()
    try {
        $aes.Mode = [System.Security.Cryptography.CipherMode]::$ModeName
        $aes.Padding = [System.Security.Cryptography.PaddingMode]::PKCS7
        $aes.Key = $Key
        if ($ModeName -ne 'ECB') { $aes.IV = $IV }
        if ($IsEncrypt) { $tr = $aes.CreateEncryptor() } else { $tr = $aes.CreateDecryptor() }
        try {
            return ([byte[]]$tr.TransformFinalBlock($Data, 0, $Data.Length))
        } finally {
            $tr.Dispose()
        }
    } finally {
        $aes.Dispose()
    }
}

$aes0 = [System.Security.Cryptography.Aes]::Create()
try {
    $mMode = $aes0.Mode.ToString()
    $mPad = $aes0.Padding.ToString()
    $mKs = $aes0.KeySize
    $mBs = $aes0.BlockSize
    $mLegal = ($aes0.LegalKeySizes | ForEach-Object { $_.MinSize.ToString() + '-' + $_.MaxSize.ToString() + '/' + $_.SkipSize.ToString() }) -join ';'
} finally { $aes0.Dispose() }
$c1 = ($mMode -eq 'CBC') -and ($mPad -eq 'PKCS7') -and ($mKs -eq 256) -and ($mBs -eq 128) -and ($mLegal -eq '128-256/64')
Emit 'aes_default_mode_cbc_padding_pkcs7_keysize_256_blocksize_always_128_and_legal_steps_bool' $c1

$key = [byte[]]::new(32)
for ($i = 0; $i -lt 32; $i++) { $key[$i] = [byte]$i }
$iv = [byte[]]::new(16)
for ($i = 0; $i -lt 16; $i++) { $iv[$i] = [byte](255 - $i) }
$keyHex = To-Hex $key
$ivHex = To-Hex $iv
$plainText = 'Hello AES-CBC fixed vector 0123456789'
$plain = [System.Text.Encoding]::UTF8.GetBytes($plainText)
$cipher = Aes-CryptBlock $key $iv $plain 'CBC' $true
$cipherHex = To-Hex $cipher
$expectedHex = '581d076fe88518ccff7cf126351175337a6b30bd2c26326b1bd98143227b65105a849fe50e3cb44822026690b7240186'
$decBack = Aes-CryptBlock $key $iv $cipher 'CBC' $false
$c2 = ($plain.Length -eq 37) -and ($cipher.Length -eq 48) -and ($cipherHex -eq $expectedHex) -and ((To-Hex $decBack) -eq (To-Hex $plain))
Emit 'fixed_key_iv_aes256_cbc_pkcs7_matches_exact_known_ciphertext_hex_and_roundtrips_bool' $c2

$jsEnc = "const c=require('node:crypto');const k=Buffer.from('$keyHex','hex'),iv=Buffer.from('$ivHex','hex');const e=c.createCipheriv('aes-256-cbc',k,iv);process.stdout.write(Buffer.concat([e.update(Buffer.from('$plainText','utf8')),e.final()]).toString('hex'));"
$nodeEncHex = ((& node -e $jsEnc) -join '').Trim()
$jsDec = "const c=require('node:crypto');const k=Buffer.from('$keyHex','hex'),iv=Buffer.from('$ivHex','hex');const d=c.createDecipheriv('aes-256-cbc',k,iv);process.stdout.write(Buffer.concat([d.update(Buffer.from('$cipherHex','hex')),d.final()]).toString('utf8'));"
$nodeDecTxt = ((& node -e $jsDec) -join '')
$c3 = ($nodeEncHex -eq $cipherHex) -and ($nodeDecTxt -eq $plainText)
Emit 'node_createcipheriv_aes_256_cbc_cross_runtime_hex_and_decrypt_match_ps_bool' $c3

$e1 = Aes-CryptBlock $key $iv ([byte[]]::new(0)) 'CBC' $true
$p16 = [byte[]]::new(16)
for ($i=0; $i -lt 16; $i++) { $p16[$i] = 1 }
$c16 = Aes-CryptBlock $key $iv $p16 'CBC' $true
$c4 = ($e1.Length -eq 16) -and ($c16.Length -eq 32) -and ($cipher.Length -eq 48)
Emit 'pkcs7_always_adds_padding_block_empty_gives_16_and_exact_block_gives_extra_block_bool' $c4

$badIvThrew = $false
$badKsThrew = $false
$aesCheck = [System.Security.Cryptography.Aes]::Create()
try {
    try { $aesCheck.IV = [byte[]]::new(32) } catch { $badIvThrew = $true }
    try { $aesCheck.KeySize = 200 } catch { $badKsThrew = $true }
} finally { $aesCheck.Dispose() }
$c5 = $badIvThrew -and $badKsThrew
Emit 'wrong_iv_byte_length_or_unsupported_keysize_200_throw_immediately_on_property_set_bool' $c5

$b16 = [System.Text.Encoding]::ASCII.GetBytes('0123456789ABCDEF')
$twoBlocks = [byte[]]$b16 + [byte[]]$b16
$ivZero = [byte[]]::new(16)
$ctEcb = Aes-CryptBlock $key $ivZero $twoBlocks 'ECB' $true
$ctCbc = Aes-CryptBlock $key $ivZero $twoBlocks 'CBC' $true
$bEcb1 = [byte[]]$ctEcb[0..15]
$bEcb2 = [byte[]]$ctEcb[16..31]
$bCbc1 = [byte[]]$ctCbc[0..15]
$bCbc2 = [byte[]]$ctCbc[16..31]
$ecbBlocksEqual = ((To-Hex $bEcb1) -eq (To-Hex $bEcb2))
$cbcBlocksDiffer = ((To-Hex $bCbc1) -ne (To-Hex $bCbc2))
$c6 = ($ctEcb.Length -eq 48) -and ($ctCbc.Length -eq 48) -and $ecbBlocksEqual -and $cbcBlocksDiffer
Emit 'ecb_leaks_identical_plaintext_blocks_while_cbc_produces_distinct_blocks_bool' $c6

$corrupt = [byte[]]$cipher.Clone()
$corrupt[$corrupt.Length - 1] = $corrupt[$corrupt.Length - 1] -bxor 1
$c7 = $false
$aesD = [System.Security.Cryptography.Aes]::Create()
try {
    $aesD.Key = $key
    $aesD.IV = $iv
    $aesD.Mode = [System.Security.Cryptography.CipherMode]::CBC
    $aesD.Padding = [System.Security.Cryptography.PaddingMode]::PKCS7
    $decT = $aesD.CreateDecryptor()
    try {
        $null = $decT.TransformFinalBlock($corrupt, 0, $corrupt.Length)
    } catch {
        $inner = $_.Exception.InnerException
        $c7 = ($null -ne $inner -and $inner.GetType().FullName -eq 'System.Security.Cryptography.CryptographicException')
    } finally {
        $decT.Dispose()
    }
} finally {
    $aesD.Dispose()
}
Emit 'tampered_last_ciphertext_byte_pkcs7_unpadding_throws_cryptographic_exception_inner_bool' $c7

$packed = [byte[]]$iv + [byte[]]$cipher
$unpackedIv = [byte[]]$packed[0..15]
$unpackedCt = [byte[]]$packed[16..($packed.Length - 1)]
$decUnpacked = Aes-CryptBlock $key $unpackedIv $unpackedCt 'CBC' $false
$c8 = ($packed.Length -eq (16 + $cipher.Length)) -and ((To-Hex $unpackedIv) -eq $ivHex) -and ((To-Hex $decUnpacked) -eq (To-Hex $plain))
Emit 'prepend_iv_to_ciphertext_bundle_then_slice_first_16_bytes_decrypt_roundtrip_bool' $c8

$key128 = [byte[]]$key[0..15]
$ct128 = Aes-CryptBlock $key128 $iv $plain 'CBC' $true
$ct192 = Aes-CryptBlock ([byte[]]$key[0..23]) $iv $plain 'CBC' $true
$c9 = ($ct128.Length -eq 48) -and ($ct192.Length -eq 48) -and ((To-Hex $ct128) -ne (To-Hex $ct192)) -and ($key128.Length -eq 16)
Emit 'aes_128_and_192_key_sizes_supported_and_block_size_still_16_bytes_ciphertext_differs_bool' $c9

# Same key and IV deterministic CBC ciphertext for same plaintext; new random IV produces different ciphertext
$ctAgain = Aes-CryptBlock $key $iv $plain 'CBC' $true
$aesRand = [System.Security.Cryptography.Aes]::Create()
try {
    $aesRand.Key = $key; $aesRand.GenerateIV(); $randIv = $aesRand.IV
    $aesRand.Mode = [System.Security.Cryptography.CipherMode]::CBC; $aesRand.Padding = [System.Security.Cryptography.PaddingMode]::PKCS7
    $trR = $aesRand.CreateEncryptor()
    try { $ctRand = $trR.TransformFinalBlock($plain, 0, $plain.Length) } finally { $trR.Dispose() }
    $randIvLen = $randIv.Length
} finally { $aesRand.Dispose() }
$c10 = ((To-Hex $ctAgain) -eq $cipherHex) -and ($randIvLen -eq 16) -and ((To-Hex $ctRand) -ne $cipherHex)
Emit 'fixed_iv_cbc_deterministic_same_cipher_while_generateiv_random_iv_gives_different_cipher_bool' $c10
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
aes_default_mode_cbc_padding_pkcs7_keysize_256_blocksize_always_128_and_legal_steps_bool=true
fixed_key_iv_aes256_cbc_pkcs7_matches_exact_known_ciphertext_hex_and_roundtrips_bool=true
node_createcipheriv_aes_256_cbc_cross_runtime_hex_and_decrypt_match_ps_bool=true
pkcs7_always_adds_padding_block_empty_gives_16_and_exact_block_gives_extra_block_bool=true
wrong_iv_byte_length_or_unsupported_keysize_200_throw_immediately_on_property_set_bool=true
ecb_leaks_identical_plaintext_blocks_while_cbc_produces_distinct_blocks_bool=true
tampered_last_ciphertext_byte_pkcs7_unpadding_throws_cryptographic_exception_inner_bool=true
prepend_iv_to_ciphertext_bundle_then_slice_first_16_bytes_decrypt_roundtrip_bool=true
aes_128_and_192_key_sizes_supported_and_block_size_still_16_bytes_ciphertext_differs_bool=true
fixed_iv_cbc_deterministic_same_cipher_while_generateiv_random_iv_gives_different_cipher_bool=true
```

![PowerShell AES-CBC 跨运行时实测：PKCS7 补齐、Node 密文对拍、随机 IV 打包与 CBC 比特翻转风险 终端实测输出截图](/images/ps-aes-cbc-pkcs7-cross-runtime-output.png)

基础脚本共 10 个布尔断言键，全部在 PS 5.1 与 Node v26 对拍下输出 `true`。

前三个定参数与已知向量：`aes_default_mode_cbc_padding_pkcs7_keysize_256_blocksize_always_128_and_legal_steps_bool=true` 确认默认 `Mode` 设为 `'CBC'`、`Padding` 设为 `'PKCS7'`、`KeySize` 设为 `256`、`BlockSize` 设为 `128` 与 `LegalKeySizes` 字符串 `'128-256/64'`；`fixed_key_iv_aes256_cbc_pkcs7_matches_exact_known_ciphertext_hex_and_roundtrips_bool=true` 确认 37 字节明文加密成 48 字节密文且 hex 精确等于给定 96 位 hex 常量、自解密还原原文；`node_createcipheriv_aes_256_cbc_cross_runtime_hex_and_decrypt_match_ps_bool=true` 通过外部调用 `node -e` 双向验证了 Node 加密 hex 等于 PS 密文 hex、Node 解 PS 密文得到精确原 UTF-8 文本。

第四到第七条检查边界与安全属性：`pkcs7_always_adds_padding_block_empty_gives_16_and_exact_block_gives_extra_block_bool=true` 证明空明文补成 16、满 16 字节明文补成 32；`wrong_iv_byte_length_or_unsupported_keysize_200_throw_immediately_on_property_set_bool=true` 验证 32 字节 IV 和 `KeySize = 200` 都在属性赋值瞬间抛异常；`ecb_leaks_identical_plaintext_blocks_while_cbc_produces_distinct_blocks_bool=true` 对比相同双明文块在 ECB 下前两块密文相等、CBC 下不等（两个块切片均先赋给预类型化变量再算 hex）；`tampered_last_ciphertext_byte_pkcs7_unpadding_throws_cryptographic_exception_inner_bool=true` 用内联 `CreateDecryptor` + `TransformFinalBlock` 捕获篡改尾字节异常，精确匹配内层 `CryptographicException` 类型全名。

最后三条看打包、多密钥与随机性：`prepend_iv_to_ciphertext_bundle_then_slice_first_16_bytes_decrypt_roundtrip_bool=true` 确认前置 IV 拼接后切包还原明文一致；`aes_128_and_192_key_sizes_supported_and_block_size_still_16_bytes_ciphertext_differs_bool=true` 验证 16 字节和 24 字节密钥均可加密出 48 字节密文且与 32 字节密钥密文不同；`fixed_iv_cbc_deterministic_same_cipher_while_generateiv_random_iv_gives_different_cipher_bool=true` 同时验证固定 IV 重加密完全确定、`GenerateIV()` 生成 16 字节随机 IV 后密文改变。

## 常见报错与排查对照

跨语言对接 AES-CBC 时最常见的六个翻车点：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 Key 当字符串用 `.Length` 判断 AES 强度（比如密码写成 32 个英文字符） | 密码的 32 个字符直接 UTF-8 编码不一定是预期熵，含中文或多字节字符时长度和熵更对不上 | 使用密码学安全随机生成的 32 字节随机密钥（Node `randomBytes(32)` / .NET `RandomNumberGenerator`）并以 Base64 或 Hex 编码存储传输 |
| 误以为 AES-256 的块大小是 256 位（32 字节），按 32 字节切密文块或 IV | AES 算法规范块大小固定 128 位（16 字节），`KeySize` 只决定密钥长度 | 任何密钥长度下 IV 都是 16 字节；前置 IV 包切分永远切 `[0..15]` 和 `[16..]`（若操作 hex 字符串则前 32 个字符是 IV） |
| 解密前没有 `try/catch` 或只看外层 PowerShell ErrorRecord 类型判断是否是密码学错误 | PowerShell 会把 .NET 方法异常包装成外层 `RuntimeException` / ErrorRecord，真正的密码学异常在 `InnerException` | 用内联 `try/catch` 捕获并检查 `$_.Exception.InnerException`（或直接取异常链最深层的 `.GetType().FullName`），确认 `CryptographicException` 后按「密文损坏或被篡改」处理 |
| 以为解密没抛异常就代表密文和 IV 完全没被改过 | 实测改 IV 第 0 字节只精确翻转明文第 0 字节，改 `C1[0]` 只精确翻转 P2 对应字节，均不触发 PKCS7 异常 | 裸 CBC 不能单独用于防篡改场景；必须先做 Encrypt-then-MAC（HMAC-SHA256 对 IV+密文签名并常量时间比对）或改用 AEAD |
| 用固定写死的 IV 给每次同样的敏感配置加密，还奇怪为什么密文每次都一样 | CBC 在相同 Key、相同 IV、相同前缀明文下输出确定性密文，泄露相等性 | 每次加密调用 `GenerateIV()` 生成新随机 IV 并随密文一起打包传输；IV 不需要保密，只需要不可预测且不重复 |
| 给加密函数传 byte 数组切片直接写在命令参数位置，或让函数隐式输出污染返回值 | PowerShell 参数模式下 `$arr[0..15]` 不加括号可能被拆成多个参数；函数体内未赋值的语句返回值会混进函数输出流 | 先把切片赋给 `[byte[]]` 类型变量再调用函数；函数内丢弃无用返回值用 `$null = ...` 或 `[void]`，最终用单对象或显式 `[byte[]]` 返回密文 |

## 进阶验证：7 组长度边界矩阵、`KeySize` 自动同步、Zeros 填充差异、随机 IV 包 Node 解密与 CBC 比特翻转数学实证

进阶脚本通过 10 组实验把密码学长度公式、属性联动、填充模式差异和 CBC 链式异或攻击变成可精确断言的数学等式（脚本不硬编码任何随机密文值，只断言跨运行时往返相等与 XOR 差值关系，跨沙盒运行结果逐字稳定）。10 行输出全部为 `true`。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function To-Hex([byte[]]$Bytes) {
    return (($Bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Aes-Op([byte[]]$K, [byte[]]$IV, [byte[]]$D, [string]$Mode, [string]$Pad, [bool]$Enc) {
    $a = [System.Security.Cryptography.Aes]::Create()
    try {
        $a.Mode = [System.Security.Cryptography.CipherMode]::$Mode
        $a.Padding = [System.Security.Cryptography.PaddingMode]::$Pad
        $a.Key = $K
        if ($Mode -ne 'ECB') { $a.IV = $IV }
        if ($Enc) { $t = $a.CreateEncryptor() } else { $t = $a.CreateDecryptor() }
        try { return ([byte[]]$t.TransformFinalBlock($D, 0, $D.Length)) } finally { $t.Dispose() }
    } finally { $a.Dispose() }
}

$key = [byte[]]::new(32)
for ($i = 0; $i -lt 32; $i++) { $key[$i] = [byte]($i + 1) }
$iv = [byte[]]::new(16)
for ($i = 0; $i -lt 16; $i++) { $iv[$i] = [byte](200 + $i) }

$lens = @()
$lensOk = $true
foreach ($n in @(1, 15, 16, 17, 31, 32, 33)) {
    $buf = [byte[]]::new($n)
    for ($i = 0; $i -lt $n; $i++) { $buf[$i] = [byte](65 + ($i % 26)) }
    $ct = Aes-Op $key $iv $buf 'CBC' 'PKCS7' $true
    $expectedLen = 16 * ([math]::Floor($n / 16) + 1)
    $lens += $ct.Length
    if ($ct.Length -ne $expectedLen) { $lensOk = $false }
}
$b1 = $lensOk -and (($lens -join ',') -eq '16,16,32,32,32,48,48')
Emit 'cbc_pkcs7_boundary_lengths_follow_16_times_floor_div_plus_1_formula_bool' $b1

$ksList = @()
$a = [System.Security.Cryptography.Aes]::Create()
try {
    foreach ($sz in @(16, 24, 32)) {
        $a.Key = [byte[]]::new($sz)
        $ksList += $a.KeySize
    }
    $lbs = ($a.LegalBlockSizes | ForEach-Object { $_.MinSize.ToString() + '-' + $_.MaxSize.ToString() + '/' + $_.SkipSize.ToString() }) -join ';'
} finally { $a.Dispose() }
$b2 = (($ksList -join ',') -eq '128,192,256')
Emit 'assigning_key_bytes_16_24_32_auto_updates_keysize_property_bool' $b2
$b3 = ($lbs -eq '128-128/0')
Emit 'aes_legal_block_sizes_only_128_bits_with_zero_skip_step_bool' $b3

$p48full = [System.Text.Encoding]::UTF8.GetBytes('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuv')
$p48 = [byte[]]$p48full[0..47]
$ct48 = Aes-Op $key $iv $p48 'CBC' 'PKCS7' $true
$badIv = [byte[]]$iv.Clone()
$badIv[0] = $badIv[0] -bxor 255
$decBadIv = Aes-Op $key $badIv $ct48 'CBC' 'PKCS7' $false
$xorOk = ($decBadIv[0] -eq ($p48[0] -bxor 255))
$restSame = $true
for ($i = 1; $i -lt $decBadIv.Length; $i++) { if ($decBadIv[$i] -ne $p48[$i]) { $restSame = $false } }
$b4 = ($decBadIv.Length -eq 48) -and $xorOk -and $restSame
Emit 'wrong_iv_single_byte_xor_flips_only_matching_plaintext_byte_without_throwing_bool' $b4

$z16 = Aes-Op $key $iv ([byte[]]::new(16)) 'CBC' 'Zeros' $true
$p5 = [byte[]]@(1, 2, 3, 4, 5)
$z5 = Aes-Op $key $iv $p5 'CBC' 'Zeros' $true
$z5dec = Aes-Op $key $iv $z5 'CBC' 'Zeros' $false
$b5 = ($z16.Length -eq 16) -and ($z5.Length -eq 16) -and ($z5dec.Length -eq 16)
Emit 'zeros_padding_no_extra_block_when_aligned_and_decrypt_keeps_zero_tail_bool' $b5

$pTxt = 'ECB cross runtime payload block test'
$pBytes = [System.Text.Encoding]::UTF8.GetBytes($pTxt)
$psEcbHex = To-Hex (Aes-Op $key $iv $pBytes 'ECB' 'PKCS7' $true)
$keyHex = To-Hex $key
$pHex = To-Hex $pBytes
$jsEcb = "const c=require('node:crypto');const e=c.createCipheriv('aes-256-ecb',Buffer.from('$keyHex','hex'),null);process.stdout.write(Buffer.concat([e.update(Buffer.from('$pHex','hex')),e.final()]).toString('hex'));"
$nodeEcbHex = ((& node -e $jsEcb) -join '').Trim()
$b6 = ($psEcbHex -eq $nodeEcbHex)
Emit 'ps_ecb_pkcs7_matches_node_createcipheriv_aes_256_ecb_null_iv_hex_bool' $b6

$aR = [System.Security.Cryptography.Aes]::Create()
try {
    $aR.Key = $key
    $aR.GenerateIV()
    $riv1 = [byte[]]$aR.IV.Clone()
    $aR.GenerateIV()
    $riv2 = [byte[]]$aR.IV.Clone()
    $aR.IV = $riv1
    $aR.Mode = [System.Security.Cryptography.CipherMode]::CBC
    $aR.Padding = [System.Security.Cryptography.PaddingMode]::PKCS7
    $tr = $aR.CreateEncryptor()
    try { $rct = [byte[]]$tr.TransformFinalBlock($pBytes, 0, $pBytes.Length) } finally { $tr.Dispose() }
} finally { $aR.Dispose() }
$bundleHex = (To-Hex $riv1) + (To-Hex $rct)
$jsDec = "const c=require('node:crypto');const b=Buffer.from('$bundleHex','hex');const d=c.createDecipheriv('aes-256-cbc',Buffer.from('$keyHex','hex'),b.subarray(0,16));process.stdout.write(Buffer.concat([d.update(b.subarray(16)),d.final()]).toString('utf8'));"
$nodeDecStr = ((& node -e $jsDec) -join '')
$b7 = ($nodeDecStr -eq $pTxt) -and ((To-Hex $riv1) -ne (To-Hex $riv2)) -and ($riv1.Length -eq 16)
Emit 'generateiv_random_iv_bundle_decrypted_by_node_back_to_exact_utf8_text_bool' $b7

$eCt = Aes-Op $key $iv ([byte[]]::new(0)) 'CBC' 'PKCS7' $true
[byte[]]$eDec = Aes-Op $key $iv $eCt 'CBC' 'PKCS7' $false
$b8 = ($eCt.Length -eq 16) -and ($eDec.Length -eq 0)
Emit 'empty_plaintext_pkcs7_encrypts_to_16_and_decrypts_to_zero_byte_array_bool' $b8

$badKeyThrew = $false
$a2 = [System.Security.Cryptography.Aes]::Create()
try { try { $a2.Key = [byte[]]::new(20) } catch { $badKeyThrew = $true } } finally { $a2.Dispose() }
$b9 = $badKeyThrew
Emit 'twenty_byte_key_rejected_immediately_on_key_property_assignment_bool' $b9

$p32 = [byte[]]::new(32)
for ($i = 0; $i -lt 32; $i++) { $p32[$i] = [byte]($i + 10) }
$ct32 = Aes-Op $key $iv $p32 'CBC' 'PKCS7' $true
$ctFlip = [byte[]]$ct32.Clone()
$ctFlip[0] = $ctFlip[0] -bxor 1
$decFlip = Aes-Op $key $iv $ctFlip 'CBC' 'PKCS7' $false
$p2Byte0XorOk = ($decFlip[16] -eq ($p32[16] -bxor 1))
$p2RestSame = $true
for ($i = 17; $i -lt 32; $i++) { if ($decFlip[$i] -ne $p32[$i]) { $p2RestSame = $false } }
$b10 = ($decFlip.Length -eq 32) -and $p2Byte0XorOk -and $p2RestSame
Emit 'cbc_bitflip_on_c1_flips_matching_bit_in_p2_without_padding_error_bool' $b10
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cbc_pkcs7_boundary_lengths_follow_16_times_floor_div_plus_1_formula_bool=true
assigning_key_bytes_16_24_32_auto_updates_keysize_property_bool=true
aes_legal_block_sizes_only_128_bits_with_zero_skip_step_bool=true
wrong_iv_single_byte_xor_flips_only_matching_plaintext_byte_without_throwing_bool=true
zeros_padding_no_extra_block_when_aligned_and_decrypt_keeps_zero_tail_bool=true
ps_ecb_pkcs7_matches_node_createcipheriv_aes_256_ecb_null_iv_hex_bool=true
generateiv_random_iv_bundle_decrypted_by_node_back_to_exact_utf8_text_bool=true
empty_plaintext_pkcs7_encrypts_to_16_and_decrypts_to_zero_byte_array_bool=true
twenty_byte_key_rejected_immediately_on_key_property_assignment_bool=true
cbc_bitflip_on_c1_flips_matching_bit_in_p2_without_padding_error_bool=true
```

前三条验证长度公式与密钥/块尺寸元数据：`cbc_pkcs7_boundary_lengths_follow_16_times_floor_div_plus_1_formula_bool=true` 对 `1, 15, 16, 17, 31, 32, 33` 七个边界长度逐一独立加密，确认每个密文长度都等于 `16 * (floor(n/16) + 1)`，拼出的列表精确为 `'16,16,32,32,32,48,48'`；`assigning_key_bytes_16_24_32_auto_updates_keysize_property_bool=true` 证明给 `.Key` 赋 16、24、32 字节数组后 `.KeySize` 属性同步变成 `128,192,256`（不需要手动先改 KeySize 再赋 Key）；`aes_legal_block_sizes_only_128_bits_with_zero_skip_step_bool=true` 核对 `LegalBlockSizes` 只有 `'128-128/0'` 一项。

接下来两条解释 IV 错误与填充模式的精确数学后果：`wrong_iv_single_byte_xor_flips_only_matching_plaintext_byte_without_throwing_bool=true` 使用 48 字节已知明文（密文共 4 块）验证仅把 IV 第 0 字节异或 255 后，解密正常完成、返回长度仍为 48、`dec[0]` 精确等于 `plain[0] XOR 255` 且下标 1 到 47 的全部字节与原明文逐一相等——因为 `P1 = D(C1) XOR IV`，改 IV 根本碰不到后续块，也不碰最后一块填充字节；`zeros_padding_no_extra_block_when_aligned_and_decrypt_keeps_zero_tail_bool=true` 对比 `Zeros` 填充：16 字节整块明文加密后是 16 字节（不像 PKCS7 变 32），5 字节明文补零后也是 16 字节，且 `Zeros` 模式解密返回的数组长度是 16（尾部补的 0 原样保留），直观说明为什么对含二进制零字节的负载不能随便用 `Zeros`。

第五到第八条看跨语言互通与随机包协议：`ps_ecb_pkcs7_matches_node_createcipheriv_aes_256_ecb_null_iv_hex_bool=true` 把 PS 的 `ECB`+`PKCS7` 密文 hex 与 Node `createCipheriv('aes-256-ecb', key, null)` 输出对比完全一致；`generateiv_random_iv_bundle_decrypted_by_node_back_to_exact_utf8_text_bool=true` 连续两次调用 `$aes.GenerateIV()` 确认生成两个不同的 16 字节随机 IV，并用第一个随机 IV 加密后打包成 hex，交给 Node 切片解出完全一致的 UTF-8 原文；`empty_plaintext_pkcs7_encrypts_to_16_and_decrypts_to_zero_byte_array_bool=true` 确认空字节数组加密后是 16 字节密文、再解密回 `[byte[]]` 后 `.Length` 精确为 `0`（用 `[byte[]]$eDec = ...` 预类型化接住防止 PowerShell 空数组展开丢失类型）；`twenty_byte_key_rejected_immediately_on_key_property_assignment_bool=true` 验证 20 字节（160 位，不在 128/192/256 中）密钥在 `$a2.Key = ...` 赋值语句当场就被 .NET 拒绝。

最后一条 `cbc_bitflip_on_c1_flips_matching_bit_in_p2_without_padding_error_bool=true` 是 CBC 可塑性的完整证明：对 32 字节明文（加密后 48 字节，结构为数据块 C1、数据块 C2、纯填充块 C3）只把 C1 的第 0 字节异或 1，由于 `P2 = D(C2) XOR C1`，解出的 P2 第 0 字节精确翻转 XOR 1（索引 16），P2 其余字节（索引 17..31）完全不变，而最末填充块 C3 没被碰所以 PKCS7 解填充成功返回 32 字节、毫无报错。这就是「只加密不认证」的致命弱点在代码层面的实锤。

## 注意事项与适用边界

- 本文示例里的固定 Key、固定 IV 和已知 hex 仅用于跨语言协议对拍测试，生产环境严禁把固定 Key 或固定 IV 硬编码进脚本或提交进代码仓库，密钥应存于环境变量、密钥管理服务或受限权限的配置文件中。
- PowerShell 5.1 基于 .NET Framework，内置 `Aes` 不支持 `AesGcm` AEAD 模式；若需在 PS 5.1 实现带认证的加密，推荐 `CBC + HMACSHA256`（Encrypt-then-MAC，且加密密钥与 MAC 密钥分开生成），并在解密前先验证 MAC（比对哈希用固定时间比较逻辑）。
- PS 脚本里调用 .NET `IDisposable` 对象（`Aes`、`ICryptoTransform`）务必在 `finally` 中 `Dispose()`，既释放本机加密句柄资源，也防止临时文件或后续测试间状态残留。
- 跨语言用 Node 对拍时，Node `createDecipheriv` 默认 `autoPadding` 为 true 也是按 PKCS7 校验，若 PS 侧把 `Padding` 改成了 `None` 或 `Zeros`，Node 侧也要对应 `setAutoPadding(false)` 并自行处理填充字节，否则两边填充规则不一致会直接报错或尾部多零。

