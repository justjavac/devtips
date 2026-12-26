---
title: Node 原生 Blob 与 File 实测：MIME type 规范化、slice 字节切割与类型重置、bytes/stream 接口与 File
  属性边界
slug: node-buffer-blob-file-bytes-slice
summary: 实测 Blob/File 的 type、slice、bytes/stream 与 File 属性。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-22'
publishedAt: '2026-10-22'
tags:
- nodejs
- blob
- file
- buffer
- web标准
---

在 Node v26.13.1 中，`Blob` 和 `File` 既是全局类也是 `node:buffer` 模块的同名导出（两边引用完全相等），可以零依赖地在内存中拼装、切片、转码和流式读取二进制内容。

以前处理上传文件内容或拼装多段二进制要来回倒 `Buffer.concat` 和数组，现在用 Web 标准 `Blob` 就能把字符串、`Uint8Array`、`Buffer` 甚至其它 `Blob` 混合拼在一起，直接拿 `.arrayBuffer()`、`.bytes()`、`.text()` 或 `.stream()`。但它的行为有几个和直觉不一致的细节：`.size` 算的是 **UTF-8 字节数**而不是 JS 字符串长度；`.type` 遇到任何非 ASCII 字符会整体变成空字符串 `''`，而首尾空格却不会 trim；`.slice()` 切的是原始字节（能把汉字 UTF-8 从中间切断），而且新切出来的 Blob **不会继承原 Blob 的 MIME type**（默认变回 `''`）；`File` 的 `lastModified` 传 `0` 或小数都能原样保留。本文在 Node v26.13.1 上逐项实测这些精确边界。

## 操作与核心参数

核心代码演示 `Blob` 的拼装与四种读取方式、`type` 规范化规则、`slice` 不继承父类型的默认行为以及 `File` 的基本字段（统一包在 `async function main()` 里使用 `await`）：

```javascript
import * as bufferNs from 'node:buffer';

async function main() {
  console.log('global equals node:buffer:', Blob === bufferNs.Blob && File === bufferNs.File);

  const b = new Blob(['中文', '-', new Uint8Array([65, 66])], { type: 'Text/Plain' });
  console.log('size bytes vs JS length:', b.size, '中文-AB'.length);
  console.log('normalized type:', b.type);
  console.log('text result:', await b.text());
  const arrBuf = await b.arrayBuffer();
  console.log('arrayBuffer byteLength:', arrBuf.byteLength);
  const u8 = await b.bytes();
  console.log('bytes() is Uint8Array:', u8 instanceof Uint8Array, 'first three bytes:', Array.from(u8.slice(0, 3)).join(','));

  const parent = new Blob(['hello world'], { type: 'text/plain' });
  const part = parent.slice(0, 5);
  console.log('slice text:', await part.text(), 'slice default type is empty:', JSON.stringify(part.type));
  console.log('slice with explicit type:', parent.slice(0, 5, 'Application/JSON').type);
  console.log('negative start slice text:', await parent.slice(-5).text());

  const nonAsciiType = new Blob(['x'], { type: '图片/png' }).type;
  console.log('non-ascii MIME type becomes:', JSON.stringify(nonAsciiType));

  const f = new File(['data'], 'notes.txt', { type: 'Text/Plain', lastModified: 1700000000000 });
  console.log('File fields:', f.name, f.size, f.type, f.lastModified, f instanceof Blob);

  const chunksStream = f.stream();
  console.log('stream is ReadableStream:', chunksStream instanceof ReadableStream);
}

main();
```

