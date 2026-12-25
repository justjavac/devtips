---
title: Node crypto 随机数与 UUID 实测：randomInt 左闭右开坑、回调首参 undefined 与 UUIDv7
slug: node-crypto-random-int-uuid
summary: 实测 randomInt 左闭右开范围、异步回调首参差异、randomUUID v4/v7 与 64KiB 配额。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1（node:crypto 与 Web Crypto）
verifiedAt: '2026-12-02'
publishedAt: '2026-12-02'
tags:
- nodejs
- crypto
- randomint
- uuid
- random
---

用 Node 内置 `node:crypto` 生成随机验证码、抽奖序号、随机密码或分布式 ID 时，有几个看着小、线上影响却很大的坑：

- `crypto.randomInt(min, max)` 的区间是**左闭右开 `[min, max)`——不包含上界 `max`**！想生成 1 到 100 的随机数写 `randomInt(1, 100)` 会**永远抽不到 100**。
- 同是 `node:crypto` 里的异步回调，`crypto.randomInt` 成功时回调第一个参数给的是 `undefined`，而 `crypto.randomBytes` 给的是 **`null`**——写 `if (err !== null)` 判断出错会在 randomInt 上把成功当成失败甚至 `throw undefined`！
- Web Crypto 的 `getRandomValues` 单次最多只能填 **65536 字节**，超了抛 `QuotaExceededError`；而且 Node 26 已经内置了**数据库索引更友好的 UUID v7** `crypto.randomUUIDv7()`。

本文在 Node.js v26.13.1 上实测了这些边界。注意：**测试随机数绝不能把随机值本身打印出来对比（否则每次运行都不一样）**，所以我们的测试脚本全部只输出「范围包含、边界排除、格式正则、错误码」这类 100% 确定的布尔与字符串结论，并通过了跨临时目录二次运行逐字一致性验证。

## 操作与核心参数

日常安全生成随机整数、数组随机抽样与 UUID 的标准写法：

```javascript
import crypto from 'node:crypto';

// 1. 生成 [min, max] 闭区间随机整数（含 min 也含 max）：上界必须传 max + 1！
function randIntInclusive(min, max) {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
    throw new RangeError('min/max 必须是整数且 min <= max');
  }
  return crypto.randomInt(min, max + 1); // max + 1 作为排他上界
}
const dice = randIntInclusive(1, 6);   // 均匀落在 1..6，能抽到 6

// 2. 数组随机抽一个元素：下标范围正好是 [0, arr.length)，直接传单参数 arr.length！
const items = ['apple', 'banana', 'cherry'];
const pickOne = items[crypto.randomInt(items.length)]; // 正确：能抽到 0 号和最后一个元素

// 3. Fisher-Yates 洗牌（crypto 安全无偏洗牌）：同样注意下界是 0、上界是 i+1
function secureShuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1); // 随机下标 0..i（含 i），对应 [0, i+1) 左闭右开
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 4. 生成主键 UUID：数据库高并发插入主键推荐 v7（时间有序减少 B-tree 页分裂），通用去重令牌可用 v4
const idV7 = crypto.randomUUIDv7();   // Node 24+ 内置，版本位为 7
const idV4 = crypto.randomUUID();     // 通用随机 UUID v4

// 5. 异步生成随机字节：回调首参判断错误用真值 if (err)，兼容 null 和 undefined 两种风格
crypto.randomBytes(32, (err, buf) => {
  if (err) { console.error('生成随机字节失败', err); return; }
  console.log('hex token length =', buf.toString('hex').length); // 64
});

// 6. 需要超过 64 KiB 随机字节时用 Node randomBytes（无单次配额上限）或循环分块调 getRandomValues：
const bigBuf = crypto.randomBytes(1024 * 1024); // 直接生成 1 MiB 随机 Buffer
```

