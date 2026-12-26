---
title: Node assert 部分深匹配与 throws rejects 异常断言避坑
slug: node-assert-rejects-partial-deep-strict
summary: 部分深匹配数组按子序列判定；throws 不返回错误对象且校验函数必须返回严格 true。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-19'
publishedAt: '2026-09-19'
tags:
- nodejs
- assert
- testing
- rejects
---

Node.js 内置 node:assert 模块里的 partialDeepStrictEqual、throws、rejects、doesNotThrow、doesNotReject 与 match 这组断言接口，专门解决结构子集比对和异常拒绝验证；它们在返回值、校验函数布尔要求、正则匹配输入以及异步 Promise 处理上的规则与常见直觉差距很大，写错时最危险的不是立刻报错而是测试假通过随后在进程里崩溃。

先看 partialDeepStrictEqual 的结构匹配模型。对象层面它做的是递归子集匹配：expected 里出现的键都必须在 actual 中存在并按深度严格规则匹配，但 actual 多出来的键不影响通过；值比较保持严格类型语义，数字 1 不会与字符串 `'1'` 判等，特殊值 `NaN` 与 `NaN` 匹配，Date 实例按时间戳值比较。本机实测最出乎意料的两点：一是数组上的语义既不是前缀也不是无序集合子集，而是「保持相对顺序、每个位置只能消费一次」的子序列——`[1, 2, 3]` 可以匹配 `[2, 3]` 和跳过中间元素的 `[1, 3]`，甚至匹配空数组，却不能匹配顺序颠倒的 `[3, 1]` 或要求两个 `2` 的 `[2, 2]`；二是它不比较对象原型，自有属性相同的普通字面量与类实例两个方向都能互相通过，`Object.create(null)` 与普通对象也能通过，而常规 deepStrictEqual 会因为原型不同拒绝。Set 与 Map 则分别按期望元素子集和期望键值子集匹配。整站已有专文讲解 deepStrictEqual 常规相等规则，本篇只在原型差异对照处顺带引用概念，不重复展开常规深相等细节。

再看异常断言三兄弟的返回值与匹配器契约。很多从其他测试框架迁移过来的人以为 assert.throws 会把捕获到的错误对象返回出来，实测它的成功返回值是 undefined；assert.doesNotThrow 同样返回 undefined 且把原函数的同步返回值直接丢弃，更不支持包 async 函数。assert.rejects 和 assert.doesNotReject 返回的都是 Promise 实例，await 成功后 resolved 的值也都是 undefined 而不是错误对象。想拿到原始 Error 引用做进一步检查，正确姿势是传自定义校验函数，在函数体内把参数保存到外部变量，同时返回一个严格的布尔表达式。这个校验函数必须返回严格布尔值 true，返回 `'truthy_string'` 或数字 1 都会被判为失败并抛 AssertionError，打破了 JavaScript 里「返回真值就算过」的习惯；而且这类校验失败产生的 AssertionError 上没有 cause 属性，原始错误放在 actual 字段里并在 message 中附带打印。正则匹配器匹配的也不是裸 message 字符串，而是 `String(err)`（对 TypeError 形如带 `TypeError: ` 前缀的完整字符串），所以锚定纯消息首尾的 `/^...$/` 写法会匹配失败。

最后是一条贯穿所有异步断言的生命线：Promise 返回型断言必须被等待。`assert.rejects` 遇到不拒绝而是正常 resolve 的 Promise 时，返回的 Promise 会以断言失败拒绝；但如果你忘了写 `await`（也没 return），当前 async 测试函数会当作什么都没发生继续执行下去甚至正常结束，而那条断言的拒绝会在微任务队列里变成未处理拒绝，在 Node v26 默认策略下让整个进程以退出码 1 崩溃。子进程 A/B 对照实验干净地展示了这一点：忘写 await 的子进程标准输出里测试后续行和完成标记都打印出来了，进程退出码却是 1；正确 await 的子进程在断言失败处立即中断后续语句，错误沿 Promise 传给调用方的错误回调并以退出码 0 结束。同样地，给 rejects 传非 Promise 非函数的普通值不会同步抛错而是返回一个以参数类型错误码拒绝的 Promise，放进不 await 的同步 try/catch 里根本接不住。本篇所有结论都在 Node v26.13.1 上实测验证，故意失败的断言当场捕获，崩溃场景全部放进隔离子进程执行。

## 操作与核心参数

下面这段 Node.js 脚本以顶层 await 直接运行，依次演示 partialDeepStrictEqual 子集与子序列匹配、原型忽略对照，throws 正则匹配 String(err)、闭包捕获错误与严格 true 校验器，再展示 rejects 等待结果、match 参数错误码和全局正则 lastIndex 残留导致的连续匹配差异。预期失败全部当场捕获，stderr 为空。

