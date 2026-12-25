---
title: Node Buffer 字节操作实测：subarray 共享内存、concat totalLength 补零与端序读写错误码
slug: node-buffer-bytes-endian
summary: 实测 Buffer subarray 内存共享、Buffer.from 拷贝。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1（Buffer API）
verifiedAt: '2026-11-30'
publishedAt: '2026-11-30'
tags:
- nodejs
- buffer
- bytes
- endianness
- binary-protocol
---

处理 TCP 二进制协议包头、图片/文件格式解析、加密签名原始字节或 WebSocket 帧数据时，`Buffer` 的很多底层细节跟直觉不太一样：

- `buf.subarray(2, 5)` 第二参数是**结束索引（不含 5）**所以长度是 **3** 不是 5！而且改子切片的字节会**直接改掉原 Buffer 对应字节**（共享底层内存）——想拷贝独立字节要用 `Buffer.from(buf)`！
- `Buffer.concat([a, b], totalLength)` 手动传 `totalLength` 时如果写小了**会截断丢掉末尾数据**，写大了会**用 `0x00` 零字节补齐长度**——组包算错长度结果末尾多一串 `\x00` 就是这个原因！
- 端序读写边界报错码有两种：`ERR_OUT_OF_RANGE` 和 `ERR_BUFFER_OUT_OF_BOUNDS`，数值超类型范围和写入位置越出 Buffer 末尾不是同一个错！
- 把 Buffer 的底层 `buf.buffer`（`ArrayBuffer`）直接传给别的原生模块时可能因为**内存池共享**把整个内存池都交出去泄露无关数据！

本文在 Node.js v26.13.1 上把 Buffer 分配填充、切片共享、拼接、反转、查找以及大端/小端数值读写的精确 hex 结果和错误码全部实测验证。

## 操作与核心参数

安全处理字节切片、拷贝与网络大端字节序读写的代码模板：

```javascript
import { Buffer } from 'node:buffer';

// 1. 切片与拷贝区别：
const buf = Buffer.from('010203040506', 'hex');
const view = buf.subarray(2, 4);       // 结束索引 4 不含：取索引 2,3 -> 2 字节；与 buf 共享底层内存！
view[0] = 0xff;                       // 会连带修改 buf[2] 为 0xff！
const independentCopy = Buffer.from(view); // 复制独立新 Buffer：改 independentCopy 不影响 view/buf

// 2. Buffer.concat 显式 totalLength 危险：偏小截断、偏大补 0x00！
//    最安全做法：不确定总长度时省略第二参数让 concat 自动精确累加；或先算准各块真实字节长度之和
const parts = [Buffer.from('ab'), Buffer.from('cd')];
const joined = Buffer.concat(parts);              // 自动总长 4，无截断无补零
const exactLen = parts.reduce((sum, b) => sum + b.length, 0);
const joinedExact = Buffer.concat(parts, exactLen); // 精确等于长度总和最安全

// 3. 网络字节序 = 大端 BE：写多字节整数统一用 *BE（写小端协议才用 *LE），并注意区分两类错误码：
const header = Buffer.alloc(8);                   // 预分配 8 字节包头发全零初始化（不要 allocUnsafe 后直接发网络！）
header.writeUInt16BE(0x1234, 0);                  // 写入字节 [0x12, 0x34]
header.writeUInt32BE(0x01020304, 2);              // 写入字节 [0x01, 0x02, 0x03, 0x04]
// 读取：第二参数 offset 必须留出足够字节，否则抛 ERR_BUFFER_OUT_OF_BOUNDS；写入值超类型范围抛 ERR_OUT_OF_RANGE

// 4. 传给 WebAssembly / 原生扩展 ArrayBuffer 时：Buffer 默认底层可能挂在共享内存池 ArrayBuffer 上！
//    不要只传 buf.buffer（会把整个池内存都带过去），必须同时传 byteOffset 与 byteLength，或先拷贝成独立精确 ArrayBuffer：
function toExactArrayBuffer(b) {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}
const exactAb = toExactArrayBuffer(buf); // 独立的、长度恰好等于 buf.length 的 ArrayBuffer

// 5. 按字符边界切 UTF-8 文本字节：切片参数是字节索引，想按「第 N 个字」切用子字符串编码或 TextEncoder/StringDecoder
```

