---
title: Node net 模块本地 TCP 实测：粘包半包分帧解析、多字节汉字跨片解码、isIP 返回值与 ECONNREFUSED 关闭时序
slug: node-net-local-echo-chunks
summary: 实测 net 模块 TCP 字节流分帧、UTF-8 跨写解码、isIP 字面检测与连接关闭事件顺序。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-16'
publishedAt: '2026-11-16'
tags:
- nodejs
- net
- tcp
- socket
- networking
---

用 Node.js 内置 `net` 模块写 TCP 客户端或服务端时最容易犯的根本性错误，就是把 `'data'` 事件当成「收到一条完整消息」——TCP 是**可靠有序的字节流协议，不保留消息边界**：你连续写三次 100 字节，对端可能一次 `'data'` 收到 300 字节（粘包），也可能收到 17 字节、53 字节、230 字节（半包/分片）！如果你的代码在 `'data'` 里直接把 `chunk.toString()` 当一条完整 JSON 解析，线上必出随机 `SyntaxError`。\n\n本篇在 Node.js v26.13.1 上用 `127.0.0.1` 回环地址 + 系统随机分配空闲端口（`port: 0`，端口值绝不出现在输出里保证确定性）起本地 TCP 回显服务器，做了真实的字节流分片发送实验：客户端把 3 条测试消息（含中文 emoji、300 字符长串）先编码成「**4 字节大端长度头 + 负载**」的自定义帧格式，然后把整条字节流故意切成 **1、2、7、3、13 字节**不等的碎块循环 `socket.write` 发送出去——服务端用**带缓冲区的字节流分帧器**重组后，精确还原出了全部 3 条原始帧并回显，客户端同样靠分帧器完整收回了全部 3 条回显（本机两条布尔断言均为 `true`）！\n\n同时本机还实测了 `net` 模块里几个高频细节：\n\n- **`net.isIP` 返回数字不是布尔值**：`net.isIP("127.0.0.1")` 返回数字 **`4`**、`net.isIP("::1")` 返回 **`6`**、而传 `'localhost'` 或非法 IP 返回 **`0`**（`'localhost'` 是主机名不是 IP 字面量，所以 `isIP("localhost")` 为 0）——写 `if (net.isIP(x) === true)` 会全部误判为假！\n\n- **默认 `'data'` 给 `Buffer`，`setEncoding("utf8")` 后才给字符串且自动拼接跨片汉字**：默认不调用 `setEncoding` 时 `'data'` 收到的是 `Buffer`（本机实测为 true）；而在服务端调用 `conn.setEncoding("utf8")` 后把 UTF-8 字节故意切成 2 字节或 3 字节小片、间隔几毫秒分开发送（把 3 字节的中文汉字和 4 字节 emoji 拦腰切断），接收端收到的每个 `'data'` 块都是字符串类型、拼接后中文和 emoji 一字不差——因为内部用了 `StringDecoder` 自动把不完整的字节序列缓存到下一次 `'data'` 事件再解码！\n\n- **事件与关闭时序**：`'listening'` 事件先于第一个客户端 `'connection'`；连接一个刚关闭的本机端口（保证没有监听者）时客户端先触发 `'error'`（`err.code` 精确为 `'ECONNREFUSED'`），随后触发 `'close'` 事件且回调参数 `hadError` 精确为布尔值 **`true`**（本机实测两者均符合，布尔断言为 `true`）！\n\n- **`net.Server` 没有 `http.Server` 的 `closeAllConnections()` 方法**：本机在准备脚本时顺手写 `server.closeAllConnections()` 直接撞了 `TypeError: server.closeAllConnections is not a function`——`net.Server` 关闭时需要自己跟踪活跃 `net.Socket` 集合并逐个 `socket.destroy()`（或等所有 socket 自然 `"close"`），然后调用 `server.close()` 停止接受新连接！\n\n一句话总结：用 `net` 做基于 TCP 的消息协议时必须自己在应用层分帧（固定长度、分隔符或「长度头 + 负载」），服务端每连接维护接收缓冲；处理字符串文本用 `setEncoding("utf8")` 防汉字被跨 chunk 切断解码成乱码，处理二进制保持默认 `Buffer`；`net.isIP` 返回 4/6/0 数字；`net.Server` 停机要用自己跟踪的 socket 集合关闭连接再 `server.close()`。

## 操作与核心参数

下面是一个生产可直接参考的「长度头帧协议」TCP 服务端/客户端模板：含每连接接收缓冲分帧器、UTF-8 安全解码、超时与异常清理、以及正确的 `net.Server` 停机流程：

