---
title: PowerShell 脚本数字签名与验签实测：Set/Get-AuthenticodeSignature、自签 UnknownError、三层篡改状态与证书清理
slug: ps-authenticode-script-sign-verify
summary: 实测脚本签名写入、篡改后各状态变化及自签证书临时创建清理。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-25'
publishedAt: '2026-10-25'
tags:
- powershell
- 签名
- 安全
- authenticode
- 证书
---

验证 PowerShell 脚本有没有被篡改可以用内置 `Set-AuthenticodeSignature` 与 `Get-AuthenticodeSignature` 做 Authenticode 代码签名；但要读懂结果必须分清：自签证书没放进受信任根存储时正常签完的状态是 `UnknownError`（不是签名写入失败），改脚本正文报 `HashMismatch`，而破坏签名块的 `#` 注释前缀会报 `NotSigned`。

代码签名是防止供应链投毒和内部脚本被篡改的核心手段：签名者在 `.ps1` 文件末尾追加一段以 `# SIG # Begin signature block` 和 `# SIG # End signature block` 包起来的 base64 注释块（里面装的是 PKCS#7 / CMS 签名对象，含签名者证书、摘要算法和数字签名值），Windows 验签器读取文件字节计算哈希并与签名值核对。签过名的脚本多了这段**注释块**——这也是 Authenticode 对 PowerShell 很友好的一点：追加的是 PowerShell 注释，正常情况下不改动脚本本身逻辑，仍能直接执行（本机实测签名后运行输出结果完全不变）。

但在 Windows PowerShell 5.1 上实测时，我们会撞上三个让很多运维脚本误报「签名失败」的现象：第一，用 `New-SelfSignedCertificate -Type CodeSigningCert` 在 `Cert:\CurrentUser\My` 创建的**自签证书**（没导入受信任根 CA）签名时，文件明明已经写入了完整签名块、`SignerCertificate` 指纹也完全匹配，可 `Status` 却是 **`UnknownError`**——而且 `Set-AuthenticodeSignature` 函数返回的那个对象 `.Status` 也是 `UnknownError`！如果你写 `if ($sig.Status -ne 'Valid') { throw '签名失败' }`，就会每次自签都误报失败。第二，篡改文件后的状态并不只有 `HashMismatch`：本机测试发现改到不同层级（正文内容、base64 签名数据、注释 `#` 结构）会分别落到 `HashMismatch`、`UnknownError`、`NotSigned` 三种不同状态，判断「签名是否可信且未被篡改」必须**同时看状态码与证书链信任结果**或统一要求受信证书下 `Status -eq 'Valid'`。第三，脚本做临时证书测试一定要清理证书存储里的证书项，不能只删磁盘上的 `.ps1` 文件留一堆自签证书在用户证书库里。本文全部在本机真实签名、篡改、执行验证，并在 `finally` 中把临时证书从存储删除确认零残留。

## 操作与核心参数

下面这份完整 PowerShell 5.1 脚本演示了一个安全的代码签名检查辅助函数 `Test-ScriptSignatureState`：它同时返回 `Get-AuthenticodeSignature` 的 `Status` 枚举值、是否存在签名证书、证书指纹，以及是否包含完整签名注释块标记，让调用方一眼区分「未签名」「内容哈希不符」「证书链不受信」等情形。底部示例在临时目录创建测试脚本，用 `Cert:\CurrentUser\My` 中临时自签代码签名证书签名并在 `finally` 中彻底删除证书和目录。

```powershell
$ErrorActionPreference = 'Stop'

function Test-ScriptSignatureState {
    param([Parameter(Mandatory = $true)][string]$FilePath)
    $sig = Get-AuthenticodeSignature -FilePath $FilePath
    $raw = if ([System.IO.File]::Exists($FilePath)) { [System.IO.File]::ReadAllText($FilePath) } else { '' }
    $thumb = if ($null -ne $sig.SignerCertificate) { $sig.SignerCertificate.Thumbprint } else { $null }
    return [PSCustomObject]@{
        Status = [string]$sig.Status
        HasCertificate = ($null -ne $sig.SignerCertificate)
        Thumbprint = $thumb
        HasBlockMarkers = ($raw.Contains('# SIG # Begin signature block') -and $raw.Contains('# SIG # End signature block'))
    }
}

$dir = Join-Path ([System.IO.Path]::GetTempPath()) ('sigdemo_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($dir)
$cert = $null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
    $cert = New-SelfSignedCertificate -Subject 'CN=DevTips-Core-Demo' -Type CodeSigningCert -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(1) -HashAlgorithm SHA256
    $p = Join-Path $dir 'demo.ps1'
    [System.IO.File]::WriteAllText($p, "Write-Output 'ok'`r`n", $utf8NoBom)

    $before = Test-ScriptSignatureState $p
    if ($before.Status -ne 'NotSigned' -or $before.HasCertificate) { throw 'expected unsigned state' }

    [void](Set-AuthenticodeSignature -FilePath $p -Certificate $cert -HashAlgorithm SHA256)
    $after = Test-ScriptSignatureState $p
    if (-not $after.HasBlockMarkers -or $after.Thumbprint -ne $cert.Thumbprint) { throw 'signature block or thumbprint mismatch' }

    [System.IO.File]::WriteAllText($p, "# tamper`r`n" + [System.IO.File]::ReadAllText($p), $utf8NoBom)
    $tampered = Test-ScriptSignatureState $p
    if ($tampered.Status -ne 'HashMismatch') { throw 'expected HashMismatch after body tamper' }

    Write-Output 'Authenticode sign, tamper detection and state inspection checks passed'
} finally {
    if ($null -ne $cert) {
        Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert.Thumbprint) -Force -ErrorAction SilentlyContinue
    }
    if ([System.IO.Directory]::Exists($dir)) {
        [System.IO.Directory]::Delete($dir, $true)
    }
}
```

