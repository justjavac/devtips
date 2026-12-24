---
title: MCP stdio 协议实战：写一个最小 Server 并搞清 isError 与 JSON-RPC error 的区别
slug: mcp-stdio-minimal-server
summary: 纯 Node 实现最小 MCP stdio 服务端并实测握手、工具调用与两类错误的协议差异。
category: agents
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- mcp
- nodejs
- json
---

MCP（Model Context Protocol）是 AI 应用连接外部工具/数据源的一套开放协议。stdio 传输是它的本地主力形态：宿主客户端（如 Claude Code、桌面 AI 应用）把你的脚本作为子进程拉起来，通过子进程的 **stdin 发请求、stdout 收响应**，消息格式是**一行一条 JSON 的 JSON-RPC 2.0**（newline-delimited JSON）。

手写 MCP 客户端或接入第三方 server 时最容易混淆的一个协议细节是：调用工具出错时，到底是返回 JSON-RPC 顶层的 `error` 对象，还是返回正常的 `result` 但里面放 `isError: true`？这篇用纯 Node（零第三方 npm 依赖）写一个最小 MCP stdio server 并配套测试客户端实跑验证这两类错误的边界，顺带验证 stdout 日志污染隔离。

## 操作与核心参数

最小 stdio MCP 服务端骨架：按行缓冲解析 stdin JSON 消息，只对带 `id` 的请求回包；协议错误走 `error` 字段，工具内部业务失败走 `result.isError: true`：

```javascript
import process from 'node:process';

process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id == null) continue; // 通知（无 id）不回复
    // initialize 返回 protocolVersion / capabilities / serverInfo
    // tools/list 返回 { tools: [...] }
    // tools/call 业务失败：{ content: [{ type: 'text', text: '原因' }], isError: true }
    // 未知方法 -32601、非法参数/未知工具 -32602 走 error: { code, message }
  }
});
// 重要：任何调试日志只能写 stderr（process.stderr.write），绝不用 console.log 污染 stdout！
```

| 协议要素 / 错误码 | 含义与规范约定 | 本文实测表现 |
|---|---|---|
| stdio 帧格式 | 每条消息一行紧凑 JSON（以 `\n` 结尾），UTF-8 编码；单条 JSON 内部不能含未转义的原始换行 | 客户端 `JSON.parse` 按行解析，`stdout_all_valid_json=true` |
| 通知（Notification） | 没有 `id` 字段的消息（如 `notifications/initialized`）**不需要也不允许**返回响应包 | 客户端发送通知后正常等待后续请求响应，子进程不会多发多余行 |
| JSON-RPC `error` 协议层错误 | 方法不存在用 `-32601 Method not found`；参数非法/工具名不存在等请求本身无效用 `-32602 Invalid params` | 客户端请求 `no_such_tool` 时 Promise reject 并拿到 `error_code=-32602`；进阶未知方法拿到 `-32601` |
| 工具 `result.isError: true` | 请求本身合法、工具也找到了，但工具执行过程业务失败（如除零、文件不存在、外部 API 超时） | `divide` 除 0 返回 `result` 正常返回、内容文本写明原因且 `isError=true`（这样模型能读到错误文本自我修正） |
| stdout 与 stderr 分工 | stdout **只准**写 JSON-RPC 协议消息；日志、调试信息、启动横幅必须写 stderr | 服务端启动时故意往 stderr 写启动日志，握手与调用完全不受影响（`stderr_got_boot_log=true`） |
| 生命周期退出 | 客户端关闭子进程 stdin（EOF）时服务端应停止读取并正常退出（退出码 `0`） | `child.stdin.end()` 后子进程干净退出（`child_exit_code=0`） |

## 本机实测：Node 客户端 spawn 服务端跑通完整请求序列

基础脚本在临时目录写出一个约 60 行的最小 MCP stdio 服务端（提供 `add` 和 `divide` 两个工具），再用 Node `child_process.spawn` 拉起它作为子进程，依次完成 `initialize` 握手、`notifications/initialized` 通知、`ping`、`tools/list`、正常加法、除零业务错误、未知工具协议错误共 7 步请求/通知交互，最后关闭 stdin 回收子进程。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dir = path.join(process.cwd(), 'mcp-mini-lab');
fs.mkdirSync(dir, { recursive: true });
const serverPath = path.join(dir, 'server.mjs');