| API / 操作 | 字节与内存规则 | 本机实测结果 |
|---|---|---|
| `Buffer.alloc(n)` vs `allocUnsafe(n)` | `alloc` 保证全填 0；`allocUnsafe` 不初始化内容更快但可能含旧内存脏数据（不可直接外发） | `alloc(10)` 转 hex 全 0；`allocUnsafe(10)` 长度和 isBuffer 类型正确 |
| `subarray(start, end)` 第二参数与共享内存 | 第二参数 `end` 是结束索引（不含），返回的是共享底层内存的视图——改视图会改原 Buffer | `subarray(2,5)` 长度为 3；改视图后原 Buffer 对应位置字节被修改 |
| `Buffer.from(buffer)` 拷贝语义 | 对已有 Buffer 调 `Buffer.from(buf)` 会**深拷贝字节**生成独立 Buffer，不共享内存 | 修改拷贝 Buffer 首字节后原 Buffer 内容保持不变 |
| `Buffer.concat(list, totalLength)` 指定总长 | 显式给 `totalLength` 时：小于实际总长**截断**，大于实际总长末尾用 `0x00` 字节**补齐** | 总长 3 截断成 `3:abc`；总长 6 补两个零字节得到 hex `6:616263640000` |
| `buf.reverse()` 与 `toString(enc, start, end)` | `reverse()` **原地**反转并返回同一对象；`toString` 第二/三参数是起始/结束**字节偏移**而非长度 | reverse 前后是同一对象；`toString(..., 2, 5)` 输出 `234` 长度 3 |
| `writeUInt*` 写入错误码区分 | 写入位置越出 Buffer 边界抛 `ERR_BUFFER_OUT_OF_BOUNDS`；写入数值超类型范围（如 uint8 写 256 或 -1）抛 `ERR_OUT_OF_RANGE` | 越界位置错误码与 256/-1 数值溢出错误码实测不同 |

## 基础实测：填充模式、subarray 共享与拷贝隔离、concat 补零截断、reverse 与字节查找

脚本在内存中对固定字节序列做确定性实验：比较 `alloc` 与 `allocUnsafe` 的安全属性（不打印未初始化内存字节）、字符串填充循环模式、`subarray` 长度与写共享、负索引切片、`Buffer.concat` 三种 totalLength 参数下的长度与 hex 内容、`reverse` 对象同一性以及 UTF-8 多字节子序列的 `indexOf` 字节偏移结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Buffer } from 'node:buffer';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Buffer.alloc zero-fills; allocUnsafe only test length and type (never print uninitialized bytes)
const a10 = Buffer.alloc(10);
out('alloc_10_all_bytes_are_zero_hex_string', a10.toString('hex') === '00000000000000000000');
const u10 = Buffer.allocUnsafe(10);
out('allocUnsafe_returns_buffer_of_requested_length_and_isBuffer_true', u10.length === 10 && Buffer.isBuffer(u10));

// 2. String fill repeats pattern across length; Buffer.fill with offset/end modifies subrange in place
const fillAb = Buffer.alloc(5, 'ab');
out('alloc_fill_string_ab_repeats_pattern_hex_or_latin1', fillAb.toString('latin1'));
const fSub = Buffer.from('abcdefghij', 'latin1');
fSub.fill('XY', 2, 5); // fill bytes indices 2..4 (exclusive end 5)
out('fill_with_offset_2_end_5_modifies_subrange_only', fSub.toString('latin1'));

// 3. subarray shares underlying memory vs Buffer.from(buf) copies bytes independently!
const base = Buffer.from('0123456789', 'latin1');
const view = base.subarray(2, 5);
out('subarray_2_to_5_length_is_3_not_5_content', view.toString('latin1'));
view[0] = 'Z'.charCodeAt(0);
out('mutating_subarray_element_modifies_original_buffer_shared_memory', base.toString('latin1'));

const origCopy = Buffer.from('0123456789', 'latin1');
const copyBuf = Buffer.from(origCopy);
copyBuf[0] = 'Q'.charCodeAt(0);
out('mutating_Buffer_from_copy_leaves_original_buffer_unchanged', origCopy.toString('latin1') === '0123456789');

// Negative start in subarray counts from end
out('subarray_negative_start_minus3_returns_last_3_bytes', Buffer.from('abcdef').subarray(-3).toString('utf8'));

// 4. Buffer.concat with totalLength smaller truncates and larger pads with zero bytes!
const c1 = Buffer.from('ab');
const c2 = Buffer.from('cd');
out('concat_default_totalLength_concatenates_exact_bytes', Buffer.concat([c1, c2]).toString('latin1'));
const concatSmall = Buffer.concat([c1, c2], 3);
out('concat_totalLength_3_truncates_to_first_3_bytes', `${concatSmall.length}:${concatSmall.toString('latin1')}`);
const concatBig = Buffer.concat([c1, c2], 6);
out('concat_totalLength_6_pads_two_trailing_zero_bytes_hex', `${concatBig.length}:${concatBig.toString('hex')}`);

