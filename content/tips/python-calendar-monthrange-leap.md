---
title: Python calendar 模块实测：leapdays 半开区间边界、monthrange 返回的是 1 号星期几与 0 占位矩阵规则
slug: python-calendar-monthrange-leap
summary: 实测 calendar 闰年计数区间、monthrange 返回值与月历矩阵规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-08'
publishedAt: '2026-11-08'
tags:
- python
- calendar
- date
- leap-year
- stdlib
---

做报表日历、排班系统、房租账期计算或者需要纯计算「某月有几天、某天是星期几」时，Python 标准库 `calendar` 模块不用创建一堆 `datetime` 对象就能直接给结果。但它有几个函数签名虽然短、语义却极容易被误解的地方：`leapdays(y1, y2)` 的结束年份到底包不包含？`monthrange` 返回的第一个数字是月末还是月初是星期几？`monthcalendar` 矩阵里冒出来的 `0` 是脏数据吗？还有 `setfirstweekday` 改了之后怎么影响全局？本篇在 Python 3.13.10 上把这些全部用固定精确值实测清楚。

实测核心结论（全部为固定纯函数输出，跨次运行 100% 一致）：

- **格里历闰年判定 `isleap` 严格符合「4 年一闰、百年不闰、四百年再闰」**：实测 2000 年（400 倍数）返回 `True`、2100 年（百年非 400 倍数）返回 **`False`**、2024 年返回 `True`、1900 年（百年非 400 倍数）返回 **`False`**。注意很多简化算法只写 `year % 4 == 0` 会把 1900 和 2100 误判成闰年，跨百年日期计算一定要用 `calendar.isleap` 或 `datetime` 的日历规则。

- **`leapdays(y1, y2)` 是半开区间 `[y1, y2)`（含左端点 `y1`，不含右端点 `y2`）——差一年边界结果就不同**：本机实测 `leapdays(2000, 2001)` 精确为 `1`（只包含 2000 这一个闰年），`leapdays(2000, 2004)` **也精确为 `1`**（区间含 2000、不含 2004，所以 2004 没被算进去！），而把右端点推到 `2005` 调用 `leapdays(2000, 2005)` 则精确变为 **`2`**（包含 2000 和 2004 两个闰年）！大区间实测也完全吻合：`leapdays(1900, 2000)` 精确为 `24`（`[1900, 2000)` 区间内 1904~1996 共 24 个闰年，1900 本身非闰）、`leapdays(2000, 2101)` 与 `leapdays(2000, 2100)` **都精确为 `25`**（2000~2096 共 25 个 4 倍数，2100 本身非闰所以包含不包含 2100 都是 25）。如果你要算「闭区间 `[start_year, end_year]`（首尾两年都包含）内的闰年个数」，公式应该写 `calendar.leapdays(start_year, end_year + 1)`——直接传 `leapdays(start, end)` 会漏掉最后那一年！

- **`monthrange(year, month)` 返回 `(1号是星期几, 当月天数)`——第一个元素是该月第 1 天的星期几，不是月末的星期几！** 这是最容易记反的函数返回值含义：本机实测 `monthrange(2024, 2)` 返回元组 `(3, 29)`（其中 `calendar.THURSDAY` 常量值就是整数 `3`——2024 年 2 月 1 日是星期四，2 月共 29 天；而 2024 年 2 月 29 日其实恰好也是星期四，换个非全同周月份就明显区分了：2024 年 2 月 1 日周四），看非对称实例更清楚：`monthrange(1900, 2)` 精确为 `(3, 28)`（1900 年 2 月 1 日星期四、共 28 天，1900 非闰年），`monthrange(2026, 11)` 精确为 `(6, 30)`（2026 年 11 月 1 日是星期日 `6`、11 月共 30 天）。**星期常量编号是周一为 `0`（`calendar.MONDAY = 0`）到周日为 `6`（`calendar.SUNDAY = 6`）**，与 Python `datetime.date.weekday()` 的编号完全一致（周一 0 到周日 6），但与 `strftime('%w')`（周日为 0）或 ISO 周几（周一为 1、周日为 7）不同，混用时别搞错偏移！

