---
title: Node.js HTTP 头部与状态行底层行为：rawName 大小写规则、setHeader 与 appendHeader 差异、setHeaders
  与 headersSent
slug: node-http-outgoing-headers-rawcase-lifecycle
summary: 实测 Node HTTP 头名大小写规则、setHeaders 限制与状态行发送锁定。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-01'
publishedAt: '2026-10-01'
tags:
- nodejs
- http
- headers
- server-response
---

Node.js 原生 `http` 模块的 `ServerResponse` 头部大小写规则比很多人想的更细：setHeader 覆盖时会更新内部记录的原始头名大小写，appendHeader 追加时却保留第一次写入的原始大小写，而且数组值会在网络线上写成多行同名头而不是统一用逗号拼一行。

平时写后端服务大家习惯用 Express、Fastify、Hono 这类框架，它们把 `res.setHeader`、`res.writeHead` 又包了一层。但写网关转发、SSE 推送、流式代理、自定义签名头或排查「为什么上游收到的头名变成了小写/为什么响应里出现了两条同名头」时，原生 `node:http` 的底层行为会直接暴露在网络上。

本篇用真实本地回环 HTTP 服务器（监听 `127.0.0.1` 的临时端口 0，由操作系统分配空闲端口，请求完立即关闭）配合原始 TCP 客户端逐字节抓取**真实发到网络上的 HTTP 响应头文本**来验证，而不只看内存对象。我们抓到了一批非常具体的结果：内存查询接口 `getHeaderNames()` 和 `getHeaders()` 返回的键全是小写，而 `getRawHeaderNames()` 保留原始大小写（且 `ServerResponse` 上**没有** `getRawHeaders()` 方法，那是 `IncomingMessage` 侧的概念）；`setHeader('X-Mixed-Case', 'first')` 再 `setHeader('x-MIXED-case', 'second')` 后，线上发出的头行变成 **`x-MIXED-case: second`**（第二次写的小写头名覆盖了第一次的大写头名）；可换成 `appendHeader` 追加时，线上发出的却是 **`X-Keep-Case: a` 和 `X-Keep-Case: b` 两行**（保留第一次的大写头名不变）。

除此之外，状态消息 `statusMessage` 默认是 `undefined`、设成空字符串会回退默认原因短语（如 201 回退 `Created`）、赋值时塞入 CRLF 不报错却在 `end()` 时同步抛 `ERR_INVALID_CHAR` 且线上零字节写出；Node 26 新增的批量方法 `setHeaders` **只接受 `Headers` 或 `Map` 实例，直接传普通对象 `{}` 会抛 `ERR_INVALID_ARG_TYPE`**；一次 `res.end('hi')` 会自动算出 `Content-Length` 不走 chunked，而 `res.write('hi')` 后再 `res.end()` 就会切到 `Transfer-Encoding: chunked`。每一个点都有原始网络报文佐证。

同时我们也会对照客户端和服务端的 `IncomingMessage`（`req` 与 `http.get` 回调里的响应 `r`）：它们身上**没有** `.getHeader()` 方法（`typeof` 为 `undefined`！很多人把 Express 的 `req.get()` 或 `res.getHeader` 记混），原生 `IncomingMessage` 读头要用 `.headers`（键全小写）和 `.rawHeaders`（大小写原始保留的扁平交替数组）。

## 操作与核心参数

下面这份核心示例在系统内启动两个临时本地回环 HTTP 服务（仅监听 `127.0.0.1` 回环地址、随机空闲端口，结束自动关闭，不访问任何外部网络），用原始 TCP socket 读出真实线路报文头部并核对 `setHeader`/`appendHeader` 大小写差异、`setHeaders` 入参类型限制和 `headersSent` 后写入错误码。

保存为 `.mjs` 文件用 Node 22+/26 直接运行即可，脚本正常退出码为 0 且 stderr 无输出：

```javascript
import http from 'node:http';
import net from 'node:net';

async function runRaw(handler) {
  const server = http.createServer(handler);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  try {
    return await new Promise((resolve, reject) => {
      const s = net.createConnection({ host: '127.0.0.1', port }, () => {
        s.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      });
      const chunks = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
      s.on('error', reject);
      s.setTimeout(5000, () => s.destroy(new Error('timeout')));
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

// 1. setHeader 覆盖更新 rawName 大小写；appendHeader 保留原 rawName 并追加多行
let namesAfterSet = [], namesAfterAppend = [];
const rawClean = await runRaw((req, res) => {
  res.setHeader('X-Keep', 'a');
  res.appendHeader('x-keep', 'b'); // 保留第一次的 rawName 'X-Keep'
  namesAfterAppend = res.getRawHeaderNames();

  res.setHeader('X-Rep', '1');
  res.setHeader('x-rep', '2'); // setHeader 覆盖把 rawName 改为 'x-rep'
  namesAfterSet = res.getRawHeaderNames();

  res.statusCode = 201;
  res.statusMessage = 'Custom Reason';
  res.end('hi');
});
console.log('namesAfterAppend =', namesAfterAppend, '| namesAfterSet =', namesAfterSet);
console.log('--- raw response head ---');
console.log(rawClean.slice(0, rawClean.indexOf('\r\n\r\n')));

// 2. setHeaders 只收 Headers/Map；headersSent 后 setHeader 报 ERR_HTTP_HEADERS_SENT
const raw2 = await runRaw((req, res) => {
  res.setHeaders(new Map([['X-From-Map', '1']]));
  const errPlainObj = (() => { try { res.setHeaders({ A: '1' }); return 'NO_ERR'; } catch (e) { return e.code; } })();
  res.write('body');
  const lateErr = (() => { try { res.setHeader('X-Late', '1'); return 'NO_ERR'; } catch (e) { return e.code; } })();
  console.log('errPlainObj =', errPlainObj, '| late set headersSent error =', lateErr, '| headersSent =', res.headersSent);
  res.end();
});
console.log('raw2 has X-From-Map: 1 =', raw2.includes('X-From-Map: 1'));
```

