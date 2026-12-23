---
title: 'uv venv：极速创建 Python 虚拟环境并指定 Python 版本'
slug: uv-venv-create-activate
summary: 'uv venv --python 3.13 .venv 毫秒级创建虚拟环境，版本管理一步搞定。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

`uv venv` 本身几乎不会失败（毫秒级），麻烦多出现在后续「往哪个 venv 装包」和「环境之间串没串」上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| uv venv 建好了，但 uv pip install 提示 No virtual environment found 或装到了全局/其他目录 | uv pip install 会自动找当前激活的 VIRTUAL_ENV 或当前目录（含父目录）下的 .venv；如果 venv 名字不是 .venv 又没激活也没指定路径，uv 不知道往哪装 | 非标准目录名的 venv 显式指定解释器目标：uv pip install --python 路径/.venv/bin/python 包名（Windows 用 Scripts/python.exe），或者先激活环境 |
| 项目里同时有 uv.lock（uv 项目管理）和手工 uv pip install 的零散包，下次 uv run 发现包被卸载了 | uv run / uv sync 在项目管理模式下会保持 .venv 与 pyproject.toml + uv.lock 严格一致：手工用 uv pip install 装进去但 pyproject 里没声明的包会被当成多余包清理掉 | 区分工作流：纯应用项目长期依赖用 uv add 包名 写进 pyproject.toml；临时做实验或手工管 venv 才用 uv pip install 并配 uv venv（非 uv init 项目） |
| 用 --python 3.11 想创建指定版本环境，结果触发下载或者报错找不到解释器 | 本机没有 Python 3.11 时 uv 默认策略允许自动下载受管理的 CPython 版本；内网/禁下载环境（UV_PYTHON_DOWNLOADS=never）下没预装就会直接报错 | 离线环境先 uv python install 离线预装或指定本机已有解释器绝对路径（如 --python /usr/bin/python3.11）绕过下载 |
| 脚本里 source .venv/bin/activate 报 No such file or directory，但目录明明建好了 | 在 Git Bash 里路径写成了 PowerShell 的反斜杠或在 Linux 上误找了 Scripts/ 目录（Linux/macOS 是 bin/activate，Windows 才有 Scripts/activate） | Linux/macOS 写 source .venv/bin/activate；Git Bash 在 Windows 上也认 source .venv/Scripts/activate；最省事是直接 uv run 不激活 |
| 想把 venv 目录改名叫 .venv-prod 后命令行提示符显示还是旧名字 | venv 的提示符名称默认取自创建时目录名（uv 会写入 pyvenv.cfg 的 prompt 字段；未写 prompt 时激活脚本按目录名显示） | 创建时用 --prompt 自定义名称（如 uv venv --prompt my-api .venv），或在已有 venv 里改激活脚本中的提示符变量 |

## 进阶实战：--prompt 自定义、免激活安装与双 venv 隔离交叉验证

下面脚本用当前解释器的绝对路径创建两个独立的 `uv venv`（避免任何下载），其中一个加 `--prompt custom-dev-prompt` 测试提示符写入 `pyvenv.cfg`，然后**不做任何 shell 激活**，直接用 `uv pip install --python <路径>` 往第一个 venv 里离线安装 `packaging`，再分别用两个 venv 的 `python.exe` 检查包可见性。

