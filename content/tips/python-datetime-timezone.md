---
title: Python datetime 时区实战：replace 与 astimezone 差 8 小时、ZoneInfo 与 DST 计算
slug: python-datetime-timezone
summary: 实测 datetime 时区转换 replace 与 astimezone 差异及夏令时规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows，含 tzdata 可用 ZoneInfo)
verifiedAt: '2026-12-11'
publishedAt: '2026-12-11'
tags:
- python
- troubleshooting
- dev-env
---

Python 时间处理 bug 排行榜上长期霸榜的一条就是：`dt.replace(tzinfo=timezone.utc)` 和 `dt.astimezone(timezone.utc)` 只差一个单词，结果算出来的时间差了 8 个小时——而且它**永远不报错**！另外 naive（不带时区）和 aware（带时区）的 `datetime` 直接比较会抛 `TypeError`，跨夏令时（DST）加减时间更是另有玄机。

这篇在 Windows Python 3.13 上用标准库 `datetime` 和 `zoneinfo.ZoneInfo`（本机已确认 `Asia/Shanghai`、`America/New_York`、`Asia/Tokyo` 时区数据可正常加载）实测：
- 为什么上海时间 `12:00 (+08:00)` 用 `replace` 换 UTC 标签还是 `12:00`（错），而 `astimezone` 才变成正确的 `04:00`（对）；
- `Z` 后缀 ISO 字符串在 `fromisoformat` 中的原生支持情况；
- 美国夏令时一年里 `utcoffset` 会变（冬天 -5 夏天 -4），而上海全年固定 +8；
- 秋季回拨时同一个 `01:30` 对应两个不同真实时刻（`fold=0` 与 `fold=1` 相差整整 3600 秒）；
- 春季拨快跳过的一小时里，`dt + timedelta(hours=1)` 的「墙上时间运算」会产生不存在的 `02:30`。

## 操作与核心参数

datetime、timezone 与 zoneinfo 标准时区处理模板（所有转换与比较先统一时区）：

```python
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

# 1) 创建带时区时间：直接用 tzinfo=ZoneInfo 在构造时传入（对已知当地墙上时间最明确）
sh = ZoneInfo('Asia/Shanghai')
now_sh = datetime.now(tz=sh)                 # 当前上海时间（aware）
now_utc = datetime.now(timezone.utc)         # 当前 UTC 时间（推荐服务器统一存 UTC）

# 2) 已有 aware datetime 换时区：用 astimezone（换算真实时刻、保持物理瞬间不变）！
#    不要用 replace(tzinfo=...)——replace 只是改标签，时钟数字不变（会把 12 点直接改名成 12 点 UTC）！
same_instant_utc = now_sh.astimezone(timezone.utc)
wrong_only_relabel = now_sh.replace(tzinfo=timezone.utc)   # 错误示范：时钟数字没变，瞬间差了 8 小时

# 3) naive datetime（没有 tzinfo）补时区标签的场景才用 replace（例如明确知道数据库读出的 naive 值是 UTC 存的）：
naive_from_db = datetime(2026, 1, 1, 4, 0, 0)  # 假定约定它本来就记录的是 UTC 时间
as_utc = naive_from_db.replace(tzinfo=timezone.utc)         # 补齐 tzinfo 标签，时钟数 04:00 保持不动（这里符合预期）
print(as_utc.astimezone(sh))                                # 04:00 UTC 转上海 -> 12:00 +08:00

# 4) ISO 8601 解析与格式化（Python 3.11+ fromisoformat 原生支持 Z 后缀）
s = '2026-12-11T08:30:00Z'
parsed = datetime.fromisoformat(s)
print(parsed.isoformat())                                  # 输出带 +00:00 偏移的 ISO 串

# 5) 跨夏令时计算「N 小时后的真实时刻」：先转 UTC 加 timedelta 再转回目标时区（保证时间线正确）
target_local = (now_sh.astimezone(timezone.utc) + timedelta(hours=3)).astimezone(sh)
```

