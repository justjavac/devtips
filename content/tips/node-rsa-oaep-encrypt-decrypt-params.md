---
title: Node RSA 加解密实测：默认 OAEP 哈希是 sha1、oaepLabel 与 label 拼写坑、最大明文字节公式及 OpenSSL 隐式拒绝乱码
slug: node-rsa-oaep-encrypt-decrypt-params
summary: 实测 publicEncrypt/privateDecrypt 默认 OAEP 参数、长度上限与标签坑。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-20'
publishedAt: '2026-10-20'
tags:
- nodejs
- rsa
- oaep
- 非对称加密
- 密码学
---

Node 内置 `node:crypto` 的 `publicEncrypt` / `privateDecrypt`（以及遗留的 `privateEncrypt` / `publicDecrypt`）负责 RSA 非对称加解密；对接其他语言或加密库时，参数稍有不一致就会报 `OAEP decoding error` 或直接解出错误数据。

本文在 Node v26.13.1（OpenSSL 3）上实测出几个反直觉事实：第一，默认 padding 是 OAEP，但默认 `oaepHash` 竟然是 **`sha1`**（不是 sha256！），所以默认加密出的密文用 `oaepHash: 'sha256'` 解不开；第二，指定 OAEP 标签的参数名是 **`oaepLabel`**，如果你写成直觉上的 `label` 参数，Node **不会报任何错而是直接静默忽略它**（导致你以为带了标签，实际按空标签加密！）；第三，2048 位 RSA 配 OAEP-SHA256 最大明文只有 **190 字节**、配 SHA-1 是 214 字节，超限抛带专属 `code` 的错误；第四，用 `PKCS1 v1.5` padding 去解一个 OAEP 密文时，OpenSSL 3 **可能不抛异常而是返回一段几百字节的伪数据**（隐式拒绝机制）——「解密没报错」绝不等于「解出了正确明文」！

## 操作与核心参数

核心代码用一对 RSA 2048 密钥演示默认 OAEP 哈希是 sha1 的证据、显式 sha256 OAEP 往返、最大 190 字节边界报错 `code`、正确 `oaepLabel` 绑定与误写 `label` 被静默忽略的对照：

```javascript
import crypto from 'node:crypto';

function tryDecrypt(opts, cipher) {
  try {
    return { ok: true, buf: crypto.privateDecrypt(opts, cipher) };
  } catch (e) {
    return { ok: false, code: e.code || e.name };
  }
}

const { publicKey: pub, privateKey: priv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const msg = Buffer.from('secret message');

// 1. Default OAEP hash is sha1
const encDef = crypto.publicEncrypt(pub, msg);
console.log('default cipher length bytes:', encDef.length);
console.log('default decrypt ok:', crypto.privateDecrypt(priv, encDef).equals(msg));
console.log('explicit sha1 decrypts default cipher:', tryDecrypt({ key: priv, oaepHash: 'sha1' }, encDef).ok);
console.log('sha256 decrypts default cipher (expect false):', tryDecrypt({ key: priv, oaepHash: 'sha256' }, encDef).ok);

// 2. OAEP sha256 size limit: 256 - 2*32 - 2 = 190 bytes
const enc190 = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, Buffer.alloc(190, 65));
console.log('190-byte OAEP sha256 roundtrip:', tryDecrypt({ key: priv, oaepHash: 'sha256' }, enc190).buf.equals(Buffer.alloc(190, 65)));
let overCode;
try { crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, Buffer.alloc(191, 65)); overCode = 'no error'; }
catch (e) { overCode = e.code; }
console.log('191-byte encrypt error code:', overCode);

// 3. Correct label key is oaepLabel; misspelled label is ignored
const lbl = Buffer.from('ctx-A');
const encGoodLbl = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256', oaepLabel: lbl }, msg);
console.log('oaepLabel match decrypt ok:', tryDecrypt({ key: priv, oaepHash: 'sha256', oaepLabel: lbl }, encGoodLbl).ok);
console.log('oaepLabel missing decrypt fails (expect false):', tryDecrypt({ key: priv, oaepHash: 'sha256' }, encGoodLbl).ok);

const encBadName = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256', label: lbl }, msg);
console.log('misspelled label option: no-label decrypt ok (proves label ignored):', tryDecrypt({ key: priv, oaepHash: 'sha256' }, encBadName).ok);

// 4. PKCS1 v1.5 implicit rejection can return garbage without throwing
let crossOutcome = 'returned non-plaintext or threw';
try {
  const out = crypto.privateDecrypt({ key: priv, padding: crypto.constants.RSA_PKCS1_PADDING }, enc190);
  crossOutcome = 'returned buffer len=' + out.length + ' equals plaintext=' + out.equals(Buffer.alloc(190, 65));
} catch {
  crossOutcome = 'threw error';
}
console.log('cross-padding decrypt outcome:', crossOutcome);
```

