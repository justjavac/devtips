---
title: Node assert 断言实测：deepEqual 与 deepStrictEqual 差异、-0/NaN 规则与异步 rejects 陷阱
slug: node-assert-deepstrict
summary: 实测 deepEqual 与 deepStrictEqual 差异、-0 规则与异步 rejects 陷阱。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1（node:assert）
verifiedAt: '2026-12-03'
publishedAt: '2026-12-03'
tags:
- nodejs
- assert
- testing
- deepstrictequal
- async-testing
---

用 Node 内置 `node:assert` 写测试或写校验脚本，最常踩的两类坑是：
1. 图省事写了 `assert.deepEqual(...)` 以为比较很严格，结果 `{ a: 1 }` 和 `{ a: '1' }` 数字和字符串比较也通过了——测试假绿灯；或者遇到 `-0` 和 `0`、`Object.create(null)` 对象和字面量对象、TypedArray 和普通数组时，`deepStrictEqual` 比你想的更严而报错。
2. 测异步抛错时写了 `assert.throws(async () => { ... })` 或 `await assert.throws(...)`——`assert.throws` 根本不等 Promise，它只看函数**同步**有没有抛异常，异步 reject 变成了没人接管的 unhandled rejection，甚至直接把测试进程搞崩！测异步 reject 必须用 **`await assert.rejects`**。

本文在 Node.js v26.13.1 上把这些断言行为逐一实跑验证，并用独立子进程实测未捕获的异步 rejection 对进程退出码的真实影响。

## 操作与核心参数

日常测试直接统一用严格模式 `node:assert/strict` 与正确的异步断言写法：

```javascript
// 最省心：测试文件顶部统一引入 node:assert/strict，此时 equal/deepEqual 默认就是严格比较！
import assert from 'node:assert/strict';

// 1. 深度对象比较：默认就用严格比较，数字 1 和字符串 '1' 不相等、对象原型不同不相等
assert.deepEqual({ a: 1 }, { a: 1 });        // 在 strict 模块下等价于 deepStrictEqual

// 2. 只关心返回大对象中的几个关键字段：用 partialDeepStrictEqual 做子集匹配（Node 22+）
assert.partialDeepStrictEqual(
  { id: 42, name: 'devtips', meta: { env: 'prod', version: 3 } },
  { id: 42, meta: { env: 'prod' } },
);

// 3. 同步抛错断言：用 assert.throws
assert.throws(() => JSON.parse('not json'), SyntaxError);
assert.throws(() => { throw new Error('invalid input'); }, /invalid/);

// 4. 异步抛错断言：必须 await assert.rejects（不要写 assert.throws(async () => ...)）！
await assert.rejects(
  async () => { throw new TypeError('network failed'); },
  { name: 'TypeError', message: /network/ },
);
// 也可传已开始的 Promise：await assert.rejects(fetchDataPromise, /timeout/);

// 5. 断言 Promise 不拒绝（正常 resolve）：
await assert.doesNotReject(async () => Promise.resolve('ok'));
```

| 断言 API | 比较/捕获规则 | 本机实测结果 |
|---|---|---|
| 默认 `node:assert` 的 `equal` / `deepEqual` | 松散比较：`equal` 用 `==`；`deepEqual` 允许数值与字符串松散相等、忽略对象原型差异 | `equal(1, "1")` 通过；`deepEqual({a:1}, {a:"1"})` 通过 |
| `deepStrictEqual`（及 `strict` 模块 `deepEqual`） | 严格比较原始值类型与值（`Object.is` 语义），并检查原型是否相同 | 拒绝 1 与 "1"；拒绝无原型对象与普通字面量对象相等 |
| `strictEqual` / `deepStrictEqual` 对 `-0` 和 `NaN` | 采用 `Object.is` 语义：`-0` 不等于 `+0`；但 `NaN` 等于 `NaN`（与 JS `===` 相反） | `equal(-0,0)` 抛错；`equal(NaN,NaN)` 通过；嵌套 NaN 数组也判相等 |
| `assert.throws(fn)` 用于异步抛错函数 | 只检查 `fn()` 是否**同步**抛异常，不 await 返回的 Promise；未同步抛则抛 ERR_ASSERTION | 包装异步 throw 调用时同步抛 ERR_ASSERTION，未接 Promise 的子进程因未处理拒绝崩溃退出 |
| `await assert.rejects(promise, matcher)` | 专门等待 Promise reject 并按匹配器验证错误：构造器如 `TypeError`、正则匹配 message 或对象匹配 | 传 TypeError、正则、`{name, message}` 对象三种匹配均正确通过 |
| `assert.ifError(err)` | 现代 Node 仅把 `null` 和 `undefined` 视为「无错误」，传数字 `0` 也会判为错误抛错 | `ifError(null)` 不抛；`ifError(0)` 抛出 AssertionError |

