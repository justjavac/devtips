---
title: DataTable 行状态流转、约束回滚与 Compute 类型陷阱
slug: ps-datatable-rowstate-constraints-compute
summary: DataTable 新增行拒绝即移除，标记删除提交才清除，空集 Sum 返回空值标记。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-12-28'
publishedAt: '2026-12-28'
tags:
- powershell
- dotnet
- datatable
- system-data
---

在 PowerShell 5.1 里用内存对象 System.Data.DataTable 做本地数据校验与批量试算时，把它当成普通二维数组或哈希表集合会在行状态、约束触发时机和聚合返回值类型上接连踩坑。

DataTable 自带完整的行状态机：NewRow 出来是 Detached 游离态，往字段赋值并不会改变它，只有 Rows.Add 之后才进入 Added；AcceptChanges 后转为 Unchanged，修改字段进入 Modified，RejectChanges 再把未提交改动连同字段值一起回滚。最容易误判的是 Added 与 Deleted 的归宿不对称：未提交的 Added 行被 RejectChanges 直接踢出表退回游离态，而 Delete 标记过的行在 AcceptChanges 之前仍留在 Rows 集合里占用计数，只看 Rows.Count 或乱用下标读取就会拿到逻辑上失效的数据。

约束与查询也有自己的前置契约。主键重复和空值违规走 ADO.NET 约束体系，Rows.Find 在未设 PrimaryKey 时抛 MissingPrimaryKeyException，设了主键查不到值则返回空。表达式列设置 Expression 后自动只读、读取时实时求值。Compute 的返回类型也不总是列本身类型：对 32 位整型列求 Sum 返回 Int64，求 Avg 会把小数截断后返回 Int32，空结果集的 Sum 返回 DBNull 而 Count 返回整数零。省略类型检查直接强转做后续运算，边界数据上就会悄悄算错。

本篇全程只操作内存里的 DataTable、DataColumn 和 DataRow，不连接任何数据库，不引入 SqlConnection、SqlDataAdapter，也不展开 DataView。所有预期报错都在脚本内沿 InnerException 链收集类型 FullName 拼成纯 ASCII 字符串断言，绝不打印或断言会随系统语言本地化的 Message 文案。两组各十项布尔断言覆盖列默认值、六段状态序列、约束链、Compute 类型矩阵、Select 语法、BeginEdit 编辑缓冲与 Clone 和 Copy 独立性。

## 操作与核心参数

下面的 PowerShell 核心脚本在纯内存里搭一张 Orders 表：主键是整型 Id，另有整型 Qty、decimal 类型的 Price 和表达式为 Qty 乘 Price 的 Total 列。脚本跟踪一行数据从 NewRow 游离态到入表、提交、把数量改成 5 再拒绝提交的过程，打印五段状态序列（Detached、Added、Unchanged、Modified、Unchanged），并显示修改时算出的 Total 是 7.5、回滚后 Qty 恢复为 2。

后半段演示三条排错链：重复主键经 Rows.Add 方法调用被包成 MethodInvocationException 加 ConstraintException，给表达式列赋残句被属性 setter 包成 SetValueInvocationException 加 SyntaxErrorException，调用 Compute 传不存在的函数得到 EvaluateException。随后把数量改成 3 提交后求 Sum 得到 3 且类型 Int64、空集 Sum 是 DBNull，最后验证 Clone 行数为 0，改 Copy 副本的数量后原表数量仍是 3。

```powershell
$ErrorActionPreference = 'Stop'
function Get-ExcChain([scriptblock]$Action) {
  try { $null = & $Action; return 'NO_ERR' } catch {
    $names = @(); $ex = $_.Exception
    while ($null -ne $ex) { $names += $ex.GetType().FullName; $ex = $ex.InnerException }
    return ($names -join '>')
  }
}
$lines = New-Object System.Collections.Generic.List[string]
$t = [System.Data.DataTable]::new('Orders')
$idCol = $t.Columns.Add('Id', [int]); $qtyCol = $t.Columns.Add('Qty', [int])
$null = $t.Columns.Add('Price', [decimal]); $calc = $t.Columns.Add('Total', [decimal])
$calc.Expression = 'Qty * Price'; $t.PrimaryKey = [System.Data.DataColumn[]]@($idCol)
$r = $t.NewRow(); $r['Id'] = 1; $r['Qty'] = 2; $r['Price'] = [decimal]1.5
$states = @($r.RowState.ToString())
$null = $t.Rows.Add($r); $states += $r.RowState.ToString()
$t.AcceptChanges(); $states += $r.RowState.ToString()
$r['Qty'] = 5; $states += $r.RowState.ToString(); $totalMod = [string]$r['Total']
$t.RejectChanges(); $states += $r.RowState.ToString()
$lines.Add('states=' + ($states -join ',') + ' qty_after_reject=' + $r['Qty'] + ' total_was=' + $totalMod)
$lines.Add('allow_null_default=' + $qtyCol.AllowDBNull + ' total_readonly=' + $calc.ReadOnly)
$dup = $t.NewRow(); $dup['Id'] = 1
$lines.Add('dup_pk=' + (Get-ExcChain { $null = $t.Rows.Add($dup) }))
$lines.Add('bad_expr_set=' + (Get-ExcChain { $calc.Expression = 'Qty +' }))
$lines.Add('bad_fn_compute=' + (Get-ExcChain { $null = $t.Compute('NoFunc(Qty)', '') }))
$r['Qty'] = 3; $t.AcceptChanges()
$sum = $t.Compute('Sum(Qty)', ''); $empty = $t.Compute('Sum(Qty)', 'Id > 99')
$lines.Add('sum=' + $sum + ':' + $sum.GetType().Name + ' empty_sum_is_dbnull=' + ($empty -is [DBNull]))
$cl = $t.Clone(); $cp = $t.Copy(); $cp.Rows[0]['Qty'] = 777
$lines.Add('clone_rows=' + $cl.Rows.Count + ' orig_qty_after_copy_edit=' + $t.Rows[0]['Qty'])
$nl = [string][char]10
$bytes = [System.Text.Encoding]::ASCII.GetBytes(($lines -join $nl) + $nl)
$so = [Console]::OpenStandardOutput(); $so.Write($bytes, 0, $bytes.Length); $so.Flush()
```

