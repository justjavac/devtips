---
title: Node querystring 模块安全与序列化实测：null 原型防原型污染、maxKeys 默认截断与编码细节差异
slug: node-querystring-null-proto-maxkeys
summary: 实测 querystring 的 null 原型防护、默认键数上限与序列化差异。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-13'
publishedAt: '2026-11-13'
tags:
- nodejs
- querystring
- url
- prototype-pollution
- troubleshooting
---

处理 URL 查询字符串时，很多 Node.js 开发者习惯直接用 WHATWG `URLSearchParams`（或用第三方 `qs` 库处理嵌套对象），于是忽略了 Node 内置 `node:querystring` 的几个**独有且极实用**的安全与工程特性：`querystring.parse` 返回的是 **null 原型对象**，天生对 `__proto__` 原型链污染免疫；它默认只解析前 **1000** 个键（内置防参数轰炸 DoS 限制）；序列化时空格编码为 `%20` 而不是 `URLSearchParams` 的 `+`。同时它也有一些反直觉的边角行为，比如 `querystring.unescape` 居然不把 `+` 转成空格！本篇在 Node.js v26.13.1（Windows）上把这些行为逐条实测出来。

本机实测核心结论：

- **`parse` 返回 `[Object: null prototype]` 对象**：`Object.getPrototypeOf(r)` 精确为 `null`，`r instanceof Object` 为 `false`（null 原型不在 `Object.prototype` 继承链上），对象上没有继承来的 `toString` 或 `hasOwnProperty` 方法（`typeof r.toString` 是 `'undefined'`）！

- **防 `__proto__` 污染的原理是「不触发原型 setter」**：解析 `'__proto__=polluted'` 时，`__proto__` 被作为**自有普通数据属性**保存在这个 null 原型字典里（`Object.prototype.hasOwnProperty.call(r, '__proto__')` 为 `true` 且 `r.__proto__ === 'polluted'`），因为普通数据属性创建走的是 `CreateDataProperty` 而不是给 `Object.prototype.__proto__` setter 赋值，所以**全局 `({}).polluted` 保持 `undefined`，`Object.prototype` 完全没被污染**！

- **默认 `maxKeys` 是 `1000`**：解析 1005 个键的查询串，`Object.keys` 长度精确为 `1000`；传 `{ maxKeys: 0 }` 或负数（如 `-1`）才表示**不限制键数**（实测 1005 个键全解出）；传 `{ maxKeys: 3 }` 精确只保留前 3 个键（按出现顺序）。

- **序列化规则与 `URLSearchParams` 和嵌套 `qs` 库都不一样**：`stringify` 中数组值展开成重复键（`b=1&b=2`），但**嵌套普通对象会被序列化成空值**（`{ c: { d: 1 } }` 输出 `c=`，不会输出 `c[d]=1` 也不会输出 JSON！），`null` 和 `undefined` 值同样变成空值（`e=&f=`），空格编码为 `%20`（`URLSearchParams` 编码为 `+`）。

- **`querystring.unescape` 不把 `+` 转成空格（只有 `parse` 会）**：实测 `querystring.unescape('x+y%20z')` 结果是 `'x+y z'`（`+` 原样保留，只解码 `%20`），而 `querystring.parse('a=x+y%20z').a` 是 `'x y z'`。直接拿 `querystring.unescape` 解码表单数据会得到保留 `+` 的错误字符串！

## 操作与核心参数

下面这份封装演示了安全解析查询串（处理 null 原型对象的自有键检查与类型收窄）、避免嵌套对象被静默吞掉、以及与表单编码（`+` 空格）互操作的正确方式：

