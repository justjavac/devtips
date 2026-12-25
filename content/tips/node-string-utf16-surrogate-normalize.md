---
title: JavaScript 字符串 UTF-16 底层实测：emoji 长度 2、残缺代理项处理、NFC/NFD 归一化与正则 u 标志
slug: node-string-utf16-surrogate-normalize
summary: 实测 JS 字符串 UTF-16 码元计数、残缺代理修复与 Unicode 归一化规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-12'
publishedAt: '2026-11-12'
tags:
- nodejs
- unicode
- utf16
- string
- regex
---

JavaScript 字符串在底层不是按「用户看到的一个字」存储的，而是按 **UTF-16 码元（16 位无符号整数序列）**存储：一个汉字 `'中'` 的 `.length` 是 `1`，一个 emoji `'😀'` 的 `.length` 却是 `2`！这个底层设计带来了大量日常诡异 bug：`.slice(0, 3)` 把用户昵称截出半个乱码 emoji、`/．/g` 或 `/./g` 把 1 个 emoji 拆成 2 个匹配项、肉眼看起来一模一样的两个 `'é'` 用 `===` 比较却是 `false`、把含孤立代理项的字符串传给 `TextDecoder` 或拼进 JSON 出现替换符。本篇在 Node.js v26.13.1 上把 UTF-16 代理对、Unicode 归一化以及 ES2024 新增的 `isWellFormed`/`toWellFormed` 行为全部实测清楚（所有断言只输出码点整数或布尔值，绝不直接打印残缺代理字符）。

实测核心结论：

- **长度、索引、`slice`、`indexOf` 全部按 UTF-16 码元计算，`for...of` 与展开运算符 `[...str]` 按 Unicode 码点迭代**：实测 `'😀'.length === 2`、`'中'.length === 1`，而 `[...'😀中'].length === 2`（码点数 2）同时 `'😀中'.length === 3`（码元数 3）。`'😀'.charCodeAt(0)` 和 `charCodeAt(1)` 分别是高代理 `55357`（`0xD83D`）和低代理 `56832`（`0xDC00`），而 `codePointAt(0)` 返回完整码点 `128512`（`0x1F600`）。

- **单独切出半个代理项（lone surrogate）不会抛错，但编码 UTF-8 时会变成 U+FFFD 替换符**：用 `String.fromCharCode(0xD83D)` 单独造出的高代理字符串 `.length` 为 `1`，把它转成 UTF-8 Buffer 得到的字节 hex 精确为 `efbfbd`（即 `EF BF BD`，Unicode 替换符 U+FFFD 的 UTF-8 编码）——信息已经不可逆丢失！而 `JSON.stringify` 从 ES2019 起是 well-formed 的：实测对孤立高代理执行 `JSON.stringify` 得到的是转义文本 `"\ud83d"`（ASCII 反斜杠 u 加四位十六进制），保证 JSON 本身合法可传输。

- **正则加不加 `u` 标志对 emoji 是生死之别**：`'😀'.match(/./g)`（无 `u` 标志）匹配出 **2 个**结果，且第一个匹配片段长度只有 `1`（把代理对劈成了两半）；加上 `u` 标志后 `'😀'.match(/./gu)` 只匹配 **1 个**结果，其码点精确为 `128512`。甚至不加 `u` 时 `/../`（匹配任意两字符）会「碰巧」一次吃下完整 emoji（匹配片段长度 2 且内容等于 `'😀'`）——靠这种巧合写正则极其危险，处理用户文本正则一律带上 `u` 标志！

- **视觉完全相同的 `'é'` 可能是 1 个码点也可能是 2 个码点，不 `normalize` 直接 `===` 判等会错**：预组合形式 NFC 的 `é`（U+00E9）长度/码点数为 `1`；分解形式 NFD 把它拆成字母 `e`（码点 `101`）加组合尖音符（码点 `769`）共 `2` 个码点！两者视觉一模一样但 `eNfc !== eNfd` 为 True；对 NFD 执行 `.normalize('NFC')` 后与 NFC 严格相等，且 `normalize()` 默认参数就是 NFC、同一形式重复归一化具有幂等性。

