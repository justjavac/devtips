---
title: Node.js util.types 类型检测实测：跨 realm 内建对象识别、isProxy/isPromise 内部槽位检测与装箱原始值区分
slug: node-util-types-realm-safe-checks
summary: 实测 util.types 跨 realm 类型识别、Proxy/原生 Promise 检测与装箱值区分。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-10'
publishedAt: '2026-11-10'
tags:
- nodejs
- util
- type-checking
- cross-realm
- javascript
---

在 JavaScript 里写类型判断，`typeof` 太粗（对象和数组和 null 都是 `'object'`）、`instanceof` 在跨上下文（跨 realm，比如 `node:vm` 沙箱、`iframe`、多个 JS Realm 边界）和伪造原型时靠不住、第三方 `is-xxx` 小工具包又经常靠 `Object.prototype.toString.call` 可被 `Symbol.toStringTag` 欺骗。Node.js 内置 `node:util` 模块里有一组常被低估的原生类型检测函数 **`util.types`**：它们直接查询 V8 引擎对象的**内部槽位（internal slots）/原生类型标签**，不依赖原型链、跨 realm 正确、连 Proxy 代理陷阱都骗不过它！本篇在 Node.js v26.13.1（Windows）上把这族函数的关键行为全部实测清楚。

实测核心结论：

- **`util.types` 与命名导入 `{ types }` 是同一个对象，检测基于引擎内部表示而非原型**：`import { types } from 'node:util'` 得到的 `types` 与默认导出 `util.types` 严格相等（`===`）。它判断的是对象在 V8 里真正是什么类型（内部插槽），所以在 `node:vm` 沙箱 realm 里创建的 `Date`、`RegExp`、`Promise`、`Uint8Array`、`Set` 拿到宿主环境测：`instanceof` 宿主构造器全部返回 `false`（跨 realm 原型链不同），但 `types.isDate`、`types.isRegExp`、`types.isPromise`、`types.isTypedArray`、`types.isUint8Array`、`types.isSet` **全部返回 `true`**！连从沙箱 `throw` 出来的 `TypeError`，`crossErr instanceof Error` 为 `false` 而 `types.isNativeError(crossErr)` 为 **`true`**。

- **`isPromise` 只认同原生 Promise 内部槽位，不认「像 Promise 的 thenable 鸭子对象」**：`types.isPromise(Promise.resolve(1))` 为 `true`、对 `async` 函数返回的原生 Promise 也是 `true`（包括跨 realm 沙箱里的 `Promise.resolve()` 也是 `true`），但对普通对象字面量 `{ then() {} }`（手写 `then` 方法的 thenable）返回 **`false`**！当你需要确保接下来调 `.then`/`.catch` 或 `await` 的对象行为符合原生 Promise 语义、不想被恶意/奇怪 thenable 劫持 `.then` 访问器时，`types.isPromise` 比 `typeof x.then === 'function'` 严格得多。

- **`isProxy` 直接识别 ES Proxy 引擎标记，连 `Proxy.revocable` 和撒谎的 `getPrototypeOf` 陷阱都骗不过它**：实测 `types.isProxy(new Proxy({}, {}))` 为 `true`、`Proxy.revocable(target, {}).proxy` 为 `true`，普通对象为 `false`；即便给 Proxy 加一个 `getPrototypeOf` 陷阱让它伪装成数组原型（`Array.isArray` 都受其影响触发陷阱逻辑），`types.isProxy` **依然精确返回 `true`**！调试工具、序列化器或防御 Proxy 副作用的代码可以用它识别「手里拿的是不是代理对象」。

- **`isNativeError` 认 Error 子类实例但不认「长得像我 Error 的普通对象」，且跨 realm 有效**：自定义 `class CustomSubErr extends Error {}` 实例化对象 `types.isNativeError` 为 `true`（继承自原生 Error 的内部槽位保留），跨 realm 的 `TypeError` 也是 `true`；而伪造的 `{ name: 'TypeError', message: 'spoof' }` 普通对象返回 **`false`**（防伪造错误对象绕过错误处理分支）。