```javascript
import querystring from 'node:querystring';

function parseQuerySafe(qsText, maxKeys = 1000) {
  // 去掉开头的 '?'（URL 上截取 search 时自带的问号）
  const raw = qsText.startsWith('?') ? qsText.slice(1) : qsText;

  // parse 返回 null 原型对象：没有 .hasOwnProperty / .toString，用 Object.hasOwn 或 Object.entries 安全访问
  const parsed = querystring.parse(raw, '&', '=', { maxKeys });

  // 扁平化查询参数：重复键显式转成数组或按调用方策略取首个/最后个，避免 r.a 一会儿是 string 一会儿是 string[]
  const flat = Object.create(null);
  for (const [key, value] of Object.entries(parsed)) {
    flat[key] = Array.isArray(value) ? value[value.length - 1] : value; // 默认取最后一次出现的值
  }
  return flat;
}

function buildFlatQuery(params) {
  // stringify 会把嵌套对象静默变成空值 'a='：写代码前显式拒绝嵌套对象，避免配置参数被静默丢弃
  const clean = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) continue; // 明确跳过空值，而不是序列化成裸 key=
    if (typeof v === 'object' && !Array.isArray(v)) {
      throw new TypeError(`query param "${k}" must be primitive or array (nested object not supported)`);
    }
    clean[k] = v;
  }
  return querystring.stringify(clean);
}

function buildFormBody(params) {
  // 需要严格 application/x-www-form-urlencoded 的 '+' 空格编码时：先用 URLSearchParams 序列化空格，
  // 或用 querystring.stringify 的自定义 encodeURIComponent 选项统一处理
  const encoded = querystring.stringify(params, '&', '=', {
    encodeURIComponent: (s) => encodeURIComponent(s).replace(/%20/g, '+'),
  });
  return encoded;
}

function main() {
  const q = parseQuerySafe('?tag=a&tag=b&__proto__=x&page=2');
  console.log('tag (last of repeated):', q.tag, 'page:', q.page);
  console.log('global Object.prototype clean:', ({}).polluted === undefined);
  console.log('own proto safe check with Object.hasOwn:', Object.hasOwn(q, '__proto__'));

  // q.tag 是最后一个 'b'；数组原始结果可通过直接调 querystring.parse 拿到
  const multi = querystring.parse('tag=a&tag=b');
  console.log('raw repeated values array:', multi.tag);

  const built = buildFlatQuery({ q: 'hello world', ids: [1, 2], page: 3 });
  console.log('flat query built:', built);

  const form = buildFormBody({ q: 'hello world' });
  console.log('form body with plus space:', form);

  try {
    buildFlatQuery({ filter: { color: 'red' } });
  } catch (e) {
    console.log('nested object rejected early:', e.name);
  }
}

main();
```

| API / 参数 | 行为与默认值 | 本机实测结果 |
|---|---|---|
| `querystring.parse(str[, sep[, eq[, options]]])` | 返回 null 原型对象（无 `Object.prototype` 继承）；重复键值聚合为数组；键值中 `+` 解析为空格；空段跳过，无 `=` 键值为 `""` | 重复键 `a` 得 `["1","2"]`，`b=x+y` 得 `"x y"`；`Object.getPrototypeOf` 为 `null`，`r instanceof Object` 为 false |
| `maxKeys` 选项（`options.maxKeys`） | 限制最多解析多少个键，**默认 `1000`**；`0` 或负数表示不限制；只保留按分隔符切分后的前 N 个有效段 | 1005 键默认只出 1000 个；`maxKeys: 0` 和 `maxKeys: -1` 全出 1005 个；`maxKeys: 3` 精确出前 3 键 `k0,k1,k2`（true） |
| `sep` 与 `eq` 分隔符参数 | 子字符串分隔符（支持多字符字符串整体匹配，不限于单字符）；默认分别为 `&` 和 `=` | `sep = 'ab'` 把 `'x=1ab=2'` 拆成 `'x=1'` 与 `'=2'`（第二键名为空串），证明按整串 `'ab'` 切分（true） |
| `querystring.stringify(obj[, sep[, eq[, options]]])` | 非整数键按插入顺序输出；数组展开为重复键；嵌套普通对象、`null`、`undefined` 序列化为空值；空格编码 `%20` | `{a:"x y",b:[1,2],c:{d:1},e:null,f:undefined}` 精确输出 「a=x%20y&b=1&b=2&c=&e=&f=」（true） |
| `querystring.escape(str)` 与 `unescape(str)` | `escape` 基本等价 `encodeURIComponent`（大写十六进制转义 UTF-8 字节）；`unescape` 只做宽松百分号解码，**不处理 `+` 空格转换** | `escape` 输出中文大写 hex 且空格为 `%20`；`unescape('x+y%20z')` 精确为 `'x+y z'`（`+` 未变空格） |
| `options.decodeURIComponent` 自定义解码函数 | 替换默认解码器，**同时作用于原始键名和原始值字符串**（传入的是尚未百分号解码的原始片段） | 传入 `(s) => 'RAW:' + s` 后键变成 `'RAW:a'`、值变成 `'RAW:%20'`（`%20` 未被预先解码！）（true） |
| `options.encodeURIComponent` 自定义编码函数 | 替换默认 `escape` 编码器，对序列化后的键和值原始字符串调用 | 用 `(s) => encodeURIComponent(s).replace(/%20/g, '+')` 让 `stringify` 输出空格为 `+` 的 「q=a+b」（true） |

