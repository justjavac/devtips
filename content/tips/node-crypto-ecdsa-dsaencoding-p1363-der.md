---
title: Node ECDSA dsaEncoding 配对陷阱：DER 与 P1363 编码实测
slug: node-crypto-ecdsa-dsaencoding-p1363-der
summary: ECDSA 的 DER 与 P1363 编码配对规则、verify 返回 false 边界实测。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-28'
publishedAt: '2026-08-28'
tags:
- nodejs
- crypto
- ecdsa
- jwt
- webcrypto
---

本篇专攻 Node.js 标准库 `node:crypto` 中 ECDSA 签名的两种编码格式：默认的 ASN.1 DER 与通过 `dsaEncoding` 选项指定的 IEEE P1363（R 拼接 S 定长裸字节），以及它们在 `sign`/`verify` 配对时的真实行为。

ECDSA 签名出来以后本质上是一对数学标量 `(r, s)`，但「同一对数学值怎么装进字节流」有两种完全不同的外壳。Node 的 `crypto.sign` 在第三个参数直接传私钥（或 PEM）且不指定 `dsaEncoding` 时，产出的是 OpenSSL 传统的 **ASN.1 DER** 结构：外层有序列头和长度，里面两个整数各自带类型标签、长度字节，而且当随机标量最高位为 1 时还要在整数前补一个 `0x00` 字节防止被当成负数——所以 **DER 签名每次长度都在变**（常见在约 70 到 72 字节区间波动）。而浏览器 WebCrypto 的 `crypto.subtle`、JWT 的 `ES256`（JWS 规范）以及许多跨语言接口要求的却是 **IEEE P1363** 编码：把 `r` 和 `s` 各自按固定 32 字节大端补齐后直接首尾拼在一起，P-256 曲线上恒定 `32 + 32 = 64` 字节，不带任何头部或长度标签。其他运行时（如 .NET CNG）也有同名的格式概念，本篇只聚焦 Node `node:crypto` 的 `dsaEncoding` 参数与验签表现。

为什么这一个选项值得单独写一篇实测文章？因为 Node 的 `crypto.verify` 在遇到「格式编码两端不一致」时**不会抛异常，而是安静地返回布尔值 `false`**。你签的是 P1363（64 字节定长），对面按默认 DER 去验；或者你签的是默认 DER，调用 `verify` 时却显式加了 `dsaEncoding: 'ieee-p1363'`——结果全都是 `false`，跟「消息被篡改」「公钥不对」的返回值长得一模一样！更反直觉的是，如果你把 `dsaEncoding` 的值本身拼错成不存在的字符串，它又不返回 `false` 了，而是当场同步抛出 `TypeError`（`e.code` 为 `ERR_INVALID_ARG_VALUE`）。「值不合法抛错」与「格式合法但两端配错只回 false」是两条完全不同的失败通道，分不清这两点在排障时会白白浪费大量时间。

本篇全部结论在 Node v26.13.1 上用真实生成的 P-256 密钥对和固定消息字节实测确认，并严格遵守确定性原则：脚本 stdout 只输出固定断言布尔的 `=true` 行，绝不打印签名 hex/base64 字节或 DER 的具体长度数字；对 DER 只断言长度落在安全区间 `[68, 76]`，对 P1363 断言恒定 `64` 字节，对 `base64url` 断言恒定 `86` 字符、无 `=` 填充、纯 URL 安全字符集与解码逐字节往返相等。进阶部分还实测了用模块级共享配置消除两端漂移、切分 P1363 的 R/S 两段、手写 base64url 转换与原生 Buffer 编码等价性、构造 JWT ES256 三段签名输入并验签、与 WebCrypto `subtle` 互操作（含 Node 26 直接传 `CryptoKey` 触发 stderr 弃用警告的规避方法）以及 PEM 导出导入闭环。

## 操作与核心参数

这段核心代码在纯内存里生成 P-256（`prime256v1`）密钥对，对固定消息与篡改消息分别做默认 DER 签名和 `dsaEncoding: 'ieee-p1363'` 签名，并把所有签名断言收敛为纯布尔结果。代码重点展示：`crypto.sign` 与 `crypto.verify` 参数顺序（verify 第 4 个参数才是签名）、`verify` 第 3 参传 `{ key, dsaEncoding }` 对象、两组正确配对为 true、两组交叉格式错配为 false（不抛异常）、两组篡改消息为 false、非法 `dsaEncoding` 抛 `TypeError` 且 `e.code` 为 `ERR_INVALID_ARG_VALUE`，以及 P1363 的 `base64url` 编码长度 86 与往返验签闭环。

执行后输出 6 行固定的英文标签加布尔或错误码文本（如 `true` 和 `ERR_INVALID_ARG_VALUE`），不含任何随机签名字节或随机 DER 长度，连续多轮 stdout 逐字节一致且 stderr 为空。

