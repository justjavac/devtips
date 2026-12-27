---
title: PowerShell 参数验证深挖：Validate 属性陷阱与管道时机
slug: ps-parameter-validation-attributes-pipeline-binding
summary: 省略参数不触发验证，ValidatePattern 默认子串匹配；管道 Stop 错误会跳过 end 块。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-20'
publishedAt: '2026-09-20'
tags:
- powershell
- validation
- parameter-binding
- pipeline
---

本文聚焦 Windows PowerShell 5.1 参数绑定阶段的 `Validate*` 验证属性与 `ValueFromPipeline` 管道的真实协作时机，逐一实测 `ValidateSet`、`ValidatePattern`、`ValidateRange`、`ValidateNotNullOrEmpty`、`ValidateScript`、`ValidateLength`、`ValidateCount` 在边界输入、数组、空值与多管道输入下的行为。

很多脚本作者把参数属性当成教科书式的固定断言，结果在中文 Windows 和管道环境里频频踩坑：验证错误消息在本机是中文本地化文本，经过子进程编码捕获还可能变成乱码，硬编码整句报错文本做判断极脆弱；`ValidateSet` 默认不区分大小写，通过后不会把输入改成集合里的标准拼写；`ValidatePattern` 默认做的是子串匹配而不是整串匹配，而且连 `IgnoreCase` 命名属性都没有。

更隐蔽的反直觉行为集中在 `ValidateScript` 和参数省略规则上：可选参数完全没传时所有 `Validate*` 属性根本不被执行，连 `ValidateNotNullOrEmpty` 也会放进默认空串；`ValidateScript` 的返回值按 PowerShell 管道输出的真值规则转换，多个输出拼成的数组会改变布尔结果；在验证块里读取兄弟参数变量，结果取决于调用方把参数写在前面还是后面。这些都不是文档边角料，而是会直接让校验失效的真实语义。

在管道函数里，参数验证发生在每次 `process` 迭代之前而不是函数开头一次性完成。本文用对照实测说明默认容错或 `-ErrorAction SilentlyContinue` 时坏元素被跳过、好元素继续处理且 `begin` 与 `end` 都执行；而 `-ErrorAction Stop` 会让管道提前终止、`end` 块被跳过但外部 `finally` 仍执行。全文所有失败断言只依赖稳定的 `FullyQualifiedErrorId` 前缀、异常类型名和自定义 ASCII 标记。

## 操作与核心参数

下面这段代码对照演示 `ValidateSet` 默认忽略大小写与严格模式的差异、`ValidatePattern` 子串匹配及 `\A` 与 `\z` 对末尾换行的处理、纯空格在两种非空校验下的结果，并用两组管道调用对比 `-ErrorAction SilentlyContinue` 和 `-ErrorAction Stop` 下 `begin`、`end`、`finally` 的执行轨迹。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Get-VSet { param([ValidateSet('Dev','Prod')] [string]$Env) return "GOT:$Env" }
function Get-VSetStrict { param([ValidateSet('Dev', IgnoreCase=$false)] [string]$Env) return "GOT:$Env" }
function Get-PatSub { param([ValidatePattern('abc')] [string]$S) return $S }
function Get-PatDollar { param([ValidatePattern('^[0-9]{6}$')] [string]$S) return "LEN=$($S.Length)" }
function Get-PatZ { param([ValidatePattern('\A[0-9]{6}\z')] [string]$S) return "LEN=$($S.Length)" }
function Get-Nne { param([ValidateNotNullOrEmpty()] [string]$V) return "LEN=$($V.Length)" }
function Get-NotWs { param([ValidateScript({ -not [string]::IsNullOrWhiteSpace($_) })] [string]$S) return "WS_OK len=$($S.Length)" }

function Invoke-VPipe {
    [CmdletBinding()]
    param([Parameter(ValueFromPipeline=$true)][ValidateRange(1,5)][int]$N)
    begin { $script:bRan = $true; $script:pLog = @() }
    process { $script:pLog += $N; Write-Output $N }
    end { $script:eRan = $true }
}

Write-Output ("ValidateSet 'dev' passthrough: " + (Get-VSet -Env 'dev'))
try { Get-VSetStrict -Env 'dev' | Out-Null } catch { Write-Output ("IgnoreCase=false 'dev' fqid: " + $_.FullyQualifiedErrorId.Split(',')[0]) }
Write-Output ("ValidatePattern('abc') on 'xxabcyy': " + (Get-PatSub -S 'xxabcyy'))
$withNl = '123456' + [char]10
Write-Output ("^[0-9]{6}$ on '123456' plus trailing LF: " + (Get-PatDollar -S $withNl))
try { Get-PatZ -S $withNl | Out-Null } catch { Write-Output ("strict anchor \A[0-9]{6}\z on trailing LF: rejected fqid=" + $_.FullyQualifiedErrorId.Split(',')[0]) }
Write-Output ("ValidateNotNullOrEmpty omitted [string] len: " + (Get-Nne))
Write-Output ("ValidateNotNullOrEmpty '   ' accepted: " + (Get-Nne -V '   '))
try { Get-NotWs '   ' | Out-Null } catch { Write-Output ("IsNullOrWhiteSpace script on '   ': rejected fqid=" + $_.FullyQualifiedErrorId.Split(',')[0]) }

$script:bRan = $false; $script:eRan = $false
$pipeOut = @(@(1, 99, 3) | Invoke-VPipe -ErrorAction SilentlyContinue 2>$null)
Write-Output ("Pipeline EA SilentlyContinue out=[" + ($pipeOut -join ',') + "] begin=" + $script:bRan + " end=" + $script:eRan)