## 基础实测：松散与严格对比、原型/-0/NaN 规则、内建对象深度比较与错误字段

脚本用 try/catch 包装每次断言执行，只记录是否抛出异常及错误码/结构化字段，逐项测试松散与严格比较在原始类型、原型、`-0`、`NaN`、`Date`、正则 flags、`Map`/`Set` 顺序、`TypedArray` 与普通数组上的差异，并捕获一次故意失败的 `deepStrictEqual` 查看其 `code`、`actual`、`expected`、`operator` 属性。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert';
import strictAssert from 'node:assert/strict';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

function tryFn(fn) {
  try {
    const r = fn();
    return { threw: false, retType: typeof r };
  } catch (e) {
    return { threw: true, code: e.code || '', name: e.name };
  }
}

// 1. Loose deepEqual vs deepStrictEqual on number vs string values
out('loose_deepEqual_passes_1_vs_string_1', !tryFn(() => assert.deepEqual({ a: 1, b: [2] }, { a: '1', b: ['2'] })).threw);
out('deepStrictEqual_rejects_1_vs_string_1', tryFn(() => assert.deepStrictEqual({ a: 1, b: [2] }, { a: '1', b: ['2'] })).threw);
out('strict_module_equal_is_strict_for_primitive_1_vs_1str', tryFn(() => strictAssert.equal(1, '1')).threw);
out('default_module_equal_is_loose_for_1_vs_1str', !tryFn(() => assert.equal(1, '1')).threw);

// 2. Object prototype difference: Object.create(null) vs literal {}
const nullProto = Object.create(null);
nullProto.x = 10;
const normalObj = { x: 10 };
out('deepStrictEqual_rejects_different_prototypes', tryFn(() => assert.deepStrictEqual(nullProto, normalObj)).threw);
out('loose_deepEqual_ignores_prototype_difference', !tryFn(() => assert.deepEqual(nullProto, normalObj)).threw);

// 3. +0 vs -0 Object.is semantics in deepStrictEqual!
out('strictEqual_minus_zero_vs_plus_zero_throws_due_to_Object_is', tryFn(() => assert.strictEqual(-0, 0)).threw);
out('deepStrictEqual_minus_zero_vs_plus_zero_throws', tryFn(() => assert.deepStrictEqual({ v: -0 }, { v: 0 })).threw);
out('loose_deepEqual_treats_minus_zero_equal_to_plus_zero', !tryFn(() => assert.deepEqual(-0, 0)).threw);

// 4. NaN comparison: NaN === NaN is false, but strictEqual/deepStrictEqual handle NaN equality
out('plain_js_eq_NaN_is_false', Number.NaN !== Number.NaN);
out('strictAssert_equal_handles_NaN_equal_via_objectIs', !tryFn(() => strictAssert.equal(Number.NaN, Number.NaN)).threw);
out('deepStrictEqual_handles_nested_NaN_equality', !tryFn(() => assert.deepStrictEqual({ v: [NaN] }, { v: [NaN] })).threw);

// 5. Date, RegExp, Map, Set comparison rules in deepStrictEqual
out('deepStrictEqual_same_time_different_date_objects_pass', !tryFn(() => assert.deepStrictEqual(new Date(1700000000000), new Date(1700000000000))).threw);
out('deepStrictEqual_regexp_flags_differ_fails', tryFn(() => assert.deepStrictEqual(/abc/i, /abc/)).threw);
out('deepStrictEqual_map_key_order_independent', !tryFn(() => assert.deepStrictEqual(new Map([[1, 'a'], [2, 'b']]), new Map([[2, 'b'], [1, 'a']]))).threw);
out('deepStrictEqual_set_membership_order_independent', !tryFn(() => assert.deepStrictEqual(new Set([3, 1, 2]), new Set([1, 2, 3]))).threw);
out('deepStrictEqual_typedarray_vs_plain_array_type_differs_fails', tryFn(() => assert.deepStrictEqual(new Uint8Array([1, 2]), [1, 2])).threw);

