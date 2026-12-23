---
title: 'Python venv：创建虚拟环境并确认没有装错解释器'
slug: python-venv-basics
summary: 'python -m venv .venv 创建隔离环境，用 sys.prefix 对比确认装进了正确的环境。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 实测记录：用 `prefix` 与 `base_prefix` 确认环境真的隔离了

创建好 `.venv` 后，直接调用它里面的 `python.exe` 打印 `sys.prefix` 和 `sys.base_prefix` 两个标准路径（下图命令完整可运行）。这两个值的关系能 100% 告诉你当前 Python 是不是在虚拟环境里。

```powershell
.\.venv\Scripts\python.exe -c "import sys; print(sys.prefix); print(sys.base_prefix)"
```

```text
D:\Cache\temp\dt-shots\py-venv\.venv
C:\Users\justj\AppData\Local\Programs\Python\Python313
```

![Python venv：创建虚拟环境并确认没有装错解释器 终端实测输出截图](/images/python-venv-basics-output.png)

输出的两行路径各代表什么：

- **`sys.prefix`** 指向项目的 `.venv` 目录（这里是 `D:\Cache\temp\dt-shots\py-venv\.venv`），Python 查找第三方包时会去这个目录下的 `Lib\site-packages` 找——你 `pip install` 的包都会装进这里，不影响全局环境；
- **`sys.base_prefix`** 指向底层基础 Python 的安装根目录（这里是 `C:\Users\justj\...\Python313`），提供解释器和标准库本体。

实用判断口诀：**只要 `sys.prefix` 比 `sys.base_prefix` 多了一截 `.venv` 路径（两者不相等），当前就在虚拟环境里**；如果两个值一模一样，说明你用的还是全局 Python，装的包会污染全局环境。

Windows 上不想折腾 PowerShell 激活策略（`.ps1` 被系统禁止执行）时，直接像上图这样写全路径调用 `.venv\Scripts\python.exe -m pip install <包>` 或运行脚本最稳，也不用先 `Activate.ps1` 也不会忘记 `deactivate`。虚拟环境不用了直接删 `.venv` 文件夹即可，不需要卸载程序。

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

## 常见报错与排查对照

`venv` 报错集中在 PowerShell 策略、Microsoft Store 假 `python`、移动目录后失效以及装错全局环境这几类：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 .venv\Scripts\Activate.ps1 报 UnauthorizedAccess: running scripts is disabled on this system | Windows 默认执行策略（Restricted）禁止运行未签名的 .ps1 脚本，而 venv 的 PowerShell 激活脚本正好落在黑名单里 | 只对当前进程窗口临时放行：Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass，或者在 CMD 中用 activate.bat；也可以完全不激活，直接调用 .venv\Scripts\python.exe |
| 终端里敲 python 弹出 Microsoft Store 窗口，或者 which/where python 指向 WindowsApps\python.exe | Windows 10/11 内置了应用执行别名（App execution aliases）重定向到商店的空壳 python.exe 占位符 | 在系统设置 → 应用 → 高级应用设置 → 应用执行别名里关闭 python.exe / python3.exe 别名，改用从 python.org 或 uv 安装的真实解释器完整路径创建 venv |
| 把建好的 .venv 文件夹打包拷到另一台电脑或挪到别的盘，激活后 pip/python 报错找不到路径 | venv 不可移植：pyvenv.cfg 里的 home 字段写死了原机器基础解释器绝对路径，Scripts 里的启动脚本也硬编码了解释器路径 | 迁移项目只迁移代码与依赖清单（requirements.txt / pyproject.toml），在新位置重新执行 python -m venv .venv 重建环境 |
| 明明激活了虚拟环境，pip install 后全局环境也被装了包或找不到包 | 在激活前用绝对路径启动的 pip 指向的是全局 Python；或者系统里 pip.exe 与当前 python.exe 不配套 | 最稳妥永远用当前解释器模块方式装包：.venv\Scripts\python.exe -m pip install ...，并用 python -c "import sys; print(sys.prefix)" 核对安装目标 |
| 系统 Python 从 3.12 升级到 3.13 后，原来的 venv 运行报 Python 路径不存在或 pyvenv.cfg 错误 | pyvenv.cfg 的 home 指向旧版本安装目录（如 ...\Python312），旧解释器卸载后 venv 失去宿主 base 解释器 | 小版本（3.13.x → 3.13.y）通常无碍，跨小版本（3.12 → 3.13）建议删除旧 .venv 用新版本 Python 重建并重新安装依赖 |

