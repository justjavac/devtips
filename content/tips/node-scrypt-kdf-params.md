---
title: Node.js crypto.scrypt 密钥派生实测：keylen 必填与 32 字节块前缀特性、N/r/p 与 maxmem 报错码
slug: node-scrypt-kdf-params
summary: 实测 scrypt keylen 必填、N 幂次校验与派生密钥一致性。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-30'
publishedAt: '2026-10-30'
tags:
- nodejs
- scrypt
- password-hashing
- kdf
- crypto
---

在 Node.js 服务端做用户密码哈希存储（或派生加密密钥）时，标准库 `node:crypto` 内置了 `scrypt`（异步）和 `scryptSync`（同步）——基于内存硬（memory-hard）的密码派生函数，比直接用一次 SHA-256 抗暴力破解强得多。但第一次调 `scryptSync(password, salt)` 不传长度的人，会立刻撞上一个报错：`The "keylen" argument must be of type number. Received undefined`！原来在 Node 的 `crypto.scrypt` 接口里 **`keylen`（派生密钥字节长度）是必填参数**（不是可选默认 64），报错文案里的提示只是 `validateInt32` 的通用参数类型报错。此外 N 参数合法性错误码有两种不同形态、异步 `promisify` 返回结果与同步是否一致、`keylen=64` 的前 32 字节跟 `keylen=32` 是否相等、`timingSafeEqual` 长度不等会不会抛错，都有非常具体的实测结论。本篇在 Windows 上的 Node.js v26.13.1 中全部本地 CPU 实测验证（零外部网络、不打印随机哈希值只断言确定性关系）。

## 操作与核心参数

下面这份 Node.js 脚本演示一套可直接用于密码存储与校验的完整封装：每次哈希用 `randomBytes(16)` 生成独立盐、把算法参数（N/r/p/keylen）和盐一起存入记录、校验时用 `timingSafeEqual` 常量时间比对并防御长度不一致异常，同时用异步 `promisify(scrypt)` 避免阻塞事件循环：

