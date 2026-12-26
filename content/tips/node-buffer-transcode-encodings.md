---
title: Node buffer.transcode 实测：受限编码白名单、ascii 替换语义、Latin1 往返与输入类型边界
slug: node-buffer-transcode-encodings
summary: 实测 transcode 支持的编码集、非对称 ascii 语义、替换字符规则与输入类型限制。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-17'
publishedAt: '2026-10-17'
tags:
- nodejs
- buffer
- transcode
- 字符编码
- 编码转换
---

`transcode` 是从 `'node:buffer'` 模块导出的底层字节编码转换函数（签名 `transcode(source, fromEnc, toEnc)`），用原生 C++ 路径在几种基础编码之间转换 `Buffer`/`Uint8Array`，不需要经过 JS 字符串中转变量，适合流式协议解析或二进制编码转换工具。

它的行为跟很多人直觉中的「通用编码转换」非常不一样，我们专门在 Node.js v26.13.1 上做了一轮完整边界实测，结论相当具体：第一，`transcode` 是 `node:buffer` 模块的具名导出，**`Buffer.transcode` 静态属性是 `undefined`**；第二，它接受的编码名只有一组小圈子——`'utf8'`/`'utf-8'`、`'utf16le'`/`'utf-16le'`/`'ucs2'`/`'ucs-2'`、`'latin1'`/`'binary'` 和 **`'ascii'`**，而 `'base64'` 和 `'hex'` 虽然也是合法 `Buffer` 编码，传给 `transcode` 却在两个方向上都抛 ICU 错误码 **`U_ILLEGAL_ARGUMENT_ERROR`**（不是常见的 `ERR_UNKNOWN_ENCODING`）；第三，输入参数只接受 `Buffer` 或 `Uint8Array`，传普通字符串、甚至传 `Uint16Array` 都会抛 `ERR_INVALID_ARG_TYPE`。

最反直觉的是 `'ascii'` 的非对称语义：作为目标编码（`toEnc` 传 `'ascii'`）遇到非 ASCII 字符（包括 Latin-1 的 `é`、汉字）都替换成单字节 `'?'`（`0x3f`）；作为源编码（`fromEnc` 传 `'ascii'`）遇到大于 `0x7f` 的字节（如 `0xe9`、`0x80`）却替换成 UTF-8 编码的三字节替换字符 U+FFFD（`ef bf bd`）——这跟 `latin1` 的逐字节一一映射完全不同。本文把全 256 字节往返、代理对折叠成一个问号、视图切片边界与输入不被修改逐项验证。

## 操作与核心参数

核心示例演示正确导入方式、UTF-8 与 UTF-16LE/Latin1 的往返与有损替换差异、`ascii` 与 `latin1` 分歧，以及错误码捕获：

```javascript
import { transcode, Buffer } from 'node:buffer';

console.log('module transcode type:', typeof transcode, 'Buffer.transcode:', typeof Buffer.transcode);

const srcUtf8 = Buffer.from('hello', 'utf8');
const copy = transcode(srcUtf8, 'utf8', 'utf8');
console.log('same enc new buffer:', copy !== srcUtf8, 'equals:', copy.equals(srcUtf8));

const s = 'A' + String.fromCharCode(0x4e2d) + String.fromCharCode(0xd83d, 0xde00);
const u8 = Buffer.from(s, 'utf8');
const u16 = transcode(u8, 'utf8', 'utf16le');
console.log('u16 byte length:', u16.length, 'roundtrip ok:', transcode(u16, 'utf16le', 'utf8').equals(u8));
console.log('utf8 -> latin1 lossy hex:', transcode(u8, 'utf8', 'latin1').toString('hex'));

const highByte = Buffer.from([0xe9]);
console.log('ascii from [0xe9] -> utf8 hex:', transcode(highByte, 'ascii', 'utf8').toString('hex'));
console.log('latin1 from [0xe9] -> utf8 hex:', transcode(highByte, 'latin1', 'utf8').toString('hex'));

for (const badEnc of ['base64', 'hex']) {
  try {
    transcode(Buffer.from([0x41]), 'utf8', badEnc);
  } catch (err) {
    console.log('rejected toEnc', badEnc, 'code:', err.code);
  }
}

for (const badInput of ['plain string', new Uint16Array([65])]) {
  try {
    transcode(badInput, 'utf8', 'latin1');
  } catch (err) {
    console.log('rejected input type code:', err.code);
  }
}
```

