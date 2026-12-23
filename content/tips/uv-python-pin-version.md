---
title: 'uv python pin：把项目 Python 版本写进 .python-version 统一团队环境'
slug: uv-python-pin-version
summary: 'uv python pin 3.13 生成版本锁定文件，之后 uv run 自动选用对应 Python 运行。'
category: dev-basics
tools: ['uv', 'python']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['uv', 'python', 'dev-env']
---
团队一起做 Python 项目时最头疼的事之一是「我电脑上跑得好好的」——小明装的是 Python 3.11、小红用的是 3.13，装依赖时有的包在 3.13 上还没有预编译轮子，行为细节也不一致。统一团队本机 Python 版本最简单的方法就是用 `uv python pin` 在项目目录里放一个 `.python-version` 文件。

## 基本命令

在项目的根目录下执行：

```bash
# 把当前项目固定使用 Python 3.13（可以写 3.13 或精确到补丁版 3.13.3）
uv python pin 3.13
```

执行后当前目录会生成（或更新）一个 `.python-version` 文件。之后只要你在这个目录（或其子目录）里运行 `uv run python ...` 或 `uv run <脚本>`，`uv` 就会自动读取这个文件，选用符合该版本的 Python 解释器来执行——**不需要先手动 `activate` 虚拟环境，也不会误用 PATH 里碰巧排在前面的其他 Python 版本**。

## 本机实测：生成文件内容并验证运行版本

我们在一个空的项目目录里执行 `uv python pin 3.13`，读取生成的 `.python-version` 文件内容，随后在该目录执行 `uv run python --version` 查看实际运行的 Python 版本号。

```powershell
uv python pin 3.13
```

```text
Pinned `.python-version` to `3.13`
.python-version 文件内容: 3.13
```

```powershell
uv run python --version
```

```text
Python 3.13.3
```

![uv python pin：把项目 Python 版本写进 .python-version 统一团队环境 终端实测输出截图](/images/uv-python-pin-version-output.png)

## 结果解读：文件很小，作用很实在

实测输出里三个关键点一目了然：

1. `uv python pin 3.13` 返回提示 `Pinned \`.python-version\` to \`3.13\``（把版本钉住到了 3.13）；
2. 生成的 `.python-version` 文件内容只有一行文本：**`3.13`**（干净简单，没有任何花哨配置格式）；
3. 接着直接运行 `uv run python --version`（注意我们没有手动激活任何 venv），输出的是 **`Python 3.13.3`**——uv 自动选用了它管理的 CPython 3.13.3（与项目锁定的大版本 3.13 一致；如果本机 uv 缓存里还没有符合要求的解释器，`uv run` 在首次运行时会自动下载好对应版本的受管理 Python 再用它运行）。

## `.python-version` 和 `pyproject.toml` 的 `requires-python` 有什么区别？

这两个都能约束 Python 版本，但职责不同，新手常搞混：

| 配置位置 | 写法示例 | 表达的含义 | 提交进 Git 建议 |
|---|---|---|---|
| `.python-version` 文件（由 `uv python pin` 生成） | `3.13` 或 `3.13.3` | **指定本机/团队开发具体用哪个解释器版本**（精确到次版本或补丁版本） | 建议提交，团队统一开发版本 |
| `pyproject.toml` 里的 `requires-python` | `">=3.10"` 或 `">=3.11,<4"` | **声明项目代码兼容的版本范围**（给依赖解析和分发打包看） | 必须提交（标准项目元数据） |

例如你团队统一用 3.13 开发（`.python-version` 写 `3.13`），但你的开源库代码兼容 3.11 到 3.13（`pyproject.toml` 写 `requires-python = ">=3.11"`），两者可以同时存在互不冲突：`uv` 在本地开发时优先按 `.python-version` 挑解释器，解析依赖时又遵守 `requires-python` 的兼容范围规则。

## 进阶实用选项

- **写完整解析后的路径（`--resolved`）**：执行 `uv python pin 3.13 --resolved` 时，`.python-version` 里写的不是版本号 `'3.13'`，而是 uv 找到的那个解释器的**绝对路径**。适合本机有多个自定义安装路径 Python 时精确锁死解释器二进制位置（但这种含个人机器绝对路径的写法**不适合提交到团队共享仓库**，团队共享推荐写版本号 `3.13`）。
- **全局默认版本**：`uv python pin --global 3.13`（在 uv 的全局配置目录里设置默认 Python 版本，不在当前项目目录生成文件）。项目目录的 `.python-version` 优先级高于全局设置。
- **检查当前 pin 了哪个版本**：直接 `uv python find` 可以查看当前目录规则下 uv 最终找到并会使用的解释器路径，排查版本没切过来时跑这条一查便知。

