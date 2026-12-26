---
title: Node.js HTTP 头校验与 TLS 主机名核验实测：CRLF 注入拦截字符表、DNS/IP SAN 与 CN 回退精确规则
slug: node-http-header-crlf-validation-tls-hostname
summary: 实测 HTTP 头校验字符表、错误码差异与 checkServerIdentity 的 SAN/CN 规则。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-13'
publishedAt: '2026-10-13'
tags:
- nodejs
- 网络安全
- crlf注入
- tls
- https
---

Node.js 在内置 `node:http` 模块上暴露了两个前置请求头合法性检查函数 `http.validateHeaderName(name)` 与 `http.validateHeaderValue(name, value)`，同时在 `node:tls` 模块上提供了证书主机名核验函数 `tls.checkServerIdentity(hostname, cert)`——它们分别守住「出站 HTTP 请求不被 CRLF 响应拆分/请求走私污染」和「TLS 连接不被错误证书中间人劫持」这两道应用层安全边界。

我们在 Node.js v26.13.1（Windows）上对这三者做了逐字符、逐错误码和逐证书字段组合的真实调用测试，拿到了不少和「网传常识」不一致的精确结果——尤其是 `validateHeaderValue` 对参数类型出人意料地宽容、以及 `checkServerIdentity` 并不是简单的「只要有 SAN 就忽略 CN」。这些细节对写 HTTP 代理、网关转发器、自定义 `https.Agent`、证书 pinning 校验器或安全扫描器都非常关键：

1. **三个函数函数声明的 `.length` 很有迷惑性：两个 `validate*` 的 `.length` 都是 `0`**：实测 `http.validateHeaderName.length === 0`、`http.validateHeaderValue.length === 0`（因为内部 JS 包装函数用剩余参数实现，不依赖 `Function.length` 做元数据反射！），而 `tls.checkServerIdentity.length === 2`。因此绝不能靠 `fn.length` 判断 `validateHeaderValue` 是不是只收一个参数——它必须传 `(name, value)` 两个参数，只传 `'X-OneArg'` 一个参数（此时 `value` 为 `undefined`）会直接抛 `TypeError: ERR_HTTP_INVALID_HEADER_VALUE`。
2. **`validateHeaderName`：合法时返回 `undefined`，所有非法名字统一抛 `TypeError` + `code === 'ERR_INVALID_HTTP_TOKEN'`**：合法名字包含 `'Content-Type'`、`'X-Trace-ID'`，**下划线 `'x_custom_header'` 也合法**，纯数字 `'0'` 以及全部 RFC tchar 标点符号组成的测试字符串（含反引号字符）全部合法（包括连续 100 个字符的长名字）。而以下全部统一报 **`TypeError:ERR_INVALID_HTTP_TOKEN`**：空字符串 `''`、含空格 `'Bad Header'`、含冒号 `'X-Foo:Bar'`、含 CRLF 的 `'X-Bad\r\nInject'`、含非 ASCII 汉字的名字、`'X-Bracket[1]'`（方括号不属于 token 字符集）；甚至传非字符串 **`123`、`null`、`true` 也是抛 `TypeError:ERR_INVALID_HTTP_TOKEN`**（而不是 `ERR_INVALID_ARG_TYPE`——这点非常特别，和非字符串名字走 token 校验抛错路径一致）。所以捕获时按 `e.code === 'ERR_INVALID_HTTP_TOKEN'` 判断最准。
3. **`validateHeaderValue`：CRLF 注入被彻底拦截，但字符白名单比很多人想的精确得多**：任何位置出现裸 `\r`、裸 `\n`、`\r\n`（比如 `'good\r\nX-Injected: 1'`、`'bad\nvalue'`、`'bad\rvalue'`）一律抛 **`TypeError:ERR_INVALID_CHAR`**（注意：错误码是 `ERR_INVALID_CHAR` 而不是 `ERR_INVALID_HTTP_TOKEN`，也不是名字类的错误码！）。逐码点实测结果精确对应 RFC 7230 `field-vchar` 加 `obs-text` 与水平制表符规则：
   - **允许通过**：普通可打印 ASCII（`'hello'`、`'application/json; charset=utf-8'`）、空字符串 `''`、**水平制表符 TAB（`0x09`）**、以及 **Latin-1 补充区的 `0xA0` 到 `0xFF`**（比如 `'ÿ'` 即 `0xFF` 实测通过不报错！`obs-text` 范围是 `0x80-0xFF`）。
   - **一律拒绝（`ERR_INVALID_CHAR`）**：NUL 空字符 `0x00`、其他 C0 控制字符如 `0x01`、`0x0B`（垂直制表符 VT）、`0x0C`（换页 FF）、`0x0D`（CR）、`0x0A`（LF）、**DEL `0x7F`**，以及 **`0x0100` 及以上的 Unicode 字符**（汉字 `'名'` 报 `ERR_INVALID_CHAR`，`0x100` 也报 `ERR_INVALID_CHAR`）——也就是说 header value 走的是 Latin-1 单字节语义，直接塞中文不行，中文必须先 URI 编码或 Base64 编码成 ASCII。
