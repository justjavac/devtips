---
title: Node Intl 实战：Collator 排序与 Segmenter 切分坑
slug: node-intl-collator-segmenter-grapheme-word
summary: 排序用 Collator 开 numeric，emoji 切字素簇；containing 边界为 undefined。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-20'
publishedAt: '2026-09-20'
tags:
- nodejs
- intl
- unicode
- icu
---

本文聚焦 Node.js v26.13.1 内置完整 ICU 提供的 `Intl.Collator` 与 `Intl.Segmenter` 两个全局构造器，基于本机实测拆解语言感知排序与 UTF-16 默认排序的区别、四档 `sensitivity` 矩阵、中文拼音与笔画排序差异，以及 `grapheme`、`word`、`sentence` 三种切分粒度的字段与光标定位规则。

JavaScript 原生字符串按 UTF-16 码元工作，这让 `sort()` 和 `.length` 处理多语言与 emoji 时频频失真：默认排序把 `Z` 排在 `a` 前（90 小于 97），`file10` 排在 `file2` 前；家庭 emoji 的 `.length` 是 `8`、码点展开长度是 `5`，用户眼里却只有 `1` 个字符。输入框若按 `.length` 限长或 `slice(0, -1)` 退格，会把代理对砍成乱码或留下半截零宽连接符。

`Intl.Collator` 和 `Intl.Segmenter` 正是弥合这层鸿沟的标准 API，但名字容易让人猜错细节：四档 `sensitivity` 里 `accent` 与 `case` 谁管重音谁管大小写最易背反；`resolvedOptions()` 里 `caseFirst` 默认是字符串 `false` 而非布尔 `false`，在 `if` 判断里永远为真；中文 `zh-CN` 默认是拼音排序，而 `zh-TW` 默认实测是笔画排序。

`Intl.Segmenter` 调用也有明确对象分工：`containing` 挂在 `segment(str)` 返回的 `Segments` 对象上，挂在 Segmenter 实例上调用会抛 `TypeError`；字素元素的 `index` 是原串 UTF-16 码元偏移而非数组下标，正好能与 DOM 选区和 `slice` 对齐。所有结论均在本机 Node v26.13.1 实测断言通过。

## 操作与核心参数

下面这段核心代码直接在控制台打印可读的排序与切分结果：文件名的默认字典序与 `numeric` 自然排序对照、`Z`/`a`/`ä` 的码元序与字母表序对照、四档 `sensitivity` 对三组字符比较符号的矩阵、中文拼音与笔画顺序差异，以及三种复合字符的三种长度口径对比、光标位置 `.containing` 查询结果和中文分词过滤后的词列表，方便你一眼看清每个 API 的真实输出形态。

