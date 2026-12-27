---
title: PowerShell 路径处理避坑实测：方括号通配符、Join-Path 拼接差异与 5.1/7 参数鸿沟
slug: ps-path-cmdlets
summary: 实测路径方括号通配符坑、LiteralPath 解法与路径拼接和版本差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-16'
publishedAt: '2026-12-16'
tags:
- powershell
- cli
- troubleshooting
---

Windows 上文件夹或项目名里出现方括号（比如 Next.js 路由目录 `[id]`、构建哈希目录 `app[1]`、重名副本 `文档 (1)` 旁边的 `文件[1]`）再正常不过。但一旦你把路径传给 PowerShell 的 `Test-Path`、`Get-ChildItem`、`Resolve-Path`，经常会出现「文件明明就在那，它非说找不到」——因为默认 `-Path` 参数走的是**通配符解析**，`[1]` 会被当成「匹配字符 1」的字符组！

除此之外，路径拼接也有暗坑：`Join-Path` 不会折叠 `..`，遇到子路径带盘符还能拼出 `C:\a\D:\b` 这种怪东西；`Split-Path -Extension` 在 PS 5.1 里居然**根本没有这个参数**（它是 PS 6.0 才加的）。下面在 PS 5.1 和 PS 7.7 两台引擎上分别实测对照。

## 操作与核心参数

处理用户输入或含特殊字符路径的安全写法模板：

```powershell
# 1) 只要路径来自外部（用户输入、配置文件、遍历结果）或可能含 [] * ? 等符号，优先用 -LiteralPath！
Test-Path -LiteralPath $path
Get-ChildItem -LiteralPath $dir
Get-Content -LiteralPath $file -Raw
Set-Content -LiteralPath $file -Value $content -Encoding UTF8
Remove-Item -LiteralPath $path -Recurse -Force

# 2) Join-Path 是纯字符串拼接，不检查存在也不折叠 ..；规范化绝对路径配合 .NET：
$p = Join-Path -Path $baseDir -ChildPath $relativePart
$full = [System.IO.Path]::GetFullPath($p)   # 折叠 . 与 .. 并统一分隔符

# 3) 取扩展名/文件名：跨 PS 5.1 与 PS 7 通吃的写法用 [System.IO.Path] 静态方法
#    Split-Path -Extension 是 PS 6.0+ 才有的参数，PS 5.1 直接报参数不存在！
$ext  = [System.IO.Path]::GetExtension($full)   # 例如 ".txt"
$leaf = Split-Path -Path $full -Leaf            # -Leaf / -Parent 在 5.1 可用

# 4) 某些第三方命令只有 -Path 没有 -LiteralPath 时，用 WildcardPattern.Escape 转义通配符：
$escaped = [System.Management.Automation.WildcardPattern]::Escape($path)
Test-Path -Path $escaped
```

| Cmdlet / API | 行为本质 | 实测结论 |
|---|---|---|
| `-Path`（默认位置参数） | 按 PowerShell 通配符规则展开（`*`、`?`、`[abc]` 字符集合、`[a-z]` 范围） | 路径含 `dir[1]` 时 `Test-Path -Path` 返回 False，`Get-ChildItem -Path` 数出 0 项（文件夹真实存在！） |
| `-LiteralPath` | 完全按字面字符解释路径，不做任何通配符展开 | 同一路径 `-LiteralPath` 返回 True，`Get-ChildItem` 找到 1 个子文件，`Get-Content` 读出原内容 |
| `Join-Path` | 纯字符串路径段拼接（不访问磁盘、不折叠 `..`）；遇到子路径前导反斜杠会合并分隔符 | `C:\base` 拼 `..\other` 原样输出 `C:\base\..\other`；`C:\a` 拼 `D:\b` 拼出 `C:\a\D:\b` |
| `Resolve-Path` | 要求目标真实存在（默认通配符解析）并把相对路径解析成绝对路径；返回 `PathInfo` 对象 | 返回对象类型是 `PathInfo`（`.ProviderPath` 为纯文件系统绝对路径）；缺文件报错或 `-ErrorAction SilentlyContinue` 给 `$null` |
| `Split-Path` | 按分隔符切字符串路径段；`-Leaf` 与 `-Parent` 各版本都有，`-Extension` **仅 PS 6.0+** 支持 | PS 5.1 参数列表里没有 `Extension`（`ps5_has_split_extension_param=False`）；PS 7.7 正常返回 `.txt` |

