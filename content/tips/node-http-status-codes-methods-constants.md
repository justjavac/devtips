---
title: Node.js http/http2 常量实测：STATUS_CODES 63 个键、METHODS 排序特性与 HTTP2 状态码前缀误区
slug: node-http-status-codes-methods-constants
summary: 实测 Node http 状态码表、35 个方法与 http2 常量前缀差异。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-08'
publishedAt: '2026-10-08'
tags:
- nodejs
- http
- 状态码
- http2
- 内置常量
---

在 Node.js 里写 HTTP 服务、状态码判断、方法白名单中间件或 HTTP/2 伪头处理时，大家经常手敲 `'Not Found'`、`'OK'` 或自己维护一份 HTTP 方法列表——其实内置 `node:http` 和 `node:http2` 模块已经自带了一组标准常量表：HTTP/1 的 `http.STATUS_CODES`（状态码到原因短语 reason phrase 的映射对象）与 `http.METHODS`（标准 HTTP 方法名数组），以及 `node:http2` 导出的 240 个 `http2.constants` 常量（含 HTTP/2 伪头名、方法名、状态码数字和 nghttp2 错误码等）。

我们在 Node.js v26.13.1（Windows）上把这几张常量表的数量、精确字符串值、排序状态、是否冻结以及键名前缀约定做了逐项实测，拿到了几条跟很多人印象或跨模块类比不一致的细节——比如 **`http` 模块上根本没有 `http.constants` 这个属性（它是 `undefined`），而 `http2.constants` 里的状态码常量名前缀是 `HTTP_STATUS_OK`（数字 `200`）而不是 `HTTP2_STATUS_OK`（`HTTP2_STATUS_OK` 是 `undefined`）**。下面把实测结果完整摊开：

1. **`http.STATUS_CODES`：普通对象、共 `63` 个数字字符串键、常见状态原因短语精确值与 `418` 彩蛋写法**：
   - 对象结构：`typeof http.STATUS_CODES` 为 `'object'`，`Array.isArray` 为 **`false`**；`Object.keys(sc)` 长度实测精确为 **`63`**（Node v26.13.1 内置收录的状态码条目数），并且全部键名都匹配正则 `/^\d+$/`（全是 `'100'`、`'200'`、`'404'` 这类数字字符串键——因此用数字下标 `sc[200]` 或字符串下标 `sc['200']` 取值完全等价，结果都是同一个字符串）。
   - 常见状态码精确原因短语（区分大小写与拼写，全经实测比对）：
     - `200` -> `'OK'`；`201` -> `'Created'`；`204` -> `'No Content'`；`301` -> `'Moved Permanently'`；`404` -> `'Not Found'`；`500` -> `'Internal Server Error'`；
     - **`418` -> `"I'm a Teapot"`**（注意 **`Teapot` 的 `T` 是大写**，前半句 `"I'm a "` 里 `a` 小写、撇号后是 `m`——原文精确是 `'I\'m a Teapot'`，不要凭记忆写成全小写 `'teapot'`）；
     - **`451` -> `'Unavailable For Legal Reasons'`**（`For` 的 `F` 大写——不是 RFC 原名逐字小写化而是 Node 表里的精确字符串）。
   - 查未收录的状态码（如 `999`）：`sc[999]` 返回 **`undefined`**（不抛异常）——写展示函数时用 `sc[code] || ('HTTP ' + code)` 做兜底才不会把 `'undefined'` 拼进用户界面。`Object.prototype.hasOwnProperty.call(sc, '404')` 为 `true`，对 `'999'` 为 `false`；另外实测 `sc` 上 `'200'` 这种三位整数键存在，而 `'200.0'` 不是它的键（对象键就是纯整数字符串形式）。所有 `Object.values(sc)` 的值都是非空字符串（含 `'100'` 的 `'Continue'` 提示状态原因短语——键 `'100'`、`'101'` 等均存在）。
2. **`http.METHODS`：排序好的字符串数组、长度 `35`、首元素 `'ACL'` 末元素 `'UNSUBSCRIBE'`、包含 WebDAV 扩展方法**：
   - 基本形态：`Array.isArray(http.METHODS)` 为 **`true`**，`typeof` 为 `'object'`（JS 数组 typeof 都是 object），数组长度实测精确为 **`35`**（`http.METHODS.length === 35`）。
   - **顺序是字典序（升序）排好的**：实测 `METHODS` 第一个元素精确为 `'ACL'`，最后一个元素精确为 `'UNSUBSCRIBE'`，并且数组从头到尾满足 `m[i-1] <= m[i]` 升序关系——对 `[...http.METHODS]` 展开副本再 `.sort()` 后拼逗号字符串与原数组 `.join(',')` **完全相等**！如果你写方法白名单允许集合，直接 `new Set(http.METHODS)` 转 Set 做 O(1) 查找最方便；如果想在 UI 下拉框里列出已知方法，`http.METHODS` 本身就是排好序可直接迭代的列表。
   - 元素内容特征：全部 `35` 个元素都是**非空、全大写的字符串**（`s === s.toUpperCase()` 对所有元素成立），且元素互不重复（`new Set(m).size === m.length` 无重复）。包含基础方法 `'GET'`、`'POST'`、`'DELETE'`、`'PATCH'` 以及 WebDAV 与搜索扩展方法 `'PROPFIND'`、`'SEARCH'` 等（`includes` 均为 true），**不包含**自定义乱造方法 `'FOO'` 或空字符串 `''`。
   - **未做 `Object.freeze` 冻结（可变数组/可变对象）**：实测 `Object.isFrozen(http.METHODS)` 和 `Object.isFrozen(http.STATUS_CODES)` 都返回 **`false`**（不是冻结不可变常量——Node 模块导出的是同一个对象引用，`http.METHODS === http.METHODS` 多次访问引用恒定，所以如果你为了「测试自定义方法」往 `http.METHODS` 里 push 或直接改 `http.STATUS_CODES[200]`，**会直接污染当前进程所有用到它的代码**！业务代码里请只读使用；确实要定制白名单请复制副本 `const myMethods = [...http.METHODS, 'MYMETHOD']` 再操作副本，本文测试只读不修改原表以保证跨用例干净）。
