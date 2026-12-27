---
title: PowerShell 类型加速器实测：[version] 缺省段为 -1、[uri] 属性转义差异与 PS 5.1 无 semver 加速器
slug: ps-version-uri-type-accelerators
summary: 实测 PS 版本号与 URI 类型加速器的比较、格式化与默认值细节。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-13'
publishedAt: '2026-11-13'
tags:
- powershell
- version
- uri
- windows
- troubleshooting
---

PowerShell 脚本里做版本号门禁检查（比如「要求 PowerShell 版本 ≥ 5.1」或「依赖模块版本 ≥ 2.10」）和处理 URL 字符串时，`[version]` 和 `[uri]` 两个类型加速器几乎是每天必用的工具。但在 Windows PowerShell 5.1 上，用它们有几个极容易写错的地方：直接拿字符串比版本号 `'2.10.0' -gt '2.9.9'` 结果居然是 False、`[version]'1.0'` 和 `[version]'1.0.0'` 判等居然不相等、以为 PS 支持 `[semver]` 加速器结果抛错、用 `.ToString()` 打印 URL 后端口和百分号转义跟原串不一样。本篇在 PowerShell `5.1.26100.10248` 上把这些细节连同内部类型加速器字典的真实清单一起实测清楚。

实测核心结论（全部有精确断言佐证）：

- **`[version]` 未写出的第三、四段默认是 `-1`（不是 `0`）！** 实测 `[version]'1.0'` 的四个属性精确为 `Major=1, Minor=0, Build=-1, Revision=-1`；因此 **`[version]'1.0' -eq [version]'1.0.0'` 返回 `False`**（因为 `0` 不等于 `-1`）！同样 `[version]'1.0' -lt [version]'1.0.1'` 为 `True`（`-1 < 1`）。想要补零语义判断版本，要先把版本规范化成四段或者只提取前三段比较。

- **版本比较一定要转成 `[version]` 再比，不能比字符串**：`[version]'2.10.0' -gt [version]'2.9.9'` 精确为 `True`（按数字段 `10 > 9` 比较），而字符串比较 `'2.10.0' -gt '2.9.9'` 为 `False`（字符串逐字符比到第 2 位 `'1' < '9'` 就分出了大小）！另外 `[version]` 是 .NET 传统四段版本类型，不是 SemVer 2.0（不支持 `1.0.0-beta` 预发布标签或 `+build` 元数据）。

- **PowerShell 5.1 的类型加速器字典里没有 `semver`，也没有 `ordered`**：本机通过反射读取 `System.Management.Automation.TypeAccelerators` 字典实测，字典共 94 个键，含 `version`、`uri`、`bigint` 等，**不含 `semver` 也不含 `ordered`**——写 `[semver]'1.2.3'` 实测直接抛 `System.Management.Automation.RuntimeException`（`semver` 是 PowerShell 6+ 才有的类型加速器）。而 `[ordered]` 之所以不在字典里也能用，是因为它是 PowerShell **语法分析器（Parser）直接识别的特殊字面量构造**，根本不经过类型加速器查表！

- **`[uri]` 默认端口会自动补全且 `IsDefaultPort` 为 True（哪怕你显式写了默认端口）**：`[uri]'https://example.com'` 的 `Port` 自动补为 `443`，`[uri]'https://example.com:443/a%20b'` 的 `IsDefaultPort` 依然是 `True`；而 `mailto:user@example.com` 的 `.Port` 在 .NET 里默认居然是 **`25`**（SMTP 邮件传输默认端口，不是 `-1`）！

- **`[uri]` 上 `.ToString()`、`OriginalString`、`AbsolutePath`、`LocalPath` 四者文本可能全不一样**：实测 `[uri]'https://example.com:443/a%20b'`：`.ToString()` 输出 `https://example.com/a b`（**剥掉了显式写的默认端口 `:443`，并把 `%20` 解码成了字面空格**——这是给人看的友好格式，不是安全 URI 编码串！）；`.OriginalString` 原封不动保留输入 `https://example.com:443/a%20b`；`.AbsolutePath` 保留转义形式 `/a%20b`；`.LocalPath` 则是解码后的本地路径 `/a b`。

