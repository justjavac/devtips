---
title: New-FileCatalog 和 Test-FileCatalog 返回值坑
slug: ps-new-filecatalog-test-filecatalog-status
summary: Test-FileCatalog 返回状态枚举，篡改不抛错且无 Status 属性，门禁须查返回值。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-08-15'
publishedAt: '2026-08-15'
tags:
- powershell
- catalog
- integrity
- automation
---

New-FileCatalog 与 Test-FileCatalog 是 Windows PowerShell 5.1 自带的目录清单生成与批量完整性核验 cmdlet，前者为一组文件计算哈希并生成 .cat 目录清单文件，后者拿这份清单对照目标位置，返回一个名为 CatalogValidationStatus 的枚举标量报告目录是否完全一致。

做离线安装包、绿色软件分发、U 盘交付介质或发布产物自检时，团队常需要对「一整个目录几十上百个文件有没有在拷贝中损坏、被人改过、被删掉或多出陌生文件」做一次快速核验。很多脚本作者写过单文件的哈希计算就以为批量核验也是同一套错误处理直觉——在文件哈希专文之外，.cat 清单的生命周期有两套完全不同的规则：一是 New-FileCatalog 和 Test-FileCatalog 的参数并不对称，版本参数只在创建时给，豁免文件参数只在核验时给，而且两个命令在 PS 5.1 里都只有 -Path 参数、没有 -LiteralPath；二是 Test-FileCatalog 返回的不是带一堆属性的报告对象，而是枚举值本身，文件被篡改时它既不抛异常也不往错误流写错误，只安安静静返回一个表示校验失败的枚举值。

这两个特性叠在一起造成了自动化门禁里最危险的一类「假通过」：有人写脚本时把 $ErrorActionPreference 设为 Stop，以为开了 Stop 之后只要文件被改 cmdlet 就会自动抛错中断脚本，于是后面根本没检查返回值就直接写「部署包完整通过」。实测在 -ErrorAction Stop 明确加上的情况下篡改文件，Test-FileCatalog 依然正常返回状态枚举、完全不进 catch 块，门禁脚本照样往下跑；还有人写 if 条件判断返回对象的 Status 属性，结果返回值根本没有这个属性，属性取出来恒为空值，判断逻辑也跟着失灵。本篇把这类误判的成因在 PS 5.1 里全部用枚举真实返回值和精确错误 FQID 实测清楚。

除了基本的哈希篡改检测，我们还会验证「额外未登记文件」也会触发失败这条重要规则——目录里哪怕原文件一个没动，只要多出一个清单之外的陌生文件，Test-FileCatalog 同样返回失败状态。同时深入 -FilesToSkip 豁免参数的匹配粒度：实测它按文件叶子名做不区分大小写、支持通配符的匹配，传带目录分隔符的相对路径形式反而匹配不上，而且同名叶子文件在多个子目录里会被一起豁免。理解这三要素判定模型、枚举返回契约以及「业务校验失败不抛错、清单文件本身打不开才抛错」的分界线，才能把这对 cmdlet 真正用在生产发布门禁里。

## 操作与核心参数

下面这段核心代码在系统临时目录下新建一个随机命名的专属根目录，在其中的 payload 子目录写好两个 UTF-8 无 BOM 固定文本文件，调用 New-FileCatalog 以版本 2 生成清单并用变量接住返回的 FileInfo 对象。随后按严格时间线依次演示干净目录返回 Valid、返回枚举的真实类型名、返回对象上没有 Status 属性、篡改其中一个文件后返回 ValidationFailed、用 -FilesToSkip 跳过被改文件后恢复 Valid，以及在已经跳过篡改文件的前提下再放入一个未登记的额外文件时重新变成 ValidationFailed。