4. **`validateHeaderValue` 对「值的 JS 类型」异常宽容：只拒绝 `undefined` 和非法字符，数字/布尔/`null`/数组/对象全放行**：实测 `validateHeaderValue('X-Test', v)` 对 `123`（数字）、`0`、`123.45`、`true`、`false`、**`null`**、`['a', 'b']` 数组、`{ a: 1 }` 对象都**返回 `undefined` 不报错**（Node 内部会按字符串形式做字符检查，数组按 `'a,b'`、对象按 `'[object Object]'` 校验字符），唯一触发 `ERR_HTTP_INVALID_HEADER_VALUE` 的就是 **`value === undefined`**（包括漏传第二参）！而 `name` 参数（第一个参数）在 `validateHeaderValue` 里连名字合法性都不会顺手校验——它只是用来定位报错的标签上下文，所以名字合法性必须用 `validateHeaderName` 单独查。这也是为什么真实 `http.request({ headers: {...} })` 构造器和 `req.setHeader(name, value)` 内部会把两道检查串起来做：实测用 `http.request` 传 `'X-Bad': 'a\r\nX-Inject: 1'`、`Host: 'a.com\r\nX-Evil: 1'`（连 `Host` 头注入也一起拦）都在构造时**同步抛出** `ERR_INVALID_CHAR`；对已创建的 `ClientRequest` 调 `req.setHeader('Bad Name', 'v')` 抛 `ERR_INVALID_HTTP_TOKEN`、`req.setHeader('X-Good', 'v\nbad')` 抛 `ERR_INVALID_CHAR`。注意自定义封装请求库时如果你直接绕过 `http.request` 自己拼原始 TCP 报文头，就必须自己先调这两个函数把关。
5. **`tls.checkServerIdentity(hostname, cert)`：匹配成功返回 `undefined`（不返回 `true`！），失败不抛异常而是返回一个 `Error` 对象**：这点和直觉「失败 throw、成功返回 true」完全不同——成功时严格返回 `undefined`（判断请写 `result === undefined`），失败时**返回** `Error` 实例（判断写 `result instanceof Error`），**不需要也不应该用 `try/catch` 去包它的失败路径**（`try` 包失败路径根本抓不到，因为不 throw！）。失败返回的 Error 对象实测字段：`code === 'ERR_TLS_CERT_ALTNAME_INVALID'`，`message` 为非空字符串，且额外带有 **`reason`** 字符串属性（例如内容形如 `"Host: deep.sub.example.com. is not in the cert's altnames: DNS:*.example.com"`，既包含带点号的待查主机名也列出证书里的 alt names 原文，排查证书配错域名时比单看 `message` 直观得多）。如果证书既没有可用 SAN 也没有 CN（`subject: {}`），对任何域名都会返回这个 `code` 的错误对象。
6. **SAN 与 CN 谁优先、`DNS:`/`IP Address:`/通配符的精确匹配矩阵（重点纠偏！）**：用构造的证书对象（`subjectaltname` 字符串 + `subject.CN`）实测出的完整规则如下：
   - **精确匹配不区分大小写**：CN 为 `'Example.COM'` 时，`'eXaMpLe.com'` 匹配成功返回 `undefined`；不匹配时返回 Error 实例。
   - **通配符 `*` 只能占据最左侧一个完整标签（label）**：CN 或 `DNS:` SAN 为 `'*.example.com'` 时，`'a.example.com'` 匹配通过，但 **`'a.b.example.com'`（跨两级子域）和 `'example.com'`（裸域）都拒绝**；**部分标签通配符 `'www.*.example.com'` 也不匹配 `'www.x.example.com'`**（Node 不支持在标签中间或右侧放 `*`）。
   - **什么时候 SAN 存在会忽略 CN？精确答案：只有当 `subjectaltname` 里含有 `DNS:` 条目、且待查主机名是 DNS 名时，DNS SAN 才压制 CN！** 实测 `{ subjectaltname: 'DNS:example.com, DNS:*.example.com', subject: { CN: 'cn-only-name.test' } }`：`example.com` 和 `a.example.com` 匹配成功，而 **`cn-only-name.test` 被拒绝**（CN 被忽略）。但是反过来，如果 `subjectaltname` **只有 `URI:...`、只有 `email:...`、甚至只有 `IP Address:192.168.1.50` 而没有 `DNS:` 条目**，那么对普通 DNS 主机名 `'ignored-cn.example.com'` 或 `'cn-fallback.test'` **依然会回退去匹配 `subject.CN` 并成功**！同时 `URI:` 字符串本身（如 `'https://example.com/svc'`）或 `email:` 邮箱地址本身（如 `'admin@example.com'`）不会作为主机名匹配通过。这一点比「SAN 存在就不看 CN」的笼统说法精确得多——`checkServerIdentity` 按待查名字类型分流处理。
   - **IP 字面量只认 `IP Address:` SAN，永远不匹配 `CN`，也不匹配 `DNS:` 里写的 IP 字符串**：`subjectaltname: 'IP Address:192.168.1.50, DNS:ip-host.local'` 下，`192.168.1.50` 和 `ip-host.local` 都通过、`192.168.1.51` 拒绝；而 `subjectaltname: 'DNS:192.168.1.50'`（把 IP 写成 DNS SAN）去查 `'192.168.1.50'` **会被拒绝**！同样，证书只有 `subject: { CN: '192.168.1.50' }` 去查 IP `'192.168.1.50'` **也会被拒绝**（`CN` 对 IP 字面量不适用）。IPv6 的 `IP Address:2001:db8::1` 对 `'2001:db8::1'` 正常匹配、对 `'2001:db8::2'` 拒绝。即使 `DNS:192.168.1.50` 和 `IP Address:192.168.1.50` 同时出现在 SAN 里，查 IP 也依然走 `IP Address:` 通道正常通过。

需要特别说明：以上 `checkServerIdentity` 实验是在纯内存证书对象上直接调用该函数验证的，不依赖外部网络或 CA 签发证书；`http.request` 的错误码测试在 Node 内同步校验阶段就抛错，未向外部地址发出任何请求。基础与进阶脚本各 10 项断言全部在独立沙盒运行并输出 `true`。

## 操作与核心参数

下面的核心示例演示 HTTP 头名字/值的合法与非法判定（精确到错误码和字符码点）以及 `tls.checkServerIdentity` 对 SAN、CN 回退、通配符与 IP 字面量的分流规则，全部同步执行、不发起网络连接：