| 参数 / 方法 | 默认契约与返回值 | 本机实测边界行为 |
|---|---|---|
| Columns.Add 方法新增列默认属性与类型 | 添加列后 AllowDBNull 默认 True，AutoIncrement 默认 False | int 值类型列默认也允许空值；设主键后该列 Unique 自动联动变为 True |
| Expression 表达式列 ReadOnly 与计算属性 | 赋值如 Qty * Price 后自动只读 ReadOnly 为 True，读取时实时计算 | 手改单元格抛 ReadOnlyException；非法表达式在赋值瞬间就抛错且保留原公式 |
| AcceptChanges 提交方法行为 | 把 Added 和 Modified 行固化为 Unchanged，并物理移除已标 Deleted 的行 | 提交后 GetChanges 返回空值；标记 Deleted 的期间 Rows.Count 仍包含被删行 |
| RejectChanges 回滚方法行为 | 撤销已提交行的修改恢复旧值，未提交的 Added 行被移除并变 Detached | 回滚针对表内已追踪变更；对游离态尚未 Rows.Add 的行不产生影响 |
| Rows.Add 与 Rows.Find 约束 | Rows.Add 把游离行纳入表追踪；Find 依赖 PrimaryKey 做主键精确查找 | 重复主键抛 ConstraintException；无主键 Find 抛 MissingPrimaryKey，已标删行查不到 |
| Compute(expr, filter) 聚合 | 在过滤后的行集上求值表达式，过滤串为空串表示作用于全表有效行 | int 列 Sum 返 Int64、Count 返 Int32、Avg 截断小数也返 Int32；空集 Sum 返 DBNull |
| Select(filter, sort) 过滤排序 | 返回匹配的 DataRow 数组，第二参可指定排序列与 ASC 或 DESC 方向 | 支持 IN、LIKE 与比较组合；不支持 SQL 的 BETWEEN 关键字，误写抛 EvaluateException |

## 订单内存表批量试算、约束校验与整批回滚场景

设想你在 PowerShell 脚本里接收一批订单导入数据，先放进内存 DataTable 做数量非空、主键不重复和金额联动校验，合格后再提交给后续导出步骤，一旦整批不合格就统一撤销。DataTable 的行状态机正好能把未提交缓冲和已确认状态分开，但前提是用对它的规则。

实操时先给 Id 列设 PrimaryKey，再把 Qty 的 AllowDBNull 显式设为 False，不要指望 int 列默认非空。Total 表达式列设好后不要手改。批量加行调用 NewRow 和 Rows.Add 后新行处于 Added，不会污染已提交基准；用 Compute 试算时先检查空集 Sum 是否返回 DBNull，再留意结果是 Int64。发现批次有问题直接 RejectChanges：这批 Added 行会被整体移除退回游离态，原有修改也会恢复原值。

作废已有订单调 Delete 后该行处于 Deleted，AcceptChanges 前 Rows.Count 不减，而 Rows.Find 已查不到它，读 Current 版本还会报版本不存在。提交前统计有效行请用 Select 或先过滤 RowState。旁路试算选 Copy 而非只拷结构的 Clone，注意 Copy 保留拷贝时行状态，对副本 RejectChanges 只清副本自己的 Added 行。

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

$DTType = [System.Data.DataTable]

function New-OrdersTable {
  $t = $DTType::new('Orders')
  $null = $t.Columns.Add('Id', [int])
  $null = $t.Columns.Add('Name', [string])
  $qtyCol = $t.Columns.Add('Qty', [int])
  $null = $t.Columns.Add('Price', [decimal])
  $calcCol = $t.Columns.Add('Total', [decimal])
  $calcCol.Expression = 'Qty * Price'
  $t.PrimaryKey = [System.Data.DataColumn[]]@($t.Columns['Id'])
  $null = $qtyCol
  return ,$t
}

function New-RowVals($t, [int]$id, [string]$name, [int]$qty, [decimal]$price) {
  $r = $t.NewRow()
  $r['Id'] = $id
  $r['Name'] = $name
  $r['Qty'] = $qty
  $r['Price'] = $price
  return ,$r
}

$script:failures = @()
function Test-One([string]$Name, [scriptblock]$Action) {
  try {
    $r = & $Action
    if ($r -is [bool] -and $r) { return $true }
    $script:failures += ($Name + ':nontrue')
    return $false
  } catch {
    $script:failures += ($Name + ':' + $_.Exception.GetType().FullName)
    return $false
  }
}

$c1 = Test-One 'init_schema_and_column_defaults' {
  $t = $DTType::new('Orders')
  $idCol = $t.Columns.Add('Id', [int])
  $qtyCol = $t.Columns.Add('Qty', [int])
  $s1 = $t.TableName -eq 'Orders' -and $t.Rows.Count -eq 0 -and $t.Columns.Count -eq 2
  $s2 = $qtyCol.AllowDBNull -eq $true -and $idCol.AutoIncrement -eq $false -and $idCol.Unique -eq $false
  $qtyCol.AllowDBNull = $false
  $s3 = $qtyCol.AllowDBNull -eq $false
  $t.PrimaryKey = [System.Data.DataColumn[]]@($idCol)
  $s4 = $t.PrimaryKey.Count -eq 1 -and $t.PrimaryKey[0].ColumnName -eq 'Id' -and $idCol.Unique -eq $true -and $t.PrimaryKey[0].GetType().Name -eq 'DataColumn'
  return ($s1 -and $s2 -and $s3 -and $s4)
}

$c2 = Test-One 'expression_column_readonly_live' {
  $t = New-OrdersTable
  $calcCol = $t.Columns['Total']
  $s1 = $calcCol.ReadOnly -eq $true -and $calcCol.Expression -eq 'Qty * Price' -and $t.Columns.Contains('Total')
  $r1 = New-RowVals $t 1 'a' 2 ([decimal]1.5)
  $null = $t.Rows.Add($r1)
  $s2 = [string]$r1['Total'] -eq '3.0'
  $r1['Qty'] = 5
  $s3 = [string]$r1['Total'] -eq '7.5'
  $chain = Get-ExcChain { $r1['Total'] = [decimal]99 }
  $s4 = $chain -eq 'System.Data.ReadOnlyException'
  return ($s1 -and $s2 -and $s3 -and $s4)
}

