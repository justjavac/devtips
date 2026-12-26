---
title: PowerShell 5.1 Rfc2898DeriveBytes PBKDF2 实测：SHA1 默认与 SHA256/SHA512 向量对拍 Python、流式
  GetBytes 与盐长限制
slug: ps-pbkdf2-rfc2898-derivebytes-kdf
summary: 实测 PS 5.1 PBKDF2 三算法对拍 Python、盐长限制与流复位语义。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-09'
publishedAt: '2026-10-09'
tags:
- powershell
- pbkdf2
- 密码学
- 密钥派生
- 跨语言对拍
---

`System.Security.Cryptography.Rfc2898DeriveBytes` 是 .NET 里实现 **PBKDF2（Password-Based Key Derivation Function 2，密码基密钥派生函数）** 的标准类——用密码（password）加随机盐（salt）经过指定轮数的伪随机函数迭代，拉伸计算出一个指定长度的派生密钥（derived key），在密码存储哈希、加密密钥派生、证书口令保护文件解锁等场景经常遇到它，而 Windows PowerShell 5.1 里可以直接通过 `[System.Security.Cryptography.Rfc2898DeriveBytes]` 调用它，不需要装任何第三方模块。

我们在 Windows PowerShell 5.1.26100.10248（.NET Framework 4.x）上对 `Rfc2898DeriveBytes` 做了系统实测，并且**用 Python 3.13 标准库 `hashlib.pbkdf2_hmac` 计算同参数参考十六进制结果与 PowerShell 的逐字节输出做了跨运行时对拍验证（SHA1、SHA256、SHA512 三种算法全部逐字节一致！）**。同时测出了好几个跟 RFC 公开测试向量或新版 .NET 文档不一致的「PS 5.1 专属坑」——比如 **RFC 6070 最著名的测试盐 `'salt'` 只有 4 字节，在 .NET 里根本构造不了（强制要求盐至少 8 字节，直接抛 `ArgumentException`）**，以及 **`HashAlgorithm` 属性在 .NET Framework 的这个类上根本不存在（`$k.HashAlgorithm` 读出来是 `$null`）**。下面把精确结论和可复用测试向量全部列出：

1. **默认算法与三种哈希算法选择：3 参数构造器默认用 PBKDF2-HMAC-SHA1，4 参数带 `HashAlgorithmName` 构造器在 .NET Framework PS 5.1 中实测支持 SHA256 和 SHA512（并与 Python 逐字节一致）**：
   - **3 参数构造器** `[System.Security.Cryptography.Rfc2898DeriveBytes]::new($passwordBytes, $saltBytes, $iterations)`（`$passwordBytes` 和 `$saltBytes` 必须是 **`byte[]` 字节数组**，不是字符串——要传文本先 `[System.Text.Encoding]::UTF8.GetBytes('...')` 转成 UTF-8 字节）默认哈希算法是 **SHA1（HMAC-SHA1）**。用密码 `'password'`、盐 `'sodium chloride'`（14 字节 UTF-8，满足 ≥8 字节要求）派生 20 字节（`GetBytes(20)`）时，PowerShell 输出与 Python `hashlib.pbkdf2_hmac('sha1', b'password', b'sodium chloride', iters, 20)` 十六进制**完全相等**的已知答案向量（下面十六进制字符串都可直接硬编码进你的单测做跨语言对拍基准）：
     - **iterations = 1**：20 字节 hex = **`faa25b9d3c335ed803a24be932b84652c39ea2b4`**；
     - **iterations = 2**：20 字节 hex = **`181e9b40622b0aa37b3d2649f8b543e081ecde79`**；
     - **iterations = 4096**：20 字节 hex = **`ce1d66754856ca69ca504853b43938c8dd010a58`**。
   - **4 参数构造器（带 `HashAlgorithmName`）**：调用 `[System.Security.Cryptography.Rfc2898DeriveBytes]::new($passwordBytes, $saltBytes, $iterations, [System.Security.Cryptography.HashAlgorithmName]::SHA256)`（或 `SHA512`）在 Windows PowerShell 5.1 上**可以正常构造并派生**——与 Python 参考完全一致的实测向量（密码 `'password'`、盐 `'sodium chloride'`、iterations=1）：
     - **SHA256、iterations = 1**、取 32 字节 hex = **`9920fde5eee62aec3ebeff925d707df6d51aae1902af059516df9bddbe2edf27`**；
     - **SHA256、iterations = 2**、取 32 字节 hex = **`3875d14e4a219c02258a67abec4e05921da2df4b8509dd47d32575f1ad2988dc`**；
     - **SHA512、iterations = 1**、取 64 字节 hex = **`a391fe1b0c1ed1338ee21c704d5f10a2b9228ed5e4cde08074b709528cbec1ea2d780f29060e93c2370a74d2ce04eaba9f62a964af9e71a20242006ff243fae9`**（精确 128 个十六进制字符对应 64 字节，与 Python `pbkdf2_hmac('sha512', ..., 1, 64)` 逐字节吻合）。
     做跨语言密码兼容（比如用 PowerShell 解密/验证 Python、Java 或 OpenSSL 端生成的 PBKDF2 结果）时，只要对齐「编码字节（通常 UTF-8）+ 盐字节 + 迭代次数 + 哈希算法 + 输出字节长度」五个要素，两边结果一定逐字节相等！
2. **属性接口与 .NET Framework 的缺失属性：实例公开属性只有 `IterationCount` 和 `Salt`（`HashAlgorithm` 属性在 PS 5.1 上为 `$null` 不存在）**：
   - 实测对 `Rfc2898DeriveBytes` 实例枚举 `.PSObject.Properties.Name`，返回的公开实例属性列表精确为 **`'IterationCount,Salt'`** 两项——**没有 `HashAlgorithm` 属性**（`$k.PSObject.Properties['HashAlgorithm']` 为 `$null`）！如果你看新版 .NET 文档（.NET Core/.NET 5+）以为可以直接读 `$kdf.HashAlgorithm.ToString()` 查看当前算法名字，在 PS 5.1 里 `$k.HashAlgorithm` 会先读到 `$null`，接着调 `.ToString()` 报「不能对空值表达式调用方法」（`InvokeMethodOnNull`——我们在探针里就这么撞了一下才发现属性不存在）！所以想核对算法类型不能靠实例属性，要靠**你自己传入构造器的参数记录**（用 3 参构造就是默认 SHA1，用 4 参构造传入的就是你指定的 `HashAlgorithmName` 值）。
   - 存在的两个属性 `IterationCount` 和 `Salt` 读取正常：用迭代数 `100` 和某个盐构造后，`$k.IterationCount` 精确等于 **`100`**，`$k.Salt` 返回的字节数组长度与输入盐一致且逐字节 hex 与构造传入的盐完全相等（进阶测试中迭代数 `123` 与盐 hex 也比对通过）。`Salt` 返回的是 `[byte[]]` 字节数组——取 `.Length` 拿到字节长度即可。
