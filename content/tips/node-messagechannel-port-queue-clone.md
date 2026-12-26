---
title: Node MessageChannel 与 MessagePort 实测：同步 receiveMessageOnPort 队列、克隆丢原型、Transfer
  与 close 事件双端触发
slug: node-messagechannel-port-queue-clone
summary: 实测 MessageChannel 消息队列同步读取、结构化克隆、端口转移与关闭语义。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-21'
publishedAt: '2026-10-21'
tags:
- nodejs
- messagechannel
- messageport
- 结构化克隆
- 进程内通信
---

Node 的 `node:worker_threads` 提供 `MessageChannel` 和 `MessagePort`，不开任何 Worker 线程就能在当前进程内创建一对互相连通的端口，用基于结构化克隆的消息队列做解耦通信、测试克隆语义或向线程传递端点。

很多人把 Node 的 `MessagePort` 当成浏览器端口或普通 EventEmitter 混用，结果踩进几个真实陷阱：Node 里 `.on('message')` 传的是**消息数据本身**而 `.onmessage` 传的是带 `.data` 的事件对象；`receiveMessageOnPort(port)` 可以在**同一同步代码片段里不 await 就读到刚 post 的消息**并和事件监听器共享消费同一个队列；`close()` 其中一个端口会让**两端都触发 `'close'` 事件**，而且关闭后再 `postMessage` **不会抛错**（消息静默丢失）！另外它并不支持 `for await` 异步迭代，初始 `hasRef()` 也是 `false`。本文在 Node v26.13.1 上逐项实测并给出干净关闭端口不挂住进程退出的写法。

## 操作与核心参数

核心示例对比三种收发方式（`.on('message')`、`.onmessage` 事件对象、`receiveMessageOnPort` 同步读取）、结构化克隆保留与丢失的类型，以及 `close` 后仍能 drain 已排队消息的边界：

```javascript
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';

async function main() {
  // 1. .on('message') receives raw data; .onmessage receives MessageEvent
  {
    const { port1, port2 } = new MessageChannel();
    try {
      const viaOn = new Promise((resolve) => port2.on('message', (m) => resolve(m)));
      port1.postMessage({ kind: 'hello' });
      console.log('.on(message) got raw payload:', (await viaOn).kind === 'hello');

      const viaOnMsg = new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev); });
      port1.postMessage('second-msg');
      const ev = await viaOnMsg;
      console.log('.onmessage event data and target check:', ev.data === 'second-msg', ev.target === port2);
    } finally {
      port1.close();
      port2.close();
    }
  }

  // 2. receiveMessageOnPort reads synchronously right after postMessage
  {
    const { port1, port2 } = new MessageChannel();
    try {
      port1.postMessage('sync-payload');
      const r1 = receiveMessageOnPort(port2);
      const r2 = receiveMessageOnPort(port2);
      console.log('sync r1.message:', r1.message, 'empty second call is undefined:', r2 === undefined);
    } finally {
      port1.close();
      port2.close();
    }
  }

  // 3. Transfer ArrayBuffer detaches sender
  {
    const { port1, port2 } = new MessageChannel();
    try {
      const ab = new ArrayBuffer(8);
      new Uint8Array(ab)[0] = 7;
      const p = new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); });
      port1.postMessage({ ab }, [ab]);
      console.log('sender buffer detached synchronously (byteLength=0):', ab.byteLength === 0);
      const got = await p;
      console.log('receiver got buffer size:', got.ab.byteLength);
    } finally {
      port1.close();
      port2.close();
    }
  }

  // 4. Close one end -> both emit close event; post after close silent
  {
    const { port1, port2 } = new MessageChannel();
    let closeCount = 0;
    port1.on('close', () => { closeCount++; });
    port2.on('close', () => { closeCount++; });
    port1.close();
    await new Promise((r) => setTimeout(r, 20));
    console.log('closing port1 fired close on both ports (count=2):', closeCount === 2);
    let postThrew = false;
    try { port1.postMessage('late'); } catch { postThrew = true; }
    console.log('postMessage after close threw (expected false):', postThrew);
    port2.close();
  }
}

main();
```

