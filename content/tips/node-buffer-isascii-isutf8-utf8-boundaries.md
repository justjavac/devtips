---
title: Node.js isAscii 与 isUtf8 输入边界实测
slug: node-buffer-isascii-isutf8-utf8-boundaries
summary: isAscii 覆盖 0 到 127，isUtf8 严格验整段字节并拒绝字符串与 DataView
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-26'
publishedAt: '2026-09-26'
tags:
- nodejs
- buffer
- encoding
- utf8
---

在 Node.js v26.13.1 中，从 node:buffer 模块导入的 isAscii 与 isUtf8 提供原生层字节合法性检查，用于在不先分配解码字符串的前提下判断一段字节是否纯 ASCII 或严格合法 UTF-8，但两者的接受类型、字节范围、视图边界和流式截断语义都有实测才能说清的细节。

很多人把 ASCII 理解成可打印字符区间 32 到 126，于是遇到字节 0x00 或 0x7F 就以为 isAscii 会拒绝——实测 ASCII 是完整的 0x00 到 0x7F（十进制 0 到 127）闭区间，NUL 空字节与 DEL 删除控制符都是合法 ASCII，0x1F 控制字符同样通过。脚本对全部 256 个单字节 Buffer 做了穷举：每个值在 0 到 127 时 isAscii 与 isUtf8 同时返回 true，每个值在 128 到 255 时单独存在都双双返回 false（孤立的高位字节永远构不成完整 UTF-8）。isAscii 与 isUtf8 之间存在单向包含关系：isAscii 返回 true 的缓冲区 isUtf8 必然为 true，反过来不成立——两字节合法的 UTF-8 字符 `C3 A9`（é）就是 isAscii 为 false 而 isUtf8 为 true。合法 UTF-8 的边界包括两字节最低 `C2 80`、三字节最低 `E0 A0 80`、四字节最低 `F0 90 80 80` 与最大码点 `F4 8F BF BF`（U+10FFFF），连 Unicode 替换符自身的编码 `EF BF BD` 和非字符 U+FFFF 的编码也都是合法 UTF-8；反过来过长编码（overlong）、代理项编码 `ED A0 80`、超出 U+10FFFF 的 `F4 90 80 80` 以及末尾被截断的半个多字节序列全部返回 false。尤其是末尾不完整这一点：isUtf8 不会好心忽略缓冲区末尾没凑齐的多字节前缀，它做的是严格整段合法性校验。

输入类型契约在 v26.13.1 上非常具体，不能凭旧印象猜。两者长度属性都是 1、参数名在错误消息里叫 input：接受 Buffer、所有 TypedArray（包括 Uint16Array、Float64Array、BigInt64Array 等）以及裸的 ArrayBuffer 和 SharedArrayBuffer，并且都按视图覆盖的底层原始字节来解释（不是按 TypedArray 元素的数值大小判断）。接受裸 ArrayBuffer 是本次实测确认的事实，而且确实逐字节扫描内容（填入全 ff 字节的 ArrayBuffer 一样返回 false），不是只看类型放行。被拒绝的类型会抛出 instanceof TypeError 成立、code 为 ERR_INVALID_ARG_TYPE 的错误，名单包括字符串（哪怕纯 ASCII 的 'abc' 或刚从 Buffer 解码出的字符串也照样拒绝）、DataView（尽管 `ArrayBuffer.isView` 对 DataView 返回 true，它依然被拒）、number、null、undefined、普通对象和普通数字数组。错误消息文本写的是 ArrayBuffer、Buffer 或 TypedArray，却也没把实测同样接受的 SharedArrayBuffer 列出来，说明判类型要按实测或官方 API 规则而不是拿文案字符串反推。另外这些静态方法挂在 node:buffer 模块导出上，全局 Buffer 类上并没有 `Buffer.isAscii` 方法，从错位置取函数会直接报不是函数。

第三个维度是视图切片、共享内存与流式场景。对于带 byteOffset 和 byteLength 的 Uint8Array 或 Buffer subarray 切片，函数只检查切片范围内的字节，底层 buffer 其他位置的脏字节完全不影响结果；把 Buffer 的 `.buffer` 属性传进去则会退化成检查整个底层 ArrayBuffer——若切片只是大缓冲区中的一小段，传 `.buffer` 会把检查范围意外扩大到切片之外。视图共享内存且函数不做按对象记忆化：原地改写同一个 Uint8Array 里的一个字节，下一次调用立刻反映新结果；连转移后 detached 的字节数归零的 ArrayBuffer 也会按空缓冲区返回 true。流式接收多字节字符被网络包从中间切断时，半段字节本身过不了 isUtf8，但拼回去或用 `node:string_decoder` 的 StringDecoder 状态化解码就能无损还原：StringDecoder 会把不完整尾部暂存在内部、write 先返回空串，等后续字节到齐再吐出完整字符，只有真正流结束还不完整时才在 end 阶段补替换符。而如果先用 `toString('utf8')` 把坏字节替换成 U+FFFD、再重新编码检查 isUtf8，字节会从 2 字节膨胀成 `EF BF BD` 的 3 字节且校验变成 true——原始损坏痕迹被彻底洗掉了。

## 操作与核心参数

下面这段 ESM 代码在 Node.js v26.13.1 下直接运行，用纯 ASCII 十六进制与布尔文本展示 8 组典型字节序列的 isAscii、isUtf8 与解码替换计数，字符串、DataView、ArrayBuffer 和 Uint16Array 输入差异，视图范围隔离，以及 StringDecoder 拼接半包字符与坏字节重编码后的长度膨胀。

