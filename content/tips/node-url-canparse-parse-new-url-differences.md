---
title: URL.canParse 与 URL.parse 解析差异实测避坑
slug: node-url-canparse-parse-new-url-differences
summary: 分清 URL.canParse、URL.parse 与 new URL 的返回、异常与 base 规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-25'
publishedAt: '2026-09-25'
tags:
- nodejs
- url
- whatwg-url
- urlparse
- validation
---

本篇聚焦 Node.js 中 WHATWG `URL` 的三个入口：`URL.canParse`、`URL.parse` 与 `new URL`，讲清它们在返回值形态、异常模型、`base` 参数处理和边界输入上的差异与选型规则。

很多人先写 `canParse` 判断再 `new URL` 拿实例，这会把同一字符串解析两遍。本机实测对字符串输入恒有 `canParse` 与 `URL.parse(...) !== null` 结果相等：要实例直接 `URL.parse` 一次判 `null` 即可，不必先预检。

异常模型也不是「前两个永不抛错」。普通字符串解析失败时它们只返回 `false` 或 `null`，但参数或 `base` 为 `Symbol` 或 `toString` 抛错时，WebIDL 转字符串异常照样抛出，且这类 `TypeError` 没有 `ERR_INVALID_URL` 错误码。

本篇全部结论在 Node.js v26.13.1 实测复核，还会验证反斜杠协议差异、内嵌 TAB/LF 被剥离的安全风险、非法 `base` 连累合法绝对 URL，以及同特殊协议缺双斜杠写法被当成相对路径合并的反直觉行为。

## 操作与核心参数

下面这段 Node.js 代码并排演示好 URL、坏字符串、缺 base 相对路径、非法 base 覆盖绝对 URL 等输入下三种入口的结果，同时展示 `e.input` 与 `e.base` 详情、`Symbol` 让 `URL.canParse` 也抛 TypeError 的点、内嵌制表符绕过前缀检查的现象与 punycode 输出。

```javascript
import { URL as NodeURL } from 'node:url';

function inspectAll(input, base) {
  const args = base === undefined ? [input] : [input, base];
  const cp = URL.canParse(...args);
  const p = URL.parse(...args);
  let nu;
  try { nu = 'ok:' + new URL(...args).href; }
  catch (e) { nu = `${e.name}:${e.code}:input=${e.input}`; }
  return `canParse=${cp} parse=${p === null ? 'null' : p.href} newURL=${nu}`;
}

console.log('same_ctor:', URL === NodeURL, 'lengths:', URL.canParse.length, URL.parse.length);
console.log('good:', inspectAll('https://Example.COM:443/a/../b?x=1#frag'));
console.log('bad_str:', inspectAll('not a url'));
console.log('rel_no_base:', inspectAll('/app/page'));
console.log('rel_with_base:', inspectAll('rel/page', new URL('https://example.com/root/dir/')));

console.log('abs_with_bad_base:', URL.canParse('https://ok.test/', 'bad base'), URL.parse('https://ok.test/', 'bad base'));
try { new URL('https://ok.test/', 'bad base'); }
catch (e) { console.log('err_input_and_base:', e.code, e.input, e.base); }

let symInfo = '';
try { URL.canParse(Symbol('s')); }
catch (e) { symInfo = `${e.name}:code=${e.code}:${e.message}`; }
console.log('symbol_input_on_canParse:', symInfo);

const tricky = 'java\tscript:alert(1)';
const tp = URL.parse(tricky);
console.log('embedded_tab_bypass:', tricky.startsWith('javascript:'), URL.canParse(tricky), tp?.protocol, tp?.href);
const idn = URL.parse('https://b\u00fccher.de');
console.log('idn_punycode:', idn?.href, idn?.hostname);
console.log('parse_once_example:', URL.parse('https://example.com:8080/a/../b')?.href ?? 'null');
```

| Node v26.13.1 实测行为与边界 | 返回值与签名形态 | Node v26.13.1 实测行为与边界 |
|---|---|---|
| 静态校验方法 `URL.canParse` | 返回布尔值；`.length` 实测为 `1`（可选 base 不计入） | 非法字符串或非法 base 返回 `false`；参数含 `Symbol` 时抛无 `code` 的 `TypeError` |
| `URL.parse(input, base)` 静态解析方法 | 返回新 `URL` 实例或严格 `null`；`.length` 同为 `1` | 失败返回严格 `null`（非 undefined），每次成功返回独立实例，改属性不影响原 base |
| `new URL(input, base)` 构造器 | 成功返回 `URL` 实例，失败抛 `TypeError` | 失败带 `ERR_INVALID_URL` code 与 `Invalid URL` 消息，附 `e.input` 及可选 `e.base` 字符串 |
| `base` 第二参数的可选类型与解析规则 | 支持绝对 URL 字符串或 `URL` 实例；省略或传 undefined 视为无 base | 传 null 或数字先转字符串；非法 base 会让原本合法的绝对输入也解析失败 |
| `e.input`、`e.base` 与错误键列表 | `new URL` 失败 TypeError 的自有可枚举属性 | 无 base 时键为 `code`、`input`，传非 undefined base 时多 `'base'` 键；值均为字符串 |
| `href` 规范化结果与非字符串参数转换规则 | 成功时三者 `.href` 一致；非字符串参数先按 WebIDL 转字符串 | host 小写去默认端口；`javascript:` 协议 `canParse` 也返回 true，不是安全白名单 |

## 用户提交跳转链接的入口校验与规范化

