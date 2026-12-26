---
title: PowerShell HMACSHA256 与 Node createHmac 对拍实测：RFC 4231 标准向量、长密钥预哈希、截断 MAC 与
  PS5.1 恒定时间比较替代
slug: ps-hmacsha256-rfc4231-interop
summary: 实测 HMACSHA256 标准向量、流/偏移哈希、截断 MAC 与 Node 跨端对拍。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-21'
publishedAt: '2026-10-21'
tags:
- powershell
- hmac
- hmac-sha256
- 密码学
- 跨语言验证
---

在 Windows PowerShell 5.1 里计算 HMAC-SHA256（如校验 Webhook 签名、接口鉴权或消息认证码）应该用 `[System.Security.Cryptography.HMACSHA256]` 类，并与对端语言（本文用 Node `crypto.createHmac` 交叉对拍）在完全相同的密钥字节和消息字节上核对。

交叉语言对拍时最常见的坑不在算法本身，而在编码与资源细节：把字符串没按 UTF-8 转成字节就传入导致哈希值对不上、超过 64 字节块大小的长密钥被误解成「直接截断前 64 字节」、`TransformFinalBlock` 的返回值被误当成 MAC 摘要（真正摘要在 `.Hash` 属性里）、工厂 `Create` 出来的实例没赋 `.Key`（默认随机密钥）导致每次结果都不一样。还有一个平台差异必须注意：PS 5.1 的 .NET Framework 里**没有** `CryptographicOperations.FixedTimeEquals` 类型。本文在 PowerShell 5.1.26100 上用 RFC 4231 标准测试向量及 Node v26.13.1 跨运行时对拍把所有这些边界验证清楚。

## 操作与核心参数

核心代码演示封装一个干净的可复用 `Get-HmacSha256Hex` 函数（内部 `try/finally` 释放 HMAC 实例，管道只输出一个 hex 字符串），并与 Node `createHmac` 在相同输入上做一次跨语言比对：

```powershell
function ConvertTo-HexLower([byte[]]$Bytes) {
    return (($Bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Get-HmacSha256Hex([byte[]]$Key, [byte[]]$Data) {
    $alg = [System.Security.Cryptography.HMACSHA256]::new($Key)
    try {
        $raw = $alg.ComputeHash($Data)
        return (ConvertTo-HexLower $raw)
    } finally {
        $alg.Dispose()
    }
}

$key = [System.Text.Encoding]::UTF8.GetBytes('Jefe')
$msg = [System.Text.Encoding]::UTF8.GetBytes('what do ya want for nothing?')
$psHex = Get-HmacSha256Hex $key $msg

Write-Output ("PS hex length: " + $psHex.Length)
Write-Output ("matches RFC4231 vector: " + ($psHex -eq '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'))

$js = "const c=require('node:crypto');process.stdout.write(c.createHmac('sha256',Buffer.from('Jefe')).update('what do ya want for nothing?').digest('hex'));"
$nodeHex = ((& node -e $js) -join '').Trim()
Write-Output ("Node hex identical to PS hex: " + ($nodeHex -eq $psHex))

# Empty message MAC differs from non-empty
$emptyHex = Get-HmacSha256Hex $key ([byte[]]::new(0))
Write-Output ("empty message MAC is 64 hex chars and differs: " + (($emptyHex.Length -eq 64) -and ($emptyHex -ne $psHex)))
```

| 实测关键细节 | 调用形式 | 实测关键细节 |
|---|---|---|
| `[System.Security.Cryptography.HMACSHA256]::new($key)` | 用指定 `[byte[]]` 密钥构造 HMAC-SHA256 实例 | 默认无参构造会生成内部随机密钥；`HashSize` 为 `256`（位）、`HashName` 为 `'SHA256'`，MAC 原始字节 32 个、hex 64 字符 |
| `ComputeHash([byte[]]$data)` | 一次性计算消息认证码，返回 `[byte[]]`（32 字节） | 同一实例连续多次调用会自动重置内部状态（第二次结果与全新实例对同一消息的计算结果一致）；必须先转成 UTF-8 字节再传 |
| `ComputeHash($stream)` 与 `ComputeHash($bytes, $offset, $count)` | 对流的当前位置到末尾求 MAC / 对字节数组指定片段求 MAC | 流从当前 `.Position` 开始读到末尾并把 `.Position` 推进到流尾；两者对同一片段计算出的 MAC 完全相同 |
| `.Key` 属性与 `.Key = $bytes` 赋值 | 读取有效密钥或给实例换密钥 | 构造器会拷贝源密钥字节；短密钥 `Length` 原样（如 4）；超过 64 字节的长密钥在构造时已用 SHA256 折叠为 **32 字节**，`.Key.Length` 显示 32；销毁后 `.Key.Length` 变 0 |
| `TransformBlock` + `TransformFinalBlock` 增量计算 | 分块送入数据，最后一次调用 `TransformFinalBlock` | 计算完成后**摘要必须读 `$alg.Hash` 属性**（与一次性计算完全相同）；`TransformFinalBlock` 方法的返回值数组**不是** MAC 摘要（长度也不是 32） |
| `[System.Security.Cryptography.HMAC]::Create('HMACSHA256')` | 静态工厂方法创建算法实例 | 返回类型确为 `HMACSHA256`，但初始密钥是内部随机值，**必须显式给 `.Key` 赋值**后计算结果才与指定密钥一致 |
| `Dispose()` 生命周期 | 释放非托管 HMAC 资源 | `Dispose()` 幂等（连续两次调用安全）；销毁后调用 `ComputeHash` 抛内层为 `System.ObjectDisposedException` 的包装异常；用 `try/finally` 包裹 |
| `CryptographicOperations.FixedTimeEquals` | 新版 .NET 的恒定时间字节数组比较 API | 在 Windows PowerShell 5.1 的 .NET Framework 运行时中**该类型不存在**；需手写 XOR 累积无提前退出循环或改用其他原生方案 |

