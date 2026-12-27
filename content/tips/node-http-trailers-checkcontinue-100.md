---
title: Node http trailers 与 100 协商接管实测
slug: node-http-trailers-checkcontinue-100
summary: 尾帧键小写不进 headers，接管 checkContinue 不触发 request，发正文先等 100。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-10'
publishedAt: '2026-09-10'
tags:
- nodejs
- http
- trailers
- expect-continue
---

在 Node.js 内置 http 模块里实现响应尾帧 trailers 或处理 Expect 100-continue 上传协商时，最容易误判的是字段归属和事件触发边界。

尾帧字段读哪里是第一大误区。addTrailers 写入的键值不会合并进 res.headers，而是单独放在 res.trailers 且键名小写；res.headers 里只有保留原始大小写的 trailer 声明头。响应回调刚触发时 res.trailers 是键数为零的对象，值要等 end 才齐；而且多次 addTrailers 是后一次覆盖前一次而非合并。

100 协商最大的事实是事件接管。只要服务端注册 checkContinue 监听器，Node 就不再自动回 100，也不会再触发 request 事件——即使在监听器里调用 writeContinue 也一样。读请求体和写响应都必须在此回调里亲自完成。客户端则用 flushHeaders 先发头不关流，到 continue 事件里再写正文结束流，被拒分支直接收最终响应。

文中实验都在本机回环端口 0 自起自灭，不连外网也不打印随机端口。基础脚本覆盖尾帧归属与接受拒绝两条协商分支，进阶脚本验证 rawTrailers 平铺数组、覆盖行为、默认自动 100、非 100 期望头的 checkExpectation 和 413 拒收，并给出防挂死收尾结构。

## 操作与核心参数

下面代码在同一个只监听 127.0.0.1 端口 0 的 http 服务端上同时挂载 request 与 checkContinue 两个监听器：普通 GET 请求走 request 分支返回 chunked 响应和尾帧，带 Expect 请求头的 POST 请求进入 checkContinue 分支按路径决定接受或拒绝。

输出共五行，全部是不含随机端口号的固定结果：前两行展示客户端读到的尾帧对象早期键数、结束后的小写键列表、校验和值与保留原大小写的 Trailer 声明头；第三行展示 /yes 返回 201 与长度结果且 continue 和 information 两个事件都触发；第四行展示 /no 直接返回 417 且不触发 continue；最后一行对比服务端 request 与 checkContinue 两个监听器各自实际收到的路径列表，直观证明被 checkContinue 接管的路径没有进入 request。

```javascript
import http from 'node:http';
async function withDeadline(promise, ms = 3000) {
  let t;
  try { return await Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('TIMEOUT')), ms); })]); } finally { clearTimeout(t); }
}
async function closeServer(srv) {
  let t;
  const raceP = Promise.race([new Promise((r) => { try { srv.close(() => r()); } catch { r(); } }), new Promise((r) => { t = setTimeout(r, 1000); })]);
  try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch {}
  try { await raceP; } finally { clearTimeout(t); }
}
function doReq(port, path, method, headers, body) {
  return new Promise((resolve, reject) => {
    let gotCont = false, gotInfo100 = false, settled = false;
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: { ...headers, Connection: 'close' } }, (res) => {
      const early = Object.keys(res.trailers).length; let b = '';
      res.on('data', (d) => { b += d.toString(); });
      res.on('end', () => { if (!settled) { settled = true; resolve({ status: res.statusCode, body: b, gotCont, gotInfo100, early, keys: Object.keys(res.trailers).sort().join(','), hdr: res.headers['trailer'] || '', sum: res.trailers['x-checksum'] || '' }); } });
    });
    req.on('continue', () => { gotCont = true; req.end(body); });
    req.on('information', (i) => { if (i.statusCode === 100) gotInfo100 = true; });
    req.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
    if (method === 'GET') req.end(); else req.flushHeaders();
  });
}
async function main() {
  const reqPaths = [], ccPaths = []; const srv = http.createServer();
  srv.on('request', (req, res) => { reqPaths.push(req.url); req.resume();
    res.writeHead(200, { 'Transfer-Encoding': 'chunked', 'Trailer': 'X-Checksum, X-Extra', 'Connection': 'close' });
    res.write('hello '); res.write('chunked'); res.addTrailers({ 'X-Checksum': 'abc123', 'X-Extra': 'tail-val' }); res.end();
  });
  srv.on('checkContinue', (req, res) => { ccPaths.push(req.url); req.on('error', () => {});
    if (req.url === '/yes') { res.writeContinue(); let n = 0;
      req.on('data', (d) => { n += d.length; });
      req.on('end', () => { res.writeHead(201, { 'Connection': 'close' }); res.end('len=' + n); });
    } else { res.writeHead(417, { 'Connection': 'close' }); res.end('rejected'); }
  });
  await withDeadline(new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', res); }));
  const port = srv.address().port;
  try {
    const t = await withDeadline(doReq(port, '/trailers', 'GET', {}, ''));
    console.log(`trailers status=${t.status} body=${t.body} early=${t.early} keys=${t.keys}`);
    console.log(`trailer detail sum=${t.sum} hdr=${t.hdr}`);
    const h1 = { Expect: '100-continue', 'Content-Length': '4' }, y = await withDeadline(doReq(port, '/yes', 'POST', h1, 'DATA')), n = await withDeadline(doReq(port, '/no', 'POST', h1, 'DATA'));
    console.log(`yes status=${y.status} body=${y.body} cont=${y.gotCont} info100=${y.gotInfo100}`);
    console.log(`no status=${n.status} body=${n.body} cont=${n.gotCont}`);
    console.log('server request urls=' + JSON.stringify(reqPaths) + ' checkContinue urls=' + JSON.stringify(ccPaths));
  } finally { await closeServer(srv); }
}
main().catch((e) => { process.stderr.write(String(e && e.message || e) + '\n'); process.exitCode = 1; });
```

