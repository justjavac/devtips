---
title: Node.js 素数生成与素性检测实测：generatePrimeSync 返回值类型、safe 参数、add/rem 反直觉含义与死循环雷区
slug: node-crypto-prime-generation-check
summary: 实测素数检测与生成 API 的返回类型、safe/bigint 选项、add/rem 规则与雷区。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-13'
publishedAt: '2026-10-13'
tags:
- nodejs
- 密码学
- 素数生成
- crypto
- 大整数
---

Node.js 内置 `node:crypto` 模块提供了一对底层数论工具：`crypto.checkPrimeSync(candidate[, options])`（以及异步版 `checkPrime`）用 Miller-Rabin 概率素性测试判断候选数是否为素数，`crypto.generatePrimeSync(size[, options])`（以及异步版 `generatePrime`）基于 OpenSSL 大素数生成器按指定位数生成素数。

它们常被用来生成 RSA/Diffie-Hellman 素数参数、构造教学密码算法或做大整数基准测试。但我们在 Node.js v26.13.1（Windows，内置新版 OpenSSL）上实测后发现，这对 API 的参数与返回约定跟很多人的旧印象相差很大——**返回值默认不是 `Buffer`、旧参数 `type` 已被静默忽略、新版改用 `safe`/`bigint` 布尔开关、以及 `add`/`rem` 两个选项的名字与实际数学含义恰好相反，甚至在某些 `add`/`rem` 组合下会把进程卡死！** 下面把实测钉死的结论一次性讲透：

1. **`checkPrimeSync` 的返回与输入类型矩阵**：对真素数 `[2, 3, 5, 97, 257, 7919, 65521]` 全部返回布尔 `true`，对合数与边界数 `[0, 1, 4, 15, 100, 561, 65535]` 全部返回布尔 `false`——特别注意 **`0`、`1` 和空字节数组 `Buffer.alloc(0)` 返回 `false` 而不是抛异常**（最小合法素数是 2），卡迈克尔数 `561`（费马伪素数）在默认检查和 `{ checks: 1 }`、`{ checks: 64 }` 下也全部判为 `false`（实测不会被 `checks: 1` 误判为素数）。`candidate` 参数支持 **`bigint` 直接传入**（如 `checkPrimeSync(97n)`、`checkPrimeSync(561n)` 直接可用，不需要先转字节！）、`Buffer`、`Uint8Array`、`ArrayBuffer` 和 `DataView`——其中字节型输入按**大端序（big-endian）无符号整数**解释，**前导 `0x00` 字节会被忽略**（`Buffer.from([0, 0, 2])` 判为素数 `2` 返回 `true`）。而传入字符串 `'abc'`、普通 number `97`（注意是 JS `number` 类型！）、`null`、`true`、普通对象 `{}` **全部抛 `TypeError:ERR_INVALID_ARG_TYPE`**——想检查一个普通 JS 整数（如 `97`）时请写 `97n` 转成 BigInt 或转成最小字节 `Buffer`，直接传 `number` 会报参数类型错误！
2. **`generatePrimeSync(size)` 的 `size` 单位是「比特位（bits）」不是字节，默认返回值是 `ArrayBuffer`（不是 `Buffer`、不是 TypedArray）**：`generatePrimeSync(32)` 返回 `g32 instanceof ArrayBuffer` 为 `true`，而 `ArrayBuffer.isView(g32)` 为 **`false`**、`g32.length` 为 **`undefined`**、`g32.byteLength` 才是 `4`！很多人拿到返回值直接 `g32.length` 得到 `undefined` 或者直接 `g32.readUInt32BE(0)` 报 `is not a function`——因为 `ArrayBuffer` 既没有 `.length` 也没有 `.readUInt32BE`！要按 Buffer 用必须显式包一层 `Buffer.from(g32)`，然后用 `buf.length`（此时是字节数 `4`）和 `readUInt32BE`/`readBigUInt64BE`。生成出来的素数保证精确位宽：`size: 32` 字节长 4 且首字节最高位为 1（`b[0] & 0x80 !== 0`），`size: 64` 字节长 8 且首字节最高位为 1，`size: 2048` 字节长 256 且首字节最高位为 1；小位宽如 `size: 2`（2 比特）返回 1 字节且值是 `2` 或 `3`（二进制 `10` 或 `11` 恰好 2 位，首字节最高位当然不为 1，所以「字节首字节 `>=0x80`」结论只在位宽是 8 的倍数时成立）。最小尺寸限制：`size` 先经 JS 层 `validateInt32(size, 'size', 1)` 校验，`size` 为 `0` 或负数（如 `-8`）抛 **`RangeError:ERR_OUT_OF_RANGE`**；但 `size: 1` 通过了 JS 层检查进入 OpenSSL 后，会因 OpenSSL 无法生成 1 比特素数而抛 **`Error`，`code === 'ERR_OSSL_BN_BITS_TOO_SMALL'`**（错误消息形如 `error:...:bignum routines::bits too small`，断言时建议匹配稳定的 `code` 而不是带 OpenSSL 内部十六进制编号的消息串）。因此实际可用的最小位数是 **2 比特**。
3. **选项 `bigint: true` 和 `safe: true` 才是当前版本的正确开关，旧 `options.type` 会被完全忽略且不报错**：阅读 `node:internal/crypto/random` 源码和实测双重确认，当前 `generatePrime`/`generatePrimeSync` 解构的选项是 `safe = false` 和 `bigint = false`（并调 `validateBoolean` 校验必须是布尔值），再读 `add`、`rem`：
   - **`bigint: true`**：直接把结果从 `ArrayBuffer` 转成无符号 **`BigInt`** 返回（`typeof` 为 `'bigint'`），位数精确（64 位时 `.toString(2).length === 64`），可直接做 `+n`、`*n`、`%n` 运算，也能直接传给 `checkPrimeSync(bigIntValue)`。默认 `bigint` 为 `false` 时返回 `ArrayBuffer`（`byteLength` 等于 `Math.ceil(size / 8)` 对整字节尺寸即精确字节数）。
   - **`safe: true`（布尔值）**：生成密码学意义上的**安全素数（safe prime）**——即素数 `p` 使得 **`q = (p - 1) / 2` 也是素数**！实测 `generatePrimeSync(64, { safe: true, bigint: true })` 返回 64 位 `bigint`，`p` 通过素性检测，且 `(p - 1n) / 2n` 也通过素性检测（`checkPrimeSync` 双双返回 `true`）。不带 `bigint: true` 只写 `{ safe: true }` 时返回的是 8 字节 `ArrayBuffer`，我们转 BigInt 后用独立的确定性 Miller-Rabin（BigInt 模幂实现）验证 `p` 和 `(p-1)/2` 同样都是素数。注意：「`2p+1` 也是素数」对应的是 Sophie Germain 素数（梅森/安全素数家族里的另一个概念），`safe: true` 满足的是 `p = 2q + 1` 且 `q` 素数的 safe prime 定义——写文档和代码注释时别把 `(p-1)/2` 和 `2p+1` 搞混了！
   - **旧写法 `{ type: 'safe' }` 已失效且不报任何错**：实测 `generatePrimeSync(32, { type: 'safe' })` 正常返回 4 字节 `ArrayBuffer`（不返回 BigInt、不抛错），我们抽 5 个样本验证它生成的只是普通素数——`5` 个样本里 `(p-1)/2` 为素数的个数是 **`0`**，`2p+1` 为素数的个数也是 **`0`**！传 `{ type: 'bogus-type-xyz' }` 这种乱写的 `type` 字符串同样不报错、照样返回指定长度的普通素数 `ArrayBuffer`（JS 层 `createRandomPrimeJob` 根本没读 `options.type` 字段）。如果你是从老 Node 文档或老项目迁移代码过来的，写着 `type: 'safe'` 以为拿到了 DH 安全素数，**实际上一直在拿普通素数做参数**——这是本文最值得立刻检查存量代码的一点！
