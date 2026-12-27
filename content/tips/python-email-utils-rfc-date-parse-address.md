---
title: email.utils 日期解析格式化与地址解析边界实测
slug: python-email-utils-rfc-date-parse-address
summary: UTC 零偏移布尔为假，formatdate 默认出负零，parseaddr 严格模式也不保证邮箱合法。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-10'
publishedAt: '2026-09-10'
tags:
- python
- email
- rfc5322
- datetime
---

在 Python 3.13 的 email.utils 模块里，日期与地址工具函数看着简单，但零时区假值、负零后缀、元组占位尾项和默认严格解析都会在生产代码里埋下隐蔽偏差。

本篇只聚焦纯字符串与日期转换，全部离线运行，不碰网络也不展开 MIME 组装。坑点多在解析看似成功之后：GMT 日期的 utcoffset 返回 timedelta(0)，布尔值是 False，真值判断会把 UTC 误判成无时区；无时区标记字符串解析出的 naive 对象直接与 aware 比较会抛类型错误。格式化上 formatdate 默认负零标记与 format_datetime 的加号零也不相同。

usegmt 为 True 的要求比直觉严格：它检查 tzinfo 是否等于 timezone.utc，自定义零偏移时区子类也会被拒并抛固定消息的 ValueError。老式 parsedate 返回普通九元组而非 struct_time，后三项恒为占位值不能当星期读取；解析失败时它静默返回 None，而 parsedate_to_datetime 抛 ValueError，两者容错契约不同。

地址解析在 Python 3.13 默认启用关键字专用 strict 参数，但严格模式不等于邮箱合法性校验。注释会被挪到显示名末尾拼接，尖括号后与裸地址后的尾随注释去向不同；未闭合尖括号和缺 at 符号的字符串仍可能被宽松抽出片段。下面用固定字符串断言这些边界并给出稳妥过滤做法。

## 操作与核心参数

下面代码完全离线运行，只用固定字符串调用 email.utils 的日期解析、格式化与老式元组接口，不访问系统时钟也不依赖本机时区（formatdate 显式传 localtime 为 False）。

输出共九行：前两行看 GMT 与东八区解析后的 isoformat 和零偏移 falsy 现象；第三行演示无时区字符串产生 naive 对象以及比较报错的类型与补齐 UTC 后的结果；第四到六行对照 format_datetime 与 formatdate 在 GMT、数字偏移和默认参数下的精确字符串；最后三行验证 usegmt 非 UTC 的固定报错消息、parsedate 元组尾部占位与失败返回 None 的对比。

```python
import email.utils as eu
import time
from datetime import datetime, timedelta, timezone

d_gmt = eu.parsedate_to_datetime('Fri, 01 Jan 2021 12:30:45 GMT')
d_p8 = eu.parsedate_to_datetime('Mon, 15 Mar 2021 08:05:06 +0800')
d_naive = eu.parsedate_to_datetime('Mon, 15 Mar 2021 08:05:06')
print(f'gmt_iso={d_gmt.isoformat()} off0_falsy={not bool(d_gmt.utcoffset())} has_off={d_gmt.utcoffset() is not None}')
print(f'p8_iso={d_p8.isoformat()} p8_hours={d_p8.utcoffset().total_seconds() / 3600}')

try:
    d_naive < d_gmt
except TypeError as e:
    print(f'naive_iso={d_naive.isoformat()} cmp_err={type(e).__name__} after_utc_iso={d_naive.replace(tzinfo=timezone.utc).isoformat()}')

u = datetime(2021, 3, 15, 0, 5, 6, tzinfo=timezone.utc)
p8 = datetime(2021, 3, 15, 8, 5, 6, tzinfo=timezone(timedelta(hours=8)))
print('fmt_gmt_true=' + eu.format_datetime(u, usegmt=True) + ' ; fmt_gmt_false=' + eu.format_datetime(u, usegmt=False))
print('fmt_p8_default=' + eu.format_datetime(p8) + ' ; fmt_naive_default=' + eu.format_datetime(datetime(2021, 3, 15, 0, 5, 6)))
print('fmtdate_ep_gmt=' + eu.formatdate(0, localtime=False, usegmt=True) + ' ; fmtdate_ep_default=' + eu.formatdate(0, localtime=False))
try:
    eu.format_datetime(p8, usegmt=True)
except ValueError as e:
    print(f'usegmt_p8_err={type(e).__name__}: {e}')

pt = eu.parsedate('Wed, 17 Mar 2021 12:30:45 GMT')
print(f'parsedate_is_struct={isinstance(pt, time.struct_time)} tail={pt[6:]} bad={eu.parsedate("definitely not a date")}')
try:
    eu.parsedate_to_datetime('definitely not a date')
except ValueError as e:
    print(f'p2d_bad_err={type(e).__name__}: {e}')
```

