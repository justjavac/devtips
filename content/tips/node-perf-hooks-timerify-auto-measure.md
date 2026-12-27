---
title: Node timerify 打点：observer 订阅与缓冲实测
slug: node-perf-hooks-timerify-auto-measure
summary: timerify 只把计时推给 function 类型 observer，不进全局缓冲且名不带前缀
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-23'
publishedAt: '2026-08-23'
tags:
- nodejs
- performance
- timerify
- profiling
---

`node:perf_hooks` 的 `performance.timerify(fn)` 是一个高阶函数打点工具：它返回一个新的包装函数，每次调用包装函数就自动测量这次调用耗时，但产生的 `function` 类型计时条目**不会**进入 `performance.getEntries()` 全局缓冲，只能通过订阅 `entryTypes` 为 `function` 的 `PerformanceObserver` 实时接收。

如果你之前用过 `performance.mark()` 加 `performance.measure()`，很容易带着旧习惯去理解 `timerify`：包一下目标函数跑几次，然后调 `performance.getEntriesByType('function')` 或 `performance.getEntries()` 把结果捞出来。本机 Node.js v26.13.1 实测会直接给你泼一盆冷水——不挂 `PerformanceObserver` 时，包装函数无论调用多少次、返回值多么正常，全局性能缓冲的总条目数和 `function` 类型条目数增量都精确为 **0**；即使后来挂上 observer 并亲眼收到了全部 3 条计时条目，事后再去查 `getEntriesByType('function')`，缓冲增量依然是 **0**。原因在于 `timerify` 走的是与 `mark`/`measure` 不同的投递路径：它产生的条目只面向已订阅对应类型的 observer 做实时推送，根本不落进全局时间线缓冲区供事后查询。不知道这一点的人，要么误以为 `timerify` 坏了，要么在测试里写了永远查不到数据的断言。

另一组高频混淆是「包装函数自己的名字」与「计时条目的名字」。对名为 `dtMulTwo` 的原函数执行 `timerify` 后，返回的包装函数对象 `.name` 属性精确是带前缀的 `'timerified dtMulTwo'`（注意英文拼写是 `timerified`，由 `timerify` 把词尾 `y` 变 `i` 再加 `ed` 得来，前缀共 10 个字母加一个空格），而原函数 `dtMulTwo.name` 仍是 `'dtMulTwo'`；但 observer 收到的计时条目 `entry.name` 偏偏**不带** `timerified ` 前缀，精确等于原始函数名 `'dtMulTwo'`！如果包装的是直接写在参数位置的匿名函数（`fn.name` 为空串），包装器的 `.name` 甚至精确等于 `'timerified '`——尾部带着一个孤零零的空格。记住「包装函数名用于调试显示、计时条目名沿用原函数名」这条差异，按名字过滤指标时就不会找错对象。

除了这两个招牌差异，本篇还用真实探针验证了透传与边界行为：包装不改变原函数对象本身，直接调用未包装的原引用不会触发计时；包装函数会透传位置参数、返回值对象引用和对象方法调用时的 `this` 绑定，`async` 函数包装后返回的 Promise 也能正常 `await` 出原结果。但计时范围上有个重要边界：`timerify` 测量的是包装函数一次同步调用的墙钟时间包络，对 `async` 函数而言它量到的是「函数同步启动到返回 Promise 对象」这一段，而不是 Promise 内部等待异步 I/O 或定时器完成的全部耗时——若要测端到端异步任务总时长，仍需在外层 `await` 两侧用 `mark`/`measure`。最后我们还实测了同步抛异常与异步 reject 时条目数量的显著差别、双重 `timerify` 叠加导致的双倍条目、`disconnect()` 与多 observer 广播机制，以及确保进程自然干净退出的无挂起 observer 测试模板。

## 操作与核心参数

下面这份核心代码在纯内存中完整演示 `timerify` 的标准使用闭环：先定义固定函数 `dtMulTwo`，验证包装器返回新函数、返回值透传为 42，以及包装函数名带 `timerified ` 前缀而原函数名不变；接着在未挂 observer 阶段调用包装函数并确认全局 `function` 类型缓冲增量为 0；然后挂上订阅 `entryTypes: ['function']` 的 `PerformanceObserver` 调用两次包装函数，用带 2 秒超时上限的异步轮询（循环体内 `await` 睡眠 20 毫秒让出事件循环）等待条目到达，最后补 40 毫秒让同批回调落定，并在 `finally` 里调用 `obs.disconnect()` 断开订阅。

输出的八行全部是固定标签加布尔值或固定字符串（如原函数名与 `timerified dtMulTwo`），刻意**不打印任何 `duration` 或 `startTime` 具体毫秒数值**，因为每次运行计时浮点数都会微差；代码只断言它们是有限非负数字类型。直接保存为 `core.mjs` 用 Node 运行即可在一秒内看到全部固定输出并自然退出。

