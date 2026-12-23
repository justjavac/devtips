---
title: PowerShell SecureString 与 ConvertFrom-SecureString：DPAPI 本机加密与 -Key 模式实测
slug: ps-securestring
summary: SecureString 加密凭据实测：DPAPI 绑定边界、跨进程解密与密钥长度限制。
category: network-security
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- security
- powershell
- cli
---

写部署脚本、巡检脚本时总免不了碰到密码：把明文密码直接写进 `.ps1` 提交进 Git 是绝对红线，而交互式每次弹窗输入又不适合定时任务。PowerShell 自带的 `ConvertFrom-SecureString` 配合 `ConvertTo-SecureString` 可以把密码加密成一串十六进制文本存到文件里，用到时再还原成 `PSCredential`。

但它的加密分两种完全不同的模式：默认模式走 Windows DPAPI，密文**只绑定「当前 Windows 用户 + 当前这台电脑」**；另一种 `-Key` 模式走 AES 对称密钥，密钥给对人、长度对就能跨机器解。还有很多人不知道：**密钥不对不是 100% 报错**、报错时异常类型是什么、跨进程解密要注意哪些坑。这篇全部实机验证。

## 操作与核心参数

安全读取密码到 `SecureString` 并正确还原使用的模板（读取明文的 BSTR 内存用完立刻释放，绝不在磁盘写明文）：

```powershell
# 1. 加密保存（交互式无回显输入密码，不落明文文件）
$sec = Read-Host '请输入服务密码' -AsSecureString
ConvertFrom-SecureString -SecureString $sec | Set-Content -Path './secret.enc' -Encoding ASCII

# 2. 脚本中读回并组装 PSCredential
$sec2 = Get-Content -Path './secret.enc' -Raw
$sec2 = ConvertTo-SecureString -String $sec2.Trim()
$cred = New-Object System.Management.Automation.PSCredential('svc-account', $sec2)

# 3. 确实需要临时明文传给不支持 SecureString 的 API 时，用 BSTR 并在 finally 清零释放
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($cred.Password)
try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    # ... 调用目标 API ...
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    $plain = $null
}
```

| 命令 / 参数 | 实测行为 | 注意点 |
|---|---|---|
| `ConvertTo-SecureString -AsPlainText -Force` | 把普通字符串转成 `System.Security.SecureString`（明文只在转换瞬间以普通字符串存在） | `-AsPlainText` 和 `-Force` 必须一起给；密码原文长度即 `$sec.Length` |
| `ConvertFrom-SecureString`（默认无 `-Key`） | 用 Windows DPAPI 加密当前 SecureString 内容，输出纯小写十六进制字符串 | 密文与当前用户 SID、本机密钥绑定；换机器或换用户解不开 |
| `ConvertTo-SecureString -String <hex>` | 把 DPAPI 十六进制密文还原成 `SecureString`（不加 `-Key`） | 若误把明文密码传给它而不加 `-AsPlainText`，实测抛 `FormatException` |
| `-Key <byte[]>`（两种转换对称使用） | 用显式 AES 密钥代替 DPAPI 加密/解密，密钥长度必须是 16、24 或 32 字节 | 10 或 33 字节会直接报「有效 key 长度为 128 位、192 位或 256 位」；密钥本身保护成新课题 |
| `New-Object PSCredential(用户名, SecureString)` | 构造 PowerShell 原生凭据对象供 `Invoke-Command`、映射网络盘、部分 cmdlet 使用 | 很多现代模块参数支持 `PSCredential` 或 `SecureString` 类型，优先直接传对象不取明文 |

## 本机实测：加密形态识别、文件往返与明文误传 FormatException

基础脚本在 PS 5.1 下把含中文的密码 `DevTips#测试2026!` 加密成十六进制写入临时文件，再读回组建成 `PSCredential` 并用 BSTR 解出临时明文比对是否完全一致；同时故意把普通英文明文密码不加 `-AsPlainText` 传给 `ConvertTo-SecureString -String` 看真实异常类型。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$plain = 'DevTips#测试2026!'
$s = ConvertTo-SecureString -String $plain -AsPlainText -Force
$cipher = ConvertFrom-SecureString -SecureString $s

$f = Join-Path (Get-Location).Path 'secret.hex'
Set-Content -Path $f -Value $cipher -Encoding ASCII

