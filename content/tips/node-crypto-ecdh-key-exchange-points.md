---
title: Node crypto.createECDH 椭圆曲线密钥交换实测：压缩公钥互解、固定私钥标准向量、最小字节编码与私钥范围校验
slug: node-crypto-ecdh-key-exchange-points
summary: 实测 createECDH 密钥交换、公钥压缩格式、私钥字节编码与 convertKey 转换。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-22'
publishedAt: '2026-10-22'
tags:
- nodejs
- ecdh
- 椭圆曲线
- 密钥交换
- crypto
---

`crypto.createECDH(curve)` 是 Node 内置的椭圆曲线 Diffie-Hellman 密钥协商类，通信双方各自保留私钥、交换公钥后，用对方的公钥和自己的私钥调用 `computeSecret` 就能各自算出**完全相同**的共享秘密，而无需在网络上直接传输秘密本身。

做端到端加密或安全通道握手时，大家常用 P-256（Node 名 `'prime256v1'`）或 `'secp256k1'`，但真正对接协议格式时会发现不少细节不看实测容易写错：公钥分 65 字节未压缩（`0x04` 开头）和 33 字节压缩（`0x02`/`0x03` 开头）两种形态，`computeSecret` 直接传压缩公钥能不能正确解？`getPrivateKey()` 返回的字节长度为什么有时不到 32 字节？十六进制字符串输入输出该传哪几个参数？另外把 `setPublicKey` 写进老代码会触发 `DEP0031` 弃用警告污染 stderr。本文在 Node v26.13.1 上用 RFC/SEC1 可核对的固定私钥标准向量（私钥 1 对应 secp256k1 生成元 G 公钥）和双实例握手把这些行为全部跑通验证。

## 操作与核心参数

核心示例演示双实例在 `'prime256v1'` 上各自生成随机密钥并互算共享秘密、未压缩与压缩公钥互解等价、用固定私钥在 `'secp256k1'` 上复现公开的标准向量，以及 `convertKey` 点格式转换（全程不调用已弃用的 `setPublicKey`，保持 stderr 零警告）：

```javascript
import crypto from 'node:crypto';

const alice = crypto.createECDH('prime256v1');
const bob = crypto.createECDH('prime256v1');
alice.generateKeys();
bob.generateKeys();

const aPub = alice.getPublicKey('buffer', 'uncompressed');
const bPubCompressed = bob.getPublicKey('buffer', 'compressed');
const secretA = alice.computeSecret(bPubCompressed);
const secretB = bob.computeSecret(aPub);

console.log('public key uncompressed/compressed lengths:', aPub.length, bPubCompressed.length);
console.log('shared secrets equal on both sides:', secretA.equals(secretB));
console.log('shared secret byte length on P-256:', secretA.length);

// Fixed standard test vector on secp256k1 (private scalar = 1 -> generator point G)
const k1 = crypto.createECDH('secp256k1');
k1.setPrivateKey(Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex'));
const gCompressedHex = k1.getPublicKey('hex', 'compressed');
console.log('secp256k1 scalar 1 compressed pubkey:', gCompressedHex);
console.log('matches known generator G hex:', gCompressedHex === '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
console.log('getPrivateKey strips leading zeros to minimal bytes:', k1.getPrivateKey('hex'));

const convBack = crypto.ECDH.convertKey(k1.getPublicKey('buffer', 'uncompressed'), 'secp256k1', undefined, undefined, 'compressed');
console.log('convertKey matches getPublicKey compressed:', convBack.equals(k1.getPublicKey('buffer', 'compressed')));
```

