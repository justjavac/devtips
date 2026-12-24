---
title: Claude Code MCP 三种配置作用域实测：写入文件、覆盖优先级与退出码陷阱
slug: claude-code-mcp-server-scope
summary: 实测 local、user、project 三种 MCP 作用域的落盘位置、覆盖优先级与连接失败退出码。
category: ai-tools
tools:
- claude-code
toolVersion: Claude Code 2.1.353 (Windows) / Python 3.13.10 / Node.js v26.13.1
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- claude-code
- mcp
- troubleshooting
---

在 Claude Code 里加 MCP 服务器时，`claude mcp add-json` 的 `-s` 参数有 `local`、`user`、`project` 三个作用域。很多人凭名字猜：`project` 是「项目共享」、`user` 是「全局用户」，那 `local` 和 `project` 到底有什么区别？同名服务器配在两个地方谁说了算？

这篇文章全程在**隔离的 `CLAUDE_CONFIG_DIR`** 临时目录里运行 Claude Code 2.1.353（完全不碰你真实的 `~/.claude.json`，也不调用任何模型 API），让 Claude Code 真实连接我们本地写的 Node MCP stdio 服务做健康检查，把写入文件路径、覆盖顺序、未批准 `project` 的行为和 `mcp list` 退出码一次测清。

## 操作与核心参数

日常添加 MCP 服务器最常用的三条命令（示例把配置写入当前项目的 local 私有作用域）：

```bash
# stdio 类型：add-json 直接传 JSON，注意 -s 作用域默认是 local
claude mcp add-json my-db '{"type":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-sqlite"]}' -s local

# 按作用域查看与删除（删除时强烈建议显式带 -s，避免误删其他作用域同名配置）
claude mcp get my-db
claude mcp remove my-db -s local
claude mcp list
```

| 作用域 `-s` | 实际写入的文件位置 | 共享范围与默认加载表现 |
|---|---|---|
| `local`（默认） | `~/.claude.json` 里 `projects["<项目路径>"].mcpServers`（项目路径在配置键里用正斜杠形式） | 只对当前机器当前项目生效、不进仓库；**即使文件夹未标记信任也会做健康检查**（实测 `√ Connected`） |
| `user` | `~/.claude.json` 顶层的 `mcpServers` 对象 | 跨项目共享、不进项目仓库；在未信任目录里默认 `Not checked` 不启动进程，标记目录信任后才做健康检查 |
| `project` | 项目根目录下的 `.mcp.json` 文件的 `mcpServers` 字段 | 可提交进 Git 给团队共享；**默认处于未批准状态**（`Pending approval`），批准前不拉起子进程 |
| `mcp list` 配置冲突诊断 | 同名服务器在多个作用域配置了不同启动命令/端点时，列表末尾输出 `MCP config diagnostics` → `[Conflicting scopes]` 区块 | 提醒 OAuth token 按 endpoint 隔离不互通，并给出精确的 `claude mcp remove <name> -s ...` 清理建议 |
| 覆盖优先级（已批准/已信任条件下） | 实测 `local` 优先于 `project`，`project` 优先于 `user`；若 `project` 尚未批准则被跳过，由 `user` 顶上 | 排查「改了配置却不生效」时先 `mcp get <name>` 看 `Scope:` 一行确认到底生效的是哪一份 |

## 本机实测：三种作用域落盘位置与四段同名优先级对决

基础脚本把 `CLAUDE_CONFIG_DIR` 指向独立沙盒目录，用 `add-json` 分别向三种作用域写入配置并核对磁盘 JSON 文件结构，随后通过「逐步移除 local」「`project` 从未批准到批准」「再加 local」四步观察 `claude mcp get` 输出的 `Scope:` 变化，并检查 `mcp list` 是否打印 `[Conflicting scopes]` 诊断块。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

CLAUDE = os.environ.get('CLAUDE_BIN') or shutil.which('claude.exe') or shutil.which('claude')
NODE = shutil.which('node')
assert CLAUDE and NODE, 'claude CLI and node must be on PATH'