```javascript
import crypto from 'node:crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const data = Buffer.from('DT_ECDSA_MESSAGE_FIXED_001', 'utf8');
const badData = Buffer.from('DT_ECDSA_MESSAGE_FIXED_002', 'utf8');

const sigDer = crypto.sign('sha256', data, privateKey);
const sigP = crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
const P_OPTS = { key: publicKey, dsaEncoding: 'ieee-p1363' };

const okLenDer = sigDer.length >= 68 && sigDer.length <= 76;
const okLenP = sigP.length === 64;
const okDerPair = crypto.verify('sha256', data, publicKey, sigDer) === true;
const okPPair = crypto.verify('sha256', data, P_OPTS, sigP) === true;
const okCross1 = crypto.verify('sha256', data, P_OPTS, sigDer) === false;
const okCross2 = crypto.verify('sha256', data, publicKey, sigP) === false;
const okTamper = crypto.verify('sha256', badData, P_OPTS, sigP) === false && crypto.verify('sha256', badData, publicKey, sigDer) === false;

let errCode = '';
let isTypeErr = false;
try {
  crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'invalid-format' });
} catch (e) {
  errCode = e.code;
  isTypeErr = e instanceof TypeError;
}
const okErrCode = errCode === 'ERR_INVALID_ARG_VALUE' && isTypeErr;

const b64u = sigP.toString('base64url');
const okB64u = b64u.length === 86 && !b64u.includes('=') && /^[A-Za-z0-9_-]+$/.test(b64u)
  && Buffer.from(b64u, 'base64url').equals(sigP)
  && crypto.verify('sha256', data, P_OPTS, Buffer.from(b64u, 'base64url')) === true;

const allOk = okLenDer && okLenP && okDerPair && okPPair && okCross1 && okCross2 && okTamper && okErrCode && okB64u;
console.log('p1363_fixed_64_der_range_ok:', okLenP && okLenDer);
console.log('paired_verify_true:', okDerPair && okPPair);
console.log('cross_format_verify_false_no_throw:', okCross1 && okCross2);
console.log('tampered_message_verify_false:', okTamper);
console.log('invalid_dsa_encoding_err_code:', errCode, okErrCode);
console.log('p1363_base64url_86_urlsafe_roundtrip:', okB64u);
if (!allOk) process.exit(1);
```

| 本机实测行为与边界 | 作用与默认值 | 本机实测行为与边界 |
|---|---|---|
| generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) | 生成椭圆曲线密钥对；prime256v1 是 NIST P-256 的标准别名 | 私钥 KeyObject 的 type 为 private，公钥为 public；两者 asymmetricKeyType 均为 ec |
| crypto.sign(algorithm, data, key) | 第 1 参是摘要哈希名（本篇固定 sha256），第 3 参直接传 KeyObject 时用默认编码 | 不传 dsaEncoding 默认按 DER 编码输出 Buffer；长度不固定，本机断言区间 [68, 76] |
| dsaEncoding: 'der' | 显式指定默认的 ASN.1 DER 编码格式 | 显式传 der 签出的签名可被省略 dsaEncoding 的默认 verify 验过，反之亦然 |
| dsaEncoding: 'ieee-p1363' | 指定 IEEE P1363 定长拼接编码；需写进第 3 参 options 对象的 key 旁 | sign 第 3 参必须写成 `{ key: privateKey, dsaEncoding: 'ieee-p1363' }`；P-256 恒为 64 字节 |
| crypto.verify(algorithm, data, key, signature) | 第 2 参数据、第 3 参公钥或 options、第 4 参签名 Buffer；参数位置不能错 | 编码与数据均配对且正确时返回 true；格式错配或数据篡改时返回 false 而不抛异常 |
| verify 传 dsaEncoding: 'ieee-p1363' | 第 3 参写 `{ key: publicKey, dsaEncoding: 'ieee-p1363' }`，第 4 参喂 P1363 签名 | 喂 DER 签名实测返回 false 不抛异常；反向用默认 verify 验 P1363 同样返回 false |
| 非法 dsaEncoding 字符串值 | 合法取值集合为 der 与 ieee-p1363，其他字符串在参数校验阶段被拒绝 | sign 与 verify 均同步抛出 TypeError，且错误对象 code 精确为 ERR_INVALID_ARG_VALUE |
| Buffer 的 base64url 编解码 | `buf.toString('base64url')` 与 `Buffer.from(str, 'base64url')` 内置支持 | 64 字节 P1363 编码后恒为 86 字符、无等号填充、只含字母数字及 - 与 _，解码后与原文逐字节相等 |

## Node 签发兼容 ES256 的签名段