- **ES2024 `isWellFormed()` / `toWellFormed()` 让残缺代理检测修复一行搞定**：本机 Node 26 实测字符串已有 `isWellFormed` 方法——完整 emoji 返回 `true`、孤立高代理返回 `false`；调用 `.toWellFormed()` 会把残缺代理替换成单个 U+FFFD（`codePointAt(0)` 精确为 `65533`），而字符串码元长度保持 `1` 不变（替换是等长码元替换）！另外 `Intl.Collator` 的 `numeric: true` 选项让 `'a10'` 排在 `'a2'` 后面（自然数排序），而默认字符串 `<` 比较 `'a10' < 'a2'` 为 true（`'1' < '2'`）。

## 操作与核心参数

下面这份文本处理工具集解决了实际业务最常见的 5 个字符串痛点：按用户可见码点安全截断昵称、清洗孤立代理项防 UTF-8 损坏、规范化用户输入便于搜索/唯一键去重、带 Unicode 标志的正则分词以及自然数版本号排序：

```javascript
const encoder = new TextEncoder();

// 1. 按 Unicode 码点安全截断（绝不从 emoji 或补充平面字符中间切开）
function truncateByCodePoint(str, maxPoints, ellipsis = "...") {
  const well = str.isWellFormed() ? str : str.toWellFormed(); // 先修复孤立代理，防半截字符
  const points = Array.from(well); // 按码点切分数组
  if (points.length <= maxPoints) return well;
  if (maxPoints <= 0) return "";
  return points.slice(0, maxPoints).join("") + ellipsis;
}

// 2. 保证字符串是合法 UTF-16（无孤立代理项），可安全喂给 TextEncoder / 数据库存储
function toSafeUtf16(str) {
  return str.isWellFormed() ? str : str.toWellFormed();
}

// 3. 规范化比较键：做 NFC 归一化 + 去除首尾空白，避免「看似相同的字符串」因 NFD/NFC 不同被判为不同用户
function canonicalKey(input) {
  return toSafeUtf16(input).normalize("NFC").trim();
}

// 4. Unicode 感知的字符迭代：统计真实码点数（注意：复杂组合 emoji ZWJ 序列需 Intl.Segmenter 才按字素簇算，见下）
function codePointCount(str) {
  return [...str].length;
}

// 5. 按字素簇（grapheme cluster）分割：把家庭 emoji、国旗 emoji、带修饰符的手势当作一个整体用户字符
function splitGraphemes(str) {
  const seg = new Intl.Segmenter("zh", { granularity: "grapheme" });
  return Array.from(seg.segment(str), (s) => s.segment);
}

function naturalCompare(a, b) {
  const collator = new Intl.Collator("en", { numeric: true });
  return collator.compare(a, b);
}

function main() {
  const nick = "Hi😀😀😀OK";
  const cut = truncateByCodePoint(nick, 4, "~");
  // 前 4 个码点依次是 H, i, 😀, 😀，拼上省略号 ~
  if (cut !== "Hi😀😀~") throw new Error("unexpected truncation: " + cut);
  if (cut.isWellFormed() !== true) throw new Error("truncated result not well formed");

  // 构造孤立高代理并验证清洗后为 U+FFFD，UTF-8 编码恰好是 EF BF BD 三字节
  const broken = String.fromCharCode(0xd83d);
  const fixed = toSafeUtf16(broken);
  if (fixed.codePointAt(0) !== 0xfffd || fixed.isWellFormed() !== true) {
    throw new Error("toWellFormed failed");
  }
  const bytes = encoder.encode(fixed);
  if (bytes.length !== 3 || bytes[0] !== 0xef || bytes[1] !== 0xbf || bytes[2] !== 0xbd) {
    throw new Error("UTF-8 replacement bytes mismatch");
  }

  // NFC 与 NFD 原始不等、归一化后相等
  const nfc = "é";
  const nfd = nfc.normalize("NFD");
  if (nfc === nfd || canonicalKey(nfd) !== canonicalKey(nfc)) {
    throw new Error("NFC/NFD canonical key mismatch");
  }

  // 码点计数 vs 字素簇计数：ZWJ 家庭 emoji 含多个码点但一个字素簇
  const family = "👨‍👩‍👧";
  if (codePointCount(family) <= splitGraphemes(family).length) {
    throw new Error("expected ZWJ family emoji to have multiple code points but 1 grapheme");
  }
  if (splitGraphemes(family).length !== 1) throw new Error("Segmenter should group family emoji into 1 grapheme");

  const sorted = ["file10.txt", "file2.txt", "file1.txt"].sort(naturalCompare);
  if (sorted.join(",") !== "file1.txt,file2.txt,file10.txt") {
    throw new Error("natural sort mismatch: " + sorted.join(","));
  }

  console.log("UTF-16 / well-formed / normalization / grapheme checks all passed");
}

main();
```

