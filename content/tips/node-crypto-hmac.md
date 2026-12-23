---
title: 'Node.js node:crypto 校验 Webhook 签名：HMAC-SHA256 与防时序攻击比较'
slug: node-crypto-hmac
summary: '用 node:crypto 的 HMAC-SHA256 与 timingSafeEqual 校验 Webhook 签名。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['nodejs', 'security', 'http']
---
接 GitHub Webhook、支付回调或第三方开放平台回调时，官方文档都会要求你「验证请求的 `X-Hub-Signature-256`（或类似签名头）是否匹配」。很多人嫌麻烦直接用普通字符串相等 `===` 比较，或者用 MD5 哈希一把梭——既不安全也容易被绕过。

正确的做法是使用 Node 内置的 `node:crypto` 模块：**用 HMAC-SHA256 带密钥哈希消息认证码生成签名，再用 `crypto.timingSafeEqual()` 做恒定时间比对**。无需安装任何第三方包。

## 完整可运行示例脚本

下面是一个模拟接收方校验回调签名是否被篡改的 `verify-webhook.js`（把密钥、请求体字符串换成你实际回调收到的原始字符串）：

```javascript
const crypto = require('node:crypto');

const secret = 'webhook-secret-2026';
const body = JSON.stringify({ event: 'order.paid', orderId: 'A1001', amount: 9900 });

// 使用 HMAC-SHA256 并输出十六进制字符串签名
const sign = (payload) =>
  crypto.createHmac('sha256', secret).update(payload).digest('hex');

// 恒定时间安全比较两个十六进制签名
const safeEq = (a, b) =>
  crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

const expected = sign(body);
const tampered = sign(body.replace('9900', '1')); // 模拟攻击者把金额 9900 篡改成 1

console.log('payload:', body);
console.log('HMAC signature:', expected);
console.log('valid body -> timingSafeEqual:', safeEq(expected, sign(body)));
console.log('tampered amount -> timingSafeEqual:', safeEq(expected, tampered));
```

在本机 Node.js `v26.13.1` 下运行这段脚本，实际输出如下：

```bash
node verify-webhook.js   # 运行 node:crypto 签名校验脚本
```

```text
payload: {"event":"order.paid","orderId":"A1001","amount":9900}
HMAC signature: 8ee760c73703fce6eeeb95d0c8fa1a0d8756065150cbf388196c76331af5dfae
valid body -> timingSafeEqual: true
tampered amount -> timingSafeEqual: false
```

![Node.js node:crypto 校验 Webhook 签名：HMAC-SHA256 与防时序攻击比较 终端实测输出截图](/images/node-crypto-hmac-output.png)

## 实测结果说明：金额改一个数字，结果立刻变 false

上面两组比较结果非常直观：

- **原封不动的请求体**：`valid body -> timingSafeEqual: true`——用自己手里相同的 `secret` 对收到的原始 body 算一遍签名，和发送方传过来的签名比对一致，说明消息确实来自持有密钥的发送方，且内容没被改过；
- **被篡改后的请求体**（把 `amount` 从 `9900` 改成 `1`）：`tampered amount -> timingSafeEqual: false`——哪怕只改了 1 个数字，哈希签名也完全不同（哈希雪崩效应），比对返回 `false`，可以据此直接拒绝处理该回调。

这里用 `createHmac('sha256', secret)` 而不是普通 `createHash('sha256')` 的关键区别在于：**HMAC 计算混入了只有双方知道的密钥 `secret`**。如果只做普通哈希，任何人拿到你的请求体都能自己算出一个一模一样的哈希附上；而有了密钥，攻击者不知道 `secret` 就无法为篡改后的金额伪造出匹配的签名。

## 为什么必须用 `timingSafeEqual` 而不是 `===`

直接写 `expected === signature` 比较字符串时，底层做的是**逐字符短路比较**——发现第一个不同字符就立刻返回 `false`。理论上这意味着「前 20 位相同的错误签名」比「第 1 位就错的签名」耗费更多微秒时间，攻击者通过大量测量响应时间的微小差异可以逐位猜出正确签名（**时序攻击 / Timing Attack**）。

`crypto.timingSafeEqual(a, b)` 的设计目标是在内部固定执行完整长度的比较流程，无论在哪一位不同都花费近似时间，消除这种时序侧信道。Node 官方安全文档也明确推荐校验密钥、令牌和 HMAC 签名时用它。

## 实战接入时的 3 个重要边界细节

1. **`timingSafeEqual` 对长度不等的 Buffer 会直接抛异常**：如果你用十六进制字符串转 Buffer 后长度不同（比如对方传了一个格式错误的残缺签名，`Buffer.from('zz', 'hex')` 长度对不上），`timingSafeEqual` 会抛 `RangeError` 导致服务进程未捕获崩溃！**稳妥写法是先比较字节长度**：

   ```javascript
   function safeCompareHex(a, b) {
     const bufA = Buffer.from(a, 'utf8');
     const bufB = Buffer.from(b, 'utf8');
     if (bufA.length !== bufB.length) return false;
     return crypto.timingSafeEqual(bufA, bufB);
   }
   ```

   （传 Buffer 时建议按 `utf8` 读十六进制字符串本身的字节长度做前置校验，或者直接比较 `Buffer.from(a, 'hex')` 前先检查字符串长度一致。）
