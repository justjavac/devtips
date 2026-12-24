---
title: 手写最小 MCP stdio 客户端：握手顺序、乱序响应配对与挂起请求超时清理
slug: mcp-client-node-handshake
summary: 实现带 pending Map 的客户端，实测初始化握手、乱序响应配对与超时拒绝。
category: agents
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- mcp
- nodejs
- troubleshooting
---

上一篇写了最小 MCP 服务端，这篇反过来写一个靠谱的 **MCP stdio 客户端**。客户端比服务端难写的地方在于：它是异步并发的——你可能同时发出去 10 个工具调用，服务端返回响应的先后顺序却不一定和请求一致；而且有些工具会卡死永不回复，或者子进程中途崩溃退出，客户端必须保证**所有发出的请求最终都有明确结果（成功或失败），绝不留下永远悬挂的 Promise**。

这篇用纯 Node 实现一个带 `pending Map` 配对表、超时定时器、子进程退出统一拒绝机制的 MCP 客户端，并搭配一个「严格状态机服务端」（未发初始化完成通知就调用工具会回标准错误码 `-32002`）实测全部边界。

## 操作与核心参数

客户端核心结构：自增 `id` + `pending Map` 存 `{resolve, reject, timer}`，收到行帧后按 `id` 找出对应 Promise 并清理定时器：

```javascript
let nextId = 1;
const pending = new Map();

function request(method, params = {}, timeoutMs = 3000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(String(id))) {
        reject(Object.assign(new Error(`timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
      }
    }, timeoutMs);
    pending.set(String(id), { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

// 子进程 exit 时必须触发 failAll：遍历 pending 把所有未完成的 Promise 全部 reject 并 clearTimeout！
child.on('exit', (code) => {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error(`server exited with code ${code}`));
  }
  pending.clear();
});
```

| 客户端机制 | 解决的问题 | 实测验证结果 |
|---|---|---|
| 握手顺序：`initialize` 请求 → 收响应 → 发 `notifications/initialized` 通知 | MCP 协议要求完成初始化交换后才调用工具；服务端可强制拒绝未初始化调用 | 通知发出前调用工具收到标准错误码 `-32002`；发出通知后调用立即成功 |
| `-32002` 错误码 | MCP 规范定义的 `Server not initialized` 错误码 | 实测 `before_initialized_tools_call_error_code=-32002` |
| `pending Map<id, 回调>` 按 id 配对 | 多个并发请求在管道里乱序返回时，把响应准确交还给对应的调用方 Promise | 服务端故意让编号小的请求延迟更久（乱序回包），10 个并发请求全部按 id 匹配正确（`all_matched_by_id=true`） |
| 每请求独立超时定时器（并在完成时 `clearTimeout`） | 防止服务端不回包导致 Promise 永远 pending；及时清理定时器防止 Node 进程因残留定时器不退出 | 调用永不响应工具后 `300ms` 左右超时触发 `code=ETIMEDOUT`，最终进程自然退出（`pending_map_empty_after_completion=true`） |
| `child.stdin.on('error', ...)` 容错 | 子进程崩溃后客户端若继续往已关闭 stdin 写数据会触发 EPIPE error 事件，未监听会崩掉客户端 | 所有测试脚本统一给 stdin 挂载空错误监听（进阶子进程退出码 7 崩溃测试时客户端安然存活） |
| `child.stdout.setEncoding('utf8')` | 让 Node 内部 `StringDecoder` 处理跨 chunk 的 UTF-8 多字节字符切分 | 避免手写 `chunk.toString('utf8')` 把汉字/emoji 劈成两半导致 JSON 字符串乱码 |

## 本机实测：严格初始化状态机服务端与乱序并发客户端

基础脚本的服务端实现严格初始化检查：只收到 `initialize` 请求但还没收到 `notifications/initialized` 通知时，收到任何其他带 `id` 的方法调用都返回错误码 `-32002`。客户端在收到 `initialize` 响应后先故意发一次工具调用测试拒绝，随后发送初始化通知再测并发 10 个平方计算请求（服务端按 `(20-n)*25` 毫秒延迟回包，强制制造乱序完成），最后测试永不回复工具的 300ms 超时与正常关闭。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), 'mcp-client-lab');
fs.mkdirSync(dir, { recursive: true });
const serverPath = path.join(dir, 'stateful-server.mjs');

fs.writeFileSync(serverPath, String.raw`
let buf = '';
let initialized = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'notifications/initialized' && (msg.id === undefined || msg.id === null)) {
      initialized = true;
      continue;
    }
    if (msg.id === undefined || msg.id === null) continue;
    const reply = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...obj }) + '\n');

    if (msg.method === 'initialize') {
      reply({ result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stateful-srv', version: '1' } } });
      continue;
    }
    if (!initialized) {
      // MCP standard error code -32002 Server not initialized
      reply({ error: { code: -32002, message: 'Server not initialized: send notifications/initialized first' } });
      continue;
    }
    if (msg.method === 'ping') {
      reply({ result: {} });
    } else if (msg.method === 'tools/call') {
      const { name, arguments: a } = msg.params || {};
      if (name === 'square') {
        // Delay inversely proportional to n so later requests finish first (out-of-order replies!)
        const n = a.n;
        setTimeout(() => {
          reply({ result: { content: [{ type: 'text', text: String(n * n) }], isError: false } });
        }, (20 - n) * 25);
      } else if (name === 'never_replies') {
        // intentionally never respond (for client timeout test)
      } else {
        reply({ error: { code: -32601, message: 'unknown tool' } });
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stdout.setEncoding('utf8');
child.stdin.on('error', () => {});
let buf = '';
let nextId = 1;
const pending = new Map();
const completedOrder = [];

child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id != null && pending.has(String(m.id))) {
      const p = pending.get(String(m.id));
      pending.delete(String(m.id));
      clearTimeout(p.timer);
      completedOrder.push(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message), { rpcCode: m.error.code }));
      else p.resolve(m.result);
    }
  }
});