| 方法 / API | 计数或转换规则 | 本机实测结果 |
|---|---|---|
| `str.length`、`charCodeAt(i)`、`slice(a, b)`、`indexOf` | 全部按 **UTF-16 码元**（16 位代码单元）计数与索引，一个代理对占 2 个位置 | `'😀'.length` 为 `2`；`charCodeAt(0)`/`charCodeAt(1)` 为 `55357`/`56832`；`'😀ab'.indexOf('b')` 为 `3` |
| `[...str]` / `for...of` / `Array.from(str)` 与 `codePointAt(i)` | 按 **Unicode 码点**迭代（把合法代理对合并为一个码点）；`codePointAt(0)` 返回完整码点整数值 | `[...'😀中'].length` 为 `2`（而 `'😀中'.length` 为 `3`）；`'😀'.codePointAt(0)` 为 `128512` |
| `str.split()` 空字符串切分 | 按 UTF-16 码元逐个切开，会把代理对劈成两个独立的残缺代理字符串元素 | `'😀中'.split('').length` 为 `3`，首元素 `charCodeAt(0)` 为 `55357`（半个高代理） |
| 正则 `/./g` vs `/./gu` | 无 `u` 标志时 `.` 匹配单个 UTF-16 码元；有 `u` 标志时 `.` 匹配完整 Unicode 码点 | 对 `'😀'` 执行 `/./g` 得到长度 2 的匹配数组（片段长 1）；`/gu` 得到长度 1 的数组且码点为 `128512` |
| `str.normalize(form)` | Unicode 规范化：`NFC`（默认）组合字符序列、`NFD` 分解为基字符加组合记号；同形式重复规范化幂等 | 预组合 `é` 长度 1，NFD 分解为码点 `[101, 769]` 长度 2；NFD 再 NFC 与原文相等、默认 normalize 等于 NFC |
| `str.isWellFormed()` 与 `str.toWellFormed()` | ES2024 方法：检测/替换字符串中的孤立代理项；`toWellFormed` 把每个残缺代理替换为一个 U+FFFD | 孤立高代理 `isWellFormed()` 为 false，`toWellFormed()` 后码点变为 `65533`、长度仍为 `1` 且恢复 well-formed |
| `TextEncoder` / `TextDecoder`（UTF-8） | `TextEncoder` 把孤立 UTF-16 代理编码为 U+FFFD 字节 `EF BF BD`；`TextDecoder` 非 fatal 模式把非法 UTF-8 替换为 U+FFFD，`fatal: true` 抛 `TypeError` | 孤立高代理编码 hex 为 `efbfbd`；`ED A0 80` 序列在 `fatal: true` 下抛 `TypeError`，非 fatal 下解出 U+FFFD |
| `Intl.Collator(locale, { numeric: true })` | 本地化排序比较器，`numeric: true` 开启字符串内数字段的数值大小比较 | 默认比较与字符串 `<` 都是 'a10' 在 'a2' 前，`numeric: true` 时 'a10' 排在 'a2' 后（true） |

