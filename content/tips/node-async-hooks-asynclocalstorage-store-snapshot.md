---
title: Node AsyncLocalStorage 上下文存储与快照捕获实测
slug: node-async-hooks-asynclocalstorage-store-snapshot
summary: 实测 AsyncLocalStorage 传播、enterWith、exit 与快照行为边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-15'
publishedAt: '2026-09-15'
tags:
- nodejs
- async-hooks
- asynclocalstorage
- context
---

Node.js 内置的 AsyncLocalStorage 能把请求编号、链路追踪标记等上下文对象穿透定时器、微任务和回调传递下去，但 run、enterWith、exit、disable 与静态 snapshot 的作用时机各有不同边界。

写 Node.js 服务端代码时，最烦人的一件事就是「隐式参数透传」：函数 A 接到请求生成了一个请求 ID，往下调了三层异步函数、中间隔了一个数据库回调或 setTimeout，到了最里面想打一行带请求 ID 的日志，如果不想每层函数签名都硬加一个参数，就需要一种跟着执行流走的上下文存储。node:async_hooks 里的 AsyncLocalStorage 就是为这件事设计的标准 API（本机版本 Node.js v26.13.1，Windows）。本篇不涉及 createHook 那套容易受内部资源编号顺序影响的底层钩子，全部围绕稳定公开的 AsyncLocalStorage API 做实机验证。最基本也最反直觉的第一课是：als.run(store, callback, ...args) 的上下文恢复时机是按「同步执行流」算的，而不是按「回调返回的 Promise 什么时候 resolve」算的！实测在 run 里启动一个定时器 Promise 后让同步回调直接返回，run 一返回外部立即读 getStore() 就已经恢复成 undefined；但那个在 run 内部诞生的异步链（不管是定时器、queueMicrotask 微任务还是 Promise.then）在整个后续生命周期里读到的始终都是传入的 store。同时 run 本身的返回值就是回调的返回值（回调返回 Promise 时 run 同步返回该 Promise，外层 await 完它之后外层上下文依然是外层原有的值，不会串成里面的 store），额外位置参数会原样透传给回调函数，嵌套 run 时内层 store 在内层回调里覆盖外层、内层结束后立即恢复外层、整条外层 run 结束后外部恢复为 undefined。理解「上下文绑定的是异步资源执行链而不是同步花括号作用域」，就能一下子看懂后面所有行为。

第二个容易把线上代码搞乱的是 enterWith、exit 和 disable 三个方法的非局部副作用。enterWith(store) 只把当前执行上下文里的 store 换成给定对象，它并不像 run 那样承诺「离开这段回调就恢复原样」：实测在一个普通同步函数里调用 enterWith，函数返回后 store 依然是刚放进去的对象，甚至过了 await 定时器之后再读仍然是它。而且它会顺着当前这条执行流继续往下游延伸——如果你像最随意的写法那样在模块顶层或公共入口里调一次 enterWith 而忘了清理，后面同一条执行流里所有无关代码、甚至事件监听器都会一直读到这个残留的 store（我们在探针里亲眼看到后续本应读到 undefined 的代码和定时器全读到了之前 enterWith 的标记）。在 run 内部调用 als.exit(callback) 则相反，它在 callback 执行期间把 store 临时屏蔽成 undefined（刚进去同步读是 undefined，exit 一返回外层 store 立刻恢复），而且在 exit 回调内部新启动的异步任务跨 await 之后依然读不到外层 store，适合临时切出当前上下文执行一段不希望继承请求标记的逻辑。disable() 则是对当前这个 AsyncLocalStorage 实例按下开关：调用瞬间 getStore() 立即变成 undefined；但实测有个非常容易被误判的细节——disable 之前已经排好队的异步任务不会被「追溯清空」，等它们的定时器稍后触发时读到的仍然是 disable 前捕获的 store，而 disable 之后在 run 外面新排的定时器读到的才是 undefined；并且 disable 并不是永久报废实例，之后再次调用 als.run 会重新启用传播并正常跨过 await 与微任务，run 结束后外部仍回到无 store 状态。另外每个 AsyncLocalStorage 实例彼此独立，禁用实例 x 不影响另一个实例 y 正常工作。

第三组关键事实涉及事件监听器、共享可变对象和 Node v26 的静态快照 API AsyncLocalStorage.snapshot。很多开发者默认「我在什么上下文里注册的 EventEmitter 监听器，监听器就该在什么上下文里跑」——实测完全不是这样：在 A 上下文里用 .on 注册的监听器，到 B 上下文里调用 emit 时监听器读到的是 B 上下文的 store，在没有任何上下文时 emit 监听器读到的就是 undefined，在 exit 屏蔽里 emit 读到的也是 undefined。原因在于 .on 只是把函数引用放进监听列表，执行哪个上下文取决于 emit 被调用时所处的执行上下文，除非你在注册时就用 run 或 snapshot 把回调包装起来。第二，als.run(store, ...) 传入的 store 对象是按引用直接使用的，AsyncLocalStorage 绝不会帮你深拷贝：如果两个并行任务故意或不小心传了同一个 store 对象进去，两边各自改属性都会改在同一个对象上（实测并发两路合计累加后共享对象的计数字段等于两边增量之和，且 store 引用相等判断为 true），需要每路独立数据时应该在 run 里各自新建对象字面量。最后看 snapshot：在 Node v26.13.1 里它是 AsyncLocalStorage 类上的静态方法（typeof 为 function），实例属性 als.snapshot 是 undefined，调用实例的 snapshot 方法直接抛 TypeError。正确用法是在目标上下文里调用 AsyncLocalStorage.snapshot() 得到一个闭包函数 snap，之后在上下文之外调用 snap(fn, ...args)：fn 执行时读到的是捕获时的 store、额外参数原样传给 fn、返回值原样交还给 snap 调用者，fn 是 async 函数时跨 await 也保持捕获的 store；snap 可以在外层没有任何上下文时调用，也可以嵌在另一个不同的 als.run 里调用（fn 内变成捕获的上下文，snap 返回后恢复外层那个 run 的上下文），同一个 snap 还能反复调用多次。最有价值的一个实测结论是：静态 AsyncLocalStorage.snapshot() 捕获的是「当前时刻所有处于活动状态的 AsyncLocalStorage 实例」的联合执行上下文——我们同时挂起两个独立实例 x 和 y 的 store 后捕获快照，之后在快照外面或另一个覆盖了 x 的新 run 里调用 snap，x 和 y 两个 store 都能同时被恢复成捕获时的值！这让它在把回调交接给第三方定时器、事件系统或跨库回调边界时特别好用，唯一要记住的还是 store 对象本身按引用共享，快照不会替你复制业务数据。

