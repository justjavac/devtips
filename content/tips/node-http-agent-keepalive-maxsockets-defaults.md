---
title: Node http.Agent 默认值：keepAlive 与池键计算
slug: node-http-agent-keepalive-maxsockets-defaults
summary: new Agent 默认不开 keepAlive 而全局单例开启，maxSockets 默认无限。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-25'
publishedAt: '2026-08-25'
tags:
- nodejs
- http
- agent
- keepalive
---

本文在 Node.js v26.13.1 上纯内存实测 node:http 与 node:https 的 Agent 默认配置、构造函数覆盖、getName 连接池分桶键计算与 destroy 生命周期边界，全程零网络连接、零 DNS 解析。

提到 HTTP 长连接，很多开发者听过「Node 19 起 Agent 默认开启 keepAlive」这句话，于是自己写代码时顺手 new 一个 http.Agent 挂到请求选项里，以为它会自动复用底层 TCP 连接。这句话其实只对了一半：Node 19 修改的是 http.globalAgent 和 https.globalAgent 这两个内置全局单例的默认 keepAlive 属性（本机实测它们精确为布尔 true），而 http.Agent 和 https.Agent 类构造函数的默认参数并没有跟着改成 true——你自己执行 new http.Agent() 或 new https.Agent() 显式创建出来的实例，keepAlive 属性精确是布尔 false！此外 https.Agent 虽然继承自 http.Agent（原型链上 https.Agent.prototype 是 http.Agent.prototype 的直接子对象，同时 Agent 体系继承自 EventEmitter），但 http 与 https 的全局单例是两个完全独立的对象实例，连接池绝不混用。如果不显式给手动 new 的 Agent 传 keepAlive 为 true 的选项，你写的「池化封装」实际上仍在每次请求后关闭连接。

除了 keepAlive，几个控制并发和空闲池容量的默认值也和不少老教程里背的数字对不上。在 Node v26.13.1 上，无论是手动 new 出来的新 Agent 还是全局单例，maxSockets 和 maxTotalSockets 默认都精确等于数值 Infinity（无穷大、不限制），早已不是早年资料里写的每个主机默认 5 个连接。其中 maxSockets 管的是「每个目标分桶最多多少个 socket」，maxTotalSockets 管的是「整个 Agent 跨所有主机加起来最多多少个 socket」，两者维度不同但默认都不封顶。调度策略 scheduling 默认是字符串 lifo（后进先出，优先复用刚归还的最近空闲 socket），允许保留在空闲池里的 maxFreeSockets 默认是整数 256，而 keepAliveMsecs 默认是整数 1000 毫秒——注意最后这个是 TCP 层保活探测包的初始间隔设置，跟 HTTP 层长连接开关 keepAlive 不在同一个网络层级。生产服务想防止把下游服务瞬间打满，必须自己显式给 maxSockets 或 maxTotalSockets 设有限数值上限，不能靠默认值兜底。

连接池内部按什么规则决定「哪条空闲 socket 能拿出来给新请求用」？答案在 agent.getName(options) 算出的池分桶键字符串上。对 http.Agent 来说，getName 按「主机:端口:本地源地址」拼字符串：只传主机和端口 80 时返回值精确是带末尾冒号的 example.test:80:，传了 localAddress 则填进最后一段。这里有两个实测出来的小陷阱：getName 本身不会在你省略 port 时自动补 defaultPort 80（只传 host 时返回的是中间空一段的形式），而且它读取的是 options.host 而不是 options.hostname——只传 hostname 不传 host 时键里主机段会回退成 localhost 字符串（纯字符串拼接，不触发任何域名解析）。https.Agent 重写了 getName，会在 host 和 port 后面追加一长串 TLS 相关选项槽位，默认配置下拼出的键按冒号切分恰好有 31 段，本机源地址在第 2 段、SNI servername 在第 10 段。最后一条反直觉事实是：Agent 实例上根本没有 .destroyed 属性——调用 destroy() 之前、之后甚至原型链上都不存在这个键，destroy() 本身返回 undefined；想跟踪连接池是否已关闭，必须在自己的包装类里维护 closed 标志。本文全部测试只实例化纯内存配置对象、读属性、调用纯字符串计算的 getName、做空池 destroy 和池键数为 0 的检查，绝不发起任何 HTTP 请求或创建任何 socket。

## 操作与核心参数

下面这段核心代码在 Node.js v26.13.1 下保存为 .mjs 直接运行即可。它只创建纯内存配置对象并读取实例属性、调用纯字符串计算的 getName 方法以及做空连接池上的 destroy 清理，绝不调用任何发起 HTTP 请求或创建 socket 的方法，域名只使用保留测试字符串 example.test 做拼接计算。

代码先对照手动 new 实例与全局单例的 keepAlive 布尔值、四个默认上限与调度属性、协议默认端口与带冒号的协议字符串，再展示显式构造选项覆盖后的读回值、三个不同参数组合下的 getName 精确池键与池内键数仍为 0 的自证，最后验证非法 scheduling 的错误码和 destroy 前后 destroyed 属性均不存在。整段输出固定为 8 行纯 ASCII 文本，退出码为 0 且 stderr 为空。

```javascript
import http from 'node:http';
import https from 'node:https';

const freshHttp = new http.Agent();
const freshHttps = new https.Agent();
console.log('keepalive_new_vs_global', [freshHttp.keepAlive, freshHttps.keepAlive, http.globalAgent.keepAlive, https.globalAgent.keepAlive].join(','));
console.log('lifo_and_limits', [freshHttp.scheduling, String(freshHttp.maxSockets), String(freshHttp.maxTotalSockets), freshHttp.maxFreeSockets, freshHttp.keepAliveMsecs].join(','));
console.log('port_proto', freshHttp.defaultPort, freshHttp.protocol, freshHttps.defaultPort, freshHttps.protocol);

const a = new http.Agent({ keepAlive: true, maxSockets: 7, scheduling: 'fifo' });
console.log('override_readback', a.keepAlive, a.maxSockets, a.scheduling, a.maxFreeSockets);

const k1 = a.getName({ host: 'example.test', port: 80 });
const k2 = a.getName({ host: 'example.test', port: 8080 });
const k3 = a.getName({ host: 'example.test', port: 80, localAddress: '127.0.0.1' });
console.log('pool_keys', k1, k2, k3);
console.log('pools_still_empty', Object.keys(a.sockets).length, Object.keys(a.freeSockets).length);

try {
  new http.Agent({ scheduling: 'bad-mode' });
} catch (e) {
  console.log('bad_scheduling_code', e.code);
}

const b4 = 'destroyed' in a;
const ret = a.destroy();
console.log('destroy_check', b4, String(ret), 'destroyed' in a);

freshHttp.destroy();
freshHttps.destroy();
```

