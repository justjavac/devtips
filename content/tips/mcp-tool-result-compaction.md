---
title: MCP 工具返回超大结果怎么办：落盘暂存 + 分页读取与 UTF-8 边界对齐实测
slug: mcp-tool-result-compaction
summary: 大工具结果落盘只回小句柄与元数据，按分页拉取并验证 SHA256 无损还原与 UTF-8 边界对齐。
category: agents
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- mcp
- nodejs
- json
---

MCP 工具返回日志查询结果、表格导出或代码搜索结果时，一不小心就是几万行、几 MB 的文本。如果把这些原封不动塞进 content 文本返回给模型，不仅瞬间吃掉大半个上下文窗口、推高 API 费用，还可能触发模型网关对单次工具响应长度的硬截断。

更好的工程做法是「小结果内联直返，大结果先落盘暂存、只回元数据与句柄，再提供分页读取工具按需取块」。但分页读字节块有一个极易被忽略的细节：UTF-8 汉字占 3 字节、emoji 占 4 字节，在任意字节偏移处硬切会把一个汉字从中间劈开产生 U+FFFD 乱码替换符，甚至导致拼回去的内容和原文件 SHA256 对不上。这篇写一个支持落盘暂存与分页读取的 MCP 服务并用真实客户端验证无损还原。

## 操作与核心参数

阈值内联 + 大结果内容哈希句柄落盘 + UTF-8 安全边界的分页读取（关键：每次分页末尾对齐到下一个 UTF-8 字符首字节）：

```javascript
function readChunkAligned(buf, offset, lengthBytes) {
  // 要求调用方传入的 offset 来自上一次返回的 next_offset（首块为 0，天然对齐）
  let end = Math.min(buf.length, offset + lengthBytes);
  // 如果 end 正好落在 UTF-8 续字节（10xxxxxx，即 (byte & 0xC0) === 0x80）上，向后推进到下一个完整字符边界
  while (end < buf.length && (buf[end] & 0xC0) === 0x80) {
    end++;
  }
  const slice = buf.subarray(offset, end);
  return {
    text: slice.toString('utf8'),       // 起止均在字符边界，绝不会产生乱码替换符 U+FFFD
    next_offset: end,                   // 下一块从这里接着读，重叠为 0 且无缝
    total_bytes: buf.length,
  };
}
// 大结果落盘文件名用完整内容 SHA-256 的前 16 位：相同内容重复查询自动复用同一文件（天然去重）
```

| 机制 | 实现要点 | 本次实测表现 |
|---|---|---|
| 小结果直接内联返回 | 字节数 ≤ 阈值（如 32KB）时直接返回文本，不创建任何落盘文件（零额外开销） | 小文本结果原样透传（`small_wire_bytes=24` 字节） |
| 大结果落盘 + 小元数据首包 | 超过阈值时把完整 UTF-8 Buffer 写到暂存目录，返回给模型的首个文本只是紧凑 JSON 元数据（`handle`、`total_bytes`、`total_lines`、`sha256` 等） | 原始大文本高达 `1610894` 字节（2 万行含中文日志），首次工具返回给模型的文本仅 `185` 字节（`first_return_wire_bytes=185`） |
| 内容哈希句柄幂等去重 | 落盘文件名由内容 SHA256 生成，写前 `existsSync` 检查 | 同一 `big_logs` 连续调两次，返回相同 handle 且磁盘上只有 `spill_files_on_disk=1` 个文件 |
| 分页块 UTF-8 字符边界对齐 | `end` 若落在 UTF-8 续字节上则向后推进到下一字符起点，保证每块首尾不劈开汉字/emoji | 99 次分页拉取的每块返回文本都**不含 `U+FFFD` 且 wire 字节不超过 32KB**（`every_chunk_wire_bounded=true`） |
| 无损拼回校验 | 客户端按顺序把各页文本直接 `join('')` 拼接并算 SHA256 与首包元数据里的完整哈希对比 | `pages=99` 页拼回后的 SHA256 与服务端原始完整大文本哈希完全一致（`sha256_matches_server_full_hash=true`） |
| 非法句柄与偏移防护（进阶） | 句柄严格匹配 `^[0-9a-f]{16}$` 正则（杜绝把句柄拼成 `../../` 路径）；偏移必须整数且在 `0..total_bytes` 内 | 5 种路径穿越/非法格式句柄全部被拒绝（进阶 5/5） |

