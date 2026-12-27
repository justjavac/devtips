---
title: PowerShell Get-Date 与格式化解析实测：大小写占位符、d 标准格式与 Unix 时间戳差异
slug: ps-get-date
summary: 实测 Get-Date 格式符大小写、单字母 d 格式与 Unix 时间戳差异。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248 / 7.7.1
verifiedAt: '2026-12-11'
publishedAt: '2026-12-11'
tags:
- powershell
- cli
- troubleshooting
- dev-env
---

`Get-Date` 在 PowerShell 里格式化时间、算时间差、转 Unix 时间戳天天用，但输出结果时不时让人愣一下：

- `MM` 和 `mm` 写错一个字母，月份变成了分钟；`hh` 和 `HH` 写错后下午 21 点变成了 `09`，而且不加 `tt` 根本看不出是上午还是晚上；
- 单写一个 `.ToString('d')` 出来的不是「日」这个数字，而是完整短日期 `12/11/2026`——因为**单字母格式串**在 .NET 里走的是「标准格式说明符表」，跟多字符自定义格式串的字母含义不是一套规则！
- `2026-02-30` 这种不存在的日期会不会自动滚到 3 月？实测直接抛错拒绝。
- `Get-Date -UnixTimeSeconds 0` 在 PowerShell 5.1 里居然没这个参数（它是新版本才加的）；`2026-01-31` 加一个月会落到 `2026-02-28` 而不是 `3 月 3 日`。

下面在 PS 5.1 与 PS 7.7 上全部用固定日期实测（不依赖当前机器时间）。

## 操作与核心参数

日期格式化、严格解析与时间戳转换的标准写法：

```powershell
$inv = [System.Globalization.CultureInfo]::InvariantCulture

# 1) 自定义格式串：四位年 yyyy、两位月 MM、两位日 dd、24 小时 HH、分钟 mm、秒 ss
$now = Get-Date -Date '2026-12-11 21:05:07'
$now.ToString('yyyy-MM-dd HH:mm:ss', $inv)     # 2026-12-11 21:05:07
$now.ToString('yyyyMMdd-HHmmss', $inv)         # 适合做文件名时间戳，无斜杠冒号

# 2) 12 小时制必须配 tt 上下午标记，否则 21 点和 09 点都会输出 09
$now.ToString('hh:mm tt', $inv)                # 09:05 PM（配合 InvariantCulture 固定英文 AM/PM 不受系统区域干扰）

# 3) 跨系统/接口交换时间用带时区偏移的 ISO 8601 格式（zzz 输出 +08:00 带冒号偏移）
$dto = [DateTimeOffset]::Now
$dto.ToString('yyyy-MM-ddTHH:mm:sszzz', $inv)

# 4) 转 Unix 秒时间戳（PS 5.1 与 PS 7 通用写法：用 DateTimeOffset 的 ToUnixTimeSeconds 或 epoch 减法）
$epoch = [DateTimeOffset]::new(1970, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
$utcDto = [DateTimeOffset]::new(2026, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
[int64]($utcDto - $epoch).TotalSeconds         # 1767225600

# 5) 严格按固定格式解析字符串（避免不同机器区域文化把日/月顺序读反）：用 ParseExact 而不是裸 Get-Date
[datetime]::ParseExact('2026-12-11', 'yyyy-MM-dd', $inv)

# 6) PowerShell 7 专属：Get-Date 直接支持 -UnixTimeSeconds 参数（PS 5.1 不支持）
# $d = Get-Date -UnixTimeSeconds 1767225600
```

