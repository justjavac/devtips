---
title: 给 AI 喂大表格的正确姿势：前 20 行样本 + 全量列统计（含分层抽样实测）
slug: context-large-table-truncation
summary: 实测只给前 20 行会漏掉尾部错误，改用前 N 行样本加全量列统计压缩上百倍。
category: prompting
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- prompt
- python
- troubleshooting
---

把一份几千行的 CSV 数据丢给 AI 问「数据有没有异常、整体情况怎么样」，最常见的省事做法就是复制**前 20 行**发过去。这么做比直接丢整表省 token，但有一个致命风险：**如果异常数据不在文件开头而在尾部，AI 会一本正经地告诉你「数据看起来很健康」**。

这篇用 Python 标准库构造一份前 20 行全部 `200 OK`、尾部却埋了 100 个 `500` 错误和 2000ms 高延迟的 5000 行 CSV，实测「只截前 20 行」与「前 20 行样本 + 全量列统计摘要」的巨大差异，并进一步实现「类别分层抽样」解决稀有类别在样本里看不到实例的问题。

## 操作与核心参数

给大表格做上下文摘要的核心公式：**表头 + 总行数 + 每列类型感知统计（数值列给 min/p50/p95/max/缺失数，分类列给 distinct/top 频次）+ 前 N 行样例**。注意像 HTTP `status` 这种长得像数字的状态码要显式归为分类列：

```python
CATEGORICAL_COLS = {'status', 'port', 'zip_code'}  # 编码类字段强制按类别统计频次，别算 P95！

for col in headers:
    vals = [r[col] for r in rows_all]
    non_empty = [v for v in vals if v != '']
    miss = len(vals) - len(non_empty)
    if col not in CATEGORICAL_COLS and all(is_number(v) for v in non_empty):
        # 数值列：输出 min / p50 / p95 / max / missing
        ...
    else:
        # 分类列：输出 distinct 数、缺失数与 top5 值及频次
        ...
# 最后附上样本行（前 20 行或按类别分层抽样）
```

| 摘要组件 | 作用 | 本次实测要点 |
|---|---|---|
| 总行数 `total_rows` | 告诉 AI 表格真实规模（如 `5000`），防止把 20 行样本当成全表 | 摘要里必须第一行就写明总行数，提示 AI 所有统计指标基于全量行计算 |
| 数值列统计 `min/p50/p95/max/missing` | 暴露整体分布与尾部极值、缺失值规模 | `p95` 用排序后索引 `int(0.95*(len-1))` 取分位位置（小数据集上与插值法略有差异，在摘要里固定同一种算法口径即可） |
| 分类列统计 `distinct` + `top5` 频次 | 看枚举取值是否异常、某个错误码占比多少 | 本次实测 `status` 输出 `distinct=3 ... 500:100`，直接暴露 100 个 500 错误 |
| 显式声明类别编码列 | 防止 `'200'`/`'500'` 这类数字字符串被自动识别成数值列算 `p95` | 本文第一版脚本踩过的真坑：`status` 因是数字字符串被当成数值列输出 `min=200 max=500`，修正加白名单后才正确输出频次 |
| CSV 解析用标准 `csv` 模块 | 处理带逗号、双引号、内嵌换行的字段 | 进阶实测朴素 `split(',')` 在含逗号字段的 200 行里拆错 67 行，标准 `csv` 模块错 0 行 |

## 本机实测：前 20 行全绿 vs 全表统计抓出 100 个 500 错误

基础脚本构造 5000 行 CSV：前 20 行全部是 `status=200`、低延迟的正常记录；后 4980 行里精确埋入 100 行 `status=500`、`50` 行 `404`（其中前 20 行无 404）以及 3 个空 `latency_ms` 缺失值，并在最后埋一个 `2000ms` 的最大延迟。分别计算「只取前 20 行 CSV 文本」与「全量统计摘要 + 前 20 行样本」的大小和异常检出能力。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import csv
import io
import json
import statistics


def build_rows():
    rows = []
    # First 20 rows look completely healthy (200 OK, low latency)
    for i in range(20):
        rows.append({'id': str(i), 'endpoint': '/api/list', 'status': '200', 'latency_ms': str(20 + (i % 8)), 'note': ''})
    # Remaining 4980 rows: hidden tail failures and huge latencies, with 3 missing latency values
    for i in range(20, 5000):
        is_err = ((i - 20) % 50 == 0)  # exact 100 rows (20, 70, ..., 4970) with 500, disjoint from missing indices
        st = '500' if is_err else ('404' if i % 97 == 0 else '200')
        if i in (100, 101, 102):
            lat = ''
        else:
            lat = str(2000 if i == 4999 else (15 + (i * 13) % 120))
        ep = f'/api/item/{i % 40}'
        rows.append({'id': str(i), 'endpoint': ep, 'status': st, 'latency_ms': lat, 'note': ''})
    return rows


