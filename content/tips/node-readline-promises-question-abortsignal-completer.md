---
title: readline/promises 实战：question 挂起陷阱与取消
slug: node-readline-promises-question-abortsignal-completer
summary: 实测 question 三大挂起陷阱、AbortSignal 取消复用与 completer 字段真相。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-11'
publishedAt: '2026-08-11'
tags:
- nodejs
- readline
- promise
- abortsignal
- stream
---

聚焦 Node.js 内置模块 node:readline/promises 的 question 方法、AbortSignal 取消参数与 completer 属性契约，用纯内存 PassThrough 流实测问答正常路径、三大 Promise 永不完成的陷阱以及取消后接口复用行为。

把 readline 换成 Promise 版后，最自然的写法是连续 await 多次 question 收集参数。人工逐行敲键盘时很顺，但输入换成文件、管道或预写测试数据，或想中途取消某一步时，立刻会撞上三个反常现象：文件最后一行明明有字没有换行却卡住不动、调用 rl.close() 关闭接口后 await 依然永远醒不来、一次性粘贴或写入多行后只有第一行被读到其余全丢。这三件事都不是玄学 bug，而是 question 只挂接一个「下一次完整行回调」的实现机制决定的。

另一方面，很多人为了能在超时或取消时打断挂起的提问，习惯写定时器回调里直接 rl.close() 指望 await 抛出异常，结果主协程永久卡死。正确通道是第二参数 options 里的 AbortSignal：取消时它把这一次提问的 Promise 以 AbortError（错误码 ABORT_ERR）拒绝，而底层接口不关闭、还能继续下一问；这与 rl.close() 遗弃挂起 Promise 形成鲜明对照。

本篇所有实验都在 Windows 上的 Node.js v26.13.1 完成，绝不读取进程真实标准输入 process.stdin，而是全部用内存 PassThrough 流充当 input 与 output 并固定 terminal 为 false、crlfDelay 为 Infinity。针对可能永远不 settle 的 Promise，所有测试统一包进带 clearTimeout 清理的 raceGuard 超时护栏，并预先用 then 的第二分支把 rejection 转成普通值，确保不会触发 unhandledRejection 打脏 stderr。划界上，crlfDelay 拆行细节与 Tab 键 ANSI 模拟各有专题，这里只验证 completer 契约与 question 语义。

## 操作与核心参数

下面这段核心代码用约四十行紧凑逻辑演示四组最实用的结论：顺序问答时首尾空格原样保留且提示符只写进内存 output、挂起提问被 AbortSignal 取消后以 ABORT_ERR 拒绝并紧接着复用同一接口完成下一问、输入流 EOF 但尾行无换行时 Promise 在护栏窗口内一直不 settle，以及用 for await 异步迭代器一次性收齐批量写入的三行。

raceGuard 在 finally 里 clearTimeout 防句柄挂住进程，所有 Promise 预先捕获拒绝，每块结束在 finally 关闭接口并销毁流。正常路径护栏给 2 秒，预期挂起路径给 300 毫秒，stdout 固定打印四行英文标签。

```javascript
import * as rlp from 'node:readline/promises';
import { PassThrough } from 'node:stream';
const TIMEOUT_MARK = 'GUARD_TIMEOUT_NO_SETTLE';
async function raceGuard(promise, ms) {
  let timer = null;
  try { return await Promise.race([promise, new Promise((res) => { timer = setTimeout(() => res(TIMEOUT_MARK), ms); })]); }
  finally { if (timer !== null) clearTimeout(timer); }
}
const wrap = (p) => p.then((v) => v, (e) => ({ errName: e.name, code: String(e.code || '') }));
function makeRl() {
  const input = new PassThrough(), chunks = [], output = new PassThrough();
  output.on('data', (c) => chunks.push(Buffer.from(c)));
  const rl = rlp.createInterface({ input, output, terminal: false, crlfDelay: Infinity });
  const clean = () => { try { rl.close(); } catch {} try { input.destroy(); } catch {} try { output.destroy(); } catch {} };
  return { input, rl, text: () => Buffer.concat(chunks).toString('utf8'), clean };
}
try {
  const a = makeRl();
  try {
    const q1 = a.rl.question('Name: '); a.input.write('  Ada  \n');
    if (await raceGuard(wrap(q1), 2000) !== '  Ada  ' || a.text() !== 'Name: ') throw new Error('qa');
  } finally { a.clean(); }
  console.log('sequential_qa_keeps_spaces: ok');
  const b = makeRl();
  try {
    const ac = new AbortController(), p1 = b.rl.question('Step1: ', { signal: ac.signal });
    ac.abort();
    const r1 = await raceGuard(wrap(p1), 2000), p2 = b.rl.question('Step2: ');
    b.input.write('resumed\n');
    const r2 = await raceGuard(wrap(p2), 2000);
    if (r1.code !== 'ABORT_ERR' || r1.errName !== 'AbortError' || r2 !== 'resumed') throw new Error('abort');
  } finally { b.clean(); }
  console.log('abort_err_then_reuse: ok');
  const c = makeRl();
  try {
    const p = c.rl.question('Tail: '); c.input.end('no_newline_tail');
    if (await raceGuard(wrap(p), 300) !== TIMEOUT_MARK) throw new Error('eof');
  } finally { c.clean(); }
  console.log('eof_without_lf_stays_pending: ok');
  const d = makeRl();
  try {
    const it = (async () => { const arr = []; for await (const line of d.rl) { arr.push(line); if (arr.length === 3) break; } return arr; })();
    await new Promise((r) => setImmediate(r)); d.input.write('x\ny\nz\n');
    if ((await raceGuard(it, 2000)).join(',') !== 'x,y,z') throw new Error('iter');
  } finally { d.clean(); }
  console.log('for_await_keeps_batch_lines: ok');
} catch (e) { process.stderr.write('core check failed\n'); process.exit(1); }
```

