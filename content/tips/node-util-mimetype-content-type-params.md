---
title: util.MIMEType 解析 Content-Type：参数空格与接口边界
slug: node-util-mimetype-content-type-params
summary: MIMEType 主类型转小写而参数值保留大小写，参数等号前空格会丢参数，MIMEParams 无 size。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-31'
publishedAt: '2026-08-31'
tags:
- nodejs
- mime
- content-type
- http
- web-api
---

用 Node.js 内置 `node:util` 模块里的 WHATWG 标准 `util.MIMEType` 与 `util.MIMEParams` 类解析和修改 `Content-Type` 头，讲透大小写规范化、引号内分号解析、重复参数取舍，以及参数空格和 `MIMEParams` 接口边界的反直觉细节。

这不是第三方 `mime` 包，也不是用来猜扩展名的 `mime-types` 工具函数，而是 WHATWG MIME 标准对应的解析器类（Node 26 已内置稳定提供）。日常处理 HTTP 响应头或 multipart 请求头时，很多代码图省事直接 `header.split(';')` 再用正则匹配 `charset=...` 或 `boundary=...`——一旦参数值带引号、引号里又嵌了分号或转义双引号，或者参数顺序和大小写不标准，手写 split 很容易切错。`MIMEType` 本来就是干这个的，但它的序列化格式、参数缺失返回值和 `MIMEParams` 的方法表跟浏览器里的 `URLSearchParams` 有不少差异，凭肌肉记忆写代码必踩坑。

本篇所有结论都在 Node.js v26.13.1（Windows）实测核对。你会看到几个非常容易写错的事实：解析后的 `type` 与 `subtype` 转小写、参数键查询大小写不敏感，但**参数值保留原始大小写**（比如 `'UTF-8'` 不会变成 `'utf-8'`）；`m.toString()` 拼参数时**分号后面没有空格**；参数名和 `=` 之间夹空格会让**整个参数被静默丢弃**，而 `=` 后面多一个空格反而会被保留进参数值里并触发引号包裹；同名参数重复出现时**第一个胜出**而不是最后一个覆盖。

另外我们还纠正两个常见猜测：第一，`MIMEType` 的 `.type` 和 `.subtype` 并不是「只读 getter」——原型描述符上确实有 setter，可以直接赋值修改并实时联动 `.essence` 和 `.toString()`，只是非法值会抛带 `ERR_INVALID_MIME_SYNTAX` 错误码的 `TypeError`；而 `.essence` 和 `.params` 才是没有 setter 的只读访问器。第二，`MIMEParams` 没有 `.size`、没有 `.append()`、没有 `.getAll()`、连 `.forEach()` 都没有，也不是 `URLSearchParams` 的实例——把 `URLSearchParams` 那套写法照搬过来会直接报 `TypeError`。

## 操作与核心参数

下面这段核心代码演示 `MIMEType` 的基本解析（`essence`、大小写保留的 `charset`、去掉引号的 `boundary`）、引号内分号与转义双引号参数、重复参数先出现者胜出、缺失参数返回 `null`、非法 MIME 构造抛出的错误码，以及修改 `params` 后外层 `toString()` 实时联动和 `toJSON()` 返回字符串的行为。所有预期异常都用 `try/catch` 捕获错误码，不会向外抛出或污染 stderr。

```javascript
import { MIMEType, MIMEParams } from 'node:util';
const BS = String.fromCharCode(92);

const m = new MIMEType('Text/HTML; Charset="UTF-8"; boundary="abc123"');
console.log('essence=' + m.essence);
console.log('charset=' + m.params.get('charset') + ',size=' + m.params.size);
console.log('boundary=' + m.params.get('BOUNDARY'));

const mQ = new MIMEType('text/plain; note="a;b"; file="x' + BS + '"y.txt"');
console.log('note=' + mQ.params.get('note') + '|file=' + mQ.params.get('file'));

const mD = new MIMEType('text/plain;a=1;a=2');
console.log('dup_first=' + mD.params.get('a') + '|count=' + [...mD.params].length);
console.log('missing_is_null=' + (mD.params.get('nope') === null));

let code = 'NONE';
try { new MIMEType('text / plain'); } catch (e) { code = e.code; }
console.log('bad_syntax_code=' + code);

const mMut = new MIMEType('text/plain;a=1;b=2');
mMut.params.set('a', '9');
mMut.params.delete('b');
console.log('after_mut_toString=' + mMut.toString());
console.log('params_toJSON_type=' + typeof mMut.params.toJSON() + '|mime_toJSON=' + JSON.stringify(mMut.toJSON()));
```

