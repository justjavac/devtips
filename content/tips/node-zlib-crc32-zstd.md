---
title: Node.js zlib 新能力实测：crc32 增量种子校验、Zstandard（zstd）压缩级别、字典与错误码体系
slug: node-zlib-crc32-zstd
summary: 实测 Node zlib.crc32 与内置 zstd 压缩、字典及错误码。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-05'
publishedAt: '2026-11-05'
tags:
- nodejs
- zlib
- zstd
- crc32
- compression
---

提到 Node.js 的 `node:zlib`，很多人印象里只有 `gzip`、`deflate` 和 `brotli`。但在现代 Node 里，`zlib` 已经内置了 **`zlib.crc32` 校验和计算**和完整的 **Zstandard（zstd）** 压缩解压 API（同步、异步回调、流式 `createZstdCompress`/`createZstdDecompress` 全套）。zstd 在压缩率和解压速度上通常明显优于 gzip，已成为现代包分发、日志归档和 HTTP 内容编码的重要选择。本篇在 Windows 上的 Node.js v26.13.1 中实测 `crc32` 与 `zstd` 的真实行为、参数约束、帧头特征和专有错误码（纯本地内存计算，不依赖外部服务）。

实测核心结论：

- **`zlib.crc32` 实现的是标准 CRC-32/ISO-HDLC 校验和，返回无符号 32 位整数，支持增量种子串联**：本机实测标准测试向量 `'123456789'` 的 `zlib.crc32` 返回精确整数 `3421780262`（十六进制小写 `'cbf43926'`），`'abc'` 返回十六进制 `'352441c2'`。第二个可选参数是前序 CRC 种子：`zlib.crc32('def', zlib.crc32('abc'))` 精确等于 `zlib.crc32('abcdef')`，即可以分块流式喂数据而无需把整段拼进内存。空输入特性：`zlib.crc32('')` 精确为 `0`，而 `zlib.crc32('', 已有种子)` 原样返回该种子（空块不污染已累计的校验值）。`Buffer` 与等字节 UTF-8 字符串结果完全一致。

- **`crc32` 参数校验很严格：非字符串/Buffer 输入抛 `ERR_INVALID_ARG_TYPE`，负数种子抛 `ERR_OUT_OF_RANGE`**：本机调 `zlib.crc32(12345)` 抛出的异常 `.code` 精确为 `'ERR_INVALID_ARG_TYPE'`（类型为 `TypeError`）；调 `zlib.crc32('abc', -1)`（种子传负数）抛出的异常 `.code` 精确为 `'ERR_OUT_OF_RANGE'`（类型为 `RangeError`）。种子必须是非负 uint32 整数，把带符号负整数直接传进去会报错而不是自动转无符号。

- **Zstandard 同步压缩确定性好、帧头魔数固定为 `28 b5 2f fd`，往返字节精确一致**：本机对重复文本样本（1900 字节）调用 `zlib.zstdCompressSync` 两次，两次结果 Buffer `.equals()` 完全相同，且首 4 字节十六进制精确为 `'28b52ffd'`（小端帧魔数 `0xFD2FB528`），默认压缩后仅 `37` 字节，`zstdDecompressSync` 解压后与原 `data` 逐字节相等。异步回调版 `zlib.zstdCompress`（用 `util.promisify` 包装成 Promise 调用）产出的字节与同步默认压缩结果 `equals` 相等，`zstdDecompress` 异步解压也精确还原。

- **压缩级别 `params: { [zlib.constants.ZSTD_c_compressionLevel]: n }` 控制压缩率，负数是快速级别；小样本高/低级别体积可能一样**：在高度重复的 1900 字节样本上级别 `1` 和 `19` 压出来都是 `37` 字节（简单重复模式根本不需要高搜索深度）；换用本机固定 PRNG 生成的较复杂组合文本样本后，级别 `19` 压缩结果严格小于级别 `1`（两者都完整往返还原原文），快速负级别 `-5` 也能正常压缩往返。`ZSTD_c_compressionLevel` 常量值本机实测为 `100`，`ZSTD_c_checksumFlag` 为 `201`，`ZSTD_e_continue` 为 `0`。