| 本机实测结果与注意点 | 默认行为与作用 | 本机实测结果与注意点 |
|---|---|---|
| parsedate_to_datetime 函数 | 把 RFC 日期字符串解析成 datetime 对象 | GMT 得 aware 对象但 utcoffset 布尔为 False；无时区标记返回 tzinfo 为 None 的 naive 对象 |
| d.utcoffset() 时区判空方式 | 判断解析结果对象是否携带可用的时区偏移信息 | 必须用 is not None 判空；零偏移 timedelta 真值为假，直接写 if 判真会误判 UTC |
| format_datetime 的 usegmt 参数 | 控制零时区显示成 GMT 字母还是数字偏移 | 为 True 要求 tzinfo 等于 timezone.utc 否则抛 ValueError；为 False 对 UTC 输出加零偏移 |
| formatdate 的 usegmt 参数 | 按 Unix 时间戳秒数格式化为老式日期字符串 | 固定 time 参数为 0 且 localtime 为 False 时默认与 False 分支都输出负零标记而非加零 |
| parsedate 返回值结构组成与类型说明 | 把标准 RFC 日期字符串解析为九元素普通整数元组 | 类型是普通 tuple 不是 struct_time，前六项为日历时间，后三项恒为固定占位三元组 |
| parseaddr 的 strict 参数 | 关键字专用参数，Python 3.13 默认值为 True | 默认拒绝多地址和尾部多余文本返回空二元组；False 走旧解析器可能只取首个地址 |
| parseaddr 的返回值二元组结构组成说明 | 返回显示名与邮箱地址两个部分组成的固定二元元组 | 地址字段非空不代表合法邮箱；无 at 文本或未闭合尖括号都可能被宽松抽出字符串 |
| getaddresses 多行列表输入方式 | 接收头部字符串列表并返回解析后的二元组列表 | 正确处理跨行折叠与引号内逗号；输入含空串元素时结果里会出现空二元组占位 |

## 邮件网关解析外部日期与发件人列表

设想你在维护一个离线邮件归档或工单同步脚本，需要把一批外部邮件头里的 Date 字段转换成统一 UTC 时间戳排序，同时把 From、To 头部拆成可索引的发件人与收件人列表。Date 头部来源复杂：标准网关写出带 GMT 的时间，部分程序写数字偏移加 0800，还有老式客户端只写本地钟点不带时区标记。最朴素的写法是 parsedate_to_datetime 之后直接拿结果进列表做排序或比较：只要列表里混进一条不带时区的字符串，排序比较时立刻抛 TypeError，因为 Python 不允许直接比较 offset-naive 与 offset-aware 的 datetime。更隐蔽的是有人写 if dt.utcoffset() 试图过滤掉无时区记录，结果把合法的 GMT 零偏移时间也一起过滤掉了——timedelta(0) 在布尔上下文里是 False。正确流程是先用 is not None 检查 utcoffset：若为 None，按业务约定显式 replace(tzinfo=timezone.utc) 补上假定区或直接记入待人工确认队列，绝不让 naive 对象流入比较环节。

写回索引或生成对外响应头时，格式化函数的选择也会改变协议语义。format_datetime 对 timezone.utc 对象在 usegmt 为 True 时输出 GMT 字样（HTTP 日期头常见的形态），usegmt 为 False 时输出加号零；而 formatdate 在 usegmt 为 False 时输出负零。负零在 RFC 5322 约定里表示时间已换算成 UTC 但发件人所在时区未知，加零才表示明确的零时区偏移，下游若区分这两类语义就不能混用。还要留意 usegmt 为 True 不是「偏移量等于零就能用」：本机实测传入一个 utcoffset 返回 timedelta(0) 的自定义 tzinfo 子类实例照样抛 ValueError，固定消息为 usegmt option requires a UTC datetime；因为底层判断的是 dt.tzinfo 是否等于 timezone.utc。用 formatdate 生成确定性测试数据时务必固定 timeval 并显式写 localtime 为 False，避免运行机器本地时区改变输出字符串。