rows = build_rows()
assert len(rows) == 5000
n500 = sum(1 for r in rows if r['status'] == '500')
missing = sum(1 for r in rows if r['latency_ms'] == '')

buf = io.StringIO()
w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()), lineterminator='\n')
w.writeheader()
w.writerows(rows)
full_csv = buf.getvalue()


def summarize(rows_all, sample_n=20):
    headers = list(rows_all[0].keys())
    lines = [f'columns: {", ".join(headers)}', f'total_rows: {len(rows_all)}']
    CATEGORICAL_COLS = {'status'}
    for col in headers:
        vals = [r[col] for r in rows_all]
        non_empty = [v for v in vals if v != '']
        miss = len(vals) - len(non_empty)
        nums = []
        is_num = bool(non_empty) and col not in CATEGORICAL_COLS
        for v in non_empty:
            try:
                nums.append(float(v))
            except ValueError:
                is_num = False
                break
        if is_num and nums:
            s = sorted(nums)
            p95 = s[int(0.95 * (len(s) - 1))]
            lines.append(f'{col} [numeric]: min={min(nums):g} p50={statistics.median(nums):g} p95={p95:g} max={max(nums):g} missing={miss}')
        else:
            counts = {}
            for v in non_empty:
                counts[v] = counts.get(v, 0) + 1
            top = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:5]
            top_str = ', '.join(f'{k}:{c}' for k, c in top)
            lines.append(f'{col} [categorical]: distinct={len(counts)} missing={miss} top5=[{top_str}]')
    sample_lines = [','.join(headers)]
    for r in rows_all[:sample_n]:
        sample_lines.append(','.join(r[h] for h in headers))
    sample_block = 'sample_first_20_rows:\n' + '\n'.join(sample_lines)
    return '\n'.join(lines) + '\n\n' + sample_block


summary = summarize(rows, 20)
head20_only = '\n'.join(full_csv.splitlines()[:21])
n500_in_head20 = head20_only.count(',500,')

status_line = [l for l in summary.splitlines() if l.startswith('status ')][0]
lat_line = [l for l in summary.splitlines() if l.startswith('latency_ms ')][0]

assert n500_in_head20 == 0 and n500 == 100 and missing == 3
assert '500:100' in status_line and 'max=2000' in lat_line and 'missing=3' in lat_line
assert len(summary) * 20 < len(full_csv)

