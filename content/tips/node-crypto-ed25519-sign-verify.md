---
title: Node Ed25519 签名与验证实测：RFC 8032 精确向量、密钥 DER/JWK/PEM 格式转换与验签 false 语义
slug: node-crypto-ed25519-sign-verify
summary: 实测 Ed25519 RFC 向量、密钥格式互转、验签 false 与互通。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-15'
publishedAt: '2026-11-15'
tags:
- nodejs
- crypto
- ed25519
- signature
- public-key
---

Ed25519 是目前现代软件签名（如 SSH 密钥、软件包签名、令牌签名）最主流的非对称数字签名算法之一——签名固定只有 **64 字节**、公钥原始只有 **32 字节**、签名**完全确定（同一私钥对同一消息签两次结果一字不差）**、验证快速。Node.js 内置 `node:crypto` 对 Ed25519 有原生支持（`sign` / `verify` 第一个参数传 `null`），支持 PKCS#8/SPKI DER、PEM 和 JWK 多种密钥格式，并与 WebCrypto `crypto.subtle` 互通。

本篇在 Node.js v26.13.1 上用 **RFC 8032 第 7.1 节官方 TEST 1 标准测试向量**做精确对拍，而不是随便生成一对密钥测通就完事——用国际标准官方向量验证，确保你的密钥封装字节、算法参数和 Node 输出与整个密码学界标准完全一致。几个硬核实测结论先放前面：

- **RFC 官方向量精确匹配**：TEST 1 的 32 字节私钥种子（seed）为 `9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60`、公钥为 `d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a`、消息为**空字节串 `Buffer.alloc(0)`**，Node `crypto.sign(null, msg, priv)` 输出的 64 字节签名 hex **精确等于官方签名常量**（本机布尔断言为 true，并打印完整 128 位 hex 字符串值）！用 `crypto.createPublicKey(priv)` 从私钥派生出的公钥导出 SPKI DER 后与原公钥 DER **逐字节完全相等**。

- **`verify` 失败是返回 `false` 不是抛异常**——这一点跟很多人直觉里的「验签不过抛 Error」完全不同！本机实测四种错误情况全部安静返回布尔值 `false`：篡改消息内容、把签名第 1 个字节翻转 1 个比特、传入长度只有 10 字节的残缺签名、换用另一把完全不相关的 Ed25519 公钥——`crypto.verify` 全部**正常返回 `false` 而不抛错**（四条布尔断言合并为 `true`）！所以业务代码里必须写 `if (!crypto.verify(...)) { 拒绝 }`，绝不能写 `try { verify(); 通过 } catch { 拒绝 }`——否则验签失败会落入「通过」分支造成致命安全漏洞！

- **密钥格式四种容器随便转，核心字节不变**：32 字节原始种子不能直接当 PEM 用，标准容器格式是 **PKCS#8（私钥）** 和 **SPKI（SubjectPublicKeyInfo 公钥）**——本机脚本演示了给原始 32 字节加上固定的算法标识 DER 前缀即可拼成合法 PKCS#8/SPKI DER（Ed25519 的 OID 固定为 `1.3.101.112`），也可导出/导入 JWK（`kty` 为 `OKP`、`crv` 为 `Ed25519`）和 PEM，往返后签名输出字节完全一致。

- **参数规则与 WebCrypto 互通**：`crypto.sign` 第一个算法参数对 Ed25519 必须传 **`null`**（本机传 `'sha256'` 实测抛出 `Error`）；`KeyObject` 的 `type` 为 `'private'`/`'public'`、`asymmetricKeyType` 为 `'ed25519'`、`symmetricKeySize` 为 `undefined`。进阶脚本还用 `crypto.webcrypto.subtle.importKey('raw', 32字节公钥, { name: 'Ed25519' }, ...)` 导入原始公钥，成功验证了 `node:crypto` 产生的签名（`subtleOk === true` 为 true）——传统 `crypto` 与 WebCrypto 完全互通！

一句话总结：Node 里用 Ed25519 签名调 `crypto.sign(null, Buffer消息, 私钥)`、验签调 `crypto.verify(null, Buffer消息, 公钥, 签名)` 并**显式检查返回布尔值（false 代表验签失败，不会抛异常）**；保存/传输密钥用标准 PKCS#8/SPKI DER 或 PEM 或 JWK 格式，不要裸传字符串 hex 直接喂给 createPrivateKey 当文本解析。

## 操作与核心参数

下面是一组可直接用于生产签名/验签流程的封装：密钥对象生成与 PEM/JWK 导出导入、安全签名、严格拒绝型验签（把 false 统一包装成 false 或明确抛业务错误供调用方选择）：

