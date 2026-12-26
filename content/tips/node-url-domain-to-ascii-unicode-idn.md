---
title: Node.js domainToASCII 与 domainToUnicode：IDN 转码、非严格校验与钓鱼域名实测
slug: node-url-domain-to-ascii-unicode-idn
summary: 实测 Node IDN 域名转 Punycode 非严格放行、IPv4 规范化与钓鱼域名。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-07'
publishedAt: '2026-10-07'
tags:
- nodejs
- idn
- punycode
- 域名安全
- url
---

在 Node.js 里处理多语言域名（中文域名、德文 `ü`、俄文域名）、做域名规范化或排查国际域名（IDN）钓鱼风险时，`node:url` 模块自带的两个纯本地函数 **`domainToASCII` 和 `domainToUnicode`** 可以直接在 Unicode 域名与 Punycode（`xn--` 前缀的 ASCII 编码）之间双向转换，而且不发起任何 DNS 网络请求、结果完全确定。

我们在 Node.js v26.13.1（Windows）上对这两个函数做了系统性实测。很多人以为 `domainToASCII` 只是「把中文转成 `xn--`、失败就返回空字符串」的简单转码器——实测发现它的真实行为比直觉复杂得多：它内部走的是 **WHATWG URL 主机解析（含 IPv4 数字规范化与字符串强制转换）加 UTS #46 非过渡（non-transitional）IDNA 处理**，既不是严格的主机名合法性校验器，也不是遇到非字符串参数就抛 `TypeError` 的常规 Node API。把这几个反直觉点搞清楚，能避开安全校验和 URL 处理里的大坑：

1. **基础转码与大小写：精确向量实测。** `domainToASCII('example.com')` 返回 `'example.com'`，全大写或混合大小写输入（如 `'ExAmPlE.CoM'`）会被统一转成小写 `'example.com'`；德文 `'bücher.de'`（`b` 后是 U+00FC 的 `ü`）精确转为 **`'xn--bcher-kva.de'`**，反向 `domainToUnicode('xn--bcher-kva.de')` 精确还原 `'bücher.de'`。中文 `中文.cn` 实测转为 **`'xn--fiq228c.cn'`**（凭记忆手猜 Punycode 很容易猜错，例如网上常见的后缀尾串记混，务必用代码生成或查本文实测值）；反向 `domainToUnicode('xn--fiq228c.cn')` 精确还原 `'中文.cn'`。大写 ACE 前缀 `domainToUnicode('XN--BCHER-KVA.DE')` 同样能识别并返回 `'bücher.de'`，同时把非 ACE 的普通标签也转成小写（`domainToUnicode('API.Example.COM')` 得 `'api.example.com'`）。两个函数的 `.length`（形参数）均为 `1`。

2. **非过渡 UTS #46：德文 `ß` 不会映射成 `ss`，和 `fass.de` 是两个不同域名！** 这是最容易在跨系统对接或域名白名单比对时翻车的一点。Node 的 `domainToASCII` 采用 **UTS #46 non-transitional（非过渡）** 处理：德文 sharp s（`ß`，U+00DF）不会被折叠成 `'ss'`，而是编码成 Punycode——实测 **`domainToASCII('faß.de')` 得到 `'xn--fa-hia.de'`**，而 **`domainToASCII('fass.de')` 得到 `'fass.de'`**，两者**完全不相等**！同时字符兼容性映射仍然存在：开尔文符号 Kelvin sign（`K`，U+212A）经映射后变成小写字母 `k`，实测 `domainToASCII('Kb.com')` 返回 `'kb.com'`。另外 UTS #46 宽松模式下 emoji 也不拒绝：`domainToASCII('💩.com')` 实测得到 `'xn--ls8h.com'`，`domainToUnicode('xn--ls8h.com')` 还原为 `'💩.com'`——**不要假设 `domainToASCII` 只接受字母数字连字符**。

