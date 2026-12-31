---
title: v8.promiseHooks 生命周期观测与注销契约实测
slug: node-v8-promisehooks-lifecycle-unregister
summary: promiseHooks 回调必须放隔离子进程观测，createHook 键名不带 on 前缀
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-29'
publishedAt: '2026-12-29'
tags:
- nodejs
- promisehooks
- promises
- v8
---

本文实测 Node.js 内置 node:v8 模块中 v8.promiseHooks 的四类生命周期回调、createHook 批量注册、注销函数与回调参数校验边界。

想在 Node.js 里观测 Promise 从创建、反应执行到最终落定的完整过程，node:v8 暴露的 promiseHooks 提供了一组直接挂在 V8 引擎 Promise 钩子上的接口。它由 createHook 和 onInit、onBefore、onAfter、onSettled 五个属性组成，没有旧式对象方法入口；在本机 Node.js v26.13.1 下，所有注册与触发实验的子进程 stderr 都严格为空，不会因为实验性接口自动打印警告文本。但由于钩子挂在进程级全局 Promise 机制上，一旦在宿主测试脚本里直接注册回调，后续每一条用于断言、排空或测试框架自身产生的 Promise 都会被钩子捕获，形成严重的观测者效应。因此本篇铁律是：父脚本本身绝不注册任何全局钩子，所有钩子实验一律放进 spawnSync 启动的隔离子 Node 进程里执行，子进程正常消费完所有 Promise 并自然退出（不调用 process.exit 截断微任务），父进程只断言子进程 status 为 0、stderr 严格为空字符串，再解析 stdout 上的 JSON 做精确比较。这样每条序列、每个计数都能在干净的进程边界内重复跑出来，也便于和 Git 历史里的结果逐字节对照。

先记住最容易写错的接口形态。onInit、onBefore、onAfter、onSettled 四个函数各自的 length 属性为 1，注册后返回的不是 undefined，而是一个类型为 function 的注销函数，调用该函数才会摘掉对应回调。createHook 则接收一个配置对象，合法的键名是 init、before、after、settled，不带 on 前缀；因为形参采用解构，createHook 自身的 length 为 0。实测如果把别的语言或旧习惯的命名习惯带进来写成 onInit 这种带 on 的键，createHook 不会报任何错误，而是把这些未知键静默忽略，照样返回一个可调用的注销函数——结果就是日志里一条回调事件都没有，排查时却以为钩子失效了。createHook 调用一次返回一个统一的注销函数，调用它能把本次批量注册的所有回调一次性同时注销；不传参数调用 createHook() 也会返回一个函数，调用它返回 undefined 且没有任何副作用。同时回调签名的细节也很关键：init 回调接收 promise 和 parent 两个参数，而且触发时机在 Promise 构造的同步阶段、早于外层变量完成赋值。

生命周期四个阶段的事件顺序需要按 V8 的实际语义理解，而不是凭直觉猜对称性。init 在创建时同步触发；before 与 after 包裹的是产生并落定目标 Promise 的反应任务，因此 before 回调里的 promise 参数是那条派生出来的 Promise，用户回调代码执行发生在 before 之后，而该 Promise 的 settled 又发生在 after 之前。一个同步就已完成的根 Promise 没有自己的反应任务，通常只看到 I 后紧跟 S 而看不到对应的 B 与 A；另外 settled 表示「已落定」，无论成功兑现还是拒绝都会触发，断言中捕获拒绝后的链条事件拓扑与成功链可以完全相同。还有一个在探针阶段最容易误读的数字现象：用一次 setImmediate 排空 Promise 后在当前 continuation 里同步统计，before 次数往往恰好比 after 多 1。原因是当前正在执行统计代码的这个 continuation 自身的 before 已经触发，而它后面的代码还没执行完、after 尚未发生就被我们注销了钩子。本文用最小无 then 根 Promise 场景把 before 为 1、after 为 0 的窗口现象单独截出来，再扩展到多步 async 函数、组合器、thenable 和参数校验矩阵，让你看清每个数字背后的精确来源。

## 操作与核心参数

下面这段核心代码自身就是「父进程隔离观测」的标准模板：顶层代码只用 fs 在系统临时目录建独立目录并写入一个子模块 child.mjs，父进程本身绝不调用任何 promiseHooks 注册函数。子模块内部用 createHook 一次性传入 init、before、after、settled 四个普通函数，借助 WeakMap 给每个首次见到的 Promise 分配递增序号，把事件拼成 I、B、A、S 加序号的标签数组。子进程执行一条 Promise.resolve(1) 加 then 的小链，再用一次 setImmediate 排空微任务后同步保存 snapshot，紧接着立刻调用 createHook 返回的统一注销函数 stop。

注销之后子进程再跑第二条 Promise 链并排空一次，此时事件数组长度已经冻结；子进程最后只向 stdout 写一行 JSON，汇总快照事件总数、注销后的事件总数以及是否观测到 settled 事件。父进程用 spawnSync 执行子文件并断言 status 为 0 且 stderr 为空，解析 JSON 后输出三行固定 ASCII 文本：child_ok、total_events 与 after_stop_events（两者都是 15，证明 stop 之后完全没有新事件混入），以及 settled_seen 为 true。finally 块负责把临时目录连同 child.mjs 一起删除，多次独立运行的输出逐字节一致，既演示了批量 hook 与统一注销，也给读者一份可以直接改造的进程隔离实验骨架。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'ph_core_'));
const childSrc = [
  "import v8 from 'node:v8';",
  'const ids = new WeakMap();',
  'let seq = 0;',
  'const ev = [];',
  'const tag = (p) => { if (!ids.has(p)) ids.set(p, ++seq); return ids.get(p); };',
  'const stop = v8.promiseHooks.createHook({',
  "  init: (p) => { ev.push('I' + tag(p)); },",
  "  before: (p) => { ev.push('B' + tag(p)); },",
  "  after: (p) => { ev.push('A' + tag(p)); },",
  "  settled: (p) => { ev.push('S' + tag(p)); },",
  '});',
  'await Promise.resolve(1).then(v => v + 1);',
  'await new Promise(r => setImmediate(r));',
  'const snapshot = ev.slice();',
  'stop();',
  'await Promise.resolve(2).then(v => v * 3);',
  'await new Promise(r => setImmediate(r));',
  "process.stdout.write(JSON.stringify({ total: snapshot.length, afterStop: ev.length, hasS: snapshot.some(x => x[0] === 'S') }));",
].join('\n');

