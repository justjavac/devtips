---
title: Claude Code MCP 传参与环境变量：-e、-- 边界与 ${VAR} 安全插值实测
slug: claude-code-mcp-env-args
summary: 实测 -e 与 -- 传参边界、${VAR} 环境变量插值及 mcp get 对密钥的脱敏规则。
category: ai-tools
tools:
- claude-code
toolVersion: Claude Code 2.1.353 (Windows) / Python 3.13.10 / Node.js v26.13.1
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- claude-code
- mcp
- security
---

给 MCP stdio 服务器传环境变量（比如数据库连接串、API Key）和命令行参数时，最常遇到三类怪事：加了 `-e` 子进程里却读不到；参数里的 `-e` 莫名其妙生效了（本属于子进程的参数被外层吃掉了）；把 API Key 直接写在 `env` 里后，把 `claude mcp get` 的排障截图发给同事时密钥直接泄露了。

这篇在 Claude Code 2.1.353 上用会自报环境变量和 `argv` 的本地测试服务器实测：**`-e` 放在 `--` 前后到底有什么区别、重复 `-e` 谁覆盖谁、`${VAR}` 插值何时展开、以及 `claude mcp get` 到底会把哪些敏感信息原样打印出来**。

## 操作与核心参数

推荐写法：环境变量用 `-e`（放在 `--` 之前）并引用宿主环境变量占位符 `${VAR}`，子进程参数统一放在 `--` 之后：

```bash
# -e 写在 -- 之前：设置传给 MCP 子进程的环境变量
# 建议用 ${VAR} 引用宿主机环境变量，不把明文密钥写进配置文件
claude mcp add my-server \
  -e "API_KEY=${API_KEY}" \
  -e "LOG_LEVEL=info" \
  -- node ./my-server.cjs --mode=fast "arg with space"

# 查看配置（注意：mcp get 对非 Authorization 的 env 和自定义 Header 会明文回显！）
claude mcp get my-server
```

| 写法 | 实测传给子进程的结果 | 注意点 |
|---|---|---|
| `-e KEY=VAL`（在 `--` 之前） | 作为子进程的环境变量 `process.env.KEY` 收到 | 可重复传多个 `-e`；同一个 `KEY` 重复传时**最后一个生效**（进阶实测 `DUP_VAR` 得到 `second`） |
| `--` 之后的 `-e ...` | 原样进入子进程的 `argv` 参数列表，**不会**变成环境变量 | `--` 是给 Claude Code `mcp add` 的参数分隔符，之后的所有 token 都属于要启动的子命令 |
| `args` 里含空格的参数（如 `"arg with space"`） | 实测作为**单个** argv 元素原样传给子进程（`argv_exact_preserved=True`） | 用 JSON 配置 `args` 数组比手拼长字符串更不易出错 |
| `env` 里的 `${VAR}` 插值 | 启动子进程时从运行 `claude` 的父进程环境变量读取真实值展开传给子进程（实测子进程拿到展开后的值） | 落盘在 `.claude.json` 里的仍是 `${VAR}` 占位符，不明文存密钥 |
| `mcp get` 输出回显规则 | `Environment:` 块显示**配置里的原始模板**（`${UPSTREAM_TOKEN}` 显示为模板原文，已展开的真实密钥不会出现在这里）；但直接写在 `env` 里的明文值会原样显示 | 所以 `${VAR}` 写法还能防止 `mcp get` 屏幕回显泄露密钥；而 `args` 里硬编码密钥仍会在 `Args:` 行明文显示 |

## 本机实测：让子进程自报家门（环境变量 + argv + mcp get 对照）

基础脚本写一个 Node 子进程探针，在被拉起时把指定环境变量与 `process.argv.slice(2)` 追加写入临时 JSONL 日志；随后用三种方式通过真实 `claude mcp add/add-json` 注册并触发健康检查拉起：`-e` 传变量加带空格参数、`--` 之后故意写 `-e` 干扰项、配置 `env` 里写 `${UPSTREAM_TOKEN}` 占位符并在运行 `claude` 的父进程环境里注入真实值，对比子进程实际收到什么与 `mcp get` 打印了什么。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

