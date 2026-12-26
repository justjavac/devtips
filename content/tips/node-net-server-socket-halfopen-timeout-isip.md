---
title: Node net：TCP 半关闭、超时计时与停机排空实测
slug: node-net-server-socket-halfopen-timeout-isip
summary: allowHalfOpen 决定收到 FIN 后联动行为，setTimeout 只告警不断连
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-16'
publishedAt: '2026-09-16'
tags:
- nodejs
- tcp
- net
- socket
---

Node.js 底层 TCP 模块 node:net 直接暴露了套接字全双工通信的生命周期细节，半关闭开关、空闲超时、地址族判定与服务器关闭排空的实际行为都有不少反直觉之处，纯回环实测能把它们一次看清。

最容易望文生义的是 allowHalfOpen：字面写 true 并不是开启额外功能，而是允许保持半开状态——收到对端 FIN 时不自动结束本端写方向，false 默认值才会在收到结束事件后联动调用本端结束写端。第二个高频误解是 socket.setTimeout：它装上的只是一个空闲看门狗告警器，触发 timeout 事件本身不会关闭连接，而且在回调不写数据也不重新设置时并不是无脑周期触发，而是 I/O 活动或显式重设把单次计时器重新武装起来后才再次触发。

停机侧同样藏坑：调用 server.close 会立刻停止接受新连接，但回调与 close 事件要等到所有已建立连接全部关闭才执行；而 closeAllConnections 这类方法是 http.Server 上的接口，裸 net.Server 根本没有，得自己用 Set 跟踪活跃连接。加上 net.isIP 严格的前导零与空白拒绝规则，这篇全部在 127.0.0.1 随机端口上闭环实测。

## 操作与核心参数

下面这段核心脚本只在 `127.0.0.1` 上监听端口 `0`（由操作系统分配空闲本地端口）做纯回环测试：先演示 `net.isIP` 的严格解析矩阵，再用 `allowHalfOpen: true` 展示收到 FIN 后继续补发尾部数据，最后演示超时事件不销毁连接及手动重设与关闭的完整退出过程。

```javascript
import net from 'node:net';

for (const s of ['127.0.0.1', '1.2.3.4 ', '192.168.001.1', '::ffff:127.0.0.1', 'fe80::1%1']) {
  console.log(`isIP(${JSON.stringify(s)}) = ${net.isIP(s)} (IPv4=${net.isIPv4(s)}, IPv6=${net.isIPv6(s)})`);
}

const srv = net.createServer({ allowHalfOpen: true }, (ss) => {
  ss.on('data', (d) => ss.write('part:' + d.toString()));
  ss.on('end', () => {
    console.log('服务端收到 FIN 时 destroyed =', ss.destroyed, '，继续写端尾部');
    ss.write('MORE');
    ss.end('FIN');
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const addr = srv.address();
console.log('监听地址: family =', addr.family, ', port 有效:', addr.port > 0 && addr.port < 65536);

const c = net.createConnection({ port: addr.port, host: '127.0.0.1' });
let got = '';
c.on('data', (d) => { got += d.toString(); });
await new Promise((r) => c.once('connect', r));
c.end('REQ');
await new Promise((r) => c.once('close', r));
console.log('allowHalfOpen:true 客户端完整收到:', got);

const srv2 = net.createServer((ss) => {
  let n = 0;
  ss.setTimeout(50);
  ss.on('timeout', () => {
    n++;
    console.log(`timeout 第 ${n} 次触发，destroyed=${ss.destroyed}（setTimeout 不断连）`);
    if (n < 2) ss.setTimeout(50);
    else {
      ss.setTimeout(0);
      ss.destroy();
      console.log('手动 destroy 后 destroyed =', ss.destroyed);
    }
  });
});
await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
const c2 = net.createConnection({ port: srv2.address().port, host: '127.0.0.1' });
await new Promise((r) => c2.once('connect', r));
await new Promise((r) => c2.once('close', r));
await Promise.all([
  new Promise((r) => { srv.close(() => r()); }),
  new Promise((r) => { srv2.close(() => r()); }),
]);
console.log('所有 server 与 socket 均已关闭，事件循环无悬挂定时器');
```

| 本机实测行为与使用注意点 | 默认值与返回类型 | 本机实测行为与使用注意点 |
|---|---|---|
| `net.isIP(s)` / `net.isIPv4(s)` / `net.isIPv6(s)` | `isIP` 返回数字 `0`、`4` 或 `6`，另两个返回布尔值 | 纯字符串解析不 trim、拒绝前导零段，支持非空 `%zone`，非字符串走隐式转换 |
| `net.createServer(opts, handler)` | 默认 `allowHalfOpen` 为 `false`，第二参数或回调监听连接 | `opts` 省略选项时收到对端 FIN 自动结束本端写方向，无需手调 `end()` |
| `srv.listen(0, '127.0.0.1', cb)` 监听参数 | 端口传 `0` 由操作系统挑空闲临时端口，`cb` 在监听就绪时触发 | `server.address()` 返回对象且 `family` 是字符串 `'IPv4'` 而非数字 `4` |
| `allowHalfOpen: true` 半关闭保持选项 | 服务端与客户端构造函数均支持，表示收到 FIN 后不自动关写端 | 收到 `'end'` 时 `destroyed` 与 `writableEnded` 仍 false，可继续 `write` 补尾部 |
| `socket.setTimeout(ms)` 空闲超时设置 | 单位毫秒，`0` 关闭超时；可读 `socket.timeout` 属性查当前毫秒值 | 只发 `'timeout'` 不销毁 socket；不写数据不重设时只触发一次，I/O 活动再武装 |
| `socket.end(data)` 与 `socket.destroy(err)` | `end` 写完缓冲再发 FIN 半关写端；`destroy` 立即销毁底层句柄 | 超时回调里 `end('尾部')` 能完整送达，`destroy(err)` 触发 error 事件且 close 带 true |
| `setNoDelay` 与 `setKeepAlive` 链式方法 | 分别开关 TCP_NODELAY 与 keepalive 探测，返回 socket 实例自身 | 实测 `=== socket` 成立支持连续点号链式调用，服务器端 socket 同样适用 |
| `server.close([callback])` 停机方法 | 立即停止监听新连接，回调等全部活跃连接关闭后才触发 | 调用后 `listening` 立刻 false；二次调用回调收到 `ERR_SERVER_NOT_RUNNING` 错误 |

## 本机回环 TCP 服务上线前的停机与超时验收

假设你在写一个跑在本机或内网的 TCP 代理网关：上游客户端把一段请求发完后用 FIN 半关闭自己的发送方向，但你的后端处理结果还没全部吐完，必须把剩余响应尾部继续发回客户端再关闭连接；同时你要防止僵尸空闲客户端永远占着 socket，准备加 `setTimeout` 看门狗；另外进程要支持收到停机指令后优雅退出——不再接新连接、给老连接一段收尾时间、超时再强制断开，停机日志还要能正常打印连接信息。

落地实现按这四步写就不会踩坑。第一，监听统一写 `server.listen(0, '127.0.0.1', onListening)`（生产固定端口时在配置层校验端口范围，测试一律端口 `0` 避免并发抢端口），回调或事件里需要家族信息时记住 `server.address().family` 是字符串 `'IPv4'`，而 `net.isIP` 返回数字 `4` 或 `6`。第二，服务端构造参数显式开 `{ allowHalfOpen: true }`，这样客户端发完 FIN 触发 `'end'` 时你的写端还开着（此时 `socket.destroyed` 和 `socket.writableEnded` 都是 false），可以继续把缓存里的尾部数据 `write` 出去最后调 `end()` 收尾；如果业务不需要收尾响应，保持默认 false 让运行时自动联动关闭写端即可。第三，配超时千万不要只写 `socket.setTimeout(ms)` 就以为会自动断连——必须在 `'timeout'` 回调里显式决定动作：要立刻放弃连接用 `socket.destroy()`，要发最后一条告别通知并优雅关闭用 `socket.end('BYE')`（已缓冲的字节会先冲刷出去，本机实测客户端完整收到告别串且只触发一次超时）。如果你只在超时回调里 `write` 重试或心跳数据而不结束连接，写出动作会重新武装超时计时器，客户端就会收到一批批重复数据。第四，停机函数里先调 `server.close(cb)` 停掉新连接（此时 `server.listening` 立刻变 false），再给现有连接的跟踪 `Set` 里的每个 socket 调 `end()` 并发收尾通知、同时挂一个毫秒级兜底定时器到期 `destroy` 剩余连接；正常收尾完成或兜底执行后务必 `clearTimeout` 清掉兜底定时器，否则残留的定时器句柄会自己把 Node 事件循环拖住不让进程退出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import net from 'node:net';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function withTimeout(promise, ms = 5000, label = 'op') {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error('withTimeout:' + label)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

function onceEv(em, ev) {
  return new Promise((resolve) => em.once(ev, (...args) => resolve(args)));
}

const trackedServers = new Set();
const trackedSockets = new Set();
const hardGuard = setTimeout(() => { process.exit(2); }, 30000);
hardGuard.unref();

function trackSock(s) {
  trackedSockets.add(s);
  s.on('close', () => trackedSockets.delete(s));
  s.on('error', () => {});
  return s;
}

function makeServer(opts, onConn) {
  const socks = new Set();
  const srv = net.createServer(opts || {}, (ss) => {
    trackSock(ss);
    socks.add(ss);
    ss.on('close', () => socks.delete(ss));
    if (onConn) onConn(ss);
  });
  srv.on('error', () => {});
  trackedServers.add(srv);
  srv.on('close', () => trackedServers.delete(srv));
  return { srv, socks };
}

function listenLocal(srv) {
  return withTimeout(new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    srv.once('error', onErr);
    srv.listen(0, '127.0.0.1', () => {
      srv.removeListener('error', onErr);
      resolve(srv.address());
    });
  }), 4000, 'listen');
}

