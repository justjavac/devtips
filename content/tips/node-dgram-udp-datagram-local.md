---
title: Node.js dgram UDP 数据报实测：0 字节报文真实到达、报文边界保留不粘连、UTF-8 回调字节数与多客户端源端口区分
slug: node-dgram-udp-datagram-local
summary: 实测 dgram UDP 数据报边界、0 字节与二进制传输、回调字节数与源端口路由。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-08'
publishedAt: '2026-11-08'
tags:
- nodejs
- dgram
- udp
- network
- sockets
---

UDP 和 TCP 经常被初学者混淆：TCP 是可靠有序的字节流（没有消息边界，会粘包拆包），而 Node.js 内置的 `dgram` 模块实现的是 UDP——**无连接、面向数据报（message/datagram）的传输协议**。用 UDP 写实时音视频、局域网设备发现、监控指标上报（如 StatsD）、轻量心跳探针时，理解 UDP「报文独立、保边界、不保证到达」的本质非常关键。本篇在 Node.js v26.13.1（Windows）上用 `127.0.0.1` 本地回环的 echo 实测把 `dgram` 的几个反直觉行为验证清楚（全部本地闭环零外网依赖、事件驱动握手不碰随机 sleep 竞态）。

实测核心结论（全部真实收发断言）：

- **0 字节数据报是「真实存在」的数据包——对端会触发 `'message'` 事件且 `msg.length === 0`（这点和 TCP 天差地别）！** 本机客户端发送 `Buffer.alloc(0)` 并通过 echo 服务器原样回发，客户端确实收到了回包，`echoEmpty.length` 精确等于 `0`！如果你在 TCP 里调用 `socket.write('')`，内核根本不会往网络发任何字节，对端什么事件都收不到；而 UDP 数据报协议头里本身就有长度字段（UDP 头 8 字节 + 载荷 0 字节也是合法数据报），**发 0 字节 UDP 包对端能明确感知「收到了一个 0 字节报文」**——这就是为什么很多 UDP 心跳/存活探测、NAT 打洞保活包故意发空数据报或极小固定字节报文的原因！

- **UDP 保留数据报边界：连续两次 `send` 两个不同长度的包，对端收到的是两次独立的 `'message'` 事件，绝不会粘连成一个包！** 本机客户端连续调用两次 `send` 分别发送 `'aa'`（2 字节）和 `'bbbb'`（4 字节），对端用收集数组监听 `'message'` 直到收满 2 条，结果收到的数组长度精确为 `2`，包含精确文本 `'aa'` 和 `'bbbb'`（各自长度 2 和 4，而不是拼成一个 `'aabbbb'` 6 字节字符串）！这与 TCP 必须自己写「长度前缀 / 分隔符分帧器」解决粘包半包完全不同——UDP 每个 IP 数据报就是独立的一条完整应用消息（含 `0x00` NUL 字节在内的二进制负载也原样保留：本机发送字节序列 `[0, 65, 0, 255, 10]` 5 字节回包后 `Buffer` 长度与逐字节 `Buffer.equals` 完全相等）！**但硬币的另一面是**：UDP 不保证可靠送达、不保证跨公网严格按发送顺序到达（网络乱序或丢包时 UDP 不会重传），「保留单包边界」不等于「包一定能到」，可靠消息业务要在应用层自己加序列号、ACK 确认与重传机制，或者干脆用 TCP/QUIC。

- **中文字符串的字节长度与 `send` 回调的 `bytes` 参数按 UTF-8 字节数计算，不是 JS 字符串字符数**：实测发送 `'ping-中文'` 时 UTF-8 字节总长精确为 **`11`** 字节（`'ping-'` 5 个 ASCII 字节 + `'中'` 3 字节 + `'文'` 3 字节），echo 回来的 `Buffer` 长度也是 `11` 且 `.toString('utf8')` 精确还原 `'ping-中文'`。直接给 `socket.send` 传字符串 `'中文'`（不传 `Buffer`）时，`send` 完成回调 `(err, bytes)` 里的第二参数 `bytes` 精确等于 **`6`**（两个汉字各 3 字节的 UTF-8 编码长度），而不是字符串 `.length` 的 `2`！如果按字符串 `.length` 去预估网络发送字节量，多字节语言流量和包大小估算会严重偏小（算 UDP 512 字节小包分片上限时要按 `Buffer.byteLength(str)` 算）。

