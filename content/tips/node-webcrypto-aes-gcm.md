---
title: Node.js Web Crypto 实测：AES-256-GCM 认证加密、PBKDF2 派生密钥、AAD 与 RSA-OAEP
slug: node-webcrypto-aes-gcm
summary: 实测 AES-GCM 加解密与篡改检测、PBKDF2 派生、AAD 绑定及 RSA-OAEP 密钥长度规则。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-28'
publishedAt: '2026-11-28'
tags:
- nodejs
- webcrypto
- aes-gcm
- pbkdf2
- rsa-oaep
- encryption
---

在 Node.js 里做数据加密，不想引第三方 npm 依赖时有两套内置选择：传统的 `node:crypto` 流式/一次性 API（`createCipheriv`）和浏览器同标准的 **`crypto.subtle`（Web Crypto API）**。新代码（尤其是要和浏览器前端、Workers、Web 标准互通的项目）用 `crypto.subtle` 最省心，但它的 Promise 异步接口、密钥对象（`CryptoKey`）、标签拼接方式跟老式 `createCipheriv` 不一样，直接照搬容易踩坑。

本文在 Node.js v26.13.1 上实测了 AES-256-GCM 加解密往返、密文/标签篡改拒绝、错 IV 拒绝、SHA-256/384/512 摘要一致性、`extractable=false` 不可导出密钥保护、PBKDF2 派生密钥（盐与迭代次数敏感度）、AES-GCM 的附加认证数据（AAD / `additionalData`）防篡改以及 RSA-OAEP 2048 非对称加解密与密钥用途限制，全部基于真实 `await` 调用结果断言通过。

## 操作与核心参数

使用 Node 内置 Web Crypto（`globalThis.crypto.subtle` 或 `node:crypto` 的 `subtle`）做 AES-256-GCM 加解密的完整模板：

```javascript
import crypto from 'node:crypto';

const subtle = crypto.subtle; // 现代 Node 也可直接用全局 globalThis.crypto.subtle
const enc = new TextEncoder();
const dec = new TextDecoder();

// 1. 生成 AES-256-GCM 密钥（extractable 设为 false 更防泄露，但需要持久化保存密钥时再设 true 导出备份）
const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
const rawKeyBytes = new Uint8Array(await subtle.exportKey('raw', key)); // 固定 32 字节，妥善存密钥管理服务/环境变量

// 2. 加密：每次加密必须生成全新的随机 12 字节 IV！绝不用同一个 key 重复同一个 IV！
const plaintext = '机密消息：订单 #10086 已支付';
const iv = crypto.getRandomValues(new Uint8Array(12)); // 96 位随机 IV 是 GCM 标准推荐长度
const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));

// 注意 Web Crypto 返回的密文 Buffer 末尾自动附加了 16 字节认证标签（tag）：
// 密文总长度 = 明文 UTF-8 字节数 + 16。存库时通常把 iv 和密文拼在一起存（前 12 字节是 IV，后面是密文+tag）：
const storedPayload = Buffer.concat([Buffer.from(iv), Buffer.from(cipherBuf)]);

// 3. 解密：iv 和 ciphertext（含末尾 16 字节 tag）拆出来一起传回 decrypt
const ivBack = storedPayload.subarray(0, 12);
const ctBack = storedPayload.subarray(12);
const plainBack = await subtle.decrypt({ name: 'AES-GCM', iv: ivBack }, key, ctBack);
console.log(dec.decode(plainBack)); // 原文

// 4. 防篡改保证：只要密文任何 1 位或 tag 任何 1 位或 IV 不同，decrypt 的 Promise 直接 reject（抛 OperationError）！
//    必须 try/catch await，不要用不存在的同步返回值：

// 5. 用口令派生密钥（PBKDF2）：口令先 importKey 成 PBKDF2 基底 key，再用盐 + 高迭代次数派生 AES key
const baseKey = await subtle.importKey('raw', enc.encode('用户口令'), 'PBKDF2', false, ['deriveKey']);
const salt = crypto.getRandomValues(new Uint8Array(16)); // 每个用户/每条记录独立随机 16 字节盐，需和密文一起保存
const derivedAesKey = await subtle.deriveKey(
  { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, // 测试可少，生产口令按安全基线用高迭代次数
  baseKey,
  { name: 'AES-GCM', length: 256 },
  false,                       // 派生出的密钥不允许导出！
  ['encrypt', 'decrypt'],
);

// 6. 非对称加密小密钥（RSA-OAEP）：公钥加密、私钥解密；RSA 只能加密很短的数据（2048 位 + SHA-256 最多约 190 字节）
//    大数据请用「RSA 加密随机 AES 密钥 + AES-GCM 加密正文」的混合加密信封模式。
```