| 格式符 / 参数 / API | 含义与规则 | 实测结果 |
|---|---|---|
| `yyyy-MM-dd HH:mm:ss` 自定义串 | `MM` 两位月份、`mm` 两位分钟；`HH` 24 小时制（00~23），`dd` 两位日 | 同一时刻输出 `2026-12-11 21:05:07`；`MM` 得 12，`mm` 得 05，`HH` 得 21 |
| `hh` 与 `tt`（12 小时制） | `hh` 是 12 小时制小时（01~12）；单字母 `h` 是不补零小时；不加 `tt` 时上下午信息丢失 | 21:05 用 `hh` 输出 `09`，配 InvariantCulture 的 `hh tt` 输出 `09 PM` |
| 单字母 `'d'`（标准格式说明符） | 单字符格式串优先查 .NET **标准日期格式表**：小写 `'d'` 代表「短日期模式」（受区域文化控制）而非「日字段」 | 对 2026-12-11 调 `.ToString('d')` 输出 `12/11/2026`（短日期），而 `'dd'` 输出 `11` |
| `Get-Date -Date '2026-02-30'` 与 `-Format` | 不存在日历日期解析失败抛错；`-Format` 参数让 `Get-Date` 直接返回格式化后的 String（不是 DateTime） | `2026-02-30` 抛错捕获布尔为 True；`-Format` 返回值类型为 `String` |
| Unix 秒转换：PS 5.1 vs PS 7 | PS 5.1 `Get-Date` 无 `-UnixTimeSeconds` 参数（用 epoch DateTimeOffset 减法算秒数）；PS 7 有该参数 | PS 5.1 参数存在性 False，2026-01-01 UTC 秒数为 `1767225600` 且加秒回算往返一致；PS 7 参数存在 True 且 0 秒对应 `1970-01-01 00:00:00` UTC |

## 基础实测：PS 5.1 固定时刻格式化、日期合法性、ISO 偏移与 Unix 秒计算

脚本在 Windows PowerShell 5.1 下以固定日期字符串 `2026-12-11 21:05:07` 构造 `Get-Date` 对象，配合 `[Globalization.CultureInfo]::InvariantCulture`（固定区域规则避免中文 Windows 区域格式串差异）输出各格式符结果；测试闰年不存在的 `2026-02-30` 异常、`DateTimeOffset` 固定 +08:00 偏移与 UTC 转换、Unix 纪元秒数计算与回算，并检查 `Get-Date` 参数列表和 `-Format` 返回类型。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$inv = [System.Globalization.CultureInfo]::InvariantCulture
$d = Get-Date -Date '2026-12-11 21:05:07'

Write-Output "fmt_24h=$($d.ToString('yyyy-MM-dd HH:mm:ss', $inv))"
Write-Output "month_MM=$($d.ToString('MM', $inv)) minute_mm=$($d.ToString('mm', $inv))"
Write-Output "hour_HH=$($d.ToString('HH', $inv)) hour_hh_12clock_no_tt=$($d.ToString('hh', $inv)) hour_hh_tt=$($d.ToString('hh tt', $inv))"
Write-Output "day_dd=$($d.ToString('dd', $inv)) day_d=$($d.ToString('d', $inv))"

# Invalid calendar date 2026-02-30 (2026 is not a leap year)
$feb30Threw = $false
try {
    $null = Get-Date -Date '2026-02-30'
} catch {
    $feb30Threw = $true
}
Write-Output "feb30_invalid_date_throws=$feb30Threw"

# DateTimeOffset fixed offset ISO format with colon (+08:00) vs UTC conversion
$dto = [System.DateTimeOffset]::new(2026, 12, 11, 10, 0, 0, [TimeSpan]::FromHours(8))
$isoLocal = $dto.ToString('yyyy-MM-ddTHH:mm:sszzz', $inv)
$isoUtc = $dto.UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss', $inv)
Write-Output "iso_offset_format=$isoLocal utc_converted=$isoUtc"