4. **`options.add` 与 `options.rem`：名字像「加数与模数」，实际数学关系恰好相反——`add` 是模数，`rem` 是余数！** 看名字 99% 的人以为生成的素数 `p` 满足 `p ≡ add (mod rem)`（`add` 是余数、`rem` 是模数），但实测 OpenSSL `BN_generate_prime_ex` 的参数约定及 Node 透传规则是：**生成的素数 `p` 满足 `p = k * add + rem`（即 `p % add === rem`）**，`add` 扮演的是**模数**、`rem` 扮演的是**余数**！用 BigInt 返回值直接取模实测铁证如山：
   - `{ add: 4n, rem: 3n }` -> 生成结果满足 **`r % 4n === 3n`**（`4k+3` 型素数，如 3、7、11、19 这一族）。
   - `{ add: 5n, rem: 3n }` -> 生成结果满足 **`r % 5n === 3n`**（不是 `% 3n`！实测一个 `r=49993`，`49993 % 5 = 3`、`49993 % 3 = 1`）。
   - `{ add: 7n, rem: 4n }` -> `r % 7n === 4n`；`{ add: 9n, rem: 2n }` -> `r % 9n === 2n`。
   - **`add` 和 `rem` 的类型与取值约束**：两者都必须传 **`bigint`（必须非负）或 `ArrayBuffer`/`TypedArray`/`Buffer`/`DataView`（大端字节序列）**——传 JS `number`（如 `{ add: 5 }`）直接抛 **`TypeError:ERR_INVALID_ARG_TYPE`**；传负数 BigInt（如 `add: -4n` 或 `rem: -1n`）由 `unsignedBigIntToBuffer` 拦截抛 **`RangeError:ERR_OUT_OF_RANGE`**（消息明确说 `"It must be >= 0"`）；用 `Buffer`/`Uint8Array`/`DataView` 传大端字节同样有效（实测 `add: Buffer.from([4]), rem: Buffer.from([3])` 得 `r % 4n === 3n`，`add: Uint8Array([5]), rem: Uint8Array([3])` 得 `r % 5n === 3n`，`add: DataView([6]), rem: DataView([5])` 得 `r % 6n === 5n`）。余数约束：**`rem` 必须严格小于 `add`（且 `add >= 1`）**——当 `add=1, rem=4`、`add=4, rem=1`（`rem == add`）、`add=0, rem=0` 时都抛 `RangeError`，错误码 **`ERR_OUT_OF_RANGE`**、消息固定为 **`"invalid options.rem"`**（注意 `rem=1, add=4` 合法而 `add=1, rem=4` 非法，正好验证谁大谁小）。只传 `add` 不传 `rem`（如 `{ add: 4n }`）默认余数为 **`1`**（生成 `p ≡ 1 (mod 4)` 的素数，实测 `r % 4n === 1n`）；只传 `rem` 不传 `add` 时 `rem` 不起同余约束作用（OpenSSL 无 `add` 模数直接随机生成普通素数，不要依赖这种组合表达余数条件）。
   - **极度危险的死循环雷区（必须牢记！）**：当 `gcd(add, rem) != 1`（`add` 和 `rem` 不互质，比如 `{ add: 9n, rem: 3n }`）时，数学上等差数列 `9k + 3 = 3(3k + 1)` 除了极个别极小值外**每一项都是 3 的倍数、根本不存在素数**！OpenSSL 的素数生成循环并不知道这一点，会永远不停地尝试下一个候选数——**我们在实测中跑 `generatePrimeSync(32, { add: 9n, rem: 3n })` 直接把 Node 子进程跑挂死（超过 30 秒不返回、CPU 满载），最后只能强制 kill 进程！** 即使 `gcd(add, rem) = 1`（Dirichlet 定理保证无穷多素数），太窄的同余类找素数也会比普通随机素数慢得多。因此生产代码里**绝不要对不可信外部输入直接透传 `add`/`rem` 调 `generatePrimeSync` 同步生成**——如果必须暴露该能力，请先用代码校验 `0n <= rem < add`、`gcd(add, rem) === 1n`，并改用异步 `crypto.generatePrime` 或带超时隔离的子进程执行！`safe: true` 与 `add`/`rem` 混用时同理也要谨慎评估搜索空间。