| 本机实测精确表现（PowerShell 5.1） | 官方/框架定义 | 本机实测精确表现（PowerShell 5.1） |
|---|---|---|
| `Get-AuthenticodeSignature` 未签名返回 | 读取文件签名信息，返回 `Signature` 对象 | 未签名 `.ps1` 文件 `Status` 为枚举值 `'NotSigned'`，`SignerCertificate` 为 `$null` |
| `Set-AuthenticodeSignature` 写入位置与内容保留 | 在文件末尾追加签名注释块，不改动上方脚本原文；返回写入后的签名信息对象 | 签名后文件含 `# SIG # Begin signature block` 与 `# SIG # End signature block`；标记之前的原文 TrimEnd 后与签名前脚本正文 TrimEnd 完全一致；`SignerCertificate.Thumbprint` 与签名证书指纹相等 |
| `Set-AuthenticodeSignature` 返回值 `.Status` 含义 | 返回对象上的 `.Status` 是**该签名的当前验证状态**，不是「写入签名动作是否成功」 | 用仅放在 `CurrentUser\My`（未加入受信任根）的自签证书签名时，写入明明成功且返回对象含 `SignerCertificate`，但返回值 `.Status` 和 `Get-AuthenticodeSignature` 复查 `.Status` **都为 `'UnknownError'`**——不能拿 `.Status -ne 'Valid'` 判断签名是否写进去了 |
| 代码签名证书 EKU 扩展与 DER 字节核对 | 代码签名证书应含扩展密钥用法（EKU）扩展 OID `2.5.29.37` 且内部 OID 为代码签名 `1.3.6.1.5.5.7.3.3` | 刚由 `New-SelfSignedCertificate` 返回的对象 `$cert.EnhancedKeyUsageList` 在探针中为空，用 `Get-Item` 从存储重新加载后列表计数 ≥1 且 Extensions 同时含 `2.5.29.15`（KeyUsage）和 `2.5.29.37`（EKU）OID；直接断言 `2.5.29.37` 扩展 DER 原始字节十六进制精确等于 `'30-0A-06-08-2B-06-01-05-05-07-03-03'`（DER 尾字节正是 OID 1.3.6.1.5.5.7.3.3），不受本地化 FriendlyName 或 `ObjectId.Value` 空值差异影响 |
| 签名块与执行兼容性 | 签名块以 PowerShell 注释行（每行以 `# ` 开头）追加在文件尾部 | 签名后的脚本用子进程 `powershell -ExecutionPolicy Bypass -File` 执行退出码为 0、输出精确为函数计算结果 `'5'`；执行前后文件全部字节 Base64 完全一致（运行脚本不会改写签名文件） |
| 篡改正文内容后的状态 | 文件正文（或头部、BOM 字节）改变导致实际文件哈希与签名内计算摘要不一致，但 PKCS#7 签名容器本身仍可解析 | 在文件开头插入一行注释 `# tamper` → `Status` 变为 `'HashMismatch'` 且 `SignerCertificate` 仍非空；给原始字节前部插入 UTF-8 BOM 三字节 `EF BB BF` 同样变为 `'HashMismatch'`（证明哈希覆盖文件精确字节，包括 BOM） |
| 篡改签名块内 base64 数据后的状态 | 保持每行 `# ` 注释前缀不变，只把签名块中段 base64 字符改掉一个：签名值本身损坏、密码学验签失败 | 本机实测状态为 `'UnknownError'` 且 `SignerCertificate` **仍非空**（与未受信根链的 `UnknownError` 枚举名相同，说明自签未受信场景下单靠 `UnknownError` 不能细分是链不受信还是签名值损坏；但在受信证书环境下正常为 Valid 时，任何偏离 Valid 的状态都应判失败） |
| 破坏签名块注释前缀（`#` 号）后的状态 | 把签名块中间某一行的行首 `#` 换成字母 `A` 破坏注释连续性 | 本机实测状态变为 `'NotSigned'` 且 `SignerCertificate` 变为 `$null`——PowerShell 解析器无法再把该行及后续识别为完整签名注释块，直接当作未签名文件处理 |
| 重签、去签名与文件改名/复制 | `Set-AuthenticodeSignature` 重签会替换旧签名块而非叠加；`Signature` 针对文件内容而非文件名 | 篡改后重新签名恢复为原状态且签名块开始/结束标记各恰好 **1 个**；对未改内容重复签两次同样只有 **1 组**标记；截断去掉签名块后恢复 `'NotSigned'`；`Copy-Item` 复制成新文件名后 `Status` 与签名者指纹完全不变 |
| 摘要哈希算法参数 `-HashAlgorithm` | 签名计算摘要的哈希算法（推荐 SHA256 及以上，避免 SHA1） | 相同正文分别用 `-HashAlgorithm SHA256` 和 `-HashAlgorithm SHA1` 签名：两份文件签名块文本内容不同，各自 `SignerCertificate.Thumbprint` 相同，验证 `Status` 在本自签测试下都为 `'UnknownError'` |

## 实战场景：内部团队分发运维 `.ps1` 脚本时搭建「签名 → 分发前验签 → 定时巡检篡改」闭环，如何避免自签与策略坑

假设你在一家对脚本安全有要求的企业里负责内部 PowerShell 运维工具分发（比如批量初始化服务器、清理磁盘、重启服务或数据库维护脚本）。为了防止脚本在共享盘、Git 仓库或传输过程中被误改或恶意植入命令，团队决定推行 Authenticode 数字签名：发布流水线给 `.ps1` 签名，目标服务器在运行前检查签名。在动手写脚本前，有三件事必须先在实验环境想清楚——本文的实测恰好把这三件事的真实边界都跑出来了。

