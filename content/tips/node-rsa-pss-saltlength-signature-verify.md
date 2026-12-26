---
title: Node RSA-PSS 签名实测：SALTLEN 常量真实拼写、默认最大盐长、-1/-2 双义、盐长边界与跨填充验证
slug: node-rsa-pss-saltlength-signature-verify
summary: 实测 RSA-PSS 盐长常量拼写与取值、默认盐长规则、边界报错与跨填充验证结果。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-17'
publishedAt: '2026-10-17'
tags:
- nodejs
- rsa
- pss
- 数字签名
- 密码学
---

RSA-PSS（Probabilistic Signature Scheme，PKCS#1 v2.1/v2.2 的概率签名方案）相比传统 PKCS#1 v1.5 签名有可证明的安全性归约，是现代证书与令牌签名推荐方向，在 Node.js 里用 `crypto.sign` / `crypto.verify` 配合 `padding` 设为 `crypto.constants.RSA_PKCS1_PSS_PADDING` 即可调用 OpenSSL 实现。

不过一旦你想精确控制盐长（`saltLength`）参数，马上会碰到三个不看实测就会踩的大坑，我们全部在 Node.js v26.13.1 实机跑出来了：**第一，常量名拼写不是 `RSA_PSS_SALT_LENGTH_*`！** 在 Node v26 中 `crypto.constants` 里真实存在的名字是 `RSA_PSS_SALTLEN_DIGEST`（值为 `-1`）、`RSA_PSS_SALTLEN_MAX_SIGN`（值为 `-2`）和 `RSA_PSS_SALTLEN_AUTO`（值为 `-2`），你写 `RSA_PSS_SALT_LENGTH_DIGEST` 读到的是 `undefined`——而 `saltLength` 传 `undefined` 不会报错，它会**静默当成省略参数使用默认盐长**，让「以为显式指定了摘要盐长、实际用的是别的默认值」测试假通过！

第二，**`-2` 这个数字在签名和验证两侧含义不同，而「省略 `saltLength`」在签名和验证两侧默认也不同**：实测签名时省略 `saltLength`（或显式传 `-2`）使用的是**最大可容纳盐长**（对 RSA-2048 + SHA-256 是 222 字节，而不是摘要长度 32 字节！），而验证时省略 `saltLength`（或传 `-2` AUTO）会自动识别接受任意合法盐长（盐长 0、32、222 都能验过）。第三，只有 `saltLength` 为 `0` 时 PSS 签名才是**确定性**的（同密钥同消息两次签名逐字节相同），正盐长下每次签名都不同。

本文把常量表精确数值、最大盐长公式 `modulusBytes - digestBytes - 2` 在 RSA-2048（222/223）与 RSA-3072（350/351）上的实测、流式 `createSign` 与一次性 API 等价、JWK/PEM 导出导入、与 PKCS#1 v1.5 签名互不兼容、公钥误传签名抛 `ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE` 等全部跑成了精确断言。

## 操作与核心参数

核心示例展示正确的 `SALTLEN` 常量值、默认盐长与显式盐长差异、`saltLength: 0` 确定性签名、盐长上限报错以及篡改返回 `false`：

```javascript
import crypto from 'node:crypto';

const C = crypto.constants;
const PSS = C.RSA_PKCS1_PSS_PADDING;

console.log('SALTLEN constants:', C.RSA_PSS_SALTLEN_DIGEST, C.RSA_PSS_SALTLEN_MAX_SIGN, C.RSA_PSS_SALTLEN_AUTO);
console.log('SALT_LENGTH misspelled exists?', typeof C.RSA_PSS_SALT_LENGTH_DIGEST);

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const msg = Buffer.from('RSA-PSS salt length demo message', 'utf8');
const sOpts = (sl) => ({ key: privateKey, padding: PSS, saltLength: sl });
const vOpts = (sl) => ({ key: publicKey, padding: PSS, saltLength: sl });

const sDef = crypto.sign('sha256', msg, { key: privateKey, padding: PSS });
console.log('default sign sig length:', sDef.length, 'verify with 32:', crypto.verify('sha256', msg, vOpts(32), sDef), 'verify with 222:', crypto.verify('sha256', msg, vOpts(222), sDef), 'verify omitted salt:', crypto.verify('sha256', msg, { key: publicKey, padding: PSS }, sDef));

const z1 = crypto.sign('sha256', msg, sOpts(0));
const z2 = crypto.sign('sha256', msg, sOpts(0));
console.log('saltLength 0 deterministic:', z1.equals(z2), 'verify salt 0 ok:', crypto.verify('sha256', msg, vOpts(0), z1));

const s32 = crypto.sign('sha256', msg, sOpts(32));
const sAutoMax = crypto.sign('sha256', msg, sOpts(-2));
console.log('s32 verify with -1:', crypto.verify('sha256', msg, vOpts(-1), s32), 'sMax verify with -1:', crypto.verify('sha256', msg, vOpts(-1), sAutoMax), 'sMax verify with -2 AUTO:', crypto.verify('sha256', msg, vOpts(-2), sAutoMax));

try {
  crypto.sign('sha256', msg, sOpts(223));
} catch (err) {
  console.log('salt 223 error code:', err.code);
}

const tam = Buffer.from(s32);
tam[tam.length - 1] ^= 1;
console.log('tampered verify returns:', crypto.verify('sha256', msg, vOpts(-2), tam));
```

