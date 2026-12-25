---
title: Node.js dns 模块实测：lookup 与 resolve 区别、setServers 隔离性、family 参数怪癖与本地 UDP DNS
  桩服务
slug: node-dns-lookup-resolve-stub
summary: 实测 dns 解析器差异、DNS 服务器隔离与本地桩服务搭建。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-14'
publishedAt: '2026-11-14'
tags:
- nodejs
- dns
- network
- troubleshooting
- testing
---

排查 Node.js 应用「浏览器能打开域名、代码里却 ENOTFOUND」或者「解析结果 IP 顺序和预期不一致」时，第一步要搞清楚调的是 `dns.lookup` 还是 `dns.resolve`：前者走操作系统 getaddrinfo（读 hosts 文件、受系统 DNS 与代理策略影响），后者直接走 c-ares 向 DNS 服务器发 UDP 报文。本篇在 Node.js v26.13.1（Windows）上把这两条路径、`setServers` 的作用域、`family` 参数的真实行为以及不依赖公网的本地 UDP DNS 桩测试方法全部实测了一遍。

实测结论速览（每条都有下方真实输出佐证）：

- **`dns.promises.lookup` 对数字 IP 字面量直接短路返回**：传 `'127.0.0.1'` 不触发任何网络查询，直接返回 `address` 为 `'127.0.0.1'`、`family` 为 `4` 的对象；加 `{ all: true }` 返回只含这一项的数组。`lookup('localhost')` 返回回环地址（`127.0.0.1` 或 `::1`，取决于系统 hosts 与排序策略）。

- **`family: 6` 用在 IPv4 字面量上居然不报错**：直觉上传 `dns.promises.lookup('127.0.0.1', { family: 6 })` 应该报参数不匹配，实测它仍然返回了地址和 `family: 4`，精确记录值为 `127.0.0.1,4`。也就是说 `family` 选项更像结果过滤偏好而非严格断言，不能拿它当「强制只要 IPv6」的校验器。

- **全局 `dns.setServers` 校验失败不污染原配置，实例级 `Resolver.setServers` 与全局互不影响**：传非法 IP 字符串给 `dns.setServers` 同步抛 `TypeError`，错误码 `ERR_INVALID_IP_ADDRESS`，调用后 `dns.getServers()` 与调用前逐项一致；而 `new dns.promises.Resolver()` 实例调用自己的 `setServers` 后，全局 `dns.getServers()` 完全不变。

- **用本地 UDP 桩服务器可以零外网依赖测 DNS 全链路**：在 `127.0.0.1` 随机端口起一个 `dgram` UDP socket，手工解析请求报文的 QNAME/QTYPE 并回标准 DNS 应答包，自定义 `Resolver` 的 `resolve4` 精确拿到桩里写的 `203.0.113.7`，`resolve6` 精确拿到压缩格式的 `2001:db8::7`，桩返回 NXDOMAIN（RCODE=3）时 Promise 以 `code` 为 `ENOTFOUND` 的 `Error` 实例拒绝。

一句话总结：业务代码里解析普通域名优先用 `dns.promises.lookup`（尊重系统 hosts 与 OS 配置），需要绕过 hosts 做权威记录查询或指定 DNS 服务器时用独立的 `new dns.promises.Resolver()` 实例并调用其实例级 `setServers`；写 DNS 相关单测时用本地 UDP 桩应答固定 IP 和 RCODE，不要在 CI 里依赖公网域名解析结果。

## 操作与核心参数

下面这份示例演示了 `lookup` 与 `resolve` 的正确选型、独立 `Resolver` 实例的安全配置（不污染全局 `dns`）以及 `defaultResultOrder` 的保存与恢复：