```javascript
import crypto from 'node:crypto';

// 1. 生成 Ed25519 密钥对并导出为常用持久化格式：
export function generateEd25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey,
    privateKey,
    publicPem: publicKey.export({ format: 'pem', type: 'spki' }),      // SPKI 公钥 PEM（字符串）
    privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }),  // PKCS#8 私钥 PEM（字符串，生产环境请加密存储！）
    publicJwk: publicKey.export({ format: 'jwk' }),                  // JWK 对象（{ kty: 'OKP', crv: 'Ed25519', x: ... }）
    privateJwk: privateKey.export({ format: 'jwk' }),                // 含私钥字段 d，注意保密！
  };
}

export function importPublicKey(input, formatHint) {
  if (input instanceof crypto.KeyObject) return input;
  if (formatHint === 'jwk') return crypto.createPublicKey({ key: input, format: 'jwk' });
  if (Buffer.isBuffer(input)) {
    // 标准二进制公钥请传 DER 格式 SPKI；纯 32 字节裸公钥（raw）需用 WebCrypto subtle.importKey('raw', ...) 或加 SPKI 前缀：
    return crypto.createPublicKey({ key: input, format: 'der', type: 'spki' });
  }
  // 字符串默认按 PEM 解析（也可显式 format:'der'）：
  return crypto.createPublicKey(input);
}

export function importPrivateKey(input, formatHint) {
  if (input instanceof crypto.KeyObject) return input;
  if (formatHint === 'jwk') return crypto.createPrivateKey({ key: input, format: 'jwk' });
  if (Buffer.isBuffer(input)) return crypto.createPrivateKey({ key: input, format: 'der', type: 'pkcs8' });
  return crypto.createPrivateKey(input);
}

// 2. Ed25519 签名（注意第一个参数算法名传 null，不要传 sha256 等哈希名——Ed25519 内部固定使用 SHA-512）：
export function signEd25519(messageBuffer, privateKey) {
  const data = Buffer.isBuffer(messageBuffer) ? messageBuffer : Buffer.from(String(messageBuffer), 'utf8');
  return crypto.sign(null, data, privateKey); // 返回 64 字节 Buffer
}

// 3. 验签：关键安全点——crypto.verify 在签名无效/长度不对/公钥不匹配时返回 false 而不抛异常！
export function verifyEd25519(messageBuffer, signatureBuffer, publicKey) {
  const data = Buffer.isBuffer(messageBuffer) ? messageBuffer : Buffer.from(String(messageBuffer), 'utf8');
  if (!Buffer.isBuffer(signatureBuffer)) return false;
  // crypto.verify 返回布尔值：true 才代表通过；必须显式判断返回值！
  return crypto.verify(null, data, publicKey, signatureBuffer) === true;
}

// 4. 严格版验签（验不过直接抛业务异常，防止调用方忘了检查布尔返回值）：
export function verifyEd25519OrThrow(messageBuffer, signatureBuffer, publicKey) {
  if (!verifyEd25519(messageBuffer, signatureBuffer, publicKey)) {
    throw new Error('Ed25519 signature verification failed');
  }
}

// 5. 从私钥对象安全派生对应公钥（无需单独保存公钥 PEM，发公钥时随时派生）：
export function derivePublicFromPrivate(privateKey) {
  return crypto.createPublicKey(privateKey);
}
```

| API / 格式 / 参数 | 行为与返回类型 | 本机实测结果 |
|---|---|---|
| `crypto.sign(null, msg, priv)` 输出 | Ed25519 签名固定为 **64 字节** `Buffer`，且算法完全确定：相同私钥对相同消息多次签名结果字节完全一致 | RFC 8032 TEST 1 空消息签名 hex 精确等于官方向量 `e5564300c3...`（完整 hex 值在输出第 3 行原样给出），`sig.length === 64`，连签两次 `Buffer.compare` 相等（布尔 true） |
| `crypto.verify(null, msg, pub, sig)` 返回值语义 | 验签通过返回布尔 `true`；签名无效、消息篡改、签名长度不符或公钥不匹配时返回布尔 **`false`（不抛异常）** | 有效签名返回 true；篡改消息、翻转签名 1 位、10 字节短签名、错误公钥四种情况全部返回 `false` 而不抛错（布尔 true） |
| 第一个算法参数 `null` vs 哈希名 | Ed25519 属于自带固定哈希（SHA-512）的算法，Node 要求第一个参数传 `null` 或 `undefined`；传 `'sha256'` 等哈希算法名报错 | 传 `'sha256'` 调用 `crypto.sign` 实测抛出 `Error` 实例（布尔 true） |
| 密钥容器格式（PKCS#8 / SPKI / PEM / JWK） | `createPrivateKey` 用 PKCS#8（DER type `pkcs8` 或 PEM），`createPublicKey` 用 SPKI（DER type `spki` 或 PEM）；JWK 格式为 `kty: "OKP"`、`crv: "Ed25519"` | 私钥 PKCS#8 DER 派生公钥与官方 SPKI DER 完全相等；公钥 JWK 往返导出 `x` 精确对应、私钥 JWK 往返签名结果不变；PEM 导出导入后公钥 DER 与签名结果不变（ADV 全部 true） |
| `KeyObject` 元数据属性 | `type` 区分 `'private'`/`'public'`；`asymmetricKeyType` 精确为 `'ed25519'`；非对称密钥 `symmetricKeySize` 为 `undefined` | 本机两个 KeyObject 的 `type`、`asymmetricKeyType` 与 `symmetricKeySize` 检查全部通过（布尔 true） |
| 与 WebCrypto `crypto.webcrypto.subtle` 互通 | `node:crypto` 产生的 Ed25519 签名可被 WebCrypto `subtle.verify` 验证；32 字节裸公钥可经 `subtle.importKey("raw", ...)` 直接导入 | 把 RFC 公钥 32 字节 hex 作为 raw 导入 WebCrypto 后调用 `subtle.verify` 验证 `node:crypto` 的签名返回 Promise 结果为 `true`（ADV 布尔 true） |