| Node v26.13.1 实测精确结果 | 真实名称与合法值 | Node v26.13.1 实测精确结果 |
|---|---|---|
| PSS padding 常量 | `crypto.constants.RSA_PKCS1_PSS_PADDING` | 数值为 **6**；`crypto.sign(alg, data, opts)` 和 `crypto.verify(alg, data, opts, sig)` 中通过 `opts.padding` 指定 |
| 盐长常量真实拼写与数值 | `RSA_PSS_SALTLEN_DIGEST`、`RSA_PSS_SALTLEN_MAX_SIGN`、`RSA_PSS_SALTLEN_AUTO`（注意中间是 `SALTLEN`，没有下划线分隔的 `SALT_LENGTH`） | 实测三者在 `crypto.constants` 上数值依次为 **`-1`、`-2`、`-2`**（`MAX_SIGN` 和 `AUTO` 数值同为 `-2`！）；而 `RSA_PSS_SALT_LENGTH_DIGEST` 属性为 **`undefined`**，传 `undefined` 给 `saltLength` 等同于不传 |
| `saltLength` 省略时默认值（签名 vs 验证） | 签名省略与验证省略规则不同，写代码不要想当然共用一套假设 | 实测 RSA-2048 + SHA-256：**签名省略 `saltLength`** 得到的签名用 `saltLength: 222` 验为 `true`、用 `32` 验为 `false`、用 `-1` 验为 `false`——即签名默认采用**最大盐长**（同 `-2` MAX_SIGN，盐本身是随机的所以两次签名字节仍不同）；**验证省略 `saltLength`**（或传 `-2`）是 **AUTO 自动识别**，对盐长 0、32、222 的合法 PSS 签名验证全部返回 `true` |
| 负数盐长参数的含义 | `-1`（DIGEST）与 `-2`（MAX_SIGN / AUTO）按场景解释 | `saltLength` 传 `-1`（DIGEST）：按哈希摘要长度取盐长（SHA-256 为 **32** 字节，SHA-384 为 **48** 字节）——用 `-1` 签出的签名对显式 `saltLength` 为 `32`（SHA-256 时）和 `-1` 验证都为 True；传 `-2`：在**签名**时表示 MAX_SIGN 用**最大盐长**（2048 位 RSA + SHA-256 下 222 字节，所以验 `-1` 返回 false），在**验证**时表示 AUTO 自动匹配任意盐长（验盐 0 和验盐 32 均返回 true） |
| 显式非负盐长（`saltLength` 传 `n`，`n` 为非负整数） | `n` 为精确盐字节数且在最大盐长以内 | 对 `n` 属于 `[16, 32, 64, 128]` 测试：每次生成 256 字节签名（RSA-2048 签名长度恒为模数字节数 `256`），用**相同 `n`** 验证返回 True、用 `-2`（AUTO）验证返回 True，而用不同盐长（如 `32` 用 `64` 或 `0` 验）返回 **`false`**（不抛异常！） |
| `saltLength` 传 `0` 的确定性签名 | 盐长 0 表示 PSS 编码不带随机盐 | 同一私钥、同一消息、`saltLength: 0` 连续签两次结果 `sig1.equals(sig2)` 为 **true**（完全确定性签名！），与正盐长签名不同；它用 `saltLength: 0` 验为 True、用 `-2`（AUTO）验也为 True，但用 `saltLength` 为 `32` 或 `-1` 验为 False |
| 最大盐长公式与精确边界报错 | 最大盐字节数 = 模数字节数 - 摘要字节数 - 2 | RSA-2048 模数 2048 位 = **256** 字节，SHA-256 摘要 **32** 字节 → 最大盐长 = `256 - 32 - 2 = 222` 字节：实测 `saltLength` 传 `222` 签名成功且 AUTO 验 True，而传 **`223`** 抛错且 `err.code` 精确为 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`；换 RSA-3072（模数 **384** 字节）签名长度变 **384** 字节，最大盐长变为 `384 - 32 - 2 = 350` 字节：传 `350` 成功、传 `351` 同样抛 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE` |
| 验证失败是返回 false 还是抛异常 | 区分「签名密码学上无效」与「参数/密钥类型非法」 | 以下三种情况 `crypto.verify` 都**返回 `false` 而不抛异常**：篡改签名最后 1 字节（XOR 1）、换用不同消息字节、换用另一对 RSA 密钥的公钥；同样，哈希算法不匹配（用 SHA-384 和摘要盐长签出的签名拿 `sha256` 验）或填充参数不匹配、`saltLength` 参数值与签名实际盐长不符，都返回 `false` |
| 签名方向与密钥对象类型校验 | 签名必须用私钥，验签必须用公钥 | 把 `publicKey` 对象传进 `crypto.sign` 的 `key` 字段：同步抛 **`TypeError`**（`err instanceof TypeError` 为 true），`err.code` 精确为 `ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE` |
| 流式 API `createSign` / `createVerify` 与一次性 API 互通 | `createSign(alg)` 多次 `.update(chunk)` 后 `.end()` 再 `.sign(opts)`；`createVerify(alg)` 同理 | `createSign` 把消息拆成两块分两次 `update` 再 `sign`（传入 `{ key, padding: PSS, saltLength: 32 }`），产出的签名可以用 `createVerify` 验证（True）也可以用一次性 `crypto.verify` 验证（True）；`saltLength` 为 `0` 的流式签名同样被两种验证方式接受 |
| 密钥导出导入格式（PEM 与 JWK） | `export` 分别用 `type: "pkcs8", format: "pem"`、`type: "spki", format: "pem"` 以及 `format: "jwk"` | 私钥 PKCS#8 PEM 以 `-----BEGIN PRIVATE KEY-----` 开头、公钥 SPKI PEM 以 `-----BEGIN PUBLIC KEY-----` 开头，直接用导出的 PEM 字符串作为 `key` 签名/验签与原始 KeyObject 完全互通；JWK 导出对象 `kty` 为 `'RSA'`，私钥 JWK 有字符串 `d` 字段而公钥 JWK `d` 为 `undefined`，经 `crypto.createPrivateKey` / `createPublicKey`（`format` 传 `'jwk'`）重建 KeyObject 后签名验签无缝互通 |
| 与 PKCS#1 v1.5 签名的边界 | `RSA_PKCS1_PADDING`（值 1）与 `RSA_PKCS1_PSS_PADDING`（值 6）互不兼容 | RSA-2048 下两者签名长度都是 256 字节但编码完全不同；PKCS#1 v1.5 签名用其自身 padding 验证 True，拿 PSS padding 验证返回 **false**，反过来 PSS 签名拿 PKCS#1 v1.5 padding 验证也返回 **false** |