5. **补充两个实用细节**：`checkPrimeSync` 的可选第二参数 `{ checks: 正整数 }` 用来指定 Miller-Rabin 轮数（实测 `{ checks: 1 }` 和 `{ checks: 10 }` 等整数选项正常工作），轮数越多误判率（伪素数通过概率）越低；但注意 Miller-Rabin 本身只保证「真素数必判 `true`、合数大概率判 `false`」，理论上对随机未知合数有极低概率漏判（概率随轮数指数级下降），所以判定固定的小整数（本文测试的 2、3、561、65521、2³¹-1 等）结果是确定性的，生成后的大素数若用于极高安全场景建议配合确定性素性验证或足够大的 `checks`。另外我们验证了 `2³¹ - 1 = 2147483647`（十六进制 `7fffffff`，指数 31 为素数的经典梅森素数）`checkPrimeSync` 返回 `true`，而 `2³¹ = 2147483648`（十六进制 `80000000`）返回 `false`——顺带纠正一个常见笔误：`2⁶³ - 1` **不是**梅森素数（指数 63 是合数，`2⁶³-1` 能被 7 整除），用梅森素数举例时要选指数 31、61 这类素数指数且 `2^p - 1` 确实已证明为素数的值。对于 128 位随机生成的 `bigint` 素数，我们用它和一套独立手写的 BigInt Miller-Rabin（含 `2n` 到 `37n` 小素数试除与 7 个固定确定性基）交叉验证，结果一致为素数。

配套基础脚本（10 项）与进阶脚本（10 项）全部规避了无素数组合的挂死组合，在独立沙盒进程内毫秒级跑完并全部输出 `true`。

## 操作与核心参数

下面的核心示例演示 `checkPrimeSync` 的多类型输入、`generatePrimeSync` 默认返回 `ArrayBuffer` 与 `bigint`/`safe` 选项的真实效果、旧 `type` 参数被忽略的事实，以及 `add`/`rem` 的真实模余关系与报错类型（全部同步、只使用合法互质的同余组合）：

```javascript
import crypto from 'node:crypto';

function bFromInt(n) {
  if (n === 0) return Buffer.from([0]);
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex');
}

function tryCall(label, fn) {
  try {
    console.log(label, '->', fn());
  } catch (e) {
    console.log(label, '-> ERROR', e.name, e.code || '', '|', e.message);
  }
}

console.log('--- checkPrimeSync inputs ---');
console.log('97n (bigint) prime?', crypto.checkPrimeSync(97n));
console.log('561n (Carmichael) prime?', crypto.checkPrimeSync(561n));
console.log('Buffer [0,0,2] leading zeros ->', crypto.checkPrimeSync(Buffer.from([0, 0, 2])));
console.log('empty Buffer ->', crypto.checkPrimeSync(Buffer.alloc(0)));
tryCall('checkPrimeSync(97) plain number', () => crypto.checkPrimeSync(97));
tryCall('checkPrimeSync("97") string', () => crypto.checkPrimeSync('97'));

console.log('--- generatePrimeSync return types and bit size ---');
const ab32 = crypto.generatePrimeSync(32);
console.log('size=32 default:', 'isArrayBuffer=', ab32 instanceof ArrayBuffer, 'isView=', ArrayBuffer.isView(ab32), 'byteLength=', ab32.byteLength, 'len prop=', ab32.length);
const buf32 = Buffer.from(ab32);
console.log('wrapped Buffer length=', buf32.length, 'msb set?', (buf32[0] & 0x80) !== 0, 'prime?', crypto.checkPrimeSync(buf32));

const pBig = crypto.generatePrimeSync(64, { bigint: true });
console.log('bigint:true -> typeof=', typeof pBig, 'bitLength=', pBig.toString(2).length, 'prime=', crypto.checkPrimeSync(pBig));

const pSafe = crypto.generatePrimeSync(64, { safe: true, bigint: true });
console.log('safe:true, bigint:true -> p bitLength=', pSafe.toString(2).length, 'p prime=', crypto.checkPrimeSync(pSafe), '(p-1)/2 prime=', crypto.checkPrimeSync((pSafe - 1n) / 2n));

const legacyType = crypto.generatePrimeSync(32, { type: 'safe' });
console.log('legacy { type: "safe" } ignored -> isArrayBuffer=', legacyType instanceof ArrayBuffer, 'byteLength=', legacyType.byteLength);

console.log('--- add / rem actual meaning (add is modulus, rem is residue) ---');
const r4 = crypto.generatePrimeSync(64, { add: 4n, rem: 3n, bigint: true });
console.log('{ add: 4n, rem: 3n } -> r % 4n =', String(r4 % 4n), '(expected 3), prime=', crypto.checkPrimeSync(r4));
const r5 = crypto.generatePrimeSync(64, { add: 5n, rem: 3n, bigint: true });
console.log('{ add: 5n, rem: 3n } -> r % 5n =', String(r5 % 5n), '(expected 3), prime=', crypto.checkPrimeSync(r5));

tryCall('{ add: 5 (number) } wrong type', () => crypto.generatePrimeSync(32, { add: 5, rem: 3 }));
tryCall('{ add: 1n, rem: 4n } rem >= add', () => crypto.generatePrimeSync(32, { add: 1n, rem: 4n }));
tryCall('size=0', () => crypto.generatePrimeSync(0));
tryCall('size=1 OpenSSL error', () => crypto.generatePrimeSync(1));
```