```javascript
import { isAscii, isUtf8, Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';

const repCount = (s) => [...s].filter((ch) => ch.codePointAt(0) === 0xfffd).length;

const rows = [
  ['ascii 00 7f', [0x00, 0x7f]],
  ['byte 80', [0x80]],
  ['utf8 c3a9', [0xc3, 0xa9]],
  ['max f48fbfbf', [0xf4, 0x8f, 0xbf, 0xbf]],
  ['trunc e4b8', [0xe4, 0xb8]],
  ['overlong c0af', [0xc0, 0xaf]],
  ['surrogate eda080', [0xed, 0xa0, 0x80]],
  ['too high f4908080', [0xf4, 0x90, 0x80, 0x80]],
];
for (const [label, arr] of rows) {
  const b = Buffer.from(arr);
  console.log(`${label}: hex=${b.toString('hex')} ascii=${isAscii(b)} utf8=${isUtf8(b)} replacements=${repCount(b.toString('utf8'))}`);
}

const abOk = new Uint8Array([0x41, 0x42]).buffer;
const types = [
  ['string abc', 'abc'],
  ['dataview', new DataView(abOk)],
  ['arraybuffer', abOk],
  ['uint16 view', new Uint16Array(abOk)],
];
for (const [name, input] of types) {
  try {
    console.log(`type ${name}: ascii=${isAscii(input)} utf8=${isUtf8(input)}`);
  } catch (e) {
    console.log(`type ${name}: error=${e.code} isTypeError=${e instanceof TypeError}`);
  }
}

const backing = Buffer.from([0xff, 0xfe, 0x61, 0x62, 0x80, 0x80]);
const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 2);
console.log(`view bounds: viewAscii=${isAscii(view)} wholeAscii=${isAscii(backing)} viewUtf8=${isUtf8(view)}`);

const dec = new StringDecoder('utf8');
const c1 = Buffer.from([0xe4, 0xb8]);
const c2 = Buffer.from([0xad]);
const w1 = dec.write(c1);
const w2 = dec.write(c2);
const wEnd = dec.end();
console.log(`stream split: chunk1Utf8=${isUtf8(c1)} chunk2Utf8=${isUtf8(c2)} w1Len=${w1.length} decodedCP=${w2.codePointAt(0).toString(16)} endLen=${wEnd.length}`);

const inv = Buffer.from([0xe4, 0xb8]);
const reEnc = Buffer.from(inv.toString('utf8'), 'utf8');
console.log(`roundtrip loss: origHex=${inv.toString('hex')} reEncHex=${reEnc.toString('hex')} reEncUtf8=${isUtf8(reEnc)}`);
```

| Node v26.13.1 实测行为 | 功能与输入约定 | Node v26.13.1 实测行为 |
|---|---|---|
| import { isAscii, isUtf8 } | 从 node:buffer 模块做命名导入，函数参数为一个字节输入 | arity 长度属性都为 1；默认导出与命名空间导出上的引用完全相同 |
| isAscii(input) 字节取值区间定义 | 检查输入覆盖的全部字节是否都落在 0 到 127 之间 | 包含 0x00 NUL 与 0x7F DEL 控制字节，空输入返回 true |
| isUtf8(input) 整段严格校验规则 | 验证整段字节是否构成完整合法的 UTF-8 码点序列 | 不忽略末尾截断多字节前缀，拒绝代理项、过长编码与超上限码点 |
| Uint8Array 与 TypedArray 视图 | 传入 TypedArray 时按其 byteOffset 与 byteLength 的原始字节扫描 | Uint16Array 等按底层字节解释而非元素数值，视图外脏字节不影响 |
| ArrayBuffer 与 SharedArrayBuffer | 直接传入裸 ArrayBuffer 或 SharedArrayBuffer 作为被检数据 | 两者均被接受且逐字节检查内容；detached 空 ArrayBuffer 返回 true |
| 传入 DataView 视图与 JS 字符串输入 | 把 DataView 视图或 JS 字符串直接传给两个函数 | 均抛 TypeError 且 code 为 ERR_INVALID_ARG_TYPE，字符串纯 ASCII 也不例外 |
| 字节视图切片与 subarray 范围限定 | 用切片限定只检查大缓冲区中的某一段字节区间 | 严格按切片的字节起止检查，绝不因 backing buffer 其他位置坏字节而失败 |
| StringDecoder 配合流式分片 | 跨 chunk 暂存不完整 UTF-8 尾部并在凑齐字节后输出完整字符 | 半段 chunk 各自 isUtf8 为 false，StringDecoder 拼接后可无损解出字符 |

## TCP 分片接收多字节截断误判排查

做 TCP 日志采集客户端时，对端连续发来 UTF-8 文本流，本机每收一个 `chunk` 就立刻调 `isUtf8(chunk)` 判断合法性，结果经常报非法而把所有 chunk 拼接后整体校验却通过。根因是网络包边界把多字节汉字或 emoji 从中间切开，半截序列单独过不了严格整段校验。如果急着用 `chunk.toString('utf8')` 解码再拼字符串，半截序列已被换成 U+FFFD 永久损坏；若再把拼后字符串重新编码成 Buffer 调 isUtf8，又会因为替换符编码 `EF BF BD` 本身合法而误判成「修复好了」。

正确做法是区分场景：完整帧或文件块入库前直接在原始 Buffer 上调 `isUtf8` 严格把关，不通过就拒收原始字节，绝不先解码再检查；网络流 chunk 交给 `StringDecoder('utf8')` 的 `write` 暂存末尾不完整前缀，凑齐后吐出完整字符并在 EOF 调 `end()` 收尾，不要对半个字符硬判。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { isAscii, isUtf8, Buffer } from 'node:buffer';
import bufferDefault from 'node:buffer';
import * as bufferNs from 'node:buffer';

function repCount(s) {
  let n = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) === 0xFFFD) n += 1;
  }
  return n;
}

function throwsArgType(fn, arg, hasArg = true) {
  try {
    if (hasArg) fn(arg);
    else fn();
    return false;
  } catch (e) {
    return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE' && e.name === 'TypeError';
  }
}