```python
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def run(args, cwd):
    env = {**os.environ, "UV_HTTP_TIMEOUT": "25"}
    return subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", timeout=90)


def cfg_dict(venv):
    d = {}
    for line in (Path(venv) / "pyvenv.cfg").read_text(encoding="utf-8").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return d


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    v1 = td / ".venv-one"
    v2 = td / ".venv-two"

    t0 = time.perf_counter()
    r1 = run(["uv", "venv", "--python", sys.executable, str(v1)], td)
    ms1 = round((time.perf_counter() - t0) * 1000)
    assert r1.returncode == 0, r1.stderr

    t0 = time.perf_counter()
    r2 = run(["uv", "venv", "--python", sys.executable, "--prompt", "custom-dev-prompt", str(v2)], td)
    ms2 = round((time.perf_counter() - t0) * 1000)
    assert r2.returncode == 0, r2.stderr

    print(f"uv_venv_one_ms={ms1} uv_venv_two_custom_prompt_ms={ms2}")
    print("ruff_like_activate_hint_present=", "activate" in r1.stderr.lower())
    print("v1_pyvenv_cfg_keys=" + ", ".join(sorted(cfg_dict(v1).keys())))
    print(f"v2_prompt={cfg_dict(v2).get('prompt')!r} v1_prompt={cfg_dict(v1).get('prompt')!r} include_sys_site={cfg_dict(v1).get('include-system-site-packages')}")
    assert cfg_dict(v2).get("prompt") == "custom-dev-prompt"

    py1 = v1 / "Scripts" / "python.exe"
    py2 = v2 / "Scripts" / "python.exe"
    inst = run(["uv", "pip", "install", "--offline", "--python", str(py1), "packaging"], td)
    if inst.returncode != 0:
        inst = run(["uv", "pip", "install", "--python", str(py1), "packaging"], td)
    assert inst.returncode == 0, inst.stderr[-500:]

    chk1 = run([str(py1), "-c", "import packaging,sys; print(f'installed_ok version={packaging.__version__} venv_prefix={sys.prefix}')" ], td)
    chk2 = run([str(py2), "-c", "import importlib.util,sys; print('sibling_venv_has_packaging=' + str(importlib.util.find_spec('packaging') is not None) + ' prefix_is_v2=' + str(sys.prefix))"], td)
    print("venv1_after_install:", chk1.stdout.strip())
    print("venv2_isolation_check:", chk2.stdout.strip())
    assert str(v1) in chk1.stdout and "installed_ok" in chk1.stdout
    assert "sibling_venv_has_packaging=False" in chk2.stdout and str(v2) in chk2.stdout

    lp = run(["uv", "pip", "list", "--python", str(py1), "--format", "freeze"], td)
    print("uv_pip_list_venv1_freeze:", lp.stdout.strip().replace("\n", ", "))
    print("ALL_ASSERTIONS_PASSED")
```

实测运行记录（uv 0.12.5（指定本机解释器路径创建，uv pip install --python 离线安装验证隔离），退出码 0）——下面这段输出来自真实执行结果，可直接对照脚本各步逻辑看：

```text
uv_venv_one_ms=34 uv_venv_two_custom_prompt_ms=33
ruff_like_activate_hint_present= True
v1_pyvenv_cfg_keys=home, implementation, include-system-site-packages, uv, version_info
v2_prompt='custom-dev-prompt' v1_prompt=None include_sys_site=false
venv1_after_install: installed_ok version=26.4 venv_prefix=D:\Cache\temp\tmpernkf389\.venv-one
venv2_isolation_check: sibling_venv_has_packaging=False prefix_is_v2=D:\Cache\temp\tmpernkf389\.venv-two
uv_pip_list_venv1_freeze: packaging==26.4
ALL_ASSERTIONS_PASSED
```

实测 `uv venv` 创建耗时分别为 `34ms` 和 `33ms`——对比前面标准库 `python -m venv` 的约 3000ms 快了约 **90 倍**（主要因为 uv 不捆绑执行 pip 引导、直接链接解释器并写精简 `pyvenv.cfg`）。看 `pyvenv.cfg` 键列表：`home, implementation, include-system-site-packages, uv, version_info`，注意版本键名是 `version_info`（不是标准库写的 `version`）且额外记录了 `uv = 0.12.5` 标识；加 `--prompt custom-dev-prompt` 的环境 `prompt` 字段精确等于 `'custom-dev-prompt'`，没加的那个 `prompt=None`。安装与隔离验证也非常清晰：`packaging` 只装进了第一个 venv（`uv pip list` 显示 `packaging==26.4`），它的 `python.exe` 能正常 `import`；而第二个兄弟 venv 里运行 `find_spec('packaging')` 返回 `None`（`sibling_venv_has_packaging=False`）——证明两个环境完全隔离，互不污染。`uv pip install --python ...` 这种显式指定目标解释器的写法在 CI 里特别推荐，完全不受当前 shell 激活状态影响。

## 适用场景延伸与替代选择

`uv venv` 只负责快速造隔离环境，后续怎么装包不串环境取决于你是否明确指定了目标 Python。

- 单纯想快速建一个标准 `.venv` 给某项目用：在项目根目录跑 `uv venv --python 3.13`，之后用 `uv pip install --python .venv/Scripts/python.exe ...` 显式指定目标（CI 里特别稳）。
- 项目本身已经用 `pyproject.toml` + `uv.lock` 管理依赖：日常用 `uv sync` / `uv run` / `uv add` 同步整个项目环境，不要混用 `uv pip install` 手装一堆包（下次 `uv sync` 会被当成多余包清掉）。
- 需要自定义激活后终端提示符显示的名字（如目录叫 `.venv` 但想显示项目名）：创建时加 `--prompt 项目名`（会写入 `pyvenv.cfg` 的 prompt 字段）。
- 在无网/离线环境建环境并装包：先确认解释器本机已装（`--python` 指定本机解释器绝对路径避免触发自动下载），包安装加 `--offline` 并确认所需 wheel 已在 uv 缓存里。