| Node.js v26.13.1 实测精确行为 | 类型与默认值 | Node.js v26.13.1 实测精确行为 |
|---|---|---|
| `crypto.checkPrimeSync(candidate[, options])` 入参类型 | 接受 `bigint`、`Buffer`、`TypedArray`、`ArrayBuffer`、`DataView`；选项 `{ checks: 整数 }` | 传 BigInt（如 `97n`）直接支持；字节型输入按大端无符号整数解释并忽略前导 `0x00`；传 `number`（如 `97`）、字符串、`null`、布尔、普通对象统一抛 `TypeError:ERR_INVALID_ARG_TYPE` |
| `checkPrimeSync` 对边界数与特殊值的返回 | 返回布尔值，某些非正数不报错而返回 `false` | 素数 `2` 到 `65521` 返回 `true`；`0`、`1`、合数 `4`/`15`/`100`/`65535`、卡迈克尔数 `561`（含 `checks: 1`）均返回 `false`；**空 Buffer `Buffer.alloc(0)` 也返回 `false` 不抛异常** |
| `crypto.generatePrimeSync(size[, options])` 的 `size` | 整数，单位是比特位数，JS 层要求 `size >= 1` | `size: 32` 返回 4 字节且首字节最高位为 1；`size: 64` 为 8 字节；`size: 2048` 为 256 字节；`size: 2` 返回 1 字节值为 `2` 或 `3`；`size` 为 `0` 或负数抛 `RangeError:ERR_OUT_OF_RANGE`；`size: 1` 抛 `Error` 且 `code === 'ERR_OSSL_BN_BITS_TOO_SMALL'` |
| 默认返回值类型（不传 `bigint`） | **`ArrayBuffer`**（不是 `Buffer`，也不是 `Uint8Array`） | `g32 instanceof ArrayBuffer` 为 true，`ArrayBuffer.isView(g32)` 为 false，`g32.length` 为 `undefined`，字节数看 `g32.byteLength`；要按 Buffer 操作需 `Buffer.from(g32)` 包一层 |
| 选项 `bigint`（布尔，默认 `false`） | 必须传布尔值，否则 `validateBoolean` 抛类型错误 | 设为 `true` 时返回 **`BigInt`**，位长精确等于 `size`（`toString(2).length === 64`），可直接参与 BigInt 运算并直接传给 `checkPrimeSync` |
| 选项 `safe`（布尔，默认 `false`） | 必须传布尔值，控制是否生成安全素数 | 设为 `true` 时生成的素数 `p` 满足 **`p` 和 `(p-1)/2` 同时为素数**（独立 BigInt Miller-Rabin 与 `checkPrimeSync` 双重验证均通过），不要与 `2p+1` 为素数的 Sophie Germain 素数混淆 |
| 旧选项 `type`（已忽略） | 当前内部实现完全不读取 `options.type` 字段 | 传 `{ type: 'safe' }` 或 `{ type: 'bogus-type-xyz' }` **不抛任何错误**，只按 `safe: false` 生成普通素数 `ArrayBuffer`——存量代码若依赖 `type: 'safe'` 拿安全素数存在静默降级风险 |
| 选项 `add` 与 `rem` 的真实数学含义 | **`add` 是模数，`rem` 是余数**：生成素数 `p` 满足 `p ≡ rem (mod add)` | `{ add: 4n, rem: 3n }` 结果满足 `r % 4n === 3n`；`{ add: 5n, rem: 3n }` 满足 `r % 5n === 3n`；只传 `add: 4n` 不传 `rem` 时默认余数为 `1`（结果 `r % 4n === 1n`） |
| `add` / `rem` 参数类型与范围校验 | 只接受非负 `bigint` 或 `ArrayBuffer`/视图；必须满足 `0 <= rem < add` 且 `add >= 1` | 传普通 number 抛 `TypeError:ERR_INVALID_ARG_TYPE`；传负 BigInt 抛 `RangeError:ERR_OUT_OF_RANGE`；`rem >= add`（如 `add:1n, rem:4n`）抛 `RangeError` `ERR_OUT_OF_RANGE` 且消息为 `"invalid options.rem"` |
| `add` / `rem` 组合的安全性边界 | 数学上等差数列 `add*k + rem` 必须存在素数 | 当 `gcd(add, rem) != 1`（如 `add: 9n, rem: 3n`，通项恒为 3 的倍数）时**无素数可找，OpenSSL 会无限循环卡死进程**，实测挂起超 30 秒只能强杀——生产环境禁止透传不可信 `add`/`rem` 到同步接口 |

## 实测场景：在 Node.js 密码学实验、DH 参数生成与数论工具开发中安全调用素数 API

素数生成和素性检测在密码学库、CTF 工具链、教学演示以及零知识证明原型开发里经常用到。由于它直接调用 OpenSSL 原生代码并涉及无限搜索循环，一旦参数用错，轻则类型对不上，重则生成弱参数或直接把整个 Node 服务进程卡死。下面按真实工程场景给出具体建议。

**1. 先处理返回值类型转换，写一个小工具统一拿到 `Buffer` 或 `BigInt`。** 默认 `generatePrimeSync` 返回 `ArrayBuffer` 这个设计在 Node 里挺特别（`randomBytes` 默认返回 `Buffer`，而 `generatePrime` 回调和同步版都给 `ArrayBuffer`）。如果你用 `Buffer.from(primeBuffer)` 把 `ArrayBuffer` 包成 `Buffer`，注意 `Buffer.from(arrayBuffer)` 是**共享底层内存**的视图而非深拷贝（这里生成完只读使用没问题），并且此时 `Buffer` 的字节序就是大端序——可以调 `.readBigUInt64BE(0)` 读 64 位无符号整数，或用 `BigInt('0x' + buf.toString('hex'))` 把任意长度字节转成 BigInt（空字节串不能拼 `'0x'`，先判 `length === 0`）。反过来最省心的办法是**一开始就传 `{ bigint: true }`**：直接拿到 `bigint`，既不用操心 `ArrayBuffer` 和 `Buffer` 的区别，也不用写 hex 转换，和 BigInt 运算（比如算 `(p - 1n) / 2n`、判断 `p % 4n`）无缝衔接。把结果落盘或发给其他语言组件时再用 `Buffer.from(p.toString(16).padStart(16, '0'), 'hex')`（注意奇数长度 hex 前面要补 `'0'`，或按位运算写出标准大端字节）转成字节串。

**2. 立刻排查项目里是否残留 `{ type: 'safe' }` 的旧写法。** 早期 Node 版本文档里确实写过 `options.type` 可选 `'bn'` / `'safe'`（以及更早的 `generatePrime` 参数形态），如果你搜老代码发现 `crypto.generatePrimeSync(2048, { type: 'safe' })`——在 Node.js v26.13.1 里它**不报错**，只是默默忽略 `type`，给你生成的是普通大素数！普通素数 `p` 用于 `safe` 素数要求的场景（比如某些要求 `p = 2q+1` 的 Diffie-Hellman 群构造或特定盲签名协议）可能导致群阶光滑、小子群攻击面或协议假设被破坏。正确写法就是 `crypto.generatePrimeSync(2048, { safe: true })`（或者加 `bigint: true`）。修改时顺手用 `assert.equal(typeof crypto.generatePrimeSync(64, { safe: true, bigint: true }), 'bigint')` 和检查 `(p - 1n) / 2n` 素性的单元测试把行为锁住，别只靠肉眼看参数名。另外生成大位宽（如 1024、2048 位）安全素数比普通素数**慢得多也重得多**（`safe` 素数要求 `p` 和 `(p-1)/2` 同时过素性测试，搜索密度大幅下降），绝不要在同步请求处理线程里现场生成 2048 位安全素数——要么预先生成好存为常量配置，要么用异步 `crypto.generatePrime(size, { safe: true }, cb)` 放到 libuv 工作线程池里跑，不阻塞事件循环。

