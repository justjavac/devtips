---
title: Node inspector/promises 会话状态机、对象句柄与错误码解析
slug: node-inspector-promises-session-post-lifecycle-errors
summary: 实测 inspector/promises 的导出引用陷阱、post 状态机与协议错误码解析法。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-09'
publishedAt: '2026-08-09'
tags:
- nodejs
- inspector
- cdp
- debugging
- promises
---

在 Node.js 里用 `node:inspector/promises` 写进程内诊断客户端，关键不只是会调 `Runtime` 命令，而是认清哪些导出没 Promise 化、会话怎么抛错、远程句柄何时失效以及异常走 resolve 还是 reject。

本机 Node.js v26.13.1 实测 `node:inspector/promises` 的 ESM 命名空间有 11 个导出键，只有 `Session` 换成 Promise 版子类（`post` 返回原生 `Promise`），顶层 `open`、`close`、`url`、`console` 与域辅助对象和回调版 `node:inspector` 是同一引用。头号安全红线：`ip.open === inspector.open` 为真，调 `ip.open` 会真实监听 TCP 端口，`ip.waitForDebugger` 会阻塞。因此脚本和核心代码**绝不调用 `open`、`close`、`waitForDebugger`**（只测引用相等与 `typeof`），只用 `new ip.Session()` 加 `s.connect()` 走进程内管道——不开 TCP 端口，结束时 `finally` 调 `s.disconnect()` 即自然退出。

会话状态机混用三种风格：`s.connect()` 同步返回 `undefined`，重复 `connect()` 同步 throw（`ERR_INSPECTOR_ALREADY_CONNECTED`）；`s.disconnect()` 幂等返回 `undefined`，断开后 `post` 返回 Promise 异步 reject（`ERR_INSPECTOR_NOT_CONNECTED`）。协议命令错误的外壳码又是 `ERR_INSPECTOR_COMMAND`，区分原因得看 `e.message` 里 `Inspector error <负数CDP码>: <说明>` 前缀。

另一处致命混淆是两条异常通道：协议层错误（方法不存在、参数不符、句柄失效）让 `.post` **reject**；被求值的 JS 自己抛 `RangeError` 或 `ReferenceError` 时 `.post` 却**正常 resolve**，错误在 `exceptionDetails` 字段里！只写 `try/catch` 抓 JS 异常会全漏。与讲回调版 `Session`、回调 `.post`、`sideEffect` 和 `Profiler` 采样的专文划清边界：本篇不展开 `Profiler`、不讲回调，也不用易受本进程其他 `console` 调用干扰的 `consoleAPICalled` 推送时序做断言。

## 操作与核心参数

这段 ESM 核心代码只用 `new ip.Session()` 与 `s.connect()` 建立纯进程内会话（不调用 `ip.open` 等开端口函数），`finally` 里兜底 `s.disconnect()` 保证进程自然退出。代码先验证 `ip.open` 同引用、`ip.url()` 非 Promise，再演示空响应、`6*7` 求值、属性枚举以及释放句柄后重用旧 `objectId` 触发的 `-32000` 协议错误。

后半段对比 JS 异常通道：求值抛 `RangeError` 的表达式后读取 `exceptionDetails.text` 与 `description` 第一行并清理异常句柄，再捕获不存在方法的 reject。最后演示断开后 `post` 拒绝与同一实例重连恢复。打印全是固定 ASCII 标签，跨轮逐字节一致。

```javascript
import * as ip from 'node:inspector/promises';
import inspectorCb from 'node:inspector';

const lines = [];
const s = new ip.Session();
s.connect();
try {
  lines.push('open_shared_ref: ' + (ip.open === inspectorCb.open));
  lines.push('url_is_promise: ' + (ip.url() instanceof Promise));
  lines.push('enable_keys: ' + Object.keys(await s.post('Runtime.enable')).length);
  lines.push('eval_6x7: ' + (await s.post('Runtime.evaluate', { expression: '6*7', returnByValue: true })).result.value);
  const oid = (await s.post('Runtime.evaluate', { expression: '({alpha: 1, beta: 2})', returnByValue: false })).result.objectId;
  const props = await s.post('Runtime.getProperties', { objectId: oid, ownProperties: true });
  lines.push('obj_prop_names: ' + props.result.map(p => p.name).sort().join(','));
  await s.post('Runtime.releaseObject', { objectId: oid });
  try {
    await s.post('Runtime.getProperties', { objectId: oid, ownProperties: true });
    lines.push('after_release: NO_ERROR');
  } catch (e) {
    const m = /^Inspector error (-?\d+): ([\s\S]*)$/.exec(e.message);
    lines.push('after_release_err: ' + e.code + ' cdp=' + (m && m[1]));
  }
  const ex = await s.post('Runtime.evaluate', { expression: 'throw new RangeError("range_tag_99");', returnByValue: true });
  lines.push('js_throw_resolved_text: ' + ex.exceptionDetails.text);
  lines.push('js_throw_first_line: ' + String(ex.exceptionDetails.exception.description || '').split('\n')[0]);
  if (ex.result && typeof ex.result.objectId === 'string') {
    await s.post('Runtime.releaseObject', { objectId: ex.result.objectId });
  }
  try {
    await s.post('NoSuchDomainZZ.missingZZ', {});
  } catch (e) {
    lines.push('unknown_method_code: ' + e.code);
  }
  s.disconnect();
  try {
    await s.post('Runtime.enable');
  } catch (e) {
    lines.push('after_disconnect_post: ' + e.code + '|' + e.message);
  }
  s.connect();
  const re = await s.post('Runtime.evaluate', { expression: '40+2', returnByValue: true });
  lines.push('reconnect_eval: ' + re.result.value);
} finally {
  s.disconnect();
}
process.stdout.write(lines.join('\n') + '\n');
```