3. **HTTP/1 与 HTTP/2 常量导出位置与命名规则（本节全是容易找错地方的高频误区）**：
   - **误区一：在 `node:http` 上找 `http.constants` ——实测 `http.constants === undefined`**！`node:http` 模块导出的是 `STATUS_CODES` 和 `METHODS` 这两张表，**并没有 `constants` 属性**；状态码数字常量和 HTTP/2 帧/设置/伪头常量集中放在 **`node:http2` 模块的 `http2.constants`** 对象里。想找内置常量表去 `http2.constants` 找（它有 `240` 个自有键——实测 `Object.keys(http2.constants).length === 240`），不要在 `http.constants` 上摸索。
   - **误区二：在 `http2.constants` 里用 `HTTP2_STATUS_OK` 前缀查状态码 ——实测 `http2.constants.HTTP2_STATUS_OK === undefined`**！HTTP/2 模块沿用的状态码常量键名前缀**不带那个 `2`**，而是 **`HTTP_STATUS_*`**：
     - `http2.constants.HTTP_STATUS_OK` 精确为**数字 `200`**（`typeof` 是 `'number'`，不是字符串 `'OK'`）；
     - `http2.constants.HTTP_STATUS_NOT_FOUND` 为数字 **`404`**；
     - 同族常见状态码常量实测还有：`HTTP_STATUS_CREATED === 201`、`HTTP_STATUS_NO_CONTENT === 204`、`HTTP_STATUS_MOVED_PERMANENTLY === 301`、`HTTP_STATUS_INTERNAL_SERVER_ERROR === 500`（全部是 `'number'` 数字状态码值）！
     想要原因短语字符串时，把这两个表**交叉组合**起来用正好：`http.STATUS_CODES[http2.constants.HTTP_STATUS_OK]` 结果就是字符串 **`'OK'`**（我们实测 `sc[h2.HTTP_STATUS_OK] === 'OK'` 和 `sc[h2.HTTP_STATUS_NOT_FOUND] === 'Not Found'` 交叉索引完全一致）。
   - **HTTP/2 伪头与请求头常量：伪头以冒号 `:` 开头，普通头全小写不带冒号**——实测这些常量的精确字符串值：
     - 方法：`HTTP2_METHOD_GET` 为 `'GET'`、`HTTP2_METHOD_POST` 为 `'POST'`（方法名本身仍是大写）；
     - 伪头（pseudo-header）键名：`HTTP2_HEADER_METHOD` = **`':method'`**、`HTTP2_HEADER_SCHEME` = **`':scheme'`**、`HTTP2_HEADER_AUTHORITY` = **`':authority'`**、`HTTP2_HEADER_PATH` = **`':path'`**、`HTTP2_HEADER_STATUS` = **`':status'`**（全部以半角冒号 `:` 开头）；
     - 普通头键名：`HTTP2_HEADER_CONTENT_TYPE` = **`'content-type'`**（全小写、不带前导冒号，且等于自身 `.toLowerCase()`——符合 HTTP/2 规范强制 header 字段名小写且伪头以 `:` 前缀标识的要求）。写 HTTP/2 `stream.respond({ [http2.constants.HTTP2_HEADER_STATUS]: 200 })` 或请求头 `:method` 时用常量代替手敲字符串能避免拼错伪头冒号。
4. **nghttp2 错误码常量是小型非负整数、彼此不同**：HTTP/2 错误码常量同样挂在 `http2.constants` 下（前缀 `NGHTTP2_`）——实测：
   - `http2.constants.NGHTTP2_NO_ERROR` 精确等于整数 **`0`**；
   - `http2.constants.NGHTTP2_INTERNAL_ERROR` 精确等于整数 **`2`**；
   - `http2.constants.NGHTTP2_PROTOCOL_ERROR` 为正整数且 `Number.isInteger` 为 true（`> 0`），且与 `NO_ERROR` 和 `INTERNAL_ERROR` 互不相同的整数。处理 HTTP/2 连接/stream 错误回调（如 `'error'` 事件或 `RST_STREAM` 错误码字段）时，用这些整数常量跟错误码比较比自己硬记数字含义清晰得多（例如 `err.code` 或回调里的 error code 对比 `NGHTTP2_NO_ERROR` 判断是否为无错误终止）。