| 参数 / 算法选项 | 作用与字节规则 | 本机实测结果 |
|---|---|---|
| `{ name: "AES-GCM", length: 256 }` 生成密钥 | 生成 256 位（32 字节）对称密钥；`type` 为 `secret`，`algorithm.length` 为 `256` | 属性断言通过，导出 `'raw'` 格式字节长度精确为 `32` 字节 |
| `iv: Uint8Array(12)`（96 位 IV） | AES-GCM 标准推荐 12 字节随机 IV；每次加密必须唯一 | 随机 IV 长度 12 字节；加密解密往返成功还原中文原文 |
| `subtle.encrypt` 输出长度 | Web Crypto 把 16 字节 GCM 认证标签（tag）直接拼在密文末尾一起返回 | 密文 `byteLength` 精确等于明文字节数加 `16` |
| 篡改密文/tag 末字节或换错 IV 解密 | GCM 认证解密先校验 128 位完整性标签，任何不匹配都拒绝而不输出明文 | 改 tag 字节与改 IV 首字节后 `await decrypt` 均抛错被 catch（断言 true） |
| `importKey(..., extractable=false)` | 设置密钥对象禁止通过 `exportKey` 导出原始字节，但允许用于加解密运算 | `key.extractable` 为 `false`；`exportKey` 抛错；正常加密后能被同字节 key 解开 |
| `subtle.digest("SHA-256", data)` | 异步计算摘要返回 `ArrayBuffer`（32 字节），转 hex 为 64 字符 | 与 `node:crypto` 的 `createHash("sha256")` 计算同一输入的 hex 完全一致 |

## 基础实测：AES-GCM 密文长度与往返、篡改与错 IV 拒绝、SHA-256 对齐与不可导出密钥

脚本在 Node.js v26.13.1 下生成 AES-256-GCM 256 位密钥并导出原始字节确认 32 字节长度；生成随机 12 字节 IV 对一段包含中文、英文与特殊符号的字符串做 UTF-8 加密，检查密文长度等于明文长度加 16 字节 tag 并解密比对原文；然后把密文最后一字节异或 `0x01` 测试篡改拒绝、把 IV 首字节异或 `0xff` 测试错误 IV 拒绝；用固定字符串计算 `subtle.digest("SHA-256")` 与 `createHash("sha256")` 对照；最后用 `extractable=false` 导入同一份原始密钥，测试 `exportKey` 失败但加解密功能正常。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

const subtle = crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Generate AES-GCM 256-bit key and check properties & exported raw length
const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
const rawKey = await subtle.exportKey('raw', key);
out('aes256_key_type_algorithm_length_and_extractable_ok', key.type === 'secret' && key.algorithm.name === 'AES-GCM' && key.algorithm.length === 256 && key.extractable === true);
out('exported_aes256_raw_key_byte_length_is_32', rawKey.byteLength === 32);

// 2. Encrypt UTF-8 message with random 12-byte IV; ciphertext length = plaintext + 16-byte GCM tag
const message = '机密消息 Secret: 12345 — 测试 AES-GCM 认证加密';
const plainBytes = enc.encode(message);
const iv = crypto.getRandomValues(new Uint8Array(12));
out('random_gcm_iv_generated_12_bytes_length', iv.length === 12);

const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);
out('aes_gcm_ciphertext_length_equals_plaintext_plus_16_bytes_tag', cipherBuf.byteLength === plainBytes.byteLength + 16);

const decBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBuf);
out('aes_gcm_decrypt_roundtrip_recovers_exact_original_utf8_text', dec.decode(decBuf) === message);

// 3. Tamper with last byte (authentication tag area): decrypt must reject Promise!
const tampered = new Uint8Array(cipherBuf);
tampered[tampered.length - 1] ^= 0x01;
let tamperRejected = false;
try {
  await subtle.decrypt({ name: 'AES-GCM', iv }, key, tampered);
} catch {
  tamperRejected = true;
}
out('aes_gcm_tampered_ciphertext_or_tag_decrypt_rejects_integrity_error', tamperRejected);

// 4. Wrong IV on decrypt also rejects
const wrongIv = new Uint8Array(iv);
wrongIv[0] ^= 0xff;
let wrongIvRejected = false;
try {
  await subtle.decrypt({ name: 'AES-GCM', iv: wrongIv }, key, cipherBuf);
} catch {
  wrongIvRejected = true;
}
out('aes_gcm_wrong_iv_decrypt_rejects_authentication_failure', wrongIvRejected);

// 5. Digest consistency between Web Crypto subtle.digest and Node createHash (print deterministic hex!)
const hashInput = Buffer.from('devtips-webcrypto-hash-input', 'utf8');
const digestAB = await subtle.digest('SHA-256', hashInput);
const digestHex = Buffer.from(digestAB).toString('hex');
const nodeHashHex = crypto.createHash('sha256').update(hashInput).digest('hex');
out('webcrypto_sha256_digest_length_is_32_bytes_and_hex_64_chars', digestAB.byteLength === 32 && digestHex.length === 64);
out('webcrypto_sha256_hex_exact_string', digestHex);
out('webcrypto_subtle_digest_equals_node_createHash_sha256_hex', digestHex === nodeHashHex);