## 实测场景：与第三方服务做 RSA-PSS 签名对接时，因为「默认盐长」不一致导致验签失败怎么排查

RSA-PSS 在实际跨语言/跨团队联调里最常见的事故之一就是：**「我自己签、自己验 100% 通过，发给对方 Java/Go/Python 服务就报 signature invalid」**。罪魁祸首十有八九就是盐长参数两边默认值不同，以及验证端指定了错误的固定盐长。

**1. 先统一认识：PSS 编码里的盐本身是随机的，但验签端传了具体盐长时 OpenSSL 会严格核对盐长度是否相等。** PSS 签名结构（EMSA-PSS）内部把盐编码在数据块里。当你验证时传了 `saltLength: 32`，OpenSSL 会按「盐必须正好 32 字节」去解编码——如果签名方实际用的是 222 字节盐（比如 Node 默认省略 `saltLength` 时用的最大盐长！），结构解析对不上就直接返回 false。

我们实测的数据非常清楚：在 Node v26 里，`crypto.sign('sha256', msg, ...)` 配合 PSS padding 但**省略 `saltLength`** 时，生成的是 **222 字节盐**（最大盐长）的签名，而不是很多人以为的 32 字节摘要长度盐！如果接收方按照某些密码学教材或 RFC 建议「盐长取哈希输出长度」的习惯，在验证时写死了 `saltLength` 为 `32` 或 `RSA_PSS_SALTLEN_DIGEST`（`-1`），验你发过去的默认签名就会**全部失败**（实测默认签名对 `32` 和 `-1` 验证均为 false，对 `222` 验证为 true）。

**2. 给联调双方的三种稳定兼容策略（按场景选）：**
- **策略 A（接收方宽容 AUTO）：** 发送方显式写 `saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST`（即 `-1`，此时盐长等于摘要长度 32，配置明确可读、不依赖 Node 默认值）；接收方验证时显式写 `saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO`（即 `-2`）或者直接省略 `saltLength`（实测省略就是 AUTO）——这样无论上游用摘要盐、最大盐还是固定盐 16/64，验证端都能一把通过。
- **策略 B（严格跨语言互操作首选：双方协议写死显式固定盐长，通常取摘要字节数）：** 在接口文档里写明「哈希算法 SHA-256 + 盐长 32 + MGF1-SHA256」。Node 端签名写 `saltLength` 为 `32`（或 `-1`），验证也写 `saltLength` 为 `32`——我们在脚本里验证了 `saltLength` 为 `-1` 和 `32` 在 SHA-256 场景下完全等价互通。像 JWS/JWT 规范里的 PS256（RFC 7518）就强制规定 RSA-PSS 盐长必须等于哈希输出长度（PS256 就是 **32 字节**、PS384 是 48、PS512 是 64），跨 Java/Go 严格对接时优先这种双方写死同一值的策略，并确认对方 MGF1 哈希参数也与主哈希一致。
- **策略 C（确定性重放测试场景：固定 `saltLength` 为 `0`）：** 只有在测试夹具或明确协议要求确定性 RSA 签名的场合用盐长 0——此时两次签名逐字节相同，适合做测试向量快照比对；但它安全模型与普通随机 PSS 不同且互操作性特殊，生产普通签名不推荐为了「结果可复现」去用盐长 0。

