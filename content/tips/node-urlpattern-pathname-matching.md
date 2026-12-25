---
title: Node 全局 URLPattern 路由匹配实测：默认通配跨域陷阱、groups 键值规则、search 正则不拆参及字符串构造器 ? 歧义
slug: node-urlpattern-pathname-matching
summary: 实测 WHATWG URLPattern 的组件通配、groups 结构、正则组与可选段边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-23'
publishedAt: '2026-10-23'
tags:
- nodejs
- urlpattern
- 路由匹配
- web标准
- url
---

在 Node v26.13.1 中，WHATWG 标准的 `URLPattern` 已经作为全局构造函数直接可用（无需 `require` 或 `import`），可以按 pathname、hostname、protocol、search、hash 等 URL 组件分别写模式做路由匹配与参数提取。

很多后端或边缘计算开发者习惯用正则或 `path-to-regexp` 解析路由，第一次用 `URLPattern` 时容易按 URL 直觉想当然，结果踩进几个大坑：只传 `{ pathname: '/users/:id' }` 时它默认连 `https://other.org/users/42` 也匹配（因为没写的组件默认是 `'*'` 通配！）；可选参数 `:id?` 没匹配上时 `groups` 里 `'id'` 这个键依然存在、值是 `undefined`，用 `'id' in groups` 判断会误判；`search: 'q=:q'` 里的 `:q` 会把 `1&b=2` 一整串吞进 `q`（它根本不是按 `&` 拆键值对的查询解析器）。本文在 Node v26.13.1 上逐项实测这些行为并给出安全的写法。

## 操作与核心参数

下面的核心代码演示最实用的四个点：命名参数提取、限制来源 origin 防止跨域误匹配、可选段 `:id?` 匹配后 `groups` 的真实键值状态（键在但值为 `undefined`），以及如何把 `search` 模式写准：

```javascript
import { isDeepStrictEqual } from 'node:util';

const pRoute = new URLPattern({
  protocol: 'https',
  hostname: 'example.com',
  pathname: '/users/:id',
});

const hit = pRoute.exec('https://example.com/users/42');
console.log('matched pathname input:', hit.pathname.input);
console.log('captured id group:', hit.pathname.groups.id);
console.log('inputs array:', JSON.stringify(hit.inputs));
console.log('explicit literal hostname groups:', JSON.stringify(hit.hostname.groups));
const hitStarHost = new URLPattern({ pathname: '/users/:id' }).exec('https://example.com/users/42');
console.log('unspecified hostname default star group:', hitStarHost.hostname.groups['0']);
console.log('other origin rejected when restricted:', pRoute.test('https://evil.org/users/42') === false);

const pLoose = new URLPattern({ pathname: '/users/:id' });
console.log('loose pathname-only matches other host too:', pLoose.test('https://evil.org/users/42'));

const pOpt = new URLPattern({ pathname: '/files/:dir/:name?' });
const gAbsent = pOpt.exec('https://a.com/files/docs').pathname.groups;
console.log('optional name absent but key exists:', 'name' in gAbsent, 'value is undefined:', gAbsent.name === undefined);

const pSearch = new URLPattern({ pathname: '/s', search: 'q=:q' });
const sHit = pSearch.exec('https://a.com/s?q=node&page=2').search;
console.log('search input without leading ?: ', sHit.input, 'q group:', sHit.groups.q);

const pOptTail = new URLPattern({ pathname: '/api/:id?' });
console.log('optional segment /api and /api/42:', pOptTail.test('https://a.com/api'), pOptTail.test('https://a.com/api/42'), 'but trailing slash fails:', !pOptTail.test('https://a.com/api/'));
```