## 实战场景：高并发 HTTP 接口解析查询参数时的防污染、防键轰炸与类型收敛

为什么 `querystring.parse` 返回 null 原型对象对安全这么重要？历史上臭名昭著的 `qs` 库原型污染漏洞，根源就在于解析到 `__proto__[polluted]=true` 或构造函数原型路径时，在普通 `{}` 对象上执行属性赋值触发了原型链 setter，把属性写进了全局 `Object.prototype`，导致进程里所有普通对象的默认属性都被篡改（进而绕过权限判断或引发 RCE 链）。Node 内置 `querystring` 从一开始就给结果对象指定了 null 原型，键值写入使用纯数据属性语义，所以即便用户传 `__proto__=polluted` 也只会在返回对象自己身上多一个普通键，碰不到 `Object.prototype`（本机已实测验证全局对象未被污染）。

不过用它的返回值时有两个工程细节必须注意：第一，**它上面没有 `.hasOwnProperty` 方法**——写 `if (params.hasOwnProperty('token'))` 会直接抛 `TypeError: params.hasOwnProperty is not a function`！正确写法是 `Object.hasOwn(params, 'token')`（Node 16.9+ 原生支持）或 `Object.prototype.hasOwnProperty.call(params, 'token')`，遍历用 `for (const [k, v] of Object.entries(params))` 或 `Object.keys(params)`。第二，**重复键的值类型不稳定**：`?id=1` 解析出 `id` 是字符串 `'1'`，而 `?id=1&id=2` 解析出 `id` 是数组 `['1', '2']`。如果业务直接拿 `params.id` 去拼 SQL 或做字符串比较，攻击者只要在 URL 里多加一个同名参数就能改变运行时类型触发未预期分支（HTTP 参数污染 HPP）。建议在入口统一做一次类型收敛（像 `coreCode` 的 `parseQuerySafe` 那样明确规定取首个值、最后一个值，或显式按数组接收），不要放任 `string` 或 `string[]` 流向业务深层。

`maxKeys` 默认 1000 是把双刃剑：它免费帮你挡掉了「单个 URL 塞 10 万个键撑爆内存/CPU」的参数轰炸攻击，但如果你的接口确实需要接收成百上千个批量 ID 参数（比如导出工具传 `ids=...&ids=...` 共 2000 个），就会遇到「前 1000 个正常、后面的参数神秘消失」的问题——这时要显式调大 `maxKeys`（例如按业务上限设 `maxKeys: 5000`），**不建议无脑传 `0` 完全关闭上限**，除非网关层已经对 URL 总长度做了严格限制（例如 Nginx `large_client_header_buffers` 限制在 8KB 以内）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import querystring from 'node:querystring';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const r = querystring.parse('a=1&a=2&b=x+y&__proto__=polluted');
out('parse_returns_null_prototype_object_and_not_instanceof_Object_bool',
  Object.getPrototypeOf(r) === null && !(r instanceof Object));
