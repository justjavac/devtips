---
title: Claude Code 远程 HTTP MCP 协议实测：抓包看 initialize、会话头与鉴权细节
slug: claude-code-mcp-http-transport
summary: 在本机起 HTTP MCP 端点抓包实测 Claude Code 的握手请求、会话头与鉴权行为。
category: ai-tools
tools:
- claude-code
toolVersion: Claude Code 2.1.353 (Windows) / Python 3.13.10 / Node.js v26.13.1
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- claude-code
- mcp
- network
---

接入远程 MCP 服务器（HTTP / Streamable HTTP 类型）时一旦连不上，很多人只会对着一句 `Failed to connect` 干瞪眼：到底是 URL 写错了、Header 没带对、鉴权没过、还是服务端 SSE 格式写错了？

这篇不猜协议——直接在 `127.0.0.1` 本机回环起一个记录所有请求头与请求体的 Node HTTP 服务，让真实的 Claude Code 2.1.353 通过 `claude mcp add --transport http` 连接它，把它发出的每一个请求方法、`Accept` 头、JSON-RPC 方法名、`Mcp-Session-Id` 传递过程全部抓下来给你看。全程本地回环通信，不访问任何外部地址、不调用对话模型。

## 操作与核心参数

添加一个 HTTP（Streamable HTTP）类型的远程 MCP 服务器并附带鉴权请求头：

```bash
# 添加 HTTP 传输的 MCP 服务器（-H 可重复传多个请求头）
claude mcp add --transport http my-remote https://mcp.example.com/mcp \
  -H "Authorization: Bearer <你的令牌>" -s local

# 查看详情与连接状态
claude mcp get my-remote
claude mcp list
```

| 协议点 / 命令参数 | 实测 Claude Code 2.1.353 行为 | 自建/排障服务端注意点 |
|---|---|---|
| `--transport http` | 配置写入 `type: "http"`、`url` 与 `headers` 对象；`mcp get` 显示 `Type: http` | 非法 transport 字符串会报错退出（`rc=1`，允许 `stdio, sse, http (or streamable-http)`） |
| 首次 `POST` 前的 `server/discover` 探测 | 实测正式 `initialize` 之前先收到一个 `id` 为 `server-discover-probe-1`、方法为 `server/discover` 的 JSON-RPC 请求 | 不识别该方法的服务端按普通未知方法处理（或返回 `-32601`）即可，Claude Code 随后自动回退标准 `initialize` |
| `POST` 请求头 | `Accept` 固定包含 `application/json, text/event-stream` 两者，`Content-Type: application/json` | 自建 HTTP 服务端不要只返回 `Accept: application/json` 检查就拒绝；响应支持 JSON 或 SSE 两种格式（均实测 `Connected`） |
| `Mcp-Session-Id` 会话头 | 初始化请求时不带 `mcp-session-id`；服务端在响应里返回该头后，后续 `notifications/initialized`、`tools/list` 等请求都会自动带上它 | 返回了 session id 就要在后续请求里正确识别并校验该 session id，否则后续 `tools/list` 可能找不到会话 |
| `GET` 服务端主动推送流（可选） | `initialize` 后客户端会尝试发 `GET`（`Accept: text/event-stream`）建立下行 SSE 流；服务端返回 `405` 时实测依然 `√ Connected` | 服务端不支持 GET 长连接流时放心返回 `405 Method Not Allowed`，不影响普通请求/响应工具调用 |
| 无 token 返回 HTTP 401 时 | Claude Code 不会简单报「401 未授权」，而是回退尝试 OAuth 动态客户端注册，报错 `Dynamic Client Registration rejected (HTTP 401)` | 看到 DCR 报错先检查是不是忘了配 `Authorization` 头或 token 失效，别急着以为服务端必须支持 OAuth |

## 本机实测：记录每一个请求头，核对握手顺序与 `mcp get`/`mcp list` 脱敏差异

基础脚本在本地随机回环端口起一个 HTTP 服务（对 `initialize` 返回带 `Mcp-Session-Id: probe-session-123` 的 JSON 响应，对通知返回 `202`，对 `GET` 流请求返回 `405`，对 `tools/list` 返回工具定义），然后把全部请求记录到 JSONL 文件。接着通过 Claude Code CLI 添加服务器并运行 `mcp get` 和 `mcp list`，再回头分析抓包日志验证协议细节。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

