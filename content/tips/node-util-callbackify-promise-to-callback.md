---
title: util.callbackify 陷阱：同步抛错、回调参数个数与假值拒绝
slug: node-util-callbackify-promise-to-callback
summary: callbackify 成功传 null 和值两参、拒绝传单参，但同步 throw 会同步逃逸。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-08'
publishedAt: '2026-09-08'
tags:
- nodejs
- util
- callbackify
- promise
---

本篇在 Node.js v26.13.1（Windows）上实测 `util.callbackify` 把返回 Promise 的函数转成 Node 风格回调函数时的参数校验、回调参数个数、异步时序、同步异常逃逸、`this` 保留与 `promisify` 往返边界。

`util.callbackify` 与 `util.promisify` 名字对称，很多团队于是默认它也是严格对称的双向转换器：以为只要包一层，原来的函数就能像所有标准回调 API 那样「结果走第二个参数、错误走第一个参数、任何情况都不从调用行同步抛异常」。实测会打破这种直觉：`callbackify` 内部实现是拿到原函数返回值后立刻链式调用 `.then(...)`，所以在 `.then` 成功接上去之前发生的两类事——原函数本身同步 `throw`、或者原函数同步 `return` 了一个没有 `.then` 方法的普通值——都会原封不动地从调用包装函数的那一行同步抛出，根本不调用你传进去的回调！

在 Promise 正常结算路径上回调契约很规整：成功固定传两参 `(null, value)`，首参是 `null` 不是 `undefined`，resolve `undefined` 也传两参；失败通常只传单参 `(err)`，但若拒绝理由是 `0`、`undefined` 等假值，Node 会包装成 `ERR_FALSY_VALUE_REJECTION` 错误对象并把原值放进 `.reason`，防止 `if (err)` 把错误误判成成功。

另外两个高频坑在参数列表上：回调必须作为最后一个实参传入，漏传、回调后再多跟参数、或末参不是函数，都会同步抛 `ERR_INVALID_ARG_TYPE`；同时包装函数的同步返回值永远是 `undefined`，真正的值只能通过稍后异步触发的回调拿到。下面用真实断言把这些边界钉死。

## 操作与核心参数

下面这段代码直接保存为 `.mjs` 用 Node v26.13.1 运行，使用顶层 `await` 串起六组演示，所有回调都用带三秒超时并在触发后 `clearTimeout` 的 Promise 包装，绝不会让脚本无限挂起。前半部分依次打印成功路径的 `(null, 21)` 两参结构、reject 路径的单参 `TypeError` 结构，以及 `throw 0` 触发 `ERR_FALSY_VALUE_REJECTION` 包装后 `.reason` 保留 `0` 的证据。

后半部分在主线程用 `try/catch` 直接演示两个最容易漏掉的同步异常通道——非 async 原函数同步抛 `RangeError` 被外层当场接住且回调未执行、原函数普通 `return` 数字触发 `'ReflectApply(...).then is not a function'` 的 `TypeError`（无错误码且回调未执行），最后验证对象方法调用时 `this` 上下文保留以及 `promisify` 包回 `callbackify` 的数值往返结果。代码中没有任何会逃逸成未捕获异常的 Promise 拒绝，因此 `stderr` 严格为空且多轮运行输出逐字节一致。

```javascript
import util from 'node:util';

function callCb(wrapper, ...args) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TIMEOUT')), 3000);
    wrapper(...args, (...cbArgs) => {
      clearTimeout(timer);
      resolve(cbArgs);
    });
  });
}

const fOk = util.callbackify(async (x) => x * 3);
let syncRet;
const pOk = new Promise((resolve) => {
  syncRet = fOk(7, (...a) => resolve(a));
});
const okArgs = await pOk;
console.log('success:', okArgs.length, okArgs[0] === null, okArgs[1], 'syncRetUndef=' + (syncRet === undefined));

const rArgs = await callCb(util.callbackify(async () => { throw new TypeError('CB_ERR_88'); }));
console.log('reject:', rArgs.length, rArgs[0].name, rArgs[0].message);

const fArgs = await callCb(util.callbackify(async () => { throw 0; }));
console.log('falsy reject:', fArgs.length, fArgs[0].code, 'reason=' + fArgs[0].reason);

const origErr = new RangeError('SYNC_RANGE_9');
const wThrow = util.callbackify(() => { throw origErr; });
let cbCalledThrow = false;
try {
  wThrow(() => { cbCalledThrow = true; });
} catch (e) {
  console.log('sync throw:', e === origErr, e.name, 'cbCalled=' + cbCalledThrow);
}

let cbCalledNonP = false;
try {
  util.callbackify((x) => x + 1)(1, () => { cbCalledNonP = true; });
} catch (e) {
  console.log('non-promise return:', e instanceof TypeError, 'code=' + e.code, 'cbCalled=' + cbCalledNonP);
}

const obj = { factor: 10, m: util.callbackify(function(n) { return Promise.resolve(this.factor * n); }) };
const mArgs = await callCb((...a) => obj.m(...a), 4);
const roundTrip = await util.promisify(util.callbackify(async (a, b) => a + b))(20, 22);
console.log('this factor result:', mArgs[1], 'roundtrip 20+22:', roundTrip);
```