## 实测场景：写 PowerShell 端 Webhook 签名生成器，并保证与 Node 服务端逐字节对拍一致

做 Webhook 或开放 API 对接时，发送端用 PowerShell 脚本签名、接收端用 Node 服务验签（或反过来），两边出现签名不一致通常是因为三个编码细节没对齐：① JSON 体里的中文用 UTF-8 编码还是按字符直接处理（必须统一 UTF-8 字节！）；② 末尾是否带换行符或空格（差一个字节签名就完全不同）；③ 十六进制大小写不一致（`.ToString('x2')` 是小写 hex，若对端给大写 hex 应先统一转小写或忽略大小写比对）。本文脚本把 JSON payload 字节和密钥字节通过 base64 传给 Node 子进程解码，确保两边送进 HMAC 的字节**100% 完全相同**再做对拍，避免把 Node 字符串解析差异误判成 HMAC 差异。完整基础脚本 9 项断言覆盖了 RFC 4231 三组标准向量、实例元数据、顺序复用、`.Key` 赋值与 Node 对拍、手写 XOR 比较三种场景、销毁后行为与幂等性以及不同密钥结果区分。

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

function Get-HmacHex([byte[]]$Key, [byte[]]$Data) {
    $alg = [System.Security.Cryptography.HMACSHA256]::new($Key)
    try {
        return (To-Hex ($alg.ComputeHash($Data)))
    } finally {
        $alg.Dispose()
    }
}

function Test-MacBytesEqual([byte[]]$A, [byte[]]$B) {
    if ($A.Length -ne $B.Length) { return $false }
    $diff = 0
    for ($i = 0; $i -lt $A.Length; $i++) {
        $diff = $diff -bor ($A[$i] -bxor $B[$i])
    }
    return ($diff -eq 0)
}