| 实测结果与边界提醒 | 行为规则 | 实测结果与边界提醒 |
|---|---|---|
| `new MIMEType(input)` 构造 | 按 WHATWG MIME 语法解析输入字符串，同步返回实例 | 非法输入（含空串、无参调用）抛 `TypeError` 且 `code` 为 `ERR_INVALID_MIME_SYNTAX` |
| `.type` / `.subtype` 属性与赋值 | 原型 getter + setter；解析时自动转小写，赋值时会重新校验语法 | 赋 `'application'` 等合法值实时生效；赋带空格非法值抛错且保持原值不变 |
| `.essence` 与 `.params` 访问器 | 只有 getter 没有 setter（只读访问器），但 `params` 对象内部可修改 | 严格模式 ESM 下直接给 `.essence` 或 `.params` 赋值抛 `TypeError` |
| `params.get(key)` 与 `has(key)` | 键名大小写不敏感，返回参数原始大小写值并剥掉外围引号 | 找不到参数时返回 `null`（不是 `undefined`），用 `=== null` 或 `??` 处理 |
| 参数名与 `=` 之间的空格 | 如 `charset =utf-8` 中参数名后夹空格 | 整个参数不被识别而丢弃，`get` 返回 `null`，`.toString()` 里也没有它 |
| `=` 后的前导空格与空值写法 | `charset= utf-8` 或 `a=` 与 `b=""` 对比 | `=` 后空格保留进值 `' utf-8'`；裸 `a=` 参数被丢弃，引号空值 `b=""` 保留为 `""` |
| `params.set` / `delete` / `keys` 等 | 原型上共 9 个方法，键名操作大小写不敏感，修改实时反映到外层 | 同名参数修改保持原位置；`set` 非法参数名抛 `ERR_INVALID_MIME_SYNTAX` |
| `toString()` / `toJSON()` 序列化 | 分号后无空格；值含特殊字符时自动加双引号并转义内部双引号 | `params.toJSON()` 与 `m.toJSON()` 返回的都是字符串而非普通对象 |

## 网关解析 Content-Type 与上传边界

假设你在写一个基于 Node 内置 `node:http` 的轻量网关或响应测试工具，需要完成三件高频任务：判断上游响应体的 MIME 类型是不是 `text/html`（决定走 HTML 清洗还是原样透传）、从响应头提取 `charset` 参数决定用哪种字符集解码响应体（缺省按 `utf-8` 处理）、以及在收到 `multipart/form-data` 上传时准确取出 `boundary` 分隔串交给后续解析器切分。如果沿用 `rawHeader.split(';')` 加手写 `indexOf('=')` 的做法，遇到 `Text/HTML ; charset="UTF-8"`、带引号的 boundary、或者参数里带分号的注释字段时，代码里就会堆满补丁式 trim 和引号剥离逻辑，漏掉引号内分号还会把 boundary 截断。

用 `node:util` 的 `MIMEType` 改造后流程非常干净：先写一个统一的解析辅助函数，在 `try` 里执行 `new MIMEType(rawHeader)`，在 `catch` 里检查 `e.code === 'ERR_INVALID_MIME_SYNTAX'`（必要时同时确认 `e instanceof TypeError`），把非法输入兜底成返回 `null` 或走你的默认响应分支，而不是让未捕获异常直接打挂请求处理进程。解析成功后判断类型用 `m.essence === 'text/html'`——`essence` 已经帮你把 type 和 subtype 都转成小写并去掉了所有参数，不会再因为 `'Text/HTML'` 大写或者分号前有空格而误判。取字符集时用 `const charset = m.params.get('charset') ?? 'utf-8'`：这里用空值合并运算符 `??` 正好接住 `params.get` 找不到参数时返回的 `null`（同时它对 `undefined` 也兼容），避免 `charset` 缺省时拿 `null` 去 `Buffer.toString(null)` 出错。取 multipart 分隔符时直接用 `m.params.get('boundary')`，带不带双引号、引号内有没有转义字符都由解析器统一还原成纯字符串。

不过把这套解析器接进网关时，还有三个实测发现的坑要提前防住。第一，构造请求方如果写了 `charset = utf-8`（等号前多空格）或裸空值 `charset=`，WHATWG 解析器会静默把这个参数丢掉，`get('charset')` 返回 `null`——你的网关会按默认 `utf-8` 解码，而后端框架若做了宽松处理可能解出不同结果，安全敏感场景最好确认上游与自己对参数异常的策略一致。第二，同名参数重复（例如出现两次 `a=`）在 `MIMEType` 里遵循「先到先得」、后者直接被忽略，而不少 HTTP 代理或传统框架取的是最后一个值——做签名校验或权限参数解析时，如果上下游解析器取值规则不一致就会形成 HTTP 参数污染漏洞，重要参数应结合业务要求做重复参数拒绝或统一解析入口。第三，如果你要把解析并修改过的 `MIMEType` 写回响应头或放进 JSON 配置，直接用 `m.toString()` 或 `m.toJSON()` 都行（两者结果一致，且 `JSON.stringify(m)` 也会得到字符串形式的 Content-Type），不要误用 `JSON.stringify(m.params.toJSON())` 以外的方式去期望拿到键值对象——`m.params.toJSON()` 返回的也是 `'a=9;c=3'` 这种字符串。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';