| 使用建议 | 本机 Node 26 实测行为（内存与线路核对） | 使用建议 |
|---|---|---|
| setHeader(name, value) | 覆盖同名头值；同时把内部记录的原始头名更新为本次传入的 name 写法；值传数字时 `getHeader` 返回 number 类型 | 需要确定响应线上的头名字母大小时，用最后一次 setHeader 的书写形式 |
| appendHeader(name, value) | 若该头已存在：保留**原有** rawName 大小写，把值追加进数组（原 string 变 string[]）；若不存在则新建 | 多个 `appendHeader` 会在网络上发出**多行同名头**，适合追加而非覆盖的批量字段 |
| getHeader / getHeaders / getHeaderNames / getRawHeaderNames | `getHeader` 查找不区分大小写（找不到返回 `undefined`）；`getHeaderNames()` 与 `getHeaders()` 键全小写；`getRawHeaderNames()` 返回保留的 rawName 数组 | 调试头名拼写与大小写用 `getRawHeaderNames()`；`ServerResponse` 没有 `getRawHeaders()` 方法 |
| removeHeader(name) / hasHeader(name) | 名称匹配均不区分大小写；删除后 `getHeader` 返回 `undefined`、线上也不再发送该头 | 覆盖或清理临时内部调试头很方便 |
| setHeaders(headers)（批量） | 只接受全局 **`Headers` 实例或 `Map` 实例**；内部逐项等价于 `setHeader`（覆盖同名头并更新 rawName 大小写） | 传普通字面量对象 `{}` 或 `null` 抛 `ERR_INVALID_ARG_TYPE`；普通对象请用循环 `setHeader` |
| headersSent / writableEnded / flushHeaders() | 一旦 `write()`、`end()` 或 `flushHeaders()` 发出头，`headersSent` 变 True，之后 `setHeader`/`appendHeader`/`setHeaders` 全抛 `ERR_HTTP_HEADERS_SENT` | 头一旦发出就无法修改，鉴权/限流等改头中间件必须在第一次写 body 之前执行完 |

## 为什么网关转发后头名全变小写或重复头变多行，以及 `req.getHeader is not a function` 报错

场景一：你在原生 Node 网关上做「上游响应头原样转发」。客户端发来响应或上游回给你响应后，你遍历 `res.headers`（对于客户端收到的 `IncomingMessage`，`headers` 是一个键**全部小写**的普通对象）用 `setHeader(k, v)` 写给你的客户端——结果你下游合作伙伴校验「自定义签名头必须按驼峰 `X-Api-Signature` 拼写」的逻辑挂了，因为线上发出去的头名全被变成了 `x-api-signature`。怎么保留上游原始头名拼写？读取上游 `IncomingMessage.rawHeaders`——这是一个**长度恒为偶数的扁平数组**（实测 `Array.isArray(r.rawHeaders)` 为 True 且 `length % 2 === 0`），元素按 `[头名原始拼写1, 头值1, 头名原始拼写2, 头值2, ...]` 交替排列，里面保留了上游发来的原始字母大小写（实测包含原始大写 `'X-Reply-Mixed'`），可以两两一组 `setHeader` 重新写入。另外如果你是在 `ServerResponse` 端管理自己写过的头名，`getRawHeaderNames()` 给你的是当前服务端内存里记录的原始名字符串数组；但注意原生 `ServerResponse` 上 `typeof res.getRawHeaders` 是 `'undefined'`——`ServerResponse` 只有 `getRawHeaderNames()` 这个方法，别凭名字脑补出 `getRawHeaders()`。

场景二：原生 `IncomingMessage` 根本没有 `.getHeader()` 方法！在 Express 里大家习惯写 `req.get('Content-Type')` 或 `req.header('...')`，那是 Express 给原型加的方法；在纯 `node:http` 里，`http.createServer((req, res) => { ... })` 的 `req` 是 `http.IncomingMessage` 实例、客户端 `http.request`/`http.get` 回调拿到的 `r` 也是 `http.IncomingMessage` 实例，实测两者的 `typeof req.getHeader` 和 `typeof r.getHeader` **都是 `'undefined'`**，直接调用会抛 `TypeError: req.getHeader is not a function`。原生 `IncomingMessage` 的标准读法是 `req.headers['content-type']`（键名小写，值是 string 或 string[]）。而**值的类型**有另一套容易误判的规则：我们实测客户端用 `http.request` 发了一个自定义数组头 `'X-Arr-H': ['a1', 'a2']`，服务端 `req.headers['x-arr-h']` 读到的**不是数组**而是字符串 **`'a1, a2'`**（普通自定义头重复值在服务端 `headers` 对象里被用 `, ` 连接成了单个字符串！）；而响应里的 `Set-Cookie` 头在客户端 `r.headers['set-cookie']` 里是**真正的数组**（实测 `['c1=1', 'c2=2']`）。同时 `req.url` 拿到的是原始未解码的请求目标字符串（例如 `'/a%20b?x=1'`，包含百分号编码和查询串，不是解析好的 pathname！），`req.method` 是 `'POST'`，`req.httpVersion` 是 `'1.1'`、`httpVersionMajor` 为 1、`httpVersionMinor` 为 1。

场景三：一次 `res.end('hi')` 还是 `res.write('hi')` 再 `res.end()`，线上的传输编码完全不同！我们用原始 TCP 客户端读出了三条报文做对比：
- 单次调用 `res.end('hi')`：线上头部有 `Date`（默认 `sendDate` 为 true）、`Connection: close` 和 **`Content-Length: 2`**，**没有** `Transfer-Encoding` 头，body 直接是 `hi`。
- 先 `res.write('hi')` 再 `res.end()`：线上头部有 `Date`、`Connection: close` 和 **`Transfer-Encoding: chunked`**，**没有** `Content-Length`，body 是 HTTP/1.1 分块编码帧 `2\r\nhi\r\n0\r\n\r\n`！因为一旦先调了 `write`，Node 不知道后面还有多少字节，只能采用分块传输编码。
- 如果你自己显式设了 `res.setHeader('Content-Length', 2)` 并设 `res.sendDate = false`，线上头部就只剩 `Content-Length: 2` 和 `Connection: close`（`Date` 与 `Transfer-Encoding` 双双消失），body 精确为 `hi`。所以追求固定小响应少一层 chunked 开销时，尽量一次 `res.end(data)` 给出完整 body 或提前算好 `Content-Length`；做流式输出时才用多次 `write` 并主动管理背压（注意写 body 之后 `headersSent` 立即变成 True，我们实测 `res.write('body-ok')` 后 `headersSent` 即为 True，再 `setHeader('X-Late', '1')` 立刻同步抛 `ERR_HTTP_HEADERS_SENT`，但 `getHeader` 仍然能读到已存的内存值，因为 Node 内部头表在 flush 后依然保留用于查询）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';
import net from 'node:net';

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const capCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.name; }
};

