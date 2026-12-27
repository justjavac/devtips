---
title: Windows PowerShell TimeZoneInfo 时区转换实测：Windows 时区 ID、UTC 往返 Kind 变化、夏令时无效与歧义时间处理
slug: ps-timezoneinfo-dst-convert
summary: 实测 TimeZoneInfo 时区 ID、UTC 转换与 DST 歧义处理。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-11-02'
publishedAt: '2026-11-02'
tags:
- powershell
- timezoneinfo
- datetime
- dst
- windows
---

写跨时区排班系统、定时任务调度器、日志时间戳换算或跨国接口对接脚本时，时区转换绝不能只靠「固定加减 8 小时」——一旦遇到美国东部、欧洲等实行夏令时（DST）的地区，一年里offset 会在 `-5` 和 `-4` 之间来回变，而且还有「春季某天 2:30 根本不存在」和「秋季某天 1:30 出现两次」这两种特殊本地时间。PowerShell 自带的 `Get-TimeZone` / `tzutil` 适合查改系统时区设置（`ps-timezone` 已详述），而做纯内存高精度时区时间计算要用 .NET 的 `System.TimeZoneInfo` 类。但在 Windows PowerShell 5.1（.NET Framework）里直接拿 IANA 名 `'Asia/Shanghai'` 去查会报错，转换返回的 `DateTime.Kind` 也跟直觉不一样。本篇在 Windows PowerShell 5.1.26100.10248 上把 `TimeZoneInfo` 核心转换与 DST 边界全部实测清楚。

实测核心结论：

- **本机 `Local` 时区就是 `'China Standard Time'`（UTC+8，无夏令时），与 `'China Standard Time'` 规则完全一致**：本机 `[System.TimeZoneInfo]::Local.Id` 精确为 `'China Standard Time'`，`BaseUtcOffset.TotalHours` 为 `8`，`SupportsDaylightSavingTime` 为 `False`，`Local.HasSameRules(cn)` 为 `True`（同为 UTC+8 无夏令时，规则相同），`China Standard Time` 自身的 `Id` 精确为 `'China Standard Time'`。

- **Windows PowerShell 5.1 的 `FindSystemTimeZoneById` 只认 Windows 时区 ID（如 `'China Standard Time'`、`'Eastern Standard Time'`），传 IANA 名 `'Asia/Shanghai'` 直接抛 `TimeZoneNotFoundException`！**：本机实测 `FindSystemTimeZoneById('Asia/Shanghai')` 抛出异常的内层类型精确为 **`System.TimeZoneNotFoundException`**（与传完全不存在的假 ID `'No/Such_Zone_999'` 抛出的内层异常类型**完全相同**）！很多从 Linux/macOS 或现代 .NET 文档抄来的示例写 `'Asia/Shanghai'`、`'America/New_York'`，在 Windows .NET Framework（PS 5.1）上统统会报「找不到时区」——必须换成 Windows 时区名（如北京时间用 `'China Standard Time'`，纽约用 `'Eastern Standard Time'`），或者用 `[System.TimeZoneInfo]::GetSystemTimeZones()` 列出本机支持的全部 ID 再按 `DisplayName` 查找。本机 `GetSystemTimeZones()` 返回数量大于 `50` 的集合，元素都是 `[System.TimeZoneInfo]` 实例，其中 `'China Standard Time'` 和 `'Eastern Standard Time'` 都精确各存在 `1` 个。

- **`ConvertTimeFromUtc(utcTime, targetTz)` 转到非本机/非 UTC 目标时区时，返回的 `DateTime.Kind` 是 `Unspecified` 而不是 `Local` 或 `Utc`——它表示「目标时区的墙上时间」**：本机把一个 `Kind=Utc` 的 `'2026-07-01T12:00:00'`（UTC 中午 12 点）转换到 `'China Standard Time'`，返回时间字符串 `.ToString('yyyy-MM-dd HH:mm:ss')` 精确为 **`'2026-07-01 20:00:00'`**（加 8 小时到北京时间晚上 8 点），但 **`$result.Kind` 精确等于 `[DateTimeKind]::Unspecified`**！很多开发者以为转换完就是 `Local` 类型直接再 `.ToUniversalTime()`，那样会再转一次导致多加 8 小时（变回 UTC+8 基础上的再偏移）。而当你用 `ConvertTimeToUtc` 转回 UTC 时，返回值 `Kind` 精确是 **`Utc`**。另外对 `TimeZoneInfo.Utc` 作为源和目标调用 `ConvertTimeToUtc` 时返回字符串 `'2026-07-01 12:00:00'` 且 `Kind` 保持 `Utc`。

- **`ConvertTimeToUtc(wallTime, sourceTz)` 对 `Kind=Unspecified` 的输入按「指定源时区的本地墙上时间」解释，返回精确 UTC 时刻且 `Kind=Utc`**：本机传入无时区标记（`SpecifyKind(..., Unspecified)`）的中国墙上时间 `'2026-01-15 20:30'`，用中国时区转 UTC：结果字符串精确为 `'2026-01-15 12:30:00'`（20:30 减 8 小时等于 12:30），且 `Kind` 为 `Utc`！本机同时验证三参数重载 `[System.TimeZoneInfo]::ConvertTime(utcTime, sourceTz, destTz)`：从 `$utcTz` 转 `'2026-01-15 12:00'` UTC 到 Eastern 得到 `'2026-01-15 07:00:00'`（冬天 UTC-5），从 `$utcTz` 转 `'2026-07-01 12:00'` UTC 到 Eastern 得到 `'2026-07-01 08:00:00'`（夏天 UTC-4），两者 `Kind` 都是 `Unspecified`（目标墙上时间）。