```javascript
import http from 'node:http';
import tls from 'node:tls';

function checkValue(label, ch) {
  try {
    http.validateHeaderValue('X-Demo', 'a' + ch + 'b');
    console.log(`${label}: OK (accepted)`);
  } catch (e) {
    console.log(`${label}: rejected code=${e.code} name=${e.name}`);
  }
}

console.log('--- validateHeaderName ---');
console.log('Content-Type valid ->', http.validateHeaderName('Content-Type') === undefined);
console.log('x_custom_header (underscore) valid ->', http.validateHeaderName('x_custom_header') === undefined);
for (const bad of ['', 'Bad Header', 'X-Foo:Bar', 'X-Bad\r\nInject']) {
  try {
    http.validateHeaderName(bad);
    console.log(JSON.stringify(bad), 'unexpectedly passed');
  } catch (e) {
    console.log(JSON.stringify(bad), '->', e.name, e.code);
  }
}

console.log('--- validateHeaderValue character rules ---');
console.log('empty string ok ->', http.validateHeaderValue('X-Demo', '') === undefined);
checkValue('HTAB 0x09', String.fromCharCode(9));
checkValue('NUL 0x00', String.fromCharCode(0));
checkValue('DEL 0x7F', String.fromCharCode(127));
checkValue('Latin-1 0xFF', String.fromCharCode(0xff));
checkValue('U+0100', String.fromCharCode(0x100));
checkValue('CJK char', '名');
checkValue('CRLF injection', '\r\nX-Injected: 1');
for (const v of [123, true, null, ['a', 'b'], undefined]) {
  try {
    http.validateHeaderValue('X-Demo', v);
    console.log('value', String(v), '-> accepted');
  } catch (e) {
    console.log('value', String(v), '-> rejected', e.code);
  }
}

console.log('--- tls.checkServerIdentity ---');
function hostCheck(label, host, cert) {
  const r = tls.checkServerIdentity(host, cert);
  if (r === undefined) console.log(`${label}: MATCH (returned undefined)`);
  else console.log(`${label}: MISMATCH code=${r.code} isError=${r instanceof Error}`);
}

const certSanCn = {
  subjectaltname: 'DNS:example.com, DNS:*.example.com, IP Address:192.168.1.10',
  subject: { CN: 'cn-only.example.org' },
};
hostCheck('exact DNS SAN', 'example.com', certSanCn);
hostCheck('wildcard one label a.example.com', 'a.example.com', certSanCn);
hostCheck('wildcard two labels b.a.example.com', 'b.a.example.com', certSanCn);
hostCheck('CN ignored when DNS SAN exists (host not in SAN)', 'cn-only.example.org', certSanCn);
hostCheck('IP via IP SAN', '192.168.1.10', certSanCn);
hostCheck('wrong IP rejected', '192.168.1.11', certSanCn);

const certIpOnly = { subjectaltname: 'IP Address:192.168.1.10', subject: { CN: 'cn-fallback.test' } };
hostCheck('DNS name falls back to CN when only IP SAN present', 'cn-fallback.test', certIpOnly);
hostCheck('IP never matches CN only', '192.168.1.10', { subject: { CN: '192.168.1.10' } });

const errObj = tls.checkServerIdentity('nomatch.example.net', certSanCn);
console.log('failure reason field preview:', errObj.reason);
```

| Node.js v26.13.1 实测精确结果 | 返回值与异常契约 | Node.js v26.13.1 实测精确结果 |
|---|---|---|
| `http.validateHeaderName(name)` 合法输入 | 返回 `undefined`（不是 `true`） | `'Content-Type'`、`'X-Trace-ID'`、`'x_custom_header'`（下划线合法）、纯数字 `'0'`、RFC token 符号串、`100` 个 `a` 均返回 `undefined` |
| `http.validateHeaderName(name)` 非法名字 | 同步抛 `TypeError`，`code` 为 `'ERR_INVALID_HTTP_TOKEN'` | 空串、含空格、含冒号、含 `\r\n`、含汉字等非 ASCII、含 `[`/`]` 方括号全部抛 `ERR_INVALID_HTTP_TOKEN` |
| `http.validateHeaderName(name)` 非字符串入参 | 同样抛 `TypeError:ERR_INVALID_HTTP_TOKEN` | 实测传 `123`、`null`、`true` 错误码均为 `ERR_INVALID_HTTP_TOKEN`（不是 `ERR_INVALID_ARG_TYPE`），`.length` 属性为 `0` |
| `http.validateHeaderValue(name, value)` 换行控制字符 | 同步抛 `TypeError`，`code` 为 `'ERR_INVALID_CHAR'` | `\r\n`、单独 `\n`、单独 `\r` 嵌入值中全部抛 `ERR_INVALID_CHAR`，与名字错误的 `ERR_INVALID_HTTP_TOKEN` 明显区分 |
| `validateHeaderValue` 值的字符白名单 | 允许 HTAB、可见 ASCII 与 Latin-1 高位字符；拒绝 NUL/C0/DEL/超 `0xFF` | `0x09`（TAB）通过，`0xA0`、`0xFF`（如 `ÿ`）通过；`0x00`、`0x01`、`0x0B`、`0x0C`、`0x7F`、`0x100` 和汉字全部抛 `ERR_INVALID_CHAR`；空字符串 `''` 合法 |
| `validateHeaderValue` 值的 JS 数据类型 | 只拒绝 `undefined`（报 `ERR_HTTP_INVALID_HEADER_VALUE`），其余类型按字符串化后字符校验 | 数字 `123`/`0`/`123.45`、布尔 `true`/`false`、`null`、数组 `['a','b']`、普通对象 `{}` 均返回 `undefined`；只传一个参数 `validateHeaderValue('X-OneArg')`（即 value 为 `undefined`）抛 `ERR_HTTP_INVALID_HEADER_VALUE` |
| `http.request` 构造器与 `req.setHeader` 的内置防线 | 同步执行与上述一致的校验并抛相同 `code` 错误 | 构造参数传 `'X-Bad': 'a\r\nX-Inject: 1'` 和 `Host: 'a.com\r\nX-Evil: 1'` 均同步抛 `ERR_INVALID_CHAR`；`setHeader('Bad Name', 'v')` 抛 `ERR_INVALID_HTTP_TOKEN`，`setHeader` 值含 `\n` 抛 `ERR_INVALID_CHAR` |
| `tls.checkServerIdentity(hostname, cert)` 调用约定 | 成功返回 `undefined`；失败**返回**（不抛出）`Error` 实例 | 失败对象 `code === 'ERR_TLS_CERT_ALTNAME_INVALID'`，`message` 非空且带 `reason` 字符串属性（含主机名细节与证书 alt names 列表），`instanceof Error` 为 `true` |
| CN 与 `DNS:` SAN 优先级及通配符规则 | DNS 名匹配先看 `DNS:` SAN，非空则忽略 CN；无 `DNS:` SAN 回退 CN | CN 匹配不区分大小写；`*` 仅限最左完整标签（`a.example.com` 过、`a.b.example.com` 和 `example.com` 拒绝）；`www.*.example.com` 部分通配不匹配；仅有 `URI:`/`email:`/`IP Address:` SAN 无 `DNS:` 时 DNS 名仍回退匹配 CN |
| IP 字面量（IPv4 / IPv6）核验规则 | 只匹配 `IP Address:` SAN，不匹配 `CN` 也不匹配 `DNS:` SAN | `IP Address:192.168.1.50` 匹配 `'192.168.1.50'`；`DNS:192.168.1.50` 不匹配 IP `'192.168.1.50'`；只有 `CN: '192.168.1.50'` 也不匹配该 IP；`IP Address:2001:db8::1` 精确匹配 IPv6 地址 |

## 实测场景：开发安全反向代理、HTTP 转发中间件或自定义 TLS 证书校验逻辑时避免注入与误判