3. **安全重点：它不是严格主机名校验器，一堆「非法域名」会原样放行！** 实测 `domainToASCII` 对下列输入**不报错、也不返回空串，而是原样返回**：连续空标签 `'a..b'`、单点 `'.'`、双点 `'..'`、标签开头连字符 `'-abc.com'`、标签结尾连字符 `'abc-.com'`、下划线 `'under_score.com'`，甚至连**长度为 64 的标签**（`'a'` 重复 64 次加 `'.com'`）也原样放行！保留尾随根点 `'example.com.'` 也会保留返回 `'example.com.'`。真正返回空字符串 `''` 的失败场景包括：域名内部含普通空格 `'exa mple.com'`、前导空格 `' example.com'`、尾部空格 `'example.com '`、直接传完整带协议 URL `'http://example.com'`、带端口 `'example.com:8080'`。而 **`domainToASCII('')` 对空字符串输入也返回 `''`**——这意味着「输入本身就是空串」和「转码失败」都表现为 `''`，单靠 `=== ''` 判断时必须结合原始输入判空。反过来说，`domainToASCII('example.com/path')` 会把路径部分剥掉返回 `'example.com'`（`domainToUnicode` 同理），这源于它的 URL 主机解析行为。

4. **非字符串参数不抛 `TypeError`（Symbol 除外），还会把数字解释成 IPv4！** 与 Node 大多数严格校验参数类型的 API 不同，这两个函数对非字符串输入直接做字符串转换再走主机解析：传数字 `123` 实测返回 **`'0.0.0.123'`**（WHATWG IPv4 单数字解析规则！），传字符串 `'0'` 或数字 `0` 返回 **`'0.0.0.0'`**；传 `null`、`undefined`、`true`、`NaN` 分别返回 `'null'`、`'undefined'`、`'true'`、`'nan'`；传普通对象 `{a: 1}` 转成字符串后含空格方括号，解析失败返回 `''`；传数组 `['a.com']` 返回 `'a.com'`。**只有 `Symbol` 输入会真正抛出 `TypeError`**（隐式字符串转换不支持 Symbol）。另外 IPv4 简写与进制写法都会被规范成四段十进制：`'127.1'`、`'0x7f.0.0.1'`、`'192.168.001.1'` 实测分别返回 `'127.0.0.1'`、`'127.0.0.1'`、`'192.168.1.1'`，`domainToUnicode('127.1')` 也返回 `'127.0.0.1'`。域名里混入制表符、换行符、回车符（`\t`、`\n`、`\r`）会被直接剥除（如 `'exa\nmple.com'` 返回 `'example.com'`）。

5. **`domainToUnicode` 遇到无效 `xn--` 不返回空串，而是原样返回输入！** 与 `domainToASCII` 失败返回 `''` 不同，`domainToUnicode` 在无法解码 Punycode 时保持输入原样返回：实测 `domainToUnicode('xn--invalid-!!!.com')` 返回 `'xn--invalid-!!!.com'`，`domainToUnicode('xn--.com')` 返回 `'xn--.com'`。所以如果你要写「所有域名统一展示为 ASCII 存储」或「统一展示为 Unicode」，不能假设两个方向的对称错误语义——`domainToASCII` 失败给空串，`domainToUnicode` 解码失败保留原文。

6. **防「同形异义钓鱼域名」（IDN Homograph）的标准姿势。** 实测用西里尔字母 `а`（U+0430，看起来和拉丁字母 `a` 一模一样）替换 `'paypal.com'` 第一个 `a` 得到 `'pаypal.com'`：`domainToASCII` 将其编码为 **`'xn--pypal-4ve.com'`**（与普通 ASCII 域名 `'paypal.com'` 完全不同）。对它再调 `domainToUnicode` 得到的字符串长度虽然也是 `11`（与 `'paypal.com'` 长度相同），但严格相等 `=== 'paypal.com'` 为 **`false`**——第 2 个字符的码点是十六进制 **`430`**（西里尔 `а`），而拉丁 `a` 是 **`61`**。工程建议：在邮件、聊天、浏览器外链或安全审计界面展示域名时，遇到非纯 ASCII 域名优先展示 Punycode（或同时展示 `Unicode (Punycode)`），做域名白名单比对一律在 **`domainToASCII` 之后的 ASCII 结果**上进行精确比较，绝不在 Unicode 层用肉眼或字符串外观判断域名归属；并且先用正则自行校验严格标签规则（如 `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$` 与总长度限制）弥补 `domainToASCII` 的非严格放行面。

## 操作与核心参数

下面这段 Node.js 脚本直接运行即可复现本文所有关键结论：基础 Punycode 互转与非过渡 `ß` 行为、IPv4 数字规范化、非字符串参数强制转换与 `Symbol` 异常、非严格校验放行项、`domainToUnicode` 无效编码原样返回，以及西里尔同形字符检测。