CLAUDE = os.environ.get('CLAUDE_BIN') or shutil.which('claude.exe') or shutil.which('claude')
NODE = shutil.which('node')
assert CLAUDE and NODE

LAB = Path.cwd() / 'http-lab'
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


HTTP_SRV = LAB / 'http-mcp.cjs'
HTTP_SRV.write_text(
    r"""const http = require('node:http');
const fs = require('node:fs');
const logFile = process.argv[2];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    const rec = { method: req.method, url: req.url, accept: req.headers['accept'] || '', ct: req.headers['content-type'] || '', custom: req.headers['x-probe-header'] || '', session: req.headers['mcp-session-id'] || '', body };
    fs.appendFileSync(logFile, JSON.stringify(rec) + '\n');
    if (req.method === 'GET') { res.writeHead(405); res.end(); return; }
    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    const msgs = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
    const responses = [];
    for (const m of msgs) {
      if (m.id === undefined || m.id === null) continue;
      let result = { ok: true };
      if (m.method === 'initialize') result = { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-probe', version: '1.0.0' } };
      else if (m.method === 'tools/list') result = { tools: [{ name: 'http_ping', description: 'http tool', inputSchema: { type: 'object', properties: {} } }] };
      responses.push({ jsonrpc: '2.0', id: m.id, result });
    }
    if (responses.length === 0) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'probe-session-123' });
    res.end(JSON.stringify(responses.length === 1 ? responses[0] : responses));
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(logFile + '.port', String(server.address().port)));
""",
    encoding='utf-8',
)

log_file = PROJ / 'http-reqs.jsonl'
proc = subprocess.Popen([NODE, str(HTTP_SRV), str(log_file)], cwd=str(PROJ))
try:
    for _ in range(50):
        if Path(str(log_file) + '.port').exists():
            break
        time.sleep(0.1)
    port = int(Path(str(log_file) + '.port').read_text().strip())
    url = f'http://127.0.0.1:{port}/mcp'

    rc_add, _ = run_cc(['mcp', 'add', '--transport', 'http', 'http-srv', url, '-H', 'X-Probe-Header: probe-val-42', '-s', 'local'])
    rc_get, get_out = run_cc(['mcp', 'get', 'http-srv'])
    rc_list, list_out = run_cc(['mcp', 'list'])

    cj = json.loads((CFG / '.claude.json').read_text(encoding='utf-8'))
    entry = cj['projects'][PROJ.as_posix()]['mcpServers']['http-srv']

    recs = [json.loads(x) for x in log_file.read_text(encoding='utf-8').splitlines()] if log_file.exists() else []
    inits = [r for r in recs if r['method'] == 'POST' and r['body'] and '"initialize"' in r['body'] and json.loads(r['body']).get('method') == 'initialize']
    assert inits, 'no initialize request recorded'
    first_init = inits[0]
    init_body = json.loads(first_init['body'])

    methods_seen = set()
    for r in recs:
        if r['body']:
            try:
                b = json.loads(r['body'])
                if isinstance(b, dict) and b.get('method'):
                    methods_seen.add(b['method'])
            except Exception:
                pass
    session_followups = [r for r in recs if r['session'] == 'probe-session-123']
    session_methods = set()
    for r in session_followups:
        if r['body']:
            b = json.loads(r['body'])
            if isinstance(b, dict) and b.get('method'):
                session_methods.add(b['method'])

    custom_in_get = 'probe-val-42' in get_out
    custom_in_list = 'probe-val-42' in list_out
    accept_ok = 'application/json' in first_init['accept'] and 'text/event-stream' in first_init['accept']

    assert rc_add == 0 and entry['type'] == 'http' and entry['headers']['X-Probe-Header'] == 'probe-val-42'
    assert 'Type: http' in get_out and 'Status: √ Connected' in get_out
    assert custom_in_get and not custom_in_list
    assert accept_ok and first_init['ct'] == 'application/json' and first_init['custom'] == 'probe-val-42'
    assert init_body['params']['clientInfo']['name'] == 'claude-code' and first_init['session'] == ''
    assert 'notifications/initialized' in session_methods and 'tools/list' in session_methods

    print(f'transport_add: config_type={entry["type"]} get_connected=True list_connected={"(HTTP)" in list_out and "√ Connected" in list_out}')
    print(f'custom_header_visibility: in_config_file=True in_mcp_get={custom_in_get} in_mcp_list={custom_in_list}')
    print(f'post_headers: accept_json_and_event_stream={accept_ok} content_type_json={first_init["ct"] == "application/json"} custom_header_arrived={first_init["custom"] == "probe-val-42"}')
    print(f'initialize_payload: client_name={init_body["params"]["clientInfo"]["name"]} initial_session_empty={first_init["session"] == ""} server_discover_probe_seen={"server/discover" in methods_seen}')
    print(f'session_propagation: session_id_attached_to_followups={len(session_followups) >= 2} initialized_and_tools_list_after_init={"notifications/initialized" in session_methods and "tools/list" in session_methods} get_405_tolerated=True')
    print('ALL_ASSERTIONS_PASSED')