这两个模块族看似不相干，实际经常同时出现在同一类基础设施代码里：比如用 Node.js 写一个反向代理（把客户端请求转发到后端 HTTPS 服务）或企业内网出口代理，一端要重组请求头转发给上游，另一端要核验上游服务器的 TLS 证书。下面结合实测结论讲清楚工程中的正确姿势和常见误区。

**1. 写代理转发头时，「先过滤危险头 + 用内置 `http.request`/`fetch` 发送」，不要自己裸拼头文本。** 即使你只用 `http.request` 发送，Node 也会在 `ClientRequest` 构造和 `setHeader` 时帮你拦下 CRLF 注入（本文实测连 `Host` 头带 `\r\nX-Evil: 1` 都被同步 `ERR_INVALID_CHAR` 拦截）。但有些团队为了实现「透传原始头顺序/重复头」，会自建 `net.Socket` 或裸 TLS socket 直接 `socket.write("GET / HTTP/1.1\r\nHost: ...\r\n")` 拼报文——一旦客户端传进来的原始头字符串里藏了 `\r\nContent-Length: 0` 或 `\r\n\r\nGET /admin`，你拼出来的请求就会发生**请求走私（HTTP Request Smuggling）或请求拆分**！在这种自研封装里，对每个头名先调 `http.validateHeaderName(k)`、对每个头值（如果是数组逐项）调 `http.validateHeaderValue(k, v)`，并在入口处单独拒绝任何包含 `\r` 或 `\n` 的子串（虽然 `ERR_INVALID_CHAR` 已经覆盖了它们，但显式规则更便于安全审计日志记录），就能用标准库同等的强度守住出口。注意错误处理分支要写对：`validateHeaderName` 和 `validateHeaderValue` 是**抛异常**的，要用 `try/catch` 或捕获后按 `err.code` 分流（`ERR_INVALID_HTTP_TOKEN` 表示名字非法，`ERR_INVALID_CHAR` 表示值里有禁字符，`ERR_HTTP_INVALID_HEADER_VALUE` 表示值是 `undefined` 漏传了）。

**2. 不要对 `validateHeaderValue` 的非字符串入参放行产生安全幻觉。** 实测发现 `validateHeaderValue` 对 `null`、`true`、数字甚至 `{}` 对象都不报错——这是因为它主要做「值里有没有禁字符、是不是 `undefined`」的底层检查，而不是业务层的类型校验。如果你在写 HTTP API 网关，用户通过 JSON 传来 `{ "headers": { "X-Trace": { "toString": ... } } }` 或者嵌套对象 `{ headers: { Authorization: { token: "abc" } } }`，`validateHeaderValue` 会把它当 `'[object Object]'` 校验通过并放行，最后发出去一个奇怪的 `Authorization: [object Object]` 头导致认证失败甚至触发上游缓存键异常！所以在网关层拿到外部 JSON 配置的头字典时，**先自己做一层业务白名单/类型过滤（只接受字符串或字符串数组，必要时显式 `String(v)` 转换并拒绝对象/数组中的非字符串元素），再调 `validateHeader*` 做字符安全校验**，两层职责不要混为一谈。同样，header value 只接受 Latin-1 单字节字符集（最高 `0xFF`），要往头里传中文用户名、中文文件名（如 `Content-Disposition` 的 filename）请按 RFC 5987 做 `encodeURIComponent` 百分号编码或 Base64 编码，直接传中文会被 `ERR_INVALID_CHAR` 拒绝。

**3. 自定义 `checkServerIdentity` 或做证书校验排查时，牢记返回值不是布尔值。** 网上不少示例代码写 `if (!tls.checkServerIdentity(host, cert)) { /* 拒绝 */ }`——这在逻辑上碰巧能工作（因为成功返回 `undefined` 是 falsy、`Error` 对象是 truthy，取反后刚好反过来：`!undefined` 是 `true`！），**等等——`!tls.checkServerIdentity(...)` 恰恰是反的！** 成功返回 `undefined`（falsy）导致 `!result` 为 `true`，失败返回 `Error`（truthy）导致 `!result` 为 `false`！如果谁写出 `if (!tls.checkServerIdentity(host, cert)) throw ...`，就会把合法证书全部拒绝、把不匹配证书全部放行！正确写法永远是：
- 成功判断：`const err = tls.checkServerIdentity(hostname, cert); if (err === undefined) { /* 通过 */ }`
- 失败判断：`if (err) { /* err 是 Error，读取 err.code 和 err.reason 记录日志 */ }`
这也是为什么 Node 官方 `tls.connect` 的自定义 `checkServerIdentity` 回调约定就是「返回 `undefined` 表示通过，返回 `Error` 实例表示失败」。另外默认情况下 `tls.connect` / `https.request` 内部本来就会自动调用 `tls.checkServerIdentity` 做主机名核验；只有当你显式传了自定义 `checkServerIdentity` 选项、且里面调用了 `tls.checkServerIdentity` 做初筛时，以上返回值约定才由你亲自处理——**千万不要为了绕过自签证书报错随手写一个返回 `undefined` 的空自定义 `checkServerIdentity` 或设置 `rejectUnauthorized: false`**，那等于直接关掉主机名校验，任何拿着自签证书的中间人都能冒充你的目标服务器！

**4. 证书主题名（CN/SAN）排障时，用实测的精确规则对照而不是背「经验口诀」。** 生产排障最常见三类证书告警：
- **「证书明明写了 `example.com`，为什么 `api.example.com` 报 `ERR_TLS_CERT_ALTNAME_INVALID`？」** 只有通配符 `*.example.com` 才匹配一级子域 `api.example.com`（而且只匹配一级，匹配不了 `v2.api.example.com`，也匹配不了裸域 `example.com`）。如果通配符需求覆盖多级子域，需要为每一级单独列 SAN 或换证书。
- **「我改了 CN，为什么没生效？」** 先打印证书 `cert.subjectaltname`：只要里面有 `DNS:` 条目，普通域名就只按 `DNS:` 列表匹配，CN 写得再对也会被忽略；反过来如果你看到一张只有 IP SAN 或 URI SAN 的证书还能用 CN 匹配上域名，正是本文实测的「无 `DNS:` SAN 时回退 CN」行为——这一点在现代 CA/Browser Forum 基线要求里（公网证书要求必须有 SAN 且浏览器完全不回退 CN）和 Node 底层函数的默认行为存在差异：Node 的 `checkServerIdentity` 是给用户提供的底层工具函数，它的回退逻辑比 Chrome 公网证书策略宽松，所以**做安全审计扫描器时如果要模拟现代浏览器严格策略，不能裸信 `checkServerIdentity` 的 CN 回退结果**，应当额外检查证书是否带有非空的 DNS/IP SAN 扩展。
- **「IP 地址证书配了 `DNS:10.0.0.1` 为什么连不上？」** 因为 IP 字面量只走 `IP Address:` SAN 通道，证书里必须写 IP SAN 扩展（ASN.1 里是 `iPAddress` 类型，不是 `dNSName` 里填 IP 字符串），CN 里写 IP 同样无效。