| Node.js v26.13.1 实测行为与边界 | 返回值或回调签名 | Node.js v26.13.1 实测行为与边界 |
|---|---|---|
| `util.callbackify(originalFn)` | 包装期同步返回包装函数，原对象必须是可调用函数 | 传非函数（如数字、字符串）在包装那一刻同步抛 `ERR_INVALID_ARG_TYPE` 的 `TypeError` |
| `wrapped(...args, lastArg)` | 包装函数调用时最后一个实参必须是回调函数 | 漏传回调、回调后多跟参数或末参不是函数都同步抛 `ERR_INVALID_ARG_TYPE` 且不执行原函数体 |
| 成功路径回调 `(null, value)` | 固定两个实参：首参为 `null`、第二参为 resolve 值 | 即使 resolve `undefined` 也传两参 `(null, undefined)`；包装函数同步返回值是 `undefined` |
| `callbackify` 拒绝路径回调 `(err)` | 通常只传一个实参（rejection reason） | 原 Error 对象引用原样传入；若 reason 为 falsy 则包装成 `ERR_FALSY_VALUE_REJECTION` |
| 非 async 原函数同步 `throw` | 不从回调报错，而是同步抛异常给外层调用栈 | 外层 `try/catch` 当场接到原异常同一引用，回调完全不被调用，后续代码行照常运行 |
| 原函数返回非 thenable 普通值时 | 同步抛 `TypeError` 且不调用回调 | 内部 `.then` 调用失败，Node 26 实测消息为 ReflectApply 相关文案，`e.code` 为 `undefined` |
| 与 `util.promisify` 组合往返 | `promisify(callbackify(fn))` 可再拿回 Promise 函数 | 单值 resolve 往返严丝合缝（拒绝也原样传播）；多值回调与假值语义按各自默认规则处理 |

## 把 Promise 模块适配进遗留回调接口的安全接法

设想团队维护一个已经跑了多年的 Node.js 服务：核心任务调度器只接受 Node 风格的回调接口（形如 `task(input, function(err, result) { ... })`），而新重写的底层计算模块已经全部改成 `async function` 并返回 Promise。你希望直接用 `util.callbackify` 包一层就把新模块挂进旧调度器，又担心上线后遇到偶发崩溃或未捕获异常把进程带崩。要把这套适配做稳，第一步就是先确认被包装的原函数「永远返回真 Promise 或 thenable」并且「自身不会同步抛异常」。最省心的办法是在包装之前给原函数统一套一层 `async function` 外壳（或者直接声明成 `async` 函数）：因为 `async` 函数体内的任何同步 `throw` 都会被 JS 引擎自动转成 rejected Promise，返回非 Promise 值也会自动包成 fulfilled Promise，于是同步 `throw` 与普通 `return` 两类同步异常通道全部被收编进 `.then` 拒绝分支，最终都走异步 `cb(err)`，调用方不再需要为同一入口准备「回调 + try/catch」两套错误处理。

第二步是正确理解回调回来时的参数与线程时序。旧调度器如果写的是 `if (err) return handle(err); return ok(result)`，对普通 `Error` reject 和成功值都能无缝衔接，因为成功回调给的是 `(null, value)` 两个参数而 reject 给的是单参 Error。但要检查旧代码里有没有写 `arguments.length === 1` 或 `args[0] == null`（注意松散相等 `==` 会把 `null` 和 `undefined` 都判相等）的特殊逻辑：成功时 `args[0]` 是严格的 `null` 而不是 `undefined`，而失败时 `args.length` 只有 `1`。另外，由于 Promise 结算路径上的回调一定是异步触发（在调用包装函数的下一行之后才运行），旧调度器若错误地依赖「调用后立即同步返回结果到变量里」，必须改成在回调内部驱动下一步状态机，不能把 `callbackify` 包装函数的返回值赋给局部变量去用。

第三步是给测试和异常监控加上确定性的超时护栏。在适配初期用 `Promise.race` 或定时器给每次回调测试设一个上限（例如三秒），回调一触发就 `clearTimeout` 清掉定时器，这样一旦包装逻辑写错导致回调迟迟不来，测试会明确失败而不是 CI 卡死五分钟。同时保留对 `ERR_INVALID_ARG_TYPE` 和同步 `TypeError` 的快速失败断言：如果上游某个接口悄悄从返回 Promise 退化成了返回普通对象，`callbackify` 当场抛出的 `TypeError` 正是帮你第一时间发现上游契约破坏的哨兵，不要在调用外层写一个捕获所有异常后静默忽略的兜底把这个问题埋掉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';

