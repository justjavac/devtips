---
title: PowerShell 5.1 StringInfo 文本元素实测：emoji 长度截断、组合符合并、ZWJ/旗帜/CRLF 老版规则与 Ordinal
  比较
slug: ps-stringinfo-grapheme-textelement
summary: 实测 PS 5.1 StringInfo 文本元素索引、ZWJ 拆分与代理对安全切片。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-12'
publishedAt: '2026-10-12'
tags:
- powershell
- unicode
- stringinfo
- 字符串处理
- emoji
---

在 PowerShell 5.1 中处理含中文、emoji 或带音调符号的字符串时，`.Length` 和 `.Substring()` 操作的并不是「人眼看到的一个字符」，而是 **UTF-16 码元（code unit）**——一个 emoji 占 2 个码元（代理对），一个字母加一个组合重音符号也占 2 个码元，.NET Framework 自带的 `[System.Globalization.StringInfo]` 类就是为了按「文本元素（text element）」边界切分字符串而设计的。

不过很多人以为 `StringInfo` 在任何 .NET 版本里都等于「按现代 Unicode 扩展字素簇（extended grapheme cluster）分词」，于是拿它去切 emoji 家庭组合或国旗时会大跌眼镜——**PowerShell 5.1 跑的是 .NET Framework 4.x，它内部的 `StringInfo` 用的是老版本 Unicode 文本元素切分规则，和现代 .NET 8/9（PowerShell 7+）的结果不一样！** 我们在 PowerShell 5.1.26100.10248 上用纯代码点构造测试字符串做了逐字节索引实测，把真实行为和常见误解一次性讲清楚：

1. **`ParseCombiningCharacters`、`GetTextElementEnumerator`、`LengthInTextElements` 三件套的基本用法与返回类型**：`[System.Globalization.StringInfo]` 位于核心程序集 `mscorlib` 中（**不需要 `Add-Type`**，直接在 PS 5.1 里就能调用）。三个最常用的成员分别是：
   - 静态方法 `[System.Globalization.StringInfo]::ParseCombiningCharacters($str)`：返回一个 **`System.Int32[]` 类型数组**（实测 `GetType().FullName` 精确为 `'System.Int32[]'`），每个元素是一个文本元素在字符串中的**起始 UTF-16 码元下标**。空字符串 `''` 返回长度为 `0` 的空数组。
   - 静态方法 `[System.Globalization.StringInfo]::GetTextElementEnumerator($str)`：返回一个枚举器对象，用 `while ($en.MoveNext()) { $en.Current }` 逐项取出每个文本元素子串，枚举器还带有 **`ElementIndex`** 属性——实测它的值精确等于对应文本元素在 `ParseCombiningCharacters` 中的起始下标（例如表情加 `xy` 的枚举器 `ElementIndex` 序列为 `'0,2,3'`）。对空字符串调用 `MoveNext()` 第一次就返回 `False`。
   - 实例属性：`$si = [System.Globalization.StringInfo]::new($str)` 后，`$si.String` 就是原字符串（相等），`$si.LengthInTextElements` 给出文本元素个数（注意它是实例属性，静态调用方式或实例读取按上面写法最稳）。
   要切出第 `i` 个文本元素的子串，公式就是：`start = $idx[$i]`，结束下标 `end = $idx[$i + 1]`（最后一个元素取 `$str.Length`），然后 `$str.Substring($start, $end - $start)`。本文基础脚本实测用这个公式把「分解重音 `e+́` + `'abc'` + emoji」切成 5 段（起始下标数组精确为 `'0,2,3,4,5'`）再拼接回去，结果与原字符串完全相等。

2. **组合符合并与代理对处理是符合直觉的：字母加组合音符合成 1 个文本元素，单个 emoji 代理对算 1 个文本元素**：实测结果非常整齐：
   - 分解形式 `'e' + U+0301`（拉丁字母 `e` 紧跟组合尖音符 `0x0301`，共 2 个 UTF-16 码元）：`.Length` 为 `2`，但 `ParseCombiningCharacters` 只返回 `[0]`（长度 1），`LengthInTextElements` 为 **`1`**！枚举器给出的元素子串长度为 `2`，首码元 `0x0065`。
   - 一个字母后面跟**两个**组合符（如 `a` + `U+0300` 重音符 + `U+0327` 软音符，共 3 码元）：同样合并成 **1** 个文本元素，元素子串长度 `3`。
   - 前置组合符（开头没有基字母直接放 `U+0301` 再接 `'a'`）：产生起始下标 `'0,1'` 共 2 个文本元素（组合符不会跨过自己跑到下一个基字母前面合并）。
   - 单个补充平面 emoji `😀`（`[char]::ConvertFromUtf32(0x1F600)`）：`.Length`（UTF-16 码元长度）为 **`2`**，但它是 1 个代理对，`ParseCombiningCharacters` 返回 `[0]`，文本元素数为 **`1`**，切出的子串长度 `2` 完整包含高代理项和低代理项。
   - 交替出现 ASCII 字母和 emoji（如 `'A' + '😀' + 'B' + '😀'`，总 `.Length` 为 `6` 码元）：文本元素起始下标精确为 **`'0,1,3,4'`**（共 4 个文本元素，不是按 `.Length` 算的 6 个！）。

3. **重点差异一（PS 5.1 .NET Framework 老版规则）：ZWJ 连接的家庭 emoji 不会被拼成 1 个字素，而是拆成 5 个文本元素，连 ZWJ 符号自己都单独占 1 个元素！** 这是现代前端/现代 .NET 开发者最容易想当然出错的地方。我们构造了一个由「男人 `U+1F468` + ZWJ `U+200D` + 女人 `U+1F469` + ZWJ `U+200D` + 女孩 `U+1F467`」组成的家庭 emoji 字符串：
   - 它的 UTF-16 `.Length` 是 **`8`**（3 个 emoji 各占 2 码元 = 6，加 2 个 ZWJ 各占 1 码元 = 2，合计 8）；
   - 在现代 Unicode 扩展字素簇规则（如 Swift、现代浏览器 JS `Intl.Segmenter`、.NET Core 3.0+ / .NET 8）里，这一整串是 **1 个**用户感知字符（grapheme cluster）；
   - 但在 **PowerShell 5.1 的 `StringInfo`** 下，实测 `LengthInTextElements` 和 `ParseCombiningCharacters` 长度都是 **`5`**，起始下标数组精确为 **`0, 2, 3, 5, 6`**！枚举出的 5 个元素依次是：男人 emoji（长度 2，首码元 `0xD83D`）、**单独的 ZWJ 字符（长度 1，码元 `0x200D`）**、女人 emoji（长度 2）、**第二个单独 ZWJ（长度 1，`0x200D`）**、女孩 emoji（长度 2）！
   同样，用两个 emoji 中间夹一个 ZWJ 的字符串（`🙂 + ZWJ + 🙂`，总长度 `5` 码元）实测文本元素起始下标是 **`'0,2,3'`**（共 3 个元素）——结论很清晰：PS 5.1 的 `StringInfo` 把 ZWJ（`0x200D`）当成一个独立的普通控制/连接文本元素处理，**不做 ZWJ 序列跨元素合并**。所以如果你拿 `StringInfo` 去数「这段文案里有几个 emoji 表情」，含 ZWJ 合成表情的计数会多算！反过来它的好处是：按这 5 段切分后再拼接，**每一个代理对都完整保留、绝不会把 emoji 劈成乱码半代理项**——它至少保证了代理对级和组合符级的安全边界。