// Minimal stdio MCP server: newline-delimited JSON-RPC on stdout; logs ONLY to stderr
fs.writeFileSync(serverPath, String.raw`
process.stderr.write('[mini-server] boot ok (log on stderr)\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue; // notification: no response
    const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    const fail = (code, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }) + '\n');
    if (msg.method === 'initialize') {
      send({ protocolVersion: msg.params.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'mini-mcp', version: '1.0.0' } });
    } else if (msg.method === 'ping') {
      send({});
    } else if (msg.method === 'tools/list') {
      send({ tools: [
        { name: 'add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
        { name: 'divide', description: 'Divide a by b', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
      ] });
    } else if (msg.method === 'tools/call') {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      if (name === 'add') {
        send({ content: [{ type: 'text', text: String(args.a + args.b) }], isError: false });
      } else if (name === 'divide') {
        if (args.b === 0) {
          send({ content: [{ type: 'text', text: 'division by zero is undefined' }], isError: true });
        } else {
          send({ content: [{ type: 'text', text: String(args.a / args.b) }], isError: false });
        }
      } else {
        fail(-32602, 'Unknown tool: ' + name);
      }
    } else {
      fail(-32601, 'Method not found');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

function connect(script) {
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let nextId = 1;
  const pending = new Map();
  const allStdoutLines = [];
  const nonJsonLines = [];
  let stderrText = '';

  child.stderr.on('data', (d) => { stderrText += d; });
  child.stdin.on('error', () => {});

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    allStdoutLines.push(line);
    let msg;
    try { msg = JSON.parse(line); } catch { nonJsonLines.push(line); return; }
    if (msg.id !== undefined && msg.id !== null && pending.has(String(msg.id))) {
      const p = pending.get(String(msg.id));
      pending.delete(String(msg.id));
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { rpcCode: msg.error.code }));
      else p.resolve(msg.result);
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(String(id))) reject(new Error('timeout waiting ' + method));
      }, 5000);
      pending.set(String(id), { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    child.stdin.end();
    return new Promise((resolve) => child.on('close', (code) => resolve(code)));
  }

  return { request, notify, close, nonJsonLines, getStderr: () => stderrText };
}

const c = connect(serverPath);
const init = await c.request('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0' },
});
c.notify('notifications/initialized', {});

const pong = await c.request('ping', {});
const list = await c.request('tools/list', {});
const addRes = await c.request('tools/call', { name: 'add', arguments: { a: 19, b: 23 } });
const divRes = await c.request('tools/call', { name: 'divide', arguments: { a: 10, b: 0 } });

let unknownErrCode = null;
let unknownErrMsg = '';
try {
  await c.request('tools/call', { name: 'no_such_tool', arguments: {} });
} catch (e) {
  unknownErrCode = e.rpcCode;
  unknownErrMsg = e.message;
}

await new Promise((r) => setTimeout(r, 50));
const exitCode = await c.close();

const toolNames = list.tools.map((t) => t.name).join(',');
assertChecks();

function assertChecks() {
  const ok = init.serverInfo.name === 'mini-mcp'
    && init.protocolVersion === '2025-06-18'
    && toolNames === 'add,divide'
    && addRes.content[0].text === '42' && addRes.isError === false
    && divRes.isError === true && divRes.content[0].text.includes('division by zero')
    && unknownErrCode === -32602
    && c.nonJsonLines.length === 0
    && c.getStderr().includes('boot ok')
    && exitCode === 0;
  if (!ok) {
    console.error({ init, toolNames, addRes, divRes, unknownErrCode, nonJson: c.nonJsonLines, stderr: c.getStderr(), exitCode });
    throw new Error('MCP mini server assertions failed');
  }
}

console.log(`initialize_server=${init.serverInfo.name}@${init.serverInfo.version} protocol=${init.protocolVersion} ping_empty_object=${Object.keys(pong).length === 0}`);
console.log(`tools_list_names=${toolNames} add_tool_text=${addRes.content[0].text} add_isError=${addRes.isError}`);
console.log(`business_error_result: divide_by_zero_isError=${divRes.isError} text=[${divRes.content[0].text}]`);
console.log(`protocol_error_jsonrpc: unknown_tool_error_code=${unknownErrCode} error_message=[${unknownErrMsg}]`);
console.log(`stdio_hygiene: stdout_all_valid_json=${c.nonJsonLines.length === 0} stderr_got_boot_log=${c.getStderr().includes('boot ok')} child_exit_code=${exitCode}`);
console.log('ALL_ASSERTIONS_PASSED');
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
initialize_server=mini-mcp@1.0.0 protocol=2025-06-18 ping_empty_object=true
tools_list_names=add,divide add_tool_text=42 add_isError=false
business_error_result: divide_by_zero_isError=true text=[division by zero is undefined]
protocol_error_jsonrpc: unknown_tool_error_code=-32602 error_message=[Unknown tool: no_such_tool]
stdio_hygiene: stdout_all_valid_json=true stderr_got_boot_log=true child_exit_code=0
ALL_ASSERTIONS_PASSED
```

![MCP stdio 协议实战：写一个最小 Server 并搞清 isError 与 JSON-RPC error 的区别 终端实测输出截图](/images/mcp-stdio-minimal-server-output.png)

服务端返回的协议细节与预期完全一致：握手返回 `initialize_server=mini-mcp@1.0.0` 并回显了客户端提议的协议版本 `protocol=2025-06-18`；`ping` 返回空结果对象（`ping_empty_object=true`）。`tools/list` 正确列出了两个工具（`tools_list_names=add,divide`）。调用 `add`（19+23）返回 `add_tool_text=42` 且 `add_isError=false`。
**最有教学价值的是后两行错误的结构对比**：
- 业务执行失败（10 除以 0）：属于合法的工具调用但运行出错，服务端返回正常 `result` 且 `divide_by_zero_isError=true`、文本内容是给模型看的友好说明 `text=[division by zero is undefined]`——MCP 宿主会把这段内容作为工具结果喂回给大模型，让模型知道「哦，除数不能为 0，我得换个参数再问」！
- 协议层无效请求（调用根本不存在的 `no_such_tool`）：服务端返回 JSON-RPC 标准 `error` 对象，客户端 Promise reject 并拿到 `unknown_tool_error_code=-32602` 与错误消息 `[Unknown tool: no_such_tool]`——这类错误通常不会原样当工具输出给模型，而是提示客户端配置/调用逻辑有误。
最后 `stdio_hygiene` 显示服务端写到 stderr 的启动日志被正确收集（`stderr_got_boot_log=true`），而 stdout 上的每一行都成功解析为合法 JSON（`stdout_all_valid_json=true`），关闭 stdin 后子进程以 `child_exit_code=0` 干净退出。

## 常见报错与排查对照

自写 MCP Server 最常见的翻车点都集中在这张表里：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 客户端报 `Unexpected token ... JSON.parse` 或 `CONNECTION_CLOSED` 连不上 server | 在 server 里顺手写了 `console.log('server started')` 或依赖库往 stdout 打了启动横幅，污染了 JSON-RPC 帧流 | 把所有 `console.log` 改成 `console.error`（stderr）；同时检查所用第三方库有没有默认往 stdout 打日志的行为 |
| 把服务端写成 `Content-Length: N\r\n\r\n{...}` 帧头格式，对方完全不回 | 那是 LSP 的默认帧格式；**MCP stdio 用的是换行分隔 JSON（NDJSON）**，不用 Content-Length 头 | 每条消息 `JSON.stringify(msg) + '\n'` 一次写出，解析端按 `\n` 分行（或读行接口）处理 |
| 客户端发 `notifications/initialized` 后收到服务端一条 id 为 null/undefined 的空响应，随后报错 | 服务端对所有消息（包括无 `id` 的通知）都回包并带上 `id: null` 或非法 id | 解析到 `msg.id` 为 undefined 或 null 的通知消息时执行完逻辑直接 `return`，**不要写任何响应到 stdout** |
| 把所有工具失败都包成 JSON-RPC `error` 抛出，导致模型永远看不到具体失败原因只能收到宿主通用报错 | 把工具业务异常（如「库存不足」「文件不存在」）与协议错误混为一谈 | 工具业务失败返回正常 `result` + `isError: true` + 人类/模型可读的错误描述文本；只有方法不存在、参数结构不符等协议错误才用 JSON-RPC `error` |
| 子进程一直不退出，客户端关闭后残留僵尸 node 进程 | 服务端除了监听 stdin 外还开了定时器/HTTP 端口/数据库连接池且没有清理，或没处理 stdin `end` 事件 | 监听 `process.stdin.on('end', ...)` 关闭资源并 `process.exit(0)`；客户端也要确保在退出前关闭 stdin 或杀掉子进程（见下一篇客户端文章） |

## 进阶实战：方法不存在 vs 参数非法的错误码分工与批量任务单次往返

进阶脚本再写一个服务端测试更严格的三类分支：未实现的协议方法（调用 `resources/list` 期望 `-32601`）、工具 `strict_param_add` 收到字符串类型的 `a` 参数时返回参数校验错误（`-32602` 而非笼统业务失败），以及工具 `batch_echo_ids` 一次接收 10 个数字列表在单次 JSON-RPC 往返里返回汇总 JSON 字符串，另外测试调用时完全不传 `arguments` 可选字段时的服务端健壮性。

```javascript
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dir = path.join(process.cwd(), 'mcp-batch-lab');
fs.mkdirSync(dir, { recursive: true });
const serverPath = path.join(dir, 'batch-server.mjs');

fs.writeFileSync(serverPath, String.raw`
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    const reply = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...obj }) + '\n');
    if (msg.method === 'initialize') {
      reply({ result: { protocolVersion: msg.params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'batch-srv', version: '1' } } });
    } else if (msg.method === 'tools/call') {
      const { name, arguments: a } = msg.params || {};
      if (name === 'batch_echo_ids') {
        // Simulate server handling a batch internally and returning array result with total count
        const items = (a && a.items) || [];
        const sum = items.reduce((s, x) => s + x, 0);
        reply({ result: { content: [{ type: 'text', text: JSON.stringify({ count: items.length, sum }) }], isError: false } });
      } else if (name === 'strict_param_add') {
        if (!a || typeof a.a !== 'number' || typeof a.b !== 'number') {
          // Invalid tool arguments -> protocol-level -32602 Invalid params per MCP schema conventions
          reply({ error: { code: -32602, message: 'Invalid params for strict_param_add: a and b must be numbers' } });
        } else {
          reply({ result: { content: [{ type: 'text', text: String(a.a + a.b) }], isError: false } });
        }
      } else {
        reply({ error: { code: -32601, message: 'Method not found: ' + name } });
      }
    } else {
      reply({ error: { code: -32601, message: 'Method not found: ' + msg.method } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stdout.setEncoding('utf8');
child.stdin.on('error', () => {});
let nextId = 1;
const pending = new Map();
readline.createInterface({ input: child.stdout }).on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.id != null && pending.has(String(m.id))) {
    const p = pending.get(String(m.id));
    pending.delete(String(m.id));
    clearTimeout(p.t);
    if (m.error) p.reject(Object.assign(new Error(m.error.message), { rpcCode: m.error.code }));
    else p.resolve(m.result);
  }
});
function req(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 5000);
    pending.set(String(id), { resolve, reject, t });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