```javascript
import assert from 'node:assert';

const runCase = (label, fn) => {
  try {
    fn();
    console.log(label, 'MATCHED');
  } catch (e) {
    console.log(label, 'AssertionError op=' + e.operator);
  }
};

runCase('obj_subset', () => assert.partialDeepStrictEqual({ a: 1, b: 2 }, { a: 1 }));
runCase('arr_subseq_skip_middle', () => assert.partialDeepStrictEqual([1, 2, 3], [1, 3]));
runCase('arr_subseq_not_prefix', () => assert.partialDeepStrictEqual([1, 2, 3], [2, 3]));
runCase('arr_reversed_order', () => assert.partialDeepStrictEqual([1, 2, 3], [3, 1]));
runCase('arr_repeat_one_position', () => assert.partialDeepStrictEqual([1, 2, 3], [2, 2]));
runCase('proto_diff_ignored', () => assert.partialDeepStrictEqual({ a: 1 }, new (class { constructor() { this.a = 1; } })()));

const err0 = new TypeError('my_msg_123');
assert.throws(() => { throw err0; }, /TypeError/);
const anchorFail = (() => { try { assert.throws(() => { throw err0; }, /^my_msg_123$/); return null; } catch (e) { return e; } })();
console.log('regex_matches_String_err_not_bare_message:', anchorFail !== null && anchorFail.operator === 'throws');

let saved = null;
const retVal = assert.throws(() => { throw err0; }, (e) => { saved = e; return e === err0; });
console.log('throws_returns_undefined_but_validator_captures:', retVal === undefined, saved === err0);

const truthyRejected = (() => { try { assert.throws(() => { throw err0; }, () => 1); return false; } catch (e) { return e.code === 'ERR_ASSERTION'; } })();
console.log('validator_must_return_strict_true:', truthyRejected);

await assert.rejects(async () => { throw new TypeError('async_bad'); }, /async_bad/);
try { await assert.rejects(Promise.resolve('ok')); } catch (e) { console.log('rejects_on_resolve:', e.message); }
try { await assert.doesNotReject(Promise.reject(new Error('orig_inner'))); } catch (e) { console.log('doesNotReject_first_line:', e.message.split('\n')[0]); }

const matchNonStr = (() => { try { assert.match(123, /abc/); return ''; } catch (e) { return e.code + ':' + e.operator; } })();
const matchStrPat = (() => { try { assert.match('abc', 'abc'); return ''; } catch (e) { return e.code; } })();
console.log('match_arg1_vs_arg2_error_codes:', matchNonStr, matchStrPat);

const re = /abc/g;
assert.match('abc', re);
const secondOk = (() => { try { assert.match('abc', re); return true; } catch { return false; } })();
console.log('global_regex_lastIndex_issue:', 'secondOk=' + secondOk, 'lastIndexResetTo=' + re.lastIndex);
```

| 实测返回、报错码与匹配规则 | 作用与输入要求 | 实测返回、报错码与匹配规则 |
|---|---|---|
| `partialDeepStrictEqual(actual, expected)` | 递归子集深匹配：对象比子集键、数组比有序子序列、Set/Map 比子集 | 失败抛 `AssertionError`（`code` 为 `ERR_ASSERTION`，`operator` 为方法名）；不比较对象原型 |
| `throws(fn, errorMatcher)` 校验函数 | 捕获同步 throw 并交给自定义函数判定，必须返回严格布尔 true | 断言本身返回 `undefined`；返回非 true 值报 `ERR_ASSERTION` 且 `operator` 为 `throws` |
| `throws` 构造器、正则与对象匹配器 | 构造器走 `instanceof`；正则测 `String(err)`；普通对象按属性名匹配 | 纯消息首尾锚定正则会失败（多了 `name` 前缀）；对象嵌套属性按深度全等而非部分匹配 |
| `doesNotThrow(fn)` 同步检查 | 只检查 `fn` 同步调用期间是否抛出异常，同步专属接口 | 返回 `undefined` 并丢弃原返回值；传 async 函数不等待 Promise 拒绝，拒绝时进程退出码 1 |
| `rejects` 与 `doesNotReject` 首参 | 接收 Promise 实例或返回 Promise 的函数（如 async 函数） | 都返回 Promise 且成功 await 得 `undefined`；普通函数同步 throw 会原样拒绝而非视为命中 |
| `match(string, regexp)` 参数类型 | 第 1 参须为字符串、第 2 参须为 `RegExp` 正则对象 | 第 1 参非串抛 `ERR_ASSERTION`；第 2 参非正则抛 `ERR_INVALID_ARG_TYPE` |
| 正则的 `g` 标志与 `lastIndex` | 带全局标志正则 `test` 会推进 `lastIndex`，失败测试后归零 | `assert.match` 不在测试前重置 `lastIndex`：同一全局正则连续匹配同一文本出现一过一败交替 |

## 接口契约测试中的局部响应校验与错误拒绝断言

写接口或 SDK 契约测试时，返回 JSON 常含每次变动的请求 ID 与时间戳，只想断言固定业务字段时可用 partialDeepStrictEqual 只写关心的子集；若业务只要求关键事件按顺序出现在数组流里、允许中间夹杂其他事件，它的子序列规则正好贴合（注意重复元素消耗多个位置）。异步接口的异常拒绝则交给 rejects 配构造器或错误码属性匹配。

落地建议分三步：先用小样例确认传给 rejects 的是 Promise 实例、async 函数或返回 Promise 的函数；对错误做正则匹配时写能容纳类型名前缀的模式，或在校验函数里直接比较 `err.message`；所有异步断言统一加 `await` 或 `return`。预期内的失败断言要当场 try/catch 检查 `code` 与 `operator`，别让 AssertionError 逃逸。这样断言既不漏报也不会把测试进程意外炸掉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert, { strict as sassert } from 'node:assert';
import fs from 'node:fs';

const isPass = (fn) => {
  try { fn(); return true; } catch { return false; }
};

const failInfo = (fn) => {
  try { fn(); return null; } catch (e) { return e; }
};

const isPartialFail = (actual, expected) => {
  const e = failInfo(() => assert.partialDeepStrictEqual(actual, expected));
  return e !== null
    && e.code === 'ERR_ASSERTION'
    && e.name === 'AssertionError'
    && e.operator === 'partialDeepStrictEqual';
};

class Foo {
  constructor() { this.a = 1; }
}