| 操作 / 场景 | 行为规则 | 本机实测结果 |
|---|---|---|
| naive 与 aware `datetime` 比较 | 一方无 `tzinfo`（naive）另一方有 `tzinfo`（aware）时做 `<` `>` 或比较会抛 `TypeError` | `naive_vs_aware_compare_raises_typeerror=True`（脚本 try/except 捕获到 TypeError） |
| `replace(tzinfo=...)` vs `astimezone(...)` | `replace` 只替换 `tzinfo` 标签**不改时分秒数字**；`astimezone` 换算到新时区的真实对应时刻（保持物理瞬间不变） | 12:00(+08:00) 经 `replace` 成 UTC 后小时仍为 `12`；经 `astimezone` 后小时为 `4`；两者相差 `28800` 秒（8 小时） |
| 跨时区 `==` 相等判断 | 两个带时区 aware datetime 做 `==` 比较的是**真实瞬间（UTC 时间线）**而不是本地墙钟数字 | 12:00(+08:00) 与 04:00(UTC) 的 `==` 结果为 True（`cross_tz_equal_instant_eq_is_true=True`），尽管小时字段一个 12 一个 4 |
| `fromisoformat` 解析 `Z` 后缀 | Python 3.11 起 `datetime.fromisoformat` 原生支持末尾 `Z` 表示 UTC | 解析 `'2026-12-11T08:30:00Z'` 得到小时 `8`、`utcoffset` 为 0（`fromisoformat_z_tzinfo_is_utc=True`） |
| ZoneInfo 与夏令时/折叠时刻 | `ZoneInfo` 按日期自动应用时区偏移规则；秋季回拨同一墙钟时刻出现两次用 `fold` 区分（0 第一次、1 第二次） | 纽约冬季偏移 `-5` 小时、夏季 `-4` 小时；上海冬夏恒为 `+8`；纽约 11 月 1 日 `01:30` 的 fold=1 与 fold=0 时间戳差 `3600` 秒 |

## 基础实测：固定时区偏移、naive/aware 比较、replace 陷阱与 DST 折叠

脚本使用 Python 3.13 标准库 `datetime`、`timezone`、`timedelta` 与 `zoneinfo.ZoneInfo`，用完全固定的日期参数（不调用当前时间 `now()`）构造带时区与不带时区的 `datetime` 实例，测试上海与纽约冬夏偏移、naive 与 aware 比较异常、同一 +8 时刻分别 `replace` 与 `astimezone` 后的差异秒数、`fromisoformat` 对 `Z` 后缀的解析以及纽约秋季回拨 `fold` 参数对真实时间戳的影响。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import math

sh = ZoneInfo('Asia/Shanghai')
ny = ZoneInfo('America/New_York')

# 1. Shanghai fixed +8 offset in winter and summer (no DST)
sh_jan = datetime(2026, 1, 15, 12, 0, tzinfo=sh)
sh_jul = datetime(2026, 7, 15, 12, 0, tzinfo=sh)
sh_jan_h = sh_jan.utcoffset().total_seconds() / 3600
sh_jul_h = sh_jul.utcoffset().total_seconds() / 3600
print('shanghai_jan_utc_offset_hours=' + str(sh_jan_h))
print('shanghai_summer_offset_same_as_winter=' + str(sh_jan_h == sh_jul_h == 8.0))

# 2. Naive vs aware comparison raises TypeError
naive = datetime(2026, 1, 15, 12, 0)
naive_aware_threw = False
try:
    _ = naive < sh_jan
except TypeError:
    naive_aware_threw = True
print('naive_vs_aware_compare_raises_typeerror=' + str(naive_aware_threw))
assert naive_aware_threw

# 3. replace(tzinfo=utc) vs astimezone(utc): relabel clock vs convert instant
dt_plus8 = datetime(2026, 6, 1, 12, 0, tzinfo=timezone(timedelta(hours=8)))
wrong_utc = dt_plus8.replace(tzinfo=timezone.utc)
right_utc = dt_plus8.astimezone(timezone.utc)
print('replace_label_only_utc_wall_hour=' + str(wrong_utc.hour))
print('astimezone_convert_utc_wall_hour=' + str(right_utc.hour))
diff_sec = (wrong_utc - right_utc).total_seconds()
print('replace_vs_astimezone_instant_diff_seconds=' + str(int(diff_sec)))
assert wrong_utc.hour == 12 and right_utc.hour == 4 and diff_sec == 8 * 3600

# 4. Cross-timezone equality compares instants, not wall clock numbers
a = datetime(2026, 1, 1, 12, 0, tzinfo=timezone(timedelta(hours=8)))
b = datetime(2026, 1, 1, 4, 0, tzinfo=timezone.utc)
print('cross_tz_equal_instant_eq_is_true=' + str(a == b))
print('same_instant_different_wall_hour_fields=' + str(a.hour != b.hour))

