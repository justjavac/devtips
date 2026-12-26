---
title: StringDecoder 多字节暂存、end 冲刷与 utf16le 代理陷阱
slug: node-stringdecoder-multibyte-split-end
summary: StringDecoder 暂存残缺 UTF-8 至 end 冲刷，utf16le 代理与 base64 分组易误判。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-23'
publishedAt: '2026-09-23'
tags:
- nodejs
- stringdecoder
- utf8
- encoding
---

Node.js 的 node:string_decoder 模块提供的 StringDecoder 专门解决字节流分片把多字节字符从中间切开的问题，它在实例内部暂存每个 chunk 末尾未凑齐的字节并在后续 write 补齐后输出完整字符，但在 UTF-8、UTF-16LE、base64 与字符串入参之间的真实行为远比文档一句话复杂。

先看它最核心的 UTF-8 跨界暂存能力。如果把三字节字符 `€`（UTF-8 字节 `E2 82 AC`）拆成 1 字节加 1 字节加 1 字节分三次 `write`，前两次返回的都是长度为 0 的空字符串，第三次才一次吐出完整的 `€`（JavaScript 字符串长度为 1，`codePointAt(0)` 为 `0x20AC`）；而四字节 emoji `😀`（字节 `F0 9F 98 80`）逐字节拆成四次 `write` 时，前三次都返回长度 0，第四次返回的字符串 `length` 却是 **2**——这不是出了两个字符，而是 supplementary 字符在 JavaScript 内部用两个 UTF-16 码元表示，它的 `codePointAt(0)` 是 `0x1F600`，且与 `'😀'` 严格相等。如果缓冲了半截序列却迟迟等不到后续字节，`end()` 会把残余的不完整序列冲刷成替换字符 U+FFFD：本机实测无论残留的是 `E2`（1 字节）、`E2 82`（2 字节）还是 `F0 9F 98`（4 字节序列的前 3 字节），`end()` 返回的长度都是 **1**，且 `charCodeAt(0)` 为 `0xFFFD`。但要注意另一面的对比：字节序列本身已经“不可能再补成合法字符”时（例如后面紧跟了非延续字节 `0x41`、孤立延续字节 `0x80`、越界起始字节 `F4 90 80 80` 或 UTF-8 编码的代理项 `ED A0 80`），`write` 会**当场立即**输出对应数量的 `0xFFFD`，完全不等 `end()`，随后 `end()` 返回空串。

第二个重磅发现是 `write` 的入参类型契约和 `end` 的可选参数。在 Node v26.13.1 源码里 `write` 函数第一行就是 `if (typeof buf === 'string') return buf;`：传入 JavaScript **字符串**时根本不走字节解码器，而是原封不动立刻返回——实测用 `'latin1'` 解码器 `write('é')` 返回的是长度 1、码位 `0xE9` 的原字符串（若先转 UTF-8 字节再按 latin1 解码会变成 `c3 a9` 两个字符的 `Ã©`），用 `'latin1'` 解码器甚至 `write('€')` 都原样返回码位 `0x20AC`；更妙的是当中间还有未补齐的二进制残字节缓存时调 `write('abc')`，它直接返回 `'abc'`，缓存的 `E2 82` 原封不动留着等下一次二进制 `write` 去补齐，这会导致字符串块和缓存尾字节在最终拼接时乱序！`end()` 则可以带可选参数 `end(buf)`，源码里等价于先执行 `this.write(buf)` 再检查有无缓存字节需要冲刷；连续多次调用无参 `end()` 在第一次冲刷完后只会返回空串，而且源码注释明确保证 `end()` 之后实例可以重新拿来 `write` 新输入。

第三处是编码之间的巨大差异，尤其是 `utf16le`、`base64` 和 `ascii`。`StringDecoder('utf16le')` 对 `😀` 的 4 字节 `3D D8 00 DE` 按 1、1、2 字节分三次 `write` 时，第二次就吐出长度 1 的高代理码元 `0xD83D`，第三次吐出长度 1 的低代理码元 `0xDE00`——第三个返回串单独和 `'😀'` 比较是 **false**，而前两个半段拼接 `(u2 + u3)` 再和 `'😀'` 比较是 **true**！但如果第一次直接 `write` 完整 2 字节 `3D D8`，它又会把高代理码元缓存住（`lastNeed` 为 2）等低代理。`utf16le` 在 `end()` 时对“只剩 1 个奇数字节”的残余直接返回**空串**（长度 0，静默丢弃那半个码元字节，不补 U+FFFD），而对已缓存的完整高代理码元则吐出这个未配对的高代理码元本身。至于 `base64` 模式，它是把输入**原始字节编码成 base64 文本**（不是把 base64 文本解码），`write` 只吐满 3 字节一组的部分（`'hello'` 前 5 字节先吐 `'aGVs'`，剩下 `'bG8='` 要到 `end()` 才吐出并带等号填充）。本文所有含 U+FFFD 或代理码元的断言全部比较数值码位，输出只打印纯 ASCII 的 `=true` 键名行。

## 操作与核心参数

这段脚本作为 .mjs 用 node 直接运行，展示 UTF-8 按 1+1+1 分片暂存、解码器拼接与整段解码一致（逐块解码则产生多个替换符）、utf16le 按 1+1+2 切分代理的十六进制码值、base64 分段输出与 latin1 字符串直通。打印内容全为纯 ASCII。