| 实测行为与边界说明 | 默认值与合法取值 | 实测行为与边界说明 |
|---|---|---|
| `keepAlive` 长连接复用布尔开关选项 | `new Agent()` 默认 `false`；`globalAgent` 默认 `true` | 手动 new 实例必须显式传 `keepAlive` 布尔选项开启；类型应保持布尔值 |
| `scheduling` 空闲连接调度策略名称 | 默认 `'lifo'`，合法值为 `'lifo'` 与 `'fifo'` | 区分大小写：传 `'not-a-real-scheduling'` 或大写 `'LIFO'` 构造时抛 `ERR_INVALID_ARG_VALUE` |
| `maxSockets` 与 `maxTotalSockets` 并发上限 | 两者默认均为数值 `Infinity`（每桶与全池都不封顶） | `maxSockets` 管单个目标池桶并发，`maxTotalSockets` 管全实例总并发；生产需显式设有限上限 |
| `maxFreeSockets` 空闲池上限 | 默认整数 `256`，超过后多余空闲连接被关闭 | 允许驻留空闲池的最大 socket 数，不等于最大并发请求数 |
| `keepAliveMsecs` TCP 保活间隔 | 默认整数 `1000` 毫秒（即 1 秒时长） | 属于 TCP keep-alive 探测包间隔参数，与 HTTP 长连接开关 `keepAlive` 不是同一概念 |
| `defaultPort` 与 `protocol` | http 为 `80` 与 `http:`；https 为 `443` 与 `https:` | 协议字符串末尾带英文冒号，与 `URL.protocol` 格式一致 |
| `agent.getName(options)` 池键方法 | 纯字符串拼接计算，不建 socket、不发请求 | http 键形如 `host:port:localAddress`；https 键追加 TLS 选项槽共 31 段 |
| `agent.destroy()` 清理方法 | 销毁池内管理的 socket 并清理队列，返回 `undefined` | 调用前后实例均无 `destroyed` 属性；空池重复调用安全不报错 |

## 自建长连接池封装与优雅停机状态管理场景

假设你在写一个 Node.js 后端服务的下游 HTTP 客户端封装模块：项目里希望针对特定的内部下游服务做受控的长连接复用，不跟进程里其他无关 HTTP 调用共享 http.globalAgent 的连接池；同时运维同学提出明确的容量要求——同一个下游主机最多并发保持有限条连接（比如 50 条）、整个客户端实例所有下游加起来最多 200 条、空闲连接最多保留 32 条，并且服务收到停机信号时要能干净地关闭池内连接、拒绝后续新请求。这个场景几乎把 Agent 的默认值陷阱全踩了一遍，特别适合用「显式配置加自有生命周期包装」来落地。

第一层是显式覆盖所有关键配置，绝不靠默认值猜行为。因为 `new http.Agent()` 默认 keepAlive 是 false，你的池化构造函数里必须显式传 keepAlive 为 true 的布尔值；又因为 maxSockets 和 maxTotalSockets 默认都是 Infinity，生产限流必须显式传数值上限（例如 `maxSockets` 设 50、`maxTotalSockets` 设 200、`maxFreeSockets` 设 32），调度策略根据业务选择：默认 `lifo` 倾向优先复用最近刚用过的热连接、让冷连接自然超时回收，连接池利用率通常更友好；只有当你希望公平轮询空闲连接时才显式改成 `'fifo'`。写选项对象时还要注意 `agent.options` 反射袋与实例属性的关系：构造时显式传进 `options` 的键（包括你自己加的自定义标签字段如 `customTag`）会保存在 `agent.options` 上供子类或包装器读取；但默认 `new http.Agent()` 不传 `keepAlive` 时，`agent.options.keepAlive` 是 `undefined` 而实例 `agent.keepAlive` 是 `false`——要读「生效后的配置」请读实例本身的属性（如 `agent.keepAlive`、`agent.maxSockets`），不要只读 `agent.options` 误以为没写就是 undefined 以外的值。另外选项里的布尔开关务必传真正的布尔 `true` 或 `false`，养成严格布尔类型习惯。

第二层是理解连接池分桶键 getName，避免把不该复用的连接混在一起。HTTP Agent 内部的空闲池 `freeSockets` 和使用中池 `sockets` 是按 getName(options) 返回的字符串做键来分桶的：键完全相同的请求才会去看同一个桶里有没有可复用空闲 socket，键不同就各走各的桶。本篇实测 http 键由 `host:port:localAddress` 三段拼成——同一台服务器 80 端口和 8080 端口键不同；同一主机同一端口但如果请求指定了不同本机源地址 `localAddress`（例如多网卡服务器上分别绑定 127.0.0.1 与其他本机出口地址），键也会不同，防止把绑定了源地址 A 建好的 socket 错发给要求从源地址 B 发出的请求复用。HTTPS 的 getName 键更长，除了主机、端口、`localAddress` 外还拼入了 TLS 配置槽位：实测 SNI `servername` 落在切分后的第 10 段，本地源地址在第 2 段——这意味着不同 `servername` 的 TLS 连接会被分到不同桶，避免 SNI 或证书配置不同导致的串线。给子类或封装层自定义 getName 逻辑时，一是牢记它应当是纯字符串计算（不要在里面做网络或文件 I/O），二是如果你给请求传入的是 `hostname` 而自定义 getName 或默认实现依赖 `host`，要先确认字段名对齐，本篇实测默认 http getName 只读 `host`、缺失时回退 `'localhost'` 字符串。