const { MIMEType, MIMEParams } = util;
const BS = String.fromCharCode(92);

function c01() {
  const names = Object.getOwnPropertyNames(MIMEType.prototype).filter(n => n !== 'constructor').sort().join(',');
  return typeof MIMEType === 'function' && typeof MIMEParams === 'function'
    && typeof util.MIMEType === 'function' && names === 'essence,params,subtype,toJSON,toString,type';
}

function c02() {
  const m = new MIMEType('Text/Plain; Charset="UTF-8"; boundary=abc123');
  return m.type === 'text' && m.subtype === 'plain' && m.essence === 'text/plain';
}

function c03() {
  const m = new MIMEType('Text/Plain; Charset="UTF-8"; boundary=abc123');
  return m.params.constructor.name === 'MIMEParams'
    && m.params.get('charset') === 'UTF-8'
    && m.params.get('Charset') === 'UTF-8'
    && m.params.get('CHARSET') === 'UTF-8'
    && m.params.has('BOUNDARY') === true
    && m.params.get('boundary') === 'abc123';
}

function c04() {
  const m = new MIMEType('Text/Plain; Charset="UTF-8"; boundary=abc123');
  const pairs = JSON.stringify([...m.params]);
  const objPairs = JSON.stringify(Object.entries(Object.fromEntries(m.params)));
  return pairs === '[["charset","UTF-8"],["boundary","abc123"]]' && objPairs === pairs;
}

function c05() {
  const m = new MIMEType('Text/Plain; Charset="UTF-8"; boundary=abc123');
  return m.toString() === 'text/plain;charset=UTF-8;boundary=abc123' && !m.toString().includes('; ');
}

function c06() {
  const mQ = new MIMEType('text/plain; note="hello; world"; file="a' + BS + '"b.txt"');
  return mQ.params.get('note') === 'hello; world' && mQ.params.get('file') === 'a"b.txt';
}

function c07() {
  const mQ = new MIMEType('text/plain; note="hello; world"; file="a' + BS + '"b.txt"');
  const expected = 'text/plain;note="hello; world";file="a' + BS + '"b.txt"';
  return mQ.toString() === expected;
}

function c08() {
  const mD = new MIMEType('text/plain; a=1; a=2');
  return mD.params.get('a') === '1' && [...mD.params].length === 1
    && JSON.stringify([...mD.params]) === '[["a","1"]]';
}

function c09() {
  const m = new MIMEType('text/plain;charset=utf-8');
  const missing = m.params.get('no_such_param');
  return missing === null && typeof missing === 'object'
    && m.params.size === undefined && !('size' in m.params);
}

function c10() {
  const bads = ['not-a-mime', 'text/', 'text / plain', '', undefined];
  for (const b of bads) {
    let ok = false;
    try {
      if (b === undefined) { new MIMEType(); } else { new MIMEType(b); }
    } catch (e) {
      ok = e instanceof TypeError && e.name === 'TypeError' && e.code === 'ERR_INVALID_MIME_SYNTAX';
    }
    if (!ok) return false;
  }
  return true;
}

const CHECKS = [
  ['constructors_and_proto_members', c01],
  ['type_subtype_essence_lowercased', c02],
  ['param_value_case_key_insensitive', c03],
  ['param_entries_order_lower_keys', c04],
  ['to_string_compact_no_space', c05],
  ['quoted_semicolon_and_escaped_quote', c06],
  ['to_string_quotes_and_escapes', c07],
  ['duplicate_param_first_wins', c08],
  ['missing_param_null_no_size', c09],
  ['invalid_mime_err_invalid_mime_syntax', c10],
];

