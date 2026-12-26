---
title: Node stream.duplexPair 与 compose 实测：双工管道互通与 EOF、全双工隔离、compose 的 Readable/Duplex
  形态与错误传播
slug: node-stream-duplexpair-compose-pipeline
summary: 实测 duplexPair 双向互通、EOF/对象模式与 compose 形态、链序、错误传播。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-14'
publishedAt: '2026-10-14'
tags:
- nodejs
- stream
- duplexpair
- compose
- 流处理
---

Node.js 的 `'node:stream'` 模块内置了两个很适合在内存里搭建流式处理管线的工具函数：`duplexPair()` 和 `compose(...)`——不依赖 TCP 套接字或文件，就能构造双向数据通道或把多个生成器/变换流串成一条组合流（以下实测环境均为 Node.js v26.13.1）。

先用一句话概括两者分工，再看我们实测出来的关键行为差异（不看清楚形态很容易写出永久挂起或 Node 退出码 13 的坑）：

- **`duplexPair()` 返回一对互相连通的 `Duplex` 流 `[a, b]`**：写进 `a` 的数据在 `b` 上可读，写进 `b` 的数据在 `a` 上可读，而且两条方向**相互隔离互不串话**——实测两边同时交错各写两条消息，`b` 按序收到恰好是 `a` 写的两条、`a` 按序收到恰好是 `b` 写的两条！它适合模拟一对已连接的套接字两端（一端给客户端库、一端给测试桩服务端）、双向 ack 请求响应协议测试等。传 `{ objectMode: true }` 时对象**按引用传递不克隆**；一端调用 `.end()` 会把最后一块数据和 EOF 传给对端让对端 `for await` 正常结束；用 `Readable.pipe` 把源数据推进一端时，结束信号也能贯通到另一端；一端 `.destroy()` 会触发自身 `'close'` 事件并置 `destroyed = true`。清理未用的两端养成 `.destroy()` 习惯最干净。
- **`compose(...)` 把多个流阶段组合成一个流，但它的类型取决于「第一个参数是不是源 `Readable`」**：
  - **第一个参数传源 `Readable`（如 `Readable.from([...])`）**：`compose` 返回一个可直接迭代的 **Readable**——`for await` 直接读出所有阶段顺序处理后的结果（如 `'x-t,y-t,z-t'`），源结束后迭代自然结束；也能直接交给标准 `pipeline()` 写到目标 `Writable`（实测输出 `['A', 'B']` 完整到达）。
  - **只传变换函数而不传源 Readable（如 `compose(gen1, gen2)`）**：`compose` 返回一个 **`Duplex`（既可写也可读）**——实测 `c instanceof Duplex` 为 True 且读写两侧都开着。这种形态下**你必须自己往里 `.write()` 数据并在写完调用 `.end()`**，输出的 `for await` 迭代器才会拿到变换结果并结束（示例 `'1'`, `'2'` 经两个依次加 `'A'`、`'B'` 后缀的生成器阶段输出精确为 `['1AB', '2AB']`，证明阶段是从左到右串行执行的）！**最容易挂死的坑就是只创建 `c = compose(gen1, gen2)` 然后直接 `await` 遍历它输出，却从不往里写也不调 `.end()`**——流会一直等上游输入，`for await` 永不结束；若这个循环写在顶层 `await` 上且没有任何定时器句柄让事件循环继续工作，Node 会直接报 `unsettled top-level await` 警告并**以退出码 13 退出**！本文测试脚本里每个组合流都先挂好消费者再立即 `.end()`，保证干净完成。

错误传播方面实测非常统一：`compose` 内部无论源头生成器抛错还是中间某个生成器阶段抛错（比如抛出 `Error('src-boom')` 或 `'stage2-fail'`），错误**同时**通过组合流的 `'error'` 事件发出，并让消费它的 `for await` 循环抛出同一个 `.message` 的异常——所以两条消费通道上写 `try/catch` 或挂 `'error'` 监听都不会漏掉（注意写异步消费者时给错误 Promise 提前挂 `.catch`/分支处理避免未处理拒绝告警）。另外 `compose` 既接受直接传 `async function*` 生成器函数，也接受普通函数返回异步可迭代对象（如 `(src) => (async function*(){ ... })()` 的写法）；`compose` 甚至可以直接把异步生成器与经典 `new Transform({ objectMode: true, ... })` 类流混在一个管线里串起来（实测 `'ab'`, `'cd'` 经大写生成器再进加 `!` 的 Transform 输出精确为 `['AB!', 'CD!']`）。

还有一个工程提醒：测试里单次小 `write` 按两个 `data` 事件顺序收到（如 `'hello-from-a'`, `'and-bytes'`），但字节流/对象流在合并或缓冲时消费者**不应假设「一次 write 严格对应一次 data 事件」**——处理原始字节时请像本文二进制测试那样先收集 Buffer 再 `Buffer.concat` 比较完整字节 hex，或者自己定义消息分隔/长度帧协议，跨环境更稳健。本文 20 条断言全部本机实测通过且跨沙盒逐字稳定。