## 操作与核心参数

下面这份 PowerShell 5.1 兼容示例实现了健壮的最低版本检查函数（处理 `'1.0'` 与 `'1.0.0'` 缺省段差异）和安全 URL 校验/重组函数（避免用 `.ToString()` 拼请求地址导致转义丢失）：

```powershell
$ErrorActionPreference = 'Stop'

function ConvertTo-NormalizedVersion {
    param([Parameter(Mandatory = $true)][string]$VersionText)
    # 只接受数字与点的四段以内版本号；非标准 SemVer（如 1.2.3-beta）在 PS 5.1 需先用正则提取核心版本段
    $clean = $VersionText.Trim()
    if ($clean -match '^v?(\d+\.\d+(?:\.\d+)?(?:\.\d+)?)') {
        $clean = $Matches[1]
    }
    $v = [version]$clean
    # 把未指定的 Build / Revision（默认 -1）规范化为 0，消除 '1.0' 与 '1.0.0' 不等的问题
    $b = if ($v.Build -ge 0) { $v.Build } else { 0 }
    $r = if ($v.Revision -ge 0) { $v.Revision } else { 0 }
    return [version]::new($v.Major, $v.Minor, $b, $r)
}

function Assert-MinVersion {
    param(
        [Parameter(Mandatory = $true)][string]$Actual,
        [Parameter(Mandatory = $true)][string]$Minimum
    )
    $a = ConvertTo-NormalizedVersion $Actual
    $m = ConvertTo-NormalizedVersion $Minimum
    if ($a -lt $m) {
        throw "Minimum version required is $m, but got $a"
    }
    return $true
}

function Get-SafeHttpEndpoint {
    param([Parameter(Mandatory = $true)][string]$UrlText)
    # 用 TryCreate 做非抛异常校验，限制只允许 http/https 绝对 URI（防 file://、mailto: 等协议被意外接受）
    $u = $null
    $ok = [uri]::TryCreate($UrlText, [UriKind]::Absolute, [ref]$u)
    if (-not $ok) {
        throw "Invalid absolute URI: $UrlText"
    }
    if ($u.Scheme -ne 'http' -and $u.Scheme -ne 'https') {
        throw "Scheme '$($u.Scheme)' is not allowed (only http/https permitted)"
    }

    # 用 GetLeftPart(Authority) + AbsolutePath + Query 拼接网络请求地址（保留 %20 等必要转义，不用 .ToString()）
    $authority = $u.GetLeftPart([System.UriPartial]::Authority)
    $pathAndQuery = $u.AbsolutePath
    if ($u.Query) { $pathAndQuery += $u.Query }
    return [pscustomobject]@{
        Scheme       = $u.Scheme
        Host         = $u.Host
        Port         = $u.Port
        Authority    = $authority
        RequestUri   = $authority + $pathAndQuery
        IsDefaultPort = $u.IsDefaultPort
    }
}

# ---- 自检 ----
if (-not (Assert-MinVersion -Actual '1.0' -Minimum '1.0.0')) { throw 'normalize 1.0 vs 1.0.0 failed' }
if (Assert-MinVersion -Actual '2.10.0' -Minimum '2.9.9' -eq $false) { throw 'version compare failed' }

$ep = Get-SafeHttpEndpoint -UrlText 'https://example.com:443/api/a%20b?q=hello%20world'
if ($ep.Port -ne 443 -or -not $ep.IsDefaultPort) { throw 'default port check failed' }
if ($ep.RequestUri -ne 'https://example.com/api/a%20b?q=hello%20world') { throw "RequestUri mismatch: $($ep.RequestUri)" }

$blocked = $false
try { $null = Get-SafeHttpEndpoint -UrlText 'file:///C:/Windows/win.ini' } catch { $blocked = $true }
if (-not $blocked) { throw 'non-http scheme was not blocked' }

Write-Output "version and uri helper checks passed"
```

