---
title: Node urlToHttpOptions 实测：空原型对象与端口、认证字段陷阱
slug: node-url-urltohttpoptions-fields
summary: 实测 urlToHttpOptions 转换契约：port 与 auth 按键省略，普通对象却产出 NaN 端口。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-14'
publishedAt: '2026-08-14'
tags:
- nodejs
- url
- urltohttpoptions
- http
- whatwg
---

本文在 Node.js v26.13.1 上零网络实测内置 node:url 模块的 urlToHttpOptions 函数在 URL 输入与普通对象输入下的精确字段映射、对象原型形状与协议拒绝边界。

把 WHATWG URL 对象转成老式 http.request 或 https.request 需要的 options 字典时，最自然的猜想是「就是把 URL 的几个同名属性拷到一个普通对象里」：于是业务代码里有人拿字符串直接调这个函数，有人拿到结果后顺手调用 opts.hasOwnProperty 检查端口，有人用 in 运算符判断端口是否存在就认为端口有效，还有人以为转换器会自动把非 HTTP 协议拦在门外。实测结果把这些直觉逐个推翻：字符串参数同步抛 ERR_INVALID_ARG_TYPE；返回对象的原型是 null，根本没有 hasOwnProperty 方法；URL 没写端口时 port 键整个不存在，换成普通对象输入时 port 键又总是存在且值经常是 NaN；ftp 和 mailto 协议它能正常转换，直到传给 http.request 才在发起任何 socket 连接之前同步抛出 ERR_INVALID_PROTOCOL。

这篇最有实战价值的是把「分支差异」和「键存在性与键值有效性」彻底拆开。同一个转换函数内部走的是两条规则不同的路径：输入 WHATWG URL 实例时按 URL 规范化后的属性映射，默认端口省略、hash 与 search 恒为空串键；输入普通对象时走 duck-typing 式字段提取，保留输入额外键、按特定规则转换 port、用 username 与 password 拼接 auth 并可能覆盖你预设的 auth。此外普通对象分支还可能原样留下明文的 password 自有属性，NaN 端口经过 JSON.stringify 后又会变成 null——一旦你的网关或转发层有「打日志存 JSON、重试时再读回来」的逻辑，这些细节会串成一串隐蔽 bug。

安全与范围纪律先说明：本文所有 URL 构造都只是字符串解析，全程没有发出一次真实网络连接；少数调用 http.request 或 https.request 的地方一律注入自定义 createConnection 抛错桩，并硬断言该桩从未被调用，从机制上保证即使测试逻辑改变也不可能碰到外部网络。遗留解析器 url.parse 与 url.format 的字段体系、URLSearchParams 的完整方法各有自己的规则，本文只在定位时一句话划界，主角是 urlToHttpOptions 本身的转换契约和产出的 options 对象形状。

## 操作与核心参数

下面这段 coreCode 是标准 ESM 模块，直接用 node 运行即可，不需要创建任何临时文件。前半段构造带账号密码、非默认端口、百分号编码路径与 hash 的 WHATWG URL，验证返回对象的原型为 null、auth 解码而 path 保留编码、port 为数字，再对照默认 80 端口省略、普通对象分支以及字符串参数报错。后半段用注入 createConnection 抛错桩的方式把 ftp 转换结果交给 http.request，验证协议错误在连接前同步抛出且桩零调用。

脚本每一步都先判断再决定是否抛错，全部通过后才输出固定 7 行结果。阅读时对照第一行 url_keys 可以看到带认证且有非默认端口时共有 9 个排序后的键；default_port_omitted=true 对应默认端口省略规则；plain_port=8080 plain_path=/p?q=1 展示普通对象端口从数字字符串转为 number 且 path 由 pathname 与 search 拼接；最后一行 stub_called=false 是零网络连接的证据。多次运行这段代码 stdout 逐字节一致，stderr 为空。