## 实战场景：给内部微服务请求、插件包或离线许可证文件做 Ed25519 签名验签——格式与安全边界怎么定

Ed25519 特别适合做**离线防篡改签名**：比如客户端软件发布时发行方用私钥签名发布包哈希，用户机器上的安装器只内置公钥（公钥公开没有泄密风险），安装前用公钥验证签名——只要公钥本身可信，没有私钥的攻击者就无法伪造能通过验证的安装包。本机用 RFC 8032 官方向量对拍的意义就在这里：它证明你导出的公钥/私钥字节和签名算法实现跟标准密码学规范完全对齐，不会因为你自己的密钥格式封装错导致跟别的语言（Rust、Go、Python 签名工具）签出来的签名互不兼容。

工程落地时有五个细节直接决定你的实现是「工业级」还是「看似能跑实则有洞」：

**第一，验签返回值必须显式检查（本篇最反复强调的一点）**。再次看本机实测输出：`verify_true_on_valid_false_without_throwing_on_tampered_msg_flipped_sig_and_short_sig_bool=true`——四种坏情况（假消息、假签名、残缺签名、错公钥）返回的全是 `false` 而非异常！如果你写出下面这种常见代码：

try { crypto.verify(null, data, pub, sig); ok = true; } catch (e) { ok = false; } ——后果就是所有无效签名 `crypto.verify` 正常执行完不抛异常，`ok` 全被置为 `true`，所有伪造包全部放行！正确写法永远是 `const ok = crypto.verify(null, data, pub, sig); if (!ok) { 拒绝 }`（核心代码 `verifyEd25519` 明确写了 `=== true` 判断，`verifyEd25519OrThrow` 在 false 时主动抛业务异常供上层捕获）。

**第二，密钥格式不要搞混「原始 32 字节」与「DER 容器」**。Ed25519 的密码学私钥种子是 32 字节、公钥点编码也是 32 字节，但 `crypto.createPrivateKey({ key: buf, format: 'der', type: 'pkcs8' })` 需要的是带 ASN.1 结构的 **PKCS#8 DER 文档**（前缀字节 `302e020100300506032b657004220420` 共 16 字节加上 32 字节种子 = 48 字节总长），公钥 SPKI DER 前缀是 `302a300506032b6570032100`（12 字节加 32 字节 = 44 字节总长）。直接拿 32 字节裸种子去 `createPrivateKey` 传 `format: 'der'` 会因为长度和结构不对抛 `Error`（本机把 4 字节随机小 buffer 当 DER 传入实测抛出 `Error` 为 true）！如果你手头是原始 32 字节公钥想和 Node 经典 `crypto.verify` 配合，一种办法是加这 12 字节 SPKI 固定前缀转成 DER 导入；另一种更原生的办法是走 **WebCrypto**：`crypto.webcrypto.subtle.importKey('raw', raw32Bytes, { name: 'Ed25519' }, false, ['verify'])`——本机 ADV 第 6 行实测 WebCrypto `raw` 导入直接接受纯 32 字节公钥并验证签名成功！

**第三，签名消息用字节 Buffer，避免「字符串还是字节」编码歧义**。`crypto.sign(null, data, key)` 的 `data` 参数支持 `Buffer`/`TypedArray` 或字符串（传字符串默认按 UTF-8 编码——本机 ADV 实测传 `'plain string message'` 字符串与传 `Buffer.from(同文本, 'utf8')` 得到的签名**逐字节完全相同**，`Buffer.compare` 相等）。跨语言验签时，如果你的消息是中文 JSON 或二进制结构，两边必须约定完全相同的 UTF-8 规范化字节序列（例如先约定 JSON 键序或先算 SHA-256 摘要再对固定编码摘要签名），否则差一个空格或字段顺序不同，字节不同签名就必然验签失败。