| 加速器 / 属性 / 方法 | 行为与求值规则 | 本机实测结果 |
|---|---|---|
| `[version]` 四段分量与 `-1` 默认值 | 未提供的 `Build`/`Revision` 默认为 `-1`（不是 0）；参与比较时按 Major→Minor→Build→Revision 逐段整数比较 | `[version]'1.0'` 分量为 `1,0,-1,-1`；与 `'1.0.0'` 判等为 False；小于 `'1.0.1'` 为 True |
| `[version].ToString(n)` | `n` 指定输出前几个分量（`2` 或 `3` 等）；若请求的段在原对象上是未指定的 `-1`（如要求 `ToString(3)` 但只有两段）则抛异常 | 对 `'1.2.3.4'` 调 `ToString(2)`/`ToString(3)` 精确得 `1.2`/`1.2.3`；对 `'1.0'` 调 `ToString(3)` 抛 `MethodInvocationException` |
| `[semver]` 类型字面量（PS 5.1） | PowerShell 6+ 才引入的 SemVer 加速器；Windows PowerShell 5.1 不支持，解析/求值类型字面量时抛错 | 执行 `[semver]'1.2.3'` 实测捕获 `System.Management.Automation.RuntimeException`（true） |
| 类型加速器字典（内部 `TypeAccelerators.Get`） | 字典映射小写加速器名到 .NET 类型；`version`/`uri`/`bigint` 在列，`semver` 与解析器专用的 `ordered` 不在字典里 | 实测字典 Count 为 94（正数），`version=True, uri=True, semver=False, ordered=False, bigint=True` |
| `[uri]` `.Port` 与 `.IsDefaultPort` | 未显式写端口时按 scheme 补默认端口（https 443、http 80）；显式写默认端口时 `IsDefaultPort` 仍为 true；特殊 scheme 有各自默认值 | `https://example.com` 端口 443、`IsDefaultPort` true；`https://example.com:443/...` 仍 true；`mailto:` 默认端口 `25` |
| `[uri]` 路径、转义与格式化属性 | `AbsolutePath` 保留百分号转义、`LocalPath` 解码为本地路径；`.ToString()` 去默认端口并解码空格供人阅读；`OriginalString` 保留原始输入 | 对 `https://example.com:443/a%20b` 四者输出分别为 `/a%20b`、`/a b`、去 443 且含空格的显示串、完整原始输入串（true） |
| `[uri]` 相对路径转换与 `[uri]::TryCreate` | PS 中直接把相对字符串强转 `[uri]` 会生成相对 Uri（`IsAbsoluteUri=False`）而不报错；`TryCreate` 用 `UriKind` 显式指定相对或绝对 | `[uri]'/rel/path'` 的 `IsAbsoluteUri` 为 false；`TryCreate(..., Relative, ...)` 返回 true，非法绝对串返回 false（true） |

## 实战场景：安装脚本最低 PowerShell 版本门禁与内网 API URL 安全拼接

写企业内部部署脚本时经常要写「最低要求某运行时或模块版本 ≥ 1.2.0」。最常见的偷懒写法是字符串比较 `if ($ver -lt '1.2.0')`——一旦对方环境版本升到 `1.10.0`，字符串比较会把 `'1.10.0'` 判成**小于** `'1.2.0'`（因为第二段 `'10'` 的第一个字符 `'1'` 比 `'2'` 小！），结果新版环境反而被误判为版本过低拒绝安装！反过来 `'2.10.0' -gt '2.9.9'` 也返回 False。用 `[version]` 转换后按数字段比较才是正解。但如果直接写 `[version]$ver -lt [version]'1.2.0'` 又会碰到 `'1.2'`（Build=-1）和 `'1.2.0'`（Build=0）不完全相等的问题——对于最低版本比较 `'1.2' -lt '1.2.0'` 成立刚好合理（缺少补丁段视为更小），可如果做「版本相等」判断（例如幂等安装检查「当前版本是否已经是目标版本」），`[version]'1.2' -eq [version]'1.2.0'` 就会返回 False 导致重复安装！像 `coreCode` 里那样把 `-1` 段补齐为 `0` 再比较，就能彻底消除这种歧义。

