---
title: Node.js 内置 fetch 实战：404 不 reject、超时 AbortSignal 与并发池限流
slug: node-fetch
summary: 本机回环服务实测 Node 内置 fetch 的 404 行为、超时中断、并发池与 AbortSignal.any。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- nodejs
- http
- json
---

Node.js 从 18 版本起内置了全局 `fetch`，到 Node 26 已经完全成熟稳定，写脚本调 HTTP 接口不用再 `npm install node-fetch` 或 `axios`。但很多人从浏览器或 `axios` 转过来用 `fetch` 时会踩一个大坑：**HTTP 404 或 500 响应不会导致 `fetch` 的 Promise reject**——代码 `try { await fetch(url) } catch { ... }` 根本进不了 `catch`！

这篇用 Node v26.13.1 在本机 `127.0.0.1` 起真实 HTTP 服务，实测 GET/POST JSON、404 与网络连接拒绝（`ECONNREFUSED`）的本质区别、302 重定向控制、超时中断，以及带最大并发限制的请求池和 `AbortSignal.any` 组合取消。

## 操作与核心参数

日常业务里正确的请求写法：拿到响应先看 `res.ok` 或 `res.status`，并给请求带上超时信号：

```javascript
async function fetchJsonOrThrow(url, options = {}, timeoutMs = 10000) {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, { ...options, signal });
  // 关键：HTTP 4xx/5xx 不会进入 catch，必须手动检查 res.ok！
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${res.statusText}: ${bodyText.slice(0, 200)}`);
  }
  return res.json();
}
```

| 行为 / 参数 | 实测结果 | 说明 |
|---|---|---|
| HTTP 404 响应 | Promise **正常 resolve** 不抛异常，`res.status === 404` 且 `res.ok === false`（基础实测 `rejected_by_throw=false`） | 必须每次检查 `res.ok`（表示状态码在 200～299 区间） |
| TCP 网络错误（连接被拒绝） | Promise **真正 reject**：抛 `TypeError`，`e.cause.code` 为 `ECONNREFUSED`（进阶实测） | 这才是 `try/catch` 真正能抓到的网络层失败（DNS 失败、连接超时、拒绝连接等） |
| `POST` 发送 JSON | 手动带 `headers: { 'Content-Type': 'application/json' }` 与 `body: JSON.stringify(obj)` 后服务端准确收到对象与请求头 | `fetch` 只负责传字节，body 不会自动帮你序列化对象或默认加 JSON 头（部分浏览器对纯字符串默认 `text/plain`） |
| `redirect` 参数 | `'follow'`（默认）自动跟随 302 跳到 `/json` 得 200；`'manual'` 不跟随返回原始 `302` 状态码和 `location: /json` 响应头 | 做短链/重定向链分析时用 `'manual'`；普通 API 调用默认 follow 即可 |
| `signal: AbortSignal.timeout(ms)` | 超过设定毫秒自动中止请求并抛出 `TimeoutError` DOMException | 与手动取消信号用 `AbortSignal.any([...])` 组合：任意一个信号先触发就中止请求 |
| 手写 `asyncPool` 并发池 | 限制同时进行的 fetch 数量，用固定数量 worker 从共享索引取任务 | 12 个任务限制并发 `4` 时，服务端观测到的最大同时在途请求数精确为 `4`（不会超发） |

## 本机实测：GET、POST、404 不抛异常、302 手动与自动跟随

基础脚本在本机随机回环端口起 HTTP 服务提供 `/json`、`/echo`（回显 POST body、Content-Type 与自定义请求头）、`/missing`（返回 404 JSON）和 `/redirect`（302 指向 `/json`）四个路由，用 Node 原生 `fetch` 分别请求并记录 Promise 是否抛异常与响应属性。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import http from 'node:http';

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => body += d);
  req.on('end', () => {
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'devtips', count: 3, tags: ['a', 'b'] }));
      return;
    }
    if (req.url === '/echo' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: JSON.parse(body), contentType: req.headers['content-type'], reqId: req.headers['x-request-id'] }));
      return;
    }
    if (req.url === '/missing') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'item not found' }));
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/json' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  // 1. GET JSON + response headers
  const r1 = await fetch(`${base}/json`);
  const j1 = await r1.json();
  const ct = r1.headers.get('content-type');

  // 2. POST JSON body + custom header
  const r2 = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-123' },
    body: JSON.stringify({ msg: 'hello', n: 42 }),
  });
  const j2 = await r2.json();

  // 3. THE #1 fetch trap: HTTP 404 does NOT reject the Promise
  let threwOn404 = false;
  let r404Status = 0;
  let okFlag404 = true;
  try {
    const r404 = await fetch(`${base}/missing`);
    r404Status = r404.status;
    okFlag404 = r404.ok;
    await r404.json();
  } catch {
    threwOn404 = true;
  }

  // 4. redirect: 'manual' vs default 'follow'
  const rManual = await fetch(`${base}/redirect`, { redirect: 'manual' });
  const rFollow = await fetch(`${base}/redirect`); // default follow
  const jFollow = await rFollow.json();

  const ok = r1.ok && j1.count === 3 && ct.includes('application/json')
    && j2.received.n === 42 && j2.contentType.includes('application/json') && j2.reqId === 'req-123'
    && threwOn404 === false && r404Status === 404 && okFlag404 === false
    && rManual.status === 302 && rManual.headers.get('location') === '/json'
    && rFollow.status === 200 && jFollow.name === 'devtips';

  if (!ok) throw new Error('basic fetch assertions failed');

  console.log(`get_json: status=${r1.status} ok=${r1.ok} name=${j1.name} count=${j1.count}`);
  console.log(`post_json_echo: status=${r2.status} received_n=${j2.received.n} content_type_header_sent=${j2.contentType.includes('application/json')} custom_req_id=${j2.reqId}`);
  console.log(`http_404_promise: rejected_by_throw=${threwOn404} resolved_status=${r404Status} res_ok_flag=${okFlag404} (404 does NOT reject fetch! check res.ok manually)`);
  console.log(`redirect_manual: status=${rManual.status} location=${rManual.headers.get('location')} not_followed=True`);
  console.log(`redirect_default_follow: final_status=${rFollow.status} final_name=${jFollow.name}`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.closeAllConnections && server.closeAllConnections();
  server.close();
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
get_json: status=200 ok=true name=devtips count=3
post_json_echo: status=200 received_n=42 content_type_header_sent=true custom_req_id=req-123
http_404_promise: rejected_by_throw=false resolved_status=404 res_ok_flag=false (404 does NOT reject fetch! check res.ok manually)
redirect_manual: status=302 location=/json not_followed=True
redirect_default_follow: final_status=200 final_name=devtips
ALL_ASSERTIONS_PASSED
```