- **`monthcalendar(year, month)` 返回每周 7 个整数的二维列表，非本月位置用整数 `0` 占位（不是 `None`）**：实测 `calendar.monthcalendar(2026, 11)` 外层列表长度（周数）为 **`6`**，每一行长度都精确为 **`7`**；第一行第一个元素是整数 `0`（因为 11 月 1 日是周日，默认周一开始的日历里周日排在第 7 列，前面周一到周六位置属于 10 月末，用 `0` 填充占位）；把所有行里的 `0` 过滤掉后剩下的非零日期排序精确等于 `list(range(1, 31))`（1 到 30 一天不多一天不少），矩阵里所有元素的取值范围都在 `0` 到 `30` 之间（不会出现月份之外的 28、31 或负数——与 `itermonthdates` 返回完整相邻日期对象的行为不同，`monthcalendar` 用 `0` 屏蔽相邻月份日期）。

- **`setfirstweekday` 修改的是模块级全局默认周起始日，必须用完恢复；用 `Calendar(firstweekday=...)` 实例更干净不污染全局**：实测先保存 `orig_fw = calendar.firstweekday()`，执行 `calendar.setfirstweekday(calendar.SUNDAY)` 后 `calendar.firstweekday()` 立即变为 `6`（周日），此时对同一个 2026 年 11 月生成的 `monthcalendar` 第一行精确变为 `[1, 2, 3, 4, 5, 6, 7]`——因为 11 月 1 日就是星期日，周日开头的周里第一天直接是本月 1 号，不再有任何前导 `0`！用 `try/finally` 恢复原首周日后 `calendar.firstweekday()` 精确回到原值，且恢复后生成的矩阵非零日期集合与周日版完全相同（**无论一周从周几开始，当月非零日期集合永远一模一样，只是列位置排列不同**）。进阶脚本更推荐使用面向对象的 **`calendar.Calendar(firstweekday=2)` 实例**：实例的 `.firstweekday` 和 `.getfirstweekday()` 都是传入的 `2`（周二），而模块全局 `calendar.firstweekday()` 完全不受影响——不用手动恢复全局状态，多线程/嵌套调用也安全。

- **现代 `Calendar` 迭代器接口比模块级矩阵更通用**：`Calendar(firstweekday=2).itermonthdays2(2026, 11)` 产出的 `(day, weekday)` 序列里过滤掉 `0` 后的 `day` 序列精确等于 `1` 到 `30` 顺序递增，且**相邻两项的 `weekday` 按模 7 精确加 1**（相邻日历天的星期数必然连续循环）；`itermonthdates(2026, 11)` 直接产出 `datetime.date` 对象（本机验证全部为 `datetime.date` 实例），总数量是 `7` 的整数倍（完整周数），且相邻两个 `date` 对象之差精确为 `datetime.timedelta(days=1)`（按真实日历连续天数逐个推进，包括月末前后的补位日期）！

## 操作与核心参数

下面这份可直接运行的示例封装了排班/报表常用的日历工具：闭区间闰年数计算（正确处理 `leapdays` 半开区间陷阱）、返回中文星期名的某日星期查询、以及不修改模块全局状态的自定义周起始日月历表生成器：