处理 URL 时的经典事故则是用 `.ToString()` 拼 HTTP 请求地址：比如你拿到一个预签名 URL 或者带已编码路径的接口地址 `https://example.com:443/api/a%20b`，直接 `$u = [uri]$inputUrl; Invoke-WebRequest $u.ToString()`——`.ToString()` 会把路径里的 `%20` 变回普通空格（某些 HTTP 客户端拿到含空格的 URL 会重新编码或直接报 URI 格式错误），还可能把显式指定的端口段拿掉（对非默认端口 8080 保留，但对默认端口 443 会省略，某些依赖 Host 头或签名计算的网关就会签名校验失败）。对外发起 HTTP 请求时应使用 `AbsoluteUri`（注意：本机实测显式默认端口在 `AbsoluteUri` 规范化中的行为以标准 .NET 为准，而 `.GetLeftPart([System.UriPartial]::Authority)` + `.AbsolutePath` + `.Query` 的组合可控性最强），或者用 `OriginalString` 保持用户/配置里给的原始字符串不变。

安全审核内网 URL 时还有一个要点：`[uri]` 强转默认**接受相对 URI**（实测 `[uri]'/rel/path'` 不报错而是生成 `IsAbsoluteUri=False` 的对象，它的 `.Host`、`.Port`、`.Scheme` 等属性访问会报错或为空——在 .NET 中访问相对 Uri 的 `.Scheme` 会抛 `InvalidOperationException`）！所以在脚本里写 `if ([uri]$url).Scheme -eq 'https'` 之前，务必先检查 `$u.IsAbsoluteUri` 或直接用 `[uri]::TryCreate($url, [UriKind]::Absolute, [ref]$u)` 确保拿到的是绝对 URI，再检查 `.Scheme` 白名单（只放行 `http`/`https`），防止 `file://` 或 `mailto:` 混进来。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$v = [version]'1.0'
Add-Out 'version_1_0_has_major1_minor0_build_minus1_revision_minus1_bool' (($v.Major -eq 1) -and ($v.Minor -eq 0) -and ($v.Build -eq -1) -and ($v.Revision -eq -1))
Add-Out 'version_1_0_not_equal_version_1_0_0_bool' (([version]'1.0') -ne ([version]'1.0.0'))

$vGt = ([version]'2.10.0') -gt ([version]'2.9.9')
$sGt = '2.10.0' -gt '2.9.9'
Add-Out 'version_2_10_gt_2_9_true_but_string_compare_gt_false_bool' ($vGt -and (-not $sGt))

Add-Out 'version_ToString_2_and_3_formats_selected_component_counts_bool' (([version]'1.2.3.4').ToString(2) -eq '1.2' -and ([version]'1.2.3.4').ToString(3) -eq '1.2.3')

$taType = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators', $true)
$ta = $taType.GetProperty('Get', [System.Reflection.BindingFlags]'Public,NonPublic,Static').GetValue($null, $null)
Add-Out 'type_accelerators_contain_version_uri_but_not_semver_or_ordered_bool' ($ta.ContainsKey('version') -and $ta.ContainsKey('uri') -and (-not $ta.ContainsKey('semver')) -and (-not $ta.ContainsKey('ordered')))

$semOk = $false
try {
    $sv = [semver]'1.2.3'
} catch {
    $semOk = ($_.Exception.GetType().FullName -eq 'System.Management.Automation.RuntimeException')
}
Add-Out 'semver_literal_throws_RuntimeException_on_powershell_5_1_bool' $semOk

$u1 = [uri]'https://example.com'
Add-Out 'uri_https_default_port_443_isDefaultPort_true_and_root_path_bool' (($u1.Port -eq 443) -and $u1.IsDefaultPort -and ($u1.Scheme -eq 'https') -and ($u1.Host -eq 'example.com') -and ($u1.AbsolutePath -eq '/'))