$s2 = ConvertTo-SecureString -String ((Get-Content $f -Raw).Trim())
$cred = New-Object System.Management.Automation.PSCredential('devuser', $s2)
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($cred.Password)
try { $round = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }

# 常见误用：不加 -AsPlainText 直接把明文当密文解
$noFlagErrType = ''
$noFlagCaught = $false
try {
  ConvertTo-SecureString -String 'MyPlainPassword123' -ErrorAction Stop | Out-Null
} catch {
  $noFlagCaught = $true
  $noFlagErrType = $_.Exception.GetType().Name
}

$isHex = ($cipher -match '^[0-9a-f]+$')
$isDpapiPrefix = $cipher.StartsWith('01000000d08c9ddf')

if (-not $isHex -or -not $isDpapiPrefix -or $round -ne $plain -or $cipher.Contains('测试')) { throw 'secure string roundtrip failed' }
if (-not $noFlagCaught) { throw 'expected ConvertTo-SecureString without -AsPlainText to throw on plaintext' }

Write-Output ("input_type=" + $s.GetType().FullName + " length=" + $s.Length)
Write-Output ("cipher_is_pure_hex=$isHex char_length=$($cipher.Length) dpapi_guid_prefix=$isDpapiPrefix contains_plaintext=$($cipher.Contains('DevTips'))")
Write-Output ("file_roundtrip: username=$($cred.UserName) password_exact_match=$($round -eq $plain)")
Write-Output ("plaintext_without_AsPlainText: threw=$noFlagCaught exception_type=$noFlagErrType")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
input_type=System.Security.SecureString length=15
cipher_is_pure_hex=True char_length=492 dpapi_guid_prefix=True contains_plaintext=False
file_roundtrip: username=devuser password_exact_match=True
plaintext_without_AsPlainText: threw=True exception_type=FormatException
ALL_ASSERTIONS_PASSED
```

![PowerShell SecureString 与 ConvertFrom-SecureString：DPAPI 本机加密与 -Key 模式实测 终端实测输出截图](/images/ps-securestring-output.png)

密文特征看得很清楚：原密码 `length=15`（SecureString 记录字符数），加密后 `cipher_is_pure_hex=True`、`char_length=492`（492 个十六进制字符，即 246 字节二进制 DPAPI 结构），开头固定是 DPAPI GUID 前缀（`dpapi_guid_prefix=True`）且密文里完全不含 `DevTips`（`contains_plaintext=False`）。这里提醒一个细节：密码内容不同、长度不同时 DPAPI 密文的 hex 长度也会变（对齐到 AES 块大小），所以 `492` 是这串特定密码的实测长度，不要拿固定长度当密文合法性校验条件。文件往返组装成用户名为 `devuser` 的 `PSCredential` 后 `password_exact_match=True`。误用测试也很干净：不加 `-AsPlainText` 直接把明文传给 `ConvertTo-SecureString -String`，它会把输入当作十六进制密文去解析并抛出 `exception_type=FormatException`——记住：**`-AsPlainText` 只用于「输入本来是明文」，读密文还原时千万别加它**。

## 常见报错与排查对照

在团队里落地 SecureString 密码文件时，最常见的事故集中在跨机器、密钥长度和脚本错误处理上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 换了一台服务器或换了个 Windows 服务账号跑脚本，读取同一个密文文件直接报错 | 默认 DPAPI 加密绑定「原机器 + 原用户」，用 DPAPI 还原时密钥不在本上下文 | 要么在目标机器和目标用户下重新加密一次；要么改用 `-Key` 模式共享对称密钥（密钥单独安全保管，绝不和密文文件放同一仓库） |
| 密文解密时报 `FormatException` 或十六进制格式错误 | 读文件时没去掉首尾换行/空格，或加密文件被编辑器转成了非 ASCII 编码写入多余字符，或把明文误当密文 | 用 `(Get-Content -Raw).Trim()` 读入并显式 `ConvertTo-SecureString -String ...`；密文文件统一用 ASCII 编码写入 |
| 报「指定的 key 无效。有效 key 长度为 128 位、192 位或 256 位」 | `-Key` 传了 10、33 等非法长度字节数组（进阶实测 10 字节必报此错） | 生成密钥时用 `[byte[]]` 严格 16、24 或 32 字节（可用 `[Security.Cryptography.RandomNumberGenerator]` 生成 32 随机字节） |
| 解密错密钥有时没报错，但解出来的密码是错的 | 底层 AES-CBC 模式只有填充校验没有认证标签（MAC），存在低概率填充恰好合法的情况 | 不能只靠「解密没抛异常」确认密钥对；解出后先核对已知长度/哈希指纹或先做一次无副作用的鉴权测试 |
| 子进程脚本里解密报错，外层脚本检查退出码却发现是 0 | PowerShell 默认 `$ErrorActionPreference='Continue'`，非终止/语句终止错误后脚本继续走到尾，`-File` 退出码仍可为 0 | 被外层调度的 `.ps1` 第一行设 `$ErrorActionPreference = 'Stop'`，末尾显式 `exit 0`，外层用退出码加结果校验双重把关 |

## 进阶实战：跨进程 DPAPI 解密指纹验证、-Key 往返与错密钥/错长度实测

进阶脚本在 PS 7.7.1 里完成四项硬测试：把密文落盘并启动一个全新的 `pwsh` 子进程读文件解密（通过环境变量传文件路径避免命令行参数解析干扰，子脚本首行 `$ErrorActionPreference='Stop'`、末尾 `exit 0`），用明文长度加 SHA256 前 16 位指纹核对父子进程解出的内容是否一致；再用 32 字节密钥测 `-Key` 往返、错密钥解密结果和 10 字节非法密钥的真实报错信息。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$plain = 'DevTips#测试2026!'
$s = ConvertTo-SecureString -String $plain -AsPlainText -Force

function Read-PlainLenAndHash([securestring]$sec) {
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)
    $bytes = [Text.Encoding]::UTF8.GetBytes($p)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $h = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').Substring(0, 16) }
    finally { $sha.Dispose() }
    return "$($p.Length):$h"
  } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

$expectSig = Read-PlainLenAndHash $s

# 1. 同机同用户跨进程 DPAPI 解密：启动一个全新子进程读取密文文件
$dir = Join-Path (Get-Location).Path 'ss-adv'
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$cipherFile = Join-Path $dir 'blob.txt'
ConvertFrom-SecureString -SecureString $s | Set-Content -Path $cipherFile -Encoding ASCII

$readerPath = Join-Path $dir 'reader.ps1'
$readerCode = @'
$ErrorActionPreference = 'Stop'
param([string]$Path)
$rawCipher = (Get-Content -LiteralPath $env:SS_BLOB_FILE -Raw).Trim()
$s = ConvertTo-SecureString -String $rawCipher -ErrorAction Stop
$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
try {
  $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)
  $bytes = [Text.Encoding]::UTF8.GetBytes($p)
  $sha = [Security.Cryptography.SHA256]::Create()
  $h = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').Substring(0, 16)
  Write-Output ("$($p.Length):$h")
} finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
exit 0
'@
$readerCode = $readerCode -replace 'param\(\[string\]\$Path\)\r?\n', ''
[IO.File]::WriteAllText($readerPath, $readerCode, (New-Object Text.UTF8Encoding($false)))

$exe = (Get-Process -Id $PID).Path
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $readerPath
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [Text.Encoding]::UTF8
$psi.EnvironmentVariables['SS_BLOB_FILE'] = $cipherFile
$psi.CreateNoWindow = $true
$p = [Diagnostics.Process]::Start($psi)
$outTask = $p.StandardOutput.ReadToEndAsync()
$errTask = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
$childOut = $outTask.Result.Trim()
$childErr = $errTask.Result.Trim()
$crossProcessMatch = ($p.ExitCode -eq 0 -and $childOut -eq $expectSig)

# 2. -Key 显式对称密钥模式：跨机器/跨用户共享密文的正确姿势（密钥长度必须 16/24/32 字节）
$key = [byte[]](1..32)
$badKey = [byte[]](101..132)
$shortKey = [byte[]](1..10)
$cipherKey = ConvertFrom-SecureString -SecureString $s -Key $key
$sKeyBack = ConvertTo-SecureString -String $cipherKey -Key $key
$keyRoundtripOk = ((Read-PlainLenAndHash $sKeyBack) -eq $expectSig)

$wrongKeyOutcome = ''
try {
  $sb = ConvertTo-SecureString -String $cipherKey -Key $badKey -ErrorAction Stop
  $bb = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sb)
  try { $wrongPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bb) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bb) }
  $wrongKeyOutcome = if ($wrongPlain -eq $plain) { 'recovered_correct_password' } else { 'NO_THROW_but_wrong_plaintext_len=' + $wrongPlain.Length }
}
catch { $wrongKeyOutcome = 'threw:' + $_.Exception.GetType().Name }

$badKeyLenCaught = $false
$badKeyLenMsg = ''
try { ConvertFrom-SecureString -SecureString $s -Key $shortKey -ErrorAction Stop | Out-Null }
catch { $badKeyLenCaught = $true; $badKeyLenMsg = ($_.Exception.Message -replace '\s+', ' ').Trim() }

Write-Output ("dpapi_cross_process_same_user: child_exit=$($p.ExitCode) fingerprint_matches=$crossProcessMatch (密文不落地明文)")
Write-Output ("explicit_key_mode: roundtrip_ok=$keyRoundtripOk cipher_hex_len=$($cipherKey.Length)")
Write-Output ("wrong_key_decrypt: outcome=$wrongKeyOutcome never_recovers_real_password=$($wrongKeyOutcome -ne 'recovered_correct_password')")
Write-Output ("invalid_key_length_10bytes: threw=$badKeyLenCaught msg=[$badKeyLenMsg]")

if (-not $crossProcessMatch -or -not $keyRoundtripOk -or -not $badKeyLenCaught -or $wrongKeyOutcome -eq 'recovered_correct_password') { throw "adv securestring assertions failed: cross=$crossProcessMatch keyRt=$keyRoundtripOk badLen=$badKeyLenCaught wrongOut=$wrongKeyOutcome" }
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
dpapi_cross_process_same_user: child_exit=0 fingerprint_matches=True (密文不落地明文)
explicit_key_mode: roundtrip_ok=True cipher_hex_len=276
wrong_key_decrypt: outcome=threw:CryptographicException never_recovers_real_password=True
invalid_key_length_10bytes: threw=True msg=[指定的 key 无效。有效 key 长度为 128 位、192 位或 256 位。]
ALL_ASSERTIONS_PASSED
```

