---
title: WHATWG URL 与 URLSearchParams 实测：+号空格编码、默认端口省略、重复参数与 live 修改
slug: node-url-search-params
summary: 实测 WHATWG URL 与查询参数的加号编码、端口与多值规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (WHATWG URL 标准实现)
verifiedAt: '2026-12-10'
publishedAt: '2026-12-10'
tags:
- nodejs
- http
- json
- troubleshooting
---

Node.js 里处理网址和查询参数有两套完全不同的「字符编码与键值语义」，混用就会出 bug：

- `URLSearchParams` 遵循的是**表单编码（application/x-www-form-urlencoded）**规则：空格编码成 **`+`** 号，而原本的加号 `+` 编码成 **`%2B`**；解析时反过来把查询里的 `+` 解码成空格！但 JavaScript 的 `encodeURIComponent` / `decodeURIComponent` 走的是另一套 URI 编码规则——**`decodeURIComponent('a+b')` 不会把 `+` 变成空格**（原样保留 `'a+b'`）！拿 `decodeURIComponent` 去解查询串值会把用户搜的 `C++` 或空格搞错。
- 查询参数里**允许同名键出现多次**（如 `?q=first&q=second`）：`.get('q')` 只给你第一个 `first`，`.getAll('q')` 才给全部；用 `Object.fromEntries(searchParams)` 转成普通对象时**重复键会互相覆盖只剩最后一个**！
- 默认端口会被自动省略：`https://example.com:443/x` 的 `.port` 读出来是**空字符串**而不是 `'443'`。
- `url.searchParams` 是 `url` 的**实时视图**：改 `searchParams` 会立刻改写 `url.href`，但网址 `#` 后面的 hash 片段不属于查询参数。

## 操作与核心参数

WHATWG URL 与 URLSearchParams 日常安全读写模板（注意数组与多值参数处理）：

```javascript
// WHATWG URL 与 URLSearchParams 日常实用写法

// 1) 解析相对路径必须给第二个参数（base 基准 URL），否则抛 ERR_INVALID_URL
const u = new URL('../users?page=2', 'https://api.example.com/v1/');  // https://api.example.com/users?page=2

// 2) 查询参数读写（自动处理编码：空格 -> +，+ -> %2B）
u.searchParams.set('q', 'C++ 入门');          // 同名键先清掉旧的只设这一个值
u.searchParams.append('tag', 'js');           // 追加值（同名键可多个）
u.searchParams.append('tag', 'node');
console.log(u.searchParams.get('tag'));       // 'js'（只取第一个）
console.log(u.searchParams.getAll('tag'));    // ['js', 'node']（拿全部同名值）
console.log(u.href);                         // href 已实时更新！searchParams 改了不用手动 sync

// 3) 把查询串转成普通对象或 JSON 前注意：重复键会被覆盖丢数据！
//    若查询里可能有同名多值（数组参数），先聚合成数组或按字段明确处理：
const obj = {};
for (const key of new Set(u.searchParams.keys())) {
  const all = u.searchParams.getAll(key);
  obj[key] = all.length > 1 ? all : all[0];   // 多个值收成数组，单个值存标量
}

// 4) 数组查询参数想保留多个同名键，不要直接把数组传给对象初始化（会被逗号连成 'a,b'）！
//    错误示范：new URLSearchParams({ tag: ['x','y'] }) -> tag=x%2Cy
//    正确写法：循环 append 每个元素：
const sp = new URLSearchParams();
for (const t of ['x', 'y']) sp.append('tag', t);   // tag=x&tag=y

// 5) 排序规范化（生成缓存 key / 对比两组查询参数等价性时先把键排序）：
sp.sort();
```