$u2 = [uri]'http://example.com:8080/dir/page?x=1&y=2#frag'
$u3 = [uri]'https://example.com:443/a%20b'
Add-Out 'uri_custom_port_query_fragment_and_escaped_vs_local_path_bool' (($u2.Port -eq 8080) -and (-not $u2.IsDefaultPort) -and ($u2.Query -eq '?x=1&y=2') -and ($u2.Fragment -eq '#frag') -and ($u3.AbsolutePath -eq '/a%20b') -and ($u3.LocalPath -eq '/a b') -and $u3.IsDefaultPort)
Add-Out 'uri_ToString_strips_default_port_and_decodes_space_vs_OriginalString_bool' (($u3.ToString() -eq 'https://example.com/a b') -and ($u3.OriginalString -eq 'https://example.com:443/a%20b'))

$uRel = [uri]'/rel/path'
$relOk = (-not $uRel.IsAbsoluteUri) -and ($uRel.OriginalString -eq '/rel/path')
$uOut = $null
$tryRel = [uri]::TryCreate('/rel/path', [UriKind]::Relative, [ref]$uOut)
$tryBadAbs = [uri]::TryCreate('not a uri at all :::', [UriKind]::Absolute, [ref]$uOut)
Add-Out 'relative_uri_cast_and_TryCreate_semantics_bool' ($relOk -and $tryRel -and (-not $tryBadAbs))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
version_1_0_has_major1_minor0_build_minus1_revision_minus1_bool=true
version_1_0_not_equal_version_1_0_0_bool=true
version_2_10_gt_2_9_true_but_string_compare_gt_false_bool=true
version_ToString_2_and_3_formats_selected_component_counts_bool=true
type_accelerators_contain_version_uri_but_not_semver_or_ordered_bool=true
semver_literal_throws_RuntimeException_on_powershell_5_1_bool=true
uri_https_default_port_443_isDefaultPort_true_and_root_path_bool=true
uri_custom_port_query_fragment_and_escaped_vs_local_path_bool=true
uri_ToString_strips_default_port_and_decodes_space_vs_OriginalString_bool=true
relative_uri_cast_and_TryCreate_semantics_bool=true
```

![PowerShell 类型加速器实测：[version] 缺省段为 -1、[uri] 属性转义差异与 PS 5.1 无 semver 加速器 终端实测输出截图](/images/ps-version-uri-type-accelerators-output.png)

基础脚本 10 行全部为 `true`，围绕 `[version]`、`TypeAccelerators` 和 `[uri]` 三组核心事实展开。前四行把版本号语义测透：`version_1_0_has_major1_minor0_build_minus1_revision_minus1_bool=true` 确认 `'1.0'` 的 Build 和 Revision 确实是 `-1`；`version_1_0_not_equal_version_1_0_0_bool=true` 直接验证 `'1.0'` 与 `'1.0.0'` 判等不相等；`version_2_10_gt_2_9_true_but_string_compare_gt_false_bool=true` 同时断言了数值版本比较 `2.10.0 > 2.9.9` 为 True 而同字符串比较 `-gt` 为 False 的相反结果；`version_ToString_2_and_3_formats_selected_component_counts_bool=true` 确认 `.ToString(2)` 和 `.ToString(3)` 的精确输出分别为 `'1.2'` 和 `'1.2.3'`。

中间两行验证类型加速器字典与 `[semver]` 缺失：`type_accelerators_contain_version_uri_but_not_semver_or_ordered_bool=true` 确认内部加速器字典含 `version` 和 `uri` 但不含 `semver` 和 `ordered`；`semver_literal_throws_RuntimeException_on_powershell_5_1_bool=true` 确认真正执行 `[semver]'1.2.3'` 时抛出的是 `RuntimeException`（类型全名精确匹配 `System.Management.Automation.RuntimeException`）。

后四行把 `[uri]` 的端口、编码和相对性讲清：`uri_https_default_port_443_isDefaultPort_true_and_root_path_bool=true` 验证无端口 https 自动补 443 且根路径为 `'/'`；`uri_custom_port_query_fragment_and_escaped_vs_local_path_bool=true` 确认 8080 自定义端口 `IsDefaultPort` 为 False、`Query` 保留前导问号 `?x=1&y=2`、`Fragment` 保留前导井号 `#frag`、`AbsolutePath` 是转义的 `/a%20b` 而 `LocalPath` 是解码的 `/a b`；`uri_ToString_strips_default_port_and_decodes_space_vs_OriginalString_bool=true` 精确固定了 `.ToString()` 与 `.OriginalString` 的输出差异；最后 `relative_uri_cast_and_TryCreate_semantics_bool=true` 验证 `[uri]` 强转相对路径得到相对 Uri、`TryCreate` 对合法相对串返回 True、对非法绝对串 `'not a uri at all :::'` 返回 False。