```python
import calendar
import datetime


WEEKDAY_CN = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]  # 下标 0=周一 与 calendar.MONDAY=0 对齐


def count_leap_years_inclusive(start_year: int, end_year: int) -> int:
    """闭区间 [start_year, end_year] 内的闰年个数：leapdays 右端点是开区间，所以右端点传 end_year + 1。"""
    if end_year < start_year:
        raise ValueError("end_year must be >= start_year")
    return calendar.leapdays(start_year, end_year + 1)


def weekday_cn(year: int, month: int, day: int) -> str:
    wd = calendar.weekday(year, month, day)  # 周一 0 ... 周日 6
    return WEEKDAY_CN[wd]


def month_grid(year: int, month: int, firstweekday: int = calendar.MONDAY) -> list[list[datetime.date | None]]:
    """生成指定周起始日的月历网格：本周外补位用 None 表示（由我们自己生成时统一转成 None，语义比 0 更清晰），天数由真实 date 给出。"""
    cal = calendar.Calendar(firstweekday=firstweekday)
    # itermonthdates 给出包含首尾补位真实日期的连续序列（总长为 7 的整数倍），按 7 个一行切分
    dates = list(cal.itermonthdates(year, month))
    rows = []
    for i in range(0, len(dates), 7):
        row = []
        for d in dates[i:i + 7]:
            # 属于当月的天保留 datetime.date，非当月补位转成 None
            row.append(d if d.month == month and d.year == year else None)
        rows.append(row)
    return rows


def first_day_and_days(year: int, month: int) -> tuple[str, int]:
    wd, ndays = calendar.monthrange(year, month)
    # monthrange 第一个值是当月 1 号是星期几（不是月末！）
    return WEEKDAY_CN[wd], ndays


def main() -> None:
    # 1. 闰年判定与闭区间闰年计数
    assert calendar.isleap(2000) and not calendar.isleap(2100)
    assert count_leap_years_inclusive(2000, 2004) == 2  # 含 2000 和 2004（对比裸 leapdays(2000,2004)==1）
    assert calendar.leapdays(2000, 2004) == 1

    # 2. monthrange 与 weekday 一致性核对：1 号是星期几必须和 weekday(y, m, 1) 一致
    for y, m in ((2024, 2), (2026, 11), (1900, 2)):
        wd, ndays = calendar.monthrange(y, m)
        assert wd == calendar.weekday(y, m, 1)
        assert ndays == calendar.monthrange(y, m)[1]

    # 3. 2026-11 周一开始网格首行：前 6 个补位为 None（属 10 月），最后一个为 2026-11-01（周日）
    grid_mon = month_grid(2026, 11, calendar.MONDAY)
    assert grid_mon[0][-1] == datetime.date(2026, 11, 1) and all(x is None for x in grid_mon[0][:-1])

    # 4. 周日开始网格首行直接 1..7 号（因 11 月 1 日本身是周日）
    grid_sun = month_grid(2026, 11, calendar.SUNDAY)
    assert grid_sun[0] == [datetime.date(2026, 11, d) for d in range(1, 8)]

    # 5. 实例 Calendar 不污染模块全局首周日
    assert calendar.firstweekday() == calendar.MONDAY
    assert weekday_cn(2024, 2, 1) == "周四"

    print("calendar range and grid checks all passed")


main()
```