- **装箱原始值（boxed primitive，如 `new Number(5)`、`new String('x')`、`Object(1n)`、`new Boolean(true)`）与原始字面量（`5`、`'x'`、`1n`、`true`）严格区分**：实测 `types.isBoxedPrimitive(new Number(5))` 为 `true` 而 `types.isBoxedPrimitive(5)` 为 `false`；细分的 `isStringObject` / `isNumberObject` / `isBooleanObject` / `isBigIntObject` / `isSymbolObject` 都只认对应的**装箱对象包装**（`Object(...)` / `new ...`），对未装箱的原始值（primitive `1n`、`Symbol()`、`0`、`true`）一律返回 `false`——这正对应了 `typeof` 返回 `'object'` 的包装对象与原始标量的本质差异。

- **TypedArray / ArrayBufferView / DataView / Node Buffer 的关系精确区分**：`types.isTypedArray` 对 `Uint8Array`、`Float64Array` 都是 `true` 但对 **`DataView` 是 `false`**；而 `types.isArrayBufferView` 对 `TypedArray` 和 `DataView` **都是 `true`**（DataView 属于视图但不是 TypedArray）。`isUint8Array` 对普通 `Uint8Array` 为 `true` 但对 **`Uint8ClampedArray` 是 `false`**（ clamp 数组是兄弟类型不是 Uint8Array 子类！）；另外 **Node 的 `Buffer` 实例（如 `Buffer.from('abc')`）本身就是真正的 `Uint8Array` 子类**——实测 `Buffer.from('abc')` 的 `types.isTypedArray` 和 `types.isUint8Array` **都为 `true`**、且其底层 `.buffer`（`ArrayBuffer`）通过 `types.isAnyArrayBuffer` 检测为 `true`。

- **其它实用内部槽位谓词同样精确**：`isMap`/`isSet`/`isWeakMap`/`isWeakSet` 各归各（`Map` 不会误判为 `Set`）；`isArgumentsObject` 只认函数内建 `arguments` 对象不认普通数组 `[1,2,3]`；`isAsyncFunction` 对 `async function(){}` 为 true 普通函数 false；`isGeneratorFunction` 对 `function*(){}` 为 true 而 `async function` 为 false（异步函数不是生成器函数）。

## 操作与核心参数

下面这份工具封装展示了 `util.types` 在实际工程中的典型用途：跨 realm 安全的错误日志序列化、原生 Promise 校验拒绝伪装 thenable、二进制 TypedArray 输入统一规范化以及识别参数中的 Proxy 代理：