```javascript
const names = ['file10', 'file2', 'File1', 'file1'];
console.log('default sort:', names.slice().sort().join(', '));
const cNum = new Intl.Collator('en-US', { numeric: true });
console.log('numeric collator sort:', names.slice().sort(cNum.compare).join(', '));
console.log('en-US letter order for Z,a,ä:', ['Z', 'a', 'ä'].sort(new Intl.Collator('en-US').compare).join(', '));

console.log('--- sensitivity matrix (sign of compare) ---');
for (const s of ['base', 'accent', 'case', 'variant']) {
  const c = new Intl.Collator('en-US', { sensitivity: s });
  console.log(s.padEnd(8), 'a vs A:', Math.sign(c.compare('a', 'A')), 'a vs á:', Math.sign(c.compare('a', 'á')), 'A vs á:', Math.sign(c.compare('A', 'á')));
}

const chars = ['丁', '王', '李', '张', '陈'];
console.log('zh-CN pinyin:', chars.slice().sort(new Intl.Collator('zh-CN-u-co-pinyin').compare).join(''));
console.log('zh-CN stroke:', chars.slice().sort(new Intl.Collator('zh-CN-u-co-stroke').compare).join(''));

const segG = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
for (const label of ['family', 'thumbs', 'combining']) {
  const s = label === 'family' ? '👨‍👩‍👧' : label === 'thumbs' ? '👍🏽' : 'e\u0301';
  const count = [...segG.segment(s)].length;
  console.log(`${label}: js.length=${s.length} codePoints=${[...s].length} graphemes=${count}`);
}

const text = '😀ab';
const segs = segG.segment(text);
const lookup = [-1, 0, 1, 2, 3, 4].map((i) => {
  const r = segs.containing(i);
  return `${i}->${r === undefined ? 'undefined' : r.segment}`;
});
console.log('grapheme containing(-1,0..4):', lookup.join(' '));

const segW = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const zhText = '你好，世界！';
const wItems = [...segW.segment(zhText)];
console.log('zh word tokens (isWordLike):', wItems.filter((it) => it.isWordLike).map((it) => it.segment).join(' | '));
console.log('zh all segments joined == original:', wItems.map((it) => it.segment).join('') === zhText);
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `sensitivity` 敏感度四档选项 | 控制比较层级，Collator 默认 `variant` 全区分 | `base` 都不分，`accent` 只看重音，`case` 只看大小写，`variant` 大小写重音都区分 |
| `numeric` 数字自然排序布尔开关选项 | 把连续数字段按数值大小比较，默认值为 `false` | 开启后 file2 排在 file10 前；默认 variant 下仍区分大小写权重，不等同于忽略大小写 |
| `caseFirst` 与 `ignorePunctuation` | 大小写优先次序（upper 或 lower）与是否忽略标点 | resolvedOptions 里 caseFirst 默认是字符串 false 不是布尔；标点忽略需显式开启才生效 |
| `locale` 与 Unicode collation 扩展 | 语言标签如 zh-CN、en-US，可加 u-co-pinyin 或 stroke | zh-CN 默认拼音，zh-TW 默认实测为笔画；排序器不指定 locale 时随运行环境默认区域而变 |
| `granularity` 切分粒度选项 | Segmenter 的粒度选项：grapheme、word、sentence | 传其他字符串如 char 会同步抛 RangeError；每个 Segmenter 实例粒度固定可由 resolvedOptions 读取 |
| `segment(str)` 返回的迭代对象 | 返回可迭代的 Segments 实例，而非普通数组 | 可展开或 for-of 遍历；元素含 segment、index、input 三个字段，index 为 UTF-16 码元偏移 |
| `isWordLike` 词性标记布尔属性字段 | 仅在 word 粒度切分元素上出现的词性标记 | 区分词与空白标点；数字和英文小数也为 true；中文按词典切词，句子和字素粒度无此字段 |
| `segments.containing(index)` 定位方法 | 在 Segments 结果对象上按 UTF-16 偏移找回所在片段 | 代理对中间位置也返回完整字素簇；负数与大于等于总长度的索引返回 undefined 而不抛错 |

## 富文本编辑器的光标选区与截断保护

设想你在做一个支持 emoji、多语言注释和代码片段的网页评论编辑器，产品提出三个看起来很简单的需求：输入框最多允许输入 500 个「字符」、按 Backspace 每次删掉用户看到的完整一个字符、双击文本时选中一个完整单词，以及用户搜索 `'cafe'` 时能把带重音的 `'café'` 也过滤出来。如果团队直接用 JavaScript 原生字符串能力实现，这四个需求会连环翻车：`str.length` 把 `'👍🏽'` 算成 4 个字符导致用户没打几个表情就到上限；`str.slice(0, -1)` 会把 `'👨‍👩‍👧'` 截出半个序列或留下悬空连接符；按空格 `split` 双击选词在中文整句里会一次选中整段话；用 `indexOf` 搜 `'cafe'` 完全匹配不到 `'café'`。

用 `Intl.Collator` 与 `Intl.Segmenter` 重构这套逻辑时，各需求有明确的对应模块。搜索过滤用 `new Intl.Collator('en-US', { usage: 'search', sensitivity: 'base' })` 或在匹配时借助 `sensitivity: 'base'` 把重音与大小写差异压平（注意 `base` 档仍区分标点，若业务连标点都要忽略需显式加 `ignorePunctuation: true`）；文件列表或版本号排序用 `numeric: true` 的 Collator，并把比较函数 `collator.compare` 直接传给 `.sort`，不需要再手写闭包绑定 `this`。

编辑器里的限长、退格和光标定位则统一围绕 `granularity: 'grapheme'` 的字素簇数组展开：限长 N 个字符时把 `segment(str)` 的迭代结果展开成数组，取前 N 个元素的 `segment` 属性拼接回来；删除上一个字符时去掉数组最后一个元素再拼接，绝不直接对原字符串做按码元或按码点的截取。处理鼠标点击或光标位置时记住一个易错点：光标索引 `selectionStart` 与 `.containing(index)` 参数使用同一套 UTF-16 码元坐标，从 `segs.containing(pos)` 拿回完整片段后要用它返回的 `index` 和 `segment.length` 做 `slice` 或 `setSelectionRange`，而不能拿「第几个 segment」的数组下标去当字符偏移。同时 `.containing(pos)` 在文本最末尾或负偏移处返回 `undefined`，代码里必须先判空再读属性；双击选词用 `word` 粒度的 `.containing` 时还要检查 `isWordLike` 是否为 `true`，避免用户点在空格或逗号上却触发单词高亮。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
const runSafe = (fn) => {
  try {
    return [Boolean(fn()), ''];
  } catch (e) {
    return [false, String(e && e.stack ? e.stack : e).split('\n').slice(0, 4).join(' | ')];
  }
};
const arrEq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const checkDefaultSortVsCollator = () => {
  const def1 = ['Z', 'a', "\u00e1"].slice().sort();
  const enSort = ['Z', 'a', "\u00e1"].slice().sort(new Intl.Collator('en-US').compare);
  const def2 = ['b', 'B', 'a', 'A'].slice().sort();
  return arrEq(def1, ['Z', 'a', "\u00e1"]) && arrEq(enSort, ['a', "\u00e1", 'Z']) && arrEq(def2, ['A', 'B', 'a', 'b']) && typeof new Intl.Collator('en-US').compare === 'function';
};

const checkNumericSortFilenameOrder = () => {
  const names = ['file10', 'file2', 'File1', 'file1'];
  const defS = names.slice().sort().join(',');
  const numS = names.slice().sort(new Intl.Collator('en-US', { numeric: true }).compare).join(',');
  const cb = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
  const numOnlyOrder = ['v2', 'v10', 'v1'].sort(new Intl.Collator('en-US', { numeric: true }).compare).join(',');
  return defS === 'File1,file1,file10,file2' && numS === 'file1,File1,file2,file10' && cb.compare('file1', 'File1') === 0 && numOnlyOrder === 'v1,v2,v10';
};

const checkCompareBoundAndSignContract = () => {
  const c = new Intl.Collator('en-US', { numeric: true });
  const cmp = c.compare;
  const sorted = ['x10', 'x2'].sort(cmp);
  return typeof cmp === 'function' && cmp('a10', 'a2') > 0 && cmp('a2', 'a10') < 0 && cmp('same', 'same') === 0 && typeof cmp('a', 'b') === 'number' && arrEq(sorted, ['x2', 'x10']);
};

const checkSensitivityBaseAccentMatrix = () => {
  const cb = new Intl.Collator('en-US', { sensitivity: 'base' });
  const ca = new Intl.Collator('en-US', { sensitivity: 'accent' });
  const cbu = new Intl.Collator('en-US', { sensitivity: 'base', caseFirst: 'upper' });
  const baseOk = cb.compare('a', 'A') === 0 && cb.compare('a', "\u00e1") === 0 && cb.compare('A', "\u00e1") === 0 && cb.compare('cafe', "caf\u00e9") === 0;
  const accOk = ca.compare('a', 'A') === 0 && Math.sign(ca.compare('a', "\u00e1")) === -1 && Math.sign(ca.compare('A', "\u00e1")) === -1;
  return baseOk && accOk && cbu.compare('a', 'A') === 0;
};

const checkSensitivityCaseVariantMatrix = () => {
  const cc = new Intl.Collator('en-US', { sensitivity: 'case' });
  const cv = new Intl.Collator('en-US', { sensitivity: 'variant' });
  const cd = new Intl.Collator('en-US');
  const cu = new Intl.Collator('en-US', { sensitivity: 'case', caseFirst: 'upper' });
  const caseOk = Math.sign(cc.compare('a', 'A')) === -1 && cc.compare('a', "\u00e1") === 0 && Math.sign(cc.compare('A', "\u00e1")) === 1;
  const varOk = Math.sign(cv.compare('a', 'A')) === -1 && Math.sign(cv.compare('a', "\u00e1")) === -1 && Math.sign(cv.compare('A', "\u00e1")) === -1 && cv.compare('a', 'a') === 0;
  const defOk = cd.resolvedOptions().sensitivity === 'variant' && cd.compare('a', 'A') !== 0 && cd.compare('a', "\u00e1") !== 0;
  return caseOk && varOk && defOk && Math.sign(cu.compare('a', 'A')) === 1;
};

const checkCaseFirstAndResolvedOptions = () => {
  const cu = new Intl.Collator('en-US', { sensitivity: 'case', caseFirst: 'upper' });
  const cl = new Intl.Collator('en-US', { sensitivity: 'case', caseFirst: 'lower' });
  const r = new Intl.Collator('en-US').resolvedOptions();
  const rs = new Intl.Collator('en-US', { usage: 'search', sensitivity: 'base' }).resolvedOptions();
  const r1 = ['a', 'A', 'b', 'B'].sort(cu.compare).join(',');
  const r2 = ['a', 'A', 'b', 'B'].sort(cl.compare).join(',');
  const shapeOk = r.caseFirst === 'false' && typeof r.caseFirst === 'string' && r.usage === 'sort' && r.sensitivity === 'variant' && r.numeric === false && typeof r.numeric === 'boolean' && r.ignorePunctuation === false && r.collation === 'default' && r.locale === 'en-US';
  return r1 === 'A,a,B,b' && r2 === 'a,A,b,B' && shapeOk && rs.usage === 'search' && rs.sensitivity === 'base';
};

const checkChinesePinyinVsStrokeCollation = () => {
  const w4 = ["\u5f20", "\u674e", "\u738b", "\u9648"];
  const w5 = ["\u4e01", "\u738b", "\u674e", "\u5f20", "\u9648"];
  const cZh = new Intl.Collator('zh-CN');
  const cPy = new Intl.Collator('zh-CN-u-co-pinyin');
  const cSt = new Intl.Collator('zh-CN-u-co-stroke');
  const cTw = new Intl.Collator('zh-TW');
  const d4 = w4.slice().sort(cZh.compare).join('');
  const p4 = w4.slice().sort(cPy.compare).join('');
  const p5 = w5.slice().sort(cPy.compare).join('');
  const s5 = w5.slice().sort(cSt.compare).join('');
  const t5 = w5.slice().sort(cTw.compare).join('');
  const exp4 = "\u9648\u674e\u738b\u5f20";
  const expP5 = "\u9648\u4e01\u674e\u738b\u5f20";
  const expS5 = "\u4e01\u738b\u5f20\u674e\u9648";
  return d4 === exp4 && p4 === exp4 && d4 === p4 && p5 === expP5 && s5 === expS5 && p5 !== s5 && t5 === s5
    && cZh.resolvedOptions().collation === 'pinyin' && cSt.resolvedOptions().collation === 'stroke' && cTw.resolvedOptions().collation === 'stroke';
};

const checkGraphemeCountVsLengthSpread = () => {
  const seg = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
  const fam = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}';
  const th = '\u{1F44D}\u{1F3FD}';
  const comb = 'e\u0301';
  const nfc = comb.normalize('NFC');
  const count = (s) => [...seg.segment(s)].length;
  return seg.resolvedOptions().granularity === 'grapheme'
    && fam.length === 8 && [...fam].length === 5 && count(fam) === 1
    && th.length === 4 && [...th].length === 2 && count(th) === 1
    && comb.length === 2 && [...comb].length === 2 && count(comb) === 1
    && nfc === '\u00e9' && nfc.length === 1 && count(nfc) === 1
    && count('abc') === 3;
};

const checkSegmentsShapeAndUtf16Index = () => {
  const s = '\u{1F600}ab';
  const seg = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
  const segsObj = seg.segment(s);
  const arr1 = [...segsObj];
  const arr2 = [];
  for (const it of segsObj) arr2.push(it.segment);
  const keysOk = Object.keys(arr1[0]).sort().join(',') === 'index,input,segment' && !('isWordLike' in arr1[0]);
  const sliceOk = arr1.every((it) => s.slice(it.index, it.index + it.segment.length) === it.segment && it.input === s);
  const joinedOk = arr1.map((it) => it.segment).join('') === s;
  return Array.isArray(segsObj) === false && typeof segsObj[Symbol.iterator] === 'function'
    && arr1.length === 3 && arr2.join(',') === '\u{1F600},a,b' && keysOk && sliceOk && joinedOk
    && arr1.map((it) => it.index).join(',') === '0,2,3'
    && arr1.map((it) => it.segment.length).join(',') === '2,1,1';
};

const checkContainingLookupAndBoundaries = () => {
  const s = '\u{1F600}ab';
  const segG = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
  const segs = segG.segment(s);
  if (segG.containing !== undefined || typeof segs.containing !== 'function') return false;
  let typeErr = false;
  try { segG.containing(0); } catch (e) { typeErr = e instanceof TypeError; }
  if (!typeErr) return false;
  const c0 = segs.containing(0), c1 = segs.containing(1), c2 = segs.containing(2), c3 = segs.containing(3);
  const coreOk = c0.index === 0 && c0.segment === '\u{1F600}' && c1.index === 0 && c1.segment.length === 2 && c2.index === 2 && c2.segment === 'a' && c3.index === 3 && c3.segment === 'b';
  const boundsOk = segs.containing(4) === undefined && segs.containing(5) === undefined && segs.containing(-1) === undefined;
  const wObj = new Intl.Segmenter('en-US', { granularity: 'word' }).segment('hello world');
  const wOk = wObj.containing(7).segment === 'world' && wObj.containing(7).isWordLike === true && wObj.containing(5).segment === ' ' && wObj.containing(5).isWordLike === false;
  return coreOk && boundsOk && wOk;
};

const checks = [
  ['default_sort_vs_collator_basic', checkDefaultSortVsCollator],
  ['numeric_sort_filename_order', checkNumericSortFilenameOrder],
  ['compare_bound_and_sign_contract', checkCompareBoundAndSignContract],
  ['sensitivity_base_accent_matrix', checkSensitivityBaseAccentMatrix],
  ['sensitivity_case_variant_matrix', checkSensitivityCaseVariantMatrix],
  ['case_first_and_resolved_options', checkCaseFirstAndResolvedOptions],
  ['chinese_pinyin_vs_stroke_collation', checkChinesePinyinVsStrokeCollation],
  ['grapheme_count_vs_length_spread', checkGraphemeCountVsLengthSpread],
  ['segments_shape_and_utf16_index', checkSegmentsShapeAndUtf16Index],
  ['containing_lookup_and_boundaries', checkContainingLookupAndBoundaries],
];
const results = [];
const failures = [];
for (const [key, fn] of checks) {
  const [ok, detail] = runSafe(fn);
  results.push([key, ok]);
  if (!ok) failures.push(key + ': ' + detail);
}
if (results.length !== 10 || !results.every(([k, v]) => /^[a-z][a-z0-9_]*$/.test(k) && v === true)) {
  for (const f of failures) process.stderr.write(f + '\n');
  process.exit(1);
}
for (const [k] of results) process.stdout.write(k + '=true\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_sort_vs_collator_basic=true
numeric_sort_filename_order=true
compare_bound_and_sign_contract=true
sensitivity_base_accent_matrix=true
sensitivity_case_variant_matrix=true
case_first_and_resolved_options=true
chinese_pinyin_vs_stroke_collation=true
grapheme_count_vs_length_spread=true
segments_shape_and_utf16_index=true
containing_lookup_and_boundaries=true
```

