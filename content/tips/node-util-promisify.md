---
title: Node.js util.promisify 与 callbackify 实战：this 绑定丢失、多值截断与 exec 特殊返回
slug: node-util-promisify
summary: 实测 util.promisify 与 callbackify 的多值截断、this 丢失、自定义符号与异常逃逸边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-17'
publishedAt: '2026-12-17'
tags:
- nodejs
- cli
- troubleshooting
---

`util.promisify` 能把老式 `(err, value) => ...` 回调函数包装成返回 Promise 的函数，`await` 起来优雅多了；`util.callbackify` 则反过来把返回 Promise 的函数包回回调风格。但官方文档里那几行用法背后藏着不少反直觉细节：

- 回调里给了多个成功参数（`cb(null, a, b)`），Promise 只会给你第一个；
- 类实例的方法直接摘下来传进 `promisify`，`this` 就丢了；
- `promisify(exec)` 返回的不是一个 stdout 字符串，而是 `{ stdout, stderr }`；
- `promisify` 能抓住同步 throw，却**抓不住异步回调函数体内部抛出的异常**（它会直接让整个 Node 进程崩溃）；
- `callbackify` 遇到非 `Error` 对象的 reject 原因时，原样塞给回调 `err`，并不帮你包装成 `Error`。

全部在 Node v26.13.1 实测跑给你看。

## 操作与核心参数

安全的 promisify 使用模板（特别注意方法绑定与内置现代替代）：

```javascript
import { promisify, callbackify } from 'node:util';
import { exec } from 'node:child_process';

// 1) 基本用法：Node 风格回调函数（第一个参数是 err）
function readThing(key, cb) {
  setImmediate(() => (key ? cb(null, { key }) : cb(new Error('empty key'))));
}
const getThing = promisify(readThing);
const val = await getThing('a');

// 2) 方法引用必须 .bind 实例，保住 this！
// const getCfg = promisify(cfgStore.load.bind(cfgStore));

// 3) exec 的 promisify 被官方定制过：resolve 出 { stdout, stderr }，reject 的 err 上带 .stdout/.stderr
const pExec = promisify(exec);
const { stdout, stderr } = await pExec('node -e "console.log(1+1)"');

// 4) 反向 callbackify：把 async 函数转回 (err, result) 回调
const cbGetThing = callbackify(async (key) => ({ key }));
cbGetThing('b', (err, result) => {
  if (err) { console.error(err.message); return; }
  console.log(result.key);
});
```

| 用法 / 特性 | 默认行为规则 | 实测结果 |
|---|---|---|
| 标准 `promisify(fn)` | 按 Node 回调约定：`cb(err)` 拒绝 Promise，`cb(null, val)` 兑现为 `val`；同步 throw 也被转成拒绝 | 回调给对象则拿到对象；传错误对象时 Promise reject 的正是这个 Error 实例 |
| 回调传多个成功值 `cb(null, a, b)` | 默认包装器只取第一个成功值 `a`，后续 `b` 等被忽略 | `cb(null, 'first', 'second', 3)` 最终 resolve 出来的只有字符串 `first` |
| `util.promisify.custom` 符号 | 函数若定义了该 symbol 属性，promisify 直接返回这个自定义函数，并保证幂等 | 自定义返回 `'custom-tuple:10'` 生效；对同一个已 promisify 函数再 promisify 返回原引用 |
| `this` 绑定 | promisify 不会自动绑定原函数所属对象；裸方法引用调用时 `this` 为 undefined（严格模式） | 未 bind 的方法访问 `this.base` 同步抛 TypeError 被拒绝；`.bind(service)` 后正确返回 7 |
| `util.callbackify(fn)` | Promise resolve 传 `(null, value)`；reject 的**原始原因**直接传给回调 `err` | reject Error 时拿到原 message；reject 字符串时回调 `err` 就是字符串本身（typeof 为 string） |