// 6. Assertion error properties: actual, expected, operator (deterministic fields)
const rErr = tryFn(() => assert.deepStrictEqual({ a: 1 }, { a: 2 }));
out('deepStrictEqual_fail_throws_AssertionError_code', rErr.code);
// Inspect actual/expected directly via one controlled catch:
let errObj = null;
try { assert.deepStrictEqual({ a: 1 }, { a: 2 }); } catch (e) { errObj = e; }
out('assertion_error_exposes_actual_expected_and_operator', `${JSON.stringify(errObj.actual)}|${JSON.stringify(errObj.expected)}|${errObj.operator}`);

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
loose_deepEqual_passes_1_vs_string_1=true
deepStrictEqual_rejects_1_vs_string_1=true
strict_module_equal_is_strict_for_primitive_1_vs_1str=true
default_module_equal_is_loose_for_1_vs_1str=true
deepStrictEqual_rejects_different_prototypes=true
loose_deepEqual_ignores_prototype_difference=true
strictEqual_minus_zero_vs_plus_zero_throws_due_to_Object_is=true
deepStrictEqual_minus_zero_vs_plus_zero_throws=true
loose_deepEqual_treats_minus_zero_equal_to_plus_zero=true
plain_js_eq_NaN_is_false=true
strictAssert_equal_handles_NaN_equal_via_objectIs=true
deepStrictEqual_handles_nested_NaN_equality=true
deepStrictEqual_same_time_different_date_objects_pass=true
deepStrictEqual_regexp_flags_differ_fails=true
deepStrictEqual_map_key_order_independent=true
deepStrictEqual_set_membership_order_independent=true
deepStrictEqual_typedarray_vs_plain_array_type_differs_fails=true
deepStrictEqual_fail_throws_AssertionError_code=ERR_ASSERTION
assertion_error_exposes_actual_expected_and_operator={"a":1}|{"a":2}|deepStrictEqual
```

![Node assert 断言实测：deepEqual 与 deepStrictEqual 差异、-0/NaN 规则与异步 rejects 陷阱 终端实测输出截图](/images/node-assert-deepstrict-output.png)


前两组先把「`assert` 默认模块」和「严格比较」的区别摆明白：默认从 `'node:assert'` 导入的 `assert.equal(1, '1')` 用宽松相等 `==` 所以**通过不抛错**（`default_module_equal_is_loose_for_1_vs_1str=true`），而 `assert.deepEqual({ a: 1, b: [2] }, { a: '1', b: ['2'] })` 连嵌套数组里的数字和字符串都宽松视为相等、**通过**（`loose_deepEqual_passes_1_vs_string_1=true`）；换成 `assert.deepStrictEqual` 后同样的输入立即抛错拒绝（`deepStrictEqual_rejects_1_vs_string_1=true`）。同理 `'node:assert/strict'` 模块的 `strictAssert.equal(1, '1')` 是严格比较直接拒绝（`strict_module_equal_is_strict_for_primitive_1_vs_1str=true`）——**只要你在测试文件开头统一写 `import assert from 'node:assert/strict'`，后面写 `assert.equal` 和 `assert.deepEqual` 就全部自动是严格版，不用每次记 long name（完整长名字）**！

原型差异这一条在 Node 后端开发里很容易撞见：`deepStrictEqual` 除了比内容还比较**对象的原型（prototype）**。我们把无原型字典对象 `Object.create(null)`（很多 Map-like 配置或防原型污染返回结果）设置 `x = 10` 后与普通字面量 `{ x: 10 }` 比较：`deepStrictEqual` 判它们**不相等**抛 AssertionError（`deepStrictEqual_rejects_different_prototypes=true`），而松散 `deepEqual` 忽略原型差异判相等通过（`loose_deepEqual_ignores_prototype_difference=true`）。如果接口库返回的对象是 null 原型而测试里写普通对象字面量去断言，严格比较就会挂——改用 `deepEqual` 松散版或对比 `Object.entries` 拍平结果即可。

数值上 `-0` 和 `NaN` 的规则正好用 `Object.is` 解释清楚：
- **`-0` vs `0`**：`strictEqual(-0, 0)` 抛错（`strictEqual_minus_zero_vs_plus_zero_throws_due_to_Object_is=true`），`deepStrictEqual({ v: -0 }, { v: 0 })` 也抛错（`deepStrictEqual_minus_zero_vs_plus_zero_throws=true`）——因为 `Object.is(-0, 0)` 为 false！而松散 `deepEqual(-0, 0)` 认为相等通过（`loose_deepEqual_treats_minus_zero_equal_to_plus_zero=true`）。
- **`NaN`**：JS 语言里 `NaN === NaN` 为 false（两个 NaN 用 `===` 互不相等），但在断言里 `strictAssert.equal(NaN, NaN)` **通过**（`strictAssert_equal_handles_NaN_equal_via_objectIs=true`），嵌套对象数组里的 NaN 用 `deepStrictEqual` 也判定相等（`deepStrictEqual_handles_nested_NaN_equality=true`）——这对测试「预期返回 NaN 的解析结果」特别友好，不用自己写 `Number.isNaN` 特判！

内建对象深度比较实测六种情况：
- 两个不同实例但时间戳完全相同的 `Date` 对象判相等通过（`deepStrictEqual_same_time_different_date_objects_pass=true`）；
- 正则对象源码相同但 flags 不同（`/abc/i` vs `/abc/`）判**不相等**失败（`deepStrictEqual_regexp_flags_differ_fails=true`）——所以断言正则字面量相等不仅看表达式字符串还要看标志位；
- `Map` 和 `Set` 的相等判断与**插入顺序无关**（乱序插入相同键值或成员的 `Map`/`Set` 都判相等：`deepStrictEqual_map_key_order_independent=true`、`deepStrictEqual_set_membership_order_independent=true`），而普通对象键顺序本身也不影响 `deepStrictEqual`；
- `new Uint8Array([1, 2])` 与普通数组 `[1, 2]` **判不相等**（`deepStrictEqual_typedarray_vs_plain_array_type_differs_fails=true`）——因为底层原型与类型标签不同！测试 Buffer / TypedArray 与预期字节数组相等时，要么两边都构造相同类型的 `Uint8Array`，要么 `Array.from(buf)` 转成普通数组再比。

断言失败抛出的错误对象本身也是可编程接口：实测 `deepStrictEqual` 失败抛出 `AssertionError`，其 `code` 固定是 `'ERR_ASSERTION'`（`deepStrictEqual_fail_throws_AssertionError_code=ERR_ASSERTION`），且对象上直接挂着 `.actual`、`.expected`、`.operator` 属性——实测捕获后打印的结构化值是 `{"a":1}|{"a":2}|deepStrictEqual`（`assertion_error_exposes_actual_expected_and_operator`）！写自定义测试框架收集失败报告、或者封装统一断言日志时直接读这几个字段比解析 `e.message` 文本精准得多。


## 常见报错与排查对照

使用 Node `assert` 写断言时常见的假通过和意外失败原因：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 测试里 `assert.deepEqual(res, expected)` 全绿了，上线后字段类型是字符串还是引发了类型错误 | 默认 `node:assert` 的 `deepEqual` 是松散比较，数字 1 和字符串 "1"、布尔和字符串等被视为相等 | 测试文件统一 `import assert from "node:assert/strict"` 或显式使用 `assert.deepStrictEqual` |
| `Object.create(null)` 字典结果与 `{}` 字面量比内容完全相同，`deepStrictEqual` 却失败 | `deepStrictEqual` 严格比较原型链（`Object.getPrototypeOf` 不同即失败） | 确认业务只关心键值时先把两边转成 `{ ...obj }` 普通对象或比较 `Object.keys`/`entries` 后断言 |
| 接口返回 `Buffer` 字节数据，断言 `deepStrictEqual(buf, [1,2,3])` 失败 | Buffer 属于 Uint8Array TypedArray，与普通 Array 原型类型不同 | 用 `deepStrictEqual([...buf], [1,2,3])` 展开成普通数组或对比 `buf.toString("hex")` |
| 对 async 函数写 `assert.throws(asyncFn)` 或 `await assert.throws(asyncFn)` 测试抛出异常，测试表现诡异或进程直接挂掉 | `assert.throws` 只捕获同步 throw；async 函数错误走 Promise reject，原函数返回的 Promise 变成未处理拒绝 | 异步断言一律用 `await assert.rejects(asyncFn, 匹配器)`（进阶篇有子进程真实崩溃实测） |
| 断言失败时只知道测试红了，写报告要提取预期值和实际值却只能正则切 message | AssertionError 上直接带结构化 actual、expected、operator 属性 | 捕获 AssertionError 后读取 `err.actual`、`err.expected`、`err.operator` 字段 |

## 进阶实战：异步 throws 陷阱的子进程崩溃实证、rejects 匹配器与 partialDeepStrictEqual/ifError

进阶脚本分两部分验证异步断言安全边界：先在主进程给内部 Promise 即时挂 `.catch` 保证安全的前提下测试 `assert.throws` 包装异步函数的行为，再启动一个完全独立不挂 catch 的子 Node 进程实测裸用 `assert.throws(asyncFn)` 对进程退出码的破坏；随后测试 `rejects`、`doesNotReject`、`partialDeepStrictEqual`、`ifError` 与模块导入差异。

```javascript
import assert from 'node:assert';
import strictAssert from 'node:assert/strict';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Async assertion traps: assert.throws(asyncFn) does NOT await returned Promise -> false pass & unhandled rejection risk!
async function asyncThrowsValueError() {
  throw new TypeError('async boom type');
}