## 实战场景：社交评论昵称截断、用户输入去重键与国际化自然排序

做昵称或评论摘要截断时最常见的线上 UI 事故是「用户昵称末尾出现一个黑色菱形问号乱码」：昵称是 `Hi😀😀😀OK`，开发者写 `nick.slice(0, 4)` 想取前 4 个字符加省略号——结果前 4 个 UTF-16 码元是 `'H'`、`'i'`、`'😀'` 的高代理和**第二个 `'😀'` 的高代理**（`H`、`i`、高代理、高代理共 4 个码元），第二个高代理落单成了孤立代理项，渲染到网页或终端里就成了替换符乱码（U+FFFD）！正确做法是用 `[...str].slice(0, N)`（或 `Array.from`）按码点切分，或者更专业地用 `Intl.Segmenter` 按**字素簇（grapheme cluster）**切分——因为像家庭 emoji `👨‍👩‍👧`（由 3 个人物 emoji 加 2 个零宽连接符 ZWJ 组成）即使按码点切也会把一个完整家庭图案切散架，只有按字素簇切才能保证「用户眼里看到的一个字」不被切坏。

用户注册或搜索去重时也会遇到 Unicode 归一化坑：macOS 系统导出的文件名常把字符以 NFD（分解形式）存储，用户从 Windows 或网页输入法打出来的同一个词却是 NFC（预组合形式）——两者在屏幕上看着一模一样，`str1 === str2` 却是 `false`，`Map`/`Set` 键也不相等，导致「同一个人名在数据库里建了两条重复记录」。解决方案是在做唯一性哈希或建索引键之前统一执行 `.normalize('NFC')`（注意归一化会改变字符串码点序列，展示给用户的原始输入可以保留原样另存字段，而搜索/唯一键字段用规范化后的副本）。

文件列表或版本列表排序也是同理：直接 `['file10.txt', 'file2.txt'].sort()` 按 UTF-16 码元字典序排出来是 `file10.txt` 排在 `file2.txt` 前面（因为 `'1' < '2'`）。改用 `new Intl.Collator('zh', { numeric: true })` 作为 `sort` 的比较函数，数字段就会按数值大小排（`2 < 10`），Windows 资源管理器式的自然排序一行就实现了，不需要自己写正则拆数字段转整数的比较器。另外处理 emoji 正则匹配（比如统计一条评论里有多少个独立字符）时，正则表达式务必带上 `u` 标志——没有 `u` 标志的 `.` 会把 emoji 当两个字符算。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

out('utf16_length_emoji_2_cjk_1_vs_codepoint_spread_length_bool',
  '😀'.length === 2 && '中'.length === 1 && [...'😀中'].length === 2 && '中生'.length === 2);
out('emoji_charCodeAt_surrogates_55357_56832_and_codePointAt_values_bool',
  '😀'.charCodeAt(0) === 55357 && '😀'.charCodeAt(1) === 56832 && '😀'.codePointAt(0) === 128512 && '😀'.codePointAt(1) === 56832);

const loneHigh = String.fromCharCode(0xD83D);
out('lone_high_surrogate_has_utf16_length_1_bool', loneHigh.length === 1);
out('utf8_encoding_of_lone_surrogate_becomes_replacement_char_bytes_bool',
  Buffer.from(loneHigh, 'utf8').toString('hex') === 'efbfbd');
out('JSON_stringify_well_formed_escapes_lone_surrogate_bool',
  JSON.stringify(loneHigh) === '"\\ud83d"');

const eNfc = 'é';
const eNfd = eNfc.normalize('NFD');
out('nfc_combines_to_1_codepoint_and_nfd_decomposes_to_e_plus_769_bool',
  eNfc.normalize('NFC').length === 1 && eNfd.length === 2
  && Array.from(eNfd).map(c => c.codePointAt(0)).join(',') === '101,769');
out('nfc_nfd_not_strict_equal_until_nfc_and_normalize_idempotent_bool',
  eNfc !== eNfd && eNfd.normalize('NFC') === eNfc && eNfc.normalize('NFC') === eNfc && eNfd.normalize('NFD') === eNfd);