## 进阶实战：pyvenv.cfg 隔离开关与「激活脚本到底做了什么」拆解

下面脚本在沙盒里分别创建了普通 venv 和加 `--system-site-packages` 的 venv（各耗时约 3 秒），读取它们 `pyvenv.cfg` 的真实字段，并在**不做任何激活**的情况下直接调用 `.venv-a\Scripts\python.exe` 验证 `sys.prefix`；随后用 CMD 批处理调用 `activate.bat` 打印激活前后的环境变量与解释器路径变化。

```python
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def run(args, cwd=None, timeout=90):
    return subprocess.run(args, cwd=cwd, capture_output=True, text=True, encoding="utf-8", timeout=timeout)


def read_cfg(venv_dir):
    cfg = {}
    for line in (Path(venv_dir) / "pyvenv.cfg").read_text(encoding="utf-8").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            cfg[k.strip()] = v.strip()
    return cfg


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    venv_a = td / ".venv-a"
    venv_b = td / ".venv-b"

    t0 = time.perf_counter()
    r = run([sys.executable, "-m", "venv", str(venv_a)])
    ms_a = round((time.perf_counter() - t0) * 1000)
    assert r.returncode == 0, r.stderr[-500:]

    t0 = time.perf_counter()
    r2 = run([sys.executable, "-m", "venv", "--system-site-packages", str(venv_b)])
    ms_b = round((time.perf_counter() - t0) * 1000)
    assert r2.returncode == 0, r2.stderr[-500:]

    print(f"created_venv_a_ms={ms_a} created_venv_b_system_site_ms={ms_b}")

    ca, cb = read_cfg(venv_a), read_cfg(venv_b)
    print(f"venv_a pyvenv.cfg include-system-site-packages={ca.get('include-system-site-packages')} home_present={'home' in ca}")
    print(f"venv_b pyvenv.cfg include-system-site-packages={cb.get('include-system-site-packages')}")
    assert ca["include-system-site-packages"] == "false" and cb["include-system-site-packages"] == "true"

    py_exe = venv_a / "Scripts" / "python.exe"
    probe = run([str(py_exe), "-c", "import json,sys; print(json.dumps({'prefix':sys.prefix,'base_prefix':sys.base_prefix,'exe_dir':__import__('pathlib').Path(sys.executable).parent.name,'isolated':sys.prefix!=sys.base_prefix}))"])
    info = json.loads(probe.stdout.strip())
    print("venv_python_no_activate:", json.dumps({k: (Path(v).name if k in ('prefix', 'base_prefix') else v) for k, v in info.items()}, ensure_ascii=False))
    assert Path(info["prefix"]) == venv_a and Path(info["base_prefix"]) != venv_a and info["isolated"] is True

    bat = td / "probe_activate.bat"
    bat.write_text(
        "@echo off\r\n"
        f'call "{venv_a / "Scripts" / "activate.bat"}"\r\n'
        "echo VIRTUAL_ENV_AFTER_ACTIVATE=%VIRTUAL_ENV%\r\n"
        'python -c "import sys; print(\'PYTHON_RESOLVED_PREFIX=\' + sys.prefix)"\r\n',
        encoding="ascii",
    )
    act = run(["cmd", "/c", str(bat)], cwd=td)
    lines = [l.strip() for l in act.stdout.splitlines() if ("VIRTUAL_ENV_AFTER_ACTIVATE=" in l or "PYTHON_RESOLVED_PREFIX=" in l)]
    print("cmd_activate_bat_probe:")
    for l in lines:
        print(" ", l)
    assert act.returncode == 0 and any(str(venv_a) in l for l in lines)

    assert (venv_a / "Scripts" / "Activate.ps1").exists() and (venv_a / "Scripts" / "activate.bat").exists()
    print("activation_scripts_present Activate.ps1=True activate.bat=True")
    print("ALL_ASSERTIONS_PASSED")
```