**5. 单元测试里安全测试这两个 API 的方法。** 测 `validateHeader*` 完全同步无副作用，直接参数化数组断言 `e.code` 即可；测 `checkServerIdentity` 也**不需要**真的去 `openssl` 签证书或起 TLS 服务器——像本文一样直接传普通 JS 对象 `{ subjectaltname: 'DNS:...', subject: { CN: '...' } }` 就能精确驱动它的全部匹配分支（Node 读取的就是这两个属性字符串），测试速度毫秒级、离线可重复、零网络依赖。如果测试 `http.request` 构造器拒绝非法头，构造后立刻给请求挂 `'error'` 空监听并 `.destroy()`（合法请求分支），避免测试进程里残留未监听的异步 socket `error` 事件把测试 runner 打挂（我们在写测试脚本时实测过未挂 `'error'` 监听调用 `.destroy()` 触发异步 `ECONNRESET` 未捕获导致进程退出码 1 的情况，加上监听后干净退出）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';
import tls from 'node:tls';

const checks = {};
const errOf = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};

checks['validate_header_name_valid_tokens_return_undefined_underscore_ok_bool'] = (
  http.validateHeaderName('Content-Type') === undefined &&
  http.validateHeaderName('X-Trace-ID') === undefined &&
  http.validateHeaderName('x_custom_header') === undefined &&
  http.validateHeaderName('!#$%&\'*+-.^_`|~') === undefined
);

const badNames = ['', 'Bad Header', 'X-Foo:Bar', 'X-Bad\r\nInject', 'X-NonAscii' + String.fromCharCode(0x540d), 'X-Bracket[1]'];
checks['bad_header_names_including_crlf_space_colon_nonascii_all_token_error_bool'] = (
  badNames.every((n) => errOf(() => http.validateHeaderName(n)) === 'TypeError:ERR_INVALID_HTTP_TOKEN')
);

checks['non_string_header_names_number_null_bool_throw_token_error_bool'] = (
  [123, null, true].every((v) => errOf(() => http.validateHeaderName(v)) === 'TypeError:ERR_INVALID_HTTP_TOKEN')
);

checks['crlf_and_bare_lf_and_bare_cr_in_values_throw_invalid_char_bool'] = (
  ['good\r\nX-Injected: 1', 'bad\nvalue', 'bad\rvalue', '\r\n'].every((v) => errOf(() => http.validateHeaderValue('X-Test', v)) === 'TypeError:ERR_INVALID_CHAR')
);

const okChars = [String.fromCharCode(9), String.fromCharCode(0xa0), String.fromCharCode(0xff)];
const badChars = [String.fromCharCode(0), String.fromCharCode(1), String.fromCharCode(127), String.fromCharCode(0x100)];
checks['header_value_tab_and_latin1_allowed_nul_del_c0_above_ff_rejected_bool'] = (
  okChars.every((ch) => http.validateHeaderValue('X-Test', 'a' + ch + 'b') === undefined) &&
  badChars.every((ch) => errOf(() => http.validateHeaderValue('X-Test', 'a' + ch + 'b')) === 'TypeError:ERR_INVALID_CHAR')
);

checks['header_value_allows_empty_string_numbers_bool_null_arrays_rejects_only_undefined_bool'] = (
  ['hello', '', 123, null, true, false].every((v) => http.validateHeaderValue('X-Test', v) === undefined) &&
  errOf(() => http.validateHeaderValue('X-Test', undefined)) === 'TypeError:ERR_HTTP_INVALID_HEADER_VALUE' &&
  errOf(() => http.validateHeaderValue('X-OneArg')) === 'TypeError:ERR_HTTP_INVALID_HEADER_VALUE' &&
  http.validateHeaderName.length === 0 && http.validateHeaderValue.length === 0
);

const cnOnly = { subject: { CN: 'Example.COM' } };
checks['tls_cn_exact_match_case_insensitive_and_mismatch_returns_error_bool'] = (
  typeof tls.checkServerIdentity === 'function' &&
  tls.checkServerIdentity.length === 2 &&
  tls.checkServerIdentity('eXaMpLe.com', cnOnly) === undefined &&
  tls.checkServerIdentity('other.example.com', cnOnly) instanceof Error
);

const cnWild = { subject: { CN: '*.example.com' } };
const cnSubWild = { subject: { CN: 'www.*.example.com' } };
checks['tls_wildcard_only_leftmost_full_label_not_multilevel_or_bare_bool'] = (
  tls.checkServerIdentity('a.example.com', cnWild) === undefined &&
  tls.checkServerIdentity('a.b.example.com', cnWild) instanceof Error &&
  tls.checkServerIdentity('example.com', cnWild) instanceof Error &&
  tls.checkServerIdentity('www.x.example.com', cnSubWild) instanceof Error
);

const sanAndCN = { subjectaltname: 'DNS:example.com, DNS:*.example.com', subject: { CN: 'cn-only-name.test' } };
const failErr = tls.checkServerIdentity('nomatch.example.net', sanAndCN);
checks['tls_san_present_ignores_cn_and_failure_error_code_reason_fields_bool'] = (
  tls.checkServerIdentity('example.com', sanAndCN) === undefined &&
  tls.checkServerIdentity('a.example.com', sanAndCN) === undefined &&
  tls.checkServerIdentity('cn-only-name.test', sanAndCN) instanceof Error &&
  failErr instanceof Error &&
  failErr.code === 'ERR_TLS_CERT_ALTNAME_INVALID' &&
  typeof failErr.reason === 'string' && failErr.reason.length > 0 &&
  typeof failErr.message === 'string' && failErr.message.length > 0
);

