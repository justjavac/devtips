---
title: Node readv/writev：position 游标与短读边界实测
slug: node-fspromises-filehandle-readv-writev-position
summary: 实测 readv/writev 返回对象与 position 游标差异。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-08'
publishedAt: '2026-08-08'
tags:
- nodejs
- fs
- filehandle
- readv
- buffer
---

本篇实测 Node.js 文件向量 I/O 的三个入口族：`FileHandle` 实例上的 `readv`、`writev`，同步版 `fs.readvSync`、`fs.writevSync`，以及回调式 `fs.readv`、`fs.writev` 的存在性，全部测试在 Windows Node.js v26.13.1 上用临时目录自造自删文件完成，句柄均在 `finally` 中关闭，多轮输出逐字节一致。

先划清边界：这里的 `readv`/`writev` 是对文件句柄传入 Buffer 数组做分散读与聚集写，和 `Writable` 流内部 cork 批处理的 `_writev` 不是同一层接口。返回值形状因同步异步而异：异步实例方法 resolve `{ bytesRead, buffers }` 或 `{ bytesWritten, buffers }` 对象，同步方法直接返回原始 `number`；`.length` 上实例方法均为 `2`（形参 `buffers`、`position`），同步版均为 `3`（多出最前面的数字 `fd`）。返回对象里的 `buffers` 与传入数组是同一引用，读写直接落在这些 Buffer 底层字节里。

`position` 对内部游标的影响是核心考点：省略或传 `null` 时从当前内部位置读写并**推进**游标；传非负整数（含 `0`）时定位读写且**不推进**游标。例如从位置 2 读走 10 字节后再无位置读仍读到文件开头 `'0123'`，说明内部游标没动。写方向同理：位置 2 写 `'XY'` 是就地覆盖成 `'abXYefgh'`（长度仍是 8），不挤后尾部也不改游标。另外源码里向量方法只把非数字 position 归为 `null`，不像单 buffer `read` 那样调用 `validatePosition` 做下界校验，因此字符串 `'5'` 会按当前位置读写，而 Windows 下更负的整数位置行为反常。

向量缓冲本身有三条实用边界。第一按数组顺序先填满前一个 Buffer 再填下一个；没填满的尾部保留原有字节不清零，所以短读必须按 `bytesRead` 截取有效前缀拼接，不能直接 `Buffer.concat` 整个数组。第二向量里允许有零长度空 Buffer（贡献 0 字节），但空向量数组不对称：`readv([])` 报系统错误码 `EINVAL` 而 `writev([])` 成功返回写入 `0`。第三参数必须是元素为 `ArrayBufferView`（`Buffer`、`Uint8Array` 视图等）的数组：裸传一个 Buffer 会报 `TypeError` `ERR_INVALID_ARG_TYPE`，传 `subarray` 子视图时只读写视图自身的字节范围。

## 操作与核心参数

下面的 `coreCode` 是标准 ESM，自建临时目录并在所有 FileHandle 与数字 fd 经 `finally` 关闭后递归清理目录（Windows 句柄未关会导致删目录失败）。前四行演示写契约：三个含零长度空 Buffer 的向量写出 `8` 字节且返回的 `buffers` 与原数组同一引用（`sameRef=true`），键为 `buffers,bytesWritten`；位置 2 写 `'XY'` 覆盖出 `abXYefgh` 且长度仍是 `8`；同步 `writevSync` 在 0 写 `'ZZ'` 直接返回 `number` 值 `2`，文件变成 `ZZXYefgh`。

中间两行演示分散读与游标不动：位置 2 用 4 字节加 6 字节缓冲读出 `2345` 和 `6789AB`（键为 `buffers,bytesRead`）后，紧接着无位置读 4 字节打印出 `0123` 而不是后续片段——内部游标仍停在 0。倒数第二行验证空向量不对称：`readv([])` 捕获错误码 `EINVAL`，`writev([])` 返回 `bytesWritten` 为 `0`。末行 `tmp_cleaned=true` 确认临时目录已清空。

```javascript
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bf_core_rv_'));
try {
  const p = path.join(td, 'vec.bin');
  const fw = await fsp.open(p, 'w+');
  try {
    const arr = [Buffer.from('abc'), Buffer.from('defgh'), Buffer.alloc(0)];
    const w = await fw.writev(arr);
    console.log('writev keys=' + Object.keys(w).sort().join(',') + ' bytes=' + w.bytesWritten + ' sameRef=' + (w.buffers === arr));
    await fw.writev([Buffer.from('XY')], 2);
    console.log('writev_pos2 content=' + fs.readFileSync(p).toString('utf8') + ' size=' + fs.statSync(p).size);
  } finally { await fw.close(); }
  const sfd = fs.openSync(p, 'r+');
  try {
    const n = fs.writevSync(sfd, [Buffer.from('ZZ')], 0);
    console.log('writevSync retType=' + typeof n + ' n=' + n + ' content=' + fs.readFileSync(p).toString('utf8'));
  } finally { fs.closeSync(sfd); }
  fs.writeFileSync(p, '0123456789AB');
  const fr = await fsp.open(p, 'r');
  try {
    const b1 = Buffer.alloc(4, 0x2e), b2 = Buffer.alloc(6, 0x2e);
    const r = await fr.readv([b1, b2], 2);
    console.log('readv keys=' + Object.keys(r).sort().join(',') + ' b1=' + b1.toString() + ' b2=' + b2.toString());
    const nx = Buffer.alloc(4, 0x2e);
    await fr.readv([nx]);
    console.log('after_pos2_next_read=' + nx.toString());
  } finally { await fr.close(); }
  const fh = await fsp.open(p, 'r');
  try {
    let emptyReadErr = 'NONE';
    try { await fh.readv([]); } catch (e) { emptyReadErr = String(e.code); }
    const ew = await fh.writev([]);
    console.log('empty_vectors readvErr=' + emptyReadErr + ' writevBytes=' + ew.bytesWritten);
  } finally { await fh.close(); }
  assert.equal(fs.readvSync.length, 3);
  assert.equal(fs.writevSync.length, 3);
} finally { fs.rmSync(td, { recursive: true, force: true }); }
console.log('tmp_cleaned=' + !fs.existsSync(td));
```

