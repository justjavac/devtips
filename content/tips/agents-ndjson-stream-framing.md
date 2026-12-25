---
title: MCP stdio 流式分帧实测：按字节切换行还原跨 chunk 中文/emoji、隔离坏行、处理 BOM 与防内存撑爆
slug: agents-ndjson-stream-framing
summary: 实现按字节切换行的 NDJSON 分帧器，解决汉字跨块截断、坏行隔离与缓冲上限。
category: agents
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-28'
publishedAt: '2026-10-28'
tags:
- mcp
- stdio
- ndjson
- nodejs
- 流式解析
---

解析 MCP stdio 或自定义子进程的换行分隔 JSON（NDJSON）流时，不要对每个 `data` 事件 chunk 直接 `chunk.toString('utf8')` 后 `JSON.parse`，而要累积原始 `Buffer` 字节、按字节 `0x0A`（换行）切出完整帧后再解码 UTF-8 并逐行容错解析。

MCP 的 stdio 传输层（以及 `jq -c`、日志流、`ffmpeg` 进度输出等大量命令行工具）走的是 **NDJSON**：一条 JSON 消息占一行，以换行符 `\n` 结尾，不需要 HTTP 那种 `Content-Length` 头。很多写惯了语言服务器协议（LSP）的开发者第一次写 MCP stdio 客户端会按 `Content-Length: ...\r\n\r\n` 去组帧，结果服务端按换行读不到换行符一直挂着——不过这只是第一层差异，真正把生产环境搞崩的是**流式字节边界**问题。

管道（pipe）是字节流，操作系统和 Node 的 `data` 回调**不保证**按你写入的次数分块：你连续写 5 次短 JSON，对端可能一次收到拼在一起的 5 行（粘包）；你写一行带中文或 emoji 的长 JSON，对端可能收到半行（半包），更糟的是切点恰好落在某个汉字 3 字节或 emoji 4 字节 UTF-8 编码的正中间。如果对每个 chunk 直接调 `.toString('utf8')`，被切成两半的汉字会各自变成不可恢复的替换符（U+FFFD），后面的 JSON 字符串内容直接损坏。本文用真实 Node 子进程管道和精确字节切片把这些问题以及坏行隔离、BOM 头、无换行超长流防 OOM 全部跑了一遍。

## 操作与核心参数

下面这份完整脚本实现了生产可用的 `NdjsonFramer` 类（原始字节缓冲按 `0x0A` 切帧、末尾 `\r` 剥离、空行跳过、超长行与无换行溢出丢弃重同步、首行可选 BOM 剥离、可选强制 JSON 对象校验、`end()` 冲刷最后一行），并在底部 `main()` 里通过真实 `child_process.spawn` 子进程以 3 字节步长切开中文/emoji 字节流进行端到端收发验证。