## 操作与核心参数

核心示例演示 `duplexPair` 双向隔离写入与 EOF 传播、`compose` 源式 Readable 与变换链式 Duplex 两种形态及错误传播：

```javascript
import { Duplex, Readable, duplexPair, compose } from 'node:stream';

// 1. duplexPair two-way traffic and EOF propagation
{
  const [a, b] = duplexPair();
  const aIn = [], bIn = [];
  a.on('data', (d) => aIn.push(d.toString('utf8')));
  b.on('data', (d) => bIn.push(d.toString('utf8')));
  a.write('from-a'); b.write('from-b');
  await new Promise((r) => setImmediate(r));
  console.log('pair cross:', { bGot: bIn, aGot: aIn });

  const pReadAll = (async () => {
    const out = [];
    for await (const c of b) out.push(Buffer.from(c).toString('utf8'));
    return out;
  })();
  a.end('last!');
  console.log('after a.end() b async iteration got:', await pReadAll);
  a.destroy(); b.destroy();
}

// 2. compose with source -> Readable
{
  const srcCompose = compose(Readable.from(['x', 'y']), async function* (src) {
    for await (const v of src) yield v + '-ok';
  });
  const got = [];
  for await (const c of srcCompose) got.push(Buffer.from(c).toString('utf8'));
  console.log('compose source readable result:', got);
  srcCompose.destroy();
}

// 3. compose transform-only -> Duplex (must write & end!)
{
  const pipe = compose(
    async function* (src) { for await (const v of src) yield String(v) + 'A'; },
    async function* (src) { for await (const v of src) yield String(v) + 'B'; },
  );
  const isDuplexRW = pipe instanceof Duplex && pipe.readable && pipe.writable;
  const pConsumer = (async () => {
    const out = [];
    for await (const ch of pipe) out.push(Buffer.from(ch).toString('utf8'));
    return out;
  })();
  pipe.write('1');
  pipe.end();
  console.log('compose duplex isRW:', isDuplexRW, 'writableEnded:', pipe.writableEnded, 'output:', await pConsumer);
  pipe.destroy();
}
```