地址头的批量处理要同时防漏拆、误拆和脏数据穿透。把多封邮件或一个多值头收集成列表传给 getaddresses，比逐个元素丢给 parseaddr 更可靠：后者遇到含逗号的多个地址字符串在 strict 默认 True 下直接返回空二元组，而 strict 为 False 时只会默默取第一个地址把后面的丢掉。getaddresses 能识别双引号包住的名字内逗号，不会把姓名中间的逗号当分隔符，也能处理字符串里的折行空白；但输入列表混入空字符串元素时，结果中可能出现显示名和地址都为空的二元组。解析后不要直接入库，先做一层过滤：剔除地址为空的占位项，再检查剩余地址是否包含且仅包含合理位置的 at 符号、域名部分非空。因为 strict 默认为 True 的 parseaddr 依然会把 not an address 解析出地址片段 not、把没有本地部分的字符串解析成 at 开头的非空值，返回二元组本身绝不是合法性证明。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import email.utils as eu
import sys
import time
from datetime import datetime, timedelta, timezone, tzinfo


class ZeroOffsetTZ(tzinfo):
    def utcoffset(self, dt):
        return timedelta(0)

    def dst(self, dt):
        return timedelta(0)

    def tzname(self, dt):
        return 'Z'


def check_gmt_iso_and_offset_zero():
    d = eu.parsedate_to_datetime('Fri, 01 Jan 2021 12:30:45 GMT')
    return (d.isoformat() == '2021-01-01T12:30:45+00:00'
            and d.utcoffset() is not None and d.utcoffset().total_seconds() == 0
            and d.tzinfo is not None)


def check_zero_timedelta_falsy_trap():
    d_gmt = eu.parsedate_to_datetime('Fri, 01 Jan 2021 12:30:45 GMT')
    off = d_gmt.utcoffset()
    return (bool(off) is False and (off is not None) and (d_gmt.tzinfo is not None)
            and off == timedelta(0))


def check_plus8_timezone_instance():
    d = eu.parsedate_to_datetime('Mon, 15 Mar 2021 08:05:06 +0800')
    return (d.isoformat() == '2021-03-15T08:05:06+08:00'
            and d.utcoffset() is not None and d.utcoffset().total_seconds() / 3600 == 8.0
            and isinstance(d.tzinfo, timezone))


def check_naive_no_zone_and_typeerror():
    d_naive = eu.parsedate_to_datetime('Mon, 15 Mar 2021 08:05:06')
    d_aware = eu.parsedate_to_datetime('Fri, 01 Jan 2021 12:30:45 GMT')
    if d_naive.tzinfo is not None or d_naive.utcoffset() is not None:
        return False
    if d_naive.isoformat() != '2021-03-15T08:05:06':
        return False
    err = None
    try:
        _cmp = d_naive < d_aware
    except TypeError as e:
        err = e
    if err is None:
        return False
    fixed = d_naive.replace(tzinfo=timezone.utc)
    return ('offset-naive' in str(err) and 'offset-aware' in str(err)
            and fixed.isoformat() == '2021-03-15T08:05:06+00:00'
            and (fixed < d_aware) is False and (fixed > d_aware) is True)


def check_format_datetime_zone_forms():
    utc_dt = datetime(2021, 3, 15, 0, 5, 6, tzinfo=timezone.utc)
    plus8 = datetime(2021, 3, 15, 8, 5, 6, tzinfo=timezone(timedelta(hours=8)))
    naive = datetime(2021, 3, 15, 0, 5, 6)
    return (eu.format_datetime(utc_dt, usegmt=True) == 'Mon, 15 Mar 2021 00:05:06 GMT'
            and eu.format_datetime(utc_dt, usegmt=False) == 'Mon, 15 Mar 2021 00:05:06 +0000'
            and eu.format_datetime(plus8) == 'Mon, 15 Mar 2021 08:05:06 +0800'
            and eu.format_datetime(naive) == 'Mon, 15 Mar 2021 00:05:06 -0000')


def check_usegmt_true_requires_utc_tz():
    plus8 = datetime(2021, 3, 15, 8, 5, 6, tzinfo=timezone(timedelta(hours=8)))
    naive = datetime(2021, 3, 15, 0, 5, 6)
    zero_custom = datetime(2021, 3, 15, 0, 5, 6, tzinfo=ZeroOffsetTZ())
    fixed_zero = datetime(2021, 3, 15, 0, 5, 6, tzinfo=timezone(timedelta(hours=0)))
    errs = []
    for dt in (plus8, naive, zero_custom):
        try:
            eu.format_datetime(dt, usegmt=True)
            errs.append('no-error')
        except ValueError as e:
            errs.append(str(e))
    expected = 'usegmt option requires a UTC datetime'
    return (all(m == expected for m in errs)
            and fixed_zero.tzinfo is timezone.utc
            and eu.format_datetime(fixed_zero, usegmt=True) == 'Mon, 15 Mar 2021 00:05:06 GMT')