第三层是用自己的 closed 标志管理停机，别去判 agent.destroyed。实测 `Agent` 实例从创建到 `destroy()` 之后都没有 `destroyed` 属性（用 `in` 检查原型链也不存在），`destroy()` 返回 `undefined` 而且在空池上重复调用两次都安全返回 `undefined`。如果你写 `if (!agent.destroyed)` 判断「Agent 还能不能用」，因为 `agent.destroyed` 永远是 `undefined`（falsy），取反后恒为 `true`，这行判断形同虚设。正确做法像进阶脚本的 `Pool` 与 `GuardedPool` 包装类那样：构造时设 `this.closed = false` 持有自己的 `agent` 实例，`close()` 里先判断 `!this.closed` 才调用 `this.agent.destroy()` 并把 `this.closed` 置为 `true`（重复调用幂等），对外提供业务方法时先检查 `this.closed` 为真就抛出明确错误（例如固定消息 POOL_CLOSED）拒绝继续把请求交给已销毁的池。最后还有两条工程纪律：库代码或业务模块绝不要顺手调用 `http.globalAgent.destroy()` 或 `https.globalAgent.destroy()`，那会波及同一进程里所有使用默认全局 Agent 的其他请求；要清理就只清理你自己创建并持有的 Agent 实例。本篇所有脚本在结束时会销毁自己 new 出来的临时 Agent 实例，而全局单例从头到尾只读属性、不销毁也不建连。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';

const check = (fn) => {
  try {
    return fn() === true;
  } catch {
    return false;
  }
};

const sharedPoolDefaults = (a) =>
  a.scheduling === 'lifo' &&
  a.maxSockets === Infinity &&
  a.maxTotalSockets === Infinity &&
  a.maxFreeSockets === 256 &&
  Number.isInteger(a.maxFreeSockets) &&
  a.keepAliveMsecs === 1000 &&
  Number.isInteger(a.keepAliveMsecs);

const poolsEmpty = (a) =>
  a.freeSockets !== null &&
  a.sockets !== null &&
  a.requests !== null &&
  typeof a.freeSockets === 'object' &&
  typeof a.sockets === 'object' &&
  typeof a.requests === 'object' &&
  Object.keys(a.freeSockets).length === 0 &&
  Object.keys(a.sockets).length === 0 &&
  Object.keys(a.requests).length === 0;

const freshHttp = new http.Agent();
const freshHttps = new https.Agent();
const gh = http.globalAgent;
const ghs = https.globalAgent;

const r1 = check(() => {
  const a = new http.Agent();
  const b = new https.Agent();
  const ok =
    typeof http.Agent === 'function' &&
    typeof https.Agent === 'function' &&
    https.Agent.prototype instanceof http.Agent &&
    Object.getPrototypeOf(https.Agent.prototype) === http.Agent.prototype &&
    gh instanceof http.Agent &&
    ghs instanceof https.Agent &&
    ghs instanceof http.Agent &&
    gh !== ghs;
  a.destroy();
  b.destroy();
  return ok;
});

const r2 = check(() => {
  const a = new http.Agent();
  const b = new https.Agent();
  const ok =
    a.keepAlive === false &&
    b.keepAlive === false &&
    gh.keepAlive === true &&
    ghs.keepAlive === true &&
    typeof a.keepAlive === 'boolean' &&
    typeof gh.keepAlive === 'boolean';
  a.destroy();
  b.destroy();
  return ok;
});

const r3 = check(() =>
  [freshHttp, freshHttps, gh, ghs].every(sharedPoolDefaults) &&
  http.Agent.prototype instanceof EventEmitter &&
  Object.getPrototypeOf(http.Agent.prototype) === EventEmitter.prototype
);

const r4 = check(() =>
  freshHttp.defaultPort === 80 && freshHttp.protocol === 'http:' &&
  gh.defaultPort === 80 && gh.protocol === 'http:' &&
  freshHttps.defaultPort === 443 && freshHttps.protocol === 'https:' &&
  ghs.defaultPort === 443 && ghs.protocol === 'https:'
);

const r5 = check(() =>
  poolsEmpty(freshHttp) &&
  poolsEmpty(freshHttps) &&
  poolsEmpty(gh) &&
  poolsEmpty(ghs) &&
  typeof freshHttp.getName === 'function' &&
  typeof freshHttp.addRequest === 'function' &&
  typeof freshHttp.createSocket === 'function' &&
  typeof freshHttps.getName === 'function'
);

const r6 = check(() => {
  const a = new http.Agent({ keepAlive: true, maxSockets: 7, maxFreeSockets: 3, scheduling: 'fifo', keepAliveMsecs: 2500 });
  const ctag = new http.Agent({ customTag: 'dt_tag_9' });
  const kf = new http.Agent({ keepAlive: false });
  const kt = new http.Agent({ keepAlive: true });
  const sl = new http.Agent({ scheduling: 'lifo' });
  const sf = new http.Agent({ scheduling: 'fifo' });
  const hs = new https.Agent({ keepAlive: true });
  const ok =
    a.keepAlive === true &&
    a.maxSockets === 7 &&
    a.maxFreeSockets === 3 &&
    a.scheduling === 'fifo' &&
    a.keepAliveMsecs === 2500 &&
    a.maxTotalSockets === Infinity &&
    a.options.keepAlive === true &&
    a.options.maxSockets === 7 &&
    a.options.scheduling === 'fifo' &&
    a.options.keepAliveMsecs === 2500 &&
    ctag.options.customTag === 'dt_tag_9' &&
    kf.keepAlive === false &&
    kt.keepAlive === true &&
    sl.scheduling === 'lifo' &&
    sf.scheduling === 'fifo' &&
    hs.keepAlive === true &&
    hs.defaultPort === 443;
  for (const x of [a, ctag, kf, kt, sl, sf, hs]) x.destroy();
  return ok;
});

const r7 = check(() => {
  const a = new http.Agent({ keepAlive: true, maxSockets: 7 });
  const k1 = a.getName({ host: 'example.test', port: 80 });
  const k1b = a.getName({ host: 'example.test', port: 80 });
  const k2 = a.getName({ host: 'example.test', port: 8080 });
  const k3 = a.getName({ host: 'example.test', port: 80, localAddress: '127.0.0.1' });
  const ok =
    k1 === 'example.test:80:' &&
    k2 === 'example.test:8080:' &&
    k3 === 'example.test:80:127.0.0.1' &&
    k1 === k1b &&
    k1 !== k2 &&
    k1 !== k3 &&
    poolsEmpty(a);
  a.destroy();
  return ok;
});

const r8 = check(() => {
  let c1 = null;
  let c2 = null;
  try {
    new http.Agent({ scheduling: 'not-a-real-scheduling' });
  } catch (e) {
    c1 = e;
  }
  try {
    new http.Agent({ scheduling: 'LIFO' });
  } catch (e) {
    c2 = e;
  }
  return (
    c1 !== null && c1.code === 'ERR_INVALID_ARG_VALUE' && c1.name === 'TypeError' &&
    c2 !== null && c2.code === 'ERR_INVALID_ARG_VALUE'
  );
});