```javascript
import { urlToHttpOptions } from 'node:url';
import http from 'node:http';

const opts = urlToHttpOptions(new URL('http://user:pa%40ss@example.com:8080/a%20b?x=1#top'));
if (Object.getPrototypeOf(opts) !== null || typeof opts.hasOwnProperty !== 'undefined') throw new Error('null proto contract failed');
if (opts.auth !== 'user:pa@ss' || opts.path !== '/a%20b?x=1' || opts.port !== 8080 || typeof opts.port !== 'number') throw new Error('field mapping failed');

const defPort = urlToHttpOptions(new URL('http://example.com:80/root'));
if ('port' in defPort || defPort.path !== '/root' || defPort.hash !== '') throw new Error('default port rule failed');

const plain = urlToHttpOptions({ pathname: '/p', search: '?q=1', port: '8080', extra: 7 });
if (plain.port !== 8080 || plain.path !== '/p?q=1' || plain.extra !== 7) throw new Error('plain object branch failed');

let typeCode = 'NO_THROW';
try {
  urlToHttpOptions('https://example.com/');
} catch (e) {
  typeCode = e.code;
}
if (typeCode !== 'ERR_INVALID_ARG_TYPE') throw new Error('string argument must be rejected');

let code = 'NO_THROW';
let stubCalled = false;
try {
  const req = http.request({
    ...urlToHttpOptions(new URL('ftp://127.0.0.1:2121/x')),
    createConnection: () => { stubCalled = true; throw new Error('NO_NET'); },
  });
  req.on('error', () => {});
  req.destroy();
} catch (e) {
  code = e.code || e.name;
}
if (code !== 'ERR_INVALID_PROTOCOL' || stubCalled) throw new Error('protocol pre-connect check failed');

console.log('url_keys=' + Object.keys(opts).sort().join(','));
console.log('auth=' + opts.auth + ' port=' + opts.port + ' port_type=' + typeof opts.port);
console.log('path_without_hash=' + opts.path);
console.log('default_port_omitted=' + !('port' in defPort));
console.log('plain_port=' + plain.port + ' plain_path=' + plain.path);
console.log('string_input_error=' + typeCode);
console.log('ftp_protocol_error=' + code + ' stub_called=' + stubCalled);
```

| 普通对象分支行为与边界 | URL 实例分支行为 | 普通对象分支行为与边界 |
|---|---|---|
| 参数类型门槛 | 接受 WHATWG URL 实例；null、数字、布尔、undefined 与字符串均抛 ERR_INVALID_ARG_TYPE | 通过对象类型检查的普通对象与数组都被接受；空数组会走普通对象提取 |
| port 字段 | 显式非默认端口转为 number；默认端口或无端口时整个 port 键省略 | 总是写出 port 键：数字串转 number，空串保留 string，undefined 与非数字串为 NaN，null 转 0 |
| auth 字段 | 用户名或密码非空时生成 username:password 并做百分号解码；两者皆空省略 auth 键 | username 为真值时覆盖已有 auth；username 为空时保留输入原有 auth，且 password 自有键仍保留在结果里 |
| path 字段 | 恒等于规范化后的 pathname 加 search，不含 fragment；hash 另存为独立键 | 强制按 pathname 与 search 拼接并覆盖输入自带的 path；缺哪一段按空串补，不拼出 undefined 字样 |
| hash 与 search | 键恒存在：没有对应部分时值为空字符串，而不是省略键 | 直接来自输入对应字段：输入未提供时键存在但值是 undefined |
| 原型与自有键方法 | 原型为 null，instanceof Object 为 false，无 hasOwnProperty 方法 | 原型同样实测为 null；用 Object.hasOwn 或 Object.keys 检查自有键 |
| protocol 范围 | 转换器不限制 http 或 https 白名单，ftp 与 mailto 都能正常产出选项 | 转换结果交给 http.request 或 https.request 时，协议不符在连接前同步抛 ERR_INVALID_PROTOCOL |

## 网关转发前把外部 URL 安全转成请求选项

设想你在维护内部 API 网关的转发模块：上游通过配置提供目标地址与路径模板，代码解析成 URL 或组装普通对象后用 urlToHttpOptions 转成请求选项，叠加追踪头再交给旧式请求封装发送。若直接 `urlToHttpOptions(userInput)`，userInput 是字符串时第一行就同步抛 ERR_INVALID_ARG_TYPE；改成先 new URL 后，公共日志工具若调用 `opts.hasOwnProperty` 又会在 null 原型上抛 TypeError。更麻烦的是攻击者把协议改成 ftp 或 mailto 也能通过转换——它本身不做协议白名单。

安全流水线第一步是先校验协议再转换后合并：字符串先 `const u = new URL(raw)`，立即检查 `u.protocol` 属于 http 或 https 才调 urlToHttpOptions(u)，其余协议直接拒绝。对返回对象做自有键检查统一用 Object.hasOwn 或 Object.keys；交给只认普通原型的深合并工具前先用 `{ ...opts }` 展开成普通 Object.prototype 对象（注意展开是浅拷贝，嵌套 headers 单独深改需自行复制），纯数据快照也可用 structuredClone。

第二步区分两种入参形态的 port 与 path 规则。URL 实例分支在默认端口下省略 port 键，这是正常语义而非配置缺失：校验写成「port 自有键存在时必须是合法端口整数；不存在时确认允许走 http/https 默认端口」，别一刀切要求所有 URL 都有显式 port。path 已等于 pathname 加 search 且不含 hash，转发时直接当 request-target 用，别再手动拼一遍 search 造成双问号。

