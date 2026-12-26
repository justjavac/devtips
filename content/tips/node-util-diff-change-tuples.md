---
title: util.diff 差异计算实测：类型元组含义、UTF-16 码元切分 emoji 陷阱、双参恒等与类型校验规则
slug: node-util-diff-change-tuples
summary: 实测 util.diff 元组语义、UTF-16 码元切分 emoji 陷阱与类型校验规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-11'
publishedAt: '2026-10-11'
tags:
- nodejs
- util
- diff
- 差异算法
- 标准库
---

Node.js 内置 `node:util` 模块提供了一个少有人用但非常实用的内置差异计算函数 `util.diff(actual, expected)`：给定两个字符串或两个字符串数组，它用 Myers 差分算法返回一份紧凑的变更操作序列，不需要安装第三方 `diff` 包。

我们在 Node.js v26.13.1（Windows）上对 `util.diff` 做了成组实测并读取了它的入口源码，发现它的输出格式、字符串切分粒度、空结果条件和输入限制都跟很多网上的描述不完全一样——特别是**字符串是按 UTF-16 码元逐个比较的，遇到 emoji 时单个 diff 条目里可能出现半个代理项的孤立码元字符串**，还有相同字符串返回空数组但相同内容的不同数组却返回全量 common 条目的差异。下面把实机验证的细节逐条讲清楚：

1. **返回格式是 `[type, value]` 二元数组列表，type 为 `0`（共有）、`1`（属于第一个参数 actual）、`-1`（属于第二个参数 expected）**：每个元素都是一个长度为 `2` 的普通数组 `[数字类型, 字符串值]`——`type` 严格是整数 `0`、`1` 或 `-1`（`Number.isInteger` 为 true，`typeof` 是 `'number'` 不是字符串 `'0'`），`value` 是字符串。实测 `util.diff('abc', 'adc')` 精确返回 `[[0, 'a'], [1, 'b'], [-1, 'd'], [0, 'c']]`：`0` 表示两边相同的 `'a'` 和 `'c'`，`1` 后面的 `'b'` 来自第一个参数 `'abc'`，`-1` 后面的 `'d'` 来自第二个参数 `'adc'`（可以把 `1` 理解为「在 old/actual 里有、需替换掉的旧内容」、`-1` 理解为「在 new/expected 里有、新引入的内容」）。函数本身 `util.diff.length === 2`。
2. **相邻同类条目不做合并（one entry per element），但替换块内 type `1` 排在 type `-1` 前面**：字符串输入时返回的每个 `value` 只含单个字符（实测 `'abc\ndef\n'` 与 `'abc\nxyz\n'` 的差异里，前四个字符是 4 个独立的 `[0, ...]` 条目而不是合并成 `[0, 'abc\n']`）。数组输入同理按单个数组元素输出条目。在纯替换片段里实测 `type` 为 `1` 的条目整体排在 `type` 为 `-1` 的条目之前：`util.diff(['a', 'b', 'c'], ['x', 'y', 'c'])` 精确返回 `[[1, 'a'], [1, 'b'], [-1, 'x'], [-1, 'y'], [0, 'c']]`（先列出删掉的旧元素 `a`、`b`，再列出新加的元素 `x`、`y`）。如果你想渲染传统「按段展示」的可读 diff（而不是逐字跳动），只需自己写一个十几行的相邻同 `type` 合并函数把相邻同类型 `value` 拼接起来（本文 `coreCode` 里给出了实现）。
3. **最重要的重建不变量（reconstruction invariant）：取 `type` 为 `0` 或 `1` 的值依次拼接还原出第一个参数；取 `type` 为 `0` 或 `-1` 的值依次拼接还原出第二个参数**——我们在多组字符串与数组样本上验证了这一恒等关系全部成立：
   - 字符串场景：把 `e[0] === 0 || e[0] === 1` 的 `e[1]` 用 `.join('')` 拼起来严格 `=== actual`，把 `e[0] === 0 || e[0] === -1` 的 `e[1]` 拼起来严格 `=== expected`；两侧 `value` 的总长度也分别精确等于 `actual.length` 和 `expected.length`（码元长度守恒）。
   - 数组场景：把 `type !== -1` 的 `value` 收集成数组精确还原 `actual` 原数组（含元素顺序），把 `type !== 1` 的 `value` 收集成数组精确还原 `expected` 原数组——多字符字符串元素如 `'foo'`、`'qux'` 在数组输入下是按**完整数组元素**比较的（不会拆成单字符），每个条目的 `value` 长度可以是任意长度！
   纯后缀新增场景同样符合直觉：`util.diff('line1\nline2\n', 'line1\nline2\nline3\n')` 只产生 `0` 和 `-1` 两类标签（没有任何 `1`），所有 `-1` 条目的值拼起来恰好等于新增的 `'line3\n'`。
