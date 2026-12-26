---
title: Node.js KeyObject 导出与导入避坑：DER/JWK 参数包装、KeyObject 入参限制与 toCryptoKey 转换
slug: node-crypto-keyobject-export-import-jwk
summary: 实测 KeyObject 导出导入包装、JWK 格式与 toCryptoKey 用法。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-02'
publishedAt: '2026-10-02'
tags:
- nodejs
- crypto
- keyobject
- jwk
---

Node.js 的 KeyObject 导入时直接传裸 DER Buffer 会报 OpenSSL 解码失败、直接传 JWK 对象会报参数类型错误，而对已经是 public 的 KeyObject 再调 `createPublicKey` 同样会抛类型错误，这三个限制文档里分散且极易踩中。

在 Node.js 里做非对称加密、Ed25519 签名或 HMAC 密钥管理时，`crypto.generateKeyPairSync`、`crypto.createSecretKey` 返回的都是 `KeyObject` 实例，而不是普通的 PEM 字符串或字节 Buffer。`KeyObject` 把密钥材料和类型信息封装在原生句柄里，不主动导出就拿不到原始字节，减少了密钥在 JS 堆里乱飞的风险。

但真正把密钥存进 KMS、数据库、JWKS 配置或跨服务分发时，导入导出的细节很容易卡人：公钥导出成 DER 后是 44 字节的 Buffer，你把 `createPublicKey(derBuffer)` 直接一传，OpenSSL 直接抛 `ERR_OSSL_UNSUPPORTED`（`DECODER routines::unsupported`）；公钥 `export({ format: 'jwk' })` 得到一个普通 JS 对象 `{ kty, crv, x }`，你再把 `{ key: jwk }` 漏掉 `format: 'jwk'` 或直接 `createPublicKey(jwk)`，又抛 `ERR_INVALID_ARG_TYPE`。对称 `SecretKey` 更特殊：`export()` 不接受 `'raw'` 或 `'der'` 格式（允许的是 `'buffer'`、`'jwk'` 或省略 `format`），而且 `createSecretKey` 根本不收 KeyObject 参数，也不直接收完整 JWK 对象。

本篇在 Node.js v26.13.1 上系统实测了三类 `KeyObject`（`public`、`private`、`secret`）的属性、导出选项约束、各种导入包装形式、KeyObject 直接作为函数入参时的精确报错码，以及 Node 26 中 `toCryptoKey` 与 WebCrypto 的互操作方式。

## 操作与核心参数

下面这份核心示例全程在内存中生成临时 Ed25519 密钥对和 16 字节对称密钥，不读写任何文件，覆盖类型识别、三种导出格式、正确的导入包装、KeyObject 直接入参限制、安全日志打印、签名验签和 `toCryptoKey` 转换。

保存为 `.mjs` 文件即可用 Node 26 直接运行（不会产生 stderr 警告）：

```javascript
import crypto from 'node:crypto';
import util from 'node:util';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const sk = crypto.createSecretKey(Buffer.from('00112233445566778899aabbccddeeff', 'hex'));

console.log('instanceof KeyObject =', publicKey instanceof crypto.KeyObject, '| tag =', Object.prototype.toString.call(publicKey));
console.log('type / asymType / symSize =', publicKey.type, publicKey.asymmetricKeyType, sk.symmetricKeySize);

// 导出：SPKI DER 是 Buffer，PEM 是字符串，JWK 是对象
const der = publicKey.export({ type: 'spki', format: 'der' });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
const jwk = publicKey.export({ format: 'jwk' });
console.log('der len =', der.length, '| jwk keys =', Object.keys(jwk).sort().join(','));

// 导入坑点：裸 DER Buffer 必须包成 { key, format, type }，JWK 要包 { key, format: 'jwk' }
const fromDer = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
const fromJwk = crypto.createPublicKey({ key: jwk, format: 'jwk' });
console.log('roundtrip equals der/jwk =', fromDer.equals(publicKey), fromJwk.equals(publicKey));

// createPublicKey 只接受 private KeyObject 作为 KeyObject 输入来推导公钥
console.log('from private KeyObject equals =', crypto.createPublicKey(privateKey).equals(publicKey));
try {
  crypto.createPublicKey(publicKey);
} catch (e) {
  console.log('createPublicKey(public KeyObject) ->', e.code);
}

// SecretKey 默认导出就是原始 Buffer
console.log('secret export default Buffer len =', sk.export().length, '| jwk kty =', sk.export({ format: 'jwk' }).kty);

// 日志打印安全：util.inspect 不输出密钥字节
console.log('inspect private =', util.inspect(privateKey));

// Ed25519 签名（算法参数传 null）与 JWK 公钥验签
const msg = Buffer.from('hello keyobject');
const sig = crypto.sign(null, msg, privateKey);
console.log('sig bytes =', sig.length, '| verify orig/jwk =', crypto.verify(null, msg, publicKey, sig), crypto.verify(null, msg, fromJwk, sig));

// Node 26 toCryptoKey 三个位置参数：(algorithm, extractable, keyUsages)
const ck = await sk.toCryptoKey({ name: 'AES-CBC' }, true, ['encrypt', 'decrypt']);
console.log('toCryptoKey -> type/alg/len =', ck.type, ck.algorithm.name, ck.algorithm.length);
```