out('parse_result_has_no_inherited_toString_or_hasOwnProperty_bool',
  typeof r.toString === 'undefined' && typeof r.hasOwnProperty === 'undefined');
out('parse_repeated_key_aggregates_array_and_plus_decodes_to_space_bool',
  Array.isArray(r.a) && r.a.length === 2 && r.a[0] === '1' && r.a[1] === '2' && r.b === 'x y');
out('parse_keeps_own_proto_data_prop_without_polluting_global_Object_prototype_bool',
  Object.prototype.hasOwnProperty.call(r, '__proto__') && r.__proto__ === 'polluted'
  && ({}).polluted === undefined && ({}).__proto__ === Object.prototype);

const many = Array.from({ length: 1005 }, (_, i) => `k${i}=${i}`).join('&');
out('default_maxKeys_is_1000_and_zero_or_negative_disables_limit_bool',
  Object.keys(querystring.parse(many)).length === 1000
  && Object.keys(querystring.parse(many, null, null, { maxKeys: 0 })).length === 1005
  && Object.keys(querystring.parse(many, null, null, { maxKeys: -1 })).length === 1005);
out('custom_maxKeys_3_keeps_exact_first_3_keys_in_insertion_order_bool',
  Object.keys(querystring.parse(many, null, null, { maxKeys: 3 })).join(',') === 'k0,k1,k2');

out('stringify_array_expands_and_nested_obj_null_undefined_become_empty_values_bool',
  querystring.stringify({ a: 'x y', b: [1, 2], c: { d: 1 }, e: null, f: undefined }) === 'a=x%20y&b=1&b=2&c=&e=&f=');
out('stringify_encodes_space_percent20_while_URLSearchParams_encodes_plus_bool',
  querystring.stringify({ q: 'a b' }) === 'q=a%20b' && new URLSearchParams({ q: 'a b' }).toString() === 'q=a+b');
out('unescape_keeps_literal_plus_while_parse_turns_plus_into_space_bool',
  querystring.unescape('x+y%20z') === 'x+y z' && querystring.parse('a=x+y%20z').a === 'x y z');