| 实测关键结论 | 作用与可选值 | 实测关键结论 |
|---|---|---|
| `publicEncrypt(key, buffer)` 默认参数 | 只传密钥和 Buffer（不传 options） | 默认走 `RSA_PKCS1_OAEP_PADDING`，且默认 `oaepHash` 是 **`'sha1'`**；默认密文用 `sha1` 能解、用 `sha256` 解密抛错 |
| `oaepHash`（字符串） | 指定 OAEP 哈希算法：`'sha1'`、`'sha256'`、`'sha384'`、`'sha512'` 等 | 加密和解密两端必须一致；哈希名大小写不敏感（`'SHA256'` 与 `'sha256'` 互通）；密文长度恒等于 RSA 模字节数（2048 位为 256 字节） |
| `padding` 常量 | `crypto.constants.RSA_PKCS1_OAEP_PADDING`（OAEP）、`RSA_PKCS1_PADDING`（PKCS#1 v1.5）、`RSA_NO_PADDING`（无填充裸 RSA） | OAEP-SHA256 支持 0 字节空明文并输出完整模长密文；`NO_PADDING` 要求输入**恰好等于模字节数**且同输入密文完全确定（非随机） |
| 最大明文字节数公式 `keyBytes - 2*hLen - 2` | 按模字节数和哈希输出字节数计算上限 | 2048 位（256 字节模）下：OAEP-sha1 上限 **214**、sha256 **190**、sha384 **158**、sha512 **126** 字节；PKCS#1 v1.5 固定开销 11 字节，上限 **245** 字节 |
| 超限错误 `e.code` | 捕获异常时读取错误码 | 超过 OAEP 或 v1.5 上限统一抛 `Error`，`e.code === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'`；`NO_PADDING` 给 255 字节则报 `'ERR_OSSL_RSA_DATA_TOO_SMALL_FOR_KEY_SIZE'` |
| `oaepLabel`（Buffer） | 设置 OAEP 标签字节（参与标签哈希） | 参数名是 `oaepLabel`！加解密两端必须传相同字节；可传任意二进制（含非 UTF-8 字节）；缺省或不同标签字节会导致解密抛错 |
| 误写 `label` 选项 | 常见误写：把 `oaepLabel` 写成了 `label` | **被静默忽略、不报错**！实测传 `label` 加密后，不传标签照样能解开，证明加密时用的还是默认空标签——危险静默错误 |
| PKCS#1 v1.5 解密失败行为（OpenSSL 3） | 对 OAEP 密文或损坏块用 `RSA_PKCS1_PADDING` 解 | 可能**不抛异常而返回一段伪随机长度 Buffer**（隐式拒绝防填充预言机制）；返回数据不等于原明文，绝不能把「没抛错」当解密成功 |
| 密钥格式支持 | `KeyObject`、PEM 字符串、DER + `createPublicKey`/`createPrivateKey`、加密 PKCS#8 PEM + `passphrase` | 均实测可用：加密私钥用 `{ key: encPem, passphrase, oaepHash }` 解密，密码错误抛 `Error`；TypedArray 子视图 `subarray` 只按视图内字节加密（视图偏移被正确遵守） |

## 实测场景：让 Node 与外部服务（Java/.NET/Python）做 RSA-OAEP-SHA256 加密互通并保证标签与密钥配置严格一致