同时别忘了把 `.python-version` 当普通文本配置文件纳入版本控制：它不是环境垃圾，不像 `.venv` 虚拟环境目录需要写进 `.gitignore`（`.venv` 才是真正不该提交的），提交 `.python-version` 后新同事 clone 下来跑第一句 `uv run` 就能自动对齐到和你一样的 Python 版本。

## 常见报错与排查对照

`.python-version` 是一个极简文本文件，它的生效优先级和 `.venv` 重建时机经常被误解：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| pin 了某个版本后 uv run 却还在用旧 Python，或者报本地找不到该 Python | 已经存在的 .venv 是用旧 Python 创建的；uv run 发现项目已有 .venv 时若已满足约束可能不会主动把现有 venv 解释器换成 pin 的版本（尤其只改 .python-version 没删 .venv 时） | 修改 .python-version 后如果解释器小版本变了，稳妥做法是删掉旧 .venv（或 uv sync --reinstall / 重建环境）让 uv 用新 pin 的解释器重建 |
| 写 uv python pin 3.12 报 incompatible with the project requires-python，退出码非零 | 默认情况下 uv python pin 会校验目标项目 pyproject.toml 里的 requires-python 范围与 pin 版本是否兼容，防止写出自相矛盾的配置 | 确实只想临时固定 .python-version 而不校验项目约束时加 --no-project；长期看应该让 .python-version 与 pyproject.toml 的 requires-python 保持一致 |
| 在执行目录的子目录里 pin 了版本，回到父目录运行命令没生效 | uv 从当前工作目录向上逐级查找最近的 .python-version 文件，一旦找到最近一个就停止，父目录另一个 pin 不会叠加 | 团队统一在一个仓库根目录 pin 版本，子目录不要乱放 .python-version；临时绕开当前目录 pin 用 --no-project 或显式 --python 指定 |
| 误把 --global 加上后，全局 Python 版本都变了 | uv python pin --global 修改的是用户级全局 uv Python 配置，会影响所有未显式 pin 的目录，不是只改当前项目 | 项目级固定绝不要加 --global 也绝不要加 --system；只想改当前目录就在仓库根目录执行普通 uv python pin <版本> |
| 想把 pyenv / 其他工具写的 .python-version 文件给 uv 用，结果里面写了仓库里不存在的 Python 版本号且本机没装 | uv 识别 .python-version 文件格式与 pyenv 兼容；若本机未安装对应版本，在禁止下载配置（UV_PYTHON_DOWNLOADS=never）下会直接报错找不到解释器 | 团队 .python-version 写兼容的小版本（如 3.13）并确认 CI/本机已有该系列解释器，或在 pyproject 配 uv managed python 策略允许受控下载 |

## 进阶实战：pin 兼容性校验、--rm 清理与解释器选择实测

脚本在临时项目里写了 `requires-python = ">=3.13,<3.14"`，依次实测 pin `3.13`、用 `uv python find` 找解释器、离线 `uv run` 查看真正执行的 Python 版本、尝试 pin 冲突的 `3.10` 是否被拒绝且不破坏原 pin，以及用 `--rm` 移除 pin 文件。全程设置 `UV_PYTHON_DOWNLOADS=never` 禁止任何联网下载。