## 基础实测：自定义回调函数与对象方法，逐项验证转换边界

脚本在 Node v26 下用 `setTimeout`/`setImmediate` 模拟标准异步回调函数，测试成功对象返回、业务错误拒绝、多成功参数截断、`promisify.custom` 自定义覆写、重复 promisify 幂等性、对象方法的 `this` 绑定丢失与修复，再测试反向 `callbackify` 的正常兑现、Error 拒绝以及非 Error 字符串抛出的真实回调表现（后者放在独立子进程中隔离运行确保结果干净）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const { promisify, callbackify } = util;

// 1. Basic node-style callback -> Promise
function fetchUser(id, cb) {
  setTimeout(() => {
    if (id <= 0) cb(new Error('invalid-id:' + id));
    else cb(null, { id, name: 'user-' + id });
  }, 5);
}
const pFetch = promisify(fetchUser);
const u = await pFetch(7);
console.log('promisify_success_name=' + u.name);

let rejectedMsg = '';
try {
  await pFetch(0);
} catch (e) {
  rejectedMsg = e.message;
}
console.log('promisify_error_rejected_message=' + rejectedMsg);
assert.equal(rejectedMsg, 'invalid-id:0');

// 2. Multiple callback values: default promisify only resolves first success value
function multiValues(cb) { setImmediate(() => cb(null, 'first', 'second', 3)); }
const mv = await promisify(multiValues)();
console.log('multi_cb_only_first_resolved=' + mv);
assert.equal(mv, 'first');

// 3. util.promisify.custom symbol override
function customApi(x, cb) { setImmediate(() => cb(null, 'cb:' + x)); }
customApi[util.promisify.custom] = (x) => Promise.resolve('custom-tuple:' + (x * 2));
const customProm = promisify(customApi);
console.log('custom_symbol_override_result=' + (await customProm(5)));
console.log('custom_api_normal_callback_still_works=' + (await new Promise(r => customApi(5, (_, v) => r(v)))));

// 4. promisify is idempotent on already-promisified function
console.log('promisify_twice_returns_same_fn=' + (promisify(pFetch) === pFetch));

// 5. this binding trap on method references
const service = {
  base: 7,
  readBase(cb) { const b = this.base; setImmediate(() => cb(null, b)); }
};
let unboundFailed = false;
try {
  await promisify(service.readBase)();
} catch (e) {
  unboundFailed = e instanceof TypeError;
}
console.log('unbound_method_this_lost_typeerror=' + unboundFailed);
console.log('bound_method_this_value=' + (await promisify(service.readBase.bind(service))()));
assert.ok(unboundFailed);

// 6. callbackify reverse conversion
const cbOk = callbackify(async (x) => 'ok:' + x);
const okRes = await new Promise((resolve, reject) => {
  cbOk(3, (err, val) => err ? reject(err) : resolve({ err, val }));
});
console.log('callbackify_resolve_err_is_null=' + (okRes.err === null));
console.log('callbackify_resolve_value=' + okRes.val);

const cbFail = callbackify(async () => { throw new Error('async-boom'); });
const failErr = await new Promise((resolve) => {
  cbFail((err, val) => resolve({ errMsg: err && err.message, val }));
});
console.log('callbackify_reject_err_message=' + failErr.errMsg);