```javascript
import { performance, PerformanceObserver } from 'node:perf_hooks';

function dtMulTwo(n) {
  return n * 2;
}
const wrapped = performance.timerify(dtMulTwo);
const fBefore = performance.getEntriesByType('function').length;
wrapped(21);
wrapped(5);
const noObsDelta = performance.getEntriesByType('function').length - fBefore;

const entries = [];
const obs = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) entries.push(e);
});
obs.observe({ entryTypes: ['function'] });
try {
  wrapped(3);
  wrapped(4);
  const t0 = Date.now();
  while (entries.length < 2 && Date.now() - t0 < 2000) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 40));
} finally {
  obs.disconnect();
}
const fnDeltaAfterObs = performance.getEntriesByType('function').length - fBefore;
const typesOk = entries.length === 2 && entries.every((e) => e.entryType === 'function');
const namesOk = entries.length === 2 && entries.every((e) => e.name === 'dtMulTwo');
const durOk = entries.every((e) => typeof e.duration === 'number' && e.duration >= 0);
console.log('ret_21=' + wrapped(21));
console.log('wrapper_name=' + wrapped.name);
console.log('orig_name=' + dtMulTwo.name);
console.log('no_observer_buffer_delta=' + noObsDelta);
console.log('observed_count=' + entries.length);
console.log('entry_type_names_ok=' + (typesOk && namesOk));
console.log('duration_numeric_ok=' + durOk);
console.log('global_buffer_still_zero=' + (fnDeltaAfterObs === 0));
```

| 实测行为与边界 | 类型与作用 | 实测行为与边界 |
|---|---|---|
| `performance.timerify(fn)` | 高阶函数，形参个数 `.length` 为 1 | 返回新包装函数不修改原函数；参数非函数抛 `TypeError`（`ERR_INVALID_ARG_TYPE`） |
| `new PerformanceObserver(cb)` | 创建性能条目观察者，回调收批次列表 | 回调异步批量派发，同步调完包装函数后下一行同步代码里回调尚未执行 |
| `obs.observe({ entryTypes: ['function'] })` | 订阅指定类型的性能条目推送 | 只收 `function` 类型条目，忽略同时发生的 `mark` 与 `measure` 条目 |
| `list.getEntries()` | 从 observer 回调的列表参数取出条目数组 | 每次 wrapper 调用对应 1 条 `function` 条目，同步调多次常合并在一个批次送达 |
| `wrapped.name` | 包装函数对象自身的名称属性 | 精确为 `timerified ` 前缀加原函数名，匿名函数则为带尾空格的 `'timerified '` |
| `entry.name` / `entry.entryType` | 计时条目的名称与条目类型 | 条目 `name` 是原函数名（无前缀），`entryType` 固定字符串 `function` |
| `entry.duration` / `entry.startTime` | 本次调用耗时与相对起点（毫秒） | 均为有限非负 `number`；只断言类型和大于等于 0，不断言具体浮点值 |
| `obs.disconnect()` 与 `entry.toJSON()` | 停止订阅推送；导出条目可序列化快照 | `disconnect` 后不再收到新条目；`toJSON` 含 `name`/`entryType`/`duration` 等字段 |

## 给核心函数库加无侵入耗时监控与指标回收

设想你在维护一个内部数据处理库，库里的核心纯计算函数（比如价格换算、字段校验、记录转换）分散在多个模块中，负责人希望给它们加上耗时监控把指标推给团队的可观测性管道，又不想改动每个函数内部的业务代码。有人提议直接用 `performance.timerify` 包一层导出函数，然后在每批请求结束后调 `performance.getEntriesByType('function')` 统计这一批跑了多少次、平均耗时多少——上线后指标面板全空，因为 `timerify` 的条目根本不进全局缓冲，业务跑了几十万次包装函数 `getEntries()` 也捞不到一条记录。还有人把它用在已经导出好的方法表里，写 「const timerified = timerify(obj.calc); timerified(10)」 去调用一个依赖 `this.base` 的方法，结果 `this` 丢失报错，或者忘了把调用方引用的原函数换成包装函数，业务照常跑原函数、observer 一条都收不到。

用 `timerify` 落地的正确架构分三层。第一层是「包装并替换唯一调用引用」：在模块加载或依赖注入初始化时执行一次包装并赋回原变量（例如对象方法写成赋回原属性 「obj.calc = performance.timerify(obj.calc)」，普通函数导出包装后的引用），确保所有业务调用走的都是包装副本——本篇实测直接调用未包装的原函数引用不会触发任何计时。如果需要保持方法里的 `this`，务必通过对象方法调用语法（`obj.calc(...)`）调用包装后的属性，让包装器把调用时的接收者 `this` 透传给原方法，不要先把方法单独解构出来再裸调用。第二层是「常驻 observer 实时消费指标」：在应用启动早期创建一个 `PerformanceObserver`，回调里用 `for (const e of list.getEntries())` 遍历本批次条目，检查 「e.entryType === 'function'」 后按 `e.name`（原函数名，不带 `timerified ` 前缀）做聚合——例如累加次数、把 `e.duration` 累加或放入直方图桶，聚合在内存里按窗口汇总后批量上报，而不是每来一个条目就发一次网络请求（高频率调用下回调开销必须轻量）。第三层是「优雅退出与测试隔离」：测试或短任务结束时在 `finally` 里调用 `obs.disconnect()`，确保不会再有迟到回调往已废弃的数组里塞数据；测试若还要验证全局缓冲不被污染，可在断言里比较前后 `performance.getEntriesByType('function').length` 的差值为 0。

