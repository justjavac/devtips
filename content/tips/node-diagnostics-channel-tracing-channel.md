---
title: diagnostics_channel 订阅与追踪阶段时序实测
slug: node-diagnostics-channel-tracing-channel
summary: 诊断订阅同步执行，订阅者抛错走未捕获异常流而非抛回 publish 调用方。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-03'
publishedAt: '2026-09-03'
tags:
- nodejs
- observability
- tracing
- apm
---

node:diagnostics_channel 是 Node.js 内置的进程内命名诊断事件总线，TracingChannel 又在它之上封装了同步与异步函数调用的生命周期追踪，弄清它的同步派发、引用退订、子通道顺序和订阅者异常去向，才能安全地写 APM 监控与性能探针。

基础通道 Channel 按频道名获取，同名多次获取返回同一个单例对象；订阅回调在调用 publish 的同一调用栈里按订阅先后同步执行，publish 总返回 undefined。模块顶层还提供按名字操作的 subscribe、unsubscribe、hasSubscribers 便捷函数，操作的就是同一条命名通道。但有两个反直觉细节：回调固定收到消息与频道名两个实参；unsubscribe 只有真正移除活跃订阅才返回 true，重复退订或未订阅函数返回 false，且必须传原函数引用才匹配。

最容易在生产捅娄子的是订阅者抛异常的去向：实测它不会在 publish 那一行被发布方 try/catch 抓到，也不会变成普通 warning 事件，而是进入进程未捕获异常事件流。有 uncaughtException 处理器时进程可以不退出，但该订阅者不会自动退订，下次发布还会再抛；只有 uncaughtExceptionMonitor 而没有普通异常处理器时，进程照样以退出码 1 崩溃。另外 TracingChannel 不导出同名大写类构造器，只能用同名小写工厂函数创建实例。

本篇在 Node.js v26.13.1 上完成了全部实测，并一次性订阅 start、end、asyncStart、asyncEnd、error 全部五个阶段键测出了完整时序——很多教程只订三个子通道，漏掉了异步路径首尾通知的插入位置。涉及订阅者抛错的破坏性实验全部放进加 --no-warnings 的隔离子 Node 进程执行，父进程用内存缓冲接住子进程标准输出与标准错误，主脚本自身绝不注册会抛错的订阅者，保证 stderr 始终为空且多轮输出逐字节一致。

## 操作与核心参数

下面代码演示同名 channel 单例、同步 FIFO 顺序与第二个回调参数（第二订阅者拼入频道名比对结果，故事件串含 s2:hi:true），以及引用传递、退订先 true 后 false 与清理状态。随后订阅追踪器全部五个阶段键，跑同步成功、同步抛错与异步 resolve，打印返回值和阶段序列；异步函数只做乘法未插入额外标记，故序列直接由阶段名组成。

```javascript
import dc from 'node:diagnostics_channel';

const name = 'core.demo.alpha';
const ch1 = dc.channel(name);
const ch2 = dc.channel(name);
console.log('same_channel_singleton:', ch1 === ch2);
const evs = [];
const s1 = (m) => { evs.push('s1:' + m); };
const s2 = (m, chName) => { evs.push('s2:' + m + ':' + (chName === name)); };
ch1.subscribe(s1);
ch1.subscribe(s2);
const pubRet = ch1.publish('hi');
evs.push('after_publish');
console.log('sync_fifo_events:', evs.join(' -> '));
console.log('publish_returns_undefined:', pubRet === undefined);
const shared = { tag: 'obj9' };
let refSame = false;
const rFn = (m) => { refSame = m === shared; };
ch1.subscribe(rFn);
ch1.publish(shared);
ch1.unsubscribe(rFn);
const u1 = ch1.unsubscribe(s1);
ch1.unsubscribe(s2);
console.log('object_ref_identity:', refSame);
console.log('unsub_true_then_false:', u1, ch1.unsubscribe(s1));
console.log('has_subscribers_clean:', ch1.hasSubscribers);
const tc = dc.tracingChannel('core.demo.tc');
const sev = [];
const handlers = {};
for (const k of ['start', 'end', 'asyncStart', 'asyncEnd', 'error']) {
  handlers[k] = () => { sev.push(k); };
}
tc.subscribe(handlers);
const syncRet = tc.traceSync((a, b) => { sev.push('body'); return a + b + 1; }, { tag: 'c' }, null, 3, 4);
console.log('trace_sync_seq:', syncRet, sev.join(','));
sev.length = 0;
let caught = '';
try {
  tc.traceSync(() => { throw new Error('BOOM_1'); }, {}, null);
} catch (e) {
  caught = e.message;
}
console.log('trace_sync_throw_seq:', caught, sev.join(','));
sev.length = 0;
const pVal = await tc.tracePromise(async (x) => x * 2, { t: 1 }, null, 21);
console.log('trace_promise_seq:', pVal, sev.join(','));
tc.unsubscribe(handlers);
```

| 实测返回值与时序边界 | 类型与核心语义 | 实测返回值与时序边界 |
|---|---|---|
| `channel(name)` 方法获取同名频道实例 | 按名字返回全局共享的同一个 Channel 实例 | 同名两次获取引用全等，name 属性为频道名且默认无订阅者 |
| `subscribe` 与 `publish` 订阅发布方法 | 订阅注册回调函数，发布向当前订阅者同步广播载荷 | publish 同步按订阅先后执行且返回 undefined，subscribe 也返回 undefined |
| `unsubscribe` 退订方法返回值语义 | 按函数对象引用移除该频道上的指定订阅回调 | 实际退掉订阅返回 true，重复退订或未订阅过的函数引用返回 false |
| `dc` 模块级按通道名订阅退订便捷函数 | subscribe、unsubscribe、hasSubscribers 接收频道名字符串 | 作用在 channel(name) 同一频道上，名字传错时退订返回 false 且原订阅不动 |
| `hasSubscribers` 布尔状态属性与方法 | 实例上为布尔属性，模块级为按名查询的布尔函数 | 还有任一订阅者时保持 true，最后一个退订后变回 false |
| `tracingChannel` 工厂函数与五子通道 | 小写工厂返回含五个子通道属性的追踪封装对象 | 大写类名未导出；五子通道为 start、end、asyncStart、asyncEnd、error |
| `traceSync` 与 `tracePromise` 包裹执行 | 透传参数、绑定 this、返回原结果并触发生命周期子通道 | 同步异常触发 error 后仍触发 end；异步拒绝顺序为 end 后 error 再异步首尾 |