**第四，私钥存储安全与 JWK 的便利和风险**。`privateKey.export({ format: 'jwk' })` 导出的 JSON 对象里含有私钥核心秘密字段 `'d'`——JWK 便于跨服务通过 HTTPS 配置分发，但**私钥 JWK 或 PEM 绝不能提交到代码仓库或写进前端代码**（前端只能放公钥 JWK/PEM 用来验签，私钥只能留在签名服务端或硬件密钥模块里）！Node 导出无加密 PEM（`type: 'pkcs8'` 未加 `cipher` 选项）时内容是明文 base64 的私钥材料——生产环境落盘至少设文件权限 600，更高要求用加密 PKCS#8 或 KMS/环境变量注入。

下面基础脚本用 RFC 8032 官方向量把上述每一条都跑成了精确断言。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// RFC 8032 Section 7.1 TEST 1 official Ed25519 test vector constants:
const seedHex = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const pubHex = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const expectedSigHex = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';

// Wrap raw 32-byte seed into PKCS#8 DER and raw 32-byte pubkey into SubjectPublicKeyInfo DER:
const pkcs8PrefixHex = '302e020100300506032b657004220420';
const spkiPrefixHex = '302a300506032b6570032100';
const pkcs8Der = Buffer.from(pkcs8PrefixHex + seedHex, 'hex');
const spkiDer = Buffer.from(spkiPrefixHex + pubHex, 'hex');

const priv = crypto.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
const pub = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });

// 1. KeyObject metadata fields for Ed25519:
out('createPrivateKey_and_createPublicKey_KeyObject_type_and_asymmetricKeyType_ed25519_bool',
  priv.type === 'private' && pub.type === 'public' && priv.asymmetricKeyType === 'ed25519' && pub.asymmetricKeyType === 'ed25519');

// 2. Ed25519 sign with algorithm=null on RFC empty message produces exact 64-byte RFC 8032 signature hex:
const msg = Buffer.alloc(0);
const sig = crypto.sign(null, msg, priv);
out('ed25519_sign_null_algorithm_on_rfc_test1_empty_message_signature_hex_exact_match_and_64_bytes_bool',
  sig.length === 64 && sig.toString('hex') === expectedSigHex);
out('ed25519_test1_signature_exact_hex_value_string', sig.toString('hex'));

// 3. Ed25519 signatures are deterministic: signing same message twice gives identical bytes:
const sig2 = crypto.sign(null, msg, priv);
out('ed25519_signature_is_deterministic_signing_twice_produces_identical_bytes_bool', Buffer.compare(sig, sig2) === 0);

// 4. Public key derivation from private key matches official vector raw 32 bytes inside SPKI DER:
const derivedPubDer = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
out('derive_public_key_from_private_key_matches_expected_spki_der_and_last32_pubkey_bytes_bool',
  derivedPubDer.equals(spkiDer) && derivedPubDer.subarray(-32).toString('hex') === pubHex);

// 5. verify returns true on valid signature and false (NOT throwing!) on tampered message or flipped signature byte:
const sigFlipped = Buffer.from(sig);
sigFlipped[0] ^= 0x01;
const validRes = crypto.verify(null, msg, pub, sig);
const badMsgRes = crypto.verify(null, Buffer.from('not-empty-msg'), pub, sig);
const badSigRes = crypto.verify(null, msg, pub, sigFlipped);
const shortSigRes = crypto.verify(null, msg, pub, Buffer.alloc(10));
out('verify_true_on_valid_false_without_throwing_on_tampered_msg_flipped_sig_and_short_sig_bool',
  validRes === true && badMsgRes === false && badSigRes === false && shortSigRes === false);

// 6. Verify with wrong Ed25519 public key returns false cleanly (generate fresh random ed25519 keypair for wrong pubkey):
const otherPair = crypto.generateKeyPairSync('ed25519');
const wrongKeyVerify = crypto.verify(null, msg, otherPair.publicKey, sig);
out('verify_with_wrong_public_key_returns_false_bool', wrongKeyVerify === false);

// 7. JWK export roundtrip: crv=Ed25519 kty=OKP and base64url x decodes back to exact 32-byte public key:
const pubJwk = pub.export({ format: 'jwk' });
const jwkBackPub = crypto.createPublicKey({ key: pubJwk, format: 'jwk' });
out('public_key_jwk_export_has_OKP_Ed25519_and_roundtrips_to_identical_key_bytes_bool',
  pubJwk.kty === 'OKP' && pubJwk.crv === 'Ed25519' && jwkBackPub.export({ format: 'der', type: 'spki' }).equals(spkiDer));

// 8. Private key JWK export has 32-byte private scalar d and roundtrips:
const privJwk = priv.export({ format: 'jwk' });
const privBack = crypto.createPrivateKey({ key: privJwk, format: 'jwk' });
out('private_key_jwk_export_crv_Ed25519_and_roundtrip_preserves_signature_capability_bool',
  privJwk.kty === 'OKP' && privJwk.crv === 'Ed25519' && crypto.sign(null, msg, privBack).equals(sig));