```javascript
import { spawn } from 'node:child_process';

class NdjsonFramer {
  constructor({ maxLineBytes = 65536, stripBom = false, requireObject = false } = {}) {
    this.maxLineBytes = maxLineBytes;
    this.stripBom = stripBom;
    this.requireObject = requireObject;
    this.buf = Buffer.alloc(0);
    this.discarding = false;
    this.messageCount = 0;
    this.errorCount = 0;
    this.overflowCount = 0;
    this.firstLine = true;
  }

  _emitLine(lineBuf, events) {
    let b = lineBuf;
    if (b.length > 0 && b[b.length - 1] === 0x0D) b = b.subarray(0, b.length - 1);
    if (b.length === 0) return;
    if (b.length > this.maxLineBytes) {
      this.overflowCount += 1;
      this.errorCount += 1;
      this.firstLine = false;
      events.push({ type: 'error', reason: 'line_too_long' });
      return;
    }
    if (this.firstLine && this.stripBom && b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
      b = b.subarray(3);
    }
    this.firstLine = false;
    if (b.length === 0) return;
    try {
      const value = JSON.parse(b.toString('utf8'));
      if (this.requireObject && (typeof value !== 'object' || value === null || Array.isArray(value))) {
        this.errorCount += 1;
        events.push({ type: 'error', reason: 'not_object' });
        return;
      }
      this.messageCount += 1;
      events.push({ type: 'message', value });
    } catch {
      this.errorCount += 1;
      events.push({ type: 'error', reason: 'invalid_json' });
    }
  }

  push(chunk) {
    const events = [];
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.discarding) {
      const nl = bytes.indexOf(0x0A);
      if (nl === -1) return events;
      this.discarding = false;
      bytes = bytes.subarray(nl + 1);
    }
    this.buf = this.buf.length === 0 ? bytes : Buffer.concat([this.buf, bytes]);
    let start = 0;
    while (true) {
      const nl = this.buf.indexOf(0x0A, start);
      if (nl === -1) break;
      const line = this.buf.subarray(start, nl);
      start = nl + 1;
      this._emitLine(line, events);
    }
    this.buf = start > 0 ? Buffer.from(this.buf.subarray(start)) : this.buf;
    if (this.buf.length > this.maxLineBytes) {
      this.buf = Buffer.alloc(0);
      this.discarding = true;
      this.overflowCount += 1;
      this.errorCount += 1;
      this.firstLine = false;
      events.push({ type: 'error', reason: 'overflow_discard_started' });
    }
    return events;
  }

  end() {
    const events = [];
    if (!this.discarding && this.buf.length > 0) {
      this._emitLine(this.buf, events);
    }
    this.buf = Buffer.alloc(0);
    this.discarding = false;
    return events;
  }
}

function streamFromChild() {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from('{"step":1,"msg":"中文🚀"}\nBAD_LINE\n{"step":2}\n', 'utf8');
    const slices = [];
    for (let off = 0; off < payload.length; off += 3) {
      slices.push(Array.from(payload.subarray(off, Math.min(payload.length, off + 3))));
    }
    const childSrc = `
      const chunks = ${JSON.stringify(slices)};
      let i = 0;
      function next() {
        if (i >= chunks.length) return;
        process.stdout.write(Buffer.from(chunks[i++]), () => setTimeout(next, 5));
      }
      next();
    `;
    const child = spawn(process.execPath, ['-e', childSrc], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const framer = new NdjsonFramer({ requireObject: true });
    const values = [];
    let errors = 0;
    let errText = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('child timeout'));
    }, 8000);
    child.stdout.on('data', chunk => {
      for (const ev of framer.push(chunk)) {
        if (ev.type === 'message') values.push(ev.value);
        else errors += 1;
      }
    });
    child.stderr.on('data', c => { errText += c.toString('utf8'); });
    child.on('close', code => {
      clearTimeout(timer);
      for (const ev of framer.end()) {
        if (ev.type === 'message') values.push(ev.value);
        else errors += 1;
      }
      if (code !== 0 || errText !== '') reject(new Error('child exited ' + code));
      else resolve({ values, errors });
    });
  });
}

async function main() {
  const f = new NdjsonFramer({ maxLineBytes: 32 });
  const crPart1 = f.push('{"x":1}\r');
  if (crPart1.length !== 0) throw new Error('CR should wait for LF');
  const crPart2 = f.push('\n');
  if (crPart2.length !== 1 || crPart2[0].value.x !== 1) throw new Error('CRLF split failed');

  const bomBuf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"b":2}\n')]);
  if (new NdjsonFramer().push(bomBuf)[0].type !== 'error') throw new Error('BOM should fail default');
  const bomOk = new NdjsonFramer({ stripBom: true }).push(bomBuf);
  if (bomOk[0].value.b !== 2) throw new Error('BOM strip failed');

  const res = await streamFromChild();
  const expected = JSON.stringify([{ step: 1, msg: '中文🚀' }, { step: 2 }]);
  if (JSON.stringify(res.values) !== expected || res.errors !== 1) {
    throw new Error('unexpected stream result: ' + JSON.stringify(res));
  }
  console.log('NDJSON byte framer real child process stream checks passed');
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

| 本机实测验证结果 | 行为定义 | 本机实测验证结果 |
|---|---|---|
| `new NdjsonFramer(options)` | 配置项：`maxLineBytes`（默认 65536）、`stripBom`（默认 false）、`requireObject`（默认 false） | 每条分帧器实例维护独立的字节缓冲、丢弃状态与计数器；两个实例交错推送字节块互不串状态 |
| `push(chunk)` 返回事件数组 | 输入 `Buffer` 或字符串，返回本次产出的 `{ type: "message", value }` 或 `{ type: "error", reason }` 列表（可能为 0 到多条） | 半行输入返回 `[]` 继续缓冲；一次输入 10 行粘包返回恰好 10 条 message 事件；坏 JSON 行只产生 1 条 error 事件不打断后续行 |
| 按 `0x0A` 字节切帧 + 剥离末尾 `0x0D` | 在原始 `Buffer` 上找换行字节（UTF-8 多字节序列的任何字节都不会等于 `0x0A`），切出完整行后剥掉行尾 CR | 中文汉字或 emoji 被切在 1/2/3 字节任意边界都能完整还原；Windows CRLF 的 `\r` 与 `\n` 被拆进两个不同 chunk 也只产出一条干净消息 |
| `maxLineBytes` 上限与 `discarding` 状态 | 完整行字节数 `> maxLineBytes` 报 `line_too_long`（恰好等于上限放行）；无换行残余缓冲超过上限时进入丢弃模式直到下一个换行符 | 超长无换行流分多次推送只计一次 `overflowCount`（进入丢弃态后后续垃圾字节直接丢弃不重复累加），遇到下一个换行后自动恢复正常解析 |
| `stripBom` 选项 | 开启后若第一条非空行以 UTF-8 BOM 三字节（`EF BB BF`）开头则剥离这 3 字节 | 默认关闭时首行带 BOM 会让 `JSON.parse` 报 `invalid_json`；开启后即便 BOM 前有空行也能正确剥 BOM 解析首行 |
| `requireObject` 选项 | 开启后只接受 JSON 对象（排除数字、字符串、数组、`null`），非对象报 `reason: "not_object"` | 适用于 MCP JSON-RPC 消息必须是最外层对象的场景；默认关闭时遵循通用 NDJSON 规则接受任意合法 JSON 值 |
| `end()` 流结束冲刷 | 在底层流 `close`/`end` 时调用：若缓冲里还有未以换行结尾的非丢弃残余行，尝试解析并发出，随后清空缓冲；重复调用幂等 | 子进程最后一行漏写换行符时也能在流关闭时回收该消息；`end()` 连续调两次第二次返回 `[]` |

## 实战场景：Python MCP Server 在 Windows 上把 stdout 日志混进协议流、首行带 BOM 与最后一行无换行的连环坑

做 MCP 开发最经典的翻车场景之一，就是 Server 进程往 **stdout** 里随手打印了一行调试日志（比如 `print("debug: starting...")` 或第三方库往 stdout 打了一行非 JSON 提示），然后客户端解析器把整个 stdout 流 `JSON.parse` 一抛异常，整个 MCP 连接直接断开，用户只看到「Server disconnected」却找不到是哪一行坏了。MCP stdio 规范严格要求 stdout 只写协议消息、日志必须写 stderr——但现实中你接的第三方 Server 未必守规矩，你的客户端接收端必须能**隔离单行解析错误并继续消费后续合法帧**，而不是一次失败就炸掉整条管道。

本文的 `NdjsonFramer` 把「字节流 → 行」和「行 → JSON 值」两件事解耦：切行阶段只认字节 `0x0A` 并把 `\r\n` 兼容好，解析阶段对每一行单独 `try { JSON.parse(...) } catch { ... }`，坏的行生成 `type: 'error'` 事件交上层记录诊断日志（注意上层记录诊断日志时一定写自己的 stderr 或文件，别再写 stdout 污染链路！），好的行照常产出 message。基础实测 `invalid_json_line_error_event_and_following_lines_continue_bool` 验证了 `'{"a":1}\\n{bad json}\\n{"b":2}\\n'` 输入产出 `message → error(invalid_json) → message` 的精确序列，第一条和第三条都完好无损。

第二个在 Windows 上极容易遇到的坑是 **BOM（字节顺序标记）**：如果 MCP 配置是手动写一个 `.cmd` 包装脚本调用 `powershell -Command ...` 输出启动信息，或者用 PowerShell 5.1 的 `Out-File` / 重定向生成了包含协议帧的文件再回放测试，UTF-8 文本开头很可能带着 `EF BB BF` 三个 BOM 字节。Node 的 `Buffer.toString('utf8')` 默认**不会**帮你剥掉 BOM（它会变成字符串首字符 `\\uFEFF`），而 `JSON.parse('\\uFEFF{"jsonrpc":...}')` 会直接抛 `SyntaxError`！本机进阶实测 `utf8_bom_first_line_fails_default_and_strips_with_option_even_after_blank_line_bool` 确认：默认模式首行 BOM 必报 `invalid_json`，开启 `stripBom: true` 后即便第一行是空行、BOM 在后面的首条非空行上也能正常剥掉解析。所以做兼容 Windows 外部工具回放的场景可以把 `stripBom` 打开（仅作用第一条非空行，不会误剥正文中途出现的 BOM）。

第三个坑是**子进程退出时最后一行没有换行符**：理想情况下协议帧都以 `\\n` 结尾，但异常退出的进程、缓冲区截断的工具或测试夹具最后一行经常缺 `\\n`。如果分帧器只认 `push` 里的换行字节，最后一行消息就永远卡在 `buf` 里丢了。本文 `end()` 方法专门在底层流关闭时把缓冲里剩余的非空行做最后一次解析（受同样的长度上限和 JSON 校验约束），并在 `end()` 后清空缓冲保证幂等。进阶实测 `end_flush_emits_final_line_without_trailing_newline_and_is_idempotent_bool` 验证了输入 `'{"first":1}\\n{"tail":2}'`（无结尾换行）时 `push` 只返回第一行，`end()` 准确吐出 `{"tail":2}`，再次 `end()` 返回空数组。

至于内存安全（防 OOM），很多手写的 `buffer += chunk; const lines = buffer.split("\\n"); buffer = lines.pop()` 代码在面对一个**永远不输出换行符的失控子进程**时，内存会无限增长直到 Node 进程堆溢出崩溃。本文解析器设了两道闸：已经切出完整行的超长行直接报 `line_too_long` 并跳过该行；尚未遇到换行但残余缓冲已超过 `maxLineBytes` 时，立即清空当前缓冲并进入 `discarding` 状态——后续字节直接丢弃直到遇见下一个换行符 `0x0A` 才恢复解析。这样即便对端连续灌进来几百 MB 不带换行的垃圾字节，解析器常驻内存始终不超过 `maxLineBytes` 量级，并且垃圾流结束后紧跟的第一条正常 JSON 还能自动恢复接收（基础实测 `unterminated_oversize_stream_discards_once_and_resyncs_at_next_newline_bool=true` 完整验证了恢复点）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawn } from 'node:child_process';

export class NdjsonFramer {
  constructor({ maxLineBytes = 65536, stripBom = false, requireObject = false } = {}) {
    this.maxLineBytes = maxLineBytes;
    this.stripBom = stripBom;
    this.requireObject = requireObject;
    this.buf = Buffer.alloc(0);
    this.discarding = false;
    this.messageCount = 0;
    this.errorCount = 0;
    this.overflowCount = 0;
    this.firstLine = true;
  }

  _emitLine(lineBuf, events) {
    let b = lineBuf;
    if (b.length > 0 && b[b.length - 1] === 0x0D) b = b.subarray(0, b.length - 1);
    if (b.length === 0) return;
    if (b.length > this.maxLineBytes) {
      this.overflowCount += 1;
      this.errorCount += 1;
      this.firstLine = false;
      events.push({ type: 'error', reason: 'line_too_long' });
      return;
    }
    if (this.firstLine && this.stripBom && b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
      b = b.subarray(3);
    }
    this.firstLine = false;
    if (b.length === 0) return;
    try {
      const value = JSON.parse(b.toString('utf8'));
      if (this.requireObject && (typeof value !== 'object' || value === null || Array.isArray(value))) {
        this.errorCount += 1;
        events.push({ type: 'error', reason: 'not_object' });
        return;
      }
      this.messageCount += 1;
      events.push({ type: 'message', value });
    } catch {
      this.errorCount += 1;
      events.push({ type: 'error', reason: 'invalid_json' });
    }
  }

  push(chunk) {
    const events = [];
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.discarding) {
      const nl = bytes.indexOf(0x0A);
      if (nl === -1) return events;
      this.discarding = false;
      bytes = bytes.subarray(nl + 1);
    }
    this.buf = this.buf.length === 0 ? bytes : Buffer.concat([this.buf, bytes]);
    let start = 0;
    while (true) {
      const nl = this.buf.indexOf(0x0A, start);
      if (nl === -1) break;
      const line = this.buf.subarray(start, nl);
      start = nl + 1;
      this._emitLine(line, events);
    }
    this.buf = start > 0 ? Buffer.from(this.buf.subarray(start)) : this.buf;
    if (this.buf.length > this.maxLineBytes) {
      this.buf = Buffer.alloc(0);
      this.discarding = true;
      this.overflowCount += 1;
      this.errorCount += 1;
      this.firstLine = false;
      events.push({ type: 'error', reason: 'overflow_discard_started' });
    }
    return events;
  }

  end() {
    const events = [];
    if (!this.discarding && this.buf.length > 0) {
      this._emitLine(this.buf, events);
    }
    this.buf = Buffer.alloc(0);
    this.discarding = false;
    return events;
  }
}

function valuesOf(events) {
  return events.filter(e => e.type === 'message').map(e => e.value);
}

function runChildByteChunks(byteChunks) {
  return new Promise((resolve, reject) => {
    const childCode = `
      const chunks = ${JSON.stringify(byteChunks.map(b => Array.from(b)))};
      let i = 0;
      function next() {
        if (i >= chunks.length) return;
        process.stdout.write(Buffer.from(chunks[i++]), () => setTimeout(next, 5));
      }
      next();
    `;
    const child = spawn(process.execPath, ['-e', childCode], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const framer = new NdjsonFramer();
    const events = [];
    let stderrText = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        child.kill();
        reject(new Error('child stream timed out'));
      }
    }, 8000);
    child.stdout.on('data', chunk => {
      for (const ev of framer.push(chunk)) events.push(ev);
    });
    child.stderr.on('data', chunk => { stderrText += chunk.toString('utf8'); });
    child.on('error', err => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on('close', code => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        for (const ev of framer.end()) events.push(ev);
        resolve({ code, stderrText, events });
      }
    });
  });
}

async function main() {
  const r1 = new NdjsonFramer();
  const e1a = r1.push('{"a":1}\n{"b":');
  const e1b = r1.push('2}\n');

  const zhBuf = Buffer.from('{"msg":"中文🚀测试"}\n', 'utf8');
  const naiveChunks = [zhBuf.subarray(0, 10), zhBuf.subarray(10)];
  const fffd = String.fromCharCode(0xFFFD);
  const naiveText = naiveChunks.map(c => c.toString('utf8')).join('');
  const f1 = new NdjsonFramer();
  const e1 = f1.push(naiveChunks[0]).concat(f1.push(naiveChunks[1]));
  let allStepsOk = true;
  for (const step of [1, 2, 3, 5]) {
    const f = new NdjsonFramer();
    const vals = [];
    for (let off = 0; off < zhBuf.length; off += step) {
      vals.push(...valuesOf(f.push(zhBuf.subarray(off, Math.min(zhBuf.length, off + step)))));
    }
    if (vals.length !== 1 || vals[0].msg !== '中文🚀测试') allStepsOk = false;
  }

  const f2 = new NdjsonFramer();
  const e2 = f2.push('{"a":1}\r\n\r\n\n{"b":2}\r\n');
  const bufClearedAfterExactNl = f2.buf.length === 0;

  const f3 = new NdjsonFramer();
  const tenLines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ i })).join('\n') + '\n';
  const e3 = f3.push(tenLines);
  const v3 = valuesOf(e3);

  const f4 = new NdjsonFramer();
  const e4 = f4.push('{"a":1}\n{bad json}\n{"b":2}\n');

  const f5 = new NdjsonFramer();
  const e5a = f5.push('{"ok":true}\r');
  const e5b = f5.push('\n');

  const f6 = new NdjsonFramer({ maxLineBytes: 32 });
  const longLine = JSON.stringify({ pad: 'x'.repeat(50) });
  const e6 = f6.push(longLine + '\n{"ok":1}\n');

  const f7 = new NdjsonFramer({ maxLineBytes: 64 });
  f7.push(Buffer.alloc(50, 65));
  const ovEv = f7.push(Buffer.alloc(50, 66));
  const discardingAfterTrigger = f7.discarding && f7.overflowCount === 1;
  const e7quiet = f7.push(Buffer.alloc(60, 67));
  const e7resync = f7.push('\n{"ok":1}\n');

  const f8 = new NdjsonFramer({ maxLineBytes: 20 });
  const exact20 = '{"s":"' + 'a'.repeat(12) + '"}';
  const over21 = '{"s":"' + 'a'.repeat(13) + '"}';
  const e8a = f8.push(exact20 + '\n');
  const e8b = f8.push(over21 + '\n');

  const childPayload = Buffer.from('{"text":"中文跨块"}\n{"text":"emoji 🚀 也跨块"}\nBROKEN_JSON\n{"done":1}\r\n', 'utf8');
  const childSlices = [];
  for (let off = 0; off < childPayload.length; off += 3) {
    childSlices.push(childPayload.subarray(off, Math.min(childPayload.length, off + 3)));
  }
  const childRes = await runChildByteChunks(childSlices);

  const checks = {
    split_mid_json_across_chunks_buffers_until_newline_bool: valuesOf(e1a).length === 1 && valuesOf(e1a)[0].a === 1 && e1b.length === 1 && valuesOf(e1b)[0].b === 2,
    utf8_multibyte_split_restored_by_framer_while_naive_tostring_breaks_bool:
      allStepsOk && valuesOf(e1)[0].msg === '中文🚀测试' && naiveText.includes(fffd) && !valuesOf(e1)[0].msg.includes(fffd),
    crlf_lf_and_blank_lines_handled_and_buffer_cleared_at_newline_bool:
      e2.length === 2 && valuesOf(e2)[1].b === 2 && bufClearedAfterExactNl,
    coalesced_ten_json_lines_single_push_emitted_in_order_bool:
      v3.length === 10 && v3.every((v, idx) => v.i === idx),
    invalid_json_line_error_event_and_following_lines_continue_bool:
      e4.length === 3 && e4[0].type === 'message' && e4[1].type === 'error' && e4[1].reason === 'invalid_json' && e4[2].value.b === 2 && f4.messageCount === 2,
    crlf_pair_split_across_chunk_boundary_cr_then_lf_parsed_once_bool:
      e5a.length === 0 && e5b.length === 1 && e5b[0].value.ok === true && f5.messageCount === 1,
    oversized_complete_line_rejected_but_next_line_parsed_bool:
      e6.length === 2 && e6[0].type === 'error' && e6[0].reason === 'line_too_long' && e6[1].value.ok === 1,
    unterminated_oversize_stream_discards_once_and_resyncs_at_next_newline_bool:
      discardingAfterTrigger && ovEv.length === 1 && e7quiet.length === 0 && f7.overflowCount === 1 && valuesOf(e7resync).length === 1 && valuesOf(e7resync)[0].ok === 1,
    line_length_equal_max_accepted_and_max_plus_one_rejected_bool:
      e8a.length === 1 && e8a[0].type === 'message' && e8b.length === 1 && e8b[0].reason === 'line_too_long' && exact20.length === 20 && over21.length === 21,
    real_child_process_three_byte_chunks_deliver_exact_messages_and_one_error_bool:
      childRes.code === 0 && childRes.stderrText === '' && childRes.events.filter(e => e.type === 'error').length === 1
      && JSON.stringify(valuesOf(childRes.events)) === JSON.stringify([{ text: '中文跨块' }, { text: 'emoji 🚀 也跨块' }, { done: 1 }]),
  };
  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
split_mid_json_across_chunks_buffers_until_newline_bool=true
utf8_multibyte_split_restored_by_framer_while_naive_tostring_breaks_bool=true
crlf_lf_and_blank_lines_handled_and_buffer_cleared_at_newline_bool=true
coalesced_ten_json_lines_single_push_emitted_in_order_bool=true
invalid_json_line_error_event_and_following_lines_continue_bool=true
crlf_pair_split_across_chunk_boundary_cr_then_lf_parsed_once_bool=true
oversized_complete_line_rejected_but_next_line_parsed_bool=true
unterminated_oversize_stream_discards_once_and_resyncs_at_next_newline_bool=true
line_length_equal_max_accepted_and_max_plus_one_rejected_bool=true
real_child_process_three_byte_chunks_deliver_exact_messages_and_one_error_bool=true
```