| 实测行为与边界 | 契约与类型 | 实测行为与边界 |
|---|---|---|
| 函数存在性与 `.length` 元数据 | `fh.readv`/`writev` 声明形参 `(buffers, position)`；同步版多首个 `fd` 形参 | 实例方法 `.length` 均为 2，`fs.readvSync.length` 与 `fs.writevSync.length` 均为 3；回调式 `fs.readv`/`fs.writev` typeof 均为 `function` |
| `fh.writev(buffers[, position])` | Promise resolve 普通对象 `{ bytesWritten, buffers }` | `Object.keys` 排序为 `buffers,bytesWritten`；`bytesWritten` 为实际写入总字节数；返回的 `buffers` 与传入数组引用相等 |
| `fs.writevSync(fd, buffers[, position])` | 同步调用，直接返回原始 `number`（本次写入字节数） | 写 2 字节返回数值 `2`（`typeof` 为 `number`），不是对象；同样支持显式 `position` 就地覆盖 |
| `fh.readv(buffers[, position])` 与 `fs.readvSync` | 异步 resolve `{ bytesRead, buffers }`；同步返回 `number` 读字节数 | 读满两个缓冲分别填 `'2345'`/`'6789AB'`；同步 pos 5 读 5 字节填 `567` 与 `89`；到 EOF 返回 `bytesRead` 为 `0` 不抛错 |
| `position` 为省略、`null`、非数字 | `null`/省略走当前内部位置并推进；源码把非 number 统一赋为 `null` | 字符串 `'5'` 或布尔 `true` 也按当前位置读写（不从文件偏移 5 开始）并推进内部偏移；显式写后再无位置写接在当前偏移后 |
| `position` 为非负整数（含 `0`） | 定位 I/O，不改变句柄内部当前读写位置 | pos 2 读 10 字节后再无位置读仍从 0 得 `'0123'`；pos 0 读 `'01'` 后再无位置读又读 `'01'`；写 pos 2 是覆盖不改文件总长 |
| 负 `position`（Windows 实测） | JS 层无 `validatePosition` 拦截，原样传底层；仅 `-1` 表现同 null | `-1` 用当前位置并推进；`-2` 从当前位置读但**不推进**内部偏移（读两次都读到同样前缀），`-3` 在 Windows 报系统 `EINVAL`——生产代码只传非负整数或 null |
| `buffers` 元素类型与空元素/空数组 | `validateBufferArray` 要求参数为数组且元素为 `ArrayBufferView` | 直接传 Buffer 或元素为字符串均抛 `TypeError` `ERR_INVALID_ARG_TYPE`；子视图只读写其视图范围；向量内空 Buffer 合法贡献 0 字节 |
| `readv([])` 与 `writev([])` 空数组 | `writev` 在 JS 层有长度 0 提前返回；`readv` 无提前返回直传底层 | `readv([])` reject `Error` 且 `code` 为 `EINVAL`（非参数 TypeError）；`writev([])` resolve `bytesWritten` 为 0 |
| 部分读/短读与有效字节截取 | 只写入实际读到的前 `bytesRead` 个字节，未读满尾部保持 Buffer 原字节 | 4 字节 `'abcd'` 读入 `[3B, 5B]` 得 sa='abc'、sb[0]='d'、`sb[1]` 仍是哨兵 `0x2e`；须按 `bytesRead` 用 `subarray` 逐段截取拼接 |

## 二进制日志帧批量读写与偏移回填场景

设想你在写一个本地二进制日志工具：每帧由固定头部、载荷和校验尾三段 Buffer 组成，写完一帧后还要把全局序号回填到文件头固定偏移。用 `fh.writev([header, payload, trailer])` 一次就能把三段不连续内存按序写到文件，再用返回的 `bytesWritten` 核对落盘总字节。回填序号时调 `writev([seqBuf], 0)` 会就地覆盖头部前几个字节且不挪动内部写游标——紧接着无 `position` 写下一帧仍从文件末尾游标追加。但若误把循环追加写成传 `null` 或传固定位置混用，要清楚 `null`/省略会从当前游标写并推进它，显式数字位置才是不动游标的定位写。

读方向解析文件头时，常用两个不同尺寸的缓冲分别接魔数与元数据字段，一次 `readv` 分散读入。最容易踩的是短读尾部：文件只剩 4 字节 `'abcd'` 而你准备了 3B 和 5B 缓冲时，第二缓冲只有第 0 字节变成 `'d'`，后面字节仍是初始化哨兵 `0x2e`。解析器若直接 `Buffer.concat(buffers)` 就会把这 4 个旧字节当数据解析，造成帧错位。正确做法是维护剩余字节 `remaining = bytesRead`，从头对每个缓冲取 `take = Math.min(remaining, buf.byteLength)` 切片 `subarray(0, take)` 并递减 `remaining`，收集完再拼接。本文的 `collectBytes` 小函数已在脚本里验证还原 `'abcd'`、`'defghijkl'` 以及 `bytesRead` 为 0 时的空结果。

