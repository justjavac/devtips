---
title: Node.js tls 回环服务器与证书信任校验实测
slug: node-tls-loopback-server-connect-authorized
summary: tls.connect 中 encrypted 只代表信道加密，authorized 才代表对端身份验证通过。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-12'
publishedAt: '2026-09-12'
tags:
- nodejs
- tls
- ssl
- network
---

在 Node.js 里用 `node:tls` 搭建只监听本机回环地址的 TLS 服务端并用 `tls.connect` 连接时，最需要分清的两个属性是 `encrypted` 与 `authorized`：前者只说明信道已经加密，后者才说明对端证书链和主机名身份校验真正通过。

为了让示例拷走就能离线运行且不依赖系统证书库，本文把自签测试证书与私钥 PEM 直接内嵌为字符串常量，服务端只监听 `127.0.0.1` 端口 `0` 由系统分配空闲端口。在 Node.js v26.13.1 实测：传入 `ca` 与匹配 `servername` 时已授权；不传 `ca` 严格校验时报自签深度错误；关闭校验后加密回显成功，但授权为假且错误原因以字符串保留。

证书 SAN 与 SNI 也有易错细节：通配符 `*.sub.devtest.invalid` 只覆盖一级子域，多一级就报备用名不匹配；证书受信但传错 `servername` 同样失败；IP 直连不传 `servername` 时用 IP SAN 核对，服务端读到的 `sock.servername` 是布尔 `false` 而非字符串。自定义 `checkServerIdentity` 则能替代默认主机名校验。

网络脚本最难缠的工程问题还不是握手参数，而是死锁与无法干净退出。服务端 socket 不挂 error 监听会在不受信客户端主动断开时抛出未处理异常；客户端与服务端互相等对方先关连接会双向卡死；定时器忘了清除会让事件循环多挂几秒。本文脚本统一跟踪所有客户端与服务端 socket、用单次结算标志防止重复 resolve、收到预期回显立即销毁客户端，并在 finally 中限时关闭所有服务器。实测 basic、adv 与核心片段连续三次运行退出码均为 0、标准错误为空且单次总耗时仅约 0.2 秒。

## 操作与核心参数

下面自包含代码把证书与私钥内嵌为常量，只从 `node:tls` 与 `node:crypto` 导入模块，在回环动态端口启动回显服务后顺序跑三种客户端：受信匹配域名、无信任根严格拒绝、关闭证书校验。输出 5 行固定标签结果，依次展示 SNI 名、第一组已授权且加密、第二组精确错误码，以及第三组已加密但未授权和对应原因字符串。

```javascript
import tls from 'node:tls'; import { X509Certificate } from 'node:crypto';
const keyPem = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCqR9rwUY9T35xG\ntM5ggJzzAjb7CuvxYq70TvPCI2/ecwEaSjXXcfPqd7VAUiH/TIIm73GlioTjFFem\nCw/Vnl7Ov3dk4z17TeXtlWBQHSoxRDf3eWwPZIAXVHZkxaeXupbdothedX6T/GAo\nPBI853vzkF9rm2OO/j2hdqBtrnyU5EZsv5wqGYgjlCHPNIYTtMp/OznuD2qFK6JF\nOAdee+ZEtM7ibuqc2tMCamvkk7IeSZC+MODkHpZVB1NXcdzl5xbcgJe6YGhK5o9B\n0kNXN4aS8xWBbq0oEL592ULdymP0F+h27MdROZLS3yMndGQyvNLKpMhCbe9F41rv\ntVYVRDAvAgMBAAECggEABqJYtqw2zVRqSPGaaMrEp/hvc/BvqNk+FRP5De3w2dXZ\nNnurBVh8jFIFpG/kFdzr5TXG/mVwhU2xly0vJ2oi1M3uNOa1lSw/x7XeKWuOzUSU\neaEoGKFtwXrvnJV8JhPa9N+iARbKy7E1fdvOn24qt3Pp2SNrXugri92MpTlQbpc1\n3kZQIyUfqiUpHWNh7Iyzvw9ncqDX62bx9DgWNXC+CCXNmYK822gkHZB4SfQIOih3\nDk0ENQ96JIQLO+xzU1zKqfzMNAF1lNziOLJpnos2qB9tLxJO6Lpmh081hiMq6N8c\nMcadnPIqV8tIcKH4bb6RhPWQfU9YjuPEmja/ikOnAQKBgQDmUJsgsvp6MgoTP27N\nMu+xCs+2FpiSEHsoWhb72B7btx9SwDL6N75ZOUitE7YOv8yG2zYLoFq5TMNr6ibT\nw1gtYCfJnpNo09iXrNlI6fhdxGH0J0RNxfpPopG0bh2HwnTnbXGnJtfs9AW6O0N9\npDWMZuQ0DN8+kIzaa385Jj7jIQKBgQC9RUxYS2orSwXrjIOeandEY+28lhCXVA0d\nfqR6U82nZ+b9NIPBhm54aVtxkom8Jd8sO5p28dmZhhuOqmrLICPluzss8R+WbQx0\namX2uLF4afaY4V5PTedzoZ9NMsfkemyfXFldkb1KgNeDzRGle4M0Y9gYZjvjSH0N\nnnphz9H5TwKBgFUqNVLQHAMXgdZAPI6waSXEY65niJ9qbMAtIBacgjyo6HJHFBKm\njkKcBh3KDiZCEjVD1iZSc3nVwuWivhzMPUz6I3xQoR3ASHU9u1NVATxbJAWOh5li\nvf64lLxtg4nyBByXwdEXcfzy9zM4Ouq4z/xNB9GfeOW/ufYCjhbp55NBAoGAb7yT\nf6S1/u0Bh7eilElCM+vSk/z7unryazEypM0IogXjBiSUjBFy8j8wrvHVwm+ROynM\n3N+WmN3lMupEtbo5tww7uSJ4hXPHYIrXuzn5+56C6GpUJPlW5JrL0uVhwO7NZZ89\nWtIJMAy0LqlH+6vZH3q6Pl1MibdnrDyc/1WTHl0CgYADaZM5B40nDZgeFeJ/sKrQ\nWXbUXnnZ9zGqlIatWwU4InTFynfWpzglYZUib16+qHrLLRGjPNhLjrp3q7TRZoHu\n4NfJmbpVn1EfLBZsAI+Qzyrs0/LCJ6cH9MVWx1aK2MIWESgg3ul9xjF8b34pqfL5\n6JfDSShb/ueJ4Yjx9pTLxA==\n-----END PRIVATE KEY-----\n";
const certPem = "-----BEGIN CERTIFICATE-----\nMIIDfDCCAmSgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADA2MRwwGgYDVQQDDBNh\ncHAuZGV2dGVzdC5pbnZhbGlkMRYwFAYDVQQKDA1EZXZUaXBzIFByb2JlMB4XDTI2\nMTIyNjA4MDM0NVoXDTM2MTIyMzA4MDM0NVowNjEcMBoGA1UEAwwTYXBwLmRldnRl\nc3QuaW52YWxpZDEWMBQGA1UECgwNRGV2VGlwcyBQcm9iZTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKpH2vBRj1PfnEa0zmCAnPMCNvsK6/FirvRO88Ij\nb95zARpKNddx8+p3tUBSIf9MgibvcaWKhOMUV6YLD9WeXs6/d2TjPXtN5e2VYFAd\nKjFEN/d5bA9kgBdUdmTFp5e6lt2i2F51fpP8YCg8Ejzne/OQX2ubY47+PaF2oG2u\nfJTkRmy/nCoZiCOUIc80hhO0yn87Oe4PaoUrokU4B1575kS0zuJu6pza0wJqa+ST\nsh5JkL4w4OQellUHU1dx3OXnFtyAl7pgaErmj0HSQ1c3hpLzFYFurSgQvn3ZQt3K\nY/QX6Hbsx1E5ktLfIyd0ZDK80sqkyEJt70XjWu+1VhVEMC8CAwEAAaOBkTCBjjAd\nBgNVHQ4EFgQUkXZ6HLN0CQLUKvmhBd7hnTAxFkowHwYDVR0jBBgwFoAUkXZ6HLN0\nCQLUKvmhBd7hnTAxFkowDwYDVR0TAQH/BAUwAwEB/zA7BgNVHREENDAyghNhcHAu\nZGV2dGVzdC5pbnZhbGlkghUqLnN1Yi5kZXZ0ZXN0LmludmFsaWSHBH8AAAEwDQYJ\nKoZIhvcNAQELBQADggEBAD5g/vyEqE9x69ITbneL0WCNpmFdKaZaOzl83FYKgs35\nWduAX8gjjO4eOwL/UpySImzzvRrR8HO56GM4MafZAOJqIo8T0gl3XSsVLuXDCqc5\noE4DMNXb11oTQD3M9lROIc27XM5DUaXXSdfmUOQf/Wnz58T+i20ljhRLUHgJBOnx\nNG05nNr3rv0NX0c2dlzToUM26UnRG7irg3eqZIHVrYciAj6V1+6l1m1bVu2UZWQV\nNr0h4Ke8n7omXGcIs6Lpz8r/bWPgI2ogch0pnDuYS95Ne7zQkYxcX+b+PA5ZuaYi\nS+lPSyrrLUfnjTj5LBQL32ahZaLV8/GRlz+QWFlX2RM=\n-----END CERTIFICATE-----\n";
const san = new X509Certificate(certPem).subjectAltName || '';
const sniName = (san.match(/DNS:([^\s,]+)/) || [])[1] || 'localhost';
async function withDeadline(promise, ms = 2500) {
  let t;
  try {
    return await Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('TIMEOUT')), ms); })]);
  } finally { clearTimeout(t); }
}
const server = tls.createServer({ key: keyPem, cert: certPem }, (s) => {
  s.on('data', (d) => s.write('ECHO:' + d.toString('utf8')));
  s.on('error', () => {});
});
server.on('error', () => {}); const sockets = new Set();
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
function runOnce(port, opts, payload) {
  return withDeadline(new Promise((resolve) => {
    const c = tls.connect({ host: '127.0.0.1', port, ...opts });
    let done = false, buf = '';
    const fin = (o) => { if (done) return; done = true; c.destroy(); resolve(o); };
    c.on('secureConnect', () => c.write(payload));
    c.on('data', (d) => { buf += d.toString('utf8'); if (buf === 'ECHO:' + payload) fin({ ok: true, auth: c.authorized, enc: c.encrypted, err: c.authorizationError }); });
    c.on('error', (e) => fin({ ok: false, code: e.code }));
  }));
}
async function main() {
  try {
    await withDeadline(new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); }));
    const port = server.address().port;
    const a = await runOnce(port, { ca: certPem, servername: sniName, rejectUnauthorized: true }, 'p1');
    const b = await runOnce(port, { servername: sniName, rejectUnauthorized: true }, 'p2');
    const c = await runOnce(port, { rejectUnauthorized: false }, 'p3');
    console.log('sni=' + sniName);
    console.log('trustedAuthEnc=' + (a.ok && a.auth && a.enc));
    console.log('untrustedCode=' + b.code);
    console.log('openEncButUnauth=' + (c.ok && c.enc && !c.auth));
    console.log('openAuthErr=' + c.err);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      const t = setTimeout(resolve, 800);
      server.close(() => { clearTimeout(t); resolve(); });
    });
  }
}
main().catch(() => process.exit(1));
```