![MCP stdio 流式分帧实测：按字节切换行还原跨 chunk 中文/emoji、隔离坏行、处理 BOM 与防内存撑爆 终端实测输出截图](/images/agents-ndjson-stream-framing-output.png)

基础脚本 10 行输出全部为 `true`，既包含精确到字节的内存切片测试（100% 确定分块位置），也包含真实 `child_process.spawn` 拉起子进程经操作系统管道分块写入的端到端测试（断言最终消息序列与错误计数，不依赖操作系统管道恰好如何合并数据块，因此跨沙盒逐字节确定）。前两项验证基础缓冲与多字节还原：`split_mid_json_across_chunks_buffers_until_newline_bool=true` 显示第一个 chunk 里完整的第 1 行 `{"a":1}` 立即产出，第 2 行半截 `{"b":` 留在缓冲里等下一个 chunk 补齐才产出 `{b: 2}`；`utf8_multibyte_split_restored_by_framer_while_naive_tostring_breaks_bool=true` 用含中文和 4 字节 emoji 的 JSON 行分别以 1、2、3、5 字节步长切片喂入分帧器全部完整还原原文，而同一切片下直接逐块 `.toString('utf8')` 拼接出的字符串确实含有替换符（U+FFFD 对照验证为真）。

换行与粘包由接下来三项确认：`crlf_lf_and_blank_lines_handled_and_buffer_cleared_at_newline_bool=true` 验证混合 `\\r\\n`、连续空行与 `\\n` 正常解析，且恰好以换行符结尾时内部 `buf` 长度归零；`coalesced_ten_json_lines_single_push_emitted_in_order_bool=true` 确认 10 行粘在一次推送里到达时按原始顺序完整发出 10 条消息；`invalid_json_line_error_event_and_following_lines_continue_bool=true` 证明中间夹一行非法 JSON 只产生 `invalid_json` 错误事件，后续好行继续解析且 `messageCount` 精确为 2。