4. **重点差异二：国旗区域指示符对和 `\r\n` 回车换行对在 PS 5.1 `StringInfo` 里也不会合并！** 继续实测两组在现代 Unicode 规范中明确合并的序列：
   - **国旗 emoji（区域指示符对）**：例如由两个区域指示符组成的国旗 `🇨🇳`（`ConvertFromUtf32(0x1F1E8)` + `ConvertFromUtf32(0x1F1E9)`，UTF-16 `.Length` 为 `4`）：在现代 Unicode 规则里一对区域指示符是 1 个国旗字素，但 PS 5.1 `StringInfo` 实测文本元素个数为 **`2`**，起始下标精确为 **`0, 2`**——每个区域指示符代理对各算 1 个文本元素！（所以把两个国旗放在一起时，按 `StringInfo` 切出来的是单个区域字母而不是成对国旗，跨边界拼接错对会拼出错误的国旗组合！）
   - **CRLF 换行符对（`\r\n`，即码元 `0x000D` + `0x000A`）**：Unicode 标准规定 CRLF 是一个不可分割的字素簇（在 .NET Core 3.0+ 和 `Intl.Segmenter` 中 `'a\r\nb'` 是 3 个字素）；但在 PS 5.1 `StringInfo` 下，实测 `'a' + \r + \n + 'b'`（`.Length` 为 4）的文本元素个数是 **`4`**，起始下标精确为 **`'0,1,2,3'`**，`\r`（`0x000d`，长度 1）和 `\n`（`0x000a`，长度 1）是**两个独立的文本元素**！
   总结成一句实用口诀：**在 PS 5.1 里，`StringInfo` 能保证的是「UTF-16 代理对不被拆开 + 后续组合附加符归入基字符」，但不要指望它合并 ZWJ emoji 链、国旗区域对或 CRLF**。如果你的业务确实必须按现代扩展字素簇切分（例如富文本编辑器光标移动、严格按用户视觉字符截断社交文案），要么明确处理这几类特殊序列（后处理把相邻区域指示符两两配对、把 `ZWJ` 两侧元素合并等），要么在支持现代 .NET 的 PowerShell 7 里用新版 `StringInfo`（或直接按 Unicode 规则写后处理）——跨 PS 5.1 和 PS 7 写同一段切分代码时要意识到两者底层 Unicode 表版本不同，结果会不同！

5. **字符串相等比较：`$s1 -eq $s2` 在 PowerShell 里会做语言文化（linguistic）规范化等价比较，而 Ordinal 比较不等——两者各有适用场景**：实测拿分解形式 `$sComb`（`e + U+0301`）和预组合形式 `$sPre`（单码元 `U+00E9`，即同一个字母 `é` 的 NFC 形式）比较：
   - 用 PowerShell 运算符 **`$sComb -eq $sPre` 结果是 `True`（相等）**！因为 PowerShell 的字符串 `-eq` 默认使用当前区域文化的不区分大小写语言比较（linguistic comparison，带 `IgnoreCase` 选项），底层文化比较器把规范等价的分解序列和预组合字符视为同一个文本字符；
   - 但改用**序号比较（Ordinal，按 UTF-16 码元值逐一比对）** `[string]::Equals($sComb, $sPre, [System.StringComparison]::Ordinal)` 结果精确为 **`False`**，`OrdinalIgnoreCase` 也同样是 **`False`**——因为两者底层码元序列一个是 `0065 0301` 一个是 `00E9`，码元值根本不同！
   - 用 `.Normalize([System.Text.NormalizationForm]::FormC)` 把分解形式规范化成 NFC 后，再和 `$sPre` 做 `Ordinal` 比较就变成 **`True`**；反过来把预组合的 `é` 做 `.Normalize(FormD)`（规范分解）后 `.Length` 变成 `2` 码元，但 `StringInfo` 文本元素数**仍然是 `1`**，再做 FormC 归一化后 Ordinal 相等恢复为 True。
   这个知识在写**文件名清洗/哈希校验/字典键去重/安全过滤**时非常实用：如果你想按精确字节/码元身份判断两个字符串是否一模一样（比如算哈希键、查重文件名、校验编码），用 `Ordinal` 并先做统一的 `.Normalize(FormC)` 归一化（把等价的不同编码形态先收敛成同一形式再比）；而日常给人做不区分大小写和重音变体的查找匹配时，PowerShell 默认 `-eq` 或显式指定 `InvariantCultureIgnoreCase`/`CurrentCultureIgnoreCase` 更贴近人的直觉。注意别反过来踩坑：在哈希表键或安全白名单比对里依赖 `-eq` 的宽松文化比较，可能让形态不同或大小写不同的字符串绕过严格的 Ordinal 白名单校验（纯 ASCII 情况下两者一致，实测 `'AbCdEf'` 用 `OrdinalIgnoreCase` 与 `'abcdef'` 相等且文本元素数 `6` 正常）。

6. **最实用的日常收益：彻底避免 `Substring(0, 1)` 把 emoji 劈成半个代理对产生乱码！** 在 Windows PowerShell 5.1 里，`'😀'.Length` 是 `2`，很多截取字符串长度限制的代码直接写 `$s.Substring(0, [Math]::Min($s.Length, $maxLen))`——当 `$maxLen = 1` 且字符串以 emoji 开头时，`Substring(0, 1)` 会切出**孤零零的高代理项 `0xD83D`**（实测 `Substring(0,1).Length` 为 1 且码元精确等于 `0xD83D`），这个残缺字符串再转成 UTF-8 输出到控制台、写日志或发 HTTP 请求时就会变成一个 U+FFFD 替换符 （菱形问号乱码）甚至导致编码器抛异常！改用 `ParseCombiningCharacters` 按文本元素边界切分后，无论截断多少个「文本元素」，取到的每个元素都是完整的代理对加组合符（本文进阶脚本实测按索引切出的最后一个元素完整等于原 emoji、长度 2），绝不会再出现半个 surrogate 的残缺编码。