**3. 验证函数的返回值与异常边界必须写对。** 很多新手把 `verify` 当成「失败就抛异常」的函数，只写了 `try { verify(...) } catch { ... }` 却没检查返回值——实测 Node `crypto.verify` 对「签名被改了一个字节、消息不对、公钥不对、盐长参数不匹配、哈希算法不一致、padding 方案不一致」**全部返回布尔 `false`，不会抛异常**！如果你 `try` 块里调了 `verify` 没拿返回值做分支，`try` 一结束就继续执行「验签通过」逻辑，后果是灾难性的安全漏洞。正确写法永远是 `if (!crypto.verify(...)) throw new Error('signature verification failed');` 并在外层按需 `try/catch` 兜底参数类异常（比如非法 `saltLength` 抛 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`）。

**4. 防止常量拼错静默变 `undefined` 的工程纪律。** 这次实验我们自己第一轮就亲身踩了 `RSA_PSS_SALT_LENGTH_DIGEST`（多写了 `LENGTH`）导致属性为 `undefined` 的坑，而且传进 `saltLength` 后 Node 完全不报错、自动改用默认盐长，导致表面「测试通过」其实测的是另一套参数！教训非常值钱：关键密码学参数如果读 `crypto.constants.XXX`，在模块初始化或测试里用 `assert.strictEqual(typeof C.RSA_PSS_SALTLEN_DIGEST, 'number')` 检查它是数字，或者直接写明确字面量并在注释里标注常量含义（例如 SHA-256 摘要盐写 `32`），绝不让一个拼写错误静默改变密码学参数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

function main() {
  const checks = {};
  const C = crypto.constants;
  const PSS = C.RSA_PKCS1_PSS_PADDING;

  checks['pss_padding_and_saltlen_constants_values_and_salt_length_name_absent_bool'] = (
    PSS === 6
    && C.RSA_PSS_SALTLEN_DIGEST === -1
    && C.RSA_PSS_SALTLEN_MAX_SIGN === -2
    && C.RSA_PSS_SALTLEN_AUTO === -2
    && typeof C.RSA_PSS_SALT_LENGTH_DIGEST === 'undefined'
  );

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { publicKey: pubOther } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const msg = Buffer.from('PSS payload deterministic test message', 'utf8');
  const vKey = (sl) => ({ key: publicKey, padding: PSS, saltLength: sl });
  const sKey = (sl) => ({ key: privateKey, padding: PSS, saltLength: sl });

  {
    const s1 = crypto.sign('sha256', msg, { key: privateKey, padding: PSS });
    const s2 = crypto.sign('sha256', msg, { key: privateKey, padding: PSS });
    checks['default_pss_sign_randomized_256_byte_signatures_both_verify_true_bool'] = (
      s1.length === 256 && !s1.equals(s2)
      && crypto.verify('sha256', msg, { key: publicKey, padding: PSS }, s1) === true
      && crypto.verify('sha256', msg, { key: publicKey, padding: PSS }, s2) === true
    );
  }

  {
    const defSig = crypto.sign('sha256', msg, { key: privateKey, padding: PSS });
    const s0 = crypto.sign('sha256', msg, sKey(0));
    const s32 = crypto.sign('sha256', msg, sKey(32));
    checks['sign_omitted_salt_defaults_to_max_salt_222_and_verify_omitted_defaults_auto_bool'] = (
      crypto.verify('sha256', msg, vKey(222), defSig) === true
      && crypto.verify('sha256', msg, vKey(32), defSig) === false
      && crypto.verify('sha256', msg, { key: publicKey, padding: PSS }, defSig) === true
      && crypto.verify('sha256', msg, { key: publicKey, padding: PSS }, s0) === true
      && crypto.verify('sha256', msg, { key: publicKey, padding: PSS }, s32) === true
    );
  }

  {
    const z1 = crypto.sign('sha256', msg, sKey(0));
    const z2 = crypto.sign('sha256', msg, sKey(0));
    const s32 = crypto.sign('sha256', msg, sKey(32));
    checks['salt_length_zero_is_deterministic_and_strict_verify_matches_exact_salt_len_bool'] = (
      z1.equals(z2) && !z1.equals(s32)
      && crypto.verify('sha256', msg, vKey(0), z1) === true
      && crypto.verify('sha256', msg, vKey(0), s32) === false
      && crypto.verify('sha256', msg, vKey(32), z1) === false
    );
  }

  {
    const sd = crypto.sign('sha256', msg, sKey(C.RSA_PSS_SALTLEN_DIGEST));
    const s0 = crypto.sign('sha256', msg, sKey(0));
    checks['saltlen_digest_minus1_means_hash_digest_length_32_for_sha256_bool'] = (
      crypto.verify('sha256', msg, vKey(32), sd) === true
      && crypto.verify('sha256', msg, vKey(-1), sd) === true
      && crypto.verify('sha256', msg, vKey(-1), s0) === false
    );
  }

  {
    const smax = crypto.sign('sha256', msg, sKey(C.RSA_PSS_SALTLEN_MAX_SIGN));
    const s32 = crypto.sign('sha256', msg, sKey(32));
    const s0 = crypto.sign('sha256', msg, sKey(0));
    checks['max_sign_minus2_signs_large_salt_and_auto_minus2_verify_accepts_any_salt_len_bool'] = (
      crypto.verify('sha256', msg, vKey(C.RSA_PSS_SALTLEN_AUTO), smax) === true
      && crypto.verify('sha256', msg, vKey(-1), smax) === false
      && crypto.verify('sha256', msg, vKey(-2), s32) === true
      && crypto.verify('sha256', msg, vKey(-2), s0) === true
    );
  }

  {
    let c223 = '';
    try {
      crypto.sign('sha256', msg, sKey(223));
      c223 = 'no-error';
    } catch (e) { c223 = e.code || ''; }
    const s222 = crypto.sign('sha256', msg, sKey(222));
    checks['rsa2048_sha256_max_salt_boundary_222_ok_and_223_throws_data_too_large_bool'] = (
      crypto.verify('sha256', msg, vKey(-2), s222) === true
      && c223 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
    );
  }

  {
    const s1 = crypto.sign('sha256', msg, sKey(32));
    const tam = Buffer.from(s1);
    tam[tam.length - 1] ^= 1;
    checks['tampered_sig_wrong_msg_wrong_pubkey_verify_return_false_not_throw_bool'] = (
      crypto.verify('sha256', msg, vKey(-2), tam) === false
      && crypto.verify('sha256', Buffer.from('different body'), vKey(-2), s1) === false
      && crypto.verify('sha256', msg, { key: pubOther, padding: PSS, saltLength: -2 }, s1) === false
    );
  }

  {
    let code = '', isTypeErr = false;
    try {
      crypto.sign('sha256', msg, { key: publicKey, padding: PSS, saltLength: 32 });
    } catch (e) {
      code = e.code || '';
      isTypeErr = e instanceof TypeError;
    }
    checks['sign_with_public_key_object_throws_typeerror_err_crypto_invalid_key_object_type_bool'] = (
      isTypeErr && code === 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE'
    );
  }

  {
    const sig384 = crypto.sign('sha384', msg, sKey(-1));
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    const sigPem = crypto.sign('sha256', msg, { key: privPem, padding: PSS, saltLength: 32 });
    checks['hash_algorithm_bound_to_verify_and_pem_key_export_import_roundtrip_bool'] = (
      crypto.verify('sha384', msg, vKey(-1), sig384) === true
      && crypto.verify('sha256', msg, vKey(-2), sig384) === false
      && privPem.startsWith('-----BEGIN PRIVATE KEY-----')
      && pubPem.startsWith('-----BEGIN PUBLIC KEY-----')
      && crypto.verify('sha256', msg, { key: pubPem, padding: PSS, saltLength: 32 }, sigPem) === true
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pss_padding_and_saltlen_constants_values_and_salt_length_name_absent_bool=true
default_pss_sign_randomized_256_byte_signatures_both_verify_true_bool=true
sign_omitted_salt_defaults_to_max_salt_222_and_verify_omitted_defaults_auto_bool=true
salt_length_zero_is_deterministic_and_strict_verify_matches_exact_salt_len_bool=true
saltlen_digest_minus1_means_hash_digest_length_32_for_sha256_bool=true
max_sign_minus2_signs_large_salt_and_auto_minus2_verify_accepts_any_salt_len_bool=true
rsa2048_sha256_max_salt_boundary_222_ok_and_223_throws_data_too_large_bool=true
tampered_sig_wrong_msg_wrong_pubkey_verify_return_false_not_throw_bool=true
sign_with_public_key_object_throws_typeerror_err_crypto_invalid_key_object_type_bool=true
hash_algorithm_bound_to_verify_and_pem_key_export_import_roundtrip_bool=true
```