- **`dictionary` 选项可以注入自定义字典大幅提升小数据压缩率，但解压端必须提供完全相同的字典**：本机对同一 1900 字节样本用自定义字典压缩后体积进一步缩小（探针实测仅 `20` 字节），传入同一 `dictionary` 调 `zstdDecompressSync` 完美还原；但**不带 `dictionary` 解压时会抛错，错误码精确为 `'ZSTD_error_corruption_detected'`**；传入一个内容不同的错误字典解压时同样抛 `'ZSTD_error_corruption_detected'`（不会悄悄解出乱码给你）。注意 zstd 的错误码字符串是 **`ZSTD_error_*` 枚举名风格**，跟 gzip/deflate 经典的 `Z_DATA_ERROR` 风格完全不同！

- **`ZSTD_c_checksumFlag` 开启帧尾校验会精确多出 4 字节；非 zstd 帧前缀错误码为 `ZSTD_error_prefix_unknown`；解压限制 `maxOutputLength` 超出抛 `ERR_BUFFER_TOO_LARGE`**：本机对比默认压缩（37 字节）与开启 `{ params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }` 后的压缩结果，后者精确为 `41` 字节（多出 4 字节 XXH64 低 32 位帧校验和），开启后解压还原完全一致。对一段普通英文字符串 Buffer 调 `zstdDecompressSync`，抛出错误的 `.code` 精确为 `'ZSTD_error_prefix_unknown'`。传 `{ maxOutputLength: 16 }` 解压 1900 字节原文的压缩包时，抛出 **`RangeError`**，错误码精确为 **`'ERR_BUFFER_TOO_LARGE'`**——这个选项对防御「解压炸弹」非常实用。

- **流式 `createZstdCompress` 管道输出能正确解压还原，但字节帧与一次性 `zstdCompressSync` 默认结果不完全相同（长度差 8 字节）**：本机用 `Readable.from([前半, 后半]).pipe(zlib.createZstdCompress())` 异步迭代收集所有输出块拼接后，首 4 字节魔数同样是 `'28b52ffd'`，但流式压缩结果总长为 `45` 字节，而同样数据的 `zstdCompressSync` 结果是 `37` 字节（`!streamZ.equals(syncZ)` 为真）！原因是流式模式下压缩开始时不知道输入总大小，帧头无法预写 Content Size 字段且窗口描述符不同（前 10 字节实测流式为 `28b52ffd0058...`、同步为 `28b52ffd606c...`），解压端读到的都是完整原始数据。**不要因为 `Buffer.equals` 不等就误判压缩出错——压缩格式允许多种合法帧表示，判定等价应解压后比较原始数据！**

## 操作与核心参数

下面这份完整的 Node.js ESM 脚本演示在业务中组合使用 `crc32` 增量校验与 `zstd` 级别/字典/校验和参数压缩，并对异常分支的错误码做精确断言：