```javascript
import { StringDecoder } from 'node:string_decoder';

function fffdCount(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0xFFFD) n++;
  return n;
}

const euro = Buffer.from([0xE2, 0x82, 0xAC]);
const sd = new StringDecoder('utf8');
const w1 = sd.write(euro.subarray(0, 1));
const w2 = sd.write(euro.subarray(1, 2));
const w3 = sd.write(euro.subarray(2, 3));
console.log(`euro 1+1+1 write lengths: ${w1.length}, ${w2.length}, ${w3.length}, codePoint=0x${w3.codePointAt(0).toString(16)}`);
console.log(`end after complete length: ${sd.end().length}`);

const text = 'Data:\u4e2d\u6587-\u{1F600}-end';
const full = Buffer.from(text, 'utf8');
const dec = new StringDecoder('utf8');
const good = [dec.write(full.subarray(0, 7)), dec.write(full.subarray(7, 9)), dec.write(full.subarray(9)), dec.end()].join('');
const naive = [full.subarray(0, 7).toString('utf8'), full.subarray(7, 9).toString('utf8'), full.subarray(9).toString('utf8')].join('');
console.log(`decoder matches whole buffer: ${good === full.toString('utf8')}, decoder FFFD count: ${fffdCount(good)}, naive FFFD count: ${fffdCount(naive)}`);

const sdU16 = new StringDecoder('utf16le');
const u1 = sdU16.write(Buffer.from([0x3D]));
const u2 = sdU16.write(Buffer.from([0xD8]));
const u3 = sdU16.write(Buffer.from([0x00, 0xDE]));
console.log(`utf16le 1+1+2 lengths: ${u1.length}, ${u2.length}, ${u3.length}; hex codes: ${u2.charCodeAt(0).toString(16)}, ${u3.charCodeAt(0).toString(16)}`);
console.log(`u3 alone equals emoji: ${u3 === '\u{1F600}'}, u2+u3 equals emoji: ${(u2 + u3) === '\u{1F600}'}`);

const b64 = new StringDecoder('base64');
const bw = b64.write(Buffer.from('hello'));
const be = b64.end();
console.log(`base64 write/end parts: ${bw} + ${be} => ${bw + be}`);

const rLat = new StringDecoder('latin1').write('\u00e9');
console.log(`latin1 write string charCode hex: ${rLat.charCodeAt(0).toString(16)}`);
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `new StringDecoder(encoding)` 构造器 | 创建流式字节解码器，默认 encoding 为 utf8 | 无参、undefined、null、空串均归一 utf8；utf-8 归一为 utf8，ucs2 归一为 utf16le，binary 归一为 latin1 |
| `write(buf)` 接收二进制视图输入 | 传入字节视图并返回当前能完整解码出的字符串 | 支持 Buffer、TypedArray、DataView 并尊重视图偏移与长度；不支持裸 ArrayBuffer、数组或 null |
| `write(str)` 接收字符串参数入参 | 参数为 JS 字符串时直接原样返回该字符串 | 源码首行对 string 直接 return 原串，不做 UTF-8 编码也不按解码器编码转换，且不冲刷已有缓存尾字节 |
| `end(buf)` 结束解码并冲刷残余 | 结束流并返回剩余缓存字节对应的输出，可选先喂一个 buf | 无参时把不完整 UTF-8 前缀冲刷为 1 个 U+FFFD；可传 buf 先补齐再冲刷；可重复调用且之后能复用实例 |
| UTF-8 不完整前缀缓存与坏字节冲刷规则 | 仅把仍有可能补成合法字符的末尾前缀留到下次 write | 残余 1 到 3 字节合法前缀在 end 时合成 1 个 U+FFFD；非法延续或越界序列在 write 当次立即输出多个 U+FFFD |
| UTF-16LE 代理对暂存与奇数字节残留规则 | 按 16 位码元对齐处理，高代理是否暂存取决于字节对齐路径 | 偶数字节完整写入高代理会暂存配对，1 字节补齐路径直接吐高代理码元；末尾单奇字节在 end 时返回空串被丢弃 |
| base64、hex、latin1、ascii 编码 | 将原始输入字节映射为对应编码的字符串输出 | base64 按 3 字节分组 write 只吐整组、end 补等号尾段；hex 每字节立即出 2 字符；ascii 解码会屏蔽最高位 0x80 |

## TCP 分包日志采集器把 emoji 拆成乱码的排查场景

设想你在写一个 Node.js 的 TCP 日志采集客户端：服务端把包含中文、拉丁扩展字符和多字节 emoji 的 UTF-8 日志流持续推过来，Node 的 socket `'data'` 事件每次回调给你的 `Buffer` 长度完全取决于内核 TCP 分段与读取时机——一个三字节汉字或四字节 emoji 极可能横跨两个 `data` 事件到达。

最常见的错误写法是每次收到 `chunk` 直接执行 `chunk.toString('utf8')` 然后拼接。本机实测这种逐块独立解码在含中文和 emoji 的样本流上会产生多个 U+FFFD 替换字符，拼接结果与整段 `buffer.toString('utf8')` 完全不相等：当第一块末尾恰好是 `€` 的前两个字节 `E2 82` 时，`Buffer.toString` 不知道后面还有字节要来，会立刻把这两个字节判成无效序列输出 U+FFFD，等下一块开头的 `AC` 到达时又单独变成一个孤立延续字节替换符，原本 1 个字符的位置硬生生多出两个替换符。即使像 `[E2]` 和 `[82]` 这种只收齐前两字节就断流的极端截断场景，逐块 `toString` 拼接也会得到 **2 个** U+FFFD（第一块 1 个、第二块 1 个），而 `StringDecoder('utf8')` 两次 `write` 都暂存返回空串，`end()` 只输出 **1 个** U+FFFD，与完整 `Buffer.from([0xE2, 0x82]).toString('utf8')` 的结果严格相等。

改用 `StringDecoder` 的正确姿势很简单：每个数据块调用 `decoder.write(chunk)`，把返回值按顺序收集到一个数组里（或只把非空字符串写入输出流），在底层流触发 `'end'` 事件时再调用 `decoder.end()` 把最后一次返回值也追加进去。进阶脚本在 18 组包含正常字符、截断前缀、孤立延续字节、超长编码、CESU-8 代理字节和越界码点的测试缓冲上穷举了全部 **172 种**三段切分方式，每一组把三次 `write` 和 `end()` 的输出拼接起来都与 `buffer.toString('utf8')` 完全一致（0 失配），而且没有任何一次单独返回的字符串含有孤立代理码元。也就是说对 UTF-8 而言，只要下游消费的是“拼接后的完整文本”或按字符流写入可处理跨块字符的目标，结果就是严格正确的。

但在工程落地时还有三个必须守住的纪律。第一，**不要把 `'data'` 回调里 `sd.write(chunk)` 的返回值直接当成独立完整的消息段去解析**（比如每收到一段就去切行、做正则匹配或单独 JSON.parse），对于 `utf16le` 某些切分下单独一段返回里可能只含高代理码元而低代理在下一段——拼接后完整无损，拆开逐段处理就会出问题；做按行日志切分时应把每次返回字符串追加进一个行缓冲字符串，只切出已经闭合的整行处理。第二，**只给 `write` 喂 Buffer 或 TypedArray、DataView，不要中途喂字符串**：如果上游有时给你字符串有时给你 Buffer，遇到缓存未补齐字节时 `write(string)` 会直接插队返回原字符串而留下缓存字节，最终文本顺序会被打乱；统一在上游把字符串转成 `Buffer.from(str, 'utf8')` 再喂给解码器最安全。第三，如果流结束时 `end()` 返回了非空结果，必须把它一并拼进最终结果（或写入输出目标）——半截 UTF-8 序列就是在这一步才被冲刷成 U+FFFD 的，漏调 `end()` 会让末尾不足一个完整字符的残余字节凭空消失而没有任何痕迹；反之正常完整消费后 `end()` 返回空串，调用它也没有副作用且实例状态被重置可以安全复用。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { StringDecoder } from 'node:string_decoder';

function allCharCodesAre(s, code) {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== code) return false;
  }
  return true;
}

function countCode(s, code) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === code) n++;
  }
  return n;
}

function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xDC00 || next > 0xDFFF) return true;
      i++;
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

function expectErrCode(fn, code) {
  try {
    fn();
    return false;
  } catch (e) {
    return e && e.code === code;
  }
}

function check_utf8_euro_three_writes_buffering() {
  try {
    const sd = new StringDecoder('utf8');
    const b = Buffer.from([0xE2, 0x82, 0xAC]);
    const r1 = sd.write(b.subarray(0, 1));
    const r2 = sd.write(b.subarray(1, 2));
    const r3 = sd.write(b.subarray(2, 3));
    const e1 = sd.end();
    const e2 = sd.end();
    return r1.length === 0 && r2.length === 0 && r3.length === 1 &&
      r3.codePointAt(0) === 0x20AC && r3 === '\u20ac' &&
      e1.length === 0 && e2.length === 0;
  } catch {
    return false;
  }
}

function check_utf8_emoji_4byte_splits_and_code_units() {
  try {
    const b = Buffer.from([0xF0, 0x9F, 0x98, 0x80]);
    const sd = new StringDecoder('utf8');
    const p1 = sd.write(b.subarray(0, 1));
    const p2 = sd.write(b.subarray(1, 2));
    const p3 = sd.write(b.subarray(2, 3));
    const p4 = sd.write(b.subarray(3, 4));
    const sd2 = new StringDecoder('utf8');
    const q1 = sd2.write(b.subarray(0, 2));
    const q2 = sd2.write(b.subarray(2, 4));
    return p1.length === 0 && p2.length === 0 && p3.length === 0 &&
      p4.length === 2 && p4.codePointAt(0) === 0x1F600 && p4 === '\u{1F600}' &&
      q1.length === 0 && q2.length === 2 && q2 === '\u{1F600}' &&
      sd.end().length === 0 && sd2.end().length === 0;
  } catch {
    return false;
  }
}

function check_utf8_partial_tail_flush_at_end() {
  try {
    const hexPrefixes = [[0xE2], [0xE2, 0x82], [0xF0], [0xF0, 0x9F], [0xF0, 0x9F, 0x98]];
    for (const arr of hexPrefixes) {
      const buf = Buffer.from(arr);
      const sd = new StringDecoder('utf8');
      const w = sd.write(buf);
      const en = sd.end();
      const raw = buf.toString('utf8');
      if (w.length !== 0 || en.length !== 1 || en.charCodeAt(0) !== 0xFFFD) return false;
      if (raw.length !== 1 || raw.charCodeAt(0) !== 0xFFFD) return false;
      if (sd.write(Buffer.from('xyz')) !== 'xyz' || sd.end().length !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function check_utf8_invalid_bytes_flush_immediately() {
  try {
    const sd1 = new StringDecoder('utf8');
    const a1 = sd1.write(Buffer.from([0xE2, 0x82, 0x41]));
    const sd2 = new StringDecoder('utf8');
    const a2 = sd2.write(Buffer.from([0x80]));
    const sd3 = new StringDecoder('utf8');
    const a3 = sd3.write(Buffer.from([0x80, 0xBF]));
    const sd4 = new StringDecoder('utf8');
    const a4 = sd4.write(Buffer.from([0xF4, 0x90, 0x80, 0x80]));
    const sd5 = new StringDecoder('utf8');
    const a5 = sd5.write(Buffer.from([0xED, 0xA0, 0x80]));
    return (
      a1.length === 2 && a1.charCodeAt(0) === 0xFFFD && a1.charCodeAt(1) === 0x41 && sd1.end().length === 0 &&
      a2.length === 1 && a2.charCodeAt(0) === 0xFFFD && sd2.end().length === 0 &&
      a3.length === 2 && allCharCodesAre(a3, 0xFFFD) && sd3.end().length === 0 &&
      a4.length === 4 && allCharCodesAre(a4, 0xFFFD) && sd4.end().length === 0 &&
      a5.length === 3 && allCharCodesAre(a5, 0xFFFD) && sd5.end().length === 0
    );
  } catch {
    return false;
  }
}

function check_mixed_ascii_partial_then_complete_order() {
  try {
    const sd = new StringDecoder('utf8');
    const full = Buffer.concat([Buffer.from('abc'), Buffer.from([0xE2, 0x82]), Buffer.from([0xAC]), Buffer.from('def')]);
    const p1 = sd.write(full.subarray(0, 5));
    const p2 = sd.write(full.subarray(5, 6));
    const p3 = sd.write(full.subarray(6));
    const pe = sd.end();
    return p1 === 'abc' && p1.length === 3 &&
      p2 === '\u20ac' && p2.length === 1 && p2.codePointAt(0) === 0x20AC &&
      p3 === 'def' && pe.length === 0;
  } catch {
    return false;
  }
}

function check_end_idempotent_and_reusable_after_flush() {
  try {
    const sd = new StringDecoder('utf8');
    sd.write(Buffer.from([0xE2, 0x82]));
    const e1 = sd.end();
    const e2 = sd.end();
    const e3 = sd.end();
    const wAfter = sd.write(Buffer.from('hi'));
    const eAfter = sd.end();
    return e1.length === 1 && e1.charCodeAt(0) === 0xFFFD &&
      e2.length === 0 && e3.length === 0 &&
      wAfter === 'hi' && eAfter.length === 0;
  } catch {
    return false;
  }
}

function check_end_optional_buffer_arg_semantics() {
  try {
    const sd1 = new StringDecoder('utf8');
    sd1.write(Buffer.from([0xE2, 0x82]));
    const r1 = sd1.end(Buffer.from([0xAC]));
    const r1b = sd1.end();

    const sd2 = new StringDecoder('utf8');
    sd2.write(Buffer.from([0xE2, 0x82]));
    const r2 = sd2.end(Buffer.from([0xE2]));

    const sd3 = new StringDecoder('utf8');
    const r3 = sd3.end('abc');

    const sd4 = new StringDecoder('utf16le');
    sd4.write(Buffer.from([0x41]));
    const r4 = sd4.end(Buffer.from([0x00]));

    return r1 === '\u20ac' && r1.length === 1 && r1b.length === 0 &&
      r2.length === 2 && allCharCodesAre(r2, 0xFFFD) &&
      r3 === 'abc' && r3.length === 3 &&
      r4.length === 1 && r4.charCodeAt(0) === 0x41;
  } catch {
    return false;
  }
}

function check_utf16le_surrogate_pair_not_held_across_writes() {
  try {
    const sd = new StringDecoder('utf16le');
    const b = Buffer.from([0x3D, 0xD8, 0x00, 0xDE]);
    const u1 = sd.write(b.subarray(0, 1));
    const u2 = sd.write(b.subarray(1, 2));
    const u3 = sd.write(b.subarray(2, 4));
    const en = sd.end();
    return u1.length === 0 &&
      u2.length === 1 && u2.charCodeAt(0) === 0xD83D &&
      u3.length === 1 && u3.charCodeAt(0) === 0xDE00 &&
      (u3 === '\u{1F600}') === false &&
      (u2 + u3) === '\u{1F600}' &&
      en.length === 0;
  } catch {
    return false;
  }
}

function check_utf16le_odd_byte_cache_and_drop() {
  try {
    const sd = new StringDecoder('utf16le');
    sd.write(Buffer.from([0x41]));
    const en = sd.end();
    const wAfter = sd.write(Buffer.from([0x42, 0x00]));

    const b = Buffer.from([0x3D, 0xD8, 0x41, 0x00, 0x42]);
    const sd2 = new StringDecoder('utf16le');
    const a = sd2.write(b.subarray(0, 1));
    const c = sd2.write(b.subarray(1));
    const e2 = sd2.end();

    const rawOdd = Buffer.from([0x41]).toString('utf16le');
    return en.length === 0 && wAfter.length === 1 && wAfter.charCodeAt(0) === 0x42 &&
      a.length === 0 && c.length === 2 && c.charCodeAt(0) === 0xD83D && c.charCodeAt(1) === 0x41 && e2.length === 0 &&
      rawOdd.length === 0;
  } catch {
    return false;
  }
}

function check_stream_concat_equals_whole_buffer_tostring() {
  try {
    const text = 'prefix-\u4e2d\u6587-\u03b2-\u{1F600}\u{1F680}-suffix-\u20ac';
    const buf = Buffer.from(text, 'utf8');
    const expected = buf.toString('utf8');
    const sizes = [2, 5, 1, 7, 3, 4, 2, 9, 1, 6, 11, 3, 8];
    const sd = new StringDecoder('utf8');
    const parts = [];
    const naiveParts = [];
    let pos = 0;
    let i = 0;
    while (pos < buf.length) {
      const end = Math.min(buf.length, pos + sizes[i % sizes.length]);
      const chunk = buf.subarray(pos, end);
      parts.push(sd.write(chunk));
      naiveParts.push(chunk.toString('utf8'));
      pos = end;
      i++;
    }
    parts.push(sd.end());
    const joined = parts.join('');
    const naive = naiveParts.join('');
    return joined === expected && joined === text &&
      naive !== expected && countCode(naive, 0xFFFD) >= 4 && countCode(joined, 0xFFFD) === 0;
  } catch {
    return false;
  }
}

const results = [
  ['utf8_euro_three_writes_buffering', check_utf8_euro_three_writes_buffering()],
  ['utf8_emoji_4byte_splits_and_code_units', check_utf8_emoji_4byte_splits_and_code_units()],
  ['utf8_partial_tail_flush_at_end', check_utf8_partial_tail_flush_at_end()],
  ['utf8_invalid_bytes_flush_immediately', check_utf8_invalid_bytes_flush_immediately()],
  ['mixed_ascii_partial_then_complete_order', check_mixed_ascii_partial_then_complete_order()],
  ['end_idempotent_and_reusable_after_flush', check_end_idempotent_and_reusable_after_flush()],
  ['end_optional_buffer_arg_semantics', check_end_optional_buffer_arg_semantics()],
  ['utf16le_surrogate_pair_not_held_across_writes', check_utf16le_surrogate_pair_not_held_across_writes()],
  ['utf16le_odd_byte_cache_and_drop', check_utf16le_odd_byte_cache_and_drop()],
  ['stream_concat_equals_whole_buffer_tostring', check_stream_concat_equals_whole_buffer_tostring()],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.exit(1);
}
process.stdout.write(results.map(([k]) => `${k}=true`).join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
utf8_euro_three_writes_buffering=true
utf8_emoji_4byte_splits_and_code_units=true
utf8_partial_tail_flush_at_end=true
utf8_invalid_bytes_flush_immediately=true
mixed_ascii_partial_then_complete_order=true
end_idempotent_and_reusable_after_flush=true
end_optional_buffer_arg_semantics=true
utf16le_surrogate_pair_not_held_across_writes=true
utf16le_odd_byte_cache_and_drop=true
stream_concat_equals_whole_buffer_tostring=true
```