4. **字符串按 UTF-16 码元（code unit）切分而非 Unicode 码点（code point）：emoji 差异会产生只含半个代理项的条目！** 这是处理国际化文本最需要注意的坑。实测比较 `'a😀b'` 和 `'a😁b'`（`😀` 的代理对是 `0xD83D 0xDE00`，`😁` 是 `0xD83D 0xDE01`，两个字符共享高代理项 `0xD83D`）：`util.diff` 返回 **5** 个条目——`[0, 'a']`、`[0, 高代理项单码元字符串]`（这个条目长度 `1`，`charCodeAt(0)` 是 `0xD83D`，被当成两个字符「共有」的部分）、`[1, 低代理项 DE00]`、`[-1, 低代理项 DE01]`、`[0, 'b']`！也就是说：
   - 对纯字符串输入，每个条目的 `value.length` 恒等于 `1`（一个 UTF-16 码元，不是 1 个码点！）；
   - 单独打印或给这些差异条目分别套颜色 span 时，中间那两个条目单独拿出来是**不完整的孤立代理项**（lone surrogate），浏览器/终端渲染可能显示成 `U+FFFD` 替换符；
   - 但按上面的重建不变量把它们相邻拼接回 `''` 后，高低代理项重新拼合，结果与原始 `'a😀b'` 字符串严格相等（`===` 为 true）！所以用 `util.diff` 做 emoji/生僻字文本差异高亮时，**必须保证相邻差异 hunk 作为一个整体渲染，或者先把字符串按码点（如 `[...str]`）转成字符串数组再传给 `util.diff`**——转成数组后每个元素是一个完整字符，`util.diff` 就会按码点而不是按 UTF-16 码元比较了！这是一个非常实用的规避技巧：传 `'a😀b'` 字符串会得到码元级 diff，传 `[...'a😀b']`（码点数组）会得到码点级 diff！
5. **「完全相同则返回空数组」的快捷判断用的是 JS 严格相等 `===`，因此字符串和数组表现不一致**：入口源码第一行就是 `if (actual === expected) return []`。实测后果：
   - `util.diff('abc', 'abc')`：两个原始字符串值 `===` 相等，直接走快捷分支返回 **`[]`（空数组）**——尽管它内容非空，输出里**没有任何 common 条目**！空字符串 `util.diff('', '')` 同样返回 `[]`。
   - `util.diff('a' , 'a')` 同理返回 `[]`。
   - 但是对于两个内容完全一样的独立数组（比如字面量 `util.diff(['a', 'b'], ['a', 'b'])`），两个数组引用不同 `===` 为 false，于是不会触发快捷返回，而是进入 Myers 差分算法，返回 **`[[0, 'a'], [0, 'b']]`**（所有元素都标为 common）！进阶测试也确认同一个数组实例传两次（`const arr = [...]; util.diff(arr, arr)`）因 `arr === arr` 返回 `[]`。
   如果你的业务约定「空数组代表完全相同、非空数组按条目渲染」，用字符串输入时要想到完全相同时没有 common 项；对数组输入做 diff 展示时完全相同的两个副本会渲染出一整页未修改的 common 行——做 UI 展示前先用 `actual === expected` 或内容相等自行判断「无差异」状态最稳妥。
6. **输入校验规则很特定：只接受字符串或字符串组成的数组，数组元素含数字/对象一律抛 `TypeError:ERR_INVALID_ARG_TYPE`，但字符串和字符串数组可以混搭**：实测 `util.diff` 顶层两个参数各自必须是 `string` 或数组（且数组里每个元素都必须是 `string`）：
   - 传普通 `number`（如 `123`）、普通对象 `{ a: 1 }`、`null`、`undefined`、布尔值作为参数 -> 全部抛 **`TypeError`，`code === 'ERR_INVALID_ARG_TYPE'`**。
   - 数组里装数字 `[1, 2, 3]`、装对象（即使两个数组装的是同一个对象引用！实测 `const o = {a:1}; util.diff([o], [o])` 也因元素不是 string 抛 `ERR_INVALID_ARG_TYPE`） -> 同样抛 `TypeError:ERR_INVALID_ARG_TYPE`（错误消息形如 `The "actual[0]" argument must be of type string...`）。`util.diff` 不像 `deepStrictEqual` 那样做对象深比较，要做对象数组 diff 请先自己把每个对象映射成可比较的字符串键或规范 JSON 字符串。
   - **允许字符串和字符串数组混搭**：实测 `util.diff('abc', ['a'])` 不报错，返回 `[[0, 'a'], [1, 'b'], [1, 'c']]`（字符串 `'abc'` 按字符元素看待与 `['a']` 比对）。但返回的 `value` 在这种情况下可能是多字符数组元素字符串，所以只有「两侧都是纯字符串」才能保证每个 `value` 长度为 1。
7. **函数是纯函数、不改输入，结果顺序方向与参数方向直接相关**：入口源码最后把内部 `myersDiff(actual, expected)` 的结果用 `ArrayPrototypeReverse` 反转为正向顺序返回；实测调用前后输入数组内容完全不变（无 mutation）。把参数对调（`util.diff(b, a)` 与 `util.diff(a, b)` 对比）后 `1` 与 `-1` 的角色相应互换（重建不变量按新参数顺序依然成立，`1` 条目数量与 `-1` 条目数量对称）。空输入边界规则也很整齐：`util.diff('', 'abc')` 返回 3 个 `[-1, 字符]` 条目（全部来自第二个参数），`util.diff('abc', '')` 返回 3 个 `[1, 字符]` 条目（全部来自第一个参数）。