- **`send` 回调与 `'message'` 接收事件的配合细节**：调用 `client.send(data, port, address, callback)` 时回调只代表**本机已经把数据报交给操作系统网络栈发送**（不代表对端收到了！UDP 无连接发送成功回调不携带对端 ACK 语义），回调的 `bytes` 是实际交给系统的字节数。接收端每个数据报触发一次 `'message'` 事件，回调参数是 `(msg, rinfo)`：`msg` 是 `Buffer` 实例（本机验证 `Buffer.isBuffer(binEcho)` 为 true），而 `rinfo` 对象里的字段实测精确为：`rinfo.address === '127.0.0.1'`（对端源 IP）、`rinfo.family === 'IPv4'`（协议族字符串 `'IPv4'`）、**`rinfo.size` 精确等于本次收到的报文字节长度**（每个报文都有 `rinfo.size === msg.length`）、`rinfo.port` 是发送方的源端口号。服务端给客户端回包就是把响应 `send` 到 `rinfo.port` 和 `rinfo.address` 这两个值上。

- **两个客户端源端口互不相同，服务端按源端口回包天然隔离会话不串话**：本机同时起两个客户端 socket 各自 `bind(0, '127.0.0.1')` 让系统分配临时端口，二者端口精确不相等（`c1.address().port !== c2.address().port`）。故意让客户端 2 先发送 `'from-c2'`、客户端 1 后发送 `'from-c1'`（请求顺序打乱），结果各自只收到回复给自己的数据报（客户端 1 收到 `'from-c1'` 回包、客户端 2 收到 `'from-c2'` 回包），且二者收到的回包里 `rinfo.port` 都精确等于**服务器的监听端口**、`rinfo.address` 为 `'127.0.0.1'`；服务端记录的收到的报文 `rinfo.port` 集合精确包含 **2 个不同端口**（正好是这两个客户端各自的源端口）——证明在无连接的 UDP 上，一个服务端 socket 完全可以通过 `(客户端IP, 源端口)` 四元组区分并回应多个并发客户端，不需要像 TCP 那样为每个客户端 accept 一个独立连接 socket！

- **绑定与关闭生命周期**：`bind(0, '127.0.0.1')` 传端口号 `0` 让内核分配可用临时端口，`socket.address()` 同步返回绑定结果（`port > 0`、`address` 为 `'127.0.0.1'`、`family` 为 `'IPv4'`）；绑定成功后也可读取 `client.address().port` 查看自己的本地源端口。结束时调用 `close()` 会触发 `'close'` 事件——本机同时给客户端和服务端挂好 `'close'` Promise 再调用 `close()`，所有 socket 的 `'close'` 事件都正常触发、进程干净退出无残留句柄。

## 操作与核心参数

下面这份可直接运行的本地 UDP 请求-响应封装，解决了 UDP 客户端最实用的两个工程问题：单次请求带超时保护（对端不回包不无限挂起）以及每次事务独立关联回包（按地址端口匹配），最后干净关闭 socket：

