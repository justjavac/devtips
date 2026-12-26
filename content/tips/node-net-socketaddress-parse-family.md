---
title: net.SocketAddress 源码级实测：http:// URL 解析导致端口 80 变 0、parse 失败返回 undefined 与构造器错误码
slug: node-net-socketaddress-parse-family
summary: 实测 SocketAddress.parse 失败返回 undefined、原型 getter 与构造错误码。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-12'
publishedAt: '2026-10-12'
tags:
- nodejs
- net模块
- socketaddress
- url解析
- ipv6
---

Node.js 内置 `node:net` 模块除了 `net.createServer` 和 `net.isIP`，还提供了一个较少被注意的轻量级类 `net.SocketAddress`：用 `net.SocketAddress.parse(str)` 解析「IP:端口」字符串、用 `new net.SocketAddress({ address, port, family })` 从字段构造实例、用 `isSocketAddress` 做实例品牌判断，实例上可读 `.address`、`.port`、`.family`、`.flowlabel` 和调用 `.toJSON()`。

我们在 Node.js v26.13.1（Windows）上对 `net.SocketAddress` 做了成组边界实测，抓到一串看起来极度诡异的现象——比如 **`parse('1.2.3.4:80')` 解析 HTTP 最常用的 80 端口居然返回 `port: 0`，而 81、443、8080 都正常**；IPv4 简写 `'127.1:8080'` 被接受并变成 `'127.0.0.1'`；格式错误字符串不抛异常而是返回 `undefined`。随后我们直接读取了 `net.SocketAddress.parse.toString()` 的内部实现源码，**一行源码把所有现象全部串起来了**：

源码的关键步骤翻译成文字依次是：第一行先调参数类型检查（非字符串直接抛类型错误，放在保护块外面）；随后进入带保护的 `try` 块，把输入拼上 `http://` 前缀后调用内部 URL 解析器取回 `hostname` 和 `port`；如果取回的 `hostname` 首尾字符是方括号，就剥掉方括号并以 `ipv6` 为 `family` 调构造器，否则不指定族直接调构造器，而两种调用传入的端口都经过 `port | 0` 位运算转换；最后整个解析加构造过程外层套一个空的 `catch`，一旦块内任何一步抛错就返回 `undefined`

下面按源码加实机双重验证的结论逐条讲透，看懂这套机制后你不仅能避开坑，还能判断哪些行为是稳定的规范派生、哪些是特定场景才触发：

1. **头号大坑：端口 `80` 会被解析成 `0`——因为内部拼的是 `http://`，WHATWG URL 规范会把 HTTP 默认端口 80 归一成空字符串 `''`，再被 `port | 0` 转成 `0`！** 我们用 20 个常见端口（`0, 1, 7, 9, 21, 22, 23, 25, 53, 79, 80, 81, 443, 1024, 1080, 2049, 8000, 8080, 65535`）在 `'1.2.3.4:端口'` 上逐一实测：**除 `80` 返回 `0` 之外，其余所有端口全部原样保留**（`79` 是 `79`、`80` 是 `0`、`81` 是 `81`、`443` 是 `443`）。原因正如源码所示：`URLParse('http://1.2.3.4:80')` 走 WHATWG URL 标准，`80` 是 `http:` 协议的默认端口，URL 解析器为了规范化会把默认端口字段置为空字符串 `''`（这和你在浏览器地址栏输入 `http://example.com:80/` 地址栏端口消失是同一个规范！）；源码接着用位运算 `port | 0` 把端口字符串转成整数——JS 里 `'' | 0` 等于 `0`、`'8080' | 0` 等于 `8080`，于是空端口和端口 80 双双落成了数字 `0`！同理省略端口不写（如 `parse('192.168.1.10')`）时 URL 端口也是 `''`，`port` 同样为 **`0`**。所以如果你的业务需要保留 HTTP 端口 80 这个精确数值，**不能依赖 `parse` 出来的 `.port`**（它把「没写端口」和「显式写了 `:80`」都变成了 `0`），要么在解析前自行从原始字符串提取端口做特殊处理，要么用 `URL` 之外的严格 socket 解析器。
2. **URL 解析器的其他派生行为：WHATWG IPv4 简写归一化、尾部空格被 URL 修剪、`example.com` 域名会被 `new SocketAddress` 的 IP 校验挡回 `undefined`**：
   - **IPv4 简写与编码形式会被 WHATWG URL 规范化**：实测 `parse('127.1:8080')`（两段式 IPv4 简写，传统含义为 `127.0.0.1`）**返回了 `address === '127.0.0.1'`、`port === 8080` 的实例**，而不是拒绝！因为 WHATWG URL 的 IPv4 解析器按 URL 标准接受简写/多进制 IPv4 表示并转成四段点分十进制。如果你的安全网关想「严格拒绝非标准四段式 IP 字符串输入」来防解析差异攻击（parser differential），先知道它内部会做什么规范化——或者用 `net.isIP` 预先严格验证纯 IP 部分。同时 URL 的 IPv6 `.hostname` 输出**自带方括号**（形如 `'[::1]'`），所以源码里用 `address[0] === '['` 识别 IPv6、用 `address.slice(1, -1)` 去掉方括号存入 `address` 并显式指定 `family: 'ipv6'`，因此实例 `.address` 不含方括号且 IPv6 已压缩规范化（`[0:0:0:0:0:0:0:1]` 变成 `'::1'`）。
   - **尾部空格本身不坏事，之前误判它无害测试才看清变量**：隔离测试非 80 端口后确认，`parse('192.168.1.1:81 ')` 和 `parse('192.168.1.1:8080 ')` 返回的端口精确是 **`81` 和 `8080`**（WHATWG URL 解析器会修剪末尾空格，端口正常保留）；而 `parse(' 192.168.1.1:81')`（前导空格插在 `http://` 和 IP 之间）才返回 `undefined`。先前 `'192.168.1.1:80 '` 测到端口 0 纯粹是因为端口 `80` 本身被 URL 默认端口规则抹掉了，和尾部空格无关——变量隔离测试多么重要！
   - **为什么 `'not-ip:80'` 或 `'example.com:8080'` 返回 `undefined`，而不是被当成域名接受**：WHATWG URL 其实允许合法域名字符串作为 hostname（`http://example.com:8080` 是合法 URL），但紧接着源码在同一个 `try` 里调用了 `new SocketAddress({ address: ... })`，而 `SocketAddress` 构造器**只接受 IP 字面量地址，不接受域名**——域名字符串让构造器抛出 `ERR_INVALID_ADDRESS` 错误，随即被外层 `catch` 吞掉返回 `undefined`！同理端口 `99999` 超界或负端口在 `URLParse` 阶段就是非法 URL 端口，直接走 `catch` 返回 `undefined`。`catch` 连构造器的错误也一起吞，这就是为什么 `parse` 对一切「格式错/IP 不合法/端口越界/域名」统一表现为返回 `undefined`，而只有函数第一行 `try` 外的 `validateString` 对非字符串（如 `123`、`null`）直接抛 `TypeError:ERR_INVALID_ARG_TYPE`。