假设你在写带「用户自定义跳转链接」的 Node.js Web 后端，请求体里的 `redirectUrl` 可能是绝对 URL，也可能是站内相对路径 `/dashboard`、`?tab=2`，还可能混进空串、非法端口或带制表符的恶意字符串。早期同事写 `URL.canParse(url, base)` 通过后再调 `URL.parse` 拿实例，把字符串解析了两遍；另一位同事先对原始字符串做 `startsWith('https:')` 检查，结果被带前导空格或内嵌 TAB 的输入绕过。

入口处理按所需产物二选一、只解析一次：需要实例做后续白名单判断时直接 `const u = URL.parse(raw, base)` 并判 `u === null` 拒绝；需要把失败原因写进审计日志时用 `try { new URL(raw, base) } catch (e)`，先判 `e instanceof TypeError && e.code === 'ERR_INVALID_URL'` 识别 URL 语法或 base 失败，再单独处理其他异常类型。

安全校验必须放在**解析规范化之后**：先拿到实例再检查 `u.protocol` 是否在 `https:` 白名单内、核对 `u.hostname` 是否为精确允许的域名（避免简单后缀匹配误放拼接域名）。同时把配置里的 base 在启动阶段预先构造成 `URL` 实例并校验——实测非法 base 会让连合法的绝对输入都解析失败，提前校验 base 能避免配置笔误导致线上链接校验全部失效。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { URL as NodeURL } from 'node:url';
import assert from 'node:assert/strict';

function throwsWith(fn, checkFn) {
  try {
    fn();
  } catch (e) {
    checkFn(e);
    return true;
  }
  throw new Error('expected function to throw');
}

function runChecks(checks) {
  const results = [];
  const failures = [];
  for (const [key, fn] of checks) {
    try {
      if (fn() === true) {
        results.push([key, true]);
      } else {
        results.push([key, false]);
        failures.push(key + ': returned non-true');
      }
    } catch (e) {
      results.push([key, false]);
      failures.push(key + ': ' + e.name + ': ' + e.message);
    }
  }
  if (results.length !== 10 || results.some(([, ok]) => ok !== true)) {
    process.stderr.write(failures.join('\n') + '\n');
    process.exit(1);
  }
  for (const [key] of results) {
    process.stdout.write(key + '=true\n');
  }
}