const checks = [
  ['partial_obj_subset_and_strict_type', () => {
    assert.partialDeepStrictEqual({ a: 1, b: 2 }, { a: 1 });
    assert.partialDeepStrictEqual({ u: { n: 'a', age: 3 } }, { u: { age: 3 } });
    return isPartialFail({ a: 1 }, { a: 1, c: 3 })
      && isPartialFail({ a: 1 }, { a: '1' })
      && assert.strict.partialDeepStrictEqual === assert.partialDeepStrictEqual;
  }],

  ['partial_special_values_nan_date_nullproto', () => {
    assert.partialDeepStrictEqual(NaN, NaN);
    assert.partialDeepStrictEqual(new Date(0), new Date(0));
    const np = Object.create(null);
    np.a = 1;
    assert.partialDeepStrictEqual(np, { a: 1 });
    return isPartialFail(new Date(0), new Date(1000));
  }],

  ['partial_array_subsequence_pass_matrix', () => {
    const passPairs = [
      [[1, 2, 3], [1, 2]],
      [[1, 2, 3], [2, 3]],
      [[1, 2, 3], [1, 3]],
      [[1, 2, 3], [2]],
      [[1, 2, 3], []],
      [[], []],
      [[1, 2, 1, 2], [2, 1]],
    ];
    return passPairs.every(([a, b]) => isPass(() => assert.partialDeepStrictEqual(a, b)));
  }],

  ['partial_array_subsequence_fail_matrix', () => {
    const failPairs = [
      [[1, 2, 3], [3, 1]],
      [[1, 2, 3], [2, 2]],
      [[1, 2, 3], [1, 1]],
      [[1, 2, 3], ['1']],
      [[1, 2], [1, 2, 3]],
    ];
    return failPairs.every(([a, b]) => isPartialFail(a, b));
  }],

  ['partial_set_map_subset_and_membership', () => {
    assert.partialDeepStrictEqual(new Set([1, 2]), new Set([1]));
    assert.partialDeepStrictEqual(new Map([['x', 1], ['y', 2]]), new Map([['x', 1]]));
    assert.partialDeepStrictEqual({ t: [10, 20, 30] }, { t: [30] });
    return isPartialFail(new Set([1, 2]), new Set([3]))
      && isPartialFail(new Map([['x', 1]]), new Map([['x', 9]]))
      && isPartialFail(new Map([['x', 1]]), new Map([['z', 1]]));
  }],

  ['partial_prototype_ignored_contrast', () => {
    assert.partialDeepStrictEqual({ a: 1 }, new Foo());
    assert.partialDeepStrictEqual(new Foo(), { a: 1 });
    const deepErr = failInfo(() => assert.deepStrictEqual({ a: 1 }, new Foo()));
    const pErr = failInfo(() => assert.partialDeepStrictEqual({ a: 1, b: 2 }, { a: 9 }));
    return deepErr !== null
      && deepErr.code === 'ERR_ASSERTION'
      && pErr !== null
      && pErr.actual.a === 1
      && pErr.actual.b === 2
      && pErr.expected.a === 9
      && pErr.message.includes('partially and strictly deep-equal');
  }],

  ['throws_returns_undefined_and_closure_capture', () => {
    const e0 = new TypeError('boom_msg');
    const r = assert.throws(() => { throw e0; }, TypeError);
    let saved = null;
    const r2 = assert.throws(() => { throw e0; }, (err) => {
      saved = err;
      return err === e0;
    });
    class MyErr extends TypeError {}
    assert.throws(() => { throw new MyErr('sub'); }, TypeError);
    return r === undefined && r2 === undefined && saved === e0 && sassert.throws === assert.throws;
  }],

  ['throws_validator_strict_true_matrix', () => {
    const e0 = new TypeError('boom_msg');
    const cases = [
      ['truthy_string', "'truthy_string'"],
      [1, '1'],
      [0, '0'],
      [false, 'false'],
      [undefined, 'undefined'],
    ];
    return cases.every(([val, shown]) => {
      const err = failInfo(() => assert.throws(() => { throw e0; }, () => val));
      return err !== null
        && err.code === 'ERR_ASSERTION'
        && err.operator === 'throws'
        && err.message.startsWith('The validation function is expected to return "true". Received ' + shown)
        && err.message.includes('Caught error:')
        && err.message.includes('TypeError: boom_msg')
        && !('cause' in err)
        && err.actual === e0;
    });
  }],

  ['throws_regex_matches_stringified_error', () => {
    assert.throws(() => { throw new TypeError('my_msg_123'); }, /TypeError/);
    assert.throws(() => { throw new TypeError('my_msg_123'); }, /^TypeError: my_msg_123$/);
    const e = failInfo(() => assert.throws(() => { throw new TypeError('my_msg_123'); }, /^my_msg_123$/));
    return e !== null
      && e.code === 'ERR_ASSERTION'
      && e.operator === 'throws'
      && e.expected instanceof RegExp
      && e.actual instanceof TypeError
      && e.actual.message === 'my_msg_123'
      && e.message.includes('TypeError: my_msg_123')
      && e.message.startsWith('The input did not match the regular expression');
  }],

  ['throws_primitive_string_ctor_and_obj_matcher', () => {
    assert.throws(() => { throw 'plain string thrown'; }, /plain/);
    assert.throws(() => { throw 'plain string thrown'; }, (x) => x === 'plain string thrown');
    assert.throws(() => { throw 'plain string thrown'; }, (x) => typeof x === 'string');
    assert.throws(() => { throw 42; }, /42/);
    const sErr = failInfo(() => assert.throws(() => { throw 'plain string thrown'; }, String));
    const mkCustom = () => { const err = new Error('m'); err.name = 'CustomName'; err.code = 'EC'; throw err; };
    assert.throws(mkCustom, { name: 'CustomName', code: 'EC' });
    assert.throws(mkCustom, { code: 'EC' });
    const wrongObj = failInfo(() => assert.throws(mkCustom, { code: 'WRONG' }));
    return sErr !== null
      && sErr.code === 'ERR_ASSERTION'
      && sErr.message.startsWith('The "String" validation function is expected to return "true".')
      && sErr.message.includes("Received 'plain string thrown'")
      && wrongObj !== null
      && wrongObj.code === 'ERR_ASSERTION'
      && wrongObj.operator === 'throws';
  }],
];