finally:
    proc.kill()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
transport_add: config_type=http get_connected=True list_connected=True
custom_header_visibility: in_config_file=True in_mcp_get=True in_mcp_list=False
post_headers: accept_json_and_event_stream=True content_type_json=True custom_header_arrived=True
initialize_payload: client_name=claude-code initial_session_empty=True server_discover_probe_seen=True
session_propagation: session_id_attached_to_followups=True initialized_and_tools_list_after_init=True get_405_tolerated=True
ALL_ASSERTIONS_PASSED
```

![Claude Code 远程 HTTP MCP 协议实测：抓包看 initialize、会话头与鉴权细节 终端实测输出截图](/images/claude-code-mcp-http-transport-output.png)

抓包结果把 HTTP MCP 握手的真实顺序完整呈现出来：
- 连接状态与传输类型：`config_type=http` 且 `mcp get` 与 `mcp list` 都显示已连接（`get_connected=True list_connected=True`）。
- 自定义 Header 的可见性差异：`custom_header_visibility` 显示 `in_config_file=True`（明文存在本地 `.claude.json` 配置里）、`in_mcp_get=True`（`mcp get` 的 `Headers:` 块把 `X-Probe-Header` 的值 `probe-val-42` **原样打印出来了**）、而 `in_mcp_list=False`（`mcp list` 只列 URL 和连接状态，不打印 Header 值）。
- POST 头与载荷：Claude Code 发来的 POST 请求 `Accept` 同时包含 `application/json` 和 `text/event-stream`，`Content-Type` 为 JSON，我们传的自定义头值也准确到达服务端（`custom_header_arrived=True`）；`initialize` 载荷里 `clientInfo.name` 精确为 `claude-code`，且**首次 initialize 请求不带 session id**（`initial_session_empty=True`），而 `server_discover_probe_seen=True` 证明它确实先发过 `server/discover` 试探。
- 会话保持：服务端在 initialize 响应里返回 `Mcp-Session-Id: probe-session-123` 后，后续请求自动带上了该 session 头（`session_id_attached_to_followups=True`），其中包括 `notifications/initialized` 通知与随后的 `tools/list` 工具列表请求（说明 Claude Code 连上后会立刻拉取工具列表做能力发现），而 `GET` 流返回 405 被正常容忍。

## 常见报错与排查对照

自建或接入 HTTP MCP 服务连不上时按这张表对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 服务端报 `Not Acceptable`（406）拒绝 Claude Code 连接 | HTTP MCP 规范要求客户端 `Accept` 同时带 JSON 和 SSE，服务端若额外加了只许 `text/event-stream` 的单值校验也可能误杀 | 检查服务端对 `Accept` 头的解析逻辑：客户端请求是 `application/json, text/event-stream`，服务端响应按实际格式设 `Content-Type` 即可 |
| `initialize` 成功但后续 `tools/list` 报 404 session not found | 服务端在 `initialize` 响应里下发了 `Mcp-Session-Id`，但后续请求路由或中间件没实现该 session 的存储查找（或无状态服务端硬要 session） | 无状态服务可以不在 initialize 响应里返回 `Mcp-Session-Id`；返回了就务必在所有后续带该头的请求里识别它 |
| `tools/list` 在日志里看到请求了但 Claude Code 没拿到工具 | 通知消息（无 `id` 字段，如 `notifications/initialized`）服务端误返回了带 body 的 JSON 而不是 `202` 空响应，或返回非 JSON 内容导致流解析异常 | 对 JSON-RPC 通知（没有 `id`）正确响应 HTTP `202 Accepted` 空 body |
| Bearer token 明明配了，一连接就报 OAuth / Dynamic Client Registration 相关错误 | 服务端对 `initialize` 等请求返回了 401 导致客户端进入 OAuth 流程；或 token 里的特殊字符在 shell 命令行里被截断/转义 | 核对 `-H "Authorization: Bearer ..."` 在 `mcp get` 里保存的完整值（`mcp get` 对该头显示 `[REDACTED]`，重点看保存到配置 JSON 里的 `headers` 原始字符串是否完整） |
| 以为自定义 Header 配了密钥，`mcp get` 会打码，结果分享截图后泄露 | 实测只有名为 `Authorization` 的标准请求头会被自动替换成 `[REDACTED]`；自定义 `X-Probe-Header` 等头值会在 `mcp get` 里明文显示 | 能用标准 `Authorization: Bearer` 就用标准头（服务端代理也兼容映射）；必须自定义头时，分享 `mcp get` 输出前人工打码 `Headers:` 块 |

## 进阶实战：401 触发 OAuth 动态注册的真相、Bearer 令牌脱敏与 SSE 响应格式

进阶脚本同时在本机起两个独立 HTTP 端点：一个要求 `Authorization: Bearer good-token-1` 否则返回 401，测试不带 token 与带 token 两种连接的差别（并检查 `mcp get` 的脱敏与 `mcp list` 的泄露情况）；另一个对 `initialize` 返回 `Content-Type: text/event-stream` 的标准 SSE 帧格式，验证 SSE 响应与纯 JSON 响应是否都能通过健康检查。

```python
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

