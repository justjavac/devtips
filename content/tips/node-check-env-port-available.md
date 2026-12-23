---
title: Node.js 检测端口是否可用与自动选端口：EADDRINUSE、TOCTOU 竞争与 listen(0) 实测
slug: node-check-env-port-available
summary: 检测端口占用与自动找端口：EADDRINUSE、TOCTOU 竞争与 listen(0) 实测。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- network
- nodejs
- troubleshooting
---

本地开发工具、微服务启动脚本、自动化测试框架几乎都需要「启动前找个没被占用的端口」。最常见的写法是写个函数先试着 `listen(port)`、能通就 `close()`、然后告诉调用方「这个端口空闲，你可以用了」。

听起来很合理，但这里面藏着一个真实的并发竞态：**「检测完」到「业务真正 listen」之间有一个时间窗口，别的进程可以在这段时间把端口抢走**。而且 Windows 上端口绑定还有一个更反直觉的现象：先绑了 `127.0.0.1:端口`，再去绑同端口的 `0.0.0.0` 居然也能成功。这篇用 Node.js v26.13.1 在本机实测 `EADDRINUSE`、`TOCTOU` 竞争复现、`listen(0)` 原子分配以及不同 `host` 绑定的重叠行为。

## 操作与核心参数

检测端口是否空闲的标准 Promise 封装（只把 `EADDRINUSE` 视为「被占用」，其他错误如实上抛不吞掉）：

```javascript
import net from 'node:net';

export function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', (err) => {
      if (err.code === 'EADDRINUSE') resolve(false);
      else reject(err); // EACCES、EADDRNOTAVAIL 等不是「端口被占」，不能伪装成 false
    });
    srv.once('listening', () => {
      srv.close((err) => (err ? reject(err) : resolve(true)));
    });
    srv.listen(port, host);
  });
}

// 更推荐的业务启动方式：直接把监听错误处理放在正式 server 上
const server = net.createServer((sock) => sock.end('ok'));
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('目标端口已被占用，请换端口或使用自动分配');
  }
});
server.listen({ port: Number(process.env.PORT) || 0, host: '0.0.0.0' });
```

| 方式 / 参数 | 实测结果与语义 | 适用建议 |
|---|---|---|
| `server.listen(0, host)` | 端口传 `0` 让操作系统内核在 bind 时直接分配一个当前空闲的临时端口 | 测试服务、本地工具、动态后端首选：分配与绑定一步完成，零 TOCTOU 窗口 |
| `listen(port)` 撞已占用端口 | 触发 `'error'` 事件，`err.code === 'EADDRINUSE'` | 判断占用只看 `err.code` 属性，不要正则匹配 `err.message` 文本 |
| 先 `isPortFree` 检测再 `listen(port)` | 检测为 `true` 只代表「那一刻空闲」，正式监听仍可能拿到 `EADDRINUSE` | 业务监听必须带 `try/catch` 或 `error` 事件回退逻辑，不能认为预检通过就高枕无忧 |
| 检测/绑定地址 `host` 不同（`127.0.0.1` 与 `0.0.0.0`） | 本机 Windows 实测两者同端口可双向重叠绑定成功（双向都返回 `bound`） | 用哪个地址检测、结果只对哪个绑定地址负责；Windows 下重叠绑定还可能让特定地址监听分流连接 |
| 候选列表逐个 `isPortFree` 扫描 | 按给定顺序检查，跳过已占用的，返回第一个返回 `true` 的候选 | 适合从配置候选列表里挑可用端口（注意挑到用之间的窗口） |

## 本机实测：EADDRINUSE 错误码、关闭后释放、候选扫描与连续区间扫描

基础脚本全部在动态分配的真实套接字上做测试（不硬编码任何可能撞外部服务的端口）：先起一个随机空闲端口服务器占住端口，尝试二次绑定同一地址端口观察错误码；再用 `isPortFree` 在占用中与关闭后分别检测；最后真实起 2 个占位服务器测试候选列表跳过逻辑，并在连续整数区间里占住前两个端口验证区间扫描能找到第 3 个空闲端口。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import net from 'node:net';