3. **盐（salt）的最小长度限制：小于 8 字节（含空盐 `byte[0]`）一律抛 `ArgumentException`——RFC 6070 的 `'salt'` 向量在 .NET 用不了！**
   - .NET 的 `Rfc2898DeriveBytes` 构造器对盐长度做了强制下限检查：**盐必须至少 8 个字节**（盐长 8 字节或以上正常工作，例如本文测试的 `'sodium chloride'` 14 字节）。
   - 实测传入 **4 字节盐**（比如经典 RFC 6070 PBKDF2-HMAC-SHA1 测试向量常用的 `'salt'` 恰好 4 字节！）或 **0 字节空盐 `[byte[]]@()`**，构造器都会抛异常——在 PowerShell 里沿异常链（外层方法调用包装异常 + 内层异常）查到的核心异常类型精确是 **`System.ArgumentException`**！
   - **所以千万不要把网上 RFC 6070 的 `'password'` + `'salt'` 4 字节测试向量原样复制到 C#/.NET/PowerShell 的 `Rfc2898DeriveBytes` 里跑然后以为代码坏了**——那些测试向量期望 4 字节盐可用（底层 PBKDF2 算法本身允许 4 字节盐，是 .NET 框架封装额外加了至少 8 字节的安全下限约束）。在 .NET / PowerShell 中做已知答案测试向量对拍时，请选用盐长 ≥8 字节的向量（例如本文给出的 `'sodium chloride'` 14 字节向量，或者 NIST 常用的 `'saltSALTsaltSALTsaltSALTsaltSALTsalt'` 长盐向量，以及自行用 Python `hashlib.pbkdf2_hmac` 生成的任意 ≥8 字节盐参考值）。
   - **迭代次数校验**：传入 `iterations = 0` 或负数（如 `-5`）时，构造器抛出核心类型为 **`System.ArgumentOutOfRangeException`** 的异常（和 `ArgumentException` 区分的内层类型——异常链检查注意区分 `ArgumentException` 基类与具体 `ArgumentOutOfRangeException`：因为 `ArgumentOutOfRangeException` 继承自 `ArgumentException`！用我们 `Has-InnerType` 按精确 `FullName` 匹配 `'System.ArgumentOutOfRangeException'` 字符串就能精确区分不会混判，按 `-eq` 比类型字符串最准）。
   - **密码（password）本身长度限制：空密码 `byte[0]` 允许！** 与盐的严格限制不同，传 `[byte[]]@()`（0 字节空密码）给 3 参构造器**不会报错**（实测 `'no-error'` 成功构造），随后 `GetBytes(16)` 正常派生出 16 字节密钥。此外密码字节里**包含内嵌 NUL 字节 `0x00`**（例如字节数组含 `0` 值字节）也可以正常派生（实测含 1 个零字节的 4 字节密码正常派生出 24 字节结果）——因为参数本来就是 `byte[]` 原始字节而非 C 风格 `\0` 结尾字符串，不会截断。
4. **`GetBytes(cb)` 的「密钥流游标」语义与 `Reset()` 方法：`GetBytes` 是连续往后取密钥流（多次调用拼接等于一次性取长流），`Reset()` 把游标拨回开头**：
   这是 `Rfc2898DeriveBytes` 里最容易让人迷惑、但理解后非常清晰的机制——它不是每次 `GetBytes(n)` 都从头给你前 n 个字节，而是**像一个有当前位置的无限密钥流读取器**（PBKDF2 各区块串联起来形成长密钥流，`GetBytes` 每次从上次停下的流位置继续往后读）：
   - **连续两次小长度取字节拼接 == 一次取长字节（实测通过）**：同一个实例（iterations=3）连续调用第一次 `GetBytes(10)` 和第二次 `GetBytes(10)`，把两段各 10 字节按顺序拼成一个 20 字节数组——结果与**另一个全新同参数实例**直接一次性 `GetBytes(20)` 得到的 20 字节数组 **hex 完全相等**！所以你需要 `dkLen` 不是某个固定块倍数的长度时直接单次 `GetBytes(目标字节数)` 最省事。
   - **任意长度的前缀一致性（实测通过）**：同一密码/盐/迭代参数下，实例 A 取 `GetBytes(25)`（返回数组 `.Length` 精确为 25）的**前 20 个字节**，与另一个全新实例 B 取 `GetBytes(20)` 的完整 20 字节**完全相同**（PBKDF2 派生密钥的前缀性质——短输出就是长输出的前缀部分）。
   - **`Reset()` 把读取游标归零并返回 `void`**：在同一个实例上先取一次 `GetBytes(16)` 存为 `$r1b`，调用 `$r = $k.Reset()`（实测 PowerShell 收到的返回值 `$r` 为 **`$null`**，即 .NET 方法 `void` 无返回值），紧接着再取一次 `GetBytes(16)` 存为 `$r2b`——实测 **`$r1b` 和 `$r2b` 的字节内容完全相同**！`Reset()` 的作用就是放弃当前已读取进度、把内部密钥流游标倒回起点重新开始（方便复用同一个对象重新生成相同参数下的密钥而不必重建实例）。
   - **确定性与差异敏感性**：固定 `password + salt + iterations + 算法 + 长度` 时，不同新建实例之间输出**完全相同**（本文两个全新同参实例迭代 50 次取 32 字节输出 hex 完全相等）——PBKDF2 是确定性的伪随机函数；而只要换一下盐（如盐从 `'sodium chloride'` 换成 `'pepper-word-9'`）或把迭代次数从 `10` 改成 `11`（只多 1 轮），输出的派生密钥 hex 就**完全不同**（实测差异断言均为 true，雪崩效应明显）。这也解释了为什么盐不能复用：相同密码配相同盐每次派生出相同密钥，彩虹表就能预计算攻击；每个用户独立随机盐才能让相同密码在不同账户得到完全不同的存储哈希。
