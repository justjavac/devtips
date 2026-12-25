---
title: Node.js vm 模块实测：上下文全局隔离、跨 realm instanceof 失效、ERR_SCRIPT_EXECUTION_TIMEOUT
  与 VM 非安全边界
slug: node-vm-context-realm-isolation
summary: 实测 node:vm 上下文隔离、跨 realm 类型误判、执行超时错误码与沙箱边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-11'
publishedAt: '2026-11-11'
tags:
- nodejs
- vm
- sandbox
- javascript
- cross-realm
---

Node.js 内置 `node:vm` 模块可以在当前进程里编译执行 JavaScript 代码，并指定代码运行时的「全局上下文」（context / sandbox）：插件表达式求值、规则引擎、模板表达式或代码预览沙盒经常会用到它。但围绕 `vm` 有两大误解：一是以为「沙箱里 `instanceof` 和主环境通用」（结果从沙箱里返回的普通对象 `{}` 在主环境 `instanceof Object` 居然是 `false`）；二是以为「沙箱里没有 `process`/`require`，超时参数一设就是绝对安全的安全沙箱」。本篇在 Node.js v26.13.1（Windows）上把隔离语义、跨 realm（跨 V8  Realm/上下文域）行为、超时和错误边界全部实测清楚。

实测核心结论（全部本机精确断言）：

- **沙箱全局变量写回传入的 `sandbox` 对象，不污染外层 `globalThis`；沙箱默认没有 `process` 和 `require`**：给 `vm.runInNewContext('var foo = 42; this.created = "yes";', sb)` 传入空对象 `sb` 后，`sb.foo` 精确为 `42`、`sb.created` 为 `'yes'`，而外层宿主全局 `('foo' in globalThis)` 保持 **`false`**（完全没泄漏到主进程全局）；在沙箱内部检测 `[typeof process, typeof require]` 返回两个精确字符串 `'undefined'`——`vm` 创建的干净 V8 上下文只带 ECMAScript 标准内建对象（`Object`、`Array`、`Math`、`JSON`、`Promise` 等），不自动注入 Node 的 `process` 或 CommonJS `require`。

- **跨 realm `instanceof` 几乎全线失效——这是最经典的大坑**：V8 每创建一个 Context 就会新建一套独立的内建构造函数（该 Context 自己的 `Object`、`Array`、`Date`、`RegExp`、`Map`、`Error`）。从沙箱里返回一个普通对象字面量，它的原型指向的是**沙箱 realm 的 `Object.prototype`**，因此在主环境执行：`crossObj instanceof Object` 为 **`false`**，`crossObj.constructor === Object` 也是 **`false`**；返回 `[1,2,3]` 数组，`crossArr instanceof Array` 为 **`false`**（但 `Array.isArray(crossArr)` 是 **`true`**，因为 `Array.isArray` 按内部槽位判定不受 realm 限制）；`Date`、`RegExp`、`Map` 实例在主环境 `instanceof` 全为 `false`！

- **连 `vm` 超时错误和沙箱里 `throw new Error` 的错误对象在主环境 `instanceof Error` 都是 `false`！** 本机实测：给 `vm.runInNewContext('while (true) {}', {}, { timeout: 50 })` 设 50ms 超时能准确终止死循环并抛错，`e.code` 精确为 `'ERR_SCRIPT_EXECUTION_TIMEOUT'`，`e.constructor.name` 是 `'Error'`，但 **`e instanceof Error` 为 `false`**！沙箱里 `throw new Error('inner-boom')` 抛出的错误对象同样 `instanceof Error` 为 `false`，但它的 `.message` 精确为 `'inner-boom'`，用 `util.types.isNativeError(e)` 检测则返回 **`true`**。所以接 `vm` 跑出来的异常时写 `catch (e) { if (e instanceof Error) ... }` 会漏判——应读 `e.code`、`e.message` 或用 `util.types.isNativeError(e)`。

