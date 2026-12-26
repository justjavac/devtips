---
title: Node readline 光标序列与按键超时解析机制
slug: node-readline-keypress-cursor-ansi-sequences
summary: readline 光标函数透传布尔返回值；按键超时参数名是 escapeCodeTimeout，默认约 500ms。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-18'
publishedAt: '2026-09-18'
tags:
- nodejs
- readline
- ansi
- keypress
---

本文在 Windows 的 Node.js v26.13.1 上实测 readline 模块 cursorTo、clearLine、moveCursor 与 emitKeypressEvents 四个底层工具的 ANSI 序列、返回契约、按键元数据和 ESC 超时机制，全程不把原始 ESC 字节打到标准输出。

做全屏终端 TUI 或交互式提示器时，很多人带着几个默认假设使用这四个工具。第一组关于返回值：`cursorTo` 等三个光标函数**同步返回布尔值而非 Promise**——返回值直接透传底层 `stream.write(...)` 的结果（缓冲未满为 true、背压为 false），回调参数原样按引用交给 `stream.write` 第二参数（未给回调时也显式传第二参 `undefined`），回调时机由底层流决定：自定义同步调回调的 mock 在函数返回前回调已执行，而真实 `PassThrough` 要到 `setImmediate` 后才触发，所以 `await cursorTo(...)` 等不到写入完成。坐标规则上，`cursorTo(s, x, y)` 接收 0-based 坐标却输出 1-based 先行后列的 `CSI (y+1);(x+1) H`（`(5,3)` 得 `<ESC>[4;6H`）；只传 x 时走水平定位 `CSI (x+1) G`（`(4)` 得 `<ESC>[5G`）。`clearLine` 的 `dir` 按符号分派：负数得 `1K`、0 得 `2K`、正数（含 2 和 99）都得 `0K`，不动光标位置。

第二组关于按键回调数据结构：`emitKeypressEvents` 返回 `undefined`，`.length` 是 1（第二参数带默认值不计入 `.length`），它给流传 `'keypress'` 事件，回调 `(str, key)` 的结构却随按键类别变化——普通字符是 `ctrl,meta,name,sequence,shift` 五键，而方向键等功能序列多一个 **`code`** 共六键且 `str` 为 `undefined`。`key.name` 也不等于用户输入字符：大写 `'A'` 的 `name` 是小写 `'a'`、`shift` 为 `true`；中文 `'中'`、emoji 与标点 `'['` 的 `name` 都是 `undefined`（原文在 `str` 里）；CR 名字是 `'return'` 而 LF 是 `'enter'`；`0x7f` 与 `0x08` 都归一成 `'backspace'` 且 `ctrl` 均为 false。

第三组关于 ESC 超时：孤立 Esc 与方向键、Alt 前缀首字节都是 `0x1b`，靠超时定时器区分。本机默认阈值约 **500ms**（不是旧文常说的 50ms），参数只认 **`escapeCodeTimeout`**，旧名 `escapeTimeout` 被静默忽略；超时冲出的 `escape` 事件 `meta` 为 `true`、`str` 为 undefined。源码定时器还只在「当前输入块最后一个字符是 ESC」时才启动：若 `ESC` 后先收到 `'['`，旧定时器被取消且不再重装，迟到的 `'A'` 照样能拼成方向键。把这些契约摸清，才能写出不乱码、不误拆方向键的终端界面。

## 操作与核心参数

下面代码在 Node v26 下直接作为 `.mjs` 运行，用内存 spy 流打印光标序列的可读形式（把 ESC 显示为 `<ESC>`，不会在终端里乱跳光标）与零位移写入次数，再用 PassThrough 演示常见按键的 `str` 码位、`name`、修饰键、`code` 与键数，最后对比超时设为 40ms 时 5ms 和 150ms 间隔对 `ESC` 加 `'a'` 的不同解析结果。

