---
title: Node dgram 连接态过滤与 remoteAddress 错误码辨析
slug: node-dgram-udp-connect-filter-remoteaddress
summary: 实测 dgram connect 后的来源过滤、remoteAddress 对象返回与同步抛错错误码。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-11'
publishedAt: '2026-09-11'
tags:
- nodejs
- dgram
- udp
- network
- socket
---

用 Node.js 的 dgram 写 UDP 客户端或服务间通道时，很多从 TCP 或旧版 UDP 教程带来的习惯会集体失效：以为 connect 返回 this 可以链式调用、把回调第一个参数当 err 去判断、期待 remoteAddress 返回字符串或 null、或者以为挂了 error 监听就能抓住所有连接状态异常；本文在 Node.js v26.13.1 上逐条实连实测这些方法的真实返回值、对象结构、错误码与入站过滤效果。

Node 的 UDP 模块里 connect 并不是建立面向连接的字节流，它只是给 UDP socket 绑定一个默认远端地址并开启内核级入站来源过滤：之后非该来源端口发来的数据报会在进入 JavaScript 回调之前就被丢弃。同时 remoteAddress 返回的是包含 address、family、port 的对象而非纯字符串 IP，family 是字符串 IPv4，想取对端端口直接读 remoteAddress 的 port 字段即可，原型上并没有 remotePort 方法。

返回值和回调签名也有不少反直觉点。异步 connect、connectSync 和 disconnect 的返回值全是 undefined，不能链式接 send；异步 bind 返回 this 可链式，bindSync 却只收对象参数并返回本端地址对象。回调参数分两派：connect 与 bind 的回调参数个数为 0、this 指向 socket，并非 error-first；send 回调则是 (err, bytes) 两参数，成功时 err 为 null、第二参数为发送字节数。

错误处理要同时防同步抛异常和异步 error 事件：本文所有状态错误（未连接调 remoteAddress、重复 connect、未连接省略端口 send 等）都是同步 throw，用同步 try/catch 断言错误码能全部捕获，异步 error 监听计数保持为 0；只挂监听不写 try/catch 会让进程直接崩溃。写回环测试时所有 socket 只绑回环地址的临时端口，连接目标取自真实存活的已绑定接收端口并挂好监听。

## 操作与核心参数

下面这段 Node.js 代码全部使用 127.0.0.1 回环地址和端口 0 动态绑定，演示 bindSync 后 connectSync 立即读到对端端口、连接态省略端口 send 送达数据、未 disconnect 就重复 connect 抛出的错误码，以及 disconnect 后再调 remoteAddress 抛出的错误码。输出全部为固定英文与布尔值，不打印随机分配的端口号。

```javascript
import dgram from 'node:dgram';

const sockets = [];
const errs = [];
function mk() {
  const s = dgram.createSocket('udp4');
  s.on('error', e => errs.push(e.code || 'UNKNOWN'));
  sockets.push(s);
  return s;
}
async function closeAll() {
  await Promise.all(sockets.map(s => new Promise(resolve => {
    let done = false;
    let timer = null;
    const fin = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
    s.once('close', fin);
    timer = setTimeout(fin, 1000);
    try { s.close(); } catch { fin(); }
  })));
}
function errCode(fn) {
  try { fn(); return null; } catch (e) { return e.code || 'NO_CODE'; }
}

try {
  const r1 = mk();
  const p1 = r1.bindSync({ port: 0, address: '127.0.0.1' }).port;
  const r2 = mk();
  r2.bindSync({ port: 0, address: '127.0.0.1' });

  const c = mk();
  c.bindSync({ port: 0, address: '127.0.0.1' });
  const ret = c.connectSync(p1, '127.0.0.1');
  console.log('connectSync returns undefined:', ret === undefined);
  console.log('peer port readable immediately:', c.remoteAddress().port === p1);
  const gotP = new Promise(resolve => r1.once('message', m => resolve(m.toString())));
  c.send('hi');
  const got = await Promise.race([gotP, new Promise(r => setTimeout(() => r('TIMEOUT'), 500))]);
  console.log('send without port reached peer:', got === 'hi');

  console.log('second connect code:', errCode(() => c.connect(r2.address().port, '127.0.0.1')));
  console.log('still connected to original peer:', c.remoteAddress().port === p1);
  const dRet = c.disconnect();
  console.log('disconnect returns undefined:', dRet === undefined);
  console.log('remoteAddress after disconnect code:', errCode(() => c.remoteAddress()));
  console.log('async error events count is zero:', errs.length === 0);
} finally {
  await closeAll();
}
```