## 操作与核心参数

下面的核心示例用纯 ASCII 源码构造五类典型 Unicode 字符串，打印它们在 PS 5.1 `StringInfo` 下的 UTF-16 长度、文本元素数与起始下标，并演示 `-eq`/Ordinal/规范化区别和安全按元素截断：

```powershell
$ErrorActionPreference = 'Stop'

function Inspect-TextElement([string]$Label, [string]$Text) {
    $idx = [System.Globalization.StringInfo]::ParseCombiningCharacters($Text)
    $si = [System.Globalization.StringInfo]::new($Text)
    $en = [System.Globalization.StringInfo]::GetTextElementEnumerator($Text)
    $count = 0
    while ($en.MoveNext()) { $count++ }
    $idxJoined = [string]::Join(',', $idx)
    Write-Output ($Label + ': utf16Len=' + $Text.Length + ' elemCount=' + $idx.Length + ' siProp=' + $si.LengthInTextElements + ' enumCount=' + $count + ' indices=[' + $idxJoined + ']')
}

$sComb = -join ([char]0x0065, [char]0x0301)
$sPre = [string][char]0x00E9
$sEmoji = [char]::ConvertFromUtf32(0x1F600)
$sFam = -join ([char]::ConvertFromUtf32(0x1F468), [char]0x200D, [char]::ConvertFromUtf32(0x1F469), [char]0x200D, [char]::ConvertFromUtf32(0x1F467))
$sFlag = -join ([char]::ConvertFromUtf32(0x1F1E8), [char]::ConvertFromUtf32(0x1F1E9))
$sCrlf = -join ([char]0x0061, [char]0x000D, [char]0x000A, [char]0x0062)

Inspect-TextElement 'combining e+accent' $sComb
Inspect-TextElement 'precomposed e-acute' $sPre
Inspect-TextElement 'single emoji 0x1F600' $sEmoji
Inspect-TextElement 'family ZWJ sequence' $sFam
Inspect-TextElement 'regional flag pair' $sFlag
Inspect-TextElement 'CRLF in a..b' $sCrlf
Inspect-TextElement 'empty string' ''

Write-Output '--- comparison and normalization ---'
Write-Output ("dash-eq decomposed vs precomposed = " + ($sComb -eq $sPre))
Write-Output ("Ordinal equals = " + [string]::Equals($sComb, $sPre, [System.StringComparison]::Ordinal))
$sNorm = $sComb.Normalize([System.Text.NormalizationForm]::FormC)
Write-Output ("after FormC Ordinal equals = " + [string]::Equals($sNorm, $sPre, [System.StringComparison]::Ordinal))

Write-Output '--- safe text-element slicing vs naive Substring ---'
$naive = $sEmoji.Substring(0, 1)
Write-Output ("naive Substring(0,1) length=" + $naive.Length + " codeUnitHex=" + ([int][char]$naive[0]).ToString('x4') + " (lone high surrogate!)")

$sample = 'Hi ' + $sEmoji + ' ok'
$idx = [System.Globalization.StringInfo]::ParseCombiningCharacters($sample)
$parts = @()
for ($i = 0; $i -lt $idx.Length; $i++) {
    $end = $sample.Length
    if ($i + 1 -lt $idx.Length) { $end = $idx[$i + 1] }
    $parts += $sample.Substring($idx[$i], $end - $idx[$i])
}
$joined = -join $parts
Write-Output ("element slices count=" + $parts.Count + " roundtrip equals original=" + ($joined -eq $sample) + " emoji element intact=" + ($parts[3] -eq $sEmoji))
```

| 精确起始下标与切分特征 | UTF-16 `.Length` vs `StringInfo` 文本元素数 | 精确起始下标与切分特征 |
|---|---|---|
| 分解形式 `e` + `U+0301`（重音组合符） | `.Length = 2`，文本元素数 = `1` | `ParseCombiningCharacters` 返回 `Int32[]` `[0]`；`LengthInTextElements` 为 1；枚举出的元素子串长度为 2 |
| 预组合形式 `é`（`U+00E9`） | `.Length = 1`，文本元素数 = `1` | 起始下标 `[0]`；与分解形式做 `-eq` 比较为 `True`，做 `Ordinal` 比较为 `False`，FormC 归一化后 Ordinal 为 `True` |
| 单个补充平面 emoji `😀`（`U+1F600`） | `.Length = 2`，文本元素数 = `1` | 代理对不被拆开：起始下标 `[0]`；而直接 `.Substring(0, 1)` 会切出孤立高代理项 `0xD83D` 产生乱码 |
| 家庭 ZWJ 合成 emoji（3 emoji + 2 ZWJ） | `.Length = 8`，**PS 5.1 文本元素数 = `5`**（不是现代规则的 1！） | 起始下标精确为 **`0,2,3,5,6`**；两个 ZWJ（`0x200D`）各自成为独立的 1 码元文本元素，3 个 emoji 各自独立 |
| 两个 emoji 夹一个 ZWJ | `.Length = 5`，文本元素数 = `3` | 起始下标精确为 `0,2,3`——同样证明 PS 5.1 不把 ZWJ 两侧合并成一个字素 |
| 国旗 emoji（两个区域指示符对，如 `🇨🇳`） | `.Length = 4`，**PS 5.1 文本元素数 = `2`**（不是现代规则的 1！） | 起始下标精确为 **`0,2`**——每个区域指示符代理对各算一个文本元素，不按国旗对合并 |
| 含 `\r\n` 的字符串 `'a' + CR + LF + 'b'` | `.Length = 4`，**PS 5.1 文本元素数 = `4`**（现代规则为 3！） | 起始下标为 `0,1,2,3`——CR（`0x000D`）和 LF（`0x000A`）被拆成两个独立文本元素 |
| 空字符串 `''` 与纯 ASCII 字符串 | 空串 0 个元素；ASCII 每码元 1 个元素 | 空串 `ParseCombiningCharacters` 长度 0 且枚举器 `MoveNext()` 首次即 `False`；ASCII `'AbCdEf'` 有 6 个元素且 `OrdinalIgnoreCase` 正常忽略大小写 |
| 三个静态/实例/枚举器 API 的返回值 | `ParseCombiningCharacters` 返回 `int[]`；枚举器带 `ElementIndex` | 数组类型 FullName 精确为 `'System.Int32[]'`；`GetTextElementEnumerator` 的 `ElementIndex` 序列与起始下标数组完全一致 |
| 使用 `StringInfo` 的边界能力总结 | 保证「代理对 + 组合符」级切分安全 | 能防止代理对截断和组合音标脱离基字母，但**不提供现代扩展字素簇合并**（ZWJ 链、国旗对、CRLF 不合并） |