| 本机实测契约与注意事项 | 签名与默认行为 | 本机实测契约与注意事项 |
|---|---|---|
| `createInterface(options)` | 必传 `input`；常用配置 `output`、`terminal: false`、`crlfDelay: Infinity`。 | 不给 `output` 时 `question` 依然正常解析答案；`terminal: false` 下 output 只收纯提示符无回显。 |
| `rl.question(query)` | 函数自身 `.length` 属性为 1（只计第一个形参），返回原生 `Promise`，把当前提示符设为 `query`。 | 挂起期间 `getPrompt()` 返回本次 query；解析出的答案去掉换行但保留首尾空格，空行返回空串。 |
| `rl.question` 的 `options` | 第二参数为可选配置对象，支持传 `{ signal }` 绑定 `AbortSignal`；传空对象 `{}` 也正常。 | 信号在调用前已 abort 会立即以 `AbortError` 拒绝；传 `{}` 不带 signal 时按普通问答正常 resolve。 |
| `AbortSignal` 取消行为 | 挂起期间调 `controller.abort()` 只拒绝绑定该信号的这一单次提问，不关闭整个 readline 接口。 | 拒绝错误 `name` 为 `AbortError`、`code` 为 `ABORT_ERR`，message 为固定英文短句。 |
| `completer` 配置函数 | 可在 `createInterface` 里传同步或异步（async）函数，返回 `[候选字符串数组, 当前行文本]` 二元组。 | 实例 `rl.completer` 保存该函数（未传时是 `undefined`），支持直接 `await rl.completer(line)` 调用验证。 |
| `isCompletionEnabled` 属性 | 实例自有布尔属性，表示行编辑器补全功能开关状态，默认就是开启。 | 即使**没有**传任何自定义 completer，它的值实测也是 `true`，不能用来判断有没有配补全函数。 |
| `for await (const line of rl)` | 接口支持异步迭代协议，按 `'line'` 事件顺序消费行流并内部排队缓冲。 | 迭代循环已就位后一次写入三行能按顺序完整收齐三行不丢，适合批量输入而非循环 `question`。 |
| `rl.close()` 与 `.closed` | `close()` 关闭接口、释放监听；实例上**没有**公开的 `.closed` 布尔属性（读取得到 undefined）。 | 挂起 `question` 未决时直接 `close()` 不会 reject 其 Promise，会让它永远 pending。 |

## 带超时取消的分步命令行交互向导设计

你在写一个运维部署工具里的交互式配置向导，向导分四步依次询问目标环境、发布版本、确认覆盖策略等参数，要求每一步支持「30 秒无输入自动跳过本步」或「外部收到取消信号时中止当前步但保留会话」，而且整个会话结束时无论中途发生多少次取消，进程都必须干净退出、不能残留未完成的 Promise 让主协程吊死在 await 上。

如果按传统直觉给每一步设置一个 setTimeout，时间一到就在回调里调用 `rl.close()`，实测结果就是主流程卡死在当前那一行 `await rl.question(...)` 上——close 并没有给那个 Promise 发出任何拒绝通知。正确架构是「每一步配一个独立的 AbortController」：调用 `rl.question` 时第二参数传入 `{ signal: controller.signal }`，同时启动一个 30 秒的定时器，回调里只调用 `controller.abort()`。主流程用 try/catch 包住这次 await，在 catch 分支里通过 `e.name` 为 `AbortError` 或 `e.code` 为 `ABORT_ERR` 识别出这是预期内的取消或超时跳过，记录默认值后进入下一步骤的循环，而不是当成致命错误中断整个程序。

每步结束立刻 clearTimeout 清掉该步定时器，避免旧定时器误触发后续步骤的 controller。整个向导结束时必须先对所有未完成的提问调用其 controller.abort() 并等待拒绝收尾，再调 rl.close() 关闭接口，最后在 finally 里销毁输入输出流。测试时用内存 PassThrough 即可断言 output 只收到提示文本。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';
import * as rlp from 'node:readline/promises';
import * as rlClassic from 'node:readline';
import { PassThrough } from 'node:stream';

const TIMEOUT_MARK = 'GUARD_TIMEOUT_NO_SETTLE';

async function raceGuard(promise, ms) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT_MARK), ms); }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function safeWrap(promise) {
  return promise.then((v) => v, (e) => ({ __err: String(e && e.name ? e.name : e), code: String(e && e.code ? e.code : '') }));
}