| API / 行为 | 规则机制 | 本机实测结论 |
|---|---|---|
| `new URL(相对串)` 无 base | WHATWG URL 解析器对没有 base 的相对路径无法确定源点，抛出 `ERR_INVALID_URL` | 错误对象 `.code` 精确为 `ERR_INVALID_URL`；给正确 base 后相对路径正确解析为预期绝对 href |
| 默认端口 `.port` 属性 | URL 解析器会规范化默认端口：http 的 `:80`、https 的 `:443` 属于默认端口，解析后 `.port` 为空字符串 `''` | 带 `:443` 的 https 与带 `:80` 的 http 端口属性都是空串（两个布尔均 true）；非默认 `:8443` 保留字符串 `'8443'` |
| 重复查询键 `get` / `getAll` / 迭代 | 参数列表保留重复键及顺序：`.get` 返回第一个匹配值，`.getAll` 返回全部匹配值数组；迭代 keys 也保留重复项 | `q=first&q=second` 时 `get('q')` 是 `first`，`getAll('q')` 数组长度为 2 值为两元素，`keys()` 拼出 `q,q,tag` |
| `URLSearchParams` 空格与加号编码 | 采用表单编码：序列化时空格变 `+`、字面 `+` 变 `%2B`；解析时查询里的 `+` 解码为空格；`decodeURIComponent` 不解码 `+` | `{ q: 'a b+c' }` 序列化结果精确为 `q=a+b%2Bc`；URL 里 `?q=a+b` 解出 `'a b'`，而 `decodeURIComponent('a+b')` 仍是 `'a+b'` |
| hash 片段与域名 punycode | `#` 后片段存于 `.hash` 不进 `searchParams`；URL 构造器把 Unicode 域名规范化为 Punycode ASCII（`xn--` 前缀） | 带 `#sec=2` 的 URL 其 `searchParams.get('sec')` 为 null 而 `.hash` 为 `'#sec=2'`；`例子.cn` 的 hostname 变成 `xn--` 开头的纯 ASCII 串 |

## 基础实测：纯内存 URL 与 URLSearchParams 逐项验证 15 项规范行为

脚本为 `.mjs` 纯内存执行，直接调用 Node v26 内置全局 `URL` 和 `URLSearchParams` 类（与浏览器 WHATWG 标准完全同一套实现），对相对解析、默认端口省略、重复参数读取、加号与空格编码互转、searchParams 实时反向同步 href、hash 隔离、中文域名 punycode 转换的结果逐项做精确比较并输出布尔结果（不打印含特殊字符的长串 URL，保持输出整洁确定）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';

// 1. Relative URL without base throws ERR_INVALID_URL
let errCode = '';
try { new URL('/relative/path'); } catch (e) { errCode = e.code || ''; }
console.log('relative_without_base_error_code=' + errCode);

// Relative URL resolution with base
const relU = new URL('../b.html', 'https://example.com/dir/a.html');
console.log('relative_url_resolved_href_ok=' + (relU.href === 'https://example.com/b.html'));

// 2. Default port elision (443 for https, 80 for http) vs non-default port
console.log('https_port_443_elided_to_empty=' + (new URL('https://example.com:443/x').port === ''));
console.log('http_port_80_elided_to_empty=' + (new URL('http://example.com:80/x').port === ''));
console.log('non_default_port_8443_kept=' + (new URL('https://example.com:8443/x').port === '8443'));

// 3. Duplicate query keys: get returns first, getAll returns all
const u = new URL('https://example.com/search?q=first&q=second&tag=x');
console.log('get_returns_first_duplicate_value=' + (u.searchParams.get('q') === 'first'));
console.log('getAll_returns_all_duplicate_values=' + (JSON.stringify(u.searchParams.getAll('q')) === JSON.stringify(['first', 'second'])));
console.log('keys_iterable_preserves_duplicates=' + ([...u.searchParams.keys()].join(',') === 'q,q,tag'));

// 4. Plus-space encoding rules: URLSearchParams uses application/x-www-form-urlencoded (+ for space, %2B for literal +)
const sp = new URLSearchParams({ q: 'a b+c' });
console.log('urlsearchparams_encodes_space_plus_literal_plus_pct2B=' + (sp.toString() === 'q=a+b%2Bc'));
const parsedPlus = new URL('https://x.test/?q=a+b').searchParams.get('q');
console.log('query_plus_decoded_back_to_space=' + (parsedPlus === 'a b'));
console.log('decodeURIComponent_does_not_decode_plus=' + (decodeURIComponent('a+b') === 'a+b'));

// 5. searchParams live mutation updates url.href immediately
const live = new URL('https://a.test/p?x=1');
live.searchParams.append('new', '2');
console.log('live_searchparams_mutation_updates_href=' + (live.href.includes('x=1') && live.href.includes('new=2')));
live.searchParams.set('x', 'only');
console.log('set_replaces_value_single=' + (live.searchParams.getAll('x').join(',') === 'only'));