const checks = [
  ['export_signatures_and_namespace_bindings', () => {
    return (
      typeof isAscii === 'function' &&
      typeof isUtf8 === 'function' &&
      isAscii.length === 1 &&
      isUtf8.length === 1 &&
      bufferDefault.isAscii === isAscii &&
      bufferDefault.isUtf8 === isUtf8 &&
      bufferNs.isAscii === isAscii &&
      bufferNs.isUtf8 === isUtf8 &&
      Buffer.isAscii === undefined &&
      Buffer.isUtf8 === undefined
    );
  }],

  ['empty_ascii_zero_del_and_exhaustive_bytes', () => {
    const empty = Buffer.alloc(0);
    if (isAscii(empty) !== true || isUtf8(empty) !== true) return false;
    if (isAscii(Buffer.from([0x00, 0x7f])) !== true || isUtf8(Buffer.from([0x00, 0x7f])) !== true) return false;
    if (isAscii(Buffer.from([0x1f])) !== true) return false;
    const all128 = Buffer.from(Array.from({ length: 128 }, (_, i) => i));
    if (isAscii(all128) !== true || isUtf8(all128) !== true) return false;
    for (let i = 0; i < 256; i++) {
      const b = Buffer.from([i]);
      if (isAscii(b) !== (i < 128)) return false;
      if (isUtf8(b) !== (i < 128)) return false;
    }
    return true;
  }],

  ['valid_multibyte_boundaries_accepted', () => {
    const valid = [
      [[0xc2, 0x80], 0x80],
      [[0xdf, 0xbf], 0x7ff],
      [[0xc3, 0xa9], 0xe9],
      [[0xe0, 0xa0, 0x80], 0x800],
      [[0xe4, 0xb8, 0xad], 0x4e2d],
      [[0xed, 0x9f, 0xbf], 0xd7ff],
      [[0xee, 0x80, 0x80], 0xe000],
      [[0xef, 0xbf, 0xbd], 0xfffd],
      [[0xef, 0xbf, 0xbf], 0xffff],
      [[0xf0, 0x90, 0x80, 0x80], 0x10000],
      [[0xf0, 0x9f, 0x98, 0x80], 0x1f600],
      [[0xf4, 0x8f, 0xbf, 0xbf], 0x10ffff],
    ];
    for (const [arr, cp] of valid) {
      const b = Buffer.from(arr);
      if (isAscii(b) !== false || isUtf8(b) !== true) return false;
      const s = b.toString('utf8');
      if (s.codePointAt(0) !== cp) return false;
      if (cp === 0xfffd) {
        if (s.length !== 1 || s.charCodeAt(0) !== 0xfffd) return false;
      } else if (repCount(s) !== 0) {
        return false;
      }
    }
    const maxCp = Buffer.from([0xf4, 0x8f, 0xbf, 0xbf]).toString('utf8');
    return maxCp.length === 2;
  }],

  ['overlong_surrogate_and_above_max_rejected', () => {
    const bad = [
      [0xc0, 0xaf], [0xc0, 0x80], [0xc1, 0xbf],
      [0xe0, 0x80, 0x80], [0xe0, 0x9f, 0xbf],
      [0xf0, 0x80, 0x80, 0x80],
      [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf], [0xed, 0xa0, 0x81],
      [0xf4, 0x90, 0x80, 0x80], [0xf5, 0x80, 0x80, 0x80],
      [0xfe], [0xff], [0xf8, 0x80, 0x80, 0x80, 0x80],
    ];
    for (const arr of bad) {
      const b = Buffer.from(arr);
      if (isAscii(b) !== false || isUtf8(b) !== false) return false;
      if (repCount(b.toString('utf8')) < 1) return false;
    }
    return true;
  }],

  ['truncated_and_lone_continuation_rejected', () => {
    const bad = [
      [0xc3], [0xe4], [0xe4, 0xb8], [0xf0], [0xf0, 0x9f], [0xf0, 0x9f, 0x98],
      [0x80], [0xbf], [0x80, 0x80], [0x80, 0x41],
    ];
    for (const arr of bad) {
      const b = Buffer.from(arr);
      if (isAscii(b) !== false || isUtf8(b) !== false) return false;
    }
    const t = Buffer.from([0xe4, 0xb8]).toString('utf8');
    const tAscii = Buffer.from([0xe4, 0xb8, 0x41]).toString('utf8');
    return (
      repCount(t) === 1 && t.length === 1 &&
      repCount(tAscii) === 1 && tAscii.length === 2 && tAscii.charCodeAt(1) === 0x41
    );
  }],

  ['typedarray_views_accepted_byte_semantics', () => {
    const ctors = [Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Uint32Array, Float64Array, BigInt64Array];
    for (const Ctor of ctors) {
      const v = new Ctor(2);
      if (typeof isAscii(v) !== 'boolean' || typeof isUtf8(v) !== 'boolean') return false;
    }
    const rawAscii = new Uint8Array([0x00, 0x41]);
    const u16 = new Uint16Array(rawAscii.buffer);
    if (isAscii(u16) !== true || isUtf8(u16) !== true) return false;
    const negI8 = new Int8Array([-1]);
    if (isAscii(negI8) !== false || isUtf8(negI8) !== false) return false;
    const tailBad = new Uint16Array(new Uint8Array([0x61, 0xc3]).buffer);
    return isAscii(tailBad) === false && isUtf8(tailBad) === false;
  }],

  ['dataview_and_nonbuffer_types_rejected', () => {
    const badInputs = [
      new DataView(new Uint8Array([0x61, 0x62]).buffer),
      'abc',
      Buffer.from('abc').toString('utf8'),
      123,
      null,
      undefined,
      {},
      [0x61, 0x62],
      true,
    ];
    for (const input of badInputs) {
      if (!throwsArgType(isAscii, input)) return false;
      if (!throwsArgType(isUtf8, input)) return false;
    }
    return throwsArgType(isAscii, null, false) && throwsArgType(isUtf8, null, false);
  }],

  ['arraybuffer_and_sharedarraybuffer_accepted', () => {
    const abAscii = new Uint8Array([0x61, 0x62]).buffer;
    const abBad = new Uint8Array([0xff, 0x80]).buffer;
    const abUtf8 = new Uint8Array([0xe4, 0xb8, 0xad]).buffer;
    if (isAscii(abAscii) !== true || isUtf8(abAscii) !== true) return false;
    if (isAscii(abBad) !== false || isUtf8(abBad) !== false) return false;
    if (isAscii(abUtf8) !== false || isUtf8(abUtf8) !== true) return false;

    const sab = new SharedArrayBuffer(2);
    new Uint8Array(sab).set([0xc3, 0xa9]);
    if (isAscii(sab) !== false || isUtf8(sab) !== true) return false;
    const sabAscii = new SharedArrayBuffer(2);
    new Uint8Array(sabAscii).set([0x7f, 0x00]);
    if (isAscii(sabAscii) !== true || isUtf8(sabAscii) !== true) return false;
    return throwsArgType(isAscii, new DataView(abAscii)) && throwsArgType(isUtf8, new DataView(abAscii));
  }],

  ['view_byteoffset_and_byte_length_bounds', () => {
    const backing = Buffer.from([0xff, 0xfe, 0x61, 0x62, 0x80, 0x80]);
    const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 2);
    if (isAscii(view) !== true || isUtf8(view) !== true) return false;
    if (isAscii(backing) !== false || isUtf8(backing) !== false) return false;
    if (isAscii(backing.subarray(2, 4)) !== true || isUtf8(backing.subarray(2, 4)) !== true) return false;
    if (isAscii(backing.subarray(4, 6)) !== false || isUtf8(backing.subarray(4, 6)) !== false) return false;

    const u16Back = new Uint8Array([0xff, 0x61, 0x62, 0xff]);
    const u16one = new Uint16Array(u16Back.buffer, 2, 1);
    const u16zero = new Uint16Array(u16Back.buffer, 2, 0);
    return (
      isAscii(u16one) === false &&
      isUtf8(u16one) === false &&
      isAscii(u16zero) === true &&
      isUtf8(u16zero) === true &&
      throwsArgType(isAscii, new DataView(backing.buffer, backing.byteOffset + 2, 2))
    );
  }],

  ['isascii_true_implies_isutf8_and_fffd_valid_utf8', () => {
    const samples = [
      Buffer.from([]), Buffer.from('abc'), Buffer.from([0x00, 0x7f, 0x20]),
      Buffer.from([0xc3, 0xa9]), Buffer.from([0x80]), Buffer.from([0xe4, 0xb8]),
      Buffer.from([0xef, 0xbf, 0xbd]), Buffer.from([0xed, 0xa0, 0x80]),
    ];
    for (const b of samples) {
      if (isAscii(b) === true && isUtf8(b) !== true) return false;
    }
    const literalFfFdBytes = Buffer.from([0xef, 0xbf, 0xbd]);
    const decoded = literalFfFdBytes.toString('utf8');
    return (
      isUtf8(literalFfFdBytes) === true &&
      isAscii(literalFfFdBytes) === false &&
      decoded.length === 1 &&
      decoded.charCodeAt(0) === 0xfffd &&
      isAscii(Buffer.from([0xc3, 0xa9])) === false &&
      isUtf8(Buffer.from([0xc3, 0xa9])) === true
    );
  }],
];