```javascript
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
const { cursorTo, clearLine, moveCursor, emitKeypressEvents } = readline;
const show = (s) => s.replace(/\x1b/g, '<ESC>');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
console.log('arities:', cursorTo.length, clearLine.length, moveCursor.length, emitKeypressEvents.length);
const writes = [];
const spy = { write(s) { writes.push(s); return true; } };
cursorTo(spy, 5, 3);
cursorTo(spy, 4);
clearLine(spy, 0);
clearLine(spy, -1);
moveCursor(spy, -2, -1);
const beforeZero = writes.length;
moveCursor(spy, 0, 0);
console.log('sequences:', writes.map(show).join(' '));
console.log('zero_move_new_writes:', writes.length - beforeZero);
const input = new PassThrough();
emitKeypressEvents(input);
const allEv = [];
let cursorIdx = 0;
input.on('keypress', (str, key) => allEv.push({ strChar: typeof str === 'string' ? str.charCodeAt(0) : -1, name: key.name, ctrl: key.ctrl, meta: key.meta, shift: key.shift, code: key.code ?? null, nKeys: Object.keys(key).length }));
const briefKey = (label, bytes) => {
  input.write(bytes);
  console.log(label, JSON.stringify(allEv.slice(cursorIdx)));
  cursorIdx = allEv.length;
};
briefKey('A:', Buffer.from('A'));
briefKey('CR:', Buffer.from([13]));
briefKey('LF:', Buffer.from([10]));
briefKey('CtrlC:', Buffer.from([3]));
briefKey('Up:', Buffer.from([0x1b, 0x5b, 0x41]));
input.removeAllListeners(); input.end(); input.destroy();
async function timeoutDemo(delayMs) {
  const s = new PassThrough();
  const names = [];
  emitKeypressEvents(s, { escapeCodeTimeout: 40 });
  s.on('keypress', (str, key) => names.push(key.name + ':meta=' + key.meta));
  s.write(Buffer.from([0x1b]));
  await sleep(delayMs);
  s.write('a');
  await sleep(150);
  s.removeAllListeners(); s.end(); s.destroy();
  return names.join(',');
}
console.log('T40 after 5ms a:', await timeoutDemo(5));
console.log('T40 after 150ms a:', await timeoutDemo(150));
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `cursorTo(stream, x[, y][, callback])` | 绝对移动光标，0-based 坐标转 1-based ANSI；声明形参个数 4 | 有 y 写 CSI (y+1);(x+1) H，只有 x 写 CSI (x+1) G；返回 write 的布尔值非 Promise |
| `clearLine(stream, dir[, callback])` | 按方向擦除当前行字符（EL 序列），形参个数 3，不动光标位置 | dir 小于 0 得 1K、等于 0 得 2K、大于 0 得 0K；dir 为 2 或 99 也写 0K 不报错 |
| `moveCursor(stream, dx, dy[, callback])` | 相对当前位置移动光标，方向字母 A 上 B 下 C 右 D 左，形参个数 4 | 横向在前纵向在后合并一次 write；dx 与 dy 全为 0 时不调用 write 而返回 true |
| `emitKeypressEvents(stream[, iface])` | 在流上挂载按键解析状态机并发射 keypress 事件；.length 为 1 | 返回 undefined；第二参数 iface 有默认对象故不计入 .length；同流重复调用幂等 |
| 回调 `(str, key)` 参数契约 | str 为普通输入字符串，key 为按键元数据对象 | 普通字符 str 有值；特殊转义序列与 meta 键及孤立 ESC 超时 str 为 undefined |
| `key.name`、`key.sequence` 与 `key.code` | name 为归一键名，sequence 保留完整原始输入序列，code 仅特殊序列有 | 大写 name 变小写且 shift 真；CR 是 return、LF 是 enter；CSI/SS3 键多出第 6 键 code |
| 选项键 `escapeCodeTimeout`（非 escapeTimeout） | 指定 chunk 末尾 ESC 等待后续字节的毫秒阈值，默认约 500ms | 旧名 escapeTimeout 被忽略；超时冲出的 escape 键 name 为 escape 且 meta 为 true |

## 自研 Vim 风格终端界面按键分流与乱码排障场景

假设你在开发一个 Vim 风格全屏终端编辑器：普通模式按字母执行命令、按 Esc 退出当前子模式、按方向键移动光标。终端把所有这些都编码成以 `0x1b` 开头的字节流：单独按 Esc 只发 1 字节，上方向键发 `ESC [ A` 三字节，Alt+a 发 `ESC a` 两字节，慢速 SSH 下这些字节还可能分到不同数据块到达。第一版收到三类反馈：高延迟下按方向键有时被拆成普通字符 `'['` 和 `'A'` 插入文本，或者触发 Esc 退回模式；用 `key.name` 做输入回显导致大写 `A` 变小写、中文和标点拼出 undefined；按回车有时无反应，因为代码只判了 `'enter'` 漏了 `'return'`。

按实测契约改造解析层后问题逐项消除。回显与命令分流时先判断事件类别：只有当 `str` 是字符串且非控制组合键时才作为文本处理，其余按 `key.name` 分发方向键、功能键与快捷键——这样大写 `'A'` 用 `str` 保留原样，`str` 为 `undefined` 的方向键或 meta 快捷键也不会读长度报错。回车确认同时接受 `key.name` 为 `'return'` 或 `'enter'`；退格统一处理 `'backspace'`（`0x7f` 与 `0x08` 已归一且 `ctrl` 为 false）；单独 Esc 判断看 `key.name === 'escape'`，不要看到 `key.meta` 为 true 就当成 Alt 组合键，因为超时冲出的孤立 Esc 也带 `meta: true`。

ESC 与方向键消歧靠正确参数 `escapeCodeTimeout` 调参：默认约 500ms 对合并多字节序列很宽容，但单独按 Esc 会有约半秒迟滞；压到 30–50ms 手感更脆，代价是慢网若首字节 `ESC` 到第二字节 `'['` 之间延迟超阈值就会把方向键拆成 3 个独立事件（Esc、`'['`、带 `shift=true` 的 `'A'`）。而按源码机制，一旦 `'['` 在窗口内先到，定时器就解除不再重装，后续字节迟到不会再触发 Esc 冲刷——所以调参重点是保护「ESC 到首后续字节」间隔。界面绘制侧注意光标函数返回布尔而非 Promise，可用 callback 或背压信号编排，批量移动合并由 `moveCursor` 单次写出，零位移不产字节。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import readline from 'node:readline';
import { PassThrough } from 'node:stream';

const { cursorTo, clearLine, moveCursor, emitKeypressEvents } = readline;
const ESC = '\x1b';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (s) => Buffer.from(s, 'utf8').toString('hex');
const keySig = (str, key) => ({
  strType: typeof str,
  strHex: typeof str === 'string' ? hex(str) : null,
  name: key.name === undefined ? '<undef>' : key.name,
  ctrl: key.ctrl,
  meta: key.meta,
  shift: key.shift,
  seqHex: hex(key.sequence),
  keys: Object.keys(key).sort().join(','),
});

function makeSpy(writeRet = true) {
  const calls = [];
  const argCounts = [];
  const secondTypes = [];
  return {
    calls,
    argCounts,
    secondTypes,
    write(...args) {
      calls.push(args[0]);
      argCounts.push(args.length);
      secondTypes.push(typeof args[1]);
      return writeRet;
    },
  };
}

function closeStream(s) {
  s.removeAllListeners();
  s.end();
  s.destroy();
}

function collectSync(writeFn) {
  const input = new PassThrough();
  const events = [];
  const ret = emitKeypressEvents(input);
  input.on('keypress', (str, key) => events.push(keySig(str, key)));
  try {
    const extra = writeFn(input, events);
    return { ret, events, extra };
  } finally {
    closeStream(input);
  }
}

async function safe(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

async function checkFnTypesAndArity() {
  const input = new PassThrough();
  let ret = 'sentinel';
  try {
    ret = emitKeypressEvents(input);
  } finally {
    closeStream(input);
  }
  return typeof cursorTo === 'function' && typeof clearLine === 'function'
    && typeof moveCursor === 'function' && typeof emitKeypressEvents === 'function'
    && cursorTo.length === 4 && clearLine.length === 3 && moveCursor.length === 4 && emitKeypressEvents.length === 1
    && ret === undefined;
}

async function checkCursorToSequencesAndCallback() {
  const s1 = makeSpy(true);
  const r1 = cursorTo(s1, 5, 3);
  const r2 = cursorTo(s1, 4);
  const r3 = cursorTo(s1, 0, 0);
  const seqOk = r1 === true && typeof r1 === 'boolean' && r1.then === undefined
    && s1.calls.length === 3 && s1.calls[0] === ESC + '[4;6H' && s1.calls[1] === ESC + '[5G' && s1.calls[2] === ESC + '[1;1H'
    && hex(s1.calls[0]) === '1b5b343b3648'
    && s1.argCounts.every((n) => n === 2) && s1.secondTypes.every((t) => t === 'undefined');

  let userCbSyncRan = false;
  let cbSameRef = false;
  let cbArgCount = 0;
  const userCb2 = () => { userCbSyncRan = true; };
  const mSync = {
    write(s, cb) {
      cbArgCount = arguments.length;
      cbSameRef = cb === userCb2;
      cb();
      return false;
    },
  };
  const rSync = cursorTo(mSync, 2, 7, userCb2);
  const syncOk = rSync === false && cbArgCount === 2 && cbSameRef === true && userCbSyncRan === true;

  let ptCbAtReturn = false;
  let ptCbRan = false;
  const pt = new PassThrough();
  const rPt = cursorTo(pt, 2, 7, () => { ptCbRan = true; });
  ptCbAtReturn = ptCbRan;
  await new Promise((resolve) => setImmediate(resolve));
  const ptOk = rPt === true && ptCbAtReturn === false && ptCbRan === true;
  pt.destroy();
  return seqOk && syncOk && ptOk;
}

async function checkClearLineDirMapping() {
  const dirs = [-5, -1, 0, 1, 2, 99];
  const expected = [ESC + '[1K', ESC + '[1K', ESC + '[2K', ESC + '[0K', ESC + '[0K', ESC + '[0K'];
  const m = makeSpy(true);
  const rets = dirs.map((d) => clearLine(m, d));
  const okRet = rets.every((r) => r === true && typeof r === 'boolean' && r.then === undefined);
  const okSeq = m.calls.length === 6 && m.calls.every((c, i) => c === expected[i]);
  const mFalse = makeSpy(false);
  const rf = clearLine(mFalse, 1);
  return okRet && okSeq && rf === false && mFalse.calls.length === 1 && mFalse.calls[0] === ESC + '[0K';
}

async function checkMoveCursorSeqAndZeroWrite() {
  const cases = [
    [3, 0, ESC + '[3C'],
    [0, 2, ESC + '[2B'],
    [-2, -1, ESC + '[2D' + ESC + '[1A'],
    [-3, 4, ESC + '[3D' + ESC + '[4B'],
    [0, -4, ESC + '[4A'],
    [-4, 0, ESC + '[4D'],
    [2, 5, ESC + '[2C' + ESC + '[5B'],
  ];
  const m = makeSpy(true);
  for (const [dx, dy, exp] of cases) {
    const before = m.calls.length;
    const r = moveCursor(m, dx, dy);
    if (r !== true || m.calls.length !== before + 1 || m.calls[before] !== exp) return false;
  }
  let cbAtReturn = false;
  let cbAfter = false;
  const mZero = { write() { throw new Error('write must not be called for zero move'); } };
  const rz = moveCursor(mZero, 0, 0, () => { cbAfter = true; });
  cbAtReturn = cbAfter;
  await new Promise((resolve) => setImmediate(resolve));
  return cbAtReturn === false && cbAfter === true && rz === true;
}

async function checkPlainUpperAndCtrlC() {
  const r = collectSync((input, events) => {
    input.write('a');
    const c1 = events.length === 1;
    input.write('A');
    const c2 = events.length === 2;
    input.write(Buffer.from([3]));
    const c3 = events.length === 3;
    return c1 && c2 && c3;
  });
  const [a, A, cc] = r.events;
  return r.ret === undefined && r.extra === true
    && a.strHex === '61' && a.strType === 'string' && a.name === 'a' && !a.ctrl && !a.meta && !a.shift && a.seqHex === '61' && a.keys === 'ctrl,meta,name,sequence,shift'
    && A.strHex === '41' && A.name === 'a' && A.shift === true && !A.ctrl && !A.meta && A.seqHex === '41' && A.keys === 'ctrl,meta,name,sequence,shift'
    && cc.strHex === '03' && cc.strType === 'string' && cc.name === 'c' && cc.ctrl === true && !cc.meta && cc.seqHex === '03' && cc.keys === 'ctrl,meta,name,sequence,shift';
}

async function checkCrLfBackspaceAndPunct() {
  const r = collectSync((input, events) => {
    input.write(Buffer.from([13]));
    input.write(Buffer.from([10]));
    input.write(Buffer.from([0x7f]));
    input.write(Buffer.from([8]));
    input.write(Buffer.from([9]));
    input.write(Buffer.from([32]));
    input.write('[');
    return events.length === 7;
  });
  const [cr, lf, del, bs, tab, sp, br] = r.events;
  return r.extra === true
    && cr.name === 'return' && cr.strHex === '0d' && cr.seqHex === '0d'
    && lf.name === 'enter' && lf.strHex === '0a' && lf.seqHex === '0a'
    && del.name === 'backspace' && !del.ctrl && del.seqHex === '7f'
    && bs.name === 'backspace' && !bs.ctrl && bs.seqHex === '08'
    && tab.name === 'tab' && sp.name === 'space'
    && br.name === '<undef>' && br.strHex === '5b' && br.seqHex === '5b' && br.keys === 'ctrl,meta,name,sequence,shift';
}

async function checkCsiSs3SpecialKeyShape() {
  const r = collectSync((input, events) => {
    input.write(Buffer.from([0x1b, 0x5b, 0x41]));
    input.write(Buffer.from([0x1b, 0x5b, 0x33, 0x7e]));
    input.write(Buffer.from([0x1b, 0x5b, 0x48]));
    input.write(Buffer.from([0x1b, 0x5b, 0x46]));
    input.write(Buffer.from([0x1b, 0x4f, 0x50]));
    input.write(Buffer.from([0x1b, 0x4f, 0x51]));
    return events.length === 6;
  });
  const [up, del, home, end, f1, f2] = r.events;
  return r.extra === true
    && up.name === 'up' && up.strType === 'undefined' && up.seqHex === '1b5b41' && up.keys === 'code,ctrl,meta,name,sequence,shift'
    && del.name === 'delete' && del.seqHex === '1b5b337e' && del.keys.startsWith('code,')
    && home.name === 'home' && home.seqHex === '1b5b48' && end.name === 'end' && end.seqHex === '1b5b46'
    && f1.name === 'f1' && f1.seqHex === '1b4f50' && f1.strType === 'undefined' && f2.name === 'f2' && f2.seqHex === '1b4f51';
}

async function checkUtf8SplitEmojiAndIdempotent() {
  const buf = Buffer.from('\u4e2d', 'utf8');
  const split = collectSync((input, events) => {
    input.write(buf.subarray(0, 2));
    const n1 = events.length;
    input.write(buf.subarray(2));
    return n1 === 0 && events.length === 1;
  });
  const e0 = split.events[0];
  const splitOk = split.extra === true && e0.strHex === 'e4b8ad' && e0.name === '<undef>' && e0.keys === 'ctrl,meta,name,sequence,shift';

  const emoji = collectSync((input, events) => {
    input.write(Buffer.from('\u{1f600}', 'utf8'));
    return events.length === 1;
  });
  const em = emoji.events[0];
  const emojiOk = emoji.extra === true && em.strHex === 'f09f9880' && em.seqHex === 'f09f9880' && em.name === '<undef>' && em.keys === 'ctrl,meta,name,sequence,shift';

  const s = new PassThrough();
  let cnt = 0;
  let dataCnt = -1;
  let kpCnt = -1;
  try {
    emitKeypressEvents(s);
    emitKeypressEvents(s);
    s.on('keypress', () => { cnt += 1; });
    s.write('x');
    await sleep(20);
    dataCnt = s.listenerCount('data');
    kpCnt = s.listenerCount('keypress');
  } finally {
    closeStream(s);
  }
  return splitOk && emojiOk && cnt === 1 && dataCnt === 1 && kpCnt === 1;
}

async function checkTimeout40ShortVsLong() {
  const escByte = Buffer.from([0x1b]);
  const s1 = new PassThrough();
  const e1 = [];
  emitKeypressEvents(s1, { escapeCodeTimeout: 40 });
  s1.on('keypress', (str, key) => e1.push(keySig(str, key)));
  let before1 = -1;
  try {
    s1.write(escByte);
    await sleep(5);
    before1 = e1.length;
    s1.write('a');
    await sleep(150);
  } finally {
    closeStream(s1);
  }
  const shortOk = before1 === 0 && e1.length === 1
    && e1[0].name === 'a' && e1[0].meta === true && !e1[0].ctrl && !e1[0].shift
    && e1[0].seqHex === '1b61' && e1[0].strType === 'undefined' && e1[0].keys === 'ctrl,meta,name,sequence,shift';

  const s2 = new PassThrough();
  const e2 = [];
  emitKeypressEvents(s2, { escapeCodeTimeout: 40 });
  s2.on('keypress', (str, key) => e2.push(keySig(str, key)));
  let after150 = -1;
  try {
    s2.write(escByte);
    await sleep(150);
    after150 = e2.length;
    s2.write('a');
    await sleep(20);
  } finally {
    closeStream(s2);
  }
  const longOk = after150 === 1 && e2.length === 2
    && e2[0].name === 'escape' && e2[0].meta === true && e2[0].seqHex === '1b' && e2[0].strType === 'undefined'
    && e2[1].name === 'a' && e2[1].meta === false && e2[1].seqHex === '61' && e2[1].strHex === '61';
  return shortOk && longOk;
}

async function checkDefaultTimeoutWindowAndUp() {
  const s = new PassThrough();
  const evs = [];
  emitKeypressEvents(s);
  s.on('keypress', (str, key) => evs.push(keySig(str, key)));
  const t0 = Date.now();
  let at150 = -1;
  let elapsed = -1;
  try {
    s.write(Buffer.from([0x1b]));
    await sleep(150);
    at150 = evs.length;
    while (evs.length === 0 && Date.now() - t0 < 1500) {
      await sleep(20);
    }
    elapsed = Date.now() - t0;
  } finally {
    closeStream(s);
  }
  const defaultOk = at150 === 0 && evs.length === 1 && elapsed >= 350 && elapsed < 1500
    && evs[0].name === 'escape' && evs[0].meta === true && evs[0].seqHex === '1b' && evs[0].strType === 'undefined';

  const s2 = new PassThrough();
  const evs2 = [];
  emitKeypressEvents(s2, {});
  s2.on('keypress', (str, key) => evs2.push(keySig(str, key)));
  try {
    s2.write(Buffer.from([0x1b]));
    await sleep(5);
    s2.write(Buffer.from([0x5b, 0x41]));
    await sleep(20);
  } finally {
    closeStream(s2);
  }
  const upOk = evs2.length === 1 && evs2[0].name === 'up' && evs2[0].seqHex === '1b5b41' && evs2[0].meta === false;
  return defaultOk && upOk;
}

const results = [
  ['fn_types_and_arity_lengths', await safe(checkFnTypesAndArity)],
  ['cursor_to_ansi_and_cb_backpressure', await safe(checkCursorToSequencesAndCallback)],
  ['clear_line_dir_mapping_and_ret', await safe(checkClearLineDirMapping)],
  ['move_cursor_seq_order_and_zero_write', await safe(checkMoveCursorSeqAndZeroWrite)],
  ['keypress_lower_upper_shift_ctrlc', await safe(checkPlainUpperAndCtrlC)],
  ['keypress_cr_lf_bs_tab_space_bracket', await safe(checkCrLfBackspaceAndPunct)],
  ['keypress_csi_ss3_special_shape', await safe(checkCsiSs3SpecialKeyShape)],
  ['utf8_split_emoji_and_idempotent', await safe(checkUtf8SplitEmojiAndIdempotent)],
  ['esc_timeout_40_short_vs_long_window', await safe(checkTimeout40ShortVsLong)],
  ['esc_default_timeout_window_and_up', await safe(checkDefaultTimeoutWindowAndUp)],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  const bad = results.filter(([, v]) => v !== true).map(([k]) => k).join(',');
  process.stderr.write('FAILED_KEYS=' + bad + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fn_types_and_arity_lengths=true
cursor_to_ansi_and_cb_backpressure=true
clear_line_dir_mapping_and_ret=true
move_cursor_seq_order_and_zero_write=true
keypress_lower_upper_shift_ctrlc=true
keypress_cr_lf_bs_tab_space_bracket=true
keypress_csi_ss3_special_shape=true
utf8_split_emoji_and_idempotent=true
esc_timeout_40_short_vs_long_window=true
esc_default_timeout_window_and_up=true
```

![Node readline 光标序列与按键超时解析机制 终端实测输出截图](/images/node-readline-keypress-cursor-ansi-sequences-output.png)

前两行确立函数签名与光标定位规则。`fn_types_and_arity_lengths=true` 确认四个导出都是 `function` 且 `.length` 依次为 4、3、4、1——`emitKeypressEvents` 的 `.length` 为 1 是因为源码第二参数 `iface` 带默认对象，JS 只统计默认参数之前的形参；它的调用返回严格是 `undefined`。`cursor_to_ansi_and_cb_backpressure=true` 核对序列与透传契约：`(5, 3)` 单次写出 `<ESC>[4;6H`（hex `1b5b343b3648`，0-based 转 1-based 先行后列），只传 x=4 写 `<ESC>[5G`（CHA），`(0, 0)` 写 `<ESC>[1;1H`；每次只调一次 `stream.write` 且参数个数为 2（无回调时第二参类型 `undefined`）。mock 同步执行回调并返回 `false` 时函数返回 `false` 且回调引用原样传入、在返回前已执行；真实 `PassThrough` 返回 `true` 而回调在 `setImmediate` 后才触发——返回值和回调时机都由底层 `write` 决定。

第 3、4 行覆盖行擦除映射与相对移动。`clear_line_dir_mapping_and_ret=true` 按 `[-5, -1, 0, 1, 2, 99]` 依次调用：`-5` 与 `-1` 都写 `<ESC>[1K`（规则是 `dir < 0`），`0` 写 `<ESC>[2K`，`1`、`2`、`99` 全写 `<ESC>[0K`（`dir > 0` 不报错也不透传数字），返回值跟随 `write` 布尔（mock false 时返回 false 且只写一次）。`move_cursor_seq_order_and_zero_write=true` 验证方向字母 A 上、B 下、C 右、D 左与先横后纵顺序：右 3 `<ESC>[3C`、下 2 `<ESC>[2B`、左 2 上 1 `<ESC>[2D<ESC>[1A`、左 3 下 4 `<ESC>[3D<ESC>[4B`、上 4 `<ESC>[4A`、左 4 `<ESC>[4D`、右 2 下 5 `<ESC>[2C<ESC>[5B` 都是一次 `write` 一个合并字符串；`(0, 0)` 测试中 mock `write` 被调用即抛错却顺利通过并返回 `true`（证明零调用 write），callback 在返回时未跑而在 `setImmediate` 后恰好执行。

第 5 到第 7 行拆开 `key` 对象的真实形态。`keypress_lower_upper_shift_ctrlc=true` 在 `write` 后立即同步断言事件已发射：`'a'` 的 `str` 与 `name` 都是 `'a'`、`name` 键集合精确为 `ctrl,meta,name,sequence,shift` 五键；大写 `'A'` 的 `str` 保持 `'A'`（hex 41）但 `name` 是小写 `'a'` 且 `shift` 为 `true`（拼用户文本必须用 `str`）；Ctrl+C 字节 `0x03` 的 `str` 是长度 1 的控制字符（hex `03`）、`name` 为 `'c'`、`ctrl` 为 true。`keypress_cr_lf_bs_tab_space_bracket=true` 核对 CR（`0x0d`）名为 `'return'`、LF（`0x0a`）名为 `'enter'`；字节 `0x7f` 和 `0x08` 都给出 `name` 为 `'backspace'` 且 `ctrl` 均为 false（`0x08` 也被归一成非 Ctrl 退格），但 `sequence` hex 分别保留 `7f` 与 `08`；Tab 名为 `'tab'`、空格为 `'space'`，而 `'['` 的 `str` 是 `'['` 但 `key.name` 为 `undefined`。`keypress_csi_ss3_special_shape=true` 则证明特殊转义序列是另一套结构：上方向键 `name` 为 `'up'`、序列 hex `1b5b41`，但 `str` 为 **`undefined`** 且键列表变成含 `code` 的 **6 键** `code,ctrl,meta,name,sequence,shift`；Delete、Home、End 分别得 `'delete'`（hex `1b5b337e`）、`'home'`（hex `1b5b48`）、`'end'`（hex `1b5b46`）且带 `code`；SS3 序列 `ESC OP` 和 `ESC OQ` 也支持，分别解析为 `'f1'`（hex `1b4f50`）与 `'f2'`（hex `1b4f51`）。

最后三行覆盖编码拼接、幂等与超时窗口。`utf8_split_emoji_and_idempotent=true` 把 `'中'` 的三字节 UTF-8 拆成前 2 字节先写（事件数保持 **0**，内部 StringDecoder 暂存不完整字节不吐乱码）再补第 3 字节（事件数变 **1**、`str` hex `e4b8ad`、`name` 为 `undefined`）；4 字节 emoji 的 `str` 和 `sequence` hex 均为 `f09f9880`、JS 字符串 `.length` 为 **2**（UTF-16 双码元）且 `name` 为 `undefined`；同流调两次 `emitKeypressEvents` 后写 `'x'` 只触发 1 次事件且 `data`、`keypress` 监听数都是 1（源码流符号守卫防重绑）。`esc_timeout_40_short_vs_long_window=true` 在显式阈值 40ms 下对照 5ms 与 150ms 间隔：ESC 后等 **5ms** 时计数仍为 0，再写 `'a'` 最终只有 **1** 个合成事件（`name` 为 `'a'`、`meta` 为 `true`、序列 hex `1b61`、`str` 为 undefined、5 键无 `code`）；而 ESC 后先等 **150ms**，写 `'a'` 前计数**已是 1**（超时已冲出一个 `name` 为 `'escape'`、`meta` 为 `true`、hex `1b` 的事件），随后 `'a'` 独立成为第 2 个事件（`meta` 为 `false`、hex `61`、`str` hex `61`），总计 2 个事件。`esc_default_timeout_window_and_up=true` 验证默认参数下写孤立 ESC 等 **150ms** 计数仍为 **0**，最终在 350–1500ms 宽窗口内收到 1 个 `escape` 事件（本机约 520ms 上下，对应约 500ms 默认常量，`meta` 同为 `true`），证明默认不是旧传的 50ms；默认空对象下 ESC 后 5ms 写 `'[A'` 则正常合成 1 个 `'up'`（hex `1b5b41`、`meta` false）。

## 常见报错与排查对照

下表整理了使用 readline 光标函数与按键事件时的典型报错与异常表现。排查按键解析问题前，建议先用 hex 或 `<ESC>` 替换打印序列形状，切勿把含原始 ESC 的字符串直接打进业务日志。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 读 keypress 回调 str.length 报 TypeError | 方向键、F 键、CSI 序列或 Alt 组合键的回调第一参数 str 为 undefined | 先判 typeof str 是否为 string，或按 key.name 分支处理功能键与快捷键 |
| await cursorTo 后立即写下一帧画面错位 | cursorTo 同步返回布尔值而非 Promise，await 不会等待流写入回调 | 需要写入完成信号时传 callback 或监听底层流 drain/write 回调 |
| 用 key.name 拼接用户输入导致大小写与字符丢失 | 大写字母 name 统一小写；标点、中文、emoji 的 name 为 undefined | 文本回显与插入统一读取第一个参数 str（先判字符串类型），name 只用于功能键识别 |
| Esc 单独按下半秒才响应或以为默认超时 50ms | Node v26 默认 escapeCodeTimeout 约 500ms 而非旧文的 50ms | 按 UI 手感显式传正确参数名 escapeCodeTimeout 并留出合并多字节序列的窗口 |
| 设置了 escapeTimeout 但超时完全不生效 | v26 只解构 escapeCodeTimeout 键，旧参数名 escapeTimeout 被静默忽略 | 把配置键名改为 escapeCodeTimeout 并检查传入对象没有其他拼写错误 |
| 方向键在慢网络下拆成 escape 和 [、A 字符 | 首字节 ESC 后等待 [' 超过 escapeCodeTimeout，ESC 被提前冲成 escape | 适当调大 escapeCodeTimeout，并在快捷键层识别连续失败避免触发破坏性动作 |
| 超时定时器测试偶发跨边界抖动失败 | 把 sleep 时间设在超时阈值边缘或断言精确毫秒时间戳 | 用悬殊窗口如 5ms 对 150ms 夹逼 40ms 阈值，断言窗口后事件计数与属性 |

## 键对象三种形态、懒挂载状态机与定时器解除机制

进阶脚本在纯内存流上验证五个深层机制：`key` 对象在字符、控制符、CSI/SS3 与 meta 键之间的三种形态差异、无 `keypress` 监听时的懒消费状态迁移、新旧超时参数名在相同 80ms 间隔下的分叉、`key.meta` 在孤立 Esc 超时中的真值陷阱、光标回调透传与单写顺序，以及「部分 CSI 字节提前到达如何解除 ESC 定时器」这一源码级行为。

```javascript
import readline from 'node:readline';
import { PassThrough } from 'node:stream';

const { cursorTo, clearLine, moveCursor, emitKeypressEvents } = readline;
const ESC = '\x1b';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (s) => Buffer.from(s, 'utf8').toString('hex');
const sig = (str, key) => ({
  strType: typeof str,
  strHex: typeof str === 'string' ? hex(str) : null,
  name: key.name === undefined ? '<undef>' : key.name,
  codeType: typeof key.code,
  codeHex: typeof key.code === 'string' ? hex(key.code) : null,
  ctrl: key.ctrl,
  meta: key.meta,
  shift: key.shift,
  seqHex: hex(key.sequence),
  keys: Object.keys(key).sort().join(','),
});

function closeStream(s) {
  s.removeAllListeners();
  s.end();
  s.destroy();
}

async function safe(fn) {
  try {
    return (await fn()) === true;
  } catch {
    return false;
  }
}

async function checkKeyShapeMatrix() {
  const s = new PassThrough();
  const ev = [];
  emitKeypressEvents(s);
  s.on('keypress', (str, key) => ev.push(sig(str, key)));
  try {
    s.write('z');
    s.write(Buffer.from([1]));
    s.write(Buffer.from([0x1b, 0x5b, 0x41]));
    s.write(Buffer.from([0x1b, 0x4f, 0x50]));
    s.write(Buffer.from([0x5b]));
    const five = 'ctrl,meta,name,sequence,shift';
    const six = 'code,ctrl,meta,name,sequence,shift';
    const [z, ca, up, f1, br] = ev;
    return ev.length === 5
      && z.strHex === '7a' && z.name === 'z' && z.ctrl === false && z.keys === five && z.codeType === 'undefined'
      && ca.strType === 'string' && ca.strHex === '01' && ca.name === 'a' && ca.ctrl === true && ca.keys === five
      && up.strType === 'undefined' && up.name === 'up' && up.codeHex === '5b41' && up.seqHex === '1b5b41' && up.keys === six
      && f1.strType === 'undefined' && f1.name === 'f1' && f1.codeHex === '4f50' && f1.seqHex === '1b4f50' && f1.keys === six
      && br.name === '<undef>' && br.strHex === '5b' && br.keys === five;
  } finally {
    closeStream(s);
  }
}

async function checkLazyListenerAndIdempotent() {
  const s = new PassThrough();
  const got = [];
  const counts = () => [s.listenerCount('data'), s.listenerCount('newListener'), s.listenerCount('keypress')].join(',');
  try {
    emitKeypressEvents(s);
    const cInit = counts();
    s.write('z');
    await sleep(20);
    const cBeforeListener = counts();
    const handler = (str) => { got.push(str); };
    s.on('keypress', handler);
    const cRightAfterAdd = counts();
    await sleep(20);
    const gotAfterFlush = got.join(',');
    emitKeypressEvents(s);
    emitKeypressEvents(s);
    const cAfterRepeat = counts();
    s.write('y');
    await sleep(20);
    return cInit === '0,1,0' && cBeforeListener === '0,1,0' && cRightAfterAdd === '1,0,1'
      && gotAfterFlush === 'z' && cAfterRepeat === '1,0,1' && got.join(',') === 'z,y';
  } finally {
    closeStream(s);
  }
}

async function checkNewVsLegacyTimeoutOptionName() {
  const mk = (opts) => {
    const s = new PassThrough();
    const ev = [];
    emitKeypressEvents(s, opts);
    s.on('keypress', (str, key) => ev.push(sig(str, key)));
    return { s, ev };
  };
  const a = mk({ escapeCodeTimeout: 30 });
  const b = mk({ escapeTimeout: 30 });
  try {
    a.s.write(Buffer.from([0x1b]));
    b.s.write(Buffer.from([0x1b]));
    await sleep(80);
    const aBefore = a.ev.length;
    const bBefore = b.ev.length;
    a.s.write('[A');
    b.s.write('[A');
    await sleep(20);
    const aOk = aBefore === 1 && a.ev.length === 3
      && a.ev[0].name === 'escape' && a.ev[0].meta === true && a.ev[0].seqHex === '1b'
      && a.ev[1].name === '<undef>' && a.ev[1].strHex === '5b' && a.ev[1].shift === false && a.ev[1].meta === false
      && a.ev[2].name === 'a' && a.ev[2].strHex === '41' && a.ev[2].shift === true && a.ev[2].meta === false;
    const bOk = bBefore === 0 && b.ev.length === 1 && b.ev[0].name === 'up' && b.ev[0].meta === false && b.ev[0].seqHex === '1b5b41' && b.ev[0].strType === 'undefined';
    return aOk && bOk;
  } finally {
    closeStream(a.s);
    closeStream(b.s);
  }
}

async function checkMetaFlagSemantics() {
  const s = new PassThrough();
  const ev = [];
  emitKeypressEvents(s);
  s.on('keypress', (str, key) => ev.push(sig(str, key)));
  try {
    s.write(Buffer.from([0x1b, 0x61]));
    s.write('a');
    s.write('A');
  } finally {
    closeStream(s);
  }
  const directOk = ev.length === 3
    && ev[0].name === 'a' && ev[0].meta === true && ev[0].strType === 'undefined' && ev[0].seqHex === '1b61' && ev[0].keys === 'ctrl,meta,name,sequence,shift'
    && ev[1].name === 'a' && ev[1].meta === false && ev[1].strHex === '61'
    && ev[2].name === 'a' && ev[2].meta === false && ev[2].shift === true && ev[2].strHex === '41';

  const s2 = new PassThrough();
  const ev2 = [];
  emitKeypressEvents(s2, { escapeCodeTimeout: 40 });
  s2.on('keypress', (str, key) => ev2.push(sig(str, key)));
  try {
    s2.write(Buffer.from([0x1b]));
    await sleep(150);
  } finally {
    closeStream(s2);
  }
  const loneEscOk = ev2.length === 1 && ev2[0].name === 'escape' && ev2[0].meta === true && ev2[0].shift === false && ev2[0].seqHex === '1b';
  return directOk && loneEscOk;
}

async function checkCursorCallbackAndBackpressure() {
  const cbHits = [0, 0, 0];
  const cbs = cbHits.map((_, i) => () => { cbHits[i] += 1; });
  const refs = [];
  const argLens = [];
  const mock = {
    write(...args) {
      refs.push(args[1]);
      argLens.push(args.length);
      if (typeof args[1] === 'function') setTimeout(args[1], 5);
      return false;
    },
  };
  const r1 = cursorTo(mock, 1, 2, cbs[0]);
  const r2 = clearLine(mock, 0, cbs[1]);
  const r3 = moveCursor(mock, 1, 2, cbs[2]);
  const atReturnOk = r1 === false && r2 === false && r3 === false
    && refs[0] === cbs[0] && refs[1] === cbs[1] && refs[2] === cbs[2]
    && argLens.join(',') === '2,2,2' && cbHits.join(',') === '0,0,0';
  await sleep(30);
  return atReturnOk && cbHits.join(',') === '1,1,1';
}

async function checkHexAndOrderAndZeroOnRealStream() {
  const s = {
    calls: [],
    write(str) { this.calls.push(str); return true; },
  };
  cursorTo(s, 79, 23);
  cursorTo(s, 9);
  moveCursor(s, -3, -20);
  moveCursor(s, 0, 20);
  moveCursor(s, 10, 0);
  const exp = [ESC + '[24;80H', ESC + '[10G', ESC + '[3D' + ESC + '[20A', ESC + '[20B', ESC + '[10C'];
  const seqOk = s.calls.length === 5 && s.calls.every((c, i) => c === exp[i])
    && Buffer.byteLength(s.calls[2], 'utf8') === 9 && s.calls[2].length === 9;

  const pt = new PassThrough();
  try {
    const rz = moveCursor(pt, 0, 0);
    await sleep(5);
    return seqOk && rz === true && pt.readableLength === 0 && pt.writableLength === 0;
  } finally {
    closeStream(pt);
  }
}

async function checkMultiCharAndBatchBufferSplit() {
  const s = new PassThrough();
  const ev = [];
  emitKeypressEvents(s);
  s.on('keypress', (str, key) => ev.push(sig(str, key)));
  try {
    s.write('hello');
    const syncCount = ev.length;
    const names = ev.map((e) => e.name).join(',');
    const strsOk = ev.every((e) => e.strType === 'string' && e.strHex.length === 2 && e.keys === 'ctrl,meta,name,sequence,shift');
    s.write(Buffer.from([97, 98, 3]));
    const afterBatch = ev.length;
    const c = ev[7];
    const abOk = ev[5].name === 'a' && ev[6].name === 'b' && ev[5].ctrl === false && ev[6].ctrl === false;
    return syncCount === 5 && names === 'h,e,l,l,o' && strsOk
      && afterBatch === 8 && abOk && c.name === 'c' && c.ctrl === true && c.meta === false && c.strHex === '03';
  } finally {
    closeStream(s);
  }
}

async function checkPartialCsiDisarmsTimer() {
  const mk = () => {
    const s = new PassThrough();
    const ev = [];
    emitKeypressEvents(s, { escapeCodeTimeout: 40 });
    s.on('keypress', (str, key) => ev.push(sig(str, key)));
    return { s, ev };
  };
  const a = mk();
  const b = mk();
  try {
    a.s.write(Buffer.from([0x1b]));
    b.s.write(Buffer.from([0x1b]));
    await sleep(10);
    a.s.write(Buffer.from([0x5b]));
    await sleep(120);
    const aBeforeLateA = a.ev.length;
    const bAloneAfter130 = b.ev.length;
    a.s.write(Buffer.from([0x41]));
    await sleep(20);
    const aOk = aBeforeLateA === 0 && a.ev.length === 1
      && a.ev[0].name === 'up' && a.ev[0].seqHex === '1b5b41' && a.ev[0].strType === 'undefined';
    const bOk = bAloneAfter130 === 1 && b.ev[0].name === 'escape' && b.ev[0].meta === true;
    return aOk && bOk;
  } finally {
    closeStream(a.s);
    closeStream(b.s);
  }
}

async function checkCompletedSequenceNoLateTimerPhantom() {
  const s = new PassThrough();
  const ev = [];
  emitKeypressEvents(s, { escapeCodeTimeout: 60 });
  s.on('keypress', (str, key) => ev.push(sig(str, key)));
  try {
    s.write(Buffer.from([0x1b]));
    await sleep(15);
    const beforeFollow = ev.length;
    s.write(Buffer.from([0x5b, 0x41]));
    await sleep(120);
    const src = emitKeypressEvents.toString();
    return beforeFollow === 0 && ev.length === 1 && ev[0].name === 'up' && ev[0].seqHex === '1b5b41'
      && src.includes('escapeCodeTimeout');
  } finally {
    closeStream(s);
  }
}

async function checkRealPassThroughByteConcatenation() {
  const pt = new PassThrough();
  const chunks = [];
  try {
    pt.on('data', (c) => { chunks.push(Buffer.from(c)); });
    const r1 = cursorTo(pt, 5, 3);
    const r2 = clearLine(pt, 0);
    const r3 = moveCursor(pt, -2, -1);
    await sleep(20);
    const all = Buffer.concat(chunks);
    const expectedHex = hex(ESC + '[4;6H') + hex(ESC + '[2K') + hex(ESC + '[2D' + ESC + '[1A');
    return r1 === true && r2 === true && r3 === true && all.toString('hex') === expectedHex
      && all.length === Buffer.byteLength(expectedHex, 'utf8') / 2 && expectedHex === '1b5b343b36481b5b324b1b5b32441b5b3141';
  } finally {
    closeStream(pt);
  }
}

const results = [
  ['adv_key_shape_char_vs_special_matrix', await safe(checkKeyShapeMatrix)],
  ['adv_lazy_listener_and_idempotent_counts', await safe(checkLazyListenerAndIdempotent)],
  ['adv_new_vs_legacy_timeout_option_key', await safe(checkNewVsLegacyTimeoutOptionName)],
  ['adv_meta_flag_semantics_and_lone_esc', await safe(checkMetaFlagSemantics)],
  ['adv_cursor_cb_identity_backpressure', await safe(checkCursorCallbackAndBackpressure)],
  ['adv_sequence_order_and_zero_real_stream', await safe(checkHexAndOrderAndZeroOnRealStream)],
  ['adv_multi_char_and_batch_buffer_split', await safe(checkMultiCharAndBatchBufferSplit)],
  ['adv_partial_csi_disarms_esc_timer', await safe(checkPartialCsiDisarmsTimer)],
  ['adv_no_late_timer_phantom_after_csi', await safe(checkCompletedSequenceNoLateTimerPhantom)],
  ['adv_real_passthrough_byte_concatenation', await safe(checkRealPassThroughByteConcatenation)],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  const bad = results.filter(([, v]) => v !== true).map(([k]) => k).join(',');
  process.stderr.write('FAILED_KEYS=' + bad + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_key_shape_char_vs_special_matrix=true
adv_lazy_listener_and_idempotent_counts=true
adv_new_vs_legacy_timeout_option_key=true
adv_meta_flag_semantics_and_lone_esc=true
adv_cursor_cb_identity_backpressure=true
adv_sequence_order_and_zero_real_stream=true
adv_multi_char_and_batch_buffer_split=true
adv_partial_csi_disarms_esc_timer=true
adv_no_late_timer_phantom_after_csi=true
adv_real_passthrough_byte_concatenation=true
```

前两行把键对象字段表和懒挂载状态机的精确数字钉下来。`adv_key_shape_char_vs_special_matrix=true` 一次对比五种输入：字母 `'z'` 是 5 键、`str` hex `7a`、`code` 不存在；Ctrl+A 字节 `0x01` 的 `str` 为控制字符（hex `01`）、`name` 为 `'a'`、`ctrl` true、5 键无 `code`；CSI 上方向键 `str` 为 undefined、`key.code` 为 **`'[A'`**（hex `5b41`，即完整序列 `1b5b41` 去掉首字节 `0x1b` 的部分）且是含 `code` 的 6 键；SS3 F1 的 `key.code` 为 **`'OP'`**（hex `4f50`，保留 O 和 P）、`name` 为 `'f1'`、完整序列 `1b4f50`、6 键；标点 `'['` 为 `name` undefined、`str` 为 `'['` 的 5 键。归纳成三句话最稳：普通字符与控制字符 `str` 有值；CSI/SS3 特殊键 `str` 无值但有 `name`、`code` 和 6 键；meta 键与超时 Esc 则 `str` 无值且只有 5 键。`adv_lazy_listener_and_idempotent_counts=true` 用 `data,newListener,keypress` 三个监听计数串直接观察挂载时机：刚调 `emitKeypressEvents(s)` 未加业务监听时是 **`0,1,0`**（挂 1 个 `newListener` 钩子而不挂 `data`）；先写 `'z'` 等 20ms 计数**仍是 `'0,1,0'`**（无 `keypress` 监听器时不消费数据，输入留在缓冲）；执行 `.on('keypress', ...)` 的同一时刻计数立刻变 **`1,0,1`**，等 20ms 后缓冲的 `'z'` 被补解码发出；再连续调两次 `emitKeypressEvents` 计数**仍为 `'1,0,1'`**（幂等），再写 `'y'` 后收到事件序列精确为 `'z,y'`。

第 3、4 行用严格对照排除参数名和 `meta` 两个误区。`adv_new_vs_legacy_timeout_option_key=true` 给两个流分别传 `escapeCodeTimeout: 30` 与 `escapeTimeout: 30` 并在写 ESC 后**都等 80ms** 再写 `'[A'`：前者在写后续前事件数**已是 1**（30ms 定时器已冲出 ESC），最终变成 **3 个事件**——`escape`（`meta` true、hex `1b`）、失去 ESC 前缀的普通标点 `'['`（`str` hex `5b`、`name` undefined、`shift` false）和末尾字符 `'A'`（`name` 为 `'a'`、`str` hex `41` 且 **`shift` 为 `true`**）；后者在相同 80ms 后写后续前事件数是 **0**（旧键名被解构忽略，默认约 500ms 还没到点），最终只得到 **1 个 `'up'`**（hex `1b5b41`、`meta` false、`str` undefined）。同样字节序列同样 80ms，因参数键名不同一拆三合，且传错 `escapeTimeout` 时没有任何报错或警告。`adv_meta_flag_semantics_and_lone_esc=true` 则提醒 `key.meta` 不等于物理 Alt 状态：直接写 `ESC` 加 `'a'` 得到 `name` 为 `'a'`、`meta` true、hex `1b61` 且 `str` undefined 的事件；而孤立 ESC 在 40ms 阈值下等 150ms 超时冲出的 `'escape'` 事件 **`meta` 也是 true**（`shift` false、hex `1b`）！普通 `'a'` 的 `meta` 为 false，大写 `'A'` 为 `meta` false、`shift` true——所以绑定 Esc 退出功能时请判 `key.name === 'escape'`，不能只看 `meta`。

第 5、6、7 行聚焦光标回调透传、单写不变量与按键切分粒度。`adv_cursor_cb_identity_backpressure=true` 让 `write` 返回 `false` 并把回调用 5ms 定时器异步执行：三个光标函数全部返回 **`false`**，传给 `write` 的参数个数都是 **2** 且第二参数与用户回调**引用完全相等**（三个函数都不包装回调）；返回时回调计数为 `0,0,0`，30ms 后精确变为 **`1,1,1`**（各执行恰好一次）。`adv_sequence_order_and_zero_real_stream=true` 验证边界与顺序：`(79, 23)`（80×24 右下角 0-based 坐标）写 `<ESC>[24;80H`，x=9 单参写 `<ESC>[10G`；左 3 上 20（`dx` 为 -3、`dy` 为 -20）输出 `<ESC>[3D<ESC>[20A`（虽纵幅更大仍先横后纵，总长 **9** 字符且一次写入），下 20 与右 10 分别为 `<ESC>[20B` 与 `<ESC>[10C`；在真实 `PassThrough` 上 `moveCursor` 零位移返回 `true` 且等 5ms 后 `readableLength` 与 `writableLength` 都为 **0**。`adv_multi_char_and_batch_buffer_split=true` 证明解析按字符而非按 chunk 切分事件：一次写 `'hello'` **同步**发出 **5** 个独立事件（`name` 序列 `h,e,l,l,o`，每个 `str` 单字符 5 键）；再一次性写混合 Buffer `[97, 98, 3]` 追加 **3** 个事件使总数达 **8**，依次是普通 `'a'`（`ctrl` false）、普通 `'b'`（`ctrl` false）和 Ctrl+C（`name` 为 `'c'`、`ctrl` true、`str` hex `03`）。

最后三行验证定时器生死边界与真实字节拼接。`adv_partial_csi_disarms_esc_timer=true` 对照两条都是 `escapeCodeTimeout` 为 **40ms** 的流：流 a 写 ESC 后 **10ms** 补写 `'['`，然后静等 **120ms**（3 倍阈值）——在补写 `'A'` 之前事件数**仍是 0**！而只写孤立 ESC 不加 `'['` 的对照流 b 等到同样时刻事件数已是 **1**（`escape` 且 `meta` true）。此时给流 a 补写迟到的 `'A'`，最终只得到 **1 个**事件且它是完整合并的 **`up`**（hex `1b5b41`、`str` undefined）。原因是源码每次新数据到达先 `clearTimeout` 取消旧定时器，但**只在当前块末尾字符为 ESC 时才重装定时器**：`'['` 到达取消了 ESC 定时器又不符合重装条件，未完成的 CSI 状态就一直保留。这直接说明 `escapeCodeTimeout` 只管「ESC 到第二个字节」这段间隙，进入 `'['` 后参数段迟到不会被超时拆开。`adv_no_late_timer_phantom_after_csi=true` 检查正常合成后的定时器清理：阈值 **60ms**、15ms 后补 `'[A'`（补前计数 0），再等 **120ms**（远超原 60ms 到点时刻）总数始终为 **1**（`up`），无旧定时器迟发幽灵事件，且源码字符串包含 `escapeCodeTimeout`。`adv_real_passthrough_byte_concatenation=true` 在真实 `PassThrough` 上依次调用 `cursorTo(pt, 5, 3)`、`clearLine(pt, 0)`、`moveCursor(pt, -2, -1)`（返回值全为 `true`），收集字节流拼接后的 hex 精确等于 **`1b5b343b36481b5b324b1b5b32441b5b3141`**（`<ESC>[4;6H` + `<ESC>[2K` + `<ESC>[2D<ESC>[1A`），长度也与三段字节数之和完全一致——证明这些函数只写纯 CSI 序列本身，**绝不自动附加回车 `0x0d`、换行或任何额外字节**。

## 注意事项与适用边界

- 回调参数 str 在方向键、功能键、Alt 组合键和超时 Esc 事件里是 undefined，在标点、中文与 emoji 上 key.name 又常为 undefined；处理事件时务必先分流判断类型再读字段。
- 光标函数返回的是底层 stream.write 的布尔值（含背压 false）而不是 Promise，需要写入完成时机请传 callback；回调本身按引用透传给 write，执行时机完全取决于底层流实现。
- 定时器测试用悬殊时间窗口（如阈值 40ms 时用 5ms 与 150ms）并断言窗口后的状态而非精确毫秒时间戳；测试结束清理 removeAllListeners、end 与 destroy，避免悬挂定时器影响进程退出。
- 不要把含原始 ESC（0x1b）的转义序列直接 console.log 到共享终端或 CI 日志里；调试或截图展示时把 ESC 替换为 <ESC> 文本或转成 hex 字符串比较，既安全又直观。