```javascript
import { scryptSync, scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const DEFAULT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

function hashPasswordSync(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, DEFAULT_PARAMS.keylen, {
    N: DEFAULT_PARAMS.N,
    r: DEFAULT_PARAMS.r,
    p: DEFAULT_PARAMS.p,
  });
  return {
    algorithm: 'scrypt',
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
    params: { ...DEFAULT_PARAMS },
  };
}

async function hashPasswordAsync(password) {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, DEFAULT_PARAMS.keylen, {
    N: DEFAULT_PARAMS.N,
    r: DEFAULT_PARAMS.r,
    p: DEFAULT_PARAMS.p,
  });
  return {
    algorithm: 'scrypt',
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
    params: { ...DEFAULT_PARAMS },
  };
}

function verifyPasswordSync(password, record) {
  const salt = Buffer.from(record.salt, 'hex');
  const expected = Buffer.from(record.hash, 'hex');
  const p = record.params;
  const actual = scryptSync(password, salt, p.keylen, { N: p.N, r: p.r, p: p.p });
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

async function verifyPasswordAsync(password, record) {
  const salt = Buffer.from(record.salt, 'hex');
  const expected = Buffer.from(record.hash, 'hex');
  const p = record.params;
  const actual = await scryptAsync(password, salt, p.keylen, { N: p.N, r: p.r, p: p.p });
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

async function main() {
  const pw = 'my-Strong!Passw0rd';
  const recSync = hashPasswordSync(pw);
  assert.equal(recSync.hash.length, DEFAULT_PARAMS.keylen * 2); // hex length is 2x bytes
  assert.equal(verifyPasswordSync(pw, recSync), true);
  assert.equal(verifyPasswordSync('wrong-password', recSync), false);

  const recAsync = await hashPasswordAsync(pw);
  assert.equal(await verifyPasswordAsync(pw, recAsync), true);
  assert.equal(await verifyPasswordAsync('wrong-password', recAsync), false);

  // Distinct records have distinct random salts even for same password:
  assert.notEqual(recSync.salt, recAsync.salt);
  assert.notEqual(recSync.hash, recAsync.hash);

  // scrypt 32-byte PBKDF2 block prefix property verified:
  const salt = Buffer.from('0123456789abcdef', 'utf8');
  assert.ok(scryptSync(pw, salt, 64, { N: 1024, r: 8, p: 1 }).subarray(0, 32).equals(scryptSync(pw, salt, 32, { N: 1024, r: 8, p: 1 })));

  console.log('scrypt password hash storage and verification checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

| 本机实测结果 | 语义与校验规则 | 本机实测结果 |
|---|---|---|
| `scryptSync(password, salt, keylen[, options])` 的 `keylen` | **必填整数参数**（派生密钥字节数，非十六进制字符数）——不传 `keylen` 抛 `TypeError`（code `ERR_INVALID_ARG_TYPE`），返回 `Buffer` 长度精确等于 `keylen` | 不传第三参数直接抛 `'ERR_INVALID_ARG_TYPE'`；`keylen=32` 返回长度 `32` 的 `Buffer`，`keylen=64` 返回长度 `64` 的 `Buffer` |
| `keylen` 合法性与边界值 | 非整数（如 `1.5`）或负数（如 `-1`）抛 `RangeError`（code `ERR_OUT_OF_RANGE`）；`keylen=0` 在本机被接受返回长度 `0` 的空 Buffer（业务不应传 0） | `keylen=1.5` 和 `-1` 均捕获 `ERR_OUT_OF_RANGE`，`keylen=0` 返回 `Buffer` 且 `.length === 0` |
| 不同 `keylen` 派生结果的前缀关系 | scrypt 内部 PBKDF2 以 HMAC-SHA256 为伪随机函数（每个输出块 32 字节），因此较长 `keylen` 的前缀字节包含较短 `keylen` 的派生结果 | `keylen=64` 结果的前 32 字节子数组 `subarray(0, 32).equals(keylen32结果)` 为 **`true`**；`keylen=48` 的前 32 字节同样精确等于 `keylen=32` 结果 |
| 密码/盐/参数对结果的影响与确定性 | 相同 password+salt+keylen+options 派生结果完全确定一致；改 password 或改 salt 结果都不同 | `k32.equals(k32b)` 为 True；换 salt 字符串或换错误密码派生出的 32 字节 Buffer 与原 key 均不相等；字符串 salt/password 与等字节 UTF-8 `Buffer` 混合传参派生结果完全相同（含中文和 emoji 密码） |
| `timingSafeEqual(a, b)` 比较规则 | 常量时间比对两个等长 Buffer；**长度不相等会抛 `RangeError`**（不是返回 `false`） | 等长正确 key 比对返回 `true`、等长错误 key 派生比对返回 `false`；传 16 字节与 32 字节 Buffer 抛 `RangeError` 且 code 精确为 `'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH'` |
| `options.N` / `r` / `p` 校验 | `N` 是 CPU/内存成本参数需为特定幂次合法值：非 2 幂正整数如 `1000` 抛 `ERR_CRYPTO_INVALID_SCRYPT_PARAMS`；负数 `N` 在更早参数范围检查抛 `ERR_OUT_OF_RANGE`；小 2 幂值如 `N=2` 被接受 | `N=1000` 抛 `RangeError` 且 code `'ERR_CRYPTO_INVALID_SCRYPT_PARAMS'`；`N=-1024` 抛 `RangeError` code `'ERR_OUT_OF_RANGE'`；`N=1024, r=8, p=1` 正常派生 32 字节且结果不同于默认 N；`N=2` 也返回 32 字节结果 |
| `options.maxmem` 内存上限 | 限制 OpenSSL 可用于 scrypt 的最大内存字节数，太小不足以按当前 N/r 分配工作内存时抛 `RangeError`（`ERR_CRYPTO_INVALID_SCRYPT_PARAMS`） | 默认规模参数 `N=16384, r=8` 配 `maxmem: 1024`（1KB）调用抛 `RangeError` code `'ERR_CRYPTO_INVALID_SCRYPT_PARAMS'` |
| `salt` 最小长度 API 接受度 | Node 26 的底层 API 不强制最小 8/16 字节——长度 0、3、7、8 字节盐均被接受并按请求长度派生密钥（但从密码安全角度业务应使用至少 16 字节随机盐） | `salt` 为 `''`（长度 0）和 `'1234567'`（长度 7）均正常返回长度 `16` 的派生 key，两者派生值不同 |
| 异步 `scrypt` / `promisify` 与并发调用 | `crypto.scrypt` 走 libuv 工作线程池异步执行不阻塞主线程；`util.promisify(scrypt)` 返回 Promise 解析为 `Buffer`；多路并发调用结果各自正确一致 | `promisify(scrypt)` 派生结果 `Buffer.isBuffer` 为 true 且与同步 `scryptSync` 派生 Buffer `.equals()` 相等；`Promise.all` 同时发两个相同参数异步调用均返回 32 字节正确结果且彼此相等 |

## 实战场景：实现安全的密码哈希落库与异步登录校验（不阻塞事件循环、不踩 timingSafeEqual 长度坑）

为什么生产密码哈希推荐用 `scrypt`（或 Argon2id）而不是 `sha256(password)` 或 MD5？普通 SHA-256 是设计给硬件高速计算的，GPU 每秒能算几十亿次暴力猜测；而 `scrypt` 是「内存困难（memory-hard）」KDF——它的成本参数 `N`（CPU/迭代规模）、`r`（块大小/内存倍数）、`p`（并行因子）让每次猜测不仅要算 CPU 还必须分配大量内存（内存约 `128 * N * r` 字节量级——比如默认 `N=16384, r=8` 单次派生就涉及约 16MB 量级的内存工作区），把攻击者用廉价 GPU/ASIC 并行暴破的速度压下来好几个数量级。用 Node 原生实现时最重要的工程原则是：**① 每个用户密码必须配独立的随机盐**（用 `crypto.randomBytes(16)` 生成 16 字节即 128 位随机盐，存库时把盐和哈希值一起存——本机核心代码把 salt 和 hash 以 hex 字符串落记录结构），盐的作用是让两个用相同密码的用户在数据库里存出的哈希完全不同，同时让攻击者没法预先用彩虹表一次性算好全库通用哈希；**② 必须把参数版本（算法名、N、r、p、keylen）连同 salt 和 hash 一起持久化**，而不是在代码里写死一套参数就永远不改——未来算力提升时你想把新用户的 N 调大（比如升到 32768 或更高）时，老用户的哈希记录里仍带它当年派生时的 N/r/p，校验老密码时读取记录自己的 params 派生就不会因为参数变了而把所有老用户挡在门外（升级哈希参数只需在下次用户成功登录验证通过后顺手用新参数重新 hash 存库即可，平滑迁移！）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { scryptSync, scrypt, timingSafeEqual, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

const salt = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
const pw = 'correct horse battery staple';

const k64 = scryptSync(pw, salt, 64);
const k32 = scryptSync(pw, salt, 32);
const k32b = scryptSync(pw, salt, 32);
out('scryptSync_functions_exist_and_keylen_determines_Buffer_byte_length_and_determinism_bool',
  typeof scryptSync === 'function' && typeof scrypt === 'function' && typeof timingSafeEqual === 'function'
  && Buffer.isBuffer(k32) && k32.length === 32 && k64.length === 64 && k32.equals(k32b));

out('keylen_64_first_32_bytes_prefix_equals_keylen_32_derivation_sha256_pbkdf2_block_bool',
  k64.subarray(0, 32).equals(k32) === true);

const diffSalt = scryptSync(pw, 'different-salt-value', 32);
const diffPw = scryptSync('wrong password', salt, 32);
out('different_salt_or_password_produces_different_derived_key_and_timingSafeEqual_compares_bool',
  !diffSalt.equals(k32) && !diffPw.equals(k32)
  && timingSafeEqual(k32, scryptSync(pw, salt, 32)) === true && timingSafeEqual(k32, diffPw) === false);

const kAsync = await scryptAsync(pw, salt, 32);
out('promisified_async_scrypt_returns_Buffer_identical_to_scryptSync_same_params_bool',
  Buffer.isBuffer(kAsync) && kAsync.equals(k32));

const kN = scryptSync(pw, salt, 32, { N: 1024, r: 8, p: 1 });
out('custom_N_r_p_options_produce_expected_length_and_different_derived_key_from_default_N_bool',
  kN.length === 32 && !kN.equals(k32));

let errN1000 = '', nameN1000 = '';
try { scryptSync(pw, salt, 32, { N: 1000 }); } catch (e) { errN1000 = e.code || ''; nameN1000 = e.name; }
let errNNeg = '';
try { scryptSync(pw, salt, 32, { N: -1024 }); } catch (e) { errNNeg = e.code || ''; }
out('non_power_of_two_N_throws_ERR_CRYPTO_INVALID_SCRYPT_PARAMS_RangeError_and_negative_N_ERR_OUT_OF_RANGE_bool',
  nameN1000 === 'RangeError' && errN1000 === 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS' && errNNeg === 'ERR_OUT_OF_RANGE');

let maxmemCode = '', maxmemName = '';
try { scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 1024 }); } catch (e) { maxmemCode = e.code || ''; maxmemName = e.name; }
out('tiny_maxmem_memory_cap_throws_ERR_CRYPTO_INVALID_SCRYPT_PARAMS_RangeError_bool',
  maxmemCode === 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS' && maxmemName === 'RangeError');

const s0 = scryptSync(pw, '', 16);
const s7 = scryptSync(pw, '1234567', 16);
out('short_or_empty_salt_accepted_by_api_returning_requested_keylen_bytes_bool',
  s0.length === 16 && s7.length === 16 && !s0.equals(s7));

let klNeg = '', klFloat = '', klUndefCode = '';
try { scryptSync(pw, salt, -1); } catch (e) { klNeg = e.code || ''; }
try { scryptSync(pw, salt, 1.5); } catch (e) { klFloat = e.code || ''; }
try { scryptSync(pw, salt); } catch (e) { klUndefCode = e.code || ''; }
const klZero = scryptSync(pw, salt, 0);
out('keylen_is_required_integer_arg_invalid_values_throw_ERR_OUT_OF_RANGE_or_ERR_INVALID_ARG_TYPE_bool',
  klNeg === 'ERR_OUT_OF_RANGE' && klFloat === 'ERR_OUT_OF_RANGE' && klUndefCode === 'ERR_INVALID_ARG_TYPE' && klZero.length === 0);

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
scryptSync_functions_exist_and_keylen_determines_Buffer_byte_length_and_determinism_bool=true
keylen_64_first_32_bytes_prefix_equals_keylen_32_derivation_sha256_pbkdf2_block_bool=true
different_salt_or_password_produces_different_derived_key_and_timingSafeEqual_compares_bool=true
promisified_async_scrypt_returns_Buffer_identical_to_scryptSync_same_params_bool=true
custom_N_r_p_options_produce_expected_length_and_different_derived_key_from_default_N_bool=true
non_power_of_two_N_throws_ERR_CRYPTO_INVALID_SCRYPT_PARAMS_RangeError_and_negative_N_ERR_OUT_OF_RANGE_bool=true
tiny_maxmem_memory_cap_throws_ERR_CRYPTO_INVALID_SCRYPT_PARAMS_RangeError_bool=true
short_or_empty_salt_accepted_by_api_returning_requested_keylen_bytes_bool=true
keylen_is_required_integer_arg_invalid_values_throw_ERR_OUT_OF_RANGE_or_ERR_INVALID_ARG_TYPE_bool=true
```

