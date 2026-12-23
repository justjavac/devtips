---
title: icacls 命令行改 NTFS 权限实战：(WD) 与 (W) 差异、去继承与恢复备份实测
slug: icacls-permissions
summary: icacls 权限实战：WD 与 W 差异、去继承风险与 ACL 备份还原实测。
category: network-security
tools:
- powershell
toolVersion: Windows 11 icacls / PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- security
- cli
- powershell
---

排查「脚本说文件拒绝访问（Access Denied）」或者想给某个目录做最小权限隔离时，`icacls` 是 Windows 自带的命令行主力工具。它参数短、威力大，但也特别危险：一个 `/inheritance:r` 就能把继承来的权限规则全删光，一个 `/deny` 写错权限代码可能连文件自己都打不开。

这篇**只在脚本自建的临时目录文件上演示**（脚本结束前用 `finally` 自动恢复 ACL 并清理），在 PS 5.1 与 7.7.1 上把继承标记 `(I)`、`/deny` 的 `WD` 和 `W` 差别、`/grant:r` 的真实替换范围、`/save` + `/restore` 的非管理员报错、以及 PowerShell `Get-Acl`/`Set-Acl` 可靠备份还原全部实测一遍。

## 操作与核心参数

安全的修改姿势：先查看 ACL、能复制继承就别直接删继承、拒绝写优先用精确的写数据权限，修改前保存好还原命令：

```powershell
$file = '.\test-data.txt'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name

# 1. 查看当前 ACL：带 (I) 的是继承来的规则，其余是显式规则
icacls $file

# 2. 拒绝写入数据（WD = Write Data），不影响读取权限
icacls $file /deny "${me}:(WD)"

# 3. 只移除刚才加的「拒绝」规则（不影响允许规则）
icacls $file /remove:d $me

# 4. 去继承时优先用 :d（disable 但复制副本保留原权限），谨慎用 :r（remove 直接删规则）
icacls $file /inheritance:d

# 给当前用户重新授予完全控制（:r 表示替换该用户的显式允许规则）
icacls $file /grant:r "${me}:(F)"
```

| 命令 / 参数 | 实测作用 | 易踩的坑 |
|---|---|---|
| `icacls <文件>` | 只读查看文件/目录 ACL 规则列表 | 输出里 `(I)` 表示继承自父目录的 ACE，`(F)`/`(M)`/`(RX)` 等是简单权限掩码 |
| `/deny "user:(WD)"` | 拒绝「写数据/写入追加」权限（WD），实测写入被拦截但**读取仍正常** | 比粗放拒绝 `W` 精准；适合做只读保护测试 |
| `/deny "user:(W)"` | 拒绝泛型写权限（GENERIC_WRITE）——本机实测**连读文件也被拒绝** | `W` 的 Windows 泛型映射含标准写权限位（与 READ_CONTROL 同位值），影响打开文件；只拦写请用 `WD` |
| `/remove:d "user"` | 只删除指定用户/组的**拒绝（deny）**规则，允许规则保留 | 恢复刚才 `/deny` 造成的拦截用它最干净（配套脚本里也清理显式 grant 时注意语义） |
| `/inheritance:d` vs `/inheritance:r` | `d`（disable）关闭继承但**复制**原继承权限为显式规则保留；`r`（remove）关闭继承并**直接删除**继承规则 | `r` 会把规则数大幅砍少甚至清零，权限瞬间丢失；不熟悉时先用 `d` |
| `/grant:r "user:(F)"` | 替换该用户已有的**显式允许**规则为新权限（不会替换组继承来的规则） | 实测若用户原先只靠组继承获得权限，`/grant:r` 后会新增一条该用户的显式规则 |

## 本机实测：WD 与 W 拦截差异、remove:d 恢复与去继承后重新授权