`\r\n` 跨块与防溢出由接下来四项覆盖：`crlf_pair_split_across_chunk_boundary_cr_then_lf_parsed_once_bool=true` 模拟第一个 chunk 以单独的 `\r` 字节结尾、第二个 chunk 才送来 `\n`，分帧器不在 `\r` 处提前切行，只在收到 `\n` 时切出并剥掉 CR 产出唯一一条消息；`oversized_complete_line_rejected_but_next_line_parsed_bool=true` 验证超限完整行报 `line_too_long` 后下一行正常解析；`unterminated_oversize_stream_discards_once_and_resyncs_at_next_newline_bool=true` 验证无换行超长流只触发一次溢出计数与丢弃事件、静默丢弃后续无换行块并在下一个换行后精准恢复下一条合法消息；`line_length_equal_max_accepted_and_max_plus_one_rejected_bool=true` 用精确 20 字节与 21 字节的 JSON 行（上限设为 20）验证「等于上限放行、多 1 字节拒绝」的严格边界。

最后一行 `real_child_process_three_byte_chunks_deliver_exact_messages_and_one_error_bool=true` 启动真实 Node 子进程把包含两条中文/emoji JSON、一行坏 JSON 和一条 CRLF JSON 的字节流切成 3 字节小片以 5ms 间隔写入 stdout，父进程分帧器最终还原出的消息数组与预期三个对象 `JSON.stringify` 完全相等、错误事件恰好 1 条、子进程退出码 0 且 stderr 为空。