function callArgs(wrapper, ...args) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CB_TIMEOUT_3S')), 3000);
    wrapper(...args, (...cbArgs) => {
      clearTimeout(timer);
      resolve(cbArgs);
    });
  });
}

function captureThrow(fn) {
  try {
    fn();
  } catch (e) {
    return { threw: true, err: e };
  }
  return { threw: false, err: null };
}

const results = [];
async function check(key, fn) {
  let ok = false;
  try {
    ok = (await fn()) === true;
  } catch {
    ok = false;
  }
  results.push([key, ok]);
}

await check('callbackify_function_and_wrap_non_function_typeerror', () => {
  if (typeof util.callbackify !== 'function') return false;
  const a = captureThrow(() => util.callbackify(123));
  const b = captureThrow(() => util.callbackify('not-fn'));
  return a.threw && a.err instanceof TypeError && a.err.code === 'ERR_INVALID_ARG_TYPE'
    && b.threw && b.err instanceof TypeError && b.err.code === 'ERR_INVALID_ARG_TYPE';
});

await check('callback_last_arg_validated_err_invalid_arg_type', () => {
  const f = util.callbackify(async (a, b) => a + b);
  const r1 = captureThrow(() => f(3, 4));
  const r2 = captureThrow(() => f(3, 4, () => {}, 'EXTRA'));
  const r3 = captureThrow(() => f(3, 4, 123));
  return [r1, r2, r3].every(r => r.threw && r.err instanceof TypeError && r.err.code === 'ERR_INVALID_ARG_TYPE') && f.length === 3;
});

await check('success_callback_two_args_null_first', async () => {
  const f = util.callbackify(async (x) => x * 3);
  let retSync;
  const p = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('T')), 3000);
    retSync = f(7, (...args) => { clearTimeout(timer); resolve(args); });
  });
  const args = await p;
  return args.length === 2 && args[0] === null && args[0] !== undefined && args[1] === 21 && retSync === undefined;
});

await check('resolve_undefined_still_two_args_null_undefined', async () => {
  const f = util.callbackify(async () => undefined);
  let syncRet = 'unset';
  const p = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('T')), 3000);
    syncRet = f((...a) => { clearTimeout(timer); resolve(a); });
  });
  const args = await p;
  return args.length === 2 && args[0] === null && args[1] === undefined && syncRet === undefined;
});

await check('reject_callback_one_arg_exact_error_and_sync_undefined', async () => {
  const sentinel = new TypeError('CB_ERR_88');
  const f = util.callbackify(async () => { throw sentinel; });
  let syncRet = 'unset';
  const p = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('T')), 3000);
    syncRet = f((...a) => { clearTimeout(timer); resolve(a); });
  });
  const args = await p;
  return args.length === 1 && args[0] === sentinel && args[0].name === 'TypeError' && args[0].message === 'CB_ERR_88' && args[1] === undefined && syncRet === undefined;
});

await check('non_async_promise_reject_and_thenable_supported', async () => {
  const r1 = await callArgs(util.callbackify(() => Promise.resolve(55)));
  const r2 = await callArgs(util.callbackify(() => Promise.reject(new Error('REJ_P_55'))));
  const r3 = await callArgs(util.callbackify(() => ({ then(onF) { onF(99); } })));
  return r1.length === 2 && r1[0] === null && r1[1] === 55
    && r2.length === 1 && r2[0] instanceof Error && r2[0].message === 'REJ_P_55'
    && r3.length === 2 && r3[0] === null && r3[1] === 99;
});

await check('callback_always_async_after_sync_line_order', async () => {
  const order = [];
  const f = util.callbackify(async () => 'immediate');
  const p = new Promise((resolve) => {
    order.push('beforeCall');
    f((err, val) => { order.push('cb:' + val); resolve(); });
    order.push('afterInvokeSyncLine');
  });
  await p;
  return order.join(' -> ') === 'beforeCall -> afterInvokeSyncLine -> cb:immediate';
});

await check('sync_throw_rethrown_sync_callback_never_called', () => {
  const origErr = new RangeError('SYNC_RANGE_9');
  const cb = util.callbackify(() => { throw origErr; });
  let cbCalledB = false;
  let afterTryLineReached = false;
  const r = captureThrow(() => { cb(() => { cbCalledB = true; }); });
  afterTryLineReached = true;
  return r.threw && r.err === origErr && r.err instanceof RangeError && r.err.name === 'RangeError'
    && r.err.message === 'SYNC_RANGE_9' && cbCalledB === false && afterTryLineReached;
});