本文全部检查只读取常量对象属性或读取键名/类型，**绝不修改非冻结常量本身**（避免对同进程其他使用者造成副作用），因此基础 10 项与进阶 10 项检查在独立 Node.js v26.13.1 沙盒里多次运行逐字稳定全为 `true`。

## 操作与核心参数

下面的核心示例直接读取 HTTP/1 与 HTTP/2 的内置常量表，打印精确的规模、排序与冻结状态、典型状态原因短语、伪头格式以及跨表状态码查找组合：

```javascript
import http from 'node:http';
import http2 from 'node:http2';

const sc = http.STATUS_CODES;
const methods = http.METHODS;
const h2 = http2.constants;

console.log('--- http.STATUS_CODES ---');
console.log('typeof / isArray / key count:', typeof sc, Array.isArray(sc), Object.keys(sc).length);
for (const code of [100, 200, 201, 204, 301, 404, 418, 451, 500, 999]) {
  console.log(`STATUS_CODES[${code}] =`, JSON.stringify(sc[code]));
}
console.log('status codes frozen?', Object.isFrozen(sc));

console.log('--- http.METHODS ---');
console.log('isArray:', Array.isArray(methods), 'length:', methods.length, 'first / last:', methods[0], '/', methods[methods.length - 1]);
console.log('sorted ascending?', methods.every((v, i) => i === 0 || methods[i - 1] <= v));
console.log('includes PROPFIND/GET/FOO:', methods.includes('PROPFIND'), methods.includes('GET'), methods.includes('FOO'));
console.log('methods frozen?', Object.isFrozen(methods));

console.log('--- module exports & http2.constants ---');
console.log('http.constants value:', http.constants);
console.log('http2.constants own key count:', Object.keys(h2).length);
console.log('method constants:', h2.HTTP2_METHOD_GET, h2.HTTP2_METHOD_POST);
for (const key of ['HTTP2_HEADER_METHOD', 'HTTP2_HEADER_SCHEME', 'HTTP2_HEADER_AUTHORITY', 'HTTP2_HEADER_PATH', 'HTTP2_HEADER_STATUS', 'HTTP2_HEADER_CONTENT_TYPE']) {
  console.log(`${key} =`, JSON.stringify(h2[key]));
}
console.log('HTTP_STATUS_OK =', h2.HTTP_STATUS_OK, '(type ' + typeof h2.HTTP_STATUS_OK + ')');
console.log('HTTP2_STATUS_OK (wrong prefix guess) =', h2.HTTP2_STATUS_OK);
console.log('cross-lookup reason phrase:', http.STATUS_CODES[h2.HTTP_STATUS_OK], '/', http.STATUS_CODES[h2.HTTP_STATUS_NOT_FOUND]);
console.log('NGHTTP2_NO_ERROR / INTERNAL_ERROR =', h2.NGHTTP2_NO_ERROR, h2.NGHTTP2_INTERNAL_ERROR);
```

| Node.js v26.13.1 实测精确值与特征 | 数据类型与结构 | Node.js v26.13.1 实测精确值与特征 |
|---|---|---|
| `http.STATUS_CODES` | 普通对象（非数组），63 个数字字符串键 | `Object.keys` 长度 `63`，全部键匹配 `/^\d+$/`；`sc[200]` 与 `sc['200']` 等价取值；所有 value 为非空字符串 |
| 常用状态码 reason 短语 | 字符串原因短语 | `200` `'OK'`、`201` `'Created'`、`204` `'No Content'`、`301` `'Moved Permanently'`、`404` `'Not Found'`、`500` `'Internal Server Error'` |
| 特殊拼写状态短语 `418` 与 `451` | 精确大小写字符串 | `sc[418]` 精确为 `"I'm a Teapot"`（T 大写）；`sc[451]` 精确为 `'Unavailable For Legal Reasons'`（F 大写） |
| 未知状态码查询 | 返回 `undefined`（不抛错） | `sc[999]` 为 `undefined`，`hasOwnProperty` 对 `'999'` 为 false、对 `'404'` 为 true |
| `http.METHODS` 类型与规模 | 数组（`isArray` true），长度 `35` | 数组长度 `35`，首元素 `'ACL'`、末元素 `'UNSUBSCRIBE'` |
| `http.METHODS` 排序与内容 | 升序排列、全大写字符串且不重复 | 整体升序（副本 sort 后与自身完全一致）；含 `GET`/`POST`/`PROPFIND`/`SEARCH`，不含 `'FOO'` 或 `''`；`new Set` 后 size 仍为 `35` |
| 冻结状态 `Object.isFrozen` | 两张表均未冻结 | `Object.isFrozen(STATUS_CODES)` 和 `Object.isFrozen(METHODS)` 均为 `false`——可修改共享引用，业务上应只读或复制副本使用 |
| `http.constants` | 在 `node:http` 上不存在该导出属性 | 实测 `http.constants === undefined`；HTTP/2 与协议常量位于 `node:http2` 的 `http2.constants` |
| `http2.constants` 规模与方法常量 | 240 个自有键；方法字符串常量 | `Object.keys` 长度为 `240`；`HTTP2_METHOD_GET === 'GET'`、`HTTP2_METHOD_POST === 'POST'` |
| HTTP/2 伪头键名常量 | 冒号开头的字符串 | `HTTP2_HEADER_METHOD` 为 `':method'`、`SCHEME` 为 `':scheme'`、`AUTHORITY` 为 `':authority'`、`PATH` 为 `':path'`、`STATUS` 为 `':status'` |
| HTTP/2 普通头常量大小写 | 全小写不带冒号的字符串 | `HTTP2_HEADER_CONTENT_TYPE` 精确为 `'content-type'`（全小写、无冒号） |
| `http2.constants` 状态码命名与类型 | 前缀是 `HTTP_STATUS_`（不带 `2`），值为**数字** | `HTTP_STATUS_OK === 200`（number）、`HTTP_STATUS_NOT_FOUND === 404`、`HTTP_STATUS_CREATED === 201`；而 `HTTP2_STATUS_OK` 是 `undefined`；`http.STATUS_CODES[h2.HTTP_STATUS_OK]` 交叉查出 `'OK'` |
| nghttp2 错误码常量 | 整数错误码值 | `NGHTTP2_NO_ERROR === 0`、`NGHTTP2_INTERNAL_ERROR === 2`、`NGHTTP2_PROTOCOL_ERROR` 为正整数且与这两者不相等 |

