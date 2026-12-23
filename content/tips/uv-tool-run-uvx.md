---
title: 'uv tool / uvx：免安装运行 Python 命令行工具'
slug: uv-tool-run-uvx
summary: 'uvx 直接拉取并运行 ruff 等 Python CLI 工具，不污染当前项目依赖。'
category: dev-basics
tools: ['uv']
toolVersion: 'uv 0.12.5'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['uv', 'cli']
---

想临时用一下 `ruff`、`httpie`、`poetry` 这类 Python 命令行工具，又不想往项目 venv 或全局 Python 里装依赖，`uvx` 一条命令搞定。

## 实测记录：运行后能拿到版本，但不占全局工具列表

直接执行 `uv tool run ruff --version`（简写形式就是 `uvx ruff --version`），然后紧接着执行 `uv tool list` 查看已安装工具列表，对比「临时运行」和「常驻安装」的区别。

```powershell
uv tool run ruff --version
```

```text
ruff 0.17.8
```

```powershell
uv tool list
```

```text
No tools installed
```

![uv tool / uvx：免安装运行 Python 命令行工具 终端实测输出截图](/images/uv-tool-run-uvx-output.png)

输出里只有两行，但信息很明确：

1. `uv tool run` 成功运行并返回了 `ruff 0.17.8`（包已被 uv 拉到缓存环境中执行）；
2. 紧接着 `uv tool list` 输出 `No tools installed`——说明这次运行**没有**把 ruff 注册成全局常驻工具，它的运行环境只存在于 uv 的缓存目录里。

什么时候用 `uvx`、什么时候用 `uv tool install`：

| 场景 | 命令 | 之后直接敲 `ruff` 能运行吗 | 占用情况 |
|---|---|---|---|
| 偶尔跑一次、在 CI 里临时检查代码 | `uvx ruff check .` | 不能（每次都要带 `uvx`） | 只用 uv 缓存 |
| 每天都要用的开发工具 | `uv tool install ruff` | 能（`%USERPROFILE%\.local\bin` 在 PATH 里时） | 写入全局 bin 目录 |

如果包名和命令名不一致（例如包装叫 `httpie`、命令叫 `http`），记得加 `--from httpie` 明确指定提供命令的包名；指定特定版本则用 `uvx ruff@0.8.0 check .` 这类写法。

## 和 `uv pip install` / `uv tool install` 的区别

| 命令 | 装到哪里 | 之后怎么调用 | 适用场景 |
|---|---|---|---|
| `uvx <cmd>`（即 `uv tool run`） | uv 的缓存隔离环境 | 每次敲 `uvx <cmd>` | 偶尔用一次、CI 里跑一次、试用新工具 |
| `uv tool install <pkg>` | 全局 bin 目录（Windows 默认 `%USERPROFILE%\.local\bin`，可用 `uv tool dir --bin` 查） | 直接敲 `<cmd>`（不加 uvx） | 每天都要用，希望终端直接执行 |
| `uv pip install <pkg>` | **当前激活的虚拟环境** | 激活 venv 后调用 | 这是项目的代码依赖或开发依赖 |

本机（uv 0.12.5）实际运行了 `uv tool run ruff --version`：

1. 首次运行自动从 PyPI 拉取 `ruff`（约 10 MiB），提示 `Installed 1 package`，随后输出 `ruff 0.17.8`。
2. 紧接着执行 `uv tool list`，输出仍然是 `No tools installed`。

这正说明 `uv tool run` / `uvx` **不会**把工具注册成全局常驻命令，只是把运行环境缓存在 uv cache 里；下次再跑同一个版本会命中缓存直接启动。

## 常用管理命令

```bash
uv tool list                     # 查看通过 uv tool install 常驻安装的工具
uv tool install ruff             # 常驻安装到用户 bin 目录
uv tool upgrade ruff             # 升级某个常驻工具
uv tool uninstall ruff           # 卸载常驻工具

# 查看 uvx 运行选项（--from / --with / --python 等）
uv tool run --help
```

## 注意事项

- **离线或弱网环境第一次跑会卡住**：`uvx` 需要先在本地缓存或 PyPI 找到对应包。CI 里追求极致启动速度且每次跑同一版本，可以在镜像构建阶段先跑一次 `uvx` 预热缓存，再改用 `uv tool install`。
- **包名 ≠ 命令名**时务必写 `--from`：例如包装名叫 `httpie`，可执行命令叫 `http`；不写 `--from` 直接 `uvx http` 会去 PyPI 找名叫 `http` 的另一个包。
- **Python 版本敏感的工具**：可以加 `-p 3.12`（或 `--python 3.12`）指定用哪个解释器创建临时运行环境（uv 本地没有该版本时会尝试自动下载受管理的 Python）。
- **想让缓存里的工具升级到最新版**：加 `--refresh`（如 `uvx --refresh ruff check .`）强制刷新缓存数据重新解析；只想刷新某一个包可用 `--refresh-package ruff`。以上 `--from`、`--with`、`--python`、`--refresh` 均已核对 `uv tool run --help`（uv 0.12.5）确认。