基础脚本在当前工作目录下新建临时 `acl-basic` 目录与 3 个测试文件：先数初始 ACL 中 `(I)` 继承条目，再给当前用户加 `/deny` `(WD)` 测试写/读，移除后验证写恢复；换文件测试 `/deny` `(W)` 对写和读的真实影响；最后在独立文件上执行 `/inheritance:r` 把继承条目清零，并用 `/grant:r` 恢复完全控制读写。所有操作都在 `finally` 中清理 deny 并执行 `icacls /reset /T /C` 恢复默认继承。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ansi = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage)
function Invoke-Icacls($argLine) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'C:\Windows\System32\icacls.exe'
  $psi.Arguments = $argLine
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $ansi
  $psi.StandardErrorEncoding = $ansi
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEnd()
  $e = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  $clean = (($o + ' ' + $e).Trim() -replace '\s+', ' ')
  return [pscustomobject]@{ ExitCode = $p.ExitCode; Raw = $clean }
}

function Test-CanRead($path) {
  try { $null = [IO.File]::ReadAllBytes($path); return $true } catch { return $false }
}
function Test-CanAppend($path) {
  try { [IO.File]::AppendAllText($path, 'x', [Text.Encoding]::UTF8); return $true } catch { return $false }
}

$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$lab = Join-Path (Get-Location).Path 'acl-basic'
New-Item -ItemType Directory -Path $lab -Force | Out-Null

$f1 = Join-Path $lab 'wd-test.txt'
$f2 = Join-Path $lab 'w-test.txt'
$f3 = Join-Path $lab 'isolated.txt'
foreach ($f in @($f1, $f2, $f3)) { [IO.File]::WriteAllText($f, 'base', [Text.Encoding]::ASCII) }