def check_formatdate_minus0000_and_gmt():
    return (eu.formatdate(0, localtime=False, usegmt=True) == 'Thu, 01 Jan 1970 00:00:00 GMT'
            and eu.formatdate(0, localtime=False, usegmt=False) == 'Thu, 01 Jan 1970 00:00:00 -0000'
            and eu.formatdate(0, localtime=False) == 'Thu, 01 Jan 1970 00:00:00 -0000')


def check_parsedate_plain_tuple_tail():
    pt_mar = eu.parsedate('Mon, 15 Mar 2021 12:30:45 GMT')
    pt_wed = eu.parsedate('Wed, 17 Mar 2021 12:30:45 GMT')
    pt_jan = eu.parsedate('Fri, 01 Jan 2021 12:30:45 GMT')
    for pt in (pt_mar, pt_wed, pt_jan):
        if type(pt) is not tuple or isinstance(pt, time.struct_time):
            return False
        if len(pt) != 9 or not all(type(x) is int for x in pt):
            return False
        if pt[6:] != (0, 1, -1):
            return False
    return pt_mar[:6] == (2021, 3, 15, 12, 30, 45) and pt_wed[:6] == (2021, 3, 17, 12, 30, 45)


def check_parsedate_none_and_p2d_valueerror():
    none_ret = eu.parsedate('definitely not a date')
    if none_ret is not None or eu.parsedate('') is not None:
        return False
    err = None
    try:
        eu.parsedate_to_datetime('definitely not a date')
    except ValueError as e:
        err = e
    return (err is not None and str(err) == 'Invalid date value or format "definitely not a date"')


def check_parseaddr_quoted_comma_name():
    return (eu.parseaddr('"Last, First" <u@example.com>') == ('Last, First', 'u@example.com')
            and eu.parseaddr('plain@example.com') == ('', 'plain@example.com')
            and eu.parseaddr('<a@x.test>') == ('', 'a@x.test'))


CHECKS = [
    ('gmt_iso_and_offset_zero', check_gmt_iso_and_offset_zero),
    ('zero_timedelta_falsy_trap', check_zero_timedelta_falsy_trap),
    ('plus8_timezone_instance', check_plus8_timezone_instance),
    ('naive_no_zone_and_typeerror', check_naive_no_zone_and_typeerror),
    ('format_datetime_zone_forms', check_format_datetime_zone_forms),
    ('usegmt_true_requires_utc_tz', check_usegmt_true_requires_utc_tz),
    ('formatdate_minus0000_and_gmt', check_formatdate_minus0000_and_gmt),
    ('parsedate_plain_tuple_tail', check_parsedate_plain_tuple_tail),
    ('parsedate_none_and_p2d_valueerror', check_parsedate_none_and_p2d_valueerror),
    ('parseaddr_quoted_comma_name', check_parseaddr_quoted_comma_name),
]