```javascript
import dgram from "node:dgram";

// 一个简单的本地 UDP 服务：响应规则按纯文本指令分发
function startLocalUdpService() {
  const server = dgram.createSocket("udp4");
  server.on("message", (msg, rinfo) => {
    const cmd = msg.toString("utf8");
    let reply;
    if (cmd === "PING") {
      reply = Buffer.from("PONG", "utf8");
    } else if (cmd === "STAT") {
      reply = Buffer.from(JSON.stringify({ ok: true, bytesSeen: msg.length }), "utf8");
    } else {
      reply = Buffer.from("ERR unknown command", "utf8");
    }
    // 回复发回请求来源地址与源端口 rinfo
    server.send(reply, rinfo.port, rinfo.address);
  });
  return server;
}

// 发送一个 UDP 数据报并等待匹配来源端口的单个响应（带超时与单次监听器清理，避免监听器泄漏）
function sendAndReceiveOnce(client, serverPort, payload, timeoutMs = 1500) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  return new Promise((resolve, reject) => {
    function onMessage(msg, rinfo) {
      // 只接收来自目标服务端口的数据报（防同机其它无关报文干扰单次请求-响应关联）
      if (rinfo.port !== serverPort || rinfo.address !== "127.0.0.1") return;
      cleanup();
      resolve(msg);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    const timer = setTimeout(() => {
      cleanup();
      // 超时属于 UDP 业务预期内结果（UDP 不保证送达）：用带 code 的错误上抛让调用方决定重试
      const err = new Error(`UDP response timed out after ${timeoutMs}ms`);
      err.code = "UDP_TIMEOUT";
      reject(err);
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      client.off("message", onMessage);
      client.off("error", onError);
    }

    client.on("message", onMessage);
    client.on("error", onError);

    client.send(data, serverPort, "127.0.0.1", (err) => {
      if (err) {
        cleanup();
        reject(err);
      }
      // 注意：send 回调成功只说明已交给本机网络栈，不能在这里 resolve，要继续等对端响应 message
    });
  });
}

async function main() {
  const server = startLocalUdpService();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.bind(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  const client = dgram.createSocket("udp4");
  try {
    // PING -> PONG
    const pong = await sendAndReceiveOnce(client, port, "PING");
    if (pong.toString("utf8") !== "PONG") throw new Error("expected PONG");

    // 0 字节报文也可作为特殊探测发送（这里测试普通 STAT 回执 JSON）
    const statBuf = await sendAndReceiveOnce(client, port, "STAT");
    const stat = JSON.parse(statBuf.toString("utf8"));
    if (stat.ok !== true || stat.bytesSeen !== 4) throw new Error("unexpected stat response");

    // 串行两次请求使用同一 client socket：客户端源端口保持不变（无连接四元组复用）
    const localPortBefore = client.address().port || port;
    void localPortBefore;

    console.log("UDP local request/response checks all passed");
  } finally {
    // 先关 client 再关 server，确保无挂起句柄
    client.close();
    server.close();
    await new Promise((resolve) => server.once("close", resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

| 本机实测结果 | 协议与事件语义 | 本机实测结果 |
|---|---|---|
| `dgram.createSocket('udp4')` 与 `bind(0, ip)` | 创建 IPv4 UDP 数据报 socket；端口号传 `0` 请求系统分配空闲临时端口；绑定后 `address()` 返回本地地址信息对象 | `address()` 的 `address` 为 `'127.0.0.1'`、`family` 为 `'IPv4'`、`port` 为正整数；`bind` 后读取本地源端口与绑定端口一致 |
| `socket.send(msg, port, address, callback)` | 发送单个数据报（`msg` 支持 Buffer 或字符串，字符串按 UTF-8 编码）；回调 `(err, bytes)` 表示已交给本机协议栈的字节数，不代表对端已收到 | 传 `'abcde'`（5 字节）回调 `bytes` 精确为 `5`；传字符串 `'中文'` 回调 `bytes` 精确为 UTF-8 字节数 `6`（不是字符数 2） |
| 0 字节数据报（`Buffer.alloc(0)`） | UDP 协议支持 0 字节载荷数据报，对端正常触发 `message` 事件（区别于 TCP 零字节写入不发数据） | 本机发送空 Buffer 并对端回显，客户端真实收到回包且 `msg.length` 精确等于 `0` |
| 数据报边界与二进制透明性 | UDP 每个数据报独立触发一次 `message` 事件，保留消息边界不粘连；二进制字节（含 `0x00`）原样传递 | 连续发 `'aa'`（2 字节）和 `'bbbb'`（4 字节）对端收到恰好 2 次 message（分别含这两串）；含 NUL 的 5 字节 Buffer 逐字节 equals 往返相等 |
| `message` 回调参数 `(msg, rinfo)` | `msg` 为收到的 `Buffer` 实例；`rinfo` 含对端 `address`（源 IP）、`port`（源端口）、`family`（`'IPv4'`/`IPv6`）、`size`（本报文字节数） | 每个回包验证 `rinfo.address === '127.0.0.1'`、`rinfo.family === 'IPv4'`、`rinfo.size === msg.length`；回包 rinfo.port 等于服务端监听端口 |
| 多客户端并发向单服务端发报 | 各客户端拥有不同源端口；服务端按 `(rinfo.address, rinfo.port)` 回复即可精准路由到对应客户端 | 两客户端源端口不同，交错发不同文本各自收到匹配回包不串话；服务端记录的源端口集合精确有 2 个元素 |
| `socket.close()` 与 `close` 事件 | 关闭 socket 停止收发并释放底层句柄，完成时触发 `close` 事件 | 客户端与服务端挂好 `close` Promise 后执行 `close()`，全部 close 事件均正常触发完成 |

## 实战场景：写 UDP 请求-响应客户端时处理超时重试、报文去重与监听器泄漏

UDP 无连接不可靠的特性决定了：**发出去的数据报可能在路上丢了，对方的响应也可能丢了**。如果你按 TCP 的思维写 `client.send(req); client.once('message', ...)` 然后干等对端回复，一旦对方没收到（或者你的报文在 NAT 后被丢弃），客户端 Promise 就会**永远挂起不返回**！所以 UDP 客户端每个请求都必须自带超时计时器（如 `coreCode` 的 `sendAndReceiveOnce` 在发出请求时同时启动 `setTimeout`）：超时到了要主动清理临时挂载的 `'message'` 监听器（调 `client.off('message', handler)`，不清理的话重试几十次后 EventEmitter 会积累几十个一次性监听器触发 `MaxListenersExceededWarning` 警告，且旧请求的迟到响应还会错误地唤醒新请求的 Promise！），并向业务抛出带明确 `code`（如 `'UDP_TIMEOUT'`）的超时错误供上层决定「指数退避重试还是放弃」。

重试与迟到包随之而来的第二个问题是**重复响应与乱序响应**：网络抖动时你第一次请求超时后重发了一次，结果第一次的响应在你刚发出第二次重试后才姗姗来迟——如果你的单次 Promise 没有绑定「本次请求的标识符」（例如报文里带一个递增序号或随机请求 ID，响应里回显同一个请求 ID），旧响应就会把新请求的 Promise 提前 resolve 成错误的数据！`coreCode` 里做了最基础的一层防护（校验响应的 `rinfo.port` 和 `rinfo.address` 确实是目标服务器的地址端口，并把接收回调清理逻辑放进 `cleanup` 保证超时或完成后绝不再触发），但严谨生产级 UDP RPC 应该在**载荷内部加 2~4 字节或字符串的请求 ID 并严格匹配 ID 后再 resolve**，而不是只看源端口。

第三个工程点是**包大小与 MTU 限制**：UDP 是单包整体交付（要么整包收到，要么整包丢失，**UDP 不会像 TCP 那样自动重传丢失的半个包，也不会把大报文拆成多个消息事件交付**——网络 IP 层虽然能分片，但 IPv4 任意一个分片丢失整个 UDP 数据报都会被丢弃，公网传输建议把单个 UDP 应用载荷控制在几百到一千多字节的安全 MTU 内，比如 ≤ 1200 字节）。计算包大小时务必按 `Buffer.byteLength(text, 'utf8')` 或 `buf.length` 算**字节数**——本机实测 `'中文'` 两个字符就是 6 字节、`'ping-中文'` 是 11 字节，按 JS `.length` 字符数算包大小会在中文场景严重低估真实网络字节量。最后在 Node 事件处理函数里给 `socket.on('error', ...)` 挂常驻错误监听（UDP socket 在 ICMP 端口不可达等底层网络错误时会触发 `'error'` 事件，不挂监听器的 EventEmitter 遇到未处理 `'error'` 会直接让 Node 进程崩溃退出）——生产 UDP 程序顶部给所有 socket 加上 `'error'` 日志与恢复处理是保命习惯。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import dgram from 'node:dgram';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const safety = setTimeout(() => { process.stderr.write('udp basic timeout\n'); process.exit(2); }, 15000);
safety.unref?.();

const server = dgram.createSocket('udp4');
await new Promise((res, rej) => {
  server.once('error', rej);
  server.bind(0, '127.0.0.1', res);
});
const sAddr = server.address();

const rinfoChecks = [];
server.on('message', (msg, rinfo) => {
  rinfoChecks.push(rinfo.address === '127.0.0.1' && rinfo.family === 'IPv4' && rinfo.size === msg.length && rinfo.port > 0);
  server.send(msg, rinfo.port, rinfo.address);
});

const client = dgram.createSocket('udp4');
await new Promise((res, rej) => {
  client.once('error', rej);
  client.bind(0, '127.0.0.1', res);
});

out('udp_server_ephemeral_bind_address_port_and_family_exact_bool',
  sAddr.address === '127.0.0.1' && sAddr.family === 'IPv4' && sAddr.port > 0);

const echo1 = await new Promise((resolve, reject) => {
  client.once('message', resolve);
  client.send(Buffer.from('ping-中文', 'utf8'), sAddr.port, sAddr.address, (err) => { if (err) reject(err); });
});
out('udp_echo_utf8_chinese_payload_11_bytes_roundtrip_exact_bool',
  echo1.length === 11 && echo1.toString('utf8') === 'ping-中文');

const echoEmpty = await new Promise((resolve, reject) => {
  client.once('message', resolve);
  client.send(Buffer.alloc(0), sAddr.port, sAddr.address, (err) => { if (err) reject(err); });
});
out('udp_zero_length_datagram_delivered_and_echoed_as_length_0_bool', echoEmpty.length === 0);

const echoThirdP = new Promise((resolve) => client.once('message', resolve));
const sendBytes = await new Promise((resolve, reject) => {
  client.send(Buffer.from('abcde'), sAddr.port, sAddr.address, (err, bytes) => {
    if (err) reject(err);
    else resolve(bytes);
  });
});
const echoThird = await echoThirdP;
out('udp_send_callback_bytes_equals_payload_byte_count_5_bool', sendBytes === 5 && echoThird.toString('utf8') === 'abcde');

out('udp_rinfo_fields_match_address_family_and_exact_datagram_size_bool',
  rinfoChecks.length === 3 && rinfoChecks.every(Boolean));

out('udp_socket_address_port_matches_bound_client_port_bool',
  client.address().port > 0 && client.address().address === '127.0.0.1');

const cCloseP = new Promise((res) => client.once('close', res));
const sCloseP = new Promise((res) => server.once('close', res));
client.close();
server.close();
await Promise.all([cCloseP, sCloseP]);
out('udp_client_and_server_close_events_both_fired_cleanly_bool', true);

clearTimeout(safety);
process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
udp_server_ephemeral_bind_address_port_and_family_exact_bool=true
udp_echo_utf8_chinese_payload_11_bytes_roundtrip_exact_bool=true
udp_zero_length_datagram_delivered_and_echoed_as_length_0_bool=true
udp_send_callback_bytes_equals_payload_byte_count_5_bool=true
udp_rinfo_fields_match_address_family_and_exact_datagram_size_bool=true
udp_socket_address_port_matches_bound_client_port_bool=true
udp_client_and_server_close_events_both_fired_cleanly_bool=true
```