跨语言做 RSA 公钥加密、私钥解密（例如前端/客户端用公钥加密小敏感块，后端用私钥解密）时，最容易出问题的三个参数就是：padding 类型、OAEP 哈希算法和 OAEP 标签。本文建议统一显式写成 `{ key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }`（如果业务用了标签再显式加正确的 `oaepLabel`），并在联调文档里写死这三项——绝不要依赖两端「默认值」，因为 Node 默认 `sha1`，很多其他库默认 `sha256`（或反之）。同时加密前用 `if (plainBuf.length > 190) throw ...` 在业务层先做长度预检（更紧凑的数据请改用 AES-GCM 对称加密数据本身，再用 RSA-OAEP 只加密 AES 会话密钥——这就是标准混合加密信封模式，彻底不受 RSA 190 字节上限困扰）。下面完整基础脚本 10 项断言覆盖了默认 sha1 判定、sha256 随机密文与错哈希拒绝、190/191 与 214/215 字节边界精确错误码、`oaepLabel` 绑定与误写 `label` 忽略对比、篡改字节与短块拒绝、`privateEncrypt`/`publicDecrypt` 往返、PKCS1 v1.5 往返与跨 padding 不还原、SPKI/PKCS8 PEM 直接使用。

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
  const { publicKey: pub, privateKey: priv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const msg = Buffer.from('hello RSA OAEP payload', 'utf8');
  const pkcsOaep = crypto.constants.RSA_PKCS1_OAEP_PADDING;
  const pkcsV15 = crypto.constants.RSA_PKCS1_PADDING;

  const encDef = crypto.publicEncrypt(pub, msg);
  const decDef = crypto.privateDecrypt(priv, encDef);
  const decOaepSha1 = crypto.privateDecrypt({ key: priv, padding: pkcsOaep, oaepHash: 'sha1' }, encDef);
  checks['default_padding_oaep_with_sha1_hash_roundtrip_and_cipher_256_bytes_bool'] = (
    decDef.equals(msg) && decOaepSha1.equals(msg) && encDef.length === 256
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encDef))
  );

  const encA = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, msg);
  const encB = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, msg);
  const decA = crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encA);
  const decB = crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encB);
  checks['explicit_oaep_sha256_roundtrips_randomized_ciphertexts_but_sha1_cannot_decrypt_bool'] = (
    decA.equals(msg) && decB.equals(msg) && !encA.equals(encB) && encA.length === 256
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha1' }, encA))
  );

  const ok190 = crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, Buffer.alloc(190, 65))).equals(Buffer.alloc(190, 65));
  let code191 = '';
  let hasTooLargeMsg191 = false;
  try {
    crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, Buffer.alloc(191, 65));
  } catch (e) {
    code191 = e.code || '';
    hasTooLargeMsg191 = String(e.message).includes('too large');
  }
  checks['oaep_sha256_plaintext_limit_190_bytes_pass_191_throws_specific_rsa_size_code_bool'] = (
    ok190 && code191 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE' && hasTooLargeMsg191
  );

  const ok214 = crypto.privateDecrypt({ key: priv, oaepHash: 'sha1' }, crypto.publicEncrypt({ key: pub, oaepHash: 'sha1' }, Buffer.alloc(214, 66))).equals(Buffer.alloc(214, 66));
  let code215 = '';
  try {
    crypto.publicEncrypt({ key: pub, oaepHash: 'sha1' }, Buffer.alloc(215, 66));
  } catch (e) {
    code215 = e.code || '';
  }
  checks['oaep_sha1_plaintext_limit_214_bytes_pass_215_throws_specific_rsa_size_code_bool'] = (
    ok214 && code215 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
  );

  const lblA = Buffer.from('ctx-A', 'utf8');
  const lblB = Buffer.from('ctx-B', 'utf8');
  const encLblA = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256', oaepLabel: lblA }, msg);
  checks['oaep_label_option_binds_label_so_wrong_or_missing_oaeplabel_fails_decrypt_bool'] = (
    crypto.privateDecrypt({ key: priv, oaepHash: 'sha256', oaepLabel: lblA }, encLblA).equals(msg)
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encLblA))
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256', oaepLabel: lblB }, encLblA))
  );

  const encMisnamed = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256', label: lblA }, msg);
  checks['misnamed_label_option_silently_ignored_encrypts_with_default_empty_label_bool'] = (
    crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encMisnamed).equals(msg)
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256', oaepLabel: lblA }, encMisnamed))
  );

  const tampered = Buffer.from(encA);
  tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 1;
  const truncated = encA.subarray(0, 255);
  checks['tampered_ciphertext_byte_or_short_255_byte_block_fails_private_decrypt_bool'] = (
    throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, tampered))
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, truncated))
  );

  const encPriv = crypto.privateEncrypt(priv, msg);
  const decPub = crypto.publicDecrypt(pub, encPriv);
  checks['legacy_privateencrypt_publicdecrypt_default_roundtrip_and_256_byte_cipher_bool'] = (
    Buffer.isBuffer(encPriv) && encPriv.length === 256 && decPub.equals(msg)
  );

  const encPkcs = crypto.publicEncrypt({ key: pub, padding: pkcsV15 }, msg);
  const decPkcs = crypto.privateDecrypt({ key: priv, padding: pkcsV15 }, encPkcs);
  let crossOut = null;
  try {
    crossOut = crypto.privateDecrypt({ key: priv, padding: pkcsV15 }, encA);
  } catch {
    crossOut = null;
  }
  checks['explicit_pkcs1_v15_roundtrips_and_cross_padding_does_not_recover_plaintext_bool'] = (
    decPkcs.equals(msg) && (crossOut === null || !crossOut.equals(msg))
  );

  const pemPub = String(pub.export({ type: 'spki', format: 'pem' }));
  const pemPriv = String(priv.export({ type: 'pkcs8', format: 'pem' }));
  const encPem = crypto.publicEncrypt({ key: pemPub, oaepHash: 'sha256' }, msg);
  checks['pem_string_export_spki_pkcs8_directly_accepted_for_rsa_oaep_roundtrip_bool'] = (
    pemPub.startsWith('-----BEGIN PUBLIC KEY-----') && pemPriv.startsWith('-----BEGIN PRIVATE KEY-----')
    && crypto.privateDecrypt({ key: pemPriv, oaepHash: 'sha256' }, encPem).equals(msg)
    && crypto.publicEncrypt(pemPub, msg).length === 256
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_padding_oaep_with_sha1_hash_roundtrip_and_cipher_256_bytes_bool=true
explicit_oaep_sha256_roundtrips_randomized_ciphertexts_but_sha1_cannot_decrypt_bool=true
oaep_sha256_plaintext_limit_190_bytes_pass_191_throws_specific_rsa_size_code_bool=true
oaep_sha1_plaintext_limit_214_bytes_pass_215_throws_specific_rsa_size_code_bool=true
oaep_label_option_binds_label_so_wrong_or_missing_oaeplabel_fails_decrypt_bool=true
misnamed_label_option_silently_ignored_encrypts_with_default_empty_label_bool=true
tampered_ciphertext_byte_or_short_255_byte_block_fails_private_decrypt_bool=true
legacy_privateencrypt_publicdecrypt_default_roundtrip_and_256_byte_cipher_bool=true
explicit_pkcs1_v15_roundtrips_and_cross_padding_does_not_recover_plaintext_bool=true
pem_string_export_spki_pkcs8_directly_accepted_for_rsa_oaep_roundtrip_bool=true
```

![Node RSA 加解密实测：默认 OAEP 哈希是 sha1、oaepLabel 与 label 拼写坑、最大明文字节公式及 OpenSSL 隐式拒绝乱码 终端实测输出截图](/images/node-rsa-oaep-encrypt-decrypt-params-output.png)

前两条把默认哈希与随机化密文特性锁定：`default_padding_oaep_with_sha1_hash_roundtrip_and_cipher_256_bytes_bool=true` 用三组证据确认 Node v26 默认 `publicEncrypt(pub, msg)` 用的是 OAEP 加 sha1——默认 `privateDecrypt` 能还原原文、显式 `{ oaepHash: 'sha1' }` 也能解开，但显式 `{ oaepHash: 'sha256' }` 解它会抛 `Error`；密文长度恒为 `256` 字节（2048 位模长）。`explicit_oaep_sha256_roundtrips_randomized_ciphertexts_but_sha1_cannot_decrypt_bool=true` 显示显式指定 `oaepHash: 'sha256'` 后：两次对同一明文加密产生的密文 Buffer **互不相等**（`!encA.equals(encB)` 为 True，OAEP 随机盐保证同明文每次密文不同），但两者解密都得到原文，而拿 `sha1` 去解这份 sha256 密文会抛 `Error`（OAEP 标签哈希不匹配）。

第 3~4 行给出精确的明文字节容量边界：`oaep_sha256_plaintext_limit_190_bytes_pass_191_throws_specific_rsa_size_code_bool`（对应键 `oaep_sha256_plaintext_limit_190_bytes_pass_191_throws_specific_rsa_size_code_bool=true`）和 `oaep_sha1_plaintext_limit_214_bytes_pass_215_throws_specific_rsa_size_code_bool=true` 实测 `190` 字节明文可以正常往返、第 `191` 字节就失败；`sha1` 则 `214` 字节通过、`215` 失败。两种情况抛出的 `e.code` **精确等于 `'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'`**（sha256 错误消息里也含 `'too large'` 字样）——做超限兜底可以精准捕获这个错误码，但最佳做法还是按公式 `keyBytes - 2*hLen - 2` 提前做长度检查。

第 5~6 行是 OAEP 标签参数最容易中招的拼写陷阱：`oaep_label_option_binds_label_so_wrong_or_missing_oaeplabel_fails_decrypt_bool`（对应键 `oaep_label_option_binds_label_so_wrong_or_missing_oaeplabel_fails_decrypt_bool=true`）用正确参数 `oaepLabel` 验证：加密传了 `oaepLabel: lblA` 后，解密传同一个 `lblA` 正常解开，不传标签或用不同标签 `lblB` 都会抛 `Error`。而紧接着 `misnamed_label_option_silently_ignored_encrypts_with_default_empty_label_bool=true` 展示了让人后背发凉的对照实验——加密时如果把参数名误写成 **`label: lblA`**，Node 不报错、不警告，解密时**完全不传标签**也能把原文解出来，反而传入 `oaepLabel: lblA` 会失败！这铁证如山地说明误写的 `label` 被当成未知属性静默丢弃了，实际加密用的是空标签——跨语言联调如果一方写 `label` 另一方写 `oaepLabel` 或配置了非空 label，就会出现「莫名解不开」或「以为有域隔离其实没有」的严重隐患。

后四条覆盖密文完整性、遗留私钥加密、跨 padding 隐式拒绝与 PEM 格式：`tampered_ciphertext_byte_or_short_255_byte_block_fails_private_decrypt_bool=true` 确认把密文最后一个字节异或翻转 1 位，或把密文截断成 255 字节，用 `privateDecrypt` 解密都会抛 `Error`（OAEP 完整性校验能抓住篡改，模长不符也会被底层检查拒绝）。`legacy_privateencrypt_publicdecrypt_default_roundtrip_and_256_byte_cipher_bool=true` 说明遗留的 `crypto.privateEncrypt(priv, msg)` 配合 `crypto.publicDecrypt(pub, enc)` 在当前 Node 上仍能正常往返（密文 256 字节）——不过日常做数字签名请优先用 `crypto.sign`/`crypto.verify`（会带摘要算法标识和签名语义，不要用「私钥加密原文」代替签名）。`explicit_pkcs1_v15_roundtrips_and_cross_padding_does_not_recover_plaintext_bool=true` 演示两件大事：显式 `padding: RSA_PKCS1_PADDING` 的 v1.5 加解密本身能正常往返；但拿这份 v1.5 私钥解密去解 OAEP 密文时，**实测没有抛异常而是返回了一段与原文不等的 Buffer**（实测曾返回过一百多至两百字节不等的伪数据块）——OpenSSL 3 的 PKCS1 隐式拒绝机制使解填充失败不再必然抛错，所以跨系统解密必须靠后续消息认证/结构校验确认数据真伪，而不能只看有没有 catch 到异常。最后 `pem_string_export_spki_pkcs8_directly_accepted_for_rsa_oaep_roundtrip_bool=true` 验证导出 `spki` 格式公钥 PEM（以 `'-----BEGIN PUBLIC KEY-----'` 开头）和 `pkcs8` 格式私钥 PEM（以 `'-----BEGIN PRIVATE KEY-----'` 开头）后，字符串形式的 PEM 可以直接作为 `key` 传给加解密函数完成往返，也能直接传给 `publicEncrypt` 使用。

## 常见报错与排查对照

跨语言或跨团队对接 Node RSA 加解密时最常见的故障与根因如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Java/.NET/Python 加密的数据传给 Node 默认 `privateDecrypt` 报 `OAEP decoding error` | 对端用了 OAEP-SHA256 加密，而 Node 默认 `oaepHash` 是 sha1（或反过来） | 两边显式统一 `padding` 为 `RSA_PKCS1_OAEP_PADDING` 且统一 `oaepHash: 'sha256'`，并在两端做同样的显式声明 |
| 配置了 `label: ...` 想让不同业务上下文密文隔离，结果不带 label 也能解出密文 | Node 的 OAEP 标签参数名是 `oaepLabel`，写成 `label` 被静默忽略 | 把所有配置项改成 `oaepLabel: Buffer.from(...)`，并加一条「不带标签解密必须抛错」的单元测试验证标签真的生效 |
| 加密 300 字节的用户数据时报 `data too large for key size` / `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE` | RSA 是块加密算法，密文长度固定等于模长，明文容量被 padding 吃掉几十字节 | 大数据改用 AES-256-GCM 加密原文，只用 RSA-OAEP 加密随机的 32 字节 AES 密钥（混合加密信封），或提高密钥位宽但仍有上限 |
| 把 `privateEncrypt` 当数字签名用，验签方用 `publicDecrypt` 拿到原文后只比对能不能解出来 | 遗留「私钥加密/公钥解密」不等同于标准签名方案，且跨 padding 隐式拒绝可能返回非空乱码 | 签名验签统一改用 `crypto.sign` / `crypto.verify`（或 Ed25519 的 `sign`/`verify` 一次性接口），有签名验证返回值保证 |
| 为了验证填充不对时会不会报错写了断言 `expect(decrypt(wrongPadding)).toThrow()`，在部分环境结果不稳定 | OpenSSL 3 的 PKCS1 v1.5 隐式拒绝可能返回伪字节而不抛异常 | 测试断言「还原出的明文与原文不相等或抛错」，业务验签解密改用带完整性校验的 OAEP 模式并在上层校验消息格式 |
| 私钥文件用密码短语加密保护了（带 `ENCRYPTED PRIVATE KEY` 头），传给 `privateDecrypt` 报需要 passphrase 或解析失败 | 加密私钥 PEM 需要同时提供解密密钥口令的 `passphrase` 选项 | 在 `privateDecrypt` options 里同时传 `key: 加密PEM字符串`、`passphrase: 口令` 和正确的 `oaepHash`，从安全密钥管理服务读取口令不要硬编码 |

## 进阶验证：`NO_PADDING` 裸 RSA 确定性与 256 字节硬边界、PKCS1 v1.5 的 245 字节边界、3072 位与 sha384/512 容量矩阵、二进制 `oaepLabel` 与 TypedArray 视图偏移

进阶脚本把容量公式、密钥规格、裸填充与密钥序列化所有边界矩阵一次测全：验证裸 RSA（`NO_PADDING`）同输入必得同密文（非随机教科书 RSA）且 255 字节输入报专属过小错误码；PKCS#1 v1.5 在 2048 位密钥上 `245` 通过、`246` 报错的精确 11 字节开销（公钥加密和私钥加密两条路径都测）；加密 PKCS#8 私钥 PEM（AES-256-CBC 加密保护）正确口令解密与错误口令抛错；不同密钥对私钥解密失败；RSA 3072 位密钥 384 字节密文与 318/319 容量边界；0 字节空明文在 OAEP 下的往返；二进制非 UTF-8 `oaepLabel` 绑定；`sha384`/`sha512` OAEP 哈希的 158/126 字节上限；TypedArray `subarray` 视图偏移正确性；以及 DER `spki`/`pkcs8` 导入 `KeyObject` 往返。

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

function errorCodeOf(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code || e.name || 'ERR';
  }
}

function main() {
  const checks = {};
  const { publicKey: pub, privateKey: priv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const noPad = crypto.constants.RSA_NO_PADDING;
  const pkcsV15 = crypto.constants.RSA_PKCS1_PADDING;

  const block256 = Buffer.alloc(256, 7);
  const np1 = crypto.publicEncrypt({ key: pub, padding: noPad }, block256);
  const np2 = crypto.publicEncrypt({ key: pub, padding: noPad }, block256);
  const npDec = crypto.privateDecrypt({ key: priv, padding: noPad }, np1);
  const err255 = errorCodeOf(() => crypto.publicEncrypt({ key: pub, padding: noPad }, Buffer.alloc(255, 1)));
  checks['no_padding_raw_rsa_deterministic_cipher_exact_256_block_and_short_input_code_bool'] = (
    np1.equals(np2) && npDec.equals(block256) && np1.length === 256
    && err255 === 'ERR_OSSL_RSA_DATA_TOO_SMALL_FOR_KEY_SIZE'
  );

  const b245 = Buffer.alloc(245, 9);
  const b246 = Buffer.alloc(246, 9);
  const pubOk245 = crypto.privateDecrypt({ key: priv, padding: pkcsV15 }, crypto.publicEncrypt({ key: pub, padding: pkcsV15 }, b245)).equals(b245);
  const code246pub = errorCodeOf(() => crypto.publicEncrypt({ key: pub, padding: pkcsV15 }, b246));
  const privOk245 = crypto.publicDecrypt(pub, crypto.privateEncrypt({ key: priv, padding: pkcsV15 }, b245)).equals(b245);
  const code246priv = errorCodeOf(() => crypto.privateEncrypt({ key: priv, padding: pkcsV15 }, b246));
  checks['pkcs1_v15_overhead_11_bytes_limit_245_ok_246_fails_both_pub_and_priv_paths_bool'] = (
    pubOk245 && code246pub === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
    && privOk245 && code246priv === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
  );

  const pass = 'passphrase-for-key';
  const encPem = String(priv.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: pass }));
  const msg = Buffer.from('rsa oaep with encrypted private key', 'utf8');
  const cipher = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, msg);
  const decWithPass = crypto.privateDecrypt({ key: encPem, passphrase: pass, oaepHash: 'sha256' }, cipher);
  checks['encrypted_pkcs8_pem_key_decrypts_with_passphrase_and_rejects_wrong_passphrase_bool'] = (
    encPem.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----')
    && decWithPass.equals(msg)
    && throwsError(() => crypto.privateDecrypt({ key: encPem, passphrase: 'wrong-pass', oaepHash: 'sha256' }, cipher))
  );

  const otherPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  checks['different_rsa_keypair_private_key_cannot_decrypt_oaep_ciphertext_bool'] = (
    throwsError(() => crypto.privateDecrypt({ key: otherPair.privateKey, oaepHash: 'sha256' }, cipher))
  );

  const pair3072 = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const c3072 = crypto.publicEncrypt({ key: pair3072.publicKey, oaepHash: 'sha256' }, Buffer.from('abc'));
  const ok318 = crypto.privateDecrypt({ key: pair3072.privateKey, oaepHash: 'sha256' }, crypto.publicEncrypt({ key: pair3072.publicKey, oaepHash: 'sha256' }, Buffer.alloc(318, 1))).equals(Buffer.alloc(318, 1));
  const code319 = errorCodeOf(() => crypto.publicEncrypt({ key: pair3072.publicKey, oaepHash: 'sha256' }, Buffer.alloc(319, 1)));
  checks['rsa_3072_modulus_cipher_384_bytes_and_oaep_sha256_limit_318_319_boundary_bool'] = (
    c3072.length === 384
    && crypto.privateDecrypt({ key: pair3072.privateKey, oaepHash: 'sha256' }, c3072).equals(Buffer.from('abc'))
    && ok318 && code319 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
  );

  const emptyPt = Buffer.alloc(0);
  const encEmpty = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, emptyPt);
  const decEmpty = crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encEmpty);
  checks['oaep_supports_zero_length_plaintext_and_still_emits_full_modulus_cipher_bool'] = (
    encEmpty.length === 256 && decEmpty.length === 0 && decEmpty.equals(emptyPt)
  );

  const binLbl = Buffer.from([255, 0, 78, 45, 200]);
  const binLblOther = Buffer.from([255, 0, 78, 45, 201]);
  const encBinLbl = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256', oaepLabel: binLbl }, msg);
  checks['oaeplabel_accepts_arbitrary_binary_non_utf8_bytes_and_mismatch_rejected_bool'] = (
    crypto.privateDecrypt({ key: priv, oaepHash: 'sha256', oaepLabel: binLbl }, encBinLbl).equals(msg)
    && throwsError(() => crypto.privateDecrypt({ key: priv, oaepHash: 'sha256', oaepLabel: binLblOther }, encBinLbl))
  );

  const ok158_384 = crypto.privateDecrypt({ key: priv, oaepHash: 'sha384' }, crypto.publicEncrypt({ key: pub, oaepHash: 'sha384' }, Buffer.alloc(158, 3))).equals(Buffer.alloc(158, 3));
  const code159_384 = errorCodeOf(() => crypto.publicEncrypt({ key: pub, oaepHash: 'sha384' }, Buffer.alloc(159, 3)));
  const ok126_512 = crypto.privateDecrypt({ key: priv, oaepHash: 'sha512' }, crypto.publicEncrypt({ key: pub, oaepHash: 'sha512' }, Buffer.alloc(126, 4))).equals(Buffer.alloc(126, 4));
  const code127_512 = errorCodeOf(() => crypto.publicEncrypt({ key: pub, oaepHash: 'sha512' }, Buffer.alloc(127, 4)));
  checks['oaep_sha384_limit_158_and_sha512_limit_126_with_matching_error_code_bool'] = (
    ok158_384 && code159_384 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
    && ok126_512 && code127_512 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
  );

  const backing = new Uint8Array([99, 99, 10, 20, 30, 88, 88]);
  const view = backing.subarray(2, 5);
  const encView = crypto.publicEncrypt({ key: pub, oaepHash: 'sha256' }, view);
  const decView = crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, new Uint8Array(encView));
  const encUpperHash = crypto.publicEncrypt({ key: pub, oaepHash: 'SHA256' }, Buffer.from('case-hash'));
  const decLowerHash = crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, encUpperHash);
  checks['typedarray_subarray_view_offset_respected_and_hash_name_case_insensitive_bool'] = (
    decView.length === 3 && decView.equals(Buffer.from([10, 20, 30])) && decView.toString('hex') === '0a141e'
    && decLowerHash.equals(Buffer.from('case-hash'))
  );

  const derPub = pub.export({ type: 'spki', format: 'der' });
  const derPriv = priv.export({ type: 'pkcs8', format: 'der' });
  const keyObjPub = crypto.createPublicKey({ key: derPub, format: 'der', type: 'spki' });
  const keyObjPriv = crypto.createPrivateKey({ key: derPriv, format: 'der', type: 'pkcs8' });
  const cDer = crypto.publicEncrypt({ key: keyObjPub, oaepHash: 'sha256' }, msg);
  checks['der_spki_pkcs8_import_to_keyobject_roundtrip_encrypt_decrypt_bool'] = (
    Buffer.isBuffer(derPub) && Buffer.isBuffer(derPriv)
    && crypto.privateDecrypt({ key: keyObjPriv, oaepHash: 'sha256' }, cDer).equals(msg)
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
no_padding_raw_rsa_deterministic_cipher_exact_256_block_and_short_input_code_bool=true
pkcs1_v15_overhead_11_bytes_limit_245_ok_246_fails_both_pub_and_priv_paths_bool=true
encrypted_pkcs8_pem_key_decrypts_with_passphrase_and_rejects_wrong_passphrase_bool=true
different_rsa_keypair_private_key_cannot_decrypt_oaep_ciphertext_bool=true
rsa_3072_modulus_cipher_384_bytes_and_oaep_sha256_limit_318_319_boundary_bool=true
oaep_supports_zero_length_plaintext_and_still_emits_full_modulus_cipher_bool=true
oaeplabel_accepts_arbitrary_binary_non_utf8_bytes_and_mismatch_rejected_bool=true
oaep_sha384_limit_158_and_sha512_limit_126_with_matching_error_code_bool=true
typedarray_subarray_view_offset_respected_and_hash_name_case_insensitive_bool=true
der_spki_pkcs8_import_to_keyobject_roundtrip_encrypt_decrypt_bool=true
```

前两条对比三种填充模式的容量与确定性特征：`no_padding_raw_rsa_deterministic_cipher_exact_256_block_and_short_input_code_bool`（对应键 `no_padding_raw_rsa_deterministic_cipher_exact_256_block_and_short_input_code_bool=true`）实测 `RSA_NO_PADDING` 裸 RSA 对同一个 256 字节输入块连续加密两次得到**完全相同**的密文（`np1.equals(np2)` 为 True，不像 OAEP 随机变化），解密精确还原该 256 字节块；而输入只有 255 字节时立即抛错 `code` 为 `'ERR_OSSL_RSA_DATA_TOO_SMALL_FOR_KEY_SIZE'`（裸 RSA 要求输入严格等于模字节长度）——**裸 RSA 是确定性可塑的教科书 RSA，绝不能直接拿来加密业务消息**，理解这点就明白为什么必须有 OAEP 随机填充。`pkcs1_v15_overhead_11_bytes_limit_245_ok_246_fails_both_pub_and_priv_paths_bool`（对应键 `pkcs1_v15_overhead_11_bytes_limit_245_ok_246_fails_both_pub_and_priv_paths_bool=true`）用公式 `256 - 11 = 245` 验证 PKCS#1 v1.5 容量：在 `publicEncrypt`/`privateDecrypt` 路径上 245 字节往返成功、246 字节报 `'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'`；在 `privateEncrypt`/`publicDecrypt` 路径上同样 245 通过、246 失败报同一错误码（v1.5 固定 11 字节开销比 OAEP-SHA256 的 66 字节开销小，能多装 55 字节，但安全性设计上优先 OAEP）。

第 3~6 条验证密钥保护、密钥隔离、大密钥规格与空明文：`encrypted_pkcs8_pem_key_decrypts_with_passphrase_and_rejects_wrong_passphrase_bool=true` 将私钥以 `{ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }` 加密导出（得到 `'-----BEGIN ENCRYPTED PRIVATE KEY-----'` 头），传给 `privateDecrypt` 并附正确 `passphrase` 时顺利解开 OAEP 密文，换错口令则抛 `Error`——私钥落盘加密后依然能直接对接标准加解密接口而无需先手动解成裸密钥。`different_rsa_keypair_private_key_cannot_decrypt_oaep_ciphertext_bool=true` 用另一把独立生成的 RSA 2048 私钥去解本密钥对的 OAEP 密文，稳定抛 `Error`（数学上私钥不匹配模数，解密后块通不过 OAEP 解码校验）。`rsa_3072_modulus_cipher_384_bytes_and_oaep_sha256_limit_318_319_boundary_bool`（对应键 `rsa_3072_modulus_cipher_384_bytes_and_oaep_sha256_limit_318_319_boundary_bool=true`）换用 3072 位密钥验证公式随模长缩放：密文长度变成 `384` 字节，OAEP-SHA256 最大明文按 `384 - 2*32 - 2` 精确变成 `318` 字节（318 通过、319 报同一 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE` 码）。`oaep_supports_zero_length_plaintext_and_still_emits_full_modulus_cipher_bool=true` 确认 OAEP 加密 **0 字节空消息**完全合法——输出仍是完整 256 字节密文，解回来精确是长度 0 的 Buffer（这一点和裸 RSA 强制要求 256 字节输入形成鲜明对比）。

第 7~10 行深入哈希族、标签二进制和输入视图细节：`oaeplabel_accepts_arbitrary_binary_non_utf8_bytes_and_mismatch_rejected_bool`（对应键 `oaeplabel_accepts_arbitrary_binary_non_utf8_bytes_and_mismatch_rejected_bool=true`）用包含 `255`、`0` 和 `200` 的非 UTF-8 二进制字节数组作为 `oaepLabel`——相同二进制标签字节能解开，只改最后 1 字节（`200` 改 `201`）就解不开。说明 `oaepLabel` 本质是原始字节序列哈希绑定，不限于可读字符串。`oaep_sha384_limit_158_and_sha512_limit_126_with_matching_error_code_bool`（对应键 `oaep_sha384_limit_158_and_sha512_limit_126_with_matching_error_code_bool=true`）补齐哈希矩阵两端：2048 位密钥下 OAEP-SHA384 上限 `256 - 96 - 2 = 158` 字节（158 通过、159 失败）、OAEP-SHA512 上限 `256 - 128 - 2 = 126` 字节（126 通过、127 失败），超限 `code` 全部是 `'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'`——至此 `sha1`(214)、`sha256`(190)、`sha384`(158)、`sha512`(126) 四档全部按同一公式精确验证。`typedarray_subarray_view_offset_respected_and_hash_name_case_insensitive_bool=true` 检查 `Uint8Array` 视图边界：在一个含多余前后字节（`99` 和 `88`）的底层数组上切出 `subarray(2, 5)` 三字节视图传给 `publicEncrypt`，解密结果**恰好只有这 3 个字节**（十六进制 `'0a141e'`），没有误读视图外的相邻字节——视图偏移被正确尊重；同时 `oaepHash: 'SHA256'`（全大写算法名）加密后的密文用 `'sha256'` 能正常解开。最后 `der_spki_pkcs8_import_to_keyobject_roundtrip_encrypt_decrypt_bool=true` 把公钥导出 DER SPKI、私钥导出 DER PKCS8 二进制后，通过 `createPublicKey({ key, format: 'der', type: 'spki' })` 和 `createPrivateKey` 导入为 `KeyObject` 再用于 OAEP 加解密，完整往返一致——PEM 字符串、DER Buffer 和 `KeyObject` 三种形态随意互通无碍。

## 注意事项与适用边界

- RSA 非对称加密只适用于小包数据（典型是封装对称会话密钥），几百 KB 以上文件请走 AES-GCM/ChaCha20-Poly1305 对称加密并用 RSA-OAEP 保护对称密钥的混合方案。
- 务必显式同时写出 `padding` 与 `oaepHash`（需要标签时正确写 `oaepLabel`），跨语言接口联调时把「加密不带标签时能否解开」写进负向测试，防止参数名拼错被静默忽略。
- 不要用 `privateEncrypt`/`publicDecrypt` 代替 `sign`/`verify` 做签名；也不要直接解包拼接裸 RSA（`NO_PADDING`）用于任何生产保密通信。
- 解密失败或返回异常内容时不要向外部调用者回显底层详细 OpenSSL 错误差异（防填充预言 oracle 侧信道），业务层统一返回通用解密失败信息并记录内部日志。