| 本机 v26.13.1 实测行为要点 | 签名与返回值规则 | 本机 v26.13.1 实测行为要点 |
|---|---|---|
| `connect(port, address, cb)` 异步连接 | 参数为对端端口、地址与完成回调，同步返回 undefined | 调用后内部立即进入连接中状态；回调无参数且 this 为 socket；成功后 remoteAddress 才可读 |
| `connectSync(port, address)` 同步连接 | 同步完成连接并返回 undefined，地址须为数字 IP 字符串 | 调用后立刻可读到 remoteAddress；地址省略默认回环，传主机域名会抛参数值错误 |
| `bind` 与 `bindSync` 本端绑定对比 | 异步 bind 支持位置参数并返回 this；bindSync 只收对象参数 | bindSync 返回含 address、family、port 的地址对象；给位置参数抛 ERR_INVALID_ARG_TYPE |
| `remoteAddress()` 返回远端信息 | 已连接时返回含 address、family、port 三个键的对象 | 未连接阶段抛未连接错误码，close 之后抛未运行错误码；返回对象不含 size 键 |
| `disconnect()` 断开连接方法 | 解除当前 UDP 默认对端连接状态，同步返回 undefined | 必须在已完成连接态调用，未连接或仍在连接中阶段调用同步抛 NOT_CONNECTED 错误码 |
| `send` 在连接态与未连接态下的规则说明 | 连接态省略端口发向默认对端；回调为 err 与 bytes 两参数 | 未连接省略端口同步抛 ERR_SOCKET_BAD_PORT 且不执行回调；连接态显式给目标也可能抛错 |
| `ERR_SOCKET_DGRAM_IS_CONNECTED` 错误码 | 连接状态已非未连接状态却被重复 connect 或违规带目标 send 时同步抛出 | 可用同步 try/catch 捕获 e.code 验证；抛出后原有对端连接保持不变且 error 事件不增加 |

## 回环 UDP 服务接入对端锁定与串话隔离

设想你在本机写一个 UDP 点对点控制通道：接收端进程绑定好本地端口后，希望只接受当前指定对端进程发来的控制报文，把同网段或同机其他进程误发到该端口的广播/杂包挡在门外；控制端进程则希望连上一次之后，后续心跳报文都省略目标地址直接发送，并且换对端节点时能干净切换。TCP 套接字天然按连接隔离来源，而 UDP 套接字如果只用 `bind` 而不 `connect`，任何知道端口的进程发来的数据报都会触发 message 回调，业务层还得自己逐条核对来源端口防串话。给 dgram Socket 调用 connect 正是利用操作系统/运行时提供的来源过滤能力解决这个问题。

落地实现时，接收端和对端双方都先显式绑定到回环地址的临时端口：用 `bindSync` 时写对象形式参数 `{ port: 0, address: '127.0.0.1' }`（不要照抄旧习惯传位置数字，本机实测直接抛 ERR_INVALID_ARG_TYPE），它会同步返回含本端地址和端口信息的对象，省得再等监听事件就能拿到本端端口号。随后接收端调用异步 `connect(对端端口, '127.0.0.1', callback)` 并在回调里继续业务，或者调用 `connectSync` 后立刻进入发送流程。注意异步 `connect` 的回调签名写 `function() { ... }` 即可，里面最多用 `this` 指代 socket，不要写成 `function(err)` 把第一个参数当错误——它的参数个数实测就是 0。另外异步 connect 调用返回后直到回调触发前都处在「连接中而非已连接」窗口：这时调 `remoteAddress()` 或 `disconnect()` 都会抛 NOT_CONNECTED，只有等回调或 connect 事件触发后才能正常读取和断开。

发送侧在已连接状态下直接写 `s.send(payload, cb)` 省略端口参数，数据报就会发往默认对端；回调里先判断第一个参数 err 是否为 null，再读第二个参数确认字节数。如果需要在连接态发送一个 Buffer 的切片（比如只发帧头后的一段），实测支持 `send(Buffer, offset, length, cb)` 这种切片重载：对字节序列 abcdef 传 offset 为 1、length 为 3 时，对端精确收到 bcd 三字节且回调 bytes 参数为 3。但千万不要在已连接的 socket 上再用 `send(msg, port, address, cb)` 去临时改投别的端口——本机实测这种带回调的显式目标写法会同步抛出 ERR_SOCKET_DGRAM_IS_CONNECTED，数据根本不会发出；而省略回调的类似位置参数写法又会和内部切片参数重载冲突，把数据照旧发向默认对端而不是你写的端口，非常危险。

当业务需要把已连接通道切换到另一个对端时，严格遵守「先 disconnect、再 connect 新端口」的两步顺序：直接对已连接 socket 调第二次 connect 会同步抛 IS_CONNECTED，而且原有连接不会被覆盖（remoteAddress 仍然指向旧对端端口），如果外层没接住这个同步异常进程就直接退出。disconnect 返回 undefined，调用后立即再调 remoteAddress 会按预期抛未连接错误码，表示旧绑定关系已经解除；随后对新对端重新 connect 成功后，remoteAddress 的端口变为新对端，旧对端再发来的包被过滤丢弃、只有新对端的数据报能进入 message 回调。

为了让这套机制在 Windows 和 CI 上每次都能稳定复现而不偶发挂起或报错，测试脚本必须遵守四条卫生规则：第一，所有 socket 只绑定 127.0.0.1 和端口 0，connect 的目标端口全部实时读取自已绑定且仍存活的接收 socket 的 address().port，绝不往猜的或未监听的端口发包，避免 Windows UDP 的 ICMP 不可达响应干扰后续报文或触发 error 事件。第二，每个 createSocket 出来的 socket 第一行就挂 error 监听收集错误码，并断言意外异步 error 数量始终为 0。第三，同步状态异常一律在测试代码里用 try/catch 当场接住断言 code。第四，收尾关闭所有 socket 时用 once close 加兜底 timer 并互相清理，测试里临时设的 setTimeout 也要在完成后清掉或控制在百毫秒级，确保 Node 事件循环自然排空退出，进程退出码为 0 且 stderr 为空。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import dgram from 'node:dgram';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sockets = [];
const errs = [];

function mk() {
  const s = dgram.createSocket('udp4');
  s.on('error', e => errs.push(e.code || 'UNKNOWN'));
  sockets.push(s);
  return s;
}

