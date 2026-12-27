---
title: markAsUntransferable 只拦转移不拦拷贝与标记粒度实测
slug: node-worker-threads-markasuntransferable
summary: markAsUntransferable 拦截 transfer 抛 code 25 且不分离，但不拦普通拷贝。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-21'
publishedAt: '2026-08-21'
tags:
- nodejs
- buffer
- serialization
---

本篇聚焦 node:worker_threads 里 markAsUntransferable 与 isMarkedAsUntransferable 这对窄而深的纯内存 API：它们在对象上原地打或查禁止放进 transfer 列表做所有权转移的内部标记，围绕 MessageChannel 本地投递与 structuredClone 实测转移、拷贝与错误原子性的真实边界。

先划清边界与验证方式：Worker 线程创建、线程池与多线程并发模型已有相关专文，本篇专攻「不可转移标记」这一机制本身。全程不 new Worker、不起真实工作线程，而是利用 MessageChannel 的本地端口对和 Node 26 内置的全局 structuredClone，在主线程同步调用中直接触发真实的 V8 结构化克隆序列化、transfer 列表校验与缓冲区 detach 逻辑——postMessage 调用返回的当下发送端缓冲区就已经完成分离或抛错，根本不需要起线程或等跨线程异步收消息。每组端口测试都在 finally 中调用 port1.close() 与 port2.close()，不挂多余消息监听也不调用 process.exit，进程干净自然退出且 stderr 为空。

先掌握三条基础事实。第一，markAsUntransferable 是返回 undefined 的原地标记函数且幂等，不是返回原对象的链式方法：写 tagged = markAsUntransferable(buf) 再把 tagged 当 buffer 用，或者往池数组里 push 它的返回值，都会把 undefined 当 buffer 存进去而报错或埋雷，务必保留原 buf 变量。第二，转移（transfer）会 detach 发送端内存：普通未标记 ArrayBuffer 放进 postMessage 的 transfer 列表，调用返回后发送端 byteLength 立刻变 0，底层内存移交出去；若分离的是某个 TypedArray 的底层 buffer，视图的 byteLength 也会跟着变 0。第三，标记只拦截 transfer 路径而不拦截 copy 路径：已标记对象放进 transfer 列表会同步抛 name 为 DataCloneError、code 为数字 25 的 DOMException，且原 buffer byteLength 不变、字节内容完好；但不传 transfer 列表（或传空数组）做 postMessage 或 structuredClone 拷贝照样成功。

比「能不能打标」更有生产价值的是标记的粒度与 transfer 列表成员资格判定。标记不是给一片内存区域或整个数据类型加锁，而是挂在具体 JS 对象实例身份上的内部槽位：给 Uint8Array 视图打标不会让它的底层 ArrayBuffer 变成已标记（反之亦然），同一底层内存上的两个兄弟视图也互不影响。由此推出一个极易踩坑的结论——如果你只给视图打了标记，别人或你的业务代码把视图的底层 buffer（或者消息体传视图、transfer 列表放底层 buffer）放进 transfer 列表，内存照样会被分离成 0 字节！想保护缓冲区本体，必须给底层 ArrayBuffer 打标；同时放进 transfer 列表的条目必须是合法的 Transferable 对象，把视图本身或普通对象塞进 transfer 列表无论有没有标记都会抛 DataCloneError，排查时务必做未标记对照实验区分原因。

## 操作与核心参数

下面 35 行核心代码在零真实线程下用全局 structuredClone 与一对本地 MessageChannel 端口同步演示标记语义：标记返回 undefined 且不碰字节，无 transfer 的拷贝生成独立新实例且不继承标记，标记 buffer 进 transfer 抛 DataCloneError 25 并保持原长，未标记 buffer 转移后发送端归 0，端口投递拷贝成功与转移抛错，以及只标视图时底层 buffer 仍被分离。每个端口组都在 finally 关闭两端，输出固定 8 行形如 标签: true 的小写 true ASCII 短行，连续运行逐字节一致且标准错误为空。

```javascript
import { markAsUntransferable, isMarkedAsUntransferable, MessageChannel } from 'node:worker_threads';

const ab = new ArrayBuffer(16);
new Uint8Array(ab)[0] = 90;
const ret = markAsUntransferable(ab);
console.log('mark_void_and_keeps_bytes: ' + (ret === undefined && isMarkedAsUntransferable(ab) && ab.byteLength === 16 && new Uint8Array(ab)[0] === 90));

const c = structuredClone({ b: ab });
new Uint8Array(c.b)[0] = 7;
console.log('copy_no_transfer_independent_and_unmarked: ' + (c.b !== ab && ab.byteLength === 16 && new Uint8Array(ab)[0] === 90 && isMarkedAsUntransferable(c.b) === false));

let e1 = null;
try { structuredClone({ b: ab }, { transfer: [ab] }); } catch (e) { e1 = e; }
console.log('sc_marked_transfer_err25_keeps16: ' + (e1 !== null && e1.name === 'DataCloneError' && e1.code === 25 && ab.byteLength === 16));

const plain = new ArrayBuffer(8);
const moved = structuredClone({ b: plain }, { transfer: [plain] });
console.log('sc_unmarked_transfer_detaches_to_0: ' + (plain.byteLength === 0 && moved.b.byteLength === 8));

const mc = new MessageChannel();
try {
  mc.port2.postMessage({ b: ab });
  console.log('post_marked_without_transfer_ok: ' + (ab.byteLength === 16));
  let e2 = null;
  try { mc.port2.postMessage({ b: ab }, [ab]); } catch (e) { e2 = e; }
  console.log('post_marked_with_transfer_err25_keeps16: ' + (e2 !== null && e2.code === 25 && ab.byteLength === 16));
  const u = new Uint8Array(8);
  markAsUntransferable(u);
  mc.port2.postMessage(u, [u.buffer]);
  console.log('mark_only_view_lets_buffer_detach: ' + (u.byteLength === 0 && u.buffer.byteLength === 0));
} finally {
  mc.port1.close();
  mc.port2.close();
}
console.log('primitive_silently_unmarked: ' + (markAsUntransferable('abc') === undefined && isMarkedAsUntransferable('abc') === false));
```

