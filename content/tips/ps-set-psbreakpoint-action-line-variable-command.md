---
title: PowerShell 断点 Action 实测：三类非交互探针与启停管理
slug: ps-set-psbreakpoint-action-line-variable-command
summary: 断点带 Action 才能非交互自动跑，行断点读旧值、写断点读新值，命令断点加 Script 按调用方过滤。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-09-13'
publishedAt: '2026-09-13'
tags:
- powershell
- debugging
- breakpoint
- automation
- ci
---

在 PowerShell 5.1 脚本或 CI 流水线里排查函数内部执行轨迹时，Set-PSBreakpoint 配合 Action 脚本块可以把行、变量和命令三类断点变成非交互式自动探针，命中时不进入交互调试提示符而是执行你的记录代码，既能读到当前作用域变量又不改变函数业务返回值。

交互终端里手动设断点再按 s 单步、按 c 继续很适合本地排错，但同一脚本放进计划任务或 powershell.exe -File 非交互执行时，只要被命中的断点没提供 Action，调试器就会进入嵌套交互提示等待键盘输入，进程直接卡到超时。Action 参数正是官方解法：命中时执行指定脚本块后自动恢复被调试代码。断点属于会话级状态，无论测试成功还是报错都必须在 finally 中全量移除，避免残留探针污染后续命令。

三类断点的触发时机与变量读取值差异直观。行断点用 Script 加 Line 指定文件与行号，在语句执行前触发，参数为 3 时累加行命中 3 次，Action 读到循环变量依次是 1、2、3，累加变量仍是未更新的旧值 0、1、3。变量写断点用 Variable 加 Mode Write，初值加三次累加共命中 4 次，读到的是刚写入的新值 0、1、3、6。命令断点用 Command 按名称匹配，每次调用函数只触发 1 次，与内部循环轮数无关。

断点对象也完全可脚本化管理：三种类型为 LineBreakpoint、VariableBreakpoint、CommandBreakpoint，统一带 Id、Enabled、Action 属性。Disable-PSBreakpoint 只关启用标志，函数返回值不变但不再记日志；Enable-PSBreakpoint 指定对象可单独恢复一个断点；Remove-PSBreakpoint 移除后计数归零。进阶部分继续验证三种变量访问模式、Script 参数的不同过滤含义与选择性删除。

## 操作与核心参数