选型上还要划清它与 `performance.mark`/`measure` 的边界。如果你关心的是一个「偶尔手动执行一次、跑完在控制台或测试里直接看耗时汇总」的操作，`mark` 加 `measure` 更直观，因为结果留在全局缓冲里随时可查、不需要 observer 也能读到；如果你的目标是「对库里高频核心函数做自动化、持续、按次统计的轻量插桩」，不希望每次调用都往全局时间线缓冲里塞成千上万条 `mark`/`measure` 条目撑大内存，`timerify` 加 observer 正是为此设计的——条目直达订阅者而不堆积全局缓冲。唯一的盲区是前面提到的两类场景：`timerify` 对同步抛错的函数不产生条目，对 `async` 函数只量同步启动段，这两类需求要用外层 `try/finally` 加 `mark`/`measure`（或业务指标计数器）来补齐。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { performance, PerformanceObserver } from 'node:perf_hooks';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(arr, target, timeoutMs = 2000) {
  const t0 = Date.now();
  while (arr.length < target && Date.now() - t0 < timeoutMs) {
    await sleep(20);
  }
  await sleep(40);
}

const results = [];
const failures = [];

async function runCheck(key, fn) {
  try {
    const ok = await fn();
    results.push([key, ok === true]);
    if (ok !== true) failures.push(key + ' returned non-true');
  } catch (err) {
    results.push([key, false]);
    failures.push(key + ' threw ' + (err && err.name ? err.name : 'unknown'));
  }
}

function dtMulTwo(n) {
  return n * 2;
}

await runCheck('timerify_api_shape_exact', () => {
  return (
    typeof performance.timerify === 'function' &&
    performance.timerify.length === 1 &&
    typeof performance.getEntriesByName === 'function' &&
    typeof PerformanceObserver === 'function'
  );
});

await runCheck('wrapper_new_fn_and_return_values', () => {
  const wrapped = performance.timerify(dtMulTwo);
  return (
    typeof wrapped === 'function' &&
    wrapped !== dtMulTwo &&
    wrapped(21) === 42 &&
    wrapped(5) === 10 &&
    dtMulTwo(4) === 8
  );
});

await runCheck('method_this_binding_preserved', () => {
  const obj = {
    base: 100,
    calc(n) {
      return this.base + n;
    },
  };
  obj.calc = performance.timerify(obj.calc);
  return obj.calc(23) === 123;
});

await runCheck('async_wrapper_promise_passthrough', async () => {
  async function dtAsyncVal(x) {
    return 'ASYNC_' + x;
  }
  const wAsync = performance.timerify(dtAsyncVal);
  const p = wAsync('OK_1');
  const val = await p;
  return p instanceof Promise && val === 'ASYNC_OK_1';
});

await runCheck('wrapper_name_has_timerified_prefix', () => {
  const wrapped = performance.timerify(dtMulTwo);
  return wrapped.name === 'timerified dtMulTwo' && dtMulTwo.name === 'dtMulTwo';
});

await runCheck('anon_wrapper_name_trailing_space', () => {
  const wAnon = performance.timerify(function () {
    return 99;
  });
  return wAnon.name === 'timerified ' && wAnon() === 99;
});

await runCheck('no_observer_global_buffer_zero', () => {
  const bAll = performance.getEntries().length;
  const bFn = performance.getEntriesByType('function').length;
  const wLocal = performance.timerify(dtMulTwo);
  wLocal(2);
  wLocal(3);
  wLocal(4);
  return (
    performance.getEntries().length - bAll === 0 &&
    performance.getEntriesByType('function').length - bFn === 0 &&
    performance.getEntriesByType('function').length === 0 &&
    performance.getEntriesByName('dtMulTwo').length === 0
  );
});

await runCheck('observer_receives_exact_three', async () => {
  function dtObsSample(n) {
    return n * 3;
  }
  const w = performance.timerify(dtObsSample);
  const received = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) received.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    w(1);
    w(2);
    w(3);
    await waitFor(received, 3);
  } finally {
    obs.disconnect();
  }
  return received.length === 3 && received.every((e) => e.entryType === 'function');
});

await runCheck('entry_names_are_original_no_prefix', async () => {
  const w = performance.timerify(dtMulTwo);
  const received = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) received.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    w(7);
    w(8);
    await waitFor(received, 2);
  } finally {
    obs.disconnect();
  }
  return (
    received.length === 2 &&
    JSON.stringify(received.map((e) => e.name)) === JSON.stringify(['dtMulTwo', 'dtMulTwo']) &&
    received.every((e) => e.name !== w.name) &&
    w.name === 'timerified dtMulTwo'
  );
});

await runCheck('entry_numeric_fields_and_buffer_zero', async () => {
  const w = performance.timerify(dtMulTwo);
  const fBefore = performance.getEntriesByType('function').length;
  const received = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) received.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    w(10);
    w(20);
    w(30);
    await waitFor(received, 3);
  } finally {
    obs.disconnect();
  }
  const numsOk = received.every(
    (e) =>
      typeof e.duration === 'number' &&
      Number.isFinite(e.duration) &&
      e.duration >= 0 &&
      typeof e.startTime === 'number' &&
      Number.isFinite(e.startTime) &&
      e.startTime >= 0
  );
  const jsonOk = received.every((e) => {
    const j = e.toJSON();
    return j.name === e.name && j.entryType === e.entryType && typeof j.duration === 'number' && typeof j.startTime === 'number';
  });
  return (
    received.length === 3 &&
    numsOk &&
    jsonOk &&
    performance.getEntriesByType('function').length - fBefore === 0 &&
    performance.getEntriesByType('function').length === 0
  );
});

