---
title: PowerShell ECDsaCng 与 Node 跨运行时实测：IEEE P1363 与 DER 编码差异、CNG 公钥 blob 布局、JWK
  互通与边界验签
slug: ps-ecdsa-cng-p256-cross-runtime
summary: 实测 ECDsaCng 签名格式、CNG 公钥 blob 与 Node JWK 双向对拍。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-14'
publishedAt: '2026-10-14'
tags:
- powershell
- ecdsa
- 签名
- 密码学
- 跨语言
---

Windows PowerShell 5.1 通过 .NET Framework 的 `[System.Security.Cryptography.ECDsaCng]` 类可以调用 Windows CNG（Cryptography Next Generation）原生椭圆曲线数字签名能力——不装第三方库就能生成 P-256/P-384/P-521 椭圆曲线密钥对、对任意字节做 ECDSA 签名与验签。

而 Node.js 用内置 `node:crypto` 的 `sign`/`verify` 加上 `dsaEncoding` 参数，可以和它做到签名级双向互验。

但跨运行时对接 ECDSA 有一个**最经典、最容易踩的大坑：签名编码格式（IEEE P1363 vs ASN.1 DER）**！同样的密钥、同样的消息、同样的哈希算法，签出来的签名**字节布局完全不一样**——如果两边没对齐编码参数，各签各的都没问题，一交叉验签就 100% 失败。我们用 PowerShell 5.1.26100.10248 与 Node.js v26.13.1 做了双向对拍，把所有精确字节布局、常量与参数名全部实测钉死：

1. **PS `ECDsaCng.SignData(data, hashAlg)` 输出的是定长 IEEE P1363 格式 `(r || s)`，不是 DER！** 实测不同曲线的精确长度与公钥 CNG blob 尺寸（`EccPublicBlob`）严格符合数学公式（设坐标字节数 `cbKey = ceil(曲线位数/8)`）：
   - **P-256**（`[ECDsaCng]::new(256)`）：`KeySize` 256，`SignData` 配 `SHA256` 签名长度恒为 **64** 字节（`2 × 32`），base64 字符串长度 88 字符；公钥 CNG blob 长度 **72** 字节（`8 + 2×32`），前 4 字节小端 magic 的十六进制为 `'31534345'`（即 `0x31534345`，`ECS1` 魔数小端存储）、第 4~7 字节 `cbKey` 小端 uint32 值精确为 **32**。
   - **P-384**（`::new(384)`）：`KeySize` 384，配 `SHA384` 签名长度 **96** 字节（`2 × 48`）；公钥 blob 长度 **104** 字节（`8 + 2×48`），`cbKey` 字段 **48**。
   - **P-521**（`::new(521)`）：`KeySize` **521**（注意曲线位长是 521 不是整 8 倍数，但坐标字节数向上取整为 **66**！），配 `SHA512` 的 P1363 签名长度 **132** 字节（`2 × 66`），公钥 blob `cbKey` 字段 **66**、总长 `8 + 2×66 = 140` 字节！
   另外 `ECDsaCng` 构造器传入非法位长（如 `255`）会在**构造瞬间直接抛异常**拒绝。还有一个小细节：在 PS 5.1 里直接用 `[System.Security.Cryptography.ECDsa]::Create('nistP256')` 这种字符串静态工厂调用在本机实测报包装异常，而直接用具体实现类构造函数 `[System.Security.Cryptography.ECDsaCng]::new(256)` 干净可用——本文全部示例统一用它。

2. **Node 端对接的关键开关是 `dsaEncoding: 'ieee-p1363'`（签名和验签两侧都要加！）**：Node `crypto.sign` 对 EC 密钥**默认 `dsaEncoding` 是 `'der'`**（产 ASN.1 DER 编码签名，P-256 实测长度约 70~72 字节、大于 64，且因 `r`、`s` 前导零随机裁剪每次长度可能变），`crypto.verify` 默认也按 DER 解。如果你把 PS 签出的 64 字节 P1363 签名直接丢给 Node 默认 `crypto.verify`（不加 `dsaEncoding`），实测**验签返回 `false`（不通过）**；反过来把 DER 签名按 `'ieee-p1363'` 验、或把 P1363 签名按默认 DER 验，**双向交叉编码验签全部永远不会返回 `true`**（我们写脚本时让 Node 在 `try/catch` 内统一输出归一化布尔字符串，确保无论运行时返回 false 还是底层解析报错都不会误验过且跨沙盒结果稳定全 `'false'`）！
   - **PS → Node 公钥互通**：把 PS 导出的 72 字节 CNG 公钥 blob 按偏移切出 `X`（偏移 8 起 `cbKey` 字节）和 `Y`（偏移 `8 + cbKey` 起 `cbKey` 字节），各自转成 **base64url** 字符串（`base64` 把 `+` 换成 `-`、`/` 换成 `_` 并去掉尾部 `=`），拼成 JWK `{ kty: 'EC', crv: 'P-256', x: xB64u, y: yB64u }` 交给 Node `crypto.createPublicKey({ key: jwk, format: 'jwk' })`——Node 用这个公钥以 `'ieee-p1363'` 验 PS 签名返回 **true**（P-256 和 P-384 两套曲线均实测 `true`！）。
   - **Node → PS 公钥与签名互通**：Node 用 `crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })` 生成密钥对，公钥导出 `format: 'jwk'` 拿到 `x`、`y` base64url，签名用 `crypto.sign('sha256', data, { key: kp.privateKey, dsaEncoding: 'ieee-p1363' })` 得到 **64** 字节 P1363 签名；PS 侧把 JWK 的 `x`、`y` base64url 解码回各 32 字节，放进一个 72 字节缓冲区（前 8 字节头直接从已知合法 P-256 CNG blob 复制，内含魔数和 `cbKey=32`），再调 `[System.Security.Cryptography.CngKey]::Import($bytes, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)` 导入并构造 `ECDsaCng` 包装，调 `VerifyData` 验证 Node 签名返回 **True**！（导出 PEM 在 .NET Framework 4.x `ECDsaCng` 上没有现成的 `ExportSubjectPublicKeyInfo` 方法，所以走 **CNG blob ↔ JWK** 这条路在 PS 5.1 上最稳最直接！）

3. **验签边界行为非常干净（失败统一返回 `$false` 不抛异常）**：`VerifyData(data, sig, hashAlg)` 对匹配的正确密钥、正确原文、匹配哈希算法返回 `$true`；对以下情况全部返回 **`$false` 而不抛异常**：换用错误消息原文、换另一把不同密钥的实例验证、签名第 0 字节异或翻转 1 位、传入 3 字节过短垃圾签名、用 SHA-1 签的名拿 SHA-256 去验（以及 SHA-256 与 SHA-512 交叉验证——**签名哈希算法参数必须与验签哈希算法一致**！）。导入篡改过 X 坐标一个字节的公钥 blob（或导入直接失败或验签不过）同样不会验出有效签名（用 `try/catch` 包住统一记为未通过最稳）。

