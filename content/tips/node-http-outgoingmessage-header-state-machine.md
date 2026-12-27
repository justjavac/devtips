---
title: Node OutgoingMessage 头表状态机实测
slug: node-http-outgoingmessage-header-state-machine
summary: OutgoingMessage 头表小写存键，首次 append 存标量，裸 end 报未实现
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-18'
publishedAt: '2026-08-18'
tags:
- nodejs
- http
- headers
- security
- stdlib
---

在 Node.js 里想脱离网络单独测试 HTTP 头字段的增删改查与合法性校验时，可以直接实例化 `http.OutgoingMessage` 在纯内存里当一台头表状态机用。

`http.OutgoingMessage` 是 `http.ClientRequest`（客户端请求）与 `http.ServerResponse`（服务端响应）的共同基类，这两类对象对外暴露的 `setHeader`、`getHeader`、`removeHeader` 等头字段 API 与内建安全校验，源头都在这个基类上。站内已有的 HTTP 网络文章大多围绕监听端口、发请求或解析 `fetch` 响应展开；本篇全程不调 `http.request`、不建服务器、不用 `fetch`、不开端口，只对 `new http.OutgoingMessage()` 实例调用内存头表方法。

为什么值得专门测一个基类的裸实例？因为它身上同时存在「完整可用的头字段机制」和「刻意留空的网络发送边界」：七个头方法、小写键规范化、大小写不敏感覆盖、`appendHeader` 合并、`getHeaders` 快照与严格的 token 和字符合法性校验全部正常工作；但基类原型上没有 `writeHead` 方法，对裸实例调用 `end` 会同步抛出错误码 `ERR_METHOD_NOT_IMPLEMENTED`。这恰好帮我们从网络收发细节里把「HTTP 头字段容器状态机」这一层单独剥出来观察。

本机 Node.js v26.13.1 实测还挖出几个极易被文档简述掩盖的细节：第一次调用 `appendHeader` 在内存里存的居然是单值字符串而不是数组，第二次追加才升级成数组；`getHeaders()` 返回的是顶层键的浅拷贝，但里面的数组值仍与内部共享引用；头值里的水平制表符允许，裸中文字符反而因为超出 Latin1 范围抛 `ERR_INVALID_CHAR`。下面全部结论都由零网络的纯内存断言验证。

## 操作与核心参数

核心代码用 ES 模块语法从 `node:http` 导入默认对象，纯内存实例化两个 `OutgoingMessage`：主实例依次演示大小写不敏感覆盖、`appendHeader` 合并成数组、`removeHeader` 按大小写不敏感名删除，以及三类非法写入分别抛出的错误码；另一个干净实例单独调用 `end` 验证抽象方法错误码与状态标志未变，并打印 `writeHead` 的类型和子类原型链继承结果。

输出中值得逐行对照的是：`first_append_is_array false` 直接展示了首次 `appendHeader` 在内存里存的是字符串而非数组；三次 `rejected` 依次打印 `ERR_INVALID_HTTP_TOKEN`、`ERR_INVALID_CHAR`（CRLF 注入值）、`ERR_INVALID_CHAR`（中文头值）；最后 `end_error ERR_METHOD_NOT_IMPLEMENTED false false` 说明 `end` 同步抛错后 `writableEnded` 和 `headersSent` 依然都是 false。

```javascript
import http from 'node:http';
const msg = new http.OutgoingMessage();
console.log('initial', msg.headersSent, JSON.stringify(msg.getHeaders()));
msg.setHeader('X-Custom-Key', 'one');
msg.setHeader('x-custom-key', 'two');
console.log('overwrite', msg.getHeader('X-CUSTOM-KEY'), JSON.stringify(msg.getHeaders()));
msg.appendHeader('X-Multi', 'a');
msg.appendHeader('x-multi', 'b');
console.log('append', JSON.stringify(msg.getHeader('x-multi')));
const firstOnly = new http.OutgoingMessage();
firstOnly.appendHeader('X-Single', 'solo');
console.log('first_append_is_array', Array.isArray(firstOnly.getHeader('x-single')));
msg.removeHeader('X-CUSTOM-KEY');
console.log('after_remove', msg.hasHeader('x-custom-key'), JSON.stringify(msg.getHeaderNames()));
for (const [name, val] of [['bad header', 'x'], ['x-crlf', 'a\r\nb'], ['x-cjk', '\u4e2d']]) {
  try {
    msg.setHeader(name, val);
    console.log('unexpected_ok');
  } catch (e) {
    console.log('rejected', e.code);
  }
}
const fresh = new http.OutgoingMessage();
try {
  fresh.end('hi');
} catch (e) {
  console.log('end_error', e.code, fresh.writableEnded, fresh.headersSent);
}
console.log('write_head_type', typeof fresh.writeHead);
console.log('proto_chain', http.ClientRequest.prototype instanceof http.OutgoingMessage);
```