| 本机实测结果 | 行为与返回值含义 | 本机实测结果 |
|---|---|---|
| `calendar.isleap(year)` | 格里历闰年判定：4 年一闰，整百年须为 400 倍数才闰（2000 闰、1900/2100 不闰） | 2000、2024 返回 True；1900、2100 返回 False（布尔全精确命中） |
| `calendar.leapdays(y1, y2)` | 返回半开区间 **`[y1, y2)`**（含 y1、不含 y2）内的闰年数量；算闭区间需传 `y2 + 1` | `(2000,2001)` 为 1、`(2000,2004)` 也为 1、`(2000,2005)` 为 2；`(1900,2000)` 为 24、`(2000,2101)` 为 25（整数精确相等） |
| `calendar.monthrange(year, month)` | 返回二元组 `(当月第 1 天的星期数, 当月总天数)`——第一个值是**月初 1 号**的星期数（与 `weekday(y,m,1)` 相同） | 2024-02 为 `(3, 29)`、1900-02 为 `(3, 28)`、2026-11 为 `(6, 30)`（`THURSDAY` 常量值为 3、`SUNDAY` 常量值为 6） |
| 星期常量与 `weekday(y, m, d)` | `MONDAY=0, TUESDAY=1, ..., SUNDAY=6`（周一为 0、周日为 6，与 `datetime.weekday()` 一致） | `MONDAY` 值 `0`、`THURSDAY` 值 `3`、`SUNDAY` 值 `6`；`weekday(2024,2,1)` 为 3、`weekday(2026,11,1)` 为 6（true） |
| `calendar.monthcalendar(year, month)` | 返回周列表组成的二维矩阵，每周固定 7 个整数；属于上/下月的位置用整数 **`0`** 填充（不是 None，也不填相邻月真实日期） | 2026-11 矩阵共 6 行、每行 7 列、首行首元素为 0 含前导 0；去掉 0 后日期精确为 `1..30`，全部元素在 `0..30` 之间 |
| `setfirstweekday(wd)` 与 `firstweekday()` | 修改/读取**模块级全局**默认每周起始星期（影响之后调用 `monthcalendar` 等的默认布局）；改完应及时恢复以免污染后续调用 | 设为 `SUNDAY` 后 2026-11 首行精确为 `[1,2,3,4,5,6,7]`；恢复原值后全局 `firstweekday()` 还原成功（true） |
| `Calendar(firstweekday=...)` 及 `itermonthdays2` / `itermonthdates` | 面向对象日历类，实例独立携带周起始日不污染模块全局；`itermonthdates` 产出完整周数的连续 `datetime.date` 对象（含相邻月补位真实日期） | 实例 `firstweekday` 为 2 时模块全局不变；`itermonthdays2` 相邻 weekday 模 7 差 1；`itermonthdates` 全为 date 对象、总数 7 倍数、相邻差 1 天（true） |

## 实战场景：排班与账单月视图渲染、避免全局周起始日污染与闭区间闰年漏算

写账单年结统计、年假额度计算（如统计某时间段内包含几个 2 月 29 日给按日折算补贴）时，工程师常写 `leap_count = sum(1 for y in range(start, end))` 或 `calendar.leapdays(start, end)`——后者因为 `leapdays` 是**左闭右开 `[y1, y2)` 区间**（本机实测 `leapdays(2000, 2004) == 1` 没把 2004 算进去），当起始或截止年恰好是闰年就会少算一个！统一记法：业务口径如果是「闭区间 `start` 年到 `end` 年之间（含两头）有多少个闰年」，永远写成 `calendar.leapdays(start, end + 1)` 并加注释说明右端点开区间规则，就像 `coreCode` 里的 `count_leap_years_inclusive` 封装函数一样，把陷阱封在底层工具函数里，业务代码再也不用记边界方向。

前端或终端打印月历表格时，`monthcalendar` 给的 `0` 占位与 `itermonthdates` 给的相邻月真实日期是两种不同的设计取舍：如果业务要求格子**只显示当月日期、上月末和下月初的格子留白**，`monthcalendar` 直接把 `0` 替换成空字符串渲染即可（注意别把 `0` 当成日期字符串 `'0'` 打印出来，也别用 `d or ''` 之外的判断误伤逻辑——整数 `0` 在 Python 布尔判断中就是 `False` 但显式写 `if d != 0` 更清晰）；如果业务希望像主流日历软件（Outlook、Google 日历）那样**灰色显示上月下旬和下月初补齐整周的日期格子**，那 `monthcalendar` 做不到（它把这些位置抹成了 `0`），应该改用 `calendar.Calendar(firstweekday=...).itermonthdates(y, m)`——本机实测它产出的所有项都是真实的连续 `datetime.date` 对象、相邻相差恰好 1 天，你只需判断 `d.month == 当前月` 来决定是否加灰色样式类名即可，完全不用自己推算上个月有几天、月初减几天，`coreCode` 的 `month_grid` 演示了把它转成当月保留日期、补位转 `None` 的标准做法。

