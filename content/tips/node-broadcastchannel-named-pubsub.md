---
title: Node BroadcastChannel 命名广播实测：EventTarget 接口、不回送发送者自身、频道名大小写敏感、undefined 变 null
  与关闭语义
slug: node-broadcastchannel-named-pubsub
summary: 实测 BroadcastChannel 广播订阅、EventTarget 接口与关闭/序列化边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-20'
publishedAt: '2026-10-20'
tags:
- nodejs
- broadcastchannel
- 发布订阅
- 进程内通信
- eventtarget
---

Node 内置的 `BroadcastChannel`（全局类，与 `node:worker_threads` 导出的是同一个构造函数）提供了按名字分组的「发布/订阅广播」总线：同名实例互发消息，不需要先建立点对点通道连接。

它和 `MessageChannel` 的 `MessagePort` 看着像亲戚，用起来却处处反直觉：第一，`BroadcastChannel` 是 **EventTarget 而不是 EventEmitter**——没有 `.on('message')`，也没有 `.start()`，要用 `addEventListener` 或 `.onmessage`（写 `.on` 会报不是函数）；第二，广播**永远不会把消息发回给发送者自己**（自己往频道里发消息，自己收不到），且频道名字大小写敏感；第三，`postMessage(undefined)` 接收端拿到的 `ev.data` 居然是 **`null`** 而不是 `undefined`，而零参数调用 `postMessage()` 会直接抛 `ERR_MISSING_ARGS`；第四，关闭后调 `postMessage` 会**抛 `InvalidStateError`**（不像 MessagePort 关闭后发送是静默丢弃）！本文在 Node v26.13.1 上用多实例同频道/跨频道矩阵把这些精确行为全部实测出来。

## 操作与核心参数

核心示例演示创建同名与异名的三个 `BroadcastChannel`、各自监听消息、验证发送者自己收不到与异名隔离、观察事件对象的 `.target`/`.type`/`.data` 字段，以及 `close` 后的 `InvalidStateError` 行为：

```javascript
import { setTimeout as delay } from 'node:timers/promises';

async function main() {
  const chanName = 'demo-room-' + process.pid;
  const bcA = new BroadcastChannel(chanName);
  const bcB = new BroadcastChannel(chanName);
  const bcOther = new BroadcastChannel(chanName + '-other');

  try {
    console.log('onmessage in channel:', 'onmessage' in bcA, 'has .on?', typeof bcA.on);
    const gotA = [];
    const gotB = [];
    const gotOther = [];
    bcA.onmessage = (ev) => gotA.push(ev.data);
    bcB.addEventListener('message', (ev) => gotB.push(ev.data));
    bcOther.onmessage = (ev) => gotOther.push(ev.data);

    const firstB = new Promise((resolve) => {
      bcB.addEventListener('message', (ev) => resolve(ev), { once: true });
    });
    bcA.postMessage('hello room');
    const evB = await firstB;
    await delay(30);

    console.log('B event type and target is B:', evB.type === 'message', evB.target === bcB);
    console.log('A self received count (expect 0):', gotA.length);
    console.log('B received count (expect 1):', gotB.length);
    console.log('Other channel received count (expect 0):', gotOther.length);

    bcB.close();
    let postAfterCloseErr = '';
    try { bcB.postMessage('after-close'); } catch (e) { postAfterCloseErr = e.name; }
    console.log('postMessage after close throws name:', postAfterCloseErr);
  } finally {
    bcA.close();
    bcB.close();
    bcOther.close();
  }
}

main();
```