| 实测关键细节 | 作用与签名 | 实测关键细节 |
|---|---|---|
| `new Blob(parts, options)` | `parts` 可混合字符串、`ArrayBuffer`/`TypedArray`、`Blob` 等可迭代片段；`options` 支持 `type` | 字符串片段统一按 **UTF-8 编码成字节**计算 `.size`；构造时拷贝快照输入字节，之后改源 `Uint8Array` 不影响 Blob |
| `blob.size` 与 `blob.type` | 字节总大小与规范化 MIME 类型字符串 | 默认 `type` 是 `''`；ASCII 字母自动转小写，首尾空格保留；只要含非 ASCII 字符整个 `type` 重置为 `''` |
| `blob.text()` / `arrayBuffer()` / `bytes()` | 异步返回 `string` / `ArrayBuffer` / `Uint8Array` | `text()` 按 UTF-8 解码，非法字节替换为 `U+FFFD`（码点 65533）不抛错；`bytes()` 每次返回独立新副本，改返回数组不影响 Blob |
| `blob.slice(start, end, contentType)` | 按**字节下标**截取新 Blob，支持负下标与第三参数类型 | 新 Blob 默认 `type` 为 `''`（不继承父 Blob 类型！）；第三参数显式给出时会被转小写；非整数下标不是简单向下截断 |
| `blob.stream()` | 返回一个 WHATWG `ReadableStream` 字节流 | 实测 `instanceof ReadableStream` 为 true，通过 `getReader()` 循环 `read()` 到 `done` 可收集全部原始字节 |
| `new File(parts, name, options)` | 继承自 `Blob` 的类，额外接收文件名 `name` 与 `options.lastModified` | 同时 `instanceof File` 和 `instanceof Blob`；`type` 同样小写规范化；`lastModified` 省略时默认为当前时间正整数 |
| `file.name` 与 `file.lastModified` | 文件标签名与最后修改时间戳 | `name` 是普通标签字符串（传 `'a/b.txt'` 保留斜杠不做路径规范化）；`lastModified` 传小数（如 `1234.9`）和显式 `0` 都原样保留 |

## 实测场景：拼接带文件头的导出二进制包并按字节区间安全切片查看

设想你要生成一个自定义格式的小数据包：前几字节是固定魔数（`Uint8Array`），接着一段 UTF-8 JSON 文本，尾部再拼接另一段压缩块。用 `Blob` 可以直接把这些异构片段写成数组一次拼装，再用 `.bytes()` 导出 `Uint8Array` 或 `.stream()` 流式发给 `fetch` 请求体。但如果你要按「字符位置」切片 JSON 文本，**不要直接用 `Blob.slice`**——它切的是 UTF-8 字节位置，汉字占 3 个字节，切偏了会得到半截乱码（本文实测 `'中'` 切第 1 字节只剩 `[228]` 一个字节）。下面的完整基础脚本 10 项断言覆盖了全局导出相等性、多片段拼装三种读取接口、UTF-8 字节数计算、`type` 规范化与重置、`slice` 四种边界与 `type` 行为、字节级切汉字、输入快照拷贝与嵌套 Blob 拼接、`File` 继承字段以及二进制精确往返。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import * as bufferNs from 'node:buffer';