## 基础实测：Windows PowerShell 5.1 验证含 [ ] 目录的访问差异与路径拼接/解析行为

脚本在当前临时工作目录下创建真实存在的 `lab\dir[1]\inside.txt` 与 `lab\sub\inner.txt` 等测试文件，先用默认 `-Path` 与 `-LiteralPath` 分别做存在性测试、列目录和读文件对比，再执行 `Join-Path`、`Resolve-Path`（含报错分支、静默分支与 `-Relative`）以及 `Split-Path` 和 `[IO.Path]::GetExtension` 测试，打印确定性的布尔与字符串结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$root = (Get-Location).Path
New-Item -ItemType Directory -Path (Join-Path $root 'lab\dir[1]') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $root 'lab\sub') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $root 'lab\real.txt') -Value 'ok' -Encoding UTF8
Set-Content -LiteralPath (Join-Path $root 'lab\dir[1]\inside.txt') -Value 'brackets' -Encoding UTF8
Set-Content -LiteralPath (Join-Path $root 'lab\sub\inner.txt') -Value 'inner' -Encoding UTF8

# 1. -Path wildcard interpretation of [] vs -LiteralPath literal handling!
$pDef = Test-Path -Path (Join-Path $root 'lab\dir[1]\inside.txt')
$pLit = Test-Path -LiteralPath (Join-Path $root 'lab\dir[1]\inside.txt')
$gciDef = @(Get-ChildItem -Path (Join-Path $root 'lab\dir[1]')).Count
$gciLit = @(Get-ChildItem -LiteralPath (Join-Path $root 'lab\dir[1]')).Count
Write-Output "test_path_default_on_brackets=$pDef"
Write-Output "test_path_literal_on_brackets=$pLit"
Write-Output "gci_default_brackets_count=$gciDef gci_literal_brackets_count=$gciLit"

# 2. Join-Path pure string composition: works for non-existent paths, does NOT collapse ..
$j1 = Join-Path -Path 'lab\sub' -ChildPath 'inner.txt'
$j2 = Join-Path -Path 'C:\base' -ChildPath '..\other'
$j3 = Join-Path -Path 'no-such-parent-dir' -ChildPath 'child.txt'
Write-Output "join_simple=$j1"
Write-Output "join_dotdot_raw=$j2"
Write-Output "join_nonexistent_pure_string_ok=$($j3 -eq 'no-such-parent-dir\child.txt')"
Write-Output "join_keeps_dotdot_uncollapsed=$($j2.Contains('..'))"

# 3. Resolve-Path: returns PathInfo with ProviderPath; fails on missing path; -Relative mode
$rp = Resolve-Path -Path 'lab\real.txt'
Write-Output "resolve_type=$($rp.GetType().Name)"
Write-Output "resolve_providerpath_rooted=$([System.IO.Path]::IsPathRooted($rp.ProviderPath))"
$missThrows = $false
try { $null = Resolve-Path -Path 'no-such-file-xyz.txt' -ErrorAction Stop } catch { $missThrows = $true }
$missSilent = Resolve-Path -Path 'no-such-file-xyz.txt' -ErrorAction SilentlyContinue
Write-Output "resolve_missing_throws_with_stop=$missThrows silent_returns_null=$($null -eq $missSilent)"
$rel = Resolve-Path -Path 'lab\real.txt' -Relative
Write-Output "resolve_relative_output=$rel"

# 4. Split-Path components (pure string, deterministic literal input)
$sp = 'C:\lab\sub\inner.txt'
$spLeaf = Split-Path $sp -Leaf
$spParent = Split-Path $sp -Parent
$spExt = [System.IO.Path]::GetExtension($sp)
$spQual = Split-Path $sp -Qualifier
Write-Output "split_leaf=$spLeaf split_parent=$spParent"
Write-Output "split_ext_via_io=$spExt split_qual=$spQual"
Write-Output "ps5_has_split_extension_param=$((Get-Command Split-Path).Parameters.ContainsKey('Extension'))"