const results = CHECKS.map(([k, fn]) => {
  let v = false;
  try { v = Boolean(fn()); } catch { v = false; }
  return [k, v];
});
if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  for (const [k, v] of results) { if (!v) process.stdout.write('FAILED=' + k + '\n'); }
  process.exit(1);
}
for (const [k] of results) process.stdout.write(k + '=true\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
constructors_and_proto_members=true
type_subtype_essence_lowercased=true
param_value_case_key_insensitive=true
param_entries_order_lower_keys=true
to_string_compact_no_space=true
quoted_semicolon_and_escaped_quote=true
to_string_quotes_and_escapes=true
duplicate_param_first_wins=true
missing_param_null_no_size=true
invalid_mime_err_invalid_mime_syntax=true
```

![util.MIMEType 解析 Content-Type：参数空格与接口边界 终端实测输出截图](/images/node-util-mimetype-content-type-params-output.png)

第一行 `constructors_and_proto_members=true` 确认两个类在内置模块中的存在形式与原型构成：`import util from 'node:util'` 后 `typeof util.MIMEType` 与 `typeof util.MIMEParams` 都是 `'function'`，从原型上枚举自有属性名（去掉 `'constructor'` 后排序）用逗号连接精确为 `'essence,params,subtype,toJSON,toString,type'`——只有这 6 个名字，其中 4 个是属性访问器，另外 2 个是 `toJSON` 和 `toString` 方法。用 `import { MIMEType, MIMEParams } from 'node:util'` 命名导入也同样可用（核心代码块就是这么写的）。

第二到第五行看基本解析的规范化规则。用 `'Text/Plain; Charset="UTF-8"; boundary=abc123'` 构造实例后，`type_subtype_essence_lowercased=true` 断言 `m.type` 为 `'text'`、`m.subtype` 为 `'plain'`、`m.essence` 为 `'text/plain'`——type 和 subtype 被自动转成小写，而 `essence` 就是纯粹的「小写 type 加斜杠加小写 subtype」，完全不含参数。`param_value_case_key_insensitive=true` 则揭示了参数部分的非对称规则：`m.params.constructor.name` 是 `'MIMEParams'`，`m.params.get('charset')` 返回 **`'UTF-8'`**（**值的大小写原样保留**，不会被转成小写），而 `get('Charset')` 和 `get('CHARSET')` 也都返回 `'UTF-8'`（**参数键查询大小写不敏感**）；`has('BOUNDARY')` 为 `true`、`get('boundary')` 为 `'abc123'`。`param_entries_order_lower_keys=true` 进一步验证参数在内部存储和迭代时键名被规范成小写且保持插入顺序：`JSON.stringify([...m.params])` 与把 `Object.fromEntries(m.params)` 转成 `Object.entries` 后序列化的结果都精确等于 `'[["charset","UTF-8"],["boundary","abc123"]]'`。`to_string_compact_no_space=true` 检查序列化格式：`'text/plain;charset=UTF-8;boundary=abc123'`——请注意 **`;` 后面没有任何空格**，这和平时手写的 `'text/plain; charset=UTF-8; boundary=abc123'` 肉眼习惯不同，但对 HTTP 语法完全等价；同时这里的 `'UTF-8'` 和 `'abc123'` 都是合法 token 字符组成的值，序列化时不需要额外加双引号就直接裸输出。

第六、第七行验证带引号参数值的解析与再序列化能力，这是 `MIMEType` 碾压手写分号切分的地方。输入串里 「note="hello; world"」 的引号内有一个分号，「file="a\"b.txt"」 里有一个反斜杠转义的双引号。`quoted_semicolon_and_escaped_quote=true` 确认 `mQ.params.get('note')` 精确为 `'hello; world'`（引号内的 `;` 被完整当成值的一部分，没有被错误切成下一个参数），`mQ.params.get('file')` 精确为 `'a"b.txt'`（`\"` 转义被正确还原成单个双引号字符）。`to_string_quotes_and_escapes=true` 再检查 `mQ.toString()` 输出：结果精确为 `text/plain;note="hello; world";file="a\"b.txt"`——当参数值里含有空格、分号等不能裸写的字符时，序列化器会自动给值套上双引号，并把值内部的双引号前面加上反斜杠转义，保证输出的字符串再次丢给 `new MIMEType()` 也能还原出同样的值。

最后三行检查重复参数、缺失返回值和非法输入。`duplicate_param_first_wins=true` 用 `'text/plain; a=1; a=2'` 验证同名参数规则：`get('a')` 精确返回 **`'1'`**——不是 `'2'`，也不是包含两个值的数组；同时 `[...mD.params]` 长度精确为 `1`，序列化展开数组精确为 `'[["a","1"]]'`，说明第二个 「a=2」 在解析时就被直接丢弃，内部根本没有存两份。`missing_param_null_no_size=true` 一次性确认两个易错点：找不到的参数调用 `get('no_such_param')` 返回的是 **`null`**（严格 `=== null` 为真，且 `typeof` 结果是 `'object'` 而不是 `'undefined'`）；`m.params.size` 是 `undefined` 且 `'size' in m.params` 为 `false`——`MIMEParams` 压根没有 `.size` 这个属性。`invalid_mime_err_invalid_mime_syntax=true` 则对五个非法输入 `'not-a-mime'`（缺斜杠）、`'text/'`（缺子类型）、`'text / plain'`（斜杠两边有非法空格）、`''`（空字符串）以及无参调用 `new MIMEType()` 逐个构造测试，全部在构造阶段同步抛异常，且每个异常都满足 `e instanceof TypeError`、`e.name === 'TypeError'`、`e.code === 'ERR_INVALID_MIME_SYNTAX'`。在解析外部不可信 `Content-Type` 头时按 `e.code` 做兜底捕获是最稳的模式，不要去硬匹配可能随版本调整的完整 `e.message` 文本。

## 常见报错与排查对照

下表整理使用 `MIMEType` 与 `MIMEParams` 时最容易遇到的异常与「看起来解析了但取值不对」的现象。第一列给出报错码或错误行为特征，第二列解释触发原因，第三列给出对应的稳健写法。所有异常路径都建议在 `try/catch` 内通过 `e.code` 识别，避免未捕获异常终止 Node 进程。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 构造抛 `TypeError` 且 code 为 `ERR_INVALID_MIME_SYNTAX` | 输入缺少斜杠、缺子类型、含非法空格或为空串 | 捕获异常并检查 `e.code`，对外部输入提供默认值或拒绝请求 |
| `params.get("charset")` 返回 `null` 导致解码报错 | 参数名与 `=` 之间夹了空格、值写成裸空 `a=`，或参数本来就不存在 | 检查原始头里参数名后是否紧跟 `=`，缺省用 `?? "utf-8"` 兜底 |
| 解析后的参数值前面莫名其妙多出一个空格 | `=` 后面紧跟了空格，如 `charset= utf-8`，空格被保留进值 | 读取后按需 `.trim()`，或序列化时注意带空格的值会被加引号 |
| 同名参数修改后取不到新值或值不符合预期 | 误以为重复参数取最后一个，实际解析阶段第一个值胜出 | 需要覆盖用 `params.set` 显式修改；防参数污染时先检测重复键 |
| 调用 `params.append(...)` 抛 `TypeError` | `MIMEParams` 没有 `append`、`getAll` 等方法，不是 `URLSearchParams` | 改用 `params.set(key, val)` 设置唯一键值，遍历用展开 `[...params]` |
| 统计参数个数得到 `undefined` | `MIMEParams` 没有 `.size` 属性，`in` 检查也是 false | 用展开后数组长度 `[...m.params].length` 统计参数数量 |
| 给 `m.essence` 或 `m.params` 重新赋值抛 `TypeError` | 这两个是只有 getter 的只读访问器，没有 setter | 改类型用 `m.type` / `m.subtype`，改参数直接改 `m.params` 内容 |
| 序列化结果分号后没空格或自动多了双引号 | `toString()` 按紧凑规范格式输出，特殊字符值自动加引号转义 | 断言时按规范输出比较，不要把带 `; ` 的手写格式当唯一正确值 |

## 参数空格陷阱与 MIMEParams 原型边界

进阶脚本聚焦十条最容易凭 Web API 经验写错的高级细节：参数名后空格与等号后空格的极端不对称行为、裸空值与引号空值的区别、`.type` 和 `.subtype` setter 的真实校验行为、原型方法全表与 `URLSearchParams` 的差异、`set`/`delete` 后序列化联动与 `toJSON` 返回值类型、大小写不敏感的 `set` 对键顺序的影响、`set` 对参数名和参数值的不同校验力度，以及独立 `new MIMEParams` 构造器的初始化边界。

```javascript
import util from 'node:util';

const { MIMEType, MIMEParams } = util;
const BS = String.fromCharCode(92);

function c01() {
  const m1 = new MIMEType('application/json; charset =utf-8');
  const m2 = new MIMEType('application/json; charset = utf-8');
  const m3 = new MIMEType('application/json; charset=utf-8');
  return m1.params.get('charset') === null && [...m1.params].length === 0 && m1.toString() === 'application/json'
    && m2.params.get('charset') === null && [...m2.params].length === 0
    && m3.params.get('charset') === 'utf-8';
}

function c02() {
  const m = new MIMEType('application/json; charset= utf-8');
  return m.params.get('charset') === ' utf-8' && m.toString() === 'application/json;charset=" utf-8"';
}

function c03() {
  const m = new MIMEType('text/plain;a=;b=""');
  return m.params.get('a') === null && m.params.get('b') === ''
    && JSON.stringify([...m.params]) === '[["b",""]]' && m.toString() === 'text/plain;b=""';
}

function c04() {
  const m = new MIMEType('text/plain;charset=utf-8');
  m.type = 'application';
  m.subtype = 'json';
  const okMut = m.type === 'application' && m.subtype === 'json' && m.essence === 'application/json'
    && m.toString() === 'application/json;charset=utf-8';
  let badType = false;
  try { m.type = 'BAD SPACE'; } catch (e) { badType = e instanceof TypeError && e.code === 'ERR_INVALID_MIME_SYNTAX'; }
  let badSub = false;
  try { m.subtype = ''; } catch (e) { badSub = e instanceof TypeError && e.code === 'ERR_INVALID_MIME_SYNTAX'; }
  let essRo = false;
  try { m.essence = 'text/html'; } catch (e) { essRo = e instanceof TypeError; }
  let paramsRo = false;
  try { m.params = null; } catch (e) { paramsRo = e instanceof TypeError; }
  const proto = Object.getPrototypeOf(m);
  const descEss = Object.getOwnPropertyDescriptor(proto, 'essence');
  const descParams = Object.getOwnPropertyDescriptor(proto, 'params');
  return okMut && badType && badSub && essRo && paramsRo && m.essence === 'application/json' && m.type === 'application'
    && descEss.set === undefined && descParams.set === undefined;
}

function c05() {
  const m = new MIMEType('text/plain;a=1');
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(m.params)).filter(n => n !== 'constructor').sort().join(',');
  let appendThrew = false;
  try { m.params.append('b', '2'); } catch (e) { appendThrew = e instanceof TypeError; }
  return names === 'delete,entries,get,has,keys,set,toJSON,toString,values'
    && !('size' in m.params) && typeof m.params.append === 'undefined' && typeof m.params.getAll === 'undefined'
    && typeof m.params.forEach === 'undefined' && !(m.params instanceof URLSearchParams)
    && appendThrew && m.params.get('a') === '1' && !m.params.has('b');
}