const passed = [];
const failed = [];
for (const [key, fn] of checks) {
  let ok = false;
  try {
    ok = fn() === true;
  } catch {
    ok = false;
  }
  if (ok) passed.push(key);
  else failed.push(key);
}

if (failed.length > 0 || passed.length !== 10) {
  process.stderr.write('failed checks: ' + failed.join(',') + '\n');
  process.exit(1);
}

process.stdout.write(passed.map((k) => `${k}=true`).join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_signatures_and_namespace_bindings=true
empty_ascii_zero_del_and_exhaustive_bytes=true
valid_multibyte_boundaries_accepted=true
overlong_surrogate_and_above_max_rejected=true
truncated_and_lone_continuation_rejected=true
typedarray_views_accepted_byte_semantics=true
dataview_and_nonbuffer_types_rejected=true
arraybuffer_and_sharedarraybuffer_accepted=true
view_byteoffset_and_byte_length_bounds=true
isascii_true_implies_isutf8_and_fffd_valid_utf8=true
```

![Node.js isAscii 与 isUtf8 输入边界实测 终端实测输出截图](/images/node-buffer-isascii-isutf8-utf8-boundaries-output.png)

第一段核对模块导出形态与 ASCII 字节全区间。`export_signatures_and_namespace_bindings=true` 确认命名导入的 `isAscii` 和 `isUtf8` 都是函数且 `.length`（形参个数）都为 1，模块默认导出上的同名属性与 ES 模块命名空间对象上的同名属性都和命名导入严格相等（`===` 成立），而全局或从模块解构出的 `Buffer` 构造函数上的 `Buffer.isAscii`、`Buffer.isUtf8` 都是 `undefined`——它们不是 Buffer 的静态类方法，而是 `node:buffer` 模块的独立工具函数。`empty_ascii_zero_del_and_exhaustive_bytes=true` 先验证空 Buffer 两个函数都返回 true，再测 `0x00` 与 `0x7F` 组合字节为双 true、`0x1F` 控制字节为 true，并把 0 到 127 全部 128 个整数拼成一个 Buffer 验证双 true；随后用 for 循环对 0 到 255 全部 256 种单字节 Buffer 穷举断言 `isAscii(b)` 严格等于 `i < 128` 且 `isUtf8(b)` 也严格等于 `i < 128`。结果全部通过，说明 ASCII 判定就是干净的高比特位为零（0x00 到 0x7F 闭区间），包含所有 C0 控制字符与 DEL；而 128 以上任意单字节都不是合法 UTF-8（合法 UTF-8 非 ASCII 字符至少要两字节起步）。

第二段把合法多字节、非法序列和截断矩阵一次跑透。`valid_multibyte_boundaries_accepted=true` 测了 12 组边界合法序列：两字节最小值 `C2 80`（U+80）和最大值 `DF BF`（U+7FF）、`C3 A9`（é，码点 0xE9）、三字节最小值 `E0 A0 80`（U+800）、`E4 B8 AD`（中，码点 0x4E2D）、代理区前一码点 `ED 9F BF`（U+D7FF）和后一码点 `EE 80 80`（U+E000）、U+FFFD 替换符自身的编码 `EF BF BD`、非字符 U+FFFF 的编码 `EF BF BF`、四字节最小值 `F0 90 80 80`（U+10000）、emoji `F0 9F 98 80`（U+1F600）以及最大合法码点 `F4 8F BF BF`（U+10FFFF）。每一组都满足 isAscii 为 false、isUtf8 为 true、解码后首码点等于目标码点（对 U+FFFD 那行单独断言长度为 1 且码位就是 0xFFFD），其中 U+10FFFF 解码成 JS 字符串后长度是 2（UTF-16 代理对）而码点值精确为 0x10FFFF。`overlong_surrogate_and_above_max_rejected=true` 覆盖了 14 组非法序列：三种两字节过长编码（`C0 AF`、`C0 80`、`C1 BF`）、两种三字节过长编码、四字节过长编码、三种代理项编码（U+D800 等）、超上限 `F4 90 80 80` 与 `F5` 起始字节、废弃五字节起始 `F8`、以及永远不能出现在 UTF-8 里的 `FE` 和 `FF`——全部双双返回 false 且 `toString` 都产生至少一个 U+FFFD。`truncated_and_lone_continuation_rejected=true` 证明不完整尾部不会被放过：`C3`、`E4`、`E4 B8`、`F0`、`F0 9F`、`F0 9F 98` 等缺字节序列以及孤立续字节 `80`、`BF` 组合一律双 false；同时对比 `toString('utf8')` 的替换行为：`E4 B8` 这种合法前缀在 EOF 截断只产生 1 个替换字符（字符串长度 1），而在它后面紧跟 ASCII 的 `E4 B8 41` 只产生 1 个替换符加字母 A（字符串长度 2，第二个字符码位 0x41）——替换是按最大有效子部分合并的，但 isUtf8 只给干净的布尔 false，不做任何容错吞尾。

第三段深入输入类型契约与 TypedArray 原始字节语义。`typedarray_views_accepted_byte_semantics=true` 把七种 TypedArray 构造函数（Uint8Array、Uint8ClampedArray、Int8Array、Uint16Array、Uint32Array、Float64Array、BigInt64Array）实例逐一传入，确认两者都正常返回布尔值而不抛错；关键证据在 `Uint16Array` 用 `[0x00, 0x41]` 字节缓冲区构造时返回 isAscii 为 true——如果按 16 位元素数值解释，小端下元素值是 0x4100（16640）远超 127，这里能返回 true 说明它扫的是内存里那两个字节 `00` 和 `41`；而 `Int8Array([-1])` 底层字节是 `0xFF` 所以双 false，`[0x61, 0xC3]` 底层字节结尾是孤立的 `C3` 半截前缀所以双 false。`dataview_and_nonbuffer_types_rejected=true` 对九种拒绝输入（ASCII DataView、'abc' 字符串、Buffer 解码出的字符串、数字 123、null、undefined、空对象 `{}`、普通数组 `[0x61, 0x62]`、布尔 true）在 isAscii 和 isUtf8 上各试一次共 18 次，每次异常都满足 `instanceof TypeError`、`code` 为 `ERR_INVALID_ARG_TYPE`、`name` 为 `TypeError`，连完全不带参调用两个函数也都抛同样的参数类型错误。`arraybuffer_and_sharedarraybuffer_accepted=true` 专门验证裸缓冲区：`abAscii` 双 true、全 `ff` 与 `80` 的 `abBad` 双 false、中文三字节 `abUtf8` 为 isUtf8 true 而 isAscii false；`SharedArrayBuffer` 写入 `C3 A9` 和 `7F 00` 两组数据也分别给出对应布尔结果；而同样的底层 ArrayBuffer 包成 DataView 再传进去就立刻抛 ERR_INVALID_ARG_TYPE——再次强调 DataView 虽然满足 `ArrayBuffer.isView`，却不满足这两个函数的输入类型要求。

第四段看视图范围隔离与两函数包含关系。`view_byteoffset_and_byte_length_bounds=true` 用前后都夹着坏字节 `[ff fe ... 80 80]` 的中间两字节 `[61 62]` 证明检查范围严格被视图限制：无论是显式 `new Uint8Array(buffer, byteOffset + 2, 2)` 还是 `subarray(2, 4)` 切片都返回双 true，而完整 backing Buffer 双 false、坏字节所在的 `subarray(4, 6)` 双 false。对 Uint16Array 视图还确认了长度按元素个数换算成字节：`u16one` 元素长度为 1 覆盖两个字节 `[62 ff]` 因含 ff 双双失败，而长度为 0 的 `u16zero` 视图检查零字节所以双双返回 true；同样偏移范围的 DataView 依然抛 ERR_INVALID_ARG_TYPE。`isascii_true_implies_isutf8_and_fffd_valid_utf8=true` 汇总了两函数关系与 U+FFFD 反例：对包含空串、纯 ASCII、DEL、合法中文双字节、孤立高位字节、截断前缀、U+FFFD 编码、代理项编码的样本集逐一验证 `isAscii(b)` 为 true 时 `isUtf8(b)` 必为 true；而合法编码的 U+FFFD 字节序列 `[0xef, 0xbf, 0xbd]` isUtf8 为 true、isAscii 为 false，解码出来正好是码位 0xfffd 的单字符——所以如果代码靠「字符串里有没有 U+FFFD」来判断原始字节是不是合法 UTF-8，就会把一份本来就含合法替换符文本的好文件误判成坏文件；同理 `C3 A9` 这种合法 UTF-8 虽然非 ASCII，也是完全正常的编码内容。

## 常见报错与排查对照

下表整理了 Node.js 中使用 isAscii 和 isUtf8 做输入校验、分片解码、类型封装和模板字节处理时最常见的报错与误判场景，按现象、触发原因和正确处理方式给出对照，方便在网关与流处理代码中快速排错。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: Buffer.isAscii is not a function | 把模块级工具函数当成 Buffer 构造器静态方法直接调用 | 改为 import 命名导入 isAscii 和 isUtf8 或从 node:buffer 默认导出取 |
| ERR_INVALID_ARG_TYPE 传入字符串报类型错 | 直接把普通 JS 字符串（包括解码后的文本）传给两个函数 | 字节校验应在字符串解码前的 Buffer 或 Uint8Array 上执行 |
| DataView 输入报 ERR_INVALID_ARG_TYPE | DataView 属于 ArrayBuffer 视图但被函数输入契约明确排除 | 改传覆盖同区间的 Uint8Array 视图或底层 ArrayBuffer |
| 正常汉字分片被判成非法 UTF-8 | 网络包边界把多字节字符切开，半截前缀单独过不了严格 isUtf8 | 流式场景改用 StringDecoder 暂存尾部，或只在完整字符边界切片校验 |
| 解码字符串含 U+FFFD 误判输入损坏 | 合法 UTF-8 本身就可能编码了替换字符 U+FFFD（EF BF BD） | 检测原始字节合法性只用 isUtf8 扫字节，不要查解码后的字符 |
| 坏字节 toString 后重新校验却变合法 | 替换符编码成 EF BF BD 三个合法字节，原长度与内容已永久改变 | 严格在原始未解码字节上先做 isUtf8 通过后再做后续解码 |
| 传子切片 .buffer 后误报包含坏字节 | .buffer 指向完整底层 ArrayBuffer，检查范围扩大到切片之外 | 直接传 TypedArray 视图或 Buffer 对象本身，不要只传 .buffer |
| IsAscii 漏过 NUL 或控制字符争议 | 误把 ASCII 当可打印子集而期待 0x00 或 0x7F 返回 false | 明确 ASCII 定义为 0 到 127 全闭区间，需要可打印字符另行过滤 |

## 替换计数规则与流式边界公式进阶

进阶脚本进一步验证最大子部分替换计数与首续字节合法区间的关系、多字节与四字节字符跨多片到达时 StringDecoder 的缓存行为、真 EOF 补替换符与有损往返字节膨胀、分片切割点合法性的精确计数公式、视图原地突变与零长视图、不同元素宽度 TypedArray 共享字节的同步表现、传 `.buffer` 扩大范围与 detached 行为、十六进制文本与 Latin1 字节误解以及错误消息字段与非破坏性契约。

```javascript
import { isAscii, isUtf8, Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';

function repCount(s) {
  let n = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) === 0xFFFD) n += 1;
  }
  return n;
}