## 实测场景：在 PowerShell 5.1 脚本里做字符串长度限制、用户名/昵称校验、文件名清洗和 emoji 安全截断

PowerShell 脚本经常会处理用户昵称、CSV 里的多语言文本、第三方系统导出的含 emoji 备注字段，或者生成有严格长度限制的标识符（例如某些旧系统字段最大只允许 N 个字符，超了就报错）。下面五个场景最容易写错，我们按实测结论给出稳妥写法。

**1. 按「文本元素数」而不是 `.Length` 做截断，彻底消灭半个代理对的乱码。** 假设数据库某列限制最多存 20 个「字符」，或者报表导出列宽限制 10 个字符：
- 用 `.Substring(0, 10)` 的问题：万一第 10 个 UTF-16 码元恰好落在某个 emoji 的高、低代理项之间，切出来的字符串末尾就是一个孤立高代理项（lone surrogate）。在 .NET 默认 UTF-8 编码器下孤立代理项会被替换成 U+FFFD（`U+FFFD` 替换符），导致原始 emoji 被破坏且后续拼接的字符串跟着多出一个乱码块；而在开启严格编码校验（`EncoderExceptionFallback`）的场景会直接抛编码异常。
- 用 `StringInfo` 切片的安全模板：先 `$idx = [System.Globalization.StringInfo]::ParseCombiningCharacters($text)` 拿到所有文本元素起始位置；如果你想最多保留前 `$maxElements` 个文本元素，只需看第 `$maxElements` 个元素的起始下标——如果 `$idx.Length -le $maxElements` 则整串原样保留，否则切 `$text.Substring(0, $idx[$maxElements])`！注意看这个方法多巧妙：**甚至不需要循环切出每一段**，因为第 `$maxElements` 个元素的起始下标就是前 `$maxElements` 个元素占用的总 UTF-16 码元长度——一行 `Substring(0, $idx[$maxElements])` 就在精确的文本元素边界上截断了，既安全又高效！同理从末尾保留最后 `$k` 个文本元素时，起始位置直接取 `$idx[$idx.Length - $k]`，切出的结尾绝不会缺半个代理对（本文进阶最后一项专门测试了从索引数组取最后一个元素完整还原 emoji）。

**2. 对 emoji 数量和 ZWJ/国旗计数的预期管理：先明确你的业务定义再选工具。** 如果你的需求是「限制用户昵称里最多放 N 个 emoji」：
- 由于 PS 5.1 `StringInfo` 把 `👨‍👩‍👧` 算成 **5** 个文本元素（含 2 个裸 ZWJ），把 `🇨🇳` 算成 **2** 个文本元素，直接拿 `LengthInTextElements` 去卡「emoji 个数上限」会让发家庭表情的人受到不公平限制（别人发 1 个普通笑脸算 1 个，发 1 个家庭表情就扣了 3 个 emoji 的配额，还多出 2 个 ZWJ 占配额）；
- 另一方面，如果你的需求只是「限制总存储宽度/防止超长字符串撑爆列宽」，那按 `StringInfo` 的 5 段切或者干脆按码元+代理对保护切都有各自合理性——把「视觉字素簇」和「UTF-16 存储码元」两种计量方式区分清楚，并在代码注释和文档里写明「PS 5.1 StringInfo 的 text element 口径」。如果你的业务确实需要按现代字素簇合并 ZWJ 链、国旗对和 CRLF，可以给 `ParseCombiningCharacters` 的结果写一个小型后处理合并器（规则简述：遍历起始下标，如果当前元素码元是 `0x200D` 或前一个元素末尾是 `0x200D` 则与相邻项合并区间；如果连续遇到两个区域指示符元素则两两合并；如果当前元素是 `\n` 且前一个元素是 `\r` 则合并）——几十行 PowerShell 就能在老 `StringInfo` 之上把现代常见三类合并规则补齐。切记合并规则只影响逻辑分组边界，底层仍然基于原字符串下标切 `Substring`，这样比手工正则拼接字符串安全得多。

**3. 规范化（Normalization）与比较方式选型：按场景决定用 `-eq` 还是 `Ordinal`。** 本文实测表明分解 `e+U+0301` 与预组合 `é` 在 PowerShell `-eq` 下相等但在 `Ordinal` 下不等：
- **做文件名/路径/哈希键/幂等键比较**：强烈建议先做 `.Normalize([System.Text.NormalizationForm]::FormC)` 统一转成 NFC（规范预组合形式），然后使用 `[string]::Equals($a, $b, [System.StringComparison]::Ordinal)` 或 `[string]::Equals(..., [StringComparison]::OrdinalIgnoreCase)`（英文/ASCII 不区分大小写场景）。原因是 Windows NTFS 文件名虽然保留大小写但文化等价规范化可能不同步，而哈希字典（如 `[System.Collections.Generic.Dictionary[string,int]]` 默认字符串比较器就是 `Ordinal`）本身就是按 Ordinal 做键查找的——你在往字典放键前如果用 `-eq` 以为两个分解/预组合键是同一个键，字典却会把它存成两个不同的键（因为 Dictionary 默认 Ordinal 不认为它们相等）！这是 PowerShell 脚本里真实发生过的隐蔽 bug：`-eq` 比较说相等、`$dict.ContainsKey($otherForm)` 却返回 False！在存字典前统一 FormC 规范化就能让两种比较行为一致。
- **做面向用户的模糊搜索/排序**：保留默认文化比较（`-eq` / `Compare`）更自然，它会处理大小写、音调细节与文化等价关系。但要注意多语言混合文本排序在不同机器系统区域设置（`zh-CN` vs `en-US` vs `tr-TR`）下顺序可能不同，需要跨机器可复现的排序键时用 `[System.StringComparer]::Ordinal` 或固定 `InvariantCulture`。