很多团队会遇到这样的对接事故：后端用 Node 写了一个签发接口或内部令牌工具，开发者很自然地在服务端用 `crypto.sign('sha256', payload, privateKey)` 生成签名，再做一次 base64url 编码塞进返回给前端的字符串里；前端拿到后交给浏览器 WebCrypto（`crypto.subtle.verify`）或者另一个按 JWS `ES256` 标准实现的验签库去验，结果**永远验不过**，而后端自己本地用同一个 `crypto.sign` 的默认方式跑 `verify` 却次次都是 `true`！问题不出在密钥、不出在摘要算法，而是 Node `node:crypto` 默认吐的是 DER 编码签名，而 WebCrypto 与 JWT `ES256` 规范规定的是 64 字节 P1363（`r` 接 `s`）编码。

正确的原生实现不需要引第三方 JWT 库就能先把签名编码段做对（完整 JWT 当然还要规范的 header/payload JSON、算法声明、过期与签发方字段校验）。在服务端生成签名的位置，把第三个参数从直接传 `privateKey` 改成 options 对象 `{ key: privateKey, dsaEncoding: 'ieee-p1363' }`，保持第 1 参哈希为 `'sha256'` 对应 ES256。拿到 64 字节 `Buffer` 后直接调 `sig.toString('base64url')` 得到签名段——Node 原生 Buffer 的 `base64url` 编码会自动把 `+` 换成 `-`、`/` 换成 `_` 并去掉末尾的 `=` 填充，不需要手写 `.replace` 链，编码长度恒为 `86` 字符。如果你的场景是标准 JWT，注意参与签名的字节不是原始 JSON 字符串，而是 `base64url(header)` 加一个英文点号加 `base64url(payload)` 拼接后的那段 ASCII 字符串的字节（本机进阶脚本已按这个 signing input 完整跑通签名与验签）。

而在任何做验签的一端，必须把同一个 `dsaEncoding: 'ieee-p1363'` 同步写到 `crypto.verify` 的第 3 个参数对象里，并先对签名段做 `Buffer.from(seg, 'base64url')` 解码成 `Buffer` 再作为第 4 个参数传入。为了从根上消灭「签发端改了配置、验签端漏改」这类隐性漂移，强烈建议把编码常量抽成模块级共享配置（比如统一的 options 生成函数或常量对象），让签名和验签两端引用同一份定义，而不是各写各的字面量。遇到验签返回 `false` 时，排查顺序建议固定为：第一步核对两边 `dsaEncoding` 是否严格一致（含一边省略默认 DER、另一边显式 P1363 的隐性错配），第二步确认签名段解码后是不是 64 字节（P1363 时），第三步再排查密钥是否匹配、消息字节或哈希算法是否一致——因为前两步出了错在 `verify` 的返回值里全都只表现为 `false`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const data = Buffer.from('DT_ECDSA_MESSAGE_FIXED_001', 'utf8');
const badData = Buffer.from('DT_ECDSA_MESSAGE_FIXED_002', 'utf8');
const sigDer = crypto.sign('sha256', data, privateKey);
const sigP = crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
const P_OPTS = { key: publicKey, dsaEncoding: 'ieee-p1363' };

function outcome(fn) {
  try {
    return 'BOOL_' + String(fn());
  } catch (e) {
    return 'THROW:' + (e && e.code ? e.code : (e ? e.constructor.name : 'UNKNOWN'));
  }
}

const results = [];
async function add(name, fn) {
  try {
    const r = await fn();
    results.push([name, r === true]);
  } catch {
    results.push([name, false]);
  }
}

await add('keypair_type_metadata_ok', () => (
  privateKey.type === 'private'
  && publicKey.type === 'public'
  && privateKey.asymmetricKeyType === 'ec'
  && publicKey.asymmetricKeyType === 'ec'
));

await add('default_der_sig_buffer_range', () => (
  Buffer.isBuffer(sigDer) && sigDer.length >= 68 && sigDer.length <= 76
));

await add('p1363_sig_fixed_64_bytes', () => (
  Buffer.isBuffer(sigP) && sigP.length === 64 && sigP.length !== sigDer.length
));

await add('der_sign_default_verify_true', () => (
  outcome(() => crypto.verify('sha256', data, publicKey, sigDer)) === 'BOOL_true'
));

await add('p1363_pair_verify_true', () => (
  outcome(() => crypto.verify('sha256', data, P_OPTS, sigP)) === 'BOOL_true'
));

await add('cross_p1363_verify_given_der_false', () => (
  outcome(() => crypto.verify('sha256', data, P_OPTS, sigDer)) === 'BOOL_false'
));

await add('cross_der_verify_given_p1363_false', () => (
  outcome(() => crypto.verify('sha256', data, publicKey, sigP)) === 'BOOL_false'
));

