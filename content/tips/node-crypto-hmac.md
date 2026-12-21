---
title: 'Node.js node:crypto 校验 Webhook 签名：HMAC-SHA256 与防时序攻击比较'
slug: node-crypto-hmac
summary: '用 node:crypto 的 HMAC-SHA256 与 timingSafeEqual 校验 Webhook 签名。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