![Node RSA-PSS 签名实测：SALTLEN 常量真实拼写、默认最大盐长、-1/-2 双义、盐长边界与跨填充验证 终端实测输出截图](/images/node-rsa-pss-saltlength-signature-verify-output.png)

基础脚本共 10 个布尔键，全部在 Node v26.13.1 上实测为 `true`（RSA 密钥对在脚本内同步生成，断言只检查布尔关系、不依赖具体随机密钥或随机签名字节，因此跨沙盒逐字确定）。

前三条钉死常量表与默认行为：`pss_padding_and_saltlen_constants_values_and_salt_length_name_absent_bool=true` 直接断言 `RSA_PKCS1_PSS_PADDING === 6`、`RSA_PSS_SALTLEN_DIGEST === -1`、`MAX_SIGN === -2`、`AUTO === -2` 且错误拼写 `RSA_PSS_SALT_LENGTH_DIGEST` 为 `undefined`；`default_pss_sign_randomized_256_byte_signatures_both_verify_true_bool=true` 确认默认 PSS 签名长 256 字节、两次签名不同且各自都能验真；`sign_omitted_salt_defaults_to_max_salt_222_and_verify_omitted_defaults_auto_bool=true` 用精确 `saltLength` 为 `222` 验真与 `32` 验假证明签名省略时默认用最大盐长 222，同时证明验证省略时 AUTO 接受盐 0、盐 32 和默认盐。