$c3 = Test-One 'rowstate_six_stage_sequence' {
  $t = New-OrdersTable
  $r1 = $t.NewRow()
  $st1 = $r1.RowState.ToString()
  $r1['Id'] = 1; $r1['Name'] = 'a'; $r1['Qty'] = 2; $r1['Price'] = [decimal]1.5
  $st2 = $r1.RowState.ToString()
  $null = $t.Rows.Add($r1)
  $st3 = $r1.RowState.ToString()
  $tot1 = [string]$r1['Total']
  $t.AcceptChanges()
  $st4 = $r1.RowState.ToString()
  $r1['Qty'] = 5
  $st5 = $r1.RowState.ToString()
  $tot2 = [string]$r1['Total']
  $t.RejectChanges()
  $st6 = $r1.RowState.ToString()
  $seq = @($st1, $st2, $st3, $st4, $st5, $st6) -join ','
  return ($seq -eq 'Detached,Detached,Added,Unchanged,Modified,Unchanged' -and $tot1 -eq '3.0' -and $tot2 -eq '7.5' -and [int]$r1['Qty'] -eq 2)
}

$c4 = Test-One 'reject_added_removes_detaches_row' {
  $t = New-OrdersTable
  $r1 = New-RowVals $t 1 'a' 2 ([decimal]1.5)
  $null = $t.Rows.Add($r1)
  $t.AcceptChanges()
  $r2 = New-RowVals $t 2 'b' 3 ([decimal]2)
  $null = $t.Rows.Add($r2)
  $cntBefore = $t.Rows.Count
  $stBefore = $r2.RowState.ToString()
  $t.RejectChanges()
  $cntAfter = $t.Rows.Count
  $stAfter = $r2.RowState.ToString()
  return ($cntBefore -eq 2 -and $stBefore -eq 'Added' -and $cntAfter -eq 1 -and $stAfter -eq 'Detached' -and $t.Rows.IndexOf($r2) -lt 0 -and [int]$r1['Qty'] -eq 2)
}

$c5 = Test-One 'deleted_lingers_until_accept' {
  $t = New-OrdersTable
  $r1 = New-RowVals $t 1 'a' 2 ([decimal]1.5)
  $r2 = New-RowVals $t 2 'b' 4 ([decimal]2)
  $null = $t.Rows.Add($r1)
  $null = $t.Rows.Add($r2)
  $t.AcceptChanges()
  $r2.Delete()
  $stDel = $r2.RowState.ToString()
  $cntDuring = $t.Rows.Count
  $findNull = ($null -eq $t.Rows.Find(2))
  $curChain = Get-ExcChain { $null = $r2.Item('Qty', [System.Data.DataRowVersion]::Current) }
  $origVal = [string]$r2.Item('Qty', [System.Data.DataRowVersion]::Original)
  $t.AcceptChanges()
  $cntAfter = $t.Rows.Count
  $noOrig = -not $r2.HasVersion([System.Data.DataRowVersion]::Original)
  return ($stDel -eq 'Deleted' -and $cntDuring -eq 2 -and $findNull -and $origVal -eq '4' -and $cntAfter -eq 1 -and $noOrig -and $curChain -eq 'System.Management.Automation.GetValueInvocationException>System.Management.Automation.MethodInvocationException>System.Data.VersionNotFoundException')
}

$c6 = Test-One 'duplicate_pk_constraint_chain' {
  $t = New-OrdersTable
  $r1 = New-RowVals $t 1 'a' 2 ([decimal]1.5)
  $null = $t.Rows.Add($r1)
  $t.AcceptChanges()
  $before = $t.Rows.Count
  $rDup = New-RowVals $t 1 'dup' 1 ([decimal]1)
  $chain = Get-ExcChain { $null = $t.Rows.Add($rDup) }
  $after = $t.Rows.Count
  return ($chain -eq 'System.Management.Automation.MethodInvocationException>System.Data.ConstraintException' -and $before -eq 1 -and $after -eq $before)
}

$c7 = Test-One 'not_null_constraints_chains' {
  $t = New-OrdersTable
  $t.Columns['Qty'].AllowDBNull = $false
  $r1 = New-RowVals $t 1 'a' 2 ([decimal]1.5)
  $null = $t.Rows.Add($r1)
  $t.AcceptChanges()
  $rNull = $t.NewRow()
  $rNull['Id'] = 9
  $rNull['Qty'] = [DBNull]::Value
  $cntBefore = $t.Rows.Count
  $addChain = Get-ExcChain { $null = $t.Rows.Add($rNull) }
  $cntAfterAdd = $t.Rows.Count
  $setChain = Get-ExcChain { $r1['Qty'] = [DBNull]::Value }
  $valKept = [int]$r1['Qty'] -eq 2
  return ($addChain -eq 'System.Management.Automation.MethodInvocationException>System.Data.NoNullAllowedException' -and $cntAfterAdd -eq $cntBefore -and $setChain -eq 'System.Data.NoNullAllowedException' -and $valKept)
}

$c8 = Test-One 'find_requires_pk_missing_null' {
  $tNoPk = $DTType::new('NoPk')
  $null = $tNoPk.Columns.Add('K', [int])
  $chain = Get-ExcChain { $null = $tNoPk.Rows.Find(1) }
  $t = New-OrdersTable
  $r1 = New-RowVals $t 1 'a' 2 ([decimal]1.5)
  $null = $t.Rows.Add($r1)
  $t.AcceptChanges()
  $miss = $t.Rows.Find(999)
  $hit = $t.Rows.Find(1)
  return ($chain -eq 'System.Management.Automation.MethodInvocationException>System.Data.MissingPrimaryKeyException' -and $null -eq $miss -and $null -ne $hit -and [string]$hit['Name'] -eq 'a')
}

$c9 = Test-One 'select_filter_sort_empty_count' {
  $t = New-OrdersTable
  $null = $t.Rows.Add((New-RowVals $t 1 'a' 2 ([decimal]1.5)))
  $null = $t.Rows.Add((New-RowVals $t 3 'c' 10 ([decimal]1.25)))
  $null = $t.Rows.Add((New-RowVals $t 2 'b' 4 ([decimal]2)))
  $t.AcceptChanges()
  $selDesc = $t.Select('Qty >= 1', 'Id DESC')
  $idsDesc = @($selDesc | ForEach-Object { [string]$_[0] }) -join ','
  $selAsc = $t.Select('Qty >= 2', 'Qty ASC')
  $idsAsc = @($selAsc | ForEach-Object { [string]$_[0] }) -join ','
  $selInLike = $t.Select("Id IN (1,3) AND Name LIKE 'a%'")
  $selNone = $t.Select("Name = 'nope'")
  return ($selDesc -is [array] -and $idsDesc -eq '3,2,1' -and $idsAsc -eq '1,2,3' -and $selInLike.Count -eq 1 -and $selNone.Count -eq 0)
}