```javascript
import { domainToASCII, domainToUnicode } from 'node:url';

console.log('--- Basic IDN to ASCII and back ---');
for (const d of ['example.com', 'ExAmPlE.CoM', 'b\u00fccher.de', '\u4e2d\u6587.cn']) {
  const a = domainToASCII(d);
  console.log(JSON.stringify(d), '-> ascii', JSON.stringify(a), '-> back unicode', JSON.stringify(domainToUnicode(a)));
}

console.log('--- Non-transitional sharp s vs ss ---');
console.log('fa\u00df.de ->', domainToASCII('fa\u00df.de'), '| fass.de ->', domainToASCII('fass.de'), '| equal?', domainToASCII('fa\u00df.de') === domainToASCII('fass.de'));

console.log('--- WHATWG host parsing: IPv4 canonicalization & input coercion ---');
for (const v of ['127.1', '0x7f.0.0.1', '192.168.001.1', '0', 123, null, undefined, true, NaN, { a: 1 }, ['a.com']]) {
  console.log('input', Object.prototype.toString.call(v), JSON.stringify(v), '->', JSON.stringify(domainToASCII(v)));
}
try {
  domainToASCII(Symbol('x'));
  console.log('Symbol input did not throw');
} catch (e) {
  console.log('Symbol input threw:', e.name);
}

console.log('--- Non-strict validation and empty-string signal ---');
for (const s of ['', 'exa mple.com', ' example.com', 'http://example.com', 'example.com:8080', 'example.com/path', 'a..b', '-abc.com', 'under_score.com', 'a'.repeat(64) + '.com', 'example.com.']) {
  console.log(JSON.stringify(s.slice(0, 22)), 'len=' + s.length, '-> ascii', JSON.stringify(domainToASCII(s)));
}
console.log('invalid punycode domainToUnicode returns unchanged:', domainToUnicode('xn--invalid-!!!.com'), '|', domainToUnicode('xn--.com'));

console.log('--- Homograph check: Cyrillic a vs Latin a ---');
const ascii = domainToASCII('p\u0430ypal.com');
const uni = domainToUnicode(ascii);
console.log('cyrillic ascii =', ascii, 'back unicode === "paypal.com"?', uni === 'paypal.com', 'same char length?', uni.length === 'paypal.com'.length, 'codepoint[1] hex =', uni.charCodeAt(1).toString(16), 'vs latin a =', 'a'.charCodeAt(0).toString(16));
```

| Node.js v26.13.1 实测返回或行为 | 输入示例 | Node.js v26.13.1 实测返回或行为 |
|---|---|---|
| `domainToASCII` 基础中文/德文 | `中文.cn` / `bücher.de` | `"xn--fiq228c.cn"` / `"xn--bcher-kva.de"`；`domainToUnicode` 分别原样还原 |
| `domainToASCII` 大小写与根点 | `ExAmPlE.CoM` / `example.com.` | `"example.com"` / `"example.com."`（ASCII 标签小写化；末尾根点保留） |
| 非过渡 `ß` 映射 | `faß.de` 对比 `fass.de` | `faß.de` 转为 `"xn--fa-hia.de"`，`fass.de` 为 `"fass.de"`，两者不同 |
| IPv4 简写、十六进制与前导零 | `127.1` / `0x7f.0.0.1` / `192.168.001.1` | 分别规范化为 `"127.0.0.1"`、`"127.0.0.1"`、`"192.168.1.1"` |
| 非字符串参数强制转换 | `123` / `0` / `null` / `undefined` / `NaN` | 分别返回 `"0.0.0.123"`、`"0.0.0.0"`、`"null"`、`"undefined"`、`"nan"`（不抛错） |
| `Symbol` 参数 | `Symbol("x")` | 两个函数都抛出 `TypeError`（唯一实测抛异常的非合法输入类型） |
| 解析失败返回空串的场景 | `exa mple.com`、`http://example.com`、`example.com:8080`、前导空格 | 均返回 `""`；注意空字符串 `""` 输入本身也返回 `""` |
| 非严格校验原样放行的场景 | `a..b`、`abc` 连字符开头、下划线、64 字符标签 | 均原样返回非空字符串（如 `a..b` 返回 `"a..b"`、`under_score.com` 原样返回），不能当严格合法性证明 |
| 路径 / 协议 / 端口混合输入 | `example.com/path` / `http://example.com` / `example.com:8080` | 带路径返回 `"example.com"`；带协议或端口返回 `""` |
| `domainToUnicode` 无效 `xn--` | `xn--invalid-!!!.com` / `xn--.com` | 原样返回输入字符串（**不返回空串、不抛错**），如 `"xn--invalid-!!!.com"` |
| 西里尔 `а` 形近域名 | `pаypal.com`（`а` 为 U+0430） | `domainToASCII` 得 `"xn--pypal-4ve.com"`；`domainToUnicode` 还原后与 `"paypal.com"` 用 `===` 比较为 false |