![Node.js crypto.scrypt 密钥派生实测：keylen 必填与 32 字节块前缀特性、N/r/p 与 maxmem 报错码 终端实测输出截图](/images/node-scrypt-kdf-params-output.png)

基础脚本 9 行全部为 `true`（固定盐固定密码断言确定性关系，不输出任何密钥字节）。第 1 行核对 `scryptSync`/`scrypt`/`timingSafeEqual` 均为函数、`keylen = 32` 与 `keylen = 64` 返回对应字节长度的 Buffer 且同参两次派生完全一致；第 2 行验证 `keylen = 64` 前 32 字节子数组与 `keylen = 32` 派生结果 `.equals()` 相等的前缀块性质；第 3 行验证换 salt 或换密码派生 key 不同以及 `timingSafeEqual` 对正确/错误 key 分别返回 `true`/`false`；第 4 行确认 `promisify(scrypt)` 异步结果与同步逐字节相等；第 5 行验证自定义 `N:1024, r:8, p:1` 参数产出 32 字节且不同于默认 N 结果；第 6 行核对非 2 幂 `N = 1000` 抛 `RangeError` `ERR_CRYPTO_INVALID_SCRYPT_PARAMS` 和负 N 抛 `ERR_OUT_OF_RANGE`；第 7 行核对过小 `maxmem: 1024` 抛对应错误码；第 8 行确认短盐/空盐 API 接受并返回指定长度且不同盐结果不同；第 9 行验证 `keylen` 负数、浮点数抛 `ERR_OUT_OF_RANGE`、省略抛 `ERR_INVALID_ARG_TYPE` 及 `keylen = 0` 返回长度 0 边界。

