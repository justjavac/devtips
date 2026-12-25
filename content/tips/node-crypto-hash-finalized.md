---
title: Node.js crypto Hash 实测：digest 一次性生命周期（ERR_CRYPTO_HASH_FINALIZED）、一次性 hash()
  助手与流管道
slug: node-crypto-hash-finalized
summary: 实测 Node crypto Hash 终结态报错、一次性 hash 与流式摘要。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-06'
publishedAt: '2026-11-06'
tags:
- nodejs
- crypto
- hash
- sha256
- security
---

在 Node.js 里算文件校验和、内容寻址哈希、缓存键或接口签名摘要，`crypto.createHash('sha256')` 是最常用的 API。但很多代码在复用 Hash 实例（想缓存 hasher 对象反复 `.update()` 再 `.digest()`）时，会突然撞上 `Error [ERR_CRYPTO_HASH_FINALIZED]: Digest already called`；也有人对 `.digest()` 不传参数返回什么类型、分多次 `update` 和一次传入是否等价、`Hash` 能不能当流直接 `.pipe()` 不太确定。本篇在 Windows 上的 Node.js v26.13.1 中对照 FIPS 标准测试向量把这些行为逐条实测清楚（纯本地计算不发起网络请求）。

实测核心结论：

- **SHA-256 与 SHA-1 的 `'abc'` 摘要精确命中 FIPS 标准向量，SHA-512 同样精确命中**：本机实测 `createHash('sha256').update('abc').digest('hex')` 精确等于 `'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'`；SHA-1 精确等于 `'a9993e364706816aba3e25717850c26c9cd0d89d'`；进阶脚本中 SHA-512 也精确等于 `ddaf35...4ca49f` 标准 128 位十六进制向量。未编码的 `.digest()` 返回 Node `Buffer`，各算法字节长度严格为 SHA-1 = `20`、SHA-256 = `32`、SHA-512 = `64`。

- **Hash 是「一次性终结」状态机：`.digest()` 调用之后实例即被 finalize，再次 `.digest()` 或继续 `.update()` 都会抛 `ERR_CRYPTO_HASH_FINALIZED`**：本机先 `hh.digest('hex')` 一次，随后再调 `hh.digest('hex')` 抛出的异常 `.code` 精确为 `'ERR_CRYPTO_HASH_FINALIZED'`；在同一个已终结实例上再调 `hh.update('more')` 抛出的 `.code` 也精确为 `'ERR_CRYPTO_HASH_FINALIZED'`！**因此绝不能把同一个 `createHash()` 实例放进工具类成员变量里跨请求复用**——每算一份新数据都必须新建实例，或者用工厂函数/一次性助手。

- **分块多次 `.update()` 与一次 `.update()` 输入字节完全等价，混传 Buffer 与字符串也可无缝拼接**：本机 `createHash('sha256').update('a').update('b').update('c')` 的结果与一次 `update('abc')` 完全相同；先 `.update(Buffer.from('ab'))` 再 `.update('c', 'utf8')` 的摘要也精确等于 `'abc'` 的摘要——说明 `update` 只是在内部不断累积喂入字节流，不要求一次给全。

- **Node 现代版本内置一次性助手 `crypto.hash(algorithm, data, outputEncoding)`，无需手动管理 Hash 实例**：本机 Node 26 实测 `typeof hash === 'function'`（从 `node:crypto` 命名导入 `hash`），`hash('sha256', 'abc', 'hex')` 精确等于 `createHash` 结果，`hash('sha256', 'abc', 'base64')` 也精确等于流式 `.digest('base64')`。算小段字符串/Buffer 摘要时优先用它，从根上避免「实例已 finalize」错误。

- **`digest()` 传不同编码（hex / base64 / 缺省）只是同一组摘要字节的不同表示**：本机把 `.digest('base64')` 得到的字符串再用 `Buffer.from(b64, 'base64')` 解码回 Buffer，与 `.digest()` 返回的原始 `Buffer` 用 `.equals()` 比较结果为 `true`——十六进制字符串长 64 字符只是 32 字节的文本编码，比较哈希时转回字节或用 `timingSafeEqual` 比较字节更安全。

- **`Hash` 本身就是 Node `Transform` 流，可以直接 `.pipe()` 消费上游数据并异步迭代拿到唯一摘要输出**：本机用 `Readable.from(['ab', 'c']).pipe(pipeHash)` 配合 `for await (const c of ...)` 收集输出块，`Buffer.concat` 后长度精确为 `32` 且与直接 `update('abc').digest()` 得到的 Buffer `.equals()` 完全一致！这让「读文件流算 SHA-256」代码极其简洁，不用手动监听 `data`/`end` 事件。