| 本机实测行为与安全边界 | 基本语义与默认值 | 本机实测行为与安全边界 |
|---|---|---|
| `tls.createServer` 回环监听配置 | 传入内存中的 `key` 与 `cert` PEM 字符串并注册安全连接回调 | 绑定 `127.0.0.1` 与端口 0 由系统分配空闲端口，服务端回调只在服务端握手成功后触发 |
| `tls.connect` 客户端连接参数 | 指定目标主机端口、信任根 `ca`、SNI 名称 `servername` 等选项 | 不指定 `servername` 时用连接主机地址核对证书；IP 直连无 SNI 时服务端该属性为布尔 false |
| `ca` 与 `rejectUnauthorized` 信任配置 | 默认走系统信任库并开启严格校验，`ca` 可补充自定义信任根 PEM | 自签证书无 `ca` 且严格校验时报自签深度错误；关闭严格校验后握手照常完成但不做身份认证 |
| `authorized` 与 `encrypted` 属性分工 | 前者表示对端证书与身份已通过验证，后者表示 TLS 信道已加密 | 关闭证书校验时可同时满足加密为真而未授权为真（授权为假），两者表达的安全语义完全不同 |
| `authorizationError` 与错误码属性 | 握手失败原因走 error 事件参数，跳过校验连接的原因存在该属性上 | 严格拒绝时错误码为自签深度码；跳过校验时该属性是非空字符串原因码，完全受信成功时为 null |
| `servername` SNI 与证书 SAN 匹配 | 客户端连接选项，既发给服务端做 SNI 分发也用于核对证书名称 | 通配符只覆盖一个最左标签，多级前缀或错误域名报 `ERR_TLS_CERT_ALTNAME_INVALID` |
| `checkServerIdentity` 自定义身份检查 | 自定义身份核对回调，返回空值表示通过、返回 Error 对象表示拒绝 | 会替代默认 SAN 主机名校验：恒返回空值时非证书域名也可通过；返回自定义错误时消息原样传给客户端 |
| `minVersion` 与 `maxVersion` 版本边界 | 客户端与服务端均可限定允许协商的最低与最高 TLS 协议版本 | 任一端固定到 TLS 1.2 时协商结果精确为 TLS 1.2 字符串；默认版本检查断言前缀更稳妥 |

## 本地旁路代理与微服务 TLS 配置联调测试

设想你在 Node.js v26 环境开发一套内部微服务组件，其中一个模块会通过本机回环 TLS 连接 sidecar 代理，证书由团队私有测试 CA（或本地自签测试证书）签发。开发同学最常犯的两个错误都出现在「先把功能跑通再说」的联调阶段：一是遇到自签证书报错就顺手在 `tls.connect` 里把 `rejectUnauthorized` 关掉，看到接口能通、数据能回显就提交代码，完全没意识到 `encrypted` 为真只代表数据在链路上被加密了，而对端是谁根本没有经过认证，局域网里任何攻击者都能用自己的自签证书做中间人代理；二是在测试脚本里用固定端口起 TLS 服务，结果并行跑测试时端口冲突，或者测试结束后服务器句柄与超时定时器没清干净导致 CI 进程挂住几十秒才退出。本文的回环自包含模式正好解决这两个痛点：测试证书内嵌在代码常量里不读外部文件，端口用 `0` 动态分配，信任关系通过显式传入 `ca` 精确建立。

在实现服务端和客户端连接管理函数时，建议直接照抄经过实测验证的防死锁结构。服务端一侧要做三件事：把监听目标写死为 `127.0.0.1` 与端口 `0`（不对外暴露任何网卡接口），用 `server.on` 监听 `connection` 事件跟踪底层 TCP socket 并在安全连接回调里跟踪 TLS socket，且每个 socket 一拿到就挂上 error 监听器——因为严格客户端在证书不受信时会主动中止握手并断开 TCP，服务端 socket 很可能收到连接重置错误，没有 error 监听就会触发未捕获异常把进程打崩；另外给服务端挂上 `tlsClientError` 监听可以观测到这些握手失败。客户端一侧为每次连接封装一个 Promise，内部维护 `settled` 布尔标志，无论是收到完整预期回显、收到 error 还是提前收到 close，都走同一个结束函数：先检查标志防重入、读取并快照需要的属性（`authorized`、`authorizationError`、`getProtocol()`、对端证书字段等），然后调用 `destroy()` 销毁当前 socket 再 resolve，晚到的异步事件全部被忽略。