| Node v26 实测行为与边界 | 作用与触发时机 | Node v26 实测行为与边界 |
|---|---|---|
| res.addTrailers(obj) 服务端方法 | 在 chunked 响应结束帧写出指定 trailer 键值对 | 需在 end 之前调用且响应使用 chunked 编码；多次调用是整体覆盖而不是合并字典 |
| `res.trailers` 客户端尾帧属性对象 | 保存响应流结束后收到的全部 trailer 键值对 | 响应回调刚触发时是空对象键数为零；结束后键名小写，不合并进普通响应头对象 |
| res.rawTrailers 客户端数组 | 按收到先后顺序平铺保存尾帧的名字和值字符串元素 | 元素个数是尾帧数的两倍，键名保留服务端发送时的原始大小写与交替顺序 |
| 响应头里的 Trailer 尾帧声明字段 | 提前告知客户端本响应会携带哪些尾部字段名 | 客户端读到的声明头字符串保留声明时大小写，但不能保证每次调用尾帧都真的发出 |
| 服务端 checkContinue 事件 | 客户端带 100-continue 期望头时触发的接管入口 | 一旦注册该监听器就不再自动发 100，且不再触发 request 事件，即使调了写继续方法 |
| 服务端 writeContinue 方法 | 在自定义协商逻辑里主动向客户端发送 100 响应 | 只发送 100 临时响应本身，不会替你启动业务处理也不会把请求转交给 request 监听器 |
| 客户端 `flushHeaders` 方法调用 | 立即把请求头发出但不关闭请求可写流结束状态 | 调用后请求头已发出标志为真而可写结束标志仍为假，正好用于等待服务端确认再发正文 |
| 客户端 continue 与 information 事件 | 分别响应 100 继续许可和通用 1xx 信息响应通知 | 收到 100 时两个事件都会各触发一次，只在其中一个里写请求正文避免重复发送 |

## 大文件上传前用 100 协商拦截非法请求

设想你实现一个接收文件上传的内部接口，客户端在上传几十 MB 正文前先发 Expect 100-continue 请求头，希望服务端先根据鉴权令牌、路径策略或声明大小决定收不收，再决定要不要把昂贵的请求体推上来。如果服务端不注册任何监听器，Node 默认行为是自动回 100 Continue 并直接进入普通 request 流程：客户端收到许可把整份大 body 发过来，业务 handler 读完才检查鉴权失败返回 401，带宽和时间都已经花掉了。要实现真正的「先验票再收货」，服务端必须显式监听 checkContinue，并且立刻转变心智：从这个监听器触发开始，普通 request 监听器对这条请求就失效了，不能再写「在 checkContinue 里判断并 writeContinue，然后让 request 处理业务」。

正确接管方式是在 checkContinue 回调里按请求路径或请求头直接分流。决定接受的 /yes 分支调用 res.writeContinue 发出 100，随后立刻在当前 req 流上挂 data 累加字节数和 end 事件，收齐后在 end 回调里用 writeHead 写状态码与 Connection 关闭头再 end 固定响应文本；这里故意不在响应里手写 Content-Length 数字，让 Node 自己处理长度或分块，避免字符串字节数算错导致客户端收不够字节一直挂起。决定拒绝的分支根本不调用 writeContinue，直接返回 417 或 413 等最终错误状态和固定原因文本；实测两条拒绝路径下客户端收到的都是普通 response 响应，gotCont 为假且没有任何 100 的 information 事件，服务端读到的请求体字节数为零。同时因为请求没有进入 request 监听，拒绝分支自己也不需要再去转发给统一业务路由，所有该路径的收尾都在这里闭合。

客户端写上传器时的关键是「只 flush 头、不提前结束流、只在一个回调里写正文」。创建请求时带 Expect 为 100-continue、Connection 为 close 以及正确的请求 Content-Length 头（这是告诉服务端将要发多少字节所必需的请求头，和服务端响应里不必手写 Content-Length 是两回事），请求对象上先挂 continue、information、response 和 error 监听，然后调用 flushHeaders 而不是 end。实测调用完 flushHeaders 后请求头已发送标志立即为真，可写流结束标志依然为假，说明请求头已经出门而请求体流还开着。服务端同意后客户端收到 continue 事件，在这个回调里用 req.end 一次性写入正文并正常结束请求流；同一时刻 Node v26 还会触发一个 information 事件且状态码为 100，因此如果你同时监听了 continue 和 information 并在两边都写正文，就会把 body 发两次或第二次写入已结束流。本篇示例只在 continue 里写正文，information 只用来记录观察到 100 的标志位，两者互不干扰。生产化封装还要把错误和连接生命周期兜住，否则一次 socket 异常就可能让 Promise 悬挂到进程超时。客户端必须设置 agent 为 false 并显式带 Connection close 请求头，避免全局 keep-alive 代理池留下空闲连接拖住进程退出；每个请求对象都挂 error 监听，并用一个 settled 布尔闭包确保 response 读完与 error 触发两条路径谁先到达谁结算 Promise、后到的直接忽略，不让 reject 变成未处理拒绝。所有等待 Promise 再套一层带超时的 Promise.race 封装，定时器句柄在 finally 里 clearTimeout；每个测试块或请求块结束在 finally 中销毁未关闭的客户端请求引用并调用请求 destroy。关闭服务端时不要裸等 close 回调——同时调用 closeAllConnections 主动断开残余套接字，并给 close 回调 Promise 竞速一个短超时兜底且同样清理定时器。按这套结构写完，本篇每个脚本在本机都在一百多毫秒内干净跑完，退出码为零、stderr 为空、输出逐字节稳定，也不会留下挂起的 socket 或定时器。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';