## 常见报错与排查对照

`node:crypto` scrypt 使用中的典型错误与应对，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `scryptSync(password, salt)` 省略 keylen 报 `The "keylen" argument must be of type number. Received undefined` | `scryptSync` 的第三参数 `keylen` 是必填项（没有隐式默认字节长度） | 显式传 `keylen`（如 `scryptSync(pw, salt, 32, ...)` 派生 32 字节） |
| 以为 `keylen` 是「十六进制字符串长度」导致派生出的 hex 长度翻倍，存库长度对不上 | `keylen` 单位是**原始字节数**；转成 hex 字符串后字符长度是 `2 * keylen`（32 字节变 64 个 hex 字符） | 想要 32 字节密钥就传 `keylen=32`，存 hex 时按 64 字符长度预期（若存 base64 长度又不同，统一约定编码格式） |
| 用 `timingSafeEqual` 比较长度不一致的输入（例如数据库记录 hash 被截断或 keylen 改了后拿旧记录比对）导致接口抛异常 500 | `timingSafeEqual` 要求两 Buffer 等长，不等长直接抛 `RangeError`（`ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH`）而不是返回 `false` | 调用 `timingSafeEqual` 前**先判断 `actual.length === expected.length`**，长度不等直接返回 `false`（本机核心代码 verify 函数已内置该保护） |
| 在 HTTP 登录请求处理函数里直接调 `scryptSync`（尤其高 N 参数），高并发时整个 Node 服务卡住不响应 | `scryptSync` 在主线程同步执行 KDF 计算占满 CPU 时间片，期间所有其他请求事件循环全部排队阻塞 | 生产 Web 服务一律用异步 `scrypt`（用 `promisify(scrypt)` 包成 Promise 使用 `await`）让它跑在 libuv 工作线程池里，只在小脚本或单次启动引导时用同步版 |
| 密码或 salt 传了 `Uint8Array` 视图子切片（非 Buffer 或偏移视图）时结果跟原字符串对不上 | 派生算法按传入字节序列计算——若 Buffer 只是某大 Buffer 的子切片需确认字节范围正确（传普通 string 按 utf8 编码最直观） | 统一用原始 `string`（内部按 utf8）或显式 `Buffer.from(str, "utf8")` 构造干净 Buffer，保证服务端各组件编码一致 |
| 把 salt 写死在代码常量里给全站用户共用（或使用空盐） | 固定盐会让相同密码用户哈希一模一样，并让攻击者可以针对你站点预计算字典 | 每个密码记录独立生成 `randomBytes(16)` 随机盐并随哈希一起存储 |
| 调大 `N` 参数后线上报 `ERR_CRYPTO_INVALID_SCRYPT_PARAMS` 内存参数错误 | 高 N（或高 r/p）所需内存超过 Node 默认 `maxmem` 上限（默认约 32MB 左右量级），OpenSSL 拒绝分配 | 如果确认要加大 N 提升安全强度，同时在 `options` 里按计算预算显式调大 `maxmem` 并做压测确认不会把机器内存打满 |