await check('non_promise_return_throws_typeerror_no_code_sync', () => {
  const cb = util.callbackify((x) => x + 1);
  let cbCalledA = false;
  const r = captureThrow(() => cb(1, () => { cbCalledA = true; }));
  return r.threw && r.err instanceof TypeError && r.err.name === 'TypeError'
    && r.err.code === undefined && r.err.message === 'ReflectApply(...).then is not a function' && cbCalledA === false;
});

await check('wrapper_name_length_and_own_props_copied', () => {
  async function origFn(a, b, c) { return a + b + c; }
  origFn.customTag = 'T77';
  const cb = util.callbackify(origFn);
  return cb.length === 4 && origFn.length === 3 && cb.name === 'origFnCallbackified' && cb.customTag === 'T77' && cb.customTag !== undefined;
});

if (!results.every(([, v]) => v)) {
  for (const [k, v] of results) {
    if (!v) console.log('FAILED: ' + k);
  }
  process.exitCode = 1;
} else {
  for (const [k] of results) {
    console.log(`${k}=true`);
  }
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
callbackify_function_and_wrap_non_function_typeerror=true
callback_last_arg_validated_err_invalid_arg_type=true
success_callback_two_args_null_first=true
resolve_undefined_still_two_args_null_undefined=true
reject_callback_one_arg_exact_error_and_sync_undefined=true
non_async_promise_reject_and_thenable_supported=true
callback_always_async_after_sync_line_order=true
sync_throw_rethrown_sync_callback_never_called=true
non_promise_return_throws_typeerror_no_code_sync=true
wrapper_name_length_and_own_props_copied=true
```

![util.callbackify 陷阱：同步抛错、回调参数个数与假值拒绝 终端实测输出截图](/images/node-util-callbackify-promise-to-callback-output.png)

basic 脚本从包装期校验与调用期参数校验开始验证。`callbackify_function_and_wrap_non_function_typeerror=true` 确认 `typeof util.callbackify` 是 `'function'`，而给 `util.callbackify` 传数字 `123` 或字符串 `'not-fn'` 时，在「调用包装函数那一刻」就同步抛出 `TypeError`（`instanceof TypeError` 为真）且 `e.code` 精确为 `'ERR_INVALID_ARG_TYPE'`——注意这发生在你还没调用返回的包装函数之前，属于包装期参数类型校验。`callback_last_arg_validated_err_invalid_arg_type=true` 则针对 `async (a, b) => a + b` 包装出的 `f` 测了三种漏传或错位回调写法：`f(3, 4)`（漏传回调）、`f(3, 4, () => {}, 'EXTRA')`（虽然传了一个函数但后面多跟了参数 `'EXTRA'`，导致最后一个实参变成字符串而非函数）以及 `f(3, 4, 123)`（末参是数字不是函数），三者全部同步抛 `TypeError` 且 `code` 为 `'ERR_INVALID_ARG_TYPE'`。这揭示了一个重要规则：`callbackify` 找回调只看「最后一个实参」而不去中间位置扫描，同时返回的包装函数 `.length` 是原函数形参数加 `1`（两项相加为 `3`），调用方传参个数必须对应「原参数 + 末尾一个回调」。

成功路径的两条检查把回调实参个数与同步返回值测得很细。`success_callback_two_args_null_first=true` 调用 `callbackify(async x => x * 3)(7, cb)` 并记录包装函数同步返回值，回调触发后确认 `args.length === 2`、`args[0] === null` 为真而 `args[0] !== undefined`（首参是 `null` 不是 `undefined`）、`args[1] === 21`，同时包装函数的同步返回值是 `undefined`——结果绝不会通过同步 `return` 给调用方。`resolve_undefined_still_two_args_null_undefined=true` 补上最容易被忽略的边界：当原 Promise resolve 的就是 `undefined` 时，回调依然收到 `2` 个实参，`args[0] === null` 且 `args[1] === undefined`（是 `(null, undefined)` 两个参数，不是只传 `(null)` 一个参数），包装函数同步返回值同样是 `undefined`。这对依赖 `arguments.length` 做分支判断的老式回调工具函数非常关键。

失败路径与输入形态由 `reject_callback_one_arg_exact_error_and_sync_undefined=true` 和 `non_async_promise_reject_and_thenable_supported=true` 覆盖。前者让原 async 函数抛出预先创建好的同一个 `TypeError('CB_ERR_88')` 实例，回调触发时确认 `args.length === 1`（严格只传一个实参，不是两个）、`args[0] === sentinel`（原 Error 对象引用一模一样，没有被包新对象或拷贝）、`args[0].name` 为 `'TypeError'`、`message` 为 `'CB_ERR_88'`，而 `args[1] === undefined` 只是因为第二个实参根本不存在，包装函数同步返回值依然是 `undefined`。后者证明能不能用 `callbackify` 跟函数前面有没有写 `async` 关键字无关，关键在于返回值能不能调 `.then`：普通非 async 函数 `return Promise.resolve(55)` 回调拿到 `(null, 55)`；`return Promise.reject(new Error('REJ_P_55'))` 回调收到单参 Error 且消息为 `'REJ_P_55'`；甚至返回一个根本不是 `Promise` 实例、只带 `then(onF)` 方法的普通对象字面量 thenable，回调也能正常收到两参 `(null, 99)`。原因是内部直接对返回值做 `.then` 调用而非检查 `instanceof Promise`。basic 后半段专门区分「异步走回调」与「同步抛异常」两条截然不同的通道。`callback_always_async_after_sync_line_order=true` 记录执行顺序数组：在调用包装函数前推入 `'beforeCall'`，调用返回后同一同步行紧接着推入 `'afterInvokeSyncLine'`，在回调里推入 `'cb:' + val`，最终拼接结果精确等于 `'beforeCall -> afterInvokeSyncLine -> cb:immediate'`。即使原 async 函数立即返回 `'immediate'`，成功回调也绝不会在调用那一行的同步栈里执行（内部经由 `.then` 与微任务/`nextTick` 调度），因此走 Promise 结算路径时不会出现 Zalgo 式的同步异步混发。`sync_throw_rethrown_sync_callback_never_called=true` 对照非 async 原函数同步抛出 `new RangeError('SYNC_RANGE_9')`：外层 `try { cb(...) } catch (e)` 当场在 `cb(...)` 那一行抓到异常，`e === origErr`（原始异常引用本身）且 `e instanceof RangeError`，回调里的计数标记保持 `false`（回调一次都没被调用），而 `try/catch` 之后的同步代码行照常执行。

`non_promise_return_throws_typeerror_no_code_sync=true` 测了另一类同步逃逸：包装一个普通返回 `x + 1`（普通数字）的非 async 函数，调用时同步抛出 `TypeError`（`e.name` 为 `'TypeError'`），但 `e.code === undefined`（没有 `ERR_` 开头的 Node 错误码），在 Node v26.13.1 中错误消息精确为 `'ReflectApply(...).then is not a function'`，同样回调未被调用。原因在于源码内部用 `ReflectApply(...).then(...)` 直接链式调用，如果 `ReflectApply` 返回的是普通数字，访问 `.then` 就当场抛 `TypeError`，而且发生在进入 Promise 链之前。最后 `wrapper_name_length_and_own_props_copied=true` 补充元数据与属性拷贝行为：给三形参命名函数 `origFn` 自定义一个 `customTag` 属性后再包装，包装函数 `cb.length` 为 `4`（原 `length` 加 `1`）、`cb.name` 为 `'origFnCallbackified'`（原名拼接 `'Callbackified'` 后缀），且自定义自有属性被复制到包装函数上（`cb.customTag` 等于 `'T77'`）。

## 常见报错与排查对照

下表整理了在 Node.js 中使用 `util.callbackify` 时最容易误判的报错形态、触发条件与安全处理策略，方便对照定位为什么回调没收到错误。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 包装时报 `ERR_INVALID_ARG_TYPE` | 传给 `util.callbackify` 的原对象不是函数 | 先用 `typeof fn === 'function'` 检查或修正导入路径确认模块导出的是函数 |
| 调用包装函数抛 `ERR_INVALID_ARG_TYPE` | 末参不是函数（漏传、回调不在最后、传了非函数） | 把回调放到所有实参的最后一位，传参个数按原参数个数加一核对 |
| `callbackify` 回调未触发却直接抛错 | 原函数同步 throw 或返回非 Promise 值导致同步抛错 | 原函数改为 `async` 或在调用处套 `try/catch` 接住同步异常通道 |
| `catch` 不到拒绝且进程抛未处理拒绝 | 错误处理误把 `callbackify` 包装函数返回值当 Promise `await` | 不要对包装函数返回值 `await`（它是 `undefined`），只在回调里处理结果与错误 |
| 用 `if (err)` 判断时假值错误变特殊 Error | 原 Promise reject 了 `0` 或 `undefined` 等 falsy 理由 | 处理 `e.code` 为 `ERR_FALSY_VALUE_REJECTION` 时读 `e.reason` 取回原始拒绝值 |
| 老式回调检查 `arguments.length` 分支异常 | 拒绝路径只传一个参数而成功恒传两个参数 | 按 `if (err)` 先分流错误与成功，不要靠 `args.length` 猜测成功参数是否为空 |
| 误用 `promisify` 逆转换多值丢失 | 原回调 API 回传多个成功值而默认 `promisify` 只取第一个 | 统一接口为单值 resolve，或在设计 API 时显式返回对象把多个字段打包进去 |

## this 绑定、promisify 往返与假值拒绝包装机制

进阶脚本在十个独立检查里深挖 `callbackify` 的底层上下文与组合行为：验证作为对象方法调用和用 `.bind` 指定接收者时 `this` 的保留效果、`promisify` 与 `callbackify` 互包后的往返数值和拒绝传播，以及多值成功回调被默认规则截断的边界。

后半部分集中验证 `promisify.custom` 符号属性在包装前后的存在与否、各类 falsy 拒绝理由统一被包装成 `ERR_FALSY_VALUE_REJECTION` 且 `.reason` 保留原值的规则、truthy 非 Error 拒绝值（字符串与普通对象）原样透传的规则、参数校验先于原函数体执行、类构造函数被包装后的同步 `TypeError`，以及并发多次调用同一包装函数时的相互隔离性。

```javascript
import util from 'node:util';

function callArgs(wrapper, ...args) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CB_TIMEOUT_3S')), 3000);
    wrapper(...args, (...cbArgs) => {
      clearTimeout(timer);
      resolve(cbArgs);
    });
  });
}