function connectLocal(port, opts) {
  return trackSock(net.createConnection({ host: '127.0.0.1', port, ...(opts || {}) }));
}

function closeServerWait(srv) {
  return withTimeout(new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    srv.once('close', fin);
    try { srv.close(() => {}); } catch { fin(); }
  }), 4000, 'closeServer');
}

function destroySet(s) {
  for (const x of [...s]) {
    try { x.destroy(); } catch {}
  }
}

async function cleanupAll() {
  destroySet(trackedSockets);
  for (const srv of [...trackedServers]) {
    try { srv.close(() => {}); } catch {}
  }
  await sleep(40);
}

async function c01() {
  const v4 = [['127.0.0.1', 4, true, false], ['255.255.255.255', 4, true, false], ['0.0.0.0', 4, true, false]];
  for (const [s, ip, v4b, v6b] of v4) {
    if (!(net.isIP(s) === ip && net.isIPv4(s) === v4b && net.isIPv6(s) === v6b)) return false;
  }
  const v6 = ['::1', '2001:db8::', '2001:DB8::A', 'fe80::1%1', 'fe80::1%eth0', '::1%0'];
  for (const s of v6) {
    if (!(net.isIP(s) === 6 && net.isIPv6(s) === true && net.isIPv4(s) === false)) return false;
  }
  const bad = ['999.1.1.1', '', '1.2.3.4 ', ' 1.2.3.4', '192.168.001.1', '0x7f.0.0.1', '[::1]', '127.0.0.1.', '1.2.3', 'fe80::1%', '1.2.3.4\n'];
  for (const s of bad) {
    if (!(net.isIP(s) === 0 && net.isIPv4(s) === false && net.isIPv6(s) === false)) return false;
  }
  if (!(net.isIP('::ffff:127.0.0.1') === 6 && net.isIPv6('::ffff:127.0.0.1') === true && net.isIPv4('::ffff:127.0.0.1') === false)) return false;
  if (!(net.isIP('::ffff:192.168.001.1') === 0)) return false;
  for (const v of [123, null, undefined, {}, [], true, 2130706433]) {
    if (net.isIP(v) !== 0) return false;
  }
  const coerced = { toString() { return '127.0.0.1'; } };
  if (net.isIP(coerced) !== 4 || net.isIPv4(coerced) !== true) return false;
  let symThrew = false;
  try { net.isIP(Symbol('ip')); } catch (e) { symThrew = e instanceof TypeError; }
  if (!symThrew) return false;
  return net.isIP('1.2.3.4') === 4;
}

async function c02() {
  const { srv } = makeServer({}, null);
  const addr = await listenLocal(srv);
  try {
    const okAddr = addr !== null && typeof addr === 'object'
      && addr.address === '127.0.0.1'
      && addr.family === 'IPv4' && typeof addr.family === 'string' && addr.family !== 4
      && Number.isInteger(addr.port) && addr.port > 0 && addr.port < 65536
      && srv.listening === true
      && net.isIP(addr.address) === 4;
    if (!okAddr) return false;
    let srvChainOk = false;
    const srvGot = new Promise((r) => srv.once('connection', (ss) => {
      srvChainOk = ss.setNoDelay(true) === ss;
      r(ss);
    }));
    const c = connectLocal(addr.port);
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    const srvSock = await withTimeout(srvGot, 3000, 'srvConn');
    const clientChain = c.setNoDelay(true) === c
      && c.setKeepAlive(true, 1000) === c
      && c.setNoDelay(true).setKeepAlive(true, 1000) === c;
    c.destroy();
    srvSock.destroy();
    return clientChain && srvChainOk && c.allowHalfOpen === false;
  } finally {
    await closeServerWait(srv);
  }
}