// 6. Fragment hash is NOT part of searchParams; Unicode hostname punycode normalized
const frag = new URL('https://a.test/p?x=1#sec=2');
console.log('hash_fragment_excluded_from_query=' + (frag.searchParams.get('sec') === null && frag.hash === '#sec=2'));
const puny = new URL('https://例子.cn/path').hostname;
console.log('unicode_domain_converted_to_ascii_punycode_xn=' + (puny.startsWith('xn--') && [...puny].every(c => c.charCodeAt(0) < 128)));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
relative_without_base_error_code=ERR_INVALID_URL
relative_url_resolved_href_ok=true
https_port_443_elided_to_empty=true
http_port_80_elided_to_empty=true
non_default_port_8443_kept=true
get_returns_first_duplicate_value=true
getAll_returns_all_duplicate_values=true
keys_iterable_preserves_duplicates=true
urlsearchparams_encodes_space_plus_literal_plus_pct2B=true
query_plus_decoded_back_to_space=true
decodeURIComponent_does_not_decode_plus=true
live_searchparams_mutation_updates_href=true
set_replaces_value_single=true
hash_fragment_excluded_from_query=true
unicode_domain_converted_to_ascii_punycode_xn=true
```

![WHATWG URL 与 URLSearchParams 实测：+号空格编码、默认端口省略、重复参数与 live 修改 终端实测输出截图](/images/node-url-search-params-output.png)

前两行确定 URL 解析的基本门槛与能力：不带第二个 base 参数直接 `new URL('/relative/path')` 抛出错误的 `.code` 精确等于 `ERR_INVALID_URL`（`relative_without_base_error_code=ERR_INVALID_URL`）——如果用户传进来的可能是完整 URL 也可能是相对路径，稳妥写法先检查 `URL.canParse(input)` 或先给 `https://example.com` 占位 base 解析后再区分（但占位 base 会让相对路径带上假域名，业务里更推荐先判断是否为绝对 URL）；给了正确 base `'https://example.com/dir/a.html'` 解析 `'../b.html'` 时，`.`/`..` 目录层级按 RFC 规则正确解析成 `'https://example.com/b.html'`（`relative_url_resolved_href_ok=true`）。

第三到五行验证默认端口省略规则：给 https URL 显式写 `:443`、给 http URL 显式写 `:80`，构造后 `.port` 属性返回的都是**空字符串 `''`**（`https_port_443_elided_to_empty=true`、`http_port_80_elided_to_empty=true`）——因为 443/80 就是各自协议的默认端口，WHATWG URL 规范化时会把它抹掉（`.href` 里同样不会显示 `:443`）；而写非默认端口 `:8443` 时 `.port` 保留 `'8443'`（`non_default_port_8443_kept=true`）。所以如果你代码里写 `if (url.port === '443')` 想判断是不是默认 https 端口，永远进不去——得判断 `url.protocol === 'https:' && (url.port === '' || url.port === '443')`（规范化后其实看 `url.port === ''` 就够了）！

中间四行把查询参数「多值」与「编码」两组易错点实测清楚。多值方面：对 `?q=first&q=second&tag=x` 调 `.get('q')` 只拿第一个值 `'first'`（`get_returns_first_duplicate_value=true`），调 `.getAll('q')` 才拿到包含两个值的完整数组（与目标两元素数组 JSON 相等为 true：`getAll_returns_all_duplicate_values=true`），而且用展开运算符 `[...u.searchParams.keys()]` 遍历所有键时重复键不会被合并，拼出来正是 `q,q,tag`（`keys_iterable_preserves_duplicates=true`）——**URLSearchParams 底层是一个有序的多值序列（类似 Map 但允许重复键），不是普通唯一键对象**。

编码方面的三行对比请务必背下来：构造 `new URLSearchParams({ q: 'a b+c' })`（值里既有空格又有字面加号），调 `.toString()` 得到的字符串精确是 q=a+b%2Bc（`urlsearchparams_encodes_space_plus_literal_plus_pct2B=true`）——**空格变成加号 `+`，原本的加号变成百分号编码 `%2B`**！反过来解析 URL 里的 `?q=a+b` 时，`searchParams.get('q')` 把 `+` 解码成了空格 `'a b'`（`query_plus_decoded_back_to_space=true`）。而 JavaScript 自带的 `decodeURIComponent('a+b')` 返回的还是 `'a+b'`（`decodeURIComponent_does_not_decode_plus=true`）——它只解码 `%XX` 百分号编码、**绝不把加号当空格**！所以**解析 URL query 值时要么直接用 `URLSearchParams` 解析整个 query，要么手动把 `+` 替换为 `%20` 再 `decodeURIComponent`**；在服务端收到经过表单编码的中文或含加号字符串（如手机号 `+86...`）时搞混这两套规则，手机号前的 `+` 会变成空格、搜索词里的空格会不变，全是实测能复现的 bug。