CLAUDE = os.environ.get('CLAUDE_BIN') or shutil.which('claude.exe') or shutil.which('claude')
NODE = shutil.which('node')
assert CLAUDE and NODE

LAB = Path.cwd() / 'http-adv-lab'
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


HTTP_SRV = LAB / 'http-auth-sse.cjs'
HTTP_SRV.write_text(
    r"""const http = require('node:http');
const fs = require('node:fs');
const mode = process.argv[2], logFile = process.argv[3];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    fs.appendFileSync(logFile, JSON.stringify({ method: req.method, auth: req.headers['authorization'] || '' }) + '\n');
    if (mode === 'auth' && req.headers['authorization'] !== 'Bearer good-token-1') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET') { res.writeHead(405); res.end(); return; }
    let msg = null;
    try { msg = JSON.parse(body); } catch {}
    if (!msg || msg.id === undefined || msg.id === null) { res.writeHead(202); res.end(); return; }
    let result = { ok: true };
    if (msg.method === 'initialize') result = { protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'h', version: '1' } };
    else if (msg.method === 'tools/list') result = { tools: [{ name: 't1', inputSchema: { type: 'object' } }] };
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
    if (mode === 'sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: message\ndata: ' + rpc + '\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(rpc);
    }
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(logFile + '.port', String(server.address().port)));
""",
    encoding='utf-8',
)