![Node Intl 实战：Collator 排序与 Segmenter 切分坑 终端实测输出截图](/images/node-intl-collator-segmenter-grapheme-word-output.png)

先解释为什么浏览器和 Node 里排序不能直接用 `.sort()`。`default_sort_vs_collator_basic=true` 验证 `['Z', 'a', 'ä']` 走原生 `sort()` 得到 `Z,a,ä`，因为原生排序按 UTF-16 码元数值比较（`Z` 码位 90、`a` 是 97、`ä` 是 228）；换用 `Intl.Collator('en-US')` 的 `compare` 后排序变成 `a,ä,Z`——`a` 和 `ä` 同属字母 `a` 的变体组排在 `Z` 所在字母前面，这才是英语使用者预期的字母表顺序。纯大小写排序 `['b', 'B', 'a', 'A']` 原生结果也是大写全部在前得到 `A,B,a,b`。`numeric_sort_filename_order=true` 展示文件名排序：`['file10', 'file2', 'File1', 'file1']` 原生排为 `File1,file1,file10,file2`（大写 `F` 最小所以 `File1` 第一，逐字符比到 `1` 小于 `2` 所以 `file10` 在 `file2` 前），加 `numeric: true` 后排成 `file1,File1,file2,file10`（数字块按 1、2、10 数值比较，同时默认 `sensitivity` 是 `variant` 所以 `file1` 与 `File1` 仍分先后）。脚本还验证开启 `numeric` 同时把 `sensitivity` 设为 `base` 时，`compare` 比较 `file1` 和 `File1` 返回严格 `0`，以及纯版本串 `v2`、`v10`、`v1` 排成 `v1,v2,v10`。`compare_bound_and_sign_contract=true` 确认 ECMA-402 规范把 `Collator.prototype.compare` 的 getter 设计为返回已绑定函数：直接把它从实例上取出来存进常量 `cmp` 再调用不会丢 `this` 报 `TypeError`，直接传给 `.sort(cmp)` 就正确工作；返回值类型是 `number`，跨实现只承诺负、零、正的符号语义，所以脚本断言用 `> 0`、`< 0`、`=== 0` 而不是死抠精确返回 `-1` 或 `1`。