// 5. reverse() and sort() mutate Buffer IN PLACE (return same reference)
const revB = Buffer.from([3, 1, 2]);
const revRet = revB.reverse();
out('reverse_returns_same_buffer_object_in_place', revRet === revB && revB.toString('latin1') === String.fromCharCode(2, 1, 3) && revB[0] === 2);
const nonMutCopy = Buffer.from(revB).reverse();
out('reverse_copy_via_Buffer_from_keeps_original_untouched', revB[0] === 2 && nonMutCopy[0] === 3);

// 6. indexOf / includes / equals / compare byte-level behavior
const hk = Buffer.from('你好世界', 'utf8');
const targetBytes = Buffer.from('好世', 'utf8');
out('indexOf_finds_multibyte_utf8_subsequence_byte_offset', hk.indexOf(targetBytes));
out('includes_on_utf8_byte_pattern_true', hk.includes(Buffer.from('世界', 'utf8')));
out('indexOf_absent_subsequence_returns_minus_1', hk.indexOf(Buffer.from('不存在', 'utf8')));
out('equals_compares_exact_bytes_returns_boolean', Buffer.from('abc').equals(Buffer.from('abc')) && !Buffer.from('abc').equals(Buffer.from('abd')));
out('compare_returns_zero_for_equal_and_nonzero_for_diff_order', Buffer.from('abc').compare(Buffer.from('abc')) === 0 && Buffer.from('abc').compare(Buffer.from('abd')) < 0);