try {
  # 1. 查看初始 ACL 的继承标记 (I)
  $view0 = Invoke-Icacls ('"{0}"' -f $f1)
  $iCount0 = ([regex]::Matches($view0.Raw, '\(I\)')).Count

  # 2. (WD) 只拒写数据：写被拦、读正常；remove:d 后写恢复
  $d1 = Invoke-Icacls ('"{0}" /deny "{1}:(WD)"' -f $f1, $me)
  $wdWrite = Test-CanAppend $f1
  $wdRead = Test-CanRead $f1
  $rm1 = Invoke-Icacls ('"{0}" /remove:d "{1}"' -f $f1, $me)
  $afterRmWrite = Test-CanAppend $f1

  # 3. (W) 泛型写：本机实测连读也被拒
  Invoke-Icacls ('"{0}" /deny "{1}:(W)"' -f $f2, $me) | Out-Null
  $wWrite = Test-CanAppend $f2
  $wRead = Test-CanRead $f2
  Invoke-Icacls ('"{0}" /remove:d "{1}"' -f $f2, $me) | Out-Null
  $wReadAfter = Test-CanRead $f2

  # 4. /inheritance:r 移除继承后条目清空，但所有者仍可用 /grant:r 重新授权
  $inhBefore = Invoke-Icacls ('"{0}"' -f $f3)
  $inhBeforeHasI = $inhBefore.Raw.Contains('(I)')
  Invoke-Icacls ('"{0}" /inheritance:r' -f $f3) | Out-Null
  $inhAfter = Invoke-Icacls ('"{0}"' -f $f3)
  $iCountAfterR = ([regex]::Matches($inhAfter.Raw, '\(I\)')).Count
  $grant = Invoke-Icacls ('"{0}" /grant:r "{1}:(F)"' -f $f3, $me)
  $regrantOk = ($grant.ExitCode -eq 0 -and (Test-CanRead $f3))

  if (-not ($d1.ExitCode -eq 0 -and -not $wdWrite -and $wdRead -and $rm1.ExitCode -eq 0 -and $afterRmWrite)) { throw 'WD deny assertions failed' }
  if (-not (-not $wWrite -and -not $wRead -and $wReadAfter)) { throw 'W deny read-block assertion failed' }
  if (-not ($inhBeforeHasI -and $iCountAfterR -eq 0 -and $regrantOk)) { throw 'inheritance:r + grant:r assertion failed' }

  $grantView = (Invoke-Icacls ('"{0}"' -f $f3)).Raw.Replace($f3, '<file>').Replace($me, '<me>')
  Write-Output ("initial_ACL: inherited_(I)_entries=$iCount0 exit=$($view0.ExitCode)")
  Write-Output ("deny_(WD): write_allowed=$wdWrite read_allowed=$wdRead after_remove_d_write_allowed=$afterRmWrite")
  Write-Output ("deny_(W): write_allowed=$wWrite read_allowed=$wRead read_restored_after_remove_d=$wReadAfter")
  Write-Output ("inheritance:r: had_(I)_before=$inhBeforeHasI inherited_entries_after=$iCountAfterR regrant_F_ok=$regrantOk")
  Write-Output ("cleaned_ACL_view_sample=$grantView")
  Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
  foreach ($f in @($f1, $f2, $f3)) {
    Invoke-Icacls ('"{0}" /remove:d "{1}"' -f $f, $me) | Out-Null
  }
  Invoke-Icacls ('"{0}" /reset /T /C' -f $lab) | Out-Null
  Remove-Item -Recurse -Force $lab -ErrorAction SilentlyContinue
}
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
initial_ACL: inherited_(I)_entries=3 exit=0
deny_(WD): write_allowed=False read_allowed=True after_remove_d_write_allowed=True
deny_(W): write_allowed=False read_allowed=False read_restored_after_remove_d=True
inheritance:r: had_(I)_before=True inherited_entries_after=0 regrant_F_ok=True
cleaned_ACL_view_sample=<file> <me>:(F) 已成功处理 1 个文件; 处理 0 个文件时失败
ALL_ASSERTIONS_PASSED
```

![icacls 命令行改 NTFS 权限实战：(WD) 与 (W) 差异、去继承与恢复备份实测 终端实测输出截图](/images/icacls-permissions-output.png)

这组结果直接纠正了很多网上的权限教程。看 `(WD)` 与 `(W)` 的对比：加 `/deny user:(WD)` 后 `write_allowed=False`（追加写入被系统拒绝）、`read_allowed=True`（读字节完全正常），执行 `/remove:d` 后 `after_remove_d_write_allowed=True` 写权限立刻恢复——这才是「只让读不让改」的正确最小权限写法。而加 `/deny user:(W)` 后输出是 `write_allowed=False read_allowed=False`——**不仅写不了，连读都打不开**（Windows 里泛型写 `GENERIC_WRITE` 映射的 `STANDARD_RIGHTS_WRITE` 数值位等同于 `READ_CONTROL` 权限位 `0x00020000`，拒绝它会破坏正常打开文件的安全描述符访问检查），移除 deny 后 `read_restored_after_remove_d=True` 才恢复读取。去继承部分：`/inheritance:r` 后 `inherited_entries_after=0`（继承规则彻底清零），但由于 Windows 文件所有者始终保有隐式的「读安全描述符 / 改安全描述符」（`READ_CONTROL`/`WRITE_DAC`）权利，所有者依然能通过 `/grant:r "<me>:(F)"` 给自己授权成功（`regrant_F_ok=True`），清理后的 ACL 视图只剩干净的一条 `<me>:(F)`。

## 常见报错与排查对照

改权限把目录或文件锁死、或者备份恢复失败时对照排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `/inheritance:r` 后普通用户或程序连目录里新建文件都不行 | `r` 参数直接移除了所有继承来的允许规则（包括 Users / Authenticated Users 的写权限），只留空壳 | 救回方法：文件所有者身份运行 `icacls 路径 /inheritance:e` 重新开启继承，或 `/grant:r` 授权；修改前应先备份 |
| 只想禁止别人修改文件，结果别人连看都看不了 | 用了 `/deny user:(R,W)` 或粗放 `/deny user:(W)`（`W` 实测连读都拦） | 只禁止写用 `/deny user:(WD)`（删除场景另看 `D`/`DC` 细粒度权限），禁止所有访问才用显式拒绝读权限并充分测试 |
| `icacls ... /save backup.txt` 成功，但 `/restore backup.txt` 报退出码 `1300` 失败 | 非管理员进程缺少恢复完整安全描述符（含所有者/组/权限保护位）所需特权（`SeRestorePrivilege` 等） | 进管理员终端执行 `/restore`；普通用户日常只备份 DACL 建议改用 `Get-Acl` / `Set-Acl`（见进阶） |
| 用 `/grant:r` 限制了某用户权限，但对方依然能写入 | 该用户属于某个有写权限的组（如 Authenticated Users 或本地 Users），继承来的组允许规则还在生效 | 检查 `icacls` 输出里的组 SID/组名继承项，权限是用户自身允许与所属组允许的并集（除非存在拒绝规则优先） |
| 修改权限测试做到一半脚本异常退出，留下拒绝规则把测试目录都删不掉 | 没写 `finally` 清理 ACL，deny 规则阻止了后续删除文件的权限 | 所有 ACL 实验必须包在 `try ... finally` 里，在 `finally` 中执行 `/remove:d` 或 `icacls <根目录> /reset /T /C` 再删临时目录 |

## 进阶实战：Get-Acl/Set-Acl 精确还原、非管理员 /restore 1300 现场与 inheritance:d/r 对比

进阶脚本在临时目录做三组对照：用 PowerShell `Get-Acl` 备份文件的 DACL 规则快照，执行 `/grant:r` 修改后用 `Set-Acl` 写回并逐字段比对是否完全复原；测试 `icacls /save` 与在非管理员下 `/restore` 的真实退出码和报错文本；在两个目录上分别执行 `/inheritance:d` 与 `/inheritance:r`，统计权限规则数变化与目录内实际写入结果。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ansi = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage)
function Invoke-Icacls($argLine) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'C:\Windows\System32\icacls.exe'
  $psi.Arguments = $argLine
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $ansi
  $psi.StandardErrorEncoding = $ansi
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEnd()
  $e = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  return [pscustomobject]@{ ExitCode = $p.ExitCode; Raw = (($o + ' ' + $e).Trim() -replace '\s+', ' ') }
}

$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$lab = Join-Path (Get-Location).Path 'acl-adv'
$sub = Join-Path $lab 'sub'
New-Item -ItemType Directory -Path $sub -Force | Out-Null
$f = Join-Path $sub 'data.txt'
[IO.File]::WriteAllText($f, 'keep-me', [Text.Encoding]::ASCII)

try {
  # 1. Get-Acl 备份 DACL -> 破坏权限 -> Set-Acl 还原
  $beforeAcl = Get-Acl $f
  $beforeRules = @($beforeAcl.Access).Count
  $beforeHash = (($beforeAcl.Access | ForEach-Object { "$($_.IdentityReference)|$($_.AccessControlType)|$($_.FileSystemRights)|$($_.InheritanceFlags)" } | Sort-Object) -join ';')

  Invoke-Icacls ('"{0}" /grant:r "{1}:(M)"' -f $f, $me) | Out-Null
  $midRules = @((Get-Acl $f).Access).Count
  $midHash = ((@(Get-Acl $f).Access | ForEach-Object { "$($_.IdentityReference)|$($_.AccessControlType)|$($_.FileSystemRights)|$($_.InheritanceFlags)" } | Sort-Object) -join ';')
  $changedByGrantR = ($midHash -ne $beforeHash)

  $setAclErr = ''
  $setAclOk = $false
  try {
    Set-Acl -Path $f -AclObject $beforeAcl -ErrorAction Stop
    $setAclOk = $true
  } catch {
    $setAclErr = $_.Exception.Message
  }
  $afterHash = ((@(Get-Acl $f).Access | ForEach-Object { "$($_.IdentityReference)|$($_.AccessControlType)|$($_.FileSystemRights)|$($_.InheritanceFlags)" } | Sort-Object) -join ';')
  $restoredExact = ($afterHash -eq $beforeHash)

  # 2. icacls /save + /restore 实测（记录真实退出码，非管理员常见 1300）
  $saveFile = Join-Path $lab 'acl-backup.txt'
  $save = Invoke-Icacls ('"{0}" /save "{1}" /t' -f $sub, $saveFile)
  $saveBytes = (Get-Item $saveFile).Length

  Invoke-Icacls ('"{0}" /inheritance:r' -f $sub) | Out-Null
  $afterInhRHasI = (Invoke-Icacls ('"{0}"' -f $sub)).Raw.Contains('(I)')

  $restore = Invoke-Icacls ('"{0}" /restore "{1}"' -f $lab, $saveFile)
  # 注意：/restore 的路径基准参数说明 —— icacls <目录> /restore <文件> 中第一个参数是「目标父目录」，备份时若 /save 的是 sub，则恢复时传 sub 的父级并核对内容
  $subStillExists = Test-Path $sub

  # 3. /inheritance:d（复制继承为显式，保留权限） vs /inheritance:r（直接移除继承，权限缩减）对比
  $dCopy = Join-Path $lab 'dir-inheritance-d'
  $dRem = Join-Path $lab 'dir-inheritance-r'
  New-Item -ItemType Directory -Path $dCopy | Out-Null
  New-Item -ItemType Directory -Path $dRem | Out-Null

  $rules0 = @((Get-Acl $dCopy).Access).Count
  Invoke-Icacls ('"{0}" /inheritance:d' -f $dCopy) | Out-Null
  $aclCopy = Get-Acl $dCopy
  $rulesAfterD = @($aclCopy.Access).Count
  $iFlagsAfterD = @($aclCopy.Access | Where-Object { $_.IsInherited }).Count

  Invoke-Icacls ('"{0}" /inheritance:r' -f $dRem) | Out-Null
  $aclRem = Get-Acl $dRem
  $rulesAfterR = @($aclRem.Access).Count

  $writeInDok = $true
  try { [IO.File]::WriteAllText((Join-Path $dCopy 'w.txt'), 'ok', [Text.Encoding]::ASCII) } catch { $writeInDok = $false }
  $writeInROK = $true
  try { [IO.File]::WriteAllText((Join-Path $dRem 'w.txt'), 'ok', [Text.Encoding]::ASCII) } catch { $writeInROK = $false }

  Write-Output ("before_GetAcl_rules=$beforeRules after_grant_r_M_rules=$midRules rights_changed=$changedByGrantR")
  Write-Output ("Set-Acl_restore: ok=$setAclOk exact_DACL_rules_match=$restoredExact err=[$setAclErr]")
  Write-Output ("icacls_save: exit=$($save.ExitCode) backup_bytes=$saveBytes dir_after_inheritance_r_has_I=$afterInhRHasI")
  Write-Output ("icacls_restore_in_parent_dir: is_admin=$isAdmin exit=$($restore.ExitCode) msg=[$($restore.Raw)]")
  Write-Output ("inheritance_d_vs_r: rules_before=$rules0 after_d=$rulesAfterD (IsInherited_after_d=$iFlagsAfterD write_in_d_ok=$writeInDok) after_r=$rulesAfterR write_in_r_ok=$writeInROK")

  if (-not ($setAclOk -and $restoredExact -and $save.ExitCode -eq 0 -and $rulesAfterD -eq $rules0 -and $iFlagsAfterD -eq 0 -and $writeInDok -and $rulesAfterR -lt $rules0 -and -not $writeInROK)) { throw "adv icacls assertions failed: setAcl=$setAclOk rest=$restoredExact save=$($save.ExitCode) d=$rulesAfterD/$rules0 r=$rulesAfterR wD=$writeInDok wR=$writeInROK" }
  Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
  Invoke-Icacls ('"{0}" /reset /T /C' -f $lab) | Out-Null
  Remove-Item -Recurse -Force $lab -ErrorAction SilentlyContinue
}
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
before_GetAcl_rules=4 after_grant_r_M_rules=5 rights_changed=True
Set-Acl_restore: ok=True exact_DACL_rules_match=True err=[]
icacls_save: exit=0 backup_bytes=506 dir_after_inheritance_r_has_I=False
icacls_restore_in_parent_dir: is_admin=False exit=1300 msg=[已成功处理 0 个文件; 处理 0 个文件时失败 并非所有被引用的特权或组都分配给呼叫方。]
inheritance_d_vs_r: rules_before=8 after_d=8 (IsInherited_after_d=0 write_in_d_ok=True) after_r=0 write_in_r_ok=False
ALL_ASSERTIONS_PASSED
```