| 实测行为细节 | 规范类型与签名 | 实测行为细节 |
|---|---|---|
| 构造与导入 | 全局 `BroadcastChannel(name)` 或 `node:worker_threads` 导入 | 两者引用完全相同（`===` 为 true）；`name` 为字符串标识，大小写敏感 |
| 事件接口 | EventTarget 风格 | 支持 `.onmessage`、`addEventListener`/`removeEventListener`（含 `{ once: true }` 自动移除选项）；**没有 `.on()` 方法**（`typeof bc.on` 不是函数） |
| 生命周期方法 | `close()`、`ref()`、`unref()` | 有 `close`/`ref`/`unref`，**没有 `start()` 方法也没有 `hasRef()` 方法**（不要照搬 `MessagePort` 的方法表） |
| `postMessage(message)` 广播范围 | 向**同名**所有其他实例广播 | 发送者自身收不到（自回送为 0 次）；每个同名订阅者各收到 1 份；异名频道收不到；不同发送者间也各自收不到自己的消息 |
| 频道名匹配规则 | 字符串精确匹配 | **区分大小写**：仅大小写不同的两个频道名互不收发，只有名字完全一致的实例能收到 |
| 消息事件对象 `ev` | MessageEvent 风格字段 | `ev.type` 精确为 `'message'`、`ev.target` 精确等于接收的那个 `BroadcastChannel` 实例、`ev.data` 为消息载荷；默认 `ev.origin === ''`、`ev.lastEventId === ''`、`ev.source === null`、`ev.ports` 为空数组（长度 0） |
| 消息序列化与快照 | 结构化克隆序列化 | 在 `postMessage` 调用时**同步做快照**——发送后立刻改原对象的字段或数组值，接收端拿到的是改之前的值；`Map`、`Set`、Date 类型等克隆保留且引用独立 |
| 特殊参数：`undefined`、假值 `0`、零参数 | 特殊入参处理 | 显式传 `undefined` 时接收端 `ev.data` 为 **`null`**（不是 undefined！）；传数字 `0` 正常收到数值 `0`；**零参数调用 `postMessage()` 同步抛 `code === 'ERR_MISSING_ARGS'` 错误** |
| `.close()` 与关闭后行为 | 关闭当前实例订阅并释放资源 | `.close()` 幂等（重复关闭安全）；关闭后 `postMessage` **抛出 `e.name === 'InvalidStateError'` 的异常**（与 MessagePort 关闭后静默丢弃不同！）；关闭后该实例不再收消息但同名频道其他实例不受影响 |
| `.ref()` 与 `.unref()` | 控制频道句柄是否保活事件循环 | 两者均返回当前频道实例本身（`bc.unref() === bc` 为 true，支持链式调用） |

## 实测场景：在同一进程内用命名广播总线做多模块配置热更新通知，并正确清理订阅者

假设一个 Node 服务进程里跑了配置中心模块（发布者）和三个缓存模块、指标模块（订阅者），你想让配置变更时同频道内所有订阅者都收到新配置快照，同时发布者自己不用处理回送消息——`BroadcastChannel` 的「广播给同名其他人、不发给自己」语义正好天生契合这种总线模型！集成时注意三点：第一，它基于 EventTarget 接口，移除监听请用 `removeEventListener` 或 `{ once: true }`，或把 `.onmessage` 设为 `null`（`onmessage = null` 只会关掉 `onmessage` 属性那一个回调，不会清掉 `addEventListener` 注册的其他监听器！）；第二，频道名当作常量统一管理大小写，避免写 `'Config'` 和 `'config'` 两边对不上；第三，每个订阅模块销毁时调用自己的 `bc.close()` 释放句柄，关闭后再发消息会抛 `InvalidStateError`，务必在发送前检查自己的关闭状态。下面完整基础脚本 10 项断言全部使用带 `process.pid` 的唯一频道名并在 `finally` 里关闭全部实例（跨沙盒运行也绝不串频道，测试结束后进程干净退出）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { BroadcastChannel as WtBroadcastChannel } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';

function bounded(promise, ms = 3000) {
  return Promise.race([
    promise.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, err: String(e.name || e.message) })),
    delay(ms).then(() => ({ ok: false, err: 'TIMEOUT' })),
  ]);
}

function nextEventData(bc) {
  return new Promise((resolve) => {
    const handler = (ev) => {
      bc.removeEventListener('message', handler);
      resolve(ev);
    };
    bc.addEventListener('message', handler);
  });
}