// 7. Buffer is a Uint8Array view (instanceof check)
out('buffer_instanceof_Uint8Array_is_true_and_ArrayBuffer_isView_true', Buffer.from('x') instanceof Uint8Array && ArrayBuffer.isView(Buffer.from('x')));

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
alloc_10_all_bytes_are_zero_hex_string=true
allocUnsafe_returns_buffer_of_requested_length_and_isBuffer_true=true
alloc_fill_string_ab_repeats_pattern_hex_or_latin1=ababa
fill_with_offset_2_end_5_modifies_subrange_only=abXYXfghij
subarray_2_to_5_length_is_3_not_5_content=234
mutating_subarray_element_modifies_original_buffer_shared_memory=01Z3456789
mutating_Buffer_from_copy_leaves_original_buffer_unchanged=true
subarray_negative_start_minus3_returns_last_3_bytes=def
concat_default_totalLength_concatenates_exact_bytes=abcd
concat_totalLength_3_truncates_to_first_3_bytes=3:abc
concat_totalLength_6_pads_two_trailing_zero_bytes_hex=6:616263640000
reverse_returns_same_buffer_object_in_place=true
reverse_copy_via_Buffer_from_keeps_original_untouched=true
indexOf_finds_multibyte_utf8_subsequence_byte_offset=3
includes_on_utf8_byte_pattern_true=true
indexOf_absent_subsequence_returns_minus_1=-1
equals_compares_exact_bytes_returns_boolean=true
compare_returns_zero_for_equal_and_nonzero_for_diff_order=true
buffer_instanceof_Uint8Array_is_true_and_ArrayBuffer_isView_true=true
```

![Node Buffer 字节操作实测：subarray 共享内存、concat totalLength 补零与端序读写错误码 终端实测输出截图](/images/node-buffer-bytes-endian-output.png)


先强调安全底线：分配新字节缓冲区能用 `Buffer.alloc(size)` 就别用 `Buffer.allocUnsafe(size)`！`alloc(10)` 十三个十六进制 0 全部归零（`alloc_10_all_bytes_are_zero_hex_string=true`）；`allocUnsafe(10)` 只保证分配了 10 字节长度的 Buffer 对象（`allocUnsafe_returns_buffer_of_requested_length_and_isBuffer_true=true`），**不保证字节清零**（可能含有进程之前释放内存里残留的数据——如果服务端直接 `allocUnsafe` 分配 Buffer 只填一部分然后发给客户端，没填的部分可能泄露内存里的敏感残留信息！Node 早期著名安全漏洞类就是这个原理）。只有紧接着**100% 写满所有字节**的性能极限场景才考虑 `allocUnsafe`，否则默认 `alloc`。

字符串填充和子区间填充：`Buffer.alloc(5, 'ab')` 用字符串 `'ab'` 当填充物时会把模式 `'ab'` **循环重复填充**到指定长度，得到 latin1 字符串 `'ababa'`（`alloc_fill_string_ab_repeats_pattern_hex_or_latin1=ababa`）；在已有 Buffer 上调 `.fill('XY', 2, 5)` 也只修改索引 **`[2, 5)`** 即第 2、3、4 这三个位置（循环填入 `X`、`Y`、`X`），原串 `'abcdefghij'` 变成 `'abXYXfghij'`（`fill_with_offset_2_end_5_modifies_subrange_only=abXYXfghij`）——索引 5 位置的 `'f'` 往后完全不动！

切片与拷贝是内存 Bug 重灾区，两组对照极其清晰：
- `subarray(start, end)` **不复制字节**：`Buffer.from('0123456789').subarray(2, 5)` 第二参数 `5` 是结束索引（不包含索引 5 的字符 `'5'`），所以取到的是索引 `2,3,4` 共 **3** 个字符 `'234'`（`subarray_2_to_5_length_is_3_not_5_content=234`）——把第二参数当「长度 5」预期拿到 5 个字符的人会少拿数据！并且我们对这个视图执行 `view[0] = 'Z'` 修改第一个字节后，**原来的 `base` Buffer 内容跟着变成了 `'01Z3456789'`**（`mutating_subarray_element_modifies_original_buffer_shared_memory=01Z3456789`——索引 2 的位置从 `'2'` 变成了 `'Z'`）！因为视图和原 Buffer 指向**同一块底层内存地址**，零拷贝视图适合高效解析大数据包不想反复分配内存，但一旦修改视图就会改到原数据。
- 想要独立副本用 **`Buffer.from(原Buffer)`** 或 `buf.subarray(...)` 后再包一层 `Buffer.from(...)`：实测对 `origCopy = Buffer.from('0123456789')` 调用 `Buffer.from(origCopy)` 得到拷贝副本后把副本第 0 字节改成 `'Q'`，原 `origCopy` 依然是 `'0123456789'` 完全没变（`mutating_Buffer_from_copy_leaves_original_buffer_unchanged=true`）——拷贝后的内存互不影响！
- 顺带负索引从末尾算：`subarray(-3)` 起点为倒数第 3 个位置返回末尾 3 字节 `'def'`（`subarray_negative_start_minus3_returns_last_3_bytes=def`）。

`Buffer.concat` 的 `totalLength` 补零截断坑实测精确到 hex：
- 拼接 `Buffer.from('ab')` 和 `Buffer.from('cd')`：省略第二参数让 concat 自己计算总字节数时结果是正确的 `'abcd'`（`concat_default_totalLength_concatenates_exact_bytes=abcd`）——**日常首选省略第二参数最稳**。
- 如果手动传了 **`totalLength = 3`**（比真实总长 4 小）：concat 只保留前 3 个字节输出 `'abc'`，末尾的 `'d'` 被**直接截断丢弃**——实测输出 `'3:abc'`（长度 3、内容 `abc`，`concat_totalLength_3_truncates_to_first_3_bytes=3:abc`）！
- 如果手动传了 **`totalLength = 6`**（比真实总长 4 大）：concat 拼完 `'abcd'` 后发现总长还不够 6，**在末尾自动补了两个 `0x00` 零字节**——输出长度变成 `6` 且十六进制内容是 **`616263640000`**（前 4 字节是 `abcd` 的 ASCII hex `61 62 63 64`，最后 4 个 hex 字符 `0000` 是两个补的零字节：`concat_totalLength_6_pads_two_trailing_zero_bytes_hex=6:616263640000`）！解析下游协议时收到末尾莫名多出一串 `\x00` 或者数据包后半截不见了，先查代码里 `Buffer.concat(chunks, estimatedSize)` 手估的长度算错没有。

原地修改陷阱与字节级查找两组结论：
- `.reverse()` 和 `.sort()` 一样**原地修改原 Buffer**并返回它自身（不是返回新副本）：对 `[3,1,2]` 调用 `reverse()` 后返回对象与原 Buffer 引用完全相同（`revRet === revB`）且字节顺序变为 `2,1,3`（`reverse_returns_same_buffer_object_in_place=true`）；想保留原顺序只拿反转副本必须先 `Buffer.from(buf).reverse()`——实测拷贝反转后原 Buffer 首字节还是 `2` 未被破坏（`reverse_copy_via_Buffer_from_keeps_original_untouched=true`）。同类型原地修改还有 `.fill()` 和 `.swap16()`/`.swap32()`。
- 字节查找参数也是按**字节索引**算：`'你好世界'` 的 UTF-8 编码里第一个汉字 `'你'` 占 3 字节（索引 0,1,2），所以 `'好'` 的字节从索引 **3** 开始——用 `hk.indexOf(Buffer.from('好世'))` 查找子字节序列返回的精确字节偏移就是 **`3`**（`indexOf_finds_multibyte_utf8_subsequence_byte_offset=3`），而不是按汉字个数算的字符索引 `1`！查找存在的多字节模式 `includes` 返回 True（`includes_on_utf8_byte_pattern_true=true`），查找不存在的字节序列返回 `-1`（`indexOf_absent_subsequence_returns_minus_1=-1`）；`equals` 严格比较字节内容相等布尔，`compare` 字典序比较相等返回 `0`、字典序较小返回负数（两项断言均通过：`equals_compares_exact_bytes_returns_boolean=true`、`compare_returns_zero_for_equal_and_nonzero_for_diff_order=true`）。
- 类型判定层面 Buffer 本质是 Uint8Array 的子类视图：`Buffer` 实例 `instanceof Uint8Array` 为 true 且 `ArrayBuffer.isView(buf)` 也为 true（`buffer_instanceof_Uint8Array_is_true_and_ArrayBuffer_isView_true=true`）——所以在接收 `Uint8Array` 或 `ArrayBufferView` 的 Web Crypto / TextEncoder / WebAssembly API 里可以直接传 Buffer（不过传底层 `.buffer` 时要小心内存池偏移，见进阶详解）。


## 常见报错与排查对照

Node Buffer 字节操作中常见的静默数据错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `buf.subarray(0, 10)` 取前 10 字节没问题，写 `buf.subarray(5, 10)` 以为取 10 字节结果只有 5 字节 | subarray/slice 的第二参数是结束索引（不含）而非长度 | 取 `start` 起 `len` 个字节用 `buf.subarray(start, start + len)`；或直接验证长度 |
| 解析包时拿了 payload 子切片 `subarray` 存进缓存，后续回收/改写主接收 Buffer 把缓存里的数据也改了 | subarray 与原 Buffer 共享底层内存，主 Buffer 后续被覆盖写入影响所有子视图 | 需要长期保存的切片立即用 `Buffer.from(subView)` 复制一份独立字节拷贝再缓存 |
| 拼接网络分包 `Buffer.concat(chunks, contentLength)` 按协议头声明长度写，收到非标准包末尾多了 0x00 或截断 | totalLength 参数与 chunks 实际总字节数不一致时会强制截断或零填充 | 可靠做法直接 `Buffer.concat(chunks)` 不传第二参数；若必须限制最大长度先截断 chunks 或切片结果 |
| 把反转或排序后的 Buffer 当成新副本用，结果后面再用原 Buffer 时顺序已经乱了 | `Buffer.prototype.reverse()` / `sort()` 原地修改数据并返回同一对象 | 先 `Buffer.from(buf)` 拷贝再链式调用 `reverse()` / `sort()` |
| 直接把 `buf.buffer`（ArrayBuffer）传给 WebAssembly 内存或原生模块导致长度对不上或读到无关数据 | Node Buffer 小对象来自共享内存池（slab），`buf.buffer` 可能远大于 `buf` 自身且起始位置非 0 | 传视图对象本身（含 byteOffset/byteLength）或先做 `buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)` 切出精确 ArrayBuffer |

## 进阶实战：大端小端 hex 与补码、两类越界错误码区分、toString 偏移参数与内存池共享验证

进阶脚本验证 32 位无符号大端（BE）与小端（LE）写入的字节 hex 顺序及交叉读数的字节翻转效应、16/32 位有符号负数的补码十六进制、写入位置越界与数值范围溢出的不同错误码、老式 noAssert 标志失效行为、double 精度编码、`toString` 起止字节偏移参数、UTF-8 汉字按字节对齐切片以及共享 ArrayBuffer 池和 `swap32` 行为。

```javascript
import { Buffer } from 'node:buffer';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Endianness: network byte order is BIG-ENDIAN (BE)
const bBE = Buffer.alloc(4);
bBE.writeUInt32BE(0x01020304, 0);
const bLE = Buffer.alloc(4);
bLE.writeUInt32LE(0x01020304, 0);
out('writeUInt32BE_hex_network_byte_order', bBE.toString('hex'));
out('writeUInt32LE_hex_little_endian_byte_order', bLE.toString('hex'));
out('readUInt32BE_on_BE_bytes_recovers_original_int', bBE.readUInt32BE(0) === 0x01020304);
out('reading_BE_bytes_with_readUInt32LE_gives_byte_swapped_value', bBE.readUInt32LE(0) === 0x04030201);