async function withDeadline(promise, ms = 3500) {
  let t;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error('TIMEOUT')), ms); }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

async function closeServer(srv) {
  let t;
  const raceP = Promise.race([
    new Promise((res) => { try { srv.close(() => res()); } catch { res(); } }),
    new Promise((res) => { t = setTimeout(res, 1000); }),
  ]);
  try {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    else if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
  } catch {}
  try { await raceP; } finally { clearTimeout(t); }
}

function listenLocal(srv) {
  return withDeadline(new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  }));
}

function expectOnceTracked(port, path, bodyText, lenStr, reqs) {
  return new Promise((resolve) => {
    let gotCont = false, gotInfo100 = false, settled = false;
    let contCount = 0, info100Count = 0;
    let writableEndedAfterFlush = null, headersSentAfterFlush = null;
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST', agent: false,
      headers: { Expect: '100-continue', 'Content-Length': lenStr, Connection: 'close' },
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d.toString(); });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          kind: 'response', status: res.statusCode, body: b, gotCont, gotInfo100,
          contCount, info100Count, writableEndedAfterFlush, headersSentAfterFlush,
        });
      });
    });
    reqs.push(req);
    req.on('continue', () => { contCount += 1; gotCont = true; req.end(bodyText); });
    req.on('information', (info) => { if (info.statusCode === 100) { gotInfo100 = true; info100Count += 1; } });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'err', code: e.code || 'E', status: 0, body: '', gotCont, gotInfo100, contCount, info100Count, writableEndedAfterFlush, headersSentAfterFlush });
    });
    req.flushHeaders();
    writableEndedAfterFlush = req.writableEnded;
    headersSentAfterFlush = req.headersSent;
  });
}

async function buildTrailersFixture() {
  const srv = http.createServer((req, res) => {
    req.on('error', () => {});
    res.writeHead(200, { 'Transfer-Encoding': 'chunked', 'Trailer': 'X-Checksum, X-Extra', 'Connection': 'close' });
    res.write('hello ');
    res.write('chunked');
    res.addTrailers({ 'X-Checksum': 'abc123', 'X-Extra': 'tail-val' });
    res.end();
  });
  const reqs = [];
  try {
    await listenLocal(srv);
    const port = srv.address().port;
    return await withDeadline(new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', agent: false, headers: { Connection: 'close' } }, (res) => {
        const earlyCount = Object.keys(res.trailers).length;
        const trailersObjEarly = typeof res.trailers === 'object' && res.trailers !== null;
        let b = '';
        res.on('data', (d) => { b += d.toString(); });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: b,
            earlyCount,
            trailersObjEarly,
            trailerKeys: Object.keys(res.trailers).sort(),
            checksum: res.trailers['x-checksum'],
            extra: res.trailers['x-extra'],
            trailerHdr: res.headers['trailer'],
            checksumHdrAbsent: res.headers['x-checksum'] === undefined,
            extraHdrAbsent: res.headers['x-extra'] === undefined,
          });
        });
      });
      reqs.push(req);
      req.on('error', (e) => reject(e));
      req.end();
    }));
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv);
  }
}

async function buildContEvSnapshot() {
  const ev = [];
  let requestFired = false;
  let noBodyBytes = 0;
  const srv = http.createServer();
  srv.on('request', (req, res) => {
    requestFired = true;
    req.on('error', () => {});
    req.resume();
    if (!res.writableEnded) { res.writeHead(200, { 'Connection': 'close' }); res.end('req-handler'); }
  });
  srv.on('checkContinue', (req, res) => {
    req.on('error', () => {});
    ev.push('checkContinue:' + req.url);
    if (req.url === '/yes') {
      res.writeContinue();
      let n = 0;
      req.on('data', (d) => { n += d.length; });
      req.on('end', () => {
        ev.push('bodyEnd:' + n);
        if (!res.writableEnded) { res.writeHead(201, { 'Connection': 'close' }); res.end('len=' + n); }
      });
    } else {
      req.on('data', (d) => { noBodyBytes += d.length; });
      res.writeHead(417, { 'Connection': 'close' });
      res.end('rejected');
    }
  });
  const reqs = [];
  try {
    await listenLocal(srv);
    const port = srv.address().port;
    const yes = await withDeadline(expectOnceTracked(port, '/yes', 'DATA', '4', reqs));
    const evAfterYes = ev.slice();
    ev.length = 0;
    const no = await withDeadline(expectOnceTracked(port, '/no', 'DATA', '4', reqs));
    const evAfterNo = ev.slice();
    return { yes, no, evAfterYes, evAfterNo, requestFired, noBodyBytes };
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv);
  }
}