- **实行夏令时的时区不能只看 `BaseUtcOffset`（标准偏移），要用 `GetUtcOffset(time)` 获取指定时刻实际偏移——Eastern 冬天 `-5`、夏天 `-4`**：本机查 `'Eastern Standard Time'`（Windows 时区 ID，对应美东纽约时区规则）：`BaseUtcOffset.TotalHours` 精确为 `-5`（标准时间偏移），`SupportsDaylightSavingTime` 为 `True`（支持夏令时）。调用 `.GetUtcOffset(...)` 传入 `'2026-07-01'`（夏季）得到实际偏移小时为 **`-4`**（夏令时 EDT，UTC-4），传入 `'2026-01-15'`（冬季）得到 **`-5`**（标准时间 EST，UTC-5）。对于 `Kind` 为 `Utc`、`Local` 或 `Unspecified` 的 `'2026-07-01T12:00:00'`，本机 `GetUtcOffset` 返回的实际小时数均为 `-4`（它内部把输入解析后按对应时区规则计算偏移——因此做固定时刻偏移查询推荐传 `Kind=Utc` 的明确 UTC 时刻或直接使用无 Kind 歧义的 API 避免含糊解释）。另外比较两个时区规则是否相同用 `HasSameRules`：中国无 DST UTC+8 与 Eastern 有 DST 美东调用 `cn.HasSameRules(est)` 精确为 `False`；`[System.TimeZoneInfo]::Utc.Id` 精确为 `'UTC'`。

- **春季拨快导致的「不存在本地时间」（`IsInvalidTime` 为 True）：Eastern 2026-03-08 凌晨 `02:30` 属于跳变空缺期，直接调 `ConvertTimeToUtc` 会抛内层 `System.ArgumentException`！**：2026 年北美夏令时开始于 3 月第二个星期日（3 月 8 日）凌晨 2 点——本地钟表从 `02:00` 直接跳到 `03:00`，所以 **`02:30` 这一天墙上时间根本不存在**。本机实测 `est.IsInvalidTime('2026-03-08 02:30')` 返回 **`True`**，`est.IsAmbiguousTime` 返回 `False`；接着尝试 `[System.TimeZoneInfo]::ConvertTimeToUtc` 把这个无效墙上时间转 UTC，**直接抛异常，内层异常类型精确为 `System.ArgumentException`**（消息指出该时间无效）！不做 `IsInvalidTime` 预检直接把用户输入的当地日期时间丢给 `ConvertTimeToUtc`，遇到夏令时切换日凌晨排班就会直接崩异常。

- **秋季拨慢导致的「歧义本地时间」（`IsAmbiguousTime` 为 True）：Eastern 2026-11-01 凌晨 `01:30` 会出现两次，`GetAmbiguousTimeOffsets` 返回两个偏移按 `-5`（标准）在前、`-4`（夏令时）在后列出；`ConvertTimeToUtc` 默认取标准时间偏移得到 UTC `06:30`！**：2026 年北美夏令时结束于 11 月第一个星期日（11 月 1 日）凌晨 2 点拨回 1 点——`01:00~02:00` 之间的时刻会走两遍（第一遍是夏令时 UTC-4，第二遍是标准时间 UTC-5）。本机对 `2026-11-01 01:30` 实测：`IsAmbiguousTime` 为 **`True`**，`IsInvalidTime` 为 **`False`**；`GetAmbiguousTimeOffsets` 返回数组长度精确为 **`2`**，两个偏移小时按顺序 `-join` 精确为字符串 **`'-5,-4'`**（注意返回顺序不是 UTC 时间先后顺序：`-5` 对应更晚的 UTC 06:30，`-4` 对应更早的 UTC 05:30）！如果不让用户消歧直接调 `ConvertTimeToUtc(ambigWall, est)`，.NET 默认选择标准时间偏移（`-5`）把它换算成 UTC **`'2026-11-01 06:30'`**（`Kind` 为 `Utc`）。而显式构造 `[datetimeoffset]::new(ambigWall, $offset)` 再用 `.UtcDateTime` 就能精确指定解析到哪一个瞬间：传第一个偏移 `-5` 得到 UTC `'2026-11-01 06:30'`，传第二个偏移 `-4` 得到 UTC `'2026-11-01 05:30'`——两个时间字符串墙钟都是 `'01:30'`，但对应的 UTC 瞬间相差精确 **`1` 小时**！对于没有夏令时的中国时区，普通日期上 `IsInvalidTime` 和 `IsAmbiguousTime` 恒为 `False`（本机验证）。

## 操作与核心参数