runChecks([
  ['static_methods_lengths_and_node_url_identity_bool', () => {
    assert.equal(URL, NodeURL);
    assert.equal(typeof URL.canParse, 'function');
    assert.equal(typeof URL.parse, 'function');
    assert.equal(URL.canParse.length, 1);
    assert.equal(URL.parse.length, 1);
    assert.equal(URL.length, 1);
    const cp = URL.canParse;
    const pp = URL.parse;
    assert.equal(cp('https://a.test'), true);
    assert.equal(pp('https://a.test')?.href, 'https://a.test/');
    assert.equal(cp('/rel'), false);
    assert.equal(pp(''), null);
    assert.equal('href' in URL.prototype, true);
    assert.equal(typeof Object.getOwnPropertyDescriptor(URL.prototype, 'href').get, 'function');
    return true;
  }],

  ['valid_urls_normalization_agrees_across_three_ways_bool', () => {
    const cases = [
      ['https://Example.COM:443/a/../b?x=1#frag', 'https://example.com/b?x=1#frag'],
      ['http://example.com:8080', 'http://example.com:8080/'],
      ['http://example.com:80', 'http://example.com/'],
      ['https://example.com:8443', 'https://example.com:8443/'],
      ['https://user:pass@Example.com:443/p', 'https://user:pass@example.com/p'],
      ['file:///C:/a b.txt', 'file:///C:/a%20b.txt'],
    ];
    for (const [inp, expected] of cases) {
      assert.equal(URL.canParse(inp), true);
      const p = URL.parse(inp);
      assert.ok(p instanceof URL);
      assert.ok(p instanceof NodeURL);
      assert.equal(p.href, expected);
      assert.equal(p.toString(), expected);
      assert.equal(new URL(inp).href, expected);
    }
    return true;
  }],

  ['invalid_urls_false_null_and_err_invalid_url_bool', () => {
    const badInputs = ['', 'not a url', 'http://exa mple.com', 'http://[::1', 'http://example.com:99999', 'https://example.com:abc'];
    for (const inp of badInputs) {
      assert.equal(URL.canParse(inp), false);
      assert.equal(URL.parse(inp), null);
      throwsWith(() => new URL(inp), (e) => {
        assert.ok(e instanceof TypeError);
        assert.equal(e.name, 'TypeError');
        assert.equal(e.code, 'ERR_INVALID_URL');
        assert.equal(e.message, 'Invalid URL');
        assert.equal(e.input, inp);
        assert.equal(Object.hasOwn(e, 'base'), false);
        assert.equal('base' in e, false);
        assert.equal(e.base, undefined);
      });
    }
    return true;
  }],

  ['missing_and_invalid_base_relative_inputs_bool', () => {
    assert.equal(URL.canParse('/rel/path'), false);
    assert.equal(URL.parse('/rel/path'), null);
    throwsWith(() => new URL('/rel/path'), (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
      assert.equal(e.input, '/rel/path');
      assert.equal(Object.hasOwn(e, 'base'), false);
    });
    assert.equal(URL.canParse('/rel/path', 'not a valid base'), false);
    assert.equal(URL.parse('/rel/path', 'not a valid base'), null);
    throwsWith(() => new URL('/rel/path', 'not a valid base'), (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
      assert.equal(e.input, '/rel/path');
      assert.equal(Object.hasOwn(e, 'base'), true);
      assert.equal(e.base, 'not a valid base');
    });
    assert.equal(URL.canParse('https://a.test', undefined), true);
    assert.equal(URL.parse('https://a.test', undefined)?.href, 'https://a.test/');
    assert.equal(URL.canParse('rel', undefined), false);
    assert.equal(URL.parse('rel', undefined), null);
    throwsWith(() => new URL('rel', undefined), (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
      assert.equal(Object.hasOwn(e, 'base'), false);
    });
    return true;
  }],

  ['base_url_instance_and_relative_matrix_bool', () => {
    const base = new URL('https://base.test/a/b?old=1');
    const baseHrefBefore = base.href;
    const cases = [
      ['rel', 'https://base.test/a/rel'],
      ['?q=1', 'https://base.test/a/b?q=1'],
      ['#frag', 'https://base.test/a/b?old=1#frag'],
      ['//other.test/x', 'https://other.test/x'],
    ];
    for (const [inp, expected] of cases) {
      assert.equal(URL.canParse(inp, base), true);
      assert.equal(URL.parse(inp, base)?.href, expected);
      assert.equal(new URL(inp, base).href, expected);
    }
    assert.equal(URL.parse('rel', new URL('https://base.test/a/b/'))?.href, 'https://base.test/a/b/rel');
    assert.equal(base.href, baseHrefBefore);
    return true;
  }],

  ['special_vs_opaque_backslashes_and_control_strip_bool', () => {
    const bs = '\\\\example.com\\path';
    assert.equal(URL.canParse(bs, 'http://base.test'), true);
    assert.equal(URL.parse(bs, 'http://base.test')?.href, 'http://example.com/path');
    assert.equal(URL.canParse(bs), false);
    assert.equal(URL.parse(bs), null);
    const opaque = 'foo:bar\\baz';
    assert.equal(URL.canParse(opaque), true);
    assert.equal(URL.parse(opaque)?.href, opaque);
    assert.equal(URL.parse(opaque)?.host, '');
    const withCtrl = 'ht\ttp://exa\nmple.com';
    assert.equal(URL.canParse(withCtrl), true);
    assert.equal(URL.parse(withCtrl)?.href, 'http://example.com/');
    const padded = '  https://example.com/a  ';
    assert.equal(URL.canParse(padded), true);
    assert.equal(URL.parse(padded)?.href, 'https://example.com/a');
    return true;
  }],

  ['idn_punycode_host_vs_percent_path_bool', () => {
    const idnUrl = 'https://b\u00fccher.de';
    assert.equal(URL.canParse(idnUrl), true);
    const p1 = URL.parse(idnUrl);
    assert.equal(p1?.href, 'https://xn--bcher-kva.de/');
    assert.equal(p1?.hostname, 'xn--bcher-kva.de');
    assert.equal(p1?.host, 'xn--bcher-kva.de');
    const idnRel = 'b\u00fccher.example';
    assert.equal(URL.canParse(idnRel, 'https://example.com'), true);
    const p2 = URL.parse(idnRel, 'https://example.com');
    assert.equal(p2?.href, 'https://example.com/b%C3%BCcher.example');
    assert.equal(p2?.hostname, 'example.com');
    assert.equal(p2?.pathname, '/b%C3%BCcher.example');
    return true;
  }],

  ['non_string_input_coercion_and_symbol_typeerror_bool', () => {
    assert.equal(URL.canParse(123), false);
    assert.equal(URL.parse(123), null);
    throwsWith(() => new URL(123), (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
      assert.equal(e.input, '123');
      assert.equal(typeof e.input, 'string');
    });
    assert.equal(URL.canParse(123, 'https://a.test/'), true);
    assert.equal(URL.parse(123, 'https://a.test/')?.href, 'https://a.test/123');
    assert.equal(new URL(123, 'https://a.test/').href, 'https://a.test/123');
    const obj = { toString() { return 'https://obj.test/x'; } };
    assert.equal(URL.canParse(obj), true);
    assert.equal(URL.parse(obj)?.href, 'https://obj.test/x');
    assert.equal(new URL(obj).href, 'https://obj.test/x');
    const sym = Symbol('s');
    for (const fn of [() => URL.canParse(sym), () => URL.parse(sym), () => new URL(sym)]) {
      throwsWith(fn, (e) => {
        assert.ok(e instanceof TypeError);
        assert.equal(e.code, undefined);
        assert.equal(e.message, 'Cannot convert a Symbol value to a string');
        assert.equal('input' in e, false);
      });
    }
    return true;
  }],

  ['parsed_fields_and_instance_independence_bool', () => {
    const s = 'https://user:pass@Example.com:443/a/../b?x=1#f';
    const u = URL.parse(s);
    assert.ok(u !== null);
    assert.equal(u.protocol, 'https:');
    assert.equal(u.username, 'user');
    assert.equal(u.password, 'pass');
    assert.equal(u.hostname, 'example.com');
    assert.equal(u.host, 'example.com');
    assert.equal(u.port, '');
    assert.equal(u.origin, 'https://example.com');
    assert.equal(u.pathname, '/b');
    assert.equal(u.search, '?x=1');
    assert.equal(u.hash, '#f');
    assert.equal(u.toString(), u.href);
    const p1 = URL.parse(s);
    const p2 = URL.parse(s);
    assert.notEqual(p1, p2);
    p1.hash = '#changed';
    assert.equal(p2.hash, '#f');
    assert.equal(URL.parse(s)?.hash, '#f');
    return true;
  }],

  ['canparse_not_scheme_allowlist_and_custom_tostring_bool', () => {
    const jsUrl = 'javascript:alert(1)';
    assert.equal(URL.canParse(jsUrl), true);
    const parsed = URL.parse(jsUrl);
    assert.ok(parsed !== null);
    assert.equal(parsed.protocol, 'javascript:');
    assert.equal(parsed.origin, 'null');
    assert.equal(new URL(jsUrl).href, jsUrl);

    function parseHttpUrl(input) {
      const u = URL.parse(input);
      if (u === null) return null;
      return (u.protocol === 'https:' || u.protocol === 'http:') ? u : null;
    }
    assert.equal(URL.canParse(jsUrl), true);
    assert.equal(parseHttpUrl(jsUrl), null);
    assert.equal(parseHttpUrl('https://example.com/ok')?.href, 'https://example.com/ok');

    const badObj = { toString() { throw new RangeError('custom_ts_err'); } };
    for (const fn of [() => URL.canParse(badObj), () => URL.parse(badObj)]) {
      throwsWith(fn, (e) => {
        assert.ok(e instanceof RangeError);
        assert.equal(e.message, 'custom_ts_err');
      });
    }
    return true;
  }],
]);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
static_methods_lengths_and_node_url_identity_bool=true
valid_urls_normalization_agrees_across_three_ways_bool=true
invalid_urls_false_null_and_err_invalid_url_bool=true
missing_and_invalid_base_relative_inputs_bool=true
base_url_instance_and_relative_matrix_bool=true
special_vs_opaque_backslashes_and_control_strip_bool=true
idn_punycode_host_vs_percent_path_bool=true
non_string_input_coercion_and_symbol_typeerror_bool=true
parsed_fields_and_instance_independence_bool=true
canparse_not_scheme_allowlist_and_custom_tostring_bool=true
```

![URL.canParse 与 URL.parse 解析差异实测避坑 终端实测输出截图](/images/node-url-canparse-parse-new-url-differences-output.png)

前两项确认构造器同源与成功归一化一致。`static_methods_lengths_and_node_url_identity_bool=true` 验证全局 `URL` 与 `node:url` 导入的构造器同一，`canParse` 与 `parse` 的 `.length` 均为 `1`（可选 `base` 不计入函数长度）；把两个静态方法解构脱离 `URL` 调用照常工作（不依赖 `this`），而 `URL.prototype.href` 是带 getter 函数的访问器属性。`valid_urls_normalization_agrees_across_three_ways_bool=true` 对六组输入断言三者结果一致：带大写主机、`443` 端口和 `a/..` 路径的 https 地址规范化为 'https://example.com/b?x=1#frag'（小写 host、去默认端口、折叠点段）；带 `:8080` 的裸 http 地址补尾斜杠，默认 `:80` 被去掉而非默认的 `8443` 保留；账密信息保留；`file` 路径空格编码为 `%20`。`invalid_urls_false_null_and_err_invalid_url_bool=true` 用空串、无 scheme 文本、host 含空格、IPv6 未闭合、端口 99999 与非数字端口验证：`canParse` 一律返回布尔 `false`、`URL.parse` 返回严格 `null`；`new URL` 全部抛 `TypeError`，`.name` 为 `'TypeError'`、`code` 为 `'ERR_INVALID_URL'`、`message` 精确为 `'Invalid URL'`、`e.input` 等于输入串，无 base 时无 `base` 自有属性。

第四、第五项验证相对路径与 `base` 交互。`missing_and_invalid_base_relative_inputs_bool=true` 测出 `/rel/path` 在无 base 或 base 为 `'not a valid base'` 时都走 false/null/抛错三态，但传入非 `undefined` 非法 base 时错误多出 `e.base` 且精确等于 `'not a valid base'`；显式传第二参 `undefined` 与完全省略行为一致（绝对地址正常得实例，相对 `rel` 判失败且无 `e.base` 键）。`base_url_instance_and_relative_matrix_bool=true` 确认 `base` 可直接传 `URL` 实例：对 https://base.test/a/b?old=1 传 `'rel'` 得到同目录 `https://base.test/a/rel`，'?q=1' 替换查询、`'#frag'` 替换片段、`'//other.test/x'` 替换整个 host；base 末尾带斜杠与否决定最后一段被当作目录还是文件（带尾斜杠时 `'rel'` 拼在 `/a/b/` 后），所有调用完成后原 `base.href` 逐字未变。