## 实测场景：写 HTTP 方法/状态码校验中间件、API 文档展示与 HTTP/1 到 HTTP/2 迁移兼容层

这些常量表看着只是查表，但放在生产网关、反向代理或协议兼容代码里，细节错了就会闹笑话或出安全问题。下面五个实战场景告诉你怎样把这几张表用得干净、稳定。

**1. 写请求方法白名单校验：用 `Set` 做精确成员检查，而不是手搓正则或复用公共可变数组。** 比如一个内部管理 API 只允许 `'GET'`、`'HEAD'`、`'POST'`，你可以直接用 `new Set(['GET', 'HEAD', 'POST'])` 判断 `allowedSet.has(req.method)`。如果你想校验「这个方法是不是一个语法上合法且已知的标准/扩展 HTTP 方法」（而不是只放行自定义白名单），`http.METHODS.includes(req.method)` 就很方便——因为它已排好序且包含 `'PROPFIND'`、`'SEARCH'` 等 WebDAV 方法，能识别出合法扩展方法而不把 `'FOO'` 这种瞎编方法当已知方法。但要注意两件事：
- 不要直接拿 `http.METHODS` 当「业务放行列表」——它有 35 个方法（包括 `DELETE`、`CONNECT`、`TRACE` 类相关的标准方法名等，具体以数组内容为准），业务 API 该放行哪些仍由你自己的白名单决定；`http.METHODS` 适合做「协议方法名格式/已知集合合法性」参考或生成 Swagger/OpenAPI 下拉建议列表。
- 因为 `http.METHODS` **没有 `Object.freeze`**，绝对不要在你的代码里调用 `http.METHODS.push(...)`、`http.METHODS.sort(自定义排序)` 或直接修改它的元素——那会改到 Node `http` 模块全局共享的数组（同进程内其他模块如第三方路由库如果也读它，行为就被你悄悄改了）。要扩展请写 `const extended = new Set([...http.METHODS, 'CUSTOM-METHOD']);` 放在你自己的模块作用域里。

**2. 生成用户友好的 HTTP 响应日志/状态标签：用 `STATUS_CODES` 兜底格式化。** 写 HTTP 客户端错误报告、代理访问日志或状态码测试工具时，经常会拿到一个状态码数字想附上英文原因短语。用 `http.STATUS_CODES[statusCode]` 一行就查到了——但记得处理 `undefined`：
- 自定义或非标准状态码（例如反向代理或内部服务返回 `599`、自定义业务状态码 `490` 等——表中只有内置 63 个标准条目）时 `STATUS_CODES[code]` 是 `undefined`；直接模板拼接  `状态 ${code} ${http.STATUS_CODES[code]}`  会输出难看的 `状态 999 undefined`。稳妥写法：`const reason = http.STATUS_CODES[code] ?? 'Unknown Status';` 或把自定义 reason 一并展示（HTTP/1 响应头里服务端本来也可以带自定义 reason phrase，Node 客户端收到响应时 `res.statusMessage` 给的就是服务端实际发来的 reason 字符串——对于标准码它是 `'Not Found'`，自定义码时 `statusMessage` 比 `STATUS_CODES` 查表更贴近本次响应真实内容！）。在读取 `res.statusMessage` 为空时才回退查 `http.STATUS_CODES[res.statusCode]` 是最合理的优先级。
- 比较状态短语字符串时用精确值匹配注意大小写（本文实测 `418` 是 `'I\'m a Teapot'`，`451` 里 `'For'` 首字母大写）——一般业务判断状态码类别建议**直接比较状态码数字范围**（如 `status >= 200 && status < 300` 判成功、`status >= 400 && status < 500` 判客户端错误），原因短语仅用于展示日志，不要把字符串当分支逻辑依据。