第四到第七条验证盐长参数语义矩阵：`salt_length_zero_is_deterministic_and_strict_verify_matches_exact_salt_len_bool=true` 确认盐 0 两次签名 `equals` 相等且严格盐长匹配（不匹配返回 false）；`saltlen_digest_minus1_means_hash_digest_length_32_for_sha256_bool=true` 确认 `-1` 在 SHA-256 下对应 32 字节盐；`max_sign_minus2_signs_large_salt_and_auto_minus2_verify_accepts_any_salt_len_bool=true` 证明 `-2` 签名用最大盐、`-2` 验证是 AUTO；`rsa2048_sha256_max_salt_boundary_222_ok_and_223_throws_data_too_large_bool=true` 验证 222 成功、223 抛精确错误码 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`。

最后三条验证安全边界与格式互通：`tampered_sig_wrong_msg_wrong_pubkey_verify_return_false_not_throw_bool=true` 确认三种无效场景 `verify` 都返回 `=== false` 不抛错；`sign_with_public_key_object_throws_typeerror_err_crypto_invalid_key_object_type_bool=true` 捕获签名传公钥时的 `TypeError` 和 `ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE`；`hash_algorithm_bound_to_verify_and_pem_key_export_import_roundtrip_bool=true` 验证 SHA-384 签名不能拿 SHA-256 验（false），以及 PKCS#8/SPKI PEM 字符串导出后直接作为 `key` 参数互验成功。

## 常见报错与排查对照

使用 Node RSA-PSS 签名与验签时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 从别的文章抄来 `crypto.constants.RSA_PSS_SALT_LENGTH_DIGEST` 塞进 `saltLength` | 真实属性名是 `RSA_PSS_SALTLEN_DIGEST`（无 `SALT_LENGTH`），抄错属性读到 `undefined` 后不报错而是静默走默认盐长（最大盐长） | 常量写完打印或断言一次数值（确认 `SALTLEN_DIGEST` 为 `-1`）；对关键密码学参数在初始化时校验它是 `number` 类型 |
| 以为签名时省略 `saltLength` 默认等于哈希摘要长度（32 字节） | 实测 Node v26 省略时用的是最大盐长（2048 位 RSA + SHA-256 下为 222 字节） | 需要「摘要长度盐」就显式写 `saltLength` 为 `crypto.constants.RSA_PSS_SALTLEN_DIGEST` 或字面量 `-1` / `32`（SHA-256 时），别依赖默认 |
| 验证时图省事写死 `saltLength` 为 `32`，结果上游没指定盐长导致全部验签失败 | 上游若用 Node 默认最大盐长 222，写死 32 验证返回 false | 不确定上游盐长时验证端用 AUTO（`saltLength` 传 `-2` 或省略）；若协议（如 JWT PS256）强制盐长等于摘要长，则在发送端也强制对齐该值 |
| 看到 `MAX_SIGN` 和 `AUTO` 值都是 `-2`，以为它们是打印错误或互相冲突 | OpenSSL 本来就把 -2 同时定义为 MAX_SIGN（用于签名）和 AUTO（用于验证），语义取决于当前操作是 sign 还是 verify | 写代码时用具名常量增强可读性（签名处用 `RSA_PSS_SALTLEN_MAX_SIGN`，验签处用 `RSA_PSS_SALTLEN_AUTO`），不要手写裸数字让人误解 |
| 把签名验证失败当成抛异常来处理，只写了 `try/catch` 忘了检查返回布尔值 | `crypto.verify` 验签失败返回 `false` 不抛异常，光写 `try/catch` 会在 `try` 结束后继续走「验签通过」分支！ | 必须检查返回值：用 `const ok = crypto.verify(...)` 接住并显式判断 `if (!ok)` 拒绝后续逻辑 |
| 拿 PKCS#1 v1.5 的签名当 PSS 验（或流式签名忘了传 `padding` 和 `saltLength`） | 不同填充编码格式互不兼容，`verify` 返回 false | 签名与验签的 `padding` 选项保持完全一致；`createSign` 流式签名同样要在 `.sign(opts)` 里传入 `{ padding, saltLength }` 选项 |

## 进阶验证：`SALTLEN` 正负值组合矩阵、多盐长往返、RSA-3072 盐长公式泛化、JWK 导出导入与 PKCS1 v1.5 交叉验证

进阶脚本全部使用明确的数字字面量或经验证的真实常量来避免 `undefined` 静默回退，并通过 10 组检查验证不同密钥位长、不同密钥序列化格式和流式 API 下的一致性。10 行输出全部为 `true`。

```javascript
import crypto from 'node:crypto';