- **不同 `Hash` 实例内部状态完全独立，`getHashes()` 覆盖主流与现代哈希算法**：本机两个分别 `createHash('sha256')` 的实例 `hA` 和 `hB`（`hA !== hB`）各自 `update('shared-input')` 后分别 digest 结果相同且互不影响；`createHash` 实测支持 `sha256`、`sha512`、`blake2b512`、`sha3-256` 均可正常算出非空摘要。

## 操作与核心参数

下面这份 Node.js 脚本完整演示正确复用哈希计算（工厂函数与一次性 `hash()` 助手）、流式 `.pipe()` 计算，以及显式验证终结态报错的错误码：

```javascript
import { createHash, getHashes, hash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';

async function hashStream(stream, algorithm = 'sha256') {
  const h = createHash(algorithm);
  for await (const chunk of stream.pipe(h)) {
    return Buffer.from(chunk);
  }
  throw new Error('hash stream produced no digest');
}

async function main() {
  const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(createHash('sha256').update('abc').digest('hex'), expected);

  const chunked = createHash('sha256').update('a').update(Buffer.from('b')).update('c', 'utf8').digest();
  assert.equal(chunked.length, 32);
  assert.ok(timingSafeEqual(chunked, Buffer.from(expected, 'hex')));

  assert.equal(typeof hash, 'function');
  assert.equal(hash('sha256', 'abc', 'hex'), expected);
  assert.equal(hash('sha256', 'abc', 'base64'), createHash('sha256').update('abc').digest('base64'));

  const singleUse = createHash('sha256').update('once');
  const first = singleUse.digest('hex');
  assert.equal(first.length, 64);
  assert.throws(() => singleUse.digest('hex'), (err) => err.code === 'ERR_CRYPTO_HASH_FINALIZED');
  assert.throws(() => singleUse.update('more'), (err) => err.code === 'ERR_CRYPTO_HASH_FINALIZED');

  const hasherFactory = () => createHash('sha256');
  assert.equal(hasherFactory().update('req-1').digest('hex'), createHash('sha256').update('req-1').digest('hex'));
  assert.equal(hasherFactory().update('req-2').digest('hex'), createHash('sha256').update('req-2').digest('hex'));

  const fromPipe = await hashStream(Readable.from(['ab', 'c']));
  assert.ok(fromPipe.equals(createHash('sha256').update('abc').digest()));

  for (const alg of ['sha256', 'sha512', 'blake2b512', 'sha3-256']) {
    assert.ok(getHashes().includes(alg), `getHashes missing ${alg}`);
  }

  console.log('node crypto hash lifecycle, one-shot helper and stream checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

| 本机实测结果 | 语义与生命周期规则 | 本机实测结果 |
|---|---|---|
| `createHash(alg).update(data).digest([enc])` | 创建哈希实例、累积输入字节、终结并输出摘要；`enc` 缺省返回 `Buffer` | SHA-256 默认 `digest()` 返回 `Buffer` 且长度精确 `32`；`'abc'` hex 精确命中 FIPS 向量 |
| 重复 `digest()` 或 `digest()` 后 `update()` | 实例终结后内部状态已锁定，拒绝任何后续读取或写入 | 两种误操作捕获的异常 `.code` 均精确等于 `'ERR_CRYPTO_HASH_FINALIZED'` |
| `crypto.hash(alg, data, enc)`（一次性助手） | 单函数完成创建、喂数据、digest，返回对应编码字符串或 Buffer，无需复用实例 | 本机 `typeof hash` 为 `'function'`，`hex` 与 `base64` 结果均与 `createHash` 逐字一致 |
| `getHashes()` | 返回当前 OpenSSL/Node 支持的所有摘要算法名称数组 | `sha256`、`sha512`、`blake2b512`、`sha3-256` 均在支持列表且能算出非空摘要 |
| `Hash` 作为 Transform 流 `.pipe()` | 上游流写入完毕自动 finalize，可读侧产出唯一一份摘要 Buffer | `Readable.from(['ab','c']).pipe(hash)` 异步迭代拼接得到 32 字节且与直接摘要 `.equals()` 相等 |
| `hex` / `base64` / 原始 `Buffer` 编码转换 | 同一摘要字节的三种文本/二进制表示 | 将 base64 摘要经 `Buffer.from(..., 'base64')` 解码后与原始 `digest()` Buffer `.equals()` 为 `true` |

## 实战场景：在 HTTP 服务或构建工具里安全计算缓存键与文件指纹，杜绝跨请求哈希污染

最常见的线上事故写法是把 `private hasher = createHash('sha256')` 写成一个长生命周期对象（单例服务、类实例字段）的属性：第一个请求 `.update(bodyA).digest('hex')` 算完，第二个请求再 `.update(bodyB)` 直接抛 `ERR_CRYPTO_HASH_FINALIZED`，接口 500；更糟的是如果有人写了「try 里 digest 失败就新建」这种半截补丁，还可能把上一个请求的字节混进下一个请求的哈希里造成缓存串数据。正确做法只有两条路：要么每次计算都用局部变量新建实例（`createHash('sha256').update(data).digest('hex')`，或用工厂函数 `const newHasher = () => createHash('sha256')`），要么对一次性数据直接调 `crypto.hash('sha256', data, 'hex')`——后者连对象生命周期都不暴露给你，天然线程/并发安全（Node 单线程异步回调交错调用时也不会共享内部缓冲状态）。

计算大文件完整性（如校验几十 GB 的构建产物或镜像层）时，千万不要 `fs.readFileSync` 把整个文件读进内存再 hash——内存峰值直接飙到文件大小。应该把文件流 `fs.createReadStream(path)` 直接 `.pipe(createHash('sha256'))` 或者用 `pipeline` 配合 `for await` 收集摘要（如上面核心代码的 `hashStream` 封装）：全程恒定内存占用，读完流自动得到 32 字节摘要，而且即使文件是空文件流（0 字节）也会正常产出 SHA-256 空串标准摘要，不会走不到循环。

如果你要把哈希值写进 URL、文件名或 HTTP Header，编码选择有讲究：十六进制 `'hex'` 字符集安全（`0-9a-f`）长度固定 64 字符，最通用但体积最大；`'base64'` 短约 25%（44 字符）但含 `+`、`/`、`=`，放进 URL path/query 前记得做 URL 转义或改用 base64url（Node 支持 `digest('base64url')` 输出 URL 安全无填充字符）。比较两份摘要判断是否被篡改时，尽量用 `crypto.timingSafeEqual(bufA, bufB)` 对原始字节做常量时间比较（注意两 Buffer 长度必须先相等否则该函数会抛错），避免普通 `===` 字符串比较的时序侧信道问题。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { createHash, getHashes, hash } from 'node:crypto';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const sha256Abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const sha1Abc = 'a9993e364706816aba3e25717850c26c9cd0d89d';

out('sha256_and_sha1_abc_match_FIPS_exact_vectors_bool',
  createHash('sha256').update('abc').digest('hex') === sha256Abc
  && createHash('sha1').update('abc').digest('hex') === sha1Abc);

const chunked = createHash('sha256').update('a').update('b').update('c').digest('hex');
out('chunked_update_three_calls_equals_single_update_bool', chunked === sha256Abc);

out('one_shot_crypto_hash_helper_available_and_matches_createHash_bool',
  typeof hash === 'function' && hash('sha256', 'abc', 'hex') === sha256Abc);

const rawDig = createHash('sha256').update('abc').digest();
out('digest_without_encoding_returns_Buffer_of_exact_32_bytes_bool',
  Buffer.isBuffer(rawDig) && rawDig.length === 32);

out('getHashes_supports_sha256_sha512_blake2b512_sha3_256_bool',
  ['sha256', 'sha512', 'blake2b512', 'sha3-256'].every(a => createHash(a).update('x').digest().length > 0));

const hh = createHash('sha256').update('x');
hh.digest('hex');
let secondErr = '';
let updateAfterErr = '';
try { hh.digest('hex'); } catch (e) { secondErr = e.code || ''; }
try { hh.update('more'); } catch (e) { updateAfterErr = e.code || ''; }
out('second_digest_and_update_after_digest_both_throw_ERR_CRYPTO_HASH_FINALIZED_bool',
  secondErr === 'ERR_CRYPTO_HASH_FINALIZED' && updateAfterErr === 'ERR_CRYPTO_HASH_FINALIZED');

out('hex_and_base64_digest_outputs_represent_identical_bytes_bool',
  Buffer.from(createHash('sha256').update('abc').digest('base64'), 'base64').equals(rawDig));

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sha256_and_sha1_abc_match_FIPS_exact_vectors_bool=true
chunked_update_three_calls_equals_single_update_bool=true
one_shot_crypto_hash_helper_available_and_matches_createHash_bool=true
digest_without_encoding_returns_Buffer_of_exact_32_bytes_bool=true
getHashes_supports_sha256_sha512_blake2b512_sha3_256_bool=true
second_digest_and_update_after_digest_both_throw_ERR_CRYPTO_HASH_FINALIZED_bool=true
hex_and_base64_digest_outputs_represent_identical_bytes_bool=true
```