![StringDecoder 多字节暂存、end 冲刷与 utf16le 代理陷阱 终端实测输出截图](/images/node-stringdecoder-multibyte-split-end-output.png)

基础输出前四行刻画了 UTF-8 模式下“什么该留、什么该立刻吐”的规则。`utf8_euro_three_writes_buffering=true` 验证三字节欧元符号按 1、1、1 字节三次 `write` 的返回长度依次是 `0`、`0`、`1`，第三次 `codePointAt(0)` 为 `0x20AC` 且与 `'€'` 严格相等，完整消费后连续两次 `end()` 都返回长度 0。`utf8_emoji_4byte_splits_and_code_units=true` 验证四字节 emoji 按 1、1、1、1 字节写入时前三次返回长度均为 0，第四次返回长度 **2**（两个 UTF-16 码元）而 `codePointAt(0)` 为 `0x1F600`，按 2、2 字节切分也是第一次 0、第二次 2——解释长度差异的关键就是分清“UTF-8 字节数”“UTF-16 码元数 length”与“Unicode 码点数”这三个概念。`utf8_partial_tail_flush_at_end=true` 测了五种不同长度的合法不完整前缀（`E2`、`E2 82`、`F0`、`F0 9F`、`F0 9F 98`），它们 `write` 时全部返回长度 0（说明字节都被暂存了），`end()` 时统一返回长度 **1** 且 `charCodeAt(0)` 为 `0xFFFD`，与各自单独做 `Buffer.toString('utf8')` 的结果一致；并且每次冲刷后再用该实例 `write` 字符串 `'xyz'` 的 ASCII 字节都能干净输出 `'xyz'` 再次 `end()` 为空，证明 `end()` 同时重置了内部状态。`utf8_invalid_bytes_flush_immediately=true` 则展示另一面的“当机立断”：`E2 82 41`（前缀后接了字母 `A`）在 `write` 当次就返回长度 2（第一个码元是 `0xFFFD`、第二个是 `0x41`），`end()` 长度为 0；孤立延续字节 `80` 当次返回 1 个替换码元，`80 BF` 当次返回 2 个，超出 Unicode 最大码点范围的 `F4 90 80 80` 当次返回 **4 个** `0xFFFD`（每个字节都按错误字节独立替换），而 CESU-8 形式的代理项编码 `ED A0 80` 也当次返回 **3 个** `0xFFFD`、绝不把代理码元放进 UTF-8 输出字符串里——它们的共同点都是 `end()` 返回长度 0，说明解码器只缓存“还能救活”的前缀，没救的字节当场就吐出。