// Non-Error rejection behavior in callbackify (probe in isolated child)
const childCode = `import { callbackify } from 'node:util';
const f = callbackify(async () => { throw 'plain-string-throw'; });
f((err) => { console.log('cb_err_type=' + (err instanceof Error ? 'ErrorWrapper' : typeof err) + ' msg=' + (err && err.message)); });
`;
const ch = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], { encoding: 'utf8' });
console.log('callbackify_nonerror_child_exit=' + ch.status);
process.stdout.write(ch.stdout.trim() + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
promisify_success_name=user-7
promisify_error_rejected_message=invalid-id:0
multi_cb_only_first_resolved=first
custom_symbol_override_result=custom-tuple:10
custom_api_normal_callback_still_works=cb:5
promisify_twice_returns_same_fn=true
unbound_method_this_lost_typeerror=true
bound_method_this_value=7
callbackify_resolve_err_is_null=true
callbackify_resolve_value=ok:3
callbackify_reject_err_message=async-boom
callbackify_nonerror_child_exit=0
cb_err_type=string msg=undefined
```

![Node.js util.promisify 与 callbackify 实战：this 绑定丢失、多值截断与 exec 特殊返回 终端实测输出截图](/images/node-util-promisify-output.png)

基础两行证明标准约定按预期工作：`fetchUser(7)` 回调给的 `{ id, name: 'user-7' }` 对象原样成为 Promise resolve 值（`promisify_success_name=user-7`）；当传入 id 为 0 时回调里的 `Error` 对象让 Promise reject，捕获到的 message 正是 `'invalid-id:0'`（`promisify_error_rejected_message=invalid-id:0`）。

第三行是最容易忽略的数据丢失：回调函数调用 `cb(null, 'first', 'second', 3)` 明明传了三个成功值，但 Promise 本身**一次只能 resolve 一个值**——所以 `promisify` 默认只取第一个 `cb` 成功参数，最终 `mv` 就是字符串 `first`（`multi_cb_only_first_resolved=first`）。如果你的老式回调 API 习惯一次回传「主体数据 + 元信息」多个值，直接 `promisify` 会悄悄丢掉元信息！解决办法是用它的 `util.promisify.custom` 自定义实现返回对象或数组：脚本里给 `customApi` 挂了自定义 symbol 函数后，`promisify(customApi)` 拿到的是自定义逻辑返回的 `'custom-tuple:10'`（`custom_symbol_override_result=custom-tuple:10`），而原函数本身的回调调用方式完全不受影响（`custom_api_normal_callback_still_works=cb:5`）。顺带验证 `util.promisify` 是幂等的：对已包装过的函数再包一次，返回的是**同一个函数引用**（`promisify_twice_returns_same_fn=true`），不会套娃。

接下来是真实代码里天天见的坑——类/对象方法裸传：把 `service.readBase` 直接丢给 `util.promisify(service.readBase)`，之后调用时 `this` 已经不再指向 `service`（ESM 严格模式下是 `undefined`），同步读取 `this.base` 立刻抛 `TypeError`，被 Promise 捕获拒绝（`unbound_method_this_lost_typeerror=true`）。改成 `util.promisify(service.readBase.bind(service))` 后正常拿到 `service.base` 的值 `7`（`bound_method_this_value=7`）。

反向 `callbackify` 方面，async 函数正常返回 `'ok:3'` 时回调收到 `err === null`（`callbackify_resolve_err_is_null=true`）和值 `'ok:3'`（`callbackify_resolve_value=ok:3`）；async 函数抛 `new Error('async-boom')` 时回调收到错误 message `async-boom`（`callbackify_reject_err_message=async-boom`）。最后两行是非 Error 拒绝的惊喜发现：当 async 函数里写的是 `throw 'plain-string-throw'`（抛原始字符串而不是 Error 对象），`callbackify` **没有**把它包成 Error，而是直接把原始值塞给回调的第一个参数——子进程正常退出 0（`callbackify_nonerror_child_exit=0`），回调里测得 `err` 的 `typeof` 是 `string`（`cb_err_type=string`），去读 `err.message` 得到 `undefined`（`msg=undefined`）！如果你在回调里直接写 `console.error(err.message)`，遇到非 Error reject 会打印出毫无排查价值的 `undefined`，错误日志直接丢信息。

## 常见报错与排查对照

使用 promisify / callbackify 封装旧接口时的典型故障排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Promise 拿到 undefined 或字段全是 undefined，但原回调打印参数有值 | 旧 API 不是标准 Node 错误优先回调（比如参数顺序是 `(data, err)` 或没有 err 参数） | 别盲目用默认 promisify：自己写 `new Promise((resolve, reject) => fn(arg, (...cbArgs) => ...))` 按真实签名解析 |
| 类方法 promisify 后报 `Cannot read properties of undefined` 或读属性莫名不对 | 方法脱离实例调用导致 `this` 丢失（在异步回调体内才访问 this 时甚至会变成进程崩溃，见进阶） | 调用 promisify 时用 `fn.bind(instance)`，或传箭头函数 `(...args) => inst.method(...args)` 包一层 |
| 包装后超时没触发、Promise 永远 pending 不 settle | 原回调函数某些分支根本没调用 `cb`（例如异常分支忘了调 cb 直接 return） | promisify 无法修好「不回调」的坏实现；外层套超时包装（如 `Promise.race` + `AbortSignal.timeout` 清理）并在封装层测试异常分支回调覆盖率 |
| `promisify(exec)` 的 resolve 值当成字符串直接 `.trim()` 报 `trim is not a function` | `exec` 的官方自定义 promisify 返回的是含 `stdout` 和 `stderr` 属性的对象，不是纯字符串 | 解构取值：`const { stdout } = await promisify(exec)(cmd)`；或直接用新代码推荐的原生 `node:child_process` Promise 化工具/手动包 Promise |
| `callbackify` 后回调里 `err.stack` 为 undefined，排障看不到调用栈 | 被包装的 Promise reject 了非 Error 原始值（字符串、数字、null 等），callbackify 原样透传不包装 | 在写 Promise 代码侧规范永远 `throw new Error(...)`（或带 cause 的自定义 Error）；在回调侧防御性处理 `err instanceof Error ? err.stack : String(err)` |

## 进阶实战：exec 富错误对象、Promise.all 顺序保持与异步回调体内 throw 逃逸实测

进阶脚本测试官方已定义 `promisify.custom` 的 `child_process.exec`（看 resolve 对象键、stderr 非零内容但退出码为 0 是否拒绝、退出码 3 时错误对象携带哪些字段）；对比 `promisify(fs.readFile)` 与 `node:fs/promises.readFile`；让 8 个任务按完成时间完全相反的顺序执行检验 `Promise.all` 输出顺序；测试同步 throw 包装和**异步定时器回调体内 throw** 两种异常的不同下场（后者用独立子进程运行以观察真实进程退出码与 `.catch` 是否执行）。

```javascript
import util from 'node:util';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { exec } from 'node:child_process';
import assert from 'node:assert/strict';

const { promisify } = util;

// 1. promisify(exec) uses custom promisify symbol to resolve { stdout, stderr } object
const pExec = promisify(exec);
const ok = await pExec(`${JSON.stringify(process.execPath)} -e "process.stdout.write('OUT1');process.stderr.write('ERR1')"`);
console.log('exec_promisify_result_keys=' + Object.keys(ok).sort().join(','));
console.log('exec_promisify_stdout=' + ok.stdout.trim() + ' stderr=' + ok.stderr.trim());
assert.equal(ok.stdout, 'OUT1');

// Non-zero exit rejects with rich error carrying code, stdout, stderr (stderr non-empty alone did NOT reject above!)
try {
  await pExec(`${JSON.stringify(process.execPath)} -e "process.stdout.write('PART');process.stderr.write('BAD');process.exit(3)"`);
  console.log('exec_exit3_unexpected_resolve=true');
  process.exit(1);
} catch (e) {
  console.log('exec_reject_err_code=' + e.code);
  console.log('exec_reject_err_stdout=' + e.stdout + ' stderr=' + e.stderr);
  assert.equal(e.code, 3);
}

// 2. promisify(fs.readFile) vs node:fs/promises
fsSync.writeFileSync('sample.txt', '中文内容ABC', 'utf8');
const raw = await promisify(fsSync.readFile)('sample.txt');
const asText = await promisify(fsSync.readFile)('sample.txt', 'utf8');
const modern = await fs.readFile('sample.txt', 'utf8');
console.log('promisify_fs_default_buffer=' + (Buffer.isBuffer(raw) && raw.length === Buffer.byteLength('中文内容ABC')));
console.log('promisify_fs_with_utf8_str=' + (asText === '中文内容ABC' && modern === '中文内容ABC'));

// 3. Concurrency with Promise.all: order of results follows input array order, not completion order
function delayedSquare(n, cb) {
  const ms = (25 - n) * 2; // smaller n finishes later on purpose
  setTimeout(() => cb(null, n * n), ms);
}
const pSquare = promisify(delayedSquare);
const t0 = Date.now();
const results = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(n => pSquare(n)));
console.log('promise_all_results_in_input_order=' + results.join(','));
assert.deepEqual(results, [1, 4, 9, 16, 25, 36, 49, 64]);