四档 `sensitivity` 是 Collator 最容易记反的一张表，两组脚本矩阵把符号全部钉死。`sensitivity_base_accent_matrix=true` 显示 `base` 档下 `compare('a', 'A')`、`compare('a', 'á')`、`compare('A', 'á')` 三个结果全为 `0`，甚至连 `'cafe'` 和 `'café'` 比较结果也是 `0`，说明 `base` 同时忽略大小写与重音符号，适合搜索模糊匹配；而 `accent` 档下 `compare('a', 'A')` 是 `0`（忽略大小写），但 `a` 与 `á`、`A` 与 `á` 的 `Math.sign` 比较符号都是 `-1`（严格区分重音并排在无重音字母前）。脚本还验证了在 `sensitivity: 'base'` 时传 `caseFirst: 'upper'` 对 `compare('a', 'A')` 毫无影响，返回值依然为 `0`，因为基础比较层根本没给大小写分配权重。`sensitivity_case_variant_matrix=true` 补齐另外两档：`case` 档下 `a` 对 `A` 符号为 `-1`（区分大小写，且在 `en-US` 默认 `caseFirst` 为字符串 `'false'` 时小写排在大写前），而 `a` 对 `á` 比较结果为 `0`（忽略重音！），`A` 对 `á` 符号为 `1`；给 `case` 档配上 `caseFirst: 'upper'` 后 `a` 对 `A` 的符号立刻翻成 `1`。`variant` 档（也是未传 `sensitivity` 时的默认档）两两符号全为 `-1` 全部区分，自己与自己比为 `0`；默认构造的 Collator 读 `resolvedOptions().sensitivity` 也是 `variant`。记口诀：名字里有 accent 的那档只看重音（不管大小写），名字里有 case 的那档只看大小写（不管 accent 重音），variant 全看，base 全不看。

`case_first_and_resolved_options=true` 除了验证 `case` 档下 `caseFirst: 'upper'` 把 `['a','A','b','B']` 排成 `A,a,B,b`、`'lower'` 排成 `a,A,b,B` 之外，更重要的是揭露了一个纯 JavaScript 坑：`resolvedOptions()` 返回对象里的 `caseFirst` 字段在默认值时是字符串 `'false'` 而不是布尔 `false`（`typeof` 实测为 `string`）。如果写 `if (opts.caseFirst)` 判断用户是否指定了大小写优先，非空字符串 `'false'` 在 JS 里是真值会导致逻辑误判，应该显式与字符串 `'upper'` 或 `'lower'` 比较。该实测默认配置快照还确认 `locale` 为 `'en-US'`、`usage` 为 `'sort'`、`numeric` 为布尔 `false`、`ignorePunctuation` 为布尔 `false`、`collation` 为 `'default'`；当构造参数传 `usage: 'search'` 时 `resolvedOptions().usage` 变为 `'search'`，`sensitivity` 按传入的 `'base'` 生效。