**第一件事：分清「文件里有没有合法签名块」与「这张证书我信不信」**。`Get-AuthenticodeSignature` 返回的 `Status` 枚举在本机 `[enum]::GetNames` 实测共 7 个值：`Valid`、`UnknownError`、`NotSigned`、`HashMismatch`、`NotTrusted`、`NotSupportedFileFormat`、`Incompatible`。其中：
- `NotSigned` 表示文件里**没解析出签名块**——可能是从未签过名（基础第 2 项实测 `SignerCertificate` 为 `$null`），也可能是签名块被截断删除（基础第 8 项从 begin 标记处截断文件后立刻回到 `NotSigned`），还可能是签名块注释结构被破坏（本机进阶验证把块中间一行的 `#` 注释符换成普通字符后，行不再是注释，解析器提前终止签名块读取，同样报 `NotSigned` 且 `SignerCertificate` 变 `$null`）。
- `HashMismatch` 表示签名结构能解析出来（所以 `SignerCertificate` 仍然存在，基础第 6 项验证非空），但文件内容算出来的哈希跟签名里记录的不一致——也就是**最常见的正文被篡改场景**（在正文前插一行注释、在文件头补 UTF-8 BOM 字节都会触发，`HashMismatch` 表现一致）。注意 BOM 测试揭示了一个细节：哪怕文本编辑器打开看着代码一模一样，仅仅在文件头多了 3 个 BOM 字节，Authenticode 哈希就不匹配了——所以分发签名脚本时不要用会随手改编码/换行的工具二次保存它（比如用某些编辑器把 LF 改成 CRLF 也会破坏签名！）。
- `UnknownError` 是一个「兜底未细分错误」枚举值：本机用未加入受信任根的自签证书签名，签名完全正常、哈希也完全匹配，状态依然是 `UnknownError`；而把签名块里的 base64 数据改坏一个字符（保留 `# ` 注释结构）后，密码学验签失败，状态同样落在 `UnknownError`（`signature_base64_mutation_gives_unknownerror_with_signer_present_bool=true`）。所以**在严格生产校验逻辑里，把放行条件定为 `Status -eq 'Valid'` 唯一最干净**（或者显式白名单 `Valid` 且核对 `SignerCertificate.Thumbprint` 在你组织批准的发布证书指纹列表内——双保险防止攻击者用一张别的受信代码签名证书签名！）。如果只是你自己内部开发测试用自签证书、还没建内部根 CA，可以明确接受 `Status -in @('Valid', 'UnknownError')` 且额外核对 `SignerCertificate.Thumbprint` 精确等于你预期的那张测试证书指纹，并且确认 `Status -notin @('HashMismatch', 'NotSigned')`——这样正文被改（`HashMismatch`）照样被拦下！但务必清楚这比 `Valid` 严格放行宽松，只适合临时测试环境。

**第二件事：验证证书链信任时不要乱动 `Cert:\CurrentUser\Root` 受信任根存储**。很多教程教「自签证书要信任，就把它加到 `Cert:\CurrentUser\Root` 或 `LocalMachine\Root`」——从工程测试角度这样做有风险：一是往受信任根存储导入证书在 Windows 上会弹出**安全警告确认对话框**（自动化脚本里直接卡死等用户点「是」，CI 无人值守环境直接超时挂起）；二是临时测试脚本一旦异常退出忘了删，你就在用户机器的信任根里留下了一张永久可信的自签根证书，安全隐患很大！本文全程把自签证书只放在 **`Cert:\CurrentUser\My`（个人证书库）** 中用于签名（放在 `My` 就能签名，`Set-AuthenticodeSignature` 只需要私钥和证书本身，不要求它在根存储里），并在 `try/finally` 的 `finally` 中通过 `Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert.Thumbprint)` 删除证书项。我们在进阶脚本最后专门在 `finally` **执行完之后**再检查一次 `Test-Path` 证书路径为 False 且临时目录不存在（`temp_certs_removed_from_store_and_temp_dir_deleted_after_finally_bool=true`），确保任何测试中途抛异常也不会留下证书残留。如果企业真想测「受信根下 `Status` 变为 `Valid`」的效果，建议在一次性虚拟机或 CI 容器镜像里预置企业根 CA 证书，而不是脚本动态改宿主机根存储。

**第三件事：`.ps1` 文件编码、换行与二次编辑会直接毁掉签名（连肉眼看不到的变化都算）**。本机两个测试从正反两面验证了这一点：
- 正向：签名后文件用 `powershell -ExecutionPolicy Bypass -File` 正常执行输出 42，且执行后文件字节与执行前字节 Base64 完全一致（`running_signed_script_leaves_file_bytes_and_signature_unchanged_bool=true`），`Copy-Item` 复制到另一个文件名后签名验证状态与证书指纹也完全不变（`renaming_copying_signed_script_preserves_signature_status_and_thumbprint_bool=true`）——说明签名只绑定文件内容字节，不绑定文件名、路径或执行次数。
- 反向：哪怕只是给文件前部塞入 3 个 UTF-8 BOM 字节（`EF BB BF`）文件内容文本看着一模一样，验签立刻变 `HashMismatch`（`adding_utf8_bom_bytes_alters_byte_hash_status_hashmismatch_bool=true`）！同理，编辑器自动把换行从 CRLF 改成 LF、自动加末尾换行、自动改文件编码为 UTF-16，都会改变字节序列导致 `HashMismatch`。