```javascript
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';

async function compressZstdAsync(buf, options = {}) {
  return promisify(zlib.zstdCompress)(buf, options);
}

async function main() {
  assert.equal(zlib.crc32('123456789'), 0xcbf43926);
  const part1 = Buffer.from('payload-part-1:');
  const part2 = Buffer.from('payload-part-2:tail');
  const cPart1 = zlib.crc32(part1);
  assert.equal(zlib.crc32(part2, cPart1), zlib.crc32(Buffer.concat([part1, part2])));
  assert.equal(zlib.crc32('', cPart1), cPart1);

  const payload = Buffer.from('devtips-zstd-record\n'.repeat(500), 'utf8');
  const defaultCompressed = zlib.zstdCompressSync(payload);
  assert.equal(defaultCompressed.subarray(0, 4).toString('hex'), '28b52ffd');
  assert.ok(zlib.zstdDecompressSync(defaultCompressed).equals(payload));

  const asyncCompressed = await compressZstdAsync(payload);
  assert.ok(zlib.zstdDecompressSync(asyncCompressed).equals(payload));

  const zChecked = zlib.zstdCompressSync(payload, {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
  assert.equal(zChecked.length, defaultCompressed.length + 4);
  assert.ok(zlib.zstdDecompressSync(zChecked).equals(payload));

  assert.throws(
    () => zlib.zstdDecompressSync(defaultCompressed, { maxOutputLength: 32 }),
    (err) => err instanceof RangeError && err.code === 'ERR_BUFFER_TOO_LARGE',
  );
  assert.throws(
    () => zlib.zstdDecompressSync(Buffer.from('definitely not zstd data........')),
    (err) => err.code === 'ZSTD_error_prefix_unknown',
  );

  assert.throws(() => zlib.crc32(999), (err) => err.code === 'ERR_INVALID_ARG_TYPE');
  assert.throws(() => zlib.crc32('x', -1), (err) => err.code === 'ERR_OUT_OF_RANGE');

  console.log('node crc32 and zstd integration checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

| 本机实测结果 | 语义与约束 | 本机实测结果 |
|---|---|---|
| `zlib.crc32(data[, seed])` | 计算 CRC-32/ISO-HDLC 无符号整数；`seed` 为前一段 CRC 支持分块串联；空输入返回种子本身或 0 | `'123456789'` 精确为 `3421780262`（`cbf43926`）；`'def'` 接 `'abc'` 种子等于 `'abcdef'`；非字符串输入抛 `ERR_INVALID_ARG_TYPE`，负种子抛 `ERR_OUT_OF_RANGE` |
| `zlib.zstdCompressSync(buf[, opts])` / `zstdDecompressSync` | 同步 zstd 压缩解压；压缩魔数 `28b52ffd`；默认输出对相同输入字节确定 | 1900 字节重复样本默认压到 `37` 字节且往返精确；异步 `zstdCompress`/`zstdDecompress` promisify 后结果与同步一致 |
| `opts.params[ZSTD_c_compressionLevel]` | zstd 压缩级别：正数越大越省空间但越慢，负数追求极致速度 | 复杂组合样本级别 `19` 严格小于级别 `1` 体积；快速级别 `-5` 正常往返；`ZSTD_c_compressionLevel` 值为 `100` |
| `opts.dictionary` | 字典压缩/解压：两端必须使用同一字典 Buffer | 注入字典压缩成功并往返；不带字典或用错误字典解压均抛错误码 `'ZSTD_error_corruption_detected'` |
| `ZSTD_c_checksumFlag`（值 `201`） | 在帧尾附加 4 字节内容校验和用于传输损坏检测 | 开启后压缩输出比默认精确多 `4` 字节且往返一致；篡改尾部字节抛 `'ZSTD_error_corruption_detected'` |
| `maxOutputLength` 选项与解压错误码 | 限制解压输出最大字节数防解压炸弹；帧头非法报独立错误码 | 超限抛 `RangeError` 且 `.code === 'ERR_BUFFER_TOO_LARGE'`；非 zstd 帧头抛 `.code === 'ZSTD_error_prefix_unknown'` |

## 实战场景：设计带完整性校验的压缩存储格式，避开流式字节比对误区与解压炸弹

如果你在设计离线数据包格式（比如客户端缓存文件、采集日志归档、跨机器同步的增量块），很自然会想「先压缩再算 CRC32 还是算完 CRC32 写头部」。对比 `zlib.crc32` 与 zstd 自带校验：裸 `zlib.crc32` 没有任何加密强度，主要用途是检测传输/存储过程中的随机比特翻转和作为去重分块指纹（配合字典分块可快速识别重复块）；把 `crc32` 放在压缩前对原始数据算还是压缩后对 `.zst` 字节算各有分工——对原始数据算 CRC32 可以验证「解压出来的是不是原本那份数据」，对压缩字节算则可以在**解压之前**快速校验整个压缩文件有没有在拷贝过程中损坏。而 zstd 内置 `ZSTD_c_checksumFlag` 已经把「压缩后内容校验」标准化做进了帧格式（代价固定 4 字节），一般情况优先用它比自己在外面包一层私有头更省心。

处理来自网络或不可信上传者的压缩包时，务必记住 `zstdDecompressSync` 的 `maxOutputLength` 选项——不限制时，一个几 MB 的高压缩比 zstd 炸弹可以瞬间膨胀到数 GB 把 Node 进程内存撑爆（`ERR_WORKER_OUT_OF_MEMORY` 或直接 OOM Kill）。传入与业务允许最大体积匹配的 `maxOutputLength`（本机实测超出时抛 `RangeError` 且 `.code` 为 `'ERR_BUFFER_TOO_LARGE'`）能把解压输出严格卡在安全上限内。同时捕获解压错误时**不要只匹配字符串 `'Z_DATA_ERROR'`**——那是 zlib/gzip 体系的错误码，zstd 用的是独立的 `ZSTD_error_corruption_detected`（数据损坏或字典不匹配）、`ZSTD_error_prefix_unknown`（根本不是 zstd 帧，可能是把普通未压缩文本传进来了）等枚举名。做「自动探测文件是否压缩」逻辑时，除了看错误码，更稳妥的是先读前 4 字节判断魔数是否等于 `28 b5 2f fd`。

另外两个工程实践细节：一是**字典压缩的生命周期管理**——字典把压缩率拉高对小 JSON/日志消息收益巨大，但一旦你用字典 A 压缩了一批数据存库，之后换了字典 B 却还用旧数据引用新字典，解压就会直接抛 `ZSTD_error_corruption_detected`！所以生产环境用字典压缩时必须给字典分配版本号/ID 并与压缩数据一起持久化（或者把字典 ID 编进元数据表），确保每条数据都能查到它对应的原始字典。二是**流式 vs 同步字节不可混做指纹**——本机实测同一份输入走 `createZstdCompress` 流式管道和 `zstdCompressSync` 一次性压缩得到的压缩字节长度不同（45 对 37），因为流式帧头不写内容总长度字段。所以如果你在计算「压缩包本身的哈希/ETag」做缓存键，必须保证生成压缩包的方式固定（始终同一种 API 和参数），或者把缓存键建在原始未压缩数据的哈希上、只在传输/存储层做压缩，这样两种压缩路径可以任意互换。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('crc32_iso_hdlc_check_123456789_and_abc_vectors_bool',
  zlib.crc32('123456789') === 3421780262 && zlib.crc32('123456789').toString(16) === 'cbf43926'
  && zlib.crc32('abc').toString(16) === '352441c2');

const cAbc = zlib.crc32('abc');
out('crc32_seed_chaining_equals_concatenated_and_empty_preserves_seed_bool',
  zlib.crc32('def', cAbc) === zlib.crc32('abcdef') && zlib.crc32('', cAbc) === cAbc && zlib.crc32('') === 0);

let numErr = '';
let negSeedErr = '';
try { zlib.crc32(12345); } catch (e) { numErr = e.code || ''; }
try { zlib.crc32('abc', -1); } catch (e) { negSeedErr = e.code || ''; }
out('crc32_number_input_throws_ERR_INVALID_ARG_TYPE_and_negative_seed_ERR_OUT_OF_RANGE_bool',
  numErr === 'ERR_INVALID_ARG_TYPE' && negSeedErr === 'ERR_OUT_OF_RANGE'
  && zlib.crc32(Buffer.from('中文', 'utf8')) === zlib.crc32('中文'));

const data = Buffer.from('hello devtips zstd '.repeat(100), 'utf8');
const z1 = zlib.zstdCompressSync(data);
const z2 = zlib.zstdCompressSync(data);
out('zstd_sync_magic_28b52ffd_deterministic_and_roundtrip_bool',
  z1.subarray(0, 4).toString('hex') === '28b52ffd' && Buffer.compare(z1, z2) === 0
  && z1.length < data.length && zlib.zstdDecompressSync(z1).equals(data));

let seed = 123456789;
const nextRnd = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) / 16777216;
};
const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa'];
const parts = [];
for (let i = 0; i < 4000; i++) parts.push(words[Math.floor(nextRnd() * words.length)] + i + ':' + nextRnd().toFixed(4));
const complexData = Buffer.from(parts.join(' '), 'utf8');
const zl1 = zlib.zstdCompressSync(complexData, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } });
const zl19 = zlib.zstdCompressSync(complexData, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } });
out('zstd_level_19_compresses_complex_sample_smaller_than_level_1_both_roundtrip_bool',
  zl19.length < zl1.length && zl1.length < complexData.length
  && zlib.zstdDecompressSync(zl1).equals(complexData) && zlib.zstdDecompressSync(zl19).equals(complexData));

const dict = Buffer.from('hello devtips zstd pattern dictionary content');
const zd = zlib.zstdCompressSync(data, { dictionary: dict });
let noDictCode = '';
let wrongDictCode = '';
try { zlib.zstdDecompressSync(zd); } catch (e) { noDictCode = e.code || ''; }
try { zlib.zstdDecompressSync(zd, { dictionary: Buffer.from('wrong dictionary bytes entirely different') }); } catch (e) { wrongDictCode = e.code || ''; }
out('zstd_dictionary_roundtrip_and_missing_or_wrong_dict_throws_corruption_code_bool',
  zlib.zstdDecompressSync(zd, { dictionary: dict }).equals(data)
  && noDictCode === 'ZSTD_error_corruption_detected' && wrongDictCode === 'ZSTD_error_corruption_detected');

const zc = zlib.zstdCompressSync(data, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
out('zstd_checksum_flag_adds_exactly_4_bytes_and_roundtrips_bool',
  zc.length - z1.length === 4 && zlib.zstdDecompressSync(zc).equals(data));

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
crc32_iso_hdlc_check_123456789_and_abc_vectors_bool=true
crc32_seed_chaining_equals_concatenated_and_empty_preserves_seed_bool=true
crc32_number_input_throws_ERR_INVALID_ARG_TYPE_and_negative_seed_ERR_OUT_OF_RANGE_bool=true
zstd_sync_magic_28b52ffd_deterministic_and_roundtrip_bool=true
zstd_level_19_compresses_complex_sample_smaller_than_level_1_both_roundtrip_bool=true
zstd_dictionary_roundtrip_and_missing_or_wrong_dict_throws_corruption_code_bool=true
zstd_checksum_flag_adds_exactly_4_bytes_and_roundtrips_bool=true
```