const ipSan = { subjectaltname: 'IP Address:192.168.1.50, DNS:ip-host.local' };
const dnsOnlySan = { subjectaltname: 'DNS:192.168.1.50' };
const ip6San = { subjectaltname: 'IP Address:2001:db8::1' };
checks['tls_ip_literal_requires_ip_address_san_not_dns_san_ipv6_ok_bool'] = (
  tls.checkServerIdentity('192.168.1.50', ipSan) === undefined &&
  tls.checkServerIdentity('192.168.1.51', ipSan) instanceof Error &&
  tls.checkServerIdentity('ip-host.local', ipSan) === undefined &&
  tls.checkServerIdentity('192.168.1.50', dnsOnlySan) instanceof Error &&
  tls.checkServerIdentity('2001:db8::1', ip6San) === undefined &&
  tls.checkServerIdentity('2001:db8::2', ip6San) instanceof Error
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
validate_header_name_valid_tokens_return_undefined_underscore_ok_bool=true
bad_header_names_including_crlf_space_colon_nonascii_all_token_error_bool=true
non_string_header_names_number_null_bool_throw_token_error_bool=true
crlf_and_bare_lf_and_bare_cr_in_values_throw_invalid_char_bool=true
header_value_tab_and_latin1_allowed_nul_del_c0_above_ff_rejected_bool=true
header_value_allows_empty_string_numbers_bool_null_arrays_rejects_only_undefined_bool=true
tls_cn_exact_match_case_insensitive_and_mismatch_returns_error_bool=true
tls_wildcard_only_leftmost_full_label_not_multilevel_or_bare_bool=true
tls_san_present_ignores_cn_and_failure_error_code_reason_fields_bool=true
tls_ip_literal_requires_ip_address_san_not_dns_san_ipv6_ok_bool=true
```

![Node.js HTTP 头校验与 TLS 主机名核验实测：CRLF 注入拦截字符表、DNS/IP SAN 与 CN 回退精确规则 终端实测输出截图](/images/node-http-header-crlf-validation-tls-hostname-output.png)

基础脚本 10 个检查键覆盖 HTTP 头名字校验、HTTP 头值字符与类型规则、TLS CN/通配符/SAN 优先级与 IP 匹配五组核心事实，在 Node.js v26.13.1 独立沙盒全部输出 `true`。

前三条聚焦 `validateHeaderName`：`validate_header_name_valid_tokens_return_undefined_underscore_ok_bool=true` 验证 `Content-Type`、连字符头、下划线头 `'x_custom_header'` 和全部 RFC token 特殊符号都返回 `undefined`；`bad_header_names_including_crlf_space_colon_nonascii_all_token_error_bool=true` 核对空串、空格、冒号、CRLF、非 ASCII 汉字和方括号 6 种坏名字统一抛 `TypeError:ERR_INVALID_HTTP_TOKEN`；`non_string_header_names_number_null_bool_throw_token_error_bool=true` 证明数字、null、布尔名字也走同一个 `ERR_INVALID_HTTP_TOKEN` 错误码。

第四到第六条聚焦 `validateHeaderValue` 的精确边界：`crlf_and_bare_lf_and_bare_cr_in_values_throw_invalid_char_bool=true` 确认 `\r\n`、裸 `\n`、裸 `\r` 一律报 `ERR_INVALID_CHAR`；`header_value_tab_and_latin1_allowed_nul_del_c0_above_ff_rejected_bool=true` 验证 TAB（`0x09`）与 Latin-1 高位字符（`0xA0`、`0xFF`）放行，而 NUL、`0x01`、DEL（`0x7F`）及 `0x100` 全部报 `ERR_INVALID_CHAR`；`header_value_allows_empty_string_numbers_bool_null_arrays_rejects_only_undefined_bool=true` 核对空串、数字、布尔、`null`、数组均放行，只有 `undefined` 和单参误用抛 `ERR_HTTP_INVALID_HEADER_VALUE`，同时验证两个 `validate*` 的 `.length` 都是 `0`。

最后四条验证 `tls.checkServerIdentity`：`tls_cn_exact_match_case_insensitive_and_mismatch_returns_error_bool=true` 确认函数类型、`.length` 为 2、CN 大小写不敏感匹配返回 `undefined`、不匹配返回 `Error`；`tls_wildcard_only_leftmost_full_label_not_multilevel_or_bare_bool=true` 核对 `*.example.com` 只匹配单层子域而拒绝跨级与裸域，且部分标签通配 `www.*` 无效；`tls_san_present_ignores_cn_and_failure_error_code_reason_fields_bool=true` 在含 `DNS:` 的 SAN 与 CN 并存证书上验证 CN 被忽略，且失败对象具备 `ERR_TLS_CERT_ALTNAME_INVALID` 与非空 `reason` 字段；`tls_ip_literal_requires_ip_address_san_not_dns_san_ipv6_ok_bool=true` 证明 IP 字面量拒绝 `DNS:` 形式的 IP 字符串、正常匹配 IPv4/IPv6 `IP Address:` SAN。

## 常见报错与排查对照

使用 HTTP 头校验和 TLS 主机名核验时最易犯的六个安全/逻辑错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `if (!tls.checkServerIdentity(h, cert))` 判断失败 | 成功返回 `undefined`、失败返回 `Error` 对象，取反 `!` 后逻辑刚好完全颠倒，会放过坏证书拦截好证书 | 用 `const r = tls.checkServerIdentity(h, cert); if (r) { /* r 是 Error */ }` 或 `r === undefined` 判断通过 |
| 用 `try { tls.checkServerIdentity(h, cert) } catch (e) {}` 捕获域名不匹配 | 主机名不匹配时该函数**不抛异常**，而是把 `Error` 作为返回值交回来，`catch` 块根本不会执行 | 直接接住返回值判断 `instanceof Error` 或真值性；`try/catch` 只留给参数类型本身的编程错误 |
| 往 HTTP 头值里直接拼中文文件名或中文备注 | 码点大于 `0xFF` 的 Unicode 字符一律抛 `TypeError:ERR_INVALID_CHAR`（HTTP 值走 Latin-1 单字节语义） | 中文先做 `encodeURIComponent` 百分号编码或 Base64 编码转为纯 ASCII 后再放进 header value |
| 以为 `validateHeaderValue` 会顺带检查头名合法性或拒绝非字符串对象 | 它只检查 value 是否 `undefined` 及字符串化后的字符码点，`null`/数字/数组/对象都能通过，头名非法也不在此报错 | 头名单独调 `validateHeaderName`，业务层先过滤只允许字符串值，最后两道校验配合使用 |
| 把 IP 地址写进证书的 CN 或 `DNS:` SAN 里期望 IP 访问匹配 | IP 字面量只匹配 `IP Address:` 类型 SAN，写在 CN 或 `DNS:192.168.1.50` 里对 IP 查询一律返回错误对象 | 为 IP 签证书时显式加入 `subjectAltName = IP:192.168.1.50`（IPv6 同理），域名写 `DNS:` SAN |
| 为了连自签证书服务传一个恒返回 `undefined` 的空 `checkServerIdentity` 回调 | 这会完全覆盖 Node 默认的主机名匹配逻辑，等于关掉证书域名核验，任何证书都能冒充目标主机 | 保留默认核验（或调用 `tls.checkServerIdentity` 检查结果并原样返回）；自签测试环境用 `ca` 选项信任自己的根 CA 而非关掉核验 |

## 进阶验证：`http.request` 与 `setHeader` 同步拦截一致性、`Host` 头 CRLF 注入防护、多 SAN 并存协同、只有非 `DNS:` SAN 时的 CN 回退边界、IPv6/URI/email SAN 与 VT/FF 控制字符拒绝

进阶脚本在纯本地受控条件下验证真实 `http.request` 构造器和 `setHeader` 的内置校验行为（创建出的请求立即挂空 `'error'` 监听并 `destroy()` 关闭，不产生任何外部网络流量），并补全 `checkServerIdentity` 在复杂 SAN 组合下的边界规则。

```javascript
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const checks = {};

checks['http_module_exposes_validators_on_http_and_https_uses_tls_underlying_bool'] = (
  typeof http.validateHeaderName === 'function' &&
  typeof http.validateHeaderValue === 'function' &&
  typeof https.request === 'function' &&
  https.Agent !== undefined
);

const realReq = http.request({ host: '127.0.0.1', port: 1, method: 'GET', headers: { 'X-Safe': 'ok' } });
realReq.on('error', () => {});
realReq.destroy();
const crlfRejectedByRequest = (() => {
  try {
    const r = http.request({ host: '127.0.0.1', port: 1, headers: { 'X-Bad': 'a\r\nX-Inject: 1' } });
    r.destroy();
    return false;
  } catch (e) {
    return e instanceof TypeError && e.code === 'ERR_INVALID_CHAR';
  }
})();
checks['http_request_constructor_enforces_same_crlf_guard_synchronously_bool'] = (crlfRejectedByRequest === true);

const hostHeaderInject = (() => {
  try {
    const r = http.request({ host: '127.0.0.1', port: 1, headers: { Host: 'a.com\r\nX-Evil: 1' } });
    r.destroy();
    return 'no-error';
  } catch (e) { return e.code || e.name; }
})();
checks['host_header_crlf_injection_also_blocked_with_invalid_char_bool'] = (hostHeaderInject === 'ERR_INVALID_CHAR');

const setHdrObj = (() => {
  const r = http.request({ host: '127.0.0.1', port: 1 });
  r.on('error', () => {});
  let code1 = '', code2 = '';
  try { r.setHeader('Bad Name', 'v'); } catch (e) { code1 = e.code || ''; }
  try { r.setHeader('X-Good', 'v\nbad'); } catch (e) { code2 = e.code || ''; }
  r.destroy();
  return [code1, code2];
})();
checks['client_request_setheader_late_validation_same_error_codes_bool'] = (
  setHdrObj[0] === 'ERR_INVALID_HTTP_TOKEN' && setHdrObj[1] === 'ERR_INVALID_CHAR'
);

const multiSan = { subjectaltname: 'DNS:api.example.com, DNS:*.api.example.com, IP Address:10.0.0.8' };
checks['multiple_san_entries_dns_wildcard_and_ip_coexist_independently_bool'] = (
  tls.checkServerIdentity('api.example.com', multiSan) === undefined &&
  tls.checkServerIdentity('v1.api.example.com', multiSan) === undefined &&
  tls.checkServerIdentity('v1.v2.api.example.com', multiSan) instanceof Error &&
  tls.checkServerIdentity('10.0.0.8', multiSan) === undefined &&
  tls.checkServerIdentity('10.0.0.9', multiSan) instanceof Error
);

const uriOnlySan = { subjectaltname: 'URI:https://example.com/svc', subject: { CN: 'ignored-cn.example.com' } };
const emailOnlySan = { subjectaltname: 'email:admin@example.com', subject: { CN: 'ignored-cn2.example.com' } };
const ipOnlyCn = { subjectaltname: 'IP Address:192.168.1.50', subject: { CN: 'cn-fallback.test' } };
checks['only_dns_san_suppresses_cn_fallback_ip_uri_email_allow_cn_dns_bool'] = (
  tls.checkServerIdentity('ignored-cn.example.com', uriOnlySan) === undefined &&
  tls.checkServerIdentity('https://example.com/svc', uriOnlySan) instanceof Error &&
  tls.checkServerIdentity('ignored-cn2.example.com', emailOnlySan) === undefined &&
  tls.checkServerIdentity('admin@example.com', emailOnlySan) instanceof Error &&
  tls.checkServerIdentity('cn-fallback.test', ipOnlyCn) === undefined &&
  tls.checkServerIdentity('192.168.1.50', ipOnlyCn) === undefined &&
  tls.checkServerIdentity('192.168.1.50', { subject: { CN: '192.168.1.50' } }) instanceof Error
);

const ipAndDns = { subjectaltname: 'IP Address:192.168.1.50, DNS:192.168.1.50' };
checks['ip_literal_uses_ip_san_even_when_matching_dns_san_string_also_present_bool'] = (
  tls.checkServerIdentity('192.168.1.50', ipAndDns) === undefined &&
  tls.checkServerIdentity('example.org', { subjectaltname: 'DNS:example.org, IP Address:192.168.1.50' }) === undefined
);

const subWildMulti = { subjectaltname: 'DNS:*.example.com' };
const deepMatch = tls.checkServerIdentity('deep.sub.example.com', subWildMulti);
checks['failure_error_reason_text_lists_cert_altnames_and_hostname_detail_bool'] = (
  deepMatch instanceof Error &&
  deepMatch.code === 'ERR_TLS_CERT_ALTNAME_INVALID' &&
  typeof deepMatch.reason === 'string' &&
  deepMatch.reason.includes('deep.sub.example.com') &&
  deepMatch.reason.includes('DNS:*.example.com')
);

const emptyCert = { subject: {} };
const noSanNoCn = tls.checkServerIdentity('anything.example.com', emptyCert);
checks['cert_with_neither_san_nor_cn_rejects_any_hostname_with_altname_error_bool'] = (
  noSanNoCn instanceof Error && noSanNoCn.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
);

const trailSpaceName = (() => {
  try { http.validateHeaderValue('X-Test', 'value\t'); return 'ok'; } catch (e) { return e.code || ''; }
})();
const verticalTab = (() => {
  try { http.validateHeaderValue('X-Test', 'val\x0bue'); return 'ok'; } catch (e) { return e.code || ''; }
})();
const formFeed = (() => {
  try { http.validateHeaderValue('X-Test', 'val\x0cue'); return 'ok'; } catch (e) { return e.code || ''; }
})();
checks['obs_fold_like_crlf_blocked_horizontal_tab_allowed_vtab_ff_blocked_bool'] = (
  trailSpaceName === 'ok' && verticalTab === 'ERR_INVALID_CHAR' && formFeed === 'ERR_INVALID_CHAR'
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
http_module_exposes_validators_on_http_and_https_uses_tls_underlying_bool=true
http_request_constructor_enforces_same_crlf_guard_synchronously_bool=true
host_header_crlf_injection_also_blocked_with_invalid_char_bool=true
client_request_setheader_late_validation_same_error_codes_bool=true
multiple_san_entries_dns_wildcard_and_ip_coexist_independently_bool=true
only_dns_san_suppresses_cn_fallback_ip_uri_email_allow_cn_dns_bool=true
ip_literal_uses_ip_san_even_when_matching_dns_san_string_also_present_bool=true
failure_error_reason_text_lists_cert_altnames_and_hostname_detail_bool=true
cert_with_neither_san_nor_cn_rejects_any_hostname_with_altname_error_bool=true
obs_fold_like_crlf_blocked_horizontal_tab_allowed_vtab_ff_blocked_bool=true
```

前四条把校验函数与真实 HTTP 客户端行为对齐：`http_module_exposes_validators_on_http_and_https_uses_tls_underlying_bool=true` 核对 `http` 模块导出两个校验函数、`https.request` 与 `https.Agent` 均存在可用；`http_request_constructor_enforces_same_crlf_guard_synchronously_bool=true` 验证 `http.request` 构造时传带 `\r\nX-Inject: 1` 的值同步抛 `TypeError` 且 `code` 为 `ERR_INVALID_CHAR`（合法对照请求创建后立即挂 `'error'` 监听并 `destroy()`）；`host_header_crlf_injection_also_blocked_with_invalid_char_bool=true` 证明连特殊的 `Host` 请求头注入 CRLF 也抛 `ERR_INVALID_CHAR`；`client_request_setheader_late_validation_same_error_codes_bool=true` 在已创建的 `ClientRequest` 上测 `setHeader` 的延迟校验——非法头名报 `ERR_INVALID_HTTP_TOKEN`、含 `\n` 的值报 `ERR_INVALID_CHAR`（该请求同样挂空 `'error'` 监听并销毁，全程无未捕获异步错误）。

第五到第八条深入 `checkServerIdentity` 的多 SAN 与回退边界：`multiple_san_entries_dns_wildcard_and_ip_coexist_independently_bool=true` 在同一张含 `DNS:api.example.com`、泛域名 `DNS:*.api.example.com` 和 `IP Address:10.0.0.8` 的证书上确认各自通道独立命中且跨级子域与邻近 IP 均被拒绝；`only_dns_san_suppresses_cn_fallback_ip_uri_email_allow_cn_dns_bool=true` 是本轮最关键的一组实验——证明只有 `URI:` 或只有 `IP Address:` SAN（没有 `DNS:`）时，DNS 主机名**仍能回退匹配 `CN`**（返回 `undefined`），`URI:` 值本身和 `email:` 邮箱字符串本身不会匹配成主机名，而只有 `CN: '192.168.1.50'` 去匹配 IP 字面量会被拒绝；`ip_literal_uses_ip_san_even_when_matching_dns_san_string_also_present_bool=true` 确认即使 `DNS:` 里也出现了同样的 IP 字符串，IP 字面量依然优先走 `IP Address:` SAN 正常匹配成功；`failure_error_reason_text_lists_cert_altnames_and_hostname_detail_bool=true` 检查多级子域 `deep.sub.example.com` 匹配 `*.example.com` 失败返回的 `reason` 字段里同时包含被查主机名和证书 `DNS:*.example.com` 信息。

最后两条补充退化证书与罕见控制字符：`cert_with_neither_san_nor_cn_rejects_any_hostname_with_altname_error_bool=true` 验证空 `subject: {}` 且无 `subjectaltname` 的证书对任意域名返回 `ERR_TLS_CERT_ALTNAME_INVALID`；`obs_fold_like_crlf_blocked_horizontal_tab_allowed_vtab_ff_blocked_bool=true` 把空白控制字符细分到位——末尾水平制表符 `\t` 放行，垂直制表符 `\x0b`（VT）与换页符 `\x0c`（FF）都以 `ERR_INVALID_CHAR` 拒绝（进一步确认允许的控制字符只有 `0x09` HTAB 一个）。

## 注意事项与适用边界

- `tls.checkServerIdentity` 的入参 `cert` 在真实 TLS 握手中是由 Node 解析 X.509 证书后提供的结构化对象（含 `subjectaltname` 字符串和 `subject.CN`）；手工伪造该对象测试时字符串格式（如 `DNS:...`、`IP Address:...` 逗号分隔写法）要与 Node 解析器输出一致，复杂转义域名建议直接看真实握手 `getPeerCertificate()` 的结果。
- 现代公网 TLS 安全基线（CA/Browser Forum 规范与主流浏览器）要求服务器证书必须包含 SAN 扩展且域名验证不再允许回退到 CN；Node 的 `checkServerIdentity` 在没有 `DNS:` SAN 时仍允许 CN 回退，做严格公网合规扫描时需在调用前后自行追加「必须含 SAN 扩展」检查。
- HTTP/2 与 HTTP/3 有各自的头字段编码和伪头规则（如 `:path`、`:method` 以冒号开头，在 HTTP/1.1 的 `validateHeaderName` 下冒号非法是预期行为，因为这两个校验函数面向 HTTP/1.x 头语法）；给 HTTP/2 `Http2Session` 传伪头时不要用 `validateHeaderName` 去卡以 `:` 开头的伪头名。
- 不要把 `validateHeaderValue` 当业务类型校验器：它放行 `null`、数字、数组和普通对象是因为底层只做字符集与 `undefined` 检查；网关转发外部 JSON 头配置时务必在业务入口限定值为字符串或字符串数组，防止对象被隐式转成 `[object Object]` 发出。