try {
  const childFile = path.join(td, 'child.mjs');
  fs.writeFileSync(childFile, childSrc, { encoding: 'utf8' });
  const r = spawnSync(process.execPath, [childFile], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NO_COLOR: '1' } });
  const ok = r.status === 0 && r.stderr === '';
  const j = JSON.parse(r.stdout);
  console.log('child_ok=' + ok);
  console.log('total_events=' + j.total + ' after_stop_events=' + j.afterStop);
  console.log('settled_seen=' + j.hasS);
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}
```

| API / 参数 / 键名 | 默认值与作用 | 实测行为与边界 |
|---|---|---|
| onInit 回调函数（promise 与 parent 参数） | Promise 创建时同步触发，返回该 onInit 回调的注销函数 | parent 对根创建为 undefined，对 then 派生 Promise 为父 Promise；触发早于外层变量赋值完成 |
| onBefore 与 onAfter 回调函数 | 分别包裹产生目标 Promise 的反应任务前后执行，各返回独立注销函数 | before 参数是该次反应要产生的派生 Promise；同一 Promise 的 settled 先于 after 出现 |
| onSettled 生命周期落定回调函数 | Promise 落定（成功兑现或拒绝）时触发一次，返回注销函数 | 拒绝同样触发 settled；实测每条 Promise 的 settled 事件数不超过 1 次 |
| createHook 选项对象的四个合法键名 | 键名固定为 init、before、after、settled，调用即批量注册并返回统一注销函数 | 传带 on 前缀的未知键名被静默忽略不报错；返回的注销函数调用一次停掉本次全部回调 |
| createHook 选项参数的取值校验规则 | 已知键值为 undefined 或 null 时跳过；为函数时必须是普通非 async 函数 | 数字、字符串、普通对象或 async 函数值在注册瞬间同步抛 TypeError，错误码 ERR_INVALID_ARG_TYPE |
| 四个独立 onXxx 函数的入参校验规则 | 各接收一个必需回调参数，参数自身 length 均为 1 | 传 null、省略参数（undefined）、非函数或 async 函数同样同步抛 TypeError 与相同错误码 |
| onXxx 与 createHook 注销函数的返回值与重复调用特性 | 调用即注销对应 hook，返回值为 undefined | 重复调用同一注销函数安全幂等；注销后后续 Promise 链不再产生任何对应回调 |

## 用隔离子进程给异步框架做链路埋点验证

假设你在开发或排查一个重度依赖 Promise 链的内部任务框架，想在预发环境临时统计每次异步操作创建了多少派生 Promise、反应执行前后与落定阶段的次数关系，又要求埋点代码绝不能污染主进程的测试断言和其他并行任务。最危险的做法是在测试运行器进程里直接调 onInit 注册一个全局统计函数：测试断言里每一次 await、每一个超时定时器包装、甚至 JSON 序列化前后的辅助 Promise 都会被钩子捕获，统计数字随测试顺序漂移。本篇给出的标准工作流是把每个观测实验写成一段自包含的子进程源码，父脚本通过 spawnSync 调用 process.execPath 加上 --input-type=module 与 -e 参数启动全新子进程，环境变量里带上 NO_COLOR 并设置 20 秒超时，子进程只把统计结果 JSON 写到标准输出。父进程收到结果后第一件事就是检查退出码严格为 0、stderr 严格为空串，任何未捕获异常、实验警告或 Promise 警告都会立刻暴露为测试失败。

在埋点子进程内部，写回调有三条纪律可以直接套用本篇结论。第一，回调里只做纯同步的计数、WeakMap 查表和简短字符串拼接，绝不在回调内创建 Promise、调用 .then 或写 await——实测钩子执行期间并没有内建重入屏蔽，init 回调里同步创建一个 Promise 会立刻嵌套触发下一次 init 回调。第二，关联 Promise 的元数据优先放在以 Promise 为键的 WeakMap 里，由引擎负责在对象可回收时自动释放键值对，不要在回调闭包里用普通数组或 Map 长期强引用保存每一个 Promise。第三，统计时序要先固定再清理：业务目标链执行完并做一次 setImmediate 排空后，立刻同步复制事件快照并调用注销函数停止全部钩子，之后再用额外的 await 跑「注销后不再增长」的验证步骤。如果在注销前继续做额外的 await 去检查状态，那些新 await 自己产生的 Promise 又会触发 hook，把采样数字继续推高。

如果你只需要观测部分阶段或动态拆装不同模块的探针，用 createHook 配合它的统一注销函数最方便，但要按场景选择三种模式。只关心某几条独立回调且需要分别控制开关时，分别用四个 onXxx 各拿一个注销函数；需要把一组回调当作一个探针包整体装卸时，用 createHook 一次拿到 stopAll。键名务必对照 init、before、after、settled 四个不带 on 的名字，提交前可以用一段「故意传 onInit 键验证事件数为 0」的反向测试确认团队封装没有拼错键名。对传入配置做参数预检时也记住两层差异：createHook 允许把暂时不用的键显式写成 undefined 或 null 跳过，但数字、普通对象和 async 函数会被当场拒绝；四个独立 onXxx 连 null 和 undefined 都不接受。把钩子回调统一声明成普通同步函数（不要加 async 关键字），在子进程内用 try/catch 捕获参数校验错误并只记录 error.name 与 error.code，就能写出跨语言环境稳定可复现的埋点验证工具。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import v8 from 'node:v8';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_phb_'));

const REF_SEQ = 'I1,S1,I2,I3,I4,B2,S2,A2,B3,I5,I6,S3,A3,S5,B6';

function runChild(src) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], {
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (r.status !== 0 || r.stderr !== '' || r.error) {
    return { clean: false, status: r.status, stderrLen: (r.stderr || '').length, json: null };
  }
  try {
    return { clean: true, status: r.status, stderrLen: 0, json: JSON.parse(r.stdout) };
  } catch {
    return { clean: false, status: r.status, stderrLen: 0, json: null };
  }
}

function lifecycleChild(body) {
  return [
    "import v8 from 'node:v8';",
    'const ids = new WeakMap();',
    'let seq = 0;',
    'const events = [];',
    'const tag = (p) => {',
    '  if (!ids.has(p)) ids.set(p, ++seq);',
    '  return ids.get(p);',
    '};',
    'const stops = [',
    '  v8.promiseHooks.onInit((p, parent) => {',
    '    const pid = parent === undefined ? 0 : (ids.has(parent) ? ids.get(parent) : -1);',
    "    events.push(['I', tag(p), pid]);",
    '  }),',
    "  v8.promiseHooks.onBefore((p) => { events.push(['B', tag(p), 0]); }),",
    "  v8.promiseHooks.onAfter((p) => { events.push(['A', tag(p), 0]); }),",
    "  v8.promiseHooks.onSettled((p) => { events.push(['S', tag(p), 0]); }),",
    '];',
    body,
    'await new Promise(r => setImmediate(r));',
    'const snap = events.map(e => e.slice());',
    'for (const s of stops) s();',
    'const flat = snap.map(e => e[0] + e[1]);',
    'const counts = { init: 0, before: 0, after: 0, settled: 0, withParent: 0, withoutParent: 0 };',
    'const per = new Map();',
    'const lastB = new Set();',
    'let afterWithoutBefore = false;',
    'for (const [t, id] of snap) {',
    "  const k = t === 'I' ? 'init' : t === 'B' ? 'before' : t === 'A' ? 'after' : 'settled';",
    '  counts[k]++;',
    "  if (t === 'I') { if (snap.find(e => e[0] === 'I' && e[1] === id)[2] === 0) counts.withoutParent++; else counts.withParent++; }",
    "  if (t === 'B') lastB.add(id);",
    "  if (t === 'A' && !lastB.has(id)) afterWithoutBefore = true;",
    '  if (!per.has(id)) per.set(id, []);',
    '  per.get(id).push(t);',
    '}',
    'let maxSettled = 0;',
    'for (const arr of per.values()) {',
    "  const sc = arr.filter(x => x === 'S').length;",
    '  if (sc > maxSettled) maxSettled = sc;',
    '}',
    'const res = { len: snap.length, seq: flat.join(\',\'), counts, afterWithoutBefore, maxSettled };',
    'process.stdout.write(JSON.stringify(res) + String.fromCharCode(10));',
  ].join('\n');
}

function safeCheck(fn) {
  try {
    return fn();
  } catch (e) {
    return { ok: false, detail: (e && e.name) || 'ERR' };
  }
}

function checkApiShapeAndLengths() {
  const keys = Object.getOwnPropertyNames(v8.promiseHooks).sort().join(',');
  const legacyUndef = typeof v8.setPromiseHooks === 'undefined';
  const src = [
    "import v8 from 'node:v8';",
    'const ph = v8.promiseHooks;',
    "const lens = [ph.createHook.length, ph.onInit.length, ph.onBefore.length, ph.onAfter.length, ph.onSettled.length].join(',');",
    "const types = ['createHook', 'onInit', 'onBefore', 'onAfter', 'onSettled'].map(k => typeof ph[k]).join(',');",
    'process.stdout.write(JSON.stringify({ lens, types }));',
  ].join('\n');
  const r1 = runChild(src);
  const r2 = runChild(src);
  const ok = keys === 'createHook,onAfter,onBefore,onInit,onSettled' && legacyUndef && r1.clean && r2.clean
    && r1.json.lens === '0,1,1,1,1' && r1.json.types === 'function,function,function,function,function'
    && JSON.stringify(r1.json) === JSON.stringify(r2.json) && fs.existsSync(tmpDir);
  return { ok, detail: [keys, r1.json] };
}

function checkRefChainSequenceAndStopUnchanged() {
  const src = [
    "import v8 from 'node:v8';",
    'const ids = new WeakMap();',
    'let seq = 0;',
    'const events = [];',
    'const tag = (p) => { if (!ids.has(p)) ids.set(p, ++seq); return ids.get(p); };',
    'const st1 = v8.promiseHooks.onInit((p) => { events.push(\'I\' + tag(p)); });',
    'const st2 = v8.promiseHooks.onBefore((p) => { events.push(\'B\' + tag(p)); });',
    'const st3 = v8.promiseHooks.onAfter((p) => { events.push(\'A\' + tag(p)); });',
    'const st4 = v8.promiseHooks.onSettled((p) => { events.push(\'S\' + tag(p)); });',
    "const retTypes = [st1, st2, st3, st4].map(x => typeof x).join(',');",
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const len1 = events.length;',
    'const seq1 = events.join(\',\');',
    'for (const s of [st1, st2, st3, st4]) s();',
    'await Promise.resolve(2).then(v => v * 3).then(v => v + 5);',
    'await new Promise(r => setImmediate(r));',
    'const len2 = events.length;',
    'process.stdout.write(JSON.stringify({ retTypes, len1, len2, seq1, unchangedAfterStop: len1 === len2 && len1 > 0 }));',
  ].join('\n');
  const a = runChild(src);
  const b = runChild(src);
  const ok = a.clean && b.clean && a.json.len1 === 15 && a.json.len2 === 15 && a.json.seq1 === REF_SEQ
    && a.json.retTypes === 'function,function,function,function' && a.json.unchangedAfterStop === true
    && JSON.stringify(a.json) === JSON.stringify(b.json);
  return { ok, detail: a.json };
}

function checkTwoStepsAsyncCounts() {
  const src = lifecycleChild('async function twoSteps(x) { const a = await Promise.resolve(x); return a + 1; } await twoSteps(10);');
  const a = runChild(src);
  const b = runChild(src);
  const c = a.json ? a.json.counts : {};
  const ok = a.clean && b.clean && a.json.len === 17
    && c.init === 7 && c.withParent === 4 && c.withoutParent === 3
    && c.before === 3 && c.after === 2 && c.settled === 5
    && c.init === c.withParent + c.withoutParent && a.json.afterWithoutBefore === false
    && JSON.stringify(a.json) === JSON.stringify(b.json);
  return { ok, detail: a.json };
}

function checkBareResolveSnapshotWindow() {
  const src = lifecycleChild('const p = Promise.resolve(42);');
  const a = runChild(src);
  const b = runChild(src);
  const c = a.json ? a.json.counts : {};
  const ok = a.clean && b.clean && a.json.len === 7
    && a.json.seq === 'I1,S1,I2,I3,I4,S2,B3'
    && c.init === 4 && c.before === 1 && c.after === 0 && c.settled === 2
    && a.json.maxSettled === 1 && a.json.afterWithoutBefore === false
    && JSON.stringify(a.json) === JSON.stringify(b.json);
  return { ok, detail: a.json };
}

function checkParentIdentityAfterAssignment() {
  const src = [
    "import v8 from 'node:v8';",
    'const initPairs = [];',
    'const wm = new WeakMap();',
    'let dupInit = 0;',
    'const stopP = v8.promiseHooks.onInit((p, parent) => {',
    '  initPairs.push([p, parent]);',
    '  if (wm.has(p)) dupInit++; else wm.set(p, 1);',
    '});',
    'const p1 = Promise.resolve(10);',
    'const p2 = p1.then(v => v + 1);',
    'await p2;',
    'await new Promise(r => setImmediate(r));',
    'stopP();',
    'const recP1s = initPairs.filter(r => r[0] === p1);',
    'const recP2s = initPairs.filter(r => r[0] === p2);',
    'process.stdout.write(JSON.stringify({',
    '  p1Count: recP1s.length,',
    '  p1ParentUndef: recP1s.length === 1 && recP1s[0][1] === undefined,',
    '  p2Count: recP2s.length,',
    '  p2ParentIsP1: recP2s.length === 1 && recP2s[0][1] === p1,',
    '  dupInit,',
    '}));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.p1Count === 1 && j.p1ParentUndef === true && j.p2Count === 1 && j.p2ParentIsP1 === true && j.dupInit === 0;
  return { ok, detail: j };
}

function checkWrongPrefixKeysIgnored() {
  const src = [
    "import v8 from 'node:v8';",
    'let wrongCnt = 0;',
    'const bump = () => { wrongCnt++; };',
    'const stop = v8.promiseHooks.createHook({ onInit: bump, onBefore: bump, onAfter: bump, onSettled: bump });',
    'const stopType = typeof stop;',
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const duringWrong = wrongCnt;',
    'const ret = stop();',
    'await Promise.resolve(2).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'process.stdout.write(JSON.stringify({ stopType, duringWrong, afterWrong: wrongCnt, retUndef: ret === undefined }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.stopType === 'function' && j.duringWrong === 0 && j.afterWrong === 0 && j.retUndef === true;
  return { ok, detail: j };
}

function checkCreateHookUnifiedStopAndEmptyHook() {
  const src = [
    "import v8 from 'node:v8';",
    'const events = [];',
    'const stopAll = v8.promiseHooks.createHook({',
    "  init: () => { events.push('I'); },",
    "  settled: () => { events.push('S'); },",
    '});',
    'const stopType = typeof stopAll;',
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const count1 = events.length;',
    'const stopRet = stopAll();',
    'const countRightAfterStop = events.length;',
    'await Promise.resolve(2).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const count2 = events.length;',
    'const emptyStop = v8.promiseHooks.createHook();',
    'const emptyType = typeof emptyStop;',
    'const emptyRetUndef = emptyStop() === undefined;',
    "await Promise.resolve(3).then(v => v + 1);",
    'await new Promise(r => setImmediate(r));',
    'const count3 = events.length;',
    'process.stdout.write(JSON.stringify({ stopType, stopRetUndef: stopRet === undefined, count1, countRightAfterStop, count2, count3, emptyType, emptyRetUndef }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.stopType === 'function' && j.stopRetUndef === true && j.count1 === 10
    && j.countRightAfterStop === 10 && j.count2 === 10 && j.count3 === 10 && j.emptyType === 'function' && j.emptyRetUndef === true;
  return { ok, detail: j };
}

function checkUnregisterIdempotent() {
  const src = [
    "import v8 from 'node:v8';",
    'let c = 0;',
    'const st = v8.promiseHooks.onInit(() => { c++; });',
    'await Promise.resolve(1);',
    'await new Promise(r => setImmediate(r));',
    'const beforeStop = c;',
    'const r1 = st();',
    'const atStop = c;',
    'await Promise.resolve(2);',
    'await new Promise(r => setImmediate(r));',
    'const afterFirst = c;',
    'const r2 = st();',
    'await Promise.resolve(3);',
    'await new Promise(r => setImmediate(r));',
    'const afterSecond = c;',
    'process.stdout.write(JSON.stringify({ r1u: r1 === undefined, r2u: r2 === undefined, beforeStop, atStop, afterFirst, afterSecond }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.r1u === true && j.r2u === true && j.beforeStop > 0
    && j.atStop === j.beforeStop && j.afterFirst === j.atStop && j.afterSecond === j.atStop;
  return { ok, detail: j };
}

function checkSubsetAndIndependentHandles() {
  const src = [
    "import v8 from 'node:v8';",
    'const ev = [];',
    "const stopBC = v8.promiseHooks.createHook({ init: () => ev.push('I'), settled: () => ev.push('S') });",
    "const stopB = v8.promiseHooks.onBefore(() => ev.push('B'));",
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const seg1 = ev.slice();',
    'stopBC();',
    'const lenAtStop = ev.length;',
    'await Promise.resolve(2).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const seg2 = ev.slice(lenAtStop);',
    'stopB();',
    "const seg1Kinds = Array.from(new Set(seg1)).sort().join(',');",
    "const seg2AllB = seg2.length > 0 && seg2.every(x => x === 'B');",
    'process.stdout.write(JSON.stringify({ seg1Kinds, seg2Len: seg2.length, seg2AllB }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.seg1Kinds === 'B,I,S' && j.seg2Len > 0 && j.seg2AllB === true;
  return { ok, detail: j };
}

function checkRejectAndThenableSequences() {
  const sRej = lifecycleChild("await Promise.reject(new Error('x')).catch(() => 7);");
  const sTh = lifecycleChild('await Promise.resolve({ then(res) { res(9); } });');
  const r1 = runChild(sRej);
  const r2 = runChild(sTh);
  const j1 = r1.json || {};
  const j2 = r2.json || {};
  const c2 = j2.counts || {};
  const ok = r1.clean && r2.clean
    && j1.len === 15 && j1.seq === REF_SEQ && j1.counts && j1.counts.settled === 4
    && j2.len === 13 && j2.seq === 'I1,I2,I3,B1,S1,A1,B2,I4,I5,S2,A2,S4,B5'
    && c2.init === 5 && c2.before === 3 && c2.after === 2 && c2.settled === 3
    && j1.maxSettled === 1 && j2.maxSettled === 1;
  return { ok, detail: [j1, j2] };
}

function main() {
  const checks = [
    ['promisehooks_api_shape_and_lengths', () => safeCheck(checkApiShapeAndLengths)],
    ['ref_chain_sequence_and_stop_unchanged', () => safeCheck(checkRefChainSequenceAndStopUnchanged)],
    ['two_steps_async_counts_and_parent_sum', () => safeCheck(checkTwoStepsAsyncCounts)],
    ['bare_resolve_snapshot_window_counts', () => safeCheck(checkBareResolveSnapshotWindow)],
    ['parent_identity_checked_after_assignment', () => safeCheck(checkParentIdentityAfterAssignment)],
    ['createhook_wrong_onprefix_keys_ignored', () => safeCheck(checkWrongPrefixKeysIgnored)],
    ['createhook_unified_stop_and_empty_hook', () => safeCheck(checkCreateHookUnifiedStopAndEmptyHook)],
    ['unregister_idempotent_returns_undefined', () => safeCheck(checkUnregisterIdempotent)],
    ['partial_subset_and_independent_handles', () => safeCheck(checkSubsetAndIndependentHandles)],
    ['reject_and_thenable_lifecycle_sequences', () => safeCheck(checkRejectAndThenableSequences)],
  ];
  try {
    const results = checks.map(([k, fn]) => {
      const r = fn();
      return { k, ok: r.ok === true, detail: r.detail };
    });
    const bad = results.filter(r => !r.ok);
    if (bad.length > 0 || results.length !== 10) {
      for (const b of bad) {
        process.stderr.write('FAIL ' + b.k + ' ' + JSON.stringify(b.detail) + '\n');
      }
      process.exitCode = 1;
      return;
    }
    process.stdout.write(results.map(r => r.k + '=true').join('\n') + '\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
promisehooks_api_shape_and_lengths=true
ref_chain_sequence_and_stop_unchanged=true
two_steps_async_counts_and_parent_sum=true
bare_resolve_snapshot_window_counts=true
parent_identity_checked_after_assignment=true
createhook_wrong_onprefix_keys_ignored=true
createhook_unified_stop_and_empty_hook=true
unregister_idempotent_returns_undefined=true
partial_subset_and_independent_handles=true
reject_and_thenable_lifecycle_sequences=true
```