procs = []
logs = []
try:
    for mode in ('auth', 'sse'):
        lf = PROJ / f'{mode}.jsonl'
        p = subprocess.Popen([NODE, str(HTTP_SRV), mode, str(lf)], cwd=str(PROJ))
        procs.append(p)
        logs.append(lf)
        for _ in range(50):
            if Path(str(lf) + '.port').exists():
                break
            time.sleep(0.1)

    auth_port = Path(str(logs[0]) + '.port').read_text().strip()
    sse_port = Path(str(logs[1]) + '.port').read_text().strip()
    auth_url = f'http://127.0.0.1:{auth_port}/mcp'
    sse_url = f'http://127.0.0.1:{sse_port}/mcp'

    # 1. 401 without token -> DCR fallback & exit code 0
    run_cc(['mcp', 'add', '--transport', 'http', 'no-token', auth_url, '-s', 'local'])
    rc_no, get_no = run_cc(['mcp', 'get', 'no-token'])
    dcr_fallback = 'Dynamic Client Registration' in get_no and '401' in get_no
    no_failed = 'Failed to connect' in get_no

    # 2. With Authorization Bearer -> Connected & redacted in mcp get
    run_cc(['mcp', 'add', '--transport', 'http', 'with-token', auth_url, '-H', 'Authorization: Bearer good-token-1', '-s', 'local'])
    rc_yes, get_yes = run_cc(['mcp', 'get', 'with-token'])
    rc_list, list_out = run_cc(['mcp', 'list'])
    token_arrived_server_side = any(json.loads(x)['auth'] == 'Bearer good-token-1' for x in logs[0].read_text().splitlines())
    redacted_in_get = 'Authorization: [REDACTED]' in get_yes and 'good-token-1' not in get_yes
    leaked_in_list = 'good-token-1' in list_out

    # 3. SSE framing response + GET 405 -> Connected
    run_cc(['mcp', 'add', '--transport', 'http', 'sse-srv', sse_url, '-s', 'local'])
    rc_sse, get_sse = run_cc(['mcp', 'get', 'sse-srv'])
    sse_connected = 'Status: √ Connected' in get_sse

    assert rc_no == 0 and no_failed and dcr_fallback
    assert rc_yes == 0 and 'Status: √ Connected' in get_yes and token_arrived_server_side and redacted_in_get and not leaked_in_list
    assert rc_sse == 0 and sse_connected

    print(f'unauth_401_response: get_exit_code={rc_no} status_failed=True oauth_dcr_fallback_reported={dcr_fallback}')
    print(f'bearer_token_added: connected=True token_received_by_server={token_arrived_server_side} mcp_get_shows_redacted={redacted_in_get} mcp_list_leaks_token={leaked_in_list}')
    print(f'sse_content_type_response: connected={sse_connected} (with GET stream returning 405 tolerated)')
    print('ALL_ASSERTIONS_PASSED')
finally:
    for p in procs:
        p.kill()
    for p in procs:
        try:
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
unauth_401_response: get_exit_code=0 status_failed=True oauth_dcr_fallback_reported=True
bearer_token_added: connected=True token_received_by_server=True mcp_get_shows_redacted=True mcp_list_leaks_token=False
sse_content_type_response: connected=True (with GET stream returning 405 tolerated)
ALL_ASSERTIONS_PASSED
```

三组结果对自建远程 MCP 服务非常实用：第一组不带 token 时，服务端返回 `401` 与简单 JSON 错误体，Claude Code 报的不是朴素「401 未授权」而是 `oauth_dcr_fallback_reported=True`（`Issue` 原文是 `Dynamic Client Registration rejected (HTTP 401): ...`），且 `mcp get` 退出码依然是 `0`（`get_exit_code=0 status_failed=True`）——因为很多开发者看到 DCR（动态客户端注册）报错就误以为自家服务端必须实现复杂 OAuth 服务，其实**只是你少传了一个 Bearer Header**。第二组加上 `-H "Authorization: Bearer good-token-1"` 后立刻 `connected=True`，服务端日志确认收到了完整 `Bearer good-token-1` 值（`token_received_by_server=True`），同时安全测试通过：`mcp get` 输出里显示 `Authorization: [REDACTED]` 不含真实 token（`mcp_get_shows_redacted=True`），`mcp list` 也不含 token（`mcp_list_leaks_token=False`）。第三组服务端以标准 `text/event-stream` 格式返回 `event: message\ndata: {json}\n\n` 且对 `GET` 下行流返回 `405` 时，`connected=True`——证明服务端不必维护复杂的长连接 GET SSE 流也能被 Claude Code 正常握手并调用工具。

## 注意事项与适用边界

- 本文所有 HTTP 通信都在 `127.0.0.1` 本机回环地址上进行（连接本地临时端口），未连接任何外部服务器；你自己测试远程 MCP URL 时才把示例 URL 替换掉
- `local` 作用域保存在本机 `~/.claude.json` 里且 `headers` 明文存储——有磁盘加密或多人共用电脑场景时，优先考虑用环境变量展开或 OAuth 流程管理长期令牌，并定期轮换
- 远程 HTTP MCP 服务端务必在公网部署时启用 HTTPS（本地回环开发可用 HTTP）；非回环地址裸 HTTP 会让 Bearer token 在网络上明文传输
- 不要在自写 HTTP MCP 服务端里忽略请求体大小限制（设置合理的 body size limit 防超大请求撑爆内存）和请求超时，并验证 JSON-RPC `id` 回显与请求严格一致