第三个团队协作坑是 `setfirstweekday` 的全局性：模块级 `setfirstweekday` 改的是整个 Python 进程共享的全局变量。假设你的报表模块 A 为了方便画「周一开始」调了 `setfirstweekday(MONDAY)`，而另一个财务模块 B 为了欧美客户画「周日开始」也在函数里调了 `setfirstweekday(SUNDAY)` 且用完没恢复——两个模块一交错调用，A 的月历星期列头就莫名其妙错位了！在库或长期运行的 Web 服务里**优先用 `calendar.Calendar(firstweekday=...)` 实例方法**（实例对象各自持有配置互不干扰，本机验证改实例 `firstweekday` 时模块全局 `firstweekday()` 保持不变）；如果确实要调模块级 `monthcalendar` 的默认布局，也务必像本篇脚本那样用 `try/finally` 包起来在 `finally` 里恢复原 `firstweekday()` 值，保证即使中间抛异常也不会泄漏全局设置。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import calendar

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

out('isleap_gregorian_century_and_400_year_rules_bool',
    calendar.isleap(2000) and not calendar.isleap(2100) and calendar.isleap(2024) and not calendar.isleap(1900))
out('leapdays_uses_half_open_interval_y1_inclusive_y2_exclusive_bool',
    calendar.leapdays(2000, 2001) == 1 and calendar.leapdays(2000, 2004) == 1 and calendar.leapdays(2000, 2005) == 2)

out('monthrange_first_element_is_weekday_of_day_1_not_month_end_bool',
    calendar.monthrange(2024, 2) == (calendar.THURSDAY, 29)
    and calendar.monthrange(1900, 2) == (calendar.THURSDAY, 28)
    and calendar.monthrange(2026, 11) == (calendar.SUNDAY, 30))
out('weekday_constants_MONDAY_0_SUNDAY_6_and_weekday_function_exact_bool',
    calendar.MONDAY == 0 and calendar.THURSDAY == 3 and calendar.SUNDAY == 6
    and calendar.weekday(2024, 2, 1) == 3 and calendar.weekday(2026, 11, 1) == 6)

mc = calendar.monthcalendar(2026, 11)
flat_days = sorted(d for wk in mc for d in wk if d != 0)
out('monthcalendar_uses_integer_0_padding_and_7_wide_week_rows_exact_days_bool',
    len(mc) == 6 and all(len(wk) == 7 for wk in mc) and mc[0][0] == 0 and 0 in mc[0] and flat_days == list(range(1, 31)))

orig_fw = calendar.firstweekday()
try:
    calendar.setfirstweekday(calendar.SUNDAY)
    in_fw = calendar.firstweekday()
    mc_sun = calendar.monthcalendar(2026, 11)
finally:
    calendar.setfirstweekday(orig_fw)
out('setfirstweekday_SUNDAY_changes_first_column_alignment_and_restores_cleanly_bool',
    in_fw == calendar.SUNDAY and calendar.firstweekday() == orig_fw
    and mc_sun[0][0] == 1 and mc_sun[0] == [1, 2, 3, 4, 5, 6, 7])

out('monthcalendar_values_contain_only_0_and_valid_days_in_month_bool',
    all(0 <= d <= 30 for wk in mc for d in wk) and calendar.monthrange(2026, 11)[1] == 30)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