基础最后四项覆盖中文排序与 `Segmenter` 字素切分的核心结构。`chinese_pinyin_vs_stroke_collation=true` 显示四个字数组在 `'zh-CN'` 默认 Collator 与 `'zh-CN-u-co-pinyin'` 下排序完全相同，结果都是按拼音首字母 C、L、W、Z 排列的「陈李王张」，`zh-CN` 默认 `resolvedOptions().collation` 实测就是 `'pinyin'`；换成五字数组后拼音排序是「陈丁李王张」，而 `'zh-CN-u-co-stroke'` 笔画排序是「丁王张李陈」，两者明确不同且笔画配置解析出的 `collation` 是 `'stroke'`。特别值得注意的是 `'zh-TW'` 默认构造的 Collator 对这五个字的排序结果也是「丁王张李陈」且 `collation` 解析为 `'stroke'`——繁体中文默认并不走拼音，跨地区代码里务必显式选 locale 和 collation。`grapheme_count_vs_length_spread=true` 用三组典型字符串展示了三种「字符长度」的巨大鸿沟：家庭 emoji（三人加两个连接符）的 JS `.length` 是 `8`、码点展开长度是 `5`、而 `grapheme` 字素簇切分数只有 `1`；带肤色修饰符的点赞 emoji `.length` 是 `4`（修饰符也在补充平面占 2 个 UTF-16 码元）、码点数为 `2`、字素簇仍是 `1`；未规范化的 `e` 加组合重音符 `.length` 为 `2`、码点数 `2`、字素簇 `1`，对它做 NFC 规范化后 `.length` 缩成 `1`，但字素簇数依然是 `1`。这解释了为什么 `.length` 和码点 spread 都不能可靠地当「用户看到的字符数」。`segments_shape_and_utf16_index=true` 验证 `segment(str)` 返回值不是数组（`Array.isArray` 为 `false`）但实现了迭代器接口（`Symbol.iterator` 类型为 `function`），展开和 `for...of` 都能拿到元素；字素簇元素键恰好是 `index`、`input`、`segment` 三个，不含 `isWordLike` 属性，且每个 `input` 都指向原输入字符串。对 `😀ab` 切出的三段 `index` 精确是 `0,2,3`（emoji 后字符 `'a'` 的偏移是 `2` 而不是数组下标 `1`），各段长度依次是 `2,1,1`，每段都满足用原串按 `index` 与段长 `slice` 切回自己且顺序拼接等于原串。`containing_lookup_and_boundaries=true` 确认 `containing` 属于 `Segments` 对象而不属于 Segmenter 实例（`segG.containing` 为 `undefined`，直接调用抛 `TypeError`）；对 `😀ab` 的 `Segments` 调 `.containing(0)` 和 `.containing(1)`（代理对中间的第二个码元位置）都返回完整的 `index` 为 `0`、长度 `2` 的 emoji 片段，`.containing(2)` 和 `.containing(3)` 分别返回 `'a'` 与 `'b'`，而负数 `-1` 或等于/超出总长度的 `4`、`5` 都安静返回 `undefined`；`word` 粒度的 `Segments` 同样支持 `.containing`，点中 `'hello world'` 偏移 7 返回 `'world'` 且 `isWordLike` 为 `true`，点中偏移 5 的空格返回空格片段且 `isWordLike` 为 `false`。

## 常见报错与排查对照

`Intl` API 常见故障一是同步抛 `RangeError` 或 `TypeError`，二是排序或切分结果静默偏离预期。下表按本机实测汇总八类现象、原因与处理办法，覆盖参数误配、中文 collation 选择、字素截断与光标定位边界。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: segG.containing is not a function | 把 containing 方法直接挂在 Intl.Segmenter 实例上调用而非 segment() 的结果上 | 先调用 const segs = segmenter.segment(str)，再调用 segs.containing(index) |
| 调用 containing 后读取 segment 抛空值错误 | 光标在文本最末尾（index 等于字符串长度）或负偏移时 containing 返回 undefined | 使用前先判断结果是否 undefined；光标在末尾时按需单独处理或检查 index 边界 |
| 排序结果是 File1 在前或 file10 在 file2 前 | 误用默认 Array.sort 按 UTF-16 码元排序或忘了开 numeric 数字比较 | 用 Intl.Collator 指定 locale 并开 numeric: true 排序文件名与版本号 |
| 搜索 cafe 匹配不到 café | 用了默认 variant 敏感度或 indexOf 做精确子串查找 | 搜索场景使用 sensitivity 为 base 的 Collator 或按规范化文本比较 |
| if (opts.caseFirst) 分支总进入 | resolvedOptions 返回的 caseFirst 默认值是字符串 false 而非布尔 false | 显式判断 caseFirst 是否等于字符串 upper 或 lower，不做真值判断 |
| 背反 accent 与 case 两档导致搜索误过滤 | 误以为 accent 只管大小写或 case 只管重音 | 记住 accent 看音标不看大小写、case 看大小写不看音标，按四档矩阵核对 |
| 按 str.slice(0, -1) 删字符后出现乱码方块 | 直接按 UTF-16 码元截断切碎了代理对或 ZWJ 字素序列 | 用 grapheme 粒度 Segmenter 切分后删除数组最后一个元素再拼接 |
| 中文排序结果在不同机器上不一致 | 构造 Collator 或 Segmenter 时不传 locale 而使用了运行环境的默认语言区域 | 显式传 zh-CN、zh-TW 或 en-US 等确定的 locale，必要时加 collation 扩展 |

## 分词粒度无损还原与 emoji 安全编辑

进阶脚本深入 `word` 与 `sentence` 粒度的输出细节、跨粒度「连续无重叠平铺」不变量与 `.containing` 的 WebIDL 整数转换行为；用对比实验证明朴素 `slice` 对代理对和 ZWJ 序列的破坏以及按字素簇数组编辑的安全性；同时验证 `ignorePunctuation` 标点忽略开关、非法选项抛 `RangeError` 的边界、中文多音字与地区排序差异，以及 Segmenter 实例多次复用时的数据隔离。