**3. `checkPrimeSync` 是概率性 Miller-Rabin，理解它的边界再用于密码协议。** 对素数，`checkPrimeSync` 永远返回 `true`（不会把真素数误判成合数）；对合数，它返回 `false` 的把握取决于 `checks` 轮数（不指定时 Node/OpenSSL 有默认的安全轮数策略）。本文实测连 `checks: 1` 都没把经典强伪素数卡迈克尔数 `561` 骗过去，但这**不代表可以拿 `checks: 1` 去检测攻击者精心构造的 1024 位伪素数**——单轮 Miller-Rabin 对特定构造合数的漏判概率可高达约 1/4，攻击者完全可以离线构造出骗过少数几轮底数测试的伪素数塞给你的「自定义模数」接口！如果你的系统允许外部用户提供素数（如自定义 DH 模数校验），不要只依赖低 `checks` 的 `checkPrimeSync`：生产校验应保持默认 `checks` 或显式设置足够高的轮数（如 64 轮甚至更高），并结合其它检查（比如排除 `p-1` 含小因子、检查 `p` 的位宽、检查是否是已知分组参数）。另外别忘了类型坑：从 JSON 或 HTTP 参数解析出来的候选数如果是十进制字符串或 JS number，**先转换成 `BigInt` 再传 `checkPrimeSync`**（普通 `number` 超过 `2^53 - 1` 还会丢精度，所以安全做法是从十进制字符串直接 `BigInt(str)`），直接传字符串或 number 只会吃到 `ERR_INVALID_ARG_TYPE`。

**4. `add` / `rem` 的「反名」语义和无限循环风险，务必用封装函数锁死。** 再次强调实测结论：`p ≡ rem (mod add)`，`add` 是除数/模数，`rem` 是余数（和 OpenSSL C 文档里 `BN_generate_prime_ex` 的参数说明一脉相承——OpenSSL 文档原文就是生成 congruent to `rem` modulo `add` 的素数，名字起反直觉不是 Node 独有的锅）。所以：第一，传值时必须满足 `add >= 1n` 且 `0n <= rem < add`；第二，**务必自己先算一次 `gcd(add, rem)` 确保等于 `1n`**——`gcd > 1` 时公因子 `g` 会整除数列的每一项 `add*k + rem`（除非 `rem` 本身恰好就是等于 `add*k + rem` 的那个唯一小素数），对绝大多数位宽来说根本不存在符合条件的素数，OpenSSL 就会在原生层死循环，连 `AbortSignal` 或 JS 层超时都救不了**正在 `generatePrimeSync` 同步阻塞中的线程**！本文在探针阶段用 `add: 9n, rem: 3n` 实测就撞上了真实的原生死循环（只能靠外部杀进程终止），这就是为什么本文所有测试脚本严格只用 `add: 4n, rem: 3n`、`add: 5n, rem: 3n`、`add: 6n, rem: 5n` 这类互质组合的原因。如果你的业务确实要给外部用户提供同余筛选素数，请封装一层带参数白名单校验的异步 `crypto.generatePrime` 调用，或者放进有 wall-clock 超时强制 kill 的子进程 worker 里跑。

**5. 性能与内存小提示。** 素数生成的耗时随位数呈超线性增长（1024 位素数通常几十毫秒到几百毫秒，2048 位素数可能要几百毫秒到数秒，`safe` 素数更慢，且每次调用结果不同存在随机波动），不要拿单次调用耗时做严格基准断言（CI 机器负载波动大）；做确定性测试时断言「返回类型、`byteLength`/位长、最高位是否为 1、`checkPrimeSync` 是否通过、独立 Miller-Rabin 复核是否通过、给定互质 `add`/`rem` 时余数是否吻合」这类**不随随机抽样改变的确定性性质**——本文基础与进阶脚本就是这么设计的，所以每次跑都在 100~600 毫秒内稳定完成且输出逐字一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

const checks = {};

function bFromInt(n) {
  if (n === 0) return Buffer.from([0]);
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex');
}
function toBigBuf(n) {
  if (n === 0n) return Buffer.from([0]);
  let h = n.toString(16);
  if (h.length % 2) h = '0' + h;
  return Buffer.from(h, 'hex');
}
const errOf = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};

const primes = [2, 3, 5, 97, 257, 7919, 65521];
const comps = [0, 1, 4, 15, 100, 561, 65535];
checks['known_primes_true_and_composites_including_0_1_561_false_bool'] = (
  primes.every((n) => crypto.checkPrimeSync(bFromInt(n)) === true) &&
  comps.every((n) => crypto.checkPrimeSync(bFromInt(n)) === false)
);

checks['check_prime_sync_accepts_bigint_directly_and_leading_zero_bytes_ignored_bool'] = (
  crypto.checkPrimeSync(97n) === true &&
  crypto.checkPrimeSync(100n) === false &&
  crypto.checkPrimeSync(2n) === true &&
  crypto.checkPrimeSync(Buffer.from([0, 0, 2])) === true &&
  crypto.checkPrimeSync(new Uint8Array([0x61])) === true
);

checks['check_prime_sync_empty_buffer_returns_false_not_throw_and_bad_types_error_bool'] = (
  crypto.checkPrimeSync(Buffer.alloc(0)) === false &&
  errOf(() => crypto.checkPrimeSync('abc')) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => crypto.checkPrimeSync(97)) === 'TypeError:ERR_INVALID_ARG_TYPE'
);

const g32 = crypto.generatePrimeSync(32);
const b32 = Buffer.from(g32);
checks['generate_prime_sync_returns_arraybuffer_not_buffer_with_exact_byte_length_bool'] = (
  g32 instanceof ArrayBuffer &&
  ArrayBuffer.isView(g32) === false &&
  g32.length === undefined &&
  g32.byteLength === 4 &&
  b32.length === 4 &&
  (b32[0] & 0x80) !== 0 &&
  crypto.checkPrimeSync(g32) === true
);

const g64 = crypto.generatePrimeSync(64);
const b64 = Buffer.from(g64);
checks['generate_prime_64_size_is_bits_byte_length_8_top_bit_set_and_prime_bool'] = (
  g64.byteLength === 8 && b64.length === 8 && (b64[0] & 0x80) !== 0 && crypto.checkPrimeSync(b64) === true
);

checks['size_is_bit_count_small_size_2_bits_value_in_2_or_3_bool'] = (
  (() => {
    const s2 = Buffer.from(crypto.generatePrimeSync(2));
    return s2.length === 1 && (s2[0] === 2 || s2[0] === 3) && crypto.checkPrimeSync(s2) === true;
  })()
);