| 纯内存实测行为与边界 | 作用与定位 | 纯内存实测行为与边界 |
|---|---|---|
| `setHeader(name, value)` | 设置头字段值并覆盖同名旧值；名称大小写不敏感，返回实例自身可链式调用 | 存储键统一转小写；覆盖数组或单值；名称非法抛 token 错、值非法抛 char 错 |
| `appendHeader(name, value)` | 向同名头追加一个值；首次写入不存在的头时直接写入该值 | 第一次调用内存存标量（非数组），第二次起合并成数组；返回实例自身可链式调用 |
| `getHeader(name)` | 按大小写不敏感名称读取当前内存头值 | 不存在返回 `undefined`；值类型保留写入时的原始类型（数字仍是数字） |
| `getHeaders()` 与 `getHeaderNames()` | 前者返回键为小写的头对象，后者返回小写名称数组 | 每次 `getHeaders` 返回新顶层对象，但数组值引用共享；名称列表保持插入顺序 |
| `hasHeader(name)` 与 `removeHeader(name)` | 前者布尔判断头是否存在；后者大小写不敏感删除指定头 | `hasHeader` 返回严格 boolean；删除不存在头不报错，`removeHeader` 返回 `undefined` |
| `headersSent` 与 `writableEnded` | 反映消息是否已发送头、是否已结束写入的生命周期标志 | 纯内存头方法调用全程不改变二者，初始均为 false，裸 `end` 抛错后仍均为 false |
| `writeHead` 与 `end(...)` 边界 | 基类只负责头表容器与通用状态，具体协议渲染和套接字写出由子类实现 | 基类原型无 `writeHead`（typeof 为 undefined）；裸实例调 `end` 抛未实现错误码 |
| 继承关系与纯内存实例化方式对照 | `ClientRequest` 与 `ServerResponse` 继承共享基类的头表机制 | 两个子类原型 `instanceof` 基类均为 true；直接 `new` 基类无需套接字参数 |

## 在中间件与测试里离线预检响应头合法性

在开发 Node.js 服务端框架的中间件、响应头装饰器或内部工具库时，经常遇到一类需求：框架上层想给最终响应预置一批默认头、根据配置追加 `Set-Cookie` 之类的多值头、或者在单元测试里验证「某个用户输入会不会触发非法头名或 CRLF 注入异常」，但你并不想真的起一个 HTTP 服务去监听端口，也不想真的发出网络请求。很多测试因此拉起 `http.createServer` 再用 `fetch` 请求一次本地端口，不仅慢，还引入了端口占用、事件循环关闭句柄、异步时序和 CI 并发冲突等不稳定因素。

用纯内存的 `new http.OutgoingMessage()` 就能把「头字段组合逻辑」从「网络写出」里剥离出来做毫秒级单测。操作步骤非常直接：先实例化一个干净的 `http.OutgoingMessage` 对象，用 `setHeader` 写入固定覆盖型头（比如内容类型、自定义追踪标记），用 `appendHeader` 处理需要累积的多值头，用 `getHeaderNames()` 和 `getHeaders()` 检查当前键名是否都规范化成了小写、覆盖有没有意外多出重复键。接着模拟不可信来源的输入：把头名含空格、头值夹带 CRLF 回车换行、或者自定义头值里直接塞了未经编码的中文文本分别交给 `setHeader`，用 `try/catch` 接住并断言 `err.code` 分别等于 `ERR_INVALID_HTTP_TOKEN` 或 `ERR_INVALID_CHAR`，然后核对 `getHeaders()` 确认失败的写入完全没有污染已有头表。

预期结果和工程收益有三点。第一，所有断言都是同步的、确定性的，没有任何异步等待和网络句柄清理，跑几百个用例也只需要极短时间。第二，你能提前暴露两类上线后才会咬人的问题：一类是下游代码把 `getHeader` 或 `getHeaders()` 的值当成必定存在的字符串或必定是数组来处理（比如直接 `.split` 或 `.push`），实测首次 `appendHeader` 返回标量或 `getHeader` 缺失返回 `undefined` 时就会立刻暴露这类崩溃；另一类是把 `getHeaders()` 返回对象当成完全独立的深拷贝快照随意修改其中数组，结果悄悄改动了消息内部状态。至于真正往套接字发送 HTTP 字节的行为，仍应交给真实的 `ServerResponse` 或 `ClientRequest` 子类去承载，裸 `OutgoingMessage` 只承担头表验证这一层职责。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import http from 'node:http';
import { OutgoingMessage } from 'node:http';