| 易错点 | 实测支持的形式与返回值 | 易错点 |
|---|---|---|
| 公钥导出 `export({ type: 'spki', format })` | format 为 `'pem'` 返回字符串（`-----BEGIN PUBLIC KEY-----` 头）；format 为 `'der'` 返回 Buffer（Ed25519 下长 44 字节）；format 为 `'jwk'` 返回 `{ kty:'OKP', crv:'Ed25519', x }` 对象 | 导出 JWK 时不需要也不能省略成默认调用——`export()` 不传 options 会抛错 |
| 公钥导入 `createPublicKey(...)` | PEM 字符串可直接传；DER 必须传 `{ key: derBuf, format: 'der', type: 'spki' }`；JWK 必须传 `{ key: jwkObj, format: 'jwk' }` | 直接传裸 DER Buffer 报 `ERR_OSSL_UNSUPPORTED`；直接传裸 JWK 对象报 `ERR_INVALID_ARG_TYPE` |
| 私钥导出与导入 `createPrivateKey` | PKCS8 PEM/DER 对应 `{ type: 'pkcs8', format }`；JWK 含 `kty,crv,x,d` 四个字段；导入 JWK 同样要 `{ key: jwk, format: 'jwk' }` 包装 | 私钥 JWK 比公钥多私钥参数 `d`（Ed25519 下也是 43 字符 base64url） |
| 对称密钥 `SecretKey` 导出 | 默认 `export()` 等价 `export({ format: 'buffer' })` 返回原始字节 Buffer；`format: 'jwk'` 返回 `{ kty: 'oct', k }` | 传 `{ format: 'raw' }` 或 `{ format: 'der' }` 抛 `ERR_INVALID_ARG_VALUE`（只接受 undefined、`'buffer'`、`'jwk'`） |
| 对称密钥导入 `createSecretKey` | 接收 `(buffer[, encoding])` 或 `(string, encoding)`，例如 hex/base64url 编码字符串指定编码导入 | 直接传 JWK 对象、传 `{ format: 'jwk' }` 或传其他 KeyObject 都报 `ERR_INVALID_ARG_TYPE`；导入 JWK 需自己取 `jwk.k` 用 `'base64url'` 解 |
| 识别与比较 `instanceof` / `Object.prototype.toString` / `equals` | 实例满足 `keyObj instanceof crypto.KeyObject` 且 tag 为 `[object KeyObject]`；`equals` 只接受 KeyObject 参数（非 KeyObject 抛 `ERR_INVALID_ARG_TYPE`） | 不要去找 `crypto.isKeyObject`（本机 Node 26 未导出该函数）；`equals` 对不同密钥返回 false 而非抛错 |

## 把密钥配置进 JWKS 或环境变量时的常见报错对照

场景一：你在服务启动时从环境变量读取一段 base64 编码的公钥 DER 字符串。解码后得到一个 Node `Buffer`，顺手写 `crypto.createPublicKey(buf)`——崩了，报 `ERR_OSSL_UNSUPPORTED`，`opensslErrorStack` 里写着 `error:1E08010C:DECODER routines::unsupported`。很多人第一反应是「公钥格式坏了、是不是 base64 少解码了一截」，于是反复重新导出密钥。实测同一份 DER 字节完好无损，只是 Node 的 `createPublicKey(buffer)` 对裸 Buffer 默认按字符串 PEM 格式（或特定默认格式）去解析，遇到二进制 DER 头自然解不出来。只要改成对象参数 `crypto.createPublicKey({ key: buf, format: 'der', type: 'spki' })` 立刻成功且 `.equals(publicKey)` 为 True。PEM 字符串之所以能不包对象直接传，是因为 Node 能从文本头 `-----BEGIN PUBLIC KEY-----` 自动嗅探 PEM 结构。