await add('tampered_message_both_false', () => (
  outcome(() => crypto.verify('sha256', badData, P_OPTS, sigP)) === 'BOOL_false'
  && outcome(() => crypto.verify('sha256', badData, publicKey, sigDer)) === 'BOOL_false'
));

await add('explicit_der_name_matches_default', () => {
  const sigDerX = crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'der' });
  return (
    crypto.verify('sha256', data, publicKey, sigDerX) === true
    && crypto.verify('sha256', data, { key: publicKey, dsaEncoding: 'der' }, sigDer) === true
  );
});

await add('b64url_fixed_len_86_no_pad_urlsafe', () => {
  const b64u = sigP.toString('base64url');
  return (
    b64u.length === 86
    && !b64u.includes('=')
    && /^[A-Za-z0-9_-]+$/.test(b64u)
    && Buffer.from(b64u, 'base64url').equals(sigP)
    && crypto.verify('sha256', data, P_OPTS, Buffer.from(b64u, 'base64url')) === true
  );
});

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
keypair_type_metadata_ok=true
default_der_sig_buffer_range=true
p1363_sig_fixed_64_bytes=true
der_sign_default_verify_true=true
p1363_pair_verify_true=true
cross_p1363_verify_given_der_false=true
cross_der_verify_given_p1363_false=true
tampered_message_both_false=true
explicit_der_name_matches_default=true
b64url_fixed_len_86_no_pad_urlsafe=true
```

![Node ECDSA dsaEncoding 配对陷阱：DER 与 P1363 编码实测 终端实测输出截图](/images/node-crypto-ecdsa-dsaencoding-p1363-der-output.png)

basic 先验证密钥对象元数据与两种编码的尺寸不变量。`keypair_type_metadata_ok=true` 确认 `generateKeyPairSync('ec', { namedCurve: 'prime256v1' })` 产出的私钥 `.type` 为 `'private'`、公钥 `.type` 为 `'public'`，两者的 `.asymmetricKeyType` 都是 `'ec'`（椭圆曲线密钥类型标识）；传给 `crypto.sign` 第一个参数的 `'sha256'` 则是消息摘要哈希算法名，`'ec'` 不等于签名算法名。`default_der_sig_buffer_range=true` 验证默认 `crypto.sign('sha256', data, privateKey)`（第 3 参直接传私钥、省略 `dsaEncoding`）返回 `Buffer.isBuffer` 为真的 `Buffer`，且长度落在 `>= 68 && <= 76` 区间内——注意 DER 长度是随随机标量 r、s 补零情况浮动的变量，脚本绝不硬编码 `length === 70` 也不打印具体长度。`p1363_sig_fixed_64_bytes=true` 对照验证 options 形式 `{ key: privateKey, dsaEncoding: 'ieee-p1363' }` 签出的也是 `Buffer`，但 `sigP.length === 64` **每次恒定**（P-256 阶 256 位即 32 字节，r 补零到 32 字节加 s 补零到 32 字节），并且本例中 `sigP.length !== sigDer.length` 成立（64 不等于 DER 的长度）。

接下来三行是正确配对与交叉错配的核心矩阵。`der_sign_default_verify_true=true` 表示默认 DER 签名配默认 `crypto.verify('sha256', data, publicKey, sigDer)`（第 3 参直接传公钥 KeyObject，第 4 参传签名）通过 `outcome` 记录函数断言精确等于标签 `'BOOL_true'`（即函数返回布尔 `true` 且不抛异常）。`p1363_pair_verify_true=true` 表示 P1363 签名配 P1363 `verify`（第 3 参 `{ key: publicKey, dsaEncoding: 'ieee-p1363' }`、第 4 参 `sigP`）同样返回 `true`——注意 `verify` 的签名是 `(algorithm, data, key, signature)`，签名在第 4 位，key 在第 3 位，写错位置会把 key 或 Buffer 放错槽位。而 `cross_p1363_verify_given_der_false=true` 和 `cross_der_verify_given_p1363_false=true` 就是本篇最重要的排错铁证：把 DER 签名喂给指定 `ieee-p1363` 的 `verify`，以及把 64 字节 P1363 签名喂给默认 DER 的 `verify`，两个 `outcome` 标签都精确是 **`'BOOL_false'`**——既没有抛解析异常，也没有抛参数错误，函数直接正常返回布尔 `false`。

为什么交叉错配不抛异常只回 `false`？从 API 语义看，`crypto.verify` 把「签名编码解析不出来」与「密码学验签没通过」统一归并到了「本次验签未通过」这一布尔结论 `false` 上（底层 OpenSSL 解析 DER 结构失败或长度格式不符时，Node 封装层将其作为验签失败结果返回，而不是当成调用者代码抛出的参数异常）。因此 `verify` 返回 `false` 的含义被大大拓宽了：它只代表「没验过」，**不代表**「数据被改过」。`tampered_message_both_false=true` 正好闭环证明了这一点：在 `dsaEncoding` 两端完全配对正确的前提下，把消息换成另一段固定字节 `badData`、保留原签名，P1363 通道和 DER 通道同样双双返回 `false`（标签 `'BOOL_false'`）。换句话说，**格式错配**和**数据篡改**在 `verify` 的返回值上完全不可区分——这就是工程上必须让两端共享同一份编码配置的原因，任何只靠 if verify false 打印「消息被篡改」提示语的业务代码都写得太武断。

最后两行补齐显式名称与 JWS 编码不变量。`explicit_der_name_matches_default=true` 确认 `'der'` 就是默认编码的显式名字：显式传 `{ key: privateKey, dsaEncoding: 'der' }` 签出的签名能被直接传 `publicKey` 的默认 `verify` 验过（返回 `true`），默认方式签出的 DER 签名传给第 3 参 `{ key: publicKey, dsaEncoding: 'der' }` 的 `verify` 也返回 `true`——所以合法 `dsaEncoding` 取值就是 `'der'`（默认）与 `'ieee-p1363'` 两个字符串。`b64url_fixed_len_86_no_pad_urlsafe=true` 一次性验证 64 字节 P1363 转 base64url 的全部固定不变量：`b64u.length === 86`（64 字节标准 base64 为 88 字符含末尾两个 `=`，去掉填充后固定 86 字符）、`!b64u.includes('=')` 为真（无任何填充符）、正则 `/^[A-Za-z0-9_-]+$/` 匹配为真（只有字母数字与 URL 安全连字符下划线，绝不含标准 base64 的 `+` 或 `/`）、`Buffer.from(b64u, 'base64url').equals(sigP)` 逐字节相等，以及把解码出的 Buffer 再传给带 P1363 选项的 `verify` 返回 `true` 的完整传输闭环。

## 常见报错与排查对照

ECDSA 验签返回 false 时不报错、编码参数非法时又抛带特定 code 的异常，把这两种失败模式混在一起排查最容易绕弯路。下表按现象整理 7 类常见错误表现、根因与可直接执行的修正方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| verify 返回 false 但不抛任何异常（两端编码疑似不一致） | 一端用默认 DER 签名、另一端 verify 指定 ieee-p1363，或反之；编码错配归入返回 false | 核对 sign 与 verify 的 dsaEncoding 是否完全一致，并改用同一个共享配置对象生成两端参数 |
| verify 一直返回 false 但编码配置看起来一样 | 数据字节不一致、哈希算法名不一致、公钥拿错，或把签名放在了 verify 错误的参数位置 | 确认 verify 第 2 参 data、第 3 参 key、第 4 参 signature 顺序；核对签名字节长度是否为 64 |
| 误把 P1363 签名段或 DER 签名直接当 JWT ES256 签名用 | JWT ES256 要求 64 字节 P1363 经无填充 base64url 编码，而非 OpenSSL 默认 DER | sign 与 verify 都加 dsaEncoding 为 ieee-p1363，并用 Buffer 的 base64url 方法编解码 |
| crypto.sign 第三个参数传对象后提示缺 key 或验签全 false | 传 ieee-p1363 时第三参必须是 options 对象且私钥放在其 key 字段里，不是把私钥和配置并列塞错 | 写 `{ key: privateKey, dsaEncoding: 'ieee-p1363' }`，公钥验签对应写 `{ key: publicKey, ... }` |
| 抛 TypeError 且 code 为 ERR_INVALID_ARG_VALUE | dsaEncoding 字符串取值不在合法集合内（如拼错成 ieee_p1363 或写成大写 P1363） | 检查字符串拼写精确为全小写 der 或 ieee-p1363；在封装入口统一用常量不要手敲字面量 |
| 按密码学成功预期给 DER 断言了固定长度导致随机失败 | DER 是 TLV 变长结构，整数最高位补零使每次签名总字节数随随机标量变化 | 只断言 DER 长度在合理区间（如 68 到 76）和验签布尔为 true，固定长度断言只写 P1363 的 64 |
| stdout 打印签名 base64 或长度后多轮测试 diff 失败 | ECDSA 每次签名使用随机数，每次签名 hex/base64 与 DER 具体长度都不同 | 测试输出只打印固定布尔断言结果或固定错误码，签名内容只用于内存计算不打印 |

## 错误分类标签、WebCrypto 互操作与 PEM 闭环

进阶脚本在纯内存中验证八类更深场景：非法 `dsaEncoding` 在 `sign` 和 `verify` 中的同步异常类型、固定 outcome 标签矩阵、P1363 按 32 字节切分与单比特篡改、手写 base64url 链与内置编码等价、完整 JWT ES256 三段签名输入往返、与 WebCrypto `subtle` 通过 `KeyObject` 的安全互操作（避开 Node 26 `CryptoKey` 弃用告警）、P1363 长度越界验签与 PEM 导出导入。

```javascript
import crypto from 'node:crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const data = Buffer.from('DT_ECDSA_MESSAGE_FIXED_001', 'utf8');
const badData = Buffer.from('DT_ECDSA_MESSAGE_FIXED_002', 'utf8');
const sigDer = crypto.sign('sha256', data, privateKey);
const sigP = crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
const P_OPTS = { key: publicKey, dsaEncoding: 'ieee-p1363' };