**4. 纯 ASCII 测试代码构造技巧（保证脚本跨编码保存不烂字符）。** 在写 PowerShell 测试脚本或给别人分发 `.ps1` 工具时，把生僻 emoji、组合符、ZWJ、中文直接以字面字符写进 `.ps1` 文件里有个风险：如果对方用 ANSI（GBK）编码打开你的 UTF-8 无 BOM 脚本，或者编辑器存成了不同编码，字符串字面量就会全乱掉导致测试莫名其妙失败。本文脚本里采用的办法是**源码只用纯 ASCII 字符，运行时通过码点数值构造函数**：
- 单个 BMP 码点（`0` 到 `0xFFFF` 之间，不含代理区）：用 `[char]0x0065`、`[char]0x0301` 或 `[char]0x00E9`；
- 补充平面 emoji / 区域指示符（`0x10000` 及以上）：**必须**用 `[char]::ConvertFromUtf32(0x1F600)`——它接收十进制或十六进制 Unicode 码点并自动算出正确的「高代理项 + 低代理项」两个 UTF-16 码元字符串！千万不要自己写 `[char]0x1F600`——PS 5.1 里 `[char]` 对超出 `65535` 的值做截断/溢出转换，得不到正确代理对；
- 把多段拼成一个字符串时用 `-join (...)` 或先用 `[string]` 显式转换：避免 `[char] + [char]` 在 PowerShell 里发生**数值加法**（两个 `[char]` 相加会把码点值相加变成一个新的数字/字符，而不是拼接字符串！）——本文全部使用 `-join (...)` 把码元数组安全拼成字符串，并配合 `[string]` 强转，彻底避开这个运算符重载坑。这本身也是一个很实用的 PowerShell 字符串基本功！

**5. 枚举器与 `Int32[]` 索引数组的性能和内存细节。** `ParseCombiningCharacters` 返回的是纯托管 `int[]`（原生连续整型数组），遍历时按索引访问 `$idx[$i]` 开销很小；对几 MB 的超长日志文本来说它一次性分配的长度只与文本元素个数成正比（不是按字符的子串数组分配——这点比 `GetTextElementEnumerator` 每个元素都 `Substring` 出新字符串省内存得多）。所以**大文本扫描场景优先用 `ParseCombiningCharacters` 只拿下标做计数或定位切片，少用枚举器为每个元素分配字符串对象**；只有当你确实要逐段输出或处理每个子串内容时才用 `GetTextElementEnumerator`，此时通过 `$en.Current` 取值即可（`ElementIndex` 属性可以直接给你该元素在原串里的码元起始位置，方便回写偏移或报错定位「第几个码元处出错」）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

$sComb = -join ([char]0x0065, [char]0x0301)
$sPre = [string][char]0x00E9
$sEmoji = [char]::ConvertFromUtf32(0x1F600)
$sFam = -join ([char]::ConvertFromUtf32(0x1F468), [char]0x200D, [char]::ConvertFromUtf32(0x1F469), [char]0x200D, [char]::ConvertFromUtf32(0x1F467))
$sFlag = -join ([char]::ConvertFromUtf32(0x1F1E8), [char]::ConvertFromUtf32(0x1F1E9))
$sCrlf = -join ([char]0x0061, [char]0x000D, [char]0x000A, [char]0x0062)

$idxComb = [System.Globalization.StringInfo]::ParseCombiningCharacters($sComb)
$siComb = [System.Globalization.StringInfo]::new($sComb)
$a1 = ($sComb.Length -eq 2) -and ($idxComb.Length -eq 1) -and ($idxComb[0] -eq 0)
$a2 = ($siComb.LengthInTextElements -eq 1) -and ($siComb.String -eq $sComb)
Emit 'combining_mark_sequence_two_utf16_units_one_text_element_bool' ($a1 -and $a2)

$idxPre = [System.Globalization.StringInfo]::ParseCombiningCharacters($sPre)
$b1 = ($sPre.Length -eq 1) -and ($idxPre.Length -eq 1) -and ($idxPre[0] -eq 0)
$b2 = ([System.Globalization.StringInfo]::new($sPre).LengthInTextElements -eq 1)
Emit 'precomposed_accent_single_unit_single_text_element_bool' ($b1 -and $b2)

$c1 = ($sComb -eq $sPre) -eq $true
$c2 = (-not [string]::Equals($sComb, $sPre, [System.StringComparison]::Ordinal)) -and (-not [string]::Equals($sComb, $sPre, [System.StringComparison]::OrdinalIgnoreCase))
$c3 = [string]::Equals($sComb.Normalize([System.Text.NormalizationForm]::FormC), $sPre, [System.StringComparison]::Ordinal)
Emit 'decomposed_equals_precomposed_dash_eq_but_not_ordinal_until_formc_bool' ($c1 -and $c2 -and $c3)

$idxEm = [System.Globalization.StringInfo]::ParseCombiningCharacters($sEmoji)
$d1 = ($sEmoji.Length -eq 2) -and ($idxEm.Length -eq 1) -and ($idxEm[0] -eq 0)
$d2 = ([System.Globalization.StringInfo]::new($sEmoji).LengthInTextElements -eq 1)
Emit 'surrogate_pair_emoji_two_utf16_units_one_text_element_bool' ($d1 -and $d2)

$idxFam = [System.Globalization.StringInfo]::ParseCombiningCharacters($sFam)
$famIndicesStr = [string]::Join(',', $idxFam)
$e1 = ($sFam.Length -eq 8)
$e2 = ($idxFam.Length -eq 5) -and ($famIndicesStr -eq '0,2,3,5,6')
$e3 = ([System.Globalization.StringInfo]::new($sFam).LengthInTextElements -eq 5)
Emit 'zwj_family_emoji_ps51_legacy_stringinfo_counts_five_elements_bool' ($e1 -and $e2 -and $e3)

$idxFlag = [System.Globalization.StringInfo]::ParseCombiningCharacters($sFlag)
$flagIndicesStr = [string]::Join(',', $idxFlag)
$f1 = ($sFlag.Length -eq 4) -and ($idxFlag.Length -eq 2) -and ($flagIndicesStr -eq '0,2')
Emit 'regional_indicator_flag_pair_ps51_splits_into_two_text_elements_bool' $f1

$idxCr = [System.Globalization.StringInfo]::ParseCombiningCharacters($sCrlf)
$crIndicesStr = [string]::Join(',', $idxCr)
$g1 = ($sCrlf.Length -eq 4) -and ($idxCr.Length -eq 4) -and ($crIndicesStr -eq '0,1,2,3')
Emit 'crlf_pair_ps51_stringinfo_treats_cr_and_lf_as_separate_elements_bool' $g1