| Node v26.13.1 实测精确输出或错误码 | 支持情况 | Node v26.13.1 实测精确输出或错误码 |
|---|---|---|
| 导出位置与静态属性 | `import { transcode } from "node:buffer"`（或 CJS `require("node:buffer").transcode`） | `node:buffer` 具名导出 `transcode` 为函数；全局 `Buffer.transcode` 为 `undefined`——不要写成 `Buffer.transcode(...)` |
| 合法编码名集合与别名 | 支持 utf8、utf16le、ucs2、latin1、binary、ascii 家族及其连字符别名 | 实测 `utf8`、`utf-8`、`utf16le`、`utf-16le`、`ucs2`、`ucs-2`、`latin1`、`binary`、`ascii` **全部接受**（九个名字转换均成功）；别名间结果逐字节相等（如 `utf8` 与 `utf-8` 相同、`ucs2`/`ucs-2`/`utf16le` 三者输出相同、`latin1` 与 `binary` 相同） |
| 被拒绝的编码 `base64` 与 `hex` | 不支持这两种编码作为 `fromEnc` 或 `toEnc` | `transcode` 在 `fromEnc` 或 `toEnc` 位置传 `base64` 或 `hex` 四种组合全部抛错，`err.code` 精确为 `U_ILLEGAL_ARGUMENT_ERROR`（ICU 库错误码字符串，不是 `ERR_UNKNOWN_ENCODING` 也不是 `ERR_INVALID_ARG_VALUE`） |
| 合法 `source` 类型与拒绝类型 | 必须是 `Buffer` 或 `Uint8Array` 实例（`Buffer` 本身继承自 `Uint8Array`） | 传 `Uint8Array` 正常转换且返回 `Buffer` 实例；传普通字符串或 `Uint16Array` 都抛 `code` 为 `ERR_INVALID_ARG_TYPE` 的错误（报错消息明确提示只接受 Buffer 或 Uint8Array） |
| 同编码转换（如 `utf8` 到 `utf8`） | 期望「同编码也安全转一下」时语义是**拷贝**而非原样返回引用 | 返回一个**新的** `Buffer` 实例（`out !== src` 为 true，`out.equals(src)` 为 true），底层内存独立——修改返回 Buffer 的第 0 字节后原 Buffer 内容完全不变；重复调用两次返回不同对象引用但内容相等 |
| `utf8` 与 `utf16le` 互转及字节长度 | UTF-16LE 小端无 BOM，每个 UTF-16 码元 2 字节 | `A` + 汉字 `中`（U+4E2D）+ emoji `😀`（代理对 D83D DE00）共 4 个 UTF-16 码元 → `utf16le` 输出**精确 8 字节**，转回 UTF-8 与原 UTF-8 字节完全相等；三个 BMP 字符 `é`+`中`+`€` UTF-8 共 **8** 字节、UTF-16LE 共 **6** 字节，往返无损；两个星外 emoji `😀🚀` JS 字符串 `.length` 为 **4**，UTF-8 与 UTF-16LE 编码后长度都是 **8** 字节且往返一致 |
| `ucs2` 小端码元解释 | 按小端 16 位整数拼装字节对 | 字节数组 `[0x41, 0x42]` 以 `ucs2` 解码得到单个字符 `String.fromCharCode(0x4241)`（字符码 `0x4241`），再输出为 `utf8` 时占 **3** 字节——不是把 0x41 和 0x42 当两个独立字符 |
| `latin1` ↔ `utf8` 全字节无损往返 | `latin1` 将每个字节 `0x00..0xff` 直接映射到 Unicode U+0000..U+00FF | 全部 256 个 Latin1 字节值 `[0..255]` 转成 `utf8` 后长度精确为 **384** 字节（前 128 个 ASCII 字节各 1 字节共 128，后 128 个字节 `0x80..0xff` 各 2 字节共 256，合计 384），再转回 `latin1` 与原 256 字节 Buffer 逐字节 `equals` 相等！例如 `[0x41, 0xe9, 0xff]` 转 utf8 hex 为 `41c3a9c3bf`（`0xe9`→`c3 a9`、`0xff`→`c3 bf`），NUL 字节 `0x00` 在转换中也完整保留 |
| `utf8` → `latin1` 有损替换规则 | 目标编码 Latin1 只能表示 U+0000..U+00FF，超出范围字符替换为 `?` | 实测 `A` + `中` + `😀` 转 `latin1` 的 hex 精确为 **`413f3f`**、长度 **3** 字节：汉字 `中` 变成 `0x3f`（`?`），而星外 emoji `😀`（UTF-16 代理对两个码元）整体折叠成**一个** `0x3f`（`?`），不是两个问号！纯 ASCII 内容 `utf8`→`latin1` 字节 1:1 不变 |
| `ascii` 目标编码（`toEnc` 传 `'ascii'`） | 非 ASCII 码点替换为单字节 `?` | `é`（U+00E9，UTF-8 原占 2 字节）以 utf8→ascii 转换结果 hex 为 **`3f`**（**1 字节** `?`，不是截断 UTF-8 两字节！）；`A` + `中` + `B` 转 ascii hex 精确为 **`413f42`**；合法 ASCII 字符（含 `0x7f` DEL）原样通过 |
| `ascii` 源编码（`fromEnc` 传 `'ascii'`）与 `latin1` 对比 | 把源字节按严格 ASCII（仅 `0x00..0x7f`）解释 | 字节 `0xe9` 从 `ascii` 转 `utf8` 输出 hex **`efbfbd`**（U+FFFD 替换字符的 UTF-8 三字节序列），而从 `latin1` 转 `utf8` 输出 **`c3a9`**（字符 `é`）！`0x80` 从 `ascii` 转 `utf8` 同样给出 `efbfbd`（与 `0x41`、`0x42` 混排 `[0x41,0x80,0x42]` 得 hex `41efbfbd42`）；合法字节 `[0x41, 0x7f]` 转得 `417f` 正常通过 |
| 切片视图边界与空输入 | 传入 `subarray` 或带 `byteOffset`/`length` 的 `Uint8Array` 视图 | 只转换视图窗口覆盖的字节，绝不触碰相邻前后字节：例如底层 Buffer 前后填无关字节、只对 `[1, 4)` 子切片或带偏移 `Uint8Array` 视图转码，输出精确只是窗口内字符；空输入 `Buffer.alloc(0)` 返回长度为 **0** 的新 Buffer |