## 操作与核心参数

下面这段核心代码只使用 node:async_hooks、node:events 和 node:timers/promises 三个内置模块，在纯本地内存与小延时定时器里演示 AsyncLocalStorage 的核心用法，不联网、不开端口、不起子进程。前几行依次展示初始 store 为空、嵌套 run 覆盖与恢复序列、run 同步返回后外部恢复而内部异步链保留上下文，以及 EventEmitter 监听器看到 emit 时上下文的现象。

接着演示 als.exit 在回调内临时屏蔽上下文并在返回后恢复外层 store，再演示用静态 AsyncLocalStorage.snapshot 捕获上下文后在外部调用时的 store 恢复与参数透传，最后以两个并行分支各自等不同时长定时器的隔离结果收尾。所有输出都是固定英文标签加固定标记字符串，不打印耗时或时间戳，多轮运行 stdout 逐字节一致且 stderr 为空。

```javascript
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { setTimeout as tsleep } from 'node:timers/promises';

const als = new AsyncLocalStorage();
console.log('initial getStore():', String(als.getStore()));

const seq = [];
als.run({ id: 'outer' }, () => {
  seq.push(als.getStore().id);
  als.run({ id: 'inner' }, () => seq.push(als.getStore().id));
  seq.push(als.getStore().id);
});
seq.push(String(als.getStore()));
console.log('nested run lifecycle:', seq.join(' -> '));

let spawned;
als.run({ id: 'req-1' }, () => {
  spawned = tsleep(15).then(() => als.getStore()?.id);
});
console.log('sync outside right after run:', String(als.getStore()));
console.log('async continuation store after timer:', await spawned);

const seen = [];
const ee = new EventEmitter();
ee.on('req', () => seen.push(als.getStore()?.id ?? 'NONE'));
als.run({ id: 'emit-ctx' }, () => ee.emit('req'));
ee.emit('req');
console.log('EventEmitter listener stores:', seen.join(', '));

const exitInfo = als.run({ id: 'outer-ex' }, () => {
  const inside = als.exit(() => String(als.getStore()));
  return [inside, als.getStore().id];
});
console.log('exit masks then restores:', exitInfo.join(' -> '));

let snap;
als.run({ id: 'snap-ctx' }, () => {
  snap = AsyncLocalStorage.snapshot();
});
const r1 = snap((a, b) => `${als.getStore().id}|sum=${a + b}`, 10, 20);
console.log('snapshot outside later:', r1, '| outside after:', String(als.getStore()));

const par = { a: '', b: '' };
await Promise.all([
  als.run({ id: 'branchA' }, async () => { await tsleep(20); par.a = als.getStore()?.id; }),
  als.run({ id: 'branchB' }, async () => { await tsleep(10); par.b = als.getStore()?.id; }),
]);
console.log('parallel branches isolated:', par.a, par.b, '| outside:', String(als.getStore()));
```

| 本机实测上下文表现与边界 | 参数与返回语义 | 本机实测上下文表现与边界 |
|---|---|---|
| als.run 方法包裹执行上下文调用形式 | 传入 store、回调与透传参数并返回回调返回值 | 同步离开回调即恢复外层上下文，内部启动的异步链持续读到该 store |
| als.getStore 读取当前 store | 无参数返回当前上下文关联的 store 或 undefined | 未进入上下文或被 exit 屏蔽或 disable 后返回 undefined |
| als.enterWith 立即绑定方法 | 把当前执行上下文的 store 设为传入对象且不返回包装回调 | 同步代码块或函数返回后仍持续生效，直到后续 run 覆盖或 disable 清除 |
| als.exit 临时脱离当前上下文方法 | 在完全不携带当前 store 的上下文里运行回调并返回其结果 | 回调内同步与派生异步任务均读不到外层 store，返回后外层立即恢复 |
| als.disable 关闭实例跟踪方法 | 关闭当前实例的上下文跟踪并清除当前 store | 已排队的旧异步任务仍读旧 store；之后再次 run 可重新启用跨 await 传播 |
| AsyncLocalStorage.snapshot 静态方法 | 捕获当前全部活动实例上下文并返回可复用函数 | 调用快照函数时恢复捕获的 store 并透传参数和返回值，实例方法不存在 |

## 并发请求追踪与跨回调库上下文交接实战