在外层生命周期与排错定位上也有明确步骤可循。所有启动监听、单次连接和关闭服务器的 Promise 都包进一个带 `finally` 清除定时器的 `withDeadline` 帮助函数，确保超时保护定时器一旦 Promise 结算就立即释放，绝不残留挂住事件循环的计时器句柄；外层测试主体用 `try/finally` 包住，在 `finally` 里遍历销毁所有集合中尚未关闭的 socket，再调用 `server.close()` 并用带清除逻辑的短定时器兜底，绝不写「客户端死等服务器先发 close、服务器又等客户端先关连接」这种双向等待。排查证书错误时按属性分流：如果触发的是客户端 error 事件且错误码为 `DEPTH_ZERO_SELF_SIGNED_CERT`，说明证书链信任根没配对（应通过 `ca` 传测试根证书而不是关闭校验）；如果是 `ERR_TLS_CERT_ALTNAME_INVALID`，说明根证书已经信了但 `servername` 与证书 SAN 对不上（检查拼写、单级通配范围或是否该用 IP SAN）；如果握手成功但 `authorized` 为假且 `authorizationError` 是非空字符串，则说明你正处于「已加密但未认证」的跳过校验状态。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';

const keyPem = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCqR9rwUY9T35xG\ntM5ggJzzAjb7CuvxYq70TvPCI2/ecwEaSjXXcfPqd7VAUiH/TIIm73GlioTjFFem\nCw/Vnl7Ov3dk4z17TeXtlWBQHSoxRDf3eWwPZIAXVHZkxaeXupbdothedX6T/GAo\nPBI853vzkF9rm2OO/j2hdqBtrnyU5EZsv5wqGYgjlCHPNIYTtMp/OznuD2qFK6JF\nOAdee+ZEtM7ibuqc2tMCamvkk7IeSZC+MODkHpZVB1NXcdzl5xbcgJe6YGhK5o9B\n0kNXN4aS8xWBbq0oEL592ULdymP0F+h27MdROZLS3yMndGQyvNLKpMhCbe9F41rv\ntVYVRDAvAgMBAAECggEABqJYtqw2zVRqSPGaaMrEp/hvc/BvqNk+FRP5De3w2dXZ\nNnurBVh8jFIFpG/kFdzr5TXG/mVwhU2xly0vJ2oi1M3uNOa1lSw/x7XeKWuOzUSU\neaEoGKFtwXrvnJV8JhPa9N+iARbKy7E1fdvOn24qt3Pp2SNrXugri92MpTlQbpc1\n3kZQIyUfqiUpHWNh7Iyzvw9ncqDX62bx9DgWNXC+CCXNmYK822gkHZB4SfQIOih3\nDk0ENQ96JIQLO+xzU1zKqfzMNAF1lNziOLJpnos2qB9tLxJO6Lpmh081hiMq6N8c\nMcadnPIqV8tIcKH4bb6RhPWQfU9YjuPEmja/ikOnAQKBgQDmUJsgsvp6MgoTP27N\nMu+xCs+2FpiSEHsoWhb72B7btx9SwDL6N75ZOUitE7YOv8yG2zYLoFq5TMNr6ibT\nw1gtYCfJnpNo09iXrNlI6fhdxGH0J0RNxfpPopG0bh2HwnTnbXGnJtfs9AW6O0N9\npDWMZuQ0DN8+kIzaa385Jj7jIQKBgQC9RUxYS2orSwXrjIOeandEY+28lhCXVA0d\nfqR6U82nZ+b9NIPBhm54aVtxkom8Jd8sO5p28dmZhhuOqmrLICPluzss8R+WbQx0\namX2uLF4afaY4V5PTedzoZ9NMsfkemyfXFldkb1KgNeDzRGle4M0Y9gYZjvjSH0N\nnnphz9H5TwKBgFUqNVLQHAMXgdZAPI6waSXEY65niJ9qbMAtIBacgjyo6HJHFBKm\njkKcBh3KDiZCEjVD1iZSc3nVwuWivhzMPUz6I3xQoR3ASHU9u1NVATxbJAWOh5li\nvf64lLxtg4nyBByXwdEXcfzy9zM4Ouq4z/xNB9GfeOW/ufYCjhbp55NBAoGAb7yT\nf6S1/u0Bh7eilElCM+vSk/z7unryazEypM0IogXjBiSUjBFy8j8wrvHVwm+ROynM\n3N+WmN3lMupEtbo5tww7uSJ4hXPHYIrXuzn5+56C6GpUJPlW5JrL0uVhwO7NZZ89\nWtIJMAy0LqlH+6vZH3q6Pl1MibdnrDyc/1WTHl0CgYADaZM5B40nDZgeFeJ/sKrQ\nWXbUXnnZ9zGqlIatWwU4InTFynfWpzglYZUib16+qHrLLRGjPNhLjrp3q7TRZoHu\n4NfJmbpVn1EfLBZsAI+Qzyrs0/LCJ6cH9MVWx1aK2MIWESgg3ul9xjF8b34pqfL5\n6JfDSShb/ueJ4Yjx9pTLxA==\n-----END PRIVATE KEY-----\n";
const certPem = "-----BEGIN CERTIFICATE-----\nMIIDfDCCAmSgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADA2MRwwGgYDVQQDDBNh\ncHAuZGV2dGVzdC5pbnZhbGlkMRYwFAYDVQQKDA1EZXZUaXBzIFByb2JlMB4XDTI2\nMTIyNjA4MDM0NVoXDTM2MTIyMzA4MDM0NVowNjEcMBoGA1UEAwwTYXBwLmRldnRl\nc3QuaW52YWxpZDEWMBQGA1UECgwNRGV2VGlwcyBQcm9iZTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKpH2vBRj1PfnEa0zmCAnPMCNvsK6/FirvRO88Ij\nb95zARpKNddx8+p3tUBSIf9MgibvcaWKhOMUV6YLD9WeXs6/d2TjPXtN5e2VYFAd\nKjFEN/d5bA9kgBdUdmTFp5e6lt2i2F51fpP8YCg8Ejzne/OQX2ubY47+PaF2oG2u\nfJTkRmy/nCoZiCOUIc80hhO0yn87Oe4PaoUrokU4B1575kS0zuJu6pza0wJqa+ST\nsh5JkL4w4OQellUHU1dx3OXnFtyAl7pgaErmj0HSQ1c3hpLzFYFurSgQvn3ZQt3K\nY/QX6Hbsx1E5ktLfIyd0ZDK80sqkyEJt70XjWu+1VhVEMC8CAwEAAaOBkTCBjjAd\nBgNVHQ4EFgQUkXZ6HLN0CQLUKvmhBd7hnTAxFkowHwYDVR0jBBgwFoAUkXZ6HLN0\nCQLUKvmhBd7hnTAxFkowDwYDVR0TAQH/BAUwAwEB/zA7BgNVHREENDAyghNhcHAu\nZGV2dGVzdC5pbnZhbGlkghUqLnN1Yi5kZXZ0ZXN0LmludmFsaWSHBH8AAAEwDQYJ\nKoZIhvcNAQELBQADggEBAD5g/vyEqE9x69ITbneL0WCNpmFdKaZaOzl83FYKgs35\nWduAX8gjjO4eOwL/UpySImzzvRrR8HO56GM4MafZAOJqIo8T0gl3XSsVLuXDCqc5\noE4DMNXb11oTQD3M9lROIc27XM5DUaXXSdfmUOQf/Wnz58T+i20ljhRLUHgJBOnx\nNG05nNr3rv0NX0c2dlzToUM26UnRG7irg3eqZIHVrYciAj6V1+6l1m1bVu2UZWQV\nNr0h4Ke8n7omXGcIs6Lpz8r/bWPgI2ogch0pnDuYS95Ne7zQkYxcX+b+PA5ZuaYi\nS+lPSyrrLUfnjTj5LBQL32ahZaLV8/GRlz+QWFlX2RM=\n-----END CERTIFICATE-----\n";

