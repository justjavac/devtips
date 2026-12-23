---
title: 'Python 把带 BOM 的 CSV 转 JSON：utf-8-sig 去除首列 BOM 字符'
slug: py-csv-json-convert
summary: 'Excel 导出的 CSV 带 BOM，用 encoding=utf-8-sig 读取可去 BOM 转 JSON。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['python', 'json']
---
同事发来一份 Excel 另存为「UTF-8 CSV」的表格让你转成 JSON 接口数据，写了个 10 行脚本用 `csv.DictReader` 读出来转成 `json.dumps`——结果后端报错：第一个字段名匹配不上！打印出来一看，明明 CSV 里叫 `姓名` 的列，字典里的键却变成了看不见的怪东西。

这不是 Python 的 bug，而是踩中了 Windows Office Excel 导出 UTF-8 CSV 时的一个固定行为：**Excel 会在文件开头写入一个 UTF-8 BOM（字节序标记 `EF BB BF`）**，用普通 `utf-8` 编码读取时，这个 BOM 不会被剥离，而是变成第一个列名前面的隐藏字符 `\ufeff`。

## 完整实测脚本：同一份 BOM CSV 对比两种读法

新建 `csv_demo.py`，完整代码如下：

```python
import csv, json
from pathlib import Path

p = Path("export.csv")
# 构造与 Excel「另存为 UTF-8 CSV」字节格式一致的文件（开头 EF BB BF 即 BOM）
p.write_bytes(b'\xef\xbb\xbf' + "姓名,城市\n张三,北京\n李四,上海\n".encode("utf-8"))

# 读法 1：普通 utf-8
with open(p, encoding="utf-8", newline="") as f:
    r1 = list(csv.DictReader(f))
print("utf-8 keys:", [k for k in r1[0].keys()])

# 读法 2：utf-8-sig（读取时自动剥离 BOM）
with open(p, encoding="utf-8-sig", newline="") as f:
    rows = list(csv.DictReader(f))
print("utf-8-sig keys:", list(rows[0].keys()))

# 转为带缩进、保留中文原字的 JSON 字符串
print("JSON output:")
print(json.dumps(rows, ensure_ascii=False, indent=2))
```

在本机 Python 3.13.10 下运行的真实输出如下（为保证显示清晰，本演示在开头加了一行 `sys.stdout.reconfigure(encoding="utf-8")` 让终端按 UTF-8 输出中文）：

```bash
python csv_demo.py
```

```text
utf-8 keys: ['\ufeff姓名', '城市']
utf-8-sig keys: ['姓名', '城市']
JSON output:
[
  {
    "姓名": "张三",
    "城市": "北京"
  },
  {
    "姓名": "李四",
    "城市": "上海"
  }
]
```

![Python 把带 BOM 的 CSV 转 JSON：utf-8-sig 去除首列 BOM 字符 终端实测输出截图](/images/py-csv-json-convert-output.png)

## 为什么 `utf-8` 的键名显示成了 `['\ufeff姓名', '城市']`

注意第一行输出：Python 在打印列表时会对字符串调用 `repr()`（转成开发者可读的字符串字面量），不可见的 Unicode 控制字符会被显示成转义形式——BOM 字符（Unicode 码位 `U+FEFF`）因此被显示成了**字面文本 `\ufeff`**。

所以虽然你在控制台看到了 `\ufeff` 这几个可见字母，但**字符串里实际存的是那 1 个 BOM 字符加上「姓名」两个字**（字符长度比正常 `'姓名'` 多了 1）。后果就是：

- 后续代码写 `row['姓名']` 时直接抛 `KeyError: '姓名'`（因为字典里真正的键是 `'\ufeff姓名'`）；
- 更坑的是**肉眼看第一行 `'姓名'` 觉得完全正常**，很容易怀疑人生查半天。