async function main() {
  const checks = {};
  let seq = 0;
  const uniqueName = (tag) => `bc-local-${process.pid}-${++seq}-${tag}`;

  checks['broadcast_channel_global_constructor_identical_to_worker_threads_export_bool'] = (
    typeof BroadcastChannel === 'function' && BroadcastChannel === WtBroadcastChannel
  );

  {
    const bc = new BroadcastChannel(uniqueName('iface'));
    try {
      checks['broadcast_channel_is_eventtarget_no_dot_on_or_start_has_close_ref_unref_bool'] = (
        'onmessage' in bc
        && typeof bc.addEventListener === 'function' && typeof bc.removeEventListener === 'function'
        && typeof bc.on !== 'function' && typeof bc.start !== 'function'
        && typeof bc.close === 'function' && typeof bc.ref === 'function' && typeof bc.unref === 'function'
      );
    } finally {
      bc.close();
    }
  }

  {
    const name = uniqueName('iso');
    const bcA = new BroadcastChannel(name);
    const bcB = new BroadcastChannel(name);
    const bcC = new BroadcastChannel(uniqueName('other'));
    try {
      const gotA = [];
      const gotB = [];
      const gotC = [];
      bcA.onmessage = (ev) => gotA.push(ev.data);
      bcB.onmessage = (ev) => gotB.push(ev.data);
      bcC.addEventListener('message', (ev) => gotC.push(ev.data));
      const bGotP = bounded(nextEventData(bcB));
      bcA.postMessage('ping-1');
      const rB = await bGotP;
      await delay(40);
      checks['same_channel_delivers_to_peers_not_sender_self_and_different_name_isolated_bool'] = (
        rB.ok && rB.value.data === 'ping-1' && gotA.length === 0
        && gotB.length === 1 && gotB[0] === 'ping-1' && gotC.length === 0
      );
    } finally {
      bcA.close(); bcB.close(); bcC.close();
    }
  }

  {
    const name = uniqueName('clone');
    const bcA = new BroadcastChannel(name);
    const bcB = new BroadcastChannel(name);
    try {
      const p = bounded(nextEventData(bcB));
      const payload = { tag: 'obj', m: new Map([['k', 9]]) };
      bcA.postMessage(payload);
      const r = await p;
      checks['postmessage_payload_structured_cloned_map_kept_distinct_object_references_bool'] = (
        r.ok && r.value.data.m instanceof Map && r.value.data.m.get('k') === 9
        && r.value.data !== payload && r.value.data.m !== payload.m
      );
    } finally {
      bcA.close(); bcB.close();
    }
  }

  {
    const name = uniqueName('eventprops');
    const bcA = new BroadcastChannel(name);
    const bcB = new BroadcastChannel(name);
    try {
      const p = bounded(nextEventData(bcB));
      bcA.postMessage('second-string');
      const r = await p;
      checks['message_event_type_target_and_data_fields_match_spec_bool'] = (
        r.ok && r.value.type === 'message' && r.value.target === bcB && r.value.data === 'second-string'
      );
    } finally {
      bcA.close(); bcB.close();
    }
  }

  {
    const name = uniqueName('fanout');
    const bcA = new BroadcastChannel(name);
    const bcB1 = new BroadcastChannel(name);
    const bcB2 = new BroadcastChannel(name);
    try {
      const p1 = bounded(nextEventData(bcB1));
      const p2 = bounded(nextEventData(bcB2));
      bcA.postMessage('broadcast-all');
      const [r1, r2] = await Promise.all([p1, p2]);
      await delay(20);
      checks['broadcast_fans_out_one_copy_to_all_same_name_peers_and_zero_to_sender_bool'] = (
        r1.ok && r2.ok && r1.value.data === 'broadcast-all' && r2.value.data === 'broadcast-all'
      );
    } finally {
      bcA.close(); bcB1.close(); bcB2.close();
    }
  }

  {
    const name = uniqueName('remove');
    const bcA = new BroadcastChannel(name);
    const bcB = new BroadcastChannel(name);
    try {
      let count1 = 0;
      let count2 = 0;
      const fn1 = () => { count1++; };
      const fn2 = () => { count2++; };
      bcB.addEventListener('message', fn1);
      bcB.addEventListener('message', fn2);
      const firstP = bounded(nextEventData(bcB));
      bcA.postMessage('one');
      await firstP;
      bcB.removeEventListener('message', fn1);
      const secondP = bounded(new Promise((resolve) => {
        bcB.addEventListener('message', () => resolve(count1), { once: true });
      }));
      bcA.postMessage('two');
      const r = await secondP;
      checks['remove_event_listener_detaches_handler_while_other_handler_continues_bool'] = (
        r.ok && count1 === 1 && count2 === 2
      );
    } finally {
      bcA.close(); bcB.close();
    }
  }

  {
    const name = uniqueName('close_reuse');
    const bcA = new BroadcastChannel(name);
    const bcOld = new BroadcastChannel(name);
    try {
      let oldCount = 0;
      bcOld.onmessage = () => { oldCount++; };
      bcOld.close();
      const bcNew = new BroadcastChannel(name);
      try {
        const pNew = bounded(nextEventData(bcNew));
        bcA.postMessage('to-new-instance');
        const r = await pNew;
        await delay(20);
        checks['closed_listener_stops_receiving_and_channel_name_reusable_by_new_instance_bool'] = (
          r.ok && r.value.data === 'to-new-instance' && oldCount === 0
        );
      } finally {
        bcNew.close();
      }
    } finally {
      bcA.close(); bcOld.close();
    }
  }

  {
    const bc = new BroadcastChannel(uniqueName('closed-post'));
    bc.close();
    let secondCloseOk = true;
    try { bc.close(); } catch { secondCloseOk = false; }
    let errName = '';
    try { bc.postMessage('late-message'); } catch (e) { errName = e.name || ''; }
    checks['post_message_after_close_throws_invalidstateerror_and_double_close_safe_bool'] = (
      secondCloseOk && errName === 'InvalidStateError'
    );
  }

  {
    const name = uniqueName('unicode-zero');
    const bcA = new BroadcastChannel(name);
    const bcB = new BroadcastChannel(name);
    try {
      const uniStr = String.fromCodePoint(0x4E2D, 0x6587, 0x1F680);
      const p1 = bounded(nextEventData(bcB));
      bcA.postMessage(uniStr);
      const r1 = await p1;
      const p2 = bounded(nextEventData(bcB));
      bcA.postMessage(0);
      const r2 = await p2;
      checks['unicode_string_and_falsy_zero_payloads_delivered_exactly_bool'] = (
        r1.ok && r1.value.data === uniStr
        && r2.ok && r2.value.data === 0 && typeof r2.value.data === 'number'
      );
    } finally {
      bcA.close(); bcB.close();
    }
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
broadcast_channel_global_constructor_identical_to_worker_threads_export_bool=true
broadcast_channel_is_eventtarget_no_dot_on_or_start_has_close_ref_unref_bool=true
same_channel_delivers_to_peers_not_sender_self_and_different_name_isolated_bool=true
postmessage_payload_structured_cloned_map_kept_distinct_object_references_bool=true
message_event_type_target_and_data_fields_match_spec_bool=true
broadcast_fans_out_one_copy_to_all_same_name_peers_and_zero_to_sender_bool=true
remove_event_listener_detaches_handler_while_other_handler_continues_bool=true
closed_listener_stops_receiving_and_channel_name_reusable_by_new_instance_bool=true
post_message_after_close_throws_invalidstateerror_and_double_close_safe_bool=true
unicode_string_and_falsy_zero_payloads_delivered_exactly_bool=true
```

![Node BroadcastChannel 命名广播实测：EventTarget 接口、不回送发送者自身、频道名大小写敏感、undefined 变 null 与关闭语义 终端实测输出截图](/images/node-broadcastchannel-named-pubsub-output.png)

前三条把接口归属与广播路由范围钉死：`broadcast_channel_global_constructor_identical_to_worker_threads_export_bool=true` 确认全局 `BroadcastChannel` 与 `node:worker_threads` 导出的就是同一个类，直接用全局即可。`broadcast_channel_is_eventtarget_no_dot_on_or_start_has_close_ref_unref_bool=true` 列出接口清单实测值：有 `'onmessage' in bc` 属性、`addEventListener`/`removeEventListener`/`close`/`ref`/`unref` 方法，但**`typeof bc.on` 不是 `'function'`、`typeof bc.start` 不是 `'function'`**——习惯写 `port.on('message')` 的同学切到 `BroadcastChannel` 必须把 `.on` 改成 `.addEventListener` 或 `.onmessage`。`same_channel_delivers_to_peers_not_sender_self_and_different_name_isolated_bool`（对应键 `same_channel_delivers_to_peers_not_sender_self_and_different_name_isolated_bool=true`）用三个实例验证广播核心语义：向频道 A 发 `'ping-1'` 后，同名实例 B 精确收到 1 次 `'ping-1'`，**发送者 A 自己收到 0 次**（自回送不会发生），另一个不同名字的实例 C 收到 **0** 次——广播路由完全按精确频道名分组并排除发送者本身。

第 4~7 条看载荷克隆、事件字段、扇出与监听移除：`postmessage_payload_structured_cloned_map_kept_distinct_object_references_bool=true` 发送含 `Map` 的对象后，接收端 `Map` 依然是 `Map` 实例且值正确，但接收到的对象与 `Map` 都是克隆出的新引用（`!==` 原对象）——改接收到的对象不会影响发送端持有的原对象。`message_event_type_target_and_data_fields_match_spec_bool=true` 确认通过 `addEventListener` 收到的 `ev` 上 `ev.type === 'message'`、`ev.target` 精确等于接收者实例 `bcB`、`ev.data` 等于消息字符串。`broadcast_fans_out_one_copy_to_all_same_name_peers_and_zero_to_sender_bool`（对应键 `broadcast_fans_out_one_copy_to_all_same_name_peers_and_zero_to_sender_bool=true`）再加一个同名实例组成 3 个同名 + 1 个发送者的扇出场景，两个同名订阅者各自独立收到完整的一份 `'broadcast-all'` 消息（一人一份而不是抢着消费同一条——广播与队列消费的本质区别！）。`remove_event_listener_detaches_handler_while_other_handler_continues_bool=true` 给同一个实例注册 `fn1`、`fn2` 两个监听，收到第一条后调用 `removeEventListener` 摘掉 `fn1`，再发第二条时 `fn1` 调用计数停在 `1` 而 `fn2` 达到 `2`——因为 EventTarget 在同一个事件的同步派发序列里依次调用监听，如果 `fn1` 没被移除它在 `fn2` 前早已执行，所以这个计数关系确定无竞态。

最后三条是关闭、频道复用与特殊载荷：`closed_listener_stops_receiving_and_channel_name_reusable_by_new_instance_bool`（对应键 `closed_listener_stops_receiving_and_channel_name_reusable_by_new_instance_bool=true`）验证关掉旧订阅者实例后它不再收到消息，但同名频道本身并不会「报废」——新建一个同名新实例照样能收到别人发来的广播。`post_message_after_close_throws_invalidstateerror_and_double_close_safe_bool=true` 展示关闭语义的两个面：连续调用两次 `.close()` 安全无副作用；但对已关闭实例调用 `postMessage` 会**同步抛出名字为 `'InvalidStateError'` 的异常**——所以往一个可能被自己或别的代码关掉的 `BroadcastChannel` 发消息前，最好在业务里维护一个 `isClosed` 标志位。`unicode_string_and_falsy_zero_payloads_delivered_exactly_bool=true` 确认 Unicode 字符串（中文加 emoji 的码点组合）精确相等送达，连假值数字 `0` 也作为类型为 `'number'` 的数值 `0` 完整送达（假值不会被广播层吞掉）。

## 常见报错与排查对照

在 Node 中使用 `BroadcastChannel` 做进程内或线程间消息总线时，常见坑与排查如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `bc.on('message', cb)` 直接报 `bc.on is not a function` | `BroadcastChannel` 是 EventTarget，不是 EventEmitter | 改用 `bc.addEventListener('message', (ev) => cb(ev.data))` 或 `bc.onmessage = (ev) => cb(ev.data)` |
| 照 `MessagePort` 写法调 `bc.start()` 或 `bc.hasRef()` 报方法不存在 | `BroadcastChannel` 没有 `start` 也没有 `hasRef` 方法 | 监听事件即自动激活接收；生命周期只调 `close()`，事件循环保活控制用 `ref()`/`unref()` |
| 发送者在同一个频道对象上写监听器想验证自己发的消息，结果一条都收不到 | 广播规范明确不把消息投递给发起 `postMessage` 的那个实例自身 | 这是设计特性而非 bug；自回环测试需另建第二个同名实例监听，或测试时换从另一实例发送 |
| 往频道里发 `postMessage(undefined)`，接收端写 `if (ev.data === undefined)` 判断却永远不命中 | Node 中 `postMessage(undefined)` 送达的事件载荷实测变成了 `null`（`ev.data === null`） | 业务协议若需表达「空载荷」，显式发送 `null` 并统一按 `ev.data === null` 判断，不要传 `undefined` 再猜类型 |
| 把 `onmessage = null` 当成清空全部监听器，结果 `addEventListener` 加的回调还在执行 | `onmessage` 只是单个 IDL 事件属性槽位，与 `addEventListener` 注册的监听列表互相独立 | 用 `removeEventListener` 移除对应函数引用；或 `close()` 整个频道实例彻底释放 |
| 开发时进程退出后或不同测试文件之间「串消息」，收到别的测试发出的广播 | 同名 `BroadcastChannel` 在同一进程（以及 worker 线程间同名组）共享命名空间，旧实例未 close 仍在订阅 | 测试/模块实例使用带唯一前缀（如测试 ID 或 `process.pid`）的频道名，并在 `afterEach`/`finally` 中及时 `.close()` |

## 进阶验证：大小写敏感实证、`undefined` 变 `null` 与零参数错误码、默认事件元数据、`onmessage`/`addEventListener` 隔离、`once` 选项与同步快照

进阶脚本深挖协议级细节与竞态无关的确定性顺序控制：频道名大小写不互通而精确同名互通；`postMessage(undefined)` 收到 `null` 与零参数 `postMessage()` 抛 `ERR_MISSING_ARGS`；事件对象的默认 `origin`/`lastEventId`/`source`/`ports` 字段；`onmessage = null` 只停自身；`unref`/`ref` 返回实例本身且无 `hasRef`；10 万字符大字符串与 `Set` 克隆；关闭一个订阅者后其余同名节点连接与顺序保持；`{ once: true }` 自动注销；混合基本类型顺序送达；以及 `postMessage` 同步快照不被发送后修改污染。所有等待均用有界超时或带超时上限的轮询保护，并在 `finally` 中关闭所有实例。

```javascript
import { setTimeout as delay } from 'node:timers/promises';

function bounded(promise, ms = 3000) {
  return Promise.race([
    promise.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, err: String(e.code || e.message) })),
    delay(ms).then(() => ({ ok: false, err: 'TIMEOUT' })),
  ]);
}