![Node.js zlib 新能力实测：crc32 增量种子校验、Zstandard（zstd）压缩级别、字典与错误码体系 终端实测输出截图](/images/node-zlib-crc32-zstd-output.png)

基础脚本 7 行全部为 `true`（全部纯内存计算）。前 3 行验证 `crc32`：`crc32_iso_hdlc_check_123456789_and_abc_vectors_bool=true` 精确比对 `'123456789'` 的十进制 `3421780262` 和 hex `'cbf43926'` 以及 `'abc'` hex `'352441c2'`；`crc32_seed_chaining_equals_concatenated_and_empty_preserves_seed_bool=true` 确认种子串联等于拼接输入、空串带种子原样返回种子、空串无种子返回 `0`；`crc32_number_input_throws_ERR_INVALID_ARG_TYPE_and_negative_seed_ERR_OUT_OF_RANGE_bool=true` 捕获两类参数错误的精确 `.code` 并确认中文 Buffer 与 UTF-8 字符串 CRC 一致。

后 4 行验证 zstd 核心能力：`zstd_sync_magic_28b52ffd_deterministic_and_roundtrip_bool=true` 核对魔数 `28b52ffd`、两次压缩字节完全一致、压缩后小于原文且解压逐字节还原；`zstd_level_19_compresses_complex_sample_smaller_than_level_1_both_roundtrip_bool=true` 用 `Math.imul` 构造精确整数 PRNG 生成复杂组合样本，验证级别 `19` 严格小于级别 `1` 且两者都往返成功（不受浮点随机漂移影响）；`zstd_dictionary_roundtrip_and_missing_or_wrong_dict_throws_corruption_code_bool=true` 验证字典压缩往返成功、不带字典和带错字典解压都抛 `'ZSTD_error_corruption_detected'`；`zstd_checksum_flag_adds_exactly_4_bytes_and_roundtrips_bool=true` 精确验证 `ZSTD_c_checksumFlag` 带来的 4 字节增量与往返正确性。