第六到第八项深入 WHATWG 解析与类型转换。`special_vs_opaque_backslashes_and_control_strip_bool=true` 验证双反斜杠主机路径配 `http` base 解析为 `'http://example.com/path'`（特殊协议下反斜杠当斜杠），不带 base 则 `false`；非特殊协议 `foo:` 的反斜杠原样保留且 `.host` 为空；内嵌 TAB/LF 的 scheme 或 host 输入解析成干净的 `'http://example.com/'`（控制字符被剥离而非拒绝），首尾空格被裁掉。`idn_punycode_host_vs_percent_path_bool=true` 区分非 ASCII 编码位置：放在 host 的非 ASCII 字符转成 punycode（如 `'https://xn--bcher-kva.de/'`），放在相对路径段里配 base 则编码为 UTF-8 百分号路径 `'/b%C3%BCcher.example'`，`hostname` 保持 base 主机不变。`non_string_input_coercion_and_symbol_typeerror_bool=true` 实测 `123` 无 base 返回 false/null 但报错里 `e.input` 已是字符串 `'123'`，配 `'https://a.test/'` base 后解析出 `https://a.test/123`；自定义 `toString` 对象也能解析；关键边界是传 `Symbol` 输入时 `URL.canParse` 和 `URL.parse` **也抛 `TypeError`**，且 `e.code` 为 `undefined`（无 `ERR_INVALID_URL`）、无 `input` 自有属性——异常发生在 WebIDL 转字符串阶段而非 URL 解析器内部。