- **宿主引用对象传入沙箱会被共享修改（隔离的是全局绑定，不是深拷贝对象图）**：如果把宿主的一个嵌套对象 `{ count: 1 }` 挂到 `sandbox.shared` 上传进去，沙箱代码里执行 `shared.count = 99` 后，**宿主的 `hostObj.count` 也变成了 `99`**——对象引用直接跨上下文共享（注意 V8 对象跨 Context 共享在语义上能跑，但原型仍来自各自 realm）；而在沙箱里赋值新全局变量 `sandboxOnly = 'inner'` 只出现在 `sb.sandboxOnly` 上，不会加到宿主 `globalThis` 上。因此传入沙箱的数据若不想被改，先做 `structuredClone` 或深拷贝！

- **其他实用行为**：`vm.runInNewContext` 传入的原始 `sandbox` 对象会被「上下文化（contextify）」，之后用 `vm.isContext(sb)` 检查它返回 **`true`**（对普通 `{}` 返回 `false`）；`vm.createContext` + `vm.runInContext` 在多次执行之间**保留状态**（先执行 `n = n + 10` 再查 `n` 得 `11`，且沙箱对象 `ctx.n` 同步为 `11`）；`new vm.Script(code)` 预编译脚本可以在不同 context 重复运行（同一份 `'x * 2'` 传 `x:21` 得 `42`、传 `x:5` 得 `10`），还能通过 `cachedData` 复用编译缓存；语法错误由 `SyntaxError` 构造器抛出；沙箱 `throw` 原始字符串（如 `'plain-string'`）时原样抛出原始字符串不包装；`contextCodeGeneration: { strings: false }` 能禁止沙箱内 `eval` 编译字符串代码；死循环超时抛错被外层 catch 后沙箱本身仍可继续使用（再跑 `'2 + 3'` 精确返回 `5`）。

## 操作与核心参数

下面这份安全的表达式求值封装演示了：输入输出经序列化深拷贝隔离（避免共享引用篡改）、预编译 `vm.Script` 缓存复用、严格超时限制，以及用 `util.types.isNativeError` 和 `code` 属性处理跨 realm 异常：

```javascript
import vm from "node:vm";
import { types } from "node:util";

export function createExpressionEvaluator(expressionSource, options = {}) {
  // 1. 启动时先编译一次 vm.Script：语法错误直接在此处抛出（不等到每次求值）
  //    拒绝多语句副作用，要求表达式本身作为完成值返回
  const script = new vm.Script(`"use strict"; (${expressionSource})`, {
    filename: "user-expression.js",
    displayErrors: true,
  });

  // 注意：vm 只是 V8 上下文隔离器，Node 官方明确说明它不是安全沙箱（存在原型链逃逸到宿主 Function 的已知技巧）。
  // 因此只用于执行你信任来源的表达式，或者配合外部进程隔离（worker_threads 单独进程 / child_process）运行不可信代码。
  const timeoutMs = options.timeoutMs ?? 50;

  return function evaluate(inputBindings = {}) {
    // 2. 每次求值用 structuredClone 深拷贝输入绑定（若含函数/不可克隆对象请提前过滤），杜绝沙箱修改宿主原对象
    const cleanBindings = structuredClone(inputBindings);
    const sandbox = Object.assign(Object.create(null), cleanBindings);

    try {
      return script.runInNewContext(sandbox, {
        timeout: timeoutMs,
        breakOnSigint: true,
        contextCodeGeneration: { strings: false, wasm: false }, // 禁掉 eval / new Function 动态字符串编译
      });
    } catch (err) {
      // 3. 跨 realm 错误不能靠 err instanceof Error：改用 code 属性与 util.types.isNativeError
      const code = err && typeof err === "object" ? err.code : undefined;
      const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
      if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        throw new Error(`expression timed out after ${timeoutMs}ms`);
      }
      const isNative = types.isNativeError(err);
      throw new Error(`expression failed (isNativeError=${isNative}): ${msg}`);
    }
  };
}

function main() {
  const evaluate = createExpressionEvaluator("price * qty + (discount || 0)");
  const input = { price: 10, qty: 3, discount: -2 };
  const r1 = evaluate(input);
  if (r1 !== 28) throw new Error("unexpected expression result: " + r1);
  if (input.discount !== -2) throw new Error("host input mutated!");

  // 验证数组跨 realm 返回后 Array.isArray 为 true 而 instanceof Array 为 false
  const arrExpr = createExpressionEvaluator("[1, 2, 3]");
  const arr = arrExpr({});
  if (!Array.isArray(arr) || (arr instanceof Array)) {
    throw new Error("cross-realm array expectation failed");
  }

  // 死循环被 timeout 终止，并转换成业务可读错误（不依赖 instanceof Error）
  const evil = createExpressionEvaluator("(() => { while (true) {} })()", { timeoutMs: 50 });
  let timedOut = false;
  try {
    evil({});
  } catch (e) {
    timedOut = e.message.includes("timed out");
  }
  if (!timedOut) throw new Error("infinite loop was not terminated by timeout");

  // 禁掉 eval 字符串编译
  const withEval = createExpressionEvaluator('eval("40 + 2")');
  let evalBlocked = false;
  try {
    withEval({});
  } catch (e) {
    evalBlocked = e.message.includes("expression failed");
  }
  if (!evalBlocked) throw new Error("eval was not blocked");

  console.log("vm expression evaluator checks all passed");
}

main();
```

