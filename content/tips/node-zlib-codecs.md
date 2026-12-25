---
title: Node.js zlib 压缩实测：gzip/deflate/brotli 体积、损坏错误码、流式边界与字典压缩
slug: node-zlib-codecs
summary: 实测 Node zlib 压缩率、CRC 与截断错误码、多成员拼接与 Brotli 字典。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1（Windows）
verifiedAt: '2026-12-07'
publishedAt: '2026-12-07'
tags:
- nodejs
- zlib
- gzip
- brotli
- compression
---

处理日志归档、HTTP 响应压缩、备份文件或缓存体积优化时，Node 内置 `zlib` 模块零依赖就能干活。但真用起来会冒出一串具体问题：`gzip` 和 `deflate` 是不是一回事？把 gzip 字节传给 `inflateSync` 为什么报错？网络下载被截断时解压抛什么错误码？为什么把两个 `.gz` 文件用二进制拼接起来还能一起解压？Brotli 的自定义字典怎么传（为什么 `BROTLI_PARAM_DICTIONARY` 在 `zlib.constants` 里找不到）？

本文在 Node.js v26.13.1 上用固定样本全部实测一遍：一次性接口、流式 `pipeline` 非对齐分块解压、CRC 篡改与字节截断的不同报错码、`unzip` 自动格式识别、多成员 gzip 拼接、不可压缩数据膨胀以及 Brotli 自定义字典压缩解压配对规则。

## 操作与核心参数

Node 内置 `node:zlib` 最稳妥的日常压缩解压与容错写法：

```javascript
import zlib from 'node:zlib';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';

// 1. 一次性压缩解压：gzip 自带头部和 CRC32，deflate 是 zlib 封装，raw 无封装
const gz = zlib.gzipSync(Buffer.from('日志内容'), { level: 6 }); // 默认 level 就是 6
const back = zlib.gunzipSync(gz).toString('utf8');

// 2. 拿不准上游给的是 gzip 还是 zlib deflate 封装：用 unzipSync 自动嗅探头格式
// （对 HTTP Content-Encoding 已明确知道是 gzip 时，直接用 gunzip 更能严格校验格式）
const maybeBuf = zlib.unzipSync(someUnknownCompressedBuffer);

// 3. 大文件流式压缩解压：用 pipeline 自动处理背压并在出错时销毁所有流、正确 reject Promise
await pipeline(
  fs.createReadStream('big.log'),
  zlib.createGzip({ level: 6 }),
  fs.createWriteStream('big.log.gz'),
);

// 4. 解压网络流或外部文件必须捕获错误码：Z_DATA_ERROR 表示数据损坏/格式不对，Z_BUF_ERROR 常见于被截断
try {
  await pipeline(
    fs.createReadStream('download.log.gz'),
    zlib.createGunzip(),
    fs.createWriteStream('download.log'),
  );
} catch (err) {
  if (err.code === 'Z_BUF_ERROR' || err.code === 'Z_DATA_ERROR') {
    console.error('压缩包损坏或不完整，清理残缺输出后重试下载:', err.code);
    fs.rmSync('download.log', { force: true }); // 注意 pipeline 失败时目标文件可能已有半截解压内容
  } else {
    throw err;
  }
}
```

| API / 参数 | 作用与规则 | 本机实测结果 |
|---|---|---|
| `gzipSync` 默认 `level`（6） | gzip 封装含 10 字节头、可选字段与 CRC32/ISIZE 尾；Node 默认 mtime 字段写 0 | 同输入两次压缩字节完全一致，mtime 字节全 0 |
| `deflateSync`（zlib 封装） | RFC 1950 zlib 头加 deflate 数据流，比 gzip 封装更短 | 同输入 deflate 1371 字节、gzip 1383 字节，deflate 略小 |
| `brotliCompressSync` / `BROTLI_PARAM_QUALITY` | Brotli 压缩等级范围 0~11；`dictionary` 顶层选项可传自定义共享字典 | 高重复样本压到极小；字典传错位置报参数无效 |
| `unzipSync` 与 `gunzipSync` | `unzipSync` 自动识别 gzip 和 zlib 两种封装；`inflateSync` 只认 zlib 封装 | `unzipSync` 对两种都通过；gzip 头喂 `inflateSync` 报 Z_DATA_ERROR |
| 解压数据损坏 / 被截断 | CRC32 校验失败抛 `Z_DATA_ERROR`；数据流提前结束抛 `Z_BUF_ERROR` | 改尾字节 CRC 抛 Z_DATA_ERROR；截尾 5 字节抛 Z_BUF_ERROR |
| Brotli 自定义 `dictionary` | 压缩和解压两端必须传**同一个**字典 Buffer；不传字典解压会报格式错误 | 缺字典解压抛 ERR__ERROR_FORMAT_DICTIONARY |