![v8.promiseHooks 生命周期观测与注销契约实测 终端实测输出截图](/images/node-v8-promisehooks-lifecycle-unregister-output.png)

先看接口形状与基准序列：`promisehooks_api_shape_and_lengths=true` 确认 v8.promiseHooks 自有属性排序后为 createHook 加四个 onXxx 五个键，length 拼接为 0,1,1,1,1，类型全为 function，旧入口属性类型为 undefined，子进程连续两次 JSON 完全一致。`ref_chain_sequence_and_stop_unchanged=true` 用 WeakMap 序号复现一条 then 链加一次排空：四个注销句柄类型全是 function，快照事件长度 len1 精确为 15，拼接标签精确等于 I1,S1 起始并以 B6 收尾的固定序列，调用全部四个注销函数后再跑一条链并排空，len2 仍为 15。序列开头 I1 后紧跟 S1 是因为根 Promise 同步落定而无自身反应任务，I2、I3、I4 连续出现体现内部派生 Promise 的预创建，B2 后 S2 先于 A2 则符合反应落定先于 after 回调的顺序。

计数与采样窗口由下面两条解释：`two_steps_async_counts_and_parent_sum=true` 对一个内部 await 一次 Promise 的两步 async 函数统计，得到 init 7（带父引用 4、无父引用 3，两者之和恰等于 init）、before 3、after 2、settled 5，快照总长 17 且 afterWithoutBefore 为 False。`bare_resolve_snapshot_window_counts=true` 把场景简到最小——只执行 const p = Promise.resolve(42) 不挂 then，再做一次排空后快照：序列是 I1,S1,I2,I3,I4,S2,B3，counts 里 init 为 4、before 为 1、after 为 0、settled 为 2，且每条 Promise 最多一次 settled。这里 after 为 0 而 before 为 1 不是 bug：末尾的 B3 正是承载我们快照代码的那个 continuation 自身的 before 回调，快照与注销都在它的 after 发生之前执行，所以少一个 after 是确定的采样窗口边界。