async function main() {
  const t = await buildTrailersFixture();
  const c = await buildContEvSnapshot();

  const checks = [
    ['trailer_status_body_and_early_obj', () =>
      t.status === 200 && t.body === 'hello chunked' && t.body.length === 13 && t.earlyCount === 0 && t.trailersObjEarly === true],
    ['trailer_keys_lowercase_sorted', () =>
      JSON.stringify(t.trailerKeys) === JSON.stringify(['x-checksum', 'x-extra'])],
    ['trailer_values_match', () =>
      t.checksum === 'abc123' && t.extra === 'tail-val'],
    ['trailer_decl_header_keeps_case', () =>
      t.trailerHdr === 'X-Checksum, X-Extra'],
    ['trailers_not_merged_into_headers', () =>
      t.checksumHdrAbsent === true && t.extraHdrAbsent === true],
    ['yes_status_and_len_body', () =>
      c.yes.kind === 'response' && c.yes.status === 201 && c.yes.body === 'len=4'],
    ['yes_cont_and_info100_events_once', () =>
      c.yes.gotCont === true && c.yes.gotInfo100 === true && c.yes.contCount === 1 && c.yes.info100Count === 1],
    ['flush_headers_sends_without_ending', () =>
      c.yes.writableEndedAfterFlush === false && c.yes.headersSentAfterFlush === true && c.no.writableEndedAfterFlush === false],
    ['checkcontinue_suppresses_request_event', () =>
      c.requestFired === false && JSON.stringify(c.evAfterYes) === JSON.stringify(['checkContinue:/yes', 'bodyEnd:4'])],
    ['no_417_rejected_no_body_no_cont', () =>
      c.no.kind === 'response' && c.no.status === 417 && c.no.body === 'rejected' && c.no.gotCont === false &&
      c.no.gotInfo100 === false && c.noBodyBytes === 0 && JSON.stringify(c.evAfterNo) === JSON.stringify(['checkContinue:/no'])],
  ];

  const results = checks.map(([k, fn]) => {
    let ok = false;
    try { ok = fn() === true; } catch { ok = false; }
    return [k, ok];
  });
  if (results.length !== 10 || !results.every(([, v]) => v === true)) {
    process.stderr.write('failed: ' + results.filter(([, v]) => !v).map(([k]) => k).join(',') + '\n');
    process.exitCode = 1;
    return;
  }
  for (const [k] of results) console.log(`${k}=true`);
}