第 5 到第 7 行聚焦混合拼接、`end()` 幂等与 `end(buf)` 可选参数。`mixed_ascii_partial_then_complete_order=true` 把 `'abc'` 加上半截 `E2 82` 一起 `write` 时只立即拿到 `'abc'`（长度 3，后面半截留在内部），再补一个字节 `AC` 时立即吐出 `'€'`（不重复输出前面的 `'abc'`），随后 `write` `'def'` 正常输出 `'def'`。`end_idempotent_and_reusable_after_flush=true` 验证半截字节残留时第一次 `end()` 吐出 1 个 `0xFFFD` 后，第二次、第三次再调 `end()` 都只返回长度 0（不会反复输出同一个替换符），而在 `end()` 之后继续 `write` 新内容 `'hi'` 又能正常返回 `'hi'`，印证了官方源码注释“After end() is called, the stringDecoder object can be reused for new input”。`end_optional_buffer_arg_semantics=true` 对照源码 `const ret = buf === undefined ? '' : this.write(buf)` 解释清楚了带参数 `end` 的行为：先缓存 `E2 82` 再 `end([0xAC])` 时，`end` 内部先调 `write` 把缓存补齐成 `'€'`，所以 `end` 直接返回 `'€'` 且之后再 `end()` 为空；若缓存 `E2 82` 后却传 `end([0xE2])`，新字节 `E2` 并不是合法延续字节，`write` 会先把旧缓存 `E2 82` 冲成 1 个 `0xFFFD` 并把新 `E2` 缓存起来，接着 `flush` 再把新缓存的 `E2` 冲成第 2 个 `0xFFFD`，于是 `end` 一共返回长度 **2**（两个码元都是 `0xFFFD`）；`end('abc')` 传字符串参数时走 `this.write('abc')` 的字符串直通分支返回 `'abc'`；`utf16le` 下先缓存 1 个奇字节 `0x41` 再 `end([0x00])`，则 `write` 把两个字节拼成完整码元 `0x0041` 返回字符 `'A'`（码值 `0x41`）。