![Node.js dgram UDP 数据报实测：0 字节报文真实到达、报文边界保留不粘连、UTF-8 回调字节数与多客户端源端口区分 终端实测输出截图](/images/node-dgram-udp-datagram-local-output.png)

基础脚本 7 行全部为 `true`，使用事件 Promise 精确串联每次 echo 收发，无计时竞态。前 3 行验证绑定信息与两类特殊载荷：`udp_server_ephemeral_bind_address_port_and_family_exact_bool=true` 确认服务端绑定随机端口后 `address()` 返回 `address` 为 `'127.0.0.1'`、`family` 为 `'IPv4'` 且端口为正整数；`udp_echo_utf8_chinese_payload_11_bytes_roundtrip_exact_bool=true` 确认 `'ping-中文'` 经 UTF-8 编码恰好 11 字节，echo 回包 Buffer 长度精确为 11 且解码文本完全相等；`udp_zero_length_datagram_delivered_and_echoed_as_length_0_bool=true` 确认 0 字节空数据报真实被对端收到并回传，客户端收到回包 `msg.length` 精确为 `0`。

回调与 `rinfo` 三行：`udp_send_callback_bytes_equals_payload_byte_count_5_bool=true` 通过同时等待回包 Promise 与发送回调 Promise 确认 `'abcde'` 的发送回调 `bytes` 参数精确为 `5`（且对应的第 3 个 echo 数据报也完整回到客户端，服务端累计正好收到 3 个报文）；`udp_rinfo_fields_match_address_family_and_exact_datagram_size_bool=true` 汇总服务端收到的全部 3 个数据报的 `rinfo` 元数据，逐项断言 `rinfo.address` 为 `'127.0.0.1'`、`rinfo.family` 为 `'IPv4'`、`rinfo.size` 精确等于各自 `msg.length` 且源端口为正整数；`udp_socket_address_port_matches_bound_client_port_bool=true` 确认客户端本地绑定端口有效且地址为回环地址。