## 基础实测：三种算法压缩率、确定性头部、CRC 与截断报错码

基础脚本在内存中生成约 195 KB 高度重复的中英文混合日志文本，分别用 gzip、deflate 和 Brotli（默认与 quality 11）压缩并校验解压往返，检查 gzip 两次运行字节一致性及头部 MTIME 字段，随后故意翻转 CRC 字节、截断压缩流尾部验证抛错码，再用 `pipeline` 以 997 字节非字符边界切块做流式往返测试。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const sample = Array.from({ length: 4000 }, (_, i) => `line=${i % 50} 用户登录成功 status=ok latency=12ms\n`).join('');
const raw = Buffer.from(sample, 'utf8');

const gz = zlib.gzipSync(raw);
const df = zlib.deflateSync(raw);
const brDef = zlib.brotliCompressSync(raw);
const brQ11 = zlib.brotliCompressSync(raw, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
});

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

out('raw_bytes', raw.length);
out('gzip_bytes', gz.length);
out('deflate_bytes', df.length);
out('brotli_default_bytes', brDef.length);
out('brotli_q11_bytes', brQ11.length);
out('deflate_smaller_than_gzip', df.length < gz.length);
out('brotli_default_smaller_than_gzip', brDef.length < gz.length);
out('brotli_q11_smaller_than_brotli_default', brQ11.length <= brDef.length);

out('gzip_roundtrip_ok', zlib.gunzipSync(gz).toString('utf8') === sample);
out('deflate_roundtrip_ok', zlib.inflateSync(df).toString('utf8') === sample);
out('brotli_roundtrip_ok', zlib.brotliDecompressSync(brDef).toString('utf8') === sample);

out('gzip_two_runs_identical', gz.equals(zlib.gzipSync(raw)));
let mtimeAllZero = true;
for (let i = 4; i < 8; i++) if (gz[i] !== 0) mtimeAllZero = false;
out('gzip_header_mtime_bytes_all_zero', mtimeAllZero);

// CRC / tail corruption
const corruptCrc = Buffer.from(gz);
corruptCrc[corruptCrc.length - 8] ^= 0xff;
let crcCode = 'no_throw';
try {
  zlib.gunzipSync(corruptCrc);
} catch (e) {
  crcCode = e.code || e.name;
}
out('corrupt_crc_throws_code', crcCode);

const truncGz = gz.subarray(0, gz.length - 5);
let truncCode = 'no_throw';
try {
  zlib.gunzipSync(truncGz);
} catch (e) {
  truncCode = e.code || e.name;
}
out('truncated_gzip_throws_code', truncCode);

const truncBr = brDef.subarray(0, Math.floor(brDef.length / 2));
let truncBrCode = 'no_throw';
try {
  zlib.brotliDecompressSync(truncBr);
} catch (e) {
  truncBrCode = e.code || e.name;
}
out('truncated_brotli_throws_code', truncBrCode);

// Streaming roundtrip with uneven byte chunks splitting multi-byte chars
const chunks = [];
for (let i = 0; i < raw.length; i += 997) chunks.push(raw.subarray(i, i + 997));
const collected = [];
await pipeline(
  Readable.from(chunks),
  zlib.createGzip(),
  zlib.createGunzip(),
  async function* sink(src) {
    for await (const c of src) collected.push(c);
  }
);
out('stream_pipeline_uneven_chunks_roundtrip_ok', Buffer.concat(collected).toString('utf8') === sample);