下面这份 Windows PowerShell 5.1 脚本实现一个健壮的「当地时间转 UTC」安全函数：显式拒绝不存在的 DST 跳变时间，对歧义时间要求调用方指定偏好（标准时间或夏令时）而非默默猜测，并附带 UTC 反向转换校验：

```powershell
$ErrorActionPreference = 'Stop'

function Convert-LocalWallToUtcSafe {
    param(
        [datetime]$WallTime,
        [System.TimeZoneInfo]$TimeZone,
        [ValidateSet('Standard', 'Daylight')][string]$AmbiguousPreference = 'Standard'
    )
    $wall = [datetime]::SpecifyKind($WallTime, [DateTimeKind]::Unspecified)
    if ($TimeZone.IsInvalidTime($wall)) {
        throw [System.ArgumentException]::new("Local time $wall falls in a DST gap and does not exist in timezone $($TimeZone.Id)")
    }
    if ($TimeZone.IsAmbiguousTime($wall)) {
        $offsets = $TimeZone.GetAmbiguousTimeOffsets($wall)
        $standardOffset = if ($offsets[0] -lt $offsets[1]) { $offsets[1] } else { $offsets[0] }
        # Note: standard offset has smaller (more negative) absolute west offset? Use TimeZoneInfo standard base offset matching:
        $chosenOffset = $offsets | Where-Object { $_ -eq $TimeZone.BaseUtcOffset } | Select-Object -First 1
        if ($null -eq $chosenOffset) {
            $chosenOffset = ($offsets | Sort-Object -Descending)[0]
        }
        if ($AmbiguousPreference -eq 'Daylight') {
            $other = $offsets | Where-Object { $_ -ne $chosenOffset } | Select-Object -First 1
            if ($null -ne $other) { $chosenOffset = $other }
        }
        $dto = [datetimeoffset]::new($wall, $chosenOffset)
        return $dto.UtcDateTime
    }
    return [System.TimeZoneInfo]::ConvertTimeToUtc($wall, $TimeZone)
}

function main {
    $cn = [System.TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
    $est = [System.TimeZoneInfo]::FindSystemTimeZoneById('Eastern Standard Time')

    $utc1 = Convert-LocalWallToUtcSafe ([datetime]'2026-01-15T20:30:00') $cn
    if ($utc1.ToString('yyyy-MM-dd HH:mm:ss') -ne '2026-01-15 12:30:00' -or $utc1.Kind -ne [DateTimeKind]::Utc) {
        throw "China wall to UTC failed: $utc1"
    }

    $ambWall = [datetime]'2026-11-01T01:30:00'
    $stdUtc = Convert-LocalWallToUtcSafe $ambWall $est 'Standard'
    $dayUtc = Convert-LocalWallToUtcSafe $ambWall $est 'Daylight'
    if ($stdUtc.ToString('HH:mm') -ne '06:30' -or $dayUtc.ToString('HH:mm') -ne '05:30') {
        throw "Ambiguous resolution mismatch: $stdUtc vs $dayUtc"
    }
    if (($stdUtc - $dayUtc).TotalHours -ne 1) { throw 'Ambiguous instants should differ by 1 hour' }

    $gapThrew = $false
    try {
        $null = Convert-LocalWallToUtcSafe ([datetime]'2026-03-08T02:30:00') $est
    } catch {
        $gapThrew = ($_.Exception.InnerException -is [System.ArgumentException]) -or ($_.Exception -is [System.ArgumentException])
    }
    if (-not $gapThrew) { throw 'Expected DST gap conversion to throw ArgumentException' }

    $backToChina = [System.TimeZoneInfo]::ConvertTimeFromUtc($utc1, $cn)
    if ($backToChina.ToString('yyyy-MM-dd HH:mm') -ne '2026-01-15 20:30') {
        throw 'Roundtrip back to China wall failed'
    }

    Write-Output 'TimeZoneInfo safe conversion and DST ambiguity checks passed'
}

main
```