| 本机 Node.js v26.13.1 实测行为 | 签名与返回形式 | 本机 Node.js v26.13.1 实测行为 |
|---|---|---|
| 顶层导出 `open`/`close`/`url` | 与 `node:inspector` 同一函数引用，未 Promise 化 | `ip.open === inspector.open` 为真；调用 `ip.open` 会真实监听 TCP 端口，脚本中严禁调用 |
| `new ip.Session()` 与 `connect` | 继承回调版 `Session`，`connect()` 无参返回 undefined | `s.connect()` 走进程内通道不开端口；实例对 `ip.Session` 和回调版 `Session` 的 `instanceof` 均为真 |
| `Session.prototype.post` | 原型自有方法，`post.length` 为 3 | 1 或 2 个参数调用都返回原生 Promise；原型自有键只有 `constructor,post` 两项 |
| `Runtime.evaluate` 的 `returnByValue` | 布尔选项，省略时默认对原始值仍给 `.value` | 为 true 时对象直接序列化进 `.value` 且无 `objectId`；为 false 时对象只给 `objectId` 而无 `.value` 键 |
| `Runtime.getProperties` | 参数含字符串 `objectId` 与 `ownProperties` | 成功 resolve 含属性描述符数组；句柄已释放则 reject，错误码 `ERR_INSPECTOR_COMMAND` 内嵌 CDP 码 -32000 |
| `releaseObject` 与 `releaseObjectGroup` | 分别按 `objectId` 或 `objectGroup` 释放句柄 | 均返回空对象 `{}`；`releaseObject` 只释放单枚句柄不级联子句柄，`releaseObjectGroup` 一次作废整组句柄 |
| `Runtime.evaluate` 内 JS 抛异常 | 调用 Promise 正常 resolve 而非 reject | 返回对象带 `exceptionDetails`（`text` 为 `'Uncaught'`），需手动检查该字段取异常 |

## 进程内安全诊断工具批量求值与句柄回收场景

设想你要给 Node.js 后端服务写一个**进程内自检诊断模块**：不对外暴露 9229 调试端口，而是在进程内部创建 `node:inspector/promises` 的 `Session`，用 `s.connect()` 通过 CDP 协议在当前进程求值只读诊断表达式（如读取功能开关计数），汇总成 JSON 给内部健康检查接口。第一原则是只用进程内会话：别为了“方便别人 attach”顺手调 `await ip.open(9229)`——`ip.open` 与回调版是同一个函数，调用即在本机监听 TCP 端口；也别对 `ip.url()` 直接链式 `.then()`，未开端口时它同步返回 `undefined` 而非 Promise。`s.connect()` 本身同步返回 `undefined`，直接调用即可。

第二原则是管好句柄生命周期，别让诊断代码自己撑大内存。对原始数字、字符串或能安全序列化的快照优先传 `returnByValue: true`：CDP 直接把结果放进 `result.value`，连 `objectId` 都不生成（实测 `({a: 7})` 在该选项下拿到 `.value.a === 7` 且无 `objectId`），用完无需释放。只有必须遍历属性描述符或读原型结构而传 `returnByValue: false` 时才拿句柄。此时给同一诊断批次所有 `Runtime.evaluate` 传同一个 `objectGroup`（如按请求 ID 命名），结束时调一次 `Runtime.releaseObjectGroup` 整组释放——实测这比只对根对象调 `releaseObject` 可靠，因为 `releaseObject` 不级联释放子句柄，而 `releaseObjectGroup` 对从未用过的组名也返回 `{}` 不报错，很适合放 `finally`。

第三原则是写对三层错误的分支。连接管理先维护布尔状态，未连接才调 `connect()`（重复调同步抛 `ERR_INSPECTOR_ALREADY_CONNECTED`），释放时放心调幂等 `disconnect()`；断开后 `post` 以 Promise reject 抛 `ERR_INSPECTOR_NOT_CONNECTED`（消息 `'Session is not connected'`），同一实例可重新 `connect()` 复用（实测重连后求值 `'40+2'` 得 42）。在 `.post` 的 `catch` 里先认 `e.code === 'ERR_INSPECTOR_COMMAND'` 判断协议错误，再用正则从 `message` 提取数字码：`-32601` 方法不存在、`-32602` 参数类型不符协议 schema（如 `objectId` 传成数字）、`-32000` 运行期通用错（典型如句柄已释放，detail 为 `'Could not find object with given id'`）。`Runtime.evaluate` resolve 后**立刻检查 `exceptionDetails`**：非空说明被求值 JS 抛了异常（`text` 为 `'Uncaught'`），只取 `className` 与 `description` 第一行（用换行转义符 `\n` 切分）做摘要，别把含随机路径行号的完整堆栈写进断言。并发批量请求用 `Promise.all` 或 `Promise.allSettled`，协议层按请求 `id` 配对不会串位。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import * as ip from 'node:inspector/promises';
import inspectorCb from 'node:inspector';

const results = [];

{
  let ok = false;
  try {
    const keys = Object.keys(ip).sort().join(',');
    const typesOk = [typeof ip.open, typeof ip.close, typeof ip.waitForDebugger].every(t => t === 'function')
      && [typeof ip.console, typeof ip.DOMStorage, typeof ip.Network].every(t => t === 'object')
      && typeof ip.Session === 'function';
    ok = keys === 'DOMStorage,Network,NetworkResources,Session,close,console,default,open,url,waitForDebugger'
      && typesOk && ip.Session !== inspectorCb.Session;
  } catch { ok = false; }
  results.push(['exports_keys_and_promise_boundary', ok]);
}

{
  let ok = false;
  try {
    const same = [
      ip.open === inspectorCb.open,
      ip.close === inspectorCb.close,
      ip.url === inspectorCb.url,
      ip.console === inspectorCb.console,
      ip.DOMStorage === inspectorCb.DOMStorage,
      ip.Network === inspectorCb.Network,
      ip.NetworkResources === inspectorCb.NetworkResources,
    ];
    ok = same.every(x => x === true) && 'default' in ip;
  } catch { ok = false; }
  results.push(['top_level_exports_same_refs', ok]);
}