function bindLoop(s) {
  const info = s.bindSync({ port: 0, address: '127.0.0.1' });
  return info;
}

function connectCb(s, port) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('connect timeout')), 2000);
    s.connect(port, '127.0.0.1', function() {
      clearTimeout(timer);
      resolve({ argc: arguments.length, selfIsS: this === s });
    });
  });
}

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code || e.name || 'NO_CODE';
  }
}

async function closeAll(list) {
  await Promise.all(list.map(s => new Promise(resolve => {
    let done = false;
    let timer = null;
    const fin = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    };
    s.once('close', fin);
    timer = setTimeout(fin, 1000);
    try {
      s.close();
    } catch {
      fin();
    }
  })));
}

const results = [];
function check(name, ok) {
  results.push([name, ok === true]);
}

try {
  const p1Sock = mk();
  const p1 = bindLoop(p1Sock).port;
  const p2Sock = mk();
  const p2 = bindLoop(p2Sock).port;

  {
    const P = dgram.Socket.prototype;
    const names = ['connect', 'connectSync', 'bind', 'bindSync', 'disconnect', 'remoteAddress'];
    const s = mk();
    bindLoop(s);
    const ok = names.every(n => typeof P[n] === 'function') && !('remotePort' in P) && typeof s.remotePort === 'undefined';
    check('proto_has_connect_apis_lacks_remote_port', ok);
  }

  {
    const s = mk();
    let ret = 'pending';
    const info = await new Promise(resolve => {
      ret = s.connect(p1, '127.0.0.1', function() {
        resolve({ argc: arguments.length, selfIsS: this === s });
      });
    });
    const ok = ret === undefined && info.argc === 0 && info.selfIsS && errCode(() => s.connect(p1, '127.0.0.1')) === 'ERR_SOCKET_DGRAM_IS_CONNECTED';
    check('connect_returns_undefined_and_cb_zero_args', ok);
  }

  {
    const s = mk();
    await connectCb(s, p1);
    const r = s.remoteAddress();
    const ok = typeof r === 'object' && r !== null && Object.keys(r).sort().join(',') === 'address,family,port'
      && r.address === '127.0.0.1' && r.family === 'IPv4' && r.port === p1 && r.port !== p2;
    check('remote_address_returns_object_with_three_keys', ok);
  }

  {
    const s = mk();
    const threwEbadfBefore = errCode(() => s.address()) === 'EBADF';
    await connectCb(s, p1);
    const a = s.address();
    const ok = threwEbadfBefore && Object.keys(a).sort().join(',') === 'address,family,port'
      && a.port > 0 && typeof a.address === 'string' && a.family === 'IPv4' && a.port !== p1;
    check('local_address_object_and_auto_bind_on_connect', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    const ret = s.connectSync(p1, '127.0.0.1');
    const r = s.remoteAddress();
    const ok = ret === undefined && r.port === p1 && r.address === '127.0.0.1' && r.family === 'IPv4';
    check('connect_sync_returns_undefined_and_instant_peer', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    await connectCb(s, p1);
    const gotP = new Promise(resolve => p1Sock.once('message', (m, ri) => resolve({ text: m.toString(), fromSelf: ri.port === s.address().port })));
    let cbOk = false;
    const retSend = s.send('hello', (err, bytes) => { cbOk = err === null && bytes === 5; });
    const got = await Promise.race([gotP, sleep(500).then(() => null)]);
    await sleep(20);
    const ok = retSend === undefined && got !== null && got.text === 'hello' && got.fromSelf && cbOk;
    check('connected_send_without_port_reaches_peer', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    const errsBefore = errs.length;
    let cbCalled = false;
    const code = errCode(() => s.send('x', () => { cbCalled = true; }));
    await sleep(40);
    const ok = code === 'ERR_SOCKET_BAD_PORT' && !cbCalled && errs.length === errsBefore;
    check('send_without_port_unconnected_bad_port_sync', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    await connectCb(s, p1);
    const retD = s.disconnect();
    const codeAfter = errCode(() => s.remoteAddress());
    const codeSecondD = errCode(() => s.disconnect());
    const ok = retD === undefined && codeAfter === 'ERR_SOCKET_DGRAM_NOT_CONNECTED' && codeSecondD === 'ERR_SOCKET_DGRAM_NOT_CONNECTED';
    check('disconnect_returns_undefined_and_after_remote_not_connected', ok);
  }

  {
    const fresh = mk();
    const codeFreshRemote = errCode(() => fresh.remoteAddress());
    const codeFreshAddr = errCode(() => fresh.address());
    const bound = mk();
    bindLoop(bound);
    const codeBoundRemote = errCode(() => bound.remoteAddress());
    const closed = mk();
    bindLoop(closed);
    await new Promise(resolve => closed.close(resolve));
    const codeClosedRemote = errCode(() => closed.remoteAddress());
    const codeClosedAddr = errCode(() => closed.address());
    const ok = codeFreshRemote === 'ERR_SOCKET_DGRAM_NOT_CONNECTED' && codeFreshAddr === 'EBADF'
      && codeBoundRemote === 'ERR_SOCKET_DGRAM_NOT_CONNECTED'
      && codeClosedRemote === 'ERR_SOCKET_DGRAM_NOT_RUNNING' && codeClosedAddr === 'ERR_SOCKET_DGRAM_NOT_RUNNING';
    check('remote_address_error_codes_fresh_vs_closed', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    await connectCb(s, p1);
    const errsBefore = errs.length;
    const code = errCode(() => s.connect(p2, '127.0.0.1'));
    const r = s.remoteAddress();
    const ok = code === 'ERR_SOCKET_DGRAM_IS_CONNECTED' && r.port === p1 && errs.length === errsBefore;
    check('connect_twice_without_disconnect_throws_is_connected', ok);
  }
} finally {
  await closeAll(sockets);
}

const allOk = errs.length === 0;
const failed = results.filter(r => !r[1]).map(r => r[0]);
if (results.length !== 10 || failed.length > 0 || !allOk) {
  console.log('FAILED=' + failed.join(',') + ' errcount=' + errs.length);
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
proto_has_connect_apis_lacks_remote_port=true
connect_returns_undefined_and_cb_zero_args=true
remote_address_returns_object_with_three_keys=true
local_address_object_and_auto_bind_on_connect=true
connect_sync_returns_undefined_and_instant_peer=true
connected_send_without_port_reaches_peer=true
send_without_port_unconnected_bad_port_sync=true
disconnect_returns_undefined_and_after_remote_not_connected=true
remote_address_error_codes_fresh_vs_closed=true
connect_twice_without_disconnect_throws_is_connected=true
```

![Node dgram 连接态过滤与 remoteAddress 错误码辨析 终端实测输出截图](/images/node-dgram-udp-connect-filter-remoteaddress-output.png)

第一组看原型方法与返回值契约。`proto_has_connect_apis_lacks_remote_port=true` 确认 Socket 原型上 connect、connectSync、bind、bindSync、disconnect、remoteAddress 六个方法全部为函数，而原型与实例上都没有 remotePort 属性（typeof 检查为 undefined）——想拿对端端口只能调 remoteAddress 读 port。`connect_returns_undefined_and_cb_zero_args=true` 证明异步 connect 的同步返回值严格为 undefined，回调被触发时 `arguments.length` 精确为 0、回调内 `this === s` 为真；回调完成后再调一次 connect 立即抛 `ERR_SOCKET_DGRAM_IS_CONNECTED`。`connect_sync_returns_undefined_and_instant_peer=true` 展示同步版本的差异：connectSync 返回值同样是 undefined，但它返回的同一瞬间 `remoteAddress()` 就已经可读且端口等于对端端口 p1，不需要等任何回调。

第二组核对地址对象的键、类型与本端自动绑定。`remote_address_returns_object_with_three_keys=true` 读取已连接 socket 的 remoteAddress：它是对象，自有键排序后精确为 `'address,family,port'` 三个键，address 精确等于回环字符串 `'127.0.0.1'`，family 是字符串 `'IPv4'`（不是数字 4），port 等于对端 p1 而不等于另一个对端端口 p2（只断言相等布尔，不打印真实端口号）。`local_address_object_and_auto_bind_on_connect=true` 验证未显式 bind 直接 connect 的自动本端绑定行为：全新 socket 在绑定前调本端 address 方法会抛出底层套接字未绑定错误码 EBADF；connect 完成后本端 `address()` 也返回恰好三个键（address、family、port）的对象，port 大于 0 且不等于对端端口 p1，family 同样是字符串 IPv4——这同时证明省略显式 bind 时库内部自动完成了本机临时端口绑定。

第三组看 send 的省略端口规则与回调。`connected_send_without_port_reaches_peer=true` 中，已连接 socket 调 `send('hello', cb)` 不带端口：send 同步返回值是 undefined，对端接收器精确收到字符串 `'hello'`，且对端 message 回调里 rinfo 的来源端口等于发送方本端地址端口（说明源端口已被正确绑定）；同时 send 回调收到两个参数——第一个错误参数为 null、第二个字节数参数等于 5（hello 的长度），证明 send 回调才是标准的 (err, bytes) error-first 形式，与 connect 回调的 0 参数形成鲜明对照。`send_without_port_unconnected_bad_port_sync=true` 则验证未连接状态下的反面：在已绑定但从未 connect 的 socket 上调用省略端口的 `send('x', cb)`，同步抛出的 code 精确为 `ERR_SOCKET_BAD_PORT`，而且异步等了 40ms 之后回调依然没有被调用过，异步 error 监听收集到的错误增量也是 0——参数校验在报文入队发送之前就已经同步完成了。

最后三项聚焦生命周期各阶段的错误码分野与重复连接保护，其中第九项纠正了一个非常常见的以讹传讹说法。`disconnect_returns_undefined_and_after_remote_not_connected=true` 确认已连接 socket 调 disconnect 同步返回 undefined，之后调 remoteAddress 抛 `ERR_SOCKET_DGRAM_NOT_CONNECTED`，在未连接状态下再调一次 disconnect 依然抛同一个 `ERR_SOCKET_DGRAM_NOT_CONNECTED`。`remote_address_error_codes_fresh_vs_closed=true` 把一个 socket 的生命周期拆成四个时刻逐一实测：刚 createSocket 出来从未 bind/connect 的全新 socket 调 `remoteAddress()` 抛的是 **`ERR_SOCKET_DGRAM_NOT_CONNECTED`**（因为 v26 构造 socket 时底层 handle 已经创建，能通过前置 healthCheck 检查，随后被 connectState 检查拦下），而同一个全新 socket 调本端 `address()` 抛的是 **`EBADF`**；已绑定但未连接的 socket 调 remoteAddress 同样抛 `ERR_SOCKET_DGRAM_NOT_CONNECTED`；只有在 `close()` 完成之后（底层 handle 已释放），remoteAddress 和 address 才双双抛出 **`ERR_SOCKET_DGRAM_NOT_RUNNING`**！所以排查代码时若看到 NOT_RUNNING 通常意味着 socket 已被关闭，而不是「忘了 bind」。

最后一项 `connect_twice_without_disconnect_throws_is_connected=true` 验证连接唯一性保护：已连到 p1 的 socket 直接再对另一个存活端口 p2 调 connect，同步捕获的错误码精确为 `ERR_SOCKET_DGRAM_IS_CONNECTED`，抛错之后立刻读 remoteAddress 的 port 依然等于原来的 p1（连接关系没有被这次失败调用篡改），异步 error 事件增量同样为 0。这再次强调换对端必须先 disconnect 再 connect。

## 常见报错与排查对照

下面这张排查表汇总使用 dgram 连接态 API 时最容易遇到的八类报错、崩溃或行为偏差，按错误码与现象给出触发根因和可直接套用的修正办法，覆盖返回值链式调用、回调参数误读、错误码阶段混淆与重载参数歧义。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 链式写 connect 后调 send 报 TypeError 读不到属性 | connect、connectSync、disconnect 的同步返回值都是 undefined 而非 socket 实例 | 拆开两行先调用连接方法再调用 send；只有异步 bind 返回 this 支持链式写法 |
| connect 回调里把第一个参数当 err 判断逻辑 | connect 与 bind 回调参数个数为 0，并非 error-first 签名 | 连接回调里直接用闭包引用 socket 或读 this；错误处理交给同步 try/catch 与 error 事件 |
| 未连接时调 remoteAddress 抛 NOT_CONNECTED | 底层 handle 尚在但未建立默认对端（全新、仅 bind、已 disconnect 均属此类） | 用 try/catch 捕获并确认当前已收到 connect 回调；需要本端端口改用 address 方法 |
| close 之后调方法抛 ERR_SOCKET_DGRAM_NOT_RUNNING | 套接字底层 handle 已释放，healthCheck 前置检查拦截所有常规读写 | close 后不要复用该实例，需要通信时新建 createSocket 并挂好 error 监听 |
| 未连接 socket 直接 send(msg, cb) 抛 BAD_PORT | 未建立默认对端时 send 必须显式给目标端口，参数校验同步拒绝 | 先完成 connect 再省略端口发送，或显式传端口与地址；用 try/catch 包住首次发送 |
| connect 后立刻 remoteAddress 或 disconnect 报错 | 异步 connect 尚处 CONNECTING 窗口，内部状态还未变成 CONNECTED | 把这些操作放进 connect 回调或 connect 事件监听器里执行 |
| connectSync 传主机名报 ERR_INVALID_ARG_VALUE | connectSync 要求数字 IP 字符串且不做 DNS 域名解析 | 先自行用 dns 模块解析成 IP 再传入，或传数字 IP（省略地址默认 127.0.0.1） |
| 连接态下 send 指定其他端口报 IS_CONNECTED 或投错目标 | 连接态 send 不允许显式覆盖目的地址，位置参数还会与切片重载混淆 | 发默认对端只写省略端口的 send；要发往新对端先 disconnect 再重新 connect |

## 连接中状态窗口、同步方法签名与重载边界

进阶脚本对照 Node v26 内置 dgram 的 JavaScript 实现逻辑，深入验证连接状态机中间态 CONNECTING 下的三个同步操作结果、异步 bind 与 bindSync 在返回值和参数签名上的不对称、connectSync 的纯 IP 限制与默认地址以及 nextTick 异步事件语义、连接态 send 的位置参数重载冲突与合法切片发送、关闭态 send 的错误码校验先后顺序，以及 rinfo 与 remoteAddress 返回对象键集合的差异。全部场景跑完后断言收集到的异步 error 事件总数为 0。

```javascript
import dgram from 'node:dgram';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sockets = [];
const errs = [];

function mk() {
  const s = dgram.createSocket('udp4');
  s.on('error', e => errs.push(e.code || 'UNKNOWN'));
  sockets.push(s);
  return s;
}

function bindLoop(s) {
  return s.bindSync({ port: 0, address: '127.0.0.1' });
}

function connectCb(s, port) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('connect timeout')), 2000);
    s.connect(port, '127.0.0.1', function() {
      clearTimeout(timer);
      resolve({ argc: arguments.length, selfIsS: this === s });
    });
  });
}

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code || e.name || 'NO_CODE';
  }
}