CLAUDE = os.environ.get('CLAUDE_BIN') or shutil.which('claude.exe') or shutil.which('claude')
NODE = shutil.which('node')
assert CLAUDE and NODE

LAB = Path.cwd() / 'env-lab'
CFG = LAB / 'cfg'
PROJ = LAB / 'proj'
CFG.mkdir(parents=True)
PROJ.mkdir(parents=True)
(CFG / '.claude.json').write_text(
    json.dumps({'projects': {PROJ.as_posix(): {'hasTrustDialogAccepted': True}}}), encoding='utf-8'
)


def strip_ansi(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]', '', s)
    return s.replace('\r', '')


def run_cc(args, timeout=50, env_extra=None):
    env = {**os.environ, 'CLAUDE_CONFIG_DIR': str(CFG), 'DISABLE_AUTOUPDATER': '1', 'NO_COLOR': '1', 'TERM': 'dumb', 'CI': 'true'}
    if env_extra:
        env.update(env_extra)
    r = subprocess.run([CLAUDE, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=timeout)
    return r.returncode, strip_ansi((r.stdout + r.stderr).decode('utf-8', errors='replace')).strip()


SRV = LAB / 'env-srv.cjs'
SRV.write_text(
    "const fs = require('node:fs');\n"
    "if (process.env.LOG_PATH) fs.appendFileSync(process.env.LOG_PATH, JSON.stringify({ marker: process.env.MARKER_ENV || '', passed: process.env.PASSED_VAR || '', argv: process.argv.slice(2) }) + '\\n');\n"
    "const readline = require('node:readline');\n"
    "const rl = readline.createInterface({ input: process.stdin });\n"
    "rl.on('line', (l) => {\n"
    "  if (!l.trim()) return;\n"
    "  const m = JSON.parse(l);\n"
    "  if (m.id === undefined || m.id === null) return;\n"
    "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'envsrv', version: '1' } } }) + '\\n');\n"
    "});\n",
    encoding='utf-8',
)

# 1. -e env and -- arguments with spaces
logA = PROJ / 'logA.jsonl'
rc_add1, _ = run_cc(['mcp', 'add', 'env-a', '-e', 'MARKER_ENV=hello_env_42', '-e', f'LOG_PATH={logA}', '--', NODE, str(SRV), 'pos1', 'arg with space'])
rc_get1, get1 = run_cc(['mcp', 'get', 'env-a'])
recA = [json.loads(x) for x in logA.read_text(encoding='utf-8').splitlines()][0]

# 2. -e after -- is child argv, not server env
logB = PROJ / 'logB.jsonl'
rc_add2, _ = run_cc(['mcp', 'add', 'dd-srv', '-e', f'LOG_PATH={logB}', '--', NODE, str(SRV), 'pos', '-e', 'MARKER_ENV=after_dd'])
rc_get2, get2 = run_cc(['mcp', 'get', 'dd-srv'])
recB = [json.loads(x) for x in logB.read_text(encoding='utf-8').splitlines()][0]

# 3. ${VAR} interpolation from parent env into child env
logC = PROJ / 'logC.jsonl'
payload3 = json.dumps({
    'type': 'stdio', 'command': NODE, 'args': [str(SRV)],
    'env': {'LOG_PATH': str(logC), 'PASSED_VAR': '${UPSTREAM_TOKEN}'},
}, separators=(',', ':'))
rc_add3, _ = run_cc(['mcp', 'add-json', 'interp', payload3, '-s', 'local'])
rc_get3, get3 = run_cc(['mcp', 'get', 'interp'], env_extra={'UPSTREAM_TOKEN': 'expanded-value-777'})
recC = [json.loads(x) for x in logC.read_text(encoding='utf-8').splitlines()][0]

assert rc_add1 == 0 and 'Connected' in get1 and recA['marker'] == 'hello_env_42' and recA['argv'] == ['pos1', 'arg with space']
echo_plain_env = 'MARKER_ENV=hello_env_42' in get1 and 'Environment:' in get1
assert echo_plain_env

assert recB['marker'] == '' and recB['argv'] == ['pos', '-e', 'MARKER_ENV=after_dd'] and 'Connected' in get2
assert recC['passed'] == 'expanded-value-777' and 'Connected' in get3
raw_placeholder_shown = 'PASSED_VAR=${UPSTREAM_TOKEN}' in get3
secret_leaked_in_get = 'expanded-value-777' in get3
assert raw_placeholder_shown and not secret_leaked_in_get

print(f'env_dash_e: child_marker={recA["marker"]} argv_exact_preserved={recA["argv"] == ["pos1", "arg with space"]} get_echoes_plain_env={echo_plain_env}')
print(f'double_dash_boundary: child_env_marker_empty={recB["marker"] == ""} child_argv={json.dumps(recB["argv"], ensure_ascii=False, separators=(",", ":"))}')
print(f'dollar_var_interpolation: child_got_expanded={recC["passed"] == "expanded-value-777"} get_shows_placeholder={raw_placeholder_shown} get_leaks_secret={secret_leaked_in_get}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
env_dash_e: child_marker=hello_env_42 argv_exact_preserved=True get_echoes_plain_env=True
double_dash_boundary: child_env_marker_empty=True child_argv=["pos","-e","MARKER_ENV=after_dd"]
dollar_var_interpolation: child_got_expanded=True get_shows_placeholder=True get_leaks_secret=False
ALL_ASSERTIONS_PASSED
```

![Claude Code MCP 传参与环境变量：-e、-- 边界与 ${VAR} 安全插值实测 终端实测输出截图](/images/claude-code-mcp-env-args-output.png)

三组对照把边界画得清清楚楚：第一组 `-e MARKER_ENV=hello_env_42` 让子进程拿到 `child_marker=hello_env_42`，同时 `argv_exact_preserved=True` 证明带空格的 `arg with space` 没被拆成两段；而 `mcp get` 输出里也确实出现了 `Environment:` 和明文 `MARKER_ENV=hello_env_42`（`get_echoes_plain_env=True`）——**直接写明文 env 会原样回显**。第二组把 `-e MARKER_ENV=after_dd` 放在 `--` 后面，结果 `child_env_marker_empty=True`（子进程环境变量里根本没有它），`child_argv` 精确变成 `["pos","-e","MARKER_ENV=after_dd"]` 三个参数元素——证明 `--` 之后的内容 100% 属于子命令。第三组 `${UPSTREAM_TOKEN}` 测试最有价值：子进程日志里 `child_got_expanded=True` 说明它拿到了展开后的真实密钥值，而 `mcp get` 输出里 `get_shows_placeholder=True`（显示 `PASSED_VAR=${UPSTREAM_TOKEN}`）且 `get_leaks_secret=False`（展开后的密钥字符串完全没出现在 `mcp get` 输出里）——**用 `${VAR}` 占位符既能把密钥送进子进程，又不会落盘明文、不会在 `mcp get` 屏幕回显里泄密**。

## 常见报错与排查对照

MCP 子进程环境变量与参数传错时按这张表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 子进程里读环境变量 API Key 得到 `undefined` | 把 `-e` 写在了 `--` 后面，或者把变量名写进了子命令的 `args` 数组 | 检查 `claude mcp get <名称>` 的 `Args:` 与 `Environment:` 两部分，`-e` 变量必须出现在 `Environment:` 下 |
| 配了 `${API_KEY}`，子进程收到空值或字面量报错 | 运行 Claude Code 的父进程环境里根本没有设置 `API_KEY`（比如你在终端 A 设置了，却在 IDE 插件或另一个没继承该变量的终端 B 启动） | 先确认启动 Claude Code 的那个进程环境里确实有该变量（Windows 用户级环境变量改完后需要重启 IDE/终端才继承） |
| 担心 `mcp get` 输出泄露密钥，盲目打码整个文件 | `mcp get` 对不同字段脱敏策略不同：`Authorization` 请求头自动显示 `[REDACTED]`，但 `env` 里的明文值、`args` 里的值、自定义 Header（如 `X-Api-Key`、`X-Probe-Header`）默认原样回显 | 优先用 `env` 的 `${VAR}` 引用或标准 `Authorization` 头；分享任何排障输出前人工搜索一遍自己的密钥值确认已被替换 |
| `mcp get` 只显示 `Failed to connect` 和 `CONNECTION_CLOSED`，看不到服务端为什么崩 | 子进程启动即崩溃时 stdout 协议连接立即关闭，MCP 客户端只能报连接关闭，子进程自己的 stderr 启动报错被折叠隐藏（进阶实测） | 脱离 Claude Code，在普通终端手动运行一遍同样的 `command` + `args`（带上对应 env）看子进程 stderr 真实报错——进阶脚本演示手动跑出 `exit=4` 与真实 FATAL 日志 |
| 同一条 `-e` 配了两遍以为会报错或合并 | 实测重复 key 静默按「最后一个值覆盖前一个」处理 | 避免在多层脚本里重复追加同一个 key；发现配置不对用 `mcp get` 检查最终生效的 `Environment:` 列表 |

## 进阶实战：重复 -e 覆盖顺序与「崩溃服务器手动复现 stderr」排障法

进阶脚本做两组实验：一是连续传 `-e DUP_VAR=first -e DUP_VAR=second` 让子进程自报最终拿到的值；二是写一个启动就往 stderr 打印 `FATAL_BOOT_ERROR: missing config ENV DB_URL` 并以退出码 4 退出的崩溃服务器，对比 Claude Code `mcp get` 展示的错误摘要与直接手动运行该命令拿到的真实 stderr。

```python
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

CLAUDE = os.environ.get('CLAUDE_BIN') or shutil.which('claude.exe') or shutil.which('claude')
NODE = shutil.which('node')
assert CLAUDE and NODE

LAB = Path.cwd() / 'env-adv-lab'
CFG = LAB / 'cfg'
PROJ = LAB / 'proj'
CFG.mkdir(parents=True)
PROJ.mkdir(parents=True)
(CFG / '.claude.json').write_text(
    json.dumps({'projects': {PROJ.as_posix(): {'hasTrustDialogAccepted': True}}}), encoding='utf-8'
)


def strip_ansi(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]', '', s)
    return s.replace('\r', '')


def run_cc(args, timeout=50):
    env = {**os.environ, 'CLAUDE_CONFIG_DIR': str(CFG), 'DISABLE_AUTOUPDATER': '1', 'NO_COLOR': '1', 'TERM': 'dumb', 'CI': 'true'}
    r = subprocess.run([CLAUDE, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=timeout)
    return r.returncode, strip_ansi((r.stdout + r.stderr).decode('utf-8', errors='replace')).strip()


SRV = LAB / 'dup-srv.cjs'
SRV.write_text(
    "const fs = require('node:fs');\n"
    "if (process.env.LOG_PATH) fs.appendFileSync(process.env.LOG_PATH, JSON.stringify({ dupVar: process.env.DUP_VAR || '' }) + '\\n');\n"
    "const rl = require('node:readline').createInterface({ input: process.stdin });\n"
    "rl.on('line', l => {\n"
    "  if (!l.trim()) return;\n"
    "  const m = JSON.parse(l);\n"
    "  if (m.id != null && m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'd', version: '1' } } }) + '\\n');\n"
    "});\n",
    encoding='utf-8',
)

# 1. Duplicate -e key -> last wins
logD = PROJ / 'dup.log'
run_cc(['mcp', 'add', 'dup', '-e', 'DUP_VAR=first', '-e', 'DUP_VAR=second', '-e', f'LOG_PATH={logD}', '--', NODE, str(SRV)])
rc_get_d, get_d = run_cc(['mcp', 'get', 'dup'])
dup_val = json.loads(logD.read_text(encoding='utf-8').splitlines()[0])['dupVar']
dup_in_get = f'DUP_VAR={dup_val}' in get_d

# 2. Server crashes at startup -> mcp get status + manual stderr comparison
CRASH = LAB / 'crash.cjs'
CRASH.write_text(
    "process.stderr.write('FATAL_BOOT_ERROR: missing config ENV DB_URL\\n');\n"
    "process.exit(4);\n",
    encoding='utf-8',
)
payload = json.dumps({'type': 'stdio', 'command': NODE, 'args': [str(CRASH)]}, separators=(',', ':'))
run_cc(['mcp', 'add-json', 'crash-srv', payload, '-s', 'local'])
rc_crash_get, crash_get_out = run_cc(['mcp', 'get', 'crash-srv'])

manual = subprocess.run([NODE, str(CRASH)], cwd=str(PROJ), capture_output=True, timeout=20)
manual_err = manual.stderr.decode('utf-8', errors='replace')

m_issue = re.search(r'Issue:\s*(.+)', crash_get_out)
issue_str = m_issue.group(1).strip() if m_issue else '(none)'

assert dup_val == 'second' and dup_in_get
assert rc_crash_get == 0 and 'Failed to connect' in crash_get_out
assert manual.returncode == 4 and 'FATAL_BOOT_ERROR: missing config ENV DB_URL' in manual_err
assert 'FATAL_BOOT_ERROR' not in crash_get_out

print(f'duplicate_dash_e: last_wins_value={dup_val} shown_in_mcp_get_env={dup_in_get}')
print(f'crash_server: mcp_get_exit_code={rc_crash_get} status_has_failed={"Failed to connect" in crash_get_out} issue_is_generic_closed={"Connection closed" in issue_str}')
print(f'manual_run_crash_server: exit_code={manual.returncode} stderr_has_real_boot_reason={"FATAL_BOOT_ERROR" in manual_err} hidden_in_mcp_get={"FATAL_BOOT_ERROR" not in crash_get_out}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
duplicate_dash_e: last_wins_value=second shown_in_mcp_get_env=True
crash_server: mcp_get_exit_code=0 status_has_failed=True issue_is_generic_closed=True
manual_run_crash_server: exit_code=4 stderr_has_real_boot_reason=True hidden_in_mcp_get=True
ALL_ASSERTIONS_PASSED
```

第一组输出 `last_wins_value=second shown_in_mcp_get_env=True`：重复 `-e` 最后一个胜出，子进程和 `mcp get` 里看到的都是 `second`。第二组高度还原真实排障困境：崩溃服务器在 Claude Code 里得到 `mcp_get_exit_code=0`、`status_has_failed=True`、`issue_is_generic_closed=True`（`Issue` 只有笼统的 `CONNECTION_CLOSED: Connection closed`，`mcp get` 输出里完全没有出现子进程自己写的 `FATAL_BOOT_ERROR` 字样，即 `hidden_in_mcp_get=True`）。而进阶脚本紧接着用 `subprocess.run` 直接运行同一条启动命令，立刻拿到 `exit_code=4` 和完整 stderr 原因（`stderr_has_real_boot_reason=True`）。**记住这条排查套路：凡是 `mcp get` 只给 `CONNECTION_CLOSED` 的 stdio 服务器，第一反应就是去普通终端手动执行一遍它的启动命令看 stderr，比在 MCP 客户端日志里猜原因快十倍。**

## 注意事项与适用边界

- Windows 上 `PATH` 查找可执行文件遵循系统规则，若命令名与系统命令冲突或依赖只在特定 shell 配置（如 `.bashrc`）里加载的 `PATH`，从桌面快捷方式/IDE 启动的 Claude Code 可能找不到——必要时在 `command` 里写绝对路径
- 在 `args` 里传密钥（例如 `--api-key sk-xxx`）即使配置文件权限受限，子进程运行时也会出现在本机进程命令行列表（WMI/`Get-CimInstance Win32_Process`）中，其他本机用户可能读到——**密钥尽量走环境变量或 stdin，不走命令行参数**
- `env` 传递只会把你显式声明的变量额外注入子进程环境（子进程默认也会继承 Claude Code 父进程的大部分系统环境变量），不要在测试服务器里无差别打印 `process.env` 全量日志，防止把宿主环境里的其他敏感 token 写进日志文件
- 本文测试用的 `DEMO` 密钥值全部是专门构造的假字符串，切勿在任何真实配置中复用示例字面量