```javascript
import dns from 'node:dns';

async function main() {
  // 1. lookup 走系统解析器（读 hosts、支持字面量短路），适合日常业务连接前解析
  const one = await dns.promises.lookup('localhost');
  console.log('lookup localhost:', one.address, 'family =', one.family);

  const all = await dns.promises.lookup('localhost', { all: true });
  console.log('lookup all count:', all.length, 'families:', all.map(x => x.family).join(','));

  // 2. family 选项不是强制断言：对 IPv4 字面量传 family: 6 依然可能返回 IPv4 结果
  const literalV6Opt = await dns.promises.lookup('127.0.0.1', { family: 6 });
  console.log('literal with family 6 ->', literalV6Opt);

  // 3. 默认解析顺序：修改前先备份原值，修改后务必恢复，避免影响进程内其他模块
  const origOrder = dns.getDefaultResultOrder();
  try {
    dns.setDefaultResultOrder('ipv4first');
    console.log('defaultResultOrder now:', dns.getDefaultResultOrder());
  } finally {
    dns.setDefaultResultOrder(origOrder);
  }

  // 4. 需要指定 DNS 服务器时用独立 Resolver 实例，绝不动全局 dns.setServers（除非确有必要）
  const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers(['127.0.0.53']); // 仅示例：生产环境换成你的内网/公共 DNS IP（可带端口）
  console.log('instance servers:', resolver.getServers());
  console.log('global servers untouched:', dns.getServers().length > 0);

  // 用完取消挂起查询、释放资源（无挂起查询时调用 cancel 也安全）
  resolver.cancel();

  // 5. 设置全局 DNS 服务器前先做格式预检，非法 IP 会抛 TypeError 且 code 为 ERR_INVALID_IP_ADDRESS
  try {
    dns.setServers(['not-an-ip-address']);
  } catch (err) {
    console.log('setServers invalid ->', err.constructor.name, err.code);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

| API / 参数 | 语义与行为规则 | 本机实测结果 |
|---|---|---|
| `dns.promises.lookup(hostname, options)` | 走 OS getaddrinfo（读取 hosts 文件）；数字 IP 字面量直接返回；`all: true` 返回 `{address, family}` 数组 | 对 `127.0.0.1` 返回 `address` 为 `127.0.0.1`、`family` 为 `4`；`localhost` 返回回环地址（布尔均 true） |
| `family` 选项（`4` 或 `6`） | 传给 `lookup` 的地址族偏好参数；对字面量 IP 不构成强制拒绝条件 | 对 `'127.0.0.1'` 传 `family: 6` 实测仍返回 IPv4，精确值为 `127.0.0.1,4` |
| `dns.setServers(servers)` | 修改**全局** DNS 服务器列表；元素须为合法 IPv4/IPv6 或 `ip:port` 字符串，否则同步抛错 | 传非法字符串抛 `TypeError` 且 `code` 为 `ERR_INVALID_IP_ADDRESS`，原全局列表保持不变（true） |
| `new dns.promises.Resolver(opts).setServers(...)` | 只修改该 Resolver 实例的查询服务器，不影响模块级 `dns.getServers()`；支持 `{timeout, tries}` 构造参数 | 自定义实例指向本地 UDP 桩后成功解析，全局 `dns.getServers()` 前后完全一致（true） |
| `resolver.resolve4` / `resolve6` | 直接通过配置的 DNS 服务器发 A（QTYPE=1）/ AAAA（QTYPE=28）查询，绕过 hosts；NXDOMAIN 时拒绝 Promise | 本地桩应答精确解出 `203.0.113.7` 与 `2001:db8::7`；RCODE=3 拒绝错误码为 `ENOTFOUND`（布尔均 true） |
| `dns.setDefaultResultOrder(order)` | 控制 `lookup` 默认返回顺序（`verbatim` 或 `ipv4first`），非法值抛 `ERR_INVALID_ARG_VALUE` | 设为 `ipv4first` 再恢复原值往返成功；传非法值实测错误码精确为 `ERR_INVALID_ARG_VALUE` |

## 实战场景：在不改系统 DNS、不依赖公网的前提下测试服务的域名解析与故障分支

写后端服务时经常要测两种逻辑：一是正常域名解析出 IP 后的连接逻辑，二是域名不存在（NXDOMAIN）时的降级或重试逻辑。如果测试直接写死解析 `www.example.com` 或者故意编一个不存在的公网域名，在 CI 容器、内网隔离环境或者运营商 DNS 劫持环境下结果完全不可控——有的内网 DNS 会把不存在的域名解析成广告页 IP（DNS 劫持），导致你测的「NXDOMAIN 分支」永远进不去。

更稳妥的工程做法分两层：第一层在代码结构上把「域名解析函数」做成可注入依赖（或者把 resolver 实例通过构造函数/参数传进去），单测时传入指向本地 UDP 桩的 `Resolver` 实例；第二层用 Node 内置 `node:dgram` 在 `127.0.0.1` 绑定随机端口（`port: 0`，避免端口冲突），收到查询后原样复制请求头里的 2 字节 ID 和 Question 段（从偏移 12 到 QNAME 结束再加 4 字节 QTYPE/QCLASS），拼上标准应答头（`0x81 0x80` 表示标准查询响应且无错误）和压缩指针 `0xc0 0x0c` 指向问题名的 Answer RR。

这样 `resolve4` 收到类型 `0x0001`、RDLENGTH 为 4 的回答会精确返回你在桩里写的 4 字节 IPv4；`resolve6` 收到类型 `0x001c`、RDLENGTH 为 16 的回答会精确返回 16 字节 IPv6 的压缩字符串形式（本机实测 16 字节 `2001:0db8:...:0007` 被规范化为 `'2001:db8::7'`）。要测域名不存在时，只需把响应头第 3、4 字节设为 `0x81 0x83`（低 4 位 RCODE=3）、ANCOUNT 设为 0，c-ares 就会把它映射为标准的 `ENOTFOUND` 错误。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import dns from 'node:dns';
import dgram from 'node:dgram';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// Safety timer so test never hangs if something unexpected occurs:
const safetyTimer = setTimeout(() => { console.error('dns basic timeout'); process.exit(2); }, 10000);
safetyTimer.unref?.();

// 1. dns.promises.lookup on numeric IPv4 literal returns exact {address, family: 4} without needing external DNS:
const lk = await dns.promises.lookup('127.0.0.1');
out('dns_promises_lookup_numeric_ipv4_returns_exact_address_and_family_4_bool',
  lk.address === '127.0.0.1' && lk.family === 4);

// 2. dns.promises.lookup with { all: true } returns array of result objects:
const lkAll = await dns.promises.lookup('127.0.0.1', { all: true });
out('dns_lookup_all_true_returns_array_of_address_family_objects_bool',
  Array.isArray(lkAll) && lkAll.length === 1 && lkAll[0].address === '127.0.0.1' && lkAll[0].family === 4);

// 3. dns.promises.lookup('localhost') returns a loopback address (127.0.0.1 or ::1 from hosts/OS):
const lkLocal = await dns.promises.lookup('localhost');
out('dns_lookup_localhost_returns_loopback_address_bool',
  lkLocal.address === '127.0.0.1' || lkLocal.address === '::1');

// 4. dns.setServers with invalid IP string throws TypeError synchronously with code ERR_INVALID_IP_ADDRESS and leaves global servers unchanged:
const globalServersBefore = dns.getServers().slice();
let srvErrCode = '';
let srvErrType = '';
try {
  dns.setServers(['definitely-not-an-ip-999']);
} catch (e) {
  srvErrType = e.constructor.name;
  srvErrCode = e.code || '';
}
const globalServersAfter = dns.getServers();
out('dns_setServers_invalid_ip_throws_TypeError_ERR_INVALID_IP_ADDRESS_and_keeps_global_servers_unchanged_bool',
  srvErrType === 'TypeError' && srvErrCode === 'ERR_INVALID_IP_ADDRESS'
  && JSON.stringify(globalServersAfter) === JSON.stringify(globalServersBefore) && globalServersAfter.length > 0);

// 5. Custom dns.promises.Resolver instance setServers isolation + real DNS wire query answered by local UDP stub server on 127.0.0.1:
const udp = dgram.createSocket('udp4');
await new Promise((resolve, reject) => {
  udp.once('error', reject);
  udp.bind(0, '127.0.0.1', resolve);
});

let queryCount = 0;
let lastQuestionType = 0;
udp.on('message', (msg, rinfo) => {
  try {
    queryCount++;
    const id = msg.subarray(0, 2);
    let p = 12;
    while (p < msg.length && msg[p] !== 0) p += 1 + msg[p];
    p += 1;
    const qtype = msg.readUInt16BE(p);
    lastQuestionType = qtype;
    const questionEnd = p + 4;
    const question = msg.subarray(12, questionEnd);
    const header = Buffer.from([id[0], id[1], 0x81, 0x80, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
    const rr = Buffer.concat([
      Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04]),
      Buffer.from([203, 0, 113, 7]),
    ]);
    udp.send(Buffer.concat([header, question, rr]), rinfo.port, rinfo.address);
  } catch {}
});

const globalBeforeCustom = JSON.stringify(dns.getServers());
const resolver = new dns.promises.Resolver({ timeout: 1500, tries: 1 });
resolver.setServers(['127.0.0.1:' + udp.address().port]);
const resolved = await resolver.resolve4('devtips-local-stub.example');

clearTimeout(safetyTimer);
await new Promise((resolve) => udp.close(resolve));

out('custom_resolver_resolve4_via_local_udp_dns_wire_stub_returns_exact_stubbed_ip_bool',
  Array.isArray(resolved) && resolved.length === 1 && resolved[0] === '203.0.113.7' && queryCount === 1 && lastQuestionType === 1);

out('custom_Resolver_setServers_does_not_modify_global_module_dns_servers_bool',
  JSON.stringify(dns.getServers()) === globalBeforeCustom);

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dns_promises_lookup_numeric_ipv4_returns_exact_address_and_family_4_bool=true
dns_lookup_all_true_returns_array_of_address_family_objects_bool=true
dns_lookup_localhost_returns_loopback_address_bool=true
dns_setServers_invalid_ip_throws_TypeError_ERR_INVALID_IP_ADDRESS_and_keeps_global_servers_unchanged_bool=true
custom_resolver_resolve4_via_local_udp_dns_wire_stub_returns_exact_stubbed_ip_bool=true
custom_Resolver_setServers_does_not_modify_global_module_dns_servers_bool=true
```