## 实战场景：域名白名单校验、多语言链接展示与邮件/IM 钓鱼链接识别

假设你在开发一个支持绑定自定义企业域名（含中文域名）的 SaaS 后端，或者一个需要识别用户提交链接安全性的内部机器人，下面是从本文实测结论提炼出的落地做法。

**1. 入库规范化统一走 `domainToASCII`，先剥端口和协议、再做空值与严格格式兜底。** 用户输入框里经常粘贴 `'HTTPS://例子.cn:443/xx'` 或 `'例子.cn:8080'` 这种带协议/端口/路径的字符串。直接丢给 `domainToASCII`：带协议会返回 `''`，带端口会返回 `''`，而带路径反而会只剩域名——**口径不一致**。稳妥做法是先用 `new URL(...)`（对裸域名补 `'http://'` 前缀再解析，但要先拒绝用户输入里非法的 `@`、反斜杠混淆等）提取 `.hostname`，或者明确禁止带端口/协议输入；拿到纯主机名后依次执行：
- 检查原始字符串非空且长度合理（例如总长 ≤253 字符，含尾随点先按需规范化去掉末尾单个根点或保留一致口径——注意实测 `'example.com.'` 会保留点，与 `'example.com'` 字符串不相等！若做域名相等比较要先统一去掉末尾根点：`d.replace(/\.$/, '')`）。
- 先调 `domainToASCII` 拿到 ASCII 结果，若为 `''` 直接判非法。
- 用严格正则再校验一次 ASCII 结果，把 `domainToASCII` 放行的下划线、连续点、首尾连字符和超长标签拦掉（`a..b`、`-abc.com`、`under_score.com` 都会绕过只看 `domainToASCII` 是否非空的白名单！）。注意 IPv4 规范化后的结果如 `'127.0.0.1'` 也是纯数字加点格式，内网/SSRF 场景记得单独拦截私网地址段。

**2. 跨境/跨系统数据交换注意 `ß` 与 `ss` 以及根点差异。** 如果合作方系统用的是旧的 IDNA2003 或浏览器/库的 transitional 模式，`faß.de` 会被映射成 `fass.de`；而 Node 原生 `domainToASCII` 把它编码成 `'xn--fa-hia.de'`。两边若各自转码再比对域名白名单会出现「明明是一个客户域名却匹配不上」或「误匹配到另一个域名」的事故。**跨语言/跨服务传递域名时，传输层统一传 ASCII（Punycode）字符串**，接收方不要各自做二次 Unicode 映射，比对前也不要把 `ß` 手工替换成 `ss`。存储和 DNS 查询都以 `domainToASCII` 结果为准。

**3. 展示层防钓鱼：非 ASCII 域名强制附带 Punycode 展示。** 当用户收到一个链接域名是 `'pаypal.com'`（其中 `а` 是西里尔 U+0430）时，肉眼看和 `'paypal.com'` 毫无区别。前端/机器人展示链接前做一个小判断：若原始域名含有任何码点大于 `127` 的字符，展示为 `domainToASCII(d)` 的返回值（即 `xn--...` 形式）或把 ASCII 与 Unicode 并列展示；后端白名单校验一律比对 `domainToASCII` 后的字符串与注册白名单的 `domainToASCII` 结果——因为西里尔版本的 ASCII 结果是 `'xn--pypal-4ve.com'`，和白名单 `'paypal.com'` 永不相等。同时也要警惕无效 `xn--` 域名：`domainToUnicode` 解不开时会原样返回带 `xn--` 的字符串而不是报错，前端展示时若遇到原样返回且含 `xn--` 的情况，当作不可信输入处理即可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { domainToASCII, domainToUnicode } from 'node:url';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errName = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return e.name; }
};

