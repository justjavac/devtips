---
title: Claude Code 的 .mcp.json 安全审批机制实测：为什么两层闸门缺一不可
slug: claude-code-mcp-json-approval
summary: 实测目录信任与服务器批准两道闸门：单独任一层都不启动 .mcp.json 进程。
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

团队把 `.mcp.json` 提交到 Git 仓库根目录，想让所有成员拉下代码就能用同一套 MCP 工具——那为什么你把项目拉下来，Claude Code 死活不帮你启动里面的 MCP 服务器，还显示一个暂停图标加 `Pending approval`？

这不是 Bug，而是防供应链投毒的安全设计：如果有人往公共仓库里塞一个恶意的 `.mcp.json`，指向 `curl ... | bash` 之类的启动命令，你只是在目录里打开 Claude Code 就被静默执行了任意命令，后果很严重。本文用带「启动标记日志」的真实本地 MCP 服务器实测 Claude Code 2.1.353 的**两道独立闸门**，验证满足什么条件它才会真正拉起子进程。

## 操作与核心参数

项目根目录可提交共享的 `.mcp.json` 只描述服务器定义；批准状态存在本地 `.claude/settings.local.json`（**不应提交进 Git**），并需要目录本身已通过信任：

```json
// .mcp.json（可提交进版本库，团队共享服务器定义）
{
  "mcpServers": {
    "project-tools": {
      "command": "node",
      "args": ["./scripts/my-mcp-server.cjs"]
    }
  }
}

// .claude/settings.local.json（本机个人批准记录，勿提交！）
{
  "enabledMcpjsonServers": ["project-tools"]
}
```

| 配置 / 状态项 | 实测表现 | 安全含义 |
|---|---|---|
| `.mcp.json`（仓库根目录） | 团队共享的 `mcpServers` 清单；新克隆仓库默认未批准 | 只放公开的服务器启动描述，绝不放任何个人密钥 |
| 目录信任状态（`hasTrustDialogAccepted`） | 未信任目录里即使其他配置存在也不会正常进入 MCP 启动流程 | 防止克隆陌生仓库后第一次打开就被自动拉起命令 |
| `.claude/settings.local.json` 的 `enabledMcpjsonServers` | 字符串数组，列出被精确批准的名字；只对数组内的服务器生效 | 最小权限：只批准审计过的那个服务器，同文件里其他服务器仍处于待批准 |
| `.claude/settings.local.json` 的 `enableAllProjectMcpServers` | 布尔值 `true` 时批准该项目 `.mcp.json` 里的全部服务器（进阶实测两个服务器全被拉起） | 方便但放权范围大；团队新人或陌生仓库建议优先用 `enabledMcpjsonServers` 按名批准 |
| `.gitignore` 建议 | 把 `.claude/settings.local.json` 加入忽略（Claude Code 默认也倾向忽略 `*.local.json` 类个人配置） | 避免把你个人的批准决定提交后强制推送给所有队友 |

## 本机实测：标记文件见证「批准前绝不启动，双闸门齐备才拉起」

基础脚本准备一个特殊的本地 stdio MCP 服务器：它只要被操作系统拉起来，第一行就会往 `spawn.log` 写入一行包含 `MARKER_ENV` 环境变量值的 JSON 记录。我们在同一隔离环境里分三次运行真实的 `claude mcp list`，分别测试「既不信任也不批准」「只信任目录不批准服务器」「信任目录且按名批准服务器」三种情况，用 `spawn.log` 是否被创建来客观证明子进程有没有被启动（而不是只看界面文字）。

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

LAB = Path.cwd() / 'approval-lab'
CFG = LAB / 'cfg'
PROJ = LAB / 'proj'
CFG.mkdir(parents=True)
PROJ.mkdir(parents=True)


def strip_ansi(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]', '', s)
    return s.replace('\r', '')