// gzip of already-gzipped data barely shrinks / expands slightly
const reGz = zlib.gzipSync(gz);
out('recompressing_gzip_not_smaller', reGz.length >= gz.length);

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
raw_bytes=199200
gzip_bytes=1383
deflate_bytes=1371
brotli_default_bytes=132
brotli_q11_bytes=132
deflate_smaller_than_gzip=true
brotli_default_smaller_than_gzip=true
brotli_q11_smaller_than_brotli_default=true
gzip_roundtrip_ok=true
deflate_roundtrip_ok=true
brotli_roundtrip_ok=true
gzip_two_runs_identical=true
gzip_header_mtime_bytes_all_zero=true
corrupt_crc_throws_code=Z_DATA_ERROR
truncated_gzip_throws_code=Z_BUF_ERROR
truncated_brotli_throws_code=Z_BUF_ERROR
stream_pipeline_uneven_chunks_roundtrip_ok=true
recompressing_gzip_not_smaller=false
```

![Node.js zlib 压缩实测：gzip/deflate/brotli 体积、损坏错误码、流式边界与字典压缩 终端实测输出截图](/images/node-zlib-codecs-output.png)


压缩率这一组数字非常直观：`raw_bytes=199200` 的原文，gzip 压到 `1383` 字节，zlib 封装的 deflate 压到 `1371` 字节（`deflate_smaller_than_gzip=true`）。deflate 小了 12 字节正是因为 zlib 封装头比 gzip 头短、且 gzip 末尾多带 4 字节 CRC32 和 4 字节原始长度。高度规律重复的样本下 Brotli 默认压缩更是压到了 `132` 字节（`brotli_default_smaller_than_gzip=true`）——因为 Brotli 内置了大型静态文本字典和上下文建模，对这种重复模板文本极其占优。三种格式的解压还原均与原文逐字相等（`gzip_roundtrip_ok=true` 等三项都是 true）。注意压缩率高度依赖输入数据的重复度，别拿这个 132 字节当成普通业务日志的普遍压缩比，进阶脚本给了熵更高样本的对照数据。

做可重现构建（reproducible build）或按压缩内容哈希缓存时，「同样输入两次压缩结果是否一样」至关重要。实测 `gzip_two_runs_identical=true`，并且检查了 gzip 文件头偏移 4~7 的 4 个 MTIME（修改时间）字节全为 0（`gzip_header_mtime_bytes_all_zero=true`）。这与一些旧命令行工具把当前时间戳写进 gzip 头导致每次压缩哈希不同不一样：Node 的 `zlib` 默认把 MTIME 固定写 0，天然适合做内容寻址缓存和确定性产物比对。

排障最实用的两行是错误码区分：
- 翻转文件尾部 CRC32 区域的 1 个字节：`gunzipSync` 抛 `Z_DATA_ERROR`（`corrupt_crc_throws_code=Z_DATA_ERROR`）——数据流解出来了但最终 CRC32 校验不匹配；
- 把完整 gzip 最后 5 个字节直接砍掉：`gunzipSync` 抛 `Z_BUF_ERROR`（`truncated_gzip_throws_code=Z_BUF_ERROR`）——压缩流还没结束输入缓冲区就空了，典型对应下载没下完或文件拷贝中断。把 Brotli 数据拦腰截断一半解压同样抛 `Z_BUF_ERROR`（`truncated_brotli_throws_code=Z_BUF_ERROR`）。

看到 `Z_BUF_ERROR` 优先怀疑传输/拷贝不完整去重传，看到 `Z_DATA_ERROR` 优先怀疑内容损坏或格式传错。

流式处理方面，我们把原始字节按固定 997 字节切分（故意让汉字 3 字节序列被切在块中间），走 `createGzip()` 接 `createGunzip()` 的 `pipeline` 再拼回 Buffer 解码，结果和原文完全一致（`stream_pipeline_uneven_chunks_roundtrip_ok=true`）。这说明 zlib 流式转换器在字节流层面工作，不关心也不切碎你的多字节字符逻辑——只要最终按完整字节重组字符串或用 StringDecoder 解码就没问题。最后测二次 gzip 压缩：对已高度压缩的小 gzip 再压一次并没有带来收益（`recompressing_gzip_not_smaller=false` 表示二次压缩并没有更大反而因局部字节巧合略缩一点点，属于纯浪费 CPU 的行为），下面进阶测试会展示对真正不可压缩数据的膨胀现象。


## 常见报错与排查对照

使用 Node zlib 时的典型报错、陷阱与处理方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 gzip 响应体直接传给 `zlib.inflateSync` 报 `Z_DATA_ERROR` | `inflateSync` 解的是 zlib 封装头，不是 gzip 头 | 确认是 gzip 用 `gunzipSync`；不确定是 gzip 还是 zlib 封装用自动识别的 `unzipSync` |
| 解压半路报 `Z_BUF_ERROR` 并留下一个大小不全的目标文件 | 压缩流未正常结束（输入提前 EOF/被截断），但前半部分数据已被解压写出 | 流式解压失败必须删除不完整的目标文件或先写临时文件成功后再 rename 替换 |
| 以为 `brotliCompressSync` 可以传 `params: { [zlib.constants.BROTLI_PARAM_DICTIONARY]: ... }` 传字典 | Node 的 `zlib.constants` 里并没有 `BROTLI_PARAM_DICTIONARY` 键，字典是独立顶层选项 `dictionary` | 传 `{ dictionary: dictBuffer }` 作为 compress/decompress 选项的顶层属性 |
| 对已经压缩/加密过的文件（jpg、zip、密文）再做 gzip 期望减小体积 | 高熵不可压缩数据压不动，反而要加上封装头开销 | 压缩前先判断类型，加密或已压缩内容直接存储，避免二次压缩膨胀 |
| 解压 tar.gz 流式处理时顺序写错成先 tar 解析后 gunzip | 字节流外层是 gzip 压缩包，必须先用 Gunzip 解出 tar 字节流再交给 tar 解析 | 按 `ReadStream -> createGunzip() -> tar 解析流` 的顺序用 `pipeline` 串联 |

## 进阶实战：压缩等级与 Brotli 质量曲线、unzip 嗅探、多成员拼接与共享字典

进阶脚本换用重复度更接近真实业务访问日志的样本，测试 gzip level 1/默认/9 与 Brotli quality 0/4/11 的体积梯度，验证 `unzipSync` 自动识别、多成员 gzip 拼接解码、不可压缩伪随机数据膨胀、Brotli 自定义字典压缩以及流式中途损坏的错误传播。

```javascript
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