main().catch((e) => {
  process.stderr.write('fatal: ' + String(e && (e.stack || e.message || e)) + '\n');
  process.exitCode = 1;
});
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
trailer_status_body_and_early_obj=true
trailer_keys_lowercase_sorted=true
trailer_values_match=true
trailer_decl_header_keeps_case=true
trailers_not_merged_into_headers=true
yes_status_and_len_body=true
yes_cont_and_info100_events_once=true
flush_headers_sends_without_ending=true
checkcontinue_suppresses_request_event=true
no_417_rejected_no_body_no_cont=true
```

![Node http trailers 与 100 协商接管实测 终端实测输出截图](/images/node-http-trailers-checkcontinue-100-output.png)

前五行对应客户端读 chunked 尾帧的核心事实。`trailer_status_body_and_early_obj=true` 表明假服务端写 200 加 chunked 与 Trailer 声明头后，客户端最终状态码是 200、正文是去掉 chunk 帧格式后的 `hello chunked`（长度十三），而在响应回调刚开始执行的那一刻 res.trailers 已经是非 null 的普通对象且 Object.keys 长度为零，不是 undefined 也不是已经填满。`trailer_keys_lowercase_sorted=true` 确认等流读完进入 end 回调后，Object.keys 排序精确等于 x-checksum 与 x-extra 两个键名，说明尾帧键名和响应头一样被 Node 统一小写化，大小写混写查不到。`trailer_values_match=true` 核对两个字典值精确为服务端 addTrailers 传入的两个字符串值，传输和分块解码过程中字符串值原样保留。`trailer_decl_header_keeps_case=true` 与 `trailers_not_merged_into_headers=true` 把普通头与尾帧的边界彻底分开：res.headers 里的 trailer 声明头字符串精确等于带大写字母和逗号空格的原始声明文本 X-Checksum, X-Extra，但 res.headers 下去查 x-checksum 和 x-extra 两个键都严格等于 undefined。也就是说 trailers 不会出现在普通 headers 字典里，声明头只是名字清单，具体值必须去 res.trailers 读。

第六到第九条结果聚焦 checkContinue 接管与客户端发送时机。`yes_status_and_len_body=true` 显示在自定义 checkContinue 里对路径 /yes 调用 writeContinue 后由监听器内部直接累加正文长度并在 end 时返回的响应，客户端收到状态码 201 且正文精确为 「len=4」，证明 writeContinue 并没有把请求转交给别的处理器，写状态与写响应的动作确实全由 checkContinue 回调自己完成。`yes_cont_and_info100_events_once=true` 是一个很多人想不到的细节：客户端在收到这一次 100 Continue 时，continue 事件和 information 事件都触发了，而且各自计数精确为一次，gotCont 与 gotInfo100 两个标志同时为真。所以如果你的代码同时给这两个事件挂「开始发正文」逻辑，就会重复发送请求体；标准做法如本例只在 continue 回调里写正文，information 只用来观察状态码。`flush_headers_sends_without_ending=true` 直接测量了客户端在 flushHeaders 调用刚返回时的流状态：无论 /yes 还是 /no 路径，req.headersSent 都是 true 而 req.writableEnded 都是 false。这一组布尔组合证明 flushHeaders 只是把缓冲的请求头立刻推上 socket 发送而不调用流的结束，因此可以在等 100 期间保持请求体可写通道敞开。相对地，如果在调用 flushHeaders 后立刻提前调用 end 结束请求，可写结束标志会变成真，后面收到 continue 再往流里写正文就会撞到向已结束流写入的 ERR_STREAM_WRITE_AFTER_END 错误——这是大文件协商上传最典型的自我破坏写法。

最后两条从服务端视角证明接管规则与拒收不读体。`checkcontinue_suppresses_request_event=true` 显示服务端虽然同时挂载了 request 和 checkContinue 两个监听器，但跑完整个 /yes 后 request 监听触发标志依然是 false，而服务端自己的事件日志精确是 `checkContinue:/yes` 与 `bodyEnd:4` 两条。这说明 Node 内部一旦检测到有用户注册的 checkContinue 监听器，就把这个请求交给了它而不再派发普通 request 事件；即便 writeContinue 已经调用，派发规则也不变。把最后一条 `no_417_rejected_no_body_no_cont=true` 拼在一起看闭环就完整了：客户端对 /no 同样带 Expect 头、Content-Length 为四并调用 flushHeaders 发送请求头，但服务端 checkContinue 直接 writeHead 417 加 end 返回 rejected 而不调 writeContinue；客户端收到正常响应事件，状态码 417、响应正文精确为 rejected，gotCont 为 false 且 gotInfo100 也为 false（417 是最终状态码不是 1xx 临时响应），continue 回调一次都没进所以正文从未发送；服务端侧对应的统计也证实服务端读到的 body 字节数精确为零，且 /no 对应的事件日志只有一条 `checkContinue:/no`，仍然没有触发 request 监听。这证明了客户端可以放心把「continue 是否在 response 前到达」作为是否发送大体积请求体的判据。

## 常见报错与排查对照

下面按「现象 / 报错信息、常见原因、处理方法」三列整理实现 trailers 与 100-continue 协商时最典型的挂起、丢数据与重复触发问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在响应头里查不到尾帧校验和字段值 | 去 res.headers 里查尾帧字段而忽略尾帧单独存放的对象 | 到响应结束回调里读 res.trailers 的小写键，声明头只看 trailer |
| 刚进响应回调时读尾帧还是空对象 | 在收到响应头的瞬间就提前读取尚未到达的尾帧字段 | 等响应流触发 end 事件后再读取 res.trailers 或 rawTrailers |
| 多次调 addTrailers 丢前一批尾帧 | 以为多次调用会合并键值，实际后一次覆盖前一次待发送尾帧 | 先在普通对象里合并好全部尾帧键值，最后只调用一次 addTrailers |
| 客户端收不到业务响应导致一直挂起 | 只在 checkContinue 里调 writeContinue 把处理留给了 request | 在 checkContinue 内部直接读取 req 数据流并亲手写出响应状态与正文 |
| 发送请求正文时报写入已结束流错 | 等待 100 期间提前调了 req.end 把请求可写流关闭 | 改用 flushHeaders 发请求头，把 req.end 写正文放进 continue 回调 |
| 同一份上传请求正文被重复发送两次 | 同时在 continue 和 information 两个事件里都写请求体 | 固定只在 continue 回调里写正文，information 仅做状态观测 |
| Node 脚本逻辑跑完进程却不退出 | 客户端未禁 keep-alive 连接池或服务端裸等 close 回调 | 请求设 agent 为 false 与 close 头，关服务用 closeAllConnections 加超时竞速 |

## rawTrailers 结构、覆盖语义与默认协商

进阶脚本把尾帧拆到原始平铺数组层面核对，并设计一组完整对照实验：多次调用 addTrailers 看覆盖与声明头残留、不注册 checkContinue 的默认服务端看自动 100、非 100 期望头走自定义与默认 checkExpectation、以及 413 拒收时各事件标志与字节计数。

```javascript
import http from 'node:http';

async function withDeadline(promise, ms = 3500) {
  let t;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error('TIMEOUT')), ms); }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

async function closeServer(srv) {
  let t;
  const raceP = Promise.race([
    new Promise((res) => { try { srv.close(() => res()); } catch { res(); } }),
    new Promise((res) => { t = setTimeout(res, 1000); }),
  ]);
  try {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    else if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
  } catch {}
  try { await raceP; } finally { clearTimeout(t); }
}

function listenLocal(srv) {
  return withDeadline(new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  }));
}

function getTrailersOnce(port, reqs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', agent: false, headers: { Connection: 'close' } }, (res) => {
      const earlyCount = Object.keys(res.trailers).length;
      let b = '';
      res.on('data', (d) => { b += d.toString(); });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: b,
          earlyCount,
          trailerKeys: Object.keys(res.trailers).sort(),
          trailers: { ...res.trailers },
          rawTrailers: res.rawTrailers.slice(),
          upperFirstUndef: res.trailers['X-Checksum'] === undefined,
          upperSecondUndef: res.trailers['X-Second'] === undefined,
          firstKeyUndef: !('x-first' in res.trailers),
          trailerHdr: res.headers['trailer'],
        });
      });
    });
    reqs.push(req);
    req.on('error', (e) => reject(e));
    req.end();
  });
}