第三步严防普通对象分支的凭据与端口污染。普通对象里手传的 path 会被 pathname 加 search 覆盖，改路径必须改这两个来源字段；username 非空时会覆盖你预设的 auth（例如想用自定义令牌却混入残留 username，就会被拼成 user 冒号密码形式），且输入的 password 字段会作为自有属性留在输出里，所以日志脱敏必须同时屏蔽 auth 与 password。端口判断也不能用 in 看 port 键是否存在：普通对象分支对 NaN、0 都返回 true，而 NaN 经 JSON 序列化又变成 null；务必用数值整数与端口范围校验过滤。进阶脚本里对 NaN 端口运行整数范围判断实测结果为 false，同时 in 判断仍为 true，这组对照可以直接复用到你的入口校验函数里：先判自有键是否存在区分默认端口，再对显式端口做整数与上下界检查。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { urlToHttpOptions } from 'node:url';
import http from 'node:http';

const results = {};
const errors = {};

function record(key, fn) {
  try {
    const ok = fn() === true;
    results[key] = ok;
    if (!ok) errors[key] = 'returned false';
  } catch (e) {
    results[key] = false;
    errors[key] = e.name + ': ' + e.message;
  }
}

record('type_arity_and_function', () => {
  return typeof urlToHttpOptions === 'function' && urlToHttpOptions.length === 1;
});

const fullUrl = 'http://example.com:8080/a/b?x=1&y=2#frag';
const o = urlToHttpOptions(new URL(fullUrl));

record('full_url_eight_keys_values', () => {
  const keys = Object.keys(o).sort().join(',');
  return (
    keys === 'hash,hostname,href,path,pathname,port,protocol,search' &&
    o.protocol === 'http:' &&
    o.hostname === 'example.com' &&
    o.port === 8080 &&
    typeof o.port === 'number' &&
    o.pathname === '/a/b' &&
    o.search === '?x=1&y=2' &&
    o.hash === '#frag' &&
    o.href === fullUrl &&
    o.path === '/a/b?x=1&y=2' &&
    o.path === o.pathname + o.search
  );
});

record('null_prototype_descriptor_rules', () => {
  let hasOwnErr = '';
  try {
    o.hasOwnProperty('port');
  } catch (e) {
    hasOwnErr = e instanceof TypeError ? 'TypeError' : e.name;
  }
  const desc = Object.getOwnPropertyDescriptor(o, 'port');
  return (
    Object.getPrototypeOf(o) === null &&
    o instanceof Object === false &&
    'hasOwnProperty' in o === false &&
    typeof o.hasOwnProperty === 'undefined' &&
    hasOwnErr === 'TypeError' &&
    Object.hasOwn(o, 'port') === true &&
    Object.hasOwn(o, 'host') === false &&
    'port' in o === true &&
    desc.enumerable === true &&
    desc.writable === true &&
    desc.configurable === true
  );
});

record('not_url_flat_clone_spread_ok', () => {
  const absentOk = ['host', 'origin', 'username', 'password', 'searchParams'].every(k => !(k in o));
  const sp = { ...o, headers: { 'x-k': 'v' } };
  const round = JSON.parse(JSON.stringify(o));
  return (
    absentOk &&
    Object.getPrototypeOf(sp) === Object.prototype &&
    sp.port === 8080 &&
    sp.headers['x-k'] === 'v' &&
    round.port === 8080 &&
    round.path === '/a/b?x=1&y=2'
  );
});

record('default_port_and_root_path', () => {
  const pNo = urlToHttpOptions(new URL('http://h.test/x'));
  const pDef = urlToHttpOptions(new URL('http://h.test:80/x'));
  const sDef = urlToHttpOptions(new URL('https://h.test:443/x'));
  const root = urlToHttpOptions(new URL('http://example.com'));
  const rootKeys = Object.keys(root).sort().join(',');
  return (
    !Object.hasOwn(pNo, 'port') && !('port' in pNo) &&
    !Object.hasOwn(pDef, 'port') && !('port' in pDef) &&
    !Object.hasOwn(sDef, 'port') && sDef.protocol === 'https:' &&
    pNo.pathname === '/x' && pNo.path === '/x' && pNo.search === '' && pNo.hash === '' &&
    Object.hasOwn(pNo, 'search') && Object.hasOwn(pNo, 'hash') &&
    rootKeys === 'hash,hostname,href,path,pathname,protocol,search' &&
    root.pathname === '/' && root.path === '/' && root.href === 'http://example.com/' &&
    root.search === '' && root.hash === ''
  );
});