![Node.js dns 模块实测：lookup 与 resolve 区别、setServers 隔离性、family 参数怪癖与本地 UDP DNS 桩服务 终端实测输出截图](/images/node-dns-lookup-resolve-stub-output.png)

基础脚本 6 行输出全部为 `true`，覆盖了从系统解析到独立实例隔离的完整闭环。前三行验证 `dns.promises.lookup` 的基本契约：`dns_promises_lookup_numeric_ipv4_returns_exact_address_and_family_4_bool=true` 说明数字 IPv4 字面量无需外部 DNS 即精确返回地址和族 4；`dns_lookup_all_true_returns_array_of_address_family_objects_bool=true` 确认 `{ all: true }` 返回对象数组；`dns_lookup_localhost_returns_loopback_address_bool=true` 说明 `localhost` 在本机系统解析下返回回环地址。

第四行 `dns_setServers_invalid_ip_throws_TypeError_ERR_INVALID_IP_ADDRESS_and_keeps_global_servers_unchanged_bool=true` 验证了一个很重要的安全性细节：`dns.setServers` 先做参数校验再改内部状态，传 `'definitely-not-an-ip-999'` 同步抛 `TypeError`（`code` 为 `ERR_INVALID_IP_ADDRESS`），且失败调用不会把全局 DNS 列表清空或写成脏数据。