在临时沙盒中按原样执行上述脚本（Python 3.13.10 (Windows)（标准库 venv，子进程分别验证未激活直调与 activate.bat 激活）），运行正常结束（退出码 0），终端打印结果如下：

```text
created_venv_a_ms=3065 created_venv_b_system_site_ms=2788
venv_a pyvenv.cfg include-system-site-packages=false home_present=True
venv_b pyvenv.cfg include-system-site-packages=true
venv_python_no_activate: {"prefix": ".venv-a", "base_prefix": "Python313", "exe_dir": "Scripts", "isolated": true}
cmd_activate_bat_probe:
  VIRTUAL_ENV_AFTER_ACTIVATE=D:\Cache\temp\tmps3m1f3c1\.venv-a
  PYTHON_RESOLVED_PREFIX=D:\Cache\temp\tmps3m1f3c1\.venv-a
activation_scripts_present Activate.ps1=True activate.bat=True
ALL_ASSERTIONS_PASSED
```

实测两个 venv 创建分别用了 `3065ms` 和 `2788ms`（标准库 venv 因为要拷贝 Python 启动文件和安装基础 pip 轮子，比 uv 的毫秒级慢得多）。`pyvenv.cfg` 里 `include-system-site-packages` 分别为 `false` 和 `true`，`home` 指向基础解释器目录。重点看「不激活直接跑 `.venv-a\Scripts\python.exe`」的输出：`prefix` 是 `.venv-a`，`base_prefix` 是全局 `Python313`，`isolated=True`——这证明**让虚拟环境生效的核心就是使用 venv 目录里那个 python.exe，激活脚本并不是必须的魔法**。后面用 `activate.bat` 激活后的打印证实这一点：`VIRTUAL_ENV` 被设为 `.venv-a` 全路径，而 `python` 命令解析到的 `sys.prefix` 也变成了 `.venv-a`（因为 `activate.bat` 把 `.venv-a\Scripts` 塞到了 PATH 最前面，并且清除了可能干扰隔离的 `PYTHONHOME`）。所以 CI 脚本里不用折腾激活，直接写 `.venv/Scripts/python.exe`（Linux 下 `.venv/bin/python`）最稳。

## 实战取舍：什么时候用这个方法，什么时候换

虚拟环境的核心价值是「不同项目的依赖版本互不污染」，用好它的关键是固定使用目标解释器而不是迷信激活脚本。

- 脚本/CI 里跑项目代码或装依赖：不激活环境也可以，直接调用 `.venv/Scripts/python.exe -m pip install ...`（Linux 是 `.venv/bin/python`）和 `.venv/Scripts/python.exe main.py`，零执行策略干扰。
- 交互式终端日常开发：激活 `.venv\Scripts\Activate.ps1` 方便直接敲 `python`；被 PowerShell 执行策略拦截时给当前窗口 `Set-ExecutionPolicy -Scope Process Bypass` 而不是全局放开权限。
- 用标准库 `venv` 还是 `uv venv`：全新纯 Python 标准环境、没有 uv 时用标准库最通用；本机已装 uv 且追求毫秒级建环境，直接 `uv venv`（后续安装包也可配 `uv pip`）。
- 把项目文件夹拷给别人或升级了系统 Python 小版本（3.12→3.13）：不要直接搬旧 `.venv` 文件夹（里面路径写死），删掉在新机器用目标解释器重新建环境装依赖。