场景二：从 JWKS 端点拿到一个标准 JWK JSON 对象 `{ kty: 'OKP', crv: 'Ed25519', x: '...' }`，写 `crypto.createPublicKey(jwk)` 报 `ERR_INVALID_ARG_TYPE`；改成 `crypto.createPublicKey({ key: jwk, format: 'jwk' })` 就成功。对称密钥 `SecretKey` 的 JWK 更绕：你导出的 JWK 是 `{ kty: 'oct', k: '...' }`（`k` 是无填充 base64url，16 字节密钥对应长度 22 的字符串），但实测 `crypto.createSecretKey(jwk)`、`crypto.createSecretKey(jwk, { format: 'jwk' })` **全部**抛 `ERR_INVALID_ARG_TYPE`！在 Node 26 本机导入对称 JWK 最稳妥的方式是显式取字段解码：`crypto.createSecretKey(jwk.k, 'base64url')`，导入后 `.equals(sk)` 为 True、`symmetricKeySize` 仍是 16。

场景三：手里已经有一个 `publicKey`（KeyObject 实例），代码想写 `crypto.createPublicKey(publicKey)` 统一处理「入参可能是 PEM 也可能是 KeyObject」，结果报 `ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE: Invalid key object type public, expected private`。原因是 `createPublicKey` 收到 KeyObject 类型参数时，设计用途是「从私钥 KeyObject 推导出对应公钥」，所以它只接受 `private` 类型的 KeyObject；传 PEM/DER/JWK 包装对象则可以，传 KeyObject 本身就必须是私钥。同样 `createPrivateKey` 连私钥 KeyObject 都不收（传私钥 KeyObject 也抛 `ERR_INVALID_ARG_TYPE`），必须先 `export` 成字节或字符串再导入——如果目标只是把已有 KeyObject 规范化或克隆，直接用 `.equals()` 比较或保留原引用即可，不必画蛇添足再过一遍工厂函数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';
import util from 'node:util';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errCode = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return e.code || e.name; }
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const sk = crypto.createSecretKey(Buffer.from('00112233445566778899aabbccddeeff', 'hex'));

test('instanceof_KeyObject_and_tag_and_export_type_methods_present', () =>
  publicKey instanceof crypto.KeyObject && sk instanceof crypto.KeyObject &&
  Object.prototype.toString.call(publicKey) === '[object KeyObject]' &&
  typeof publicKey.export === 'function' && typeof publicKey.equals === 'function' && typeof publicKey.toCryptoKey === 'function');

test('secret_key_type_and_symmetric_size_and_asymmetric_props_undefined', () =>
  sk.type === 'secret' && sk.symmetricKeySize === 16 &&
  sk.asymmetricKeyType === undefined && sk.symmetricKeySize !== undefined);

test('ed25519_key_type_and_asymmetric_type_and_symmetric_size_undefined', () =>
  publicKey.type === 'public' && privateKey.type === 'private' &&
  publicKey.asymmetricKeyType === 'ed25519' && privateKey.asymmetricKeyType === 'ed25519' &&
  publicKey.symmetricKeySize === undefined && publicKey.asymmetricKeySize === undefined);

test('ed25519_spki_der_44_bytes_and_pem_header_and_roundtrip_equals', () => {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const backDer = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  const backPem = crypto.createPublicKey(pem);
  return Buffer.isBuffer(der) && der.length === 44 &&
    String(pem).startsWith('-----BEGIN PUBLIC KEY-----') &&
    backDer.equals(publicKey) && backPem.equals(publicKey);
});

test('bare_der_buffer_without_format_type_wrapper_fails_openssl_decode', () =>
  errCode(() => crypto.createPublicKey(publicKey.export({ type: 'spki', format: 'der' }))) === 'ERR_OSSL_UNSUPPORTED');

test('jwk_import_requires_wrapped_object_with_format_jwk_direct_object_fails', () => {
  const pubJwk = publicKey.export({ format: 'jwk' });
  const viaWrap = crypto.createPublicKey({ key: pubJwk, format: 'jwk' });
  return viaWrap.equals(publicKey) &&
    errCode(() => crypto.createPublicKey(pubJwk)) === 'ERR_INVALID_ARG_TYPE';
});