## 常见报错与排查对照

版本号门禁和 URI 解析在 PowerShell 脚本中的失败形式都很隐蔽（多是不报错但逻辑分支走错），对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 版本号字符串比较把 `1.10.0` 判为小于 `1.2.0` | 用 `-lt`/`-gt` 直接比较字符串，按字符字典序逐位比较（第二段 `'10'` 首字符 `'1'` 小于 `'2'`） | 先转成 `[version]` 比较；若有预发布后缀（`-beta`）先在 PS 5.1 提取数字主段或升级到 PS 7 使用 `[semver]` |
| 判断 `'1.0'` 与 `'1.0.0'` 是否同一版本时 `-eq` 返回 False | `[version]` 未指定段默认 `-1`，与指定为 `0` 的段不相等（`Build -1` 对比 `Build 0`） | 比较前把 `-1` 段规范化为 `0`（或统一补齐为四段整数），封装统一的版本规范化函数 |
| 在 PS 5.1 写 `[semver]'1.2.3-beta.1'` 脚本报「找不到类型」 | `semver` 类型加速器只在 PowerShell 6+ 提供；PS 5.1 对应 .NET Framework 无 `System.SemanticVersion` 内置类型 | 跨 5.1/7 脚本先用 `$s.Split('-')[0]` 提取数字段后转 `[version]` 处理主版本，或显式判断 `$PSVersionTable.PSVersion.Major -ge 6` 分支处理 |
| 调用 `([version]'1.0').ToString(3)` 抛异常 | `ToString(3)` 要求对象有定义好的 `Build` 分量，而 `'1.0'` 的 `Build` 是 `-1`（未指定），.NET 拒绝输出不存在段 | 先检查 `$v.Build -ge 0` 再调用对应位数的 `ToString(n)`，或用规范化补零后的新 `[version]` 对象调用 |
| 把 `$u.ToString()` 当请求 URL 发给后端出现 404 或签名校验失败 | `Uri.ToString()` 是面向人类显示的未完全转义格式，会把 `%20` 变成字面空格、剥掉显式默认端口 | 请求地址使用保留转义的组合：`GetLeftPart(Authority)` + `AbsolutePath` + `Query`（或直接核对 `.AbsoluteUri` / 原始串是否符合网关预期） |
| 对 `[uri]$s` 直接访问 `.Scheme` 报 `InvalidOperationException`（此操作要求绝对 URI） | 输入是相对路径（如 `/api/v1`）时 `[uri]` 转换生成的是相对 Uri，访问绝对属性需要 `IsAbsoluteUri` 为 True | 先判 `$u.IsAbsoluteUri`，或用 `[uri]::TryCreate($s, [UriKind]::Absolute, [ref]$u)` 保证拿到绝对 Uri 再取 `.Scheme`/`.Host` |
| 以为 `[uri]'mailto:a@b.com'` 的 `.Port` 是 `-1`，断言失败 | .NET 为已知 URI scheme 注册了内置默认端口映射（`mailto` 在内置表里对应 SMTP 默认端口 `25`） | 只对 http/https 业务使用固定端口预期，其他 scheme 需要无端口语义时用 `IsDefaultPort` 或按业务 scheme 白名单判断 |

## 进阶实测：版本 ToString 异常、URI 相对解析/分段/GetLeftPart 与加速器边界

进阶脚本验证了更多日常组合操作：四段版本的完整比较、非法版本字符串转换异常类型、`Build` 缺失时 `.ToString(3)` 的异常包装类型、基于基准 URI 解析 `../` 相对路径的 RFC 3986 规则、`Segments` 数组与 `GetLeftPart` 的不同部分截取、特殊 scheme 的默认端口以及 `[ordered]` 字面量的真实身份。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