async function closeAll(list) {
  await Promise.all(list.map(s => new Promise(resolve => {
    let done = false;
    let timer = null;
    const fin = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    };
    s.once('close', fin);
    timer = setTimeout(fin, 1000);
    try {
      s.close();
    } catch {
      fin();
    }
  })));
}

const results = [];
function check(name, ok) {
  results.push([name, ok === true]);
}

try {
  const p1Sock = mk();
  const p1 = bindLoop(p1Sock).port;
  const p2Sock = mk();
  const p2 = bindLoop(p2Sock).port;

  {
    const s = mk();
    bindLoop(s);
    const ret = s.connect(p1, '127.0.0.1');
    const codeRemoteDuring = errCode(() => s.remoteAddress());
    const codeSecondDuring = errCode(() => s.connect(p2, '127.0.0.1'));
    const codeDiscDuring = errCode(() => s.disconnect());
    await new Promise(r => s.once('connect', r));
    const afterOk = s.remoteAddress().port === p1;
    const ok = ret === undefined && codeRemoteDuring === 'ERR_SOCKET_DGRAM_NOT_CONNECTED'
      && codeSecondDuring === 'ERR_SOCKET_DGRAM_IS_CONNECTED' && codeDiscDuring === 'ERR_SOCKET_DGRAM_NOT_CONNECTED' && afterOk;
    check('async_connect_connecting_state_before_callback', ok);
  }

  {
    const s = mk();
    let bThis = false;
    let bArgc = -1;
    const retBind = s.bind({ port: 0, address: '127.0.0.1' }, function() {
      bThis = this === s;
      bArgc = arguments.length;
    });
    await new Promise(r => s.once('listening', r));
    await sleep(10);
    const s2 = mk();
    const bsInfo = s2.bindSync({ port: 0, address: '127.0.0.1' });
    const s3 = mk();
    const codePosBindSync = errCode(() => s3.bindSync(0, '127.0.0.1'));
    const ok = retBind === s && bThis && bArgc === 0
      && bsInfo && bsInfo !== s2 && Object.keys(bsInfo).sort().join(',') === 'address,family,port'
      && bsInfo.port > 0 && bsInfo.address === '127.0.0.1' && codePosBindSync === 'ERR_INVALID_ARG_TYPE';
    check('bind_async_vs_bind_sync_return_and_signature', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    const codeHost = errCode(() => s.connectSync(p1, 'localhost'));
    const s2 = mk();
    bindLoop(s2);
    const ret2 = s2.connectSync(p1);
    const r2 = s2.remoteAddress();
    const ok = codeHost === 'ERR_INVALID_ARG_VALUE' && ret2 === undefined
      && r2.address === '127.0.0.1' && r2.port === p1;
    check('connect_sync_ip_only_and_default_address', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    await connectCb(s, p1);
    const errsBefore = errs.length;
    const codeExplicitSame = errCode(() => s.send('x', p1, '127.0.0.1', () => {}));
    const codeAddrPos = errCode(() => s.send('x', 0, 1, 0, '127.0.0.1'));
    const stillP1 = s.remoteAddress().port === p1;
    const gotP = new Promise(resolve => p1Sock.once('message', m => resolve(m.toString())));
    s.send('ok-default');
    const got = await Promise.race([gotP, sleep(300).then(() => 'TIMEOUT')]);
    const ok = codeExplicitSame === 'ERR_SOCKET_DGRAM_IS_CONNECTED'
      && codeAddrPos === 'ERR_SOCKET_DGRAM_IS_CONNECTED' && stillP1
      && errs.length === errsBefore && got === 'ok-default';
    check('connected_send_explicit_dest_throws_is_connected', ok);
  }

  {
    const recv = mk();
    const recvAddr = bindLoop(recv);
    const other = mk();
    bindLoop(other);
    const peer = mk();
    bindLoop(peer);
    await connectCb(recv, peer.address().port);
    const got = [];
    recv.on('message', (m, ri) => got.push({ text: m.toString(), portOk: ri.port === peer.address().port, famOk: ri.family === 'IPv4' }));
    other.send('junk-a', recvAddr.port, '127.0.0.1');
    other.send('junk-b', recvAddr.port, '127.0.0.1');
    peer.send('wanted', recvAddr.port, '127.0.0.1');
    await sleep(120);
    const ok = got.length === 1 && got[0].text === 'wanted' && got[0].portOk && got[0].famOk;
    check('inbound_filter_drops_non_peer_datagrams', ok);
  }

  {
    const recv = mk();
    const recvAddr = bindLoop(recv);
    const oldPeer = mk();
    const oldPort = bindLoop(oldPeer).port;
    const newPeer = mk();
    const newPort = bindLoop(newPeer).port;
    await connectCb(recv, oldPort);
    recv.disconnect();
    const cbInfo = await connectCb(recv, newPort);
    const got = [];
    recv.on('message', m => got.push(m.toString()));
    oldPeer.send('from-old', recvAddr.port, '127.0.0.1');
    newPeer.send('from-new', recvAddr.port, '127.0.0.1');
    await sleep(120);
    const ok = cbInfo.argc === 0 && got.length === 1 && got[0] === 'from-new'
      && recv.remoteAddress().port === newPort && recv.remoteAddress().port !== oldPort;
    check('disconnect_and_reconnect_switches_filter_peer', ok);
  }

  {
    const recv = mk();
    const recvInfo = bindLoop(recv);
    const s = mk();
    bindLoop(s);
    await connectCb(s, recvInfo.port);
    const msg1P = new Promise(resolve => recv.once('message', m => resolve(m)));
    const ret1 = s.send(Buffer.from('abcdef'), () => {});
    const m1 = await Promise.race([msg1P, sleep(300).then(() => null)]);
    let cbInfo = null;
    const msg2P = new Promise(resolve => recv.once('message', m => resolve(m)));
    const ret2 = s.send(Buffer.from('abcdef'), 1, 3, (e, b) => { cbInfo = [e, b]; });
    const m2 = await Promise.race([msg2P, sleep(300).then(() => null)]);
    const ok = ret1 === undefined && ret2 === undefined
      && m1 !== null && m1.toString() === 'abcdef'
      && m2 !== null && m2.toString() === 'bcd'
      && cbInfo !== null && cbInfo[0] === null && cbInfo[1] === 3
      && s.remoteAddress().port === recvInfo.port;
    check('connected_send_buffer_and_slice_overload', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    let evCount = 0;
    s.on('connect', () => { evCount += 1; });
    const ret = s.connectSync(p1, '127.0.0.1');
    const syncEvCount = evCount;
    const instantPortOk = s.remoteAddress().port === p1;
    await sleep(20);
    const ok = ret === undefined && syncEvCount === 0 && evCount === 1 && instantPortOk;
    check('connect_sync_emits_connect_on_next_tick', ok);
  }

  {
    const s = mk();
    bindLoop(s);
    await new Promise(resolve => s.close(resolve));
    const closedSendNoPort = errCode(() => s.send('x', () => {}));
    const closedSendWithPort = errCode(() => s.send('x', p1, '127.0.0.1'));
    const closedEmptySend = errCode(() => s.send());
    const ok = closedSendNoPort === 'ERR_SOCKET_BAD_PORT'
      && closedSendWithPort === 'ERR_SOCKET_DGRAM_NOT_RUNNING'
      && closedEmptySend === 'ERR_INVALID_ARG_TYPE';
    check('send_error_code_validation_order_on_closed_socket', ok);
  }

  {
    const peer = mk();
    const peerInfo = bindLoop(peer);
    const sender = mk();
    bindLoop(sender);
    await connectCb(sender, peerInfo.port);
    const rinfoP = new Promise(resolve => peer.once('message', (m, ri) => resolve({ mlen: m.length, ri })));
    sender.send('abcd');
    const got = await Promise.race([rinfoP, sleep(300).then(() => null)]);
    const r = sender.remoteAddress();
    const ok = got !== null
      && Object.keys(got.ri).sort().join(',') === 'address,family,port,size'
      && got.ri.size === got.mlen && got.ri.port === sender.address().port
      && got.ri.family === 'IPv4' && got.ri.address === '127.0.0.1'
      && Object.keys(r).sort().join(',') === 'address,family,port'
      && r.port === peerInfo.port;
    check('rinfo_has_size_key_unlike_remote_address', ok);
  }
} finally {
  await closeAll(sockets);
}

const failed = results.filter(r => !r[1]).map(r => r[0]);
if (results.length !== 10 || failed.length > 0 || errs.length !== 0) {
  console.log('FAILED=' + failed.join(',') + ' errcount=' + errs.length);
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
async_connect_connecting_state_before_callback=true
bind_async_vs_bind_sync_return_and_signature=true
connect_sync_ip_only_and_default_address=true
connected_send_explicit_dest_throws_is_connected=true
inbound_filter_drops_non_peer_datagrams=true
disconnect_and_reconnect_switches_filter_peer=true
connected_send_buffer_and_slice_overload=true
connect_sync_emits_connect_on_next_tick=true
send_error_code_validation_order_on_closed_socket=true
rinfo_has_size_key_unlike_remote_address=true
```

第一组聚焦异步 `connect` 调用后、`connect` 事件触发前这段极短但真实存在的 CONNECTING 窗口。`async_connect_connecting_state_before_callback=true` 在主线程里调用异步 connect 后**不等待**立即执行三项检查：connect 同步返回值是 undefined；此时立刻再调 connect 连另一个端口已经抛 `ERR_SOCKET_DGRAM_IS_CONNECTED`（说明源码在调用当下就把 connectState 从 DISCONNECTED 改成了 CONNECTING，所以二次连接检查马上生效）；但此时立刻调 `remoteAddress()` 却仍然抛 `ERR_SOCKET_DGRAM_NOT_CONNECTED`（因为 remoteAddress 严格要求状态等于 CONNECTED，CONNECTING 不算已连接）；同样此时调 `disconnect()` 也抛 `ERR_SOCKET_DGRAM_NOT_CONNECTED`（disconnect 源码也只接受 CONNECTED 状态，无法用来取消还在连接中的异步 connect）。等 connect 事件触发后再读 remoteAddress 端口才正常等于 p1。这段「能拦住重连、却还不能读对端也不能 disconnect」的中间窗口是理解异步 connect 竞态的关键，取消在途连接请用 close 或等 connect 完成后再 disconnect。

`bind_async_vs_bind_sync_return_and_signature=true` 把同步与异步绑定方法的签名反差测得很彻底：异步 `bind({ port: 0, address: '127.0.0.1' }, cb)` 同步返回值严格等于 socket 自身（`retBind === s` 为真，支持链式），回调里 `this === s` 为真且参数个数为 0（它内部在 listening 事件上派发回调）；而 `bindSync({ port: 0, address: '127.0.0.1' })` 返回的是本端地址对象（`!== s` 也不是 undefined，键集合精确为 address、family、port 三键，port 大于 0，address 为 127.0.0.1），并且源码里它还会通过 nextTick 派发一次 listening 事件。若照旧按位置参数写 `bindSync(0, '127.0.0.1')` 则同步抛 `ERR_INVALID_ARG_TYPE`，因为第一个参数会被当作 options 对象做类型校验。`connect_sync_ip_only_and_default_address=true` 进一步验证 connectSync 的两个地址细节：给第二个参数传主机名 localhost 同步抛 `ERR_INVALID_ARG_VALUE`（源码校验 `isIP` 非零，明确不做 DNS 解析）；省略地址参数直接 `connectSync(p1)` 时默认连接回环地址，remoteAddress 的 address 精确等于 `'127.0.0.1'` 且端口等于 p1，返回值为 undefined。

`connect_sync_emits_connect_on_next_tick=true` 揭示了 connectSync 在事件派发上的「半同步」特性：虽然它在返回前就已经完成底层连接并能读到 remoteAddress，但 `'connect'` 事件并不是在函数体内同步 emit 的——源码末尾调用 `process.nextTick(emitConnectNT, this)` 安排事件。测试预先挂好 connect 监听器后同步执行 connectSync，立即读取计数器值为 **0**，让出一个事件循环 tick 后计数器变为 **1**，证明监听器不会被漏掉但绝不能指望它在 connectSync 返回前就已触发。

第二组深入 `send` 的位置参数重载陷阱，这是本文实测中最具实战警示价值的一组结论。`connected_send_explicit_dest_throws_is_connected=true` 测试在已连接 socket 上调用带回调的四参数形式 `send('x', p1, '127.0.0.1', cb)`（即使显式传的端口正是当前已连接对端 p1）：它照样同步抛出 **`ERR_SOCKET_DGRAM_IS_CONNECTED`**，五参数位置写非空 address 的形式同样抛该码，而且抛出后原连接仍连在 p1 上、没有任何垃圾报文发给对端、异步 error 事件零增量；随后改用正常的一参数省略端口 `send('ok-default')` 则立刻把字符串正常送达到对端。源码层面原因在于 dgram 内部 send 形参列表是 buffer、offset、length、port、address、callback：在四参数调用里你的回调函数被塞进了内部 port 位置（非空真值），触发连接分支末尾针对 port 或 address 非空的拒绝检查；而在三参数不带回调写 `send('x', port2, '127.0.0.1')` 时，长度位置拿到的是字符串不是数字，port 位置却是 undefined，检查反而放行并把报文发往**默认已连接对端**——所以我们在正文里明确要求：连接态发报文只写省略目标端口的重载。

`connected_send_buffer_and_slice_overload=true` 验证了连接态下官方支持的 Buffer 切片重载：往同一个已连接对端先后发送 `send(Buffer.from('abcdef'), cb)`（省略端口和切片参数）与 `send(Buffer.from('abcdef'), 1, 3, cb)`（offset 为 1、length 为 3 的纯数字参数让 length 落在数字分支上完成切片并把 callback 归位），对端先后精确收到完整六字节 abcdef 和切片三字节 **bcd**，第二次 send 同步返回 undefined 且回调参数精确为 `[null, 3]`（err 为 null、bytes 为 3），此时 remoteAddress 端口仍稳定等于该对端端口。

第三组看 `send` 内部参数校验先后顺序。`send_error_code_validation_order_on_closed_socket=true` 在一个**已经 close 关闭**的 socket 上分别尝试三种调用：写 `send('x', cb)` 省略端口时抛 **`ERR_SOCKET_BAD_PORT`**（因为未连接分支先执行 validatePort，端口 undefined 直接不过关）；写带合法目标端口的 `send('x', p1, '127.0.0.1')` 时端口校验通过了，随后进入 healthCheck 才抛 **`ERR_SOCKET_DGRAM_NOT_RUNNING`**；而什么都不传的空 `send()` 因为第一关 buffer 类型检查就失败，抛的是 **`ERR_INVALID_ARG_TYPE`**！三种不同错误码在同一已关闭 socket 上 coexist，干净利落地证明了 dgram send 的报错码取决于参数校验顺序，而不只是取决于 socket 当前状态——排查 send 报错时先看错误码类型就能定位卡在哪一道校验。

最后一组对比两个容易混淆的对象结构。`rinfo_has_size_key_unlike_remote_address=true` 让一个发送方连到接收方并发送四字节 abcd：接收方 message 回调第二个参数 `rinfo` 的键排序后是 **`address,family,port,size` 四个键**，其中 `rinfo.size` 等于实际报文长度 4，`rinfo.port` 等于发送方本端绑定端口（对端查看时就是发送方源端口），`rinfo.address` 为回环地址、`rinfo.family` 为字符串 IPv4；而同一次会话里发送方调用 `remoteAddress()` 返回的对象只有 **`address,family,port` 三个键**（没有 size 字段），且它的 port 是接收方对端端口而非发送方本端端口。一句话分清三兄弟：remoteAddress 看「我连的对端是谁」（三键）、本端 address 看「本机绑在哪个端口」（三键）、message 的 rinfo 看「这一包是谁发来的及多大」（四键带 size）。

## 注意事项与适用边界

- 所有 socket 创建后立刻挂 error 监听，并把测试连接目标限定为已经绑定在回环地址上的活跃端口；如果往未监听端口发 UDP 包，Windows 可能回 ICMP 端口不可达，干扰后续读取或触发意料之外的错误事件。
- 同步抛出的状态错误不会触发 error 事件，因此仅写 error 事件监听无法防止进程崩溃，必须用同步 try/catch 接住并断言错误码；不要把这些错误当成 promise 拒绝去 await catch。
- connectSync 的地址参数若提供必须是数字 IP 字符串（传 localhost 会抛参数值错误，不做 DNS 解析），未显式绑定时内部默认绑定通配本机地址；要求纯回环测试时请先用对象参数把本端绑到 127.0.0.1 再连接。
- 关闭所有 socket 时给 close 事件挂一次性回调并清理兜底定时器，重复 close 已关套接字要用 try/catch 兜住；脚本结束前 await 所有异步回调与短延时完成，让事件循环自然退出。