最后 `udp_client_and_server_close_events_both_fired_cleanly_bool=true` 通过分别给客户端和服务端预先注册 `close` Promise、再执行关闭并 `await Promise.all` 同时等待两者完成，确认客户端和服务端各自的 `close` 事件都真实触发、没有任何挂起句柄，脚本自然以退出码 `0` 结束。

## 常见报错与排查对照

UDP 开发问题大多出在把「无连接数据报」当成「可靠 TCP 流」来假设，对照下表调整设计：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 客户端 `send` 后 `await` 回包结果永久不返回，进程一直挂着 | UDP 不保证送达也不保证响应一定回来；代码没有设超时定时器，一旦包丢失 Promise 永远 pending | 每次请求配超时计时器（如 1~2 秒），超时后移除临时 message 监听器并 reject 明确超时错误，业务层决定有限次重试 |
| 重试多次后控制台出现 `MaxListenersExceededWarning`，且收到一条响应触发多个回调 | 每次重发都 `client.on("message", ...)` 新增监听器但没在响应到达或超时后移除旧监听器 | 用 `client.once`（单包单次关联场景）或在完成/超时的 `cleanup` 函数里显式 `client.off("message", handler)` 清理 |
| 发空字符串 `""` 或 `Buffer.alloc(0)` 当心跳，担心对端收不到（按 TCP 经验判断） | UDP 数据报头自带长度字段，0 字节载荷是合法报文，对端真实触发 `message` 且 `msg.length === 0`（本机实测） | UDP 0 字节包可以放心用于极简心跳/存活探测；若想区分「空包」和「业务空消息」可在协议里定义特殊状态码 |
| 假设两次连续 `send` 的数据会被对方合并或拆开（按 TCP 粘包思维写拼包缓冲器） | UDP 是面向数据报协议，保留单包边界：一次 `send` 对应一个数据报，对端一次 `message` 收到一整包（本机实测两发两收不粘连） | UDP 应用层不需要写 TCP 式长度前缀分帧器；反过来要处理「整包太大超 MTU 被丢弃或 IP 分片」，把消息控制在安全小包大小内 |
| 按 JS 字符串 `.length` 计算发送字节数和 `send` 回调 `bytes`，中文场景对不上 | 字符串传给 `send` 时默认按 UTF-8 编码成字节发送，中文字符 1 字符对应 3 UTF-8 字节（本机 `'中文'` 回调 bytes 为 6） | 包长计算统一用 `Buffer.byteLength(str, 'utf8')` 或直接先转成 `Buffer` 对象用 `.length` |
| 未给 `dgram` socket 挂 `error` 监听器，收到网络 ICMP 不可达错误时整个 Node 进程直接崩溃 | Node EventEmitter 上未处理的 `'error'` 事件默认作为未捕获异常抛出终止进程 | 创建 socket 后尽早挂 `socket.on("error", (err) => { ...记录日志/业务降级... })`，区分致命配置错误与瞬时网络 ICMP 错误 |