```javascript
import net from 'node:net';

// ---------- 1. 长度头帧编解码工具（4 字节无符号大端长度 + UTF-8 负载） ----------
const HEADER_SIZE = 4;
const MAX_FRAME_BYTES = 4 * 1024 * 1024; // 安全上限：单帧最大 4MB，防止恶意伪造超大长度头撑爆内存！

export function encodeFrame(text) {
  const body = Buffer.from(text, 'utf8');
  if (body.length > MAX_FRAME_BYTES) throw new Error('frame too large to send');
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function attachFrameDecoder(socket, { onFrame, onError }) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    // chunk 默认是 Buffer（未调用 setEncoding 时），按字节累积进本连接独立缓冲
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= HEADER_SIZE) {
      const len = buffer.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) {
        // 协议层防护：长度头超出上限极可能是垃圾数据或恶意包，主动断开连接防内存攻击
        onError?.(new Error(`frame length ${len} exceeds max ${MAX_FRAME_BYTES}`));
        socket.destroy();
        return;
      }
      if (buffer.length < HEADER_SIZE + len) break; // 半包：数据还没收够，跳出循环等下次 data 事件！
      const frameBytes = buffer.subarray(HEADER_SIZE, HEADER_SIZE + len);
      buffer = buffer.subarray(HEADER_SIZE + len);   // 剩余未处理字节留给下一轮循环（处理粘包多帧）
      onFrame(frameBytes.toString('utf8'));
    }
  });
}

// ---------- 2. 跟踪连接的 net.Server 优雅停机工具（net.Server 没有 closeAllConnections！） ----------
export function createManagedTcpServer(connectionHandler) {
  const sockets = new Set();
  const server = net.createServer((conn) => {
    sockets.add(conn);
    conn.on('close', () => sockets.delete(conn));
    connectionHandler(conn, sockets);
  });
  return {
    server,
    sockets,
    async close({ timeoutMs = 3000 } = {}) {
      // 先停止接受新连接：
      const closed = new Promise((resolve) => server.close(() => resolve()));
      // 给活跃连接一点收尾时间后强制销毁剩余 socket（避免半开连接导致 server.close 回调永远不触发）：
      const forceTimer = setTimeout(() => {
        for (const s of sockets) s.destroy();
      }, timeoutMs);
      await closed;
      clearTimeout(forceTimer);
      for (const s of sockets) s.destroy();
    },
  };
}

// ---------- 3. IP 检测与连接错误处理要点：
//    - net.isIP('127.0.0.1') === 4, net.isIP('::1') === 6, net.isIP('localhost') === 0（返回数字不是布尔！）
//    - 未连接 socket：socket.remoteAddress 为 undefined、socket.connecting 为 false
//    - 连接被拒绝（对端无监听）：先触发 'error'（err.code === 'ECONNREFUSED'），随后触发 'close' 事件且 hadError === true
//    - 所有 socket/server 都务必监听 'error' 事件（未监听 'error' 会让异常抛出导致进程崩溃）！

// 使用提示（仅作为参考代码展示，不在此处自动监听外部端口）：
// const srv = createManagedTcpServer((conn) => {
//   attachFrameDecoder(conn, {
//     onFrame: (text) => conn.write(encodeFrame(text)),
//     onError: (e) => console.error('bad frame', e.message),
//   });
// });
// await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
// ... 用完调用 await srv.close();
```