最后两项给出实例独立性与协议白名单边界。`parsed_fields_and_instance_independence_bool=true` 核对解析实例的 `protocol`、`username`、`password`、`hostname`、`host`（默认端口去掉后 `host` 不含端口）、`port`、`origin`、`pathname`、`search`、`hash` 各字段精确值且 `toString()` 等于 `href`；两次 `URL.parse` 返回不同引用实例，改第一个的 `hash` 不影响第二个和后续解析结果。`canparse_not_scheme_allowlist_and_custom_tostring_bool=true` 验证 `'javascript:alert(1)'` 的 `canParse` 返回 `true`、解析实例 `protocol` 为 `'javascript:'` 且 `origin` 为字符串 `'null'`（解析器不拦截协议，语法有效不等于安全可跳转），因此脚本里用先 `URL.parse` 再判 `http:`/`https:` 白名单的安全封装能拒绝它而放行合法 https 地址；另外自定义 `toString` 抛 `RangeError` 时，`canParse` 与 `parse` 原样传播该 `RangeError` 而不返回 false/null。

## 常见报错与排查对照

下表整理了在 Node v26.13.1 中使用三种 URL 入口时最常见到的返回值差异、报错代码与触发原因，并给出可直接套用的代码处理策略。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: Invalid URL（code 为 ERR_INVALID_URL） | `new URL` 遇到非法绝对地址、缺 base 相对路径或非法 base | 要详情用 `try/catch` 读 `e.code` 与 `e.input`；只判成败改用一次 `URL.parse` |
| `URL.canParse` 抛 `TypeError` 且 code 为 undefined | 参数或 base 为 `Symbol`，WebIDL 转字符串阶段失败 | 调用前确保输入已是字符串类型；外部输入包 `try/catch` 兜底 |
| 合法绝对 URL 配 base 后 `URL.parse` 返回 `null` | 第二参数 `base` 本身非法（如 null 转成的 `'null'`） | 启动时用 `new URL` 预建 base 实例并校验；核对配置里 base 拼写与协议 |
| 把 `URL.parse` 返回值直接当字符串或布尔用 | 混淆了 `URL` 实例（或 `null`）与布尔返回值 | 用 `u === null` 判失败；取地址文本读 `u.href`，拼接字符串前显式取值 |
| 原始字符串前缀检查通过但解析结果不符预期 | 输入含内嵌 TAB/LF/CR、首尾空格或反斜杠 | 先 `URL.parse` 规范化，再检查实例的 `.protocol` 与 `.hostname` |
| 先 `canParse` 再 `new URL` 导致解析翻倍 | 同一字符串被完整执行了两遍 URL 解析流程 | 直接一次 `URL.parse` 判非空，或一次 `try { new URL }` 拿实例 |

## WHATWG 解析细节与同协议相对解析封装

进阶脚本深入非法 base 的短路顺序、非字符串 base 的字符串化存储值、特殊协议斜杠/反斜杠状态机矩阵、端口边界、控制字符安全绕过与「先解析再白名单」封装，并用不变量与对照表证明字符串输入下三种写法的判定集合严格等价。