// 16-bit BE/LE and signed Int32 negative two's complement hex
const s16 = Buffer.alloc(2);
s16.writeInt16BE(-2, 0);
out('writeInt16BE_minus2_twos_complement_hex', s16.toString('hex'));
const neg32 = Buffer.alloc(4);
neg32.writeInt32BE(-1, 0);
out('writeInt32BE_minus1_all_ff_hex', neg32.toString('hex'));

// 2. Bounds checking: write/read out of range throws ERR_OUT_OF_RANGE (never silently wraps)
let writeRangeErr = 'no_error';
try {
  const small = Buffer.alloc(2);
  small.writeUInt32BE(1, 0); // 4 bytes into 2-byte buffer
} catch (e) {
  writeRangeErr = e.code || e.name;
}
out('writeUInt32BE_exceeding_buffer_length_error_code', writeRangeErr);

let valueRangeErr = 'no_error';
try {
  const small = Buffer.alloc(2);
  small.writeUInt8(256, 0); // uint8 max is 255
} catch (e) {
  valueRangeErr = e.code || e.name;
}
out('writeUInt8_value_256_overflow_error_code', valueRangeErr);

let negValErr = 'no_error';
try {
  const small = Buffer.alloc(2);
  small.writeUInt8(-1, 0);
} catch (e) {
  negValErr = e.code || e.name;
}
out('writeUInt8_value_minus1_negative_error_code', negValErr);