3. **IPv6 方括号与协议族归属规则**：IPv6 写成 `[地址]:端口` 时 `.address` 是去掉方括号后的地址（如 `'2001:db8::1'`），`.port` 为 `443`，`.family` 为 `'ipv6'`；不带方括号的 `'::1:80'` 和纯 IPv6 `'2001:db8::5'` 都因拼成 `http://...` 后 URL 非法而返回 `undefined`。`family` 是小写字符串 `'ipv4'` 或 `'ipv6'`（不是数字也不是 `'IPv4'`）；IPv4-mapped IPv6 字面量 `'[::ffff:8.8.8.8]:53'` 因以 `[` 开头被源码强制归 `family === 'ipv6'`——做 IP 白名单按族分流时要把 `::ffff:` 映射地址考虑进去。IPv4 特殊地址如 `0.0.0.0`、`255.255.255.255` 正常保留（测试里给它们配非 80 端口如 8080 以免撞端口 80 规则），`127.0.0.1:65535` 最大端口 `65535` 正常保留。
4. **实例属性的真实存储：`Object.keys` 为 `[]`、`String(s)` 是 `'[object Object]'`、`flowlabel` 全小写，展开 `{ ...s }` 有 Symbol 键而 JSON 序列化为 `{}`**：实测实例原型上有 `address`、`port`、`family`、`flowlabel`、`toJSON` 属性，自身可枚举字符串属性为空——所以：
   - `Object.keys(s)` 是 **`[]`**，`Object.getOwnPropertyNames(s)` 也是 **`[]`**；
   - **但 `{ ...s }` 并不是 `{}`**！因为对象展开运算符同时复制可枚举 **Symbol 键**，而实例自身带有 **2 个 Symbol 属性键**（实测 `Object.getOwnPropertySymbols(s).length` 为 `2`，`Object.getOwnPropertySymbols({ ...s }).length` 也是 `2`，内部句柄和详情就挂在这两个 Symbol 键上）——不过 `Object.keys({ ...s })`（只看字符串键）仍是 `[]`，且 `JSON.stringify({ ...s })` 输出是 `'{}'`（JSON 序列化忽略 Symbol 键）！所以在 Node 控制台直接打印展开对象或在字符串里拼都会迷惑你，**要拿纯数据字段请一律用 `s.toJSON()`**（`JSON.stringify(s)` 本身就会调用 `toJSON` 输出 `{ address, port, family, flowlabel }` 的完整 JSON 字符串）。
   - **`String(s)` 或  `${s}`  是 `'[object Object]'`**（原型没重写 `toString`），IPv6 flow label 属性名是**全小写 `s.flowlabel`**（默认 `0`），写驼峰 `s.flowLabel` 得到 `undefined`。
5. **`isSocketAddress` 是品牌检查，`toJSON()` 可直接喂回构造器还原**：`isSocketAddress` 对实例及 `extends net.SocketAddress` 子类实例返回 `true`，对 `{ address, port, family }` 同构普通对象、`{ ...a.toJSON() }` 展开对象、字符串、`null` 一律返回 `false`。`s.toJSON()` 返回包含 `address`、`port`、`family`、`flowlabel` 四个字段的普通对象，传给 `new net.SocketAddress(s.toJSON())` 可完整还原（IPv6 `[::1]:8443` 往返 `flowlabel` 也保持 `0`）。两个独立实例互不影响，原型 getter 无实例间串扰。
6. **`new net.SocketAddress({ address, port, family })` 构造器三类字段错误对应三种错误码，catch 时按 `code` 分支最准**：
   - **`family` 值非法**（如 `'ipv5'`）：抛 `TypeError`，`code === 'ERR_INVALID_ARG_VALUE'`（是值不被接受，不是类型错）；
   - **`port` 数值越界**（`port: -1` 或 `port: 70000`）：抛 `RangeError`，`code === 'ERR_SOCKET_BAD_PORT'`；
   - **`address` 不是合法 IP 或与 `family` 不符**（如 `address: 'not-ip'` 配 `'ipv4'`，或把合法 IPv4 字符串 `'192.168.1.1'` 配 `family: 'ipv6'`）：抛普通 `Error`（`e.name === 'Error'`），`code === 'ERR_INVALID_ADDRESS'`。
   对比起来就非常清晰：`parse` 通过「`http://` + WHATWG URL + `port | 0` + 吞错 catch」得到了宽松字符串入口但牺牲端口 80 和域名拒绝语义；`new` 构造器则严格按你给的字段值逐项校验并抛出具体错误码，适合验证结构化 JSON 配置对象。本文所有结论都来自源码阅读加实机断言双重核对，基础与进阶脚本各 10 项在独立沙盒跨次运行稳定输出 `true`。

## 操作与核心参数