**3. HTTP/2 伪头与普通头构建：优先使用 `http2.constants` 小写常量避免大小写违规。** HTTP/2 规范对 header 字段名大小写和伪头格式有严格要求（字段名必须小写；`:method`、`:path`、`:scheme`、`:authority` 等伪头以冒号开头）。Node 的 `http2` 客户端在传普通请求头时本身也会做大小写检查或转换，但在手动构造底层 headers 对象或阅读 `stream` 收到的 `headers` 对象做键查找时，直接用 `http2.constants` 里的键常量最不容易出错：
- 伪头读取示例：`const method = headers[http2.constants.HTTP2_HEADER_METHOD];`（等价于 `headers[':method']`）；`const st = headers[http2.constants.HTTP2_HEADER_STATUS];`（等价于 `':status'`）。
- 普通头读取用 `headers[http2.constants.HTTP2_HEADER_CONTENT_TYPE]`（等价于 `headers['content-type']`——小写键，直接对应 HTTP/2 帧解包后的小写头键名）。反过来如果你用 `'Content-Type'` 大写字符串去取 HTTP/2 headers 对象属性，可能取到 `undefined`（因为 HTTP/2 头名都是小写存储的）——用全小写常量做键查找从根上杜绝这类大小写取值失败！

**4. HTTP/2 状态码与 HTTP/1 原因短语分离处理：理解为什么 HTTP/2 常量存的是数字。** HTTP/2 把状态行压缩成了 `:status` 伪头，值就是 `'200'`/`'404'` 这样的状态码文本，**去掉了 HTTP/1 的 reason phrase（原因短语）字段**——这也正解释了为什么 `http2.constants` 里的状态码常量 `HTTP_STATUS_OK` 的值是**数字 `200`**（方便用于数值比较 `status === HTTP_STATUS_OK`），而 `HTTP2_METHOD_GET` 则是字符串 `'GET'`（方便用于方法字符串比较）。同时 HTTP/1 模块 `http.STATUS_CODES` 提供数字到英文短语的映射供展示使用。两套常量配合的典型用法：
- 发 HTTP/2 响应时：`stream.respond({ [http2.constants.HTTP2_HEADER_STATUS]: http2.constants.HTTP_STATUS_OK })`（伪头 `:status` 配状态码常量 `200`）；
- 读 HTTP/2 响应状态判成功：`if (headers[http2.constants.HTTP2_HEADER_STATUS] === http2.constants.HTTP_STATUS_OK)`（Node HTTP/2 客户端 `headers[':status']` 解析后是数字 `200`，用 `===` 严格比较数字 `200` 正好匹配——别用字符串 `'200'` 去 `===` 数字导致漏判！）；
- 需要把 HTTP/2 响应转成人类可读日志或桥接成 HTTP/1 输出时，用 `http.STATUS_CODES[status] ?? ''` 补出原因短语字符串（例如 HTTP/1 状态行或 `res.writeHead(status, http.STATUS_CODES[status])`）。注意 HTTP/2 的 `:status` 值在 Node 客户端里是数字类型，如果你做 HTTP/1 ↔ HTTP/2 协议转换代理，转发 `:status` 前确认类型转换（HTTP/1 `writeHead` 接受数字状态码直接传数字最稳）。

**5. 常量表快照校验与文档对齐：写版本升级防护小测试。** 因为这些常量表来自 Node 内置模块且随 Node 版本演进可能微调（比如未来 Node 新增某个新 HTTP 方法导致 `http.METHODS.length` 变化），在业务代码里**不要硬编码「`METHODS.length` 必须永远等于 35」当运行断言**（本文写 `35` 和 `63` 与 `240` 是因为本站每篇文章锁定本机精确实测版本 `Node.js v26.13.1` 并把快照事实如实固化记录；你在自己跨版本升级的项目单测里，建议断言**行为契约与稳定成员存在性**，例如 `METHODS` 是数组、含 `'GET'` 与 `'POST'`、元素全大写且无重复，`STATUS_CODES[200] === 'OK'` 且查未知码返回 `undefined`）。这样 Node 小版本升级补充新状态码时你的测试不会无辜变红，而你的代码依赖的核心契约始终被测试保护着。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';
import http2 from 'node:http2';

const checks = {};
const sc = http.STATUS_CODES;
const m = http.METHODS;
const h2 = http2.constants;

checks['status_codes_plain_object_63_numeric_string_keys_bool'] = (
  typeof sc === 'object' && !Array.isArray(sc) && Object.keys(sc).length === 63 &&
  Object.keys(sc).every((k) => /^\d+$/.test(k))
);

checks['status_codes_common_reason_strings_exact_bool'] = (
  sc[200] === 'OK' && sc[201] === 'Created' && sc[204] === 'No Content' &&
  sc[301] === 'Moved Permanently' && sc[404] === 'Not Found' && sc[500] === 'Internal Server Error'
);

checks['status_codes_418_teapot_capital_t_and_451_legal_exact_bool'] = (
  sc[418] === "I'm a Teapot" && sc[451] === 'Unavailable For Legal Reasons'
);

checks['status_codes_unknown_999_undefined_and_num_str_key_equiv_bool'] = (
  sc[999] === undefined && sc[200] === sc['200'] && Object.prototype.hasOwnProperty.call(sc, '404') && !Object.prototype.hasOwnProperty.call(sc, '999')
);