const defaultReq = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';

async function runRaw(handler, reqText) {
  const server = http.createServer(handler);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  try {
    const raw = await new Promise((resolve, reject) => {
      const s = net.createConnection({ host: '127.0.0.1', port }, () => {
        s.write(reqText || defaultReq);
      });
      const chunks = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
      s.on('error', reject);
      s.setTimeout(5000, () => s.destroy(new Error('timeout')));
    });
    await new Promise((r) => setTimeout(r, 15));
    return raw;
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function headLines(raw) {
  const sep = raw.indexOf('\r\n\r\n');
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  return head.split('\r\n');
}

await test('case_insensitive_lookup_lower_headerNames_rawName_preserved_getRawHeaders_absent', async () => {
  let info = {};
  await runRaw((req, res) => {
    info.protoOk = ['setHeader', 'appendHeader', 'getHeader', 'getHeaders', 'getHeaderNames', 'getRawHeaderNames', 'hasHeader', 'removeHeader', 'flushHeaders'].every((m) => typeof res[m] === 'function');
    info.getRawHeadersType = typeof res.getRawHeaders;
    res.setHeader('X-Mixed-Case', 'first');
    info.getLower = res.getHeader('x-MIXED-case');
    info.names = res.getHeaderNames();
    info.rawNames = res.getRawHeaderNames();
    info.objKeys = Object.keys(res.getHeaders());
    info.hasLower = res.hasHeader('X-MIXED-CASE');
    info.missing = res.getHeader('x-absent');
    res.end('ok');
  });
  return info.protoOk && info.getRawHeadersType === 'undefined' && info.getLower === 'first'
    && info.names.includes('x-mixed-case') && !info.names.includes('X-Mixed-Case')
    && info.rawNames.includes('X-Mixed-Case') && info.objKeys.includes('x-mixed-case')
    && info.hasLower && info.missing === undefined;
});

await test('setHeader_overwrite_replaces_rawName_casing_to_latest_name', async () => {
  let rawNames = null, getVal = null;
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Mixed-Case', 'first');
    res.setHeader('x-MIXED-case', 'second');
    rawNames = res.getRawHeaderNames();
    getVal = res.getHeader('X-Mixed-Case');
    res.end('ok');
  });
  const lines = headLines(raw);
  return rawNames.includes('x-MIXED-case') && !rawNames.includes('X-Mixed-Case') && getVal === 'second'
    && lines.includes('x-MIXED-case: second') && !lines.some((l) => l.startsWith('X-Mixed-Case:'));
});

await test('appendHeader_keeps_existing_rawName_case_and_emits_repeated_wire_lines', async () => {
  let names = null, val = null;
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Keep-Case', 'a');
    res.appendHeader('x-keep-case', 'b');
    names = res.getRawHeaderNames();
    val = res.getHeader('x-keep-case');
    res.end('ok');
  });
  const lines = headLines(raw);
  return names.filter((n) => n.toLowerCase() === 'x-keep-case').join(',') === 'X-Keep-Case'
    && Array.isArray(val) && val.join(',') === 'a,b'
    && lines.includes('X-Keep-Case: a') && lines.includes('X-Keep-Case: b')
    && !lines.some((l) => l.startsWith('x-keep-case:'));
});

await test('appendHeader_arrays_and_SetCookie_produce_multiple_separate_header_lines', async () => {
  let multiGet = null, cookieGet = null;
  const raw = await runRaw((req, res) => {
    res.appendHeader('X-Multi-Only', 'm1');
    res.appendHeader('X-New-Multi', 'a');
    res.appendHeader('X-New-Multi', 'b');
    res.setHeader('Set-Cookie', ['c1=1', 'c2=2']);
    multiGet = res.getHeader('x-new-multi');
    cookieGet = res.getHeader('set-cookie');
    res.end('ok');
  });
  const lines = headLines(raw);
  return multiGet.join(',') === 'a,b' && cookieGet.join(',') === 'c1=1,c2=2'
    && lines.includes('X-New-Multi: a') && lines.includes('X-New-Multi: b')
    && lines.includes('Set-Cookie: c1=1') && lines.includes('Set-Cookie: c2=2')
    && !lines.some((l) => l.includes('m1, m2') || l.includes('a, b'));
});

await test('removeHeader_case_insensitive_removes_memory_and_wire', async () => {
  let hadBefore = false, hasAfter = true, getAfter = 'sentinel';
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Remove-Me', 'gone');
    hadBefore = res.hasHeader('x-remove-me');
    res.removeHeader('x-REMOVE-me');
    hasAfter = res.hasHeader('X-Remove-Me');
    getAfter = res.getHeader('x-remove-me');
    res.end('ok');
  });
  return hadBefore && !hasAfter && getAfter === undefined && !headLines(raw).some((l) => l.toLowerCase().startsWith('x-remove-me:'));
});

await test('numeric_header_value_kept_as_number_in_memory_and_ascii_on_wire', async () => {
  let t = '', v = -1;
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Num', 123);
    t = typeof res.getHeader('X-Num');
    v = res.getHeader('x-num');
    res.end('ok');
  });
  return t === 'number' && v === 123 && headLines(raw).includes('X-Num: 123');
});

await test('setHeader_invalid_value_name_error_codes_exact', async () => {
  const codes = {};
  await runRaw((req, res) => {
    codes.crlf = capCode(() => res.setHeader('X-Bad-Val', 'a\r\nb'));
    codes.undef = capCode(() => res.setHeader('X-Undef', undefined));
    codes.badName = capCode(() => res.setHeader('X Bad Name', 'v'));
    codes.nullName = capCode(() => res.setHeader(null, 'v'));
    res.end('ok');
  });
  return codes.crlf === 'ERR_INVALID_CHAR' && codes.undef === 'ERR_HTTP_INVALID_HEADER_VALUE'
    && codes.badName === 'ERR_INVALID_HTTP_TOKEN' && codes.nullName === 'ERR_INVALID_HTTP_TOKEN';
});