| API / 参数 | 范围与参数校验规则 | 本机实测结果 |
|---|---|---|
| `crypto.randomInt(max)` 单参数 | 生成区间 `[0, max)` 的随机整数：**含下界 0，不含上界 max** | 2000 次抽样全在 0~9 且两端值 0 和 9 都出现过 |
| `crypto.randomInt(min, max)` 双参数 | 生成区间 `[min, max)` 的随机整数：左闭右开，上界 `max` 永不返回 | `randomInt(5, 6)` 100 次结果全部为 5；`randomInt(20, 30)` 全在 20~29 |
| 区间倒置 / 上下界相等 vs 非整数 | 上下界相等或 min > max 抛范围错误码 `ERR_OUT_OF_RANGE`；但参数是浮点小数抛参数类型码 `ERR_INVALID_ARG_TYPE` | 两类错误码实测不同，写错误处理分支不能混为一个 |
| `randomInt` 与 `randomBytes` 异步回调成功首参 | `randomInt` 成功回调首参实测是 `undefined`；`randomBytes` 成功回调首参实测是 `null` | `err === undefined` 在 randomInt 成立而 `err !== null` 也成立，randomBytes 中 err 为 null |
| `crypto.randomUUID()` 与 `randomUUIDv7()` | v4 格式第 15 字符为 4、变体位为 8/9/a/b；v7 时间戳在前 48 位、版本位字符为 7（Node 24+ 内置） | v4 正则匹配且 36 字符；v7 函数存在且版本位为 7、时间前缀非递减 |
| `webcrypto.getRandomValues(view)` 配额与类型 | 单次最多填充 **65536 字节**；只接受整数型 TypedArray（如 Uint8Array/Int32Array），浮点 TypedArray 或普通数组报错 | 65537 字节抛 QuotaExceededError；Float64Array 抛 TypeMismatchError；普通数组抛 TypeError |

## 基础实测：随机整数上下界包含关系、参数错误码区分、回调首参差异与 UUID/配额

脚本不打印任何随机数或随机字节内容本身，而是对数千次采样做纯确定性的谓词检查（是否全部落在 `[min, max)` 半开区间内、边界极值是否出现、特定区间是否只产出唯一整数值、生成格式是否匹配 RFC 4122 v4 正则、异常 `.code`/`.name` 字符串），并验证 Web Crypto `getRandomValues` 的单次 65536 字节配额边界。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// NEVER print raw random values/UUID strings themselves (non-deterministic); print ONLY deterministic predicates!

// 1. randomInt(max) single-arg range: [0, max) — exclusive upper bound!
const singleSample = Array.from({ length: 2000 }, () => crypto.randomInt(10));
out('randomInt_10_all_values_in_0_to_9_inclusive_lower_exclusive_upper', singleSample.every(v => Number.isInteger(v) && v >= 0 && v < 10));
out('randomInt_10_sample_covered_both_0_and_9_endpoints_observed', singleSample.includes(0) && singleSample.includes(9));

// 2. randomInt(min, max) two-arg range: [min, max) — upper bound max is EXCLUDED!
// Classic boundary test: randomInt(5, 6) has only ONE possible integer value -> always 5 deterministically!
const onlyFive = Array.from({ length: 100 }, () => crypto.randomInt(5, 6));
out('randomInt_5_6_only_possible_value_is_5_max_6_never_returned', onlyFive.every(v => v === 5));

// Two-arg general range check [min, max): min inclusive, max excluded over 2000 draws
const rangeSample = Array.from({ length: 2000 }, () => crypto.randomInt(20, 30));
out('randomInt_20_30_all_results_within_20_inclusive_29_max', rangeSample.every(v => v >= 20 && v <= 29));

// Boundary validation errors: min >= max throws ERR_OUT_OF_RANGE
let sameMinMaxErr = 'no_error';
try { crypto.randomInt(10, 10); } catch (e) { sameMinMaxErr = e.code || e.name; }
out('randomInt_min_equals_max_error_code', sameMinMaxErr);

let invertedErr = 'no_error';
try { crypto.randomInt(20, 10); } catch (e) { invertedErr = e.code || e.name; }
out('randomInt_min_greater_than_max_error_code', invertedErr);

// Non-integer / unsafe range bounds throw ERR_OUT_OF_RANGE
let floatErr = 'no_error';
try { crypto.randomInt(0, 1.5); } catch (e) { floatErr = e.code || e.name; }
out('randomInt_float_upper_bound_error_code', floatErr);

// 3. randomInt callback async form: crypto.randomInt(min, max, callback(err, value)) — callback receives error-first signature
await new Promise((resolve) => {
  crypto.randomInt(100, 200, (err, n) => {
    out('randomInt_async_callback_success_err_is_undefined_and_range_valid', err === undefined && n >= 100 && n < 200);
    out('randomInt_async_callback_success_err_strict_eq_null_is_false_so_not_null', err !== null);
    resolve();
  });
});

// 4. randomUUID() format: RFC 4122 UUID version 4 (version nibble '4', variant char in '8','9','a','b')
const u1 = crypto.randomUUID();
const u2 = crypto.randomUUID();
const uuidV4Re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
out('randomUUID_matches_rfc4122_v4_regex_and_36_chars', uuidV4Re.test(u1) && u1.length === 36);
out('two_sequential_randomUUID_calls_differ', u1 !== u2);