const x509 = new X509Certificate(certPem);
const sanText = x509.subjectAltName || '';
const dnsMatch = sanText.match(/DNS:([^\s,]+)/);
const rawDns = dnsMatch ? dnsMatch[1] : '';
const sniName = rawDns.startsWith('*.') ? 'www.' + rawDns.slice(2) : (rawDns || 'localhost');

const clients = new Set();
const srvSocks = new Set();
const rawSocks = new Set();
const allServers = [];
const srvFatalErrors = [];

async function withDeadline(promise, ms = 2500) {
  let t;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => {
        t = setTimeout(() => rej(new Error('DEADLINE_EXCEEDED')), ms);
      }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

async function closeServerBounded(server, ms = 800) {
  if (!server.listening) return true;
  let t;
  let closed = false;
  try {
    await Promise.race([
      new Promise((resolve) => {
        server.close(() => {
          closed = true;
          resolve();
        });
      }),
      new Promise((resolve) => {
        t = setTimeout(resolve, ms);
      }),
    ]);
    return closed && !server.listening;
  } finally {
    clearTimeout(t);
  }
}

async function startEchoServer(extraOpts = {}) {
  const serverNames = [];
  const tlsErrors = [];
  const server = tls.createServer({ key: keyPem, cert: certPem, ...extraOpts }, (s) => {
    srvSocks.add(s);
    serverNames.push(s.servername);
    s.on('data', (ch) => {
      s.write('ECHO:' + ch.toString('utf8'));
    });
    s.on('error', () => {});
    s.on('close', () => {
      srvSocks.delete(s);
    });
  });
  server.on('connection', (raw) => {
    rawSocks.add(raw);
    raw.on('close', () => {
      rawSocks.delete(raw);
    });
  });
  server.on('error', (e) => {
    srvFatalErrors.push(e);
  });
  server.on('tlsClientError', (e) => {
    tlsErrors.push(e);
  });
  allServers.push(server);
  await withDeadline(new Promise((res, rej) => {
    const onListenErr = (e) => rej(e);
    server.once('error', onListenErr);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onListenErr);
      res();
    });
  }));
  return { server, serverNames, tlsErrors };
}

function connectOnce(port, opts, payload = 'ping') {
  return withDeadline(new Promise((resolve) => {
    const c = tls.connect({ host: '127.0.0.1', port, ...opts });
    clients.add(c);
    let settled = false;
    let buf = '';
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      clients.delete(c);
      c.destroy();
      resolve(obj);
    };
    c.on('secureConnect', () => {
      c.write(payload);
    });
    c.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf === 'ECHO:' + payload) {
        const pc = c.getPeerCertificate();
        const pcr = c.getPeerCertificate(true);
        finish({
          kind: 'ok',
          echoOk: true,
          authorized: c.authorized === true,
          authorizedFalse: c.authorized === false,
          authErr: c.authorizationError,
          encrypted: c.encrypted === true,
          proto: c.getProtocol(),
          cipher: c.getCipher(),
          cn: pc && pc.subject ? pc.subject.CN : '',
          hasRaw: Buffer.isBuffer(pcr && pcr.raw),
        });
      }
    });
    c.on('error', (e) => {
      finish({
        kind: 'err',
        code: e.code,
        msg: typeof e.message === 'string' ? e.message : '',
        authorizedFalse: c.authorized === false,
        encrypted: c.encrypted === true,
      });
    });
    c.on('close', () => {
      finish({ kind: 'close', code: null, authorizedFalse: c.authorized === false, encrypted: c.encrypted === true });
    });
  }));
}

async function closeAll() {
  for (const c of clients) c.destroy();
  for (const s of srvSocks) s.destroy();
  for (const s of rawSocks) s.destroy();
  clients.clear();
  srvSocks.clear();
  rawSocks.clear();
  await Promise.all(allServers.map((srv) => closeServerBounded(srv, 800)));
}

async function main() {
  const out = {};
  let s1 = null;
  try {
    s1 = await startEchoServer();
    const addr = s1.server.address();
    const a = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: sniName, rejectUnauthorized: true,
    }, 'basic-trusted-1');

    out.listen_ok = addr.address === '127.0.0.1' && addr.port >= 1 && addr.port <= 65535 && s1.server.listening === true
      && sanText.includes('DNS:app.devtest.invalid') && sanText.includes('IP Address:127.0.0.1') && sniName === 'app.devtest.invalid';

    out.trusted_auth_enc_ok = a.kind === 'ok' && a.authorized === true && a.encrypted === true && a.echoOk === true && a.authErr === null;

    const a2 = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: sniName, rejectUnauthorized: true,
    }, 'basic-trusted-2');
    out.proto_cipher_peer_cert_ok = a2.kind === 'ok' && typeof a2.proto === 'string' && a2.proto.startsWith('TLS')
      && a2.cipher && typeof a2.cipher.name === 'string' && a2.cipher.name.length > 0
      && a2.cn === 'app.devtest.invalid' && a2.hasRaw === true;

    const b = await connectOnce(s1.server.address().port, {
      servername: sniName, rejectUnauthorized: true,
    }, 'untrusted-should-fail');
    out.untrusted_strict_depth_zero_ok = b.kind === 'err' && b.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
      && b.authorizedFalse === true && b.msg.includes('self-signed certificate');

    const c = await connectOnce(s1.server.address().port, {
      rejectUnauthorized: false,
    }, 'no-verify-echo');
    out.reject_unauth_false_still_encrypted_ok = c.kind === 'ok' && c.encrypted === true
      && c.authorizedFalse === true && c.echoOk === true;
    out.reject_unauth_false_auth_err_code_ok = typeof c.authErr === 'string'
      && c.authErr.length > 0 && c.authErr === 'DEPTH_ZERO_SELF_SIGNED_CERT';

    const beforeConns = s1.serverNames.length;
    const payloadRes = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: sniName, rejectUnauthorized: true,
    }, 'devtips-0912-roundtrip');
    out.echo_roundtrip_exact_ok = payloadRes.kind === 'ok' && payloadRes.echoOk === true
      && s1.serverNames.length === beforeConns + 1;

    out.domain_sni_visible_server_ok = s1.serverNames[s1.serverNames.length - 1] === sniName;

    const ipRes = await connectOnce(s1.server.address().port, {
      ca: certPem, rejectUnauthorized: true,
    }, 'ip-san-check');
    out.ip_connect_uses_ip_san_no_sni_ok = ipRes.kind === 'ok' && ipRes.authorized === true
      && s1.serverNames[s1.serverNames.length - 1] === false;
  } finally {
    await closeAll();
  }
  out.cleanup_ok = allServers.every((srv) => !srv.listening) && clients.size === 0
    && srvSocks.size === 0 && rawSocks.size === 0 && srvFatalErrors.length === 0;

  const results = [
    ['loopback_listen_and_san_ok', out.listen_ok],
    ['trusted_ca_san_authorized_ok', out.trusted_auth_enc_ok],
    ['proto_cipher_peer_cert_fields_ok', out.proto_cipher_peer_cert_ok],
    ['untrusted_strict_depth_zero_ok', out.untrusted_strict_depth_zero_ok],
    ['reject_unauth_false_encrypted_untrusted_ok', out.reject_unauth_false_still_encrypted_ok],
    ['reject_unauth_false_auth_err_string_ok', out.reject_unauth_false_auth_err_code_ok],
    ['echo_roundtrip_and_conn_count_ok', out.echo_roundtrip_exact_ok],
    ['domain_sni_seen_by_server_ok', out.domain_sni_visible_server_ok],
    ['ip_connect_ip_san_no_sni_ok', out.ip_connect_uses_ip_san_no_sni_ok],
    ['server_closed_sockets_released_ok', out.cleanup_ok],
  ];
  if (results.length !== 10 || !results.every(([, v]) => v === true)) {
    console.error('FAILED', results.filter(([, v]) => v !== true).map(([k]) => k).join(','));
    process.exitCode = 1;
    return;
  }
  for (const [k] of results) console.log(k + '=true');
}

