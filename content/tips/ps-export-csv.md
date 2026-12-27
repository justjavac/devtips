---
title: PowerShell Export-Csv 导出中文不变成问号：BOM、#TYPE 与 5.1/7.x 差异实测
slug: ps-export-csv
summary: 导出 CSV 中文变问号与多余类型行：5.1 与 7.x 编码、BOM 差异与参数组合实测。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 与 7.7.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- powershell
- cli
- troubleshooting
---

把 PowerShell 查询结果导出成 CSV 发给同事，对方用 Excel 一双击，打开后中文全变成 `??`，或者第一行数据前面莫名其妙多出一行 `#TYPE System.Management.Automation.PSCustomObject`。

这两个问题都出在 `Export-Csv` 的跨版本默认值上：Windows 自带的 PowerShell 5.1 和 PowerShell 7 在**默认编码、BOM、类型行**三处行为完全不同，网上很多教程只告诉你「加 `-Encoding UTF8`」，结果在 5.1 里照样留着 `#TYPE` 行。下面在 Windows 11 本机的 5.1.26100.10248 与 7.7.1 上分别实跑，看字节级结果。

## 操作与核心参数

如果脚本同时兼容 5.1 和 7.x，最稳妥的显式写法是根据版本参数组合或直接构造参数表（Splatting）传入，不要依赖默认编码：

```powershell
$rows = Get-Process | Select-Object -First 5 Name, Id

if ($PSVersionTable.PSVersion.Major -ge 7) {
    # PowerShell 7：默认 UTF-8 无 BOM、无 #TYPE；要给 Excel 直接双击看加 utf8Bom
    $rows | Export-Csv -Path './out.csv' -Encoding utf8Bom
} else {
    # Windows PowerShell 5.1：必须显式 UTF8，并用 -NoTypeInformation 去掉 #TYPE 行
    $rows | Export-Csv -Path './out.csv' -Encoding UTF8 -NoTypeInformation
}

# 读回验证也用显式编码
$check = Import-Csv -Path './out.csv' -Encoding UTF8
```

| 参数 / 版本组合 | 默认或实测行为 | 适用场景 |
|---|---|---|
| 5.1 默认（不加参数） | ASCII 编码、带 BOM 判断为 False、首行是 `#TYPE ...`、中文变 `??` | 不要用于含中文或交给外部程序的导出 |
| 5.1 `-Encoding UTF8` | 写出 UTF-8 带 BOM（前三字节 `239,187,191`），但仍保留 `#TYPE` 行 | 只解决中文编码，未解决首行多余记录 |
| 5.1 `-Encoding UTF8 -NoTypeInformation` | UTF-8 带 BOM、无 `#TYPE` 行、中文完整、`Import-Csv` 读回准确 | 5.1 下最省心的标准导出组合 |
| 7.x 默认（不加参数） | UTF-8 无 BOM、默认无 `#TYPE` 行、中文 UTF-8 字节完整保留 | 脚本间数据交换、Git 友好、跨平台读取 |
| 7.x `-Encoding utf8Bom` | UTF-8 带 BOM、中文完整、按 UTF-8 解出的载荷不变 | 导出给 Windows Excel 双击直接打开 |

## 本机实测：同一组含中文对象在 PS 5.1 下的三种导出对比

基础脚本在 Windows PowerShell 5.1.26100.10248 里构造包含「张三」「开发」等字段的 2 行对象，分别用默认参数、`-Encoding UTF8` 和 `-Encoding UTF8 -NoTypeInformation` 导出，然后读取文件头字节与前缀文本，并用 `Import-Csv` 读回做完整性断言。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`powershell -File .\demo.ps1`），你可以直接复制保存后运行复现：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$work = Join-Path (Get-Location).Path 'csv-lab'
New-Item -ItemType Directory -Path $work -Force | Out-Null

$rows = @(
  [pscustomobject]@{ Name = '张三'; Role = '开发'; Score = 95 },
  [pscustomobject]@{ Name = 'Alice'; Role = 'QA'; Score = 88 }
)

$fDefault = Join-Path $work 'default.csv'
$fUtf8 = Join-Path $work 'utf8.csv'
$fClean = Join-Path $work 'clean.csv'

$rows | Export-Csv -Path $fDefault
$bDef = [IO.File]::ReadAllBytes($fDefault)
$defText = [Text.Encoding]::ASCII.GetString($bDef)
$defBom = ($bDef.Length -ge 3 -and $bDef[0] -eq 239 -and $bDef[1] -eq 187 -and $bDef[2] -eq 191)
$defType = $defText.Contains('#TYPE')
$defCnLost = (-not $defText.Contains('张三')) -and $defText.Contains('??')

$rows | Export-Csv -Path $fUtf8 -Encoding UTF8
$bU8 = [IO.File]::ReadAllBytes($fUtf8)
$u8Bom = ($bU8[0] -eq 239 -and $bU8[1] -eq 187 -and $bU8[2] -eq 191)
$u8Text = [Text.Encoding]::UTF8.GetString($bU8)
$u8Type = $u8Text.Contains('#TYPE')