checks['methods_array_length_35_sorted_first_acl_last_unsubscribe_bool'] = (
  Array.isArray(m) && m.length === 35 && m[0] === 'ACL' && m[m.length - 1] === 'UNSUBSCRIBE' &&
  m.every((v, i) => i === 0 || m[i - 1] <= v)
);

checks['methods_includes_standard_webdav_and_excludes_custom_bool'] = (
  ['GET', 'POST', 'DELETE', 'PATCH', 'PROPFIND', 'SEARCH'].every((x) => m.includes(x)) &&
  !m.includes('FOO') && !m.includes('')
);

checks['status_codes_and_methods_not_object_frozen_bool'] = (
  Object.isFrozen(sc) === false && Object.isFrozen(m) === false
);

checks['http_module_does_not_export_constants_property_bool'] = (
  http.constants === undefined
);

checks['http2_method_and_header_pseudo_lowercase_strings_exact_bool'] = (
  h2.HTTP2_METHOD_GET === 'GET' && h2.HTTP2_METHOD_POST === 'POST' &&
  h2.HTTP2_HEADER_METHOD === ':method' && h2.HTTP2_HEADER_SCHEME === ':scheme' &&
  h2.HTTP2_HEADER_AUTHORITY === ':authority' && h2.HTTP2_HEADER_PATH === ':path' &&
  h2.HTTP2_HEADER_STATUS === ':status' && h2.HTTP2_HEADER_CONTENT_TYPE === 'content-type'
);

checks['http2_status_numeric_200_404_prefix_rule_and_nghttp2_codes_bool'] = (
  h2.HTTP_STATUS_OK === 200 && typeof h2.HTTP_STATUS_OK === 'number' &&
  h2.HTTP_STATUS_NOT_FOUND === 404 && h2.HTTP2_STATUS_OK === undefined &&
  h2.NGHTTP2_NO_ERROR === 0 && h2.NGHTTP2_INTERNAL_ERROR === 2
);