{
  let ok = false;
  try {
    const u = ip.url();
    ok = u === undefined && (u instanceof Promise) === false && typeof u === 'undefined';
  } catch { ok = false; }
  results.push(['url_sync_not_promise', ok]);
}

{
  let ok = false;
  const s = new ip.Session();
  try {
    const protoOwn = Object.getOwnPropertyNames(ip.Session.prototype).sort().join(',');
    const pd = Object.getOwnPropertyDescriptor(ip.Session.prototype, 'post');
    ok = Object.getPrototypeOf(ip.Session) === inspectorCb.Session
      && Object.getPrototypeOf(ip.Session.prototype) === inspectorCb.Session.prototype
      && protoOwn === 'constructor,post'
      && pd.writable === true && pd.enumerable === true && pd.configurable === true
      && ip.Session.length === 0
      && s instanceof ip.Session && s instanceof inspectorCb.Session
      && ('connect' in s) && ('disconnect' in s)
      && !Object.prototype.hasOwnProperty.call(s, 'connect');
  } catch { ok = false; } finally {
    s.disconnect();
  }
  results.push(['session_inheritance_proto_shape', ok]);
}

const s = new ip.Session();
try {
  {
    let ok = false;
    try {
      const ret = s.connect();
      const p = s.post('Runtime.enable');
      const rEn = await p;
      const r42 = await s.post('Runtime.evaluate', { expression: '6*7', returnByValue: true });
      ok = ret === undefined && p instanceof Promise && p.constructor === Promise
        && s.post.length === 3 && Object.keys(rEn).length === 0
        && Object.keys(r42.result).sort().join(',') === 'description,type,value'
        && r42.result.type === 'number' && r42.result.value === 42 && r42.result.description === '42';
    } catch { ok = false; }
    results.push(['post_native_promise_and_connect_ret', ok]);
  }

  {
    let ok = false;
    try {
      let syncThrew = false;
      let e = null;
      try { s.connect(); } catch (err) { syncThrew = true; e = err; }
      const after = await s.post('Runtime.evaluate', { expression: '2+3', returnByValue: true });
      ok = syncThrew && e instanceof Error && e.constructor.name === 'Error'
        && e.code === 'ERR_INSPECTOR_ALREADY_CONNECTED'
        && e.message === 'The inspector session is already connected'
        && after.result.value === 5;
    } catch { ok = false; }
    results.push(['connect_twice_sync_throw_still_conn', ok]);
  }

  {
    let ok = false;
    try {
      const d1 = s.disconnect();
      const d2 = s.disconnect();
      let syncThrew = false;
      let p = null;
      try { p = s.post('Runtime.enable'); } catch { syncThrew = true; }
      let eInfo = '';
      try { await p; } catch (e) { eInfo = e.code + '|' + e.message; }
      s.connect();
      const re = await s.post('Runtime.evaluate', { expression: '40+2', returnByValue: true });
      ok = d1 === undefined && d2 === undefined && !syncThrew && p instanceof Promise
        && eInfo === 'ERR_INSPECTOR_NOT_CONNECTED|Session is not connected'
        && re.result.value === 42;
    } catch { ok = false; }
    results.push(['disconnect_idempotent_reject_reconnect', ok]);
  }

  {
    let ok = false;
    try {
      const r1 = await s.post('Runtime.evaluate', { expression: '21*2' });
      const r2 = await s.post('Runtime.evaluate', { expression: '({a: 7})', returnByValue: true });
      const r3 = await s.post('Runtime.evaluate', { expression: '({a: 7})', returnByValue: false });
      const oid = r3.result.objectId;
      const rel = await s.post('Runtime.releaseObject', { objectId: oid });
      ok = r1.result.type === 'number' && r1.result.value === 42 && !('objectId' in r1.result)
        && r2.result.value && r2.result.value.a === 7 && !('objectId' in r2.result)
        && Object.keys(r2.result).sort().join(',') === 'type,value'
        && r3.result.type === 'object' && !('value' in r3.result) && typeof oid === 'string' && oid.length > 0
        && Object.keys(rel).length === 0;
    } catch { ok = false; }
    results.push(['eval_return_by_value_shapes', ok]);
  }

  {
    let ok = false;
    try {
      const conc = await Promise.all([3, 4, 5, 6, 7, 8].map(n =>
        s.post('Runtime.evaluate', { expression: n + '*' + n, returnByValue: true })));
      const mixed = await Promise.all([
        s.post('Runtime.evaluate', { expression: '1+1', returnByValue: true }),
        s.post('Runtime.enable'),
        s.post('Runtime.evaluate', { expression: '10-2', returnByValue: true }),
      ]);
      ok = conc.map(r => r.result.value).join(',') === '9,16,25,36,49,64'
        && mixed[0].result.value === 2 && Object.keys(mixed[1]).length === 0 && mixed[2].result.value === 8;
    } catch { ok = false; }
    results.push(['concurrent_post_multiplex_order', ok]);
  }
} finally {
  s.disconnect();
}

{
  let ok = false;
  const s1 = new ip.Session();
  const s2 = new ip.Session();
  try {
    s1.connect();
    s2.connect();
    s2.disconnect();
    let e2 = '';
    try { await s2.post('Runtime.enable'); } catch (e) { e2 = e.code; }
    const r1 = await s1.post('Runtime.evaluate', { expression: '1+1', returnByValue: true });
    ok = e2 === 'ERR_INSPECTOR_NOT_CONNECTED' && r1.result.value === 2;
  } catch { ok = false; } finally {
    s1.disconnect();
    s2.disconnect();
  }
  results.push(['two_sessions_independent_lifecycle', ok]);
}