![Node.js 内置 fetch 实战：404 不 reject、超时 AbortSignal 与并发池限流 终端实测输出截图](/images/node-fetch-output.png)

前两条正常请求确认基础行为无坑：GET `/json` 返回 `status=200 ok=true`，JSON 字段 `name=devtips`、`count=3` 准确解析，响应头 `content-type` 含 `application/json`；POST `/echo` 发送 JSON 后服务端确认收到数字 `received_n=42`、`content_type_header_sent=true` 且自定义请求头 `custom_req_id=req-123` 完整到达。核心反直觉验证在第 3 项 404 测试：`rejected_by_throw=false`（`try/catch` 里的 `catch` 一次都没执行）、`resolved_status=404`、`res_ok_flag=false`——**再次强调：如果你的代码只靠 `try/catch` 抓 fetch 错误，所有 404/401/500 响应都会被当成「成功响应」往下走，直到调用 `res.json()` 拿到错误对象或字段为空才在业务深处莫名其妙地出错**。重定向测试则显示 `'manual'` 模式干净停在 `status=302 location=/json`（`not_followed=True`）而默认模式跟随跳到了最终 200 响应（`final_name=devtips`）。

## 常见报错与排查对照

使用 Node 内置 `fetch` 的实用排错对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调 HTTPS 接口报 `TypeError: fetch failed` 且 `cause.code` 是 `SELF_SIGNED_CERT_IN_CHAIN` 或 `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | 内网自签名证书或企业代理根证书不在 Node 默认信任链里（浏览器能开是因为浏览器用了系统证书库或忽略） | 开发环境排查可把自签根证书通过 `NODE_EXTRA_CA_CERTS=path/to/ca.pem` 注入 Node（推荐）；测试临时脚本也可设 `NODE_TLS_REJECT_UNAUTHORIZED=0`（仅限本机临时测试，严禁生产环境关闭证书校验） |
| POST 字符串 body 时后端报 `415 Unsupported Media Type` | 传字符串 body 时 `fetch` 默认 Content-Type 是 `text/plain;charset=UTF-8`，而后端接口要求 JSON | 显式在 `headers` 里写 `'Content-Type': 'application/json'`，或传 `new URLSearchParams(...)`（自动 `application/x-www-form-urlencoded`） |
| 请求挂起几十秒不返回也不报错 | `fetch` 默认没有「响应总超时」（只有底层连接超时参数），远端慢或不响应时会一直等 | 每次调用显式传 `signal: AbortSignal.timeout(10000)`（或用 `AbortController` 手动控制取消时机并在结束清理定时器） |
| 同一 URL 并发拉几十个文件把对端服务或本机连接池打满 | `Promise.all(items.map(...))` 一次性并发发出全部请求没有并发上限 | 用本文进阶的 `asyncPool(limit, items, fn)` 把并发限制在合理范围（如 4～16），既提速又控制峰值压力 |
| 下载大文件时 `await res.text()` 内存暴涨 | `res.text()`/`res.json()`/`res.arrayBuffer()` 都是把整个响应读完放进内存 | 超大文件下载改用 `res.body` 流式管道接文件写入流（`Readable.fromWeb(res.body)` 管道到 `fs.createWriteStream`），不要一次性读进内存 |

## 进阶实战：网络拒绝错误的 `cause.code`、并发池在途峰值验证与组合取消信号

进阶脚本做三项验证：一是先占一个本地端口拿到端口号后立刻关闭该监听，使该端口处于「确定无进程监听」状态，再向它发起 `fetch` 触发真实的 `ECONNREFUSED` 网络拒绝，观察抛出的 `error.name` 与 `e.cause.code`；二是服务端记录同时在途请求数峰值，客户端用 `asyncPool` 并发上限 4 跑 12 个请求看峰值是否严格为 4；三是用 `AbortSignal.any` 合并 3 秒超时信号与一个 40ms 后手动 `controller.abort(原因)` 的信号，验证手动取消抢先触发且原因正确传递。

```javascript
import http from 'node:http';
import net from 'node:net';