`parent_identity_checked_after_assignment=true` 专门验证 init 参数与时机：把创建时的 p 与 parent 引用存下来，等 p1 与 p2 赋值完成并排空注销后再比较，p1 的 init 恰好 1 次且 parent 为 undefined，p2 的 init 恰好 1 次且 parent 严格等于 p1，WeakMap 检查没有任何 Promise 被 init 两次（dupInit 为 0）。`createhook_wrong_onprefix_keys_ignored=true` 反向证明键名坑：同时传入带 on 前缀的四个键（onInit 等）注册进 createHook，执行两条 Promise 链并排空后计数 duringWrong 与 afterWrong 都是 0，而返回的 stop 类型仍是 function、调用返回 undefined，说明拼错键名不会报错只会静默漏观测。

`createhook_unified_stop_and_empty_hook=true` 测批量句柄与空 hook：只传 init 与 settled 两个键时，链后排空累计 count1 为 10，调用 stopAll 的瞬间计数不变（返回 undefined），随后连续跑两条链分别计 count2、count3 仍为 10；无参 createHook() 返回 function，调用返回 undefined 且无副作用。`unregister_idempotent_returns_undefined=true` 证明单独 onInit 句柄的幂等：注销前计数大于 0，两次调用同一注销函数返回值都为 undefined，两次后续 Promise 排空后计数都冻结在初次注销时的数值不变。`partial_subset_and_independent_handles=true` 与 `reject_and_thenable_lifecycle_sequences=true` 收尾：前者在 stopBC 停掉子集后剩余独立 onBefore 只产生 B 事件（停止前事件种类集合为 B,I,S）；后者证明拒绝被 catch 的链得到与成功链完全相同的 15 事件序列与 settled 4，而 Promise.resolve 包 thenable 的场景精确得到 13 长度序列与 5、3、2、3 的四项计数。