最后三行聚焦 `utf16le` 的真实代理行为与 UTF-8 整流不变量。`utf16le_surrogate_pair_not_held_across_writes=true` 用字节 `3D D8 00 DE` 按 1、1、2 字节切分得到三次返回长度 `0`、`1`、`1`：第二次返回码元 `0xD83D`（高代理），第三次返回码元 `0xDE00`（低代理）；`u3 === '😀'` 严格为 **false**（`u3` 只是一个单独低代理码元长度为 1，而 `'😀'` 长度为 2），但 `(u2 + u3) === '😀'` 为 **true**，最后 `end()` 长度为 0。`utf16le_odd_byte_cache_and_drop=true` 揭示了 `utf16le` 在奇数字节残留时的特殊处理：只写 1 个字节 `0x41` 后调用无参 `end()` 返回的是长度 **0** 的空串而不是 `0xFFFD`——那半个码元字节被直接丢弃了（对照 `Buffer.from([0x41]).toString('utf16le')` 长度同样是 0，两者行为一致）；丢弃后该实例再写入 `42 00`（字母 `B` 的 UTF-16LE 字节）能正常返回码值 `0x42` 的 `'B'`。当 5 字节序列按 1 加 4 字节写入使内部总字节数为奇数时，第二次 `write` 返回长度 2（码元 `0xD83D` 和 `0x0041`）并缓存最后 1 个落单字节，该落单字节在 `end()` 时同样被丢弃。`stream_concat_equals_whole_buffer_tostring=true` 把一段含中文、`β`、emoji 与 `€` 的 UTF-8 文本按一组固定伪随机步长序列切成多段：用 `StringDecoder` 累加所有 `write` 返回值再加 `end()` 的结果与 `buf.toString('utf8')` 和原字符串都严格相等、内部 `0xFFFD` 计数为 0；而同样切片逐块调用 `chunk.toString('utf8')` 再拼接的结果既不等于原文，内部还出现了至少 4 个 `0xFFFD`——这鲜明对照出了 `StringDecoder` 存在的全部意义。

## 常见报错与排查对照

下表列出在 Node v26.13.1 中使用 StringDecoder 时常见的报错码、静默数据异常与使用误区。其中所有涉及替换符与代理码元的现象都建议在代码中用 charCodeAt 数值断言排查，不要把原始异常字符直接打进日志造成二次编码混乱。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError 错误码 ERR_UNKNOWN_ENCODING | 构造时传了不支持的编码名（如 utf32、unknown、iso-8859-1）或非字符串数字 | 只用支持的编码名（utf8、utf16le、ucs2、latin1、ascii、base64、hex 及其别名），捕获时核对 `e.code` |
| TypeError 错误码 ERR_INVALID_ARG_TYPE（write 收到参数错） | 向 write 传了裸 ArrayBuffer、普通数组、null、undefined、数字或普通对象 | 裸 ArrayBuffer 需包成 `new Uint8Array(ab)` 或 DataView 视图再传入，纯字符串虽然能传但应统一走字节 Buffer |
| 中文或 emoji 跨 chunk 解码后出现 U+FFFD 乱码 | 对每个 chunk 直接调用 `chunk.toString("utf8")` 把跨界多字节序列拆断解码 | 改用同一 StringDecoder 实例逐块 write，并在流结束时把 `end()` 返回值一并拼入结果 |
| 先缓存半字节序列后中间调 write 字符串导致输出乱序 | write 字符串直接原样返回且不冲刷内部已缓存的字节尾，后续缓存字节在更晚才吐出 | 不要在同一解码器上混用字符串入参与二进制 Buffer 入参，统一先把字符串转成 Buffer |
| utf16le 某次 write 返回的字符串含未配对代理码元 | 奇数字节切分路径下高代理码元被立即输出、低代理留到下一次 write 才输出 | 不要单独消费每次 write 的返回串，先将所有返回串按序拼接或维护完整字符缓冲再处理 |
| utf16le 流末尾奇数字节在 end 时静默丢失 | UTF-16LE 总字节数为奇数导致多出 1 个半码元字节，end 对单字节残余返回空串 | 传输 UTF-16LE 前保证字节流长度为偶数，接收端在 end 前后检查剩余字节或统计预期字节数 |
| base64 模式下 write 只返回部分字符且末尾带等号 | base64 模式是把原始字节编码成 base64 文本而非解码，write 只处理满 3 字节组 | 把各次 write 与 `end()` 的输出全部拼接起来才是完整 base64 字符串（如 aGVs 加 bG8= 才是 aGVsbG8=） |

## 全切分对拍、代理暂存双路径与编码归一进阶验证

进阶脚本深入解码器状态机与编码分支机制：对 18 组边界字节序列穷举全部三段切分点验证 UTF-8 拼接无损定理，对比 utf16le 偶数字节写入与奇数补齐路径下高代理的不同暂存行为及 `lastNeed` 状态值，实测字符串入参插队、TypedArray/DataView 视图偏移、编码别名归一化以及 base64、hex、ascii 在不同切分步长下的拼接恒等式。