function outcome(fn) {
  try {
    return 'BOOL_' + String(fn());
  } catch (e) {
    return 'THROW:' + (e && e.code ? e.code : (e ? e.constructor.name : 'UNKNOWN'));
  }
}

const results = [];
async function add(name, fn) {
  try {
    const r = await fn();
    results.push([name, r === true]);
  } catch {
    results.push([name, false]);
  }
}

await add('invalid_sign_dsa_encoding_throws_type_error', () => {
  try {
    crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'not-a-real-dsa-encoding' });
    return false;
  } catch (e) {
    return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_VALUE' && e.name === 'TypeError';
  }
});

await add('invalid_verify_dsa_encoding_throws', () => {
  try {
    crypto.verify('sha256', data, { key: publicKey, dsaEncoding: 'not-a-real-dsa-encoding' }, sigP);
    return false;
  } catch (e) {
    return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_VALUE';
  }
});

await add('label_matrix_fixed_strings_only', () => {
  const labels = [
    outcome(() => crypto.verify('sha256', data, publicKey, sigDer)),
    outcome(() => crypto.verify('sha256', data, P_OPTS, sigDer)),
    outcome(() => crypto.verify('sha256', data, publicKey, sigP)),
    outcome(() => crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'bad-mode-zz' })),
  ];
  return labels.join(',') === 'BOOL_true,BOOL_false,BOOL_false,THROW:ERR_INVALID_ARG_VALUE';
});