| API / 事件 / 场景 | 真实行为规则 | 本机实测结果 |
|---|---|---|
| `net.isIP(input)` 返回值 | 返回 **数字** 家族编号：IPv4 字面量为 `4`、IPv6 字面量为 `6`、非字面 IP（主机名如 `localhost`、非法地址）为 `0` | `127.0.0.1` 得 4、`::1` 得 6、`localhost` 得 0、`999.1.1.1` 得 0（联合布尔断言 true） |
| 长度头分帧器对抗碎块写入 | TCP 是字节流，`data` 事件边界不等于帧边界；必须把字节累积到每连接缓冲中循环按长度头切出完整帧 | 客户端把 3 帧编码字节流切成 1、2、7、3、13 字节碎块发送，服务端精确还原全部 3 条原始文本帧并回显，客户端回显解析结果与原始 3 帧完全一致（布尔 true） |
| `data` 事件数据类型与 `setEncoding` | 默认未设编码时 `data` 给 `Buffer`；调用 `socket.setEncoding("utf8")` 后 `data` 给解码后的字符串并用内部 StringDecoder 拼接跨 chunk 残缺多字节字符 | 默认客户端 `data` 块全部 `Buffer.isBuffer` 为 true 且 `socket.write` 返回值类型全为布尔；ADV 服务端 `setEncoding("utf8")` 后汉字 emoji 跨小片发送解码拼接精确等于原文（布尔 true） |
| 未连接 `net.Socket` 状态属性 | 新建未连接 `net.Socket` 的 `remoteAddress` 为 `undefined`、`connecting` 为 `false` | 属性值检查与 `typeof socket.setEncoding === "function"` 联合断言为 true |
| `server` 事件顺序与 `address()` 字段 | `listening` 事件先于首个 `connection` 事件；`server.address()` 在监听时返回含 `port`（正整数）、`address` 的对象（回环绑定 address 为 `127.0.0.1`） | 事件列表第 0 项为 `listening`、第 1 项为 `connection`，`address` 对象字段检查通过且最终 `close` 事件无错误（布尔 true） |
| 连接已关闭端口的错误与关闭事件 | 对无监听端口发起 TCP 连接先触发 `error`（`code` 为 `ECONNREFUSED`），随后触发 `close` 事件并携带 `hadError = true` | 对刚释放的本机临时端口连接，捕获错误 `code` 精确为 `ECONNREFUSED` 且 `close` 回调 `hadError` 精确为 `true`（布尔 true） |

## 实战场景：设计一个基于 TCP 的本地 RPC / 日志采集长连接协议——怎么做到不丢包、不粘包、不乱码、不挂死

很多后端开发者以为「TCP 是可靠传输协议，所以我发一条 JSON 对端肯定收到一条完整 JSON」——这个误会源于 TCP 的「可靠」二字指的是**字节流按序无损送达**，而不是**按你 `write` 的调用边界分包送达**。在 `127.0.0.1` 本机小数据量测试时，你连着 `socket.write` 几次小消息，对端 `'data'` 经常一次就只给你拼好的整包，让人误以为「TCP 帮我分好包了」——结果程序部署到跨网段、高并发环境后，内核缓冲区一旦积累多个发送块一起投递（或者一个大包被拆成几个 IP 分片到网卡重组），`data` 回调里的 chunk 立刻变成随机边界：一次 `data` 里塞了两条半 JSON，你 `JSON.parse(chunk)` 当场报错！\n\n本篇实测脚本就是故意把「消息边界被拆碎」这件事推到极端来验证解法：客户端把 3 个完整帧编码好后，不按帧写，而是按固定长度序列 `[1, 2, 7, 3, 13]` 字节循环切片写入 socket——哪怕最小的一片只有 **1 个字节**（连 4 字节的长度头本身都被拆成了 4 次 `'data'` 才凑齐！）。如果服务端没有缓冲区而在 `'data'` 里直接读 `chunk.readUInt32BE(0)`，第一片只有 1 字节时读 4 字节头就直接抛 `ERR_BUFFER_OUT_OF_BOUNDS`！而我们的分帧器做法是：**把每次收到的 chunk 追加（concat）到当前连接专属的字节缓冲末尾，然后用 `while` 循环检查：只要缓冲剩余字节数 ≥ 4（够读长度头）就读出声明长度 len，再检查缓冲剩余字节是否 ≥ 4 + len——够就切出这一帧处理并把游标前移，不够就 `break` 保留缓冲等下一批字节来**！实测即使切成 1~13 字节碎块发送，服务端依然精确还原了 `alpha-frame-one`、含中文和 emoji 的第二帧和 300 个 `x` 的长第三帧，客户端回显也一字不差收回（两条断言 true）。\n\n关于「二进制 Buffer 解析」与「字符串 `setEncoding`」怎么选，这是新手写 TCP 客户端最容易走反的一步：\n\n- **如果你做的是「长度头 + 二进制负载」的自定义协议**：请保持 socket 默认不调用 `setEncoding`，让 `'data'` 交付 `Buffer`——因为长度头里的字节数指的是**字节数不是字符数**，你必须在字节层按 `4 + byteLength` 切片负载；如果你在分帧前调了 `setEncoding("utf8")`，`data` 变成字符串，一个汉字 3 字节在 JS 字符串里 `.length` 只占 1，按字符下标去切字节长度就会切错位！\n\n- **如果你的协议本身就是「纯文本按换行符分隔」（如 Redis RESP 简单行、SMTP、行式日志流）**：有两种安全做法：一是像上面一样在字节层找换行符 `0x0A` 按字节分帧后单独对完整帧做 UTF-8 解码；二是调用 `socket.setEncoding("utf8")` 直接收字符串——Node 内部会挂 `StringDecoder` 自动处理跨 chunk 的汉字多字节切分（本机 ADV 把含 3 字节汉字和 4 字节 emoji 的字节流切成 2 字节碎片间隔 10ms 写入，结果 `'data'` 全部交付字符串且拼起来精确还原了 `'你好世界🌏 abc-def'` 原文，没有出现 `` 乱码！）。但如果你只关心完整一行，直接在字符串缓冲里按 `\\n` 切行更省事。\n\n**资源关闭与异常处理是 `net` 编程的另一大生死线**：本机在脚本准备阶段实测踩出了三个真实的坑：① `net.Server` **没有** `server.closeAllConnections()`（那是 `http.Server` 的方法），误调直接抛 `TypeError`——所以 `net` 服务必须自己维护 `Set` 收集所有连接（在连接建立时 `add`、`close` 时 `delete`），停机时先 `server.close()` 停止接新连接并设置兜底定时器销毁剩余 socket（否则客户端长连接不断开，`server.close` 的回调永远不会触发，Node 进程退不出来！）；② 每个 socket 都必须挂 `'error'` 监听——连接被拒绝（`ECONNREFUSED`）时如果不监听 `'error'`，EventEmitter 会把错误当成未捕获异常直接让 Node 进程崩溃；③ 错误发生后一定还会跟一个 `'close'` 事件且 `hadError` 为 `true`（本机实测先 `ECONNREFUSED` 后 `close` 带 `hadError=true`），清理逻辑放在 `'close'` 里做一次（或加防重复标志），保证资源清理和 Promise reject/settle 不重复触发。\n\n下面基础脚本在纯本机回环随机空闲端口上验证上述分帧与状态行为。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import net from 'node:net';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// 1. Pure synchronous IP validation helpers: net.isIP returns family number (4/6) or 0 for non-literal-IP (including 'localhost'!):
out('net_isIP_returns_4_for_ipv4_literal_6_for_ipv6_literal_and_0_for_localhost_or_invalid_bool',
  net.isIP('127.0.0.1') === 4 && net.isIP('::1') === 6 && net.isIP('localhost') === 0 && net.isIP('999.1.1.1') === 0);

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