| API / 选项 / 属性 | 行为与隔离边界 | 本机实测结果 |
|---|---|---|
| `vm.runInNewContext(code, sandbox, opts)` | 创建新 V8 Context（沙箱对象 `sandbox` 被上下文化为该 Context 全局），编译并执行一次代码返回完成值 | 传 `sandbox` 后沙箱内 `var foo=42` 写到 `sb.foo` 而外层 `globalThis` 无 `foo`；沙箱内 `process`/`require` 均为 `undefined` |
| `vm.createContext(sandbox)` + `vm.runInContext(code, ctx)` | 先显式上下文化沙箱得到 `Context`，后续可多次在该上下文执行并保留全局状态 | 初始 `n:1` 执行 `n = n + 10` 后跨两次调用 `n` 保持为 `11` 且沙箱对象属性同步更新（true） |
| `new vm.Script(code, opts)` | 只编译不执行生成脚本对象；可重复在不同 Context 运行以省去重复编译开销；支持 `produceCachedData` 生成 V8 字节码缓存 | 同一 `'x * 2'` 在不同上下文分别精确返回 `42` 和 `10`；带缓存创建新 Script 运行同样结果（true） |
| 执行选项 `timeout`（毫秒） | 在脚本执行超过指定毫秒数后由 V8 中断执行并抛错；终止的是当前脚本执行，进程本身不受影响，沙箱上下文仍可再用 | 死循环在 50ms 超时下被终止，`err.code` 精确为 `ERR_SCRIPT_EXECUTION_TIMEOUT` 且 `err instanceof Error` 为 false；捕获后沙箱仍可正常算出 `2+3` |
| 跨 realm 内建类型判定（`instanceof` vs `Array.isArray` / `util.types`） | 沙箱有自己的 `Object`/`Array`/`Date`/`Map`/`Error` 构造器；宿主 `instanceof` 只认同 realm 原型链 | 沙箱对象/数组/Date/Map 对宿主 `instanceof` 均为 false；`Array.isArray` 对沙箱数组 true，`util.types.isDate`/`isRegExp`/`isMap`/`isNativeError` 跨 realm 均 true |
| `contextCodeGeneration: { strings: false }` | 禁止该上下文通过字符串编译代码（如 `eval(...)`、`new Function(...)`） | 开启后沙箱内执行 `eval("1 + 1")` 直接抛错被外层捕获（`strEvalBlocked` 为 true） |
| `vm.isContext(obj)` | 检测对象是否已被上下文化（Context 对象或已传给 `runInNewContext` 上下文化的沙箱对象） | `createContext` 产物和传给 `runInNewContext` 后的原沙箱对象 `isContext` 均为 `true`，普通 `{}` 为 `false` |

## 实战场景：把 `node:vm` 用在可信表达式引擎里，以及如何正确避免把它误当安全沙箱

