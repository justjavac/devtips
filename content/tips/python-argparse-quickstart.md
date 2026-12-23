---
title: Python argparse 实战：子命令、互斥参数与自定义类型校验
slug: python-argparse-quickstart
summary: 用标准库 argparse 写带类型校验与互斥约束的 CLI，非法输入在进业务前以退出码 2 拦截。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- python
- cli
---

写 Python 脚本时很多人一开始用 `sys.argv[1]` 手撸参数：用户少传一个参数就 IndexError，传个字符串端口号还得自己转 int，传了不该一起用的开关也不报错。

Python 标准库 `argparse` 把「参数声明、类型转换、取值范围校验、互斥关系、自动 `--help` 文档」全包了。这篇实测它的校验行为和退出码约定。

## 操作与核心参数

核心模式是用 `add_argument` 声明类型与约束，用子解析器 `subparsers` 组织不同操作：

```python
import argparse

def port_type(value):
    n = int(value)
    if not (1024 <= n <= 65535):
        raise argparse.ArgumentTypeError(f'port {n} must be in 1024..65535')
    return n

p = argparse.ArgumentParser(prog='devctl')
sub = p.add_subparsers(dest='command', required=True)
serve = sub.add_parser('serve')
serve.add_argument('--port', type=port_type, default=8080)
grp = serve.add_mutually_exclusive_group()
grp.add_argument('--json', action='store_true')
grp.add_argument('--yaml', action='store_true')

args = p.parse_args()
print(args.command, args.port, args.json)
```

| 参数 / 特性 | 作用 | 行为要点 |
|---|---|---|
| `add_subparsers(dest, required=True)` | 定义子命令 | Python 3.7+ 支持 `required=True` 强制必须传子命令 |
| `add_mutually_exclusive_group(required=...)` | 互斥参数组（如 `--json` 与 `--yaml`） | 组内同传报错；`required=True` 时不传也报错 |
| `type=自定义函数` | 参数值类型转换与范围校验 | 抛 `ArgumentTypeError` 会被转成规范命令行报错 |
| `choices=[...]` | 限定可选值列表 | 非法值报错并自动列出合法选项 |
| `action='store_true'` / `'append'` | 布尔开关 / 多次传入累积为列表 | `append` 适合可重复的 `--tag`、`--include` 参数 |
| `argparse.REMAINDER` / `parse_known_args` | 保留剩余参数透传给子进程 | `--` 之后的参数原样透传最稳定 |

## 本机实测：合法调用、越界端口与互斥开关冲突

脚本生成带端口范围校验和 `--json`/`--yaml` 互斥组的 CLI 文件，用 subprocess 真实运行三次：一次合法 `serve` 调用、一次传端口 `80`、一次同时传 `--json --yaml`，捕获每次的退出码和错误信息。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import subprocess
import sys
import tempfile
from pathlib import Path

cli_src = r'''import argparse

def port_type(value):
    n = int(value)
    if not (1024 <= n <= 65535):
        raise argparse.ArgumentTypeError(f"port {n} must be in 1024..65535")
    return n

p = argparse.ArgumentParser(prog="devctl", description="Demo CLI")
sub = p.add_subparsers(dest="command", required=True)
serve = sub.add_parser("serve", help="start server")
serve.add_argument("--port", type=port_type, default=8080)
grp = serve.add_mutually_exclusive_group()
grp.add_argument("--json", action="store_true")
grp.add_argument("--yaml", action="store_true")
serve.add_argument("--dry-run", action="store_true")

args = p.parse_args()
if args.command == "serve":
    mode = "json" if args.json else ("yaml" if args.yaml else "default")
    print(f"SERVE port={args.port} format={mode} dry_run={args.dry_run}")
'''