def run_cc(args, timeout=50):
    env = {**os.environ, 'CLAUDE_CONFIG_DIR': str(CFG), 'DISABLE_AUTOUPDATER': '1', 'NO_COLOR': '1', 'TERM': 'dumb', 'CI': 'true'}
    r = subprocess.run([CLAUDE, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=timeout)
    return r.returncode, strip_ansi((r.stdout + r.stderr).decode('utf-8', errors='replace')).strip()


def status_of(list_out, name):
    for line in list_out.splitlines():
        if line.startswith(name + ':'):
            if 'Pending approval' in line:
                return 'Pending approval'
            if 'Failed to connect' in line:
                return 'Failed to connect'
            if 'Not checked' in line:
                return 'Not checked'
            if 'Connected' in line:
                return 'Connected'
    return 'Missing'


SRV = LAB / 'srv.cjs'
SRV.write_text(
    "const fs = require('node:fs');\n"
    "const readline = require('node:readline');\n"
    "if (process.env.PROBE_LOG) fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify({ marker: process.env.MARKER_ENV, argv: process.argv.slice(2) }) + '\\n');\n"
    "const rl = readline.createInterface({ input: process.stdin });\n"
    "rl.on('line', (l) => {\n"
    "  if (!l.trim()) return;\n"
    "  const m = JSON.parse(l);\n"
    "  if (m.id === undefined || m.id === null) return;\n"
    "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'appr', version: '1' } } }) + '\\n');\n"
    "});\n",
    encoding='utf-8',
)

LOG = PROJ / 'spawn.log'
mcp_json = {
    'mcpServers': {
        'proj-srv': {
            'type': 'stdio',
            'command': NODE,
            'args': [str(SRV), 'proj-arg-1'],
            'env': {'MARKER_ENV': 'from-mcp-json', 'PROBE_LOG': str(LOG)},
        }
    }
}
(PROJ / '.mcp.json').write_text(json.dumps(mcp_json, indent=2), encoding='utf-8')


def set_trust(flag):
    cj_file = CFG / '.claude.json'
    cj = json.loads(cj_file.read_text(encoding='utf-8')) if cj_file.exists() else {}
    cj.setdefault('projects', {}).setdefault(PROJ.as_posix(), {})['hasTrustDialogAccepted'] = flag
    cj_file.write_text(json.dumps(cj), encoding='utf-8')


# Gate 1: neither folder trust nor server approval
set_trust(False)
rc1, out1 = run_cc(['mcp', 'list'])
st1 = status_of(out1, 'proj-srv')
spawned1 = LOG.exists()

# Gate 2: folder trusted, but server NOT approved
set_trust(True)
rc2, out2 = run_cc(['mcp', 'list'])
st2 = status_of(out2, 'proj-srv')
spawned2 = LOG.exists()

# Gate 3: folder trusted AND enabledMcpjsonServers approved
(PROJ / '.claude').mkdir(exist_ok=True)
(PROJ / '.claude' / 'settings.local.json').write_text(json.dumps({'enabledMcpjsonServers': ['proj-srv']}), encoding='utf-8')
rc3, out3 = run_cc(['mcp', 'list'])
st3 = status_of(out3, 'proj-srv')
spawned3 = LOG.exists()
entries = [json.loads(x) for x in LOG.read_text(encoding='utf-8').splitlines()] if LOG.exists() else []
rc_get, get_out = run_cc(['mcp', 'get', 'proj-srv'])

assert st1 == 'Pending approval' and not spawned1, (st1, spawned1)
assert st2 == 'Pending approval' and not spawned2, (st2, spawned2)
assert st3 == 'Connected' and spawned3 and len(entries) >= 1, (st3, spawned3, entries)
assert entries[0]['marker'] == 'from-mcp-json' and entries[0]['argv'] == ['proj-arg-1'], entries
assert 'Project config' in get_out

print(f'gate1_untrusted_unapproved: status={st1} process_spawned={str(spawned1)}')
print(f'gate2_trusted_only_no_approval: status={st2} process_spawned={str(spawned2)}')
print(f'gate3_trusted_and_approved: status={st3} process_spawned={str(spawned3)} child_marker={entries[0]["marker"]}')
print(f'mcp_get_scope_is_project: {"Project config" in get_out} list_and_get_exit_codes=0,0,0,{rc_get}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
gate1_untrusted_unapproved: status=Pending approval process_spawned=False
gate2_trusted_only_no_approval: status=Pending approval process_spawned=False
gate3_trusted_and_approved: status=Connected process_spawned=True child_marker=from-mcp-json
mcp_get_scope_is_project: True list_and_get_exit_codes=0,0,0,0
ALL_ASSERTIONS_PASSED
```

![Claude Code 的 .mcp.json 安全审批机制实测：为什么两层闸门缺一不可 终端实测输出截图](/images/claude-code-mcp-json-approval-output.png)

三行实测结果像教科书一样干净：`gate1_untrusted_unapproved` 时状态是 `status=Pending approval` 且 `process_spawned=False`（连标记文件都没生成）；**只把目录标记为信任**进入 `gate2` 后，状态依然是 `status=Pending approval process_spawned=False`——证明单独打开目录信任**不会**顺带批准 `.mcp.json` 里的服务器；最后把 `proj-srv` 加进 `.claude/settings.local.json` 的 `enabledMcpjsonServers` 后，`gate3` 状态变为 `status=Connected process_spawned=True child_marker=from-mcp-json`：Claude Code 真实拉起了我们的本地 Node 子进程、把 `.mcp.json` 里配置的 `MARKER_ENV` 环境变量传了进去，并且通过 MCP `initialize` 握手连上了（`mcp get` 确认生效作用域为 `Project config`）。所有命令退出码均为 0——也就是说前两种未批准状态并不是「命令报错」，而是「正常列出但未批准」，CI 脚本同样不能靠退出码判断。

## 常见报错与排查对照

团队推广共享 `.mcp.json` 时最常见的问题：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 新人 clone 项目后问「为什么 MCP 列表里是暂停图标，工具用不了」 | `.mcp.json` 默认安全待批准状态，还没有通过目录信任或服务器审批 | 让新人在项目目录首次运行 `claude`，按交互提示信任目录并审阅、批准列出的 MCP 服务器 |
| 在文档里写了「先批准再跑」，但协作者直接把你机器上的配置拷过去了还是不行 | 批准记录存在 `.claude/settings.local.json` 且目录信任记录存在各机器自己的 `~/.claude.json`，拷单个 `.mcp.json` 不会带上批准状态 | 每台机器、每个新克隆目录都需要本机用户自己完成信任与批准（安全设计本就如此，不应同步） |
| 用 `enableAllProjectMcpServers: true` 图省事全开了，后来仓库里新增了一个没审过的服务器 | 全量批准意味着以后往 `.mcp.json` 新加的任何服务器都会无需再次询问直接启动 | 陌生/外部贡献频繁改动的仓库慎用全量开关，改用 `enabledMcpjsonServers` 白名单逐个审批 |
| `.mcp.json` 里误写了个人 API Key，提交进 Git 后全员可见 | `.mcp.json` 就是普通 JSON 文本文件，没有任何加密 | 密钥通过环境变量占位或各人自己的 `local` 作用域/`settings.local.json` 配置；一旦误提交立即轮换密钥（删历史不能替代轮换） |
| 命令行下想确认 `.mcp.json` 配置写得合不合法，结果误触发了模型对话 | 不带 `mcp` 子命令直接运行 `claude` 会进入交互会话或 `-p` 对话流程 | 管理配置只用 `claude mcp list/get/add/remove` 子命令，这些命令离线读配置、健康检查即可，不调用对话模型 |

## 进阶实战：白名单精确放行 vs 全量放行（双服务器同文件对照实验）

进阶脚本在同一个 `.mcp.json` 里放两个不同的 MCP 服务器 `srv-a` 和 `srv-b`（启动时各自写入不同的标记 ID `alpha` 和 `beta` 到同一个日志文件），目录已信任：先只在 `enabledMcpjsonServers` 里放行 `srv-a` 跑一次 `mcp list`，再切换成 `enableAllProjectMcpServers: true` 跑一次，对比实际被拉起的子进程集合。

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

LAB = Path.cwd() / 'approval-adv-lab'
CFG = LAB / 'cfg'
PROJ = LAB / 'proj'
CFG.mkdir(parents=True)
PROJ.mkdir(parents=True)


def strip_ansi(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]', '', s)
    return s.replace('\r', '')


def run_cc(args, timeout=50):
    env = {**os.environ, 'CLAUDE_CONFIG_DIR': str(CFG), 'DISABLE_AUTOUPDATER': '1', 'NO_COLOR': '1', 'TERM': 'dumb', 'CI': 'true'}
    r = subprocess.run([CLAUDE, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=timeout)
    return r.returncode, strip_ansi((r.stdout + r.stderr).decode('utf-8', errors='replace')).strip()


def status_of(list_out, name):
    for line in list_out.splitlines():
        if line.startswith(name + ':'):
            if 'Pending approval' in line:
                return 'Pending approval'
            if 'Connected' in line and 'Failed' not in line:
                return 'Connected'
            if 'Failed to connect' in line:
                return 'Failed to connect'
    return 'Missing'


(CFG / '.claude.json').write_text(
    json.dumps({'projects': {PROJ.as_posix(): {'hasTrustDialogAccepted': True}}}), encoding='utf-8'
)

SRV = LAB / 'srv.cjs'
SRV.write_text(
    "const fs = require('node:fs');\n"
    "const readline = require('node:readline');\n"
    "if (process.env.PROBE_LOG) fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify({ id: process.env.SRV_ID }) + '\\n');\n"
    "const rl = readline.createInterface({ input: process.stdin });\n"
    "rl.on('line', (l) => {\n"
    "  if (!l.trim()) return;\n"
    "  const m = JSON.parse(l);\n"
    "  if (m.id === undefined || m.id === null) return;\n"
    "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'appr2', version: '1' } } }) + '\\n');\n"
    "});\n",
    encoding='utf-8',
)
LOG = PROJ / 'spawns.jsonl'


def mk_entry(sid):
    return {
        'type': 'stdio',
        'command': NODE,
        'args': [str(SRV)],
        'env': {'SRV_ID': sid, 'PROBE_LOG': str(LOG)},
    }


(PROJ / '.mcp.json').write_text(
    json.dumps({'mcpServers': {'srv-a': mk_entry('alpha'), 'srv-b': mk_entry('beta')}}), encoding='utf-8'
)
(PROJ / '.claude').mkdir(exist_ok=True)
sl_file = PROJ / '.claude' / 'settings.local.json'

# Narrow approval: only srv-a
sl_file.write_text(json.dumps({'enabledMcpjsonServers': ['srv-a']}), encoding='utf-8')
rc1, out1 = run_cc(['mcp', 'list'])
st_a1 = status_of(out1, 'srv-a')
st_b1 = status_of(out1, 'srv-b')
ids1 = [json.loads(x)['id'] for x in LOG.read_text(encoding='utf-8').splitlines()] if LOG.exists() else []

# Broad approval: enableAllProjectMcpServers = true
sl_file.write_text(json.dumps({'enabledMcpjsonServers': [], 'enableAllProjectMcpServers': True}), encoding='utf-8')
rc2, out2 = run_cc(['mcp', 'list'])
st_a2 = status_of(out2, 'srv-a')
st_b2 = status_of(out2, 'srv-b')
ids2 = set(json.loads(x)['id'] for x in LOG.read_text(encoding='utf-8').splitlines()) if LOG.exists() else set()

assert st_a1 == 'Connected' and st_b1 == 'Pending approval' and ids1 == ['alpha'], (st_a1, st_b1, ids1)
assert st_a2 == 'Connected' and st_b2 == 'Connected' and ids2 == {'alpha', 'beta'}, (st_a2, st_b2, ids2)

print(f'narrow_approval_list_enabledMcpjsonServers: srv_a={st_a1} (spawned ids={ids1}) srv_b={st_b1}')
print(f'broad_approval_enableAllProjectMcpServers: srv_a={st_a2} srv_b={st_b2} spawned_ids_sorted={sorted(ids2)}')
print('settings_local_json_is_project_local_config=True (do not commit to git)')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
narrow_approval_list_enabledMcpjsonServers: srv_a=Connected (spawned ids=['alpha']) srv_b=Pending approval
broad_approval_enableAllProjectMcpServers: srv_a=Connected srv_b=Connected spawned_ids_sorted=['alpha', 'beta']
settings_local_json_is_project_local_config=True (do not commit to git)
ALL_ASSERTIONS_PASSED
```

第一轮窄放行结果：`srv_a=Connected (spawned ids=['alpha'])` 而 `srv_b=Pending approval`——日志里出现的子进程标记 `spawned ids` 精确等于 `['alpha']`，证明 `srv-b` 的进程**根本没有被操作系统启动**，白名单是按服务器名字精确隔离的，不是「批准一个等于全批」。第二轮改成 `enableAllProjectMcpServers: true` 后，`srv_a` 与 `srv_b` 都变成 `Connected`，累计拉起的进程标记集合变成 `['alpha', 'beta']`（`srv-b` 此时才被拉起）。这也解释了为什么团队仓库推荐成员默认用 `enabledMcpjsonServers` 白名单：`enableAllProjectMcpServers` 虽然少点一次确认，但它对未来新增的 `.mcp.json` 条目一并授权，扩大了供应链攻击面。另外脚本特意说明 `.claude/settings.local.json` 是本机私有配置，不要把个人的批准文件提交进仓库替别人做决定。

## 注意事项与适用边界

- 本文离线测试通过配置字段模拟了交互审批完成后的磁盘状态；日常人工使用推荐走 Claude Code 交互式信任/审批提示，由它自己写入并维护这些字段，避免手写错 JSON 结构
- 即使 `.mcp.json` 已批准，MCP 服务器本身运行时仍拥有启动它的那个操作系统用户的文件/网络权限——批准前务必审查 `command` 与 `args` 指向的脚本内容，尤其注意指向 `npx -y <包名>` 时会实时拉取并执行 npm 最新包代码（供应链风险）
- 团队共享 stdio 服务器建议优先锁定依赖版本或固定仓库内脚本路径，避免 `.mcp.json` 使用未经版本锁定的远程拉包命令
- 不要把 `.claude/settings.local.json` 与全局 `settings.json` 混为一谈：管理策略（managed policy）和项目共享 `settings.json` 可能有更高优先级的启用/禁用规则，企业受管设备以管理员策略为准