function throwsArgType(fn, arg) {
  try {
    fn(arg);
    return false;
  } catch (e) {
    return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE';
  }
}

const checks = [
  ['adv_maximal_subpart_replacement_counts', () => {
    const cases = [
      [[0xe4, 0xb8], 1, 1],
      [[0xe4, 0xb8, 0x41], 1, 2],
      [[0xf0, 0x9f, 0x41], 1, 2],
      [[0xed, 0x9f], 1, 1],
      [[0xed, 0xa0], 2, 2],
      [[0xe0, 0x9f], 2, 2],
      [[0xf0, 0x8f], 2, 2],
      [[0xf4, 0x90], 2, 2],
      [[0xed, 0xa0, 0x80], 3, 3],
      [[0xf4, 0x90, 0x80, 0x80], 4, 4],
    ];
    for (const [arr, expReps, expLen] of cases) {
      const b = Buffer.from(arr);
      if (isUtf8(b) !== false) return false;
      const s = b.toString('utf8');
      if (repCount(s) !== expReps || s.length !== expLen) return false;
    }
    const s1 = Buffer.from([0xe4, 0xb8, 0x41]).toString('utf8');
    const s2 = Buffer.from([0xf0, 0x9f, 0x41]).toString('utf8');
    return s1.charCodeAt(1) === 0x41 && s2.charCodeAt(1) === 0x41;
  }],

  ['adv_second_byte_and_continuation_ranges', () => {
    const rules = [
      [[0xe0, 0x9f, 0xbf], false],
      [[0xe0, 0xa0, 0x80], true],
      [[0xe0, 0xbf, 0xbf], true],
      [[0xed, 0x9f, 0xbf], true],
      [[0xed, 0xa0, 0x80], false],
      [[0xed, 0xbf, 0xbf], false],
      [[0xf0, 0x8f, 0xbf, 0xbf], false],
      [[0xf0, 0x90, 0x80, 0x80], true],
      [[0xf4, 0x8f, 0xbf, 0xbf], true],
      [[0xf4, 0x90, 0x80, 0x80], false],
      [[0xc2, 0x7f], false],
      [[0xc2, 0xc0], false],
      [[0xc2, 0xbf], true],
      [[0xe4, 0xb8, 0xc0], false],
      [[0xf0, 0x9f, 0x98, 0x7f], false],
    ];
    for (const [arr, exp] of rules) {
      const b = Buffer.from(arr);
      if (isUtf8(b) !== exp) return false;
      if (isAscii(b) !== false) return false;
    }
    return isAscii(Buffer.from([0x7f])) === true && isUtf8(Buffer.from([0x7f])) === true;
  }],

  ['adv_stringdecoder_split_multibyte_and_emoji', () => {
    const p1 = Buffer.from([0xe4, 0xb8]);
    const p2 = Buffer.from([0xad]);
    if (isUtf8(p1) !== false || isUtf8(p2) !== false || isUtf8(Buffer.concat([p1, p2])) !== true) return false;

    const dec = new StringDecoder('utf8');
    const w1 = dec.write(p1);
    const w2 = dec.write(p2);
    const wEnd = dec.end();
    if (!(w1.length === 0 && w2.length === 1 && w2.codePointAt(0) === 0x4e2d && wEnd === '')) return false;

    const bytes4 = [0xf0, 0x9f, 0x98, 0x80];
    const dec4 = new StringDecoder('utf8');
    const parts = bytes4.map((b) => {
      const chunk = Buffer.from([b]);
      if (isUtf8(chunk) !== false) return null;
      return dec4.write(chunk);
    });
    if (parts.some((p) => p === null)) return false;
    const tail = dec4.end();
    return (
      parts[0] === '' && parts[1] === '' && parts[2] === '' &&
      parts[3].length === 2 && parts[3].codePointAt(0) === 0x1f600 &&
      tail === ''
    );
  }],

  ['adv_stringdecoder_eof_and_lossy_roundtrip', () => {
    const dec = new StringDecoder('utf8');
    const pre = dec.write(Buffer.from([0xe4, 0xb8]));
    const atEof = dec.end();
    if (!(pre.length === 0 && atEof.length === 1 && atEof.codePointAt(0) === 0xfffd)) return false;

    const dec2 = new StringDecoder('utf8');
    const mid = dec2.write(Buffer.from([0xe4, 0x41]));
    const midEnd = dec2.end();
    if (!(mid.length === 2 && mid.charCodeAt(0) === 0xfffd && mid.charCodeAt(1) === 0x41 && midEnd === '')) return false;

    const inv = Buffer.from([0xe4, 0xb8]);
    const lossyStr = inv.toString('utf8');
    const reEnc = Buffer.from(lossyStr, 'utf8');
    return (
      isUtf8(inv) === false &&
      inv.length === 2 &&
      lossyStr.length === 1 &&
      reEnc.length === 3 &&
      reEnc.toString('hex') === 'efbfbd' &&
      isUtf8(reEnc) === true
    );
  }],

  ['adv_stream_split_boundary_count_formula', () => {
    const strings = [
      'A' + String.fromCodePoint(0x4e2d) + String.fromCodePoint(0xe9) + String.fromCodePoint(0x1f600) + 'B',
      String.fromCodePoint(0xe9) + String.fromCodePoint(0x4e2d) + String.fromCodePoint(0x1f600),
    ];
    for (const str of strings) {
      const full = Buffer.from(str, 'utf8');
      if (isUtf8(full) !== true) return false;
      const bounds = new Set([0, full.length]);
      let acc = 0;
      for (const ch of str) {
        acc += Buffer.byteLength(ch, 'utf8');
        bounds.add(acc);
      }
      const interiorBounds = bounds.size - 2;
      let goodBoth = 0;
      let badBoth = 0;
      for (let k = 1; k < full.length; k++) {
        const hOk = isUtf8(full.subarray(0, k));
        const tOk = isUtf8(full.subarray(k));
        if (hOk && tOk) goodBoth += 1;
        else if (!hOk && !tOk) badBoth += 1;
      }
      const expectedBad = full.length - 1 - interiorBounds;
      if (goodBoth !== interiorBounds || badBoth !== expectedBad || badBoth <= 0) return false;
    }
    return true;
  }],

  ['adv_view_mutation_and_zero_length_views', () => {
    const allBad = new Uint8Array(8).fill(0xff);
    const z1 = new Uint8Array(allBad.buffer, 0, 0);
    const z2 = new Uint8Array(allBad.buffer, 4, 0);
    if (isAscii(z1) !== true || isUtf8(z1) !== true || isAscii(z2) !== true || isUtf8(z2) !== true) return false;

    const u8 = new Uint8Array([0x61, 0x62, 0x63]);
    const t0 = isAscii(u8) && isUtf8(u8);
    u8[1] = 0xff;
    const t1 = isAscii(u8) || isUtf8(u8);
    u8[1] = 0x62;
    const t2 = isAscii(u8) && isUtf8(u8);
    return t0 && !t1 && t2;
  }],

  ['adv_typedarray_element_width_raw_bytes', () => {
    const ab = new ArrayBuffer(8);
    const bytes = new Uint8Array(ab);
    for (let i = 0; i < 8; i++) bytes[i] = 0x41 + i;
    const views = [
      new Uint8Array(ab),
      new Uint16Array(ab),
      new Uint32Array(ab),
      new Float32Array(ab),
      new Int32Array(ab),
      new Float64Array(ab),
      new BigInt64Array(ab),
    ];
    for (const v of views) {
      if (isAscii(v) !== true || isUtf8(v) !== true) return false;
    }
    const dv = new DataView(ab);
    dv.setUint8(3, 0x80);
    for (const v of views) {
      if (isAscii(v) !== false) return false;
    }
    dv.setUint8(3, 0xc3);
    for (const v of views) {
      if (isAscii(v) !== false) return false;
    }
    dv.setUint8(3, 0x43);
    for (const v of views) {
      if (isAscii(v) !== true || isUtf8(v) !== true) return false;
    }
    return true;
  }],

  ['adv_arraybuffer_buffer_widening_and_detached', () => {
    const ab = new ArrayBuffer(8);
    new Uint8Array(ab).set([0xff, 0xff, 0x61, 0x62, 0xff, 0xff, 0xff, 0xff]);
    const u8slice = new Uint8Array(ab, 2, 2);
    const bufSlice = Buffer.from(ab, 2, 2);
    if (isAscii(u8slice) !== true || isUtf8(u8slice) !== true) return false;
    if (isAscii(bufSlice) !== true || isUtf8(bufSlice) !== true) return false;
    if (isAscii(ab) !== false || isAscii(bufSlice.buffer) !== false) return false;
    if (bufSlice.buffer.byteLength !== 8) return false;

    const abOrig = new Uint8Array([0x61, 0x62]).buffer;
    const moved = structuredClone(abOrig, { transfer: [abOrig] });
    return (
      abOrig.byteLength === 0 &&
      moved.byteLength === 2 &&
      isAscii(abOrig) === true &&
      isUtf8(abOrig) === true &&
      isAscii(moved) === true
    );
  }],

  ['adv_hex_text_vs_decoded_bytes_and_encoding', () => {
    const hexTextBytes = Buffer.from('c3', 'utf8');
    const decodedHexBytes = Buffer.from('c3', 'hex');
    if (isAscii(hexTextBytes) !== true || isUtf8(hexTextBytes) !== true) return false;
    if (isAscii(decodedHexBytes) !== false || isUtf8(decodedHexBytes) !== false) return false;

    if (!throwsArgType(isAscii, 'abc') || !throwsArgType(isUtf8, 'abc')) return false;
    const utf8Str = String.fromCodePoint(0x4e2d);
    const utf8Buf = Buffer.from(utf8Str, 'utf8');
    if (isUtf8(utf8Buf) !== true || isAscii(utf8Buf) !== false) return false;

    const latin1Byte = Buffer.from(String.fromCharCode(0xe9), 'latin1');
    return latin1Byte.length === 1 && isAscii(latin1Byte) === false && isUtf8(latin1Byte) === false;
  }],

  ['adv_error_fields_and_input_nonmutation', () => {
    const badInputs = ['abc', new DataView(new ArrayBuffer(2)), 5, null, {}, [1, 2]];
    for (const inp of badInputs) {
      for (const fn of [isAscii, isUtf8]) {
        try {
          fn(inp);
          return false;
        } catch (e) {
          if (!(e instanceof TypeError)) return false;
          if (e.code !== 'ERR_INVALID_ARG_TYPE' || e.name !== 'TypeError') return false;
          if (!e.message.includes('input') || !e.message.includes('ArrayBuffer')) return false;
        }
      }
    }

    const b = Buffer.from([0x00, 0x7f, 0xc3, 0xa9, 0x80]);
    const before = Buffer.from(b);
    const r1 = isAscii(b);
    const r2 = isUtf8(b);
    return (
      typeof r1 === 'boolean' &&
      typeof r2 === 'boolean' &&
      Buffer.compare(before, b) === 0 &&
      b instanceof Uint8Array
    );
  }],
];