out('escape_encodes_unicode_and_reserved_chars_uppercase_hex_bool',
  querystring.escape('中文 space+&') === '%E4%B8%AD%E6%96%87%20space%2B%26');

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parse_returns_null_prototype_object_and_not_instanceof_Object_bool=true
parse_result_has_no_inherited_toString_or_hasOwnProperty_bool=true
parse_repeated_key_aggregates_array_and_plus_decodes_to_space_bool=true
parse_keeps_own_proto_data_prop_without_polluting_global_Object_prototype_bool=true
default_maxKeys_is_1000_and_zero_or_negative_disables_limit_bool=true
custom_maxKeys_3_keeps_exact_first_3_keys_in_insertion_order_bool=true
stringify_array_expands_and_nested_obj_null_undefined_become_empty_values_bool=true
stringify_encodes_space_percent20_while_URLSearchParams_encodes_plus_bool=true
unescape_keeps_literal_plus_while_parse_turns_plus_into_space_bool=true
escape_encodes_unicode_and_reserved_chars_uppercase_hex_bool=true
```

![Node querystring 模块安全与序列化实测：null 原型防原型污染、maxKeys 默认截断与编码细节差异 终端实测输出截图](/images/node-querystring-null-proto-maxkeys-output.png)

基础脚本 10 行全部为 `true`，从原型安全、默认上限、序列化和转义四个维度固定了 `querystring` 的真实行为。前四行验证对象模型与安全性：`parse_returns_null_prototype_object_and_not_instanceof_Object_bool=true` 和 `parse_result_has_no_inherited_toString_or_hasOwnProperty_bool=true` 确认了 null 原型对象没有任何继承方法；`parse_repeated_key_aggregates_array_and_plus_decodes_to_space_bool=true` 确认重复键聚合为两元素数组且 `+` 解码为空格；`parse_keeps_own_proto_data_prop_without_polluting_global_Object_prototype_bool=true` 精确证明 `__proto__` 作为自有属性留在返回对象上（值为 `'polluted'`），而 `({}).polluted` 仍是 `undefined`、全局 `Object.prototype` 完好无损。

默认键数上限两行给出了精确数字：`default_maxKeys_is_1000_and_zero_or_negative_disables_limit_bool=true` 验证了 1005 键输入下默认恰好截断为 1000、传 `0` 或 `-1` 时全部解析出 1005 个；`custom_maxKeys_3_keeps_exact_first_3_keys_in_insertion_order_bool=true` 确认 `maxKeys: 3` 精确保留按出现顺序的前 3 个键 `k0, k1, k2`。

序列化与转义三行把最容易写错互操作代码的点测得很透：`stringify_array_expands_and_nested_obj_null_undefined_become_empty_values_bool=true` 精确断言了混合对象输出为 「a=x%20y&b=1&b=2&c=&e=&f=」（嵌套对象 `c` 变成空值（键后等号右边为空） 而不是嵌套语法！）；`stringify_encodes_space_percent20_while_URLSearchParams_encodes_plus_bool=true` 对比了 `querystring` 的 「q=a%20b」 与 `URLSearchParams` 的 「q=a+b」；`unescape_keeps_literal_plus_while_parse_turns_plus_into_space_bool=true` 证明 `unescape` 保留 `+` 而 `parse` 把 `+` 转空格。最后 `escape_encodes_unicode_and_reserved_chars_uppercase_hex_bool=true` 精确匹配中文 UTF-8 大写 hex 转义与 `%20`、`%2B`、`%26` 序列。

## 常见报错与排查对照

查询字符串处理在兼容性和安全性上坑点密集，下面列出高频报错与隐蔽行为的对照处理方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 `querystring.parse` 结果调 `.hasOwnProperty` 抛 `TypeError` | 返回值是 null 原型对象，原型链上没有 `Object.prototype.hasOwnProperty` | 改用 `Object.hasOwn(obj, key)` 或 `Object.prototype.hasOwnProperty.call(obj, key)`，或用 `Object.keys` / `Object.entries` 遍历 |
| 批量传几千个参数时后面的参数神秘丢失 | `querystring.parse` 的 `maxKeys` 默认上限是 `1000`，超出的键值对被静默忽略 | 按业务上限显式设置 `{ maxKeys: 5000 }` 等；配合网关 URL 长度限制防滥用，不要盲目设为 `0` 无限解析 |
| 用 `querystring.stringify` 序列化嵌套筛选条件后后端收到一堆空值 `a=` | 内置 `stringify` 不支持嵌套对象序列化，普通对象值会被当成非原始值转成空字符串 | 嵌套结构先 `JSON.stringify` 成字符串作为一个参数值传递，或换支持嵌套语法的序列化器/手工扁平化键名 |
| 直接调用 `querystring.unescape` 解码 form 表单字段后空格全变成了 `+` | `unescape` 只解码 `%XX` 序列，**不会把 `+` 替换为空格**（空格替换逻辑在 `parse` 内部完成） | 解码完整查询串用 `querystring.parse`；解码单个表单组件前先把字符串里的 `+` 替换为空格再 `unescape` |
| URL 里含中文查询参数经某些网关二次编码后解析出 `%ZZ` 或乱码字符 | 默认解析器对非法 `%` 转义采取宽松回退不抛错（`%ZZ` 原样保留），对截断的多字节 UTF-8 序列用替换符处理 | 需要严格校验时在自定义 `decodeURIComponent` 选项里直接调原生 `decodeURIComponent`（遇到非法转义主动抛 `URIError`）再捕获处理 |
| 用 `stringify` 拼 `application/x-www-form-urlencoded` POST 请求体，空格变成 `%20` 担心后端不兼容 | `stringify` 默认 `escape` 把空格编码为 `%20`（RFC 3986 风格），而标准表单编码习惯用 `+` 表示空格（现代服务端通常两种都认，但个别老旧服务只认 `+`） | 表单提交直接改用 `new URLSearchParams(obj).toString()`，或用 `stringify` 的 `options.encodeURIComponent` 自定义编码把 `%20` 替换为 `+` |

## 进阶实测：宽松解码回退、自定义编解码回调参数与多字符分隔符

进阶脚本深挖了 `querystring` 选项参数里文档一笔带过但实测非常有意思的细节：默认解码器遇到非法 `%ZZ` 和残缺 UTF-8 字节序列时的回退行为、自定义 `decodeURIComponent` 回调收到的到底是原始串还是已解码串（以及是否也作用于键名）、多字符 `sep` 分隔符的匹配规则，以及 `stringify` 对数值、布尔和精度边界整数的序列化文本。

```javascript
import querystring from 'node:querystring';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