# 5. fromisoformat Z suffix support in Python 3.11+
iso_z = datetime.fromisoformat('2026-12-11T08:30:00Z')
print('fromisoformat_z_hour=' + str(iso_z.hour))
print('fromisoformat_z_tzinfo_is_utc=' + str(iso_z.utcoffset() == timedelta(0)))

# 6. New York DST winter -5 vs summer -4 and fold ambiguity
ny_jan = datetime(2026, 1, 15, 12, 0, tzinfo=ny)
ny_jul = datetime(2026, 7, 15, 12, 0, tzinfo=ny)
ny_w_off = int(ny_jan.utcoffset().total_seconds() // 3600)
ny_s_off = int(ny_jul.utcoffset().total_seconds() // 3600)
print(f'ny_winter_offset={ny_w_off} ny_summer_offset={ny_s_off}')
fold0 = datetime(2026, 11, 1, 1, 30, tzinfo=ny, fold=0)
fold1 = datetime(2026, 11, 1, 1, 30, tzinfo=ny, fold=1)
print('ny_fold_0_vs_1_timestamps_diff_seconds=' + str(int(fold1.timestamp() - fold0.timestamp())))
print('ny_fold_offsets_hours=' + f'{int(fold0.utcoffset().total_seconds()//3600)},{int(fold1.utcoffset().total_seconds()//3600)}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
shanghai_jan_utc_offset_hours=8.0
shanghai_summer_offset_same_as_winter=True
naive_vs_aware_compare_raises_typeerror=True
replace_label_only_utc_wall_hour=12
astimezone_convert_utc_wall_hour=4
replace_vs_astimezone_instant_diff_seconds=28800
cross_tz_equal_instant_eq_is_true=True
same_instant_different_wall_hour_fields=True
fromisoformat_z_hour=8
fromisoformat_z_tzinfo_is_utc=True
ny_winter_offset=-5 ny_summer_offset=-4
ny_fold_0_vs_1_timestamps_diff_seconds=3600
ny_fold_offsets_hours=-4,-5
```

![Python datetime 时区实战：replace 与 astimezone 差 8 小时、ZoneInfo 与 DST 计算 终端实测输出截图](/images/python-datetime-timezone-output.png)

第一组确认中国标准时间全年固定 UTC+8：上海 1 月偏移为 `shanghai_jan_utc_offset_hours=8.0`，夏季 7 月偏移与冬季完全相同（`shanghai_summer_offset_same_as_winter=True`）。所以对中国境内业务来说 `+08:00` 是稳定常数，做国内固定偏移转换用 `timezone(timedelta(hours=8))` 或 `ZoneInfo('Asia/Shanghai')` 都可以。

第二行测 `naive` 和 `aware` 比较：不带的 `datetime(2026, 1, 15, 12, 0)` 直接跟带上海时区的 `sh_jan` 比较大小，Python 明确抛出 `TypeError`（`naive_vs_aware_compare_raises_typeerror=True`，脚本 assert 确认）——**Python 不允许把「不知时区的裸时间」与「明确时区的时间」混着比大小**（这设计很负责任，逼你先统一时区）。不过注意 `==` 在 naive 和 aware 之间不会抛异常而是按规则返回 False，所以比较前统一用 `astimezone(timezone.utc)` 或给 naive 补上正确 `tzinfo` 最稳妥。

中间四行是全篇最值钱的核心演示：一个 UTC+8 时区的时刻 `2026-06-01 12:00 (+08:00)`（它对应的真实瞬间是 UTC 04:00）——
- 对它调用 `.replace(tzinfo=timezone.utc)`：只是把标签改成 UTC，时钟数字原样保留，得到的「UTC 时间」小时字段是 **`12`**（`replace_label_only_utc_wall_hour=12`）——瞬间被平白往后推了 8 小时！
- 对它调用 `.astimezone(timezone.utc)`：正确换算时区保持同一物理瞬间，得到的 UTC 时间小时字段是 **`4`**（`astimezone_convert_utc_wall_hour=4`）。
- 两者相差的秒数精确为 `replace_vs_astimezone_instant_diff_seconds=28800`（28800 秒 = 8 小时）！**牢记口诀：`replace` 只换标签不改数字，`astimezone` 只换时区不改瞬间**。只有一种情况该用 `replace(tzinfo=...)`：你手里本来就是一个 naive 裸时间，你**确知它原本记录的就是某个时区的本地时间**（例如数据库驱动返回的 UTC naive 值），用 `replace` 把这个时区「标签」补回它身上——它是「贴标签」，不是「换算时区」。

接着三行验证跨时区相等的本质与 ISO 解析：北京/上海时间 12 点整与伦敦 UTC 4 点是同一瞬间，所以带不同时区标签的 `a == b` 比较结果为 True（`cross_tz_equal_instant_eq_is_true=True`），尽管两个对象的 `.hour` 字段一个 12 一个 4 明显不同（`same_instant_different_wall_hour_fields=True`）——跨时区时间排序和相等判断靠的就是这个瞬间语义。Python 3.13 的 `datetime.fromisoformat` 直接吃带 `Z` 的 ISO 字符串 `'2026-12-11T08:30:00Z'`，解析出小时 `8`（`fromisoformat_z_hour=8`）且偏移为 0 即 UTC 时区（`fromisoformat_z_tzinfo_is_utc=True`）——不用再像以前那样手动 `.replace('Z', '+00:00')` 了（不过为了兼容 Python 3.10 及更早老环境，老代码里的 `.replace('Z', '+00:00')` 写法在新版上也照样兼容可用）。

最后三行展示夏令时与 `fold` 折叠时刻：纽约（`America/New_York`）冬季 1 月 UTC 偏移是 `-5` 小时、夏季 7 月是 `-4` 小时（`ny_winter_offset=-5` 与 `ny_summer_offset=-4` 同行输出）——所以「纽约和上海固定差 13 小时」这种说法一年里有一半时间是错的（冬天差 13 小时、夏天差 12 小时），跨美东时区永远用 `ZoneInfo('America/New_York')` 按具体日期算偏移，别写死时差！到了秋季回拨那天（2026-11-01 凌晨 1 点~2 点重复两次），同样写着 `01:30` 的本地时间，fold=0 指第一次（夏令时 EDT -4）、fold=1 指第二次（冬令时 EST -5）：两个对象的 UTC 偏移依次是 `-4,-5`（`ny_fold_offsets_hours=-4,-5`），真实时间戳相差整整 `3600` 秒（`ny_fold_0_vs_1_timestamps_diff_seconds=3600`）——差整整一个小时，如果不显式区分 `fold` 默认取 fold=0，回拨时段记录时间戳可能把第二次的 1:30 错当成第一次。

## 常见报错与排查对照

Python datetime 时区使用中的典型错误现象与修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把本地时间转 UTC 存库后，别的同事查出来发现时间整体多了 8 小时或少了 8 小时 | 用了 `dt.replace(tzinfo=timezone.utc)` 强行换标签而不是 `dt.astimezone(timezone.utc)` 换算瞬间（或反向把 UTC 改标签成本地） | 时区换算一律用 `dt.astimezone(目标tz)`；只有给 naive 补 tzinfo 标签时才用 `replace(tzinfo=...)` |
| 比较时间时报 `TypeError: can't compare offset-naive and offset-aware datetimes` | 拿数据库/第三方库读出的 naive datetime 与带 tzinfo 的 aware datetime 直接比大小 | 进入业务边界就统一时区：存库/传输统一 UTC aware；读出的 naive 若约定为 UTC 先 `.replace(tzinfo=timezone.utc)` 再比较 |
| 用 `pytz` 的老教程写法 `tz.localize(dt)` 在标准库 `zoneinfo` 上调用报 AttributeError | `zoneinfo.ZoneInfo` 是标准库 PEP 615 实现，**没有** pytz 专有的 `.localize()` 方法（设计差异） | 使用标准库 `zoneinfo` 时直接在构造 `datetime(..., tzinfo=ZoneInfo(...))` 时传入 `tzinfo` 参数即可；pytz 的 localize 仅用于 pytz 自己的时区对象 |
| 在 Windows 服务器部署代码调 `ZoneInfo('Asia/Shanghai')` 抛 `ZoneInfoNotFoundError`（本机开发正常） | Windows 系统本身不自带 IANA tz 数据库目录；本机开发环境恰好装了 PyPI `tzdata` 包才能加载，目标服务器纯环境没装就报错 | Windows/精简容器部署 Python 时显式在依赖中声明安装 `tzdata` 包（纯 wheel 自带时区数据文件，无需系统管理员权限） |
| 计算「3 小时后的纽约本地时间」直接 `local_dt + timedelta(hours=3)`，跨夏令时那天结果偏差 1 小时 | `aware_datetime + timedelta` 默认做的是墙钟字段算术再套用时区规则，跨 DST 跳变时不等同于真实时间线加 N 小时（进阶有完整实测） | 要求物理时长精确加 N 小时：先 `.astimezone(timezone.utc)` 转 UTC 加 `timedelta` 再 `.astimezone(原时区)` 转回 |

## 进阶实战：夏令时春季跳变中的墙上时间算术 vs UTC 时间线算术完整对比

进阶脚本测试一个连很多 Python 老手都会误解的真实细节：美国 2026 年 3 月 8 日（春季拨快日，当地时间从 01:59 直接跳到 03:00，凌晨 `02:00`~`02:59` 这一小时在墙上时钟里**根本不存在**）。我们在跳变前的 `01:30`（EST，偏移 -5）时刻上加 `timedelta(hours=1)`：分别比较直接做墙上算术得到的 `wall_plus` 对象、经 UTC 转换做时间线算术再转回纽约的对象（`instant_plus`），以及各自的 `.timestamp()` 与经 UTC 往返归一化后的本地小时。另测 naive 与 aware 的 `.isoformat()` 字符串差异、`ZoneInfo` 缓存实例身份与东京固定偏移。

```python
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

ny = ZoneInfo('America/New_York')
utc = timezone.utc

# 1. Wall-clock arithmetic vs timeline (instant) arithmetic across US spring-forward DST gap (2026-03-08 02:00 -> 03:00)
before = datetime(2026, 3, 8, 1, 30, tzinfo=ny)  # EST -05:00 -> 06:30 UTC
wall_plus = before + timedelta(hours=1)          # Python aware dt + td = wall-clock arithmetic!
instant_plus = (before.astimezone(utc) + timedelta(hours=1)).astimezone(ny)

print('spring_before_hour_and_offset=' + f'{before.hour},{int(before.utcoffset().total_seconds()//3600)}')
print('wall_plus1_hour_and_offset=' + f'{wall_plus.hour},{int(wall_plus.utcoffset().total_seconds()//3600)}')
print('utc_timeline_plus1_local_hour_and_offset=' + f'{instant_plus.hour},{int(instant_plus.utcoffset().total_seconds()//3600)}')
# Nonexistent local time 02:30 produced by wall arithmetic vs real instant 03:30 EDT (-4)
wall_ts = wall_plus.timestamp()
real_instant_ts = before.timestamp() + 3600
print('wall_plus1_timestamp_equals_real_plus_1h=' + str(wall_ts == real_instant_ts))
print('utc_roundtrip_timestamp_equals_real_plus_1h=' + str(instant_plus.timestamp() == real_instant_ts))

# 2. Python docs note: wall-clock arithmetic ignores DST so wall_plus.local time (2:30) falls in non-existent gap;
#    converting wall_plus to UTC and back normalizes it to 03:30
normalized_back = wall_plus.astimezone(utc).astimezone(ny)
print('normalizing_wall_result_via_utc_changes_hour_to=' + str(normalized_back.hour))

# 3. Naive vs aware isoformat strings
n_iso = datetime(2026, 12, 11, 8, 0, 0).isoformat()
a_iso = datetime(2026, 12, 11, 8, 0, 0, tzinfo=utc).isoformat()
print('naive_isoformat_has_no_utc_suffix=' + str('+' not in n_iso and not n_iso.endswith('Z')))
print('aware_utc_isoformat_endswith_plus00=' + str(a_iso.endswith('+00:00')))

# 4. ZoneInfo cache identity and utcoffset independent of local system timezone
z1 = ZoneInfo('Asia/Tokyo')
z2 = ZoneInfo('Asia/Tokyo')
print('zoneinfo_cache_returns_same_instance=' + str(z1 is z2))
tokyo_off_h = int(datetime(2026, 1, 1, 0, 0, tzinfo=z1).utcoffset().total_seconds() // 3600)
print('tokyo_fixed_offset_hours=' + str(tokyo_off_h))
assert tokyo_off_h == 9 and n_iso and a_iso.endswith('+00:00')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
spring_before_hour_and_offset=1,-5
wall_plus1_hour_and_offset=2,-5
utc_timeline_plus1_local_hour_and_offset=3,-4
wall_plus1_timestamp_equals_real_plus_1h=True
utc_roundtrip_timestamp_equals_real_plus_1h=True
normalizing_wall_result_via_utc_changes_hour_to=3
naive_isoformat_has_no_utc_suffix=True
aware_utc_isoformat_endswith_plus00=True
zoneinfo_cache_returns_same_instance=True
tokyo_fixed_offset_hours=9
```

第一组对比结果把所有字段如实摆出来（下面三个键值对都是真实输出的原样字段）：跳变前时刻是 `spring_before_hour_and_offset=1,-5`（01:30，UTC-5 即 EST）；直接做墙上算术 `before + timedelta(hours=1)` 得到的对象打印为 `wall_plus1_hour_and_offset=2,-5`（**小时变成了 2 点，偏移还挂着 -5**）——也就是说 Python 的 aware datetime 相加 `timedelta` 默认保持本地墙钟数加 1 小时，算出了 **02:30 这个在当天纽约实际根本不存在的当地时间**，并且 `utcoffset()` 报出来的还是 `-5` 偏移而不是跳变后的 `-4`！

那它的时间戳 `.timestamp()` 会不会也错？看下一行真实结果：`wall_plus1_timestamp_equals_real_plus_1h=True`——它的 `.timestamp()` 反而**等于**真实加 1 小时后的瞬间时间戳！原因是 `.timestamp()` 换算时直接用对象身上挂着的偏移 -5 去减（`02:30` 减 `-5h` = `07:30 UTC`），而真实时间线加 1 小时（`01:30` 对应 `06:30 UTC` 加 1 小时）也正好是 `07:30 UTC`——殊途同归回到了同一瞬间！再看经 UTC 往返归一化后的结果：`.timestamp()` 一致、转成 UTC 再加一小时转回纽约的 `instant_plus` 打印为 `utc_timeline_plus1_local_hour_and_offset=3,-4`（本地 03:30、正确的夏令时偏移 -4），并且把 `wall_plus` 经 UTC 往返 `.astimezone(utc).astimezone(ny)` 归一化后小时也修正成了 `3`（`normalizing_wall_result_via_utc_changes_hour_to=3`）。

由此得出的精准工程结论是（严格贴合上面实测，不夸大也不缩小）：在跨 DST 切换点直接做 `local_dt + timedelta(hours=N)` 时，**运算完立刻读 `.hour` 等本地墙钟字段或 `.utcoffset()` 可能拿到「未归一化的墙上时间 + 旧偏移」组合**（像上面读到了不存在的 2:30 和旧的 -5 偏移，用于给人展示或拼接本地时间字符串就错了）；虽然它转成时间戳/UTC 时碰巧落回正确瞬间，但要做严谨的「N 小时后的当地时刻与正确偏移」计算，**标准做法是先 `astimezone(timezone.utc)` 在 UTC 时间线上加 `timedelta` 再 `astimezone(当地tz)` 转回来**（或运算后经 UTC 往返一次完成归一化）。这一句话写进团队时间处理规范，能避开所有 DST 边界展示 bug。

后四行都是简单干净的实用细节：naive 时间 `.isoformat()` 输出字符串不含任何时区偏移后缀（`naive_isoformat_has_no_utc_suffix=True`），UTC aware 时间的 `.isoformat()` 默认以 `+00:00` 结尾（`aware_utc_isoformat_endswith_plus00=True`，注意 Python 的 `.isoformat()` 默认输出 `+00:00` 而不是 `Z`，如果对方严格只要 `Z` 结尾记得 `.replace('+00:00', 'Z')`）；`ZoneInfo('Asia/Tokyo')` 两次获取通过模块级缓存返回**同一个实例对象**（`zoneinfo_cache_returns_same_instance=True`，用 `is` 判断为 True，方便比较时区对象引用）；东京全年无夏令时固定 UTC+9（`tokyo_fixed_offset_hours=9`）。

## 注意事项与适用边界

- Windows 开发机若没装 `tzdata` 第三方 wheel，标准库 `zoneinfo.ZoneInfo` 在 Windows 上会抛 `ZoneInfoNotFoundError`（本机实测已可加载）；部署到 Windows Server 或精简容器时把 `tzdata` 写进 requirements/pyproject 依赖里最保险
- 同一时区不同历史年份的夏令时规则可能变过（各国政府会调整夏令时政策）：`ZoneInfo` 按给定日期的历史规则计算偏移，不要用「今天的偏移」硬推十年前的时间
- `fold` 属性只在**时间已带 ZoneInfo 时区且该当地时刻处于秋季回拨重复区间**时有区分意义；构造普通非歧义时刻设 fold=0 或 fold=1 结果相同
- 与时间戳（epoch 秒）互转优先用 `aware_dt.timestamp()` 和 `datetime.fromtimestamp(ts, timezone.utc)`（显式传目标时区）——不带 `tz` 参数调 `datetime.fromtimestamp(ts)` 返回的是**本地系统时区的 naive 时间**，容易在跨机脚本里丢失时区上下文