## 常见报错与排查对照

处理 stdio NDJSON 流时的典型错误写法与修正方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 按 LSP 习惯写 Content-Length 头解析 MCP stdio 导致双方互等挂起 | 混淆了 LSP 的头部长度分帧与 MCP stdio 的换行分隔 JSON（NDJSON） | MCP stdio 按换行符切帧；同时确认环境变量或封装层没有偷偷转成别的传输格式 |
| 中文或 emoji 消息偶发 JSON.parse 报错或内容出现乱码符号 | 对每个 data chunk 单独 toString(utf8)，多字节字符被切在 chunk 边界处各自变成替换符 | 累积 Buffer 字节并在原始字节里找 0x0A 切出完整行后再统一 toString(utf8) |
| Server 一行调试日志导致整个客户端报错退出、后续消息全部丢失 | 把整段流一次性 parse 或者遇到单行异常直接 throw 中断数据回调 | 按行独立 try/catch，坏行产出 error 事件写日志到 stderr/文件，继续处理后续行 |
| 首行解析报 SyntaxError，但用文本编辑器打开文件看着完全正常 | 输入源开头带 UTF-8 BOM（常见于 Windows PowerShell 5.1 重定向生成文件） | 对首行字节检查 EF BB BF 并可选剥离（开启 stripBom），或在源头以无 BOM 编码写出 |
| 流关闭时最后一条 JSON 永远没处理（它前面没换行符） | 解析器只在收到换行字节时发消息，流 end 时残余缓冲被丢弃 | 监听子进程/流 close 或 end 事件调用解析器 end() 方法冲刷最后一行缓冲 |
| 某个异常子进程疯狂输出不带换行的内容，客户端内存越涨越高直至崩溃 | 只拼接字符串缓冲等待换行，没有最大单行字节上限与丢弃重同步机制 | 设置合理 maxLineBytes，残余缓冲超限后丢弃并进入 discarding 模式直到下一个换行再恢复 |