## APM 探针无侵入采集接口耗时与异常

假设你在给一个 Node.js 后端服务写一套轻量级 APM 性能与错误监控探针：框架层和 ORM 调用点本身已经埋好了诊断频道或准备用 TracingChannel 包裹关键同步/异步函数，而你的监控插件不能改动业务函数的任何输入、返回和异常契约，更不能因为统计指标里某个字段意外抛错就把正在处理用户请求的主进程搞挂。这正是 diagnostics_channel 设计的典型场景——业务方只负责在频道上 publish 或调用 traceSync、tracePromise 执行原函数，监控方作为独立订阅者挂上去采集指标，双方通过模块解耦，插件甚至可以在运行时动态装卸。

按 TracingChannel 封装函数时，业务侧的使用姿势很简单：把你原本的函数作为第一个参数传给 traceSync 或 tracePromise，第二个参数传一个上下文对象（用来携带 traceId、方法名等元数据，五个阶段回调收到的都是这同一个上下文对象引用），第三个参数传原函数需要的 this 绑定对象，剩下的参数原样透传给原函数。实测同步路径会把原函数返回值原封不动交回给调用方（示例 3 和 4 相加再加 1 得到 8），函数内抛错时也会把原 Error 对象引用重新抛给业务调用方的 catch，而不是包成别的错误；异步路径 resolve 值原样透传，reject 的错误对象引用也原样交回 await 处的 catch。因此业务代码的外部契约完全不变。

监控订阅侧则要守住四条铁律。第一，回调体第一行就包自己的 try/catch，把任何指标解析、标签提取或直方图上报里的异常全部在订阅者内部吞掉或转成受控日志——绝不能让异常逃逸回总线，原因上面已经说过：发布方抓不到它，监控监视器也拦不住进程退出。第二，订阅回调保持轻量非阻塞：publish 是同步广播，回调里做重 CPU 计算或同步磁盘 IO 会直接拖慢每一个调用被测函数的业务线程。第三，把五个阶段处理器收在同一个普通对象里统一传给 tc.subscribe，插件卸载或测试结束时把同一个对象（或持有相同函数引用的新包装对象）传给 tc.unsubscribe 一次清干净，避免重复热加载时订阅叠加导致指标翻倍。第四，不要原地修改回调收到的上下文或消息对象，需要加派生字段时自己浅拷贝一份再算，避免影响排在后面的其他监控插件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import dc from 'node:diagnostics_channel';