```javascript
const runSafe = (fn) => {
  try {
    return [Boolean(fn()), ''];
  } catch (e) {
    return [false, String(e && e.stack ? e.stack : e).split('\n').slice(0, 4).join(' | ')];
  }
};
const arrEq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const checkWordEnSegmentsAndFlags = () => {
  const seg = new Intl.Segmenter('en-US', { granularity: 'word' });
  const items = [...seg.segment('Hello, world! 123')];
  const segs = items.map((it) => it.segment);
  const flags = items.map((it) => it.isWordLike);
  const keysOk = items.every((it) => Object.keys(it).sort().join(',') === 'index,input,isWordLike,segment' && 'isWordLike' in it && typeof it.isWordLike === 'boolean');
  const filtered = items.filter((it) => it.isWordLike).map((it) => it.segment).join(',');
  return arrEq(segs, ['Hello', ',', ' ', 'world', '!', ' ', '123'])
    && arrEq(flags, [true, false, false, true, false, false, true])
    && keysOk && filtered === 'Hello,world,123' && seg.resolvedOptions().granularity === 'word';
};

const checkWordZhDictionaryAndPunctuation = () => {
  const s = "\u4f60\u597d\uff0c\u4e16\u754c\uff01";
  const seg = new Intl.Segmenter('zh-CN', { granularity: 'word' });
  const items = [...seg.segment(s)];
  const segs = items.map((it) => it.segment);
  const flags = items.map((it) => it.isWordLike);
  const idx = items.map((it) => it.index).join(',');
  const words = items.filter((it) => it.isWordLike).map((it) => it.segment);
  const sliceOk = items.every((it) => s.slice(it.index, it.index + it.segment.length) === it.segment && it.input === s);
  return arrEq(segs, ["\u4f60\u597d", "\uff0c", "\u4e16\u754c", "\uff01"])
    && arrEq(flags, [true, false, true, false]) && idx === '0,2,3,5'
    && arrEq(words, ["\u4f60\u597d", "\u4e16\u754c"]) && sliceOk;
};

const checkLosslessContiguousTilingAllGranularities = () => {
  const samples = [
    ['en-US', 'Hello,  world! 123'],
    ['zh-CN', "\u7b2c\u4e00\u53e5\u5b8c\u6210\u4e86\u3002\u7b2c\u4e8c\u53e5\u5462\uff1f\u7b2c\u4e09\u53e5\u597d\uff01"],
    ['zh-CN', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} ab e\u0301, x'],
  ];
  const grans = ['grapheme', 'word', 'sentence'];
  for (const [loc, text] of samples) {
    for (const g of grans) {
      const seg = new Intl.Segmenter(loc, { granularity: g });
      const items = [...seg.segment(text)];
      if (items.length === 0) return false;
      let cursor = 0;
      for (const it of items) {
        if (it.index !== cursor) return false;
        if (text.slice(it.index, it.index + it.segment.length) !== it.segment) return false;
        cursor += it.segment.length;
      }
      if (cursor !== text.length || items.map((it) => it.segment).join('') !== text) return false;
    }
  }
  const wAll = [...new Intl.Segmenter('en-US', { granularity: 'word' }).segment('Hello, world')];
  const filteredOnly = wAll.filter((it) => it.isWordLike).map((it) => it.segment).join('');
  return filteredOnly === 'Helloworld' && filteredOnly.length < 'Hello, world'.length;
};

const checkSentenceGranularityAndNoWordFlag = () => {
  const seg = new Intl.Segmenter('zh-CN', { granularity: 'sentence' });
  const text = "\u7b2c\u4e00\u53e5\u5b8c\u6210\u4e86\u3002\u7b2c\u4e8c\u53e5\u5462\uff1f\u7b2c\u4e09\u53e5\u597d\uff01";
  const items = [...seg.segment(text)];
  const segs = items.map((it) => it.segment);
  const noFlag = items.every((it) => !('isWordLike' in it) && Object.keys(it).sort().join(',') === 'index,input,segment');
  const enText = 'First one. Second two! Third?';
  const enItems = [...new Intl.Segmenter('en-US', { granularity: 'sentence' }).segment(enText)];
  const enTrimOk = enItems.length === 3 && enItems.map((it) => it.segment.trim()).join('|') === 'First one.|Second two!|Third?';
  return arrEq(segs, ["\u7b2c\u4e00\u53e5\u5b8c\u6210\u4e86\u3002", "\u7b2c\u4e8c\u53e5\u5462\uff1f", "\u7b2c\u4e09\u53e5\u597d\uff01"]) && noFlag
    && segs.join('') === text && seg.resolvedOptions().granularity === 'sentence' && enTrimOk;
};

const checkContainingWebidlCoercionAndWordBounds = () => {
  const s = '\u{1F600}ab';
  const segs = new Intl.Segmenter('en-US', { granularity: 'grapheme' }).segment(s);
  const co1 = segs.containing(1.7);
  const co2 = segs.containing(NaN);
  const co3 = segs.containing('2');
  const wText = 'hello world';
  const wSegs = new Intl.Segmenter('en-US', { granularity: 'word' }).segment(wText);
  const w10 = wSegs.containing(10);
  return co1.index === 0 && co1.segment === '\u{1F600}' && co2.index === 0 && co3.index === 2 && co3.segment === 'a'
    && w10.segment === 'world' && w10.index === 6 && w10.isWordLike === true && w10.input === wText
    && wSegs.containing(11) === undefined && wSegs.containing(-2) === undefined;
};

const takeGraphemes = (seg, str, n) => [...seg.segment(str)].slice(0, n).map((it) => it.segment).join('');
const dropLastGrapheme = (seg, str) => {
  const arr = [...seg.segment(str)];
  return arr.slice(0, Math.max(0, arr.length - 1)).map((it) => it.segment).join('');
};

const checkGraphemeSafeEditingVsNaiveSlice = () => {
  const seg = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
  const s = '\u{1F600}ab';
  const naiveHalf = s.slice(0, 1);
  const halfIsHighSurrogate = naiveHalf.length === 1 && naiveHalf.charCodeAt(0) >= 0xD800 && naiveHalf.charCodeAt(0) <= 0xDBFF;
  const fam = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}';
  const naiveCutEndsWithZwj = fam.slice(0, 3).charCodeAt(2) === 0x200D;
  const safeOne = takeGraphemes(seg, fam + 'ab', 1);
  const complex = '\u{1F600}\u{1F44D}\u{1F3FD}e\u0301';
  const dropped = dropLastGrapheme(seg, complex);
  const droppedCount = [...seg.segment(dropped)].length;
  return halfIsHighSurrogate && naiveCutEndsWithZwj && safeOne === fam && safeOne.length === 8
    && dropped === '\u{1F600}\u{1F44D}\u{1F3FD}' && droppedCount === 2
    && takeGraphemes(seg, complex, 2) === dropped && takeGraphemes(seg, complex, 3) === complex;
};

const checkIgnorePunctuationAndInvalidOptionErrors = () => {
  const cd = new Intl.Collator('en-US');
  const ci = new Intl.Collator('en-US', { ignorePunctuation: true });
  const ignOk = Math.sign(cd.compare('hello-world', 'helloworld')) === -1 && ci.compare('hello-world', 'helloworld') === 0
    && cd.compare('a,b', 'ab') !== 0 && ci.compare('a,b', 'ab') === 0
    && cd.resolvedOptions().ignorePunctuation === false && ci.resolvedOptions().ignorePunctuation === true;
  const errs = [
    () => new Intl.Collator('en_US'),
    () => new Intl.Collator('en-US', { sensitivity: 'bad_level' }),
    () => new Intl.Segmenter('en_US', { granularity: 'word' }),
    () => new Intl.Segmenter('en-US', { granularity: 'char' }),
  ].every((fn) => {
    try { fn(); return false; } catch (e) { return e instanceof RangeError; }
  });
  return ignOk && errs;
};

const checkZhPolyphonicAndCodepointVsCollation = () => {
  const arr3 = ["\u957f", "\u5f20", "\u5e38"];
  const cZh = new Intl.Collator('zh-CN');
  const sorted3 = arr3.slice().sort(cZh.compare).map((ch) => ch.codePointAt(0).toString(16)).join(',');
  const w2 = ["\u4e01", "\u9648"];
  const codepointOrder = w2.slice().sort().join('');
  const pinyinOrder = w2.slice().sort(cZh.compare).join('');
  const w5 = ["\u4e01", "\u738b", "\u674e", "\u5f20", "\u9648"];
  const zhOrder = w5.slice().sort(cZh.compare).join('');
  const twOrder = w5.slice().sort(new Intl.Collator('zh-TW').compare).join('');
  return sorted3 === '5e38,5f20,957f' && codepointOrder !== pinyinOrder
    && codepointOrder === "\u4e01\u9648" && pinyinOrder === "\u9648\u4e01"
    && zhOrder !== twOrder;
};

const checkWordLikeNumbersAcrossSegments = () => {
  const seg = new Intl.Segmenter('en-US', { granularity: 'word' });
  const items = [...seg.segment('abc 42 7.5')];
  const desc = items.map((it) => `${it.segment}(${it.isWordLike})`).join('|');
  const allNonSpaceDigitsWordLike = items.filter((it) => it.segment.trim().length > 0).every((it) => it.isWordLike === true);
  return desc === 'abc(true)| (false)|42(true)| (false)|7.5(true)' && allNonSpaceDigitsWordLike;
};

const checkSegmenterReuseAndResolvedLocales = () => {
  const segW = new Intl.Segmenter('en-US', { granularity: 'word' });
  const s1 = 'alpha beta';
  const arr1 = [...segW.segment(s1)];
  const s2 = 'gamma delta epsilon';
  const arr2 = [...segW.segment(s2)];
  const r1 = new Intl.Segmenter('en-US', { granularity: 'word' }).resolvedOptions();
  const r2 = new Intl.Segmenter('zh-CN', { granularity: 'word' }).resolvedOptions();
  const r3 = new Intl.Segmenter('en', { granularity: 'grapheme' }).resolvedOptions();
  const stable = arr1.length === 3 && arr1.every((it) => it.input === s1) && arr2.length === 5 && arr2.every((it) => it.input === s2);
  return stable && r1.locale === 'en-US' && r2.locale === 'zh-CN' && r3.locale === 'en' && r1.granularity === 'word' && r3.granularity === 'grapheme';
};

const checks = [
  ['word_en_segments_and_flags', checkWordEnSegmentsAndFlags],
  ['word_zh_dictionary_and_punctuation', checkWordZhDictionaryAndPunctuation],
  ['lossless_contiguous_tiling_all_granularities', checkLosslessContiguousTilingAllGranularities],
  ['sentence_granularity_and_no_word_flag', checkSentenceGranularityAndNoWordFlag],
  ['containing_webidl_coercion_and_word_bounds', checkContainingWebidlCoercionAndWordBounds],
  ['grapheme_safe_editing_vs_naive_slice', checkGraphemeSafeEditingVsNaiveSlice],
  ['ignore_punctuation_and_invalid_option_errors', checkIgnorePunctuationAndInvalidOptionErrors],
  ['zh_polyphonic_and_codepoint_vs_collation', checkZhPolyphonicAndCodepointVsCollation],
  ['word_like_numbers_across_segments', checkWordLikeNumbersAcrossSegments],
  ['segmenter_reuse_and_resolved_locales', checkSegmenterReuseAndResolvedLocales],
];
const results = [];
const failures = [];
for (const [key, fn] of checks) {
  const [ok, detail] = runSafe(fn);
  results.push([key, ok]);
  if (!ok) failures.push(key + ': ' + detail);
}
if (results.length !== 10 || !results.every(([k, v]) => /^[a-z][a-z0-9_]*$/.test(k) && v === true)) {
  for (const f of failures) process.stderr.write(f + '\n');
  process.exit(1);
}
for (const [k] of results) process.stdout.write(k + '=true\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
word_en_segments_and_flags=true
word_zh_dictionary_and_punctuation=true
lossless_contiguous_tiling_all_granularities=true
sentence_granularity_and_no_word_flag=true
containing_webidl_coercion_and_word_bounds=true
grapheme_safe_editing_vs_naive_slice=true
ignore_punctuation_and_invalid_option_errors=true
zh_polyphonic_and_codepoint_vs_collation=true
word_like_numbers_across_segments=true
segmenter_reuse_and_resolved_locales=true
```

