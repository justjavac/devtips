---
title: 'uv run --with：不建项目不装环境，临时带依赖跑 Python 脚本'
slug: uv-run-ephemeral-dep
summary: 'uv run --with 包名 python 脚本.py 自动准备临时隔离依赖环境并直接执行。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 常见报错与排查对照

`uv run --with` 看似「随处可跑」，但如果不加 `--no-project`，在已有项目的目录里它的行为可能和你预期不一样：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在项目目录里跑 uv run --with xxx 结果顺便把项目 .venv 创建/同步了一遍，或者项目原有依赖干扰了测试 | 不加 --no-project 时 uv run 默认把当前目录当项目处理：会先确保项目环境与 pyproject.toml / uv.lock 同步，再在其上叠加 --with 的临时包 | 只想在纯净临时环境跑脚本而不碰当前项目环境与锁文件时，显式加 --no-project（或 --isolated 隔离项目环境，按需选择） |
| 加了 --with requests==2.28 后运行又报版本不对，怀疑缓存坏了 | 临时环境遵循依赖解析规则：如果项目环境或脚本内联依赖里已经钉死了另一个 requests 版本，两者会冲突或解析合并约束 | 先检查是不是没带 --no-project 导致项目依赖混了进来；显式把版本约束写清楚（如 --with "requests>=2.31,<3"）并查看 uv 报错里的冲突来源 |
| PEP 723 脚本里 dependencies 写了包名，换一台机器 uv run script.py 报要求联网解析超时 | PEP 723 的内联元数据声明的是依赖范围而非精确锁文件，每次缓存过期或新机器都要访问包索引解析最新满足版本 | 网络受限环境给脚本内联元数据里钉死确切版本号（如 "packaging==26.4"），并提前在目标机器用 uv run 预热一次缓存后加 --offline 运行 |
| 脚本顶部明明写了 # /// script 注释块，uv run 却没按内联依赖执行 | PEP 723 对注释块的格式有严格要求：起始行必须恰好是 # /// script、结束行必须是 # ///，每行以 # 开头，块内是合法 TOML，位置在模块 docstring 之后且不能有拼写偏差 | 运行 uv run --help 或 uv script --help 核对支持版本（建议 uv 0.4+ 以上新版），确保注释块顶格书写且 TOML 语法正确 |
| 以为 uv run --with 装好的包以后都能在系统 python 里直接 import | uv run --with 只在这次命令派生的临时隔离 overlay 环境里注入包路径，子 python 进程退出后，系统全局 python 并没有多装这个包 | 验证方式：uv run --with xxx 结束后回到普通终端运行系统 python -c "import xxx" 应当报 ModuleNotFoundError；想长期保留某工具用 uv tool install |

## 进阶实战：宿主项目零污染验证、多 --with 与 PEP 723 版本比较

为了验证 `--no-project` 真的不会污染宿主项目，脚本特意在一个含有 `pyproject.toml` 的项目目录里运行，先记录 `pyproject.toml` 的 SHA256 并检查不存在 `.venv`；然后测单包 `--with`、双 `--with` 在线后离线复跑，以及 PEP 723 内联依赖脚本解决版本号字符串排序错误的场景。