批量边界和句柄共用也要立规矩。聚合写队列攒批可能攒出空数组：`writev([])` 返回 `bytesWritten` 为 `0`（根本没去写盘），同风格 `readv([])` 却会 reject `EINVAL`——所以读写循环顶部统一加 `if (buffers.length === 0)` 短路跳过最稳。另外若通过 `fh.fd` 把同步 `fs.readvSync` 和异步 `fh.readv` 混在同一个描述符上用，传 `null` 或省略 position 时两者推进的是**同一个**内核文件偏移（进阶脚本用 `'678'->'012'->'34'->'56'` 链实测验证）。因此多个并发任务若共用一个 FileHandle，定位读务必各自传显式非负 `position`（互不挪游标），或各自独立打开句柄。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function collectBytes(buffers, bytesRead) {
  const parts = [];
  let remaining = bytesRead;
  for (const b of buffers) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, b.byteLength);
    if (take > 0) parts.push(b.subarray(0, take));
    remaining -= take;
  }
  return Buffer.concat(parts, bytesRead);
}

const results = [];
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bf_rv_basic_'));

try {
  const pWrite = path.join(td, 'vec_write.bin');
  const fhW = await fsp.open(pWrite, 'w+');
  try {
    const okTypes = (
      typeof fs.readvSync === 'function' && typeof fs.writevSync === 'function' &&
      typeof fs.readv === 'function' && typeof fs.writev === 'function' &&
      typeof fhW.readv === 'function' && typeof fhW.writev === 'function' &&
      fhW.readv.length === 2 && fhW.writev.length === 2 &&
      fs.readvSync.length === 3 && fs.writevSync.length === 3
    );
    results.push(['api_presence_and_function_arity', okTypes]);

    const wArr = [Buffer.from('abc'), Buffer.from('defgh'), Buffer.alloc(0)];
    const wres = await fhW.writev(wArr);
    results.push(['async_writev_result_and_ref',
      wres.bytesWritten === 8 &&
      Object.keys(wres).sort().join(',') === 'buffers,bytesWritten' &&
      wres.buffers === wArr && wres.buffers.length === 3 &&
      fs.readFileSync(pWrite).toString('hex') === '6162636465666768'
    ]);

    const wres2 = await fhW.writev([Buffer.from('XY')], 2);
    results.push(['writev_position_overwrite_no_extend',
      wres2.bytesWritten === 2 &&
      fs.readFileSync(pWrite).toString('utf8') === 'abXYefgh' &&
      fs.statSync(pWrite).size === 8
    ]);
  } finally {
    await fhW.close();
  }

  const fdS = fs.openSync(pWrite, 'r+');
  try {
    const sLen = fs.writevSync(fdS, [Buffer.from('ZZ')], 0);
    results.push(['writev_sync_returns_number',
      typeof sLen === 'number' && sLen === 2 && fs.readFileSync(pWrite).toString('utf8') === 'ZZXYefgh'
    ]);
  } finally {
    fs.closeSync(fdS);
  }

  const pRead = path.join(td, 'vec_read.bin');
  fs.writeFileSync(pRead, Buffer.from('0123456789AB', 'utf8'));
  const fhR = await fsp.open(pRead, 'r');
  try {
    const r1 = Buffer.alloc(4, 0x2e);
    const r2 = Buffer.alloc(6, 0x2e);
    const rArr = [r1, r2];
    const rres = await fhR.readv(rArr, 2);
    results.push(['readv_scatter_and_ref',
      rres.bytesRead === 10 &&
      Object.keys(rres).sort().join(',') === 'buffers,bytesRead' &&
      rres.buffers === rArr &&
      r1.toString('utf8') === '2345' && r2.toString('utf8') === '6789AB'
    ]);

    const nextB = Buffer.alloc(4, 0x2e);
    const rNext = await fhR.readv([nextB]);
    const bigB = Buffer.alloc(20, 0x2e);
    const rEnd = await fhR.readv([bigB]);
    const rZero = await fhR.readv([bigB]);
    results.push(['readv_pos_keeps_offset_then_eof',
      rNext.bytesRead === 4 && nextB.toString('utf8') === '0123' &&
      rEnd.bytesRead === 8 && bigB.subarray(0, rEnd.bytesRead).toString('utf8') === '456789AB' &&
      bigB[8] === 0x2e && rZero.bytesRead === 0
    ]);
  } finally {
    await fhR.close();
  }

  const fhZ = await fsp.open(pRead, 'r');
  try {
    const z1 = Buffer.alloc(2, 0x2e);
    await fhZ.readv([z1], 0);
    const z2 = Buffer.alloc(2, 0x2e);
    const zr2 = await fhZ.readv([z2]);
    results.push(['readv_pos_zero_does_not_advance',
      z1.toString('utf8') === '01' && z2.toString('utf8') === '01' && zr2.bytesRead === 2
    ]);
  } finally {
    await fhZ.close();
  }

  const fdR = fs.openSync(pRead, 'r');
  try {
    const syncBuf1 = Buffer.alloc(3, 0x2e);
    const syncBuf2 = Buffer.alloc(2, 0x2e);
    const sBr = fs.readvSync(fdR, [syncBuf1, syncBuf2], 5);
    const pNullBuf = Buffer.alloc(3, 0x2e);
    const sNull = fs.readvSync(fdR, [pNullBuf], null);
    const pOmitBuf = Buffer.alloc(4, 0x2e);
    const sOmit = fs.readvSync(fdR, [pOmitBuf]);
    results.push(['sync_readv_pos_null_omit_chain',
      typeof sBr === 'number' && sBr === 5 &&
      syncBuf1.toString('utf8') === '567' && syncBuf2.toString('utf8') === '89' &&
      sNull === 3 && pNullBuf.toString('utf8') === '012' &&
      sOmit === 4 && pOmitBuf.toString('utf8') === '3456'
    ]);
  } finally {
    fs.closeSync(fdR);
  }

  const pShort = path.join(td, 'short4.bin');
  fs.writeFileSync(pShort, Buffer.from('abcd', 'utf8'));
  const fhS = await fsp.open(pShort, 'r');
  try {
    const sa = Buffer.alloc(3, 0x2e);
    const sb = Buffer.alloc(5, 0x2e);
    const rsShort = await fhS.readv([sa, sb]);
    const joined = collectBytes(rsShort.buffers, rsShort.bytesRead).toString('utf8');
    results.push(['partial_fill_sentinel_and_collector',
      rsShort.bytesRead === 4 && sa.toString('utf8') === 'abc' &&
      sb[0] === 0x64 && sb[1] === 0x2e && joined === 'abcd' &&
      Buffer.concat([sa, sb]).length === 8
    ]);
  } finally {
    await fhS.close();
  }

  const pEmpty = path.join(td, 'w_empty.bin');
  const fhEw = await fsp.open(pEmpty, 'w+');
  let readEmptyCode = '';
  let readEmptyCtor = '';
  let ewOk = false;
  try {
    try {
      await fhEw.readv([]);
    } catch (e) {
      readEmptyCode = String(e.code);
      readEmptyCtor = e.constructor.name;
    }
    const ew = await fhEw.writev([]);
    await fhEw.writev([Buffer.from('XYZ012')], 0);
    ewOk = ew.bytesWritten === 0 && Object.keys(ew).sort().join(',') === 'buffers,bytesWritten';
  } finally {
    await fhEw.close();
  }
  const fhEr = await fsp.open(pEmpty, 'r');
  try {
    const nbA = Buffer.alloc(3, 0x2e);
    const rNull = await fhEr.readv([nbA], null);
    results.push(['empty_vector_asymmetry_and_null_pos',
      readEmptyCode === 'EINVAL' && readEmptyCtor === 'Error' && ewOk &&
      rNull.bytesRead === 3 && nbA.toString('utf8') === 'XYZ'
    ]);
  } finally {
    await fhEr.close();
  }
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}
const bad = results.filter(([, v]) => v !== true).map(([k]) => k);
if (bad.length > 0 || results.length !== 10) {
  process.stderr.write('FAILED: ' + bad.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
api_presence_and_function_arity=true
async_writev_result_and_ref=true
writev_position_overwrite_no_extend=true
writev_sync_returns_number=true
readv_scatter_and_ref=true
readv_pos_keeps_offset_then_eof=true
readv_pos_zero_does_not_advance=true
sync_readv_pos_null_omit_chain=true
partial_fill_sentinel_and_collector=true
empty_vector_asymmetry_and_null_pos=true
```

![Node readv/writev：position 游标与短读边界实测 终端实测输出截图](/images/node-fspromises-filehandle-readv-writev-position-output.png)

`api_presence_and_function_arity=true` 核对了 `fs.readvSync`、`fs.writevSync`、回调 `fs.readv`/`writev` 与实例 `fh.readv`/`writev` 的 `typeof` 全为 `'function'`。同时断言实例两方法 `.length` 均为 `2`、同步两方法 `.length` 均为 `3`——实例已把 fd 绑在 `this` 上，同步方法形参表则以 `fd` 开头。`async_writev_result_and_ref=true` 用 `['abc', 'defgh']` 的字节长度加 1 个零长度 Buffer 调异步 `writev`：`bytesWritten` 精确为 `8`（3+5+0）。返回对象 `Object.keys(wres).sort()` 为 `buffers,bytesWritten`，且 wres.buffers === wArr 为 true、长度仍为 `3`，说明返回的是原数组引用本身，磁盘文件 hex 精确是 `'6162636465666768'`。

`writev_position_overwrite_no_extend=true` 在已写入 `'abcdefgh'` 的 8 字节文件上调 `writev([Buffer.from('XY')], 2)`。结果 `bytesWritten` 为 `2`，读回全文变成 `'abXYefgh'` 而 `statSync().size` 仍是 `8`——这是**覆盖**写而非插入，原有 `'c'`、`'d'` 两字节被替换，尾部 `'efgh'` 原封不动。`writev_sync_returns_number=true` 换用 `fs.openSync` 数字 fd 调同步 `fs.writevSync(fdS, [Buffer.from('ZZ')], 0)`（句柄在 `finally` 关闭）。返回值的 `typeof` 是 `'number'` 且值恰为 `2`，不是 `{bytesWritten}` 对象；同时文件前两字节 `'ab'` 被覆盖成 `'ZZ'`，全文变成 `'ZZXYefgh'`。

`readv_scatter_and_ref=true` 准备 12 字节文件 `'0123456789AB'`，用填了哨兵 `0x2e` 的 4B 与 6B 缓冲组成 `rArr` 调 `readv(rArr, 2)`。返回 `bytesRead` 为 `10`、键排序 `'buffers,bytesRead'`，`r1` 先填满 `'2345'`、`r2` 紧接填入 `'6789AB'`，且 rres.buffers === rArr 为 true。分散读按数组顺序先填满前一个缓冲，再把剩余字节续进下一个。`readv_pos_keeps_offset_then_eof=true` 紧接着上面的位置 2 读（已读走 10 字节）做三次无 position 读检查游标。第一次读 4B 缓冲得到的是 `'0123'` 而不是 `'2345'`，证明前一次显式 `position: 2` **没有推进**内部位置 0；这次无位置读把游标推到 4 后，第二次 20B 缓冲无位置读到剩余 `8` 字节 `'456789AB'` 且下标 8 处哨兵 `0x2e` 未动；第三次再读返回 `bytesRead` 为 `0` 不抛错——EOF 是正常的零字节读结果。

`readv_pos_zero_does_not_advance=true` 在全新句柄上先做显式位置 `0` 的 `readv` 读进 `z1`（2B），得到 `'01'`；随后立刻不传 `position` 读 `z2`（2B），结果仍然是 `'01'` 且返回 `bytesRead` 为 `2`。这组连位置 `0` 都不推进游标的断言排除了「也许只有非零 position 不动游标」的侥幸猜测：凡是非负整数定位位置都走定位 I/O 语义，只有 `null` 或省略才使用并推进当前位置。`sync_readv_pos_null_omit_chain=true` 用 `fs.readvSync` 在 12 字节文件上跑三段连测：位置 `5` 读进 3B+2B 缓冲返回数字 `5`，两缓冲分别填 `'567'` 和 `'89'`；接着 `position: null` 读 3B 返回 `3` 内容为 `'012'`；最后省略 position 读 4B 返回 `4` 内容为 `'3456'`。

`partial_fill_sentinel_and_collector=true` 把 4 字节 `'abcd'` 读进 `[sa(3B), sb(5B)]`：返回 `bytesRead` 为 `4`，`sa` 填满 `'abc'`，`sb[0]` 为 `'d'`（`0x64`）而 `sb[1]` 仍是预填哨兵 `0x2e`。此时直接 `Buffer.concat` 两缓冲长度会是 `8`（混入 4 个哨兵字节），而 `collectBytes` 按 `bytesRead` 用 `subarray` 截出的内容精确为 `'abcd'`。`empty_vector_asymmetry_and_null_pos=true` 验证两件最容易被想当然的事。第一，`await fh.readv([])` reject 的异常 `constructor.name` 为 `'Error'`、`code` 为 `'EINVAL'`（系统错误而非参数 TypeError）；接着 `fhEw.writev([])` 成功 resolve 且 `bytesWritten` 为 `0`。第二，文件写 `'XYZ012'` 后重开，用 `position: null` 读 3 字节得到 `'XYZ'`、`bytesRead` 为 `3`，再次确认 null 从当前位置读并推进。

## 常见报错与排查对照

下面这张表汇总向量 I/O 的高频坑：返回值结构记错、误把定位 position 当挪游标的 seek、把空 Buffer 和空向量混为一谈、忽略短读尾部旧数据、把 `EINVAL` 当成参数类型错误。捕获异步失败务必在 `try { await ... } catch (e) {}` 内直接 `await`，避免 unhandledRejection 警告污染 stderr。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError `ERR_INVALID_ARG_TYPE`（传入参数不是数组） | 把单个 Buffer（如 `fh.readv(buf)`）或含字符串等非 ArrayBufferView 元素的数组传给了向量方法 | 始终用数组字面量或真数组装 Buffer/Uint8Array（如 `[buf]`）；注意 `Buffer` 本身不是 Array |
| `Error` code 为 `EINVAL`（读方向调用） | 调用了 `readv([])` 空向量（JS 层不像 writev 那样短路），底层系统调用不接受 0 个 iovec；Windows 上部分负整数 position（如 -3）也会报此码 | 循环顶部加 if (buffers.length === 0) continue；position 只使用非负整数或省略/null，不随意传小于 -1 的数 |
| 同步写法拿到 number 却按 `ret.bytesRead` 取值得到 undefined | 混用了 `fs.readvSync`（返回数字）与 `fh.readv`（返回对象），或把 `writevSync` 的 number 返回值当成对象 | 同步方法直接用返回整数 const n = fs.readvSync(...)；异步 FileHandle 方法解构 const { bytesRead, buffers } = await fh.readv(...) |
| 定位写或定位读后紧接着的顺序写/读位置不对 | 以为传了数字 `position` 会同时把文件内部当前偏移移到该位置末尾 | 记住规则：非负整数 position 不动内部游标，`null`/省略才用并推进游标；想在定位读后续读请显式再传下一个 position |
| 读出的文件尾部混入大量旧数据或填充字符 | 文件剩余字节少于缓冲总容量，Buffer 未填满部分保留原值，而代码直接 concat 整个 Buffer 数组 | 按返回的 `bytesRead` 用 `subarray(0, take)` 逐段截取有效前缀再拼接，或直接 `buf.toString('utf8', 0, usedLen)` 限定长度 |
| `position` 传字符串 `'5'` 结果从当前位置读写而非偏移 5 | `readv`/`writev` 源码执行 typeof position !== 'number' 判断，非数字类型（字符串、布尔等）全部被归为 `null` | 从 JSON 或环境变量解析偏移时先显式 `Number(...)` 并校验为非负整数，不要直接把字符串传给 `position` |
| 写入越界偏移后文件前面出现一串 NUL 空字节 | 显式 position 大于当前文件长度时发生稀疏空洞写，操作系统把空隙填成 `0x00` 字节 | 定位追加写前先用 `fs.statSync` 或可靠偏移计算确认目标偏移，避免意外写出非预期零洞 |
| 删除临时目录报 `EBUSY`/`EPERM` 或进程退出后文件残留 | Windows 上仍有 FileHandle 或数字 fd 未关闭就调用 `fs.rmSync` 清理目录 | 所有打开句柄都在 `try/finally` 中 `await fh.close()` 或 `fs.closeSync(fd)`，确认句柄全关后再 `fs.rmSync` |

## 源码短路机制、视图边界与跨同步异步共享游标进阶

进阶脚本结合 `internal/fs/promises` 源码机制做交叉验证：向量 `writev` 在 JS 层写了长度 0 提前返回（不调底层写），而 `readv` 没有这层短路（空向量直传系统读报 `EINVAL`）；两者开头都是非数字 position 赋 `null`，没有单 buffer `read` 的 `validatePosition` 校验。脚本据此测试越界零填充写、字符串 position 退化，以及 Windows 下 `-1`、`-2`、`-3` 三种负位置的不同表现。

随后覆盖非数组/非视图元素的 `TypeError` `ERR_INVALID_ARG_TYPE` 校验、`Uint8Array` 与 `Buffer` 子视图的字节窗口精度、向量内空缓冲透传、通过 `fh.fd` 交替同步异步读的共享内核游标链、同一 `'r+'` 句柄读写交错的内部游标连续性，以及带空缓冲和部分末缓冲时按 `bytesRead` 精确切片的收集器验证。全部在 `try/finally` 关句柄后清目录。

```javascript
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function collectBytes(buffers, bytesRead) {
  const parts = [];
  let remaining = bytesRead;
  for (const b of buffers) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, b.byteLength);
    if (take > 0) parts.push(b.subarray(0, take));
    remaining -= take;
  }
  return Buffer.concat(parts, bytesRead);
}