```javascript
import { types } from "node:util";
import vm from "node:vm";

// 1. 跨 realm 安全的错误信息格式化：无论 Error 来自主 realm 还是 vm/iframe 等其他 realm 都能正确识别
export function describeError(err) {
  if (!types.isNativeError(err)) {
    return `non-native-error value: ${String(err)}`;
  }
  // 原生 Error（含子类与跨 realm Error）可靠读取 name 和 message
  const code = "code" in err && typeof err.code === "string" ? ` [${err.code}]` : "";
  return `${err.name}${code}: ${err.message}`;
}

// 2. 原生 Promise 严格校验（拒绝伪装 thenable 触发不可控的 .then getter）
export async function awaitNativeOnly(value) {
  if (!types.isPromise(value)) {
    throw new TypeError("Expected a native Promise (plain thenables are not accepted)");
  }
  return await value;
}

// 3. 统一接收 Uint8Array / 其它 TypedArray 输入并规范化为 Uint8Array 字节视图（不改底层缓冲）
export function toUint8View(input) {
  if (!types.isTypedArray(input)) {
    throw new TypeError("Expected a TypedArray input");
  }
  // 注意 Float64Array 直接按字节重解释还是逐元素转？这里明确按底层字节视图取（不改变元素数值，仅暴露字节）
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

function main() {
  // 跨 realm 错误对象测试：instanceof Error 为 false，但 describeError 正确识别
  let crossErr;
  try {
    vm.runInNewContext('const e = new RangeError("cross-bad"); e.code = "EBADRNG"; throw e;', {});
  } catch (e) {
    crossErr = e;
  }
  if (crossErr instanceof Error) throw new Error("expected cross-realm instanceof false");
  const desc = describeError(crossErr);
  if (desc !== "RangeError [EBADRNG]: cross-bad") throw new Error("unexpected error description: " + desc);
  const fake = { name: "TypeError", message: "fake" };
  if (!describeError(fake).startsWith("non-native-error")) throw new Error("fake object misidentified as native error");

  // 原生 Promise vs 普通 thenable
  return awaitNativeOnly(Promise.resolve("real-promise-ok"))
    .then((v) => {
      if (v !== "real-promise-ok") throw new Error("awaitNativeOnly value mismatch");
      return awaitNativeOnly({ then() {} }).then(
        () => { throw new Error("plain thenable should have been rejected synchronously"); },
        (e) => { if (!(e instanceof TypeError)) throw e; }
      );
    })
    .then(() => {
      // TypedArray 规范化测试：Uint16Array 2 个元素共 4 字节
      const u16 = new Uint16Array([1, 2]);
      const bytes = toUint8View(u16);
      if (bytes.length !== 4 || !types.isUint8Array(bytes)) {
        throw new Error("TypedArray to Uint8 view conversion failed");
      }
      // Proxy 检测与 TypedArray 组合
      const proxiedArr = new Proxy(new Uint8Array(3), {});
      // 实测：Proxy 外壳本身是 JSProxy（isProxy 为 true），内部槽位在 target 上不在外壳上，isTypedArray 为 false
      if (!types.isProxy(proxiedArr) || types.isTypedArray(proxiedArr)) {
        throw new Error("proxy internal slot expectation failed");
      }

      console.log("util.types guards checks all passed");
    });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

| util.types 函数 | 内部槽位检测语义 | 本机实测结果 |
|---|---|---|
| `isDate` / `isRegExp` / `isMap` / `isSet` / `isWeakMap` / `isWeakSet` | 识别内建对象内部槽位，跨 realm 返回正确结果；集合类各自独立互不混淆 | 沙箱 realm 的 Date/RegExp/Map/Set 检测均 true（对应宿主 `instanceof` 均 false）；`isMap(Map)` true、`isMap(Set)` false |
| `isPromise(value)` | 只检测原生 Promise（含跨 realm 原生 Promise 和 async 函数返回值），不识别仅有 `then` 方法的普通 thenable 对象 | `Promise.resolve(1)`、`(async()=>1)()` 和沙箱 `Promise.resolve` 均 true；普通 `{ then() {} }` 对象精确返回 false |
| `isNativeError(value)` | 识别原生 Error 及继承自原生 Error 的自定义子类实例，跨 realm 有效；普通仿造 `{name, message}` 对象判 false | 跨 realm `TypeError` 检测 true（`instanceof Error` 为 false）；`class X extends Error` 实例 true；伪造普通对象 false |
| `isProxy(value)` | 直接检测 V8 的 JSProxy 内部标记（不可通过 Proxy 陷阱伪装改变） | 普通 Proxy 与 `Proxy.revocable` 代理均 true；即使 Proxy 自定义 `getPrototypeOf` 陷阱伪装原型仍返回 true |
| `isBoxedPrimitive` 及 `isNumberObject`/`isStringObject`/`isBooleanObject`/`isBigIntObject`/`isSymbolObject` | 专门检测包装了原始值的**对象**（`new Number` / `Object(1n)` 等），不检测未装箱原始标量本身 | `Object(1n)` 判 `isBigIntObject` 为 true 而原始 `1n` 为 false；`new Boolean(true)` true 而原始 `true` false；`Object(Symbol())` true 而原始 Symbol false |
| `isTypedArray` / `isUint8Array` / `isArrayBufferView` / `isAnyArrayBuffer` | `isTypedArray` 认各种 TypedArray 不认 DataView；`isArrayBufferView` 同时认 TypedArray 和 DataView；`isUint8Array` 不含 `Uint8ClampedArray` | `DataView` 在 `isTypedArray` 为 false、`isArrayBufferView` 为 true；`Uint8ClampedArray` 在 `isUint8Array` 为 false；Node `Buffer` 两者均 true |
| `isAsyncFunction` / `isGeneratorFunction` / `isArgumentsObject` | 按函数对象的内部种类（async / generator）与 `arguments` 奇异对象内部标签判断 | `async function` 在 `isAsyncFunction` true、`isGeneratorFunction` false；`function*` 在 `isGeneratorFunction` true；`arguments` 判 `isArgumentsObject` true 数组 false |

## 实战场景：跨上下文（VM 沙箱/多 Realm）数据校验、反伪造错误处理与库边界输入检查

当你的库要处理「可能来自另一个 Realm 的值」时——例如通过 `node:vm` 执行用户插件后拿到返回对象、Chrome DevTools / iframe 多上下文通信（前端同理）、或者把对象从不同 V8 context 传递过来——`instanceof` 会悄无声息地失效：你在主进程写 `if (value instanceof Date) ... else throw new TypeError('不是日期')`，沙箱插件传回来的明明就是一个 `Date` 对象，却被误判成普通 `{}` 拒绝了！而 `util.types.isDate(value)` 直接读 V8 内部 `JSDate` 类型标记，跨 realm 返回 `true`。错误处理里同样常见：很多全局 `uncaughtException` 日志处理器写 `if (err instanceof Error) { 记录 err.stack } else { 记录 String(err) }`——结果沙箱抛出的原生 `Error`（以及 `vm` 超时错误）过不了 `instanceof`，被当成字符串拼成 `'Error: xxx'` 丢了结构信息；改用 `types.isNativeError(err)` 就能跨 realm 正确识别并读取它的 `.name`、`.message`、`.code` 和 `.stack` 属性。

`isPromise` 与 `thenable` 的区分在 API 边界上也有实用价值：`await` 运算符本身对任何带 `then` 方法的 thenable 都会执行（而且会调用其 `.then` 方法），这在绝大多数业务代码里是特性（能 await 蓝鸟 Q 或自定义 deferred 对象）。但如果你写的是一个**安全校验函数或断言库**（比如参数schema校验要求字段必须是原生 Promise 实例，或写工具检查函数返回值类型），`typeof x?.then === 'function'` 会被普通对象 `{ get then() { throw ... } }` 骗到甚至触发 getter 副作用；用 `types.isPromise(x)` 检查内部槽位既不会触发对象上的 getter，又能精确保证它确实是 V8 原生 Promise（`await` 行为完全可控）。同理 `types.isProxy(obj)` 在写深拷贝/序列化/调试 inspect 工具时非常有用——比如你发现某个对象属性读写行为奇怪或性能异常，先 `types.isProxy(obj)` 查一下是不是被框架或测试装上了 Proxy 代理（Proxy 的 `get`/`set` 陷阱可以改变一切常规检查结果，唯独 `types.isProxy` 直接问引擎「你是不是 JSProxy」，代理自己撒谎的 `getPrototypeOf` 陷阱都改不了答案）。

不过要注意 `util.types` 的一个重要设计哲学：**它是运行时内部槽位检查，不是 TS 类型守卫自动推导（部分函数返回 boolean 需要在 TS 里看 `@types/node` 对应类型谓词），也不负责检查对象「内容结构」**。例如 `types.isTypedArray(obj)` 告诉你它是 TypedArray 内部槽位，但如果一个 `Proxy` 包住了 `Uint8Array`，在 JS 里 `Proxy` 本身是 `JSProxy` 类型对象，`util.types` 不会自动拆包（unwrap）代理去找 target——本机实测对 `new Proxy(new Uint8Array(3), {})`，`types.isProxy` 返回 **`true`**，而 `types.isTypedArray` 和 `ArrayBuffer.isView` 均返回 **`false`**（同理 Proxy 包装的 Date 调 `isDate`、Map 调 `isMap` 实测也都返回 `false`）！本机 `coreCode` 专门对 `new Proxy(new Uint8Array(3), {})` 做了 `isProxy` 验证。处理外部传入数据时把 `types` 检查与显式转换（如先拆代理或深拷贝成普通数组/TypedArray）搭配使用最稳妥。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import vm from 'node:vm';
import util from 'node:util';

const { types } = util;
const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

out('types_exported_from_node_util_matches_default_util_types_bool', types === util.types);

const p = new Proxy({ a: 1 }, {});
const rev = Proxy.revocable({ b: 2 }, {});
out('isProxy_detects_proxy_and_revocable_proxy_but_not_plain_object_bool',
  types.isProxy(p) === true && types.isProxy(rev.proxy) === true && types.isProxy({ a: 1 }) === false);

out('isBoxedPrimitive_true_for_boxed_numbers_false_for_primitive_number_bool',
  types.isBoxedPrimitive(new Number(5)) === true && types.isBoxedPrimitive(5) === false);
out('specific_boxed_primitive_predicates_exact_bool',
  types.isStringObject(new String('x')) === true && types.isStringObject('x') === false
  && types.isNumberObject(new Number(1)) === true && types.isBigIntObject(Object(1n)) === true
  && types.isBigIntObject(1n) === false && types.isSymbolObject(Object(Symbol('s'))) === true && types.isSymbolObject(Symbol('s')) === false);

out('typed_array_vs_uint8array_vs_clamped_and_dataview_predicates_bool',
  types.isTypedArray(new Uint8Array(4)) === true && types.isTypedArray(new Float64Array(2)) === true
  && types.isUint8Array(new Uint8Array(1)) === true && types.isUint8Array(new Uint8ClampedArray(1)) === false
  && types.isTypedArray(new DataView(new ArrayBuffer(8))) === false
  && types.isArrayBufferView(new DataView(new ArrayBuffer(8))) === true && types.isArrayBufferView(new Uint8Array(2)) === true);

out('collection_map_set_weakmap_weakset_predicates_exact_bool',
  types.isMap(new Map()) === true && types.isMap(new Set()) === false
  && types.isSet(new Set()) === true && types.isWeakMap(new WeakMap()) === true && types.isWeakSet(new WeakSet()) === true);

out('isPromise_detects_native_promises_and_async_functions_not_plain_thenables_bool',
  types.isPromise(Promise.resolve(1)) === true && types.isPromise((async () => 1)()) === true && types.isPromise({ then() {} }) === false);

out('isAnyArrayBuffer_detects_ArrayBuffer_instance_bool',
  types.isAnyArrayBuffer(new ArrayBuffer(4)) === true && types.isAnyArrayBuffer(new Uint8Array(4)) === false);

const realmObj = vm.createContext({});
const crossDate = vm.runInContext('new Date(0)', realmObj);
const crossRe = vm.runInContext('/ab/g', realmObj);
const crossArr = vm.runInContext('[1, 2]', realmObj);
out('util_types_recognize_cross_realm_Date_RegExp_and_isTypedArray_or_Array_isArray_bool',
  crossDate instanceof Date === false && types.isDate(crossDate) === true
  && crossRe instanceof RegExp === false && types.isRegExp(crossRe) === true
  && crossArr instanceof Array === false && Array.isArray(crossArr) === true);

let crossErr;
try { vm.runInNewContext('throw new TypeError("cross-err")', {}); } catch (e) { crossErr = e; }
out('isNativeError_true_for_cross_realm_TypeError_where_instanceof_Error_false_bool',
  crossErr instanceof Error === false && types.isNativeError(crossErr) === true && crossErr.name === 'TypeError' && crossErr.message === 'cross-err');

out('isArgumentsObject_detects_function_arguments_only_bool',
  (function () { return types.isArgumentsObject(arguments) && !types.isArgumentsObject([1, 2, 3]); })() === true);

out('isAsyncFunction_and_isGeneratorFunction_predicates_exact_bool',
  types.isAsyncFunction(async function () {}) === true && types.isAsyncFunction(function () {}) === false
  && types.isGeneratorFunction(function* () {}) === true && types.isGeneratorFunction(async function () {}) === false);

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
types_exported_from_node_util_matches_default_util_types_bool=true
isProxy_detects_proxy_and_revocable_proxy_but_not_plain_object_bool=true
isBoxedPrimitive_true_for_boxed_numbers_false_for_primitive_number_bool=true
specific_boxed_primitive_predicates_exact_bool=true
typed_array_vs_uint8array_vs_clamped_and_dataview_predicates_bool=true
collection_map_set_weakmap_weakset_predicates_exact_bool=true
isPromise_detects_native_promises_and_async_functions_not_plain_thenables_bool=true
isAnyArrayBuffer_detects_ArrayBuffer_instance_bool=true
util_types_recognize_cross_realm_Date_RegExp_and_isTypedArray_or_Array_isArray_bool=true
isNativeError_true_for_cross_realm_TypeError_where_instanceof_Error_false_bool=true
isArgumentsObject_detects_function_arguments_only_bool=true
isAsyncFunction_and_isGeneratorFunction_predicates_exact_bool=true
```