先看规则数变化里的细节：初始文件 DACL 有 `before_GetAcl_rules=4` 条规则（都是组继承），执行 `/grant:r "<me>:(M)"` 后变成 `after_grant_r_M_rules=5` 条、`rights_changed=True`——验证了参数表里的结论：`/grant:r` 只替换该用户已有的显式允许项，不会移除组继承规则，因为原先没有针对该用户的显式规则，所以净增了 1 条显式规则。接下来 `Get-Acl` 备份对象配合 `Set-Acl` 写回：输出 `Set-Acl_restore: ok=True exact_DACL_rules_match=True`——按身份主体、允许/拒绝类型、文件系统权限和继承标志排序拼接后逐字符完全一致，普通所有者非管理员就能用！而 `icacls /save` 虽然成功（`exit=0`，备份文件 `506` 字节，内容为 UTF-16 格式文本），但在非管理员下执行 `/restore` 返回了 **`exit=1300`**，消息是 `已成功处理 0 个文件; 处理 0 个文件时失败 并非所有被引用的特权或组都分配给呼叫方。`——`1300` 即 Win32 `ERROR_NOT_ALL_ASSIGNED`，而且**处理了 0 个文件**（不是部分恢复，是根本没动），这比某些只报部分失败的工具更容易让人误以为「重跑一下就行」。最后 `/inheritance:d` 与 `/inheritance:r` 的对比触目惊心：同样初始 `rules_before=8` 条规则，`/inheritance:d` 后仍是 `after_d=8` 条（但 `IsInherited_after_d=0` 全变成显式规则）且目录里写文件成功（`write_in_d_ok=True`）；`/inheritance:r` 后规则直接掉到 `after_r=0` 条、往目录里写文件失败（`write_in_r_ok=False`）。这就是为什么生产目录绝不能在没备份的情况下随手敲 `/inheritance:r`。

## 注意事项与适用边界

- 本文只在脚本临时自建目录中测试并在 `finally` 里执行 `icacls ... /reset /T /C` 恢复默认 ACL，不要在 `C:\`、`C:\Windows`、用户主目录或系统共享盘根目录上照抄 `/inheritance:r` 或 `/reset /T`
- NTFS ACL 是「拒绝优先于允许」：同一条规则里只要有一个匹配主体的 `deny` 命中对应权限，即使其他组给了 `allow` 也会被拒（前提是该 deny 覆盖所请求的访问掩码）
- 修改共享文件夹权限要区分 NTFS 权限（`icacls` 管）与 SMB 共享权限（`Get-SmbShareAccess` / `Grant-SmbShareAccess` 管），网络访问同时受两者限制取交集，本机访问只看 NTFS 权限
- 排查 `Access Denied` 先看是不是路径中文/长路径/文件被占用问题再动 ACL：文件被进程打开独占锁定时报「另一个程序正在使用此文件」，用 `icacls` 改权限是解决不了的