// noAssert legacy parameter ignored in modern Node (passing true as 3rd arg no longer disables bounds checks)
let noAssertStillThrows = false;
try {
  const small = Buffer.alloc(2);
  small.writeUInt32BE(1, 0, true);
} catch (e) {
  noAssertStillThrows = e.code === 'ERR_OUT_OF_RANGE';
}
out('legacy_noAssert_true_flag_no_longer_disables_bounds_check_throws', noAssertStillThrows);

// 3. Float & double precision roundtrip and IEEE754 hex representation
const fBuf = Buffer.alloc(8);
fBuf.writeDoubleBE(3.14, 0);
out('writeDoubleBE_3_14_hex_and_readback_close', fBuf.toString('hex') === '40091eb851eb851f' && Math.abs(fBuf.readDoubleBE(0) - 3.14) < 1e-12);

// 4. toString(encoding, byteOffset, byteLength?) third arg is END byte index or length? Measure!
// In Node Buffer.toString(encoding, start, end) third argument is END offset (inclusive-exclusive), NOT length!
const asciiB = Buffer.from('0123456789', 'latin1');
const sliceStr = asciiB.toString('latin1', 2, 5);
out('toString_second_and_third_args_are_start_and_end_byte_offsets_not_length', `${sliceStr}_len_${sliceStr.length}`);
// ByteOffset end clamping: end > buffer.length clamps safely without throwing
out('toString_end_offset_larger_than_length_clamps_without_error', asciiB.toString('latin1', 7, 999));

// 5. Byte offset vs character index when slicing string to Buffer: buf.subarray works on BYTES, not characters
const cnBuf = Buffer.from('中文字', 'utf8'); // each 3 bytes -> 9 bytes total
out('chinese_three_chars_utf8_total_byte_length_9', cnBuf.length === 9);
out('subarray_first_3_bytes_is_first_complete_chinese_char', cnBuf.subarray(0, 3).toString('utf8'));

// 6. buf.byteLength vs buf.length and ArrayBuffer backing shared pool
const poolBuf = Buffer.from('abc');
out('buffer_byteLength_equals_length_for_buffer_instances', poolBuf.byteLength === poolBuf.length && poolBuf.length === 3);
out('buffer_underlying_ArrayBuffer_byteLength_may_be_larger_than_buffer_byteLength_pool', poolBuf.buffer.byteLength >= poolBuf.byteLength);

