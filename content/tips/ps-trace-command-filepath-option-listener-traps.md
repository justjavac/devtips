---
title: Trace-Command 文件追加、Option 空日志与源名静默失效排坑
slug: ps-trace-command-filepath-option-listener-traps
summary: Trace-Command 照常返回结果但日志追加写入；未知源名留 0 字节日志，读空日志方式不对易抛异常。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-21'
publishedAt: '2026-08-21'
tags:
- powershell
- tracing
- debugging
---

本篇讲解 PowerShell 内置诊断命令 Trace-Command 的表达式与命令两参数集、-Name 跟踪源名称与通配符、-Option 跟踪类别与 -ListenerOption 格式标志、-FilePath 追加写入语义，并配合只读的 Get-TraceSource 帮你把参数绑定等引擎内部行为干净地落到临时日志文件里。

全程安全纪律先说明：脚本不修改任何会话全局跟踪源配置，不使用 -PSHost（它会把带运行时时间戳的跟踪记录直接打到控制台造成噪声与不可重复输出），也不使用 -Debug；所有跟踪输出统一写入临时目录下由唯一文件名指定的日志文件，外层用 try/finally 确保整棵临时目录连同内部所有日志被删除。正常调用用 $ret 或 $null 接住 Trace-Command 的管道输出——它是透明执行被跟踪代码的包装器，表达式本身的返回值会照常从管道发出来，若裸写命令让返回值直接漏进输出流，就会多出莫名其妙的数字行（本套脚本所有非赋值型 Trace-Command 返回值都严格接住）。读日志内容时绝不把原始日志打印到终端，只对文件长度做大小比较或用固定英文子串做 Contains 布尔断言。

参数集与类型签名有几个关键细节：两个参数集按名称排序后是 commandSet,expressionSet，expressionSet 独有 -Expression 脚本块，commandSet 独有 -Command 命令名与 -ArgumentList 实参数组，同时传 -Command 与 -Expression 会因参数集冲突在绑定阶段失败。两个名称相近的开关命名空间不同：-Option 类型是 System.Management.Automation.PSTraceSourceOptions（跟踪类别位标志），-ListenerOption 类型是 System.Diagnostics.TraceOptions（时间戳、调用栈等记录格式）。参数里没有 -PassThru，因为被跟踪代码的结果默认照常返回——所以跑 -Count 5 得 6、用 -Command 配参数数组得 8。

真正让排查者栽跟头的是几处与直觉相反的静默行为。第一，-Name 跟踪源名字拼错不会报错：即便加 -ErrorAction Stop 也照常跑完你的代码并返回正确结果，同时在磁盘上创建一个 0 字节日志文件——开启跟踪后问题不复现或者日志为空，很可能只是源名拼错了一个字母；防御办法是跟踪前先拿只读的 Get-TraceSource -Name 核对源名存在（它对不存在的精确源名反而会抛 TraceSourceNotFound），跟踪后检查日志长度大于 0。第二，-FilePath 是追加（Append）而不是覆盖：对同一文件跑多次或重跑脚本会把旧记录一直往后累加，想要单次干净日志必须每次换文件名或先删旧文件。第三，在 ParameterBinding 源上 -Option 省略或写 All 日志完全相同，而 None、Verbose 等类别值命令本身不抛错却只留 0 字节日志；此时若用 Get-Content -Raw 读空文件再调 .Contains，会因返回 $null 而抛出令人困惑的 InvokeMethodOnNull——这条因果链本篇会用独立脚本给你完整复现并讲透。

## 操作与核心参数