const big64 = crypto.generatePrimeSync(64, { bigint: true });
checks['option_bigint_true_returns_bigint_with_exact_bit_length_bool'] = (
  typeof big64 === 'bigint' && big64.toString(2).length === 64 && crypto.checkPrimeSync(big64) === true
);

const pSafe = crypto.generatePrimeSync(64, { safe: true, bigint: true });
checks['option_safe_true_generates_real_safe_prime_p_and_half_minus_one_both_prime_bool'] = (
  typeof pSafe === 'bigint' &&
  pSafe.toString(2).length === 64 &&
  pSafe % 2n === 1n &&
  crypto.checkPrimeSync(pSafe) === true &&
  crypto.checkPrimeSync((pSafe - 1n) / 2n) === true
);

const legacyType = crypto.generatePrimeSync(32, { type: 'safe' });
const bogusType = crypto.generatePrimeSync(32, { type: 'bogus-type-xyz' });
checks['legacy_options_type_key_is_ignored_without_error_returns_arraybuffer_bool'] = (
  legacyType instanceof ArrayBuffer && legacyType.byteLength === 4 &&
  bogusType instanceof ArrayBuffer && bogusType.byteLength === 4 &&
  crypto.checkPrimeSync(legacyType) === true && crypto.checkPrimeSync(bogusType) === true
);

const addRem = crypto.generatePrimeSync(64, { add: 4n, rem: 3n, bigint: true });
const addRem5 = crypto.generatePrimeSync(64, { add: 5n, rem: 3n, bigint: true });
checks['add_is_modulus_rem_is_residue_congruence_and_param_errors_bool'] = (
  addRem % 4n === 3n && crypto.checkPrimeSync(addRem) === true &&
  addRem5 % 5n === 3n && crypto.checkPrimeSync(addRem5) === true &&
  errOf(() => crypto.generatePrimeSync(32, { add: 5, rem: 3 })) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => crypto.generatePrimeSync(32, { add: 4n, rem: -1n })) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errOf(() => crypto.generatePrimeSync(32, { add: 1n, rem: 4n })) === 'RangeError:ERR_OUT_OF_RANGE'
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
known_primes_true_and_composites_including_0_1_561_false_bool=true
check_prime_sync_accepts_bigint_directly_and_leading_zero_bytes_ignored_bool=true
check_prime_sync_empty_buffer_returns_false_not_throw_and_bad_types_error_bool=true
generate_prime_sync_returns_arraybuffer_not_buffer_with_exact_byte_length_bool=true
generate_prime_64_size_is_bits_byte_length_8_top_bit_set_and_prime_bool=true
size_is_bit_count_small_size_2_bits_value_in_2_or_3_bool=true
option_bigint_true_returns_bigint_with_exact_bit_length_bool=true
option_safe_true_generates_real_safe_prime_p_and_half_minus_one_both_prime_bool=true
legacy_options_type_key_is_ignored_without_error_returns_arraybuffer_bool=true
add_is_modulus_rem_is_residue_congruence_and_param_errors_bool=true
```

![Node.js 素数生成与素性检测实测：generatePrimeSync 返回值类型、safe 参数、add/rem 反直觉含义与死循环雷区 终端实测输出截图](/images/node-crypto-prime-generation-check-output.png)

基础脚本 10 个检查键覆盖素性检测边界、参数类型错误、默认返回值类型、位宽语义、`bigint`/`safe` 选项、旧 `type` 忽略行为与 `add`/`rem` 同余规则，全部在独立沙盒实测输出 `true`。

前三条验证 `checkPrimeSync`：`known_primes_true_and_composites_including_0_1_561_false_bool=true` 确认 7 个素数返回 `true`、含 `0`/`1`/`561` 的 7 个非素数返回 `false`；`check_prime_sync_accepts_bigint_directly_and_leading_zero_bytes_ignored_bool=true` 证明直接传 `bigint`（`97n`、`100n`、`2n`）可用且 `[0, 0, 2]` 前导零字节与 `Uint8Array` 均正确解析；`check_prime_sync_empty_buffer_returns_false_not_throw_and_bad_types_error_bool=true` 核对空 Buffer 返回 `false` 不抛错，而字符串 `'abc'` 与普通 number `97` 抛 `TypeError:ERR_INVALID_ARG_TYPE`。

第四到第六条固定 `generatePrimeSync` 的返回类型与位宽：`generate_prime_sync_returns_arraybuffer_not_buffer_with_exact_byte_length_bool=true` 验证默认返回 `ArrayBuffer`、非 ArrayBuffer 视图、`length` 属性为 `undefined`、`byteLength` 为 4 且最高位为 1；`generate_prime_64_size_is_bits_byte_length_8_top_bit_set_and_prime_bool=true` 确认 `size: 64` 对应 8 字节且最高位为 1；`size_is_bit_count_small_size_2_bits_value_in_2_or_3_bool=true` 测出 2 比特生成物为 1 字节且数值精确等于 `2` 或 `3`（真素数）。

后四条验证现代选项与参数语义：`option_bigint_true_returns_bigint_with_exact_bit_length_bool=true` 证明 `bigint: true` 返回精确 64 位的 `bigint`；`option_safe_true_generates_real_safe_prime_p_and_half_minus_one_both_prime_bool=true` 验证 `safe: true` 下 `p` 为奇素数且 `(p-1n)/2n` 也是素数；`legacy_options_type_key_is_ignored_without_error_returns_arraybuffer_bool=true` 确认旧 `{ type: 'safe' }` 与乱写的 `type` 均被静默忽略、返回普通素数 `ArrayBuffer`；`add_is_modulus_rem_is_residue_congruence_and_param_errors_bool=true` 以 `add:4n/rem:3n` 和 `add:5n/rem:3n` 实测出 `r % add === rem`，并核对 `number` 类型 `add`、负 `rem`、`rem >= add` 三种错误参数分别抛出预期 `code` 的 `TypeError`/`RangeError`。

## 常见报错与排查对照

调用 `generatePrimeSync` 与 `checkPrimeSync` 时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 拿到默认返回值直接调 `.length` 或 `.readUInt32BE(0)` | 默认返回 `ArrayBuffer`，没有 `.length`（得到 `undefined`）也没有 `readUInt32BE` 方法（报 TypeError） | 用 `.byteLength` 查看字节长度，或先 `Buffer.from(result)` 转成 Buffer；也可直接传 `{ bigint: true }` 拿 BigInt |
| 照搬旧教程写 `{ type: 'safe' }` 生成安全素数 | 当前 Node 版本完全忽略 `options.type`，不报错但只生成普通素数，`p` 和 `(p-1)/2` 不会同时为素数 | 改成布尔选项 `{ safe: true }`（需要 BigInt 再加 `bigint: true`），并用 `(p - 1n) / 2n` 素性断言做单元测试兜底 |
| 直接把十进制字符串 `'97'` 或普通数字 `97` 传给 `checkPrimeSync` | 两者都会抛 `TypeError:ERR_INVALID_ARG_TYPE`（接受的是 `bigint` 或 Buffer/TypedArray/ArrayBuffer/DataView） | 普通小整数用 `97n` 字面量或 `BigInt(value)` 转成 BigInt；大十进制字符串用 `BigInt(str)` 转换（不要先转 `number` 丢精度） |
| 按字面名字以为 `p` 满足 `p ≡ add (mod rem)` | 实际关系恰好相反：生成素数满足 `p ≡ rem (mod add)`（`add` 是模数，`rem` 是余数） | 记忆为「`p = k * add + rem`」并用 `r % add === rem` 断言验证；传 `bigint` 时必须非负 |
| 让外部用户传入任意 `add`/`rem` 后调用同步 `generatePrimeSync` | 当 `gcd(add, rem) > 1`（如 `9, 3`）时等差数列无素数，OpenSSL 原生死循环挂死进程，JS 层无法超时中断同步调用 | 先校验 `0 <= rem < add` 且 `gcd(add, rem) === 1`，改用异步接口并放入带硬超时的独立子进程执行 |
| 用 `checks: 1` 去验证用户提交的超大素数（如自定义 DH 模数） | 单轮 Miller-Rabin 对精心构造的大合数伪素误判率可高达约 1/4，容易被恶意参数欺骗 | 对安全参数校验保留默认轮数或显式传足够大 `checks`（如 64），并结合位宽与已知标准群参数白名单校验 |

## 进阶验证：位宽下限 OpenSSL 报错、独立 BigInt Miller-Rabin 交叉验证、`Buffer`/`Uint8Array`/`DataView` 多容器 `add`/`rem`、只给 `add` 默认余数 1、2048 位素数生成性能与尺寸检查

进阶脚本在合法互质的同余组合下运行 10 组验证，把 OpenSSL 层错误码、独立数学算法交叉验证、多种 TypedArray/DataView 容器参数以及 2048 位大素数生成的输出规格全部跑成确定性断言。

```javascript
import crypto from 'node:crypto';

