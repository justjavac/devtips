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

## 实测运行结果：一条命令临时带依赖运行并读取版本

直接执行 `uv run --with packaging python -c "import packaging; print('packaging version:', packaging.__version__)"`，让 uv 临时准备一个包含 `packaging` 包的 Python 环境并执行查询版本的代码。

```powershell
uv run --with packaging python -c "import packaging; print(packaging.__version__)"
```

```text
packaging version: 26.4
```

![uv run --with：不建项目不装环境，临时带依赖跑 Python 脚本 终端实测输出截图](/images/uv-run-ephemeral-dep-output.png)

运行成功返回了 `packaging version: 26.4`（打印的库版本与依赖解析出的实际版本一致）。整个过程完成后，当前目录**没有新增 `.venv` 文件夹、没有生成或改动 `pyproject.toml`**，依赖只是存进了 uv 的全局缓存里供下次秒级复用。

如果你的场景是要发给别人一个完整的 Python 小工具脚本（几十上百行），比每次敲 `--with` 更优雅的做法是用 **PEP 723 内联依赖声明**：直接写在 `.py` 文件第一行注释里：

```python
# /// script
# requires-python = ">=3.11"
# dependencies = ["packaging>=23", "rich"]
# ///
import packaging
print(packaging.__version__)
```

保存为 `tool.py` 后别人只需要敲一句 `uv run tool.py`，uv 就会自动读取这段注释里的依赖列表和 Python 版本要求，建好隔离环境后执行脚本，连安装依赖的命令都省了。在 CI 里跑独立验证脚本或团队内部分享工具脚本时特别好用。

两个容易踩的细节：

- `--with` 后面填的是 **PyPI 包名**而不是 import 模块名（比如要写 `--with beautifulsoup4` 而不是 `--with bs4`，写 `Pillow` 而不是 `PIL`）；
- **在已有 `pyproject.toml` 的项目目录里执行时**：默认 `uv run` 会先同步项目自身的虚拟环境并叠加 `--with` 临时包；如果你不想动项目环境，加 `--isolated --no-project` 完全在独立隔离环境里运行。首次下载没缓存的包需要能访问 PyPI（或已配置的镜像源）。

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