if (results.length !== 10 || results.some(([, ok]) => ok !== true)) {
  for (const f of failures) console.error('CHECK_FAIL', f);
  process.exit(1);
}
for (const [key] of results) {
  console.log(key + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
timerify_api_shape_exact=true
wrapper_new_fn_and_return_values=true
method_this_binding_preserved=true
async_wrapper_promise_passthrough=true
wrapper_name_has_timerified_prefix=true
anon_wrapper_name_trailing_space=true
no_observer_global_buffer_zero=true
observer_receives_exact_three=true
entry_names_are_original_no_prefix=true
entry_numeric_fields_and_buffer_zero=true
```

![Node timerify 打点：observer 订阅与缓冲实测 终端实测输出截图](/images/node-perf-hooks-timerify-auto-measure-output.png)

第一条 `timerify_api_shape_exact=true` 先确认了基本 API 形态：`performance.timerify` 是函数类型，`.length` 形参个数属性精确为整数 `1`（声明只接收被包装函数这一个参数，不需要传额外配置对象）；同一模块导出的 `performance.getEntriesByName` 和 `PerformanceObserver` 构造函数也都存在。第二、三、四条验证包装器作为高阶函数的透传能力：`wrapper_new_fn_and_return_values=true` 证明 `performance.timerify(dtMulTwo)` 返回的是一个新的函数对象（`typeof` 为 `'function'` 且与原函数 「wrapped !== dtMulTwo」 不相等），原函数本身没有被原地改写——`dtMulTwo(4)` 直接调用仍得 `8` 而不经过包装器；调用包装器 `wrapped(21)`、`wrapped(5)` 分别精确返回 `42` 和 `10`，参数与同步返回值原样透传。`method_this_binding_preserved=true` 用一个 `base` 为 100、`calc(n)` 返回 `this.base + n` 的对象字面量验证：把 `obj.calc` 赋值为 `timerify(obj.calc)` 后再通过 `obj.calc(23)` 方法调用语法执行，返回值精确为 `123`——包装函数把调用时接收到的 `this` 转发给了原方法，所以 `this.base` 正确读到了 100。`async_wrapper_promise_passthrough=true` 验证对 `async` 函数包装后 `wAsync('OK_1')` 返回的仍然是一个 `Promise` 实例，`await` 之后拿到的精确 resolve 值是 `'ASYNC_OK_1'`，包装器没有吞掉或篡改 Promise 结果。

第五、六条把两个 `.name` 属性精确对起来，这是最容易抄错字符串的地方。`wrapper_name_has_timerified_prefix=true` 断言 `wrapped.name` 严格相等 `'timerified dtMulTwo'`——逐字母拼写是 `t-i-m-e-r-i-f-i-e-d`（`timerify` 词尾 `y` 变 `i` 再加 `ed` 构成 `timerified`），后面跟一个空格和原函数名 `dtMulTwo`；同时原函数 `dtMulTwo.name` 依然是不变的 `'dtMulTwo'`。`anon_wrapper_name_trailing_space=true` 则把匿名函数直接作为函数实参传进去包装（这种位置的函数表达式不会被 JS 变量名推断机制赋予名字，其 `.name` 为空字符串）：包装后调用结果精确为整数 `99`，而它的 `.name` 属性严格等于 `'timerified '`——注意是前缀加空名字拼出来的结果，**末尾带着 1 个空格**，整条字符串长度为 11 个字符。很多测试断言失败就是因为漏掉了这个尾空格，或者把 `timerified` 错拼成了 `timerify` 加 `d` 的形式。

第七条是全篇最重要的一条铁律。`no_observer_global_buffer_zero=true` 在没有任何 observer 订阅的状态下记录了全局总条目基线 `performance.getEntries().length` 和 `getEntriesByType('function').length`，随后又调用包装函数三次，断言两个长度差值都精确为 **0**；更严格的是脚本还断言了此刻 「getEntriesByType('function').length === 0」 以及 「getEntriesByName('dtMulTwo').length === 0」 绝对值全为 0——要知道在这次检查之前，前面的测试已经调用过好几次 `timerify` 包装函数了！这些条目一条都没有进入 `performance.getEntries()` 全局时间线缓冲，也没有被 `getEntriesByName` 查到。`performance.mark()` 和 `performance.measure()` 会把条目留在全局缓冲里供事后检索，而 `timerify` 的 `function` 条目天生只为实时订阅者服务。

最后三条验证挂上 observer 之后的投递语义。`observer_receives_exact_three=true` 用独立函数与全新 observer（`obs.observe` 的 `entryTypes` 数组里写字符串 `'function'`）同步调用包装器 3 次，随后用「循环条件含 `received.length` 未达标且未超 2 秒上限、循环体 `await` 睡眠 20 毫秒」的异步轮询等待，再补 40 毫秒落定：收到的条目总数精确为 **3**，且每一条 `.entryType` 都精确为 `'function'`。哪怕三次同步调用是在同一批次 `list.getEntries()` 里一次性交给回调的，用 `for` 循环逐条推进数组后长度依然精确为 3，实现一比一对应。`entry_names_are_original_no_prefix=true` 断言两次调用收到的 `name` 数组序列化为 JSON 精确等于 `["dtMulTwo","dtMulTwo"]`——**不带** `timerified ` 前缀，每条 「e.name !== w.name」 为真，而包装器自身名字确实是 `'timerified dtMulTwo'`；这说明条目名取的是被包原始函数的 `name`，包装器名的前缀只留在函数对象自己身上。最后 `entry_numeric_fields_and_buffer_zero=true` 验证三条条目的 `.duration` 与 `.startTime` 都满足 「typeof === 'number'」、`Number.isFinite` 且大于等于 0（实测极快函数耗时可能接近 0，所以绝不能断言严格大于 0 或具体毫秒数），并验证了公开方法 `toJSON()` 返回对象的 `name`、`entryType` 与条目属性一致、`duration` 与 `startTime` 也是数字（探针实测 `toJSON()` 键集合为 `detail`、`duration`、`entryType`、`name`、`startTime` 五个字段）；最关键的一点收尾断言是：observer 明明已经收到了 3 条条目，全局 `getEntriesByType('function').length` 增量**依然为 0**、绝对值**依然为 0**——铁证了「实时回调收条目，全局缓冲始终为空」的投递模型。

## 常见报错与排查对照

下面这张表汇总了使用 `performance.timerify` 时最常见的「测不到、对不上、退不出」现象与根因，包含全局缓冲查不到条目、名字前缀混淆、同步循环饿死事件循环、抛错函数漏计与异常类型参数错误等实测场景，方便对照排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用包装函数后 `getEntries` 或 `getEntriesByType('function')` 为空 | `timerify` 条目只推给 observer，不写入全局性能时间线缓冲（实测增量恒为 0） | 创建 `PerformanceObserver` 并用 `obs.observe` 订阅 `function` 类型实时接收 |
| observer 收到条目但按带前缀名字过滤找不到 | 条目 `entry.name` 是原函数名 `'dtMulTwo'`，而包装函数 `.name` 才带 `'timerified '` 前缀 | 按原始函数名 `entry.name` 分组聚合指标；打印包装函数名时再读 `wrapped.name` |
| 挂了 observer 但 `received` 数组一直为空直到超时 | 等待循环写成同步死循环不 `await`，事件循环被阻塞导致 observer 回调进不来 | 等待循环体内必须 `await` 定时器睡眠让出事件循环，并设超时上限与断开清理 |
| 同步抛异常的函数被包装后没有任何计时条目 | 被包函数同步调用直接抛错，未正常返回，实测 `timerify` 不发出该次 `function` 条目 | 需要统计失败调用时用外层 `try/catch` 计数或在外层 `try/finally` 配 `mark`/`measure` |
| 包装 `async` 函数后条目时长不覆盖 `await` 等待时间 | `timerify` 只量同步调用到返回 Promise 的包络，不跟踪 Promise 后续 resolve 时刻 | 测端到端异步耗时在 `await` 外层用 `mark`/`measure` 包住整个等待过程 |
| 调用一次函数却收到两条同名前缀不同的条目 | 对已经是包装器的函数重复做了 `timerify` 二次包装，内外两层各自打点 | 包装前判断避免重复叠加（如命名或标记检查），模块热重载时避免重复包装 |
| 给 `timerify` 传数字、null 或普通对象直接崩溃 | 参数必须是函数，非函数参数同步抛 `TypeError` 且 `code` 为 `ERR_INVALID_ARG_TYPE` | 传入前确认 「typeof fn === 'function'」，测试错误断言优先比对稳定的 `err.code` |
| 测试结束后脚本迟迟不退出或数组继续被改写 | observer 未调用 `disconnect` 停止订阅，或残留未清理的 `setTimeout` 定时器句柄 | 在 `try/finally` 中 `obs.disconnect()`，轮询循环自然结束并清理定时器句柄 |

## 同步抛错漏计、双重包装与 observer 广播

进阶脚本围绕 `timerify` 的真实投递边界设计十组纯内存实验：直接调原函数与调包装函数对 observer 条目的影响；同步抛异常与异步 Promise reject 时条目数量的截然相反结果；对已包装函数再次 `timerify` 的函数名与条目数变化；`disconnect()` 后包装器与订阅各自的状态；两个 observer 同时订阅时是广播还是争抢；`entryTypes` 过滤与 `measure` 全局缓冲的对照；非法参数的稳定错误码，以及箭头函数推断名、参数个数透传和返回对象引用一致性。所有 observer 都在各自 `try/finally` 中断开，进程自然干净退出。

```javascript
import { performance, PerformanceObserver } from 'node:perf_hooks';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(arr, target, timeoutMs = 2000) {
  const t0 = Date.now();
  while (arr.length < target && Date.now() - t0 < timeoutMs) {
    await sleep(20);
  }
  await sleep(40);
}

const results = [];
const failures = [];

async function runCheck(key, fn) {
  try {
    const ok = await fn();
    results.push([key, ok === true]);
    if (ok !== true) failures.push(key + ' returned non-true');
  } catch (err) {
    results.push([key, false]);
    failures.push(key + ' threw ' + (err && err.name ? err.name : 'unknown'));
  }
}

await runCheck('raw_unwrapped_calls_not_observed', async () => {
  let counter = 0;
  function dtIncCount() {
    counter += 1;
    return counter;
  }
  const wInc = performance.timerify(dtIncCount);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    dtIncCount();
    dtIncCount();
    dtIncCount();
    dtIncCount();
    wInc();
    wInc();
    wInc();
    await waitFor(rec, 3);
  } finally {
    obs.disconnect();
  }
  return counter === 7 && rec.length === 3 && rec.every((e) => e.name === 'dtIncCount' && e.entryType === 'function');
});

await runCheck('sync_throw_propagates_zero_entries', async () => {
  function dtThrowSync() {
    throw new RangeError('BOOM_RANGE');
  }
  const wThrow = performance.timerify(dtThrowSync);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    let caught = null;
    try {
      wThrow();
    } catch (e) {
      caught = e;
    }
    await sleep(80);
    return (
      caught !== null &&
      caught instanceof RangeError &&
      caught.message === 'BOOM_RANGE' &&
      rec.length === 0
    );
  } finally {
    obs.disconnect();
  }
});