const r9 = check(() => {
  const d = new http.Agent({ keepAlive: true });
  const dh = new https.Agent();
  const before = !('destroyed' in d) && typeof d.destroyed === 'undefined' && !('destroyed' in dh);
  const ret1 = d.destroy();
  const ret2 = dh.destroy();
  const after = !('destroyed' in d) && !('destroyed' in dh) && poolsEmpty(d) && poolsEmpty(dh);
  return before && ret1 === undefined && ret2 === undefined && after;
});

const r10 = check(() =>
  poolsEmpty(gh) && poolsEmpty(ghs) && poolsEmpty(freshHttp) && poolsEmpty(freshHttps)
);

freshHttp.destroy();
freshHttps.destroy();

const results = [
  ['agent_exports_and_proto_chain', r1],
  ['keepalive_matrix_fresh_false_global_true', r2],
  ['shared_defaults_lifo_and_limits', r3],
  ['default_port_and_protocol_exact', r4],
  ['initial_pools_empty_and_method_types', r5],
  ['override_options_and_options_bag', r6],
  ['getname_http_keys_and_pool_still_empty', r7],
  ['bad_scheduling_throws_err_invalid_arg_value', r8],
  ['destroy_empty_returns_undefined_no_destroyed_prop', r9],
  ['all_agent_pools_still_zero_keys', r10],
];