LAB = Path.cwd() / 'scope-lab'
CFG = LAB / 'cfg'
PROJ = LAB / 'proj'
CFG.mkdir(parents=True)
PROJ.mkdir(parents=True)


def strip_ansi(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]', '', s)
    return s.replace('\r', '')


def run_cc(args, timeout=45, env_extra=None):
    env = {
        **os.environ,
        'CLAUDE_CONFIG_DIR': str(CFG),
        'DISABLE_AUTOUPDATER': '1',
        'NO_COLOR': '1',
        'TERM': 'dumb',
        'CI': 'true',
    }
    if env_extra:
        env.update(env_extra)
    r = subprocess.run([CLAUDE, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=timeout)
    out = strip_ansi((r.stdout + r.stderr).decode('utf-8', errors='replace')).strip()
    return r.returncode, out


def set_trust(trusted):
    cj_file = CFG / '.claude.json'
    cj = json.loads(cj_file.read_text(encoding='utf-8')) if cj_file.exists() else {}
    key = PROJ.as_posix()
    for k in list(cj.get('projects', {}).keys()):
        if k.replace('\\', '/') == key and k != key:
            del cj['projects'][k]
    entry = cj.setdefault('projects', {}).setdefault(key, {})
    entry['hasTrustDialogAccepted'] = trusted
    cj_file.write_text(json.dumps(cj), encoding='utf-8')


SRV = LAB / 'mcp-srv.cjs'
SRV.write_text(
    "const readline = require('node:readline');\n"
    "const rl = readline.createInterface({ input: process.stdin });\n"
    "rl.on('line', (l) => {\n"
    "  if (!l.trim()) return;\n"
    "  const m = JSON.parse(l);\n"
    "  if (m.id === undefined || m.id === null) return;\n"
    "  let result = {};\n"
    "  if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'scope-srv', version: '1.0.0' } };\n"
    "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');\n"
    "});\n",
    encoding='utf-8',
)


def add_scope(name, scope, marker):
    payload = json.dumps({'type': 'stdio', 'command': NODE, 'args': [str(SRV), marker]}, separators=(',', ':'))
    rc, out = run_cc(['mcp', 'add-json', name, payload, '-s', scope])
    assert rc == 0, f'add-json {name} {scope} failed: {out}'


def get_scope_and_status(name):
    rc, out = run_cc(['mcp', 'get', name])
    assert rc == 0, f'mcp get {name} failed: {out}'
    m = re.search(r'Scope:\s*(.+)', out)
    scope_line = m.group(1).strip()
    scope = scope_line.split('(')[0].strip()
    st = 'Connected' if 'Connected' in out and 'Failed' not in out else 'Other'
    return scope, st, out


rc, ver_out = run_cc(['--version'])
ver_m = re.search(r'(\d+\.\d+\.\d+)', ver_out)
assert ver_m, ver_out
ver = ver_m.group(1)

# user + local storage files
add_scope('shared', 'user', 'from-user')
add_scope('shared', 'local', 'from-local')

cj = json.loads((CFG / '.claude.json').read_text(encoding='utf-8'))
key = PROJ.as_posix()
user_in_cj = cj['mcpServers']['shared']['args'][-1] == 'from-user'
local_in_cj_proj = cj['projects'][key]['mcpServers']['shared']['args'][-1] == 'from-local'

set_trust(True)
scope1, st1, _ = get_scope_and_status('shared')
rc, rm_out = run_cc(['mcp', 'remove', 'shared', '-s', 'local'])
assert rc == 0
scope2, st2, _ = get_scope_and_status('shared')

# user + unapproved project -> project pending is skipped
add_scope('tri', 'user', 'marker-user')
add_scope('tri', 'project', 'marker-project')
assert (PROJ / '.mcp.json').exists()
cj_after_proj = json.loads((PROJ / '.mcp.json').read_text(encoding='utf-8'))
proj_in_dot_mcp = cj_after_proj['mcpServers']['tri']['args'][-1] == 'marker-project'

scope_u1, _, _ = get_scope_and_status('tri')

# approve project in settings.local.json
(PROJ / '.claude').mkdir(exist_ok=True)
(PROJ / '.claude' / 'settings.local.json').write_text(json.dumps({'enabledMcpjsonServers': ['tri']}), encoding='utf-8')
scope_u2, st_u2, _ = get_scope_and_status('tri')

# add local too -> local wins
add_scope('tri', 'local', 'marker-local')
scope_u3, st_u3, _ = get_scope_and_status('tri')

rc_list, list_out = run_cc(['mcp', 'list'])
has_conflict_diag = 'Conflicting scopes' in list_out

assert scope1 == 'Local config' and st1 == 'Connected', (scope1, st1)
assert scope2 == 'User config' and st2 == 'Connected', (scope2, st2)
assert user_in_cj and local_in_cj_proj and proj_in_dot_mcp
assert scope_u1 == 'User config', scope_u1
assert scope_u2 == 'Project config' and st_u2 == 'Connected', (scope_u2, st_u2)
assert scope_u3 == 'Local config' and st_u3 == 'Connected', (scope_u3, st_u3)
assert has_conflict_diag

print(f'claude_version={ver}')
print(f'config_storage_ok: user_in_claude_json={user_in_cj} local_in_project_entry={local_in_cj_proj} project_in_dot_mcp_json={proj_in_dot_mcp}')
print(f'local_vs_user_winner: scope={scope1} status={st1}')
print(f'after_remove_local_winner: scope={scope2} status={st2}')
print(f'unapproved_project_skipped_winner: scope={scope_u1}')
print(f'approved_project_beats_user: scope={scope_u2} status={st_u2}')
print(f'local_beats_approved_project: scope={scope_u3} status={st_u3}')
print(f'conflict_diagnostic_printed={has_conflict_diag}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
claude_version=2.1.353
config_storage_ok: user_in_claude_json=True local_in_project_entry=True project_in_dot_mcp_json=True
local_vs_user_winner: scope=Local config status=Connected
after_remove_local_winner: scope=User config status=Connected
unapproved_project_skipped_winner: scope=User config
approved_project_beats_user: scope=Project config status=Connected
local_beats_approved_project: scope=Local config status=Connected
conflict_diagnostic_printed=True
ALL_ASSERTIONS_PASSED
```

![Claude Code MCP 三种配置作用域实测：写入文件、覆盖优先级与退出码陷阱 终端实测输出截图](/images/claude-code-mcp-server-scope-output.png)

落盘核对三个值都是 `True`：user 写进 `.claude.json` 顶层 `mcpServers`、local 写进 `.claude.json` 的 `projects[项目键]` 下、project 单独写进项目目录的 `.mcp.json`。优先级实验完整还原了容易被忽略的一条细节：当 `local` 和 `user` 同名时生效的是 `scope=Local config`，删掉 `local` 后回到 `scope=User config`；而在 `user` 与 `project` 同名但 **`project` 尚未批准**时，Claude Code 直接跳过未批准配置，赢家仍是 `scope=User config`！只有在 `.claude/settings.local.json` 里批准该 `project` 服务器后，赢家才变成 `scope=Project config status=Connected`；此时再加一个 `local` 同名配置，赢家立即变为 `scope=Local config status=Connected`。同时 `conflict_diagnostic_printed=True` 证实 `mcp list` 会自动打印冲突作用域诊断。

## 常见报错与排查对照

MCP 配置「明明加了却连不上」「改了却不生效」时按这张表对照排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `claude mcp list` 显示某服务器 `Not checked (folder not trusted)` | 当前目录尚未通过 Claude Code 的文件夹信任确认，user 级 stdio 服务默认不启动 | 先在该目录跑一次交互式 `claude` 完成信任提示确认（或在受控脚本环境里正确写入项目信任字段）；不要把未信任状态下的 `Not checked` 当成配置坏了 |
| `.mcp.json` 配好了，列表一直显示 `Pending approval` | `.mcp.json` 允许团队共享，安全设计上默认需要用户显式批准才运行其中的命令 | 在本项目里运行 `claude` 按提示批准对应服务器，或确认已批准后重开会话；脚本自动化里切勿强行绕过信任审批 |
| 改了 `project`（`.mcp.json`）里的命令，运行时却还是旧行为 | 本地 `local` 或全局 `user` 作用域里存在同名服务器且优先级更高/当前生效 | 运行 `claude mcp get <名称>` 查看 `Scope:` 字段，必要时 `claude mcp remove <名称> -s local` 去掉本地覆盖 |
| CI 里写了 `claude mcp list` 判断 MCP 健康，失败了流水线却通过 | 进阶实测证明：存在 `× Failed to connect` 服务器时，`mcp list` 和 `mcp get` 的进程退出码**仍然是 `0`** | 不能只检查退出码！解析输出里目标服务器对应行或 `mcp get` 的 `Status:` 行是否包含 `√ Connected`（参考进阶实战的状态解析器） |
| `mcp remove <名称>` 删错了配置或删不掉 | 同名服务器存在于多个作用域，不带 `-s` 只删其中一处；名称不存在时返回码 `1` | 显式加 `-s user` / `-s local` 精准删除；删除后用 `mcp get` 验证剩余作用域行为 |

## 进阶实战：作用域精准删除与非零连接失败的退出码陷阱验证

进阶脚本测试两组在自动化脚本里很要命的细节：第一，`remove` 不带 `-s` 与带 `-s` 对多作用域同名配置的实际删除范围；第二，故意配一个指向不存在脚本文件的 MCP 服务器，分别测 `claude mcp list` 与 `claude mcp get` 的进程退出码，并演示基于 `Status:` 文本的 CI 健康检查函数。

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

LAB = Path.cwd() / 'scope-adv-lab'
CFG = LAB / 'cfg'
PROJ = LAB / 'proj'
CFG.mkdir(parents=True)
PROJ.mkdir(parents=True)


def strip_ansi(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]', '', s)
    return s.replace('\r', '')


def run_cc(args, timeout=50):
    env = {
        **os.environ,
        'CLAUDE_CONFIG_DIR': str(CFG),
        'DISABLE_AUTOUPDATER': '1',
        'NO_COLOR': '1',
        'TERM': 'dumb',
        'CI': 'true',
    }
    r = subprocess.run([CLAUDE, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=timeout)
    return r.returncode, strip_ansi((r.stdout + r.stderr).decode('utf-8', errors='replace')).strip()


(CFG / '.claude.json').write_text(json.dumps({'projects': {PROJ.as_posix(): {'hasTrustDialogAccepted': True}}}), encoding='utf-8')

SRV = LAB / 'ok-srv.cjs'
SRV.write_text(
    "const readline = require('node:readline');\n"
    "const rl = readline.createInterface({ input: process.stdin });\n"
    "rl.on('line', (l) => {\n"
    "  if (!l.trim()) return;\n"
    "  const m = JSON.parse(l);\n"
    "  if (m.id === undefined || m.id === null) return;\n"
    "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'ok-srv', version: '1' } } }) + '\\n');\n"
    "});\n",
    encoding='utf-8',
)


def add_local(name, target_file):
    payload = json.dumps({'type': 'stdio', 'command': NODE, 'args': [str(target_file)]}, separators=(',', ':'))
    rc, out = run_cc(['mcp', 'add-json', name, payload, '-s', 'local'])
    assert rc == 0, out


def health_via_status(name):
    rc, out = run_cc(['mcp', 'get', name])
    m = re.search(r'Status:\s*(.+)', out)
    line = m.group(1).strip() if m else ''
    healthy = ('Connected' in line) and ('Failed' not in line)
    return rc, healthy, out


# Scope-precise remove
add_local('multi', SRV)
rc, _ = run_cc(['mcp', 'add-json', 'multi', json.dumps({'type': 'stdio', 'command': NODE, 'args': [str(SRV), 'u']}, separators=(',', ':')), '-s', 'user'])
rc_rm_u, rm_u_out = run_cc(['mcp', 'remove', 'multi', '-s', 'user'])
cj1 = json.loads((CFG / '.claude.json').read_text(encoding='utf-8'))
user_gone_local_kept = ('multi' not in cj1.get('mcpServers', {})) and ('multi' in cj1['projects'][PROJ.as_posix()]['mcpServers'])
rc_rm_def, _ = run_cc(['mcp', 'remove', 'multi'])
cj2 = json.loads((CFG / '.claude.json').read_text(encoding='utf-8'))
local_gone_after_default = 'multi' not in cj2['projects'][PROJ.as_posix()]['mcpServers']
rc_get_missing, get_missing_out = run_cc(['mcp', 'get', 'multi'])
rc_rm_missing, rm_missing_out = run_cc(['mcp', 'remove', 'multi'])

# Failing server exit codes & CI gate
add_local('bad-srv', LAB / 'missing-server-file-404.cjs')
add_local('good-srv', SRV)

rc_list, list_out = run_cc(['mcp', 'list'])
rc_bad, ok_bad, bad_get_out = health_via_status('bad-srv')
rc_good, ok_good, _ = health_via_status('good-srv')

assert rc_rm_u == 0 and user_gone_local_kept and rc_rm_def == 0 and local_gone_after_default
assert rc_get_missing == 1 and 'No MCP server named "multi"' in get_missing_out
assert rc_rm_missing == 1
assert rc_list == 0 and 'Failed to connect' in list_out
assert rc_bad == 0 and ok_bad is False
assert rc_good == 0 and ok_good is True

print('scope_remove_precision: remove_user_left_local=True default_remove_got_local=True missing_get_exit=1 missing_remove_exit=1')
print(f'failing_server_list_exit_code={rc_list} failing_server_get_exit_code={rc_bad} (both return 0!)')
print(f'status_aware_gate: good_server_healthy={ok_good} bad_server_healthy={ok_bad}')
print(f'naive_exit_only_ci_would_pass_bad_server={(rc_bad == 0)}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
scope_remove_precision: remove_user_left_local=True default_remove_got_local=True missing_get_exit=1 missing_remove_exit=1
failing_server_list_exit_code=0 failing_server_get_exit_code=0 (both return 0!)
status_aware_gate: good_server_healthy=True bad_server_healthy=False
naive_exit_only_ci_would_pass_bad_server=True
ALL_ASSERTIONS_PASSED
```

结果里 `missing_get_exit=1 missing_remove_exit=1` 表示查询/删除不存在的服务器都会明确返回退出码 1；精准删除方面，`remove_user_left_local=True default_remove_got_local=True` 证明带 `-s user` 只删 user 那份留下 local 那份，而不带 `-s` 的 `remove` 随后把剩下的 local 那份删掉了（所以批量清理多作用域同名配置要逐个作用域删或重复执行到 `mcp get` 报找不到为止）。最关键的是第二组实测：配置了必然启动失败的 `bad-srv` 后，`failing_server_list_exit_code=0` 和 `failing_server_get_exit_code=0`——**尽管输出明确写着 `Failed to connect`，两个命令的退出码都是 0**！因此 `naive_exit_only_ci_would_pass_bad_server=True`：只靠 `$LASTEXITCODE` 或 shell `if claude mcp get ...` 判断成败的 CI 脚本会直接把坏配置放行上线。而进阶里的 `status_aware_gate` 解析 `mcp get` 输出的 `Status:` 行（要求包含 `Connected` 且不含 `Failed`），正确得到 `good_server_healthy=True bad_server_healthy=False`。

## 注意事项与适用边界

- 本文实测版本为 Claude Code `2.1.353`（Windows），配置 JSON 的内部结构（如 `.claude.json` 的 `projects` 键路径格式）属于实现细节，升级版本后建议先在不重要的测试目录复核
- 手工直接编辑 `~/.claude.json` 前建议先退出所有正在运行的 Claude Code 会话——运行中的实例退出时可能把内存里的旧配置回写覆盖你的手工修改（`.claude.json` 的自动备份目录也说明它在持续重写该文件）
- 项目共享 `.mcp.json` 时不要把含个人隐私路径（如 `C:/Users/你的用户名/...`）或个人 token 写死在 `.mcp.json` 里，个人私有覆盖放 `local` 作用域
- `local` 作用域在未信任目录也会启动本地命令——如果在临时下载的陌生仓库目录里看到不认识的 `local` 配置，先 `mcp get` 审查启动命令再连接