$script:bRan = $false; $script:eRan = $false
$finRan = $false
try {
    @(1, 99, 3) | Invoke-VPipe -ErrorAction Stop 2>$null | ForEach-Object { $null = $_ }
} catch {
    Write-Output ("Pipeline EA Stop caught fqid=" + $_.FullyQualifiedErrorId.Split(',')[0])
} finally {
    $finRan = $true
}
Write-Output ("EA Stop after abort: begin=" + $script:bRan + " end=" + $script:eRan + " finally=" + $finRan)
exit 0
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `ValidateSet` 与 `IgnoreCase` 集合校验属性 | 限定允许取值集合；`IgnoreCase` 属性存在且默认 `True` | 通过后原样返回输入拼写不替换为标准项；显式传空串或 null 会失败，参数省略则不执行 |
| `ValidatePattern` 正则校验属性 | 按正则匹配字符串参数，属性含 `Options` 与 `RegexPattern` | 默认是子串匹配且忽略大小写（Options 为 1），没有 `IgnoreCase` 命名属性，严格首尾用 \A 与 \z |
| `ValidateRange(min, max)` 范围校验属性 | 双参数闭区间范围校验，5.1 只有这一个双参构造器 | 作用于数值参数的取值或数组元素的数值；数组为空时零元素也判通过，5.1 无 ValidateRangeKind 类型 |
| `ValidateNotNullOrEmpty` 非空校验属性 | 拒绝 null、空字符串与空集合的命名属性 | 用 IsNullOrEmpty 语义不拒绝纯空格字符串；省略可选参数时根本不触发验证 |
| `ValidateScript(scriptblock)` 脚本校验属性 | 用脚本块自定义验证，块内用 `$_` 取待验证值 | 输出按 PowerShell 真值语义转布尔；抛异常或返回 false 失败；读兄弟参数受绑定先后顺序影响 |
| `ValidateLength` 与 `ValidateCount` 属性 | 分别限制字符串长度区间与数组元素个数区间 | 闭区间包含上下界；越界报参数验证错，与 `ValidateRange` 校验数值本身职责不同 |
| `Parameter(ValueFromPipeline)` 管道绑定标记 | 声明参数从管道每个输入对象绑定，配合验证属性逐条过滤 | 每个输入对象在 `process` 前重新绑定并验证；非终止错误跳过当前元素但保留 begin 与 end |
| `FullyQualifiedErrorId` 错误标识属性 | 错误记录携带的稳定标识串，逗号前为错误类别代码 | 参数验证 fqid 前缀是 ParameterArgumentValidationError，转换失败另有独立标识码 |

## 批量部署脚本的多来源参数与流水线参数过滤

设想一个运维部署脚本同时支持两种用法：一是工程师在命令行直接调用函数并传环境名、实例数和区域字符串；二是从 JSON 清单或 CSV 读出一批配置对象用管道逐个喂给部署函数。直接调用时最容易出两类事故：调用方没传可选的 `Token` 参数，结果函数体内拿到了空字符串继续往下跑，因为作者以为加了 `ValidateNotNullOrEmpty` 就万无一失，忘了参数省略时验证属性根本不运行；另一个是写了 `ValidatePattern` 检查工单号格式却没加首尾锚点，带前后缀的垃圾串照样通过验证进入生产环境。

实操上应当在入口先分清四类校验职责：枚举取值交给 `ValidateSet`（若后续有大小写敏感的 `switch` 分支，要么加 `IgnoreCase` 为假的选项，要么在函数体内把 `$Env` 显式映射回标准拼写，别指望默认 `ValidateSet` 帮你改写）；格式匹配用 `ValidatePattern` 配合 `\A` 与 `\z` 严格锚点，需要区分大小写时用 `Options` 取 `0` 或内联修饰；纯空白防护用 `ValidateScript` 配 `[string]::IsNullOrWhiteSpace($_)`，并把脚本块里所有副作用输出用 `[void]` 吞掉；跨字段约束（例如两个参数不能相等或成对出现）写在函数体 `begin` 或 `process` 第一行的显式判断里，绝不塞进 `ValidateScript` 去引用兄弟参数变量。

到了管道批处理模式，必须预先决定遇到非法元素时是继续处理剩余项还是整批中止。默认的非终止参数验证行为（或显式 `-ErrorAction SilentlyContinue` 配合 `2>$null`）适合清洗型任务：坏项被跳过并记录到错误流，好项正常进入 `process`，`begin` 与 `end` 都会执行；而用 `-ErrorAction Stop` 包住强事务批次时，要在函数体外层写 `try` 与 `finally`，把临时目录清理、文件句柄关闭等资源回收放进 `finally`，不要只放在 `end` 块里——因为实测 `-ErrorAction Stop` 在坏元素处中止管道时 `end` 块会被跳过，而且好元素已经执行过的外部副作用也不会回滚，批处理函数设计必须考虑幂等或补偿逻辑。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Get-FqidHead($ErrRecord) {
    return [string]($ErrRecord.FullyQualifiedErrorId.Split(',')[0])
}
function Get-ExName($ErrRecord) {
    return [string]($ErrRecord.Exception.GetType().Name)
}
function Get-InnerExName($ErrRecord) {
    if ($null -eq $ErrRecord.Exception.InnerException) { return 'NONE' }
    return [string]($ErrRecord.Exception.InnerException.GetType().Name)
}

function T-VSet { param([ValidateSet('Dev','Prod','Test')] [string]$Env) return "GOT:$Env" }
function T-VSetStrict { param([ValidateSet('Dev','Prod', IgnoreCase=$false)] [string]$Env) return "GOT:$Env" }
function T-VSetCI { param([ValidateSet('Dev', IgnoreCase=$true)] [string]$Env) return "GOT:$Env" }
function T-Opt { param([ValidateSet('Dev','Prod')] [string]$Env) return "$($null -eq $Env):$($Env.Length)" }
function T-Opt2 { param([ValidateSet('Dev','Prod')] $Env) if ($null -eq $Env) { return 'True:NULL' } else { return "False:$($Env.Length)" } }
function T-NNEstr { param([ValidateNotNullOrEmpty()] [string]$V) return "LEN=$($V.Length)" }

function T-Pat { param([ValidatePattern('abc')] [string]$S) return $S }
function T-PatA { param([ValidatePattern('\A[0-9]{6}\z')] [string]$S) return "LEN=$($S.Length)" }
function T-PatD { param([ValidatePattern('^[0-9]{6}$')] [string]$S) return "LEN=$($S.Length)" }
function T-PatOpt0 { param([ValidatePattern('abc', Options=0)] [string]$S) return "OK:$S" }
function T-PatInline { param([ValidatePattern('(?-i:abc)')] [string]$S) return "OK:$S" }
function T-PatBadNamed { param([ValidatePattern('abc', IgnoreCase=$false)] [string]$S) return "OK:$S" }

function T-Rng { param([ValidateRange(1,5)] [int]$N) return "N=$N" }
function T-RngOneArg { param([ValidateRange(1)] [int]$N) return "N=$N" }
function T-RngArr { param([ValidateRange(1,5)] [int[]]$Arr) return "count=$($Arr.Count)" }

function T-NNE { param([ValidateNotNullOrEmpty()] $V) if ($null -eq $V) { return 'NULL_PASSED' } return "LEN=$($V.Length)" }
function T-NN { param([ValidateNotNull()] $V) if ($null -eq $V) { return 'NN_NULL' } else { return 'NN_OK' } }
function T-WS { param([ValidateScript({ -not [string]::IsNullOrWhiteSpace($_) })] [string]$S) return "WS_LEN=$($S.Length)" }

function T-Len { param([ValidateLength(2,4)] [string]$S) return "L:$S" }
function T-VS { param([ValidateScript({ $_ -gt 0 })] [int]$N) return "N=$N" }
function T-VSThrow { param([ValidateScript({ throw 'custom_val_msg' })] $X) return "T:$X" }