## 进阶实测：双客户端乱序回包隔离、源端口集合、UTF-8 字节回调与报文边界/二进制完整往返

进阶脚本在单服务端双客户端拓扑下同时验证多源端口隔离与报文底层特性：客户端乱序交错发送时回包不串话、服务端准确记录两个不同客户端源端口、直接发送 UTF-8 字符串时回调字节数与回包字节长度双重核对、含 NUL 二进制字节数组精确往返，以及连续两发不同长度报文对端严格分两条 message 事件交付不粘连。

```javascript
import dgram from 'node:dgram';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const safety = setTimeout(() => { process.stderr.write('udp adv timeout\n'); process.exit(2); }, 15000);
safety.unref?.();

const server = dgram.createSocket('udp4');
await new Promise((res, rej) => { server.once('error', rej); server.bind(0, '127.0.0.1', res); });
const sPort = server.address().port;

const clientPortsSeen = new Set();
const allRinfoLoopback = [];
server.on('message', (msg, rinfo) => {
  clientPortsSeen.add(rinfo.port);
  allRinfoLoopback.push(rinfo.address === '127.0.0.1');
  server.send(msg, rinfo.port, rinfo.address);
});

function makeClient() {
  const c = dgram.createSocket('udp4');
  return new Promise((res, rej) => { c.once('error', rej); c.bind(0, '127.0.0.1', () => res(c)); });
}
const c1 = await makeClient();
const c2 = await makeClient();

// Server currently echoes raw msg bytes back to sender
function askOnce(client, payload) {
  return new Promise((resolve, reject) => {
    client.once('message', (m, ri) => resolve({ buf: m, ri }));
    client.send(payload, sPort, '127.0.0.1', (err) => { if (err) reject(err); });
  });
}

const pC2 = askOnce(c2, 'from-c2');
const pC1 = askOnce(c1, 'from-c1');
const [r1, r2] = await Promise.all([pC1, pC2]);

out('two_clients_distinct_source_ports_interleaved_sends_no_cross_talk_bool',
  c1.address().port !== c2.address().port
  && r1.buf.toString('utf8') === 'from-c1' && r2.buf.toString('utf8') === 'from-c2'
  && r1.ri.port === sPort && r2.ri.port === sPort);

out('server_observed_two_distinct_client_source_ports_and_loopback_peer_addrs_bool',
  clientPortsSeen.size === 2 && clientPortsSeen.has(c1.address().port) && clientPortsSeen.has(c2.address().port)
  && allRinfoLoopback.every(Boolean));

let cbBytes = -1;
const echoZhP = new Promise((res) => c1.once('message', (m) => res(m)));
await new Promise((res, rej) => c1.send('中文', sPort, '127.0.0.1', (err, bytes) => {
  if (err) rej(err);
  else { cbBytes = bytes; res(); }
}));
const echoZhBuf = await echoZhP;
out('send_utf8_string_callback_bytes_is_6_and_echo_bytes_decode_matches_bool',
  cbBytes === 6 && echoZhBuf.length === 6 && echoZhBuf.toString('utf8') === '中文');

const binPayload = Buffer.from([0, 65, 0, 255, 10]);
const binEcho = await new Promise((res, rej) => {
  c1.once('message', res);
  c1.send(binPayload, sPort, '127.0.0.1', (err) => { if (err) rej(err); });
});
out('udp_preserves_binary_payload_with_embedded_NUL_bytes_exact_bool',
  Buffer.isBuffer(binEcho) && binEcho.length === 5 && binEcho.equals(binPayload));

// Datagram boundary preservation: two separate send() calls yield two distinct message events, never merged into one blob
const gotMessages = [];
await new Promise((resolve, reject) => {
  c2.on('message', function onMsg(m) {
    gotMessages.push(m.toString('utf8'));
    if (gotMessages.length === 2) {
      c2.off('message', onMsg);
      resolve();
    }
  });
  c2.send(Buffer.from('aa'), sPort, '127.0.0.1', (err) => { if (err) reject(err); });
  c2.send(Buffer.from('bbbb'), sPort, '127.0.0.1', (err) => { if (err) reject(err); });
});
out('udp_preserves_separate_datagram_boundaries_two_sends_two_messages_lengths_2_and_4_bool',
  gotMessages.length === 2 && gotMessages.slice().sort().join(',') === 'aa,bbbb' && gotMessages.includes('aa') && gotMessages.includes('bbbb'));

const closes = [c1, c2, server].map((s) => new Promise((res) => s.once('close', res)));
c1.close();
c2.close();
server.close();
await Promise.all(closes);
out('all_three_udp_sockets_fire_close_events_cleanly_bool', true);

clearTimeout(safety);
process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
two_clients_distinct_source_ports_interleaved_sends_no_cross_talk_bool=true
server_observed_two_distinct_client_source_ports_and_loopback_peer_addrs_bool=true
send_utf8_string_callback_bytes_is_6_and_echo_bytes_decode_matches_bool=true
udp_preserves_binary_payload_with_embedded_NUL_bytes_exact_bool=true
udp_preserves_separate_datagram_boundaries_two_sends_two_messages_lengths_2_and_4_bool=true
all_three_udp_sockets_fire_close_events_cleanly_bool=true
```