function expectReq(port, expectVal, bodyText, lenStr, reqs) {
  return new Promise((resolve) => {
    let gotCont = false, gotInfo100 = false, settled = false;
    let contCount = 0, info100Count = 0, infoStatusMessage = null, infoHeadersCount = -1;
    const headers = { Expect: expectVal, Connection: 'close' };
    if (lenStr !== null) headers['Content-Length'] = lenStr;
    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'POST', agent: false, headers }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d.toString(); });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          kind: 'response', status: res.statusCode, body: b, gotCont, gotInfo100,
          contCount, info100Count, infoStatusMessage, infoHeadersCount,
        });
      });
    });
    reqs.push(req);
    req.on('continue', () => {
      contCount += 1; gotCont = true;
      if (bodyText !== null) req.end(bodyText); else req.end();
    });
    req.on('information', (info) => {
      if (info.statusCode === 100) {
        gotInfo100 = true;
        info100Count += 1;
        infoStatusMessage = info.statusMessage;
        infoHeadersCount = info.headers ? Object.keys(info.headers).length : -1;
      }
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'err', code: e.code || 'E', status: 0, body: '', gotCont, gotInfo100, contCount, info100Count });
    });
    req.flushHeaders();
  });
}

async function buildTrailerFixtures() {
  const srv1 = http.createServer((req, res) => {
    req.on('error', () => {});
    res.writeHead(200, { 'Transfer-Encoding': 'chunked', 'Trailer': 'X-Checksum, X-Extra', 'Connection': 'close' });
    res.write('alpha ');
    res.write('beta ');
    res.write('gamma');
    res.addTrailers({ 'X-Checksum': 'abc123', 'X-Extra': 'tail-val' });
    res.end();
  });
  const srv2 = http.createServer((req, res) => {
    req.on('error', () => {});
    res.writeHead(200, { 'Transfer-Encoding': 'chunked', 'Trailer': 'X-First, X-Second, X-Third', 'Connection': 'close' });
    res.write('payload');
    res.addTrailers({ 'X-First': 'one' });
    res.addTrailers({ 'X-Second': 'two', 'X-Third': 'three' });
    res.end();
  });
  const reqs = [];
  try {
    await listenLocal(srv1);
    await listenLocal(srv2);
    const t1 = await withDeadline(getTrailersOnce(srv1.address().port, reqs));
    const t2 = await withDeadline(getTrailersOnce(srv2.address().port, reqs));
    return { t1, t2 };
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv1);
    await closeServer(srv2);
  }
}

async function buildAuto100Fixture() {
  let requestFired = false, serverBytes = 0;
  const srv = http.createServer((req, res) => {
    requestFired = true;
    req.on('error', () => {});
    req.on('data', (d) => { serverBytes += d.length; });
    req.on('end', () => {
      res.writeHead(200, { 'Connection': 'close' });
      res.end('auto-len=' + serverBytes);
    });
  });
  const reqs = [];
  try {
    await listenLocal(srv);
    const r = await withDeadline(expectReq(srv.address().port, '100-continue', '12345', '5', reqs));
    return { r, requestFired, serverBytes };
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv);
  }
}

async function buildCustomExpectFixture() {
  let requestFired = false, expectSeen = null;
  const srv = http.createServer();
  srv.on('request', (req, res) => {
    requestFired = true;
    req.on('error', () => {});
    req.resume();
    if (!res.writableEnded) { res.writeHead(200, { 'Connection': 'close' }); res.end('req'); }
  });
  srv.on('checkExpectation', (req, res) => {
    req.on('error', () => {});
    expectSeen = req.headers.expect;
    res.writeHead(418, { 'Connection': 'close' });
    res.end('custom-expect');
  });
  const reqs = [];
  try {
    await listenLocal(srv);
    const r = await withDeadline(expectReq(srv.address().port, 'fancy-ext', null, '9', reqs));
    return { r, requestFired, expectSeen };
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv);
  }
}

async function buildDefaultExpectFixture() {
  let requestCount = 0;
  const srv = http.createServer((req, res) => {
    requestCount += 1;
    req.on('error', () => {});
    req.resume();
    res.writeHead(200, { 'Connection': 'close' });
    res.end('ok');
  });
  const reqs = [];
  try {
    await listenLocal(srv);
    const r = await withDeadline(expectReq(srv.address().port, 'fancy-ext', null, null, reqs));
    return { r, requestCount };
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv);
  }
}

async function build413Fixture() {
  let requestFired = false, contCalls = 0, bytesRead = 0;
  const srv = http.createServer();
  srv.on('request', (req, res) => {
    requestFired = true;
    req.on('error', () => {});
    req.resume();
    if (!res.writableEnded) { res.writeHead(200, { 'Connection': 'close' }); res.end('req'); }
  });
  srv.on('checkContinue', (req, res) => {
    contCalls += 1;
    req.on('error', () => {});
    req.on('data', (d) => { bytesRead += d.length; });
    res.writeHead(413, { 'Connection': 'close' });
    res.end('too-big');
  });
  const reqs = [];
  try {
    await listenLocal(srv);
    const r = await withDeadline(expectReq(srv.address().port, '100-continue', 'DATA', '4', reqs));
    return { r, requestFired, contCalls, bytesRead };
  } finally {
    for (const q of reqs) { try { q.destroy(); } catch {} }
    await closeServer(srv);
  }
}