await runCheck('async_reject_still_emits_entry', async () => {
  async function dtRejectAsync() {
    await Promise.resolve();
    throw new TypeError('REJ_TYPE');
  }
  const wRej = performance.timerify(dtRejectAsync);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    let caught = null;
    try {
      await wRej();
    } catch (e) {
      caught = e;
    }
    await waitFor(rec, 1);
    return (
      caught !== null &&
      caught instanceof TypeError &&
      caught.message === 'REJ_TYPE' &&
      rec.length === 1 &&
      rec[0].name === 'dtRejectAsync' &&
      rec[0].entryType === 'function' &&
      typeof rec[0].duration === 'number' &&
      rec[0].duration >= 0
    );
  } finally {
    obs.disconnect();
  }
});

await runCheck('double_timerify_two_entries_names', async () => {
  function dtBase(n) {
    return n + 1;
  }
  const w1 = performance.timerify(dtBase);
  const w2 = performance.timerify(w1);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    const val = w2(4);
    await waitFor(rec, 2);
    const names = rec.map((e) => e.name).sort();
    return (
      val === 5 &&
      w2.name === 'timerified timerified dtBase' &&
      rec.length === 2 &&
      JSON.stringify(names) === JSON.stringify(['dtBase', 'timerified dtBase']) &&
      rec.every((e) => e.entryType === 'function')
    );
  } finally {
    obs.disconnect();
  }
});