## 常见报错与排查对照

下面整理使用 v8.promiseHooks 时最常见的参数校验报错码、配置后静默无回调输出的原因和生命周期计数偏差现象，覆盖键名前缀写错、async 回调被拒、回调内重入创建 Promise 与采样窗口边界等场景，全部来自本机隔离子进程实测，便于在接入埋点时快速排错。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError [ERR_INVALID_ARG_TYPE]（createHook 值非法） | 已知键传了数字、字符串、普通对象或 async 函数值 | 只传普通同步函数，或用 undefined 与 null 表示跳过该键 |
| TypeError [ERR_INVALID_ARG_TYPE]（onXxx 参数非法） | onInit 等单独注册函数收到 null、undefined 或非函数参数 | 显式传入一个普通函数参数，不传参数或传空值不会被忽略 |
| createHook 返回函数但一个事件都没有 | 选项键名误写成 onInit、onBefore 等带 on 前缀的名字被静默忽略 | 改用不带 on 的 init、before、after、settled 四个键名 |
| 钩子触发次数远超预期甚至栈溢出 | 在 hook 回调内部又创建 Promise 或调用 then 引发同步重入 | 回调内只做纯同步计数与 WeakMap 操作，严禁创建或等待 Promise |
| 统计结果里 before 比 after 多 1 | 在未注销钩子前就在 await continuation 内采样，当前 after 尚未触发 | 固定一次排空后同步复制快照并立即注销全部 hook 再读结果 |
| 把 parent 与外层 const 变量比较失败 | init 回调在 Promise 构造同步阶段触发，早于外层变量赋值完成 | 先在回调内保存 p 与 parent 引用，赋值完成并注销后再比较 |
| 父测试进程的钩子计数随其他用例漂移 | 直接在宿主进程注册全局 hook 捕获了测试框架自身 Promise | 所有 hook 放进独立子进程运行，父进程只断言退出码与 JSON |

## 组合器序列、校验不对称与钩子内重入实测

进阶脚本在同样的隔离子进程框架下深入验证十个组合与边界主题，所有子进程都以退出码 0、stderr 空字符串收尾，父进程只做 JSON 与字节比较。第一组验证批量接口与组合器的精确拓扑：createHook 传齐四个回调时与四个独立 onXxx 产生完全相同的事件序列；Promise.all 与 Promise.race 在相同输入下的计数相等但内部落定顺序不同；不 await 的派生 Promise 与同步根 Promise 的窗口计数对比。随后通过回调执行标记精确定位 before 参数对应的是派生 Promise，以及用户回调、settled 与 after 的严格先后位置。

第二组集中测试容易被忽略的参数校验不对称与多实例交互：createHook 对 undefined 与 null 跳过、对非普通函数同步抛带错误码的 TypeError，而四个独立 onXxx 连 null 和 undefined 都不放行；两个同类型 hook 同时注册时计数相同且注销互不干扰。再实测回调内同步创建 Promise 的重入深度（纯同步回调深度 1、限深递归创建 Promise 时深度与递归层数一致）、WeakMap 按 Promise 聚合的生命周期不变量，以及在 settled 或 before 回调内部直接自注销的即时停止效果。最后把同一复合子进程代码用命令行字符串跑两次、写入临时 mjs 文件再跑一次，验证三种执行方式的 stdout 逐字节完全相同。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_pha_'));
const REF_SEQ = 'I1,S1,I2,I3,I4,B2,S2,A2,B3,I5,I6,S3,A3,S5,B6';

function runRaw(args) {
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return r;
}

function runChild(src) {
  const r = runRaw(['--input-type=module', '-e', src]);
  if (r.status !== 0 || r.stderr !== '' || r.error) {
    return { clean: false, status: r.status, stderrLen: (r.stderr || '').length, stdout: r.stdout || '', json: null };
  }
  try {
    return { clean: true, status: r.status, stderrLen: 0, stdout: r.stdout, json: JSON.parse(r.stdout) };
  } catch {
    return { clean: false, status: r.status, stderrLen: 0, stdout: r.stdout, json: null };
  }
}

function lifecycleChild(body) {
  return [
    "import v8 from 'node:v8';",
    'const ids = new WeakMap();',
    'let seq = 0;',
    'const events = [];',
    'const tag = (p) => {',
    '  if (!ids.has(p)) ids.set(p, ++seq);',
    '  return ids.get(p);',
    '};',
    'const stops = [',
    '  v8.promiseHooks.onInit((p, parent) => {',
    '    const pid = parent === undefined ? 0 : (ids.has(parent) ? ids.get(parent) : -1);',
    "    events.push(['I', tag(p), pid]);",
    '  }),',
    "  v8.promiseHooks.onBefore((p) => { events.push(['B', tag(p), 0]); }),",
    "  v8.promiseHooks.onAfter((p) => { events.push(['A', tag(p), 0]); }),",
    "  v8.promiseHooks.onSettled((p) => { events.push(['S', tag(p), 0]); }),",
    '];',
    body,
    'await new Promise(r => setImmediate(r));',
    'const snap = events.map(e => e.slice());',
    'for (const s of stops) s();',
    'const flat = snap.map(e => e[0] + e[1]);',
    'const counts = { init: 0, before: 0, after: 0, settled: 0, withParent: 0, withoutParent: 0 };',
    'const per = new Map();',
    'const lastB = new Set();',
    'let afterWithoutBefore = false;',
    'for (const [t, id, pid] of snap) {',
    "  const k = t === 'I' ? 'init' : t === 'B' ? 'before' : t === 'A' ? 'after' : 'settled';",
    '  counts[k]++;',
    "  if (t === 'I') { if (pid === 0) counts.withoutParent++; else counts.withParent++; }",
    "  if (t === 'B') lastB.add(id);",
    "  if (t === 'A' && !lastB.has(id)) afterWithoutBefore = true;",
    '  if (!per.has(id)) per.set(id, []);',
    '  per.get(id).push(t);',
    '}',
    'let maxSettled = 0;',
    'for (const arr of per.values()) {',
    "  const sc = arr.filter(x => x === 'S').length;",
    '  if (sc > maxSettled) maxSettled = sc;',
    '}',
    'process.stdout.write(JSON.stringify({ len: snap.length, seq: flat.join(\',\'), counts, afterWithoutBefore, maxSettled }) + String.fromCharCode(10));',
  ].join('\n');
}