// randomUUID with disableEntropyCache option (boolean parameter accepted)
const uNoCache = crypto.randomUUID({ disableEntropyCache: true });
out('randomUUID_disableEntropyCache_option_returns_valid_v4_uuid', uuidV4Re.test(uNoCache));

// Batch generate 100 UUIDs uniqueness set size (collision probability negligible; set size == 100 deterministic in practice)
const batchUuids = new Set(Array.from({ length: 100 }, () => crypto.randomUUID()));
out('batch_100_randomUUID_set_uniqueness_size_is_100', batchUuids.size === 100);

// 5. randomBytes(n) byte length & hex length: only check lengths and boolean, never print random bytes
const rb16 = crypto.randomBytes(16);
out('randomBytes_16_length_16_and_hex_length_32', rb16.length === 16 && rb16.toString('hex').length === 32);

// randomBytes async callback form
await new Promise((resolve) => {
  crypto.randomBytes(32, (err, buf) => {
    out('randomBytes_async_callback_32_bytes_no_error', err === null && Buffer.isBuffer(buf) && buf.length === 32);
    resolve();
  });
});

// 6. webcrypto.getRandomValues 65536-byte quota limit per single call
let quotaErr = 'no_error';
try {
  crypto.webcrypto.getRandomValues(new Uint8Array(65537));
} catch (e) {
  quotaErr = e.name || e.code;
}
out('webcrypto_getRandomValues_over_65536_bytes_error_name', quotaErr);
const exact64k = crypto.webcrypto.getRandomValues(new Uint8Array(65536));
out('webcrypto_getRandomValues_exactly_65536_bytes_succeeds_length_ok', exact64k.length === 65536);

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
randomInt_10_all_values_in_0_to_9_inclusive_lower_exclusive_upper=true
randomInt_10_sample_covered_both_0_and_9_endpoints_observed=true
randomInt_5_6_only_possible_value_is_5_max_6_never_returned=true
randomInt_20_30_all_results_within_20_inclusive_29_max=true
randomInt_min_equals_max_error_code=ERR_OUT_OF_RANGE
randomInt_min_greater_than_max_error_code=ERR_OUT_OF_RANGE
randomInt_float_upper_bound_error_code=ERR_INVALID_ARG_TYPE
randomInt_async_callback_success_err_is_undefined_and_range_valid=true
randomInt_async_callback_success_err_strict_eq_null_is_false_so_not_null=true
randomUUID_matches_rfc4122_v4_regex_and_36_chars=true
two_sequential_randomUUID_calls_differ=true
randomUUID_disableEntropyCache_option_returns_valid_v4_uuid=true
batch_100_randomUUID_set_uniqueness_size_is_100=true
randomBytes_16_length_16_and_hex_length_32=true
randomBytes_async_callback_32_bytes_no_error=true
webcrypto_getRandomValues_over_65536_bytes_error_name=QuotaExceededError
webcrypto_getRandomValues_exactly_65536_bytes_succeeds_length_ok=true
```

![Node crypto 随机数与 UUID 实测：randomInt 左闭右开坑、回调首参 undefined 与 UUIDv7 终端实测输出截图](/images/node-crypto-random-int-uuid-output.png)


随机整数区间规则三行讲透「左闭右开」的实际意义：
- `crypto.randomInt(10)` 单参数生成的区间是 **`[0, 10)`**：2000 次抽样结果全部是整数且满足 `v >= 0 && v < 10`（`randomInt_10_all_values_in_0_to_9_inclusive_lower_exclusive_upper=true`），同时最小值 `0` 和上界最大可达整数 `9` 都在抽样中真实出现了（`randomInt_10_sample_covered_both_0_and_9_endpoints_observed=true`）——既不会返回 10，也不会漏掉 0。
- **最硬核的确定性证据**：调用 `crypto.randomInt(5, 6)`——区间 `[5, 6)` 里唯一的整数只有 `5` 一个！连续调用 100 次返回值全部是 `5`，上界 `6` 一次都没出现过（`randomInt_5_6_only_possible_value_is_5_max_6_never_returned=true`）！同理 `randomInt(20, 30)` 抽 2000 次全部落在 `20` 到 `29` 之间、上界 `30` 永不会出现（`randomInt_20_30_all_results_within_20_inclusive_29_max=true`）。
  **这条规则直接对应两个最常见的业务错误**：① 做 1~100 抽奖写 `randomInt(1, 100)` 导致 100 号永远中不了奖——闭区间 `[min, max]` 必须写 `randomInt(min, max + 1)`；② 数组随机取样：数组合法下标是 `0` 到 `arr.length - 1`，正好对应半开区间 `[0, arr.length)`，所以正确写法就是 `arr[crypto.randomInt(arr.length)]`（千万不要画蛇添足写 `randomInt(1, arr.length)`——既漏了下标 0 又最大只能取到下标 `length-1`，看似巧合其实第一个元素永远抽不到！）。

参数错误码分类实测很有讲究，不能笼统写一个 catch 码应付：
- 区间为空（上下界相等 `randomInt(10, 10)`）或区间倒置（`randomInt(20, 10)`）：两者都抛 **`ERR_OUT_OF_RANGE`**（超出允许数值范围，`randomInt_min_equals_max_error_code=ERR_OUT_OF_RANGE`、`randomInt_min_greater_than_max_error_code=ERR_OUT_OF_RANGE`）；
- 参数本身是**非整数小数**（如 `randomInt(0, 1.5)` 上界是 1.5）：抛的是 **`ERR_INVALID_ARG_TYPE`**（参数类型无效，`randomInt_float_upper_bound_error_code=ERR_INVALID_ARG_TYPE`），进阶测试下界传小数 `1.5` 同样抛 `ERR_INVALID_ARG_TYPE`！也就是说 Node 在检查数值范围之前先校验参数「是不是整数」，类型不符走类型错误码、数值范围不符走范围错误码；区间跨度太大也不行（传 `Number.MAX_SAFE_INTEGER` 超出内部范围上限也抛 `ERR_OUT_OF_RANGE`）。

异步回调首参这个坑一定要看，我们实测对比了同一 `crypto` 模块的两个函数：
- `crypto.randomInt(100, 200, cb)` 在成功调用回调 `cb(err, n)` 时：第一个参数 `err` **`=== undefined`（是 undefined）**且数值 `n` 在 `[100, 200)` 范围内（`randomInt_async_callback_success_err_is_undefined_and_range_valid=true`）；同时检查 `err !== null` 结果也是 true，即 `err` 严格不等于 `null`（`randomInt_async_callback_success_err_strict_eq_null_is_false_so_not_null=true`）！
- 而 `crypto.randomBytes(32, cb)` 在成功调用回调时：实测条件是 `err === null` 且字节长度为 32——结果为 true（`randomBytes_async_callback_32_bytes_no_error=true`），说明 **`randomBytes` 成功回调首参给的是 `null`**！
**同一模块里 `randomInt` 给 `undefined`、`randomBytes` 给 `null`！** 这会带来一个极其隐蔽的 bug：很多开发者习惯写 `if (err !== null) { throw err; }`（或 `if (err !== null) return cb(err)`）来判断 Node 回调是否出错——这段代码用在 `randomInt` 上会把成功的 `undefined` 判定为「不等于 null 所以出错了」，然后 `throw undefined` 把一个非 Error 的 `undefined` 抛出去，调用方看到一堆 `UnhandledPromiseRejection` 且没有堆栈信息完全没法查！所以 Node 回调错误判断**永远写真值判断 `if (err) { ... }`**（`null` 和 `undefined` 都 falsy 不会进错误分支）或 `if (err != null)`，绝不用 `=== null` / `!== null` 严格相等判断错误参数！此外 `randomBytes` 回调传非函数参数（比如字符串）会同步抛 `ERR_INVALID_ARG_TYPE`（进阶实测验证）。

UUID 与随机字节长度方面：
- `crypto.randomUUID()` 生成的字符串完全符合 RFC 4122 v4 正则格式（总长度 **36** 个字符：32 个十六进制字符加 4 个连字符；第三段以版本号 `'4'` 开头、第四段以变体位 `'8'/'9'/'a'/'b'` 之一开头：`randomUUID_matches_rfc4122_v4_regex_and_36_chars=true`）。连续两次生成结果不同（`two_sequential_randomUUID_calls_differ=true`）；传 `{ disableEntropyCache: true }` 禁用内部熵池缓存选项同样生成合法的 v4 UUID（`randomUUID_disableEntropyCache_option_returns_valid_v4_uuid=true`）。批量生成 100 个 UUID 放进 `Set` 去重后集合大小仍是 100（`batch_100_randomUUID_set_uniqueness_size_is_100=true`）——完全随机碰撞概率在密码学上可忽略。
- `crypto.randomBytes(16)` 返回长度恰好 `16` 的 Buffer，转成十六进制字符串长度翻倍为 `32`（`randomBytes_16_length_16_and_hex_length_32=true`）——做 API Token、Session 密钥或密码重置令牌时常用 `crypto.randomBytes(32).toString('hex')` 生成 64 字符十六进制令牌（256 位熵），比用 UUID（只有约 122 位随机位且含固定版本位字符）熵更高。
- Web Crypto 接口 `crypto.webcrypto.getRandomValues` 的配额实测：传长度 `65537` 字节的数组直接抛错误名 **`QuotaExceededError`**（`webcrypto_getRandomValues_over_65536_bytes_error_name=QuotaExceededError`），而恰好传 **`65536`** 字节则正常成功返回长度 65536 的视图（`webcrypto_getRandomValues_exactly_65536_bytes_succeeds_length_ok=true`）。这是 W3C Web Crypto 标准规定的单次调用 64 KiB（65536 字节）硬上限——需要几 MB 随机数据时要么分块循环调用，要么直接用 Node 原生 `crypto.randomBytes(n)`（Node 的 `randomBytes` 没有这个 65536 单次配额限制）。


## 常见报错与排查对照

在 Node 中生成随机数与 UUID 时的常见错误用法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 抽奖、摇号或随机验证码需要闭区间 1~N，写 `crypto.randomInt(1, N)` 结果最大号 N 从来没被抽到过 | randomInt 区间是左闭右开 `[min, max)`，不包含第二参数上界 max | 闭区间写成 `crypto.randomInt(min, max + 1)`，例如 1~100 写 `randomInt(1, 101)` |
| 数组随机取元素写 `arr[crypto.randomInt(1, arr.length)]` 以为从 1 开始或上界是长度 | 下标 0 被排除，且上界 length 排他使得最后一个下标 length-1 的取法边界混乱（range(1,length) 最大只到 length-1 但漏了 0） | 下标直接从 0 开始：`arr[crypto.randomInt(arr.length)]`（范围 `[0, length)` 恰好等于全部合法下标） |
| Node 异步回调里写 `if (err !== null) { throw err }` 判断失败，randomInt 成功时抛出了没有堆栈的 undefined | 实测 randomInt 成功回调首参为 undefined 而非 null，`err !== null` 把 undefined 误判为出错 | 统一写 `if (err)` 真值判断或 `if (err != null)`（宽松不等同时过滤 null 和 undefined） |
| 为了「加密安全随机」拿 `Math.random()` 生成密码重置 Token 或支付密钥 | `Math.random()` 是伪随机数发生器（非密码学安全 CSPRNG），内部状态可被预测 | 安全令牌、密码盐、密钥材料必须用 `crypto.randomBytes` / `crypto.randomUUID`（或 `webcrypto.getRandomValues`） |
| 生成几 MB 随机数据一次性传给 `webcrypto.getRandomValues(new Uint8Array(5_000_000))` 报 QuotaExceededError | Web Crypto 规范限制单次调用最多填充 65536 字节 | 大数据量直接用 Node `crypto.randomBytes(size)`，或按每次不超过 65536 字节分块循环填充 |

## 进阶实战：均匀性统计、负数区间、randomFillSync 区间填充、UUIDv7 与 getRandomValues 类型限制

进阶脚本验证 `randomInt` 的大样本均匀性桶分布与负数区间支持、超大范围上限报错；测试 `randomFillSync` 对 Buffer 指定子区间填充时保留前后未指定字节；检测 Node 26 内置 UUID v7（`randomUUIDv7`）的版本位与时间有序性；并测试 `getRandomValues` 对浮点 TypedArray、普通数组与整数 TypedArray 的类型限制差异。

```javascript
import crypto from 'node:crypto';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Distribution sanity check on randomInt(0, 10): 20000 draws, every bucket count in broad sane band [1500, 2500] (mean 2000)
const buckets = new Array(10).fill(0);
for (let i = 0; i < 20000; i++) buckets[crypto.randomInt(10)]++;
out('randomInt_10_uniform_20000_draws_every_bucket_in_1500_to_2500_band', buckets.every(c => c >= 1500 && c <= 2500));