if (results.length !== 10 || results.some(([, v]) => v !== true)) {
  throw new Error('check failed: ' + results.filter(([, v]) => !v).map(([k]) => k).join(','));
}
for (const [k, v] of results) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
agent_exports_and_proto_chain=true
keepalive_matrix_fresh_false_global_true=true
shared_defaults_lifo_and_limits=true
default_port_and_protocol_exact=true
initial_pools_empty_and_method_types=true
override_options_and_options_bag=true
getname_http_keys_and_pool_still_empty=true
bad_scheduling_throws_err_invalid_arg_value=true
destroy_empty_returns_undefined_no_destroyed_prop=true
all_agent_pools_still_zero_keys=true
```

![Node http.Agent 默认值：keepAlive 与池键计算 终端实测输出截图](/images/node-http-agent-keepalive-maxsockets-defaults-output.png)

basic 脚本把全部检查包在一个捕获异常的辅助函数里，只有函数严格返回布尔 `true` 才计为通过；整个过程只执行 new Agent 配置对象、属性读取、getName 字符串计算以及对自己创建的实例调用空池 destroy，绝不调用 `http.get`、`http.request` 或 `agent.addRequest`，也不调用 `agent.createSocket` 创建任何连接。脚本末尾还统一销毁了所有由本脚本创建的临时 Agent，避免遗留句柄。第 1 行 `agent_exports_and_proto_chain=true` 先确认类导出与原型继承关系：`typeof http.Agent` 和 `typeof https.Agent` 都是字符串 `function`；`https.Agent.prototype instanceof http.Agent` 为真且 `Object.getPrototypeOf(https.Agent.prototype)` 精确等于 `http.Agent.prototype`（HTTPS Agent 直接继承 HTTP Agent）；`http.globalAgent` 是 `http.Agent` 的实例，`https.globalAgent` 同时是 `https.Agent` 和 `http.Agent` 的实例（沿原型链向上都是），而 `http.globalAgent !== https.globalAgent` 证明两个协议的全局单例是两个互不共享池子的独立实例。脚本还顺带确认了 `http.Agent.prototype` 的直接原型是 Node `EventEmitter.prototype`（`instanceof EventEmitter` 为真），所以 Agent 实例具备事件发射器的底层能力。

第 2 行 `keepalive_matrix_fresh_false_global_true=true` 直接钉死全文最重要的反直觉结论。脚本同时对比四个对象：手动新建的 `http.Agent` 与 `https.Agent` 实例，以及 `http.globalAgent` 与 `https.globalAgent` 两个全局单例。结果四个 `keepAlive` 属性的值按顺序精确是 `false`、布尔 `false`、`true`、布尔 `true`——前两个手动 new 实例都是严格布尔 `false`，后两个全局单例都是严格布尔 `true`，且四个值 `typeof` 全是 `boolean`。这就是 Node 19 把全局默认单例改为长连接后留下的「半真半假传闻」源头：走默认全局 Agent 的普通 `http.get` 确实默认复用连接，但你自己 new 出来的 Agent 默认不复用，必须像第 6 行覆盖测试那样显式传 `keepAlive` 为真的选项才会打开。

第 3、4、5 三行 `shared_defaults_lifo_and_limits=true`、`default_port_and_protocol_exact=true` 与 `initial_pools_empty_and_method_types=true` 核对四个实例共享的其余默认参数与初始池状态。脚本用一个统一的属性谓词同时检查手动新建 http/https 和两个全局单例：四者的 `scheduling` 全部精确等于字符串 `'lifo'`；`maxSockets` 与 `maxTotalSockets` 全部用严格相等 `=== Infinity` 判定为数值无穷大（不是字符串）；`maxFreeSockets` 全部精确等于整数 256 且通过 `Number.isInteger` 检查；`keepAliveMsecs` 全部精确等于整数 1000 且为整数类型。端口和协议字符串则按协议各自固定：HTTP 的新实例与全局实例 `defaultPort` 都是数值 80、`protocol` 精确为带冒号的 `'http:'`；HTTPS 的则是数值 443 和 `'https:'`——如果代码里拿 `agent.protocol === 'http'` 去比较不带冒号的字符串会永远判否。初始池状态方面，四个对象的 `freeSockets`（空闲连接表）、`sockets`（活跃连接表）、`requests`（排队请求表）都是非空对象类型且 `Object.keys(...).length` 全部为 0，证明连接池创建后不会预先建立任何 socket，而是按需惰性建连。方法存在性只检查类型不调用：`getName`、`addRequest`、`createSocket` 的 `typeof` 都是 `'function'`。

第 6 行 `override_options_and_options_bag=true` 验证构造函数选项覆盖、`options` 选项袋反射与自定义字段保留。用包含 `keepAlive` 真值、`maxSockets` 7、`maxFreeSockets` 3、`scheduling` 为 `'fifo'`、`keepAliveMsecs` 为 2500 的选项对象构造实例后，实例上对应的五个属性读回值精确等于传入值，而没传的 `maxTotalSockets` 仍保持默认 `Infinity`；`agent.options` 上的 `keepAlive`、`maxSockets`、`scheduling`、`keepAliveMsecs` 也同步反映了构造传入值。只传 `customTag` 为 `'dt_tag_9'` 构造时，`agent.options.customTag` 精确读回 `'dt_tag_9'`——`options` 袋不会过滤掉它不认识的自定义字段，方便子类传递自有参数。显式传布尔 `false` 与 `true` 分别得到 `.keepAlive` 严格等于 `false` 与 `true`，显式传 `'lifo'` 与 `'fifo'` 分别得到对应调度字符串，`https.Agent` 传 `keepAlive` 为真后 `.keepAlive` 为 `true` 且 `defaultPort` 仍是 443。

第 7 行 `getname_http_keys_and_pool_still_empty=true` 验证 http 池分桶键的精确字符串与纯函数特性。在参数 `{ host: 'example.test', port: 80 }` 下 `getName` 返回精确 `'example.test:80:'`（末尾那个冒号是因为第三段 `localAddress` 为空留下的分隔符）；端口改成 8080 返回精确 `'example.test:8080:'`；同 80 端口加上 `localAddress` 为 `'127.0.0.1'` 后返回精确 `'example.test:80:127.0.0.1'`。脚本同时断言同参数再调一次结果完全相等、不同端口键不相等、同端口不同 `localAddress` 键也不相等；最关键的安全兜底是在做完这些 getName 调用之后再次检查该实例的 `sockets`、`freeSockets` 和 `requests` 三个池映射键数仍全部为 0（`poolsEmpty(a)` 为真），证明 `getName` 真的只是纯内存字符串计算，没有偷偷向虚构域名 `'example.test'` 发起连接或建 socket。

第 8、9、10 三行 `bad_scheduling_throws_err_invalid_arg_value=true`、`destroy_empty_returns_undefined_no_destroyed_prop=true` 与 `all_agent_pools_still_zero_keys=true` 把参数校验和生命周期边界收严。分别传非法调度字符串 `'not-a-real-scheduling'` 和全大写 `'LIFO'` 调用构造函数，两者都在构造阶段同步抛异常，捕获对象的 `.code` 精确为 `'ERR_INVALID_ARG_VALUE'`，且前一个错误的 `.name` 精确是 `'TypeError'`——取值校验在 new 的时候当场执行，不会拖到发请求阶段才报。生命周期方面，脚本对新建 http 和 https 空池实例在 destroy 前后分别检查 `'destroyed' in d` 与 `typeof d.destroyed`：调用前不存在该键、属性值类型为 `'undefined'`，调用 `destroy()` 返回值精确为 `undefined`，调用后 `'destroyed' in d` 依然为假且池映射依然全空。第 10 行最后再次检查两个全局单例与两个初始本地 Agent 的三个池对象键数全为 0——全文结束后没有任何一个池子新增过键，从数据层面证明本测试从头到尾零网络连接。

## 常见报错与排查对照

下表汇总在 Node.js 中配置 `http.Agent` / `https.Agent`、阅读连接池默认值以及封装关闭逻辑时的高频误区与对应修正方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 手动 new Agent 后连接没复用 | `new http.Agent()` 构造函数默认 keepAlive 仍为 false，仅全局单例默认为 true | 构造时显式传 `keepAlive: true` 布尔选项，不要依赖全局默认值改动传闻 |
| 并发连接数远超预期导致打满下游服务 | `maxSockets` 与 `maxTotalSockets` 在 Node 26 默认都是 Infinity 不限并发 | 按下游容量显式设置 `maxSockets` 和 `maxTotalSockets` 数值上限 |
| 协议判断写成 `protocol` 等于 http | `Agent.protocol` 是带英文冒号的 `'http:'` 或 `'https:'` 而非裸协议名 | 与 `'http:'` 或 `'https:'`（带冒号形式）比较，或直接读 `defaultPort` |
| 传 `hostname` 给 `getName` 池键不对 | 基础 http `getName` 拼接读取的是 `options.host`，缺失时回退 localhost | 给 `getName` 传参确保提供 `host` 字段，或显式覆盖自定义分桶逻辑 |
| 以为省略 `port` 时 `getName` 自动补 80 | 实测 `getName` 直接格式化传入 `port`，省略时端口段为空字符串 | 调用前把端口解析成明确数值再传入 `getName`，不要依赖内部补默认端口 |
| 非法调度值 `scheduling` 运行期才炸 | 误写大写 `'LIFO'` 或非合法字符串，构造阶段同步抛错 | 只用小写 `'lifo'` 或 `'fifo'`，捕获错误码 `ERR_INVALID_ARG_VALUE` |
| 用 `!agent.destroyed` 判断池已关闭 | `Agent` 无 `destroyed` 属性恒为 undefined，取反后条件永远为真 | 在自有包装类维护 `closed` 布尔标志，`close()` 置真并在业务入口拦截 |
| 业务库销毁了全局默认 Agent | 库内直接对 `http.globalAgent` 调 `destroy()` 波及全进程其他请求 | 只对自己 `new` 出来并持有的 Agent 实例调 `destroy()`，全局单例只读 |

## https 池键分段布局、选项袋差异与包装护栏进阶

进阶脚本聚焦五个更深入但同样纯内存的侧面：http `getName` 在省略端口、只传 `hostname` 或混入 `protocol` 时的精确回退字符串；https `getName` 切分成 31 段后的槽位分布与 `servername`、`localAddress` 所在下标；`keepAlive` 开关是否参与池键计算；子类 `super` 选项合并与默认 `options` 袋里到底有什么；以及双次 `destroy()` 幂等性、自有 `closed` 包装和拒绝关闭后调用的 `poolName` 护栏。

```javascript
import http from 'node:http';
import https from 'node:https';

const check = (fn) => {
  try {
    return fn() === true;
  } catch {
    return false;
  }
};

const poolsEmpty = (a) =>
  Object.keys(a.sockets).length === 0 &&
  Object.keys(a.freeSockets).length === 0 &&
  Object.keys(a.requests).length === 0;

const aHttp = new http.Agent({ keepAlive: true, maxSockets: 7 });
const hAgent = new https.Agent();

const r1 = check(() => {
  const noPort = aHttp.getName({ host: 'example.test' });
  const withProto = aHttp.getName({ host: 'example.test', port: 80, protocol: 'http:' });
  const onlyHostname = aHttp.getName({ hostname: 'example.test', port: 80 });
  const hostWins = aHttp.getName({ host: 'h1.example.test', hostname: 'example.test', port: 80 });
  return (
    noPort === 'example.test::' &&
    withProto === 'example.test:80:' &&
    onlyHostname === 'localhost:80:' &&
    hostWins === 'h1.example.test:80:' &&
    poolsEmpty(aHttp)
  );
});