function safeCheck(fn) {
  try {
    return fn();
  } catch (e) {
    return { ok: false, detail: (e && e.name) || 'ERR' };
  }
}

function checkCreateAll4MatchesIndividual() {
  const src = [
    "import v8 from 'node:v8';",
    'const ids = new WeakMap();',
    'let seq = 0;',
    'const events = [];',
    'const tag = (p) => { if (!ids.has(p)) ids.set(p, ++seq); return ids.get(p); };',
    'const stopAll = v8.promiseHooks.createHook({',
    "  init: (p) => { events.push('I' + tag(p)); },",
    "  before: (p) => { events.push('B' + tag(p)); },",
    "  after: (p) => { events.push('A' + tag(p)); },",
    "  settled: (p) => { events.push('S' + tag(p)); },",
    '});',
    'const stopType = typeof stopAll;',
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const count1 = events.length;',
    'const seq1 = events.join(\',\');',
    'stopAll();',
    'await Promise.resolve(2).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'process.stdout.write(JSON.stringify({ stopType, count1, seq1, frozen: events.length === count1 }));',
  ].join('\n');
  const a = runChild(src);
  const b = runChild(src);
  const j = a.json || {};
  const ok = a.clean && b.clean && j.stopType === 'function' && j.count1 === 15 && j.seq1 === REF_SEQ
    && j.frozen === true && a.stdout === b.stdout;
  return { ok, detail: j };
}

function checkPromiseAllAndRaceSequences() {
  const sAll = lifecycleChild('await Promise.all([Promise.resolve(1), Promise.resolve(2)]);');
  const sRace = lifecycleChild('await Promise.race([Promise.resolve(1), Promise.resolve(2)]);');
  const ra = runChild(sAll);
  const rb = runChild(sRace);
  const matchCounts = (c) => c && c.init === 9 && c.before === 4 && c.after === 3 && c.settled === 7 && c.withParent === 5 && c.withoutParent === 4;
  const ok = ra.clean && rb.clean && ra.json.len === 23 && rb.json.len === 23
    && ra.json.seq === 'I1,S1,I2,S2,I3,I4,I5,I6,I7,B4,S4,A4,B5,S3,S5,A5,B6,I8,I9,S6,A6,S8,B9'
    && rb.json.seq === 'I1,S1,I2,S2,I3,I4,I5,I6,I7,B4,S3,S4,A4,B5,S5,A5,B6,I8,I9,S6,A6,S8,B9'
    && matchCounts(ra.json.counts) && matchCounts(rb.json.counts)
    && ra.json.maxSettled === 1 && rb.json.maxSettled === 1
    && ra.json.afterWithoutBefore === false && rb.json.afterWithoutBefore === false;
  return { ok, detail: [ra.json, rb.json] };
}

function checkThenNoAwaitWindowInvariants() {
  const src = lifecycleChild('const q = Promise.resolve(5).then(v => v * 2);');
  const a = runChild(src);
  const b = runChild(src);
  const j = a.json || {};
  const c = j.counts || {};
  const ok = a.clean && b.clean && j.len === 11
    && j.seq === 'I1,S1,I2,I3,I4,I5,B2,S2,A2,S3,B4'
    && c.init === 5 && c.before === 2 && c.after === 1 && c.settled === 3
    && c.before === c.after + 1 && j.maxSettled === 1 && j.afterWithoutBefore === false
    && a.stdout === b.stdout;
  return { ok, detail: j };
}