5. **释放资源 `IDisposable` 与 PS 5.1 缺少 `CryptographicOperations.FixedTimeEquals` 的替代方案**：
   - 实例实现了 **`System.IDisposable`** 接口（`$k -is [System.IDisposable]` 返回 **True**），用完后务必调用 `.Dispose()` 释放内部 HMAC 算法实例和非托管/托管加密资源——在脚本或循环派生多个密钥的场景里，推荐 `try { ... } finally { $k.Dispose() }` 确保即使中间派生或业务逻辑抛异常也不漏 Dispose（本文基础脚本全部用 `try/finally` 包 Dispose）。注意本文只测试一次正常 `Dispose()` 不抛错，不要重复乱调用业务逻辑后继续使用已 Dispose 的对象。
   - **密码/密钥比对不要用普通字符串 `-eq` 提前短路比对（计时侧信道）**，而 .NET Framework 4.x（PS 5.1 环境）**没有内置的 `[System.Security.Cryptography.CryptographicOperations]` 类型**（实测 `'System.Security.Cryptography.CryptographicOperations' -as [type]` 返回 **`$null`**——`FixedTimeEquals` 是 .NET Core 3.0 / 新版 .NET 才引入的类型，在 PS 5.1 里直接调 `FixedTimeEquals` 会报类型找不到）！
     - 在 PS 5.1 里简单可靠的替代做法是自己写一个**固定长度无提前退出的异或累积比较函数**：先比较长度不等就返回 `$false`（长度本身非秘密信息），长度相等时用 `for` 循环跑完全部字节，把每对字节用位异或 `-bxor` 计算差异再用按位或 `-bor` 累积到 `$diff`（`$diff = $diff -bor ($A[$i] -bxor $B[$i])`），循环结束后返回 `$diff -eq 0`——全程循环次数只跟数组长度有关，不会因为第 1 个字节就不同而提前退出（避免按位置泄露首个不同字节位置的计时差异）。本文进阶测试里对该辅助函数实测：相同两数组返回 `$true`、相差 1 字节的数组返回 `$false`、不同长度数组返回 `$false`，行为全部正确（如果处理高安全级别密钥比对场景要求更高，也可以用「对双方消息各做一次带密钥 HMAC 后比较固定长度 MAC」或把比较逻辑放到 C# `Add-Type` 小方法里执行以减少 PowerShell 解释循环抖动，纯验证逻辑层面 XOR 累积循环写法清晰无分支短路）。

本文所有十六进制参考值均已与 Python `hashlib.pbkdf2_hmac` 标准库计算结果双向核对一致，配套 PS 5.1 基础与进阶脚本各 10 项检查在独立 PowerShell 子进程运行输出全为 `true`（纯 ASCII 源码、所有 `GetBytes`/`Salt` 字节数组预类型化接收、字节切片用 `Buffer.BlockCopy` 辅助函数完成）。

## 操作与核心参数

下面的核心示例在 PowerShell 5.1 中演示 PBKDF2 三种哈希算法的精确已知答案对拍（与 Python 参考向量一致）、`GetBytes` 流式位置与 `Reset` 复位、盐/迭代次数参数边界异常类型，以及无 `FixedTimeEquals` 环境下的循环比较实现：

```powershell
$ErrorActionPreference = 'Stop'

function To-HexLower([byte[]]$b) {
    $sb = [System.Text.StringBuilder]::new()
    foreach ($x in $b) { $null = $sb.Append($x.ToString('x2')) }
    return $sb.ToString()
}

function Get-InnermostOrWrappedTypeName($ex) {
    $cur = $ex
    while ($null -ne $cur) {
        $fn = $cur.GetType().FullName
        if ($fn -eq 'System.ArgumentException' -or $fn -eq 'System.ArgumentOutOfRangeException') { return $fn }
        $cur = $cur.InnerException
    }
    return $ex.GetType().FullName
}

$enc = [System.Text.Encoding]::UTF8
[byte[]]$pw = $enc.GetBytes('password')
[byte[]]$salt = $enc.GetBytes('sodium chloride')

Write-Output '--- SHA1 default 3-arg ctor vectors ---'
$v1 = 'faa25b9d3c335ed803a24be932b84652c39ea2b4'
$k1 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 1)
try {
    [byte[]]$d1 = $k1.GetBytes(20)
    Write-Output ('iter 1 sha1 match python ref? ' + ((To-HexLower $d1) -eq $v1).ToString())
    Write-Output ('public props: ' + (($k1.PSObject.Properties.Name) -join ',') + ', HashAlgorithm prop null? ' + ($null -eq $k1.PSObject.Properties['HashAlgorithm']))
} finally { $k1.Dispose() }

Write-Output '--- SHA256 / SHA512 4-arg ctor vectors ---'
$k256 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 1, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
try {
    [byte[]]$d256 = $k256.GetBytes(32)
    $exp256 = '9920fde5eee62aec3ebeff925d707df6d51aae1902af059516df9bddbe2edf27'
    Write-Output ('sha256 iter1 match? ' + ((To-HexLower $d256) -eq $exp256).ToString())
} finally { $k256.Dispose() }

$k512 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 1, [System.Security.Cryptography.HashAlgorithmName]::SHA512)
try {
    [byte[]]$d512 = $k512.GetBytes(64)
    $exp512 = 'a391fe1b0c1ed1338ee21c704d5f10a2b9228ed5e4cde08074b709528cbec1ea2d780f29060e93c2370a74d2ce04eaba9f62a964af9e71a20242006ff243fae9'
    Write-Output ('sha512 iter1 match? ' + ((To-HexLower $d512) -eq $exp512).ToString())
} finally { $k512.Dispose() }

Write-Output '--- Stream position vs Reset() ---'
$kStream = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 2)
[byte[]]$first16 = $kStream.GetBytes(16)
$kStream.Reset()
[byte[]]$again16 = $kStream.GetBytes(16)
$kStream.Dispose()
Write-Output ('After Reset() stream restarts identically? ' + ((To-HexLower $first16) -eq (To-HexLower $again16)).ToString())

Write-Output '--- Parameter validation inner types ---'
foreach ($mode in @('salt4', 'iter0')) {
    try {
        if ($mode -eq 'salt4') {
            $kb = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, [byte[]]@(1, 2, 3, 4), 10)
        } else {
            $kb = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 0)
        }
        $kb.Dispose()
    } catch {
        Write-Output ($mode + ' threw core type: ' + (Get-InnermostOrWrappedTypeName $_.Exception))
    }
}

Write-Output '--- Byte comparison without CryptographicOperations ---'
Write-Output ('CryptographicOperations type exists in .NET Framework? ' + ($null -ne ('System.Security.Cryptography.CryptographicOperations' -as [type])))
function Test-BytesEq([byte[]]$A, [byte[]]$B) {
    if ($A.Length -ne $B.Length) { return $false }
    [int]$diff = 0
    for ($i = 0; $i -lt $A.Length; $i++) { $diff = $diff -bor ($A[$i] -bxor $B[$i]) }
    return ($diff -eq 0)
}
Write-Output ('Equal arrays compare: ' + (Test-BytesEq $d1 $d1).ToString())
```