设想你在写一个 Node.js 后端服务，需要给每个进来的请求分配一个 requestId 和起始信息，让整条异步调用链里打的业务日志都自动带上这个 ID，同时又不能让并发请求之间互相串号。最标准、最省心的做法就是给应用维护一个 AsyncLocalStorage 实例，在请求处理入口用 als.run 包起整个后续处理函数（把请求上下文对象作为 store 传入），而不是用 enterWith 在全局作用域随手一挂。实测两条并行分支各自用不同延时定时器交错执行、中间还穿插 Promise 微任务时，分支 A 收集到的轨迹数组每一步都是自己标记拼出来的序列、分支 B 收集到的也全部是 B 自己的序列，没有任何一次串话——因为每个 await、定时器回调和微任务恢复执行时，async_hooks 都把该执行资源链关联的 store 重新激活了。业务代码在写 async 处理函数时，推荐直接写成 await als.run(store, async () => { ... }) 的形式：run 会把内部 async 函数返回的 Promise 原样返回给你，外层 await 结束后外面读到的还是外层上下文（干净入口下就是 undefined），既不污染外层调用者，也不影响 run 内部那条链跨 await 和微任务继续读到 store。如果回调里抛了同步异常，异常也会原样向调用方抛出并在外部恢复上下文（实测捕获到的错误消息与抛出的完全一致、外部 getStore 恢复为 undefined），所以错误边界放在 run 外面用 try/catch 或 await 接 Promise 拒绝即可。

当你的上下文来源不是简单的 async 函数调用栈，而是事件驱动或第三方回调框架时，就要根据库的触发模型选对接口，这时 emit 时上下文和 snapshot 是两件顺手的工具。先说 EventEmitter：实测在一个上下文里 .on 注册的回调，到另一个上下文里 emit 时监听器读到的是 emit 时的 store，脱离上下文 emit 时读到的是 undefined；这在大多少业务里其实是好事（例如在请求 A 里订阅了一个全局事件总线，请求 A 处理过程中总线触发事件，监听器拿到请求 A 的上下文），但如果你注册的是长期常驻监听器，后面任何一个不带上下文的模块调用 emit 都会让监听器落到无 store 状态。对于「不管谁、什么时候 emit，这个特定监听器都应该在它当初那个固定上下文里运行」的需求，不要指望普通 .on 自动绑定上下文——在注册时用 AsyncLocalStorage.snapshot() 捕获当前执行上下文，然后用 snap(() => { 原处理逻辑 }) 包一层再传进 .on，就能把注册时的上下文固定下来；同理交接给第三方库的 setTimeout 风格回调、消息队列消费回调或 C 风格原生插件回调函数时，在上下文还活着的时候先 snapshot，把返回的 snap 函数传出去调用，比事后想办法补上下文可靠得多。读进阶代码时注意 snapshot 会同时恢复当时所有活动 ALS 实例的上下文，如果你的应用里同时用了多个 AsyncLocalStorage 实例（比如一个管链路追踪、一个管用户会话），一次 snapshot 就能把两套上下文一起完整带过去。

最后把三个容易在压测或复杂生命周期里惹祸的边界写进团队编码规范里。第一是严禁无清理地滥用 enterWith：实测 enterWith 设置完 store 后不会因为同步函数返回而失效，如果在顶层模块作用域或共享初始化函数里调用而不清理，后续同一条执行流上的无关逻辑会全部读到这个残留 store；确实需要用 enterWith 的场景（例如在某个事件入口回调里给后续同步触发的监听器链统一设上下文）要确保它处于独立的执行上下文内，并在合适的终点用 disable 或下一次 run 明确边界——别忘了 disable 只清它所属的那个 ALS 实例，别的实例不受影响。第二是 disable 的「非追溯性」与「可重新启用」特性：调用 disable 只能阻止之后新建的上下文关联，之前已经排进定时器队列或 Promise 链的回调触发时照样读得到旧 store，所以不要试图用「退出请求时调一下 disable」来当作安全隔离手段（把请求取消掉就别跑后续回调，应当在定时器回调里自己判断业务取消标志），它的用途主要是释放实例的跟踪开销或彻底停用该实例。第三是共享可变 store 的写冲突：als.run 传进去的 store 对象不会复制，如果用 snapshot 在十个不同时间点捕获同一个 store 引用再并发跑，或者在两个并行 run 里传同一个对象，所有分支改的都是同一个对象属性——store 里适合放请求只读元信息或每个分支自己 new 的独立累加器，需要分支隔离计数时务必让每个 run 传各自独立的对象字面量，实测两个分支共享同一对象并发累加后的最终值就是两边修改叠加的结果，没有任何按上下文隔离属性副本的魔法。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as tsleep } from 'node:timers/promises';