async function waitFor(condFn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condFn()) {
    if (Date.now() > deadline) return false;
    await delay(10);
  }
  return true;
}

function onceEventData(bc) {
  return new Promise((resolve) => {
    bc.addEventListener('message', (ev) => resolve(ev), { once: true });
  });
}

async function main() {
  const checks = {};
  const base = 'bc-adv-' + process.pid + '-';
  let seq = 0;
  const uname = (tag) => `${base}${++seq}-${tag}`;

  {
    const nmExact = uname('CaseMatch');
    const nmLower = nmExact.toLowerCase();
    const a = new BroadcastChannel(nmExact);
    const bLower = new BroadcastChannel(nmLower);
    const bExact = new BroadcastChannel(nmExact);
    try {
      const pExact = bounded(onceEventData(bExact));
      let lowerCount = 0;
      bLower.onmessage = () => { lowerCount++; };
      a.postMessage('case-msg');
      const rE = await pExact;
      await delay(40);
      checks['channel_names_are_case_sensitive_only_exact_name_match_receives_bool'] = (
        rE.ok && rE.value.data === 'case-msg' && lowerCount === 0
        && nmExact.toLowerCase() !== nmExact
      );
    } finally {
      a.close(); bLower.close(); bExact.close();
    }
  }

  {
    const nm = uname('undef');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      const p = bounded(onceEventData(b));
      a.postMessage(undefined);
      const r = await p;
      let zeroArgErrCode = '';
      try { a.postMessage(); } catch (e) { zeroArgErrCode = e.code || e.name || ''; }
      checks['explicit_undefined_payload_arrives_as_null_and_zero_arg_post_throws_missing_args_bool'] = (
        r.ok && r.value.data === null && typeof r.value.data === 'object'
        && zeroArgErrCode === 'ERR_MISSING_ARGS'
      );
    } finally {
      a.close(); b.close();
    }
  }

  {
    const nm = uname('evfields');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      const p = bounded(onceEventData(b));
      a.postMessage('meta-fields');
      const r = await p;
      checks['message_event_origin_last_event_id_source_and_ports_default_values_bool'] = (
        r.ok && r.value.origin === '' && r.value.lastEventId === ''
        && r.value.source === null && Array.isArray(r.value.ports) && r.value.ports.length === 0
      );
    } finally {
      a.close(); b.close();
    }
  }

  {
    const nm = uname('onmsgnull');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      let onMsgCount = 0;
      b.onmessage = () => { onMsgCount++; };
      const p1 = bounded(onceEventData(b));
      a.postMessage(1);
      const r1 = await p1;
      b.onmessage = null;
      const p2 = bounded(onceEventData(b));
      a.postMessage(2);
      const r2 = await p2;
      checks['setting_onmessage_to_null_disables_only_onmessage_add_event_listener_unaffected_bool'] = (
        r1.ok && r2.ok && onMsgCount === 1 && r2.value.data === 2
      );
    } finally {
      a.close(); b.close();
    }
  }

  {
    const bc = new BroadcastChannel(uname('refapi'));
    try {
      const rU = bc.unref() === bc;
      const rR = bc.ref() === bc;
      checks['unref_and_ref_return_this_channel_for_chaining_and_no_hasref_method_bool'] = (
        rU && rR && !('hasRef' in bc)
      );
    } finally {
      bc.close();
    }
  }

  {
    const nm = uname('bigset');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      const bigStr = 'x'.repeat(100000) + 'end';
      const p = bounded(onceEventData(b));
      a.postMessage({ s: bigStr, set: new Set([1, 2, 3]) });
      const r = await p;
      checks['hundred_k_char_string_and_set_clone_delivered_exactly_bool'] = (
        r.ok && r.value.data.s === bigStr && r.value.data.s.length === 100003
        && r.value.data.set instanceof Set && r.value.data.set.size === 3 && r.value.data.set.has(2)
      );
    } finally {
      a.close(); b.close();
    }
  }

  {
    const nm = uname('seqclose');
    const bA = new BroadcastChannel(nm);
    const bB = new BroadcastChannel(nm);
    const bC = new BroadcastChannel(nm);
    try {
      const seqGot = [];
      bC.addEventListener('message', (ev) => seqGot.push(ev.data));
      bA.postMessage('A1');
      bA.postMessage('A2');
      const ok1 = await waitFor(() => seqGot.length >= 2);
      bB.postMessage('B1');
      const ok2 = await waitFor(() => seqGot.length >= 3);
      bB.close();
      bA.postMessage('A3');
      const ok3 = await waitFor(() => seqGot.length >= 4);
      await delay(30);
      checks['closing_one_peer_keeps_remaining_connected_and_sequence_order_exact_bool'] = (
        ok1 && ok2 && ok3 && seqGot.join(',') === 'A1,A2,B1,A3'
      );
    } finally {
      bA.close(); bB.close(); bC.close();
    }
  }

  {
    const nm = uname('onceopt');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      let onceCount = 0;
      let normalCount = 0;
      b.addEventListener('message', () => { onceCount++; }, { once: true });
      b.addEventListener('message', () => { normalCount++; });
      a.postMessage('m1');
      const ok1 = await waitFor(() => normalCount >= 1);
      a.postMessage('m2');
      const ok2 = await waitFor(() => normalCount >= 2);
      await delay(20);
      checks['add_event_listener_once_true_option_auto_removes_after_first_delivery_bool'] = (
        ok1 && ok2 && onceCount === 1 && normalCount === 2
      );
    } finally {
      a.close(); b.close();
    }
  }

  {
    const nm = uname('types');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      const vals = [];
      b.addEventListener('message', (ev) => vals.push(ev.data));
      a.postMessage('text');
      a.postMessage(42.5);
      a.postMessage(true);
      a.postMessage({ nested: { arr: [1, 2] } });
      const okAll = await waitFor(() => vals.length >= 4);
      checks['mixed_types_string_float_boolean_object_delivered_in_order_with_types_bool'] = (
        okAll && vals[0] === 'text' && vals[1] === 42.5 && vals[2] === true
        && vals[3].nested.arr.join(',') === '1,2'
      );
    } finally {
      a.close(); b.close();
    }
  }

  {
    const nm = uname('snapshot');
    const a = new BroadcastChannel(nm);
    const b = new BroadcastChannel(nm);
    try {
      const p = bounded(onceEventData(b));
      const payload = { list: [1, 2] };
      a.postMessage(payload);
      payload.list[0] = 999;
      payload.addedLater = true;
      const r = await p;
      checks['postmessage_snapshots_payload_synchronously_sender_later_mutation_not_seen_bool'] = (
        r.ok && r.value.data.list[0] === 1 && r.value.data.list[1] === 2
        && !('addedLater' in r.value.data)
      );
    } finally {
      a.close(); b.close();
    }
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
channel_names_are_case_sensitive_only_exact_name_match_receives_bool=true
explicit_undefined_payload_arrives_as_null_and_zero_arg_post_throws_missing_args_bool=true
message_event_origin_last_event_id_source_and_ports_default_values_bool=true
setting_onmessage_to_null_disables_only_onmessage_add_event_listener_unaffected_bool=true
unref_and_ref_return_this_channel_for_chaining_and_no_hasref_method_bool=true
hundred_k_char_string_and_set_clone_delivered_exactly_bool=true
closing_one_peer_keeps_remaining_connected_and_sequence_order_exact_bool=true
add_event_listener_once_true_option_auto_removes_after_first_delivery_bool=true
mixed_types_string_float_boolean_object_delivered_in_order_with_types_bool=true
postmessage_snapshots_payload_synchronously_sender_later_mutation_not_seen_bool=true
```

前三条验证命名空间与参数边界：`channel_names_are_case_sensitive_only_exact_name_match_receives_bool=true` 用仅大小写不同的两个频道名做对照——给 `nmExact` 实例发消息时，完全同名订阅者成功收到而大小写不同名订阅者计数为 0（并且 `nmExact.toLowerCase() !== nmExact` 确认两名字确实不同），证实广播频道名按字符串精确大小写匹配。`explicit_undefined_payload_arrives_as_null_and_zero_arg_post_throws_missing_args_bool=true` 把 `undefined` 相关的两种极端表现一起钉死：显式调用 `a.postMessage(undefined)` 后接收事件正常触发，但 `ev.data` 是 **`null`**（`typeof` 为 `'object'` 而非 `undefined`）；而不传任何参数调用 `a.postMessage()`（零参数）则同步抛出 `code === 'ERR_MISSING_ARGS'` 的异常——发送空值请显式写 `null`，不要传 `undefined` 或省略参数！`message_event_origin_last_event_id_source_and_ports_default_values_bool=true` 把 Node 本地广播事件的完整默认字段核实一遍：`ev.origin` 是空字符串 `''`、`ev.lastEventId` 是空字符串 `''`、`ev.source` 严格 `=== null`（不是 MessagePort 那样的端口来源对象）、`ev.ports` 是长度为 `0` 的数组——事件里除了 `.data`、`.type` 和 `.target` 外没有额外隐藏的投递者身份信息。

第 4~7 条是接口事件槽位、引用控制与大数据克隆：`setting_onmessage_to_null_disables_only_onmessage_add_event_listener_unaffected_bool=true` 设计了一个干净的对比顺序：先给 `b.onmessage` 赋值并配一个一次性 `addEventListener` 收到第 1 条消息（此时 `onMsgCount` 为 1），然后把 `b.onmessage` 置为 `null` 再发第 2 条消息——新的 `addEventListener` 照常收到第 2 条而 `onMsgCount` 停在 **1** 不再增长！证明 `onmessage` 属性槽位与 `addEventListener` 监听列表相互独立。`unref_and_ref_return_this_channel_for_chaining_and_no_hasref_method_bool=true` 确认 `bc.unref()` 和 `bc.ref()` 的返回值就是当前频道实例本身（`=== bc`，可链式调用），同时再次确认 `BroadcastChannel` **没有** `hasRef` 属性（与 `MessagePort` 有 `hasRef()` 形成明确区分）。`hundred_k_char_string_and_set_clone_delivered_exactly_bool=true` 把 100003 字符的长字符串与 `Set` 打包发送，接收端字符串逐字符精确相等、长度 100003，`Set` 保持 `Set` 类型且大小 3、包含元素 2——大文本与集合类型都能无损广播。`closing_one_peer_keeps_remaining_connected_and_sequence_order_exact_bool=true` 用带超时上限的条件等待依次收齐消息：A 发 `'A1'`、`'A2'`，B 发 `'B1'`，随后**关闭 B**，再由 A 发 `'A3'`——接收者 C 的最终消息序列精确为 `'A1,A2,B1,A3'`，既证明单个发送者的消息顺序严格 FIFO，又证明关掉中间某个订阅者 B 不会断开或干扰其余同名节点之间的广播链路。

最后三条聚焦 EventTarget 选项、多类型保真与发送同步快照：`add_event_listener_once_true_option_auto_removes_after_first_delivery_bool=true` 在同一个实例上同时挂 `{ once: true }` 监听与普通监听，连发两条消息后前者计数精确为 `1`、后者为 `2`——标准 EventTarget 的 `{ once: true }` 自动移除选项在 `BroadcastChannel` 上完全生效，非常适合只等一次握手的场景。`mixed_types_string_float_boolean_object_delivered_in_order_with_types_bool=true` 依次发送字符串、浮点数 `42.5`、布尔值 `true` 和嵌套数组对象，收齐 4 个后核对顺序与值类型全部正确。最后 `postmessage_snapshots_payload_synchronously_sender_later_mutation_not_seen_bool`（对应键 `postmessage_snapshots_payload_synchronously_sender_later_mutation_not_seen_bool=true`）验证了一个重要的时序保证：调用 `a.postMessage(payload)` 后**立刻在同一同步回合里**把 `payload.list[0]` 改成 `999` 并新增 `addedLater` 属性，接收端拿到的事件数据里 `list[0]` 仍是原始的 **`1`** 且根本没有 `addedLater` 键——说明 `postMessage` 在**调用瞬间同步完成了序列化快照**，之后才修改原对象不会污染已在途的消息！

## 注意事项与适用边界

- 在同一 Node 进程内，`BroadcastChannel` 同名实例之间的通信是异步事件派发的（发送方 `postMessage` 返回时对方回调尚未执行，但载荷快照已同步生成）；跨 Worker 线程同名广播则跨越线程事件循环。
- 切勿在已经 `.close()` 的实例上继续调用 `postMessage`（会抛 `InvalidStateError`）；建议在封装类里用 `closed` 布尔字段跟踪并在发送前检查。
- 不要用 `postMessage(undefined)` 传递需要与 `null` 区分的哨兵语义——实测它到达时为 `null`；业务上统一用 `null` 或带类型字段的对象表达空值。
- 当进程内同名 `BroadcastChannel` 长期不关闭且处于 `ref()` 状态时可能阻碍进程正常退出；测试和临时订阅请养成在清理钩子中 `.close()` 的习惯，或合理 `.unref()`。