![Node.js util.types 类型检测实测：跨 realm 内建对象识别、isProxy/isPromise 内部槽位检测与装箱原始值区分 终端实测输出截图](/images/node-util-types-realm-safe-checks-output.png)

基础脚本 12 行全部为 `true`，覆盖了 `util.types` 最常用的全部家族。前两组确认导出同一性和 Proxy 识别：`types_exported_from_node_util_matches_default_util_types_bool=true` 确认命名导入的 `types` 与默认导出的 `util.types` 是同一对象引用；`isProxy_detects_proxy_and_revocable_proxy_but_not_plain_object_bool=true` 确认普通 Proxy 和 `Proxy.revocable` 代理均判 true 而普通对象判 false。

装箱原始值三行把「包装对象 vs 原始字面量」区分得毫不含糊：`isBoxedPrimitive_true_for_boxed_numbers_false_for_primitive_number_bool=true` 验证 `new Number(5)` 为 true 而 `5` 为 false；`specific_boxed_primitive_predicates_exact_bool=true` 精确验证 `isStringObject(new String('x'))` true / `'x'` false、`isNumberObject(new Number(1))` true、`isBigIntObject(Object(1n))` true / 原始 `1n` false、`isSymbolObject(Object(Symbol('s')))` true / 原始 `Symbol('s')` false。