function c06() {
  const mMut = new MIMEType('text/plain;a=1;b=2');
  mMut.params.set('a', '9');
  mMut.params.delete('b');
  mMut.params.set('c', '3');
  return mMut.params.get('a') === '9' && mMut.params.has('b') === false && mMut.params.get('c') === '3'
    && JSON.stringify([...mMut.params]) === '[["a","9"],["c","3"]]'
    && mMut.params.toJSON() === 'a=9;c=3' && typeof mMut.params.toJSON() === 'string'
    && mMut.toString() === 'text/plain;a=9;c=3'
    && mMut.toJSON() === 'text/plain;a=9;c=3' && typeof mMut.toJSON() === 'string'
    && JSON.stringify(mMut) === '"text/plain;a=9;c=3"';
}

function c07() {
  const m = new MIMEType('text/plain;a=1;b=2;Charset="UTF-8"');
  m.params.set('b', 'updated');
  m.params.set('CHARSET', 'ascii');
  const keys = [...m.params.keys()];
  const vals = [...m.params.values()];
  const hasNext = typeof m.params.keys().next === 'function' && typeof m.params.entries().next === 'function';
  return JSON.stringify(keys) === '["a","b","charset"]'
    && JSON.stringify(vals) === '["1","updated","ascii"]'
    && JSON.stringify([...m.params]) === '[["a","1"],["b","updated"],["charset","ascii"]]'
    && hasNext;
}