async function wrap(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

const checks = [
  ['initial_getstore_undefined', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    return als.getStore() === undefined;
  })],
  ['run_sets_and_restores_store', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const s = { id: 's1' };
    const inner = als.run(s, () => als.getStore());
    const ret = als.run(s, () => 'ret-ok');
    const outside = als.getStore();
    return inner === s && ret === 'ret-ok' && outside === undefined;
  })],
  ['run_forwards_extra_args', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const s = { id: 'args' };
    const r = als.run(s, (a, b) => [a, b, als.getStore() === s, a + b], 11, 31);
    return Array.isArray(r) && r[0] === 11 && r[1] === 31 && r[2] === true && r[3] === 42;
  })],
  ['nested_run_inner_overrides_restores', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const seq = [];
    als.run({ id: 'outer' }, () => {
      seq.push(als.getStore().id);
      als.run({ id: 'inner' }, () => seq.push(als.getStore().id));
      seq.push(als.getStore().id);
    });
    seq.push(String(als.getStore()));
    return JSON.stringify(seq) === '["outer","inner","outer","undefined"]';
  })],
  ['async_task_outlives_sync_run_callback', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    let p = null;
    als.run({ id: 's1' }, () => {
      p = tsleep(15).then(() => als.getStore()?.id);
    });
    const syncOutsideUndef = als.getStore() === undefined;
    const got = await p;
    return syncOutsideUndef && got === 's1' && als.getStore() === undefined;
  })],
  ['microtasks_and_timers_keep_store', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const seen = [];
    const pRun = als.run({ id: 'm' }, async () => {
      queueMicrotask(() => seen.push(als.getStore()?.id));
      await Promise.resolve().then(() => seen.push(als.getStore()?.id));
      await tsleep(15);
      seen.push(als.getStore()?.id);
      return 'done-async';
    });
    const ret = await pRun;
    return ret === 'done-async' && seen.length === 3 && seen.every((v) => v === 'm') && als.getStore() === undefined;
  })],
  ['enterwith_persists_beyond_sync_call', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    try {
      const sEw = { id: 'ew' };
      const enterFn = (st) => {
        als.enterWith(st);
        return 'entered';
      };
      const rv = enterFn(sEw);
      const afterSync = als.getStore() === sEw;
      await tsleep(10);
      const afterTimer = als.getStore() === sEw;
      als.disable();
      const afterDis = als.getStore() === undefined;
      return rv === 'entered' && afterSync && afterTimer && afterDis;
    } finally {
      als.disable();
    }
  })],
  ['exit_masks_and_async_exit_children', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const sOut = { id: 'outer-ex' };
    const syncOk = als.run(sOut, () => {
      const inExit = als.exit(() => als.getStore());
      const afterExit = als.getStore();
      return inExit === undefined && afterExit === sOut;
    });
    const p = als.run(sOut, () => als.exit(async () => {
      const s0 = als.getStore() === undefined;
      await tsleep(12);
      return s0 && als.getStore() === undefined;
    }));
    const asyncOk = await p;
    return syncOk === true && asyncOk === true && als.getStore() === undefined;
  })],
  ['parallel_async_contexts_isolated', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const traceA = [];
    const traceB = [];
    await Promise.all([
      als.run({ tag: 'A' }, async () => {
        for (let i = 0; i < 4; i++) {
          traceA.push(als.getStore().tag + i);
          await tsleep(i % 2 === 0 ? 15 : 5);
          traceA.push(als.getStore().tag + 'p' + i);
        }
      }),
      als.run({ tag: 'B' }, async () => {
        for (let i = 0; i < 4; i++) {
          await Promise.resolve();
          traceB.push(als.getStore().tag + i);
          await tsleep(i % 2 === 0 ? 5 : 20);
          traceB.push(als.getStore().tag + 'p' + i);
        }
      }),
    ]);
    const expA = ['A0', 'Ap0', 'A1', 'Ap1', 'A2', 'Ap2', 'A3', 'Ap3'];
    const expB = ['B0', 'Bp0', 'B1', 'Bp1', 'B2', 'Bp2', 'B3', 'Bp3'];
    return JSON.stringify(traceA) === JSON.stringify(expA)
      && JSON.stringify(traceB) === JSON.stringify(expB)
      && als.getStore() === undefined;
  })],
  ['run_throw_restores_context_and_rethrows', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    let msg = '';
    try {
      als.run({ id: 'err-ctx' }, () => {
        throw new Error('boom-xyz');
      });
    } catch (e) {
      msg = e.message;
    }
    return msg === 'boom-xyz' && als.getStore() === undefined;
  })],
];

const results = [];
for (const [key, fn] of checks) {
  results.push([key, await fn()]);
}

const failed = results.filter(([, v]) => v !== true).map(([k]) => k);
if (results.length !== 10 || failed.length > 0) {
  process.stderr.write('NODE_BASIC_FAIL: ' + failed.join(',') + '\n');
  process.exit(1);
}