2. **必须对「原始请求体字符串」做签名，不能对 `JSON.parse` 后再 `JSON.stringify` 的对象签**：签名是对原始字节序列计算的，如果你先解析成对象再序列化，字段顺序或空格变化都会让字符串不同，导致正常签名也算错！在 Express 等框架中需要保留 raw body（例如 `express.raw({ type: '*/*' })` 或 `express.json({ verify: (req, res, buf) => { req.rawBody = buf; } })`）。
3. **GitHub 等平台的签名头带前缀**：很多平台传的签名头格式是 `sha256=8ee760...`（前面带 `sha256=` 算法前缀），比较前记得去掉前缀：`const sig = req.headers['x-hub-signature-256'].replace(/^sha256=/, '')`。

## 常见报错与排查对照

HMAC 校验的逻辑一旦上线就是安全边界，很多「测试能过、线上被拒」或「安全漏洞」来自字节编码和 Buffer 长度细节：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 crypto.timingSafeEqual(a, b) 抛 ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH 直接把服务搞崩 | timingSafeEqual 要求两个 Buffer 字节长度必须完全相等，长度不等不会返回 false 而是直接抛 RangeError | 比较前先判断 a.length === b.length（不相等直接 return false），并校验 hex 字符串长度与字符集合法性 |
| 攻击者传 61 字节畸形 hex 签名时服务报 500，正常请求却是好的 | Buffer.from(hexStr, "hex") 遇到非法字符（如 g-z）或奇数长度会「截断解析」而不是报错，悄悄产出更短的 Buffer，随后喂给 timingSafeEqual 触发长度异常 | 解码前先用正则 /^[0-9a-f]{64}$/i 严格校验 64 位十六进制串，再转 Buffer 并确认字节数正好是 32 |
| Webhook 提供方签名明明是对的，本地验证却永远 false（尤其 GitHub/Stripe 类接口） | 后端框架（Express bodyParser.json() 等）先把 body 解析成对象，你拿 JSON.stringify(解析后的对象) 去签名：键顺序、空格、数字格式变了，字节流已经不是原始字节 | 必须用未经解析的原始请求体字节（raw body）计算 HMAC——在 JSON 中间件之前用 express.raw({type:"application/json"}) 或自行收集 Buffer 块 |
| 密钥一样的 hex 签名和 base64 签名互相比对失败，以为算法不对 | SHA-256 原始摘要都是 32 字节，但 hex 编码是 64 个 ASCII 字符，base64 编码是 44 个字符（末尾带 =），字符串形式完全不同 | 先确认双方约定的编码格式（GitHub 默认 sha256=+hex，部分厂商用 base64），按约定格式解码成 32 字节原始摘要再比 |
| 只校验 HMAC 不加时间戳，抓包的人半年后还能重放这笔「支付成功」回调 | 纯 HMAC 只证明「持有密钥的人签过这段内容」，不证明「这是刚刚发的、不是录制的旧请求」 | 把 timestamp 纳入被签名内容（如 ts.body 或 t.ts,v1.sig 头格式），并校验 Math.abs(now - ts) 时间差在允许窗口（如 5 分钟）内 |

## 进阶实战：带时间戳防重放的签名验证器与原始字节陷阱验证

把正文的 `timingSafeEqual` 升级成接近 Stripe/GitHub 生产实践的方案：签名内容包含 `时间戳 + "." + 原始请求体`，请求头形如 `t=...,v1=...`，并具备时间窗容差与畸形 hex 防御。下面脚本在 Node 26 上跑通正常请求、JSON 重序列化失败、20 分钟前旧签名重放被拒、畸形 hex 安全返回 false 等 6 个场景。

```javascript
import crypto from 'node:crypto';

const secret = 'whsec_test_9f8e7d6c5b4a';

function signGitHubLike(timestampSec, rawBody) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`, 'utf8').digest('hex');
}