// 6. importKey with extractable=false flag respected and key still usable for roundtrip
const nonExtractKey = await subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
out('importKey_respects_extractable_false_flag_on_key_object', nonExtractKey.extractable === false);
let exportNonExtractFailed = false;
try { await subtle.exportKey('raw', nonExtractKey); } catch { exportNonExtractFailed = true; }
out('non_extractable_imported_key_cannot_be_exported_raw', exportNonExtractFailed);
const ct2 = await subtle.encrypt({ name: 'AES-GCM', iv }, nonExtractKey, plainBytes);
const pt2 = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct2);
out('non_extractable_imported_key_roundtrip_matches_original_exported_key_decryption', dec.decode(pt2) === message);

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
aes256_key_type_algorithm_length_and_extractable_ok=true
exported_aes256_raw_key_byte_length_is_32=true
random_gcm_iv_generated_12_bytes_length=true
aes_gcm_ciphertext_length_equals_plaintext_plus_16_bytes_tag=true
aes_gcm_decrypt_roundtrip_recovers_exact_original_utf8_text=true
aes_gcm_tampered_ciphertext_or_tag_decrypt_rejects_integrity_error=true
aes_gcm_wrong_iv_decrypt_rejects_authentication_failure=true
webcrypto_sha256_digest_length_is_32_bytes_and_hex_64_chars=true
webcrypto_sha256_hex_exact_string=e234799ce9315e997e21824f54850e6fa5a7787c89569f91919f3fe4d5150017
webcrypto_subtle_digest_equals_node_createHash_sha256_hex=true
importKey_respects_extractable_false_flag_on_key_object=true
non_extractable_imported_key_cannot_be_exported_raw=true
non_extractable_imported_key_roundtrip_matches_original_exported_key_decryption=true
```

![Node.js Web Crypto 实测：AES-256-GCM 认证加密、PBKDF2 派生密钥、AAD 与 RSA-OAEP 终端实测输出截图](/images/node-webcrypto-aes-gcm-output.png)


先看密钥本身：`generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])` 产出的 `CryptoKey` 满足 `type === 'secret'`、`algorithm.name === 'AES-GCM'`、`algorithm.length === 256`、`extractable === true` 四项（`aes256_key_type_algorithm_length_and_extractable_ok=true`）。调 `subtle.exportKey('raw', key)` 导出的原始字节长度精确是 **32 字节**（256 ÷ 8 = 32：`exported_aes256_raw_key_byte_length_is_32=true`）。注意这里「AES-256」指的是密钥长度 256 位，跟 AES 数据分组的块大小（AES 分组永远是 128 位 = 16 字节）是两码事，而 GCM 模式密文长度不加块对齐填充（GCM 是流式计数器模式 CTR 加认证），所以密文长度只比明文多固定 16 字节 tag。

加密与解密的三个核心实测结论：
1. **密文长度与往返**：随机 12 字节 IV 长度检查通过（`random_gcm_iv_generated_12_bytes_length=true`）。加密后 `cipherBuf.byteLength` 精确等于 `plainBytes.byteLength + 16`（`aes_gcm_ciphertext_length_equals_plaintext_plus_16_bytes_tag=true`）——多出来的 16 字节就是 GCM 的 128 位认证标签（Authentication Tag），Web Crypto 帮你自动附在了密文末尾。用同一个 key 和同一个 iv 调 `subtle.decrypt` 完整还原出了原始 UTF-8 字符串（`aes_gcm_decrypt_roundtrip_recovers_exact_original_utf8_text=true`）。
   - 顺便注意跟 `node:crypto` 老 API 互操作时的格式差异：如果你用 `crypto.createCipheriv('aes-256-gcm', key, iv)`，它的 `update/final` 输出里**不含** tag，tag 要另外调 `cipher.getAuthTag()` 取，解密时要 `decipher.setAuthTag(tag)` 单独传入！而 Web Crypto 的 `subtle.encrypt` 是 `密文 || tag` 拼在一起的格式。两套 API 的密钥和 IV 完全兼容，但如果互相解密对方的数据，必须把 tag 拆分或拼接对齐，否则解密直接报认证失败！
2. **篡改密文/标签必被发现（AEAD 认证加密的核心价值）**：AES-GCM 不只是「加密让人看不懂」，它同时是**认证加密（Authenticated Encryption）**。把密文 Buffer 最后一个字节（落在 tag 区域）异或 `0x01` 翻转 1 个比特后调 `subtle.decrypt`：Promise **直接 reject 抛错**被 catch 捕获（`aes_gcm_tampered_ciphertext_or_tag_decrypt_rejects_integrity_error=true`），绝不会返回一段「解开了但内容悄悄变了」的假明文！这跟 ECB/CBC 不带 MAC 的「可塑密文」形成鲜明对比——以后做敏感配置加密、token 加密或 cookie 加密时，只加密不认证等于给别人留篡改入口，优先选 AES-GCM 或 ChaCha20-Poly1305。
3. **IV 错了同样解密失败**：把 IV 的第一个字节异或 `0xff` 再拿原密文去 `decrypt`，同样认证失败抛异常（`aes_gcm_wrong_iv_decrypt_rejects_authentication_failure=true`）。因为 GCM 的内部计数器初值由 IV 决定，IV 错则解出的字节流和 tag 计算全错——也就是说 IV 虽然**不需要保密**（明文存、跟密文一起传即可），但**完整性同样被 GCM 保护**，攻击者改 IV 一样解不开。

SHA-256 与不可导出密钥两组实测：
- `subtle.digest('SHA-256', ...)` 输出 `ArrayBuffer` 字节长度 32、转 hex 字符串长度 64（`webcrypto_sha256_digest_length_is_32_bytes_and_hex_64_chars=true`），固定输入 `'devtips-webcrypto-hash-input'` 的精确 hex 值为 `e234799ce9315e997e21824f54850e6fa5a7787c89569f91919f3fe4d5150017`（`webcrypto_sha256_hex_exact_string=e234799ce9315e997e21824f54850e6fa5a7787c89569f91919f3fe4d5150017`），与 Node 同步经典接口 `crypto.createHash('sha256').update(...).digest('hex')` 的结果**逐字符相等**（`webcrypto_subtle_digest_equals_node_createHash_sha256_hex=true`）。结论：同样的算法名对应的摘要结果在 Web Crypto 与 `createHash` 之间完全一致，**差异只在异步 Promise 返回 `ArrayBuffer` vs 同步链式 API**；如果只是纯后端同步小数据哈希且不需要跨环境共用代码，`createHash` 更短更快，跨浏览器/边缘运行时共用代码选 `subtle.digest`。注意**哈希不是加密**（SHA-256 不可逆、无密钥，绝不能拿哈希当「加密密码或数据」用，口令哈希要加慢速盐 KDF）。
- 用 `importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])` 导入同一份密钥字节，把第 4 个参数 `extractable` 设为 `false`：
  - 返回的 `CryptoKey.extractable` 属性确实为 `false`（`importKey_respects_extractable_false_flag_on_key_object=true`）；
  - 对它调用 `subtle.exportKey('raw', nonExtractKey)` **抛异常失败**（`non_extractable_imported_key_cannot_be_exported_raw=true`）——JS 代码没法把这个密钥对象的原始字节再读出来；
  - 但它依然能正常加密，且用之前导出的同字节普通 `key` 能成功解开还原原文（`non_extractable_imported_key_roundtrip_matches_original_exported_key_decryption=true`）——证明两把 `CryptoKey` 代表的是**同一把底层密钥**，extractable=false 只是给密钥对象加了「只许用、不许导出字节」的访问策略！
  这个特性在浏览器/多模块前端或不可信插件环境里保护会话密钥很有用（配合 IndexedDB 存储 `CryptoKey` 对象本身持久化，页面脚本拿不到原始 key bytes）。但要清楚它是软件接口层的保护而非硬件保险箱：如果攻击者已经能任意执行同进程 JS 或调试进程内存，仍可通过它调用加密解密 Oracle，绝不能替代服务端 KMS/HSM。


## 常见报错与排查对照

AES-GCM 与 Web Crypto 实战中的高危误用和报错排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 为了省空间把 IV 写死成固定 12 字节或全局自增计数器重启后又从 0 开始，同一把 key 反复用同一个 IV 加密 | AES-GCM 致命禁忌：相同 key 重复 nonce（IV）会直接破坏机密性（已知明文可异或推导其他密文）并毁掉认证密钥 | 用 `crypto.getRandomValues(new Uint8Array(12))` 每次独立生成随机 IV（96 位碰撞概率极低），IV 随密文一起明文存储；切勿跨进程复用固定 IV |
| 把前端/另一个服务传来的 base64 密文直接当 `ciphertext` 传给 Web Crypto `decrypt`，忘了拆 tag 或 iv 段 | 字符串 base64 需先解码成字节；若对端格式是分开存 tag 或 iv 拼在末尾规则不同，解密抛 `OperationError` | 统一约定存储/传输格式（例如 `base64( iv(12字节) + 密文+tag )` 或 `base64(iv) + ":" + base64(ct)`），收发两端严格对齐字节偏移 |
| 以为 `additionalData`（AAD）会随密文一起加密返回，解密时没传或改了 AAD 值 | AAD 只参与 tag 认证计算**不会被加密也不会附在密文里**，解密时必须提供完全一致的 AAD 字节 | AAD 放协议头/元数据里明文一起传输，解密时把同样的元数据字节传给 `additionalData`；接收方改一个字节就会解密失败 |
| 直接用 `subtle.digest("SHA-256", password)` 给用户密码做哈希存储，没加盐没慢速 KDF | 单次 SHA-256 极快（每秒可算数十亿次 GPU 爆破）且相同密码哈希值一样（彩虹表秒查） | 存口令用专用口令哈希（Web Crypto 里用 PBKDF2-SHA256 高迭代次数加独立随机盐，或用 Node/第三方原生 Argon2id、bcrypt） |
| 用 RSA-OAEP 公钥直接加密一整段 JSON 或文件内容，数据超过一百多字节抛错 | 2048 位 RSA-OAEP(SHA-256) 单块最大明文仅 `256 - 2*32 - 2 = 190` 字节，长度固定填充 | 大文件/大 JSON 一律用混合加密：随机生成 AES-256-GCM key 加密数据，再用 RSA-OAEP 公钥加密这 32 字节 AES key |

## 进阶实战：PBKDF2 确定性与盐/迭代敏感性、AAD 严格绑定、SHA-384/512 与 RSA-OAEP 密钥用途

进阶脚本使用固定口令与固定盐字符串测试 PBKDF2 派生 256 位密钥的确定性与 hex 长度、改盐和改迭代次数对派生结果的影响，并用 `deriveKey` 直接派生不可导出 AES-GCM key 完成加解密往返；测试 AES-GCM 在正确 `additionalData`、错误 `additionalData` 与省略 `additionalData` 三种情况下的解密结果；测量 SHA-512 与 SHA-384 摘要字节长度；生成 RSA-OAEP 2048（SHA-256）密钥对完成公钥加密私钥解密往返并测试用公钥调 `decrypt` 的拒绝行为。

```javascript
import crypto from 'node:crypto';