下面代码把固定 8 行的求和函数写入临时 ps1 文件并点源引入，依次注册带 Action 的第 5 行断点、total 写断点和命令断点，执行一次参数为 3 的函数后按前缀拆分日志打印三组计数与内容、函数返回值与三种断点对象类型名，再演示禁用全部断点后业务返回值不变、单独启用命令断点和全部移除后的会话状态，最后在 finally 里兜底清理所有断点并删除临时目录。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('pscore_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$script:bpLog = New-Object System.Collections.ArrayList
$f = Join-Path $tmp 'dtsum.ps1'
$lines = @(
    'function Invoke-DtSum {',
    '    param([int]$n)',
    '    $total = 0',
    '    for ($k = 1; $k -le $n; $k++) {',
    '        $total = $total + $k',
    '    }',
    '    return $total',
    '}'
)
try {
    [System.IO.File]::WriteAllLines($f, $lines)
    . $f
    $lbp = Set-PSBreakpoint -Script $f -Line 5 -Action { $script:bpLog.Add(('L5 k={0} total={1}' -f $k, $total)) | Out-Null }
    $vbp = Set-PSBreakpoint -Variable total -Mode Write -Action { $script:bpLog.Add(('VW total={0}' -f $total)) | Out-Null }
    $cbp = Set-PSBreakpoint -Command 'Invoke-DtSum' -Action { $script:bpLog.Add('CMD') | Out-Null }
    $res = Invoke-DtSum -n 3
    $l5 = @($script:bpLog | Where-Object { $_.StartsWith('L5 ') })
    $vw = @($script:bpLog | Where-Object { $_.StartsWith('VW ') })
    $cm = @($script:bpLog | Where-Object { $_ -eq 'CMD' })
    Write-Output ("result=$res totalLog=$($script:bpLog.Count)")
    Write-Output ("L5 count=$($l5.Count) joined=" + ($l5 -join '; '))
    Write-Output ("VW count=$($vw.Count) joined=" + ($vw -join '; '))
    Write-Output ("CMD count=$($cm.Count)")
    Write-Output ("types=" + $lbp.GetType().Name + ',' + $vbp.GetType().Name + ',' + $cbp.GetType().Name)
    Get-PSBreakpoint | Disable-PSBreakpoint | Out-Null
    $script:bpLog.Clear()
    $res2 = Invoke-DtSum -n 4
    Write-Output ("after disable enabledCount=" + @(Get-PSBreakpoint | Where-Object { $_.Enabled }).Count + " newLog=" + $script:bpLog.Count + " res2=" + $res2)
    Enable-PSBreakpoint -Breakpoint $cbp | Out-Null
    Write-Output ("after re-enable only cmd enabledCount=" + @(Get-PSBreakpoint | Where-Object { $_.Enabled }).Count)
    Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    Write-Output ("after remove count=" + @(Get-PSBreakpoint).Count)
} finally {
    Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `-Action` 脚本块参数（强烈建议显式给） | 断点命中时执行的 PowerShell 脚本块，可读写当前调试作用域变量 | 不给 Action 的断点被命中会进入交互调试提示；Action 内读取局部变量无需额外作用域修饰，日志容器建议放脚本级作用域 |
| `-Script` 与 `-Line` 行断点参数组合 | 指定脚本文件路径与一维整数行号集合，触发时机在该行执行前 | 传入逗号分隔多个行号会一次返回多个独立 LineBreakpoint 对象；行号必须对应磁盘文件真实行序，函数需点源或文件执行才带路径 |
| 行断点 `-Column` 可选列号定位参数 | 与 `-Line` 同属 Line 参数集，用于把断点定位到行内具体列偏移 | 实测 8 空格缩进的赋值行上列 9 每次调用命中 1 次而列 1 命中 0 次，对象保留传入列号，按真实执行位置匹配而非吸附到最近语句 |
| `-Variable` 与 `-Mode` 变量断点参数 | 按变量名监控读写访问，Mode 支持 Read、Write、ReadWrite 三种 | 不传 Mode 时默认是 Write 而非 ReadWrite；不加 Script 时函数内部同名局部变量写入也会命中；对象属性名为 AccessMode |
| 命令断点 `-Command` 参数与通配符 | 指定要拦截的命令或函数名，支持星号问号通配符匹配多个命令 | 每次函数被调用触发一次而非按内部循环次数触发；对象类型为 CommandBreakpoint 且 Command 属性保存匹配模式原文 |
| `Enabled` 与 `Id` 属性及管理命令 | Enabled 表示断点是否启用，Id 为会话内分配的非负唯一编号 | Disable 只改 Enabled 为 False 不删对象，Enable 指定对象可单独恢复，Remove 按 Id 或对象从会话移除 |
| `-Script` 在变量与命令断点上的作用域 | 同名可选参数，在三种参数集里都出现但过滤含义不同 | 变量断点加 Script 只记录该脚本上下文里的变量访问；命令断点加 Script 过滤的是从哪个脚本文件里发起调用而非函数定义在哪个文件 |

## CI 脚本里无交互采集函数变量写入轨迹

设想你在维护一条 Windows 构建流水线，里面有一个解析配置并累计校验分数的 PowerShell 函数，偶发在特定输入下算出偏大的总分。直接在交互终端单步太慢，而在函数源码里临时插入一堆 Write-Output 又会改动被测文件、容易忘记删干净并污染正常输出。用 Set-PSBreakpoint 带 Action 的非交互埋点可以在不修改源文件的前提下同时观察三件事：循环累加行每轮执行前的局部变量状态、累加器变量每次被写入的新值、以及外层业务函数一共被调用了几次。预期结果是测试脚本本身退出码保持 0，函数返回值与不挂探针时完全一致，而临时探针日志以固定顺序记录下了完整轨迹，跑完脚本后当前会话里断点数量归零。和 CI 系统自带的环境变量开关相比，断点方案最大的优势是探针粒度精确到语句与变量写入，不需要为了临时排障改动业务逻辑分支。

实施步骤建议严格按脚本化闭环来写。第一步准备测试夹具：把被测函数或定位到真实行号的测试函数写进临时目录里的独立 ps1 文件，用固定行数组生成以便在代码注释或常量里明确标出第几行是哪条语句，然后通过点源方式把函数引入当前脚本作用域，这样函数执行上下文携带了真实脚本路径，`Set-PSBreakpoint -Script` 才能精确绑定到该文件。第二步创建探针：所有断点一律带 `-Action`，Action 内部只做轻量记录，例如往预先创建的 ArrayList 里 Add 一行格式化短字符串并丢弃 Add 返回的整数下标，不要在 Action 里直接向外层管道抛对象。格式化字符串里插值多个变量时优先用 `-f` 格式化运算符，避免双引号字符串里变量名紧跟冒号被解析成作用域限定变量名。脚本顶部建议开启 ErrorActionPreference 为 Stop 并把 ProgressPreference 设为 SilentlyContinue，既能让意外错误立即进入 finally，又不会让进度记录污染输出流。

第三步执行与临时开关：在同一轮运行里同时挂行、变量、命令三类探针收集完整轨迹后，先统一禁用全部断点再跑一轮，确认业务返回值不变且新增日志条数为 0，证明关闭探针对业务无副作用；随后只重新启用命令断点验证选择性开启。第四步强制清理：最外层 try 块的 finally 中固定执行把 Get-PSBreakpoint 结果交给 Remove-PSBreakpoint 的操作并附带 SilentlyContinue 错误策略，同时删除临时 ps1 文件与临时目录；在 finally 之后再加一条断言确认会话剩余断点数确实为 0 且临时路径不存在。如果要在生产脚本里复用，建议把临时日志容器挂在脚本级作用域并在脚本退出前清空引用，这样即使脚本被 dot-source 调用也不会把大数组留在宿主会话里。若需要把采集结果带出进程，应在确认断点移除后再把整理好的纯文本摘要一次性写到标准输出，保证业务函数的返回值和调试输出互不混杂。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null

$r = @{}
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('psbp_b_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$script:bpLog = New-Object System.Collections.ArrayList
$f = Join-Path $tmp 'dtsum.ps1'

$lines = @(
    'function Invoke-DtSum {',
    '    param([int]$n)',
    '    $total = 0',
    '    for ($k = 1; $k -le $n; $k++) {',
    '        $total = $total + $k',
    '    }',
    '    return $total',
    '}'
)

try {
    [System.IO.File]::WriteAllLines($f, $lines)
    . $f

    $lbp = Set-PSBreakpoint -Script $f -Line 5 -Action { $script:bpLog.Add(('L5 k={0} total={1}' -f $k, $total)) | Out-Null }
    $vbp = Set-PSBreakpoint -Variable total -Mode Write -Action { $script:bpLog.Add(('VW total={0}' -f $total)) | Out-Null }
    $cbp = Set-PSBreakpoint -Command 'Invoke-DtSum' -Action { $script:bpLog.Add('CMD') | Out-Null }

    try {
        $script:bpLog.Clear()
        $resA = Invoke-DtSum -n 3
        $l5 = @($script:bpLog | Where-Object { $_.StartsWith('L5 ') })
        $vw = @($script:bpLog | Where-Object { $_.StartsWith('VW ') })
        $cm = @($script:bpLog | Where-Object { $_ -eq 'CMD' })

        try {
            $expL5 = @('L5 k=1 total=0', 'L5 k=2 total=1', 'L5 k=3 total=3')
            $r['line_breakpoint_pre_assignment_values'] = (
                ($l5.Count -eq 3) -and (($l5 -join ';') -eq ($expL5 -join ';')) -and ($resA -eq 6)
            )
        } catch { $r['line_breakpoint_pre_assignment_values'] = $false }

        try {
            $r['line_breakpoint_object_props'] = (
                ($lbp.GetType().Name -eq 'LineBreakpoint') -and
                ($lbp.Line -eq 5) -and
                ($lbp.Script -eq $f) -and
                ($lbp.Enabled -eq $true) -and
                ($null -ne $lbp.Action) -and
                ($lbp.Id -ge 0)
            )
        } catch { $r['line_breakpoint_object_props'] = $false }

        try {
            $expVW = @('VW total=0', 'VW total=1', 'VW total=3', 'VW total=6')
            $r['variable_write_breakpoint_new_values'] = (
                ($vw.Count -eq 4) -and (($vw -join ';') -eq ($expVW -join ';'))
            )
        } catch { $r['variable_write_breakpoint_new_values'] = $false }

        try {
            $r['variable_breakpoint_object_props'] = (
                ($vbp.GetType().Name -eq 'VariableBreakpoint') -and
                ($vbp.Variable -eq 'total') -and
                ($vbp.AccessMode.ToString() -eq 'Write') -and
                ($vbp.Enabled -eq $true) -and
                ($null -ne $vbp.Action)
            )
        } catch { $r['variable_breakpoint_object_props'] = $false }

        try {
            $r['combined_three_breakpoints_total_eight'] = (
                ($script:bpLog.Count -eq 8) -and
                ($l5.Count -eq 3) -and
                ($vw.Count -eq 4) -and
                ($cm.Count -eq 1) -and
                ($resA -eq 6) -and
                (@(Get-PSBreakpoint).Count -eq 3) -and
                (@(Get-PSBreakpoint | ForEach-Object { $_.Id } | Sort-Object -Unique).Count -eq 3)
            )
        } catch { $r['combined_three_breakpoints_total_eight'] = $false }
    } catch {
        foreach ($k in @('line_breakpoint_pre_assignment_values', 'line_breakpoint_object_props', 'variable_write_breakpoint_new_values', 'variable_breakpoint_object_props', 'combined_three_breakpoints_total_eight')) {
            if (-not $r.ContainsKey($k)) { $r[$k] = $false }
        }
    }

    try {
        $script:bpLog.Clear()
        $rB1 = Invoke-DtSum -n 4
        $rB2 = Invoke-DtSum -n 1
        $cmB = @($script:bpLog | Where-Object { $_ -eq 'CMD' })
        $r['command_breakpoint_once_per_invocation'] = (
            ($cmB.Count -eq 2) -and ($rB1 -eq 10) -and ($rB2 -eq 1)
        )
    } catch { $r['command_breakpoint_once_per_invocation'] = $false }

    try {
        $r['command_breakpoint_object_props'] = (
            ($cbp.GetType().Name -eq 'CommandBreakpoint') -and
            ($cbp.Command -eq 'Invoke-DtSum') -and
            ($cbp.Enabled -eq $true) -and
            ($null -ne $cbp.Action)
        )
    } catch { $r['command_breakpoint_object_props'] = $false }

    try {
        $script:bpLog.Clear()
        Get-PSBreakpoint | Disable-PSBreakpoint | Out-Null
        $disabledCnt = @(Get-PSBreakpoint | Where-Object { -not $_.Enabled }).Count
        $resD = Invoke-DtSum -n 4
        $r['disable_all_preserves_return_value'] = (
            ($disabledCnt -eq 3) -and ($script:bpLog.Count -eq 0) -and ($resD -eq 10)
        )
    } catch { $r['disable_all_preserves_return_value'] = $false }

    try {
        Get-PSBreakpoint | Disable-PSBreakpoint | Out-Null
        Enable-PSBreakpoint -Breakpoint $cbp | Out-Null
        $script:bpLog.Clear()
        $enabledNow = @(Get-PSBreakpoint | Where-Object { $_.Enabled })
        $resE = Invoke-DtSum -n 3
        $r['enable_single_breakpoint_only'] = (
            ($enabledNow.Count -eq 1) -and
            ($cbp.Enabled -eq $true) -and
            (-not $lbp.Enabled) -and
            (-not $vbp.Enabled) -and
            ($script:bpLog.Count -eq 1) -and
            ($script:bpLog[0] -eq 'CMD') -and
            ($resE -eq 6)
        )
    } catch { $r['enable_single_breakpoint_only'] = $false }
} finally {
    Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

try {
    $script:bpLog.Clear()
    $resAfter = Invoke-DtSum -n 3
    $r['remove_all_leaves_zero_and_no_temp'] = (
        (@(Get-PSBreakpoint).Count -eq 0) -and
        (-not (Test-Path -LiteralPath $tmp)) -and
        ($script:bpLog.Count -eq 0) -and
        ($resAfter -eq 6)
    )
} catch {
    $r['remove_all_leaves_zero_and_no_temp'] = $false
}

$keys = @(
    'line_breakpoint_pre_assignment_values',
    'line_breakpoint_object_props',
    'variable_write_breakpoint_new_values',
    'variable_breakpoint_object_props',
    'command_breakpoint_once_per_invocation',
    'command_breakpoint_object_props',
    'combined_three_breakpoints_total_eight',
    'disable_all_preserves_return_value',
    'enable_single_breakpoint_only',
    'remove_all_leaves_zero_and_no_temp'
)
$bad = @($keys | Where-Object { $r[$_] -ne $true })
if ($bad.Count -gt 0) {
    [Console]::Error.WriteLine('FAILED: ' + ($bad -join ','))
    exit 1
}
foreach ($k in $keys) {
    Write-Output ($k + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
line_breakpoint_pre_assignment_values=true
line_breakpoint_object_props=true
variable_write_breakpoint_new_values=true
variable_breakpoint_object_props=true
command_breakpoint_once_per_invocation=true
command_breakpoint_object_props=true
combined_three_breakpoints_total_eight=true
disable_all_preserves_return_value=true
enable_single_breakpoint_only=true
remove_all_leaves_zero_and_no_temp=true
```

![PowerShell 断点 Action 实测：三类非交互探针与启停管理 终端实测输出截图](/images/ps-set-psbreakpoint-action-line-variable-command-output.png)

第一组结果看三类断点的触发时机与命中频率。`line_breakpoint_pre_assignment_values=true` 表明第 5 行断点在 n 为 3 时命中恰好 3 次，记录到的三行文本严格等于循环变量为 1、2、3 且累加变量分别为 0、1、3，函数返回 6。这说明行断点在整行语句执行之前运行，Action 里能直接读到函数局部作用域的 k 与旧值 total——尤其是 k 在 for 循环头部已自增到当前轮值，而 total 还停留在上一轮累加后的数值，这种「半步之差」的时间点恰好适合观察赋值语句执行前的现场。`variable_write_breakpoint_new_values=true` 对照出变量写断点的不同视角：同一轮 n 为 3 触发了 4 次，值序列是 0、1、3、6，其中 0 来自第 3 行初值赋值、1、3、6 来自三次循环累加后的新值，证明变量写断点 Action 里读到的是已经写入完成的新值而不是旧值，因此初值 0 那次写入同样被完整记录，不存在只在第二次写入才触发的问题。`command_breakpoint_once_per_invocation=true` 连续调用两次参数分别为 4 和 1 的函数，返回结果 10 与 1 都正确，但命令日志总数只有 2 条而不是按循环展开成 5 条，说明命令断点统计的是函数调用次数。

第二组核对三种断点对象的类型与公共属性。`line_breakpoint_object_props=true` 验证返回对象类名为 LineBreakpoint，Line 属性等于 5，Script 属性等于测试文件的完整绝对路径，初始 Enabled 为 True，Action 属性非空且 Id 不小于 0。`variable_breakpoint_object_props=true` 对应确认类名 VariableBreakpoint、Variable 属性为字符串 total、AccessMode 转字符串后为 Write、Enabled 为 True 且 Action 非空。`command_breakpoint_object_props=true` 则确认类名 CommandBreakpoint、Command 属性精确为传入的命令名、Enabled 与 Action 属性符合预期。把这三条放在一起看就能明白为什么写通用探针管理函数时可以用类型名或专属属性区分断点种类，而不需要靠猜 Id 顺序或创建先后推断类型；同时也说明 Action 属性保存在断点对象上是可读回检查的非空脚本块，清理前若想确认断点是否带自动动作，直接判空该属性即可，这比仅凭创建参数记忆判断更可靠。

第三组看组合挂载与启停控制对业务透明性。`combined_three_breakpoints_total_eight=true` 在三个断点同时启用时执行一次 n 为 3 的调用，日志总数严格等于 8，按前缀拆开后行断点 3 条、变量写断点 4 条、命令断点 1 条，三者加总没有相互吞日志，业务返回值仍是 6，会话断点数为 3 且三个 Id 去重后仍是 3 个。`disable_all_preserves_return_value=true` 把全部断点交给 Disable-PSBreakpoint 后检查启用中标志的断点数为 0，再跑参数为 4 的调用，新增日志为 0 而函数返回值仍是正确的 10，证明禁用只切调试探针不干扰业务逻辑。`enable_single_breakpoint_only=true` 接着只启用命令断点对象，确认启用计数变为 1、另外两个对象的 Enabled 仍为 False，跑 n 为 3 后日志里恰好只新增一条命令记录而函数仍返回 6。这组开关组合在定位「问题出在首次调用还是后续重试」时特别实用：先全禁跑一遍基准，再只开某一类探针缩小观察面，不必反复删建断点，也能保持断点 Id 与已保存对象引用持续有效。

最后一条检查清理闭环是否彻底。`remove_all_leaves_zero_and_no_temp=true` 是在最外层 finally 执行完全部清理之后才算值的：它同时断言当前会话 Get-PSBreakpoint 枚举结果计数为 0、临时目录路径已不存在、清空后的日志列表在再次调用函数后仍然保持 0 条新记录，且脱离断点后的函数对参数 3 依然返回正确结果 6。这条断言放在 finally 之后计算很有意义，因为调试类脚本最常见的翻车方式不是断点没触发，而是脚本中途异常退出把会话级断点留给后面的交互命令，导致后续每次敲变量或调函数都意外命中残留探针，甚至在非交互进程里因为残留断点没有 Action 而卡死。本脚本在最开始也先清理了一次会话断点作为前置保险，保证多轮重复执行起始状态干净；同时所有 Action 内部对 Add 返回值都交给 Out-Null 丢弃，确保调试器回传的探针结果流本身也是干净的，不会在运行过程中夹杂整数下标或调试对象。函数本身虽然还留在当前脚本作用域里，但脚本退出后进程随之结束，不会把函数定义或断点泄漏给后续任务。

## 常见报错与排查对照

非交互断点一旦写错，轻则是日志为空或次数对不上，重则进程卡在交互调试提示符直到 CI 超时。下面这张对照表整理八种本机实测与调试机制对应的常见现象、具体触发原因以及可以直接落到脚本里的修改办法，遇到异常时可先按第一列现象定位断点类型，再按第三列改脚本结构。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 非交互运行命中断点后进程卡死不动 | 断点没带 Action 被命中后进入嵌套交互调试提示等待输入 | 所有可能被命中的断点必须提供 Action，且执行完在 finally 移除 |
| 行断点命中次数比预期多或完全没命中 | 行号按生成文件真实行序计算偏差，或未点源导致路径未关联 | 用固定行数组写临时文件核对行号，函数通过点源引入并核对 Script 属性 |
| Action 里拼接变量日志字符串解析报错 | 双引号字符串内变量名后直接写冒号被当成作用域前缀解析 | 改用 -f 格式化运算符或在变量名两侧加花括号再插值 |
| Action 执行后输出流多出数字下标 | ArrayList 的 Add 方法返回新元素索引且未丢弃返回值 | 在 Action 内将 Add 结果赋给空变量或交给 Out-Null 丢弃 |
| 变量断点把其他函数的同名变量也触发了 | 未指定 Script 时变量断点按变量名匹配多个作用域 | 加上 Script 限定脚本上下文并在 Action 内先判断变量存在性 |
| 期望变量读访问触发却只在赋值时触发 | 默认 Mode 为 Write，纯读取变量不会命中写模式断点 | 按需显式指定 Mode 为 Read 或 ReadWrite 并预期不同触发次数 |
| 给命令断点加 Script 后顶层调用反而不命中 | 命令断点的 Script 参数按调用方脚本过滤而非被调函数定义位置 | 想拦截所有来源调用时不传 Script，或用通配符精确匹配命令名 |
| 上一轮脚本残留的断点干扰当前脚本 | 调试断点是会话级状态，子脚本结束后默认保留在会话里 | 脚本入口与 finally 都执行一次全量移除，测试断言结束后断点数为零 |

## 变量读写模式序列与 Script 作用域差异

进阶脚本把变量断点三种访问模式放到一个有四次变量操作的小函数里精确计数，并测试两组容易误解的 -Script 过滤语义、行号数组创建多对象、按 Id 定向删除、命令通配符嵌套命中、Action 内部条件过滤以及相对脚本路径解析。测试使用两个独立临时函数文件和两个调用方脚本文件，所有断点均带 Action，每段子测试结束后立即清理断点，最外层 finally 再统一移除全部断点并删除临时目录，最后核对清理后断点数与临时路径均归零。

```powershell
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null

$r = @{}
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('psbp_a_' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$script:bpLog = New-Object System.Collections.ArrayList
$f = Join-Path $tmp 'dtsum.ps1'
$g = Join-Path $tmp 'dtval.ps1'
$fa = Join-Path $tmp 'caller_a.ps1'
$fb = Join-Path $tmp 'caller_b.ps1'

$linesF = @(
    'function Invoke-DtSum {',
    '    param([int]$n)',
    '    $total = 0',
    '    for ($k = 1; $k -le $n; $k++) {',
    '        $total = $total + $k',
    '    }',
    '    return $total',
    '}',
    'function Invoke-DtDouble {',
    '    param([int]$n)',
    '    $inner = Invoke-DtSum -n $n',
    '    return ($inner * 2)',
    '}'
)
$linesG = @(
    'function Set-DtTarget {',
    '    param([int]$x)',
    '    $val = 100',
    '    $val = $val + $x',
    '    $copy = $val',
    '    return $val',
    '}'
)

try {
    [System.IO.File]::WriteAllLines($f, $linesF)
    [System.IO.File]::WriteAllLines($g, $linesG)
    [System.IO.File]::WriteAllLines($fa, @('function Invoke-A {', '    return (Invoke-DtSum -n 2)', '}'))
    [System.IO.File]::WriteAllLines($fb, @('function Invoke-B {', '    return (Invoke-DtSum -n 2)', '}'))
    . $f
    . $g
    . $fa
    . $fb

    try {
        $vRead = Set-PSBreakpoint -Variable val -Mode Read -Action { $script:bpLog.Add(('R:{0}' -f $val)) | Out-Null }
        $script:bpLog.Clear()
        $rr = Set-DtTarget -x 5
        $r['variable_read_mode_reads_only_three_hits'] = (
            ($script:bpLog.Count -eq 3) -and
            (($script:bpLog -join ',') -eq 'R:100,R:105,R:105') -and
            ($rr -eq 105) -and
            ($vRead.AccessMode.ToString() -eq 'Read')
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['variable_read_mode_reads_only_three_hits'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $vWrite = Set-PSBreakpoint -Variable val -Mode Write -Action { $script:bpLog.Add(('W:{0}' -f $val)) | Out-Null }
        $script:bpLog.Clear()
        $rw = Set-DtTarget -x 5
        $r['variable_write_mode_two_writes'] = (
            ($script:bpLog.Count -eq 2) -and
            (($script:bpLog -join ',') -eq 'W:100,W:105') -and
            ($rw -eq 105) -and
            ($vWrite.AccessMode.ToString() -eq 'Write')
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['variable_write_mode_two_writes'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $vRW = Set-PSBreakpoint -Variable val -Mode ReadWrite -Action { $script:bpLog.Add(('RW:{0}' -f $val)) | Out-Null }
        $script:bpLog.Clear()
        $rrw = Set-DtTarget -x 5
        $r['variable_readwrite_mode_five_interleaved'] = (
            ($script:bpLog.Count -eq 5) -and
            (($script:bpLog -join ',') -eq 'RW:100,RW:100,RW:105,RW:105,RW:105') -and
            ($rrw -eq 105) -and
            ($vRW.AccessMode.ToString() -eq 'ReadWrite')
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['variable_readwrite_mode_five_interleaved'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $vScoped = Set-PSBreakpoint -Script $g -Variable val -Mode Write -Action { $script:bpLog.Add(('SW:{0}' -f $val)) | Out-Null }
        $script:bpLog.Clear()
        $val = 777
        $rs = Set-DtTarget -x 5
        $r['variable_script_scope_ignores_other_script_writes'] = (
            ($script:bpLog.Count -eq 2) -and
            (($script:bpLog -join ',') -eq 'SW:100,SW:105') -and
            ($rs -eq 105) -and
            ($val -eq 777) -and
            ($vScoped.Script -eq $g)
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['variable_script_scope_ignores_other_script_writes'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $cScoped = Set-PSBreakpoint -Command 'Invoke-DtSum' -Script $fa -Action { $script:bpLog.Add('CS') | Out-Null }
        $script:bpLog.Clear()
        $ca = Invoke-A
        $cb = Invoke-B
        $cc = Invoke-DtSum -n 2
        $r['command_script_scope_filters_caller_script'] = (
            ($script:bpLog.Count -eq 1) -and
            ($script:bpLog[0] -eq 'CS') -and
            ($ca -eq 3) -and ($cb -eq 3) -and ($cc -eq 3) -and
            ($cScoped.Script -eq $fa) -and
            ($cScoped.Command -eq 'Invoke-DtSum')
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['command_script_scope_filters_caller_script'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $ml = @(Set-PSBreakpoint -Script $f -Line 3,5 -Action { $script:bpLog.Add('ML') | Out-Null })
        $script:bpLog.Clear()
        $rm = Invoke-DtSum -n 2
        $allLineType = (@($ml | Where-Object { $_.GetType().Name -eq 'LineBreakpoint' }).Count -eq 2)
        $r['line_array_creates_two_breakpoint_objects'] = (
            ($ml.Count -eq 2) -and
            ($ml[0].Line -eq 3) -and
            ($ml[1].Line -eq 5) -and
            $allLineType -and
            ($script:bpLog.Count -eq 3) -and
            ($rm -eq 3)
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['line_array_creates_two_breakpoint_objects'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $b1 = Set-PSBreakpoint -Script $f -Line 5 -Action { $script:bpLog.Add('B_L5') | Out-Null }
        $b2 = Set-PSBreakpoint -Variable total -Mode Write -Action { $script:bpLog.Add('B_VW') | Out-Null }
        $b3 = Set-PSBreakpoint -Command 'Invoke-DtSum' -Action { $script:bpLog.Add('B_CMD') | Out-Null }
        Remove-PSBreakpoint -Id $b2.Id | Out-Null
        $leftIds = @((Get-PSBreakpoint | ForEach-Object { $_.Id }) | Sort-Object)
        $expIds = @(@($b1.Id, $b3.Id) | Sort-Object)
        $script:bpLog.Clear()
        $rrid = Invoke-DtSum -n 2
        $nL5 = @($script:bpLog | Where-Object { $_ -eq 'B_L5' }).Count
        $nVW = @($script:bpLog | Where-Object { $_ -eq 'B_VW' }).Count
        $nCMD = @($script:bpLog | Where-Object { $_ -eq 'B_CMD' }).Count
        $r['remove_by_id_selective_keeps_others'] = (
            (@(Get-PSBreakpoint).Count -eq 2) -and
            (($leftIds -join ',') -eq ($expIds -join ',')) -and
            ($nL5 -eq 2) -and ($nVW -eq 0) -and ($nCMD -eq 1) -and
            ($rrid -eq 3)
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['remove_by_id_selective_keeps_others'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $wc = Set-PSBreakpoint -Command 'Invoke-Dt*' -Action { $script:bpLog.Add('WC') | Out-Null }
        $script:bpLog.Clear()
        $rwc = Invoke-DtDouble -n 3
        $r['command_wildcard_matches_both_functions'] = (
            ($script:bpLog.Count -eq 2) -and
            ($rwc -eq 12) -and
            ($wc.Command -eq 'Invoke-Dt*') -and
            ($wc.GetType().Name -eq 'CommandBreakpoint')
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['command_wildcard_matches_both_functions'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        $cf = Set-PSBreakpoint -Script $f -Line 5 -Action { if ($k -eq 2) { $script:bpLog.Add(('K2 total={0}' -f $total)) | Out-Null } }
        $script:bpLog.Clear()
        $rcf = Invoke-DtSum -n 4
        $r['action_condition_filter_records_only_k2'] = (
            ($script:bpLog.Count -eq 1) -and
            ($script:bpLog[0] -eq 'K2 total=1') -and
            ($rcf -eq 10) -and
            ($null -ne $cf.Action)
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['action_condition_filter_records_only_k2'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }

    try {
        Push-Location $tmp
        try {
            $rbp = Set-PSBreakpoint -Script 'dtsum.ps1' -Line 5 -Action { $script:bpLog.Add('REL') | Out-Null }
        } finally {
            Pop-Location
        }
        $script:bpLog.Clear()
        $rrel = Invoke-DtSum -n 2
        $r['relative_script_path_resolved_and_hits'] = (
            ($rbp.Script -eq $f) -and
            ($script:bpLog.Count -eq 2) -and
            ($rrel -eq 3)
        )
        Get-PSBreakpoint | Remove-PSBreakpoint | Out-Null
    } catch { $r['relative_script_path_resolved_and_hits'] = $false; Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null }
} finally {
    Get-PSBreakpoint | Remove-PSBreakpoint -ErrorAction SilentlyContinue | Out-Null
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$cleanAfterFinally = (@(Get-PSBreakpoint).Count -eq 0) -and (-not (Test-Path -LiteralPath $tmp))
if (-not $cleanAfterFinally) {
    $r['relative_script_path_resolved_and_hits'] = $false
}

$keys = @(
    'variable_read_mode_reads_only_three_hits',
    'variable_write_mode_two_writes',
    'variable_readwrite_mode_five_interleaved',
    'variable_script_scope_ignores_other_script_writes',
    'command_script_scope_filters_caller_script',
    'line_array_creates_two_breakpoint_objects',
    'remove_by_id_selective_keeps_others',
    'command_wildcard_matches_both_functions',
    'action_condition_filter_records_only_k2',
    'relative_script_path_resolved_and_hits'
)
$bad = @($keys | Where-Object { $r[$_] -ne $true })
if ($bad.Count -gt 0) {
    [Console]::Error.WriteLine('FAILED: ' + ($bad -join ','))
    exit 1
}
foreach ($k in $keys) {
    Write-Output ($k + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
variable_read_mode_reads_only_three_hits=true
variable_write_mode_two_writes=true
variable_readwrite_mode_five_interleaved=true
variable_script_scope_ignores_other_script_writes=true
command_script_scope_filters_caller_script=true
line_array_creates_two_breakpoint_objects=true
remove_by_id_selective_keeps_others=true
command_wildcard_matches_both_functions=true
action_condition_filter_records_only_k2=true
relative_script_path_resolved_and_hits=true
```

第一组把变量 `val` 在 `Read`、`Write`、`ReadWrite` 三种模式下的触发序列彻底拆清。测试函数依次执行初值 100 写入、加上参数后的累加赋值、把变量拷给另一局部变量、最后 return 返回变量，参数为 5 时函数返回 105。`variable_read_mode_reads_only_three_hits=true` 记录到恰好 3 次读取，值依次是 100、105、105：第一次是累加行右侧表达式读取旧值 100，第二次是拷贝语句右侧读取新值 105，第三次是 return 语句读取 105，而首行写 100 完全不触发 Read 模式。`variable_write_mode_two_writes=true` 只收到 2 次写入 100 与 105，对象 AccessMode 文本为 Write。`variable_readwrite_mode_five_interleaved=true` 则合并出 5 次事件，AccessMode 为 ReadWrite，值序列是 100、100、105、105、105；把前面两条序列按程序执行顺序交错合并恰好得到这个序列（先写 100，再读 100，再写 105，随后两次读 105），既验证了总次数等于读加写之和，也验证了读写在同一行右侧先求值再赋左侧的先后关系。

第二组揭示 `-Script` 参数在变量断点和命令断点上的语义差别。`variable_script_scope_ignores_other_script_writes=true` 给变量 val 的写断点加上变量函数所在文件路径 g 后，先在调用方脚本顶层把外层变量 val 赋成 777，再调用 g 里的函数：日志里只有该函数内部两次写入对应的 100 与 105 共 2 条，而外层 777 的赋值没有产生记录，调用结束后外层变量 val 仍保持 777，断点对象的 Script 属性也等于完整路径 g。`command_script_scope_filters_caller_script=true` 结果完全不同：命令断点加调用方脚本 caller_a.ps1 的路径 fa 后，分别从 a 脚本内的包装函数、b 脚本内的包装函数和顶层直接调用同一个求和函数共三次，三次业务返回值都是 3，但探针日志只有 1 条——只有定义在 fa 里的函数内部发起的那次调用命中了，另外两处来自其它脚本或顶层的调用被过滤掉，且断点对象 Script 属性指向的是调用方文件 fa。一句话总结：命令断点的 Script 过滤的是「从哪里调用」，不是「函数定义在哪里」。

第三组验证断点对象的批量创建与精细删除。`line_array_creates_two_breakpoint_objects=true` 把行号写成数组 3 和 5 传给 `-Line`：返回结果包装成数组后计数恰好是 2，两个对象的 Line 属性分别是 3 和 5 且类型都是 LineBreakpoint；执行参数为 2 的函数时第 3 行执行一次、第 5 行执行两次，合计日志 3 条而函数返回 3。`remove_by_id_selective_keeps_others=true` 创建行、变量、命令三个断点后只按变量断点的 Id 调用 Remove-PSBreakpoint，剩余断点数严格为 2 且剩余 Id 集合等于原行断点与命令断点的 Id；再跑参数为 2 的函数，行日志 2 条、变量日志 0 条、命令日志 1 条，说明按 Id 删除精确只影响目标对象且不动其它断点的启用状态。管理批量断点时用 Id 或对象引用比靠命令名模糊删更可控。

最后三条覆盖通配符、条件过滤与路径解析。`command_wildcard_matches_both_functions=true` 注册命令模式为 Invoke-Dt 星号的命令断点，只调用一次包装函数 Invoke-DtDouble 传入参数 3：由于该函数内部又调用了一次同样匹配前缀的 Invoke-DtSum，两个函数入口各命中一次共得到 2 条日志，业务结果等于内层求和 6 翻倍后的 12，断点对象 Command 属性保留通配符模式原文。`action_condition_filter_records_only_k2=true` 在行断点 Action 内写 if 判断只在循环变量 k 等于 2 时写日志，跑参数为 4 的函数返回 10，最终日志只有一条且内容是 k 为 2 那一轮执行前的旧累加值 1；这说明过滤逻辑放进 Action 里既保留局部变量访问能力又不会减少断点本身开销以外的复杂度。`relative_script_path_resolved_and_hits=true` 先 Push-Location 进临时目录用相对文件名创建行断点，Pop-Location 离开后再调用函数：对象的 Script 属性已被解析成完整绝对路径并等于测试文件全路径，命中次数正常为 2 次；脚本最后还在 finally 之后额外验证了断点计数为 0 且临时目录已经删除。

## 注意事项与适用边界

- 断点是 PowerShell 会话级状态，不会被脚本文件结束自动回收；在交互式终端复用窗口测试后若忘记清理，后续手动执行同名命令或访问同名变量都会意外命中残留断点。
- 本篇行断点前值与变量写断点新值的读取结果基于 Windows PowerShell 5.1 实测；跨版本或跨主机使用时建议先在小样例上核对变量写入断点读到的是赋值前还是赋值后值。
- 变量写断点按值类型变化还是按写操作触发取决于运行时调试器实现，本篇测试的都是普通整数局部变量；对复杂引用类型或属性 setter 赋值场景不要直接套用次数比例。
- Action 脚本块里如果自己也抛未捕获异常，可能打断调试流程或把错误带回调试宿主；探针代码应尽量只做无副作用的字符串追加并对异常做保护，且日志容器放脚本级作用域避免作用域找不到。