而改用 `encoding="utf-8-sig"` 后，输出变成了干净的 `['姓名', '城市']`——`utf-8-sig` 编码器在读入时会检测并自动吃掉文件开头的 BOM（如果文件开头恰好没有 BOM，它也不会报错，会正常当普通 UTF-8 读）。**因此读外部 CSV/文本文件时，无脑优先写 `encoding="utf-8-sig"` 是最省心的防御性写法**。

## `csv` 与 `json` 参数里的其他必知细节

### 1. 打开 CSV 一定加 `newline=""`

`open(p, encoding="utf-8-sig", newline="")` 中的 `newline=""` 是 Python 官方 `csv` 文档明确要求写的参数：让文件以「通用换行关闭转换」方式交给 `csv` 模块自己处理换行（`\r\n`），防止 Windows 下引号内嵌换行的单元格被多切出一行或行尾多空行。

### 2. `json.dumps` 的 `ensure_ascii=False` 与缩进

默认不加参数 `json.dumps(rows)` 会输出 `"\u59d3\u540d"` 这样的 Unicode 转义 ASCII（为了兼容老系统，但人根本没法直接看）：

- **`ensure_ascii=False`**：保留中文原字符直接输出 `"姓名": "张三"`，对人类可读、文件体积也更小；
- **`indent=2`**：按 2 个空格缩进美化成多行（上图效果）；如果想压缩成一行网络传输用，去掉 `indent` 或写 `indent=None, separators=(',', ':')` 紧凑输出即可。

如果要直接把结果落盘为 `.json` 文件，用 `Path("out.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")` 写出去就是干净的 UTF-8 无 BOM JSON（兼容所有 JSON 解析器）。

### 3. 如果文件本身就是 GBK 编码的 Excel CSV 呢？

老版本 Excel（或中文 Windows 另存为「CSV（逗号分隔）（*.csv）」不带 UTF-8 字样的选项）默认导出的是 **GBK/ANSI 编码**而非 UTF-8。这时用 `utf-8` 或 `utf-8-sig` 读会直接报 `UnicodeDecodeError: 'utf-8' codec can't decode byte ...`。这时改用 `encoding="gbk"` 读取即可，或者用 Python 3.11+ 内置的简单探测试一下（更通用的项目会引入 `charset-normalizer` 库自动识别编码，小脚本根据文件来源选 `gbk` / `utf-8-sig` 基本够用）。

## 常见报错与排查对照

CSV 转 JSON 真正的坑不是编码那一行，而是把「Excel 单元格文本」当「程序类型」处理后造成的静默变形，以及重复表头覆盖：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| KeyError 或第一列键名带 \ufeff，只在 Excel 另存的 CSV 上出现 | Excel 另存为 UTF-8 CSV 时文件开头有 EF BB BF 的 BOM，用普通 utf-8 读会把 BOM 留在第一列字段名里 | 统一首选 encoding='utf-8-sig' 读取（无 BOM 的 UTF-8 文件也能正常用 utf-8-sig 读，向下兼容） |
| 工号、手机号、订单号前面补的 0 全部消失了（007 变 7、00123 变 123） | 转换脚本对所有看起来像数字的字符串无脑做 int()/float() 转换 | 像工号、手机号、邮编、编号这类「标识符列」强制保留为字符串；通用转换器应把前导非零之外带 0 开头的纯数字（如 007）也识别为代码字符串保留 |
| 中文备注里含英文逗号或换行，转出来的列全错位或行数变多 | CSV 规范里含逗号、双引号、换行的字段必须用双引号包起来且换行属于字段内容，不能按 split(',') 或 splitlines() 切文件 | 永远用标准库 csv.reader / DictReader 并加 newline='' 打开文件，它会正确处理引号包裹的多行单元格和转义双引号 |
| 两个同名列（例如表头写了两次「金额」）转 JSON 后只剩一个值，前一列数据悄悄丢了 | csv.DictReader 把每行组装成 dict，重复键名在字典里后面的值直接覆盖前面的值，不抛任何异常 | 对来源不受控的表头先做重名检查并自动改名（如「金额_2」），或改用 csv.reader 按列索引取数并核对 len(row) 是否等于表头长度 |
| 中文 Windows 上导出的 CSV 既不是 UTF-8 也不是 UTF-8 BOM，报 UnicodeDecodeError 后乱换编码 | 中文版 Excel 默认「CSV（逗号分隔）」导出的是 ANSI 本地代码页（简体中文 Windows 上是 GBK/cp936）而不是 UTF-8 | 做解码回退链：先 utf-8-sig 尝试，捕获 UnicodeDecodeError 再退到 gb18030（GBK 超集）并打印实际使用的编码；也可用 chardet 等库辅助但优先受控回退 |

