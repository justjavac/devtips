---
title: PowerShell Get-Culture 类型、LCID 父链与伪文化陷阱
slug: ps-get-culture-uiculture-cultureinfo-identity-lcid
summary: Get-UICulture 返回子类 VistaCultureInfo，未知区域名合成 LCID 4096 伪文化
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-05'
publishedAt: '2026-08-05'
tags:
- powershell
- dotnet
- cultureinfo
- localization
---

这篇聚焦 Windows PowerShell 5.1 中区域文化对象的身份元数据与层级契约：Get-Culture 与 Get-UICulture 的参数集和运行时类型差异、IsReadOnly 真实取值、InvariantCulture 身份证与自引用父文化、zh-CN 在 Windows NLS 下的父文化链、引用相等与值相等选择，以及未知区域名合成 LCID 4096 和 $null 重载异常分裂，全部在本机 PowerShell 5.1.26100.10248 实机只读验证。

先划清边界：数字、日期时间的格式串与解析另见区域格式专文，本篇不调用任何数字或日期格式化与解析方法，也不修改线程的 CurrentCulture 或 CurrentUICulture、不改 $Host、不写注册表或环境变量，只读取 CultureInfo 属性、Parent 链与静态枚举方法。即便如此，PowerShell 对 .NET 类型的包装仍埋了不少差异。比如 Get-Culture 声明输出类型是 `System.Globalization.CultureInfo`，运行时确实是该类；Get-UICulture 声明同样的 OutputType，实际返回的却是子类 `Microsoft.PowerShell.VistaCultureInfo`。用 `.GetType().FullName` 字符串相等过滤会把 Get-UICulture 漏掉，类型判断应写 `-is [System.Globalization.CultureInfo]`。

第二个坑来自「想当然」的参数与只读假设。顺手敲 `Get-Culture -ListAvailable` 会直接报参数不存在：本机实测 Get-Culture 非通用参数个数为 0（参数表共 11 个全是通用参数），根本没有 ListAvailable。要枚举系统文化必须调 `[System.Globalization.CultureInfo]::GetCultures` 并传 CultureTypes 枚举。IsReadOnly 也不能凭直觉猜：本机 `Get-Culture`、`Get-UICulture` 返回实例（连 `.TextInfo`）的 `.IsReadOnly` 实测都是 False，而 `GetCultureInfo` 静态缓存、`InvariantCulture` 是 True，新建 `::new(...)` 实例又是 False——只读与否取决于获取途径。

第三个重点在层级与校验。NLS 下 `zh-CN` 的父链是 zh-CHS、zh-Hans、zh 再到空名不变文化，其中 `zh-CHS` 与 `zh-Hans` 的 LCID 同为 4；不变文化 `Parent` 指向自身，只判非空会死循环。未知区域名如 `not-a-culture-xyz-999` 也不报错，而是合成 LCID 4096、中性标志为 True 的对象，try/catch 形同虚设。再加上 `$null`、0 与 `[string]$null` 的重载分裂，本篇一次测透。

## 操作与核心参数

下面这段核心脚本以 UTF-8 带 BOM 的 .ps1 文件交给 Windows PowerShell 5.1 用 `-NoProfile -ExecutionPolicy Bypass -File` 执行，源码全为纯 ASCII。脚本只读文化元数据，不起子 powershell 进程，不调用格式化或解析方法；所有中间值赋给变量或用 `$null =` 吞掉，结果收集进 `$lines` 后由 `[Console]::Out.Write` 以 LF 换行一次写出。

辅助函数 `Get-CaughtType` 接收脚本块 `$Action`，在 try/catch 中只返回 `GetBaseException().GetType().FullName`（无异常返回 NO_ERR），不输出本地化错误消息。打印的 17 行覆盖两个命令的运行时类名、IsReadOnly、不变文化 LCID 与 ISO 代码、带步数上限的 zh 父链、en 与 fr 的 LCID、LCID 4096 合成对象、特定文化映射及 `$null`、0、ListAvailable 各路径异常类型全名，全部纯 ASCII 且跨轮逐字节一致。