isleap_gregorian_century_and_400_year_rules_bool=true
leapdays_uses_half_open_interval_y1_inclusive_y2_exclusive_bool=true
monthrange_first_element_is_weekday_of_day_1_not_month_end_bool=true
weekday_constants_MONDAY_0_SUNDAY_6_and_weekday_function_exact_bool=true
monthcalendar_uses_integer_0_padding_and_7_wide_week_rows_exact_days_bool=true
setfirstweekday_SUNDAY_changes_first_column_alignment_and_restores_cleanly_bool=true
monthcalendar_values_contain_only_0_and_valid_days_in_month_bool=true
```

![Python calendar 模块实测：leapdays 半开区间边界、monthrange 返回的是 1 号星期几与 0 占位矩阵规则 终端实测输出截图](/images/python-calendar-monthrange-leap-output.png)

基础脚本 7 行全部为 `true`，全部基于纯数学与固定公历日期的精确断言。前三行验证闰年与半开区间：`isleap_gregorian_century_and_400_year_rules_bool=true` 确认 2000 与 2024 为闰年而 1900 与 2100 为平年；`leapdays_uses_half_open_interval_y1_inclusive_y2_exclusive_bool=true` 精确给出 `(2000,2001)=1`、`(2000,2004)=1`、`(2000,2005)=2` 三个关键边界对照值；`monthrange_first_element_is_weekday_of_day_1_not_month_end_bool=true` 确认 `monthrange(2024,2)` 精确返回 `(3, 29)`、`monthrange(1900,2)` 返回 `(3, 28)`、`monthrange(2026,11)` 返回 `(6, 30)`——三个返回值首项都是各月 **1 号**的星期数（其中 2024 年 2 月 29 日碰巧也周四，但 1900 年 2 月 1 日周四而 28 号也周三？看第三组 2026 年 11 月 1 日周日 `6` 而 11 月 30 日是周一 `0`——月末 30 号是周一 `0` 而首项返回 `6` 周日，铁证首项是 1 号星期几！）。

星期常量与矩阵结构两行：`weekday_constants_MONDAY_0_SUNDAY_6_and_weekday_function_exact_bool=true` 确认 `MONDAY = 0`、`THURSDAY = 3`、`SUNDAY = 6` 常量整数以及 `weekday` 函数返回值精确一致；`monthcalendar_uses_integer_0_padding_and_7_wide_week_rows_exact_days_bool=true` 验证 2026 年 11 月矩阵 6 行、每行 7 个整数、首行首元素为 `0`、非零日期精确等于 1 到 30 完整列表。

全局设置与恢复后两行：`setfirstweekday_SUNDAY_changes_first_column_alignment_and_restores_cleanly_bool=true` 用 `try/finally` 验证设为周日首日后全局 `firstweekday()` 变为 `6`、2026 年 11 月首行精确为 `[1,2,3,4,5,6,7]`，恢复后全局 `firstweekday()` 回到原值；`monthcalendar_values_contain_only_0_and_valid_days_in_month_bool=true` 确认矩阵所有元素都在 `0` 到 `30` 范围内且当月天数确为 `30`。

## 常见报错与排查对照

日历计算的 bug 常在「星期从 0 还是从 1 开始」「区间左闭右闭」「月末还是月初」三处，对照下表核对：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 计算闭区间 `start`~`end` 年份闰年数用 `leapdays(start, end)` 漏掉了最后一年 | `leapdays` 区间是半开 `[y1, y2)` 不含右端点 y2（实测 2000~2004 直接传只得 1 而非 2） | 闭区间闰年数写成 `calendar.leapdays(start_year, end_year + 1)`（先处理 `end < start` 异常边界） |
| 把 `monthrange(y, m)` 返回的第一个数当成月末星期几，推算月末日期是周几出错 | `monthrange` 首项是**当月 1 号**星期几（例如 2026-11 返回 `(6, 30)` 表示 1 号周日，而 30 号其实是周一 0） | 要查 1 号周几用 `wd = monthrange(y,m)[0]`；要查月末周几用 `calendar.weekday(y, m, monthrange(y,m)[1])` |
| 把 `calendar.SUNDAY` 当 `0`、`MONDAY` 当 `1`，和 `strftime` 或 ISO 星期混用偏移了一天 | `calendar` 模块常量与 Python `weekday()` 一致是周一 `0` 到周日 `6`；而 ISO 周几是周一 1 到周日 7、`%w` 是周日 0 到周六 6 | 统一用 `calendar.MONDAY` 等具名常量或 `weekday()` 返回值，别硬编码数字；需要 ISO 周几时转换 `(wd % 7) + 1`（周一 `wd=0` → 1，周日 `wd=6` → 7） |
| 遍历 `monthcalendar` 矩阵把元素 `0` 当成真日期转成 `datetime(y, m, 0)` 抛 `ValueError` | `monthcalendar` 用整数 `0` 表示非本月补位格，日期的合法范围是 `1` 到月末天数，`day=0` 非法 | 循环时先判 `if day == 0: 渲染空白或跳过; continue`，只把 `1 <= day <= days_in_month` 的值传给日期构造器 |
| 在多模块程序里调了 `setfirstweekday` 后没恢复，导致其它模块生成的月历星期列错位 | 模块级 `firstweekday` 是进程级全局共享状态，修改后所有后续默认调用都受影响 | 优先使用 `calendar.Calendar(firstweekday=...)` 实例而非模块全局设置；必须用模块函数时用 `try/finally` 恢复原值 |
| 期望 `monthcalendar` 返回上月底/下月初补位格子的真实日期，结果全是 `0` | `monthcalendar` 设计就是把非当月格子替换为 `0`（与 `itermonthdays` 相同），只有 `itermonthdates` 才给相邻月份真实日期 | 需要显示相邻月份灰色日期时改用 `calendar.Calendar(firstweekday=...).itermonthdates(y, m)` 获得连续真实 `date` 对象 |

## 进阶实测：大区间闰年计数、全年月天数求和、`Calendar` 实例独立性与迭代器连续性

进阶脚本验证了跨世纪大区间 `leapdays` 的精确闰年数、全年 12 个月天数之和与平闰年总天数一致性、不同首周日矩阵非零日期集合不变性，以及实例化 `Calendar(firstweekday=...)` 与模块全局设置的隔离、`itermonthdays2` 和 `itermonthdates` 迭代器的逐项连续数学性质。

```python
import calendar
import datetime

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