function safe(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

async function safeAsync(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

const c01 = safe(() => {
  const keys = Object.keys(dc).sort().join(',');
  return keys === 'BoundedChannel,Channel,boundedChannel,channel,hasSubscribers,subscribe,tracingChannel,unsubscribe'
    && typeof dc.tracingChannel === 'function'
    && typeof dc.TracingChannel === 'undefined'
    && typeof dc.subscribe === 'function'
    && typeof dc.unsubscribe === 'function'
    && typeof dc.hasSubscribers === 'function';
});

const c02 = safe(() => {
  const name = 'dt.basic.b02';
  const a = dc.channel(name);
  const b = dc.channel(name);
  return a === b
    && a.name === name
    && typeof a.hasSubscribers === 'boolean'
    && a.hasSubscribers === false
    && typeof a.subscribe === 'function'
    && typeof a.unsubscribe === 'function'
    && typeof a.publish === 'function';
});

const c03 = safe(() => {
  const modName = 'dt.basic.mod03';
  const otherName = 'dt.basic.mod03_other';
  const got = [];
  const fn = (msg) => { got.push(msg); };
  const subRet = dc.subscribe(modName, fn);
  const has1 = dc.hasSubscribers(modName) && dc.channel(modName).hasSubscribers;
  dc.channel(modName).publish('M1');
  const wrongUnsub = dc.unsubscribe(otherName, fn);
  const stillAfterWrong = dc.hasSubscribers(modName);
  const rightUnsub = dc.unsubscribe(modName, fn);
  const hasAfter = dc.hasSubscribers(modName) || dc.channel(modName).hasSubscribers;
  const repeatUnsub = dc.unsubscribe(modName, fn);
  return subRet === undefined
    && has1 === true
    && got.length === 1
    && got[0] === 'M1'
    && wrongUnsub === false
    && stillAfterWrong === true
    && rightUnsub === true
    && typeof rightUnsub === 'boolean'
    && hasAfter === false
    && repeatUnsub === false;
});

const c04 = safe(() => {
  const ch = dc.channel('dt.basic.b04');
  const r1 = ch.publish({ x: 1 });
  const r2 = ch.publish('plain_str');
  const r3 = ch.publish();
  return r1 === undefined && r2 === undefined && r3 === undefined && ch.hasSubscribers === false;
});

const c05 = await safeAsync(async () => {
  const name = 'dt.basic.b05';
  const ch = dc.channel(name);
  const events = [];
  const s1 = () => { events.push('s1:P1'); queueMicrotask(() => events.push('micro_from_s1')); };
  const s2 = () => { events.push('s2:P1'); };
  ch.subscribe(s1);
  ch.subscribe(s2);
  try {
    events.length = 0;
    const pubRet = ch.publish('P1');
    events.push('after_publish_line');
    const syncSeq = events.join(' -> ');
    await new Promise((r) => setImmediate(r));
    const laterSeq = events.join(' -> ');
    return pubRet === undefined
      && syncSeq === 's1:P1 -> s2:P1 -> after_publish_line'
      && laterSeq === 's1:P1 -> s2:P1 -> after_publish_line -> micro_from_s1'
      && ch.hasSubscribers === true
      && dc.hasSubscribers(name) === true;
  } finally {
    ch.unsubscribe(s1);
    ch.unsubscribe(s2);
  }
});

const c06 = safe(() => {
  const ch = dc.channel('dt.basic.b06');
  const events = [];
  const s1 = (m) => { events.push('s1:' + m); };
  const s2 = (m) => { events.push('s2:' + m); };
  const neverFn = () => {};
  ch.subscribe(s1);
  ch.subscribe(s2);
  const u1 = ch.unsubscribe(s1);
  ch.publish('P2');
  const evAfter1 = events.join(',');
  const stillSub = ch.hasSubscribers;
  const u2 = ch.unsubscribe(s2);
  const noneLeft = ch.hasSubscribers === false;
  const uAgain = ch.unsubscribe(s2);
  const uNever = ch.unsubscribe(neverFn);
  return u1 === true && u2 === true && typeof u1 === 'boolean' && evAfter1 === 's2:P2' && stillSub === true && noneLeft && uAgain === false && uNever === false;
});

const c07 = safe(() => {
  const ch = dc.channel('dt.basic.b07');
  const makeFn = () => () => {};
  const f1 = makeFn();
  ch.subscribe(f1);
  const wrongRefRet = ch.unsubscribe(makeFn());
  const stillSub = ch.hasSubscribers;
  const rightRefRet = ch.unsubscribe(f1);
  return wrongRefRet === false && stillSub === true && rightRefRet === true && ch.hasSubscribers === false;
});

const c08 = safe(() => {
  const ch = dc.channel('dt.basic.b08');
  let numGot = null;
  const hNum = (m) => { numGot = m; };
  ch.subscribe(hNum);
  const rNum = ch.publish(123);
  ch.unsubscribe(hNum);

  const shared = { tag: 'obj9' };
  const refs = [];
  const h1 = (m) => { refs.push(m); };
  const h2 = (m) => { refs.push(m); };
  ch.subscribe(h1);
  ch.subscribe(h2);
  const rObj = ch.publish(shared);
  ch.unsubscribe(h1);
  ch.unsubscribe(h2);
  return numGot === 123 && rNum === undefined && rObj === undefined && refs.length === 2 && refs[0] === shared && refs[1] === shared && ch.hasSubscribers === false;
});

const c09 = safe(() => {
  const name = 'dt.basic.b09';
  const ch = dc.channel(name);
  const calls = [];
  const h = (...args) => { calls.push(args); };
  ch.subscribe(h);
  ch.publish({ a: 1 });
  ch.publish();
  ch.unsubscribe(h);
  const [a0, a1] = calls;
  return calls.length === 2
    && a0.length === 2
    && a0[1] === name
    && typeof a0[1] === 'string'
    && a1.length === 2
    && a1[0] === undefined
    && a1[1] === name
    && ch.hasSubscribers === false;
});

const c10 = safe(() => {
  const ch = dc.channel('dt.basic.b10');
  const shared = { count: 1 };
  let seenBySecond = -1;
  const h1 = (o) => { o.count = 42; };
  const h2 = (o) => { seenBySecond = o.count; };
  ch.subscribe(h1);
  ch.subscribe(h2);
  ch.publish(shared);
  ch.unsubscribe(h1);
  ch.unsubscribe(h2);
  return shared.count === 42 && seenBySecond === 42 && ch.hasSubscribers === false;
});

const results = [
  ['module_exports_surface_and_types', c01],
  ['named_channel_singleton_and_name_prop', c02],
  ['module_subscribe_unsubscribe_by_name', c03],
  ['publish_before_subscribe_noop_undefined', c04],
  ['publish_synchronous_fifo_order', c05],
  ['unsubscribe_by_reference_and_boolean_return', c06],
  ['unsubscribe_requires_same_function_reference', c07],
  ['payload_primitive_and_object_identity', c08],
  ['callback_receives_two_args_msg_and_channel_name', c09],
  ['shared_payload_mutation_visible_to_next_sub', c10],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.stderr.write('NODE_BASIC_FAIL ' + JSON.stringify(results.map(([k, v]) => [k, v])) + '\n');
  process.exit(1);
}

for (const [k] of results) {
  process.stdout.write(k + '=true\n');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_exports_surface_and_types=true
named_channel_singleton_and_name_prop=true
module_subscribe_unsubscribe_by_name=true
publish_before_subscribe_noop_undefined=true
publish_synchronous_fifo_order=true
unsubscribe_by_reference_and_boolean_return=true
unsubscribe_requires_same_function_reference=true
payload_primitive_and_object_identity=true
callback_receives_two_args_msg_and_channel_name=true
shared_payload_mutation_visible_to_next_sub=true
```

![diagnostics_channel 订阅与追踪阶段时序实测 终端实测输出截图](/images/node-diagnostics-channel-tracing-channel-output.png)

第一组结果确认模块导出面貌、频道单例与模块级按名操作三件事：`module_exports_surface_and_types=true` 断言模块顶层所有键排序后用逗号拼接精确为 BoundedChannel,Channel,boundedChannel,channel,hasSubscribers,subscribe,tracingChannel,unsubscribe 这 8 个导出，并检查 `typeof dc.tracingChannel` 是 `'function'`，而 `typeof dc.TracingChannel` 是 `'undefined'`——大写开头的 TracingChannel 类名**没有**作为命名导出暴露出来，所以不能写 `instanceof` 一个大写导出类（去读这个 undefined 属性当构造器会直接抛类型错误），实例一律由小写工厂 `dc.tracingChannel(name)` 返回。同时模块级 `subscribe`、`unsubscribe`、`hasSubscribers` 三个都是函数。接着 `named_channel_singleton_and_name_prop=true` 验证同名两次调用 `dc.channel(name)` 返回严格同一对象引用，`.name` 等于传入名字符串，`.hasSubscribers` 是布尔类型属性（不是方法）且初始为 `false`，订阅、退订、发布三个方法都是函数。第三行 `module_subscribe_unsubscribe_by_name=true` 把模块级便捷函数按名字操作的链路完整走了一遍：调 `dc.subscribe` 传名字和回调函数后返回值是 `undefined`，但模块级 `dc.hasSubscribers(name)` 和 `dc.channel(name).hasSubscribers` 同步变为 `true`；在该命名频道上 publish 后回调确实收到消息；故意换一个错误的名字调模块级 `dc.unsubscribe` 退订同一个函数引用，返回值为 `false` 且原名字频道的订阅保持 `true` 不受影响；再用正确的名字退订返回 `true` 且模块级与实例级 `hasSubscribers` 双双变回 `false`；最后重复再退订一次返回 `false`。这组结果证明模块级函数就是按名字路由到同一个底层频道单例上的薄封装。

第二组两行验证发布的同步语义与空订阅安全性：`publish_before_subscribe_noop_undefined=true` 在一个没有任何订阅者的新频道上分别发布对象、字符串和不传参空调用，三次都正常返回没有抛异常且返回值严格为 `undefined`，频道 `.hasSubscribers` 依然保持 `false`——无订阅者时 publish 是零副作用的安全空操作，业务埋点不需要先写 if 判断有没有人订阅。`publish_synchronous_fifo_order=true` 则证明了派发的执行模型：注册两个订阅者 `s1` 和 `s2` 后调用 `ch.publish('P1')`，紧接着在下一行代码往事件数组里追加 `'after_publish_line'`；刚 publish 完（还没等任何异步 tick）立即读事件数组，拼接结果精确为 `s1:P1 -> s2:P1 -> after_publish_line`——两个订阅回调全部同步跑完了才轮到 publish 的下一行！我们还在 `s1` 里排入了一个 `queueMicrotask` 微任务，等过一轮 `setImmediate` 后再读数组，完整序列变成 `s1:P1 -> s2:P1 -> after_publish_line -> micro_from_s1`：微任务乖乖排在同步调用栈结束之后，证明 publish 本身不是走 nextTick 或微任务异步派发，而是实打实的同栈同步调用；同时确认 `publish` 的返回值依然严格为 `undefined`，且有订阅者时 `ch.hasSubscribers` 和模块级 `dc.hasSubscribers(name)` 都为 `true`。因为同栈同步执行，订阅者里的任何耗时都会直接算在发布方头上。

第三组四行把退订和载荷传递的真实细节测得很细，尤其纠正了退订返回值上的一个常见误读：`unsubscribe_by_reference_and_boolean_return=true` 订阅两个回调后只退订 `s1`，返回值是布尔类型且值严格为 `true`；再 publish 一次事件数组里只有 `s2` 收到（拼接结果精确为 `s2:P2`），因为 `s2` 还在订阅所以 `hasSubscribers` 仍为 `true`；随后把 `s2` 也退订（返回 `true`），`hasSubscribers` 变回 `false`；接着对同一个 `s2` 再调一次退订、以及传一个从未在该频道订阅过的函数去退订，两次返回值都是布尔 `false`！也就是说 `unsubscribe` 返回的是「本次调用是否真的移除掉了一个该函数引用的活跃订阅」，不是「只要调了就不报错恒 true」。`unsubscribe_requires_same_function_reference=true` 进一步验证匹配按引用身份：订阅一个工厂函数返回的闭包函数后，退订时重新调用一次工厂造一个函数体代码一模一样的**新**函数对象去退订，返回 `false` 且原订阅依然在（`hasSubscribers` 为 `true`），直到把原始那个函数引用传进去才返回 `true` 并清干净。工程做法就是把回调保存到具名变量或稳定的处理器对象属性里，订阅退订用同一引用。

第四组三行看载荷传递和回调实参的隐藏细节：`payload_primitive_and_object_identity=true` 先发布原始数字 123，回调直接收到数值 123 本身（不要求包成对象）；再发布同一个共享对象，两个订阅者收到的参数都与传入对象引用严格全等（零拷贝引用传递），且 publish 返回值仍为 `undefined`。`callback_receives_two_args_msg_and_channel_name=true` 用剩余参数写法记录每次回调收到的实参数组：发布带一个对象时回调里 `args.length` 是 2；更值得注意的是**不传任何参数调用 publish() 时回调里 `args.length` 依然精确为 2**，此时第 0 个实参是 `undefined` 而第 1 个实参精确等于频道名字符串（`typeof` 为 string）——因为 Node 总线内部固定以「消息加频道名」两个参数调用处理器。所以写订阅者用 `(msg)` 或 `(msg, name)` 形参都很方便，但千万别用 `arguments.length` 去推断发布方调 publish 时传了几个参数。最后 `shared_payload_mutation_visible_to_next_sub=true` 演示了引用共享的直接后果：第一个订阅者把收到对象上的数值属性原地改成 42，排在后面的第二个订阅者读到的就是 42，发布后外部那个原对象的属性也变成了 42。正因为同步按序传同一个引用，订阅者修改载荷会直接污染后续订阅者和发布方看到的数据，监控订阅者应当坚持只读原则。

## 常见报错与排查对照

下面这张排查表汇总了使用 diagnostics_channel 与 TracingChannel 时最容易引发线上事故或数据偏差的七类问题，覆盖大写类名误用、订阅者抛错把主进程打挂、误用监视器当保护、退订引用不匹配、误读回调参数个数与共享载荷污染等场景，逐条给出可靠解法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 instanceof 检查追踪实例时报类型错 | 模块只导出小写 tracingChannel 工厂未导出大写同名类 | 统一用小写工厂创建实例并按方法和子通道属性做能力检查 |
| try/catch 包住 publish 没抓住订阅者错误 | 订阅者抛出的异常进入进程未捕获异常流而非同步返回发布行 | 在每个订阅回调函数体最内层自己写 try/catch 拦截兜底 |
| 只挂 Monitor 监听后进程仍以码 1 退出 | uncaughtExceptionMonitor 只观察异常不能阻止默认崩溃终止 | 从源头保证订阅者不抛错或提前在订阅者内部捕获处理 |
| 退订传新箭头函数后订阅依然生效 | unsubscribe 按原函数对象引用全等匹配新闭包不匹配 | 用稳定变量或对象属性保存回调引用供订阅与退订共用 |
| 用 arguments 长度判断发布参数数量失灵 | Node 总固定传消息与频道名两个参数给回调函数 | 回调签名直接写消息与频道名两个形参忽略实参个数字段 |
| 订阅者修改载荷导致后续指标异常 | 所有订阅者同步共享同一个原始载荷对象引用 | 订阅者只读载荷需要扩展字段时先浅拷贝出新对象再修改 |
| 只看三个子通道误判异步收尾先后 | 漏订 asyncStart 与 asyncEnd 导致看不到异步段完整时序 | 测阶段顺序时一次性订阅全部五个阶段键按数组原序比对 |

## 追踪通道五阶段全订阅与异常隔离验证

进阶脚本一次性订阅 TracingChannel 的全部五个子通道键，精确测量 traceSync 与 tracePromise 在成功、抛错、resolve、reject 四种路径下完整阶段触发序列和对象引用透传，并额外测试 this 绑定、部分订阅与退订清理；订阅者抛异常的三组对照实验则全部放进隔离子 Node 进程里实跑。

```javascript
import dc from 'node:diagnostics_channel';
import { spawnSync } from 'node:child_process';

async function safeAsync(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

function runChild(code) {
  const r = spawnSync(process.execPath, ['--no-warnings', '-e', code], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return r;
}

const stageKeys = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'];

function makeStageCollector(evs, extra) {
  return {
    start(ctx) { evs.push('start'); if (extra) extra('start', ctx); },
    end(ctx) { evs.push('end'); if (extra) extra('end', ctx); },
    asyncStart(ctx) { evs.push('asyncStart'); if (extra) extra('asyncStart', ctx); },
    asyncEnd(ctx) { evs.push('asyncEnd'); if (extra) extra('asyncEnd', ctx); },
    error(ctx) { evs.push('error'); if (extra) extra('error', ctx); },
  };
}

const c01 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc01');
  const propsOk = stageKeys.every((k) => k in tc && typeof tc[k].publish === 'function' && typeof tc[k].hasSubscribers === 'boolean');
  const methodsOk = typeof tc.subscribe === 'function' && typeof tc.unsubscribe === 'function' && typeof tc.traceSync === 'function' && typeof tc.tracePromise === 'function' && typeof tc.traceCallback === 'function';
  const initClean = tc.hasSubscribers === false && typeof tc.hasSubscribers === 'boolean';
  const s = () => {};
  const retSub = tc.subscribe({ start: s });
  const onlyStart = tc.start.hasSubscribers === true && tc.end.hasSubscribers === false && tc.hasSubscribers === true;
  const unsubNewWrap = tc.unsubscribe({ start: s });
  const afterClean = tc.hasSubscribers === false && tc.start.hasSubscribers === false;
  return propsOk && methodsOk && initClean && onlyStart && unsubNewWrap === true && typeof unsubNewWrap === 'boolean' && afterClean && retSub === undefined;
});

const c02 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc02');
  const evs = [];
  const ctxObj = { tag: 'ctx1' };
  let startSame = false;
  let endSame = false;
  const handlers = makeStageCollector(evs, (stage, ctx) => {
    if (stage === 'start') startSame = ctx === ctxObj;
    if (stage === 'end') endSame = ctx === ctxObj;
  });
  tc.subscribe(handlers);
  try {
    const allSub = stageKeys.every((k) => tc[k].hasSubscribers === true) && tc.hasSubscribers === true;
    const ret = tc.traceSync((a, b) => { evs.push('fn:' + (a + b)); return a + b + 1; }, ctxObj, null, 3, 4);
    return allSub && ret === 8 && evs.join(' -> ') === 'start -> fn:7 -> end' && startSame && endSame;
  } finally {
    tc.unsubscribe(handlers);
  }
});

const c03 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc03');
  const evs = [];
  const ctxObj = { tag: 'errctx' };
  const thrownObj = new Error('TC_THROW_55');
  let errCtxOk = false;
  const handlers = makeStageCollector(evs, (stage, ctx) => {
    if (stage === 'error') errCtxOk = ctx === ctxObj && ctx.error === thrownObj;
  });
  tc.subscribe(handlers);
  try {
    let caught = null;
    let rethrown = false;
    try {
      tc.traceSync(() => { evs.push('fnThrow'); throw thrownObj; }, ctxObj, null);
    } catch (e) {
      rethrown = true;
      caught = e;
    }
    return rethrown && caught === thrownObj && errCtxOk && evs.join(' -> ') === 'start -> fnThrow -> error -> end';
  } finally {
    tc.unsubscribe(handlers);
  }
});