先讲最重要的一条安全红线（Node 官方文档原话强调过）：**`node:vm` 不是安全机制，不要拿它来运行不可信的恶意 JavaScript 代码**！虽然沙箱里默认 `typeof process === 'undefined'`、`typeof require === 'undefined'`，看起来很干净，但只要沙箱里能拿到任何一个宿主传入的对象引用（比如你往 `sandbox` 里传了一个普通函数 `fn` 或宿主对象），攻击代码就能通过该宿主对象的 `.constructor.constructor`（即宿主 realm 的 `Function` 构造函数）逃出沙箱全局作用域拿到宿主的 `process` 和 `require`——甚至不传函数，V8 `vm` 历史上也多次被披露纯 JS 链式逃逸（通过 `this.constructor.constructor` 或错误堆栈访问外部 Function）。因为 `vm` 上下文和宿主跑在**同一个 V8 Isolate、同一个进程**里，任何 V8 层或宿主绑定层漏洞都是直接打穿整个 Node 进程。如果业务确实需要执行用户提交的不可信 JS，正确方案是用独立的低权限操作系统进程（`child_process` 配合权限/资源限制、容器隔离或专门的隔离服务）运行，而不是裸 `vm.runInNewContext`。

那 `vm` 适合什么场景？非常适合**你信任代码逻辑来源、但希望给它一个干净的全局环境和可中断超时预算**的场景：比如 SaaS 后台配置人员写的定价公式表达式、模板引擎内部预编译后的模板函数执行、单元测试里需要隔离全局变量污染地运行一段可信脚本、或者预编译一批表达式脚本（`vm.Script`）在每次请求来时绑定不同参数上下文快速求值（省去每次重新解析编译 JS 语法的开销——进阶实测的 `cachedData` 还能把编译缓存持久化或跨实例复用）。在这些场景里，`contextCodeGeneration: { strings: false }` 禁止沙箱内部再动态 `eval` 新字符串代码、加上 50~200ms 的 `timeout` 防写死循环卡死事件循环，都是极好的防护措施。

跨上下文传递数据时记住两条黄金法则：第一，**输入输出都尽量做结构化克隆或 JSON 序列化深拷贝**（`structuredClone(input)`），既切断「宿主引用对象被沙箱修改」（本机实测传入 `shared` 对象后沙箱改 `count` 会同步改到宿主）也避免原型污染跨上下文传播；第二，**判断从沙箱返回的对象类型时放弃 `instanceof`**——用 `Array.isArray(v)` 判数组、`typeof v === 'object' && v !== null` 判普通对象、用 `util.types.isDate` / `isRegExp` / `isMap` / `isNativeError` 判特殊内建对象（`util.types` 系列内部槽位检测在跨 realm 下依然准确返回 true，本机已全部实测验证）；接沙箱异常时优先看 `err.code`（如 `ERR_SCRIPT_EXECUTION_TIMEOUT`）和 `err.message`，别用 `err instanceof Error` 做第一道门槛（因为连 `vm` 超时错误都过不了宿主 `instanceof Error`）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import vm from 'node:vm';
import { types } from 'node:util';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const timer = setTimeout(() => { process.stderr.write('vm timeout guard\n'); process.exit(2); }, 15000);
timer.unref?.();

out('runInNewContext_reads_host_sandbox_props_and_returns_value_bool',
  vm.runInNewContext('hostVal + 5', { hostVal: 10 }) === 15);

const sb = {};
vm.runInNewContext('var foo = 42; this.created = "yes";', sb);
out('sandbox_var_and_global_assignment_land_on_sandbox_object_not_host_global_bool',
  sb.foo === 42 && sb.created === 'yes' && !('foo' in globalThis));

const globalsKind = vm.runInNewContext('[typeof process, typeof require]', sb);
out('sandbox_default_global_lacks_process_and_require_globals_bool',
  globalsKind.length === 2 && globalsKind[0] === 'undefined' && globalsKind[1] === 'undefined');

const crossObj = vm.runInNewContext('({ a: 1 })', sb);
out('cross_realm_plain_object_instanceof_host_Object_false_bool',
  !(crossObj instanceof Object) && crossObj.constructor !== Object && crossObj.a === 1);