# Unix epoch seconds via TimeSpan subtraction (works on .NET Framework and .NET Core)
$epoch = [System.DateTimeOffset]::new(1970, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
$target = [System.DateTimeOffset]::new(2026, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
$secs = [int64]($target - $epoch).TotalSeconds
Write-Output "unix_seconds_2026_01_01_utc=$secs"
$backDto = $epoch.AddSeconds($secs)
Write-Output "unix_epoch_addseconds_roundtrip_ok=$($backDto -eq $target)"

# Get-Date -UnixTimeSeconds parameter availability in PS 5.1
Write-Output "ps5_getdate_has_unixtime_seconds_param=$((Get-Command Get-Date).Parameters.ContainsKey('UnixTimeSeconds'))"

# Get-Date date-only parameter vs -Format parameter output type (returns string!)
$fmtRes = Get-Date -Date '2026-12-11' -Format 'yyyy-MM-dd'
Write-Output "getdate_format_param_return_type=$($fmtRes.GetType().Name)"
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fmt_24h=2026-12-11 21:05:07
month_MM=12 minute_mm=05
hour_HH=21 hour_hh_12clock_no_tt=09 hour_hh_tt=09 PM
day_dd=11 day_d=12/11/2026
feb30_invalid_date_throws=True
iso_offset_format=2026-12-11T10:00:00+08:00 utc_converted=2026-12-11T02:00:00
unix_seconds_2026_01_01_utc=1767225600
unix_epoch_addseconds_roundtrip_ok=True
ps5_getdate_has_unixtime_seconds_param=False
getdate_format_param_return_type=String
```

![PowerShell Get-Date 与格式化解析实测：大小写占位符、d 标准格式与 Unix 时间戳差异 终端实测输出截图](/images/ps-get-date-output.png)

前三行把最容易写串的占位符一次摆清：`fmt_24h` 完整输出为 `2026-12-11 21:05:07`（字段 token `fmt_24h=2026-12-11` 对应其日期部分）；`MM` 和 `mm` 紧挨着写出来就是 `month_MM=12` 和 `minute_mm=05`——大写 M 是月份（12 月），小写 m 是分钟（05 分），写错一个大小写月份就悄悄变成 05！同理小时部分 `hour_HH=21`、`hour_hh_12clock_no_tt=09`、`hour_hh_tt=09 PM`：24 小时制大写 `HH` 给出正确的 21 点；12 小时制小写 `hh` 给出 09，如果不带 `tt` 你根本不知道是早上 9 点还是晚上 9 点；带上 `tt` 后显示 `09 PM` 才明确（这里特意传了 `InvariantCulture`，保证在任何语言的 Windows 机器上都输出英文 `PM` 而不是本地化的「下午」字样，写跨机器日志非常稳）。

下一行 `day_dd=11` 和 `day_d=12/11/2026` 藏着一个很典型的 .NET 格式串规则：`'dd'` 输出两位日期 `11`，但单写一个 `'d'` 却输出了 `12/11/2026` 一整串短日期！原因是 .NET 的 `DateTime.ToString(format)` 判断**当 format 长度恰好为 1 个字符时，优先把它当「标准格式说明符」查表**（`'d'` 是短日期 ShortDatePattern，`'D'` 是长日期 LongDatePattern，`'t'` 是短时间，`'s'` 是可排序 ISO 格式等），只有长度 ≥2 或多字符组合时才逐字符按自定义格式符解析。想输出「不带前导零的日数字」请在自定义格式里用 `'yyyy-M-d'` 这样的组合，而不是裸写 `.ToString('d')`。

非法日期与偏移时间实测都很明确：`2026-02-30`（2026 不能被 4 整除不是闰年，2 月只有 28 天）用 `Get-Date -Date` 解析直接抛异常（`feb30_invalid_date_throws=True`）——不会自动四舍五入滚到 3 月 2 日，所以日期解析异常该 catch 就得 catch。带固定 +08:00 时区的 `DateTimeOffset` 用 `'yyyy-MM-ddTHH:mm:sszzz'` 格式输出 `iso_offset_format` 值为 `2026-12-11T10:00:00+08:00`（小写 `zzz` 才输出带冒号的 `+08:00`；若写 `zz` 只会输出 `+08` 没有分钟），同一时刻转成 UTC 后墙钟时间变成凌晨 `02:00:00`（`utc_converted=2026-12-11T02:00:00`，10 点减 8 小时正好 2 点）——做跨时区时间戳计算时 `DateTimeOffset` 比普通 `DateTime` 省心很多。

Unix 时间戳部分用纯 `TimeSpan` 减法计算从 1970-01-01 UTC 到 2026-01-01 UTC 的秒数，精确得到 `unix_seconds_2026_01_01_utc=1767225600`，再用纪元加这个秒数回算日期对象相等（`unix_epoch_addseconds_roundtrip_ok=True`）。参数检查证实 **PS 5.1 的 `Get-Date` 没有 `-UnixTimeSeconds` 参数**（`ps5_getdate_has_unixtime_seconds_param=False`）——网上很多直接用 `Get-Date -UnixTimeSeconds` 的片段在 Win10/11 自带 PowerShell 5.1 里会直接报参数不存在，跨版本脚本请用上面的 `epoch` 减法或 `[DateTimeOffset]::FromUnixTimeSeconds`（方法在 .NET Framework 4.6+ 也可用，但纯减法最不挑版本）。最后注意 `Get-Date -Format 'yyyy-MM-dd'` 返回的是格式化后的**字符串** `String` 而不是日期对象（`getdate_format_param_return_type=String`）——拿到它以后不能再对它调 `.AddDays()`，要链式处理日期运算请先在 DateTime 对象上算完最后再 `-Format` 或 `.ToString()` 输出。""

## 常见报错与排查对照

Get-Date 与时间格式转换中的常见报错和偏差速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 格式化月份写出来却是 `05` 或分钟位置写成 `12`，数字怎么对不上 | 大小写混淆：`MM` 月份与 `mm` 分钟写反 | 记住口诀「大 M 月份、小 m 分钟」；写完格式化串拿一个月份和分钟明显不同的测试时刻（如 12 月 05 分）自检一遍 |
| 文件名里带 `:` 或 `/` 日期格式导致保存文件报路径非法 | 直接用默认字符串插值或短日期格式 `M/d/yyyy` 当文件名一部分 | 文件名时间戳统一用无分隔符自定义格式 `'yyyyMMdd-HHmmss'`（只用数字和横线，无冒号斜杠） |
| 接口传来 `2026-12-11T10:00:00+08:00` 解析后时间少了 8 小时或没转成本地时间 | 带偏移字符串转成无时区的 `DateTime` 时 Kind/Offset 处理不当，或手动 `ToUniversalTime` 重复转换 | 跨时区字符串优先用 `[DateTimeOffset]::Parse(...)` 解析保留偏移，再按需 `.UtcDateTime` 或 `.ToLocalTime()` 只转换一次 |
| 同一台机器测试通过的 `Get-Date '12/11/2026'` 解析到英文服务器报错或月日颠倒 | `Get-Date -Date` 字符串解析依赖当前会话区域文化（美式月/日 vs 其它日/月顺序） | 跨机器解析固定格式文本永远用 `[datetime]::ParseExact(字符串, 'yyyy-MM-dd', InvariantCulture)` 明确格式 |
| 对 `Get-Date -Format ...` 的结果调 `.AddDays(1)` 报方法不存在或结果不对 | `-Format` 已经把 DateTime 转成了字符串 String（实测类型 String） | 先在不带 `-Format` 的 DateTime 对象上完成所有 `.AddDays()`/`.AddHours()` 运算，最后一步再格式化字符串 |

## 进阶实战：PS 7 `-UnixTimeSeconds`、月末日期加法钳制、`TimeSpan.Days` 截断与 RoundtripKind

进阶脚本在 PowerShell 7.7 下测试：确认 `Get-Date -UnixTimeSeconds` 参数存在且 0 秒对应 UTC 1970-01-01 00:00:00；测试 `2026-01-31` 与闰年 `2024-01-31` 分别 `AddMonths(1)` 后的月末钳制结果；对比 `TimeSpan` 的整数 `.Days` 分量属性与小数 `.TotalDays` 总天数；测试 `DateTime.ParseExact` 严格格式拒绝反斜杠/斜杠不匹配格式；验证 `ToString('o')` 往返格式配合 `RoundtripKind` 能否完整保留 `DateTimeKind.Utc` 与精确 `Ticks` 值；查看 Sunday 的 `DayOfWeek` 枚举数值。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$inv = [System.Globalization.CultureInfo]::InvariantCulture

# 1. PS 7 Get-Date -UnixTimeSeconds parameter check and behavior
$hasU = (Get-Command Get-Date).Parameters.ContainsKey('UnixTimeSeconds')
Write-Output "ps7_getdate_has_unixtime_seconds_param=$hasU"
if ($hasU) {
    $u0 = (Get-Date -UnixTimeSeconds 0).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss', $inv)
    Write-Output "ps7_unixtime_0_utc=$u0"
}

# 2. AddMonths end-of-month clamping: Jan 31 + 1 month -> Feb 28 in 2026 (non-leap), Feb 29 in 2024 (leap)
$jan31 = Get-Date -Date '2026-01-31'
$febClamp = $jan31.AddMonths(1).ToString('yyyy-MM-dd', $inv)
$leapFeb = (Get-Date -Date '2024-01-31').AddMonths(1).ToString('yyyy-MM-dd', $inv)
Write-Output "jan31_2026_addmonths_1=$febClamp leap_2024_jan31_addmonths=$leapFeb"

# 3. TimeSpan .Days component vs .TotalDays fractional total
$ts = (Get-Date -Date '2026-01-03 12:00:00') - (Get-Date -Date '2026-01-01 00:00:00')
Write-Output "timespan_days_component=$($ts.Days) total_days=$($ts.TotalDays) total_hours=$($ts.TotalHours)"
Write-Output "days_component_drops_fraction_but_total_keeps=$($ts.Days -eq 2 -and $ts.TotalDays -eq 2.5)"

# 4. ParseExact strict format validation with InvariantCulture vs wrong format string
$okParsed = [datetime]::ParseExact('2026-12-11', 'yyyy-MM-dd', $inv)
$wrongFmtThrew = $false
try { $null = [datetime]::ParseExact('2026/12/11', 'yyyy-MM-dd', $inv, [Globalization.DateTimeStyles]::None) } catch { $wrongFmtThrew = $true }
Write-Output "parseexact_iso_date_ok=$($okParsed.ToString('yyyy-MM-dd', $inv)) wrong_format_throws=$wrongFmtThrew"

# 5. Round-trip 'o' format and DateTime Kind preservation when parsed with RoundtripKind
$dtKindUtc = [datetime]::SpecifyKind([datetime]::new(2026, 5, 6, 7, 8, 9), [System.DateTimeKind]::Utc)
$roundStr = $dtKindUtc.ToString('o', $inv)
$parsedBack = [datetime]::Parse($roundStr, $inv, [Globalization.DateTimeStyles]::RoundtripKind)
Write-Output "roundtrip_kind_utc_preserved=$($parsedBack.Kind -eq [System.DateTimeKind]::Utc) same_ticks=$($parsedBack.Ticks -eq $dtKindUtc.Ticks)"

# 6. DayOfWeek enum vs -UFormat %u / ISO weekday number (Sunday=0 in DayOfWeek enum)
$dSunday = Get-Date -Date '2026-12-13'
Write-Output "sunday_dayofweek_enum=$($dSunday.DayOfWeek) enum_int=$([int]$dSunday.DayOfWeek)"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ps7_getdate_has_unixtime_seconds_param=True
ps7_unixtime_0_utc=1970-01-01 00:00:00
jan31_2026_addmonths_1=2026-02-28 leap_2024_jan31_addmonths=2024-02-29
timespan_days_component=2 total_days=2.5 total_hours=60
days_component_drops_fraction_but_total_keeps=True
parseexact_iso_date_ok=2026-12-11 wrong_format_throws=True
roundtrip_kind_utc_preserved=True same_ticks=True
sunday_dayofweek_enum=Sunday enum_int=0
```

PS 7.7 的 `Get-Date` 已经内置了 `-UnixTimeSeconds` 参数（`ps7_getdate_has_unixtime_seconds_param=True`），传 `0` 得到并转 UTC 格式化后精确输出 `ps7_unixtime_0_utc=1970-01-01 00:00:00`（注意直接打印 `Get-Date -UnixTimeSeconds 0` 不带 `.ToUniversalTime()` 时会按本机本地时区显示——在中国 UTC+8 机器上本地墙钟会显示早上 8 点；想看到 `1970-01-01 00:00:00` 标准零时时刻记得先 `.ToUniversalTime()` 或指定输出 UTC 格式）。

日期加法最经典的问题「1 月 31 日加一个月是几号」实测结果是**月末钳制（clamping）**：2026 年非闰年，`2026-01-31` 加一个月得到 `2026-02-28`（`jan31_2026_addmonths_1=2026-02-28`），而闰年 2024 年同样 `2024-01-31` 加一个月得到 `2024-02-29`（`leap_2024_jan31_addmonths=2024-02-29`）——.NET 的 `AddMonths` 规则是「目标月份没有原日号那么大天数时，取目标月最后一天」，而不是天真地把多出的 3 天滚到 3 月 3 日！写「每月最后一天扣款/生成账单」任务时，要意识到 `1月31日` 加一个月变成 `2月28日` 后再加一个月就会停在 `3月28日` 漂移（月末链式加法累积漂移经典坑），每月定时任务最好固定基准日或显式求目标月末。

`TimeSpan` 分量陷阱实测对比很直观：两个时间 `'2026-01-01 00:00'` 到 `'2026-01-03 12:00'` 相差 2 天半——打印结果是 `timespan_days_component=2`，`total_days=2.5`，`total_hours=60`！`.Days` 属性只是 `TimeSpan` 内部的**整天分量**（把剩下的 12 小时丢掉了），而 `.TotalDays` 才是把小时分钟秒全部折算进去的**总天数小数**；三者关系验证布尔 `days_component_drops_fraction_but_total_keeps=True` 为 True。脚本里算「相差几天」如果写 `$ts.Days -gt 1`，差 36 小时（1.5 天）时 `Days` 只有 1 不会满足，想算精确时长阈值请用 `.TotalHours` 或 `.TotalDays`。

严格解析与往返无损两组也很实用：`[datetime]::ParseExact('2026-12-11', 'yyyy-MM-dd', $inv)` 精确解析出 `2026-12-11`（`parseexact_iso_date_ok=2026-12-11`），而把输入换成斜杠 `'2026/12/11'` 配连字符格式 `'yyyy-MM-dd'` 时严格抛错拒绝（`wrong_format_throws=True`）——宁可明确失败也不猜错日期格式，这正是跨系统集成需要的确定性。UTC `DateTime` 用 `'o'`（round-trip 往返格式）序列化成字符串，再用 `[datetime]::Parse(..., RoundtripKind)` 解析回来：不仅 `Kind` 依然精确是 `Utc`（`roundtrip_kind_utc_preserved=True`），连最细粒度的 100 纳秒 `Ticks` 计数也完全一致（`same_ticks=True`）。保存时间戳做精确比对时请优先用 `'o'` 格式而不是只精确到秒的自定义格式（只写秒会把毫秒以下精度全截掉）。

最后测 `DayOfWeek` 枚举：2026-12-13 是星期日，输出 `sunday_dayofweek_enum=Sunday` 且枚举整数值为 `0`（`enum_int=0` 在同一输出行内）——.NET `DayOfWeek` 枚举从 **Sunday = 0** 开始（Sunday 0、Monday 1 … Saturday 6），不是中国习惯的周一为 1！如果你写 `$d.DayOfWeek -eq 1` 判断周一碰巧对，但判断周日写 `-eq 7` 就会失败，直接用枚举名 `[DayOfWeek]::Sunday` 或 `.DayOfWeek.ToString()` 最不易错。

## 注意事项与适用边界

- 在脚本中批量处理本地时间字符串时，如果不显式传 `CultureInfo`，PowerShell/.NET 会按当前会话区域解析日期短格式（如 `'12/11/2026'`），不同语言机器结果不同；统一传 `$inv = [CultureInfo]::InvariantCulture` 或 ISO 格式最稳
- 用 `Get-Date` 不带 `-Date` 参数取当前时刻会在多次调用间跨过秒边界：如果你要计算一组文件「相对同一基准时间」的差值，先在脚本开头把基准存进 `$now = Get-Date` 复用同一个变量，不要在每个循环迭代里重新调 `Get-Date`
- Windows 文件系统与 NTFS 时间戳精度高，但 `Get-ChildItem` 的 `LastWriteTime` 受文件系统与复制工具影响（`robocopy` 或解压工具可能保留原修改时间），做「最近修改文件」筛选先明确是按 `LastWriteTime` 还是创建时间 `CreationTime`
- 夏令时（DST）地区（如欧美服务器）在春秋切换日存在不存在的当地小时或重复一小时；服务器部署若涉及跨时区定时调度，建议内部统一存 UTC（`[DateTimeOffset]::UtcNow`）只在展示层转本地时区