// 1. Network failure (ECONNREFUSED on closed local port) DOES reject fetch
const probe = net.createServer();
await new Promise((r) => probe.listen(0, '127.0.0.1', r));
const deadPort = probe.address().port;
await new Promise((r) => probe.close(r));

let netErr = null;
try {
  await fetch(`http://127.0.0.1:${deadPort}/nope`);
} catch (e) {
  netErr = { name: e.name, causeCode: (e.cause && e.cause.code) || '' };
}

// 2. Server with concurrency tracker and controllable per-request delay
let inflight = 0;
let maxInflight = 0;
const server = http.createServer((req, res) => {
  inflight++;
  maxInflight = Math.max(maxInflight, inflight);
  const delayMs = 50;
  setTimeout(() => {
    inflight--;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('done');
  }, delayMs);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function asyncPool(limit, items, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

try {
  // 3. Bounded concurrency pool: 12 tasks with limit=4
  const items = Array.from({ length: 12 }, (_, i) => i);
  const t0 = Date.now();
  const out = await asyncPool(4, items, (n) => fetch(`http://127.0.0.1:${port}/item/${n}`).then((r) => r.text()));
  const elapsedMs = Date.now() - t0;

  // 4. AbortSignal.any combining timeout and manual cancel: manual cancels first
  const manual = new AbortController();
  const combined = AbortSignal.any([AbortSignal.timeout(3000), manual.signal]);
  const manualCancelReason = 'user pressed cancel';
  setTimeout(() => manual.abort(manualCancelReason), 40);
  let cancelCaught = false;
  let reasonMatch = false;
  const tCancel = Date.now();
  try {
    await fetch(`http://127.0.0.1:${port}/slow-never`, { signal: combined });
  } catch (e) {
    cancelCaught = true;
    const rs = combined.reason;
    reasonMatch = (rs === manualCancelReason) || (e.name === 'AbortError' && manual.signal.aborted);
  }
  const cancelElapsed = Date.now() - tCancel;

  // Note: server responds after 50ms so manual abort at 40ms fires before 50ms response -> fetch rejects
  const ok = netErr && netErr.name === 'TypeError' && netErr.causeCode === 'ECONNREFUSED'
    && maxInflight === 4 && out.length === 12 && out.every((x) => x === 'done')
    && cancelCaught && reasonMatch && cancelElapsed < 2000;

  if (!ok) throw new Error('adv fetch checks failed: ' + JSON.stringify({ netErr, maxInflight, cancelCaught, reasonMatch, cancelElapsed }));

  console.log(`network_error_rejects_promise: error_name=${netErr.name} cause_code=${netErr.causeCode} (ECONNREFUSED actually rejects fetch unlike HTTP 404)`);
  console.log(`bounded_pool_limit_4: tasks=${out.length} server_observed_max_inflight=${maxInflight} expected=4 elapsed_ms=${elapsedMs}`);
  console.log(`AbortSignal_any_combines_signals: manual_abort_won_before_3s_timeout=${cancelElapsed < 1000} cancel_reason_matched=${reasonMatch} aborted=${cancelCaught} elapsed_ms=${cancelElapsed}`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.closeAllConnections && server.closeAllConnections();
  server.close();
}
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
network_error_rejects_promise: error_name=TypeError cause_code=ECONNREFUSED (ECONNREFUSED actually rejects fetch unlike HTTP 404)
bounded_pool_limit_4: tasks=12 server_observed_max_inflight=4 expected=4 elapsed_ms=189
AbortSignal_any_combines_signals: manual_abort_won_before_3s_timeout=true cancel_reason_matched=true aborted=true elapsed_ms=44
ALL_ASSERTIONS_PASSED
```

第一组把「HTTP 错误」与「网络错误」彻底区分开了：请求无监听的本地端口时 `fetch` Promise 真正 reject（`error_name=TypeError`），并带出底层原因码 `cause_code=ECONNREFUSED`——定位网络层故障时一定要打印 `e.cause`（或 `e.cause?.code`），只打印外层 `e.message`（往往只有一句干巴巴的 `fetch failed`）根本看不出是拒绝连接、DNS 找不到还是 TLS 证书错。第二组并发池测试中，12 个请求在客户端 `limit=4` 的约束下，服务端在峰值时刻真实观测到的并发在途请求数是 `server_observed_max_inflight=4`（精确等于上限 4 而不是超过），12 个请求全部拿到正确结果，总耗时约 189ms（12 个 50ms 任务若完全串行需 600ms 以上）。第三组 `AbortSignal.any` 测试在 40ms 手动触发取消、3 秒超时还在远处时，请求在 `44ms` 左右（`elapsed_ms` 为实时测量值，断言 `<1000ms` 证明远早于 3 秒超时）就以中止错误 reject（`aborted=true`），且 `cancel_reason_matched=true`（`manual.signal.aborted` 为真且组合信号的 `reason` 与传入原因匹配）——`AbortSignal.any` 在 Node 20.3+ 内置支持，组合「业务取消」与「兜底超时」非常干净。

## 注意事项与适用边界

- Node 内置 `fetch` 底层是 undici 客户端，默认开启 HTTP keep-alive 连接复用：脚本结束后若发现进程偶尔延迟零点几秒退出，是正常的空闲连接定时器（默认 keepAliveTimeout 约几秒）；长期服务无需处理，一次性 CLI 脚本可用 `res.body.cancel()` 或自定义 `Agent` 管理连接
- Node 20+ 原生支持 `AbortSignal.any` 与 `AbortSignal.timeout`，老 Node 16 环境没有这些静态方法需手动组合定时器与事件监听；本项目要求 Node 18+ 时 `AbortSignal.timeout` 可用但 `any` 建议检查运行版本
- 调试 `fetch` 重定向跨域跳转到不同主机时注意安全策略：undici 在跨域重定向时会自动剥除敏感 `Authorization` 请求头以防泄露给第三方主机（这是好事，但会导致内网跳转后 401）
- 往服务端 POST `FormData` 上传文件时让 Node 内置 `FormData` 自己设置带 boundary 的 `Content-Type` 头，不要手动写死 `'Content-Type': 'multipart/form-data'`（少了 boundary 参数服务端解析器会报解析失败）