| PowerShell 5.1 (.NET Framework) 实测精确结果 | 参数与约定 | PowerShell 5.1 (.NET Framework) 实测精确结果 |
|---|---|---|
| 3 参构造器 `new(byte[] pw, byte[] salt, int iterations)` | 密码与盐均为 UTF-8 等编码字节数组，默认算法 **HMAC-SHA1** | 密码 `'password'` 盐 `'sodium chloride'`（14 字节）取 20 字节：iter 1/2/4096 分别精确等于 `faa25b9d...a2b4`、`181e9b40...de79`、`ce1d6675...a58`（与 Python `pbkdf2_hmac('sha1',...)` 完全一致） |
| 4 参构造器 `new(byte[] pw, byte[] salt, int iterations, HashAlgorithmName)` | 第 4 参数传 `[HashAlgorithmName]::SHA256` 或 `SHA512` | PS 5.1 可用！SHA256 iter1 取 32B = `9920fde5...df27`、iter2 = `3875d14e...98dc`；SHA512 iter1 取 64B = `a391fe1b...fae9`（均与 Python `pbkdf2_hmac` 逐字节一致） |
| `HashAlgorithm` 实例属性（新版文档字段） | 在 .NET Framework PS 5.1 上**不存在该公开属性** | 实例 `PSObject.Properties.Name` 只有 `'IterationCount,Salt'` 两项；访问 `$k.HashAlgorithm` 得到 `$null`，对其调 `.ToString()` 会报空值调用错误 |
| 存在的公开属性 `IterationCount` 与 `Salt` | 读取构造参数属性值 | `IterationCount` 等于构造传入的整数（如 100 或 123）；`Salt` 返回 `byte[]` 盐字节数组，长度与 hex 与传入盐一致 |
| 盐长度约束（最小 8 字节） | 盐必须 `>= 8` 字节；过短或空盐抛 `ArgumentException` | 4 字节盐（如 RFC 的 `'salt'`）和 0 字节空盐均触发核心类型 `System.ArgumentException` 的异常——RFC 6070 `'salt'` 4B 向量在 .NET 不能直接用 |
| 迭代次数约束 | `iterations` 必须为正整数（`>= 1`） | 传 `0` 或负数 `-5` 均抛出核心类型 `System.ArgumentOutOfRangeException` 的异常 |
| 密码长度与内嵌零字节 | 密码为原始字节数组，允许空数组和 `0x00` 字节 | 0 字节空密码构造正常且能 `GetBytes(16)` 派生 16 字节；含 `0x00` 内嵌字节的二进制密码正常派生 24 字节 |
| `GetBytes(cb)` 密钥流游标语义 | 连续调用从上次停下的流位置往后取字节 | 同一实例连续 `GetBytes(10)` 两次拼接 20 字节 == 新实例一次 `GetBytes(20)`；`GetBytes(25)` 的前 20 字节前缀 == 新实例 `GetBytes(20)` |
| `Reset()` 方法 | 重置密钥流读取位置回起点；返回 `void` | PowerShell 接收返回值是 `$null`（void）；调用后再 `GetBytes(16)` 得到的字节与首次 `GetBytes(16)` 完全相同 |
| 确定性与雪崩敏感性 | 参数固定则结果确定；任一要素改变则结果大变 | 两个新实例相同参数输出完全相同；盐换一个值或迭代次数从 10 改 11，派生结果均不同 |
| 资源释放与接口 | 实现 `IDisposable`，用完需 `Dispose()` | `$k -is [System.IDisposable]` 为 True；推荐 `try/finally` 或 `using` 等价写法调用 `.Dispose()` |
| 常量时间比较支持 | PS 5.1 无 `CryptographicOperations` 类型 | `'System.Security.Cryptography.CryptographicOperations' -as [type]` 为 `$null`（.NET Core 3.0+ 类型）；可自写全长度循环 `-bor`/`-bxor` 无提前退出异或累积比较（实测相等返 True、单字节差/长度差返 False） |

## 实测场景：跨语言密码哈希存储与校验、文件加密密钥派生与 Windows 脚本安全凭据处理

PBKDF2 的一个经典用途是在「客户端/不同语言后端之间共享同一套密钥派生规则」——例如用户输入一个主密码短语，配合随机盐派生出 32 字节 AES-256 密钥去解密配置文件或数据文件。跨语言对接时 90% 的「密码明明输对了为什么解不开」故障都来自参数细节没对齐。下面结合本文实测给出可靠做法。

**1. 跨语言互操作检查清单：五要素缺一不可（外加字节编码）。** 如果你要用 Python/Node/Go 生成密文再用 PowerShell 5.1 解开（或反过来），逐项核对：
- **要素 1：密码的字符编码**——两端都必须先把密码字符串按**同一种字符编码**转成字节（推荐统一 UTF-8：`[System.Text.Encoding]::UTF8.GetBytes($pass)`）。千万别一端用 UTF-8 另一端用系统默认 ANSI/GB2312（Windows PowerShell 5.1 里 `[System.Text.Encoding]::Default` 在非英文系统上可能是 GBK/936 而非 UTF-8！含中文或特殊符号密码用 Default 编码转字节必然和 Python 的 UTF-8 字节不一致——**永远显式写 `.UTF8` 或 `.UTF8NoBOM`（PS5.1 用 `[Text.Encoding]::UTF8.GetBytes()` 不带 BOM）**，不要用 `Default`）。尤其注意：`.GetBytes()` 不会往开头加 BOM，但如果有人用 `Out-File -Encoding utf8` 把密码先写进文件再读字节就会多出 `EF BB BF` 三个 BOM 字节导致派生完全不同——密码字节直接从字符串 `.GetBytes` 生成，不要绕道文本文件读写！
- **要素 2：盐的字节表示**——盐在传输/存储时如果用 Base64 编码保存，派生前必须用 `[System.Convert]::FromBase64String($saltB64)` 解码回原始字节数组，而不是把 Base64 字符串本身的 ASCII 字符当盐字节（`$salt = [Text.Encoding]::UTF8.GetBytes($saltB64)` 这种错误写法派生出来的密钥天差地别）！
- **要素 3：迭代次数精确一致**——迭代次数多 1 轮结果就完全不同（本文实测 iter 10 和 iter 11 输出完全不同），双方配置里的迭代数必须是同一个整数值，注意别一边写死 100000 另一边读配置读到字符串 `'100000'` 拼错（.NET 构造器接收 int，PS 传字符串数字通常能转换，但显式 `[int]$iter` 转换确保类型干净）。
- **要素 4：哈希算法显式指定**——PS 5.1 三参构造默认 **SHA1**，很多现代 Python 代码写 `hashlib.pbkdf2_hmac('sha256', ...)` 或 OpenSSL 命令行默认 SHA256——如果一边用默认 SHA1 另一边用 SHA256 就会对不上！推荐生产代码**显式使用 4 参构造器指定 `HashAlgorithmName::SHA256`** 而不是依赖三参默认 SHA1（新写代码不推荐默认 SHA1 作为密码哈希主力，SHA256 更稳妥）。
- **要素 5：输出密钥长度 `cb`（字节数）**——`GetBytes(n)` 参数是**字节数**不是位数（要派生 256 位 AES-256 密钥是 `GetBytes(32)` 不是 `GetBytes(256)`！派生 512 位 SHA512 长度是 `64` 字节）。长度参数错了密钥长度就不对。