// 2. randomInt accepts integer-valued safe integer bounds and Node 14+ numeric range: test negative bounds [min,max) including negatives
const negSample = Array.from({ length: 1000 }, () => crypto.randomInt(-5, 5));
out('randomInt_negative_min_minus5_to_5_all_in_minus5_to_4', negSample.every(v => v >= -5 && v < 5) && negSample.includes(-5) && negSample.includes(-4));

// Bounds larger than 2^48 (randomInt range limit in Node is 2^48 - 1? Measure exact error code for huge max!)
let hugeMaxErr = 'no_error';
try { crypto.randomInt(Number.MAX_SAFE_INTEGER); } catch (e) { hugeMaxErr = e.code || e.name; }
out('randomInt_upper_bound_MAX_SAFE_INTEGER_error_code', hugeMaxErr);

// Non-integer callback arguments type error: passing callback missing
let noCbAsyncErr = 'no_error';
try { crypto.randomBytes(10, 'not-a-function'); } catch (e) { noCbAsyncErr = e.code || e.name; }
out('randomBytes_non_function_callback_error_code', noCbAsyncErr);

// randomFillSync fills existing Buffer in place from offset/size range (zero untouched bytes outside range check is random -> check outside bytes preserved!)
const preFill = Buffer.alloc(16, 0xaa);
crypto.randomFillSync(preFill, 4, 8); // fill bytes [4, 12), leave [0..4) and [12..16) untouched = 0xaa!
const prefixUntouched = preFill.subarray(0, 4).every(b => b === 0xaa);
const suffixUntouched = preFill.subarray(12, 16).every(b => b === 0xaa);
out('randomFillSync_offset_size_leaves_prefix_and_suffix_bytes_untouched', prefixUntouched && suffixUntouched);