function captureThrow(fn) {
  try {
    fn();
  } catch (e) {
    return { threw: true, err: e };
  }
  return { threw: false, err: null };
}

const results = [];
async function check(key, fn) {
  let ok = false;
  try {
    ok = (await fn()) === true;
  } catch {
    ok = false;
  }
  results.push([key, ok]);
}

await check('this_preserved_method_and_call_binding', async () => {
  const obj = { factor: 10 };
  obj.m = util.callbackify(function(n) { return Promise.resolve(this.factor * n); });
  const r1 = await callArgs((...a) => obj.m(...a), 4);
  const obj2 = { base: 100, m: util.callbackify(async function(v) { return this.base + v; }) };
  const r2 = await callArgs((...a) => obj2.m(...a), 23);
  const r3 = await callArgs(obj2.m.bind({ base: 500 }), 7);
  return r1[1] === 40 && r1[0] === null && r2[1] === 123 && r3[1] === 507;
});

await check('promisify_callbackify_roundtrip_values_and_undefined', async () => {
  const add = async (a, b) => a + b;
  const rt = util.promisify(util.callbackify(add));
  const v1 = await rt(20, 22);
  const mul = async (a, b) => a * b;
  const v2 = await util.promisify(util.callbackify(mul))(6, 7);
  const u = await util.promisify(util.callbackify(async () => undefined))();
  return v1 === 42 && v2 === 42 && u === undefined && rt !== add;
});

