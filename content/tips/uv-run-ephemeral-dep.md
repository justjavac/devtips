---
title: 'uv run --with：不建项目不装环境，临时带依赖跑 Python 脚本'
slug: uv-run-ephemeral-dep
summary: 'uv run --with 包名 python 脚本.py 自动准备临时隔离依赖环境并直接执行。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['python', 'uv', 'cli']
---

看到网上一段 10 行的 Python 小脚本，用的第三方库是你本地没装的（比如 `requests`、`packaging`、`rich`）。为了跑这 10 行代码，专门建一个虚拟环境、激活、pip 装包、用完再删环境，很折腾；直接往全局 Python 里装，又污染了全局包版本。

`uv run --with <包名>` 就是为了这个场景设计的：**临时拉一个隔离运行环境把包安装好，跑完你的命令就结束，不污染当前项目也不污染全局 Python**。

## 基本语法

```bash
# 临时提供 packaging 包运行一段 python -c 代码
uv run --with packaging python -c "import packaging.version as v; print(str(v.parse('2.1.0')))"

# 临时提供 requests 包运行本地某个脚本文件
uv run --with requests python fetch.py

# 一次给多个临时依赖
uv run --with requests --with rich python my_script.py

# 指定具体包版本约束（用引号包住防止特殊字符问题）
uv run --with "packaging>=23" python -c "import packaging; print(packaging.__version__)"
```

## 本机实测结果

在本机 `uv 0.12.5` 下执行了第一条命令：

```bash
uv run --with packaging python -c "import packaging.version as v; print('packaging Version parsed:', str(v.parse('2.1.0')))"
```

本机真实输出：

```text
Installed 1 package in 15ms
packaging Version parsed: 2.1.0
```

可以看到整个过程只用了几十毫秒到几百毫秒（首次拉包走网络，命中 uv 缓存后安装仅耗时 **15ms**），命令结束后环境就释放了，当前项目目录下**没有生成 `.venv` 目录，也没有改动 `pyproject.toml`**（前提是你不在一个已激活的 uv 项目目录里，见下方注意事项）。

## 脚本顶部内联声明依赖（`PEP 723` 单文件脚本神器）

如果你要临时运行的是一个 50–100 行的独立 Python 脚本文件，比 `--with` 更省事的办法是 **PEP 723 内联脚本元数据**：直接在 `.py` 文件最顶部用一段特殊注释写清它依赖哪些包和需要哪个 Python 版本：

```python
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "requests>=2.31",
#   "rich",
# ]
# ///

import requests
from rich import print

resp = requests.get('https://api.github.com/zen')
print("[green]GitHub 格言：[/green]", resp.text)
```

保存为 `zen.py` 后，直接运行：

```bash
uv run zen.py
```

uv 看到文件头部这段 `/// script` 注释块，就会**自动读取 `dependencies` 列表、为它创建好专属缓存环境（并满足 `requires-python` 指定的版本要求），然后在这个环境里执行 `zen.py`**！这个文件发给别人，别人只要装了 uv 敲一句 `uv run zen.py` 就能跑，一行安装命令都不用敲。对于经常分享小工具脚本的人来说，这个功能比 `requirements.txt` 方便太多了。

## 注意事项与常见坑

- **在有 `pyproject.toml` 的项目目录里运行时**：默认情况下，`uv run` 会先检查并同步当前项目的虚拟环境（可能触发 `pyproject.toml` 里依赖的安装/同步），同时 `--with` 额外把包加进这个临时运行环境。如果你不想碰项目环境、只想完全隔离跑独立脚本，加 `--isolated`（或切到目录外的路径执行）：
  ```bash
  uv run --isolated --with requests python -c "import requests; print(requests.__version__)"
  ```
  另外 `uv run --no-project` 可以明确告诉 uv 不要查找父目录的 `pyproject.toml`，在纯独立目录测试时很有用。
- **联网要求**：第一次运行某个包（或 `--refresh` 强制刷新）时需要能访问 PyPI（或配置的镜像源）。在无法连外网的机器上首次运行没缓存过的包会失败；提前在有网机器上跑一遍预热 uv cache 后，断网环境也可以用缓存直接运行（可加 `--offline` 强制只用本地缓存）。
- **包名和导入名不同**：`--with` 后面填的是 **PyPI 发行包名**（如 `beautifulsoup4`、`Pillow`），不是你 `import` 的模块名（`bs4`、`PIL`）。写 `--with beautifulsoup4` 是对的，写 `--with bs4` 会装错包或报错。