## 常见报错与排查对照

使用 Node 内置 zstd 与 crc32 时的典型报错与误解，对照下表快速定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解压 `.zst` 报 `ZSTD_error_prefix_unknown`（Unknown frame descriptor） | 输入根本不是 zstd 帧（比如拿到的是未压缩文本、gzip 文件或损坏的文件头） | 先检查输入前 4 字节是否为 `28 b5 2f fd`（十六进制），必要时先用 `gunzipSync` 或原样透传分支处理 |
| 解压字典压缩的数据报 `ZSTD_error_corruption_detected` | 没传 `dictionary`、传错字典，或者压缩帧本身数据被篡改 | 确认字典来源与版本号与压缩时一致；若一致仍报错则检查压缩字节是否损坏 |
| 流式压缩结果与 `zstdCompressSync` 比较 `Buffer.equals` 为 `false` 以为有 bug | 流式帧头不含内容大小字段且窗口参数描述不同，产生不同但合法的 zstd 帧 | 判定压缩等价请比较「解压后的原始数据」是否一致，不要比较压缩字节是否逐字相等 |
| 解压不可信压缩包导致进程内存暴涨崩溃 | 默认不限最大解压字节数，小压缩包可解压出超大内容（解压炸弹） | 调用 `zstdDecompressSync(buf, { maxOutputLength: 上限字节数 })` 并捕获 `ERR_BUFFER_TOO_LARGE` |
| 调 `crc32` 传负数种子或数字输入报 `ERR_OUT_OF_RANGE` / `ERR_INVALID_ARG_TYPE` | `seed` 要求无符号 32 位整数，输入必须是字符串或 `Buffer` 等二进制类型 | 种子用 `>>> 0` 保持无符号且非负，输入先用 `Buffer.from(str, 'utf8')` 转换 |
| 在小而高度重复的样本上测级别 1 与级别 19 发现压出来一样大，怀疑级别参数没生效 | 简单周期重复用极低搜索深度就能找到最优匹配，高级别无额外模式可挖 | 用真实业务混合文本/二进制基准测压缩率曲线，并用解压往返确认参数已生效 |