record('ipv6_hostname_strips_brackets', () => {
  const v6 = urlToHttpOptions(new URL('https://[::1]:8443/v1?k=v'));
  return (
    v6.hostname === '::1' &&
    v6.port === 8443 &&
    typeof v6.port === 'number' &&
    v6.protocol === 'https:' &&
    v6.href === 'https://[::1]:8443/v1?k=v' &&
    v6.path === '/v1?k=v'
  );
});

record('auth_decode_and_colon_rules', () => {
  const authObj = urlToHttpOptions(new URL('http://user:pa%40ss@example.com/p%20s?q=a%20b'));
  const onlyUser = urlToHttpOptions(new URL('http://alice@example.com/p'));
  const onlyPass = urlToHttpOptions(new URL('http://:secret@example.com/p'));
  const bothEmpty = urlToHttpOptions(new URL('http://:@example.com/p'));
  return (
    authObj.auth === 'user:pa@ss' &&
    authObj.path === '/p%20s?q=a%20b' &&
    onlyUser.auth === 'alice:' &&
    onlyPass.auth === ':secret' &&
    !Object.hasOwn(bothEmpty, 'auth') &&
    !('auth' in bothEmpty)
  );
});

record('non_object_args_type_error', () => {
  const bads = [null, undefined, 123, true, 'http://example.com/', 'http://example.com:8080/a'];
  const allRejected = bads.every(bad => {
    try {
      urlToHttpOptions(bad);
      return false;
    } catch (e) {
      return (
        e instanceof TypeError &&
        e.code === 'ERR_INVALID_ARG_TYPE' &&
        typeof e.message === 'string' &&
        e.message.startsWith('The "url" argument must be of type object.')
      );
    }
  });
  const fromUrl = urlToHttpOptions(new URL('http://example.com:8080/a'));
  return allRejected && fromUrl.port === 8080 && Object.getPrototypeOf(fromUrl) === null;
});

record('ftp_and_mailto_convert_ok', () => {
  const ftp = urlToHttpOptions(new URL('ftp://ftp.example.com:2121/dir/file'));
  const mt = urlToHttpOptions(new URL('mailto:a@b.com'));
  return (
    ftp.protocol === 'ftp:' &&
    ftp.port === 2121 &&
    typeof ftp.port === 'number' &&
    ftp.path === '/dir/file' &&
    Object.keys(mt).sort().join(',') === 'hash,hostname,href,path,pathname,protocol,search' &&
    mt.protocol === 'mailto:' &&
    mt.pathname === 'a@b.com' &&
    mt.path === 'a@b.com' &&
    mt.hostname === '' &&
    mt.hash === '' &&
    mt.search === '' &&
    Object.getPrototypeOf(mt) === null
  );
});

record('http_request_rejects_ftp_mailto', () => {
  const out = [];
  for (const u of ['ftp://127.0.0.1:2121/x', 'mailto:a@b.com']) {
    let code = 'NO_THROW';
    let stubCalled = false;
    let req = null;
    try {
      req = http.request({
        ...urlToHttpOptions(new URL(u)),
        createConnection: () => { stubCalled = true; throw new Error('NO_NET'); },
      });
      req.on('error', () => {});
      req.destroy();
    } catch (e) {
      code = e.code || e.name;
    }
    out.push(code === 'ERR_INVALID_PROTOCOL' && stubCalled === false && req === null);
  }
  return out.length === 2 && out.every(Boolean);
});