$en = [System.Globalization.StringInfo]::GetTextElementEnumerator($sFam)
$elems = New-Object System.Collections.ArrayList
while ($en.MoveNext()) { $null = $elems.Add([string]$en.Current) }
$h1 = ($elems.Count -eq 5)
$h2 = ($elems[0].Length -eq 2) -and ($elems[1].Length -eq 1) -and ([int][char]$elems[1][0] -eq 0x200D)
$h3 = ($elems[4].Length -eq 2)
Emit 'get_text_element_enumerator_yields_elements_and_zwj_standalone_bool' ($h1 -and $h2 -and $h3)

$idxEmpty = [System.Globalization.StringInfo]::ParseCombiningCharacters('')
$enEmpty = [System.Globalization.StringInfo]::GetTextElementEnumerator('')
$emptyMoved = $enEmpty.MoveNext()
$i1 = ($idxEmpty.Length -eq 0) -and (-not $emptyMoved)
Emit 'empty_string_zero_text_elements_and_enumerator_does_not_move_bool' $i1

$mixStr = $sComb + 'abc' + $sEmoji
$idxMix = [System.Globalization.StringInfo]::ParseCombiningCharacters($mixStr)
$parts = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt $idxMix.Length; $i++) {
    $start = $idxMix[$i]
    $end = $mixStr.Length
    if ($i + 1 -lt $idxMix.Length) { $end = $idxMix[$i + 1] }
    $null = $parts.Add($mixStr.Substring($start, $end - $start))
}
$rejoined = -join $parts.ToArray()
$j1 = ($idxMix.Length -eq 5) -and ($rejoined -eq $mixStr) -and ($mixStr.Length -eq 7)
$j2 = ($parts[0] -eq $sComb) -and ($parts[4] -eq $sEmoji) -and ([string]::Join(',', $idxMix) -eq '0,2,3,4,5')
Emit 'slicing_by_combining_indices_roundtrips_all_text_elements_exact_bool' ($j1 -and $j2)
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
combining_mark_sequence_two_utf16_units_one_text_element_bool=true
precomposed_accent_single_unit_single_text_element_bool=true
decomposed_equals_precomposed_dash_eq_but_not_ordinal_until_formc_bool=true
surrogate_pair_emoji_two_utf16_units_one_text_element_bool=true
zwj_family_emoji_ps51_legacy_stringinfo_counts_five_elements_bool=true
regional_indicator_flag_pair_ps51_splits_into_two_text_elements_bool=true
crlf_pair_ps51_stringinfo_treats_cr_and_lf_as_separate_elements_bool=true
get_text_element_enumerator_yields_elements_and_zwj_standalone_bool=true
empty_string_zero_text_elements_and_enumerator_does_not_move_bool=true
slicing_by_combining_indices_roundtrips_all_text_elements_exact_bool=true
```

![PowerShell 5.1 StringInfo 文本元素实测：emoji 长度截断、组合符合并、ZWJ/旗帜/CRLF 老版规则与 Ordinal 比较 终端实测输出截图](/images/ps-stringinfo-grapheme-textelement-output.png)

基础脚本以纯码点构造六种测试字符串（分解重音、预组合、单 emoji、家庭 ZWJ、区域旗帜、CRLF）及空串，10 个检查键在 Windows PowerShell 5.1 独立子进程全部输出 `true`。

前三条验证组合符合并与规范化比较：`combining_mark_sequence_two_utf16_units_one_text_element_bool=true` 确认 `e + U+0301` 的 `.Length` 为 2 而 `ParseCombiningCharacters` 长度为 1（索引 `0`）且 `LengthInTextElements` 为 1；`precomposed_accent_single_unit_single_text_element_bool=true` 核对预组合 `é` 的码元长度和文本元素数都是 1；`decomposed_equals_precomposed_dash_eq_but_not_ordinal_until_formc_bool=true` 实测三者关系——PowerShell `-eq` 为 `True`、`Ordinal` 和 `OrdinalIgnoreCase` 均为 `False`、FormC 规范化后再做 `Ordinal` 比较变为 `True`。

第四到第七条钉死代理对与老版 Unicode 规则的精确计数（全部来自实机输出）：`surrogate_pair_emoji_two_utf16_units_one_text_element_bool=true` 确认单个 emoji 为 2 码元 1 个文本元素；`zwj_family_emoji_ps51_legacy_stringinfo_counts_five_elements_bool=true` 验证家庭 ZWJ 字符串 `.Length` 为 8 而文本元素数为 `5`、起始下标数组拼接字符串精确等于 `'0,2,3,5,6'`；`regional_indicator_flag_pair_ps51_splits_into_two_text_elements_bool=true` 验证国旗区域指示符对 `.Length` 为 4 且文本元素数为 `2`、起始下标为 `'0,2'`；`crlf_pair_ps51_stringinfo_treats_cr_and_lf_as_separate_elements_bool=true` 验证 `a`+CR+LF+`b` 的文本元素数为 `4`、起始下标为 `'0,1,2,3'`（CR 与 LF 不合并）。

最后三条验证枚举器与切片往返：`get_text_element_enumerator_yields_elements_and_zwj_standalone_bool=true` 用枚举器迭代家庭 ZWJ 字符串收集到精确 5 个元素，第 0 项长度 2、第 1 项长度 1 且首码元精确为 `0x200D`（裸 ZWJ）、第 4 项长度 2；`empty_string_zero_text_elements_and_enumerator_does_not_move_bool=true` 确认空串索引数组长度 0 且枚举器首次 `MoveNext()` 即返回 `False`；`slicing_by_combining_indices_roundtrips_all_text_elements_exact_bool=true` 对组合串加 `'abc'` 加 emoji 的混合串按 `0,2,3,4,5` 起始下标切出 5 段再 `-join` 拼接，结果与原串逐字相等且第 1 段是分解组合序列、第 5 段是完整 emoji。

## 常见报错与排查对照

在 PowerShell 中处理 Unicode 长度与截断时最常见的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `.Length` 和 `.Substring(0, N)` 按「字符数」截断任意字符串 | `.Length` 是 UTF-16 码元数：emoji 占 2 码元，`.Substring` 可能切在代理对正中间留下孤立高代理项（如 `0xD83D`）导致乱码 | 用 `StringInfo.ParseCombiningCharacters` 的下标边界做截断（第 N+1 个元素起始下标即前 N 个元素总长） |
| 把 `[char]0x1F600` 当构造 emoji 的方法 | `[char]` 对应 16 位码元，直接强转 `0x1F600` 会截断溢出，得不到正确代理对 | 码点大于 `0xFFFF` 时一律用 `[char]::ConvertFromUtf32(0x1F600)` 自动生成代理对 |
| 用 `+` 连接两个 `[char]` 变量拼字符串 | PowerShell 中 `[char] + [char]` 会执行整型数值加法（码点值相加）而不是字符串拼接 | 用 `-join (...)` 把字符数组连接成字符串，或显式先转成 `[string]` 再相加 |
| 以为 `StringInfo` 在 PS 5.1 里会把家庭 emoji 算成 1 个字素 | 实测家庭 ZWJ 串算出 5 个文本元素（含 2 个独立 ZWJ 元素），国旗对算 2 个，CRLF 算 2 个字符元素 | 明确区分「PS 5.1 文本元素」与「现代扩展字素簇」口径；确需现代合并时加后处理区间合并 |
| 以为 `-eq` 相等的两个字符串放进哈希字典也一定是同一个键 | PowerShell `-eq` 走文化比较（分解与预组合等价判 True），而 .NET 默认字符串字典用 Ordinal 比较（判不等） | 做字典键或精确去重前统一 `.Normalize(FormC)` 并明确使用 Ordinal 比较规则 |
| 对空字符串使用枚举器或切片不做边界检查直接取下标 | 空串 `ParseCombiningCharacters` 返回空 `Int32[]`，直接访问 `$idx[0]` 在严格模式下报错 | 先检查 `$idx.Length -gt 0` 再按下标切片；空串枚举器 `MoveNext()` 返回 False 可直接跳过循环 |

## 进阶验证：代理对切断实证、双组合符合并、混合串起始下标 `0,1,3,4`、ZWJ 夹心下标 `0,2,3`、FormD 长度变化、`ElementIndex` 属性与 `Int32[]` 类型

进阶脚本围绕截断安全性、组合序列边界和枚举器/数组契约补充 10 组可重复验证，所有结果来自 PS 5.1 实机子进程运行。

```powershell
$ErrorActionPreference = 'Stop'

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