## 常见报错与排查对照

`uvx` 免全局安装很方便，但关于「工具名和包名不一致」「退出码」「缓存位置」这几件事常被搞混：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 想运行某个 Python 包里的命令，但包名和命令名不一样，直接 uvx 包名 提示可执行文件不存在 | uvx 默认假设「包名 == 可执行命令名」（例如包 ruff 的命令也是 ruff）；像包 prettier-cli / awscli 或某些带多个入口脚本的包，默认命令名会猜错 | 使用 --from 明确指定提供工具的包名，再把真正的命令名放在后面：uvx --from <包名> <命令名> --version；若一个包提供多个命令名，必须指定 <命令名> |
| uvx ruff check bad.py 明明检查出了问题，外层 CI 却显示绿色通过 | 外层套了脚本但没检查退出码、或末尾拼了其他命令或 true 兜底把 ruff 的非零退出码覆盖成了最后一个命令的 0 | 直接让 ruff 作为脚本/命令最后一步运行，或在 Python/PowerShell 中检查 returncode / $LASTEXITCODE；ruff 检查发现问题默认返回退出码 1 |
| 以为 uvx 运行过的工具会出现在 uv tool list 里方便以后管理 | uvx 是 uv tool run 的别名，运行的是临时缓存环境，只有执行 uv tool install 才会把工具「常驻安装」到用户的 uv tools 目录和 bin 目录 | 临时跑一次用 uvx；团队每天都要敲的命令想常驻并指定版本用 uv tool install ruff==<版本>；核对 uv tool list 确认常驻列表 |
| 离线内网机器第一次跑 uvx 某工具报找不到缓存包或下载失败 | uvx 首次运行需要从包索引解析工具包并下载 wheel；如果本机 uv 缓存里没有该工具对应版本，无网环境跑不起来 | 在有网同平台机器预热一次 uvx 缓存（或搭建内部 PyPI 镜像 / 配置 UV_INDEX_URL 指向内网源），之后可加 --offline 直接复用本地缓存运行 |
| 固定了 uvx ruff==0.10.0 但换了台机器跑出来是别的版本或报缓存解析失败 | 不带版本约束时 uvx 每次在缓存未命中或过期策略下会解析索引上的新版本；带精确 == 钉版本才保证行为一致 | CI 和团队脚本里给工具也钉版本（如 uvx ruff==0.17.8 check .），本地日常追新可以不钉 |

## 进阶实战：用 uvx 离线跑 ruff 完成「检查 → 自动修复 → 格式化 → 复检」闭环

下面脚本只用缓存离线运行 `ruff`（`uvx --offline ruff`），先在一个故意写有未使用导入（`F401`）和未定义变量（`F821`）的脚本上跑检查，再用 `ruff check --fix` 自动修复可修项，验证它**不会乱改**无法自动修复的 `F821`，最后手动改好逻辑后跑 `ruff format` 并复检通过。全程对比运行前后的 `uv tool list` 确认零常驻安装。