```python
import os
import subprocess
import tempfile
from pathlib import Path


def run_uv(args, cwd):
    env = {**os.environ, "UV_HTTP_TIMEOUT": "20", "UV_PYTHON_DOWNLOADS": "never"}
    return subprocess.run(["uv", *args], cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", timeout=60)


with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    (td / "pyproject.toml").write_text(
        '[project]\nname = "pin-demo"\nversion = "0.1.0"\nrequires-python = ">=3.13,<3.14"\n',
        encoding="utf-8",
    )

    r1 = run_uv(["python", "pin", "3.13"], td)
    pin_file = td / ".python-version"
    print(f"pin_3_13 exit={r1.returncode} file_content={pin_file.read_text(encoding='utf-8').strip()!r}")
    assert r1.returncode == 0 and pin_file.exists()
    assert pin_file.read_text(encoding="utf-8").strip().startswith("3.13")

    r_find = run_uv(["python", "find"], td)
    found = r_find.stdout.strip()
    print(f"uv_python_find exit={r_find.returncode} points_to_existing_file={Path(found).exists() if found else False} basename={Path(found).name if found else ''}")
    assert r_find.returncode == 0 and found and Path(found).exists()

    r_before = run_uv(["run", "--offline", "--no-project", "python", "--version"], td)
    print(f"uv_run_offline_pinned exit={r_before.returncode} stdout={r_before.stdout.strip()} stderr_cleaned={r_before.stderr.strip().splitlines()[-1] if r_before.stderr.strip() else ''}")
    assert r_before.returncode == 0 and r_before.stdout.strip().startswith("Python 3.13")

    bad = run_uv(["python", "pin", "3.10"], td)
    pin_after_bad = pin_file.read_text(encoding="utf-8").strip()
    err_summary = next((l.strip() for l in bad.stderr.splitlines() if "requires-python" in l or "incompatible" in l or "Because" in l), bad.stderr.strip().splitlines()[-1] if bad.stderr.strip() else "")
    print(f"pin_3_10_conflicts_with_requires_python exit={bad.returncode} pin_file_still={pin_after_bad!r}")
    if err_summary:
        print("  conflict_reason:", err_summary[:160])
    assert bad.returncode != 0 and pin_after_bad.startswith("3.13")

    rm = run_uv(["python", "pin", "--rm"], td)
    print(f"pin_remove exit={rm.returncode} file_exists_after_rm={pin_file.exists()}")
    assert rm.returncode == 0 and not pin_file.exists()

    print("ALL_ASSERTIONS_PASSED")
```

下面是真实跑出来的结果而非手写的示意：在 uv 0.12.5（设置 UV_PYTHON_DOWNLOADS=never 禁止自动下载，纯本地解释器验证） 临时沙盒中执行该脚本退出码为 0，输出为：

```text
pin_3_13 exit=0 file_content='3.13'
uv_python_find exit=0 points_to_existing_file=True basename=python.exe
uv_run_offline_pinned exit=0 stdout=Python 3.13.3 stderr_cleaned=
pin_3_10_conflicts_with_requires_python exit=2 pin_file_still='3.13'
  conflict_reason: error: The requested Python version `3.10` is incompatible with the project `requires-python` value of `==3.13.*`.
pin_remove exit=0 file_exists_after_rm=False
ALL_ASSERTIONS_PASSED
```

几个细节非常有意思：第一，`uv run --offline --no-project python --version` 输出的是 `Python 3.13.3`，而不是系统 PATH 上的 `3.13.10`——因为 uv 在自己的解释器发现顺序里优先选中了 uv 管理的本地 CPython 3.13.3 来满足 `3.13` pin（`uv python find` 返回的 `python.exe` 确实存在）。这正说明 pin 文件统一的是「uv 解析出的解释器」，不完全等价于「系统 PATH 第一个 python」。第二，尝试 pin `3.10` 时 `uv` 返回了**退出码 2**（注意不是普通业务失败常见的 1，而是 uv 参数/用法校验类错误码），并明确报错 `The requested Python version 3.10 is incompatible with the project requires-python value`——报错里把 `>=3.13,<3.14` 显示成了规范化的 `==3.13.*` 形式（等价区间写法）。更重要的是失败后 `.python-version` 文件内容仍然是 `'3.13'`（`pin_file_still='3.13'`），原 pin 没有被失败操作破坏。最后 `uv python pin --rm` 退出码 0 且文件确实被删除（`file_exists_after_rm=False`）。

## 实战中的取舍与相邻方案

`.python-version` 统一的是团队「用哪个 Python 版本」，但已存在的 `.venv` 不会因为你改了这个文件就自动换解释器。

- 新项目初始化并拉团队对齐版本：在仓库根目录 `uv python pin 3.13` 把版本写进 `.python-version` 提交 Git，让队友 clone 后 uv 命令自动选用对应 Python。
- pin 版本与 `pyproject.toml` 的 `requires-python` 冲突时报错退出码 2：这属于 uv 正常的保护检查，先修正 `requires-python` 范围或目标 pin 版本保持一致（临时绕过可加 `--no-project`）。
- 修改了 `.python-version` 后 `uv run` 还是旧 Python：检查目录里是否已有旧版本创建的 `.venv` 或上级目录还有另一个 `.python-version` 覆盖查找；必要时删 `.venv` 重建。
- 想精确锁到本机某个已装解释器路径而不只写版本号：了解 `--resolved` 选项（把解析出的解释器路径写进文件），跨机器共享仓库则优先写版本号更可移植。