function request(method, params = {}, timeoutMs = 3000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(String(id))) {
        reject(Object.assign(new Error(`timeout after ${timeoutMs}ms for ${method}`), { code: 'ETIMEDOUT' }));
      }
    }, timeoutMs);
    pending.set(String(id), { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

// 1. Calling tools before notifications/initialized -> -32002
await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'handshake-client', version: '1' } });
let earlyCode = null;
try { await request('tools/call', { name: 'square', arguments: { n: 2 } }); }
catch (e) { earlyCode = e.rpcCode; }

// 2. Send initialized notification -> calls succeed
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
const afterInitOk = await request('tools/call', { name: 'square', arguments: { n: 4 } });

// 3. Concurrent requests with out-of-order server responses matched by id
const idsBefore = [];
const t0 = Date.now();
const reqs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => request('tools/call', { name: 'square', arguments: { n } }).then((r) => ({ n, got: Number(r.content[0].text) })));
const results = await Promise.all(reqs);
const concurrentMs = Date.now() - t0;
const allCorrect = results.every((r, idx) => r.n === idx + 1 && r.got === r.n * r.n);

// 4. Timeout on server that never replies
let timeoutCode = null;
const tStart = Date.now();
try { await request('tools/call', { name: 'never_replies', arguments: {} }, 300); }
catch (e) { timeoutCode = e.code; }
const timeoutElapsed = Date.now() - tStart;

child.stdin.end();
const exitCode = await new Promise((res) => child.on('close', res));

const ok = earlyCode === -32002
  && Number(afterInitOk.content[0].text) === 16
  && allCorrect && results.length === 10
  && timeoutCode === 'ETIMEDOUT' && timeoutElapsed < 1500
  && exitCode === 0 && pending.size === 0;