function c08() {
  const m = new MIMEType('text/plain');
  let badKey = false;
  try { m.params.set('bad key', '1'); } catch (e) { badKey = e instanceof TypeError && e.code === 'ERR_INVALID_MIME_SYNTAX'; }
  const m2 = new MIMEType('text/plain');
  m2.params.set('ok', 'bad"val');
  return badKey && m2.params.get('ok') === 'bad"val' && m2.toString() === 'text/plain;ok="bad' + BS + '"val"';
}

function c09() {
  const m = new MIMEType('multipart/form-data; boundary="----WebKitFormBoundary7MA4YWxk"');
  return m.params.get('boundary') === '----WebKitFormBoundary7MA4YWxk'
    && m.essence === 'multipart/form-data'
    && m.toString() === 'multipart/form-data;boundary=----WebKitFormBoundary7MA4YWxk';
}

function c10() {
  const p1 = new MIMEParams();
  const p2 = new MIMEParams([['a', '1']]);
  return p1 instanceof MIMEParams && JSON.stringify([...p1]) === '[]' && p1.toString() === ''
    && JSON.stringify([...p2]) === '[]';
}

const CHECKS = [
  ['space_before_equals_drops_param', c01],
  ['space_after_equals_kept_quoted', c02],
  ['empty_unquoted_vs_quoted_empty', c03],
  ['type_subtype_setters_essence_readonly', c04],
  ['mimeparams_api_surface_no_urlsearchparams', c05],
  ['params_mutation_linked_to_mimetype', c06],
  ['iterators_and_case_insensitive_set_position', c07],
  ['set_validates_name_escapes_value', c08],
  ['multipart_boundary_unquoted', c09],
  ['mimeparams_ctor_ignores_init_entries', c10],
];