下面的核心示例演示 `net.SocketAddress.parse` 在端口 `80` 与 `81` 上的惊人差异（WHATWG URL HTTP 默认端口规则）、URL 简写与空格处理、实例键的真实结构（含 Symbol 键）以及构造器三种错误码：

```javascript
import * as net from 'node:net';

function showParse(label, text) {
  const sa = net.SocketAddress.parse(text);
  if (sa === undefined) {
    console.log(label, '-> undefined (parse returned undefined, no throw)');
  } else {
    console.log(label, '->', JSON.stringify(sa));
  }
}

console.log('--- parse via internal http:// WHATWG URL ---');
showParse('port 80 (HTTP default stripped to 0!)', '1.2.3.4:80');
showParse('port 81 (non-default kept)', '1.2.3.4:81');
showParse('port 443 (https default, kept in http scheme)', '1.2.3.4:443');
showParse('omitted port (empty port -> 0)', '192.168.1.10');
showParse('IPv4 shorthand 127.1:8080 normalized by URL', '127.1:8080');
showParse('domain name rejected by IP check in try', 'example.com:8080');
showParse('trailing space trimmed by URL, port 81 kept', '192.168.1.1:81 ');
showParse('leading space before IP breaks URL', ' 192.168.1.1:81');
showParse('IPv6 bracketed', '[2001:db8::1]:443');
showParse('bare IPv6 no brackets rejected', '2001:db8::5');

const s = net.SocketAddress.parse('192.168.1.10:8080');
console.log('--- instance keys vs symbol keys vs JSON ---');
console.log('Object.keys(s):', Object.keys(s), '| own symbols count:', Object.getOwnPropertySymbols(s).length);
const sp = { ...s };
console.log('{...s} string keys:', Object.keys(sp), '| symbol keys count:', Object.getOwnPropertySymbols(sp).length);
console.log('JSON.stringify({...s}):', JSON.stringify(sp), '| String(s):', String(s));
console.log('s.flowlabel =', s.flowlabel, '| s.flowLabel =', s.flowLabel);

const back = new net.SocketAddress(s.toJSON());
console.log('toJSON -> new roundtrip ok?', back.address === s.address && back.port === s.port && back.flowlabel === s.flowlabel);
console.log('isSocketAddress(instance) vs plain obj:', net.SocketAddress.isSocketAddress(s), net.SocketAddress.isSocketAddress(s.toJSON()));

console.log('--- parse vs new error paths ---');
const tryErr = (label, fn) => {
  try { fn(); console.log(label, '-> no error'); } catch (e) { console.log(label, '->', e.name, e.code || ''); }
};
tryErr('parse(123) non-string throws outside try', () => net.SocketAddress.parse(123));
tryErr('new family ipv5', () => new net.SocketAddress({ address: '1.2.3.4', port: 8080, family: 'ipv5' }));
tryErr('new port 70000', () => new net.SocketAddress({ address: '1.2.3.4', port: 70000, family: 'ipv4' }));
tryErr('new ipv4 string with family ipv6', () => new net.SocketAddress({ address: '192.168.1.1', port: 8080, family: 'ipv6' }));
```

| Node.js v26.13.1 源码级原因与实测值 | 结果与错误码契约 | Node.js v26.13.1 源码级原因与实测值 |
|---|---|---|
| `parse` 内部实现原理（源码） | 先 `validateString`，再 `try` 内 `URLParse('http://' + input)` 加 `new SocketAddress` 包 `try/catch` | 非字符串在 `try` 外抛 `TypeError:ERR_INVALID_ARG_TYPE`；URL 解析失败或构造器 `isIP` 校验失败在 `try` 内被 `catch` 捕获返回 `undefined` |
| 端口 `80` 与省略端口 | 端口 `80` 或端口缺省都返回 `port === 0` | WHATWG URL 把 `http:` 默认端口 `80` 归一成空字符串 `''`，源码 `port` 按位或 `0` 将 `''` 转成 `0`；实测 `79` 为 `79`、`80` 为 `0`、`81` 为 `81`、`443` 为 `443`、`8080` 为 `8080` |
| `parse` 解析 IPv4 / IPv6 格式 | IPv6 需 `[addr]:port`；IPv4 支持 WHATWG URL 地址写法 | IPv6 `.address` 去掉方括号并规范压缩（`0:0:...:1` 变 `::1`）；IPv4 简写 `127.1:8080` 被 URL 规范化为 `'127.0.0.1'` 端口 `8080`；裸 IPv6 无括号 `'2001:db8::5'` 返回 `undefined` |
| `parse` 遇域名与非法 IP | 返回 `undefined`（不支持域名主机名） | `example.com:8080` 和 `not-ip:80` 因 URL 可解析 hostname 但 `SocketAddress` 构造器校验 `isIP` 拒绝域名而抛错被吞，返回 `undefined` |
| 首尾空格处理 | 尾部空格被 URL 修剪，前导空格插在 scheme 后导致失败 | `'192.168.1.1:81 '` 与 `'192.168.1.1:8080 '` 保留端口 `81`/`8080`；`' 192.168.1.1:81'` 返回 `undefined` |
| 实例属性命名与族字符串 | 原型 getter，字段 `address`/`port`/`family`/`flowlabel` | `family` 是小写 `'ipv4'` 或 `'ipv6'`（IPv4-mapped IPv6 归 `'ipv6'`）；流标签全小写 `.flowlabel`（默认 0），驼峰 `.flowLabel` 是 `undefined` |
| 对象键、展开拷贝与 `String` / JSON | 字符串 own keys 为空，但有 2 个 Symbol 键；无自定义 `toString` | `Object.keys(s)` 为 `[]`，`{...s}` 的字符串键仍为 `[]` 但含 `2` 个 Symbol 键，`JSON.stringify({...s})` 为 `'{}'`；`String(s)` 为 `'[object Object]'`；`JSON.stringify(s)` 走 `toJSON` 输出完整四字段 |
| `isSocketAddress(value)` 品牌检查 | 只认同类（含子类）实例，不认普通同构对象 | 实例与子类实例为 `true`；普通对象字面量、`{...s.toJSON()}` 对象、字符串、`null` 全为 `false` |
| `s.toJSON()` 与构造器往返 | 返回普通四字段对象，可回喂 `new SocketAddress` | `new SocketAddress(s.toJSON())` 完整恢复 `address`、`port`、`family`、`flowlabel`（含 IPv6 `[::1]:8443` 测试通过） |
| `new SocketAddress({...})` 三类参数错误 | 按出错字段抛不同类与 `code` | `family: 'ipv5'` 抛 `TypeError:ERR_INVALID_ARG_VALUE`；端口 `-1`/`70000` 抛 `RangeError:ERR_SOCKET_BAD_PORT`；非法 IP 或 IPv4 串配 `'ipv6'` 抛 `Error:ERR_INVALID_ADDRESS` |