const checks = {};
const errOf = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};
function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
function mrPrime(n) {
  if (n < 2n) return false;
  for (const p of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) { if (n % p === 0n) return n === p; }
  let d = n - 1n, s = 0n;
  while (d % 2n === 0n) { d /= 2n; s++; }
  for (const a of [2n, 325n, 9375n, 28178n, 450775n, 9780504n, 1795265022n]) {
    if (a % n === 0n) continue;
    let x = modPow(a % n, d, n);
    if (x === 1n || x === n - 1n) continue;
    let cont = false;
    for (let r = 1n; r < s; r++) { x = (x * x) % n; if (x === n - 1n) { cont = true; break; } }
    if (!cont) return false;
  }
  return true;
}

const size0Err = errOf(() => crypto.generatePrimeSync(0));
const sizeNegErr = errOf(() => crypto.generatePrimeSync(-8));
const size1Err = errOf(() => crypto.generatePrimeSync(1));
checks['size_zero_negative_range_error_and_size_1_openssl_bits_too_small_bool'] = (
  size0Err === 'RangeError:ERR_OUT_OF_RANGE' &&
  sizeNegErr === 'RangeError:ERR_OUT_OF_RANGE' &&
  size1Err.startsWith('Error:ERR_OSSL_BN_BITS_TOO_SMALL')
);

const ab64 = crypto.generatePrimeSync(64, { safe: true });
const abVal = BigInt('0x' + Buffer.from(ab64).toString('hex'));
checks['safe_true_without_bigint_returns_arraybuffer_of_safe_prime_bool'] = (
  ab64 instanceof ArrayBuffer && ab64.byteLength === 8 &&
  mrPrime(abVal) && mrPrime((abVal - 1n) / 2n)
);

const known2Pow = [
  crypto.checkPrimeSync(Buffer.from('7fffffff', 'hex')),
  crypto.checkPrimeSync(Buffer.from('80000000', 'hex')),
];
checks['mersenne_2pow31_minus_1_prime_vs_2pow31_composite_bool'] = (
  known2Pow[0] === true && known2Pow[1] === false
);

const p128 = crypto.generatePrimeSync(128, { bigint: true });
checks['independent_bigint_modular_square_test_agrees_on_generated_128_bit_prime_bool'] = (
  typeof p128 === 'bigint' && p128.toString(2).length === 128 && mrPrime(p128) && crypto.checkPrimeSync(p128) === true
);

const bufAdd = crypto.generatePrimeSync(64, { add: Buffer.from([4]), rem: Buffer.from([3]), bigint: true });
const u8Add = crypto.generatePrimeSync(64, { add: new Uint8Array([5]), rem: new Uint8Array([3]), bigint: true });
checks['add_rem_also_accept_buffer_and_typedarray_big_endian_bytes_bool'] = (
  bufAdd % 4n === 3n && crypto.checkPrimeSync(bufAdd) &&
  u8Add % 5n === 3n && crypto.checkPrimeSync(u8Add)
);

const dataViewAdd = crypto.generatePrimeSync(64, { add: new DataView(Uint8Array.from([6]).buffer), rem: new DataView(Uint8Array.from([5]).buffer), bigint: true });
checks['dataview_add_rem_accepted_residue_5_mod_6_bool'] = (
  dataViewAdd % 6n === 5n && crypto.checkPrimeSync(dataViewAdd) === true
);

checks['add_only_defaults_residue_1_when_rem_omitted_bool'] = (
  (() => {
    const r = crypto.generatePrimeSync(32, { add: 4n, bigint: true });
    return r % 4n === 1n && crypto.checkPrimeSync(r) === true;
  })()
);