function runChecks(checks) {
  const out = [];
  for (const [key, fn] of checks) {
    let ok = false;
    try {
      ok = fn() === true;
    } catch {
      ok = false;
    }
    out.push([key, ok]);
  }
  const keys = new Set(out.map(([k]) => k));
  if (out.length !== 10 || keys.size !== 10 || !out.every(([, v]) => v)) {
    const failed = out.filter(([, v]) => !v).map(([k]) => k).join(',');
    throw new Error('checks failed: ' + failed);
  }
  for (const [k] of out) {
    process.stdout.write(k + '=true\n');
  }
}

runChecks([
  ['export_and_proto_methods', () => {
    const names = ['setHeader', 'appendHeader', 'getHeader', 'getHeaders', 'getHeaderNames', 'hasHeader', 'removeHeader'];
    const msg = new http.OutgoingMessage();
    return typeof http.OutgoingMessage === 'function'
      && OutgoingMessage === http.OutgoingMessage
      && msg instanceof http.OutgoingMessage
      && names.every((n) => typeof http.OutgoingMessage.prototype[n] === 'function');
  }],
  ['initial_state_empty_headers', () => {
    const msg = new http.OutgoingMessage();
    return msg.headersSent === false
      && msg.writableEnded === false
      && JSON.stringify(msg.getHeaders()) === '{}'
      && Array.isArray(msg.getHeaderNames())
      && msg.getHeaderNames().length === 0;
  }],
  ['set_header_case_insensitive_overwrite', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-Custom-Key', 'one');
    msg.setHeader('x-custom-key', 'two');
    return msg.getHeader('X-CUSTOM-KEY') === 'two'
      && msg.getHeader('x-custom-key') === 'two'
      && JSON.stringify(msg.getHeaders()) === '{"x-custom-key":"two"}'
      && Object.keys(msg.getHeaders()).length === 1
      && JSON.stringify(msg.getHeaderNames()) === '["x-custom-key"]';
  }],
  ['set_header_chainable_return', () => {
    const msg = new http.OutgoingMessage();
    const ret = msg.setHeader('X-A', '1');
    const rmRet = msg.removeHeader('X-A');
    return ret === msg && rmRet === undefined && msg.getHeader('missing') === undefined;
  }],
  ['append_header_two_values_array', () => {
    const msg = new http.OutgoingMessage();
    msg.appendHeader('X-Multi', 'a');
    msg.appendHeader('x-multi', 'b');
    const val = msg.getHeader('x-multi');
    return Array.isArray(val)
      && JSON.stringify(val) === '["a","b"]'
      && JSON.stringify(msg.getHeaderNames()) === '["x-multi"]'
      && msg.hasHeader('x-multi') === true
      && msg.hasHeader('nope') === false
      && typeof msg.hasHeader('nope') === 'boolean';
  }],
  ['remove_header_case_insensitive', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-Custom-Key', 'two');
    msg.appendHeader('X-Multi', 'a');
    msg.appendHeader('x-multi', 'b');
    msg.removeHeader('X-CUSTOM-KEY');
    msg.removeHeader('never-set');
    return msg.hasHeader('x-custom-key') === false
      && msg.getHeader('x-custom-key') === undefined
      && JSON.stringify(msg.getHeaderNames()) === '["x-multi"]';
  }],
  ['invalid_name_token_error', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('x-keep', '1');
    const badNames = ['bad header name with space', '', 'Bad:Name'];
    for (const n of badNames) {
      let code = null;
      let isErr = false;
      try {
        msg.setHeader(n, 'x');
      } catch (e) {
        code = e.code;
        isErr = e instanceof Error;
      }
      if (code !== 'ERR_INVALID_HTTP_TOKEN' || !isErr) return false;
    }
    return JSON.stringify(msg.getHeaders()) === '{"x-keep":"1"}'
      && msg.getHeaderNames().length === 1;
  }],
  ['crlf_value_char_error', () => {
    const msg = new http.OutgoingMessage();
    const badVals = ['a\r\nb', 'a\rb', 'a\nb', 'a\0b'];
    for (const v of badVals) {
      let code = null;
      try {
        msg.setHeader('x-bad-val', v);
      } catch (e) {
        code = e.code;
      }
      if (code !== 'ERR_INVALID_CHAR') return false;
    }
    return msg.hasHeader('x-bad-val') === false && msg.getHeaderNames().length === 0;
  }],
  ['no_write_head_end_not_implemented', () => {
    const msg = new http.OutgoingMessage();
    const protoNoWh = typeof msg.writeHead === 'undefined'
      && typeof http.OutgoingMessage.prototype.writeHead === 'undefined';
    let code = null;
    try {
      msg.end('hi');
    } catch (e) {
      code = e.code;
    }
    return protoNoWh && code === 'ERR_METHOD_NOT_IMPLEMENTED'
      && msg.writableEnded === false && msg.headersSent === false;
  }],
  ['subclass_prototype_chain', () => {
    return http.ClientRequest.prototype instanceof http.OutgoingMessage
      && http.ServerResponse.prototype instanceof http.OutgoingMessage;
  }],
]);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_and_proto_methods=true
initial_state_empty_headers=true
set_header_case_insensitive_overwrite=true
set_header_chainable_return=true
append_header_two_values_array=true
remove_header_case_insensitive=true
invalid_name_token_error=true
crlf_value_char_error=true
no_write_head_end_not_implemented=true
subclass_prototype_chain=true
```

![Node OutgoingMessage 头表状态机实测 终端实测输出截图](/images/node-http-outgoingmessage-header-state-machine-output.png)

基础脚本十行输出全为 true，每一行都直接基于纯内存实例断言，没有任何网络调用。第一行 `export_and_proto_methods=true` 验证了模块导出与原型方法布局：`typeof http.OutgoingMessage` 是 `function`，ES 模块命名导入的 `OutgoingMessage` 与默认导出的 `http.OutgoingMessage` 是同一个类；`setHeader`、`appendHeader`、`getHeader`、`getHeaders`、`getHeaderNames`、`hasHeader`、`removeHeader` 这七个方法全部定义在 `http.OutgoingMessage.prototype` 上且类型都是 `function`，直接 `new` 出来的实例满足 `instanceof`。第二行 `initial_state_empty_headers=true` 记录初始干净状态：`headersSent` 为 false、`writableEnded` 为 false、`getHeaders()` 序列化后是空对象 `{}`、`getHeaderNames()` 是长度为 0 的真数组。

第三到第六行覆盖核心读写语义。`set_header_case_insensitive_overwrite=true` 连续用 `X-Custom-Key` 设 `one`、用 `x-custom-key` 设 `two`，再用全大写 `X-CUSTOM-KEY` 读取，读回的是 `「two」` 而不是 `「one」`，证明查找和覆盖都不区分大小写；同时 `JSON.stringify` 后的 `getHeaders()` 精确是 `{"x-custom-key":"two"}`，`getHeaderNames()` 精确是 `["x-custom-key"]`，键名被统一存成小写且只保留一个键，不会出现大小写两份并存的情况。`set_header_chainable_return=true` 验证 `setHeader` 返回实例自身（可链式调用），而 `removeHeader` 返回 `undefined`、查询不存在的头 `getHeader` 返回 `undefined`（不是 `null` 也不是空字符串）。`append_header_two_values_array=true` 确认连续两次 `appendHeader` 混用大小写名后，`getHeader(“x-multi”)` 是精确包含 `a` 和 `b` 两元素且保序的数组，`hasHeader` 对存在的头返回 true、对不存在的头返回 false 且返回类型严格是 boolean。`remove_header_case_insensitive=true` 验证按大写名删除小写存储头后 `hasHeader` 变 false、`getHeaderNames()` 只剩剩下的 `["x-multi"]`，且删除一个从未设置过的名字不会抛错。

第七和第八行聚焦内建安全校验，这两组报错码是 Node HTTP 层防注入的基石。`invalid_name_token_error=true` 依次测试三种非法头名：含空格的 `「bad header name with space」`、空字符串 `""`、带冒号的 `「Bad:Name」`，三者全部同步抛错且 `e.code` 精确为 `ERR_INVALID_HTTP_TOKEN`、`e instanceof Error` 为 true——HTTP 字段名必须满足 RFC token 字符规范，空格、分隔符冒号和空名都不合法。失败后检查实例的头表仍然只有之前合法设置的 `x-keep`，非法头名没有留下任何残留键。`crlf_value_char_error=true` 测试四种携带危险控制字符的值：CRLF 组合 `\r\n`、单独回车 `\r`、单独换行 `\n` 以及 NUL 空字节，四个值全部抛 `e.code` 为 `ERR_INVALID_CHAR`，且 `hasHeader` 检查目标头仍不存在。这里防止的正是 HTTP 响应拆分与头走私攻击：如果头值里能塞进换行，攻击者就能伪造一条新的响应头或把响应体提前截断，而 `setHeader` 在写入内存表的第一时间就把控制字符拦住了。

最后两行界定基类的抽象边界与继承位置。`no_write_head_end_not_implemented=true` 验证 `typeof msg.writeHead` 和原型上的 `typeof writeHead` 都是 `undefined`——`writeHead` 不是公共基类的方法，不能拿着基类引用就假设它有这个方法；随后对一个干净的 `new` 实例调用 `msg.end("hi")` 同步抛错，`e.code` 精确为 `ERR_METHOD_NOT_IMPLEMENTED`，并且抛错之后 `msg.writableEnded` 和 `msg.headersSent` 依然都是 false——失败调用没有把生命周期标志提前翻成已结束或已发送。`subclass_prototype_chain=true` 用纯原型链判断确认 `http.ClientRequest.prototype` 与 `http.ServerResponse.prototype` 都 `instanceof` `http.OutgoingMessage`（两个都是 true），这从类型结构上印证了它正是客户端请求与服务端响应共享头表逻辑的共同父类，只是真实发送消息体的方法要由两个子类各自补齐。

## 常见报错与排查对照

使用 `http.OutgoingMessage` 或其子类头方法时，绝大多数报错都集中在 `code` 属性可区分的几类错误码上，外加「把返回值类型想当然」导致的非报错型逻辑错误。下表按本机 Node v26.13.1 实测的错误码、值形态与触发原因整理排查表，定位时优先打印 `err.code` 而不是匹配冗长的英文 `message` 文本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| err.code 为 ERR_INVALID_HTTP_TOKEN | 头名含空格、冒号、控制字符或为空白空串，不符合 RFC token 规则 | 头名只使用字母数字与连字符等合法 token 字符，先统一转小写规范化 |
| err.code 为 ERR_INVALID_CHAR（含 CRLF） | 头值里混入回车、换行或 NUL 控制字符，触发防注入拦截 | 拒绝或清洗用户输入中的换行与控制字符，绝不手写拼接协议头绕过校验 |
| err.code 为 ERR_INVALID_CHAR（中文值） | 头值里直接写入汉字等超出 Latin1 范围的 Unicode 字符 | 对头值做 URI 百分号编码（如 encodeURIComponent）后再写入自定义头 |
| err.code 为 ERR_METHOD_NOT_IMPLEMENTED | 对裸 `new http.OutgoingMessage()` 实例调用了 `end` 尝试发送 | 裸实例只用于头表操作与单测；真实发送改用 ServerResponse 或 ClientRequest |
| 假设 `writeHead` 存在调用报 TypeError | 在基类引用上直接调用只由子类提供的方法（基类原型无 `writeHead`） | 调用前先判断 typeof 是否为 function，或在具体子类实例上调用该方法 |
| 读取头值后直接当数组用 `.map` 抛错 | 首次 `appendHeader` 在内存里存的是标量字符串而非数组，或 `getHeader` 返回 undefined | 用数组初始化或显式做 `Array.isArray` 归一化，空值用可选链保护 |
| 修改 `getHeaders()` 结果意外改了内部头 | 误以为 `getHeaders` 是深拷贝，直接对返回对象里的数组执行 push 等原地修改 | 把返回对象当只读快照；要改头一律调 `setHeader` 或 `removeHeader` |
| 序列化前拿到数字或布尔造成拼接意外 | 在内存头表里存入数字等非字符串值时，`getHeader` 保留原始类型未转字符串 | 读取后按业务需要显式 `String` 转换，或写入时统一约定字符串值 |

## 解剖 append 首值与浅快照边界

进阶脚本深入十个平时看入门示例看不到的角落：首次 `appendHeader`（含 `Set-Cookie` 名）到底存标量还是数组、`setHeader` 与 `appendHeader` 交替时的覆盖与合并顺序、怎样用空数组初始化让多值头从第一次追加起就保持数组形态、数字值在内存头表中的类型保留、`getHeaders()` 浅拷贝与嵌套数组引用共享的精确边界、Latin1 范围允许与中文值拒绝的对比、校验失败的原子性（不污染头表）、头方法不改变发送标志、删除后重加是否干净、以及多实例之间的隔离与名称列表插入顺序。

所有断言都用 `import http from "node:http"` 与原生数组对象比较完成，零网络零文件 IO。理解这些行为之后，你在写多值头处理、头表克隆或封装中间件时就能精确避开隐式类型转换和引用泄漏。

```javascript
import http from 'node:http';