const r2 = check(() => {
  const hk1 = hAgent.getName({ host: 'example.test', port: 443 });
  const hk2 = hAgent.getName({ host: 'example.test', port: 8443 });
  const httpKey443 = aHttp.getName({ host: 'example.test', port: 443 });
  return (
    hk1 === 'example.test:443' + ':'.repeat(29) &&
    hk1.length === 45 &&
    hk1.split(':').length === 31 &&
    hk1.split(':')[0] === 'example.test' &&
    hk1.split(':')[1] === '443' &&
    hk2 !== hk1 &&
    hk1 !== httpKey443 &&
    poolsEmpty(hAgent)
  );
});

const r3 = check(() => {
  const hk1 = hAgent.getName({ host: 'example.test', port: 443 });
  const hk3 = hAgent.getName({ host: 'example.test', port: 443, servername: 'sni.example.test' });
  const hk4 = hAgent.getName({ host: 'example.test', port: 443, localAddress: '127.0.0.1' });
  return (
    hk3.split(':').length === 31 &&
    hk3.split(':')[10] === 'sni.example.test' &&
    hk3.split(':')[2] === '' &&
    hk4.split(':')[2] === '127.0.0.1' &&
    hk4.split(':')[10] === '' &&
    hk3 !== hk1 &&
    hk4 !== hk1 &&
    poolsEmpty(hAgent)
  );
});

const r4 = check(() => {
  const ka0 = new http.Agent({ keepAlive: false });
  const ka1 = new http.Agent({ keepAlive: true });
  const opts = { host: 'example.test', port: 80 };
  const ok =
    ka0.getName(opts) === ka1.getName(opts) &&
    aHttp.getName({ host: 'other.example.test', port: 80 }) === 'other.example.test:80:' &&
    aHttp.getName(opts) !== aHttp.getName({ host: 'other.example.test', port: 80 }) &&
    poolsEmpty(ka0) && poolsEmpty(ka1) && poolsEmpty(aHttp);
  ka0.destroy();
  ka1.destroy();
  return ok;
});

const r5 = check(() => {
  class TaggedAgent extends http.Agent {
    constructor(tag, opts = {}) {
      super({ ...opts, customTag: tag });
      this.tag = tag;
    }
  }
  const sub = new TaggedAgent('pool_a', { keepAlive: true, maxSockets: 5 });
  const fresh = new http.Agent();
  const ok =
    sub instanceof http.Agent &&
    sub instanceof TaggedAgent &&
    sub.tag === 'pool_a' &&
    sub.options.customTag === 'pool_a' &&
    sub.options.keepAlive === true &&
    sub.keepAlive === true &&
    sub.maxSockets === 5 &&
    sub.protocol === 'http:' &&
    sub.defaultPort === 80 &&
    sub.getName({ host: 'example.test', port: 80 }) === 'example.test:80:' &&
    fresh.options.keepAlive === undefined &&
    fresh.options.noDelay === true &&
    fresh.options.path === null &&
    poolsEmpty(sub) && poolsEmpty(fresh);
  sub.destroy();
  fresh.destroy();
  return ok;
});

const r6 = check(() => {
  const d = new http.Agent({ keepAlive: true, maxSockets: 3 });
  const dh = new https.Agent();
  const beforeProto = !('destroyed' in Object.getPrototypeOf(d));
  const r1 = d.destroy();
  const r2 = d.destroy();
  const rh1 = dh.destroy();
  const rh2 = dh.destroy();
  return (
    beforeProto &&
    r1 === undefined && r2 === undefined &&
    rh1 === undefined && rh2 === undefined &&
    !('destroyed' in d) && !('destroyed' in dh) &&
    poolsEmpty(d) && poolsEmpty(dh)
  );
});

const r7 = check(() => {
  class Pool {
    constructor(opts = {}) {
      this.closed = false;
      this.agent = new http.Agent({ keepAlive: true, ...opts });
    }
    close() {
      if (!this.closed) {
        this.agent.destroy();
        this.closed = true;
      }
      return this.closed;
    }
    assertOpen() {
      return !this.closed;
    }
  }
  const p = new Pool({ maxSockets: 4 });
  const s0 = p.closed === false && p.assertOpen() === true && p.agent.maxSockets === 4 && p.agent.keepAlive === true;
  const r1 = p.close();
  const s1 = p.closed === true && p.assertOpen() === false;
  const r2 = p.close();
  const stillNoProp = !('destroyed' in p.agent) && poolsEmpty(p.agent);
  return s0 && r1 === true && s1 && r2 === true && stillNoProp;
});

const r8 = check(() => {
  class GuardedPool {
    constructor() {
      this.closed = false;
      this.agent = new http.Agent({ keepAlive: true });
    }
    poolName(opts) {
      if (this.closed) {
        throw new Error('POOL_CLOSED');
      }
      return this.agent.getName(opts);
    }
    close() {
      if (!this.closed) {
        this.agent.destroy();
        this.closed = true;
      }
    }
  }
  const gp = new GuardedPool();
  const beforeOk = gp.poolName({ host: 'example.test', port: 80 }) === 'example.test:80:';
  gp.close();
  let caught = '';
  try {
    gp.poolName({ host: 'example.test', port: 80 });
  } catch (e) {
    caught = e.message;
  }
  return beforeOk && caught === 'POOL_CLOSED' && poolsEmpty(gp.agent);
});

const r9 = check(() => {
  const a = new http.Agent({ keepAlive: true, keepAliveMsecs: 5000, maxFreeSockets: 10, maxSockets: 20, maxTotalSockets: 50, scheduling: 'fifo' });
  const b = new https.Agent({ maxSockets: 12, maxFreeSockets: 4 });
  const ok =
    a.keepAliveMsecs === 5000 &&
    a.maxFreeSockets === 10 &&
    a.maxSockets === 20 &&
    a.maxTotalSockets === 50 &&
    a.scheduling === 'fifo' &&
    a.defaultPort === 80 &&
    a.protocol === 'http:' &&
    b.keepAlive === false &&
    b.maxTotalSockets === Infinity &&
    b.keepAliveMsecs === 1000 &&
    b.scheduling === 'lifo' &&
    b.maxSockets === 12 &&
    b.maxFreeSockets === 4 &&
    poolsEmpty(a) && poolsEmpty(b);
  a.destroy();
  b.destroy();
  return ok;
});