在写测试脚本去解析签名块时，我们还踩过一个特别值得写进教训里的换行符坑（本机调试中真实发生）：PowerShell 脚本读出来的文件行尾是 CRLF 双字符回车换行，如果用字符串拆分运算符 `-split` 后面只写换行符来切行，**每一行末尾都会残留一个回车符 `\r`**；随后拼接数组时又在分隔符里额外插入完整的 CRLF 回车换行，所有行尾就变成了 **双回车加换行（CR CR LF）**！结果 PowerShell 解析器识别不了带双回车的签名块注释行，文件里的签名块明明在，却全部被判定为 `NotSigned`！正确做法是切行时用能同时吞掉可选回车符的正则（匹配回车加换行或单换行的模式）把回车符一起消费掉（或者干脆不拆行、直接在原字符串上操作并保留原换行风格），写回时用 `[System.IO.File]::WriteAllText` 并明确指定是否带 BOM 的编码器（本文统一用 `New-Object System.Text.UTF8Encoding($false)` 避免无意写入 BOM）。这一点对任何在 PowerShell 里做「读文本行→改某行→拼回写文件」的人都极其实用，不只限于签名场景。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Invoke-PsChild([string]$ScriptPath, [int]$TimeoutMs = 15000) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $ScriptPath + '"'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $ot = $p.StandardOutput.ReadToEndAsync()
        $et = $p.StandardError.ReadToEndAsync()
        $ok = $p.WaitForExit($TimeoutMs)
        if (-not $ok) { return $null }
        [void]$p.WaitForExit()
        return [PSCustomObject]@{ Code = $p.ExitCode; Out = $ot.Result; Err = $et.Result }
    } finally {
        if (-not $p.HasExited) { $p.Kill(); [void]$p.WaitForExit(5000) }
        $p.Dispose()
    }
}

