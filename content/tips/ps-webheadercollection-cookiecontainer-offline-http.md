---
title: WebHeader 拼接与 CookieContainer 路径匹配陷阱
slug: ps-webheadercollection-cookiecontainer-offline-http
summary: WebHeaderCollection 计数与拼接有固定规则，Cookie 空 Path 与前缀匹配易踩坑
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-12-29'
publishedAt: '2026-12-29'
tags:
- powershell
- webheadercollection
- cookiecontainer
- dotnet
---

本文在 Windows PowerShell 5.1 与 .NET Framework 下完全离线实测 WebHeaderCollection、Cookie 和 CookieContainer 的头部校验、默认值、路径域名匹配与响应头解析规则。

平时在自动化脚本里维护登录态 Cookie 时，背后依赖的正是 CookieContainer 这套内存容器，而不少人习惯把它当成浏览器或现代网络库的复制品。本篇不发任何网络请求、不做 DNS 解析，也不构造真实请求对象，只在内存里直接调用集合方法与属性，所有预期异常都通过类型全名链辅助函数捕获，绝不读取或打印本地化的异常描述文本。实测最先打破直觉的是 WebHeaderCollection 的存储模型：它更像一张按名称组织的松散键值表，连续对同名头调用 Add 后，索引器读到的是用英文逗号直接拼接且不带空格的字符串，例如 one,two，而不是带空格的列表；同时 Count 属性统计的是不重复头名称的个数，所以加了两条值之后 Count 仍然是 1。想保留原始值的边界必须调用 GetValues 拿字符串数组，尤其是某一条值自身就含逗号时，索引器拼出来的文本根本无法唯一还原原始数组。另一个 PowerShell 5.1 特有的坑是属性存在性判断：部分属性在新版 .NET 文档里有，但在这台运行时的对象上根本没公开，直接点出来得到的是 null 而不是布尔 False，用普通 if 判断会静默走错分支。

Cookie 本身的默认值和校验时机也充满反差。用名称和值两参数构造 Cookie 后，Domain 和 Path 的默认长度都是 0，也就是说 Path 默认是空字符串而不是斜杠，Expires 的 Ticks 为 0 代表会话级 Cookie，Version 默认是整数 0。名称校验在构造器里很严格：含空格、分号、等号，乃至空串和 null 名称都会统一抛 CookieException 链；但值校验却分成了宽进严出两段——构造时给值塞分号、逗号或普通空格全部成功，直到放进 CookieContainer 才暴露差异。含分号或逗号的值在 Add 入罐阶段才抛 CookieException，含普通空格的值虽然顺利入罐，生成的请求头却是裸空格不加双引号的文本。此外 WebHeaderCollection 对安全边界的拦截非常明确：头名含空格、冒号、为空或为 null 全部返回完全相同的 ArgumentException 链，值里无论是标准回车换行、单独换行还是单独回车也全部以同一异常链拒绝，而制表符 TAB 在值内部实测却是允许的。

最让开发者困惑的「存进去却取不出来」现象，根源在默认 Path 与路径匹配算法。用带 URI 的两参数 Add 塞入一个 Path 留空的 Cookie 后，原 Cookie 对象上的 Path 和 Domain 长度读出来仍是 0（容器不会把推导结果写回原对象），但容器内部按请求 URI 的完整路径作为前缀建立索引。实测基准路径为 /app/page 时，四个探测路径的命中计数是 0,0,1,1，根路径和同目录父路径都拿不到，只有完整路径自身与更深子路径命中。更进一步，这台 .NET Framework 容器的 Path 匹配实测是纯字符串前缀且区分大小写：显式 Path 为 /app 时连 /app2 和 /application 都命中，而大写 /APP 不命中；通过 SetCookies 响应头省略 Path 属性时，存进去的 Path 也不是目录 /app，而是完整页面路径。域名规则同样与部分人的 RFC 印象不同：显式写不带前导点的 Domain 也匹配多级子域，同时严格按 DNS 标签边界匹配而不会匹配伪装后缀域名；留空 Domain 则只绑定精确主机且忽略端口。掌握这些实测矩阵后，你就能解释手工塞 Cookie 失败、子域串号疑虑与过期覆盖清理等常见现象。

## 操作与核心参数

下面这段核心代码在 Windows PowerShell 5.1 下离线运行，不发出任何网络请求，先复制源码中纯 ASCII 的异常链辅助函数，用 [char]13 与 [char]10 构造回车换行测试值，保证外层标准错误始终干净。第一段对 WebHeaderCollection 连加两条 X-Trace 值，打印索引器文本、Count 数值和 GetValues 数组长度三项，对照 1 个名称对应 2 个原始值的差异；随后加入含 CRLF 的值并打印完整类型链，验证 MethodInvocationException 包装 ArgumentException 的结构。第二段比较默认空 Path 与显式 Path 为斜杠时同一 Cookie 在四个探测 URL 上的命中计数：默认路径打印 0,0,1,1，显式根路径后打印全 1，而原默认 Cookie 的 Path 长度打印仍为 0。