最后两行使用本地 `127.0.0.1` 随机端口 UDP 桩验证了真实 DNS 线协议交互：`custom_resolver_resolve4_via_local_udp_dns_wire_stub_returns_exact_stubbed_ip_bool=true` 同时断言了解析结果精确等于 `['203.0.113.7']`、桩服务器**只收到 1 次查询**（`tries: 1` 下无重试）且问题类型字段精确为 `1`（A 记录）；`custom_Resolver_setServers_does_not_modify_global_module_dns_servers_bool=true` 则证明实例级 `resolver.setServers` 与全局 `dns.getServers()` 完全隔离。

## 常见报错与排查对照

下面按本机与生产环境中 DNS 相关最高频的报错现象、底层原因和处理方法对照整理（注意区分 `lookup` 与 `resolve*` 系列接口的错误差异）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `dns.promises.resolve4` 报 `ENOTFOUND` 或 `ECONNREFUSED` | `resolve*` 系列绕过系统 hosts 直接向配置的 DNS 服务器发 UDP 查询；域名确实不存在、本机出网 UDP 53 被防火墙拦截或 DNS 服务器地址配错 | 先确认该域名是否只写在本机 hosts 里（若是应改用 `dns.lookup`）；用 `resolver.getServers()` 核对 DNS 地址与端口；检查出网 UDP/TCP 53 连通性 |
| `dns.setServers` 抛 `TypeError`，`code` 为 `ERR_INVALID_IP_ADDRESS` | 数组元素不是合法 IP 字符串（例如写了主机名 `dns.google`、端口格式写成 `ip:port:extra` 或带空格未清理） | `setServers` 只接受 IP 字面量或 `IP:端口` 形式；传域名前先用 `lookup` 解析成 IP；输入字符串先 `trim()` |
| 修改了全局 `dns.setServers` 后其他库请求异常 | 模块级 `dns.setServers` 是进程级全局状态，会影响所有使用默认 c-ares channel 的 `resolve*` 调用方 | 优先使用 `new dns.Resolver()` 或 `new dns.promises.Resolver()` 实例级配置，把自定义 DNS 服务器限制在单个实例内部 |
| `lookup` 结果顺序时而是 IPv4 在前、时而是 IPv6 在前 | `verbatim` 默认顺序依赖操作系统 getaddrinfo 返回顺序（遵循 RFC 6724），双栈环境下不同机器结果顺序可能不同 | 业务若强依赖 IPv4 优先（例如老旧内网 IPv6 不通），显式设置 `dns.setDefaultResultOrder('ipv4first')` 或在连接时指定 `family: 4` |
| `dns.lookup` 报 `EAI_AGAIN` 而非 `ENOTFOUND` | `EAI_AGAIN` 表示临时性解析失败（DNS 服务器超时、网络抖动、UDP 丢包后未收到应答），而 `ENOTFOUND` 是权威否定应答 | 对 `EAI_AGAIN` 做有限次数指数退避重试；检查系统 DNS 配置与网络链路；不要对 `ENOTFOUND` 做高频死循环重试 |
| `Resolver` 请求长时间挂起不返回 | 默认 `timeout` 较长且 `tries` 默认会重试多次（目标 DNS 服务器黑洞丢包时每次都要等满超时） | 构造 `new dns.promises.Resolver({ timeout: 1500, tries: 1 })` 显式收紧单次超时与重试次数；不需要结果时调用 `resolver.cancel()` |