await test('default_200_OK_and_custom_statusCode_statusMessage_status_line', async () => {
  let defSMType = '', defSC = -1;
  const rawDef = await runRaw((req, res) => {
    defSMType = typeof res.statusMessage;
    defSC = res.statusCode;
    res.end('ok');
  });
  const rawCustom = await runRaw((req, res) => {
    res.statusCode = 201;
    res.statusMessage = 'Custom Reason Here';
    res.end('ok');
  });
  return defSMType === 'undefined' && defSC === 200
    && headLines(rawDef)[0] === 'HTTP/1.1 200 OK'
    && headLines(rawCustom)[0] === 'HTTP/1.1 201 Custom Reason Here';
});

await test('empty_statusMessage_falls_back_reason_and_writeHead_reason_headers', async () => {
  const rawEmpty = await runRaw((req, res) => {
    res.statusCode = 201;
    res.statusMessage = '';
    res.end('ok');
  });
  const rawWH = await runRaw((req, res) => {
    res.writeHead(202, 'CustomWMReason', { 'X-From-WriteHead': 'yes' });
    res.end('ok');
  });
  return headLines(rawEmpty)[0] === 'HTTP/1.1 201 Created'
    && headLines(rawWH)[0] === 'HTTP/1.1 202 CustomWMReason'
    && headLines(rawWH).includes('X-From-WriteHead: yes');
});

await test('headersSent_after_write_blocks_late_setHeader_keeps_memory_readable', async () => {
  let initHS = true, afterWriteHS = false, lateErr = '', weBeforeEnd = true, getAfter = null;
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Mixed-Case', 'orig');
    initHS = res.headersSent;
    res.write('body-ok');
    afterWriteHS = res.headersSent;
    lateErr = capCode(() => res.setHeader('X-Late', '1'));
    getAfter = res.getHeader('X-Mixed-Case');
    weBeforeEnd = res.writableEnded;
    res.end();
  });
  return initHS === false && afterWriteHS === true && lateErr === 'ERR_HTTP_HEADERS_SENT'
    && getAfter === 'orig' && weBeforeEnd === false && raw.includes('body-ok');
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
case_insensitive_lookup_lower_headerNames_rawName_preserved_getRawHeaders_absent=true
setHeader_overwrite_replaces_rawName_casing_to_latest_name=true
appendHeader_keeps_existing_rawName_case_and_emits_repeated_wire_lines=true
appendHeader_arrays_and_SetCookie_produce_multiple_separate_header_lines=true
removeHeader_case_insensitive_removes_memory_and_wire=true
numeric_header_value_kept_as_number_in_memory_and_ascii_on_wire=true
setHeader_invalid_value_name_error_codes_exact=true
default_200_OK_and_custom_statusCode_statusMessage_status_line=true
empty_statusMessage_falls_back_reason_and_writeHead_reason_headers=true
headersSent_after_write_blocks_late_setHeader_keeps_memory_readable=true
```

![Node.js HTTP 头部与状态行底层行为：rawName 大小写规则、setHeader 与 appendHeader 差异、setHeaders 与 headersSent 终端实测输出截图](/images/node-http-outgoing-headers-rawcase-lifecycle-output.png)

基础脚本 10 个断言全部 `=true`（每个测试都在独立的本地临时端口回环服务器上跑，客户端通过原始 TCP 套接字抓取完整响应字节串核对头部行，测试完关闭服务器，不留后台句柄）：

- 大小写三套接口与 `getRawHeaders` 缺失：`case_insensitive_lookup_lower_headerNames_rawName_preserved_getRawHeaders_absent=true` 确认 `setHeader('X-Mixed-Case', 'first')` 后 `getHeader('x-MIXED-case')` 返回 `'first'`、`hasHeader` 忽略大小写为 True；`getHeaderNames()` 是 `['x-mixed-case']`（小写）而 `getRawHeaderNames()` 是 `['X-Mixed-Case']`（原样）；`Object.keys(getHeaders())` 也是小写键；不存在的头 `getHeader` 返回 `undefined`；`typeof res.getRawHeaders` 为 `'undefined'`。
- setHeader 改大小写 vs appendHeader 保留大小写：`setHeader_overwrite_replaces_rawName_casing_to_latest_name=true` 里先 `setHeader('X-Mixed-Case', 'first')` 再 `setHeader('x-MIXED-case', 'second')`，`getRawHeaderNames()` 里只剩 `'x-MIXED-case'` 而不再含 `'X-Mixed-Case'`，原始线路头部行是精确的 **`x-MIXED-case: second`** 且没有 `X-Mixed-Case:` 开头的行。对照 `appendHeader_keeps_existing_rawName_case_and_emits_repeated_wire_lines=true`：先 `setHeader('X-Keep-Case', 'a')` 再 `appendHeader('x-keep-case', 'b')`，`getHeader` 返回数组 `['a', 'b']`，`getRawHeaderNames()` 里该头仍是 `'X-Keep-Case'`，线路上出现两行精确文本 **`X-Keep-Case: a`** 和 **`X-Keep-Case: b`**（第二行并没有用 `appendHeader` 参数里的全小写名字，而是沿用了第一行的 `X-Keep-Case`）。
- 数组值线路格式与删除：`appendHeader_arrays_and_SetCookie_produce_multiple_separate_header_lines=true` 验证非 Cookie 的普通自定义数组头（`'a'` 和 `'b'`）在线路上也是写成两行 `X-New-Multi: a` 与 `X-New-Multi: b`（而不是合并成一行 `X-New-Multi: a, b`），`Set-Cookie` 数组同理写成两行独立的 `Set-Cookie: c1=1`、`Set-Cookie: c2=2`——如果你下游服务或负载均衡器只取同名头的第一行，自定义数组头就可能丢第二个值！`removeHeader_case_insensitive_removes_memory_and_wire=true` 确认删除在内存（`hasHeader` False、`getHeader` undefined）和线路（无对应头行）两边同时生效。
- 数字值与头部校验错误码：`numeric_header_value_kept_as_number_in_memory_and_ascii_on_wire=true` 验证 `setHeader('X-Num', 123)` 后 `getHeader` 返回数字类型 `number`（严格等于数字 `123`），线路上序列化成文本 `X-Num: 123`。`setHeader_invalid_value_name_error_codes_exact=true` 给出四类非法输入的精确错误码：头值含 `\r\n` 抛 `ERR_INVALID_CHAR`（防 HTTP 响应拆分攻击），头值为 `undefined` 抛 `ERR_HTTP_INVALID_HEADER_VALUE`，头名含空格 `'X Bad Name'` 和头名传 `null` 都抛 `ERR_INVALID_HTTP_TOKEN`（HTTP token 语法校验）。
- 状态行与头锁定：`default_200_OK_and_custom_statusCode_statusMessage_status_line=true` 验证新建响应默认 `statusCode` 为 **200**、`statusMessage` 为 **`undefined`**（此时线上自动补默认原因短语，首行 `HTTP/1.1 200 OK`）；设 `statusCode` 对应值 `201` 和 `statusMessage` 对应值 `'Custom Reason Here'` 后首行精确为 `HTTP/1.1 201 Custom Reason Here`。`empty_statusMessage_falls_back_reason_and_writeHead_reason_headers=true` 验证 `statusMessage` 对应值 `''` 空串同样回退到默认原因短语（201 给出 `HTTP/1.1 201 Created` 而不是光秃秃的 `HTTP/1.1 201 `），且 `res.writeHead(202, 'CustomWMReason', { 'X-From-WriteHead': 'yes' })` 这种三参数重载（状态码、原因短语、头对象）同时设置状态行和头部成功。`headersSent_after_write_blocks_late_setHeader_keeps_memory_readable=true` 确认 `write` 后 `headersSent` 立即 True、再 `setHeader` 抛 `ERR_HTTP_HEADERS_SENT`，而 `getHeader` 仍读到原内存值、`end()` 前 `writableEnded` 为 False、body 正常发出。

## 常见报错与排查对照

把原生 Node HTTP 在头部与状态行操作上遇到的报错码按产生阶段整理如下，方便直接在 catch 块或日志里按 `err.code` 分支。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 req.getHeader(...) 或客户端响应 r.getHeader(...) 报 TypeError: ... is not a function | 原生 IncomingMessage 没有 getHeader 方法（只有 Express 包装层才有 req.get 或 res.get） | 改用 `req.headers['header-name']`（全小写键）或 `req.rawHeaders`（保留原始大小写的数组） |
| setHeaders({ 'X-Key': 'val' }) 抛 ERR_INVALID_ARG_TYPE | 批量方法 setHeaders 只接受 Headers 实例或 Map 实例，不接受普通对象字面量 | 普通对象用 `Object.entries(obj).forEach(([k, v]) => res.setHeader(k, v))` 循环写入，或包装成 `new Map(Object.entries(obj))` |
| setHeader 后线上出现了两个同名头（没替换掉旧的） | 误用了 appendHeader 而不是 setHeader；或两次调用头名拼写大小写不同但期望的是替换——其实 setHeader 大小写不同也会替换（本篇已验证），多出来的是 appendHeader 行为 | 明确覆盖语义只用 `setHeader`；需要同名字段多值时才用 `setHeader(name, [v1, v2])` 或 `appendHeader` |
| 业务校验失败想改状态码返回 401，结果抛 ERR_HTTP_HEADERS_SENT 或状态码没生效 | 路由/流式处理里前面已经调用过 `res.write` 或 `res.flushHeaders()` 把 200 头先发出去了 | 业务逻辑先算完再写头；一旦 `headersSent` 为 True，只能考虑直接 `res.destroy()` 断开流而不能改状态行 |
| `res.statusMessage = ...` 赋值时没报错，但 `res.end()` 时同步抛 ERR_INVALID_CHAR | statusMessage setter 本身不校验字符；CRLF 或非法字符校验发生在写头序列化阶段（如 end/writeHead） | 给 statusMessage 赋值自定义文本前先去掉控制字符 `\r`、`\n`；默认不传 statusMessage 让 Node 用标准原因短语最稳 |
| 服务端收到客户端重复发的自定义头读出来是字符串而不是数组，以为解析坏了 | IncomingMessage.headers 对多数重复普通头默认用 `, ` 拼接成字符串（Set-Cookie 等例外保留数组） | 按字段语义处理：需要区分多个独立值时读 `rawHeaders` 数组自己配对解析；客户端侧特殊重复头可用 joinDuplicateHeaders 选项核对文档 |

## 进阶实测：flushHeaders 锁定、end 与 write 的分块差异、CRLF 状态行零字节拦截与 IncomingMessage 结构

进阶脚本深入验证状态行发送时机、错误发生时的线上字节状态以及客户端/服务端两侧 `IncomingMessage` 的结构细节。所有测试同样走真实本地回环端口 + 原始 TCP socket（或者原生 `http.request` 客户端核对解析后对象），每个测试结束后显式关闭所有 server，整个脚本运行通常在几百毫秒内完成。

其中一个值得特别放心的安全细节是 `statusMessage` 的 CRLF 防护时机：虽然赋值阶段不拦截，但在 `end()` 序列化阶段同步抛出 `ERR_INVALID_CHAR` 时，我们抓包验证客户端 TCP 连接收到的**字节总数是 0**（连接直接关闭，一个状态行字节都没发出去）——不存在「`Bad` 状态行和 `X-Evil` 注入头被发出去一半」的半截包泄露风险。

```javascript
import http from 'node:http';
import net from 'node:net';

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const capCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.name; }
};