let uriErrThrown = false;
try { decodeURIComponent('%ZZ'); } catch (e) { uriErrThrown = e instanceof URIError; }
const incompleteCodes = Array.from(querystring.parse('a=%E4%B8').a).map(c => c.codePointAt(0));
out('default_parse_malformed_percent_lenient_fallback_vs_builtin_URIError_bool',
  querystring.parse('a=%ZZ').a === '%ZZ' && uriErrThrown && incompleteCodes.join(',') === '65533');

const customDec = querystring.parse('a=%20&b=x', null, null, { decodeURIComponent: (s) => 'RAW:' + s });
out('custom_decode_option_receives_raw_keys_and_values_before_decoding_bool',
  Object.keys(customDec).join(',') === 'RAW:a,RAW:b' && customDec['RAW:a'] === 'RAW:%20' && customDec['RAW:b'] === 'RAW:x');

const sepMulti = querystring.parse('x=1ab=2', 'ab', '=');
const sepCustom = querystring.parse('a:1;b:2', ';', ':');
out('multi_char_sep_matched_whole_and_custom_sep_eq_strings_work_bool',
  Object.keys(sepMulti).join(',') === 'x,' && sepMulti.x === '1' && sepMulti[''] === '2'
  && sepCustom.a === '1' && sepCustom.b === '2');

const plusSpace = querystring.stringify({ q: 'a b' }, '&', '=', {
  encodeURIComponent: (s) => encodeURIComponent(s).replace(/%20/g, '+'),
});
out('custom_encode_option_can_serialize_space_as_plus_bool', plusSpace === 'q=a+b');

out('stringify_numbers_and_booleans_as_plain_strings_bool',
  querystring.stringify({ n: 12.5, neg: -3, big: 9007199254740991, b: true, f: false }) === 'n=12.5&neg=-3&big=9007199254740991&b=true&f=false');

const emptySegs = querystring.parse('a=1&&b=2&');
const noVal = querystring.parse('a&b=');
out('parse_skips_empty_segments_and_valueless_keys_get_empty_string_bool',
  Object.keys(emptySegs).join(',') === 'a,b' && emptySegs.a === '1' && emptySegs.b === '2'
  && Object.keys(noVal).length === 2 && noVal.a === '' && noVal.b === '');

