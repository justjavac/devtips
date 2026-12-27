---
title: Node inspector Session 进程内求值异常与副作用开关实测
slug: node-inspector-session-evaluate-exception-sideeffect
summary: CDP 求值异常走 exceptionDetails，副作用拦截须核对状态。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-14'
publishedAt: '2026-09-14'
tags:
- nodejs
- inspector
- cdp
- debugging
---

想在 Node.js 进程内部对一段表达式做动态求值、远程调用对象方法或采样 CPU，又不想开启 WebSocket 调试端口、启动浏览器或向 stderr 打印调试横幅时，内置模块 `node:inspector` 的 `Session` 提供了直接连当前进程 V8 的进程内 CDP 通道。

最核心也最容易写错的逻辑是错误通道的分离。`session.post` 的回调第一个参数只在协议层出错时非空，例如调用不存在的方法或参数类型不符会 reject；但被求值的 JavaScript 代码本身抛错、语法错误或引用未声明变量时，`post` 不会 reject，而是正常 resolve，把错误放进结果顶层的 `exceptionDetails` 字段里。因此只在外层包一层 `try/catch` 去抓表达式运行错误，代码会悄无声息地漏掉失败。

返回值结构也有细节。原始值即使不开按值返回也直接给 `value`，而普通对象不开时只给 `objectId` 句柄、没有自有 `value` 属性，要用 `Runtime.callFunctionOn` 调用并用 `Runtime.releaseObject` 释放，释放后再用旧句柄会收到协议错误。Promise 配 `awaitPromise` 加按值返回才拿兑现值，被拒绝时同样不 reject 而是进 `exceptionDetails`。

面向自动化求值特别实用的是副作用保护参数 `throwOnSideEffect` 和运行时、性能分析域接口。开启后纯表达式照常返回，赋值或修改对象字段会被拦下并给出固定 `EvalError` 首行，目标全局变量确实不会被创建。而 `Runtime.getHeapUsage` 的键集合与 CPU 采样结构则提醒我们：不要凭直觉猜 `.size` 这种不存在的键，也不要把随 GC 或机器速度浮动的字节数与采样条数写死成精确断言，只校验固定键名、范围与结构不变量。

## 操作与核心参数

下面代码通过 `new inspector.Session()` 在当前进程内建立 CDP 会话并依次执行基础算术、主动抛错、副作用写入拦截、对象句柄远程调用与释放、未知协议方法拒绝等演示，最后断开会话并核对 `inspector.url()` 始终为 `undefined`，只输出八行固定文本结果。

```javascript
import inspector from 'node:inspector';

const session = new inspector.Session();
const post = (method, params = {}) => new Promise((resolve, reject) => {
  session.post(method, params, (err, result) => {
    if (err) reject(err);
    else resolve(result);
  });
});
const out = [];

session.connect();
try {
  const r1 = await post('Runtime.evaluate', { expression: '6*7+1', returnByValue: true });
  out.push('basic_value=' + r1.result.value);

  let rejected = false;
  const r2 = await post('Runtime.evaluate', { expression: 'throw new TypeError("DT_BOOM")', returnByValue: true })
    .catch(() => { rejected = true; return null; });
  out.push('throw_resolves_post=' + String(!rejected && Boolean(r2 && r2.exceptionDetails)).toLowerCase());
  out.push('throw_first_line=' + (r2 ? r2.result.description.split('\n')[0] : ''));

  const r3 = await post('Runtime.evaluate', { expression: 'globalThis.__dtCore = 1', throwOnSideEffect: true, returnByValue: true });
  const chk = await post('Runtime.evaluate', { expression: 'typeof globalThis.__dtCore', returnByValue: true });
  const sideOk = Boolean(r3.exceptionDetails) && r3.result.description.split('\n')[0] === 'EvalError: Possible side-effect in debug-evaluate' && chk.result.value === 'undefined';
  out.push('side_effect_blocked_clean=' + String(sideOk).toLowerCase());

  const obj = await post('Runtime.evaluate', { expression: '({a:10,b:[1,2,3]})' });
  const oid = obj.result.objectId;
  const c1 = await post('Runtime.callFunctionOn', {
    objectId: oid,
    functionDeclaration: 'function(x){ return this.a + x + this.b.length; }',
    arguments: [{ value: 5 }],
    returnByValue: true,
  });
  const rel = await post('Runtime.releaseObject', { objectId: oid });
  out.push('remote_call_value=' + c1.result.value);
  out.push('release_keys_count=' + Object.keys(rel).length);

  let protoMsg = '';
  try { await post('NoSuchDomain.NotExist', {}); } catch (e) { protoMsg = e.message; }
  out.push('unknown_method_protocol_err=' + String(protoMsg.includes('-32601')).toLowerCase());
} finally {
  try { session.disconnect(); } catch {}
}
out.push('url_undefined_after_disconnect=' + String(inspector.url() === undefined).toLowerCase());
process.stdout.write(out.join('\n') + '\n');
```