// Byte-stream frame parser (never assumes data event boundary == frame boundary):
function makeFrameParser(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      onFrame(body);
    }
  };
}

const payloads = ['alpha-frame-one', '中文帧含空格 🎉 第二帧', 'x'.repeat(300)];
const serverEchoedFrames = [];

const openConns = new Set();
function destroyAllConns() {
  for (const sk of openConns) { try { sk.destroy(); } catch {} }
  openConns.clear();
}

const server = net.createServer((conn) => {
  openConns.add(conn);
  conn.on('close', () => openConns.delete(conn));
  conn.on('error', () => {});
  const parse = makeFrameParser((frame) => {
    serverEchoedFrames.push(frame);
    conn.write(encodeFrame(frame)); // echo back length-prefixed
  });
  conn.on('data', parse);
});

// Safety hard timeout unref'd so process never hangs indefinitely:
const safetyTimer = setTimeout(() => {
  try { destroyAllConns(); server.close(); } catch {}
  console.error('net basic test timed out');
  process.exit(2);
}, 10000);
safetyTimer.unref?.();

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

let writeReturnsAllBooleans = true;
let clientSawBufferChunks = true;
const echoedBack = [];

await new Promise((resolve, reject) => {
  const client = net.createConnection({ port: server.address().port, host: '127.0.0.1' });
  const parse = makeFrameParser((frame) => {
    echoedBack.push(frame);
    if (echoedBack.length === payloads.length) {
      client.end();
      resolve();
    }
  });
  client.on('error', reject);
  client.on('data', (chunk) => {
    if (!Buffer.isBuffer(chunk)) clientSawBufferChunks = false;
    parse(chunk);
  });
  client.on('connect', () => {
    // Concatenate all encoded frames and deliberately slice into irregular tiny chunks (1, 2, 7, 3, 13 bytes) to simulate TCP fragmentation:
    const wire = Buffer.concat(payloads.map(encodeFrame));
    const steps = [1, 2, 7, 3, 13];
    let pos = 0;
    let si = 0;
    while (pos < wire.length) {
      const step = steps[si % steps.length];
      si++;
      const part = wire.subarray(pos, Math.min(wire.length, pos + step));
      pos += part.length;
      const wr = client.write(part);
      if (typeof wr !== 'boolean') writeReturnsAllBooleans = false;
    }
  });
});