下面核心代码在系统临时目录下自建唯一子目录（名字含随机 Guid 但绝不打印到输出），用 try/finally 包裹并在结束时整目录清理。依次演示透明返回 6 与日志子串检查、未知源名返回 2 且日志 0 字节、-Option None 返回 5 且日志 0 字节、Get-Content -Raw 返回空而 ReadAllText 读取安全、预填 5000 个 A 后追加保留前缀、目录当 FilePath 抛未授权访问、非法 Option 字符串的 FQID。标准输出固定 8 行以 =True 结尾的 ASCII 短行（PowerShell 布尔转字符串首字母大写），连续运行逐字节一致且标准错误为空。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off
function Get-CoreVal { param([int]$Count) return ($Count + 1) }
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_cc0821_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $f1 = Join-Path $tmp 'expr.log'
    $r1 = Trace-Command -Name ParameterBinding -Expression { Get-CoreVal -Count 5 } -FilePath $f1 -ErrorAction Stop
    $t1 = [System.IO.File]::ReadAllText($f1)
    [Console]::Out.WriteLine('expr_ret_eq_6=' + ($r1 -eq 6))
    [Console]::Out.WriteLine('log_has_pb_and_count=' + ($t1.Contains('ParameterBinding') -and $t1.Contains('Count')))
    $fU = Join-Path $tmp 'unk.log'
    $rU = Trace-Command -Name 'NoSuchTraceNameXYZ123' -Expression { 1 + 1 } -FilePath $fU -ErrorAction Stop
    [Console]::Out.WriteLine('unknown_name_ret2_and_zero_log=' + ($rU -eq 2 -and (Get-Item -LiteralPath $fU).Length -eq 0))
    $fN = Join-Path $tmp 'none.log'
    $rN = Trace-Command -Name ParameterBinding -Expression { Get-CoreVal -Count 4 } -Option None -FilePath $fN -ErrorAction Stop
    $rawN = Get-Content -LiteralPath $fN -Raw
    $safeTxt = [System.IO.File]::ReadAllText($fN)
    [Console]::Out.WriteLine('none_opt_ret5_zero_len=' + ($rN -eq 5 -and (Get-Item -LiteralPath $fN).Length -eq 0))
    [Console]::Out.WriteLine('raw_is_null_and_readalltext_safe=' + ($null -eq $rawN -and $safeTxt.Length -eq 0 -and -not $safeTxt.Contains('ParameterBinding')))
    $fA = Join-Path $tmp 'append.log'
    Set-Content -LiteralPath $fA -Value ('A' * 5000) -NoNewline -Encoding Ascii
    $null = Trace-Command -Name ParameterBinding -Expression { Get-CoreVal -Count 1 } -FilePath $fA -ErrorAction Stop
    $ta = [System.IO.File]::ReadAllText($fA)
    [Console]::Out.WriteLine('filepath_appends_keeps_prefix=' + ($ta.StartsWith('A') -and $ta.Length -gt 5000))
    $okDir = $false
    try { $null = Trace-Command -Name ParameterBinding -Expression { 1 } -FilePath $tmp -ErrorAction Stop } catch { $okDir = ($_.Exception.GetType().Name -eq 'UnauthorizedAccessException') }
    [Console]::Out.WriteLine('dir_filepath_err_ok=' + $okDir)
    $okOpt = $false
    try { $null = Trace-Command -Name ParameterBinding -Expression { 1 } -Option 'BadOptXYZ' -FilePath (Join-Path $tmp 'b.log') -ErrorAction Stop } catch { $okOpt = (($_.FullyQualifiedErrorId -split ',')[0]) -eq 'CannotConvertArgumentNoMessage' }
    [Console]::Out.WriteLine('bad_option_fqid_ok=' + $okOpt)
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 参数 / 开关 / 查询 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `-Name` 跟踪源名称 | 指定要跟踪的引擎组件名（字符串或字符串数组），支持通配符 | 未知源名不抛错、代码照跑且返回结果、只生成 0 字节日志；传空数组 @() 抛参数验证异常 |
| `-Expression` 与 `-Command` | 分属 expressionSet 与 commandSet 的执行目标参数 | 同时传入抛 ParameterBindingException（FQID 为 AmbiguousParameterSet）且不执行代码 |
| `-ArgumentList` 参数数组 | commandSet 独有，向 -Command 指定函数按位置传实参 | 传数组 (7, 标签字符串) 给两参函数后按位置绑定返回 8；expressionSet 无此参数 |
| `-Option` 跟踪类别 | 类型为 PSTraceSourceOptions，控制跟踪类别位标志；默认等价 All | 在 ParameterBinding 源上省略与 All 日志等长；None、Verbose、WriteLine 返回正常但日志为 0 字节 |
| `-ListenerOption` 格式标志 | 类型为 TraceOptions（命名空间 System.Diagnostics），附加记录字段 | 配 -Option All 加 Timestamp 后日志严格变长；与 -Option 枚举不可混用，非法字符串绑定报错 |
| `-FilePath` 日志文件路径 | 把跟踪记录写入指定文件而非控制台；追加写入模式 | 不会截断旧内容：预写 5000 个 A 后跟踪仍保留前缀且长度增加；指向已存在目录抛未授权访问异常 |
| `Get-TraceSource` 只读查询 | 列出当前会话跟踪源元数据，支持 -Name 精确名或通配符过滤 | 返回 PSTraceSource 对象；精确查未知名抛 TraceSourceNotFound；总源数随会话变化不可写死 |

## 在自动化脚本里给参数绑定异常做一次性干净跟踪取证

设想线上一个内部工具脚本在调用某个函数时行为异常，怀疑是参数绑定阶段把字符串数字转成了意外类型或可选参数默认值没按预期生效，但业务调用返回码看起来正常。你想用 PowerShell 引擎自带的跟踪把参数绑定过程记录下来，却不希望改动全局会话状态、不希望跟踪记录刷满屏幕，也不希望重复执行后日志越滚越大没法比对。直接凭感觉敲 Trace-Command 很容易遇到四种假阳性：跟踪源名少打一个字母导致代码悄悄跑完却没抓到任何记录；日志文件沿用上次的旧路径导致新旧记录混在一起；为了缩小日志选了 -Option None 以为只看错误，结果文件 0 字节；接着用 Get-Content -Raw 读日志调 .Contains 检查关键字，反而弹出 InvokeMethodOnNull 以为跟踪命令本身崩了。

按本篇实测方法可以分五步建立干净的取证流程。第一步先用只读查询确认跟踪源名精确存在：执行 Get-TraceSource 枚举名称并用 -contains 检查目标名（如 ParameterBinding、TypeConversion），或者直接调 Get-TraceSource -Name <源名> -ErrorAction Stop——实测后者对精确未知名会抛 ItemNotFoundException（FQID 首段 TraceSourceNotFound），能把拼写错误在跑业务代码之前就暴露出来；切记不要断言 Get-TraceSource 的总条数是固定整数，因为会话加载的提供程序不同，总数会出现 25 或 28 等不同结果。第二步创建本次运行专属的唯一临时目录，并给每次跟踪分配全新的日志文件路径（例如递增序号命名），或者重跑前先删除旧日志文件；所有调用都不加 -PSHost，用 $ret 或 $null 接住 Trace-Command 的输出，外层 try/finally 里用 Remove-Item 清理临时目录。