$sComb = -join ([char]0x0065, [char]0x0301)
$sEmoji = [char]::ConvertFromUtf32(0x1F600)
$sZWJ = [char]0x200D

# 1. Naive Substring(0,1) splits surrogate pair into lone high surrogate
$naiveCut = $sEmoji.Substring(0, 1)
$a1 = ($naiveCut.Length -eq 1) -and ([int][char]$naiveCut[0] -eq 0xD83D)
$idxE = [System.Globalization.StringInfo]::ParseCombiningCharacters($sEmoji)
$goodCut = $sEmoji.Substring($idxE[0], 2)
$a2 = ($goodCut -eq $sEmoji) -and ($goodCut.Length -eq 2)
Emit 'naive_substring_splits_surrogate_pair_but_element_slice_keeps_pair_bool' ($a1 -and $a2)

# 2. Multiple combining marks on same base merge into one text element
$multiComb = -join ([char]0x0061, [char]0x0300, [char]0x0327)
$idxMC = [System.Globalization.StringInfo]::ParseCombiningCharacters($multiComb)
$b1 = ($multiComb.Length -eq 3) -and ($idxMC.Length -eq 1) -and ($idxMC[0] -eq 0)
$enMC = [System.Globalization.StringInfo]::GetTextElementEnumerator($multiComb)
$elMC = @()
while ($enMC.MoveNext()) { $elMC += [string]$enMC.Current }
$b2 = ($elMC.Count -eq 1) -and ($elMC[0].Length -eq 3)
Emit 'base_letter_with_two_combining_marks_forms_single_element_bool' ($b1 -and $b2)

# 3. Mixed ASCII letters and surrogate emoji alternating indices exact
$mix = -join ([string][char]0x0041, $sEmoji, [string][char]0x0042, $sEmoji)
$idxMix = [System.Globalization.StringInfo]::ParseCombiningCharacters($mix)
$idxStr = [string]::Join(',', $idxMix)
$c1 = ($mix.Length -eq 6) -and ($idxStr -eq '0,1,3,4') -and ($idxMix.Length -eq 4)
Emit 'alternating_ascii_and_surrogate_pairs_indices_0_1_3_4_bool' $c1

# 4. ZWJ alone and trailing ZWJ element length behavior
$twoEmojiJoin = -join ($sEmoji, $sZWJ, $sEmoji)
$idxTJ = [System.Globalization.StringInfo]::ParseCombiningCharacters($twoEmojiJoin)
$idxTJStr = [string]::Join(',', $idxTJ)
$d1 = ($twoEmojiJoin.Length -eq 5) -and ($idxTJStr -eq '0,2,3') -and ($idxTJ.Length -eq 3)
Emit 'two_emoji_joined_by_zwj_ps51_indices_0_2_3_bool' $d1

# 5. Normalize FormD splits precomposed into combining sequence increasing text element? Both have 1 element each
$formD = ([string][char]0x00E9).Normalize([System.Text.NormalizationForm]::FormD)
$idxFD = [System.Globalization.StringInfo]::ParseCombiningCharacters($formD)
$e1 = ($formD.Length -eq 2) -and ($idxFD.Length -eq 1)
$formC = $formD.Normalize([System.Text.NormalizationForm]::FormC)
$e2 = [string]::Equals($formC, [string][char]0x00E9, [System.StringComparison]::Ordinal)
Emit 'formd_length_two_still_one_element_and_formc_restores_ordinal_bool' ($e1 -and $e2)

# 6. ElementIndex property on enumerator matches ParseCombiningCharacters positions
$enIdx = [System.Globalization.StringInfo]::GetTextElementEnumerator($sEmoji + 'xy')
$elIdxs = New-Object System.Collections.ArrayList
while ($enIdx.MoveNext()) { $null = $elIdxs.Add([int]$enIdx.ElementIndex) }
$f1 = ($elIdxs.Count -eq 3) -and ([string]::Join(',', $elIdxs.ToArray()) -eq '0,2,3')
Emit 'enumerator_elementindex_property_matches_combining_start_positions_bool' $f1

# 7. Case folding OrdinalIgnoreCase on ASCII letters vs length unchanged
$asciiWord = 'AbCdEf'
$g1 = ([string]::Equals($asciiWord, 'abcdef', [System.StringComparison]::OrdinalIgnoreCase)) -and ($asciiWord.Length -eq 6)
$idxA = [System.Globalization.StringInfo]::ParseCombiningCharacters($asciiWord)
$g2 = $idxA.Length -eq 6
Emit 'ascii_case_comparison_and_text_elements_straightforward_bool' ($g1 -and $g2)