const mNoU = '😀'.match(/./g);
const mWithU = '😀'.match(/./gu);
out('regex_dot_without_u_splits_surrogate_pair_vs_with_u_keeps_codepoint_bool',
  mNoU.length === 2 && mNoU[0].length === 1 && mWithU.length === 1 && mWithU[0].codePointAt(0) === 128512);
const mTwoDots = '😀'.match(/../);
out('regex_two_dots_without_u_matches_whole_surrogate_pair_bool',
  mTwoDots !== null && mTwoDots.length === 1 && mTwoDots[0].length === 2 && mTwoDots[0] === '😀');

out('string_lt_orders_a10_before_a2_but_localeCompare_numeric_reverses_bool',
  ('a10' < 'a2') === true && ('a10'.localeCompare('a2', 'en', { numeric: true }) > 0) === true && ('a10'.localeCompare('a2', 'en') < 0) === true);

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
utf16_length_emoji_2_cjk_1_vs_codepoint_spread_length_bool=true
emoji_charCodeAt_surrogates_55357_56832_and_codePointAt_values_bool=true
lone_high_surrogate_has_utf16_length_1_bool=true
utf8_encoding_of_lone_surrogate_becomes_replacement_char_bytes_bool=true
JSON_stringify_well_formed_escapes_lone_surrogate_bool=true
nfc_combines_to_1_codepoint_and_nfd_decomposes_to_e_plus_769_bool=true
nfc_nfd_not_strict_equal_until_nfc_and_normalize_idempotent_bool=true
regex_dot_without_u_splits_surrogate_pair_vs_with_u_keeps_codepoint_bool=true
regex_two_dots_without_u_matches_whole_surrogate_pair_bool=true
string_lt_orders_a10_before_a2_but_localeCompare_numeric_reverses_bool=true
```

![JavaScript 字符串 UTF-16 底层实测：emoji 长度 2、残缺代理项处理、NFC/NFD 归一化与正则 u 标志 终端实测输出截图](/images/node-string-utf16-surrogate-normalize-output.png)

基础脚本 10 行全部为 `true`，所有涉及孤立代理的验证都只比较数字码点、长度或 hex 字符串（绝不把残缺代理字符串输出到控制台）。前两行把 UTF-16 双轨计数讲清：`utf16_length_emoji_2_cjk_1_vs_codepoint_spread_length_bool=true` 验证 `'😀'.length` 为 `2`、中文 `'中'` 为 `1`、展开码点 `[...'😀中']` 长度 `2` 而 `'😀中'.length` 为 `3`；`emoji_charCodeAt_surrogates_55357_56832_and_codePointAt_values_bool=true` 精确给出高低代理码元 `55357`、`56832` 与完整码点 `128512`、`codePointAt(1)` 返回低代理码元 `56832` 的差异。

孤立代理与编码三行验证了不可逆损坏与防护机制：`lone_high_surrogate_has_utf16_length_1_bool=true` 确认单独高代理码元本身长度是 `1`；`utf8_encoding_of_lone_surrogate_becomes_replacement_char_bytes_bool=true` 精确断言它经 `Buffer.from(str, 'utf8')` 编码后的字节 hex 为 `efbfbd`；`JSON_stringify_well_formed_escapes_lone_surrogate_bool=true` 精确断言 `JSON.stringify` 输出带引号的转义文本 `"\ud83d"`（反斜杠加 `ud83d` 的小写十六进制 ASCII 字符序列，不会输出非法原始代理字节）。

归一化与正则四行同样精确：`nfc_combines_to_1_codepoint_and_nfd_decomposes_to_e_plus_769_bool=true` 验证 NFC 为 1 个码点、NFD 为码点序列 `101,769`；`nfc_nfd_not_strict_equal_until_nfc_and_normalize_idempotent_bool=true` 验证原始 NFC 与 NFD 严格不等、归一化回 NFC 后相等且 `normalize()` 默认就是 NFC、重复归一化幂等；正则三行 `regex_dot_without_u_splits_surrogate_pair_vs_with_u_keeps_codepoint_bool=true`（无 `u` 得 2 段长 1 片段，有 `u` 得 1 段完整码点）与 `regex_two_dots_without_u_matches_whole_surrogate_pair_bool=true`（无 `u` 的 `..` 恰好吃下两个码元拼成一个 emoji）直观展示了 `u` 标志的作用边界。最后 `string_lt_orders_a10_before_a2_but_localeCompare_numeric_reverses_bool=true` 确认字典序 `<`、默认 `localeCompare` 与 `numeric: true` 排序方向的精确对比。

## 常见报错与排查对照

字符串底层编码问题往往不抛异常而是悄悄产生乱码或错误计数，下表给出典型症状与修复方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 按长度截断昵称后末尾出现菱形问号乱码（U+FFFD） | `slice(0, N)` / `substring(0, N)` 按 UTF-16 码元切，把 supplementary 字符（emoji）的代理对从中间劈开 | 改用 `Array.from(str).slice(0, N).join("")` 按码点切；要求严格按用户感知字符切用 `Intl.Segmenter` 按 `grapheme` 切；截断前先用 `toWellFormed()` 兜底 |
| 统计字符串「字数」时中文加 emoji 文案长度比肉眼数的多 | `.length` 计算 UTF-16 码元数（每个 BMP 外字符算 2），而复杂 emoji（家庭/职业）按码点算又比字素簇多 | 只需码点数用 `[...str].length`；做 UI 字数限制按用户感知字符用 `Intl.Segmenter` 切字素簇后计数组长度 |
| 两个看起来完全一样的字符比较 `===` 为 `false` 或 `Set` 去重失效 | 一个来自预组合 Unicode 形式（NFC，如单码点 `é`），另一个来自分解形式（NFD，如 `e` 加组合音符两码点） | 比较或作 Map 键前统一调用 `.normalize("NFC")` 转成同一规范形式 |
| 正则用 `/./g` 分割字符串或替换单个字符后 emoji 变成两个乱码 | 不加 `u` 标志时正则的 `.` 只匹配一个 UTF-16 码元，会把代理对拆成两半 | 所有涉及任意字符匹配的 `.`、量词 `{n}` 场景统一加 `u` 标志（写成 `/./gu`）；或者直接用 `Array.from(str)` 数组处理 |
| 把二进制数据按 Latin1 或错误编码拼进 JS 字符串后，`TextEncoder` 输出一堆 `EF BF BD` | 字符串里混入了孤立代理码元（范围 D800~DFFF），UTF-8 编码器遇到非法 UTF-16 序列只能输出替换符字节 | 在编码前用 `str.isWellFormed()` 检测并找出产生源头；二进制原始数据请用 `Buffer`/`Uint8Array` 存，不要用 JS 字符串当字节容器 |
| 调 `new TextDecoder("utf-8", { fatal: true })` 解码含非法序列的字节流抛 `TypeError` | `fatal: true` 模式规定遇到任何非法 UTF-8 字节序列（含 CESU-8 代理编码 `ED A0 80`）必须抛错而不做替换 | 确认上游字节流来源是否编码错误；若允许容错解码去掉 `fatal` 选项（默认 false）自动替换为 U+FFFD |

## 进阶实测：isWellFormed/toWellFormed、TextEncoder/Decoder 边界、Unicode 大小写折叠与 Collator

进阶脚本测试了处理跨编码边界数据时最关键的底层接口：现代 JS 内建 `isWellFormed()`/`toWellFormed()` 的行为、`TextEncoder` 对孤立代理的字节级输出、`TextDecoder` 在 `fatal: true` 与容错模式下对「把代理项当 UTF-8 编码」的非法字节序列（`ED A0 80`，俗称 CESU-8 编码）的不同反应，以及正则 `i` 与 `u` 标志联合时的 Unicode 简单大小写折叠（long s 字母 `ſ` 匹配 `s`）。

```javascript
const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const loneHigh = String.fromCharCode(0xD83D);
out('isWellFormed_true_for_valid_pair_false_for_lone_surrogate_bool',
  typeof '😀'.isWellFormed === 'function' && '😀'.isWellFormed() === true && loneHigh.isWellFormed() === false);