test('ed25519_public_jwk_fields_kty_crv_x_no_d_and_base64url_lengths', () => {
  const j = publicKey.export({ format: 'jwk' });
  return Object.keys(j).sort().join(',') === 'crv,kty,x' &&
    j.kty === 'OKP' && j.crv === 'Ed25519' && j.x.length === 43 &&
    !('d' in j) && !('ext' in j);
});

test('private_jwk_has_d_and_pkcs8_export_import_roundtrip', () => {
  const j = privateKey.export({ format: 'jwk' });
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return Object.keys(j).sort().join(',') === 'crv,d,kty,x' &&
    j.kty === 'OKP' && j.crv === 'Ed25519' && j.d.length === 43 && j.x.length === 43 &&
    crypto.createPrivateKey({ key: j, format: 'jwk' }).equals(privateKey) &&
    crypto.createPrivateKey(pkcs8).equals(privateKey) &&
    String(pkcs8).startsWith('-----BEGIN PRIVATE KEY-----');
});

test('secret_key_export_only_buffer_or_jwk_and_base64url_roundtrip', () => {
  const defExp = sk.export();
  const bufExp = sk.export({ format: 'buffer' });
  const j = sk.export({ format: 'jwk' });
  const back = crypto.createSecretKey(j.k, 'base64url');
  return Buffer.isBuffer(defExp) && defExp.length === 16 &&
    Buffer.isBuffer(bufExp) && bufExp.equals(defExp) &&
    j.kty === 'oct' && j.k.length === 22 && Object.keys(j).sort().join(',') === 'k,kty' &&
    back.equals(sk) &&
    errCode(() => sk.export({ format: 'raw' })) === 'ERR_INVALID_ARG_VALUE' &&
    errCode(() => sk.export({ format: 'der', type: 'pkcs8' })) === 'ERR_INVALID_ARG_VALUE';
});