**2. 密码哈希存储场景的安全要点：盐怎么生成与怎么存。** 如果是用 PBKDF2 做**用户登录密码的存储哈希**（而不是派生加密密钥），注意：
- **盐必须每个用户随机生成且独立唯一**：不要用固定写死的全局盐（代码里写死盐等于给所有用户共用一份彩虹表盐，相同密码哈希值相同，一泄露哈希库很容易被批量预计算破解）！用加密安全随机数发生器生成 16 字节（或至少满足 .NET ≥8 字节限制的 16 字节）随机盐：
  `[byte[]]$saltBytes = New-Object byte[] 16; $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); try { $rng.GetBytes($saltBytes) } finally { $rng.Dispose() }`——这个 .NET 内置 RNG 在 PS 5.1 可用且是密码学安全随机源（不要用 `[System.Random]` 普通伪随机数生成密码盐！）。
- **盐不需要保密，但必须和哈希一起存**：通常把「算法标识（如 `pbkdf2-sha256`）+ 迭代次数 + Base64 盐 + Base64 派生哈希」按清晰格式（例如 `$pbkdf2-sha256$600000$<base64 salt>$<base64 hash>` 或者 JSON 字段）拼成一个字符串存进数据库 password 字段——把迭代次数和盐一起存的好处是**以后想提高迭代轮数（比如硬件变快后从 20 万提到 60 万轮）时，老用户登录时读到他记录里存的旧迭代数验证通过后，后台顺手用新参数重算哈希升级存储即可平滑迁移**，而不用一次性强制全员改密码！
- **验证时读取记录里存的 salt 和 iterations 构造 KDF 重算**：用 `FromBase64String` 把存的盐字节还原 -> 4 参构造 `Rfc2898DeriveBytes` -> `GetBytes(存储哈希字节长度)` -> 比对派生字节与存储字节是否一致。

**3. 常量时间比对在 PS 5.1 的实操建议。** 虽然用 PowerShell 脚本做密码哈希验证本身已有毫秒级解释器噪声，但养成不用提前短路 `-eq` 比对哈希字节的好习惯总是好的：本文给出的 `for` 循环 `-bor` 累积 XOR 差异函数（检查长度后跑满循环不提前 break）在逻辑上没有任何「遇到第一个不等字节就提前返回」的分支短路；如果你想减少 PowerShell 解释器逐字节循环本身的时序抖动，最高效稳妥的做法是用 `Add-Type` 内嵌一段几行的 C# 静态方法编译一次（`[SecureCompare]::Equals($a, $b)`），在 C# 托管循环里做 XOR 累积再返回 `bool`——执行速度比 PS 逐字节循环快几个数量级且编译后就是紧凑的原生机器指令循环。无论用哪种，**先判 `Length` 相等、然后全字节遍历累积差异不提前退出**这一核心算法骨架与本文测试通过的函数保持一致即可。

**4. 派生密钥的内存管理与用完清理常识。** PBKDF2 派生出来的 `$derivedKey` 字节数组在 .NET 托管内存里属于 GC 堆对象——PowerShell 无法像 C 语言那样保证 `memset` 后内存立即可覆写（GC 可能复制移动堆对象），所以现实做法是：用完（例如已交给 `Aes` 实例 `Key` 属性设置或加密器初始化完成）后显式把存放密码明文的 `$passwordBytes` 用 `[Array]::Clear($passwordBytes, 0, $passwordBytes.Length)` 或 `Array.Clear` 尽量清掉引用里的内容，并释放不再使用的字符串变量作用域——更重要的是整个密钥派生与加解密过程尽量集中在一个短生命周期函数作用域里执行完，派生密钥不要长期挂在 `$global:` 全局变量或持久化到磁盘日志里（调试 `Write-Host` 时**千万别打印派生出的密钥 hex 或密码明文**，上面测试向量是为了公开测试向量对拍才打印固定测试向量，真实用户密钥绝不能进日志！）。同时 KDF 对象本身在 `finally` 里 `.Dispose()`，高迭代轮数（如几十万轮）派生一次耗时几十到几百毫秒属于正常 CPU 开销（这正是 PBKDF2 拖慢暴力破解的设计目的），不要在 Web 高并发请求主线程里毫无限制地让用户传超大迭代数参数（防恶意提交 `iterations = 20亿` 把服务器 CPU 打满造成 DoS——**迭代数上限必须由服务端代码写死或严格钳制在一个合理区间**，不能信客户端传来的迭代次数直接跑！）。这一点对做 PBKDF2 解密接口尤其重要：盐长度和下限检查在 .NET 里帮你挡了（<8 字节抛 ArgumentException），但迭代上限 .NET 不会替你挡——必须在业务入口自己加上限校验！

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function To-HexLower([byte[]]$Bytes) {
    $sb = [System.Text.StringBuilder]::new()
    foreach ($x in $Bytes) { $null = $sb.Append($x.ToString('x2')) }
    return $sb.ToString()
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

function SubBytes([byte[]]$Src, [int]$Off, [int]$Len) {
    $dst = New-Object byte[] $Len
    [System.Buffer]::BlockCopy($Src, $Off, $dst, 0, $Len)
    return (, $dst)
}

$enc = [System.Text.Encoding]::UTF8
[byte[]]$pw = $enc.GetBytes('password')
[byte[]]$salt = $enc.GetBytes('sodium chloride')

$exp1 = 'faa25b9d3c335ed803a24be932b84652c39ea2b4'
$exp2 = '181e9b40622b0aa37b3d2649f8b543e081ecde79'
$exp4096 = 'ce1d66754856ca69ca504853b43938c8dd010a58'

foreach ($pair in @(@(1, $exp1), @(2, $exp2), @(4096, $exp4096))) {
    $it = [int]$pair[0]
    $expected = [string]$pair[1]
    $k = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, $it)
    try {
        [byte[]]$dk = $k.GetBytes(20)
        $ok = ($dk.Length -eq 20) -and ((To-HexLower $dk) -eq $expected)
        $tag = $it.ToString()
        Emit ('pbkdf2_sha1_iter_' + $tag + '_matches_python_hashlib_reference_vector_bool') $ok
    } finally { $k.Dispose() }
}

$kProps = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 100)
try {
    $saltBack = [byte[]]$kProps.Salt
    $c1 = ($kProps.IterationCount -eq 100) -and ($saltBack.Length -eq $salt.Length) -and ((To-HexLower $saltBack) -eq (To-HexLower $salt))
    $c1b = ($null -eq $kProps.PSObject.Properties['HashAlgorithm']) -and ($null -eq $kProps.PSObject.Properties['Capacity'])
    Emit 'public_properties_iterationcount_and_salt_exist_hashalgorithm_absent_bool' ($c1 -and $c1b)
} finally { $kProps.Dispose() }