```javascript
import { URL as NodeURL } from 'node:url';
import assert from 'node:assert/strict';

function throwsWith(fn, checkFn) {
  try {
    fn();
  } catch (e) {
    checkFn(e);
    return true;
  }
  throw new Error('expected function to throw');
}

function runChecks(checks) {
  const results = [];
  const failures = [];
  for (const [key, fn] of checks) {
    try {
      if (fn() === true) {
        results.push([key, true]);
      } else {
        results.push([key, false]);
        failures.push(key + ': returned non-true');
      }
    } catch (e) {
      results.push([key, false]);
      failures.push(key + ': ' + e.name + ': ' + e.message);
    }
  }
  if (results.length !== 10 || results.some(([, ok]) => ok !== true)) {
    process.stderr.write(failures.join('\n') + '\n');
    process.exit(1);
  }
  for (const [key] of results) {
    process.stdout.write(key + '=true\n');
  }
}

runChecks([
  ['invalid_base_breaks_even_absolute_input_bool', () => {
    const absUrl = 'https://example.com/';
    assert.equal(URL.canParse(absUrl, 'not a valid base'), false);
    assert.equal(URL.parse(absUrl, 'not a valid base'), null);
    throwsWith(() => new URL(absUrl, 'not a valid base'), (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
      assert.equal(e.input, absUrl);
      assert.equal(e.base, 'not a valid base');
      assert.deepEqual(Object.keys(e), ['code', 'input', 'base']);
    });
    assert.equal(URL.canParse(absUrl, null), false);
    assert.equal(URL.parse(absUrl, null), null);
    throwsWith(() => new URL(absUrl, null), (e) => {
      assert.equal(e.base, 'null');
      assert.equal(typeof e.base, 'string');
    });
    assert.equal(URL.canParse(absUrl, undefined), true);
    assert.equal(URL.parse(absUrl, undefined)?.href, absUrl);
    return true;
  }],

  ['non_string_base_coercion_values_bool', () => {
    for (const [b, expectedBase] of [[123, '123'], [{}, '[object Object]'], [false, 'false']]) {
      assert.equal(URL.canParse('/rel', b), false);
      assert.equal(URL.parse('/rel', b), null);
      throwsWith(() => new URL('/rel', b), (e) => {
        assert.equal(e.code, 'ERR_INVALID_URL');
        assert.equal(e.base, expectedBase);
        assert.equal(typeof e.base, 'string');
        assert.equal(e.input, '/rel');
      });
    }
    const goodObjBase = { toString() { return 'https://base.test/dir/page'; } };
    assert.equal(URL.canParse('/rel', goodObjBase), true);
    assert.equal(URL.parse('/rel', goodObjBase)?.href, 'https://base.test/rel');
    assert.equal(new URL('/rel', goodObjBase).href, 'https://base.test/rel');
    const symB = Symbol('b');
    for (const fn of [() => URL.canParse('https://ok.test', symB), () => URL.parse('https://ok.test', symB), () => new URL('https://ok.test', symB)]) {
      throwsWith(fn, (e) => {
        assert.ok(e instanceof TypeError);
        assert.equal(e.code, undefined);
        assert.equal('base' in e, false);
      });
    }
    return true;
  }],

  ['special_scheme_missing_slashes_and_backslash_matrix_bool', () => {
    const cases = [
      ['https:\\\\example.com\\a', undefined, 'https://example.com/a'],
      ['https:\\example.com\\a', undefined, 'https://example.com/a'],
      ['https:example.com', undefined, 'https://example.com/'],
      ['https:example.com', 'http://base.test/x', 'https://example.com/'],
      ['http:/example.com/a', undefined, 'http://example.com/a'],
      ['http:////example.com/a', undefined, 'http://example.com/a'],
      ['foo:\\\\bar\\baz', undefined, 'foo:\\\\bar\\baz'],
    ];
    for (const [inp, base, expected] of cases) {
      const cp = base === undefined ? URL.canParse(inp) : URL.canParse(inp, base);
      const p = base === undefined ? URL.parse(inp) : URL.parse(inp, base);
      const n = base === undefined ? new URL(inp) : new URL(inp, base);
      assert.equal(cp, true);
      assert.equal(p?.href, expected);
      assert.equal(n.href, expected);
    }
    const f = URL.parse('foo:\\\\bar\\baz');
    assert.equal(f?.host, '');
    assert.equal(f?.pathname, '\\\\bar\\baz');
    const h = URL.parse('https:\\\\example.com\\a');
    assert.equal(h?.host, 'example.com');
    assert.equal(h?.pathname, '/a');
    return true;
  }],

  ['port_boundaries_and_default_port_rules_bool', () => {
    assert.equal(URL.parse('ftp://example.com:21/')?.href, 'ftp://example.com/');
    assert.equal(URL.parse('ftp://example.com:21/')?.port, '');
    assert.equal(URL.canParse('http://example.com:0/'), true);
    assert.equal(URL.parse('http://example.com:0/')?.port, '0');
    assert.equal(URL.canParse('http://example.com:65535/'), true);
    assert.equal(URL.parse('http://example.com:65535/')?.port, '65535');
    assert.equal(URL.canParse('http://example.com:65536/'), false);
    assert.equal(URL.parse('http://example.com:65536/'), null);
    throwsWith(() => new URL('http://example.com:65536/'), (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
    });
    const p443 = URL.parse('https://example.com:443');
    assert.equal(p443?.href, 'https://example.com/');
    assert.equal(p443?.host, 'example.com');
    assert.equal(p443?.port, '');
    return true;
  }],

  ['embedded_tab_and_leading_space_security_filter_bypass_bool', () => {
    const tabJs = 'java\tscript:alert(1)';
    assert.equal(tabJs.startsWith('javascript:'), false);
    assert.equal(URL.canParse(tabJs), true);
    assert.equal(URL.parse(tabJs)?.protocol, 'javascript:');
    assert.equal(URL.parse(tabJs)?.href, 'javascript:alert(1)');

    const padJs = '  javascript:alert(1)  ';
    assert.equal(padJs.startsWith('javascript:'), false);
    assert.equal(URL.parse(padJs)?.protocol, 'javascript:');

    const tabHttp = 'ht\ntp://example.com';
    assert.equal(tabHttp.startsWith('http://'), false);
    assert.equal(URL.parse(tabHttp)?.href, 'http://example.com/');

    function strictAllowHttpsAfterParse(raw) {
      const u = URL.parse(raw);
      if (u === null || u.protocol !== 'https:') return null;
      return u.href;
    }
    assert.equal(strictAllowHttpsAfterParse('ht\ntps://example.com/a'), 'https://example.com/a');
    assert.equal(strictAllowHttpsAfterParse(tabJs), null);
    assert.equal(strictAllowHttpsAfterParse(padJs), null);
    return true;
  }],

  ['canparse_equivalence_with_parse_nonnull_for_strings_bool', () => {
    const inputs = [
      'https://Example.COM:443/a/../b', 'http://example.com:8080', '', 'not a url',
      '/rel/path', 'rel', '?q=1', '#frag', '//other.test/x',
      'https://b\u00fccher.de', 'b\u00fccher.example', '\\\\example.com\\path',
      'foo:bar\\baz', 'ht\ttp://exa\nmple.com', '  https://example.com/a  ',
      'http://exa mple.com', 'http://[::1', 'http://example.com:99999', 'HTTPS://EXAMPLE.COM/UP',
    ];
    const bases = [undefined, 'https://base.test/a/b', 'bad base'];
    for (const b of bases) {
      for (const s of inputs) {
        const cp = b === undefined ? URL.canParse(s) : URL.canParse(s, b);
        const p = b === undefined ? URL.parse(s) : URL.parse(s, b);
        assert.equal(typeof cp, 'boolean');
        assert.equal(cp, p !== null, JSON.stringify({ s, b }));
        if (p !== null) {
          const n = b === undefined ? new URL(s) : new URL(s, b);
          assert.equal(p.href, n.href);
        }
      }
    }
    return true;
  }],

  ['relative_reference_full_resolution_matrix_bool', () => {
    const base = new URL('https://base.test/a/b/c?x=1#old');
    const cases = [
      ['d', 'https://base.test/a/b/d'],
      ['./d', 'https://base.test/a/b/d'],
      ['../d', 'https://base.test/a/d'],
      ['/d', 'https://base.test/d'],
      ['?y=2', 'https://base.test/a/b/c?y=2'],
      ['#new', 'https://base.test/a/b/c?x=1#new'],
      ['', 'https://base.test/a/b/c?x=1'],
      ['https:other.test/p', 'https://base.test/a/b/other.test/p'],
      ['http:other.test/p', 'http://other.test/p'],
      ['https:/other.test/p', 'https://base.test/other.test/p'],
    ];
    for (const [inp, expected] of cases) {
      assert.equal(URL.canParse(inp, base), true);
      assert.equal(URL.parse(inp, base)?.href, expected);
      assert.equal(new URL(inp, base).href, expected);
    }
    assert.equal(URL.parse('https:other.test/p', 'http://base.test/a/b/c')?.href, 'https://other.test/p');
    assert.equal(URL.parse('https:other.test/p')?.href, 'https://other.test/p');
    assert.equal(base.href, 'https://base.test/a/b/c?x=1#old');
    return true;
  }],

  ['parse_mutation_independence_and_href_setter_bool', () => {
    const base = new URL('https://base.test/dir/page?x=1#old');
    const u1 = URL.parse('rel', base);
    assert.equal(u1?.href, 'https://base.test/dir/rel');
    u1.pathname = '/other';
    u1.hash = '#new';
    assert.equal(u1.href, 'https://base.test/other#new');
    assert.equal(base.href, 'https://base.test/dir/page?x=1#old');
    assert.equal(URL.parse('rel', base)?.href, 'https://base.test/dir/rel');
    u1.href = 'https://other.test/x';
    assert.equal(u1.host, 'other.test');
    throwsWith(() => { u1.href = 'not a url'; }, (e) => {
      assert.equal(e.code, 'ERR_INVALID_URL');
    });
    assert.equal(u1.href, 'https://other.test/x');
    return true;
  }],

  ['webidl_vs_url_failure_error_shapes_bool', () => {
    throwsWith(() => new URL('not a url'), (e) => {
      assert.equal(e.name, 'TypeError');
      assert.equal(e.code, 'ERR_INVALID_URL');
      assert.equal(e.input, 'not a url');
      assert.equal(Object.hasOwn(e, 'input'), true);
      assert.equal(Object.hasOwn(e, 'base'), false);
      assert.deepEqual(Object.keys(e), ['code', 'input']);
      assert.equal(e.input === undefined ? false : Object.getOwnPropertyDescriptor(e, 'input').enumerable, true);
    });
    throwsWith(() => new URL(Symbol('x')), (e) => {
      assert.ok(e instanceof TypeError);
      assert.equal(e.code, undefined);
      assert.equal(e.message, 'Cannot convert a Symbol value to a string');
      assert.equal('input' in e, false);
      assert.equal(Object.hasOwn(e, 'code'), false);
    });
    throwsWith(() => new URL('https://ok.test', Symbol('b')), (e) => {
      assert.equal(e.code, undefined);
      assert.equal('base' in e, false);
    });

    function classify(v, b) {
      try {
        if (b === undefined) new URL(v); else new URL(v, b);
        return 'ok';
      } catch (e) {
        if (e instanceof TypeError && e.code === 'ERR_INVALID_URL') return 'url-syntax-error';
        if (e instanceof TypeError) return 'conversion-type-error';
        return 'other';
      }
    }
    assert.equal(classify('https://ok.test'), 'ok');
    assert.equal(classify('not a url'), 'url-syntax-error');
    assert.equal(classify('rel', undefined), 'url-syntax-error');
    assert.equal(classify('https://ok.test', 'bad base'), 'url-syntax-error');
    assert.equal(classify(Symbol('x')), 'conversion-type-error');
    assert.equal(classify('https://ok.test', Symbol('b')), 'conversion-type-error');
    return true;
  }],

  ['single_parse_vs_try_new_vs_guard_results_agree_bool', () => {
    const viaParse = (u, b) => (b === undefined ? URL.parse(u) : URL.parse(u, b));
    const viaTryNew = (u, b) => {
      try { return b === undefined ? new URL(u) : new URL(u, b); } catch { return null; }
    };
    const viaGuard = (u, b) => (b === undefined ? (URL.canParse(u) ? new URL(u) : null) : (URL.canParse(u, b) ? new URL(u, b) : null));
    const cases = [
      ['https://Example.com:443/a/../b', undefined],
      ['not a url', undefined],
      ['/rel', undefined],
      ['/rel', 'https://base.test/dir/'],
      ['/rel', 'bad base'],
      ['https://ok.test/', 'bad base'],
      ['\\\\example.com\\p', 'http://base.test'],
      ['ht\ttp://exa\nmple.com', undefined],
      ['https://b\u00fccher.de', undefined],
      ['', 'https://base.test/a/b?x=1#f'],
      ['', undefined],
      ['javascript:alert(1)', undefined],
    ];
    for (const [u, b] of cases) {
      const r1 = viaParse(u, b);
      const r2 = viaTryNew(u, b);
      const r3 = viaGuard(u, b);
      const n1 = r1 === null ? null : r1.href;
      const n2 = r2 === null ? null : r2.href;
      const n3 = r3 === null ? null : r3.href;
      assert.equal(n1, n2);
      assert.equal(n1, n3);
      assert.equal(r1 === null, !URL.canParse(...(b === undefined ? [u] : [u, b])));
    }
    return true;
  }],
]);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
invalid_base_breaks_even_absolute_input_bool=true
non_string_base_coercion_values_bool=true
special_scheme_missing_slashes_and_backslash_matrix_bool=true
port_boundaries_and_default_port_rules_bool=true
embedded_tab_and_leading_space_security_filter_bypass_bool=true
canparse_equivalence_with_parse_nonnull_for_strings_bool=true
relative_reference_full_resolution_matrix_bool=true
parse_mutation_independence_and_href_setter_bool=true
webidl_vs_url_failure_error_shapes_bool=true
single_parse_vs_try_new_vs_guard_results_agree_bool=true
```