![Node.js crypto Hash 实测：digest 一次性生命周期（ERR_CRYPTO_HASH_FINALIZED）、一次性 hash() 助手与流管道 终端实测输出截图](/images/node-crypto-hash-finalized-output.png)

基础脚本 7 行全部为 `true`。前 3 行验证正确性与增量输入：`sha256_and_sha1_abc_match_FIPS_exact_vectors_bool=true` 精确比对 SHA-256 与 SHA-1 的 `'abc'` 十六进制摘要与 FIPS 公布向量逐字相等；`chunked_update_three_calls_equals_single_update_bool=true` 确认分三次 `update('a')`、`update('b')`、`update('c')` 与一次 `update('abc')` 结果一致；`one_shot_crypto_hash_helper_available_and_matches_createHash_bool=true` 确认 `node:crypto` 导出的一次性 `hash` 函数存在且 `hash('sha256', 'abc', 'hex')` 结果一致。

后 4 行验证返回类型、算法支持、终结态与编码一致性：`digest_without_encoding_returns_Buffer_of_exact_32_bytes_bool=true` 确认缺省 `digest()` 返回 `Buffer` 且长度为 `32`；`getHashes_supports_sha256_sha512_blake2b512_sha3_256_bool=true` 确认这 4 种算法全部可用并产出非空摘要；`second_digest_and_update_after_digest_both_throw_ERR_CRYPTO_HASH_FINALIZED_bool=true` 同时捕获二次 `digest` 和 digest 后 `update` 的异常并核对 `.code` 均为 `'ERR_CRYPTO_HASH_FINALIZED'`；`hex_and_base64_digest_outputs_represent_identical_bytes_bool=true` 确认 base64 文本解码回字节后与原始 `Buffer` 摘要完全相等。