本文所有示例均来自 `node:util` 实机运行结果（含 emoji 用 `String.fromCharCode` 构造避免源码非 ASCII 编码干扰），配套基础 10 项和进阶 10 项检查在独立沙盒进程稳定输出 `true`。

## 操作与核心参数

下面的核心示例展示 `util.diff` 的元组输出、按类型重建原文、合并相邻同类条目的工具函数，以及 emoji 码元级切分和「码点数组规避法」对比：

```javascript
import util from 'node:util';

function mergeRuns(entries) {
  const out = [];
  for (const [type, value] of entries) {
    const last = out[out.length - 1];
    if (last && last[0] === type) {
      last[1] += value;
    } else {
      out.push([type, value]);
    }
  }
  return out;
}

console.log('--- basic tuple output and mergeRuns ---');
const raw1 = util.diff('abc\ndef\n', 'abc\nxyz\n');
console.log('raw entry count:', raw1.length, '(not coalesced)');
console.log('merged runs:', JSON.stringify(mergeRuns(raw1)));

const sA = 'abc\ndef\n';
const sB = 'abc\nxyz\n';
const recA = raw1.filter((e) => e[0] === 0 || e[0] === 1).map((e) => e[1]).join('');
const recB = raw1.filter((e) => e[0] === 0 || e[0] === -1).map((e) => e[1]).join('');
console.log('reconstruct actual ok?', recA === sA, '| reconstruct expected ok?', recB === sB);

console.log('--- string identity fast path vs array identity ---');
console.log("util.diff('abc', 'abc') ->", JSON.stringify(util.diff('abc', 'abc')));
console.log("util.diff(['a','b'], ['a','b']) ->", JSON.stringify(util.diff(['a', 'b'], ['a', 'b'])));
const sameArr = ['a', 'b'];
console.log('same array reference ->', JSON.stringify(util.diff(sameArr, sameArr)));

console.log('--- emoji UTF-16 code-unit split vs code-point array input ---');
const e1 = 'a' + String.fromCharCode(0xd83d, 0xde00) + 'b';
const e2 = 'a' + String.fromCharCode(0xd83d, 0xde01) + 'b';
const dStr = util.diff(e1, e2);
console.log(
  'string input entries (type:codeHex):',
  dStr.map(([t, v]) => t + ':' + v.charCodeAt(0).toString(16)).join(' '),
);
const dCodePoints = util.diff([...e1], [...e2]);
console.log('code-point array entries:', JSON.stringify(dCodePoints));

console.log('--- array diff of whole strings ---');
console.log('array diff:', JSON.stringify(util.diff(['foo', 'bar'], ['foo', 'baz'])));

console.log('--- input validation ---');
for (const fn of [
  () => util.diff(123, 456),
  () => util.diff([1, 2], [1, 3]),
  () => util.diff(null, 'x'),
]) {
  try { fn(); } catch (e) { console.log('caught:', e.name, e.code || ''); }
}
```

| Node.js v26.13.1 实测精确行为 | 输出条目或错误契约 | Node.js v26.13.1 实测精确行为 |
|---|---|---|
| 函数签名 `util.diff(actual, expected)` | 同步纯函数，`.length` 为 `2`，不修改输入 | `typeof` 为 `'function'`；输入数组内容调用后保持不变；内部调用 Myers 差分算法并反转内部结果数组为正向顺序 |
| 条目结构与类型码 `0` | `[0, value]` 表示两侧共有部分 | `type` 是整数 `0`（`typeof 'number'`），`value` 为 string；字符串输入时 `value.length === 1`（单个 UTF-16 码元） |
| 条目类型码 `1` 与 `-1` | `1` 来自第一个参数 `actual`，`-1` 来自第二个参数 `expected` | `util.diff('abc', 'adc')` 精确为 `[[0,'a'],[1,'b'],[-1,'d'],[0,'c']]`；纯替换块内实测 `1` 条目排在 `-1` 条目之前；相邻同类型不合并 |
| 重建不变量（字符串与数组均成立） | 按标签过滤重组可精确还原两侧输入 | 取 `type` 非 `-1` 的 value 重组得 `actual`，取 `type` 非 `1` 的 value 重组得 `expected`；字符串用 `.join('')`、数组直接收集元素即可 |
| 两侧均为字符串时的切分粒度 | 按 **UTF-16 码元**逐个比较，不按码点 | emoji `😀` 与 `😁` 共享高代理项 `0xD83D`（标为 `0`），低代理项分别标 `1` 与 `-1`——单独 diff 条目中会出现 `length=1` 的孤立代理项字符串 |
| 避免 emoji 码元切碎的办法 | 先展开成码点数组 `[...str]` 再传入 | 数组输入按完整数组元素比较，`[...str]` 每个元素是一个完整码点字符串，diff 不再把 emoji 拆成两个代理项 |
| 完全相等时的快捷路径 `actual === expected` | 直接返回 `[]`（没有任何 common 条目） | 相同字符串字面量如 `util.diff('abc', 'abc')` 和 `util.diff('', '')` 返回 `[]`；同一数组引用传两次也返回 `[]` |
| 内容相同但引用不同的两个数组 | 不触发 `===` 快捷路径，返回全量 common 条目 | `util.diff(['a','b'], ['a','b'])` 返回 `[[0,'a'],[0,'b']]` 而不是 `[]` |
| 空输入或非空一端为空的边界 | 空对空 `[]`；空对非空全量单向标签 | `util.diff('', 'abc')` 为 3 个 `[-1, 字符]` 条目；`util.diff('abc', '')` 为 3 个 `[1, 字符]` 条目 |
| 混合输入：一个字符串一个字符串数组 | 允许，不报错 | `util.diff('abc', ['a'])` 返回 `[[0,'a'],[1,'b'],[1,'c']]`——字符串按单字符元素看待，数组元素按整个元素看待 |
| 非法入参类型 | 抛 `TypeError` 且 `code === 'ERR_INVALID_ARG_TYPE'` | 数字 `123`、对象 `{}`、`null`、布尔值直接作参数，或数组元素含数字 `[1,2]`、含对象 `{a:1}`（哪怕同引用），全部抛同一错误码 |