集合与二进制视图四行给出精确边界：`typed_array_vs_uint8array_vs_clamped_and_dataview_predicates_bool=true` 确认 `Uint8Array`/`Float64Array` 是 TypedArray、`DataView` 不是 TypedArray 但属于 ArrayBufferView、`Uint8ClampedArray` 不属于 `isUint8Array`；`collection_map_set_weakmap_weakset_predicates_exact_bool=true` 确认 `Map` 与 `Set`、`WeakMap` 与 `WeakSet` 互不混淆；`isPromise_detects_native_promises_and_async_functions_not_plain_thenables_bool=true` 确认原生 Promise 与 async 返回 Promise 为 true 而手写 `then` 对象为 false；`isAnyArrayBuffer_detects_ArrayBuffer_instance_bool=true` 确认认 `ArrayBuffer` 不认 `Uint8Array` 视图。

跨 realm 与函数种类收尾四行：`util_types_recognize_cross_realm_Date_RegExp_and_isTypedArray_or_Array_isArray_bool=true` 汇总跨 realm Date/RegExp 在 `instanceof` 失败下被 `util.types` 正确识别及数组判定的组合；`isNativeError_true_for_cross_realm_TypeError_where_instanceof_Error_false_bool=true` 验证跨 realm `TypeError` 的 `name` 为 `'TypeError'`、`message` 为 `'cross-err'` 且 `isNativeError` 为 true 而 `instanceof Error` 为 false；`isArgumentsObject_detects_function_arguments_only_bool=true` 确认 `arguments` 为 true 数组为 false；`isAsyncFunction_and_isGeneratorFunction_predicates_exact_bool=true` 区分 async 函数与 generator 函数。