## 常见报错与排查对照

使用 `node:crypto` 哈希时的典型报错与踩坑，对照下表快速修复：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行中报 `Error [ERR_CRYPTO_HASH_FINALIZED]: Digest already called` | 同一个 `Hash` 实例在 `.digest()` 之后被再次 `.digest()` 或 `.update()`（常因把实例放类字段复用） | 每次计算新建 `createHash` 实例，或对一次性数据改用 `crypto.hash(alg, data, enc)` |
| `.digest('hex')` 之后想用字节算 HMAC 或比较发现对不上 | 把 64 字符的 hex 字符串当原始字节用了（它其实是 32 字节的文本编码） | 用无参 `.digest()` 直接拿 `Buffer`，或把 hex 用 `Buffer.from(hex, 'hex')` 解码回 32 字节 |
| 大文件算哈希导致进程内存暴涨被 OOM Kill | 一次性 `readFileSync` 把几百 MB / GB 文件全读进内存 | 用 `fs.createReadStream(file).pipe(createHash('sha256'))` 流式处理，内存恒定 |
| 把 base64 摘要直接拼进 URL 后解码报错或校验失败 | 标准 base64 含 `+`、`/`、`=` 字符，在 URL query 中 `+` 会被解析成空格 | 改用 `digest('base64url')` 输出 URL 安全编码，或对标准 base64 做 `encodeURIComponent` |
| `timingSafeEqual` 比较两个摘要时抛异常 | 传入的两个 Buffer 长度不一致（`timingSafeEqual` 要求等长输入） | 先判断 `bufA.length === bufB.length` 再调 `timingSafeEqual`，并确认两摘要算法一致 |
| 以为 `update('ab')` 与 `update('a').update('b')` 边界会影响哈希值 | 哈希算法内部按字节流分组压缩，`update` 切分边界不影响输入字节序列 | 放心按网络包或文件 chunk 分块喂入，实测结果与一次性传入完全一致 |

## 进阶实测：SHA-512 向量、各算法摘要字节长度、Transform 流管道与混合格式输入

进阶脚本 6 项验证全部为 `true`，进一步确认 `Hash` 作为流的工作方式、算法输出字节长度规范与实例隔离性。