| 实测行为细节 | 签名或用法 | 实测行为细节 |
|---|---|---|
| `new MessageChannel()` | 从 `node:worker_threads` 导入 | 返回 `{ port1, port2 }` 一对互联端口；每个端口同时具备 EventEmitter 接口（`.on`/`.off`）和 `start`/`close`/`ref`/`unref`/`hasRef` 方法 |
| `.on('message', listener)` vs `.onmessage` | 两种接收回调注册方式 | `.on('message', (m) => ...)` 参数 `m` 直接是消息值本身；`.onmessage = (ev) => ...` 的参数是 MessageEvent（`ev.data` 为消息值、`ev.target` 为接收端口、`ev.ports` 为端口数组）；两种方式都不用手动调 `.start()` |
| `receiveMessageOnPort(port)` | 同步从端口消息队列取出一个消息，无消息返回 `undefined` | 同步 `postMessage` 后**同一同步回合立刻调用**就能拿到 `{ message: 值 }`；空队列返回裸 `undefined`；与事件监听器消费同一个底层队列 |
| 结构化克隆保留的类型 | `Map`、`Uint8Array`、`Error`、`BigInt`、`Date`、`RegExp`、循环引用等 | `Map`/`Error`/`Date`/`RegExp` 实例类型保留，`123n` 仍为 bigint；对象自引用循环克隆后 `clone.self === clone` 保持引用自洽 |
| 自定义类实例克隆 | 如 `new MyClass()` 的对象 | 自身字段值保留，但**原型丢失**：接收端 `instanceof MyClass` 为 `false`（变普通对象，原型方法不随之传递） |
| Transfer 列表转移 `ArrayBuffer` | `port.postMessage({ buf: ab }, [ab])` | 发送端 `ab` 在 `postMessage` 调用后**立刻同步被 detach（`byteLength` 变 0）**，接收端拿到完整字节；函数与重复转移项抛 `DataCloneError`（`e.code` 为数字 `25`） |
| Transfer 列表转移 `MessagePort` | 把另一个通道的端口放进 transfer 数组 | 接收端既在 `ev.data` 属性里拿到端口，也在 `ev.ports` 数组里看到 1 个端口；原发送侧仍持另一端可通过它双向通信 |
| `hasRef` / `ref` / `unref` | 控制端口是否阻止 Node 事件循环退出 | 实测新建 `MessageChannel()` 的端口初始 `hasRef()` 为 **`false`**；`unref()` 后为 false，`ref()` 后为 true |
| 异步迭代器 `[Symbol.asyncIterator]` | 尝试 `for await (const m of port)` | Node v26.13.1 的 `MessagePort` **不是 async iterable**（`port[Symbol.asyncIterator]` 为 `undefined`），用事件监听或 `receiveMessageOnPort` |
| `close()` 与 `'close'` 事件 | 关闭端口 | 关闭一端会同时触发**两端**的 `'close'` 事件；重复 `close()` 安全；关闭后 `postMessage` 不抛错但消息不送达；`receiveMessageOnPort` 仍可把已排队旧消息读出来 |

## 实测场景：在进程内搭一个解耦任务分发小管道，并正确处理队列、克隆与端口关闭

在插件系统或单进程多模块协作里，用一对 `MessageChannel` 端口解耦消息收发很顺手，但要守住三条纪律：第一，明确只用一种消费模式——要么事件回调（`.on('message')` 或 `.onmessage`），要么 `receiveMessageOnPort` 同步轮询，不要混着写导致消息被一方悄悄抢走；第二，传自定义类实例时不要指望对方拿到原型方法（只传纯数据字段，或者显式传类名标识在接收端工厂还原）；第三，做资源清理时两端都要 `.close()`，并知道关闭后的发送是静默丢弃而不是抛异常。下面完整基础脚本 10 项断言在每个独立端口对上测试并在 `finally` 中关闭两端（保证测试结束后 Node 进程干净退出，不会因端口句柄未关而挂起）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