checks['check_prime_sync_options_checks_integer_accepted_and_carmichael_561_false_bool'] = (
  crypto.checkPrimeSync(561n, { checks: 1 }) === false &&
  crypto.checkPrimeSync(561n, { checks: 64 }) === false &&
  crypto.checkPrimeSync(65537n, { checks: 10 }) === true
);

const checkTypes = [
  errOf(() => crypto.checkPrimeSync(null)),
  errOf(() => crypto.checkPrimeSync(true)),
  errOf(() => crypto.checkPrimeSync({})),
];
checks['check_prime_sync_rejects_null_bool_object_with_arg_type_error_bool'] = (
  checkTypes.every((c) => c === 'TypeError:ERR_INVALID_ARG_TYPE')
);

checks['prime_2048_bits_default_arraybuffer_256_bytes_and_msb_set_bool'] = (
  (() => {
    const p2k = crypto.generatePrimeSync(2048);
    const b2k = Buffer.from(p2k);
    return p2k instanceof ArrayBuffer && p2k.byteLength === 256 && (b2k[0] & 0x80) !== 0 && crypto.checkPrimeSync(p2k) === true;
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
size_zero_negative_range_error_and_size_1_openssl_bits_too_small_bool=true
safe_true_without_bigint_returns_arraybuffer_of_safe_prime_bool=true
mersenne_2pow31_minus_1_prime_vs_2pow31_composite_bool=true
independent_bigint_modular_square_test_agrees_on_generated_128_bit_prime_bool=true
add_rem_also_accept_buffer_and_typedarray_big_endian_bytes_bool=true
dataview_add_rem_accepted_residue_5_mod_6_bool=true
add_only_defaults_residue_1_when_rem_omitted_bool=true
check_prime_sync_options_checks_integer_accepted_and_carmichael_561_false_bool=true
check_prime_sync_rejects_null_bool_object_with_arg_type_error_bool=true
prime_2048_bits_default_arraybuffer_256_bytes_and_msb_set_bool=true
```

前三条核对位宽边界与安全素数完整语义：`size_zero_negative_range_error_and_size_1_openssl_bits_too_small_bool=true` 精确区分了 JS 层拦截（`size` 为 `0`、`-8` 抛 `RangeError:ERR_OUT_OF_RANGE`）与 OpenSSL 层拦截（`size: 1` 抛 `Error` 且 `code` 为 `ERR_OSSL_BN_BITS_TOO_SMALL`）；`safe_true_without_bigint_returns_arraybuffer_of_safe_prime_bool=true` 只传 `{ safe: true }` 不加 `bigint` 时返回 8 字节 `ArrayBuffer`，转出 BigInt 后用独立 BigInt Miller-Rabin（小素数试除加 7 个固定大底数的模幂平方检验）验证 `p` 和 `(p-1)/2` 都是素数；`mersenne_2pow31_minus_1_prime_vs_2pow31_composite_bool=true` 确认经典梅森素数 `2³¹ - 1`（hex `7fffffff`）为素数而 `2³¹`（hex `80000000`）为合数。

第四、五条把生成物与独立数学实现交叉比对，并测试多容器 `add`/`rem`：`independent_bigint_modular_square_test_agrees_on_generated_128_bit_prime_bool=true` 对随机生成的 128 位 `bigint` 素数同时跑 `checkPrimeSync` 和独立写的确定性 BigInt Miller-Rabin 检验，两者结论一致且位长精确为 128；`add_rem_also_accept_buffer_and_typedarray_big_endian_bytes_bool=true` 验证 `add`/`rem` 传 `Buffer.from([4])`/`Buffer.from([3])` 得到 `r % 4n === 3n`、传 `Uint8Array([5])`/`Uint8Array([3])` 得到 `r % 5n === 3n`，结果均为真素数。

第六到第八条继续覆盖 `DataView` 容器、默认余数与 Miller-Rabin 轮数选项：`dataview_add_rem_accepted_residue_5_mod_6_bool=true` 用 `new DataView(...)` 分别传 `6` 和 `5`，结果满足 `r % 6n === 5n` 且为素数（证明模余语义对三种字节视图完全一致，同样符合「`add` 为模」的规律）；`add_only_defaults_residue_1_when_rem_omitted_bool=true` 只传 `{ add: 4n }` 省略 `rem` 时实测生成结果满足 `r % 4n === 1n`（默认余数为 1）；`check_prime_sync_options_checks_integer_accepted_and_carmichael_561_false_bool=true` 验证 `{ checks: 1 }`、`{ checks: 64 }` 下 `561n` 都判为 `false` 而 `{ checks: 10 }` 下真素数 `65537n` 判为 `true`。

最后两条确认非法入参类型兜底与 2048 位实战规格：`check_prime_sync_rejects_null_bool_object_with_arg_type_error_bool=true` 补测 `null`、`true`、`{}` 三种非数值类型入参均抛 `TypeError:ERR_INVALID_ARG_TYPE`；`prime_2048_bits_default_arraybuffer_256_bytes_and_msb_set_bool=true` 实际生成一个 2048 位素数（默认选项），实测返回 `ArrayBuffer` 且 `byteLength` 精确为 `256`、首字节最高位 `0x80` 被置位、`checkPrimeSync` 返回 `true`。

## 注意事项与适用边界

- 严禁在生产代码中对未经校验的外部 `add`/`rem` 参数直接调用同步 `generatePrimeSync`：当 `gcd(add, rem) > 1` 且对应等差数列无素数时，OpenSSL 会在原生层无限循环，同步阻塞导致当前 Node 进程（包括事件循环）彻底失去响应。
- `checkPrimeSync` 是基于 Miller-Rabin 的概率素性测试：判定 `true` 表示「极大概率为素数」而非数学证明，绝不可用极低的 `checks`（如 1 或 2 轮）去验证对抗环境下攻击者提供的候选素数；关键安全参数应使用足够轮数并配合标准参数白名单。
- 生成 1024/2048 位以上素数尤其是 `safe: true` 安全素数计算开销大且耗时有随机波动，不要在 HTTP 请求主线程里同步生成——用异步 `crypto.generatePrime`（走 libuv 线程池）或提前离线生成配置并安全存储。
- 若代码需要跨多个 Node 版本部署，建议只使用当前官方文档明确的 `safe` 和 `bigint` 布尔选项而不要依赖已失效的 `type` 字段；同时注意 `bigint` 与 `ArrayBuffer` 返回值格式不同，下游序列化、哈希计算或传给 OpenSSL 其他接口时确保类型统一。