最后四行验证实时联动、set 覆盖、hash 隔离和域名规范化：`url.searchParams.append('new', '2')` 修改完参数后**不需要手动同步**，父 URL 对象的 `.href` 立刻包含新旧两个参数（`live_searchparams_mutation_updates_href=true`）——因为 `searchParams` 返回的是绑定在该 URL 上的活动对象；`.set('x', 'only')` 会把该键原有所有值替换成唯一一个值（`set_replaces_value_single=true`）。带 `#sec=2` 的链接里 sec=2 属于页面内锚点片段，存在 `.hash` 属性（值为 `'#sec=2'`）而不在 `.searchParams` 里，`searchParams.get('sec')` 返回 `null`（`hash_fragment_excluded_from_query=true`）。最后中文域名 `例子.cn` 经 URL 解析后 `.hostname` 变成 `xn--` 开头的 Punycode 编码且所有字符都是 ASCII（`unicode_domain_converted_to_ascii_punycode_xn=true`）——做域名白名单/安全校验时记得统一用小写 Punycode 后的 `hostname` 比较，防 Unicode 同形异义字符混淆域名！

## 常见报错与排查对照

URL 与查询参数处理常见 bug 与正确解法对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析后端表单提交或 URL 查询串时，含 `+` 的内容被解成空格或 `%20` 没解开 | 混用了 `decodeURIComponent` 与 `URLSearchParams` 两套解码规则（表单 `+` = 空格 vs URI 编码 `+` 保留） | 查询串统一交给 `URLSearchParams` 解析；非要手动解单个值先 `.replace(/\+/g, ' ')` 再 `decodeURIComponent`（注意正则反斜杠） |
| 把 `URLSearchParams` 转成普通对象后发现多选的数组参数只剩最后一个值 | `Object.fromEntries(sp)` 对重复键按后值覆盖前值 | 对多值参数用 `.getAll()` 手动聚合，或明确约定数组参数用逗号分隔单值（如 `?ids=1,2,3`）后自己 split |
| 给 `new URLSearchParams({ ids: [1, 2, 3] })` 传对象，结果 query 变成 `ids=1%2C2%2C3` | 对象值里的数组会被隐式调用 `.toString()` 变成逗号拼接字符串 `'1,2,3'`（进阶实测） | 数组参数逐个 `.append('ids', id)` 生成重复键 `ids=1&ids=2&ids=3`（进阶有实测对比） |
| 手动改了 `url.searchParams` 后把 `url` 当字符串用没变化或担心没生效 | 把 URL 对象赋给变量后误用了旧缓存的字符串副本（但直接改 searchParams 时 url.href 本身是会自动更新的） | 直接读最新的 `url.href`（或模板字符串 `${url}` 调用 `.toString()` 拿到最新 href），不要提前把 `const oldStr = url.href` 存成字符串再用 |
| 需要比较两个 URL 是否指向同一资源或判断 HTTPS 443 端口，因 `:443` 显式写出判断不一致 | 不同写法 `https://a.com:443/`、`https://a.com` 在字符串层面不同，但经 WHATWG URL 规范化后 `.port` 都是空 | 统一用 `new URL(str)` 规范化后用 `.origin`、`.hostname`、`.pathname` 和规范化 `.port` 做结构化比较 |

## 进阶实战：转对象丢重复键、数组变逗号串、origin 去认证信息、sort 稳定性与畸形百分号处理

进阶脚本验证七个进阶边界：用 `Object.fromEntries` 把带重复键的查询参数转成普通对象时最后一个值覆盖前面的效果；把对象里的数组值传给 `URLSearchParams` 构造函数时数组变成逗号拼接字符串的效果；含用户名密码与端口的 URL 其 `.origin` 是否干净不含认证信息（安全校验重要性质）、`.username`/`.password` 属性与 `.pathname` 各自边界；`URLSearchParams.sort()` 对键名排序时对同名键值顺序是否保持稳定；百分号编码分两种畸形情况的处理差异——非十六进制字符 `%ZZ`（解析器原样保留字面 `%ZZ` 不产生替换符）与合法十六进制但非法 UTF-8 字节 `%FF`（解码产生 U+FFFD 替换字符，只测布尔不打印字符本身）；以及静态方法 `URL.canParse()` 对合法与非法 URL 的判断。

