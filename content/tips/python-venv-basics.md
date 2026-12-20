---
title: 'Python venv：创建虚拟环境并确认没有装错解释器'
slug: python-venv-basics
summary: 'python -m venv .venv 创建隔离环境，用 sys.prefix 对比确认装进了正确的环境。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['python', 'dev-env']
---

Python 项目第一步都是建虚拟环境（venv），但用 Windows 自带 `python`、Microsoft Store 版 Python、`uv` 装的 Python 时，命令行里直接敲 `python` 到底指向哪个解释器经常让人搞混——最后把依赖装到了全局 Python 里，项目环境照样报错缺包。

## 最基础的四步流程

```powershell
# 1. 用当前 python 创建虚拟环境目录 .venv
python -m venv .venv

# 2. 激活它（Windows PowerShell 用下面这条；CMD 用 .venv\Scripts\activate.bat）
.\.venv\Scripts\Activate.ps1

# 3. 确认现在用的 python 路径确实在项目目录里
python -c "import sys; print('exe:', sys.executable); print('prefix:', sys.prefix); print('base:', sys.base_prefix)"

# 4. 在这个环境里安装项目依赖（pip 会自动装进这个 venv）
python -m pip install requests
```

第 3 步这三行输出是判断「环境有没有生效」的黄金标准：
- **`sys.executable`** 应该指向你项目里的 `...\.venv\Scripts\python.exe`；
- **`sys.prefix`** 应该指向项目里的 `...\.venv` 目录；
- **`sys.base_prefix`** 永远指向底层**真正的 Python 安装目录**（不带 `.venv` 的路径）。

只要 `sys.prefix` 和 `sys.base_prefix` 相等，就说明你**根本没进虚拟环境**，而是还在用全局 Python！

## 本机实测输出

我们在临时目录用 `python -m venv pyvenv` 创建了一个虚拟环境（本机 `python --version` 为 `Python 3.13.10`），然后直接调用该 venv 目录下的 `python.exe`（Windows 下 venv 的解释器在 `Scripts\` 子目录，不在 `bin\`）运行检查命令：

```text
Python 3.13.10
prefix= D:\Cache\temp\tmp.qeTAcs7HQw\pyvenv
base_prefix= C:\Users\justj\AppData\Local\Programs\Python\Python313
```

可以看到 `prefix` 变成了临时目录下的 `pyvenv`，而 `base_prefix` 才是系统全局的 `...\Python313`——两者干净分离，包目录互不影响。

## Windows 激活脚本被 PowerShell 策略拦截怎么办

Windows 上激活虚拟环境最常遇到的问题不是命令错了，而是 PowerShell 报红字：

> `Activate.ps1 无法加载，因为在此系统上禁止运行脚本。`（`PSSecurityException / UnauthorizedAccess`）

原因是 Windows 默认执行策略（`Restricted` 或组策略限制）拦截本地 `.ps1` 脚本运行。

**几种解决方式（按推荐程度排序）**：

1. **只对当前 PowerShell 窗口临时放开本次运行权限**（关闭这个窗口就失效，最安全，不动永久系统策略）：
   ```powershell
   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
   .\.venv\Scripts\Activate.ps1
   ```
2. **不激活也能用（个人最推荐的偷懒又稳妥法）**：直接调用 venv 里的 `python.exe` 执行你的脚本或装包，不用改任何执行策略，也绝不会串错环境：
   ```powershell
   .\.venv\Scripts\python.exe -m pip install requests
   .\.venv\Scripts\python.exe main.py
   ```
   这也是 CI 脚本和 Makefile 里推荐的写法——写全路径比依赖「激活状态」可靠得多。
3. **在 CMD 里操作**：`cmd` 下用的是 `.bat` 批处理激活脚本，不受 PowerShell `.ps1` 策略限制：
   ```bat
   .venv\Scripts\activate.bat
   ```

## 退出与删除虚拟环境

- 如果执行了激活，在命令行输入 `deactivate` 即可退出当前虚拟环境（命令提示符前的 `(.venv)` 前缀会消失）。
- 不想用某个虚拟环境了，**直接删掉 `.venv` 文件夹就行**，不需要「卸载」。虚拟环境目录里的 `pyvenv.cfg` 记录了它基于哪个基础解释器创建，删掉它不会影响全局 Python 一根毫毛。

## 和 `uv venv` 的区别

标准库 `venv` 是 Python 自带的，哪里都能用，首次创建大约需要 1–2 秒并联网下载 pip（或拷贝 ensurepip 轮子）；如果你电脑装了 `uv`，用 `uv venv` 创建通常只要零点零几秒（本机实测秒建），详细用法见本站的 [uv venv 创建虚拟环境与版本指定](/tips/uv-venv-create-activate/)。