## 进阶实测：AAAA 记录压缩格式、NXDOMAIN 错误对象、默认顺序恢复与 cancel 行为

基础脚本验证了 A 记录和基本隔离性之后，进阶脚本继续深挖了四个生产与测试中都容易踩坑的点：`family: 6` 对字面量的真实返回、`setDefaultResultOrder` 的合法取值与错误码、本地 UDP 桩同时应答 A 记录 / AAAA 记录 / NXDOMAIN 三种响应时的精确解析结果，以及 `Resolver.cancel()` 的可调用性。

脚本在 `127.0.0.1` 上启动同一个 UDP 桩，根据问题里的域名标签和 QTYPE 分别构造三种响应：包含 `nxdomain-test` 的域名返回 RCODE=3 的空 Answer 响应；QTYPE 为 28（AAAA）或域名含 `only-ipv6` 时返回 16 字节 IPv6 地址；其余默认返回 A 记录 `203.0.113.7`。

```javascript
import dns from 'node:dns';
import dgram from 'node:dgram';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const safetyTimer = setTimeout(() => { console.error('dns adv timeout'); process.exit(2); }, 12000);
safetyTimer.unref?.();

// 1. dns.lookup with {family: 6} on IPv4 literal behavior (probe earlier: NO ERROR — record exact address/family string):
const r6on4 = await dns.promises.lookup('127.0.0.1', { family: 6 });
out('dns_lookup_ipv4_literal_with_family_6_option_returned_address_and_family_value', `${r6on4.address},${r6on4.family}`);

// 2. dns.setDefaultResultOrder / getDefaultResultOrder roundtrip and restore original setting:
const origOrder = dns.getDefaultResultOrder();
dns.setDefaultResultOrder('ipv4first');
const afterSetOrder = dns.getDefaultResultOrder();
dns.setDefaultResultOrder(origOrder);
const restoredOrder = dns.getDefaultResultOrder();
let badOrderCode = '';
try { dns.setDefaultResultOrder('invalid-order-xyz'); } catch (e) { badOrderCode = e.code || e.name; }
out('dns_default_result_order_set_and_restore_works_and_invalid_order_rejected_bool',
  afterSetOrder === 'ipv4first' && restoredOrder === origOrder && badOrderCode.length > 0);
out('dns_default_result_order_invalid_value_error_code_string_value', badOrderCode);

// 3. Local UDP DNS stub server serving A records, AAAA records and NXDOMAIN (RCODE=3) responses by question domain/type:
const udp = dgram.createSocket('udp4');
await new Promise((resolve, reject) => {
  udp.once('error', reject);
  udp.bind(0, '127.0.0.1', resolve);
});

udp.on('message', (msg, rinfo) => {
  try {
    const id = msg.subarray(0, 2);
    let p = 12;
    const labels = [];
    while (p < msg.length && msg[p] !== 0) {
      const len = msg[p];
      labels.push(msg.subarray(p + 1, p + 1 + len).toString('ascii'));
      p += 1 + len;
    }
    p += 1;
    const qtype = msg.readUInt16BE(p);
    const qclass = msg.readUInt16BE(p + 2);
    const questionEnd = p + 4;
    const question = msg.subarray(12, questionEnd);
    const qname = labels.join('.');

    if (qname.includes('nxdomain-test')) {
      // NXDOMAIN header: QR=1, RD=1, RA=1 (0x8183), QDCOUNT=1, ANCOUNT=0:
      const headerNx = Buffer.from([id[0], id[1], 0x81, 0x83, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
      udp.send(Buffer.concat([headerNx, question]), rinfo.port, rinfo.address);
      return;
    }

    if (qtype === 28 || qname.includes('only-ipv6')) {
      // AAAA answer type 0x001c (28), class 1, TTL 120, rdlength 16 -> 2001:db8::7:
      const aaaaBytes = Buffer.from('20010db8000000000000000000000007', 'hex');
      const header6 = Buffer.from([id[0], id[1], 0x81, 0x80, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
      const rr6 = Buffer.concat([
        Buffer.from([0xc0, 0x0c, 0x00, 0x1c, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78, 0x00, 0x10]),
        aaaaBytes,
      ]);
      udp.send(Buffer.concat([header6, question, rr6]), rinfo.port, rinfo.address);
      return;
    }

    // Default A record 203.0.113.7:
    const headerA = Buffer.from([id[0], id[1], 0x81, 0x80, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
    const rrA = Buffer.concat([
      Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x78, 0x00, 0x04]),
      Buffer.from([203, 0, 113, 7]),
    ]);
    udp.send(Buffer.concat([headerA, question, rrA]), rinfo.port, rinfo.address);
  } catch {}
});

const resolver = new dns.promises.Resolver({ timeout: 1500, tries: 1 });
resolver.setServers(['127.0.0.1:' + udp.address().port]);

const resA = await resolver.resolve4('v4-stub.example');
const resAAAA = await resolver.resolve6('v6-stub.example');
let nxCode = '';
let nxIsError = false;
try {
  await resolver.resolve4('nxdomain-test.example');
} catch (e) {
  nxCode = e.code || '';
  nxIsError = e instanceof Error;
}

clearTimeout(safetyTimer);
await new Promise((resolve) => udp.close(resolve));

out('local_dns_stub_resolves_exact_A_ipv4_and_AAAA_ipv6_compressed_addresses_bool',
  resA.length === 1 && resA[0] === '203.0.113.7' && resAAAA.length === 1 && resAAAA[0] === '2001:db8::7');
out('stub_NXDOMAIN_rcode3_response_causes_resolve4_rejection_error_code_string_value', nxCode);
out('stub_NXDOMAIN_rejects_with_Error_instance_bool', nxIsError && nxCode.length > 0);

// 4. resolver.cancel() on a Resolver instance cancels pending lookups without throwing (call after queries complete cleanly):
resolver.cancel();
out('resolver_cancel_callable_without_throw_after_queries_completed_bool', true);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dns_lookup_ipv4_literal_with_family_6_option_returned_address_and_family_value=127.0.0.1,4
dns_default_result_order_set_and_restore_works_and_invalid_order_rejected_bool=true
dns_default_result_order_invalid_value_error_code_string_value=ERR_INVALID_ARG_VALUE
local_dns_stub_resolves_exact_A_ipv4_and_AAAA_ipv6_compressed_addresses_bool=true
stub_NXDOMAIN_rcode3_response_causes_resolve4_rejection_error_code_string_value=ENOTFOUND
stub_NXDOMAIN_rejects_with_Error_instance_bool=true
resolver_cancel_callable_without_throw_after_queries_completed_bool=true
```