test('util_inspect_hides_private_material_for_all_three_keyobject_kinds', () =>
  util.inspect(publicKey) === 'PublicKeyObject [KeyObject] {}' &&
  util.inspect(privateKey) === 'PrivateKeyObject [KeyObject] {}' &&
  util.inspect(sk) === 'SecretKeyObject [KeyObject] {}');

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
instanceof_KeyObject_and_tag_and_export_type_methods_present=true
secret_key_type_and_symmetric_size_and_asymmetric_props_undefined=true
ed25519_key_type_and_asymmetric_type_and_symmetric_size_undefined=true
ed25519_spki_der_44_bytes_and_pem_header_and_roundtrip_equals=true
bare_der_buffer_without_format_type_wrapper_fails_openssl_decode=true
jwk_import_requires_wrapped_object_with_format_jwk_direct_object_fails=true
ed25519_public_jwk_fields_kty_crv_x_no_d_and_base64url_lengths=true
private_jwk_has_d_and_pkcs8_export_import_roundtrip=true
secret_key_export_only_buffer_or_jwk_and_base64url_roundtrip=true
util_inspect_hides_private_material_for_all_three_keyobject_kinds=true
```

![Node.js KeyObject 导出与导入避坑：DER/JWK 参数包装、KeyObject 入参限制与 toCryptoKey 转换 终端实测输出截图](/images/node-crypto-keyobject-export-import-jwk-output.png)

基础脚本 10 条全 `=true`，把日常属性与导入导出事实归纳如下：

- 类型与属性三态：`instanceof_KeyObject_and_tag_and_export_type_methods_present=true` 确认 `publicKey instanceof crypto.KeyObject` 为 True，`Object.prototype.toString.call(publicKey)` 精确为 `'[object KeyObject]'`（它的原型链有内部多层子类如 PublicKeyObject、AsymmetricKeyObject、KeyObject，所以用 `instanceof crypto.KeyObject` 判断最稳）。`secret_key_type_and_symmetric_size_and_asymmetric_props_undefined=true` 与 `ed25519_key_type_and_asymmetric_type_and_symmetric_size_undefined=true` 给出对称与不对称属性的清晰分工：SecretKey 的 `type` 是 `'secret'`、`symmetricKeySize` 是字节数（16），而 `asymmetricKeyType` 是 `undefined`；非对称公/私钥的 `type` 分别是 `'public'`/`'private'`、`asymmetricKeyType` 是 `'ed25519'`，而 `symmetricKeySize` 和 `asymmetricKeySize` 都是 `undefined`（注意：KeyObject 上**没有** `asymmetricKeySize` 属性！RSA 模长等信息要从 `asymmetricKeyDetails` 取，见进阶部分）。
- 公钥 PEM/DER 与裸 Buffer 陷阱：`ed25519_spki_der_44_bytes_and_pem_header_and_roundtrip_equals=true` 确认 Ed25519 公钥 SPKI DER 是长度 **44** 的 Buffer、PEM 以 `-----BEGIN PUBLIC KEY-----` 开头，正确包装导入后 `equals` 都为 True。`bare_der_buffer_without_format_type_wrapper_fails_openssl_decode=true` 固定了裸传 Buffer 抛 `ERR_OSSL_UNSUPPORTED` 的现象。
- JWK 字段与导入包装：`jwk_import_requires_wrapped_object_with_format_jwk_direct_object_fails=true` 确认 `{ key: jwk, format: 'jwk' }` 导入成功而裸传 JWK 对象抛 `ERR_INVALID_ARG_TYPE`。`ed25519_public_jwk_fields_kty_crv_x_no_d_and_base64url_lengths=true` 与 `private_jwk_has_d_and_pkcs8_export_import_roundtrip=true` 显示公钥 JWK 键集合恰好是 `crv,kty,x`（无 `d` 也无 `ext`，除非显式配置），私钥 JWK 键集合是 `crv,d,kty,x`；`kty` 为 `'OKP'`、`crv` 为 `'Ed25519'`，`x` 和 `d` 都是 43 字符 base64url（无 `=` 填充）。PKCS8 私钥 PEM 头是 `-----BEGIN PRIVATE KEY-----`（不是带算法名的 `BEGIN ED25519 PRIVATE KEY`）。
- SecretKey 导出与日志安全：`secret_key_export_only_buffer_or_jwk_and_base64url_roundtrip=true` 确认默认 `export()` 返回原始 16 字节 Buffer、`format: 'buffer'` 相同，`jwk` 键集合只有 `k,kty`（`kty` 对应值 `'oct'`，`k` 长度 22），用 `createSecretKey(j.k, 'base64url')` 可精确还原，而 `'raw'` 和 `'der'` 都抛 `ERR_INVALID_ARG_VALUE`。`util_inspect_hides_private_material_for_all_three_keyobject_kinds=true` 给出三个精确字符串：公钥 `'PublicKeyObject [KeyObject] {}'`、私钥 `'PrivateKeyObject [KeyObject] {}'`、对称 `'SecretKeyObject [KeyObject] {}'`——`console.log`/`util.inspect` 默认不泄露任何密钥字节，记录对象摘要很安全。

## 常见报错与排查对照

下面汇总 KeyObject 导出、导入与比较时的高频报错码与真实触发条件，方便对着 `err.code` 快速定位是「格式没指定」还是「入参类型不支持」。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Error code ERR_OSSL_UNSUPPORTED（DECODER routines::unsupported） | 把 DER 二进制 Buffer 直接传给 `createPublicKey(buf)` 或 `createPrivateKey(buf)` 未指定 `format: 'der'` | 改成对象参数：`{ key: derBuf, format: 'der', type: 'spki' }`（公钥）或 `type: 'pkcs8'`（私钥） |
| TypeError code ERR_INVALID_ARG_TYPE（createPublicKey 收到 plain object） | 直接传 JWK 对象给 `createPublicKey(jwk)` 或 `createPrivateKey(jwk)` | 包装成 `{ key: jwkObj, format: 'jwk' }` 再传入 |
| TypeError code ERR_INVALID_ARG_TYPE（options 参数相关） | 调用 `keyObj.export()` 不传参数或写 `export('utf8')` 传字符串 | 始终传选项对象，如 `export({ type: 'spki', format: 'pem' })`；格式名放 `format` 属性里 |
| TypeError code ERR_INVALID_ARG_VALUE：format must be one of undefined, buffer, jwk | 对 SecretKey 调用 `export({ format: 'raw' })` 或 `export({ format: 'der' })` | SecretKey 导出原始字节用默认 `export()` 或 `{ format: 'buffer' }` |
| TypeError code ERR_INVALID_ARG_TYPE：Invalid key object type public, expected private（错误码 ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE） | 把已是 `public` 类型的 KeyObject 传给 `createPublicKey` | 需要公钥时先判断 `keyObj.type === 'public'` 直接复用；只有 `private` KeyObject 才用 `createPublicKey` 推导公钥 |
| TypeError code ERR_INVALID_ARG_TYPE：otherKeyObject must be an instance of KeyObject | 拿 `keyObj.equals(buffer)` 或 `keyObj.equals(pemString)` 去比较字符串/Buffer | 先把外部材料导入成 KeyObject 再 `.equals()` 比较，或用 Buffer 字节比较原始公钥 DER |

## 进阶实测：asymmetricKeyDetails 的 BigInt 指数、签名验签与 toCryptoKey 位置参数

进阶脚本覆盖了对象元数据、签名集成与 WebCrypto 互操作三层进阶能力。

先说 `asymmetricKeyDetails`：非对称 KeyObject 在这个只读 getter 上返回一个普通对象。实测 RSA 公钥返回 `{ modulusLength: 2048, publicExponent: 65537n }`——注意 `publicExponent` 的类型是 **bigint**（值 `65537n`，转字符串才是 `'65537'`），不是 Number 也不是 Buffer；而 Ed25519 公钥的 `asymmetricKeyDetails` 是空对象 `{}`（键数量为 0，不是 null）。这就是为什么拿 `asymmetricKeySize` 属性会拿到 `undefined`：对称密钥看 `symmetricKeySize`，非对称密钥具体参数看 `asymmetricKeyDetails`。

再看 `toCryptoKey`：Node 26 的 `KeyObject.prototype.toCryptoKey` 方法签名长度 `.length` 是 **3**，接收的是三个位置参数 `(algorithm, extractable, keyUsages)`，而不是单个选项对象！如果你写成 `keyObj.toCryptoKey({ algorithm: ..., extractable: true, keyUsages: [...] })`，内部 WebIDL 归一化器会把第一个参数当成 algorithm 字典去取 `.name`，结果抛出 `ERR_MISSING_OPTION`（`passed algorithm ... 'name' is required`）。正确姿势例如 `await publicKey.toCryptoKey({ name: 'Ed25519' }, true, ['verify'])` 和 `await secretKey.toCryptoKey({ name: 'AES-CBC' }, true, ['encrypt', 'decrypt'])`。

```javascript
import crypto from 'node:crypto';

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const errCode = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return e.code || e.name; }
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const sk = crypto.createSecretKey('00112233445566778899aabbccddeeff', 'hex');