const results = [];
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bf_rv_adv_'));

try {
  const pw = path.join(td, 'adv_write.bin');
  const fhW = await fsp.open(pw, 'w+');
  try {
    await fhW.writev([Buffer.from('012345')]);
    await fhW.writev([Buffer.from('X')], 1);
    await fhW.writev([Buffer.from('Y')]);
    await fhW.writev([Buffer.from('Z')], null);
    await fhW.writev([Buffer.from('W')], -1);
    results.push(['writev_positionless_advances_internal_offset',
      fs.readFileSync(pw).toString('latin1') === '0X2345YZW' && fs.statSync(pw).size === 9
    ]);
  } finally {
    await fhW.close();
  }

  const fhGap = await fsp.open(path.join(td, 'gap.bin'), 'w+');
  try {
    const r1 = await fhGap.writev([Buffer.from('abcd')], 5);
    const buf = fs.readFileSync(path.join(td, 'gap.bin'));
    let zerosOk = buf.length === 9;
    for (let i = 0; i < 5; i++) { if (buf[i] !== 0) zerosOk = false; }
    results.push(['writev_beyond_eof_zero_fills_gap',
      r1.bytesWritten === 4 && zerosOk && buf.subarray(5).toString('utf8') === 'abcd'
    ]);
  } finally {
    await fhGap.close();
  }

  const fhNonNum = await fsp.open(path.join(td, 'wnonnum.bin'), 'w+');
  try {
    await fhNonNum.writev([Buffer.from('PP')], 4);
    const r = await fhNonNum.writev([Buffer.from('XY')], '5');
    const buf = fs.readFileSync(path.join(td, 'wnonnum.bin'));
    results.push(['writev_nonnumber_position_becomes_null',
      r.bytesWritten === 2 && buf.toString('hex') === '585900005050' && buf.length === 6
    ]);
  } finally {
    await fhNonNum.close();
  }

  const pRead = path.join(td, 'adv_read.bin');
  fs.writeFileSync(pRead, Buffer.from('0123456789ABCDEFGHIJ', 'latin1'));

  const runNegCase = async (pos) => {
    const h = await fsp.open(pRead, 'r');
    try {
      const b0 = Buffer.alloc(10, 0x2e);
      await h.readv([b0]);
      const bA = Buffer.alloc(3, 0x2e);
      let errCode = '';
      try { await h.readv([bA], pos); } catch (e) { errCode = String(e.code); }
      const bB = Buffer.alloc(3, 0x2e);
      await h.readv([bB]);
      return { sA: bA.toString('latin1'), sB: bB.toString('latin1'), err: errCode };
    } finally {
      await h.close();
    }
  };
  const rNull = await runNegCase(null);
  const rNeg1 = await runNegCase(-1);
  const rNeg2 = await runNegCase(-2);
  const rNeg3 = await runNegCase(-3);
  results.push(['readv_neg_positions_windows_behavior',
    rNull.sA === 'ABC' && rNull.sB === 'DEF' && rNull.err === '' &&
    rNeg1.sA === 'ABC' && rNeg1.sB === 'DEF' && rNeg1.err === '' &&
    rNeg2.sA === 'ABC' && rNeg2.sB === 'ABC' && rNeg2.err === '' &&
    rNeg3.sA === '...' && rNeg3.sB === 'ABC' && rNeg3.err === 'EINVAL'
  ]);

  const fhNn = await fsp.open(pRead, 'r');
  try {
    const b0 = Buffer.alloc(2, 0x2e);
    await fhNn.readv([b0]);
    const bS = Buffer.alloc(2, 0x2e);
    await fhNn.readv([bS], '5');
    const bNext = Buffer.alloc(2, 0x2e);
    await fhNn.readv([bNext]);
    results.push(['readv_nonnumber_position_becomes_null',
      b0.toString('latin1') === '01' && bS.toString('latin1') === '23' && bNext.toString('latin1') === '45'
    ]);
  } finally {
    await fhNn.close();
  }

  const fhVal = await fsp.open(pRead, 'r');
  let badBufR = false, badStrR = false, badBufW = false, badStrW = false;
  const expectInvalidType = async (fn) => {
    try { await fn(); } catch (e) { return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE'; }
    return false;
  };
  try {
    badBufR = await expectInvalidType(() => fhVal.readv(Buffer.from('ab')));
    badStrR = await expectInvalidType(() => fhVal.readv(['plainstr']));
    badBufW = await expectInvalidType(() => fhVal.writev(Buffer.from('ab')));
    badStrW = await expectInvalidType(() => fhVal.writev(['plainstr']));
  } finally {
    await fhVal.close();
  }
  const pViewW = path.join(td, 'view_w.bin');
  const fhVw = await fsp.open(pViewW, 'w+');
  let u8Clean = false, wU8Ok = false, uSubIsNotBuf = false;
  try {
    const u8 = new Uint8Array([0, 0, 65, 66, 0]);
    const uSub = u8.subarray(2, 4);
    const wU8 = await fhVw.writev([uSub], 0);
    u8Clean = u8[0] === 0 && u8[1] === 0 && u8[4] === 0;
    wU8Ok = wU8.bytesWritten === 2 && fs.readFileSync(pViewW).toString('latin1') === 'AB';
    uSubIsNotBuf = Buffer.isBuffer(uSub) === false;
  } finally {
    await fhVw.close();
  }
  const fhSub = await fsp.open(pRead, 'r');
  try {
    const subBacking = Buffer.alloc(10, 0x2e);
    const subView = subBacking.subarray(2, 6);
    const rSub = await fhSub.readv([subView], 0);
    results.push(['array_validation_and_view_bounds',
      badBufR && badStrR && badBufW && badStrW &&
      rSub.bytesRead === 4 && subBacking.toString('latin1') === '..0123....' && rSub.buffers[0] === subView &&
      u8Clean && wU8Ok && uSubIsNotBuf && Buffer.isBuffer(Buffer.from('ab')) === true
    ]);
  } finally {
    await fhSub.close();
  }

  const fhZero = await fsp.open(pRead, 'r');
  try {
    const a = Buffer.alloc(2, 0x2e), z = Buffer.alloc(0), b = Buffer.alloc(4, 0x2e);
    const rr = await fhZero.readv([a, z, b], 0);
    results.push(['zero_length_buffers_in_vectors',
      rr.bytesRead === 6 && a.toString('latin1') === '01' && b.toString('latin1') === '2345' && z.byteLength === 0
    ]);
  } finally {
    await fhZero.close();
  }

  const fhShare = await fsp.open(pRead, 'r');
  try {
    const fd = fhShare.fd;
    const sb = Buffer.alloc(3, 0x2e);
    const n1 = fs.readvSync(fd, [sb], 6);
    const ab = Buffer.alloc(3, 0x2e);
    const ar = await fhShare.readv([ab]);
    const sb2 = Buffer.alloc(2, 0x2e);
    const n2 = fs.readvSync(fd, [sb2], null);
    const ab2 = Buffer.alloc(2, 0x2e);
    const ar2 = await fhShare.readv([ab2]);
    results.push(['shared_fd_offset_between_sync_and_async',
      Number.isInteger(fd) && n1 === 3 && sb.toString('latin1') === '678' &&
      ar.bytesRead === 3 && ab.toString('latin1') === '012' &&
      n2 === 2 && sb2.toString('latin1') === '34' &&
      ar2.bytesRead === 2 && ab2.toString('latin1') === '56'
    ]);
  } finally {
    await fhShare.close();
  }

  const pMix = path.join(td, 'mix.bin');
  fs.writeFileSync(pMix, '0123456789AB');
  const fhMix = await fsp.open(pMix, 'r+');
  try {
    await fhMix.writev([Buffer.from('XY')], 10);
    const b0 = Buffer.alloc(2, 0x2e);
    await fhMix.readv([b0]);
    await fhMix.writev([Buffer.from('Z')]);
    results.push(['interleaved_positioned_and_posless_io',
      b0.toString('latin1') === '01' && fs.readFileSync(pMix).toString('latin1') === '01Z3456789XY'
    ]);
  } finally {
    await fhMix.close();
  }

  const pCol = path.join(td, 'col.bin');
  fs.writeFileSync(pCol, 'abcdefghijkl');
  const fhCol = await fsp.open(pCol, 'r');
  try {
    const bA = Buffer.alloc(2, 0x2e), bZ = Buffer.alloc(0), bB = Buffer.alloc(8, 0x2e);
    const rC = await fhCol.readv([bA, bZ, bB], 3);
    const colStr = collectBytes(rC.buffers, rC.bytesRead).toString('latin1');
    const zeroCol = collectBytes([bB], 0);
    results.push(['bytes_read_collector_exact_slices',
      rC.bytesRead === 9 && colStr === 'defghijkl' &&
      Buffer.concat(rC.buffers).length === 10 && bB[6] !== 0x2e && bB[7] === 0x2e && zeroCol.byteLength === 0
    ]);
  } finally {
    await fhCol.close();
  }
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}

const bad = results.filter(([, v]) => v !== true).map(([k]) => k);
if (bad.length > 0 || results.length !== 10) {
  process.stderr.write('FAILED: ' + bad.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
writev_positionless_advances_internal_offset=true
writev_beyond_eof_zero_fills_gap=true
writev_nonnumber_position_becomes_null=true
readv_neg_positions_windows_behavior=true
readv_nonnumber_position_becomes_null=true
array_validation_and_view_bounds=true
zero_length_buffers_in_vectors=true
shared_fd_offset_between_sync_and_async=true
interleaved_positioned_and_posless_io=true
bytes_read_collector_exact_slices=true
```

`writev_positionless_advances_internal_offset=true` 在 `'w+'` 空文件上先无位置写 `'012345'` 把内部游标推到 `6`，再显式位置 `1` 写 `'X'`（文件成 `'0X2345'` 而游标仍是 6）。接着依次写 `'Y'`（省略 position）、`'Z'`（`null`）和 `'W'`（`-1`）——这三者都走「当前位置写并推进」，结果依次落在偏移 6、7、8 上，最终文件精确为 `'0X2345YZW'`（长度 `9`）。`writev_beyond_eof_zero_fills_gap=true` 在空文件上直接 `writev([Buffer.from('abcd')], 5)` 从偏移 5 定位写 4 字节。返回 `bytesWritten` 为 `4`，文件总长变为 `9`，脚本逐字节断言下标 `0..4` 的五个空洞字节**全部等于 `0`**，而尾部 4 字节正是 `'abcd'`。越界定位写会产生零填充空洞，计算偏移须防止误写远处空洞。

`writev_nonnumber_position_becomes_null=true` 先在位置 `4` 写 `'PP'`（定位写不挪游标，游标仍在 0），随后调用 `writev` 传**字符串** `'5'` 写 `'XY'`。JS 层把非数字 position 赋成 `null` 走当前游标 0，结果 hex 精确为 `585900005050`（`'XY'` 加两零字节加 `'PP'`），`bytesWritten` 为 `2`。`readv_neg_positions_windows_behavior=true` 把内部游标先推进到 `10` 后分别测四种 position 再补一次无位置读，结果区分明显。`null` 与 `-1` 都先读到 `'ABC'` 然后下次无位置读到 `'DEF'`（游标从 10 推进到 13）；而 **`-2`** 虽然也先读到 `'ABC'`，下一次无位置读却又读到 `'ABC'`——它在这台 Windows 机器上没有推进内部游标！传 **`-3`** 更直接 reject `code` 为 `'EINVAL'` 的错误，目标缓冲保持原哨兵不变。

`readv_nonnumber_position_becomes_null=true` 在已读出 `'01'` 推进游标到 `2` 后，给 `fh.readv` 传字符串 `'5'` 读 2 字节 `bS`：结果内容是 `'23'` 而非偏移 5 的 `'56'`，紧接着再无位置读又拿到 `'45'`。非数字 `'5'` 被归为 `null` 从当前位置 `2` 读，同时推进内部游标到 `4`。`array_validation_and_view_bounds=true` 前半部分确认参数校验与底层 I/O 无关：直接给 `readv`/`writev` 传裸 `Buffer`（不是数组）或传含 `'plainstr'` 的数组，四个调用全部在参数层抛 `TypeError`（`code` 为 `ERR_INVALID_ARG_TYPE`）。后半验证视图窗口：backing 子视图读 `'0123'` 后 backing 精确为 `'..0123....'`；`Uint8Array` 子视图写 `'AB'` 两字节且不改动前后元素，`byteOffset`/`byteLength` 被严格遵守。

`zero_length_buffers_in_vectors=true` 把 `[a(2B), z(0B), b(4B)]` 从位置 0 读 12 字节文件的开头：返回 `bytesRead` 为 `6`，`a` 被填成 `'01'`，零长度缓冲 `z` 字节长度仍为 `0`，而 `b` 紧接着填入 `'2345'`。空缓冲贡献 0 字节且不打断后续缓冲连续填充，和零元素向量 `readv([])` 报 `EINVAL` 不是一回事。`shared_fd_offset_between_sync_and_async=true` 通过 `fh.fd` 在**同一个句柄**上交替调同步和异步读，用内容链还原共享偏移过程。链过程：位置 6 同步读得 `'678'`（偏移不动）后异步无位置读得 `'012'`（偏移推到 3）；随后 `readvSync` 传 `null` 读到 `'34'`，异步再读到 `'56'`。`'678'→'012'→'34'→'56'` 的铁证链说明显式 position 不动共享偏移、null/省略推进的是同一个 OS 文件游标。

`interleaved_positioned_and_posless_io=true` 在同一个 `'r+'` 句柄上检验读写混合时的内部游标连续性。初始文件 `'0123456789AB'`，先 `writev` 把 `'XY'` 定位写到位置 `10` 变成 `'0123456789XY'`（写游标仍在 0）；接着无 position 读 2B 得 `'01'` 并把游标推到 `2`；紧接着无 position 写 `'Z'`——`'Z'` 落在内部游标 `2` 处把原字符 `'2'` 覆盖掉，最终全文精确变成 `'01Z3456789XY'`。`bytes_read_collector_exact_slices=true` 压测 `collectBytes` 在「含空缓冲 + 末尾部分填充」下的精确切取。12 字节 `'abcdefghijkl'` 从位置 3 读入 `[2B, 0B, 8B]` 三个缓冲（总容量 `10`）：文件只剩 `9` 字节所以 `bytesRead` 为 `9`，`bB` 只填了前 7 字节（`bB[6]` 非哨兵）而第 8 槽位 `bB[7]` **仍是 `0x2e`**。直接 `Buffer.concat` 长度为 `10`（多混一个哨兵），`collectBytes` 精确得 `'defghijkl'`，且 `bytesRead` 传 `0` 时返回长度 `0`。

## 注意事项与适用边界

- 读多 Buffer 后必须按返回的 `bytesRead` 逐段 `subarray` 截取有效前缀再拼接：文件尾短读时未读满的 Buffer 尾部保留原字节不清零，直接 `Buffer.concat(buffers)` 或整段 `toString` 会把哨兵或旧数据混进结果。
- `readv([])` 与 `writev([])` 不对称：前者因 JS 层无空数组短路而 reject 系统 `EINVAL` 错误，后者在 JS 层直接返回 `bytesWritten` 为 0。批量循环顶部统一写空数组短路判断，别对读方向裸传空批次。
- `position` 只传非负整数或省略/`null`：`readv`/`writev` 对非数字值（如字符串 `'5'`）一律按 `null` 处理（从当前位置并推进），在 Windows 下负整数 `-2` 不推进游标、`-3` 报 `EINVAL`，不要依赖负数偏移的可移植性。
- 同步与异步向量 API 返回值形态不同（同步 `fs.readvSync`/`writevSync` 返回 number，异步实例方法返回对象）；若用 `fs.readvSync(fh.fd, ...)` 混操作同一个 FileHandle 的数字 fd，省略或传 null 的 position 会共享推进同一个内核文件偏移，并发读任务要用显式 position 隔离。