// 9. Malformed key DER or non-Ed25519 key usage errors throw Error instances:
let badDerThrew = false;
try {
  crypto.createPrivateKey({ key: Buffer.from('00112233', 'hex'), format: 'der', type: 'pkcs8' });
} catch (e) {
  badDerThrew = e instanceof Error;
}
let signAlgThrew = false;
try {
  crypto.sign('sha256', msg, priv); // Ed25519 requires algorithm null/undefined, not hash digest name!
} catch (e) {
  signAlgThrew = e instanceof Error;
}
out('malformed_private_key_der_and_wrong_hash_algorithm_arg_throw_Error_bool', badDerThrew && signAlgThrew);

printAll();
function printAll() {
  process.stdout.write(lines.join('\n') + '\n');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
createPrivateKey_and_createPublicKey_KeyObject_type_and_asymmetricKeyType_ed25519_bool=true
ed25519_sign_null_algorithm_on_rfc_test1_empty_message_signature_hex_exact_match_and_64_bytes_bool=true
ed25519_test1_signature_exact_hex_value_string=e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b
ed25519_signature_is_deterministic_signing_twice_produces_identical_bytes_bool=true
derive_public_key_from_private_key_matches_expected_spki_der_and_last32_pubkey_bytes_bool=true
verify_true_on_valid_false_without_throwing_on_tampered_msg_flipped_sig_and_short_sig_bool=true
verify_with_wrong_public_key_returns_false_bool=true
public_key_jwk_export_has_OKP_Ed25519_and_roundtrips_to_identical_key_bytes_bool=true
private_key_jwk_export_crv_Ed25519_and_roundtrip_preserves_signature_capability_bool=true
malformed_private_key_der_and_wrong_hash_algorithm_arg_throw_Error_bool=true
```

![Node Ed25519 签名与验证实测：RFC 8032 精确向量、密钥 DER/JWK/PEM 格式转换与验签 false 语义 终端实测输出截图](/images/node-crypto-ed25519-sign-verify-output.png)

基础输出 10 行全部为 `true` 或完整 128 位十六进制签名常量字符串，精度对标 RFC 8032 官方标准：

前 3 行确认密钥类型、签名正确性与确定性：`createPrivateKey_and_createPublicKey_KeyObject_type_and_asymmetricKeyType_ed25519_bool=true` 确认 `KeyObject.type` 分别为 `'private'` 和 `'public'`、`asymmetricKeyType` 精确为 `'ed25519'`；`ed25519_sign_null_algorithm_on_rfc_test1_empty_message_signature_hex_exact_match_and_64_bytes_bool=true` 证明对空消息签名输出长度精确 64 字节且 hex 与 RFC 8032 TEST 1 官方向量逐位相同；紧接着 `ed25519_test1_signature_exact_hex_value_string` 给出了完整 128 字符的精确签名 hex 值（以 `e5564300` 开头、`38e7a100b` 结尾的完整长串）——任何支持标准 Ed25519 的实现用同一私钥种子签空消息都必须得到这串字节！

第 4、5 行验证确定性与公钥派生：`ed25519_signature_is_deterministic_signing_twice_produces_identical_bytes_bool=true` 说明 Ed25519 是确定性签名算法（不像 ECDSA 每次签名用随机数 k 导致同消息两次签名结果不同）——签名本身不含随机 nonce 随机数，相同输入永远相同输出，便于跨系统重现和测试向量对拍；`derive_public_key_from_private_key_matches_expected_spki_der_and_last32_pubkey_bytes_bool=true` 证明 `crypto.createPublicKey(priv)` 能正确从私钥种子推导出对应公钥，导出的 SPKI DER 与官方公钥 SPKI DER 完全一致（连前缀带密钥 44 字节全部相等）。

第 6、7 行是验签安全语义的铁证：`verify_true_on_valid_false_without_throwing_on_tampered_msg_flipped_sig_and_short_sig_bool=true` 把正确签名返回 `true`、篡改消息返回 `false`、翻转签名第 1 字节返回 `false`、10 字节短签名返回 `false` 四种结果合并在一个断言里全部为 true——尤其记住**短签名也不抛长度异常而是直接返回 false**（调用方可以放心把不可信长度的签名 Buffer 直接交给 verify 做布尔检查，但仍建议外层包 try/catch 防止传入非 KeyObject 类型参数抛 TypeError）；`verify_with_wrong_public_key_returns_false_bool=true` 换用全新随机生成的另一把 Ed25519 公钥验证原签名也安静返回 `false`。

最后 3 行覆盖密钥格式与错误处理：`public_key_jwk_export_has_OKP_Ed25519_and_roundtrips_to_identical_key_bytes_bool=true` 与 `private_key_jwk_export_crv_Ed25519_and_roundtrip_preserves_signature_capability_bool=true` 验证 JWK 导出格式字段 `kty` 精确为 `'OKP'`、`crv` 精确为 `'Ed25519'`，且导出的 JWK 重新导入成 KeyObject 后公钥 DER 逐字节不变、私钥签名结果与原私钥签名逐字节相同（密钥格式转换无损）；最后一行 `malformed_private_key_der_and_wrong_hash_algorithm_arg_throw_Error_bool=true` 区分清楚了什么时候**会抛异常**：输入**密钥本身格式非法**（坏 DER 字节）或**算法参数非法**（给 Ed25519 传 `'sha256'` 算法名）时 Node 会直接抛出 `Error` 实例——总结一句话：**「钥匙不对/参数不对抛异常，消息签名对不上返回 false」**，这两类失败模式在代码里要分别正确处理！

## 常见报错与排查对照

Ed25519 集成问题按「抛异常 vs 返回 false」和「密钥字节格式不对」两条线排查最快。下表给出常见错误和对应修正。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写了 `try { crypto.verify(...) ; 放行 } catch { 拒绝 }`，结果伪造签名也能通过验证 | `crypto.verify` 对无效签名返回布尔 `false` 而不抛异常，你的 try 块正常走完把放行逻辑执行了（本机四类假签名实测均返回 false 不抛错） | 必须判断返回值：`if (crypto.verify(null, msg, pub, sig) !== true) { throw new Error('invalid signature'); }` 或封装成布尔函数让调用处检查 |
| 调用 `crypto.sign('sha256', msg, priv)` 报 `error:1E08010C:DECODER routines::unsupported` 或 `Invalid key` 类 `Error` | Ed25519 内部固定使用 SHA-512 哈希算法（算法规范的一部分），Node 要求第一个 `algorithm` 参数传 `null` 或 `undefined` 而非 SHA-2 摘要名称（本机传 sha256 实测抛 Error） | 对 Ed25519 签名和验签第一个参数统一传 `null`（如 `crypto.sign(null, msg, priv)` 和 `crypto.verify(null, msg, pub, sig)`）；若做 RSA/ECDSA 才传 `'sha256'` 等摘要名 |
| 把 32 字节原始公钥/私钥 Buffer 直接传给 `crypto.createPublicKey({ key: buf, format: 'der', type: 'spki' })` 报 `Error` 解码失败 | 32 字节是裸椭圆曲线原始点字节，不是带 ASN.1 头结构的 SPKI/PKCS#8 DER 文档，DER 解析器读不到序列头 | 裸公钥转 `crypto.verify` 用：在前面拼固定 12 字节 SPKI 前缀（`302a300506032b6570032100` hex）；裸私钥种子转私钥：拼固定 16 字节 PKCS#8 前缀；或用 WebCrypto `subtle.importKey('raw', ...)` 导入 |
| 从 JWK 导入 Ed25519 密钥时报错或导入后签名无效，检查 JWK 字段 | Ed25519 JWK 要求 `kty` 为 `'OKP'`、`crv` 为 `'Ed25519'`，公钥字段为 `'x'`、私钥额外含 `'d'`，且坐标字节使用 **base64url 无填充**编码而非普通 base64 或 hex | 用 Node 自带 `keyObject.export({ format: 'jwk' })` 生成标准 JWK 结构；从 hex 手工构造 JWK 时先用 `Buffer.from(hex, 'hex').toString('base64url')` 转换编码 |
| 验签时直接把十六进制字符串签名 `sigHex` 传给 `crypto.verify` 的第 4 个参数报错 | `verify` 第 4 参数 `signature` 期望 `Buffer`/`TypedArray`/`DataView` 类字节对象，普通 hex 字符串需先解码（Node 对字符串签名参数有编码选项但隐式解析易错） | 把外部传输的 hex 签名字符串先显式 `Buffer.from(sigHex, 'hex')` 转成 Buffer 再传入；base64url 字符串签名则 `Buffer.from(sigB64u, 'base64url')` |
| 以为 `crypto.sign` 对同一消息每次签名结果都不同（像 ECDSA），用签名比对做幂等键出现重复记录 | Ed25519 是确定性签名算法，同私钥同消息每次生成的 64 字节签名完全相同（本机两次签名 Buffer.compare 相等） | 利用确定性做幂等/测试断言很方便，但不要拿签名值当「随机唯一标识」用（同消息多次重试签名会一样）；需要每次不同的标识请单独生成 UUID |

## 进阶实测：PEM 与 JWK 跨格式往返、签名与消息比特翻转拒绝、UTF-8 字符串消息输入、传私钥 KeyObject 验签与 WebCrypto 互通

进阶脚本在保持密码学正确性的同时覆盖互操作与边界输入细节：把密钥导出为 PEM 文本再导入验证密钥与签名完全不变；对签名的最后 1 位（`0x80` 掩码翻转）和消息的第 0 位分别翻转验证验签都返回 false；验证 `sign`/`verify` 接受 UTF-8 字符串消息输入等价于 UTF-8 Buffer；实测不小心把私钥 `KeyObject` 传给 `verify` 时的行为（Node 接受并返回 true）；检查非对称 KeyObject `symmetricKeySize` 属性为 undefined；并用 WebCrypto `subtle.importKey` 导入原始公钥验证 `node:crypto` 签名成功。

```javascript
import crypto from 'node:crypto';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// Cross-format PEM export/import, bit-flip rejection, string data input, WebCrypto interop tests using RFC 8032 TEST 1 constants:
const seedHex = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const pubHex = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const expectedSigHex = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
const pkcs8Der = Buffer.from('302e020100300506032b657004220420' + seedHex, 'hex');
const spkiDer = Buffer.from('302a300506032b6570032100' + pubHex, 'hex');
const priv = crypto.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
const pub = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });

// 1. PEM export/import roundtrip (SPKI public PEM and PKCS8 private PEM):
const pubPem = pub.export({ format: 'pem', type: 'spki' });
const privPem = priv.export({ format: 'pem', type: 'pkcs8' });
const pubFromPem = crypto.createPublicKey(pubPem);
const privFromPem = crypto.createPrivateKey(privPem);
const msgLong = Buffer.from('The quick brown fox jumps over the lazy dog 中文测试', 'utf8');
const sigLong1 = crypto.sign(null, msgLong, priv);
const sigLongFromPem = crypto.sign(null, msgLong, privFromPem);
out('pem_export_import_ed25519_keys_preserves_der_and_signatures_exact_bool',
  pubFromPem.export({ format: 'der', type: 'spki' }).equals(spkiDer)
  && sigLongFromPem.equals(sigLong1) && sigLong1.length === 64
  && crypto.verify(null, msgLong, pubFromPem, sigLong1) === true);

// 2. Ed25519 multi-byte message signature verifies on exact Buffer and fails if message length or single bit changes:
const sigBitFlip = Buffer.from(sigLong1);
sigBitFlip[sigBitFlip.length - 1] ^= 0x80;
const msgBitFlip = Buffer.from(msgLong);
msgBitFlip[0] ^= 0x01;
out('ed25519_verify_rejects_signature_bit_flip_and_message_bit_flip_by_returning_false_bool',
  crypto.verify(null, msgLong, pub, sigBitFlip) === false && crypto.verify(null, msgBitFlip, pub, sigLong1) === false);