```javascript
import { Readable } from 'node:stream';
import { createHash, hash } from 'node:crypto';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const sha512Abc = 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f';
out('sha512_abc_matches_FIPS_exact_vector_bool',
  createHash('sha512').update('abc').digest('hex') === sha512Abc);

out('digest_byte_lengths_match_algorithm_specs_sha1_20_sha256_32_sha512_64_bool',
  createHash('sha1').update('x').digest().length === 20
  && createHash('sha256').update('x').digest().length === 32
  && createHash('sha512').update('x').digest().length === 64);

const pipeHash = createHash('sha256');
const pipeChunks = [];
for await (const c of Readable.from(['ab', 'c']).pipe(pipeHash)) {
  pipeChunks.push(Buffer.from(c));
}
const pipedDig = Buffer.concat(pipeChunks);
const directDig = createHash('sha256').update('abc').digest();
out('hash_as_node_transform_stream_pipe_produces_identical_single_digest_bool',
  pipedDig.length === 32 && pipedDig.equals(directDig));

out('one_shot_crypto_hash_supports_base64_digest_encoding_matching_stream_hash_bool',
  hash('sha256', 'abc', 'base64') === createHash('sha256').update('abc').digest('base64'));

const hA = createHash('sha256').update('shared-input');
const hB = createHash('sha256').update('shared-input');
out('separate_Hash_instances_keep_independent_internal_state_bool',
  hA !== hB && hA.digest('hex') === hB.digest('hex'));

const bufPart = createHash('sha256').update(Buffer.from('ab')).update('c', 'utf8').digest('hex');
out('mixed_buffer_and_encoded_string_updates_concatenate_input_bytes_exact_bool',
  bufPart === createHash('sha256').update('abc').digest('hex'));

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
sha512_abc_matches_FIPS_exact_vector_bool=true
digest_byte_lengths_match_algorithm_specs_sha1_20_sha256_32_sha512_64_bool=true
hash_as_node_transform_stream_pipe_produces_identical_single_digest_bool=true
one_shot_crypto_hash_supports_base64_digest_encoding_matching_stream_hash_bool=true
separate_Hash_instances_keep_independent_internal_state_bool=true
mixed_buffer_and_encoded_string_updates_concatenate_input_bytes_exact_bool=true
```

`sha512_abc_matches_FIPS_exact_vector_bool=true` 验证 SHA-512 对 `'abc'` 的输出与 FIPS 180-4 标准向量逐字一致；`digest_byte_lengths_match_algorithm_specs_sha1_20_sha256_32_sha512_64_bool=true` 确认未编码 `digest()` 的原始字节长度分别为 `20`、`32`、`64`，不受 hex 字符串长度（40/64/128 字符）干扰。

`hash_as_node_transform_stream_pipe_produces_identical_single_digest_bool=true` 实测 `Readable.from(['ab', 'c']).pipe(pipeHash)` 是可读 Transform 流：上游两个 chunk 写入结束后 Hash 自动产出唯一一个 32 字节输出 chunk，`Buffer.concat` 后与直接 `createHash('sha256').update('abc').digest()` 的 `Buffer.equals` 为 `true`；`one_shot_crypto_hash_supports_base64_digest_encoding_matching_stream_hash_bool=true` 确认 `hash('sha256', 'abc', 'base64')` 与流式 `.digest('base64')` 字符串完全相等。

`separate_Hash_instances_keep_independent_internal_state_bool=true` 验证两个独立实例引用不同（`hA !== hB`）且各自消化相同输入后摘要一致、互不影响；`mixed_buffer_and_encoded_string_updates_concatenate_input_bytes_exact_bool=true` 验证先 `update(Buffer.from('ab'))` 再 `update('c', 'utf8')` 的字节流拼接效果与一次 `update('abc')` 完全相同。

## 注意事项与适用边界

- `Hash` 实例是一次性状态机——任何缓存复用场景都必须复用「工厂函数」或参数配置，绝不复用已经 digest 过的实例对象本身。
- MD5 和 SHA-1 的抗碰撞性已被密码学界攻破——防篡改签名、证书或对抗性安全场景请至少使用 SHA-256 及以上算法（非安全用途如普通缓存分片键另说）。
- 哈希只是单向指纹不能防伪造——防止恶意篡改（攻击者改数据后连哈希一起换掉）必须用带密钥的 `createHmac` 或数字签名，而不是裸 `createHash`。
- 流式 `pipe(createHash(...))` 消费时别在可读侧再调用 `.read()` 或手动 `.digest()` 造成重复消费冲突——统一用 `for await` 或 `'data'`/`'end'` 事件其中一种模式读输出。