for (const [k] of results) {
  process.stdout.write(`${k}=true\n`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
initial_getstore_undefined=true
run_sets_and_restores_store=true
run_forwards_extra_args=true
nested_run_inner_overrides_restores=true
async_task_outlives_sync_run_callback=true
microtasks_and_timers_keep_store=true
enterwith_persists_beyond_sync_call=true
exit_masks_and_async_exit_children=true
parallel_async_contexts_isolated=true
run_throw_restores_context_and_rethrows=true
```

![Node AsyncLocalStorage 上下文存储与快照捕获实测 终端实测输出截图](/images/node-async-hooks-asynclocalstorage-store-snapshot-output.png)

前四条验证 run 的基础作用域与传参契约。`initial_getstore_undefined=true` 确认新建 AsyncLocalStorage 实例在未进入任何上下文时 getStore 返回的就是 undefined，这也是后续判断「是否处于上下文内」的基准值。`run_sets_and_restores_store=true` 验证三件事：run 的回调里 getStore 用全等比较就是传入的同一个 store 引用（没有复制包装），回调 return 什么字符串 run 就原样返回什么（本例是固定标记字符串），而 run 一返回外部立即读 getStore 又变回 undefined。`run_forwards_extra_args=true` 检查 run 的剩余参数透传：除了第一个 store 参数和第二个回调函数之外多传的数字参数会按位置原样交给回调（本例传入两个整数在回调里相加得到 42 并作为 run 返回值取出，回调内 getStore 引用相等判断同时为 true），不需要手动用闭包包一层才能传参数。`nested_run_inner_overrides_restores=true` 把嵌套执行的顺序状态记录下来：外层 run 内先读到外层标记，进入内层 run 后读到内层标记，内层 run 同步返回后立刻恢复成外层标记，外层 run 结束后外部读到的字符串形式变回 undefined——序列严格等于外、内、外、undefined 四段拼接，说明 run 维护的是一个随调用栈嵌套与退出的上下文栈结构，同步嵌套时恢复时机非常确定。

第五、六条揭示「run 的同步恢复」与「异步链持续携带」这对核心关系。`async_task_outlives_sync_run_callback=true` 在 run 的回调里启动一个带 15 毫秒延时的定时器 Promise 并把读取 store 的结果挂在 then 上，但同步回调本身不等待它而是直接结束：紧接着 run 返回的下一行同步代码里检查外部 getStore 已经是 undefined，随后 await 那个定时器 Promise 拿到的结果却是 run 里设置的标记字符串，且 await 完之后外部 getStore 仍然是 undefined。这说明 run 恢复的是「调用点所在的当前同步执行上下文」，而 store 已经通过异步资源初始化传递给了内部创建的定时器链，两条线互不干扰。`microtasks_and_timers_keep_store=true` 把异步链扩展成微任务、定时器混合的真实组合：在 run 的 async 回调里同时排入一个 queueMicrotask、await 一个 Promise.then 微任务再 await 一个定时器 Promise，最后收集到的三处 store 标记全部是 run 传入的值，回调返回值字符串原样透传给 await 外部拿到的结果，外部上下文依然干净——证明队列微任务和原生 Promise 微任务以及计时器回调在这套机制下都能稳定继承上下文，不存在「宏任务能传微任务断链」之类担心。

第七、八、九条展示与 run 不同的三种控制方式。`enterwith_persists_beyond_sync_call=true` 在一个普通箭头函数里调 enterWith 并返回一个普通字符串，函数返回后立刻检查 getStore 已经是传入对象引用，接着 await 10 毫秒定时器之后再查 store 依然是同一个对象（证明跨同步块和异步恢复点持续生效，没有像 run 那样自动回弹），随后显式调用 disable 清理后 getStore 立刻回到 undefined（测试 finally 块也兜底调了 disable，保证后续断言不受残留影响）。`exit_masks_and_async_exit_children=true` 分成同步与异步两段：在 run 里调 als.exit，exit 回调内同步读 getStore 为 undefined 而 exit 返回后紧接着读恢复成外层 store 引用；同时在外层 run 中由 exit 包裹启动一个 async 回调并在其中 await 12 毫秒定时器，无论是 await 前还是 await 后读 store 都是 undefined，且 await 这个 async 结果回到外层后外部依然无 store——说明 exit 不只是一个同步 if 判断式的临时改值，而是真正在当前上下文位置切出了一个无 store 的分支上下文供后续派生异步任务继承。`parallel_async_contexts_isolated=true` 用两个并发 Promise.all 分支交错跑四步循环（各自推入微任务与不同长度定时器延时），两个分支各自只往自己的轨迹数组里追加数据，最终两个数组的 JSON 序列化结果与各自纯本标记构成的预期数组完全相等且外部 store 为 undefined——由于数组只由所属分支自己追加，即便机器负载抖动也只改变两个分支之间的交错时机，绝不会改变任何一个数组内部的元素顺序与 store 归属，断言在负载下依然稳定。

第十条 `run_throw_restores_context_and_rethrows=true` 检查异常路径下的上下文恢复：在 run 的回调里直接抛出一个带固定消息 boom-xyz 的 Error 对象，外层用 try/catch 捕获后检查捕获异常对象的 message 与抛出文本完全相同（没有被 async_hooks 包装成别的错误类型或吞掉），同时 catch 块里读取 getStore 已经恢复为 undefined。把十条基础断言放在一起就能画出一张清晰的心智图：run 适合有明确包裹边界的函数调用（同步或 async 函数皆可，内部异步链全程携带上下文、外部离开回调即恢复），getStore 随时读当前执行点的 store，多实例各自独立，store 对象按引用直接传递，遇到同步异常也能保证外部上下文恢复。

## 常见报错与排查对照

下表汇总使用 AsyncLocalStorage 时最常见的非预期现象、背后真实机制与对应的代码修正办法。排查上下文丢失或串话时，先确认监听或回调是在哪个上下文里被调用的（emit 时还是注册时），再检查是否误用了 enterWith 或共享了可变 store。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| run 返回后外部立刻读不到 store | run 只保证回调同步执行期及内部派生异步链的上下文 | 在 run 回调内部读取或启动异步任务，勿在 run 返回后外部找上下文 |
| 实例调用 snapshot 报 TypeError | snapshot 在 Node v26 是静态方法而非实例方法 | 改用 AsyncLocalStorage.snapshot 静态调用并接返回值函数 |
| 事件监听器没有读到注册时的上下文 | 普通 on 监听器在执行时看到的是 emit 触发点上下文 | 注册回调时用 snapshot 捕获并包装成恢复上下文的闭包 |
| enterWith 后后续无关代码都有该 store | enterWith 不在同步块或函数退出时自动恢复原上下文 | 限定使用范围及时用 run 或 disable 清理，入口优先用 run |
| disable 后旧定时器仍读到旧 store | disable 不追溯改写已经创建的异步资源关联的上下文 | 业务回调内自行检查取消状态，勿依赖 disable 取消已排任务 |
| 两个并行分支的数据互相串改属性 | 多次 run 传入同一个 store 对象引用而非深拷贝 | 每个分支在 run 时传入新建的独立对象字面量作 store |
| exit 内启动的任务跨 await 仍无 store | exit 上下文作用域同样传给内部新创建的异步资源链 | 把需要原 store 的逻辑移到 exit 回调外或改用 snapshot 包裹 |
| 误以为 disable 后实例永久失效 | disable 关闭当前跟踪但后续 run 能重新开启上下文传播 | 需要临时切换上下文用 run，确认不再复用实例时再 disable |

## disable 时序、跨实例快照与引用共享机制

进阶脚本用彼此独立的新 AsyncLocalStorage 实例分组隔离测试（避免 enterWith 或 disable 的残留串到下一组），深入十项稳定 API 的边界行为：disable 对已排队任务与新任务的区别、enterWith 与 run 的恢复顺序、多实例隔离与静态快照的多实例联合捕获能力。

同时验证 EventEmitter 在 exit 屏蔽下触发监听器的表现、共享 store 引用并发改写的结果、实例调用 snapshot 的报错类型、异步快照回调与嵌套覆盖恢复顺序，以及同一快照函数多次独立复用时的上下文恢复。

```javascript
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { setTimeout as tsleep } from 'node:timers/promises';

async function wrap(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

const checks = [
  ['adv_disable_keeps_prescheduled_drops_new', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    let pre = null;
    als.run({ id: 'pre' }, () => {
      pre = tsleep(20).then(() => als.getStore()?.id ?? 'NONE');
    });
    als.disable();
    const nowUndef = als.getStore() === undefined;
    const postOutside = tsleep(20).then(() => als.getStore()?.id ?? 'NONE');
    const postRun = als.run({ id: 'newrun' }, async () => {
      await tsleep(20);
      return als.getStore()?.id ?? 'NONE';
    });
    const vals = await Promise.all([pre, postOutside, postRun]);
    return nowUndef && JSON.stringify(vals) === '["pre","NONE","newrun"]' && als.getStore() === undefined;
  })],
  ['adv_enterwith_then_run_restores_enterwith', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    try {
      als.enterWith({ id: 's1' });
      const during = als.getStore()?.id;
      const inRun = als.run({ id: 's2' }, () => als.getStore()?.id);
      const afterRun = als.getStore()?.id;
      als.disable();
      const afterDis = als.getStore() === undefined;
      return JSON.stringify([during, inRun, afterRun, afterDis]) === '["s1","s2","s1",true]';
    } finally {
      als.disable();
    }
  })],
  ['adv_run_reenables_after_disable_across_await', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    als.run({ id: 'first' }, () => als.getStore());
    als.disable();
    const afterDisable = als.getStore() === undefined;
    const re = await als.run({ id: 're' }, async () => {
      await tsleep(12);
      const a = als.getStore()?.id;
      const b = await Promise.resolve().then(() => als.getStore()?.id);
      return [a, b];
    });
    return afterDisable && JSON.stringify(re) === '["re","re"]' && als.getStore() === undefined;
  })],
  ['adv_eventemitter_emit_time_context', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const ee = new EventEmitter();
    const seen = [];
    als.run({ id: 'reg-ctx' }, () => {
      ee.on('ping', (n) => seen.push((als.getStore()?.id ?? 'NONE') + ':' + n));
    });
    als.run({ id: 'emit-ctx' }, () => ee.emit('ping', 7));
    ee.emit('ping', 8);
    als.run({ id: 'emit2' }, () => ee.emit('ping', 9));
    als.run({ id: 'outer-ee' }, () => als.exit(() => ee.emit('ping', 10)));
    return JSON.stringify(seen) === '["emit-ctx:7","NONE:8","emit2:9","NONE:10"]' && als.getStore() === undefined;
  })],
  ['adv_store_shared_by_reference_mutation_visible', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const shared = { count: 0 };
    let refA = false;
    let refB = false;
    await Promise.all([
      als.run(shared, async () => {
        refA = als.getStore() === shared;
        shared.count += 5;
        await tsleep(10);
        shared.count += 1;
      }),
      als.run(shared, async () => {
        refB = als.getStore() === shared;
        shared.count += 6;
        await tsleep(15);
        shared.count += 2;
      }),
    ]);
    return refA && refB && shared.count === 14 && als.getStore() === undefined;
  })],
  ['adv_snapshot_static_only_typeerror_on_instance', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const staticFn = typeof AsyncLocalStorage.snapshot === 'function';
    const instUndef = typeof als.snapshot === 'undefined';
    let typeErr = false;
    try {
      als.snapshot();
    } catch (e) {
      typeErr = e instanceof TypeError;
    }
    return staticFn && instUndef && typeErr;
  })],
  ['adv_snapshot_restores_store_args_return', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const capStore = { id: 'cap-ctx', tag: 'S' };
    let snap = null;
    als.run(capStore, () => {
      snap = AsyncLocalStorage.snapshot();
    });
    const beforeUndef = als.getStore() === undefined;
    const r1 = snap((a, b) => ({ same: als.getStore() === capStore, sum: a + b, tag: als.getStore().tag }), 10, 20);
    const r2 = snap((x) => x * 2, 21);
    const afterUndef = als.getStore() === undefined;
    return beforeUndef && afterUndef && typeof snap === 'function'
      && r1.same === true && r1.sum === 30 && r1.tag === 'S' && r2 === 42;
  })],
  ['adv_snapshot_async_await_and_overrides_context', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    let snap = null;
    als.run({ id: 'cap-ctx' }, () => {
      snap = AsyncLocalStorage.snapshot();
    });
    const rAsync = await snap(async (n) => {
      await tsleep(12);
      return [als.getStore()?.id, n * 2];
    }, 21);
    const rInOther = als.run({ id: 'other-ctx' }, () => {
      const b4 = als.getStore()?.id;
      const v = snap(() => als.getStore()?.id);
      const after = als.getStore()?.id;
      return [b4, v, after];
    });
    return JSON.stringify(rAsync) === '["cap-ctx",42]'
      && JSON.stringify(rInOther) === '["other-ctx","cap-ctx","other-ctx"]'
      && als.getStore() === undefined;
  })],
  ['adv_snapshot_captures_multiple_als_instances', () => wrap(async () => {
    const x = new AsyncLocalStorage();
    const y = new AsyncLocalStorage();
    let snap = null;
    let indepOk = false;
    x.run({ id: 'x1' }, () => {
      const yUndefBefore = y.getStore() === undefined;
      y.run({ id: 'y1' }, () => {
        indepOk = yUndefBefore && x.getStore()?.id === 'x1' && y.getStore()?.id === 'y1';
        snap = AsyncLocalStorage.snapshot();
      });
      const yUndefAfter = y.getStore() === undefined;
      indepOk = indepOk && yUndefAfter;
    });
    const rOut = snap(() => [x.getStore()?.id, y.getStore()?.id]);
    const rInX2 = x.run({ id: 'x2' }, () => snap(() => [x.getStore()?.id, y.getStore()?.id]));
    const outClean = x.getStore() === undefined && y.getStore() === undefined;
    x.disable();
    const yStillWorks = y.run({ id: 'y2' }, () => y.getStore()?.id);
    return indepOk
      && JSON.stringify(rOut) === '["x1","y1"]'
      && JSON.stringify(rInX2) === '["x1","y1"]'
      && outClean
      && yStillWorks === 'y2';
  })],
  ['adv_snapshot_reusable_independent_calls', () => wrap(async () => {
    const als = new AsyncLocalStorage();
    const st = { label: 'S1' };
    let snap = null;
    als.run(st, () => {
      snap = AsyncLocalStorage.snapshot();
    });
    const out1 = snap((v) => `${als.getStore().label}:${v}`, 'a');
    const clean1 = als.getStore() === undefined;
    const insideRun2 = als.run({ id: 'another' }, () => {
      const call2 = snap((v) => `${als.getStore().label}:${v}`, 'b');
      const restored = als.getStore()?.id;
      return [call2, restored];
    });
    const out3 = snap((v) => `${als.getStore().label}:${v}`, 'c');
    const cleanEnd = als.getStore() === undefined;
    return out1 === 'S1:a' && clean1
      && JSON.stringify(insideRun2) === '["S1:b","another"]'
      && out3 === 'S1:c' && cleanEnd;
  })],
];