function bounded(promise, ms = 3000) {
  return Promise.race([
    promise.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, err: String(e.code || e.message) })),
    delay(ms).then(() => ({ ok: false, err: 'TIMEOUT' })),
  ]);
}

async function main() {
  const checks = {};

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const p = once(port2, 'message');
      port1.postMessage('direct-delivery');
      const r = await bounded(p);
      checks['on_message_event_delivers_without_manual_port_start_bool'] = (
        r.ok && r.value[0] === 'direct-delivery' && typeof port1.start === 'function'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    const got = [];
    let doneResolve;
    const doneP = new Promise((res) => { doneResolve = res; });
    try {
      port2.on('message', (m) => {
        got.push(m);
        if (got.length === 3) doneResolve();
      });
      port1.postMessage('m1');
      port1.postMessage('m2');
      port1.postMessage('m3');
      const r = await bounded(doneP);
      checks['multiple_sync_posts_delivered_in_fifo_order_to_event_listener_bool'] = (
        r.ok && got.length === 3 && got.join(',') === 'm1,m2,m3'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      port1.postMessage('sync-test');
      const r1 = receiveMessageOnPort(port2);
      const r2 = receiveMessageOnPort(port2);
      checks['receive_message_on_port_reads_queue_synchronously_then_returns_undefined_bool'] = (
        r1 !== undefined && typeof r1 === 'object' && r1.message === 'sync-test' && r2 === undefined
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const p = bounded(new Promise((resolve) => {
        port2.onmessage = (ev) => resolve(ev);
      }));
      port1.postMessage('evt-payload');
      const r = await p;
      checks['onmessage_handler_gets_message_event_with_data_target_and_ports_array_bool'] = (
        r.ok && r.value.data === 'evt-payload' && r.value.target === port2 && r.value.ports.length === 0
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const p = bounded(new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); }));
      port1.postMessage(['hello', new Map([['k', 1]]), new Uint8Array([7, 8])]);
      const r = await p;
      checks['structured_clone_preserves_map_and_uint8array_typed_values_bool'] = (
        r.ok && r.value[0] === 'hello' && r.value[1] instanceof Map
        && r.value[1].get('k') === 1 && Array.from(r.value[2]).join(',') === '7,8'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    class CustomBox { constructor() { this.v = 7; } }
    const { port1, port2 } = new MessageChannel();
    try {
      const p = bounded(new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); }));
      port1.postMessage({ f: new CustomBox(), err: new Error('boom'), big: 123n });
      const r = await p;
      checks['structured_clone_keeps_plain_fields_error_and_bigint_but_drops_custom_prototype_bool'] = (
        r.ok && r.value.f.v === 7 && !(r.value.f instanceof CustomBox)
        && r.value.err instanceof Error && r.value.err.message === 'boom'
        && typeof r.value.big === 'bigint' && r.value.big === 123n
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const ab = new ArrayBuffer(16);
      new Uint8Array(ab)[0] = 99;
      const p = bounded(new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); }));
      port1.postMessage({ buf: ab }, [ab]);
      const senderLenImmediately = ab.byteLength;
      const r = await p;
      checks['transfer_list_detaches_sender_arraybuffer_and_receiver_gets_bytes_bool'] = (
        senderLenImmediately === 0 && r.ok
        && r.value.buf.byteLength === 16 && new Uint8Array(r.value.buf)[0] === 99
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      let fnErr = null;
      try { port1.postMessage(() => 1); } catch (e) { fnErr = e; }
      const ab2 = new ArrayBuffer(8);
      let dupErr = null;
      try { port1.postMessage({ ab2 }, [ab2, ab2]); } catch (e) { dupErr = e; }
      checks['uncloneable_function_and_duplicate_transfer_entries_throw_datacloneerror_code_25_bool'] = (
        fnErr !== null && fnErr.name === 'DataCloneError' && fnErr.code === 25 && fnErr instanceof Error
        && dupErr !== null && dupErr.code === 25
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    port1.close(); port2.close();
    let noThrowAfterClose = true;
    try {
      port1.postMessage('after-close-msg');
    } catch {
      noThrowAfterClose = false;
    }
    checks['post_message_after_port_close_does_not_throw_bool'] = noThrowAfterClose;
  }

  {
    const { port1, port2 } = new MessageChannel();
    let doubleCloseOk = true;
    try {
      port1.close();
      port1.close();
      port2.close();
    } catch {
      doubleCloseOk = false;
    }
    checks['port_close_method_is_idempotent_and_has_start_method_bool'] = (
      doubleCloseOk && typeof port2.start === 'function' && typeof port2.close === 'function'
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
on_message_event_delivers_without_manual_port_start_bool=true
multiple_sync_posts_delivered_in_fifo_order_to_event_listener_bool=true
receive_message_on_port_reads_queue_synchronously_then_returns_undefined_bool=true
onmessage_handler_gets_message_event_with_data_target_and_ports_array_bool=true
structured_clone_preserves_map_and_uint8array_typed_values_bool=true
structured_clone_keeps_plain_fields_error_and_bigint_but_drops_custom_prototype_bool=true
transfer_list_detaches_sender_arraybuffer_and_receiver_gets_bytes_bool=true
uncloneable_function_and_duplicate_transfer_entries_throw_datacloneerror_code_25_bool=true
post_message_after_port_close_does_not_throw_bool=true
port_close_method_is_idempotent_and_has_start_method_bool=true
```

![Node MessageChannel 与 MessagePort 实测：同步 receiveMessageOnPort 队列、克隆丢原型、Transfer 与 close 事件双端触发 终端实测输出截图](/images/node-messagechannel-port-queue-clone-output.png)

前四条验证收发三种形态：`on_message_event_delivers_without_manual_port_start_bool=true` 证明先挂 `once(port2, 'message')` 再 `postMessage` 时，无需手动调 `start()` 就能收到 `'direct-delivery'`（Node 的事件监听模式自动启动端口消息派发），且 `port1.start` 确实是函数。`multiple_sync_posts_delivered_in_fifo_order_to_event_listener_bool=true` 连续同步发 `'m1'`、`'m2'`、`'m3'`，事件回调按先进先出顺序依次收到并拼出 `'m1,m2,m3'`。`receive_message_on_port_reads_queue_synchronously_then_returns_undefined_bool`（对应键 `receive_message_on_port_reads_queue_synchronously_then_returns_undefined_bool=true`）是本篇最核心的一个惊喜：执行 `port1.postMessage('sync-test')` 后**不 `await`、不 `setTimeout`，紧接着同步下一行**调 `receiveMessageOnPort(port2)`，就能立刻拿到 `{ message: 'sync-test' }` 对象；再调一次空队列返回的是裸 `undefined`。也就是说消息进入接收队列是同步可见的，异步的只是 EventEmitter 回调派发时机。`onmessage_handler_gets_message_event_with_data_target_and_ports_array_bool=true` 验证 `.onmessage` 回调拿到事件对象：`ev.data` 是 `'evt-payload'`、`ev.target === port2` 为 true、未传递端口时 `ev.ports.length` 为 `0`。

第 5~6 行说明结构化克隆「保留什么、丢什么」：`structured_clone_preserves_map_and_uint8array_typed_values_bool=true` 确认 `Map` 实例与映射值、`Uint8Array` 元素都完整保留（类型不是普通对象而是真正的 `Map`）。`structured_clone_keeps_plain_fields_error_and_bigint_but_drops_custom_prototype_bool=true` 用自定义类实例配合 `Error` 和 `BigInt` 对照：`Error` 仍是 `Error` 实例且 `.message` 为 `'boom'`，`123n` 仍是 `bigint`，但自定义类实例的字段 `v` 保留为 `7` 而 `instanceof CustomBox` 变成 **`false`**——原型链没有被克隆过去，方法全部丢失！

第 7~10 行是 Transfer、异常、关闭后的行为细节：`transfer_list_detaches_sender_arraybuffer_and_receiver_gets_bytes_bool`（对应键 `transfer_list_detaches_sender_arraybuffer_and_receiver_gets_bytes_bool=true`）在 `postMessage({ buf: ab }, [ab])` 执行后的**同一同步时刻**立刻读取 `ab.byteLength`，结果已经是 `0`（发送端所有权被立即转移走、原缓冲被 detach），接收端随后拿到 `16` 字节缓冲且第 1 字节仍是 `99`。`uncloneable_function_and_duplicate_transfer_entries_throw_datacloneerror_code_25_bool=true` 验证两种常见错误都同步抛出 `Error`：传函数（不可克隆）抛出的错误 `.name` 为 `'DataCloneError'`、`.code` 为**数字 `25`**（旧式 DOMException 遗留数字码，不是字符串 `'ERR_...'`）；把同一个 `ArrayBuffer` 在 transfer 列表里写两次同样抛 `code === 25` 错误。`post_message_after_port_close_does_not_throw_bool=true` 实测两端都 `close()` 后再对 `port1` 调 `postMessage` **不会抛任何异常**（静默不送达），所以业务层不能用 `try/catch` 包住 `postMessage` 来判断「发送失败/通道已关闭」。最后 `port_close_method_is_idempotent_and_has_start_method_bool=true` 确认重复调用 `.close()` 不报错且端口具备标准 `start`/`close` 方法。

## 常见报错与排查对照

使用 Node `MessageChannel` 时最容易踩的六个坑与正确做法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写成 `for await (const msg of port) { ... }` 想优雅消费消息流，运行直接抛类型错误 | Node 的 `MessagePort` 未实现 `Symbol.asyncIterator`（不是异步可迭代对象） | 改用 `port.on('message', cb)`、`port.onmessage = cb` 回调，或在循环里用带延时的 `receiveMessageOnPort(port)` 轮询 |
| 既给端口挂了 `on('message')` 监听器又用 `receiveMessageOnPort` 读队列，发现有的消息「丢了」 | 事件派发和 `receiveMessageOnPort` 从**同一个底层消息队列**取数据，先被一方读走另一方就再也收不到 | 每条链路固定一种消费方式；测试工具若要旁路检查消息，应在发送侧镜像记录而不是抢业务端口的队列 |
| 传递自定义类实例给对方，在接收端调用它的原型方法报 `obj.method is not a function` | 结构化克隆只拷贝可序列化自有属性，普通对象原型不随自定义类构造器走 | 只传纯数据（`plain object` + 显式 `type` 标签），接收端按类型标签通过工厂函数重新构造有方法的对象实例 |
| 以为 `postMessage` 之后包在 `try/catch` 里就能捕获「对方已关闭」的发送失败 | 对已关闭端口调用 `postMessage` 静默丢弃消息、不抛异常 | 自己在 `'close'` 回调里维护 `closed = true` 标志，发送前先检查标志位并拒绝发送 |
| 脚本末尾忘记关闭端口，Node 进程一直挂住不退出 | 处于 ref 状态（或调用 `ref()`）的活跃端口会保持事件循环存活 | 使用完毕后成对调用 `port1.close(); port2.close()`；若只是暂时不希望阻塞退出可调用 `.unref()`，需要恢复保活再调 `.ref()` |
| 监听 `'message'` 时按浏览器思维写 `(ev) => handle(ev.data)`，用 `.on('message')` 时拿到的是值本身导致 `ev.data` 为 `undefined` | EventEmitter 的 `'message'` 事件回调直接传消息值本身；只有 `.onmessage` 属性回调（及 `MessageEvent` 监听器）给事件包装对象 | `.on('message', (data) => ...)` 里直接用 `data`；`.onmessage = (ev) => ...` 里才读 `ev.data` |

## 进阶验证：`hasRef` 初始值、不可异步迭代、端口端点嵌套转移、循环引用/Date/RegExp 克隆与双端 `close` 事件

进阶脚本把更隐蔽的对象图、端点拓扑和生命周期行为一次跑完：实测新建端口 `hasRef()` 的初始值和 `ref`/`unref` 切换；确认 `Symbol.asyncIterator` 不存在；把一个 `MessagePort` 通过另一个通道 transfer 给对方并通过原对端发消息验证链路连通；循环引用自洽、`Date`/`RegExp` 类型保留；100 条突发消息顺序；`start()` 后同步读取、同步 drain 与事件监听器抢队列、`close` 双端事件以及关闭后 drain 旧消息。所有异步等待都带超时保护并在 `finally` 中关闭所有端口。

```javascript
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

function bounded(promise, ms = 3000) {
  return Promise.race([
    promise.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, err: String(e.code || e.message) })),
    delay(ms).then(() => ({ ok: false, err: 'TIMEOUT' })),
  ]);
}