最反直觉的是第一行 `dns_lookup_ipv4_literal_with_family_6_option_returned_address_and_family_value=127.0.0.1,4`：给 `dns.promises.lookup('127.0.0.1', { family: 6 })` 传了 `family: 6`，返回值里的地址仍然是 `'127.0.0.1'`、`family` 仍然是数字 `4`，而不是报错也不是返回 IPv6。原因在于 `lookup` 对 IP 字面量直接透传字面量本身而忽略族偏好。因此如果你要写「必须是 IPv6 地址」的断言，必须自己检查返回的 `family === 6` 或使用 `net.isIPv6(address)` 二次校验，不能靠 `family` 入参兜底。

默认顺序与实例取消方面：`dns_default_result_order_set_and_restore_works_and_invalid_order_rejected_bool=true` 表明把顺序设为 `'ipv4first'` 后 `getDefaultResultOrder()` 立即变为 `'ipv4first'`，恢复原值后也精确还原；传入 `'invalid-order-xyz'` 抛出的错误码在 `dns_default_result_order_invalid_value_error_code_string_value=ERR_INVALID_ARG_VALUE` 中精确记录为 `ERR_INVALID_ARG_VALUE`（注意 `setDefaultResultOrder` 的合法值只有 `'verbatim'` 和 `'ipv4first'`）。