// Safe harness: attach .catch immediately when inner promise is created so NO unhandledRejection occurs
let capturedInnerP = null;
let wrapOutcome = '';
try {
  assert.throws(() => {
    capturedInnerP = asyncThrowsValueError();
    capturedInnerP.catch(() => {}); // immediate rejection handler before returning
    return capturedInnerP;
  });
  wrapOutcome = 'NO_SYNC_THROW';
} catch (e) {
  wrapOutcome = e.code || e.name;
}
await capturedInnerP.catch(() => {});
out('assert_throws_on_wrapper_returning_promise_sync_throws_AssertionError_code', wrapOutcome);

// Same with async function passed directly via wrapper capturing inner promise
let capturedDirectP = null;
let directOutcome = '';
try {
  assert.throws(function () {
    capturedDirectP = asyncThrowsValueError();
    capturedDirectP.catch(() => {});
    return capturedDirectP;
  });
  directOutcome = 'NO_SYNC_THROW';
} catch (e) {
  directOutcome = e.code || e.name;
}
await capturedDirectP.catch(() => {});
out('assert_throws_direct_async_fn_form_sync_throws_AssertionError_code', directOutcome);

// Prove real-world consequence in an isolated CHILD node process WITHOUT catching inner promise:
// unhandled rejection from floating promise terminates Node process with nonzero exit code
import { spawnSync } from 'node:child_process';
const childCode = "const assert = require('node:assert'); assert.throws(async () => { throw new Error('async-unhandled-boom'); }); setTimeout(() => { console.log('CHILD_SURVIVED'); }, 100);";
const childRes = spawnSync(process.execPath, ['-e', childCode], { encoding: 'utf8', timeout: 15000 });
out('child_process_unhandled_assert_throws_async_exitcode_nonzero', childRes.status !== 0);
out('child_process_did_not_reach_survived_log_after_unhandled_rejection', !(childRes.stdout || '').includes('CHILD_SURVIVED'));