function runChecks(checks) {
  const out = [];
  for (const [key, fn] of checks) {
    let ok = false;
    try {
      ok = fn() === true;
    } catch {
      ok = false;
    }
    out.push([key, ok]);
  }
  const keys = new Set(out.map(([k]) => k));
  if (out.length !== 10 || keys.size !== 10 || !out.every(([, v]) => v)) {
    const failed = out.filter(([, v]) => !v).map(([k]) => k).join(',');
    throw new Error('checks failed: ' + failed);
  }
  for (const [k] of out) {
    process.stdout.write(k + '=true\n');
  }
}

runChecks([
  ['first_append_stores_single_value', () => {
    const msg = new http.OutgoingMessage();
    msg.appendHeader('X-Only', 'solo');
    const v1 = msg.getHeader('x-only');
    msg.appendHeader('x-only', 'second');
    const v2 = msg.getHeader('x-only');
    const sc = new http.OutgoingMessage();
    sc.appendHeader('Set-Cookie', 'k=1');
    const sc1 = sc.getHeader('set-cookie');
    sc.appendHeader('Set-Cookie', 'k2=2');
    const sc2 = sc.getHeader('set-cookie');
    return typeof v1 === 'string' && v1 === 'solo' && !Array.isArray(v1)
      && Array.isArray(v2) && JSON.stringify(v2) === '["solo","second"]'
      && sc1 === 'k=1' && !Array.isArray(sc1)
      && Array.isArray(sc2) && JSON.stringify(sc2) === '["k=1","k2=2"]';
  }],
  ['set_then_append_and_overwrite_array', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-C', '1');
    msg.appendHeader('X-C', '2');
    const afterSetAppend = JSON.stringify(msg.getHeader('x-c'));
    msg.setHeader('X-Arr', ['a', 'b']);
    msg.appendHeader('x-arr', 'c');
    const arrBeforeOverwrite = JSON.stringify(msg.getHeader('x-arr'));
    msg.setHeader('X-Arr', 'single');
    const arrAfterOverwrite = msg.getHeader('x-arr');
    return afterSetAppend === '["1","2"]'
      && arrBeforeOverwrite === '["a","b","c"]'
      && arrAfterOverwrite === 'single';
  }],
  ['set_header_init_empty_array_append', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-L', []);
    msg.appendHeader('x-l', 'v');
    const val = msg.getHeader('X-L');
    return Array.isArray(val) && val.length === 1 && val[0] === 'v'
      && JSON.stringify(msg.getHeaders()) === '{"x-l":["v"]}';
  }],
  ['value_type_preserved_in_memory', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-Num', 42);
    const single = msg.getHeader('x-num');
    const inHeaders = msg.getHeaders()['x-num'];
    msg.appendHeader('x-num', 7);
    const multi = msg.getHeader('X-NUM');
    return typeof single === 'number' && single === 42
      && typeof inHeaders === 'number' && inHeaders === 42
      && Array.isArray(multi) && multi.length === 2 && multi[0] === 42 && multi[1] === 7;
  }],
  ['get_headers_shallow_snapshot', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-M', ['a', 'b']);
    const h1 = msg.getHeaders();
    const h2 = msg.getHeaders();
    h1['x-new'] = 'nope';
    const topIsolated = !msg.hasHeader('x-new') && h1 !== h2;
    const sharedArr = h1['x-m'] === msg.getHeader('x-m');
    h1['x-m'].push('c');
    const afterPush = JSON.stringify(msg.getHeader('x-m'));
    msg.setHeader('X-M', 'fresh');
    const oldArrStill = JSON.stringify(h1['x-m']);
    const newHeader = msg.getHeader('x-m');
    return topIsolated && sharedArr && afterPush === '["a","b","c"]'
      && oldArrStill === '["a","b","c"]' && newHeader === 'fresh';
  }],
  ['latin1_tab_allowed_cjk_rejected', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('x-tab', 'a\tb');
    msg.setHeader('x-latin1', 'é');
    msg.setHeader('x-space-val', 'a b');
    let cjkCode = null;
    try {
      msg.setHeader('x-cjk', '中');
    } catch (e) {
      cjkCode = e.code;
    }
    return msg.getHeader('x-tab') === 'a\tb'
      && msg.getHeader('x-latin1') === 'é'
      && msg.getHeader('x-space-val') === 'a b'
      && cjkCode === 'ERR_INVALID_CHAR'
      && !msg.hasHeader('x-cjk');
  }],
  ['validation_errors_do_not_mutate', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-Keep', 'yes');
    msg.appendHeader('X-Multi', '1');
    msg.appendHeader('X-Multi', '2');
    const before = JSON.stringify(msg.getHeaders());
    const namesBefore = JSON.stringify(msg.getHeaderNames());
    const attempts = [
      ['bad name', 'v'],
      ['x-new-ok', 'bad\r\nval'],
      ['x-new-ok2', '中'],
    ];
    for (const [k, v] of attempts) {
      try {
        msg.setHeader(k, v);
      } catch {
      }
    }
    return JSON.stringify(msg.getHeaders()) === before
      && JSON.stringify(msg.getHeaderNames()) === namesBefore;
  }],
  ['header_apis_leave_sent_flags_untouched', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-A', '1');
    msg.appendHeader('X-A', '2');
    msg.getHeader('x-a');
    msg.getHeaders();
    msg.getHeaderNames();
    msg.hasHeader('x-a');
    const midOk = msg.headersSent === false && msg.writableEnded === false;
    msg.removeHeader('x-a');
    return midOk && msg.headersSent === false && msg.writableEnded === false;
  }],
  ['remove_header_then_readd_clean', () => {
    const msg = new http.OutgoingMessage();
    msg.setHeader('X-T', 'old');
    msg.removeHeader('x-t');
    const cleanAfterRemove = !msg.hasHeader('x-t')
      && msg.getHeader('x-t') === undefined
      && JSON.stringify(msg.getHeaderNames()) === '[]';
    msg.appendHeader('x-t', 'new1');
    const firstReadd = msg.getHeader('X-T');
    msg.appendHeader('X-T', 'new2');
    const secondReadd = JSON.stringify(msg.getHeader('x-t'));
    return cleanAfterRemove && firstReadd === 'new1' && secondReadd === '["new1","new2"]';
  }],
  ['instance_isolation_and_insertion_order', () => {
    const a = new http.OutgoingMessage();
    const b = new http.OutgoingMessage();
    a.setHeader('X-B', '1');
    a.setHeader('x-a', '2');
    const bClean = JSON.stringify(b.getHeaders()) === '{}';
    a.appendHeader('X-B', 'extra');
    const bStillClean = b.getHeaderNames().length === 0;
    return bClean && bStillClean
      && JSON.stringify(a.getHeaderNames()) === '["x-b","x-a"]'
      && a.getHeader('x-b') instanceof Array;
  }],
]);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
first_append_stores_single_value=true
set_then_append_and_overwrite_array=true
set_header_init_empty_array_append=true
value_type_preserved_in_memory=true
get_headers_shallow_snapshot=true
latin1_tab_allowed_cjk_rejected=true
validation_errors_do_not_mutate=true
header_apis_leave_sent_flags_untouched=true
remove_header_then_readd_clean=true
instance_isolation_and_insertion_order=true
```

第一组三行把 `setHeader` 与 `appendHeader` 的形态规则讲得明明白白。`first_append_stores_single_value=true` 实测首次对一个不存在的头调用 `appendHeader`（例如 `X-Only` 设 `solo`），内存里存的就是字符串 `"solo"`，`typeof` 为 `string`、`Array.isArray` 为 false；第二次再 `appendHeader` 时才升级成包含 `["solo","second"]` 的数组。对名字 `Set-Cookie` 做这个实验结果也完全相同：第一次键值一（k 为 1）是字符串，第二次键值二（k2 为 2）才变成 包含这两个 Cookie 字符串的两元素数组。这纠正了一个非常普遍的误解——「只要用 `appendHeader` 取出来的就一定是数组」，在只有 0 或 1 个值时它完全可能是字符串或 `undefined`。`set_then_append_and_overwrite_array=true` 接着验证交替规则：先 `setHeader` 存单值再 `appendHeader` 会合并成 `["1","2"]`；先 `setHeader` 存数组再 `appendHeader` 会把新值追加到数组末尾得到 `["a","b","c"]`；而对已经数组化的头再调 `setHeader` 传入单值 `single`，会直接把整个数组覆盖回字符串 `single`——`setHeader` 永远是整体替换，`appendHeader` 才是合并累积。`set_header_init_empty_array_append=true` 给出了消歧利器：如果代码希望多值头从第一次追加起就统一是数组，可以先 `setHeader` 传一个空数组 `[]` 初始化，再 `appendHeader` 时直接得到 `["v"]` 单元素数组，消费端就不必每次处理「标量还是数组」的分支了。

第二、三行深挖值的类型与 `getHeaders()` 的拷贝深度。`value_type_preserved_in_memory=true` 验证 `setHeader("X-Num", 42)` 之后 `getHeader` 返回的仍是数字 42（`typeof` 是 `number` 而非 `string`），`getHeaders()` 里存的也是数字 42；紧接着 `appendHeader` 传数字 7，得到的是两个数字组成的 `[42, 7]`。也就是说 `OutgoingMessage` 的内存头表并不在你调 `setHeader` 的那一刻把值字符串化，类型转换发生在子类真正渲染 HTTP 字节流的时候；如果你在内存头表测试里写了严格字符串相等断言，传数字值时就会踩到 数字 42 与字符串 42 不相等。`get_headers_shallow_snapshot=true` 揭示了更隐蔽的引用关系：连续两次调用 `getHeaders()` 返回的是两个不同的顶层对象，在返回对象上添加新键（如 `x-new`）不会影响内部头表（`hasHeader("x-new")` 仍为 false），说明顶层键集合是拷贝的；但返回对象里 `「x-m」` 对应的数组与 `getHeader(「x-m」)` 是同一个数组引用（恒等比较为 true），对这个返回数组执行 `push("c")` 之后，内部头值立刻变成了 `["a","b","c"]`！而随后用 `setHeader` 覆盖 `「x-m」` 时只是替换内部引用，旧快照里那个数组还是原内容。一句话总结：`getHeaders()` 是「键映射浅拷贝、值对象引用共享」，所以读它时请只读不要改里面的数组。

第四到第六行验证校验细节与原子性。`latin1_tab_allowed_cjk_rejected=true` 对比了六种值边界中几类反直觉的允许与拒绝：值里带水平制表符 Tab（`\t`）、带普通空格（`a b`）以及带 Latin1 字符 `é`（U+00E9）都能成功写入并原样读回；而直接写入汉字 `中`（U+4E2D）却抛出 `ERR_INVALID_CHAR` 且头不存在。原因在于 Node 的 HTTP 头值校验按 Latin1（ISO-8859-1）字节范围检查字符码位，大于 0xFF 的非 Latin1 字符会被拒绝——所以自定义头里想传中文标题或中文用户名，必须先做百分号编码（`encodeURIComponent`）或 Base64 编码，发送端编码、接收端解码，不能把原始汉字直接塞进 `setHeader`。`validation_errors_do_not_mutate=true` 验证了失败写入的原子性：在已有合法单值和合法数组头的状态下连续尝试三类非法写入并逐一捕获，前后两次 `JSON.stringify(getHeaders())` 字符串完全相等、`getHeaderNames()` 顺序列表也完全相等，失败的调用连半个键都不会写进头表。`header_apis_leave_sent_flags_untouched=true` 则确认从 `setHeader`、`appendHeader` 到查询和 `removeHeader` 全套内存头操作做完，`headersSent` 和 `writableEnded` 始终保持 false。

最后两行看生命周期收尾与实例间隔离。`remove_header_then_readd_clean=true` 先设 `X-T` 为 `old` 再按小写名删除，确认 `hasHeader` 为 false、`getHeader` 为 `undefined`、`getHeaderNames()` 回到空数组 `[]`；紧接着用 `appendHeader` 重加 `new1`，拿到的是干净的单值字符串 `「new1」`（没有残留旧值或旧数组），再追加 `new2` 才变成 `["new1","new2"]`——删除操作把头在内部表里的槽位彻底清掉了。`instance_isolation_and_insertion_order=true` 用两个独立 `new` 出来的实例互相对照：对第一个实例连续设置 `X-B`、`x-a` 再追加 `X-B` 的值，第二个实例的 `getHeaders()` 仍是 `{}`、头名列表长度仍为 0，证明每个实例拥有完全独立的内部头表映射；同时第一个实例的 `getHeaderNames()` 精确为 `["x-b","x-a"]`，展示名称列表既按小写规范化，又保持了先 `x-b` 后 `x-a` 的插入顺序。

## 注意事项与适用边界

- 裸 `new http.OutgoingMessage()` 只适合内存头表测试：无 `writeHead` 且 `end` 抛 `ERR_METHOD_NOT_IMPLEMENTED`，不能用于发送网络数据。
- 首次 `appendHeader` 在内存里存标量字符串，二次追加才变数组；读取多值前先用 `Array.isArray` 归一化或先初始化空数组。
- 头值只允许 Latin1 范围内字符与合法空白如 Tab，直接写中文会抛 `ERR_INVALID_CHAR`；CRLF 注入值同样抛该错误码，自定义中文头内容需先做百分号或 Base64 编码。
- `getHeaders()` 返回的是顶层键的浅拷贝而非深拷贝：增删返回对象的键不影响原消息，但对返回对象里的数组值做原地修改会同步改到内部头表，务必当只读快照使用。