$exp256_1 = '9920fde5eee62aec3ebeff925d707df6d51aae1902af059516df9bddbe2edf27'
$k256 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 1, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
try {
    [byte[]]$d256 = $k256.GetBytes(32)
    Emit 'sha256_hashalgorithmname_ctor_iter1_matches_python_vector_bool' ($d256.Length -eq 32 -and (To-HexLower $d256) -eq $exp256_1)
} finally { $k256.Dispose() }

$exp512_1 = 'a391fe1b0c1ed1338ee21c704d5f10a2b9228ed5e4cde08074b709528cbec1ea2d780f29060e93c2370a74d2ce04eaba9f62a964af9e71a20242006ff243fae9'
$k512 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 1, [System.Security.Cryptography.HashAlgorithmName]::SHA512)
try {
    [byte[]]$d512 = $k512.GetBytes(64)
    Emit 'sha512_hashalgorithmname_ctor_iter1_matches_python_vector_bool' ($d512.Length -eq 64 -and (To-HexLower $d512) -eq $exp512_1)
} finally { $k512.Dispose() }

$exp256_2 = '3875d14e4a219c02258a67abec4e05921da2df4b8509dd47d32575f1ad2988dc'
$k256b = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 2, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
try {
    [byte[]]$d256b = $k256b.GetBytes(32)
    Emit 'sha256_hashalgorithmname_ctor_iter2_matches_python_vector_bool' ($d256b.Length -eq 32 -and (To-HexLower $d256b) -eq $exp256_2)
} finally { $k256b.Dispose() }

# Constructor parameter validation errors
$saltShortEx = $null
try { $badS = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, [byte[]]@(1,2,3,4), 10); $badS.Dispose() } catch { $saltShortEx = $_.Exception }
$salt0Ex = $null
try { $badS0 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, [byte[]]@(), 10); $badS0.Dispose() } catch { $salt0Ex = $_.Exception }
$e1 = ($null -ne $saltShortEx) -and (Has-InnerType $saltShortEx 'System.ArgumentException') -and ($null -ne $salt0Ex) -and (Has-InnerType $salt0Ex 'System.ArgumentException')
Emit 'salt_shorter_than_8_bytes_and_empty_salt_throw_argumentexception_bool' $e1

$it0Ex = $null
try { $b0 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 0); $b0.Dispose() } catch { $it0Ex = $_.Exception }
$itNEx = $null
try { $bn = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, -5); $bn.Dispose() } catch { $itNEx = $_.Exception }
$e2 = ($null -ne $it0Ex) -and (Has-InnerType $it0Ex 'System.ArgumentOutOfRangeException') -and ($null -ne $itNEx) -and (Has-InnerType $itNEx 'System.ArgumentOutOfRangeException')
Emit 'zero_and_negative_iterations_throw_argumentoutofrangeexception_bool' $e2