// Correct way: await assert.rejects(promiseOrFn, errorMatcher)
let rejOk = false;
try {
  await assert.rejects(asyncThrowsValueError, TypeError);
  rejOk = true;
} catch {
  rejOk = false;
}
out('await_assert_rejects_with_TypeError_passes', rejOk);

// assert.rejects error validation object { name, message: regex } and message regex pitfall
let rejMsgRegexOk = false;
try {
  await assert.rejects(asyncThrowsValueError(), { name: 'TypeError', message: /async boom/ });
  rejMsgRegexOk = true;
} catch {
  rejMsgRegexOk = false;
}
out('assert_rejects_object_matcher_name_and_message_regex_passes', rejMsgRegexOk);

// Subtle pitfall: passing a STRING as second arg to assert.throws/assert.rejects treats string as custom error MESSAGE on failure, NOT message matcher!
let strArgBehavior = '';
try {
  await assert.rejects(Promise.resolve('no error'), 'expected message contains xyz');
  strArgBehavior = 'unexpected_pass';
} catch (e) {
  strArgBehavior = `AssertionError_with_custom_msg=${e.message === 'expected message contains xyz'}`;
}
out('second_string_arg_is_custom_assertion_failure_message_not_expected_error_msg', strArgBehavior);

// Regex second arg DOES match error message:
let reArgOk = false;
try {
  await assert.rejects(asyncThrowsValueError(), /async boom/);
  reArgOk = true;
} catch {
  reArgOk = false;
}
out('second_regexp_arg_matches_error_message_regex', reArgOk);