```powershell
$ErrorActionPreference = 'Stop'
$CI = [System.Globalization.CultureInfo]
function Get-CaughtType([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch { return $_.Exception.GetBaseException().GetType().FullName }
}
$c = Get-Culture
$u = Get-UICulture
$inv = $CI::InvariantCulture
$lines = @()
$lines += ('get_culture_type=' + $c.GetType().FullName)
$lines += ('get_uiculture_type=' + $u.GetType().FullName)
$lines += ('u_is_cultureinfo=' + ($u -is [System.Globalization.CultureInfo]))
$lines += ('readonly_c_u=' + $c.IsReadOnly + ',' + $u.IsReadOnly)
$lines += ('invariant_lcid_name_len=' + $inv.LCID + ',' + $inv.Name.Length)
$lines += ('invariant_iso=' + $inv.TwoLetterISOLanguageName + ',' + $inv.ThreeLetterISOLanguageName)
$lines += ('invariant_english=' + $inv.EnglishName)
$lines += ('invariant_neutral_parent_self=' + $inv.IsNeutralCulture + ',' + ($inv.Parent -eq $inv))
$chainNames = @()
$cur = $CI::GetCultureInfo('zh-CN')
for ($i = 0; $i -lt 10; $i++) {
  $chainNames += ($cur.Name + ':' + $cur.LCID)
  if ($cur -eq $inv) { break }
  $cur = $cur.Parent
}
$lines += ('zh_chain=' + ($chainNames -join '>'))
$lines += ('en_lcids=' + $CI::GetCultureInfo('en').LCID + ',' + $CI::GetCultureInfo('en-US').LCID)
$lines += ('fr_lcid=' + $CI::GetCultureInfo('fr').LCID)
$custom = $CI::GetCultureInfo('not-a-culture-xyz-999')
$lines += ('custom_tag_lcid_neutral=' + $custom.LCID + ',' + $custom.IsNeutralCulture)
$lines += ('create_specific=' + $CI::CreateSpecificCulture('en').Name + ',' + $CI::CreateSpecificCulture('zh').Name)
$lines += ('err_get_null=' + (Get-CaughtType { $CI::GetCultureInfo($null).Name }))
$lines += ('err_new_null=' + (Get-CaughtType { $CI::new($null).Name }))
$lines += ('err_new_zero=' + (Get-CaughtType { $CI::new(0).Name }))
$lines += ('err_listavail=' + (Get-CaughtType { Get-Culture -ListAvailable }))
[Console]::Out.Write(($lines -join [char]10) + [char]10)
[Console]::Out.Flush()
```

| 属性 / 方法或命令形式 | 实测返回值与默认行为 | 边界陷阱与正确使用方式 |
|---|---|---|
| `Get-Culture` 与 `Get-UICulture` 命令 | 均来自 Microsoft.PowerShell.Utility，非通用参数个数为 0 | 没有 ListAvailable 参数；声明 OutputType 相同但运行时类不同 |
| `(Get-UICulture).GetType()` 类型判断 | 运行时类型为 Microsoft.PowerShell.VistaCultureInfo 子类 | is 子类关系判断用 `-is` 操作符，别用 FullName 字符串相等过滤 |
| `.IsReadOnly` 只读布尔属性 | Get-Culture、Get-UICulture 与新构造实例实测为 False | GetCultureInfo 缓存实例与 InvariantCulture 为 True，按获取途径区分 |
| `[CultureInfo]::InvariantCulture` | Name 为空串、LCID 127、ISO2 为 iv、ISO3 为 ivl、IsReadOnly 为 True | IsNeutralCulture 实测为 False，且 Parent 指向它自身形成自引用 |
| `.Parent` 父文化导航属性对象引用 | zh-CN 的父链依次为 zh-CHS、zh-Hans、zh，最终到不变文化 | zh-CHS 与 zh-Hans 的 LCID 都是 4；遍历须设步数上限并防自引用 |
| `[CultureInfo]::GetCultureInfo` 静态方法 | 返回缓存共享只读实例；支持字符串名或整数 LCID 重载 | 未知字符串合成 LCID 4096 伪中性对象不抛错；传 $null 报参数越界异常 |
| `[CultureInfo]::new(...)` 构造器 | 新建独立实例且 IsReadOnly 为 False；空串得到不变文化 | ::new($null) 与 ::new(0) 抛 CultureNotFoundException，与静态方法不同 |
| `[CultureInfo]::GetCultures` 枚举方法 | 按 CultureTypes 返回已登记文化数组，AllCultures 本机数量大于 50 | 枚举值强转非法整数先抛 PSInvalidCastException；严格校验应用返回集合做白名单 |

## 运维配置中心严格校验区域标签与父链溯源

某运维配置中心接收业务上报的区域标签，要求在 Windows PowerShell 5.1 下完成三件事：校验标签是系统已登记的标准文化、列出向上追溯到不变文化的元数据链用于资源回退、打印当前会话文化身份辅助排障。初版脚本用了三个常见写法：`Get-Culture -ListAvailable` 列举、`try { New-Object CultureInfo($input); $valid = $true } catch { $valid = $false }` 验证拼写、`while ($c) { ... }` 回溯父链。结果第一行报参数不存在退出，第二行对乱敲的 `not-a-culture-xyz-999` 判为合法，第三行走到不变文化后停不下来。

第一步拿正确的可选列表与严格白名单。删掉 ListAvailable 开关，改用 `[System.Globalization.CultureInfo]::GetCultures([System.Globalization.CultureTypes]::AllCultures)` 枚举全部已登记文化；只要带国家地区的特定变体（如 en-US）用 `SpecificCultures`，要中性语言标签（如 en）用 `NeutralCultures`——但注意本机 `NeutralCultures` 结果里还含 LCID 127 的不变文化条目，尽管 `InvariantCulture.IsNeutralCulture` 属性是 False，介意的话业务侧单独处理。然后预建哈希表把 `.Name` 存为键（PowerShell 哈希表键默认不区分大小写，实测 `EN-us` 也能命中 `en-US`），校验改为查 `$table.ContainsKey($tag)`。同时别把 `GetCultures` 总数写死，系统语言包会影响数量。