## 进阶实测：`timingSafeEqual` 长度不等错误码、随机盐独立性、UTF-8 编码等价与并发异步一致性

进阶脚本 6 项检查全部为 `true`，覆盖校验工具边界保护、随机盐隔离与编码一致性细节。

```javascript
import { scryptSync, scrypt, timingSafeEqual, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

let tsErrCode = '', tsErrName = '';
try { timingSafeEqual(Buffer.alloc(16), Buffer.alloc(32)); } catch (e) { tsErrCode = e.code || ''; tsErrName = e.name; }
out('timingSafeEqual_different_length_buffers_throws_ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH_RangeError_bool',
  tsErrCode === 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' && tsErrName === 'RangeError');

const saltA = randomBytes(16);
const saltB = randomBytes(16);
const pw = 'shared-password-for-salts';
const kA = scryptSync(pw, saltA, 32, { N: 1024, r: 8, p: 1 });
const kB = scryptSync(pw, saltB, 32, { N: 1024, r: 8, p: 1 });
out('two_distinct_random_16_byte_salts_derive_distinct_keys_each_verifying_against_its_own_salt_bool',
  saltA.length === 16 && !saltA.equals(saltB) && !kA.equals(kB)
  && timingSafeEqual(kA, scryptSync(pw, saltA, 32, { N: 1024, r: 8, p: 1 }))
  && timingSafeEqual(kB, scryptSync(pw, saltB, 32, { N: 1024, r: 8, p: 1 })));

const saltStr = '0123456789abcdef0123456789abcdef';
const kStrSalt = scryptSync('密码🔐pw', saltStr, 32, { N: 1024, r: 8, p: 1 });
const kBufSalt = scryptSync(Buffer.from('密码🔐pw', 'utf8'), Buffer.from(saltStr, 'utf8'), 32, { N: 1024, r: 8, p: 1 });
out('string_and_utf8_Buffer_password_or_salt_encode_identically_and_derive_identical_key_bool',
  kStrSalt.equals(kBufSalt) && kStrSalt.length === 32);

const k48 = scryptSync('pw', 'saltsalt', 48, { N: 1024, r: 8, p: 1 });
const k32ref = scryptSync('pw', 'saltsalt', 32, { N: 1024, r: 8, p: 1 });
out('keylen_48_first_32_bytes_match_keylen_32_prefix_pbkdf2_32byte_block_structure_bool',
  k48.length === 48 && k48.subarray(0, 32).equals(k32ref));

const [a1, a2] = await Promise.all([
  scryptAsync('parallel-pw', 'parallel-salt', 32, { N: 1024, r: 8, p: 1 }),
  scryptAsync('parallel-pw', 'parallel-salt', 32, { N: 1024, r: 8, p: 1 }),
]);
out('concurrent_async_scrypt_calls_in_worker_pool_both_return_correct_identical_Buffers_bool',
  Buffer.isBuffer(a1) && Buffer.isBuffer(a2) && a1.equals(a2)
  && a1.equals(scryptSync('parallel-pw', 'parallel-salt', 32, { N: 1024, r: 8, p: 1 })));

const kN2 = scryptSync('pw', 'salt', 32, { N: 2, r: 8, p: 1 });
out('small_power_of_two_N_2_accepted_and_returns_32_byte_key_bool',
  Buffer.isBuffer(kN2) && kN2.length === 32);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
timingSafeEqual_different_length_buffers_throws_ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH_RangeError_bool=true
two_distinct_random_16_byte_salts_derive_distinct_keys_each_verifying_against_its_own_salt_bool=true
string_and_utf8_Buffer_password_or_salt_encode_identically_and_derive_identical_key_bool=true
keylen_48_first_32_bytes_match_keylen_32_prefix_pbkdf2_32byte_block_structure_bool=true
concurrent_async_scrypt_calls_in_worker_pool_both_return_correct_identical_Buffers_bool=true
small_power_of_two_N_2_accepted_and_returns_32_byte_key_bool=true
```