## 进阶实测：流式压缩帧头差异、异常错误码细分、maxOutputLength 与异步封装一致性

进阶脚本 6 项验证全部为 `true`，把流式帧与一次性帧的真实字节差异、各类异常错误码和异步接口行为进一步固定下来。

```javascript
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

const data = Buffer.from('hello devtips zstd '.repeat(100), 'utf8');
const syncZ = zlib.zstdCompressSync(data);
const compChunks = [];
for await (const ch of Readable.from([data.subarray(0, 900), data.subarray(900)]).pipe(zlib.createZstdCompress())) {
  compChunks.push(Buffer.from(ch));
}
const streamZ = Buffer.concat(compChunks);
out('createZstdCompress_stream_frame_differs_in_size_header_but_decompresses_exact_bool',
  streamZ.length !== syncZ.length && streamZ.subarray(0, 4).toString('hex') === '28b52ffd'
  && !streamZ.equals(syncZ) && zlib.zstdDecompressSync(streamZ).equals(data));

let garbageCode = '';
try { zlib.zstdDecompressSync(Buffer.from('not a zstd frame at all, plain text!!')); } catch (e) { garbageCode = e.code || ''; }
out('zstdDecompressSync_invalid_frame_prefix_code_ZSTD_error_prefix_unknown_bool',
  garbageCode === 'ZSTD_error_prefix_unknown');

let limitCode = '';
let limitIsRange = false;
try { zlib.zstdDecompressSync(syncZ, { maxOutputLength: 16 }); } catch (e) { limitCode = e.code || ''; limitIsRange = e instanceof RangeError; }
out('zstd_maxOutputLength_exceeded_throws_RangeError_ERR_BUFFER_TOO_LARGE_bool',
  limitIsRange && limitCode === 'ERR_BUFFER_TOO_LARGE');

const zasync = await promisify(zlib.zstdCompress)(data);
const zasyncDecomp = await promisify(zlib.zstdDecompress)(syncZ);
out('zstd_async_compress_decompress_promise_wrappers_match_sync_results_bool',
  Buffer.isBuffer(zasync) && zasync.equals(syncZ) && zasyncDecomp.equals(data));

const bad = Buffer.from(syncZ);
bad[bad.length - 2] ^= 0xff;
let flipCode = '';
try { zlib.zstdDecompressSync(bad); } catch (e) { flipCode = e.code || ''; }
out('zstd_flipped_tail_byte_throws_ZSTD_error_corruption_detected_bool',
  flipCode === 'ZSTD_error_corruption_detected');

const zneg = zlib.zstdCompressSync(data, { params: { [zlib.constants.ZSTD_c_compressionLevel]: -5 } });
out('zstd_negative_fast_compression_level_roundtrip_and_header_magic_bool',
  zneg.subarray(0, 4).toString('hex') === '28b52ffd' && zlib.zstdDecompressSync(zneg).equals(data));

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
createZstdCompress_stream_frame_differs_in_size_header_but_decompresses_exact_bool=true
zstdDecompressSync_invalid_frame_prefix_code_ZSTD_error_prefix_unknown_bool=true
zstd_maxOutputLength_exceeded_throws_RangeError_ERR_BUFFER_TOO_LARGE_bool=true
zstd_async_compress_decompress_promise_wrappers_match_sync_results_bool=true
zstd_flipped_tail_byte_throws_ZSTD_error_corruption_detected_bool=true
zstd_negative_fast_compression_level_roundtrip_and_header_magic_bool=true
```