```python
import os
import re
import subprocess
import tempfile
from pathlib import Path


def run_uv(args, cwd):
    env = {**os.environ, "UV_HTTP_TIMEOUT": "25"}
    return subprocess.run(["uv", *args], cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", timeout=60)


with tempfile.TemporaryDirectory() as td:
    td = Path(td)

    tool_list_before = run_uv(["tool", "list"], td).stdout.strip()
    ver = run_uv(["tool", "run", "--offline", "ruff", "--version"], td)
    print(f"uvx_offline_version exit={ver.returncode} out={ver.stdout.strip()}")
    assert ver.returncode == 0 and ver.stdout.strip().startswith("ruff ")

    f = td / "messy.py"
    f.write_text(
        "import os\nimport sys\n\ndef compute( a,b ):\n    result=[a,b]\n    return missing_symbol_xyz + result\n",
        encoding="utf-8",
    )

    c1 = run_uv(["tool", "run", "--offline", "ruff", "check", "--output-format", "concise", str(f)], td)
    codes1 = sorted(set(re.findall(r"\b(?:F\d{3}|E\d{3})\b", c1.stdout)))
    print(f"initial_ruff_check exit={c1.returncode} rule_codes={codes1}")

    c2 = run_uv(["tool", "run", "--offline", "ruff", "check", "--fix", "--output-format", "concise", str(f)], td)
    codes2 = sorted(set(re.findall(r"\b(?:F\d{3}|E\d{3})\b", c2.stdout)))
    print(f"after_ruff_check_fix exit={c2.returncode} remaining_codes={codes2} summary_line={c2.stdout.strip().splitlines()[-1] if c2.stdout.strip() else ''}")
    assert c1.returncode == 1 and "F401" in codes1 and "F821" in codes1
    assert c2.returncode == 1 and "F401" not in codes2 and "F821" in codes2

    txt = f.read_text(encoding="utf-8").replace("missing_symbol_xyz", "100")
    f.write_text(txt, encoding="utf-8")

    fmt = run_uv(["tool", "run", "--offline", "ruff", "format", str(f)], td)
    final_check = run_uv(["tool", "run", "--offline", "ruff", "check", "--output-format", "concise", str(f)], td)
    print(f"ruff_format exit={fmt.returncode} msg={fmt.stdout.strip()!r} final_check_exit={final_check.returncode} msg={final_check.stdout.strip()!r}")
    assert fmt.returncode == 0 and final_check.returncode == 0

    tool_list_after = run_uv(["tool", "list"], td).stdout.strip()
    print(f"permanent_tool_list_unchanged={tool_list_before == tool_list_after} tool_list_now={tool_list_after!r}")
    assert tool_list_before == tool_list_after

    from_help = run_uv(["tool", "run", "--help"], td)
    print("help_mentions_--from_and_--with=", "--from" in from_help.stdout and "--with" in from_help.stdout)
    assert "--from" in from_help.stdout and "--with" in from_help.stdout

    print("ALL_ASSERTIONS_PASSED")
```

在干净的临时沙盒环境（uv 0.12.5（全部通过 --offline 走本地缓存运行 ruff 0.17.8））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text
uvx_offline_version exit=0 out=ruff 0.17.8
initial_ruff_check exit=1 rule_codes=['F401', 'F821']
after_ruff_check_fix exit=1 remaining_codes=['F821'] summary_line=Found 3 errors (2 fixed, 1 remaining).
ruff_format exit=0 msg='1 file reformatted' final_check_exit=0 msg='All checks passed!'
permanent_tool_list_unchanged=True tool_list_now=''
help_mentions_--from_and_--with= True
ALL_ASSERTIONS_PASSED
```

离线执行 `ruff --version` 返回 `ruff 0.17.8`。第一次检查退出码为 `1`，识别出两类规则码：`['F401', 'F821']`。加 `--fix` 后输出摘要 `Found 3 errors (2 fixed, 1 remaining).`——两个未使用导入（`import os` 和 `import sys`）被自动删掉修复了，而未定义变量 `F821` 没有被瞎猜替换成别的符号，依然留在剩余错误里（退出码仍为 `1`）——这说明 ruff 的自动修复很克制，只动语义安全的修复项。手动把未定义变量换成常量 `100` 后，`ruff format` 把原来挤成一行的函数签名 `def compute( a,b ):` 格式化漂亮，返回 `1 file reformatted`，最终 `ruff check` 输出 `All checks passed!` 且退出码 `0`。收尾确认 `permanent_tool_list_unchanged=True`（运行前后 `uv tool list` 输出完全一致，没有往常驻工具列表里安装任何东西）。

## 实战中的取舍与相邻方案

`uvx` 适合「高频偶尔用一次的 Python CLI 工具」，常驻天天敲的命令适合 `uv tool install`。

- 临时跑 ruff 格式化检查、cookiescutter 生成模板或单次数据转换 CLI：用 `uvx` 或 CI 里加版本钉死（如 `uvx ruff==0.17.8 check .`），不往项目 `dependencies` 或全局 Python 塞工具依赖。
- 包名和实际命令名不一样（或包内有多个可执行命令）：加 `--from 包名` 显式指定提供命令的包，再写具体命令名（如 `uvx --from pkg-name cli-cmd`）。
- 脚本/CI 里把 `uvx` 当作质量门禁（lint/format check）：直接让它作为脚本最后一条命令或检查其返回码——lint 发现问题退出码为 1，别在末尾拼接 echo 把退出码覆盖成 0。
- 每天都要敲好几次的工具（比如团队代码检查器）：用 `uv tool install` 常驻安装一次到用户 bin 目录，比每次敲 `uvx` 少一层启动解析开销，还能用 `uv tool upgrade` 统一管理。