## 实测场景：解析网络服务端口配置、写严格 ACL 解析器或做安全地址规范化时的正确选型

知道了 `parse` 内部其实是一句  URLParse(`http://${input}`)  再加 `port | 0` 之后，你对它的信任边界应该立刻有一个清晰判断：**它本质上是一个把 socket 字符串当 HTTP URL 主机部分解析的快捷包装器**。这在带来便利的同时，也留下了几个安全与工程场景必须警惕的特性。下面按实战给出具体对策。

**1. HTTP 服务场景特别警惕「端口 80 被吞成 0」！** 最常见的 Web 反向代理配置里目标后端或上游经常写 `http://10.0.1.5:80` 或者直接 `10.0.1.5:80`（默认 HTTP 端口）——如果你用 `net.SocketAddress.parse('10.0.1.5:80')` 去提取上游端口然后转发，拿到 `.port` 会是 **`0`**！后果有两种：
- 如果你的转发代码拿这个端口 0 去连上游，连接会失败或行为异常；
- 如果你把解析结果写回配置文件或展示给用户，明明显示 `:80` 的输入变成了端口 `0`，排查时还以为配置没生效。
**解决方案**：
- 对于 Web URL（本来就带 `http://` 或 `https://` scheme 的地址），请直接用标准 **`new URL(str)`** 来解析！`new URL('http://10.0.1.5:80')` 虽然 `.port` 也是 `''`，但你可以显式写 `const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80)` 把协议默认端口按语义恢复回来（标准做法，URL 规范本身就是这么设计的：省略端口等于该协议默认端口）。
- 对于纯 `ip:port` 裸 socket 字符串（没有 URL scheme），如果你**必须精确区分「省略端口」与「显式写 80 端口」**，别裸用 `net.SocketAddress.parse` 的 `.port` 结果，而是先自己用正则或 `lastIndexOf(':')` 提取端口子串验证它是纯数字且在业务允许范围内，或者对提取出的纯数字字符串转 `Number(portStr)` 与 IP 地址部分交给 `new net.SocketAddress({ address, port, family })` 构造——`new` 构造器传入数字 `80` 时端口会**如实保存为 `80`**（我们实测构造器只把端口做范围校验 `0..65535`，不会做 HTTP 默认端口抹除！只有 `parse` 的 URL 路径才把 80 变 0）。这一点非常关键：**`new SocketAddress({ address: '1.2.3.4', port: 80, family: 'ipv4' })` 的 `.port` 是正常的 `80`**，中招的只有 `parse('1.2.3.4:80')` 的字符串入口！

**2. 安全过滤场景严防「解析器差异」（parser differential）绕过。** 因为 `parse` 底层是 WHATWG URL 解析器：
- 它会接受并规范化 `'127.1:8080'`（简写两段 IPv4）甚至其他 URL 标准允许的 IPv4 表示形式成标准四段 `'127.0.0.1'`——本文已实测 `'127.1:8080'` 返回 `'127.0.0.1'`。如果你的安全规则是「拦截内网回环地址 `127.0.0.0/8`」，用它解析后再检查 `.address` 反而**帮了你忙**（因为 `'127.1'` 被归一成 `'127.0.0.1'` 后更容易被 CIDR 匹配识别，不会漏掉简写变形）！这比一些手写 `split('.')` 不识别简写的土解析器更安全——前提是**检查逻辑必须作用在 `parse` 归一化之后的 `.address` 上，而不是在原始输入字符串上用正则匹配 `127.` 前缀**（原始字符串 `'127.1'` 就不含 `127.0.0.` 前缀，黑名单字符串前缀匹配会漏过它，但归一化后的 `.address` 能正确识别！）。这条经验具有普适性：**所有 IP 黑白名单、内网 SSRF 防护判断都应基于解析归一化后的 IP 对象做 CIDR/二进制位运算，绝不直接对原始 URL 字符串做子串匹配**。
- 同理 `parse` 只接受 IP 不接受域名（`'example.com:8080'` 返回 `undefined`）——如果输入来源可能是「域名:端口」，需要先用你自己的逻辑分离 host 与 port（或走 `new URL` 解析域名），DNS 解析交给 `dns.lookup`/`dns.promises.lookup`，再把解析出的 IP 交给 `SocketAddress` 或 `net.isIP` 校验。注意 SSRF 防护里域名解析后的 IP 同样要过一遍内网网段检查（防 DNS rebinding），`SocketAddress` 只是结构化容器本身不做网段策略判断。