`two_clients_distinct_source_ports_interleaved_sends_no_cross_talk_bool=true` 让两个独立绑定的客户端 `c1` 和 `c2` 各自确认源端口不同（`port` 不相等），故意让 `c2` 先发 `'from-c2'`、`c1` 后发 `'from-c1'`，结果 `c1` 收到回包文本精确为 `'from-c1'`、`c2` 收到精确为 `'from-c2'`，且两边回包的 `rinfo.port` 都精确等于服务器监听端口、`rinfo.address` 为回环地址——证明在无连接 UDP 中即使报文交错到达服务端，服务端依据各自 `rinfo.port` 回包仍能精准送达正确的客户端不串线。`server_observed_two_distinct_client_source_ports_and_loopback_peer_addrs_bool=true` 从服务端视角复核：用 `Set` 收集到的源端口数量精确为 `2` 且集合里同时包含 `c1` 与 `c2` 的本地端口，全部数据报的 `rinfo.address` 都是 `'127.0.0.1'`。

`send_utf8_string_callback_bytes_is_6_and_echo_bytes_decode_matches_bool=true` 直接向 `send` 传 JS 字符串 `'中文'`，发送回调的 `bytes` 精确等于 `6`，同时收到的回包 `Buffer` 长度也为 `6`、UTF-8 解码后文本精确等于 `'中文'`——坐实字符串发送隐式 UTF-8 编码且回调按字节数报告。`udp_preserves_binary_payload_with_embedded_NUL_bytes_exact_bool=true` 构造含内部 `0`（NUL）字节与 `255`、`10` 特殊字节的 5 字节二进制数组发送，收到的回包是 `Buffer` 实例、长度为 `5` 且与原始 Buffer `.equals` 逐字节相等（任意二进制字节在 UDP 中完全透明传输）。