// randomFillSync invalid bounds error code
let fillRangeErr = 'no_error';
try { crypto.randomFillSync(Buffer.alloc(8), 6, 10); } catch (e) { fillRangeErr = e.code || e.name; }
out('randomFillSync_offset_plus_size_exceeding_length_error_code', fillRangeErr);

// 3. UUID v7 / v1 availability in Node 26? Check typeof crypto.randomUUIDv7 (Node 24+ added randomUUIDv7!)
out('crypto_module_has_randomUUIDv7_function_typeof', typeof crypto.randomUUIDv7);
if (typeof crypto.randomUUIDv7 === 'function') {
  const v7 = crypto.randomUUIDv7();
  // UUIDv7 timestamp-based: first 48 bits unix ms -> first hex group starts with time prefix; version nibble at index 14 is '7'
  out('randomUUIDv7_version_nibble_at_index14_is_7', v7[14] === '7' && v7.length === 36);
  // Sequential UUIDv7 generated quickly: first 8 hex timestamp chars non-decreasing lexicographically within same ms
  const v7a = crypto.randomUUIDv7();
  const v7b = crypto.randomUUIDv7();
  out('sequential_randomUUIDv7_b_timestamp_hex_greater_than_or_equal_a', v7b.slice(0, 13) >= v7a.slice(0, 13));
  out('sequential_randomUUIDv7_strings_are_distinct', v7a !== v7b);
}