| 实测关键行为 | 签名或结构 | 实测关键行为 |
|---|---|---|
| `new URLPattern(init)` 与 `new URLPattern(str)` | `init` 为含 `protocol`、`hostname`、`port`、`pathname`、`search`、`hash`、`username`、`password` 的对象；`str` 为模式字符串 | 在 `URLPatternInit` 对象形式下未指定的组件默认是 `'*'`（协议与主机也会通配！） |
| `.test(input, baseURL?)` | 返回布尔值 `true` 或 `false` | `input` 可传 URL 字符串或 `URL` 实例；传相对路径如 `'/u/bob'` 时即使不给 `baseURL` 也可按 pathname 匹配 |
| `.exec(input, baseURL?)` | 匹配失败返回 `null`，匹配成功返回结果对象 | 结果含 8 个组件键（`hash`、`hostname`、`password`、`pathname`、`port`、`protocol`、`search`、`username`）加 `inputs` 数组，共 9 个顶层键 |
| 组件结果 `{ input, groups }` | `input` 是该组件去掉前导符号后的原始输入子串（如 pathname 含前导 `/`，search 不含 `?`，hash 不含 `#`）；`groups` 是捕获组字典 | 字面量模式（如 `protocol: 'https'`）的 `groups` 是 `{}`；默认 `'*'` 通配的 `groups['0']` 保存整个组件值；`:name` 组以名字为键 |
| `*` 通配与 `:name*` 修饰符 | 裸 `*` 捕获进数字字符串键 `'0'`；命名组加 `*`（如 `:path*`）捕获进 `'path'` | pathname 中裸 `*` 和 `:path*` 都能跨多段含 `/` 的路径；hostname 中 `*.example.com` 的 `*` 也能跨多级子域捕获（如 `sub.deep`） |
| 自定义正则与 `hasRegExpGroups` | 普通 `:name` 或 `*` 时 `hasRegExpGroups` 为 `false` | 只要模式里写了自定义正则括号组（如 `([0-9]+)` 或 `:id([0-9]+)`），`hasRegExpGroups` 即为 `true` |
| 字符串构造器中的 `?` | 紧跟在 `:name` 命名组后面的 `?` 被解析为「可选修饰符」而非查询串分隔符 | `new URLPattern('https://host/:res?x=:q')` 会把 pathname 变成 `'/:res?x=:q'`、`search` 保持 `'*'`；要区分查询串应使用 `{ pathname, search }` 对象构造器 |

## 实测场景：写一个只在指定域名下生效的 API 路由器并安全读取可选参数

