---
title: 'uv venv：极速创建 Python 虚拟环境并指定 Python 版本'
slug: uv-venv-create-activate
summary: 'uv venv --python 3.13 .venv 毫秒级创建虚拟环境，版本管理一步搞定。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['python', 'uv', 'dev-env']
---

习惯了 `uv` 的速度后，再用 `python -m venv` 就会觉得等得有点久了。`uv venv` 不仅创建快，还能在你本机没有装某个 Python 版本时**自动下载 uv 托管的 Python 解释器**并用它来建虚拟环境，不用去 python.org 手动下载安装包。

## 常用命令

```bash
# 1. 在当前目录创建名为 .venv 的虚拟环境（默认用 uv 找到的最新/已配置 Python）
uv venv

# 2. 指定 Python 版本（本机没有该版本时，uv 会自动下载受管理的 CPython）
uv venv --python 3.13 .venv
uv venv --python 3.12 .venv

# 3. 激活虚拟环境（Windows PowerShell 与 macOS/Linux 路径不同）
# Windows PowerShell:
.venv\Scripts\Activate.ps1
# macOS / Linux / WSL:
source .venv/bin/activate

# 4. 不激活直接在虚拟环境里执行命令（推荐在脚本和自动化里这么写）
uv run python -c "import sys; print(sys.prefix)"
```

## 实测记录：`uv venv` 创建环境输出的三行提示

在空目录里执行 `uv venv --python 3.13 .venv` 指定用 Python 3.13 创建虚拟环境，uv 会在毫秒到秒级完成，并打印出解释器版本、创建位置与激活命令路径。本机真实输出如下：

```powershell
uv venv --python 3.13 .venv
```

```text
Using CPython 3.13.3
Creating virtual environment at: D:/Cache/temp/dt-shots-29/uv-venv-bash/.venv
Activate with: D:\Cache\temp\dt-shots-29\uv-venv-bash\.venv\Scripts\activate
```

![uv venv：极速创建 Python 虚拟环境并指定 Python 版本 终端实测输出截图](/images/uv-venv-create-activate-output.png)

这三行输出其实把新手的三个疑问全解答了：

1. **`Using CPython 3.13.3`**：你指定的是主版本 `3.13`，uv 自动选择它管理的 3.13 系列里的具体补丁版本（本机这里是 `3.13.3`；本机 PATH 里另外装的系统 Python 是 `3.13.10`，两者互不干扰）。如果你指定 `--python 3.12` 而本机没装，uv 还会自动下载受管理的 CPython 3.12 再建环境；
2. **`Creating virtual environment at: ...`**：明确告诉你 `.venv` 文件夹建在了哪里（如果指定了相对路径 `.venv` 就是当前目录下的 `.venv`）；
3. **`Activate with: ...\Scripts\activate`**：给出了当前平台对应的激活脚本路径——Windows 上是 `.venv\Scripts\activate`（PowerShell 执行 `Activate.ps1`，CMD 执行 `activate.bat`），macOS / Linux / WSL 上是 `source .venv/bin/activate`。

一个和传统 `python -m venv` 最大的区别要提醒：**`uv venv` 创建的虚拟环境默认不装 pip**（它是精简环境，包安装直接用 uv 更快）。所以激活之后直接敲 `pip install requests` 可能提示 `pip` 不是内部或外部命令，正确做法是用 uv 自己的 pip 兼容接口往当前激活的 `.venv` 装包：

```bash
uv pip install requests    # 自动识别当前激活的 .venv 或当前目录的 .venv 环境
uv pip list                # 查看装好的包
```

或者用不激活项目的推荐方式——直接让 `uv run` 代管环境执行（`uv run python main.py`，前提是目录下有 `pyproject.toml` 走 `uv add` 项目管理流程）。如果目录里已有旧的 `.venv` 想换版本重建，加 `--clear` 参数（`uv venv --python 3.12 --clear`）能干净清空旧目录重建，避免旧包残留。

## 在 uv 创建的 venv 里装包：uv pip 与 uv add 怎么选

`uv venv` 建出来的环境**默认不带 pip**（它是精简极速环境，uv 用自己的安装器替代 pip）。激活后直接用 pip 可能会提示找不到命令，要用 uv 自家的 pip 兼容接口或项目管理命令：

- **方式 A：用 `uv pip install` 往虚拟环境装包**（像传统 pip 用法，适用于没有 `pyproject.toml` 的纯脚本项目）：
  ```bash
  uv pip install requests
  # uv pip list 查看当前环境装了哪些包
  uv pip list
  ```
  uv 会自动检测当前目录下的 `.venv` 环境（或已激活的虚拟环境）并把包装进里面。如果检测到不在虚拟环境，它会提示 `No virtual environment found` 提醒你先用 `uv venv` 建环境（或确认要往系统环境装加 `--system`）。

- **方式 B：用 `uv add` / `uv run` 走标准项目管理流程**（适用于有 `pyproject.toml` 的项目）：
  ```bash
  uv init my-project          # 初始化一个新项目（生成 pyproject.toml）
  cd my-project
  uv add requests             # 把依赖写进 pyproject.toml 并自动同步进 .venv
  uv run python main.py       # 确保 .venv 依赖齐全后运行脚本（不用手动 activate）
  ```

## 实用提示与排坑

- **避免缓存与权限困扰**：uv 创建的 Python 解释器本体统一存在用户目录缓存里（例如 `~\AppData\Roaming\uv\python\...`），多个项目的 `.venv` 只是软链接/引用同一个 Python 解释器二进制，**省磁盘且秒级创建**。别手动移动或删除 `AppData` 下 uv 的 Python 目录，否则所有关联虚拟环境都会失效。
- **PowerShell 激活策略报错**：Windows PowerShell 默认禁止执行 `.ps1` 时，执行 `Set-ExecutionPolicy -Scope Process Bypass` 临时放行当前窗口，或者干脆不激活、直接用 `uv run <命令>` / `<路径>\.venv\Scripts\python.exe` 运行。
- **切换已有项目 Python 版本**：如果项目里已经有旧的 `.venv`，直接换版本执行 `uv venv --python 3.13 --clear`（`--clear` 参数会清空并重建目标虚拟环境目录，避免旧包残留），比手动 `rm -rf .venv` 更干净，不用担心 Windows 下文件被占用删不干净。