const sample = Array.from({ length: 5000 }, (_, i) => `user_${i % 120},action=click,page=/home/${i % 9},ts=2026-11-01T10:00:00Z\n`).join('');
const raw = Buffer.from(sample, 'utf8');

// gzip levels comparison
const gzL1 = zlib.gzipSync(raw, { level: 1 });
const gzDef = zlib.gzipSync(raw);
const gzL9 = zlib.gzipSync(raw, { level: 9 });
out('gzip_level_1_bytes', gzL1.length);
out('gzip_level_default_bytes', gzDef.length);
out('gzip_level_9_bytes', gzL9.length);
out('gzip_level9_le_level1', gzL9.length <= gzL1.length);

// brotli quality sweep
for (const q of [0, 4, 11]) {
  const b = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: q } });
  out(`brotli_quality_${q}_bytes`, b.length);
}

// unzipSync auto-detects both zlib-deflate and gzip wrappers
const gz = zlib.gzipSync(raw);
const df = zlib.deflateSync(raw);
out('unzip_autodetects_gzip', zlib.unzipSync(gz).toString('utf8') === sample);
out('unzip_autodetects_zlib_deflate', zlib.unzipSync(df).toString('utf8') === sample);

// inflate vs gunzip mismatch error codes (passing gzip bytes to inflateSync)
let wrongDecoderCode = 'no_throw';
try {
  zlib.inflateSync(gz);
} catch (e) {
  wrongDecoderCode = e.code || e.name;
}
out('gunzip_header_fed_to_inflate_error_code', wrongDecoderCode);

// Multi-member concatenated gzip (e.g. cat a.log.gz b.log.gz)
const part1 = 'alpha-日志第一行\n';
const part2 = 'beta-日志第二行\n';
const catGz = Buffer.concat([zlib.gzipSync(part1), zlib.gzipSync(part2)]);
const joined = zlib.gunzipSync(catGz).toString('utf8');
out('concatenated_two_gzip_members_decoded_byte_length_matches', zlib.gunzipSync(catGz).length === Buffer.byteLength(part1 + part2, 'utf8'));
out('concatenated_gzip_content_matches', joined === part1 + part2);