$c10 = Test-One 'clone_structure_copy_independent' {
  $t = New-OrdersTable
  $t.Columns['Qty'].AllowDBNull = $false
  $null = $t.Rows.Add((New-RowVals $t 1 'a' 2 ([decimal]1.5)))
  $t.AcceptChanges()
  $cl = $t.Clone()
  $cp = $t.Copy()
  $origState = $t.Rows[0].RowState.ToString()
  $cp.Rows[0]['Qty'] = 777
  $s1 = $cl.Rows.Count -eq 0 -and $cl.Columns.Count -eq $t.Columns.Count -and $cl.PrimaryKey.Count -eq 1
  $s2 = $cl.Columns['Total'].Expression -eq 'Qty * Price' -and $cl.Columns['Qty'].AllowDBNull -eq $false -and $cl.Constraints.Count -eq $t.Constraints.Count
  $s3 = $cp.Rows.Count -eq $t.Rows.Count -and [int]$t.Rows[0]['Qty'] -eq 2
  $s4 = $t.Rows[0].RowState.ToString() -eq $origState -and $cp.Rows[0].RowState.ToString() -eq 'Modified' -and -not [object]::ReferenceEquals($cp, $t)
  return ($s1 -and $s2 -and $s3 -and $s4)
}

$flags = @($c1, $c2, $c3, $c4, $c5, $c6, $c7, $c8, $c9, $c10)
$keys = @(
  'init_schema_column_defaults',
  'expr_col_readonly_live_value',
  'rowstate_six_stage_sequence',
  'reject_added_removes_detaches',
  'deleted_lingers_find_skips',
  'duplicate_pk_constraint_chain',
  'not_null_insert_and_edit_chains',
  'find_needs_pk_missing_null',
  'select_filter_sort_empty_zero',
  'clone_structure_copy_independent'
)
$allOk = $flags.Count -eq 10 -and $script:failures.Count -eq 0
for ($i = 0; $i -lt $flags.Count; $i++) { if ($flags[$i] -ne $true) { $allOk = $false; $script:failures += $keys[$i] } }
if (-not $allOk) {
  [Console]::Error.WriteLine(($script:failures -join ';'))
  exit 1
}
for ($i = 0; $i -lt 10; $i++) { Write-Output ($keys[$i] + '=true') }
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
init_schema_column_defaults=true
expr_col_readonly_live_value=true
rowstate_six_stage_sequence=true
reject_added_removes_detaches=true
deleted_lingers_find_skips=true
duplicate_pk_constraint_chain=true
not_null_insert_and_edit_chains=true
find_needs_pk_missing_null=true
select_filter_sort_empty_zero=true
clone_structure_copy_independent=true
```

![DataTable 行状态流转、约束回滚与 Compute 类型陷阱 终端实测输出截图](/images/ps-datatable-rowstate-constraints-compute-output.png)

前三项把表结构默认值与最核心的行状态机测清楚了。`init_schema_column_defaults=true` 从零建表确认 TableName 是 Orders，初始行列数都为零；加入两个 int 列后 Qty 的 AllowDBNull 默认是 True 而不是 False，AutoIncrement 和 Unique 默认均为 False；把 Qty 的 AllowDBNull 改 False 生效后，将 Id 列强转成 DataColumn 数组赋给 PrimaryKey（避免 PS 单元素解包歧义），PrimaryKey.Count 为 1、首列名为 Id、元素类型名是 DataColumn，且 Id 列的 Unique 自动变为 True。很多脚本默认数值列不能存空值，正是栽在 AllowDBNull 默认 True 上。`expr_col_readonly_live_value=true` 验证计算列：Total 设置 Qty 乘 Price 表达式后 ReadOnly 自动为 True、列集合包含它，行里 Qty 为 2、Price 为 decimal 1.5 时读 Total 字符串精确是 3.0（保留 decimal 标度），Qty 改成 5 后不用手动刷新，下一次读取直接变成 7.5；若手改 Total 单元格为 99，经异常链辅助函数得到 System.Data.ReadOnlyException（走 PS 下标 setter 路径所以不带 MethodInvocationException 外层）。`rowstate_six_stage_sequence=true` 串出精确六段状态字符串 Detached,Detached,Added,Unchanged,Modified,Unchanged：NewRow 是 Detached，赋完四个字段值仍是 Detached，Rows.Add 后才 Added，AcceptChanges 后 Unchanged，Qty 改 5 变 Modified，RejectChanges 后回到 Unchanged 且 Qty 回滚成 2。可见游离态赋值不算表级变更，而 RejectChanges 是真把字段值回滚而不只是换标签。

第 4、5 项对照 Added 与 Deleted 在提交和回滚下的非对称归宿，这也是脚本最容易误判的地方。`reject_added_removes_detaches=true` 在已有一行已提交 Id 1 的基础上再 Rows.Add 一行 Id 2，Rows.Count 从 1 变 2，新行为 Added；此时调 RejectChanges，Rows.Count 回到 1，新加那行的 RowState 并没有变 Unchanged 留下，而是退回 Detached，Rows.IndexOf 检查确认它已不在表中（索引小于 0）。所以拒绝提交对新增行意味着取消添加并释放回游离态，不会自动转成已提交数据。`deleted_lingers_find_skips=true` 演示标记删除：对两行均已提交的表把 Id 2 调用 Delete，RowState 变 Deleted，但 AcceptChanges 之前 Rows.Count 仍是 2（行对象还留在 Rows 集合里），而按主键 2 调 Rows.Find 却返回空值（Find 跳过 Deleted 行）。用显式版本参数调 Item 读它的 Current 版本，Get-ExcChain 给出精确三层链：GetValueInvocationException 大于 MethodInvocationException 大于 System.Data.VersionNotFoundException——既说明 Deleted 行已无 Current 版本，也展示了 PS 方法读取的包装层级；但用 Original 版本参数仍读到删除前的 4。执行 AcceptChanges 后 Rows.Count 才真正减到 1，该行连 Original 版本也不再保留。所以提交前遍历时不能把 Rows.Count 直接当有效数据条数。

第 6、7、8 项聚焦约束拦截与主键查询的前置条件。`duplicate_pk_constraint_chain=true` 在已有主键 Id 1 的表里再 Rows.Add 一行 Id 1，异常链精确是 MethodInvocationException 大于 System.Data.ConstraintException，添加前后 Rows.Count 都保持 1——失败的行添加被原子拒绝，不会在表里留下半截脏行。`not_null_insert_and_edit_chains=true` 把 Qty 的 AllowDBNull 设为 False 后对比两条路径：新建游离行把 Qty 赋 DBNull.Value 再 Rows.Add，得到 MethodInvocationException 套 NoNullAllowedException，行数不变；而在一行已提交的行上用下标赋值 Qty 为 DBNull.Value，异常链直接是 System.Data.NoNullAllowedException（无外层方法包装），且原值 2 保留不变。这说明非空检查在赋值当下就会执行，同时 PS 5.1 对方法调用和下标 setter 的异常包装不同，做错误分类应扫描整条链里的 .NET 类型名而不是只看最外层。`find_needs_pk_missing_null=true` 验证 Rows.Find：一张只加了整型列 K、未设 PrimaryKey 的表调 Rows.Find 1 得 MethodInvocationException 套 MissingPrimaryKeyException（即使数据本身唯一也必须显式建主键）；设好主键后查不存在的 999 返回空值（null 等值判断为 True），查存在的 1 返回非空行且 Name 读出为 a。

最后两项比较查询结果与整表复制方式。`select_filter_sort_empty_zero=true` 在 Id 1（Qty 2）、Id 3（Qty 10）、Id 2（Qty 4）三行已提交数据上做过滤排序：条件 Qty 大于等于 1 配 Id DESC 返回的是数组（is 数组检查为 True），首列拼接 Id 精确为 3,2,1；改按 Qty ASC 排序后拼接 Id 变成 1,2,3（排序键是 Qty 不是 Id）；用 Id IN (1,3) AND Name LIKE a% 只命中 1 行（Name 为 a 的行）；条件 Name 等于 nope 匹配不到任何行，返回结果 Count 精确为 0，不抛错也不是异常空引用。`clone_structure_copy_independent=true` 把 Clone 与 Copy 做了四维对照：Clone 出来的表行数为 0、列数与原表一致，PrimaryKey.Count 为 1，Total 的 Expression 保留，先前改过的 Qty 列 AllowDBNull 等于 False 也照样被复制，Constraints 数量与原表一致（主键的唯一约束一起被拷入）；Copy 得到的表行数与原表相等，把副本第 0 行 Qty 改成 777 后原表该行仍是 2 且 RowState 保持 Unchanged，副本那行变为 Modified，ReferenceEquals 确认两者不是同一对象。顺带一个我们实测踩到的坑：Clone 连非空约束一起拷，往克隆表直接塞一个没填必填列的空 NewRow 会当场抛 NoNullAllowedException——克隆出来的是带完整约束的空壳而非裸容器。

## 常见报错与排查对照

下面这张表汇总了 PowerShell 5.1 操作 DataTable 时最常见的报错类型、状态现象与处理办法。定位时优先看异常链末端的 .NET 异常类型，外层 Automation 包装只反映你调用的是方法、属性还是下标。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| System.Data.ConstraintException | 向已设主键的表添加重复主键值，或违反唯一约束条件 | 入库前用 Rows.Find 预查主键，或捕获约束异常后改走更新已有行路径 |
| System.Data.NoNullAllowedException | 列 AllowDBNull 为 False 时写入 DBNull 或新行漏填必填字段 | 显式给列设默认值并补全字段，注意 Clone 得到的表同样继承非空约束 |
| System.Data.ReadOnlyException | 试图给设置了 Expression 的计算列直接赋新值 | 改为修改表达式依赖的源列让它自动重算，不要直接写计算列 |
| System.Data.MissingPrimaryKeyException | 未给 DataTable 设置 PrimaryKey 就调用 Rows.Find | 先给 PrimaryKey 赋 DataColumn 数组，再使用 Find 做精确主键查询 |
| System.Data.SyntaxErrorException | Expression 赋了残句或 Select 过滤串写了连续两个等号等残句 | 检查比较符配对、括号与单引号闭合，批量应用前先小样本试跑 |
| System.Data.EvaluateException | 引用了不存在的列名、函数名，或在过滤串里误用 SQL 的 BETWEEN | 核对列名与内置函数，范围条件用大于等于和小于等于加 AND 改写 |
| Deleted 行计数或版本读取异常 | Delete 后未 AcceptChanges 就按 Rows.Count 统计或读 Current 版本 | 遍历前过滤 RowState 或用 Select 取有效行，物理清理交给提交步骤 |

## Compute 聚合类型矩阵与表达式异常分层定位

进阶脚本把镜头对准 Compute 与表达式求值最隐蔽的几块区域：聚合返回类型与空集语义组合、语法错误和求值错误的异常分类树、BeginEdit 期间 Proposed 与 Current 版本的并存和取消回退，以及 GetChanges 与 Copy 对行状态的真实处理。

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

$DTType = [System.Data.DataTable]

function New-SampleTable {
  $t = $DTType::new('Sample')
  $null = $t.Columns.Add('Id', [int])
  $null = $t.Columns.Add('Name', [string])
  $null = $t.Columns.Add('Qty', [int])
  $null = $t.Columns.Add('Price', [decimal])
  $calcCol = $t.Columns.Add('Total', [decimal])
  $calcCol.Expression = 'Qty * Price'
  $t.PrimaryKey = [System.Data.DataColumn[]]@($t.Columns['Id'])
  return ,$t
}

function Add-SampleRow($t, [int]$id, [string]$name, [int]$qty, [decimal]$price, [bool]$commit) {
  $r = $t.NewRow()
  $r['Id'] = $id
  $r['Name'] = $name
  $r['Qty'] = $qty
  $r['Price'] = $price
  $null = $t.Rows.Add($r)
  if ($commit) { $t.AcceptChanges() }
  return ,$r
}

$script:failures = @()
function Test-One([string]$Name, [scriptblock]$Action) {
  try {
    $r = & $Action
    if ($r -is [bool] -and $r) { return $true }
    $script:failures += ($Name + ':nontrue')
    return $false
  } catch {
    $script:failures += ($Name + ':' + $_.Exception.GetType().FullName)
    return $false
  }
}

$c1 = Test-One 'compute_sum_count_types' {
  $t = New-SampleTable
  $null = Add-SampleRow $t 1 'a' 2 ([decimal]2.5) $true
  $null = Add-SampleRow $t 3 'c' 10 ([decimal]1.25) $true
  $sumA = $t.Compute('Sum(Qty)', "Name = 'a'")
  $sumAll = $t.Compute('Sum(Qty)', '')
  $cntGe2 = $t.Compute('Count(Id)', 'Qty >= 2')
  return ([string]$sumA -eq '2' -and $sumA.GetType().Name -eq 'Int64' -and [string]$sumAll -eq '12' -and $sumAll.GetType().Name -eq 'Int64' -and [string]$cntGe2 -eq '2' -and $cntGe2.GetType().Name -eq 'Int32')
}

$c2 = Test-One 'compute_empty_sum_dbnull_count_zero' {
  $t = New-SampleTable
  $null = Add-SampleRow $t 1 'a' 2 ([decimal]1) $true
  $cSumEmpty = $t.Compute('Sum(Qty)', "Name = 'zzz'")
  $cCntEmpty = $t.Compute('Count(Id)', "Name = 'zzz'")
  return ($cSumEmpty -is [DBNull] -and -not ($cCntEmpty -is [DBNull]) -and [string]$cCntEmpty -eq '0' -and $cCntEmpty.GetType().Name -eq 'Int32')
}

$c3 = Test-One 'compute_avg_int_trunc_decimal_sum' {
  $t = New-SampleTable
  $null = Add-SampleRow $t 1 'a' 1 ([decimal]2.5) $true
  $null = Add-SampleRow $t 2 'b' 2 ([decimal]1.5) $true
  $avg12 = $t.Compute('Avg(Qty)', "Name = 'a' OR Name = 'b'")
  $t23 = New-SampleTable
  $null = Add-SampleRow $t23 1 'x' 2 ([decimal]1) $true
  $null = Add-SampleRow $t23 2 'y' 3 ([decimal]1) $true
  $avg23 = $t23.Compute('Avg(Qty)', '')
  $sumDec = $t.Compute('Sum(Price)', "Name = 'a' OR Name = 'b'")
  $div = $t.Compute('1/0', '')
  return ([string]$avg12 -eq '1' -and $avg12.GetType().Name -eq 'Int32' -and [string]$avg23 -eq '2' -and $avg23.GetType().Name -eq 'Int32' -and [string]$sumDec -eq '4.0' -and $sumDec.GetType().Name -eq 'Decimal' -and $div.GetType().Name -eq 'Double' -and [double]::IsInfinity([double]$div) -and [string]$div -eq 'Infinity')
}

$c4 = Test-One 'syntax_vs_evaluate_taxonomy' {
  $t = New-SampleTable
  $calcCol = $t.Columns['Total']
  $cExprSyntax = Get-ExcChain { $calcCol.Expression = 'Qty +' }
  $cSelSyntax = Get-ExcChain { $null = $t.Select('Qty = = bad') }
  $cBadFunc = Get-ExcChain { $null = $t.Compute('BadFunc(Qty)', '') }
  $cNoColCmp = Get-ExcChain { $null = $t.Compute('NoSuchCol + 1', '') }
  $cNoColSel = Get-ExcChain { $null = $t.Select('NoSuchCol = 1') }
  return ($cExprSyntax -eq 'System.Management.Automation.SetValueInvocationException>System.Data.SyntaxErrorException' -and $cSelSyntax -eq 'System.Management.Automation.MethodInvocationException>System.Data.SyntaxErrorException' -and $cBadFunc -eq 'System.Management.Automation.MethodInvocationException>System.Data.EvaluateException' -and $cNoColCmp -eq 'System.Management.Automation.MethodInvocationException>System.Data.EvaluateException' -and $cNoColSel -eq 'System.Management.Automation.MethodInvocationException>System.Data.EvaluateException')
}

$c5 = Test-One 'expression_unknown_col_keeps_old' {
  $t = New-SampleTable
  $calcCol = $t.Columns['Total']
  $beforeExpr = $calcCol.Expression
  $chain = Get-ExcChain { $calcCol.Expression = 'NoSuch + 1' }
  $afterExpr = $calcCol.Expression
  $s1 = $chain -eq 'System.Management.Automation.SetValueInvocationException>System.Data.EvaluateException'
  $s2 = $afterExpr -eq $beforeExpr -and $afterExpr -eq 'Qty * Price'
  return ($s1 -and $s2)
}

$c6 = Test-One 'begin_edit_proposed_cancel_revert' {
  $t = New-SampleTable
  $r1 = Add-SampleRow $t 1 'a' 10 ([decimal]1) $true
  $r1.BeginEdit()
  $r1['Qty'] = 99
  $stDuring = $r1.RowState.ToString()
  $hasProp = $r1.HasVersion([System.Data.DataRowVersion]::Proposed)
  $propVal = [string]$r1.Item('Qty', [System.Data.DataRowVersion]::Proposed)
  $curVal = [string]$r1.Item('Qty', [System.Data.DataRowVersion]::Current)
  $idxVal = [string]$r1['Qty']
  $r1.CancelEdit()
  $afterCancelVal = [string]$r1['Qty']
  $afterCancelSt = $r1.RowState.ToString()
  $noPropAfter = -not $r1.HasVersion([System.Data.DataRowVersion]::Proposed)
  return ($stDuring -eq 'Unchanged' -and $hasProp -and $propVal -eq '99' -and $curVal -eq '10' -and $idxVal -eq '99' -and $afterCancelVal -eq '10' -and $afterCancelSt -eq 'Unchanged' -and $noPropAfter)
}

$c7 = Test-One 'getchanges_accept_resets_dirty' {
  $t = New-SampleTable
  $r1 = Add-SampleRow $t 1 'a' 2 ([decimal]1) $true
  $null = Add-SampleRow $t 2 'b' 4 ([decimal]1) $true
  $noneAtStart = ($null -eq $t.GetChanges())
  $r1['Qty'] = 8
  $null = Add-SampleRow $t 3 'c' 5 ([decimal]1) $false
  $chg = $t.GetChanges()
  $chgCount = $chg.Rows.Count
  $t.AcceptChanges()
  $noneAfterAcc = ($null -eq $t.GetChanges())
  $r1['Qty'] = 77
  $t.RejectChanges()
  $noneAfterRej = ($null -eq $t.GetChanges())
  return ($noneAtStart -and $chgCount -eq 2 -and $noneAfterAcc -and $noneAfterRej -and [int]$r1['Qty'] -eq 8 -and $t.Rows.Count -eq 3)
}

$c8 = Test-One 'rowversion_original_current_values' {
  $t = New-SampleTable
  $r1 = Add-SampleRow $t 1 'a' 2 ([decimal]1) $true
  $r1['Qty'] = 5
  $orig1 = [string]$r1.Item('Qty', [System.Data.DataRowVersion]::Original)
  $cur1 = [string]$r1.Item('Qty', [System.Data.DataRowVersion]::Current)
  $noProp = -not $r1.HasVersion([System.Data.DataRowVersion]::Proposed)
  $stMod = $r1.RowState.ToString()
  $t.RejectChanges()
  $orig2 = [string]$r1.Item('Qty', [System.Data.DataRowVersion]::Original)
  $cur2 = [string]$r1.Item('Qty', [System.Data.DataRowVersion]::Current)
  return ($orig1 -eq '2' -and $cur1 -eq '5' -and $noProp -and $stMod -eq 'Modified' -and $orig2 -eq '2' -and $cur2 -eq '2')
}

$c9 = Test-One 'select_operators_and_sorting' {
  $t = New-SampleTable
  $null = Add-SampleRow $t 1 'alpha' 2 ([decimal]1) $true
  $null = Add-SampleRow $t 2 'beta' 4 ([decimal]1) $true
  $null = Add-SampleRow $t 3 'gamma' 10 ([decimal]1) $true
  $s1 = $t.Select("Id IN (1,3) OR Name LIKE 'b%'")
  $s1Ids = @($s1 | ForEach-Object { [string]$_[0] }) -join ','
  $s2 = $t.Select("Qty >= 4 AND Name <> 'beta'", 'Id DESC')
  $s2Ids = @($s2 | ForEach-Object { [string]$_[0] }) -join ','
  $s3 = $t.Select("Name LIKE '%a' AND Qty >= 2 AND Qty <= 5")
  $betweenChain = Get-ExcChain { $null = $t.Select('Qty BETWEEN 2 AND 5') }
  return ($s1.Count -eq 3 -and $s1Ids -eq '1,2,3' -and $s2Ids -eq '3' -and $s3.Count -eq 2 -and $betweenChain -eq 'System.Management.Automation.MethodInvocationException>System.Data.EvaluateException')
}

$c10 = Test-One 'copy_preserves_rowstate_isolates' {
  $t = New-SampleTable
  $null = Add-SampleRow $t 1 'a' 2 ([decimal]1) $true
  $null = Add-SampleRow $t 2 'b' 4 ([decimal]1) $false
  $cp = $t.Copy()
  $stCp1 = $cp.Rows[0].RowState.ToString()
  $stCp2 = $cp.Rows[1].RowState.ToString()
  $cp.RejectChanges()
  $t.Rows.Find(1)['Name'] = 'orig'
  $cpNameBefore = [string]$cp.Rows[0]['Name']
  $dupChain = Get-ExcChain { $rD = $cp.NewRow(); $rD['Id'] = 1; $cp.Rows.Add($rD) }
  return ($stCp1 -eq 'Unchanged' -and $stCp2 -eq 'Added' -and $cp.Rows.Count -eq 1 -and $t.Rows.Count -eq 2 -and $cpNameBefore -eq 'a' -and $dupChain -eq 'System.Management.Automation.MethodInvocationException>System.Data.ConstraintException')
}

$flags = @($c1, $c2, $c3, $c4, $c5, $c6, $c7, $c8, $c9, $c10)
$keys = @(
  'compute_sum_int64_count_int32',
  'empty_sum_dbnull_count_zero',
  'avg_truncates_dec_sum_divzero_inf',
  'syntax_vs_evaluate_exception_tree',
  'bad_expr_set_keeps_prior_expr',
  'beginedit_proposed_cancel_revert',
  'getchanges_accept_reject_reset',
  'rowversion_original_vs_current',
  'select_in_like_between_operators',
  'copy_keeps_rowstate_isolated'
)
$allOk = $flags.Count -eq 10 -and $script:failures.Count -eq 0
for ($i = 0; $i -lt $flags.Count; $i++) { if ($flags[$i] -ne $true) { $allOk = $false; $script:failures += $keys[$i] } }
if (-not $allOk) {
  [Console]::Error.WriteLine(($script:failures -join ';'))
  exit 1
}
for ($i = 0; $i -lt 10; $i++) { Write-Output ($keys[$i] + '=true') }
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
compute_sum_int64_count_int32=true
empty_sum_dbnull_count_zero=true
avg_truncates_dec_sum_divzero_inf=true
syntax_vs_evaluate_exception_tree=true
bad_expr_set_keeps_prior_expr=true
beginedit_proposed_cancel_revert=true
getchanges_accept_reject_reset=true
rowversion_original_vs_current=true
select_in_like_between_operators=true
copy_keeps_rowstate_isolated=true
```