const c04 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc04');
  const evs = [];
  const thisObj = { mul: 10 };
  const handlers = makeStageCollector(evs);
  tc.subscribe(handlers);
  try {
    const ret = tc.traceSync(function (x) { evs.push('thisOk:' + (this === thisObj)); return this.mul * x; }, { c: 2 }, thisObj, 5);
    return ret === 50 && evs.join(' -> ') === 'start -> thisOk:true -> end';
  } finally {
    tc.unsubscribe(handlers);
  }
});

const c05 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc05');
  const evs = [];
  const handlers = makeStageCollector(evs);
  tc.subscribe(handlers);
  try {
    const ret = await tc.tracePromise(async (x) => { evs.push('pBody'); return x * 2; }, { t: 1 }, null, 21);
    const seqNow = evs.join(' -> ');
    await new Promise((r) => setImmediate(r));
    const seqLater = evs.join(' -> ');
    const want = 'start -> pBody -> end -> asyncStart -> asyncEnd';
    return ret === 42 && seqNow === want && seqLater === want;
  } finally {
    tc.unsubscribe(handlers);
  }
});

const c06 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc06');
  const evs = [];
  const rejObj = new Error('TP_REJECT_77');
  let errCtxOk = false;
  const handlers = makeStageCollector(evs, (stage, ctx) => {
    if (stage === 'error') errCtxOk = ctx.error === rejObj;
  });
  tc.subscribe(handlers);
  try {
    let caught = null;
    let rejected = false;
    try {
      await tc.tracePromise(async () => { evs.push('pThrow'); throw rejObj; }, { t: 2 }, null);
    } catch (e) {
      rejected = true;
      caught = e;
    }
    const seqNow = evs.join(' -> ');
    await new Promise((r) => setImmediate(r));
    const seqLater = evs.join(' -> ');
    const want = 'start -> pThrow -> end -> error -> asyncStart -> asyncEnd';
    return rejected && caught === rejObj && errCtxOk && seqNow === want && seqLater === want;
  } finally {
    tc.unsubscribe(handlers);
  }
});