function listenServer(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    const onError = (err) => {
      srv.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.off('error', onError);
      resolve(srv);
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, host);
  });
}

function closeServer(srv) {
  return new Promise((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
}

async function isPortFree(port, host = '127.0.0.1') {
  let srv;
  try {
    srv = await listenServer(port, host);
    return true;
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') return false;
    throw err;
  } finally {
    if (srv) await closeServer(srv);
  }
}

async function scanCandidates(candidates, host = '127.0.0.1') {
  for (const p of candidates) {
    if (await isPortFree(p, host)) return { port: p, checked: candidates.indexOf(p) + 1 };
  }
  return null;
}

const blockers = [];
try {
  const mainSrv = await listenServer(0);
  blockers.push(mainSrv);
  const busyPort = mainSrv.address().port;
  if (!Number.isInteger(busyPort) || busyPort <= 0) throw new Error('ephemeral port not assigned');

  // 1. 占用端口被二次绑定 -> EADDRINUSE
  let errCode = '';
  try {
    const dup = await listenServer(busyPort);
    await closeServer(dup);
  } catch (err) {
    errCode = err.code || '';
  }

  // 2. isPortFree 对占用端口返回 false
  const freeWhileBusy = await isPortFree(busyPort);

  // 3. 关掉占用者之后同一端口恢复可绑定
  await closeServer(mainSrv);
  blockers.length = 0;
  const freeAfterClose = await isPortFree(busyPort);

  // 4. 候选端口列表扫描：用两个真实占用端口做障碍（保持占用状态），候选最后放一个空闲候选
  const b1 = await listenServer(0);
  const b2 = await listenServer(0);
  blockers.push(b1, b2);
  const occupiedA = b1.address().port;
  const occupiedB = b2.address().port;
  // 用一个已关闭但刚验证过可绑定的端口作为空闲候选（保持其余两个 blocker 存活）
  const freeCandidate = await new Promise((resolve, reject) => {
    const t = net.createServer();
    t.listen(0, '127.0.0.1', () => {
      const p = t.address().port;
      t.close((err) => (err ? reject(err) : resolve(p)));
    });
    t.on('error', reject);
  });

  // 找一个落在 3 个连续整数内且两端被占的中间空闲端口不保证连续，改用扫描指定候选列表并验证索引
  const candidates = [occupiedA, occupiedB, freeCandidate];
  const found = await scanCandidates(candidates);
  const scannedOk = found !== null && found.port === freeCandidate && found.checked === 3;

  // 5. 真·连续区间扫描：找一段 [base, base+2] 且 base 与 base+1 可被占用、base+2 空闲的连续区间
  let rangeFoundOffset = -1;
  for (let attempt = 0; attempt < 60 && rangeFoundOffset === -1; attempt++) {
    const seed = await listenServer(0);
    const base = seed.address().port;
    await closeServer(seed);
    const held = [];
    try {
      const s0 = await listenServer(base);
      held.push(s0);
      const s1 = await listenServer(base + 1);
      held.push(s1);
      // base, base+1 已被占；从 [base, base+2] 找第一个空闲端口，应为 base+2（若空闲）
      const r = await (async () => {
        for (let p = base; p <= base + 2; p++) {
          if (await isPortFree(p)) return p;
        }
        return -1;
      })();
      if (r === base + 2) rangeFoundOffset = r - base;
    } catch {
      // 邻端口恰好被外部程序占用则换一组连续端口重试
    } finally {
      for (const s of held) await closeServer(s);
    }
  }

  const ok = errCode === 'EADDRINUSE' && freeWhileBusy === false && freeAfterClose === true && scannedOk && rangeFoundOffset === 2;
  if (!ok) throw new Error('basic port check assertions failed');

  console.log(`busy_port_second_listen_error_code=${errCode}`);
  console.log(`isPortFree_on_occupied_port=${freeWhileBusy} isPortFree_after_close=${freeAfterClose}`);
  console.log(`candidate_scan: checked_count=${found.checked} skipped_occupied=2 picked_expected_free=${scannedOk}`);
  console.log(`consecutive_range_scan: held_first_two_ports found_offset_in_range=${rangeFoundOffset} expected=2`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  for (const s of blockers) {
    if (s.listening) await closeServer(s);
  }
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
busy_port_second_listen_error_code=EADDRINUSE
isPortFree_on_occupied_port=false isPortFree_after_close=true
candidate_scan: checked_count=3 skipped_occupied=2 picked_expected_free=true
consecutive_range_scan: held_first_two_ports found_offset_in_range=2 expected=2
ALL_ASSERTIONS_PASSED
```

![Node.js 检测端口是否可用与自动选端口：EADDRINUSE、TOCTOU 竞争与 listen(0) 实测 终端实测输出截图](/images/node-check-env-port-available-output.png)

所有输出都是确定性逻辑结论：已占用端口被二次绑定时 `busy_port_second_listen_error_code=EADDRINUSE`；此时调 `isPortFree` 返回 `false`（`isPortFree_on_occupied_port=false`），等占用者 `close()` 完成后再测同一个端口恢复为 `true`（`isPortFree_after_close=true`）。候选扫描测试里前两个候选是真实存活的占位服务器端口、第三个是刚释放的空闲候选，`candidate_scan` 输出 `checked_count=3 skipped_occupied=2`——说明前两个都被准确识别为占用并跳过，第三个被选中。最后连续区间扫描里脚本真实占住了区间起始的 2 个端口，区间查找准确返回偏移量 `found_offset_in_range=2`（即跳过起始 `+0` 和 `+1` 两个被占端口，命中 `+2`）。这些值在任意端口环境下重复运行都成立，因为脚本内部动态找端口并对所有临时服务器做了 `close()` 清理。

## 常见报错与排查对照

写端口检测逻辑时最常见的错误与后果如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 端口明明被占，`isPortFree` 却抛了未捕获异常把进程弄崩 | 只处理了 `EADDRINUSE` 字符串没写 `error` 事件监听，或把 Promise 的 reject 漏了 `.catch` / `try/catch` | 在 `net.Server` 上同时监听 `error` 与 `listening`（用 `once` 防多次触发），未知错误码走 `reject` 或单独分支 |
| 用 `err.message.includes('EADDRINUSE')` 判断占用，部分系统或本地化成中文环境判断失效 | `message` 是给人看的描述字符串，可能含不同格式或本地化；`code` 才是稳定机器可读枚举 | 统一写 `err.code === 'EADDRINUSE'`，脚本也只输出 `err.code` 便于跨平台断言 |
| 预检端口显示空闲，正式 `app.listen(port)` 偶发报 `EADDRINUSE` 启动失败 | 预检函数内部 `close()` 释放了端口到业务 `listen()` 之间，端口被其他进程/线程抢先 bind | 接受 `EADDRINUSE` 回退重试逻辑（比如捕获后递增端口重试 N 次），或者直接 `listen(0)` 一次到位 |
| 服务绑 `0.0.0.0` 对外提供服务，但只拿 `127.0.0.1` 做可用性检查 | 忽略了监听地址绑定范围（Windows 下实测回环绑定与通配绑定甚至可以并存，不代表监听语义等价） | 检测用的 `host` 必须与生产 `listen` 的 `host` 完全一致（生产绑 `0.0.0.0` 就用 `0.0.0.0` 测） |
| 检测完脚本进程不退一直挂着 | 只 `close()` 了一部分测试服务器，或者 `server.close()` 时还有活跃客户端连接未断开 | 测试服务器不设长连接或在 `finally` 里遍历 `close` 所有服务器；必要时对客户端 socket 调 `destroy()` |

## 进阶实战：现场复现 TOCTOU 抢端口竞争、listen(0) 真实收发与双地址重叠绑定

进阶脚本设计三组对抗性测试：第一组真实复现 TOCTOU 竞争——先调 `isPortFree` 确认某端口空闲，随后脚本立刻模拟「第三方进程」抢先在这个端口上起服务器，再让业务代码尝试 `listen` 看结果；第二组直接 `listen(0)` 并让真实 TCP 客户端连上去发送 `ping` 验证收到 `pong`；第三组分别测试 `127.0.0.1` 先占再绑 `0.0.0.0`、以及反过来 `0.0.0.0` 先占再绑 `127.0.0.1` 的双向结果。

```javascript
import net from 'node:net';

function listenServer(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((socket) => {
      socket.on('data', () => socket.end('pong'));
    });
    srv.once('error', reject);
    srv.once('listening', () => resolve(srv));
    srv.listen(port, host);
  });
}
function closeServer(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

async function isPortFree(port, host = '127.0.0.1') {
  let srv = null;
  try {
    const s = net.createServer();
    await new Promise((resolve, reject) => {
      s.once('error', reject);
      s.once('listening', resolve);
      s.listen(port, host);
    });
    srv = s;
    return true;
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') return false;
    throw err;
  } finally {
    if (srv) await closeServer(srv);
  }
}

function tryListenOnce(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (err) => resolve({ ok: false, code: err.code || '' }));
    s.once('listening', () => resolve({ ok: true, srv: s }));
    s.listen(port, host);
  });
}