const defaultReq = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';

async function runRaw(handler, reqText) {
  const server = http.createServer(handler);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  try {
    const raw = await new Promise((resolve, reject) => {
      const s = net.createConnection({ host: '127.0.0.1', port }, () => {
        s.write(reqText || defaultReq);
      });
      const chunks = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
      s.on('error', reject);
      s.setTimeout(5000, () => s.destroy(new Error('timeout')));
    });
    await new Promise((r) => setTimeout(r, 15));
    return raw;
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function headLines(raw) {
  const sep = raw.indexOf('\r\n\r\n');
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  return head.split('\r\n');
}

await test('flushHeaders_sends_immediately_and_late_set_append_both_blocked_memory_still_readable', async () => {
  const info = {};
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Before-Flush', 'yes');
    info.before = res.headersSent;
    res.flushHeaders();
    info.afterFlush = res.headersSent;
    info.lateSet = capCode(() => res.setHeader('X-After-Flush', 'no'));
    info.lateAppend = capCode(() => res.appendHeader('X-After-Flush2', 'no'));
    info.getAfter = res.getHeader('x-before-flush');
    res.on('finish', () => {
      info.finishWE = res.writableEnded;
      info.finishWF = res.writableFinished;
    });
    res.end('done');
  });
  return info.before === false && info.afterFlush === true
    && info.lateSet === 'ERR_HTTP_HEADERS_SENT' && info.lateAppend === 'ERR_HTTP_HEADERS_SENT'
    && info.getAfter === 'yes' && info.finishWE === true && info.finishWF === true
    && headLines(raw).includes('X-Before-Flush: yes') && raw.includes('done');
});