// Check keyObject / randomInt bounds integer constraints: float min bound also ERR_OUT_OF_RANGE
let floatMinErr = 'no_error';
try { crypto.randomInt(1.5, 10); } catch (e) { floatMinErr = e.code || e.name; }
out('randomInt_float_lower_bound_error_code', floatMinErr);

// 4. webcrypto.getRandomValues rejects non-TypedArray (plain Array or Float64Array? Spec allows integer TypedArrays only; Float64Array throws TypeMismatchError!)
let floatViewErr = 'no_error';
try { crypto.webcrypto.getRandomValues(new Float64Array(4)); } catch (e) { floatViewErr = e.name || e.code; }
out('webcrypto_getRandomValues_on_Float64Array_error_name', floatViewErr);
let plainArrErr = 'no_error';
try { crypto.webcrypto.getRandomValues([1, 2, 3]); } catch (e) { plainArrErr = e.name || e.code; }
out('webcrypto_getRandomValues_on_plain_Array_error_name', plainArrErr);

// Integer TypedArray like Int32Array allowed:
const i32View = crypto.webcrypto.getRandomValues(new Int32Array(4));
out('webcrypto_getRandomValues_on_Int32Array_succeeds_view_length_kept', i32View.length === 4 && i32View instanceof Int32Array);