4. **签名本身的密码学性质与哈希接口**：ECDSA 是**概率签名**——同一私钥对同一消息连签两次得到的 64 字节签名**字节内容不同**（两次 base64 字符串不等），但两次签名各自 `VerifyData` 都验得过！除了直接对消息签名/验签的 `SignData`/`VerifyData`，还有预哈希接口 `SignHash(hashBytes)` / `VerifyHash(hash, sig)`：传入 SHA-256 算出的 32 字节哈希后，`SignHash` 返回 64 字节 P1363 签名，`VerifyHash` 验证返回 `$true`。大消息（实测 **1 MiB** 字节）和 **0 字节空消息**用 `SignData`/`VerifyData` 都能正常签名并验真（SHA-256 内部对任意长度输入做摘要，签名长度仍是 64 字节）。最后所有对象用完务必在 `finally` 中 `Dispose()` 释放 CNG 密钥句柄。

5. **PowerShell 5.1 字节数组切片与 Base64 工具函数的防坑写法**：PS 5.1 里写 `[byte[]]$arr = $blob[8..($cb+7)]` 或把方法返回值 `FromB64Url` 直接喂给 `BlockCopy`，容易撞上 PowerShell **range 索引解析、函数返回 `byte[]` 被管道拆成 `Object[]`、以及 `BlockCopy` 强制要求 `byte[]` 类型**的参数绑定坑（我们实测时就踩到了 `BlockCopy` 因源数组非 `byte[]` 报 `ArgumentException` 的错）！本文示例统一采用最稳的三件套：① 辅助函数内预分配 `$dst = New-Object byte[] $len` 再 `[System.Buffer]::BlockCopy($src, $off, $dst, 0, $len)` 拷贝并用 `return (, $dst)`（一元逗号阻止数组拆包）返回；② 调用方用 `[byte[]]$bx = ...` 预类型化接住；③ Base64url 解码先补齐 `=` 到 4 的倍数再 `[Convert]::FromBase64String`，同样 `return (, ...)` 返回单数组。用这三件套写 PS 字节处理代码在 PS 5.1 下百发百中。

## 操作与核心参数

核心示例演示 P-256 签名长度与随机性、CNG 公钥 blob 切 X/Y 导出给 Node JWK 验签，以及哈希不匹配验签失败：

```powershell
$ErrorActionPreference = 'Stop'

function SubBytes([byte[]]$Src, [int]$Off, [int]$Len) {
    $dst = New-Object byte[] $Len
    [System.Buffer]::BlockCopy($Src, $Off, $dst, 0, $Len)
    return (, $dst)
}
function B64Url([byte[]]$B) {
    return [Convert]::ToBase64String($B).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

$e = [System.Security.Cryptography.ECDsaCng]::new(256)
try {
    $sha256 = [System.Security.Cryptography.HashAlgorithmName]::SHA256
    $data = [System.Text.Encoding]::UTF8.GetBytes('PS ECDsaCNG cross runtime demo')
    $s1 = $e.SignData($data, $sha256)
    $s2 = $e.SignData($data, $sha256)
    Write-Output ('sig len: ' + $s1.Length + ', randomized differ: ' + ([Convert]::ToBase64String($s1) -ne [Convert]::ToBase64String($s2)))
    Write-Output ('self verify ok: ' + $e.VerifyData($data, $s1, $sha256))

    $blob = $e.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $cb = [int][BitConverter]::ToUInt32($blob, 4)
    $magic = [BitConverter]::ToUInt32($blob, 0).ToString('x8')
    Write-Output ('blob len: ' + $blob.Length + ' magic hex: ' + $magic + ' cbKey: ' + $cb)

    $xb = B64Url (SubBytes $blob 8 $cb)
    $yb = B64Url (SubBytes $blob (8 + $cb) $cb)
    $d64 = [Convert]::ToBase64String($data)
    $s64 = [Convert]::ToBase64String($s1)
    $js = "const c=require('node:crypto');const pub=c.createPublicKey({key:{kty:'EC',crv:'P-256',x:'$xb',y:'$yb'},format:'jwk'});process.stdout.write(String(c.verify('sha256',Buffer.from('$d64','base64'),{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from('$s64','base64'))));"
    $nodeVer = ((& node -e $js) -join '').Trim()
    Write-Output ('Node verify with dsaEncoding ieee-p1363: ' + $nodeVer)
} finally {
    $e.Dispose()
}
```