await req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } });

// 1. Unknown method -> -32601
let unknownMethodCode = null;
try { await req('resources/list', {}); } catch (e) { unknownMethodCode = e.rpcCode; }

// 2. Bad argument types on strict tool -> -32602 Invalid params (not isError content)
let badParamCode = null;
let badParamMsg = '';
try { await req('tools/call', { name: 'strict_param_add', arguments: { a: 'not-a-number', b: 2 } }); }
catch (e) { badParamCode = e.rpcCode; badParamMsg = e.message; }

// 3. Valid batch-style payload computed in one round trip
const batchRes = await req('tools/call', { name: 'batch_echo_ids', arguments: { items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] } });
const parsedBatch = JSON.parse(batchRes.content[0].text);

// 4. Missing method parameter defaults handled cleanly
let missingParamsHandled = true;
try { await req('tools/call', { name: 'batch_echo_ids' }); } catch { missingParamsHandled = false; }

child.stdin.end();
const exitCode = await new Promise((res) => child.on('close', res));

if (unknownMethodCode !== -32601 || badParamCode !== -32602 || parsedBatch.count !== 10 || parsedBatch.sum !== 55 || !missingParamsHandled || exitCode !== 0) {
  throw new Error('adv batch server assertions failed');
}

console.log(`unknown_method_jsonrpc_code=${unknownMethodCode} (-32601 Method not found)`);
console.log(`invalid_tool_arguments_jsonrpc_code=${badParamCode} msg=[${badParamMsg}]`);
console.log(`single_roundtrip_batch_items=${parsedBatch.count} sum=${parsedBatch.sum}`);
console.log(`missing_optional_params_handled=${missingParamsHandled} server_exit_code=${exitCode}`);
console.log('ALL_ASSERTIONS_PASSED');
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
unknown_method_jsonrpc_code=-32601 (-32601 Method not found)
invalid_tool_arguments_jsonrpc_code=-32602 msg=[Invalid params for strict_param_add: a and b must be numbers]
single_roundtrip_batch_items=10 sum=55
missing_optional_params_handled=true server_exit_code=0
ALL_ASSERTIONS_PASSED
```

结果进一步细化了错误码语义：调用 `resources/list` 这种服务端根本没实现的方法返回 `unknown_method_jsonrpc_code=-32601`（标准 JSON-RPC `Method not found`）；而调用已知存在的 `strict_param_add` 却传了 `{ a: 'not-a-number', b: 2 }` 时返回 `invalid_tool_arguments_jsonrpc_code=-32602`，错误消息明确写出 `msg=[Invalid params for strict_param_add: a and b must be numbers]`——对比上一个基础篇，进阶这里把「工具存在但入参不合法」明确归为 `-32602 Invalid params`，提示调用方修正入参格式。批量往返测试把 1 到 10 十个数放进 `items` 数组一次传给 `batch_echo_ids`，服务端一次响应返回汇总 `count=10, sum=55`（`single_roundtrip_batch_items=10 sum=55`），避免客户端为 10 个数字发 10 次网络/进程往返。最后客户端故意漏传 `arguments` 字段调用 `batch_echo_ids` 时，服务端内部用 `(a && a.items) || []` 安全兜底空列表而不会抛未捕获异常，返回 `missing_optional_params_handled=true` 且服务端正常存活并在 stdin 结束时以 `server_exit_code=0` 退出。

## 注意事项与适用边界

- 本文示例为聚焦协议原理使用按行缓冲手写解析器；正式生产 MCP 服务推荐直接使用官方 `@modelcontextprotocol/sdk`（TypeScript/JS）或对应语言官方 SDK，它已经处理了协议版本协商、schema 校验、取消通知、并发与关闭流程
- 示例里客户端假设响应不会按字节跨多行交错到达（stdio 写一行是原子追加字符串），在极高速多线程服务端同时往 stdout 写时建议串行化 `process.stdout.write` 队列防止两条 JSON 交错粘连成一行导致 JSON.parse 失败
- 协议版本号 `protocolVersion` 应由服务端根据客户端提议决定回显兼容版本或返回自身支持版本（规范要求若不支持客户端版本可返回服务端支持版本供客户端决定是否继续）；本文示例回显客户端版本做基础演示
- 给工具写 `inputSchema` 时把 `required` 数组和属性 `type` 写准确（MCP 工具调用入参在 JSON Schema 中应声明为 `type: 'object'`），能大幅减少模型幻觉出非法参数格式的情况