async function main() {
  const tf = await buildTrailerFixtures();
  const t1 = tf.t1, t2 = tf.t2;
  const auto100 = await buildAuto100Fixture();
  const ce = await buildCustomExpectFixture();
  const de = await buildDefaultExpectFixture();
  const big = await build413Fixture();

  const checks = [
    ['raw_trailers_pairs_and_case', () =>
      JSON.stringify(t1.rawTrailers) === JSON.stringify(['X-Checksum', 'abc123', 'X-Extra', 'tail-val'])],
    ['raw_to_lowercase_matches_trailers', () => {
      const rebuilt = {};
      for (let i = 0; i < t1.rawTrailers.length; i += 2) rebuilt[t1.rawTrailers[i].toLowerCase()] = t1.rawTrailers[i + 1];
      const rk = Object.keys(rebuilt).sort();
      return t1.rawTrailers.length === 2 * t1.trailerKeys.length && JSON.stringify(rk) === JSON.stringify(t1.trailerKeys) &&
        rebuilt['x-checksum'] === t1.trailers['x-checksum'] && rebuilt['x-extra'] === t1.trailers['x-extra'];
    }],
    ['uppercase_key_lookup_misses', () =>
      t1.upperFirstUndef === true && t1.trailers['x-checksum'] === 'abc123'],
    ['three_chunk_body_framing_transparent', () =>
      t1.body === 'alpha beta gamma' && t1.body.length === 16 && t1.earlyCount === 0 &&
      t1.trailerHdr === 'X-Checksum, X-Extra' && t1.status === 200],
    ['second_add_trailers_overwrites_first', () =>
      JSON.stringify(t2.trailerKeys) === JSON.stringify(['x-second', 'x-third']) && t2.firstKeyUndef === true &&
      !t2.rawTrailers.includes('X-First') && t2.trailers['x-second'] === 'two' && t2.trailers['x-third'] === 'three' &&
      t2.trailerHdr === 'X-First, X-Second, X-Third' && t2.body === 'payload'],
    ['default_auto_100_fires_request_and_body', () =>
      auto100.r.kind === 'response' && auto100.r.status === 200 && auto100.r.body === 'auto-len=5' &&
      auto100.requestFired === true && auto100.serverBytes === 5],
    ['default_auto_100_flags_and_info_fields', () =>
      auto100.r.gotCont === true && auto100.r.gotInfo100 === true && auto100.r.contCount === 1 &&
      auto100.r.info100Count === 1 && auto100.r.infoStatusMessage === 'Continue' && auto100.r.infoHeadersCount === 0],
    ['custom_check_expectation_418_takes_over', () =>
      ce.r.kind === 'response' && ce.r.status === 418 && ce.r.body === 'custom-expect' &&
      ce.r.gotCont === false && ce.r.gotInfo100 === false && ce.requestFired === false && ce.expectSeen === 'fancy-ext'],
    ['default_expectation_417_no_request_no_body', () =>
      de.r.kind === 'response' && de.r.status === 417 && de.r.body === '' &&
      de.r.gotCont === false && de.r.gotInfo100 === false && de.requestCount === 0],
    ['checkcontinue_413_reject_flags_and_zero_body', () =>
      big.r.kind === 'response' && big.r.status === 413 && big.r.body === 'too-big' &&
      big.r.gotCont === false && big.r.gotInfo100 === false && big.requestFired === false &&
      big.contCalls === 1 && big.bytesRead === 0],
  ];

  const results = checks.map(([k, fn]) => {
    let ok = false;
    try { ok = fn() === true; } catch { ok = false; }
    return [k, ok];
  });
  if (results.length !== 10 || !results.every(([, v]) => v === true)) {
    process.stderr.write('failed: ' + results.filter(([, v]) => !v).map(([k]) => k).join(',') + '\n');
    process.exitCode = 1;
    return;
  }
  for (const [k] of results) console.log(`${k}=true`);
}