$rows | Export-Csv -Path $fClean -Encoding UTF8 -NoTypeInformation
$bClean = [IO.File]::ReadAllBytes($fClean)
$cleanBom = ($bClean[0] -eq 239 -and $bClean[1] -eq 187 -and $bClean[2] -eq 191)
$cleanText = [Text.Encoding]::UTF8.GetString($bClean).TrimStart([char]0xFEFF)
$cleanHeader = ($cleanText -split "`r?`n")[0]

$back = Import-Csv -Path $fClean -Encoding UTF8
$backOk = ($back.Count -eq 2 -and $back[0].Name -eq '张三' -and [int]$back[0].Score -eq 95)

if ($defBom -or -not $defType -or -not $defCnLost) { throw 'PS5 default Export-Csv assumption failed' }
if (-not $u8Bom -or -not $u8Type) { throw 'PS5 -Encoding UTF8 assumption failed' }
if (-not $cleanBom -or $cleanText.Contains('#TYPE') -or -not $backOk) { throw 'PS5 clean export failed' }

Write-Output ("ps_version=" + $PSVersionTable.PSVersion.ToString())
Write-Output ("default: bom=$defBom first_bytes=" + ($bDef[0..2] -join ',') + " has_TYPE_line=$defType chinese_turned_into_qmark=$defCnLost")
Write-Output ("utf8_param: bom=$u8Bom still_has_TYPE_line=$u8Type")
Write-Output ("utf8_plus_notype: bom=$cleanBom has_TYPE_line=$($cleanText.Contains('#TYPE')) header=$cleanHeader")
Write-Output ("import_back: rows=$($back.Count) first_name=$($back[0].Name) score=$($back[0].Score) all_ok=$backOk")
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 的真实输出如下（本次执行退出码为 0）：

```text
ps_version=5.1.26100.10248
default: bom=False first_bytes=35,84,89 has_TYPE_line=True chinese_turned_into_qmark=True
utf8_param: bom=True still_has_TYPE_line=True
utf8_plus_notype: bom=True has_TYPE_line=False header="Name","Role","Score"
import_back: rows=2 first_name=张三 score=95 all_ok=True
ALL_ASSERTIONS_PASSED
```