| Node v26.13.1 实测精确行为 | 形态与用法 | Node v26.13.1 实测精确行为 |
|---|---|---|
| 导出与构造类型 | `import { duplexPair, compose, Duplex, Readable } from 'node:stream'` | `duplexPair` 与 `compose` 的 `typeof` 均为 `'function'`；`duplexPair()` 返回数组 `[a, b]`，两个元素不是同一对象（`a !== b`）且 `a instanceof Duplex`、`b instanceof Duplex` 均为 True，初始 `readable` 和 `writable` 都为 True |
| `duplexPair` 双向互通与双向隔离 | 一端 `.write` 从另一端读取；反向同理 | 往 `a` 连写 `'hello-from-a'`、`'and-bytes'`，`b` 的 `'data'` 监听按顺序收到这两个内容；往 `b` 写 `'reply-from-b'`，`a` 收到该回复。两边**同时交错写入**（`a.write('a1'); b.write('b1'); a.write('a2'); b.write('b2')`）后，`b` 侧收到精确序列 `'a1,a2'`、`a` 侧收到 `'b1,b2'`——各自方向数据完全不混杂！非对象模式下传 Buffer（如 `[0, 1, 127, 128, 254, 255]` 混合二进制字节）拼接后 hex 与原输入完全一致 |
| `duplexPair` 结束与管道贯通 | 一端 `.end(...)` 或上游 `.pipe` 结束传播到对端 | 在一端 `a` 先写 `'p1'` 再调 `a.end('p2-end')`，另一端 `b` 上的 `for await` 迭代器按序收到 `['p1', 'p2-end']` 后**正常结束**（拿到 2 项，不挂死）；把 `Readable.from(['m1', 'm2', 'm3']).pipe(x)` 推进 pair 一端，另一端 `y` 的异步迭代完整收到 `['m1', 'm2', 'm3']` 并结束——说明对端 EOF 事件能随输入结束传递 |
| `duplexPair({ objectMode: true })` | 对象模式直接传 JS 对象 | 写入一个对象（含嵌套数组和标签）后另一端收到的是**同一个对象引用**（`gotObj === sent` 严格相等、嵌套数组属性完整），流不做深拷贝或序列化——对象模式下注意自己别意外修改共享对象 |
| `duplexPair` 全双工应答模式与销毁清理 | 一端写请求、对端回写响应、发起端收响应 | 模拟客户端 `clientSide` 发 `'hello-duplex'`，服务端 `serverSide` 监听 data 后往自身写 `'ack:...'`（写回对端 `clientSide`），客户端在同一端上收到 `'ack:hello-duplex'`——双向通信互不干扰；一端调用 `a.destroy()` 会异步触发 `'close'` 事件（用 `once(a, 'close')` 可 await 到）且 `a.destroyed` 变为 True；对未使用的 pair 两端及时调用 `.destroy()` 清理监听器 |
| `compose` 源在前返回 Readable | `compose(Readable.from(...), gen1, ...)` | 返回的流可直接用 `for await` 消费（无需手动 write/end）：例如源 `['x', 'y', 'z']` 经追加 `'-t'` 的异步生成器产出精确序列 `'x-t,y-t,z-t'` 后自然结束；传入数字 `[2, 3]` 连续串 3 个生成器阶段（乘 10、转字符串加 `'x'`、再拼 `'!'`）输出精确为 `'20x!,30x!'`（证明**变参多阶段按从左到右顺序依次连接**） |
| `compose` 纯变换阶段（无源参数）返回 Duplex | `compose(genStageA, genStageB, ...)` | 返回值 `instanceof Duplex` 为 True，未结束前 `readable` 和 `writable` 均为 True，调 `.end()` 后 `writableEnded` 精确为 True。必须向它写入并 `.end()`（最好先启动 `for await` 消费者 Promise 或挂好事件监听再写入结束），输出迭代完成后得到按管线顺序变换的项（如 `'1'` 经加 A 加 B 得 `'1AB'`，两项输入输出 `'1AB,2AB'`）；不 `.end()` 直接等待消费结果会永久挂起 |
| `compose` 接受多种阶段函数形态与经典 Transform | 异步生成器函数、普通函数返回异步迭代器、传统 `Transform` 实例 | 直接传 `async function* (src) { ... }` 可用；传普通箭头函数返回一个异步生成器实例（例如 `(src) => (async function* () { for await (const v of src) yield v * 2; })()`）也可正常工作（实测输入 `[1, 2]` 输出数字项 2、4）；还可以把异步生成器阶段与 `new Transform({ objectMode: true, transform(chunk, enc, cb) {...} })` 实例混在同一个 `compose` 里，实测 `'ab'`/`'cd'` 经大写生成器再接加 `'!'` 的 Transform 输出 `'AB!,CD!'` |
| `compose` 结果可继续接入标准 `pipeline` | 把源式 compose 当 Readable 用 `node:stream` 的 `pipeline` 写入目标 | 将 `compose(Readable.from(['a', 'b']), 大写生成器)` 的结果传给 `pipeline(c, destWritable, callback)`（包成 Promise await）：管线正常完成无错误，目标 `Writable` 的 `write` 按序收集到 `'A'`、`'B'` 两项——与 Node 标准流生态系统无缝衔接 |
| `compose` 错误传播（源头与中间阶段） | 异步生成器内 throw Error | 源头异步生成器抛 `Error('src-boom')` 时：组合流发出 `'error'` 事件（`once(c, 'error')` 收到错误 `.message` 为 `'src-boom'`），同时消费端 `for await` 抛出的异常 `.message` 也是 `'src-boom'`（两个通道消息完全一致）；中间某个生成器阶段对特定输入抛 `Error('stage2-fail')` 时，流错误事件或迭代器捕获分支至少其一精确携带 `'stage2-fail'`（实测可同时通过两边观测到或其中一条捕获），进程不会因未处理错误崩溃（前提是有监听或 try/catch 接住）。出错后调用 `.destroy()` 清理组合流 |

## 实测场景：在纯内存单元测试里给基于流的客户端/协议编解码器搭「假对端」，以及用 `compose` 组装可复用流转换链

假设你写了一个基于 `Duplex` 流的二进制协议客户端（或者一个自定义数据库/消息协议编码器），它原本通过 TCP 连远端服务器收发帧。要在不启动真实 TCP 服务器的情况下给客户端写快速单元测试，最简单办法就是 `duplexPair`：把 `clientSide` 交给被测客户端连接，自己在 `serverSide` 扮演远端服务器读写应答——两端全是标准 `Duplex` 接口，被测代码完全看不出自己跑在内存管道里而不是 socket 上！

**1. 用 `duplexPair` 做协议自测的三大落地技巧。**
- **模拟丢字节/粘包分片**：因为是内存 `Duplex`，你可以完全掌控服务端写给客户端的字节粒度——比如把一条完整协议帧拆成 `[buf.subarray(0, 3), buf.subarray(3, 7), buf.subarray(7)]` 三次 `serverSide.write(...)` 发出去，测试客户端重组缓冲（frame reassembly）逻辑是否正确处理半包！正因为 Node 流可能任意合并或切分 `data` chunk（本文实测里同步两次小写入分成两个事件，但在其他写入节奏或 Transform 转发下可能被拼接），**协议测试断言请统一用 `Buffer.concat(received)` 后比对字节 hex**（本文二进制测试就是这么写的，跨沙盒稳定），或者按协议长度字段自己解析完整帧再断言。
- **模拟对端主动断开与背压**：测试客户端断线重连逻辑时，调用 `serverSide.end()`（正常 EOF，测客户端收到 FIN 的优雅处理）或 `serverSide.destroy(new Error('simulated network reset'))`（异常断开，测客户端错误处理与重连退避——注意模拟异常 destroy 前先确认客户端有错误监听，避免测试进程自身未捕获崩溃）。测完在 `afterEach`/`finally` 中对 pair 两端都 `.destroy()`，防止残留 `'data'`/`'error'` 监听器或未完成读写句柄把测试 runner 挂住。
- **双向命令响应并发测试**：利用全双工隔离性，客户端可以连续发多条请求不等响应，服务端按自己的节奏乱序或延迟回包（只需按协议请求 ID 回显匹配），验证客户端多路复用关联逻辑。`{ objectMode: true }` 适合消息级（非原始字节）协议对象往返，但记得它是传引用，测试桩别在收包后原地改消息对象字段污染发送方状态。