```javascript
import { StringDecoder } from 'node:string_decoder';

function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xDC00 || next > 0xDFFF) return true;
      i++;
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

function expectErr(fn, name, code) {
  try {
    fn();
    return false;
  } catch (e) {
    return e && e.name === name && e.code === code;
  }
}

function check_utf8_all_splits_theorem_matrix() {
  try {
    const hexSeqs = [
      'e282ac', 'f09f9880', 'e2', 'e282', 'f0', 'f09f', 'f09f98',
      'e24182ac', 'e28241ac', 'eda080', 'c0af', 'f4908080',
      '80bf', 'c241', 'f09f41ac', 'e2ac', '41e282', 'e2e282ac',
    ];
    let total = 0;
    for (const h of hexSeqs) {
      const b = Buffer.from(h, 'hex');
      const expected = b.toString('utf8');
      for (let i = 0; i <= b.length; i++) {
        for (let j = i; j <= b.length; j++) {
          const sd = new StringDecoder('utf8');
          const w1 = sd.write(b.subarray(0, i));
          const w2 = sd.write(b.subarray(i, j));
          const w3 = sd.write(b.subarray(j));
          const we = sd.end();
          if (hasLoneSurrogate(w1) || hasLoneSurrogate(w2) || hasLoneSurrogate(w3) || hasLoneSurrogate(we)) return false;
          const out = w1 + w2 + w3 + we;
          if (out !== expected) return false;
          total++;
        }
      }
    }
    return total === 172;
  } catch {
    return false;
  }
}

function check_utf16le_concat_vs_individual_consumption() {
  try {
    const str = '\u{1F600}a\u20ac\u{1F600}\u4e2d';
    const b = Buffer.from(str, 'utf16le');
    const exp = b.toString('utf16le');
    for (let p = 0; p <= b.length; p++) {
      const sd = new StringDecoder('utf16le');
      const w1 = sd.write(b.subarray(0, p));
      const w2 = sd.write(b.subarray(p));
      const we = sd.end();
      if (w1 + w2 + we !== exp) return false;
    }
    const sdEven = new StringDecoder('utf16le');
    const e1 = sdEven.write(Buffer.from([0x3D, 0xD8]));
    const needAfterFirst = sdEven.lastNeed;
    const e2 = sdEven.write(Buffer.from([0x00, 0xDE]));
    const ee = sdEven.end();

    const sdOdd = new StringDecoder('utf16le');
    const o1 = sdOdd.write(Buffer.from([0x3D]));
    const o2 = sdOdd.write(Buffer.from([0xD8]));
    const o3 = sdOdd.write(Buffer.from([0x00, 0xDE]));
    const oe = sdOdd.end();

    const sdFlushHi = new StringDecoder('utf16le');
    sdFlushHi.write(Buffer.from([0x3D, 0xD8]));
    const flushedHi = sdFlushHi.end();

    return b.length % 2 === 0 &&
      e1.length === 0 && needAfterFirst === 2 && e2.length === 2 && e2 === '\u{1F600}' && ee.length === 0 &&
      o1.length === 0 && o2.length === 1 && o2.charCodeAt(0) === 0xD83D && o3.length === 1 && o3.charCodeAt(0) === 0xDE00 && oe.length === 0 &&
      (o2 + o3) === '\u{1F600}' &&
      flushedHi.length === 1 && flushedHi.charCodeAt(0) === 0xD83D && sdFlushHi.lastNeed === 0;
  } catch {
    return false;
  }
}

function check_string_input_bypasses_byte_decoder() {
  try {
    const rLatinE = new StringDecoder('latin1').write('\u00e9');
    const rLatinEuro = new StringDecoder('latin1').write('\u20ac');
    const rB64Str = new StringDecoder('base64').write('ab');

    const sd = new StringDecoder('utf8');
    sd.write(Buffer.from([0xE2, 0x82]));
    const ws = sd.write('abc');
    const wAfter = sd.write(Buffer.from([0xAC]));
    const we = sd.end();

    const sb = new StringDecoder('base64');
    sb.write(Buffer.from('a'));
    const wsB = sb.write('hello');
    const eb = sb.end();

    return rLatinE.length === 1 && rLatinE.charCodeAt(0) === 0xE9 &&
      rLatinEuro.length === 1 && rLatinEuro.charCodeAt(0) === 0x20AC &&
      rB64Str === 'ab' && rB64Str.length === 2 &&
      ws === 'abc' && wAfter === '\u20ac' && wAfter.codePointAt(0) === 0x20AC && we.length === 0 &&
      wsB === 'hello' && eb === 'YQ==';
  } catch {
    return false;
  }
}

function check_write_input_view_types_and_errors() {
  try {
    const ab = new ArrayBuffer(4);
    const u8 = new Uint8Array(ab);
    u8[0] = 0xFF; u8[1] = 0x41; u8[2] = 0x42; u8[3] = 0xFF;
    const rU8 = new StringDecoder('utf8').write(new Uint8Array(ab, 1, 2));
    const rDv = new StringDecoder('utf8').write(new DataView(ab, 1, 2));
    const rSub = new StringDecoder('utf8').write(Buffer.from('ZABZ').subarray(1, 3));
    const badInputs = [null, undefined, 123, {}, [0x41], new ArrayBuffer(2)];
    const allBad = badInputs.every(v => expectErr(() => new StringDecoder('utf8').write(v), 'TypeError', 'ERR_INVALID_ARG_TYPE'));
    return rU8 === 'AB' && rDv === 'AB' && rSub === 'AB' && allBad;
  } catch {
    return false;
  }
}

function check_encoding_normalization_and_unknown() {
  try {
    const pairs = [
      [undefined, 'utf8'], [null, 'utf8'], ['', 'utf8'],
      ['utf8', 'utf8'], ['utf-8', 'utf8'], ['UTF8', 'utf8'], ['UTF-8', 'utf8'],
      ['utf16le', 'utf16le'], ['UTF16LE', 'utf16le'], ['ucs2', 'utf16le'], ['ucs-2', 'utf16le'],
      ['latin1', 'latin1'], ['binary', 'latin1'], ['ascii', 'ascii'], ['base64', 'base64'], ['hex', 'hex'],
    ];
    for (const [inp, exp] of pairs) {
      if (new StringDecoder(inp).encoding !== exp) return false;
    }
    if (new StringDecoder().encoding !== 'utf8') return false;
    const badEncs = ['utf32', 'unknown', 'iso-8859-1', 0, false, 123];
    return badEncs.every(enc => expectErr(() => new StringDecoder(enc), 'TypeError', 'ERR_UNKNOWN_ENCODING'));
  } catch {
    return false;
  }
}

function check_base64_hex_grouping_and_end_padding() {
  try {
    const sdH = new StringDecoder('base64');
    const wH = sdH.write(Buffer.from('hello'));
    const eH = sdH.end();

    const sd3 = new StringDecoder('base64');
    const hel = Buffer.from('hel');
    const a1 = sd3.write(hel.subarray(0, 1));
    const a2 = sd3.write(hel.subarray(1, 2));
    const a3 = sd3.write(hel.subarray(2, 3));
    const a4 = sd3.end();

    const s1 = new StringDecoder('base64');
    s1.write(Buffer.from('a'));
    const p1 = s1.end();
    const s2 = new StringDecoder('base64');
    s2.write(Buffer.from('ab'));
    const p2 = s2.end();

    const sh = new StringDecoder('hex');
    const h1 = sh.write(Buffer.from([0xab]));
    const h2 = sh.write(Buffer.from([0xcd]));
    const he = sh.end();

    return wH === 'aGVs' && eH === 'bG8=' && (wH + eH) === 'aGVsbG8=' &&
      a1.length === 0 && a2.length === 0 && a3 === 'aGVs' && a4.length === 0 &&
      p1 === 'YQ==' && p1.length === 4 &&
      p2 === 'YWI=' && p2.length === 4 &&
      h1 === 'ab' && h2 === 'cd' && he === '';
  } catch {
    return false;
  }
}

function check_latin1_ascii_utf8_same_bytes_diverge() {
  try {
    const bytes = [0xE2, 0x82, 0xAC];
    const sdU = new StringDecoder('utf8');
    const sdL = new StringDecoder('latin1');
    const sdA = new StringDecoder('ascii');
    const u = sdU.write(Buffer.from(bytes)) + sdU.end();
    const lLens = [];
    const lParts = [];
    for (const b of bytes) {
      const r = sdL.write(Buffer.from([b]));
      lLens.push(r.length);
      lParts.push(r.charCodeAt(0));
    }
    const aParts = [];
    const aLens = [];
    for (const b of bytes) {
      const r = sdA.write(Buffer.from([b]));
      aLens.push(r.length);
      aParts.push(r.charCodeAt(0));
    }
    return u.length === 1 && u.codePointAt(0) === 0x20AC &&
      lLens.join(',') === '1,1,1' && aLens.join(',') === '1,1,1' &&
      lParts.join(',') === '226,130,172' &&
      aParts.join(',') === '98,2,44';
  } catch {
    return false;
  }
}

function check_encoding_chunk_invariance_matrix() {
  try {
    const buf8 = Buffer.from('\u4e2d\u6587\u20ac\u{1F600}ascii123', 'utf8');
    const bufRaw = Buffer.from([0x00, 0x01, 0x7F, 0x80, 0xE2, 0xAC, 0xFF, 0x10, 0x20, 0x30, 0x40]);
    const buf16 = Buffer.from('A\u{1F600}\u4e2dB', 'utf16le');
    const cases = [
      ['utf8', buf8], ['latin1', bufRaw], ['ascii', bufRaw],
      ['base64', bufRaw], ['hex', bufRaw], ['utf16le', buf16],
    ];
    const steps = [1, 2, 3, 4, 5, 6, 7];
    for (const [enc, buf] of cases) {
      const expected = buf.toString(enc);
      for (const s of steps) {
        const sd = new StringDecoder(enc);
        let pos = 0;
        const parts = [];
        while (pos < buf.length) {
          const chunk = buf.subarray(pos, Math.min(buf.length, pos + s));
          parts.push(sd.write(chunk));
          pos += s;
        }
        parts.push(sd.end());
        if (parts.join('') !== expected) return false;
        if (enc === 'utf8' && parts.some(hasLoneSurrogate)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function check_truncated_split_replacement_count_contrast() {
  try {
    const c1 = Buffer.from([0xE2]);
    const c2 = Buffer.from([0x82]);
    const naive1 = c1.toString('utf8');
    const naive2 = c2.toString('utf8');
    const naiveTotal = naive1 + naive2;

    const sd = new StringDecoder('utf8');
    const w1 = sd.write(c1);
    const w2 = sd.write(c2);
    const we = sd.end();
    const total = w1 + w2 + we;

    const whole = Buffer.from([0xE2, 0x82]).toString('utf8');
    return naiveTotal.length === 2 &&
      naive1.length === 1 && naive1.charCodeAt(0) === 0xFFFD &&
      naive2.length === 1 && naive2.charCodeAt(0) === 0xFFFD &&
      w1.length === 0 && w2.length === 0 &&
      we.length === 1 && we.charCodeAt(0) === 0xFFFD &&
      total === whole && total.length === 1;
  } catch {
    return false;
  }
}

function check_empty_writes_and_reuse_state_machine() {
  try {
    const sd = new StringDecoder('utf8');
    const e0a = sd.write(Buffer.alloc(0));
    sd.write(Buffer.from([0xE2, 0x82]));
    const e0b = sd.write(Buffer.alloc(0));
    const e0c = sd.write(Buffer.alloc(0));
    const done = sd.write(Buffer.from([0xAC]));
    const en1 = sd.end(Buffer.from('tail'));
    const en2 = sd.end();
    const wNext = sd.write(Buffer.from('fresh'));
    const en3 = sd.end();
    return e0a.length === 0 && e0b.length === 0 && e0c.length === 0 &&
      done === '\u20ac' && done.codePointAt(0) === 0x20AC &&
      en1 === 'tail' && en2.length === 0 &&
      wNext === 'fresh' && en3.length === 0;
  } catch {
    return false;
  }
}

const results = [
  ['utf8_all_splits_theorem_matrix', check_utf8_all_splits_theorem_matrix()],
  ['utf16le_concat_vs_individual_consumption', check_utf16le_concat_vs_individual_consumption()],
  ['string_input_bypasses_byte_decoder', check_string_input_bypasses_byte_decoder()],
  ['write_input_view_types_and_errors', check_write_input_view_types_and_errors()],
  ['encoding_normalization_and_unknown', check_encoding_normalization_and_unknown()],
  ['base64_hex_grouping_and_end_padding', check_base64_hex_grouping_and_end_padding()],
  ['latin1_ascii_utf8_same_bytes_diverge', check_latin1_ascii_utf8_same_bytes_diverge()],
  ['encoding_chunk_invariance_matrix', check_encoding_chunk_invariance_matrix()],
  ['truncated_split_replacement_count_contrast', check_truncated_split_replacement_count_contrast()],
  ['empty_writes_and_reuse_state_machine', check_empty_writes_and_reuse_state_machine()],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.exit(1);
}
process.stdout.write(results.map(([k]) => `${k}=true`).join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
utf8_all_splits_theorem_matrix=true
utf16le_concat_vs_individual_consumption=true
string_input_bypasses_byte_decoder=true
write_input_view_types_and_errors=true
encoding_normalization_and_unknown=true
base64_hex_grouping_and_end_padding=true
latin1_ascii_utf8_same_bytes_diverge=true
encoding_chunk_invariance_matrix=true
truncated_split_replacement_count_contrast=true
empty_writes_and_reuse_state_machine=true
```