const crossArr = vm.runInNewContext('[1, 2, 3]', sb);
out('cross_realm_array_fails_host_instanceof_Array_but_passes_Array_isArray_bool',
  !(crossArr instanceof Array) && Array.isArray(crossArr) && crossArr.length === 3);

out('cross_realm_Date_and_RegExp_and_Map_fail_host_instanceof_but_util_types_recognize_bool',
  !(vm.runInNewContext('new Date(0)', sb) instanceof Date) && types.isDate(vm.runInNewContext('new Date(0)', sb))
  && !(vm.runInNewContext('/ab/g', sb) instanceof RegExp) && types.isRegExp(vm.runInNewContext('/ab/g', sb))
  && !(vm.runInNewContext('new Map()', sb) instanceof Map) && types.isMap(vm.runInNewContext('new Map()', sb)));

const ctx = vm.createContext({ n: 1 });
vm.runInContext('n = n + 10;', ctx);
out('createContext_and_runInContext_preserve_state_across_invocations_bool',
  vm.runInContext('n', ctx) === 11 && ctx.n === 11);

const script = new vm.Script('x * 2', { filename: 'calc.js' });
out('precompiled_vm_Script_runs_repeatedly_in_different_contexts_bool',
  script.runInContext(vm.createContext({ x: 21 })) === 42 && script.runInNewContext({ x: 5 }) === 10);

let toCode = '';
let toInstanceofOuterError = true;
try {
  vm.runInNewContext('while (true) {}', {}, { timeout: 50 });
} catch (e) {
  toCode = e.code || '';
  toInstanceofOuterError = e instanceof Error;
}
out('vm_timeout_terminates_loop_ERR_SCRIPT_EXECUTION_TIMEOUT_not_host_instanceof_Error_bool',
  toCode === 'ERR_SCRIPT_EXECUTION_TIMEOUT' && !toInstanceofOuterError);

let synName = '';
let crossThrownInstanceofErr = true;
let crossThrownIsNativeErr = false;
let crossThrownMsg = '';
try { vm.runInNewContext('1 + *', {}); } catch (e) { synName = e.constructor.name; }
try {
  vm.runInNewContext('throw new Error("inner-boom")', {});
} catch (e) {
  crossThrownInstanceofErr = e instanceof Error;
  crossThrownIsNativeErr = types.isNativeError(e);
  crossThrownMsg = e.message;
}
out('vm_syntax_error_constructor_and_cross_realm_error_isNativeError_vs_instanceof_bool',
  synName === 'SyntaxError' && crossThrownInstanceofErr === false && crossThrownIsNativeErr === true && crossThrownMsg === 'inner-boom');