main().catch((e) => {
  console.error('FATAL', e && e.message ? e.message : String(e));
  process.exit(1);
});
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
loopback_listen_and_san_ok=true
trusted_ca_san_authorized_ok=true
proto_cipher_peer_cert_fields_ok=true
untrusted_strict_depth_zero_ok=true
reject_unauth_false_encrypted_untrusted_ok=true
reject_unauth_false_auth_err_string_ok=true
echo_roundtrip_and_conn_count_ok=true
domain_sni_seen_by_server_ok=true
ip_connect_ip_san_no_sni_ok=true
server_closed_sockets_released_ok=true
```

![Node.js tls 回环服务器与证书信任校验实测 终端实测输出截图](/images/node-tls-loopback-server-connect-authorized-output.png)

基础脚本前十项断言按「监听与证书解析 → 受信客户端 → 严格拒绝 → 跳过校验 → SNI 与回显 → 清理」的顺序展开。`loopback_listen_and_san_ok=true` 验证服务器地址对象的 `address` 精确为 `127.0.0.1`、端口号在 1 到 65535 之间且处于监听状态，同时用从 `node:crypto` 具名导入的 `X509Certificate` 解析内嵌 PEM 证书，确认 `subjectAltName` 文本里同时包含 DNS 名 `app.devtest.invalid` 与 IP 地址条目 `127.0.0.1`，脚本据此推导出的 `sniName` 精确等于第一个 DNS 名 `app.devtest.invalid`。接着 `trusted_ca_san_authorized_ok=true` 以传入 `ca` 证书文本、匹配 `servername` 和开启严格校验的参数建立第一条连接，收到正确回显时快照属性显示 `authorized` 为真、`encrypted` 为真、回显核对通过，且 `authorizationError` 严格等于 `null`——信任链与主机名都验证通过后没有残留认证错误。

第三条与第四条把「正常连接看到什么、错误连接报什么」具体化。`proto_cipher_peer_cert_fields_ok=true` 在同一服务器上再建立第二条受信连接，验证 `getProtocol()` 返回以 `TLS` 开头的字符串（默认实测为 TLSv1.3 但断言只锁前缀以兼容版本配置差异），`getCipher()` 返回含非空字符串 `name` 属性的对象，对端证书对象 `getPeerCertificate()` 的 `subject.CN` 精确为证书通用名 `app.devtest.invalid`，而带详细参数调用的 `getPeerCertificate(true)` 的 `raw` 字段确为 `Buffer` 实例。`untrusted_strict_depth_zero_ok=true` 模拟不传 `ca`、保持 `rejectUnauthorized` 开启的客户端：它不信任本机这张自签证书，握手失败并触发客户端 error 事件，快照里错误码精确等于 `DEPTH_ZERO_SELF_SIGNED_CERT`，`authorized` 为假，错误消息中包含 `self-signed certificate` 文本。Node 26 这条消息的完整提示还会建议本机安装根证书或使用 `--use-system-ca` 参数，但在测试和私有部署里更可控的做法是显式传 `ca` 而不是改全局信任行为。

第五到第七项对照「关闭证书校验」的安全代价与连接正确性。`reject_unauth_false_encrypted_untrusted_ok=true` 和 `reject_unauth_false_auth_err_string_ok=true` 检查 `rejectUnauthorized` 设为假、同样不传 `ca` 的连接：TLS 握手完整走完，客户端收到服务端回写的 `ECHO:` 前缀回显文本，信道加密标志 `encrypted` 依然为 `true`；可是同一时刻 `authorized` 明确为 `false`，`authorizationError` 是一个长度非零的字符串且内容精确为 `DEPTH_ZERO_SELF_SIGNED_CERT`。这组对照把全文核心结论用布尔值钉死：`encrypted` 与 `authorized` 可以同时一个真一个假，关闭校验并没有消除证书问题，只是把验证失败的后果留给了你自行承担，因此绝不能把这个开关当成生产环境的报错修复手段。`echo_roundtrip_and_conn_count_ok=true` 使用专属负载字符串验证回显内容逐字节符合预期，并确认该次连接让服务端安全连接计数恰好增加了 1，证明前面的失败握手与跳过校验连接统计没有错位。

最后三项验证 SNI 可见性与资源清理闭环。`domain_sni_seen_by_server_ok=true` 确认客户端传入域名 `servername` 时，服务端安全连接回调里的 `sock.servername` 精确等于该域名字符串 `app.devtest.invalid`。`ip_connect_ip_san_no_sni_ok=true` 不传 `servername` 而只指定连接主机 `127.0.0.1` 与 `ca`：客户端凭证书里的 IP SAN 成功通过身份验证（`authorized` 为真），但服务端读到的 `sock.servername` 严格等于布尔值 `false` 而不是字符串——因为 IP 直连默认不发送域名形式的 SNI 扩展，所以服务端若按 `servername` 字符串分发证书逻辑必须处理这个布尔假值。`server_closed_sockets_released_ok=true` 在 `finally` 执行完全部 socket 销毁和限时 `server.close` 之后检查：所有跟踪过的服务器都不再处于监听状态，客户端集合与服务端 socket 集合大小归零，期间服务端持久 error 监听收集到的致命错误数组为空。沙盒 basic 与 adv 连续三次直接运行均实测约 0.16 至 0.20 秒结束，标准错误长度为 0，输出逐字节一致。

## 常见报错与排查对照

下表汇总了用 `node:tls` 编写回环或内网 TLS 服务时最常见的八类异常与隐患。排查先看是握手 error 报错还是握手后属性异常，再区分错误码属于信任链问题还是名称匹配问题，最后检查 socket 与定时器清理路径。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 进程崩溃报 `Unhandled error event` 于服务端 socket | 不受信客户端握手失败主动断开，服务端 TLS socket 发出重置类 error 而没有监听者 | 每个服务端连接 socket 建立时立即挂 error 监听器，客户端 socket 同样全部挂 error 处理 |
| 测试已打印结果但 Node 进程迟迟不退出 | 超时保护定时器未清除继续挂住事件循环，或仍有未销毁 socket 占用句柄 | 所有超时 timer 在 `finally` 中 clearTimeout，结束统一 destroy 全部 socket 并限时 close |
| 关闭服务器时 Promise 卡死直到超时 | `server.close` 回调等待现有连接先关闭，而客户端又在等 `server.close` 后才结束 | 客户端拿到预期回显即自行 destroy 并结算，外层 finally 先销毁 socket 再限时关闭服务器 |
| 客户端报 `DEPTH_ZERO_SELF_SIGNED_CERT` | 服务端使用自签证书而客户端未通过 `ca` 信任它且保持严格证书校验 | 测试环境把自签证书 PEM 作为 `ca` 传入；生产换受信 CA 证书，不要关闭校验 |
| 传了 `ca` 仍报 `ERR_TLS_CERT_ALTNAME_INVALID` | 证书链已获信任但 `servername` 与证书 SAN 中的 DNS 名或 IP 条目不匹配 | 用 `X509Certificate` 打印 subjectAltName 核对连接域名，检查通配符层级是否超出单级 |
| 连接能通但 `authorized` 为假且留有错误字符串 | 客户端配置了 `rejectUnauthorized` 关闭严格校验，框架只跳过验证不中断连接 | 把 `authorized` 作为安全断言条件，生产环境移除跳过校验配置并修正信任根 |
| 读取证书 SAN 时报 `X509Certificate` 不是构造函数 | 在 ESM 中直接用了全局 `crypto`（WebCrypto 对象）而不是 `node:crypto` 模块导出 | 使用 `node:crypto` 的具名导入 `X509Certificate` 或默认导入对象上的同名属性 |
| 自定义身份钩子没生效或错误消息丢失 | 误解 `checkServerIdentity` 返回值约定（误返回布尔值而非空值或 Error） | 严格按约定返回空值通过、返回 Error 实例拒绝，并在回调内核对证书字段 |

## 验证通配符 SAN、自定义身份钩子与协议版本锁定

进阶脚本在同一套自包含回环架构上叠加十个深层用例：通配符 SAN 的一级匹配与多级拒绝、证书受信但 SNI 错误时仍拒绝、`checkServerIdentity` 返回空值与返回 Error 的相反结果、客户端与服务端各自把 TLS 版本限定到 1.2 时的协商结果、失败握手触发服务端 `tlsClientError` 事件、域名 SNI 在跳过证书校验时依然发送给服务端，以及同时管理三个回环服务器的完整清理。

```javascript
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';