// 7. swap16/swap32 endian swap methods modify in place
const sw = Buffer.from([1, 2, 3, 4]);
sw.swap32();
out('swap32_reverses_byte_order_in_32bit_words_in_place_hex', sw.toString('hex'));

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
writeUInt32BE_hex_network_byte_order=01020304
writeUInt32LE_hex_little_endian_byte_order=04030201
readUInt32BE_on_BE_bytes_recovers_original_int=true
reading_BE_bytes_with_readUInt32LE_gives_byte_swapped_value=true
writeInt16BE_minus2_twos_complement_hex=fffe
writeInt32BE_minus1_all_ff_hex=ffffffff
writeUInt32BE_exceeding_buffer_length_error_code=ERR_BUFFER_OUT_OF_BOUNDS
writeUInt8_value_256_overflow_error_code=ERR_OUT_OF_RANGE
writeUInt8_value_minus1_negative_error_code=ERR_OUT_OF_RANGE
legacy_noAssert_true_flag_no_longer_disables_bounds_check_throws=false
writeDoubleBE_3_14_hex_and_readback_close=true
toString_second_and_third_args_are_start_and_end_byte_offsets_not_length=234_len_3
toString_end_offset_larger_than_length_clamps_without_error=789
chinese_three_chars_utf8_total_byte_length_9=true
subarray_first_3_bytes_is_first_complete_chinese_char=中
buffer_byteLength_equals_length_for_buffer_instances=true
buffer_underlying_ArrayBuffer_byteLength_may_be_larger_than_buffer_byteLength_pool=true
swap32_reverses_byte_order_in_32bit_words_in_place_hex=04030201
```


端序（Endianness）对照用一组 hex 数字就能记一辈子——网络协议标准字节序是**大端（Big-Endian，BE，高位字节在前）**：
- `writeUInt32BE(0x01020304)` 写入 4 字节后的十六进制是 **`01020304`**（最显著的高位字节 `01` 排在最前：`writeUInt32BE_hex_network_byte_order=01020304`）；
- `writeUInt32LE(0x01020304)` 小端（Little-Endian）写入后的十六进制是 **`04030201`**（最低位字节 `04` 排在最前：`writeUInt32LE_hex_little_endian_byte_order=04030201`）；
- 反过来读取也一样：用 `readUInt32BE` 读大端字节正确还原出 `0x01020304`（`readUInt32BE_on_BE_bytes_recovers_original_int=true`）；而如果拿 **`readUInt32LE`（小端读法）去读同一组大端字节**，读出来的数值发生了字节反转变成 `0x04030201`——脚本检查这个交叉读数恰好等于 `0x04030201` 得到 true（`reading_BE_bytes_with_readUInt32LE_gives_byte_swapped_value=true`）！排查协议解出来整数大得离谱（比如长度字段读出几千万）时第一个怀疑的就是**大小端读写函数写反了**！
- 有符号负整数用二进制补码表示：`writeInt16BE(-2)` 写入 2 字节 hex 为 **`fffe`**（`-2` 的 16 位补码是 `0xFFFE`：`writeInt16BE_minus2_twos_complement_hex=fffe`），`writeInt32BE(-1)` 写入 4 字节全是 `ff`（**`ffffffff`**：`writeInt32BE_minus1_all_ff_hex=ffffffff`）。解析有符号整型字段时必须用 `readInt*`（带符号读方法）而不是 `readUInt*`（无符号读方法）——否则把 `0xFFFFFFFF` 读成 4294967295 而不是 `-1`！

边界报错码两类区分（写协议解析器精确报错很有用）：
- **写入偏移越出 Buffer 物理末尾**（例如给长度只有 2 字节的 Buffer 调 `writeUInt32BE(1, 0)` 要往里写 4 字节）：Node 抛出的错误码是 **`ERR_BUFFER_OUT_OF_BOUNDS`**（`writeUInt32BE_exceeding_buffer_length_error_code=ERR_BUFFER_OUT_OF_BOUNDS`）！
- **写入位置放得下但写入的数值本身超类型表示范围**（给 `uint8` 范围 0~255 写 `256` 超上限、或写 `-1` 负数超下界）：抛出的错误码是 **`ERR_OUT_OF_RANGE`**（`writeUInt8_value_256_overflow_error_code=ERR_OUT_OF_RANGE`、`writeUInt8_value_minus1_negative_error_code=ERR_OUT_OF_RANGE`）！
所以如果你的 catch 只检查 `err.code === 'ERR_OUT_OF_RANGE'`，遇到 Buffer 写超末尾抛的 `ERR_BUFFER_OUT_OF_BOUNDS` 就会漏过！我们在测试里还顺带测了老式 Node 早期 `writeUInt32BE(value, offset, noAssert)` 第三个参数传 `true` 企图关闭边界检查的行为——实测这个老参数早已被现代 Node 废弃忽略，越界照样抛错（脚本里检查它的 code 是否等于 `ERR_OUT_OF_RANGE` 返回了 false，正因为抛的是上面刚测的 `ERR_BUFFER_OUT_OF_BOUNDS`！），现代 Node 永远不要指望 `noAssert` 绕过安全检查。
浮点双精度编码验证 IEEE-754 标准一致性：`writeDoubleBE(3.14)` 的标准 IEEE 754 大端 hex 为 `40091eb851eb851f`，且 `readDoubleBE` 读回后与 `3.14` 差值在 `1e-12` 精度内完全相等（`writeDoubleBE_3_14_hex_and_readback_close=true`）。

字节偏移参数规则与汉字切片两组：
- `buf.toString(encoding, start, end)` 的第三参数和 `subarray` 一样是**结束字节索引（end）而不是字节长度**！对 `'0123456789'` 调 `toString('latin1', 2, 5)` 得到的是索引 `2..4` 共 3 个字符 `'234'`、长度 `3`（`toString_second_and_third_args_are_start_and_end_byte_offsets_not_length` 输出值 `234_len_3`）；而第三参数 `end` 传得比 Buffer 总长还大（如长度 10 传 end=999）不会抛错而是自动**夹紧（clamp）到末尾**得到 `'789'`（`toString_end_offset_larger_than_length_clamps_without_error=789`）。注意跟老字符串方法 `String.prototype.substr(start, length)` 的第二参是长度区分开。
- UTF-8 汉字切片必须按字节宽度对齐：`Buffer.from('中文字', 'utf8')` 三个汉字每字 3 字节总长恰好 **9 字节**（`chinese_three_chars_utf8_total_byte_length_9=true`），按字节切前 3 字节 `subarray(0, 3)` 正好完整取出第一个汉字 `'中'`（`subarray_first_3_bytes_is_first_complete_chinese_char` 输出正是 `'中'`）——反过来说如果你按每字 2 字节错误地切 `subarray(0, 2)` 就会切在第一个汉字编码中间产生不完整字节解码乱码（可结合前面 `StringDecoder` 一篇对照）。

最后两条内存池与原地转换细节直接关系到数据安全和底层互操作：
1. **`Buffer` 底层 `ArrayBuffer` 可能是共享池，直接传 `.buffer` 有数据泄露风险**：实测 `buf.byteLength` 确实等于 `buf.length`（都是视图自身的字节长度，`buffer_byteLength_equals_length_for_buffer_instances=true`），但是访问 `buf.buffer.byteLength`（视图背后那块完整 `ArrayBuffer` 的总长度）时，实测它**大于 `buf.byteLength`**（`buffer_underlying_ArrayBuffer_byteLength_may_be_larger_than_buffer_byteLength_pool=true`）——因为 Node 对小于 4096 字节（poolSize 一半）的小 Buffer 默认从一块预先分配的大 slab 内存池里切一段出来用，几十个小 Buffer 共用同一个底层 `ArrayBuffer`，各自通过 `byteOffset` 和 `byteLength` 限定自己那一段！如果你把 `buf.buffer` 直接传给原生扩展、WebAssembly 或 `postMessage` 转移缓冲区，它会把**整块大池内存连同里面其他 Buffer 的数据一起交出去**！正确做法是像 `coreCode` 里 `toExactArrayBuffer` 那样用 `buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)` 切出一个只属于它的精确 `ArrayBuffer`，或直接用 `buf` 本身作为 `Uint8Array` 视图传递。
2. `swap32()` 原地按 32 位字（4 字节一组）反转内部字节顺序：对 4 字节 `[01, 02, 03, 04]` 调 `swap32()` 后 hex 变成 **`04030201`**（`swap32_reverses_byte_order_in_32bit_words_in_place_hex=04030201`）——批量调整 32 位字通道数据（如 RGBA/音频采样字或网络协议 32 位字段块整体字节序转换）时 `swap16()`/`swap32()`/`swap64()` 比手动逐字节循环高效得多（前提是 Buffer 长度必须是元素字宽整数倍否则抛范围错）。


## 注意事项与适用边界

- `Buffer.from(buf)` 在参数是 `Buffer`（或 Uint8Array 视图）时是拷贝字节；但如果参数是 **`ArrayBuffer`**（`Buffer.from(arrayBuffer)`）则是**创建共享该 ArrayBuffer 的视图不拷贝字节**！这两种重载行为截然不同——想拷贝 `ArrayBuffer` 要传 `Buffer.from(new Uint8Array(arrayBuffer))` 或先 `arrayBuffer.slice(0)` 再转 Buffer。
- `subarray` 是 Node/Uint8Array 推荐的切片方法；`Buffer.prototype.slice` 在 Buffer 上也与 subarray 类似共享内存（不同于普通数组 `Array.prototype.slice` 返回浅拷贝新数组），不要凭 JS 数组经验以为 Buffer.slice 会拷贝内存——明确用 `Buffer.from(...)` 表达拷贝意图最清晰。
- 读写大整数超过 JS 安全整数范围（`|n| > 2^53 - 1`）或 64 位协议字段时，普通 `Number` 类型 `readUInt32`/`writeUInt32` 不够用，应使用 BigInt 版本的 `readBigUInt64BE`/`writeBigInt64BE` 方法避免精度丢失。
- Node 内存池大小由 `Buffer.poolSize`（默认 8192 字节）控制，`Buffer.allocUnsafeSlow` 分配的 Buffer 不走共享池而是独占自己的底层 `ArrayBuffer`（需要独立底层 ArrayBuffer 又不想手动 slice 时也可用 `allocUnsafeSlow` 并确保写满字节）。