| 本机实测边界 | 作用与默认行为 | 本机实测边界 |
|---|---|---|
| `inspector.Session` 与 `connect` | 创建进程内调试会话并连接当前进程 V8 运行时 | `connect` 前后及 `disconnect` 后 `inspector.url()` 均为 `undefined`，不开监听端口 |
| `session.post` 回调与 Promise 封装 | 发送 CDP 命令，回调首参为协议错误、第二参为命令返回对象 | 只有协议错误 reject；被求值 JS 代码抛错时 Promise 正常 resolve，错误在 `exceptionDetails` |
| `Runtime.evaluate` 的 `returnByValue` | 决定结果是否按值序列化到 `result.value` 中返回 | 原始值不开此参数也带 `value`；普通对象不开时只给 `objectId` 而无自有 `value` 属性 |
| `awaitPromise` 与异常结果字段 | 等待 Promise 兑现后再返回结果，失败时填充 `exceptionDetails` | 被拒绝 Promise 也不 reject `post`；同步抛错的 `exceptionDetails.text` 常为简短首词而非消息全文 |
| `Runtime.callFunctionOn` 参数 | 在指定 `objectId` 句柄对象上执行给定函数声明并支持传参 | 参数经 `arguments` 数组以值传入；支持 `throwOnSideEffect` 拦截对该对象字段的修改 |
| `Runtime.releaseObject` 生命周期 | 释放指定的远程对象句柄，成功时返回不带键的空对象 | 释放后对象 `objectId` 立即失效，再用它调方法会以协议错误拒绝 Promise |
| `throwOnSideEffect` 保护参数 | 在求值或远程函数调用期间禁止可观察副作用，发现副作用则报错拦截 | 纯表达式正常通过；赋值被阻止且首行错误描述固定为 `EvalError` 加副作用提示 |
| `Runtime.getHeapUsage` 返回对象 | 返回当前 V8 堆使用情况的一组统计数值字段集合 | 键精确为四个长名称字段，不含简短 size 键；`usedSize` 为正且不超过 `totalSize` |

## 在自动化诊断工具中安全求值远程表达式

设想你在给一个 Node.js 服务开发进程内诊断或插件自检工具，需要在运行时对配置片段求值、读取诊断对象字段，或者对某个远程对象调用只读计算方法。最简单的实现是直接 `eval` 或用 `Function` 构造执行，但这有两个硬伤：表达式一旦抛异常会和你自己的控制流异常混在一起，而且求值代码顺手改一个全局变量你也很难在事后发现。改用 `node:inspector` 的进程内 `Session`，你可以通过标准 CDP 协议把「求值表达式」和「检查结果结构」分开，同时不需要像 `inspector.open` 那样打开调试端口，适合不允许暴露额外网络监听端口的受控环境。

封装请求函数时建议把 `session.post` 包成 Promise，回调里 `err` 非空就 reject，否则 resolve 第二个参数，并且统一写成显式传 `params` 的三参数形式。拿到结果后判断顺序务必固定：先看 Promise 是否因协议错误 reject（这种情况对应命令名写错、参数类型不对等客户端协议问题），resolve 后再检查返回对象里有没有 `exceptionDetails` 自有字段，有才说明被求值的 JavaScript 代码本身出了异常或副作用保护拦截。读取错误摘要时，对被调试代码同步抛错优先取 `result.description` 的第一行，因为后面跟着带脚本路径和行列号的调用栈文本，跨运行目录并不固定；对被拒绝的 Promise 则可以直接检查 `exceptionDetails.text` 是否包含你的标记字符串。全程不要把完整 `description` 或整个 `exceptionDetails` 原样打进终端断言，否则栈路径差异会让测试抖动。

对不可信或半可信的诊断表达式，把 `throwOnSideEffect` 打开并配合 `returnByValue` 使用，让纯计算直接返回值、副作用直接以 `exceptionDetails` 拦截。处理对象数据时，用句柄加 `Runtime.callFunctionOn` 按需读取或调用纯函数，调用完立刻在 `finally` 里 `Runtime.releaseObject`，不要长期囤积 `objectId` 不释放。如果工具里还要加 CPU 热点采样，按先启用 Profiler 域、设置采样间隔、启动采样、跑目标工作、停止并关闭域的顺序执行，断言时只检查节点非空、调用帧名称字段存在、时间戳非降以及样本与时间差数组长度差在 1 以内，绝不写死节点个数或耗时。所有异步请求都用 `await` 串行或 `Promise.all` 妥善收束，外层 `try/finally` 里调用 `session.disconnect()`，就能保证脚本结束后进程干净退出、stderr 为空、`inspector.url()` 回到未监听状态。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import inspector from 'node:inspector';

const session = new inspector.Session();
const post = (method, params = {}) => new Promise((resolve, reject) => {
  session.post(method, params, (err, result) => {
    if (err) reject(err);
    else resolve(result);
  });
});

const line0 = (desc) => (typeof desc === 'string' ? desc.split('\n')[0] : '');