第二步做安全的父链溯源。循环从 `GetCultureInfo` 起始对象出发，每轮先记录 `.Name` 与 `.LCID` 等只读字段，再判断是否到达 `$inv = [System.Globalization.CultureInfo]::InvariantCulture` 或 `$cur.Parent -eq $cur`，满足立即停止，外层同时写死最大步数（如 `for ($i = 0; $i -lt 10; $i++)`）。链上 `.Name` 依次是 zh-CN、zh-CHS、zh-Hans、zh 和空串，LCID 依次是 2052、4、4、30724（到不变文化再为 127）。业务要按层建唯一键必须用 `.Name` 而不是 LCID，否则 zh-CHS 和 zh-Hans 撞键合并。若脚本跨机器复用，父链层名不要硬编码比较（NLS 与不同本地化表下兼容层名称可能不同），动态遍历加终点判断更稳。

第三步补齐类型与空值入口。类型判断写 `$obj -is [System.Globalization.CultureInfo]` 以兼容子类；输入区分正常串、空串（得不变文化 LCID 127）、`$null` 和 0。注意 `$null` 一旦赋给 `[string]` 变量（或函数参数标了 `[string]`）就被强转成空串（长 0），得到的是不变文化；直接给 `GetCultureInfo` 传 `$null` 或 0 基异常是 ArgumentOutOfRangeException，给 `::new` 传 `$null` 或 0 是 CultureNotFoundException。捕获时读 `$_.Exception.GetBaseException().GetType().FullName` 分类，既不怕 PS 包装，也不把中文消息混进日志。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$CI = [System.Globalization.CultureInfo]
$cmdC = Get-Command Get-Culture
$cmdU = Get-Command Get-UICulture
$c = Get-Culture
$u = Get-UICulture
$inv = $CI::InvariantCulture
$ok1 = ($cmdC.Source -eq 'Microsoft.PowerShell.Utility') -and ($cmdU.Source -eq 'Microsoft.PowerShell.Utility') -and (@($cmdC.ParameterSets[0].Parameters | Where-Object { $_.IsCommonParameter -eq $false }).Count -eq 0) -and (@($cmdU.ParameterSets[0].Parameters | Where-Object { $_.IsCommonParameter -eq $false }).Count -eq 0) -and ($cmdC.ParameterSets[0].Parameters.Count -eq 11) -and ($cmdU.ParameterSets[0].Parameters.Count -eq 11) -and ($null -eq ($cmdC.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'ListAvailable' })) -and ($null -eq ($cmdU.ParameterSets[0].Parameters | Where-Object { $_.Name -eq 'ListAvailable' })) -and ($cmdC.OutputType[0].Name -eq 'System.Globalization.CultureInfo') -and ($cmdU.OutputType[0].Name -eq 'System.Globalization.CultureInfo')