const c07 = await safeAsync(async () => {
  const tc = dc.tracingChannel('dt.adv.tc07');
  let nStart = 0;
  const partH = { start() { nStart += 1; } };
  tc.subscribe(partH);
  const partialState = tc.start.hasSubscribers === true && tc.end.hasSubscribers === false && tc.error.hasSubscribers === false && tc.hasSubscribers === true;
  const v1 = tc.traceSync(() => 123, {}, null);
  tc.unsubscribe(partH);
  const cleaned = stageKeys.every((k) => tc[k].hasSubscribers === false) && tc.hasSubscribers === false;
  return partialState && v1 === 123 && nStart === 1 && cleaned;
});

const c08 = await safeAsync(async () => {
  const code = `
const dc = require('node:diagnostics_channel');
let caughtByPublishCaller = false, warnSeen = false, uncaughtMonitorSeen = false, uncaughtMsg = '', subCalls = 0, pubReturned = false;
process.on('warning', () => { warnSeen = true; });
process.on('uncaughtExceptionMonitor', () => { uncaughtMonitorSeen = true; });
process.on('uncaughtException', (e) => { uncaughtMsg = e.message; console.log('UNC_CAUGHT_KEPT_ALIVE'); });
const ch = dc.channel('dt.child.throw');
ch.subscribe(() => { subCalls++; throw new Error('DC_SUB_BOOM'); });
try { ch.publish({ a: 1 }); pubReturned = true; } catch { caughtByPublishCaller = true; }
setTimeout(() => {
  ch.publish({ a: 2 });
  setTimeout(() => {
    console.log('SUMMARY:' + JSON.stringify({ caughtByPublishCaller, warnSeen, uncaughtMonitorSeen, uncaughtMsg, subCalls, stillSub: ch.hasSubscribers, pubReturned }));
  }, 60);
}, 40);
`;
  const r = runChild(code);
  const lines = r.stdout.trim().split(/\r?\n/);
  const summaryLine = lines.find((l) => l.startsWith('SUMMARY:'));
  if (!summaryLine) return false;
  const s = JSON.parse(summaryLine.slice('SUMMARY:'.length));
  return r.status === 0
    && r.stderr === ''
    && lines.filter((l) => l === 'UNC_CAUGHT_KEPT_ALIVE').length === 2
    && s.caughtByPublishCaller === false
    && s.warnSeen === false
    && s.uncaughtMonitorSeen === true
    && s.uncaughtMsg === 'DC_SUB_BOOM'
    && s.subCalls === 2
    && s.stillSub === true
    && s.pubReturned === true;
});