| API / 调用方式 / 输入 | 参数与默认行为 | 实测结果与关键边界 |
|---|---|---|
| `markAsUntransferable(value)` | 给 value 原地打上禁止 transfer 的内部标记，无返回对象 | 返回 undefined 且幂等；不改 byteLength 与字节内容、不加自有属性、不冻结对象，重复调用安全 |
| `isMarkedAsUntransferable(value)` | 只读查询 value 是否带不可转移标记 | 返回布尔值 true 或 false，查询本身无副作用；对从未标记对象、原语与未继承标记的克隆副本返回 false |
| 未标记 `ArrayBuffer` 进 transfer 列表 | 走所有权转移路径移交底层内存 | postMessage 返回后发送端 byteLength 立刻变 0；其上的 TypedArray 视图 byteLength 同步变 0 |
| 已标记 `ArrayBuffer` 进 transfer 列表 | 进入 transfer 列表做所有权转移 | 同步抛 DataCloneError（code 为 25）；发送端 byteLength 保持原长度、字节内容不变，原子失败 |
| 已标记对象不传 transfer 列表 | 消息体不带 transfer 列表或 transfer 传空数组 | postMessage 与 structuredClone 均拷贝成功不抛错，原对象长度不变；structuredClone 副本不继承标记 |
| `SharedArrayBuffer` 与视图 | 共享内存缓冲区与 TypedArray 视图的身份标记 | 均可打标且查询为 true；视图与底层 buffer 标记相互独立，只标视图挡不住 u.buffer 被放进列表转移 |
| 原始值输入（null、Symbol 等） | 传字符串、null、undefined、布尔、数字或 Symbol | 打标不抛错且返回 undefined，查询不抛错且返回 false——原始值无对象身份，标记静默无效 |

## 给复用缓冲区内存池加上防误转移的快速失败护栏

设想你在维护一个对吞吐和内存复用敏感的网络服务组件，内部维护一个固定大小的 ArrayBuffer 缓冲区池：借出时从池里取出预分配的 buffer 包上 Uint8Array 视图读写，用完后归还池子循环复用。池化最大的隐形杀手是某个业务同事在处理完消息后图省事，把池里的缓冲区直接塞进 postMessage 的 transfer 列表发给其他执行上下文——一旦所有权转移成功，池里那个 buf 的 byteLength 当场变成 0，底层内存已经不属于池子了。池子不知道这块内存被掏空，下一轮把它当正常 64 字节（或约定尺寸）缓冲区借给别的请求，后续读写抛错或者数据静默错位，而事故源头早已过去几万个请求，极难追查是谁把池内存转走了。

用 markAsUntransferable 做池入口护栏的正确步骤非常直接。第一步在预分配缓冲区放入池数组之前，对每个底层 ArrayBuffer 调用 markAsUntransferable(buf)，并且一定把原变量 buf 推进池数组而不是 push 它的返回值（因为它返回 undefined）；最好在入池同时断言 isMarkedAsUntransferable(buf) 为 true，并记录池内每个元素 byteLength 等于初始容量的不变量检查。第二步明确告诉使用池的内部模块：打标只针对底层 backing store 的 transfer 路径，业务正常用 postMessage(msg) 不传 transfer 列表或用 structuredClone 做深拷贝都不会受任何影响，照常拷贝发送；但如果有人试图把池 buffer 放进 transfer 列表（无论是消息体直接传 buf 配 transfer 放 buf，还是消息体传它的视图、transfer 列表放它的 buffer），都会同步抛出 DataCloneError（code 为 25）并快速失败，而池里的原 buffer 字节长度和内容毫发无损。

第三步把异常变成可观测的开发期信号：在消息发送封装层 catch 到 name 为 DataCloneError、code 为 25 的异常时，用 isMarkedAsUntransferable 检查对应 transfer 列表里的 ArrayBuffer，若发现是池内已标记对象就抛出带明确「禁止转移池化缓冲区」语义的内部错误并输出调用栈，让误用代码在开发或灰度阶段当场暴露，而不是悄悄 detach 后很久才爆雷。第四步牢记两条边界避免虚假安全感：其一，只能标 ArrayBuffer 底层本体而不能只标视图，因为把视图放进 transfer 列表本身就不合法，而把视图的 buffer 放进列表时引擎查的是 buffer 上的标记；其二，这个标记不会随普通 structuredClone 拷贝传染给副本——副本是全新分配的未标记 ArrayBuffer，脱离原池生命周期后默认可正常拷贝或转移，若你的封装库要求接收方同样禁止转移某个特殊缓冲区，需要在接收侧重新打标。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';
import { markAsUntransferable, isMarkedAsUntransferable, MessageChannel } from 'node:worker_threads';