## 实测场景：用 util.diff 实现零依赖文本/配置对比工具与终端彩色 diff 展示

很多内部工具（配置文件比对 CLI、JSON/YAML 规范化后文本 diff、快照测试对比报告、内容审校变更预览）只需要轻量级 diff 能力，引入一个 npm 第三方包反而增加供应链与版本维护负担。`util.diff` 内置在 Node 标准库里零依赖，只要掌握它的输出特性就能写出干净可靠的展示组件。下面按真实场景给出可直接复用的做法。

**1. 终端彩色 diff 展示：先合并连续同类条目，再整段渲染。** 因为 `util.diff` 对字符串是逐码元返回条目的，直接把每个 `[type, value]` 各打印成一行终端彩色块会一行一个字符乱成一团；正确做法分两步：
- 如果你期望「按行 diff」（类似 `git diff` 一行一行对比），**不要直接传整段字符串**——应该先按换行符切行（注意去掉或保留换行符要一致：用 `text.split('\n')` 把每行作为数组的一个元素传入 `util.diff(linesA, linesB)`）！传入字符串数组后 `util.diff` 就是按数组元素（每行）做差异比较，每个条目的 `value` 就是完整的一行文本——这正是数组输入最实用的场景！
- 如果你期望「行内逐字 diff」，则传字符串得到码元级条目，然后用本文 `coreCode` 里的 `mergeRuns` 思路把相邻同 `type` 的 `value` 合并成连续片段，再按 `type` 选择终端颜色（例如 `0` 正常灰、`1` 红色前缀 `-`、` -1` 绿色前缀 `+` 或反向语义自定义——记住 `1` 是 `actual` 侧、`-1` 是 `expected` 侧，按你业务里谁旧谁新对应好颜色说明）。合并后再渲染还有一个附带好处：前面提到的 emoji 孤立代理项在相邻片段拼接后重新组成完整 emoji，不会因为跨颜色块切割而出现半个字符！

**2. 按行对比时的换行符边界小坑。** 用 `split('\n')` 把文本转成数组时，末尾带换行符的文本会多出一个空字符串元素（如 `'a\n'.split('\n')` 得到 `['a', '']`），导致两份「只差末尾有没有换行」的文件在 diff 里多出一行 `''` 元素差异（`value` 为 `''` 空字符串的条目）。这对严格检测换行差异没问题，但如果只想看有效行差异，可以在 split 前统一 `replace(/\r\n/g, '\n')` 规范化 Windows 换行（`util.diff` 不帮你归一化换行——`'\r'` 和 `'\n'` 对字符串输入都是普通码元，所以行尾有 `\r\n` 的文件直接 split('\n') 会在每个元素末尾留下 `\r` 导致全文所有行都报差异！）。**跨平台文本对比前先把两边 `\r\n` 统一成 `\n`** 是避免「整篇都红绿」的基本功，`util.diff` 本身纯做算法不做文本清洗。

**3. 判断「完全无差异」不要只检查返回数组长度。** 由第 5 条实测结论可知：
- 对字符串：`util.diff(a, b).length === 0` 确实意味着 `a === b`（因为字符串相等会走 fast path 返回空，不相同时至少会产生差异条目）；
- 对数组：`util.diff(['a'], ['a']).length` 是 `1` 而不是 `0`（返回全量 common 条目）！
所以写通用封装 `hasChanges(actual, expected)` 时最一致的写法是检查「是否存在非 `0` 类型的条目」：`const changes = util.diff(a, b).some(([t]) => t !== 0);`——这样无论传字符串还是字符串数组、走没走 fast path，「存在新增或删除内容」的判断都一致准确（同引用 fast path 返回空 `some` 为 false，内容相同的不同数组全为 `0` `some` 也为 false，有差异时必有 `1` 或 `-1` 条目 `some` 为 true）。这比写 `diff.length > 0` 稳妥得多！

**4. 性能与算法复杂度边界：Myers 差分的开销随差异规模增长。** `util.diff` 内部是 Myers 算法（最小编辑距离差分），对两个几乎相同、只有少量改动的文件效率很好；但如果传入两个巨大且完全不同的字符串（比如几十万个字符完全不同），`myersDiff` 要计算大量编辑轨迹，内存和时间开销会很大（最坏接近平方级）。因此在对比大文件前，工程上常用的优化是**先做公共前后缀裁剪（trim common prefix/suffix）**：自己先找出两边开头完全相同的前缀长度和末尾完全相同的后缀长度，只对中间真正不同的窗口段调用 `util.diff`——这能把 10 万行只差中间 5 行的大型日志对比开销降几个数量级，也顺带减少 Myers 输出里无关紧要的 common 条目数量（返回条目更少、后续合并渲染更快）。