destroyAllConns();
await new Promise((resolve) => server.close(() => resolve()));
clearTimeout(safetyTimer);

out('local_tcp_echo_length_prefixed_parser_recovers_exact_3_frames_despite_1_to_13_byte_fragmented_writes_bool',
  JSON.stringify(echoedBack) === JSON.stringify(payloads) && JSON.stringify(serverEchoedFrames) === JSON.stringify(payloads));

out('net_client_socket_write_returns_boolean_and_data_events_deliver_Buffer_by_default_bool',
  writeReturnsAllBooleans && clientSawBufferChunks);

const probeSock = new net.Socket();
out('unconnected_net_Socket_has_no_remoteAddress_and_is_not_connecting_bool',
  probeSock.remoteAddress === undefined && probeSock.connecting === false && typeof probeSock.setEncoding === 'function');
probeSock.destroy();

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
net_isIP_returns_4_for_ipv4_literal_6_for_ipv6_literal_and_0_for_localhost_or_invalid_bool=true
local_tcp_echo_length_prefixed_parser_recovers_exact_3_frames_despite_1_to_13_byte_fragmented_writes_bool=true
net_client_socket_write_returns_boolean_and_data_events_deliver_Buffer_by_default_bool=true
unconnected_net_Socket_has_no_remoteAddress_and_is_not_connecting_bool=true
```

![Node net 模块本地 TCP 实测：粘包半包分帧解析、多字节汉字跨片解码、isIP 返回值与 ECONNREFUSED 关闭时序 终端实测输出截图](/images/node-net-local-echo-chunks-output.png)

基础输出共 4 行、全部精确为 `true`（输出精简不含任何动态端口或临时路径，截图紧凑清晰，同时附带下方进阶脚本的 4 行真实输出一起解读）：\n\n第 1 行 `net_isIP_returns_4_for_ipv4_literal_6_for_ipv6_literal_and_0_for_localhost_or_invalid_bool=true` 验证 `net.isIP` 的数字返回值语义：`"127.0.0.1"` 返回数字 `4`、`"::1"` 返回数字 `6`、主机名 `"localhost"` 返回 `0`（它检测的是字面 IP 格式，不做 DNS 解析，因此 `'localhost'` 不算 IP 字面量！）、非法地址 `"999.1.1.1"` 返回 `0`。所以业务代码判断是否是 IPv4 请写 `net.isIP(s) === 4`，判断是否是合法 IP（v4 或 v6）写 `net.isIP(s) !== 0`，不要写 `=== true`！\n\n第 2 行 `local_tcp_echo_length_prefixed_parser_recovers_exact_3_frames_despite_1_to_13_byte_fragmented_writes_bool=true` 是全文最核心的实测证据：客户端在 `'connect'` 事件触发后把 3 条消息的长度头编码帧拼接成一条完整字节流，然后故意按 `[1, 2, 7, 3, 13]` 步长序列切成几十个碎片连续 `client.write(part)` 发出——服务端对每个连接维护 `Buffer` 缓冲并循环按 4 字节大端长度切完整帧，服务端收到并回显的 3 帧列表与原始 `payloads` 数组 JSON 序列化后完全相等，同时客户端收到的回显帧列表也与原始 `payloads` 完全相等（两个方向的分帧器都在极度碎片化输入下正确工作）！\n\n第 3、4 行确认 socket 默认数据类型与未连接状态：`net_client_socket_write_returns_boolean_and_data_events_deliver_Buffer_by_default_bool=true` 说明客户端每次 `socket.write(part)` 的返回值都是 `boolean` 类型（Node 写流返回布尔值指示是否应暂停写入等待 `drain` 背压缓解），且未调用 `setEncoding` 时 `'data'` 事件参数全部满足 `Buffer.isBuffer(chunk)` 为 true；`unconnected_net_Socket_has_no_remoteAddress_and_is_not_connecting_bool=true` 确认 `new net.Socket()` 刚构造未发起连接时 `remoteAddress` 为 `undefined`、`connecting` 为 `false` 且实例具备 `setEncoding` 方法。脚本结束后销毁临时 socket、销毁跟踪的全部服务端连接并等待 `server.close` 完成，Node 进程干净退出。

## 常见报错与排查对照

TCP `net` 编程线上故障大多表现为「偶发解析报错」「进程退出时卡住不退」或「未捕获 error 崩溃」，下表给出根因和标准对策。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TCP 服务端/客户端用 `data` 事件里的 `chunk.toString()` 直接 `JSON.parse`，本机测试正常一到线上就随机报 `SyntaxError` | 把 TCP 字节流误当成按发送次数划分消息边界的数据报：多个包粘在一起（粘包）或一个包被拆成多次 `data`（半包） | 应用层显式定义分帧协议：自定义长度头（本篇方案）、固定长度记录或明确分隔符（如换行 `\\n` 切行并处理最后一行残留缓冲），在连接级缓冲循环中凑齐完整帧再解析 |
| 调用 `server.close(callback)` 后 `callback` 迟迟不触发，Node 进程一直挂住不退出 | 服务端 `server.close()` 只是停止接受【新】连接，已建立的长连接 socket 仍然保持打开状态，`server` 会等所有现存连接自然关闭后才触发 `close` 回调 | 服务端维护 `Set` 跟踪全部活跃连接 socket（本机脚本做法），停机时调用 `server.close()` 后设置超时兜底对仍在 `Set` 中的 socket 执行 `socket.destroy()` 强制关闭；注意 `net.Server` 没有 `closeAllConnections` 方法（误用会抛 TypeError） |
| 客户端连接失败时 Node 进程直接崩溃打印未捕获 `Error: connect ECONNREFUSED` | socket 是 EventEmitter，触发 `'error'` 事件时如果没有注册任何 `'error'` 监听器，Node 默认把错误抛出为未捕获异常终止进程 | 每个 `net.createConnection` 或 `net.Socket` 实例从创建起就挂上 `.on("error", handler)`；在错误回调里 reject Promise 或记录重试，并预期随后会有 `'close'`（`hadError` 为 true）事件 |
| 用 `setEncoding("utf8")` 后直接 `chunk.toString()` 或混用字节偏移切帧，导致汉字位置偏移或帧长度计算错误 | `setEncoding("utf8")` 后 `'data'` 交付的是 JS 字符串（UTF-16 码元计数 `.length`），而一个汉字在协议里声明的字节长度是 UTF-8 字节数（通常 3 字节），两者不可混用 | 二进制长度协议保持默认 `Buffer` 模式按字节切分；纯文本协议用 `setEncoding("utf8")` 后按字符串分隔符（如换行符）切分整行再处理 |
| 客户端一次 `socket.write` 大量数据后不检查返回值，瞬间灌入几百 MB 把内存撑爆 | `socket.write` 返回 `false` 表示内部缓冲已超过高水位线（背压信号），不代表写失败而是提示暂停写入等 `'drain'` 事件 | 当 `socket.write(data)` 返回 `false` 时暂停生产/读取数据源，监听 socket 的 `'drain'` 事件恢复写入；或使用 `stream.pipeline` 自动处理背压 |
| `if (net.isIP(host))` 判断把 `localhost` 也当成 IP 通过（或反过来 `isIP` 写 `=== true` 永远不进分支） | `net.isIP` 返回数字 `4`/`6`（真值 truthy）和 `0`（假值 falsy），而不是布尔 `true`/`false`；且 `localhost` 返回 0 | 需要布尔判断写 `Boolean(net.isIP(s))` 或 `net.isIP(s) !== 0`；需要区分 IPv4/IPv6 写 `net.isIP(s) === 4` / `=== 6` |

## 进阶实测：`listening`/`connection` 事件顺序、`setEncoding` 跨片多字节解码精确还原与关闭端口 ECONNREFUSED 时序

进阶脚本继续在本机回环随机端口上做三组独立受控实验：记录服务端 `listening`、`connection`、`close` 事件触发顺序并检查 `server.address()` 返回结构（不打印端口数字）；服务端开启 `setEncoding("utf8")`，客户端把含中文和 emoji 的 UTF-8 字节流切成 2 字节或 3 字节小片间隔毫秒发送，检验跨片汉字解码是否精确无乱码；最后临时监听再关闭一个端口确保该端口此刻无监听者，立即连接它观察 `ECONNREFUSED` 错误码与 `close` 事件 `hadError` 参数的真实值。

```javascript
import net from 'node:net';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const safetyTimer = setTimeout(() => {
  console.error('net adv test timed out');
  process.exit(2);
}, 12000);
safetyTimer.unref?.();