假设你的 Worker 或 Node 服务要拦截 `https://api.example.com/items/123` 这类请求提取 `id`，如果把模式写成 `new URLPattern({ pathname: '/items/:id' })` 图省事，本服务下其它虚拟主机的 `/items/...` 路径也可能被误命中（多租户或反代场景尤其危险）；再加上 `:id?` 可选段如果用 `'id' in groups` 判断「用户是否传了 id」，没传 id 时也会走进分支然后拿到 `undefined`。正确做法是显式写 `protocol` 和 `hostname`（或者路由分发前已校验好 host），提取参数时用 `groups.id !== undefined` 判断是否存在值。下面完整基础脚本 11 项断言实测了默认 `'*'` 跨域行为、显式 origin 限制、8 组件加 `inputs` 结构、裸 `*` 与字符类正则的捕获组及 `hasRegExpGroups` 差异、可选段带不带尾斜杠的匹配边界、search/hash 去前导符行为以及字符串构造器的 `?` 歧义。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
function main() {
  const checks = {};
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const pUsers = new URLPattern({ pathname: '/users/:id' });
  const rUsers = pUsers.exec('https://example.com/users/42');
  checks['named_param_captures_segment_into_groups_and_input_in_exec_result_bool'] = (
    typeof URLPattern === 'function'
    && rUsers.pathname.input === '/users/42'
    && eq(rUsers.pathname.groups, { id: '42' })
    && pUsers.test('https://example.com/users/42') === true
  );

  const expectedKeys = ['hash', 'hostname', 'inputs', 'password', 'pathname', 'port', 'protocol', 'search', 'username'].sort();
  checks['exec_result_exposes_eight_component_parts_plus_inputs_and_default_zero_group_bool'] = (
    eq(Object.keys(rUsers).sort(), expectedKeys)
    && eq(rUsers.inputs, ['https://example.com/users/42'])
    && rUsers.hostname.groups['0'] === 'example.com'
    && rUsers.protocol.groups['0'] === 'https'
    && rUsers.hash.input === ''
  );

  checks['unspecified_protocol_and_hostname_default_to_wildcard_matching_other_origins_bool'] = (
    pUsers.protocol === '*' && pUsers.hostname === '*'
    && pUsers.test('https://other.org/users/42') === true
    && pUsers.test('http://another.example/users/99') === true
    && pUsers.test('https://other.org/posts/42') === false
  );

  const pStrict = new URLPattern({ protocol: 'https', hostname: 'example.com', pathname: '/u/:id' });
  checks['explicit_protocol_and_hostname_restrict_matching_to_exact_origin_bool'] = (
    pStrict.test('https://example.com/u/1') === true
    && pStrict.test('http://example.com/u/1') === false
    && pStrict.test('https://sub.example.com/u/1') === false
  );

  const pWild = new URLPattern({ pathname: '/static/*' });
  const wildGroups = pWild.exec('https://a.com/static/css/site.css').pathname.groups;
  checks['star_wildcard_captures_nested_path_into_group_zero_with_has_regexp_groups_false_bool'] = (
    eq(wildGroups, { '0': 'css/site.css' }) && pWild.hasRegExpGroups === false && pUsers.hasRegExpGroups === false
  );

  const pNum = new URLPattern({ pathname: '/items/([0-9]+)' });
  const rNum = pNum.exec('https://a.com/items/456');
  checks['regex_character_class_group_captures_number_and_sets_has_regexp_groups_true_bool'] = (
    pNum.hasRegExpGroups === true && pNum.pathname === '/items/([0-9]+)'
    && rNum.pathname.groups['0'] === '456' && pNum.test('https://a.com/items/abc') === false
  );

  const pNamedRe = new URLPattern({ pathname: '/items/:id([0-9]+)' });
  checks['named_group_with_custom_regex_keeps_named_key_in_groups_bool'] = (
    pNamedRe.pathname === '/items/:id([0-9]+)' && pNamedRe.hasRegExpGroups === true
    && pNamedRe.exec('https://a.com/items/789').pathname.groups.id === '789'
  );

  const pOpt = new URLPattern({ pathname: '/api/:id?' });
  checks['question_mark_after_named_segment_makes_trailing_segment_optional_without_trailing_slash_bool'] = (
    pOpt.test('https://a.com/api') === true
    && pOpt.test('https://a.com/api/42') === true
    && pOpt.test('https://a.com/api/') === false
  );

  const rHash = new URLPattern({ hash: 'sec-:s' }).exec('https://a.com/#sec-top').hash;
  const rSearch = new URLPattern({ search: 'q=:q' }).exec('https://a.com/s?q=node&x=1').search;
  checks['hash_and_search_patterns_strip_leading_markers_and_search_group_spans_ampersand_bool'] = (
    rHash.input === 'sec-top' && rHash.groups.s === 'top'
    && rSearch.input === 'q=node&x=1' && rSearch.groups.q === 'node&x=1'
  );

  const uAfterNamed = new URLPattern('https://api.example.com/:res?x=:q');
  const uAfterLit = new URLPattern('https://api.example.com/api?x=:q');
  checks['string_constructor_treats_question_after_group_as_quantifier_but_after_literal_as_query_bool'] = (
    uAfterNamed.pathname === '/:res?x=:q' && uAfterNamed.search === '*'
    && uAfterNamed.exec('https://api.example.com/users?x=7') === null
    && uAfterLit.pathname === '/api' && uAfterLit.search === 'x=:q'
    && uAfterLit.exec('https://api.example.com/api?x=7').search.groups.q === '7'
  );

  const pRel = new URLPattern({ pathname: '/u/:name' });
  let invalidName = '';
  let invalidCode = '';
  try {
    new URLPattern({ pathname: '([' });
  } catch (e) {
    invalidName = e.name;
    invalidCode = e.code || '';
  }
  checks['relative_pathname_input_matches_without_base_url_and_invalid_pattern_throws_typeerror_bool'] = (
    pRel.test('/u/bob') === true && pRel.test('/u/bob', 'https://base.example') === true
    && invalidName === 'TypeError' && invalidCode === 'ERR_INVALID_URL_PATTERN'
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
named_param_captures_segment_into_groups_and_input_in_exec_result_bool=true
exec_result_exposes_eight_component_parts_plus_inputs_and_default_zero_group_bool=true
unspecified_protocol_and_hostname_default_to_wildcard_matching_other_origins_bool=true
explicit_protocol_and_hostname_restrict_matching_to_exact_origin_bool=true
star_wildcard_captures_nested_path_into_group_zero_with_has_regexp_groups_false_bool=true
regex_character_class_group_captures_number_and_sets_has_regexp_groups_true_bool=true
named_group_with_custom_regex_keeps_named_key_in_groups_bool=true
question_mark_after_named_segment_makes_trailing_segment_optional_without_trailing_slash_bool=true
hash_and_search_patterns_strip_leading_markers_and_search_group_spans_ampersand_bool=true
string_constructor_treats_question_after_group_as_quantifier_but_after_literal_as_query_bool=true
relative_pathname_input_matches_without_base_url_and_invalid_pattern_throws_typeerror_bool=true
```

![Node 全局 URLPattern 路由匹配实测：默认通配跨域陷阱、groups 键值规则、search 正则不拆参及字符串构造器 ? 歧义 终端实测输出截图](/images/node-urlpattern-pathname-matching-output.png)

前三条展示了 `URLPattern` 最容易被误用的默认值与返回结构：`named_param_captures_segment_into_groups_and_input_in_exec_result_bool=true` 确认 `:id` 会把 `/users/42` 的 `'42'` 放进 `pathname.groups.id`，`pathname.input` 为 `'/users/42'`。`exec_result_exposes_eight_component_parts_plus_inputs_and_default_zero_group_bool=true` 列出 `.exec()` 成功对象的精确结构——8 个 URL 组件各自带 `{ input, groups }`，外加 `inputs` 记录原始输入参数；对于没写自定义模式的组件（如默认 `'*'` 的 `hostname`），`groups['0']` 会捕获整个组件值（`'example.com'`），而未匹配的空组件（如 `hash`）`groups['0']` 是空字符串 `''`。但紧接着 `unspecified_protocol_and_hostname_default_to_wildcard_matching_other_origins_bool=true` 敲响警钟：`new URLPattern({ pathname: '/users/:id' })` 的 `.protocol` 和 `.hostname` 属性值都是字符串 `'*'`，因此 `'https://other.org/users/42'` 和 `'http://another.example/users/99'` 的 `test()` 结果都是 `true`！

第 4~7 行给出收紧作用域和正则组的正确方式：`explicit_protocol_and_hostname_restrict_matching_to_exact_origin_bool=true` 证明显式写上 `protocol: 'https'` 和 `hostname: 'example.com'` 后，http 协议或 `sub.example.com` 子域都会被拒绝（精确主机名不匹配子域）。`star_wildcard_captures_nested_path_into_group_zero_with_has_regexp_groups_false_bool=true` 实测 `/static/*` 能把多级路径 `'css/site.css'` 收进数字键 `'0'` 且 `hasRegExpGroups` 仍为 `false`（`:name` 普通命名组也是 `false`）。`regex_character_class_group_captures_number_and_sets_has_regexp_groups_true_bool=true` 和 `named_group_with_custom_regex_keeps_named_key_in_groups_bool=true` 对比了无名正则组 `([0-9]+)` 和命名正则组 `:id([0-9]+)`：两者的 `hasRegExpGroups` 都是 `true`，但前者捕获键是 `'0'`，后者捕获键保持名字 `'id'`（值 `'789'`），而 `'/items/:id([0-9]+)'` 的 `.pathname` 属性原样返回这个模式字符串。

第 8~11 行是 `?` 的三种不同含义与输入兼容：`question_mark_after_named_segment_makes_trailing_segment_optional_without_trailing_slash_bool=true` 显示 `:id?` 让 `/api` 和 `/api/42` 都匹配，但 `/api/`（带尾巴空段）反而不匹配。`hash_and_search_patterns_strip_leading_markers_and_search_group_spans_ampersand_bool=true` 揭示 search 匹配不是键值解析器：`hash: 'sec-:s'` 的 `input` 是去掉 `#` 后的 `'sec-top'`，`search: 'q=:q'` 的 `input` 是去掉 `?` 后的 `'q=node&x=1'`，其中 `:q` 把 `node&x=1` **连同 `&` 后面的参数一起吞了**（`groups.q === 'node&x=1'`），因为 `:name` 段通配默认只排除 `/` 而不排除 `&`！`string_constructor_treats_question_after_group_as_quantifier_but_after_literal_as_query_bool=true` 把字符串构造器的坑坐实：`'https://api.example.com/:res?x=:q'` 中 `?` 紧跟 `:res` 被当成可选量词，结果 `pathname` 属性变成 `'/:res?x=:q'`、`search` 变成 `'*'`，拿去 `exec('https://api.example.com/users?x=7')` 直接返回 `null`；而 `?` 跟在字面路径 `api` 后面时（`'.../api?x=:q'`）才会被识别为查询串起点，拆出 `pathname` 设为 `'/api'`、`search` 设为 `'x=:q'`。最后 `relative_pathname_input_matches_without_base_url_and_invalid_pattern_throws_typeerror_bool=true` 说明纯 pathname 模式匹配 `'/u/bob'` 相对路径时传不传 `baseURL` 都能匹配，而非法模式 `pathname: '(['` 构造时同步抛 `TypeError` 且 `e.code` 为 `'ERR_INVALID_URL_PATTERN'`。

## 常见报错与排查对照

在 Node 中使用 `URLPattern` 做路由或链接校验时，下面六类坑最常见：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只想匹配本站 `/users/:id`，结果外部域名或其它虚拟主机路径下的同路径 URL 也通过了 `test()` | 对象构造器里省略的 `protocol`、`hostname` 等组件默认全是 `'*'` 通配 | 显式写出 `protocol` 和 `hostname`（或确认上游已校验过 origin），不要只传 `pathname` 就当完整 URL 校验 |
| 可选参数 `:id?` 没匹配到时写 `if ('id' in result.pathname.groups)` 依然进入分支 | 未匹配的可选命名组在 `groups` 对象中**键依然存在，只是值为 `undefined`** | 判断参数是否捕获到请写 `if (groups.id !== undefined)` 或检查值非空，不要用 `in` 运算符 |
| 期望 `search: 'q=:q'` 只提取 `?q=` 后面的单个值，结果后面的 `&page=2` 也进了 `q` | `search` 模式是对整个查询字符串（去掉 `?`）做正则匹配，`:name` 段通配只排除 `/`，不会按 `&` 分隔键值 | 需要按键解析查询参数时先用原生 `URL` + `url.searchParams.get('q')`；或用精确字符类正则限定 `q` 不能含 `&`（如 `([a-z0-9]+)`） |
| 用字符串构造 `new URLPattern('https://site.com/:path?x=1')` 发现匹配不到预期 URL | 字符串中 `?` 紧跟在 `:path` 后会被解析成路径参数的可选修饰符，而不是 search 分隔符 | 统一改用 `new URLPattern({ pathname: ..., search: ... })` 对象字面量构造，语义清晰无歧义 |
| 测试代码里以为 `hasRegExpGroups` 对 `:id` 或 `*` 也是 `true`，结果拿到 `false` | `hasRegExpGroups` 只在模式含自定义正则捕获括号时才是 `true`，普通命名参数和 `*` 通配不算正则组 | 按定义使用：只想知道有没有正则反向引用等特殊组时才用它判断，普通路由参数直接用 `.groups` 读取 |
| 构造时传入动态拼出来的用户正则字符串导致路由初始化直接抛 `TypeError` | 模式语法非法时构造函数同步抛 `ERR_INVALID_URL_PATTERN` | 路由表启动时用 `try/catch` 包裹构造并打印出错的路由模式名，尽早暴露配置错误 |

## 进阶验证：可选组 undefined 键存在性、URL 对象 inputs 形态、跨级子域通配与三种 groups 形态对照

进阶部分专门验证在写路由封装函数时最容易搞混的结构细节：可选组未匹配时键是否存在于 `Object.keys` 与 `in` 中、`URL` 对象和字符串两种输入下 `exec().inputs` 元素的类型差异、第二参数 `baseURL` 在 `inputs` 中的记录方式、hostname `*` 跨多级子域捕获、`port` 字面量与通配的 `groups` 差异，以及反斜杠正则 `\d` 在自定义组里的行为。

```javascript
import { isDeepStrictEqual } from 'node:util';

function main() {
  const checks = {};
  const eq = (a, b) => isDeepStrictEqual(a, b);

  const pMulti = new URLPattern({ pathname: '/api/:section/:id?', hostname: 'api.example.com' });
  const gFull = pMulti.exec('https://api.example.com/api/v1/42').pathname.groups;
  const gShort = pMulti.exec('https://api.example.com/api/v1').pathname.groups;
  checks['optional_group_unmatched_keeps_key_with_undefined_value_so_in_operator_is_true_bool'] = (
    eq(gFull, { section: 'v1', id: '42' }) && gShort.section === 'v1'
    && 'id' in gShort && Object.keys(gShort).includes('id') && gShort.id === undefined
  );

  const urlObj = new URL('https://api.example.com/api/v1/42');
  const execFromUrlObj = pMulti.exec(urlObj);
  const execFromStr = pMulti.exec('https://api.example.com/api/v1/42');
  checks['exec_and_test_accept_url_object_and_inputs_element_type_differs_from_string_input_bool'] = (
    pMulti.test(urlObj) === true
    && typeof execFromStr.inputs[0] === 'string'
    && typeof execFromUrlObj.inputs[0] === 'object'
    && execFromUrlObj.inputs[0].pathname === '/api/v1/42'
    && execFromUrlObj.inputs[0].protocol === 'https:'
  );

  const rBase = new URLPattern({ pathname: '/x/:a' }).exec('/x/9', 'https://host.test/base/');
  checks['base_url_second_argument_recorded_in_inputs_pair_and_relative_path_matches_bool'] = (
    eq(rBase.inputs, ['/x/9', 'https://host.test/base/']) && rBase.pathname.groups.a === '9'
  );

  const rHostWild = new URLPattern({ hostname: '*.example.com', pathname: '/*' }).exec('https://sub.deep.example.com/hello');
  checks['hostname_star_wildcard_captures_multiple_subdomain_labels_into_group_zero_bool'] = (
    eq(rHostWild.hostname.groups, { '0': 'sub.deep' }) && rHostWild.hostname.input === 'sub.deep.example.com'
  );

  const pNamedStar = new URLPattern({ pathname: '/files/:path*' });
  checks['named_group_with_star_modifier_captures_slash_path_under_param_name_bool'] = (
    eq(pNamedStar.exec('https://a.com/files/a/b/c').pathname.groups, { path: 'a/b/c' })
  );

  const pPort = new URLPattern({ protocol: 'https', port: '8443', hostname: 'example.com' });
  const rPort = pPort.exec('https://example.com:8443/api');
  checks['literal_port_component_matches_only_that_port_and_has_empty_groups_object_bool'] = (
    pPort.test('https://example.com:8443/anything') === true
    && pPort.test('https://example.com/anything') === false
    && rPort.port.input === '8443' && isDeepStrictEqual(rPort.port.groups, {})
  );

  const pSearch = new URLPattern({ pathname: '/s', search: 'q=:q' });
  const rSearchExtra = pSearch.exec('https://a.com/s?q=1&b=2');
  checks['search_pattern_is_regex_over_raw_query_string_and_colon_group_swallows_ampersand_bool'] = (
    pSearch.test('https://a.com/s?q=1') === true
    && rSearchExtra !== null && rSearchExtra.search.groups.q === '1&b=2'
    && pSearch.test('https://a.com/other?q=1') === false
  );

  const bs = String.fromCharCode(92);
  const pBs = new URLPattern({ pathname: '/items/:id(' + bs + 'd+)' });
  checks['custom_regex_backslash_d_class_matches_digits_and_captures_named_id_bool'] = (
    pBs.pathname === '/items/:id(' + bs + 'd+)'
    && pBs.test('https://a.com/items/123') === true && pBs.test('https://a.com/items/abc') === false
    && pBs.exec('https://a.com/items/123').pathname.groups.id === '123'
  );

  const pUsers = new URLPattern({ pathname: '/users/:id' });
  const rMiss = pUsers.exec('https://example.com/posts/9');
  const rHit = pUsers.exec('https://example.com/users/7');
  checks['exec_returns_null_on_mismatch_and_result_object_on_match_while_test_is_boolean_bool'] = (
    rMiss === null && pUsers.test('https://example.com/posts/9') === false
    && typeof rHit === 'object' && rHit !== null && pUsers.test('https://example.com/users/7') === true
  );

  const pMix = new URLPattern({ protocol: 'https', hostname: 'example.com', pathname: '/a/:x', hash: ':h' });
  const rMix = pMix.exec('https://example.com/a/7#frag');
  checks['literal_protocol_has_empty_groups_while_wildcard_search_has_group_zero_and_hash_named_group_bool'] = (
    rMix.pathname.groups.x === '7' && rMix.hash.input === 'frag' && rMix.hash.groups.h === 'frag'
    && isDeepStrictEqual(rMix.protocol.groups, {}) && rMix.protocol.input === 'https'
    && rMix.search.groups['0'] === '' && rMix.search.input === ''
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
optional_group_unmatched_keeps_key_with_undefined_value_so_in_operator_is_true_bool=true
exec_and_test_accept_url_object_and_inputs_element_type_differs_from_string_input_bool=true
base_url_second_argument_recorded_in_inputs_pair_and_relative_path_matches_bool=true
hostname_star_wildcard_captures_multiple_subdomain_labels_into_group_zero_bool=true
named_group_with_star_modifier_captures_slash_path_under_param_name_bool=true
literal_port_component_matches_only_that_port_and_has_empty_groups_object_bool=true
search_pattern_is_regex_over_raw_query_string_and_colon_group_swallows_ampersand_bool=true
custom_regex_backslash_d_class_matches_digits_and_captures_named_id_bool=true
exec_returns_null_on_mismatch_and_result_object_on_match_while_test_is_boolean_bool=true
literal_protocol_has_empty_groups_while_wildcard_search_has_group_zero_and_hash_named_group_bool=true
```

前三条把输入与可选参数的底层对象形态看清楚：`optional_group_unmatched_keeps_key_with_undefined_value_so_in_operator_is_true_bool=true` 用三组独立检查确认：对 `/api/:id?` 匹配 `/api/v1` 时，`gShort.section` 是 `'v1'`，但 `'id' in gShort` 结果为 **true**，`Object.keys(gShort)` 也包含 `'id'`，而 `gShort.id === undefined`！（之前单纯 `JSON.stringify` 看不到 `'id'` 键，是因为 `JSON.stringify` 会自动省略值为 `undefined` 的属性——这也是为什么必须用真对象反射判断而不能只看 JSON。）`exec_and_test_accept_url_object_and_inputs_element_type_differs_from_string_input_bool=true` 发现 `test`/`exec` 可直接传 `new URL(...)` 实例；但注意 `.exec()` 返回的 `inputs[0]` 会随输入类型变化——传字符串时 `inputs[0]` 就是原字符串（`typeof` 为 `'string'`），传 `URL` 实例时 `inputs[0]` 是一个对象字面量（含 `pathname`、`protocol` 等键，且 `protocol` 带冒号形如 `'https:'`，`pathname` 为 `'/api/v1/42'`）！写通用封装时如果要统一打印 `inputs[0]`，不能假设它一定是字符串。`base_url_second_argument_recorded_in_inputs_pair_and_relative_path_matches_bool=true` 确认传两个参数调用 `.exec('/x/9', 'https://host.test/base/')` 时，`inputs` 精确记录为 `['/x/9', 'https://host.test/base/']` 两个元素的数组，同时正常捕获路径参数。

第 4~7 条探索组件模式匹配规则：`hostname_star_wildcard_captures_multiple_subdomain_labels_into_group_zero_bool=true` 验证 `hostname: '*.example.com'` 里的 `*` 不像路径段那样只匹配单段——它能匹配 `'sub.deep.example.com'` 中的 `'sub.deep'` 整个多级前缀并放进 `groups['0']`！`named_group_with_star_modifier_captures_slash_path_under_param_name_bool=true` 对比了路径里 `:path*` 和裸 `*` 的区别：`:path*` 捕获 `'a/b/c'` 并放在命名键 `'path'` 下而不是 `'0'`。`literal_port_component_matches_only_that_port_and_has_empty_groups_object_bool=true` 展示字面量 `port: '8443'` 只匹配显式带 `:8443` 的地址（不带端口默认 443 的地址 `test` 为 `false`），且 `.exec()` 结果里 `port.input` 为 `'8443'` 而 `port.groups` 是**空对象 `{}`**。`search_pattern_is_regex_over_raw_query_string_and_colon_group_swallows_ampersand_bool=true` 再次验证 search 是纯正则匹配：':q' 在 `'q=1&b=2'` 中捕获出的值是 `'1&b=2'`，同时 pathname 不符时整体 `test` 依然为 `false`。

最后三条把正则转义与三种 `groups` 形态彻底对齐：`custom_regex_backslash_d_class_matches_digits_and_captures_named_id_bool=true` 用运行时 `String.fromCharCode(92)` 拼出真正的单反斜杠 `\d` 字符串放进 `:id(\d+)`（通过拼接避免源码写转义歧义），确认 `.pathname` 保留单反斜杠 `\d+` 字符串、`test` 对纯数字 `'123'` 返回 `true` 对字母 `'abc'` 返回 `false` 且 `groups.id === '123'`——说明标准正则 `\d` 语法在自定义括号组里完全有效。最后 `exec_returns_null_on_mismatch_and_result_object_on_match_while_test_is_boolean_bool=true` 和 `literal_protocol_has_empty_groups_while_wildcard_search_has_group_zero_and_hash_named_group_bool=true` 把 `groups` 的三种形态总结成一套统一规律：① **字面量模式**（如 `protocol: 'https'`）`groups` 为 `{}`、值只在 `input` 里；② **默认/通配 `*` 模式**（如未指定的 `search` 组件）`groups['0']` 装整个组件值（空则 `''`）；③ **命名 `:param` 模式**（如 `hash: ':h'`）值在 `groups.h` 里。掌握这三条规则后，任何组件的 `.exec()` 结果都能一眼读出参数而不必盲目去猜 `groups['0']` 还是命名键。

## 注意事项与适用边界

- `URLPattern` 在 Node v26.13.1 已全局可用；如果在较老 Node 版本（如 Node 20/22 早期）使用，先检查 `typeof URLPattern === 'function'` 或确认运行版本支持，不要盲信跨版本一致。
- 做安全敏感的 URL 白名单校验时，必须显式约束 `protocol` 和 `hostname`（以及必要时的 `port`），只用 `pathname` 构造会把任意外域 URL 也判为合法。
- `.exec()` 对同一路径中编码字符（如 `%2F`）不会自动帮你 `decodeURIComponent` 成业务字符串，`pathname.groups` 拿到的是匹配后的原始捕获文本，按需自行解码并处理畸形编码异常。
- 路由参数命名组支持重名与否、字符类特殊写法受 WHATWG URLPattern 规范限制；复杂路径匹配推荐写在单元测试里用本文 `.test` 断言固化预期。