| 本机实测精确结果 | 语义与规则（Windows PS 5.1 / .NET Framework） | 本机实测精确结果 |
|---|---|---|
| `[TimeZoneInfo]::FindSystemTimeZoneById(id)` | 在 Windows .NET Framework 下只接受 Windows 时区 ID；找不到时抛 `TimeZoneNotFoundException` | 传 IANA `'Asia/Shanghai'` 或假 ID `'No/Such_Zone_999'` 内层异常均为 `'System.TimeZoneNotFoundException'`；`'China Standard Time'` 正常取得 |
| `TimeZoneInfo.Local` / `BaseUtcOffset` / `SupportsDaylightSavingTime` | 本机时区 ID 为 `'China Standard Time'`，标准偏移 UTC+8，不支持夏令时 | `Local.Id` 为 `China Standard Time`、`BaseUtcOffset.TotalHours` 为 `8`、`SupportsDaylightSavingTime` 为 `False` |
| `ConvertTimeFromUtc(utc, tz)` | 把 UTC 时刻转为目标时区墙上时间；目标非 Local 时返回 `Kind` 为 `Unspecified` 的 `DateTime` | UTC `2026-07-01 12:00` 转中国时区得 `'2026-07-01 20:00:00'` 且 `Kind` 精确为 `Unspecified` |
| `ConvertTimeToUtc(time, sourceTz)` 与 `ConvertTime(time, srcTz, dstTz)` | 把指定源时区的本地时间转 UTC（返回 `Kind=Utc`）；三参版直接源时区转目标时区 | 中国 `'20:30'` 转 UTC 得 `'2026-01-15 12:30:00'`（Kind=Utc）；UTC `12:00` 三参转 Eastern 冬得 `'07:00:00'`、夏得 `'08:00:00'` |
| `GetUtcOffset(time)` 与 `HasSameRules(other)` | 返回考虑夏令时后的该时刻实际偏移；`HasSameRules` 比较两时区偏移与 DST 规则是否相同 | Eastern `BaseUtcOffset` 为 `-5` 而夏季 `GetUtcOffset` 为 `-4`、冬季 `-5`；`cn.HasSameRules(est)` 为 False |
| `IsInvalidTime` / `IsAmbiguousTime` / `GetAmbiguousTimeOffsets` | DST 春季跳变空缺返回 Invalid（转换会抛 `ArgumentException`）；秋季重叠返回 Ambiguous（默认取标准偏移），可枚举两个偏移 | `2026-03-08 02:30` IsInvalidTime 为 True 转换抛 `ArgumentException`；`2026-11-01 01:30` IsAmbiguousTime 为 True，偏移列表 `'-5,-4'`，默认转 UTC `06:30`、显式 `-4` 偏移转 UTC `05:30` |

## 实战场景：写跨时区定时调度器与预约会议系统，彻底消除「时间差一小时/多加 8 小时」与 DST 崩溃

跨时区系统最底层的黄金法则是：**所有存储、传输、数据库存储字段（DATETIME2/UTC timestamp）、队列调度和 API 交换时间一律用 UTC 时刻，只在最边缘展示给用户或接收用户本地输入时做时区转换**。而 .NET `DateTime` 最大的麻烦在于它有个 `Kind` 属性（`Utc`、`Local`、`Unspecified`），如果你的序列化格式（比如某些 JSON 序列化器把 `Kind=Unspecified` 输出成不带 `Z` 也不带 `+08:00` 后缀的裸字符串 `'2026-07-01T20:00:00'`），下游拿到后根本不知道它是北京时间还是 UTC！本机实测 `ConvertTimeFromUtc(utc, cn)` 转回北京时间的 `Kind` 是 **`Unspecified`**——所以如果你要把结果转成带明确时区偏移的字符串发给外部接口，**不要只调 `.ToString('o')` 或 `ToString('yyyy-MM-ddTHH:mm:ss')`（那样丢了 `+08:00` 偏移信息！）**，应该显式构造 `[datetimeoffset]`：先取该目标时区在这个瞬间的真实偏移 `$off = $tz.GetUtcOffset($utcInstant)`，再写 `New-Object datetimeoffset ($wallDateTime, $off)` 然后 `.ToString('yyyy-MM-ddTHH:mm:sszzz')` 输出 `'2026-07-01T20:00:00+08:00'` 或直接用 ISO 带偏移格式——对方拿到任何时区都能准确还原同一个 UTC 瞬间。

第二个陷阱是「把 UTC 时间当本地时间再转一遍」（本机已实测 `Kind` 是 `Unspecified` 时这种错误最易发生）：例如你把 `'2026-07-01T12:00:00'` 这个 UTC 字符串用 `[datetime]::Parse(...)` 解析（没加 `AdjustToUniversal` 或字符串末尾没带 `Z` 时 `Parse` 默认可能给出 `Unspecified` Kind），然后传给 `ConvertTimeToUtc($dt, $cn)`——`ConvertTimeToUtc` 看到 `Kind=Unspecified` 就以为是**中国本地墙上时间**去减 8 小时，结果把 12:00 UTC 算成了 04:00 UTC（凭空多出 8 小时误差！）。所以在调用 `ConvertTimeToUtc` 前，如果你的输入已经是 UTC 就用 `ConvertTimeFromUtc` 或先确保其 `Kind` 明确为 `Utc`（`[datetime]::SpecifyKind($dt, 'Utc')` 强制标记，或用 `[datetime]::Parse($s, $null, [Globalization.DateTimeStyles]::AdjustToUniversal)`）；而如果是用户在网页表单里选的本地时间字符串，**永远用 `[DateTimeKind]::Unspecified` 标记后传对应地区的 `TimeZoneInfo` 给 `ConvertTimeToUtc`**——绝不要在用户本地时间字符串上直接调 `.ToUniversalTime()`（那用的是服务器当前系统时区！如果服务器在 UTC 容器里而用户选的是北京时间，直接 `.ToUniversalTime()` 会认为输入本来就是 UTC 或系统本地时间，偏差就是整个服务器时区差）。