await check('roundtrip_rejection_propagates_same_error_type', async () => {
  const rt = util.promisify(util.callbackify(async () => { throw new RangeError('RT_ERR'); }));
  try {
    await rt();
    return false;
  } catch (e) {
    return e instanceof RangeError && e.message === 'RT_ERR';
  }
});

await check('promisify_default_only_first_multi_success_value', async () => {
  const multiCbApi = (x, callback) => callback(null, x + 1, x + 2);
  const pm = util.promisify(multiCbApi);
  const v = await pm(10);
  const cbify = util.callbackify(async () => [11, 12]);
  const args = await callArgs(cbify);
  return v === 11 && args.length === 2 && Array.isArray(args[1]) && args[1].length === 2 && args[1][0] === 11 && args[1][1] === 12;
});

await check('promisify_custom_symbol_copied_only_if_present', () => {
  const k = util.promisify.custom;
  const origA = async (x) => x + 1;
  const cbA = util.callbackify(origA);
  const fnCustom = () => 'CUSTOM_SENTINEL';
  const origB = async (x) => x * 2;
  origB[k] = fnCustom;
  const cbB = util.callbackify(origB);
  return cbA[k] === undefined && cbB[k] === fnCustom;
});

await check('falsy_rejection_wrapped_err_falsy_value_rejection', async () => {
  const cases = [0, undefined, null, false, ''];
  const vals = [];
  for (const v of cases) {
    const args = await callArgs(util.callbackify(async () => { throw v; }));
    if (args.length !== 1) return false;
    const e = args[0];
    if (!(e instanceof Error) || e.code !== 'ERR_FALSY_VALUE_REJECTION' || e.message !== 'Promise was rejected with falsy value' || !Object.is(e.reason, v)) {
      return false;
    }
    vals.push(e.code);
  }
  return vals.length === 5;
});

await check('truthy_non_error_rejection_passthrough_unchanged', async () => {
  const a1 = await callArgs(util.callbackify(async () => { throw 'STR_R_9'; }));
  const objReason = { code: 'OBJ_REASON' };
  const a2 = await callArgs(util.callbackify(async () => { throw objReason; }));
  return a1.length === 1 && a1[0] === 'STR_R_9' && a2.length === 1 && a2[0] === objReason;
});