function runCheck(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function makeMarked16(byte0 = 90) {
  const ab = new ArrayBuffer(16);
  new Uint8Array(ab)[0] = byte0;
  markAsUntransferable(ab);
  return ab;
}

function checkExportTypesAndArity() {
  assert.equal(typeof markAsUntransferable, 'function');
  assert.equal(markAsUntransferable.length, 1);
  assert.equal(typeof isMarkedAsUntransferable, 'function');
  assert.equal(isMarkedAsUntransferable.length, 1);
  assert.equal(typeof structuredClone, 'function');
  return true;
}

function checkMarkLifecycleIdempotent() {
  const ab = new ArrayBuffer(16);
  assert.equal(isMarkedAsUntransferable(ab), false);
  new Uint8Array(ab)[0] = 90;
  const ret = markAsUntransferable(ab);
  assert.equal(ret, undefined);
  assert.equal(isMarkedAsUntransferable(ab), true);
  assert.equal(ab.byteLength, 16);
  markAsUntransferable(ab);
  assert.equal(isMarkedAsUntransferable(ab), true);
  assert.equal(new Uint8Array(ab)[0], 90);
  assert.equal(Object.getOwnPropertyNames(ab).length, 0);
  assert.equal(Object.isFrozen(ab), false);
  assert.equal(Object.isExtensible(ab), true);
  return true;
}

function checkUnmarkedTransferDetaches() {
  const mc = new MessageChannel();
  try {
    const abNormal = new ArrayBuffer(8);
    mc.port2.postMessage({ b: abNormal }, [abNormal]);
    assert.equal(abNormal.byteLength, 0);
    const abPlain = new ArrayBuffer(8);
    mc.port2.postMessage({ b: abPlain });
    assert.equal(abPlain.byteLength, 8);
    const abEmpty = new ArrayBuffer(8);
    mc.port2.postMessage({ b: abEmpty }, []);
    assert.equal(abEmpty.byteLength, 8);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkMarkedTransferAtomicError() {
  const ab = makeMarked16(90);
  const mc = new MessageChannel();
  let caught = null;
  try {
    try {
      mc.port2.postMessage({ b: ab }, [ab]);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught !== null);
    assert.equal(caught.name, 'DataCloneError');
    assert.equal(caught.code, 25);
    assert.ok(caught instanceof Error);
    assert.equal(ab.byteLength, 16);
    assert.equal(new Uint8Array(ab).length, 16);
    assert.equal(new Uint8Array(ab)[0], 90);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkMarkedWithoutTransferCopies() {
  const ab = makeMarked16(90);
  const mc = new MessageChannel();
  try {
    mc.port2.postMessage({ b: ab });
    assert.equal(ab.byteLength, 16);
    mc.port2.postMessage({ b: ab }, []);
    assert.equal(ab.byteLength, 16);
    const c = structuredClone({ b: ab });
    assert.notEqual(c.b, ab);
    assert.equal(c.b.byteLength, 16);
    assert.equal(ab.byteLength, 16);
    assert.equal(new Uint8Array(c.b)[0], 90);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkStructuredCloneCopyIndependence() {
  const ab = makeMarked16(90);
  const c = structuredClone({ b: ab });
  assert.notEqual(c.b, ab);
  assert.equal(c.b.byteLength, 16);
  assert.equal(ab.byteLength, 16);
  new Uint8Array(c.b)[0] = 7;
  assert.equal(new Uint8Array(ab)[0], 90);
  assert.equal(new Uint8Array(c.b)[0], 7);
  assert.equal(isMarkedAsUntransferable(c.b), false);
  const c2 = structuredClone({ x: c.b }, { transfer: [c.b] });
  assert.equal(c.b.byteLength, 0);
  assert.equal(c2.x.byteLength, 16);
  assert.equal(ab.byteLength, 16);
  assert.equal(new Uint8Array(ab)[0], 90);
  return true;
}

function checkStructuredCloneTransferMatrix() {
  const ab = makeMarked16(33);
  let e1 = null;
  try {
    structuredClone({ b: ab }, { transfer: [ab] });
  } catch (e) {
    e1 = e;
  }
  assert.ok(e1 !== null && e1.name === 'DataCloneError' && e1.code === 25);
  assert.equal(ab.byteLength, 16);
  assert.equal(new Uint8Array(ab)[0], 33);

  const ab2 = new ArrayBuffer(8);
  new Uint8Array(ab2)[0] = 55;
  const c2 = structuredClone({ b: ab2 }, { transfer: [ab2] });
  assert.equal(ab2.byteLength, 0);
  assert.equal(c2.b.byteLength, 8);
  assert.notEqual(c2.b, ab2);
  assert.equal(new Uint8Array(c2.b)[0], 55);
  return true;
}

function checkMarkOnObjectsAndSab() {
  const o1 = { a: 1 };
  const o2 = { a: 1 };
  markAsUntransferable(o1);
  assert.equal(isMarkedAsUntransferable(o1), true);
  assert.equal(isMarkedAsUntransferable(o2), false);
  const ta = new Uint8Array(4);
  markAsUntransferable(ta);
  assert.equal(isMarkedAsUntransferable(ta), true);
  const dv = new DataView(new ArrayBuffer(8));
  markAsUntransferable(dv);
  assert.equal(isMarkedAsUntransferable(dv), true);
  const m = new Map();
  markAsUntransferable(m);
  assert.equal(isMarkedAsUntransferable(m), true);
  const sab = new SharedArrayBuffer(8);
  markAsUntransferable(sab);
  assert.equal(isMarkedAsUntransferable(sab), true);
  assert.equal(sab.byteLength, 8);
  return true;
}

function checkPrimitivesSilentlyUnmarked() {
  const vals = ['abc', null, undefined, true, 123, Symbol('s')];
  for (const v of vals) {
    assert.equal(markAsUntransferable(v), undefined);
    assert.equal(isMarkedAsUntransferable(v), false);
  }
  return true;
}

function checkFreezeVsMarkOrthogonal() {
  const f = new ArrayBuffer(8);
  Object.freeze(f);
  assert.equal(Object.isFrozen(f), true);
  new Uint8Array(f)[0] = 1;
  assert.equal(new Uint8Array(f)[0], 1);
  markAsUntransferable(f);
  assert.equal(isMarkedAsUntransferable(f), true);
  assert.equal(Object.isFrozen(f), true);

  const g = new ArrayBuffer(8);
  markAsUntransferable(g);
  assert.equal(Object.isFrozen(g), false);
  assert.equal(Object.isExtensible(g), true);
  new Uint8Array(g)[0] = 5;
  assert.equal(new Uint8Array(g)[0], 5);
  return true;
}

const results = [
  ['export_types_and_arity_ok', runCheck(checkExportTypesAndArity)],
  ['mark_lifecycle_idempotent_ok', runCheck(checkMarkLifecycleIdempotent)],
  ['unmarked_transfer_detaches_ok', runCheck(checkUnmarkedTransferDetaches)],
  ['marked_transfer_atomic_error_ok', runCheck(checkMarkedTransferAtomicError)],
  ['marked_without_transfer_copies_ok', runCheck(checkMarkedWithoutTransferCopies)],
  ['structured_clone_copy_independence_ok', runCheck(checkStructuredCloneCopyIndependence)],
  ['structured_clone_transfer_matrix_ok', runCheck(checkStructuredCloneTransferMatrix)],
  ['mark_on_objects_and_sab_ok', runCheck(checkMarkOnObjectsAndSab)],
  ['primitives_silently_unmarked_ok', runCheck(checkPrimitivesSilentlyUnmarked)],
  ['freeze_vs_mark_orthogonal_ok', runCheck(checkFreezeVsMarkOrthogonal)],
];

assert.equal(results.length, 10);
assert.equal(new Set(results.map(([k]) => k)).size, 10);
const bad = results.filter(([, v]) => v !== true).map(([k]) => k);
if (bad.length > 0) {
  throw new Error('failed checks: ' + bad.join(','));
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_types_and_arity_ok=true
mark_lifecycle_idempotent_ok=true
unmarked_transfer_detaches_ok=true
marked_transfer_atomic_error_ok=true
marked_without_transfer_copies_ok=true
structured_clone_copy_independence_ok=true
structured_clone_transfer_matrix_ok=true
mark_on_objects_and_sab_ok=true
primitives_silently_unmarked_ok=true
freeze_vs_mark_orthogonal_ok=true
```

![markAsUntransferable 只拦转移不拦拷贝与标记粒度实测 终端实测输出截图](/images/node-worker-threads-markasuntransferable-output.png)

第 1 行 `export_types_and_arity_ok=true` 确认导出形态：markAsUntransferable 与 isMarkedAsUntransferable 的 typeof 都是 function，函数 length 属性分别为 1 和 1，各只收 1 个参数；全局内置 structuredClone 也是 function，无需额外 import。 第 2 行 `mark_lifecycle_idempotent_ok=true` 演示生命周期：16 字节 buffer 初始 isMarked 为 false，写入首字节 90 后调打标函数，返回精确为 undefined（原地标记不可链式取值），isMarked 变 true 且 byteLength 仍为 16；重复打标不抛错仍保持标记与内容不变，自有属性名数量仍 0、未冻结且可扩展。 第 3 行 `unmarked_transfer_detaches_ok=true` 建立基线：用本地 MessageChannel（finally 关闭两端端口）对未标记 8 字节 buffer 调 postMessage 并放进 transfer 列表，返回当下发送端原 buffer 的 byteLength 立刻变 0；不传 transfer 列表或传空数组 [] 则只拷贝，byteLength 保持 8。

第 4 行 `marked_transfer_atomic_error_ok=true` 验证标记后的转移原子拦截：把已标记的 16 字节 buffer（首字节 90）放进 transfer 列表投递，try/catch 同步捕获到异常，name 精确为 DataCloneError、code 精确为数字 25；捕获后原 buffer 长度仍 16、视图长度仍 16、首字节仍是 90，分离完全没发生。 第 5 行 `marked_without_transfer_copies_ok=true` 给出核心反直觉对比：同一个已标记 buffer 不传第二个参数或传空数组 [] 调 postMessage 都成功且发送端长度保持 16；用 structuredClone 不传 transfer 选项拷贝也成功，得到不同引用的新 buffer、长度 16 且首字节相同——只拦转移不拦拷贝。

第 6 行 `structured_clone_copy_independence_ok=true` 进一步验证副本独立与标记不继承：克隆标记 buffer 得到 c 后修改副本首字节为 7，原 buffer 首字节仍为 90，且查询副本的 isMarked 结果为 false（新副本不继承标记）；把未带标记的副本再放进 structuredClone 的 transfer 选项还能正常转移，而原标记 buffer 始终 16 字节完好。 第 7 行 `structured_clone_transfer_matrix_ok=true` 对齐 structuredClone 的 transfer 选项语义：标记 buffer 放进 transfer 选项抛 DataCloneError（code 25）且长度仍 16、字节内容不变；未标记、首字节 55 的 8 字节 buffer 用 transfer 选项转移则成功，发送端长度变 0，返回新 buffer 长度 8、引用不同且字节 55 完整保留，纯同步无需起线程。 第 8 行 `mark_on_objects_and_sab_ok=true` 测标记作用范围：普通对象可打标为 true，另一个内容相同但引用不同的对象保持 false（严格按对象身份）；Uint8Array、DataView、Map 均能标记为 true；SharedArrayBuffer 也能打标为 true 且长度保持 8（脚本从不把共享缓冲区放进 transfer 列表）。

第 9 行 `primitives_silently_unmarked_ok=true` 实测六种原始值：字符串 abc、null、undefined、true、123 与 Symbol 实例逐个调用打标函数，全部不抛错且返回 undefined；随后逐个查询 isMarked 全部返回 false 也不抛错——原始值没有可挂标记的对象身份，包括 null 和 Symbol 都不会抛 TypeError。 第 10 行 `freeze_vs_mark_orthogonal_ok=true` 对比两个正交机制：Object.freeze 后 buffer 仍可用视图改写底层字节（第 0 字节成功写成 1），且已冻结对象照样能打上标记变为 true；反过来只打标的 buffer 仍未冻结、可扩展且视图可写——冻结只锁对象属性不锁内存字节，两者作用层完全不同。

## 常见报错与排查对照

下面这张表对照 markAsUntransferable 与 transfer 列表组合下最常见的报错、误解和静默失效现象，所有异常名称与数值码均来自 Node v26.13.1 本机实测。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| DataCloneError，code 为 25 且 buffer 长度未变 | 已标记 ArrayBuffer 被放进了 transfer 列表（postMessage 或 structuredClone 的 transfer） | 若确需转移请先确认业务所有权再决定是否使用专用非池 buffer；若只需发送数据则不传 transfer 走拷贝 |
| DataCloneError 但对象根本没打过标记 | 把 TypedArray 视图或普通对象放进了 transfer 列表（非合法 Transferable 条目） | 先做未标记同类型对照实验区分原因；transfer 列表里应放底层 ArrayBuffer 而不是视图 u 本身 |
| TypeError：读取 undefined 的属性（链式误用） | 把返回 undefined 的 markAsUntransferable 当成返回原 buffer 的链式函数 | 分两行写：先 markAsUntransferable(buf)，再使用或保存原变量 buf；入池也不要 push 返回值 |
| 标了视图后底层 buffer 仍被 detach 归零 | 只标记了 TypedArray 视图而没标它的 u.buffer，且列表放的是 u.buffer | 给底层 backing store（buf 或 view.buffer）打标记；视图与 buffer 标记按对象身份各自独立 |
| 以为打了标记就不能 postMessage 而拒绝合法发送 | 误把拦截 transfer 理解成拦截一切序列化发送或克隆 | 不传 transfer 列表或传空数组仍可正常拷贝发送；只需注意副本不再带标记 |
| 以为 Object.freeze 能防止 buffer 被转移或字节被改 | 混淆 JS 属性冻结与 ArrayBuffer 内存所有权或 TypedArray 写入 | Object.freeze 既不阻止 transfer detach 也不阻止视图写字节；防转移用 markAsUntransferable |
| 多元素 transfer 中途失败担心前面的 buffer 被 detach | 不确定 transfer 列表中混入一个已标对象时前面正常 buffer 是否会先分离 | 实测各种顺序均整批抛错不分离（所有长度与字节不变），catch 后修正列表可安全重试 |

## transfer 列表成员资格、对照实验与整批原子性

进阶脚本用同步断言把「标记挂在谁身上」与「谁被放进 transfer 列表」彻底拆开：验证视图与底层 buffer 及兄弟视图之间标记互不影响，做只标视图与只标 buffer 的正反转移实验、消息体与 transfer 列表错配实验，用未标记对照组戳破视图入列必抛错的假阳性，并实测池化保护场景、带偏移视图元数据保持、多元素列表整批原子失败以及导出键与查询纯度。

```javascript
import assert from 'node:assert/strict';
import * as wt from 'node:worker_threads';

const { markAsUntransferable, isMarkedAsUntransferable, MessageChannel } = wt;

function runCheck(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function checkViewVsBufferMarkIndependent() {
  const u = new Uint8Array(8);
  markAsUntransferable(u);
  assert.equal(isMarkedAsUntransferable(u), true);
  assert.equal(isMarkedAsUntransferable(u.buffer), false);

  const u2 = new Uint8Array(8);
  markAsUntransferable(u2.buffer);
  assert.equal(isMarkedAsUntransferable(u2.buffer), true);
  assert.equal(isMarkedAsUntransferable(u2), false);

  const ab = new ArrayBuffer(8);
  const ua = new Uint8Array(ab);
  const ub = new Uint8Array(ab);
  markAsUntransferable(ua);
  assert.equal(isMarkedAsUntransferable(ua), true);
  assert.equal(isMarkedAsUntransferable(ub), false);
  assert.equal(isMarkedAsUntransferable(ab), false);
  return true;
}

function checkMarkViewAloneBufferDetaches() {
  const mc = new MessageChannel();
  try {
    const u = new Uint8Array(8);
    new Uint8Array(u.buffer)[3] = 42;
    markAsUntransferable(u);
    mc.port2.postMessage(u, [u.buffer]);
    assert.equal(u.byteLength, 0);
    assert.equal(u.buffer.byteLength, 0);

    const u2 = new Uint8Array(8);
    markAsUntransferable(u2);
    const c = structuredClone(u2.buffer, { transfer: [u2.buffer] });
    assert.equal(u2.byteLength, 0);
    assert.equal(u2.buffer.byteLength, 0);
    assert.equal(c.byteLength, 8);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkMarkBufferBlocksViewTransfer() {
  const u = new Uint8Array(8);
  new Uint8Array(u.buffer)[3] = 42;
  markAsUntransferable(u.buffer);
  assert.equal(isMarkedAsUntransferable(u), false);
  assert.equal(isMarkedAsUntransferable(u.buffer), true);

  const mc = new MessageChannel();
  let e1 = null;
  try {
    try {
      mc.port2.postMessage(u, [u.buffer]);
    } catch (e) {
      e1 = e;
    }
    assert.ok(e1 !== null && e1.name === 'DataCloneError' && e1.code === 25);
    assert.equal(u.byteLength, 8);
    assert.equal(u.buffer.byteLength, 8);
    assert.equal(new Uint8Array(u.buffer)[3], 42);
  } finally {
    mc.port1.close();
    mc.port2.close();
  }

  let e2 = null;
  try {
    structuredClone(u.buffer, { transfer: [u.buffer] });
  } catch (e) {
    e2 = e;
  }
  assert.ok(e2 !== null && e2.name === 'DataCloneError' && e2.code === 25);
  assert.equal(u.byteLength, 8);
  assert.equal(u.buffer.byteLength, 8);
  return true;
}

function checkTransferEntryCheckedNotPayload() {
  const mc = new MessageChannel();
  try {
    const abM = new ArrayBuffer(16);
    markAsUntransferable(abM);
    const abOther = new ArrayBuffer(8);
    mc.port2.postMessage(abM, [abOther]);
    assert.equal(abOther.byteLength, 0);
    assert.equal(abM.byteLength, 16);

    const abM2 = new ArrayBuffer(16);
    new Uint8Array(abM2)[0] = 77;
    markAsUntransferable(abM2);
    let e = null;
    try {
      mc.port2.postMessage({ hello: 1 }, [abM2]);
    } catch (err) {
      e = err;
    }
    assert.ok(e !== null && e.name === 'DataCloneError' && e.code === 25);
    assert.equal(abM2.byteLength, 16);
    assert.equal(new Uint8Array(abM2)[0], 77);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkUnmarkedControlExplainsDataclone() {
  const mc = new MessageChannel();
  try {
    const uPlain = new Uint8Array(8);
    let eU = null;
    try {
      mc.port2.postMessage(uPlain, [uPlain]);
    } catch (e) {
      eU = e;
    }
    assert.ok(eU !== null && eU.name === 'DataCloneError' && eU.code === 25);
    assert.equal(uPlain.byteLength, 8);

    const uMark = new Uint8Array(8);
    markAsUntransferable(uMark);
    let eUm = null;
    try {
      mc.port2.postMessage(uMark, [uMark]);
    } catch (e) {
      eUm = e;
    }
    assert.ok(eUm !== null && eUm.name === 'DataCloneError' && eUm.code === 25);

    const oPlain = {};
    const oMark = { x: 1 };
    markAsUntransferable(oMark);
    for (const obj of [oPlain, oMark]) {
      let eO = null;
      try {
        mc.port2.postMessage(obj, [obj]);
      } catch (e) {
        eO = e;
      }
      assert.ok(eO !== null && eO.name === 'DataCloneError' && eO.code === 25);
    }

    const good = new ArrayBuffer(8);
    mc.port2.postMessage(good, [good]);
    assert.equal(good.byteLength, 0);
    const tagged = new ArrayBuffer(8);
    markAsUntransferable(tagged);
    let eT = null;
    try {
      mc.port2.postMessage(tagged, [tagged]);
    } catch (e) {
      eT = e;
    }
    assert.ok(eT !== null && eT.name === 'DataCloneError' && eT.code === 25);
    assert.equal(tagged.byteLength, 8);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkPoolBufferProtectionScenario() {
  const pool = [];
  for (let i = 0; i < 3; i++) {
    const buf = new ArrayBuffer(64);
    new Uint8Array(buf)[0] = i + 1;
    const ret = markAsUntransferable(buf);
    assert.equal(ret, undefined);
    pool.push(buf);
  }
  assert.equal(pool.length, 3);
  assert.ok(pool.every(b => b instanceof ArrayBuffer && b.byteLength === 64 && isMarkedAsUntransferable(b)));

  const buf = pool[0];
  const view = new Uint8Array(buf);
  assert.equal(isMarkedAsUntransferable(buf), true);
  assert.equal(isMarkedAsUntransferable(view), false);

  let ePool = null;
  try {
    structuredClone({ payload: view }, { transfer: [buf] });
  } catch (e) {
    ePool = e;
  }
  assert.ok(ePool !== null && ePool.name === 'DataCloneError' && ePool.code === 25);
  assert.equal(buf.byteLength, 64);
  assert.equal(view.byteLength, 64);
  assert.equal(new Uint8Array(buf)[0], 1);

  const copied = structuredClone({ payload: view });
  assert.ok(copied.payload instanceof Uint8Array);
  assert.notEqual(copied.payload, view);
  assert.equal(copied.payload.byteLength, 64);
  assert.equal(copied.payload[0], 1);
  assert.equal(view.byteLength, 64);

  const unprotected = new ArrayBuffer(64);
  const mc = new MessageChannel();
  try {
    mc.port2.postMessage({ b: unprotected }, [unprotected]);
    assert.equal(unprotected.byteLength, 0);
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
  return true;
}

function checkSubarrayOffsetPreservedOnFailure() {
  const ab = new ArrayBuffer(16);
  new Uint8Array(ab).fill(9);
  const u = new Uint8Array(ab, 4, 8);
  markAsUntransferable(u);
  assert.equal(isMarkedAsUntransferable(u), true);
  assert.equal(isMarkedAsUntransferable(ab), false);
  markAsUntransferable(ab);
  assert.equal(isMarkedAsUntransferable(u), true);
  assert.equal(isMarkedAsUntransferable(ab), true);

  const mc = new MessageChannel();
  try {
    let e = null;
    try {
      mc.port2.postMessage(u, [u.buffer]);
    } catch (err) {
      e = err;
    }
    assert.ok(e !== null && e.name === 'DataCloneError' && e.code === 25);
    assert.equal(u.byteLength, 8);
    assert.equal(u.byteOffset, 4);
    assert.equal(ab.byteLength, 16);
    assert.equal(u[0], 9);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkMultiEntryTransferBatchAtomic() {
  const mc = new MessageChannel();
  try {
    for (const order of ['first', 'middle', 'last']) {
      const a1 = new ArrayBuffer(8);
      const a2 = new ArrayBuffer(8);
      const a3 = new ArrayBuffer(8);
      new Uint8Array(a1)[0] = 11;
      new Uint8Array(a2)[0] = 22;
      new Uint8Array(a3)[0] = 33;
      markAsUntransferable(a2);
      let list;
      if (order === 'first') list = [a2, a1, a3];
      else if (order === 'middle') list = [a1, a2, a3];
      else list = [a1, a3, a2];
      let e = null;
      try {
        mc.port2.postMessage({ list }, list);
      } catch (err) {
        e = err;
      }
      assert.ok(e !== null && e.name === 'DataCloneError' && e.code === 25);
      assert.deepEqual([a1.byteLength, a2.byteLength, a3.byteLength], [8, 8, 8]);
      assert.deepEqual([new Uint8Array(a1)[0], new Uint8Array(a2)[0], new Uint8Array(a3)[0]], [11, 22, 33]);
    }

    const s1 = new ArrayBuffer(8);
    const s2 = new ArrayBuffer(8);
    markAsUntransferable(s2);
    let es = null;
    try {
      structuredClone([s1, s2], { transfer: [s1, s2] });
    } catch (e) {
      es = e;
    }
    assert.ok(es !== null && es.name === 'DataCloneError' && es.code === 25);
    assert.equal(s1.byteLength, 8);
    assert.equal(s2.byteLength, 8);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkErrorShapeAndDetachedMark() {
  const mc = new MessageChannel();
  try {
    const a = new ArrayBuffer(4);
    markAsUntransferable(a);
    let e = null;
    try {
      mc.port2.postMessage(a, [a]);
    } catch (err) {
      e = err;
    }
    assert.ok(e !== null);
    assert.equal(e.constructor.name, 'DOMException');
    assert.equal(Object.prototype.toString.call(e), '[object DOMException]');
    assert.equal(e instanceof Error, true);
    assert.equal(typeof e.message, 'string');
    assert.ok(e.message.length > 0);
    assert.equal(e.code, 25);
    assert.equal(e.name, 'DataCloneError');

    const d = new ArrayBuffer(16);
    mc.port2.postMessage({ d }, [d]);
    assert.equal(d.byteLength, 0);
    assert.equal(isMarkedAsUntransferable(d), false);
    assert.equal(markAsUntransferable(d), undefined);
    assert.equal(isMarkedAsUntransferable(d), true);
    assert.equal(d.byteLength, 0);
    return true;
  } finally {
    mc.port1.close();
    mc.port2.close();
  }
}

function checkNamespaceAndReadonlyQueries() {
  const matching = Object.keys(wt).filter(k => k.toLowerCase().includes('untransferable')).sort();
  assert.deepEqual(matching, ['isMarkedAsUntransferable', 'markAsUntransferable']);
  const ab = new ArrayBuffer(8);
  markAsUntransferable(ab);
  for (let i = 0; i < 5; i++) {
    assert.equal(isMarkedAsUntransferable(ab), true);
    assert.equal(markAsUntransferable(ab), undefined);
    assert.equal(isMarkedAsUntransferable(ab), true);
    assert.equal(ab.byteLength, 8);
  }
  return true;
}

const results = [
  ['view_vs_buffer_mark_independent_ok', runCheck(checkViewVsBufferMarkIndependent)],
  ['mark_view_alone_buffer_detaches_ok', runCheck(checkMarkViewAloneBufferDetaches)],
  ['mark_buffer_blocks_view_transfer_ok', runCheck(checkMarkBufferBlocksViewTransfer)],
  ['transfer_entry_checked_not_payload_ok', runCheck(checkTransferEntryCheckedNotPayload)],
  ['unmarked_control_explains_dataclone_ok', runCheck(checkUnmarkedControlExplainsDataclone)],
  ['pool_buffer_protection_scenario_ok', runCheck(checkPoolBufferProtectionScenario)],
  ['subarray_offset_preserved_on_failure_ok', runCheck(checkSubarrayOffsetPreservedOnFailure)],
  ['multi_entry_transfer_batch_atomic_ok', runCheck(checkMultiEntryTransferBatchAtomic)],
  ['error_shape_and_detached_mark_ok', runCheck(checkErrorShapeAndDetachedMark)],
  ['namespace_and_readonly_queries_ok', runCheck(checkNamespaceAndReadonlyQueries)],
];

assert.equal(results.length, 10);
assert.equal(new Set(results.map(([k]) => k)).size, 10);
const bad = results.filter(([, v]) => v !== true).map(([k]) => k);
if (bad.length > 0) {
  throw new Error('failed checks: ' + bad.join(','));
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
view_vs_buffer_mark_independent_ok=true
mark_view_alone_buffer_detaches_ok=true
mark_buffer_blocks_view_transfer_ok=true
transfer_entry_checked_not_payload_ok=true
unmarked_control_explains_dataclone_ok=true
pool_buffer_protection_scenario_ok=true
subarray_offset_preserved_on_failure_ok=true
multi_entry_transfer_batch_atomic_ok=true
error_shape_and_detached_mark_ok=true
namespace_and_readonly_queries_ok=true
```

第 1 行 `view_vs_buffer_mark_independent_ok=true` 锁定身份粒度：只标视图 u 时 u 为 true 而 u.buffer 为 false；只标 u2.buffer 时底层为 true 而视图 u2 为 false（不连带已有视图）；同一 buffer 的两个兄弟视图只标 ua 后 ub 和底层都仍是 false。视图与 buffer 标记互不相通。 第 2 行 `mark_view_alone_buffer_detaches_ok=true` 揭示只标视图的漏洞：只给视图 u 打标、底层未标时，消息体传 u、transfer 列表传 u.buffer 执行 postMessage 成功，结果不仅 u.buffer 长度变 0，视图 u 自身 byteLength 也同步变 0（底层分离后视图随之失效）。structuredClone 转移 u2.buffer 复现同一结果——保护内存必须标底层 buffer。 第 3 行 `mark_buffer_blocks_view_transfer_ok=true` 验证反向组合：只标 u.buffer（确认视图 u 自身 isMarked 为 false），消息体传视图 u 而 transfer 列表放 u.buffer，postMessage 抛 DataCloneError（code 25），失败后视图长 8、buffer 长 8、第 3 字节值 42 原样保留；structuredClone 转移 u.buffer 同样抛错不分离——transfer 列表里列的是已标 buffer 就拦得住。

第 4 行 `transfer_entry_checked_not_payload_ok=true` 分离消息体与 transfer 列表角色：把已标记 abM 作消息体、未标记 abOther 放进 transfer 列表，调用成功——abOther 变 0 被分离而 abM 仍 16（只被拷贝不转移，标记也不触发抛错）。反过来把已标记 abM2 放进 transfer 列表而消息体根本不引用它，照样抛 DataCloneError 且长度不变——引擎逐一校验 transfer 条目本身。 第 5 行 `unmarked_control_explains_dataclone_ok=true` 示范对照实验：未标记的视图 u 放进 transfer 列表执行 postMessage(u, [u]) 照样抛 DataCloneError（code 25），打标后也抛同样的错；普通对象 {} 和已标记对象放进各自对象列表同样两组都抛错。原因是视图与普通对象本身不是合法 Transferable 条目，不能一见 DataCloneError 就认定是标记拦截；对照合法 ArrayBuffer 未标可转移、已标抛 25 才说明标记生效。

第 6 行 `pool_buffer_protection_scenario_ok=true` 落地内存池护栏：预分配 3 个 64 字节 buffer 写入哨兵首字节，入池时打标但 push 原变量（断言返回值是 undefined，直接 push 返回值会存进 undefined）。借出 buffer 后把底层 buf 放进 transfer 列表转移被同步抛错拦下，buf 长度仍 64、视图长度仍 64、哨兵值不变；正常无 transfer 拷贝得到新 Uint8Array 且原视图不动。对照未保护 buffer 转移后立刻变 0，防护效果鲜明。 第 7 行 `subarray_offset_preserved_on_failure_ok=true` 检查带偏移子视图：在 16 字节 buffer 偏移 4 处取长 8 的视图 u，只标 u 时 u 为 true 而 ab 为 false，再标 ab 后两者都 true（标记可独立叠加）；把已标 ab 放进 transfer 列表抛 code 25 后，u.byteLength 仍为 8、u.byteOffset 仍为 4、ab 长度仍 16 且首元素字节不变，偏移与长度视图状态完好。 第 8 行 `multi_entry_transfer_batch_atomic_ok=true` 验证多元素整批原子性：3 个长 8 字节 buffer（首字节 11、22、33）把已标记的 a2 分别放在 transfer 列表第 1、第 2、第 3 个位置测试，三种顺序下 postMessage 都抛 DataCloneError（code 25），且每次三个长度数组都精确为 [8, 8, 8]、字节值不变——前面排着的正常 buffer 没被提前 detach。structuredClone 的 transfer 选项也整批保持 8 字节，catch 后可安全重试。

第 9 行 `error_shape_and_detached_mark_ok=true` 核实错误形态与已分离壳体：抛出的对象构造器名为 DOMException，标签字符串匹配 DOMException 标识，instanceof Error 为 true，message 为非空字符串（只断言类型与长度不写死文案），name 为 DataCloneError、code 为 25。未标记 buffer 先正常转移分离成 0 字节壳后再打标也能成功并查询为 true，但长度仍是 0——标记不能复活已分离内存，防护必须在分配入池时提前做。 第 10 行 `namespace_and_readonly_queries_ok=true` 验证导出集合与查询纯度：模块命名空间导出键里含 untransferable 的恰好只有 isMarkedAsUntransferable 和 markAsUntransferable 两个名字——公开接口没有提供取消标记函数，打了标在对象存活期内无法解标。对已标 buffer 连做 5 轮查询与重复打标，每次 isMarked 都 true、返回值都 undefined、长度保持 8，查询纯只读、打标幂等；所有端口在 finally 关闭，进程不调 process.exit 自然干净退出。

## 注意事项与适用边界

- markAsUntransferable 返回 undefined，务必保留原 buffer 变量引用；它只拦截 transfer 列表转移，不拦截无 transfer 列表或空列表的正常拷贝发送。
- 标记严格挂在单个 JS 对象身份上：只标视图保护不了底层 buffer 被放进 transfer 列表分离；保护内存池或 backing store 时请直接标记底层 ArrayBuffer。
- transfer 列表只接受合法 Transferable 条目：把 Uint8Array 视图本身或普通对象放进列表无论是否打标都抛 DataCloneError，排查时先做未标记对照组区分原因。
- 标记不随 structuredClone 拷贝传染给副本，也没有公开 API 取消已打标记；已在缓冲区上的原语值或已 detach 的 0 字节壳上打标都不会改变其值或恢复内存。