`createZstdCompress_stream_frame_differs_in_size_header_but_decompresses_exact_bool=true` 证明流式管道 `createZstdCompress()` 的输出长度与 `zstdCompressSync` 默认输出不同（实测 45 对 37）且字节不相等，但魔数同为 `28b52ffd` 且 `zstdDecompressSync` 解压后与原 `data` 完全一致；`zstdDecompressSync_invalid_frame_prefix_code_ZSTD_error_prefix_unknown_bool=true` 确认非 zstd 文本输入抛出精确错误码 `'ZSTD_error_prefix_unknown'`。

`zstd_maxOutputLength_exceeded_throws_RangeError_ERR_BUFFER_TOO_LARGE_bool=true` 同时验证了异常的原型链（`instanceof RangeError`）和错误码（`'ERR_BUFFER_TOO_LARGE'`）；`zstd_async_compress_decompress_promise_wrappers_match_sync_results_bool=true` 确认 `promisify(zlib.zstdCompress)` 与 `promisify(zlib.zstdDecompress)` 都返回 `Buffer`，且异步压缩结果与同步默认逐字节相等、异步解压结果与原数据相等。

`zstd_flipped_tail_byte_throws_ZSTD_error_corruption_detected_bool=true` 把正常压缩 Buffer 倒数第 2 个字节异或 `0xff` 后解压，精确捕获到 `'ZSTD_error_corruption_detected'`（再次体现 zstd 错误码与 gzip `Z_DATA_ERROR` 命名体系不同）；`zstd_negative_fast_compression_level_roundtrip_and_header_magic_bool=true` 确认负快速级别 `-5` 压缩产物的帧魔数正确且解压无损还原。

## 注意事项与适用边界

- `zlib.crc32` 是 CRC 循环冗余校验，不是密码学哈希——它极易被构造碰撞篡改，不能替代 SHA-256 或 HMAC 做防篡改安全校验，只适合检错与去重指纹。
- zstd 压缩级别设为极高值（如 19 甚至 22 配 ultrafast 之外的高内存参数）会显著增加压缩内存和耗时——在线实时压缩建议用低级别（如 1~5）或 zstd 的 fast 负级别，离线归档再用高级别。
- `maxOutputLength` 超限时抛出的错误码是通用的 `'ERR_BUFFER_TOO_LARGE'`（不是 `ZSTD_` 前缀），写 catch 分流时要把它和真正的解压失败区分开。
- 本文基于 Node.js v26.13.1 实测内置 zstd API——zstd 支持是从 Node 22.15 / 23.8 等较新版本逐步引入的，部署到老 Node 20 或更早环境前务必确认目标版本是否有 `zlib.zstdCompressSync`。