const c09 = await safeAsync(async () => {
  const code = `
const dc = require('node:diagnostics_channel');
process.on('uncaughtExceptionMonitor', (e) => { console.log('MONITOR_SAW:' + e.message); });
const ch = dc.channel('dt.child.crash');
ch.subscribe(() => { throw new Error('DC_SUB_BOOM'); });
ch.publish({ a: 1 });
setTimeout(() => { console.log('SHOULD_NOT_REACH'); }, 500);
`;
  const r = runChild(code);
  return r.status === 1
    && r.stdout.includes('MONITOR_SAW:DC_SUB_BOOM')
    && !r.stdout.includes('SHOULD_NOT_REACH')
    && r.stderr.includes('DC_SUB_BOOM');
});

const c10 = await safeAsync(async () => {
  const code = `
const dc = require('node:diagnostics_channel');
let monitorSeen = false, uncaughtSeen = false, pubDone = false;
process.on('uncaughtExceptionMonitor', () => { monitorSeen = true; });
process.on('uncaughtException', () => { uncaughtSeen = true; });
const ch = dc.channel('dt.child.guard');
ch.subscribe((msg) => {
  try {
    if (msg && msg.bad) throw new Error('DC_SUB_BOOM');
  } catch (e) {
  }
});
ch.publish({ bad: true });
pubDone = true;
setTimeout(() => {
  console.log('GUARD:' + JSON.stringify({ pubDone, monitorSeen, uncaughtSeen, stillSub: ch.hasSubscribers }));
}, 40);
`;
  const r = runChild(code);
  const line = r.stdout.trim().split(/\r?\n/).find((l) => l.startsWith('GUARD:'));
  if (!line) return false;
  const s = JSON.parse(line.slice('GUARD:'.length));
  return r.status === 0 && r.stderr === '' && s.pubDone === true && s.monitorSeen === false && s.uncaughtSeen === false && s.stillSub === true;
});