最后两段用 Secure Cookie 对比 http 与 https 两种 URI scheme 下的 GetCookies 数量（明文 http 为 0、https 为 1），并用 PSObject.Properties.Name 检查 HasExpired 属性是否存在，打印 False 提醒跨运行时搬用属性前先做存在性检查。脚本在系统临时目录下新建独立 GUID 子目录并在 finally 中清理，不往当前工作目录写任何文件；全程所有 Add、New-Item 与方法调用返回值都用变量接住或赋给 null，只有 [Console]::Out.WriteLine 输出固定 ASCII 行，因此多次运行的输出逐字节一致且没有任何中文本地化文本混入。

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
$td = Join-Path ([IO.Path]::GetTempPath()) ('dt_pscore_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $td -Force
$lf = [string][char]10
[Console]::Out.NewLine = $lf
$crlf = [string][char]13 + $lf
try {
  $whc = [System.Net.WebHeaderCollection]::new()
  $null = $whc.Add('X-Trace', 'one')
  $null = $whc.Add('X-Trace', 'two')
  [Console]::Out.WriteLine('whc_indexer=' + $whc['X-Trace'] + ' count=' + $whc.Count + ' vals=' + $whc.GetValues('X-Trace').Count)
  $badChain = Get-ExcChain { $whc.Add('X-Bad', ('a' + $crlf + 'b')) }
  [Console]::Out.WriteLine('crlf_chain=' + $badChain)
  $ck = [System.Net.Cookie]::new('k', 'v')
  $cc1 = [System.Net.CookieContainer]::new()
  $null = Get-ExcChain { $cc1.Add([uri]'https://example.com/app/page', $ck) }
  $u1 = @('https://example.com/', 'https://example.com/app', 'https://example.com/app/page', 'https://example.com/app/page/deep')
  $m1 = @()
  foreach ($u in $u1) { $m1 += [string]$cc1.GetCookies([uri]$u).Count }
  [Console]::Out.WriteLine('default_path_len=' + $ck.Path.Length + ' counts=' + ($m1 -join ','))
  $cc2 = [System.Net.CookieContainer]::new()
  $ck2 = [System.Net.Cookie]::new('k', 'v')
  $ck2.Path = '/'
  $null = Get-ExcChain { $cc2.Add([uri]'https://example.com/app/page', $ck2) }
  $m2 = @()
  foreach ($u in $u1) { $m2 += [string]$cc2.GetCookies([uri]$u).Count }
  [Console]::Out.WriteLine('slash_path_counts=' + ($m2 -join ','))
  $ck3 = [System.Net.Cookie]::new('s', '1')
  $ck3.Path = '/'
  $ck3.Domain = 'example.com'
  $ck3.Secure = $true
  $cc3 = [System.Net.CookieContainer]::new()
  $cc3.Add($ck3)
  [Console]::Out.WriteLine('secure_http=' + $cc3.GetCookies([uri]'http://example.com/').Count + ' https=' + $cc3.GetCookies([uri]'https://example.com/').Count)
  [Console]::Out.WriteLine('has_HasExpired_prop=' + [string](@($ck.PSObject.Properties.Name) -contains 'HasExpired'))
} finally {
  if (Test-Path -LiteralPath $td) { Remove-Item -LiteralPath $td -Recurse -Force -ErrorAction SilentlyContinue }
}
```

| 参数 / 成员 / 方法 | 默认值与作用 | 实测行为与边界 |
|---|---|---|
| WebHeaderCollection.Add 与索引器 | Add 追加同名值；索引器读取返回英文逗号无空格拼接字符串，赋值则整体覆盖全部值 | 两条值时 Count 仍为名称数 1；GetValues 返回 string[] 保留原值边界；头名与读取大小写均不敏感 |
| GetValues 与 Remove、Set | GetValues 取某名称的全部原始值数组；Remove 删除该名称；Set 为无返回值的整体替换方法 | 头不存在时 GetValues 与 Get 都返回 null 而非空数组；Set 在名称不存在时直接新增该名称 |
| WebHeaderCollection 属性与 ToString | 公开 Count、Keys、AllKeys、IsSynchronized 等属性，没有 IsReadOnly 公开属性 | ToString 以 CRLF 结尾按行输出名称冒号空格值；Content-Type 与 Host 直接加进裸集合均不报错 |
| Cookie 默认属性与 PS 5.1 缺失属性 | 默认 Domain 与 Path 为空串，Expires.Ticks 为 0，Version 为 0，Secure 与 HttpOnly 均为 False | 本运行时无 HasExpired 与 SameSite 公开属性，直接读得到 null；判断过期须比较 Expires 时间 |
| Cookie 构造与 Add 分阶段校验 | 构造器严格校验名称但宽容接收特殊字符值；CookieContainer.Add 才校验值的可入罐性 | 分号与逗号值在 Add 时才抛 CookieException；空格值入罐成功且请求头不加引号原样输出 |
| CookieContainer.Add 两种重载 | Add(cookie) 要求预设 Domain 与 Path；Add(uri, cookie) 借助基准 URI 推导并校验匹配关系 | 默认空 Path 不在原对象回写，内部按完整请求路径建前缀索引；Path 声明超出 URI 路径直接拒绝 |
| SetCookies 与 GetCookieHeader | SetCookies 解析响应侧 Set-Cookie 语法入罐；GetCookieHeader 生成请求侧 Cookie 头字符串 | 方向不可混用；无等号片段当空值标志 Cookie 收下，空名或非法 Expires 抛三层 CookieException 链 |

## 离线预检第三方 Cookie 与自定义头规则

假设你负责一套接口联调工具，需要从抓包日志或外部配置导入一批响应 Set-Cookie 文本和自定义请求头，在本地预检它们会不会污染后续会话，并且不依赖任何真实服务器或网络环境。团队里有人直接把文本塞进容器后只看是否抛异常，有人用索引器把多个同名头拼起来按带空格逗号切分，还有人习惯写 if 加 Cookie.HasExpired 判断过期。这些做法在 Windows PowerShell 5.1 上都会出问题。按本篇 basic 脚本的离线预检流程，第一步先建立独立的 WebHeaderCollection 实例检查结构：同名头重复 Add 后用索引器只能拿到逗号无空格拼接文本，要精确保留值数组必须调 GetValues；遇到名称缺失时 GetValues 返回 null，写代码应先判 null 或用安全数组包装再读 Count。随后做安全负例测试：把头名含空格、冒号、空串和 null 的样本，以及值里混有 CRLF、裸 LF、裸 CR 的样本逐条丢进辅助函数捕获异常链，确认它们全部被 ArgumentException 拒绝且集合原有 Count 不受影响。

第二步预检 Cookie 值与 Path 默认值。先用默认两参数构造检查属性：确认 Domain 与 Path 长度都是 0、Expires.Ticks 为 0、Version 为 0，并用 PSObject.Properties.Name 明确验证 HasExpired 与 SameSite 不存在。接着把含分号、逗号、空格与普通对照值的四组样本分别放进全新容器（每个样本独立容器避免同名覆盖干扰），观察构造成功但入罐失败的迟到异常：分号与逗号都在 Add 阶段抛 CookieException，空格值成功但请求头里是不加引号的空格。对于 Path，分别跑四种策略矩阵：不设 Path 用两参数 Add、显式 Path 为斜杠、显式 Domain 加 Path 后用单参数 Add、显式 Path 为子目录路径；再用四个不同深度 URL 的 GetCookies Count 拼成逗号串比对。这样一旦业务方反馈「塞了 Cookie 但请求头为空」，你一眼就能判断是默认 Path 被绑成了完整页面路径，还是 Path 声明与传入 URI 不匹配被直接拒绝。

第三步验证域名作用域、安全标志与过期淘汰。把 Domain 写法和点前缀两种形式加进同一容器，分别查询根域、一级子域、多级子域和形似后缀的伪装域名，确认前者带子域宽松匹配、伪装后缀完全落空；再单独用留空 Domain 配合斜杠 Path 验证精确主机绑定与端口忽略。给 Secure Cookie 分别查询 http 与 https 两种 URI，确认明文 scheme 数量为 0；把 Expires 固定设为 2000 年的 Cookie 调 Add，确认不抛错但 Count 立刻为 0，然后再放入正常 Cookie 验证请求头里只剩有效项。第四步检查响应头解析方向与畸形容错：用 SetCookies 连续导入带 Path 属性的响应串，核对 Count 和属性值，再观察无等号片段被当成空值标志 Cookie 静默收下导致 Count 增加的行为，最后确认空名称会抛三层 CookieException 且容器计数不变。整套预检完全离线、可重复、不读本地化错误消息，适合直接嵌入 CI 规则或配置发布前检查。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
function Run-Val([scriptblock]$Action) {
  try { $v = & $Action; if ($null -eq $v) { return 'NULL' } else { return [string]$v } } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return 'ERR:' + ($names -join '>')
  }
}
function Get-CkNames($col) {
  $arr = @()
  foreach ($x in $col) { $arr += $x.Name }
  return (($arr | Sort-Object) -join ',')
}
function Get-PathCounts($container, $paths) {
  $res = @()
  foreach ($p in $paths) {
    $u = 'https://example.com' + $p
    $res += [string]($container.GetCookies([uri]$u).Count)
  }
  return ($res -join ',')
}

$script:diag = ''
$cr = [string][char]13
$lf = [string][char]10
$crlf = $cr + $lf
$argChain = 'System.Management.Automation.MethodInvocationException>System.ArgumentException'
$ckChain = 'System.Management.Automation.MethodInvocationException>System.Net.CookieException'
$req4 = @('/', '/app', '/app/page', '/app/page/deep')

function Test-WhcCountValuesAndCase {
  try {
    $whc = [System.Net.WebHeaderCollection]::new()
    $p0 = @($whc.PSObject.Properties.Name)
    $initOk = ($whc.Count -eq 0) -and (-not ($p0 -contains 'IsReadOnly')) -and ($p0 -contains 'Keys') -and ($p0 -contains 'AllKeys')
    $null = $whc.Add('X-Trace', 'one')
    $null = $whc.Add('X-Trace', 'two')
    $vals = $whc.GetValues('X-Trace')
    $vType = $vals.GetType().FullName
    $ok = $initOk -and ($whc['X-Trace'] -eq 'one,two') -and ($vals -join ';') -eq 'one;two' -and ($vals.Count -eq 2) `
      -and ($whc.Count -eq 1) -and ($vType -eq 'System.String[]') -and ($whc['x-trace'] -eq 'one,two') `
      -and ($whc.Get('X-TRACE') -eq 'one,two') -and ($whc.GetKey(0) -eq 'X-Trace') -and ($whc.IsSynchronized -eq $false)
    return [bool]$ok
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-WhcIndexerSetRemoveAndComma {
  try {
    $whc = [System.Net.WebHeaderCollection]::new()
    $null = $whc.Add('X-Trace', 'one')
    $null = $whc.Add('X-Trace', 'two')
    $whc['X-Trace'] = 'replaced'
    $v1 = $whc.GetValues('X-Trace')
    $repOk = ($v1.Count -eq 1) -and (($v1 -join ';') -eq 'replaced') -and ($whc.Count -eq 1)
    $excSet = Get-ExcChain { $whc.Set('X-Trace', 'via_set') }
    $v2 = $whc.GetValues('X-Trace')
    $setOk = ($excSet -eq 'NO_ERR') -and ($v2.Count -eq 1) -and (($v2 -join ';') -eq 'via_set')
    $null = $whc.Add('X-Comma', 'a,b')
    $null = $whc.Add('X-Comma', 'c')
    $vc = $whc.GetValues('X-Comma')
    $commaOk = ($whc['X-Comma'] -eq 'a,b,c') -and ($vc.Count -eq 2) -and (($vc -join ';') -eq 'a,b;c') -and ($whc.Count -eq 2)
    $whc.Remove('X-Trace')
    $remOk = ($null -eq $whc['X-Trace']) -and ($null -eq $whc.Get('X-Trace')) -and ($null -eq $whc.GetValues('Missing-H')) -and ($whc.Count -eq 1)
    $whc.Clear()
    $clrOk = ($whc.Count -eq 0) -and ($whc.HasKeys() -eq $false)
    return [bool]($repOk -and $setOk -and $commaOk -and $remOk -and $clrOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-WhcToStringTrimAndTab {
  try {
    $whc2 = [System.Net.WebHeaderCollection]::new()
    $null = $whc2.Add('Content-Type', 'text/plain')
    $null = $whc2.Add('Host', 'example.com')
    $null = $whc2.Add('X-Custom', 'abc')
    $tostr = $whc2.ToString()
    $linesArr = @($tostr.TrimEnd($cr, $lf) -split [regex]::Escape($crlf))
    $tsOk = ($whc2.Count -eq 3) -and $tostr.EndsWith($crlf) -and ($linesArr.Count -eq 3) `
      -and ($linesArr[0] -eq 'Content-Type: text/plain') -and ($linesArr -contains 'Host: example.com') -and ($linesArr -contains 'X-Custom: abc')
    $tab = [string][char]9
    $padChain = Get-ExcChain { $whc2.Add('X-Pad', '  padded  ') }
    $tabChain = Get-ExcChain { $whc2.Add('X-Tab', ('a' + $tab + 'b')) }
    $padVal = $whc2['X-Pad']
    $tabVal = $whc2.GetValues('X-Tab')[0]
    $extraOk = ($padChain -eq 'NO_ERR') -and ($tabChain -eq 'NO_ERR') -and ($padVal.Length -eq 6) -and ($padVal -eq 'padded') `
      -and ($tabVal.Length -eq 3) -and ($tabVal.IndexOf($tab) -eq 1)
    return [bool]($tsOk -and $extraOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-WhcBadNamesSameChain {
  try {
    $w = [System.Net.WebHeaderCollection]::new()
    $null = $w.Add('X-Keep', '1')
    $before = $w.Count
    $res = @()
    foreach ($bn in @('Bad Header Name', 'X-Bad:Name', '', $null)) {
      $res += (Get-ExcChain { $w.Add($bn, 'v') })
    }
    $uniq = @($res | Sort-Object -Unique)
    return [bool]($uniq.Count -eq 1 -and $uniq[0] -eq $argChain -and $w.Count -eq $before -and $w['X-Keep'] -eq '1')
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-WhcNewlineValuesAllRejected {
  try {
    $w = [System.Net.WebHeaderCollection]::new()
    $null = $w.Add('X-Keep', '1')
    $before = $w.Count
    $valsBad = @(('a' + $crlf + 'b'), ('a' + $lf + 'b'), ('a' + $cr + 'b'))
    $res = @()
    foreach ($bv in $valsBad) {
      $res += (Get-ExcChain { $w.Add('X-Test', $bv) })
    }
    $uniq = @($res | Sort-Object -Unique)
    $good = Get-ExcChain { $w.Add('X-Good', 'plain-text_value.123') }
    return [bool]($uniq.Count -eq 1 -and $uniq[0] -eq $argChain -and $w.Count -eq ($before + 1) -and $good -eq 'NO_ERR' -and $w['X-Good'] -eq 'plain-text_value.123')
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookieDefaultsAndMissingProps {
  try {
    $ck = [System.Net.Cookie]::new('c1', 'v1')
    $p = @($ck.PSObject.Properties.Name)
    $defaultsOk = ($ck.Name -eq 'c1') -and ($ck.Value -eq 'v1') -and ($ck.Domain.Length -eq 0) -and ($ck.Path.Length -eq 0) `
      -and ($ck.Expires.Ticks -eq 0) -and (-not $ck.Secure) -and (-not $ck.HttpOnly) -and (-not $ck.Discard) `
      -and ($ck.Comment.Length -eq 0) -and ($ck.Version -eq 0)
    $propsOk = (-not ($p -contains 'HasExpired')) -and (-not ($p -contains 'SameSite')) -and ($null -eq $ck.HasExpired)
    $ckOld = [System.Net.Cookie]::new('old', 'x')
    $ckOld.Expires = [DateTime]::new(2000, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $pastFixed = $ckOld.Expires -lt [DateTime]::new(2001, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $ifFlagWouldMislead = (-not [bool]$ckOld.HasExpired)
    return [bool]($defaultsOk -and $propsOk -and $pastFixed -and $ifFlagWouldMislead)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookieNameExcAndCtorLenient {
  try {
    $res = @()
    foreach ($bn in @('bad name', 'a;b', 'a=b', '', $null)) {
      $res += (Get-ExcChain { $null = [System.Net.Cookie]::new($bn, 'v') })
    }
    $uniq = @($res | Sort-Object -Unique)
    $c1 = Get-ExcChain { $null = [System.Net.Cookie]::new('k', 'a;b') }
    $c2 = Get-ExcChain { $null = [System.Net.Cookie]::new('k', 'a,b') }
    $c3 = Get-ExcChain { $null = [System.Net.Cookie]::new('k', 'a b') }
    return [bool]($uniq.Count -eq 1 -and $uniq[0] -eq $ckChain -and $c1 -eq 'NO_ERR' -and $c2 -eq 'NO_ERR' -and $c3 -eq 'NO_ERR')
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookieAddGateAndContainerDefaults {
  try {
    $cc0 = [System.Net.CookieContainer]::new()
    $defOk = ($cc0.Count -eq 0) -and ($cc0.Capacity -eq 300) -and ($cc0.MaxCookieSize -eq 4096)
    $chains = @()
    $spaceHdr = ''
    $plainHdr = ''
    foreach ($vv in @('a;b', 'a,b', 'a b', 'plain')) {
      $cc = [System.Net.CookieContainer]::new()
      $cv = [System.Net.Cookie]::new('vk', $vv)
      $cv.Path = '/'
      $cv.Domain = 'example.com'
      $addE = Get-ExcChain { $cc.Add($cv) }
      $chains += $addE
      if ($vv -eq 'a b') { $spaceHdr = Run-Val { $cc.GetCookieHeader([uri]'https://example.com/') } }
      if ($vv -eq 'plain') { $plainHdr = Run-Val { $cc.GetCookieHeader([uri]'https://example.com/') } }
    }
    $ok = $defOk -and ($chains[0] -eq $ckChain) -and ($chains[1] -eq $ckChain) `
      -and ($chains[2] -eq 'NO_ERR') -and ($chains[3] -eq 'NO_ERR') -and ($spaceHdr -eq 'vk=a b') -and ($plainHdr -eq 'vk=plain')
    return [bool]$ok
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookiePathMatrixAndContainment {
  try {
    $sc1 = [System.Net.CookieContainer]::new()
    $c1 = [System.Net.Cookie]::new('k1', 'v')
    $e1 = Get-ExcChain { $sc1.Add([uri]'https://example.com/app/page', $c1) }
    $m1 = Get-PathCounts $sc1 $req4
    $s1Ok = ($e1 -eq 'NO_ERR') -and ($c1.Domain.Length -eq 0) -and ($c1.Path.Length -eq 0) -and ($sc1.Count -eq 1) -and ($m1 -eq '0,0,1,1')

    $sc2 = [System.Net.CookieContainer]::new()
    $c2 = [System.Net.Cookie]::new('k1', 'v')
    $c2.Path = '/'
    $e2 = Get-ExcChain { $sc2.Add([uri]'https://example.com/app/page', $c2) }
    $m2 = Get-PathCounts $sc2 $req4
    $s2Ok = ($e2 -eq 'NO_ERR') -and ($c2.Path -eq '/') -and ($sc2.Count -eq 1) -and ($m2 -eq '1,1,1,1')

    $sc3 = [System.Net.CookieContainer]::new()
    $c3 = [System.Net.Cookie]::new('k1', 'v')
    $c3.Path = '/'; $c3.Domain = 'example.com'
    $e3 = Get-ExcChain { $sc3.Add($c3) }
    $m3 = Get-PathCounts $sc3 $req4
    $s3Ok = ($e3 -eq 'NO_ERR') -and ($sc3.Count -eq 1) -and ($m3 -eq '1,1,1,1')

    $sc4 = [System.Net.CookieContainer]::new()
    $c4 = [System.Net.Cookie]::new('k1', 'v')
    $c4.Path = '/app'
    $e4 = Get-ExcChain { $sc4.Add([uri]'https://example.com/app/page', $c4) }
    $m4 = Get-PathCounts $sc4 $req4
    $s4Ok = ($e4 -eq 'NO_ERR') -and ($c4.Path -eq '/app') -and ($m4 -eq '0,1,1,1')

    $ccRej = [System.Net.CookieContainer]::new()
    $cRej = [System.Net.Cookie]::new('pk', 'pv')
    $cRej.Path = '/app'; $cRej.Domain = 'example.com'
    $eRej = Get-ExcChain { $ccRej.Add([uri]'https://example.com/', $cRej) }
    $rejOk = ($eRej -eq $ckChain) -and ($ccRej.Count -eq 0)
    return [bool]($s1Ok -and $s2Ok -and $s3Ok -and $s4Ok -and $rejOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookieDomainSecureExpiryHeader {
  try {
    $ccD = [System.Net.CookieContainer]::new()
    $cNoDot = [System.Net.Cookie]::new('nodot', '1'); $cNoDot.Domain = 'example.com'; $cNoDot.Path = '/'
    $cDot = [System.Net.Cookie]::new('dot', '2'); $cDot.Domain = '.example.com'; $cDot.Path = '/'
    $ccD.Add($cNoDot); $ccD.Add($cDot)
    $dRoot = Get-CkNames ($ccD.GetCookies([uri]'https://example.com/'))
    $dSub = Get-CkNames ($ccD.GetCookies([uri]'https://sub.example.com/'))
    $dDeep = Get-CkNames ($ccD.GetCookies([uri]'https://a.b.example.com/'))
    $dEvil = Get-CkNames ($ccD.GetCookies([uri]'https://example.com.evil.test/'))
    $domOk = ($dRoot -eq 'dot,nodot') -and ($dSub -eq 'dot,nodot') -and ($dDeep -eq 'dot,nodot') -and ($dEvil -eq '')

    $ccH = [System.Net.CookieContainer]::new()
    $ch = [System.Net.Cookie]::new('h', '1'); $ch.Path = '/'
    $null = Get-ExcChain { $ccH.Add([uri]'https://example.com/app', $ch) }
    $hostOnlyOk = ($ccH.GetCookies([uri]'https://example.com/').Count -eq 1) -and ($ccH.GetCookies([uri]'https://sub.example.com/').Count -eq 0) `
      -and ($ccH.GetCookies([uri]'https://example.com:8443/').Count -eq 1)

    $ccS = [System.Net.CookieContainer]::new()
    $cs = [System.Net.Cookie]::new('sec', '1'); $cs.Secure = $true; $cs.Path = '/'; $cs.Domain = 'example.com'
    $ccS.Add($cs)
    $secOk = ($ccS.GetCookies([uri]'http://example.com/').Count -eq 0) -and ($ccS.GetCookies([uri]'https://example.com/').Count -eq 1)

    $ccE = [System.Net.CookieContainer]::new()
    $cOld = [System.Net.Cookie]::new('old', 'x'); $cOld.Path = '/'; $cOld.Domain = 'example.com'
    $cOld.Expires = [DateTime]::new(2000, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $addOld = Get-ExcChain { $ccE.Add($cOld) }
    $cntOld = $ccE.Count
    $cFresh = [System.Net.Cookie]::new('fresh', 'y'); $cFresh.Path = '/'; $cFresh.Domain = 'example.com'
    $ccE.Add($cFresh)
    $hdrFresh = $ccE.GetCookieHeader([uri]'https://example.com/')
    $expOk = ($addOld -eq 'NO_ERR') -and ($cntOld -eq 0) -and ($hdrFresh -eq 'fresh=y')

    $ccFmt = [System.Net.CookieContainer]::new()
    $ca = [System.Net.Cookie]::new('alpha', '10'); $ca.Path = '/'; $ca.Domain = 'example.com'
    $cb = [System.Net.Cookie]::new('beta', '20'); $cb.Path = '/'; $cb.Domain = 'example.com'
    $ccFmt.Add($ca); $ccFmt.Add($cb)
    $fmtOk = ($ccFmt.GetCookieHeader([uri]'https://example.com/') -eq 'alpha=10; beta=20') -and ($ccFmt.GetCookies([uri]'https://sub.example.com/').Count -eq 2)
    return [bool]($domOk -and $hostOnlyOk -and $secOk -and $expOk -and $fmtOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

$keys = @(
  'whc_count_values_and_case',
  'whc_indexer_set_remove_and_comma',
  'whc_tostring_trim_and_tab',
  'whc_bad_names_same_chain',
  'whc_newline_values_all_rejected',
  'cookie_defaults_and_missing_props',
  'cookie_name_exc_and_ctor_lenient',
  'cookie_add_gate_and_container_defaults',
  'cookie_path_matrix_and_containment',
  'cookie_domain_secure_expiry_header'
)
$fns = @(
  'Test-WhcCountValuesAndCase',
  'Test-WhcIndexerSetRemoveAndComma',
  'Test-WhcToStringTrimAndTab',
  'Test-WhcBadNamesSameChain',
  'Test-WhcNewlineValuesAllRejected',
  'Test-CookieDefaultsAndMissingProps',
  'Test-CookieNameExcAndCtorLenient',
  'Test-CookieAddGateAndContainerDefaults',
  'Test-CookiePathMatrixAndContainment',
  'Test-CookieDomainSecureExpiryHeader'
)
$vals = @()
for ($i = 0; $i -lt $fns.Count; $i++) {
  $r = @(& $fns[$i])
  if ($r.Count -eq 1 -and $r[0] -is [bool]) { $vals += $r[0] } else { $vals += $false }
}
$allOk = ($vals.Count -eq 10) -and (@($vals | Where-Object { $_ -eq $true }).Count -eq 10)
if (-not $allOk) {
  for ($i = 0; $i -lt $vals.Count; $i++) {
    if ($vals[$i] -ne $true) { [Console]::Error.Write('FAIL ' + $keys[$i] + ' diag=' + $script:diag + $lf) }
  }
  exit 1
}
$outLines = @()
for ($i = 0; $i -lt $keys.Count; $i++) { $outLines += ($keys[$i] + '=true') }
[Console]::Out.Write(($outLines -join $lf) + $lf)
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
whc_count_values_and_case=true
whc_indexer_set_remove_and_comma=true
whc_tostring_trim_and_tab=true
whc_bad_names_same_chain=true
whc_newline_values_all_rejected=true
cookie_defaults_and_missing_props=true
cookie_name_exc_and_ctor_lenient=true
cookie_add_gate_and_container_defaults=true
cookie_path_matrix_and_containment=true
cookie_domain_secure_expiry_header=true
```

![WebHeader 拼接与 CookieContainer 路径匹配陷阱 终端实测输出截图](/images/ps-webheadercollection-cookiecontainer-offline-http-output.png)

先看头集合结构：`whc_count_values_and_case=true` 验证初始 Count 0、无 IsReadOnly 属性而有 Keys 与 AllKeys，连续 Add one 与 two 后索引器为 one,two（无空格逗号）、GetValues 是长度 2 的 System.String[]、Count 仍为 1，小写索引器与大写 Get 方法结果一致。`whc_indexer_set_remove_and_comma=true` 进一步验证索引器赋值覆盖为单值、Set 替换成功且 Run-Val 返回 NULL 表示 void；值 a,b 再追加 c 时索引器拼成 a,b,c 而 GetValues 长度仍为 2（证明含逗号单值与多值在索引器里无法区分），Remove 后索引器与 Get 和缺失 GetValues 全为 null，Clear 后 Count 0 且 HasKeys 为假。`whc_tostring_trim_and_tab=true` 显示裸集合成功接收 Content-Type 与 Host 共 3 个头，ToString 以 CRLF 结尾并拆成 3 行、首行精确为 Content-Type: text/plain；两端空格值被修剪成 6 字符的 padded，而值内单个制表符 TAB 被接受。

头集合安全边界两条：`whc_bad_names_same_chain=true` 把含空格、含冒号、空串与 null 四种头名全部归一到同一个异常链，唯一链数量为 1 且原集合 Count 不变，说明连 null 头名也是 ArgumentException 而非空引用参数异常。`whc_newline_values_all_rejected=true` 对 CRLF、裸 LF、裸 CR 三种换行值测得完全相同的 ArgumentException 链且集合不增项，正常值 plain-text_value.123 则返回 NO_ERR。这里外层 System.Management.Automation.MethodInvocationException 是 PowerShell 调用 .NET 方法时的包装层，判断底层拒绝原因要看 InnerException 链末尾的 ArgumentException。

Cookie 默认值与入罐校验三条：`cookie_defaults_and_missing_props=true` 确认默认 Path 与 Domain 长度均为 0、Expires.Ticks 为 0、Version 为 0，且 HasExpired 与 SameSite 属性不存在；把 Expires 设为 2000 年的旧 Cookie 比较固定时间早已过期，但 HasExpired 读出来仍是 null、转布尔为 False。`cookie_name_exc_and_ctor_lenient=true` 验证五种坏名称全部返回同一条 CookieException 链，而分号、逗号、空格三种值在构造阶段全部 NO_ERR。`cookie_add_gate_and_container_defaults=true` 证明默认容器 Count 0、Capacity 300、MaxCookieSize 4096，独立容器中分号值与逗号值在 Add 时抛 CookieException 链，空格值入罐成功生成带裸空格的请求头文本，普通值对照也正常输出对应头文本。

最后两条是容器匹配核心：`cookie_path_matrix_and_containment=true` 验证默认空 Path 经两参数 Add 后原对象 Domain 与 Path 长度仍为 0、容器 Count 为 1 但四路径计数是 0,0,1,1；显式根 Path 或显式 Domain 加根 Path 单参 Add 都得 1,1,1,1；Path 为 /app 时得 0,1,1,1；声明 Path 与基准 URI 路径不匹配时抛 CookieException 且容器保持 0 条。`cookie_domain_secure_expiry_header=true` 把四组域与协议测试合并：带点与不带点 Domain 在根、子域、多级子域都命中两个名称而伪装后缀域返回空串；留空 Domain 精确主机绑定根为 1 子域为 0 带端口 URI 为 1。同条里还验证了 Secure 在 http 下 0 https 下 1、2000 年过期 Cookie 入罐 NO_ERR 但 Count 立即为 0 随后正常 Cookie 请求头干净，以及两个 Cookie 的请求头拼接用分号加空格且同名域下子域计数为 2。

## 常见报错与排查对照

下面汇总离线实验中最容易遇到的异常类型链、静默匹配失败现象和配置误区，覆盖属性缺失、同名头拼接歧义、入罐迟到校验、默认路径推导与畸形响应头解析等典型问题，按现象即可快速定位原因和处理办法，全程不必抓包或联网。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Cookie.HasExpired 判断永远为假 | PS 5.1 的 Cookie 无此公开属性，直接读取返回 null 而非布尔 False | 改用 PSObject.Properties 先查属性存在，再用 Expires 与基准时间比较 |
| 同名头拼接串按带空格逗号切分失败 | 索引器用无空格英文逗号连接多个值，原值含逗号时无法区分边界 | 改用 GetValues 获取字符串数组，不存在时先判 null 再处理长度 |
| Cookie 构造成功但 Add 抛 CookieException | 构造器对值较宽容，分号或逗号值在容器入罐校验阶段才被拒绝 | 构造 Cookie 前先做百分号编码或 base64url 编码，消除裸分号逗号与空格 |
| Add(uri, cookie) 后部分路径拿不到 Cookie | Path 留空时容器按完整请求路径作前缀索引，不自动取目录也不回写属性 | 显式给 Cookie 设置 Path 为斜杠或目标目录，不要依赖默认空 Path |
| SetCookies 报三层 CookieException 链 | 名称留空或以等号开头，或 Expires 属性不是可解析日期文本 | 入罐前预校验名称非空与结构，异常时检查 Count 确认条目未写入 |
| 省略等号的 Set-Cookie 文本未报错且 Count 增加 | 解析器兼容无值标志 Cookie，把整段文本当名称、值设为空字符串 | 外部导入前先用格式规则过滤畸形行，并核对导入前后数量变化 |
| Cookie 在 http 请求中匹配数量为 0 | Cookie 设置了 Secure 标志，容器仅在 https scheme 下返回该 Cookie | 确认访问协议应为 https；离线排查可读取 Secure 属性确认配置意图 |

## 路径前缀匹配、过期墓碑与解析器边界深挖

进阶脚本继续离线深挖十个更细的运行时契约，全部用精确计数矩阵、异常类型链和布尔比较做断言，不打印任何异常消息或文化相关字符串。前半部分补充 WebHeaderCollection 的键枚举与覆盖细节：Keys 与 AllKeys 在不重复名称下的计数、GetKey 按索引取名称、Clear 后状态重置，以及 Set 方法 void 返回、对不存在名称的 Set 与索引器赋值新增行为。随后用七路径矩阵验证 Cookie Path 的真实匹配算法——它是区分大小写的纯字符串前缀匹配，而不是按斜杠分段边界的匹配，这一点对安全隔离和业务路由都有直接影响。

后半部分聚焦 Cookie 生命周期与 SetCookies 解析器边界：大写 Domain 的大小写不敏感与端口忽略、域名不匹配 URI 时的拒绝入罐、同名覆盖写入与过期 Cookie 的墓碑删除效果、按路径长度优先的请求头排序以及按域容量上限淘汰最旧条目。接着检查 SetCookies 省略 Path 时实际写入的 Path 值、带引号值的保留方式与属性解析，以及 Max-Age 秒数换算成未来绝对 Expires 的行为。最后对照三类畸形响应头文本：无等号标志片段、空名称片段和非法 Expires 日期，验证它们分别是静默收下还是原子拒绝，并整理出一张跨三种对象的 PS 5.1 属性存在性总矩阵。

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
function Run-Val([scriptblock]$Action) {
  try { $v = & $Action; if ($null -eq $v) { return 'NULL' } else { return [string]$v } } catch {
    $names = @()
    $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return 'ERR:' + ($names -join '>')
  }
}
function Get-CkNames($col) {
  $arr = @()
  foreach ($x in $col) { $arr += $x.Name }
  return (($arr | Sort-Object) -join ',')
}
function Get-CkCounts($container, $urls) {
  $res = @()
  foreach ($u in $urls) { $res += [string]($container.GetCookies([uri]$u).Count) }
  return ($res -join ',')
}
function Get-PropMarker($Obj, $Name) {
  if (@($Obj.PSObject.Properties.Name) -contains $Name) {
    $val = $Obj.$Name
    if ($null -eq $val) { return 'IS_NULL' } else { return 'VAL:' + [string]$val.Length }
  }
  return 'ABSENT'
}

$script:diag = ''
$lf = [string][char]10
$ckChain = 'System.Management.Automation.MethodInvocationException>System.Net.CookieException'
$ckChain3 = 'System.Management.Automation.MethodInvocationException>System.Net.CookieException>System.Net.CookieException'

function Test-WhcKeysAllKeysAndClear {
  try {
    $w = [System.Net.WebHeaderCollection]::new()
    $null = $w.Add('X-A', '1')
    $null = $w.Add('X-A', '2')
    $null = $w.Add('X-B', '3')
    $keysArr = @($w.Keys)
    $allKeysArr = @($w.AllKeys)
    $vb = $w.GetValues('X-B')
    $preOk = ($keysArr.Count -eq 2) -and ($allKeysArr.Count -eq 2) -and ($w.GetKey(0) -eq 'X-A') -and ($w.GetKey(1) -eq 'X-B') `
      -and ($vb.GetType().FullName -eq 'System.String[]') -and (($vb -join ';') -eq '3') -and ($w.IsSynchronized -eq $false) -and ($w.HasKeys() -eq $true)
    $w.Clear()
    $postOk = ($w.Count -eq 0) -and ($w.HasKeys() -eq $false) -and ($null -eq $w.GetValues('X-A')) -and ($null -eq $w['X-B'])
    return [bool]($preOk -and $postOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-WhcSetVoidReplaceAndAddMissing {
  try {
    $w = [System.Net.WebHeaderCollection]::new()
    $null = $w.Add('X-S', 'v1')
    $null = $w.Add('X-S', 'v2')
    $cBefore = $w.Count
    $setRet = Run-Val { $w.Set('X-S', 'v3') }
    $vs = $w.GetValues('X-S')
    $repOk = ($setRet -eq 'NULL') -and ($vs.Count -eq 1) -and (($vs -join ';') -eq 'v3') -and ($w.Count -eq $cBefore)
    $excNew = Get-ExcChain { $w.Set('X-New', 'nv') }
    $w['X-Idx'] = 'iv'
    $addOk = ($excNew -eq 'NO_ERR') -and ($w['X-New'] -eq 'nv') -and ($w['X-Idx'] -eq 'iv') -and ($w.Count -eq ($cBefore + 2)) `
      -and ($w.GetValues('X-Idx').Count -eq 1)
    return [bool]($repOk -and $addOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookiePathPrefixAndCaseRules {
  try {
    $ccP = [System.Net.CookieContainer]::new()
    $cp = [System.Net.Cookie]::new('p', '1')
    $cp.Path = '/app'; $cp.Domain = 'example.com'
    $ccP.Add($cp)
    $paths1 = @('https://example.com/', 'https://example.com/app', 'https://example.com/app/', 'https://example.com/app/page', 'https://example.com/app2', 'https://example.com/app2/page', 'https://example.com/application')
    $m1 = Get-CkCounts $ccP $paths1
    $pathsCase = @('https://example.com/APP', 'https://example.com/App', 'https://example.com/app')
    $mc = Get-CkCounts $ccP $pathsCase

    $ccDef = [System.Net.CookieContainer]::new()
    $cd = [System.Net.Cookie]::new('d', '1')
    $eDef = Get-ExcChain { $ccDef.Add([uri]'https://example.com/app/page', $cd) }
    $pathsDef = @('https://example.com/', 'https://example.com/app', 'https://example.com/app/page', 'https://example.com/app/page/', 'https://example.com/app/page2', 'https://example.com/app/page/deep', 'https://example.com/APP/PAGE')
    $md = Get-CkCounts $ccDef $pathsDef
    return [bool]($m1 -eq '0,1,1,1,1,1,1' -and $mc -eq '0,0,1' -and $eDef -eq 'NO_ERR' -and $md -eq '0,0,1,1,1,1,0')
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookieDomainCasePortAndMismatch {
  try {
    $ccU = [System.Net.CookieContainer]::new()
    $cU = [System.Net.Cookie]::new('u', '1')
    $cU.Domain = 'EXAMPLE.COM'; $cU.Path = '/'
    $eU = Get-ExcChain { $ccU.Add($cU) }
    $uCounts = Get-CkCounts $ccU @('https://example.com/', 'https://sub.example.com/', 'https://example.com:8443/')
    $uHdr = $ccU.GetCookieHeader([uri]'https://sub.example.com/')

    $ccDM = [System.Net.CookieContainer]::new()
    $cdm = [System.Net.Cookie]::new('dm', '1'); $cdm.Path = '/'; $cdm.Domain = 'other.test'
    $eDM = Get-ExcChain { $ccDM.Add([uri]'https://example.com/', $cdm) }

    $ccDot = [System.Net.CookieContainer]::new()
    $cDot = [System.Net.Cookie]::new('dot', '1'); $cDot.Path = '/'; $cDot.Domain = '.example.com'
    $ccDot.Add($cDot)
    $got = $ccDot.GetCookies([uri]'https://sub.example.com/')[0]
    return [bool]($eU -eq 'NO_ERR' -and $uCounts -eq '1,1,1' -and $uHdr -eq 'u=1' `
      -and $eDM -eq $ckChain -and $ccDM.Count -eq 0 -and $got.Domain -eq '.example.com' -and $got.Path -eq '/')
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookieOverwriteAndExpiredTombstone {
  try {
    $cc = [System.Net.CookieContainer]::new()
    $c1 = [System.Net.Cookie]::new('k', 'v1'); $c1.Path = '/'; $c1.Domain = 'example.com'
    $c2 = [System.Net.Cookie]::new('k', 'v2'); $c2.Path = '/'; $c2.Domain = 'example.com'
    $cc.Add($c1); $cc.Add($c2)
    $ovOk = ($cc.Count -eq 1) -and ($cc.GetCookieHeader([uri]'https://example.com/') -eq 'k=v2')

    $cExp = [System.Net.Cookie]::new('k', 'old'); $cExp.Path = '/'; $cExp.Domain = 'example.com'
    $cExp.Expires = [DateTime]::new(2000, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $eExp = Get-ExcChain { $cc.Add($cExp) }
    $tombOk = ($eExp -eq 'NO_ERR') -and ($cc.Count -eq 0) -and ($cc.GetCookieHeader([uri]'https://example.com/') -eq '')

    $cFut = [System.Net.Cookie]::new('f', '9'); $cFut.Path = '/'; $cFut.Domain = 'example.com'
    $cFut.Expires = [DateTime]::new(2099, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $cc.Add($cFut)
    $colFut = $cc.GetCookies([uri]'https://example.com/')
    $futOk = ($cc.Count -eq 1) -and ($colFut.Count -eq 1) -and ($colFut[0].Expires.Year -eq 2099) -and ($cc.GetCookieHeader([uri]'https://example.com/') -eq 'f=9')
    return [bool]($ovOk -and $tombOk -and $futOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-CookiePathOrderAndPerDomainCapacity {
  try {
    $ccA = [System.Net.CookieContainer]::new()
    $r1 = [System.Net.Cookie]::new('root', '1'); $r1.Path = '/'; $r1.Domain = 'example.com'
    $d1 = [System.Net.Cookie]::new('deep', '2'); $d1.Path = '/app'; $d1.Domain = 'example.com'
    $ccA.Add($r1); $ccA.Add($d1)
    $ccB = [System.Net.CookieContainer]::new()
    $r2 = [System.Net.Cookie]::new('root', '1'); $r2.Path = '/'; $r2.Domain = 'example.com'
    $d2 = [System.Net.Cookie]::new('deep', '2'); $d2.Path = '/app'; $d2.Domain = 'example.com'
    $ccB.Add($d2); $ccB.Add($r2)
    $ordOk = ($ccA.GetCookieHeader([uri]'https://example.com/app/page') -eq 'deep=2; root=1') `
      -and ($ccB.GetCookieHeader([uri]'https://example.com/app/page') -eq 'deep=2; root=1')

    $ccCtor = [System.Net.CookieContainer]::new(50, 20, 1000)
    $pCtor = @($ccCtor.PSObject.Properties.Name)
    $ctorOk = ($ccCtor.Capacity -eq 50) -and ($ccCtor.MaxCookieSize -eq 1000) -and ($ccCtor.PerDomainCapacity -eq 20) `
      -and ($pCtor -contains 'PerDomainCapacity') -and (-not ($pCtor -contains 'MaxCookieSizePerDomain'))

    $ccPer = [System.Net.CookieContainer]::new(50, 2, 4096)
    foreach ($nm in @('a', 'b', 'c')) {
      $ck = [System.Net.Cookie]::new($nm, '1'); $ck.Path = '/'; $ck.Domain = 'example.com'
      $null = Get-ExcChain { $ccPer.Add($ck) }
    }
    $evictOk = ($ccPer.Count -eq 2) -and ((Get-CkNames ($ccPer.GetCookies([uri]'https://example.com/'))) -eq 'b,c') `
      -and ($ccPer.GetCookieHeader([uri]'https://example.com/') -eq 'b=1; c=1')
    return [bool]($ordOk -and $ctorOk -and $evictOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-SetCookiesDefaultPathAndQuotedAttr {
  try {
    $ccS1 = [System.Net.CookieContainer]::new()
    $e1 = Get-ExcChain { $ccS1.SetCookies([uri]'https://example.com/app/page', 'sk=sv') }
    $col1 = $ccS1.GetCookies([uri]'https://example.com/app/page')
    $sk = $col1[0]
    $urls = @('https://example.com/', 'https://example.com/app', 'https://example.com/app/page', 'https://example.com/app/page2', 'https://example.com/app/page/deep', 'https://example.com/app/other')
    $cntStr = Get-CkCounts $ccS1 $urls
    $defOk = ($e1 -eq 'NO_ERR') -and ($sk.Path -eq '/app/page') -and ($sk.Domain -eq 'example.com') -and ($cntStr -eq '0,0,1,1,1,0')

    $ccS2 = [System.Net.CookieContainer]::new()
    $e2 = Get-ExcChain { $ccS2.SetCookies([uri]'https://example.com/', 'k2="a b"; Path=/; Secure; HttpOnly') }
    $col2 = $ccS2.GetCookies([uri]'https://example.com/')
    $k2 = $col2[0]
    $qOk = ($e2 -eq 'NO_ERR') -and ($col2.Count -eq 1) -and ($k2.Value -eq '"a b"') -and $k2.Secure -and $k2.HttpOnly -and ($k2.Path -eq '/') `
      -and ($ccS2.GetCookieHeader([uri]'https://example.com/') -eq 'k2="a b"') -and ($ccS2.GetCookieHeader([uri]'http://example.com/') -eq '')

    $ccS3 = [System.Net.CookieContainer]::new()
    $ccS3.SetCookies([uri]'https://example.com/', 'k1=v1; Path=/')
    $ccS3.SetCookies([uri]'https://example.com/', 'k2=v2; Path=/')
    $twoOk = ($ccS3.Count -eq 2) -and ((Get-CkNames ($ccS3.GetCookies([uri]'https://example.com/'))) -eq 'k1,k2')
    return [bool]($defOk -and $qOk -and $twoOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-SetCookiesMaxAgeExpiresAndFlagCookie {
  try {
    $ccMA = [System.Net.CookieContainer]::new()
    $t0 = [DateTime]::UtcNow
    $maErr = Get-ExcChain { $ccMA.SetCookies([uri]'https://example.com/', 'ma=1; Max-Age=3600; Path=/') }
    $maObj = $ccMA.GetCookies([uri]'https://example.com/')[0]
    $delta = ($maObj.Expires.ToUniversalTime() - $t0).TotalSeconds
    $maOk = ($maErr -eq 'NO_ERR') -and ($ccMA.Count -eq 1) -and ($maObj.Value -eq '1') -and ($maObj.Expires.Ticks -ne 0) -and ($delta -gt 3000) -and ($delta -lt 7200)

    $ccPast = [System.Net.CookieContainer]::new()
    $pErr = Get-ExcChain { $ccPast.SetCookies([uri]'https://example.com/', 'pk=pv; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/') }
    $pastOk = ($pErr -eq 'NO_ERR') -and ($ccPast.Count -eq 0)

    $ccF = [System.Net.CookieContainer]::new()
    $ccF.SetCookies([uri]'https://example.com/', 'k1=v1; Path=/')
    $ccF.SetCookies([uri]'https://example.com/', 'k2=v2; Path=/')
    $flagErr = Get-ExcChain { $ccF.SetCookies([uri]'https://example.com/', 'not_valid_cookie_no_equals') }
    $colF = $ccF.GetCookies([uri]'https://example.com/')
    $flagObj = @($colF | Where-Object { $_.Name -eq 'not_valid_cookie_no_equals' })
    $flagOk = ($flagErr -eq 'NO_ERR') -and ($ccF.Count -eq 3) -and ((Get-CkNames $colF) -eq 'k1,k2,not_valid_cookie_no_equals') `
      -and ($flagObj.Count -eq 1) -and ($flagObj[0].Value.Length -eq 0)
    return [bool]($maOk -and $pastOk -and $flagOk)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-SetCookiesBadExpiresAndEmptyName {
  try {
    $cc1 = [System.Net.CookieContainer]::new()
    $e1 = Get-ExcChain { $cc1.SetCookies([uri]'https://example.com/', '=novalue_name') }
    $s1 = ($e1 -eq $ckChain3) -and ($cc1.Count -eq 0)

    $cc2 = [System.Net.CookieContainer]::new()
    $cc2.SetCookies([uri]'https://example.com/', 'k1=v1; Path=/')
    $cc2.SetCookies([uri]'https://example.com/', 'k2=v2; Path=/')
    $e2 = Get-ExcChain { $cc2.SetCookies([uri]'https://example.com/', '=novalue_name') }
    $s2 = ($e2 -eq $ckChain3) -and ($cc2.Count -eq 2)

    $cc3 = [System.Net.CookieContainer]::new()
    $e3 = Get-ExcChain { $cc3.SetCookies([uri]'https://example.com/', 'badexp=1; Expires=not_a_date; Path=/') }
    $cnt3 = $cc3.Count
    $get3 = $cc3.GetCookies([uri]'https://example.com/').Count
    $e4 = Get-ExcChain { $cc3.SetCookies([uri]'https://example.com/', 'solo_flag') }
    $cnt4 = $cc3.Count
    $s3 = ($e3 -eq $ckChain3) -and ($cnt3 -eq 0) -and ($get3 -eq 0) -and ($e4 -eq 'NO_ERR') -and ($cnt4 -eq 1)
    return [bool]($s1 -and $s2 -and $s3)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

function Test-Ps51PropertyExistenceMatrix {
  try {
    $ck = [System.Net.Cookie]::new('c', 'v')
    $pCk = @($ck.PSObject.Properties.Name)
    $w = [System.Net.WebHeaderCollection]::new()
    $pW = @($w.PSObject.Properties.Name)
    $cc = [System.Net.CookieContainer]::new()
    $pC = @($cc.PSObject.Properties.Name)
    $m1 = (-not ($pCk -contains 'HasExpired')) -and (-not ($pCk -contains 'SameSite')) -and ($pCk -contains 'Path') -and ($pCk -contains 'Expires') -and ($pCk -contains 'Version')
    $m2 = (-not ($pW -contains 'IsReadOnly')) -and ($pW -contains 'IsSynchronized') -and ($pW -contains 'Keys') -and ($pW -contains 'AllKeys')
    $m3 = ($pC -contains 'Capacity') -and ($pC -contains 'Count') -and ($pC -contains 'MaxCookieSize') -and ($pC -contains 'PerDomainCapacity') -and (-not ($pC -contains 'MaxCookieSizePerDomain'))
    $g1 = (Get-PropMarker $ck 'HasExpired') -eq 'ABSENT'
    $g2 = (Get-PropMarker $ck 'Path') -eq 'VAL:0'
    $g3 = (Get-PropMarker $w 'IsReadOnly') -eq 'ABSENT'
    return [bool]($m1 -and $m2 -and $m3 -and $g1 -and $g2 -and $g3)
  } catch { $script:diag = $_.Exception.GetType().FullName + '@' + [string]$_.InvocationInfo.ScriptLineNumber; return $false }
}

$keys = @(
  'whc_keys_allkeys_and_clear',
  'whc_set_void_replace_and_add_missing',
  'cookie_path_prefix_and_case_rules',
  'cookie_domain_case_port_and_mismatch',
  'cookie_overwrite_and_expired_tombstone',
  'cookie_path_order_and_perdomain_cap',
  'setcookies_default_path_and_quoted_attr',
  'setcookies_maxage_expires_and_flag_cookie',
  'setcookies_bad_expires_and_empty_name',
  'ps51_property_existence_matrix'
)
$fns = @(
  'Test-WhcKeysAllKeysAndClear',
  'Test-WhcSetVoidReplaceAndAddMissing',
  'Test-CookiePathPrefixAndCaseRules',
  'Test-CookieDomainCasePortAndMismatch',
  'Test-CookieOverwriteAndExpiredTombstone',
  'Test-CookiePathOrderAndPerDomainCapacity',
  'Test-SetCookiesDefaultPathAndQuotedAttr',
  'Test-SetCookiesMaxAgeExpiresAndFlagCookie',
  'Test-SetCookiesBadExpiresAndEmptyName',
  'Test-Ps51PropertyExistenceMatrix'
)
$vals = @()
for ($i = 0; $i -lt $fns.Count; $i++) {
  $r = @(& $fns[$i])
  if ($r.Count -eq 1 -and $r[0] -is [bool]) { $vals += $r[0] } else { $vals += $false }
}
$allOk = ($vals.Count -eq 10) -and (@($vals | Where-Object { $_ -eq $true }).Count -eq 10)
if (-not $allOk) {
  for ($i = 0; $i -lt $vals.Count; $i++) {
    if ($vals[$i] -ne $true) { [Console]::Error.Write('FAIL ' + $keys[$i] + ' diag=' + $script:diag + $lf) }
  }
  exit 1
}
$outLines = @()
for ($i = 0; $i -lt $keys.Count; $i++) { $outLines += ($keys[$i] + '=true') }
[Console]::Out.Write(($outLines -join $lf) + $lf)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
whc_keys_allkeys_and_clear=true
whc_set_void_replace_and_add_missing=true
cookie_path_prefix_and_case_rules=true
cookie_domain_case_port_and_mismatch=true
cookie_overwrite_and_expired_tombstone=true
cookie_path_order_and_perdomain_cap=true
setcookies_default_path_and_quoted_attr=true
setcookies_maxage_expires_and_flag_cookie=true
setcookies_bad_expires_and_empty_name=true
ps51_property_existence_matrix=true
```

先看集合键管理两条：`whc_keys_allkeys_and_clear=true` 在 X-A 两个值加 X-B 一个值时验证 Keys 与 AllKeys 计数都为 2，GetKey(0) 与 GetKey(1) 依次为 X-A、X-B，单值 GetValues 类型仍是 System.String[]，Clear 后 Count 为 0、HasKeys 为 False 且旧名称读取为 null。`whc_set_void_replace_and_add_missing=true` 确认 Set 在方法列表中存在但无返回值（Run-Val 得 NULL），把两值名称替换为单值后 Count 不变；对不存在名称调 Set 返回 NO_ERR 并新增，索引器直接赋新名称同样新增，两者后 Count 恰好增加 2。`cookie_path_prefix_and_case_rules=true` 是本篇最值得记住的算法事实：Path 为 /app 的 Cookie 在七个路径下计数为 0,1,1,1,1,1,1，斜杠后的 /app2 与 /application 都命中，而大小写变体计数为 0,0,1，只有全小写 /app 命中；默认空 Path 在 /app/page 建立的索引连 /app/page2 都命中而 /APP/PAGE 不命中。也就是说容器做纯字符串 StartsWith 前缀判断且区分大小写，不按目录段边界截断。

域名与生命周期三条：`cookie_domain_case_port_and_mismatch=true` 验证大写 EXAMPLE.COM 域正常入罐并匹配根、子域和 8443 端口 URI（计数 1,1,1），Domain 写成 other.test 却用 example.com URI 入罐时抛 CookieException 且 Count 为 0，前导点 Domain 在 GetCookies 读回对象上仍保留点前缀。`cookie_overwrite_and_expired_tombstone=true` 先验证同名同域同 Path 连续写 v1、v2 时 Count 保持 1 且请求头变成新值；随后写入同名但 Expires 为 2000 年的 Cookie 不报错却把 Count 从 1 变 0、请求头变空串，相当于一条删除已有条目的过期墓碑指令；再写 2099 年到期 Cookie 则稳定保留且年份精确。`cookie_path_order_and_perdomain_cap=true` 显示长路径 /app 的 Cookie 总是排在根路径之前生成请求头（与添加先后无关，两种顺序都得到 deep 在前）；三参数构造 50、20、1000 时属性容量 50、单尺寸 1000、PerDomainCapacity 为 20 且不存在 MaxCookieSizePerDomain 属性；把单域上限设为 2 连续加 a、b、c 后最旧的 a 被淘汰，容器只留 b 和 c 共 2 条。

SetCookies 解析与编码三条：`setcookies_default_path_and_quoted_attr=true` 验证在 /app/page 上调 SetCookies 且不带 Path 属性时，存进容器的 Cookie Path 精确为 /app/page 而非目录 /app，Domain 变为 example.com，六路径计数为 0,0,1,1,1,0；带双引号值与三个属性的样本解析后 Value 仍保留双引号字符，Secure 与 HttpOnly 均为 True、Path 为斜杠，https 头保留引号而 http 头为空；连续两条普通 SetCookies 后 Count 为 2。`setcookies_maxage_expires_and_flag_cookie=true` 显示 Max-Age 为 3600 的属性被解析成未来的绝对 Expires（距操作前 UTC 时间的差值落在 3000 到 7200 秒之间），不再保持会话零 Ticks；合法的过去 HTTP 日期文本返回 NO_ERR 且 Count 保持 0。而完全不含等号的文本被宽容解析为名称即该文本、值长度恰为 0 的标志 Cookie，容器从 2 条变 3 条且排序名称列表包含它。

最后两条聚焦拒绝原子性与属性防护：`setcookies_bad_expires_and_empty_name=true` 证明空名称片段在空容器与两条 Cookie 容器上都抛出完全相同的内外三层 CookieException 链且 Count 原样不变（分别为 0 和 2）；非法 Expires 日期文本同样抛三层链，容器 Count 保持 0 且 GetCookies 也是 0，说明这次写入被完整拒绝、没有留下半残条目；紧接着在同一容器导入无等号单词又返回 NO_ERR 且 Count 变 1，对比宽容与严格边界一目了然。`ps51_property_existence_matrix=true` 把三类对象的属性检查汇总成断言：Cookie 有 Path、Domain、Expires、Version 但无 HasExpired 与 SameSite；WebHeaderCollection 无 IsReadOnly 而有 IsSynchronized、Keys、AllKeys；CookieContainer 有 PerDomainCapacity 而没有 MaxCookieSizePerDomain。脚本里的 Get-PropMarker 辅助函数先查 PSObject.Properties.Name 再读属性值，把缺失属性返回 ABSENT、空字符串 Path 返回带长度 0 的标记，避免把「属性不存在」和「属性值为空」混为一谈。这套离线结论可直接用于编写跨运行时兼容代码：凡是从新版 .NET 文档搬属性或依赖 RFC 目录语义的地方，都应先在本机运行时实测属性存在性与匹配矩阵，再决定兼容分支。

## 注意事项与适用边界

- WebHeaderCollection 裸集合允许加入 Host、Content-Type 等名称，不代表上层请求包装类也允许随意修改受限头；本篇未实例化任何请求类。
- 路径纯前缀且区分大小写意味着 Path 为 /app 的 Cookie 会匹配 /app2，需要严格目录隔离时应在服务端或客户端显式按段边界过滤。
- SetCookies 解析的是响应 Set-Cookie 的值部分而非带冒号的完整行；手工导入整行抓包文本前应先去掉字段名前缀并处理折行。
- Max-Age 与 Expires 的解析结果受系统时区与运行时刻影响，断言时应使用宽松时间区间或固定过去未来锚点，不要断言精确毫秒值。