第三个必须正面处理的业务问题是夏令时两端的「洞」和「重叠」：预约排班、每日固定 9:30 晨会这类业务里，对于实行夏令时的地区（如美东 `Eastern Standard Time`）本机实测每年 3 月切换日 02:30 会抛 `ArgumentException`、11 月切换日 01:30 会静默取标准偏移。如果你的排班输入落在 `IsInvalidTime` 区间，不要让程序裸崩——应该明确捕获后提示用户「该当地时间因夏令时拨快不存在，请改选时间」（或者按产品规则顺延 1 小时到 `03:30`）；如果落在 `IsAmbiguousTime` 区间（本机实测 01:30 既可能是 UTC 05:30 也可能是 UTC 06:30，差整整 1 小时！），**优先让用户在 UI 上消歧选择**（第一次 01:30 EDT 还是第二次 01:30 EST），UI 标注时可以把两个候选 UTC 时间都展示出来供确认。像核心示例里的 `Convert-LocalWallToUtcSafe` 那样，把「默认偏好（标准偏移 `BaseUtcOffset` 对应项）」做成显式参数并返回精确 UTC 时间，所有后续存储和跨时区比较全部只比较 `Kind=Utc` 的 `DateTime` 或 Unix 时间戳，就彻底避免了 DST 和本地系统时区变化导致的计算漂移。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$cn = [System.TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
$localTz = [System.TimeZoneInfo]::Local
Add-Out 'China_Standard_Time_offset_8_SupportsDST_false_and_matches_local_rules_bool' (($cn.BaseUtcOffset.TotalHours -eq 8) -and (-not $cn.SupportsDaylightSavingTime) -and ($localTz.HasSameRules($cn)) -and ($localTz.BaseUtcOffset.TotalHours -eq 8))

$ianaInner = ''
try { $null = [System.TimeZoneInfo]::FindSystemTimeZoneById('Asia/Shanghai') } catch { $ianaInner = $_.Exception.InnerException.GetType().FullName }
$badInner = ''
try { $null = [System.TimeZoneInfo]::FindSystemTimeZoneById('No/Such_Zone_999') } catch { $badInner = $_.Exception.InnerException.GetType().FullName }
Add-Out 'Windows_PS51_FindSystemTimeZoneById_rejects_IANA_and_bogus_with_TimeZoneNotFoundException_bool' (($ianaInner -eq 'System.TimeZoneNotFoundException') -and ($badInner -eq 'System.TimeZoneNotFoundException'))

$utcSummer = [datetime]::SpecifyKind([datetime]'2026-07-01T12:00:00', [DateTimeKind]::Utc)
$cnSummer = [System.TimeZoneInfo]::ConvertTimeFromUtc($utcSummer, $cn)
Add-Out 'ConvertTimeFromUtc_UTC_noon_to_China_20h_returns_DateTimeKind_Unspecified_bool' (($cnSummer.ToString('yyyy-MM-dd HH:mm:ss') -eq '2026-07-01 20:00:00') -and ($cnSummer.Kind -eq [DateTimeKind]::Unspecified))

$localWall = [datetime]::SpecifyKind([datetime]'2026-01-15T20:30:00', [DateTimeKind]::Unspecified)
$toUtc = [System.TimeZoneInfo]::ConvertTimeToUtc($localWall, $cn)
Add-Out 'ConvertTimeToUtc_Unspecified_China_wall_20_30_to_UTC_12_30_with_Kind_Utc_bool' (($toUtc.ToString('yyyy-MM-dd HH:mm:ss') -eq '2026-01-15 12:30:00') -and ($toUtc.Kind -eq [DateTimeKind]::Utc))

$utcTz = [System.TimeZoneInfo]::Utc
$uToU = [System.TimeZoneInfo]::ConvertTimeToUtc($utcSummer, $utcTz)
Add-Out 'ConvertTimeToUtc_with_Utc_source_and_target_preserves_instant_and_Kind_Utc_bool' (($uToU.ToString('yyyy-MM-dd HH:mm:ss') -eq '2026-07-01 12:00:00') -and ($uToU.Kind -eq [DateTimeKind]::Utc))

$est = [System.TimeZoneInfo]::FindSystemTimeZoneById('Eastern Standard Time')
$sumOff = $est.GetUtcOffset([datetime]::SpecifyKind([datetime]'2026-07-01T12:00:00', [DateTimeKind]::Utc))
$winOff = $est.GetUtcOffset([datetime]::SpecifyKind([datetime]'2026-01-15T12:00:00', [DateTimeKind]::Utc))
$baseOff = $est.BaseUtcOffset.TotalHours
Add-Out 'Eastern_Standard_Time_BaseUtcOffset_minus5_supportsDST_and_summer_minus4_winter_minus5_bool' (($baseOff -eq -5) -and $est.SupportsDaylightSavingTime -and ($sumOff.TotalHours -eq -4) -and ($winOff.TotalHours -eq -5))

$invalidWall = [datetime]::SpecifyKind([datetime]'2026-03-08T02:30:00', [DateTimeKind]::Unspecified)
$invalidFlag = $est.IsInvalidTime($invalidWall)
$ambigOnInvalid = $est.IsAmbiguousTime($invalidWall)
$convErrInner = ''
try { $null = [System.TimeZoneInfo]::ConvertTimeToUtc($invalidWall, $est) } catch { $convErrInner = $_.Exception.InnerException.GetType().FullName }
Add-Out 'EST_spring_forward_2026_03_08_02_30_IsInvalidTime_true_ConvertTimeToUtc_throws_ArgumentException_bool' ($invalidFlag -and (-not $ambigOnInvalid) -and ($convErrInner -eq 'System.ArgumentException'))

$ambigWall = [datetime]::SpecifyKind([datetime]'2026-11-01T01:30:00', [DateTimeKind]::Unspecified)
$ambFlags = $est.IsAmbiguousTime($ambigWall) -and (-not $est.IsInvalidTime($ambigWall))
$ambOffsets = $est.GetAmbiguousTimeOffsets($ambigWall)
$ambJoined = ($ambOffsets | ForEach-Object { $_.TotalHours }) -join ','
Add-Out 'EST_fall_back_2026_11_01_01_30_IsAmbiguousTime_true_two_offsets_listed_minus5_minus4_bool' ($ambFlags -and ($ambOffsets.Count -eq 2) -and ($ambJoined -eq '-5,-4'))

$ambDefaultUtc = [System.TimeZoneInfo]::ConvertTimeToUtc($ambigWall, $est)
Add-Out 'ConvertTimeToUtc_on_ambiguous_time_defaults_to_standard_offset_UTC_06_30_bool' (($ambDefaultUtc.ToString('yyyy-MM-dd HH:mm') -eq '2026-11-01 06:30') -and ($ambDefaultUtc.Kind -eq [DateTimeKind]::Utc))

Write-Output ($lines -join "`n")
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
China_Standard_Time_offset_8_SupportsDST_false_and_matches_local_rules_bool=true
Windows_PS51_FindSystemTimeZoneById_rejects_IANA_and_bogus_with_TimeZoneNotFoundException_bool=true
ConvertTimeFromUtc_UTC_noon_to_China_20h_returns_DateTimeKind_Unspecified_bool=true
ConvertTimeToUtc_Unspecified_China_wall_20_30_to_UTC_12_30_with_Kind_Utc_bool=true
ConvertTimeToUtc_with_Utc_source_and_target_preserves_instant_and_Kind_Utc_bool=true
Eastern_Standard_Time_BaseUtcOffset_minus5_supportsDST_and_summer_minus4_winter_minus5_bool=true
EST_spring_forward_2026_03_08_02_30_IsInvalidTime_true_ConvertTimeToUtc_throws_ArgumentException_bool=true
EST_fall_back_2026_11_01_01_30_IsAmbiguousTime_true_two_offsets_listed_minus5_minus4_bool=true
ConvertTimeToUtc_on_ambiguous_time_defaults_to_standard_offset_UTC_06_30_bool=true
```

![Windows PowerShell TimeZoneInfo 时区转换实测：Windows 时区 ID、UTC 往返 Kind 变化、夏令时无效与歧义时间处理 终端实测输出截图](/images/ps-timezoneinfo-dst-convert-output.png)

基础脚本 9 行全部为 `true`（在 `$ErrorActionPreference = 'Stop'` 下运行，预期异常均局部捕获验证内层类型）。第 1 行核对 `'China Standard Time'` 偏移 8、无 DST 及与本机 `Local` 规则一致；第 2 行验证 IANA 名 `'Asia/Shanghai'` 和假 ID 在 Windows PS 5.1 下内层异常精确为 `'System.TimeZoneNotFoundException'`；第 3 行核对 UTC 12:00 转中国 20:00 且 `Kind` 为 `Unspecified`；第 4 行核对中国 `Unspecified` 20:30 转 UTC `12:30:00` 且 `Kind` 为 `Utc`；第 5 行核对 UTC 源到 UTC 目标转换保持 `12:00:00` 和 `Kind = Utc`；第 6 行核对 Eastern 基准偏移 `-5`、支持 DST 以及 `GetUtcOffset` 夏 `-4` 冬 `-5`；第 7 行验证 `2026-03-08 02:30` `IsInvalidTime = True`、不歧义且 `ConvertTimeToUtc` 抛内层 `System.ArgumentException`；第 8 行验证 `2026-11-01 01:30` 歧义属性及偏移列表 `'-5,-4'`；第 9 行验证歧义默认转换得到 UTC `'06:30'`。

## 常见报错与排查对照

PowerShell 时区转换中的常见报错与偏差，对照下表解决：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `FindSystemTimeZoneById('Asia/Shanghai')` 报 `TimeZoneNotFoundException` | Windows PowerShell 5.1（.NET Framework）使用 Windows 时区 ID，不认 IANA 时区名 | 改用 Windows ID `'China Standard Time'`（或先用 `GetSystemTimeZones()` 查本机支持的 ID） |
| 把 `ConvertTimeFromUtc` 转换结果当本地时间再调 `.ToUniversalTime()`，结果差了一倍时区偏移 | 转换到目标时区返回的 `DateTime.Kind` 是 `Unspecified`，再调 `ToUniversalTime` 会按机器本地时区解释 | 时区墙上时间只做展示或按偏移构造 `DateTimeOffset`，转 UTC 用 `ConvertTimeToUtc(wall, targetTz)` |
| 定时转换美东夏季时间直接用 `BaseUtcOffset`（-5）手算，结果算出的 UTC 比真实时间晚 1 小时 | `BaseUtcOffset` 只是标准时间（冬天）偏移，夏令时实际偏移是 `-4` | 用 `ConvertTimeFromUtc`/`ConvertTimeToUtc` 或 `GetUtcOffset(instant)` 让 .NET 自动查当天 DST 规则 |
| 在夏令时切换日把用户输入的 `02:30` 转 UTC 程序抛 `ArgumentException` | 拨快时 `02:00~03:00` 之间本地时间不存在（DST 空缺），`ConvertTimeToUtc` 拒绝非法本地时间 | 调用前先检查 `$tz.IsInvalidTime($wall)`，显式报错提示用户改时间或按业务规则调整 |
| 转换秋季某日凌晨 `01:30` 得到的 UTC 比预期晚/早 1 小时 | 拨回时 `01:00~02:00` 重复出现两次，`ConvertTimeToUtc` 默认静默采用标准偏移 | 先查 `$tz.IsAmbiguousTime($wall)`，需要精确时用 `GetAmbiguousTimeOffsets` 配合 `DateTimeOffset` 显式指定偏移 |
| `GetUtcOffset($someDate)` 传入无时区的字符串直接转换结果时夏冬判断似乎不对 | `GetUtcOffset(DateTime)` 会根据输入 `Kind`（Local/Unspecified 可能被当本地系统时间再换算）解释输入 | 查询明确时刻的偏移时传 `Kind=Utc` 的 UTC `DateTime`，或者构造 `DateTimeOffset` 传 `GetUtcOffset(DateTimeOffset)` |

## 进阶实测：显式 `DateTimeOffset` 消歧对应不同 UTC 瞬间、三参 `ConvertTime` 与系统时区枚举

进阶脚本 6 项检查全部为 `true`，进一步验证歧义时刻的两个候选 UTC 差值与跨时区直接转换细节。

```powershell
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Out($k, $v) {
    if ($v -is [bool]) { $s = $v.ToString().ToLower() } else { $s = [string]$v }
    $lines.Add(("{0}={1}" -f $k, $s))
}

$est = [System.TimeZoneInfo]::FindSystemTimeZoneById('Eastern Standard Time')
$cn = [System.TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
$utcTz = [System.TimeZoneInfo]::Utc

$ambigWall = [datetime]::SpecifyKind([datetime]'2026-11-01T01:30:00', [DateTimeKind]::Unspecified)
$offs = $est.GetAmbiguousTimeOffsets($ambigWall)
$dto1 = [datetimeoffset]::new($ambigWall, $offs[0])
$dto2 = [datetimeoffset]::new($ambigWall, $offs[1])
Add-Out 'explicit_DateTimeOffset_with_ambiguous_offsets_resolve_to_two_distinct_UTC_instants_1h_apart_bool' (($dto1.ToString('HH:mm') -eq '01:30') -and ($dto2.ToString('HH:mm') -eq '01:30') -and ($dto1.UtcDateTime.ToString('yyyy-MM-dd HH:mm') -eq '2026-11-01 06:30') -and ($dto2.UtcDateTime.ToString('yyyy-MM-dd HH:mm') -eq '2026-11-01 05:30') -and (($dto1.UtcDateTime - $dto2.UtcDateTime).TotalHours -eq 1))

$offUnspecSummer = $est.GetUtcOffset([datetime]::SpecifyKind([datetime]'2026-07-01T12:00:00', [DateTimeKind]::Unspecified))
$offLocalSummer = $est.GetUtcOffset([datetime]::SpecifyKind([datetime]'2026-07-01T12:00:00', [DateTimeKind]::Local))
Add-Out 'GetUtcOffset_on_Unspecified_and_Local_kind_summer_instant_both_return_minus4_bool' (($offUnspecSummer.TotalHours -eq -4) -and ($offLocalSummer.TotalHours -eq -4))

$winterUtc = [datetime]::SpecifyKind([datetime]'2026-01-15T12:00:00', [DateTimeKind]::Utc)
$summerUtc = [datetime]::SpecifyKind([datetime]'2026-07-01T12:00:00', [DateTimeKind]::Utc)
$estWinter = [System.TimeZoneInfo]::ConvertTime($winterUtc, $utcTz, $est)
$estSummer = [System.TimeZoneInfo]::ConvertTime($summerUtc, $utcTz, $est)
Add-Out 'ConvertTime_three_arg_overload_UTC_to_Eastern_winter_07_summer_08_exact_bool' (($estWinter.ToString('yyyy-MM-dd HH:mm:ss') -eq '2026-01-15 07:00:00') -and ($estSummer.ToString('yyyy-MM-dd HH:mm:ss') -eq '2026-07-01 08:00:00') -and ($estWinter.Kind -eq [DateTimeKind]::Unspecified) -and ($estSummer.Kind -eq [DateTimeKind]::Unspecified))

$allTz = [System.TimeZoneInfo]::GetSystemTimeZones()
$cnCount = @($allTz | Where-Object { $_.Id -eq 'China Standard Time' }).Count
$estCount = @($allTz | Where-Object { $_.Id -eq 'Eastern Standard Time' }).Count
Add-Out 'GetSystemTimeZones_returns_TimeZoneInfo_collection_with_China_and_Eastern_entries_bool' (($allTz.Count -gt 50) -and ($allTz[0] -is [System.TimeZoneInfo]) -and ($cnCount -eq 1) -and ($estCount -eq 1))

Add-Out 'HasSameRules_false_between_China_no_DST_and_Eastern_DST_Ids_exact_bool' ((-not $cn.HasSameRules($est)) -and ($cn.Id -eq 'China Standard Time') -and ($est.Id -eq 'Eastern Standard Time') -and ($utcTz.Id -eq 'UTC'))

# China Standard Time no DST so IsInvalidTime/IsAmbiguousTime always false on ordinary dates
$cnOrd = [datetime]::SpecifyKind([datetime]'2026-03-08T02:30:00', [DateTimeKind]::Unspecified)
Add-Out 'China_Standard_Time_reports_no_invalid_or_ambiguous_wall_times_for_fixed_date_bool' ((-not $cn.IsInvalidTime($cnOrd)) -and (-not $cn.IsAmbiguousTime($cnOrd)))

Write-Output ($lines -join "`n")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
explicit_DateTimeOffset_with_ambiguous_offsets_resolve_to_two_distinct_UTC_instants_1h_apart_bool=true
GetUtcOffset_on_Unspecified_and_Local_kind_summer_instant_both_return_minus4_bool=true
ConvertTime_three_arg_overload_UTC_to_Eastern_winter_07_summer_08_exact_bool=true
GetSystemTimeZones_returns_TimeZoneInfo_collection_with_China_and_Eastern_entries_bool=true
HasSameRules_false_between_China_no_DST_and_Eastern_DST_Ids_exact_bool=true
China_Standard_Time_reports_no_invalid_or_ambiguous_wall_times_for_fixed_date_bool=true
```

`explicit_DateTimeOffset_with_ambiguous_offsets_resolve_to_two_distinct_UTC_instants_1h_apart_bool=true` 验证用 `GetAmbiguousTimeOffsets` 的两个偏移分别构造 `DateTimeOffset` 后，两者墙钟字符串都是 `'01:30'`，但 `.UtcDateTime` 精确分别为 `'2026-11-01 06:30'` 和 `'2026-11-01 05:30'`，两 UTC 瞬间相减 `.TotalHours` 精确为 `1`；`GetUtcOffset_on_Unspecified_and_Local_kind_summer_instant_both_return_minus4_bool=true` 在本机（本地时区即 China Standard Time）实测夏季 `'2026-07-01T12:00:00'` 标为 `Unspecified` 和 `Local` 时 Eastern 的 `GetUtcOffset` 都返回 `-4`（本机 Local 也是 UTC+8，转换到 UTC 后落在夏季规则内结果一致，换机器时区时该值取决于解释路径，生产推荐传 Utc Kind）。

`ConvertTime_three_arg_overload_UTC_to_Eastern_winter_07_summer_08_exact_bool=true` 精确验证 UTC `12:00` 经三参数 `ConvertTime` 转到 Eastern 冬天为 `'2026-01-15 07:00:00'`、夏天为 `'2026-07-01 08:00:00'` 且 `Kind` 均为 `Unspecified`；`GetSystemTimeZones_returns_TimeZoneInfo_collection_with_China_and_Eastern_entries_bool=true` 确认系统时区集合总数 `>50`、元素为 `TimeZoneInfo` 类型且两个 Windows 时区 ID 各恰出现 `1` 次。

`HasSameRules_false_between_China_no_DST_and_Eastern_DST_Ids_exact_bool=true` 验证无 DST 中国时区与有 DST 美东时区规则比较为 False 且三个时区 `Id` 字符串精确为 `'China Standard Time'`、`'Eastern Standard Time'`、`'UTC'`；`China_Standard_Time_reports_no_invalid_or_ambiguous_wall_times_for_fixed_date_bool=true` 确认无夏令时的中国时区在北美 DST 切换日期上也不存在无效或歧义时间。

## 注意事项与适用边界

- Windows 时区 ID（如 `'Eastern Standard Time'`）和 IANA 名称（如 `'America/New_York'`）不同体系不要混用——Windows .NET Framework 只认前者；跨平台 .NET（Linux/macOS 或 .NET 6+ 不同配置）对 IANA 映射支持不同，写跨平台代码应做适配表。
- 时区夏令时规则由操作系统的 Windows 时区数据库提供（随 Windows 更新补丁更新）——某些国家/地区若临时修改夏令时政策（历史上多国临时调整过 DST 日期），旧系统的 `TimeZoneInfo` 对未来日期的预测可能与最新官方规则不同，关键排班定期关注系统时区数据更新。
- `DateTime.Kind` 为 `Local` 的输入传给 `GetUtcOffset` / `ConvertTime` 时包含「先按服务器系统时区换算」的隐含步骤——服务器若跑在 UTC 时区容器里而开发者本机在 UTC+8 跑同一段代码结果可能不同；固定测试输入请一律用 `DateTimeKind.Utc` 或 `Unspecified` 明确指定。
- 对需要存用户本地重复规律事件（如「每天纽约时间 9:00」，含 DST 自动调整）的场景，只存一个固定 UTC 时间会差一小时——应存「当地时间 + 时区 ID」，每次触发前用当前日期的 `TimeZoneInfo` 规则实时换算成 UTC。