前两项深挖 `base` 解析顺序与错误属性存储。`invalid_base_breaks_even_absolute_input_bool=true` 实测绝对 URL `'https://example.com/'` 配非法 base `'not a valid base'` 后，`canParse` 仍返回 `false`、`URL.parse` 返回 `null`、`new URL` 抛 `ERR_INVALID_URL`——只要给了非 `undefined` 的 base 就会先解析 base，base 失败整体失败；错误对象 `e.input` 仍是输入原串、`e.base` 为 base 字符串，`Object.keys(e)` 精确为 `['code', 'input', 'base']`。传 `base` 为 `null` 时同样失败（只有 `undefined` 视为无 base），`e.base` 为字符串 `'null'`。`non_string_base_coercion_values_bool=true` 验证数字 `123`、空对象 `{}`、布尔 `false` 作非法 base 时 `e.base` 分别存字符串 `'123'`、`'[object Object]'`、`'false'`；而自定义 `toString` 返回合法 URL 的对象可直接当 base 使用；`base` 为 `Symbol` 时三者都抛无 `code` 且无 `base` 自有属性的 `TypeError`。

第三、四项核对特殊协议斜杠与端口上下界。`special_scheme_missing_slashes_and_backslash_matrix_bool=true` 显示 `https:` 后单反斜杠或双反斜杠主机写法都归一成 `'https://example.com/a'`；`'https:example.com'`（无斜杠）无 base 或与 base scheme 不同（http base）时得 `'https://example.com/'`；`http:/...` 单斜杠与 `http:////...` 多斜杠都规范到同一地址；非特殊协议 `foo:` 的反斜杠原样留在 `href` 与 `pathname` 中且 `host` 为空。`port_boundaries_and_default_port_rules_bool=true` 实测 `ftp` 默认 `21` 端口被剥离，HTTP 端口 `0` 和 `65535` 合法保留在 `.port` 里，`65536` 越界时三者分别返回 `false`、`null` 和抛 `ERR_INVALID_URL`；`https` 默认 443 端口去掉后 `.port` 为空且 `.host` 不含端口。