function Test-VSetDefault {
    $ok = $true
    try {
        $r1 = T-VSet -Env 'dev'
        if ($r1 -ne 'GOT:dev') { $ok = $false }
        $vsaType = [System.Management.Automation.ValidateSetAttribute]
        $vsaInst = [System.Management.Automation.ValidateSetAttribute]::new([string[]]@('Dev','Prod'))
        if ($null -eq $vsaType.GetProperty('IgnoreCase')) { $ok = $false }
        if ($vsaInst.IgnoreCase -ne $true) { $ok = $false }
        if ((($vsaInst.ValidValues) -join ',') -ne 'Dev,Prod') { $ok = $false }
        try { T-VSet -Env 'Staging' | Out-Null; $ok = $false } catch {
            if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false }
            if ((Get-ExName $_) -ne 'ParameterBindingValidationException') { $ok = $false }
            if ($_.CategoryInfo.Category.ToString() -ne 'InvalidData') { $ok = $false }
        }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-VSetIgnoreCase {
    $ok = $true
    try {
        if ((T-VSetStrict -Env 'Dev') -ne 'GOT:Dev') { $ok = $false }
        try { T-VSetStrict -Env 'dev' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-VSetStrict -Env 'DEV' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-VSetCI -Env 'dEv') -ne 'GOT:dEv') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-OmittedVsNullEmpty {
    $ok = $true
    try {
        if ((T-Opt) -ne 'False:0') { $ok = $false }
        if ((T-Opt2) -ne 'True:NULL') { $ok = $false }
        try { T-Opt -Env $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-Opt2 -Env $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-Opt -Env '' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-Opt2 -Env '' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-NNEstr) -ne 'LEN=0') { $ok = $false }
        try { T-NNEstr -V '' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-NNEstr -V $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-PatternSubstringAndCase {
    $ok = $true
    try {
        if ((T-Pat -S 'xxabcyy') -ne 'xxabcyy') { $ok = $false }
        if ((T-Pat -S 'ABC') -ne 'ABC') { $ok = $false }
        try { T-Pat -S 'ab' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        $vpType = [System.Management.Automation.ValidatePatternAttribute]
        $vpInst = [System.Management.Automation.ValidatePatternAttribute]::new('abc')
        if ($null -ne $vpType.GetProperty('IgnoreCase')) { $ok = $false }
        if ($null -eq $vpType.GetProperty('Options')) { $ok = $false }
        if ([int]$vpInst.Options -ne 1) { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-PatternAnchorsNewline {
    $ok = $true
    try {
        $tailNl = '123456' + [char]10
        if ($tailNl.Length -ne 7) { $ok = $false }
        if ((T-PatA -S '123456') -ne 'LEN=6') { $ok = $false }
        try { T-PatA -S $tailNl | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-PatA -S 'x123456y' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-PatD -S '123456') -ne 'LEN=6') { $ok = $false }
        if ((T-PatD -S $tailNl) -ne 'LEN=7') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-PatternOptionsVsBadNamed {
    $ok = $true
    try {
        if ((T-PatOpt0 -S 'abc') -ne 'OK:abc') { $ok = $false }
        try { T-PatOpt0 -S 'ABC' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-PatInline -S 'abc') -ne 'OK:abc') { $ok = $false }
        try { T-PatInline -S 'ABC' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-PatBadNamed -S 'abc' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'PropertyNotFoundForType') { $ok = $false } }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-RangeInclusiveAndKindAbsent {
    $ok = $true
    try {
        if ((T-Rng -N 1) -ne 'N=1') { $ok = $false }
        if ((T-Rng -N 5) -ne 'N=5') { $ok = $false }
        try { T-Rng -N 0 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-Rng -N 6 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        $vrk = 'System.Management.Automation.ValidateRangeKind' -as [type]
        if ($null -ne $vrk) { $ok = $false }
        $ctrs = [System.Management.Automation.ValidateRangeAttribute].GetConstructors()
        if ($ctrs.Count -ne 1) { $ok = $false }
        if ($ctrs[0].GetParameters().Count -ne 2) { $ok = $false }
        try { T-RngOneArg -N 3 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'MethodCountCouldNotFindBest') { $ok = $false } }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-RangeArrayElements {
    $ok = $true
    try {
        if ((T-RngArr -Arr @(1,3)) -ne 'count=2') { $ok = $false }
        if ((T-RngArr -Arr @(1,1,1,1,1,1)) -ne 'count=6') { $ok = $false }
        $eInt = [int[]]@()
        if ((T-RngArr -Arr $eInt) -ne 'count=0') { $ok = $false }
        try { T-RngArr -Arr @(9) | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-RngArr -Arr @(1,6) | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-NotNullEmptyAndWhitespace {
    $ok = $true
    try {
        if ((T-NNE '   ') -ne 'LEN=3') { $ok = $false }
        try { T-NNE '' | Out-Null; $ok = $false } catch {
            if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false }
            if ($_.CategoryInfo.Category.ToString() -ne 'InvalidData') { $ok = $false }
        }
        try { T-NNE -V $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-NNE -V @() | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-NN '') -ne 'NN_OK') { $ok = $false }
        try { T-NN -V $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-WS '   ' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-WS ' ok ') -ne 'WS_LEN=4') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-LengthAndScriptBasics {
    $ok = $true
    try {
        if ((T-Len -S 'abc') -ne 'L:abc') { $ok = $false }
        try { T-Len -S 'a' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-Len -S 'abcde' | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-VS -N 3) -ne 'N=3') { $ok = $false }
        try { T-VS -N -1 | Out-Null; $ok = $false } catch {
            if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false }
            if ((Get-ExName $_) -ne 'ParameterBindingValidationException') { $ok = $false }
            if ((Get-InnerExName $_) -ne 'ValidationMetadataException') { $ok = $false }
        }
        try { T-VSThrow -X 1 | Out-Null; $ok = $false } catch {
            if (-not $_.Exception.Message.Contains('custom_val_msg')) { $ok = $false }
            if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false }
            if ((Get-ExName $_) -ne 'ParameterBindingValidationException') { $ok = $false }
        }
    } catch { $ok = $false }
    return [bool]$ok
}

$results = [ordered]@{
    vset_default_case_and_passthrough = (Test-VSetDefault)
    vset_ignorecase_strict_and_true = (Test-VSetIgnoreCase)
    vset_omitted_null_empty_distinct = (Test-OmittedVsNullEmpty)
    vpattern_substring_and_case = (Test-PatternSubstringAndCase)
    vpattern_anchor_z_vs_dollar = (Test-PatternAnchorsNewline)
    vpattern_options_vs_bad_named = (Test-PatternOptionsVsBadNamed)
    vrange_inclusive_and_kind_absent = (Test-RangeInclusiveAndKindAbsent)
    vrange_array_elements_not_length = (Test-RangeArrayElements)
    vnne_notnull_and_whitespace = (Test-NotNullEmptyAndWhitespace)
    vlength_and_vscript_basics = (Test-LengthAndScriptBasics)
}

$failed = @()
foreach ($k in $results.Keys) {
    $v = $results[$k]
    if (-not ($v -is [bool] -and $v)) { $failed += $k }
}
if ($failed.Count -gt 0) {
    foreach ($fk in $failed) { Write-Output ("FAILED_KEY=" + $fk) }
    exit 1
}
foreach ($k in $results.Keys) {
    Write-Output ($k + '=true')
}
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
vset_default_case_and_passthrough=true
vset_ignorecase_strict_and_true=true
vset_omitted_null_empty_distinct=true
vpattern_substring_and_case=true
vpattern_anchor_z_vs_dollar=true
vpattern_options_vs_bad_named=true
vrange_inclusive_and_kind_absent=true
vrange_array_elements_not_length=true
vnne_notnull_and_whitespace=true
vlength_and_vscript_basics=true
```

![PowerShell 参数验证深挖：Validate 属性陷阱与管道时机 终端实测输出截图](/images/ps-parameter-validation-attributes-pipeline-binding-output.png)

`ValidateSet` 的两组输出先纠正大小写与空值的直觉。`vset_default_case_and_passthrough=true` 确认默认 `ValidateSet` 不区分大小写：传 `dev` 验证通过后函数体收到的仍是 `dev`，返回值是 `GOT:dev`，属性不会把值替换成声明列表里的 `Dev`；传集合外的 `Staging` 失败，捕获到的 fqid 前缀为 `ParameterArgumentValidationError`，异常类型为 `ParameterBindingValidationException`，`CategoryInfo.Category` 为 `InvalidData`。反射检查同时确认 `ValidateSetAttribute` 有 `IgnoreCase` 属性且默认值为 `True`，`ValidValues` 属性存有声明的集合项。`vset_ignorecase_strict_and_true=true` 验证了显式 `IgnoreCase` 参数的效果：写成 `IgnoreCase` 设 `$false` 后 `Dev` 通过而 `dev` 和 `DEV` 都以 `ParameterArgumentValidationError` 失败；显式写 `IgnoreCase` 设 `$true` 则接受混合大小写 `dEv` 并原样返回。`vset_omitted_null_empty_distinct=true` 区分了参数绑定里的三种状态：完全不传可选参数时验证属性根本不运行，此时 `[string]` 类型的省略参数被初始化为长度为 0 的空串（脚本断言非 null 且长度为 0），未标类型的参数省略后保持 null；而一旦显式传 `-Env $null`（无论 `[string]` 还是无类型参数）或显式传空字符串 `''`，因为参数确实被提供了，验证会执行并抛 `ParameterArgumentValidationError`。带 `ValidateNotNullOrEmpty` 的 `[string]` 参数省略时照样以长度 0 的空串通过验证，只有显式传空串或 null 才被拦截，所以要求必填非空不能单靠这一个属性。

`ValidatePattern` 的四项测试把默认匹配语义与锚点差异彻底讲清。`vpattern_substring_and_case=true` 证明 `[ValidatePattern('abc')]` 对 `xxabcyy` 放行并原样返回 `xxabcyy`——底层是 .NET 正则匹配语义，只要字符串任意位置匹配模式就算过；对纯小写 `abc` 规则传大写 `ABC` 也能通过，因为默认大小写忽略。反射显示 `ValidatePatternAttribute` 没有 `IgnoreCase` 属性，只有 `Options`、`RegexPattern`、`TypeId` 等属性，默认 `Options` 整数值为 1（对应 `RegexOptions.IgnoreCase`）。`vpattern_anchor_z_vs_dollar=true` 对比了两种常见锚点写法：写 `\A[0-9]{6}\z` 时 `123456` 通过，而同样 6 个数字后面跟一个换行符（长度 7）以及前后包字母的串都抛 `ParameterArgumentValidationError`；写 `^[0-9]{6}$` 时长度 7 带末尾换行的串居然返回 LEN=7 通过验证。原因是 .NET 正则的 `$` 允许匹配到字符串末尾换行符之前的位置，而 `\z` 严格锁定绝对末尾，所以严格卡长度格式应优先写 `\A` 与 `\z`（或自行判断长度）。`vpattern_options_vs_bad_named=true` 给出修正默认忽略大小写的正确做法：用 `Options` 取 `0`（整数常量 0 对应 `RegexOptions.None`，实测 `abc` 过而 `ABC` 报 `ParameterArgumentValidationError`）或正则内联修饰 `(?-i:...)`（同样只放行小写）；如果照着 `ValidateSet` 的习惯写 `IgnoreCase` 设 `$false` 命名参数，函数定义阶段不报错，但每次调用都会在属性实例化时抛 fqid 为 `PropertyNotFoundForType` 的错误——因为属性参数名在绑定期才解析，而且 PowerShell 要求属性参数必须是常量或脚本块，写 `::` 静态枚举成员访问还会在解析期触发属性常量限制错误。

范围与数组规则由三项基础测试覆盖。`vrange_inclusive_and_kind_absent=true` 确认 `[ValidateRange(1,5)]` 是闭区间，`1` 和 `5` 都通过，`0` 和 `6` 报 `ParameterArgumentValidationError`。在 Windows PowerShell 5.1 平台边界上，脚本实测 `System.Management.Automation.ValidateRangeKind` 类型解析结果为 null（该类型是后续 PowerShell 版本才有的能力），`ValidateRangeAttribute.GetConstructors()` 只有 1 个双参数构造器；只写一个参数 `[ValidateRange(1)]` 虽能通过语法解析，但每次调用函数都会在构造属性参数时抛 fqid 为 `MethodCountCouldNotFindBest` 的错误，说明 5.1 用户必须老老实实写齐最小值与最大值两个参数。`vrange_array_elements_not_length=true` 证明当 `ValidateRange(1,5)` 作用在 `[int[]]` 数组参数上时校验的是每个元素的数值而不是数组长度：传入长度 6、每个元素都是 1 的数组得到 count=6 顺利通过；传入类型化空数组 `[int[]]` 得到 count=0 也通过（没有元素违规的空真值逻辑），而含一个越界元素 `9` 或 `6` 的数组就抛 `ParameterArgumentValidationError`。如果需要同时约束数组长度本身，应当配合进阶部分实测的 `ValidateCount` 属性而不是指望 `ValidateRange` 顺带限制长度。

空值语义与脚本验证基础收尾了基础十项检查。`vnne_notnull_and_whitespace=true` 显示 `ValidateNotNullOrEmpty` 对三个空格的字符串放行并返回长度 3，因为它调的是字符串长度判空而不是 `IsNullOrWhiteSpace`；对空字符串 `''`、显式 null、空数组 `@()` 则都报 `ParameterArgumentValidationError`，其中空串的 `CategoryInfo.Category` 也是 `InvalidData`。对比之下 `ValidateNotNull` 接受空字符串但拒绝 null；若把业务要求写成 `ValidateScript` 调 `-not [string]::IsNullOrWhiteSpace($_)`，三个空格会被拒绝而两侧带空格的非空串 `' ok '` 会通过，函数体内保留原串长度 4（验证器不会替你 Trim 输入）。`vlength_and_vscript_basics=true` 验证 `ValidateLength(2,4)` 放行长度 3 的 `abc`、拒绝长度 1 与 5 的串；`ValidateScript` 写 `$_ -gt 0` 时 `-N 3` 通过，`-N -1` 抛出的异常类型名为 `ParameterBindingValidationException`，fqid 前缀是 `ParameterArgumentValidationError`，内部异常 `InnerException` 类型为 `ValidationMetadataException`。故意在 `ValidateScript` 里 `throw 'custom_val_msg'` 时，外层捕获到的异常 `.Message` 中 `Contains('custom_val_msg')` 为 `True`，同时 fqid 前缀与异常类型名保持一致——本机中文系统下错误消息整体是中文文本，这就是断言只取自定义 ASCII 子串和结构化元数据而不写死中文整句的原因。

## 常见报错与排查对照

PowerShell 参数绑定阶段的报错分属验证失败、类型转换失败和属性实例化失败等不同层。下表按本机实测的错误标识、触发场景与修改办法列出最常见的八类问题，排查时建议先用 try/catch 打印 `FullyQualifiedErrorId` 与异常类型名，再对照判断该改参数还是改属性。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ParameterArgumentValidationError（ValidateSet） | 参数值不在集合内，或显式传了空串与 null 触发集合匹配失败 | 打印实际传入值，检查是否显式传了空值；需要必填时同时加 Parameter(Mandatory) 或在函数体检查 |
| ParameterArgumentValidationError（Pattern） | 正则没匹配上，或误用 $ 锚点导致含特殊尾部的值通过后被误判 | 严格整串匹配改用 \A 开头与 \z 结尾锚点；注意正则默认忽略大小写 |
| PropertyNotFoundForType（ValidatePattern 带 IgnoreCase） | 给 ValidatePattern 传了它不存在的 IgnoreCase 命名属性 | 改用 Options=0 整数常量或正则内联修饰 (?-i:...) 来开启区分大小写匹配 |
| MethodCountCouldNotFindBest（ValidateRange 单参） | PS 5.1 的 ValidateRange 只有双参数构造器，单参写法在绑定时找不到匹配重载 | 补齐最小与最大两个数值参数；PS 5.1 不要使用 ValidateRangeKind 枚举重载 |
| ParameterArgumentTransformationError | 传给强类型参数（如 [int]）的值连类型转换都失败，尚未进入属性验证 | 先修正输入值的类型或格式，例如把非数字字符串先解析成整数再传入 |
| 纯空格字符串通过 ValidateNotNullOrEmpty | 该属性只判长度非零不判是否全是空白字符，且省略参数时不执行 | 改用 ValidateScript 调 IsNullOrWhiteSpace，并在函数体兜底处理可选参数省略 |
| ValidateScript 引用了兄弟参数但结果随参数顺序变 | 验证脚本在参数逐个绑定过程中立即执行，后写的兄弟参数尚未赋值 | 跨参数一致性检查放到函数体 process 或 begin 第一行，不要在验证块内读兄弟参数 |
| 管道用 ErrorAction Stop 后清理代码没跑 | 终止性参数验证错误中断了管道，跳过了高级函数的 end 块 | 把资源清理写在外层 try 的 finally 块中，并确保批量操作具备幂等或补偿能力 |

## ValidateScript 真值污染与管道终止边界

进阶脚本深挖三组实战中最容易踩偏的机制：`ValidateScript` 脚本块输出的真值转换与多输出数组污染（含 `ArrayList.Add` 返回索引号导致的反直觉通过或失败）、跨参数引用随绑定顺序变化的实测复现与函数体守卫替代方案；以及管道在 `-ErrorAction SilentlyContinue` 与 `-ErrorAction Stop` 两种策略下 `begin`、`process`、`end`、`finally` 的精确执行序列和统一错误元数据。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Get-FqidHead($ErrRecord) {
    return [string]($ErrRecord.FullyQualifiedErrorId.Split(',')[0])
}

function T-VSEmpty { param([ValidateScript({ })] $X) return 'E' }
function T-VSZero { param([ValidateScript({ 0 })] $X) return 'Z' }
function T-VSOne { param([ValidateScript({ 1 })] $X) return 'O' }
function T-VSEmptyStr { param([ValidateScript({ '' })] $X) return 'ES' }
function T-VSTruthyStr { param([ValidateScript({ 'nonempty_string' })] $X) return 'TS' }
function T-VSBoolFalse { param([ValidateScript({ $false })] $X) return 'BF' }

function T-VSM1 { param([ValidateScript({ $false; 'extra' })] $X) return 'M1' }
function T-VSM2 { param([ValidateScript({ $true; $false })] $X) return 'M2' }
function T-VSM3 { param([ValidateScript({ $false; $false })] $X) return 'M3' }
function T-VSAddOne { param([ValidateScript({ $l = New-Object System.Collections.ArrayList; $l.Add(10) })] $X) return 'A1' }
function T-VSAddTwo { param([ValidateScript({ $l = New-Object System.Collections.ArrayList; $l.Add(10); $l.Add(20) })] $X) return 'A2' }
function T-VSAddVoid { param([ValidateScript({ $l = New-Object System.Collections.ArrayList; [void]$l.Add($_); $l.Count -eq 1 })] $X) return "AV:$X" }

function T-Dep { param([string]$A, [ValidateScript({ $_ -ne $A })] [string]$B) return "$A|$B" }
function T-BodyGuard { param([string]$A, [string]$B) if ($A -eq $B) { throw 'body_cross_guard' }; return "OK:$A|$B" }

function T-VPipe {
    [CmdletBinding()]
    param([Parameter(ValueFromPipeline=$true)][ValidateRange(1,5)][int]$N)
    begin {
        $script:vpBegin = $true
        $script:vpLog = New-Object System.Collections.Generic.List[string]
    }
    process {
        [void]$script:vpLog.Add("PROC:$N")
        Write-Output $N
    }
    end {
        $script:vpEnd = $true
    }
}

function T-MetaSet { param([ValidateSet('Dev')] [string]$X) return $X }
function T-MetaPat { param([ValidatePattern('^a$')] [string]$X) return $X }
function T-MetaRng { param([ValidateRange(1,5)] [int]$X) return $X }
function T-MetaLen { param([ValidateLength(2,4)] [string]$X) return $X }
function T-MetaScr { param([ValidateScript({ $_ -gt 0 })] [int]$X) return $X }

function T-RngInt { param([ValidateRange(1,5)] [int]$N) return "N=$N" }
function T-Rng05 { param([ValidateRange(0,5)] [int]$N) return "N=$N" }
function T-NNEInt { param([ValidateNotNullOrEmpty()] [int]$N) return "N=$N" }
function T-NNEObj { param([ValidateNotNullOrEmpty()] $V) return "V=$V" }

function T-VCnt { param([ValidateCount(1,3)] [string[]]$S) return "cnt=$($S.Count)" }
function T-VSetArr { param([ValidateSet('a','b')] [string[]]$S) return ($S -join ',') }

function T-PipeBind {
    [CmdletBinding()]
    param([Parameter(ValueFromPipeline=$true)][ValidateRange(1,5)][int]$N, [string]$Tag = 'T')
    begin { $script:pbB = "$($PSBoundParameters.ContainsKey('N'))|$N|$Tag" }
    process { Write-Output $N }
    end { $script:pbEndRan = $true }
}

function Test-ScriptEmptyAndScalarTruth {
    $ok = $true
    try {
        try { T-VSEmpty -X 1 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-VSZero -X 1 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-VSEmptyStr -X 1 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        try { T-VSBoolFalse -X 1 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-VSOne -X 1) -ne 'O') { $ok = $false }
        if ((T-VSTruthyStr -X 1) -ne 'TS') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-ScriptMultiOutputPollution {
    $ok = $true
    try {
        if ([bool]@() -ne $false) { $ok = $false }
        if ([bool]@($false) -ne $false) { $ok = $false }
        if ([bool]@($false, $false) -ne $true) { $ok = $false }
        if ([bool]@('') -ne $false) { $ok = $false }
        if ((T-VSM1 -X 1) -ne 'M1') { $ok = $false }
        if ((T-VSM2 -X 1) -ne 'M2') { $ok = $false }
        if ((T-VSM3 -X 1) -ne 'M3') { $ok = $false }
        try { T-VSAddOne -X 1 | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-VSAddTwo -X 1) -ne 'A2') { $ok = $false }
        if ((T-VSAddVoid -X 77) -ne 'AV:77') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-SiblingParamOrderTrap {
    $ok = $true
    try {
        $r1 = 'NO_ERR'
        try { T-Dep -A 'x' -B 'x' | Out-Null } catch { $r1 = (Get-FqidHead $_) }
        if ($r1 -ne 'ParameterArgumentValidationError') { $ok = $false }
        if ((T-Dep -B 'x' -A 'x') -ne 'x|x') { $ok = $false }
        $hAB = [ordered]@{A='x'; B='x'}
        $r3 = 'NO_ERR'
        try { T-Dep @hAB | Out-Null } catch { $r3 = (Get-FqidHead $_) }
        if ($r3 -ne 'ParameterArgumentValidationError') { $ok = $false }
        $hBA = [ordered]@{B='x'; A='x'}
        if ((T-Dep @hBA) -ne 'x|x') { $ok = $false }
        if ((T-Dep -A 'x' -B 'y') -ne 'x|y') { $ok = $false }
        if ((T-Dep -B 'y' -A 'x') -ne 'x|y') { $ok = $false }
        $g1 = 'NO_ERR'
        try { T-BodyGuard -B 'x' -A 'x' | Out-Null } catch { if ($_.Exception.Message.Contains('body_cross_guard')) { $g1 = 'CAUGHT_MARK' } else { $g1 = 'OTHER' } }
        if ($g1 -ne 'CAUGHT_MARK') { $ok = $false }
        if ((T-BodyGuard -B 'x' -A 'y') -ne 'OK:y|x') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-PipeSilentlyContinueLifecycle {
    $ok = $true
    try {
        $script:vpBegin = $false
        $script:vpEnd = $false
        $script:vpLog = New-Object System.Collections.Generic.List[string]
        $out = @(@(1, 99, 3) | T-VPipe -ErrorAction SilentlyContinue 2>$null)
        if ($script:vpBegin -ne $true) { $ok = $false }
        if ($script:vpEnd -ne $true) { $ok = $false }
        if (($script:vpLog -join ',') -ne 'PROC:1,PROC:3') { $ok = $false }
        if ($out.Count -ne 2) { $ok = $false }
        if ($out[0] -ne 1 -or $out[1] -ne 3) { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-PipeEaStopEndSkippedFinallyRuns {
    $ok = $true
    try {
        $script:vpBegin = $false
        $script:vpEnd = $false
        $script:vpLog = New-Object System.Collections.Generic.List[string]
        $script:vpDown = New-Object System.Collections.Generic.List[int]
        $script:vpCleanRan = $false
        $script:vpCaughtFqid = 'NONE'
        $script:vpCaughtEx = 'NONE'
        try {
            @(1, 99, 3) | T-VPipe -ErrorAction Stop 2>$null | ForEach-Object { [void]$script:vpDown.Add($_) }
        } catch {
            $script:vpCaughtFqid = Get-FqidHead $_
            $script:vpCaughtEx = [string]($_.Exception.GetType().Name)
        } finally {
            $script:vpCleanRan = $true
        }
        if ($script:vpCaughtFqid -ne 'ParameterArgumentValidationError') { $ok = $false }
        if ($script:vpCaughtEx -ne 'ParameterBindingValidationException') { $ok = $false }
        if ($script:vpBegin -ne $true) { $ok = $false }
        if ($script:vpEnd -ne $false) { $ok = $false }
        if (($script:vpLog -join ',') -ne 'PROC:1') { $ok = $false }
        if (($script:vpDown -join ',') -ne '1') { $ok = $false }
        if ($script:vpCleanRan -ne $true) { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-ValidationMetadataUniformity {
    $ok = $true
    $cases = @(
        @('T-MetaSet', 'Z'),
        @('T-MetaPat', 'Z'),
        @('T-MetaRng', 9),
        @('T-MetaLen', 'a'),
        @('T-MetaScr', 0)
    )
    foreach ($c in $cases) {
        $fname = [string]$c[0]
        try {
            & $fname -X $c[1] | Out-Null
            $ok = $false
        } catch {
            $fqid = $_.FullyQualifiedErrorId
            if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false }
            if ($fqid -ne ("ParameterArgumentValidationError," + $fname)) { $ok = $false }
            if ($_.Exception.GetType().Name -ne 'ParameterBindingValidationException') { $ok = $false }
            if ($_.CategoryInfo.Category.ToString() -ne 'InvalidData') { $ok = $false }
            if ($null -eq $_.Exception.InnerException -or $_.Exception.InnerException.GetType().Name -ne 'ValidationMetadataException') { $ok = $false }
        }
    }
    return [bool]$ok
}

function Test-TransformationVsValidationError {
    $ok = $true
    try {
        try { T-RngInt -N 'not_an_int' | Out-Null; $ok = $false } catch {
            if ((Get-FqidHead $_) -ne 'ParameterArgumentTransformationError') { $ok = $false }
            if ($_.Exception.GetType().Name -ne 'ParameterBindingArgumentTransformationException') { $ok = $false }
            if ($_.CategoryInfo.Category.ToString() -ne 'InvalidData') { $ok = $false }
        }
        try { T-RngInt -N 99 | Out-Null; $ok = $false } catch {
            if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false }
            if ($_.Exception.GetType().Name -ne 'ParameterBindingValidationException') { $ok = $false }
        }
        if ((T-RngInt -N 3) -ne 'N=3') { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-ValueTypeNullCoercionFirst {
    $ok = $true
    try {
        try { T-RngInt -N $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-Rng05 -N $null) -ne 'N=0') { $ok = $false }
        if ((T-NNEInt -N $null) -ne 'N=0') { $ok = $false }
        try { T-NNEObj -V $null | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-ValidateCountVsRangeAndSetArray {
    $ok = $true
    try {
        if ((T-VCnt -S @('a')) -ne 'cnt=1') { $ok = $false }
        if ((T-VCnt -S @('a','b','c')) -ne 'cnt=3') { $ok = $false }
        try { T-VCnt -S @('a','b','c','d') | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        $eStr = [string[]]@()
        try { T-VCnt -S $eStr | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
        if ((T-VSetArr -S @('a','b')) -ne 'a,b') { $ok = $false }
        try { T-VSetArr -S @('a','z') | Out-Null; $ok = $false } catch { if ((Get-FqidHead $_) -ne 'ParameterArgumentValidationError') { $ok = $false } }
    } catch { $ok = $false }
    return [bool]$ok
}

function Test-PipelineBeginParamNotBoundYet {
    $ok = $true
    try {
        $script:pbB = ''
        $script:pbEndRan = $false
        $out = @(@(2, 4, 5) | T-PipeBind -Tag 'X')
        if ($script:pbB -ne 'False|0|X') { $ok = $false }
        if ($script:pbEndRan -ne $true) { $ok = $false }
        if ($out.Count -ne 3 -or $out[0] -ne 2 -or $out[1] -ne 4 -or $out[2] -ne 5) { $ok = $false }
    } catch { $ok = $false }
    return [bool]$ok
}

$results = [ordered]@{
    vscript_empty_and_scalar_truth = (Test-ScriptEmptyAndScalarTruth)
    vscript_multi_output_pollution = (Test-ScriptMultiOutputPollution)
    vscript_sibling_param_order_trap = (Test-SiblingParamOrderTrap)
    pipeline_sc_skips_bad_element = (Test-PipeSilentlyContinueLifecycle)
    pipeline_stop_skips_end_finally = (Test-PipeEaStopEndSkippedFinallyRuns)
    validation_metadata_uniform = (Test-ValidationMetadataUniformity)
    transformation_vs_validation_err = (Test-TransformationVsValidationError)
    value_type_null_coercion_first = (Test-ValueTypeNullCoercionFirst)
    validate_count_vs_range_set_arr = (Test-ValidateCountVsRangeAndSetArray)
    pipeline_begin_param_not_bound = (Test-PipelineBeginParamNotBoundYet)
}

$failed = @()
foreach ($k in $results.Keys) {
    $v = $results[$k]
    if (-not ($v -is [bool] -and $v)) { $failed += $k }
}
if ($failed.Count -gt 0) {
    foreach ($fk in $failed) { Write-Output ("FAILED_KEY=" + $fk) }
    exit 1
}
foreach ($k in $results.Keys) {
    Write-Output ($k + '=true')
}
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
vscript_empty_and_scalar_truth=true
vscript_multi_output_pollution=true
vscript_sibling_param_order_trap=true
pipeline_sc_skips_bad_element=true
pipeline_stop_skips_end_finally=true
validation_metadata_uniform=true
transformation_vs_validation_err=true
value_type_null_coercion_first=true
validate_count_vs_range_set_arr=true
pipeline_begin_param_not_bound=true
```

`ValidateScript` 的返回规则不是要求返回布尔类型，而是把脚本块产生的管道输出按 PowerShell 语言的真值规则转换成布尔值。`vscript_empty_and_scalar_truth=true` 显示：完全没有任何输出的空脚本块失败，输出单个整数 `0`、空字符串或 `$false` 都失败，因为对应单个值的布尔转换结果为 `False`；而输出整数 `1` 或非空字符串 `'nonempty_string'` 都通过验证。`vscript_multi_output_pollution=true` 把多输出时的规则与最坑的副作用返回值对照了出来：PowerShell 对零个输出转布尔为 `False`，对恰好一个对象解包后转该对象的布尔值，而对两个及以上对象的数组一律转为 `True`（实测 `[bool]` 作用于两个 `$false` 组成的数组结果为 `True`，作用于空数组或单个 `$false`、单个空串均为 `False`）。所以 `{ $false; 'extra' }`、`{ $true; $false }`、`{ $false; $false }` 这三个验证块全部通过！更现实的事故来自方法调用返回值：`System.Collections.ArrayList` 的 `.Add()` 方法会返回被插入元素的从 0 开始的索引号，脚本块写一次 `$l.Add(10)` 会把它当作验证结果输出，返回的是索引 `0` 于是按假值判验证失败（脚本里该用例实测被拒绝）；连续写两次 `.Add` 则输出了 `0` 和 `1` 两个值构成二元素数组，反而变成真值通过验证。正确范式是像 `T-VSAddVoid` 那样用 `[void]` 把副作用输出吞掉，最后只输出唯一干净的比较表达式结果（例如检查集合计数或谓词表达式），实测传入 `77` 返回干净的 `AV:77` 通过。

跨参数引用坑在 `vscript_sibling_param_order_trap=true` 中得到了稳定复现。被测函数声明 `param([string]$A, [ValidateScript({ $_ -ne $A })] [string]$B)`，意图是限制 `B` 不等于 `A`：当命令行写 `-A 'x' -B 'x'` 时调用失败，fqid 前缀为 `ParameterArgumentValidationError`；当把顺序调成 `-B 'x' -A 'x'` 时居然通过验证并进入函数体拿到 `'x|x'`；用 `[ordered]` 有序哈希表 splat 按 A 后 B 顺序传同样参数报验证错，按 B 后 A 顺序传则通过并返回 `'x|x'`。当值不同（`x` 与 `y`）时两种顺序都通过并返回对应拼接串。原因是在命令行按顺序提供命名参数时，PowerShell 参数绑定器按遇到的绑定次序逐个绑定并立即执行该参数的验证：`-B` 写在前面时，`B` 的验证脚本执行那一刻 `$A` 还没在当前绑定作用域里赋值，读 `$A` 得到 `$null`，而 `'x' -ne $null` 为真于是放行；等之后 `$A` 也绑上 `'x'` 进入函数体时验证早已结束，最终形成两个相等参数却通过检查的漏洞（前面附加探针也确认验证块内此时 `$A` 确为 null）。正确做法是把跨字段约束移到函数体守卫：示例中的 `T-BodyGuard` 在函数体内判断两参数相等就 `throw 'body_cross_guard'`，不管写 `-B` 在前还是 `-A` 在前都被外层捕获且消息含 `body_cross_guard` 标记，值不同则正常返回（传 `-B 'x' -A 'y'` 时 `$A` 为 `y`、`$B` 为 `x` 故函数体拼接返回 `'OK:y|x'`，再次印证命名参数按名赋值与书写顺序无关）。

管道生命周期两组对比是日常批处理脚本最值钱的设计依据。`pipeline_sc_skips_bad_element=true` 显示 `[CmdletBinding()]` 高级函数把 `ValidateRange(1,5)` 标在 `ValueFromPipeline` 参数上，用 `@(1, 99, 3)` 管道输入并传 `-ErrorAction SilentlyContinue 2>$null` 时：管道输出为 `[1, 3]` 两个元素，`begin` 块执行了（标志为 `True`），`end` 块也执行了（标志为 `True`），`process` 日志精确为 `PROC:1,PROC:3`——非法元素 `99` 在进入 `process` 语句体之前的参数绑定与验证阶段就被拦下，当前迭代被跳过，但因为是按非终止错误处理，下一个合法元素 `3` 照样进入 `process`，收尾 `end` 块照常运行。这与很多人以为参数验证报错会触发 `begin` 失败或让 `end` 失效的直觉完全不同。`pipeline_stop_skips_end_finally=true` 则演示同一管道加上 `-ErrorAction Stop` 并放进外层 `try/catch/finally` 的另一种命运：在元素 `99` 处抛出终止性错误并被外层 `catch` 捕获（`fqid` 前缀 `ParameterArgumentValidationError`、异常类型 `ParameterBindingValidationException`）；`begin` 已经执行过（`True`），但 `end` 块没有被执行（标志保持 `False`）！`process` 与下游处理只跑到第一个合法元素 `1`（内部日志 `PROC:1`，通过下游 `ForEach-Object` 收集的外部列表内容也恰好是 `1`），第三个元素 `3` 再也没被处理，已经执行过的下游副作用并没有回滚。唯一在 `try` 外部兜住执行的是 `finally` 块（`cleanRan` 为 `True`）。这就是在 PS 5.1 里做管道批处理必须把资源释放放进外层 `finally`、而不能只依赖 `end` 块的铁证。

最后五组验证把错误元数据、转换边界、数组约束与 `begin` 状态补齐。`validation_metadata_uniform=true` 对五种常见 `Validate` 属性的失败逐一捕获，确认完整 `FullyQualifiedErrorId` 都精确等于前缀加逗号与函数名（`.Split(',')[0]` 恒为 `ParameterArgumentValidationError`），异常类型名统一为 `ParameterBindingValidationException`，`CategoryInfo.Category` 均为 `InvalidData`，`InnerException` 类型统一是 `ValidationMetadataException`。`transformation_vs_validation_err=true` 显示给 `[int]` 参数传非数字串 `not_an_int` 时抛 fqid 为 `ParameterArgumentTransformationError` 的错误、异常类型 `ParameterBindingArgumentTransformationException`（类别同为 `InvalidData`）；传数字 `99` 转换成功后才报 `ParameterArgumentValidationError`，传合法数字 `3` 正常返回 N=3。`value_type_null_coercion_first=true` 揭示值类型强转发生在验证之前：给 `[int]` 参数传 `$null` 时先被转成 `0`，所以配 `ValidateRange(1,5)` 报验证错，配 `ValidateRange(0,5)` 反而放行返回 N=0；连 `[ValidateNotNullOrEmpty()] [int]` 收 `$null` 也返回 N=0 通过（属性看到的是 `0` 而非 `$null`），而无类型参数配 `ValidateNotNullOrEmpty` 显式收 `$null` 正常拒绝。`validate_count_vs_range_set_arr=true` 证明 `ValidateCount(1,3)` 管的是元素个数：1 个与 3 个元素通过、4 个与类型化空 `[string[]]` 被拒（报 `ParameterArgumentValidationError`，与 `ValidateRange` 允许空数组互补）；`ValidateSet` 标在 `[string[]]` 上逐元素检查，`@('a','b')` 通过而含 `z` 的数组报验证错。收尾的 `pipeline_begin_param_not_bound=true` 验证 `begin` 阶段管道参数尚未绑定：`$PSBoundParameters` 不含 `N`（为 `False`），`$N` 是类型默认值 `0`（即便不在 `ValidateRange` 范围内也不影响 `begin` 执行），命名参数 `$Tag` 已绑定为 `X`；进入 `process` 后 `$N` 才逐个变为 `2`、`4`、`5` 输出，`end` 正常执行。因此逐元素的管道值只能在 `process` 里读，`begin` 只适合放不依赖管道参数的初始化逻辑。

## 注意事项与适用边界

- 中文 Windows 上 PowerShell 5.1 验证失败的 Message 是本地化中文文本，跨进程捕获还可能编码错乱；脚本分支请只断言 FullyQualifiedErrorId 前缀、异常类型名或自定义 ASCII 标记子串。
- 验证属性在参数省略时一律不执行，ValidateNotNullOrEmpty 也拦不住省略的 string 参数；必填约束需配 Parameter(Mandatory) 或函数体判空。
- PS 5.1 没有 ValidateRangeKind 类型与单参 ValidateRange 重载，兼容 5.1 与 7 的脚本请统一写已验证的双参数 ValidateRange(min, max)。
- 管道函数中验证属性对每个管道元素在 process 前独立执行；加 -ErrorAction Stop 会终止整个管道并跳过 end 块，清理逻辑务必放外层 try 的 finally 里并考虑已执行元素不回滚的事实。