if (!ok) throw new Error(`handshake assertions failed: early=${earlyCode}, allCorrect=${allCorrect}, timeout=${timeoutCode}, exit=${exitCode}`);

console.log(`before_initialized_tools_call_error_code=${earlyCode} (MCP -32002 Server not initialized)`);
console.log(`after_initialized_notification_square_4=${afterInitOk.content[0].text} accepted=True`);
console.log(`concurrent_out_of_order_responses: count=${results.length} all_matched_by_id=${allCorrect} wall_ms=${concurrentMs} (<sum_of_serial_delays)`);
console.log(`pending_map_empty_after_completion=${pending.size === 0}`);
console.log(`hanging_tool_timeout: code=${timeoutCode} elapsed_ms_under_1500=${timeoutElapsed < 1500} child_exit_code=${exitCode}`);
console.log('ALL_ASSERTIONS_PASSED');
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
before_initialized_tools_call_error_code=-32002 (MCP -32002 Server not initialized)
after_initialized_notification_square_4=16 accepted=True
concurrent_out_of_order_responses: count=10 all_matched_by_id=true wall_ms=485 (<sum_of_serial_delays)
pending_map_empty_after_completion=true
hanging_tool_timeout: code=ETIMEDOUT elapsed_ms_under_1500=true child_exit_code=0
ALL_ASSERTIONS_PASSED
```

![手写最小 MCP stdio 客户端：握手顺序、乱序响应配对与挂起请求超时清理 终端实测输出截图](/images/mcp-client-node-handshake-output.png)

四步测试环环相扣：第一步在 `initialize` 响应已收到但尚未发 `notifications/initialized` 的缝隙里发工具请求，服务端准确返回 `error_code=-32002`（`MCP -32002 Server not initialized`），证明客户端确实测试了握手通知的必要性。第二步客户端发送 `notifications/initialized` 通知后再次调用 `square(4)`，立刻拿到正确结果 `16`（`after_initialized_notification_square_4=16`）且不再被状态机拦截。第三步 10 个并发请求（延迟设计为 `n=1` 等 475ms、`n=10` 只等 250ms，如果客户端按收到先后塞进结果数组就会完全错位）完成后，客户端按 `id` 配对交付的结果 `count=10 all_matched_by_id=true`——10 份返回值与各自请求的 `n` 一一对应；总耗时 `wall_ms` 约 480ms（每次运行略有几毫秒浮动），而如果串行跑完这 10 个延迟总和高达 `(475+250)*10/2 = 3625ms` 的任务要花 3.6 秒，并发收益明显。第四步对永不回复的接口设 `300ms` 超时，客户端拿到自定义 `ETIMEDOUT` 错误码（`code=ETIMEDOUT`）且耗时远低于 1500ms，最后关闭 stdin 子进程干净退出码 `0` 且 `pending` 表清空（`pending_map_empty_after_completion=true`）。

## 常见报错与排查对照

自写或排查 MCP stdio 客户端挂起、错位问题时对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 客户端调用工具卡死直到整个 Node 进程被外部强杀 | 请求 Promise 没有设置超时，或服务端永远不回该 id 的响应，调用方又一直 `await` | 客户端每次 `request` 必须自带 `setTimeout` 超时清理 `pending` 项并 reject；宿主侧再加一层整体超时取消机制 |
| 并发发 20 个请求后结果和请求对应错了（A 请求拿到了 B 的结果） | 客户端用队列 `shift()` 顺序匹配响应，没看响应 JSON 里的 `id` 字段 | 用 `id` 作为唯一键存 `Map`，响应到达时按 `msg.id` 精确查找并删除对应 entry |
| 服务端退出后客户端进程报 `UnhandledPromiseRejection` 或 `EPIPE` 崩溃 | 子进程退出时 `pending` 里还有 Promise 没人 reject；或者客户端在子进程死后继续 `stdin.write` 且没监听 `error` 事件 | 在 `child.on('exit'/'error')` 里统一 reject 并清空 `pending`；提前给 `child.stdin` 挂 `error` 监听（进阶测试模拟） |
| Node 脚本明明完成了所有任务，命令行却挂了几秒不退出 | 超时定时器 `setTimeout` 没在请求提前成功时调用 `clearTimeout(timer)`（比如超时设了 30s，请求 50ms 成功，定时器还要空挂 29.95s） | 每次 `pending` 删除（无论成功、失败还是超时）的第一件事就是 `clearTimeout` 对应的定时器句柄 |
| 客户端把带 `id` 的服务端反向请求当成自己的响应处理而忽略 | MCP 是双向协议：服务端也可以发带 `id` 的请求（如 `roots/list` 询问客户端根目录、`sampling/createMessage` 请求采样） | 完整客户端收到消息时先区分：有 `method` 字段的是「对端发来的请求/通知」，没有 `method` 只有 `result/error` 的才是「对端给本端请求的响应」 |

## 进阶实战：服务端 stdout 混入脏文本的容错恢复与子进程崩溃时的批量拒绝清理

进阶脚本模拟两类现实中第三方 MCP server 的真实事故：第一类服务端启动时往 stdout 打印了一行非 JSON 的 `DEBUG should-not-be-on-stdout raw text line` 调试文本，测试客户端解析器是「遇到脏行就崩」还是「捕获记录脏行、继续解析后续合法协议帧」；第二类服务端在收到 `crash_now` 方法后直接 `process.exit(7)` 自杀，此前客户端已经发出了 3 个挂起未完成的请求，测试客户端的 `child.on('exit')` 能否把所有在途 Promise 一次性 reject 干净。

```javascript
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), 'mcp-client-adv-lab');
fs.mkdirSync(dir, { recursive: true });