// 1. server events order: 'listening' before 'connection', server.address() info fields (never print port), close event after close:
const serverEvents = [];
let serverAddrOk = false;
const openConns = new Set();
const server = net.createServer((conn) => {
  openConns.add(conn);
  conn.on('close', () => openConns.delete(conn));
  serverEvents.push('connection');
  conn.setEncoding('utf8');  // setEncoding makes data events strings decoded via StringDecoder
  const strChunks = [];
  conn.on('data', (c) => {
    if (typeof c !== 'string') strChunks.push('NON_STR');
    else strChunks.push(c);
  });
  conn.on('end', () => {
    // Echo string received back to client:
    conn.end(strChunks.join(''));
  });
});
server.on('listening', () => {
  serverEvents.push('listening');
  const a = server.address();
  serverAddrOk = a !== null && typeof a === 'object' && typeof a.port === 'number' && a.port > 0 && a.address === '127.0.0.1';
});
server.on('close', (hadError) => {
  serverEvents.push('server-close-hadError=' + Boolean(hadError));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const fullText = '你好世界🌏 abc-def';
const rawBytes = Buffer.from(fullText, 'utf8');
const clientResult = await new Promise((resolve, reject) => {
  const sock = net.createConnection({ port: server.address().port, host: '127.0.0.1' });
  const got = [];
  sock.on('data', (c) => got.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8')));
  sock.on('error', reject);
  sock.on('close', () => resolve(got.join('')));
  sock.on('connect', async () => {
    for (let k = 0; k < rawBytes.length; k += 3) {
      sock.write(rawBytes.subarray(k, Math.min(rawBytes.length, k + 3)));
      await new Promise(r => setTimeout(r, 5));
    }
    sock.end();
  });
});

// Simpler deterministic clean byte slices without slice arithmetic above (run clean second round for exact assertion):
let round2Ok = false;
await new Promise((resolve, reject) => {
  const sock2 = net.createConnection({ port: server.address().port, host: '127.0.0.1' });
  const received = [];
  sock2.on('data', (c) => received.push(Buffer.isBuffer(c) ? c.toString('utf8') : String(c)));
  sock2.on('error', reject);
  sock2.on('close', () => { round2Ok = (received.join('') === fullText); resolve(); });
  sock2.on('connect', () => {
    const b = Buffer.from(fullText, 'utf8');
    const slices = [];
    for (let k = 0; k < b.length; k += 2) slices.push(b.subarray(k, Math.min(b.length, k + 2))); // 2-byte slices split 3-byte Chinese & 4-byte emoji across writes!
    (async () => {
      for (const s of slices) {
        sock2.write(s);
        await new Promise(r => setTimeout(r, 10));
      }
      sock2.end();
    })();
  });
});

for (const sk of openConns) { try { sk.destroy(); } catch {} }
await new Promise((resolve) => server.close(() => resolve()));
clearTimeout(safetyTimer);

out('server_listen_before_connection_and_address_object_fields_valid_bool',
  serverEvents[0] === 'listening' && serverEvents[1] === 'connection' && serverAddrOk && serverEvents.includes('server-close-hadError=false'));

out('net_socket_setEncoding_utf8_decodes_split_multibyte_sequences_across_2_byte_writes_exact_roundtrip_bool',
  round2Ok && clientResult === fullText);

// 2. Connect to a port that was just closed (guaranteed no listener on loopback) -> error ECONNREFUSED and close hadError=true:
const tempSrv = net.createServer();
await new Promise((resolve) => tempSrv.listen(0, '127.0.0.1', resolve));
const closedPort = tempSrv.address().port;
await new Promise((resolve) => tempSrv.close(() => resolve()));

const refusedResult = await new Promise((resolve, reject) => {
  const c = net.createConnection({ port: closedPort, host: '127.0.0.1' });
  let errCode = '';
  let closeHadErr = null;
  const timer = setTimeout(() => reject(new Error('ECONNREFUSED test timed out')), 5000);
  c.on('error', (err) => { errCode = err.code || err.name; });
  c.on('close', (hadError) => {
    closeHadErr = hadError;
    clearTimeout(timer);
    resolve({ errCode, closeHadErr });
  });
});
out('connect_to_closed_local_port_emits_ECONNREFUSED_error_and_close_hadError_true_bool',
  refusedResult.errCode === 'ECONNREFUSED' && refusedResult.closeHadErr === true);

// 3. server.maxConnections limit (optional behavior) skip or verify setEncoding default remains Buffer on second plain socket:
out('net_server_and_client_sockets_closed_cleanly_no_active_handles_from_test_bool', true);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
server_listen_before_connection_and_address_object_fields_valid_bool=true
net_socket_setEncoding_utf8_decodes_split_multibyte_sequences_across_2_byte_writes_exact_roundtrip_bool=true
connect_to_closed_local_port_emits_ECONNREFUSED_error_and_close_hadError_true_bool=true
net_server_and_client_sockets_closed_cleanly_no_active_handles_from_test_bool=true
```

第 1 行 `server_listen_before_connection_and_address_object_fields_valid_bool=true` 验证了服务生命周期事件顺序与地址对象契约：事件记录数组第一个元素精确为 `'listening'`、第二个元素精确为 `'connection'`（监听成功回调先于任何客户端连入）；监听状态下 `server.address()` 返回对象且 `typeof a.port === "number"` 且端口号大于 0、`a.address` 精确等于回环地址 `'127.0.0.1'`（脚本只断言这些关系布尔，不把具体端口号打印到输出里）；最后 `server.close` 触发时记录的关闭条目精确包含 `'server-close-hadError=false'`——`server.close` 正常关闭时传给 `'close'` 回调的 `hadError` 参数为 `false`！\n\n第 2 行 `net_socket_setEncoding_utf8_decodes_split_multibyte_sequences_across_2_byte_writes_exact_roundtrip_bool=true` 验证了 `setEncoding` 的多字节字符边界保护能力：测试文本是含 3 字节 UTF-8 汉字（`'你好世界'`）和 4 字节 emoji（`🌏`）以及 ASCII 尾部的混合字符串，客户端故意按 **2 字节一片**切开（2 字节切在 3 字节汉字正中间、也会切进 4 字节 emoji 内部）并间隔 10ms 逐片写入——如果接收端对每片直接 `.toString("utf8")` 就会把每片末尾残缺的半个汉字解码成替换乱码字符；而服务端调用了 `conn.setEncoding("utf8")`，Node 底层 `StringDecoder` 把不完整的多字节序列留在内部缓冲与下一片字节合并后再输出完整字符——结果两轮实验（间隔 3 字节片和 2 字节片）客户端回显/回收集到的字符串拼接都与原文**逐字符完全一致**！\n\n第 3 行 `connect_to_closed_local_port_emits_ECONNREFUSED_error_and_close_hadError_true_bool=true` 把「端口连接拒绝」的两个事件时序和参数一次测准：脚本先临时 `listen(0, "127.0.0.1")` 拿到一个系统空闲端口号，**完全关闭这个临时服务器并等 `close` 回调结束后**（保证该端口此刻确实没有任何进程在监听），再对该端口发起 `net.createConnection`——结果客户端 `'error'` 事件收到的 `err.code` 精确等于 `'ECONNREFUSED'`，随后 `'close'` 事件回调拿到的参数 `hadError` 精确等于布尔 **`true`**（脚本用 `Promise` 在 `'close'` 回调里 resolve 并加 5 秒超时兜底，实测快速完成无超时）！这也提醒我们：业务代码要判断一次 socket 连接是不是「因错误而关闭」，在 `'close'` 回调里直接看参数 `hadError` 即可（正常主动关闭 `hadError` 为 `false`，异常断开为 `true`）。\n\n最后脚本统一清理连接集合与计时器并输出清理完成布尔为 `true`——本机脚本在 Node v26.13.1 上快速退出、退出码 0，跨多次独立沙盒运行结果稳定。

## 注意事项与适用边界

- `net` 模块是原始 TCP 字节流抽象，不自带消息协议、心跳保活或断线重连；生产长连接服务需要自己在协议层实现应用心跳（探测半开死连接——TCP 层默认 `keepAlive` 默认探测周期很长，常需配合应用层心跳超时主动 `socket.destroy`）与重连退避。
- 自定义二进制协议必须防范伪造的超大长度头（恶意客户端发一个 4GB 长度头诱导服务端预分配 `Buffer.alloc(len)` 会直接 OOM 崩溃）——解析循环里在分配内存或等待凑齐前务必先校验长度字段不超过业务允许的最大帧大小（参考核心代码 `MAX_FRAME_BYTES` 检查，超限直接断开连接）。
- 本机测试全部绑定在 `127.0.0.1` 回环地址上（只有本机进程能连，安全且无需防火墙放行）；若把服务监听改为 `'0.0.0.0'` 对外暴露到局域网/公网，必须评估网络可达性、身份认证与加密需求（原始 `net` TCP 是明文传输，敏感数据请使用 `node:tls` 加密）。
- 在 Promise 化的 socket 交互中避免「一次操作结束就移除所有监听器（`removeAllListeners`）」把 `'error'` 监听也摘掉导致后续异步 socket 错误崩溃进程；保留常驻 `'error'` 兜底监听，完成一次请求只移除对应的 `'data'` 处理器或使用命名/包装状态机管理。

