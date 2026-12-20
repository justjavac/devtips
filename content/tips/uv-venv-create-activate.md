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

## 本机实测结果

本机 `uv` 版本为 `0.12.5`。在临时目录执行指定版本创建：

```bash
uv venv --python 3.13 uvvenv
```

本机真实输出如下（非常快，通常瞬间完成）：

```text
Using CPython 3.13.3
Creating virtual environment at: D:/Cache/temp/tmp.qeTAcs7HQw/uvvenv
Activate with: D:\Cache\temp\tmp.qeTAcs7HQw\uvvenv\Scripts\activate
```

可以看到三行输出给的信息很全：

1. **`Using CPython 3.13.3`**：它实际选中的解释器是 CPython 3.13.3。注意你敲的是主版本号 `3.13`，uv 会自动挑它管理的 3.13 系列里最新的补丁版本（`3.13.3`）来解释执行；而本机系统 PATH 里另外安装的 `python --version` 是 `3.13.10`，两者互不冲突。
2. **`Creating virtual environment at: ...`**：明确告诉你虚拟环境建在了哪个目录。
3. **`Activate with: ...`**：直接给出了当前操作系统下应该用的激活脚本路径（Windows 上是 `Scripts\activate`，Linux/macOS 上会对应打印 `source .../bin/activate`）。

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