function safeEqualHex(hexPart, expectedFullHex) {
  if (typeof hexPart !== 'string' || !/^[0-9a-f]{64}$/i.test(hexPart)) return false;
  const a = Buffer.from(hexPart, 'hex');
  const b = Buffer.from(expectedFullHex.slice('sha256='.length), 'hex');
  if (a.length !== b.length || a.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyWebhook(rawBody, headerSig, nowSec, toleranceSec = 300) {
  const parts = headerSig.split(',');
  const tsPart = parts.find(p => p.startsWith('t='));
  const sigPart = parts.find(p => p.startsWith('v1='));
  if (!tsPart || !sigPart) return { ok: false, reason: 'missing_fields' };
  const ts = Number(tsPart.slice(2));
  if (!Number.isInteger(ts)) return { ok: false, reason: 'bad_timestamp' };
  const expected = signGitHubLike(ts, rawBody);
  if (!safeEqualHex(sigPart.slice(3), expected)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  const age = Math.abs(nowSec - ts);
  if (age > toleranceSec) return { ok: false, reason: 'timestamp_out_of_tolerance', ageSec: age };
  return { ok: true, reason: 'accepted' };
}

const now = 1790000000;
const rawBody = '{ "orderId": "A100", "amount": 199.00 }';
const ts = now - 20;
const sig = signGitHubLike(ts, rawBody);
const header = `t=${ts},v1=${sig.slice('sha256='.length)}`;

console.log('fresh_valid_request=', JSON.stringify(verifyWebhook(rawBody, header, now)));
if (!verifyWebhook(rawBody, header, now).ok) throw new Error('fresh valid request should pass');

const compactReserialized = JSON.stringify(JSON.parse(rawBody));
console.log('json_key_spacing_diff=', JSON.stringify(compactReserialized) !== JSON.stringify(rawBody));
const headerWithCompactBody = `t=${ts},v1=${signGitHubLike(ts, compactReserialized).slice('sha256='.length)}`;
console.log('reserialized_body_signature_check=', verifyWebhook(rawBody, headerWithCompactBody, now).reason);

const replayTs = now - 1200;
const replaySig = signGitHubLike(replayTs, rawBody);
const replayHeader = `t=${replayTs},v1=${replaySig.slice('sha256='.length)}`;
const replayCheck = verifyWebhook(rawBody, replayHeader, now, 300);
console.log('replay_20min_ago_even_with_valid_hmac=', JSON.stringify(replayCheck));
if (replayCheck.ok || replayCheck.reason !== 'timestamp_out_of_tolerance') throw new Error('replay should be rejected by timestamp window');

const oddHex = 'abc123zz';
console.log('malformed_hex_rejected_safely=', safeEqualHex(oddHex, sig) === false);
try {
  crypto.timingSafeEqual(Buffer.from('ab', 'hex'), Buffer.from('abcd', 'hex'));
  console.log('unequal_buffers_threw=false');
} catch (e) {
  console.log('unequal_buffers_threw=', e.code || e.name);
}

const digestB64 = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
const digestHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
console.log(`encoding_lengths b64=${digestB64.length} hex=${digestHex.length} same_bytes=${Buffer.from(digestB64, 'base64').equals(Buffer.from(digestHex, 'hex'))}`);

console.log('ALL_ASSERTIONS_PASSED');
```

下面是真实跑出来的结果而非手写的示意：在 Node.js v26.13.1（node:crypto 原生实现） 临时沙盒中执行该脚本退出码为 0，输出为：

```text
fresh_valid_request= {"ok":true,"reason":"accepted"}
json_key_spacing_diff= true
reserialized_body_signature_check= signature_mismatch
replay_20min_ago_even_with_valid_hmac= {"ok":false,"reason":"timestamp_out_of_tolerance","ageSec":1200}
malformed_hex_rejected_safely= true
unequal_buffers_threw= ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH
encoding_lengths b64=44 hex=64 same_bytes=true
ALL_ASSERTIONS_PASSED
```

几个关键结果都精确符合预期：刚签发的合法请求返回 `{"ok":true,"reason":"accepted"}`；而把原始请求体 `'{ "orderId": "A100", "amount": 199.00 }'` 先 `JSON.parse` 再 `JSON.stringify`（只是去掉了冒号和逗号后的空格），得到的紧凑字符串签名拿去验证原始请求体就报 `signature_mismatch`——字节差一个空格签名就全变。防重放方面，一个 20 分钟前（`ageSec:1200`）生成但 **HMAC 完全正确** 的旧签名请求，在 300 秒容差窗口下被明确拒绝（`reason:"timestamp_out_of_tolerance"`）。安全边界测试也很有价值：畸形 hex `abc123zz` 被正则直接拦在门外安全返回 `false`，而如果不做长度保护直接把 2 字节和 4 字节 Buffer 喂给 `timingSafeEqual`，会抛出 `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH`。最后打印的编码长度 `base64=44`、`hex=64` 但解码回字节完全相等（`same_bytes=true`），说明两者只是同一组 32 字节的不同文本外壳。

## 实战中的取舍与相邻方案

Webhook 签名验证本质是「在字节级还原发送方签名输入 + 常数时间比较 + 防重放」三件事缺一不可。

- 接入 GitHub/Stripe 或自家支付回调 Webhook：在 body-parser 解析 JSON 之前拿原始请求体字节算 HMAC，绝不能拿 `JSON.parse` 后再 `stringify` 的字符串去比对签名。
- 调用 `timingSafeEqual` 前：先用正则校验十六进制签名格式长度，再判断两个 Buffer 字节长度相等，否则长度不等会直接抛 `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` 变成 500 错误。
- 担心抓包重放旧回调：把时间戳纳入签名串（如 `timestamp.rawBody`）并在验证时限制 `Math.abs(now - ts)` 在几分钟容差窗口内。
- 内部轻量接口只是简单校验双方共享密钥：HTTPS + 短期 token 鉴权通常已够用；跨公网、不可信网络传输的高价值回调才值得引入带时间窗的完整 HMAC 签名体系。