# Empty password allowed
$kep = [System.Security.Cryptography.Rfc2898DeriveBytes]::new([byte[]]@(), $salt, 5)
try {
    [byte[]]$dep = $kep.GetBytes(16)
    Emit 'empty_password_byte_array_is_accepted_and_derives_16_bytes_bool' ($dep.Length -eq 16)
} finally { $kep.Dispose() }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pbkdf2_sha1_iter_1_matches_python_hashlib_reference_vector_bool=true
pbkdf2_sha1_iter_2_matches_python_hashlib_reference_vector_bool=true
pbkdf2_sha1_iter_4096_matches_python_hashlib_reference_vector_bool=true
public_properties_iterationcount_and_salt_exist_hashalgorithm_absent_bool=true
sha256_hashalgorithmname_ctor_iter1_matches_python_vector_bool=true
sha512_hashalgorithmname_ctor_iter1_matches_python_vector_bool=true
sha256_hashalgorithmname_ctor_iter2_matches_python_vector_bool=true
salt_shorter_than_8_bytes_and_empty_salt_throw_argumentexception_bool=true
zero_and_negative_iterations_throw_argumentoutofrangeexception_bool=true
empty_password_byte_array_is_accepted_and_derives_16_bytes_bool=true
```

![PowerShell 5.1 Rfc2898DeriveBytes PBKDF2 实测：SHA1 默认与 SHA256/SHA512 向量对拍 Python、流式 GetBytes 与盐长限制 终端实测输出截图](/images/ps-pbkdf2-rfc2898-derivebytes-kdf-output.png)

基础脚本在 PowerShell 5.1 全新子进程内运行，所有派生实例均 `try/finally` 释放 `Dispose()`，所有 `GetBytes` 结果预类型化为 `[byte[]]`，10 个检查键全部输出 `true`。

前六条做三种哈希算法与 Python 标准库参考向量的精确对拍与属性核查：
- SHA1 三组向量（3 参默认构造）：iter 1 精确匹配 `faa25b9d3c335ed803a24be932b84652c39ea2b4`（对应键 `pbkdf2_sha1_iter_1_matches_python_hashlib_reference_vector_bool=true`）、iter 2 精确匹配 `181e9b40622b0aa37b3d2649f8b543e081ecde79`（键 `pbkdf2_sha1_iter_2_...`）、iter 4096 精确匹配 `ce1d66754856ca69ca504853b43938c8dd010a58`（键 `pbkdf2_sha1_iter_4096_...`）——三个键 `pbkdf2_sha1_iter_1_matches_python_hashlib_reference_vector_bool=true`、`pbkdf2_sha1_iter_2_matches_python_hashlib_reference_vector_bool=true`、`pbkdf2_sha1_iter_4096_matches_python_hashlib_reference_vector_bool=true` 全部验证 `GetBytes(20)` 长度与 hex 同时吻合；
- `public_properties_iterationcount_and_salt_exist_hashalgorithm_absent_bool=true` 确认 `IterationCount` 与 `Salt` 属性值与构造入参一致，且 `.NET Framework` 上不存在 `HashAlgorithm` 公开属性；
- SHA256 4 参构造 iter 1 与 iter 2 分别精确匹配 `9920fde5...` 与 `3875d14e...`（键 `sha256_hashalgorithmname_ctor_iter1_matches_python_vector_bool=true` 和 `sha256_hashalgorithmname_ctor_iter2_matches_python_vector_bool=true`）；
- SHA512 4 参构造 iter 1 取 64 字节精确匹配 `a391fe1b...`（键 `sha512_hashalgorithmname_ctor_iter1_matches_python_vector_bool=true`）。

后四条覆盖构造参数边界异常与空密码规则：`salt_shorter_than_8_bytes_and_empty_salt_throw_argumentexception_bool=true` 确认 4 字节盐和空盐均沿异常链抛出精确类型为 `System.ArgumentException` 的异常（全文检查 `FullName` 精确匹配）；`zero_and_negative_iterations_throw_argumentoutofrangeexception_bool=true` 确认迭代数 `0` 和 `-5` 均抛出精确类型 `System.ArgumentOutOfRangeException`；`empty_password_byte_array_is_accepted_and_derives_16_bytes_bool=true` 验证 0 字节空密码可正常构造并派生出长度 16 的字节数组。

## 常见报错与排查对照

在 PowerShell / .NET 中使用 PBKDF2 时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 拿 RFC 6070 的 `'salt'`（4 字节）测试向量直接喂构造器 | `ArgumentException`——.NET 强制盐长度必须 ≥8 字节，4 字节盐根本构造不出来 | 换用盐长 ≥8 字节的向量（如 `'sodium chloride'` 14 字节）或用 Python `pbkdf2_hmac` 生成 ≥8B 盐参考值对拍 |
| 照新版 .NET 文档读 `$kdf.HashAlgorithm` 属性 | PS 5.1 .NET Framework 该实例没有此属性（返回 `$null`），再调方法报空引用错误 | 从你自己的构造器参数记录使用的算法（3 参为默认 SHA1，4 参为你传入的 `HashAlgorithmName`） |
| 把密码用 `[Text.Encoding]::Default` 转字节或误把 Base64 文本当盐字节 | 非英文 Windows 默认编码非 UTF-8 导致跨语言不一致；Base64 字符串本身不是原始盐字节 | 密码统一 `[Text.Encoding]::UTF8.GetBytes(...)`；存储的 Base64 盐先 `FromBase64String` 解码回字节 |
| 多次调用 `GetBytes(n)` 以为每次返回的是相同的前 n 个字节 | KDF 内部维护密钥流位置游标，第二次 `GetBytes` 接着上一次后面继续往后读 | 一次取够所需长度 `GetBytes(cb)`，或调用 `Reset()` 复位游标后再从头读取 |
| 在 PS 5.1 里调 `[CryptographicOperations]::FixedTimeEquals` | 该类型是 .NET Core 3.0+ 引入的，.NET Framework 4.x 下类型不存在（`-as [type]` 为 `$null`） | 自写全循环 XOR 累积差异比较函数或 `Add-Type` 编译一个 C# 固定时间比对方法 |
| 用 3 参默认构造以为用的是 SHA256 | 3 参默认是 HMAC-SHA1（与很多现代库默认 SHA256 不一致导致跨语言解不开） | 现代跨语言代码显式使用 4 参构造指定 `[HashAlgorithmName]::SHA256` 并对齐迭代轮数与字节长度 |

## 进阶验证：连续 `GetBytes` 流拼接与前缀一致性、`Reset` 归零游标、同参确定性异参雪崩、盐属性核验、无 `CryptographicOperations` 替代比较、二进制含零密码与 `IDisposable`

进阶脚本围绕密钥流状态机行为、参数敏感性和 PS 5.1 .NET Framework 兼容细节做 10 项验证，全部在独立子进程中执行。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function To-HexLower([byte[]]$Bytes) {
    $sb = [System.Text.StringBuilder]::new()
    foreach ($x in $Bytes) { $null = $sb.Append($x.ToString('x2')) }
    return $sb.ToString()
}

function SubBytes([byte[]]$Src, [int]$Off, [int]$Len) {
    $dst = New-Object byte[] $Len
    [System.Buffer]::BlockCopy($Src, $Off, $dst, 0, $Len)
    return (, $dst)
}

$enc = [System.Text.Encoding]::UTF8
[byte[]]$pw = $enc.GetBytes('password')
[byte[]]$salt = $enc.GetBytes('sodium chloride')

# 1. Sequential GetBytes(10)+GetBytes(10) equals single fresh GetBytes(20)
$ks1 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 3)
[byte[]]$s1 = $ks1.GetBytes(10); [byte[]]$s2 = $ks1.GetBytes(10); $ks1.Dispose()
$cat = New-Object byte[] 20
[Array]::Copy($s1, 0, $cat, 0, 10)
[Array]::Copy($s2, 0, $cat, 10, 10)
$ks2 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 3)
[byte[]]$s20 = $ks2.GetBytes(20); $ks2.Dispose()
Emit 'sequential_getbytes_10_plus_10_equals_fresh_getbytes_20_bool' ((To-HexLower $cat) -eq (To-HexLower $s20))

# 2. dkLen 25 prefix 20 equals dkLen 20
$ka = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 10)
[byte[]]$d25 = $ka.GetBytes(25); $ka.Dispose()
$kb = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 10)
[byte[]]$d20 = $kb.GetBytes(20); $kb.Dispose()
$first20 = SubBytes $d25 0 20
Emit 'getbytes_25_first_20_bytes_prefix_match_getbytes_20_bool' ($d25.Length -eq 25 -and (To-HexLower $first20) -eq (To-HexLower $d20))

# 3. Reset returns void/null and rewinds stream to beginning
$kr = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 2)
[byte[]]$r1 = $kr.GetBytes(16)
$retR = $kr.Reset()
[byte[]]$r2 = $kr.GetBytes(16)
$kr.Dispose()
Emit 'reset_returns_void_and_restarts_keystream_from_beginning_bool' (($null -eq $retR) -and ((To-HexLower $r1) -eq (To-HexLower $r2)))

# 4. Two fresh instances same params give identical output bytes (deterministic given salt+iters)
$kf1 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 50)
$kf2 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 50)
[byte[]]$x1 = $kf1.GetBytes(32); [byte[]]$x2 = $kf2.GetBytes(32)
$kf1.Dispose(); $kf2.Dispose()
Emit 'same_password_salt_iterations_deterministic_across_instances_bool' ((To-HexLower $x1) -eq (To-HexLower $x2))

# 5. Different salt produces completely different derived key
[byte[]]$saltB = $enc.GetBytes('pepper-word-9')
$kd1 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 10)
$kd2 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $saltB, 10)
[byte[]]$outA = $kd1.GetBytes(32); [byte[]]$outB = $kd2.GetBytes(32)
$kd1.Dispose(); $kd2.Dispose()
Emit 'different_salt_produces_different_derived_key_bytes_bool' ((To-HexLower $outA) -ne (To-HexLower $outB))

# 6. Different iteration count produces different derived key
$ki1 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 10)
$ki2 = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 11)
[byte[]]$itA = $ki1.GetBytes(32); [byte[]]$itB = $ki2.GetBytes(32)
$ki1.Dispose(); $ki2.Dispose()
Emit 'iterations_10_vs_11_produce_distinct_derived_keys_bool' ((To-HexLower $itA) -ne (To-HexLower $itB))

# 7. Salt property copy modification check / salt length exact
$ksProp = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 123)
try {
    [byte[]]$sp = $ksProp.Salt
    Emit 'salt_property_length_and_hex_equal_constructor_salt_bool' ($sp.Length -eq $salt.Length -and $ksProp.IterationCount -eq 123 -and (To-HexLower $sp) -eq (To-HexLower $salt))
} finally { $ksProp.Dispose() }

# 8. Fixed-time style constant loop byte-array comparison helper works for equal and 1-byte-diff
function Test-BytesEqualConstantLoop([byte[]]$A, [byte[]]$B) {
    if ($A.Length -ne $B.Length) { return $false }
    [int]$diff = 0
    for ($i = 0; $i -lt $A.Length; $i++) {
        $diff = $diff -bor ($A[$i] -bxor $B[$i])
    }
    return ($diff -eq 0)
}
[byte[]]$sameA = $enc.GetBytes('0123456789abcdef')
[byte[]]$sameB = $enc.GetBytes('0123456789abcdef')
[byte[]]$diffB = $enc.GetBytes('0123456789abcdeg')
$bEq1 = Test-BytesEqualConstantLoop $sameA $sameB
$bEq2 = Test-BytesEqualConstantLoop $sameA $diffB
$bEq3 = Test-BytesEqualConstantLoop $sameA $pw
$e8 = ($bEq1 -eq $true) -and ($bEq2 -eq $false) -and ($bEq3 -eq $false) -and ($null -eq ('System.Security.Cryptography.CryptographicOperations' -as [type]))
Emit 'manual_fixed_loop_compare_works_and_net_framework_lacks_cryptographicoperations_bool' $e8

# 9. Binary password bytes including 0x00 byte work in derivation
[byte[]]$binPw = New-Object byte[] 4
$binPw[0] = 112; $binPw[1] = 0; $binPw[2] = 97; $binPw[3] = 115
$kBin = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($binPw, $salt, 4)
try {
    [byte[]]$bDerived = $kBin.GetBytes(24)
    Emit 'password_containing_embedded_null_byte_derives_24_bytes_bool' ($bDerived.Length -eq 24)
} finally { $kBin.Dispose() }

# 10. IDisposable contract: instance implements IDisposable and dispose safe once
$kDisp = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($pw, $salt, 5)
$isDisp = ($kDisp -is [System.IDisposable])
$kDisp.Dispose()
Emit 'rfc2898_derive_bytes_implements_idisposable_bool' $isDisp
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
sequential_getbytes_10_plus_10_equals_fresh_getbytes_20_bool=true
getbytes_25_first_20_bytes_prefix_match_getbytes_20_bool=true
reset_returns_void_and_restarts_keystream_from_beginning_bool=true
same_password_salt_iterations_deterministic_across_instances_bool=true
different_salt_produces_different_derived_key_bytes_bool=true
iterations_10_vs_11_produce_distinct_derived_keys_bool=true
salt_property_length_and_hex_equal_constructor_salt_bool=true
manual_fixed_loop_compare_works_and_net_framework_lacks_cryptographicoperations_bool=true
password_containing_embedded_null_byte_derives_24_bytes_bool=true
rfc2898_derive_bytes_implements_idisposable_bool=true
```