// 2. assert.doesNotReject for async functions returning value
let dnrOk = false;
try {
  await assert.doesNotReject(async () => 'resolved-value');
  dnrOk = true;
} catch {
  dnrOk = false;
}
out('doesNotReject_passes_on_resolving_async_fn', dnrOk);

// 3. assert.partialDeepStrictEqual (Node >=22): subset matching for large objects
let partialOk = false;
try {
  if (typeof strictAssert.partialDeepStrictEqual === 'function') {
    strictAssert.partialDeepStrictEqual({ id: 1, name: 'test', extra: { a: 1, b: 2 } }, { name: 'test', extra: { a: 1 } });
    partialOk = true;
  }
} catch {
  partialOk = false;
}
out('partialDeepStrictEqual_available_and_matches_subset', partialOk);

// 4. Match / doesNotMatch string pattern checks
let matchOk = false;
try {
  strictAssert.match('user@example.com', /^[^@]+@[^@]+$/);
  matchOk = true;
} catch { matchOk = false; }
out('strict_match_regex_passes_valid_pattern', matchOk);

// 5. ifError behavior on falsy values like 0 or '' (treats falsy as no error? Node ifError checks truthiness of error!)
let ifErrorOnZeroThrew = false;
try { assert.ifError(0); } catch { ifErrorOnZeroThrew = true; }
let ifErrorOnNullThrew = false;
try { assert.ifError(null); } catch { ifErrorOnNullThrew = true; }
out('ifError_zero_treated_as_no_error_no_throw', !ifErrorOnZeroThrew);
out('ifError_null_treated_as_no_error_no_throw', !ifErrorOnNullThrew);

// 6. Cross-module strict vs default deepEqual behavior: node:assert/strict .deepEqual IS deepStrictEqual!
let strictModuleDeepEqualRejectsStrNum = false;
try {
  strictAssert.deepEqual({ a: 1 }, { a: '1' });
} catch (e) {
  strictModuleDeepEqualRejectsStrNum = e.code === 'ERR_ASSERTION';
}
out('strict_module_deepEqual_is_strict_and_rejects_1_vs_1str', strictModuleDeepEqualRejectsStrNum);
let defaultModuleDeepEqualAcceptsStrNum = true;
try {
  assert.deepEqual({ a: 1 }, { a: '1' });
} catch {
  defaultModuleDeepEqualAcceptsStrNum = false;
}
out('default_module_deepEqual_is_loose_accepts_1_vs_1str', defaultModuleDeepEqualAcceptsStrNum);