先看 `word` 粒度的词与标点混合产出。`word_en_segments_and_flags=true` 用 `'en-US'` 词粒度切分 `'Hello, world! 123'` 得到 `7` 个片段，依次是 `Hello`、逗号、空格、`world`、感叹号、空格和 `123`，对应的 `isWordLike` 数组精确为 `[true, false, false, true, false, false, true]`——空格和标点一样被切成了独立片段产出而不是被吞掉，数字 `'123'` 的 `isWordLike` 也是 `true`。每个 `word` 元素键排序后恰好是 `index,input,isWordLike,segment` 四个键，`isWordLike` 类型为布尔值；只过滤 `isWordLike` 的片段拼起来得到 `Hello,world,123`，只拿词做关键词统计很方便，但拿去渲染原文就会弄丢空格和标点。中文分词在 `word_zh_dictionary_and_punctuation=true` 中展示 ICU 词典能力：`'zh-CN'` 对「你好，世界！」切出恰好 `4` 段，依次是「你好」（`true`）、全角逗号（`false`）、「世界」（`true`）、全角叹号（`false`），中文词组没有被拆成单个汉字，起止 `index` 精确为 `0,2,3,5`，过滤词性后的词列表就是「你好」和「世界」，且每段都可用 `slice` 无损切回。`lossless_contiguous_tiling_all_granularities=true` 把三种粒度下最重要的安全性质验证成精确不变量：对英文带连续空格与数字的句子、中文多句文本，以及包含家庭 emoji、拉丁字母与组合重音的混合串，分别用 `grapheme`、`word`、`sentence` 三种 Segmenter 切分，每一组片段都严格满足「连续无重叠平铺」——第一段 `index` 为 `0`，之后每一段的 `index` 恰好等于上一段 `index` 加上上一段 `segment.length`（游标严格按 UTF-16 码元长度步进，无间隙也无重叠），且每段 `text.slice(index, index + segment.length)` 都等于 `segment` 自身，最后累加偏移等于 `text.length`、顺序拼接所有 `segment` 与原文 100% 相等。作为反面对照，把 `'Hello, world'` 的 `word` 片段只保留 `isWordLike` 后拼成了 `Helloworld`，长度比原文短；所以写语法高亮器或 DOM 增量渲染时必须遍历全部片段（包括 `isWordLike` 为 `false` 的空白标点）才能完整保留用户的空格与换行。