await add('p1363_split_recombine_and_bitflip', () => {
  const rPart = sigP.subarray(0, 32);
  const sPart = sigP.subarray(32, 64);
  const rebuilt = Buffer.concat([rPart, sPart]);
  const mod = Buffer.from(sigP);
  mod[10] = mod[10] ^ 1;
  return (
    rPart.length === 32
    && sPart.length === 32
    && rebuilt.equals(sigP)
    && crypto.verify('sha256', data, P_OPTS, rebuilt) === true
    && crypto.verify('sha256', data, P_OPTS, mod) === false
  );
});

await add('manual_base64url_matches_builtin', () => {
  const b64std = sigP.toString('base64');
  const manual = b64std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return (
    b64std.length === 88
    && b64std.endsWith('==')
    && manual === sigP.toString('base64url')
    && manual.length === 86
  );
});

await add('jws_es256_three_segment_roundtrip', () => {
  const headerB64u = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadB64u = Buffer.from(JSON.stringify({ sub: 'devtips', scope: 'test' }), 'utf8').toString('base64url');
  const signingInput = Buffer.from(headerB64u + '.' + payloadB64u, 'utf8');
  const jwsSig = crypto.sign('sha256', signingInput, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const jws = headerB64u + '.' + payloadB64u + '.' + jwsSig.toString('base64url');
  const parts = jws.split('.');
  const sigSeg = parts[2];
  const wrongDerJwt = headerB64u + '.' + payloadB64u + '.' + sigDer.toString('base64url');
  const wrongSig = Buffer.from(wrongDerJwt.split('.')[2], 'base64url');
  return (
    headerB64u === 'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9'
    && parts.length === 3
    && sigSeg.length === 86
    && crypto.verify('sha256', signingInput, P_OPTS, Buffer.from(sigSeg, 'base64url')) === true
    && crypto.verify('sha256', signingInput, P_OPTS, wrongSig) === false
  );
});

await add('webcrypto_subtle_interop_via_keyobject', async () => {
  const subtle = crypto.subtle;
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pkcs8 = await subtle.exportKey('pkcs8', kp.privateKey);
  const spki = await subtle.exportKey('spki', kp.publicKey);
  const privKO = crypto.createPrivateKey({ key: Buffer.from(pkcs8), format: 'der', type: 'pkcs8' });
  const pubKO = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
  const sigFromNode = crypto.sign('sha256', data, { key: privKO, dsaEncoding: 'ieee-p1363' });
  const okInSubtle = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, sigFromNode, data);
  const sigFromSubtle = Buffer.from(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, data));
  const okInNode = crypto.verify('sha256', data, { key: pubKO, dsaEncoding: 'ieee-p1363' }, sigFromSubtle);
  const sigDerKO = crypto.sign('sha256', data, { key: privKO, dsaEncoding: 'der' });
  const derInSubtle = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, kp.publicKey, sigDerKO, data);
  return (
    privKO.type === 'private'
    && pubKO.type === 'public'
    && sigFromNode.length === 64
    && sigFromSubtle.length === 64
    && okInSubtle === true
    && okInNode === true
    && derInSubtle === false
  );
});