clearTimeout(timer);
process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
runInNewContext_reads_host_sandbox_props_and_returns_value_bool=true
sandbox_var_and_global_assignment_land_on_sandbox_object_not_host_global_bool=true
sandbox_default_global_lacks_process_and_require_globals_bool=true
cross_realm_plain_object_instanceof_host_Object_false_bool=true
cross_realm_array_fails_host_instanceof_Array_but_passes_Array_isArray_bool=true
cross_realm_Date_and_RegExp_and_Map_fail_host_instanceof_but_util_types_recognize_bool=true
createContext_and_runInContext_preserve_state_across_invocations_bool=true
precompiled_vm_Script_runs_repeatedly_in_different_contexts_bool=true
vm_timeout_terminates_loop_ERR_SCRIPT_EXECUTION_TIMEOUT_not_host_instanceof_Error_bool=true
vm_syntax_error_constructor_and_cross_realm_error_isNativeError_vs_instanceof_bool=true
```

![Node.js vm 模块实测：上下文全局隔离、跨 realm instanceof 失效、ERR_SCRIPT_EXECUTION_TIMEOUT 与 VM 非安全边界 终端实测输出截图](/images/node-vm-context-realm-isolation-output.png)

基础脚本 10 行全部为 `true` 并带有 15 秒安全兜底计时器防挂死。前三行验证沙箱全局隔离与内置全局：`runInNewContext_reads_host_sandbox_props_and_returns_value_bool=true` 确认沙箱能读取传入沙箱对象的属性并正确返回表达式值（`10 + 5 = 15`）；`sandbox_var_and_global_assignment_land_on_sandbox_object_not_host_global_bool=true` 验证 `var foo=42` 和 `this.created = 'yes'` 都落在沙箱对象 `sb` 上且宿主 `globalThis` 无 `'foo'`；`sandbox_default_global_lacks_process_and_require_globals_bool=true` 确认沙箱内 `typeof process` 与 `typeof require` 两个字符串精确为 `'undefined'`。

中间四行集中验证跨 realm `instanceof` 失效与替代方案：`cross_realm_plain_object_instanceof_host_Object_false_bool=true`（沙箱普通对象 `instanceof` 宿主 `Object` 为 false 且 `constructor` 不等于宿主 `Object`）；`cross_realm_array_fails_host_instanceof_Array_but_passes_Array_isArray_bool=true`（沙箱数组 `instanceof Array` 为 false 但 `Array.isArray` 为 true）；`cross_realm_Date_and_RegExp_and_Map_fail_host_instanceof_but_util_types_recognize_bool=true`（沙箱 `Date`/`RegExp`/`Map` 实例对宿主 `instanceof` 全 false，而 `util.types` 对应谓词全 true）。

上下文复用、预编译与错误类型最后三行：`createContext_and_runInContext_preserve_state_across_invocations_bool=true` 验证 `n` 状态跨调用保留在上下文和沙箱对象上（值均为 `11`）；`precompiled_vm_Script_runs_repeatedly_in_different_contexts_bool=true` 验证预编译脚本跨不同上下文复用精确返回 `42` 与 `10`；`vm_timeout_terminates_loop_ERR_SCRIPT_EXECUTION_TIMEOUT_not_host_instanceof_Error_bool=true` 实测确认死循环被 50ms 超时终止、`code` 为 `ERR_SCRIPT_EXECUTION_TIMEOUT` 且错误对象 `instanceof` 外层 `Error` 为 false；`vm_syntax_error_constructor_and_cross_realm_error_isNativeError_vs_instanceof_bool=true` 确认语法错误构造器名为 `'SyntaxError'`、沙箱内 `throw new Error('inner-boom')` 抛出的对象 `instanceof Error` 为 false、`util.types.isNativeError` 为 true 且 `.message` 精确为 `'inner-boom'`。

## 常见报错与排查对照

把代码放进 `vm` 跑最常见的问题集中在类型误判、安全边界误解和超时资源控制上，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 沙箱返回的对象在主流程里 `if (res instanceof Object)` 或 `Array.isArray` 前的类型判断走错分支 | 跨 V8 Context（realm）的对象原型属于沙箱自己的内建原型链，宿主 `instanceof` 只匹配宿主 realm 原型 | 数组用 `Array.isArray`；Date/RegExp/Map/Error 用 `node:util` 的 `util.types.isDate` 等内部槽位检测函数；普通数据尽量深拷贝/JSON 序列化后传递 |
| catch 沙箱报错后 `if (err instanceof Error)` 判断为 false，漏掉了超时和脚本内 throw 的错误 | 沙箱 realm 的 `Error` 构造器与宿主不同；`vm` 超时报错对象本身 `instanceof` 宿主 Error 也为 false（本机实测） | 直接判断 `err.code`（例如是否为 `ERR_SCRIPT_EXECUTION_TIMEOUT`）或 `util.types.isNativeError(err)`，不要靠 `instanceof Error` 做第一道过滤 |
| 以为 `vm` 沙箱默认没 `process` 很安全，把用户提交的任意 JS 代码直接放进 `vm.runInNewContext` 执行 | `vm` 在同一进程同一 Isolate 运行，官方明确声明非安全边界；可通过原型链 `constructor.constructor` 等路径逃逸拿宿主 `Function` | 不可信代码必须在独立受限进程/容器里运行（`child_process` 隔离用户权限与资源限额），不要把 `vm` 当防恶意代码边界 |
| 沙箱里修改了传进去的配置对象属性，结果宿主主流程的配置也跟着被改了 | 挂到 `sandbox` 上的宿主嵌套对象是按引用共享的，沙箱改其属性直接作用于同一对象（本机实测 `count` 从 1 变 99） | 传入沙箱前用 `structuredClone(obj)` 做深拷贝隔离；或只传只读原始值（字符串/数字/布尔），返回结果也做深拷贝 |
| 沙箱脚本里写了死循环导致 Node 整个事件循环卡死无响应 | 调用 `runInNewContext` / `runInContext` 时没传 `timeout` 选项（默认无执行时间限制！）；V8 同步执行会独占当前线程事件循环 | 每次执行必须显式传 `{ timeout: 50 }`（毫秒）等合理超时；注意 `timeout` 只在同步 JS 执行期间有效，防死循环足够 |
| 每次执行都调 `vm.runInNewContext(同一段长代码, ...)` 导致 CPU 占用高、执行慢 | 每次调用都做完整的源码解析与编译，未复用编译产物 | 改用 `new vm.Script(code)` 预编译一次，后续用 `script.runInNewContext` 或 `runInContext` 执行；高频跨实例可用 `cachedData` |

## 进阶实测：宿主引用共享边界、上下文化检测、cachedData 编译缓存与禁 eval 选项

进阶脚本继续深入验证 `vm` 对象隔离边界与编译缓存机制：宿主嵌套对象引用传入沙箱被直接共享修改 vs 沙箱新建全局变量局部隔离、`vm.isContext` 对显式上下文与普通沙箱对象的返回值、`vm.Script` 的 `cachedData` 预编译缓存生成与复用、超时异常抛出后原沙箱上下文的继续可用性、`contextCodeGeneration` 禁止字符串 `eval` 以及沙箱抛出原始字符串字面量的原样传递。

```javascript
import vm from 'node:vm';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const timer = setTimeout(() => { process.stderr.write('vm adv timeout\n'); process.exit(2); }, 15000);
timer.unref?.();