function makePair(opts = {}) {
  const input = new PassThrough();
  const outChunks = [];
  const output = new PassThrough();
  output.on('data', (c) => outChunks.push(Buffer.from(c)));
  const rl = rlp.createInterface({ input, output, terminal: false, crlfDelay: Infinity, ...opts });
  const cleanup = () => {
    try { rl.close(); } catch {}
    try { input.destroy(); } catch {}
    try { output.destroy(); } catch {}
  };
  const outText = () => Buffer.concat(outChunks).toString('utf8');
  return { input, output, rl, cleanup, outText };
}

const tests = [
  ['exports_and_bridge_links_ok', () => {
    assert.equal(Object.keys(rlp).sort().join(','), 'Interface,Readline,createInterface,default');
    assert.equal(Object.keys(rlp.default).sort().join(','), 'Interface,Readline,createInterface');
    assert.equal(rlp.Interface === rlp.Readline, false);
    assert.equal(rlp.default.createInterface === rlp.createInterface, true);
    assert.equal(typeof rlp.createInterface, 'function');
    assert.equal(typeof rlp.Interface, 'function');
    assert.equal(typeof rlp.Interface.prototype.question, 'function');
    assert.equal(typeof rlClassic.promises, 'object');
    assert.equal(rlClassic.promises.createInterface === rlp.createInterface, true);
  }],
  ['proto_methods_prompt_api_ok', () => {
    const env = makePair();
    try {
      const ownProto = Object.getOwnPropertyNames(Object.getPrototypeOf(env.rl)).filter((n) => n !== 'constructor');
      assert.deepEqual(ownProto, ['question']);
      for (const m of ['close', 'getPrompt', 'setPrompt', 'prompt', 'pause', 'resume', 'write', 'clearLine', 'getCursorPos', 'on', 'once', 'emit']) {
        assert.equal(typeof env.rl[m], 'function', m);
      }
      env.rl.setPrompt('INIT> ');
      assert.equal(env.rl.getPrompt(), 'INIT> ');
    } finally { env.cleanup(); }
  }],
  ['sequential_qa_prompt_only_ok', async () => {
    const env = makePair();
    try {
      assert.equal(env.rl.question.length, 1);
      const p1 = env.rl.question('Q1: ');
      assert.ok(p1 instanceof Promise);
      const gpDuring = env.rl.getPrompt();
      env.input.write('Alice\n');
      const a1 = await raceGuard(safeWrap(p1), 2000);
      const p2 = env.rl.question('Q2: ');
      env.input.write('Bob\n');
      const a2 = await raceGuard(safeWrap(p2), 2000);
      assert.equal(gpDuring, 'Q1: ');
      assert.equal(a1, 'Alice');
      assert.equal(a2, 'Bob');
      assert.equal(env.outText(), 'Q1: Q2: ');
    } finally { env.cleanup(); }
  }],
  ['spaces_empty_crlf_answer_ok', async () => {
    const env = makePair();
    try {
      const p1 = env.rl.question('A: ');
      env.input.write('  keep spaces  \r\n');
      const a1 = await raceGuard(safeWrap(p1), 2000);
      const p2 = env.rl.question('B: ');
      env.input.write('\n');
      const a2 = await raceGuard(safeWrap(p2), 2000);
      assert.equal(a1, '  keep spaces  ');
      assert.equal(a2, '');
    } finally { env.cleanup(); }
  }],
  ['utf8_split_chunks_with_lf_ok', async () => {
    const env = makePair();
    try {
      const expected = '中文🌟答案';
      const p = env.rl.question('U: ');
      const buf = Buffer.from(expected, 'utf8');
      for (let i = 0; i < buf.length; i += 2) {
        env.input.write(buf.subarray(i, Math.min(i + 2, buf.length)));
      }
      env.input.write('\n');
      const got = await raceGuard(safeWrap(p), 2000);
      assert.equal(got, expected);
    } finally { env.cleanup(); }
  }],
  ['empty_options_second_arg_ok', async () => {
    const env = makePair();
    try {
      const p = env.rl.question('NO_SIG: ', {});
      env.input.write('ok_no_sig\n');
      const got = await raceGuard(safeWrap(p), 2000);
      assert.equal(got, 'ok_no_sig');
    } finally { env.cleanup(); }
  }],
  ['question_without_output_ok', async () => {
    const input = new PassThrough();
    const rl = rlp.createInterface({ input, terminal: false, crlfDelay: Infinity });
    try {
      const p = rl.question('Q');
      input.write('only_input_answer\n');
      const got = await raceGuard(safeWrap(p), 2000);
      assert.equal(got, 'only_input_answer');
    } finally {
      try { rl.close(); } catch {}
      try { input.destroy(); } catch {}
    }
  }],
  ['abort_pending_fields_exact_ok', async () => {
    const env = makePair();
    try {
      const ac = new AbortController();
      const p = env.rl.question('TO_ABORT: ', { signal: ac.signal });
      ac.abort();
      const r = await raceGuard(p.then(
        (v) => ({ state: 'RESOLVED', val: v }),
        (e) => ({ state: 'REJECTED', name: e.name, ctor: e.constructor.name, code: String(e.code), msg: e.message })
      ), 2000);
      assert.deepEqual(r, { state: 'REJECTED', name: 'AbortError', ctor: 'AbortError', code: 'ABORT_ERR', msg: 'The operation was aborted' });
    } finally { env.cleanup(); }
  }],
  ['pre_aborted_immediate_reject_ok', async () => {
    const env = makePair();
    try {
      const ac = new AbortController();
      ac.abort();
      const r = await raceGuard(env.rl.question('PRE_ABORTED: ', { signal: ac.signal }).then(
        (v) => ({ state: 'RESOLVED', val: v }),
        (e) => ({ state: 'REJECTED', name: e.name, code: String(e.code), msg: e.message })
      ), 2000);
      assert.deepEqual(r, { state: 'REJECTED', name: 'AbortError', code: 'ABORT_ERR', msg: 'The operation was aborted' });
    } finally { env.cleanup(); }
  }],
  ['reuse_after_abort_answer_ok', async () => {
    const env = makePair();
    try {
      const ac = new AbortController();
      const p1 = env.rl.question('ABORT_ME_FIRST: ', { signal: ac.signal });
      ac.abort();
      const e1 = await raceGuard(p1.then(() => 'RESOLVED', (e) => e.name + ':' + String(e.code)), 2000);
      const p2 = env.rl.question('SECOND_AFTER_ABORT: ');
      env.input.write('after_abort_works\n');
      const a2 = await raceGuard(safeWrap(p2), 2000);
      assert.equal(e1, 'AbortError:ABORT_ERR');
      assert.equal(a2, 'after_abort_works');
    } finally { env.cleanup(); }
  }],
];