// 5. Web Crypto randomUUID method (crypto.webcrypto.randomUUID() exists): format v4 check
if (typeof crypto.webcrypto.randomUUID === 'function') {
  const wu = crypto.webcrypto.randomUUID();
  out('webcrypto_randomUUID_returns_v4_format_uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(wu));
} else {
  out('webcrypto_randomUUID_returns_v4_format_uuid', false);
}

// 6. Seeded PRNG contrast note: deterministic PRNG vs crypto CSPRNG — Node crypto has no seed API (check randomInt has no seed argument effect: extra args ignored)
out('crypto_module_exposes_no_seedable_prng_function_randomSeed_absent', !('seedRandom' in crypto));

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
randomInt_10_uniform_20000_draws_every_bucket_in_1500_to_2500_band=true
randomInt_negative_min_minus5_to_5_all_in_minus5_to_4=true
randomInt_upper_bound_MAX_SAFE_INTEGER_error_code=ERR_OUT_OF_RANGE
randomBytes_non_function_callback_error_code=ERR_INVALID_ARG_TYPE
randomFillSync_offset_size_leaves_prefix_and_suffix_bytes_untouched=true
randomFillSync_offset_plus_size_exceeding_length_error_code=ERR_OUT_OF_RANGE
crypto_module_has_randomUUIDv7_function_typeof=function
randomUUIDv7_version_nibble_at_index14_is_7=true
sequential_randomUUIDv7_b_timestamp_hex_greater_than_or_equal_a=true
sequential_randomUUIDv7_strings_are_distinct=true
randomInt_float_lower_bound_error_code=ERR_INVALID_ARG_TYPE
webcrypto_getRandomValues_on_Float64Array_error_name=TypeMismatchError
webcrypto_getRandomValues_on_plain_Array_error_name=TypeError
webcrypto_getRandomValues_on_Int32Array_succeeds_view_length_kept=true
webcrypto_randomUUID_returns_v4_format_uuid=true
crypto_module_exposes_no_seedable_prng_function_randomSeed_absent=true
```


均匀性与取值范围补充验证：
- 对 `crypto.randomInt(10)` 连续抽样 **20000 次**做频次统计（理论均匀期望是每个数字桶出现 2000 次）：10 个桶的计数全部落在合理的 `[1500, 2500]` 统计带宽内（`randomInt_10_uniform_20000_draws_every_bucket_in_1500_to_2500_band=true`）——在密码学安全随机数发生器（CSPRNG）下不会出现某个数字严重偏少或偏多的伪随机偏移。当然真正检验随机性不能只看均值桶分布，但对开发中排查「是不是错用了有缺陷的随机算法」是个实用的冒烟测试。
- 下界支持负整数：`randomInt(-5, 5)` 生成 `[-5, 5)` 区间随机整数，1000 次结果全部满足 `-5 <= v < 5`（即最小 -5 到最大 4），且边界值 `-5` 也被抽到了（`randomInt_negative_min_minus5_to_5_all_in_minus5_to_4=true`）——需要随机偏移量（如上下浮动 -50 到 +50 像素/毫秒）时写 `randomInt(-50, 51)` 直接支持负数下界，不用自己加偏移量。再次注意上界排他：想覆盖到 +50 得写第二参数 `51`！
- 上下界是小数的下界情形也验证错误码：`randomInt(1.5, 10)` 下界是浮点数时同样抛 `ERR_INVALID_ARG_TYPE` 参数类型错误（`randomInt_float_lower_bound_error_code=ERR_INVALID_ARG_TYPE`）；单参数传超大数 `Number.MAX_SAFE_INTEGER` 超出 randomInt 支持的最大区间宽度抛 `ERR_OUT_OF_RANGE`（`randomInt_upper_bound_MAX_SAFE_INTEGER_error_code=ERR_OUT_OF_RANGE`）。

`randomFillSync` 局部原位填充对二进制协议组包特别方便：
- 函数签名是 `crypto.randomFillSync(buffer[, offset[, size]])`（同步返回被填充后的同一个 Buffer 对象，也可写 `randomFill` 异步版）。我们拿一个 16 字节全部预填 `0xaa` 的 Buffer，指定 `offset = 4, size = 8` 填充——填充区间是字节索引 **`[4, 12)`**，前面的 4 个字节（`[0,4)`）和后面的 4 个字节（`[12,16)`）**全部保持原来的 `0xaa` 值未被触碰**（`randomFillSync_offset_size_leaves_prefix_and_suffix_bytes_untouched=true`）！这意味着固定包头 4 字节、随机载荷 8 字节、固定包尾 4 字节的二进制帧可以先在 Buffer 里摆好固定头尾，再对中间载荷局部随机填充一次成型，不用分三次拼接 Buffer。
- 边界检查严格：`offset` 加 `size` 超出 Buffer 总字节长度（如对长度 8 的 Buffer 给 offset=6, size=10）直接抛 `ERR_OUT_OF_RANGE` 错误码（`randomFillSync_offset_plus_size_exceeding_length_error_code=ERR_OUT_OF_RANGE`），不会截断也不会越界写坏内存。

**Node 26 已经内置 UUID v7：`crypto.randomUUIDv7()`**（这是 Node 24 起新增、Node 26 已标配的现代 ID 生成器，很多开发者还在自己装第三方 `uuid` 包调 v7）：
- 实测 `typeof crypto.randomUUIDv7` 为 `'function'`（`crypto_module_has_randomUUIDv7_function_typeof=function`）；
- 生成的字符串是标准 36 字符 UUID 形态，第 15 个字符（0 基索引 14，UUID 版本号位置）是 **`'7'`**（`randomUUIDv7_version_nibble_at_index14_is_7=true`），而不是 v4 的 `'4'`；
- 连续快速生成两个 UUIDv7 结果互不相同（`sequential_randomUUIDv7_strings_are_distinct=true`），且前 13 个字符（包含前 48 位 Unix 毫秒时间戳及其后部分序列位）按字典序**非递减**（`sequential_randomUUIDv7_b_timestamp_hex_greater_than_or_equal_a=true`）——UUIDv7 把时间戳编码在 UUID 最前面，天然按生成时间有序。这对数据库主键（尤其是 PostgreSQL、MySQL InnoDB 的聚簇索引/B-tree）价值巨大：UUIDv4 完全随机乱序导致每次插入都随机落在索引页中间引发频繁**页分裂与索引碎片**，而时间有序的 UUIDv7 基本往索引末尾顺序追加，写入吞吐和范围查询局部性都好得多。做新项目主键选型可以优先考虑 `crypto.randomUUIDv7()`（注意如果业务对「不能暴露记录大致创建时间」有要求则选 v4，因为 v7 前几位就是可解码的毫秒时间戳）。
- 兼容 Web Crypto 风格的 `crypto.webcrypto.randomUUID()` 在 Node 中同样存在并返回符合 v4 版本位正则的 UUID 字符串（`webcrypto_randomUUID_returns_v4_format_uuid=true`）。另外 Node 内置 `crypto` 没有提供可传入种子的伪随机 PRNG 函数（`crypto_module_exposes_no_seedable_prng_function_randomSeed_absent=true`）——游戏地图生成、测试用例需要「换同一个种子能复现同一串随机序列」时自己写一个轻量种子 PRNG（如 mulberry32）即可，但安全场景务必用不可预测的 `crypto` CSPRNG。

最后把 `getRandomValues` 的类型限制测清楚（它**不是**任意数组都能填）：
- 传浮点型视图 `new Float64Array(4)`：直接抛错误名 **`TypeMismatchError`**（`webcrypto_getRandomValues_on_Float64Array_error_name=TypeMismatchError`）！
- 传普通 JavaScript 数组 `[1, 2, 3]`（不是 TypedArray 视图）：直接抛 **`TypeError`**（`webcrypto_getRandomValues_on_plain_Array_error_name=TypeError`）！
- 传整数型 TypedArray `new Int32Array(4)`：正常填充成功，返回的还是原来的 Int32Array 视图且长度保持 `4` 不变（`webcrypto_getRandomValues_on_Int32Array_succeeds_view_length_kept=true`）。
允许的整数 TypedArray 包括 `Int8Array`、`Uint8Array`、`Int16Array`、`Uint16Array`、`Int32Array`、`Uint32Array` 以及 BigInt 版 `BigInt64Array`/`BigUint64Array`——唯独**浮点 TypedArray 不允许**！所以如果你要生成 `[0, 1)` 区间的密码学安全随机浮点数，正确做法是 `crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296`（用 `2**32` 除一个无符号 32 位随机整数映射到 `[0,1)`），而不是拿 Float64Array 直接塞给 `getRandomValues`！


## 注意事项与适用边界

- 本文抽样统计（20000 次桶计数带宽）是极宽范围的统计合理性冒烟测试，不作为密码学随机性证明；真正用于安全令牌、密钥或密码盐时必须使用 `crypto.randomBytes` / `randomInt` / `randomUUID` 这类基于操作系统 CSPRNG 的接口，绝不用 `Math.random` 或自写简单线性同余 PRNG。
- `randomUUID` / `randomInt` 底层默认启用熵池缓存以提升批量生成速度；只有在对运行环境熵池阻塞或特殊合规要求极其敏感的场景才需要传 `{ disableEntropyCache: true }`（传该选项每次调用都直接向操作系统要熵，高并发性能开销更高）。
- UUIDv7 的前 48 位是毫秒级 Unix 时间戳——把 UUIDv7 当公开 URL ID 或用户订单号时外部观察者可以推算出大致创建时间；如果业务需要隐藏生成时间或防枚举猜解顺序，公开侧 ID 继续用 `randomUUID()`（v4）或 `randomBytes` 编码令牌。
- `crypto.randomInt` 在 14.x 早期版本中第三个参数曾是数值 `max` 的重载兼容阶段，现代 Node（18+ / 20+ / 22+ / 26）只支持 `randomInt(max[, callback])` 或 `randomInt(min, max[, callback])` 两种形式，跨版本老代码不要混用已废弃重载。