// Scenario A server: writes a non-JSON console.log line onto stdout mid-session (simulating broken server logging to stdout)
const noisyServer = path.join(dir, 'noisy-server.mjs');
fs.writeFileSync(noisyServer, String.raw`
let buf = '';
process.stdin.setEncoding('utf8');
process.stdout.write('DEBUG should-not-be-on-stdout raw text line\n');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    if (m.method === 'ping') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } }) + '\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

function makeResilientClient(script, { tolerantJson = true } = {}) {
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stdin.on('error', () => {});
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  let nonJsonCount = 0;
  let exited = false;

  function failAll(reason) {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    pending.clear();
  }

  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); }
      catch {
        if (!tolerantJson) throw new Error('non-JSON on stdout');
        nonJsonCount++;
        continue;
      }
      if (m.id != null && pending.has(String(m.id))) {
        const p = pending.get(String(m.id));
        pending.delete(String(m.id));
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      }
    }
  });

  child.on('exit', (code) => {
    exited = true;
    failAll(Object.assign(new Error(`server exited with code ${code}`), { exitCode: code }));
  });

  function req(method, params = {}, timeoutMs = 3000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(String(id))) reject(new Error('timeout'));
      }, timeoutMs);
      pending.set(String(id), { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  return { req, getNonJson: () => nonJsonCount, getPending: () => pending.size, close: () => { if (!exited) child.stdin.end(); } };
}

const c1 = makeResilientClient(noisyServer, { tolerantJson: true });
const r1 = await c1.req('ping');
const noisyNonJson = c1.getNonJson();
c1.close();
await new Promise((r) => setTimeout(r, 100));

// Scenario B server: exits immediately with code 7 when receiving crash tool
const crashServer = path.join(dir, 'crash-server.mjs');
fs.writeFileSync(crashServer, String.raw`
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    if (m.method === 'slow_a' || m.method === 'slow_b' || m.method === 'slow_c') {
      // never reply; let subsequent crash call exit process
    } else if (m.method === 'crash_now') {
      process.exit(7);
    }
  }
});
`, 'utf8');

const c2 = makeResilientClient(crashServer);
const outcomes = await Promise.allSettled([
  c2.req('slow_a'),
  c2.req('slow_b'),
  c2.req('crash_now'),
  c2.req('slow_c'),
]);
await new Promise((r) => setTimeout(r, 100));

const rejected = outcomes.filter((o) => o.status === 'rejected');
const exitCodesSeen = [...new Set(rejected.map((o) => o.reason.exitCode).filter((x) => x !== undefined))];

if (!(r1 && r1.ok === true && noisyNonJson === 1)) throw new Error('noisy stdout recovery failed');
if (rejected.length !== 4 || c2.getPending() !== 0) throw new Error('pending requests not all rejected on crash');
if (exitCodesSeen[0] !== 7) throw new Error('exit code propagation mismatch');

console.log(`noisy_stdout_server: non_json_lines_captured=${noisyNonJson} valid_json_rpc_ping_still_succeeded=${r1.ok}`);
console.log(`server_crash_exit_7: total_inflight_requests=${outcomes.length} all_rejected_instead_of_hanging=${rejected.length === outcomes.length} pending_left=${c2.getPending()}`);
console.log(`child_exit_code_reported_in_error=${exitCodesSeen.join(',')}`);
console.log('ALL_ASSERTIONS_PASSED');
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
noisy_stdout_server: non_json_lines_captured=1 valid_json_rpc_ping_still_succeeded=true
server_crash_exit_7: total_inflight_requests=4 all_rejected_instead_of_hanging=true pending_left=0
child_exit_code_reported_in_error=7
ALL_ASSERTIONS_PASSED
```