const passed = [];
const errs = [];
for (const [key, fn] of tests) {
  try {
    await fn();
    passed.push(key);
  } catch (e) {
    errs.push(key + ': ' + (e && e.message ? e.message : String(e)));
  }
}
if (passed.length !== 10 || errs.length > 0) {
  for (const m of errs) process.stderr.write('FAIL ' + m + '\n');
  process.exit(1);
}
for (const k of passed) console.log(k + '=true');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_and_bridge_links_ok=true
proto_methods_prompt_api_ok=true
sequential_qa_prompt_only_ok=true
spaces_empty_crlf_answer_ok=true
utf8_split_chunks_with_lf_ok=true
empty_options_second_arg_ok=true
question_without_output_ok=true
abort_pending_fields_exact_ok=true
pre_aborted_immediate_reject_ok=true
reuse_after_abort_answer_ok=true
```

![readline/promises 实战：question 挂起陷阱与取消 终端实测输出截图](/images/node-readline-promises-question-abortsignal-completer-output.png)

基础脚本十项测试全部使用内存流且顺利通过，先厘清模块导出与原型结构。`exports_and_bridge_links_ok=true` 核对 `node:readline/promises` 的 ESM 命名空间排序键精确为 `Interface,Readline,createInterface,default` 四个键，default 对象自身的键为去掉 default 后的前三个；`Interface` 与 `Readline` 两个导出引用并不相等（`rlp.Interface === rlp.Readline` 为 false），而 default 上的 `createInterface` 与命名导入的 `createInterface` 是同一个函数。与经典模块 `node:readline` 的桥接也已验证：`rlClassic.promises` 类型为 `'object'`，且 `rlClassic.promises.createInterface === rlp.createInterface` 为 true——所以在 CommonJS 里写 `require('node:readline').promises` 与 ESM 里从 `node:readline/promises` 导入拿到的是同一套工厂函数。

`proto_methods_prompt_api_ok=true` 检查了实例的原型链与方法可见性。直接一层原型自有属性（去掉 constructor）精确只有 `['question']` 这一个名字，说明 `question` 定义在该接口类的直接原型上；而 `close`、`getPrompt`、`setPrompt`、`prompt`、`pause`、`resume`、`write`、`clearLine`、`getCursorPos` 以及 EventEmitter 通用方法（`on`、`once`、`emit` 等）都在上层原型链上可正常调用，函数类型检查全部为 `'function'`。调用 `setPrompt` 后 `getPrompt()` 精确返回所设值。

`sequential_qa_prompt_only_ok=true` 验证了一次完整的人工式一问一答。`rl.question.length`（函数形参个数属性）精确为 **1**，因为 JS 只统计第一个形参 `query`，第二个带默认或可选的 options 不计入 arity，但后续测试证明第二参数确实有效。调用 `question('Q1: ')` 返回的对象满足 `instanceof Promise` 为 true，且在等待期间 `getPrompt()` 已自动变成 `'Q1: '`（说明 question 内部替你调了 setPrompt 把当前提示符切成本次 query）。依次喂入 `Alice` 和 `Bob` 两行后两个 Promise 分别解析为 `'Alice'` 和 `'Bob'`；而收集到的 output 流全部内容精确拼接为 `'Q1: Q2: '`——只有两次提示符文本本身，没有任何 ANSI 转义控制码，也没有用户输入的回显字符。这就是 `terminal: false` 模式下适合测试和批处理的原因：输出流干净可预测。

`spaces_empty_crlf_answer_ok=true` 与 `utf8_split_chunks_with_lf_ok=true` 明确了答案字符串的字节语义。输入 `'  keep spaces  '` 加 CRLF 换行后，resolve 出的字符串首尾各两个空格**完整保留不 trim**，末尾 `\r` 被 CRLF 换行整体剥掉（这里固定 `crlfDelay: Infinity`）；单独喂一个换行符时 `question` 立即解析为空字符串 `''` 而不是继续挂起等下一行。UTF-8 测试把包含中文和 emoji 的混合字符串编码成 Buffer 后每次只写 2 个字节小块，最后补写一个 `\n` 换行，question 依然把跨块拼接的多字节序列完整解码成原始字符串。因此 `question` 不会悄悄吃掉首尾空格；需要规范化空白时须由业务自己显式 trim。

`empty_options_second_arg_ok=true` 与 `question_without_output_ok=true` 覆盖两种常见调用简化。第二参数传一个空对象 `{}`（不传 signal）时问答流程完全正常，返回预期答案字符串；完全不传 `output` 只给 `{ input, terminal: false, crlfDelay: Infinity }` 创建接口时，`question('Q')` 同样正常解析输入行返回答案，脚本不往任何输出流打印提示符。批处理脚本从管道读数据而不需要回显提示时，不传 `output` 是最干净的选择；若存在预写多行场景则须参考进阶建议。

最后三项把 `AbortSignal` 的标准取消语义精确到字段级别。`abort_pending_fields_exact_ok=true` 在提问挂起时调用 `controller.abort()`，拒绝错误的属性精确为：`state` 是拒绝态、`name` 为 `'AbortError'`、`constructor.name` 也是 `'AbortError'`、`code` 精确为 `'ABORT_ERR'`、`message` 精确为 `'The operation was aborted'`（纯 ASCII 句子，结尾**没有句号**）。`pre_aborted_immediate_reject_ok=true` 证明在调用 `question` **之前**信号就已经 abort 时，也不会忽略信号或挂起等待输入，而是立即以同样的 `name`、`code` 和 message 拒绝（在 2 秒护栏内立刻返回而非护栏超时哨兵）。

`reuse_after_abort_answer_ok=true` 把「取消单次提问」与「销毁接口」清晰分开：第一个带 signal 的 question 被取消并以 `'AbortError:ABORT_ERR'` 拒绝后，紧接着在同一个 `rl` 实例上发第二个**不带 signal** 的普通 `question` 并喂入答案，第二个 Promise 正常解析为预期字符串 `'after_abort_works'`。说明 AbortSignal 只取消单次提问而不关闭接口；写分步重试时可共用一个 `rl` 实例、每步换新的 controller。

## 常见报错与排查对照

使用 Promise 版 question 出问题的方式大多不是抛出堆栈，而是进程「看起来卡死」或者静默丢行。下表把八类典型异常现象、底层触发原因与修复方向对照列出，方便排查交互或管道脚本里的僵死与状态错乱。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `question` 在 EOF 后永久挂起 | 输入流 `end()` 时最后一行缺换行符，半行残余不触发完整行回调提交答案。 | 确保文件或管道每行以换行结尾；或读取完整流文本后自行按行切分处理尾行。 |
| `rl.close()` 后 await 卡死 | close 关闭接口时直接丢弃内部等待回调，既不 resolve 也不 reject 挂起的 Promise。 | 绝不用裸 `close()` 打断提问；外部取消统一改调对应步骤 controller 的 `abort()`。 |
| 预写输入后 `question` 收不到 | 先 `input.write` 写入一行再调 `question`，行已作为事件流走而 question 无队列缓存。 | 保持「先挂起 question 再写对应答案」的时序；批量数据改用异步迭代器消费。 |
| 循环 `question` 丢多行输入 | 一次写入多行时只有当前挂起的那一个 question 接走第一行，后续行直接流过丢弃。 | 文件、管道或一次性粘贴多行场景改用 `for await` 迭代器，它有内部排队机制。 |
| `AbortError` 导致未处理拒绝 | 信号取消使 Promise reject（code 为 ABORT_ERR），调用方未 catch 触发 unhandledRejection。 | 用 try/catch 包住 await，判断异常的 name 是否为 AbortError 或 code 是否为 ABORT_ERR。 |
| 误判 abort 后接口已关闭 | 误以为 controller.abort() 把底层 readline 接口也一并关掉了。 | 实测 abort 只取消单次提问；接口仍可直接继续下一次 `question`，无需重建实例。 |
| 用 `if (rl.closed)` 判断状态 | 实例上没有公开 `.closed` 布尔属性，读取恒为 `undefined`，条件分支永远不成立。 | 自己维护会话状态标志变量，或追踪提问 Promise 的 settle 状态，不要读 `.closed`。 |
| 用 `isCompletionEnabled` 判补全配置 | 该属性是行编辑器补全总开关默认值为 `true`，不代表配置了自定义 completer。 | 改检查实例 `rl.completer` 字段本身：未配置时它是 `undefined`，配置后类型为 function。 |

## 进阶边界：三大挂起护栏与补全器实例真相

进阶脚本专门用超时护栏去证实「某些 Promise 在窗口内根本不会 settle」的断言，并与有缓冲的异步迭代器正面对照。三个护栏测试分别覆盖 EOF 无尾换行、pending 期间直接 `rl.close()`、以及先发输入后发问；随后验证一次写入三行时循环 `question` 只拿到第一行而第二个挂起超时，但换成 `for await` 就能完整收到三行。

后五项核对预先 abort 后的复用、先 abort 再 close 的关闭顺序、completer 默认状态与 `isCompletionEnabled` 的差异、同步异步补全器返回契约以及 `Interface` 与 `Readline` 的 instanceof 关系。

```javascript
import assert from 'node:assert/strict';
import * as rlp from 'node:readline/promises';
import { PassThrough } from 'node:stream';