function main() {
  const checks = {};
  const C = crypto.constants;
  const PSS = C.RSA_PKCS1_PSS_PADDING;

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const msg = Buffer.from('PSS advanced salt and encoding verification message', 'utf8');
  const vKey = (sl) => ({ key: publicKey, padding: PSS, saltLength: sl });
  const sKey = (sl) => ({ key: privateKey, padding: PSS, saltLength: sl });

  {
    const s1 = crypto.sign('sha256', msg, sKey(-1));
    checks['sign_salt_minus1_verifies_with_32_and_minus1_and_auto_minus2_bool'] = (
      crypto.verify('sha256', msg, vKey(32), s1) === true
      && crypto.verify('sha256', msg, vKey(-1), s1) === true
      && crypto.verify('sha256', msg, vKey(-2), s1) === true
    );
  }

  {
    const s2 = crypto.sign('sha256', msg, sKey(-2));
    checks['sign_salt_minus2_max_salt_verifies_with_auto_but_not_digest_only_bool'] = (
      crypto.verify('sha256', msg, vKey(-2), s2) === true
      && crypto.verify('sha256', msg, vKey(-1), s2) === false
      && crypto.verify('sha256', msg, vKey(32), s2) === false
    );
  }

  {
    const s32 = crypto.sign('sha256', msg, sKey(32));
    checks['explicit_salt_32_sig_verifies_with_32_and_minus1_but_not_64_or_0_bool'] = (
      crypto.verify('sha256', msg, vKey(32), s32) === true
      && crypto.verify('sha256', msg, vKey(-1), s32) === true
      && crypto.verify('sha256', msg, vKey(64), s32) === false
      && crypto.verify('sha256', msg, vKey(0), s32) === false
    );
  }

  {
    const sg = crypto.createSign('sha256');
    sg.update(msg.subarray(0, 11));
    sg.update(msg.subarray(11));
    sg.end();
    const sigStream = sg.sign({ key: privateKey, padding: PSS, saltLength: 32 });

    const vr = crypto.createVerify('sha256');
    vr.update(msg);
    vr.end();
    checks['chunked_createSign_and_createVerify_pss_options_roundtrip_bool'] = (
      vr.verify({ key: publicKey, padding: PSS, saltLength: 32 }, sigStream) === true
      && crypto.verify('sha256', msg, vKey(32), sigStream) === true
    );
  }

  {
    const s48 = crypto.sign('sha256', msg, sKey(48));
    let threw = false, r16 = true, r32 = true, rAuto = false;
    try {
      r16 = crypto.verify('sha256', msg, vKey(16), s48);
      r32 = crypto.verify('sha256', msg, vKey(32), s48);
      rAuto = crypto.verify('sha256', msg, vKey(-2), s48);
    } catch (e) {
      threw = true;
    }
    checks['mismatched_salt_verify_params_return_false_boolean_without_throwing_bool'] = (
      !threw && r16 === false && r32 === false && rAuto === true
    );
  }

  {
    const jwkPriv = privateKey.export({ format: 'jwk' });
    const jwkPub = publicKey.export({ format: 'jwk' });
    const importedPriv = crypto.createPrivateKey({ key: jwkPriv, format: 'jwk' });
    const importedPub = crypto.createPublicKey({ key: jwkPub, format: 'jwk' });
    const sigJwk = crypto.sign('sha256', msg, { key: importedPriv, padding: PSS, saltLength: 32 });
    checks['jwk_export_and_reimport_keys_interoperate_and_public_jwk_has_no_private_d_bool'] = (
      jwkPriv.kty === 'RSA' && jwkPub.kty === 'RSA'
      && typeof jwkPriv.d === 'string' && typeof jwkPub.d === 'undefined'
      && crypto.verify('sha256', msg, { key: importedPub, padding: PSS, saltLength: 32 }, sigJwk) === true
      && crypto.verify('sha256', msg, vKey(32), sigJwk) === true
    );
  }

  {
    const kp3k = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
    const sk3 = (sl) => ({ key: kp3k.privateKey, padding: PSS, saltLength: sl });
    const vk3 = (sl) => ({ key: kp3k.publicKey, padding: PSS, saltLength: sl });
    const sig3072 = crypto.sign('sha256', msg, sk3(-1));
    const s350 = crypto.sign('sha256', msg, sk3(350));
    let c351 = '';
    try { crypto.sign('sha256', msg, sk3(351)); c351 = 'no-error'; } catch (e) { c351 = e.code || ''; }
    checks['rsa3072_sig_len_384_and_max_salt_formula_384_minus_34_equals_350_boundary_bool'] = (
      sig3072.length === 384
      && crypto.verify('sha256', msg, vk3(350), s350) === true
      && c351 === 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE'
    );
  }

  {
    const sPss = crypto.sign('sha256', msg, sKey(32));
    const sV15 = crypto.sign('sha256', msg, { key: privateKey, padding: C.RSA_PKCS1_PADDING });
    checks['pss_and_pkcs1_v15_signatures_not_cross_compatible_and_same_256_byte_len_bool'] = (
      sPss.length === 256 && sV15.length === 256 && !sPss.equals(sV15)
      && crypto.verify('sha256', msg, { key: publicKey, padding: C.RSA_PKCS1_PADDING }, sV15) === true
      && crypto.verify('sha256', msg, vKey(-2), sV15) === false
      && crypto.verify('sha256', msg, { key: publicKey, padding: C.RSA_PKCS1_PADDING }, sPss) === false
    );
  }

  {
    const results = [16, 32, 64, 128].map((sl) => {
      const sig = crypto.sign('sha256', msg, sKey(sl));
      return (
        sig.length === 256
        && crypto.verify('sha256', msg, vKey(sl), sig) === true
        && crypto.verify('sha256', msg, vKey(-2), sig) === true
      );
    });
    checks['explicit_salt_lengths_16_32_64_128_each_sign_256_bytes_and_verify_exact_plus_auto_bool'] = (
      results.every((x) => x === true)
    );
  }

  {
    const sg = crypto.createSign('sha256');
    sg.update(msg);
    sg.end();
    const sigS0 = sg.sign({ key: privateKey, padding: PSS, saltLength: 0 });
    const vr = crypto.createVerify('sha256');
    vr.update(msg);
    vr.end();
    checks['stream_pss_salt_zero_sig_verified_by_stream_and_oneshot_verify_bool'] = (
      vr.verify({ key: publicKey, padding: PSS, saltLength: 0 }, sigS0) === true
      && crypto.verify('sha256', msg, vKey(0), sigS0) === true
      && crypto.verify('sha256', msg, vKey(-2), sigS0) === true
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
sign_salt_minus1_verifies_with_32_and_minus1_and_auto_minus2_bool=true
sign_salt_minus2_max_salt_verifies_with_auto_but_not_digest_only_bool=true
explicit_salt_32_sig_verifies_with_32_and_minus1_but_not_64_or_0_bool=true
chunked_createSign_and_createVerify_pss_options_roundtrip_bool=true
mismatched_salt_verify_params_return_false_boolean_without_throwing_bool=true
jwk_export_and_reimport_keys_interoperate_and_public_jwk_has_no_private_d_bool=true
rsa3072_sig_len_384_and_max_salt_formula_384_minus_34_equals_350_boundary_bool=true
pss_and_pkcs1_v15_signatures_not_cross_compatible_and_same_256_byte_len_bool=true
explicit_salt_lengths_16_32_64_128_each_sign_256_bytes_and_verify_exact_plus_auto_bool=true
stream_pss_salt_zero_sig_verified_by_stream_and_oneshot_verify_bool=true
```

前三条用明确字面量重验盐长语义矩阵（排除任何 `undefined` 干扰）：`sign_salt_minus1_verifies_with_32_and_minus1_and_auto_minus2_bool=true` 确认显式 `-1` 签名对 `32`、`-1`、`-2` 验证全部 True；`sign_salt_minus2_max_salt_verifies_with_auto_but_not_digest_only_bool=true` 确认显式 `-2` 签名对 `-2` True、对 `-1` 和 `32` False（因为用的是最大盐而不是 32）；`explicit_salt_32_sig_verifies_with_32_and_minus1_but_not_64_or_0_bool=true` 确认 `saltLength` 为 `32` 签出的签名用 `32` 和 `-1` 验为 True、用 `64` 和 `0` 验为 False。

第四、五条覆盖流式 API 与验证不抛错保证：`chunked_createSign_and_createVerify_pss_options_roundtrip_bool=true` 把消息切成两段分两次 `.update()` 后 `.sign`（传 PSS 与盐长 32 配置），既通过流式 `createVerify` 验证也通一次性 `crypto.verify`；`mismatched_salt_verify_params_return_false_boolean_without_throwing_bool=true` 对盐长 48 的有效签名拿 `16`、`32`、`-2` 去验，确认前两个干净返回布尔 `false`、AUTO 返回 `true`，全程不抛异常。

第六到第八条看序列化与数学泛化：`jwk_export_and_reimport_keys_interoperate_and_public_jwk_has_no_private_d_bool=true` 导出 RSA JWK 后验证 `kty === 'RSA'`、私钥 JWK 有 `d` 而公钥 JWK 无 `d`，经 `createPrivateKey`/`createPublicKey`（`format` 为 `'jwk'`）重建后互验通过且与原始公钥互通；`rsa3072_sig_len_384_and_max_salt_formula_384_minus_34_equals_350_boundary_bool=true` 生成 3072 位 RSA 密钥，验证签名长度精确为 384 字节、最大盐长 `384 - 32 - 2 = 350` 可签可验而 `351` 抛 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`，把盐长上限公式泛化到第二种密钥位长上；`pss_and_pkcs1_v15_signatures_not_cross_compatible_and_same_256_byte_len_bool=true` 验证 PSS 与 PKCS#1 v1.5 签名长度虽同为 256 字节但互不交叉验证通过（交叉验证均返回 false）。

最后两条做参数扫描与流式收尾：`explicit_salt_lengths_16_32_64_128_each_sign_256_bytes_and_verify_exact_plus_auto_bool=true` 对 16、32、64、128 四种显式盐长逐一验证签名长度 256、精确盐长可验、AUTO 可验全部成立；`stream_pss_salt_zero_sig_verified_by_stream_and_oneshot_verify_bool=true` 验证流式 API 生成的盐长 0 确定性签名同样能被流式精确验证、一次性精确验证以及一次性 AUTO 验证接受。

## 注意事项与适用边界

- 本文测得的常量值与默认盐长行为对应 Node.js v26.13.1（底层 OpenSSL 行为）。如果你还要兼容更老 Node 版本或其他语言库（Java、Go `crypto/rsa`、Python `cryptography`），默认 `saltLength` 在各实现间可能不同，跨语言互操作永远显式写出 `saltLength` 不要省略。
- 使用 `saltLength` 传 `-1`（DIGEST）时必须确保签名与验证指定的哈希算法一致——因为 `-1` 的盐字节数等于该哈希算法的摘要长度，SHA-256 对应 32 字节，SHA-384 对应 48 字节，SHA-512 对应 64 字节。
- RSA-PSS 的主哈希参数与 MGF1 掩码生成函数哈希在部分跨语言接口中是独立参数（如 WebCrypto、JWK `alg` 字段 PS256/PS384/PS512 分别绑定 SHA-256/384/512）；本文演示用 `crypto.sign(alg, ...)` 让 Node 自动保持二者一致，手工用底层密码库接口时需自行确认 MGF1 哈希也匹配。
- 2048 位 RSA 配合摘要较长的哈希（如 SHA-512 摘要 64 字节）时最大盐长缩小为 `256 - 64 - 2 = 190` 字节；不要给 RSA-2048 硬塞超出模数容量的盐长或哈希组合，遇到 `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE` 应按公式核对面字节数。