const keys = results.map(r => r[0]);
if (results.length !== 10 || new Set(keys).size !== 10 || !results.every(r => r[1] === true)) {
  for (const [k, v] of results) if (!v) process.stderr.write('FAIL ' + k + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_keys_and_promise_boundary=true
top_level_exports_same_refs=true
url_sync_not_promise=true
session_inheritance_proto_shape=true
post_native_promise_and_connect_ret=true
connect_twice_sync_throw_still_conn=true
disconnect_idempotent_reject_reconnect=true
eval_return_by_value_shapes=true
concurrent_post_multiplex_order=true
two_sessions_independent_lifecycle=true
```

![Node inspector/promises 会话状态机、对象句柄与错误码解析 终端实测输出截图](/images/node-inspector-promises-session-post-lifecycle-errors-output.png)

前三组 `exports_keys_and_promise_boundary=true`、`top_level_exports_same_refs=true` 与 `url_sync_not_promise=true` 揭露导出身份。`Object.keys(ip).sort().join(',')` 精确等于 `'DOMStorage,Network,NetworkResources,Session,close,console,default,open,url,waitForDebugger'`（11 键）。`ip.open`、`ip.close`、`ip.url`、`ip.console`、`ip.DOMStorage`、`ip.Network`、`ip.NetworkResources` 与 `inspectorCb` 对应属性做 `===` **七项全为真**！`typeof ip.open`、`ip.close`、`ip.waitForDebugger` 是 `'function'`，`typeof ip.console`、`ip.DOMStorage`、`ip.Network` 是 `'object'`，而 `ip.Session !== inspectorCb.Session`——`/promises` 只替换 `Session` 类，其余原样转发，所以 `ip.open` 绝不是 Promise 化包装，绝不能 `await ip.open()`。`ip.url()` 在未开端口时同步返回 `undefined`，`u instanceof Promise` 为假、类型为 `'undefined'`。

第 4、5 组 `session_inheritance_proto_shape=true` 与 `post_native_promise_and_connect_ret=true` 说明类结构与 `post`。`Object.getPrototypeOf(ip.Session) === inspectorCb.Session` 和原型层比较都为真——直接继承回调版 `Session` 构造器与原型。`ip.Session.prototype` 自有键只有 `'constructor,post'`，`post` 的 `writable`、`enumerable`、`configurable` 描述符全为真，`ip.Session.length` 为 0；`connect`/`disconnect` 在父类原型上（`'connect' in s` 真而 `s` 无该自有属性）。实例同时满足 `s instanceof ip.Session` 与 `s instanceof inspectorCb.Session`（要区分版本请判前者而非只判后者）。`s.connect()` 返回 `undefined`，`s.post.length` 为 **3**（声明 3 个形参兼容回调入口），但 1 参 `s.post('Runtime.enable')` 和 2 参 `s.post('Runtime.evaluate', ...)` 都返回原生 Promise（`instanceof` 和构造器均检查为 `Promise`）。`Runtime.enable` resolve 0 键 `{}`；`'6*7'` 带 `returnByValue: true` 的 `result` 键为 `'description,type,value'`，`value` 为数值 `42`、`description` 为字符串 `'42'`。

第 6、7 组 `connect_twice_sync_throw_still_conn=true` 和 `disconnect_idempotent_reject_reconnect=true` 描绘状态机三种风格。已连接再调 `s.connect()` 在同步 `try/catch`（无 `await`）即捕获：`e instanceof Error`、`constructor.name` 为 `'Error'`，`code` 为 `'ERR_INSPECTOR_ALREADY_CONNECTED'`，`message` 精确为 `'The inspector session is already connected'`（无句号），且原连接未断——随后求值 `'2+3'` 得 5。`disconnect()` 连续两次都返回 `undefined`（幂等）；断开后调 `s.post('Runtime.enable')` 创建时**不抛同步异常**而是返回原生 Promise，随后 `await` 异步 reject 得到 `code` 为 `'ERR_INSPECTOR_NOT_CONNECTED'`、`message` 精确为 `'Session is not connected'`。对同一个 `s` 再 `s.connect()` 后求值 `'40+2'` 得 `.value === 42`——`disconnect` 非销毁，实例支持断开重连循环。

第 8、9 组 `eval_return_by_value_shapes=true` 与 `concurrent_post_multiplex_order=true` 验证 `returnByValue` 形态与并发路由。不传 `returnByValue` 求值 `'21*2'` 时，结果 `type` 为 `'number'`、`value` 为 42 且 `'objectId' in result` 为假——原始值默认就带 `.value` 而无句柄。对象 `'({a: 7})'` 传 `returnByValue: true` 时 `.result.value.a` 为 7、无 `objectId`、自有键为 `'type,value'`；改传 `false` 则 `type` 为 `'object'`、无 `'value'` 键、有非空字符串 `objectId`（我们随即 `releaseObject` 释放，返回 0 键 `{}`）。并发 `Promise.all` 同时发 6 个平方表达式按输入顺序拿到 `9,16,25,36,49,64`，再混发加法、`Runtime.enable`、减法依次得到 2、空对象 `{}`、8——协议按请求 `id` 精确配对响应，无需任何计时器即可多路复用。

第 10 组 `two_sessions_independent_lifecycle=true` 验证多会话独立：同进程 `new` 出 `s1`、`s2` 并都 `connect()` 后只对 `s2` 调 `disconnect()`，此时对 `s2` 调 `.post` 拒绝 `ERR_INSPECTOR_NOT_CONNECTED`，而 `s1` 完全照常求值 `'1+1'` 得 2。两个会话各自维护独立的进程内连接状态，互不误伤；脚本在两个会话的 `finally` 中都调用 `disconnect()`，保证事件循环清空、进程退出码 0。

## 常见报错与排查对照

下面这张表按触发场景、错误外壳与底层数字码或字段位置对照 inspector/promises 的典型失败，特别提醒区分解析 Promise 拒绝与读取求值异常详情。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `ip.open` 后进程挂起或暴露端口 | 顶层 open 未 Promise 化，与回调版同一函数，调用即监听 TCP | 删除 `ip.open` 调用，改用 `new ip.Session()` 加 `s.connect()` 走进程内连接 |
| `await s.connect()` 写成连续重连逻辑 | 对已连接实例重复 `connect` 同步抛 `ERR_INSPECTOR_ALREADY_CONNECTED` | 维护连接状态布尔标志，只在未连接时调一次 `connect()` |
| 断开后调 `.post` 报 `ERR_INSPECTOR_NOT_CONNECTED` | 会话已 `disconnect`，消息为 Session is not connected | 在 `try { await p } catch` 中处理 Promise reject，必要时重新 `s.connect()` |
| `e.code` 都是 ERR_INSPECTOR_COMMAND 分不清原因 | 方法不存在、参数非法、句柄失效共用一个 Node 错误码 | 用正则从 `e.message` 提取 -32601、-32602、-32000 等 CDP 数字码再分支 |
| 用户 JS 抛错时外层 `catch` 完全没触发 | 求值代码运行时异常让 `.post` resolve 而非 reject | 每次 `Runtime.evaluate` 后检查 `exceptionDetails` 字段是否存在 |
| 打印或比较完整 `description` 跨轮次不一致 | 完整描述尾部附带含路径和内部行号的 V8 调用栈 | 只取 `String(description).split('\n')[0]` 首行或只断言异常类名 |
| 释放根 `objectId` 后子对象句柄还能用 | `releaseObject` 只删指定句柄条目，不级联释放子句柄 | 同一批次求值指定统一 `objectGroup`，结束时用 `releaseObjectGroup` 批清 |

## 协议数字码提取、句柄失效与双异常通道

进阶脚本把 `-32601`、`-32602`、`-32000` 三类协议错误统一用正则解出数字码与 detail，对比状态机错误外壳，实测 JS 异常的 `exceptionDetails` 结构，以及 `objectGroup` 批释放、并发 `allSettled` 路由和子句柄独立性。

所有拒绝都在内部 `try { await ... } catch` 捕获或用 `Promise.allSettled` 接管，会话实例全部在 `finally` 中断开，无计时器残留，进程秒退且 stderr 零字节。

```javascript
import * as ip from 'node:inspector/promises';
import inspectorCb from 'node:inspector';

const reProto = /^Inspector error (-?\d+): ([\s\S]*)$/;

function parseProto(e) {
  const m = reProto.exec(e.message || '');
  return {
    ctor: e.constructor.name,
    instErr: e instanceof Error,
    code: e.code,
    ownKeys: Object.keys(e).sort().join(','),
    cdp: m ? Number(m[1]) : null,
    detail: m ? m[2] : '',
  };
}

async function captureReject(fn) {
  let p = null;
  let syncThrew = false;
  try { p = fn(); } catch { syncThrew = true; }
  if (syncThrew || !(p instanceof Promise)) return { syncThrew, promise: p instanceof Promise, parsed: null, msg: '' };
  try {
    const v = await p;
    return { syncThrew, promise: true, resolved: true, value: v, parsed: null, msg: '' };
  } catch (e) {
    return { syncThrew, promise: true, resolved: false, parsed: parseProto(e), msg: e.message };
  }
}

const results = [];
const s = new ip.Session();
s.connect();

try {
  await s.post('Runtime.enable');

  {
    let ok = false;
    let oid = null;
    try {
      const rObj = await s.post('Runtime.evaluate', { expression: '({alpha: 1, beta: [2,3], gamma: "hi"})', returnByValue: false });
      oid = rObj.result.objectId;
      const props = await s.post('Runtime.getProperties', { objectId: oid, ownProperties: true });
      const pNames = props.result.map(p => p.name).sort();
      const pa = props.result.find(p => p.name === 'alpha');
      const flags = pa ? [pa.writable, pa.enumerable, pa.configurable] : [];
      const rel = await s.post('Runtime.releaseObject', { objectId: oid });
      oid = null;
      const used = await captureReject(() => s.post('Runtime.getProperties', { objectId: rObj.result.objectId, ownProperties: true }));
      const pu = used.parsed;
      ok = rObj.result.type === 'object' && rObj.result.className === 'Object'
        && typeof rObj.result.objectId === 'string' && pNames.join(',') === 'alpha,beta,gamma'
        && flags.length === 3 && flags.every(v => v === true)
        && Object.keys(rel).length === 0
        && !used.syncThrew && used.promise && !used.resolved
        && pu.ctor === 'Error' && pu.instErr && pu.code === 'ERR_INSPECTOR_COMMAND' && pu.ownKeys === 'code'
        && pu.cdp === -32000 && pu.detail === 'Could not find object with given id'
        && used.msg === 'Inspector error -32000: Could not find object with given id';
    } catch { ok = false; } finally {
      if (oid !== null) {
        try { await s.post('Runtime.releaseObject', { objectId: oid }); } catch {}
      }
    }
    results.push(['remote_obj_props_and_release_lifecycle', ok]);
  }

  {
    let ok = false;
    try {
      const r = await captureReject(() => s.post('NoSuchDomainZZ.missingZZ', {}));
      ok = !r.syncThrew && r.promise && !r.resolved
        && r.parsed.code === 'ERR_INSPECTOR_COMMAND' && r.parsed.ownKeys === 'code' && r.parsed.ctor === 'Error'
        && r.parsed.cdp === -32601 && r.parsed.detail === "'NoSuchDomainZZ.missingZZ' wasn't found"
        && r.msg === "Inspector error -32601: 'NoSuchDomainZZ.missingZZ' wasn't found";
    } catch { ok = false; }
    results.push(['proto_unknown_method_cdp_32601', ok]);
  }

  {
    let ok = false;
    try {
      const r1 = await captureReject(() => s.post('Runtime.getProperties', { objectId: 12345 }));
      const r2 = await captureReject(() => s.post('Runtime.evaluate', { expression: 123 }));
      ok = !r1.syncThrew && r1.promise && !r1.resolved && r1.parsed.cdp === -32602
        && r1.parsed.code === 'ERR_INSPECTOR_COMMAND' && r1.parsed.ownKeys === 'code'
        && r1.parsed.detail === 'Invalid parameters'
        && r1.msg === 'Inspector error -32602: Invalid parameters'
        && r2.parsed.cdp === -32602 && r2.parsed.code === 'ERR_INSPECTOR_COMMAND'
        && r2.msg === 'Inspector error -32602: Invalid parameters';
    } catch { ok = false; }
    results.push(['proto_invalid_params_cdp_32602', ok]);
  }

  {
    let ok = false;
    const st = new ip.Session();
    try {
      const rNot = await captureReject(() => st.post('Runtime.enable'));
      st.connect();
      let syncTwice = null;
      try { st.connect(); } catch (e) { syncTwice = e; }
      const rCmd = await captureReject(() => st.post('NoSuchDomainZZ.missingZZ', {}));
      ok = rNot.parsed !== null && rNot.parsed.code === 'ERR_INSPECTOR_NOT_CONNECTED'
        && rNot.parsed.cdp === null && rNot.parsed.ownKeys === 'code'
        && rNot.msg === 'Session is not connected'
        && !rNot.syncThrew && rNot.promise && !rNot.resolved
        && syncTwice !== null && syncTwice.code === 'ERR_INSPECTOR_ALREADY_CONNECTED'
        && rCmd.parsed !== null && rCmd.parsed.code === 'ERR_INSPECTOR_COMMAND'
        && ![rNot.msg, syncTwice.message, rCmd.msg].some(m => m.endsWith('.'));
    } catch { ok = false; } finally {
      st.disconnect();
    }
    results.push(['three_error_channels_distinct_codes', ok]);
  }

  {
    let ok = false;
    try {
      let wentCatch = false;
      let r = null;
      try {
        r = await s.post('Runtime.evaluate', { expression: 'throw new RangeError("range_tag_99");', returnByValue: true });
      } catch { wentCatch = true; }
      const ed = r && r.exceptionDetails;
      ok = !wentCatch && ed && Object.keys(ed).sort().join(',') === 'columnNumber,exception,exceptionId,lineNumber,scriptId,stackTrace,text'
        && Object.keys(ed).length === 7 && ed.text === 'Uncaught'
        && ed.exception.subtype === 'error' && ed.exception.className === 'RangeError'
        && typeof ed.exceptionId === 'number' && typeof ed.lineNumber === 'number'
        && typeof ed.scriptId === 'string'
        && Object.keys(ed.exception).sort().join(',') === 'className,description,objectId,subtype,type'
        && r.result.type === 'object' && r.result.subtype === 'error' && !('value' in r.result)
        && String(ed.exception.description || '').split('\n')[0] === 'RangeError: range_tag_99';
      if (r && r.result && typeof r.result.objectId === 'string') {
        try { await s.post('Runtime.releaseObject', { objectId: r.result.objectId }); } catch {}
      }
    } catch { ok = false; }
    results.push(['js_rangeerror_resolves_exception_details', ok]);
  }

  {
    let ok = false;
    let oid = null;
    try {
      let wentCatch = false;
      let r = null;
      try {
        r = await s.post('Runtime.evaluate', { expression: 'nonexistent_var_zz_888', returnByValue: true });
      } catch { wentCatch = true; }
      const ed = r && r.exceptionDetails;
      oid = r && r.result && typeof r.result.objectId === 'string' ? r.result.objectId : null;
      ok = !wentCatch && Boolean(ed) && ed.text === 'Uncaught'
        && ed.exception.subtype === 'error' && ed.exception.className === 'ReferenceError'
        && String(ed.exception.description || '').split('\n')[0] === 'ReferenceError: nonexistent_var_zz_888 is not defined';
    } catch { ok = false; } finally {
      if (oid !== null) {
        try { await s.post('Runtime.releaseObject', { objectId: oid }); } catch {}
      }
    }
    results.push(['js_referenceerror_resolves_channel', ok]);
  }

  {
    let ok = false;
    const oids = [];
    try {
      const g1 = await s.post('Runtime.evaluate', { expression: '({g: 1})', returnByValue: false, objectGroup: 'grp_adv_x1' });
      const g2 = await s.post('Runtime.evaluate', { expression: '({g: 2})', returnByValue: false, objectGroup: 'grp_adv_x1' });
      oids.push(g1.result.objectId, g2.result.objectId);
      const before = await s.post('Runtime.getProperties', { objectId: oids[0], ownProperties: true });
      const rg = await s.post('Runtime.releaseObjectGroup', { objectGroup: 'grp_adv_x1' });
      const r1 = await captureReject(() => s.post('Runtime.getProperties', { objectId: oids[0], ownProperties: true }));
      const r2 = await captureReject(() => s.post('Runtime.getProperties', { objectId: oids[1], ownProperties: true }));
      const rEmpty = await s.post('Runtime.releaseObjectGroup', { objectGroup: 'grp_never_existed_zz' });
      ok = before.result.length === 1 && Object.keys(rg).length === 0
        && r1.parsed && r1.parsed.cdp === -32000 && r2.parsed && r2.parsed.cdp === -32000
        && r1.parsed.detail === 'Could not find object with given id'
        && Object.keys(rEmpty).length === 0;
      oids.length = 0;
    } catch { ok = false; } finally {
      for (const o of oids) {
        try { await s.post('Runtime.releaseObject', { objectId: o }); } catch {}
      }
    }
    results.push(['release_object_group_bulk_invalidate', ok]);
  }

  {
    let ok = false;
    try {
      const settled = await Promise.allSettled([
        s.post('Runtime.evaluate', { expression: '11*11', returnByValue: true }),
        s.post('NoSuchDomainZZ.missingZZ', {}),
        s.post('Runtime.evaluate', { expression: '13*13', returnByValue: true }),
        s.post('Runtime.getProperties', { objectId: 999 }),
      ]);
      ok = settled.length === 4
        && settled[0].status === 'fulfilled' && settled[0].value.result.value === 121
        && settled[1].status === 'rejected' && settled[1].reason.code === 'ERR_INSPECTOR_COMMAND'
        && reProto.exec(settled[1].reason.message)[1] === '-32601'
        && reProto.exec(settled[1].reason.message)[2] === "'NoSuchDomainZZ.missingZZ' wasn't found"
        && settled[2].status === 'fulfilled' && settled[2].value.result.value === 169
        && settled[3].status === 'rejected' && settled[3].reason.code === 'ERR_INSPECTOR_COMMAND'
        && reProto.exec(settled[3].reason.message)[1] === '-32602';
    } catch { ok = false; }
    results.push(['allsettled_concurrent_mixed_channels', ok]);
  }

  {
    let ok = false;
    const fresh = new ip.Session();
    try {
      const d0 = fresh.disconnect();
      const settled = await Promise.allSettled([fresh.post('Runtime.enable'), fresh.post('Runtime.evaluate', { expression: '1' })]);
      ok = d0 === undefined && settled.length === 2
        && settled.every(x => x.status === 'rejected' && x.reason.code === 'ERR_INSPECTOR_NOT_CONNECTED' && x.reason.message === 'Session is not connected');
    } catch { ok = false; } finally {
      fresh.disconnect();
    }
    results.push(['never_connected_and_disconn_rejects', ok]);
  }
} finally {
  s.disconnect();
}

{
  let ok = false;
  const s2 = new ip.Session();
  let aoid = null;
  try {
    s2.connect();
    await s2.post('Runtime.enable');
    const root = await s2.post('Runtime.evaluate', { expression: '({num: 42, arr: [10,20,30], nested: {k: "v"}})', returnByValue: false });
    const roid = root.result.objectId;
    const props = await s2.post('Runtime.getProperties', { objectId: roid, ownProperties: true });
    const pd = props.result.find(p => p.name === 'arr');
    aoid = pd && pd.value && typeof pd.value.objectId === 'string' ? pd.value.objectId : null;
    await s2.post('Runtime.releaseObject', { objectId: roid });
    let parentGone = false;
    try { await s2.post('Runtime.getProperties', { objectId: roid, ownProperties: true }); }
    catch (e) { parentGone = e.code === 'ERR_INSPECTOR_COMMAND' && e.message.includes('-32000'); }
    const cp = aoid !== null ? await s2.post('Runtime.getProperties', { objectId: aoid, ownProperties: true }) : { result: [] };
    const idxVals = cp.result.filter(p => ['0', '1', '2'].includes(p.name)).map(p => p.name + ':' + p.value.value).sort().join(',');
    ok = root.result.type === 'object' && props.result.map(p => p.name).sort().join(',') === 'arr,nested,num'
      && pd.value.type === 'object' && pd.value.subtype === 'array'
      && parentGone && cp.result.length === 4 && idxVals === '0:10,1:20,2:30'
      && inspectorCb.Session.prototype.isPrototypeOf(s2);
  } catch { ok = false; } finally {
    if (aoid !== null) {
      try { await s2.post('Runtime.releaseObject', { objectId: aoid }); } catch {}
    }
    s2.disconnect();
  }
  results.push(['child_objectid_survives_parent_release', ok]);
}

const keys = results.map(r => r[0]);
if (results.length !== 10 || new Set(keys).size !== 10 || !results.every(r => r[1] === true)) {
  for (const [k, v] of results) if (!v) process.stderr.write('FAIL ' + k + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
remote_obj_props_and_release_lifecycle=true
proto_unknown_method_cdp_32601=true
proto_invalid_params_cdp_32602=true
three_error_channels_distinct_codes=true
js_rangeerror_resolves_exception_details=true
js_referenceerror_resolves_channel=true
release_object_group_bulk_invalidate=true
allsettled_concurrent_mixed_channels=true
never_connected_and_disconn_rejects=true
child_objectid_survives_parent_release=true
```

前三组把双层错误外壳钉在实测值上。`parseProto` 用正则 `/^Inspector error (-?\d+): ([\s\S]*)$/` 从 `e.message` 提取数字码与 detail。`remote_obj_props_and_release_lifecycle=true` 以 `returnByValue: false` 求值三属性对象拿非空字符串 `objectId`（只验类型长度），`getProperties` 传 `ownProperties: true` 返回长度 3 数组、排序名 `'alpha,beta,gamma'`，`alpha` 的 `[writable, enumerable, configurable]` 全为 `true`；`releaseObject` resolve 0 键 `{}`。释放后重用旧 `objectId` 确认走 Promise reject（非同步 throw）：错误 `code` 为 `'ERR_INSPECTOR_COMMAND'`，`Object.keys(e).sort().join(',')` 精确为 `'code'`（`message` 不可枚举），CDP 码 **`-32000`**、detail `'Could not find object with given id'`，完整消息即 `'Inspector error -32000: Could not find object with given id'`。

`proto_unknown_method_cdp_32601=true` 对不存在方法拿到相同外壳码和 `'code'` 自有键，但 CDP 码是 **`-32601`**、detail 为 `"'NoSuchDomainZZ.missingZZ' wasn't found"`，完整 `message` 精确为 `"Inspector error -32601: 'NoSuchDomainZZ.missingZZ' wasn't found"`。`proto_invalid_params_cdp_32602=true` 给 `Runtime.getProperties` 传数字 `objectId`、给 `Runtime.evaluate` 传数字 `expression` 都 reject 出 `-32602`、detail `'Invalid parameters'`、完整消息 `'Inspector error -32602: Invalid parameters'`。`three_error_channels_distinct_codes=true` 对照三种来源：未连接 `post` 异步 reject，`code` 为 `'ERR_INSPECTOR_NOT_CONNECTED'`、`msg` 为 `'Session is not connected'`、正则 `cdp` 为 `null`、自有键也是 `'code'`；重复 `connect` 同步 throw 出 `code` 为 `'ERR_INSPECTOR_ALREADY_CONNECTED'` 的异常；协议错异步 reject 出 `'ERR_INSPECTOR_COMMAND'`。三类消息末尾都无英文句号。只看 `e.code` 分不清后两类，更分不清协议子类，必须结合抛出时机和消息前缀解析。

第 5、6 组 `js_rangeerror_resolves_exception_details=true` 与 `js_referenceerror_resolves_channel=true` 验证最易写错 `catch` 的通道。对 `'throw new RangeError("range_tag_99");'` 求值，外层 `catch` **没进**（`wentCatch` 假，正常 resolve）。`exceptionDetails` 的 7 个排序键精确为 `'columnNumber,exception,exceptionId,lineNumber,scriptId,stackTrace,text'`（第 7 个是 `stackTrace`，`exception` 排在 `exceptionId` 前）；`ed.text` 为 `'Uncaught'`，`ed.exception.subtype` 为 `'error'`、`className` 为 `'RangeError'`，`exceptionId` 只验 `typeof` 为 `'number'`（不验具体数值）、`lineNumber` 为数值、`scriptId` 为字符串，`ed.exception` 键为 `'className,description,objectId,subtype,type'`。即使传 `returnByValue: true`，抛错时的 `r.result` 也是 `type` 为 `'object'`、`subtype` 为 `'error'` 的对象且**无 `.value` 键**（用完已释放其句柄）。`String(ed.exception.description).split('\n')[0]` 首行精确为 `'RangeError: range_tag_99'`，完整 `description` 带调用栈绝不硬断言。`js_referenceerror_resolves_channel=true` 对未声明变量 `'nonexistent_var_zz_888'` 同样验证 resolve、`text` 为 `'Uncaught'`、`className` 为 `'ReferenceError'`、首行为 `'ReferenceError: nonexistent_var_zz_888 is not defined'`。分工铁律：**协议失败查 `catch`（reject），被求值 JS 失败查 `exceptionDetails`（resolve）**。

第 7、8 组测批量回收与并发隔离。`release_object_group_bulk_invalidate=true` 给两次求值传同一 `objectGroup`（`'grp_adv_x1'`），释放前 `getProperties` 能读到 1 个属性；`releaseObjectGroup` 返回 `{}` 后，两个旧 `objectId` 再查属性都 reject `ERR_INSPECTOR_COMMAND` 且 CDP 码 `-32000`、detail 为 `'Could not find object with given id'`；对从未用过的组名调它也 resolve `{}` 不报错。`allsettled_concurrent_mixed_channels=true` 用 `Promise.allSettled` 同发 `11*11`、不存在方法、`13*13`、`objectId` 传数字 `999`：状态依次 `fulfilled`、`rejected`、`fulfilled`、`rejected`，位置 0 和 2 的值是 121 和 169，位置 1 的 reason `code` 是 `ERR_INSPECTOR_COMMAND` 且 CDP 码 `-32601`（detail 为精确 wasn't found 句），位置 3 也是 `ERR_INSPECTOR_COMMAND` 但 CDP 码 `-32602`。并发中混有失败也不会让响应错位。

最后两组看断开边界与子句柄独立性。`never_connected_and_disconn_rejects=true` 对从未 `connect()` 的 `fresh` 先调 `disconnect()` 返回 `undefined` 不抛错（未连接态也幂等）；再用 `Promise.allSettled` 同发两个 `.post` 得到长度 2 数组（构造阶段无同步 throw），两项均 `rejected` 且 reason 为 `ERR_INSPECTOR_NOT_CONNECTED` / `'Session is not connected'`。`child_objectid_survives_parent_release=true` 揭示关键句柄细节：求值含 `arr` 数组的三键对象后，`getProperties` 属性名为 `'arr,nested,num'`，`arr` 的 `.value` 是 `type` 为 `'object'`、`subtype` 为 `'array'` 的子对象并带独立 `objectId`（`aoid`）。对根 `objectId` 调 `releaseObject` 后，根句柄查属性报 `ERR_INSPECTOR_COMMAND`（含 `-32000`），**但子句柄 `aoid` 查属性仍成功返回 4 个属性**（索引 0、1、2 加 `length`），前三个拼出 `'0:10,1:20,2:30'`！V8 句柄表逐枚登记引用，父子句柄不级联销毁；脚本最后单独释放 `aoid` 并在 `finally` 断开 `s2`，且 `inspectorCb.Session.prototype.isPrototypeOf(s2)` 为真。遍历对象图请统一用 `objectGroup` 批清或登记所有 `objectId` 逐一释放，只放根句柄会漏。

## 注意事项与适用边界

- `inspector/promises` 只 Promise 化了 `Session`，`ip.open` 是原函数引用；进程内诊断只用 `s.connect()`，严禁调 `ip.open`。
- `connect()` 同步返回 `undefined`，重复连接同步抛 `ALREADY_CONNECTED` 类错误码；断开后 `post` 走异步 reject。
- CDP 协议错误的 `e.code` 都是 `ERR_INSPECTOR_COMMAND`，须正则解析 `message` 里的 `-32601`、`-32602`、`-32000` 才能区分方法、参数和句柄失效。
- `objectId` 只断言非空字符串、异常描述只取首行，绝不硬编码随机句柄或完整堆栈；释放根 `objectId` 不级联子句柄，请用 `objectGroup` 批清或逐一释放。