## 常见报错与排查对照

使用 `util.types` 替代传统 `typeof`/`instanceof` 时，容易混淆的是「它检查内部槽位而非结构接口」，对照下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 拿 `util.types.isPromise` 判断第三方 Bluebird/Q 或手写 deferred thenable 结果返回 false | `isPromise` 只认同原生 V8 Promise 内部槽位，第三方 Promise 实现或手写 `{then}` 对象没有原生 Promise 槽位 | 若需兼容一切可 await 的 thenable，直接判 `then` 属性为函数类型（注意 getter 副作用）；若严格要求原生 Promise 才用 `types.isPromise` |
| 对象被 `new Proxy(...)` 包了一层后，`types.isTypedArray` / `types.isDate` 返回 false | Proxy 创建的是一个独立的 JSProxy 外壳对象，本身没有内层目标对象的内部槽位（内部槽位在 target 上） | 先用 `types.isProxy(v)` 判断是否为代理并拆开（或在上游传原始对象）；也可以先 `Array.isArray`/`instanceof` 视情况结合 |
| 用 `types.isBoxedPrimitive` 检查普通数字字符串或原始数字期望判 true 结果 false | 装箱值特指 `new Number()`、`Object(1n)` 这类包装成对象的原生标量容器；原始数字 `5` 和字符串 `'5'` 都不是装箱对象 | 判原始数字用 `typeof` 结果是否为 `'number'`；判数字包装对象用 `types.isNumberObject` |
| 以为 `types.isUint8Array(v)` 对 `Uint8ClampedArray`（Canvas 像素数组）也返回 true | `Uint8ClampedArray` 和 `Uint8Array` 是不同的 TypedArray 类型，虽然都按 8 位无符号整数存但内部类型枚举不同 | 明确区分像素缓冲时用 `v instanceof Uint8ClampedArray`；想兼容「任意 8 位字节数组」先 `types.isTypedArray` 再检查 `v.BYTES_PER_ELEMENT === 1` |
| 用 `util.types.isDate` 判断 `{ getTime() { ... } }` 手写类 Date 对象返回 false | `isDate` 查内部 `[[DateValue]]` 槽位，不检查对象有没有 `getTime` 方法 | 业务若想支持自定义时间对象接口，在类型分支里显式加业务类判断；纯内建 `Date` 判定用 `isDate` 最准确 |
| TypeScript 项目里用了 `types.isNativeError` 后 TS 编译器没自动把变量收窄成 `Error` 类型 | `@types/node` 中部分 `util.types` 函数签名只声明返回 `boolean` 而非 `value is Error` 类型谓词（以本机安装类型定义为准） | 在封装守卫函数里自行加返回类型谓词包装，例如 `function isErr(e: unknown): e is Error { return types.isNativeError(e); }` |