最后演示非法 -CatalogVersion 3 抛出的异常类名与 FullyQualifiedErrorId 逗号前首段，并在 finally 中强制删除整个临时目录树，在 finally 执行完之后再输出临时目录确实不存在的布尔值。所有 New-FileCatalog 的返回值都被变量或 $null 接住，不会把 FileInfo 属性表意外打印出来；预期错误全部用内联 try/catch 加 -ErrorAction Stop 捕获，全程没有任何非预期标准错误流输出，可以用 Windows PowerShell 5.1 带 BOM 的 -File 方式直接运行。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_core_cat_' + [Guid]::NewGuid().ToString('N'))
try {
    $src = Join-Path $tmp 'payload'
    $null = New-Item -ItemType Directory -Path $src -Force
    [System.IO.File]::WriteAllText((Join-Path $src 'a.txt'), 'alpha_body')
    [System.IO.File]::WriteAllText((Join-Path $src 'b.txt'), 'beta_body')
    $cat = Join-Path $tmp 'pkg.cat'
    $retNew = New-FileCatalog -Path $src -CatalogFilePath $cat -CatalogVersion 2 -ErrorAction Stop
    Write-Output ("ret_is_fileinfo: " + ($retNew -is [System.IO.FileInfo]))

    $r1 = Test-FileCatalog -Path $src -CatalogFilePath $cat -ErrorAction Stop
    Write-Output ("clean_status: " + [string]$r1 + " type=" + $r1.GetType().Name)
    Write-Output ("has_status_prop: " + ($null -ne $r1.PSObject.Properties['Status']))

    [System.IO.File]::WriteAllText((Join-Path $src 'a.txt'), 'alpha_TAMPERED_longer')
    Write-Output ("tamper_status: " + [string](Test-FileCatalog -Path $src -CatalogFilePath $cat -ErrorAction Stop))
    Write-Output ("skip_a_status: " + [string](Test-FileCatalog -Path $src -CatalogFilePath $cat -FilesToSkip @('a.txt') -ErrorAction Stop))

    $extra = Join-Path $src 'extra_unknown.txt'
    [System.IO.File]::WriteAllText($extra, 'extra')
    Write-Output ("extra_file_status: " + [string](Test-FileCatalog -Path $src -CatalogFilePath $cat -FilesToSkip @('a.txt') -ErrorAction Stop))
    Remove-Item -LiteralPath $extra -Force

    try {
        $null = New-FileCatalog -Path $src -CatalogFilePath (Join-Path $tmp 'bad.cat') -CatalogVersion 3 -ErrorAction Stop
    } catch {
        Write-Output ("v3_error: " + $_.Exception.GetType().Name + " fqid=" + (($_.FullyQualifiedErrorId -split ',')[0]))
    }
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output ("temp_cleaned: " + (-not (Test-Path -LiteralPath $tmp)))
```

| PS 5.1 实测结果与注意边界 | 参数集与默认行为 | PS 5.1 实测结果与注意边界 |
|---|---|---|
| `New-FileCatalog` 参数面 | 参数集仅 `ByPath`，有 `-Path` 与 `-CatalogFilePath` | 有 `-CatalogVersion`，无 `-FilesToSkip`，也无 `-LiteralPath` |
| `Test-FileCatalog` 参数面 | 参数集仅 `ByPath`，有 `-Path` 与 `-CatalogFilePath` | 有 `-FilesToSkip`，无 `-CatalogVersion`，同样无 `-LiteralPath` |
| `New` 的返回对象 | 返回新建清单对应的 `System.IO.FileInfo` | 对象需用变量或 `$null` 接住；`.cat` 文件已存在且字节数大于 0 |
| `CatalogVersion` 版本号 | 创建清单时可选版本参数，省略则使用默认版本号 | `1` 与 `2` 干净核验均 `Valid`；`3` 抛 `InvalidOperationException` |
| `Test` 返回枚举 | `CatalogValidationStatus` 枚举标量本身，非报告对象 | `[string]` 转为纯英文 `Valid` 或 `ValidationFailed`，无 `.Status` 属性 |
| 篡改 / 缺失 / 额外文件 | 未豁免文件不满足清单一致性时返回失败状态 | 统一返回 `ValidationFailed` 且不抛错，即使加了 `-ErrorAction Stop` |
| `-FilesToSkip` 匹配规则 | 核验时传字符串数组，按叶子文件名匹配豁免项 | 不区分大小写、支持通配符；带目录斜杠的路径形式匹配不上 |
| `.cat` 本身读写异常 | 清单文件路径不存在或打不开属于运行期故障 | 抛 `InvalidOperationException`，FQID 首段为 `UnableToOpenCatalogFile` |

## 离线发布包自检与现场配置豁免门禁

设想一个工业现场或内网机房的软件交付流程：研发团队在内网干净构建机上把绿色软件发布目录打好包，同时运行一次 New-FileCatalog 生成版本 2 的 .cat 清单文件，把压缩包和清单文件一起刻盘或拷进 U 盘。现场工程师把文件解压到目标机器后，第一件事就是运行 Test-FileCatalog 对照清单检查程序目录：如果安装介质在拷贝过程中有字节损坏、某个动态库被漏拷、或者解压目录里被混进了陌生的临时文件，Test-FileCatalog 都会返回 ValidationFailed。这时现场脚本应该立即终止部署并提示「介质与清单不一致，请核对或重新拷贝」，而不是继续启动软件。写这段门禁时最关键的一点就是把返回值接住并显式判断，比如先把返回枚举转成字符串再和 Valid 比较，绝不能指望设置了 ErrorActionPreference 为 Stop 就能替你拦住 ValidationFailed。

现场部署还有一类高频需求：软件包里带了默认的 config.ini，现场实施人员每次都会按现场 IP 和端口修改这个配置文件，于是改完之后再跑 Test-FileCatalog 必然报不一致。这时自然的想法是用 -FilesToSkip 把 config.ini 豁免掉，只严格核验其余程序文件。基础脚本的 st3 与 st5 已经证明这种豁免对「哈希被改」和「文件缺失」都生效——只要被改或缺失的文件都在豁免名单里，且没有未被豁免的异常项，Test 就会回到 Valid。但在把这套方案推广到带子目录的大型程序目录前，务必先看懂进阶脚本实测出的匹配粒度：-FilesToSkip 匹配的是文件叶子名而不是相对路径！如果你在数组里写带子目录斜杠的相对路径，实测它根本不会豁免目标文件；而如果根目录和某个插件子目录里恰好都叫 config.ini，你用纯文件名豁免根目录配置时，子目录里同名的 config.ini 也会被一起豁免掉（而且文件名匹配不区分大小写、支持星号通配符，写宽了连其他 ini 也会一起放过）。

针对这个粒度特性，落地时有四条可操作的工程建议。第一，目录结构设计时就把「现场允许修改的配置目录」和「只读程序文件目录」在物理位置上分开，清单与豁免策略都围绕这个边界制定，不要把豁免项开成覆盖所有子目录同名文件的宽泛模式。第二，豁免列表里的每一项都用纯叶子文件名书写，不要用正斜杠或反斜杠拼子目录路径——实测两种斜杠写法都不会生效，会把本应豁免的改动误判为失败。第三，如果门禁脚本最后收到了 ValidationFailed，要清楚这个枚举只告诉你「目录与清单不一致」，它不会告诉你到底是哈希变了、文件丢了还是多了陌生文件，也不列出差异文件清单；此时排查脚本需要另外对照打包时保存的文件清单列表去比对差异项，而不应该把 ValidationFailed 直接当成「被黑客篡改哈希」来写告警文案。第四，把清单文件本身能不能正常读取作为单独一类故障捕获：如果 .cat 文件路径写错或文件损坏打不开，Test-FileCatalog 会直接抛异常而不是返回 ValidationFailed，所以外层 try/catch 依然不可省。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Write-Utf8NoBom([string]$FilePath, [string]$Text) {
    [System.IO.File]::WriteAllText($FilePath, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_cat_basic_' + [Guid]::NewGuid().ToString('N'))
$checks = [ordered]@{}

try {
    $null = New-Item -ItemType Directory -Path $tmp -Force
    $dirT = Join-Path $tmp 'payload'
    $null = New-Item -ItemType Directory -Path $dirT -Force
    $aFile = Join-Path $dirT 'a.txt'
    $bFile = Join-Path $dirT 'b.txt'
    Write-Utf8NoBom $aFile 'alpha_initial_content'
    Write-Utf8NoBom $bFile 'beta_initial_content'
    $catT = Join-Path $tmp 'timeline.cat'

    $nCmd = Get-Command New-FileCatalog
    $np = $nCmd.Parameters
    $nSets = ($nCmd.ParameterSets.Name -join ',')
    $checks['new_params_exact_presence'] = (
        $np.ContainsKey('Path') -and
        (-not $np.ContainsKey('LiteralPath')) -and
        $np.ContainsKey('CatalogFilePath') -and
        $np.ContainsKey('CatalogVersion') -and
        (-not $np.ContainsKey('FilesToSkip')) -and
        ($nSets -eq 'ByPath')
    )

    $tCmd = Get-Command Test-FileCatalog
    $tp = $tCmd.Parameters
    $tSets = ($tCmd.ParameterSets.Name -join ',')
    $checks['test_params_exact_presence'] = (
        $tp.ContainsKey('Path') -and
        (-not $tp.ContainsKey('LiteralPath')) -and
        $tp.ContainsKey('CatalogFilePath') -and
        (-not $tp.ContainsKey('CatalogVersion')) -and
        $tp.ContainsKey('FilesToSkip') -and
        ($tSets -eq 'ByPath')
    )

    $retNew = New-FileCatalog -Path $dirT -CatalogFilePath $catT -CatalogVersion 2 -ErrorAction Stop
    $catLen = (Get-Item -LiteralPath $catT).Length
    $checks['new_returns_fileinfo_and_cat_file'] = (
        ($retNew -is [System.IO.FileInfo]) -and
        (Test-Path -LiteralPath $catT) -and
        ($catLen -gt 0) -and
        ($retNew.Length -gt 0) -and
        ($retNew.FullName -ieq $catT)
    )

    $rawGood = Test-FileCatalog -Path $dirT -CatalogFilePath $catT -ErrorAction Stop
    $st1 = [string]$rawGood
    $checks['valid_clean_catalog_enum_string'] = (
        ($rawGood.GetType().Name -eq 'CatalogValidationStatus') -and
        ($rawGood.GetType().FullName -eq 'System.Management.Automation.CatalogValidationStatus') -and
        ($st1 -eq 'Valid') -and
        ($rawGood -eq [System.Management.Automation.CatalogValidationStatus]::Valid)
    )

    $propStatus = $rawGood.PSObject.Properties['Status']
    $checks['no_status_property_on_result'] = (($null -eq $propStatus) -and ($null -eq $rawGood.Status))

    Write-Utf8NoBom $aFile 'alpha_TAMPERED_much_longer_content'
    $st2NoThrow = $false
    $st2 = ''
    try {
        $st2 = [string](Test-FileCatalog -Path $dirT -CatalogFilePath $catT -ErrorAction Stop)
        $st2NoThrow = $true
    } catch {
        $st2NoThrow = $false
    }
    $checks['tamper_a_returns_failed_no_throw'] = ($st2NoThrow -and ($st2 -eq 'ValidationFailed'))

    $st3 = [string](Test-FileCatalog -Path $dirT -CatalogFilePath $catT -FilesToSkip @('a.txt') -ErrorAction Stop)
    $checks['skip_tampered_a_returns_valid'] = ($st3 -eq 'Valid')

    Remove-Item -LiteralPath $bFile -Force -ErrorAction Stop
    $bGone = (-not (Test-Path -LiteralPath $bFile))
    $st4 = [string](Test-FileCatalog -Path $dirT -CatalogFilePath $catT -ErrorAction Stop)
    $checks['delete_b_without_skip_fails'] = ($bGone -and ($st4 -eq 'ValidationFailed'))

    $st5 = [string](Test-FileCatalog -Path $dirT -CatalogFilePath $catT -FilesToSkip @('a.txt', 'b.txt') -ErrorAction Stop)
    $joinedTimeline = ($st1 + ',' + $st2 + ',' + $st3 + ',' + $st4 + ',' + $st5)
    $checks['skip_both_a_and_b_returns_valid'] = (
        ($st5 -eq 'Valid') -and
        ($joinedTimeline -ceq 'Valid,ValidationFailed,Valid,ValidationFailed,Valid')
    )

    $catBad = Join-Path $tmp 'bad_version.cat'
    $bvType = ''
    $bvFqidHead = ''
    $bvThrew = $false
    try {
        $null = New-FileCatalog -Path $dirT -CatalogFilePath $catBad -CatalogVersion 3 -ErrorAction Stop
    } catch {
        $bvThrew = $true
        $bvType = $_.Exception.GetType().Name
        $bvFqidHead = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $checks['bad_catalog_version3_fqid'] = (
        $bvThrew -and
        ($bvType -eq 'InvalidOperationException') -and
        ($bvFqidHead -ceq 'UnKnownCatalogVersion') -and
        (-not (Test-Path -LiteralPath $catBad))
    )
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $tmp) {
    [Console]::Error.WriteLine('temp cleanup failed')
    exit 1
}

$failedKeys = @()
foreach ($k in $checks.Keys) {
    if ($checks[$k] -ne $true) { $failedKeys += $k }
}
if (($checks.Count -ne 10) -or ($failedKeys.Count -gt 0)) {
    [Console]::Error.WriteLine('PS basic failed count=' + $checks.Count + ' keys=' + ($failedKeys -join ','))
    exit 1
}
foreach ($k in $checks.Keys) {
    Write-Output ($k + '=true')
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
new_params_exact_presence=true
test_params_exact_presence=true
new_returns_fileinfo_and_cat_file=true
valid_clean_catalog_enum_string=true
no_status_property_on_result=true
tamper_a_returns_failed_no_throw=true
skip_tampered_a_returns_valid=true
delete_b_without_skip_fails=true
skip_both_a_and_b_returns_valid=true
bad_catalog_version3_fqid=true
```

![New-FileCatalog 和 Test-FileCatalog 返回值坑 终端实测输出截图](/images/ps-new-filecatalog-test-filecatalog-status-output.png)

基础脚本最上方设置 ErrorActionPreference 为 Stop、WarningPreference 为 SilentlyContinue 并关闭严格模式，所有临时文件都建在系统临时路径下随机 GUID 命名的专属根目录中，外层 try/finally 负责递归强制删除，最后再单独硬断言临时根目录已经不存在。前两行输出 `new_params_exact_presence=true` 与 `test_params_exact_presence=true` 通过 Get-Command 的参数元数据把两个命令的参数错位分工核实清楚：New-FileCatalog 的 Parameters 字典包含 Path、CatalogFilePath、CatalogVersion 而不含 FilesToSkip 和 LiteralPath；Test-FileCatalog 则包含 Path、CatalogFilePath、FilesToSkip 而不含 CatalogVersion 和 LiteralPath，两者的 ParameterSets 名称拼接起来都精确是 ByPath。这组参数表直接解释了为什么「创建时想指定跳过某文件」或「核验时想换清单版本」都行不通——它们在设计上是两条阶段分明的流水线。

`new_returns_fileinfo_and_cat_file=true` 验证创建动作的产物与返回值：传入 -CatalogVersion 2 执行 New-FileCatalog 后，指定路径的 .cat 文件真实存在且字节长度大于 0，返回值是 System.IO.FileInfo 实例，其 Length 大于 0 且 FullName 与传入的清单路径一致（忽略大小写比较相等）。这里也提醒一个输出纪律：New-FileCatalog 会实实在在往成功输出流返回一个 FileInfo 对象，如果在函数或脚本里裸写它不接住，PowerShell 会把 FileInfo 的属性表往管道下游送，轻则打印一张格式化表格干扰日志，重则破坏调用方对输出行的解析——所以演示和工程脚本里都用变量或 $null 接住它。

`valid_clean_catalog_enum_string=true` 与 `no_status_property_on_result=true` 两行专门解决返回值误判问题。对完好未改动的目录执行 Test-FileCatalog 并把返回值存进 rawGood：它的 GetType().Name 精确是 CatalogValidationStatus，GetType().FullName 精确是 System.Management.Automation.CatalogValidationStatus；强制转成 string 后精确等于 Valid，同时直接和枚举静态成员 Valid 用等号比较也为真。第二行则检查这个返回值的 PSObject.Properties 里键为 Status 的属性项是不是 null——结果它确实是 null，在严格模式关闭时直接访问点号 Status 拿到的也是空值。很多人从别的返回 PSCustomObject 的 cmdlet 迁移经验出发写出判断 Status 属性的代码，结果每次拿到的都是空值，把 Valid 也误判成失败；正确姿势就是把 Test-FileCatalog 的返回值直接当枚举值本身来比较，或者用方括号 string 类型加速器转成纯英文字符串再比较。转成字符串的写法输出不受系统中文区域设置影响，因为 PowerShell 枚举的字符串转换返回的是枚举字段标识符名本身。

中间四行构成一条精确有序的状态时间线，对应我们按发生顺序立即存入独立变量的 st1 到 st5，脚本最后用区分大小写的字符串比较把五个状态连起来的整体序列与 Valid、ValidationFailed、Valid、ValidationFailed、Valid 这条精确序列做了全等断言。第一步初始干净状态 st1 是 Valid。第二步只把 a.txt 的内容改写成更长的新文本、b.txt 原封不动，且显式带上了 -ErrorAction Stop 包在 try/catch 里：脚本记录到 st2 精确为 ValidationFailed，并且 st2NoThrow 布尔为真——也就是整个调用正常返回、一次 catch 都没进，直接证明内容篡改属于正常返回值而非错误记录，ErrorActionPreference 为 Stop 根本拦不住它。第三步保持 a 被篡改的状态加上 -FilesToSkip 只跳过 a.txt，st3 变成 Valid，说明豁免被改文件后剩余未豁免文件仍与清单一致即可判通过。第四步把目录里的 b.txt 从磁盘删掉且不加任何豁免，st4 变回 ValidationFailed，说明已登记文件缺失同样判失败且不抛异常。第五步在 a 被改、b 已删除的状态下给 -FilesToSkip 同时传 a.txt 和 b.txt，st5 竟然又变回 Valid——对应 `skip_tampered_a_returns_valid=true`、`delete_b_without_skip_fails=true` 和 `skip_both_a_and_b_returns_valid=true` 三行结果，充分证明豁免列表既豁免哈希变动也豁免文件缺失。

最后一行 `bad_catalog_version3_fqid=true` 验证创建版本的非法值处理：给 New-FileCatalog 传 -CatalogVersion 3 时，参数绑定阶段并没有拒绝这个整数（因为参数类型接收整数），而是进入 cmdlet 内部逻辑后被识别为未知目录版本，抛出异常短名为 InvalidOperationException 的错误，捕获对象 FullyQualifiedErrorId 按逗号切开的第一段用大小写敏感比较精确等于 UnKnownCatalogVersion（注意是 Un 开头后接大写 K 的拼写），并且这次失败后目标 .cat 文件也没有被创建出来。

## 常见报错与排查对照

文件目录清单校验的故障既包含「参数写错」「版本不合法」这类抛异常的错误，也包含「只返回 ValidationFailed 不抛错」的业务不一致，下表按真实报错与现象分开归纳。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ParameterBindingException` FQID `NamedParameterNotFound` | 给 `New` 传 `FilesToSkip` 或给 `Test` 传 `CatalogVersion` | 记住分工：版本号只在创建时传，`FilesToSkip` 只在核验时传 |
| 写了 `.Status` 属性判断后逻辑永远走错分支 | 返回值本身是 `CatalogValidationStatus` 枚举，没有 `Status` 属性 | 直接比较枚举 `$r -eq ...Valid` 或把返回值转成字符串比较 |
| 开启 Stop 后文件被篡改脚本仍继续往下跑 | 内容不一致只返回 `ValidationFailed` 枚举，不产生错误记录 | 门禁脚本必须显式接住返回值并判断是否为 `Valid` |
| `InvalidOperationException` FQID `UnKnownCatalogVersion` | 给 `New-FileCatalog` 传了 `1` 和 `2` 之外的版本号如 `3` | 版本号只用 `1` 或 `2`，或直接省略使用默认版本 |
| `InvalidOperationException` FQID `UnableToOpenCatalogFile` | 传给 Test 的 `.cat` 清单路径不存在或文件无法打开 | 核验前确认 `.cat` 文件路径拼写正确且已随包到位，外层加 try/catch |
| `-FilesToSkip` 传了相对路径却没豁免成功 | 豁免项写的是带子目录分隔符的路径而非文件叶子名 | 豁免项改写纯文件名，并注意同名叶子文件会被跨目录一起豁免 |
| 目录只多了一个陌生文件就返回失败状态 | 未豁免的额外未登记文件同样破坏清单一致性判定 | 清理无关临时文件后再核验，或核实该文件是否本应被打包进清单 |
| 路径含方括号时 `-Path` 解析行为异常 | 两命令均无 `-LiteralPath`，`-Path` 会按通配符模式解释特殊字符 | 测试与目标路径避免使用未转义的方括号等通配符字符 |

## 豁免匹配粒度、额外文件对照与故障分界

进阶脚本用独立的多个子目录分别测试参数交叉传错、版本 1 与默认版本、未登记额外文件单独增减的影响、把 .cat 放在被校验目录内部、清单文件缺失抛错、带目录斜杠的豁免写法、通配符与大小写豁免、同名叶子跨子目录豁免以及单文件路径输入。所有状态都在产生的那一刻立即转成字符串存进独立变量，杜绝复用临时变量导致时间线错位。

测试过程中特意把「业务校验返回枚举」和「cmdlet 抛异常」两类结果分开捕获和记录，最后在外层 finally 清理全部随机临时目录并在 finally 之外确认目录已删除，保证磁盘零残留。

```powershell
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
Set-StrictMode -Off

function Write-Utf8NoBom([string]$FilePath, [string]$Text) {
    [System.IO.File]::WriteAllText($FilePath, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('dt_cat_adv_' + [Guid]::NewGuid().ToString('N'))
$checks = [ordered]@{}

try {
    $null = New-Item -ItemType Directory -Path $tmp -Force

    $sCross = Join-Path $tmp 'cross_src'
    $null = New-Item -ItemType Directory -Path $sCross -Force
    Write-Utf8NoBom (Join-Path $sCross 'a.txt') 'cross_a'
    $catCrossNew = Join-Path $tmp 'cross_new.cat'
    $cpNewType = ''
    $cpNewFqid = ''
    try {
        $null = New-FileCatalog -Path $sCross -CatalogFilePath $catCrossNew -FilesToSkip @('a.txt') -ErrorAction Stop
    } catch {
        $cpNewType = $_.Exception.GetType().Name
        $cpNewFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $checks['cross_param_new_skip_named_param_not_found'] = (
        ($cpNewType -eq 'ParameterBindingException') -and
        ($cpNewFqid -ceq 'NamedParameterNotFound') -and
        (-not (Test-Path -LiteralPath $catCrossNew))
    )

    $catCrossBase = Join-Path $tmp 'cross_base.cat'
    $null = New-FileCatalog -Path $sCross -CatalogFilePath $catCrossBase -CatalogVersion 2 -ErrorAction Stop
    $cpTestType = ''
    $cpTestFqid = ''
    try {
        $null = Test-FileCatalog -Path $sCross -CatalogFilePath $catCrossBase -CatalogVersion 1 -ErrorAction Stop
    } catch {
        $cpTestType = $_.Exception.GetType().Name
        $cpTestFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $checks['cross_param_test_version_named_param_not_found'] = (
        ($cpTestType -eq 'ParameterBindingException') -and
        ($cpTestFqid -ceq 'NamedParameterNotFound')
    )

    $sClean = Join-Path $tmp 'clean_seq'
    $null = New-Item -ItemType Directory -Path $sClean -Force
    Write-Utf8NoBom (Join-Path $sClean 'm.txt') 'clean_m_body'
    $catV1 = Join-Path $tmp 'v1.cat'
    $catDef = Join-Path $tmp 'default_ver.cat'
    $null = New-FileCatalog -Path $sClean -CatalogFilePath $catV1 -CatalogVersion 1 -ErrorAction Stop
    $null = New-FileCatalog -Path $sClean -CatalogFilePath $catDef -ErrorAction Stop
    $v1Clean = [string](Test-FileCatalog -Path $sClean -CatalogFilePath $catV1 -ErrorAction Stop)
    $defClean = [string](Test-FileCatalog -Path $sClean -CatalogFilePath $catDef -ErrorAction Stop)
    $defLen = (Get-Item -LiteralPath $catDef).Length
    $checks['clean_v1_and_default_version_valid'] = (
        ($v1Clean -eq 'Valid') -and ($defClean -eq 'Valid') -and ($defLen -gt 0)
    )

    $catExtra = Join-Path $tmp 'extra_seq.cat'
    $null = New-FileCatalog -Path $sClean -CatalogFilePath $catExtra -CatalogVersion 1 -ErrorAction Stop
    $seqBefore = [string](Test-FileCatalog -Path $sClean -CatalogFilePath $catExtra -ErrorAction Stop)
    $extraFile = Join-Path $sClean 'unlisted_extra.dat'
    Write-Utf8NoBom $extraFile 'brand_new_unlisted_payload'
    $afterAddUnlisted = [string](Test-FileCatalog -Path $sClean -CatalogFilePath $catExtra -ErrorAction Stop)
    Remove-Item -LiteralPath $extraFile -Force -ErrorAction Stop
    $afterRemoveExtra = [string](Test-FileCatalog -Path $sClean -CatalogFilePath $catExtra -ErrorAction Stop)
    $checks['unlisted_extra_file_fails_until_removed'] = (
        ($seqBefore -eq 'Valid') -and
        ($afterAddUnlisted -eq 'ValidationFailed') -and
        ($afterRemoveExtra -eq 'Valid')
    )

    $sSelf = Join-Path $tmp 'self_cat_dir'
    $null = New-Item -ItemType Directory -Path $sSelf -Force
    Write-Utf8NoBom (Join-Path $sSelf 'a.txt') 'self_a'
    $catSelf = Join-Path $sSelf 'self.cat'
    $null = New-FileCatalog -Path $sSelf -CatalogFilePath $catSelf -CatalogVersion 2 -ErrorAction Stop
    $selfRes = [string](Test-FileCatalog -Path $sSelf -CatalogFilePath $catSelf -ErrorAction Stop)
    $checks['cat_inside_target_dir_not_treated_extra'] = ((Test-Path -LiteralPath $catSelf) -and ($selfRes -eq 'Valid'))

    $missCatPath = Join-Path $tmp 'does_not_exist_catalog.cat'
    $missCatThrew = $false
    $missCatType = ''
    $missCatFqid = ''
    try {
        $null = Test-FileCatalog -Path $sClean -CatalogFilePath $missCatPath -ErrorAction Stop
    } catch {
        $missCatThrew = $true
        $missCatType = $_.Exception.GetType().Name
        $missCatFqid = ($_.FullyQualifiedErrorId -split ',')[0]
    }
    $checks['missing_catalog_file_throws_unabletoopen'] = (
        $missCatThrew -and
        ($missCatType -eq 'InvalidOperationException') -and
        ($missCatFqid -ceq 'UnableToOpenCatalogFile')
    )

    $sSkip = Join-Path $tmp 'skip_forms'
    $null = New-Item -ItemType Directory -Path (Join-Path $sSkip 'sub') -Force
    Write-Utf8NoBom (Join-Path $sSkip 'sub\c.txt') 'ccc_orig_body'
    Write-Utf8NoBom (Join-Path $sSkip 'keep.txt') 'keep_orig_body'
    $catSkip = Join-Path $tmp 'skip_forms.cat'
    $null = New-FileCatalog -Path $sSkip -CatalogFilePath $catSkip -CatalogVersion 2 -ErrorAction Stop
    Write-Utf8NoBom (Join-Path $sSkip 'sub\c.txt') 'ccc_MODIFIED_much_longer'
    $sk0 = [string](Test-FileCatalog -Path $sSkip -CatalogFilePath $catSkip -ErrorAction Stop)
    $sk1 = [string](Test-FileCatalog -Path $sSkip -CatalogFilePath $catSkip -FilesToSkip @('sub/c.txt') -ErrorAction Stop)
    $sk2 = [string](Test-FileCatalog -Path $sSkip -CatalogFilePath $catSkip -FilesToSkip @('sub\c.txt') -ErrorAction Stop)
    $sk3 = [string](Test-FileCatalog -Path $sSkip -CatalogFilePath $catSkip -FilesToSkip @('c.txt') -ErrorAction Stop)
    $checks['skip_matches_leaf_name_not_relpath'] = (
        ($sk0 -eq 'ValidationFailed') -and
        ($sk1 -eq 'ValidationFailed') -and
        ($sk2 -eq 'ValidationFailed') -and
        ($sk3 -eq 'Valid')
    )

    $sWild = Join-Path $tmp 'skip_wild'
    $null = New-Item -ItemType Directory -Path (Join-Path $sWild 'd1') -Force
    $null = New-Item -ItemType Directory -Path (Join-Path $sWild 'd2') -Force
    $fCfg = Join-Path $sWild 'config.ini'
    $fSame1 = Join-Path $sWild 'd1\same.txt'
    $fSame2 = Join-Path $sWild 'd2\same.txt'
    $fOther = Join-Path $sWild 'd1\other.ini'
    Write-Utf8NoBom $fCfg 'cfg_orig'
    Write-Utf8NoBom $fSame1 's1_orig'
    Write-Utf8NoBom $fSame2 's2_orig'
    Write-Utf8NoBom $fOther 'oi_orig'
    Write-Utf8NoBom (Join-Path $sWild 'readme.txt') 'readme_untouched'
    $catWild = Join-Path $tmp 'skip_wild.cat'
    $null = New-FileCatalog -Path $sWild -CatalogFilePath $catWild -CatalogVersion 2 -ErrorAction Stop

    Write-Utf8NoBom $fCfg 'cfg_changed'
    Write-Utf8NoBom $fSame1 's1_changed'
    Write-Utf8NoBom $fSame2 's2_changed'
    Write-Utf8NoBom $fOther 'oi_changed'
    $wOnlySame = [string](Test-FileCatalog -Path $sWild -CatalogFilePath $catWild -FilesToSkip @('same.txt') -ErrorAction Stop)

    Write-Utf8NoBom $fOther 'oi_orig'
    $wSameOnlyWhileCfgDirty = [string](Test-FileCatalog -Path $sWild -CatalogFilePath $catWild -FilesToSkip @('same.txt') -ErrorAction Stop)
    $wCaseUpper = [string](Test-FileCatalog -Path $sWild -CatalogFilePath $catWild -FilesToSkip @('same.txt', 'CONFIG.INI') -ErrorAction Stop)

    Write-Utf8NoBom $fOther 'oi_changed_again'
    $wWildIni = [string](Test-FileCatalog -Path $sWild -CatalogFilePath $catWild -FilesToSkip @('same.txt', '*.ini') -ErrorAction Stop)

    $checks['skip_case_insensitive_wildcard_and_shared_leaf'] = (
        ($wOnlySame -eq 'ValidationFailed') -and
        ($wSameOnlyWhileCfgDirty -eq 'ValidationFailed') -and
        ($wCaseUpper -eq 'Valid') -and
        ($wWildIni -eq 'Valid')
    )

    $singleF = Join-Path $tmp 'single_target.txt'
    $singleCat = Join-Path $tmp 'single_target.cat'
    Write-Utf8NoBom $singleF 'single_v1_body'
    $null = New-FileCatalog -Path $singleF -CatalogFilePath $singleCat -CatalogVersion 2 -ErrorAction Stop
    $sfClean = [string](Test-FileCatalog -Path $singleF -CatalogFilePath $singleCat -ErrorAction Stop)
    Write-Utf8NoBom $singleF 'single_v1_body_CHANGED'
    $sfDirty = [string](Test-FileCatalog -Path $singleF -CatalogFilePath $singleCat -ErrorAction Stop)
    $checks['single_file_path_supported'] = (($sfClean -eq 'Valid') -and ($sfDirty -eq 'ValidationFailed'))

    $sNp = Join-Path $tmp 'new_parent_src'
    $null = New-Item -ItemType Directory -Path $sNp -Force
    Write-Utf8NoBom (Join-Path $sNp 'n.txt') 'np_body'
    $catInNewParent = Join-Path $tmp 'brand_new_parent_dir\out.cat'
    $retNp = New-FileCatalog -Path $sNp -CatalogFilePath $catInNewParent -CatalogVersion 2 -ErrorAction Stop
    $npRes = [string](Test-FileCatalog -Path $sNp -CatalogFilePath $catInNewParent -ErrorAction Stop)
    $rawObj = Test-FileCatalog -Path $sNp -CatalogFilePath $catInNewParent -ErrorAction Stop
    $checks['enum_value_type_and_missing_parent_created'] = (
        ($retNp -is [System.IO.FileInfo]) -and
        (Test-Path -LiteralPath $catInNewParent) -and
        ($npRes -eq 'Valid') -and
        ($rawObj.GetType().IsEnum -eq $true) -and
        ($rawObj -is [Enum]) -and
        ($rawObj.ToString() -ceq 'Valid')
    )
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $tmp) {
    [Console]::Error.WriteLine('temp adv cleanup failed')
    exit 1
}

$failedKeys = @()
foreach ($k in $checks.Keys) {
    if ($checks[$k] -ne $true) { $failedKeys += $k }
}
if (($checks.Count -ne 10) -or ($failedKeys.Count -gt 0)) {
    [Console]::Error.WriteLine('PS adv failed count=' + $checks.Count + ' keys=' + ($failedKeys -join ','))
    exit 1
}
foreach ($k in $checks.Keys) {
    Write-Output ($k + '=true')
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cross_param_new_skip_named_param_not_found=true
cross_param_test_version_named_param_not_found=true
clean_v1_and_default_version_valid=true
unlisted_extra_file_fails_until_removed=true
cat_inside_target_dir_not_treated_extra=true
missing_catalog_file_throws_unabletoopen=true
skip_matches_leaf_name_not_relpath=true
skip_case_insensitive_wildcard_and_shared_leaf=true
single_file_path_supported=true
enum_value_type_and_missing_parent_created=true
```

前两行 `cross_param_new_skip_named_param_not_found=true` 与 `cross_param_test_version_named_param_not_found=true` 把交叉传参的失败方式做成了双向实测：给 New-FileCatalog 传 -FilesToSkip 以及给 Test-FileCatalog 传 -CatalogVersion 1，两者都在 try/catch 中抛出了异常，异常类名精确为 ParameterBindingException，FullyQualifiedErrorId 逗号前首段用大小写敏感比较精确等于 NamedParameterNotFound。并且第一组测试里我们额外断言了失败之后目标 .cat 文件并不存在——参数绑定失败发生在 cmdlet 函数体执行之前，所以不会产生半截清单文件。这条结论可以直接写进 CI 脚本的排错文档：看到 NamedParameterNotFound 不要去怀疑 .cat 内容损坏，先检查是不是把两个命令的参数记反了。

接下来三行围绕版本兼容与「额外文件」三要素展开。`clean_v1_and_default_version_valid=true` 显示显式传 -CatalogVersion 1 和完全省略 -CatalogVersion 参数两种方式都能生成非空 .cat 文件，且对干净目录执行 Test-FileCatalog 返回的状态字符串都精确是 Valid；结合基础脚本里的版本 2 干净验证，说明合法版本 1、2 和默认省略版本在干净目录核验上都能通过。`unlisted_extra_file_fails_until_removed=true` 则是干净对照目录里的三步精确时间线：版本 1 干净目录先返回 Valid；在不改动任何原有文件的前提下只往目录里新写一个未在清单里登记过的额外文件 unlisted_extra.dat，返回状态立即变成 ValidationFailed；把这个额外文件删掉恢复原状后再次测试又立刻回到 Valid。这组对照非常有说服力地排除了「是不是因为原文件被动过才失败」的疑问，证明目录里未豁免的多余陌生文件本身就是独立的失败判据。

紧接着 `cat_inside_target_dir_not_treated_extra=true` 回答了一个很自然的追问：既然多出陌生文件会失败，那如果把生成的 .cat 清单文件本身就放在被校验目录里面，.cat 自己不也是一个「清单之外的文件」吗？实测把 self.cat 直接生成在目标目录里再对该目录跑 Test-FileCatalog，返回结果仍是 Valid——清单文件自身不会被当成陌生额外文件而触发误报。所以把 .cat 随目录放一起是自洽可用的，不过在发布分发时把 .cat 和压缩包分开放或固定放在外层目录通常更便于单独核对清单文件的版本。

然后三行深挖 `-FilesToSkip` 的真实匹配规则，这是进阶脚本最有实战含金量的部分。先看 `skip_matches_leaf_name_not_relpath=true`：目录里有子目录 sub 和根文件 keep.txt，只篡改 sub 下的 c.txt 后，不跳过任何文件时返回 ValidationFailed；依次尝试豁免项写成正斜杠相对路径 sub/c.txt、反斜杠相对路径 sub\c.txt，结果两次依然都返回 ValidationFailed——两种带目录分隔符的写法都没能匹配上这个文件！而把豁免项改成纯叶子名 c.txt 后立刻变成 Valid。再看 `skip_case_insensitive_wildcard_and_shared_leaf=true` 的四个连续状态：构造根目录 config.ini、两个不同子目录 d1 和 d2 下各一个同名 same.txt、子目录 d1 下另一个 other.ini 全部篡改而 readme.txt 不动；第一步只豁免 same.txt，返回 ValidationFailed（因为 ini 文件还脏着没被豁免）。第二步恢复 other.ini 但保持 config.ini 和两个子目录的 same.txt 继续被篡改，只豁免 same.txt 仍返回 ValidationFailed；紧接着把豁免数组改为纯大写的 CONFIG.INI 加上 same.txt，状态立刻变成 Valid——注意这一刻 d1 和 d2 两个子目录里的同名文件都还处于篡改状态、config.ini 的真实文件名又是小写，所以这一个 Valid 同时铁证了两件事：豁免匹配不区分文件名大小写，而且纯叶子名 same.txt 会把所有子目录里叫这个名字的文件一次性全部豁免！第三步把 other.ini 也再次改脏，豁免项传 same.txt 加星号通配符的 ini 模式，结果又变成 Valid，证明通配符同样对各级子目录的叶子名生效。

最后两行 `single_file_path_supported=true` 与 `enum_value_type_and_missing_parent_created=true` 补充了路径适用范围与返回值底层属性。很多人以为 -Path 只能传目录，实测直接把 -Path 指向单个文件并配一个对应的 .cat 路径时，New-FileCatalog 和 Test-FileCatalog 都能正常工作：干净时返回 Valid，篡改该文件内容后返回 ValidationFailed。最后一组还验证了两件事：一是给 New-FileCatalog 的 -CatalogFilePath 传一个父目录尚不存在的路径时，它会自动把缺失的父目录一并创建出来并成功写出清单，随后对这个路径做 Test 也返回 Valid——这虽然方便，但也意味着 -CatalogFilePath 的父目录路径写错字时 cmdlet 不会提醒你目录不存在，而是默默新建一个目录，排查清单找不到时记得检查这个副作用；二是 Test 返回对象 GetType().IsEnum 为真、is [Enum] 判断为真、ToString 精确为 Valid，从 .NET 类型系统层面再次确认它就是一枚货真价实的枚举标量。

## 注意事项与适用边界

- Test-FileCatalog 对篡改、缺失和额外文件只返回 `ValidationFailed` 而不抛错，`-ErrorAction Stop` 拦不住；门禁脚本必须显式检查返回值。
- 返回值是 `CatalogValidationStatus` 枚举标量本身而非报告对象，没有 `.Status` 属性，应直接比枚举或转字符串后与 `Valid` 比较。
- `-FilesToSkip` 按文件叶子名做不区分大小写且支持通配符的匹配，写带斜杠的相对路径无效；纯文件名会把各子目录同名文件一起豁免。
- 两个 cmdlet 在 PS 5.1 只有 `-Path` 没有 `-LiteralPath`，路径避免含未转义方括号；同时注意 `New` 会自动创建不存在的清单父目录。