## 进阶实战：编码自动回退、防前导零丢失与重复表头保护

这段脚本把上面提到的四类真实 Excel 事故放在同一个转换函数里处理：UTF-8 BOM、GBK（无 BOM 的中文 ANSI CSV）、引号内逗号+换行+双引号转义、重复表头，外加工号 `'007'` 与数值 `'12'` 的类型区分。每一步都用断言验证解析后的精确 Python 对象。

```python
import csv
import json
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")


def read_csv_robust(path):
    enc_used = None
    last_err = None
    for enc in ("utf-8-sig", "gb18030"):
        try:
            with open(path, "r", encoding=enc, newline="") as f:
                rows = list(csv.reader(f))
            enc_used = enc
            break
        except UnicodeDecodeError as e:
            last_err = e
    if enc_used is None:
        raise last_err

    raw_headers = rows[0]
    headers = []
    seen = {}
    for i, h in enumerate(raw_headers):
        clean = h.strip() or f"col_{i}"
        seen[clean] = seen.get(clean, 0) + 1
        final_name = clean if seen[clean] == 1 else f"{clean}_{seen[clean]}"
        headers.append(final_name)

    out = []
    for r in rows[1:]:
        if not r:
            continue
        padded = r + [""] * (len(headers) - len(r))
        rec = {}
        for h, v in zip(headers, padded):
            v = v.strip()
            is_leading_zero_code = len(v) > 1 and v.startswith("0") and v[1].isdigit()
            if is_leading_zero_code:
                rec[h] = v
            elif v.isdigit():
                rec[h] = int(v)
            elif _is_float(v):
                rec[h] = float(v)
            else:
                rec[h] = v
        out.append(rec)
    return enc_used, headers, out


def _is_float(s):
    if not s:
        return False
    try:
        float(s)
        return True
    except ValueError:
        return False


with tempfile.TemporaryDirectory() as td:
    td = Path(td)

    bom_csv = td / "excel_utf8_bom.csv"
    text = '工号, 部门 ,备注\n"007","研发,平台","包含换行\n第二行与""引号"""\n"12","测试","普通备注"\n'
    bom_csv.write_bytes(b"\xef\xbb\xbf" + text.encode("utf-8"))

    gbk_csv = td / "excel_ansi_gbk.csv"
    gbk_csv.write_bytes("编号,城市,姓名\nA01,北京,张三\nB02,上海,李四\n".encode("gbk"))

    dup_csv = td / "dup_header.csv"
    dup_csv.write_text("项目,金额,金额\nA,10,20\n", encoding="utf-8")

    enc1, h1, r1 = read_csv_robust(bom_csv)
    print(f"file1 encoding={enc1} headers={json.dumps(h1, ensure_ascii=False)}")
    print(f"file1 row0={json.dumps(r1[0], ensure_ascii=False)}")
    assert enc1 == "utf-8-sig" and h1 == ["工号", "部门", "备注"]
    assert r1[0]["工号"] == "007" and r1[1]["工号"] == 12
    assert "\n" in r1[0]["备注"] and '""' not in r1[0]["备注"] and '"引号"' in r1[0]["备注"]
    assert r1[0]["部门"] == "研发,平台"

    enc2, h2, r2 = read_csv_robust(gbk_csv)
    print(f"file2 encoding={enc2} rows={len(r2)} first={json.dumps(r2[0], ensure_ascii=False)}")
    assert enc2 == "gb18030" and len(r2) == 2 and r2[0]["城市"] == "北京"

    import io
    with open(dup_csv, "r", encoding="utf-8", newline="") as f:
        naive = list(csv.DictReader(f))[0]
    print(f"dictreader_3_cols_collapsed_to_dict_keys={len(naive)} value_of_金额={naive['金额']} (前面的金额被后者覆盖)")
    enc3, h3, r3 = read_csv_robust(dup_csv)
    print(f"dedup_headers={h3} row={r3[0]}")
    assert len(naive) == 2 and naive["金额"] == "20"
    assert h3 == ["项目", "金额", "金额_2"] and r3[0]["金额"] == 10 and r3[0]["金额_2"] == 20

    out_json = td / "out.json"
    out_json.write_text(json.dumps(r1, ensure_ascii=False, indent=2), encoding="utf-8")
    loaded = json.loads(out_json.read_text(encoding="utf-8"))
    assert loaded == r1
    print("ALL_ASSERTIONS_PASSED")
```

