---
title: 'Python pathlib 读写文件与 Windows 默认 GBK 编码大坑'
slug: py-pathlib-file-ops
summary: 'pathlib 路径拼接与文件读写必显式传 encoding=utf-8，避开 GBK 报错。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['python', 'dev-env', 'troubleshooting']
---
写 Python 脚本处理文件路径时，用 `os.path.join` 拼一长串字符串加斜杠既啰嗦又容易在 Windows 反斜杠上出问题；而直接 `open('config.json', 'w').write('中文')` 在中文 Windows 上还藏着一颗大雷——**不传 `encoding` 参数时，Python 默认用系统区域编码（简体中文 Windows 是 GBK / cp936）读写文件**，一旦写入或读取 UTF-8 字符就可能报 `UnicodeEncodeError` / `UnicodeDecodeError`。

这篇用 `pathlib` 替代繁琐的 `os.path`，并实测展示 Windows 默认编码的真实坑。

## 完整示例脚本（含故意触发默认编码报错）

`demo.py` 完整内容如下（用 `pathlib` 创建多级目录、写入 UTF-8 JSON 并读回，再用不带 `encoding` 的传统 `open()` 写一个含欧元符号 `€` 的字符串测试默认编码）：

```python
import sys, locale
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
print("preferred encoding:", locale.getpreferredencoding(False))

root = Path(r".\demo-data")
sub = root / "configs" / "app.json"
sub.parent.mkdir(parents=True, exist_ok=True)
sub.write_text('{"name": "测试", "ok": true}', encoding="utf-8")

print("written:", sub.name, "| stem:", sub.stem, "| suffix:", sub.suffix)
print("read back:", sub.read_text(encoding="utf-8"))

try:
    with open(sub.parent / "bad.txt", "w") as f:
        f.write("价格: €100")  # 故意不传 encoding，使用系统默认编码
except UnicodeEncodeError as e:
    print("default open() error:", type(e).__name__, str(e)[:48])
```

在本机（Windows 11 简体中文环境，Python 3.13.10）直接运行 `python demo.py`：

```bash
python demo.py
```

```text
preferred encoding: cp936
written: app.json | stem: app | suffix: .json
read back: {"name": "测试", "ok": true}
default open() error: UnicodeEncodeError 'gbk' codec can't encode character '\u20ac' in p
```

![Python pathlib 读写文件与 Windows 默认 GBK 编码大坑 终端实测输出截图](/images/py-pathlib-file-ops-output.png)

## 实测结果解读：为什么 `€` 在 GBK 下报错而中文能写

1. **`preferred encoding: cp936`**：本机 `locale.getpreferredencoding(False)` 返回 `cp936`（简体中文 Windows 默认的 GBK 代码页）。注意中文 GBK 是覆盖常用汉字的，所以默认编码写「测试」「中文」通常不会立刻报错——**这也是为什么这个坑平时潜伏着很难发现**；一旦碰到 GBK 字符集之外的符号（如欧元符号 `€`，Unicode 码位 `\u20ac`），GBK 表里没这个字符，立刻抛出 `UnicodeEncodeError: 'gbk' codec can't encode character '\u20ac'`。
2. **UTF-8 显式写入完全正常**：`sub.write_text(..., encoding="utf-8")` 写入的 JSON 含中文 `"测试"`，用 `read_text(encoding="utf-8")` 原样读回没有任何乱码。
3. **`pathlib` 的路径与属性链式操作**：`root / "configs" / "app.json"` 用 `/` 运算符拼路径（在 Windows 上自动用 `\`、在 Linux/macOS 上用 `/`），`mkdir(parents=True, exist_ok=True)` 一次建好父级子级目录（`parents=True` 补建缺失的父目录，`exist_ok=True` 已存在不报错）；`sub.name`（`app.json`）、`sub.stem`（`app`，去后缀名）、`sub.suffix`（`.json`，带点后缀）取属性直接了当。

## 三种解决办法（按推荐顺序）

- **方法一（最推荐，代码级根治）**：所有 `open()`、`Path.read_text()`、`Path.write_text()` 都**显式写上 `encoding="utf-8"`**。无论是读别人给的 UTF-8 文件还是写文件，行为在任何操作系统上都一致，不靠猜。
- **方法二（全局运行级别开启 Python UTF-8 模式）**：运行时加 `-X utf8` 参数或设环境变量 `PYTHONUTF8=1`，让 Python 在进程内强制把默认文本编码切换成 UTF-8：
  ```powershell
  python -X utf8 demo.py
  # 或在 PowerShell 临时设置环境变量后再运行：
  $env:PYTHONUTF8 = "1"; python demo.py
  ```
- **注意 `utf-8` 与 `utf-8-sig` 的区别**：读 UTF-8 文件时如果文件开头带 BOM（常见于 Windows 记事本或 Excel 另存的文件），用 `encoding="utf-8"` 会把 BOM 当成普通字符留在第一行/第一个键名里（关于 BOM 的完整实测见本站 [Python 处理带 BOM 的 CSV 转 JSON](/tips/py-csv-json-convert/)，那篇专门演示了 `utf-8-sig` 的用法）。

另外判断路径类型时用 `.exists()`、`.is_file()`、`.is_dir()`，查找匹配文件用 `.glob('*.json')`（只搜当前层）或 `.rglob('*.json')`（递归搜所有子目录），返回的都是 `Path` 对象可直接继续用 `/` 拼接和链式调用。