test('exports_present_and_arity_one_both_bool', () =>
  typeof domainToASCII === 'function' && typeof domainToUnicode === 'function' &&
  domainToASCII.length === 1 && domainToUnicode.length === 1);

test('basic_ascii_uppercase_lowercased_and_example_com_passthrough_bool', () =>
  domainToASCII('example.com') === 'example.com' &&
  domainToASCII('ExAmPlE.CoM') === 'example.com' &&
  domainToUnicode('EXAMPLE.COM') === 'example.com');

test('umlaut_bucher_punycode_exact_and_roundtrip_unicode_bool', () =>
  domainToASCII('b\u00fccher.de') === 'xn--bcher-kva.de' &&
  domainToUnicode('xn--bcher-kva.de') === 'b\u00fccher.de');

test('chinese_label_xn_fiq228c_exact_and_reverse_bool', () =>
  domainToASCII('\u4e2d\u6587.cn') === 'xn--fiq228c.cn' &&
  domainToUnicode('xn--fiq228c.cn') === '\u4e2d\u6587.cn');

test('sharp_s_nontransitional_not_mapped_to_ss_and_distinct_from_fass_bool', () =>
  domainToASCII('fa\u00df.de') === 'xn--fa-hia.de' &&
  domainToASCII('fass.de') === 'fass.de' &&
  domainToASCII('fa\u00df.de') !== domainToASCII('fass.de') &&
  domainToUnicode('xn--fa-hia.de') === 'fa\u00df.de');

test('trailing_dot_ipv4_and_ipv6_brackets_preserved_bool', () =>
  domainToASCII('example.com.') === 'example.com.' &&
  domainToASCII('127.0.0.1') === '127.0.0.1' &&
  domainToASCII('[::1]') === '[::1]');

test('failure_cases_internal_space_leading_space_port_and_scheme_return_empty_string_bool', () =>
  domainToASCII('exa mple.com') === '' &&
  domainToASCII(' example.com') === '' &&
  domainToASCII('http://example.com') === '' &&
  domainToASCII('example.com:8080') === '' &&
  domainToUnicode('example.com:8080') === '');

test('non_strict_validation_accepts_dots_hyphens_underscore_and_64_char_label_bool', () =>
  domainToASCII('a..b') === 'a..b' &&
  domainToASCII('.') === '.' &&
  domainToASCII('..') === '..' &&
  domainToASCII('-abc.com') === '-abc.com' &&
  domainToASCII('abc-.com') === 'abc-.com' &&
  domainToASCII('under_score.com') === 'under_score.com' &&
  domainToASCII('a'.repeat(64) + '.com') === 'a'.repeat(64) + '.com');

test('domain_to_unicode_invalid_punycode_returns_input_unchanged_bool', () =>
  domainToUnicode('xn--invalid-!!!.com') === 'xn--invalid-!!!.com' &&
  domainToUnicode('xn--.com') === 'xn--.com' &&
  domainToUnicode('b\u00fccher.de') === 'b\u00fccher.de');