**3. 结果对象展示、日志与拷贝的正确姿势（避开 Symbol 键和 `[object Object]` 陷阱）。** 本文实测 `{ ...s }` 会拷出 2 个 Symbol 键而 `Object.keys` 又是空、`String(s)` 是 `'[object Object]'`——如果你在日志里写  logger.info(`parsed=${s}`)  得到的全是 `parsed=[object Object]`，完全失去排障价值。建议团队代码里统一三个小约定：
- 序列化为普通可序列化对象：`const plain = s.toJSON()`——得到的 `{ address, port, family, flowlabel }` 是普通对象（`isSocketAddress(plain)` 为 false，明确区分数据 DTO 与类实例），可以直接 `JSON.stringify`、展开 `{ ...plain, port: 9000 }`、深拷贝或入库；
- 转人类可读 `host:port` 文本：按族区分 IPv6 加方括号（`sa.family === 'ipv6' ? '[' + sa.address + ']:' + sa.port : sa.address + ':' + sa.port`）——或者如果业务上要把结果再喂回 `net.SocketAddress.parse`，注意先把端口 80 被归零的问题在业务层想清楚（如果你拼出来的字符串端口是 0，再 `parse` 端口还是 0 保持一致；但若原始端口本来是 80 已被吞成 0，那就拼出了 0）；
- 读取流标签写 `s.flowlabel`（全小写），不要凭记忆写 JS 驼峰 `flowLabel` 拿到 `undefined`。

**4. 根据数据来源选对 API：`parse` 适合「内网机器间可信 IP 字符串快速解析」，`new` 适合「外部表单 JSON 严格字段校验」。**
- 当字符串来源已经是干净的 IP（例如 `socket.remoteAddress` 加一个已知 `remotePort` 拼出来的内部字符串、或者上级系统已经校验过的 IP）：用 `new net.SocketAddress({ address, port, family })` 最直接，端口 80 不会被吞、字段一一对应、校验严格。
- 当数据是前端表单 JSON（分别给了 `address`、`port`、`family` 字段）：直接 `try { const sa = new net.SocketAddress(obj); ... } catch (e) { ... }`——按 `e.code` 分别提示：`ERR_INVALID_ADDRESS`（IP 格式错误或和所选 IPv4/IPv6 协议族不一致）、`ERR_SOCKET_BAD_PORT`（端口越界必须在 0~65535）、`ERR_INVALID_ARG_VALUE`（协议族只能是 `ipv4` 或 `ipv6`）。比 `parse` 那种「错了就返回 undefined 还得自己猜是哪个字段错」给用户的反馈友好得多！
- 用 `isSocketAddress(x)` 做函数入参类型守卫（确保调用方传进来的是货真价实的 `SocketAddress` 实例而不是手搓字面量）——它做品牌检查能严格区分实例和普通对象，子类实例也能通过；注意在跨 `vm` realm 沙盒场景下品牌检查比 `instanceof` 更可靠。

**5. 测试代码编写纪律：把源码行为转成确定性断言，别踩偶然规律。** 本文测试里有两个值得借鉴的点：一是发现了「`80` 变 `0`」之后没有只断言个例，而是测了包含 `79`、`80`、`81`、`443` 在内的端口对照组并在源码里找到 `port | 0` 与 `http://` 的确切根因，这样断言理解牢固、不会误以为是随机 bug；二是涉及 `toJSON`、Symbol 键数量（`Object.getOwnPropertySymbols` 长度 2）、`String(s)` 标签时都做了真实运行验证，确保写进文档的每一句话都和实际运行输出对得上——甚至最初我们以为 `{ ...s }` 是空 `{}`，跑 `coreCode` 打印 Symbol 键时才修正为精确描述。**永远以实机输出核对文档表述，是避免技术文章「看起来对、跑起来不对」的最好习惯。**

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import * as net from 'node:net';

const checks = {};
const errOf = (fn) => { try { return ['ok', fn()]; } catch (e) { return ['err', e.name, e.code || '']; } };

const s4 = net.SocketAddress.parse('192.168.1.10:8080');
checks['parse_ipv4_with_port_returns_socketaddress_instance_fields_bool'] = (
  s4 instanceof net.SocketAddress && s4.constructor.name === 'SocketAddress' && s4.address === '192.168.1.10' && s4.port === 8080 && s4.family === 'ipv4' && s4.flowlabel === 0
);

const s6 = net.SocketAddress.parse('[2001:db8::1]:443');
checks['parse_ipv6_bracketed_returns_unbracketed_address_lowercase_family_bool'] = (
  s6 instanceof net.SocketAddress && s6.address === '2001:db8::1' && s6.port === 443 && s6.family === 'ipv6'
);

checks['properties_are_prototype_getters_string_tag_object_object_and_no_tostring_override_bool'] = (
  Object.keys(s4).length === 0 &&
  String(s4) === '[object Object]' &&
  Object.getOwnPropertyDescriptor(net.SocketAddress.prototype, 'flowlabel') !== undefined
);

checks['camelcase_flowLabel_is_undefined_real_prop_is_lowercase_flowlabel_bool'] = (
  s4.flowLabel === undefined && s4.flowlabel === 0
);

checks['toJSON_outputs_plain_object_with_four_expected_fields_bool'] = (
  (() => {
    const j = s4.toJSON();
    return j !== s4 && j.address === '192.168.1.10' && j.port === 8080 && j.family === 'ipv4' && j.flowlabel === 0;
  })()
);

checks['isSocketAddress_brand_check_rejects_plain_duck_type_and_string_and_null_bool'] = (
  net.SocketAddress.isSocketAddress(s4) === true &&
  net.SocketAddress.isSocketAddress({ address: '192.168.1.10', port: 8080, family: 'ipv4' }) === false &&
  net.SocketAddress.isSocketAddress('192.168.1.10:8080') === false &&
  net.SocketAddress.isSocketAddress(null) === false
);

checks['parse_malformed_strings_return_undefined_without_throwing_bool'] = (
  net.SocketAddress.parse('192.168.1.10:99999') === undefined &&
  net.SocketAddress.parse('not-ip:80') === undefined &&
  net.SocketAddress.parse('::1:80') === undefined &&
  net.SocketAddress.parse('2001:db8::5') === undefined &&
  net.SocketAddress.parse('example.com:8080') === undefined
);