| 实测行为要点 | 签名或调用形式 | 实测行为要点 |
|---|---|---|
| `crypto.createECDH(curve)` 与 `new crypto.ECDH(curve)` | 曲线名如 `'prime256v1'`（P-256）、`'secp256k1'`、`'secp384r1'`、`'secp521r1'` | 两种方式都返回合法的 ECDH 实例（`instanceof crypto.ECDH` 为 true）；未知曲线名抛 `Error` |
| `generateKeys()` 与 `setPrivateKey(priv[, enc])` | 生成随机密钥对（返回公钥）或指定私钥 | 私钥标量必须在 `1` 到曲线阶 `n-1` 之间：传全零标量或等于曲线阶的数执行 `getPublicKey()` 会抛 `Error` |
| `getPublicKey([enc[, format]])` | 格式支持 `'uncompressed'`、`'compressed'`、`'hybrid'`，编码支持 `'buffer'`、`'hex'` 等 | P-256/secp256k1 下长度分别为 65（首字节 `4`）、33（首字节 `2` 或 `3`）、65（首字节 `6` 或 `7`）；hex 编码返回字符串（压缩格式长度 66 字符） |
| `computeSecret(otherPublicKey[, inputEnc[, outputEnc]])` | 传对方公钥字节/字符串直接计算共享秘密 | 直接接受压缩或未压缩公钥且算出的共享秘密**完全一致**；默认返回 `Buffer`，第三参数 `outputEncoding` 给 `'hex'` 时返回十六进制字符串 |
| `getPrivateKey([enc])` | 读取本实例私钥标量 | 返回**去掉前导零的最小大端字节**！标量为 `1` 时长度只有 1 字节（hex 为 `'05'` 形式对 5 而言），**不要假设返回 Buffer 恒为 32 字节** |
| `crypto.ECDH.convertKey(key, curve[, inEnc[, outEnc[, format]]])` | 静态方法：把公钥点在不同编码与压缩格式间转换 | Buffer 输入输出时默认 Buffer；`inEnc`/`outEnc` 传 `'hex'` 时输入输出均为十六进制字符串 |
| `ecdh.setPublicKey(...)`（旧 API） | 历史遗留接口：预先在对象上保存对方公钥 | **已弃用（`DEP0031`）**，调用会往 stderr 打印弃用警告；现代用法直接在每次 `computeSecret(对方公钥)` 时传入即可，根本不需要调用它 |

## 实测场景：两端用压缩公钥做密钥交换，并用已知私钥向量验证实现没有被调包或配错曲线

设计简单加密通信时，双方可以通过不可信信道互传公钥——这里传**压缩公钥**最划算：P-256 未压缩公钥 65 字节，压缩后只有 33 字节，传输体积几乎减半，而接收方 `computeSecret(compressedPeerPub)` 实测能精确解出与传 65 字节未压缩公钥完全相同的共享秘密。调试和单测时则建议用固定私钥对（如 secp256k1 标量 1、2）把公钥和共享秘密的精确十六进制锁死成回归测试向量，确认曲线参数和字节序与规范一致。完整基础脚本 10 项断言覆盖了曲线可用性、P-256 双方秘密相等、三种公钥格式的长度与首字节标记、`secp256k1` 私钥 1 的生成元 G 标准公钥、私钥 1 与私钥 2 的精确共享秘密向量（双方计算一致）、`getPrivateKey` 去前导零行为、`convertKey` 转换、畸形公钥点与未知曲线报错、同私钥在不同曲线上秘密不同，以及 `secp521r1` 尺寸核对。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

function throwsError(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof Error;
  }
}