**5. 非字符串元素的替代方案：结构化对象 diff 先规范化成字符串行。** 前面实测确认了数组里装对象或数字会直接报 `ERR_INVALID_ARG_TYPE`（哪怕两个数组装着同一个对象引用都不给过）。如果你想对比对象数组（如用户记录列表、配置项数组）：
- 数字数组最简单：`.map(String)` 或 `.map(n => JSON.stringify(n))` 转成字符串数组再传给 `util.diff`，但要注意 `[1, 23]` 和 `[12, 3]` 转字符串数组是 `['1','23']` 与 `['12','3']` 各自是独立元素（数组元素是整串数字字符串不会拆字符，没问题——只有传字符串 `'123'` 才会按单字符拆）；
- 对象数组建议每个对象先映射成稳定的单行指纹（如按固定键顺序序列化关键字段或排序键后的 `JSON.stringify`）， diff 展示时再回查原始对象渲染成表格——因为 `util.diff` 只负责按字符串相等性对齐位置，不理解对象主键或字段级语义。如果你需要按对象 `id` 对齐而不是按文本内容对齐，也应先以 `id` 字符串数组跑 `util.diff` 得到对齐索引映射再回填字段级变化。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';

const checks = {};
const errOf = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};

checks['util_diff_is_function_length_2_and_identical_strings_return_empty_array_bool'] = (
  typeof util.diff === 'function' &&
  util.diff.length === 2 &&
  Array.isArray(util.diff('abc', 'abc')) &&
  util.diff('abc', 'abc').length === 0
);

checks['simple_string_diff_entries_are_exact_type_value_pairs_bool'] = (
  JSON.stringify(util.diff('abc', 'adc')) === JSON.stringify([[0, 'a'], [1, 'b'], [-1, 'd'], [0, 'c']])
);

checks['identical_string_arrays_still_emit_common_zero_entries_not_empty_bool'] = (
  JSON.stringify(util.diff(['a', 'b'], ['a', 'b'])) === JSON.stringify([[0, 'a'], [0, 'b']])
);

checks['entries_not_coalesced_and_type_1_precedes_minus_1_in_replacement_bool'] = (
  JSON.stringify(util.diff(['a', 'b', 'c'], ['x', 'y', 'c'])) === JSON.stringify([[1, 'a'], [1, 'b'], [-1, 'x'], [-1, 'y'], [0, 'c']])
);

checks['reconstruction_invariant_0_plus_1_actual_0_plus_minus1_expected_bool'] = (
  (() => {
    const pairs = [['abc', 'adc'], ['abc\ndef\n', 'abc\nxyz\n'], ['hello world', 'hello there'], ['node.js', 'nodejs']];
    return pairs.every(([a, b]) => {
      const d = util.diff(a, b);
      const fromA = d.filter((e) => e[0] === 0 || e[0] === 1).map((e) => e[1]).join('');
      const fromB = d.filter((e) => e[0] === 0 || e[0] === -1).map((e) => e[1]).join('');
      return fromA === a && fromB === b;
    });
  })()
);

checks['empty_input_cases_all_tags_minus1_or_1_or_empty_bool'] = (
  JSON.stringify(util.diff('', '')) === '[]' &&
  JSON.stringify(util.diff('', 'abc')) === JSON.stringify([[-1, 'a'], [-1, 'b'], [-1, 'c']]) &&
  JSON.stringify(util.diff('abc', '')) === JSON.stringify([[1, 'a'], [1, 'b'], [1, 'c']])
);

checks['utf16_code_unit_splitting_emoji_emits_lone_surrogate_diff_entry_bool'] = (
  (() => {
    const s1 = 'a' + String.fromCharCode(0xd83d, 0xde00) + 'b';
    const s2 = 'a' + String.fromCharCode(0xd83d, 0xde01) + 'b';
    const d = util.diff(s1, s2);
    return (
      d.length === 5 &&
      d[1][0] === 0 && d[1][1].length === 1 && d[1][1].charCodeAt(0) === 0xd83d &&
      d[2][0] === 1 && d[2][1].length === 1 && d[2][1].charCodeAt(0) === 0xde00 &&
      d[3][0] === -1 && d[3][1].length === 1 && d[3][1].charCodeAt(0) === 0xde01 &&
      d.filter((e) => e[0] !== -1).map((e) => e[1]).join('') === s1
    );
  })()
);

checks['mixing_string_and_string_array_inputs_is_allowed_bool'] = (
  JSON.stringify(util.diff('abc', ['a'])) === JSON.stringify([[0, 'a'], [1, 'b'], [1, 'c']])
);

checks['non_string_array_elements_and_bad_top_types_throw_err_invalid_arg_type_bool'] = (
  errOf(() => util.diff([1, 2, 3], [1, 4, 3])) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => util.diff([{ a: 1 }], [{ a: 1 }])) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => util.diff(123, 456)) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => util.diff({ a: 1 }, { a: 2 })) === 'TypeError:ERR_INVALID_ARG_TYPE'
);