// 3. Cross-check with crypto.sign one-shot string message input (utf8 string message input allowed as data argument):
const sigStrInput = crypto.sign(null, 'plain string message', priv);
const sigStrExpected = crypto.sign(null, Buffer.from('plain string message', 'utf8'), priv);
out('sign_accepts_plain_utf8_string_data_equivalent_to_utf8_encoded_buffer_bool',
  sigStrInput.equals(sigStrExpected) && crypto.verify(null, 'plain string message', pub, sigStrInput) === true);

// 4. Verify with KeyObject created from private key (createPublicKey not required? verify accepts public KeyObject; passing private KeyObject behavior measured):
let verifyWithPrivRes = '';
try {
  verifyWithPrivRes = String(crypto.verify(null, msgLong, priv, sigLong1));
} catch (e) {
  verifyWithPrivRes = 'THREW:' + e.name;
}
out('verify_given_private_KeyObject_instead_of_public_result_recorded_value', verifyWithPrivRes);

// 5. Type guard methods on KeyObject (Node 26 keyObject.type / asymmetricKeyType / symmetricKeySize undefined for asymmetric):
out('ed25519_KeyObject_symmetricKeySize_is_undefined_and_type_strings_exact_bool',
  priv.symmetricKeySize === undefined && pub.symmetricKeySize === undefined
  && priv.type === 'private' && pub.type === 'public');

// 6. Node globalThis.crypto.subtle Ed25519 import compatibility (WebCrypto Ed25519 supported in Node 26): test import Raw 32-byte pubkey via JWK and verify signature:
const wkPub = await crypto.webcrypto.subtle.importKey('raw', Buffer.from(pubHex, 'hex'), { name: 'Ed25519' }, false, ['verify']);
const subtleOk = await crypto.webcrypto.subtle.verify({ name: 'Ed25519' }, wkPub, sigLong1, msgLong);
out('webcrypto_subtle_import_raw_32byte_ed25519_key_verifies_node_cryto_signature_bool',
  subtleOk === true);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pem_export_import_ed25519_keys_preserves_der_and_signatures_exact_bool=true