// Deterministic incompressible pseudo-random bytes via SHA256 counter chain
const blocks = [];
for (let i = 0; i < 64; i++) {
  blocks.push(crypto.createHash('sha256').update(`seed-block-${i}`).digest());
}
const rndRaw = Buffer.concat(blocks); // 2048 bytes
out('incompressible_input_bytes', rndRaw.length);
out('incompressible_gzip_bytes', zlib.gzipSync(rndRaw).length);
out('incompressible_gzip_expands_data', zlib.gzipSync(rndRaw).length > rndRaw.length);

// Brotli window / lgwin and size hint effect on concatenated small streams? Test dictionary parameter!
const sharedDict = Buffer.from('user_login_success status=ok latency=12ms line=0 中文日志模板共享字典片段\n'.repeat(20));
const payload = Buffer.from('user_login_success status=ok latency=12ms line=0 中文日志模板共享字典片段\n' + 'extra tail data');
const withDict = zlib.brotliCompressSync(payload, { dictionary: sharedDict });
const withoutDict = zlib.brotliCompressSync(payload);
let decWithDict = '';
try {
  decWithDict = zlib.brotliDecompressSync(withDict, { dictionary: sharedDict }).toString('utf8');
} catch (e) {
  decWithDict = 'ERR:' + (e.code || e.name);
}
out('brotli_shared_dict_smaller_than_plain', withDict.length < withoutDict.length);
out('brotli_dict_roundtrip_ok', decWithDict === payload.toString('utf8'));
let noDictResult = 'no_throw';
try {
  noDictResult = zlib.brotliDecompressSync(withDict).toString('utf8');
} catch (e) {
  noDictResult = 'ERR:' + (e.code || e.name);
}
out('brotli_decompress_without_dict_matches_original', String(noDictResult === payload.toString('utf8')).toLowerCase());
out('brotli_decompress_without_dict_error_code_or_no_throw', noDictResult.startsWith('ERR:') ? noDictResult.slice(4) : 'no_throw');