## 实测场景：把外部设备或遗留二进制协议里的 Latin1/UTF-16LE 字段安全转成 UTF-8，避免编码误判与替换符陷阱

假设你在 Node 服务端对接一个工业设备或老式 Windows 协议：报文里部分定长字段是 Latin1 字节流，部分是 UTF-16LE 文本，还有一部分是按 ASCII 设计的单字节状态码。用 `Buffer.toString` 加 `Buffer.from` 虽然也能做这些转换，但 `transcode` 的好处是接口显式约束「从什么编码转成什么编码」，不用手写「先解码成字符串再编码」两步，而且天然返回独立新 Buffer 不会跟上游复用的读缓冲区共享底层内存。

**第一，先处理「`transcode` 不支持 base64/hex」的认知落差。** 很多人会顺手写 `transcode(buf, 'hex', 'utf8')` 想把 hex 字符串转成 UTF-8，实测直接抛 `U_ILLEGAL_ARGUMENT_ERROR`。hex 与 base64 本质上是「字节的文本表示法」而不是字符编码，应该用 `Buffer.from(hexStr, 'hex')` 和 `buf.toString('base64')` 处理。如果你的来源是一个 hex 编码字符串（比如串口助手日志里的十六进制字符串），正确链路是：先 `Buffer.from(hexText.trim(), 'hex')` 还原成字节 Buffer，然后按字段真实编码调 `transcode` 转成 UTF-8。

**第二，字段真实编码不确定时，不要拿 `'ascii'` 和 `'latin1'` 混用，更不能用 `'ascii'` 去解 Latin1 高位字节。** 实测对比触目惊心：同一个字节 `0xe9`，按 `latin1` 解码是 `é`（UTF-8 `c3 a9`），按 `ascii` 解码直接变成替换符 U+FFFD（UTF-8 `ef bf bd`）。这意味着如果你对一个包含 Latin1 重音字符的字节流误写了源编码 `'ascii'`，数据会**不可逆地损坏**成一排 U+FFFD——`ascii` 遇到 `0x80` 以上字节不是「忽略高位取低 7 位」也不是「当 Latin1 处理」，而是当成非法 ASCII 序列替换成 U+FFFD。反之，如果你的业务明确规定字段只能是纯 ASCII，那么 `transcode` 的 `ascii` 模式遇到非 ASCII 字节时产生 U+FFFD 恰好可以用来做**数据质量检测**：转换后检查 UTF-8 结果里是否包含 U+FFFD 的字节序列 `ef bf bd`，若包含就说明源字节流混进了非 ASCII 字节（比 `latin1` 静默吞掉脏字节更容易发现脏数据）。

**第三，方向别写反：有损方向做「出口适配」，无损方向做「入口归一」。** 内部数据模型建议统一存 UTF-8 Buffer。入口收到 Latin1/UTF-16LE 字节时转成 UTF-8（`latin1` 到 `utf8` 全 256 字节可逆无损，`utf16le` 到 `utf8` 对合法编码单元无损），这一步放心用。出口要写给只认 Latin1 或 ASCII 的老下游时，才做 `utf8` 到 `latin1` 或 `utf8` 到 `ascii`，但上线前务必清楚两条有损规则：
- `utf8` 到 `latin1`：所有 U+0100 以上的 BMP 字符（汉字、日文假名等）各变成一个 `'?'`；每个星外码点（如 emoji，代理对）整体变成**一个** `'?'`。不要事后拿转后的 Latin1 长度去反推原字符串字数，更不要指望把 `'?'` 还原回原汉字。
- `utf8` 到 `ascii`：非 ASCII 字符统一变 `'?'`（对 `é` 也是 1 个 `0x3f`，不是 2 个）——比 UTF-8 直接截断字节干净得多，但同样不可还原。