第三步选择参数集与选项：内联用 -Expression（若在 + 右侧调函数必须加括号写成 (Test-DtFn2 -Count 2)），命令加参数数组用 -Command 配 -ArgumentList，两者不同时传。对 ParameterBinding 源省略 -Option 或写 All 可拿到完整日志；若选 ExecutionFlow 这类非空类别，先确认文件长度大于 0 再读文本，避开实测 0 字节的 None、Verbose 等类别。第四步写安全的日志断言：只用 [System.IO.File]::ReadAllText 读文本（0 字节返回非 null 空串，调 .Contains 安全返回 False），结合 Length 阈值判断；断言子串只用实测出现的 ParameterBinding、Count、TypeConversion 等，别猜函数名或所有源名都会出现在文本里。第五步收尾统一删除临时目录。预期结果是源名拼错被预检拦截、每次日志干净独立、空日志不引发二次异常、取证结果可重复验证。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Test-DtFn { param([int]$Count, [string]$Label = 'default') return ($Count + 1) }
function Test-DtFn2 { param([int]$Count) return ($Count + 1) }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_tr_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
    $b1 = $false
    try {
        $cmd = Get-Command Trace-Command -ErrorAction Stop
        $optNames = [Enum]::GetNames([System.Management.Automation.PSTraceSourceOptions]) -join ','
        $loptNames = [Enum]::GetNames([System.Diagnostics.TraceOptions]) -join ','
        $b1 = (
            $cmd.Parameters['Option'].ParameterType.FullName -eq 'System.Management.Automation.PSTraceSourceOptions' -and
            $cmd.Parameters['ListenerOption'].ParameterType.FullName -eq 'System.Diagnostics.TraceOptions' -and
            (($cmd.ParameterSets.Name | Sort-Object) -join ',') -eq 'commandSet,expressionSet' -and
            ($cmd.Parameters.ContainsKey('PassThru') -eq $false) -and
            $optNames -eq 'None,Constructor,Dispose,Finalizer,Method,Property,Delegates,Events,Exception,Lock,Error,Errors,Warning,Verbose,WriteLine,Data,Scope,ExecutionFlow,Assert,All' -and
            $loptNames -eq 'None,LogicalOperationStack,DateTime,Timestamp,ProcessId,ThreadId,Callstack'
        )
    } catch { $b1 = $false }

    $b2 = $false
    try {
        $f1 = Join-Path $tmp 'expr.log'
        $out = Trace-Command -Name ParameterBinding -Expression { Test-DtFn -Count 5 } -FilePath $f1 -ErrorAction Stop
        $t1 = [System.IO.File]::ReadAllText($f1)
        $b2 = (
            ($out -is [int]) -and ($out -eq 6) -and ($out.GetType().Name -eq 'Int32') -and
            (Test-Path -LiteralPath $f1) -and ((Get-Item -LiteralPath $f1).Length -gt 500) -and
            $t1.Contains('ParameterBinding') -and $t1.Contains('Count') -and (-not $t1.Contains('Test-DtFn'))
        )
    } catch { $b2 = $false }

    $b3 = $false
    try {
        $fc = Join-Path $tmp 'cmd.log'
        $outC = Trace-Command -Name ParameterBinding,Invocation -Command 'Test-DtFn' -ArgumentList @(7, 'lbl') -FilePath $fc -ErrorAction Stop
        $tc = [System.IO.File]::ReadAllText($fc)
        $b3 = (
            ($outC -is [int]) -and ($outC -eq 8) -and ((Get-Item -LiteralPath $fc).Length -gt 500) -and
            $tc.Contains('ParameterBinding') -and (-not $tc.Contains('Invocation'))
        )
    } catch { $b3 = $false }

    $b4 = $false
    try {
        $mU = Join-Path $tmp 'm_unk.txt'
        $fU = Join-Path $tmp 'unk.log'
        $retU = $null
        $threwU = $false
        try {
            $retU = Trace-Command -Name 'NoSuchTraceNameXYZ123' -Expression { Set-Content -LiteralPath $mU -Value 'ran' -ErrorAction Stop; 1 + 1 } -FilePath $fU -ErrorAction Stop
        } catch { $threwU = $true }
        $b4 = (
            (-not $threwU) -and ($retU -eq 2) -and ($null -ne $retU) -and
            (Test-Path -LiteralPath $mU) -and (Test-Path -LiteralPath $fU) -and
            ((Get-Item -LiteralPath $fU).Length -eq 0)
        )
    } catch { $b4 = $false }

    $b5 = $false
    try {
        $mE = Join-Path $tmp 'm_empty.txt'
        $exT = ''
        $exF = ''
        try {
            $null = Trace-Command -Name @() -Expression { Set-Content -LiteralPath $mE -Value 'ran' -ErrorAction Stop } -FilePath (Join-Path $tmp 'empty.log') -ErrorAction Stop
        } catch {
            $exT = $_.Exception.GetType().Name
            $exF = ($_.FullyQualifiedErrorId -split ',')[0]
        }
        $b5 = (
            $exT -eq 'ParameterBindingValidationException' -and
            $exF -eq 'ParameterArgumentValidationErrorEmptyArrayNotAllowed' -and
            (-not (Test-Path -LiteralPath $mE))
        )
    } catch { $b5 = $false }

    $b6 = $false
    try {
        $fw = Join-Path $tmp 'wild.log'
        $outW = Trace-Command -Name 'Param*' -Expression { Test-DtFn -Count 3 } -FilePath $fw -ErrorAction Stop
        $tw = [System.IO.File]::ReadAllText($fw)
        $b6 = (
            ($outW -is [int]) -and ($outW -eq 4) -and ((Get-Item -LiteralPath $fw).Length -gt 500) -and
            $tw.Contains('ParameterBinding')
        )
    } catch { $b6 = $false }

    $b7 = $false
    try {
        $fm = Join-Path $tmp 'multi.log'
        $rM = Trace-Command -Name @('ParameterBinding', 'TypeConversion') -Expression { ([int]'123') + (Test-DtFn2 -Count 2) } -Option All -FilePath $fm -ErrorAction Stop
        $tm = [System.IO.File]::ReadAllText($fm)
        $b7 = (
            ($rM -is [int]) -and ($rM -eq 126) -and ((Get-Item -LiteralPath $fm).Length -gt 200) -and
            $tm.Contains('TypeConversion') -and $tm.Contains('ParameterBinding')
        )
    } catch { $b7 = $false }

    $b8 = $false
    try {
        $fo = Join-Path $tmp 'omit.log'
        $fa = Join-Path $tmp 'all.log'
        $rO = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -FilePath $fo -ErrorAction Stop
        $rA = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -FilePath $fa -ErrorAction Stop
        $lenO = (Get-Item -LiteralPath $fo).Length
        $lenA = (Get-Item -LiteralPath $fa).Length
        $to = [System.IO.File]::ReadAllText($fo)
        $ta = [System.IO.File]::ReadAllText($fa)
        $b8 = (
            ($rO -eq 5) -and ($rA -eq 5) -and ($lenO -gt 200) -and ($lenA -gt 200) -and
            ($lenO -eq $lenA) -and $to.Contains('ParameterBinding') -and $ta.Contains('ParameterBinding') -and
            $to.Contains('Count') -and $ta.Contains('Count')
        )
    } catch { $b8 = $false }

    $b9 = $false
    try {
        $fRef = Join-Path $tmp 'ref_once.log'
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -FilePath $fRef -ErrorAction Stop
        $lenOnce = (Get-Item -LiteralPath $fRef).Length
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -FilePath $fRef -ErrorAction Stop
        $lenTwice = (Get-Item -LiteralPath $fRef).Length
        $fPre = Join-Path $tmp 'pre.log'
        Set-Content -LiteralPath $fPre -Value ('A' * 5000) -NoNewline -Encoding Ascii
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -FilePath $fPre -ErrorAction Stop
        $preTxt = [System.IO.File]::ReadAllText($fPre)
        $b9 = (
            ($lenOnce -gt 200) -and ($lenTwice -gt $lenOnce) -and
            ($preTxt.Length -gt 5000) -and $preTxt.StartsWith('A') -and
            ($preTxt.Length -eq (5000 + $lenOnce))
        )
    } catch { $b9 = $false }

    $b10 = $false
    try {
        $allSrc = @(Get-TraceSource -ErrorAction Stop)
        $names = @($allSrc | ForEach-Object { $_.Name })
        $pbList = @($allSrc | Where-Object { $_.Name -eq 'ParameterBinding' })
        $pbSrc = $pbList[0]
        $srcProps = ($pbSrc.PSObject.Properties.Name | Sort-Object) -join ','
        $gExact = @(Get-TraceSource -Name ParameterBinding -ErrorAction Stop)
        $gWild = @(Get-TraceSource -Name 'Param*' -ErrorAction Stop)
        $gExT = ''
        $gExF = ''
        try {
            $null = Get-TraceSource -Name 'NoSuchSrcXYZ987' -ErrorAction Stop
        } catch {
            $gExT = $_.Exception.GetType().Name
            $gExF = ($_.FullyQualifiedErrorId -split ',')[0]
        }
        $b10 = (
            $allSrc.Count -gt 0 -and ($allSrc[0].GetType().Name -eq 'PSTraceSource') -and
            ($names -contains 'ParameterBinding') -and ($names -contains 'TypeConversion') -and ($names -contains 'CommandDiscovery') -and
            ($pbList.Count -ge 1) -and ($pbSrc.Options.ToString() -eq 'None') -and
            ($srcProps -eq 'Attributes,Description,Listeners,Name,Options,Switch') -and
            ($gExact.Count -ge 1) -and ($gExact[0].Name -eq 'ParameterBinding') -and
            ($gWild.Count -ge 1) -and
            ($gExT -eq 'ItemNotFoundException' -and $gExF -eq 'TraceSourceNotFound')
        )
    } catch { $b10 = $false }

    $results = [ordered]@{
        param_types_and_sets_ok = $b1
        expression_transparent_return_ok = $b2
        command_argument_list_ok = $b3
        unknown_name_silent_zero_log_ok = $b4
        empty_name_array_validation_ok = $b5
        wildcard_name_expansion_ok = $b6
        multi_source_typeconversion_ok = $b7
        option_default_equals_all_ok = $b8
        filepath_append_not_overwrite_ok = $b9
        get_trace_source_metadata_ok = $b10
    }
    $failed = @()
    foreach ($kv in $results.GetEnumerator()) {
        if ($kv.Value -ne $true) { $failed += $kv.Key }
    }
    if ($results.Count -ne 10 -or $failed.Count -ne 0) {
        throw ('FAILED_KEYS:' + ($failed -join ','))
    }
    foreach ($kv in $results.GetEnumerator()) {
        [Console]::Out.WriteLine($kv.Key + '=true')
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
param_types_and_sets_ok=true
expression_transparent_return_ok=true
command_argument_list_ok=true
unknown_name_silent_zero_log_ok=true
empty_name_array_validation_ok=true
wildcard_name_expansion_ok=true
multi_source_typeconversion_ok=true
option_default_equals_all_ok=true
filepath_append_not_overwrite_ok=true
get_trace_source_metadata_ok=true
```

![Trace-Command 文件追加、Option 空日志与源名静默失效排坑 终端实测输出截图](/images/ps-trace-command-filepath-option-listener-traps-output.png)

第 1 行 `param_types_and_sets_ok=true` 核对两个相近却不同命名空间的枚举类型：Option 参数类型全名为 System.Management.Automation.PSTraceSourceOptions，ListenerOption 为 System.Diagnostics.TraceOptions；参数集排序后是 commandSet,expressionSet，且不存在 PassThru 开关。脚本还逐字断言两个枚举名列表与实测顺序完全一致。 第 2 行 `expression_transparent_return_ok=true` 验证透明包装定位：Trace-Command -Expression 跑 Test-DtFn -Count 5 后返回值精确为整数 6 且类型名是 Int32；日志文件存在、长度大于 500 字节，含 ParameterBinding 与参数名 Count，但不含函数名字符串 Test-DtFn——所以断言日志内容只能用验证过的子串。 第 3 行 `command_argument_list_ok=true` 验证另一参数集 commandSet：用 -Command 指定已定义函数名 Test-DtFn、-ArgumentList 传数组 (7, 'lbl')，按 param 位置依次绑定参数后返回 7 + 1 = 8；日志长度大于 500 且含 ParameterBinding，但不包含字面子串 Invocation。

第 4 行 `unknown_name_silent_zero_log_ok=true` 是最反直觉的静默坑：-Name 传拼错的 NoSuchTraceNameXYZ123（即使加 -ErrorAction Stop）也不抛异常，表达式照常执行返回 2，脚本内 marker 标记文件确实被创建（证明代码真跑了），而跟踪日志文件被创建但字节长度精确为 0。 第 5 行 `empty_name_array_validation_ok=true` 对照空数组参数验证：-Name @() 在参数绑定验证阶段即被拒绝，捕获到异常类名 ParameterBindingValidationException，FullyQualifiedErrorId 逗号前首段为 ParameterArgumentValidationErrorEmptyArrayNotAllowed，且 marker 文件未创建——表达式根本没有执行。

第 6 行 `wildcard_name_expansion_ok=true` 证明 -Name 支持通配符展开：写 Param* 匹配到参数绑定相关跟踪源，表达式 Test-DtFn -Count 3 返回 4，日志文件长度大于 500 且文本包含 ParameterBinding。需要覆盖一族引擎组件而不确定全部源名时通配符很方便，但仍应核对日志非空。 第 7 行 `multi_source_typeconversion_ok=true` 联合跟踪 ParameterBinding 与 TypeConversion：表达式写 ([int]'123') + (Test-DtFn2 -Count 2)（注意右侧函数调用必须加括号，否则解析器报缺少值表达式），返回值是 123 + (2 + 1) = 126，日志长度大于 200 且同时含 TypeConversion 和 ParameterBinding 子串。 第 8 行 `option_default_equals_all_ok=true` 对比省略 -Option 与显式 -Option All：同一表达式 Test-DtFn2 -Count 4 下两次都正常成功、返回值均为 5，两份日志长度都大于 200 且两次字节长度相等（lenOmit 等于 lenAll），两份文本都包含 ParameterBinding 和 Count。在 ParameterBinding 源上省略与 All 等价是最稳的全量配置。

第 9 行 `filepath_append_not_overwrite_ok=true` 实测文件追加而非覆盖：同一文件连续跟踪两次后长度严格变大（lenTwice 大于 lenOnce）；另建文件先用 Ascii 无换行预写 5000 个字母 A 再执行跟踪，读回全文长度大于 5000、StartsWith('A') 为 True，且长度恰好等于 5000 加上单次干净日志的增量长度，原前缀原封不动。 第 10 行 `get_trace_source_metadata_ok=true` 用只读查询建立防御手段：Get-TraceSource 返回对象类型为 PSTraceSource，排序后的 PS 属性名精确为 Attributes,Description,Listeners,Name,Options,Switch；脚本只用 -contains 核对具体源名存在而不断言总数量，并确认 ParameterBinding 的 Options 默认字符串为 None。

## 常见报错与排查对照

下面这张排查表把 Trace-Command 在参数绑定、源名匹配、跟踪类别、日志读取与文件路径上的高频异常和静默失效现象集中列出，异常类名与 FQID 首段均来自 PS 5.1 本机实测。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 日志文件 0 字节但代码正常返回结果 | 跟踪源名拼错或该源在当前类别下无输出（如 None 类别） | 先用 Get-TraceSource -Name 预检源名；调 ParameterBinding 时省略 -Option 或写 All 并断言文件非空 |
| RuntimeException（FQID InvokeMethodOnNull） | 用 Get-Content -Raw 读 0 字节日志得到 $null 后调用 .Contains 方法 | 改用 [IO.File]::ReadAllText 读日志（空文件返回非 null 空串），或先判断文件长度大于 0 再读 |
| ParameterArgumentValidationErrorEmptyArrayNotAllowed | -Name 传入空数组 @()，触发非空数组参数验证规则 | 传入至少一个有效源名字符串；动态拼源名数组时先判空再调用 Trace-Command |
| ParameterBindingException: AmbiguousParameterSet | 同一次调用同时传了 -Expression 与 -Command 导致参数集冲突 | 二选一：跑脚本块用 -Expression，跑命令名加参数用 -Command 配 -ArgumentList |
| ParameterBindingException: CannotConvertArgumentNoMessage | 把任意拼错的字符串传给 -Option 或 -ListenerOption，枚举转换失败 | 用 [Enum]::GetNames 核对合法枚举名；这类失败发生在绑定阶段，表达式不会执行 |
| UnauthorizedAccessException: FileListenerPathResolutionFailed | -FilePath 指向了一个已存在的目录而不是具体文件路径 | 给 FilePath 传目录下的具体日志文件名；该失败同样发生在表达式执行之前 |
| 同源嵌套跟踪抛 ObjectDisposedException 或路径解析失败 | 在被跟踪源自身的表达式里又嵌套调用同名源的 Trace-Command | 避免同源嵌套跟踪；诊断包装函数内部再跑跟踪时拆成互不嵌套的单次调用并各用独立新文件 |

## 参数绑定阶段拦截时机与同源嵌套跟踪的状态陷阱

进阶脚本深挖 Trace-Command 的执行时机与状态细节：区分哪些失败发生在参数绑定或监听器初始化阶段从而根本没跑你的表达式，实测各 -Option 类别在 ParameterBinding 源上产生的零字节与非空日志矩阵，复现空日志经 Get-Content -Raw 诱发 InvokeMethodOnNull 的完整链条，并固定调用顺序验证同源嵌套跟踪的两种异常结果与事后恢复能力。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Test-DtFn { param([int]$Count, [string]$Label = 'default') return ($Count + 1) }
function Test-DtFn2 { param([int]$Count) return ($Count + 1) }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_tr_' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
    $b1 = $false
    try {
        $allOk = $true
        foreach ($mode in @('None', 'Verbose', 'WriteLine', 'Method', 'Data')) {
            $fp = Join-Path $tmp ('zero_' + $mode + '.log')
            $r = $null
            $err = $false
            try {
                $r = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option $mode -FilePath $fp -ErrorAction Stop
            } catch { $err = $true }
            if ($err -or ($r -ne 5) -or (-not (Test-Path -LiteralPath $fp)) -or ((Get-Item -LiteralPath $fp).Length -ne 0)) {
                $allOk = $false
            }
        }
        $b1 = [bool]$allOk
    } catch { $b1 = $false }

    $b2 = $false
    try {
        $fz = Join-Path $tmp 'trap_none.log'
        $rz = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option None -FilePath $fz -ErrorAction Stop
        $raw = Get-Content -LiteralPath $fz -Raw
        $isRawNull = ($null -eq $raw)
        $invExT = ''
        $invExF = ''
        try {
            $null = $raw.Contains('ParameterBinding')
        } catch {
            $invExT = $_.Exception.GetType().Name
            $invExF = ($_.FullyQualifiedErrorId -split ',')[0]
        }
        $txtSafe = [System.IO.File]::ReadAllText($fz)
        $safeContains = $txtSafe.Contains('ParameterBinding')
        $b2 = (
            ($rz -eq 5) -and ((Get-Item -LiteralPath $fz).Length -eq 0) -and $isRawNull -and
            ($invExT -eq 'RuntimeException') -and ($invExF -eq 'InvokeMethodOnNull') -and
            ($null -ne $txtSafe) -and ($txtSafe.Length -eq 0) -and ($safeContains -eq $false)
        )
    } catch { $b2 = $false }

    $b3 = $false
    try {
        $fe = Join-Path $tmp 'exec_flow.log'
        $re = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option ExecutionFlow -FilePath $fe -ErrorAction Stop
        $te = [System.IO.File]::ReadAllText($fe)
        $b3 = (
            ($re -eq 5) -and ((Get-Item -LiteralPath $fe).Length -gt 0) -and
            $te.Contains('ParameterBinding')
        )
    } catch { $b3 = $false }

    $b4 = $false
    try {
        $fBase = Join-Path $tmp 'lbase.log'
        $fTs = Join-Path $tmp 'lts.log'
        $fLn = Join-Path $tmp 'lnone.log'
        $rBase = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -FilePath $fBase -ErrorAction Stop
        $rTs = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -ListenerOption Timestamp -FilePath $fTs -ErrorAction Stop
        $rLn = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -Option All -ListenerOption None -FilePath $fLn -ErrorAction Stop
        $d1 = (Get-Item -LiteralPath $fBase).Length
        $d2 = (Get-Item -LiteralPath $fTs).Length
        $dN = (Get-Item -LiteralPath $fLn).Length
        $tTs = [System.IO.File]::ReadAllText($fTs)
        $b4 = (
            ($rBase -eq 5) -and ($rTs -eq 5) -and ($rLn -eq 5) -and
            ($d1 -gt 200) -and ($d2 -gt $d1) -and ($dN -gt 200) -and
            $tTs.Contains('ParameterBinding')
        )
    } catch { $b4 = $false }

    $b5 = $false
    try {
        $mOpt = Join-Path $tmp 'm_opt.txt'
        $mL = Join-Path $tmp 'm_lopt.txt'
        $mC = Join-Path $tmp 'm_conf.txt'
        $tO = ''; $fO = ''
        $tL = ''; $fL = ''
        $tC = ''; $fC = ''
        try {
            $null = Trace-Command -Name ParameterBinding -Expression { Set-Content -LiteralPath $mOpt -Value 'ran' -ErrorAction Stop } -FilePath (Join-Path $tmp 'bo.log') -Option 'NotAnOptionXYZ' -ErrorAction Stop
        } catch { $tO = $_.Exception.GetType().Name; $fO = ($_.FullyQualifiedErrorId -split ',')[0] }
        try {
            $null = Trace-Command -Name ParameterBinding -Expression { Set-Content -LiteralPath $mL -Value 'ran' -ErrorAction Stop } -FilePath (Join-Path $tmp 'blo.log') -ListenerOption 'NotAListenerOptXYZ' -ErrorAction Stop
        } catch { $tL = $_.Exception.GetType().Name; $fL = ($_.FullyQualifiedErrorId -split ',')[0] }
        try {
            $null = Trace-Command -Name ParameterBinding -Command 'Test-DtFn' -ArgumentList @(1) -Expression { Set-Content -LiteralPath $mC -Value 'ran' -ErrorAction Stop } -FilePath (Join-Path $tmp 'bc.log') -ErrorAction Stop
        } catch { $tC = $_.Exception.GetType().Name; $fC = ($_.FullyQualifiedErrorId -split ',')[0] }
        $b5 = (
            ($tO -eq 'ParameterBindingException' -and $fO -eq 'CannotConvertArgumentNoMessage') -and
            ($tL -eq 'ParameterBindingException' -and $fL -eq 'CannotConvertArgumentNoMessage') -and
            ($tC -eq 'ParameterBindingException' -and $fC -eq 'AmbiguousParameterSet') -and
            (-not (Test-Path -LiteralPath $mOpt)) -and
            (-not (Test-Path -LiteralPath $mL)) -and
            (-not (Test-Path -LiteralPath $mC))
        )
    } catch { $b5 = $false }

    $b6 = $false
    try {
        $mDir = Join-Path $tmp 'm_dir.txt'
        $tD = ''; $fD = ''
        try {
            $null = Trace-Command -Name ParameterBinding -Expression { Set-Content -LiteralPath $mDir -Value 'ran' -ErrorAction Stop } -FilePath $tmp -ErrorAction Stop
        } catch { $tD = $_.Exception.GetType().Name; $fD = ($_.FullyQualifiedErrorId -split ',')[0] }
        $b6 = (
            ($tD -eq 'UnauthorizedAccessException') -and
            ($fD -eq 'FileListenerPathResolutionFailed') -and
            (-not (Test-Path -LiteralPath $mDir)) -and
            ((Get-Item -LiteralPath $tmp).PSIsContainer -eq $true)
        )
    } catch { $b6 = $false }

    $b7 = $false
    try {
        $fRep = Join-Path $tmp 'rep_same.log'
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn -Count 2 } -FilePath $fRep -ErrorAction Stop
        $l1 = (Get-Item -LiteralPath $fRep).Length
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn -Count 2 } -FilePath $fRep -ErrorAction Stop
        $l2 = (Get-Item -LiteralPath $fRep).Length
        $fFreshA = Join-Path $tmp 'fresh_a.log'
        $fFreshB = Join-Path $tmp 'fresh_b.log'
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn -Count 2 } -FilePath $fFreshA -ErrorAction Stop
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn -Count 2 } -FilePath $fFreshB -ErrorAction Stop
        $la = (Get-Item -LiteralPath $fFreshA).Length
        $lb = (Get-Item -LiteralPath $fFreshB).Length
        $b7 = (
            ($l1 -gt 200) -and ($l2 -gt $l1) -and
            ($la -gt 200) -and ($la -eq $lb)
        )
    } catch { $b7 = $false }

    $b8 = $false
    try {
        $nf = Join-Path $tmp 'nest_outer.log'
        $if = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_nin_' + $PID + '.log')
        $env:DT_TRACE_NEST_IN_0821 = $if
        $nT = ''; $nF = ''
        try {
            $null = Trace-Command -Name ParameterBinding -Option All -Expression { Trace-Command -Name ParameterBinding -Expression { 1 + 1 } -Option All -FilePath $env:DT_TRACE_NEST_IN_0821 -ErrorAction Stop } -FilePath $nf -ErrorAction Stop
        } catch {
            $nT = $_.Exception.GetType().Name
            $nF = ($_.FullyQualifiedErrorId -split ',')[0]
        } finally {
            [Environment]::SetEnvironmentVariable('DT_TRACE_NEST_IN_0821', $null, 'Process')
        }
        $pbInnerExisted = Test-Path -LiteralPath $if

        $nf2 = Join-Path $tmp 'nest_tc_outer.log'
        $if2 = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_ntc_' + $PID + '.log')
        $env:DT_TRACE_NEST_TC_0821 = $if2
        $tT = ''; $tF = ''
        try {
            $null = Trace-Command -Name TypeConversion -Option All -Expression { Trace-Command -Name TypeConversion -Expression { [int]'5' } -Option All -FilePath $env:DT_TRACE_NEST_TC_0821 -ErrorAction Stop } -FilePath $nf2 -ErrorAction Stop
        } catch {
            $tT = $_.Exception.GetType().Name
            $tF = ($_.FullyQualifiedErrorId -split ',')[0]
        } finally {
            [Environment]::SetEnvironmentVariable('DT_TRACE_NEST_TC_0821', $null, 'Process')
        }
        $tcOuterEx = Test-Path -LiteralPath $nf2
        $tcInnerEx = Test-Path -LiteralPath $if2
        Remove-Item -LiteralPath $if2 -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $if -Force -ErrorAction SilentlyContinue
        $cleanupOk = (-not (Test-Path -LiteralPath $if2)) -and (-not (Test-Path -LiteralPath $if))

        $fAfterPb = Join-Path $tmp 'after_nest_pb.log'
        $fAfterTc = Join-Path $tmp 'after_nest_tc.log'
        $rAfterPb = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 4 } -FilePath $fAfterPb -ErrorAction Stop
        $rAfterTc = Trace-Command -Name TypeConversion -Expression { [int]'123' } -Option All -FilePath $fAfterTc -ErrorAction Stop
        $b8 = (
            ($nT -eq 'UnauthorizedAccessException') -and ($nF -eq 'FileListenerPathResolutionFailed') -and
            (-not (Test-Path -LiteralPath $nf)) -and (-not $pbInnerExisted) -and
            ($tT -eq 'ObjectDisposedException') -and ($tF -eq 'System.ObjectDisposedException') -and
            $tcOuterEx -and $tcInnerEx -and $cleanupOk -and
            ($rAfterPb -eq 5) -and ((Get-Item -LiteralPath $fAfterPb).Length -gt 200) -and
            ($rAfterTc -eq 123) -and ((Get-Item -LiteralPath $fAfterTc).Length -gt 0)
        )
    } catch { $b8 = $false }

    $b9 = $false
    try {
        $cmdSetInfo = Get-Command Trace-Command -ErrorAction Stop
        $psExpr = $cmdSetInfo.ParameterSets | Where-Object { $_.Name -eq 'expressionSet' } | Select-Object -First 1
        $psCmd = $cmdSetInfo.ParameterSets | Where-Object { $_.Name -eq 'commandSet' } | Select-Object -First 1
        $eParams = @($psExpr.Parameters | ForEach-Object { $_.Name })
        $cParams = @($psCmd.Parameters | ForEach-Object { $_.Name })
        $b9 = (
            ($eParams -contains 'Expression') -and ($cParams -notcontains 'Expression') -and
            ($cParams -contains 'Command') -and ($cParams -contains 'ArgumentList') -and
            ($eParams -notcontains 'Command') -and ($eParams -notcontains 'ArgumentList') -and
            ($eParams -contains 'FilePath') -and ($cParams -contains 'FilePath') -and
            ($eParams -contains 'ListenerOption') -and ($cParams -contains 'Option')
        )
    } catch { $b9 = $false }

    $b10 = $false
    try {
        $allSrc = @(Get-TraceSource -ErrorAction Stop)
        $names = @($allSrc | ForEach-Object { $_.Name })
        $pbList = @($allSrc | Where-Object { $_.Name -eq 'ParameterBinding' })
        $pbSrc = $pbList[0]
        $null = Trace-Command -Name ParameterBinding -Expression { Test-DtFn2 -Count 1 } -FilePath (Join-Path $tmp 'readonly_check.log') -ErrorAction Stop
        $namesAfter = @(Get-TraceSource -ErrorAction Stop | ForEach-Object { $_.Name })
        $gParamExact = @(Get-TraceSource -Name ParameterBinding -ErrorAction Stop)
        $gParamNames = @($gParamExact | ForEach-Object { $_.Name })
        $b10 = (
            ($names.Count -gt 0) -and ($namesAfter -contains 'ParameterBinding') -and
            ($pbList.Count -ge 1) -and ($gParamNames -contains 'ParameterBinding') -and
            ($pbSrc.Options.ToString() -eq 'None') -and ($pbSrc.Name -eq 'ParameterBinding') -and
            ($pbSrc.Description.Length -gt 0) -and
            ($namesAfter -contains 'TypeConversion') -and
            ($names -contains 'CommandSearch') -and ($names -contains 'PathResolution') -and ($names -contains 'SessionState')
        )
    } catch { $b10 = $false }

    $results = [ordered]@{
        option_zero_byte_matrix_ok = $b1
        get_content_raw_empty_trap_ok = $b2
        option_executionflow_nonempty_ok = $b3
        listener_option_timestamp_larger_ok = $b4
        binding_failures_skip_expression_ok = $b5
        filepath_directory_rejected_ok = $b6
        same_filepath_append_accumulates_ok = $b7
        nested_trace_history_outcomes_ok = $b8
        parameter_set_membership_ok = $b9
        trace_source_readonly_preservation_ok = $b10
    }
    $failed = @()
    foreach ($kv in $results.GetEnumerator()) {
        if ($kv.Value -ne $true) { $failed += $kv.Key }
    }
    if ($results.Count -ne 10 -or $failed.Count -ne 0) {
        throw ('FAILED_KEYS:' + ($failed -join ','))
    }
    foreach ($kv in $results.GetEnumerator()) {
        [Console]::Out.WriteLine($kv.Key + '=true')
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
option_zero_byte_matrix_ok=true
get_content_raw_empty_trap_ok=true
option_executionflow_nonempty_ok=true
listener_option_timestamp_larger_ok=true
binding_failures_skip_expression_ok=true
filepath_directory_rejected_ok=true
same_filepath_append_accumulates_ok=true
nested_trace_history_outcomes_ok=true
parameter_set_membership_ok=true
trace_source_readonly_preservation_ok=true
```

第 1 行 `option_zero_byte_matrix_ok=true` 记录实测矩阵：在 -Name ParameterBinding 下分别传 -Option None、Verbose、WriteLine、Method、Data，命令本身全部不抛错且表达式返回 5，但产出的日志文件都真实存在且字节长度精确为 0。这些类别标志没有启用 ParameterBinding 默认输出路径的跟踪事件。 第 2 行 `get_content_raw_empty_trap_ok=true` 揭开 InvokeMethodOnNull 的真正来源：上一条那种 0 字节日志若用 Get-Content -Raw 读取，PS 5.1 返回的是 $null 而不是空字符串；对 $null 调用 .Contains('ParameterBinding') 立刻在内部捕获到 RuntimeException 且 FQID 首段为 InvokeMethodOnNull。改用 [System.IO.File]::ReadAllText 则返回非 null 的 0 长度空串，调用 .Contains 安全返回 False。 第 3 行 `option_executionflow_nonempty_ok=true` 给出能抓到日志的子集选择：传 -Option ExecutionFlow 时命令正常返回 5，日志文件长度大于 0 且内容包含 ParameterBinding。结合 basic 的默认与 All 结果可知：调试参数绑定问题优先省略 -Option 或写 All，需要精简类别时用 ExecutionFlow 这类实测非空的选项。

第 4 行 `listener_option_timestamp_larger_ok=true` 对比监听器格式标志：同一表达式加 -Option All -ListenerOption Timestamp 后日志长度严格大于默认 All 的长度（时间戳字段附加到每条记录），两份长度都大于 200 且新日志含 ParameterBinding；显式传 -ListenerOption None 也正常执行返回 5 且日志大于 200 字节。 第 5 行 `binding_failures_skip_expression_ok=true` 用三个独立标记文件证明「参数绑定阶段失败则不执行表达式」：非法 -Option 字符串与非法 -ListenerOption 字符串都抛 ParameterBindingException（FQID 首段 CannotConvertArgumentNoMessage）；同时传 -Command 与 -Expression 触发参数集冲突，抛 ParameterBindingException（FQID 首段 AmbiguousParameterSet）。三次捕获后三个 marker 文件 Test-Path 全部为 False。

第 6 行 `filepath_directory_rejected_ok=true` 测试 -FilePath 指向已存在目录的路径：抛出 UnauthorizedAccessException，FQID 首段精确为 FileListenerPathResolutionFailed；关键细节是表达式里写 marker 文件的语句同样未执行（Test-Path 为 False），说明文件监听器路径初始化发生在被跟踪表达式运行之前。目录本身仍完好保持为文件夹。 第 7 行 `same_filepath_append_accumulates_ok=true` 进一步交叉确认累积效应：同一文件连续两次跟踪后第二次长度大于第一次；而两次独立用新路径跑完全相同的跟踪参数时，两个新日志文件长度相等且都大于 200。工程结论很直接：循环跟踪或重跑脚本时务必每次换新文件名或先删旧日志，避免旧记录混入干扰长度与内容判断。 第 8 行 `nested_trace_history_outcomes_ok=true` 固定脚本精确顺序验证同源嵌套的非重入性与历史依赖：在 ParameterBinding 已被多次跟踪及失败调用后做同源嵌套，捕获到 UnauthorizedAccessException（FQID 首段 FileListenerPathResolutionFailed），内外层日志均未创建；随后立刻对本次会话尚未跟踪过的 TypeConversion 做首次同源嵌套，捕获到 ObjectDisposedException（FQID 首段 System.ObjectDisposedException），内外层日志文件都已创建（脚本随后删除并确认清理成功）。为避免内层脚本块直接引用外层路径变量产生作用域歧义，内层 FilePath 通过环境变量传入并在 finally 中清除进程环境变量；两组嵌套失败后同进程再跑普通非嵌套跟踪，ParameterBinding 返回 5 且日志大于 200、TypeConversion 返回 123 且日志非空，证明会话能够正常恢复未被永久污染。受控对照中若该源此前仅有干净普通跟踪历史，同源嵌套则稳定抛 ObjectDisposedException——因此同源嵌套本身绝不可依赖，工程包装时务必避免。

第 9 行 `parameter_set_membership_ok=true` 从参数集定义层面核对互斥边界：expressionSet 含 Expression 而不含 Command 或 ArgumentList；commandSet 含 Command 与 ArgumentList 而不含 Expression；FilePath、Option、ListenerOption 等公共参数在两个参数集中都存在。因此同时传 -Expression 和 -Command 必然在绑定阶段触发 AmbiguousParameterSet 冲突。 第 10 行 `trace_source_readonly_preservation_ok=true` 验证只读辅助查询不干扰跟踪源：执行一次普通跟踪前后，用 Get-TraceSource 枚举出的名称列表都包含 ParameterBinding 与 TypeConversion，以及 CommandSearch、PathResolution、SessionState；按 -Name 精确查 ParameterBinding 与在完整列表中过滤得到的结果一致，Options 默认仍为 None，Description 非空——全程只读查询，从未改动全局跟踪源配置。

## 注意事项与适用边界

- 未知 -Name 跟踪源静默放行代码并产出 0 字节日志，而非法 -Option/-ListenerOption 值、空数组 -Name、参数集冲突和目录 -FilePath 都在执行表达式前失败；两者后果截然不同。
- PS 5.1 的 Get-Content -Raw 读 0 字节日志返回 $null，直接调 .Contains 会抛 InvokeMethodOnNull；改用 [IO.File]::ReadAllText 读取空串更安全。
- -FilePath 永远是追加而非覆盖，重跑或循环跟踪写同一路径会混入旧记录；每次用新文件名或先删除旧文件，并在 finally 中清理临时目录，绝不打印含环境信息的原始日志。
- 只用只读的 Get-TraceSource 查源元数据，不改会话全局跟踪配置，不用 -PSHost 或 -Debug；Get-TraceSource 返回的源总数随加载组件变化，只断言具体源名存在而不断言固定总数。