await add('p1363_wrong_byte_lengths_false', () => (
  outcome(() => crypto.verify('sha256', data, P_OPTS, sigP.subarray(0, 63))) === 'BOOL_false'
  && outcome(() => crypto.verify('sha256', data, P_OPTS, Buffer.concat([sigP, Buffer.from([0])]))) === 'BOOL_false'
));

await add('pem_export_import_keyobject_roundtrip', () => {
  const pemPriv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pemPub = publicKey.export({ type: 'spki', format: 'pem' });
  const priv2 = crypto.createPrivateKey(pemPriv);
  const pub2 = crypto.createPublicKey(pemPub);
  const sP = crypto.sign('sha256', data, { key: priv2, dsaEncoding: 'ieee-p1363' });
  const sD = crypto.sign('sha256', data, priv2);
  return (
    typeof pemPriv === 'string'
    && typeof pemPub === 'string'
    && priv2.type === 'private'
    && pub2.type === 'public'
    && sP.length === 64
    && crypto.verify('sha256', data, { key: pub2, dsaEncoding: 'ieee-p1363' }, sP) === true
    && crypto.verify('sha256', data, pub2, sD) === true
  );
});

await add('two_p1363_sigs_both_len64_verify_true', () => {
  const s1 = crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const s2 = crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return (
    s1.length === 64
    && s2.length === 64
    && crypto.verify('sha256', data, P_OPTS, s1) === true
    && crypto.verify('sha256', data, P_OPTS, s2) === true
  );
});

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
invalid_sign_dsa_encoding_throws_type_error=true
invalid_verify_dsa_encoding_throws=true
label_matrix_fixed_strings_only=true
p1363_split_recombine_and_bitflip=true
manual_base64url_matches_builtin=true
jws_es256_three_segment_roundtrip=true
webcrypto_subtle_interop_via_keyobject=true
p1363_wrong_byte_lengths_false=true
pem_export_import_keyobject_roundtrip=true
two_p1363_sigs_both_len64_verify_true=true
```

前三行把「参数非法」与「内容/格式不匹配」两种异常通道用精确标签区分清楚。`invalid_sign_dsa_encoding_throws_type_error=true` 验证给 `crypto.sign` 传 `'not-a-real-dsa-encoding'` 时，函数**当场同步 throw**，且捕获对象 `e instanceof TypeError` 为真、`e.name` 为 `'TypeError'`、`e.code` 精确等于 `'ERR_INVALID_ARG_VALUE'`——注意错误码尾段是 `ARG_VALUE`（字符串类型是对的，但取值不在支持集合里），不是 `ERR_INVALID_ARG_TYPE`。`invalid_verify_dsa_encoding_throws=true` 进一步确认同样的非法值传给 `crypto.verify` 时**也会同步抛出** `TypeError` 且 `code` 为 `ERR_INVALID_ARG_VALUE`——参数模式校验在验签逻辑开始之前就执行了，所以别以为 verify 总是「返回 false 不抛错」。`label_matrix_fixed_strings_only=true` 把四种场景按统一顺序放进 `outcome` 收集后逗号拼接，精确等于固定字符串 `'BOOL_true,BOOL_false,BOOL_false,THROW:ERR_INVALID_ARG_VALUE'`（依次对应默认配对成功、P1363 验 DER 失败、DER 验 P1363 失败、非法编码选项抛错），纯固定标签不含任何随机签名内容。

第四至第六行深入 P1363 的字节结构与文本编码细节。`p1363_split_recombine_and_bitflip=true` 把 64 字节签名按固定切分点切成 `subarray(0, 32)` 的 `r` 段和 `subarray(32, 64)` 的 `s` 段，两段长度各为 32，`Buffer.concat` 重新拼回后与 `sigP` 逐字节 `.equals` 相等且验签返回 `true`；随后复制一份签名并把下标 10（属于 r 标量的一个字节）翻转 1 个比特得到 `mod`，用同一公钥 P1363 验 `mod` 返回 **`false`**——数学上 r 被改动后原来的 `(r, s)` 配对关系不再成立，说明 P1363 每个字节都直接参与验签。`manual_base64url_matches_builtin=true` 先确认 64 字节的标准 base64 长度精确为 `88` 且以 `'=='` 结尾（64 模 3 余 1，最后一组只有 1 字节编码成 2 字符加 2 个等号），再验证传统手写链（把 `+` 替换成 `-`、`/` 替换成 `_`、末尾 `=` 全部去掉）与 Node 原生 `toString('base64url')` 完全相等且长度都是 `86`——工程上直接用内置 `'base64url'` 更简洁不易漏替换。

`jws_es256_three_segment_roundtrip=true` 演示了接近真实 JWT 结构（但聚焦签名段）的完整闭环：用 `JSON.stringify` 分别序列化固定 header `{ alg: 'ES256', typ: 'JWT' }` 与 payload `{ sub: 'devtips', scope: 'test' }` 并做 base64url 编码，其中 header 编码结果精确等于已知常量 `'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9'`；把两段之间用一个英文点号连接得到 `headerB64u + '.' + payloadB64u`，再把这**整段字符串的 UTF-8（此处纯 ASCII）字节**作为消息喂给 `crypto.sign`（P1363 模式）——这一步很关键，JWS 签名输入是编码后的 ASCII 文本段而不是原始 JSON。随后拼出三段 JWT 字符串并断言 `split('.')` 长度 `3`、签名段长度 `86`，对第三段 `Buffer.from(..., 'base64url')` 解码后用同一 signing input 和 P1363 公钥验签返回 `true`；对照组把 DER 签名直接 `toString('base64url')` 塞进第三段再按 P1363 验签，结果同样返回 `false`。

最后四项是工程落地里最值钱的互操作与密钥形态实测。`webcrypto_subtle_interop_via_keyobject=true` 演示了 Node `crypto.subtle`（WebCrypto）与 `node:crypto` 双向互通：先用 `subtle.generateKey` 生成 P-256 密钥，再用 `subtle.exportKey('pkcs8', ...)` 和 `'spki'` 导出 DER 密钥字节，经 `crypto.createPrivateKey({ key: Buffer.from(pkcs8), format: 'der', type: 'pkcs8' })` 与 `crypto.createPublicKey(...)` 转成 `KeyObject`——之所以不直接把 WebCrypto 的 `CryptoKey` 传给 `node:crypto`，是因为我们在 Node 26 探针里实测过**直接传 `CryptoKey` 会往 stderr 打 `[DEP0203] DeprecationWarning: Passing a CryptoKey to node:crypto functions is deprecated.` 警告**！转成 `KeyObject` 后一切干净无警告：Node `crypto.sign`（P1363）产出的 64 字节签名交给 `subtle.verify`（算法 `{ name: 'ECDSA', hash: 'SHA-256' }`）返回 `true`；反过来 `subtle.sign` 产出的签名实测长度也是 `64`（WebCrypto 原生就是 P1363），交给 Node `crypto.verify`（P1363）同样返回 `true`；而 Node 产出的 DER 签名交给 `subtle.verify` 实测返回 **`false`**（在 Node 26 的 WebCrypto 里同样不抛异常而是返回 false）。`p1363_wrong_byte_lengths_false=true` 验证 P1363 对长度也很严格：把 64 字节签名截成 `63` 字节或加长到 `65` 字节，P1363 `verify` 都安静返回 `false`（`outcome` 为 `'BOOL_false'`）。`pem_export_import_keyobject_roundtrip=true` 模拟从 PEM 文件或环境变量部署密钥：用 `export({ type: 'pkcs8', format: 'pem' })` / `spki` 导出 PEM 字符串再经 `createPrivateKey`/`createPublicKey` 还原为 `KeyObject`，P1363 与 DER 两条链验签都返回 `true`（且 P1363 长度 64）。最后 `two_p1363_sigs_both_len64_verify_true=true` 对同一消息连续签两次 P1363：两次签名各自长度都恒为 `64` 且都能用公钥验过（ECDSA 每次签名随机标量不同所以签名字节本身不固定，但编码长度固定、各自有效）。

## 注意事项与适用边界

- verify 返回 false 不只代表数据被改：dsaEncoding 两端错配、P1363 字节数非 64 或公钥不对都返回 false，先查两端编码配置。
- 不要硬编码 DER 签名具体长度或打印签名 hex/base64；只断言 DER 长度区间布尔与 P1363 固定 64 字节等不变量保证多轮一致。
- dsaEncoding 只用于 ECDSA 与 DSA 签名编码；RSA 签名是固定模数字节长度的原始块，没有 DER 与 P1363 包装分叉，不要混用。
- Node 26 直接传 WebCrypto 的 CryptoKey 给 node:crypto 会触发 stderr 的 DEP0203 警告；请经 pkcs8/spki 导出转 KeyObject 使用。