前三项给出 Compute 聚合的实测类型与数值矩阵。`compute_sum_int64_count_int32=true` 在 Qty 为 2 和 10 的两行数据上跑：按 Name 等于 a 过滤求 Sum 得字符串 2 且类型名精确是 Int64，全表 Sum 得 12 也是 Int64——ADO.NET 对 int 列求和固定提升为 64 位整数防溢出，哪怕结果很小也不返回 Int32；同一项里 Count(Id) 条件 Qty 大于等于 2 返回字符串 2 但类型是 Int32，两个聚合计数宽度并不相同。`empty_sum_dbnull_count_zero=true` 用匹配零行的过滤串分别求 Sum 和 Count：Sum(Qty) 返回对象经 -is [DBNull] 检查为 True，是空值标记而非数值 0；Count(Id) 却返回字符串 0、类型 Int32 且不是 DBNull。如果把空集 Sum 直接强转 int 或塞进算式，边界批次就会出问题，务必先判 DBNull 再按业务约定处理。`avg_truncates_dec_sum_divzero_inf=true` 测出两个极易算错的点：Qty 为 1 和 2 时 Avg(Qty) 返回字符串 1、类型 Int32，换 Qty 为 2 和 3 时 Avg 返回字符串 2、也是 Int32——1.5 变 1 而 2.5 变 2，排除了四舍五入和银行家舍入，证明它把均值的小数部分直接截断转回 Int32（对精度敏感的均值指标，列应先用 decimal 或 double，或先按其他类型求均值）；同项 decimal 列 2.5 与 1.5 的 Sum(Price) 类型是 Decimal、字符串 4.0，而 Compute 执行常量 1 除以 0 完全不抛异常，返回字符串 Infinity 且类型是 Double，IsInfinity 验证为 True（底层走 IEEE 浮点除零语义，想靠 try/catch 抓 Compute 除零是抓不到的）。