# 8. ParseCombiningCharacters returns System.Int32[] typed array
$typed = [System.Globalization.StringInfo]::ParseCombiningCharacters('hello')
$h1 = ($typed.GetType().FullName -eq 'System.Int32[]') -and ($typed.Length -eq 5) -and ($typed[4] -eq 4)
Emit 'parse_combining_characters_returns_int32_array_type_bool' $h1

# 9. Leading combining mark with no base still forms a text element
$leadComb = -join ([char]0x0301, [char]0x0061)
$idxLC = [System.Globalization.StringInfo]::ParseCombiningCharacters($leadComb)
$i1 = ($idxLC.Length -eq 2) -and ([string]::Join(',', $idxLC) -eq '0,1')
Emit 'leading_combining_mark_without_base_element_boundary_bool' $i1

# 10. LastIndexOfTextElement? Not assumed; slice last text element from ParseCombiningCharacters indices exact
$lastIdxArr = [System.Globalization.StringInfo]::ParseCombiningCharacters('x' + $sEmoji)
$startLast = $lastIdxArr[$lastIdxArr.Length - 1]
$lastElem = ('x' + $sEmoji).Substring($startLast)
$j1 = ($lastIdxArr.Length -eq 2) -and ($startLast -eq 1) -and ($lastElem -eq $sEmoji)
Emit 'last_text_element_extraction_via_indices_preserves_full_surrogate_bool' $j1
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
naive_substring_splits_surrogate_pair_but_element_slice_keeps_pair_bool=true
base_letter_with_two_combining_marks_forms_single_element_bool=true
alternating_ascii_and_surrogate_pairs_indices_0_1_3_4_bool=true
two_emoji_joined_by_zwj_ps51_indices_0_2_3_bool=true
formd_length_two_still_one_element_and_formc_restores_ordinal_bool=true
enumerator_elementindex_property_matches_combining_start_positions_bool=true
ascii_case_comparison_and_text_elements_straightforward_bool=true
parse_combining_characters_returns_int32_array_type_bool=true
leading_combining_mark_without_base_element_boundary_bool=true
last_text_element_extraction_via_indices_preserves_full_surrogate_bool=true
```

前三条从实证破坏案例过渡到复合结构索引：`naive_substring_splits_surrogate_pair_but_element_slice_keeps_pair_bool=true` 实测对 `😀` 直接 `.Substring(0, 1)` 得到长度 1 且码元精确为 `0xD83D` 的孤立高代理项，而按文本元素边界 `Substring(0, 2)` 切出的子串与原 emoji 完全相等；`base_letter_with_two_combining_marks_forms_single_element_bool=true` 验证基字母 `a` 后连续跟 `U+0300` 和 `U+0327` 两个组合符（总长 3 码元）仍合并为 1 个文本元素且枚举出的元素子串长度为 3；`alternating_ascii_and_surrogate_pairs_indices_0_1_3_4_bool=true` 对 `'A' + 😀 + 'B' + 😀`（UTF-16 总长 6）验证 `ParseCombiningCharacters` 返回精确起始下标串 `'0,1,3,4'` 且长度为 4。

第四、五条检查 ZWJ 夹心切分与规范化长度/元素数关系：`two_emoji_joined_by_zwj_ps51_indices_0_2_3_bool=true` 实测两个 emoji 中间夹一个 ZWJ 的 5 码元字符串起始下标精确为 `'0,2,3'`（3 个元素）；`formd_length_two_still_one_element_and_formc_restores_ordinal_bool=true` 把预组合 `é` 做 `FormD` 规范化后码元长度从 1 变成 2 但文本元素仍为 1，再做 `FormC` 规范化后与原预组合字符的 `Ordinal` 比较恢复为 `True`。

第六到第八条核对枚举器属性和数组元数据：`enumerator_elementindex_property_matches_combining_start_positions_bool=true` 对 emoji 加 `'xy'` 字符串遍历枚举器收集 `ElementIndex` 属性，结果精确为 `'0,2,3'`（3 个位置），与起始下标完全对应；`ascii_case_comparison_and_text_elements_straightforward_bool=true` 确认 `'AbCdEf'` 与 `'abcdef'` 在 `OrdinalIgnoreCase` 下相等且文本元素数为 6；`parse_combining_characters_returns_int32_array_type_bool=true` 验证 `'hello'` 的 `ParseCombiningCharacters` 返回值 `FullName` 精确为 `'System.Int32[]'`、长度 5 且最后一项下标为 4。

最后两条覆盖特殊边界与按索引取尾元素：`leading_combining_mark_without_base_element_boundary_bool=true` 实测字符串开头直接是组合符再接字母 `a` 时，起始下标为 `'0,1'`（2 个独立文本元素）；`last_text_element_extraction_via_indices_preserves_full_surrogate_bool=true` 对 `'x' + 😀` 取索引数组最后一项得到起始位置 `1`，从 `1` 切到末尾得到的子串完整等于 emoji `😀`（2 个码元无损保留），证明「用最后一个文本元素起始下标作为 Substring 起点」的取尾元素方法可靠。

## 注意事项与适用边界

- 本文所有 `StringInfo` 文本元素计数与索引结论都基于 **Windows PowerShell 5.1（.NET Framework 4.x）** 实机测量；PowerShell 7+ 基于现代 .NET，其 `StringInfo` 遵循新版 Unicode 扩展字素簇规则（家庭 ZWJ emoji 合并为 1、国旗对合并为 1、CRLF 合并为 1），跨版本脚本不要混用同一套硬编码元素数断言。
- 即使按 `StringInfo` 文本元素边界切分，`StringInfo` 计数单位仍然是「文本元素」而非用户视觉字素——把含 ZWJ 序列的文本按固定 N 个文本元素截断，依然可能把一个家庭 emoji 从中间切散（虽然切出来的每一段编码都合法、不会出现半个代理项乱码）。
- 不同系统区域设置（CurrentCulture）下 PowerShell `-eq` 的文化字符串比较结果可能受区域规则影响（如土耳其语 i/I 特殊规则）；对大小写或精确键值匹配请显式指定 `[StringComparison]::Ordinal` 或 `OrdinalIgnoreCase` 避免环境差异。
- 当字符串包含数万个文本元素时，一次性 `ParseCombiningCharacters` 返回的 `int[]` 虽然紧凑，但在 PowerShell 循环里用 `+=` 往普通 PowerShell 数组反复追加子串是 O(n²) 拷贝开销——需要收集子串列表时请使用 `[System.Collections.ArrayList]` 或 `[System.Collections.Generic.List[string]]` 的 `.Add()` 方法。