function pingPong(port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ port, host: '127.0.0.1' }, () => sock.write('ping'));
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      if (buf.includes('pong')) {
        sock.destroy();
        resolve('pong');
      }
    });
    sock.on('error', reject);
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('timeout')); });
  });
}

const held = [];
try {
  // 1. TOCTOU 竞争复现：isPortFree 检测空闲后、业务自己 listen 前端口被别人抢走
  let raceFound = null;
  for (let i = 0; i < 30 && !raceFound; i++) {
    const tmp = await new Promise((res, rej) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => res(s));
      s.on('error', rej);
    });
    const p = tmp.address().port;
    await closeServer(tmp);

    const checkedFree = await isPortFree(p);
    if (!checkedFree) continue;
    // 模拟「检查后到使用前」之间被另一进程/模块占用
    const thief = await listenServer(p);
    held.push(thief);
    const appTry = await tryListenOnce(p);
    if (appTry.ok && appTry.srv) {
      await closeServer(appTry.srv);
    } else {
      raceFound = { checkedFree, appErrorCode: appTry.code };
    }
    await closeServer(thief);
    held.pop();
  }

  // 2. 原子 listen(0)：让操作系统在内核 bind 时直接分配空闲端口，不存在检查后窗口，并能立刻对外服务
  const srv = await listenServer(0);
  held.push(srv);
  const assignedPort = srv.address().port;
  const pong = await pingPong(assignedPort);

  // 3. host 绑定地址差异：127.0.0.1 与 0.0.0.0 同端口双向重叠绑定测试（用 tryListenOnce 正确等待错误后再 resolve）
  const srvLoop = await listenServer(0, '127.0.0.1');
  const loopPort = srvLoop.address().port;
  held.push(srvLoop);
  const wildTryOnLoop = await tryListenOnce(loopPort, '0.0.0.0');
  if (wildTryOnLoop.ok && wildTryOnLoop.srv) await closeServer(wildTryOnLoop.srv);

  const srvWild = await listenServer(0, '0.0.0.0');
  const wildPort = srvWild.address().port;
  held.push(srvWild);
  const loopTryOnWild = await tryListenOnce(wildPort, '127.0.0.1');
  if (loopTryOnWild.ok && loopTryOnWild.srv) await closeServer(loopTryOnWild.srv);

  const ok = raceFound && raceFound.appErrorCode === 'EADDRINUSE' && assignedPort > 0 && pong === 'pong';
  if (!ok) throw new Error('adv port assertions failed');

  console.log(`toctou_race: checked_free=${raceFound.checkedFree} then_other_listener_grabbed_it=true app_listen_error=${raceFound.appErrorCode}`);
  console.log(`atomic_listen_0: assigned_port_gt_0=${assignedPort > 0} real_tcp_client_got=${pong} (无 TOCTOU 窗口)`);
  console.log(`bind_address_overlap_test: loopback_held_then_0.0.0.0_result=${wildTryOnLoop.ok ? 'bound' : wildTryOnLoop.code} ; 0.0.0.0_held_then_loopback_result=${loopTryOnWild.ok ? 'bound' : loopTryOnWild.code}`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  for (const s of held) {
    if (s.listening) await closeServer(s);
  }
}
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
toctou_race: checked_free=true then_other_listener_grabbed_it=true app_listen_error=EADDRINUSE
atomic_listen_0: assigned_port_gt_0=true real_tcp_client_got=pong (无 TOCTOU 窗口)
bind_address_overlap_test: loopback_held_then_0.0.0.0_result=bound ; 0.0.0.0_held_then_loopback_result=bound
ALL_ASSERTIONS_PASSED
```

第一组结果干脆利落：`toctou_race: checked_free=true then_other_listener_grabbed_it=true app_listen_error=EADDRINUSE`。`isPortFree` 明明返回了 `true`（那一刻确实没人占用），但「检查—释放—业务再绑」的模式给第三方留了可乘之机，业务 `listen` 直接撞上 `EADDRINUSE`——在机器负载高、多个测试进程同时启动或 CI 并发跑几十个 job 时，这种竞态从「偶发」会变成「频发」。解决办法就是把「分配 + 占用」合并成一次原子内核调用：第二组 `listen(0)` 由操作系统分配端口，输出 `assigned_port_gt_0=true`，而且不是光 bind 成功就完事——脚本真的建了一个 TCP 客户端连过去发 `ping`，收到了服务器回写的 `pong`（`real_tcp_client_got=pong`），证明端到端服务链路正常且没有任何中间抢端口窗口。第三组结果刷新了很多跨平台开发者的认知：`bind_address_overlap_test` 显示先占 `127.0.0.1` 再绑 `0.0.0.0` 结果是 `bound`，反过来先占 `0.0.0.0` 再绑 `127.0.0.1` 结果也是 `bound`——在本机 Windows + Node v26.13.1 下两个监听地址可以**同时绑定同一端口并存**！这意味着在 Windows 上「我用 `127.0.0.1` 绑了一下同端口测试通过」根本不能证明 `0.0.0.0` 服务没有监听语义冲突：如果已有服务绑了 `0.0.0.0` 想接所有流量，另一个程序又绑了更具体的 `127.0.0.1`，本机回环连接很可能被更具体的监听者接走（这叫更具体匹配路由语义）。

## 注意事项与适用边界

- `0.0.0.0` 与 `127.0.0.1` 重叠绑定的结果与操作系统 TCP/IP 栈有关（Windows 与 Linux 默认套接字选项/独占语义不同）：本文实测值仅代表本机 Windows 11 + Node v26.13.1，跨平台部署前务必在目标 OS 上运行本文脚本实测
- `isPortFree` 默认只捕获 `EADDRINUSE` 返回 `false`；Linux 下非 root 绑 1024 以下特权端口可能遇到 `EACCES`（权限不足），绑本机不存在的网卡 IP 会遇 `EADDRNOTAVAIL`（地址不存在）——把这些错误也返回 `true` 会掩盖配置错误，本文选择 `reject` 上抛是正确的
- CI 并行跑测试时最推荐 `listen(0)` 起服务后从 `server.address().port` 读出真实端口号传给测试客户端，彻底废弃「固定端口 3000/8080 + 先查后绑」模式
- 如果产品要求「必须监听某个固定配置端口，被占就报错退出」，那根本不需要预检函数——直接启动正式服务并在 `server.once('error')` 里判断 `EADDRINUSE` 打印友好提示后退出进程（`process.exit(1)`）最简单可靠