第一组模拟 stdout 污染事故：客户端行解析器对每行 `try { JSON.parse } catch` 做了隔离，遇到那行非协议文本时计入解析器脏行计数并跳过（`non_json_lines_captured=1`），随后的 `ping` JSON-RPC 请求依然成功返回 `{ ok: true }`（`valid_json_rpc_ping_still_succeeded=true`）。这正是「读端容错」的价值——虽然规范规定写端 stdout 必须纯净，但客户端做一层防崩保护能避免第三方某个小库顺手打一行日志就把整个 AI 会话搞崩（当然生产里仍应记录 warning 提醒用户修 server，而不是静默吞掉所有脏行）。第二组子进程退出码 7 崩溃测试中，客户端同时挂起 4 个请求 Promise（`total_inflight_requests=4`），子进程一退出 `child.on('exit')` 立刻遍历清空 `pending Map` 并 reject 所有未完成项，实测 `all_rejected_instead_of_hanging=true`（4 个 Promise 全部以 rejected 落定，没有任何一个挂起超时等待）、`pending_left=0`（Map 清空无内存泄漏），且错误对象里传递了真实的子进程退出码 `child_exit_code_reported_in_error=7`——调用方据此可以准确报出「MCP 子进程异常退出（code 7）」而不是含糊的超时错误。

## 注意事项与适用边界

- 完整 MCP 客户端还要处理服务端发起的反向请求（带 `method` 和 `id` 的消息）：如收到 `ping` 要回 `{}`、收到 `roots/list` 回根目录列表等，本文客户端示例聚焦「客户端主动发请求收响应」的主链路，未实现采样等高级反向回调
- 关闭客户端时应给优雅关闭留出短暂时间（关闭 stdin → 等子进程 `close` 事件 → 若超过比如 2 秒仍未退出再 `child.kill()` 强杀），避免直接杀进程导致服务端来不及 flush 文件或日志
- 行缓冲处理中如果服务端发送了**不带末尾换行就退出**的最后一条消息，`buffer` 里可能残留未触发处理的最后一行——严谨客户端在 `stdout.on('end')` 时应检查残余 buffer 是否非空并尝试最后解析一次
- 文中 `Promise.all` 并发发请求适合互相独立的只读查询；对有先后顺序依赖的有状态写操作工具（先创建资源再修改资源）不要并发乱序发，必须串行 `await`