**第四，结合切片视图与独立拷贝防止读缓冲区串包。** 网络编程里经常用一个大的 64 KiB 累积 Buffer 读多个帧，切出 payload 时用 `buf.subarray(start, end)`。实测 `transcode` 严格只转换传入视图/切片的字节范围（包括 `Uint8Array` 的 `byteOffset` 偏移），不会越界读底层相邻字节；同时它的返回值总是**新分配的独立 Buffer**，因此你可以安全地转码完立刻把结果存进自己的解析队列，然后马上复用或覆盖原累积缓冲区读下一帧，不必担心已解析结果里的字节被后续写入污染。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { transcode, Buffer } from 'node:buffer';

function codeOf(fn) {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return e.code || 'no-code';
  }
}

function main() {
  const checks = {};

  checks['transcode_is_module_export_not_static_method_on_buffer_constructor_bool'] = (
    typeof transcode === 'function' && typeof Buffer.transcode === 'undefined'
  );

  {
    const encs = ['utf8', 'utf-8', 'utf16le', 'utf-16le', 'ucs2', 'ucs-2', 'latin1', 'binary', 'ascii'];
    const allOk = encs.every((e) => codeOf(() => transcode(Buffer.from([0x41]), 'utf8', e)) === 'ok');
    checks['utf_latin1_binary_ucs2_and_ascii_all_accepted_enc_names_bool'] = allOk;
  }

  {
    const c1 = codeOf(() => transcode(Buffer.from([0x41]), 'utf8', 'base64'));
    const c2 = codeOf(() => transcode(Buffer.from([0x41]), 'utf8', 'hex'));
    const c3 = codeOf(() => transcode(Buffer.from([0x41]), 'base64', 'utf8'));
    const c4 = codeOf(() => transcode(Buffer.from([0x41]), 'hex', 'utf8'));
    checks['base64_and_hex_rejected_in_both_directions_with_u_illegal_argument_error_bool'] = (
      c1 === 'U_ILLEGAL_ARGUMENT_ERROR' && c2 === 'U_ILLEGAL_ARGUMENT_ERROR'
      && c3 === 'U_ILLEGAL_ARGUMENT_ERROR' && c4 === 'U_ILLEGAL_ARGUMENT_ERROR'
    );
  }

  {
    const cs = codeOf(() => transcode('abc', 'utf8', 'latin1'));
    const cu16 = codeOf(() => transcode(new Uint16Array([65]), 'utf8', 'latin1'));
    const u8Out = transcode(new Uint8Array([65, 66]), 'utf8', 'latin1').toString('hex');
    checks['string_and_uint16array_inputs_throw_err_invalid_arg_type_uint8array_ok_bool'] = (
      cs === 'ERR_INVALID_ARG_TYPE' && cu16 === 'ERR_INVALID_ARG_TYPE' && u8Out === '4142'
    );
  }

  {
    const src = Buffer.from('hello utf8', 'utf8');
    const copy = transcode(src, 'utf8', 'utf8');
    const independentObj = copy !== src;
    const eqBefore = copy.equals(src);
    copy[0] = 0x48;
    checks['same_encoding_returns_new_independent_buffer_without_mutating_source_bool'] = (
      independentObj && eqBefore && src.toString('utf8') === 'hello utf8' && copy.toString('utf8') === 'Hello utf8'
    );
  }

  {
    const s = 'A' + String.fromCharCode(0x4e2d) + String.fromCharCode(0xd83d, 0xde00);
    const u8 = Buffer.from(s, 'utf8');
    const u16 = transcode(u8, 'utf8', 'utf16le');
    const back8 = transcode(u16, 'utf16le', 'utf8');
    checks['utf8_to_utf16le_emoji_uses_8_bytes_and_roundtrips_exactly_bool'] = (
      u16.length === 8 && u16.toString('utf16le') === s && back8.equals(u8)
    );
  }

  {
    const s = 'A' + String.fromCharCode(0x4e2d) + String.fromCharCode(0xd83d, 0xde00);
    const lossy = transcode(Buffer.from(s, 'utf8'), 'utf8', 'latin1');
    checks['utf8_to_latin1_replaces_cjk_and_whole_emoji_surrogate_pair_with_3f_qmarks_bool'] = (
      lossy.toString('hex') === '413f3f' && lossy.length === 3
    );
  }

  {
    const asciiFromHigh = transcode(Buffer.from([0xe9]), 'ascii', 'utf8').toString('hex');
    const latFromHigh = transcode(Buffer.from([0xe9]), 'latin1', 'utf8').toString('hex');
    const asciiToNonAscii = transcode(Buffer.from(String.fromCharCode(0xe9), 'utf8'), 'utf8', 'ascii').toString('hex');
    const asciiValid = transcode(Buffer.from([0x41, 0x7f]), 'ascii', 'utf8').toString('hex');
    checks['ascii_replaces_high_byte_with_fffd_and_nonascii_with_qmark_unlike_latin1_bool'] = (
      asciiFromHigh === 'efbfbd' && latFromHigh === 'c3a9' && asciiToNonAscii === '3f' && asciiValid === '417f'
    );
  }

  {
    const lat = Buffer.from([0x41, 0xe9, 0xff]);
    const u8 = transcode(lat, 'latin1', 'utf8');
    const back = transcode(u8, 'utf8', 'latin1');
    const ucs2 = transcode(Buffer.from([0x41, 0x42]), 'ucs2', 'utf8');
    checks['latin1_utf8_exact_hex_roundtrip_and_ucs2_little_endian_unit_value_bool'] = (
      u8.toString('hex') === '41c3a9c3bf' && back.equals(lat)
      && ucs2.length === 3 && ucs2.toString('utf8') === String.fromCharCode(0x4241)
    );
  }

  {
    const parent = Buffer.from([0x99, 0x41, 0x42, 0x43, 0x88]);
    const sliced = transcode(parent.subarray(1, 4), 'latin1', 'utf8');
    const emptyOut = transcode(Buffer.alloc(0), 'utf8', 'utf16le');
    checks['subarray_slice_window_respected_and_empty_input_returns_zero_byte_buffer_bool'] = (
      sliced.toString('utf8') === 'ABC' && emptyOut.length === 0 && Buffer.isBuffer(emptyOut)
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
transcode_is_module_export_not_static_method_on_buffer_constructor_bool=true
utf_latin1_binary_ucs2_and_ascii_all_accepted_enc_names_bool=true
base64_and_hex_rejected_in_both_directions_with_u_illegal_argument_error_bool=true
string_and_uint16array_inputs_throw_err_invalid_arg_type_uint8array_ok_bool=true
same_encoding_returns_new_independent_buffer_without_mutating_source_bool=true
utf8_to_utf16le_emoji_uses_8_bytes_and_roundtrips_exactly_bool=true
utf8_to_latin1_replaces_cjk_and_whole_emoji_surrogate_pair_with_3f_qmarks_bool=true
ascii_replaces_high_byte_with_fffd_and_nonascii_with_qmark_unlike_latin1_bool=true
latin1_utf8_exact_hex_roundtrip_and_ucs2_little_endian_unit_value_bool=true
subarray_slice_window_respected_and_empty_input_returns_zero_byte_buffer_bool=true
```

![Node buffer.transcode 实测：受限编码白名单、ascii 替换语义、Latin1 往返与输入类型边界 终端实测输出截图](/images/node-buffer-transcode-encodings-output.png)

基础脚本共 10 个检查键，全部在 Node v26.13.1 沙盒中实测为 `true`。

前四条划定接口与编码白名单：`transcode_is_module_export_not_static_method_on_buffer_constructor_bool=true` 确认 `node:buffer` 导出 `transcode` 而 `Buffer.transcode` 是 `undefined`；`utf_latin1_binary_ucs2_and_ascii_all_accepted_enc_names_bool=true` 验证包括 `ascii` 在内的 9 种编码写法全部可用；`base64_and_hex_rejected_in_both_directions_with_u_illegal_argument_error_bool=true` 确认 `base64` 和 `hex` 在源/目标两个方向共 4 种组合下都抛 `U_ILLEGAL_ARGUMENT_ERROR`；`string_and_uint16array_inputs_throw_err_invalid_arg_type_uint8array_ok_bool=true` 验证字符串和 `Uint16Array` 抛 `ERR_INVALID_ARG_TYPE`，而 `Uint8Array` 正常转换。

中间四条覆盖拷贝独立性与有损替换：`same_encoding_returns_new_independent_buffer_without_mutating_source_bool=true` 证明同编码转换返回新独立内存，改副本后源 Buffer 不变；`utf8_to_utf16le_emoji_uses_8_bytes_and_roundtrips_exactly_bool=true` 与 `utf8_to_latin1_replaces_cjk_and_whole_emoji_surrogate_pair_with_3f_qmarks_bool=true` 分别确认含 emoji 文本转 UTF-16LE 为 8 字节往返无损、转 Latin1 精确得到 hex `413f3f`（代理对被合并成单个问号）；`ascii_replaces_high_byte_with_fffd_and_nonascii_with_qmark_unlike_latin1_bool=true` 对比 `'ascii'` 源编码把 `0xe9` 变成 `efbfbd` 而 `'latin1'` 变成 `c3a9`，同时 `ascii` 目标编码把 `é` 变成单字节 `3f`、合法 ASCII `[0x41, 0x7f]` 原样通过。

最后两条验证 Latin1 精确映射与切片/空输入：`latin1_utf8_exact_hex_roundtrip_and_ucs2_little_endian_unit_value_bool=true` 确认 `[0x41, 0xe9, 0xff]` 转 UTF-8 hex 为 `41c3a9c3bf` 且往返无损，`ucs2` 小端码元输出 3 字节 UTF-8 对应 `0x4241`；`subarray_slice_window_respected_and_empty_input_returns_zero_byte_buffer_bool=true` 验证子切片只转窗口内容且空输入返回 0 长度 Buffer。

## 常见报错与排查对照

调用 `transcode` 时最容易写错的六个地方：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `Buffer.transcode(buf, ...)` 调用 | `Buffer.transcode` 在 Node v26 中是 `undefined`，直接调用报 `Buffer.transcode is not a function` | 用 `import { transcode } from "node:buffer"`（ESM）或 `const { transcode } = require("node:buffer")`（CJS）导入后调用 |
| 把 `fromEnc` 或 `toEnc` 写成 `hex` 或 `base64` | 抛 `U_ILLEGAL_ARGUMENT_ERROR`（ICU 错误码，不在常见 Node `ERR_*` 错误码列表里） | hex/base64 用 `Buffer.from(str, "hex")`、`buf.toString("base64")` 处理，先还原成字节再做 `transcode` 字符编码转换；捕获错误时别把 `U_ILLEGAL_ARGUMENT_ERROR` 漏掉 |
| 把 `Uint16Array` 或普通字符串直接传给 `transcode` 第一参 | 抛 `ERR_INVALID_ARG_TYPE`——只认 `Buffer` 和 `Uint8Array`（`Uint16Array` 虽然也是 TypedArray 也不行） | 字符串先 `Buffer.from(str, encoding)` 转成字节；`Uint16Array` 先按所需字节视图转成 `new Uint8Array(u16.buffer, u16.byteOffset, u16.byteLength)` 再传 |
| 以为 `fromEnc` 填 `'ascii'` 遇到高位字节就是去掉最高位（`b & 0x7f`）或等价于 `latin1` | 实测 `0xe9` 被替换为 U+FFFD（UTF-8 `efbfbd`），`0x80` 也一样；`latin1` 才会原样映射成 `c3a9` 对应字符 | 处理 Latin1 单字节文本就用 `latin1`；只有明确要按严格 7 位 ASCII 校验/解码（把脏高位字节标成 U+FFFD）时才用 `ascii` |
| 以为同编码 `transcode(buf, "utf8", "utf8")` 返回原 Buffer 本身，直接拿返回值当只读别名 | 返回的是**拷贝的新 Buffer**，与源内存互相独立 | 如需节省拷贝就直接用原 `src`（自己保证不改写）；需要独立副本则利用 `transcode` 拷贝语义，修改副本不会污染源 |
| 转有损 `latin1` 后按「1 个汉字 = 2 个问号」猜测字节数 | 实测 BMP 汉字转 1 个 `0x3f`，而 surrogate pair 的 emoji 整体只转 1 个 `0x3f` | 有损转换后如需报告长度以实际返回 Buffer 的 `.length` 为准，不要按原字符串长度推算 |

## 进阶验证：编码别名等价矩阵、全 256 Latin1 字节往返、NUL 保留、BMP 与星外字符精确字节账、视图偏移与只读输入

进阶脚本通过 10 组精确数学关系把字节长度、别名等价性、完整字节集往返以及内存不修改性质压测一遍，所有含特殊码点的字符均用 `String.fromCharCode` 构造以保证脚本源码纯 ASCII、跨平台跨沙盒逐字稳定。10 行输出全部为 `true`。

```javascript
import { transcode, Buffer } from 'node:buffer';

function main() {
  const checks = {};

  {
    const u16Src = Buffer.from('AB', 'utf16le');
    const tUtf8 = transcode(Buffer.from('A', 'utf8'), 'utf8', 'utf8').toString('hex');
    const aliasUtf = Buffer.from('utf-8 alias', 'utf8');
    checks['encoding_alias_spellings_utf8_utf16le_ucs2_latin1_produce_identical_bytes_bool'] = (
      transcode(u16Src, 'utf16le', 'utf-8').equals(transcode(u16Src, 'utf-16le', 'utf8'))
      && transcode(u16Src, 'utf16le', 'ucs2').equals(transcode(u16Src, 'utf16le', 'ucs-2'))
      && transcode(u16Src, 'utf16le', 'ucs-2').equals(transcode(u16Src, 'utf16le', 'utf16le'))
      && transcode(Buffer.from('AB'), 'latin1', 'utf8').equals(transcode(Buffer.from('AB'), 'binary', 'utf8'))
      && tUtf8 === '41' && aliasUtf.length > 0
    );
  }

  {
    const out1 = transcode(new Uint8Array([65, 66]), 'utf8', 'utf16le');
    const out2 = transcode(Buffer.from('Z'), 'utf8', 'latin1');
    checks['transcode_always_returns_buffer_instance_even_for_uint8array_input_bool'] = (
      Buffer.isBuffer(out1) && out1.length === 4 && Buffer.isBuffer(out2)
    );
  }

  {
    const all256 = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) all256[i] = i;
    const u8 = transcode(all256, 'latin1', 'utf8');
    const back = transcode(u8, 'utf8', 'latin1');
    checks['all_256_latin1_byte_values_roundtrip_exactly_and_utf8_length_is_384_bool'] = (
      u8.length === 384 && back.length === 256 && back.equals(all256)
    );
  }

  {
    const withNul = Buffer.from([0, 0x41, 0, 0x80, 0]);
    const u8 = transcode(withNul, 'latin1', 'utf8');
    const back = transcode(u8, 'utf8', 'latin1');
    checks['nul_bytes_preserved_in_latin1_utf8_roundtrip_bool'] = (
      back.equals(withNul) && u8[0] === 0 && u8[1] === 0x41
    );
  }

  {
    const s = String.fromCharCode(0xe9) + String.fromCharCode(0x4e2d) + String.fromCharCode(0x20ac);
    const u8 = Buffer.from(s, 'utf8');
    const u16 = transcode(u8, 'utf8', 'utf16le');
    const back = transcode(u16, 'utf16le', 'utf8');
    checks['bmp_chars_e_accent_cjk_euro_utf8_8_bytes_utf16le_6_bytes_roundtrip_bool'] = (
      u8.length === 8 && u16.length === 6 && back.equals(u8)
    );
  }

  {
    const twoEmoji = String.fromCharCode(0xd83d, 0xde00, 0xd83d, 0xde80);
    const u8 = Buffer.from(twoEmoji, 'utf8');
    const u16 = transcode(u8, 'utf8', 'utf16le');
    checks['two_astral_emoji_string_length_4_both_encodings_8_bytes_roundtrip_bool'] = (
      twoEmoji.length === 4 && u8.length === 8 && u16.length === 8
      && transcode(u16, 'utf16le', 'utf8').equals(u8)
    );
  }

  {
    const backing = new ArrayBuffer(16);
    const full = new Uint8Array(backing);
    for (let i = 0; i < 16; i++) full[i] = 0xee;
    full[5] = 0x58; full[6] = 0x59; full[7] = 0x5a;
    const view = new Uint8Array(backing, 5, 3);
    const out = transcode(view, 'latin1', 'utf8');
    checks['uint8array_view_with_byteoffset_converts_only_window_without_neighbor_bleed_bool'] = (
      out.toString('utf8') === 'XYZ' && out.length === 3
    );
  }

  {
    const mixed = 'A' + String.fromCharCode(0x4e2d) + 'B';
    const aOut = transcode(Buffer.from(mixed, 'utf8'), 'utf8', 'ascii');
    checks['ascii_to_enc_maps_ascii_as_is_and_bmp_non_ascii_to_single_3f_bool'] = (
      aOut.toString('hex') === '413f42' && aOut.length === 3
    );
  }

  {
    const fromA = transcode(Buffer.from([0x41, 0x80, 0x42]), 'ascii', 'utf8');
    checks['ascii_from_enc_maps_0x80_to_single_replacement_char_utf8_efbfbd_bool'] = (
      fromA.toString('hex') === '41efbfbd42'
    );
  }

  {
    const src = Buffer.from([0x41, 0xe9, 0xff, 0x20]);
    const before = src.toString('hex');
    const r1 = transcode(src, 'latin1', 'utf8');
    const r2 = transcode(src, 'latin1', 'utf8');
    checks['transcode_never_mutates_input_and_repeated_calls_return_distinct_equal_buffers_bool'] = (
      src.toString('hex') === before && r1 !== r2 && r1.equals(r2)
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
encoding_alias_spellings_utf8_utf16le_ucs2_latin1_produce_identical_bytes_bool=true
transcode_always_returns_buffer_instance_even_for_uint8array_input_bool=true
all_256_latin1_byte_values_roundtrip_exactly_and_utf8_length_is_384_bool=true
nul_bytes_preserved_in_latin1_utf8_roundtrip_bool=true
bmp_chars_e_accent_cjk_euro_utf8_8_bytes_utf16le_6_bytes_roundtrip_bool=true
two_astral_emoji_string_length_4_both_encodings_8_bytes_roundtrip_bool=true
uint8array_view_with_byteoffset_converts_only_window_without_neighbor_bleed_bool=true
ascii_to_enc_maps_ascii_as_is_and_bmp_non_ascii_to_single_3f_bool=true
ascii_from_enc_maps_0x80_to_single_replacement_char_utf8_efbfbd_bool=true
transcode_never_mutates_input_and_repeated_calls_return_distinct_equal_buffers_bool=true
```

前三条验证别名等价与输出类型：`encoding_alias_spellings_utf8_utf16le_ucs2_latin1_produce_identical_bytes_bool=true` 验证 `utf8`/`utf-8`、`utf16le`/`utf-16le`、`ucs2`/`ucs-2`、`latin1`/`binary` 各组别名转换结果 Buffer 逐字节 `equals` 相等；`transcode_always_returns_buffer_instance_even_for_uint8array_input_bool=true` 确认传入普通 `Uint8Array` 或 `Buffer` 时返回对象 `Buffer.isBuffer` 恒为 True（转 UTF-16LE 的 `'AB'` 输出长度精确为 4）。

第三、四条覆盖完整字节集与零字节：`all_256_latin1_byte_values_roundtrip_exactly_and_utf8_length_is_384_bool=true` 构造 0 到 255 全部字节值的 256 字节序列，转 UTF-8 后长度精确为 **384**（128 个 1 字节加 128 个 2 字节），再转回 Latin1 与原始 Buffer 100% 相等——证明 Latin1 到 UTF-8 数学上是完美单射；`nul_bytes_preserved_in_latin1_utf8_roundtrip_bool=true` 在字节流中混入多个 `0x00` 验证 NUL 字节不充当终止符、完整保留。

第五、六条把 BMP 和星外字符的字节账算清：`bmp_chars_e_accent_cjk_euro_utf8_8_bytes_utf16le_6_bytes_roundtrip_bool=true` 对 `é`+`中`+`€` 三个 BMP 字符验证 UTF-8 共 **8** 字节、UTF-16LE 共 **6** 字节且往返字节完全一致；`two_astral_emoji_string_length_4_both_encodings_8_bytes_roundtrip_bool=true` 对两个星外 emoji 验证 JS 字符串长度（UTF-16 码元数）为 4、UTF-8 与 UTF-16LE 编码后 Buffer 长度都为 **8**、往返一致。

第七到第九条验证视图隔离与 `ascii` 补充边界：`uint8array_view_with_byteoffset_converts_only_window_without_neighbor_bleed_bool=true` 在 16 字节底层 `ArrayBuffer` 中间放 XYZ、前后填无关字节，构造带偏移 `byteOffset` 设为 `5`、长度 3 的 `Uint8Array` 视图转换，输出精确为 `'XYZ'` 没有任何邻居字节串入；`ascii_to_enc_maps_ascii_as_is_and_bmp_non_ascii_to_single_3f_bool=true` 确认 `'A中B'` 转 ascii 精确为 `'A?B'`（hex `413f42`）；`ascii_from_enc_maps_0x80_to_single_replacement_char_utf8_efbfbd_bool=true` 把 `[0x41, 0x80, 0x42]` 转 utf8 得到精确 hex `'41efbfbd42'`（`0x80` 也映射为单个 U+FFFD）。

最后一条 `transcode_never_mutates_input_and_repeated_calls_return_distinct_equal_buffers_bool=true` 在两次调用前后比较源 Buffer 十六进制完全未变，且两次返回对象引用不同（`!==`）但内容完全相等（`.equals` 为 true）。

## 注意事项与适用边界

- `transcode` 不处理 UTF-8 BOM 的特殊剥离语义：若源 UTF-8 字节开头带 BOM 序列且按普通字节流转到其他编码，BOM 对应的 U+FEFF 字符会按普通字符规则被转换或替换，需要剥离 BOM 时应在上层显式判断处理。
- 对于 GBK、GB18030、Big5、Shift_JIS 等复杂多字节字符集，`transcode` 完全不支持；Node 侧这类编码请用 `iconv-lite` 等成熟编解码库或借助 ICU/系统解码能力，不要尝试硬编码字节替换。
- 虽然 `transcode` 底层走原生实现、省去了显式创建中间 JS 字符串的步骤，但在现代 Node（V8 内置快速 UTF 转换）上，`Buffer.toString` 与 `Buffer.from` 组合也非常快；不要假设 `transcode` 在所有场景都必然更快，批量大数据转换前用 `performance.now()` 基准实测。
- 错误捕获建议匹配 `err.code` 而不是报错英文消息文本；遇到像 `U_ILLEGAL_ARGUMENT_ERROR` 这种非 `ERR_` 前缀的原生错误码时，把它显式加入文档或错误码映射表，避免上层按前缀过滤时漏判。