print(f'total_rows={len(rows)} full_csv_chars={len(full_csv)} head20_csv_chars={len(head20_only)}')
print(f'error_500_count: in_first_20_rows={n500_in_head20} in_full_table={n500}')
print(f'only_first_20_rows_would_mislead=True')
print(f'stats_summary_line_status={status_line}')
print(f'stats_summary_line_latency={lat_line}')
print(f'summary_plus_sample_chars={len(summary)} reduction_ratio={len(full_csv)/len(summary):.1f}x')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
total_rows=5000 full_csv_chars=129070 head20_csv_chars=444
error_500_count: in_first_20_rows=0 in_full_table=100
only_first_20_rows_would_mislead=True
stats_summary_line_status=status [categorical]: distinct=3 missing=0 top5=[200:4850, 500:100, 404:50]
stats_summary_line_latency=latency_ms [numeric]: min=15 p50=74 p95=128 max=2000 missing=3
summary_plus_sample_chars=924 reduction_ratio=139.7x
ALL_ASSERTIONS_PASSED
```

![给 AI 喂大表格的正确姿势：前 20 行样本 + 全量列统计（含分层抽样实测） 终端实测输出截图](/images/context-large-table-truncation-output.png)

对比数字极具说服力：整表 CSV 共 `total_rows=5000`、长 `129070` 字符；只截前 20 行只有 `head20_csv_chars=444` 字符，看起来很小很省，但里面 500 错误的数量是 `in_first_20_rows=0`——如果 AI 只看这 20 行，必然得出「所有请求都是 200 成功」的错误结论。而全表真实错误数是 `in_full_table=100`！加上全量列统计摘要后，`status` 行准确写出 `distinct=3 missing=0 top5=[200:4850, 500:100, 404:50]`（`200` 共 4850 条、`500` 共 100 条、`404` 共 50 条，三者相加正好 5000），`latency_ms` 行写出 `min=15 p50=74 p95=128 max=2000 missing=3`——AI 既看到了 100 次 500 错误的规模，又看到了虽然中位数只有 74ms、但最大延迟冲到了 2000ms、且有 3 个缺失值。体积代价呢？统计摘要加 20 行样本总共只有 `summary_plus_sample_chars=924` 字符，相对整表压缩了 `reduction_ratio=139.7x`（体积缩小到原来的约千分之七），信息保真度却远超裸前 20 行。

## 常见报错与排查对照

表格上下文工程里还有几个细节容易被忽略：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把高基数字段（如 user_id、订单号、UUID）也放进分类列统计 `distinct` | 上万种不同值输出成列表会爆炸，或把 `distinct` 数字本身塞得很大 | 分类统计只输出 `distinct` 数值与 `top5` 频次（前 5 名），高基数列不在 top 列表里罗列全量值，或明确标注为 `high_cardinality` 列跳过 top 值 |
| 时间戳列是 ISO 字符串被当成分类列输出 top5，失去时间范围信息 | `2026-12-24T10:00:01Z` 每分钟都不同导致 top5 全是计数为 1 的时间点 | 对可解析时间列单独输出 `min_timestamp` / `max_timestamp`（起止时间范围）比 top5 有用得多 |
| CSV 字段里本身含逗号或引号，手写 `','.join(row)` 拼样本行导致列错位 | 样本行拼出来后列数比表头多，AI 读错字段对应关系 | 样本行也要用 `csv.writer` 序列化（带引号转义），不要偷懒手写 `','.join` |
| 小数点精度把浮点数原样 `repr` 输出成十几位小数 | 统计摘要里塞满无意义长浮点尾巴浪费 token | 数值格式化统一用 `:g` 或 `round(x, 3)` 控制有效位数（如本文 `f'{x:g}'` 输出干净紧凑） |
| 采样后把样本算出的均值当成全表均值写进摘要 | 前 20 行恰好是高峰或低谷期，样本均值偏差很大 | 摘要中明确区分「全量统计（基于 N 行）」与「样本预览（前 M 行，仅看字段格式）」两段文字标签，引导 AI 只用全量区看指标 |

## 进阶实战：分层抽样让稀有错误类别「有实例可看」与脏 CSV 解析对照

进阶脚本解决「前 20 行样本里一个 500 错误实例都没有，AI 想看具体某条 500 记录长什么样怎么办」的问题：实现按 `status` 分组的轮询分层抽样（类别内限 `per_class_cap=4`、全局样本数硬预算 `max_samples=10`），同时验证全量统计仍然基于 5000 行计算；另外构造字段内带逗号与带内嵌换行的 CSV，对比 `csv` 模块与朴素 `split` 的解析正确性。

```python
import csv
import io


def build_rows():
    rows = []
    for i in range(5000):
        st = '500' if (i >= 100 and i % 50 == 0) else ('404' if i % 200 == 1 else '200')
        lat = str(1500 + (i % 100)) if st == '500' else str(10 + (i % 40))
        rows.append({'id': str(i), 'status': st, 'latency_ms': lat, 'msg': 'fail, detail' if st != '200' else 'ok'})
    return rows


rows = build_rows()


def stratified_summary(rows_all, max_samples=10, per_class_cap=4):
    groups = {}
    for r in rows_all:
        groups.setdefault(r['status'], []).append(r)
    keys = sorted(groups.keys())
    sample = []
    offsets = {k: 0 for k in keys}
    while len(sample) < max_samples:
        added = False
        for k in keys:
            if offsets[k] < min(per_class_cap, len(groups[k])):
                sample.append(groups[k][offsets[k]])
                offsets[k] += 1
                added = True
                if len(sample) >= max_samples:
                    break
        if not added:
            break
    st_counts = {}
    for r in rows_all:
        st_counts[r['status']] = st_counts.get(r['status'], 0) + 1
    sample_st = {}
    for r in sample:
        sample_st[r['status']] = sample_st.get(r['status'], 0) + 1
    return sample, st_counts, sample_st


sample, full_counts, sample_counts = stratified_summary(rows, max_samples=10, per_class_cap=4)
sample_st_present = sorted(sample_counts.keys())
sample_500_rows = [r for r in sample if r['status'] == '500']

assert sum(full_counts.values()) == 5000
assert len(sample) == 10
assert sample_st_present == ['200', '404', '500']
assert len(sample_500_rows) == sample_counts['500'] >= 1
assert full_counts['500'] > sample_counts['500']
assert all(int(r['latency_ms']) >= 1500 for r in sample_500_rows)