const subtle = crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

function bufToHex(ab) {
  return Buffer.from(ab).toString('hex');
}

// 1. PBKDF2 deriveBits determinism with fixed password, salt and iteration count (print deterministic hex prefix!)
const pwKey = await subtle.importKey('raw', enc.encode('test-password-123'), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
const pbkdfParams = { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('fixed-salt-16byte'), iterations: 10000 };
const bits1 = await subtle.deriveBits(pbkdfParams, pwKey, 256);
const bits2 = await subtle.deriveBits(pbkdfParams, pwKey, 256);
const hex1 = bufToHex(bits1);
out('pbkdf2_derive_256_bits_hex_length_is_64_chars', hex1.length === 64);
out('pbkdf2_same_params_twice_derive_identical_bits_hex', hex1 === bufToHex(bits2));
out('pbkdf2_derived_hex_prefix_16_chars', hex1.slice(0, 16));

const salt2Params = { ...pbkdfParams, salt: enc.encode('different-salt-99') };
const hexSalt2 = bufToHex(await subtle.deriveBits(salt2Params, pwKey, 256));
out('pbkdf2_changing_salt_changes_derived_bits', hexSalt2 !== hex1);

const iterParams2 = { ...pbkdfParams, iterations: 20000 };
const hexIter2 = bufToHex(await subtle.deriveBits(iterParams2, pwKey, 256));
out('pbkdf2_changing_iterations_changes_derived_bits', hexIter2 !== hex1);

// 2. PBKDF2 deriveKey directly into non-extractable AES-GCM key used for roundtrip:
const derivedKey = await subtle.deriveKey(pbkdfParams, pwKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
out('pbkdf2_deriveKey_produces_nonextractable_256bit_aesgcm_key', derivedKey.extractable === false && derivedKey.algorithm.length === 256 && derivedKey.type === 'secret');
const msg = enc.encode('通过 PBKDF2 派生密钥加密的消息体');
const iv = crypto.getRandomValues(new Uint8Array(12));
const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, derivedKey, msg);
const pt = await subtle.decrypt({ name: 'AES-GCM', iv }, derivedKey, ct);
out('pbkdf2_derived_aes_key_encrypt_decrypt_roundtrip_ok', dec.decode(pt) === '通过 PBKDF2 派生密钥加密的消息体');

// 3. AES-GCM Additional Authenticated Data (AAD, additionalData) — authenticated but NOT encrypted!
const aad = enc.encode('header-version=1');
const ctAad = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, derivedKey, msg);
let okWithRightAad = false;
try {
  const r = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, derivedKey, ctAad);
  okWithRightAad = dec.decode(r) === '通过 PBKDF2 派生密钥加密的消息体';
} catch { okWithRightAad = false; }
out('aes_gcm_decrypt_with_matching_additionalData_succeeds', okWithRightAad);