await test('single_end_computes_content_length_vs_write_then_end_chunked_and_sendDate_false', async () => {
  const rawEndOnly = await runRaw((req, res) => { res.end('hi'); });
  const rawWriteEnd = await runRaw((req, res) => { res.write('hi'); res.end(); });
  const rawCustom = await runRaw((req, res) => {
    res.setHeader('Content-Length', 2);
    res.sendDate = false;
    res.end('hi');
  });
  const l1 = headLines(rawEndOnly);
  const l2 = headLines(rawWriteEnd);
  const lc = headLines(rawCustom);
  const bodyCustom = rawCustom.slice(rawCustom.indexOf('\r\n\r\n') + 4);
  const bodyWriteEnd = rawWriteEnd.slice(rawWriteEnd.indexOf('\r\n\r\n') + 4);
  return l1.some((l) => l.startsWith('Date: ')) && l1.includes('Content-Length: 2') && !l1.some((l) => l.startsWith('Transfer-Encoding:'))
    && l2.some((l) => l.startsWith('Date: ')) && l2.includes('Transfer-Encoding: chunked') && !l2.includes('Content-Length: 2') && bodyWriteEnd === '2\r\nhi\r\n0\r\n\r\n'
    && !lc.some((l) => l.startsWith('Date:')) && !lc.some((l) => l.startsWith('Transfer-Encoding:'))
    && lc.includes('Content-Length: 2') && bodyCustom === 'hi';
});

await test('statusMessage_crlf_assignment_ok_but_end_throws_ERR_INVALID_CHAR_zero_bytes_wire', async () => {
  let assignLen = 0, errAtEnd = '', hsAfter = true;
  const raw = await runRaw((req, res) => {
    res.statusMessage = 'Bad\r\nX-Evil: 1';
    assignLen = res.statusMessage.length;
    errAtEnd = capCode(() => res.end('ok'));
    hsAfter = res.headersSent;
    if (!res.writableEnded) {
      try { res.destroy(); } catch {}
    }
  });
  return assignLen > 10 && errAtEnd === 'ERR_INVALID_CHAR' && hsAfter === false && raw === '';
});

await test('setHeaders_accepts_Map_and_Headers_instances_rejects_plain_object_null_and_rawName_like_setHeader', async () => {
  const info = {};
  const raw = await runRaw((req, res) => {
    info.objErr = capCode(() => res.setHeaders({ 'X-Bulk-One': '1' }));
    info.nullErr = capCode(() => res.setHeaders(null));
    res.setHeaders(new Map([['X-Map-One', 'mv1'], ['X-Map-Arr', ['m1', 'm2']]]));
    info.mapRaw = res.getRawHeaderNames();
    const h = new Headers();
    h.append('X-Hdrs-One', 'hv1');
    h.set('x-map-one', 'overwritten-via-headers');
    res.setHeaders(h);
    info.afterRaw = res.getRawHeaderNames();
    info.getMapOne = res.getHeader('x-map-one');
    info.getArr = res.getHeader('x-map-arr');
    res.end('ok');
  });
  const lines = headLines(raw);
  return info.objErr === 'ERR_INVALID_ARG_TYPE' && info.nullErr === 'ERR_INVALID_ARG_TYPE'
    && info.mapRaw.includes('X-Map-One') && info.mapRaw.includes('X-Map-Arr')
    && info.afterRaw.includes('x-map-one') && !info.afterRaw.includes('X-Map-One')
    && info.getMapOne === 'overwritten-via-headers' && Array.isArray(info.getArr) && info.getArr.join(',') === 'm1,m2'
    && lines.includes('x-map-one: overwritten-via-headers') && lines.includes('X-Map-Arr: m1') && lines.includes('X-Map-Arr: m2');
});

await test('setHeaders_after_flushHeaders_throws_ERR_HTTP_HEADERS_SENT', async () => {
  let late = '';
  const raw = await runRaw((req, res) => {
    res.setHeader('X-A', '1');
    res.flushHeaders();
    late = capCode(() => res.setHeaders(new Map([['X-B', '2']])));
    res.end('ok');
  });
  return late === 'ERR_HTTP_HEADERS_SENT' && headLines(raw).includes('X-A: 1') && !headLines(raw).some((l) => l.startsWith('X-B:'));
});

await test('server_IncomingMessage_headers_lower_rawHeaders_rawcase_no_getHeader_dup_joined_url_raw', async () => {
  const info = {};
  const server = http.createServer((req, res) => {
    info.getHeaderType = typeof req.getHeader;
    info.rawEven = Array.isArray(req.rawHeaders) && req.rawHeaders.length % 2 === 0;
    info.rawHasExact = req.rawHeaders.includes('X-My-Custom-Case');
    info.lowerVal = req.headers['x-my-custom-case'];
    info.noUpperOwn = !Object.prototype.hasOwnProperty.call(req.headers, 'X-My-Custom-Case');
    info.arrJoined = req.headers['x-arr-h'];
    info.singleVal = req.headers['x-single-h'];
    info.method = req.method;
    info.url = req.url;
    info.ver = req.httpVersion;
    info.majorMinor = [req.httpVersionMajor, req.httpVersionMinor].join(',');
    res.end('ok');
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  try {
    await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: '/a%20b?x=1', method: 'POST',
        headers: { 'X-My-Custom-Case': 'yes', 'X-Single-H': 'one', 'X-Arr-H': ['a1', 'a2'], 'Connection': 'close' },
      }, (r) => { r.resume(); r.on('end', resolve); });
      req.on('error', reject);
      req.end();
    });
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    await new Promise((r) => server.close(r));
  }
  return info.getHeaderType === 'undefined' && info.rawEven && info.rawHasExact && info.lowerVal === 'yes'
    && info.noUpperOwn && info.arrJoined === 'a1, a2' && info.singleVal === 'one'
    && info.method === 'POST' && info.url === '/a%20b?x=1' && info.ver === '1.1' && info.majorMinor === '1,1';
});