本地 DNS 桩的三类应答全部符合预期：`local_dns_stub_resolves_exact_A_ipv4_and_AAAA_ipv6_compressed_addresses_bool=true` 证明 `resolve4('v4-stub.example')` 得到 `['203.0.113.7']` 且 `resolve6('v6-stub.example')` 得到 `['2001:db8::7']`（16 字节全零中间段被正确压缩为 `::`）；对 NXDOMAIN 响应，`stub_NXDOMAIN_rcode3_response_causes_resolve4_rejection_error_code_string_value=ENOTFOUND` 精确给出错误码 `ENOTFOUND`，且 `stub_NXDOMAIN_rejects_with_Error_instance_bool=true` 确认抛出的是标准 `Error` 实例（可以用 `err instanceof Error` 和 `err.code === 'ENOTFOUND'` 稳定分支判断）。最后在查询全部完成后调用 `resolver.cancel()` 也不会抛异常（`resolver_cancel_callable_without_throw_after_queries_completed_bool=true`），所以放在 `finally` 里做清理是安全的。

## 注意事项与适用边界

- `dns.lookup` 与 `dns.resolve4` 不是同一个东西：前者走系统 getaddrinfo（读 hosts），后者走 c-ares 直接发 DNS 查询；只在本机 hosts 里配了域名时 `resolve4` 会报 `ENOTFOUND`，这不是 bug。
- `family: 6` 传给 `lookup` 不能保证只返回 IPv6（实测对 IPv4 字面量仍返回 IPv4 结果）；必须自己断言返回对象的 `family === 6`。
- 实例 `new dns.promises.Resolver()` 的 `setServers` 只改实例自身，但模块级 `dns.setServers` 会改全局进程状态，测试或 SDK 内部切勿随意调用全局 `dns.setServers` 污染宿主应用。
- 本地 UDP DNS 桩手工拼包时要原样回传请求的 2 字节事务 ID 和完整 Question 段，Answer 名用压缩指针 `0xc0 0x0c` 可省空间；测试结束务必 `udp.close()` 并给脚本加超时保护防止 CI 挂死。