第 4、5 项理清表达式与过滤条件出错的分类体系。`syntax_vs_evaluate_exception_tree=true` 一次收集五种写错的精确链：给列属性 Expression 赋残句 Qty 加号得 SetValueInvocationException 内层 System.Data.SyntaxErrorException（外层是属性 setter 专属的 SetValueInvocationException）；Select 过滤串写成 Qty 连写两个等号再接 bad 得 MethodInvocationException 内层 SyntaxErrorException（解析器阶段语法就过不去）；Compute 调不存在的 BadFunc 函数、Compute 引用不存在的 NoSuchCol 列名、以及 Select 过滤串里引用不存在的列名，这三者得到的全部是 MethodInvocationException 内层 System.Data.EvaluateException。也就是说 ADO.NET 把错误分得很干净：记号结构看不懂报 SyntaxErrorException，结构合法但标识符或函数名找不到报 EvaluateException；而外层 Automation 包装只取决于你写的是方法调用还是属性赋值。`bad_expr_set_keeps_prior_expr=true` 验证了 setter 失败的原子性：先记下 Total 原表达式 Qty * Price，再尝试改成引用未知列的 NoSuch 加 1，异常链精确是 SetValueInvocationException 大于 System.Data.EvaluateException（未知列引用在设置 Expression 当下就被编译检查拦下，不必等到读行数据），失败后立刻读回 Expression 属性，字符串仍然精确等于原来的 Qty * Price，没有留下半更新的坏公式。所以你在脚本里动态切换计算公式时可以把 setter 包在 try/catch 里放心试，失败后原公式仍然可用。