async function guarded(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

const urlBeforeConnect = inspector.url();
session.connect();

const checks = [
  ['basic_url_undefined_in_process_connect', () => guarded(async () => (
    urlBeforeConnect === undefined && inspector.url() === undefined && session instanceof inspector.Session
  ))],

  ['basic_evaluate_primitive_43', () => guarded(async () => {
    const r = await post('Runtime.evaluate', { expression: '6*7+1', returnByValue: true });
    return r.result.value === 43 && r.result.type === 'number' && !('exceptionDetails' in r);
  })],

  ['basic_throw_resolves_post_exception_details', () => guarded(async () => {
    const r = await post('Runtime.evaluate', { expression: 'throw new TypeError("DT_BOOM")', returnByValue: true });
    return (
      'exceptionDetails' in r
      && r.result.type === 'object'
      && r.result.subtype === 'error'
      && line0(r.result.description) === 'TypeError: DT_BOOM'
      && r.exceptionDetails.text === 'Uncaught'
    );
  })],

  ['basic_syntax_and_reference_error_details', () => guarded(async () => {
    const rs = await post('Runtime.evaluate', { expression: 'const = 1', returnByValue: true });
    const rr = await post('Runtime.evaluate', { expression: 'dt_undeclared_xyz_999 + 1', returnByValue: true });
    return (
      'exceptionDetails' in rs
      && 'exceptionDetails' in rr
      && line0(rs.result.description).startsWith('SyntaxError: ')
      && line0(rr.result.description) === 'ReferenceError: dt_undeclared_xyz_999 is not defined'
      && rs.exceptionDetails.text === 'Uncaught'
      && rr.exceptionDetails.text === 'Uncaught'
    );
  })],

  ['basic_catch_around_post_misses_js_throw', () => guarded(async () => {
    let caughtByCatch = false;
    let detailsPresent = false;
    let firstLine = '';
    try {
      const r = await post('Runtime.evaluate', { expression: 'throw new Error("DT_CAUGHT_MISS")', returnByValue: true });
      detailsPresent = Boolean(r.exceptionDetails);
      firstLine = line0(r.result.description);
    } catch {
      caughtByCatch = true;
    }
    return caughtByCatch === false && detailsPresent === true && firstLine === 'Error: DT_CAUGHT_MISS';
  })],

  ['basic_object_handle_call_and_release', () => guarded(async () => {
    const r = await post('Runtime.evaluate', { expression: '({a:10,b:[1,2,3]})' });
    const oid = r.result.objectId;
    let callVal = null;
    let relKeys = -1;
    try {
      const hasOid = typeof oid === 'string' && oid.length > 0;
      const noValueProp = !Object.prototype.hasOwnProperty.call(r.result, 'value');
      const c = await post('Runtime.callFunctionOn', {
        objectId: oid,
        functionDeclaration: 'function(x){ return this.a + x + this.b.length; }',
        arguments: [{ value: 5 }],
        returnByValue: true,
      });
      callVal = c.result.value;
      const rel = await post('Runtime.releaseObject', { objectId: oid });
      relKeys = Object.keys(rel).length;
      return hasOid && noValueProp && callVal === 18 && relKeys === 0;
    } finally {
      if (relKeys === -1 && typeof oid === 'string' && oid.length > 0) {
        try { await post('Runtime.releaseObject', { objectId: oid }); } catch {}
      }
    }
  })],

  ['basic_await_promise_resolve_and_reject', () => guarded(async () => {
    const p1 = await post('Runtime.evaluate', { expression: 'Promise.resolve(42)', awaitPromise: true, returnByValue: true });
    const p2 = await post('Runtime.evaluate', { expression: 'Promise.reject(new Error("REJ_X"))', awaitPromise: true, returnByValue: true });
    const p3 = await post('Runtime.evaluate', { expression: 'Promise.resolve(99)', returnByValue: false });
    let releasedClean = false;
    if (p3.result && typeof p3.result.objectId === 'string') {
      const rel = await post('Runtime.releaseObject', { objectId: p3.result.objectId });
      releasedClean = Object.keys(rel).length === 0;
    }
    return (
      p1.result.value === 42 && !('exceptionDetails' in p1)
      && 'exceptionDetails' in p2
      && p2.exceptionDetails.text.includes('REJ_X')
      && line0(p2.exceptionDetails.exception && p2.exceptionDetails.exception.description) === 'Error: REJ_X'
      && p3.result.type === 'object' && releasedClean
    );
  })],

  ['basic_throw_on_side_effect_pure_and_impure', () => guarded(async () => {
    const s1 = await post('Runtime.evaluate', { expression: '40 + 2', throwOnSideEffect: true, returnByValue: true });
    const s2 = await post('Runtime.evaluate', { expression: 'globalThis.__dtSideB = 9', throwOnSideEffect: true, returnByValue: true });
    const s3 = await post('Runtime.evaluate', { expression: 'typeof globalThis.__dtSideB', returnByValue: true });
    return (
      s1.result.value === 42 && !('exceptionDetails' in s1)
      && 'exceptionDetails' in s2
      && line0(s2.result.description) === 'EvalError: Possible side-effect in debug-evaluate'
      && s3.result.value === 'undefined'
    );
  })],

  ['basic_heap_usage_keys_and_isolate_id', () => guarded(async () => {
    const h = await post('Runtime.getHeapUsage');
    const iso = await post('Runtime.getIsolateId');
    const keys = Object.keys(h).sort();
    return (
      JSON.stringify(keys) === JSON.stringify(['backingStorageSize', 'embedderHeapUsedSize', 'totalSize', 'usedSize'])
      && !('size' in h)
      && typeof h.usedSize === 'number' && h.usedSize > 0 && h.usedSize <= h.totalSize
      && typeof iso.id === 'string' && iso.id.length > 0
    );
  })],

  ['basic_unknown_method_and_bad_param_reject', () => guarded(async () => {
    let unknownErr = null;
    let paramErr = null;
    try { await post('NoSuchDomain.NotExist', {}); } catch (e) { unknownErr = e; }
    try { await post('Runtime.evaluate', { expression: 12345 }); } catch (e) { paramErr = e; }
    return (
      unknownErr instanceof Error
      && unknownErr.message.includes('-32601')
      && unknownErr.message.includes('NoSuchDomain.NotExist')
      && paramErr instanceof Error
      && paramErr.message.includes('-32602')
    );
  })],
];

const results = [];
try {
  for (const [name, fn] of checks) {
    results.push([name, await fn()]);
  }
} finally {
  try { session.disconnect(); } catch {}
}

if (inspector.url() !== undefined) {
  process.exit(1);
}
const failed = results.filter(([, ok]) => ok !== true).map(([k]) => k);
if (results.length !== 10 || failed.length > 0) {
  process.stdout.write('FAILED: ' + failed.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_url_undefined_in_process_connect=true
basic_evaluate_primitive_43=true
basic_throw_resolves_post_exception_details=true
basic_syntax_and_reference_error_details=true
basic_catch_around_post_misses_js_throw=true
basic_object_handle_call_and_release=true
basic_await_promise_resolve_and_reject=true
basic_throw_on_side_effect_pure_and_impure=true
basic_heap_usage_keys_and_isolate_id=true
basic_unknown_method_and_bad_param_reject=true
```

![Node inspector Session 进程内求值异常与副作用开关实测 终端实测输出截图](/images/node-inspector-session-evaluate-exception-sideeffect-output.png)

先看连接形态与基础求值的前三组断言。`basic_url_undefined_in_process_connect=true` 证明 `session.connect()` 是纯粹的进程内连接：连接前、连接后以及脚本末尾断开后 `inspector.url()` 都是 `undefined`，同时实例 `instanceof inspector.Session` 成立，全程没有开启任何调试端口，外层 stderr 字节数为 0。`basic_evaluate_primitive_43=true` 对表达式做算术求值并开启 `returnByValue`，`result` 上 `value` 精确为 43、`type` 为 `number`，且响应顶层没有 `exceptionDetails` 字段。`basic_throw_resolves_post_exception_details=true` 让被求值表达式直接抛 `TypeError`：Promise 正常 resolve 而不是 reject，返回对象顶层同时有 `result` 与 `exceptionDetails`，`result.type` 为对象、`subtype` 为错误，且 `result.description` 第一行精确等于错误类型名加消息。

第四、五组把「`post` 外层 try/catch 抓不到业务异常」这件事直接做成可执行证明。`basic_syntax_and_reference_error_details=true` 分别求值一个语法残缺表达式和一个引用未声明变量的表达式：两次都 resolve，顶层都有 `exceptionDetails`，`result.description` 首行分别以 `SyntaxError:` 开头和等于完整的 `ReferenceError` 消息，而两者的 `exceptionDetails.text` 都只是简短的 `Uncaught`——这解释了为什么不能只断言 `exceptionDetails.text` 里含有具体错误消息文本。`basic_catch_around_post_misses_js_throw=true` 模拟常见错误写法：在包住 `await post(...)` 的外层 `try/catch` 里求值抛错表达式，捕获标记变量在结束后依然为 false，也就是 catch 块根本没进；与此同时返回对象的 `exceptionDetails` 存在且 `result.description` 首行精确为目标错误消息。这就是本主题最核心的认知纠正：JS 求值异常属于 CDP 协议的成功响应负载，必须主动检查 `exceptionDetails` 字段。

第六到第八组讲对象句柄、Promise 与副作用开关。`basic_object_handle_call_and_release=true` 对对象字面量不开按值返回，`result` 含非空字符串 `objectId` 且没有自有 `value` 属性；用该 `objectId` 调 `Runtime.callFunctionOn` 传入数字参数，函数体内组合字段值与数组长度后精确返回 18；随后 `Runtime.releaseObject` 返回的对象自有键数为 0，即空对象。`basic_await_promise_resolve_and_reject=true` 开启 `awaitPromise` 后兑现表达式返回值精确为 42 且无异常详情，拒绝的 Promise 同样 resolve `post` 但 `exceptionDetails` 存在且其 `text` 包含错误标记文本，关联异常对象的 `description` 首行精确为 `Error` 加标记；不开 `awaitPromise` 的 Promise 则保持对象类型并通过句柄释放干净。`basic_throw_on_side_effect_pure_and_impure=true` 显示开启 `throwOnSideEffect` 后纯加法仍返回 42，而向全局对象写新属性的赋值被拦截，首行精确为 `EvalError: Possible side-effect in debug-evaluate`，紧接着再查该全局名的 `typeof` 结果为字符串 `undefined`，证明赋值真的没执行。

最后两组验证运行时统计接口与协议层错误通道。`basic_heap_usage_keys_and_isolate_id=true` 检查 `Runtime.getHeapUsage` 返回键排序后精确等于 `backingStorageSize`、`embedderHeapUsedSize`、`totalSize`、`usedSize` 四个键，不含直觉猜想的 `.size` 键，且 `usedSize` 是正数并不超过 `totalSize`；`Runtime.getIsolateId` 返回非空字符串 `.id`。断言只对键名、类型和区间关系做布尔核对，从不比较具体堆字节数。`basic_unknown_method_and_bad_param_reject=true` 对照两个协议错误：调用不存在的方法名触发 reject，错误是 `Error` 实例且消息含 `-32601` 与方法名；把本应是字符串的表达式参数传成数字也触发 reject，消息含 `-32602` 参数无效提示。连同第 5 组 JS 异常正常 resolve 的结果放在一起，两条错误通道的边界就非常清晰了。

## 常见报错与排查对照

下面这张表汇总了在 Node.js 进程内使用 `inspector.Session` 求值和调用 CDP 时最容易踩的逻辑误区与协议报错，按触发原因给出具体排查和修正方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 外层 try/catch 抓不到表达式运行异常 | 被求值 JS 抛错走协议成功响应里的 `exceptionDetails` 字段，不会 reject `post` Promise | 检查返回对象是否含 `exceptionDetails` 自有字段，再结合 `result` 字段判断 |
| 断言 `exceptionDetails.text` 包含错误详情失败 | 同步 throw、语法错误、引用错误和副作用拦截时该字段常常只是 `Uncaught` 简标 | 改读 `result.description` 的第一行，不要整串断言含栈路径的完整描述 |
| 拿到 `result` 没有 `value` 字段以为是空值 | 对普通对象未开启 `returnByValue` 时返回的是引用句柄 `objectId` 而非按值序列化 | 用 `Runtime.callFunctionOn` 处理该句柄后调用 `Runtime.releaseObject` 释放 |
| 对 Promise 按值返回却没拿到期望兑现值 | 未同时开启 `awaitPromise` 时 Promise 未等待完成，按值序列化也只是对象快照 | 同时开启 `awaitPromise` 与按值返回，并在 `exceptionDetails` 中检查拒绝原因 |
| 开启副作用保护后仍用赋值返回值做判断 | 副作用被拦截时表达式按异常结果返回，不会产生预期的赋值结果 | 检查 `exceptionDetails` 与首行 `EvalError` 标记，再二次求值确认状态未变 |
| 读取堆大小取 `.size` 得到 undefined | 堆统计返回对象没有 `size` 键，真实键名是 `usedSize`、`totalSize` 等四个长名称 | 按四个实测键名读取并只断言区间不变量，避免打印或写死精确字节数 |
| 释放句柄后再次调用远程方法失败 | `Runtime.releaseObject` 之后该 `objectId` 已从检查器句柄表移除 | 句柄用后即释放、不再复用；若需再次访问重新 `Runtime.evaluate` 获取新句柄 |
| 测试结束后 Node 进程不退出或报会话未连接 | 异步 `post` 未等完就断开，或忘记在收尾 `finally` 里调用 `disconnect` | 所有请求用 `await` 收束后在 `finally` 断开，断开后的会话不要再发请求 |

## 句柄生命周期、多会话并发与采样结构不变量

进阶把副作用保护推广到 `Runtime.callFunctionOn` 并对照关闭开关的正控制组，同时验证原始值与 Promise 句柄、异常元数据字段、双会话并发、二参数 `post`、释放后句柄复用与 `Profiler` 采样不变量。

所有断言只返回布尔值，不打印堆字节数或完整栈文本；末尾在 `finally` 断开会话后才输出十行结果。

```javascript
import inspector from 'node:inspector';

const session = new inspector.Session();
const post = (method, params = {}) => new Promise((resolve, reject) => {
  session.post(method, params, (err, result) => {
    if (err) reject(err);
    else resolve(result);
  });
});

const line0 = (desc) => (typeof desc === 'string' ? desc.split('\n')[0] : '');

async function guarded(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

const urlBeforeConnect = inspector.url();
session.connect();

const checks = [
  ['adv_call_function_on_side_effect_guard', () => guarded(async () => {
    const r = await post('Runtime.evaluate', { expression: '({a:10})' });
    const oid = r.result.objectId;
    try {
      const blocked = await post('Runtime.callFunctionOn', {
        objectId: oid,
        functionDeclaration: 'function() { this.a = 99; return this.a; }',
        returnByValue: true,
        throwOnSideEffect: true,
      });
      const readAfter = await post('Runtime.callFunctionOn', {
        objectId: oid,
        functionDeclaration: 'function() { return this.a; }',
        returnByValue: true,
      });
      const pureCalc = await post('Runtime.callFunctionOn', {
        objectId: oid,
        functionDeclaration: 'function(x) { return this.a + x; }',
        arguments: [{ value: 3 }],
        returnByValue: true,
        throwOnSideEffect: true,
      });
      return (
        'exceptionDetails' in blocked
        && line0(blocked.result.description) === 'EvalError: Possible side-effect in debug-evaluate'
        && readAfter.result.value === 10
        && pureCalc.result.value === 13
        && !('exceptionDetails' in pureCalc)
      );
    } finally {
      try { await post('Runtime.releaseObject', { objectId: oid }); } catch {}
    }
  })],

  ['adv_side_effect_switch_on_off_contrast', () => guarded(async () => {
    const expr = '(() => { globalThis.__dtAdvSide = { v: 1 }; return 7; })()';
    try {
      const s1 = await post('Runtime.evaluate', { expression: expr, throwOnSideEffect: true, returnByValue: true });
      const chk1 = await post('Runtime.evaluate', { expression: 'typeof globalThis.__dtAdvSide', returnByValue: true });
      const s2 = await post('Runtime.evaluate', { expression: expr, returnByValue: true });
      const chk2 = await post('Runtime.evaluate', { expression: 'globalThis.__dtAdvSide.v', returnByValue: true });
      return (
        'exceptionDetails' in s1
        && line0(s1.result.description) === 'EvalError: Possible side-effect in debug-evaluate'
        && chk1.result.value === 'undefined'
        && !('exceptionDetails' in s2) && s2.result.value === 7
        && chk2.result.value === 1
      );
    } finally {
      try { await post('Runtime.evaluate', { expression: 'delete globalThis.__dtAdvSide', returnByValue: true }); } catch {}
    }
  })],

  ['adv_primitive_value_even_without_return_by_value', () => guarded(async () => {
    const r1 = await post('Runtime.evaluate', { expression: '6*7', returnByValue: false });
    const r2 = await post('Runtime.evaluate', { expression: "'plain_str_ok'", returnByValue: false });
    const ap = await post('Runtime.evaluate', { expression: '123', awaitPromise: true, returnByValue: true });
    return (
      r1.result.type === 'number' && r1.result.value === 42
      && !Object.prototype.hasOwnProperty.call(r1.result, 'objectId')
      && r2.result.type === 'string' && r2.result.value === 'plain_str_ok'
      && ap.result.value === 123 && !('exceptionDetails' in ap)
    );
  })],

  ['adv_exception_details_metadata_fields', () => guarded(async () => {
    const r = await post('Runtime.evaluate', { expression: 'throw new RangeError("RNG_77")', returnByValue: true });
    const ed = r.exceptionDetails;
    return (
      ed && typeof ed === 'object'
      && typeof ed.exceptionId === 'number'
      && Number.isInteger(ed.lineNumber) && ed.lineNumber === 0
      && Number.isInteger(ed.columnNumber) && ed.columnNumber >= 0
      && ed.scriptId !== undefined && ed.scriptId !== null && String(ed.scriptId).length > 0
      && ed.exception && ed.exception.type === 'object'
      && line0(ed.exception.description) === 'RangeError: RNG_77'
    );
  })],

  ['adv_promise_handle_vs_await_value', () => guarded(async () => {
    const expr = 'Promise.resolve({ k: "obj_p" })';
    const p1 = await post('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const p2 = await post('Runtime.evaluate', { expression: expr, returnByValue: false });
    const oid = p2.result && p2.result.objectId;
    let thenType = null;
    let relOk = false;
    try {
      if (typeof oid === 'string' && oid.length > 0) {
        const c = await post('Runtime.callFunctionOn', {
          objectId: oid,
          functionDeclaration: 'function() { return typeof this.then; }',
          returnByValue: true,
        });
        thenType = c.result.value;
      }
    } finally {
      if (typeof oid === 'string' && oid.length > 0) {
        const rel = await post('Runtime.releaseObject', { objectId: oid });
        relOk = Object.keys(rel).length === 0;
      }
    }
    return Boolean(p1.result && p1.result.value && p1.result.value.k === 'obj_p' && p2.result.type === 'object' && thenType === 'function' && relOk);
  })],

  ['adv_profiler_structural_invariants', () => guarded(async () => {
    let started = false;
    try {
      await post('Profiler.enable');
      await post('Profiler.setSamplingInterval', { interval: 1000 });
      await post('Profiler.start');
      started = true;
      let acc = 0;
      const endAt = Date.now() + 100;
      while (Date.now() < endAt) {
        acc += Math.sqrt(acc + 1);
      }
      const stopped = await post('Profiler.stop');
      started = false;
      const prof = stopped.profile;
      const nodes = prof.nodes || [];
      const samples = prof.samples || [];
      const deltas = prof.timeDeltas || [];
      return (
        acc > 0
        && Array.isArray(nodes) && nodes.length > 0
        && nodes.every(n => typeof n.id === 'number' && n.callFrame && typeof n.callFrame.functionName === 'string')
        && Array.isArray(prof.samples) && Array.isArray(prof.timeDeltas)
        && Math.abs(deltas.length - samples.length) <= 1
        && typeof prof.startTime === 'number' && typeof prof.endTime === 'number'
        && prof.endTime >= prof.startTime
      );
    } finally {
      try {
        if (started) { await post('Profiler.stop'); }
        await post('Profiler.disable');
      } catch {}
    }
  })],

  ['adv_two_concurrent_sessions_same_isolate', () => guarded(async () => {
    const s2 = new inspector.Session();
    const post2 = (method, params = {}) => new Promise((resolve, reject) => {
      s2.post(method, params, (err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
    s2.connect();
    try {
      const [id1, id2] = await Promise.all([post('Runtime.getIsolateId'), post2('Runtime.getIsolateId')]);
      const ev2 = await post2('Runtime.evaluate', { expression: '6*7', returnByValue: true });
      const urlDuring = inspector.url();
      s2.disconnect();
      const stillS1 = await post('Runtime.evaluate', { expression: '2+3', returnByValue: true });
      return (
        id1.id === id2.id && typeof id1.id === 'string' && id1.id.length > 0
        && ev2.result.value === 42
        && urlDuring === undefined && inspector.url() === undefined
        && stillS1.result.value === 5
      );
    } finally {
      try { s2.disconnect(); } catch {}
    }
  })],

  ['adv_post_two_arg_overload_callback_once', () => guarded(async () => {
    let calls = 0;
    let r2arg = null;
    await new Promise((resolve, reject) => {
      session.post('Runtime.getIsolateId', (err, res) => {
        calls += 1;
        if (err) { reject(err); return; }
        r2arg = res;
        resolve();
      });
    });
    await new Promise(r => setTimeout(r, 25));
    const r3arg = await post('Runtime.getIsolateId', {});
    return calls === 1 && r2arg && r2arg.id === r3arg.id && typeof r2arg.id === 'string' && r2arg.id.length > 0;
  })],

  ['adv_released_object_handle_reuse_fails', () => guarded(async () => {
    const r = await post('Runtime.evaluate', { expression: '({x: 5})' });
    const oid = r.result.objectId;
    await post('Runtime.releaseObject', { objectId: oid });
    let reuseErr = null;
    try {
      await post('Runtime.callFunctionOn', { objectId: oid, functionDeclaration: 'function() { return this.x; }', returnByValue: true });
    } catch (e) {
      reuseErr = e;
    }
    return (
      reuseErr instanceof Error
      && reuseErr.code === 'ERR_INSPECTOR_COMMAND'
      && reuseErr.message.includes('-32000')
      && reuseErr.message.includes('Could not find object with given id')
    );
  })],

  ['adv_evaluate_sync_vs_promise_and_url_stays_undefined', () => guarded(async () => {
    const s1 = await post('Runtime.evaluate', { expression: 'String(123).padStart(5, "0")', returnByValue: true });
    const s2 = await post('Runtime.evaluate', { expression: 'async function f(){ return "ASYNC_OK"; } f()', awaitPromise: true, returnByValue: true });
    return s1.result.value === '00123' && s2.result.value === 'ASYNC_OK' && inspector.url() === urlBeforeConnect && urlBeforeConnect === undefined;
  })],
];

const results = [];
try {
  for (const [name, fn] of checks) {
    results.push([name, await fn()]);
  }
} finally {
  try { session.disconnect(); } catch {}
}

if (inspector.url() !== undefined) {
  process.exit(1);
}
const failed = results.filter(([, ok]) => ok !== true).map(([k]) => k);
if (results.length !== 10 || failed.length > 0) {
  process.stdout.write('FAILED: ' + failed.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_call_function_on_side_effect_guard=true
adv_side_effect_switch_on_off_contrast=true
adv_primitive_value_even_without_return_by_value=true
adv_exception_details_metadata_fields=true
adv_promise_handle_vs_await_value=true
adv_profiler_structural_invariants=true
adv_two_concurrent_sessions_same_isolate=true
adv_post_two_arg_overload_callback_once=true
adv_released_object_handle_reuse_fails=true
adv_evaluate_sync_vs_promise_and_url_stays_undefined=true
```

前两项把副作用保护机制从表达式求值扩展到对象方法调用，并用开关对照证明因果。`adv_call_function_on_side_effect_guard=true` 对一个 `{a:10}` 远程对象句柄调用修改 `this.a` 的函数并开启 `throwOnSideEffect`，调用被拦截且 `result.description` 首行精确为固定的 `EvalError` 副作用提示；随后只读该字段返回值仍是 10，证明修改确实没发生；接着在同一个对象上用 `throwOnSideEffect` 调用纯计算函数并传入参数，正常返回 13 且无异常详情。`adv_side_effect_switch_on_off_contrast=true` 用同一个自执行函数表达式做正反对照：开启保护时表达式被拦截、首行匹配 `EvalError` 标记，随后查询全局变量类型为 `undefined`；关闭保护再执行同一表达式则正常返回数字 7，全局对象的属性值也变成了 1，最后脚本主动执行 `delete` 清理该测试全局变量。正反对照说明拦截效果完全来自 `throwOnSideEffect` 参数，而不是表达式本身语法或执行环境异常。

第三到第五项深挖返回值与异常元数据细节。`adv_primitive_value_even_without_return_by_value=true` 纠正了「不开 `returnByValue` 一切值都只给句柄」的过度概括：数字与字符串原始值在 `returnByValue` 取假时依然直接带 `value`（分别为 42 和预期字符串），且不产生 `objectId`；同时对普通非 Promise 数值开启 `awaitPromise` 也照常返回 123 而不报错。`adv_exception_details_metadata_fields=true` 抛出 `RangeError` 后检查 `exceptionDetails` 的结构字段：`exceptionId` 为数值，零起始的 `lineNumber` 为整数 0，`columnNumber` 为非负整数，`scriptId` 转成字符串非空，嵌套 `exception` 对象的 `type` 为对象且其 `description` 首行精确为 `RangeError` 加测试标记。Promise 对象句柄与兑现值也有明确分工，`adv_promise_handle_vs_await_value=true` 对比同一兑现 Promise 表达式的两种取法：开启 `awaitPromise` 加按值返回时，`result.value` 直接拿到含预期属性的普通对象；不开 `awaitPromise` 并关闭按值返回时，`result` 给的是 Promise 对象的 `objectId` 句柄，对该句柄调用函数检查 `typeof this.then` 返回字符串 `function`，随后释放句柄返回空对象。这里呼应一个实测中很容易踩的点：如果不开 `awaitPromise` 却给 Promise 开按值返回，V8 会把 Promise 当普通对象做值序列化（自有可枚举属性为空），结果里反而没有 `objectId`，想要 Promise 句柄应当关闭按值返回。

第六到第八项验证性能分析、多会话与回调重载。`adv_profiler_structural_invariants=true` 按完整流程开启 `Profiler`、设 1000 微秒采样间隔、启动后跑约 100 毫秒纯计算忙循环再停止并关闭域：采样 `nodes` 非空且每个节点的 `id` 是数值、`callFrame.functionName` 是字符串，`samples` 与 `timeDeltas` 都是数组且长度差不超过 1，`startTime` 与 `endTime` 为数值且 `endTime` 不小于 `startTime`；无论快慢机器或高负载下采样边界怎么浮动，这些不变量都成立。`adv_two_concurrent_sessions_same_isolate=true` 在第一个会话仍连接时再开第二个 `Session` 连接同一进程：两个会话并发查询 `Runtime.getIsolateId` 得到的 `id` 字符串完全相同（同一 V8 隔离区），第二个会话求值算术得 42 且 `inspector.url()` 保持 `undefined`，断开第二个后第一个会话照常求值得 5，证明同进程多会话互不抢占。`adv_post_two_arg_overload_callback_once=true` 验证省略参数对象的二参数 `session.post` 重载可用，回调在额外等待 25 毫秒后计数仍精确为 1，返回的隔离区 id 与三参数形式一致。

最后两项收束句柄生命周期与连接状态边界。`adv_released_object_handle_reuse_fails=true` 对 `({x:5})` 对象先正常释放 `objectId`，紧接着复用同一个句柄调 `Runtime.callFunctionOn`：这次 `post` Promise 走 reject，错误实例 `code` 精确为 `ERR_INSPECTOR_COMMAND`，消息包含 `-32000` 服务器错误码与找不到该对象句柄的英文提示，且不含任何路径或动态地址文本。这印证了远程对象句柄是强生命周期管理的引用：释放前有效、释放后立即失效且报错走协议错误通道。`adv_evaluate_sync_vs_promise_and_url_stays_undefined=true` 分别求值同步字符串格式化函数调用（返回 `00123`）与 `async` 函数调用配 `awaitPromise`（返回 `ASYNC_OK`），并再次确认整个会话期间 `inspector.url()` 恒等于连接前的 `undefined`。全部检查跑完断开主会话后，脚本立即正常退出，stderr 为 0。

## 注意事项与适用边界

- `node:inspector` 的进程内 `Session` 只能调试当前进程自己的 V8 运行时；若要连接独立子进程或远端服务，需要使用网络 CDP 客户端而非这个内置进程内会话对象。
- 调用 `session.disconnect()` 之后再调 `session.post` 会同步抛出会话未连接错误，实测消息为 `Session is not connected`；封装复用逻辑时必须先确认连接状态有效。
- 开启 `throwOnSideEffect` 只能拦截求值过程中可检测的副作用，并不是完整的沙箱安全边界；不要把它当成执行恶意不可信代码的安全隔离机制，跨信任边界代码仍需进程隔离。
- 本文结论在 Node.js v26.13.1 Windows 版实测；`Profiler` 采样节点数、`timeDeltas` 与 `samples` 精确长度以及堆统计字节数会随运行状态变化，自动化测试只应断言本文给出的结构不变量。