const results = [];
const debugLines = [];
for (const [key, fn] of checks) {
  let ok = false;
  try {
    const v = fn();
    ok = v === true;
    if (!ok) debugLines.push(key + ': returned non-true');
  } catch (e) {
    ok = false;
    debugLines.push(key + ': ' + (e && e.stack ? e.stack : String(e)));
  }
  results.push([key, ok]);
}

if (results.length !== 10 || !results.every(([, ok]) => ok)) {
  const dir = 'D:/tmp/bf/subagent_0919/debug';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/node_basic_fail.txt', debugLines.join('\n') + '\n', 'utf8');
  process.exit(1);
}

for (const [key] of results) {
  console.log(key + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
partial_obj_subset_and_strict_type=true
partial_special_values_nan_date_nullproto=true
partial_array_subsequence_pass_matrix=true
partial_array_subsequence_fail_matrix=true
partial_set_map_subset_and_membership=true
partial_prototype_ignored_contrast=true
throws_returns_undefined_and_closure_capture=true
throws_validator_strict_true_matrix=true
throws_regex_matches_stringified_error=true
throws_primitive_string_ctor_and_obj_matcher=true
```

![Node assert 部分深匹配与 throws rejects 异常断言避坑 终端实测输出截图](/images/node-assert-rejects-partial-deep-strict-output.png)

先看对象子集与特殊值的严格边界。`partial_obj_subset_and_strict_type=true` 确认对象递归子集匹配成立：多键对象对单键期望通过、嵌套对象只写内层部分字段期望也能通过；但 expected 多出 actual 没有的键，或把数字 1 期望成字符串 `'1'`，都会失败并抛出 `AssertionError`，其 `code` 为 `ERR_ASSERTION`、`operator` 为 `'partialDeepStrictEqual'`——严格类型语义不因部分匹配而放松。同时确认 `assert.strict.partialDeepStrictEqual` 与默认导出的同名方法是同一个函数引用，按哪种方式引入结果一致。`partial_special_values_nan_date_nullproto=true` 补齐特殊值规则：`NaN` 与 `NaN` 匹配通过、时间戳相同的两个 Date 通过而时间戳不同的 Date 失败；`Object.create(null)` 造出的无原型对象只要自有属性相同，与普通字面量也能互相匹配通过。

中间两组矩阵把数组的子序列语义钉死并接上 Set/Map。`partial_array_subsequence_pass_matrix=true` 全部通过的用例覆盖：`[1, 2, 3]` 分别对 `[1, 2]`（前缀）、`[2, 3]`（跳过首项的非前缀）、`[1, 3]`（跳过中间 2 的非连续子序列）、单元素 `[2]`、空期望数组 `[]` 以及 `[]` 对 `[]`；关键补例 `[1, 2, 1, 2]` 对 `[2, 1]` 也通过，因为下标 1 的 `2` 之后在下标 2 确有 `1` 保持相对顺序。`partial_array_subsequence_fail_matrix=true` 的失败反例则逐条抛 `op` 为 `'partialDeepStrictEqual'` 的 AssertionError：顺序颠倒的 `[3, 1]` 不行，要求两个 `2` 的 `[2, 2]` 不行（一个 `2` 位置不能被消费两次），`[1, 1]` 同理，字符串 `'1'` 因严格类型不同失败，期望比实际长也失败。由此归纳判定模型：维护向右游标，依次从当前位置起为期望每个元素找下一个匹配项并后移游标，找不到即失败，空期望直接成功。`partial_set_map_subset_and_membership=true` 验证 Set 按期望元素子集匹配（含已有元素通过、含不存在元素失败），Map 按期望键值对子集匹配（同键不同值或多余期望键都失败），嵌套在普通对象属性里的数组也遵循子序列匹配。

`partial_prototype_ignored_contrast=true` 给出容易被忽视的差异点：类实例只带自有属性 `a` 值 1，但原型与字面量不同，实测 `partialDeepStrictEqual` 无论字面量在前还是实例在前都能通过；而同样两个对象交给常规 `assert.deepStrictEqual` 立即因原型不同抛 `code` 为 `ERR_ASSERTION` 的错误。这说明部分深匹配只按自有可枚举属性做子集比较、不比对 `[[Prototype]]`。同组还确认断言失败时 `.actual` 与 `.expected` 保存传入的原始对象本身，消息首段含部分严格深相等说明。`throws_returns_undefined_and_closure_capture=true` 切入异常断言返回值：成功匹配的 `assert.throws` 返回严格 `undefined` 而不是错误对象（直接对返回值读 `.message` 会抛对 undefined 取属性的 TypeError）；要在断言后继续用原错误，在校验函数里把参数赋给外部变量并返回严格布尔比较 `err === e0`，断言通过后外部变量与 `e0` 是同一个对象引用。构造器匹配走 `instanceof`，子类实例传给父类构造器 `TypeError` 正常通过。

最后三组把校验函数布尔契约、正则输入字符串与原始值抛出彻底讲清。`throws_validator_strict_true_matrix=true` 逐个测试返回 `'truthy_string'`、数字 `1`、`0`、`false`、`undefined` 的五种校验函数，全部抛出 `code` 为 `ERR_ASSERTION`、`operator` 为 `'throws'` 的 AssertionError：消息首行精确是 `The validation function is expected to return "true". Received ` 接对应值（字符串带单引号如 `'truthy_string'`），且附带 `Caught error:` 与原错误 `TypeError: boom_msg` 文本；这类失败没有 `cause` 属性，原错误对象存在 `err.actual` 里（断言引用相等成立），排查时读 `actual` 或消息附段都能找回现场。`throws_regex_matches_stringified_error=true` 证明正则匹配的是 `String(err)` 即 `'TypeError: my_msg_123'` 这种带类型名前缀的完整字符串：`/TypeError/` 命中、`/^TypeError: my_msg_123$/` 命中，而只锚定裸消息的 `/^my_msg_123$/` 失败；失败对象 `operator` 为 `'throws'`、`expected` 是原 RegExp 实例、`actual` 是原始 `TypeError` 实例，消息里展示被匹配的完整文本。`throws_primitive_string_ctor_and_obj_matcher=true` 验证非 Error 原始值抛出：抛字符串时用 `/plain/` 正则、恒等校验或 `typeof` 类型判断函数都通过，抛数字 `42` 配 `/42/` 也命中；但传 `String` 构造器会失败，因为 Node 把它当普通校验函数调用 `String(err)` 得到字符串而非布尔 true，错误消息精确写明期望 `"true"` 却收到该字符串——断言字符串类型该写 `typeof` 校验函数。对象匹配器同时确认给 `{ name, code }` 或只给 `{ code }` 不带 `name` 都能按属性子集命中，给错值则抛 `op` 为 `'throws'` 的失败。

## 常见报错与排查对照

下表汇总部分深匹配与异常/拒绝/正则断言中最容易遇到的测试假失败、假通过或进程崩溃现象。左列写现象或报错特征，中列写底层原因，右列给出可以直接照做的修正写法；排查测试问题前先分清抛的是 AssertionError 还是参数类型 TypeError 或原始业务错误。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 throws 返回值读 message 报 TypeError | `assert.throws` 成功时返回 `undefined` 而非错误对象 | 改用自定义校验函数闭包把错误对象保存到外部变量 |
| 校验函数明明返回非空字符串却断言失败 | Node 要求校验函数返回严格布尔 true，truthy 值不被接受 | 把条件写成比较表达式（如 `err.code === 'X'`）返回真布尔 |
| 正则 `/^消息正文$/` 匹配异常失败 | 正则测试对象是 `String(err)`，前面带 `name: ` 类型名前缀 | 正则把名称前缀算进去，或在校验函数里比较 `err.message` |
| doesNotThrow 包 async 函数后进程崩退出码 1 | `doesNotThrow` 只同步调用拿到 Promise 不等待，稍后拒绝成未处理拒绝 | 异步拒绝检查改用 `await assert.doesNotReject(asyncFn)` |
| rejects 断言忘写 await 测试假过后崩进程 | 返回的拒绝 Promise 未被等待，断言失败变成全局未处理拒绝 | 每条 `rejects`/`doesNotReject` 都加 `await` 或 `return` 返回 Promise |
| rejects 传普通函数同步 throw 未被当成命中 | 非 async 普通函数同步 throw 原错误直接以拒绝形式透传 | 传 `async` 函数或返回 `Promise.reject` 的函数；同步抛错用 `throws` |
| match 传数组元素列表全部抛 ERR_ASSERTION | match 第 1 参只接受单个字符串，不接受字符串数组也不隐式转字符串 | 用循环逐个 `assert.match` 或先用 `arr.every` 判断整体条件 |

## rejects 参数陷阱与未处理拒绝崩溃

进阶脚本拆解会把测试进程搞崩或让错误归因错位的深层边界：对象匹配器嵌套值为何按全等而非部分匹配，doesNotThrow 第二参数为何不是异常白名单，rejects 遇到同步 throw 函数与非 Promise 参数值时返回的 Promise 以什么理由拒绝，几种典型失败的精确消息与字段，match 两类参数错误码差异，全局正则 lastIndex 残留，以及忘写 await 与正确 await 的 rejects 在子进程里的命运对照。

```javascript
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf_node_assert_'));

const failSync = (fn) => {
  try { fn(); return null; } catch (e) { return e; }
};

const failAsync = async (fn) => {
  try { await fn(); return null; } catch (e) { return e; }
};

const runChild = (name, lines) => {
  const file = path.join(tmpDir, name + '.cjs');
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 8000, windowsHide: true });
};