const keyPem = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCqR9rwUY9T35xG\ntM5ggJzzAjb7CuvxYq70TvPCI2/ecwEaSjXXcfPqd7VAUiH/TIIm73GlioTjFFem\nCw/Vnl7Ov3dk4z17TeXtlWBQHSoxRDf3eWwPZIAXVHZkxaeXupbdothedX6T/GAo\nPBI853vzkF9rm2OO/j2hdqBtrnyU5EZsv5wqGYgjlCHPNIYTtMp/OznuD2qFK6JF\nOAdee+ZEtM7ibuqc2tMCamvkk7IeSZC+MODkHpZVB1NXcdzl5xbcgJe6YGhK5o9B\n0kNXN4aS8xWBbq0oEL592ULdymP0F+h27MdROZLS3yMndGQyvNLKpMhCbe9F41rv\ntVYVRDAvAgMBAAECggEABqJYtqw2zVRqSPGaaMrEp/hvc/BvqNk+FRP5De3w2dXZ\nNnurBVh8jFIFpG/kFdzr5TXG/mVwhU2xly0vJ2oi1M3uNOa1lSw/x7XeKWuOzUSU\neaEoGKFtwXrvnJV8JhPa9N+iARbKy7E1fdvOn24qt3Pp2SNrXugri92MpTlQbpc1\n3kZQIyUfqiUpHWNh7Iyzvw9ncqDX62bx9DgWNXC+CCXNmYK822gkHZB4SfQIOih3\nDk0ENQ96JIQLO+xzU1zKqfzMNAF1lNziOLJpnos2qB9tLxJO6Lpmh081hiMq6N8c\nMcadnPIqV8tIcKH4bb6RhPWQfU9YjuPEmja/ikOnAQKBgQDmUJsgsvp6MgoTP27N\nMu+xCs+2FpiSEHsoWhb72B7btx9SwDL6N75ZOUitE7YOv8yG2zYLoFq5TMNr6ibT\nw1gtYCfJnpNo09iXrNlI6fhdxGH0J0RNxfpPopG0bh2HwnTnbXGnJtfs9AW6O0N9\npDWMZuQ0DN8+kIzaa385Jj7jIQKBgQC9RUxYS2orSwXrjIOeandEY+28lhCXVA0d\nfqR6U82nZ+b9NIPBhm54aVtxkom8Jd8sO5p28dmZhhuOqmrLICPluzss8R+WbQx0\namX2uLF4afaY4V5PTedzoZ9NMsfkemyfXFldkb1KgNeDzRGle4M0Y9gYZjvjSH0N\nnnphz9H5TwKBgFUqNVLQHAMXgdZAPI6waSXEY65niJ9qbMAtIBacgjyo6HJHFBKm\njkKcBh3KDiZCEjVD1iZSc3nVwuWivhzMPUz6I3xQoR3ASHU9u1NVATxbJAWOh5li\nvf64lLxtg4nyBByXwdEXcfzy9zM4Ouq4z/xNB9GfeOW/ufYCjhbp55NBAoGAb7yT\nf6S1/u0Bh7eilElCM+vSk/z7unryazEypM0IogXjBiSUjBFy8j8wrvHVwm+ROynM\n3N+WmN3lMupEtbo5tww7uSJ4hXPHYIrXuzn5+56C6GpUJPlW5JrL0uVhwO7NZZ89\nWtIJMAy0LqlH+6vZH3q6Pl1MibdnrDyc/1WTHl0CgYADaZM5B40nDZgeFeJ/sKrQ\nWXbUXnnZ9zGqlIatWwU4InTFynfWpzglYZUib16+qHrLLRGjPNhLjrp3q7TRZoHu\n4NfJmbpVn1EfLBZsAI+Qzyrs0/LCJ6cH9MVWx1aK2MIWESgg3ul9xjF8b34pqfL5\n6JfDSShb/ueJ4Yjx9pTLxA==\n-----END PRIVATE KEY-----\n";
const certPem = "-----BEGIN CERTIFICATE-----\nMIIDfDCCAmSgAwIBAgIEEjSrzTANBgkqhkiG9w0BAQsFADA2MRwwGgYDVQQDDBNh\ncHAuZGV2dGVzdC5pbnZhbGlkMRYwFAYDVQQKDA1EZXZUaXBzIFByb2JlMB4XDTI2\nMTIyNjA4MDM0NVoXDTM2MTIyMzA4MDM0NVowNjEcMBoGA1UEAwwTYXBwLmRldnRl\nc3QuaW52YWxpZDEWMBQGA1UECgwNRGV2VGlwcyBQcm9iZTCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKpH2vBRj1PfnEa0zmCAnPMCNvsK6/FirvRO88Ij\nb95zARpKNddx8+p3tUBSIf9MgibvcaWKhOMUV6YLD9WeXs6/d2TjPXtN5e2VYFAd\nKjFEN/d5bA9kgBdUdmTFp5e6lt2i2F51fpP8YCg8Ejzne/OQX2ubY47+PaF2oG2u\nfJTkRmy/nCoZiCOUIc80hhO0yn87Oe4PaoUrokU4B1575kS0zuJu6pza0wJqa+ST\nsh5JkL4w4OQellUHU1dx3OXnFtyAl7pgaErmj0HSQ1c3hpLzFYFurSgQvn3ZQt3K\nY/QX6Hbsx1E5ktLfIyd0ZDK80sqkyEJt70XjWu+1VhVEMC8CAwEAAaOBkTCBjjAd\nBgNVHQ4EFgQUkXZ6HLN0CQLUKvmhBd7hnTAxFkowHwYDVR0jBBgwFoAUkXZ6HLN0\nCQLUKvmhBd7hnTAxFkowDwYDVR0TAQH/BAUwAwEB/zA7BgNVHREENDAyghNhcHAu\nZGV2dGVzdC5pbnZhbGlkghUqLnN1Yi5kZXZ0ZXN0LmludmFsaWSHBH8AAAEwDQYJ\nKoZIhvcNAQELBQADggEBAD5g/vyEqE9x69ITbneL0WCNpmFdKaZaOzl83FYKgs35\nWduAX8gjjO4eOwL/UpySImzzvRrR8HO56GM4MafZAOJqIo8T0gl3XSsVLuXDCqc5\noE4DMNXb11oTQD3M9lROIc27XM5DUaXXSdfmUOQf/Wnz58T+i20ljhRLUHgJBOnx\nNG05nNr3rv0NX0c2dlzToUM26UnRG7irg3eqZIHVrYciAj6V1+6l1m1bVu2UZWQV\nNr0h4Ke8n7omXGcIs6Lpz8r/bWPgI2ogch0pnDuYS95Ne7zQkYxcX+b+PA5ZuaYi\nS+lPSyrrLUfnjTj5LBQL32ahZaLV8/GRlz+QWFlX2RM=\n-----END CERTIFICATE-----\n";