await runCheck('disconnect_stops_future_delivery', async () => {
  function dtBase(n) {
    return n + 1;
  }
  const w1 = performance.timerify(dtBase);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  try {
    w1(1);
    w1(2);
    await waitFor(rec, 2);
    obs.disconnect();
    w1(3);
    w1(4);
    w1(5);
    await sleep(80);
    return rec.length === 2 && w1(10) === 11;
  } finally {
    obs.disconnect();
  }
});

await runCheck('two_observers_multicast_receive', async () => {
  function dtTarget(x) {
    return x * 10;
  }
  const w = performance.timerify(dtTarget);
  const arrA = [];
  const arrB = [];
  const obsA = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) arrA.push(e);
  });
  const obsB = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) arrB.push(e);
  });
  obsA.observe({ entryTypes: ['function'] });
  obsB.observe({ entryTypes: ['function'] });
  try {
    w(1);
    w(2);
    w(3);
    w(4);
    const t0 = Date.now();
    while ((arrA.length < 4 || arrB.length < 4) && Date.now() - t0 < 2000) {
      await sleep(20);
    }
    await sleep(40);
    const okA = arrA.every((e) => e.name === 'dtTarget' && e.entryType === 'function');
    const okB = arrB.every((e) => e.name === 'dtTarget' && e.entryType === 'function');
    return arrA.length === 4 && arrB.length === 4 && okA && okB;
  } finally {
    obsA.disconnect();
    obsB.disconnect();
  }
});

await runCheck('function_entry_type_filter_only', async () => {
  function dtFiltered(x) {
    return x + 5;
  }
  const w = performance.timerify(dtFiltered);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  let duringOk = false;
  try {
    performance.mark('dt_mark_a');
    performance.measure('dt_measure_a', { start: 'dt_mark_a' });
    w(1);
    w(2);
    await waitFor(rec, 2);
    duringOk =
      rec.length === 2 &&
      rec.every((e) => e.entryType === 'function' && e.name === 'dtFiltered') &&
      performance.getEntriesByName('dt_mark_a').length === 1;
  } finally {
    obs.disconnect();
    performance.clearMarks('dt_mark_a');
    performance.clearMeasures('dt_measure_a');
  }
  return duringOk && performance.getEntriesByName('dt_mark_a').length === 0;
});

await runCheck('measure_global_buffer_contrast', async () => {
  const mBefore = performance.getEntriesByType('measure').length;
  const fBefore = performance.getEntriesByType('function').length;
  function dtBufFn(x) {
    return x - 1;
  }
  const w = performance.timerify(dtBufFn);
  const rec = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) rec.push(e);
  });
  obs.observe({ entryTypes: ['function'] });
  let coreOk = false;
  let mvalTypeOk = false;
  try {
    performance.mark('dt_buf_start');
    const mval = performance.measure('dt_buf_span', { start: 'dt_buf_start' });
    mvalTypeOk = mval.entryType === 'measure' && mval.name === 'dt_buf_span';
    w(10);
    w(20);
    await waitFor(rec, 2);
    coreOk =
      rec.length === 2 &&
      performance.getEntriesByType('measure').length - mBefore === 1 &&
      performance.getEntriesByType('function').length - fBefore === 0;
  } finally {
    obs.disconnect();
    performance.clearMarks('dt_buf_start');
    performance.clearMeasures('dt_buf_span');
  }
  return coreOk && mvalTypeOk && performance.getEntriesByType('measure').length - mBefore === 0;
});