第五到第七项讲安全绕过与解析等价。`embedded_tab_and_leading_space_security_filter_bypass_bool=true` 演示 `java` 与 `script` 间夹 TAB 时原始 `startsWith` 为 `false`（被绕过），但 `canParse` 为 `true` 且解析后协议为 `'javascript:'`；首尾空格或 scheme 内嵌换行同理。安全封装先 `URL.parse` 再判 `protocol` 为 `'https:'` 即可准确放行与拦截。`canparse_equivalence_with_parse_nonnull_for_strings_bool=true` 对 19 个字符串乘 3 种 base 全组合断言 `canParse` 恒等于 URL.parse(...) !== null 且非空 `href` 与 `new URL` 一致。`relative_reference_full_resolution_matrix_bool=true` 验证相对矩阵各段替换规则及空串配有效 base 合法去片段。最反直觉的是 `'https:other.test/p'`：配同为 `https:` 的 base 时解析到 base 主机下（`https://base.test/a/b/other.test/p`），配 `http:` base 才是绝对地址 `https://other.test/p`；单斜杠 `'https:/other.test/p'` 配 `https:` base 得 `https://base.test/other.test/p`。这是 WHATWG 特殊 scheme 同协议缺双斜杠走相对分支的规则，目标 host 必须看解析后实例。

最后三项覆盖实例修改与三种写法等价封装。`parse_mutation_independence_and_href_setter_bool=true` 验证修改返回实例的 `pathname`、`hash` 只改自身 `href` 不影响原 `base` 实例；给 `href` 赋非法串时 setter 抛 `ERR_INVALID_URL` 而非静默忽略，抛后 `href` 保持上次合法值。`webidl_vs_url_failure_error_shapes_bool=true` 对比 URL 语法失败实例（`Object.keys(e)` 在无 base 时为 `['code', 'input']`）与 `Symbol` 失败实例（无 `code`、无 `input` 自有属性），用 `classify` 函数把 6 个输入准确分成 `'ok'`、`'url-syntax-error'` 与 `'conversion-type-error'`，避免只判 `e.code` 漏掉参数类型错误。`single_parse_vs_try_new_vs_guard_results_agree_bool=true` 在 12 组混合输入上对比 `viaParse`、`viaTryNew` 与 `viaGuard`（`canParse` 守卫再 `new URL`）：三者要么同返回 `null` 要么 `href` 一致，且与 `canParse` 布尔互补；`javascript:alert(1)` 在三者中都算语法有效，再次提醒安全场景必须叠加协议白名单。

## 注意事项与适用边界

- `URL.canParse` 与 `URL.parse` 并非永不抛错：`Symbol` 参数或 `toString` 抛错的值会让异常逃出；处理外部不可信参数时先确保已转成字符串。
- `canParse` 为 `true` 只代表语法可解析，`javascript:` 等协议也返回 `true`；做跳转或拉取白名单必须检查解析后实例的 `.protocol` 与 `.hostname`。
- 内嵌 TAB、LF、CR 和首尾空白会在解析时被静默剔除或裁掉；先对原始字符串做 `startsWith` 或正则检查再解析 URL 的过滤器可能被绕过。
- 同特殊 scheme 且缺双斜杠的写法配同 scheme `base` 时会拼到 base 主机下；判断最终目标域请读规范化后实例的 `.host`，不要凭原字符串猜。