const results = CHECKS.map(([k, fn]) => {
  let v = false;
  try { v = Boolean(fn()); } catch { v = false; }
  return [k, v];
});
if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  for (const [k, v] of results) { if (!v) process.stdout.write('FAILED=' + k + '\n'); }
  process.exit(1);
}
for (const [k] of results) process.stdout.write(k + '=true\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
space_before_equals_drops_param=true
space_after_equals_kept_quoted=true
empty_unquoted_vs_quoted_empty=true
type_subtype_setters_essence_readonly=true
mimeparams_api_surface_no_urlsearchparams=true
params_mutation_linked_to_mimetype=true
iterators_and_case_insensitive_set_position=true
set_validates_name_escapes_value=true
multipart_boundary_unquoted=true
mimeparams_ctor_ignores_init_entries=true
```

前三行 `space_before_equals_drops_param=true`、`space_after_equals_kept_quoted=true` 和 `empty_unquoted_vs_quoted_empty=true` 是一组放在任何 Content-Type 教程里都非常炸裂的实测对照。第一行对比三种字符串：标准无空格 `'application/json; charset=utf-8'` 的 `get('charset')` 正常返回 `'utf-8'`；而在参数名和 `=` 之间塞一个空格（无论写成 `'charset =utf-8'` 还是 `'charset = utf-8'`），`get('charset')` 都返回 **`null`**、展开参数列表 `[...params]` 长度精确为 **`0`**、`toString()` 直接缩回 `'application/json'`——这个参数不是报错，而是被解析器**整体丢弃**，连同分号后的值一起消失了，外层实例完全静默。第二行反过来测 `=` 后面多空格 `'application/json; charset= utf-8'`：结果 `get('charset')` 精确返回 **`' utf-8'`**（值开头那个空格被保留进了字符串里！），并且 `m.toString()` 精确变成 `'application/json;charset=" utf-8"'`——因为值里带了空格，序列化器自动给值加上了双引号。第三行测试两种「空」的写法 `'text/plain;a=;b=""'`：「a=」（`=` 后面直接是分隔符或结尾、没有任何引号包裹的值）的 `get('a')` 返回 **`null`**，且 `a` 根本不在参数列表里；而 「b=""」（明确用双引号包起来的空串）的 `get('b')` 精确返回空字符串 **`''`**，参数列表精确为 `'[["b",""]]'`，`toString()` 输出 `'text/plain;b=""'`。记住这条对照表：`get` 返回 `null` 既可能是键不存在，也可能是原头里写了非法的 「a=」 或 `charset =...`；只有引号包起来的 「b=""」 才是合法的空字符串值。

第四行 `type_subtype_setters_essence_readonly=true` 纠正「所有属性都只读」的猜测。我们检查了原型属性描述符：`type` 和 `subtype` 同时存在 `get` 和 `set`，`essence` 与 `params` 的 `set` 为 `undefined`。实测把 `m.type = 'application'` 和 `m.subtype = 'json'` 依次赋值后，`m.essence` 立刻变成 `'application/json'`，`m.toString()` 同步变成 `'application/json;charset=utf-8'`（原参数跟着保留）；随后尝试 `m.type = 'BAD SPACE'`（带空格非法 token）与 `m.subtype = ''` 都在 setter 内部触发校验并抛出 `TypeError` 加 `code === 'ERR_INVALID_MIME_SYNTAX'`，而且抛错后原来的合法值 `'application'` 保持不变、没有被破坏性的写坏。而 `.essence` 和 `.params` 因为没有 setter，在 ESM 严格模式下直接赋值（如 `m.essence = 'text/html'` 或 `m.params = null`）抛的是普通 `TypeError`（不带那个 MIME 语法错误码语义上的意义是赋值目标只读），属性本身保持不变。所以总结就是：改主类型和子类型可以直接赋值（带校验），改参数要调 `m.params.set`，`.essence` 和 `.params` 引用本身不能整体替换。

第五行 `mimeparams_api_surface_no_urlsearchparams=true` 把 `MIMEParams` 和 `URLSearchParams` 的区别一次列清。原型自有方法名去掉 `constructor` 排序拼接精确等于 `'delete,entries,get,has,keys,set,toJSON,toString,values'`——正好 **9 个方法**。逐一对照 `URLSearchParams` 的常见接口：`'size' in m.params` 为 `false`，`typeof m.params.append` 为 `'undefined'`，`typeof m.params.getAll` 为 `'undefined'`，`typeof m.params.forEach` 也为 `'undefined'`，`m.params instanceof URLSearchParams` 为 `false`；真的去调 `m.params.append('b', '2')` 在 `try/catch` 里捕获到的是 `TypeError`，且原有 「a=1」 没受影响、`b` 也没被加进去。这是因为 MIME 参数模型本身就是「参数名唯一映射」而不是多值表单键值对，同名参数不存在追加多条的概念。遍历参数只能用 `for (const [k, v] of m.params)`、展开运算符 `[...m.params]` 或 `keys()` / `values()` / `entries()` 迭代器，不能写 `m.params.forEach(...)`。

第六到第十行看参数变更、序列化与构造器边界。`params_mutation_linked_to_mimetype=true` 在 `'text/plain;a=1;b=2'` 上依次 `set('a', '9')`、`delete('b')`、`set('c', '3')` 后，`get('a')` 为 `'9'`、`has('b')` 为 `false`、`get('c')` 为 `'3'`，`JSON.stringify([...mMut.params])` 精确为 `'[["a","9"],["c","3"]]'`；同时确认三个序列化出口的值与类型：`mMut.params.toJSON()` 返回字符串 `'a=9;c=3'`（`typeof` 为 `'string'`，**不是普通对象**），`mMut.toString()` 返回 `'text/plain;a=9;c=3'`，`mMut.toJSON()` 也返回字符串 `'text/plain;a=9;c=3'`（与 `toString()` 相同），所以 `JSON.stringify(mMut)` 得到的是带双引号的 JSON 字符串 `'"text/plain;a=9;c=3"'` 而不是 `{}`。`iterators_and_case_insensitive_set_position=true` 验证修改的顺序与大小写规则：对 `'text/plain;a=1;b=2;Charset="UTF-8"'`（初始键序为 `a`、`b`、`charset`）先 `set('b', 'updated')` 再 `set('CHARSET', 'ascii')`，结果 `keys()` 展开精确为 `'["a","b","charset"]'`、`values()` 展开为 `'["1","updated","ascii"]'`——`set` 更新已存在的键是**原地改值、不改变键的插入位置**，而且 `set` 的键名参数与 `get` 一样大小写不敏感（传大写 `'CHARSET'` 也能命中已有的 `'charset'` 并保持存储键为小写），`keys()` 等返回的对象都带有 `.next` 方法是标准迭代器。

`set_validates_name_escapes_value=true` 揭示了 `set` 对「键」和「值」的不同校验严格度：`m.params.set('bad key', '1')`（键名里含空格，不是合法 token）抛出 `TypeError` 且错误码为 `'ERR_INVALID_MIME_SYNTAX'`；而 `set('ok', 'bad"val')`（值里含双引号）**不会抛错**，`get('ok')` 原样取回 `'bad"val'`，`m2.toString()` 自动把它序列化成带引号且内部转义的 `text/plain;ok="bad\"val"` 形式（即值外围加引号、内部双引号前补一个反斜杠）。`multipart_boundary_unquoted=true` 演示了实战中最常用的 multipart 解析效果：对 `'multipart/form-data; boundary="----WebKitFormBoundary7MA4YWxk"'` 调 `get('boundary')` 返回的是剥掉引号的纯分隔串 `'----WebKitFormBoundary7MA4YWxk'`（与 `essence` 的 `'multipart/form-data'` 各自独立可用），再序列化时由于这串边界字符全属于合法 token 字符（连字符和字母数字），`toString()` 直接输出不带引号的 `'multipart/form-data;boundary=----WebKitFormBoundary7MA4YWxk'`。最后 `mimeparams_ctor_ignores_init_entries=true` 记录了一个边缘但实测确认的行为：直接 `new MIMEParams()` 可以得到一个空参数对象（展开为 `'[]'`、`toString()` 为 `''`），但像构造 `Map` 那样传二维数组 `new MIMEParams([['a', '1']])` 初始化参数**不会生效**，展开结果同样是 `'[]'`——这个类的构造器不消费初始化迭代参数，正常使用永远通过 `mimeTypeInstance.params` 获取那个与宿主联动、带完整解析状态的实例即可。

## 注意事项与适用边界

- `params.get()` 找不到参数返回 `null` 而不是 `undefined`；用 `params.get("charset") ?? "utf-8"` 兜底最稳，不要写 `=== undefined` 判断缺失参数。
- 参数名与 `=` 之间有空格或裸空值 `a=` 会被静默丢弃且不抛错，`params` 里根本查不到；排错时先检查原始 Content-Type 字符串的空格位置。
- `MIMEParams` 不是 `URLSearchParams` 实例，没有 `.size`、`append`、`getAll`、`forEach`；计数用 `[...params].length`，遍历用扩展或 `for...of`。
- 修改参数时 `m.params` 与宿主 `MIMEType` 实时联动，`toString` 与 `toJSON` 都返回紧凑字符串（分号后无空格），断言序列化字符串时不要按带空格的格式写期望值。