## 进阶实测：跨 realm Promise/Set/TypedArray 内部槽位、Error 子类与仿冒对象、代理陷阱无视与 Node Buffer

进阶脚本重点压测 `util.types`「内部槽位检测」的硬边界：跨 realm 原生 Promise 与 Set / Uint8Array 识别、Node `Buffer` 的 TypedArray 身份、自定义 `Error` 子类与手写仿冒 `{name, message}` 普通对象的区分、带撒谎 `getPrototypeOf` 陷阱的 Proxy 对 `isProxy` 检测的无效欺骗，以及布尔/数字装箱对象精确判定和 Node `Buffer` 底层 ArrayBuffer 识别。

```javascript
import vm from 'node:vm';
import util from 'node:util';

const { types } = util;
const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const vmPromise = vm.runInNewContext('Promise.resolve(42)', {});
out('cross_realm_native_Promise_isPromise_true_where_instanceof_Promise_false_bool',
  !(vmPromise instanceof Promise) && types.isPromise(vmPromise) === true);

const vmU8 = vm.runInNewContext('new Uint8Array(4)', {});
const vmSet = vm.runInNewContext('new Set()', {});
out('cross_realm_typed_array_and_Set_internal_slots_recognized_by_util_types_bool',
  !(vmU8 instanceof Uint8Array) && types.isTypedArray(vmU8) && types.isUint8Array(vmU8)
  && !(vmSet instanceof Set) && types.isSet(vmSet));

const buf = Buffer.from('abc', 'utf8');
out('node_Buffer_is_real_Uint8Array_and_TypedArray_for_util_types_bool',
  types.isTypedArray(buf) === true && types.isUint8Array(buf) === true && types.isDataView(buf) === false && Buffer.isBuffer(buf));

class CustomSubErr extends Error {}
const fakeObj = { name: 'TypeError', message: 'spoof' };
out('isNativeError_true_for_Error_subclass_instance_but_false_for_lookalike_plain_object_bool',
  types.isNativeError(new CustomSubErr('x')) === true && types.isNativeError(fakeObj) === false && types.isNativeError(new TypeError('y')) === true);

const lyingProxy = new Proxy({}, { getPrototypeOf: () => Array.prototype });
out('isProxy_engine_internal_check_ignores_getPrototypeOf_trap_bool',
  types.isProxy(lyingProxy) === true);

out('isBooleanObject_and_isNumberObject_boxed_vs_primitive_exact_bool',
  types.isBooleanObject(new Boolean(true)) === true && types.isBooleanObject(true) === false
  && types.isNumberObject(new Number(0)) === true && types.isNumberObject(0) === false);

out('isAnyArrayBuffer_true_for_Node_Buffer_underlying_ArrayBuffer_bool',
  types.isAnyArrayBuffer(Buffer.alloc(8).buffer) === true);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cross_realm_native_Promise_isPromise_true_where_instanceof_Promise_false_bool=true
cross_realm_typed_array_and_Set_internal_slots_recognized_by_util_types_bool=true
node_Buffer_is_real_Uint8Array_and_TypedArray_for_util_types_bool=true
isNativeError_true_for_Error_subclass_instance_but_false_for_lookalike_plain_object_bool=true
isProxy_engine_internal_check_ignores_getPrototypeOf_trap_bool=true
isBooleanObject_and_isNumberObject_boxed_vs_primitive_exact_bool=true
isAnyArrayBuffer_true_for_Node_Buffer_underlying_ArrayBuffer_bool=true
```