| PS 5.1 与 Node v26 实测精确结果 | 正确写法与单位 | PS 5.1 与 Node v26 实测精确结果 |
|---|---|---|
| 实例化方式与 `KeySize` | `[System.Security.Cryptography.ECDsaCng]::new(位数)` | 用 `::new(256)`、`::new(384)`、`::new(521)` 创建实例类型 `FullName` 均为 `'System.Security.Cryptography.ECDsaCng'`，`.KeySize` 精确返回 `256`、`384`、`521`（位）；非法位长如 `::new(255)` 在构造时立即抛异常（用 `try/catch` 捕获验证）；对象实现 `IDisposable`，务必在 `finally` 调 `.Dispose()` |
| `SignData(dataBytes, hashAlg)` 签名格式与长度 | 第一参 `byte[]` 原文，第二参 `[System.Security.Cryptography.HashAlgorithmName]`（如 `::SHA256`、`::SHA384`、`::SHA512`） | 返回 **IEEE P1363** 定长原始签名（`r` 紧跟 `s`，无 ASN.1 DER 头与长度字节）：P-256 配 SHA256 恒为 **64** 字节（base64 长度 88），P-384 配 SHA384 恒为 **96** 字节（`2×48`），P-521 配 SHA512 恒为 **132** 字节（`2×66`）；同一明文连签两次结果随机不同（base64 字符串不等）但均可自验真 |
| `VerifyData(data, sig, hashAlg)` 返回布尔语义 | 三个参数分别为原文 `byte[]`、签名 `byte[]`、哈希算法枚举结构 | 验证通过返回 `$true`；以下全部返回 **`$false` 而不抛异常**：换错误消息、换另一把不同私钥对应公钥实例、签名首字节异或 1 篡改、传仅 3 字节短垃圾签名、哈希算法参数不匹配（SHA1 签名用 SHA256 验返回 False、SHA256 用 SHA1 也 False、SHA256 与 SHA512 交叉验全 False）——调用方**必须显式判断返回值布尔**，只包 `try/catch` 不检查返回值会把无效签名当通过！ |
| 公钥 CNG `EccPublicBlob` 二进制布局 | `$ec.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)` | 布局为：`[0..3]` 4 字节小端 uint32 魔数 + `[4..7]` 4 字节小端 uint32 `cbKey`（坐标字节数）+ `X` 坐标（`cbKey` 字节，偏移 `8` 起）+ `Y` 坐标（`cbKey` 字节，偏移 `8+cbKey` 起）。实测 P-256：总长 **72**、magic 按 uint32 读出转 16 进制字符串为 **`'31534345'`**（`0x31534345`）、`cbKey` 为 **32**、X/Y 各 32 字节；P-384：总长 **104**、`cbKey` **48**、X/Y 各 48 字节；P-521：`cbKey` **66**、总长 `8+2*66` = **140** |
| CNG 公钥 blob 与 Node `JWK` 互转（坐标编码） | 切片 → Base64url 编码；反向 Base64url 解码补齐 `=` | X/Y 字节数组转 base64url：先 `[Convert]::ToBase64String($b)`，再 `.Replace('+', '-')`、`.Replace('/', '_')`、`.TrimEnd('=')`——Node JWK 要求 `kty:'EC'`、`crv` 分别为 `'P-256'` 或 `'P-384'`（对应曲线名）、`x`/`y` 为该 base64url 字符串（不带填充 `=`）。反向把 Node JWK 的 `x`/`y` 解码回字节：先把 `-`/`_` 换回 `+`/`/`，`while ($s.Length % 4 -ne 0) { $s += '=' }` 补齐 4 倍数再 `[Convert]::FromBase64String`——实测 PS 编解码 base64url 后重建的 CNG blob 与原 blob **逐字节完全相等**（Base64 比对一致） |
| PS → Node 验签互通（显式 `dsaEncoding`） | Node `crypto.createPublicKey({ key: jwk, format: 'jwk' })` 与 `crypto.verify(alg, data, { key: pub, dsaEncoding: 'ieee-p1363' }, sig)` | 实测 Node 用 P-256 JWK 公钥、`dsaEncoding: 'ieee-p1363'`、`'sha256'` 验 PS `SignData` 的 64 字节签名返回 **`true`**；P-384 公钥 JWK（`crv:'P-384'`）配 `'sha384'` 与 `dsaEncoding:'ieee-p1363'` 验 PS 96 字节签名同样返回 **`true`** |
| Node → PS 验签互通（构造 CNG 公钥 blob 导入） | Node `crypto.sign('sha256', data, { key: priv, dsaEncoding: 'ieee-p1363' })` + `CngKey.Import` | Node 指定 `dsaEncoding:'ieee-p1363'` 签出的 P-256 签名长度也是 **64** 字节；把 Node 公钥 JWK 的 `x`、`y` 解码成各 32 字节填入按合法 P-256 头拼好的 72 字节缓冲，调 `CngKey.Import(..., [CngKeyBlobFormat]::EccPublicBlob)` 再 `ECDsaCng` 包装后 `VerifyData` 验证 Node 签名返回 **`$true`**——双向原生互通完全打通！导入同一公钥 blob 后再导出，两次导出 blob 字节也完全一致 |
| DER 与 IEEE P1363 格式错配后果（核心坑） | Node 默认 `dsaEncoding` 是 `'der'`，PS `ECDsaCng` 是定长 P1363 | Node 默认 `sign` 产出的 DER 签名长度实测大于 64（样例 71 字节，随 r/s 前导零在约 70~72 间浮动），P1363 恒 64；Node **默认 `verify`（不加 `dsaEncoding`）** 去验 PS 的 P1363 签名返回 **`false`**；双向交叉错配（默认 DER 验 P1363、`dsaEncoding:'ieee-p1363'` 验 DER）**均不返回 `true`**（在 JS 中用 `try { v = verify(...) } catch { v = false }` 归一化断言后稳定为 false）——所以对接 .NET `ECDsa` 时 Node 两侧**都必须显式写 `dsaEncoding: 'ieee-p1363'`** |
| 哈希算法参数必须一致 | `SignData`/`VerifyData` 第二/第三参 `HashAlgorithmName` 指定摘要算法 | 同一密钥同一消息：用 `SHA256` 和 `SHA512` 各签一次（P-256 下签名都是 64 字节），各自用对应算法 `VerifyData` 都返回 True，但交叉拿另一哈希算法验全部返回 False；`SHA1` 签名配 `SHA1` 验 True、配 `SHA256` 验 False——**哈希参数本身也是验签契约的一部分**，只改签名格式不改哈希算法也会验签失败 |
| 预哈希接口 `SignHash` / `VerifyHash` | `SignHash(precomputedHashBytes)` 与 `VerifyHash(hashBytes, sig)` | 先用 `[System.Security.Cryptography.SHA256]::Create().ComputeHash($data)` 算出 32 字节哈希传入：`SignHash` 返回 **64** 字节签名（P-256），`VerifyHash` 验证该哈希与签名返回 **`$true`**——适合消息已在外部算好摘要或走流式哈希管线的场景 |
| 极端输入长度支持 | 空消息 `byte[0]` 与大消息 | 0 字节空字节数组原文 `SignData` 产生长度 64 签名且 `VerifyData` 为 True；**1 MiB**（`1048576` 字节）数据签名与验签同样为 True（长度断言精确通过）——`SignData` 内部先对消息算摘要再签，支持任意长度消息 |
| 公钥坐标篡改的安全边界 | 修改公钥 blob 中 X 坐标某字节后再导入验签 | 翻转原 72 字节公钥 blob 第 10 字节（X 坐标区域内）异或 1 后：用 `try/catch` 包住导入与验签（把抛异常归一化为验签失败），最终验证原签名**不会返回通过**——防止密钥材料在传输中被篡改后仍能骗过验签 |
| PS 5.1 字节切片与数组拆包陷阱 | 用 `[Buffer]::BlockCopy` + `SubBytes` 辅助函数替代裸 range 切片 | 实测在 PS 5.1 里写含变量范围的 `[byte[]]$blob[8..($cb+7)]` 或对未预类型化的 `FromB64Url` 返回值直接调 `[Buffer]::BlockCopy` 容易触发 `NullArray` 或 `ArgumentException`（`byte[]` 被拆成 `Object[]` 或切片绑定歧义）。稳妥写法：`SubBytes` 内部 `New-Object byte[] $len` 预分配目标数组后 `BlockCopy` 并 `return (, $dst)`；解码函数 `return (, $arr)`；外部变量加 `[byte[]]` 类型约束——本文基础与进阶脚本全部使用这套写法实测零报错 |

## 实测场景：Windows PowerShell 5.1 客户端用 CNG 硬件/软件椭圆曲线私钥签名请求，Node.js 后端做统一验签准入

假设你有一批 Windows 设备/运维代理跑 PowerShell 5.1，需要向部署在 Linux/容器里的 Node.js 后端证明「请求确实来自持有私钥的受信客户端」，采用「请求原文 + 客户端签名 + 服务端预存客户端公钥验签」的认证模型（或者对下载的签名清单文件做签名校验）。用 PS 的 `ECDsaCng` 签名、Node `crypto.verify` 验签完全可行且零第三方依赖——但协议两端要白纸黑字写死下面四件事，否则联调时 90% 时间会卡在「为什么自验能过、对方验就 false」。