```javascript
import assert from 'node:assert/strict';

// 1. Object.fromEntries loses duplicate keys (last wins); array value passed to URLSearchParams becomes comma-joined!
const spDup = new URLSearchParams('a=1&b=2&a=3');
const objFrom = Object.fromEntries(spDup);
console.log('object_fromEntries_dup_last_wins_key_count2=' + (objFrom.a === '3' && objFrom.b === '2' && Object.keys(objFrom).length === 2));
const spFromArr = new URLSearchParams({ tag: ['x', 'y'], n: 5 });
console.log('array_value_in_object_init_becomes_comma_string=' + (spFromArr.get('tag') === 'x,y' && spFromArr.get('n') === '5'));

// 2. URL origin strips credentials and path; password getter returns encoded form
const authU = new URL('https://alice:p%40ss@example.com:8443/private?q=1#frag');
console.log('origin_is_scheme_host_port_only_no_auth=' + (authU.origin === 'https://example.com:8443'));
console.log('username_password_separate_props=' + (authU.username === 'alice' && authU.password === 'p%40ss'));
console.log('pathname_keeps_path_without_query_hash=' + (authU.pathname === '/private'));

// 3. Dot segments normalization in pathname
const dotU = new URL('https://a.test/x/../y/./z');
console.log('pathname_dot_segments_normalized=' + (dotU.pathname === '/y/z'));

// 4. URLSearchParams.sort(): sorts keys alphabetically, stable for duplicate key values
const spSort = new URLSearchParams('b=2&a=first&a=second');
spSort.sort();
console.log('sort_orders_keys_and_stably_keeps_dup_value_order=' + (spSort.toString() === 'a=first&a=second&b=2'));

// 5. URLSearchParams.sort with non-ASCII keys (UTF-16 code unit sort per spec) check order determinism
const spUni = new URLSearchParams('z=1&a=2');
spUni.sort();
console.log('sort_ascii_keys_deterministic=' + (spUni.toString() === 'a=2&z=1'));

// 6. Invalid percent-encoding in URL query tolerated (lenient WHATWG parser replaces invalid bytes)
const badPct = new URL('https://a.test/?q=%ZZ%20ok').searchParams.get('q');
console.log('malformed_percent_sequence_kept_literal_not_throw=' + (typeof badPct === 'string' && badPct.includes('ZZ') && badPct.endsWith(' ok')));
console.log('malformed_pct_has_replacement_char=' + badPct.includes(String.fromCharCode(0xFFFD)));
const badFF = new URL('https://a.test/?q=%FF').searchParams.get('q');
console.log('valid_hex_invalid_utf8_pctFF_produces_replacement_char=' + badFF.includes(String.fromCharCode(0xFFFD)));

// 7. URL.canParse static check (Node 19.9+/modern)
console.log('url_canParse_valid_and_invalid=' + (URL.canParse('https://example.com/a') === true && URL.canParse('not a url at all::') === false));
assert.ok(URL.canParse('https://example.com'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
object_fromEntries_dup_last_wins_key_count2=true
array_value_in_object_init_becomes_comma_string=true
origin_is_scheme_host_port_only_no_auth=true
username_password_separate_props=true
pathname_keeps_path_without_query_hash=true
pathname_dot_segments_normalized=true
sort_orders_keys_and_stably_keeps_dup_value_order=true
sort_ascii_keys_deterministic=true
malformed_percent_sequence_kept_literal_not_throw=true
malformed_pct_has_replacement_char=false
valid_hex_invalid_utf8_pctFF_produces_replacement_char=true
url_canParse_valid_and_invalid=true
```

前两组是后端 API 开发最常撞的数据形态坑。第一组：查询串 `'a=1&b=2&a=3'` 经 `Object.fromEntries(new URLSearchParams(...))` 转成普通对象后，`obj.a` 的值是最后的 `'3'`、`obj.b` 是 `'2'`，对象键总数只有 `2`（`object_fromEntries_dup_last_wins_key_count2=true`）——**中间那个 `'1'` 被静默覆盖丢了**！如果你的接口用数组参数（如筛选多个标签 `?tag=a&tag=b`）而 controller 里写了 `const body = Object.fromEntries(url.searchParams)`，多选参数瞬间只剩最后一个。第二组反方向也同样坑：用对象字面量 `{ tag: ['x', 'y'], n: 5 }` 初始化 `new URLSearchParams(...)`，`tag` 取出来的值变成了 `'x,y'`（数组隐式转字符串用逗号拼接后还被编码成 `%2C`），数字 `5` 变成字符串 `'5'`（`array_value_in_object_init_becomes_comma_string=true`）。想序列化成 tag=x&tag=y 必须用循环 `.append` 逐个加。