实测结果把「能不能跨进程」「-Key 和 DPAPI 的区别」都量化了。DPAPI 跨进程测试中，全新子进程退出码 `child_exit=0` 且指纹与主进程完全一致（`fingerprint_matches=True`）——说明只要在同一台 Windows 机器、同一个 Windows 用户身份下，即使换进程、关掉脚本再打开，DPAPI 密文都能随时解开，不需要把明文放在内存里常驻。切到 `-Key` 模式后，正确密钥往返 `roundtrip_ok=True`，密文 hex 长度变成 `276`（不再是 DPAPI 的前缀格式，长度结构也不同）。错密钥测试本次输出 `outcome=threw:CryptographicException`（常见情况确实会抛加密填充异常），但正如脚本断言设计的口径——它断言的是「绝不还原出正确密码」（`never_recovers_real_password=True`），而不是天真地假设错密钥每次都必抛异常，因为 AES-CBC 没有完整性认证，极小概率填充碰巧合法时只会静默解出错误字节。非法 10 字节密钥则必抛：`threw=True`，真实错误消息为 `指定的 key 无效。有效 key 长度为 128 位、192 位或 256 位。`（5.1 与 7.7.1 文案略有标点差异，核心位数限制一致）。

## 注意事项与适用边界

- `SecureString` 不是保险箱：它主要解决「密码不以明文出现在脚本文件、命令行参数、日志回显里」，本机高权限进程或恶意进程仍可调用 DPAPI / BSTR 读取，定时任务账号本身要最小权限
- 把 `-Key` 的密钥直接硬编码在脚本里、再把脚本和密文一起提交进仓库，等于把保险箱钥匙贴在箱子上——密钥应来自环境变量、独立权限受限的密钥文件或专用密钥管理服务
- 解密文件被 Git 管理起来也仅建议放 DPAPI 模式密文（换机器用不了反而更安全），但即使如此也要确认仓库私有且不含高权限生产管理员密码；优先使用密钥库（如 Vault、云 KMS、Windows 凭据管理器）而非自管加密文件
- 很多原生命令行工具（如 `mysql`、`ssh`）不能直接接收 SecureString，硬把明文拼进命令行参数会导致密码出现在进程命令行列表（`Get-CimInstance Win32_Process` 可见）——优先用工具支持的密码文件/环境变量/配置文件权限隔离方案