## 进阶实测：强制对象校验、转义换行与裸换行区分、BOM 剥离时机、end 幂等与千行吞吐

进阶脚本 8 项协议边界与状态隔离测试全部为 `true`，补齐通用 NDJSON 到 JSON-RPC/MCP 严格对象约束的衔接。

```javascript
class NdjsonFramer {
  constructor({ maxLineBytes = 65536, stripBom = false, requireObject = false } = {}) {
    this.maxLineBytes = maxLineBytes;
    this.stripBom = stripBom;
    this.requireObject = requireObject;
    this.buf = Buffer.alloc(0);
    this.discarding = false;
    this.messageCount = 0;
    this.errorCount = 0;
    this.overflowCount = 0;
    this.firstLine = true;
  }

  _emitLine(lineBuf, events) {
    let b = lineBuf;
    if (b.length > 0 && b[b.length - 1] === 0x0D) b = b.subarray(0, b.length - 1);
    if (b.length === 0) return;
    if (b.length > this.maxLineBytes) {
      this.overflowCount += 1;
      this.errorCount += 1;
      this.firstLine = false;
      events.push({ type: 'error', reason: 'line_too_long' });
      return;
    }
    if (this.firstLine && this.stripBom && b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
      b = b.subarray(3);
    }
    this.firstLine = false;
    if (b.length === 0) return;
    try {
      const value = JSON.parse(b.toString('utf8'));
      if (this.requireObject && (typeof value !== 'object' || value === null || Array.isArray(value))) {
        this.errorCount += 1;
        events.push({ type: 'error', reason: 'not_object' });
        return;
      }
      this.messageCount += 1;
      events.push({ type: 'message', value });
    } catch {
      this.errorCount += 1;
      events.push({ type: 'error', reason: 'invalid_json' });
    }
  }

  push(chunk) {
    const events = [];
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.discarding) {
      const nl = bytes.indexOf(0x0A);
      if (nl === -1) return events;
      this.discarding = false;
      bytes = bytes.subarray(nl + 1);
    }
    this.buf = this.buf.length === 0 ? bytes : Buffer.concat([this.buf, bytes]);
    let start = 0;
    while (true) {
      const nl = this.buf.indexOf(0x0A, start);
      if (nl === -1) break;
      const line = this.buf.subarray(start, nl);
      start = nl + 1;
      this._emitLine(line, events);
    }
    this.buf = start > 0 ? Buffer.from(this.buf.subarray(start)) : this.buf;
    if (this.buf.length > this.maxLineBytes) {
      this.buf = Buffer.alloc(0);
      this.discarding = true;
      this.overflowCount += 1;
      this.errorCount += 1;
      this.firstLine = false;
      events.push({ type: 'error', reason: 'overflow_discard_started' });
    }
    return events;
  }

  end() {
    const events = [];
    if (!this.discarding && this.buf.length > 0) {
      this._emitLine(this.buf, events);
    }
    this.buf = Buffer.alloc(0);
    this.discarding = false;
    return events;
  }
}

function valuesOf(events) {
  return events.filter(e => e.type === 'message').map(e => e.value);
}

function main() {
  const fObj = new NdjsonFramer({ requireObject: true });
  const eObj = fObj.push('123\n[1,2]\nnull\n"str"\n{"jsonrpc":"2.0","id":1}\n');

  const fEsc = new NdjsonFramer();
  const oneEsc = '{"text":"line1\\nline2"}';
  const eEsc1 = fEsc.push(oneEsc + '\n');
  const fRaw = new NdjsonFramer();
  const rawTwoLines = '{"text":"line1\nline2"}\n';
  const eEsc2 = fRaw.push(rawTwoLines);

  const bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"a":1}\n', 'utf8')]);
  const fBomDefault = new NdjsonFramer();
  const eBomDef = fBomDefault.push(bom);
  const fBomStrip = new NdjsonFramer({ stripBom: true });
  const eBomStrip = fBomStrip.push(Buffer.concat([Buffer.from('\n', 'utf8'), bom]));

  const fEnd = new NdjsonFramer();
  const eEndPush = fEnd.push('{"first":1}\n{"tail":2}');
  const eEndFlush1 = fEnd.end();
  const eEndFlush2 = fEnd.end();

  const fA = new NdjsonFramer();
  const fB = new NdjsonFramer();
  const lineA = '{"stream":"A","n":12345}\n';
  const lineB = '{"stream":"B","s":"中文字节"}\n';
  const bufA = Buffer.from(lineA, 'utf8');
  const bufB = Buffer.from(lineB, 'utf8');
  const ea1 = fA.push(bufA.subarray(0, 11));
  const eb1 = fB.push(bufB.subarray(0, 19));
  const ea2 = fA.push(bufA.subarray(11));
  const eb2 = fB.push(bufB.subarray(19));
  const interleavedOk = ea1.length === 0 && eb1.length === 0 && valuesOf(ea2)[0].n === 12345 && valuesOf(eb2)[0].s === '中文字节';

  const f1000 = new NdjsonFramer();
  const lines1000 = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ seq: i, label: `item-${i}` })).join('\n') + '\n';
  const e1000 = f1000.push(lines1000);
  const v1000 = valuesOf(e1000);

  const fMem = new NdjsonFramer({ maxLineBytes: 200000 });
  const bigLine = JSON.stringify({ data: 'z'.repeat(120000) });
  const rem = '{"partial":';
  const eMem = fMem.push(bigLine + '\n' + rem);

  const fUni = new NdjsonFramer();
  const eUni = fUni.push('{"s":"\\u4e2d\\u6587","arr":[1,true,null]}\n');

  const checks = {
    require_object_option_rejects_numbers_arrays_null_but_accepts_objects_bool:
      valuesOf(eObj).length === 1 && valuesOf(eObj)[0].jsonrpc === '2.0'
      && eObj.filter(e => e.type === 'error' && e.reason === 'not_object').length === 4,
    json_escaped_newline_stays_one_line_while_raw_newline_splits_into_two_error_lines_bool:
      eEsc1.length === 1 && valuesOf(eEsc1)[0].text === 'line1\nline2' && eEsc2.length === 2 && eEsc2.every(e => e.type === 'error' && e.reason === 'invalid_json'),
    utf8_bom_first_line_fails_default_and_strips_with_option_even_after_blank_line_bool:
      eBomDef.length === 1 && eBomDef[0].type === 'error' && eBomStrip.length === 1 && valuesOf(eBomStrip)[0].a === 1,
    end_flush_emits_final_line_without_trailing_newline_and_is_idempotent_bool:
      eEndPush.length === 1 && eEndFlush1.length === 1 && valuesOf(eEndFlush1)[0].tail === 2 && eEndFlush2.length === 0 && fEnd.buf.length === 0,
    two_framer_instances_interleaved_byte_chunks_do_not_cross_contaminate_bool: interleavedOk,
    thousand_lines_single_push_all_parsed_and_message_count_exact_bool:
      e1000.length === 1000 && v1000.length === 1000 && v1000[0].seq === 0 && v1000[999].seq === 999 && f1000.messageCount === 1000,
    buffer_after_large_chunk_equals_only_unfinished_remainder_bytes_bool:
      eMem.length === 1 && valuesOf(eMem)[0].data.length === 120000 && fMem.buf.length === Buffer.byteLength(rem, 'utf8'),
    json_unicode_escape_sequences_and_literals_decoded_by_json_parse_bool:
      eUni.length === 1 && valuesOf(eUni)[0].s === '中文' && valuesOf(eUni)[0].arr.length === 3 && valuesOf(eUni)[0].arr[2] === null,
  };
  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
require_object_option_rejects_numbers_arrays_null_but_accepts_objects_bool=true
json_escaped_newline_stays_one_line_while_raw_newline_splits_into_two_error_lines_bool=true
utf8_bom_first_line_fails_default_and_strips_with_option_even_after_blank_line_bool=true
end_flush_emits_final_line_without_trailing_newline_and_is_idempotent_bool=true
two_framer_instances_interleaved_byte_chunks_do_not_cross_contaminate_bool=true
thousand_lines_single_push_all_parsed_and_message_count_exact_bool=true
buffer_after_large_chunk_equals_only_unfinished_remainder_bytes_bool=true
json_unicode_escape_sequences_and_literals_decoded_by_json_parse_bool=true
```