async function main() {
  const checks = {};

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const h0 = port1.hasRef();
      port1.unref();
      const hUnref = port1.hasRef();
      port1.ref();
      const hRef = port1.hasRef();
      checks['has_ref_initially_false_unref_keeps_false_and_ref_sets_true_bool'] = (
        h0 === false && hUnref === false && hRef === true
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      checks['message_port_is_not_async_iterable_symbol_async_iterator_undefined_bool'] = (
        port2[Symbol.asyncIterator] === undefined && typeof port2.on === 'function'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const outer = new MessageChannel();
    const inner = new MessageChannel();
    try {
      const recvP = bounded(new Promise((resolve) => {
        outer.port2.onmessage = (ev) => resolve({ data: ev.data, portsLen: ev.ports.length });
      }));
      outer.port1.postMessage({ nested: inner.port2 }, [inner.port2]);
      const r = await recvP;
      let subVal = null;
      let subOk = false;
      if (r.ok) {
        const receivedObj = r.value.data;
        const subRecvP = bounded(new Promise((resolve) => {
          receivedObj.nested.onmessage = (ev) => resolve(ev.data);
        }));
        inner.port1.postMessage('through-transferred-endpoint');
        const subR = await subRecvP;
        subOk = subR.ok;
        subVal = subR.ok ? subR.value : null;
        receivedObj.nested.close();
        checks['nested_message_port_transfer_event_ports_and_relay_delivery_bool'] = (
          r.value.portsLen === 1 && typeof receivedObj.nested.postMessage === 'function'
          && subOk && subVal === 'through-transferred-endpoint'
        );
      } else {
        checks['nested_message_port_transfer_event_ports_and_relay_delivery_bool'] = false;
      }
    } finally {
      outer.port1.close(); outer.port2.close();
      inner.port1.close(); inner.port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const circular = { name: 'root' };
      circular.self = circular;
      const p = bounded(new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); }));
      port1.postMessage({ c: circular });
      const r = await p;
      checks['circular_reference_graph_survives_clone_with_self_identity_bool'] = (
        r.ok && r.value.c.self === r.value.c && r.value.c.name === 'root'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const p = bounded(new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); }));
      port1.postMessage({ d: new Date(1700000000000), re: /ab+c/gi });
      const r = await p;
      checks['date_and_regexp_clone_preserves_type_time_source_and_flags_bool'] = (
        r.ok && r.value.d instanceof Date && r.value.d.getTime() === 1700000000000
        && r.value.re instanceof RegExp && r.value.re.source === 'ab+c' && r.value.re.flags === 'gi'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const arr = [];
      const p = bounded(new Promise((resolve) => {
        port2.onmessage = (ev) => { arr.push(ev.data); if (arr.length === 100) resolve(true); };
      }));
      for (let i = 0; i < 100; i++) port1.postMessage(i);
      const r = await p;
      checks['burst_hundred_sync_posts_all_delivered_in_exact_order_bool'] = (
        r.ok && arr.length === 100 && arr.every((v, i) => v === i)
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      port2.start();
      port1.postMessage('after-explicit-start');
      const r = receiveMessageOnPort(port2);
      checks['explicit_start_without_listener_still_allows_sync_receive_message_on_port_bool'] = (
        r !== undefined && r.message === 'after-explicit-start'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      port1.postMessage('first');
      const drained = receiveMessageOnPort(port2);
      const p = bounded(new Promise((resolve) => { port2.onmessage = (ev) => resolve(ev.data); }));
      port1.postMessage('second');
      const r = await p;
      checks['sync_queue_drain_consumes_first_so_later_listener_sees_only_second_bool'] = (
        drained !== undefined && drained.message === 'first' && r.ok && r.value === 'second'
      );
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    try {
      const p1Close = once(port1, 'close');
      const p2Close = once(port2, 'close');
      port1.close();
      const r = await bounded(Promise.all([p1Close, p2Close]));
      checks['closing_one_end_emits_close_event_on_both_ports_bool'] = r.ok && Array.isArray(r.value) && r.value.length === 2;
    } finally {
      port1.close(); port2.close();
    }
  }

  {
    const { port1, port2 } = new MessageChannel();
    port1.postMessage('before-close');
    port1.close(); port2.close();
    const r1 = receiveMessageOnPort(port2);
    const r2 = receiveMessageOnPort(port2);
    checks['closed_port_still_allows_draining_already_queued_messages_then_undefined_bool'] = (
      r1 !== undefined && r1.message === 'before-close' && r2 === undefined
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
has_ref_initially_false_unref_keeps_false_and_ref_sets_true_bool=true
message_port_is_not_async_iterable_symbol_async_iterator_undefined_bool=true
nested_message_port_transfer_event_ports_and_relay_delivery_bool=true
circular_reference_graph_survives_clone_with_self_identity_bool=true
date_and_regexp_clone_preserves_type_time_source_and_flags_bool=true
burst_hundred_sync_posts_all_delivered_in_exact_order_bool=true
explicit_start_without_listener_still_allows_sync_receive_message_on_port_bool=true
sync_queue_drain_consumes_first_so_later_listener_sees_only_second_bool=true
closing_one_end_emits_close_event_on_both_ports_bool=true
closed_port_still_allows_draining_already_queued_messages_then_undefined_bool=true
```

前三条揭示引用计数与端口拓扑的底层事实：`has_ref_initially_false_unref_keeps_false_and_ref_sets_true_bool=true` 显示新建 `MessageChannel()` 的端口 `hasRef()` 初始就是 **`false`**（并不是直觉以为的默认 `true`），调用 `unref()` 后仍是 `false`，显式 `ref()` 后才变成 `true`——所以如果你手动 `ref()` 了端口或开始监听消息让端口活跃，结束时要 `close()` 或 `unref()` 管理生命周期。`message_port_is_not_async_iterable_symbol_async_iterator_undefined_bool=true` 直接检查原型属性确认 `port2[Symbol.asyncIterator] === undefined`（具备普通 `.on` EventEmitter 方法但没有异步迭代协议）。`nested_message_port_transfer_event_ports_and_relay_delivery_bool=true` 演示高级的「端口能力传递」模式：创建内外两组 `MessageChannel`，把内层通道的 `inner.port2` 放进外层消息的 transfer 列表发出去后，接收端外层事件 `ev.ports.length` 精确为 `1`、`ev.data.nested` 也是可用端口对象；此时仍握在发送者手里的另一端 `inner.port1` 发送字符串后，接收端在新拿到的 `nested` 端口 `.onmessage` 上成功收到 `'through-transferred-endpoint'`——相当于把一条专用通信管道的一端「移交」给了对方。

第 4~7 条覆盖克隆与同步队列交互细节：`circular_reference_graph_survives_clone_with_self_identity_bool=true` 和 `date_and_regexp_clone_preserves_type_time_source_and_flags_bool=true` 继续验证结构化克隆相比 JSON 的强大之处：带自引用环 `c.self = c` 的对象克隆后内部引用仍然指向克隆体自身（`r.value.c.self === r.value.c` 为 true，不会死循环也不会丢关系），`Date` 对象类型与时间戳 `1700000000000` 精确保留，`RegExp` 对象的 `source`（`'ab+c'`）和 `flags`（`'gi'`）也原样保留。`burst_hundred_sync_posts_all_delivered_in_exact_order_bool=true` 一次性同步连发 `0` 到 `99` 共 100 条整数消息，通过 `.onmessage` 收满 100 条后逐下标核对 `arr[i] === i` 全部成立——队列顺序与完整性在批量突发下依然可靠。`explicit_start_without_listener_still_allows_sync_receive_message_on_port_bool=true` 说明：只要端口上没有挂任何消费消息的事件监听器，即使你手动调了 `port2.start()`，`receiveMessageOnPort(port2)` 依然能同步读出队列里的消息。

最后三条把「队列与事件共享」「close 广播」和「关闭后残留队列」三个终极细节讲透：`sync_queue_drain_consumes_first_so_later_listener_sees_only_second_bool`（对应键 `sync_queue_drain_consumes_first_so_later_listener_sees_only_second_bool=true`）先同步发 `'first'` 并用 `receiveMessageOnPort` 立刻把它读走，再挂 `.onmessage` 发送 `'second'`，结果同步读走的内容是 `'first'` 而事件回调只收到 `'second'`——两者竞争同一个队列、不会重复投递同一条消息！`closing_one_end_emits_close_event_on_both_ports_bool=true` 在调用 `port1.close()` **之前**同时给两端挂好 `once(port, 'close')` 监听再关闭 `port1`，两个 Promise 都成功 resolve——说明关闭一端时底层连接断开会**同时通知两端**触发 `'close'` 事件（因此状态标志位监听任意一端或两端都会收到关闭通知）。最后 `closed_port_still_allows_draining_already_queued_messages_then_undefined_bool`（对应键 `closed_port_still_allows_draining_already_queued_messages_then_undefined_bool=true`）给出一个很少有人知道的边界：先 `postMessage('before-close')` 让消息进队列，随后两端都 `close()`，再调 `receiveMessageOnPort(port2)` **依然读到了这条 `'before-close'`**，而第二次调用才返回 `undefined`——即 `close()` 停止接收新消息并触发关闭事件，但**不会清空端口里已经排队的历史消息**，同步 API 仍可把残留队列抽干。

## 注意事项与适用边界

- 本文测试的是同一进程内直接 `new MessageChannel()` 的端口行为；跨 `Worker` 线程传递时发送与接收事件分发发生在不同线程事件循环上，消息到达仍是异步的，但 `ArrayBuffer` transfer detach 与结构化克隆语义一致。
- `receiveMessageOnPort` 适合瞬时队列检查、单元测试断言和非阻塞轮询；如果业务上希望常驻等待消息，优先用 `.on('message')` 回调而不是高频死循环轮询浪费 CPU。
- 对 `ArrayBuffer` 做了 transfer 后发送端原缓冲已 detach（长度为 0），之后不要再读原 `Uint8Array` 视图（长度也变 0）；若发送端还要保留数据副本请在发送前自行拷贝。
- 脚本或测试中结束使用端口后务必成对 `close()`（或确认无 `ref` 句柄阻塞事件循环），否则进程可能在完成打印后仍不退出。