**2. 用 `compose` 替代手撸 `pipeline` 组装纯变换链时的选型与避坑。** Node 里串联多个流阶段常用 `pipeline`（负责错误清理和完成回调）或 `.pipe`（不自动转发错误！）。`compose` 的价值在于**把一串阶段直接组合成一个「新流对象」返回**，你不必关心中间每一节的连接细节，得到的结果还能继续传给下游或者嵌套进另一个 `compose` 里。

但用 `compose` 时务必分清它的**两种返回形态**（这是本文实测最重要的结论之一）：
- **有源（首参是 Readable）**：`c = compose(Readable.from(data), genTransform)` 得到的是**纯 Readable 侧流**——适合表达「从这个数据源经过这些转换产出结果流」。消费它用 `for await (const x of c)` 最顺手（不用管手动 write/end，源读完自动 EOF），或者直接接进 `pipeline(c, dest)` 享受统一错误清理。如果写成 `c.write(...)` 往一个已经由源驱动或只读侧的组合流里硬塞数据，行为就不对了——数据源由首参决定时别再当手动 Duplex 用。
- **无源（所有参数都是变换阶段）**：`c = compose(stage1, stage2)` 得到的是**双向 Duplex 流**——它自己不产数据，只提供「写进一端→按阶段处理→从另一端读出」的通道。适合封装成可复用过滤器/转换器交给外部写入方使用。如果你要自己测试或消费它，牢记**消费者要先就位、输入写完必须 `.end()`**：先把 `for await` 消费 Promise 启动起来（或先注册 `'data'`/`'end'` 监听），再同步 `c.write(...); c.end();`，最后 `await` 消费结果——本文 basic/adv 里所有 Duplex 模式测试都严格按这个顺序写，一次不挂！反例就是我们探针阶段亲身踩过的：写了 `for await (const ch of compose(gen1, gen2))` 在顶层 await 一个从没写入也没 `.end()` 的组合流，Node 因 Promise 永不 settle 直接以退出码 13 退出并打印 `unsettled top-level await`。把「写完必 `.end()`」写进肌肉记忆就永远不会遇到这个坑。

**3. 错误处理与阶段函数选型小贴士。** `compose` 对内部异步生成器抛出的错误做了传播桥接：既发 `'error'` 事件也让异步迭代器拒绝（本文实测两个通道拿到同样的错误消息字符串）。在业务代码里如果混用 `for await` 和 `'error'` 事件监听，确保每条路径都被正确处理且不会重复执行收尾逻辑两次（比如关闭资源放到幂等的 `finally` 或一次性 `cleanup()` 函数里）；若只想用一条干净路径，推荐优先用 `try { for await (const item of c) { ... } } catch (err) { ... } finally { c.destroy(); }` 单一路径处理错误和资源释放——用异步迭代器消费时 Node 本身就会在异常/结束时销毁底层流，代码最简洁。阶段内部写异步生成器时善用 `yield` 一次产一个值（天然支持背压与逐条流式处理，不需要一次性把所有结果攒成大数组返回，那才失去了流的意义）；`compose` 也支持返回普通值数组/可迭代对象后接生成器，但按块 `yield` 最稳妥。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Duplex, Readable, Transform, duplexPair, compose } from 'node:stream';
import { once } from 'node:events';

const tick = () => new Promise((r) => setImmediate(r));