前三条验证 `GetBytes` 密钥流游标与 `Reset` 精确语义：`sequential_getbytes_10_plus_10_equals_fresh_getbytes_20_bool=true` 同一实例连续 `GetBytes(10)` 两次用 `Buffer.BlockCopy`/`Array.Copy` 拼成 20 字节，与新实例一次 `GetBytes(20)` 的输出 hex 完全相等；`getbytes_25_first_20_bytes_prefix_match_getbytes_20_bool=true` 用安全切片辅助函数截取 `GetBytes(25)` 前 20 字节与新实例 `GetBytes(20)` 完全相等；`reset_returns_void_and_restarts_keystream_from_beginning_bool=true` 核对 `Reset()` 返回值为 `$null`（void）且重置后再取 16 字节与第一次取的 16 字节完全一致。

第四到第七条验证确定性、参数敏感性与属性一致性：`same_password_salt_iterations_deterministic_across_instances_bool=true` 两个独立新实例相同参数（迭代 50）派生 32 字节结果完全相同；`different_salt_produces_different_derived_key_bytes_bool=true` 换盐字符串派生出的密钥与原液不同；`iterations_10_vs_11_produce_distinct_derived_keys_bool=true` 迭代次数只差 1（10 对 11）派生密钥也完全不同；`salt_property_length_and_hex_equal_constructor_salt_bool=true` 对迭代数 123 的实例核验 `IterationCount` 为 `123`、`Salt` 长度与 hex 与构造盐完全一致。

最后三条覆盖比较辅助与二进制输入/接口契约：`manual_fixed_loop_compare_works_and_net_framework_lacks_cryptographicoperations_bool=true` 确认 PS 5.1 环境无 `CryptographicOperations` 类型，而自写的全长度 XOR 累积循环比较对相等字节数组返回 True、对仅差 1 字节以及长度不同的数组均返回 False；`password_containing_embedded_null_byte_derives_24_bytes_bool=true` 验证密码字节里夹带 `0x00` NUL 字节时正常派生出 24 字节密钥不被截断；`rfc2898_derive_bytes_implements_idisposable_bool=true` 确认实例满足 `$k -is [System.IDisposable]` 且可正常 `.Dispose()`。

## 注意事项与适用边界

- 不要用客户端或外部输入传来的 `iterations` 参数直接做 PBKDF2 派生而不设上限——虽然迭代数 ≤0 会抛异常，但超大迭代数（如数亿次）会让单次派生长时间占满 CPU 造成拒绝服务；迭代次数必须由服务端可信配置指定或钳制在合理区间内。
- 密码字符串转字节统一使用 UTF-8 编码并避免经过文件文本编码转换（防 BOM 混入和系统默认 ANSI 编码差异）；派生密钥用于 AES 等算法时注意密钥长度必须是算法支持的合法字节数（如 AES-256 需 32 字节、AES-128 需 16 字节）。
- PBKDF2 主要用于密码派生密钥/密码哈希拉伸；若处理的是高熵的原始随机密钥材料（如随机 32 字节 master key）做派生，HKDF 等面向密钥材料的 KDF 在密码学设计上更对口——PBKDF2 的迭代拉伸优势主要体现在低熵人类密码场景。
- 派生出的密钥字节数组和含密码明文的字节数组属于敏感内存，用完后尽早通过 `Array.Clear` 清零并释放变量引用；切勿把真实生产密钥或密码明文打印到控制台、日志文件或错误堆栈上报信息中（本文输出的十六进制串均为公开测试密码 `'password'` 的固定测试向量，非真实凭据）。