const hostObj = { count: 1 };
const sb = { shared: hostObj };
vm.runInNewContext('shared.count = 99; sandboxOnly = "inner";', sb);
out('nested_host_object_reference_shared_mutations_visible_but_new_global_local_to_sandbox_bool',
  hostObj.count === 99 && sb.sandboxOnly === 'inner' && !('sandboxOnly' in globalThis));

const ctx = vm.createContext({ a: 1 });
out('vm_isContext_true_for_context_and_contextified_sandbox_false_for_plain_obj_bool',
  vm.isContext(ctx) === true && vm.isContext({}) === false && vm.isContext(sb) === true);

const codeStr = 'a + b * 2';
let cdOk = false;
let runCachedResult = 0;
try {
  const s1 = new vm.Script(codeStr, { produceCachedData: true });
  const cd = s1.cachedData || s1.createCachedData();
  cdOk = Buffer.isBuffer(cd) && cd.length > 0;
  const s2 = new vm.Script(codeStr, { cachedData: cd });
  runCachedResult = s2.runInNewContext({ a: 10, b: 5 });
} catch {}
out('vm_Script_cachedData_produced_and_reused_to_run_identical_result_bool',
  cdOk && runCachedResult === 20);

let afterTimeoutResult = 0;
try {
  vm.runInNewContext('while (true) {}', sb, { timeout: 50 });
} catch {}
try {
  afterTimeoutResult = vm.runInNewContext('2 + 3', sb);
} catch {}
out('sandbox_remains_usable_after_timeout_exception_caught_bool', afterTimeoutResult === 5);

let strEvalBlocked = false;
try {
  vm.runInNewContext('eval("1 + 1")', {}, { contextCodeGeneration: { strings: false } });
} catch {
  strEvalBlocked = true;
}
out('codeGeneration_strings_false_blocks_eval_string_compilation_bool', strEvalBlocked);

const thrownPrim = (() => {
  try { vm.runInNewContext('throw "plain-string"', {}); } catch (e) { return e; }
})();
out('sandbox_throwing_primitive_throws_primitive_directly_not_wrapped_bool', thrownPrim === 'plain-string');