`sentence_granularity_and_no_word_flag=true` 验证 `'zh-CN'` 的 `sentence` 粒度：对「第一句完成了。第二句呢？第三句好！」切出正好 `3` 个片段，分别是完整的 `第一句完成了。`、`第二句呢？`、`第三句好！`，句末终止标点保留在所属句子内部而不是单独切成段，顺序拼接严格等于原文；同时每个句子元素也只有 `index`、`input`、`segment` 三个键而不含 `isWordLike`（说明 `isWordLike` 是 `word` 粒度专属字段），`resolvedOptions().granularity` 返回 `'sentence'`。英文多句测试里三段 trim 后的文本也依次等于预期三句（英文句子间空格在段首段尾归属由 ICU 边界规则决定，因此脚本用 trim 后文本做精确匹配而不凭空假设空格归属）。`containing_webidl_coercion_and_word_bounds=true` 补上了两个边界细节：一是 `containing` 的参数按 WebIDL 整数规则转换——传浮点数 `1.7` 会被截断成整数 `1`（仍落在第一个字素簇内返回 `index` 为 0 的 emoji 片段），传 `NaN` 转为 `0` 返回第 0 段，传字符串 `'2'` 转成数字 `2` 返回 `'a'` 片段，所以传参前最好自己先取整或保证整数而不是指望它抛错；二是在 `word` 粒度的 `'hello world'`（总长 `11`）上，`.containing(10)` 返回 `'world'`（`index` 为 `6`、`isWordLike` 为 `true`、`input` 为原串），而 `.containing(11)`（末尾）和 `.containing(-2)` 都返回 `undefined`。返回值同样带完整 `.input` 字段，方便直接回查原始文本上下文。

字素安全编辑与朴素截断的对照是前端最该抄进项目的一组实证。`grapheme_safe_editing_vs_naive_slice=true` 先做危险演示（全程只用数值 `charCodeAt` 验证码位而不把残缺代理字符打印或存进 JSON）：对 `'😀ab'` 直接 `.slice(0, 1)` 得到长度为 `1` 的字符串，其 `charCodeAt(0)` 落在 `0xD800` 到 `0xDBFF` 区间——这是一个失去配对的孤立高代理码元，在页面上渲染就是替换符乱码；对家庭 emoji 做 `.slice(0, 3)` 得到的串最后一个码元 `charCodeAt(2)` 恰好是 `0x200D`（零宽连接符 ZWJ），留下半截未闭合的连接序列会污染屏幕上的下一个字符。紧接着用基于 `[...seg.segment(str)]` 数组操作的辅助函数验证安全方案：取前 N 个字素簇 `takeGraphemes` 对「家庭 emoji 加 ab」取前 `1` 个返回的正是完整家庭 emoji 原串（长度仍是 `8` 且完整未损）；`dropLastGrapheme` 对由 `😀`、带肤色的 `👍🏽` 和组合重音 `é` 共 3 个字素簇组成的串删掉最后一个，剩下的是完整的 `😀` 加 `👍🏽`（剩余字素簇数为 `2`，与取前 `2` 个的结果完全相等），而取前 `3` 个又还原成完整原串。注意即使用 `[...str]` 按码点展开来处理家庭 emoji 也同样会切碎（它只处理代理对成组，不把 ZWJ 连接的多人和组合音符合并），所以只有字素簇粒度才能稳定对应「用户感知的一个字符」。

最后四组测试覆盖标点忽略、异常边界、中文排序深层差异与实例复用。`ignore_punctuation_and_invalid_option_errors=true` 验证 `ignorePunctuation` 默认是 `false`：默认 `en-US` Collator 比较 `'hello-world'` 与 `'helloworld'` 符号为 `-1`、比较 `'a,b'` 与 `'ab'` 也非 `0`；显式开 `ignorePunctuation: true` 后这两对字符串比较结果都变成 `0`，`resolvedOptions().ignorePunctuation` 变为 `true`——单纯设 `sensitivity: 'base'` 并不会忽略标点，去重或宽松搜索需要显式加这个开关。选项错误方面四组构造调用全部被确认同步抛出 `RangeError` 实例：locale 写成下划线形式 `'en_US'`（无论是 Collator 还是 Segmenter，BCP 47 要求连字符）、`sensitivity` 传不存在档位字符串、`granularity` 传 `'char'`（合法值只有 `grapheme`、`word`、`sentence` 三种，`char` 不在枚举内）。`zh_polyphonic_and_codepoint_vs_collation=true` 展示中文排序的两个真相：把 `['长', '张', '常']` 交给 `'zh-CN'` 排序后得到的码位十六进制序列为 `5e38,5f20,957f`，对应汉字顺序是「常、张、长」——多音字「长」被 ICU 按默认词条读音权重排到了「张」之后，而不是排进「常」所在的 `chang` 读音位置，说明纯字符串拼音排序对多音字专名（如特定读法的「长江」「成长」）只能给出默认读音权重，业务若对专名读音有严格要求应单独存拼音列排序。同时中文字典序并不等于 Unicode 码位序：`['丁', '陈']` 按原生码元排是 `丁` 在前（U+4E01 小于 U+9648），按拼音排则是 `陈` 在前，脚本断言两种顺序不同；五字串上 `zh-CN` 拼音结果也与 `zh-TW` 默认结果不同。`word_like_numbers_across_segments=true` 对 `'abc 42 7.5'` 切出五段，序列精确为 `abc(true)`、空格 `(false)`、`42(true)`、空格 `(false)`、`7.5(true)`，英文字母环境下的十进制小数 `7.5` 整体算一个词性片段——`isWordLike` 的语义是「词样标记（含数字）」而不是「只含字母」，做纯关键词抽取若要排除数字编号需再加一层正则过滤。`segmenter_reuse_and_resolved_locales=true` 最后验证实例复用安全性：同一个 Segmenter 实例先切 `'alpha beta'` 物化成数组再切 `'gamma delta epsilon'` 物化成第二个数组，前一个数组 3 个元素的 `input` 仍全部等于第一段原文，后一个数组 5 个元素的 `input` 全部等于第二段原文，互不串扰；`resolvedOptions()` 精确反映各实例配置，`'en-US'`、`'zh-CN'` 原样返回而请求 `'en'` 时 `locale` 解析为 `'en'`、字素配置粒度解析为 `'grapheme'`。

## 注意事项与适用边界

- Intl 行为依赖运行时 ICU 数据，Node 官方版自带 full-icu；不同小版本或精简 ICU 的细分排序分词可能不同，关键断言请显式指定 locale 并在当前版本自测。
- Segmenter 统计的是字素簇（用户感知字符），并不等同于业务上的数据库字符数限制或严格 Unicode 规范评审里的全部边界学术定义；做数据库存储字节或码位上限校验时仍需另算 UTF-8 字节数或码点数。
- 不传 locale 的 Collator 或 Segmenter 默认跟随环境区域（本机默认 zh-CN，CI 上可能不同），代码里请显式传 locale 字符串保证跨机器结果可复现。
- 切分元素的 index 是 UTF-16 码元偏移而非数组下标，虽与 DOM selectionStart 和 slice 同坐标系，仍不要拿数组下标去截取 emoji 后的文本。