协议约束方面，`require_object_option_rejects_numbers_arrays_null_but_accepts_objects_bool=true` 验证了当 `requireObject: true` 时，数字 `123`、数组 `[1,2]`、`null`、字符串 `"str"` 共 4 行都会产出 `not_object` 错误事件，只有 JSON 对象 `{"jsonrpc":"2.0","id":1}` 作为 message 通过（数组在 JS 里 `typeof [] === "object"`，所以实现里专门加了 `Array.isArray(value)` 排除数组——这一细节漏掉就会误放 JSON 数组！）。而默认 `requireObject: false` 保持通用 NDJSON 兼容性。

换行转义与 BOM 是两个字节层面的精细活：`json_escaped_newline_stays_one_line_while_raw_newline_splits_into_two_error_lines_bool=true` 对比了 JSON 文本里的合法转义序列 `\\n`（两字符反斜杠+n，不含 `0x0A` 字节）与字符串里裸写未转义的换行字节——前者按字节切行仍是 1 行并正确解析出含真实换行的字符串值；后者因为字节流里出现了原始 `0x0A` 被拆成两行不完整的 JSON，产生**恰好 2 条 `invalid_json` 错误事件**（符合 NDJSON 规范——JSON 字符串内的换行在序列化时必须转义，分帧器按换行切分没有错）。`utf8_bom_first_line_fails_default_and_strips_with_option_even_after_blank_line_bool=true` 用精确的 `EF BB BF` 字节头验证了默认模式报 `invalid_json` 以及 `stripBom: true` 在前面有空行时依然能剥掉首条非空行的 BOM。