main().catch((e) => {
  process.stderr.write('fatal: ' + String(e && (e.stack || e.message || e)) + '\n');
  process.exitCode = 1;
});
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
raw_trailers_pairs_and_case=true
raw_to_lowercase_matches_trailers=true
uppercase_key_lookup_misses=true
three_chunk_body_framing_transparent=true
second_add_trailers_overwrites_first=true
default_auto_100_fires_request_and_body=true
default_auto_100_flags_and_info_fields=true
custom_check_expectation_418_takes_over=true
default_expectation_417_no_request_no_body=true
checkcontinue_413_reject_flags_and_zero_body=true
```

前三条把 res.trailers 与 res.rawTrailers 的结构关系拆到了元素级。`raw_trailers_pairs_and_case=true` 验证 res.rawTrailers 是一个普通数组，元素按名字、值、名字、值交替排列，精确等于原始大小写名字 X-Checksum 配值 abc123 再跟 X-Extra 配值 tail-val 的四个字符串列表。`raw_to_lowercase_matches_trailers=true` 用这段平铺数组每隔两项取名字转小写、取后一项当值重建普通字典，检查重建字典的键集合与 res.trailers 排序后的键完全一致、每个重建值也与 res.trailers 对应键的值相等，同时确认平铺数组长度精确等于 res.trailers 键数的二倍。这解释了为什么原始数组适合需要保留原始大小写或重复尾帧顺序的场景，而 res.trailers 适合按键名直接索引。`uppercase_key_lookup_misses=true` 专门验证大小写陷阱：在 res.trailers 上用原始大写名字 `X-Checksum` 做属性查询得到 undefined（检查布尔为真），换成小写键查询才能拿到 abc123。也就是说键名归一化发生在写入 res.trailers 的时候，读取方必须统一用小写键访问，别因为声明头里写了大写键名就用大写键去索引尾帧对象。

第四、五条把客户端分块解码体验与 addTrailers 的覆盖语义放在一组对照。`three_chunk_body_framing_transparent=true` 让服务端分三次 write 写出 alpha、beta、gamma 三个片段再发尾帧，客户端收到的拼接正文精确为 `alpha beta gamma`（十六个字符），没有 chunk 长度十六进制行也没有帧间回车换行混入业务文本，早期尾帧键数仍为零、普通响应头里的 Trailer 声明字符串保持原样且状态码为 200。说明 Node HTTP 客户端已经透明处理了 chunked 传输分帧，业务代码只需正常按 data 拼接字符串、按 end 取尾帧。`second_add_trailers_overwrites_first=true` 则是进阶实测抓出的重要反直觉行为：服务端先调用一次 addTrailers 写入 X-First 为一，紧接着第二次调用 addTrailers 写入 X-Second 和 X-Third，客户端在 end 时看到的尾帧键排序列表精确只剩 x-second 和 x-third 两个键，x-first 在 res.trailers 里完全不存在，原始平铺数组里也没有 X-First 的名字，最终只读到了两个新键值；然而普通响应头里的 Trailer 声明字符串依然是完整的三个名字声明文本，客户端正文 payload 不受影响照常收全。这证明 addTrailers 的实现是把传入对象直接替换到内部待发送尾帧字段上而不是逐键合并——每次调用都是最后一次生效。工程上如果有多个模块各自想追加尾帧，务必先汇总到同一个对象里合并键后再统一调用一次，绝不要在多个中间件里分头调用 addTrailers；同时消费端不能把 Trailer 声明头当成对应尾帧一定到达的保证，声明里列了但实际被覆盖没发的字段在客户端根本不会出现在 trailers 里。

中间三条把 100-continue 的「默认自动模式」与「接管模式」以及通用 Expect 扩展对照完整。`default_auto_100_fires_request_and_body=true` 用普通 createServer 回调（不注册 checkContinue 监听器）处理带 Expect 100-continue 的请求：Node 自动回复了 100，普通 request 监听器照常触发且触发布尔标志为真，服务端正常收到五个正文字节，最终响应状态码为 200、正文精确为 「auto-len=5」。`default_auto_100_flags_and_info_fields=true` 补充自动模式下的客户端事件细节：客户端 continue 与 100 information 事件同样各触发一次，两个计数器都精确为一，收到的 information 对象状态消息字符串精确为 `Continue`、其 headers 对象的键数为零。把这三条和基础脚本的接管模式放在一起就能清晰判断要不要写 checkContinue：不写监听器享受内置自动放行并把逻辑留在熟悉的 request 回调里；一旦决定自己把关就必须完全接管后续流程。`custom_check_expectation_418_takes_over=true` 测试非 100-continue 的其他 Expect 请求头：客户端发送 Expect 为 fancy-ext 时触发的是服务端的 checkExpectation 事件而不是 checkContinue，监听器里从 req.headers.expect 读到的原始期望字符串精确为 fancy-ext，自定义返回 418 和 `custom-expect` 正文后客户端正常收到 418，gotCont 和 gotInfo100 都是 false，普通 request 监听器同样没有被触发。

最后两条把非 100 期望头的默认处理与提前拒绝大请求的场景补齐。`default_expectation_417_no_request_no_body=true` 在不注册 checkExpectation 监听器（同时也不注册 checkContinue）的普通服务端上，让客户端发送 Expect 为 fancy-ext 的 POST 头：Node 内置默认处理直接回了状态码 417，响应正文为空字符串，客户端没有收到任何 continue 或 100 information 事件，服务端自己的 request 监听器被调用次数精确为零。也就是说 Expect 头本身是一组协议级门卫：100-continue 走 checkContinue 门卫，其他非标准 Expect 值走 checkExpectation 门卫，两者默认都会拦截在业务 request 之外；自定义任一门卫监听器后就必须自己写最终响应，否则请求同样不会进入 request。`checkcontinue_413_reject_flags_and_zero_body=true` 再回到 100-continue 分支演示返回更贴近业务语义的 413 Payload Too Large 拒绝码：服务端 checkContinue 被精确调用一次，没调 writeContinue 直接写 413 和 `too-big` 响应；客户端状态码精确为 413、正文 `too-big`、gotCont 与 gotInfo100 均为 false，服务端累计读到的请求体字节数为零，普通 request 监听器也未触发。结合基础里的 417 分支可以看到，拒绝时具体回哪个 4xx 状态码完全由你的接管逻辑决定，Node 只保证一旦走自定义 checkContinue 就忠实执行你写的响应并把结果正常交回客户端，而客户端依靠未收到 continue 这一事实安全地保住了未发送的请求体。

## 注意事项与适用边界

- trailer 键值只在响应结束回调里完整可读，读取用 res.trailers 的小写键；它不会合并进 res.headers，uppercase 键去索引会拿到 undefined。
- 多次调用 addTrailers 是整体覆盖而不是合并，最后一次调用前的尾帧键会丢失但 Trailer 声明头字符串不会自动同步，务必合并后只调用一次。
- 注册 checkContinue 后 Node 不再触发 request 事件，即使调用 writeContinue 也一样；必须在 checkContinue 里亲自读 req 流和写响应，否则请求被永远搁置。
- 客户端先 flushHeaders 再在 continue 里 end 正文，别提前 end；请求加 error 监听与 close 头，服务端用限时 closeAllConnections 收尾防挂死。