```python
import hashlib
import os
import subprocess
import tempfile
from pathlib import Path


def run_uv(args, cwd):
    env = {**os.environ, "UV_HTTP_TIMEOUT": "25"}
    return subprocess.run(["uv", *args], cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", timeout=90)


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    pyproject = td / "pyproject.toml"
    pyproject.write_text(
        '[project]\nname = "host-project"\nversion = "0.1.0"\nrequires-python = ">=3.13"\n',
        encoding="utf-8",
    )
    before_hash = hashlib.sha256(pyproject.read_bytes()).hexdigest()

    r1 = run_uv(
        [
            "run", "--no-project", "--with", "packaging",
            "python", "-c",
            "import packaging, importlib.util; print('packaging_ver=' + packaging.__version__); print('unrequested_rich_present=' + str(importlib.util.find_spec('rich') is not None))",
        ],
        td,
    )
    print(f"run_with_packaging exit={r1.returncode} out={r1.stdout.strip()!r}")
    assert r1.returncode == 0 and "packaging_ver=" in r1.stdout and "unrequested_rich_present=False" in r1.stdout

    code_two = "import packaging, idna; print(f'two_with_ok packaging={packaging.__version__} idna={idna.__version__}')"
    r2 = run_uv(["run", "--no-project", "--with", "packaging", "--with", "idna", "python", "-c", code_two], td)
    assert r2.returncode == 0, r2.stderr[-500:]
    r2b = run_uv(["run", "--offline", "--no-project", "--with", "packaging", "--with", "idna", "python", "-c", code_two], td)
    print(f"run_two_with online_then_offline first={r2.returncode} offline_repeat={r2b.returncode} out={r2b.stdout.strip()!r}")
    assert r2b.returncode == 0 and "two_with_ok packaging=" in r2b.stdout

    script_path = td / "pep723_demo.py"
    script_path.write_text(
        "# /// script\n"
        '# requires-python = ">=3.11"\n'
        '# dependencies = ["packaging"]\n'
        "# ///\n"
        "from packaging.version import Version\n"
        "pairs = [('1.10.0', '1.9.0'), ('2.0', '2.0.0')]\n"
        "for a, b in pairs:\n"
        "    print(f'{a} > {b} -> str_sort:{a > b} Version:{Version(a) > Version(b)}')\n",
        encoding="utf-8",
    )
    r3 = run_uv(["run", "--offline", "--no-project", str(script_path.name)], td)
    print(f"pep723_inline_script offline exit={r3.returncode}")
    for l in r3.stdout.strip().splitlines():
        print(" ", l)
    assert r3.returncode == 0 and "Version:True" in r3.stdout

    after_hash = hashlib.sha256(pyproject.read_bytes()).hexdigest()
    venv_created = (td / ".venv").exists()
    print(f"host_project_pyproject_unchanged={before_hash == after_hash} host_dot_venv_created={venv_created}")
    assert before_hash == after_hash and not venv_created

    print("ALL_ASSERTIONS_PASSED")
```

脚本放进临时目录隔离运行（uv 0.12.5（在带 pyproject.toml 的宿主目录内用 --no-project 隔离执行）），执行结果为退出码 0，输出内容原样贴在下面：

```text
run_with_packaging exit=0 out='packaging_ver=26.4\nunrequested_rich_present=False'
run_two_with online_then_offline first=0 offline_repeat=0 out='two_with_ok packaging=26.4 idna=3.22'
pep723_inline_script offline exit=0
  1.10.0 > 1.9.0 -> str_sort:False Version:True
  2.0 > 2.0.0 -> str_sort:False Version:False
host_project_pyproject_unchanged=True host_dot_venv_created=False
ALL_ASSERTIONS_PASSED
```

第 1 组在只声明了 `--with packaging` 的环境里，`packaging` 版本是 `26.4`，而未声明的 `rich` 包检测结果为 `unrequested_rich_present=False`（没有被顺手带进来）。第 2 组同时传两个 `--with`（`packaging` 和 `idna`）在线跑通后，立刻 `--offline` 断网重跑同样成功，输出 `two_with_ok packaging=26.4 idna=3.22`。第 3 组 PEP 723 脚本演示了一个非常经典的程序错误：用字符串比较版本号 `'1.10.0' > '1.9.0'` 得到 **`False`**（因为按字符比 `'1'` 等于 `'1'`，下一位 `'0'` 小于 `'9'`！），而换成 `packaging.version.Version` 比较后 `1.10.0 > 1.9.0` 正确得到 `True`（同时 `'2.0' > '2.0.0'` 用 `Version` 比较也是 `False`，因为 `Version` 会把 `2.0` 规范化为 `2.0.0` 相等而非字符串长度大小）——而这段 PEP 723 脚本是完全离线（`--offline`）跑通的。最后检查 `host_project_pyproject_unchanged=True`、`host_dot_venv_created=False`：宿主项目的 `pyproject.toml` 哈希没变，目录里也没有多出 `.venv`，隔离性得到实证。

## 什么时候选它，什么时候换别的

`uv run --with` 与 PEP 723 是「用完即弃」脚本的最佳拍档：不写 requirements 文件、不污染系统 Python。

- 临时写一个需要第三方库的一次性小脚本发给同事跑：用 PEP 723 在脚本头部注释块声明 `dependencies` 并精确钉版本，对方只需一条 `uv run 脚本.py` 就能跑出一致结果。
- 在项目目录里想跑与项目依赖无关的临时命令（不想触发项目 `.venv` 同步/建环境）：加 `--no-project` 避免 uv 把当前项目环境一起拉起来或改动 `pyproject.toml`/`uv.lock`。
- 在完全隔离的内网/离线机器上跑 `--with` 或 PEP 723：需先在联网机器跑过一次把包 wheel 缓存下来，之后加 `--offline` 从本地 uv 缓存直接运行。
- 脚本里涉及多个工具命令行入口（只想跑 CLI 不想在 Python 代码里 import）：这种场景用 `uvx`（`uv tool run`）更直接；`--with` 更适合给 `python 脚本.py` 临时注入 import 库。