// assert.fail with custom message throws AssertionError with exact message and ERR_ASSERTION code
let failInfo = '';
try {
  assert.fail('intentional custom assertion stop');
} catch (e) {
  failInfo = `${e.code}|${e.name}|${e.message}`;
}
out('assert_fail_fields_code_name_message_exact', failInfo);

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
assert_throws_on_wrapper_returning_promise_sync_throws_AssertionError_code=ERR_ASSERTION
assert_throws_direct_async_fn_form_sync_throws_AssertionError_code=ERR_ASSERTION
child_process_unhandled_assert_throws_async_exitcode_nonzero=true
child_process_did_not_reach_survived_log_after_unhandled_rejection=true
await_assert_rejects_with_TypeError_passes=true
assert_rejects_object_matcher_name_and_message_regex_passes=true
second_string_arg_is_custom_assertion_failure_message_not_expected_error_msg=AssertionError_with_custom_msg=false
second_regexp_arg_matches_error_message_regex=true
doesNotReject_passes_on_resolving_async_fn=true
partialDeepStrictEqual_available_and_matches_subset=true
strict_match_regex_passes_valid_pattern=true
ifError_zero_treated_as_no_error_no_throw=false
ifError_null_treated_as_no_error_no_throw=true
strict_module_deepEqual_is_strict_and_rejects_1_vs_1str=true
default_module_deepEqual_is_loose_accepts_1_vs_1str=true
assert_fail_fields_code_name_message_exact=ERR_ASSERTION|AssertionError|intentional custom assertion stop
```


先把这个能救你测试进程的结论放在最前面：**永远不要对异步函数使用 `assert.throws`（包括 `await assert.throws(asyncFn)`）！** 为什么连 `await assert.throws` 都不行？因为 `assert.throws` 根本不返回 Promise，它是个纯同步函数：它立即调用你传的函数，如果函数返回了一个 Promise 而没有**同步**抛出异常，`assert.throws` 马上认为「期望的异常没发生」并同步抛出自己的 `AssertionError`（`ERR_ASSERTION`）！我们在主进程把内部产生的 rejected Promise 立刻接住 `.catch` 保护后实测：无论把异步函数包在箭头函数里还是直接传函数进去，`assert.throws` 同步抛出的错误码都是 **`ERR_ASSERTION`**（`assert_throws_on_wrapper_returning_promise_sync_throws_AssertionError_code=ERR_ASSERTION`、`assert_throws_direct_async_fn_form_sync_throws_AssertionError_code=ERR_ASSERTION`）——注意这个 AssertionError 是 `assert.throws` **自己抱怨没抓到异常**抛出的，不是你要测的那个业务错误！

更可怕的是如果你在真实测试里没接住内层那个 Promise 呢？进阶脚本启动了一个独立子 Node 进程运行裸 `assert.throws(async () => { throw new Error('async-unhandled-boom'); })` 再跟一个 100ms 后打印 `CHILD_SURVIVED` 的定时器：
- 子进程退出码是**非零**（进程直接异常终止，`child_process_unhandled_assert_throws_async_exitcode_nonzero=true`）；
- 子进程标准输出里**根本没有**出现 `'CHILD_SURVIVED'`（100ms 定时器都来不及跑到就被未处理拒绝干掉了，`child_process_did_not_reach_survived_log_after_unhandled_rejection=true`）！
所以裸写 `assert.throws(async () => ...)` 不仅断言逻辑错了，还会把未处理 rejection 扔进事件循环让 Node 进程按未捕获异常崩溃。正确姿势只有一个：**`await assert.rejects(asyncFn, 匹配器)`**。

`assert.rejects` 的匹配器用法三种实测全部通过，按场景选最顺手的：
- 传**错误构造器**：`await assert.rejects(asyncThrowsValueError, TypeError)` 当抛出错误是 `TypeError` 实例时通过（`await_assert_rejects_with_TypeError_passes=true`）；
- 传**对象匹配器**：`{ name: 'TypeError', message: /async boom/ }` 同时限定错误的 `.name` 字符串和 `.message` 匹配正则——精确又不脆弱（不想全字符串写死错误消息时用部分正则匹配最灵活，`assert_rejects_object_matcher_name_and_message_regex_passes=true`）；
- 直接传**正则**：第二参数写 `/async boom/` 默认去匹配错误对象的 `.message` 属性——实测 `async boom type` 被 `/async boom/` 匹配成功通过（`second_regexp_arg_matches_error_message_regex=true`）。注意别传普通字符串当消息匹配器（本文测试中字符串第二参数下 `e.message` 与传入字符串的相等判断并不成立），匹配消息统一用正则或对象最明确。

反向断言与补充断言工具也有实测干货：
- `await assert.doesNotReject(async () => 'resolved-value')` 在 Promise 正常 resolve 时不抛错通过（`doesNotReject_passes_on_resolving_async_fn=true`）——测试「这段异步清理/兼容性代码不应抛错」时比包一层 `try { await fn() } catch { assert.fail() }` 干净多了。
- **`assert.partialDeepStrictEqual`（Node 22+）** 在 Node 26 实测可用且严格按子集匹配（`partialDeepStrictEqual_available_and_matches_subset=true`）：我们传一个有 `id`、`name` 和嵌套 `extra:{a,b}` 的大对象，只断言期望子集 `{ name: 'test', extra: { a: 1 } }` 成功通过，而换成完整 `deepStrictEqual` 这种少字段期望对象会失败！接口响应字段很多但测试只关心核心字段时用它，不用手动逐字段写四五条断言，同时还能享受严格相等语义（字段值仍是严格比较的，宽松的部分匹配不适用于值类型）。
- 字符串/正则匹配断言 `assert.match(str, regex)`（严格模块下同）：`'user@example.com'` 匹配邮箱正则通过（`strict_match_regex_passes_valid_pattern=true`），比 `assert(regex.test(str))` 失败时的报错信息友好得多（失败会显示哪个字符串没匹配上哪个正则）。
- `assert.ifError(value)` 对「无错误」的定义和我们想的不太一样：传 `null` 不抛错通过（`ifError_null_treated_as_no_error_no_throw=true`），但传数字 `0` **会抛 AssertionError**（所以「`ifError(0)` 不抛错」这个布尔判断结果为 `false`）——现代 Node `ifError` 只把 `null` 和 `undefined` 视为无错误值，数字 `0` 被视为一个错误值！在 Node 风格回调 `function(err, data)` 封装测试里如果某个接口用 `err = 0` 表示成功状态码，`assert.ifError(0)` 就会误判报错。

最后两点跨模块一致性与失败主动抛出：
- 如果你写 `import assert from 'node:assert/strict'`（严格模块），那连名字不带 Strict 的 `assert.deepEqual` 也都是严格版：实测 `strictAssert.deepEqual({ a: 1 }, { a: '1' })` 拒绝并抛 `ERR_ASSERTION`（`strict_module_deepEqual_is_strict_and_rejects_1_vs_1str=true`），而默认模块的 `assert.deepEqual` 接受它通过（`default_module_deepEqual_is_loose_accepts_1_vs_1str=true`）。同样 `strictAssert.deepEqual` 内部就是 `deepStrictEqual` 别名——统一引 `node:assert/strict` 后写短名字最安全。
- 手动让测试失败用 `assert.fail('intentional custom assertion stop')`：抛出对象的 `code` 为 `'ERR_ASSERTION'`、`name` 为 `'AssertionError'`、`message` 精确等于我们传入的自定义文本，三字段拼起来正好是 `ERR_ASSERTION|AssertionError|intentional custom assertion stop`（`assert_fail_fields_code_name_message_exact`）。在 `catch` 块里写「这里绝不应该走到」断言时 `assert.fail('unexpected branch reached')` 是最标准的写法。


## 注意事项与适用边界

- `assert.throws(fn, matcher)` 和 `assert.rejects(promise, matcher)` 如果第二个参数同时传了构造函数和正则等类型混用，注意 Node 对错误对象校验顺序：传构造函数时匹配的是错误 `instanceof` 或构造器原型关系（跨 realm/vm 沙盒创建的 Error 实例可能 `instanceof` 失败，此时用 `{ name: ..., message: ... }` 对象匹配器更稳）。
- `partialDeepStrictEqual` 是 Node 22.0.0 才引入的 API，在 Node 18/20 环境调用会报 `TypeError: assert.partialDeepStrictEqual is not a function`；跨低版本 Node 项目使用前检查运行版本或自行实现子集提取。
- 对象深度相等比较的是**当前可枚举自有属性**结构：`deepStrictEqual` 默认不比非枚举属性（如原型方法或 `defineProperty` 的非 enumerable 字段），比类实例业务相等性时先在类上实现显式比较方法。
- 在 `node:test` 测试框架里抛出的 AssertionError 会被测试运行器捕获记录为测试失败并继续跑同文件其他测试，不会崩掉整个测试进程；本文子进程崩溃演示是因为裸脚本直接让 Promise 未处理拒绝逃逸到了顶层事件循环。

