---
title: 'Python 把带 BOM 的 CSV 转 JSON：utf-8-sig 去除首列 BOM 字符'
slug: py-csv-json-convert
summary: 'Excel 导出的 CSV 带 BOM，用 encoding=utf-8-sig 读取可去 BOM 转 JSON。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