![PowerShell Export-Csv 导出中文不变成问号：BOM、#TYPE 与 5.1/7.x 差异实测 终端实测输出截图](/images/ps-export-csv-output.png)

三组输出的差异比看文档直观得多：默认导出前三字节是 `35,84,89`（即 ASCII 的 `#TY`），`chinese_turned_into_qmark=True`——「张三」「开发」在 5.1 默认编码下直接变成了 `??` 且**不可恢复**（数据已永久丢失，后续改编码也救不回来）。加上 `-Encoding UTF8` 后前三字节变成 UTF-8 BOM，但 `still_has_TYPE_line=True`，`#TYPE` 首行仍在。只有同时加 `-NoTypeInformation` 后 `has_TYPE_line=False`、表头干净，最终 `import_back` 读回 `rows=2`、`first_name=张三`、分数 `95` 完全正确。

## 常见报错与排查对照

导出 CSV 后「自己看着正常、别人打开出问题」的情况大多出在接收端读取方式上，按现象对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Excel 双击打开全是乱码但记事本里中文正常 | 文件是 7.x 默认的无 BOM UTF-8，而中文 Windows 的 Excel 双击导入默认按 ANSI(GBK) 猜编码 | 改用 `-Encoding utf8Bom` 重新导出；或在 Excel 里用「数据 → 从文本/CSV」手动指定 65001 (UTF-8) |
| 第一列名字变成 `#TYPE ...`，第二行才是表头 | 在 PowerShell 5.1 里导出时没加 `-NoTypeInformation` | 5.1 补上 `-NoTypeInformation`；7.x 默认已不带该行，不要重复传过时的 `-NoTypeInformation` 参数触发警告 |
| 中文已经变成 `??`，重新导出几次都没恢复 | 第一次导出就用了 5.1 默认 ASCII 编码，`??` 已写入文件 | 从原始数据源重新查询对象再导出，绝不要尝试对导出的 CSV 文件做编码转换修复 |
| 字段值里有逗号导致列错位，或 `-Append` 追加后列数对不上 | 手拼字符串写 CSV 没做引号转义；或追加对象的属性名/顺序与首次导出不一致 | 始终用 `Export-Csv` 而不是字符串拼接；追加前用 `Select-Object` 对齐属性名与顺序 |
| 7.x 脚本警告 `参数 'NoTypeInformation' 已过时` | 把 5.1 的兼容参数原样搬进了 7.x 脚本（实测会打印 obsolete 警告） | 用版本分支：5.1 传 `-NoTypeInformation`，7.x 不传；需要 `#TYPE` 时 7.x 应改用 `-IncludeTypeInformation` |

## 进阶实战：在 PowerShell 7.7.1 上验证 BOM、GBK 误读模拟与计算属性列

进阶脚本切换到 PowerShell 7.7.1（`pwsh`）执行：验证 7.x 默认导出是否保留中文且不带 BOM 和 `#TYPE`，测试 `-Encoding utf8Bom`，并模拟不支持 BOM 探测的读取端直接按 GBK 解码无 BOM CSV 的结果，最后演示用 `Select-Object` 计算属性重命名中文列名和格式化数字。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$work = Join-Path (Get-Location).Path 'csv-ps7-lab'
New-Item -ItemType Directory -Path $work -Force | Out-Null

$rows = @(
  [pscustomobject]@{ Name = '张三'; Role = '开发'; Score = 95 },
  [pscustomobject]@{ Name = '李四'; Role = '测试'; Score = 88 }
)

$fDef = Join-Path $work 'ps7-default.csv'
$fBom = Join-Path $work 'ps7-utf8bom.csv'

$rows | Export-Csv -Path $fDef
$rows | Export-Csv -Path $fBom -Encoding utf8Bom

$bDef = [IO.File]::ReadAllBytes($fDef)
$bBom = [IO.File]::ReadAllBytes($fBom)

$defBom = ($bDef[0] -eq 239 -and $bDef[1] -eq 187 -and $bDef[2] -eq 191)
$bomBom = ($bBom[0] -eq 239 -and $bBom[1] -eq 187 -and $bBom[2] -eq 191)
$defText = [Text.Encoding]::UTF8.GetString($bDef)
$defHasType = $defText.Contains('#TYPE')

# 模拟不支持 BOM 检测、直接按系统 ANSI(GBK/CP936) 解码 CSV 的读取端（如部分 Excel 双击导入）
$gbk = [Text.Encoding]::GetEncoding(936)
$gbkOnDef = $gbk.GetString($bDef)

$backDef = Import-Csv -Path $fDef
$backBom = Import-Csv -Path $fBom
$backOk = ($backDef[1].Name -eq '李四' -and $backBom[0].Name -eq '张三' -and $backDef.Count -eq 2)

if ($defBom -or -not $bomBom -or $defHasType -or -not $backOk) { throw 'PS7 Export-Csv default/utf8Bom assertions failed' }
$gbkChanged = ($gbkOnDef -ne $defText)

Write-Output ("ps_version=" + $PSVersionTable.PSVersion.ToString())
Write-Output ("ps7_default: bom=$defBom has_TYPE_line=$defHasType utf8_chinese_kept=$($defText.Contains('张三'))")
Write-Output ("ps7_utf8Bom: bom=$bomBom payload_utf8_chinese_kept=$([Text.Encoding]::UTF8.GetString($bBom).Contains('张三'))")
Write-Output ("ansi_gbk_direct_decode_simulation: differs_from_utf8=$gbkChanged contains_original_chinese=$($gbkOnDef.Contains('张三'))")
Write-Output ("import_csv_back: default_rows=$($backDef.Count) bom_rows=$($backBom.Count) ok=$backOk")

# 自定义列名与类型转换
$csvCustom = $rows | Select-Object @{ n = '姓名'; e = { $_.Name } }, @{ n = '分数文本'; e = { '{0:D3}' -f $_.Score } } | ConvertTo-Csv
Write-Output ("calculated_properties_csv_line2=" + $csvCustom[1])
Write-Output 'ALL_ASSERTIONS_PASSED'
exit 0
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
ps_version=7.7.1
ps7_default: bom=False has_TYPE_line=False utf8_chinese_kept=True
ps7_utf8Bom: bom=True payload_utf8_chinese_kept=True
ansi_gbk_direct_decode_simulation: differs_from_utf8=True contains_original_chinese=False
import_csv_back: default_rows=2 bom_rows=2 ok=True
calculated_properties_csv_line2="张三","095"
ALL_ASSERTIONS_PASSED
```

实测 7.7.1 默认导出 `bom=False`、`has_TYPE_line=False` 且 `utf8_chinese_kept=True`——中文本身是完好的 UTF-8。问题出在读取端：用 GBK 直接解这段无 BOM 字节时，`differs_from_utf8=True` 且 `contains_original_chinese=False`（字节序列被错解成另一批汉字，这就是 Excel 双击乱码的本质）。改成 `-Encoding utf8Bom` 后 `bom=True` 且载荷 UTF-8 中文不变，`Import-Csv` 两种文件都能 `rows=2` 准确读回。末尾用 `@{ n = '姓名'; e = ... }` 和 `{0:D3}` 格式化生成的 CSV 行精确输出 `"张三","095"` 的等价内容（`calculated_properties_csv_line2`），说明导出前可以先自由塑形列名和格式。

## 注意事项与适用边界

- `Import-Csv` 读回后所有字段都是字符串类型（如分数 `'95'` 要参与计算需自行 `[int]` 转换）；不要指望 CSV 保留整数、布尔或嵌套对象类型，复杂对象请改用 JSON
- 含敏感信息的查询结果（如完整进程路径、用户目录）导出分享前注意脱敏
- `Export-Csv` 默认会覆盖同名文件且不加提示；写重要文件前先确认路径，必要时先导出到临时文件再原子替换
- `-Delimiter` 默认是逗号；个别欧洲区域系统 Excel 期望分号，可显式传 `-Delimiter ';'` 而不要依赖 `-UseCulture` 猜区域设置