const TIMEOUT_MARK = 'GUARD_TIMEOUT_NO_SETTLE';

async function raceGuard(promise, ms) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT_MARK), ms); }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function safeWrap(promise) {
  return promise.then((v) => v, (e) => ({ __err: String(e && e.name ? e.name : e), code: String(e && e.code ? e.code : '') }));
}

function makePair(opts = {}) {
  const input = new PassThrough();
  const outChunks = [];
  const output = new PassThrough();
  output.on('data', (c) => outChunks.push(Buffer.from(c)));
  const rl = rlp.createInterface({ input, output, terminal: false, crlfDelay: Infinity, ...opts });
  const cleanup = () => {
    try { rl.close(); } catch {}
    try { input.destroy(); } catch {}
    try { output.destroy(); } catch {}
  };
  return { input, output, rl, cleanup };
}

const tests = [
  ['eof_no_newline_pending_timeout', async () => {
    const env = makePair();
    try {
      const p1 = env.rl.question('EOF_NO_NL: ');
      env.input.end('last_no_newline');
      const r1 = await raceGuard(safeWrap(p1), 350);
      assert.equal(r1, TIMEOUT_MARK);
    } finally { env.cleanup(); }
    const env2 = makePair();
    try {
      const p2 = env2.rl.question('UNI_EOF: ');
      const b = Buffer.from('中文🌟答案', 'utf8');
      for (let i = 0; i < b.length; i += 2) env2.input.write(b.subarray(i, Math.min(i + 2, b.length)));
      env2.input.end();
      const r2 = await raceGuard(safeWrap(p2), 350);
      assert.equal(r2, TIMEOUT_MARK);
    } finally { env2.cleanup(); }
  }],
  ['close_leaves_promise_pending', async () => {
    const env = makePair();
    try {
      const p = env.rl.question('ABANDON: ');
      env.rl.close();
      const r = await raceGuard(safeWrap(p), 350);
      assert.equal(r, TIMEOUT_MARK);
    } finally { env.cleanup(); }
  }],
  ['prewritten_line_not_queued', async () => {
    const env = makePair();
    try {
      env.input.write('typed_early_1\n');
      const p = env.rl.question('LATE_Q: ');
      const r = await raceGuard(safeWrap(p), 350);
      assert.equal(r, TIMEOUT_MARK);
    } finally { env.cleanup(); }
  }],
  ['multi_line_batch_drops_extra', async () => {
    const env = makePair();
    try {
      const q1 = env.rl.question('M1: ');
      env.input.write('row_A\nrow_B\nrow_C\n');
      const a1 = await raceGuard(safeWrap(q1), 2000);
      await new Promise((r) => setImmediate(r));
      const q2 = env.rl.question('M2: ');
      const a2 = await raceGuard(safeWrap(q2), 350);
      assert.equal(a1, 'row_A');
      assert.equal(a2, TIMEOUT_MARK);
    } finally { env.cleanup(); }
  }],
  ['for_await_keeps_three_lines', async () => {
    const input = new PassThrough();
    const rl = rlp.createInterface({ input, terminal: false, crlfDelay: Infinity });
    try {
      const collected = [];
      const consumePromise = (async () => {
        for await (const line of rl) {
          collected.push(line);
          if (collected.length >= 3) break;
        }
        return collected;
      })();
      await new Promise((r) => setImmediate(r));
      input.write('line_one\nline_two\nline_three\n');
      const got = await raceGuard(consumePromise.then((arr) => ({ ok: true, arr }), (e) => ({ err: String(e && e.name) })), 2000);
      assert.deepEqual(got, { ok: true, arr: ['line_one', 'line_two', 'line_three'] });
    } finally {
      try { rl.close(); } catch {}
      try { input.destroy(); } catch {}
    }
  }],
  ['pre_aborted_then_reuse_alive', async () => {
    const env = makePair();
    try {
      const ac = new AbortController();
      ac.abort();
      const e1 = await raceGuard(env.rl.question('PRE_ABORT: ', { signal: ac.signal }).then(() => 'RESOLVED', (e) => e.name + ':' + String(e.code)), 2000);
      const p2 = env.rl.question('NEXT_NORMAL: ');
      env.input.write('still_alive\n');
      const a2 = await raceGuard(safeWrap(p2), 2000);
      assert.equal(e1, 'AbortError:ABORT_ERR');
      assert.equal(a2, 'still_alive');
    } finally { env.cleanup(); }
  }],
  ['abort_then_close_graceful_order', async () => {
    const env = makePair();
    try {
      const ac1 = new AbortController();
      const p1 = env.rl.question('STEP_1: ', { signal: ac1.signal }).then(
        () => 'UNEXPECTED_RESOLVE',
        (e) => ({ name: e.name, code: String(e.code), msg: e.message })
      );
      ac1.abort();
      const r1 = await raceGuard(p1, 2000);
      assert.deepEqual(r1, { name: 'AbortError', code: 'ABORT_ERR', msg: 'The operation was aborted' });
      const p2 = env.rl.question('STEP_2: ');
      env.input.write('done_before_close\n');
      const a2 = await raceGuard(safeWrap(p2), 2000);
      assert.equal(a2, 'done_before_close');
      env.rl.close();
      const stillUsableType = typeof env.rl.close;
      assert.equal(stillUsableType, 'function');
    } finally { env.cleanup(); }
  }],
  ['completer_default_flags_shape', () => {
    const env = makePair();
    try {
      assert.equal(typeof env.rl.completer, 'undefined');
      assert.equal(typeof env.rl.isCompletionEnabled, 'boolean');
      assert.equal(env.rl.isCompletionEnabled, true);
      assert.equal(typeof env.rl.closed, 'undefined');
      const ownRelevant = Object.getOwnPropertyNames(env.rl).filter((n) => /complet/i.test(n) || n === 'closed').sort();
      assert.deepEqual(ownRelevant, ['completer', 'isCompletionEnabled']);
    } finally { env.cleanup(); }
  }],
  ['sync_async_completer_returns', async () => {
    const envA = makePair({ completer: async (line) => [['alpha', 'beta'], line] });
    try {
      assert.equal(typeof envA.rl.completer, 'function');
      assert.equal(envA.rl.isCompletionEnabled, true);
      const r = await envA.rl.completer('al');
      assert.deepEqual(r, [['alpha', 'beta'], 'al']);
    } finally { envA.cleanup(); }
    const envS = makePair({ completer: (line) => [['one', 'two'], line] });
    try {
      assert.equal(typeof envS.rl.completer, 'function');
      assert.equal(envS.rl.isCompletionEnabled, true);
      const r = await envS.rl.completer('o');
      assert.deepEqual(r, [['one', 'two'], 'o']);
    } finally { envS.cleanup(); }
  }],
  ['interface_instanceof_identity', () => {
    const env = makePair();
    try {
      assert.equal(env.rl instanceof rlp.Interface, true);
      assert.equal(env.rl instanceof rlp.Readline, false);
      assert.equal(rlp.default.Interface === rlp.Interface, true);
      assert.equal(typeof rlp.Readline, 'function');
    } finally { env.cleanup(); }
  }],
];