进阶第 1 行 `utf8_all_splits_theorem_matrix=true` 给出了 UTF-8 场景下最强的正确性保证。脚本挑选了 18 组十六进制字节序列，既有正常三字节、四字节字符，也有只收 1、2、3 字节的不完整尾部、合法字符中间插坏字节（如 `E2 41 82 AC`）、过长编码（overlong，如 `C0 AF`）、UTF-16 代理项的非法 UTF-8 编码（`ED A0 80`）、超出 `U+10FFFF` 的越界编码（`F4 90 80 80`）以及连续孤立延续字节（`80 BF`）等；对每一组都穷举所有满足 `0 <= i <= j <= len` 的三段切分 `(0..i, i..j, j..end)`，共 **172 种**三段切分组合。对每一种组合都断言两件事同时成立：第一，三次 `write` 的返回值加上 `end()` 拼接后与一次性 `b.toString('utf8')` 严格 `===` 相等（0 失配）；第二，**每一次单独返回的字符串**（包括每次 `write` 和 `end` 各自的结果）都不含孤立高代理或低代理码元（脚本用 `hasLoneSurrogate` 逐个码元扫描检查，遇到高代理必须紧跟合法低代理才算配对）。这说明 StringDecoder 对 UTF-8 不仅最终拼接结果无损，而且流式输出的每个中间片段本身也是合法的 Unicode 字符串，不含半截代理。

第 2 行 `utf16le_concat_vs_individual_consumption=true` 则揭示了 `utf16le` 最精妙的双路径行为，比“它完全不跨 write 配对代理对”这一粗略说法准确得多。脚本先用 `'😀a€😀中'`（UTF-16LE 字节数 14 为偶数）测试所有逐字节切分点 `p`（从 0 到 `b.length` 的每一个整数位置，**包括奇数与偶数切点**），结果每一个切分点下 `w1 + w2 + end()` 都与 `b.toString('utf16le')` 完全相等——拼接层面永远无损。但具体单次 `write` 是否把高代理留下来，取决于本次字节对齐方式：第一组对比按 `2+2` 字节写入（第一次直接 `write` 完整 2 字节高代理 `3D D8`），第一次 `write` 返回长度 **0** 且只读兼容属性 `sd.lastNeed` 为 **2**（内部缓存了整个高代理码元并声明还缺 2 字节凑成目标序列），第二次写入低代理 `00 DE` 时直接一次吐出长度 2 的完整 `'😀'`；第二组按 `1+1+2` 写入，第一次只写 1 字节 `3D` 时 `lastNeed` 为 1（只缺 1 个字节凑满一个 16 位码元），第二次再写 1 字节 `D8` 只是填满了这 1 字节缺口，`lastNeed` 随即归零，完成码元 `0xD83D` 就在这次 `write` 被直接吐了出来（返回长度 1），不再做高代理配对暂存，第三次才吐出 `0xDE00`。第三组还验证了当 `lastNeed` 为 2（缓存着完整高代理码元）时调用 `end()`：`end()` 返回长度 **1** 的字符串，其 `charCodeAt(0)` 恰为 `0xD83D`（把未配对的高代理码元本身吐了出来，既不是空串也不是 U+FFFD），同时 `lastNeed` 复位为 0。这里提到的 `lastNeed`/`lastTotal` 在 `lib/string_decoder.js` 源码里标注为 undocumented legacy 只读兼容属性（底层状态存于每实例独立的原生 Buffer 中），本脚本在 Node v26.13.1 上实测有效，但业务代码更稳妥的做法仍是只依赖 `write`/`end` 返回值与拼接不变量。