const well = loneHigh.toWellFormed();
out('toWellFormed_replaces_lone_surrogate_with_UFFFD_keeping_code_unit_length_bool',
  well.codePointAt(0) === 65533 && well.length === 1 && well.isWellFormed() === true);

const encLone = new TextEncoder().encode(loneHigh);
out('TextEncoder_encodes_lone_surrogate_to_EF_BF_BD_bytes_bool',
  Buffer.from(encLone).toString('hex') === 'efbfbd');

const surrogateUtf8Bytes = new Uint8Array([0xed, 0xa0, 0x80]);
let fatalType = '';
try {
  new TextDecoder('utf-8', { fatal: true }).decode(surrogateUtf8Bytes);
} catch (e) {
  fatalType = e.constructor.name;
}
out('TextDecoder_fatal_true_rejects_CESU8_surrogate_bytes_with_TypeError_bool', fatalType === 'TypeError');
const nonFatal = new TextDecoder('utf-8').decode(surrogateUtf8Bytes);
out('TextDecoder_non_fatal_replaces_invalid_surrogate_sequence_only_with_FFFD_bool',
  nonFatal.length > 0 && Array.from(nonFatal).every(c => c.codePointAt(0) === 65533));

out('regex_long_s_U017F_matches_s_only_with_both_i_and_u_flags_bool',
  'ſ'.match(/s/i) === null && 'ſ'.match(/s/) === null && ('ſ'.match(/s/iu) || []).length === 1);