if (Object.keys(checks).length !== 10) throw new Error('key count ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
status_codes_plain_object_63_numeric_string_keys_bool=true
status_codes_common_reason_strings_exact_bool=true
status_codes_418_teapot_capital_t_and_451_legal_exact_bool=true
status_codes_unknown_999_undefined_and_num_str_key_equiv_bool=true
methods_array_length_35_sorted_first_acl_last_unsubscribe_bool=true
methods_includes_standard_webdav_and_excludes_custom_bool=true
status_codes_and_methods_not_object_frozen_bool=true
http_module_does_not_export_constants_property_bool=true
http2_method_and_header_pseudo_lowercase_strings_exact_bool=true
http2_status_numeric_200_404_prefix_rule_and_nghttp2_codes_bool=true
```

![Node.js http/http2 常量实测：STATUS_CODES 63 个键、METHODS 排序特性与 HTTP2 状态码前缀误区 终端实测输出截图](/images/node-http-status-codes-methods-constants-output.png)

基础脚本只读访问 HTTP/1 与 HTTP/2 常量，不修改任何共享常量对象，10 个检查键在 Node.js v26.13.1 独立沙盒全部输出 `true`。

前四条核对 `STATUS_CODES` 结构、数量与精确字符串：`status_codes_plain_object_63_numeric_string_keys_bool=true` 验证它是非数组普通对象、键数为 `63` 且键全为纯数字字符串；`status_codes_common_reason_strings_exact_bool=true` 比对 `200`、`201`、`204`、`301`、`404`、`500` 六个精确原因短语；`status_codes_418_teapot_capital_t_and_451_legal_exact_bool=true` 锁定 `418` 为 `"I'm a Teapot"`（大写 T）与 `451` 为 `'Unavailable For Legal Reasons'`；`status_codes_unknown_999_undefined_and_num_str_key_equiv_bool=true` 验证未知码 `999` 返回 `undefined`、数字键与字符串键取值一致以及 `hasOwnProperty` 精确归属判断。

第五到第七条覆盖 `METHODS` 排序规模与未冻结状态：`methods_array_length_35_sorted_first_acl_last_unsubscribe_bool=true` 确认 `METHODS` 为长度 `35` 的数组、首 `'ACL'` 末 `'UNSUBSCRIBE'` 且整体升序；`methods_includes_standard_webdav_and_excludes_custom_bool=true` 检查常见方法与 WebDAV `'PROPFIND'`/`'SEARCH'` 均在内而不含 `'FOO'` 或空串；`status_codes_and_methods_not_object_frozen_bool=true` 验证两张表 `Object.isFrozen` 均为 `false`。

后三条检查导出位置与 HTTP/2 常量精确值：`http_module_does_not_export_constants_property_bool=true` 确认 `http.constants === undefined`；`http2_method_and_header_pseudo_lowercase_strings_exact_bool=true` 精确比对 `HTTP2_METHOD_GET`/`POST` 和六个伪头/普通头常量的字符串值（伪头带 `:` 前缀、content-type 小写无冒号）；`http2_status_numeric_200_404_prefix_rule_and_nghttp2_codes_bool=true` 确认 `HTTP_STATUS_OK === 200`（数字）、`HTTP_STATUS_NOT_FOUND === 404`、`HTTP2_STATUS_OK === undefined`（带 2 的错误前缀名不存在）以及 `NGHTTP2_NO_ERROR === 0`、`NGHTTP2_INTERNAL_ERROR === 2`。

## 常见报错与排查对照

使用 Node.js HTTP 常量表时最容易犯的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `http.constants.HTTP_STATUS_OK` 查状态码 | `node:http` 模块没有 `constants` 属性（为 `undefined`），访问属性直接报错 | 状态码映射用 `http.STATUS_CODES[200]`；状态数字常量去 `http2.constants.HTTP_STATUS_OK` 取 |
| 写 `http2.constants.HTTP2_STATUS_OK` 查 HTTP/2 状态码常量 | `HTTP2_STATUS_` 前缀键不存在（`undefined`）——正确前缀是不带 2 的 `HTTP_STATUS_` | 用 `http2.constants.HTTP_STATUS_OK`（值为数字 `200`）配合 `HTTP2_HEADER_STATUS`（`':status'`） |
| 把 `http2.constants.HTTP_STATUS_OK` 当字符串 reason `'OK'` 用 | HTTP/2 状态常量值是数字 `200` 不是 `'OK'`，直接字符串拼接得不到短语 | 状态判断用数字比较；要英文短语用 `http.STATUS_CODES[code]` 查原因字符串 |
| 把 `http.METHODS` 当成冻结只读数组往里 `push` 自定义方法 | 它未做 `Object.freeze`，直接改会污染同进程全局共享的方法表 | 复制副本扩展（如 `[...http.METHODS, 'CUSTOM']` 或 `new Set`）放在自己模块里用 |
| 在 `STATUS_CODES[自定义非标准码]` 拼日志时不加 `undefined` 兜底 | 表内只有内置 63 个条目，未收录码查出 `undefined` 拼进字符串难看 | 用 `?? 'Unknown Status'` 空值兜底，或优先展示响应自带的 `statusMessage` |
| 用 `'Content-Type'` 大写键去索引 HTTP/2 收到的 headers 对象 | HTTP/2 头字段名均为小写存储，`HTTP2_HEADER_CONTENT_TYPE` 是 `'content-type'` | 用 `http2.constants` 的常量键索引，或统一转小写后访问 |

## 进阶验证：`http2.constants` 240 键规模、跨表状态码数字到短语映射、方法全大写唯一性、伪头冒号规则、更多状态数字常量与 nghttp2 错误码整数特征

进阶脚本围绕跨模块常量交叉引用、集合性质与 HTTP/2 协议规范对应关系补充 10 组只读断言，跨独立沙盒运行全部稳定输出 `true`。

```javascript
import http from 'node:http';
import http2 from 'node:http2';

const checks = {};
const sc = http.STATUS_CODES;
const m = http.METHODS;
const h2 = http2.constants;

checks['http2_constants_total_own_keys_240_bool'] = (Object.keys(h2).length === 240);

checks['http2_numeric_status_maps_to_http1_reason_phrase_cross_lookup_bool'] = (
  sc[h2.HTTP_STATUS_OK] === 'OK' && sc[h2.HTTP_STATUS_NOT_FOUND] === 'Not Found' &&
  typeof h2.HTTP_STATUS_OK === 'number' && typeof sc[h2.HTTP_STATUS_OK] === 'string'
);

checks['methods_all_uppercase_nonempty_strings_and_unique_entries_bool'] = (
  m.every((s) => typeof s === 'string' && s.length > 0 && s === s.toUpperCase()) &&
  new Set(m).size === m.length
);

checks['methods_spread_sorted_copy_matches_original_order_bool'] = (
  [...m].sort().join(',') === m.join(',')
);

checks['status_codes_all_values_nonempty_strings_and_100_continue_key_bool'] = (
  Object.values(sc).every((v) => typeof v === 'string' && v.length > 0) &&
  typeof sc[100] === 'string' && sc[100].length > 0
);

checks['http2_pseudo_header_values_start_colon_regular_headers_lowercase_no_colon_bool'] = (
  [h2.HTTP2_HEADER_METHOD, h2.HTTP2_HEADER_SCHEME, h2.HTTP2_HEADER_AUTHORITY, h2.HTTP2_HEADER_PATH, h2.HTTP2_HEADER_STATUS].every((s) => s.startsWith(':'))
  && !h2.HTTP2_HEADER_CONTENT_TYPE.startsWith(':') && h2.HTTP2_HEADER_CONTENT_TYPE === h2.HTTP2_HEADER_CONTENT_TYPE.toLowerCase()
);

checks['http2_more_status_constants_match_standard_codes_bool'] = (
  h2.HTTP_STATUS_CREATED === 201 && h2.HTTP_STATUS_NO_CONTENT === 204 &&
  h2.HTTP_STATUS_MOVED_PERMANENTLY === 301 && h2.HTTP_STATUS_INTERNAL_SERVER_ERROR === 500
);

checks['module_constant_property_references_stable_across_access_bool'] = (
  http.METHODS === http.METHODS && http.STATUS_CODES === http.STATUS_CODES
);

checks['status_codes_hasownproperty_exact_404_true_999_false_bool'] = (
  Object.prototype.hasOwnProperty.call(sc, '404') === true &&
  Object.prototype.hasOwnProperty.call(sc, '999') === false &&
  Object.keys(sc).includes('200') && !Object.keys(sc).includes('200.0')
);

checks['nghttp2_protocol_error_positive_integer_and_error_codes_distinct_bool'] = (
  Number.isInteger(h2.NGHTTP2_PROTOCOL_ERROR) && h2.NGHTTP2_PROTOCOL_ERROR > 0 &&
  h2.NGHTTP2_PROTOCOL_ERROR !== h2.NGHTTP2_NO_ERROR && h2.NGHTTP2_INTERNAL_ERROR !== h2.NGHTTP2_NO_ERROR
);

if (Object.keys(checks).length !== 10) throw new Error('key count ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
http2_constants_total_own_keys_240_bool=true
http2_numeric_status_maps_to_http1_reason_phrase_cross_lookup_bool=true
methods_all_uppercase_nonempty_strings_and_unique_entries_bool=true
methods_spread_sorted_copy_matches_original_order_bool=true
status_codes_all_values_nonempty_strings_and_100_continue_key_bool=true
http2_pseudo_header_values_start_colon_regular_headers_lowercase_no_colon_bool=true
http2_more_status_constants_match_standard_codes_bool=true
module_constant_property_references_stable_across_access_bool=true
status_codes_hasownproperty_exact_404_true_999_false_bool=true
nghttp2_protocol_error_positive_integer_and_error_codes_distinct_bool=true
```

前三条从整体规模、交叉映射与集合纯度验证：`http2_constants_total_own_keys_240_bool=true` 实测 `Object.keys(http2.constants).length` 精确为 `240`；`http2_numeric_status_maps_to_http1_reason_phrase_cross_lookup_bool=true` 用 `http2.constants` 的 `HTTP_STATUS_OK`/`NOT_FOUND` 数字常量作键去 `http.STATUS_CODES` 反查短语，精确得到 `'OK'` 和 `'Not Found'` 并同时验证类型一边是 `number` 一边是 `string`；`methods_all_uppercase_nonempty_strings_and_unique_entries_bool=true` 检查 `METHODS` 全部 35 个元素都是非空全大写字符串且 `new Set(m).size` 等于 `m.length`（无重复项）。

第四到第六条检查排序自洽、值非空与伪头规范：`methods_spread_sorted_copy_matches_original_order_bool=true` 验证把展开副本排序后与 `http.METHODS` 原序拼接完全一致（证明原表已排好序）；`status_codes_all_values_nonempty_strings_and_100_continue_key_bool=true` 检查 `Object.values(sc)` 每个值都是非空字符串且 `'100'` 状态码对应非空字符串值；`http2_pseudo_header_values_start_colon_regular_headers_lowercase_no_colon_bool=true` 验证五个伪头常量值全部以 `:` 开头，而普通头 `HTTP2_HEADER_CONTENT_TYPE` 不以 `:` 开头且全部小写。

后四条覆盖更多状态数字、引用稳定与错误码数值特征：`http2_more_status_constants_match_standard_codes_bool=true` 确认 `HTTP_STATUS_CREATED === 201`、`NO_CONTENT === 204`、`MOVED_PERMANENTLY === 301`、`INTERNAL_SERVER_ERROR === 500` 四个数字常量精确匹配；`module_constant_property_references_stable_across_access_bool=true` 验证多次读取 `http.METHODS` 和 `http.STATUS_CODES` 属性返回的都是同一个引用对象；`status_codes_hasownproperty_exact_404_true_999_false_bool=true` 确认自有键存在性判断精确且键列表含 `'200'` 但不含非标准写法 `'200.0'`；`nghttp2_protocol_error_positive_integer_and_error_codes_distinct_bool=true` 验证 `NGHTTP2_PROTOCOL_ERROR` 为正整数且与 `NGHTTP2_NO_ERROR`（0）和 `NGHTTP2_INTERNAL_ERROR`（2）均不相同。

## 注意事项与适用边界

- 本文列出的具体规模数字（`STATUS_CODES` 63 键、`METHODS` 35 项、`http2.constants` 240 键）是 **Node.js v26.13.1** 的本机精确快照；升级 Node 主/次版本时标准方法或新状态码收录数量可能增减——生产代码做业务判断应基于成员存在性或状态码区间，不要对总数写死运行期断言。
- 虽然 `STATUS_CODES` 和 `METHODS` 当前未做 `Object.freeze` 冻结（可修改），但这属于共享模块单例数据——在你的模块里直接修改它们属于隐式全局副作用，任何需要自定义增删的场景请务必使用数组展开或 `new Set` 创建自己的副本。
- HTTP/1 的 reason phrase 在代理转发、自定义响应和非标准服务场景下可能与 `STATUS_CODES` 标准文案不同（例如自定义英文说明或空 reason）——业务分支判断永远以状态码数字为准，reason 短语只用于日志与展示。
- HTTP/2 规范要求头字段名小写传输（伪头以 `:` 开头但伪头名内小写），`http2.constants` 中伪头与普通头常量值本身已全部符合该规则；如果你手工拼 HTTP/2 头对象时混入大写键名，Node `http2` 层会拒绝或报错，用内置常量做键可避免此类违规。