const passed = [];
const errs = [];
for (const [key, fn] of tests) {
  try {
    await fn();
    passed.push(key);
  } catch (e) {
    errs.push(key + ': ' + (e && e.message ? e.message : String(e)));
  }
}
if (passed.length !== 10 || errs.length > 0) {
  for (const m of errs) process.stderr.write('FAIL ' + m + '\n');
  process.exit(1);
}
for (const k of passed) console.log(k + '=true');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
eof_no_newline_pending_timeout=true
close_leaves_promise_pending=true
prewritten_line_not_queued=true
multi_line_batch_drops_extra=true
for_await_keeps_three_lines=true
pre_aborted_then_reuse_alive=true
abort_then_close_graceful_order=true
completer_default_flags_shape=true
sync_async_completer_returns=true
interface_instanceof_identity=true
```

第一组护栏结果 `eof_no_newline_pending_timeout=true` 把「EOF 不等于一条完整答案」实证清楚了。测试 A 在挂起 `question` 后直接执行 `input.end('last_no_newline')`（有字符但没有换行就结束流），在 350 毫秒护栏内目标 Promise 返回的精确是护栏超时哨兵 `'GUARD_TIMEOUT_NO_SETTLE'`，说明既没 resolve 也没 reject；测试 B 把 UTF-8 多字节字符串按 2 字节小片写入后同样**不写换行**直接 `end()`，护栏结果依然是同一个超时哨兵。原因是 `question` 挂接的回调只在 readline 产生完整行时触发，流结束时的残余半行不会被当作一次提问的完整答案提交。工程后果是：循环 `await question` 读文件时若末行缺换行，最后一次 await 会永久卡住，后续汇总与退出代码全执行不到。

`close_leaves_promise_pending=true` 证实了另一个更隐蔽的陷阱：先发起 `question` 拿到 Promise（已用包装函数转成 resolve/reject 都变普通值），紧接着调用 `rl.close()`，再送进护栏——结果精确是超时哨兵字符串而不是拒绝错误对象，说明 `close()` **不会 reject 挂起中的 `question()` Promise**！它关闭接口时把内部等待回调丢掉了，已经返回给调用方的那个 Promise 从此没有任何机制再被触发，进入无声遗弃的永久 pending 状态。任何写在 `await question` 之后的清理代码都不会被执行。这也是绝不能「用 close 来取消单次提问」的铁证。

第三、四项揭示的是「无跨次队列缓冲」导致的数据丢失。`prewritten_line_not_queued=true` 先往 input 写入一行 `'typed_early_1'` 加换行，然后**才**调用 `question`，护栏结果精确为超时哨兵：因为那一行在 question 回调挂上去之前就被接口作为 `'line'` 事件派发流走了，后到的 `question` 不会回头补取历史行。`multi_line_batch_drops_extra=true` 模拟单个提问期间一次性写入三行 `row_A`、`row_B`、`row_C`：第一个挂起的 `question` 在宽松护栏内快速解析为 `'row_A'`，随后用 `setImmediate` 让事件循环把这一批行事件派发完毕，再发第二个 `question` 去等第二行——护栏结果精确又是超时哨兵。`row_B` 和 `row_C` 到达时没有任何挂起的 question 在等它们，就被直接丢弃了，系统并不为未来的 question 攒队列。

`for_await_keeps_three_lines=true` 给出了上述丢行问题的正面解法。使用异步迭代器 `for await (const line of rl)` 消费接口时，先启动消费协程循环（收集满 3 行后 break），通过 `setImmediate` 确认循环开始监听后，一次性 `input.write` 写入三行（`line_one` 到 `line_three`），护栏返回的对象精确是 `{ ok: true, arr: ['line_one', 'line_two', 'line_three'] }`——三行按原始顺序完整收齐、一行未丢。因为异步迭代器内部排队缓存已到达的行，与单次回调无人接就丢弃的机制不同。选型铁律因此很清晰：真人交互用 `question()`；预读、粘贴多行或批量输入用 `for await`（或自维护队列），不要循环 `question`。

接下来三项与基础脚本呼应，进一步巩固取消与关闭的生命周期。`pre_aborted_then_reuse_alive=true` 验证把事先已经 abort 的信号传给 `question` 导致其立即拒绝为 `'AbortError:ABORT_ERR'` 后，同一个 `rl` 实例紧接着发一个普通新提问依然能正常拿到 `'still_alive'` 答案——即使提问还没开始就因信号失败，也没有污染接口的内部状态。`abort_then_close_graceful_order=true` 演示了前面强调的标准收尾顺序：先对挂起中的提问调用其 `controller.abort()` 并在护栏内拿到明确的 `{ name: 'AbortError', code: 'ABORT_ERR' }` 拒绝结果（确认 Promise 已经 settle、不再是悬空的 pending），随后在同一接口上顺利完成一问得到 `'done_before_close'` 答案，最后正常调用 `rl.close()` 干净关闭接口并在 finally 里销毁流。对照前面 close 遗弃 Promise 的实测，准则就是先 abort 未决提问、再 close 接口。

`completer_default_flags_shape=true` 纠正了两个看属性名容易产生的误会。在未传任何 completer 的接口上，实例直接自有属性里与补全或关闭相关的名字排序后精确为 `['completer', 'isCompletionEnabled']`（不含 `closed`），同时 `typeof rl.closed` 精确为 `'undefined'`（再次确认不能用 `.closed` 判断关闭状态）。最关键的是 `typeof rl.completer` 在未传 completer 时为 `'undefined'`（没有默认空函数占位），但 `isCompletionEnabled` 的类型是 `'boolean'` 且值**依然是 `true`**！说明 `isCompletionEnabled` 表示的是 readline 行编辑器补全功能本身是否启用（默认启用），和「用户有没有提供自定义补全函数」完全是两回事；判断后者请检查 `typeof rl.completer` 是否为 `'function'`。

`sync_async_completer_returns=true` 验证了配置补全函数的契约：实例 `rl.completer` 字段保存的就是传入的那个函数本身，既支持 async 函数也支持同步函数。传入 `async (line) => [['alpha', 'beta'], line]` 时，直接 `await rl.completer('al')` 返回结果精确为二维结构 `[['alpha', 'beta'], 'al']`；传入同步函数返回 `[['one', 'two'], line]` 时，`await rl.completer('o')` 同样拿到精确的 `[['one', 'two'], 'o']`（外层 `await` 把普通返回值自动按 Promise 包装处理）。返回值符合 readline 补全器的标准二元组约定：第一项是候选补全字符串数组，第二项是本次用于匹配的当前行或前缀文本。两种接口的 `isCompletionEnabled` 也均为 true。

最后 `interface_instanceof_identity=true` 把类继承与导出引用关系做了收尾确认：由 `createInterface` 创建的实例满足 `rl instanceof rlp.Interface` 为 **true**、`rl instanceof rlp.Readline` 为 **false**，而 `rlp.default.Interface === rlp.Interface` 为 true，`rlp.Readline` 本身是一个 function 导出。这组结果提醒开发者：想用 `instanceof` 校验 `createInterface` 产出的实例应该用命名导出 `Interface`，不要用名字看起来更基础的 `Readline`——二者不是同一个构造函数引用。

## 注意事项与适用边界

- 所有可能不 settle 的 `question()` 都必须包超时护栏并在 finally 里 `clearTimeout`，且提前用 `then` 第二分支捕获拒绝，否则未处理 rejection 会让 Node 非零退出。
- 输入文件或管道若以无换行符的末行结束，挂起的 `question()` 不会提交这半截尾行；批量预读或粘贴多行输入请用 `for await` 迭代器，不要循环 `question()`。
- `AbortSignal` 取消只影响绑定的单次提问并以 `AbortError`（code `ABORT_ERR`）拒绝；要结束整个会话应先 abort 所有未决提问再 `rl.close()` 并销毁流。
- 实例没有公开 `.closed` 布尔属性，`isCompletionEnabled` 在没配 completer 时也默认为 true；判断自定义补全函数请读 `typeof rl.completer`。