第 6、7、8 项深入行编辑缓冲与多版本追踪。`beginedit_proposed_cancel_revert=true` 在一行已提交 Qty 为 10 的行上先 BeginEdit 再把 Qty 改成 99（未调 EndEdit）：此刻 RowState 仍是 Unchanged（编辑还锁在缓冲里），但 HasVersion 查 Proposed 已为 True，用 Item 显式指定版本后 Proposed 读出 99、Current 读出 10。这里还观察到 PowerShell 的适配器特性：默认下标直接读该行 Qty 返回 99（展示最新编辑值而非 Current 版本），随后 CancelEdit 让值回到 10、RowState 保持 Unchanged、Proposed 版本标记消失。做可撤销的表单式编辑时 BeginEdit 配 CancelEdit 比手工备份旧值可靠；若要严格对齐 C# 文档语义，读取时显式用 .Item 带 DataRowVersion 参数可避开适配器差异。`rowversion_original_vs_current=true` 对照普通赋值：已提交 Qty 2 直接赋成 5，RowState 立即变 Modified，Original 读 2、Current 读 5、Proposed 标记为 False；RejectChanges 后 Original 和 Current 都恢复 2，说明普通赋值直接改 Current 版本而 Original 保留到提交或回滚。`getchanges_accept_reject_reset=true` 验证 GetChanges 行为：干净已提交表上 GetChanges 返回空引用（null 判断为 True，不是零行表）；改一行已有数据再加一行未提交新行后 GetChanges 行数为 2；AcceptChanges 后重新变回空引用，再改一次值后 RejectChanges，GetChanges 依旧为空且单元格回滚到已提交值 8、表总行数仍为 3。做增量导出前用 GetChanges 是否为空判断脏表最直接。