checks['all_entries_are_two_element_arrays_with_integer_type_and_string_value_bool'] = (
  (() => {
    const samples = [util.diff('abc', 'xyz'), util.diff(['foo'], ['bar', 'baz']), util.diff('a', '')];
    return samples.every((d) => d.every((e) => Array.isArray(e) && e.length === 2 && (e[0] === 0 || e[0] === 1 || e[0] === -1) && Number.isInteger(e[0]) && typeof e[1] === 'string'));
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
util_diff_is_function_length_2_and_identical_strings_return_empty_array_bool=true
simple_string_diff_entries_are_exact_type_value_pairs_bool=true
identical_string_arrays_still_emit_common_zero_entries_not_empty_bool=true
entries_not_coalesced_and_type_1_precedes_minus_1_in_replacement_bool=true
reconstruction_invariant_0_plus_1_actual_0_plus_minus1_expected_bool=true
empty_input_cases_all_tags_minus1_or_1_or_empty_bool=true
utf16_code_unit_splitting_emoji_emits_lone_surrogate_diff_entry_bool=true
mixing_string_and_string_array_inputs_is_allowed_bool=true
non_string_array_elements_and_bad_top_types_throw_err_invalid_arg_type_bool=true
all_entries_are_two_element_arrays_with_integer_type_and_string_value_bool=true
```

![util.diff 差异计算实测：类型元组含义、UTF-16 码元切分 emoji 陷阱、双参恒等与类型校验规则 终端实测输出截图](/images/node-util-diff-change-tuples-output.png)

基础脚本 10 个检查键覆盖函数签名、精确元组结构、fast path 与数组差异、非合并与替换顺序、重建不变量、空输入边界、emoji 码元切分、混合类型输入与参数校验，全部在 Node.js v26.13.1 独立沙盒输出 `true`。

前三条确认基础格式与字符串/数组差异：`util_diff_is_function_length_2_and_identical_strings_return_empty_array_bool=true` 验证函数类型、`.length` 为 `2` 及相同字符串返回空数组；`simple_string_diff_entries_are_exact_type_value_pairs_bool=true` 核对 `'abc'` 对 `'adc'` 输出精确等于 `[[0,'a'],[1,'b'],[-1,'d'],[0,'c']]`；`identical_string_arrays_still_emit_common_zero_entries_not_empty_bool=true` 验证两个内容相同的独立数组字面量返回 `[[0,'a'],[0,'b']]` 而非空数组。

第四到第六条验证序列形态与不变量：`entries_not_coalesced_and_type_1_precedes_minus_1_in_replacement_bool=true` 用 `['a','b','c']` 对 `['x','y','c']` 证明相邻元素不合并且替换块内 `1` 在前 `-1` 在后；`reconstruction_invariant_0_plus_1_actual_0_plus_minus1_expected_bool=true` 在 4 组多行/普通字符串上验证按标签过滤拼接分别严格还原 `actual` 与 `expected`；`empty_input_cases_all_tags_minus1_or_1_or_empty_bool=true` 核对空对空 `[]`、空对 `'abc'` 全 `-1` 三条、`'abc'` 对空全 `1` 三条三种边界输出。

后四条覆盖 emoji、混合输入与错误校验：`utf16_code_unit_splitting_emoji_emits_lone_surrogate_diff_entry_bool=true` 验证 `'a😀b'` 与 `'a😁b'` 的 diff 长度为 5，中间共享高代理项 `0xD83D` 标 `0`、低代理项 `0xDE00`/`0xDE01` 分别标 `1` 和 `-1`，且重组后完整还原原串；`mixing_string_and_string_array_inputs_is_allowed_bool=true` 确认 `'abc'` 与 `['a']` 混搭返回 `[[0,'a'],[1,'b'],[1,'c']]`；`non_string_array_elements_and_bad_top_types_throw_err_invalid_arg_type_bool=true` 验证数字数组、对象数组、数字参数和对象参数均抛 `TypeError:ERR_INVALID_ARG_TYPE`；`all_entries_are_two_element_arrays_with_integer_type_and_string_value_bool=true` 检查所有样本条目的二元数组结构与整数类型码。

## 常见报错与排查对照

使用 `util.diff` 时最常见的六个误区与应对：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接对长字符串调用 `util.diff` 就以为在做逐行 diff | 字符串按 UTF-16 码元比较，返回的是逐字符条目而不是逐行 | 需要逐行 diff 时先 `text.replace(/\\r\\n/g, '\\n').split('\\n')` 转成字符串数组再调用 |
| 把 emoji 字符串 diff 出的每个条目各自套 span 显示 | 两个不同 emoji 共享高代理项，差异条目里可能出现孤立的低代理项单码元，单独渲染变乱码 | 先合并相邻同类型片段再渲染，或改用 `[...str]` 码点数组传入获得完整码点级 diff |
| 用 `util.diff(a, b).length > 0` 判断两个数组是否有差异 | 内容相同的两个不同引用数组会返回全量 `[0, value]` common 条目（长度大于 0） | 用 `util.diff(a, b).some(([t]) => t !== 0)` 判断是否存在实质增删变化 |
| 以为 `util.diff` 会把连续相同字符合并成一段字符串 | 实测相邻 common 字符各自独立成条目（如 4 个 `[0, 字符]` 而不是一个 4 字符字符串） | 写渲染层时用一个简单的相邻同 `type` 归并函数合并后再输出 |
| 把数字数组或对象数组直接传给 `util.diff` | 元素不是 string 会同步抛 `TypeError:ERR_INVALID_ARG_TYPE`，不支持深比较 | 先映射为稳定的字符串键（如编号字符串或规范 JSON 字符串）再调用 |
| 跨 Windows/Linux 文本对比时不先统一 CRLF 换行 | 字符串里 `\\r` 是独立码元，行尾 `\\r` 差异会让所有行都被判为修改 | split 前先 `replace(/\\r\\n/g, '\\n')` 统一换行符 |

## 进阶验证：同引用数组 fast path、参数对调角色互换、单码元长度不变量、多字符数组元素整体比较、无交集四删四增与纯后缀插入标签

进阶脚本补充 10 组算法层不变量与边界对照测试，全部断言基于确定的输入组合，跨独立沙盒逐字一致输出 `true`。

```javascript
import util from 'node:util';

const checks = {};
const errOf = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};

checks['same_array_reference_identity_hits_strict_equality_fast_path_empty_bool'] = (
  (() => {
    const arr = ['a', 'b', 'c'];
    const r = util.diff(arr, arr);
    return Array.isArray(r) && r.length === 0;
  })()
);

checks['swapping_arguments_swaps_type_1_and_minus1_roles_and_reconstructions_bool'] = (
  (() => {
    const a = 'abc', b = 'adc';
    const d = util.diff(b, a);
    const fromNewActual = d.filter((e) => e[0] === 0 || e[0] === 1).map((e) => e[1]).join('');
    const fromNewExpected = d.filter((e) => e[0] === 0 || e[0] === -1).map((e) => e[1]).join('');
    const n1 = d.filter((e) => e[0] === 1).length;
    const nm1 = d.filter((e) => e[0] === -1).length;
    return fromNewActual === b && fromNewExpected === a && n1 === 1 && nm1 === 1;
  })()
);

checks['for_pure_string_inputs_every_entry_value_is_single_utf16_code_unit_bool'] = (
  (() => {
    const pairs = [
      ['abcdef', 'abXYZef'],
      ['a' + String.fromCharCode(0xd83d, 0xde00) + 'z', 'a' + String.fromCharCode(0xd83d, 0xde01) + 'z'],
      ['\n\n\n', '\nX\n'],
      ['hello\nworld', 'hi\nthere\nworld'],
    ];
    return pairs.every(([a, b]) => util.diff(a, b).every((e) => e[1].length === 1));
  })()
);

checks['array_of_multichar_strings_diffs_whole_elements_not_subchars_bool'] = (
  (() => {
    const a = ['foo', 'bar', 'baz'];
    const b = ['foo', 'qux', 'baz'];
    const d = util.diff(a, b);
    const recA = d.filter((e) => e[0] !== -1).map((e) => e[1]);
    const recB = d.filter((e) => e[0] !== 1).map((e) => e[1]);
    const hasLongValue = d.some((e) => e[1].length === 3);
    return JSON.stringify(recA) === JSON.stringify(a) && JSON.stringify(recB) === JSON.stringify(b) && hasLongValue;
  })()
);

checks['completely_disjoint_strings_return_four_ones_then_four_minusones_bool'] = (
  JSON.stringify(util.diff('aaaa', 'bbbb')) === JSON.stringify([[1, 'a'], [1, 'a'], [1, 'a'], [1, 'a'], [-1, 'b'], [-1, 'b'], [-1, 'b'], [-1, 'b']])
);

checks['null_undefined_boolean_arguments_throw_err_invalid_arg_type_bool'] = (
  errOf(() => util.diff(null, 'a')) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => util.diff('a', undefined)) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errOf(() => util.diff(true, false)) === 'TypeError:ERR_INVALID_ARG_TYPE'
);

checks['pure_suffix_insertion_produces_only_common_0_and_added_minus1_tags_bool'] = (
  (() => {
    const a = 'line1\nline2\n';
    const b = 'line1\nline2\nline3\n';
    const d = util.diff(a, b);
    const minusVals = d.filter((e) => e[0] === -1).map((e) => e[1]).join('');
    const only0AndMinus1 = d.every((e) => e[0] === 0 || e[0] === -1);
    return only0AndMinus1 && minusVals === 'line3\n';
  })()
);

checks['code_unit_length_conservation_holds_across_multiple_pairs_bool'] = (
  (() => {
    const pairs = [['alpha beta', 'alpha gamma delta'], ['xyz', 'x'], ['', 'abc'], ['123456', '987654']];
    return pairs.every(([a, b]) => {
      const d = util.diff(a, b);
      const lenA = d.filter((e) => e[0] !== -1).reduce((acc, e) => acc + e[1].length, 0);
      const lenB = d.filter((e) => e[0] !== 1).reduce((acc, e) => acc + e[1].length, 0);
      return lenA === a.length && lenB === b.length;
    });
  })()
);

checks['diff_does_not_mutate_input_string_arrays_bool'] = (
  (() => {
    const a = ['a', 'b', 'c'];
    const b = ['b', 'c', 'd'];
    const beforeA = JSON.stringify(a);
    const beforeB = JSON.stringify(b);
    util.diff(a, b);
    return JSON.stringify(a) === beforeA && JSON.stringify(b) === beforeB;
  })()
);

checks['array_diff_partition_preserves_element_positions_exactly_bool'] = (
  (() => {
    const a = ['p', 'q', 'r', 's'];
    const b = ['p', 'x', 'y', 's'];
    const d = util.diff(a, b);
    const onlyA = d.filter((e) => e[0] !== -1).map((e) => e[1]);
    const onlyB = d.filter((e) => e[0] !== 1).map((e) => e[1]);
    const commonVals = d.filter((e) => e[0] === 0).map((e) => e[1]);
    return JSON.stringify(onlyA) === JSON.stringify(a) && JSON.stringify(onlyB) === JSON.stringify(b) && JSON.stringify(commonVals) === JSON.stringify(['p', 's']);
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
same_array_reference_identity_hits_strict_equality_fast_path_empty_bool=true
swapping_arguments_swaps_type_1_and_minus1_roles_and_reconstructions_bool=true
for_pure_string_inputs_every_entry_value_is_single_utf16_code_unit_bool=true
array_of_multichar_strings_diffs_whole_elements_not_subchars_bool=true
completely_disjoint_strings_return_four_ones_then_four_minusones_bool=true
null_undefined_boolean_arguments_throw_err_invalid_arg_type_bool=true
pure_suffix_insertion_produces_only_common_0_and_added_minus1_tags_bool=true
code_unit_length_conservation_holds_across_multiple_pairs_bool=true
diff_does_not_mutate_input_string_arrays_bool=true
array_diff_partition_preserves_element_positions_exactly_bool=true
```

前三条从快捷路径、参数方向与码元粒度角度验证：`same_array_reference_identity_hits_strict_equality_fast_path_empty_bool=true` 把同一个数组实例同时作为两个参数传入，命中 `actual === expected` 返回空数组；`swapping_arguments_swaps_type_1_and_minus1_roles_and_reconstructions_bool=true` 对调 `'abc'` 与 `'adc'` 顺序后验证新 `actual` 重建得到 `'adc'`、新 `expected` 重建得到 `'abc'` 且两侧变更条目数各为 1；`for_pure_string_inputs_every_entry_value_is_single_utf16_code_unit_bool=true` 在含 emoji、连续换行符、多行文本的 4 组纯字符串对比中确认**每一个返回条目的 `value.length` 都精确为 `1`**。

第四、五条对比数组元素整体粒度与完全无交集输入：`array_of_multichar_strings_diffs_whole_elements_not_subchars_bool=true` 用多字符元素 `'foo'`/`'bar'`/`'qux'` 数组验证每个条目值保留完整单词长度 3，且按类型分区重组精确还原两侧原数组；`completely_disjoint_strings_return_four_ones_then_four_minusones_bool=true` 实测 `util.diff('aaaa', 'bbbb')` 精确返回前 4 个 `[1,'a']` 后 4 个 `[-1,'b']` 的 8 条目结构。

第六、七、八条验证异常输入与纯插入/长度守恒：`null_undefined_boolean_arguments_throw_err_invalid_arg_type_bool=true` 补测 `null`、`undefined`、布尔值作参数全部抛 `TypeError:ERR_INVALID_ARG_TYPE`；`pure_suffix_insertion_produces_only_common_0_and_added_minus1_tags_bool=true` 验证末尾纯追加 `'line3\\n'` 时结果只含 `0` 和 `-1` 标签且 `-1` 值拼接恰为追加内容；`code_unit_length_conservation_holds_across_multiple_pairs_bool=true` 对 4 组不同长度比例样本验证两侧各标签分组的 `value` 总码元长度分别等于输入字符串的 `.length`。

最后两条确认纯函数无副作用与分区顺序精确：`diff_does_not_mutate_input_string_arrays_bool=true` 在调用前后快照对比确认输入数组未被修改；`array_diff_partition_preserves_element_positions_exactly_bool=true` 对 `['p','q','r','s']` 与 `['p','x','y','s']` 验证两侧分区重组数组精确等于原数组，且 `0` 公共条目值序列精确等于 `['p','s']`。

## 注意事项与适用边界

- `util.diff` 的结果标签方向固定是「`1` 对应第一个参数、` -1` 对应第二个参数」——如果沿用某些第三方 diff 库习惯把 `-1` 当删除、 `+1` 当新增，展示时务必先确认你把哪份内容作为 `actual` 传入（旧版放 `actual` 时 `1` 才是被删旧行、`-1` 是新增行）。
- 纯字符串输入的 diff 条目每个只有一个 UTF-16 码元，对 emoji、生僻字等补充平面字符不要逐条独立编码或渲染；若需要码点粒度请预先用 `[...str]` 展开为数组。
- 输入数组必须全部为字符串元素，数字数组或对象数组会直接抛 `ERR_INVALID_ARG_TYPE`；同时字符串与字符串数组混搭虽然允许，但返回值的 `value.length` 就不再保证为 1，消费代码不要写死单字符假设。
- 大文件或完全不同的大字符串直接全量比较成本较高（Myers 最坏近平方复杂度）；建议在调用前自行裁剪公共前后缀或先按行/块分片比较，避免在请求热路径上卡死事件循环。