const checks = [
  ['adv_obj_matcher_props_deep_not_partial', () => {
    const mk = () => { const err = new Error('m'); err.name = 'CustomName'; err.code = 'EC'; err.detail = { a: 1, b: 2 }; throw err; };
    assert.throws(mk, { code: 'EC' });
    assert.throws(mk, { name: 'CustomName', code: 'EC' });
    assert.throws(mk, { message: 'm' });
    assert.throws(mk, { detail: { a: 1, b: 2 } });
    assert.throws(() => { throw new TypeError('m'); }, { name: 'TypeError' });
    const badDetail = failSync(() => assert.throws(mk, { detail: { a: 1 } }));
    const badMsg = failSync(() => assert.throws(mk, { message: 'wrong_msg' }));
    return badDetail !== null
      && badDetail.operator === 'throws'
      && badMsg !== null
      && badMsg.code === 'ERR_ASSERTION';
  }],

  ['adv_doesnotthrow_sync_ret_and_whitelist_myth', async () => {
    const rSync = assert.doesNotThrow(() => 'sync_val');
    const rAsync = assert.doesNotThrow(async () => 123);
    const syncThrowErr = failSync(() => assert.doesNotThrow(() => { throw new Error('sync_throw'); }));
    const whitelistErr = failSync(() => assert.doesNotThrow(() => { throw new TypeError('abc'); }, TypeError));
    return rSync === undefined
      && rAsync === undefined
      && !(rAsync instanceof Promise)
      && syncThrowErr !== null
      && syncThrowErr.code === 'ERR_ASSERTION'
      && syncThrowErr.operator === 'doesNotThrow'
      && syncThrowErr.message.startsWith('Got unwanted exception.')
      && whitelistErr !== null
      && whitelistErr.code === 'ERR_ASSERTION'
      && whitelistErr.operator === 'doesNotThrow'
      && whitelistErr.message.includes('Actual message: "abc"');
  }],

  ['adv_doesnotthrow_async_reject_crash_child', () => {
    const r = runChild('dnt_async_crash', [
      "const assert = require('node:assert');",
      "const ret = assert.doesNotThrow(async () => { throw new Error('async_in_doesNotThrow'); });",
      "process.stdout.write('RET_IS_UNDEF=' + (ret === undefined) + '\\n');",
    ]);
    return r.status === 1
      && (r.stdout || '').includes('RET_IS_UNDEF=true')
      && (r.stderr || '').includes('async_in_doesNotThrow')
      && (r.stderr || '').includes('Error:');
  }],

  ['adv_rejects_returns_promise_undef_and_valid_forms', async () => {
    const p1 = assert.rejects(Promise.reject(new TypeError('async_bad')), TypeError);
    const isP = p1 instanceof Promise;
    const v1 = await p1;
    const vd = await assert.doesNotReject(Promise.resolve('ok'));
    await assert.rejects(async () => { throw new TypeError('async_bad'); }, /async_bad/);
    await assert.rejects(() => Promise.reject(new Error('via_fn')), /via_fn/);
    await assert.doesNotReject(async () => 'fine');
    return isP
      && v1 === undefined
      && vd === undefined
      && assert.strict.rejects === assert.rejects
      && assert.strict.doesNotReject === assert.doesNotReject;
  }],

  ['adv_rejects_sync_throw_fn_passthrough', async () => {
    const e1 = await failAsync(() => assert.rejects(() => { throw new TypeError('sync_x_direct'); }, TypeError));
    const e2 = await failAsync(() => assert.rejects(() => { throw new Error('sync_x2'); }));
    await assert.rejects(async () => { throw new TypeError('async_ok'); }, TypeError);
    return e1 !== null
      && !(e1 instanceof assert.AssertionError)
      && e1 instanceof TypeError
      && e1.message === 'sync_x_direct'
      && e2 !== null
      && !(e2 instanceof assert.AssertionError)
      && e2.message === 'sync_x2';
  }],

  ['adv_rejects_invalid_arg_rejected_promise', async () => {
    const vals = ['str', 123, { a: 1 }, null, undefined, new Error('x')];
    for (const v of vals) {
      const err = await failAsync(() => assert.rejects(v));
      if (!(err !== null && err instanceof TypeError && err.code === 'ERR_INVALID_ARG_TYPE')) return false;
    }
    const dErr = await failAsync(() => assert.doesNotReject(123));
    return dErr !== null && dErr instanceof TypeError && dErr.code === 'ERR_INVALID_ARG_TYPE';
  }],

  ['adv_rejects_failure_shapes_and_matchers', async () => {
    const origE = new TypeError('orig_x');
    await assert.rejects(Promise.reject(new TypeError('async_bad')), /TypeError/);
    await assert.rejects(Promise.reject(new TypeError('async_bad')), /async_bad/);
    await assert.rejects(Promise.reject('plain_rej_str'), /plain_rej/);
    const anchorErr = await failAsync(() => assert.rejects(Promise.reject(new TypeError('async_bad')), /^async_bad$/));
    const valErr = await failAsync(() => assert.rejects(Promise.reject(origE), () => false));
    let cap = null;
    await assert.rejects(Promise.reject(origE), (e) => { cap = e; return true; });
    const missErr = await failAsync(() => assert.rejects(Promise.resolve('ok')));
    const unwErr = await failAsync(() => assert.doesNotReject(Promise.reject(new Error('orig_inner_err'))));
    return anchorErr !== null
      && anchorErr.code === 'ERR_ASSERTION'
      && anchorErr.operator === 'rejects'
      && anchorErr.expected instanceof RegExp
      && anchorErr.actual instanceof TypeError
      && anchorErr.actual.message === 'async_bad'
      && anchorErr.message.includes('TypeError: async_bad')
      && valErr !== null
      && valErr.code === 'ERR_ASSERTION'
      && valErr.operator === 'rejects'
      && typeof valErr.expected === 'function'
      && valErr.actual === origE
      && !('cause' in valErr)
      && valErr.message.startsWith('The validation function is expected to return "true". Received false')
      && valErr.message.includes('Caught error:')
      && cap === origE
      && missErr !== null
      && missErr.operator === 'rejects'
      && missErr.message === 'Missing expected rejection.'
      && unwErr !== null
      && unwErr.operator === 'doesNotReject'
      && unwErr.message.startsWith('Got unwanted rejection.')
      && unwErr.message.includes('orig_inner_err');
  }],

  ['adv_match_arg_validation_and_regex', () => {
    const badArg1Vals = [123, ['abc1'], ['abc1', 'abc2'], null, { toString() { return 'abc1'; } }];
    for (const v of badArg1Vals) {
      const e = failSync(() => assert.match(v, /abc/));
      if (!(e !== null && e.name === 'AssertionError' && e.code === 'ERR_ASSERTION' && e.operator === 'match')) return false;
    }
    const dArgs = [123, ['abc'], null];
    for (const v of dArgs) {
      const e = failSync(() => assert.doesNotMatch(v, /abc/));
      if (!(e !== null && e.code === 'ERR_ASSERTION' && e.operator === 'doesNotMatch')) return false;
    }
    const r1 = failSync(() => assert.match('abc', 'abc'));
    const r2 = failSync(() => assert.match('abc', 123));
    const mMismatch = failSync(() => assert.match('abc', /\d/));
    const dMismatch = failSync(() => assert.doesNotMatch('abc123', /\d/));
    return assert.match('abc123', /\d+/) === undefined
      && assert.doesNotMatch('abc', /\d/) === undefined
      && r1 !== null && r1.code === 'ERR_INVALID_ARG_TYPE' && r1 instanceof TypeError
      && r2 !== null && r2.code === 'ERR_INVALID_ARG_TYPE' && r2 instanceof TypeError
      && mMismatch !== null && mMismatch.operator === 'match' && mMismatch.actual === 'abc'
      && dMismatch !== null && dMismatch.operator === 'doesNotMatch' && dMismatch.code === 'ERR_ASSERTION';
  }],

  ['adv_global_regex_lastindex_alternating', () => {
    const re = /abc/g;
    assert.match('abc', re);
    const li1 = re.lastIndex;
    const e2 = failSync(() => assert.match('abc', re));
    const li2 = re.lastIndex;
    assert.match('abc', re);
    const li3 = re.lastIndex;
    const re2 = /abc/g;
    re2.lastIndex = 10;
    const ePreset = failSync(() => assert.match('zzabczzabc', re2));
    const plain = /abc/;
    assert.match('abc', plain);
    assert.match('abc', plain);
    return li1 === 3
      && e2 !== null
      && e2.operator === 'match'
      && li2 === 0
      && li3 === 3
      && ePreset !== null
      && re2.lastIndex === 0
      && plain.lastIndex === 0;
  }],

  ['adv_forgot_await_rejects_child_ab', () => {
    const ra = runChild('forgot_await', [
      "const assert = require('node:assert');",
      '(async () => {',
      "  assert.rejects(Promise.resolve('ok_no_reject'));",
      "  process.stdout.write('SYNC_CONTINUES\\n');",
      "})().then(() => process.stdout.write('ASYNC_IIFE_OK\\n'));",
    ]);
    const rb = runChild('proper_await', [
      "const assert = require('node:assert');",
      '(async () => {',
      "  await assert.rejects(Promise.resolve('ok_no_reject'));",
      "  process.stdout.write('AFTER_AWAIT_SHOULD_NOT_PRINT\\n');",
      '})().then(',
      "  () => process.stdout.write('UNEXPECTED_OK\\n'),",
      "  (err) => process.stdout.write('CAUGHT_ASSERT_CODE=' + err.code + '\\n')",
      ');',
    ]);
    const la = (ra.stdout || '').trim().split(/\r?\n/);
    return ra.status === 1
      && la.length === 2
      && la[0] === 'SYNC_CONTINUES'
      && la[1] === 'ASYNC_IIFE_OK'
      && (ra.stderr || '').includes('ERR_ASSERTION')
      && (ra.stderr || '').includes('Missing expected rejection.')
      && rb.status === 0
      && (rb.stdout || '').trim() === 'CAUGHT_ASSERT_CODE=ERR_ASSERTION'
      && (rb.stderr || '') === '';
  }],
];