// 4. Multiple callbacks after first resolve: Promise ignores subsequent calls silently
let calls = 0;
function sloppyCb(cb) {
  cb(null, 'first-call');
  cb(null, 'second-call');
  cb(new Error('late error ignored'));
}
const sloppyVal = await promisify(sloppyCb)();
console.log('sloppy_double_cb_only_first_wins=' + sloppyVal);
assert.equal(sloppyVal, 'first-call');

// 5. promisify on sync-throwing callback fn: sync throw is captured into rejected Promise (not uncaught)
function syncThrower(cb) { throw new RangeError('sync-bad-arg'); }
let syncCaught = '';
try {
  await promisify(syncThrower)();
} catch (e) {
  syncCaught = e.name + ':' + e.message;
}
console.log('promisify_wraps_sync_throw_into_rejection=' + syncCaught);
assert.equal(syncCaught, 'RangeError:sync-bad-arg');

// 6. What promisify CANNOT catch: throw inside async timer callback body bypasses Promise rejection entirely
import { spawnSync } from 'node:child_process';
const childSrc = [
  "import { promisify } from 'node:util';",
  "const badFn = (cb) => { setImmediate(() => { throw new Error('async-body-crash'); }); };",
  "const p = promisify(badFn)().then(() => console.log('unexpected_resolve')).catch(() => console.log('promise_catch_ran'));",
  "setTimeout(() => console.log('still_alive_after_timer'), 50);"
].join('\n');
const ch = spawnSync(process.execPath, ['--input-type=module', '-e', childSrc], { encoding: 'utf8' });
console.log('async_throw_child_exit_nonzero=' + (ch.status !== 0));
console.log('async_throw_promise_catch_did_not_catch=' + (!ch.stdout.includes('promise_catch_ran')));
console.log('async_throw_stderr_mentions_error=' + (ch.stderr.includes('async-body-crash')));
assert.notEqual(ch.status, 0);
assert.ok(!ch.stdout.includes('promise_catch_ran'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
exec_promisify_result_keys=stderr,stdout
exec_promisify_stdout=OUT1 stderr=ERR1
exec_reject_err_code=3
exec_reject_err_stdout=PART stderr=BAD
promisify_fs_default_buffer=true
promisify_fs_with_utf8_str=true
promise_all_results_in_input_order=1,4,9,16,25,36,49,64
sloppy_double_cb_only_first_wins=first-call
promisify_wraps_sync_throw_into_rejection=RangeError:sync-bad-arg
async_throw_child_exit_nonzero=true
async_throw_promise_catch_did_not_catch=true
async_throw_stderr_mentions_error=true
```

第一组解释为什么网上说「`promisify(exec)` 返回对象」——因为 Node 官方给 `exec` 专门挂了 `util.promisify.custom`。实测成功 resolve 出的对象键排序后打印为 `stderr,stdout`（`exec_promisify_result_keys=stderr,stdout`，就是 `stdout` 和 `stderr` 这两个属性按字母序排的结果），`stdout` 内容 `OUT1`、`stderr` 内容 `ERR1` 同时拿到（`exec_promisify_stdout=OUT1`），尽管 stderr 里有非空输出，只要退出码是 0 它就正常 resolve。而当命令以退出码 3 失败时 Promise reject，错误对象的 `.code` 就是数字 `3`（`exec_reject_err_code=3`），并且部分输出并没有丢——`e.stdout` 是失败前已输出的 `'PART'`，`e.stderr` 是 `'BAD'`（`exec_reject_err_stdout=PART` 所在行完整打印了 stdout 和 stderr）。这对排障极其有用：catch 到 `exec` 错误时只打印 `e.message` 往往漏掉关键日志，把 `e.stdout` 和 `e.stderr` 一起打出来才能定位。

第二组对比文件读取：老式 `promisify(fs.readFile)` 不传编码时 resolve 的是 `Buffer`（字节长度精确匹配 UTF-8 字节数），传 `'utf8'` 后拿到字符串，与现代 `fs/promises.readFile(path, 'utf8')` 结果完全一致（`promisify_fs_with_utf8_str=true`）。写新代码没必要再给 `fs` 包一层 `promisify`——直接用内置的 `import fs from 'node:fs/promises'` 更干净。

并发测试刻意让编号小的任务延迟更久（越晚完成），但 `Promise.all` 收齐后的结果数组仍严格按输入数组顺序输出平方 `1,4,9,16,25,36,49,64`（`promise_all_results_in_input_order=1,4,9,16,25,36,49,64`）——`Promise.all` 保的是「顺序对应」不是「完成先后」，这也是为什么给任务乱序完成配 `Promise.all` 不用担心结果串位。

后面三行关于异常边界非常关键。老代码同步抛 `new RangeError('sync-bad-arg')` 会被 promisify 捕获转成 rejected Promise（`promisify_wraps_sync_throw_into_rejection=RangeError:sync-bad-arg`）；同一个 Promise 的回调如果手贱调了两次（甚至第二次传 Error），第一次之后的调用被 Promise 机制静默忽略，只保留首次结果 `'first-call'`（`sloppy_double_cb_only_first_wins=first-call`）。**但是**——如果异常是在回调 API 内部开的 `setTimeout`/`setImmediate` 异步回调函数体里抛出来的呢？进阶最后一组起独立子进程实测：Promise 后面的 `.catch()` **根本没运行**（`async_throw_promise_catch_did_not_catch=true`），异常作为 uncaughtException 直接把整个 Node 进程干崩、子进程退出码非零（`async_throw_child_exit_nonzero=true`），stderr 明确含原始错误文本（`async_throw_stderr_mentions_error=true`）。原因是 promisify 的 `try { fn(cb) } catch` 只能包住 `fn` 同步执行阶段，异步定时器回调执行时早已跳出那个 try 块！所以封装异步回调 API 时，回调体内部自己要兜好 try/catch 并把错误通过 `cb(err)` 传出来，或者使用带域错误传递的成熟封装。

## 注意事项与适用边界

- Node 内置核心模块（`fs`、`dns`、`crypto` 的部分 API 等）很多已提供 `node:fs/promises` 等原生 Promise 版本，新代码优先用官方 Promise API 而不是 `promisify` 包装
- `promisify` 要求原函数最后一个参数是 Node 风格回调；可选参数众多的函数如果调用时没把参数位置对齐，回调函数可能被当成普通业务参数传进去导致永不回调
- 回调式 `callbackify` 只是语法糖转换，不会自动帮你把回调里后续多个 `resolve` 值合并成数组；调用方按单值回调签名编写即可
- 给 promisify 后的方法加超时控制时，`Promise.race` 超时 reject 只代表「调用方不再等结果」，**底层原异步操作并不会被取消**；涉及网络请求应配合底层支持的 `AbortSignal` 真正取消任务，避免后台继续跑撑爆连接