with tempfile.TemporaryDirectory() as td:
    f = Path(td) / "devctl.py"
    f.write_text(cli_src, encoding="utf-8")

    def run(*args):
        r = subprocess.run([sys.executable, str(f), *args], capture_output=True, text=True, encoding="utf-8")
        return r.returncode, (r.stdout + r.stderr).strip()

    rc1, o1 = run("serve", "--port", "9000", "--json", "--dry-run")
    print(f"valid_call exit={rc1} out=[{o1}]")
    rc2, o2 = run("serve", "--port", "80")
    line2 = [l for l in o2.splitlines() if "error:" in l][0]
    print(f"bad_port exit={rc2} err=[{line2}]")
    rc3, o3 = run("serve", "--json", "--yaml")
    line3 = [l for l in o3.splitlines() if "error:" in l][0]
    print(f"mutex_conflict exit={rc3} err=[{line3[:110]}]")
    assert rc1 == 0 and rc2 == 2 and rc3 == 2
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
valid_call exit=0 out=[SERVE port=9000 format=json dry_run=True]
bad_port exit=2 err=[devctl serve: error: argument --port: port 80 must be in 1024..65535]
mutex_conflict exit=2 err=[devctl serve: error: argument --yaml: not allowed with argument --json]
```

![Python argparse 实战：子命令、互斥参数与自定义类型校验 终端实测输出截图](/images/python-argparse-quickstart-output.png)

实测三次结果泾渭分明：合法调用 `exit=0` 并打印 `SERVE port=9000 format=json dry_run=True`；越界端口 `80` 返回退出码 `2`，错误信息为 `devctl serve: error: argument --port: port 80 must be in 1024..65535`；互斥参数同时传入也是 `exit=2`，错误为 `argument --yaml: not allowed with argument --json`。记住：**argparse 参数错误的退出码是 `2` 而不是 `1`**（业务代码里自己 `sys.exit(1)` 才是 1）。

## 常见报错与排查对照

用 argparse 写脚本时下面几个细节经常踩：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 不传子命令运行脚本没报错，访问参数时报 AttributeError 或逻辑走错默认分支 | `add_subparsers` 在旧写法下默认不是必填，不传子命令时 `args.command` 为 None | 显式写 `sub = p.add_subparsers(dest='command', required=True)` 强制要求子命令 |
| 负数参数或带 `-` 的值（如 `--num -5`）报 unrecognized arguments | argparse 默认把 `-5` 这类以短横线开头的 token 当选项解析 | 写成等号连接形式 `--num=-5` 最稳定，或用位置参数配合 `argparse.REMAINDER` |
| 互斥组放位置参数报错或提示混乱 | 位置参数本身必须按顺序出现，放进可选的互斥组里 argparse 支持有限、提示不直观 | 互斥组里只放 `--flag` 可选参数；位置参数二选一用子命令 `subparsers` 设计更合理 |
| `action='append'` 配 `default=['默认项']` 后用户传的值后面总跟着默认项 | `append` 会把用户输入追加到 default 列表后面，导致默认项混入用户指定列表 | `default` 设为 `None`（不传时手动给 `['默认项']`）或默认 `[]` 并在使用时判空（如进阶脚本做法） |
| 用 `parse_known_args` 转发参数给子进程后发现参数顺序乱了 | 解析器会把位置型未知值收集到 unknown 列表末尾（下方进阶实测 `['v1', '--extra-flag']` 顺序翻转） | 需要保持原顺序给子进程透传时让用户加 `--` 分隔，用 `argparse.REMAINDER` 按原序接住 |

## 进阶实战：必填互斥源、`choices` 限制与 `--` 原序透传

下面脚本实现一个部署工具 `ship.py` 的参数解析：`--region` 限定 `choices` 可选地域、`--tag` 可重复传多个、互斥组要求 `--manifest` 与 `--inline-config` 二选一必填，并用 `argparse.REMAINDER` 接住 `--` 后传给其他程序的原始参数。跑 4 组场景验证。

```python
import os
import subprocess
import sys
import tempfile
from pathlib import Path