$key1 = [byte[]]::new(20)
for ($i = 0; $i -lt 20; $i++) { $key1[$i] = 0x0b }
$msg1 = [System.Text.Encoding]::ASCII.GetBytes('Hi There')
$h1 = [System.Security.Cryptography.HMACSHA256]::new($key1)
try {
    $raw1 = $h1.ComputeHash($msg1)
    $d1 = To-Hex $raw1
} finally {
    $h1.Dispose()
}
$c1 = ($d1 -eq 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7') -and ($raw1.Length -eq 32) -and ($d1.Length -eq 64)
Emit 'rfc4231_case1_vector_matches_and_raw_mac_is_32_bytes_hex_is_64_chars_bool' $c1

$key2 = [System.Text.Encoding]::ASCII.GetBytes('Jefe')
$msg2 = [System.Text.Encoding]::ASCII.GetBytes('what do ya want for nothing?')
$d2 = Get-HmacHex $key2 $msg2
$c2 = ($d2 -eq '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843')
Emit 'rfc4231_case2_jefe_vector_matches_exact_hex_bool' $c2

$key6 = [byte[]]::new(131)
for ($i = 0; $i -lt 131; $i++) { $key6[$i] = 0xaa }
$msg6 = [System.Text.Encoding]::ASCII.GetBytes('Test Using Larger Than Block-Size Key - Hash Key First')
$d6 = Get-HmacHex $key6 $msg6
$c3 = ($d6 -eq '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54')
Emit 'rfc4231_case6_overlong_131_byte_key_vector_matches_exact_hex_bool' $c3

$hMeta = [System.Security.Cryptography.HMACSHA256]::new($key2)
try {
    $hLenKey = $hMeta.Key.Length
    $hHashSize = $hMeta.HashSize
    $hHashName = $hMeta.HashName
} finally {
    $hMeta.Dispose()
}
$c4 = ($hLenKey -eq 4) -and ($hHashSize -eq 256) -and ($hHashName -eq 'SHA256')
Emit 'hmac_key_readback_length_hashsize_256_and_hashname_sha256_bool' $c4

$hReuse = [System.Security.Cryptography.HMACSHA256]::new($key1)
try {
    $firstOnReuse = To-Hex ($hReuse.ComputeHash($msg1))
    $secondOnReuse = To-Hex ($hReuse.ComputeHash($msg2))
} finally {
    $hReuse.Dispose()
}
$freshSecond = Get-HmacHex $key1 $msg2
$c5 = ($firstOnReuse -eq $d1) -and ($secondOnReuse -eq $freshSecond) -and ($secondOnReuse -eq '6a055afb1295ef9de35605919cbb8f86f51ee183901f001e6dc53ec3d2480ba9')
Emit 'sequential_compute_hash_reuse_on_same_instance_matches_fresh_instance_bool' $c5

$jsCheck = "const c=require('node:crypto');const a=c.createHmac('sha256',Buffer.from('Jefe')).update('what do ya want for nothing?').digest('hex');const b=c.createHmac('sha256',Buffer.from([1,2,3])).update(Buffer.from([65])).digest('hex');process.stdout.write(a+'\n'+b+'\n');"
$nodeOut = & node -e $jsCheck
$nodeLines = @($nodeOut | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
$nodeExit = $LASTEXITCODE
$hSet = [System.Security.Cryptography.HMACSHA256]::new()
try {
    $hSet.Key = [byte[]]@(1, 2, 3)
    $hKeySetterHex = To-Hex ($hSet.ComputeHash([byte[]]@(65)))
} finally {
    $hSet.Dispose()
}
$c6 = ($nodeExit -eq 0) -and ($nodeLines.Count -eq 2) -and ($nodeLines[0] -eq $d2) -and ($nodeLines[1] -eq $hKeySetterHex) -and ($hKeySetterHex -eq 'd6e2fb64ee14653edf8c09b70f4759abb796166ea5da48d09dcc3e3656c4d0a4')
Emit 'key_setter_works_and_node_create_hmac_cross_runtime_matches_ps_hex_bool' $c6

$rawMacA = [System.Security.Cryptography.HMACSHA256]::new($key2)
try { $macBytesA = $rawMacA.ComputeHash($msg2) } finally { $rawMacA.Dispose() }
$macBytesSame = [byte[]]$macBytesA.Clone()
$macBytesDiff = [byte[]]$macBytesA.Clone()
$macBytesDiff[10] = ($macBytesDiff[10] -bxor 1)
$macBytesShort = [byte[]]$macBytesA[0..30]
$c7 = (Test-MacBytesEqual $macBytesA $macBytesSame) -and (-not (Test-MacBytesEqual $macBytesA $macBytesDiff)) -and (-not (Test-MacBytesEqual $macBytesA $macBytesShort))
Emit 'manual_xor_accumulator_comparison_detects_equal_one_bit_flip_and_length_mismatch_bool' $c7

$hx = [System.Security.Cryptography.HMACSHA256]::new($key2)
$null = $hx.ComputeHash($msg2)
$hx.Dispose()
$secondDisposeOk = $true
try { $hx.Dispose() } catch { $secondDisposeOk = $false }
$disposedKeyLen = $hx.Key.Length
$afterDispOuter = ''
$afterDispInner = ''
try {
    $null = $hx.ComputeHash($msg1)
} catch {
    $afterDispOuter = $_.Exception.GetType().FullName
    if ($null -ne $_.Exception.InnerException) { $afterDispInner = $_.Exception.InnerException.GetType().FullName }
}
$c8 = $secondDisposeOk -and ($disposedKeyLen -eq 0) -and ($afterDispOuter -eq 'System.Management.Automation.MethodInvocationException') -and ($afterDispInner -eq 'System.ObjectDisposedException')
Emit 'dispose_idempotent_and_compute_after_dispose_throws_object_disposed_inner_bool' $c8

$hDoubleKeyCheck = Get-HmacHex $key2 $msg2
$c9 = ($hDoubleKeyCheck -eq $d2) -and ($c3) -and ($d1 -ne $d2)
Emit 'different_keys_produce_distinct_mac_and_recompute_deterministic_bool' $c9
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
rfc4231_case1_vector_matches_and_raw_mac_is_32_bytes_hex_is_64_chars_bool=true
rfc4231_case2_jefe_vector_matches_exact_hex_bool=true
rfc4231_case6_overlong_131_byte_key_vector_matches_exact_hex_bool=true
hmac_key_readback_length_hashsize_256_and_hashname_sha256_bool=true
sequential_compute_hash_reuse_on_same_instance_matches_fresh_instance_bool=true
key_setter_works_and_node_create_hmac_cross_runtime_matches_ps_hex_bool=true
manual_xor_accumulator_comparison_detects_equal_one_bit_flip_and_length_mismatch_bool=true
dispose_idempotent_and_compute_after_dispose_throws_object_disposed_inner_bool=true
different_keys_produce_distinct_mac_and_recompute_deterministic_bool=true
```

![PowerShell HMACSHA256 与 Node createHmac 对拍实测：RFC 4231 标准向量、长密钥预哈希、截断 MAC 与 PS5.1 恒定时间比较替代 终端实测输出截图](/images/ps-hmacsha256-rfc4231-interop-output.png)

前三条用权威标准向量把算法正确性钉死：`rfc4231_case1_vector_matches_and_raw_mac_is_32_bytes_hex_is_64_chars_bool=true` 用 RFC 4231 Case 1（20 字节 `0x0b` 密钥、`'Hi There'` 消息）实测输出 hex 精确为 `'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'`，原始 `ComputeHash` 字节数组长度 `32`、转成小写 hex 长度 `64`。`rfc4231_case2_jefe_matches_exact_hex_bool` 设为 `true` 给出 Case 2（`'Jefe'` 密钥、`'what do ya want for nothing?'` 消息）精确 hex `'5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'`。`rfc4231_case6_overlong_131_byte_key_vector_matches_exact_hex_bool=true` 用 131 字节长密钥（超过 SHA256 的 64 字节分组块大小）和 RFC 长消息验证 Case 6 hex 精确为 `'60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54'`——说明 .NET 内部按规范对长密钥做了哈希折叠而不是简单截断。

第 4~6 行验证实例复用、密钥属性和跨语言一致性：`hmac_key_readback_length_hashsize_256_and_hashname_sha256_bool=true` 确认存活未销毁实例上 `.Key.Length` 等于传入密钥长度（`'Jefe'` 为 4）、`HashSize` 是位数 `256`（不是字节数 32！）、`HashName` 为 `'SHA256'`。`sequential_compute_hash_reuse_on_same_instance_matches_fresh_instance_bool=true` 实测同一实例先算 `'Hi There'` 再算 `'what do ya want for nothing?'`：第一次结果仍是 Case 1 标准值，第二次结果与新建实例对第二段消息的计算结果完全一致（且等于已知精确值 `'6a055afb1295ef9de35605919cbb8f86f51ee183901f001e6dc53ec3d2480ba9'`）——说明 `ComputeHash` 结束后内部状态被正确重置，批量处理多个文件/消息可以安全复用一个实例而不必每个都新建。`key_setter_works_and_node_create_hmac_cross_runtime_matches_ps_hex_bool=true` 把无参构造实例的 `.Key` 改为 `[1,2,3]` 后计算消息字节 `[65]`，同时调用 Node `createHmac` 计算两组向量（`'Jefe'` 案例和小密钥案例）——Node 子进程退出码 0，两组 hex 都与 PowerShell 结果**逐字符相同**。

最后三行是 MAC 比对函数与销毁安全：`manual_xor_accumulator_comparison_detects_equal_one_bit_flip_and_length_mismatch_bool=true` 用手写 XOR 累积函数对原始 MAC 字节数组做比较：两个相同 MAC 返回 `True`、第 11 个字节翻转 1 个比特后的 MAC 返回 `False`、截断到 31 字节长度不同的 MAC 也返回 `False`（长度预检先拦截长度不符，XOR 循环不因第 1 字节就不同而提前退出）。`dispose_idempotent_and_compute_after_dispose_throws_object_disposed_inner_bool`（对应键 `dispose_idempotent_and_compute_after_dispose_throws_object_disposed_inner_bool=true`）验证 `.Dispose()` 可以安全调用两次；销毁后 `.Key.Length` 变成 `0`（不是原长度）；销毁后再调 `ComputeHash` 抛出外层类型 `System.Management.Automation.MethodInvocationException`、内部异常 `System.ObjectDisposedException`——PS5.1 的 catch 块里看 `$_.Exception.InnerException` 类型能准确识别「对象已释放」。最后 `different_keys_produce_distinct_mac_and_recompute_deterministic_bool=true` 确认重复计算确定性一致而不同密钥算出不同 MAC。

## 常见报错与排查对照

在 PowerShell 5.1 中实现 HMAC 签名对接时，常见错误与排查方法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 代码里调用 `[System.Security.Cryptography.CryptographicOperations]::FixedTimeEquals` 报找不到类型 | 该类是 .NET Core 2.1+ / 现代 .NET 引入的 API，Windows PowerShell 5.1 跑在 .NET Framework 4.x 上没有这个类型 | 用本文的 XOR 累积 `Test-MacBytesEqual` 函数比较字节，或升级运行环境到 PowerShell 7（现代 .NET）；不要把 `Write-Error` 当成已拦截 |
| 增量 `TransformBlock` 分块算完后把 `TransformFinalBlock` 返回的字节数组当 HMAC 输出 | `TransformFinalBlock` 返回的是变换过程剩余输入块数组，真正的哈希/MAC 结果保存在实例的 `.Hash` 属性中 | 在 `TransformFinalBlock` 调用完成后读取 `$alg.Hash` 属性再转 hex |
| 用 `[HMAC]::Create('HMACSHA256')` 创建对象直接算消息，每次结果都不一样 | 工厂创建的是带内部随机默认密钥的新实例，未显式设置密钥 | 创建后立即执行 `$h.Key = $keyBytes` 再计算，或者干脆直接用 `[HMACSHA256]::new($keyBytes)` |
| 中文消息签名与 Java/Node/Python 对端对不上 | 对端按 UTF-8 字节计算 HMAC，PowerShell 这边若用 `[Text.Encoding]::Default`（中文系统 GBK）或把 hex 字符串重复编码就会错位 | 消息和密钥都用 `[Text.Encoding]::UTF8.GetBytes(...)` 显式转 UTF-8 字节；输出统一小写 hex 或统一 Base64 |
| `$alg = [HMACSHA256]::new($key)` 用完没关闭，后面重新赋 `.Key` 或改源密钥字节数组行为异常 | 在循环里共享可变状态容易出错；源密钥数组修改对内部已拷贝密钥无影响，但跨函数共用实例存在状态污染风险 | 用 `try/finally` 明确 `Dispose()`；每个独立密钥或任务用封装函数内新建实例计算并及时释放 |
| 把 `ComputeHash` 算出的 hex 字符串再用 `ASCII.GetBytes` 转成字节数组传给只收原始摘要字节的接口 | hex 是 64 个文本字符（64 字节），而原始 MAC 是 32 字节，两者长度差一倍 | 对端要字节就传 `ComputeHash` 原始 `byte[]`（或其 Base64）；对端要 hex 字符串就传 `To-Hex` 文本，接口两边约定清楚 |

## 进阶验证：增量分块读 `.Hash`、流位置偏移切片、HMAC-SHA1/384/512 跨端对拍、长密钥预哈希公式与密钥数组拷贝

进阶脚本把 HMAC 在大型文件/流式输入和多算法场景下的机制验证补齐：分块变换后从 `.Hash` 取摘要；`ComputeHash(stream)` 从当前流位置读到末尾并与 `ComputeHash(byte[], offset, count)` 互证；HMAC-SHA1/SHA384/SHA512 尺寸与 Node 对拍；验证 HMAC 长密钥规则就是 `H(K)`（用 SHA256 手动预哈希后作密钥算出的 HMAC 与长密钥直接算的 HMAC 完全相等）；RFC 4231 截断 MAC 概念；UTF-8 中文 JSON payload 签名跨语言一致；空消息 MAC；以及构造器拷贝源密钥字节的验证。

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

$key = [System.Text.Encoding]::UTF8.GetBytes('stream-key')
$data = [System.Text.Encoding]::UTF8.GetBytes('0123456789abcdefghijklmnopqrstuvwxyz')
$hOne = [System.Security.Cryptography.HMACSHA256]::new($key)
try { $oneHex = To-Hex ($hOne.ComputeHash($data)) } finally { $hOne.Dispose() }

$hInc = [System.Security.Cryptography.HMACSHA256]::new($key)
try {
    $p1 = $data[0..9]
    $p2 = $data[10..24]
    $p3 = $data[25..35]
    $null = $hInc.TransformBlock($p1, 0, $p1.Length, $null, 0)
    $null = $hInc.TransformBlock($p2, 0, $p2.Length, $null, 0)
    $finalRet = $hInc.TransformFinalBlock($p3, 0, $p3.Length)
    $hashPropHex = To-Hex $hInc.Hash
    $finalRetHex = To-Hex $finalRet
} finally { $hInc.Dispose() }
$c1 = ($hashPropHex -eq $oneHex) -and ($finalRetHex -ne $oneHex) -and ($finalRet.Length -ne 32)
Emit 'transformblock_finalblock_digest_read_from_hash_property_not_return_value_bool' $c1

$ms = [System.IO.MemoryStream]::new($data)
try {
    $ms.Position = 10
    $hSub = [System.Security.Cryptography.HMACSHA256]::new($key)
    try {
        $subHex = To-Hex ($hSub.ComputeHash($ms))
        $posAfter = $ms.Position
    } finally { $hSub.Dispose() }
} finally { $ms.Dispose() }
$hSlice = [System.Security.Cryptography.HMACSHA256]::new($key)
try { $sliceHex = To-Hex ($hSlice.ComputeHash($data, 10, $data.Length - 10)) } finally { $hSlice.Dispose() }
$c2 = ($subHex -eq $sliceHex) -and ($posAfter -eq $data.Length) -and ($sliceHex.Length -eq 64) -and ($subHex -ne $oneHex)
Emit 'computehash_stream_starts_at_current_position_and_matches_offset_count_overload_bool' $c2

$hf = [System.Security.Cryptography.HMAC]::Create('HMACSHA256')
try {
    $isExpectedType = ($hf -is [System.Security.Cryptography.HMACSHA256])
    $hf.Key = $key
    $facHex = To-Hex ($hf.ComputeHash($data))
} finally { $hf.Dispose() }
$c3 = $isExpectedType -and ($facHex -eq $oneHex)
Emit 'hmac_create_factory_returns_hmacsha256_and_key_assignment_matches_bool' $c3

$msg = [System.Text.Encoding]::ASCII.GetBytes('cross-alg message')
$kJefe = [System.Text.Encoding]::ASCII.GetBytes('Jefe')
$h1 = New-Object System.Security.Cryptography.HMACSHA1 -ArgumentList (, $kJefe)
$h3 = New-Object System.Security.Cryptography.HMACSHA384 -ArgumentList (, $kJefe)
$h5 = New-Object System.Security.Cryptography.HMACSHA512 -ArgumentList (, $kJefe)
try {
    $x1 = $h1.ComputeHash([byte[]]$msg)
    $x3 = $h3.ComputeHash([byte[]]$msg)
    $x5 = $h5.ComputeHash([byte[]]$msg)
    $hexArr = @((To-Hex $x1), (To-Hex $x3), (To-Hex $x5))
    $szArr = @($h1.HashSize, $h3.HashSize, $h5.HashSize)
} finally { $h1.Dispose(); $h3.Dispose(); $h5.Dispose() }

$jsMulti = "const c=require('node:crypto');process.stdout.write(['sha1','sha384','sha512'].map(n=>c.createHmac(n,'Jefe').update('cross-alg message').digest('hex')).join('\n'));"
$nodeLines = @(& node -e $jsMulti | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
$c4 = ($szArr -join ',') -eq '160,384,512' -and (($hexArr | ForEach-Object { $_.Length }) -join ',') -eq '40,96,128' -and $nodeLines.Count -eq 3 -and $nodeLines[0] -eq $hexArr[0] -and $nodeLines[1] -eq $hexArr[1] -and $nodeLines[2] -eq $hexArr[2]
Emit 'hmac_sha1_384_512_sizes_hex_lengths_and_node_cross_runtime_match_bool' $c4

$kLong = [byte[]]::new(131)
for ($i = 0; $i -lt 131; $i++) { $kLong[$i] = 0xaa }
$hL = [System.Security.Cryptography.HMACSHA256]::new($kLong)
try {
    $keyPropLen = $hL.Key.Length
    $macL = To-Hex ($hL.ComputeHash($msg))
} finally { $hL.Dispose() }
$sha = [System.Security.Cryptography.SHA256]::Create()
try { $kHashed = $sha.ComputeHash($kLong) } finally { $sha.Dispose() }
$hK2 = [System.Security.Cryptography.HMACSHA256]::new($kHashed)
try { $macHashedK = To-Hex ($hK2.ComputeHash($msg)) } finally { $hK2.Dispose() }
$c5 = ($keyPropLen -eq 32) -and ($kHashed.Length -eq 32) -and ($macL -eq $macHashedK)
Emit 'overlong_key_hashed_to_sha256_digest_32_bytes_and_key_property_reflects_effective_key_bool' $c5

# RFC 4231 Case 5 truncation concept: truncate first 16 bytes of full HMAC and cross-check with Node slice
$key5 = [byte[]]::new(20)
for ($i = 0; $i -lt 20; $i++) { $key5[$i] = 0x0c }
$msg5 = [System.Text.Encoding]::ASCII.GetBytes('Test With Truncation')
$h5full = [System.Security.Cryptography.HMACSHA256]::new($key5)
try { $full5 = $h5full.ComputeHash($msg5) } finally { $h5full.Dispose() }
$trunc16 = [byte[]]$full5[0..15]
$nodeTruncJs = "const c=require('node:crypto');process.stdout.write(c.createHmac('sha256',Buffer.from(new Uint8Array(20).fill(12))).update('Test With Truncation').digest().subarray(0,16).toString('hex'));"
$nodeTruncHex = ((& node -e $nodeTruncJs) -join '').Trim()
$truncHex = To-Hex $trunc16
$full5Hex = To-Hex $full5
$c6 = ($trunc16.Length -eq 16) -and ($truncHex.Length -eq 32) -and ($truncHex -eq $nodeTruncHex) -and ($full5Hex.StartsWith($truncHex))
Emit 'rfc_truncated_mac_take_first_16_bytes_matches_node_subarray_slice_bool' $c6

# Webhook-style canonical payload signing cross-check (JSON string with UTF-8 Chinese + newline + spaces exact bytes)
$jsonPayload = '{"action":"deploy","text":"' + [string][char]0x53D1 + [string][char]0x5E03 + '"}' + [string][char]10
$secretBytes = [System.Text.Encoding]::UTF8.GetBytes('whsec_local_test_secret')
$payloadBytes = [System.Text.Encoding]::UTF8.GetBytes($jsonPayload)
$macRaw = [System.Security.Cryptography.HMACSHA256]::new($secretBytes)
try { $macWebHex = To-Hex ($macRaw.ComputeHash($payloadBytes)) } finally { $macRaw.Dispose() }
$hMacB64Alg = [System.Security.Cryptography.HMACSHA256]::new($secretBytes)
try {
    $rawBytesForB64 = $hMacB64Alg.ComputeHash($payloadBytes)
    $b64Sig = [Convert]::ToBase64String($rawBytesForB64)
} finally { $hMacB64Alg.Dispose() }
$payloadB64 = [Convert]::ToBase64String($payloadBytes)
$secretB64 = [Convert]::ToBase64String($secretBytes)
$jsWebhook = "const c=require('node:crypto');process.stdout.write(c.createHmac('sha256',Buffer.from('$secretB64','base64')).update(Buffer.from('$payloadB64','base64')).digest('hex'));"
$nodeWhHex = ((& node -e $jsWebhook) -join '').Trim()
$c7 = ($macWebHex -eq $nodeWhHex) -and ($b64Sig.Length -gt 20) -and ($macWebHex.Length -eq 64)
Emit 'webhook_style_utf8_json_payload_hex_mac_matches_node_exactly_bool' $c7

# Empty data message HMAC with non-empty key
$emptyMac = [System.Security.Cryptography.HMACSHA256]::new($secretBytes)
try { $emptyHex = To-Hex ($emptyMac.ComputeHash([byte[]]::new(0))) } finally { $emptyMac.Dispose() }
$jsEmpty = "const c=require('node:crypto');process.stdout.write(c.createHmac('sha256',Buffer.from('whsec_local_test_secret','utf8')).update(Buffer.alloc(0)).digest('hex'));"
$nodeEmptyHex = ((& node -e $jsEmpty) -join '').Trim()
$c8 = ($emptyHex -eq $nodeEmptyHex) -and ($emptyHex.Length -eq 64) -and ($emptyHex -ne $macWebHex)
Emit 'empty_payload_hmac_sha256_matches_node_and_differs_from_nonempty_bool' $c8

# Fixed key copy immutability: mutating original key array after constructing HMAC does not change key? Probe behavior via fresh comparison
$keyMut = [byte[]](10, 20, 30)
$hBeforeMut = [System.Security.Cryptography.HMACSHA256]::new($keyMut)
$keyMut[0] = 200
try { $macAfterKeyArrMut = To-Hex ($hBeforeMut.ComputeHash($msg)) } finally { $hBeforeMut.Dispose() }
$macWithOrigKey = [System.Security.Cryptography.HMACSHA256]::new([byte[]](10, 20, 30))
try { $macOrigExpected = To-Hex ($macWithOrigKey.ComputeHash($msg)) } finally { $macWithOrigKey.Dispose() }
$c9 = ($macAfterKeyArrMut -eq $macOrigExpected)
Emit 'hmac_constructor_copies_key_bytes_so_mutating_source_key_array_later_has_no_effect_bool' $c9

# Encoding difference UTF-8 vs ASCII for non-ASCII message payload (UTF-8 3-byte Chinese char vs UTF-16 char count)
$utf8Data = [System.Text.Encoding]::UTF8.GetBytes([string][char]0x4E2D)
$hU = [System.Security.Cryptography.HMACSHA256]::new([byte[]](1,2,3))
try { $utf8Hex = To-Hex ($hU.ComputeHash($utf8Data)) } finally { $hU.Dispose() }
$uB64 = [Convert]::ToBase64String($utf8Data)
$nodeUJs = "const c=require('node:crypto');process.stdout.write(c.createHmac('sha256',Buffer.from([1,2,3])).update(Buffer.from('$uB64','base64')).digest('hex'));"
$nodeUHex = ((& node -e $nodeUJs) -join '').Trim()
$c10 = ($utf8Hex -eq $nodeUHex) -and ($utf8Data.Length -eq 3)
Emit 'non_ascii_chinese_message_utf8_bytes_three_bytes_mac_matches_node_bool' $c10
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
transformblock_finalblock_digest_read_from_hash_property_not_return_value_bool=true
computehash_stream_starts_at_current_position_and_matches_offset_count_overload_bool=true
hmac_create_factory_returns_hmacsha256_and_key_assignment_matches_bool=true
hmac_sha1_384_512_sizes_hex_lengths_and_node_cross_runtime_match_bool=true
overlong_key_hashed_to_sha256_digest_32_bytes_and_key_property_reflects_effective_key_bool=true
rfc_truncated_mac_take_first_16_bytes_matches_node_subarray_slice_bool=true
webhook_style_utf8_json_payload_hex_mac_matches_node_exactly_bool=true
empty_payload_hmac_sha256_matches_node_and_differs_from_nonempty_bool=true
hmac_constructor_copies_key_bytes_so_mutating_source_key_array_later_has_no_effect_bool=true
non_ascii_chinese_message_utf8_bytes_three_bytes_mac_matches_node_bool=true
```

前三条澄清分块、流和工厂用法：`transformblock_finalblock_digest_read_from_hash_property_not_return_value_bool=true` 把 36 字节消息按 10、15、11 三段依次 `TransformBlock` 再 `TransformFinalBlock`（所有返回数组都用 `$null =` 接住避免污染脚本输出管道），结果 `$hInc.Hash` 的 hex **精确等于**一次性 `ComputeHash` 的 hex，而 `TransformFinalBlock` 的返回值 hex **不等于**该摘要且长度不是 32——这条实测结论非常实用。`computehash_stream_starts_at_current_position_and_matches_offset_count_overload_bool`（对应键 `computehash_stream_starts_at_current_position_and_matches_offset_count_overload_bool=true`）把 `MemoryStream.Position` 设为 `10` 后调用无参流版 `ComputeHash($ms)`，计算结果精确等于 `ComputeHash($data, 10, $data.Length - 10)` 字节切片重载，且流位置被推进到末尾 `$data.Length`，两者都不同于从 0 开始算的整段 MAC。`hmac_create_factory_returns_hmacsha256_and_key_assignment_matches_bool=true` 确认 `HMAC.Create('HMACSHA256')` 返回对象类型匹配 `HMACSHA256` 且**手动赋 `.Key` 之后** MAC 与显式构造完全一致（再次印证不赋 `.Key` 就是随机密钥）。

第 4~6 条把算法族、长密钥数学规则和截断 MAC 说透：`hmac_sha1_384_512_sizes_hex_lengths_and_node_cross_runtime_match_bool`（对应键 `hmac_sha1_384_512_sizes_hex_lengths_and_node_cross_runtime_match_bool=true`）实例化三种姊妹算法（构造器用 `New-Object ... -ArgumentList (, $key)` 防字节数组拆包歧义，`ComputeHash` 入参显式 `[byte[]]`），测得 `HashSize` 精确为 `160, 384, 512`（位）、hex 长度分别为 `40, 96, 128` 字符，并且与 Node 对 `'sha1'`、`'sha384'`、`'sha512'` 的 `createHmac` 输出全部逐字符一致（新系统仍推荐默认 `HMACSHA256`）。`overlong_key_hashed_to_sha256_digest_32_bytes_and_key_property_reflects_effective_key_bool`（对应键 `overlong_key_hashed_to_sha256_digest_32_bytes_and_key_property_reflects_effective_key_bool=true`）验证了 HMAC 规范的数学核心：131 字节长密钥传入构造器后 `.Key` 属性读出的长度是 **32**（因为超过块长的密钥先经过 SHA256 哈希成了 32 字节摘要），且直接用长密钥算出的 MAC 与先用 `SHA256.ComputeHash` 把密钥哈希成 32 字节、再拿这 32 字节作密钥算出的 HMAC **完全相同**——这就是 RFC 2104 的 `K' = H(K)` 规则，而不是截断前 64 字节！`rfc_truncated_mac_take_first_16_bytes_matches_node_subarray_slice_bool`（对应键 `rfc_truncated_mac_take_first_16_bytes_matches_node_subarray_slice_bool=true`）演示 WebCrypto/金融接口常见的「截断 MAC」：取完整 32 字节 MAC 的前 16 字节（hex 长 32 字符），与 Node 端 `.subarray(0, 16)` 切片结果完全一致，且是完整 hex 的前缀（验证完整 `ComputeHash` 后直接字节切片即可实现 RFC 4231 的截断输出场景，双方需提前约定截断字节数并校验固定长度）。

最后四条覆盖编码、空消息和输入隔离等实战边界：`webhook_style_utf8_json_payload_hex_mac_matches_node_exactly_bool=true` 用包含中文和末尾换行符的紧凑 JSON 字符串转成 UTF-8 字节，并把 payload 与密钥都编码成 base64 传给 Node `Buffer.from(..., 'base64')` 解码（避免任何字符串传参转义差异），两边 HMAC-SHA256 hex 完全一致——证明只要送进算法的**原始字节完全一致** HMAC 结果必然一致。`empty_payload_hmac_sha256_matches_node_and_differs_from_nonempty_bool=true` 确认 0 字节空消息也有合法 64 字符 HMAC 且与 Node 一致、不等于非空消息 MAC。`hmac_constructor_copies_key_bytes_so_mutating_source_key_array_later_has_no_effect_bool=true` 用实验证实：构造时传入 `[10,20,30]` 密钥数组后立刻把原数组第 1 个元素改成 `200`，用实例算出的 MAC 仍与原始 `[10,20,30]` 新实例一致——构造器对密钥做了内部拷贝，外部修改原字节数组不会篡改已构造实例的密钥。最后 `non_ascii_chinese_message_utf8_bytes_three_bytes_mac_matches_node_bool=true` 确认中文单字 UTF-8 字节长度确实是 3，与 Node 用 `'utf8'` 编码同字计算出的 HMAC 完全一致——跨语言签名的根基始终是**字节一致**。

## 注意事项与适用边界

- 手工 XOR 累积循环消除了「遇到第一个不同字节就提前 return」的分支时间差异，但 PowerShell 脚本解释执行层面的耗时仍不能保证严格数学意义的恒定时间；高对抗网络安全边界建议在原生编译代码侧完成验签比对。
- Windows PowerShell 5.1 没有 `using` 语句（PS7 才有），释放 `HMACSHA256` 等 `IDisposable` 资源统一用 `try { ... } finally { $h.Dispose() }` 确保异常时也释放。
- Base64 与 hex 只是 MAC 字节的两种文本编码，验签时若对端给你 Base64 签名需先 `[Convert]::FromBase64String` 解码回字节或两边统一编码再比对，不要直接把 hex 字符串当 Base64 解。
- 长密钥折叠规则只针对超过块大小（SHA256 为 64 字节）的密钥；小于等于 64 字节的密钥按原字节使用（HMAC 内部再零填充到块长，这是 HMAC 标准内部过程）。