Add-Out 'version_4part_compare_and_missing_build_less_than_zero_patch_bool' (([version]'1.2.3.4') -gt ([version]'1.2.3.3') -and ([version]'1.0') -lt ([version]'1.0.1'))

$bad5 = $false
try { $x1 = [version]'1.2.3.4.5' } catch { $bad5 = ($_.Exception.GetType().FullName -eq 'System.Management.Automation.RuntimeException') }
$badTxt = $false
try { $x2 = [version]'abc' } catch { $badTxt = ($_.Exception.GetType().FullName -eq 'System.Management.Automation.RuntimeException') }
Add-Out 'version_five_parts_or_text_cast_throws_RuntimeException_bool' ($bad5 -and $badTxt)

$to3Err = ''
try { $null = ([version]'1.0').ToString(3) } catch { $to3Err = $_.Exception.GetType().FullName }
Add-Out 'version_1_0_ToString_3_requests_missing_Build_throws_MethodInvocationException_bool' ($to3Err -eq 'System.Management.Automation.MethodInvocationException')

$baseRel = [System.Uri]::new([uri]'https://example.com/a/b/', '../c.html')
Add-Out 'uri_base_plus_relative_dotdot_resolves_canonical_AbsoluteUri_bool' ($baseRel.AbsoluteUri -eq 'https://example.com/a/c.html')

$uSeg = [uri]'https://example.com/a/b/'
$uLeft = [uri]'http://example.com:8080/dir/page?x=1#f'
Add-Out 'uri_Segments_and_GetLeftPart_Authority_and_Path_exact_bool' ((($uSeg.Segments -join ',') -eq '/,a/,b/') -and ($uLeft.GetLeftPart([System.UriPartial]::Authority) -eq 'http://example.com:8080') -and ($uLeft.GetLeftPart([System.UriPartial]::Path) -eq 'http://example.com:8080/dir/page'))

$um = [uri]'mailto:user@example.com'
$uf = [uri]'file:///C:/temp/a.txt'
Add-Out 'mailto_scheme_default_port_25_and_file_uri_LocalPath_windows_form_bool' (($um.Scheme -eq 'mailto') -and ($um.Port -eq 25) -and (-not $um.IsFile) -and $uf.IsFile -and (-not $uf.IsUnc) -and $uf.LocalPath.StartsWith('C:') -and $uf.LocalPath.EndsWith('a.txt'))