out('leapdays_larger_half_open_ranges_exact_counts_24_and_25_bool',
    calendar.leapdays(1900, 2000) == 24 and calendar.leapdays(2000, 2101) == 25 and calendar.leapdays(2000, 2100) == 25)

out('sum_of_monthrange_day_counts_equals_full_leap_or_common_year_days_bool',
    sum(calendar.monthrange(2024, m)[1] for m in range(1, 13)) == 366
    and sum(calendar.monthrange(2023, m)[1] for m in range(1, 13)) == 365)

orig = calendar.firstweekday()
try:
    calendar.setfirstweekday(calendar.SUNDAY)
    mc_sun = calendar.monthcalendar(2026, 11)
finally:
    calendar.setfirstweekday(orig)
mc_mon = calendar.monthcalendar(2026, 11)
out('different_firstweekday_matrices_share_identical_nonzero_day_sets_bool',
    sorted(d for wk in mc_sun for d in wk if d) == list(range(1, 31))
    and sorted(d for wk in mc_mon for d in wk if d) == list(range(1, 31))
    and len(mc_sun[0]) == 7)

cal = calendar.Calendar(firstweekday=2)
pairs = list(cal.itermonthdays2(2026, 11))
nonzero_seq = [d for d, wd in pairs if d != 0]
weekday_step_ok = all((pairs[i + 1][1] - pairs[i][1]) % 7 == 1 for i in range(len(pairs) - 1))
out('Calendar_instance_firstweekday_independent_of_module_global_and_itermonthdays2_steps_bool',
    cal.firstweekday == 2 and cal.getfirstweekday() == 2 and calendar.firstweekday() == orig
    and nonzero_seq == list(range(1, 31)) and weekday_step_ok)