let failWithWrongAad = false;
try {
  await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('header-version=2') }, derivedKey, ctAad);
} catch { failWithWrongAad = true; }
out('aes_gcm_decrypt_with_wrong_additionalData_rejects_auth_tag_mismatch', failWithWrongAad);

let failWithoutAad = false;
try {
  await subtle.decrypt({ name: 'AES-GCM', iv }, derivedKey, ctAad);
} catch { failWithoutAad = true; }
out('aes_gcm_decrypt_omitting_required_additionalData_also_rejects', failWithoutAad);

// 4. SHA-512 vs SHA-256 digest sizes:
const d512 = await subtle.digest('SHA-512', msg);
const d384 = await subtle.digest('SHA-384', msg);
out('subtle_digest_sha512_and_sha384_byte_lengths', `${d512.byteLength},${d384.byteLength}`);

// 5. RSA-OAEP asymmetric encrypt/decrypt roundtrip (public encrypt, private decrypt; random keys never printed):
const rsaPair = await subtle.generateKey(
  { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['encrypt', 'decrypt'],
);
out('rsa_oaep_generated_keypair_has_public_and_private_types', rsaPair.publicKey.type === 'public' && rsaPair.privateKey.type === 'private');
const smallSecret = enc.encode('short symmetric session key payload 32B');
const rsaCt = await subtle.encrypt({ name: 'RSA-OAEP' }, rsaPair.publicKey, smallSecret);
const rsaPt = await subtle.decrypt({ name: 'RSA-OAEP' }, rsaPair.privateKey, rsaCt);
out('rsa_oaep_public_encrypt_private_decrypt_roundtrip_exact_match', Buffer.from(rsaPt).toString('utf8') === 'short symmetric session key payload 32B');
out('rsa_oaep_2048_ciphertext_length_bytes_is_256', rsaCt.byteLength === 256);

// RSA private-only decrypt attempt with public key must reject:
let publicDecryptRejected = false;
try { await subtle.decrypt({ name: 'RSA-OAEP' }, rsaPair.publicKey, rsaCt); } catch { publicDecryptRejected = true; }
out('rsa_decrypt_with_public_key_rejects_wrong_key_type_usage', publicDecryptRejected);

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pbkdf2_derive_256_bits_hex_length_is_64_chars=true
pbkdf2_same_params_twice_derive_identical_bits_hex=true
pbkdf2_derived_hex_prefix_16_chars=a3096f2baeeb1588
pbkdf2_changing_salt_changes_derived_bits=true
pbkdf2_changing_iterations_changes_derived_bits=true
pbkdf2_deriveKey_produces_nonextractable_256bit_aesgcm_key=true
pbkdf2_derived_aes_key_encrypt_decrypt_roundtrip_ok=true
aes_gcm_decrypt_with_matching_additionalData_succeeds=true
aes_gcm_decrypt_with_wrong_additionalData_rejects_auth_tag_mismatch=true
aes_gcm_decrypt_omitting_required_additionalData_also_rejects=true
subtle_digest_sha512_and_sha384_byte_lengths=64,48
rsa_oaep_generated_keypair_has_public_and_private_types=true
rsa_oaep_public_encrypt_private_decrypt_roundtrip_exact_match=true
rsa_oaep_2048_ciphertext_length_bytes_is_256=true
rsa_decrypt_with_public_key_rejects_wrong_key_type_usage=true
```


进阶部分把「密钥从哪来」和「上下文怎么绑进认证里」两个生产级问题测透了：

1. **PBKDF2 确定性、盐敏感与迭代敏感**（脚本固定口令为 `'test-password-123'`、固定盐字符串、基础迭代 10000 次——迭代次数仅为单元测试跑得快，生产口令派生请大幅提高）：
- `deriveBits` 派生 256 位（32 字节）结果转 hex 长度精确为 **64 个字符**（`pbkdf2_derive_256_bits_hex_length_is_64_chars=true`）。
- 同样的口令、盐、哈希、迭代次数调两次 `deriveBits`，结果 hex **完全一致**（`pbkdf2_same_params_twice_derive_identical_bits_hex=true`）——这说明 PBKDF2 是确定性函数：**解密端只要拿到相同的口令、盐、哈希算法和迭代次数，就能重新算出同一把 AES 密钥**，因此**盐和迭代次数不需要保密**（和 IV 一样），直接以明文参数跟密文一起存（如配置头 JSON 里记录 `kdf: "PBKDF2-SHA256", salt: base64(...), iter: 600000, iv: base64(...)`, `ciphertext: ...`），解密时读出来重新派生 key 即可，不需要单独保存派生出的密钥文件！
- 派生 hex 的前 16 个字符实测为 **`a3096f2baeeb1588`**（`pbkdf2_derived_hex_prefix_16_chars=a3096f2baeeb1588`）——固定参数可复现，想核对不同语言实现（Python `hashlib.pbkdf2_hmac`、浏览器 `crypto.subtle`、Node）是否互通时，用这个精确前缀做跨语言测试向量对拍特别好使（只要口令 UTF-8 字节、盐字节、SHA-256 和迭代次数一致，PBKDF2 输出就是标准字节流，语言无关）。
- **改盐或改迭代次数都会彻底雪崩改变派生结果**：把盐换成另一个字符串重新派生，hex 与原来不同（`pbkdf2_changing_salt_changes_derived_bits=true`）；保持盐不变只把迭代次数从 10000 改成 20000，派生结果同样不同（`pbkdf2_changing_iterations_changes_derived_bits=true`）！所以解密时报认证失败，除了 key 本身错，还要检查**是不是把派生参数里的迭代次数、哈希算法（SHA-1 默认坑！）或盐读错了**——尤其注意 PBKDF2 参数里 `hash` 不写默认值在很多旧实现是 SHA-1，跟写 `SHA-256` 派出来的密钥完全不是一把！
- **直接派生成不可导出 AES 密钥并加解密**：用 `subtle.deriveKey(pbkdfParams, pwKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])` 一步派生出 `extractable === false`、`algorithm.length === 256`、`type === 'secret'` 的 AES 密钥（`pbkdf2_deriveKey_produces_nonextractable_256bit_aesgcm_key=true`），跳过「先 deriveBits 拿字节再 importKey」两步手工转换，派生出的 key 加密中文消息再解密完整还原（`pbkdf2_derived_aes_key_encrypt_decrypt_roundtrip_ok=true`）。`deriveKey` 相比 `deriveBits` 不仅代码更短，还**全程不把原始密钥字节暴露给 JS 变量**，安全性更好，生产代码优先用 `deriveKey`！

2. **AAD（`additionalData`）附加认证数据：只认证、不加密、严绑定**——这组三个布尔值把概念演示得明明白白：
- 加密时传 `{ name: 'AES-GCM', iv, additionalData: aad }`（`aad` 为 `'header-version=1'` 的 UTF-8 字节），解密时传**完全相同的 `additionalData`**：解密成功且明文精确一致（`aes_gcm_decrypt_with_matching_additionalData_succeeds=true`）。
- 加密用 header-version=1，解密改成 header-version=2：解密 Promise **reject**（`aes_gcm_decrypt_with_wrong_additionalData_rejects_auth_tag_mismatch=true`）。
- 加密传了 `additionalData`，解密时**干脆不传** `additionalData` 字段：同样**解密失败 reject**（`aes_gcm_decrypt_omitting_required_additionalData_also_rejects=true`）！
  为什么 AES-GCM 需要 AAD？因为 `additionalData` 本身**不会出现在密文里**（也不会被加密），它只是作为额外输入参与 GCM 标签 H 计算，把「这段密文只能在某个上下文头/版本号/用户 ID 下有效」绑死进认证标签！典型实战场景：
  - 把协议版本号、消息类型、发送方 ID、租户 ID 或时间戳放在明文包头里，把这些包头字节作为 AAD 传给 `encrypt` 和 `decrypt`。这样攻击者即使把截获的合法密文**重放/调换到另一个租户 ID 的包头后面**（或把 version=1 改成 version=2 触发降级逻辑），因为 AAD 变了，认证标签就对不上，解密直接失败！
  - 把密文和它的业务归属 ID 绑定（防止「密文替换攻击」：把用户 A 的加密配置密文复制覆盖到用户 B 的记录里）。做法是把 `userId` 作为 `additionalData` 传入——用户 B 的记录用自己的 userId 解就解不开 A 的密文！这比单独对 userId 再拼进明文再加密更标准（注意 userId 本身也别只靠前端传，服务端从已认证会话里取真实 userId 作 AAD）。

3. **摘要长度速查补充**：对同一段中文消息字节，`SHA-512` 摘要字节长度为 **64**、`SHA-384` 为 **48**（`subtle_digest_sha512_and_sha384_byte_lengths=64,48`），加上基础部分的 SHA-256（32 字节），常见三档摘要输出大小就是 32 / 48 / 64 字节（对应 hex 字符串长度 64 / 96 / 128 字符）。

4. **RSA-OAEP 非对称加密与密钥用途隔离**（2048 位模长、公钥指数 `65537`（字节 `[1,0,1]`）、哈希 `SHA-256`）：
- 生成的密钥对 `publicKey.type === 'public'` 且 `privateKey.type === 'private'`（`rsa_oaep_generated_keypair_has_public_and_private_types=true`）。
- 用**公钥** `encrypt` 一段 32 字节左右的对称会话密钥负载，再用**私钥** `decrypt` 解密，精确还原原文本（`rsa_oaep_public_encrypt_private_decrypt_roundtrip_exact_match=true`）——这就是经典的混合加密信封核心步骤：发送方用接收方公开的 RSA 公钥把一次性随机 AES 会话密钥加密发出，只有持有对应私钥的接收方才能解开取出 AES key 去解正文。
- 无论被加密的短消息只有几十字节，RSA-2048 密文长度恒等于模长字节数 **256 字节**（`rsa_oaep_2048_ciphertext_length_bytes_is_256=true`）——RSA 按整数模幂运算固定输出模字节宽度 `k = modulusLength / 8`。由此也能理解它的容量上限：OAEP 填充结构要求 `message_len <= k - 2*hLen - 2`，SHA-256 时 hLen=32，所以 2048 位 RSA-OAEP 最多只能加密 **190 字节**；如果你把 `hash` 配成 `SHA-512`（hLen=64），上限更降到 `256 - 128 - 2 = 126` 字节！加密端和解密端的 `hash` 参数（以及可选的 `label`）必须一致，否则解密抛错（注意 Web Crypto 里 RSA-OAEP 哈希在**生成密钥时**写进 `algorithm.hash`，后续 `encrypt`/`decrypt` 只需传 `{ name: 'RSA-OAEP' }` 或匹配 label，不像 AES-GCM 每次传 IV）。
- 用**公钥**去调 `subtle.decrypt` 解密这段 RSA 密文：直接 reject 失败（`rsa_decrypt_with_public_key_rejects_wrong_key_type_usage=true`）。原因有两层保护同时生效：一是 Web Crypto 检查 `CryptoKey.usages` 列表是否包含当前操作（公钥生成时 usages 只给了 `['encrypt', 'decrypt']`？注意脚本生成时 usages 数组是 `['encrypt', 'decrypt']` 共享的——但 RSA-OAEP 公钥的 `type` 是 `'public'`，规范规定 RSA-OAEP 的 `encrypt` 只能配 `public` 类型 key，`decrypt` 只能配 `private` 类型 key！），所以即使生成时把 `'decrypt'` 写进了 usages 数组，RSA 密钥类型检查也会阻止拿公钥做 `decrypt`（而且即使绕过 Web Crypto 做原始 RSA 公钥运算，RSA-OAEP 私钥解密还需要私钥指数 d 的数学运算，公钥根本算不出来）。这也体现了 Web Crypto 相对底层裸 API 的好处：**算法、密钥类型（secret/public/private）、用途（usages）和 extractable 四重元数据都在运行时强制检查**，配错参数直接拒绝执行而不是静默算出一堆垃圾字节。


## 注意事项与适用边界

- 密钥持久化与轮换：`extractable=false` 的 `CryptoKey` 不能 `exportKey` 导出字节备份，如果需要持久保存到文件或跨进程分发，必须在生成/导入时允许 extractable 导出一次（或用 `wrapKey`/`unwrapKey` 用主密钥加密包裹导出），妥善存入 KMS/密钥管理服务，切勿把 32 字节原始 AES key 硬编码进源码提交 Git。
- PBKDF2 参数里的 `hash` 与 `iterations` 必须与解密端完全一致；本文 `adv` 脚本里的 `10000` 次迭代只是为了测试毫秒级跑完，生产用户口令保护按当前安全基线（OWASP 对 PBKDF2-HMAC-SHA256 建议数十万至六十万次以上量级，或优先使用 Argon2id——Web Crypto 标准内置算法列表不含 Argon2，需第三方原生/WASM 库）设定，并实测目标机器单次派生延迟。
- Web Crypto 的 `subtle` 接口全是异步 Promise，输入的 `ArrayBuffer`/`TypedArray` 在操作期间注意不要修改底层共享内存（尤其在 `Buffer.subarray` 共享切片场景下先拷贝或确保只读）；解密失败抛出的错误在 Node 里通常是 `DOMException`（`name` 常为 `OperationError`，message 较笼统如 `The operation failed for an operation-specific reason`），靠 `err.code` 判断具体原因不可靠——解密失败统一按「认证失败/密钥或参数不匹配」处理并记日志（不要打印密文原文或密钥）。
- RSA-OAEP 在 Node Web Crypto 中做「私钥签名/验签」不对——签名验签应使用专门的 `RSASSA-PKCS1-v1_5` 或 `RSASSA-PSS` 算法配合 `sign`/`verify`（ECDSA 同理用 `ECDSA` 配 `P-256` 等曲线）；`RSA-OAEP` 的密钥 usages 应只给 `['encrypt']`（公钥导入时）与 `['decrypt']`（私钥导入时）进一步最小化权限。