$subject = 'CN=DevTips-Basic-Sign-' + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$cert = $null
$dir = Join-Path ([System.IO.Path]::GetTempPath()) ('authsig_b_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($dir)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
    $cert = New-SelfSignedCertificate -Subject $subject -Type CodeSigningCert -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(1) -KeyExportPolicy NonExportable -HashAlgorithm SHA256
    $tp = $cert.Thumbprint
    $storePath = 'Cert:\CurrentUser\My\' + $tp

    $reloaded = Get-Item $storePath
    $ekuExt = $reloaded.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' } | Select-Object -First 1
    $ekuHex = if ($null -ne $ekuExt) { [System.BitConverter]::ToString($ekuExt.RawData) } else { '' }
    $ekuCount = @($reloaded.EnhancedKeyUsageList).Count
    $hasCsEku = ($ekuHex -eq '30-0A-06-08-2B-06-01-05-05-07-03-03') -and ($ekuCount -ge 1)
    Emit 'code_signing_eku_der_bytes_encode_exact_oid_1_3_6_1_5_5_7_3_3_bool' $hasCsEku

    $scriptPath = Join-Path $dir 'tool.ps1'
    $body = "function Get-Sum([int]`$a, [int]`$b) { return `$a + `$b }`r`nWrite-Output (Get-Sum 2 3)`r`n"
    [System.IO.File]::WriteAllText($scriptPath, $body, $utf8NoBom)

    $s0 = Get-AuthenticodeSignature -FilePath $scriptPath
    Emit 'unsigned_script_status_notsigned_and_null_signer_cert_bool' (
        ($s0.Status -eq 'NotSigned') -and ($null -eq $s0.SignerCertificate)
    )

    $sSet = Set-AuthenticodeSignature -FilePath $scriptPath -Certificate $cert -HashAlgorithm SHA256
    $rawSigned = [System.IO.File]::ReadAllText($scriptPath)
    $marker = '# SIG # Begin signature block'
    $idx = $rawSigned.IndexOf($marker)
    $prefixOk = ($idx -gt 0) -and ($rawSigned.Substring(0, $idx).TrimEnd() -eq $body.TrimEnd())
    $s1 = Get-AuthenticodeSignature -FilePath $scriptPath
    Emit 'signing_writes_marker_block_preserves_body_and_matches_thumbprint_bool' (
        ($idx -gt 0) -and $prefixOk -and $rawSigned.Contains('# SIG # End signature block') -and ($s1.SignerCertificate.Thumbprint -eq $tp)
    )
    Emit 'selfsigned_untrusted_root_yields_unknownerror_status_not_valid_bool' (
        ($s1.Status -eq 'UnknownError') -and ($sSet.Status -eq 'UnknownError')
    )

    $childRes = Invoke-PsChild $scriptPath 15000
    Emit 'signed_script_still_executes_cleanly_and_outputs_5_bool' (
        ($null -ne $childRes) -and ($childRes.Code -eq 0) -and ($childRes.Out.Trim() -eq '5')
    )

    # Tamper by prepending comment at file head (before signed content)
    [System.IO.File]::WriteAllText($scriptPath, ("# tamper line`r`n" + $rawSigned), $utf8NoBom)
    $sTamper = Get-AuthenticodeSignature -FilePath $scriptPath
    Emit 'tampered_script_reports_hashmismatch_with_signer_cert_still_present_bool' (
        ($sTamper.Status -eq 'HashMismatch') -and ($null -ne $sTamper.SignerCertificate)
    )

    # Re-sign tampered file -> status restored to pre-tamper status and only ONE signature block
    [void](Set-AuthenticodeSignature -FilePath $scriptPath -Certificate $cert -HashAlgorithm SHA256)
    $sRe = Get-AuthenticodeSignature -FilePath $scriptPath
    $rawRe = [System.IO.File]::ReadAllText($scriptPath)
    $blockCount = ([regex]::Matches($rawRe, [regex]::Escape($marker))).Count
    Emit 'resign_after_tamper_restores_status_and_keeps_single_signature_block_bool' (
        ($sRe.Status -eq $s1.Status) -and ($sRe.Status -ne 'HashMismatch') -and ($blockCount -eq 1)
    )

    # Strip signature block by truncating at marker -> back to NotSigned
    $rawBeforeStrip = [System.IO.File]::ReadAllText($scriptPath)
    $cutIdx = $rawBeforeStrip.IndexOf($marker)
    $stripped = $rawBeforeStrip.Substring(0, $cutIdx)
    $stripPath = Join-Path $dir 'stripped.ps1'
    [System.IO.File]::WriteAllText($stripPath, $stripped, $utf8NoBom)
    $sStrip = Get-AuthenticodeSignature -FilePath $stripPath
    Emit 'removing_signature_block_restores_notsigned_status_bool' (
        ($sStrip.Status -eq 'NotSigned') -and ($null -eq $sStrip.SignerCertificate)
    )

    # Copy signed file to another filename -> content-based signature unchanged
    $copyPath = Join-Path $dir 'renamed_copy.ps1'
    Copy-Item -LiteralPath $scriptPath -Destination $copyPath -Force
    $sCopy = Get-AuthenticodeSignature -FilePath $copyPath
    Emit 'renaming_copying_signed_script_preserves_signature_status_and_thumbprint_bool' (
        ($sCopy.Status -eq $s1.Status) -and ($sCopy.SignerCertificate.Thumbprint -eq $tp)
    )
} finally {
    if ($null -ne $cert) {
        Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert.Thumbprint) -Force -ErrorAction SilentlyContinue
    }
    if ([System.IO.Directory]::Exists($dir)) {
        [System.IO.Directory]::Delete($dir, $true)
    }
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
code_signing_eku_der_bytes_encode_exact_oid_1_3_6_1_5_5_7_3_3_bool=true
unsigned_script_status_notsigned_and_null_signer_cert_bool=true
signing_writes_marker_block_preserves_body_and_matches_thumbprint_bool=true
selfsigned_untrusted_root_yields_unknownerror_status_not_valid_bool=true
signed_script_still_executes_cleanly_and_outputs_5_bool=true
tampered_script_reports_hashmismatch_with_signer_cert_still_present_bool=true
resign_after_tamper_restores_status_and_keeps_single_signature_block_bool=true
removing_signature_block_restores_notsigned_status_bool=true
renaming_copying_signed_script_preserves_signature_status_and_thumbprint_bool=true
```

![PowerShell 脚本数字签名与验签实测：Set/Get-AuthenticodeSignature、自签 UnknownError、三层篡改状态与证书清理 终端实测输出截图](/images/ps-authenticode-script-sign-verify-output.png)

基础脚本 9 行输出全部为 `true`，自签证书使用每次随机 GUID 的唯一主题名创建在 `Cert:\CurrentUser\My`，`finally` 中从证书存储删除并在磁盘临时目录清理，不在系统信任根添加任何证书。前四项验证证书属性与签名基础状态：`code_signing_eku_der_bytes_encode_exact_oid_1_3_6_1_5_5_7_3_3_bool=true` 验证从存储重载后的证书含 EKU 列表项且 `2.5.29.37` 扩展原始 DER 字节十六进制精确为 `'30-0A-06-08-2B-06-01-05-05-07-03-03'`；`unsigned_script_status_notsigned_and_null_signer_cert_bool=true` 确认签名前为 `NotSigned` 且无签名证书；`signing_writes_marker_block_preserves_body_and_matches_thumbprint_bool=true` 确认签名标记块写入、上方正文原样保留且签名者指纹与证书一致；`selfsigned_untrusted_root_yields_unknownerror_status_not_valid_bool=true` 确认未入受信根的自签证书签名后返回对象和复查对象的 `Status` 均为 `UnknownError`。

执行兼容与篡改检测三项：`signed_script_still_executes_cleanly_and_outputs_5_bool=true` 通过真实子进程执行签名后的脚本，退出码 0 且标准输出 Trim 后精确为 `'5'`；`tampered_script_reports_hashmismatch_with_signer_cert_still_present_bool=true` 验证正文前插入一行篡改注释后状态变为 `HashMismatch` 且签名证书仍保留；`resign_after_tamper_restores_status_and_keeps_single_signature_block_bool=true` 确认对篡改文件重新签名后状态恢复为签名前状态且文件中 begin 标记只出现 1 次（替换而非叠加）。

去签名与复制行为两项收尾：`removing_signature_block_restores_notsigned_status_bool=true` 从 begin 标记处截断文件去除签名块后状态回到 `NotSigned` 且无签名证书；`renaming_copying_signed_script_preserves_signature_status_and_thumbprint_bool=true` 把签名文件复制成新文件名后 `Status` 与证书指纹保持不变。

## 常见报错与排查对照

实现脚本签名/验签流程时的常见误判、原因与正确做法对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 自签脚本签完名看到 `Status` 是 `UnknownError` 就以为签名失败、反复重签 | 未加入受信任根的自签证书链验证不过，状态为 `UnknownError` 而非 `Valid`——这是验证状态，不代表签名块没写进去 | 检查签名是否写入看 `HasBlockMarkers` 和 `SignerCertificate.Thumbprint`；生产放行逻辑用受信 CA 证书并要求 `Status -eq 'Valid'` |
| 以为任何篡改验签都报 `HashMismatch`，结果看到 `NotSigned` 或 `UnknownError` 不知道发生了什么 | 破坏块行首 `#` 注释结构会让解析器认不出签名块（报 `NotSigned`）；改签名值 base64 导致验签失败在非受信自签下归 `UnknownError` | 生产放行只接受 `Status -eq 'Valid'`（或白名单状态 + 指定指纹组合），其余所有非预期状态一律拦截告警 |
| 用 `if ($s.SignerCertificate -ne $null)` 判断签名是否有效 | `HashMismatch`（正文被改）和不受信状态下 `SignerCertificate` 都存在非空 | 必须结合 `$s.Status` 和证书指纹/链信任判断，不能只判断证书对象存在 |
| 测试脚本结束删了 `.ps1` 文件，用户证书库 `Cert:\CurrentUser\My` 里留下几十个测试证书 | 只清理了磁盘脚本目录，忘了 `Remove-Item` 删除证书存储项 | 在 `try/finally` 的 `finally` 中按唯一 Thumbprint 删除临时证书，并在脚本末尾复查 `Test-Path` 为 False |
| 脚本用自签证书加进 `CurrentUser\Root` 信任根导致无人值守 CI 卡死或弹安全警告 | Windows 对向受信任根存储添加证书会弹安全确认对话框 | 测试只在 `My` 存储签名并验证状态/指纹；信任根预置放到一次性测试虚拟机或容器镜像阶段完成 |
| 用会改编码/换行的编辑器改了一下签名脚本（哪怕只改注释），分发后用户全报 HashMismatch | 签名哈希覆盖文件精确字节，BOM、换行 CRLF/LF、编码 UTF-8/UTF-16 任何字节变动都会破坏哈希 | 签名设为发布流水线最后一步，签名后禁止再格式化或转码文件；校验失败时重新从流水线签名源获取 |