在 Python 3.13.10 (Windows)（标准库 csv / json，UTF-8 输出已显式重配） 下完整执行上面脚本并跑完全部检查项，退出码 0；实际屏幕输出如下所示：

```text
file1 encoding=utf-8-sig headers=["工号", "部门", "备注"]
file1 row0={"工号": "007", "部门": "研发,平台", "备注": "包含换行\n第二行与\"引号\""}
file2 encoding=gb18030 rows=2 first={"编号": "A01", "城市": "北京", "姓名": "张三"}
dictreader_3_cols_collapsed_to_dict_keys=2 value_of_金额=20 (前面的金额被后者覆盖)
dedup_headers=['项目', '金额', '金额_2'] row={'项目': 'A', '金额': 10, '金额_2': 20}
ALL_ASSERTIONS_PASSED
```

看第 1 组和第 2 组输出：`007` 被完整保留成字符串 `'007'`，而第 2 行的 `'12'` 被正常识别为整数 `12`——这就是「前导零编码保护」规则的作用。备注字段里的换行符 `\n` 和引号 `「引号」` 经 `csv.reader` 读取后原样保留在字符串内，没有被拆成两行或列错位。第 2 个文件 `excel_ansi_gbk.csv` 的 UTF-8 解码失败后回退到了 `gb18030` 成功读出 2 行中文（`encoding=gb18030`）。最有冲击力的是倒数第二行对照：同一个 3 列 CSV（`项目,金额,金额`），`csv.DictReader` 解析后字典只剩 **2 个键**（`dict_keys=2`），`金额` 的值直接变成了后一列的 `20`，前一行 `10` 无声丢失！而经过去重表头函数处理后得到 `['项目', '金额', '金额_2']`，两列金额 `10` 和 `20` 都完整保留。最后转成 JSON 字符串再读回也断言了与 Python 列表完全相等。

## 实战中的取舍与相邻方案

Excel 导出的 CSV 转 JSON 有两大暗礁：一是字节编码（BOM/GBK），二是「字符串转类型」时把编号前导零吃掉。

- 输入来源是中文版 Excel 另存的 CSV：读取时写 `utf-8-sig` 去 BOM 并保留 `newline=""`；遇到纯 ANSI/GBK 老导出文件再回退 `gb18030`，并在日志里说明用了哪种编码。
- 表头里有空格或重复列名（如两列都叫「备注」）：先用 `csv.reader` 拿原始行做列名清洗和重名去重，不要直接用 `DictReader` 导致后面的重复键把前面数据静默覆盖。
- 包含工号、订单号、手机号、邮政编码列：强制按字符串保留（哪怕全是数字，像 `007` 这种带前导零的更不能转 int），只对明确的数量、金额字段做数值转换。
- 输出的 JSON 要给程序接口消费：统一 `ensure_ascii=False` 写 UTF-8（无 BOM）文件；若只是给 Excel 里再打开 JSON 片段看中文，另说。