const r10 = check(() => {
  let okLoop = true;
  for (let p = 8000; p < 8050; p++) {
    const got = aHttp.getName({ host: 'example.test', port: p });
    const hg = hAgent.getName({ host: 'example.test', port: p });
    if (got !== 'example.test:' + p + ':' || hg.split(':').length !== 31 || hg.split(':')[1] !== String(p)) {
      okLoop = false;
    }
  }
  return (
    okLoop &&
    poolsEmpty(aHttp) &&
    poolsEmpty(hAgent) &&
    poolsEmpty(http.globalAgent) &&
    poolsEmpty(https.globalAgent) &&
    http.globalAgent.options.keepAlive === true &&
    https.globalAgent.options.keepAlive === true
  );
});

aHttp.destroy();
hAgent.destroy();

const results = [
  ['getname_port_host_slot_fallbacks_exact', r1],
  ['https_getname_31_segments_layout', r2],
  ['https_getname_servername_slot_10_and_local_2', r3],
  ['keepalive_flag_not_in_pool_key', r4],
  ['subclass_options_and_fresh_options_bag', r5],
  ['double_destroy_empty_pool_still_no_flag', r6],
  ['wrapper_closed_flag_idempotent_close', r7],
  ['wrapper_poolname_guard_blocks_after_close', r8],
  ['partial_overrides_leave_other_defaults', r9],
  ['repeated_getname_pure_and_global_untouched', r10],
];