最后两项对照过滤语法细节与整表复制的状态保留。`select_in_like_between_operators=true` 在三行数据 Id 1（alpha、Qty 2）、Id 2（beta、Qty 4）、Id 3（gamma、Qty 10）上验证组合语法：Id IN (1,3) 或 Name LIKE b 开头百分号通配符的 OR 条件命中全部 3 行，不传排序参数时结果保持原表顺序，拼接 Id 为 1,2,3；条件 Qty 大于等于 4 且 Name 不等于 beta 配 Id DESC 排序只剩 Qty 10 的 Id 3，拼接为 3；条件 Name LIKE 百分号 a（以字母 a 结尾）配 Qty 大于等于 2 且小于等于 5 命中 alpha 和 beta 两行，Count 精确为 2。同一项里特意把 SQL 用户最常写的 Qty BETWEEN 2 AND 5 交给 Select 实测：抛出的链不是 SyntaxErrorException，而是 MethodInvocationException 大于 System.Data.EvaluateException——ADO.NET 过滤语法里根本没有 BETWEEN 保留字，解析或求值阶段把它当成未定义标识符报 EvaluateException。从 SQL 迁移条件时把它改写成大于等于 2 AND 小于等于 5 才正确，字符串字面量在过滤串里则要用单引号包住。`copy_keeps_rowstate_isolated=true` 纠正一个常见认知：Copy 不是把行拍平成全变成新状态的拷贝。原表有一行已提交的 Unchanged（Id 1）和一行未提交的 Added（Id 2），Copy 后副本第 0 行 RowState 仍是 Unchanged、第 1 行仍是 Added。只对副本调 RejectChanges 后，副本的 Added 行被移除剩 1 行而原表仍是 2 行；接着把原表 Id 1 的 Name 改掉，副本里 Name 仍是原来的 a；再往副本加一行重复主键 Id 1，依然抛 MethodInvocationException 套 ConstraintException 的链，证明主键约束结构在 Copy 后依然生效。可见 Copy 复制了数据、约束以及拷贝瞬间各行状态快照，但此后两个表的行集合与版本完全独立，做批量试算沙盒非常合适。

## 注意事项与适用边界

- Message 随语言本地化，断言只用异常链 FullName；方法调用外层 MethodInvocationException，属性赋值外层 SetValueInvocationException，下标赋值可能直露内层异常。
- Rows.Find 须先设 PrimaryKey 数组，否则抛 MissingPrimaryKeyException；Find 跳过 Deleted 行，但提交前 Rows.Count 仍包含标记删除的行。
- int 列 Sum 返回 Int64、Avg 截断小数返回 Int32，空集 Sum 为 DBNull 而 Count 为整数零；Compute 常量除零返回 Double 无穷大而不抛错，做聚合后务必先检查类型与 DBNull 标记。
- Select 与 Compute 过滤串不支持 SQL 的 BETWEEN 关键字（误用抛 EvaluateException），请改成范围比较加 AND；Copy 保留拷贝时的行状态，若要干净副本可自行执行 AcceptChanges。