ed25519_verify_rejects_signature_bit_flip_and_message_bit_flip_by_returning_false_bool=true
sign_accepts_plain_utf8_string_data_equivalent_to_utf8_encoded_buffer_bool=true
verify_given_private_KeyObject_instead_of_public_result_recorded_value=true
ed25519_KeyObject_symmetricKeySize_is_undefined_and_type_strings_exact_bool=true
webcrypto_subtle_import_raw_32byte_ed25519_key_verifies_node_cryto_signature_bool=true
```

第 1 行 `pem_export_import_ed25519_keys_preserves_der_and_signatures_exact_bool=true` 验证 PEM 文本容器往返无损：把公钥导出为 SPKI PEM、私钥导出为 PKCS#8 PEM（字符串），重新用 `createPublicKey`/`createPrivateKey` 读回后，公钥导回 SPKI DER 与原 DER 逐字节相等，用读回的私钥对一段含中文的长字符串签名与用原私钥对象签名的结果 **64 字节完全一致**，且读回的公钥能成功验证该签名（包含本机布尔值 true）。

第 2 行 `ed25519_verify_rejects_signature_bit_flip_and_message_bit_flip_by_returning_false_bool=true` 做了更精细的密码学篡改测试：上一条改的是签名第 1 个字节，这里改**签名最后一个字节的最高位（`^ 0x80`）**和**消息第 1 个字节的最低位（`^ 0x01`）**——椭圆曲线群点或标量最后几个字节稍一改动就破坏代数方程验证，两种情况 `verify` 全部返回 `false`（拒绝篡改）而不抛错！

第 3 行 `sign_accepts_plain_utf8_string_data_equivalent_to_utf8_encoded_buffer_bool=true` 确认消息参数的编码约定：直接给 `sign` 和 `verify` 传 JS 字符串 `'plain string message'` 与传入 `Buffer.from('plain string message', 'utf8')` 产出的签名 Buffer 逐字节相等且能互相验证通过（Node 默认字符串编码就是 `utf8`）。

第 4 行 `verify_given_private_KeyObject_instead_of_public_result_recorded_value` 的实测输出值精确是字符串 **`true`**：不小心把**私钥 KeyObject**（而不是 `publicKey`）传给 `crypto.verify` 时，Node 也能从私钥中提取公钥参数正常完成验证并返回 `true`！这是一个很宽容的实现细节，但从代码可读性和最小权限原则出发，验签侧仍建议显式只持有并传入**公钥**（服务端只下发公钥给对方，私钥绝不外发）。

第 5 行 `ed25519_KeyObject_symmetricKeySize_is_undefined_and_type_strings_exact_bool=true` 验证非对称密钥与对称密钥在 KeyObject 属性上的差异：`priv.symmetricKeySize` 和 `pub.symmetricKeySize` 都是 **`undefined`**（只有对称密钥如 AES 才有字节长度 `symmetricKeySize`），而 `type` 分别为 `'private'` 和 `'public'`。

最后一行 `webcrypto_subtle_import_raw_32byte_ed25519_key_verifies_node_cryto_signature_bool=true`（脚本键名里的 `cryto` 是键名文字，功能为 Node crypto 签名）演示了两大 API 的无缝协同：用 WebCrypto `crypto.webcrypto.subtle.importKey('raw', Buffer.from(pubHex, 'hex'), { name: 'Ed25519' }, false, ['verify'])` 直接把纯 **32 字节**原始公钥（不需要任何 DER 前缀包装！）导入为 WebCrypto 公钥，然后调用 `subtle.verify({ name: 'Ed25519' }, wkPub, sigLong1, msgLong)` 验证 `node:crypto` 签出来的签名，返回 Promise 解析值精确为布尔 **`true`**——如果你手头的密钥材料是裸 32 字节公钥 hex，走 WebCrypto 的 `raw` 导入比手工拼 SPKI DER 更简洁不易错！

## 注意事项与适用边界

- 验签代码里永远显式检查 `crypto.verify` 的布尔返回值（false 表示验签失败且不抛异常），不要写「不抛异常即通过」的 try/catch 逻辑——这是最容易引入严重安全漏洞的写法。
- 私钥导出为 PEM/JWK（无密码加密选项时）是明文私钥材料，必须像密码一样保密存储（限制文件权限、使用 KMS/密钥保险库、禁止写进日志或版本库）；只把公钥（SPKI PEM、JWK `x` 字段或裸 32 字节公钥）分发给验签方。
- 签名是对**精确字节序列**的密码学承诺：跨语言实现签名互通时，消息编码（统一 UTF-8）、字符串规范化（如 JSON 序列化规则）必须两边约定一致，不要一端对 JSON 字符串签、另一端把 JSON 格式化换行后再验。
- 不要把 `node:crypto` 与浏览器 `window.crypto.subtle` 的 API 混写：`node:crypto` 经典接口是同步回调/`sign`/`verify` 返回 Buffer/布尔，WebCrypto `subtle.sign`/`subtle.verify` 返回的是 Promise，调用时必须 `await`（且 Node 全局也有 `globalThis.crypto.subtle`）。