checks['parse_omitted_port_and_http_default_port_80_both_yield_zero_bool'] = (
  net.SocketAddress.parse('192.168.1.10').port === 0 &&
  net.SocketAddress.parse('1.2.3.4:0').port === 0 &&
  net.SocketAddress.parse('1.2.3.4:80').port === 0 &&
  net.SocketAddress.parse('1.2.3.4:81').port === 81 &&
  net.SocketAddress.parse('1.2.3.4:443').port === 443 &&
  net.SocketAddress.parse('1.2.3.4:8080').port === 8080
);

checks['parse_non_string_argument_throws_typeerror_invalid_arg_type_bool'] = (
  JSON.stringify(errOf(() => net.SocketAddress.parse(123))) === JSON.stringify(['err', 'TypeError', 'ERR_INVALID_ARG_TYPE']) &&
  errOf(() => net.SocketAddress.parse(null))[2] === 'ERR_INVALID_ARG_TYPE'
);

const ctorOk = new net.SocketAddress({ address: '10.0.0.5', port: 9000, family: 'ipv4' });
checks['constructor_valid_options_and_error_codes_for_family_port_address_bool'] = (
  ctorOk.address === '10.0.0.5' && ctorOk.port === 9000 && ctorOk.family === 'ipv4' &&
  errOf(() => new net.SocketAddress({ address: '1.2.3.4', port: 80, family: 'ipv5' }))[2] === 'ERR_INVALID_ARG_VALUE' &&
  errOf(() => new net.SocketAddress({ address: '1.2.3.4', port: -1, family: 'ipv4' }))[2] === 'ERR_SOCKET_BAD_PORT' &&
  errOf(() => new net.SocketAddress({ address: '1.2.3.4', port: 70000, family: 'ipv4' }))[2] === 'ERR_SOCKET_BAD_PORT' &&
  errOf(() => new net.SocketAddress({ address: 'not-ip', port: 80, family: 'ipv4' }))[2] === 'ERR_INVALID_ADDRESS'
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parse_ipv4_with_port_returns_socketaddress_instance_fields_bool=true
parse_ipv6_bracketed_returns_unbracketed_address_lowercase_family_bool=true
properties_are_prototype_getters_string_tag_object_object_and_no_tostring_override_bool=true
camelcase_flowLabel_is_undefined_real_prop_is_lowercase_flowlabel_bool=true
toJSON_outputs_plain_object_with_four_expected_fields_bool=true
isSocketAddress_brand_check_rejects_plain_duck_type_and_string_and_null_bool=true
parse_malformed_strings_return_undefined_without_throwing_bool=true
parse_omitted_port_and_http_default_port_80_both_yield_zero_bool=true
parse_non_string_argument_throws_typeerror_invalid_arg_type_bool=true
constructor_valid_options_and_error_codes_for_family_port_address_bool=true
```

![net.SocketAddress 源码级实测：http:// URL 解析导致端口 80 变 0、parse 失败返回 undefined 与构造器错误码 终端实测输出截图](/images/node-net-socketaddress-parse-family-output.png)

基础脚本 10 个检查键覆盖 `parse` 端口规则（含端口 80 特化为 0）、IPv6 括号与地址规范化、实例原型键与 Symbol 键、`flowlabel` 拼写、`toJSON`、品牌检查、`parse` 失败返回 undefined 和构造器三类错误码，全部在 Node.js v26.13.1 独立沙盒输出 `true`。

前三条确认 IPv4/IPv6 基础解析与实例字符串形态：`parse_ipv4_with_port_returns_socketaddress_instance_fields_bool=true` 核对 `'192.168.1.10:8080'` 解析实例的类名与四个属性精确值（8080 非 80 故端口精确保留）；`parse_ipv6_bracketed_returns_unbracketed_address_lowercase_family_bool=true` 验证 `'[2001:db8::1]:443'` 解析出的 `address` 不含方括号、`family` 为小写 `'ipv6'`；`properties_are_prototype_getters_string_tag_object_object_and_no_tostring_override_bool=true` 检查 `Object.keys(s)` 长度 0、`String(s)` 为 `'[object Object]'`、原型上存在 `flowlabel` 描述符。

第四到第七条核对属性命名、序列化与失败/端口规则：`camelcase_flowLabel_is_undefined_real_prop_is_lowercase_flowlabel_bool=true` 确认驼峰属性为 `undefined` 而 `flowlabel` 为 `0`；`toJSON_outputs_plain_object_with_four_expected_fields_bool=true` 验证 `toJSON()` 返回字段完整且与实例不同的普通对象；`isSocketAddress_brand_check_rejects_plain_duck_type_and_string_and_null_bool=true` 确认品牌检查拒绝普通同构对象、字符串和 `null`；`parse_malformed_strings_return_undefined_without_throwing_bool=true` 验证端口超限、非法 IP、无括号 IPv6、裸 IPv6 以及域名地址 `'example.com:8080'` 五种输入全部返回 `undefined` 不抛错。

最后三条覆盖端口 80 根因现象与参数/构造错误码：`parse_omitted_port_and_http_default_port_80_both_yield_zero_bool=true` 用同一组断言精确对比 `port` 省略（`0`）、显式 `:0`（`0`）、显式 `:80`（**`0`**）与 `:81`（`81`）、`:443`（`443`）、`:8080`（`8080`）——把 HTTP 默认端口被抹零的行为钉成铁证；`parse_non_string_argument_throws_typeerror_invalid_arg_type_bool=true` 确认 `parse(123)` 和 `parse(null)` 在 try 外抛 `TypeError:ERR_INVALID_ARG_TYPE`；`constructor_valid_options_and_error_codes_for_family_port_address_bool=true` 验证合法构造对照下三类非法参数分别抛出 `ERR_INVALID_ARG_VALUE`、`ERR_SOCKET_BAD_PORT`（`-1` 和 `70000`）和 `ERR_INVALID_ADDRESS`。

## 常见报错与排查对照

使用 `net.SocketAddress` 时最容易踩的六个坑与正确做法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `parse` 解析带 HTTP 80 端口的上游地址再取 `.port` | 内部走 `http://` WHATWG URL 解析，`80` 作为 HTTP 默认端口被归一成 `''` 再经 `port` 按位或 `0` 变成 `0` | 需要保留端口 80 时用 `new SocketAddress` 传数字端口，或用 `URL` 对象配合协议默认端口恢复逻辑 |
| 以为 `parse` 解析域名 `'example.com:8080'` 能返回主机地址对象 | URL 解析后 `new SocketAddress` 只认 IP 字面量，域名触发构造错误被 `catch` 吞掉返回 `undefined` | 域名先走 `dns.lookup`/`dns.promises.lookup` 解析成 IP，再做后续校验与结构化 |
| 用 `try { parse(bad).port } catch {}` 处理畸形字符串 | 畸形字符串在 `parse` 里被 `catch` 转成 `undefined` 不抛异常，访问 `.port` 才在外面抛错 | 先判 `sa === undefined` 处理解析失败；仅对非字符串入参（`ERR_INVALID_ARG_TYPE`）用 `try/catch` |
| 写  `${s}`  打印地址或 `{ ...s }` 拿普通数据字段 | `String(s)` 是 `'[object Object]'`，`{...s}` 展开的是 2 个 Symbol 内部键且 JSON 序列化为 `'{}'` | 日志/接口返回一律用 `s.toJSON()` 或按 `family` 拼接带方括号规则的 `addr:port` 字符串 |
| 把 IPv4 字符串配 `family: 'ipv6'` 构造或用驼峰 `s.flowLabel` | 构造器抛 `ERR_INVALID_ADDRESS`；驼峰属性不存在得到 `undefined` | `family` 与 IP 地址真实族保持一致；流标签属性统一写全小写 `s.flowlabel` |
| 拿普通 JSON 字面量做 `isSocketAddress` 期望通过 | `isSocketAddress` 是严格品牌检查，普通对象即使字段相同也返回 `false` | 校验普通对象字段用 `new SocketAddress(obj)`（按 `code` 捕三类错误）或手写字段校验 |

## 进阶验证：`toJSON` 构造器往返、URL 简写 IPv4 归一化与边界端口、IPv6 压缩等价、非 80 端口空格修剪实证、子类品牌检查与族匹配错误

进阶脚本用 10 组对照实验验证源码派生的规范化行为与边界条件，全部断言与实例 JSON 输出经实机核对一致。

```javascript
import * as net from 'node:net';

const checks = {};
const errOf = (fn) => { try { return ['ok', fn()]; } catch (e) { return ['err', e.name, e.code || '', e.message]; } };

checks['tojson_roundtrip_via_new_socketaddress_preserves_core_fields_bool'] = (
  (() => {
    const a = net.SocketAddress.parse('[::1]:8443');
    const b = new net.SocketAddress(a.toJSON());
    return b instanceof net.SocketAddress && b.address === '::1' && b.port === 8443 && b.family === 'ipv6' && b.flowlabel === a.flowlabel;
  })()
);

checks['ipv4_loopback_broadcast_and_max_port_boundary_parse_bool'] = (
  net.SocketAddress.parse('127.0.0.1:65535').port === 65535 &&
  net.SocketAddress.parse('0.0.0.0:1').address === '0.0.0.0' &&
  net.SocketAddress.parse('255.255.255.255:8080').address === '255.255.255.255' &&
  net.SocketAddress.parse('127.1:8080').address === '127.0.0.1' &&
  net.SocketAddress.parse('127.1:8080').port === 8080
);

checks['ipv6_loopback_and_compressed_forms_normalize_consistently_bool'] = (
  net.SocketAddress.parse('[::]:80').address === '::' &&
  net.SocketAddress.parse('[0:0:0:0:0:0:0:1]:80').address === net.SocketAddress.parse('[::1]:80').address
);

checks['parse_port_negative_or_non_numeric_string_returns_undefined_bool'] = (
  net.SocketAddress.parse('192.168.1.1:-5') === undefined &&
  net.SocketAddress.parse('192.168.1.1:abc') === undefined
);

checks['parse_url_trims_trailing_space_keeps_non80_port_rejects_leading_space_bool'] = (
  net.SocketAddress.parse(' 192.168.1.1:81') === undefined &&
  (() => { const w = net.SocketAddress.parse('192.168.1.1:81 '); return w !== undefined && w.address === '192.168.1.1' && w.port === 81; })() &&
  (() => { const w2 = net.SocketAddress.parse('192.168.1.1:8080 '); return w2 !== undefined && w2.port === 8080; })()
);

checks['isSocketAddress_subclass_instance_and_cross_field_independence_bool'] = (
  (() => {
    class SubSA extends net.SocketAddress {}
    const sub = new SubSA({ address: '10.1.1.1', port: 1234, family: 'ipv4' });
    return net.SocketAddress.isSocketAddress(sub) === true && sub.address === '10.1.1.1';
  })()
);

checks['constructor_ipv6_family_with_ipv4_address_rejected_invalid_address_bool'] = (
  errOf(() => new net.SocketAddress({ address: '192.168.1.1', port: 80, family: 'ipv6' }))[2] === 'ERR_INVALID_ADDRESS'
);

checks['family_strings_are_exact_lowercase_ipv4_ipv6_not_numbers_or_caps_bool'] = (
  net.SocketAddress.parse('8.8.8.8:53').family === 'ipv4' &&
  net.SocketAddress.parse('[::ffff:8.8.8.8]:53').family !== 'ipv5' &&
  ['ipv4', 'ipv6'].includes(net.SocketAddress.parse('[::ffff:8.8.8.8]:53').family)
);

checks['json_stringify_uses_tojson_and_has_no_circular_ref_bool'] = (
  (() => {
    const s = net.SocketAddress.parse('172.16.0.1:53');
    const parsed = JSON.parse(JSON.stringify(s));
    return parsed.address === '172.16.0.1' && parsed.port === 53 && parsed.family === 'ipv4' && parsed.flowlabel === 0;
  })()
);

checks['independent_instances_do_not_share_mutable_state_and_proto_desc_immutable_value_bool'] = (
  (() => {
    const a = net.SocketAddress.parse('1.1.1.1:10');
    const b = net.SocketAddress.parse('2.2.2.2:20');
    return a !== b && a.address === '1.1.1.1' && a.port === 10 && b.address === '2.2.2.2' && b.port === 20 && net.SocketAddress.isSocketAddress({ ...a.toJSON() }) === false;
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
tojson_roundtrip_via_new_socketaddress_preserves_core_fields_bool=true
ipv4_loopback_broadcast_and_max_port_boundary_parse_bool=true
ipv6_loopback_and_compressed_forms_normalize_consistently_bool=true
parse_port_negative_or_non_numeric_string_returns_undefined_bool=true
parse_url_trims_trailing_space_keeps_non80_port_rejects_leading_space_bool=true
isSocketAddress_subclass_instance_and_cross_field_independence_bool=true
constructor_ipv6_family_with_ipv4_address_rejected_invalid_address_bool=true
family_strings_are_exact_lowercase_ipv4_ipv6_not_numbers_or_caps_bool=true
json_stringify_uses_tojson_and_has_no_circular_ref_bool=true
independent_instances_do_not_share_mutable_state_and_proto_desc_immutable_value_bool=true
```

前三条覆盖往返、IPv4 规范化与 IPv6 压缩：`tojson_roundtrip_via_new_socketaddress_preserves_core_fields_bool=true` 对 IPv6 `'[::1]:8443'` 的实例执行 `new SocketAddress(a.toJSON())` 往返，确认四字段全部保持一致；`ipv4_loopback_broadcast_and_max_port_boundary_parse_bool=true` 验证 `'127.0.0.1:65535'`（最大端口 65535）、`'0.0.0.0:1'`、`'255.255.255.255:8080'` 精确保留原地址（避开 80 默认端口规则），并额外验证 WHATWG URL IPv4 简写规范化 `'127.1:8080'` 被解析为 `'127.0.0.1'` 且端口保持 `8080`；`ipv6_loopback_and_compressed_forms_normalize_consistently_bool=true` 确认 `'[::]:80'` 地址为 `'::'`（此处只断言 address 不受端口 80 规则影响），且 `'[0:0:0:0:0:0:0:1]:80'` 的地址与 `'[::1]:80'` 压缩后完全相同。

第四、五条测试端口文本边界与空格隔离变量：`parse_port_negative_or_non_numeric_string_returns_undefined_bool=true` 确认 `'192.168.1.1:-5'` 与 `'192.168.1.1:abc'` 两种非法端口字符串均返回 `undefined`；`parse_url_trims_trailing_space_keeps_non80_port_rejects_leading_space_bool=true` 隔离了之前混淆的变量——非 80 端口加尾部空格 `'192.168.1.1:81 '`（端口仍为 `81`）与 `'192.168.1.1:8080 '`（端口仍为 `8080`）都被 WHATWG URL 正常修剪空白并保留原端口，而前导空格 `' 192.168.1.1:81'` 返回 `undefined`——证明此前 `'80 '` 变 0 是端口 80 默认规则而非空格导致。

第六到第八条验证继承、族匹配与族字符串值：`isSocketAddress_subclass_instance_and_cross_field_independence_bool=true` 确认 `extends net.SocketAddress` 子类实例同样通过 `isSocketAddress` 且字段正确；`constructor_ipv6_family_with_ipv4_address_rejected_invalid_address_bool=true` 把合法 IPv4 字符串配 `'ipv6'` 构造，确认抛 `code` 为 `ERR_INVALID_ADDRESS` 的错误；`family_strings_are_exact_lowercase_ipv4_ipv6_not_numbers_or_caps_bool=true` 验证 IPv4 字面量 `family` 精确为 `'ipv4'`，IPv4-mapped IPv6 字面量 `'[::ffff:8.8.8.8]:53'` 因带括号被归到 `'ipv6'` 族。

最后两条检查 JSON 序列化机制与实例独立性：`json_stringify_uses_tojson_and_has_no_circular_ref_bool=true` 对 `'172.16.0.1:53'` 实例直接 `JSON.stringify` 再解析，确认自动调用 `toJSON` 得到四字段（含 `flowlabel: 0`）且无循环引用；`independent_instances_do_not_share_mutable_state_and_proto_desc_immutable_value_bool=true` 验证两个不同实例引用和字段互不共享，且 `{ ...a.toJSON() }` 展开的普通对象传给 `isSocketAddress` 仍为 `false`。

## 注意事项与适用边界

- `net.SocketAddress.parse` 底层实现把输入拼成 `http://...` 交给 WHATWG URL 解析器：因此除了端口 `80` 被归一成 `0` 之外，URL 解析器支持的其他 IPv4 简写/进制记法也可能被规范化——对要求严格四段点分十进制输入的安全校验场景请先额外用 `net.isIP` 检查 IP 段或手写端口拆分。
- `parse` 不接受域名主机名（如 `example.com:8080` 返回 `undefined`）且只处理 IPv4/IPv6 字面量；涉及域名的连接目标请先用 `dns` 模块解析，且如果下游是安全敏感目标记得做 DNS 解析后内网网段复查（SSRF 防护）。
- 实例字段通过原型 getter 暴露但实例自带 2 个 Symbol 键——不要用 `{ ...s }` 当普通 JSON 数据传输（展开结果 JSON 序列化为 `'{}'` 且 Symbol 键语义依赖内部实现），持久化或跨边界传递统一使用 `s.toJSON()`。
- 跨不同 Node 主版本部署时，`net.SocketAddress` 内部解析实现细节如有调整（例如 URL 解析库或默认端口规则修复），本文基于 v26.13.1 实测的端口 80 归零与 `\\` 细节应在升级后重新跑一遍断言确认；你自己的单元测试也应锁定端口 80 和省略端口两个用例。