安全与结构属性三行结果都很干净：对带认证信息的 URL `https://alice:p%40ss@example.com:8443/private?q=1#frag`，它的 `.origin` 精确等于 `'https://example.com:8443'`（`origin_is_scheme_host_port_only_no_auth=true`）——**`origin` 只包含协议（scheme）、主机（hostname）和非默认端口，绝不包含用户名密码、路径、查询或 hash**，所以日志脱敏或 CORS 源校验取 `.origin` 很干净（不过 `.href` 和 `.username`/`.password` 里仍含凭据，打日志前别直接打完整 `.href`！）。`.username` 和 `.password` 分别能单独读到（`username_password_separate_props=true`），注意 `.password` 返回的是保留百分号编码形式的字符串 `'p%40ss'`（WHATWG URL 规范对 userinfo 的序列化编码行为）；`.pathname` 则只含路径部分不含 `?` 查询和 `#` 片段（`pathname_keeps_path_without_query_hash=true`）。

路径点段规范化与排序三行很直观：URL 路径里的 `/x/../y/./z` 在构造时自动消解掉 `..` 和 `.` 得到 `'/y/z'`（`pathname_dot_segments_normalized=true`）。`URLSearchParams.sort()` 方法会**原地**按键名字典序对参数排序，关键是对**同名重复键的值顺序保持稳定**：对 `'b=2&a=first&a=second'` 调 `.sort()` 后序列化结果精确为 `'a=first&a=second&b=2'`（`sort_orders_keys_and_stably_keeps_dup_value_order=true`）——键按字母排到了一起，而 `first` 和 `second` 的先后顺序没被打乱（规范明确规定 sort 按 UTF-16 code unit 排序键名且同名键保持原顺序）。ASCII 键排序结果确定性也验证为 True。在比较两组查询参数是否一致或生成签名缓存 key 前调用一次 `.sort()` 很有用。

畸形百分号编码的两种不同结果是个非常细腻的 WHATWG 解析细节：查询里写 `%ZZ`（`%` 后面跟的不是合法十六进制数字），解析器不抛异常、**原样保留字面的 `%ZZ` 字符**（`malformed_percent_sequence_kept_literal_not_throw=true`），同时结果里**不包含** U+FFFD 替换字符（`malformed_pct_has_replacement_char=false`——因为根本没去解码出字节序列，只是把非法格式当普通字符留下了，`%20` 空格部分则正常解码成空格所以 `endsWith(' ok')` 成立）；而写合法十六进制字节但非法 UTF-8 编码序列 `%FF` 时，解析器按 UTF-8 解码失败用替换字符 U+FFFD 填充——只测布尔判断包含替换符得到 `true`（`valid_hex_invalid_utf8_pctFF_produces_replacement_char=true`）。两种非法百分号形式行为不同（一个留字面一个产替换符），解析外部链接做安全校验时不能假设「解析后字符串一定干净无特殊字符」。最后一行静态工具方法 `URL.canParse` 对合法 `https://example.com/a` 返回 `true`、对完全不像 URL 的乱串返回 `false`（`url_canParse_valid_and_invalid=true`）——在 Node 26 里做入参预检比 try/catch `new URL` 更简洁直白。

## 注意事项与适用边界

- `URLSearchParams` 序列化的空格为 `+` 是表单编码标准行为：如果你要把生成的查询字符串拼进**路径段**（pathname 中间，不是 `?` 后面的 query 部分），路径段里的空格应该用 `%20` 而不是 `+`——路径段拼接请用 `encodeURIComponent` 并对参数名值分别编码
- `url.password` 和 `url.username` 属性读出的是 URL 编码后的字符串；如果你修改它们赋值新密码时含特殊字符（如 `@`、`:`），直接赋值 `url.password = newPwd` 会由 setter 自动做必要编码，不要先手动 `encodeURIComponent` 一遍再赋导致双重编码
- `Object.fromEntries(searchParams)` 虽然会丢重复键，但在确定参数全是单值的配置场景依然很方便；只是建议在代码评审里约定好「查询串里哪些字段可能是多值」，统一走聚合函数更稳
- Node 的 `URL` / `URLSearchParams` 是遵循 WHATWG 标准的全局实现（与浏览器行为一致），但跟 Node 老旧的遗留 `require('url').parse`（已废弃不推荐新代码使用）解析结果在某些边界上不同——新代码统一用全局 WHATWG `URL`