await runCheck('invalid_arg_error_code_exact', () => {
  const codes = [];
  for (const bad of [123, null, {}, undefined]) {
    try {
      performance.timerify(bad);
      codes.push('NO_ERR');
    } catch (e) {
      codes.push((e instanceof TypeError) + ':' + e.code);
    }
  }
  return codes.every((c) => c === 'true:ERR_INVALID_ARG_TYPE');
});

await runCheck('variadic_ref_and_arrow_names', () => {
  const arrowMul = (a, b) => a * b;
  const wArrow = performance.timerify(arrowMul);
  const tokenObj = { tag: 'T1' };
  const idWrap = performance.timerify(function dtPassRef(o) {
    return o;
  });
  const cntWrap = performance.timerify(function dtArgc() {
    return arguments.length;
  });
  return (
    wArrow.name === 'timerified arrowMul' &&
    wArrow(6, 7) === 42 &&
    idWrap(tokenObj) === tokenObj &&
    cntWrap(1, 'a', null, { k: 1 }, [5]) === 5
  );
});

if (results.length !== 10 || results.some(([, ok]) => ok !== true)) {
  for (const f of failures) console.error('CHECK_FAIL', f);
  process.exit(1);
}
for (const [key] of results) {
  console.log(key + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
raw_unwrapped_calls_not_observed=true
sync_throw_propagates_zero_entries=true
async_reject_still_emits_entry=true
double_timerify_two_entries_names=true
disconnect_stops_future_delivery=true
two_observers_multicast_receive=true
function_entry_type_filter_only=true
measure_global_buffer_contrast=true
invalid_arg_error_code_exact=true
variadic_ref_and_arrow_names=true
```

前三条把「谁被计时」以及「异常时计不计时」测出了非常鲜明的对比。`raw_unwrapped_calls_not_observed=true` 用一个内部计数器函数 `dtIncCount`（每调一次计数器加 1）验证：包装出 `wInc` 后挂上 observer，直接调用原始函数引用 4 次、再调用包装器 3 次，最终计数器精确为 **7**（证明 7 次函数体全都真实执行了），但 observer 只收到了 **3** 条计时条目且 `.name` 全为 `'dtIncCount'`、`entryType` 全为 `'function'`——直接调用未包装的原函数引用完全不触发打点，打点只挂在 `timerify` 返回的那个新函数对象上。工程上这意味着在库里给函数做了 「const w = timerify(fn)」 却没把调用方改去调 `w`，等于白包了一场。`sync_throw_propagates_zero_entries=true` 与 `async_reject_still_emits_entry=true` 这对结果更让人意外：同步函数 `dtThrowSync` 抛 `RangeError('BOOM_RANGE')` 时，包装器调用把原异常原样抛出（捕获到的是 `RangeError` 实例且 `message` 精确为 `BOOM_RANGE`），但 `await` 等待 80 毫秒让事件循环充分投递后，observer 收到条目数精确为 **0**——同步抛错的调用根本不产生计时条目！而 `async` 函数 `dtRejectAsync` 内部拒绝抛出 `TypeError('REJ_TYPE')` 时，`await wRej()` 在 `try/catch` 里正常捕获到 `TypeError` 且消息精确为 `REJ_TYPE`（全程 await 消费无未处理拒绝），observer 却精确收到了 **1** 条 `entryType` 为 `'function'`、`name` 为 `'dtRejectAsync'`、`duration` 为非负数字的条目。原因回到计时模型本身：`async` 函数被调用时**不会同步抛异常**，它立即返回一个 Promise 对象，包装器的这次同步调用是正常返回的，于是条目照常发出；而普通同步函数 throw 导致调用未能正常返回，条目就没有生成。所以用 `timerify` 做性能监控时同步失败请求会在耗时样本里「隐身」，失败率必须另配计数器统计；同时 `async` 函数那条条目的 `duration` 对应的是返回 Promise 前的同步包络，不是 Promise 拒绝前的完整异步时长。

第 4 到第 6 条研究包装叠加与 observer 生命周期。`double_timerify_two_entries_names=true` 对 「w1 = timerify(dtBase)」 再包一层 「w2 = timerify(w1)」：外层包装函数名精确是 `'timerified timerified dtBase'`（前缀叠加，底层就是取传入函数的 `.name` 拼上 `'timerified '`），`w2(4)` 返回正确结果 `5`，但**只调用了一次 `w2`**，observer 却收到了 **2** 条条目（两个条目 `entryType` 都是 `'function'`），把两条 `.name` 排序后精确等于数组 `['dtBase', 'timerified dtBase']`——内层包装器为 `dtBase` 记了一条名 `'dtBase'` 的条目，外层包装器又把内层包装器当成被测函数记了一条名 `'timerified dtBase'` 的条目！所以重复 `timerify` 不仅污染调用链，还会让每次调用产生双倍观测样本并出现两个不同的指标名，在框架封装时要防止「模块重复初始化导致二次 timerify」。`disconnect_stops_future_delivery=true` 验证先调用 2 次收满 2 条后调用 `obs.disconnect()`，再连续调用 3 次包装器并等 80 毫秒，接收数组长度仍停在 **2**——断开订阅后再也没有新条目投递；同时再调一次包装器 `w1(10)` 仍精确返回 `11`，说明 `disconnect` 只断开 observer 订阅，不影响包装函数本身继续正常执行。`two_observers_multicast_receive=true` 则证明多个 observer 之间是**广播订阅**而不是竞争消费：同时挂两个独立 observer `obsA` 和 `obsB` 订阅 `'function'` 类型，调用包装函数 4 次后 `arrA` 和 `arrB` 的长度**都是 4**，两边每条 `name` 都是 `'dtTarget'` 且 `entryType` 都是 `'function'`——每个活跃订阅者都会收到完整的一份副本，不存在先订阅的 observer 把条目抢走导致后订阅的收不到。

第 7、8 条把 `timerify` 与 `mark`/`measure` 的过滤和缓冲差异摆到同一张台面上。`function_entry_type_filter_only=true` 让 observer 只订阅 `entryTypes: ['function']`，然后在观测窗口内既执行 `performance.mark('dt_mark_a')` 和一次 `performance.measure`（按 `start` 起点测量），又调用两次包装函数：最终 observer 收到的精确是 **2** 条 `entryType` 全为 `'function'`、名字为 `'dtFiltered'` 的条目，`mark` 和 `measure` 条目被类型过滤完全挡在门外；但与此同时全局缓冲里 `performance.getEntriesByName('dt_mark_a').length` 是 **1**（`mark` 照常进入全局缓冲）。`finally` 里脚本除了 `obs.disconnect()` 还调用 `clearMarks('dt_mark_a')` 和 `clearMeasures('dt_measure_a')` 主动清理，清理后再次断言 `getEntriesByName('dt_mark_a').length` 归零——既验证过滤，也示范了测试不遗留全局缓冲状态的好习惯。`measure_global_buffer_contrast=true` 直接并排比较两个全局缓冲增量：同样一个窗口内做了 `mark` 加 `measure('dt_buf_span', ...)`（返回的条目对象 `entryType` 精确为 `'measure'`、`name` 精确为 `'dt_buf_span'`），同时调了两次 `timerify` 包装函数并收到 2 条 observer 条目，结果全局 `getEntriesByType('measure')` 的数量增量精确为 **1**（`measure` 落进全局缓冲了），而 `getEntriesByType('function')` 的增量精确为 **0**（`timerify` 依然只推 observer 不落缓冲）；`finally` 清理 `measure` 后缓冲增量也回到 0。顺带补充一条已实测的关联事实：如果把 observer 订阅改为同时包含 `'function'` 和 `'measure'` 两个类型的数组，`timerify` 的 `function` 条目和 `performance.measure` 的 `measure` 条目都会推给同一个回调（而纯 `mark` 条目仍不在订阅列表内）。

最后两条确认参数校验和函数签名透传的稳定性。`invalid_arg_error_code_exact=true` 循环测试四个非函数输入——数字 `123`、`null`、空对象 `{}` 和未定义值（等同于不传参）——每次 `performance.timerify` 都同步抛出 `TypeError`（`instanceof TypeError` 为真）且其 `.code` 属性精确为字符串 `'ERR_INVALID_ARG_TYPE'`，四个结果全部等于 `'true:ERR_INVALID_ARG_TYPE'`。在 Node.js 里写错误断言时，断言稳定的机器可读错误码 `err.code`（如 `ERR_INVALID_ARG_TYPE`）通常比断言整段英文错误提示消息更抗版本变动。`variadic_ref_and_arrow_names=true` 验证三个透传细节：箭头函数 「const arrowMul = (a, b) => a * b」 经变量赋值获得 JS 推断函数名 `'arrowMul'`，包装后 `wArrow.name` 精确为 `'timerified arrowMul'` 且 `wArrow(6, 7)` 返回 `42`；包装一个原样返回入参 `o` 的函数后传入对象 `tokenObj`，返回结果与入参做严格 「===」 相等为真（原样返回同一对象引用，包装器不做任何序列化或克隆）；最后用一个内部返回 `arguments.length` 的普通函数包装后传入 5 个混合类型参数（数字、字符串、`null`、对象、数组各一），调用结果精确为整数 **5**，说明任意数量、任意类型的实参都被完整转发给了原函数。

## 注意事项与适用边界

- `timerify` 条目只推送给订阅 `function` 类型的 observer，不进 `performance.getEntries()` 全局缓冲；不要用 `getEntriesByType` 事后查询。
- 条目 `entry.name` 是原函数名（不带前缀），而包装器 `wrapped.name` 带 `'timerified '` 前缀（匿名包装器尾部有空格）；按名字聚合指标时务必用条目上的 `entry.name`。
- `timerify` 只量同步调用包络：同步抛错的调用不产生计时条目，`async` 函数只量到返回 Promise 为止且不覆盖内部异步等待；测完整异步耗时用外层 `mark`/`measure` 包住 `await`。
- 等待 observer 异步回调时绝不能用同步死循环空转阻塞事件循环，要用带超时上限的 `await` 睡眠轮询并在 `finally` 里 `obs.disconnect()`；断言只写 `duration` 类型和非负区间。