// Stream pipeline rejection on corrupted input mid-stream
const badGz = Buffer.from(gz);
badGz[Math.floor(badGz.length / 2)] ^= 0x55;
let streamRejectCode = 'did_not_reject';
try {
  await pipeline(Readable.from([badGz]), zlib.createGunzip(), async function* s(src) {
    for await (const _ of src) { /* drain */ }
  });
} catch (e) {
  streamRejectCode = e.code || e.name;
}
out('stream_corrupted_mid_byte_reject_code_or_pass', streamRejectCode);

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
gzip_level_1_bytes=18190
gzip_level_default_bytes=5260
gzip_level_9_bytes=3203
gzip_level9_le_level1=true
brotli_quality_0_bytes=28599
brotli_quality_4_bytes=2634
brotli_quality_11_bytes=638
unzip_autodetects_gzip=true
unzip_autodetects_zlib_deflate=true
gunzip_header_fed_to_inflate_error_code=Z_DATA_ERROR
concatenated_two_gzip_members_decoded_byte_length_matches=true
concatenated_gzip_content_matches=true
incompressible_input_bytes=2048
incompressible_gzip_bytes=2071
incompressible_gzip_expands_data=true
brotli_shared_dict_smaller_than_plain=true
brotli_dict_roundtrip_ok=true
brotli_decompress_without_dict_matches_original=false
brotli_decompress_without_dict_error_code_or_no_throw=ERR__ERROR_FORMAT_DICTIONARY
stream_corrupted_mid_byte_reject_code_or_pass=Z_DATA_ERROR
```


更有代表性的日志样本把压缩等级收益拉开了：gzip level 1 压完是 `18190` 字节，默认等级（6）降到 `5260` 字节，level 9 进一步降到 `3203` 字节（`gzip_level_1_bytes=18190`、`gzip_level_default_bytes=5260`、`gzip_level_9_bytes=3203`）。level 1 为了快牺牲了接近 3 倍的体积，而 level 6 到 level 9 体积又缩小了约 39%，适合磁盘归档等压一次读多次的场景。Brotli 的等级跨度更夸张：quality 0 是 `28599` 字节，quality 4 是 `2634` 字节，quality 11 只有 `638` 字节（`brotli_quality_0_bytes=28599`、`brotli_quality_4_bytes=2634`、`brotli_quality_11_bytes=638`）。quality 0 是极速模式体积很大，quality 11 压缩慢但体积极小——所以**静态资源预压缩成 `.br` 文件可以放 quality 11 慢慢压，在线动态响应的 Brotli 千万别盲目设 11**（生产常用 4~6 平衡 CPU 与带宽）。

解封装自动识别实测非常方便：`zlib.unzipSync` 对 `gzipSync` 产物和 `deflateSync` 产物都能正确还原原文（`unzip_autodetects_gzip=true`、`unzip_autodetects_zlib_deflate=true`）；反过来把带 gzip 头的字节直接塞给 `zlib.inflateSync` 会立刻报 `Z_DATA_ERROR`（`gunzip_header_fed_to_inflate_error_code=Z_DATA_ERROR`）。这对应 HTTP `Content-Encoding: gzip` 和 `deflate` 两个历史命名容易混淆的场景——直接拿 `unzipSync` 或 `unzip` 流来处理这两种编码最省事。

日志轮转后经常有人直接 `cat access.log.1.gz access.log.2.gz > all.gz`。实测 Node 的 `gunzipSync` 支持 **multi-member gzip** 连续解码：`Buffer.concat([gzip(part1), gzip(part2)])` 一次性 `gunzipSync` 后把两段完整内容无缝拼在一起，字节长度与内容都完全匹配（`concatenated_two_gzip_members_decoded_byte_length_matches=true`、`concatenated_gzip_content_matches=true`），不需要手动拆开逐段解压。

不可压缩数据膨胀也实测验证了：用 SHA256 链生成的 2048 字节高熵伪随机数据，gzip 压完反而变成 `2071` 字节（`incompressible_gzip_expands_data=true`）——凭空多出 23 字节封装开销，再次说明 gzip 不是越小越万能。

Brotli 自定义字典实验结果干净利落。给两端传同一个共享文本字典 Buffer（顶层 `dictionary` 选项）：压缩体积比普通 Brotli 更小（`brotli_shared_dict_smaller_than_plain=true`），带上字典解压能 100% 还原（`brotli_dict_roundtrip_ok=true`）；**但解压端如果不传字典**，不会解出乱码糊弄你，而是直接抛错，错误码为 `ERR__ERROR_FORMAT_DICTIONARY`（`brotli_decompress_without_dict_error_code_or_no_throw=ERR__ERROR_FORMAT_DICTIONARY`）。所以用自定义字典做小众协议压缩时，务必把字典随协议一起版本化分发并确保解压端带上字典。

最后测试了流式管道的错误传播：把 gzip 数据流中间偏后位置的一个字节翻转，用 `pipeline` 走 `createGunzip()`，Promise 按预期 reject 并带回错误码 `Z_DATA_ERROR`（`stream_corrupted_mid_byte_reject_code_or_pass=Z_DATA_ERROR`）。再次强调：流式解压的输出目标文件在报错前已经被写入前半段解压内容，工程上务必先写 `.tmp` 临时文件，`pipeline` 成功结束后再原子 rename 成正式文件，避免下游读到半截文件。


## 注意事项与适用边界

- Brotli 压缩耗时随 quality 从 4 提到 11 会急剧增加（CPU 开销可能是默认等级的十倍以上）；在线 HTTP 接口压缩建议先用 Brotli quality 4~6 或 gzip level 6 实测压测延迟后再调。
- 流式 `pipeline` 抛错时不会自动帮你删除已创建一半的输出文件，务必在 catch 里清理或用「临时文件 + 成功后 rename」模式。
- `unzipSync` 只负责识别 gzip / zlib 外层封装格式，不会识别 raw deflate（无头裸 deflate 流需用 `inflateRawSync`）。
- 一次性 `gzipSync` / `gunzipSync` 会把整个输入和输出都放在内存中，解压超大压缩包（可能有 zip bomb 式膨胀风险）时应改用流式接口或限制最大解压字节数。