out('escape_matches_encodeURIComponent_on_unreserved_punctuation_bool',
  querystring.escape("~!*()'") === encodeURIComponent("~!*()'") && querystring.escape("~!*()'") === "~!*()'");

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_parse_malformed_percent_lenient_fallback_vs_builtin_URIError_bool=true
custom_decode_option_receives_raw_keys_and_values_before_decoding_bool=true
multi_char_sep_matched_whole_and_custom_sep_eq_strings_work_bool=true
custom_encode_option_can_serialize_space_as_plus_bool=true
stringify_numbers_and_booleans_as_plain_strings_bool=true
parse_skips_empty_segments_and_valueless_keys_get_empty_string_bool=true
escape_matches_encodeURIComponent_on_unreserved_punctuation_bool=true
```

容错解码与严格解码对比：`default_parse_malformed_percent_lenient_fallback_vs_builtin_URIError_bool=true` 验证了三件事——`querystring.parse('a=%ZZ').a` 精确返回字面量 `'%ZZ'`（遇到非法 hex 不抛异常，把无法识别的 `%` 段当普通文本留下）；而同样输入传给浏览器/JS 内置原生 `decodeURIComponent('%ZZ')` 会抛标准 `URIError`；另外对残缺 UTF-8 三字节序列前两个字节 `%E4%B8`（缺第三字节），默认宽松解码器输出的字符串码点数精确为单个替换符 U+FFFD（`codePointAt(0)` 为 `65533`，没有出现乱码字符串残留多余字节）。

`custom_decode_option_receives_raw_keys_and_values_before_decoding_bool=true` 揭示了一个很容易踩的细节：自定义 `decodeURIComponent` 选项不仅用于**值**，也会用于**键名**，而且传进回调函数的参数是**尚未做任何解码的原始片段**——传 `'a=%20'` 时回调收到的是 `'a'` 和字符串 `'%20'`（不是空格！），所以 `RAW:` 前缀拼接后键名变成 `'RAW:a'`、值变成 `'RAW:%20'`。如果你写自定义解码器时以为拿到的是已解码字符串再做二次 `decodeURIComponent`，遇到 `%25` 之类的输入就会出现「双重解码」错误甚至异常。

分隔符匹配规则：`multi_char_sep_matched_whole_and_custom_sep_eq_strings_work_bool=true` 用 `sep = 'ab'`、`eq = '='` 切 `'x=1ab=2'`，结果精确得到键 `'x'`（值 `'1'`）和键 `''`（空字符串键名，值 `'2'`）——因为整串 `'ab'` 作为一个完整分隔符把文本切成 `'x=1'` 和 `'=2'` 两段，第二段 `'=2'` 按 `'='` 切出空键名和值 `'2'`。这证明 Node 的 `querystring` 分隔符参数支持**任意长度字符串整体匹配**（不像某些语言只取第一个字符）。同时常规自定义 `';'` 与 `':'` 也验证通过。

序列化侧收尾：`custom_encode_option_can_serialize_space_as_plus_bool=true` 确认自定义 `encodeURIComponent` 选项能精确产出 「q=a+b」；`stringify_numbers_and_booleans_as_plain_strings_bool=true` 确认数字 `12.5`、负数 `-3`、最大安全整数 `9007199254740991` 和布尔 `true`/`false` 都按十进制/小写文本转成标准字符串值输出；`parse_skips_empty_segments_and_valueless_keys_get_empty_string_bool=true` 确认连续 `&&` 和末尾 `&` 产生的空段被跳过（不生成空键），而光秃秃的 `a`（无 `=`）和无值键 `b` 的取值都精确等于空字符串（键存在且 `Object.keys` 长度为 `2`）；`escape_matches_encodeURIComponent_on_unreserved_punctuation_bool=true` 最后确认 `escape` 对 `~!*()'` 这些 RFC 3986 未保留标点的处理与 `encodeURIComponent` 完全一致（都不编码，输出原字符）。

## 注意事项与适用边界

- `querystring.parse` 结果无原型，不要用 `obj.hasOwnProperty(...)` 或 `obj.toString(...)`——改用 `Object.hasOwn(obj, key)`；其 null 原型天然免疫 `__proto__` 原型链污染，但业务仍要自己收敛 `string` 或 `string[]` 类型。
- `maxKeys` 默认 `1000`，批量传参场景超出的键会被静默截断丢弃；`0` 或负数表示不限数量，生产环境调大时建议设明确上限而不是完全放开。
- `querystring.stringify` 会把嵌套普通对象、`null`、`undefined` 序列化成空值 `key=`；嵌套对象请先 `JSON.stringify` 或换专用序列化器，空值建议在序列化前显式过滤。
- `querystring.unescape` 不会把 `+` 转成空格（`parse` 才会）；自定义 `decodeURIComponent` 选项同时作用于键和值且收到的是未解码原始文本，切勿在回调里再重复解码一次。