第 3、4 两行把入参契约从源码层面钉死。`string_input_bypasses_byte_decoder=true` 直接对应源码 `if (typeof buf === 'string') return buf;`：`'latin1'` 解码器 `write('é')` 返回长度 1、码位 `0xE9`（排除了“先转 UTF-8 再按 latin1 解码”的可能，若是后者会得到 `0xC3`、`0xA9` 两个字符），`'latin1'` 解码器 `write('€')` 也原样返回长度 1 码位 `0x20AC`，`'base64'` 解码器 `write('ab')` 原样返回 `'ab'` 而不是 base64 编码结果。紧接着验证字符串插队与缓存尾字节的关系：`utf8` 解码器先缓存 `E2 82`（未输出），再调 `write('abc')` 立刻返回 `'abc'`，随后 `write` 补字节 `AC` 依然吐出 `'€'`（缓存尾字节完好未受字符串影响）且 `end()` 为空；而在 `'base64'` 解码器里先缓存 1 个原始字节 `'a'` 再 `write('hello')` 会返回 `'hello'`，最后 `end()` 才把那个缓存字节 `'a'` 编码成 `'YQ=='` 吐出来——如果使用者简单把所有返回值顺序拼接，就会得到 `'hello' + 'YQ=='`，原本排在前面的字节 `'a'` 反而排到了字符串 `'hello'` 后面。`write_input_view_types_and_errors=true` 验证底层只要求非字符串参数满足 `ArrayBufferIsView`：构造底层 4 字节 `[0xFF, 0x41, 0x42, 0xFF]`，无论用 `new Uint8Array(ab, 1, 2)` 还是 `new DataView(ab, 1, 2)` 还是 `Buffer.from('ZABZ').subarray(1, 3)`，都只读取视图范围内的字节得到 `'AB'`（视图外的 `0xFF` 不会混进来产生替换符）；而 `null`、`undefined`、`123`、普通对象 `{}`、普通数组 `[0x41]` 以及裸 `new ArrayBuffer(2)` 六种输入全部抛出 `name === 'TypeError'` 且 `code === 'ERR_INVALID_ARG_TYPE'` 的异常。

第 5 到第 8 行系统验证编码归一、分组规则与跨编码切分不变量。`encoding_normalization_and_unknown=true` 测了 17 组构造参数与默认值的 `.encoding` 属性映射：除了 `'utf8'`、`'utf-8'`、`'UTF8'` 都归一为 `'utf8'` 以及 `'ucs2'`、`'ucs-2'` 归一为 `'utf16le'` 外，本机还确认了显式传空字符串 `''`、`undefined`、`null` 和无参构造一样都归一为 `'utf8'`，`'UTF16LE'` 大小写不敏感归一为 `'utf16le'`，`'binary'` 作为 `'latin1'` 别名归一为 `'latin1'`；而 `'utf32'`、`'unknown'`、`'iso-8859-1'`（注意这个别名在 StringDecoder 里并不接受）以及数字 `0`、布尔 `false`、数字 `123` 全部抛 `TypeError` 且 `code` 为 `ERR_UNKNOWN_ENCODING`（不是默认 utf8 也不是其他错误码）。`base64_hex_grouping_and_end_padding=true` 确认 `'base64'` 编码器方向行为：`write(Buffer.from('hello'))` 只吐出前三个字节对应的 `'aGVs'`（长度 4），`end()` 吐出剩余两字节带填充的 `'bG8='`，两者拼接正好等于 `'aGVsbG8='` 也就是 `Buffer.from('hello').toString('base64')`；把 `'hel'` 按 1、1、1 字节写入时返回长度依次是 `0`、`0`、`4`（第三笔凑满 3 字节才吐出 `'aGVs'`），`end()` 为空；只写 1 字节 `'a'` 后 `end()` 返回带双等号的 `'YQ=='`（长度 4），只写 2 字节 `'ab'` 后 `end()` 返回带单等号的 `'YWI='`（长度 4）；`'hex'` 模式则每字节独立编码成 2 个十六进制字符，`write` 写入 `0xab` 和 `0xcd` 分别立刻返回 `'ab'`、`'cd'`，`end()` 返回空串（无需跨块暂存字节）。`latin1_ascii_utf8_same_bytes_diverge=true` 把同一组字节 `E2 82 AC` 送进三种解码器：`'utf8'` 得到 1 个字符码位 `0x20AC`，`'latin1'` 按 1 字节一次写三次返回长度都是 `1` 且码值依次是 `226, 130, 172`（字节值原样映射），而 `'ascii'` 三次返回长度也立即是 `1`，但码值变成了 **`98, 2, 44`**——也就是每个字节被按位与 `0x7F` 剥掉了最高位（`0xE2 & 0x7F = 0x62` 即字符 `'b'`，`0x82 & 0x7F = 0x02`，`0xAC & 0x7F = 0x2C`），Node 的 ascii 解码不是报错而是直接截掉高位。`encoding_chunk_invariance_matrix=true` 最后对 `'utf8'`、`'latin1'`、`'ascii'`、`'base64'`、`'hex'`、`'utf16le'`（偶数长度输入）六种编码分别用固定步长 `1` 到 `7` 字节切分同一段字节流，验证每一种编码在每一种步长下“全部 `write` 结果加 `end()` 拼接”都与 `buf.toString(encoding)` 完全一致，且 UTF-8 模式所有分片返回串均无孤立代理码元。

最后两行验证边界计数对比与空写入状态保持。`truncated_split_replacement_count_contrast=true` 构造了一个特别干净的反例：字节 `E2` 放在第 1 块、`82` 放在第 2 块（第 3 字节永远不来），若逐块 `toString('utf8')`，第 1 块返回长度 1 的 `0xFFFD`、第 2 块也返回长度 1 的 `0xFFFD`，拼起来长度是 **2**；而 `StringDecoder` 第 1、2 次 `write` 都返回长度 0（把 `E2` 和 `E2 82` 一直当作可补齐前缀暂存），直到 `end()` 才返回长度 1、码值 `0xFFFD` 的单替换符，结果与完整 2 字节缓冲 `Buffer.from([0xE2, 0x82]).toString('utf8')` 严格相等。这清楚解释了为什么半截前缀在 `end()` 时只产生 1 个 U+FFFD：因为解码器内部一直把它当作“一个尚未完成的字符”整体冲刷，而不是拆成独立坏字节逐个替换。`empty_writes_and_reuse_state_machine=true` 验证空缓冲 `Buffer.alloc(0)` 的幂等性：干净状态下写空 buffer 返回长度 0；已经缓存了 `E2 82` 半截字节后连续写三次空 buffer 也都返回长度 0 且不会把缓存字节提前冲掉或清空——随后补写 `AC` 依然正确吐出 `'€'`，接着调 `end(Buffer.from('tail'))` 正常带出 `'tail'`，再调一次无参 `end()` 为空，最后复用实例写 `'fresh'` 又干净输出 `'fresh'`。整个实例从暂存、空写、补齐、带参结束、重复结束到再次复用的完整状态机闭环没有任何意外。

## 注意事项与适用边界

- `utf8` 输出可能含 U+FFFD 替换符，`utf16le` 单次 `write` 返回还可能含孤立代理码元；排查时请用 charCodeAt 比对数值并先拼接成完整串再显示，避免二次编码出乱码。
- 不要把 `write` 字符串入参与 `write` Buffer 入参混用：源码对 string 直接原样返回且不冲刷已缓存字节尾，混用会让字符串插队、缓存尾字节延后吐出导致顺序错乱。
- `utf16le` 在 `end()` 遇到仅剩 1 个奇数字节时会返回空串（与 Buffer 行为一致丢弃残字节）而不补 U+FFFD；请确保字节流总长为偶数或在协议层校验帧长。
- `lastNeed`、`lastTotal` 在源码里标为 undocumented legacy 兼容只读属性，本文仅在 Node v26.13.1 实测；业务代码请优先依赖 `write`/`end` 返回值与拼接相等不变量。