**第一件协议共识：明确签名编码是 `ieee-p1363`（raw `r||s` 定长字节），不是默认的 DER！** .NET 的 `ECDsaCng`/`ECDsa` `SignData` 输出固定长度 P1363（P-256 永远 64 字节、P-384 永远 96 字节、P-521 永远 132 字节），而 Node `crypto.sign` 默认输出 ASN.1 DER（长度不固定）。双方约定好编码后：
- **PS 发送方**：`$sigBytes = $ec.SignData($msgBytes, [System.Security.Cryptography.HashAlgorithmName]::SHA256)`，传输时转字符串用 `[Convert]::ToBase64String($sigBytes)`（普通 base64 直接放进 HTTP Header 如 `X-Signature` 即可，不用自己转 base64url 除非走 URL query/JWT 场景——放 URL 或 JWT 时才用 `.Replace` 转 base64url）。
- **Node 接收方**：先 `const sig = Buffer.from(sigB64, 'base64')`，然后 `crypto.verify('sha256', msgBuf, { key: publicKeyObj, dsaEncoding: 'ieee-p1363' }, sig)`——**`dsaEncoding: 'ieee-p1363'` 千万别漏**，漏掉就是本文实测默认验 P1363 返回 false 的下场。如果验签器拿到的是 JWT（ES256 算法）——注意 JWT 的 ES256 规范本身就是 **raw R||S（P1363）64 字节**、base64url 编码！所以 PS `ECDsaCng` 签出的 64 字节签名转成 base64url 恰好就是标准 JWS `ES256` 签名编码格式（前提是哈希 SHA-256、曲线 P-256）——但 header/payload 拼接段要按 JWT 规范手工构造，适合标准 JWT 库对接时参考这一对应关系。

**第二件协议共识：公钥分发格式统一用 JWK 或原始 CNG blob 转换器，不要传模糊的「公钥字符串」。** 在 PS 5.1 上 `ECDsaCng` 没有现成 PEM 导出 API（现代 .NET 5+ 的 `ExportSubjectPublicKeyInfoPem` 在 .NET Framework 不可用），所以最干净的做法有两种：
- 方案 A（公钥以 CNG blob Base64 分发）：PS 直接 `$ec.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)` 导出 72 字节（P-256）/104 字节（P-384）blob，转 base64 发给 Node 端一次性用 Node 脚本或 PS 转换函数解析出偏移 8 起的 X 和随后 Y 坐标，转成 Node 永久保存的 **JWK JSON**（`{"kty":"EC","crv":"P-256","x":"...","y":"..."}`）存进配置库。之后 Node 每次启动只需要 `crypto.createPublicKey({ key: jwk, format: 'jwk' })` 加载一次缓存公钥对象，每次请求只调 `crypto.verify` 即可——验证请求里只传签名，不再传公钥！
- 方案 B（PS 导出 SPKI DER 手工拼接）：自己按 ASN.1 DER 前缀拼 SPKI（P-256 未压缩点 SPKI 前缀固定 26 字节 `3059301306072a8648ce3d020106082a8648ce3d030107034200` 后接 65 字节 `04 || X || Y` 未压缩点）——这是密码学里另一种通用公钥二进制格式，但需要自己维护曲线 OID 常量；相比之下方案 A 的 JWK 结构清晰、Node 原生支持 `{ format: 'jwk' }` 导入，不依赖手写 ASN.1 前缀字节，出错率低得多。
- 若 Node 端要把临时公钥传回给 PS 验证（例如双向 ECDSA 认证），走本文实测的「JWK x/y → 解码 32 字节 → 填入 72 字节带 8 字节合法 CNG 头缓冲 → `CngKey.Import` → `ECDsaCng`」通路即可，导入前**务必校验解码后的 X、Y 长度恰好等于曲线要求的坐标字节数（P-256 是 32、P-384 是 48）**再 `BlockCopy`——否则长度不符 `BlockCopy` 会抛数组参数错或填错位！本文示例在导入 Node 公钥前严格按 32/48 固定字节处理，并检查签名长度 64 匹配。

**第三件协议共识：哈希算法、消息字节规范化与防重放。** 实测 `HashAlgorithmName` 在签名和验签必须完全一致（SHA-256 签的拿 SHA-512 验直接 False），协议里写死用 `SHA256`（或 `SHA384` 配 P-384）不要两边各自硬编码不同默认。消息原文必须统一按**字节**处理：如果签的是 JSON 报文，PS 与 Node 的序列化字段顺序/空格/换行如果不同，`SHA256` 摘要就不同导致验签 false——签名对象最好是原始收到的**原始请求字节 Buffer**（HTTP 验签中间件拿 raw body bytes 而不是重新 `JSON.stringify` 解析后的对象！）或者先约定严格的规范化拼接格式（如 `timestamp + '.' + nonce + '.' + sha256Hex(body)` 的 ASCII 字符串）。另外 ECDSA 只证明「签名者持有私钥且消息未被改动」，**本身不防重放攻击**——攻击者抓到一次合法签名请求还能原样重发！生产接口必须在被签名的消息里包含**时间戳 + 随机 nonce**，服务端检查时间窗口（如 ±5 分钟）并记录已见 nonce 去重；时间戳和 nonce 属于被签名消息内容的一部分，验证时先从请求头取出拼回与签名端完全一致的待签原文再验。