const results = [];
for (const [key, fn] of checks) {
  results.push([key, await fn()]);
}

const failed = results.filter(([, v]) => v !== true).map(([k]) => k);
if (results.length !== 10 || failed.length > 0) {
  process.stderr.write('NODE_ADV_FAIL: ' + failed.join(',') + '\n');
  process.exit(1);
}

for (const [k] of results) {
  process.stdout.write(`${k}=true\n`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_disable_keeps_prescheduled_drops_new=true
adv_enterwith_then_run_restores_enterwith=true
adv_run_reenables_after_disable_across_await=true
adv_eventemitter_emit_time_context=true
adv_store_shared_by_reference_mutation_visible=true
adv_snapshot_static_only_typeerror_on_instance=true
adv_snapshot_restores_store_args_return=true
adv_snapshot_async_await_and_overrides_context=true
adv_snapshot_captures_multiple_als_instances=true
adv_snapshot_reusable_independent_calls=true
```

前三条把 disable、enterWith 与 run 的交互时序讲透。`adv_disable_keeps_prescheduled_drops_new=true` 在一个刚排好 20 毫秒定时器任务的 run 之后立刻调用 disable：此刻同步读 getStore 已经是 undefined，紧接着做三件事并发等待——disable 前已排队的旧定时器回调触发时读 store 仍得到旧标记 pre；disable 之后在 run 外面新排的定时器回调读到的是无 store 占位标记 NONE；disable 后重新调用 run 包住的异步函数跨 20 毫秒 await 后读到的是新 run 的标记 newrun。三个结果按顺序拼出的 JSON 恰好对应 pre、NONE、newrun，且全部落定后外部 getStore 仍为 undefined——这组三元组把「disable 不追溯、能重开、新外部任务无上下文」三件事同时证明。`adv_enterwith_then_run_restores_enterwith=true` 测 enterWith 之后再嵌套 run 的恢复目标：先 enterWith 设 s1 后读为 s1，接着 run 进 s2 回调里读为 s2，但 run 返回后读到的不是 undefined 而是 s1——因为 run 总是恢复到「进入 run 之前那一刻的当前 store」，哪怕这个先前的 store 是 enterWith 留下来的！最后调 disable 才把 s1 也清掉变成 undefined，四步布尔与字符串数组精确匹配 s1、s2、s1、true。`adv_run_reenables_after_disable_across_await=true` 进一步验证 disable 后的重新启用跨异步链稳定：实例被 disable 后同步 getStore 为 undefined，再用 als.run 启动 async 回调并在里面先 await 定时器再 await 一个 Promise.then 微任务，两个恢复点读到的标记都是 re，而外层 await 整个 run 返回的 Promise 之后外部 getStore 依旧是 undefined——重启用后的实例和从未 disable 过的实例在 run 行为上完全一致。

第四、五、六条聚焦事件系统、引用语义与方法存在性。`adv_eventemitter_emit_time_context=true` 在监听器内部收集 store 标记：监听器本身是在 reg-ctx 上下文里注册的，随后四次触发分别发生在 emit-ctx 的 run 里、完全无上下文的顶层、emit2 的 run 里、以及外层 run 内套一层 als.exit 的屏蔽环境里——收集到的四个字符串严格依次为 emit-ctx 配参数 7、NONE 配参数 8、emit2 配参数 9、NONE 配参数 10。第三和第四次证明连 exit 屏蔽下 emit 监听器都只看到触发点的无上下文状态，注册时的上下文对普通监听器执行环境完全没有约束力。`adv_store_shared_by_reference_mutation_visible=true` 让两个并行 run 故意传入同一个对象引用 shared：两个分支内部各自检查 getStore 与 shared 的引用全等均为 true，然后分支 A 在定时器前后分别加 5 和加 1，分支 B 在不同长度定时器前后分别加 6 和加 2，全部完成后 shared.count 精确等于 14（即 5 加 1 加 6 加 2 的总和，JS 单线程同步累加语句之间没有半句交错），外部 store 仍为 undefined。这直接证明 store 既没有深拷贝也没有按分支做属性隔离代理。`adv_snapshot_static_only_typeerror_on_instance=true` 钉死 API 形态：类上的 AsyncLocalStorage.snapshot 静态属性 typeof 为 function，实例上的 als.snapshot 属性 typeof 为 undefined，真正尝试调用 als.snapshot 括号时抛出的异常经 instanceof TypeError 判定为真——写封装工具时若收到别人传进来的可能是实例也可能是类对象的东西，调用快照前应该检查并调用类静态方法而不是盲调实例方法。

第七、八条检验 snapshot 的上下文恢复、参数返回值透传和嵌套优先级。`adv_snapshot_restores_store_args_return=true` 先在带标记对象 capStore 的 run 里通过静态 snapshot 拿到快照函数（确认 typeof snap 为 function），随后在没有任何上下文的外部先后调用两次：第一次传一个带两个参数的普通回调和数字 10、20，回调返回一个对象包含「getStore 与 capStore 引用全等比较结果（true）」「两参数相加结果（30）」「store 上自定义字段值」，全部吻合预期；第二次传一个做乘 2 运算的单参函数和 21，snap 直接返回 42 数值（证明 snap 的返回值就是内部回调的返回值，不用包 then 也能同步拿到同步结果）；调用 snap 之前和之后两次检查外部 getStore 都是 undefined，说明快照函数内部临时进入捕获上下文、执行完干净退出，不会在调用方留下上下文残留。`adv_snapshot_async_await_and_overrides_context=true` 再推进两层难度：第一，把一个 async 函数交给 snap 并传入 21，函数内部先 await 12 毫秒定时器再返回包含 getStore 标记和参数乘 2 结果的数组，外部 await snap 拿到解析值精确等于捕获标记加 42——异步回调传给快照函数同样跨 await 保持捕获上下文；第二，在一个当前 store 为 other-ctx 的 als.run 里调用同一个 snap（回调里读标记为 cap-ctx），记录调用 snap 前、snap 回调内、snap 返回后三个位置读到的标记，结果是 other-ctx、cap-ctx、other-ctx 三段依次排列——快照函数就像一个嵌套 run，进去时覆盖当前上下文为捕获上下文，出来时恢复被打断的外层 run 上下文。

最后两条展示静态快照独有的跨实例能力与可复用性。`adv_snapshot_captures_multiple_als_instances=true` 同时使用两个完全独立的实例 x 和 y：在 x.run 里先确认 y 的 getStore 仍是 undefined（证明实例间默认互不串扰），随后在 y.run 里确认此刻 x 为 x1 而 y 为 y1 时调用静态 AsyncLocalStorage.snapshot() 捕获快照，退出内层 y.run 后再次确认 y 已恢复 undefined 而 x 仍为 x1（实例间上下文叠加互不破坏）。接着在上下文外调用这个快照函数，回调里同时读 x 和 y 的 store 标记，得到数组 x1、y1——两个不同实例的 store 被一次性同时恢复了！再把同一个快照函数放进一个新的 x.run（新标记 x2）里调用，快照回调里读到的依然是捕获时的 x1、y1 而不是当前的 x2 加旧 y——快照恢复的是完整的多实例上下文组合，新外层 x 上下文只在 snap 执行期间被替换、离开 snap 后恢复。最后对实例 x 调 disable，再对另一个实例 y 调 run 仍能正常读到新标记 y2，且 x、y 外部原本都保持干净，证明实例间关闭与启用互不影响。`adv_snapshot_reusable_independent_calls=true` 验证同一个快照函数的多次复用：捕获一个带 label 字段为 S1 的 store 后，第一次在外部调 snap 传 a 得到拼接结果 S1 加 a 且外部 store 随即恢复 undefined；第二次在一个当前 store 为 another 的新 run 里调 snap 传 b，内部得到 S1 加 b，而 snap 返回后同一行后续代码读到的 store 标记恢复为 another；第三次再回外部调 snap 传 c 得到 S1 加 c 且外部依然干净。三次独立调用结果互不污染、每次调用都能正确嵌套恢复宿主上下文，这使快照函数非常适合作为可重复调用的上下文桥接器缓存起来交给外部回调系统——只要记得桥接器恢复的是同一个 store 引用，业务只读字段放心共享即可。

## 注意事项与适用边界

- store 对象按引用传入且不深拷贝：同一对象被多个 run 或同一快照函数的多次调用共享时，任何分支对其属性的修改都会互相可见，并发写场景请每个上下文各传新对象。
- enterWith 没有离开回调自动恢复语义，会顺着当前执行上下文持续生效到后续无关代码；在模块顶层或公共同步函数里使用后若忘记清理，后续任务与监听器都会读到残留 store。
- EventEmitter 普通 .on 监听器看到的是 emit 触发时所在上下文而不是注册时上下文；若需要固定绑定注册时上下文，请在注册时用静态 snapshot 包装回调函数。
- 本机结论基于 Node.js v26.13.1 的 AsyncLocalStorage 公开 API；不同 Node 大版本之间异步钩子与上下文传播的内部实现可能演进，升级运行时后应在 CI 重跑边界断言。