await check('callback_validation_runs_before_original_function_body', () => {
  let ran = false;
  const w = util.callbackify(() => { ran = true; throw new Error('BODY_RAN'); });
  const r = captureThrow(() => w(123));
  return r.threw && r.err.code === 'ERR_INVALID_ARG_TYPE' && ran === false;
});

await check('class_constructor_wrap_call_typeerror_no_code', () => {
  class Foo {}
  const w = util.callbackify(Foo);
  let called = false;
  const r = captureThrow(() => w(() => { called = true; }));
  return r.threw && r.err instanceof TypeError && r.err.code === undefined && called === false
    && r.err.message.includes('cannot be invoked without');
});

await check('concurrent_calls_isolated_and_arrow_props', async () => {
  const fn = async (v, ms) => new Promise((resolve) => setTimeout(() => resolve(v * 10), ms));
  const cb = util.callbackify(fn);
  const [r1, r2, r3] = await Promise.all([callArgs(cb, 1, 15), callArgs(cb, 2, 2), callArgs(cb, 3, 8)]);
  return r1[1] === 10 && r2[1] === 20 && r3[1] === 30 && cb.length === 3 && cb.name.endsWith('Callbackified');
});

if (!results.every(([, v]) => v)) {
  for (const [k, v] of results) {
    if (!v) console.log('FAILED: ' + k);
  }
  process.exitCode = 1;
} else {
  for (const [k] of results) {
    console.log(`${k}=true`);
  }
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
this_preserved_method_and_call_binding=true
promisify_callbackify_roundtrip_values_and_undefined=true
roundtrip_rejection_propagates_same_error_type=true
promisify_default_only_first_multi_success_value=true
promisify_custom_symbol_copied_only_if_present=true
falsy_rejection_wrapped_err_falsy_value_rejection=true
truthy_non_error_rejection_passthrough_unchanged=true
callback_validation_runs_before_original_function_body=true
class_constructor_wrap_call_typeerror_no_code=true
concurrent_calls_isolated_and_arrow_props=true
```

先讲 `this` 上下文与 `promisify` 往返的实测表现。`this_preserved_method_and_call_binding=true` 在对象上挂载包装后的函数：给 `{ factor: 10 }` 挂 `callbackify` 包装的普通函数 `function(n) { return Promise.resolve(this.factor * n); }` 后以方法形式调用，回调收到 `(null, 40)`；另一个带 `base = 100` 的对象方法 `callbackify(async function(v) { return this.base + v; })` 正常调用拿到 `123`，用 `.bind({ base: 500 })` 绑定自定义接收者后再传 `7` 拿到 `507`。这证实内部用 `ReflectApply` 把包装函数调用时的动态 `this` 原样转发给原函数，挂到对象上或改绑接收者都不丢上下文（但要注意如果用普通箭头函数或脱离接收者裸调用非绑定函数，`this` 自然遵循 JS 自身规则，关键在 `callbackify` 本身不会把 `this` 抹成 `null`）。`promisify_callbackify_roundtrip_values_and_undefined=true` 验证反向互包：对 `async (a, b) => a + b` 执行 `promisify(callbackify(...))` 后调用 `(20, 22)` 最终 resolve 为 `42`，乘法 `(6, 7)` 往返也得 `42`，连 `resolve(undefined)` 的往返结果也严格等于 `undefined`；同时实测新函数引用与原 `add` 并不相等（`rt !== add`），说明它确实是经历了一遍 Promise 到回调再回 Promise 的真实桥接包装，而不是直接把原函数引用还给你。

`roundtrip_rejection_propagates_same_error_type=true` 与 `promisify_default_only_first_multi_success_value=true` 补全往返与多值的不对称边界。前者对 `async () => { throw new RangeError('RT_ERR'); }` 做双重包装后执行并捕获拒绝，拿到的异常依然是 `instanceof RangeError` 且 `message` 为 `'RT_ERR'`——`callbackify` 把原拒绝 Error 原样作为首参传给回调，`promisify` 看到非空首参又原样作为拒绝原因抛出，错误类型和消息在往返中零损耗。后者验证多值场景的不对称：`multiCbApi` 调用 `callback(null, x + 1, x + 2)` 回传两个成功值，`promisify` 默认只 resolve 第一个值 `11`（`12` 被丢弃）；反过来让 `async` 函数 `resolve([11, 12])` 数组经 `callbackify` 转换，回调收到的是 `args.length === 2` 且第二参仍是完整数组 `[11, 12]`（`Array.isArray` 为真，长度 `2`），`callbackify` 绝不会把 resolve 的数组拆成 `(null, 11, 12)` 多参回调。所以保持「单值 resolve」接口最干净，想回传多个字段请返回一个对象或元组数组并明确约定。

`promisify_custom_symbol_copied_only_if_present=true` 解释了 `callbackify` 与 `promisify` 之间的属性拷贝细节：如果原函数 `origA` 本身没有挂 `util.promisify.custom` 自定义符号属性，包装后 `cbA[customSymbol]` 是 `undefined`（不会自动造一个指回原函数的捷径）；但如果包装前先给原函数 `origB` 赋值了自定义的 `promisify.custom` 函数 `fnCustom`，包装后 `cbB[customSymbol] === fnCustom` 为真（同一个函数引用原样复制过去）。结合 basic 里普通自有属性 `customTag` 也被复制，可以看出 `callbackify` 会拷贝原函数上的自有属性，`promisify.custom` 只是其中之一。再往下看本日最硬核的一条实测发现：`falsy_rejection_wrapped_err_falsy_value_rejection=true` 遍历了 `0`、`undefined`、`null`、`false`、空字符串这五种 falsy 拒绝理由，对每一个 `callbackify` 回调都断言到：实参个数严格为 `1`、收到的值是标准 `Error` 实例（`instanceof Error` 为真）、`e.code` 精确等于 `'ERR_FALSY_VALUE_REJECTION'`、`e.message` 精确等于 `'Promise was rejected with falsy value'`，并且 `Object.is(e.reason, 原始值)` 对每个值都为真（原始假值被完整保存在 `.reason` 属性上）。原因就是 Node 回调约定用 `if (err)` 判错，若真把 `0` 或 `undefined` 直接塞进首参，调用方会误以为没有错误而忽略失败，Node 因此用专门错误对象兜底。

相邻的 `truthy_non_error_rejection_passthrough_unchanged=true` 把上面这条规则的边界线划得极其精确：规则的分界线是「拒绝理由是否 truthy」而不是「是不是 Error 实例」！原函数抛非空字符串 `'STR_R_9'`（truthy 但不是 Error）时，回调收到 `1` 个实参且 `args[0] === 'STR_R_9'` 原样字符串，没有被强行转成 `Error`；抛普通对象字面量 `{ code: 'OBJ_REASON' }` 时同样 `args.length === 1` 且 `args[0] === objReason` 保持原对象引用。所以只有 falsy 拒绝会被包装，truthy 原始值一律原封不动透传。另外两项关于「同步阶段做什么」的检查是 `callback_validation_runs_before_original_function_body=true` 和 `class_constructor_wrap_call_typeerror_no_code=true`：前者让原函数体一旦运行就打标记并抛错，然后故意给包装函数传非函数末参 `123`，外层抓到 `code` 为 `'ERR_INVALID_ARG_TYPE'` 的错误且标记仍为 `false`——证明末参回调校验发生在原函数体执行之前，非法调用连原函数的副作用都不会触发。后者用 ES6 `class Foo {}` 测试：`class` 的 `typeof` 也是 `'function'`，所以 `callbackify(Foo)` 在包装阶段不报错，但调用包装函数时内部 `ReflectApply` 试图不用 `new` 调用类构造函数，同步抛出 `TypeError`（`e.code` 为 `undefined`，消息含 `'cannot be invoked without'`），回调标记保持 `false`——再次印证非 Promise 返回值和普通同步异常都走同步抛出通道。最后 `concurrent_calls_isolated_and_arrow_props=true` 用同一个包装函数并发发起三组 `(值, 延迟)` 分别为 `(1, 15ms)`、`(2, 2ms)`、`(3, 8ms)` 的调用，完成顺序虽然是第二组先、第三组次、第一组最后，但各自回调拿到的结果精确为 `10`、`20`、`30` 一一对应、互不串数据（每次调用的 `.then` 闭包各管各的参数与回调）；同时验证箭头函数 `fn` 的包装函数 `length` 为原形参数加一（`2 + 1 = 3`）且函数名 `.endsWith('Callbackified')` 成立。

## 注意事项与适用边界

- `callbackify` 不能兜住原函数的同步 `throw` 或普通非 Promise 返回，这两类错误会同步抛出且不调回调；包遗留函数前建议先把原函数改成 `async`。
- 调用包装函数时回调必须是最后一个实参，漏传或回调后再多跟参数都会同步抛 `ERR_INVALID_ARG_TYPE`，且原函数体根本不会执行。
- 成功回调首参是 `null` 且恒为两参；普通 reject 回调只有一个参数；reject falsy 值（如 `0`）时收到的是 `ERR_FALSY_VALUE_REJECTION` 错误，原值在 `.reason`。
- 包装函数调用后的同步返回值是 `undefined`，不要对它写 `.then` 或 `await`；回调本身经 Promise 链异步触发，断言异步结果时需加超时保护防测试挂死。