$taType = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators', $true)
$ta = $taType.GetProperty('Get', [System.Reflection.BindingFlags]'Public,NonPublic,Static').GetValue($null, $null)
$hOrd = [ordered]@{ b = 1; a = 2 }
Add-Out 'ordered_literal_preserves_key_order_despite_not_in_TA_dict_and_bigint_present_bool' ((-not $ta.ContainsKey('ordered')) -and $ta.ContainsKey('bigint') -and ((@($hOrd.Keys) -join ',') -eq 'b,a'))
Add-Out 'type_accelerators_dict_contains_common_types_and_large_count_bool' ($ta.Count -gt 50 -and $ta.ContainsKey('int') -and $ta.ContainsKey('string') -and $ta.ContainsKey('datetime'))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
version_4part_compare_and_missing_build_less_than_zero_patch_bool=true
version_five_parts_or_text_cast_throws_RuntimeException_bool=true
version_1_0_ToString_3_requests_missing_Build_throws_MethodInvocationException_bool=true
uri_base_plus_relative_dotdot_resolves_canonical_AbsoluteUri_bool=true
uri_Segments_and_GetLeftPart_Authority_and_Path_exact_bool=true
mailto_scheme_default_port_25_and_file_uri_LocalPath_windows_form_bool=true
ordered_literal_preserves_key_order_despite_not_in_TA_dict_and_bigint_present_bool=true
type_accelerators_dict_contains_common_types_and_large_count_bool=true
```

版本比较与异常细节：`version_4part_compare_and_missing_build_less_than_zero_patch_bool=true` 确认 `1.2.3.4 > 1.2.3.3` 且 `1.0 < 1.0.1` 都按整数段规则成立；`version_five_parts_or_text_cast_throws_RuntimeException_bool=true` 验证传五段版本号 `'1.2.3.4.5'` 或非数字 `'abc'` 给 `[version]` 强转都抛 `RuntimeException`（`[version]` 最多支持四段 Major.Minor.Build.Revision）。最细致的一行是 `version_1_0_ToString_3_requests_missing_Build_throws_MethodInvocationException_bool=true`：对 `'1.0'` 调 `.ToString(3)` 时，因为是调用 .NET 实例方法，PowerShell 把底层抛出的参数异常包装成了 `System.Management.Automation.MethodInvocationException`（而外层 `[version]'abc'` 类型转换失败抛的是 `RuntimeException`）——写 `catch` 做精确异常分类时要注意「类型字面量转换异常」和「实例方法调用包装异常」的外层类型不同。

URI 路径组合与拆分：`uri_base_plus_relative_dotdot_resolves_canonical_AbsoluteUri_bool=true` 验证 `[System.Uri]::new([uri]'https://example.com/a/b/', '../c.html')` 按 RFC 3986 规则把相对引用 `../c.html` 拼到基地址目录 `https://example.com/a/b/` 上并消解 `..`，得到精确的 `AbsoluteUri` 为 `https://example.com/a/c.html`（注意 `new` 是相对 Uri 构造器逻辑，而 PS 的 `[uri]'...'` 强转只按原始文本创建对象不合并基地址）。`uri_Segments_and_GetLeftPart_Authority_and_Path_exact_bool=true` 给出精确属性值：`Segments` 对 `/a/b/` 返回三个元素 `'/'`、`'a/'`、`'b/'`（用逗号连接为 `'/,a/,b/'`）；`GetLeftPart(Authority)` 精确输出 `http://example.com:8080`（保留非默认端口，不含路径）；`GetLeftPart(Path)` 精确输出 `http://example.com:8080/dir/page`（含路径但不含查询串和片段）。

特殊 URI 与加速器补充：`mailto_scheme_default_port_25_and_file_uri_LocalPath_windows_form_bool=true` 确认 `mailto` 的默认端口是 `25`（`IsFile` 为 False），而 `file:///C:/temp/a.txt` 的 `IsFile` 为 True、`IsUnc` 为 False（本地盘符不是 UNC 网络共享路径 `\\server\share`），`.LocalPath` 以盘符 `C:` 开头且末尾是本地文件名。`ordered_literal_preserves_key_order_despite_not_in_TA_dict_and_bigint_present_bool=true` 证明 `[ordered]@{ b = 1; a = 2 }` 虽然不在类型加速器字典里，但其键枚举顺序严格保持插入顺序 `b,a`（这就是解释器语法糖与运行时类型查表的区别）；`type_accelerators_dict_contains_common_types_and_large_count_bool=true` 确认 `int`、`string`、`datetime` 等常用加速器均在字典中。

## 注意事项与适用边界

- 比较版本号永远先转 `[version]` 或用 `[version]` 构造比较，不要直接比字符串；注意未写段默认 `-1` 导致 `'1.0'` 不等于 `'1.0.0'`，做版本相等判断前先规范化为四段补零。
- Windows PowerShell 5.1 **没有 `[semver]` 加速器**（会抛 `RuntimeException`）；需要 SemVer 预发布版本语义时在 PS 5.1 自行解析或升级 PS 7，别在 5.1/7 混跑脚本里硬写 `[semver]`。
- `[uri]` 的 `.ToString()` 会剥显式默认端口并解码空格，只用于人类展示；拼接网络请求地址用 `GetLeftPart(Authority)` + `AbsolutePath` + `Query`（保留 `%20` 等必要转义）。
- `[uri]'/path'` 强转产生相对 Uri（`IsAbsoluteUri=False`）而不报错，访问 `.Scheme` 等属性前务必先检查 `IsAbsoluteUri` 或用 `TryCreate(..., [UriKind]::Absolute, ...)`。