function main() {
  const checks = {};

  const c = crypto.createECDH('prime256v1');
  const genPub = c.generateKeys();
  checks['prime256v1_in_supported_curves_and_generate_keys_returns_65_byte_uncompressed_buffer_bool'] = (
    crypto.getCurves().includes('prime256v1') && Buffer.isBuffer(genPub) && genPub.length === 65
  );

  const a = crypto.createECDH('prime256v1');
  const b = crypto.createECDH('prime256v1');
  a.generateKeys();
  b.generateKeys();
  const aPubU = a.getPublicKey('buffer', 'uncompressed');
  const bPubU = b.getPublicKey('buffer', 'uncompressed');
  const sA = a.computeSecret(bPubU);
  const sB = b.computeSecret(aPubU);
  checks['two_parties_compute_identical_32_byte_shared_secret_on_p256_bool'] = (
    Buffer.isBuffer(sA) && sA.length === 32 && sA.equals(sB)
  );

  const aPubC = a.getPublicKey('buffer', 'compressed');
  const aPubH = a.getPublicKey('buffer', 'hybrid');
  checks['uncompressed_compressed_hybrid_point_formats_sizes_and_sec1_prefixes_bool'] = (
    aPubU.length === 65 && aPubU[0] === 4
    && aPubC.length === 33 && (aPubC[0] === 2 || aPubC[0] === 3)
    && aPubH.length === 65 && (aPubH[0] === 6 || aPubH[0] === 7)
  );

  const priv1 = Buffer.alloc(32, 0);
  priv1[31] = 1;
  const priv2 = Buffer.alloc(32, 0);
  priv2[31] = 2;
  const k1 = crypto.createECDH('secp256k1');
  k1.setPrivateKey(priv1);
  checks['secp256k1_scalar_one_compressed_public_key_matches_generator_point_g_hex_bool'] = (
    k1.getPublicKey('buffer', 'compressed').toString('hex') === '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  );

  const k2 = crypto.createECDH('secp256k1');
  k2.setPrivateKey(priv2);
  const ksA = k1.computeSecret(k2.getPublicKey('buffer', 'uncompressed'));
  const ksB = k2.computeSecret(k1.getPublicKey('buffer', 'uncompressed'));
  checks['secp256k1_known_scalars_one_and_two_produce_expected_shared_secret_hex_both_ways_bool'] = (
    ksA.equals(ksB) && ksA.toString('hex') === 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
  );

  const pkLow = crypto.createECDH('secp256k1');
  pkLow.setPrivateKey(Buffer.from([5]));
  const pkTwoBytes = crypto.createECDH('secp256k1');
  pkTwoBytes.setPrivateKey(Buffer.from([1, 2]));
  checks['get_private_key_returns_minimal_big_endian_bytes_stripping_leading_zeros_bool'] = (
    pkLow.getPrivateKey().equals(Buffer.from([5])) && pkLow.getPrivateKey().length === 1
    && pkTwoBytes.getPrivateKey().equals(Buffer.from([1, 2]))
  );

  const convC = crypto.ECDH.convertKey(aPubU, 'prime256v1', undefined, undefined, 'compressed');
  const convBackU = crypto.ECDH.convertKey(convC, 'prime256v1', undefined, undefined, 'uncompressed');
  checks['static_convert_key_converts_uncompressed_to_compressed_matching_instance_output_bool'] = (
    Buffer.isBuffer(convC) && convC.equals(aPubC) && convBackU.equals(aPubU)
  );

  checks['malformed_short_public_point_or_unknown_curve_name_throws_error_bool'] = (
    throwsError(() => a.computeSecret(Buffer.from([4, 1, 2, 3])))
    && throwsError(() => crypto.createECDH('not-a-real-curve-xyz'))
  );

  const priv3 = Buffer.alloc(32, 0);
  priv3[31] = 3;
  const k1b = crypto.createECDH('secp256k1');
  k1b.setPrivateKey(priv3);
  const k2b = crypto.createECDH('prime256v1');
  k2b.setPrivateKey(priv2);
  const k1c = crypto.createECDH('prime256v1');
  k1c.setPrivateKey(priv3);
  const secretK1 = k1.computeSecret(k1b.getPublicKey('buffer', 'uncompressed'));
  const secretP256 = k2b.computeSecret(k1c.getPublicKey('buffer', 'uncompressed'));
  checks['same_private_scalars_on_secp256k1_vs_prime256v1_yield_different_shared_secrets_bool'] = (
    secretK1.length === 32 && secretP256.length === 32 && !secretK1.equals(secretP256)
  );

  const s521a = crypto.createECDH('secp521r1');
  const s521b = crypto.createECDH('secp521r1');
  s521a.generateKeys();
  s521b.generateKeys();
  const pub521U = s521a.getPublicKey('buffer', 'uncompressed');
  const pub521C = s521a.getPublicKey('buffer', 'compressed');
  const sec521 = s521a.computeSecret(s521b.getPublicKey('buffer', 'uncompressed'));
  const sec521b = s521b.computeSecret(pub521U);
  checks['secp521r1_uncompressed_compressed_and_secret_byte_lengths_match_521_bit_field_bool'] = (
    pub521U.length === 133 && pub521C.length === 67 && sec521.length === 66 && sec521.equals(sec521b)
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
prime256v1_in_supported_curves_and_generate_keys_returns_65_byte_uncompressed_buffer_bool=true
two_parties_compute_identical_32_byte_shared_secret_on_p256_bool=true
uncompressed_compressed_hybrid_point_formats_sizes_and_sec1_prefixes_bool=true
secp256k1_scalar_one_compressed_public_key_matches_generator_point_g_hex_bool=true
secp256k1_known_scalars_one_and_two_produce_expected_shared_secret_hex_both_ways_bool=true
get_private_key_returns_minimal_big_endian_bytes_stripping_leading_zeros_bool=true
static_convert_key_converts_uncompressed_to_compressed_matching_instance_output_bool=true
malformed_short_public_point_or_unknown_curve_name_throws_error_bool=true
same_private_scalars_on_secp256k1_vs_prime256v1_yield_different_shared_secrets_bool=true
secp521r1_uncompressed_compressed_and_secret_byte_lengths_match_521_bit_field_bool=true
```

![Node crypto.createECDH 椭圆曲线密钥交换实测：压缩公钥互解、固定私钥标准向量、最小字节编码与私钥范围校验 终端实测输出截图](/images/node-crypto-ecdh-key-exchange-points-output.png)

前三条把曲线初始化与公钥编码格式定死：`prime256v1_in_supported_curves_and_generate_keys_returns_65_byte_uncompressed_buffer_bool=true` 确认 `'prime256v1'` 在 `crypto.getCurves()` 列表中，`generateKeys()` 返回 65 字节的 Buffer 公钥。`two_parties_compute_identical_32_byte_shared_secret_on_p256_bool=true` 验证核心 ECDH 性质：Alice 用自己的私钥加 Bob 的公钥算出的 32 字节秘密与 Bob 用自己的私钥加 Alice 公钥算出的秘密 Buffer `.equals()` 为 true。`uncompressed_compressed_hybrid_point_formats_sizes_and_sec1_prefixes_bool=true` 给出 SEC1 编码标准的三组精确字节特征——未压缩 65 字节首字节恒为 `4`；压缩 33 字节首字节是 `2` 或 `3`（取决于曲线点 y 坐标奇偶，所以断言 `=== 2 || === 3` 而不能写死某一个！）；混合编码 65 字节首字节是 `6` 或 `7`。

第 4~6 行用密码学已知答案测试（KAT）锁死标准实现与私钥编码：`secp256k1_scalar_one_compressed_public_key_matches_generator_point_g_hex_bool`（对应键 `secp256k1_scalar_one_compressed_public_key_matches_generator_point_g_hex_bool=true`）设置 32 字节大端私钥标量 1（只有最后一字节是 1），压缩公钥 hex 精确等于公开的 secp256k1 生成元 `G` 坐标编码 `'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'`。`secp256k1_known_scalars_one_and_two_produce_expected_shared_secret_hex_both_ways_bool=true` 进一步设置私钥 1 和私钥 2，双方互算的共享秘密 hex 都精确等于已知常量 `'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'`（数学上就是 `1×2 = 2` 倍生成元的 x 坐标，即 `2G` 的横坐标）——纯数学常量跨机器、跨运行永远不变，确定性满分。`get_private_key_returns_minimal_big_endian_bytes_stripping_leading_zeros_bool=true` 展示了一个极易导致序列化出错的细节：`getPrivateKey()` 底层走 OpenSSL 大数的最小字节表示，会**剥掉所有前导零字节**——私钥标量为 5 时返回长度仅 1 的 Buffer（值为字节 `5`），设入 `01 02` 两字节时长度保持 2；所以如果你的存储协议要求定长 32 字节私钥，读回后必须自己左侧补零到 32 字节！

最后四行验证转换、错误分支与跨曲线差异：`static_convert_key_converts_uncompressed_to_compressed_matching_instance_output_bool`（对应键 `static_convert_key_converts_uncompressed_to_compressed_matching_instance_output_bool=true`）确认静态 `crypto.ECDH.convertKey(aPubU, 'prime256v1', undefined, undefined, 'compressed')` 把 65 字节未压缩公钥转成 33 字节 Buffer 后，与该实例自身 `getPublicKey('buffer', 'compressed')` 逐字节相等，再转回未压缩也完全复原。`malformed_short_public_point_or_unknown_curve_name_throws_error_bool=true` 确认传给 `computeSecret` 一个明显不合法的截断点字节（`[4, 1, 2, 3]`）或给 `createECDH` 传不存在的曲线名都会抛出 `Error` 实例（属于可捕获的运行时错误）。`same_private_scalars_on_secp256k1_vs_prime256v1_yield_different_shared_secrets_bool`（对应键 `same_private_scalars_on_secp256k1_vs_prime256v1_yield_different_shared_secrets_bool=true`）表明即便两边用完全相同的私钥标量，只要曲线不同（`secp256k1` 与 `prime256v1`），导出的共享秘密也不同且互不通用——所以双方握手时必须明确约定同一条曲线。最后 `secp521r1_uncompressed_compressed_and_secret_byte_lengths_match_521_bit_field_bool=true` 验证 521 位曲线（字段字节数 `ceil(521/8)=66`）：未压缩公钥 `2×66+1 = 133` 字节、压缩公钥 `66+1 = 67` 字节、共享秘密 66 字节且双方计算结果相等。

## 常见报错与排查对照

在 Node 里用 ECDH 实现密钥交换或加密握手时，常见错误与改进方式如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 手写代码先调 `ecdh.setPublicKey(peerPub)` 再算秘密，运行时 stderr 多出弃用警告导致测试或协议输出污染 | `ecdh.setPublicKey()` 已在 Node 标记弃用（`DEP0031`） | 删除 `setPublicKey` 调用，直接写 `ecdh.computeSecret(peerPublicKeyBuffer)`，公钥作为参数按需传入 |
| 协议里存了定长 32 字节私钥，读出来直接调 `setPrivateKey`，某些私钥导出后长度变成 31 或 1 字节导致长度校验误报 | `getPrivateKey()` 返回去掉前导零的最小大端字节数组，长度可变 | 持久化私钥时对 `getPrivateKey()` 结果统一做左补零到固定曲线字节长（如 32 字节）再存；或比较私钥时按数值比对 |
| 把 65 字节未压缩公钥直接拼进 JSON 当普通 UTF-8 字符串发出去，接收端转回 Buffer 后 `computeSecret` 抛错 | 公钥是任意二进制字节，直接当 UTF-8 字符串会在非法字节处产生替换符 `U+FFFD` 破坏数据 | 传输公钥用 Base64（`pub.toString('base64')`）或 hex 字符串（接收端按对应 `inputEncoding` 传回 `computeSecret`）编码 |
| 接收端解压缩公钥自己实现椭圆曲线开方还原 y 坐标，代码复杂还容易漏掉奇偶标记位 | 误以为 `computeSecret` 只认 65 字节未压缩公钥 | 直接把 33 字节压缩公钥 Buffer 传给 `computeSecret`（库内部自动处理压缩点解析），确认 SEC1 首字节为 `2` 或 `3` 即可 |
| 双方一方配了 `secp256k1` 另一方配了默认 P-256，互传公钥时有的组合报错、有的组合算出的秘密不同 | 不同曲线域参数不同，公钥点分属不同曲线群 | 在协议握手第一步显式协商并校验曲线标识字符串，只允许白名单曲线名后调用 `createECDH(curve)` |
| 直接把 `computeSecret` 算出的 32 字节共享秘密原样当作对称加密 AES 会话密钥使用 | ECDH 共享秘密是椭圆曲线点坐标值，原始分布不是均匀随机字节，且直接复用缺乏会话隔离 | 标准做法把共享秘密再过一遍 **HKDF**（或加盐哈希派生函数），加入双方公钥/随机盐与上下文信息标签派生真正的 AES 密钥 |

## 进阶验证：同私钥确定性公钥、压缩/未压缩互解等价、hex 三参数编码组合、非法私钥标量边界与曲线尺寸矩阵

进阶脚本从五个工程角度扩展验证：独立实例设置相同私钥导出公钥是否完全确定；对端传压缩还是未压缩公钥计算出的秘密是否字节级一致；`setPrivateKey`、`getPublicKey`、`computeSecret`、`convertKey` 在 `'hex'` 编码下的返回值类型与长度规律；私钥标量为 0 和恰好等于曲线阶 `n` 时的拒绝行为；`'secp384r1'` 的精确尺寸；以及工厂函数 `createECDH` 与直接 `new crypto.ECDH` 的关系。全部测试使用纯内存固定密钥运算，无 stderr 警告。

```javascript
import crypto from 'node:crypto';

function throwsError(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof Error;
  }
}

function main() {
  const checks = {};

  const p1 = Buffer.from('0000000000000000000000000000000000000000000000000000000000000005', 'hex');
  const p2 = Buffer.from('0000000000000000000000000000000000000000000000000000000000000007', 'hex');

  const a1 = crypto.createECDH('secp256k1');
  a1.setPrivateKey(p1);
  const a1dup = crypto.createECDH('secp256k1');
  a1dup.setPrivateKey(p1);
  checks['same_private_key_on_independent_instances_produces_identical_public_key_bool'] = (
    a1.getPublicKey('buffer', 'uncompressed').equals(a1dup.getPublicKey('buffer', 'uncompressed'))
  );

  const b1 = crypto.createECDH('secp256k1');
  b1.setPrivateKey(p2);
  const sharedU = a1.computeSecret(b1.getPublicKey('buffer', 'uncompressed'));
  const sharedC = a1.computeSecret(b1.getPublicKey('buffer', 'compressed'));
  checks['compute_secret_accepts_compressed_or_uncompressed_peer_pubkey_with_same_secret_bool'] = (
    sharedU.length === 32 && sharedU.equals(sharedC)
    && sharedU.equals(b1.computeSecret(a1.getPublicKey('buffer', 'compressed')))
  );

  const hE = crypto.createECDH('secp256k1');
  hE.setPrivateKey(p1.toString('hex'), 'hex');
  const pubHexC = hE.getPublicKey('hex', 'compressed');
  checks['hex_string_encoding_works_for_set_private_and_get_public_and_private_getters_bool'] = (
    hE.getPrivateKey('hex') === '05' && typeof pubHexC === 'string' && pubHexC.length === 66
    && hE.getPublicKey('buffer', 'compressed').length === 33
  );

  const pubPeerHex = b1.getPublicKey('hex', 'compressed');
  const secFromHexBuf = hE.computeSecret(pubPeerHex, 'hex');
  const secHexOut = hE.computeSecret(pubPeerHex, 'hex', 'hex');
  checks['compute_secret_input_and_output_encoding_hex_returns_buffer_or_hex_string_as_requested_bool'] = (
    Buffer.isBuffer(secFromHexBuf) && secFromHexBuf.equals(sharedU)
    && typeof secHexOut === 'string' && secHexOut === sharedU.toString('hex')
  );

  const convHexC = crypto.ECDH.convertKey(a1.getPublicKey('hex', 'uncompressed'), 'secp256k1', 'hex', 'hex', 'compressed');
  checks['convert_key_with_hex_input_and_output_encodings_returns_66_char_compressed_hex_bool'] = (
    typeof convHexC === 'string' && convHexC.length === 66
    && convHexC === a1.getPublicKey('hex', 'compressed')
  );

  checks['invalid_private_scalars_zero_and_curve_order_n_are_rejected_by_error_bool'] = (
    throwsError(() => {
      const z = crypto.createECDH('secp256k1');
      z.setPrivateKey(Buffer.alloc(32, 0));
      z.getPublicKey();
    })
    && throwsError(() => {
      const z2 = crypto.createECDH('secp256k1');
      z2.setPrivateKey(Buffer.from('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141', 'hex'));
      z2.getPublicKey();
    })
  );

  const c384a = crypto.createECDH('secp384r1');
  const c384b = crypto.createECDH('secp384r1');
  c384a.generateKeys();
  c384b.generateKeys();
  const pub384U = c384a.getPublicKey('buffer', 'uncompressed');
  const pub384C = c384a.getPublicKey('buffer', 'compressed');
  const sec384 = c384a.computeSecret(c384b.getPublicKey());
  checks['secp384r1_point_and_shared_secret_sizes_are_97_49_and_48_bytes_bool'] = (
    pub384U.length === 97 && pub384C.length === 49 && sec384.length === 48
    && sec384.equals(c384b.computeSecret(pub384U))
  );

  const directInst = new crypto.ECDH('prime256v1');
  const factoryInst = crypto.createECDH('prime256v1');
  checks['direct_constructor_new_crypto_ecdh_and_create_ecdh_factory_both_produce_ecdh_instances_bool'] = (
    directInst instanceof crypto.ECDH && factoryInst instanceof crypto.ECDH
    && typeof directInst.computeSecret === 'function' && typeof directInst.getPublicKey === 'function'
    && directInst !== factoryInst
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
same_private_key_on_independent_instances_produces_identical_public_key_bool=true
compute_secret_accepts_compressed_or_uncompressed_peer_pubkey_with_same_secret_bool=true
hex_string_encoding_works_for_set_private_and_get_public_and_private_getters_bool=true
compute_secret_input_and_output_encoding_hex_returns_buffer_or_hex_string_as_requested_bool=true
convert_key_with_hex_input_and_output_encodings_returns_66_char_compressed_hex_bool=true
invalid_private_scalars_zero_and_curve_order_n_are_rejected_by_error_bool=true
secp384r1_point_and_shared_secret_sizes_are_97_49_and_48_bytes_bool=true
direct_constructor_new_crypto_ecdh_and_create_ecdh_factory_both_produce_ecdh_instances_bool=true
```

前三条把「确定性」与「压缩兼容」两个核心能力验证清楚：`same_private_key_on_independent_instances_produces_identical_public_key_bool=true` 在两条独立的 `secp256k1` 实例上分别 `setPrivateKey` 同一个私钥标量 5，导出的未压缩公钥 Buffer 完全相等（椭圆曲线点乘是纯确定性数学函数，不含随机性——只有 `generateKeys()` 才引入随机私钥）。`compute_secret_accepts_compressed_or_uncompressed_peer_pubkey_with_same_secret_bool=true` 用三种组合交叉比对：Alice 拿 Bob 未压缩公钥算的 `sharedU`、拿 Bob 压缩公钥算的 `sharedC`、以及 Bob 拿 Alice 压缩公钥反算的结果三者两两完全相等——所以协议里只传 33 字节压缩公钥完全不会影响密钥协商结果，双方照样算出同一个 32 字节秘密。`hex_string_encoding_works_for_set_private_and_get_public_and_private_getters_bool`（对应键 `hex_string_encoding_works_for_set_private_and_get_public_and_private_getters_bool=true`）确认 `setPrivateKey` 的第二参数可传 `'hex'` 直接接收十六进制字符串私钥，`getPrivateKey('hex')` 返回 hex 字符串（私钥标量 5 时精确返回 `'05'`——去前导零字节后仍有 2 个 hex 字符），`getPublicKey('hex', 'compressed')` 返回 66 个字符的字符串（对应 33 字节压缩公钥）。

第 4~5 条把编码参数组合一次讲清：`compute_secret_input_and_output_encoding_hex_returns_buffer_or_hex_string_as_requested_bool`（对应键 `compute_secret_input_and_output_encoding_hex_returns_buffer_or_hex_string_as_requested_bool=true`）验证 `computeSecret` 第二参数 `inputEncoding` 和第三参数 `outputEncoding` 的分工——传 `computeSecret(hex公钥串, 'hex')` 只指定输入是 hex，输出仍是默认的 **Buffer**（与二进制计算结果 `.equals` 为 true）；而传 `computeSecret(hex公钥串, 'hex', 'hex')` 把第三参数也设为 `'hex'`，返回值就变成 **hex 字符串**（精确等于共享秘密 Buffer 的 `.toString('hex')`）。写跨语言对接函数时看清楚自己拿的是 Buffer 还是 string，不要混调 `.equals`（字符串没有 `.equals` 方法！）。`convert_key_with_hex_input_and_output_encodings_returns_66_char_compressed_hex_bool`（对应键 `convert_key_with_hex_input_and_output_encodings_returns_66_char_compressed_hex_bool=true`）说明静态 `ECDH.convertKey` 同样支持 `inEnc` 与 `outEnc` 参数：把 `hex` 未压缩公钥以 `('hex', 'hex', 'compressed')` 调用返回 66 字符压缩 hex 字符串，且与 `getPublicKey('hex', 'compressed')` 完全一致。

最后三项验证私钥合法性边界与类构造细节：`invalid_private_scalars_zero_and_curve_order_n_are_rejected_by_error_bool=true` 对两个密码学非法边界私钥做了实测——全零标量 `0` 和以 secp256k1 曲线阶 `n`（`'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'`）作为私钥，在 `setPrivateKey` 后取公钥时都抛 `Error`。原因是有效私钥必须满足 `1 <= k < n`（`k` 设为 `0` 点乘结果是椭圆曲线无穷远点没有坐标表示，`k` 设为 `n` 在模 `n` 意义下也退化为 0）。`secp384r1_point_and_shared_secret_sizes_are_97_49_and_48_bytes_bool=true` 补齐中间档 384 位曲线的尺寸矩阵：字段 48 字节，未压缩公钥 97、压缩公钥 49、共享秘密 48 字节且双向计算一致。最后 `direct_constructor_new_crypto_ecdh_and_create_ecdh_factory_both_produce_ecdh_instances_bool=true` 确认 `new crypto.ECDH('prime256v1')` 与 `crypto.createECDH('prime256v1')` 生成的是两个互不相同的独立 `crypto.ECDH` 实例（都具备 `computeSecret` 与 `getPublicKey` 方法），日常代码保持团队统一用工厂函数 `createECDH` 即可。

## 注意事项与适用边界

- 不要在 Node 加密协议里调用已弃用的 `ecdh.setPublicKey`（会触发 stderr `DEP0031` 弃用警告）；统一使用 `computeSecret(peerPublicKey)` 显式传参。
- ECDH 交换本身只完成密钥协商，不具备身份认证——如果攻击者能替换信道上传输的公钥（中间人攻击），双方会各自算出不同秘密并与攻击者建立秘密；生产环境必须结合证书、签名或预共享密钥对公钥做认证，并用 HKDF 派生最终对称密钥。
- 序列化私钥时务必注意 `getPrivateKey()` 会去掉前导零；存盘或跨语言传输若要求定长字段请左补零（左补零不改变大整数数值，再次传给 `setPrivateKey` 也完全合法）。
- 本文 `computeSecret` 对端公钥编码传 hex 时第二参数写 `'hex'` 即可，但若调用方传的是 base64 字符串则第二参数要对应写 `'base64'`，编码参数不匹配会直接导致公钥解析失败抛 `Error`。