async function c03() {
  const srvOrder = [];
  const cliOrder = [];
  const srvFlags = [];
  let ssRef = null;
  const { srv } = makeServer({}, (ss) => {
    ssRef = ss;
    ss.on('data', (d) => ss.write('ECHO:' + d.toString()));
    ss.on('end', () => {
      srvOrder.push('srv_end');
      srvFlags.push({ destroyed: ss.destroyed, readableEnded: ss.readableEnded, writableEnded: ss.writableEnded });
    });
    ss.on('close', () => { srvOrder.push('srv_close'); });
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    let data = '';
    c.on('data', (d) => { data += d.toString(); });
    c.on('end', () => { cliOrder.push('cli_end'); });
    const cliCloseP = new Promise((r) => c.once('close', (hadErr) => { cliOrder.push('cli_close'); r(hadErr); }));
    const srvCloseP = new Promise((r) => { srv.once('connection', (ss) => ss.once('close', r)); });
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    c.end('hi');
    const hadErr = await withTimeout(cliCloseP, 3000, 'cliClose');
    await withTimeout(srvCloseP, 3000, 'srvClose');
    await sleep(20);
    const srvEndOnlyOnce = srvOrder.filter((x) => x === 'srv_end').length === 1;
    const srvCloseOnlyOnce = srvOrder.filter((x) => x === 'srv_close').length === 1;
    return data === 'ECHO:hi'
      && srvOrder.join(',') === 'srv_end,srv_close'
      && cliOrder.join(',') === 'cli_end,cli_close'
      && srvEndOnlyOnce && srvCloseOnlyOnce
      && srvFlags.length === 1
      && srvFlags[0].destroyed === false
      && srvFlags[0].readableEnded === true
      && srvFlags[0].writableEnded === false
      && ssRef !== null && ssRef.destroyed === true
      && hadErr === false;
  } finally {
    await closeServerWait(srv);
  }
}

async function c04() {
  let endDestroyed = null;
  let endWritableEnded = null;
  let serverEndedOnce = 0;
  const { srv, socks } = makeServer({ allowHalfOpen: true }, (ss) => {
    ss.on('data', (d) => ss.write('part:' + d.toString()));
    ss.on('end', async () => {
      serverEndedOnce++;
      endDestroyed = ss.destroyed;
      endWritableEnded = ss.writableEnded;
      ss.write('MORE');
      await sleep(20);
      if (!ss.destroyed) ss.end('FIN');
    });
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    let data = '';
    let cliEnd = 0;
    c.on('data', (d) => { data += d.toString(); });
    c.on('end', () => { cliEnd++; });
    const closeP = new Promise((r) => c.once('close', (hadErr) => r(hadErr)));
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    c.end('REQ');
    const hadErr = await withTimeout(closeP, 3000, 'cliCloseHalf');
    for (let i = 0; i < 50 && socks.size > 0; i++) await sleep(10);
    return data === 'part:REQMOREFIN'
      && endDestroyed === false
      && endWritableEnded === false
      && serverEndedOnce === 1
      && cliEnd === 1
      && hadErr === false
      && socks.size === 0;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function c05() {
  let count = 0;
  let sawDestroyedInTimeout = false;
  let ssRef = null;
  const { srv, socks } = makeServer({}, (ss) => {
    ssRef = ss;
    ss.setTimeout(60);
    ss.on('timeout', () => {
      count++;
      if (ss.destroyed) sawDestroyedInTimeout = true;
      ss.write('PING');
    });
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    let cData = '';
    c.on('data', (d) => { cData += d.toString(); });
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    await sleep(210);
    const countAtWindow = count;
    const aliveAtWindow = ssRef !== null && !ssRef.destroyed;
    ssRef.setTimeout(0);
    const countAtDisable = count;
    await sleep(150);
    const countAfterDisable = count;
    ssRef.destroy();
    const destroyedAfter = ssRef.destroyed;
    c.destroy();
    return countAtWindow >= 2
      && countAtWindow >= countAtDisable
      && countAfterDisable === countAtDisable
      && aliveAtWindow
      && !sawDestroyedInTimeout
      && destroyedAfter
      && cData.length >= 8
      && cData.length % 4 === 0
      && cData === 'PING'.repeat(cData.length / 4)
      && cData.length / 4 >= 2;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function c06() {
  let timeoutCalls = 0;
  let wasAliveAtEntry = false;
  let ssClosed = 0;
  const { srv, socks } = makeServer({}, (ss) => {
    ss.setTimeout(50);
    ss.on('timeout', () => {
      timeoutCalls++;
      if (!ss.destroyed) wasAliveAtEntry = true;
      ss.destroy();
    });
    ss.on('close', () => { ssClosed++; });
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    await sleep(200);
    c.destroy();
    await sleep(20);
    return timeoutCalls === 1
      && wasAliveAtEntry
      && ssClosed === 1
      && socks.size === 0;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function c07() {
  const { srv, socks } = makeServer({}, (ss) => {
    ss.on('data', (d) => ss.write('ok'));
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    let got = '';
    c.on('data', (d) => { got += d.toString(); });
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    const savedLocalPort = c.localPort;
    const savedLocalAddr = c.localAddress;
    const savedRemotePort = c.remotePort;
    const savedRemoteAddr = c.remoteAddress;
    const beforeNums = typeof savedLocalPort === 'number' && savedLocalPort > 0
      && typeof savedRemotePort === 'number' && savedRemotePort > 0
      && savedLocalAddr === '127.0.0.1' && savedRemoteAddr === '127.0.0.1';
    c.write('x');
    for (let i = 0; i < 50 && got !== 'ok'; i++) await sleep(5);
    const closeInfo = await new Promise((resolve) => {
      c.once('close', (hadErr) => resolve({
        hadErr,
        destroyed: c.destroyed,
        lpType: typeof c.localPort,
        laType: typeof c.localAddress,
        rpType: typeof c.remotePort,
        rpSame: c.remotePort === savedRemotePort,
        raSame: c.remoteAddress === savedRemoteAddr,
        bytesRead: c.bytesRead,
        bytesWritten: c.bytesWritten,
      }));
      c.end();
    });
    destroySet(socks);
    return beforeNums
      && got === 'ok'
      && closeInfo.hadErr === false
      && closeInfo.destroyed === true
      && closeInfo.lpType === 'undefined'
      && closeInfo.laType === 'undefined'
      && closeInfo.rpType === 'number'
      && closeInfo.rpSame === true
      && closeInfo.raSame === true
      && closeInfo.bytesRead >= 2
      && closeInfo.bytesWritten >= 1;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function c08() {
  const { srv, socks } = makeServer({}, null);
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    for (let i = 0; i < 50 && socks.size < 1; i++) await sleep(5);
    let closeCbFired = false;
    const closeP = new Promise((r) => srv.close(() => { closeCbFired = true; r(); }));
    const listeningRightAfter = srv.listening;
    await sleep(100);
    const firedWhileConnected = closeCbFired;
    c.destroy();
    await withTimeout(closeP, 3000, 'closeDrain');
    return listeningRightAfter === false
      && firedWhileConnected === false
      && closeCbFired === true
      && srv.listening === false;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function c09() {
  const socks = new Set();
  const srv = net.createServer();
  srv.on('error', () => {});
  srv.on('connection', (s) => {
    trackSock(s);
    socks.add(s);
    s.on('close', () => socks.delete(s));
  });
  trackedServers.add(srv);
  await listenLocal(srv);
  try {
    const noHttpHelpers = typeof srv.closeAllConnections === 'undefined'
      && typeof srv.closeIdleConnections === 'undefined'
      && typeof Object.getPrototypeOf(srv).closeAllConnections === 'undefined'
      && typeof Object.getPrototypeOf(srv).closeIdleConnections === 'undefined';
    const c1 = connectLocal(srv.address().port);
    const c2 = connectLocal(srv.address().port);
    await withTimeout(Promise.all([onceEv(c1, 'connect'), onceEv(c2, 'connect')]), 3000, 'connect2');
    for (let i = 0; i < 50 && socks.size < 2; i++) await sleep(5);
    const sizeBefore = socks.size;
    let closeCbFired = false;
    const closeP = new Promise((r) => srv.close(() => { closeCbFired = true; r(); }));
    await sleep(100);
    const pendingBeforeDestroy = closeCbFired === false && socks.size === 2;
    destroySet(socks);
    await withTimeout(closeP, 3000, 'manualSetClose');
    await sleep(30);
    c1.destroy();
    c2.destroy();
    return noHttpHelpers
      && sizeBefore === 2
      && pendingBeforeDestroy
      && closeCbFired === true
      && socks.size === 0
      && srv.listening === false;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function c10() {
  const halfOpenSocks = new Set();
  const srvHO = makeServer({ allowHalfOpen: true }, (ss) => { halfOpenSocks.add(ss); });
  await listenLocal(srvHO.srv);
  const srvDef = makeServer({}, (ss) => {
    ss._captured = true;
  });
  let defSs = null;
  srvDef.srv.on('connection', (ss) => { defSs = ss; });
  await listenLocal(srvDef.srv);
  try {
    const c1 = connectLocal(srvHO.srv.address().port);
    const c2 = connectLocal(srvDef.srv.address().port);
    await withTimeout(Promise.all([onceEv(c1, 'connect'), onceEv(c2, 'connect')]), 3000, 'connectBoth');
    for (let i = 0; i < 50 && (!defSs || halfOpenSocks.size < 1); i++) await sleep(5);
    const ssHO = [...halfOpenSocks][0];
    const tupleC1 = c1.localAddress === '127.0.0.1' && c1.remoteAddress === '127.0.0.1'
      && c1.remotePort === srvHO.srv.address().port
      && ssHO.remotePort === c1.localPort && ssHO.localPort === c1.remotePort
      && ssHO.remoteAddress === '127.0.0.1';
    const flagsOk = ssHO.allowHalfOpen === true && c1.allowHalfOpen === false
      && defSs !== null && defSs.allowHalfOpen === false && c2.allowHalfOpen === false;
    const writeStateBefore = c2.writableEnded === false && c2.readableEnded === false && c2.closed === false;
    c2.end('tail');
    const writeStateAfterEnd = c2.writableEnded === true && c2.readableEnded === false;
    return tupleC1 && flagsOk && writeStateBefore && writeStateAfterEnd;
  } finally {
    destroySet(halfOpenSocks);
    destroySet(trackedSockets);
    await closeServerWait(srvHO.srv);
    await closeServerWait(srvDef.srv);
  }
}

const SPECS = [
  ['is_ip_strict_whitespace_leading_zero_and_coercion', c01],
  ['listen_zero_port_family_string_and_setter_chain', c02],
  ['default_halfopen_auto_close_events_and_flags', c03],
  ['allow_halfopen_true_writes_after_remote_fin', c04],
  ['socket_timeout_repeats_and_never_auto_destroys', c05],
  ['timeout_handler_manual_destroy_fires_once', c06],
  ['close_event_local_cleared_remote_and_bytes_kept', c07],
  ['server_close_listening_false_but_waits_connections', c08],
  ['net_server_lacks_http_close_methods_manual_set_drain', c09],
  ['loopback_five_tuple_allowhalfopen_and_writable_flags', c10],
];

const results = [];
try {
  for (const [key, fn] of SPECS) {
    let ok = false;
    try {
      ok = Boolean(await withTimeout(fn(), 7000, key));
    } catch {
      ok = false;
    }
    results.push([key, ok]);
  }
} finally {
  await cleanupAll();
}

const failed = results.filter(([, v]) => !v).map(([k]) => k);
clearTimeout(hardGuard);
if (results.length !== 10 || failed.length > 0) {
  console.log('FAILED:' + failed.join(','));
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
is_ip_strict_whitespace_leading_zero_and_coercion=true
listen_zero_port_family_string_and_setter_chain=true
default_halfopen_auto_close_events_and_flags=true
allow_halfopen_true_writes_after_remote_fin=true
socket_timeout_repeats_and_never_auto_destroys=true
timeout_handler_manual_destroy_fires_once=true
close_event_local_cleared_remote_and_bytes_kept=true
server_close_listening_false_but_waits_connections=true
net_server_lacks_http_close_methods_manual_set_drain=true
loopback_five_tuple_allowhalfopen_and_writable_flags=true
```

![Node net：TCP 半关闭、超时计时与停机排空实测 终端实测输出截图](/images/node-net-server-socket-halfopen-timeout-isip-output.png)

本篇沙盒所有 TCP 通信都只绑定和连接 `127.0.0.1`，监听端口全部传 `0` 由操作系统分配空闲端口（脚本只对端口落在 `0` 到 `65536` 之间做布尔断言，从不把动态端口号打印到标准输出），`net.isIP` 系列纯粹在内存里做字符串解析不发任何数据包。所有测试 socket 与服务器统一登记跟踪并挂上 `'error'` 监听防未捕获异常，每个超时保护的 Promise 定时器都在 `.finally` 里 `clearTimeout` 清掉，测试结束时统一销毁残余 socket、关闭服务器并等待 `'close'` 回调后再打印那 10 行结果——实测 basic 与 adv 退出码均为 `0`、stderr 为空且进程约一秒多自然退出，不留下挂住事件循环的句柄。 第一项 `is_ip_strict_whitespace_leading_zero_and_coercion=true` 把 `net.isIP` 的严格性矩阵验证得很完整。合法格式上 `'127.0.0.1'` 返回三元组数字 `4`、布尔 true、false（`isIP` 返回数字 `4` 或 `6` 而 `isIPv4`/`isIPv6` 返回布尔值，`0` 本身是 falsy 所以 `if (net.isIP(s))` 可直接判断非 IP），`::1` 与 `2001:db8::` 返回 `6`，`0.0.0.0` 与 `255.255.255.255` 这种不可路由的未指定或广播地址同样返回 `4`——`isIP` 只判语法合法性不判路由可用性。拒绝项里有三个实战重点：一是首尾空白绝不自动裁剪，`'1.2.3.4 '`、`' 1.2.3.4'` 甚至带换行的字符串全返回 `0`，表单或配置读进来的字符串想容忍首尾空白必须先自己 `.trim()`；二是拒绝段前导零，`'192.168.001.1'` 返回 `0`、十六进制段 `'0x7f.0.0.1'` 返回 `0`、超 255 段的 `'999.1.1.1'` 返回 `0`，前导零段被拒的核心安全意义是防止八进制歧义（避免 `010` 被一处解析成 `8` 另一处解析成 `10` 造成安全过滤器与底层网络栈解析不一致的绕过风险），连 IPv4-mapped 写法里的 `'::ffff:192.168.001.1'` 也因为是非法前导零段而返回 `0`；三是 `'[::1]'` 带 URL 方括号或 `'127.0.0.1.'` 末尾多点同样返回 `0`，从 URL 里提取主机后要先剥括号。返回 `6` 的特殊形态中 `'::ffff:127.0.0.1'`（IPv4-mapped IPv6 地址）`isIP` 是 `6`、`isIPv6` 为 true 而 `isIPv4` 为 false——它语法是 IPv6 家族，双栈服务端显示对端地址时常见这个前缀。IPv6 zone 区域标识符也支持：`%1`、`%eth0`、`%0` 这些 `%` 后非空的写法都返回 `6`，而 `%` 后面空空的 `'fe80::1%'` 返回 `0`。更出乎意料的是入参类型处理：传 `123`、`null`、`undefined`、空对象、空数组、布尔值或打包整数 `2130706433` 时 `net.isIP` 全部安静返回 `0` 不抛异常，但传自定义 `toString()` 返回 `'127.0.0.1'` 的普通对象时 `isIP` 居然返回 `4`（`isIPv4` 也 true），传 `Symbol('ip')` 时却抛 `TypeError`——这证明 `net.isIP` 内部对入参做了 JS 字符串隐式转换（`toString`）再解析，而不是简单的 `typeof === 'string'` 硬门槛：对象被 `toString` 转成 `'[object Object]'` 等文本自然不匹配 IP，整数 `123` 变成 `'123'` 也不是合法四段 IP，自定义 `toString` 返回 IP 文本就能通过，而 `Symbol` 转字符串按 ECMAScript 规范直接抛 `TypeError`。因此对外部输入若要求必须是真字符串，请先 `typeof s === 'string'` 再 `isIP`，既避开意外执行对象自定义 `toString`，也防止 `Symbol` 输入抛异常炸掉校验流程。

监听与连接层的基础属性由 `listen_zero_port_family_string_and_setter_chain=true` 和 `loopback_five_tuple_allowhalfopen_and_writable_flags=true` 验证。`srv.listen(0, '127.0.0.1', cb)` 就绪后 `srv.listening` 为 true，`srv.address()` 返回普通对象，`addr.address` 精确为 `'127.0.0.1'`，**`addr.family` 是字符串 `'IPv4'`**（`typeof` 为 `'string'` 且不等于数字 `4`）——同一模块里 `isIP` 返回数字 `4`/`6` 而 `address().family` 返回 `'IPv4'`/`'IPv6'` 字符串，把 `addr.family === 4` 写进判断会永远为 false！`addr.port` 是整数且严格满足 `0 < port < 65536`，`net.isIP(addr.address)` 返回 `4`。套接字方法链式调用方面，客户端 `c.setNoDelay(true)` 和 `c.setKeepAlive(true, 1000)` 返回值都与 `c` 自身严格 `===`（连续写成 `setNoDelay(true).setKeepAlive(true, 1000)` 链式表达式返回同一 socket），服务端收到的 socket 调 `setNoDelay(true)` 同样返回自身；默认客户端与服务端 socket 的 `allowHalfOpen` 属性都是 `false`，构造函数传 `{ allowHalfOpen: true }` 时对应服务端 socket 的 `allowHalfOpen` 属性为 `true`。回环五元组对应关系也在实测中核对无误：客户端 `localAddress` 与 `remoteAddress` 均为 `'127.0.0.1'`，`c.remotePort` 等于服务器监听端口，服务端 socket 的 `ss.remotePort` 等于 `c.localPort`、`ss.localPort` 等于 `c.remotePort`。写状态标志则展示了半关闭的不对称：客户端尚未调 `end` 时 `writableEnded`、`readableEnded`、`closed` 全为 false，刚调用 `c.end('tail')` 返回后同步立即看 `writableEnded` 已经变成 `true`（本端写方向已宣告结束），而 `readableEnded` 仍为 `false`（还没收到对端 FIN）——`writableEnded` 看本端写流是否已 end，`readableEnded` 看对端读流是否 EOF，两者互不绑定。 `allowHalfOpen` 的两组对照实验由 `default_halfopen_auto_close_events_and_flags=true` 和 `allow_halfopen_true_writes_after_remote_fin=true` 给出直观事件证据。默认（服务端构造未传 `allowHalfOpen`，即默认 false）时，服务端代码**完全不调用** `ss.end()`，只在 `'data'` 里回显 `'ECHO:' + 数据`、在 `'end'` 里记录事件：客户端执行 `c.end('hi')` 后完整收到 `'ECHO:hi'`，随后两端都正常关闭没有挂起——这就是 `allowHalfOpen: false` 的含义（不允许保持半开）：收到对端 FIN 触发 `'end'` 时 Node 自动替服务端调用了 `.end()`，把响应数据和 FIN 一起发出去完成双向关闭。事件顺序断言只锁定稳定的确定不变量：服务端自身事件序列精确是 `'srv_end'` 然后 `'srv_close'`，客户端自身事件序列精确是 `'cli_end'` 然后 `'cli_close'`，四类事件各自恰好各发生一次，客户端 `'close'` 回调参数 `hadErr` 为 `false`；在服务端 `'end'` 那一刻抓拍的标志是 `destroyed` 为 false、`readableEnded` 已为 true、而 `writableEnded` 还是 false（尚未自动关闭写端的瞬间）。注意跨 socket 的 `'srv_close'` 与 `'cli_end'` 谁先谁后在预探针里出现过交错变化，所以脚本刻意不对跨套接字关闭事件的微秒级先后做强等，只对**同一 socket 内部**顺序和次数做严格断言——这也是你们写 TCP 单元测试时保证不抖动的关键技巧。改成 `net.createServer({ allowHalfOpen: true })` 后画风立变：服务端在 `'data'` 里回显 `'part:' + 数据`，在 `'end'` 回调里先记录 `ss.destroyed` 为 `false`、`ss.writableEnded` 为 `false`（socket 还活着、写端还开着），接着写入 `'MORE'`，过 20 毫秒再调 `ss.end('FIN')` 显式结束写端；客户端最终按序完整收到的字符串精确等于 **`'part:REQMOREFIN'`**——请求回显段、收到 EOF 之后补发的 `'MORE'` 段、end 前最后一笔 `'FIN'` 三段一字不少全部送达，客户端 `'end'` 与 `'close'` 各一次、`hadErr` 为 false、服务端连接也正常 `'close'` 归零。这组正反对照清楚回答了什么时候需要 `allowHalfOpen: true`：后端代理或协议网关在客户端已经半关闭请求流之后，还需要把后端剩余响应尾部继续推给客户端时，默认 false 提前联动关掉自己写端就会把尾部截断。

空闲超时部分由 `socket_timeout_repeats_and_never_auto_destroys=true` 和 `timeout_handler_manual_destroy_fires_once=true` 验证，也是本轮实测对流传说法最重要的修正与补充。先看 basic 里的场景：服务端 socket 调 `ss.setTimeout(60)`（单位毫秒），客户端连上后始终不发数据保持空闲，服务端 `'timeout'` 回调里记录状态并**执行了 `ss.write('PING')`**。结果 210 毫秒观察窗内超时计数 `countAtWindow` 达到大于等于 2（本机实测稳定 3 次），每次回调触发时 `ss.destroyed` 都是 `false`（`sawDestroyedInTimeout` 保持 false，观察窗结束连接仍活着），客户端收到的所有字节正好拼成若干个完整 `'PING'` 重复块（长度是 4 的倍数、完整 `'PING'` 重复次数不少于 2）；随后调 `ss.setTimeout(0)` 关闭超时再观察 150 毫秒，计数完全停住不再增长（`countAfterDisable` 与 `countAtDisable` 相等），手动 `ss.destroy()` 后 `ss.destroyed` 立即变 true。而在 `coreCode` 和进阶对照里我们发现：如果 `'timeout'` 回调里**既不写数据也不重新调 `setTimeout`**，在完全空闲下它只触发一次就不再自动重复！把两条实测合在一起才得到准确的机制解释：`socket.setTimeout` 内部计时器在超时触发后不会仅靠「发出了 timeout 事件」自动续期；是套接字上的 I/O 活动（包括回调里向外 `write` 数据）重新武装了这个空闲计时器——basic 里看到连续 3 次触发，真正原因是每次超时回调都去写了 `'PING'`，写出活动又把下一次 60 毫秒计时器重新装上了！无论哪种情况，有一条铁律恒定不变：**`'timeout'` 事件本身从不关闭或销毁连接**（回调时 `ss.destroyed` 始终为 false），Node 不会替你断开连接。第六项 `timeout_handler_manual_destroy_fires_once=true` 演示了生产正确姿势：设 `ss.setTimeout(50)` 并在 `'timeout'` 回调里确认当前 `!ss.destroyed` 后立即调用 `ss.destroy()`——观察 200 毫秒（约 4 个超时周期）后超时回调总次数精确等于 `1`（销毁后不再有任何后续超时），服务端 socket 的 `'close'` 恰好触发一次、活跃连接集合清空。把这两条放一起记：超时看门狗只报警不动手，要断连必须在回调里自己 `destroy()` 或 `end()`；切忌在超时回调里只写重试/心跳数据又忘了关连接，那会因为写出不断重置计时器而变成向客户端周期重复发包的放大器。

关闭属性与服务器停机由最后三项 `close_event_local_cleared_remote_and_bytes_kept=true`、`server_close_listening_false_but_waits_connections=true` 和 `net_server_lacks_http_close_methods_manual_set_drain=true` 以及前面的五元组实验收尾。连接关闭时的属性变化在客户端完整收发并 `c.end()` 优雅关闭的 `'close'` 回调里实测得非常明确：`hadErr` 参数为 `false`，`c.destroyed` 为 `true`；**`typeof c.localPort` 是 `'undefined'`，`typeof c.localAddress` 也是 `'undefined'`**；但 **`typeof c.remotePort` 仍是 `'number'` 且等于关闭前保存的原端口值**（`rpSame` 为 true），`c.remoteAddress` 也仍是原 `'127.0.0.1'`；与此同时累计流量计数 `c.bytesRead`（不少于 2，收到了 `'ok'` 两字节）和 `c.bytesWritten`（不少于 1）在关闭后依然完整可读，关闭前保存到普通变量里的 `savedLocalPort` 也还是有效正整数。这个细节纠正了一个常见误传：关闭后变 `undefined` 的是**本地端点**属性 `localPort` 和 `localAddress`（它们每次读取都要向底层套接字句柄查询 `getsockname`，句柄释放后返回空），而对端 `remotePort`/`remoteAddress` 来自连接时缓存的信息在关闭后依然保留！所以如果你的 `'close'` 日志里要打印本地绑定端口（比如客户端日志里的本地临时端口），必须在连接建立时就先存成普通局部变量，别在 `'close'` 里现读 `socket.localPort` 打出 `undefined`；写通用日志前养成在连接建立时快照端点信息的习惯依然最稳妥。 `server.close` 排空语义方面，保持 1 个客户端连接不断开时调用 `srv.close(cb)`：调用刚返回立刻读 `srv.listening` 已经是 `false`（立即停止接受新 TCP 连接），但等 100 毫秒后检查 `closeCbFired` 依然是 `false`（回调迟迟不触发）；直到客户端断开连接销毁后，`closeP` 才完成、`closeCbFired` 变 `true`、`srv.listening` 保持 false。这解释了无数开发者遇到的「脚本调了 `server.close()` 为什么进程就是不退出」——不是 `close` 坏了，而是只要还有一条已建立的活跃连接没关，`server.close` 的回调和 `'close'` 事件就会一直替它们等着。第 9 项先验证方法存在性再验证手动排空方案：在裸 TCP `net.createServer()` 实例上和它的原型对象上检查，`typeof srv.closeAllConnections` 与 `typeof srv.closeIdleConnections` **都是 `'undefined'`**——这两个方法属于 `http.Server`（HTTP 服务器封装层），不在底层 `net.Server` 上，照抄 HTTP 文档在裸 TCP 服务器上直接调 `srv.closeAllConnections()` 会抛 `TypeError`（脚本用 `typeof` 安全断言避免主动抛错）。裸 TCP 服务器的标准替代就是自己维护 `Set`：`srv.on('connection', ...)` 时把 socket 加入 `Set` 并挂 `s.on('close', () => sockets.delete(s))` 自动清理。本机连入 2 个客户端后 `Set.size` 精确为 `2`，调 `srv.close` 后等 100 毫秒回调仍未触发且 `Set.size` 还是 `2`（`server.close` 本身不会替你踢掉现有连接）；接着遍历复制集合逐个 `s.destroy()`，等待 `close` 回调 Promise 完成后 `closeCbFired` 为 `true`，再过 30 毫秒检查 `Set.size` **自动减到了 `0`**——因为每个 socket 的 `'close'` 监听器在关闭时把自己从 `Set` 里删掉了，不会把已死 socket 留在集合里造成内存引用泄漏。这套「`server.close` 停监听 + `Set` 跟踪活跃连接 + 各自 `'close'` 自动移除 + 主动结束或销毁剩余连接」就是裸 TCP 优雅停机可以直接搬上生产的基础骨架。

## 常见报错与排查对照

下表按 Node.js v26.13.1 纯回环实测结果整理了 node:net 开发中常见的解析误判、半关闭截断、超时失效与停机挂起现象及处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 合法 IP 被 `isIP` 判为 `0` | 字符串首尾带空格、换行或 IPv4 段带前导零、写了方括号 | 输入先确认字符串再 `.trim()`，URL 主机先剥方括号，拒绝前导零 |
| `addr.family === 4` 判断恒为 false | 混淆 `net.isIP` 数字返回值与 `server.address()` 的字符串字段 | 地址族判断写 `addr.family === 'IPv4'`，`isIP` 才与数字 `4` 比较 |
| `Symbol` 传给 `net.isIP` 抛 `TypeError` | `isIP` 内部对非 Symbol 做字符串隐式转换，Symbol 转字符串抛错 | 校验入口先判 `typeof s === 'string'`，避免直接对任意类型调 `isIP` |
| 客户端 `end` 后服务端响应尾部丢失 | 默认 `allowHalfOpen` 为 false，收到 FIN 自动联动关闭本端写方向 | 需要收到 EOF 后继续写尾部时构造服务器传 `{ allowHalfOpen: true }` |
| `setTimeout` 后连接一直没断开 | 超时机制只发 timeout 事件不会自动 close 或 destroy 套接字 | 在 `'timeout'` 回调里显式调用 `socket.destroy()` 或 `socket.end()` |
| 超时回调里 `write` 后客户端收到重复包 | 回调内写出数据重新武装了空闲计时器导致超时反复触发 | 超时后只做终止性收尾或结束写端，不要无限写重试而不关闭 |
| 在 `'close'` 日志里本地端口打出 `undefined` | 句柄关闭后 `localPort` 与 `localAddress` 读取返回 undefined | 连接建立时就把端点属性快照进普通变量，关闭日志读快照值 |
| 调 `server.close` 进程不退出或 `closeAll` 报错 | 活跃长连接未关导致 close 回调等待；`net.Server` 无 HTTP 关闭方法 | 用 `Set` 跟踪连接并主动结束销毁，另清掉兜底定时器后等待 close |

## 空闲计时器重武装与优雅停机兜底的组合设计

进阶脚本进一步验证空闲计时器在「不重设、不写数据」时的单次触发与数据到达后的重武装、`timeout` 回调里 `end()` 冲刷尾部数据、`destroy(err)` 与 `'close'` 的 `hadError` 参数关系、连接处理器与 `'connection'` 事件的并存，以及带协作与卡死两种对端的完整优雅停机方案。

```javascript
import net from 'node:net';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function withTimeout(promise, ms = 5000, label = 'op') {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error('withTimeout:' + label)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

function onceEv(em, ev) {
  return new Promise((resolve) => em.once(ev, (...args) => resolve(args)));
}

const trackedServers = new Set();
const trackedSockets = new Set();
const hardGuard = setTimeout(() => { process.exit(2); }, 30000);
hardGuard.unref();

function trackSock(s) {
  trackedSockets.add(s);
  s.on('close', () => trackedSockets.delete(s));
  s.on('error', () => {});
  return s;
}

function makeServer(opts, onConn) {
  const socks = new Set();
  const srv = net.createServer(opts || {}, (ss) => {
    trackSock(ss);
    socks.add(ss);
    ss.on('close', () => socks.delete(ss));
    if (onConn) onConn(ss);
  });
  srv.on('error', () => {});
  trackedServers.add(srv);
  srv.on('close', () => trackedServers.delete(srv));
  return { srv, socks };
}

function listenLocal(srv) {
  return withTimeout(new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    srv.once('error', onErr);
    srv.listen(0, '127.0.0.1', () => {
      srv.removeListener('error', onErr);
      resolve(srv.address());
    });
  }), 4000, 'listen');
}

function connectLocal(port, opts) {
  return trackSock(net.createConnection({ host: '127.0.0.1', port, ...(opts || {}) }));
}

function closeServerWait(srv) {
  return withTimeout(new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    srv.once('close', fin);
    try { srv.close(() => {}); } catch { fin(); }
  }), 4000, 'closeServer');
}

function destroySet(s) {
  for (const x of [...s]) {
    try { x.destroy(); } catch {}
  }
}

async function cleanupAll() {
  destroySet(trackedSockets);
  for (const srv of [...trackedServers]) {
    try { srv.close(() => {}); } catch {}
  }
  await sleep(40);
}

async function a01() {
  let timeoutCount = 0;
  let reads = 0;
  let ssRef = null;
  const { srv, socks } = makeServer({}, (ss) => {
    ssRef = ss;
    ss.on('data', () => { reads++; });
    ss.setTimeout(50);
    ss.on('timeout', () => { timeoutCount++; });
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    for (let i = 0; i < 200 && timeoutCount < 1; i++) await sleep(5);
    const countAfterFirst = timeoutCount;
    await sleep(130);
    const countAfterQuiet = timeoutCount;
    const aliveBeforeData = ssRef !== null && !ssRef.destroyed;
    c.write('ping');
    for (let i = 0; i < 200 && timeoutCount <= countAfterFirst; i++) await sleep(5);
    const countAfterDataIdle = timeoutCount;
    const aliveAtEnd = ssRef !== null && !ssRef.destroyed;
    c.destroy();
    return countAfterFirst === 1
      && countAfterQuiet === countAfterFirst
      && aliveBeforeData
      && reads >= 1
      && countAfterDataIdle > countAfterFirst
      && aliveAtEnd;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function a02() {
  let timeoutCount = 0;
  let srvSockClosed = false;
  const { srv, socks } = makeServer({}, (ss) => {
    ss.setTimeout(50);
    ss.on('close', () => { srvSockClosed = true; });
    ss.on('timeout', () => {
      timeoutCount++;
      ss.end('BYE_FROM_TIMEOUT');
    });
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    let data = '';
    let cliEnd = 0;
    c.on('data', (d) => { data += d.toString(); });
    c.on('end', () => { cliEnd++; });
    const closeP = new Promise((r) => c.once('close', (hadErr) => r(hadErr)));
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    const hadErr = await withTimeout(closeP, 3000, 'cliCloseTimeoutEnd');
    await sleep(120);
    return timeoutCount === 1
      && data === 'BYE_FROM_TIMEOUT'
      && hadErr === false
      && cliEnd === 1
      && srvSockClosed === true
      && socks.size === 0;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function a03() {
  const { srv, socks } = makeServer({}, null);
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    let seenErr = null;
    c.on('error', (e) => { seenErr = e; });
    const errObj = new Error('local_force');
    const closeP = new Promise((r) => c.once('close', (hadErr) => r(hadErr)));
    c.destroy(errObj);
    const hadErr = await withTimeout(closeP, 3000, 'closeErr');
    destroySet(socks);
    return seenErr === errObj
      && seenErr.message === 'local_force'
      && hadErr === true
      && c.destroyed === true
      && c.closed === true
      && typeof c.localPort === 'undefined';
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function a04() {
  const v6 = ['fe80::1%25', '::', '::192.0.2.1', '64:ff9b::192.0.2.1', '::ffff:0:127.0.0.1'];
  for (const s of v6) {
    if (!(net.isIP(s) === 6 && net.isIPv6(s) && !net.isIPv4(s))) return false;
  }
  const bad = ['1:2:3:4:5:6:7:8:9', '1::2::3', '::1:', '+1.2.3.4', '1.2.3.04'];
  for (const s of bad) {
    if (net.isIP(s) !== 0) return false;
  }
  if (!(net.isIP('255.255.255.255') === 4 && net.isIP('0.0.0.0') === 4)) return false;
  let symWrapThrew = false;
  try { net.isIP(Object(Symbol('s'))); } catch (e) { symWrapThrew = e instanceof TypeError; }
  if (!symWrapThrew) return false;
  class IpBox { toString() { return '10.0.0.1'; } }
  return net.isIP(new IpBox()) === 4 && net.isIP([]) === 0;
}

async function a05() {
  const srv = net.createServer();
  srv.on('error', () => {});
  trackedServers.add(srv);
  const addr = await listenLocal(srv);
  const port = addr.port;
  const firstClose = await new Promise((r) => srv.close((err) => r(err)));
  trackedServers.delete(srv);
  const c = connectLocal(port);
  const connOutcome = await withTimeout(new Promise((resolve) => {
    c.once('error', (e) => resolve(e.code || 'other'));
    c.once('connect', () => resolve('connected'));
  }), 3000, 'refusedCheck');
  c.destroy();
  const secondClose = await new Promise((r) => {
    try {
      srv.close((err) => r(err ? (err.code || err.message) : 'no_err'));
    } catch (e) {
      r('threw:' + (e.code || e.message));
    }
  });
  return firstClose === undefined
    && connOutcome === 'ECONNREFUSED'
    && secondClose === 'ERR_SERVER_NOT_RUNNING'
    && srv.listening === false;
}

async function a06() {
  const sockets = new Set();
  const srv = net.createServer();
  srv.on('error', () => {});
  srv.on('connection', (s) => {
    trackSock(s);
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  trackedServers.add(srv);
  await listenLocal(srv);
  let fallbackTimer = null;
  let fallbackFired = false;
  let closeCbFired = false;
  try {
    const c = connectLocal(srv.address().port, { allowHalfOpen: true });
    let got = '';
    c.on('data', (d) => { got += d.toString(); });
    const cEnded = onceEv(c, 'end');
    const cClose = onceEv(c, 'close');
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect');
    for (let i = 0; i < 50 && sockets.size < 1; i++) await sleep(5);
    const closeP = new Promise((r) => srv.close(() => { closeCbFired = true; r(); }));
    fallbackTimer = setTimeout(() => {
      fallbackFired = true;
      destroySet(sockets);
    }, 800);
    for (const s of [...sockets]) s.end('BYE_GRACE');
    const listenNow = srv.listening;
    await withTimeout(cEnded, 3000, 'cliGraceEnd');
    c.end();
    await withTimeout(Promise.all([cClose, closeP]), 3000, 'graceCloseAll');
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
    for (let i = 0; i < 30 && sockets.size > 0; i++) await sleep(5);
    return listenNow === false
      && got === 'BYE_GRACE'
      && fallbackFired === false
      && closeCbFired === true
      && sockets.size === 0;
  } finally {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    destroySet(sockets);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function a07() {
  const sockets = new Set();
  const srv = net.createServer();
  srv.on('error', () => {});
  srv.on('connection', (s) => {
    trackSock(s);
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  trackedServers.add(srv);
  await listenLocal(srv);
  let fallbackTimer = null;
  let fallbackFired = false;
  let closeCbFired = false;
  try {
    const c = connectLocal(srv.address().port, { allowHalfOpen: true });
    c.on('data', () => {});
    await withTimeout(onceEv(c, 'connect'), 3000, 'connectStall');
    for (let i = 0; i < 50 && sockets.size < 1; i++) await sleep(5);
    const closeP = new Promise((r) => srv.close(() => { closeCbFired = true; r(); }));
    fallbackTimer = setTimeout(() => {
      fallbackFired = true;
      destroySet(sockets);
    }, 80);
    for (const s of [...sockets]) s.end('NOTICE');
    await withTimeout(closeP, 3000, 'stalledDrainClose');
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
    await sleep(30);
    c.destroy();
    return fallbackFired === true
      && closeCbFired === true
      && sockets.size === 0
      && srv.listening === false;
  } finally {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    destroySet(sockets);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function a08() {
  let cbCount = 0;
  let handlerSock = null;
  let connEventSock = null;
  const srv = net.createServer((ss) => {
    cbCount++;
    handlerSock = ss;
  });
  trackSockOnServer(srv);
  function trackSockOnServer(s) {
    s.on('connection', (sock) => {
      trackSock(sock);
      connEventSock = sock;
    });
  }
  srv.on('error', () => {});
  trackedServers.add(srv);
  const wasListeningBefore = srv.listening;
  await listenLocal(srv);
  const wasListeningDuring = srv.listening;
  try {
    const c = connectLocal(srv.address().port);
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect8');
    for (let i = 0; i < 50 && (!handlerSock || !connEventSock); i++) await sleep(5);
    c.destroy();
    for (let i = 0; i < 50 && handlerSock && !handlerSock.destroyed; i++) await sleep(5);
    await closeServerWait(srv);
    return wasListeningBefore === false
      && wasListeningDuring === true
      && cbCount === 1
      && handlerSock !== null && handlerSock === connEventSock
      && srv.listening === false
      && srv.address() === null;
  } finally {
    await closeServerWait(srv);
  }
}

async function a09() {
  let timeoutPropBefore = 'unset';
  let timeoutPropAfter = 'unset';
  const { srv, socks } = makeServer({}, (ss) => {
    timeoutPropBefore = ss.timeout;
    ss.setTimeout(75);
    timeoutPropAfter = ss.timeout;
    ss.on('data', (d) => ss.end('done'));
  });
  await listenLocal(srv);
  try {
    const c = connectLocal(srv.address().port);
    c.resume();
    await withTimeout(onceEv(c, 'connect'), 3000, 'connect9');
    const events = [];
    c.on('end', () => { events.push('end'); });
    c.on('finish', () => { events.push('finish'); });
    const closeP = new Promise((r) => c.once('close', () => { events.push('close'); r(); }));
    c.end('ping');
    const writableImmediately = c.writableEnded === true && c.readableEnded === false && c.closed === false;
    await withTimeout(closeP, 3000, 'close9');
    await sleep(20);
    const idx = (name) => events.indexOf(name);
    const orderOk = idx('finish') !== -1 && idx('end') !== -1 && idx('close') !== -1
      && idx('finish') < idx('close') && idx('end') < idx('close');
    return timeoutPropBefore === undefined
      && timeoutPropAfter === 75 && typeof timeoutPropAfter === 'number'
      && writableImmediately
      && orderOk
      && c.closed === true && c.destroyed === true
      && c.bytesWritten >= 4
      && typeof c.localPort === 'undefined';
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

async function a10() {
  const socks = new Set();
  const srv = net.createServer();
  srv.on('error', () => {});
  srv.on('connection', (s) => {
    trackSock(s);
    socks.add(s);
    s.on('close', () => socks.delete(s));
  });
  trackedServers.add(srv);
  await listenLocal(srv);
  try {
    const clients = [connectLocal(srv.address().port), connectLocal(srv.address().port), connectLocal(srv.address().port)];
    await withTimeout(Promise.all(clients.map((c) => onceEv(c, 'connect'))), 3000, 'connect3');
    for (let i = 0; i < 50 && socks.size < 3; i++) await sleep(5);
    let closeCbFired = false;
    const closeP = new Promise((r) => srv.close(() => { closeCbFired = true; r(); }));
    const states = [];
    for (let step = 0; step < 2; step++) {
      const arr = [...socks];
      const target = arr[0];
      target.destroy();
      for (let i = 0; i < 50 && socks.has(target); i++) await sleep(5);
      await sleep(10);
      states.push({ fired: closeCbFired, left: socks.size });
    }
    clients.forEach((c) => c.destroy());
    await withTimeout(closeP, 3000, 'staggerClose');
    await sleep(30);
    return states[0].fired === false && states[0].left === 2
      && states[1].fired === false && states[1].left === 1
      && closeCbFired === true
      && socks.size === 0
      && srv.listening === false;
  } finally {
    destroySet(socks);
    destroySet(trackedSockets);
    await closeServerWait(srv);
  }
}

const SPECS = [
  ['timeout_single_shot_rearmed_by_data_activity', a01],
  ['timeout_handler_end_flushes_tail_once_cleanly', a02],
  ['destroy_with_error_emits_same_error_and_haderror_true', a03],
  ['is_ip_zone_percent_edge_and_special_ranges', a04],
  ['closed_server_refuses_loopback_second_close_err', a05],
  ['graceful_drain_end_grace_timer_cleared_cooperative', a06],
  ['graceful_drain_fallback_timer_forces_stalled_client', a07],
  ['handler_and_connection_event_same_socket_address_null', a08],
  ['timeout_property_and_close_event_order_invariants', a09],
  ['server_close_waits_staggered_last_client_drain', a10],
];

const results = [];
try {
  for (const [key, fn] of SPECS) {
    let ok = false;
    try {
      ok = Boolean(await withTimeout(fn(), 7000, key));
    } catch {
      ok = false;
    }
    results.push([key, ok]);
  }
} finally {
  await cleanupAll();
}

const failed = results.filter(([, v]) => !v).map(([k]) => k);
clearTimeout(hardGuard);
if (results.length !== 10 || failed.length > 0) {
  console.log('FAILED:' + failed.join(','));
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
timeout_single_shot_rearmed_by_data_activity=true
timeout_handler_end_flushes_tail_once_cleanly=true
destroy_with_error_emits_same_error_and_haderror_true=true
is_ip_zone_percent_edge_and_special_ranges=true
closed_server_refuses_loopback_second_close_err=true
graceful_drain_end_grace_timer_cleared_cooperative=true
graceful_drain_fallback_timer_forces_stalled_client=true
handler_and_connection_event_same_socket_address_null=true
timeout_property_and_close_event_order_invariants=true
server_close_waits_staggered_last_client_drain=true
```

先把计时器触发的精确机制补齐，`timeout_single_shot_rearmed_by_data_activity=true` 这项采用了按事件条件同步的写法，不靠固定时间赌机器快慢，因此重复运行非常稳。服务端 socket 设 `setTimeout(50)`，挂上一个消费数据的 `'data'` 监听器，而 `'timeout'` 回调里**只做计数自增**、既不 `write` 也不重新 `setTimeout`。脚本先循环短睡等待第一次超时发生（确认 `timeoutCount >= 1` 才往下走，机器负载高导致首次超时推迟也不会误判），读到 `countAfterFirst` 精确等于 `1`；随后在**完全不发送也不写入任何数据**的纯空闲窗口里再等 130 毫秒——这个时间窗是超时阈值 `50ms` 的 2.6 倍，如果超时是自动周期重排的闹钟早就该再触发两三次了，但实测 `countAfterQuiet` 与 `countAfterFirst` 完全相等（仍然是 `1`），且此刻 socket 的 `destroyed` 仍为 false（`aliveBeforeData` 为 true）！接着客户端发送 `'ping'` 字节串，服务端的 `'data'` 监听器真实消费了这批数据（`reads >= 1`），随后继续等待 idle，脚本测到 `countAfterDataIdle` **大于** `countAfterFirst`——超时又发生了一次，且结束时 `ss.destroyed` 依然为 false！这组对照把机制彻底说透了：`socket.setTimeout(ms)` 设定的是一条以套接字 I/O 活动为刷新信号的**空闲计时器**，超时事件发射本身不会自动重装计时器；只有后续发生套接字读写活动（被读取消费的到达数据、向外写出数据）或你再次显式调用 `setTimeout` 时，计时器才会以同样的 `ms` 重新武装。理解这一点后回头看 basic 第 5 项：在超时回调里每 60 毫秒写一次 `'PING'`，每次 `write` 都把计时器重新装上了，于是外部看到的就是「周期触发」——并不是所有代码路径下 `'timeout'` 都天然周期触发。生产上据此也要纠正一个配套认知：判断对端是否真死了，不要因为第一次超时没断连就指望它自动重试提醒，要么第一次超时就在回调里按策略结束或销毁，要么显式重设 `setTimeout` 进入下一轮观察。 超时后的两种终止方式与错误关闭参数对比在 `timeout_handler_end_flushes_tail_once_cleanly=true` 和 `destroy_with_error_emits_same_error_and_haderror_true=true` 里展现得很清楚。第二项把 `'timeout'` 回调动作改成 `ss.end('BYE_FROM_TIMEOUT')`（调用前先设 `ss.setTimeout(50)`）：客户端最终收到的完整数据字符串精确等于 `'BYE_FROM_TIMEOUT'`，一字未丢！同时超时总次数 `timeoutCount` 在客户端关闭后再多等 120 毫秒仍然严格等于 `1`，客户端 `'end'` 只触发一次、`'close'` 回调参数 `hadErr` 为 `false`（正常有序关闭无错误），服务端 socket `'close'` 也已发生、活跃 socket 集合清零。原因是 `end()` 是优雅半关闭：先把内核/用户态发送缓冲区里排队的告别字节冲刷发给对端再发 FIN，本端进入收尾流程，连接正常走完双向关闭后自然不会再触发超时；对比 basic 里回调只 `write` 不 `end` 的场景，这里的告别包**不会因为重复超时而被连发好几次**，需要「超时后礼貌通知对方并断开」时 `end('...')` 是首选，需要立即放弃不可信/卡死对端时用 `destroy()`。第三项测试带错误的主动销毁：客户端连上后挂上记录 `'error'` 事件的监听器（脚本全局跟踪器也已挂兜底 error 监听防崩溃），构造一个 `Error` 实例 `errObj`（消息 `'local_force'`）传给 `c.destroy(errObj)`。实测 `'error'` 事件监听器收到的对象与 `errObj` **引用严格相等**（`seenErr === errObj` 为 true，消息为 `'local_force'`），随后 `'close'` 事件回调的第一个参数 `hadErr` 是布尔值 **`true`**（区别于基本项正常关闭时的 `false`——`close` 回调拿到的不是 Error 对象而是一个表示「是否因错误而关闭」的 `hadError` 布尔标志），同时 `c.destroyed` 与 `c.closed` 都为 true、`typeof c.localPort` 为 `'undefined'`。写重连或错误分类逻辑时，判断连接异常终止应该在 `'close'` 里检查 `hadErr === true` 并在 `'error'` 里读取具体错误码，不要去解析 `close` 回调参数的消息文本。

`isIP` 的更多边角格式在 `is_ip_zone_percent_edge_and_special_ranges=true` 里继续扩充。Zone 区域标识方面 `'fe80::1%25'` 也返回 `6`（`isIP` 把 `%` 后非空字符串视为合法 zone 文本），IPv6 未指定地址 `'::'` 返回 `6`、IPv4-compatible/内嵌 IPv4 写法 `'::192.0.2.1'` 和 NAT64 常用前缀写法 `'64:ff9b::192.0.2.1'` 以及 `'::ffff:0:127.0.0.1'` 全部返回 `6`。非法 IPv6/IPv4 写法则一一挡下：超过 8 段的 `'1:2:3:4:5:6:7:8:9'` 返回 `0`、出现两次压缩符的 `'1::2::3'` 返回 `0`、末尾多一个单冒号的 `'::1:'` 返回 `0`、带加号前缀的 `'+1.2.3.4'` 返回 `0`、带前导零的 `'1.2.3.04'` 返回 `0`。特殊合法段再次确认 `'255.255.255.255'` 与 `'0.0.0.0'` 都返回 `4`。类型转换边界也补了两个新样本：包装过的 Symbol 对象 `Object(Symbol('s'))` 传给 `net.isIP` 同样抛 `TypeError`（经对象拆箱转字符串时 Symbol 值仍触发 `TypeError`），而类实例 `class IpBox { toString() { return '10.0.0.1'; } }` 实例化后传给 `net.isIP` 返回 **`4`**、`net.isIP([])` 空数组因转字符串成 `''` 返回 `0`——再次坐实了 `isIP` 的 `toString` 隐式转换行为，入口显式检查 `typeof` 是防御脏类型输入最干净的做法。

停机与关闭的生命周期细节在 `closed_server_refuses_loopback_second_close_err=true`、`handler_and_connection_event_same_socket_address_null=true` 和 `timeout_property_and_close_event_order_invariants=true` 三组里展开。第五项验证服务器关闭后对端表现与重复关闭行为：没有任何连接时第一次调 `srv.close(cb)`，`cb` 收到的错误参数 `firstClose` 严格 **`=== undefined`**（首次正常关闭回调不带错误参数，这与很多 Node 风格错误优先回调默认总传 `null` 或 `undefined` 的习惯一致，但这里明确是 `undefined`）。拿到刚释放的本地端口号后在纯回环上发起新 `net.createConnection` 去连它，客户端触发 `'error'` 事件且错误码精确为 **`'ECONNREFUSED'`**，连接从未触发 `'connect'`（纯本机回环拒绝连接由内核立即返回，无公网访问也不访问任何外部域名）。紧接着对已关闭的同一个 `srv` 再调第二次 `srv.close(cb2)`：回调仍然被调用了（不会同步抛异常崩掉进程，也没有永久挂起不回调），只是回调第一个参数 `err` 的 `.code` 精确等于 **`'ERR_SERVER_NOT_RUNNING'`**，且 `srv.listening` 保持 false。这对写停机信号处理非常实用：进程里同时注册 `SIGINT` 和 `SIGTERM` 或收到重复停机信号时，第二次调 `server.close` 会在回调里收到 `ERR_SERVER_NOT_RUNNING`，把它当成可忽略的「已经在停了」状态处理，别当成致命异常又抛一遍。 第八项理清连接回调与 `'connection'` 事件的关系以及关闭后的 `address()`：用 `net.createServer(handler)` 传入连接回调 `handler` 的同时，再用 `srv.on('connection', ...)` 挂第二个监听器，同一次客户端连接到来时两者**都会执行**且拿到的是**同一个 socket 实例对象**（`cbCount` 精确为 `1`，`handlerSock !== null` 且 `handlerSock === connEventSock` 为 true）——因为 `createServer` 的回调参数本质上只是注册到 `'connection'` 事件上的一个监听器。这解释了我们进阶停机例子里只用 `net.createServer()` 不传回调、自己 `srv.on('connection', ...)` 挂 `Set` 跟踪也完全等效，而如果你既传了回调又另外挂 `'connection'` 做统计，两边都会对同一连接触发，统计逻辑不要写两边导致重复计数。生命周期状态上 `srv.listening` 在 `listen` 之前是 `false`、监听成功期间是 `true`、关闭完成后是 `false`；更重要的是 `srv.address()` 在关闭完成后返回 **`null`**（`srv.address() === null` 实测成立）——如果停机后代码不加判断直接去读 `srv.address().port` 就会抛 `TypeError` 读空属性，查地址前先确认 `srv.listening` 为 true。 第九项把 `socket.timeout` 属性和单 socket 内事件先后不变量一起验证：服务端 socket 刚建立还没调 `setTimeout` 时 `ss.timeout` 属性是 **`undefined`**（不是默认 `0`！），调用 `ss.setTimeout(75)` 后立刻读 `ss.timeout` 得到数字 **`75`**（`typeof` 为 `'number'`）——说明可以通过读取 `socket.timeout` 判断当前套接字是否已配置了非零超时以及具体间隔毫秒数。事件顺序方面客户端连接后发送 4 字节 `'ping'` 并由服务端回 `'done'` 后 `ss.end` 关闭：客户端侧收集到的 `'finish'`（本地可写流冲刷完成）、`'end'`（收到对端 EOF）和 `'close'` 三个事件**全部各发生且都已发出**，顺序上只断言 `'finish'` 下标小于 `'close'` 下标、`'end'` 下标小于 `'close'` 下标（两者都在 `'close'` 之前，而 `'finish'` 与 `'data'`/`'end'` 的具体交错次序不强绑死）；调用 `c.end('ping')` 刚返回那一刻 `writableEnded === true`、`readableEnded === false`、`closed === false`，关闭完成后 `c.closed === true` 且 `c.destroyed === true`、`c.bytesWritten >= 4` 字节计数保留、`typeof c.localPort === 'undefined'`。把事件集合与相对不变量写进断言，既验证了关闭流程完整走完，又避免了跨事件 tick 交错带来的偶发红测。

最后三项把优雅停机从骨架推进到可直接放进 SIGTERM 处理函数的生产实现，分别对应 `graceful_drain_end_grace_timer_cleared_cooperative=true`、`graceful_drain_fallback_timer_forces_stalled_client=true` 和 `server_close_waits_staggered_last_client_drain=true`。第六项是「协作客户端 + 优雅宽限定时器」全流程：服务器用 `Set` 跟踪每个连接（挂 `'close'` 自动从 `Set` 删除），客户端故意以 `{ allowHalfOpen: true }` 连接——这样客户端收到服务端 FIN 时也不会被默认逻辑自动关掉自己的写方向，而是等脚本明确收完尾部后再主动 `c.end()` 回应，从而可控地模拟「收到通知并配合完成关闭」的对端。停机流程开始后：调用 `srv.close` 登记完全关闭回调（立刻确认 `srv.listening` 已为 false），给兜底定时器设置 800 毫秒后强杀剩余 `Set` 内连接（回调里把 `fallbackFired` 置 true），同时对 `Set` 里所有 socket 调 `s.end('BYE_GRACE')` 把告别通知发给客户端。客户端正常收到完整 `'BYE_GRACE'`、等到 `'end'` 后回 `c.end()`，两端有序关闭，`server.close` 回调触发：实测 `got` 为 `'BYE_GRACE'`、`closeCbFired` 为 `true`、最终 `Set.size` 为 `0`，而 **`fallbackFired` 为 `false`**——协作客户端在宽限期内正常结束了，兜底强杀逻辑根本没启动！更关键的是脚本在确认关闭完成后立刻执行 `clearTimeout(fallbackTimer)` 并把引用置空（`finally` 里也做了非空清理兜底）：如果你忘了在提前完成时 `clearTimeout`，那个 800 毫秒的定时器句柄会让整个 Node 进程**硬生生多挂住到定时器到期才退出**，哪怕 `server.close` 和 socket 都早已关完——这是优雅停机代码里极常见却又很隐蔽的进程退出延迟根因。 第七项补上「对端装死不回 FIN」时的兜底分支：同样用 `Set` 跟踪连接并先 `srv.close`，客户端依然带 `allowHalfOpen: true` 但这次收到数据**故意不回 `c.end()`**（模拟卡死或实现不规范、收到服务端 FIN 后一直不结束自己写端的客户端），服务端对每个连接发 `s.end('NOTICE')` 并挂一个 80 毫秒的兜底定时器。因为客户端一直保持半开不写 FIN 回来，服务端的 socket 无法完成双向关闭，`server.close` 的回调按兵不动——直到 80 毫秒兜底定时器触发（`fallbackFired` 变为 `true`）遍历 `destroySet(sockets)` 主动销毁所有残留服务端 socket，连接关闭后 `closeP` 立即完成、`closeCbFired` 变为 `true`、`sockets.size` 清到 `0`、`srv.listening` 为 false，脚本随后清掉兜底定时器并销毁客户端测试 socket。这组把第六项连起来就是完整的工业级停机模板：**第一步 `server.close` 拒新并挂回调，第二步遍历活跃连接发 `end` 通知收尾，第三步挂 `fallbackTimer` 限时强杀兜底，第四步无论哪条路径先完成都 `clearTimeout` 并等 `close` 回调后再结束进程**。 最后一项 `server_close_waits_staggered_last_client_drain=true` 验证 `server.close` 是逐个连接等到「一个都不剩」而不是等某一个连接：同时接入 3 个客户端确认 `Set.size` 到 3 后调 `srv.close(cb)`，然后分两批错开销毁服务端侧连接——先销毁 1 个并等它从 `Set` 移除（同时给客户端侧也做好后续销毁），记录当时状态：close 回调未触发（`fired` 为 false）且剩余 `Set.size` 精确为 `2`；再销毁第 2 个并等它移除后记录：close 回调仍未触发（`fired` 为 false）且剩余 `Set.size` 精确为 `1`；直到把最后剩余连接也全部关闭并让 `closeP` Promise 完成后，`closeCbFired` 才变为 `true`，`Set.size` 为 `0`、`srv.listening` 为 false。每一步状态都是脚本逐个等真实移除事件确认后再检查下一个不变量，不靠固定长睡猜时机——这也保证了在并发 CI 机器上跑多少轮输出都一致，并且脚本末尾把所有 socket、server 与定时器都清理彻底，跑完立刻干净退出。

## 注意事项与适用边界

- `setTimeout` 超时后必须自己在回调里 `end()` 或 `destroy()`；若只写数据不重设，写出活动会重新武装计时器导致反复触发并重复发包。
- 裸 `net.Server` 没有 `closeAllConnections` 与 `closeIdleConnections`，停机要用 `Set` 跟踪连接并在收尾完成后及时 `clearTimeout` 兜底定时器。
- `net.isIP` 不做 `.trim()` 且拒绝前导零段、内部会隐式 `toString` 转换：校验外部字符串先判 `typeof` 与按需 trim，`isIP` 返回 0/4/6 数字。
- 连接 `'close'` 回调第一个参数是布尔 `hadError` 而非 Error 对象，且关闭后 `localPort` 为 `undefined`；端点日志请在连接建立时提前快照保存。