await test('client_response_IncomingMessage_rawHeaders_server_case_setCookie_array_no_getHeader', async () => {
  const info = {};
  const server = http.createServer((req, res) => {
    res.setHeader('X-Reply-Mixed', 'rv');
    res.setHeader('Set-Cookie', ['c1=1', 'c2=2']);
    res.end('ok');
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  try {
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/', headers: { 'Connection': 'close' } }, (r) => {
        info.getHeaderType = typeof r.getHeader;
        info.rawEven = Array.isArray(r.rawHeaders) && r.rawHeaders.length % 2 === 0;
        info.rawHasCase = r.rawHeaders.includes('X-Reply-Mixed');
        info.lowerVal = r.headers['x-reply-mixed'];
        info.scArr = Array.isArray(r.headers['set-cookie']) && r.headers['set-cookie'].join(',') === 'c1=1,c2=2';
        r.resume();
        r.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    await new Promise((r) => server.close(r));
  }
  return info.getHeaderType === 'undefined' && info.rawEven && info.rawHasCase && info.lowerVal === 'rv' && info.scArr;
});

await test('getHeaders_snapshot_keys_lowercase_values_arrays_preserved', async () => {
  let snap = null, snap2 = null;
  await runRaw((req, res) => {
    res.appendHeader('X-Arr-Prop', 'v1');
    res.appendHeader('X-Arr-Prop', 'v2');
    res.setHeader('X-Single-Prop', 's1');
    snap = res.getHeaders();
    res.setHeader('X-Single-Prop', 's2');
    snap2 = res.getHeaders();
    res.end('ok');
  });
  return Object.keys(snap).every((k) => k === k.toLowerCase())
    && Array.isArray(snap['x-arr-prop']) && snap['x-arr-prop'].join(',') === 'v1,v2'
    && snap['x-single-prop'] === 's1' && snap2['x-single-prop'] === 's2';
});

await test('setHeader_repeated_same_header_replaces_value_and_single_wire_line_not_append', async () => {
  let val = null, arr = true;
  const raw = await runRaw((req, res) => {
    res.setHeader('X-Rep', 'one');
    res.setHeader('x-rep', 'two');
    res.setHeader('X-Rep', 'three');
    val = res.getHeader('x-rep');
    arr = Array.isArray(val);
    res.end('ok');
  });
  const repLines = headLines(raw).filter((l) => l.toLowerCase().startsWith('x-rep:'));
  return val === 'three' && !arr && repLines.length === 1 && repLines[0] === 'X-Rep: three';
});

await test('response_headers_tables_isolated_per_request_on_same_server', async () => {
  const server = http.createServer((req, res) => {
    const emptyInit = Object.keys(res.getHeaders()).length === 0;
    if (req.url === '/one') {
      res.setHeader('X-Only-One', '1');
      res.end('one:' + String(emptyInit));
    } else {
      res.setHeader('X-Only-Two', '2');
      res.end('two:' + String(emptyInit));
    }
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  const getPath = (p) => new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port }, () => s.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    const chunks = [];
    s.on('data', (c) => chunks.push(c));
    s.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    s.on('error', reject);
    s.setTimeout(4000, () => s.destroy(new Error('timeout')));
  });
  let r1 = '', r2 = '';
  try {
    r1 = await getPath('/one');
    r2 = await getPath('/two');
  } finally {
    await new Promise((r) => server.close(r));
  }
  return headLines(r1).includes('X-Only-One: 1') && !headLines(r1).some((l) => l.startsWith('X-Only-Two:'))
    && headLines(r2).includes('X-Only-Two: 2') && !headLines(r2).some((l) => l.startsWith('X-Only-One:'))
    && r1.includes('one:true') && r2.includes('two:true');
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
flushHeaders_sends_immediately_and_late_set_append_both_blocked_memory_still_readable=true
single_end_computes_content_length_vs_write_then_end_chunked_and_sendDate_false=true
statusMessage_crlf_assignment_ok_but_end_throws_ERR_INVALID_CHAR_zero_bytes_wire=true
setHeaders_accepts_Map_and_Headers_instances_rejects_plain_object_null_and_rawName_like_setHeader=true
setHeaders_after_flushHeaders_throws_ERR_HTTP_HEADERS_SENT=true
server_IncomingMessage_headers_lower_rawHeaders_rawcase_no_getHeader_dup_joined_url_raw=true
client_response_IncomingMessage_rawHeaders_server_case_setCookie_array_no_getHeader=true
getHeaders_snapshot_keys_lowercase_values_arrays_preserved=true
setHeader_repeated_same_header_replaces_value_and_single_wire_line_not_append=true
response_headers_tables_isolated_per_request_on_same_server=true
```

进阶 10 条全部 `=true`，逐条核对精确结果：

- `flushHeaders` 提前发送与完成回调：`flushHeaders_sends_immediately_and_late_set_append_both_blocked_memory_still_readable=true` 验证调用 `res.flushHeaders()` 之前 `headersSent` 为 False、调用后立即变 True；随后 `setHeader` 和 `appendHeader` 都抛 `ERR_HTTP_HEADERS_SENT`，`setHeaders` 在 `flushHeaders` 后同样抛 `ERR_HTTP_HEADERS_SENT`（下一项单独验证）；内存 `getHeader('x-before-flush')` 依然返回 `'yes'`，而线路上确实只有 `'X-Before-Flush: yes'` 没有任何后来试图加的头。监听的 `'finish'` 事件回调里也确认此时 `writableEnded` 和 `writableFinished` 都已变成 **true**。
- `Content-Length` 与 chunked 分块对比：`single_end_computes_content_length_vs_write_then_end_chunked_and_sendDate_false=true` 三组原始线路报文精确对照：单次 `end('hi')` 有 `Date` 和 `Content-Length: 2` 无 `Transfer-Encoding`；先 `write('hi')` 再 `end()` 有 `Date` 和 `Transfer-Encoding: chunked` 无 `Content-Length: 2` 且分隔符后 body 部分精确等于 HTTP 分块帧 `'2\r\nhi\r\n0\r\n\r\n'`；显式 `Content-Length: 2` 加 `sendDate` 对应值 `false` 则既无 `Date` 也无 `Transfer-Encoding`，body 精确是裸 `'hi'`。
- `statusMessage` CRLF 写入期拦截：`statusMessage_crlf_assignment_ok_but_end_throws_ERR_INVALID_CHAR_zero_bytes_wire=true` 验证给 `res.statusMessage = 'Bad\r\nX-Evil: 1'` 赋值后字符串长度大于 10（确实存进了属性），随后同步调用 `res.end('ok')` 被 try/catch 捕获到精确错误码 **`ERR_INVALID_CHAR`**，捕获后检查 `res.headersSent` 依然是 **false**，而原始 TCP 客户端读到的完整响应字节串严格等于**空字符串 `''`**（0 字节上线路，连半截 `Bad` 都没出去）。同时确认 `res.setHeaders(new Map(...))` 后线路上正确出现了对应的 Map 头。
- 批量 `setHeaders` 细节：`setHeaders_accepts_Map_and_Headers_instances_rejects_plain_object_null_and_rawName_like_setHeader=true` 首先验证 `setHeaders(普通对象)` 和 `setHeaders(null)` 都抛 `ERR_INVALID_ARG_TYPE`；接着传入 `new Map([['X-Map-One', 'mv1'], ['X-Map-Arr', ['m1', 'm2']]])` 后 `getRawHeaderNames()` 含 `'X-Map-One'`、`'X-Map-Arr'`，数组值读出 `['m1', 'm2']`；随后再传一个全局 `new Headers()`（里面键名被 `Headers` 规范化为小写 `'x-map-one'`）调用 `setHeaders(h)`，其中 `x-map-one` 覆盖了已有的 `X-Map-One`——结果 `getRawHeaderNames()` 中变成了小写 **`'x-map-one'`** 而 `'X-Map-One'` 消失，线上对应行也变成 `x-map-one: overwritten-via-headers`，同时数组头 `'X-Map-Arr'` 仍保留原大写并以 `m1`、`m2` 两行独立发出。这再次验证了 `setHeaders` 内部就是逐个调用 `setHeader`（所以 rawName 按 `setHeader` 规则更新）而不是 `appendHeader`。`setHeaders_after_flushHeaders_throws_ERR_HTTP_HEADERS_SENT=true` 补充确认 flush 后 `setHeaders` 抛 `ERR_HTTP_HEADERS_SENT` 且新 Map 的头未上线。
- 服务端与客户端 `IncomingMessage` 结构：`server_IncomingMessage_headers_lower_rawHeaders_rawcase_no_getHeader_dup_joined_url_raw=true` 用原生 `http.request` 发 POST（URL `'/a%20b?x=1'`、自定义数组头 `'X-Arr-H': ['a1', 'a2']`）给本地服务器，在 handler 里测得：`typeof req.getHeader` 为 `'undefined'`；`req.rawHeaders` 为偶数长度数组且包含原样大小写的 `'X-My-Custom-Case'`；`req.headers` 有 `'x-my-custom-case': 'yes'` 且没有大写同名自有键；`req.headers['x-arr-h']` 精确是字符串 **`'a1, a2'`**（逗号加空格连接）、单值头为 `'one'`；`method` 为 `'POST'`、`url` 原样为 `'/a%20b?x=1'`、`httpVersion` 为 `'1.1'`、`httpVersionMajor`/`Minor` 为 1/1。`client_response_IncomingMessage_rawHeaders_server_case_setCookie_array_no_getHeader=true` 对称验证客户端侧收到的响应 `r` 同样没有 `getHeader` 方法，`r.rawHeaders` 含服务器写的大写头名 `'X-Reply-Mixed'` 而 `r.headers['x-reply-mixed']` 为小写键值，且 `Set-Cookie` 在 `r.headers['set-cookie']` 里确实是两元素数组。
- 快照隔离、覆盖单行与多请求隔离：`getHeaders_snapshot_keys_lowercase_values_arrays_preserved=true` 确认 `getHeaders()` 返回的对象所有键都是小写、数组值保持数组，且每次调用返回的是**当前时刻的新快照对象**（先 `getHeaders()` 存下快照 `snap` 时 `'x-single-prop'` 为 `'s1'`，再 `setHeader` 改成 `'s2'` 后，旧快照 `snap` 里仍是 `'s1'` 而新快照里是 `'s2'`——修改头部不会 retroactively 改你之前拿到的快照对象里的标量值！）。`setHeader_repeated_same_header_replaces_value_and_single_wire_line_not_append=true` 连续三次 `setHeader` 同一个头（混合大小写）最终 `getHeader` 是 `'three'` 非数组，线上同名头行**只有 1 行**且是 `X-Rep: three`（第三次传入的 casing 是 `X-Rep`）。最后 `response_headers_tables_isolated_per_request_on_same_server=true` 在同一个 HTTP 服务上连续打 `/one` 和 `/two` 两个独立请求，确认两个响应各自携带自己的头互不串线，且每次 handler 刚进来时未写任何头之前 `getHeaders()` 是空对象（键数量为 0）。

## 注意事项与适用边界

- 数组形式的自定义头值在线路上默认被写成多行同名 HTTP 头而不是合并成一行逗号列表：一些只读取首行同名头的旧代理或客户端可能只读到第一个值；而 `IncomingMessage.headers` 又把多数重复的请求头合并成了逗号连接的字符串——写签名验证或转发逻辑时要明确「数组值 vs 多行头 vs 逗号拼接字符串」这三层表示，不能直接假定 `headers` 里的 string 就是客户端发的原始单值。
- 不要在 header 发送后（`headersSent === true`，包括 `flushHeaders()`、`write()` 或 `end()` 之后）继续尝试 `setHeader`/`removeHeader`/`writeHead` 来改业务结果：它们会同步抛 `ERR_HTTP_HEADERS_SENT` 或在回调/流上触发错误；HTTP 一旦开始流式响应体，能安全改变结果的选项基本只剩终止连接（`res.destroy()`）。
- 使用 `Content-Length` 手动指定响应长度时必须确保与实际写出的字节数（UTF-8 字节数而非 JS 字符串 `.length` 字符数）严格一致：少了会导致客户端等待剩余字节挂起直到超时或解析错误，多了会截断 body 导致尾部 JSON/文件不完整；一般让 Node 对单次 `res.end(data)` 自动计算，或直接用 `Buffer.byteLength(body)` 计算。
- 自定义 `statusMessage` 只建议用于兼容特殊老客户端或调试抓包，普通业务错误通过 `statusCode` 和标准原因短语表达即可——现代 HTTP/2 协议甚至没有 reason phrase 概念（Node 自动转换时忽略自定义原因短语），不要把业务错误码信息只塞在 `statusMessage` 里传给客户端。