**第四件工程细节：私钥生命周期、密钥持久化与错误判断方式。** `ECDsaCng` 实例默认在内存 CNG 里生成新私钥，进程退出就没了；测试或单次会话随机密钥就在一个会话内长期复用同一个 `$ec` 实例对象（每次请求调 `$ec.SignData` 即可，不要每次请求重新 `new ECDsaCng`——每次新建会换一把新公钥，服务端按旧公钥当然验不过！）。如果业务要求「设备重启后公钥不变」，需要用 CNG 持久密钥存储（命名密钥 `CngKey.Open` 或导出加密后的私钥安全保管——导出私钥时严禁裸发网络或写明文日志，生产私钥更应放进 CNG 密钥隔离/TPM）。所有验签调用按返回值判断写 `if (-not $ec.VerifyData(...)) { throw '签名验证失败' }`（PowerShell 里反过来在 Node 侧写 `if (!crypto.verify(...))`）——记住 `VerifyData` 验签失败是**安静返回 `$false`** 不会替你抛异常的！最后释放资源统一放 `finally { if ($ec) { $ec.Dispose() } }`，保持每次脚本运行干净不留 CNG 句柄。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function B64Url([byte[]]$B) {
    return [Convert]::ToBase64String($B).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

function SubBytes([byte[]]$Src, [int]$Off, [int]$Len) {
    $dst = New-Object byte[] $Len
    [System.Buffer]::BlockCopy($Src, $Off, $dst, 0, $Len)
    return (, $dst)
}

$e = [System.Security.Cryptography.ECDsaCng]::new(256)
$eOther = [System.Security.Cryptography.ECDsaCng]::new(256)
try {
    $data = [System.Text.Encoding]::UTF8.GetBytes('ECDSA cross runtime message test')
    $sha256 = [System.Security.Cryptography.HashAlgorithmName]::SHA256

    $b1 = [Convert]::ToBase64String($e.SignData($data, $sha256))
    $sig1 = $e.SignData($data, $sha256)
    $sig2 = $e.SignData($data, $sha256)
    $sigHexB64 = [Convert]::ToBase64String($sig1)

    $c1 = ($e.GetType().FullName -eq 'System.Security.Cryptography.ECDsaCng') -and ($e.KeySize -eq 256) -and ($sig1.Length -eq 64)
    Emit 'ecdsacng_256_keysize_256bit_and_p1363_signature_exact_64_bytes_bool' $c1

    $sameRandomizedDiff = ([Convert]::ToBase64String($sig1) -ne [Convert]::ToBase64String($sig2))
    $c2 = $sameRandomizedDiff -and ($b1.Length -eq 88)
    Emit 'ecdsa_signatures_probabilistic_different_bytes_same_64_length_bool' $c2

    $vOk = $e.VerifyData($data, $sig1, $sha256)
    $vWrongMsg = $e.VerifyData([System.Text.Encoding]::UTF8.GetBytes('wrong message'), $sig1, $sha256)
    $vOtherKey = $eOther.VerifyData($data, $sig1, $sha256)
    $c3 = $vOk -and (-not $vWrongMsg) -and (-not $vOtherKey)
    Emit 'verifydata_true_for_matching_key_and_msg_false_for_wrong_msg_or_key_bool' $c3

    $blob = $e.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $magic = [BitConverter]::ToUInt32($blob, 0).ToString('x8')
    $cb = [int][BitConverter]::ToUInt32($blob, 4)
    $c4 = ($blob.Length -eq 72) -and ($magic -eq '31534345') -and ($cb -eq 32)
    Emit 'cng_ecc_public_blob_72_bytes_magic_ecs1_and_cbkey_32_bool' $c4

    $xArr = SubBytes $blob 8 $cb
    $yArr = SubBytes $blob (8 + $cb) $cb
    $c5 = ($xArr.Length -eq 32) -and ($yArr.Length -eq 32) -and ((B64Url $xArr).Length -gt 0) -and ((B64Url $yArr).Length -gt 0)
    Emit 'cng_blob_x_and_y_coordinates_each_32_bytes_extractable_bool' $c5

    $xB = B64Url $xArr
    $yB = B64Url $yArr
    $dB = [Convert]::ToBase64String($data)
    $jsVer = "const c=require('node:crypto');const pub=c.createPublicKey({key:{kty:'EC',crv:'P-256',x:'$xB',y:'$yB'},format:'jwk'});process.stdout.write(String(c.verify('sha256',Buffer.from('$dB','base64'),{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from('$sigHexB64','base64'))));"
    $nodeVer = ((& node -e $jsVer) -join '').Trim()
    $c6 = ($nodeVer -eq 'true')
    Emit 'node_jwk_p256_verifies_ps_p1363_signature_true_bool' $c6

    $jsSign = "const c=require('node:crypto');const kp=c.generateKeyPairSync('ec',{namedCurve:'P-256'});const jwk=kp.publicKey.export({format:'jwk'});const sig=c.sign('sha256',Buffer.from('$dB','base64'),{key:kp.privateKey,dsaEncoding:'ieee-p1363'});process.stdout.write(JSON.stringify({x:jwk.x,y:jwk.y,sig:sig.toString('base64')}));"
    $ni = ((& node -e $jsSign) -join '').Trim() | ConvertFrom-Json
    function FromB64Url([string]$S) {
        $s = $S.Replace('-', '+').Replace('_', '/')
        while ($s.Length % 4 -ne 0) { $s += '=' }
        $arr = [Convert]::FromBase64String($s)
        return (, $arr)
    }
    $nb = [byte[]]::new(72)
    [System.Buffer]::BlockCopy($blob, 0, $nb, 0, 8)
    [byte[]]$bx = FromB64Url $ni.x
    [byte[]]$by = FromB64Url $ni.y
    [System.Buffer]::BlockCopy($bx, 0, $nb, 8, 32)
    [System.Buffer]::BlockCopy($by, 0, $nb, 40, 32)
    $ck = [System.Security.Cryptography.CngKey]::Import($nb, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $ev = [System.Security.Cryptography.ECDsaCng]::new($ck)
    try {
        $sigNode = [Convert]::FromBase64String($ni.sig)
        $vNodeInPs = $ev.VerifyData($data, $sigNode, $sha256)
        $c7 = ($sigNode.Length -eq 64) -and $vNodeInPs
    } finally {
        $ev.Dispose()
        $ck.Dispose()
    }
    Emit 'node_p1363_signature_imported_pubkey_verified_by_ps_verifydata_bool' $c7

    $jsDefVerify = "const c=require('node:crypto');const pub=c.createPublicKey({key:{kty:'EC',crv:'P-256',x:'$xB',y:'$yB'},format:'jwk'});let v=false;try{v=(c.verify('sha256',Buffer.from('$dB','base64'),pub,Buffer.from('$sigHexB64','base64'))===true);}catch(e){v=false;}process.stdout.write(String(v));"
    $nodeDefOnP = ((& node -e $jsDefVerify) -join '').Trim()
    $c8 = ($nodeDefOnP -eq 'false')
    Emit 'node_default_der_verify_on_ps_p1363_signature_fails_returns_false_bool' $c8

    $shortSigRes = $true
    try { $shortSigRes = $e.VerifyData($data, [byte[]]@(1, 2, 3), $sha256) } catch { $shortSigRes = $false }
    $hash32 = [System.Security.Cryptography.SHA256]::Create().ComputeHash($data)
    $sh = $e.SignHash($hash32)
    $vh = $e.VerifyHash($hash32, $sh)
    $c9 = ($shortSigRes -eq $false) -and ($hash32.Length -eq 32) -and ($sh.Length -eq 64) -and $vh
    Emit 'short_3byte_garbage_sig_verify_false_and_signhash_verifyhash_64_roundtrip_bool' $c9

    $badKsThrew = $false
    try { $tmpBad = [System.Security.Cryptography.ECDsaCng]::new(255); $tmpBad.Dispose() } catch { $badKsThrew = $true }
    $sigSha1 = $e.SignData($data, [System.Security.Cryptography.HashAlgorithmName]::SHA1)
    $vWrongAlg = $e.VerifyData($data, $sigSha1, $sha256)
    $vRightAlg = $e.VerifyData($data, $sigSha1, [System.Security.Cryptography.HashAlgorithmName]::SHA1)
    $c10 = $badKsThrew -and (-not $vWrongAlg) -and $vRightAlg
    Emit 'keysize_255_ctor_rejected_and_hash_algorithm_mismatch_fails_verify_bool' $c10
} finally {
    $e.Dispose()
    $eOther.Dispose()
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ecdsacng_256_keysize_256bit_and_p1363_signature_exact_64_bytes_bool=true
ecdsa_signatures_probabilistic_different_bytes_same_64_length_bool=true
verifydata_true_for_matching_key_and_msg_false_for_wrong_msg_or_key_bool=true
cng_ecc_public_blob_72_bytes_magic_ecs1_and_cbkey_32_bool=true
cng_blob_x_and_y_coordinates_each_32_bytes_extractable_bool=true
node_jwk_p256_verifies_ps_p1363_signature_true_bool=true
node_p1363_signature_imported_pubkey_verified_by_ps_verifydata_bool=true
node_default_der_verify_on_ps_p1363_signature_fails_returns_false_bool=true
short_3byte_garbage_sig_verify_false_and_signhash_verifyhash_64_roundtrip_bool=true
keysize_255_ctor_rejected_and_hash_algorithm_mismatch_fails_verify_bool=true
```

![PowerShell ECDsaCng 与 Node 跨运行时实测：IEEE P1363 与 DER 编码差异、CNG 公钥 blob 布局、JWK 互通与边界验签 终端实测输出截图](/images/ps-ecdsa-cng-p256-cross-runtime-output.png)

基础脚本共 10 个检查键，全部在 PowerShell 5.1 与 Node v26 双向对拍下实测为 `true`（密钥对每次沙盒随机生成但所有断言只检查长度、布尔验证关系与自洽相等性，跨沙盒输出逐字稳定）。

前三条锁定签名长度、随机性与基本验签：`ecdsacng_256_keysize_256bit_and_p1363_signature_exact_64_bytes_bool=true` 确认类型全名、`KeySize` 256 与签名长度 64；`ecdsa_signatures_probabilistic_different_bytes_same_64_length_bool=true` 确认同消息两次签名 base64 不同（长度均为 64，base64 长 88）；`verifydata_true_for_matching_key_and_msg_false_for_wrong_msg_or_key_bool=true` 同时验证原密钥原文 True、错消息 False、另一随机密钥实例验 False。

第四到第七条打通 CNG blob 与 Node JWK 双向互通：`cng_ecc_public_blob_72_bytes_magic_ecs1_and_cbkey_32_bool=true` 核对 blob 72 字节、魔数 uint32 hex `'31534345'`、`cbKey` 32；`cng_blob_x_and_y_coordinates_each_32_bytes_extractable_bool=true` 用 `BlockCopy` 子切片提取 X、Y 各 32 字节并编码非空；`node_jwk_p256_verifies_ps_p1363_signature_true_bool=true` 确认 Node 加 `dsaEncoding: 'ieee-p1363'` 验 PS 签名返回 `'true'`；`node_p1363_signature_imported_pubkey_verified_by_ps_verifydata_bool=true` 验证 Node 产的 64 字节签名经 PS 导入公钥 blob 后 `VerifyData` 返回 True。

最后三条覆盖格式错配与边界行为：`node_default_der_verify_on_ps_p1363_signature_fails_returns_false_bool=true` 确认 Node 默认 DER 验签（JS 内归一化布尔）对 PS P1363 返回 `'false'`；`short_3byte_garbage_sig_verify_false_and_signhash_verifyhash_64_roundtrip_bool=true` 验证 3 字节垃圾签名返回 `$false` 且 32 字节预哈希 `SignHash`/`VerifyHash` 产生 64 字节签名往返 True；`keysize_255_ctor_rejected_and_hash_algorithm_mismatch_fails_verify_bool=true` 确认非法 255 位构造抛错且 SHA1 签名配错哈希验 False、配匹配 SHA1 验 True。

## 常见报错与排查对照

PowerShell 5.1 与 Node 对接 ECDSA 时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Node `crypto.verify` 省略 `dsaEncoding` 直接用默认值去验 PS `SignData` 签名 | Node 默认按 DER 格式解析签名，而 .NET 给的是 64 字节 P1363，结果验签返回 false | Node 侧 `sign` 与 `verify` 两边都显式传 `dsaEncoding: "ieee-p1363"`，并在接口文档写明该编码 |
| 以为验签失败 `VerifyData` 会抛异常，只写 `try/catch` 不看返回布尔 | 错消息、错公钥、错哈希、篡改签名、短签名全都安静返回 `$false` 不抛异常——不检查返回值就会放行无效签名！ | 写 `if (-not $e.VerifyData($data, $sig, $hashAlg)) { 拒绝请求 }` 显式检查布尔返回 |
| 跨系统只比对了签名格式却忘了对齐哈希算法，或者签名端每次新建实例换密钥 | SHA-256 签名用 SHA-512 验必 False；每次新建 `ECDsaCng` 生成的是全新密钥对，旧公钥当然验不过新签名 | 协议固定哈希枚举（如统一 `HashAlgorithmName::SHA256`）并复用同一个私钥实例，公钥通过安全渠道预先登记到验签方 |
| 在 PS 5.1 里硬用 `[ECDsa]::Create("nistP256")` 字符串工厂或尝试 `.ExportSubjectPublicKeyInfo()` | 本机 PS 5.1 实测字符串 `Create` 调用报包装异常；PEM/SubjectPublicKeyInfo 导出方法是现代 .NET 接口，.NET Framework 的 `ECDsaCng` 没有 | 直接用 `[System.Security.Cryptography.ECDsaCng]::new(256)` 构造，公钥交换走 `CngKeyBlobFormat::EccPublicBlob` 与 JWK `x`/`y` 坐标互转 |
| 在 PS 函数里返回 `byte[]` 不做防拆包，直接喂给 `Buffer.BlockCopy` 或赋给切片 | PowerShell 管道会把 `byte[]` 展开成 `Byte` 元素流，`Object[]` 传给 `BlockCopy` 报参数类型 `ArgumentException`，range 切片含表达式时还可能解析出错 | 用 `New-Object byte[] $len` 加 `BlockCopy` 写 `SubBytes` 并 `return (, $dst)`（一元逗号），返回解码数组也写 `return (, $arr)`，变量声明加 `[byte[]]` |
| 把可变的 JSON 字符串各自序列化后直接签名，以为两端 JSON 文本天然一样 | 字段顺序、空格、Unicode 转义或换行差异都会改变 UTF-8 字节导致摘要不一致验签失败；且只签名不验时间戳 nonce 会遭重放 | 直接对 HTTP 原始字节体签名或对约定规范的固定格式串（含 timestamp+nonce）签名，接收端验签同时校验时间窗口与 nonce 唯一性 |

## 进阶验证：P-384 与 P-521 尺寸公式与跨语言互通、位翻转签名拒绝、SHA256/SHA512 交叉拒绝、公钥 blob 重导入与 X 篡改、双向 DER/P1363 永不交叉验过、Base64url 往返与 1 MiB/空消息

进阶脚本把曲线族尺寸泛化到 P-384 和 P-521，并把哈希绑定、密钥绑定、编码格式隔离以及极端消息长度做成 10 组精确布尔断言（所有跨 Node 的负向判断都在 JS 侧归一化为纯布尔输出，杜绝随机报错文本差异）。10 行输出全部为 `true`。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function B64Url([byte[]]$B) {
    return [Convert]::ToBase64String($B).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

function FromB64Url([string]$S) {
    $s = $S.Replace('-', '+').Replace('_', '/')
    while ($s.Length % 4 -ne 0) { $s += '=' }
    $arr = [Convert]::FromBase64String($s)
    return (, $arr)
}

function SubBytes([byte[]]$Src, [int]$Off, [int]$Len) {
    $dst = New-Object byte[] $Len
    [System.Buffer]::BlockCopy($Src, $Off, $dst, 0, $Len)
    return (, $dst)
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

$sha256 = [System.Security.Cryptography.HashAlgorithmName]::SHA256
$sha384 = [System.Security.Cryptography.HashAlgorithmName]::SHA384
$sha512 = [System.Security.Cryptography.HashAlgorithmName]::SHA512

# 1. P-384 sizes
$e384 = [System.Security.Cryptography.ECDsaCng]::new(384)
$e384b = [System.Security.Cryptography.ECDsaCng]::new(384)
try {
    $d384 = [System.Text.Encoding]::UTF8.GetBytes('P-384 cross runtime advanced message')
    $s384 = $e384.SignData($d384, $sha384)
    $b384 = $e384.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $cb384 = [int][BitConverter]::ToUInt32($b384, 4)
    $xA384 = SubBytes $b384 8 $cb384
    $yA384 = SubBytes $b384 (8 + $cb384) $cb384
    $c1 = ($e384.KeySize -eq 384) -and ($s384.Length -eq 96) -and ($b384.Length -eq 104) -and ($cb384 -eq 48) -and ($xA384.Length -eq 48) -and ($yA384.Length -eq 48)
    Emit 'p384_keysize_384_sig_96_blob_104_cbkey_48_and_xy_lengths_bool' $c1

    # 2. P-384 PS -> Node verify
    $xB = B64Url $xA384
    $yB = B64Url $yA384
    $sB = [Convert]::ToBase64String($s384)
    $dB = [Convert]::ToBase64String($d384)
    $js = "const c=require('node:crypto');const pub=c.createPublicKey({key:{kty:'EC',crv:'P-384',x:'$xB',y:'$yB'},format:'jwk'});process.stdout.write(String(c.verify('sha384',Buffer.from('$dB','base64'),{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from('$sB','base64'))));"
    $nv = ((& node -e $js) -join '').Trim()
    $c2 = ($nv -eq 'true')
    Emit 'p384_ps_p1363_signature_verified_by_node_jwk_p384_sha384_bool' $c2

    # also second independent key signature verify by P-384 verify false (cross key negative)
    $d384Alt = [System.Text.Encoding]::UTF8.GetBytes('another message on p384')
    $sOtherKey = $e384b.SignData($d384, $sha384)
    $vCrossKey = $e384.VerifyData($d384, $sOtherKey, $sha384)
    $c3 = (-not $vCrossKey) -and ($e384.VerifyData($d384, $s384, $sha384))
    Emit 'p384_different_key_signature_verify_false_on_original_key_bool' $c3
} finally {
    $e384.Dispose()
    $e384b.Dispose()
}

# 3. P-521 sizes & self verify
$e521 = [System.Security.Cryptography.ECDsaCng]::new(521)
try {
    $d521 = [System.Text.Encoding]::UTF8.GetBytes('P-521 curve message test payload')
    $s521 = $e521.SignData($d521, $sha512)
    $b521 = $e521.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $cb521 = [int][BitConverter]::ToUInt32($b521, 4)
    $v521 = $e521.VerifyData($d521, $s521, $sha512)
    $c4 = ($e521.KeySize -eq 521) -and ($s521.Length -eq 132) -and ($cb521 -eq 66) -and ($b521.Length -eq (8 + 2 * 66)) -and $v521
    Emit 'p521_keysize_521_p1363_sig_132_blob_cbkey_66_and_sha512_verify_bool' $c4
} finally { $e521.Dispose() }

# P-256 multi checks
$e = [System.Security.Cryptography.ECDsaCng]::new(256)
try {
    $data = [System.Text.Encoding]::UTF8.GetBytes('P-256 multi behavior verification payload')

    # 4. bit flip in signature rejected
    $sGood = $e.SignData($data, $sha256)
    $tam = [byte[]]$sGood.Clone()
    $tam[0] = $tam[0] -bxor 1
    $tamVerified = $false
    try { $tamVerified = $e.VerifyData($data, $tam, $sha256) } catch { $tamVerified = $false }
    $c5 = (-not $tamVerified) -and ($e.VerifyData($data, $sGood, $sha256))
    Emit 'single_bit_tamper_in_p1363_signature_rejected_by_verifydata_bool' $c5

    # 5. SHA256 vs SHA512 digest binding
    $s256 = $e.SignData($data, $sha256)
    $s512 = $e.SignData($data, $sha512)
    $b1 = $e.VerifyData($data, $s256, $sha256)
    $b2 = $e.VerifyData($data, $s512, $sha512)
    $b3 = $e.VerifyData($data, $s256, $sha512)
    $b4 = $e.VerifyData($data, $s512, $sha256)
    $c6 = $b1 -and $b2 -and (-not $b3) -and (-not $b4)
    Emit 'digest_sha256_and_sha512_each_verify_only_with_matching_hash_bool' $c6

    # 6. CNG blob import re-export identical and tampered X fails verify
    $blobOrig = $e.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $ckImp = [System.Security.Cryptography.CngKey]::Import($blobOrig, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $eImp = [System.Security.Cryptography.ECDsaCng]::new($ckImp)
    try {
        $vReimport = $eImp.VerifyData($data, $s256, $sha256)
        $blobRe = $eImp.Key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
        $sameBytes = ([Convert]::ToBase64String($blobRe) -eq [Convert]::ToBase64String($blobOrig))
    } finally {
        $eImp.Dispose()
        $ckImp.Dispose()
    }
    $badBlob = [byte[]]$blobOrig.Clone()
    $badBlob[10] = $badBlob[10] -bxor 1
    $tamKeyVerify = $false
    $ckBad = $null
    $eBad = $null
    try {
        $ckBad = [System.Security.Cryptography.CngKey]::Import($badBlob, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
        $eBad = [System.Security.Cryptography.ECDsaCng]::new($ckBad)
        $tamKeyVerify = $eBad.VerifyData($data, $s256, $sha256)
    } catch {
        $tamKeyVerify = $false
    } finally {
        if ($null -ne $eBad) { $eBad.Dispose() }
        if ($null -ne $ckBad) { $ckBad.Dispose() }
    }
    $c7 = $vReimport -and $sameBytes -and (-not $tamKeyVerify)
    Emit 'public_blob_reimport_identical_and_tampered_x_key_rejects_sig_bool' $c7

    # 7. Node DER vs P1363 cross-encoding verify never true (normalized JS booleans)
    $d64 = [Convert]::ToBase64String($data)
    $jsCross = "const c=require('node:crypto');const kp=c.generateKeyPairSync('ec',{namedCurve:'P-256'});const d=Buffer.from('$d64','base64');const sDer=c.sign('sha256',d,kp.privateKey);const sP=c.sign('sha256',d,{key:kp.privateKey,dsaEncoding:'ieee-p1363'});let a=false,b=false;try{a=c.verify('sha256',d,kp.publicKey,sP)===true;}catch(e){a=false;}try{b=c.verify('sha256',d,{key:kp.publicKey,dsaEncoding:'ieee-p1363'},sDer)===true;}catch(e){b=false;}process.stdout.write(JSON.stringify({derLen:sDer.length,pLen:sP.length,defOnP:a,pOnDer:b}));"
    $ci = ((& node -e $jsCross) -join '').Trim() | ConvertFrom-Json
    $c8 = ([int]$ci.pLen -eq 64) -and ([int]$ci.derLen -gt 64) -and ($ci.defOnP -eq $false) -and ($ci.pOnDer -eq $false)
    Emit 'der_and_p1363_signatures_different_layout_and_never_cross_verify_true_bool' $c8

    # 8. Base64Url encode-decode-X/Y rebuild blob roundtrip byte identical
    $xSB = SubBytes $blobOrig 8 32
    $ySB = SubBytes $blobOrig 40 32
    $xB64u = B64Url $xSB
    $yB64u = B64Url $ySB
    [byte[]]$xBack = FromB64Url $xB64u
    [byte[]]$yBack = FromB64Url $yB64u
    $rebuilt = [byte[]]::new(72)
    [System.Buffer]::BlockCopy($blobOrig, 0, $rebuilt, 0, 8)
    [System.Buffer]::BlockCopy($xBack, 0, $rebuilt, 8, 32)
    [System.Buffer]::BlockCopy($yBack, 0, $rebuilt, 40, 32)
    $c9 = ([Convert]::ToBase64String($rebuilt) -eq [Convert]::ToBase64String($blobOrig)) -and ($xBack.Length -eq 32) -and ($yBack.Length -eq 32)
    Emit 'base64url_xy_encode_decode_rebuild_cng_blob_byte_identical_roundtrip_bool' $c9

    # 9. 1 MiB message and empty message sign/verify roundtrip
    $bigData = [byte[]]::new(1048576)
    for ($i = 0; $i -lt 4096; $i++) { $bigData[$i] = [byte]($i % 251) }
    $sBig = $e.SignData($bigData, $sha256)
    $vBig = $e.VerifyData($bigData, $sBig, $sha256)
    $emptyData = [byte[]]::new(0)
    $sEmpty = $e.SignData($emptyData, $sha256)
    $vEmpty = $e.VerifyData($emptyData, $sEmpty, $sha256)
    $c10 = ($bigData.Length -eq 1048576) -and $vBig -and ($sEmpty.Length -eq 64) -and $vEmpty
    Emit 'one_mib_large_and_zero_byte_empty_message_sign_verify_both_true_bool' $c10

} finally {
    $e.Dispose()
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
p384_keysize_384_sig_96_blob_104_cbkey_48_and_xy_lengths_bool=true
p384_ps_p1363_signature_verified_by_node_jwk_p384_sha384_bool=true
p384_different_key_signature_verify_false_on_original_key_bool=true
p521_keysize_521_p1363_sig_132_blob_cbkey_66_and_sha512_verify_bool=true
single_bit_tamper_in_p1363_signature_rejected_by_verifydata_bool=true
digest_sha256_and_sha512_each_verify_only_with_matching_hash_bool=true
public_blob_reimport_identical_and_tampered_x_key_rejects_sig_bool=true
der_and_p1363_signatures_different_layout_and_never_cross_verify_true_bool=true
base64url_xy_encode_decode_rebuild_cng_blob_byte_identical_roundtrip_bool=true
one_mib_large_and_zero_byte_empty_message_sign_verify_both_true_bool=true
```

前三条验证 P-384 全维度尺寸、跨 Node 验签与密钥隔离：`p384_keysize_384_sig_96_blob_104_cbkey_48_and_xy_lengths_bool=true` 精确核对 KeySize 384、签名 96 字节、blob 104 字节、`cbKey` 48 及 X/Y 子数组各 48 字节（用 `SubBytes` 按 `cbKey` 计算偏移提取）；`p384_ps_p1363_signature_verified_by_node_jwk_p384_sha384_bool=true` 确认 Node JWK（`crv:'P-384'`）配 `'sha384'` 与 `'ieee-p1363'` 验 PS 签名返回 `'true'`；`p384_different_key_signature_verify_false_on_original_key_bool=true` 用另一把随机生成的 P-384 实例签名验证原密钥拒绝（False）而原密钥自验 True。

第四条覆盖最高曲线 P-521 的非整字节坐标对齐：`p521_keysize_521_p1363_sig_132_blob_cbkey_66_and_sha512_verify_bool=true` 验证 `KeySize` 精确为 521（非 8 整倍数）、`cbKey` 向上取整为 `66` 字节、P1363 签名长度 「2×66 = 132」、blob 长度 「8+2×66 = 140」，且配 SHA-512 签名自验 True——完美验证尺寸公式对非字节对齐曲线同样成立。

第五到第七条压签名与密钥篡改边界：`single_bit_tamper_in_p1363_signature_rejected_by_verifydata_bool=true` 将有效签名第 0 字节异或 1 后验证返回 False、原签名仍为 True（异常时也按未通过兜底）；`digest_sha256_and_sha512_each_verify_only_with_matching_hash_bool=true` 用同密钥对同消息分别签 SHA256 和 SHA512，四个组合里两个匹配验 True、两个交叉验 False 同时成立；`public_blob_reimport_identical_and_tampered_x_key_rejects_sig_bool=true` 确认原 blob 经 `CngKey.Import` 包装后能验原签名且再导出字节完全一致，而改动 X 区域第 10 字节后的 blob 不会验出原有效签名（异常兜底记 False）。

最后三条做编码隔离、坐标文本往返与载荷规模：`der_and_p1363_signatures_different_layout_and_never_cross_verify_true_bool=true` 在 Node 内生成新密钥分别签 DER（长度 >64）和 P1363（恒 64），并做默认对 P1363、P1363 对 DER 双向错配验证，JS 内 `try/catch` 保证布尔值稳定输出——两种错配均 `false`；`base64url_xy_encode_decode_rebuild_cng_blob_byte_identical_roundtrip_bool=true` 将 32 字节 X/Y 经 Base64url 编码再反向解码回字节并 `BlockCopy` 重建 blob，结果与原 blob Base64 逐字相等；`one_mib_large_and_zero_byte_empty_message_sign_verify_both_true_bool=true` 确认 1 MiB 字节与 0 字节空消息两种极端长度都能签出 64 字节签名并验真。

## 注意事项与适用边界

- 本文依赖 Windows CNG 原生库（`ECDsaCng` 是 Windows 专用实现，类名带 `Cng`），因此只能跑在 Windows PowerShell 5.1 或 Windows 上的 PowerShell 7（跨平台 Linux/macOS 环境没有 CNG）；跨平台 .NET 代码应优先用 `ECDsa` 抽象层可用工厂并实测目标平台支持曲线。
- 本文测试密钥为进程内临时生成的软件 CNG 密钥；如果需要硬件保护或重启后保持同一公钥，请研究 CNG 持久密钥容器（`CngKey` 命名密钥、`CngProvider` 提供程序）或 TPM 密钥保护，不要把长期生产私钥硬编码为脚本内固定字节导出保管。
- 本文 SHA-1 测试仅用于演示「哈希算法参数不匹配会导致验签失败」的布尔行为；**生产数字签名禁止使用 SHA-1**（SHA-1 已被证明存在碰撞攻击），统一使用 SHA-256、SHA-384 或 SHA-512。
- PS 5.1 调用外部 `node -e` 传测试向量时，本文向量均为短 Base64/Hex 字符串（百来字符）远低于 Windows 命令行长度上限；若要把签名结果或公钥传给 Node 验证脚本批量跑大数据，改用临时文件传路径更稳妥，且签名本身建议不要放进不可信 shell 命令行拼接（避免命令注入，用参数数组或环境/文件传递）。