await test('createPublicKey_accepts_private_keyobject_derives_public_but_rejects_public_keyobject', () =>
  crypto.createPublicKey(privateKey).equals(publicKey) &&
  crypto.createPublicKey(privateKey).type === 'public' &&
  errCode(() => crypto.createPublicKey(publicKey)) === 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE');

await test('createPrivateKey_and_createSecretKey_reject_keyobject_as_key_argument', () =>
  errCode(() => crypto.createPrivateKey(privateKey)) === 'ERR_INVALID_ARG_TYPE' &&
  errCode(() => crypto.createPrivateKey(publicKey)) === 'ERR_INVALID_ARG_TYPE' &&
  errCode(() => crypto.createSecretKey(sk)) === 'ERR_INVALID_ARG_TYPE');

await test('export_without_options_or_string_options_throws_invalid_arg_type', () =>
  errCode(() => publicKey.export()) === 'ERR_INVALID_ARG_TYPE' &&
  errCode(() => publicKey.export('utf8')) === 'ERR_INVALID_ARG_TYPE');

await test('equals_strict_keyobject_argument_and_false_across_different_keys', () =>
  publicKey.equals(publicKey) &&
  publicKey.equals(crypto.createPublicKey({ key: publicKey.export({ format: 'jwk' }), format: 'jwk' })) &&
  !publicKey.equals(privateKey) && !publicKey.equals(rsa.publicKey) && !sk.equals(crypto.createSecretKey(Buffer.alloc(16))) &&
  errCode(() => publicKey.equals(Buffer.from('x'))) === 'ERR_INVALID_ARG_TYPE');

await test('rsa_asymmetricKeyDetails_modulusLength_2048_and_publicExponent_bigint_65537', () => {
  const d = rsa.publicKey.asymmetricKeyDetails;
  return d && d.modulusLength === 2048 && typeof d.publicExponent === 'bigint' && d.publicExponent === 65537n &&
    Object.keys(d).sort().join(',') === 'modulusLength,publicExponent' &&
    typeof publicKey.asymmetricKeyDetails === 'object' && Object.keys(publicKey.asymmetricKeyDetails).length === 0;
});

await test('rsa_public_jwk_fields_kty_n_e_and_roundtrip_and_verify_signature', () => {
  const j = rsa.publicKey.export({ format: 'jwk' });
  const back = crypto.createPublicKey({ key: j, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from('rsa message'), rsa.privateKey);
  return j.kty === 'RSA' && j.n.length > 300 && j.e === 'AQAB' && 'd' in rsa.privateKey.export({ format: 'jwk' }) &&
    back.equals(rsa.publicKey) && crypto.verify('sha256', Buffer.from('rsa message'), back, sig);
});

await test('ed25519_sign_null_algorithm_64_bytes_and_verify_roundtrip_with_jwk_public', () => {
  const msg = Buffer.from('hello msg');
  const sig = crypto.sign(null, msg, privateKey);
  const pubBack = crypto.createPublicKey({ key: publicKey.export({ format: 'jwk' }), format: 'jwk' });
  return sig.length === 64 &&
    crypto.verify(null, msg, publicKey, sig) &&
    crypto.verify(null, msg, pubBack, sig) &&
    !crypto.verify(null, Buffer.from('hello tampered'), publicKey, sig);
});

await test('toCryptoKey_positional_three_args_public_exportable_to_raw_32_bytes', async () => {
  if (publicKey.toCryptoKey.length !== 3) return false;
  const ck = await publicKey.toCryptoKey({ name: 'Ed25519' }, true, ['verify']);
  const raw = await crypto.webcrypto.subtle.exportKey('raw', ck);
  return ck.type === 'public' && ck.extractable === true && ck.algorithm.name === 'Ed25519' &&
    ck.usages.join(',') === 'verify' && raw.byteLength === 32;
});

await test('toCryptoKey_secret_aes128_and_private_nonextractable_flags_respected', async () => {
  const ckSec = await sk.toCryptoKey({ name: 'AES-CBC' }, true, ['encrypt', 'decrypt']);
  const ckPriv = await privateKey.toCryptoKey({ name: 'Ed25519' }, false, ['sign']);
  return ckSec.type === 'secret' && ckSec.algorithm.name === 'AES-CBC' && ckSec.algorithm.length === 128 &&
    ckSec.usages.join(',') === 'encrypt,decrypt' && ckSec.extractable === true &&
    ckPriv.type === 'private' && ckPriv.extractable === false && ckPriv.usages.join(',') === 'sign';
});

await test('secret_key_import_from_hex_or_utf8_string_and_jwk_createSecretKey_variants_fail_cleanly', () =>
  sk.symmetricKeySize === 16 &&
  crypto.createSecretKey('abcd').symmetricKeySize === 4 &&
  errCode(() => crypto.createSecretKey(sk.export({ format: 'jwk' }), { format: 'jwk' })) === 'ERR_INVALID_ARG_TYPE' &&
  errCode(() => crypto.createSecretKey(sk.export({ format: 'jwk' }))) === 'ERR_INVALID_ARG_TYPE');

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
createPublicKey_accepts_private_keyobject_derives_public_but_rejects_public_keyobject=true
createPrivateKey_and_createSecretKey_reject_keyobject_as_key_argument=true
export_without_options_or_string_options_throws_invalid_arg_type=true
equals_strict_keyobject_argument_and_false_across_different_keys=true
rsa_asymmetricKeyDetails_modulusLength_2048_and_publicExponent_bigint_65537=true
rsa_public_jwk_fields_kty_n_e_and_roundtrip_and_verify_signature=true
ed25519_sign_null_algorithm_64_bytes_and_verify_roundtrip_with_jwk_public=true
toCryptoKey_positional_three_args_public_exportable_to_raw_32_bytes=true
toCryptoKey_secret_aes128_and_private_nonextractable_flags_respected=true
secret_key_import_from_hex_or_utf8_string_and_jwk_createSecretKey_variants_fail_cleanly=true
```

进阶 10 条全 `=true`，每条结论与实测值一一对应：

- KeyObject 作为工厂函数入参边界：`createPublicKey_accepts_private_keyobject_derives_public_but_rejects_public_keyobject=true` 确认传 `privateKey` 得到 type 为 `'public'` 且与原公钥 `equals` 的新 KeyObject，而传 `publicKey` 抛 `ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE`。`createPrivateKey_and_createSecretKey_reject_keyobject_as_key_argument=true` 确认传 `privateKey` 给 `createPrivateKey`、传 `publicKey` 给 `createPrivateKey`、传 `sk` 给 `createSecretKey` 三种全部抛 `ERR_INVALID_ARG_TYPE`（提示 `"key" argument must be of type string or ... Buffer` 等字节/字符串类型）。
- 导出选项与严格相等：`export_without_options_or_string_options_throws_invalid_arg_type=true` 确认 `publicKey.export()` 和 `publicKey.export('utf8')` 都抛 `ERR_INVALID_ARG_TYPE`（错误消息明确说 `"options" argument must be of type object`）。`equals_strict_keyobject_argument_and_false_across_different_keys=true` 说明 `equals` 对同密钥不同导出格式重新导入后比较返回 True，对 `privateKey`、RSA 公钥等不相同的 KeyObject 返回 `false`，但传 `Buffer` 这种非 KeyObject 直接抛 `ERR_INVALID_ARG_TYPE`。
- RSA 元数据与 RSA/Ed25519 签名：`rsa_asymmetricKeyDetails_modulusLength_2048_and_publicExponent_bigint_65537=true` 验证 RSA `asymmetricKeyDetails` 只有 `modulusLength`（2048）和 `publicExponent`（bigint `65537n`）两键，Ed25519 的则是空对象。`rsa_public_jwk_fields_kty_n_e_and_roundtrip_and_verify_signature=true` 里 RSA 公钥 JWK `kty` 为 `'RSA'`、`e` 字段为 `'AQAB'`（base64url 编码的 65537 是 4 个字符，不是 5 个以上！）、`n` 长度超过 300 字符，往返导入后用 `crypto.sign('sha256', ...)` 与 `crypto.verify('sha256', ...)` 验签通过。`ed25519_sign_null_algorithm_64_bytes_and_verify_roundtrip_with_jwk_public=true` 验证 Ed25519 的 `crypto.sign`/`verify` 算法参数必须传 **`null`**，签名长 **64** 字节，用 JWK 重新导入的公钥验签原消息为 True、篡改消息为 False。
- `toCryptoKey` 与对称导入限制：`toCryptoKey_positional_three_args_public_exportable_to_raw_32_bytes=true` 验证公钥转出的 WebCrypto `CryptoKey` `type` 对应值 `'public'`、`extractable` 对应值 `true`、`algorithm.name` 对应值 `'Ed25519'`、`usages` 为 `'verify'`，并能用 `crypto.webcrypto.subtle.exportKey('raw', ck)` 导出 **32 字节**原始公钥。`toCryptoKey_secret_aes128_and_private_nonextractable_flags_respected=true` 确认 16 字节对称密钥转成 `AES-CBC` 后 `algorithm.length` 为 **128**、`usages` 为 `encrypt,decrypt`，私钥指定 `extractable` 对应值 `false` 时返回的 `CryptoKey.extractable` 确实为 `false`。最后 `secret_key_import_from_hex_or_utf8_string_and_jwk_createSecretKey_variants_fail_cleanly=true` 复核 `createSecretKey(hexStr, 'hex')` 得到 16 字节密钥、`createSecretKey('abcd')` 默认按 utf8 得 4 字节密钥，而 `createSecretKey` 传 JWK（无论带不带 `{ format: 'jwk' }`）都抛 `ERR_INVALID_ARG_TYPE`。

## 注意事项与适用边界

- `publicKey.asymmetricKeySize` 在 Node 26 本机实测是 `undefined`，不要拿它去判断 RSA 密钥位数或公钥字节长度；非对称参数用 `asymmetricKeyDetails.modulusLength`（单位 bit）或导出 SPKI DER 后检查字节长度，对称密钥字节数用 `symmetricKeySize`。
- 通过 JWK 导出私钥（`privateKey.export({ format: 'jwk' })`）会直接产出包含私钥参数 `d` 的可序列化明文对象——这个对象一旦 JSON.stringify 落盘或写日志就是完整私钥泄露；导出 JWK 前确认用途，敏感存储优先考虑 KMS/HSM 引用或加密信封。
- 不同密钥用途的签名算法参数约定不同：Ed25519 的 `crypto.sign`/`crypto.verify` 第一个参数传 `null`（算法内置不可选），RSA PKCS1 v1.5 或 PSS 则必须传 `'sha256'` 等摘要算法名；传错参数会得到无效签名或抛类型错误。
- `KeyObject` 的 `equals` 要求对方也是 KeyObject（传 Buffer/字符串抛错），且只比较密钥材料本身是否相同而不比较导出包装格式；若跨语言比对公钥指纹，更通用的做法是导出 SPKI DER 后计算 SHA-256 摘要十六进制字符串比较。