const results = [
  ['adv_tc_factory_subchannels_and_has_subscribers', c01],
  ['adv_trace_sync_success_order_and_return', c02],
  ['adv_trace_sync_throw_order_error_end_and_ctx_error', c03],
  ['adv_trace_sync_thisarg_binding', c04],
  ['adv_trace_promise_resolve_full_five_stage_sequence', c05],
  ['adv_trace_promise_reject_full_five_stage_sequence', c06],
  ['adv_tc_unsubscribe_and_partial_handler_cleanup', c07],
  ['adv_child_subscriber_throw_with_uncaught_handler', c08],
  ['adv_child_subscriber_throw_monitor_only_crashes_rc1', c09],
  ['adv_child_guarded_subscriber_try_catch_survives', c10],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.stderr.write('NODE_ADV_FAIL ' + JSON.stringify(results.map(([k, v]) => [k, v])) + '\n');
  process.exit(1);
}

for (const [k] of results) {
  process.stdout.write(k + '=true\n');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_tc_factory_subchannels_and_has_subscribers=true
adv_trace_sync_success_order_and_return=true
adv_trace_sync_throw_order_error_end_and_ctx_error=true
adv_trace_sync_thisarg_binding=true
adv_trace_promise_resolve_full_five_stage_sequence=true
adv_trace_promise_reject_full_five_stage_sequence=true
adv_tc_unsubscribe_and_partial_handler_cleanup=true
adv_child_subscriber_throw_with_uncaught_handler=true
adv_child_subscriber_throw_monitor_only_crashes_rc1=true
adv_child_guarded_subscriber_try_catch_survives=true
```

前两组结果验证追踪通道的结构、订阅机制与同步路径：`adv_tc_factory_subchannels_and_has_subscribers=true` 确认 `tc` 上五个子通道属性全部存在，每个子通道自身都是标准 Channel（有 publish 函数和布尔 `hasSubscribers` 属性），`tc` 自身的 `hasSubscribers` 也是布尔属性且初始为 `false`；`subscribe`、`unsubscribe`、`traceSync`、`tracePromise` 以及原型上还存在的 `traceCallback` 五个方法全是函数。接着只订阅一个仅含 `start` 键的处理器对象：结果 `tc.start.hasSubscribers` 为 `true` 而 `tc.end.hasSubscribers` 仍为 `false`（说明按对象里实际给出的键分别订阅对应子通道，不是强塞五个全订），整体 `tc.hasSubscribers` 变为 `true`；随后传入一个**新建包装对象但里面装的是同一个函数引用**去调用 `tc.unsubscribe`，返回布尔 `true` 且 `start` 与整体订阅状态都干净回到 `false`。这说明 `tc.unsubscribe` 匹配的是对象属性里那些回调函数引用本身，而不是外层包装对象的身份（这也和基础组 `Channel#unsubscribe` 按函数引用匹配完全一致），`tc.subscribe` 本身返回 `undefined`。接着看同步正常路径 `adv_trace_sync_success_order_and_return=true`：把五个键全订阅并各自往数组里 push 阶段名后，调用 `tc.traceSync` 传入接收两个数的函数、上下文对象、null 以及参数 3 和 4，返回值精确为 8（原函数算得 7 再返回加 1 的结果原样透传），完整事件序列精确为 `start -> fn:7 -> end`——只有 start、原函数体、end 三个事件，**同步路径完全不触发 `asyncStart` 和 `asyncEnd`**；同时记录了 `start` 和 `end` 回调拿到的 `ctx` 都与传入的上下文对象是同一个引用。

第二组结果补齐同步异常与 this 绑定细节：`adv_trace_sync_throw_order_error_end_and_ctx_error=true` 让被包裹的同步函数先往数组推入一个函数内标记再抛出预先创建好的错误对象，外层 `try/catch` 捕获结果确认：抛给调用方的是**同一个 Error 对象引用**（不是包了一层的新错误），且异常顺序为 `start -> fnThrow -> error -> end`——注意这里 **error 在 end 前面**，end 就像 finally 收尾一样在出错时依然照常执行；同时 `error` 阶段回调里收到的 `ctx` 依然是传入的那个上下文对象引用，并且 `ctx.error` 属性精确指向刚抛出的那个原始错误对象（引用全等），所以监控器可以直接在 error 回调里从 `ctx.error` 读到异常详情而不必让业务 try/catch 帮它中转。`adv_trace_sync_thisarg_binding=true` 专门验证第三个参数的 thisArg 绑定：传一个带倍数属性 10 的普通对象作为 thisArg，被包裹函数用传统 `function (x)` 写法读取 `this.mul * x` 并传参数 5，结果返回值精确为 50，事件序列精确为 `start -> thisOk:true -> end`（函数体内确认 `this` 与该 thisArg 对象严格全等）——如果用箭头函数当业务函数自身词法 this 不受影响那是语言常识，用普通函数时 TracingChannel 的第三个参数确实会正确改变它的调用 this。

第三组结果揭示 `tracePromise` 在订阅全部五个键时的完整异步时序，这是本篇比常见三键示例更深入的核心实测：`adv_trace_promise_resolve_full_five_stage_sequence=true` 中异步原函数往数组推入执行标记后返回输入乘以 2，传入 21 得到 await 解包后的返回值精确为 42。关键在于阶段序列：刚 `await` 完这一行立即读取事件数组，得到的序列精确为 `start -> pBody -> end -> asyncStart -> asyncEnd`；再过一轮 `setImmediate` 宏任务之后重新读取，序列一字不差保持原样（没有任何延迟补发的收尾事件）。请特别注意这里的顺序——**`end` 触发在 `asyncStart` 和 `asyncEnd` 之前**！很多只订 start/end/error 三个键的示例看不到后面那两个事件，只得出一句「序列是 start、函数体、end」的半截结论，实际上异步路径后面还紧跟着一对 `asyncStart` 与 `asyncEnd` 通知，而且它们在调用方 await 恢复执行之前就已经全部同步触发完毕了。`adv_trace_promise_reject_full_five_stage_sequence=true` 测异步拒绝路径：异步函数抛出预先构造的错误对象后，await 外层 catch 拿到的仍是同一个原错误对象引用（拒绝不会被吞掉或替换），`error` 回调里 `ctx.error` 也精确全等于该错误对象；刚 await catch 完读取与再过一个宏任务读取的序列完全相同，精确为 `start -> pThrow -> end -> error -> asyncStart -> asyncEnd`。把同步和异步两组放在一起对比就能看出一个极易记反的差异：**同步抛错顺序是先 error 后 end；异步 reject 顺序却是先 end 后 error，然后接 asyncStart、asyncEnd**。这四条完整序列（同步成功 start、函数体、end；同步失败 start、error、end；异步成功 start、end、asyncStart、asyncEnd；异步失败 start、end、error、asyncStart、asyncEnd——其中正文带函数体标记时的精确位置已由上面两组实测字符串给出）全部来自全五键订阅的真实输出。`adv_tc_unsubscribe_and_partial_handler_cleanup=true` 补充确认只订阅 start 单键的处理器执行一次 `traceSync` 后计数精确为 1、原函数返回值原样透传，退订后五个子通道的 `hasSubscribers` 和 `tc.hasSubscribers` 全部变回 `false`。

最后一组三个隔离子进程实验把本篇最重要的安全警告用铁证钉死（子进程统一带 `--no-warnings` 运行，stdout 和 stderr 由父进程在内存里接住检查，绝不污染父进程 stderr）。第一个 `adv_child_subscriber_throw_with_uncaught_handler=true`：订阅者直接抛出带固定消息的错误，发布方用 `try { publish } catch` 包住发布行，进程同时注册 warning、uncaughtExceptionMonitor 和 uncaughtException 三类监听。实测子进程退出码为 0、stderr 严格为空字符串，汇总 JSON 里 `caughtByPublishCaller` 为 `false` 且发布行后续代码正常置了完成标记（发布动作本身正常返回了）、`warnSeen` 为 `false`、`uncaughtMonitorSeen` 为 `true`、`uncaughtException` 处理器捕获到的消息正是订阅者抛出的错误消息；更关键的是汇总字段显示 `subCalls` 为 2、`stillSub` 为 `true`——因为测试里 40 毫秒后又做了一次 publish，**抛错的订阅者根本没有被总线自动退订**，第二次发布时它原样又抛了一次未捕获异常（stdout 里未捕获处理器打印的存活标记精确出现了两次）。第二个 `adv_child_subscriber_throw_monitor_only_crashes_rc1=true` 撤掉普通 `uncaughtException` 处理器、只保留 `uncaughtExceptionMonitor`：监视器回调确实在子进程 stdout 打印出了收到的错误标记，但随后进程仍以**退出码精确 1** 终止，预定 500 毫秒后打印的后续标记完全没有执行，子进程 stderr 里包含原始错误消息。证明 Monitor 只负责旁观观察，绝不拦截默认的致命未捕获异常终止。第三个 `adv_child_guarded_subscriber_try_catch_survives=true` 演示正确防护：把订阅者内部可能出错的操作直接包在它自己的 `try/catch` 里，其他条件完全不变再发布坏消息，子进程退出码 0、stderr 严格为空，汇总 JSON 显示发布完成、Monitor 未触发、未捕获处理器未触发、订阅者仍处于订阅状态。三组对照合在一起结论无比清晰：写任何诊断总线订阅回调，第一道也是唯一可靠的防线就是把异常拦截在订阅回调内部，既不指望 `publish` 调用方 catch，也不依赖 `uncaughtExceptionMonitor`，更不能让抛错订阅者留在频道里反复炸进程。

## 注意事项与适用边界

- 订阅者回调抛错不会同步传给 `publish` 调用方而是进入进程未捕获异常流；无 `uncaughtException` 处理器兜底时进程会以退出码 1 崩溃。
- `publish` 与订阅回调在同一调用栈同步按 FIFO 顺序执行，订阅者内切勿做重计算或阻塞操作，否则直接拖慢发布方的业务调用耗时。
- `unsubscribe` 只在实际移除活跃订阅时返回 `true`，重复退订或未订阅函数返回 `false`；判断频道整体订阅状态请读 `hasSubscribers`。
- 回调固定收到消息与频道名两个参数且载荷对象按引用共享；订阅者请只读载荷、包装内部异常，并在卸载时统一调用退订清理。