if (results.length !== 10 || results.some(([, v]) => v !== true)) {
  throw new Error('check failed: ' + results.filter(([, v]) => !v).map(([k]) => k).join(','));
}
for (const [k, v] of results) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
getname_port_host_slot_fallbacks_exact=true
https_getname_31_segments_layout=true
https_getname_servername_slot_10_and_local_2=true
keepalive_flag_not_in_pool_key=true
subclass_options_and_fresh_options_bag=true
double_destroy_empty_pool_still_no_flag=true
wrapper_closed_flag_idempotent_close=true
wrapper_poolname_guard_blocks_after_close=true
partial_overrides_leave_other_defaults=true
repeated_getname_pure_and_global_untouched=true
```

进阶前两行 `getname_port_host_slot_fallbacks_exact=true` 与 `https_getname_31_segments_layout=true` 把 `getName` 的键格式从「记住一个例子」推进到「看清每个槽位怎么填」。http 基础 `getName` 的四组边界输入实测结果非常具体：只传 `{ host: 'example.test' }` 省略 `port` 时返回精确字符串 `'example.test::'`——中间端口段是空的，并不会自动把实例的 `defaultPort` 80 填进去；而在已有 `port` 为 80 的选项里额外加上 `protocol: 'http:'` 时，返回值仍是精确 `'example.test:80:'`（基础 http 键没有追加协议槽位）；最实用的坑是只传 `{ hostname: 'example.test', port: 80 }`（给了 `hostname` 没给 `host`）时返回的居然是精确 `'localhost:80:'`——基础 `getName` 读取的是 `options.host`，`host` 缺失或为假值时回退到字符串 `'localhost'`，完全不看 `options.hostname`！当 `host` 与 `hostname` 同时传入且分别为 `'h1.example.test'` 和 `'example.test'` 时，返回精确 `'h1.example.test:80:'`（`host` 胜出）。注意这里 `'localhost'` 也只是字符串拼接结果，脚本前后 `sockets`、`freeSockets`、`requests` 键数保持 0，从未对 localhost 做任何 DNS 查询或连接。

https 的 `getName` 则被 `https.Agent` 重写，会在主机、端口后拼上大量 TLS 选项槽位。在只传 `{ host: 'example.test', port: 443 }` 时，`hk1` 精确等于 `'example.test:443'` 后面拼接 29 个冒号（`'example.test:443' + ':'.repeat(29)`）的字符串——用冒号切分后段数精确为 31 段（共 30 个冒号：第 0 段与第 1 段之间 1 个，第 1 段后面 29 段空字符串之间再加前后共 29 个冒号），总字符串长度精确为 45，其中非空段只有下标 0 的 `'example.test'` 和下标 1 的 `'443'`。把端口换成 8443 后键不同（`hk2 !== hk1`），但同样与 http `getName` 算出的同主机同端口键不同（https 键更长，`hk1 !== httpKey443` 为真）——这说明 https 池键把 TLS 相关参数维度也编码进了分桶键里，防止不同 TLS 配置的连接混在一个池桶中复用。

第 3 行 `https_getname_servername_slot_10_and_local_2=true` 用两个单变量扰动精确定位了 31 段 https 池键里两个关键槽位的下标。在选项中加入 `localAddress` 为 `'127.0.0.1'` 得到 `hk4`：`hk4.split(':')` 的长度仍是 31 段，非空值落在下标 2（`split(':')[2]` 精确为 `'127.0.0.1'`），而下标 10 仍是空字符串。改成加入 `servername`（SNI 服务器名称指示）为 `'sni.example.test'` 得到 `hk3`：段数依然是 31 段，这次 `servername` 精确落在下标 10（`split(':')[10]` 精确为 `'sni.example.test'`），下标 2 保持空字符串，并且 `hk3` 与默认 `hk1` 不相等。也就是说加这些可选参数不会「往后追加新段改变数组长度」，而是「填进预留好的固定编号槽位」：下标 0 主机、下标 1 端口、下标 2 本地源地址、下标 10 SNI servername，其余几十个槽位预留给其他 TLS 选项值。工程上不需要去硬编码解析这 31 段字符串（内部格式应以实测版本为准），但理解「SNI 和 localAddress 参与池分桶」能帮你解释为什么同 IP 不同域名或不同本机出口 IP 的请求不会共享同一条 TLS 长连接。

第 4、5 两行 `keepalive_flag_not_in_pool_key=true` 与 `subclass_options_and_fresh_options_bag=true` 回答两个封装时高频问到的设计问题。第 4 行构造了仅 `keepAlive` 不同的两个 http Agent（一个显式 false、一个显式 true），对同一个 `{ host: 'example.test', port: 80 }` 选项调用它们的 `getName`，两个返回字符串完全相等——`keepAlive` 标志不进入池分桶键！原因在于语义分工：`keepAlive` 决定的是 socket 用完之后要不要留在空闲池里复用的生命周期策略，而不是这条 socket 连接本身的身份参数；同时换主机名 `'other.example.test'` 得到精确 `'other.example.test:80:'`，与原主机键不同，且所有实例池映射仍保持 0 键。第 5 行定义了继承 `http.Agent` 的子类 `TaggedAgent`：构造器接收自有标签 `tag` 和选项 `opts`，调用 `super` 时用展开合并把 `customTag` 塞进选项袋，再把 `tag` 存到 `this.tag`。实测子类实例同时 `instanceof http.Agent` 与 `instanceof TaggedAgent` 为真，`this.tag` 精确为 `'pool_a'`，`sub.options.customTag` 为 `'pool_a'`，`sub.options.keepAlive` 与实例 `.keepAlive` 都为真，`maxSockets` 为 5，`protocol` 和 `defaultPort` 仍是 `'http:'` 和 80，继承来的 `getName` 原样可用且池为空。同一条断言还对比了无参 `new http.Agent()` 的 `options` 袋：它的 `options.keepAlive` 精确为 `undefined`（因为没显式传），但 `options.noDelay` 精确为 `true`、`options.path` 精确为 `null`——印证了 `options` 是构造参数及少量基础默认项的袋子，不是实例全部生效属性的完整镜像，查生效值请读实例属性本身。

第 6、7 两行 `double_destroy_empty_pool_still_no_flag=true` 与 `wrapper_closed_flag_idempotent_close=true` 把 `destroy()` 的返回行为与无标志事实钉牢，并给出干净的包装实现。第 6 行先检查 `'destroyed' in Object.getPrototypeOf(d)` 为假（不仅实例自身没有，`destroyed` 连原型链上都没有），随后在全新空池 http 实例上连续调用两次 `d.destroy()`、在全新空池 https 实例上连续调用两次 `dh.destroy()`：四次返回值全部严格 `=== undefined`，不抛任何异常；调用完两次之后 `'destroyed' in d` 和 `'destroyed' in dh` 仍然都是假，且四个池映射键数全部为 0。这直接证明重复对空池 `destroy()` 本身是无副作用可重入的，缺的是「实例对外暴露自己是否已销毁」的布尔属性。第 7 行的 `Pool` 包装类正好补上这块缺口：构造时初始化 `this.closed = false` 并新建带 `keepAlive: true` 的内部 Agent，方法 `close()` 只在 `!this.closed` 时才执行内部 `agent.destroy()` 并把 `this.closed` 改为 `true`，无论第几次调用都返回 `this.closed`。实测初始 `closed` 为假、`assertOpen()` 返回真、内部 `maxSockets` 为配置值 4 且 `keepAlive` 为真；第一次 `close()` 返回 `true` 后 `closed` 变真、`assertOpen()` 变假；第二次 `close()` 仍返回 `true`（幂等不重复报错）；最关键的是此时检查内部 `p.agent` 上依然没有 `'destroyed' in p.agent`，说明防重复关闭和状态判断确实是由我们自己维护的 `closed` 标志完成的，而不是借用了 Agent 上不存在的属性。

第 8 行 `wrapper_poolname_guard_blocks_after_close=true` 把自有标志进一步用到「拒绝关闭后的新工作」上。`GuardedPool` 包装类除了 `close()` 维护 `closed` 标志外，还提供一个 `poolName(opts)` 方法：当 `this.closed` 为真时直接抛出带固定消息 `'POOL_CLOSED'` 的错误，否则才调用内部 `this.agent.getName(opts)` 返回池键字符串。实测关闭前调用 `poolName` 传入 `'example.test'` 与端口 80 正常返回 `'example.test:80:'`；调用 `close()` 后再用同样参数调用 `poolName` 抛出了异常且 `e.message` 精确等于 `'POOL_CLOSED'`，并且内部 Agent 的 `sockets` 池键数仍然是 0。这个模式换成真实项目就是把 `poolName` 换成你封装的发请求方法（在请求真正交给 Agent 前先做 `closed` 拦截），让已关闭连接池尽早、明确地失败，而不是依赖一个永远返回 undefined 的 `agent.destroyed`。第 9 行 `partial_overrides_leave_other_defaults=true` 补测两组部分覆盖组合：全量覆盖五个参数的 http Agent 五个属性精确读回 5000、10、20、50、`'fifo'` 而端口协议仍是 80 和 `'http:'`；只传 `maxSockets` 12 与 `maxFreeSockets` 4 的 `https.Agent`（故意不传 `keepAlive`）其 `.keepAlive` 仍精确为 `false`，同时 `maxTotalSockets` 保持 `Infinity`、`keepAliveMsecs` 保持 1000、`scheduling` 保持 `'lifo'`——选项之间默认值互不影响。

最后一行 `repeated_getname_pure_and_global_untouched=true` 做大规模纯内存循环兜底验证。脚本用一个循环连续生成端口 8000 到 8049 共 50 组不同端口参数，分别调用 http `getName` 和 https `getName`：每一次 http 结果都精确等于 `'example.test:' + p + ':'` 形式（无任何意外字符），每一次 https 结果按冒号切分都恰好 31 段且第 1 段精确等于当前端口数字字符串。循环结束后 http 与 https 两个本地测试 Agent 的 `sockets`、`freeSockets`、`requests` 键数仍然全部为 0，`http.globalAgent` 与 `https.globalAgent` 的三个池对象键数也全部为 0（全局池从未被我们放进任何 socket，也从未被销毁），同时 `http.globalAgent.options.keepAlive` 和 `https.globalAgent.options.keepAlive` 均保持为布尔 `true`——全局单例配置被我们完整只读保护，整个进阶过程依然是 100% 纯本地内存计算。

## 注意事项与适用边界

- 默认开 keepAlive 只对全局 `globalAgent` 单例成立；手动 `new http.Agent()` 默认 `keepAlive` 为 `false`，要复用须显式传布尔真值开启。
- 生产环境务必显式配置 `maxSockets` 或 `maxTotalSockets` 数值上限：Node 26 两者默认都是 `Infinity`，不限并发容易把下游服务打满。
- `agent.options` 只可靠反映构造时显式传入的选项与基础默认项，查生效配置请直接读实例属性（如 `agent.keepAlive`、`agent.maxSockets`）；布尔选项传布尔值而非字符串。
- `destroy()` 返回 `undefined` 且前后都无 `destroyed` 属性，调用后不要继续用该 Agent 发请求；包装层自行维护 `closed` 标志，且绝不要在业务库里销毁共享全局 `globalAgent`。