function checkBeforeAfterBracketCallbackOrder() {
  const src = [
    "import v8 from 'node:v8';",
    'const order = [];',
    'const stop = v8.promiseHooks.createHook({',
    "  init: (p, parent) => { order.push({ k: 'I', p, parent }); },",
    "  before: (p) => { order.push({ k: 'B', p }); },",
    "  after: (p) => { order.push({ k: 'A', p }); },",
    "  settled: (p) => { order.push({ k: 'S', p }); },",
    '});',
    'const p1 = Promise.resolve(1);',
    "order.push({ k: 'MADE_P1' });",
    'const p2 = p1.then(v => { order.push({ k: \'CB_RUN\' }); return v + 1; });',
    "order.push({ k: 'MADE_P2' });",
    'await p2;',
    'await new Promise(r => setImmediate(r));',
    'stop();',
    "const iMadeP2 = order.findIndex(e => e.k === 'MADE_P2');",
    "const iI2 = order.findIndex(e => e.k === 'I' && e.p === p2);",
    "const iBP2 = order.findIndex(e => e.k === 'B' && e.p === p2);",
    "const iCB = order.findIndex(e => e.k === 'CB_RUN');",
    "const iSP2 = order.findIndex(e => e.k === 'S' && e.p === p2);",
    "const iAP2 = order.findIndex(e => e.k === 'A' && e.p === p2);",
    'const initBeforeAssign = iI2 !== -1 && iI2 < iMadeP2;',
    "const recP2 = order.find(e => e.k === 'I' && e.p === p2);",
    'const parentOk = !!recP2 && recP2.parent === p1;',
    "const bImmediatelyBeforeCb = iCB > 0 && order[iCB - 1].k === 'B' && order[iCB - 1].p === p2;",
    'const orderChainOk = iBP2 !== -1 && iCB !== -1 && iSP2 !== -1 && iAP2 !== -1 && iBP2 < iCB && iCB < iSP2 && iSP2 < iAP2;',
    'process.stdout.write(JSON.stringify({ initBeforeAssign, parentOk, bImmediatelyBeforeCb, orderChainOk }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.initBeforeAssign === true && j.parentOk === true && j.bImmediatelyBeforeCb === true && j.orderChainOk === true;
  return { ok, detail: j };
}

function checkCreateHookValidationMatrix() {
  const src = [
    "import v8 from 'node:v8';",
    'const ph = v8.promiseHooks;',
    'function probeReg(fn) {',
    '  try { const stop = fn(); return { ok: true, stopType: typeof stop, stopFn: stop }; }',
    '  catch (e) { return { ok: false, errName: e && e.name, code: e && e.code }; }',
    '}',
    'const badCreate = [];',
    "for (const v of [123, 'x', {}, async function() {}]) { const r = probeReg(() => ph.createHook({ init: v })); badCreate.push([r.ok, r.errName || '', r.code || '']); }",
    'const badOn = [];',
    'for (const f of [() => ph.onInit(null), () => ph.onInit(), () => ph.onBefore(123), () => ph.onAfter({}), () => ph.onInit(async function() {})]) {',
    '  const r = probeReg(f); badOn.push([r.ok, r.errName || \'\', r.code || \'\']);',
    '}',
    "const nullCreate = probeReg(() => ph.createHook({ init: null, before: null, after: null, settled: null }));",
    'const nullStopRet = nullCreate.ok ? nullCreate.stopFn() : \'FAIL\';',
    'const ev = [];',
    'const st = ph.createHook({ init: () => ev.push(\'I\'), before: undefined, after: undefined, settled: undefined });',
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'st();',
    'const onlyI = ev.length > 0 && ev.every(x => x === \'I\');',
    'let afterWorks = 0;',
    'const st2 = ph.onInit(() => { afterWorks++; });',
    'await Promise.resolve(2);',
    'await new Promise(r => setImmediate(r));',
    'st2();',
    'process.stdout.write(JSON.stringify({ badCreate, badOn, nullCreateOk: nullCreate.ok, nullStopRet, onlyI, afterWorksPos: afterWorks > 0 }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const bc = j.badCreate || [];
  const bo = j.badOn || [];
  const bcOk = bc.length === 4 && bc.every(x => x[0] === false && x[1] === 'TypeError' && x[2] === 'ERR_INVALID_ARG_TYPE');
  const boOk = bo.length === 5 && bo.every(x => x[0] === false && x[1] === 'TypeError' && x[2] === 'ERR_INVALID_ARG_TYPE');
  const ok = a.clean && bcOk && boOk && j.nullCreateOk === true && j.nullStopRet === undefined
    && j.onlyI === true && j.afterWorksPos === true;
  return { ok, detail: j };
}

function checkTwoSameTypeHooksIndependent() {
  const src = [
    "import v8 from 'node:v8';",
    'let c1 = 0, c2 = 0;',
    'const s1 = v8.promiseHooks.onInit(() => { c1++; });',
    'const s2 = v8.promiseHooks.createHook({ init: () => { c2++; } });',
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const snapC1 = c1, snapC2 = c2;',
    'const eqBefore = c1 === c2 && c1 > 0;',
    's1();',
    'await Promise.resolve(2).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const c1Frozen = c1 === snapC1;',
    'const c2Grew = c2 > snapC2;',
    's2();',
    'const snapC2After = c2;',
    'await Promise.resolve(3);',
    'await new Promise(r => setImmediate(r));',
    'process.stdout.write(JSON.stringify({ eqBefore, c1Frozen, c2Grew, c2Frozen: c2 === snapC2After }));',
  ].join('\n');
  const a = runChild(src);
  const j = a.json || {};
  const ok = a.clean && j.eqBefore === true && j.c1Frozen === true && j.c2Grew === true && j.c2Frozen === true;
  return { ok, detail: j };
}

function checkReentrantInitAndBusyGuard() {
  const mk = (capDepth) => [
    "import v8 from 'node:v8';",
    'let depth = 0, depthMax = 0, calls = 0;',
    'const st = v8.promiseHooks.onInit(() => {',
    '  calls++; depth++;',
    '  if (depth > depthMax) depthMax = depth;',
    capDepth > 0 ? `  if (depth < ${capDepth}) Promise.resolve('inner');` : '',
    '  depth--;',
    '});',
    "const target = Promise.resolve('outer');",
    'await target;',
    'await new Promise(r => setImmediate(r));',
    'st();',
    'process.stdout.write(JSON.stringify({ depthMax, callsPos: calls > 0 }));',
  ].join('\n');
  const a = runChild(mk(0));
  const b = runChild(mk(3));
  const ok = a.clean && b.clean && a.json.depthMax === 1 && a.json.callsPos === true
    && b.json.depthMax === 3 && b.json.callsPos === true;
  return { ok, detail: [a.json, b.json] };
}

function checkWeakMapPerPromiseInvariantsAndFrozen() {
  const realSrc = [
    "import v8 from 'node:v8';",
    'const seen = [];',
    'const stats = new WeakMap();',
    'let allInitOnce = true, allArgsObj = true;',
    'const st = [',
    '  v8.promiseHooks.onInit((p) => {',
    "    if (typeof p !== 'object' || p === null) allArgsObj = false;",
    '    if (stats.has(p)) allInitOnce = false;',
    '    stats.set(p, { i: 1, b: 0, a: 0, s: 0 });',
    '    seen.push(p);',
    '  }),',
    '  v8.promiseHooks.onBefore((p) => { const o = stats.get(p); if (o) o.b++; }),',
    '  v8.promiseHooks.onAfter((p) => { const o = stats.get(p); if (o) o.a++; }),',
    '  v8.promiseHooks.onSettled((p) => { const o = stats.get(p); if (o) o.s++; }),',
    '];',
    "await Promise.all([Promise.resolve(1).then(v => v + 1), Promise.reject(new Error('e')).catch(() => 0)]);",
    "await Promise.race([Promise.resolve('a'), Promise.resolve('b')]);",
    'await new Promise(r => setImmediate(r));',
    'for (const s of st) s();',
    'let maxS = 0, allBGeA = true;',
    'for (const p of seen) {',
    '  const o = stats.get(p);',
    '  if (o.s > maxS) maxS = o.s;',
    '  if (o.b < o.a) allBGeA = false;',
    '}',
    'const seenBeforeExtra = seen.length;',
    "await Promise.all([Promise.resolve(9).then(v => v + 1), Promise.resolve(10)]);",
    'await new Promise(r => setImmediate(r));',
    'process.stdout.write(JSON.stringify({ allInitOnce, allArgsObj, maxS, allBGeA, seenCount: seenBeforeExtra, frozenAfterStops: seen.length === seenBeforeExtra }));',
  ].join('\n');
  const a = runChild(realSrc);
  const j = a.json || {};
  const ok = a.clean && j.allInitOnce === true && j.allArgsObj === true && j.maxS === 1
    && j.allBGeA === true && j.seenCount > 0 && j.frozenAfterStops === true;
  return { ok, detail: j };
}

function checkSelfUnregisterInsideCallback() {
  const s1 = [
    "import v8 from 'node:v8';",
    'let cnt = 0;',
    'let stopSelf = null;',
    'stopSelf = v8.promiseHooks.onSettled(() => { cnt++; if (stopSelf) stopSelf(); });',
    'await Promise.resolve(1);',
    'await new Promise(r => setImmediate(r));',
    'const c1 = cnt;',
    'await Promise.resolve(2);',
    'await new Promise(r => setImmediate(r));',
    'const c2 = cnt;',
    'process.stdout.write(JSON.stringify({ c1, c2, frozen: c1 === c2 }));',
  ].join('\n');
  const s2 = [
    "import v8 from 'node:v8';",
    'let total = 0, bCount = 0;',
    'let stopAll = null;',
    'stopAll = v8.promiseHooks.createHook({',
    '  init: () => { total++; },',
    '  before: () => { total++; bCount++; if (stopAll) stopAll(); },',
    '});',
    'await Promise.resolve(1).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'const t1 = total;',
    'await Promise.resolve(2).then(v => v + 1);',
    'await new Promise(r => setImmediate(r));',
    'process.stdout.write(JSON.stringify({ bCount, t1, t2: total, frozen: total === t1 }));',
  ].join('\n');
  const a = runChild(s1);
  const b = runChild(s2);
  const ok = a.clean && b.clean && a.json.c1 === 1 && a.json.c2 === 1 && a.json.frozen === true
    && b.json.bCount === 1 && b.json.t1 >= 1 && b.json.frozen === true;
  return { ok, detail: [a.json, b.json] };
}

function checkMultiChildAndTempFileIdentical() {
  const childBody = lifecycleChild('await Promise.all([Promise.resolve(1).then(v => v + 1), Promise.resolve(2)]);');
  const a = runChild(childBody);
  const b = runChild(childBody);
  const filePath = path.join(tmpDir, 'ph_child_core.mjs');
  fs.writeFileSync(filePath, childBody, { encoding: 'utf8' });
  const rf = runRaw([filePath]);
  const fileClean = rf.status === 0 && rf.stderr === '' && !rf.error;
  const ok = a.clean && b.clean && fileClean
    && a.stdout === b.stdout && a.stdout === rf.stdout
    && a.json && a.json.counts && a.json.counts.init > 0;
  return { ok, detail: [a.stdout.slice(0, 80), rf.status, rf.stderr] };
}

function main() {
  const checks = [
    ['createhook_all4_matches_individual_sequence', () => safeCheck(checkCreateAll4MatchesIndividual)],
    ['promise_all_and_race_exact_sequences', () => safeCheck(checkPromiseAllAndRaceSequences)],
    ['then_no_await_window_counts_invariants', () => safeCheck(checkThenNoAwaitWindowInvariants)],
    ['before_after_bracket_callback_order', () => safeCheck(checkBeforeAfterBracketCallbackOrder)],
    ['createhook_validation_null_undefined_codes', () => safeCheck(checkCreateHookValidationMatrix)],
    ['two_same_type_hooks_independent_stop', () => safeCheck(checkTwoSameTypeHooksIndependent)],
    ['reentrant_oninit_depth_and_busy_guard', () => safeCheck(checkReentrantInitAndBusyGuard)],
    ['weakmap_per_promise_lifecycle_invariants', () => safeCheck(checkWeakMapPerPromiseInvariantsAndFrozen)],
    ['self_unregister_inside_hook_callback', () => safeCheck(checkSelfUnregisterInsideCallback)],
    ['multi_child_and_temp_file_byte_identical', () => safeCheck(checkMultiChildAndTempFileIdentical)],
  ];
  try {
    const results = checks.map(([k, fn]) => {
      const r = fn();
      return { k, ok: r.ok === true, detail: r.detail };
    });
    const bad = results.filter(r => !r.ok);
    if (bad.length > 0 || results.length !== 10) {
      for (const b of bad) {
        process.stderr.write('FAIL ' + b.k + ' ' + JSON.stringify(b.detail) + '\n');
      }
      process.exitCode = 1;
      return;
    }
    process.stdout.write(results.map(r => r.k + '=true').join('\n') + '\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
createhook_all4_matches_individual_sequence=true
promise_all_and_race_exact_sequences=true
then_no_await_window_counts_invariants=true
before_after_bracket_callback_order=true
createhook_validation_null_undefined_codes=true
two_same_type_hooks_independent_stop=true
reentrant_oninit_depth_and_busy_guard=true
weakmap_per_promise_lifecycle_invariants=true
self_unregister_inside_hook_callback=true
multi_child_and_temp_file_byte_identical=true
```

前两条看批量等价与组合器细节：`createhook_all4_matches_individual_sequence=true` 用 createHook 一次传 init、before、after、settled 四个回调跑同一条基准链，得到 count1 为 15、序列与四个独立 onXxx 完全相同的 REF_SEQ、调用统一 stopAll 后计数冻结为 15，两次子进程 stdout 逐字节相同，证明批量接口就是同一组钩子的便捷封装。`promise_all_and_race_exact_sequences=true` 分别对两个已 resolve 的输入测 Promise.all 与 Promise.race：两者四项关键计数完全相同（init 9、before 4、after 3、settled 7，父引用分布 5 与 4，总长 23），但精确事件串不同——all 在 B4 之后先出现 S4、A4 再到 B5 与 S3，而 race 在 B4 之后直接先出现 S3 再 S4、A4。两者 B4 之前都集中出现 I3 到 I7 的多个内部 Promise 创建，说明组合器内部聚合机制会产生比单链更多的预分配 Promise，但每条 Promise 的 settled 仍最多一次。

`then_no_await_window_counts_invariants=true` 测不对派生 Promise 做 await 的场景：只写 const q = Promise.resolve(5).then(...) 再做一次排空，快照长度 11，序列精确为给定标签串，init 5、before 2、after 1、settled 3，同样满足 before 等于 after 加 1 且 afterWithoutBefore 为 False。`before_after_bracket_callback_order=true` 放弃依赖外层变量名的闭包比较，改用事件里保存的 Promise 引用在事后定位索引：p2 的 init 事件位置在 MADE_P2 标记之前、init 的 parent 引用严格等于 p1，并且 B(p2) 紧邻在用户回调 CB_RUN 标记之前，索引顺序严格满足 B(p2) 小于 CB_RUN 小于 S(p2) 小于 A(p2)。这四组位置关系铁证表明 before 的 promise 参数就是 .then 产出的派生 Promise，用户回调在 before 之后运行，settled 因回调内解析结果先落定，after 最后触发。

`createhook_validation_null_undefined_codes=true` 把校验不对称一次测透：createHook 对四个键全给 null 的配置成功返回 function 且调用返回 undefined；已知键给 undefined 时正常跳过且只产生 I 类事件；但 createHook 收到数字 123、字符串 x、普通空对象或 async 函数四种值时，注册调用同步抛错，四项全部捕获为 name 为 TypeError、code 为 ERR_INVALID_ARG_TYPE。而四个单独 onXxx 路径测试 onInit(null)、无参 onInit()、onBefore(123)、onAfter({}) 与 onInit(async 函数)，五项同样全部是 TypeError 加相同错误码——说明 createHook 内部先做了非空跳过，而单独入口直接把参数交给严格校验器，且普通函数校验拒绝 async 函数。捕获完这些预期错误后，子进程再注册正常 onInit 仍能触发，证明进程状态未损坏。`two_same_type_hooks_independent_stop=true` 验证同类型多 hook 共存：onInit 与 createHook 的 init 并行注册时两者触发次数精确相等且大于 0；停掉第一个后第一个计数冻结而第二个继续增长；停掉第二个后第二个计数也冻结，句柄之间完全独立。

后三条聚焦重入、聚合不变量与自注销：`reentrant_oninit_depth_and_busy_guard=true` 测出纯同步计数回调的最大嵌套深度 depthMax 为 1，而在回调里按当前深度小于 3 就同步创建内层 Promise 时 depthMax 精确达到 3——V8 执行 hook 回调时没有屏蔽内层 hook，回调里造 Promise 会原样深度重入。`weakmap_per_promise_lifecycle_invariants=true` 在混合了成功链、被拒绝后捕获的 Promise.all 和 Promise.race 的复杂负载上用 WeakMap 统计每条 Promise：全部只 init 一次、settled 最多一次、每条 Promise 的 before 计数大于等于 after、init 参数全为非空对象；注销全部四个句柄后再跑一批 Promise，seen 记录长度与注销时完全相等。`self_unregister_inside_hook_callback=true` 与 `multi_child_and_temp_file_byte_identical=true` 收尾：onSettled 首次触发即调自身注销函数时精确只执行 1 次（c1 与 c2 都为 1）；createHook 在 before 回调里首次执行就调 stopAll 时 before 计数停在 1 且后续不再增长。最后一项把同一复合子进程源码用 -e 跑两次、写入临时目录 .mjs 文件再用 node 跑文件一次，三次子进程 stdout 逐字节完全一致且 stderr 全空，证明进程隔离观测与模块文件入口同样稳定可复现。

## 注意事项与适用边界

- hook 回调必须是普通同步函数，不要声明为 async 函数；回调内一旦 await 或创建新 Promise 会触发嵌套 hook 造成无限递归甚至栈溢出。
- 生产代码给 Promise 关联元数据请用 WeakMap 而不是普通数组或 Map 长期保存键对象，否则钩子闭包会持续强引用已完成 Promise 阻碍回收。
- 测试统计某个局部场景的精确事件数时，每次都在独立新子进程里做，并固定一次 setImmediate 排空后立即快照和注销，避免前一场景尾部任务混入。
- createHook 键名拼错不会报错，接入团队封装时建议先跑一条最小链断言回调计数大于 0，再接入正式指标管道，防止静默漏采集。