test('cyrillic_homograph_punycode_differs_and_unicode_not_strict_equal_paypal_bool', () => {
  const a = domainToASCII('p\u0430ypal.com');
  const u = domainToUnicode(a);
  return a === 'xn--pypal-4ve.com' && u !== 'paypal.com' &&
    u.length === 'paypal.com'.length && u.charCodeAt(1) === 0x430;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_present_and_arity_one_both_bool=true
basic_ascii_uppercase_lowercased_and_example_com_passthrough_bool=true
umlaut_bucher_punycode_exact_and_roundtrip_unicode_bool=true
chinese_label_xn_fiq228c_exact_and_reverse_bool=true
sharp_s_nontransitional_not_mapped_to_ss_and_distinct_from_fass_bool=true
trailing_dot_ipv4_and_ipv6_brackets_preserved_bool=true
failure_cases_internal_space_leading_space_port_and_scheme_return_empty_string_bool=true
non_strict_validation_accepts_dots_hyphens_underscore_and_64_char_label_bool=true
domain_to_unicode_invalid_punycode_returns_input_unchanged_bool=true
cyrillic_homograph_punycode_differs_and_unicode_not_strict_equal_paypal_bool=true
```

![Node.js domainToASCII 与 domainToUnicode：IDN 转码、非严格校验与钓鱼域名实测 终端实测输出截图](/images/node-url-domain-to-ascii-unicode-idn-output.png)

基础脚本在 Node.js v26.13.1 全新子进程中直接调用 `node:url` 的两个函数，无任何网络请求，10 个检查键全部输出 `true`。
- `exports_present_and_arity_one_both_bool=true` 验证 `domainToASCII` 与 `domainToUnicode` 均为函数且 `.length` 形参个数都为 `1`。
- `basic_ascii_uppercase_lowercased_and_example_com_passthrough_bool=true` 确认纯 ASCII 域名原样通过、混合大小写 `ExAmPlE.CoM` 被统一转小写（`domainToUnicode` 对普通 ASCII 域名也转小写）。
- `umlaut_bucher_punycode_exact_and_roundtrip_unicode_bool=true` 精确核对 `bücher.de` 与 `xn--bcher-kva.de` 双向转换完全一致。
- `chinese_label_xn_fiq228c_exact_and_reverse_bool=true` 精确核对中文域名 `中文.cn` 转为 `'xn--fiq228c.cn'` 并原样还原。
- `sharp_s_nontransitional_not_mapped_to_ss_and_distinct_from_fass_bool=true` 证明 `faß.de` 采用非过渡编码为 `xn--fa-hia.de`，与 `fass.de` 不混淆。
- `trailing_dot_ipv4_and_ipv6_brackets_preserved_bool=true` 确认尾随根点、`127.0.0.1` 和 IPv6 字面量 `[::1]` 的处理结果。
- `failure_cases_internal_space_leading_space_port_and_scheme_return_empty_string_bool=true` 验证内部空格、前导空格、带协议、带端口输入均返回空字符串 `''`。
- `non_strict_validation_accepts_dots_hyphens_underscore_and_64_char_label_bool=true` 证明连续点、首尾连字符、下划线与 64 字符标签等非严格场景不被拒绝。
- `domain_to_unicode_invalid_punycode_returns_input_unchanged_bool=true` 确认无效 `xn--` 标签在 `domainToUnicode` 中原样返回输入而非空串。
- `cyrillic_homograph_punycode_differs_and_unicode_not_strict_equal_paypal_bool=true` 用西里尔 `а` 构造形近域名，证明 Punycode 不同且解码后与 `'paypal.com'` 严格不相等（差异码点 `0x430`）。

## 常见报错与排查对照

使用 `domainToASCII` 和 `domainToUnicode` 时最容易误判的输入对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只凭 `domainToASCII(x) !== ""` 判断用户域名格式完全合法 | 连续点、下划线、首尾连字符、超长标签都会被放行通过校验 | 先非空，再用严格主机名正则（标签字符集、首尾字母数字、长度 1-63）二次校验，并按需排除 IP 字面量 |
| 把完整 URL（含 `https://` 或 `:8080`）直接传给 `domainToASCII` | 带协议或端口直接返回空串 `""`，被误判为非法域名 | 先用 `new URL` 拆出 `hostname`（裸域名先补协议前缀解析），再调 `domainToASCII` 并校验非空 |
| 做域名相等比较前没有统一处理尾随根点 `example.com.` | `domainToASCII` 保留尾随点，导致与不带点白名单字符串比较失败 | 比对前统一规范化尾部根点（如 `a.endsWith(".") ? a.slice(0, -1) : a`）后比较 ASCII 结果 |
| 把 `domainToASCII("faß.de")` 结果与旧系统 `ss` 替换结果混比 | 非过渡模式得 `xn--fa-hia.de`，旧过渡映射得 `fass.de`，跨系统不一致 | 跨语言/跨系统一律传递 `domainToASCII` 生成的 ASCII（Punycode）结果并约定 UTS #46 非过渡口径 |
| 在前端/通知里直接把 Unicode 域名展示给用户判断真假 | 西里尔/希腊字母形近字符与拉丁字母视觉无法区分 | 非纯 ASCII 域名附带展示 `xn--` Punycode；安全比对只在 ASCII 层做 |
| 把非字符串变量（数字、null）传给 `domainToASCII` 期待抛错拦截 | 它不抛 `TypeError` 而是强转字符串甚至把 `123` 变成合法 IPv4 `0.0.0.123` | 调用前显式 `typeof d === "string"` 检查，拒绝非字符串入参 |

## 进阶验证：非字符串强制转换与 IPv4 规范化、控制字符剥除、兼容字符映射、空串歧义与往返幂等

进阶脚本针对非字符串输入类型强制转换、特殊 IPv4 进制/简写、控制字符剥除、Unicode 兼容字符映射、空串歧义及纯函数幂等性做 10 项补充实测。

```javascript
import { domainToASCII, domainToUnicode } from 'node:url';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errName = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return e.name; }
};

test('non_string_inputs_coerced_without_throwing_except_symbol_bool', () =>
  domainToASCII(123) === '0.0.0.123' &&
  domainToUnicode(123) === '0.0.0.123' &&
  domainToASCII(null) === 'null' &&
  domainToASCII(undefined) === 'undefined' &&
  domainToASCII(true) === 'true' &&
  domainToASCII(NaN) === 'nan' &&
  domainToASCII({ a: 1 }) === '' &&
  domainToASCII(['a.com']) === 'a.com' &&
  errName(() => domainToASCII(Symbol('x'))) === 'TypeError' &&
  errName(() => domainToUnicode(Symbol('x'))) === 'TypeError');

test('ipv4_shorthand_hex_and_octal_notation_canonicalized_bool', () =>
  domainToASCII('127.1') === '127.0.0.1' &&
  domainToASCII('0x7f.0.0.1') === '127.0.0.1' &&
  domainToASCII('192.168.001.1') === '192.168.1.1' &&
  domainToUnicode('127.1') === '127.0.0.1');

test('zero_string_and_number_coerce_to_ipv4_zero_address_bool', () =>
  domainToASCII('0') === '0.0.0.0' &&
  domainToUnicode('0') === '0.0.0.0' &&
  domainToASCII(0) === '0.0.0.0');

test('tab_lf_cr_inside_domain_stripped_and_emoji_punycode_supported_bool', () =>
  domainToASCII('exa\tmple.com') === 'example.com' &&
  domainToASCII('exa\nmple.com') === 'example.com' &&
  domainToASCII('exa\rmple.com') === 'example.com' &&
  domainToASCII('\u{1f4a9}.com') === 'xn--ls8h.com' &&
  domainToUnicode('xn--ls8h.com') === '\u{1f4a9}.com');

test('kelvin_sign_and_uppercase_ace_prefix_mapped_bool', () =>
  domainToASCII('\u212ab.com') === 'kb.com' &&
  domainToUnicode('XN--BCHER-KVA.DE') === 'b\u00fccher.de' &&
  domainToASCII('XN--BCHER-KVA.DE') === 'xn--bcher-kva.de');

test('empty_string_input_returns_empty_string_same_as_failure_signal_bool', () =>
  domainToASCII('') === '' && domainToUnicode('') === '');

test('url_path_stripped_to_hostname_while_scheme_and_port_fail_bool', () =>
  domainToASCII('example.com/path') === 'example.com' &&
  domainToUnicode('example.com/path') === 'example.com' &&
  domainToASCII('http://example.com') === '' &&
  domainToASCII('example.com:8080') === '');

test('repeated_roundtrip_idempotent_and_pure_deterministic_bool', () =>
  domainToASCII(domainToASCII('\u4e2d\u6587.cn')) === 'xn--fiq228c.cn' &&
  domainToUnicode(domainToUnicode('xn--bcher-kva.de')) === 'b\u00fccher.de' &&
  domainToASCII('ExAmPlE.CoM') === domainToASCII('example.com'));

test('ascii_labels_without_ace_prefix_lowercased_by_both_functions_bool', () =>
  domainToASCII('API.Example.COM') === 'api.example.com' &&
  domainToUnicode('API.Example.COM') === 'api.example.com' &&
  domainToUnicode('xn--bcher-kva.de') === 'b\u00fccher.de');

test('return_type_always_string_for_various_non_symbol_inputs_bool', () =>
  [123, null, undefined, true, NaN, 'example.com', '', { a: 1 }, ['x.y']].every(v =>
    typeof domainToASCII(v) === 'string' && typeof domainToUnicode(v) === 'string'));

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
non_string_inputs_coerced_without_throwing_except_symbol_bool=true
ipv4_shorthand_hex_and_octal_notation_canonicalized_bool=true
zero_string_and_number_coerce_to_ipv4_zero_address_bool=true
tab_lf_cr_inside_domain_stripped_and_emoji_punycode_supported_bool=true
kelvin_sign_and_uppercase_ace_prefix_mapped_bool=true
empty_string_input_returns_empty_string_same_as_failure_signal_bool=true
url_path_stripped_to_hostname_while_scheme_and_port_fail_bool=true
repeated_roundtrip_idempotent_and_pure_deterministic_bool=true
ascii_labels_without_ace_prefix_lowercased_by_both_functions_bool=true
return_type_always_string_for_various_non_symbol_inputs_bool=true
```

第一组（前三条）聚焦类型转换与 IPv4 解析机制：
- `non_string_inputs_coerced_without_throwing_except_symbol_bool=true` 一次性验证数字 `123` 变 `'0.0.0.123'`、`null`/`undefined`/`true`/`NaN` 分别变对应小写文本、对象 `{a:1}` 变空串、数组 `['a.com']` 变 `'a.com'`，且 `Symbol` 输入在两个函数中都抛 `TypeError`。
- `ipv4_shorthand_hex_and_octal_notation_canonicalized_bool=true` 验证 `'127.1'`、`'0x7f.0.0.1'`、`'192.168.001.1'` 经 WHATWG 主机解析分别规范成 `'127.0.0.1'`、`'127.0.0.1'`、`'192.168.1.1'`（`domainToUnicode` 同样如此）。
- `zero_string_and_number_coerce_to_ipv4_zero_address_bool=true` 确认字符串 `'0'`、数字 `0` 都解析为 IPv4 地址 `'0.0.0.0'`。

第二组（中间四条）覆盖字符清洗与编码映射边界：
- `tab_lf_cr_inside_domain_stripped_and_emoji_punycode_supported_bool=true` 证明域名内部 `\t`、`\n`、`\r` 被直接剥除，且 emoji `💩.com` 可被编码为 `xn--ls8h.com` 并逆向还原。
- `kelvin_sign_and_uppercase_ace_prefix_mapped_bool=true` 核对开尔文符号 `K` 映射为小写 `k`、大写 `XN--` 前缀识别并小写化。
- `empty_string_input_returns_empty_string_same_as_failure_signal_bool=true` 指出关键歧义：空字符串输入本身返回 `''`，与解析失败返回值无法区分。
- `url_path_stripped_to_hostname_while_scheme_and_port_fail_bool=true` 对比同输入下路径部分被剥离而协议头、端口号导致返回空串的差异。

最后三条验证幂等性、普通 ASCII 标签大小写与返回值类型稳定性：`repeated_roundtrip_idempotent_and_pure_deterministic_bool=true` 确认对已转码 ASCII 再转一次不变、多次转换结果稳定；`ascii_labels_without_ace_prefix_lowercased_by_both_functions_bool=true` 核对普通无 `xn--` 标签在两个函数里都会被小写化；`return_type_always_string_for_various_non_symbol_inputs_bool=true` 确认非 `Symbol` 的各类输入返回值一律是字符串类型。

## 注意事项与适用边界

- `domainToASCII` 和 `domainToUnicode` 是纯字符串/域名编码转换函数，不校验域名是否真实存在、是否有 DNS 解析记录——返回非空字符串只代表编码或主机语法层面可表示，不代表域名已注册或可访问。
- 做 SSRF 防护或内网地址拦截时，不能只靠 `domainToASCII`：它会执行 IPv4 规范化（如把 `127.1`、`0x7f.0.0.1` 变成 `127.0.0.1`），但不会替你判断 IP 是否属于内网或回环段，仍需结合 `net.isIP` 或 DNS 解析后的 IP 段检查。
- domainToASCII 会剥除字符串内部的制表符、换行符和回车符等空白控制字符——从日志、邮件或 CSV 提取域名时如果混入换行被悄悄抹掉拼成另一个域名，业务上应先检查原始字符串是否包含空白控制字符再决定是否清洗。
- 纯本地 CPU 计算虽无网络延迟，但绝不要将 `domainToASCII` 输出直接拼进未经参数化或转义的 SQL、HTML 或 Shell 命令——编码合法不等于上下文安全，数据库查询仍用参数绑定，HTML 展示仍需按上下文转义。