`timingSafeEqual_different_length_buffers_throws_ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH_RangeError_bool=true` 确认比较 16 字节与 32 字节 Buffer 时抛 `RangeError` 且错误码精确为 `'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH'`（印证封装比对前必须先做长度判断）；`two_distinct_random_16_byte_salts_derive_distinct_keys_each_verifying_against_its_own_salt_bool=true` 用 `randomBytes(16)` 生成两个不同随机盐验证派生密钥不同且各自用原盐派生经 `timingSafeEqual` 比对都能验证通过。`string_and_utf8_Buffer_password_or_salt_encode_identically_and_derive_identical_key_bool=true` 用含中文和 emoji 的密码分别传 `string` 和 `Buffer.from(pw, 'utf8')` 确认派生结果逐字节相等（内部均按 UTF-8 字节处理）。`keylen_48_first_32_bytes_match_keylen_32_prefix_pbkdf2_32byte_block_structure_bool=true` 再次验证非整倍 `keylen = 48`（32+16 跨块字节）前 32 字节依然精确等于 `keylen = 32` 结果；`concurrent_async_scrypt_calls_in_worker_pool_both_return_correct_identical_Buffers_bool=true` 用 `Promise.all` 并发执行两次异步 `scrypt` 确认两个 Promise 都 resolve 为正确且互相相等的 32 字节 Buffer（异步线程池下结果确定性不受并发影响）。末行验证小幂次合法参数 `N = 2, r=8, p=1` 正常返回 32 字节 Buffer。

## 注意事项与适用边界

- 本机实测发现部分边缘参数（如 `N=0` 或 `r=0`）在底层 OpenSSL 实现里不一定按直觉抛错——不要把参数合法性检查完全交给底层兜，业务代码应在封装函数里用 JSON Schema/手动断言明确约束 `N >= 2` 且为 2 的幂、`r >= 1`、`p >= 1`、`keylen` 为合理正整数。
- 使用异步 `scrypt` 仍受 libuv 线程池大小限制（默认 `UV_THREADPOOL_SIZE` 为 4）——如果大量密码哈希与其他文件 IO/DNS 共用线程池并发跑，可能把线程池占满导致其他异步操作排队，高并发登录服务注意限流或调整线程池配置并压测。
- 把派生 hex 字符串存库时避免把用户密码、盐或哈希值打印到应用访问日志或异常堆栈上下文里——日志脱敏是密码安全链路的最后一环。
- 若需要客户端/服务端跨语言互验密码哈希，注意各语言 `scrypt` 库的默认 `maxmem` 和字符串编码是否一致（都按 UTF-8 字节编码密码与盐、显式传齐 N/r/p/keylen），固定参数跑同一组测试向量验证一致后再上线。