script_src = r'''import argparse, os, sys

p = argparse.ArgumentParser(prog="ship")
p.add_argument("--region", choices=["cn-north", "cn-east", "ap-sg"], default="cn-north")
p.add_argument("--tag", action="append", default=[], help="repeatable label")
grp = p.add_mutually_exclusive_group(required=True)
grp.add_argument("--manifest", help="path to manifest file")
grp.add_argument("--inline-config", help="inline JSON config")
p.add_argument("extra", nargs=argparse.REMAINDER, help="args after -- passed through")

ns, unknown = p.parse_known_args()
clean_extra = ns.extra[1:] if ns.extra and ns.extra[0] == "--" else ns.extra
print(f"region={ns.region} tags={','.join(ns.tag) or 'none'} has_manifest={bool(ns.manifest)} has_inline={bool(ns.inline_config)} passthrough={clean_extra + unknown}")
'''

with tempfile.TemporaryDirectory() as td:
    f = Path(td) / "ship.py"
    f.write_text(script_src, encoding="utf-8")

    def run(*args, env_extra=None):
        env = dict(os.environ)
        if env_extra:
            env.update(env_extra)
        r = subprocess.run([sys.executable, str(f), *args], capture_output=True, text=True, encoding="utf-8", env=env)
        return r.returncode, (r.stdout + r.stderr).strip()

    rc1, o1 = run("--manifest", "app.yaml", "--tag", "backend", "--tag", "urgent", "--", "--target=x", "-v")
    print("case1:", o1)
    assert rc1 == 0 and "--target=x" in o1 and "-v" in o1 and "backend,urgent" in o1

    rc2, o2 = run("--region", "mars", "--inline-config", "{}")
    print("case2_invalid_choice_exit=", rc2, "has_invalid_choice_msg=", "invalid choice" in o2)
    assert rc2 == 2 and "invalid choice" in o2

    rc3, o3 = run("--region", "cn-east")
    print("case3_missing_required_mutex_exit=", rc3, "mentions_required_group=", "required" in o3)
    assert rc3 == 2 and "required" in o3

    # parse_known_args allows partial sub-args for wrapper tools; show clean passthrough even without --
    rc4, o4 = run("--manifest", "x.yaml", "--extra-flag", "v1")
    print("case4_parse_known_args_unknown:", o4)
    assert rc4 == 0 and "--extra-flag" in o4 and "v1" in o4

    print("ALL_ASSERTIONS_PASSED")
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
case1: region=cn-north tags=backend,urgent has_manifest=True has_inline=False passthrough=['--target=x', '-v']
case2_invalid_choice_exit= 2 has_invalid_choice_msg= True
case3_missing_required_mutex_exit= 2 mentions_required_group= True
case4_parse_known_args_unknown: region=cn-north tags=none has_manifest=True has_inline=False passthrough=['v1', '--extra-flag']
ALL_ASSERTIONS_PASSED
```

第 1 组传入两个 `--tag` 和 `-- --target=x -v`：输出 `tags=backend,urgent`、`passthrough=['--target=x', '-v']`，标签按顺序累积且 `--` 后参数顺序原样保留。第 2 组 `--region mars` 被 `choices` 拦截（退出码 `2` 且报 `invalid choice`）。第 3 组漏传必填互斥配置源也被拦截（退出码 `2` 且提示 `required`）。第 4 组演示了不加 `--` 时 `parse_known_args` 的未知参数重排现象 `['v1', '--extra-flag']`——这就是强调「透传参数显式加分隔符 `--`」的原因。

## 注意事项与适用边界

- 环境变量做默认值：可以用 `default=os.environ.get('APP_PORT', '8080')`——注意 argparse 只有当 default 是字符串时才会套用 `type` 转换，环境变量恰好是字符串所以能正常转 int。
- 正反布尔开关：Python 3.9+ 可用 `action=argparse.BooleanOptionalAction` 自动生成 `--feature` 与 `--no-feature` 两种写法，比手写两个互斥开关干净。
- Help 文档美化：用 `formatter_class=argparse.RawDescriptionHelpFormatter` 可以让 help 文本里的多行示例格式不被合并成一行，方便写详细使用示例。
- 何时换第三方库：项目参数层级极深、希望靠 Python 类型注解自动生成 CLI 时可选 Typer；不想装任何依赖的标准场景 argparse 功能已经足够强大。