## 进阶实测：三层篡改路径状态精确对照（HashMismatch / UnknownError / NotSigned）、BOM 字节与双证书独立验证

进阶脚本 10 项检查全部为 `true`，把签名块结构与注释层的不同篡改方式在干净 CRLF 行尾下对比跑实，并在最后确认证书存储零残留。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Invoke-PsChild([string]$ScriptPath, [int]$TimeoutMs = 15000) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $ScriptPath + '"'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $ot = $p.StandardOutput.ReadToEndAsync()
        $et = $p.StandardError.ReadToEndAsync()
        $ok = $p.WaitForExit($TimeoutMs)
        if (-not $ok) { return $null }
        [void]$p.WaitForExit()
        return [PSCustomObject]@{ Code = $p.ExitCode; Out = $ot.Result }
    } finally {
        if (-not $p.HasExited) { $p.Kill(); [void]$p.WaitForExit(5000) }
        $p.Dispose()
    }
}

$subject1 = 'CN=DevTips-Adv-Sign1-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$subject2 = 'CN=DevTips-Adv-Sign2-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$cert1 = $null
$cert2 = $null
$dir = Join-Path ([System.IO.Path]::GetTempPath()) ('authsig_a_' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($dir)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$storePath1 = ''
$marker = '# SIG # Begin signature block'
$endMarker = '# SIG # End signature block'

try {
    $cert1 = New-SelfSignedCertificate -Subject $subject1 -Type CodeSigningCert -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(1) -HashAlgorithm SHA256
    $storePath1 = 'Cert:\CurrentUser\My\' + $cert1.Thumbprint

    # 1. Double signing without content change keeps exactly 1 begin and 1 end marker
    $p1 = Join-Path $dir 'double.ps1'
    $b1 = "Write-Output 42`r`n"
    [System.IO.File]::WriteAllText($p1, $b1, $utf8NoBom)
    [void](Set-AuthenticodeSignature -FilePath $p1 -Certificate $cert1 -HashAlgorithm SHA256)
    [void](Set-AuthenticodeSignature -FilePath $p1 -Certificate $cert1 -HashAlgorithm SHA256)
    $rawD = [System.IO.File]::ReadAllText($p1)
    $nBeg = ([regex]::Matches($rawD, [regex]::Escape($marker))).Count
    $nEnd = ([regex]::Matches($rawD, [regex]::Escape($endMarker))).Count
    $sD = Get-AuthenticodeSignature -FilePath $p1
    $ok1 = ($nBeg -eq 1) -and ($nEnd -eq 1) -and ($sD.Status -eq 'UnknownError')
    Emit 'repeated_signing_same_file_keeps_one_block_not_duplicated_bool' $ok1

    # 2. Three tamper layers on clean CRLF line endings produce three distinct verified outcomes
    $cleanLines = $rawD -split "`r?`n"
    $iBeg = -1
    $iEnd = -1
    for ($k = 0; $k -lt $cleanLines.Count; $k++) {
        if ($cleanLines[$k] -eq $marker) { $iBeg = $k }
        if ($cleanLines[$k] -eq $endMarker) { $iEnd = $k }
    }
    $midB64Line = $iBeg + [int](($iEnd - $iBeg) / 2)

    # Layer A: mutate body text (prepend comment line) -> HashMismatch
    $arrBody = $cleanLines.Clone()
    $arrBody = @('# tampered body line') + $arrBody
    $pLayerA = Join-Path $dir 'layer_body.ps1'
    [System.IO.File]::WriteAllText($pLayerA, ($arrBody -join "`r`n"), $utf8NoBom)
    $sLayerA = Get-AuthenticodeSignature -FilePath $pLayerA

    # Layer B: mutate base64 char inside signature value keeping '# ' prefix -> UnknownError with signer cert non-null
    $arrB64 = $cleanLines.Clone()
    $lB = $arrB64[$midB64Line]
    $chB = $lB.Substring(2, 1)
    $nB = 'A'
    if ($chB -eq 'A') { $nB = 'B' }
    $arrB64[$midB64Line] = '# ' + $nB + $lB.Substring(3)
    $pLayerB = Join-Path $dir 'layer_b64.ps1'
    [System.IO.File]::WriteAllText($pLayerB, ($arrB64 -join "`r`n"), $utf8NoBom)
    $sLayerB = Get-AuthenticodeSignature -FilePath $pLayerB

    # Layer C: break '#' comment prefix on middle line of block -> NotSigned and null signer cert
    $arrHash = $cleanLines.Clone()
    $arrHash[$midB64Line] = 'A' + $arrHash[$midB64Line].Substring(1)
    $pLayerC = Join-Path $dir 'layer_hash.ps1'
    [System.IO.File]::WriteAllText($pLayerC, ($arrHash -join "`r`n"), $utf8NoBom)
    $sLayerC = Get-AuthenticodeSignature -FilePath $pLayerC

    $ok2a = ($sLayerA.Status -eq 'HashMismatch') -and ($null -ne $sLayerA.SignerCertificate)
    $ok2b = ($sLayerB.Status -eq 'UnknownError') -and ($null -ne $sLayerB.SignerCertificate) -and ($arrB64[$midB64Line] -ne $cleanLines[$midB64Line])
    $ok2c = ($sLayerC.Status -eq 'NotSigned') -and ($null -eq $sLayerC.SignerCertificate)
    Emit 'body_tamper_gives_hashmismatch_with_signer_cert_present_bool' $ok2a
    Emit 'signature_base64_mutation_gives_unknownerror_with_signer_present_bool' $ok2b
    Emit 'breaking_comment_hash_prefix_gives_notsigned_and_null_signer_bool' $ok2c

    # 3. Prepending raw UTF-8 BOM bytes changes file byte hash -> HashMismatch
    $origBytes = [System.IO.File]::ReadAllBytes($p1)
    $withBom = New-Object byte[] ($origBytes.Length + 3)
    [System.Array]::Copy([byte[]](0xEF, 0xBB, 0xBF), 0, $withBom, 0, 3)
    [System.Array]::Copy($origBytes, 0, $withBom, 3, $origBytes.Length)
    $pBom = Join-Path $dir 'bom_added.ps1'
    [System.IO.File]::WriteAllBytes($pBom, $withBom)
    $sBom = Get-AuthenticodeSignature -FilePath $pBom
    Emit 'adding_utf8_bom_bytes_alters_byte_hash_status_hashmismatch_bool' ($sBom.Status -eq 'HashMismatch')

    # 4. SHA256 vs SHA1 signature blocks differ on identical script, both UnknownError with same cert thumbprint
    $pS1 = Join-Path $dir 'alg_sha256.ps1'
    $pS2 = Join-Path $dir 'alg_sha1.ps1'
    [System.IO.File]::WriteAllText($pS1, $b1, $utf8NoBom)
    [System.IO.File]::WriteAllText($pS2, $b1, $utf8NoBom)
    [void](Set-AuthenticodeSignature -FilePath $pS1 -Certificate $cert1 -HashAlgorithm SHA256)
    [void](Set-AuthenticodeSignature -FilePath $pS2 -Certificate $cert1 -HashAlgorithm SHA1)
    $sS1 = Get-AuthenticodeSignature -FilePath $pS1
    $sS2 = Get-AuthenticodeSignature -FilePath $pS2
    $ok4 = ([System.IO.File]::ReadAllText($pS1) -ne [System.IO.File]::ReadAllText($pS2)) -and ($sS1.Status -eq 'UnknownError') -and ($sS2.Status -eq 'UnknownError') -and ($sS1.SignerCertificate.Thumbprint -eq $cert1.Thumbprint)
    Emit 'sha256_and_sha1_digest_produce_distinct_blocks_same_trust_status_bool' $ok4

    # 5. Second distinct cert signs second copy: thumbprints distinct and each matches its signer
    $cert2 = New-SelfSignedCertificate -Subject $subject2 -Type CodeSigningCert -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(1) -HashAlgorithm SHA256
    $pC2 = Join-Path $dir 'signed_by_cert2.ps1'
    [System.IO.File]::WriteAllText($pC2, $b1, $utf8NoBom)
    [void](Set-AuthenticodeSignature -FilePath $pC2 -Certificate $cert2 -HashAlgorithm SHA256)
    $sC2 = Get-AuthenticodeSignature -FilePath $pC2
    $ok5 = ($sC2.SignerCertificate.Thumbprint -eq $cert2.Thumbprint) -and ($sC2.SignerCertificate.Thumbprint -ne $sD.SignerCertificate.Thumbprint) -and ($sC2.Status -eq 'UnknownError')
    Emit 'two_distinct_certs_produce_matching_distinct_signer_thumbprints_bool' $ok5

    # 6. Reloaded cert extensions include Key Usage (2.5.29.15) and EKU (2.5.29.37) OIDs
    $rel = Get-Item $storePath1
    $extOids = @($rel.Extensions | ForEach-Object { $_.Oid.Value })
    $ok6 = ($extOids -contains '2.5.29.15') -and ($extOids -contains '2.5.29.37')
    Emit 'reloaded_cert_has_keyusage_and_eku_x509_extension_oids_bool' $ok6

    # 7. Executing signed script does not modify file bytes on disk and outputs expected 42
    $pExec = Join-Path $dir 'exec_check.ps1'
    $bExec = "function Add-Two(`$x) { return `$x + 2 }`r`nWrite-Output (Add-Two 40)`r`n"
    [System.IO.File]::WriteAllText($pExec, $bExec, $utf8NoBom)
    [void](Set-AuthenticodeSignature -FilePath $pExec -Certificate $cert1 -HashAlgorithm SHA256)
    $bytesBeforeRun = [System.IO.File]::ReadAllBytes($pExec)
    $child = Invoke-PsChild $pExec 15000
    $bytesAfterRun = [System.IO.File]::ReadAllBytes($pExec)
    $bytesEqual = ([Convert]::ToBase64String($bytesBeforeRun) -eq [Convert]::ToBase64String($bytesAfterRun))
    $ok7 = ($null -ne $child) -and ($child.Code -eq 0) -and ($child.Out.Trim() -eq '42') -and $bytesEqual
    Emit 'running_signed_script_leaves_file_bytes_and_signature_unchanged_bool' $ok7
} finally {
    if ($null -ne $cert2) {
        Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert2.Thumbprint) -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $cert1) {
        Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert1.Thumbprint) -Force -ErrorAction SilentlyContinue
    }
    if ([System.IO.Directory]::Exists($dir)) {
        [System.IO.Directory]::Delete($dir, $true)
    }
}