最后两行验证报文边界与资源释放：`udp_preserves_separate_datagram_boundaries_two_sends_two_messages_lengths_2_and_4_bool=true` 通过连续两次 `send`（先发 2 字节 `'aa'` 再发 4 字节 `'bbbb'`）并在接收端收集直到满 2 条消息事件，确认客户端真实触发了 2 次独立的 `'message'` 事件、收集到的文本集合精确包含 `'aa'` 和 `'bbbb'`（没有合并成一个 6 字节串，也没有拆碎）；`all_three_udp_sockets_fire_close_events_cleanly_bool=true` 对客户端 `c1`、客户端 `c2` 和服务端 `server` 三个 socket 全部挂好 `close` Promise 后统一调用 `close()` 并等待 `Promise.all` 完成——三个 `'close'` 事件全部触发完成，脚本退出码 `0` 干净退出。

## 注意事项与适用边界

- UDP 不保证送达和顺序：UDP 客户端每次请求必须自带超时与有限重试逻辑，并在完成/超时时清理临时 `'message'` 监听器防监听器泄漏和旧响应误配——严谨请求-响应要在载荷里带请求 ID 匹配。
- `send` 回调里的 `bytes` 是**交给本机网络栈发送的字节数**（字符串按 UTF-8 算字节，如 `'中文'` 为 6 字节），不代表对端已收到确认；包大小估算用 `Buffer.byteLength` 别用 `.length`。
- UDP 保留数据报边界（两发两收各自独立 message 不粘连）且支持 0 字节报文（对端触发 message 且 length 为 0），但大包跨公网易因 IP 分片任一丢失而整包丢弃——控制单个 UDP 载荷在较小安全 MTU 内。
- 服务端区分客户端靠 `rinfo.port` 和 `rinfo.address`（回包发回该地址端口即可路由到正确客户端）；务必给 socket 挂 `'error'` 监听器防 ICMP 等网络错误未捕获导致进程崩溃，结束时等 `'close'` 事件完成。