clearTimeout(timer);
process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nested_host_object_reference_shared_mutations_visible_but_new_global_local_to_sandbox_bool=true
vm_isContext_true_for_context_and_contextified_sandbox_false_for_plain_obj_bool=true
vm_Script_cachedData_produced_and_reused_to_run_identical_result_bool=true
sandbox_remains_usable_after_timeout_exception_caught_bool=true
codeGeneration_strings_false_blocks_eval_string_compilation_bool=true
sandbox_throwing_primitive_throws_primitive_directly_not_wrapped_bool=true
```

`nested_host_object_reference_shared_mutations_visible_but_new_global_local_to_sandbox_bool=true` 把引用共享与全局隔离的边界划得很清楚：在沙箱里执行 `shared.count = 99; sandboxOnly = 'inner';` 后，宿主的 `hostObj.count` 变成了 `99`（对象引用被共享），而 `sb.sandboxOnly` 精确为 `'inner'` 同时 `('sandboxOnly' in globalThis)` 为 false（新全局属性只进沙箱全局对象，不碰宿主全局）。这再次说明「上下文隔离只隔离全局绑定层，不隔离你主动挂进去的对象引用图」。

`vm_isContext_true_for_context_and_contextified_sandbox_false_for_plain_obj_bool=true` 确认三个对象的 `vm.isContext` 结果分别为 `true`、`false`、`true`——即 `vm.createContext` 产物是 Context、`sb` 在被传给 `vm.runInNewContext` 后已经被内部 contextify（上下文化）所以也是 Context、纯字面量 `{}` 不是 Context。`vm_Script_cachedData_produced_and_reused_to_run_identical_result_bool=true` 验证用 `produceCachedData`（或 `createCachedData()`）从编译好的 `vm.Script` 拿到的缓存 `cachedData` 是长度大于 0 的 `Buffer`，把它作为 `{ cachedData: cd }` 传给新的 `new vm.Script` 后可以直接执行并精确算出 `'a + b * 2'`（`a = 10, b=5`）等于 `20`——生产环境预编译大量用户表达式模板时可以复用这份 V8 代码缓存降低冷启动编译开销。

后三行安全与异常边界：`sandbox_remains_usable_after_timeout_exception_caught_bool=true` 验证前一次脚本因死循环被 `timeout` 抛错后，同一个上下文沙箱没有损坏，紧接着在同一沙箱上执行 `'2 + 3'` 正常返回 `5`（超时只终止单次脚本执行，不销毁 Context）；`codeGeneration_strings_false_blocks_eval_string_compilation_bool=true` 确认开启 `contextCodeGeneration: { strings: false }` 后沙箱内的 `eval('1 + 1')` 被 V8 拦截抛错；`sandbox_throwing_primitive_throws_primitive_directly_not_wrapped_bool=true` 验证沙箱执行 `throw 'plain-string'` 抛出的是原始字符串字面量本身（`e === 'plain-string'` 严格相等）而不是被包装成 `Error` 对象——所以外层 `catch (e)` 里访问 `e.message` 前一定要先判 `typeof e === 'object' && e !== null`（像 `coreCode` 里做的那样），否则对字符串异常读属性会得到 undefined 甚至引发二次异常。

## 注意事项与适用边界

- 官方明确 `node:vm` **不是安全沙箱**（同进程同 Isolate 可经原型链逃逸）：不要直接跑不可信恶意 JS；可信脚本或配置表达式隔离全局与限时执行才是它的适用场景。
- 沙箱返回的普通对象、数组、`Date`、`Map` 以及抛出的 `Error`（甚至 `vm` 超时错误本身）对宿主 `instanceof` 均为 false——改用 `Array.isArray`、`util.types.isDate`/`isNativeError` 和 `err.code` 判断。
- 挂到 `sandbox` 上的嵌套宿主对象按引用共享（沙箱改属性会改到宿主）；进出沙箱的数据先 `structuredClone` 深拷贝避免副作用与原型污染。
- 执行 `vm` 代码务必显式传 `timeout`（毫秒）防同步死循环卡死事件循环；禁动态代码字符串编译可加 `contextCodeGeneration: { strings: false }`；catch 后注意沙箱可能抛原始非 Error 值。