function Get-CaughtType([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch { return $_.Exception.GetBaseException().GetType().FullName }
}

$tListC = Get-CaughtType { Get-Culture -ListAvailable }
$tListU = Get-CaughtType { Get-UICulture -ListAvailable }
$ok2 = ($tListC -eq 'System.Management.Automation.ParameterBindingException') -and ($tListU -ne 'NO_ERR')

$exactFilter = @($u, $c | Where-Object { $_.GetType().FullName -eq 'System.Globalization.CultureInfo' })
$isFilter = @($u, $c | Where-Object { $_ -is [System.Globalization.CultureInfo] })
$ok3 = ($c.GetType().FullName -eq 'System.Globalization.CultureInfo') -and ($u.GetType().FullName -eq 'Microsoft.PowerShell.VistaCultureInfo') -and ($u -is [System.Globalization.CultureInfo]) -and ($u.GetType().BaseType.FullName -eq 'System.Globalization.CultureInfo') -and ($exactFilter.Count -eq 1) -and ($isFilter.Count -eq 2)

$en = $CI::GetCultureInfo('en')
$enus = $CI::GetCultureInfo('en-US')
$newEn = $CI::new('en-US')
$ok4 = ($c.IsReadOnly -eq $false) -and ($u.IsReadOnly -eq $false) -and ($c.TextInfo.IsReadOnly -eq $false) -and ($c.TextInfo.GetType().Name -eq 'TextInfo') -and ($c.CompareInfo.GetType().Name -eq 'CompareInfo') -and ($en.IsReadOnly -eq $true) -and ($enus.IsReadOnly -eq $true) -and ($inv.IsReadOnly -eq $true) -and ($newEn.IsReadOnly -eq $false)

$ok5 = ($Host.CurrentCulture -eq $c) -and ($Host.CurrentUICulture -eq $u) -and ($c -is [System.Globalization.CultureInfo]) -and ($u -is [System.Globalization.CultureInfo]) -and ($u.GetType().Name -eq 'VistaCultureInfo') -and ($u.Name.Length -gt 0) -and ($u.TwoLetterISOLanguageName.Length -eq 2) -and ($u.LCID -gt 0) -and ($u.Name -eq (Get-UICulture).Name) -and ($c.Name -eq (Get-Culture).Name)

$ok6 = ($inv.Name.Length -eq 0) -and ($inv.EnglishName -eq 'Invariant Language (Invariant Country)') -and ($inv.TwoLetterISOLanguageName -eq 'iv') -and ($inv.ThreeLetterISOLanguageName -eq 'ivl') -and ($inv.LCID -eq 127) -and ($inv.IsNeutralCulture -eq $false) -and ($inv.IsReadOnly -eq $true) -and ($inv.Parent -eq $inv)

$names = @()
$cur = $CI::GetCultureInfo('zh-CN')
for ($i = 0; $i -lt 10; $i++) {
  $names += $cur.Name
  if ($cur -eq $inv) { break }
  $cur = $cur.Parent
}
$chainText = $names -join '>'
$ok7 = ($names.Count -eq 5) -and ($chainText -eq 'zh-CN>zh-CHS>zh-Hans>zh>') -and ($cur -eq $inv) -and ($names[4].Length -eq 0) -and ($inv.Parent -eq $inv)

$fr = $CI::GetCultureInfo('fr')
$enusObj = $CI::GetCultureInfo('en-US')
$ok8 = ($en.IsNeutralCulture -eq $true) -and ($en.LCID -eq 9) -and ($en.Parent.Name.Length -eq 0) -and ($en.Parent.LCID -eq 127) -and ($en.TwoLetterISOLanguageName -eq 'en') -and ($en.ThreeLetterISOLanguageName -eq 'eng') -and ($enusObj.LCID -eq 1033) -and ($fr.IsNeutralCulture -eq $true) -and ($fr.LCID -eq 12) -and ($fr.TwoLetterISOLanguageName -eq 'fr') -and ($fr.ThreeLetterISOLanguageName -eq 'fra') -and ($fr.Parent.Name.Length -eq 0)

$zhcn = $CI::GetCultureInfo('zh-CN')
$zhchs = $CI::GetCultureInfo('zh-CHS')
$zhhans = $CI::GetCultureInfo('zh-Hans')
$zh = $CI::GetCultureInfo('zh')
$ok9 = ($zhcn.LCID -eq 2052) -and ($zhcn.IsNeutralCulture -eq $false) -and ($zhcn.Parent.Name -eq 'zh-CHS') -and ($zhcn.TwoLetterISOLanguageName -eq 'zh') -and ($zhcn.ThreeLetterISOLanguageName -eq 'zho') -and ($zhcn.EnglishName -eq 'Chinese (Simplified, Mainland China)') -and ($zhchs.LCID -eq 4) -and ($zhchs.IsNeutralCulture -eq $true) -and ($zhchs.Parent.Name -eq 'zh-Hans') -and ($zhhans.LCID -eq 4) -and ($zhhans.IsNeutralCulture -eq $true) -and ($zhhans.Parent.Name -eq 'zh') -and ($zh.LCID -eq 30724) -and ($zh.IsNeutralCulture -eq $true) -and ($zh.Parent.Name.Length -eq 0)

$ctorInv = $CI::new('')
$ci127 = $CI::new(127)
$ok10 = ([object]::ReferenceEquals($CI::GetCultureInfo('en-US'), $enus)) -and ($CI::GetCultureInfo('en-us').Equals($enus)) -and (-not $enus.Equals($CI::GetCultureInfo('fr-FR'))) -and (-not [object]::ReferenceEquals($inv, $ctorInv)) -and ($inv.Equals($ctorInv)) -and ($CI::GetCultureInfo('').Equals($inv)) -and ($ci127.Name.Length -eq 0) -and ($ci127.LCID -eq 127)

$pairs = @(
  @('cmd_source_params_no_listavail', $ok1),
  @('listavail_call_binding_error', $ok2),
  @('runtime_types_vista_subclass', $ok3),
  @('readonly_flags_instance_split', $ok4),
  @('host_and_cmd_identity', $ok5),
  @('invariant_identity_card', $ok6),
  @('invariant_parent_self_bounded_chain', $ok7),
  @('neutral_specific_lcid_values', $ok8),
  @('zhcn_chain_and_iso_fields', $ok9),
  @('equals_cache_and_ctor_values', $ok10)
)
$bad = @($pairs | Where-Object { $_[1] -ne $true } | ForEach-Object { $_[0] })
if ($pairs.Count -ne 10 -or $bad.Count -ne 0) {
  [Console]::Error.Write('FAILED_KEYS:' + ($bad -join ','))
  exit 1
}
foreach ($p in $pairs) { Write-Output ($p[0] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cmd_source_params_no_listavail=true
listavail_call_binding_error=true
runtime_types_vista_subclass=true
readonly_flags_instance_split=true
host_and_cmd_identity=true
invariant_identity_card=true
invariant_parent_self_bounded_chain=true
neutral_specific_lcid_values=true
zhcn_chain_and_iso_fields=true
equals_cache_and_ctor_values=true
```

![PowerShell Get-Culture 类型、LCID 父链与伪文化陷阱 终端实测输出截图](/images/ps-get-culture-uiculture-cultureinfo-identity-lcid-output.png)

basic 前十项先看命令元数据与类型。`cmd_source_params_no_listavail=true` 确认两命令 Source 都是 `Microsoft.PowerShell.Utility`，非通用参数个数都是 0，参数总数都是 11，按名字过滤 ListAvailable 得 `$null`，声明的 `OutputType[0].Name` 都是 `System.Globalization.CultureInfo`。`listavail_call_binding_error=true` 实跑验证：`Get-Culture -ListAvailable` 捕获到的 `GetBaseException().GetType().FullName` 精确为 `System.Management.Automation.ParameterBindingException`（错误类别标识属于参数名不存在一类，但基异常类名是这个），`Get-UICulture -ListAvailable` 也非 NO_ERR。

`runtime_types_vista_subclass=true` 是标题级实测点：`Get-Culture` 的 `.GetType().FullName` 是 `System.Globalization.CultureInfo`，`Get-UICulture` 是 `Microsoft.PowerShell.VistaCultureInfo`，而 `$u -is [System.Globalization.CultureInfo]` 为 True，`BaseType.FullName` 正是基类 CultureInfo。脚本对比两种过滤：对 `@($u, $c)` 用 FullName 相等只剩 1 个（漏掉 `$u`），用 `-is` 得 2 个。`readonly_flags_instance_split=true` 纠正只读直觉：`$c.IsReadOnly`、`$u.IsReadOnly`、`$c.TextInfo.IsReadOnly` 都是 False（TextInfo 类型名为 TextInfo，CompareInfo 类型名为 CompareInfo）；而 `GetCultureInfo("en")`、`GetCultureInfo("en-US")` 和 InvariantCulture 的 IsReadOnly 是 True，`::new("en-US")` 是 False。脚本只读这些布尔，不改属性。

`host_and_cmd_identity=true` 验证宿主与命令身份关系及与具体语言无关的通用契约：`$Host.CurrentCulture -eq $c` 与 `$Host.CurrentUICulture -eq $u` 均为 True，`$c` 与 `$u` 都是 CultureInfo 实例而 `$u` 具体类型名是 `VistaCultureInfo`，名称非空、ISO2 双字母语言码长度为 2、`LCID` 为正整数，重复调用 Get-UICulture 与 Get-Culture 读到的名称稳定。本机普通控制台里 `$u.Name` 实测为 `zh-CN`、ISO2 为 `zh`、父级为 `zh-CHS`；但在本机构建管线的另一种宿主调用环境下复跑曾实测 Get-UICulture 返回值不恒等于 `zh-CN`（同一轮里显式 `GetCultureInfo('zh-CN')` 的各项精确字段断言全部通过），说明宿主 UI 区域与当前线程区域并不必然相同，会随宿主启动环境变化。因此脚本对 Get-UICulture 只断言上述通用不变量，把固定 `zh-CN` 字段断言交给显式命名的 `GetCultureInfo('zh-CN')`（跨机器移植时也请照此区分显式指定文化与环境相关文化）。

第六、七项看不变文化反常点。`invariant_identity_card=true` 断言 InvariantCulture 的 `.Name.Length` 为 0、`.EnglishName` 精确为 `Invariant Language (Invariant Country)`（纯 ASCII）、ISO2 `iv`、ISO3 `ivl`、LCID 127、IsReadOnly 为 True；反直觉的是 `IsNeutralCulture` 为 False 且 `.Parent -eq $inv` 为 True。`invariant_parent_self_bounded_chain=true` 用步数上限 10 的 `for` 循环从 `zh-CN` 收集 `.Name`：长度 5，用 `>` 连接为 `zh-CN>zh-CHS>zh-Hans>zh>`（末尾来自空名不变文化），结束时 `$cur -eq $inv`。若只判 Parent 非空，走到自引用处永不退出。

最后三项梳理 LCID、zh 链与缓存相等。`neutral_specific_lcid_values=true` 验证中性 `en` 的 LCID 是 9（非 1033）、父名长 0 且父 LCID 127、ISO2 为 en、ISO3 为 eng；`en-US` LCID 1033；中性 `fr` 的 LCID 是 12（十六进制 `0x000C`）而非印象中的 1036，ISO2/ISO3 为 fr/fra，父名空。`zhcn_chain_and_iso_fields=true` 逐层断言：`zh-CN` LCID 2052 非中性父 `zh-CHS`（不是 `zh`），`zh-CHS` LCID 4 中性父 `zh-Hans`，`zh-Hans` LCID 4 中性父 `zh`，`zh` LCID 30724（十六进制 `0x7804`）中性父为空名；`zh-CN` ISO2/ISO3 为 zh/zho，`EnglishName` 精确为 `Chinese (Simplified, Mainland China)`。`equals_cache_and_ctor_values=true` 验证缓存两次获取同一引用且只读，`en-us` 与 `en-US` `.Equals` 为 True、与 `fr-FR` 为 False；`::new("")` 与不变文化引用不同但 `.Equals` 为 True，`::new(127)` 的 Name 长 0。

## 常见报错与排查对照

下表汇总本篇实测的八类高频报错与反直觉现象，按报错或现象、触发原因与可执行的处理方法三列对照，便于排障时直接检索。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| NamedParameterNotFound 或参数不存在报错 | 给 Get-Culture 或 Get-UICulture 传了不存在的 ListAvailable 开关 | 改用静态方法 GetCultures 传 SpecificCultures、NeutralCultures 或 AllCultures 枚举 |
| FullName 相等过滤漏掉 Get-UICulture 结果 | Get-UICulture 运行时类型是子类 VistaCultureInfo 而非 CultureInfo 本身 | 改用 `-is [System.Globalization.CultureInfo]` 类型判断 |
| 父文化 while 循环永不退出 | 走到 InvariantCulture 后其 Parent 指向自身，非空判断永远成立 | 循环条件加 `$cur -eq $inv` 或 `$cur.Parent -eq $cur`，并设最大步数上限 |
| 按 LCID 去重丢失 zh-CHS 层 | zh-CHS 与 zh-Hans 两个父链层的 LCID 都是 4 | 去重与集合键改用 `.Name` 或 `.Equals`，不要只看 LCID 数字 |
| try/catch 校验未知区域名误判为合法 | Windows NLS 对未知字符串合成 LCID 4096 伪中性 CultureInfo 不抛错 | 改用 GetCultures(AllCultures) 的 Name 集合建不区分大小写白名单 |
| GetCultureInfo($null) 与 ::new($null) 异常不同 | 静态方法与构造器对无类型 null 的重载绑定选择不同且经 PowerShell 包装 | 分别按 ArgumentOutOfRangeException 与 CultureNotFoundException 基异常类型处理 |
| 传 null 没报错反而得到 LCID 127 文化 | 先经过 [string] 强转把 $null 变成空串，空串映射到 InvariantCulture | 在强转前先判 `$null -eq $s` 单独处理空输入，区分空串与未提供 |
| GetCultures 枚举强转报类型转换错 | GetCultures 参数强转不存在的 CultureTypes 枚举值时 PowerShell 先失败 | 只使用已定义枚举成员，捕获基异常类型为 PSInvalidCastException |

## 进阶：LCID 4096 合成与重载异常分裂

进阶脚本进一步压测静态 API 的边界：中性标签经 CreateSpecificCulture 的实际映射、未知标签如何被合成 LCID 4096、GetCultures 各类过滤枚举与非法枚举值的真实报错、以及 `$null`、`0` 与 `[string]$null` 在静态方法和构造器上的四条异常或强转路径。最后还实测两个 `::new` 实例的哈希与引用关系，并用父链数据证明为什么 LCID 不能做层级唯一键。全部过程纯内存只读，不碰线程文化设置。

```powershell
$ErrorActionPreference = 'Stop'
$CI = [System.Globalization.CultureInfo]
function Get-CaughtType([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch { return $_.Exception.GetBaseException().GetType().FullName }
}

$inv = $CI::InvariantCulture
$s1 = $CI::CreateSpecificCulture('en').Name
$s2 = $CI::CreateSpecificCulture('zh').Name
$s3 = $CI::CreateSpecificCulture('fr').Name
$s4 = $CI::CreateSpecificCulture('en-US').Name
$ok1 = ($s1 -eq 'en-US') -and ($s2 -eq 'zh-CN') -and ($s3 -eq 'fr-FR') -and ($s4 -eq 'en-US')

$custom = $CI::GetCultureInfo('not-a-culture-xyz-999')
$customNew = $CI::new('not-a-culture-xyz-999')
$valid = $false
try { $tmpObj = $CI::GetCultureInfo('not-a-culture-xyz-999'); $valid = $true } catch { $valid = $false }
$ok2 = ($custom.Name -eq 'not-a-culture-xyz-999') -and ($custom.LCID -eq 4096) -and ($custom.IsNeutralCulture -eq $true) -and ($customNew.LCID -eq 4096) -and ($customNew.IsNeutralCulture -eq $true) -and ($valid -eq $true)

$allC = @($CI::GetCultures([System.Globalization.CultureTypes]::AllCultures))
$h = @{}
foreach ($ci in $allC) { $h[$ci.Name] = $true }
$ok3 = ($allC.Count -gt 50) -and ($allC.Name -contains 'en-US') -and ($allC.Name -contains 'zh-CN') -and (-not ($allC.Name -contains 'not-a-culture-xyz-999')) -and ($h.ContainsKey('EN-us') -eq $true) -and ($h.ContainsKey('zh-CN') -eq $true) -and (-not $h.ContainsKey('not-a-culture-xyz-999'))

$specC = @($CI::GetCultures([System.Globalization.CultureTypes]::SpecificCultures))
$neutC = @($CI::GetCultures([System.Globalization.CultureTypes]::NeutralCultures))
$ok4 = (@($specC | Where-Object { $_.Name -eq 'en-US' }).Count -gt 0) -and (@($specC | Where-Object { $_.Name -eq 'en' }).Count -eq 0) -and (@($neutC | Where-Object { $_.Name -eq 'en' }).Count -gt 0) -and (@($neutC | Where-Object { $_.LCID -eq 127 }).Count -gt 0) -and ($inv.IsNeutralCulture -eq $false)

$badEnumType = Get-CaughtType { $null = $CI::GetCultures([System.Globalization.CultureTypes]999999).Count }
$goodEnumType = Get-CaughtType { $null = $CI::GetCultures([System.Globalization.CultureTypes]::AllCultures).Count }
$ok5 = ($badEnumType -eq 'System.Management.Automation.PSInvalidCastException') -and ($goodEnumType -eq 'NO_ERR')

$nGet = Get-CaughtType { $CI::GetCultureInfo($null).Name }
$nNewM = Get-CaughtType { $CI::new($null).Name }
$nNew0 = Get-CaughtType { $CI::new(0).Name }
$nGet0 = Get-CaughtType { $CI::GetCultureInfo(0).Name }
$ok6 = ($nGet -eq 'System.ArgumentOutOfRangeException') -and ($nNewM -eq 'System.Globalization.CultureNotFoundException') -and ($nNew0 -eq 'System.Globalization.CultureNotFoundException') -and ($nGet0 -eq 'System.ArgumentOutOfRangeException')

$strNull = [string]$null
$fromStrNull = $CI::new([string]$null)
$ok7 = ($strNull.Length -eq 0) -and ($strNull -eq '') -and ($fromStrNull.LCID -eq 127) -and ($fromStrNull.Name.Length -eq 0) -and ($CI::GetCultureInfo([string]$null).Equals($inv))

$ok8 = ($CI::GetCultureInfo(127).Name.Length -eq 0) -and ($CI::GetCultureInfo(2052).Name -eq 'zh-CN') -and ($CI::GetCultureInfo(9).Name -eq 'en') -and ($CI::GetCultureInfo(1033).Name -eq 'en-US')

$c1 = $CI::new('en-US')
$c2 = $CI::new('en-US')
$g1 = $CI::GetCultureInfo('en-US')
$g2 = $CI::GetCultureInfo('en-us')
$ok9 = (-not [object]::ReferenceEquals($c1, $c2)) -and ($c1.Equals($c2)) -and ([object]::ReferenceEquals($g1, $g2)) -and ($g1.Equals($g2)) -and ($g1.GetHashCode() -eq $g2.GetHashCode()) -and ($c1.GetHashCode() -eq $c2.GetHashCode())

$chainObjs = @('zh-CN', 'zh-CHS', 'zh-Hans', 'zh') | ForEach-Object { $CI::GetCultureInfo($_) }
$uNames = @($chainObjs | ForEach-Object { $_.Name } | Sort-Object -Unique)
$uLcids = @($chainObjs | ForEach-Object { $_.LCID } | Sort-Object -Unique)
$ok10 = ($uNames.Count -eq 4) -and ($uLcids.Count -eq 3) -and (-not $CI::GetCultureInfo('zh-CHS').Equals($CI::GetCultureInfo('zh-Hans'))) -and ($CI::GetCultureInfo('zh-CHS').LCID -eq $CI::GetCultureInfo('zh-Hans').LCID)

$pairs = @(
  @('create_specific_nls_mappings', $ok1),
  @('unknown_tag_synthesizes_4096', $ok2),
  @('whitelist_strict_rejects_custom', $ok3),
  @('getcultures_type_filters', $ok4),
  @('getcultures_bad_enum_cast_type', $ok5),
  @('null_overload_split_exact_types', $ok6),
  @('string_null_coerces_empty_invariant', $ok7),
  @('lcid_int_overload_lookup', $ok8),
  @('ref_vs_value_hash_semantics', $ok9),
  @('lcid_not_unique_in_parent_chain', $ok10)
)
$bad = @($pairs | Where-Object { $_[1] -ne $true } | ForEach-Object { $_[0] })
if ($pairs.Count -ne 10 -or $bad.Count -ne 0) {
  [Console]::Error.Write('FAILED_KEYS:' + ($bad -join ','))
  exit 1
}
foreach ($p in $pairs) { Write-Output ($p[0] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
create_specific_nls_mappings=true
unknown_tag_synthesizes_4096=true
whitelist_strict_rejects_custom=true
getcultures_type_filters=true
getcultures_bad_enum_cast_type=true
null_overload_split_exact_types=true
string_null_coerces_empty_invariant=true
lcid_int_overload_lookup=true
ref_vs_value_hash_semantics=true
lcid_not_unique_in_parent_chain=true
```

前两项把标签转换与校验失效放一起看。`create_specific_nls_mappings=true` 实测 `CreateSpecificCulture` 映射：`en` 到 `en-US`，`zh` 到 `zh-CN`，`fr` 到 `fr-FR`，已特定的 `en-US` 仍是 `en-US`。中性到默认特定区域的映射由系统 NLS 表决定（本机 `zh` 默认映射到简体中文），跨环境应实测目标而非硬编码。`unknown_tag_synthesizes_4096=true` 揭示宽松回退：对 `not-a-culture-xyz-999`，`GetCultureInfo` 返回对象的 `.Name` 等于输入、`.LCID` 为 4096（自定义未指定区域标识 `0x1000`）、`IsNeutralCulture` 为 True；`::new` 同字符串也得到 LCID 4096 和 True 中性标志。脚本模拟 try/catch 设 `$valid` 的写法，结果 `$valid` 为 True——catch 根本没执行！

第三、四、五项给出正确白名单与枚举姿势。`whitelist_strict_rejects_custom=true` 验证 `GetCultures(AllCultures)` 数量大于 50，包含 `en-US`、`zh-CN` 不含伪标签；把 `.Name` 存进哈希表后 `ContainsKey("EN-us")` 为 True（默认大小写不敏感），伪标签查询为 False，这就是可靠的严格校验。`getcultures_type_filters=true` 验证 `SpecificCultures` 含 `en-US` 不含中性 `en`；`NeutralCultures` 含 `en` 且含 LCID 127 条目（不变文化出现在该过滤结果中，尽管 `$inv.IsNeutralCulture` 为 False，脚本同时断言了这两点）。`getcultures_bad_enum_cast_type=true` 验证整型 999999 强转 CultureTypes 传入时，基异常全名精确为 `System.Management.Automation.PSInvalidCastException`（在 PowerShell 参数转换阶段就失败，未进 .NET 方法），合法 `AllCultures` 则返回 `NO_ERR`。

第六、七、八项理清重载分裂。`null_overload_split_exact_types=true` 四条路径：`GetCultureInfo($null)` 基异常为 `System.ArgumentOutOfRangeException`，`::new($null)` 与 `::new(0)` 为 `System.Globalization.CultureNotFoundException`，而 `GetCultureInfo(0)` 又是 ArgumentOutOfRangeException。根因是 PS 5.1 在 int 与 string 重载间面对无类型 `$null` 时绑定不同，再叠加 PS 异常包装。`string_null_coerces_empty_invariant=true` 显示 `[string]$null` 变成长 0 的空串，于是 `::new([string]$null)` 得 LCID 127、Name 长 0，`GetCultureInfo([string]$null).Equals($inv)` 为 True。若参数声明了 `[string]$Name`，传 `$null` 进来后已是空串，`$null -eq $Name` 判空失效，须在强转前拦截。`lcid_int_overload_lookup=true` 验证整数重载：`GetCultureInfo(127)` Name 长 0，`GetCultureInfo(2052).Name` 为 `zh-CN`，`GetCultureInfo(9).Name` 为 `en`，`GetCultureInfo(1033).Name` 为 `en-US`。

最后两项看引用哈希与 LCID 唯一性。`ref_vs_value_hash_semantics=true` 对比：两个 `::new("en-US")` 实例 ReferenceEquals 为 False 而 `.Equals` 与哈希相等；两个 `GetCultureInfo` 对象 ReferenceEquals 为 True（共享缓存）且 `.Equals` 为 True；`en-US` 与 `en-us` `.Equals` 为 True 且哈希码相等——哈希与值相等一致，引用相等只看是否共享实例。`lcid_not_unique_in_parent_chain=true` 取前四层（zh-CN、zh-CHS、zh-Hans、zh）分别提取 `.Name` 和 `.LCID` 做 `Sort-Object -Unique`：`.Name` 唯一数 4，`.LCID` 唯一数只有 3（LCID 4 同时对应 zh-CHS 与 zh-Hans，剩 2052、4、30724）。同时 `zh-CHS` 与 `zh-Hans` 的 `.Equals` 为 False 而 LCID 相等。所以缓存键、去重集合或字典键标识文化身份时应选 `.Name` 或 CultureInfo 对象自身，别选裸 LCID 整数。

## 注意事项与适用边界

- 父链层级名称如 zh-CHS 属于 Windows NLS 本地化表下的兼容结果，在 ICU 或其他运行时上父链名称与层数可能不同；可移植脚本请动态遍历 Parent 并加步数上限。
- Get-Culture 与 Get-UICulture 返回对象的 IsReadOnly 本机实测为 False，不等于鼓励修改其格式化子对象；改动线程区域行为会影响同进程后续代码，生产脚本尽量只读使用。
- CultureTypes 没有名为 InvariantCulture 的枚举成员，不能用它去 GetCultures 取不变文化（会抛枚举转换异常）；取不变文化直接用 InvariantCulture 静态属性。
- Get-UICulture 的返回名称随宿主 UI 区域与启动环境变化，不保证等于当前线程区域名；本文脚本对它只断言通用属性契约，固定区域精确字段均用显式 GetCultureInfo 按名称查询验证。