# 2. Quoted CSV with commas inside fields: csv.reader vs naive split(',')
buf = io.StringIO()
w = csv.DictWriter(buf, fieldnames=['id', 'status', 'msg'], lineterminator='\n')
w.writeheader()
for i in range(200):
    msg = f'error, code={i}, detail' if i % 3 == 0 else f'ok-{i}'
    w.writerow({'id': str(i), 'status': '500' if i % 3 == 0 else '200', 'msg': msg})
csv_text = buf.getvalue()

parsed = list(csv.DictReader(io.StringIO(csv_text)))
csv_bad_rows = sum(1 for r in parsed if r['id'] is None or None in r.values() or len(r) != 3)

data_lines = csv_text.splitlines()[1:]
naive_bad_lines = sum(1 for ln in data_lines if len(ln.split(',')) != 3)
naive_misread_status_500 = sum(1 for ln in data_lines if ln.split(',')[1] == '200' and ',500' in ln)

assert len(parsed) == 200 and csv_bad_rows == 0 and naive_bad_lines > 0
# Also quoted embedded newline case
nl_csv = 'id,msg\n1,"line1\nline2"\n2,"plain"\n'
nl_parsed = list(csv.reader(io.StringIO(nl_csv)))
naive_nl_lines = len(nl_csv.strip().split('\n')) - 1
assert len(nl_parsed) == 3 and len(nl_parsed[1]) == 2 and nl_parsed[1][1] == 'line1\nline2' and naive_nl_lines == 3

print(f'stratified_sample: total_samples={len(sample)} budget_max=10 classes_present={sample_st_present} sample_class_counts={sample_counts}')
print(f'full_table_status_counts={full_counts} stats_computed_on_full_rows=True sample_500_latencies_min={min(int(r["latency_ms"]) for r in sample_500_rows)}')
print(f'csv_with_commas_200_rows: DictReader_bad_rows={csv_bad_rows} naive_split_bad_lines={naive_bad_lines}')
print(f'csv_with_embedded_newline: csv_reader_logical_rows={len(nl_parsed) - 1} naive_newline_split_rows={naive_nl_lines}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
stratified_sample: total_samples=10 budget_max=10 classes_present=['200', '404', '500'] sample_class_counts={'200': 4, '404': 3, '500': 3}
full_table_status_counts={'200': 4877, '404': 25, '500': 98} stats_computed_on_full_rows=True sample_500_latencies_min=1500
csv_with_commas_200_rows: DictReader_bad_rows=0 naive_split_bad_lines=67
csv_with_embedded_newline: csv_reader_logical_rows=2 naive_newline_split_rows=3
ALL_ASSERTIONS_PASSED
```

分层抽样部分实测：全局预算限制在 `max_samples=10` 条时，即使按类别上限算最多想拿 12 条，轮询分配器也严格停在 `total_samples=10`（`200` 类 4 条、`404` 类 3 条、`500` 类 3 条），三类全部在样本中出现（`classes_present=['200', '404', '500']`），并且抽到的 500 样本行真实带有 `latency_ms` 最小为 `1500` 的高延迟特征。而 `full_table_status_counts` 精确为 `{'200': 4877, '404': 25, '500': 98}`——三个类别总数相加 `4877+25+98=5000`（这批用另一组公式生成的数据里全表 `500` 是 98 条，与基础脚本的 100 条来自两套独立生成参数，正文与上方 adv 输出一致），同时全表 500 数量远大于样本里的 3 条，验证了统计口径没有被缩成样本口径。CSV 解析对照同样直观：200 行带英文逗号字段的 CSV 用 `csv.DictReader` 解析坏行数为 `0`，用朴素 `split(',')` 拆出 `67` 行字段数错误；带引号内嵌换行的字段用 `csv.reader` 正确还原为 `2` 条逻辑数据记录（外加表头共 3 个行对象），而按换行符硬切会错认为 `3` 条数据记录。

## 注意事项与适用边界

- 本文数值列分位数算法是排序取位近似值，对几百万行的大表计算前如需更高性能可用流式直方图分位数或先排序外存计算；统计摘要的精度对上下文诊断已经足够
- 分类列 `top5` 里的键名如果来自不可信用户输入，同样要做长度截断（如单个键值最多显示 40 字符），防止某一行塞了超长字符串把统计摘要撑爆
- 本文样本是字符数估算，实际模型 token 数还会受数字密度影响（长串随机数字 token 数偏高）；预算敏感场景可在拼好摘要后再跑一次 token/字符门禁检查
- 若数据含敏感个人信息（手机号、姓名、地址），抽样行也会把真实记录暴露给模型，抽样前对敏感列统一替换为 `<REDACTED>` 占位，统计列只保留聚合分布