const x509 = new X509Certificate(certPem);
const sanText = x509.subjectAltName || '';
const dnsMatch = sanText.match(/DNS:([^\s,]+)/);
const rawDns = dnsMatch ? dnsMatch[1] : '';
const sniName = rawDns.startsWith('*.') ? 'www.' + rawDns.slice(2) : (rawDns || 'localhost');

const clients = new Set();
const srvSocks = new Set();
const rawSocks = new Set();
const allServers = [];
const srvFatalErrors = [];

async function withDeadline(promise, ms = 2500) {
  let t;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => {
        t = setTimeout(() => rej(new Error('DEADLINE_EXCEEDED')), ms);
      }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

async function closeServerBounded(server, ms = 800) {
  if (!server.listening) return true;
  let t;
  let closed = false;
  try {
    await Promise.race([
      new Promise((resolve) => {
        server.close(() => {
          closed = true;
          resolve();
        });
      }),
      new Promise((resolve) => {
        t = setTimeout(resolve, ms);
      }),
    ]);
    return closed && !server.listening;
  } finally {
    clearTimeout(t);
  }
}

async function startEchoServer(extraOpts = {}) {
  const serverNames = [];
  const tlsErrors = [];
  const server = tls.createServer({ key: keyPem, cert: certPem, ...extraOpts }, (s) => {
    srvSocks.add(s);
    serverNames.push(s.servername);
    s.on('data', (ch) => {
      s.write('ECHO:' + ch.toString('utf8'));
    });
    s.on('error', () => {});
    s.on('close', () => {
      srvSocks.delete(s);
    });
  });
  server.on('connection', (raw) => {
    rawSocks.add(raw);
    raw.on('close', () => {
      rawSocks.delete(raw);
    });
  });
  server.on('error', (e) => {
    srvFatalErrors.push(e);
  });
  server.on('tlsClientError', (e) => {
    tlsErrors.push(e);
  });
  allServers.push(server);
  await withDeadline(new Promise((res, rej) => {
    const onListenErr = (e) => rej(e);
    server.once('error', onListenErr);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onListenErr);
      res();
    });
  }));
  return { server, serverNames, tlsErrors };
}

function connectOnce(port, opts, payload = 'ping') {
  return withDeadline(new Promise((resolve) => {
    const c = tls.connect({ host: '127.0.0.1', port, ...opts });
    clients.add(c);
    let settled = false;
    let buf = '';
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      clients.delete(c);
      c.destroy();
      resolve(obj);
    };
    c.on('secureConnect', () => {
      c.write(payload);
    });
    c.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf === 'ECHO:' + payload) {
        const pc = c.getPeerCertificate();
        const pcr = c.getPeerCertificate(true);
        finish({
          kind: 'ok',
          echoOk: true,
          authorized: c.authorized === true,
          authorizedFalse: c.authorized === false,
          authErr: c.authorizationError,
          encrypted: c.encrypted === true,
          proto: c.getProtocol(),
          cipher: c.getCipher(),
          cn: pc && pc.subject ? pc.subject.CN : '',
          hasRaw: Buffer.isBuffer(pcr && pcr.raw),
        });
      }
    });
    c.on('error', (e) => {
      finish({
        kind: 'err',
        code: e.code,
        msg: typeof e.message === 'string' ? e.message : '',
        authorizedFalse: c.authorized === false,
        encrypted: c.encrypted === true,
      });
    });
    c.on('close', () => {
      finish({ kind: 'close', code: null, authorizedFalse: c.authorized === false, encrypted: c.encrypted === true });
    });
  }));
}

async function closeAll() {
  for (const c of clients) c.destroy();
  for (const s of srvSocks) s.destroy();
  for (const s of rawSocks) s.destroy();
  clients.clear();
  srvSocks.clear();
  rawSocks.clear();
  await Promise.all(allServers.map((srv) => closeServerBounded(srv, 800)));
}