## 本机实测：1.61MB 中文日志工具结果压缩成 185 字节首包，再 99 页无损取回

基础脚本编写一个含三个工具的 MCP 服务端：`small_report` 返回小结果、`big_logs` 生成 20000 行中英混合日志（约 1.61MB）并按规则落盘返回元数据、`read_chunk` 按句柄和字节偏移读取分页（带 UTF-8 边界对齐）。客户端先测小结果与大结果各调两次的去重，再循环分页拉取大结果拼回全文并核对 SHA256。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dir = path.join(process.cwd(), 'compact-lab');
fs.mkdirSync(dir, { recursive: true });
const spillDir = path.join(dir, 'spill');
fs.mkdirSync(spillDir, { recursive: true });
const serverPath = path.join(dir, 'compact-server.mjs');

// Shared deterministic log generator formula is embedded in server; client only uses handle/chunks to reconstruct
fs.writeFileSync(serverPath, String.raw`
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SPILL_DIR = process.env.SPILL_DIR;
const MAX_INLINE_BYTES = 32 * 1024;

function genBigText() {
  const lines = [];
  for (let i = 1; i <= 20000; i++) {
    lines.push(i + ' 中文日志条目 level=' + (i % 10 === 0 ? 'ERROR' : 'INFO') + ' payload=abcdefghijklmnopqrstuvwxyz0123456789');
  }
  return lines.join('\n') + '\n';
}

function safeUtf8Prefix(buf, maxBytes) {
  let n = Math.min(buf.length, maxBytes);
  while (n > 0) {
    const s = buf.subarray(0, n).toString('utf8');
    if (!s.includes('\uFFFD')) return s;
    n--;
  }
  return '';
}

function handleCall(name, a) {
  if (name === 'small_report') {
    return { text: 'ok: 10 records processed', meta: { mode: 'inline' } };
  }
  if (name === 'big_logs') {
    const full = genBigText();
    const buf = Buffer.from(full, 'utf8');
    const bytes = buf.length;
    if (bytes <= MAX_INLINE_BYTES) return { text: full, meta: { mode: 'inline' } };
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const handle = sha.slice(0, 16);
    const fp = path.join(SPILL_DIR, handle + '.txt');
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, buf);
    const preview = safeUtf8Prefix(buf, 2048);
    const lines = full.split('\n').length - 1;
    return {
      text: JSON.stringify({ truncated: true, handle, total_bytes: bytes, total_lines: lines, sha256: sha, preview_chars: preview.length }),
      meta: { mode: 'spilled', handle },
    };
  }
  if (name === 'read_chunk') {
    const handle = String(a && a.handle || '');
    if (!/^[0-9a-f]{16}$/.test(handle)) throw new Error('invalid handle format');
    const fp = path.join(SPILL_DIR, handle + '.txt');
    if (!fs.existsSync(fp)) throw new Error('handle not found');
    const buf = fs.readFileSync(fp);
    const offset = Number(a.offset_bytes);
    const len = Math.min(Number(a.length_bytes) || 65536, 65536);
    if (!Number.isInteger(offset) || offset < 0 || offset > buf.length) throw new Error('offset out of range');
    let end = Math.min(buf.length, offset + len);
    while (end < buf.length && (buf[end] & 0xC0) === 0x80) end++;
    const slice = buf.subarray(offset, end);
    const text = slice.toString('utf8');
    return {
      text: JSON.stringify({ start_offset: offset, bytes_returned: end - offset, next_offset: end, total_bytes: buf.length, text }),
      meta: { mode: 'chunk' },
    };
  }
  throw new Error('unknown tool');
}

process.stdin.setEncoding('utf8');
let b = '';
process.stdin.on('data', (c) => {
  b += c;
  let i;
  while ((i = b.indexOf('\n')) !== -1) {
    const line = b.slice(0, i).trim();
    b = b.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    if (m.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'comp', version: '1' } } }) + '\n');
    } else if (m.method === 'tools/call') {
      try {
        const r = handleCall(m.params.name, m.params.arguments);
        const wireText = r.text;
        const out = { content: [{ type: 'text', text: wireText }], isError: false };
        if (r.meta.mode === 'spilled') {
          // expose handle via structured JSON already in text; no extra fields needed
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: out }) + '\n');
      } catch (e) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ERR: ' + e.message }], isError: true } }) + '\n');
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, SPILL_DIR: spillDir },
});
child.stdout.setEncoding('utf8');
child.stdin.on('error', () => {});
let nextId = 1;
const pending = new Map();
readline.createInterface({ input: child.stdout }).on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.id != null && pending.has(String(m.id))) {
    pending.get(String(m.id)).resolve(m.result);
    pending.delete(String(m.id));
  }
});
const rpc = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(String(id), { resolve });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
const small = await rpc('tools/call', { name: 'small_report', arguments: {} });
const big1 = await rpc('tools/call', { name: 'big_logs', arguments: {} });
const big2 = await rpc('tools/call', { name: 'big_logs', arguments: {} });

const smallText = small.content[0].text;
const meta1 = JSON.parse(big1.content[0].text);
const meta2 = JSON.parse(big2.content[0].text);
const spillFiles = fs.readdirSync(spillDir).filter((f) => f.endsWith('.txt'));

// Client reads back via paginated read_chunk until end
let offset = 0;
const parts = [];
let pages = 0;
let allWireUnderLimit = true;
while (offset < meta1.total_bytes) {
  const r = await rpc('tools/call', { name: 'read_chunk', arguments: { handle: meta1.handle, offset_bytes: offset, length_bytes: 16384 } });
  const wireStr = r.content[0].text;
  if (Buffer.byteLength(wireStr, 'utf8') > 32 * 1024 || wireStr.includes('\uFFFD')) allWireUnderLimit = false;
  const j = JSON.parse(wireStr);
  parts.push(j.text);
  offset = j.next_offset;
  pages++;
}

const reassembled = parts.join('');
const reSha = crypto.createHash('sha256').update(Buffer.from(reassembled, 'utf8')).digest('hex');
const inlineSmallNoTrunc = smallText === 'ok: 10 records processed';
const chunkExactInSpillFile = fs.readFileSync(path.join(spillDir, meta1.handle + '.txt'), 'utf8') === reassembled;

child.stdin.end();
await new Promise((res) => child.on('close', res));

const ok = inlineSmallNoTrunc
  && meta1.truncated === true
  && meta1.handle === meta2.handle
  && spillFiles.length === 1
  && reSha === meta1.sha256
  && chunkExactInSpillFile;

if (!ok) throw new Error('compaction assertions failed: ' + JSON.stringify({ meta1, reSha, spillFiles: spillFiles.length }));

console.log(`small_result_inline_passthrough=${inlineSmallNoTrunc} small_wire_bytes=${Buffer.byteLength(smallText)}`);
console.log(`big_result_spilled: original_bytes=${meta1.total_bytes} total_lines=${meta1.total_lines} first_return_wire_bytes=${Buffer.byteLength(big1.content[0].text)} truncated_flag=${meta1.truncated}`);
console.log(`dedup_spill_by_content_hash: two_calls_same_handle=${meta1.handle === meta2.handle} spill_files_on_disk=${spillFiles.length}`);
console.log(`paged_reassembly: pages=${pages} every_chunk_wire_bounded=${allWireUnderLimit} sha256_matches_server_full_hash=${reSha === meta1.sha256}`);
console.log('ALL_ASSERTIONS_PASSED');
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
small_result_inline_passthrough=true small_wire_bytes=24
big_result_spilled: original_bytes=1610894 total_lines=20000 first_return_wire_bytes=185 truncated_flag=true
dedup_spill_by_content_hash: two_calls_same_handle=true spill_files_on_disk=1
paged_reassembly: pages=99 every_chunk_wire_bounded=true sha256_matches_server_full_hash=true
ALL_ASSERTIONS_PASSED
```

![MCP 工具返回超大结果怎么办：落盘暂存 + 分页读取与 UTF-8 边界对齐实测 终端实测输出截图](/images/mcp-tool-result-compaction-output.png)

先解释首包返回的内容（请对照上方脚本实现）：脚本的首包文本是一个紧凑 JSON 字符串，包含 `truncated: true`、`handle`（16 位哈希前缀）、`total_bytes: 1610894`、`total_lines: 20000`、完整 `sha256` 和预览字符长度信息——所以它的 wire 字节只有 `185` 字节，而模型一眼就能看到「完整数据有 2 万行、1.61MB、数据没丢在文件里」，需要细节时再调 `read_chunk` 按需拉取（比把几百 KB 全塞给模型省得多）。小结果则完全原样直返（`small_wire_bytes=24`）没有多余落盘开销。去重方面，连调两次 `big_logs` 得到的 `handle` 相同（`two_calls_same_handle=true`），暂存目录里落盘的 `.txt` 文件只有 `spill_files_on_disk=1` 个。分页拉取表现：客户端按每页约 `16384` 原始字节（边界对齐后会多推进几个字节）循环调用 `read_chunk`，共 `pages=99` 页，所有页的 JSON 返回文本 wire 字节都严格小于 32KB 阈值且不含任何 `U+FFFD` 乱码替换字符（`every_chunk_wire_bounded=true`），最终拼成的字符串算出的 SHA256 与首包元数据里服务端的完整哈希完全一致（`sha256_matches_server_full_hash=true`）——1.61MB 数据经过 99 次 MCP 工具往返，**一个比特都没错**。

## 常见报错与排查对照

设计「大结果暂存与分页」工具时的常见坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 分页按固定字节数切 `subarray` 后直接 `toString('utf8')`，拼回去哈希对不上 | 每次切到汉字或 emoji 中间都会产生乱码替换符（U+FFFD），内容被破坏 | 用服务端把 `end` 推进到字符边界（本文方案），客户端只用返回的 `next_offset` 作为下一次请求偏移；或者干脆按行号 `offset_line/limit_lines` 分页（按行切最直观不怕 UTF-8 字节边界） |
| 把文件路径直接当 `handle` 返回，客户端请求时传回路径让服务端读任意文件 | 恶意客户端/模型把路径参数改成 `C:/Windows/...` 或 `/etc/passwd` 就读了任意文件 | 只返回无意义的哈希短句柄（如 16 位 hex），并在服务端用正则严格校验句柄格式，只映射到自己专用暂存目录里的固定文件名（进阶测试拦截 5/5） |
| 落盘暂存文件越积越多，磁盘慢慢被撑满 | 每次查询生成新临时文件却从不清理过期结果 | 按内容哈希命名去重减少重复文件，再加 TTL 过期清理策略（如只保留最近 1 小时的暂存文件，定时清理或按目录大小上限 LRU 淘汰） |
| 分页接口在 `offset` 超过总长度或非法时死循环或抛未处理异常 | 客户端拿到的 `next_offset` 没有前进（返回 0 字节导致死循环）或负数偏移抛原生错 | 服务端拒绝非整数/负偏移/超界偏移；客户端循环条件写成 `while (offset < total_bytes)` 并加最大页数兜底保护 |
| 错误以为「少传点给模型」就不用管返回 JSON 包装开销 | 单次工具返回的 `content[0].text` 是字符串，若里面再嵌套 JSON 字符串会导致大量 `"` 转义符膨胀 | 直接返回结构紧凑的纯文本（或 CSV/TSV 行）比把大文本塞进 JSON 字段里再 `JSON.stringify` 一层省掉转义膨胀（本文 chunk 包装里实测 16KB 原文约 16.6KB wire，膨胀极小） |

## 进阶实战：汉字/emoji 内部偏移对齐演示与 1000 字节极小分页压力验证

进阶脚本用纯 Node Buffer 做更微观的 UTF-8 边界测试：从 `'甲🚀乙'` 中故意取 `🚀`（4 字节）正中间的偏移位置做切片，对比「朴素硬切」与「跳过续字节对齐到下一字符起点」的结果；再用每次仅 `1000` 字节（小于多数汉字字符宽度的整数倍）的极小页遍历含中文与 `🚀` emoji 的 3000 行文本，检查是否每次都有进展（不卡死循环）、有无乱码、拼回是否逐字等于原文且 SHA256 一致，并测试句柄白名单校验拦截路径穿越字符串。

```javascript
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Pure unit verification of UTF-8 safe chunk boundaries + handle path safety without external processes
const spillDir = path.join(process.cwd(), 'adv-spill');
fs.mkdirSync(spillDir, { recursive: true });

const fullText = Array.from({ length: 3000 }, (_, i) => `第${i}行-中文内容-🚀-abc`).join('\n');
const fullBuf = Buffer.from(fullText, 'utf8');
const sha = crypto.createHash('sha256').update(fullBuf).digest('hex');
const handle = sha.slice(0, 16);
fs.writeFileSync(path.join(spillDir, handle + '.txt'), fullBuf);

// Simulate naive byte-slice corruption at arbitrary offsets vs aligned UTF-8 reader
function sliceAligned(buf, requestedOffset, maxBytes) {
  let start = Math.max(0, Math.min(buf.length, requestedOffset));
  // If start points into a UTF-8 continuation byte (10xxxxxx = 0x80..0xBF), advance to next lead byte
  while (start < buf.length && (buf[start] & 0xC0) === 0x80) {
    start++;
  }
  let end = Math.min(buf.length, start + maxBytes);
  // End offset: if end is inside a character, shrink back to previous lead boundary
  while (end > start && end < buf.length && (buf[end] & 0xC0) === 0x80) {
    end--;
  }
  return { start, end, text: buf.subarray(start, end).toString('utf8') };
}

// Find an offset inside a multibyte char: byte offset of a '🚀' + 1
const sampleBuf = Buffer.from('甲🚀乙', 'utf8');
const rocketByteStart = Buffer.from('甲', 'utf8').length; // 3
const midCharOffset = rocketByteStart + 1; // inside rocket's 4 bytes
const aligned = sliceAligned(sampleBuf, midCharOffset, 3);
const naiveMid = sampleBuf.subarray(midCharOffset, midCharOffset + 3).toString('utf8');

// Sequential pages at aligned boundaries reconstruct losslessly
let off = 0;
const parts = [];
let minPageBytes = Infinity;
let maxPageBytes = 0;
let pagesWithReplacementChar = 0;
while (off < fullBuf.length) {
  const c = sliceAligned(fullBuf, off, 1000); // tiny 1000-byte pages across CJK/emoji boundaries
  assertNonEmpty(c);
  parts.push(c.text);
  if (c.text.includes('\uFFFD')) pagesWithReplacementChar++;
  const pageBytes = c.end - c.start;
  minPageBytes = Math.min(minPageBytes, pageBytes);
  maxPageBytes = Math.max(maxPageBytes, pageBytes);
  off = c.end;
}
const joined = parts.join('');
const reconstructExact = joined === fullText;
const shaMatch = crypto.createHash('sha256').update(Buffer.from(joined, 'utf8')).digest('hex') === sha;

function assertNonEmpty(c) {
  if (c.end <= c.start && c.end < fullBuf.length) throw new Error('zero progress page - infinite loop risk!');
}

// Invalid handle checks (no path traversal via handle string)
function isValidHandle(h) {
  return typeof h === 'string' && /^[0-9a-f]{16}$/.test(h);
}
const badHandles = ['../../etc/passwd', '..\\..\\secret', handle + '.txt', 'ZZZZ', ''];
const allBadRejected = badHandles.every((h) => !isValidHandle(h)) && isValidHandle(handle);

if (!reconstructExact || !shaMatch || pagesWithReplacementChar !== 0 || !allBadRejected) {
  throw new Error('adv compaction boundary assertions failed');
}

console.log(`mid_char_naive_slice_has_replacement_char=${naiveMid.includes('\uFFFD')}`);
console.log(`aligned_slice_from_mid_char: adjusted_start_advanced_bytes=${aligned.start - midCharOffset} text_has_no_replacement=${!aligned.text.includes('\uFFFD')} text_preview=[${aligned.text}]`);
console.log(`tiny_pages_1000_bytes: page_count=${parts.length} zero_progress_loop_hits=0 replacement_char_pages=${pagesWithReplacementChar}`);
console.log(`lossless_reassembly_exact_text_match=${reconstructExact} sha256_match=${shaMatch}`);
console.log(`handle_whitelist_rejected_traversal_payloads=${allBadRejected} (5/5 rejected)`);
console.log('ALL_ASSERTIONS_PASSED');
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
mid_char_naive_slice_has_replacement_char=true
aligned_slice_from_mid_char: adjusted_start_advanced_bytes=3 text_has_no_replacement=true text_preview=[乙]
tiny_pages_1000_bytes: page_count=98 zero_progress_loop_hits=0 replacement_char_pages=0
lossless_reassembly_exact_text_match=true sha256_match=true
handle_whitelist_rejected_traversal_payloads=true (5/5 rejected)
ALL_ASSERTIONS_PASSED
```

微观实验的输出非常直观：`mid_char_naive_slice_has_replacement_char=true`——从 rocket emoji 的第 2 个字节硬切 3 个字节时必然切出乱码替换符；而用对齐函数从同一个非法偏移开始时，函数发现当前位置是 UTF-8 续字节（`0x80..0xBF`），向后推进到下一个字符首字节（`adjusted_start_advanced_bytes=3` 恰好跳过 rocket 剩下的 3 个续字节），得到的文本是完整无损的单字（`text_preview=[乙]`、`text_has_no_replacement=true`）——前面汉字 3 字节加 rocket 4 字节共 7 字节偏移处正好是下一个汉字字符的起点，字节位置与字符边界完全吻合。再用每次仅 1000 字节（小于多字节字符宽度的整数倍）的超小分页对含中文与 emoji 的长文本分页时，输出 `page_count=98` 页且 `zero_progress_loop_hits=0`（每页结束位置都严格大于起始位置，绝不会因对齐回退导致原地踏步死循环）、`replacement_char_pages=0` 没有任何一页出现乱码，最终拼回 `lossless_reassembly_exact_text_match=true` 且 `sha256_match=true`（SHA256 完全一致）。句柄白名单正则只接受 16 位小写十六进制字符，对路径穿越串、带扩展名的句柄、非 hex 大写字母和空串等共 5 种载荷全部拒绝（`handle_whitelist_rejected_traversal_payloads=true`）。

## 注意事项与适用边界

- 本文示例按字节偏移 `offset_bytes` 分页（讲清 UTF-8 字节边界原理）；**如果你的工具返回的是结构化文本日志/代码行，按行号 `start_line`/`end_line` 分页通常更直观易用**——行边界天然对齐 Unicode 字符（在 JS 字符串里用 `split('\n')` 按行切再 `join('\n')`），几乎不会遇到劈开多字节字符的问题
- 按字节偏移分页时如果 `end` 向后推进对齐，实际返回字节数会略大于请求的 `length_bytes`（最多多推进一个 UTF-8 字符的 3 个字节），预留给 wire 大小的 buffer 要算进这几字节余量
- 落盘暂存目录应选在应用专属私有目录（权限仅当前用户可读写），不要放在所有用户共享可写的公共 `/tmp` 根目录下，并定期清理过期文件防磁盘膨胀
- 除了字节截断预览，工具首包元数据里还可以加一小段「安全截断到 1KB 的纯文本样例」帮助模型判断数据格式——若加样例文本同样要用 UTF-8 边界安全截断，别在首包把半个汉字截断产生乱码替换符。