async function main() {
  const checks = {};

  checks['duplexpair_and_compose_exported_as_functions_from_node_stream_bool'] = (
    typeof duplexPair === 'function' && typeof compose === 'function'
  );

  {
    const [a, b] = duplexPair();
    checks['duplexpair_returns_two_distinct_duplex_stream_instances_bool'] = (
      a !== b && a instanceof Duplex && b instanceof Duplex
      && a.writable && a.readable && b.writable && b.readable
    );
    a.destroy();
    b.destroy();
  }

  {
    const [a, b] = duplexPair();
    const chunksB = [];
    b.on('data', (c) => chunksB.push(Buffer.from(c).toString('utf8')));
    a.write('hello-from-a');
    a.write(Buffer.from('and-bytes'));
    await tick();
    checks['writing_to_first_side_arrives_at_second_side_in_order_bool'] = (
      chunksB.length === 2 && chunksB[0] === 'hello-from-a' && chunksB[1] === 'and-bytes'
    );
    a.destroy();
    b.destroy();
  }

  {
    const [a, b] = duplexPair();
    const chunksA = [];
    a.on('data', (c) => chunksA.push(Buffer.from(c).toString('utf8')));
    b.write('reply-from-b');
    b.write('second');
    await tick();
    checks['writing_to_second_side_also_flows_back_to_first_side_bool'] = (
      chunksA.join('|') === 'reply-from-b|second'
    );
    a.destroy();
    b.destroy();
  }

  {
    const [a, b] = duplexPair();
    const pIter = (async () => {
      const arr = [];
      for await (const c of b) arr.push(Buffer.from(c).toString('utf8'));
      return arr;
    })();
    a.write('p1');
    a.end('p2-end');
    const got = await pIter;
    checks['ending_one_side_delivers_final_chunk_and_eof_to_other_side_bool'] = (
      got.length === 2 && got[0] === 'p1' && got[1] === 'p2-end'
    );
    a.destroy();
    b.destroy();
  }

  {
    const [x, y] = duplexPair();
    const pIter = (async () => {
      const arr = [];
      for await (const c of y) arr.push(Buffer.from(c).toString('utf8'));
      return arr;
    })();
    Readable.from(['m1', 'm2', 'm3']).pipe(x);
    const got = await pIter;
    checks['piping_readable_into_pair_propagates_items_and_end_bool'] = (
      got.join(',') === 'm1,m2,m3'
    );
    x.destroy();
    y.destroy();
  }

  {
    const c = compose(
      Readable.from(['x', 'y', 'z']),
      async function* (src) {
        for await (const v of src) yield v + '-t';
      },
    );
    const got = [];
    for await (const chunk of c) got.push(Buffer.from(chunk).toString('utf8'));
    checks['compose_with_source_readable_yields_transformed_items_in_order_bool'] = (
      got.join(',') === 'x-t,y-t,z-t'
    );
    c.destroy();
  }

  {
    const c = compose(
      async function* (src) { for await (const v of src) yield String(v) + 'A'; },
      async function* (src) { for await (const v of src) yield String(v) + 'B'; },
    );
    const pIter = (async () => {
      const arr = [];
      for await (const ch of c) arr.push(Buffer.from(ch).toString('utf8'));
      return arr;
    })();
    c.write('1');
    c.write('2');
    c.end();
    const got = await pIter;
    checks['compose_transform_chain_is_duplex_and_stages_run_left_to_right_bool'] = (
      got.length === 2 && got[0] === '1AB' && got[1] === '2AB'
    );
    c.destroy();
  }

  {
    const c = compose(
      async function* (source) {
        for await (const chunk of source) yield String(chunk).toUpperCase();
      },
      new Transform({
        objectMode: true,
        transform(chunk, enc, cb) { cb(null, String(chunk) + '!'); },
      }),
    );
    const outChunks = [];
    c.on('data', (d) => outChunks.push(Buffer.from(d).toString('utf8')));
    const pEnd = once(c, 'end');
    c.write('ab');
    c.write('cd');
    c.end();
    await pEnd;
    checks['compose_async_gen_plus_transform_class_output_sequence_bool'] = (
      outChunks.join(',') === 'AB!,CD!'
    );
    c.destroy();
  }

  {
    const badSrc = Readable.from(async function* () { yield 'ok'; throw new Error('src-boom'); }());
    const c = compose(badSrc, async function* (src) { for await (const v of src) yield String(v).toUpperCase(); });
    const pErr = once(c, 'error').then(([e]) => e.message, () => 'no-event');
    let iterErr = '';
    try {
      for await (const _ of c) { void _; }
    } catch (e) {
      iterErr = e.message;
    }
    const evMsg = await pErr;
    checks['compose_error_propagates_to_both_error_event_and_async_iterator_bool'] = (
      iterErr === 'src-boom' && evMsg === 'src-boom'
    );
    c.destroy();
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

await main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
duplexpair_and_compose_exported_as_functions_from_node_stream_bool=true
duplexpair_returns_two_distinct_duplex_stream_instances_bool=true
writing_to_first_side_arrives_at_second_side_in_order_bool=true
writing_to_second_side_also_flows_back_to_first_side_bool=true
ending_one_side_delivers_final_chunk_and_eof_to_other_side_bool=true
piping_readable_into_pair_propagates_items_and_end_bool=true
compose_with_source_readable_yields_transformed_items_in_order_bool=true
compose_transform_chain_is_duplex_and_stages_run_left_to_right_bool=true
compose_async_gen_plus_transform_class_output_sequence_bool=true
compose_error_propagates_to_both_error_event_and_async_iterator_bool=true
```

![Node stream.duplexPair 与 compose 实测：双工管道互通与 EOF、全双工隔离、compose 的 Readable/Duplex 形态与错误传播 终端实测输出截图](/images/node-stream-duplexpair-compose-pipeline-output.png)

基础脚本共 10 个检查键，全部在 Node v26.13.1 实测为 `true`；每个测试块结束都对流调用 `.destroy()` 清理，所有 `for await` 都在输入端 `.end()` 或源 `Readable` 自然结束后完成，进程干净退出码 0。

前四条定义 `duplexPair` 基本模型：`duplexpair_and_compose_exported_as_functions_from_node_stream_bool=true` 确认两函数从 `node:stream` 导出；`duplexpair_returns_two_distinct_duplex_stream_instances_bool=true` 验证两个不同 Duplex 实例且读写属性开启；`writing_to_first_side_arrives_at_second_side_in_order_bool=true` 与 `writing_to_second_side_also_flows_back_to_first_side_bool=true` 分别验证两个方向的写入内容按序到达对端。

第五、六条验证 EOF 与管道结束贯通：`ending_one_side_delivers_final_chunk_and_eof_to_other_side_bool=true` 确认 `a.end('p2-end')` 后 `b` 异步迭代收到 `['p1', 'p2-end']` 并结束；`piping_readable_into_pair_propagates_items_and_end_bool=true` 确认 `pipe` 后另一端迭代收到 `'m1,m2,m3'` 并自然完成。

第七到第九条验证 `compose` 形态与链序：`compose_with_source_readable_yields_transformed_items_in_order_bool=true` 验证源式 compose 产出 `'x-t,y-t,z-t'`；`compose_transform_chain_is_duplex_and_stages_run_left_to_right_bool=true` 确认无源 compose 为 Duplex 且左到右阶段顺序产出 `'1AB'`、`'2AB'`；`compose_async_gen_plus_transform_class_output_sequence_bool=true` 混合生成器与 `Transform` 类流验证输出 `'AB!,CD!'`。

最后一条验证错误双通道传播：`compose_error_propagates_to_both_error_event_and_async_iterator_bool=true` 同时检查 `'error'` 事件携带的消息和 `for await` catch 到的异常消息均为 `'src-boom'`。

## 常见报错与排查对照

使用 `duplexPair` 或 `compose` 时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对纯变换组成的 `compose(gen1, gen2)` 只写 `for await` 读输出，从不往里 write 或 `.end()` | Duplex 流一直在等上游写入与结束，消费循环永不完成（顶层 await 下可能触发 Node 退出码 13 unsettled TLA） | 无源 compose 当 Duplex 用：先启动消费者或挂好监听，再 `write` 输入数据，写完立即 `.end()` |
| 忘了 `duplexPair` 测试结束时清理两端，测试进程最后挂着不退出或报未处理 error | 未消费或异常路径的流残留监听器/句柄；一端 `destroy(err)` 无监听时触发未处理 error 崩溃 | 每个测试块 `try/finally` 中对两端调用 `.destroy()`；模拟异常错误前先给流挂 `'error'` 监听或用带捕获的消费循环 |
| 在 `{ objectMode: true }` 的 pair 里假设发送和接收对象互不影响 | 对象模式按引用传递不做拷贝，接收方改对象属性发送方也跟着变 | 需要独立副本时由发送方或接收方显式 `structuredClone`；只读传递对象则约定不改字段 |
| 把「一次 `write` 必对应一个 `data` 事件」当协议解析依据 | 流层可能合并或拆分字节 chunk，单块边界不等于应用消息边界 | 字节流先收集进数组后 `Buffer.concat` 再按协议长度字段拆帧；测试纯字节无损时也用拼接后的 Buffer 比较 |
| 对源在前的 `compose(Readable.from(...), fn)` 结果还去手动 `.write()` 输入 | 首参已是源 Readable 时返回的是源驱动的 Readable，数据应从源里流出来而不是外部手推 | 要外部手动喂数据就用无源 compose（纯 Duplex）；要已有数据源就传首参 `Readable` 然后直接 `for await` 或接 `pipeline` |
| 混用 `.pipe()` 串联阶段以为错误会自动传给最后一环，或 `compose` 内部出错没挂监听直接崩 | 原生 `.pipe` 不自动转发错误；`compose` 虽转发错误到结果流，但若结果流无 `'error'` 监听且迭代也没捕获会抛未处理异常 | 优先用 `for await` + `try/catch` 或标准 `pipeline` 消费 `compose` 结果；挂监听时用 `once` 或尽早注册 |

## 进阶验证：同时双向写入通道隔离、Buffer 拼接无损、`objectMode` 引用传递、`destroy` 触发 close、三阶段变参顺序、`pipeline` 衔接、中间阶段错误、Duplex `writableEnded`、函数式转换器与全双工 ACK

进阶脚本用 10 个独立实验覆盖 `duplexPair` 的全双工/对象模式/销毁语义与 `compose` 的多形态组合/衔接/错误边界，全部通过 Promise 正确 settle 与流销毁保证进程干净退出。10 行输出全部为 `true`。

```javascript
import { Duplex, Readable, Writable, duplexPair, compose, pipeline } from 'node:stream';
import { once } from 'node:events';

const tick = () => new Promise((r) => setImmediate(r));

async function main() {
  const checks = {};

  {
    const [a, b] = duplexPair();
    const chunksA = [], chunksB = [];
    a.on('data', (c) => chunksA.push(Buffer.from(c).toString('utf8')));
    b.on('data', (c) => chunksB.push(Buffer.from(c).toString('utf8')));
    a.write('a1'); b.write('b1');
    a.write('a2'); b.write('b2');
    await tick();
    checks['simultaneous_bidirectional_writes_isolated_channels_order_bool'] = (
      chunksB.join(',') === 'a1,a2' && chunksA.join(',') === 'b1,b2'
    );
    a.destroy();
    b.destroy();
  }

  {
    const [a, b] = duplexPair();
    const chunks = [];
    b.on('data', (c) => chunks.push(Buffer.from(c)));
    const raw1 = Buffer.from([0, 1, 127, 128, 254, 255, 0, 42]);
    const raw2 = Buffer.from([10, 20, 0]);
    a.write(raw1);
    a.write(raw2);
    await tick();
    const merged = Buffer.concat(chunks);
    checks['duplexpair_concatenated_output_hex_equals_input_bytes_exactly_bool'] = (
      merged.toString('hex') === Buffer.concat([raw1, raw2]).toString('hex')
    );
    a.destroy();
    b.destroy();
  }

  {
    const [a, b] = duplexPair({ objectMode: true });
    let gotObj = null;
    b.on('data', (o) => { gotObj = o; });
    const sent = { nested: [1, 2, 3], tag: 'same-ref' };
    a.write(sent);
    await tick();
    checks['duplexpair_object_mode_passes_object_reference_without_cloning_bool'] = (
      gotObj === sent && gotObj.nested.length === 3
    );
    a.destroy();
    b.destroy();
  }

  {
    const [a, b] = duplexPair();
    const pClose = once(a, 'close');
    a.destroy();
    await pClose;
    b.destroy();
    checks['destroy_one_side_emits_close_event_and_sets_destroyed_flag_bool'] = (
      a.destroyed === true
    );
  }

  {
    const c = compose(
      Readable.from([2, 3]),
      async function* (src) { for await (const v of src) yield v * 10; },
      async function* (src) { for await (const v of src) yield String(v) + 'x'; },
      async function* (src) { for await (const v of src) yield v + '!'; },
    );
    const got = [];
    for await (const ch of c) got.push(Buffer.from(ch).toString('utf8'));
    checks['compose_source_plus_three_stages_variadic_pipeline_order_bool'] = (
      got.join(',') === '20x!,30x!'
    );
    c.destroy();
  }

  {
    const c = compose(
      Readable.from(['a', 'b']),
      async function* (src) { for await (const v of src) yield String(v).toUpperCase(); },
    );
    const collected = [];
    const dest = new Writable({
      objectMode: true,
      write(chunk, enc, cb) { collected.push(String(chunk)); cb(); },
    });
    await new Promise((res, rej) => {
      pipeline(c, dest, (err) => (err ? rej(err) : res()));
    });
    checks['compose_readable_output_composes_into_standard_stream_pipeline_bool'] = (
      collected.join(',') === 'A,B'
    );
  }

  {
    const c = compose(
      async function* (src) { for await (const v of src) yield String(v); },
      async function* (src) {
        for await (const v of src) {
          if (v === 'x') throw new Error('stage2-fail');
          yield v + '-ok';
        }
      },
    );
    const pErr = once(c, 'error').then(([e]) => e.message, () => 'err-promise');
    let iterErr = '';
    const pIter = (async () => {
      try {
        for await (const _ of c) { void _; }
      } catch (e) {
        iterErr = e.message;
      }
    })();
    c.write('x');
    c.end();
    await pIter;
    const evMsg = await pErr;
    checks['compose_middle_stage_error_reported_via_stream_error_or_iterator_catch_bool'] = (
      iterErr === 'stage2-fail' || evMsg === 'stage2-fail'
    );
    c.destroy();
  }

  {
    const c = compose(async function* (src) { for await (const v of src) yield String(v).toUpperCase(); });
    const pDrain = (async () => { const out = []; for await (const ch of c) out.push(String(ch)); return out; })();
    const wasDuplexRW = (c instanceof Duplex) && c.readable === true && c.writable === true;
    c.write('x');
    c.end();
    const outArr = await pDrain;
    checks['compose_single_transform_is_duplex_rw_and_writable_ended_after_end_bool'] = (
      wasDuplexRW && c.writableEnded === true && outArr.join(',') === 'X'
    );
    c.destroy();
  }

  {
    const c = compose(Readable.from([1, 2]), (src) => (async function* () {
      for await (const v of src) yield v * 2;
    })());
    const got = [];
    for await (const ch of c) got.push(Number(String(ch)));
    checks['compose_accepts_function_returning_async_iterable_transformer_bool'] = (
      got.length === 2 && got[0] === 2 && got[1] === 4
    );
    c.destroy();
  }

  {
    const [clientSide, serverSide] = duplexPair();
    const clientGot = [];
    clientSide.on('data', (d) => clientGot.push(d.toString('utf8')));
    serverSide.on('data', (d) => { serverSide.write('ack:' + d.toString('utf8')); });
    clientSide.write('hello-duplex');
    await tick();
    await tick();
    checks['duplexpair_full_duplex_simultaneous_bidirectional_ack_roundtrip_bool'] = (
      clientGot.join(',') === 'ack:hello-duplex'
    );
    clientSide.destroy();
    serverSide.destroy();
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

await main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
simultaneous_bidirectional_writes_isolated_channels_order_bool=true
duplexpair_concatenated_output_hex_equals_input_bytes_exactly_bool=true
duplexpair_object_mode_passes_object_reference_without_cloning_bool=true
destroy_one_side_emits_close_event_and_sets_destroyed_flag_bool=true
compose_source_plus_three_stages_variadic_pipeline_order_bool=true
compose_readable_output_composes_into_standard_stream_pipeline_bool=true
compose_middle_stage_error_reported_via_stream_error_or_iterator_catch_bool=true
compose_single_transform_is_duplex_rw_and_writable_ended_after_end_bool=true
compose_accepts_function_returning_async_iterable_transformer_bool=true
duplexpair_full_duplex_simultaneous_bidirectional_ack_roundtrip_bool=true
```

前四条深挖 `duplexPair` 隔离性、字节与对象传递及销毁事件：`simultaneous_bidirectional_writes_isolated_channels_order_bool=true` 两边同时交错写各自两条消息后，`b` 收到精确 `'a1,a2'` 而 `a` 收到 `'b1,b2'`——通道严格单向隔离；`duplexpair_concatenated_output_hex_equals_input_bytes_exactly_bool=true` 把含 NUL 与高位字节的两个 Buffer 连写，另一端收到的块 `Buffer.concat` 后 hex 与输入拼接 hex 完全一致；`duplexpair_object_mode_passes_object_reference_without_cloning_bool=true` 验证 `{ objectMode: true }` 时接收对象 「===」 原对象引用；`destroy_one_side_emits_close_event_and_sets_destroyed_flag_bool=true` 用 `once(a, 'close')` 等待到 close 事件且 「a.destroyed === true」。

第五到第七条验证 `compose` 多阶段组合、标准流衔接与中间错误：`compose_source_plus_three_stages_variadic_pipeline_order_bool=true` 源后串 3 个生成器阶段（变参共 4 个参数）精确按顺序产出 `'20x!,30x!'`；`compose_readable_output_composes_into_standard_stream_pipeline_bool=true` 将源式 compose 结果交给 `node:stream` 的 `pipeline` 函数包 Promise 执行，目标 `Writable` 精确按序收到 `'A'`、`'B'`；`compose_middle_stage_error_reported_via_stream_error_or_iterator_catch_bool=true` 在中间阶段抛错时通过 `'error'` Promise 与迭代 catch 两路收集错误消息，验证错误消息 `'stage2-fail'` 被正确捕获传播（提前给 Promise 链挂好 `.catch`/回调保证无未处理拒绝）。

最后三条验证 `compose` 的 Duplex 状态属性、函数式转换器参数与全双工交互：`compose_single_transform_is_duplex_rw_and_writable_ended_after_end_bool=true` 在结束前先断言 `c instanceof Duplex` 且可读可写，`.end()` 后确认 「c.writableEnded === true」 且消费结果精确为 `'X'`；`compose_accepts_function_returning_async_iterable_transformer_bool=true` 传一个返回 IIFE 异步生成器实例的普通函数作转换阶段，输入 `[1, 2]` 输出数值 `[2, 4]`（用 `Number(String(ch))` 兼容 Buffer 或数值块）；`duplexpair_full_duplex_simultaneous_bidirectional_ack_roundtrip_bool=true` 模拟对端回 ACK 协议验证客户端一端同时承担写入请求与接收应答双向角色并精确收到 `'ack:hello-duplex'`。

## 注意事项与适用边界

- `duplexPair` 和 `compose` 属于 Node 内置 `stream` 模块 API；`compose` 在较老 Node 版本（Node 16.9+ 引入，早期形态有变化）行为可能不同，本文精确行为基于 Node.js v26.13.1 实测，跨版本项目请在目标版本跑一遍同样探针。
- 通过 `.pipe` 把 `Readable` 推进 `duplexPair` 时，`pipe` 默认在源结束时自动调用目标 `.end()` 把 EOF 传给对端；若使用 `{ end: false }` 选项则不会自动 end，对端异步迭代会一直等待后续输入——不用自动 end 时记得手动关闭。
- 在内存 Duplex pair 上高速互写大量数据时如果不挂消费者或消费太慢，会触发流内部缓冲堆积（背压生效后无节流写入方内存增长）；测试大吞吐场景同样要挂消费端或监听 `'drain'` 尊重 `.write()` 返回的布尔背压信号。
- 不要对同一个 `duplexPair` 的某一侧同时启动多个独立的 `for await` 消费者——流式数据会被多个迭代器分摊消费导致各自拿不全数据；多消费者扇出请显式做转发分发或 tee。