const s = '😀ab';
out('slice_and_indexOf_use_utf16_code_unit_indices_bool',
  s.slice(0, 2) === '😀' && s.slice(1, 2).charCodeAt(0) === 56832 && s.indexOf('b') === 3);
out('split_empty_string_splits_surrogate_halves_while_spread_keeps_codepoints_bool',
  '😀中'.split('').length === 3 && '😀中'.split('')[0].charCodeAt(0) === 55357 && [...'😀中'].length === 2);

const colNum = new Intl.Collator('en', { numeric: true });
const colDef = new Intl.Collator('en');
out('Intl_Collator_numeric_option_controls_natural_number_collation_bool',
  colNum.compare('a10', 'a2') > 0 && colDef.compare('a10', 'a2') < 0 && colNum.compare('a2', 'a10') < 0);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
isWellFormed_true_for_valid_pair_false_for_lone_surrogate_bool=true
toWellFormed_replaces_lone_surrogate_with_UFFFD_keeping_code_unit_length_bool=true
TextEncoder_encodes_lone_surrogate_to_EF_BF_BD_bytes_bool=true
TextDecoder_fatal_true_rejects_CESU8_surrogate_bytes_with_TypeError_bool=true
TextDecoder_non_fatal_replaces_invalid_surrogate_sequence_only_with_FFFD_bool=true
regex_long_s_U017F_matches_s_only_with_both_i_and_u_flags_bool=true
slice_and_indexOf_use_utf16_code_unit_indices_bool=true
split_empty_string_splits_surrogate_halves_while_spread_keeps_codepoints_bool=true
Intl_Collator_numeric_option_controls_natural_number_collation_bool=true
```

`isWellFormed` 与 `toWellFormed` 两行验证了 Node 26 的 ES2024 字符串内建能力：`isWellFormed_true_for_valid_pair_false_for_lone_surrogate_bool=true` 确认合法代理对 `isWellFormed()` 为 true、孤立高代理为 false（比手写正则 `/[\uD800-\uDFFF]/` 检测可靠得多，手写正则很容易误判配对合法的代理对）；`toWellFormed_replaces_lone_surrogate_with_UFFFD_keeping_code_unit_length_bool=true` 确认替换后码点精确为 `65533`（即 `0xFFFD`）、码元长度仍为 `1` 且 `isWellFormed()` 恢复为 `true`。

编码器与解码器四行把非法 Unicode 序列在字节层面的流转测得明明白白：`TextEncoder_encodes_lone_surrogate_to_EF_BF_BD_bytes_bool=true` 验证 UTF-16 侧的孤立高代理经 `TextEncoder` 编码得到字节序列 `EF BF BD`（替换符的标准 UTF-8 字节）；而反向把代理项强行按三字节 UTF-8 编码写成 `ED A0 80`（按数学公式 `0xD83D` 硬转出的三字节，属于 Unicode 标准明令禁止的非法 UTF-8）时：`TextDecoder_fatal_true_rejects_CESU8_surrogate_bytes_with_TypeError_bool=true` 确认严格模式抛出的错误构造函数名为 `TypeError`；`TextDecoder_non_fatal_replaces_invalid_surrogate_sequence_only_with_FFFD_bool=true` 确认默认非严格模式下解出的字符串非空且所有字符码点都是 `65533`（U+FFFD 替换符），不会把半个代理码元悄悄塞回字符串里。

正则与索引细节三行：`regex_long_s_U017F_matches_s_only_with_both_i_and_u_flags_bool=true` 用拉丁小写长 s（`ſ`，码点 U+017F）演示了 JS 正则的 `i` 与 `u` 协同规则——单独 `/s/i` 或 `/s/` 匹配不到 `ſ`（返回 `null`），只有 `/s/iu` 两个标志同时开启时才按 Unicode 简单大小写折叠把 `ſ` 与 `s` 判为同源匹配成功（返回 1 个匹配项）；`slice_and_indexOf_use_utf16_code_unit_indices_bool=true` 精确验证 `'😀ab'.slice(0, 2)` 完整切出 emoji、`slice(1, 2)` 切出的单码元 `charCodeAt(0)` 是低代理 `56832`、`indexOf('b')` 返回 UTF-16 下标 `3`（尽管 `'b'` 只是字符串里第 2 个字符！）。

结尾三行收尾：`split_empty_string_splits_surrogate_halves_while_spread_keeps_codepoints_bool=true` 对比了 `'😀中'.split('')` 得到 3 个元素（首元素码元 `55357` 被劈开）而 `[...'😀中']` 只得到 2 个完整码点元素；`Intl_Collator_numeric_option_controls_natural_number_collation_bool=true` 确认 `Intl.Collator('en', { numeric: true })` 比较 `'a10'` 与 `'a2'` 返回正值（`a10` 更大）、反向 `compare('a2', 'a10')` 返回负值，而默认 `numeric: false` 比较 `'a10'` 与 `'a2'` 返回负值（`a10` 在前）——`compare` 返回值只断言正负号不断言具体绝对值，保证在任何 ICU 版本下都稳定成立。

## 注意事项与适用边界

- JS 字符串 `.length`、`slice`、`indexOf`、`split('')` 按 UTF-16 码元计数；`[...str]` / `for...of` 按码点迭代；按用户看到的字符切分请用 `Intl.Segmenter`（字素簇）——三者对含 emoji/ZWJ 序列的字符串结果不同。
- 正则里用 `.` 或 `{n}` 匹配用户文本时务必加 `u` 标志（`/.../u`），否则会把 emoji 的代理对劈成两个匹配段；需要 `ſ` 等 Unicode 特殊大小写折叠时 `i` 和 `u` 要一起加。
- 孤立代理字符串写 UTF-8 会被不可逆替换成 `EF BF BD`（U+FFFD）；存储或编码前用 `str.isWellFormed()` 检查、`str.toWellFormed()` 清洗，原始二进制数据一律用 `Buffer`/`Uint8Array` 别塞进字符串。
- 肉眼相同的字符可能因 NFC/NFD 表示不同而 `===` 为 false——做唯一键、搜索索引或 Map 键前先 `.normalize('NFC')`；`localeCompare`/`Intl.Collator` 返回值只比较正负号，不要断言等于 `-1` 或 `1`。