流结束、多实例隔离与性能内存由后四项收尾：`end_flush_emits_final_line_without_trailing_newline_and_is_idempotent_bool=true` 确认无换行尾行在 `end()` 时被回收且二次调用返回 `[]`、缓冲清空；`two_framer_instances_interleaved_byte_chunks_do_not_cross_contaminate_bool=true` 把两个含中文和不同字段的两个流各切两半交错喂给两个独立 `NdjsonFramer` 实例，两个实例各自缓冲、全部半行拼回后值与原文完全一致；`thousand_lines_single_push_all_parsed_and_message_count_exact_bool=true` 一次推送 1000 行 JSON 产出恰好 1000 条 message 事件，`messageCount` 精确为 1000，首尾元素序号分别为 0 和 999；`buffer_after_large_chunk_equals_only_unfinished_remainder_bytes_bool=true` 在 200KB 上限下推送一条 12 万字符的长 JSON 加一段未闭合尾巴 `{"partial":`，确认长消息解析完成后内部 `buf` 字节数精确等于那段未闭合尾巴的字节长度（已消费字节没有堆积滞留）。最后一项 `json_unicode_escape_sequences_and_literals_decoded_by_json_parse_bool=true` 确认 JSON 文本里的 `\\u4e2d\\u6587` 转义序列经 `JSON.parse` 后还原为 `'中文'`，且数组里的 `true`、`null` 字面量按 JSON 原生类型解析。

## 注意事项与适用边界

- MCP stdio 规范要求协议流使用换行分隔 JSON 且消息本身只能是 JSON-RPC 对象，接入 MCP 时建议开启 requireObject: true 并额外校验 jsonrpc 字段与 id 匹配（id 匹配本文未展开）。
- Buffer.subarray 返回的是共享底层内存的视图，本文每次循环后用 Buffer.from(...) 拷贝残余尾部确保原大 Buffer 可被垃圾回收释放；若追求极限性能可自研环形字节缓冲。
- 超长行丢弃（discarding）会从下一个换行符处盲目重同步——若垃圾流本身把一条大消息的半个 JSON 丢弃后、剩余后半段恰好以换行结束且后半段文本本身是合法 JSON（罕见极端情况），理论上可能把残片当独立消息，严格场景应直接断开异常连接。
- BOM 剥离只应针对流的第一条非空行且显式开启，不要在每条消息上都剥离字节头，以免掩盖对端编码错误。