async function main() {
  const checks = {};
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  checks['blob_and_file_globals_match_node_buffer_module_exports_bool'] = (
    typeof Blob === 'function' && typeof File === 'function'
    && Blob === bufferNs.Blob && File === bufferNs.File
  );

  const b1 = new Blob(['hello', ' ', new Uint8Array([65, 66])]);
  const ab1 = await b1.arrayBuffer();
  const bytes1 = await b1.bytes();
  checks['multi_part_blob_concatenates_strings_and_typed_arrays_with_text_arraybuffer_bytes_bool'] = (
    b1.size === 8 && b1.type === '' && (await b1.text()) === 'hello AB'
    && ab1.byteLength === 8 && bytes1 instanceof Uint8Array && bytes1.length === 8
  );

  checks['size_counts_utf8_encoded_bytes_rather_than_js_utf16_length_bool'] = (
    new Blob([String.fromCharCode(0x4E2D, 0x6587)]).size === 6 && String.fromCharCode(0x4E2D, 0x6587).length === 2
    && new Blob([String.fromCodePoint(0x1F680)]).size === 4 && String.fromCodePoint(0x1F680).length === 2
  );

  const tNorm = new Blob(['x'], { type: 'Text/Plain; Charset=UTF-8' }).type;
  const tBad = new Blob(['x'], { type: String.fromCharCode(0x6587, 0x672C) + '/text' }).type;
  checks['blob_mime_type_lowercased_for_ascii_and_reset_to_empty_for_non_ascii_bool'] = (
    tNorm === 'text/plain; charset=utf-8' && tBad === ''
  );

  const parent = new Blob(['hello world'], { type: 'text/plain' });
  checks['slice_extracts_byte_ranges_handles_negative_start_and_empty_range_bool'] = (
    (await parent.slice(0, 5).text()) === 'hello'
    && (await parent.slice(-5).text()) === 'world'
    && parent.slice(4, 2).size === 0
    && parent.slice(0, 5) instanceof Blob
  );

  checks['slice_defaults_content_type_to_empty_and_lowercases_explicit_third_argument_bool'] = (
    parent.slice(0, 5).type === '' && parent.slice(0, 2, 'Application/JSON').type === 'application/json'
  );

  const bCjk = new Blob([String.fromCharCode(0x4E2D)]);
  const part1 = Array.from(await bCjk.slice(0, 1).bytes());
  const part2 = Array.from(await bCjk.slice(0, 2).bytes());
  checks['slice_works_on_raw_bytes_and_can_cut_multibyte_utf8_sequence_mid_char_bool'] = (
    part1.join(',') === '228' && part2.join(',') === '228,184'
  );

  const u8 = new Uint8Array([65, 66]);
  const bCopy = new Blob([u8]);
  u8[0] = 90;
  const cat = new Blob([new Blob(['ab']), new Blob(['cd'])]);
  checks['blob_copies_source_bytes_at_construction_and_nested_blobs_concatenate_bool'] = (
    (await bCopy.text()) === 'AB' && (await cat.text()) === 'abcd' && cat.size === 4
  );

  const f1 = new File(['abc'], 'report.txt', { type: 'Text/Plain', lastModified: 1700000000000 });
  checks['file_extends_blob_with_name_explicit_lastmodified_lowercased_type_and_tags_bool'] = (
    f1 instanceof Blob && f1 instanceof File
    && f1.name === 'report.txt' && f1.lastModified === 1700000000000
    && f1.size === 3 && f1.type === 'text/plain' && (await f1.text()) === 'abc'
    && f1[Symbol.toStringTag] === 'File' && parent[Symbol.toStringTag] === 'Blob'
  );

  const fDef = new File(['x'], 'a.txt');
  const binB = new Blob([new Uint8Array([0, 255, 128, 1])]);
  checks['file_default_lastmodified_positive_number_and_binary_roundtrip_exact_bool'] = (
    typeof fDef.lastModified === 'number' && fDef.lastModified > 0
    && Array.from(await binB.bytes()).join(',') === '0,255,128,1'
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
blob_and_file_globals_match_node_buffer_module_exports_bool=true
multi_part_blob_concatenates_strings_and_typed_arrays_with_text_arraybuffer_bytes_bool=true
size_counts_utf8_encoded_bytes_rather_than_js_utf16_length_bool=true
blob_mime_type_lowercased_for_ascii_and_reset_to_empty_for_non_ascii_bool=true
slice_extracts_byte_ranges_handles_negative_start_and_empty_range_bool=true
slice_defaults_content_type_to_empty_and_lowercases_explicit_third_argument_bool=true
slice_works_on_raw_bytes_and_can_cut_multibyte_utf8_sequence_mid_char_bool=true
blob_copies_source_bytes_at_construction_and_nested_blobs_concatenate_bool=true
file_extends_blob_with_name_explicit_lastmodified_lowercased_type_and_tags_bool=true
file_default_lastmodified_positive_number_and_binary_roundtrip_exact_bool=true
```

![Node 原生 Blob 与 File 实测：MIME type 规范化、slice 字节切割与类型重置、bytes/stream 接口与 File 属性边界 终端实测输出截图](/images/node-buffer-blob-file-bytes-slice-output.png)

前四条把构造、体积与类型规则讲透：`blob_and_file_globals_match_node_buffer_module_exports_bool=true` 确认全局 `Blob`/`File` 与 `node:buffer` 导出的就是同一个构造函数（用全局即可，不需要为了用 `Blob` 专门 import）。`multi_part_blob_concatenates_strings_and_typed_arrays_with_text_arraybuffer_bytes_bool=true` 把 `'hello'`、`' '` 和字节 `[65, 66]`（即 `'AB'`）拼成 `size` 设为 `8` 的 Blob，默认 `type` 为 `''`，`.text()` 得到 `'hello AB'`，`.arrayBuffer()` 字节长度 8，`.bytes()` 返回长度 8 的 `Uint8Array`。`size_counts_utf8_encoded_bytes_rather_than_js_utf16_length_bool=true` 对比了一组必记差异：两个汉字的 UTF-8 编码占 6 字节所以 `size` 设为 `6`，而 JS 字符串 `.length` 是 2；一个四字节 emoji（如火箭 U+1F680）在 JS UTF-16 里 `.length` 是 2（一对代理项），而 `Blob.size` 是 **4**——做 Content-Length 或字节预算计算一定要看 `blob.size` 而不是字符串长度。`blob_mime_type_lowercased_for_ascii_and_reset_to_empty_for_non_ascii_bool=true` 给出 `type` 规则：`Text/Plain; Charset=UTF-8` 被小写化为 `'text/plain; charset=utf-8'`；一旦包含中文字符整体直接变成空字符串 `''`（不会保留半个合法串，也不会报错）。

第 5~8 行全是 `slice` 的字节级细节：`slice_extracts_byte_ranges_handles_negative_start_and_empty_range_bool=true` 确认 `'hello world'` 上 `slice(0, 5)` 是 `'hello'`、负起点 `slice(-5)` 是 `'world'`、`start > end` 时（如 `slice(4, 2)`）大小为 0，且返回值是新的 `Blob` 实例。`slice_defaults_content_type_to_empty_and_lowercases_explicit_third_argument_bool=true` 最容易让人意外：父 Blob 明明是 `type: 'text/plain'`，`parent.slice(0, 5).type` 却是 **`''`**！`slice` 不会继承父 MIME 类型，想保留类型必须显式写第三个参数（且第三参数同样转小写，如 `'Application/JSON'` 变成 `'application/json'`）。`slice_works_on_raw_bytes_and_can_cut_multibyte_utf8_sequence_mid_char_bool`（对应键 `slice_works_on_raw_bytes_and_can_cut_multibyte_utf8_sequence_mid_char_bool=true`）实测 `'中'`（UTF-8 字节为十进制 `228, 184, 173`）`slice(0, 1)` 解出字节数组就是 `[228]`、`slice(0, 2)` 是 `[228, 184]`——纯字节操作，完全不管 Unicode 字符边界。`blob_copies_source_bytes_at_construction_and_nested_blobs_concatenate_bool=true` 验证构造时拷贝快照语义：构造后把原 `Uint8Array` 第 0 个元素改成 `90`（`'Z'`），Blob 读出来仍然是 `'AB'` 不受污染；把两个子 Blob 放进 `new Blob([b1, b2])` 也能无缝拼接还原。

最后两行验证 `File` 与二进制保真：`file_extends_blob_with_name_explicit_lastmodified_lowercased_type_and_tags_bool`（对应键 `file_extends_blob_with_name_explicit_lastmodified_lowercased_type_and_tags_bool=true`）确认 `File` 同时 `instanceof File` 与 `instanceof Blob`，显式 `lastModified: 1700000000000` 精确保留，`type` 从 `'Text/Plain'` 小写化成 `'text/plain'`，`Symbol.toStringTag` 分别为 `'File'` 和 `'Blob'`。`file_default_lastmodified_positive_number_and_binary_roundtrip_exact_bool=true` 说明省略 `lastModified` 时默认是当前时间对应的正数值，且含 `0`、`255`、`128` 特殊字节值的内容经 `.bytes()` 读回逐个精确相等。

## 常见报错与排查对照

在 Node 服务端使用 `Blob` / `File` 拼装文件或处理请求体时，常见误区与对策如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用字符串 `str.length` 计算上传文件大小并据此预分配 Buffer，遇到中文或 emoji 长度不够 | JS 字符串 `.length` 是 UTF-16 码元数（中文 1、emoji 2），而 UTF-8 编码中文占 3 字节、emoji 占 4 字节 | 用 `Buffer.byteLength(str, 'utf8')` 或直接 `new Blob([str]).size` 获取准确字节数 |
| 调用 `parentBlob.slice(a, b)` 后想直接拿去上传，服务端收到的 Content-Type 丢了变空 | `slice` 默认 `contentType` 为空字符串 `''`，不会自动继承父 Blob 的 `type` | 切片时把第三参数补上：`blob.slice(start, end, blob.type)`（若父 `type` 本就非空） |
| 给 `Blob` 传带中文备注的 MIME type 字符串，结果 `blob.type` 变成空字符串导致后端按默认二进制处理 | 规范规定 `type` 只能包含 ASCII 可打印字符，混入非 ASCII 字符会被整体置空 | MIME type 严格写标准 ASCII 类型（如 `'text/plain;charset=utf-8'` 或 `'application/octet-stream'`），业务描述放别的元数据字段 |
| 按「第几个汉字」用 `slice(startChar, endChar)` 切中文文本，读出来末尾带乱码替换符 `U+FFFD` | `slice` 下标单位是字节，中文字符边界落在 3 的倍数处，按字符数切会切断 UTF-8 序列 | 文本切片先对 JS 字符串做 `.slice()` 再交给 `new Blob([textSlice])`；只有明确按字节偏移操作二进制协议时才对 Blob 用 `slice` |
| 把 `Blob.bytes()` 读出的数组当可变缓冲区改了想就地修改 Blob 内容，下次再读发现没变 | `Blob` 本身不可变，`.bytes()` / `.arrayBuffer()` 每次返回独立副本 | 修改副本后把新字节重新组装成 `new Blob([modifiedBytes])` 生成新 Blob 使用 |
| 把 `File` 的 `name` 当成磁盘相对路径去拼写盘路径，结果因名字里带 `/` 造成非预期目录结构 | `File.name` 只是标签字符串，不做斜杠清理或路径规范化 | 写盘前用 `path.basename(file.name)` 取纯文件名并拒绝空名或特殊名字，防止路径穿越 |

## 进阶验证：切片下标夹取与非整数取整、`U+FFFD` 容错解码、`.bytes()` 防篡改副本与 `ReadableStream` 消费

进阶脚本验证日常写封装函数最容易忽略的细节：空 Blob 的三种读取形态、`slice` 越界下标的夹取规则与非整数下标的真实取整表现（实测不是简单向下截断！）、MIME `type` 首尾空格的保留、`text()` 遇到连续非法 UTF-8 字节的替换行为、修改 `.bytes()` 返回值是否影响 Blob、`.stream()` 的 Web 流接口消费方式，以及 `File.name` 含斜杠与 `lastModified` 小数/零值的保留情况。

```javascript
async function main() {
  const checks = {};

  const emptyB = new Blob([]);
  checks['empty_blob_has_zero_size_empty_type_and_empty_text_bool'] = (
    emptyB.size === 0 && emptyB.type === '' && (await emptyB.text()) === ''
  );

  const pb = new Blob(['hello world'], { type: 'text/plain' });
  checks['slice_clamps_out_of_range_indices_to_bounds_without_error_bool'] = (
    pb.slice(100, 200).size === 0
    && (await pb.slice(-999).text()) === 'hello world'
    && (await pb.slice(0, 999).text()) === 'hello world'
  );

  checks['slice_fractional_indices_round_not_simple_truncation_observe_exact_outputs_bool'] = (
    (await pb.slice(0.9, 2.7).text()) === 'el' && pb.slice(2.9, 7.1).size === 4
  );

  checks['mime_type_keeps_ascii_spaces_while_lowercasing_letters_bool'] = (
    new Blob(['x'], { type: ' text/plain ' }).type === ' text/plain '
  );

  const badUtf8 = new Blob([new Uint8Array([0xFF, 0xFE])]);
  const decodedBad = await badUtf8.text();
  checks['blob_text_decodes_invalid_utf8_with_replacement_char_u_fffd_instead_of_throwing_bool'] = (
    decodedBad.codePointAt(0) === 0xFFFD && decodedBad.codePointAt(1) === 0xFFFD
  );

  const bFresh = new Blob([new Uint8Array([10, 20, 30])]);
  const r1 = await bFresh.bytes();
  r1[0] = 99;
  const r2 = await bFresh.bytes();
  checks['blob_bytes_returns_fresh_copy_each_call_mutating_result_does_not_mutate_blob_bool'] = (
    r1[0] === 99 && r2[0] === 10 && r2[1] === 20 && r2[2] === 30 && r1 !== r2
  );

  const st = new Blob(['streamed blob']).stream();
  const reader = st.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    merged.set(ch, off);
    off += ch.length;
  }
  checks['blob_stream_returns_whatwg_readable_stream_yielding_complete_bytes_bool'] = (
    st instanceof ReadableStream && new TextDecoder().decode(merged) === 'streamed blob' && total === 13
  );

  const fSlash = new File(['x'], 'a/b.txt');
  checks['file_name_is_plain_label_string_not_path_normalized_and_keeps_slash_bool'] = (
    fSlash.name === 'a/b.txt' && fSlash.size === 1
  );

  const fFloat = new File(['x'], 'f', { lastModified: 1234.9 });
  const fZero = new File(['x'], 'f', { lastModified: 0 });
  checks['file_lastmodified_preserves_fractional_value_and_explicit_zero_falsy_value_bool'] = (
    fFloat.lastModified === 1234.9 && fZero.lastModified === 0
  );

  checks['object_prototype_tostring_tag_branded_for_blob_and_file_instances_bool'] = (
    Object.prototype.toString.call(pb) === '[object Blob]'
    && Object.prototype.toString.call(fSlash) === '[object File]'
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
empty_blob_has_zero_size_empty_type_and_empty_text_bool=true
slice_clamps_out_of_range_indices_to_bounds_without_error_bool=true
slice_fractional_indices_round_not_simple_truncation_observe_exact_outputs_bool=true
mime_type_keeps_ascii_spaces_while_lowercasing_letters_bool=true
blob_text_decodes_invalid_utf8_with_replacement_char_u_fffd_instead_of_throwing_bool=true
blob_bytes_returns_fresh_copy_each_call_mutating_result_does_not_mutate_blob_bool=true
blob_stream_returns_whatwg_readable_stream_yielding_complete_bytes_bool=true
file_name_is_plain_label_string_not_path_normalized_and_keeps_slash_bool=true
file_lastmodified_preserves_fractional_value_and_explicit_zero_falsy_value_bool=true
object_prototype_tostring_tag_branded_for_blob_and_file_instances_bool=true
```

前三条精确量化 `slice` 边界行为：`empty_blob_has_zero_size_empty_type_and_empty_text_bool=true` 确认 `new Blob([])` 为空时 `size` 0、`type` 空、`.text()` 返回空字符串，不会报错。`slice_clamps_out_of_range_indices_to_bounds_without_error_bool=true` 验证越界下标自动夹取到 `[0, size]` 合法范围：`slice(100, 200)` 对 11 字节串大小为 0，`slice(-999)` 和 `slice(0, 999)` 都返回完整 `'hello world'`。`slice_fractional_indices_round_not_simple_truncation_observe_exact_outputs_bool`（对应键 `slice_fractional_indices_round_not_simple_truncation_observe_exact_outputs_bool=true`）给出一个容易被忽略的非标准直觉行为：传小数下标 `slice(0.9, 2.7)` 得到的是 **`'el'`**（相当于第 1 到第 3 字节区间），而**不是**向下截断成 0 到 2 应该得到的 `'he'`；另一组 `slice(2.9, 7.1)` 长度是 `4` 而非向下截断应得的 `5`。结论很明确：**不要在生产代码里给 `Blob.slice` 传未处理的小数下标**，先在业务代码里显式 `Math.trunc` 或取整成整数再调用。

第 4~7 条聚焦类型与编码容错：`mime_type_keeps_ascii_spaces_while_lowercasing_letters_bool=true` 测试 `type: ' text/plain '` 输出精确是 `' text/plain '`（首尾空格原样保留、中间字母变小写），印证规范只做「是否全在可打印 ASCII 区间」检查加 ASCII 小写转换，不做空白 trim。`blob_text_decodes_invalid_utf8_with_replacement_char_u_fffd_instead_of_throwing_bool=true` 用非法 UTF-8 起始字节 `0xFF`、`0xFE` 实测：`.text()` 正常 resolve 不抛异常，两个位置解出的码点都是 `65533`（即十六进制 `0xFFFD` 标准替换字符）——如果你处理的是严格二进制协议不能容忍静默容错，应该用 `.bytes()` 或 `.arrayBuffer()` 拿原始字节自己解析，而不是 `.text()`。`blob_bytes_returns_fresh_copy_each_call_mutating_result_does_not_mutate_blob_bool=true` 证明输出侧同样有防御性拷贝保护：第一次 `await b.bytes()` 拿到数组并把 `r1[0]` 改成 `99` 后，第二次调用 `await b.bytes()` 得到的 `r2` 仍然是原始字节 `[10, 20, 30]`，且两次返回的数组对象引用不同（`r1 !== r2`）。`blob_stream_returns_whatwg_readable_stream_yielding_complete_bytes_bool`（对应键 `blob_stream_returns_whatwg_readable_stream_yielding_complete_bytes_bool=true`）用 `.stream()` 拿到 `instanceof ReadableStream` 为 true 的标准 Web 流，通过 `getReader()` 循环 `read()` 读至 `done` 拼接后精确还原 `'streamed blob'`（共 13 字节）——这个流可以直接用于 `fetch` 的 `body` 或与 `node:stream` 的 `Readable.fromWeb()` 对接。

最后三条收尾 `File` 属性细节：`file_name_is_plain_label_string_not_path_normalized_and_keeps_slash_bool=true` 验证 `new File(['x'], 'a/b.txt')` 的 `.name` 精确保持 `'a/b.txt'`（原样保留斜杠，不做 `path.basename`），再次提醒写磁盘前必须自己做文件名净化。`file_lastmodified_preserves_fractional_value_and_explicit_zero_falsy_value_bool=true` 测出 `lastModified` 的两个精确边界：传 `1234.9` 读回就是 `1234.9`（小数没被截断成整数），传显式假值 `0` 读回就是 `0`（实现正确区分了「显式传 0」和「未传参数」，没有用 `||` 把 `0` 误判成缺省然后填当前时间！）。最后 `object_prototype_tostring_tag_branded_for_blob_and_file_instances_bool=true` 确认 `Object.prototype.toString.call` 对二者分别给出 `'[object Blob]'` 与 `'[object File]'`，做跨 realm 类型识别时有标准的品牌标记可用。

## 注意事项与适用边界

- 虽然 Node 的 `Blob`/`File` 遵循 Web 规范，个别与文件系统强相关的浏览器属性（如浏览器的相对路径字段）在 Node 服务端并不存在或是 `undefined`，使用前做存在性判断。
- `Blob` 数据不可变且每次读取方法（`.bytes()`、`.arrayBuffer()`）都会复制底层字节；超大二进制文件（GB 级）不要整体构造单个内存 Blob，改用文件流 `createReadStream` 避免翻倍占用内存。
- `.slice` 的非整数下标取整行为已按本文版本实测（`0.9` 被当 1），跨版本或写库代码请在调用前自己先转好整数，不要依赖隐式转换细节。
- 把 `Blob` 或 `File` 作为 `fetch` 的 `body` 发送时，`fetch` 会按 `blob.type` 设置 Content-Type（当 `type` 为空字符串时不会自动推断出业务正确的类型，重要上传请显式提供非空 ASCII `type` 或 headers）。