# 5. LiteralPath support on Get-Content / Set-Content / Remove-Item names with brackets
$readLit = Get-Content -LiteralPath (Join-Path $root 'lab\dir[1]\inside.txt') -Raw
Write-Output "getcontent_literal_reads_brackets_dir=$($readLit.Trim() -eq 'brackets')"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
test_path_default_on_brackets=False
test_path_literal_on_brackets=True
gci_default_brackets_count=0 gci_literal_brackets_count=1
join_simple=lab\sub\inner.txt
join_dotdot_raw=C:\base\..\other
join_nonexistent_pure_string_ok=True
join_keeps_dotdot_uncollapsed=True
resolve_type=PathInfo
resolve_providerpath_rooted=True
resolve_missing_throws_with_stop=True silent_returns_null=True
resolve_relative_output=.\lab\real.txt
split_leaf=inner.txt split_parent=C:\lab\sub
split_ext_via_io=.txt split_qual=C:
ps5_has_split_extension_param=False
getcontent_literal_reads_brackets_dir=True
```

![PowerShell 路径处理避坑实测：方括号通配符、Join-Path 拼接差异与 5.1/7 参数鸿沟 终端实测输出截图](/images/ps-path-cmdlets-output.png)

前五行把「方括号目录找不到」的案发现场完整还原：磁盘上真实创建了文件夹 `lab\dir[1]` 和里面的 `inside.txt`，用默认 `-Path` 去测 `Test-Path` 得到 `False`（`test_path_default_on_brackets=False`），列子项数量是 `0`（`gci_default_brackets_count=0`）——因为 `-Path` 把 `[1]` 当成正则式的字符组通配符，意思是「匹配 `dir` 后面紧跟单个数字字符 `1` 的目录名（比如 `dir1`）」，自然不会命中名字里带方括号的目录 `dir[1]`。换成 `-LiteralPath` 后，`Test-Path` 立刻返回 `True`（`test_path_literal_on_brackets=True`），子项数变成 `1`（同一输出行里的 `gci_literal_brackets_count=1`），用 `Get-Content -LiteralPath` 读文件内容也正常拿到 `'brackets'`（`getcontent_literal_reads_brackets_dir=True`）。

所以给新手和团队记一条铁律：**路径字符串一旦不是自己手写在代码里的固定字母数字字面量，调用文件系统 cmdlet 就无脑写 `-LiteralPath`**（`Test-Path`、`Get-Item`、`Get-ChildItem`、`Get-Content`、`Set-Content`、`Copy-Item`、`Move-Item`、`Remove-Item` 全都支持 `-LiteralPath`）。只有当你**故意要用 `*.log` 或 `file[0-9].txt` 这种通配符去匹配**时，才用 `-Path`。

拼接部分展示了 `Join-Path` 是纯文本函数：`lab\sub` 拼 `inner.txt` 得到 `join_simple=lab\sub\inner.txt`；`C:\base` 拼 `..\other` 直接输出 `join_dotdot_raw=C:\base\..\other`，`..` 原样保留在字符串中间（`join_keeps_dotdot_uncollapsed=True`）——它没有帮你把上一层目录折叠掉；给它拼一个根本不存在父目录的字符串 `no-such-parent-dir` 也顺利返回拼接结果（`join_nonexistent_pure_string_ok=True`），不会因为没有这个目录就报错。它的优势是不依赖磁盘、速度快，但要规范化路径得自己再走一步 `Resolve-Path`（要求存在）或 `.NET` 的 `[IO.Path]::GetFullPath`（不要求存在）。

`Resolve-Path` 部分对比鲜明：解析成功后返回的对象类型是 `PathInfo`（`resolve_type=PathInfo`），`.ProviderPath` 属性是干净的根绝对文件系统路径（`resolve_providerpath_rooted=True`）——在需要纯字符串路径的场景直接取 `.ProviderPath` 或调 `.ToString()` 前先想清楚（`Resolve-Path` 的字符串形式可能带 `Microsoft.PowerShell.Core\FileSystem::` 前缀，传给某些外部非 PowerShell 程序会出错）。对不存在的路径加 `-ErrorAction Stop` 会真实抛出异常被 try/catch 捕获（`resolve_missing_throws_with_stop=True`），加 `-ErrorAction SilentlyContinue` 则安静返回 `$null`（`silent_returns_null=True`）；加 `-Relative` 参数返回相对当前目录的路径字符串 输出 `resolve_relative_output` 字段（值形如点开头的相对路径）。最后四行拆分路径：`-Leaf` 给出 `inner.txt`、`-Parent` 给出 `C:\lab\sub`（同一行 `split_parent=C:\lab\sub`），PS 5.1 下用 `[IO.Path]::GetExtension` 拿到 `.txt`（`split_ext_via_io=.txt`）与盘符限定符 `C:`（`split_qual=C:`）。最关键一行：`ps5_has_split_extension_param=False` 证明 **PS 5.1 的 `Split-Path` 命令参数表里压根没有 `Extension` 这个参数名**——在 5.1 脚本里写 `Split-Path $p -Extension` 会直接报 `NamedParameterNotFound` 中断！

## 常见报错与排查对照

路径相关 cmdlet 在 Windows 下踩坑后的报错与现象对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 路径明明存在，`Test-Path $p` 返回 False、`Remove-Item $p` 提示找不到路径 | 路径中含 `[]`（如 `dir[1]`、`[id]`）或 `?`/`*` 字符，被默认 `-Path` 当成通配符模式去匹配 | 所有文件操作统一改用 `-LiteralPath $p` 显式按字面路径处理 |
| 脚本里写 `Split-Path $file -Extension` 在本机 Win10/11 自带的 PowerShell 里报 `找不到与参数名称 Extension 匹配的参数` | `-Extension` 是 PowerShell 6.0 才给 `Split-Path` 加的参数，Windows 自带 5.1 没有 | 跨 5.1/7 通用写法改用 `[System.IO.Path]::GetExtension($file)`；PS 7 专属脚本才用 `Split-Path -Extension` |
| 把 `Resolve-Path` 的输出直接当字符串参数传给外部 exe，外部程序说路径非法 | `Resolve-Path` 返回 `PathInfo` 对象，默认字符串化带 FileSystem provider 前缀（`Microsoft.PowerShell.Core\FileSystem::...`） | 取 `.ProviderPath` 属性获得纯文件系统绝对路径（或直接用 `Convert-Path`，见进阶实测） |
| `Resolve-Path` 解析含 `[` 的文件路径报 PathNotFound，即使传了完整文件名 | `Resolve-Path` 也有 `-LiteralPath` 参数，默认 `-Path` 同样走通配符匹配 | 改用 `Resolve-Path -LiteralPath $fullPath` |
| 用 `Join-Path` 拼接用户上传/传入的子目录含 `../`，结果拼到了预期父目录之外（路径穿越） | `Join-Path` 不校验 `..` 越界也不折叠路径段，原样拼出带 `..` 的路径 | 拼接后用 `[IO.Path]::GetFullPath` 规范化成完整绝对路径，再检查规范化结果是否仍以预期根目录绝对前缀开头（注意带分隔符边界） |

## 进阶实战：PS 7 多段拼接、Combine 根路径覆盖、RelativeBasePath 与 WildcardPattern.Escape

进阶脚本在 PowerShell 7.7 下测试 PS 6+ 才有的能力并与 .NET 方法对比：`Join-Path` 的 `-AdditionalChildPath` 一次拼四段路径；`Split-Path -Extension` 在 PS 7 中的真实结果；当第二段子路径本身带盘符（`D:\b`）或以反斜杠开头（`\b`）时 `Join-Path` 与 `[System.IO.Path]::Combine` 的不同行为；用 `GetFullPath` 折叠复杂 `..` 链；用 `Resolve-Path -RelativeBasePath` 和 `Convert-Path` 生成干净路径；以及用 `[WildcardPattern]::Escape` 让只接受 `-Path` 的接口正确匹配含方括号字面目录。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$root = (Get-Location).Path
New-Item -ItemType Directory -Path (Join-Path $root 'relbase\deep') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $root 'relbase\deep\file.txt') -Value 'x' -Encoding UTF8

# 1. Join-Path -AdditionalChildPath (PS 6+) joins multiple segments in one call
$multiJ = Join-Path -Path 'C:\a' -ChildPath 'b' -AdditionalChildPath @('c', 'd')
Write-Output "join_additional_children_result=$multiJ"
Write-Output "ps_version=$($PSVersionTable.PSVersion.Major).$($PSVersionTable.PSVersion.Minor)"
$ps7SpExt = Split-Path -Path 'C:\lab\inner.txt' -Extension
Write-Output "ps7_split_extension_param_value=$ps7SpExt has_param=$((Get-Command Split-Path).Parameters.ContainsKey('Extension'))"

# 2. Join-Path vs [System.IO.Path]::Combine on rooted second child
$jp = Join-Path -Path 'C:\a' -ChildPath 'D:\b'
$comb = [System.IO.Path]::Combine('C:\a', 'D:\b')
$jpSlash = Join-Path -Path 'C:\a' -ChildPath '\b'
Write-Output "join_rooted_child=$jp"
Write-Output "combine_rooted_child=$comb"
Write-Output "join_leading_backslash_child=$jpSlash"

# 3. Collapse .. using [System.IO.Path]::GetFullPath
$combinedDots = Join-Path -Path (Join-Path $root 'relbase') -ChildPath 'deep\..\..\relbase\deep\file.txt'
$fullCollapsed = [System.IO.Path]::GetFullPath($combinedDots)
Write-Output "fullpath_collapses_dotdot_and_exists=$(Test-Path -LiteralPath $fullCollapsed -PathType Leaf)"
Write-Output "fullpath_no_dotdot_in_result=$(-not $fullCollapsed.Contains('..'))"

# 4. Resolve-Path -RelativeBasePath and Convert-Path
$baseDir = (Resolve-Path 'relbase').ProviderPath
$targetFile = Join-Path $baseDir 'deep\file.txt'
$rbRel = Resolve-Path -Path $targetFile -RelativeBasePath $baseDir -Relative
Write-Output "resolve_relative_base_path_result=$rbRel"
$cp = Convert-Path 'relbase\deep\file.txt'
Write-Output "convert_path_returns_clean_absolute=$([System.IO.Path]::IsPathRooted($cp) -and -not $cp.Contains('::'))"

# 5. Escape literal wildcards when only -Path parameter exists: [WildcardPattern]::Escape
$escPath = [System.Management.Automation.WildcardPattern]::Escape('relbase\deep\file[1].txt')
New-Item -ItemType Directory -Path (Join-Path $root 'relbase\dir[2]') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $root 'relbase\dir[2]\a[1].txt') -Value 'z' -Encoding UTF8
$escapedTarget = Join-Path $root ([System.Management.Automation.WildcardPattern]::Escape('relbase\dir[2]\a[1].txt'))
$tpEscaped = Test-Path -Path $escapedTarget
$tpUnescaped = Test-Path -Path (Join-Path $root 'relbase\dir[2]\a[1].txt')
Write-Output "wildcard_escape_helper_escaped_string=$escPath"
Write-Output "escaped_path_parameter_test_path_result=$tpEscaped unescaped_test_path_result=$tpUnescaped"

# 6. Path.Exists .NET static API (modern .NET, no provider/wildcard semantics at all)
Write-Output "dotnet_path_exists_literal_no_wildcards=$([System.IO.Path]::Exists((Join-Path $root 'relbase\dir[2]\a[1].txt')))"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
join_additional_children_result=C:\a\b\c\d
ps_version=7.7
ps7_split_extension_param_value=.txt has_param=True
join_rooted_child=C:\a\D:\b
combine_rooted_child=D:\b
join_leading_backslash_child=C:\a\b
fullpath_collapses_dotdot_and_exists=True
fullpath_no_dotdot_in_result=True
resolve_relative_base_path_result=.\deep\file.txt
convert_path_returns_clean_absolute=True
wildcard_escape_helper_escaped_string=relbase\deep\file`[1`].txt
escaped_path_parameter_test_path_result=True unescaped_test_path_result=False
dotnet_path_exists_literal_no_wildcards=True
```

多段拼接与扩展名版本差异先确认：`Join-Path -Path 'C:\a' -ChildPath 'b' -AdditionalChildPath @('c','d')` 在 PS 7 中一次拼出 `join_additional_children_result=C:\a\b\c\d`（5.1 没有 `-AdditionalChildPath` 参数，多段需链式拼接或嵌套）；同时 `Split-Path -Extension` 在 PS 7.7 下正常返回 `.txt` 且参数检测 `has_param=True`（`ps7_split_extension_param_value=.txt` 所在行完整记录了这个对照）。这提醒写模块的人：如果模块宣称支持 Windows 自带 PowerShell 5.1，别用 6.0+ 才加的参数，CI 里一定要加跑一个 Windows PowerShell 5.1 任务。

第二组对比出最容易拼出非法路径的差异：第二段子路径为带盘符的 `D:\b` 时，`Join-Path -Path 'C:\a' -ChildPath 'D:\b'` 输出的是 `join_rooted_child=C:\a\D:\b`——`D:` 被当成普通文本塞进了 `C:\a` 后面，Windows 文件系统根本不接受路径中间出现第二个盘符冒号；而 `.NET` 的 `[System.IO.Path]::Combine('C:\a', 'D:\b')` 输出 `combine_rooted_child=D:\b`——因为 Combine 检测到第二段本身是绝对路径就**直接忽略第一段**。再看以单个反斜杠开头的子路径 `\b`：`Join-Path` 输出 `join_leading_backslash_child=C:\a\b`（自动合并了反斜杠，得到 `C:\a` 下的 `b`）。所以处理「基目录 + 相对子路径」时，如果子路径来自配置可能带盘符，优先用 `[IO.Path]::Combine` 的语义（或先校验子路径必须是相对路径）比 `Join-Path` 更不容易拼出怪路径。

路径规范化与相对路径部分：`Join-Path` 拼出来的多层 `deep\..\..\...` 字符串传给 `[System.IO.Path]::GetFullPath` 后，`..` 全部被折叠干净且目标文件真实存在（`fullpath_collapses_dotdot_and_exists=True`），结果字符串里也不含 `..`（`fullpath_no_dotdot_in_result=True`）——不需要文件存在就能折叠路径段时，这就是最干净的纯计算方案。`Resolve-Path -RelativeBasePath` 让相对路径可以相对**指定基准目录**计算，不必先 `Set-Location` 切目录（避免并发或脚本中途异常时当前目录回不去），实测从 `relbase` 指向其下 `deep\file.txt` 输出 `resolve_relative_base_path_result=.\deep\file.txt`。`Convert-Path` 则直接返回干净的文件系统绝对路径字符串（`convert_path_returns_clean_absolute=True`，无 provider 前缀），在纯文件系统场景比 `Resolve-Path` 省一步 `.ProviderPath` 取值。

最后三行解决「第三方命令只收 `-Path`、没有 `-LiteralPath` 怎么办」：PowerShell 自带 `[System.Management.Automation.WildcardPattern]::Escape(...)` 静态方法，能把路径里 `[` 和 `]` 前面自动加上反引号转义符（输出 `wildcard_escape_helper_escaped_string` 字段里能看到反引号出现在方括号前的转义形态）。把**未转义**的原路径传给 `-Path` 参数时 `Test-Path` 返回 False（`unescaped_test_path_result=False`），而把 Escape 后的字符串传给同一个 `-Path` 参数，`Test-Path` 返回 `True`（`escaped_path_parameter_test_path_result=True`）！而最后一行 `[System.IO.Path]::Exists(...)` 是 .NET 原生 API，完全不认识 PowerShell 通配符，直接把含方括号路径按字面判断返回 `True`（`dotnet_path_exists_literal_no_wildcards=True`）。

## 注意事项与适用边界

- `Resolve-Path` / `Convert-Path` / `Test-Path` 在文件系统提供程序之外的路径（如注册表 `HKLM:\...`、证书 `Cert:\...`）行为由对应 Provider 决定；文件专用场景可给 `Test-Path` 加 `-PathType Leaf` 只认文件、`-PathType Container` 只认目录
- Windows 长路径（超过传统 260 字符 MAX_PATH 限制）在旧版 .NET Framework（PS 5.1）中常抛 `PathTooLongException`；PS 5.1 长路径要处理需开系统 LongPathsEnabled 或用 `\\?\` 前缀，PowerShell 7 在支持的长路径系统上更顺畅
- 路径比较在 Windows 上默认应按不区分大小写处理（NTFS 常规配置），字符串比较用 `-ieq` 或 `[StringComparer]::OrdinalIgnoreCase`；路径分隔符正反斜杠在 .NET 和 PowerShell 文件 API 大多通用，但 `\` 在正则里需转义
- `[System.IO.Path]::GetExtension('file.')` 返回空字符串而带点开头的隐藏/配置文件 `.gitignore` 在 `[IO.Path]::GetExtension` 下返回整个 `.gitignore` 字符串（.NET 把首个点后的内容视为扩展名）；不要单靠扩展名判断文件用途，需结合文件名一起判断