const results = [];
const debugLines = [];
try {
  for (const [key, fn] of checks) {
    let ok = false;
    try {
      const v = await fn();
      ok = v === true;
      if (!ok) debugLines.push(key + ': returned non-true');
    } catch (e) {
      ok = false;
      debugLines.push(key + ': ' + (e && e.stack ? e.stack : String(e)));
    }
    results.push([key, ok]);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (results.length !== 10 || !results.every(([, ok]) => ok)) {
  const dir = 'D:/tmp/bf/subagent_0919/debug';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/node_adv_fail.txt', debugLines.join('\n') + '\n', 'utf8');
  process.exit(1);
}

for (const [key] of results) {
  console.log(key + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_obj_matcher_props_deep_not_partial=true
adv_doesnotthrow_sync_ret_and_whitelist_myth=true
adv_doesnotthrow_async_reject_crash_child=true
adv_rejects_returns_promise_undef_and_valid_forms=true
adv_rejects_sync_throw_fn_passthrough=true
adv_rejects_invalid_arg_rejected_promise=true
adv_rejects_failure_shapes_and_matchers=true
adv_match_arg_validation_and_regex=true
adv_global_regex_lastindex_alternating=true
adv_forgot_await_rejects_child_ab=true
```

先拆对象匹配器嵌套规则与 doesNotThrow 的同步边界。`adv_obj_matcher_props_deep_not_partial=true` 在 Error 上挂了字符串属性与嵌套对象属性：只给错误码键、同时给名称与错误码、给消息键都通过，传 `{ name: 'TypeError' }` 对真实 TypeError 也通过；关键发现是嵌套对象属性值按深度全等比较——期望里只写内层部分键会匹配失败，写全所有键才通过，并不递归套用顶层部分深匹配的子集规则。`adv_doesnotthrow_sync_ret_and_whitelist_myth=true` 验证返回值与白名单误解：传返回 `'sync_val'` 的同步函数，断言返回值是 `undefined` 且原返回值被丢弃；同步抛错抛 `code` 为 `ERR_ASSERTION`、`operator` 为 `'doesNotThrow'` 的 AssertionError，消息以 `Got unwanted exception.` 开头。传第二参数 `TypeError` 也不能把抛 TypeError 的函数放行——依然抛 `doesNotThrow` 失败并附带原始消息文本，第二参数只是失败报告里的补充匹配描述而非「允许抛此异常」白名单。`adv_doesnotthrow_async_reject_crash_child=true` 用隔离子进程测 async 拒绝：把立即 throw 的 async 函数传给 `doesNotThrow`，调用立刻返回 `undefined`（子进程 stdout 打印 `RET_IS_UNDEF` 为 true 的），接口根本没等返回的 Promise；随后异步拒绝成为未处理拒绝，Node v26 默认策略下子进程以退出码 1 崩溃，stderr 含 `Error: async_in_doesNotThrow`（stderr 只在内存断言子串绝不打印）。异步场景必须改用 `await assert.doesNotReject`。

接着三组专讲 `rejects` 与 `doesNotReject` 的 Promise 返回与入参契约。`adv_rejects_returns_promise_undef_and_valid_forms=true` 确认两者直接返回 `instanceof Promise` 为真的对象，`await` 成功完成后的值都是 `undefined`——rejects 不会 resolve 成捕获到的 Error 对象，要看错误细节得靠闭包或属性匹配器。合法拒绝来源全部实测通过：Promise 实例、`async` 函数、返回 `Promise.reject` 的普通函数，`doesNotReject` 也接受 async 函数与 Promise；默认导出与 strict 命名空间的方法引用一致。`adv_rejects_sync_throw_fn_passthrough=true` 揭示高频误写：传普通同步函数 `() => { throw ... }`（不返回 Promise 而是直接 throw）时，调用 `assert.rejects` 返回 Promise，但 `await` 它得到的是**以原错误本身拒绝**——拿到的是原始 `TypeError` 或 `Error` 实例、`instanceof assert.AssertionError` 为 False、消息就是原始错误文本，即使传了 `TypeError` 匹配器也一样原样拒绝。只有改写成 `async` 函数后才正常进入拒绝断言匹配；要测同步抛错请用 `throws`。`adv_rejects_invalid_arg_rejected_promise=true` 对 6 种非法首参（字符串、数字、普通对象、`null`、`undefined`、直接传 Error 实例而非 Promise）和 `doesNotReject(123)` 逐一验证：调用处都不同步抛错而是返回 Promise，但 `await` 时全部拒绝且 `instanceof TypeError` 为真、`code` 为 `ERR_INVALID_ARG_TYPE`（不是 AssertionError）。这直接意味着写同步 `try { assert.rejects(123) } catch (e) {}` 而漏 `await` 根本接不住拒绝，未处理拒绝照样崩进程。

第 7 与第 8 个键把失败字段格式和 `match` 双轨参数错误码对齐。`adv_rejects_failure_shapes_and_matchers=true` 覆盖完整匹配矩阵：`/TypeError/` 与 `/async_bad/` 命中 TypeError，原始字符串拒绝值配正则也命中；只锚定裸消息的 `/^async_bad$/` 失败，错误 `code` 为 `ERR_ASSERTION`、`operator` 为 `'rejects'`、`expected` 为原 RegExp、`actual` 为原始 `TypeError` 实例且消息含 `'TypeError: async_bad'`。校验函数返回 `false` 时 `operator` 为 `'rejects'`、`typeof expected` 为 `'function'`、`actual` 是原错误引用、无 `cause`，消息首段是 `Received false` 并附 `Caught error:`；闭包捕获原错误后引用与 `origE` 相等。预期未发生文案精确核对：`rejects` 遇正常 resolve 抛 `operator` 为 `'rejects'` 且 `message` 完整等于 `Missing expected rejection.`；`doesNotReject` 遇意外拒绝 `operator` 为 `'doesNotReject'`、消息以 `Got unwanted rejection.` 开头并含 `'orig_inner_err'`。`adv_match_arg_validation_and_regex=true` 对照两类参数类型错误码：第 1 参传数字、单双元素数组、`null` 或带自定义 `toString` 的对象全部抛 `name` 为 `'AssertionError'`、`code` 为 `'ERR_ASSERTION'`、`operator` 为 `'match'` 的错误（既不把数组当字符串列表也不隐式转字符串），`doesNotMatch` 非字符串第 1 参也是 `ERR_ASSERTION`；而第 2 参传字符串 `'abc'` 或数字 `123` 抛的都是 `TypeError`，错误码为 `ERR_INVALID_ARG_TYPE`。正常通过返回值均为 `undefined`，内容不匹配时 `operator` 分别为 `'match'` 与 `'doesNotMatch'`。

最后两组聚焦正则状态与异步等待的子进程铁证。`adv_global_regex_lastindex_alternating=true` 用纯内存实验复现 `g` 标志陷阱：同一正则对象连续三次 `assert.match` 同一字符串，第 1 次通过且 `lastIndex` 变 3，第 2 次失败（`op` 为 `'match'`）且失败后 `lastIndex` 被正则引擎归零，第 3 次又重新通过——出现一过一败再一过的交替。预先把 `lastIndex` 设到超出字符串长度同样失败，证明它匹配前不重置 `lastIndex`；不带 `g` 的正则 `lastIndex` 恒为 0 多次匹配稳定通过。`adv_forgot_await_rejects_child_ab=true` 给出 A/B 子进程对照：A 在 async IIFE 里漏写 `await` 调用 `rejects` 断言一个正常 resolve 的 Promise，紧接着打印继续标记，IIFE 完成回调又打印完成标记——stdout 精确两行依次为 `SYNC_CONTINUES` 与 `ASYNC_IIFE_OK`，测试函数本体看似顺利结束，但子进程退出码是 1，stderr 含 `ERR_ASSERTION` 与 `Missing expected rejection.` 未处理拒绝。B 加上 `await` 后，`await` 后面的标记行不再打印，断言拒绝沿 Promise 传给 `.then` 的错误回调，stdout 精确为 `CAUGHT_ASSERT_CODE` 为 ERR_ASSERTION 的、退出码为 0 且 stderr 为空字符串。可见忘写 await 最坑的是测试表面通过而进程在别处炸掉，所有 Promise 型断言必须 `await` 或 `return` 并配浮动 Promise 检查。

## 注意事项与适用边界

- `partialDeepStrictEqual` 的数组规则是有序子序列而非集合子集：expected 中重复出现的元素会消耗 `actual` 中不同的多个位置，期望数组含重复值前请先想清楚消费语义。
- `rejects` 传同步 throw 普通函数会原样以原错误拒绝；传非 Promise 非函数值则返回带 `ERR_INVALID_ARG_TYPE` 拒绝的 Promise，两者都必须用 `await` 接住结果。
- 使用 `node:assert` 故意测试断言失败分支要在本层 try/catch 立即捕获并核对 `code` 与 `operator`，不要让 AssertionError 逃逸导致主进程非零退出。
- `assert.match` 第二个参数只接受 RegExp 实例，共享带 `g` 或 `y` 标志的正则对象会因 `lastIndex` 残留产生交替成败；请用无全局标志正则或每次新建实例。