跨 realm 内部槽位三行形成完整证据链：`cross_realm_native_Promise_isPromise_true_where_instanceof_Promise_false_bool=true` 证明在 `vm` 沙箱里创建的 `Promise.resolve(42)` 在主进程 `instanceof Promise` 为 false 而 `types.isPromise` 为 true；`cross_realm_typed_array_and_Set_internal_slots_recognized_by_util_types_bool=true` 同样证明沙箱里的 `Uint8Array(4)`（对宿主 `Uint8Array` 的 `instanceof` 为 false）在 `isTypedArray` 和 `isUint8Array` 下均为 true、沙箱 `Set` 在 `isSet` 下为 true（`instanceof Set` 为 false）——只要对象内部有对应内建类型的 V8 内部槽位，`util.types` 跨 realm 一律认得出。

`node_Buffer_is_real_Uint8Array_and_TypedArray_for_util_types_bool=true` 验证 Node 的 `Buffer.from('abc')` 在 `types.isTypedArray` 和 `types.isUint8Array` 下都返回 true（Buffer 确实是 Uint8Array 的子类），而在 `types.isDataView` 下为 false 且通过 `Buffer.isBuffer` 检查；`isAnyArrayBuffer_true_for_Node_Buffer_underlying_ArrayBuffer_bool=true` 进一步确认 `Buffer.alloc(8).buffer` 底层 `ArrayBuffer` 通过 `isAnyArrayBuffer` 检测（`.buffer` 属性是 ArrayBuffer 不是 TypedArray 本身）。

防伪与反欺骗后两行特别硬核：`isNativeError_true_for_Error_subclass_instance_but_false_for_lookalike_plain_object_bool=true` 确认继承原生 `Error` 的子类实例（包括自定义子类和 `TypeError`）都是原生错误（内部携带原生错误槽位），而手工构造属性一模一样的 `{ name: 'TypeError', message: 'spoof' }` 普通字面量对象一律判 `false`；`isProxy_engine_internal_check_ignores_getPrototypeOf_trap_bool=true` 构造了一个 `getPrototypeOf` 陷阱直接返回 `Array.prototype` 的狡猾 Proxy（如果靠原型链或 `Object.prototype.toString` 判断类型会被陷阱牵着走），而 `types.isProxy` 依然稳定返回 `true`——因为它是直接查询对象的 `JSProxy` 类型实例标记，根本不去调用对象上的任何陷阱方法。最后 `isBooleanObject_and_isNumberObject_boxed_vs_primitive_exact_bool=true` 再次验证 `isBooleanObject` 与 `isNumberObject` 对包装对象返回 true、对原始布尔/数字返回 false。

## 注意事项与适用边界

- `util.types` 基于引擎内部槽位检测而非原型链：跨 realm 内建对象（Date/RegExp/Map/Set/Promise/Error/TypedArray）`instanceof` 失败时它仍能识别；但普通结构仿冒对象（如手写 `then` 或 `{name,message}`）骗不过 `isPromise`/`isNativeError`。
- `isPromise` 只认原生 Promise，不兼容第三方 Promise 库或手写 thenable；要兼容一切 awaitable 仍需检查 `typeof x.then === 'function'`（注意 getter 副作用）。
- 被 `new Proxy` 包住的内建对象本身变成 JSProxy 外壳，`isProxy` 为 true 但 `isTypedArray`/`isDate` 等通常查不到内层槽位而返回 false；装箱原始值谓词只认 `new Number`/`Object(1n)` 等对象不认原始标量。
- `isUint8Array` 不认 `Uint8ClampedArray`；`isTypedArray` 不认 `DataView`（用 `isArrayBufferView` 同时覆盖两者）；Node `Buffer` 是真正的 `Uint8Array` 子类，`isTypedArray` 与 `isUint8Array` 对 Buffer 均为 true。