const keys = Object.keys(results);
const bad = keys.filter(k => results[k] !== true);
if (bad.length > 0 || keys.length !== 10) {
  for (const k of bad) process.stderr.write('FAILED ' + k + ' ' + String(errors[k]) + '\n');
  process.exit(1);
}
process.stdout.write(keys.map(k => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
type_arity_and_function=true
full_url_eight_keys_values=true
null_prototype_descriptor_rules=true
not_url_flat_clone_spread_ok=true
default_port_and_root_path=true
ipv6_hostname_strips_brackets=true
auth_decode_and_colon_rules=true
non_object_args_type_error=true
ftp_and_mailto_convert_ok=true
http_request_rejects_ftp_mailto=true
```

![Node urlToHttpOptions 实测：空原型对象与端口、认证字段陷阱 终端实测输出截图](/images/node-url-urltohttpoptions-fields-output.png)

`type_arity_and_function=true` 确认通过 ESM 从 node:url 导入的 urlToHttpOptions 是函数、形参个数 length 精确为 1，只接收单个参数。现代 http.request 虽能直接吃 URL 实例，但当旧式封装只收 options 字典，或你需要在请求前检查覆写 path、port、auth 与叠加配置时，这个官方桥接器就是标准入口。

`full_url_eight_keys_values=true` 给出非默认端口 URL 的完整清单：对带 8080 端口、路径 a/b、查询串和 frag 片段的 http 地址转换后，Object.keys 排序精确为 hash、hostname、href、path、pathname、port、protocol、search 共 8 键。protocol 带冒号，hostname 不带端口，port 是 number 8080 而非字符串；path 精确等于 pathname 加 search（不含 fragment），而 hash 键单独保留井号片段。HTTP request-target 本就不发送 fragment，path 的构成正好对应线上请求语义。

`null_prototype_descriptor_rules=true` 与 `not_url_flat_clone_spread_ok=true` 揭示对象形状陷阱。返回对象 `Object.getPrototypeOf` 为 null，因此 `o instanceof Object` 为 false，`in` 查 hasOwnProperty 为 false，读 `o.hasOwnProperty` 得 undefined，直接调用抛 TypeError（错误消息带局部变量名文本，断言时应只断类型）。检查自有键要用 Object.hasOwn（port 为 true、host 为 false）或 Object.keys。port 描述符的 enumerable、writable、configurable 全为 true，是普通可写数据属性。返回对象也没有 host、origin、username、password、searchParams 这些平铺键，它是请求选项而非 URL 属性克隆。用展开语法拷到新字面量后原型变为普通 Object.prototype，追加 headers 与 JSON 序列化往返都正常。

`default_port_and_root_path=true` 与 `ipv6_hostname_strips_brackets=true` 验证主机端口归一化。http 无端口、显式默认 80、https 显式默认 443 三种输入转换后都没有 port 自有键（in 也 false）：WHATWG URL 把默认端口归一化为空串，转换器遇空 port 就不生成该键；但 search 和 hash 键仍存在且值为空串——省略键的是 port 与 auth，恒有键可空串的是 search 与 hash。根地址 `http://example.com` 转出 7 个键（无 port），pathname 与 path 补为斜杠根路径，href 也带斜杠。IPv6 地址 `https://[::1]:8443/v1?k=v` 转出 hostname 为 `::1`（去掉了方括号）、port 为数字 8443、protocol 为 https:，href 里仍保留方括号；若自行拼 IPv6 文本需补括号。

`auth_decode_and_colon_rules=true` 锁定认证规则：含编码密码 `pa%40ss` 的地址转出 auth 为 `user:pa@ss`（%40 解码回 @），而 path 保持 `/p%20s?q=a%20b`（路径和查询里的 %20 不解码成空格），因为 auth 面向 Basic 明文凭据而 path 要上请求行保持 URI 编码。仅用户名得 `alice:`（尾部带冒号），仅密码得 `:secret`（前导冒号），两者皆空时整个 auth 键不存在。`non_object_args_type_error=true` 验证 null、undefined、123、true 与字符串 URL 全部同步抛 TypeError（instanceof 成立）、code 为 ERR_INVALID_ARG_TYPE、消息以指定英文前缀开头；同地址包成 new URL 后才转换成功。

`ftp_and_mailto_convert_ok=true` 与 `http_request_rejects_ftp_mailto=true` 构成「转换宽松、消费严格」对照。ftp 地址转出 protocol 为 ftp:、port 为数字 2121、path 为文件路径；mailto 不透明地址正常转出 null 原型对象，只有 7 个键（无 port 无 auth），pathname 与 path 都是无前导斜杠的 a@b.com，hostname 与 hash、search 为空串。但把两者转换结果传给 http.request 时都在同步阶段抛 ERR_INVALID_PROTOCOL，注入的 createConnection 抛错桩一次未被调用（stubCalled 保持 false）、请求对象变量仍为 null，证明协议校验先于任何连接创建。

## 常见报错与排查对照

排查 urlToHttpOptions 相关问题最容易犯的错是混淆「URL 分支省略键」和「普通对象分支保留键但值异常」，或者把 null 原型对象当成普通 Object。下表左侧列出报错码、异常类型或字段异常现象，右侧给出对应的产生原因与修正方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ERR_INVALID_ARG_TYPE 且提示参数应为 object | 把字符串形式的 URL 直接传给了 urlToHttpOptions，它不接受字符串入参 | 先构造 new URL 再传入；若本来就要传普通对象则确保是非 null 对象 |
| TypeError：hasOwnProperty 不可调用 | 返回对象原型为 null，原型链上没有 Object.prototype 的方法 | 改用静态 Object.hasOwn 或 Object.keys 判断自有属性 |
| 用 port in opts 判断端口有效性得到 true | 普通对象分支恒带 port 键，值可能是 NaN、0 或空串；URL 默认端口反而省略该键 | 区分分支并用 Number.isInteger 加端口范围校验显式处理默认端口 |
| 日志 JSON 里 port 显示为 null 很困惑 | 普通对象分支的 NaN 端口被 JSON.stringify 序列化成了 null | 序列化前先用数值校验过滤 NaN，不要把 JSON 里的 null 当输入 port 回放 |
| 预设的自定义 auth 被 username 拼接覆盖 | 普通对象分支中 username 非空时会用 username 与 password 重写 auth 字段 | 传自定义 auth 前清掉残留 username 字段，并检查转换后的 auth 值 |
| JSON 日志泄露了明文 password 字段 | 普通对象保留输入额外自有键，输出同时带 auth 和原始 password 键 | 日志脱敏同时屏蔽 auth 与 password，生产日志避免整体序列化 options |
| 传入 path 没生效，请求仍走另一路径 | 普通对象分支强制用 pathname 加 search 覆盖输入的 path 字段 | 要改请求路径就改输入的 pathname 或 search，不要只改 path |
| 拿到结果里 hostname 没有 IPv6 方括号 | 转换器从 WHATWG URL 取的 hostname 本身就去掉了 IPv6 字面量方括号 | 需要拼 IPv6 文本时自行包方括号；直接透传 options 给 http.request 则无需改 |

## 普通对象分支转换表与协议准入边界

进阶脚本集中压力测试普通对象（duck-typing）分支与协议消费边界：验证空数组如何被当成普通对象接收、空对象转出 8 个键时各键的真实值、port 六种典型输入的精确类型与值对照、NaN 端口经 JSON 序列化的真实文本，以及 username/auth 覆盖和 path 覆盖优先级。随后对照 URL 分支与普通对象分支在同一组「无端口、无 hash」条件下的键差异，并用三组跨模块与跨协议组合验证 http.request 和 https.request 的前置协议拒绝，最后确认 structuredClone 对纯数据选项的原型归一化效果。

```javascript
import { urlToHttpOptions } from 'node:url';
import http from 'node:http';
import https from 'node:https';

const results = {};
const errors = {};

function record(key, fn) {
  try {
    const ok = fn() === true;
    results[key] = ok;
    if (!ok) errors[key] = 'returned false';
  } catch (e) {
    results[key] = false;
    errors[key] = e.name + ': ' + e.message;
  }
}

record('array_input_accepted_as_object', () => {
  const arrRes = urlToHttpOptions([]);
  return (
    typeof arrRes === 'object' &&
    Array.isArray(arrRes) === false &&
    Number.isNaN(arrRes.port) &&
    'port' in arrRes &&
    Object.getPrototypeOf(arrRes) === null
  );
});

record('plain_empty_obj_eight_keys', () => {
  const e = urlToHttpOptions({});
  const keys = Object.keys(e).sort().join(',');
  const sixUndef = ['hash', 'hostname', 'href', 'pathname', 'protocol', 'search'].every(k => e[k] === undefined && Object.hasOwn(e, k));
  return (
    keys === 'hash,hostname,href,path,pathname,port,protocol,search' &&
    e.path === '' &&
    typeof e.port === 'number' &&
    Number.isNaN(e.port) &&
    Object.hasOwn(e, 'port') &&
    'port' in e &&
    sixUndef &&
    Object.getPrototypeOf(e) === null
  );
});

record('plain_port_six_case_table', () => {
  const cases = [
    [{ port: undefined }, 'number', 'NaN'],
    [{ port: '' }, 'string', ''],
    [{ port: '8080' }, 'number', '8080'],
    [{ port: 'abc' }, 'number', 'NaN'],
    [{ port: 0 }, 'number', '0'],
    [{ port: null }, 'number', '0'],
  ];
  return cases.every(([inp, t, v]) => {
    const r = urlToHttpOptions(inp);
    const repr = Number.isNaN(r.port) ? 'NaN' : String(r.port);
    return typeof r.port === t && repr === v && Object.hasOwn(r, 'port');
  });
});

record('plain_nan_port_json_null', () => {
  const r = urlToHttpOptions({ port: 'abc', hostname: 'h' });
  const s = JSON.stringify(r);
  const parsed = JSON.parse(s);
  return (
    Number.isNaN(r.port) &&
    parsed.port === null &&
    s.includes('"port":null') &&
    !s.includes('NaN')
  );
});

record('plain_auth_override_keep_rules', () => {
  const a1 = urlToHttpOptions({ username: '', password: '', auth: 'old' });
  const a2 = urlToHttpOptions({ username: 'bob', password: '', auth: 'old' });
  const a3 = urlToHttpOptions({ auth: 'tok', hostname: 'h' });
  const a4 = urlToHttpOptions({ username: 'bob', password: 'pw', auth: 'old', hostname: 'h' });
  return (
    a1.auth === 'old' &&
    a2.auth === 'bob:' &&
    a3.auth === 'tok' &&
    a4.auth === 'bob:pw' &&
    a4.username === 'bob' &&
    a4.password === 'pw' &&
    Object.hasOwn(a4, 'password') &&
    Object.hasOwn(a4, 'username')
  );
});

record('plain_path_override_and_missing', () => {
  const over = urlToHttpOptions({ path: '/explicit_path', pathname: '/ignored_pn', search: '?ignored_s=1', hash: '#hh' });
  const missPn = urlToHttpOptions({ search: '?q=1' });
  const missS = urlToHttpOptions({ pathname: '/p', search: undefined });
  return (
    over.path === '/ignored_pn?ignored_s=1' &&
    over.pathname === '/ignored_pn' &&
    over.hash === '#hh' &&
    !over.path.includes('#hh') &&
    missPn.path === '?q=1' &&
    missS.path === '/p'
  );
});

record('plain_extra_keys_and_hasown', () => {
  const r = urlToHttpOptions({ pathname: '/dp', search: '?s=1', hash: '#h', extra: 7 });
  const safePort = Number.isInteger(r.port) && r.port > 0 && r.port <= 65535;
  let assignKeysOk = true;
  const copied = Object.assign({}, r);
  for (const k of Object.keys(r)) {
    if (!Object.hasOwn(copied, k)) assignKeysOk = false;
  }
  return (
    r.path === '/dp?s=1' &&
    r.extra === 7 &&
    r.hash === '#h' &&
    Number.isNaN(r.port) &&
    'port' in r &&
    Object.hasOwn(r, 'extra') &&
    Object.getPrototypeOf(r) === null &&
    typeof r.hasOwnProperty === 'undefined' &&
    assignKeysOk &&
    Object.getPrototypeOf(copied) === Object.prototype &&
    safePort === false
  );
});

record('url_branch_vs_plain_branch', () => {
  const urlNoPort = urlToHttpOptions(new URL('http://h.test/p'));
  const plainNoPort = urlToHttpOptions({ protocol: 'http:', hostname: 'h.test', pathname: '/p', search: '' });
  const urlAuth = urlToHttpOptions(new URL('http://user:pa%40ss@example.com/p'));
  return (
    !Object.hasOwn(urlNoPort, 'port') &&
    Object.hasOwn(plainNoPort, 'port') &&
    Number.isNaN(plainNoPort.port) &&
    urlNoPort.hash === '' &&
    plainNoPort.hash === undefined &&
    !Object.hasOwn(urlAuth, 'username') &&
    !Object.hasOwn(urlAuth, 'password') &&
    urlAuth.auth === 'user:pa@ss' &&
    Object.keys(urlAuth).sort().join(',') === 'auth,hash,hostname,href,path,pathname,protocol,search'
  );
});

record('protocol_mismatch_stub_untouched', () => {
  const checks = [];
  const triples = [
    [http, 'https://h.test/x'],
    [https, 'http://h.test/x'],
    [https, 'ftp://h.test/x'],
  ];
  for (const [mod, u] of triples) {
    let code = 'NO_THROW';
    let stubCalled = false;
    try {
      const req = mod.request({
        ...urlToHttpOptions(new URL(u)),
        createConnection: () => { stubCalled = true; throw new Error('NO_NET'); },
      });
      req.on('error', () => {});
      req.destroy();
    } catch (e) {
      code = e.code || e.name;
    }
    checks.push(code === 'ERR_INVALID_PROTOCOL' && stubCalled === false);
  }
  return checks.length === 3 && checks.every(Boolean);
});

record('structured_clone_normalizes_proto', () => {
  const u = urlToHttpOptions(new URL('http://user:pa%40ss@example.com:8080/a?b=1'));
  const cloned = structuredClone(u);
  return (
    Object.getPrototypeOf(u) === null &&
    Object.getPrototypeOf(cloned) === Object.prototype &&
    cloned.port === 8080 &&
    cloned.auth === 'user:pa@ss' &&
    cloned.path === '/a?b=1'
  );
});

const keys = Object.keys(results);
const bad = keys.filter(k => results[k] !== true);
if (bad.length > 0 || keys.length !== 10) {
  for (const k of bad) process.stderr.write('FAILED ' + k + ' ' + String(errors[k]) + '\n');
  process.exit(1);
}
process.stdout.write(keys.map(k => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
array_input_accepted_as_object=true
plain_empty_obj_eight_keys=true
plain_port_six_case_table=true
plain_nan_port_json_null=true
plain_auth_override_keep_rules=true
plain_path_override_and_missing=true
plain_extra_keys_and_hasown=true
url_branch_vs_plain_branch=true
protocol_mismatch_stub_untouched=true
structured_clone_normalizes_proto=true
```

`array_input_accepted_as_object=true` 与 `plain_empty_obj_eight_keys=true` 划清参数校验和提取分支的边界。类型校验只拒绝 null 与非对象原始值，数组 typeof 也是 object，因此空数组 [] 被放行进入普通对象分支：结果是普通 null 原型对象（Array.isArray 为 false），带 port 键且值为 NaN。空普通对象 {} 转出完整 8 个自有键，原型也是 null，但 path 为 `""` 空串、port 为 number 型 NaN，而 hash、hostname、href、pathname、protocol、search 六键虽都存在值却全是 undefined——与普通 URL 无端口时 port 省略、hash/search 为空串形成鲜明反差。

`plain_port_six_case_table=true` 锁死六种输入对照：undefined 转 number NaN；空串保留 string 空串（特例，不转 NaN）；字符串 8080 转 number 8080；非数字串 abc 转 number NaN；数字 0 保留 number 0（不因 falsy 丢弃）；null 转 number 0。我们按实测表归纳而不冒充引用内部源码行。`plain_nan_port_json_null=true` 再接上真实回放坑：port 为 NaN 时 `JSON.stringify` 输出文本里是 port 冒号 null（含该子串且不含 NaN 字样），parse 回来是 null；若把这份 JSON 回放给普通对象分支，null 又会按上表变成数字 0。一次日志序列化在导出回放链里能把非法端口洗成 0。

`plain_auth_override_keep_rules=true` 验证认证优先级：username 与 password 皆空时保留预置 auth 为 old；username 为 bob、password 空时 auth 被改为 `bob:`；只有预置 auth 与 hostname 时 auth 不变；username 与 password 分别 bob、pw 时预置 auth 被覆盖成 `bob:pw`。同时输出仍保留输入的 username 与 password 自有键（明文密码值原样在 password 键上）——URL 分支不会保留这两个键而普通对象分支会保留，日志脱敏漏掉 password 键就是真实泄密。

`plain_path_override_and_missing=true` 与 `plain_extra_keys_and_hasown=true` 验证 path 覆盖与额外键保留。输入显式给了 path 仍被 pathname 加 search 的结果覆盖；hash 输入保留在结果里但不拼进 path。缺字段拼接容错：只有 search 时 path 就是查询串，search 为 undefined 时 path 只有 pathname，不会拼出 undefined 字样。额外键 `extra` 为 7 原样保留，原型为 null 故实例无 hasOwnProperty 方法，改用 Object.hasOwn 正常；Object.assign 拷到空字面量得到普通原型副本且自有键齐全。`url_branch_vs_plain_branch=true` 直接并排：同是无端口路径，URL 分支无 port 键且 hash 为空串，普通对象分支 port 为 NaN 且 hash 值为 undefined；带凭证 URL 分支输出 8 键含解码 auth、不含 username/password 键。

`protocol_mismatch_stub_untouched=true` 把协议前置拒绝扩展到三组新组合：http.request 收 https: 选项、https.request 收 http: 选项、https.request 收 ftp: 选项，三者全部同步抛 ERR_INVALID_PROTOCOL 且 createConnection 抛错桩调用次数为 0。可见请求模块在建连前既拦截非自身协议白名单，也拦截客户端模块与目标协议不匹配（例如把 https 选项交给 http 模块）。桩一旦被调用就会置标志并抛错，断言同时检查 code 与 stubCalled 为 false，使「协议校验在 socket 之前」成为零网络的确定性证明。

`structured_clone_normalizes_proto=true` 给出规范化 null 原型对象的另一选择：对纯数据的 URL 转换结果调 structuredClone，克隆体原型恢复为 Object.prototype，port、解码 auth 与不含 hash 的 path 原样保留。适合交给只认普通对象原型的深比较或配置工具前使用。但它做深拷贝且不能克隆函数——若 options 里已附加自定义 createConnection 函数，应改用浅拷贝展开以保留函数引用，只对纯数据快照使用 structuredClone。

## 注意事项与适用边界

- urlToHttpOptions 只做字段结构转换，不校验协议是否为 http 或 https；对外部输入构造 URL 后先自行检查 protocol 白名单再调用转换和请求函数。
- 转换返回的对象原型为 null，调用实例上的 hasOwnProperty 会抛 TypeError；检查自有键统一用 Object.hasOwn，或用对象展开转成普通原型对象。
- 普通对象输入会保留 password 等额外自有键，且非空 username 会覆盖预设的 auth；日志脱敏必须同时处理 auth 与 password 两个字段。
- 普通对象分支的 port 为 NaN 时 JSON 序列化会变成 null；不要把含 NaN 的 options 先持久化再回放，应在转换后立即做数值与端口范围校验。