def main():
    results = []
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
    if not (len(results) == 10 and all(v is True for _, v in results)):
        sys.stderr.write('failed: ' + ','.join(k for k, v in results if not v) + '\n')
        sys.exit(1)
    for k, _v in results:
        print(f'{k}=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gmt_iso_and_offset_zero=true
zero_timedelta_falsy_trap=true
plus8_timezone_instance=true
naive_no_zone_and_typeerror=true
format_datetime_zone_forms=true
usegmt_true_requires_utc_tz=true
formatdate_minus0000_and_gmt=true
parsedate_plain_tuple_tail=true
parsedate_none_and_p2d_valueerror=true
parseaddr_quoted_comma_name=true
```

![email.utils 日期解析格式化与地址解析边界实测 终端实测输出截图](/images/python-email-utils-rfc-date-parse-address-output.png)

先看时区解析前四条结果，核心是 naive 与 aware 的区分和 timedelta 的布尔陷阱。`gmt_iso_and_offset_zero=true` 表明字符串 Fri, 01 Jan 2021 12:30:45 GMT 经 parsedate_to_datetime 解析后 isoformat 为 2021-01-01T12:30:45+00:00，utcoffset 不为 None 且总秒数为零。`zero_timedelta_falsy_trap=true` 专门锁定配套语言特性：这个 utcoffset 是 timedelta(0)，其 bool 值精确为 False，但它同时满足 is not None 为真且与 timedelta(0) 相等。也就是说判断有没有时区信息时必须写 d.utcoffset() is not None 或 d.tzinfo is not None，写 if d.utcoffset() 会把 GMT/UTC 判成无偏移。`plus8_timezone_instance=true` 展示数字偏移被解析成标准库 timezone 实例：东八区字符串 isoformat 精确为 2021-03-15T08:05:06+08:00，utcoffset 小时数为浮点 8.0，tzinfo 的 isinstance 检查 timezone 类型为 True，说明解析器把偏移量正规化成了固定偏移时区对象。`naive_no_zone_and_typeerror=true` 覆盖没有时区标记的字符串：解析后 tzinfo 与 utcoffset 都是 None，isoformat 是 2021-03-15T08:05:06 没有后缀；直接拿它和 aware 的 GMT 时间做小于比较抛出 TypeError，错误文本里同时含 offset-naive 与 offset-aware 关键词；对它调用 replace(tzinfo=timezone.utc) 只是附加时区标签而不改钟点，isoformat 变成带加号零的形式，之后再比较就不报错且晚于 2021 年元旦的 GMT 时间。

格式化部分两条结果把正负零与 GMT 规则精确区分开。`format_datetime_zone_forms=true` 对同一个钟点的四个对象核对精确字符串：UTC aware 对象 usegmt 为 True 得到带 GMT 字样的字符串，usegmt 为 False 得到加号零后缀；东八区对象默认调用输出加 0800 后缀；而不带 tzinfo 的 naive 对象默认调用得到的是负号零后缀负零格式。这点很容易被忽略：format_datetime 遇到 naive 时间不会报错，而是默认按负零标记输出，因此 naive 输入本身就是时区语义不明确的信号。`usegmt_true_requires_utc_tz=true` 测了三种非 UTC 情况——东八区 aware、完全 naive、以及自定义 utcoffset 返回 timedelta(0) 但类型不是 timezone 单例的 tzinfo 子类——它们传入 usegmt 为 True 时全部抛 ValueError，且错误消息字符串精确等于 usegmt option requires a UTC datetime，一字不差。对照组里 timezone(timedelta(hours=0)) 构造出来的对象与 timezone.utc 是同一单例对象（is 判断为真），所以 usegmt 为 True 能正常输出 GMT。查阅本机标准库源码也能印证：判断条件是 tzinfo 为 None 或 tzinfo 不等于 timezone.utc 时直接抛错，而不是仅检查偏移量是否为零。

老式接口两条结果说明 formatdate 与 parsedate 的历史约定。`formatdate_minus0000_and_gmt=true` 固定 time 参数为 0 秒且 localtime 为 False：usegmt 为 True 输出 Thu, 01 Jan 1970 00:00:00 GMT；usegmt 为 False 和省略 usegmt 默认参数两种写法都输出 Thu, 01 Jan 1970 00:00:00 -0000。同样是零时区，formatdate 的默认负零与 format_datetime 对 aware UTC 输出的加号零不同，写断言或测试期望值时不要把两个函数的字符串混用；而显式传 localtime 为 False 则保证不受运行机器所在时区影响。`parsedate_plain_tuple_tail=true` 检查 parsedate 返回结构：对 1 月 1 日、3 月 15 日（周一）和 3 月 17 日（周三）三个字符串返回的都是普通 tuple（不是 time.struct_time），长度 9 且九个元素全是 int；前六位精确对应年月日时分秒，后三位在三天里都恒为 (0, 1, -1)。尤其 3 月 17 日是周三、年内第 76 天，后三项却仍是零一负一，证明这三位不是真实计算的星期和年内日，而是硬编码占位值，绝不能拿 pt 第六项第七项去做星期判断或日期计算；另外 parsedate 的九元组里也不含时区偏移位置，需要时区时应直接用 parsedate_to_datetime。

基础最后两条把解析失败与地址基本形态固定下来。`parsedate_none_and_p2d_valueerror=true` 对比同一无效输入在两个函数里的差异：parsedate 对完全无法解析的字符串和空字符串都直接返回 None，不抛异常；而 parsedate_to_datetime 遇到同一无效字符串抛 ValueError，错误消息精确为 Invalid date value or format 后接带双引号的原始输入。所以用 parsedate 时必须先判 None 再索引元组元素，否则后续取 pt 下标会触发 TypeError；用 parsedate_to_datetime 则应在调用处捕获 ValueError。`parseaddr_quoted_comma_name=true` 验证带引号显示名与普通地址：双引号包住的逗号姓氏解析结果二元组精确剥离外层双引号，名字里的逗号保留而不会被当成地址分隔；没有显示名的纯邮箱与尖括号包裹邮箱的显示名部分都是空字符串，地址部分正确取出邮箱。

## 常见报错与排查对照

下面用「现象 / 报错信息、常见原因、处理方法」三列对照 email.utils 日期与地址处理中最典型的报错和静默错误结果。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 比较时间抛 offset-naive TypeError | 无时区标记日期解析出 naive 对象后与 aware 时间直接比较大小 | 用 utcoffset 为 None 判定时显式补 timezone.utc 或先拒绝入库 |
| UTC 时间被当成无时区过滤掉 | 用 if 判断 utcoffset 真值，而 timedelta(0) 布尔值是 False | 改用 utcoffset() is not None 或 tzinfo is not None 判断有无时区 |
| 格式化抛 usegmt requires UTC | 对东八区、naive 或自定义零偏移 tzinfo 对象传 usegmt 为 True | 先把 datetime 用 astimezone 转成 timezone.utc 再开 usegmt |
| expected 字符串与 -0000 不等 | 期望 formatdate 默认输出加零，实际库默认给负零后缀 | 按 RFC 语义明确选 usegmt 或换用 format_datetime 控制后缀 |
| 索引 parsedate 结果报 NoneType | 解析失败时 parsedate 返回 None 而代码直接取元组下标 | 先判返回值 is not None；需要抛错语义改用 parsedate_to_datetime 并捕获 ValueError |
| 拿 parsedate 后三位算星期算错 | 把恒为占位值的第九元组后三项当成真实星期与年内日 | 只用前六位重建 datetime，星期由 datetime 自身方法计算 |
| parseaddr 把脏输入当合法邮箱 | 解析成功返回非空地址片段但内容缺本地部分或根本不是邮箱 | 解析后再校验地址含合理 at 符号和域名，不拿二元组非空当证明 |
| getaddresses 结果含空二元组 | 输入列表混入空字符串或解析数量与预期不符触发失败回退 | 过滤显示名与地址双空的项，并检查输出长度是否符合业务预期 |

## 注释重排、strict 参数与地址容错规则

进阶脚本全部用固定字符串离线验证 parseaddr 与 getaddresses 的细节行为，包括注释移动位置、尾随注释在不同语法位置的差异、宽松提取的脏数据形态、strict 默认值对多地址和多余文本的处理，以及空元素在列表结果中的表现。

```python
import email.utils as eu
import inspect
import sys


def check_comment_moved_to_name_end():
    r1 = eu.parseaddr('Alice (x) Smith <a@x.test>')
    r2 = eu.parseaddr('Bob (c1) (c2) Lee <b@x.test>')
    return r1 == ('Alice Smith (x)', 'a@x.test') and r2 == ('Bob Lee (c1 c2)', 'b@x.test')


def check_comment_only_leading_space():
    r = eu.parseaddr('(onlycomment) <c@x.test>')
    return r == (' (onlycomment)', 'c@x.test') and r[0].startswith(' ')


def check_trailing_comment_rules():
    r_angle = eu.parseaddr('Name <a@x.test> (trailing)')
    r_bare = eu.parseaddr('a@x.test (c)')
    return r_angle == ('Name', 'a@x.test') and r_bare == ('c', 'a@x.test')


def check_lenient_extraction_not_validation():
    r1 = eu.parseaddr('not an address')
    r2 = eu.parseaddr('<broken@example.com')
    r3 = eu.parseaddr('@x.test')
    return (r1 == ('', 'not') and '@' not in r1[1]
            and r2 == ('', 'broken@example.com')
            and r3 == ('', '@x.test'))


def check_strict_default_rejects_multi():
    sig = inspect.signature(eu.parseaddr)
    p = sig.parameters['strict']
    return (p.default is True and p.kind == inspect.Parameter.KEYWORD_ONLY
            and eu.parseaddr('a@x.test, b@x.test') == ('', '')
            and eu.parseaddr('a@x.test, b@x.test', strict=False) == ('', 'a@x.test'))


def check_strict_default_rejects_trailing_garbage():
    s1 = 'First Last <u@x.test> extra'
    s2 = 'a@x.test>'
    return (eu.parseaddr(s1) == ('', '')
            and eu.parseaddr(s1, strict=False) == ('First Last', 'u@x.test')
            and eu.parseaddr(s2) == ('', '')
            and eu.parseaddr(s2, strict=False) == ('', 'a@x.test'))


def check_getaddresses_multi_header_exact():
    r1 = eu.getaddresses(['"A, B" <a@x.test>, c@x.test', 'B <b@x.test>'])
    r2 = eu.getaddresses([])
    return (r1 == [('A, B', 'a@x.test'), ('', 'c@x.test'), ('B', 'b@x.test')] and r2 == [])


def check_getaddresses_folded_line():
    r = eu.getaddresses(['"A, B" <a@x.test>, c@x.test\r\n\t, B <b@x.test>'])
    return r == [('A, B', 'a@x.test'), ('', 'c@x.test'), ('B', 'b@x.test')]


def check_getaddresses_empty_item_slot():
    r1 = eu.getaddresses(['A <a@x.test>', '', 'B <b@x.test>'])
    r2 = eu.getaddresses(['', 'a@x.test'])
    r3 = eu.getaddresses(['   '])
    return (r1 == [('A', 'a@x.test'), ('', ''), ('B', 'b@x.test')]
            and r2 == [('', ''), ('', 'a@x.test')]
            and r3 == [('', '')]
            and all(addr != '' for _name, addr in r1 if addr)
            and ('', '') in r1)


def check_strict_false_vs_true_multi_and_nested():
    s_default = eu.getaddresses(['alice@example.com <bob@example.com>'])
    s_legacy = eu.getaddresses(['alice@example.com <bob@example.com>'], strict=False)
    m_default = eu.getaddresses(['a@x.test, b@x.test'])
    m_legacy = eu.getaddresses(['a@x.test, b@x.test'], strict=False)
    return (s_default == [('', '')]
            and s_legacy == [('', 'alice@example.com'), ('', 'bob@example.com')]
            and m_default == [('', 'a@x.test'), ('', 'b@x.test')]
            and m_legacy == [('', 'a@x.test'), ('', 'b@x.test')])


CHECKS = [
    ('comment_moved_to_name_end', check_comment_moved_to_name_end),
    ('comment_only_leading_space', check_comment_only_leading_space),
    ('trailing_comment_rules', check_trailing_comment_rules),
    ('lenient_extraction_not_validation', check_lenient_extraction_not_validation),
    ('strict_default_rejects_multi', check_strict_default_rejects_multi),
    ('strict_default_rejects_trailing_garbage', check_strict_default_rejects_trailing_garbage),
    ('getaddresses_multi_header_exact', check_getaddresses_multi_header_exact),
    ('getaddresses_folded_line', check_getaddresses_folded_line),
    ('getaddresses_empty_item_slot', check_getaddresses_empty_item_slot),
    ('strict_false_vs_true_multi_and_nested', check_strict_false_vs_true_multi_and_nested),
]


def main():
    results = []
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
    if not (len(results) == 10 and all(v is True for _, v in results)):
        sys.stderr.write('failed: ' + ','.join(k for k, v in results if not v) + '\n')
        sys.exit(1)
    for k, _v in results:
        print(f'{k}=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
comment_moved_to_name_end=true
comment_only_leading_space=true
trailing_comment_rules=true
lenient_extraction_not_validation=true
strict_default_rejects_multi=true
strict_default_rejects_trailing_garbage=true
getaddresses_multi_header_exact=true
getaddresses_folded_line=true
getaddresses_empty_item_slot=true
strict_false_vs_true_multi_and_nested=true
```

注释处理规则比直觉里的「删掉括号注释」复杂得多。`comment_moved_to_name_end=true` 验证夹在显示名中间的注释不是原地保留也不是简单删除：输入 Alice 加括号注释加 Smith 的尖括号地址，返回的显示名变成先写单词 Smith 前的 Alice 与 Smith 连起来，再把括号注释放到末尾；两个注释的例子返回显示名把两段注释文本合并进一对括号里放在末尾，两段注释内部之间用一个空格连接。`comment_only_leading_space=true` 测只有注释没有任何普通名字单词的输入，结果精确为前导空格再接括号注释的字符串——名字部分开头带一个空格。这说明注释被收集后统一拼到由空格连接的名字词序列后面，拼接前无条件加了一个分隔空格，名字词序列为空时分隔空格就留在了开头；如果业务要把显示名直接展示给用户，最好对 realname 做一次 strip 去掉这个边界空格。`trailing_comment_rules=true` 对比尖括号之后尾随注释与裸地址尾随注释的差异：Name 尖括号地址后面再跟括号注释时，尖括号后的注释被直接忽略丢弃，返回显示名只有 Name；而裸邮箱不带尖括号后接括号注释时，注释文字被当成了显示名，且返回时不再带外层圆括号，显示名就是注释内文字本身。同一个注释放在尖括号内外或有无尖括号，解析结果完全不同。

宽松提取的几条结果提醒为什么 parseaddr 不能当验证器用。`lenient_extraction_not_validation=true` 测三种明显畸形的输入：不含 at 符号且带空格的普通英文短语被解析成地址字段为第一个单词的二元组，返回的地址片段里连 at 字符都没有；左尖括号没有闭合的输入照样把尖括号后的邮箱字符串抽出来返回；只有 at 加域名而本地部分为空的字符串，默认 strict 下也返回地址为 at 开头的非空字符串。这三种情况下返回的二元组第二项都不为空，所以代码里 if addr: 只能排除完全解析失败的空值，不能证明这是可投递邮箱，后续必须加自己的格式检查。

strict 关键字参数在 Python 3.13 默认开启，这一事实直接改变多地址输入的结果。`strict_default_rejects_multi=true` 通过 inspect 反射确认函数签名里 strict 是 KEYWORD_ONLY 关键字专用参数且默认值是 True，不能作为第二个位置参数传入。同一输入 a 与 b 两个邮箱逗号分隔时，默认 strict 为 True 返回空二元组而不是第一个地址；显式传 strict 为 False 走兼容旧行为的解析器，才返回第一个地址而悄悄丢弃第二个。`strict_default_rejects_trailing_garbage=true` 再验证两类畸形后缀：尖括号地址后多出无关英文单词，以及地址后多出未配对的右尖括号，在 strict 为 True 下都返回空二元组，而在 strict 为 False 下前者仍能提取显示名和邮箱、后者也照样抽出邮箱字符串。这说明 strict 为 True 主要收紧了地址数量和尾部结构完整性校验，但对前一组缺 at、缺本地部分、裸词等输入依然宽松，严格模式与邮箱语法合法性是两个维度。

getaddresses 的四条结果展示多值头部解析在理想输入与脏输入下的差异。`getaddresses_multi_header_exact=true` 把带引号逗号名字和裸地址混排的第一行以及简单显示名的第二行一起传入，返回精确的三个二元组：第一行按分隔逗号拆成两个地址，引号内的逗号没有被误拆；第二行显示名正确提取。`getaddresses_folded_line=true` 把折叠空白（CRLF 加制表符）和多地址写在同一个字符串元素里传入，返回结果与拆成多行列表完全一致，证明底层解析器会先规范化头部折行。`getaddresses_empty_item_slot=true` 检查列表里出现空字符串元素的情形：有效地址中间夹一个空字符串元素时，结果长度仍是三项，但中间那一项是显示名与地址全空的二元组；空字符串排在首位时结果首项同样是空二元组再接有效地址；而只含空白字符的单元素列表返回只含一个空二元组的列表。因此遍历 getaddresses 结果时既不要用 len 结果等于输入地址数来反推成功，也要把地址为空的二元组过滤掉。最后 `strict_false_vs_true_multi_and_nested=true` 对比嵌套畸形地址写法：一个邮箱写在另一个尖括号邮箱前面的字符串，默认 strict 为 True 返回只含一个空二元组的列表（安全失败），strict 为 False 则拆成两个地址；而普通两个合法地址逗号分隔的正常列表在两种模式下都能得到两个正确地址。这体现了 strict 为 True 的设计取向：遇到结构歧义宁可整项返回空占位也不输出可能错误的拆分列表。

## 注意事项与适用边界

- 判断时区用 utcoffset() is not None，别用真值判断，因为 timedelta(0) 布尔为假；无时区字符串返回 naive 对象，不能直接和带时区时间比较。
- format_datetime 的 usegmt 为 True 要求 dt.tzinfo 等于 timezone.utc，自定义偏移为零的 tzinfo 子类也会抛 ValueError；格式化 naive 对象默认输出负零后缀。
- parsedate 返回普通九元组且后三项恒为占位值零一负一，失败返回 None 不抛异常；需要时区与报错语义的调用方应优先用 parsedate_to_datetime。
- parseaddr 与 getaddresses 在 Python 3.13 默认 strict 为 True，但仍会抽出非邮箱片段；解析结果需过滤空二元组并额外校验地址格式，多地址头优先用 getaddresses。