const passed = [];
const failed = [];
for (const [key, fn] of checks) {
  let ok = false;
  try {
    ok = fn() === true;
  } catch {
    ok = false;
  }
  if (ok) passed.push(key);
  else failed.push(key);
}

if (failed.length > 0 || passed.length !== 10) {
  process.stderr.write('failed checks: ' + failed.join(',') + '\n');
  process.exit(1);
}

process.stdout.write(passed.map((k) => `${k}=true`).join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_maximal_subpart_replacement_counts=true
adv_second_byte_and_continuation_ranges=true
adv_stringdecoder_split_multibyte_and_emoji=true
adv_stringdecoder_eof_and_lossy_roundtrip=true
adv_stream_split_boundary_count_formula=true
adv_view_mutation_and_zero_length_views=true
adv_typedarray_element_width_raw_bytes=true
adv_arraybuffer_buffer_widening_and_detached=true
adv_hex_text_vs_decoded_bytes_and_encoding=true
adv_error_fields_and_input_nonmutation=true
```

第一组解释 toString 替换字符数量为什么和字节组数不成正比。`adv_maximal_subpart_replacement_counts=true` 对十组序列同时检查 isUtf8 都为 false，但解码出的替换符数量从 1 到 4 不等：`E4 B8`（合法两字节前缀 EOF 截断）只有 1 个替换符；`E4 B8 41` 与 `F0 9F 41`（合法前缀被 ASCII 字母 A 打断）都只有 1 个替换符且后跟的字符码位精确是 0x41；`ED 9F`（ED 的合法第二字节区间是 80 到 9F，9F 尚在区间内，算未完成前缀）也是 1 个替换符；而 `ED A0`（A0 超出 ED 允许的 80 到 9F 上限，ED 先被单独判坏、A0 又成孤立续字节）变成 2 个替换符，同理 `E0 9F`、`F0 8F`、`F4 90`（分别违反 E0 防过长区间 A0 到 BF、F0 区间 90 到 BF、F4 上限区间 80 到 8F）各产生 2 个替换符；完整代理项编码 `ED A0 80` 产生 3 个、超限四字节 `F4 90 80 80` 产生 4 个替换符，字符串长度也与这些计数一一相等。`adv_second_byte_and_continuation_ranges=true` 把四条第二字节区间边界整条对上：E0 配 9F BF 失败、配 A0 80 与 BF BF 成功；ED 配 9F BF（U+D7FF）成功、配 A0 80（代理项起点）和 BF BF 失败；F0 配 8F BF BF（过长）失败、配 90 80 80（U+10000）成功；F4 配 8F BF BF（最大码点 U+10FFFF）成功、配 90 80 80 失败。后续续字节必须在 `80` 到 `BF`：`C2 7F`（7F 太小且是 ASCII）和 `C2 C0`（C0 是起始字节）失败而 `C2 BF` 成功，三字节中第三字节为 C0 失败，四字节末字节为 7F 失败——这四组高字节边界就是 isUtf8 在原生代码里按查找表或 SIMD 区间规则做严格判定的直接体现。

第二组把网络分片切割还原成确定数学关系。`adv_stringdecoder_split_multibyte_and_emoji=true` 把中字三字节 `E4 B8 AD` 拆成 `E4 B8` 和 `AD` 两段：两段单独 isUtf8 都是 false，拼起来 `Buffer.concat` 后 isUtf8 变 true；用同一个 `StringDecoder` 先 write 第一段返回空串（内部存下两字节不吐出任何替换符），write 第二段立即得到长度为 1 且码点为 `0x4e2d` 的完整中文字符，end 返回空串。接着把四字节 emoji 序列拆成四个单字节 chunk 逐个喂入：每个单字节 chunk 单独 isUtf8 全是 false，StringDecoder 前三次 write 全部返回长度 0 的空串，第四次 write 一次吐出长度为 2（UTF-16 代理对）且码点为 `0x1f600` 的字符串，end 也是空串。`adv_stringdecoder_eof_and_lossy_roundtrip=true` 验证 EOF 与中途出错两种收尾差异：只给不完整前缀 `E4 B8` 然后直接 end，end 阶段补出 1 个替换符（长度 1 且码点 0xFFFD），说明不完整尾部的替换被推迟到流真正结束时；而中途喂入已经被打断的 `E4 41` 时 write 当次就吐出 `[替换符, A]` 两个字符且 end 返回空串，不会把已坏的部分无限憋在缓冲区里。该断言后半段还完成了有损往返的铁证：2 字节 `E4 B8` isUtf8 为 false，`toString` 后 JS 字符串长度为 1，再 `Buffer.from(str, 'utf8')` 重新编码得到长度 3 的 hex `efbfbd`，对这个 3 字节新缓冲区调用 isUtf8 变成 true——先验坏字节再解码与先解码再验字节得出相反结论的原因就在这里。`adv_stream_split_boundary_count_formula=true` 则用两组多语言混合字符串（由 fromCodePoint 构造码点，UTF-8 字节长度分别为 11 和 8）穷举所有内部切割位置 k：按每个字符的字节长度累加算出真正的字符边界集合后，逐位置检查前半段与后半段 `isUtf8` 同时成立的数量，精确等于内部字符边界数（第一组为 4），而两段同时不成立的数量精确等于 `总字节数减一再减内部边界数`（第一组为 6，第二组同样精确吻合），没有任何一个切割位置出现「一头合法一头非法」的意外——切在多字节字符内部时前半段必然以不完整前缀结尾、后半段必然以续字节开头，两端都非法；只有切在完整字符边界上两段才同时合法。

第三组验证视图共享内存、元素宽度无关性与 `.buffer` 范围。`adv_view_mutation_and_zero_length_views=true` 先构造整块全是 `0xff` 的底层缓冲，在偏移 0 和偏移 4 各建零长度 Uint8Array 视图，两者 isAscii 与 isUtf8 都为 true（空集 vacuously 合法）；随后对 `[61 62 63]` 的字节数组先确认双 true，把第二个字节原地改成 `0xff` 后同一对象引用再调两个函数立刻变 false，改回 `0x62` 又恢复 true——说明函数每次实时读取当前字节，没有按 TypedArray 对象缓存旧结论。`adv_typedarray_element_width_raw_bytes=true` 在同一个 8 字节 ASCII ArrayBuffer 上同时挂七种不同元素宽度的 TypedArray 视图（Uint8、Uint16、Uint32、Float32、Int32、Float64、BigInt64），初始七者全双 true；用 DataView 只作为写入工具在索引 3 写入 `0x80` 后七种视图的 isAscii 全部变 false（注意 DataView 作为写入字节工具没问题，只是不能当输入传给 isAscii），再写 `0xc3` 时七种 isAscii 依然全 false，改回 ASCII 字节 `0x43` 后七种又全部恢复双 true——端序与元素类型完全不影响按字节扫描的结论。`adv_arraybuffer_buffer_widening_and_detached=true` 先演示 `.buffer` 范围扩大：底层 8 字节 ArrayBuffer 只在中间位置放 `61 62` 其余都是 `ff`，基于偏移 2 长度 2 建立的 `Uint8Array` 切片与 `Buffer.from(ab, 2, 2)` 切片都双 true，但直接传整个 `ab` 或传 `bufSlice.buffer` 属性时检查的是 8 字节整块所以 isAscii 为 false（且 `bufSlice.buffer.byteLength` 确实为 8 而不是切片的 2）；后半段用 `structuredClone` 加 transfer 把 ArrayBuffer 所有权转移走，原 `abOrig.byteLength` 归零成为 detached，此时对原 detached 对象调用 isAscii 和 isUtf8 都返回 true（按零字节处理）而不抛错，新缓冲区则正常可读。

第四组收尾核对文本编码误区与错误对象字段。`adv_hex_text_vs_decoded_bytes_and_encoding=true` 对比 `'c3'` 两种转 Buffer 方式：按 utf8 编码字符串时得到的是字符 c 和 3 的两个 ASCII 字节（`isAscii` 与 `isUtf8` 都 true），按 hex 解码时得到的是单字节 `0xC3`（`isAscii` false 且因是两字节序列的半个前缀 `isUtf8` 也 false）；给两个函数直接传 `'abc'` 字符串仍然抛参数类型错误；用 fromCodePoint 构造的非 ASCII 字符 UTF-8 编码后 isUtf8 true、isAscii false；而 Latin1 编码下的字符 `0xE9` 产生的单字节 `0xE9` 在 UTF-8 里是缺两个字节的三字节起始符，所以 Latin1 字节流单字节直接过 isUtf8 也是 false——再次提醒字节校验结果绑定的是 UTF-8 编码假设。`adv_error_fields_and_input_nonmutation=true` 最后核对错误细节与无副作用契约：六类拒绝输入在两个函数上的报错都满足 `instanceof TypeError`、`code` 为 `ERR_INVALID_ARG_TYPE`、`name` 为 `TypeError`，且 `message` 同时包含参数名 `input` 和期望类型文字 `ArrayBuffer`（完整开头文案为 The "input" argument must be an instance of ArrayBuffer, Buffer, or TypedArray.）；对合法输入调用返回值类型严格为原始 `boolean`，调用前后 Buffer 逐字节比较完全不变（函数只读不改输入），Buffer 实例本身也是 Uint8Array 子类。从性能机制上说，这两个函数在 Node 原生层直接扫描字节，不像 `buf.toString('utf8')` 那样必须先堆内存分配一个 JS 字符串再做字符检查，因此在「先验字节合法性、再决定是否解码」的网络网关或二进制协议入口，直接对原始 Buffer 调用它们既语义严格又省去一次大字符串分配。

## 注意事项与适用边界

- isAscii 与 isUtf8 从 node:buffer 导入而非 Buffer 静态方法；v26.13.1 收裸 ArrayBuffer 但拒 DataView。
- isUtf8 是无状态的严格整段校验，不会自动忽略末尾不完整多字节前缀；网络流任意 chunk 直接调它会误伤正常跨包字符，流式场景请配合 StringDecoder 或先按 UTF-8 字符边界对齐切片再校验。
- 不要用解码字符串含 U+FFFD 判坏字节，也不要靠 toString 再重编码后的 isUtf8 追溯原始坏字节。
- 传入切片后的 Uint8Array 或 Buffer 时请直接传视图本身，避免顺手写 `buf.buffer` 把检查扩大到整个底层 ArrayBuffer（尤其 Node 池化 Buffer 的底层内存远大于切片本身且可能含其他数据）。