async function main() {
  const out = {};
  try {
    const s1 = await startEchoServer();

    const w1 = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: 'www.sub.devtest.invalid', rejectUnauthorized: true,
    }, 'wild-one');
    out.wild_one_ok = w1.kind === 'ok' && w1.authorized === true && w1.encrypted === true
      && s1.serverNames[s1.serverNames.length - 1] === 'www.sub.devtest.invalid';

    const w2 = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: 'a.b.sub.devtest.invalid', rejectUnauthorized: true,
    }, 'wild-deep');
    out.wild_deep_fail = w2.kind === 'err' && w2.code === 'ERR_TLS_CERT_ALTNAME_INVALID' && w2.authorizedFalse === true;

    const wrong = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: 'wrong-host.invalid', rejectUnauthorized: true,
    }, 'wrong-host');
    out.wrong_host_fail = wrong.kind === 'err' && wrong.code === 'ERR_TLS_CERT_ALTNAME_INVALID' && wrong.authorizedFalse === true;

    let seenHost = '';
    let seenCN = '';
    const customPass = await connectOnce(s1.server.address().port, {
      ca: certPem,
      servername: 'ignored.example',
      rejectUnauthorized: true,
      checkServerIdentity: (host, cert) => {
        seenHost = host;
        seenCN = cert && cert.subject ? cert.subject.CN : '';
        return undefined;
      },
    }, 'custom-pass');
    out.custom_check_pass_ok = customPass.kind === 'ok' && customPass.authorized === true
      && typeof seenHost === 'string' && seenCN === 'app.devtest.invalid';

    const customBlock = await connectOnce(s1.server.address().port, {
      ca: certPem,
      servername: 'ignored.example',
      rejectUnauthorized: true,
      checkServerIdentity: () => new Error('blocked by custom check 0912'),
    }, 'custom-block');
    out.custom_check_block_ok = customBlock.kind === 'err' && customBlock.authorizedFalse === true
      && customBlock.msg.includes('blocked by custom check 0912');

    const tls12c = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: sniName, rejectUnauthorized: true,
      minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
    }, 'client-tls12');
    out.client_pin_tls12_ok = tls12c.kind === 'ok' && tls12c.proto === 'TLSv1.2'
      && tls12c.authorized === true && typeof tls12c.cipher.name === 'string' && tls12c.cipher.name.length > 0;

    const s2 = await startEchoServer({ minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' });
    const tls12s = await connectOnce(s2.server.address().port, {
      ca: certPem, servername: sniName, rejectUnauthorized: true,
    }, 'server-tls12');
    out.server_cap_tls12_ok = tls12s.kind === 'ok' && tls12s.proto === 'TLSv1.2'
      && s2.server.address().port !== s1.server.address().port
      && s2.server.address().address === '127.0.0.1';

    const sDiag = await startEchoServer();
    const beforeErrs = sDiag.tlsErrors.length;
    await connectOnce(sDiag.server.address().port, {
      ca: certPem, servername: 'wrong-host.invalid', rejectUnauthorized: true,
    });
    await connectOnce(sDiag.server.address().port, {
      servername: sniName, rejectUnauthorized: true,
    });
    for (let i = 0; i < 60 && sDiag.tlsErrors.length < beforeErrs + 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    out.server_tls_client_error_ok = sDiag.tlsErrors.length >= beforeErrs + 2
      && sDiag.tlsErrors.every((e) => e instanceof Error);

    const sniTrusted = await connectOnce(s1.server.address().port, {
      ca: certPem, servername: sniName, rejectUnauthorized: true,
    }, 'sni-t');
    const sniOpen = await connectOnce(s1.server.address().port, {
      servername: sniName, rejectUnauthorized: false,
    }, 'sni-o');
    const n = s1.serverNames.length;
    out.sni_independent_of_trust_ok = sniTrusted.authorized === true && sniOpen.authorizedFalse === true
      && sniTrusted.encrypted === true && sniOpen.encrypted === true
      && s1.serverNames[n - 2] === sniName && s1.serverNames[n - 1] === sniName;
  } finally {
    await closeAll();
  }
  out.cleanup_ok = allServers.every((srv) => !srv.listening) && allServers.length === 3
    && clients.size === 0 && srvSocks.size === 0 && rawSocks.size === 0 && srvFatalErrors.length === 0;

  const results = [
    ['wildcard_single_label_authorized_ok', out.wild_one_ok],
    ['wildcard_multi_label_rejected_ok', out.wild_deep_fail],
    ['wrong_host_despite_ca_rejected_ok', out.wrong_host_fail],
    ['custom_check_identity_allow_ok', out.custom_check_pass_ok],
    ['custom_check_identity_block_msg_ok', out.custom_check_block_ok],
    ['client_min_max_tls12_exact_proto_ok', out.client_pin_tls12_ok],
    ['server_min_max_tls12_cap_ok', out.server_cap_tls12_ok],
    ['server_tls_client_error_emitted_ok', out.server_tls_client_error_ok],
    ['sni_sent_independent_of_cert_trust_ok', out.sni_independent_of_trust_ok],
    ['all_three_servers_closed_cleanly_ok', out.cleanup_ok],
  ];
  if (results.length !== 10 || !results.every(([, v]) => v === true)) {
    console.error('FAILED', results.filter(([, v]) => v !== true).map(([k]) => k).join(','));
    process.exitCode = 1;
    return;
  }
  for (const [k] of results) console.log(k + '=true');
}

main().catch((e) => {
  console.error('FATAL', e && e.message ? e.message : String(e));
  process.exit(1);
});
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wildcard_single_label_authorized_ok=true
wildcard_multi_label_rejected_ok=true
wrong_host_despite_ca_rejected_ok=true
custom_check_identity_allow_ok=true
custom_check_identity_block_msg_ok=true
client_min_max_tls12_exact_proto_ok=true
server_min_max_tls12_cap_ok=true
server_tls_client_error_emitted_ok=true
sni_sent_independent_of_cert_trust_ok=true
all_three_servers_closed_cleanly_ok=true
```

前三项把「证书链信任」与「主机名身份匹配」两层检查拆开验证。`wildcard_single_label_authorized_ok=true` 用证书 SAN 里的通配符名称 `*.sub.devtest.invalid` 匹配一级子域 `www.sub.devtest.invalid`，客户端传入 `ca` 后握手成功、`authorized` 为真、回显正常，且服务端回调看到的 `sock.servername` 正是该一级子域名字符串。`wildcard_multi_label_rejected_ok=true` 把 `servername` 换成两级前缀的 `a.b.sub.devtest.invalid`：尽管前缀更靠左的部分包含在通配符字样附近，通配符 `*` 只匹配单个标签而不跨点号，因此客户端收到错误码精确为 `ERR_TLS_CERT_ALTNAME_INVALID` 的握手失败，授权标志为假。`wrong_host_despite_ca_rejected_ok=true` 故意传入完全不相干的 `wrong-host.invalid` 但保留正确 `ca`：同样以 `ERR_TLS_CERT_ALTNAME_INVALID` 失败且未授权。结合基础篇的 `DEPTH_ZERO_SELF_SIGNED_CERT`，两种错误码可以清楚区分「证书是谁签发的（信任链）」与「证书是不是发给这个域名的（身份名）」两类问题。

第四、第五项测试 `checkServerIdentity` 钩子的双向效果。`custom_check_identity_allow_ok=true` 在客户端传入匹配的 `ca` 和故意不在 SAN 里的 `servername`（`ignored.example`），同时提供自定义回调函数记录收到的两个参数并返回 `undefined`：结果握手成功，客户端 `authorized` 变为 `true`，回调第一个参数确为字符串，第二个参数证书对象的 `subject.CN` 精确等于证书原通用名 `app.devtest.invalid`。这说明一旦提供该回调，默认的 SAN 名称比对就被你的函数取代了，回调返回 `undefined` 就是在告诉框架「我认可这个身份」。`custom_check_identity_block_msg_ok=true` 让回调返回一个 `new Error(...)` 对象，其中携带自定义消息 `blocked by custom check 0912`：握手被拦截，客户端进入 error 分支且未授权，error 事件里的 `e.message` 原样包含这段自定义文本。工程上可以用这个机制实现证书公钥指纹固定等增强校验，但绝不能图省事写无条件返回 `undefined` 的钩子，否则效果等同于关掉了主机名验证。

第六、第七项验证 TLS 协议版本上下限在客户端与服务端各自的作用。`client_min_max_tls12_exact_proto_ok=true` 在客户端 `minVersion` 与 `maxVersion` 都设为 TLS 1.2（默认值字符串常量）去连默认版本区间的服务端时，`getProtocol()` 返回值精确等于 `TLSv1.2`，同时身份已授权、协商出的密码套件名称是非空字符串。`server_min_max_tls12_cap_ok=true` 在同一进程里又启动了第二个同样只监听 `127.0.0.1` 端口 `0` 但服务端配置限制到 TLS 1.2 的服务器（它的临时端口与第一台正在监听的端口不相等），这次客户端保持默认版本能力（本身支持更高版本）去连它，协商结果依然被服务端上限压回精确的 `TLSv1.2` 并验证通过。这就是为什么在未固定版本时断言 `getProtocol()` 以 `TLS` 开头最稳妥，而在明确固定了 `minVersion` 与 `maxVersion` 的场景下可以安全断言精确版本字符串。

最后三项验证握手失败的可观测性、SNI 与信任的关系以及多服务器清理。`server_tls_client_error_emitted_ok=true` 单独启动了第三台干净服务器，先记录已有 `tlsClientError` 数量，再依次制造两次失败握手（一次域名不匹配、一次不受信自签严格拒绝），并用每次 10 毫秒、最多 60 次的短轮询等待服务端事件到达（不空等固定长延时）：最终服务端 `tlsClientError` 事件计数相比初值至少增加 2，且收集到的每一项都是 `Error` 实例（本机探针中其 `code` 为连接重置类字符串码）。这说明除了客户端本地 error 之外，服务端也能通过该事件观测握手失败并接入监控指标。`sni_sent_independent_of_cert_trust_ok=true` 先后发起一个受信严格客户端和一个 `rejectUnauthorized` 为假的客户端，两者都显式传入同一个 `sniName`：两次连接客户端的 `encrypted` 都为真，但前者 `authorized` 为真后者为假，而服务端 `serverNames` 列表最后两项都精确等于 `sniName`。原因在于 SNI 扩展在 TLS ClientHello 里、远在服务端证书被客户端校验之前就已经发出，所以即使客户端最终决定不信任证书，服务端仍然已经收到了它请求的 SNI 名称。最后的 `all_three_servers_closed_cleanly_ok=true` 在统一 `finally` 清理后断言三台服务器（数组长度精确为 3）全部停止监听、所有客户端与服务端及原始 TCP socket 跟踪集合大小都为 0、服务端持久 error 监听未捕获到致命错误。

## 注意事项与适用边界

- 内嵌测试 PEM 与私钥只用于本机回环自签实验，不能把这套测试私钥用于任何真实对外服务；生产环境应使用受控 CA 签发的证书，并严格限制私钥文件的读取权限。
- 关闭 `rejectUnauthorized` 后数据包依然经过 TLS 加密，但任意第三方都能拿自签证书冒充服务端完成握手；它只适合本地隔离测试，生产代码应始终检查 `authorized` 为真。
- 自定义 `checkServerIdentity` 会替代 Node 默认的 SAN 与主机名校验；只有在内部实现了同等严格身份核对（如证书公钥固定）时才使用，返回空值即代表完全放行。
- 以 IP 字面量作为连接主机时客户端不发送域名 SNI，身份核对依赖证书里的 IP SAN；如果服务端需要按 SNI 分发证书，客户端应使用域名连接或显式配置匹配的域名 servername。