$cert1Gone = -not [string]::IsNullOrEmpty($storePath1) -and (-not (Test-Path -LiteralPath $storePath1))
$cert2Path = 'Cert:\CurrentUser\My\NONEXISTENT'
$cert2Gone = ($null -eq $cert2) -or (-not (Test-Path -LiteralPath ('Cert:\CurrentUser\My\' + $cert2.Thumbprint)))
$dirGone = -not [System.IO.Directory]::Exists($dir)
Emit 'temp_certs_removed_from_store_and_temp_dir_deleted_after_finally_bool' ($cert1Gone -and $cert2Gone -and $dirGone)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
repeated_signing_same_file_keeps_one_block_not_duplicated_bool=true
body_tamper_gives_hashmismatch_with_signer_cert_present_bool=true
signature_base64_mutation_gives_unknownerror_with_signer_present_bool=true
breaking_comment_hash_prefix_gives_notsigned_and_null_signer_bool=true
adding_utf8_bom_bytes_alters_byte_hash_status_hashmismatch_bool=true
sha256_and_sha1_digest_produce_distinct_blocks_same_trust_status_bool=true
two_distinct_certs_produce_matching_distinct_signer_thumbprints_bool=true
reloaded_cert_has_keyusage_and_eku_x509_extension_oids_bool=true
running_signed_script_leaves_file_bytes_and_signature_unchanged_bool=true
temp_certs_removed_from_store_and_temp_dir_deleted_after_finally_bool=true
```

前三项是本文最核心的「三层篡改路径对照实验」（全部在干净 `-split "\`r?`n"` 切行、无 `\r\r\n` 污染的 CRLF 行尾下执行）：
- `body_tamper_gives_hashmismatch_with_signer_cert_present_bool=true`：**第一层（正文内容层篡改）**，在文件最前插入一行注释 `# tampered body line`，签名块本身完好 → `Status` 为 `HashMismatch`，`SignerCertificate` 非空。
- `signature_base64_mutation_gives_unknownerror_with_signer_present_bool=true`：**第二层（签名数据层篡改）**，保留某中间行 `'# '` 注释前缀不变、只替换其后一个 base64 字符 → 被改的行文本与原行确实不同，`Status` 为 `UnknownError`，`SignerCertificate` 仍非空（密码学验签值损坏但未映射到专门的 HashMismatch 状态码，且本证书本来就处于自签未受信状态；文章如实给出实测值，不做超出实测的泛化）。
- `breaking_comment_hash_prefix_gives_notsigned_and_null_signer_bool=true`：**第三层（注释包装结构层破坏）**，把中间一行行首的 `#` 换成字母 `A`，该行不再是注释 → PowerShell 签名块解析器在此处断开，识别不到完整签名块，`Status` 变为 `NotSigned` 且 `SignerCertificate` 为 `$null`。这三项对比非常有实用价值：它解释了为什么你在不同机器或不同篡改手法下看到的报错状态不完全一样——**统一以「非预期状态即拒绝运行」为准，就不会被三种不同状态绕晕**。

第四、五、六项测试字节级哈希与签名参数独立性：`adding_utf8_bom_bytes_alters_byte_hash_status_hashmismatch_bool=true` 用纯字节数组拷贝在原始签名文件最前面插入 3 个字节 `0xEF, 0xBB, 0xBF`（UTF-8 BOM），验证仅增加这 3 个不可见字节就让状态变成 `HashMismatch`；`sha256_and_sha1_digest_produce_distinct_blocks_same_trust_status_bool=true` 用同一张证书的 SHA256 与 SHA1 两种摘要算法签内容完全相同的脚本，两份签名块文本不相等、签名者指纹相同且验证状态在该自签环境下一致；`reloaded_cert_has_keyusage_and_eku_x509_extension_oids_bool=true` 确认从存储重载后的证书 `Extensions` 集合同时含有 X.509 Key Usage 扩展 OID `'2.5.29.15'` 和 Extended Key Usage 扩展 OID `'2.5.29.37'`。

证书隔离与执行不变性由最后三项收尾：`two_distinct_certs_produce_matching_distinct_signer_thumbprints_bool=true` 创建第二张独立主题名的临时自签代码签名证书给另一份脚本签名，验证第二份脚本的 `SignerCertificate.Thumbprint` 精确等于第二张证书指纹、且与第一张证书的指纹不同（两张证书指纹不相等，签名者区分准确），两张证书都在 `finally` 中分别按 Thumbprint 清理；`running_signed_script_leaves_file_bytes_and_signature_unchanged_bool=true` 让签名脚本在子进程执行返回预期值 `'42'`（退出码 0），并比较执行前后文件全部字节 Base64 字符串完全相同（证明执行本身不修改签名文件）；最后 `temp_certs_removed_from_store_and_temp_dir_deleted_after_finally_bool=true` 在 `try/finally` 语句**全部执行完毕之后**检查第一张证书路径 `Test-Path` 为 False、第二张证书路径也已不存在、磁盘临时目录也不存在——用可观察的最终文件系统与证书存储状态证明清理链路 100% 落实。

## 注意事项与适用边界

- 自签证书未入受信任根时 `Status` 为 `UnknownError`，且签名值 base64 被篡改在本测试中也呈现 `UnknownError`——因此自签环境下不能仅靠 `Status` 区分所有问题；生产环境应使用受信代码签名 CA 证书并将放行条件收紧为 `Status -eq "Valid"` 加发布证书指纹白名单。
- 签名后任何改变文件字节的操作（改编码加 BOM、换行符 CRLF/LF 互转、格式化、增删注释、甚至末尾多空格）都会破坏签名；签名必须是构建/发布流水线的最后一步，并在分发前复验。
- 脚本中临时证书应只放在 `Cert:\CurrentUser\My` 等个人存储并及时 `Remove-Item` 清理；不要为了省事把临时自签证书写入 `Root` 受信任根存储（会弹 Windows 安全警告框并扩大信任面）。
- 若企业组策略（GPO）在计算机/用户级强制配置了 PowerShell ExecutionPolicy（如 `AllSigned`），子进程命令行 `-ExecutionPolicy Bypass` 可能被组策略覆盖或触发交互式发布者信任提示；在域策略环境下用组策略允许的证书或签名策略配置测试。