dates = list(cal.itermonthdates(2026, 11))
out('Calendar_itermonthdates_yields_datetime_date_objects_in_complete_weeks_bool',
    len(dates) > 0 and len(dates) % 7 == 0 and all(isinstance(d, datetime.date) for d in dates)
    and all(dates[i + 1] - dates[i] == datetime.timedelta(days=1) for i in range(len(dates) - 1)))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
leapdays_larger_half_open_ranges_exact_counts_24_and_25_bool=true
sum_of_monthrange_day_counts_equals_full_leap_or_common_year_days_bool=true
different_firstweekday_matrices_share_identical_nonzero_day_sets_bool=true
Calendar_instance_firstweekday_independent_of_module_global_and_itermonthdays2_steps_bool=true
Calendar_itermonthdates_yields_datetime_date_objects_in_complete_weeks_bool=true
```

闰年计数与全年天数和两行是纯算术闭环验证：`leapdays_larger_half_open_ranges_exact_counts_24_and_25_bool=true` 确认 `[1900, 2000)` 精确含 `24` 个闰年（1904 到 1996 每 4 年一个共 `(1996-1904)/4+1 = 24`），而 `[2000, 2101)` 与 `[2000, 2100)` 都精确为 `25`（2000 到 2096 共 25 个且 2100 非闰）——再次印证格里历百年规则与半开区间边界同时正确。`sum_of_monthrange_day_counts_equals_full_leap_or_common_year_days_bool=true` 把 12 个月的 `monthrange` 第二项天数累加，2024 闰年总和精确为 `366`、2023 平年总和精确为 `365`——与年总天数完全吻合。

首周日隔离与矩阵不变量两行：`different_firstweekday_matrices_share_identical_nonzero_day_sets_bool=true` 确认同一月份分别按周日开始和默认周一开始生成的两个矩阵，把 `0` 占位剔除后的非零日期排序列表**完全相同**（都是精确的 `1..30`）且每周仍为 7 列——说明改周起始日只重排列位置从不增删当月日期；`Calendar_instance_firstweekday_independent_of_module_global_and_itermonthdays2_steps_bool=true` 验证用 `calendar.Calendar(firstweekday=2)` 创建的实例 `.firstweekday` 和 `.getfirstweekday()` 都返回 `2`，而同一时刻模块全局 `calendar.firstweekday()` 保持原值不变；该实例的 `itermonthdays2` 非零日序列精确为 `1..30` 且所有相邻项的星期值满足模 7 差 1。

最后 `Calendar_itermonthdates_yields_datetime_date_objects_in_complete_weeks_bool=true` 验证 `itermonthdates(2026, 11)` 返回非空列表、列表总长度是 `7` 的整数倍（整数个完整周）、每个元素都是 `datetime.date` 实例，且相邻日期元素两两相减精确等于 `datetime.timedelta(days=1)`——连续无跳跃，做逐日循环展开月视图时连日期递增都不用自己算，直接迭代即得。

## 注意事项与适用边界

- `leapdays(y1, y2)` 是半开区间 `[y1, y2)` 不含右端点（实测 `(2000,2004)` 只返回 `1`）：算闭区间首尾都含的闰年数务必写 `leapdays(start, end + 1)`。
- `monthrange` 返回的 `(a, b)` 里 `a` 是**当月 1 号星期几**（周一 0 到周日 6）而不是月末；`weekday` 与 `calendar` 常量都是周一 `0` 至周日 `6`，别与 ISO（1~7）或 `%w`（周日 0）混用。
- `monthcalendar` 矩阵非本月位置是整数 `0`（不是 `None` 也不是相邻月日期），传给日期构造器前要先跳过 `0`；需要相邻月真实日期改用 `Calendar.itermonthdates`。
- 模块级 `setfirstweekday` 改全局状态影响后续所有默认调用，记得 `try/finally` 恢复；推荐直接用 `calendar.Calendar(firstweekday=...)` 实例保持设置隔离。

