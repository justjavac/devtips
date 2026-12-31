---
title: v8 单字节判定与 C++ 堆统计结构边界实测
slug: node-v8-string-onebyte-rep-cppheap-stats
summary: 单字节接口查内部表示且拒绝装箱字符串，C++ 堆统计只断言键、类型与非负数值。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-31'
publishedAt: '2026-12-31'
tags:
- nodejs
- v8
- memory
- runtime
---

node:v8 模块里有两个轻量运行时内省接口 v8.isStringOneByteRepresentation 和 v8.getCppHeapStatistics，前者读取一个原始字符串当前的内部单字节表示标记，后者返回 Oilpan C++ 堆统计快照，本文在纯内存中实测它们的边界。

isStringOneByteRepresentation 容易被误当成「是否全是不超过 255 的字符」判定器。对 fromCharCode 直造的简单串边界确实整齐：码元 255 为 true、256 为 false，Latin-1 的 é 也非 ASCII 却为 true。但它读的是内部存储表示而非码点最大值：本机实测到两个 === 相等的单字符串（都是 U+00FF）一个 true 一个 false，也测到全是 ASCII 的长切片返回 false。因此它只适合诊断，不能替代字符集校验。

表示还受构造历史与长度阈值影响：从含宽字符的父串切出纯 ASCII 尾巴，短切片复制成新的一字节串返回 true，超过长度阈值的切片保留双字节父串视图而返回 false。大小写转换也可能在码点仍为 255 时保留双字节表示。参数上函数只收原始字符串，数字、null、Buffer 甚至 new String 包装对象都会抛 code 为 ERR_INVALID_ARG_TYPE 的 TypeError，而多传的额外实参会被静默忽略。

getCppHeapStatistics 统计的是 Oilpan C++ 堆而非 JavaScript 堆，也不涉及堆快照导出。它的 length 为 0 却接受可选首参模式：省略或传 undefined 走默认，传小写 brief 或 detailed 都返回结构相同的对象；传不在集合里的字符串或非字符串抛 ERR_INVALID_ARG_VALUE（与前一函数错误码不同）。返回对象六个键与字段类型固定，三个字节字段随运行时波动，测试只宜断言键集合、类型标签与非负有限性。

## 操作与核心参数

核心代码用 fromCharCode 与 fromCodePoint 构造 ASCII、Latin-1、255 与 256 边界、BMP、emoji 与空串等样本，逐个打印单字节判定布尔值，并展示两个 === 相等的字符串判定结果不同的现象。

随后打印五类非字符串入参捕获到的错误名与错误码组合，最后只输出 C++ 堆统计的排序键名、字段类型标签与非负有限布尔检查，不打印任何内存字节数值。

```javascript
import v8 from 'node:v8';

const CC = String.fromCharCode;
const FC = String.fromCodePoint;
const samples = [
  ['ascii', 'hello'],
  ['latin1_233', 'caf' + CC(233)],
  ['max_255', CC(255)],
  ['min_256', CC(256)],
  ['bmp_20013', CC(20013)],
  ['emoji', FC(0x1F600)],
  ['empty', ''],
];
const lines = [];
for (const [label, s] of samples) {
  lines.push(label + ': ' + String(v8.isStringOneByteRepresentation(s)));
}
const la = CC(255).toLowerCase();
const lb = CC(376).toLowerCase();
lines.push('same_value_eq: ' + (la === lb) + ' rep_a: ' + v8.isStringOneByteRepresentation(la) + ' rep_b: ' + v8.isStringOneByteRepresentation(lb));
const nonStrings = [123, null, undefined, new String('abc'), Buffer.from('a')];
const errs = nonStrings.map(v => {
  try { v8.isStringOneByteRepresentation(v); return 'NO_THROW'; }
  catch (e) { return e.name + ':' + e.code; }
});
lines.push('nonstring_errors: ' + errs.join(','));
const cs = v8.getCppHeapStatistics();
const keys = Object.keys(cs).sort();
const types = {};
for (const k of keys) types[k] = typeof cs[k] + (Array.isArray(cs[k]) ? ':arr' : '');
const bytesOk = ['committed_size_bytes', 'resident_size_bytes', 'used_size_bytes'].every(k => Number.isFinite(cs[k]) && cs[k] >= 0);
lines.push('cpp_keys: ' + keys.join(','));
lines.push('cpp_types: ' + JSON.stringify(types));
lines.push('cpp_bytes_finite_nonneg: ' + bytesOk);
lines.push('fn_lengths: ' + v8.isStringOneByteRepresentation.length + ',' + v8.getCppHeapStatistics.length);
process.stdout.write(lines.join('\n') + '\n');
```

| 接口或入参项 | 类型与参数约束 | Node v26.13.1 实测行为 |
|---|---|---|
| v8.isStringOneByteRepresentation 函数长度属性 | 函数 length 属性为 1，声明上只有一个参数位置 | 传第二个及更多额外参数会被静默忽略，不改变对首个字符串的判定结果 |
| Latin-1 字符区间与码元边界测试样本集合 | 直接按码元值构造的原始字符串在 0 到 255 区间属单字节范围 | 实测 233 与 255 为 true、256 与 257 为 false，空字符串也返回 true |
| 非原始字符串入参触发的参数类型拒绝规则说明 | 只接受 primitive string，任何非字符串类型都触发参数校验异常 | 数字、null、Symbol、Buffer 与装箱对象统一抛 ERR_INVALID_ARG_TYPE 码 |
| 切片拼接与构造历史决定的字符串内部表示对比 | 结果取决于 V8 实际采用的扁平串、切片串或拼接串内部编码 | 两字节父串上长度不超过 12 的纯 ASCII 切片为 true，长度 13 起为 false |
| 大小写转换之后产出的字符串表示标记变化矩阵 | 转换结果既受目标码点范围影响，也受转换函数产出的内部串编码影响 | 233 转大写仍为 Latin-1 返回 true，而 376 转小写虽得到 255 却返回 false |
| v8.getCppHeapStatistics 可选首参模式取值 | length 为 0，但首参支持 brief 或 detailed 可选模式并带默认值 | 省略或显式传 undefined 正常返回，传非法值统一抛 ERR_INVALID_ARG_VALUE |
| C++ 堆统计返回对象的固定字段与类型结构 | 固定六个可枚举键，含三个数值字段、一个字符串与两个数组字段 | 三个 _bytes 字段均为有限非负 number，多次调用键集合与类型标签不变 |

## 内存分析工具里甄别字符串编码与堆快照

开发内存诊断工具时常想知道某段文本在 V8 里是否按一字节存储。若只凭码点都在 0 到 255 内就推断占一字节，遇到切片视图或大小写转换产物就会误判。把接口放在只读探针里并先用 typeof 过滤非原始字符串，可避免传入包装对象或 Buffer 抛错中断采样。

诊断记录建议把码点特征与表示布尔值分开记：一边算字符是否全在 Latin-1 区间，一边记接口返回值，两者不一致处往往揭示长切片或特殊转换路径。业务逻辑不要依赖该布尔值决定编码写出方式，否则同一文本换个构造写法就可能得到不同分支结果。

getCppHeapStatistics 适合观察 C++ 堆随负载的趋势或给监控面板供数。写单元测试只固定六键名、字段类型标签与三个字节字段的有限非负检查，别把某次字节数写进快照，也别 JSON.stringify 两个内部数组比对，否则多轮运行必抖动。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import v8 from 'node:v8';

const CC = String.fromCharCode;
const FC = String.fromCodePoint;

function guard(fn) {
  try { return fn() === true; } catch { return false; }
}

const CPP_KEYS = 'committed_size_bytes,detail_level,resident_size_bytes,space_statistics,type_names,used_size_bytes';
const CPP_TYPES = '{"committed_size_bytes":"number","detail_level":"string","resident_size_bytes":"number","space_statistics":"object:arr","type_names":"object:arr","used_size_bytes":"number"}';

function cppShapeOk(cs) {
  if (!cs || typeof cs !== 'object') return false;
  const keys = Object.keys(cs).sort();
  if (keys.join(',') !== CPP_KEYS) return false;
  const types = {};
  for (const k of keys) types[k] = typeof cs[k] + (Array.isArray(cs[k]) ? ':arr' : '');
  if (JSON.stringify(types) !== CPP_TYPES) return false;
  for (const k of ['committed_size_bytes', 'resident_size_bytes', 'used_size_bytes']) {
    if (typeof cs[k] !== 'number' || !Number.isFinite(cs[k]) || cs[k] < 0) return false;
  }
  return true;
}

const checks = [
  ['onebyte_length_and_main_vector', () => {
    const vec = [
      'hello',
      'caf' + CC(233),
      'a' + CC(20013),
      'a' + FC(0x1F600),
      CC(255),
      CC(256),
      '',
      (CC(20013) + 'abcdef').slice(1),
      CC(200, 201, 255),
    ];
    const got = vec.map(s => v8.isStringOneByteRepresentation(s));
    return v8.isStringOneByteRepresentation.length === 1
      && JSON.stringify(got) === JSON.stringify([true, true, false, false, true, false, true, true, true])
      && got.every(x => typeof x === 'boolean');
  }],

  ['latin1_codeunit_boundary_255_vs_256', () => {
    const lows = [0, 1, 127, 128, 192, 233, 254, 255].map(n => CC(n));
    const highs = [256, 257, 300, 512, 4096].map(n => CC(n));
    return lows.every(s => v8.isStringOneByteRepresentation(s) === true)
      && highs.every(s => v8.isStringOneByteRepresentation(s) === false)
      && v8.isStringOneByteRepresentation('') === true
      && v8.isStringOneByteRepresentation(CC(9, 10, 13)) === true
      && v8.isStringOneByteRepresentation(CC(233).repeat(1000)) === true
      && v8.isStringOneByteRepresentation(CC(20013).repeat(1000)) === false;
  }],

  ['nonstring_eight_vectors_rejected', () => {
    const inputs = [123, null, undefined, {}, true, Symbol('x'), Buffer.from('a'), new String('abc')];
    const oks = inputs.map(v => {
      try { v8.isStringOneByteRepresentation(v); return false; }
      catch (e) { return e instanceof TypeError && e.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE'; }
    });
    return oks.length === 8 && oks.every(Boolean);
  }],

  ['nonstring_extended_and_extra_args_ignored', () => {
    const inputs = [[], false, 0, -0, NaN, 10n, Object('abc'), new String(''), String.prototype, Buffer.alloc(0), new Uint8Array([65]), () => 'abc'];
    const allRejected = inputs.every(v => {
      try { v8.isStringOneByteRepresentation(v); return false; }
      catch (e) { return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE'; }
    });
    return allRejected
      && v8.isStringOneByteRepresentation('abc', 123) === true
      && v8.isStringOneByteRepresentation('abc', Symbol('ignored')) === true
      && v8.isStringOneByteRepresentation(CC(20013), 'latin1') === false;
  }],

  ['boxed_string_rejected_and_guard_pattern', () => {
    const safeCheck = (v) => {
      if (typeof v !== 'string') return 'GUARDED';
      return v8.isStringOneByteRepresentation(v);
    };
    const boxed1 = new String('abc');
    let boxedCode = '';
    try { v8.isStringOneByteRepresentation(boxed1); } catch (e) { boxedCode = e.code; }
    const guardedInputs = [123, null, undefined, {}, Buffer.from('x'), new String('abc'), Symbol('s')];
    const guardedOk = guardedInputs.every(v => safeCheck(v) === 'GUARDED');
    return boxedCode === 'ERR_INVALID_ARG_TYPE'
      && boxed1.valueOf() === 'abc'
      && v8.isStringOneByteRepresentation(boxed1.valueOf()) === true
      && guardedOk
      && safeCheck('caf' + CC(233)) === true
      && safeCheck(CC(256)) === false;
  }],

  ['short_slice_concat_join_latin1_matrix', () => {
    const cases = [
      [(CC(20013) + 'abcdef').slice(1), true],
      [('a' + CC(20013)).slice(0, 1), true],
      [('x' + CC(20013) + 'y').slice(0, 1), true],
      [(CC(20013) + 'abcdef').slice(0, 3), false],
      [''.concat('ab', CC(233), 'cd'), true],
      [['ab', CC(233), 'cd'].join(''), true],
      [(CC(233) + 'a').repeat(50), true],
      [('caf' + CC(233)).slice(0, 3) + ('caf' + CC(233)).slice(3), true],
      ['a' + CC(233), true],
    ];
    return cases.every(([s, exp]) => v8.isStringOneByteRepresentation(s) === exp);
  }],

  ['case_conversion_codepoint_effects', () => {
    const u233 = CC(233).toUpperCase();
    const u224 = CC(224).toUpperCase();
    const u255 = CC(255).toUpperCase();
    const u181 = CC(181).toUpperCase();
    const l376 = CC(376).toLowerCase();
    return u233.charCodeAt(0) === 201 && v8.isStringOneByteRepresentation(u233) === true
      && u224.charCodeAt(0) === 192 && v8.isStringOneByteRepresentation(u224) === true
      && u255.charCodeAt(0) === 376 && v8.isStringOneByteRepresentation(u255) === false
      && u181.charCodeAt(0) === 924 && v8.isStringOneByteRepresentation(u181) === false
      && l376.charCodeAt(0) === 255 && v8.isStringOneByteRepresentation(l376) === false;
  }],

  ['equal_strings_differing_internal_rep', () => {
    const a = CC(255).toLowerCase();
    const b = CC(376).toLowerCase();
    return a === b
      && a.charCodeAt(0) === 255 && b.charCodeAt(0) === 255
      && a.length === b.length && a.length === 1
      && v8.isStringOneByteRepresentation(a) === true
      && v8.isStringOneByteRepresentation(b) === false
      && v8.isStringOneByteRepresentation(CC(255)) === true;
  }],

  ['json_buffer_and_normalize_sources', () => {
    const fromJson = JSON.parse('"\\u00e9"');
    const fromBufLatin = Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('latin1');
    const fromBufUtf8 = Buffer.from('caf' + CC(233), 'utf8').toString('utf8');
    const fromNorm = ('e' + CC(769)).normalize('NFC');
    return fromJson.charCodeAt(0) === 233 && v8.isStringOneByteRepresentation(fromJson) === true
      && v8.isStringOneByteRepresentation(fromBufLatin) === true
      && v8.isStringOneByteRepresentation(fromBufUtf8) === true
      && fromNorm.length === 1 && fromNorm.charCodeAt(0) === 233
      && v8.isStringOneByteRepresentation(fromNorm) === true;
  }],

  ['cppheap_shape_and_two_calls_consistent', () => {
    const a = v8.getCppHeapStatistics();
    const b = v8.getCppHeapStatistics();
    return v8.getCppHeapStatistics.length === 0
      && cppShapeOk(a) && cppShapeOk(b)
      && Object.keys(a).sort().join(',') === Object.keys(b).sort().join(',')
      && Object.keys(a).length === 6;
  }],
];

const results = checks.map(([k, fn]) => [k, guard(fn)]);
const failed = results.filter(([, ok]) => !ok).map(([k]) => k);
if (failed.length || results.length !== 10) {
  throw new Error('FAILED_CHECKS:' + failed.join(','));
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
onebyte_length_and_main_vector=true
latin1_codeunit_boundary_255_vs_256=true
nonstring_eight_vectors_rejected=true
nonstring_extended_and_extra_args_ignored=true
boxed_string_rejected_and_guard_pattern=true
short_slice_concat_join_latin1_matrix=true
case_conversion_codepoint_effects=true
equal_strings_differing_internal_rep=true
json_buffer_and_normalize_sources=true
cppheap_shape_and_two_calls_consistent=true
```

![v8 单字节判定与 C++ 堆统计结构边界实测 终端实测输出截图](/images/node-v8-string-onebyte-rep-cppheap-stats-output.png)

前两条断言用精确向量固定码元边界。`onebyte_length_and_main_vector=true` 先确认函数 length 为 1，再按顺序传入九个样本：纯 ASCII 的 hello、末尾带 U+00E9（é）的 caf 字符串、带 U+4E2D 中文字符的 a 加中文、带码点 0x1F600 emoji 的 a 加表情、单独的码元 255、单独的码元 256、空字符串、把宽字符排在前面后切掉它的短 ASCII 尾巴切片，以及由码元 200、201、255 组成的 Latin-1 多字符串，返回的布尔数组精确等于 true、true、false、false、true、false、true、true、true，每个元素 typeof 都是 boolean。这个向量已经说明非 ASCII 不等于双字节：只要字符落在 Latin-1 且底层确实按单字节存，像 é 这样的非 ASCII 字符照样返回 true；而汉字与代理对组成的 emoji 都超出单字节编码容量所以返回 false。`latin1_codeunit_boundary_255_vs_256=true` 进一步把 fromCharCode 直造字符串的边界扫细：码元 0、1、127、128、192、233、254、255 全部 true，码元 256、257、300、512、4096 全部 false，空串、由 9/10/13 控制码组成的串也 true，码元 233 重复一千次的长串 true 而码元 20013 重复一千次的长串 false，精确对上码元 255 与 256 的分水岭。

非字符串拒绝与包装对象陷阱由 `nonstring_eight_vectors_rejected=true`、`nonstring_extended_and_extra_args_ignored=true` 和 `boxed_string_rejected_and_guard_pattern=true` 三条覆盖。第一条用简报里的八个代表输入数字 123、null、undefined、普通对象、true、Symbol、Buffer.from 与 new String 包装对象逐个调用，八个无一例外都抛出 instanceof TypeError 为 true、name 为 TypeError 且 code 精确等于 ERR_INVALID_ARG_TYPE 的异常，没有一个返回布尔值。第二条扩展到十二种更多类型（空数组、false、正负零、NaN、BigInt 10n、Object 装箱字符串、空包装串、String.prototype 本身、空 Buffer、Uint8Array 与箭头函数）也全部命中同一异常类型与 code，证明校验在 V8 参数层统一按 IsString 原始字符串类型把关，不按内容或接口相似性通融；而反向边界上给合法的原始字符串传第二个参数 123、Symbol 或编码名参数，前两个测试字符串返回 true、宽字符测试字符串返回 false，与只传一个参数完全一致，印证多余实参被忽略。第三条专门针对最容易混淆的 new String("abc")：它触发 ERR_INVALID_ARG_TYPE，但调用它的 valueOf 方法解包出的原始字符串就能正常传入并返回 true；一个先做 typeof 守卫的包装函数对七种非字符串输入全部返回预设的跳过标记而不抛异常，对真正的 Latin-1 原始字符串与码元 256 字符串则分别透传返回 true 与 false。这说明工程代码里加一层 typeof 守卫或先 valueOf 拆箱是处理外部输入的标准做法。

切片、拼接与大小写转换直接挑战「字符值决定表示」的直觉，对应 `short_slice_concat_join_latin1_matrix=true`、`case_conversion_codepoint_effects=true` 和 `equal_strings_differing_internal_rep=true`。第一条矩阵确认切掉宽字符后的长度 6 短切片返回 true、双字符里的首字母短切片长度 1 返回 true、X 加宽字符加 Y 切首字符也为 true，但保留宽字符的长度 3 切片返回 false；用 concat 方法拼接 Latin-1 片段、数组 join 拼接、Latin-1 与字母 repeat 重复以及把 café 字符串切成两段再相加的所有结果都为 true，和普通 Latin-1 相加一致。第二条看大小写转换如何把码点推过边界：码元 233 转大写得码元 201 返回 true，224 转大写得 192 返回 true，255 转大写变成码元 376（拉丁扩展字母）返回 false，181 的微符号转大写变成码元 924 的希腊字母也返回 false；反过来码元 376 转小写得到的字符码元明明是 255（在 Latin-1 内），isStringOneByteRepresentation 却返回 false，因为转换过程产出的字符串在 V8 内部仍是双字节表示。第三条把这个现象推到最直观：把码元 255 的 toLowerCase 结果记为 a、码元 376 的 toLowerCase 结果记为 b，实测 a === b 为 true，两者 charCodeAt(0) 都是 255、长度都是 1，然而在 isStringOneByteRepresentation 下 a 是 true、b 是 false。两组用全等号比较相等的 JS 字符串内部表示不同，是证明该接口读的是内存布局标记而非字符集合性质的铁证。

最后两条把外部数据来源与 C++ 堆统计结构收口。`json_buffer_and_normalize_sources=true` 验证从非字面量渠道构造出的字符串判定符合其内容形态：用 JSON.parse 解析含反斜杠 u00e9 转义的字符串字面量得到码元 233 的单字符并返回 true；把字节数组 0x63、0x61、0x66、0xe9 用 latin1 编码转成 Buffer.toString 字符串得到四字符 Latin-1 串返回 true；用 UTF-8 编码与解码往返同样的 café 字符串也返回 true（注意转换动作要把 Buffer 变成原始字符串后才能调用判定，Buffer 本身会被拒）；由字母 e 加组合重音码元 769 经 normalize NFC 规范化后合并成单个码元 233 的字符串，长度变回 1 且判定为 true。`cppheap_shape_and_two_calls_consistent=true` 则确认 getCppHeapStatistics 的 length 为 0，返回对象的 Object.keys 排序后精确是 committed_size_bytes、detail_level、resident_size_bytes、space_statistics、type_names、used_size_bytes 这六个名字，六个字段按 typeof 加数组标记算出的类型标签 JSON 精确等于三个 number 键、detail_level 为 string、两个数组键为 object 加 arr 后缀的结构；三个以 _bytes 结尾的字段全部满足 number 类型、Number.isFinite 为真且大于等于 0。连续调用两次得到的快照都通过同样的检查且键集合完全相同。整个断言过程只看结构、类型与数值合法性，既不读取具体字节值做比较，也没有序列化那两个内部数组的内容，因此跨多轮执行结果稳定。

## 常见报错与排查对照

把这两个内省接口接进诊断工具、内存探针或测试断言时，踩坑点主要集中在把表示标记当成字符集校验、把装箱对象或 Buffer 直接传入以及把波动的堆字节数写死进预期这三类，下面给出对照排查表。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError 带 ERR_INVALID_ARG_TYPE | 传给 isStringOneByteRepresentation 的值不是原始字符串，含装箱 String 与 Buffer | 先用 typeof 判断类型，装箱对象先 valueOf，Buffer 先 toString 转成原始字符串 |
| 字符内容相等但单字节判定结果不同 | 两字符串字符值全等但 V8 内部字符串布局不同（如转换来源或切片长度不同） | 诊断场景记录表示标记即可，业务字符集校验改用码点范围循环或正则判断 |
| 非 Latin-1 字符测试未抛错却返回 false | 把汉字、emoji 等超 Latin-1 码点字符串误当成应抛参数错误，混淆类型错与编码判断 | 理解 false 是正常判定结果，只有非字符串类型入参才会触发参数异常 |
| v8.getCppHeapStatistics 传参抛参数值错误 | 给可选模式参数传了 brief 与 detailed 之外的字符串（含大小写变体）或非字符串 | 只传小写 brief 或 detailed，或省略参数与传 undefined 使用默认模式 |
| 混用两个错误码造成参数断言失败 | 前者类型错误码是 ERR_INVALID_ARG_TYPE，后者模式错误码是 ERR_INVALID_ARG_VALUE | 分别按对应错误码断言，统一检查 instanceof TypeError 与 e.code 字段 |
| 快照测试中的堆字节数值每次运行都变化 | committed、resident、used 统计随分配回收实时变化，不是固定常量 | 只断言键集合、字段类型标签与有限非负布尔条件，禁止序列化内部数组比对 |
| 多传第二个实参期待切换单字节判定模式 | isStringOneByteRepresentation 只有一个有效参数位置，额外实参被忽略 | 判断 Buffer 或字节编码前先显式转码成原始字符串，不依赖第二参数 |

## 切片阈值、代理对边界与堆快照投影验证

进阶脚本把字符串表示差异推进到构造机制层面：验证两字节父串上切片长度从 12 到 13 的跳变、拼接串切掉宽字符头之后纯 ASCII 尾巴仍保留双字节视图的现象，并扩大大小写转换与来源渠道的矩阵。

同时用二十四种非字符串输入和代理对边界值做完整拒绝与边界核对，再验证 getCppHeapStatistics 两种模式、非法参数错误码、负载前后稳定性，以及一个不泄露具体字节值的结构化摘要投影器。

```javascript
import v8 from 'node:v8';

const CC = String.fromCharCode;
const FC = String.fromCodePoint;

const CPP_KEYS = 'committed_size_bytes,detail_level,resident_size_bytes,space_statistics,type_names,used_size_bytes';
const CPP_TYPES = '{"committed_size_bytes":"number","detail_level":"string","resident_size_bytes":"number","space_statistics":"object:arr","type_names":"object:arr","used_size_bytes":"number"}';

function guard(fn) {
  try { return fn() === true; } catch { return false; }
}

function cppShapeOk(cs) {
  if (!cs || typeof cs !== 'object') return false;
  const keys = Object.keys(cs).sort();
  if (keys.join(',') !== CPP_KEYS) return false;
  const types = {};
  for (const k of keys) types[k] = typeof cs[k] + (Array.isArray(cs[k]) ? ':arr' : '');
  if (JSON.stringify(types) !== CPP_TYPES) return false;
  for (const k of ['committed_size_bytes', 'resident_size_bytes', 'used_size_bytes']) {
    if (typeof cs[k] !== 'number' || !Number.isFinite(cs[k]) || cs[k] < 0) return false;
  }
  return true;
}

const allCharCodesLe127 = (s) => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
  return true;
};

const checks = [
  ['adv_slice_12_true_13_false_boundary', () => {
    const flatTwo = String.fromCharCode(...Array.from({ length: 401 }, (_, i) => (i === 0 ? 20013 : 97 + (i % 26))));
    if (v8.isStringOneByteRepresentation(flatTwo) !== false) return false;
    for (let len = 1; len <= 12; len++) {
      const s = flatTwo.slice(1, 1 + len);
      if (s.length !== len || !allCharCodesLe127(s) || v8.isStringOneByteRepresentation(s) !== true) return false;
    }
    for (let len = 13; len <= 40; len++) {
      const s = flatTwo.slice(1, 1 + len);
      if (s.length !== len || !allCharCodesLe127(s) || v8.isStringOneByteRepresentation(s) !== false) return false;
    }
    const ten15 = [];
    for (let len = 10; len <= 15; len++) ten15.push(v8.isStringOneByteRepresentation(flatTwo.slice(1, 1 + len)));
    return JSON.stringify(ten15) === JSON.stringify([true, true, true, false, false, false])
      && v8.isStringOneByteRepresentation(flatTwo.substring(1, 13)) === true
      && v8.isStringOneByteRepresentation(flatTwo.substring(1, 14)) === false;
  }],

  ['adv_cons_parent_two_byte_tail_slice', () => {
    let s = CC(20013);
    for (let i = 0; i < 40; i++) s = s + 'abcdefghij';
    const tail400 = s.slice(1);
    const short10 = s.slice(1, 11);
    let lat = CC(233);
    for (let i = 0; i < 40; i++) lat = lat + 'abcdefghij';
    return s.length === 401 && v8.isStringOneByteRepresentation(s) === false
      && tail400.length === 400 && allCharCodesLe127(tail400)
      && v8.isStringOneByteRepresentation(tail400) === false
      && short10.length === 10 && allCharCodesLe127(short10)
      && v8.isStringOneByteRepresentation(short10) === true
      && v8.isStringOneByteRepresentation(lat) === true
      && v8.isStringOneByteRepresentation(lat.slice(1)) === true;
  }],

  ['adv_case_mapping_matrix_values_and_rep', () => {
    const rows = [
      [CC(255).toLowerCase(), 255, true],
      [CC(376).toLowerCase(), 255, false],
      [CC(255).toUpperCase(), 376, false],
      [CC(233).toUpperCase(), 201, true],
      [CC(181).toUpperCase(), 924, false],
      [CC(223).toUpperCase(), 83, true],
      [(CC(233) + 'ab').toUpperCase(), 201, true],
      ['AbC'.toLowerCase(), 97, true],
    ];
    return rows.every(([s, c0, exp]) => s.charCodeAt(0) === c0 && v8.isStringOneByteRepresentation(s) === exp)
      && CC(223).toUpperCase().length === 2;
  }],

  ['adv_provenance_repeat_pad_and_join', () => {
    const s1 = JSON.parse('"\\u00e9"');
    const s2 = Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('latin1');
    const s3 = Buffer.from('caf' + CC(233), 'utf8').toString('utf8');
    const s4 = CC(233).toUpperCase().repeat(100);
    const s5 = CC(0xE9, 0xFF).padEnd(20, CC(233));
    const s6 = CC(0x100).padStart(10, 'x');
    const s7 = 'ab'.repeat(100).concat(CC(255));
    const s8 = ['a', CC(20013)].join('');
    return v8.isStringOneByteRepresentation(s1) === true
      && v8.isStringOneByteRepresentation(s2) === true
      && v8.isStringOneByteRepresentation(s3) === true
      && v8.isStringOneByteRepresentation(s4) === true
      && v8.isStringOneByteRepresentation(s5) === true
      && v8.isStringOneByteRepresentation(s6) === false
      && v8.isStringOneByteRepresentation(s7) === true
      && v8.isStringOneByteRepresentation(s8) === false;
  }],

  ['adv_exhaustive_nonstring_rejection_matrix', () => {
    const inputs = [
      null, undefined, true, false, 0, -0, NaN, Infinity, -7, 10n, 0n,
      Symbol('t'), {}, Object.create(null), [], [1], /re/, () => 'abc',
      Buffer.from('a'), new Uint8Array([1]), new String('abc'), Object('abc'), new Number(5), new Boolean(true),
    ];
    const allErr = inputs.every(v => {
      try { v8.isStringOneByteRepresentation(v); return false; }
      catch (e) { return e instanceof TypeError && e.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE'; }
    });
    const guardFn = (x) => (typeof x === 'string' ? v8.isStringOneByteRepresentation(x) : 'SKIP');
    const allGuarded = inputs.every(v => guardFn(v) === 'SKIP');
    return inputs.length === 24 && allErr && allGuarded;
  }],

  ['adv_astral_surrogate_and_codepoint_bounds', () => {
    const loneHigh = CC(0xD800), loneLow = CC(0xDFFF);
    const pairEmoji = CC(0xD83D, 0xDE00);
    const cpMaxAstral = FC(0x10FFFF), cp10000 = FC(0x10000);
    return v8.isStringOneByteRepresentation(CC(0xD7FF)) === false
      && v8.isStringOneByteRepresentation(loneHigh) === false
      && v8.isStringOneByteRepresentation(loneLow) === false
      && v8.isStringOneByteRepresentation(pairEmoji) === false && pairEmoji.length === 2
      && v8.isStringOneByteRepresentation(cp10000) === false
      && v8.isStringOneByteRepresentation(cpMaxAstral) === false
      && v8.isStringOneByteRepresentation(FC(0xFF)) === true
      && v8.isStringOneByteRepresentation(FC(0x100)) === false
      && v8.isStringOneByteRepresentation(CC(0)) === true;
  }],

  ['adv_cppheap_brief_and_detailed_modes_shape', () => {
    const cDefault = v8.getCppHeapStatistics();
    const cBrief = v8.getCppHeapStatistics('brief');
    const cDetailed = v8.getCppHeapStatistics('detailed');
    const cBrief2 = v8.getCppHeapStatistics('brief');
    const keysOf = (o) => Object.keys(o).sort().join(',');
    return cppShapeOk(cDefault) && cppShapeOk(cBrief) && cppShapeOk(cDetailed) && cppShapeOk(cBrief2)
      && keysOf(cDefault) === keysOf(cBrief) && keysOf(cBrief) === keysOf(cDetailed) && keysOf(cBrief) === keysOf(cBrief2);
  }],

  ['adv_cppheap_invalid_args_err_invalid_arg_value', () => {
    const badArgs = ['medium', '', 'BRIEF', 'Brief', 123, null, true, {}, []];
    const allValErr = badArgs.every(a => {
      try { v8.getCppHeapStatistics(a); return false; }
      catch (e) { return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_VALUE'; }
    });
    const undefCallOk = cppShapeOk(v8.getCppHeapStatistics(undefined));
    const extraSecondOk = cppShapeOk(v8.getCppHeapStatistics('brief', 'ignored_extra'));
    return allValErr && undefCallOk && extraSecondOk;
  }],

  ['adv_cppheap_shape_stable_across_string_workload', () => {
    const baseKeys = Object.keys(v8.getCppHeapStatistics()).sort().join(',');
    for (let round = 0; round < 5; round++) {
      const bag = [];
      for (let i = 0; i < 200; i++) {
        const s = round % 2 === 0 ? (CC(233) + 'text' + i).repeat(4) : (CC(20013) + 'text' + i).repeat(4);
        bag.push(v8.isStringOneByteRepresentation(s));
      }
      if (!bag.every(b => typeof b === 'boolean')) return false;
      const snap = v8.getCppHeapStatistics();
      if (!cppShapeOk(snap) || Object.keys(snap).sort().join(',') !== baseKeys) return false;
    }
    return true;
  }],

  ['adv_summary_builder_no_heap_numbers_or_arrays', () => {
    const summarize = (cs) => {
      const keys = Object.keys(cs).sort();
      const types = {};
      for (const k of keys) types[k] = typeof cs[k] + (Array.isArray(cs[k]) ? ':arr' : '');
      const bytesOk = ['committed_size_bytes', 'resident_size_bytes', 'used_size_bytes'].every(k => typeof cs[k] === 'number' && Number.isFinite(cs[k]) && cs[k] >= 0);
      return { keyCount: keys.length, keysJoined: keys.join(','), typesJson: JSON.stringify(types), bytesOk };
    };
    let firstSig = '';
    for (let i = 0; i < 6; i++) {
      const s = summarize(v8.getCppHeapStatistics());
      const sig = JSON.stringify(s);
      if (s.keyCount !== 6 || s.keysJoined !== CPP_KEYS || s.typesJson !== CPP_TYPES || s.bytesOk !== true) return false;
      if (!/^[\x20-\x7E]+$/.test(sig) || /\d{4,}/.test(sig)) return false;
      if (i === 0) firstSig = sig;
      else if (sig !== firstSig) return false;
    }
    return true;
  }],
];

const results = checks.map(([k, fn]) => [k, guard(fn)]);
const failed = results.filter(([, ok]) => !ok).map(([k]) => k);
if (failed.length || results.length !== 10) {
  throw new Error('FAILED_CHECKS:' + failed.join(','));
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_slice_12_true_13_false_boundary=true
adv_cons_parent_two_byte_tail_slice=true
adv_case_mapping_matrix_values_and_rep=true
adv_provenance_repeat_pad_and_join=true
adv_exhaustive_nonstring_rejection_matrix=true
adv_astral_surrogate_and_codepoint_bounds=true
adv_cppheap_brief_and_detailed_modes_shape=true
adv_cppheap_invalid_args_err_invalid_arg_value=true
adv_cppheap_shape_stable_across_string_workload=true
adv_summary_builder_no_heap_numbers_or_arrays=true
```

前两条断言把切片长度与父串表示的影响测到了精确分界。`adv_slice_12_true_13_false_boundary` 先用 fromCharCode 展开构造一个长度 401 的扁平双字节父串（首字符码元 20013、其余都是 ASCII 字母），确认父串本身判定为 false；接着从这个位置 1 起的纯 ASCII 尾部切出长度 1 到 12 的子串，每一段的 length 都等于请求长度、每个字符的 charCodeAt 都不超过 127，而 isStringOneByteRepresentation 全部返回 true；再把切片长度拉到 13 到 40，同样验证每段全是 ASCII 字符、长度完全符合，但判定全部返回 false。对 10 到 15 的长度列表收集结果精确等于 true、true、true、false、false、false，用 substring 方法做同样区间（结束下标 13 与 14）也得到前者 true 后者 false。`adv_cons_parent_two_byte_tail_slice` 再测由加号不断拼接形成的拼接串父串：首字符是码元 20013、后面循环追加四十组十个字母的纯 ASCII 文本得到长度 401 的字符串，判定为 false；取 slice(1) 得到长度 400、逐字符检查全是码点不超过 127 的纯 ASCII 子串，判定竟然仍是 false，而同一段前面的长度 10 短切片返回 true。作为对照，首字符换成 Latin-1 码元 233 再同样追加构造的 Latin-1 拼接串，整串与 slice(1) 切片都返回 true。这组对比把机制解释得很清楚：在 Node v26.13.1 的 V8 实现里，短切片会走内容拷贝路径生成新的一字节扁平串，而达到阈值长度的切片会保留指向双字节父串的切片表示，所以字符值全 ASCII 并不能保证返回 true；具体阈值属于运行时内部实现细节，本文只承诺本机实测边界并据此提醒读者别拿它当文本属性。

大小写映射与字符串来源两个矩阵由 `adv_case_mapping_matrix_values_and_rep` 和 `adv_provenance_repeat_pad_and_join` 覆盖。前一条整理八组转换的字符码首码元与判定预期：码元 255 小写得到 255 为 true，376 小写也得到 255 却为 false；255 大写跳到 376 为 false，233 大写到 201 为 true，181 大写到 924 为 false；特别补了码元 223（德文小写 sharp s）大写后字符串变成两字符的大写 SS、长度从 1 变成 2、首码元 83，判定依然为 true，证明字符数变多也不影响单字节判定；233 加两个字母组成的串整体转大写（首码元 201）为 true，普通 AbC 转小写首码元 97 为 true。后一条覆盖七种常见生成路径：JSON.parse 解析 Unicode 转义得到 Latin-1 串、Buffer 按 latin1 解码字节数组、Buffer 按 UTF-8 编解码往返、Latin-1 转大写后 repeat 一百次、用 Latin-1 码元做 padEnd 填充到长度 20 都返回 true；而拿码元 0x100（256）用 padStart 补前缀的串因为内含 256 码点返回 false，repeat 加 concat 拼入码元 255 返回 true，数组 join 拼入一个汉字码元返回 false。可见只要生成的是全新扁平 Latin-1 串，来源渠道本身不改变单字节表示。

类型拒绝与码点极值边界由 `adv_exhaustive_nonstring_rejection_matrix` 和 `adv_astral_surrogate_and_codepoint_bounds` 钉牢。前一条列出恰好二十四种非原始字符串输入，覆盖空值、未定义、布尔、正负零、NaN、无穷大、普通负数、BigInt 零与大整数、Symbol、普通对象、原型为 null 的对象 Object.create(null)、空与非空数组、正则表达式、返回字符串的函数、Buffer、TypedArray、装箱 String 与非原始数字布尔对象，全部抛 name 为 TypeError 且 code 为 ERR_INVALID_ARG_TYPE 的异常，用 typeof 预先过滤后全部安静地返回跳过标记。特别值得注意的是 Object.create(null) 这种连原型方法都没有的对象也同样被干净拒绝，说明参数检查直接读内部类型标记而不依赖对象上的任何方法。后一条专门扫代理项与码点极值：代理区前的最后一个 BMP 码元 0xD7FF 返回 false；单独的高位代理码元 0xD800 与低位代理码元 0xDFFF 各由 fromCharCode 造成单码元测试串，均返回 false（脚本只对它们算布尔值，从不把孤立代理字符输出到终端）；高位加低位组成的合法 emoji 代理对长度是 2，判定 false；fromCodePoint 造的 0x10000 最小辅助平面字符与 0x10FFFF 最大码点都返回 false；fromCodePoint 造的 0xFF 为 true 而 0x100 为 false；码元 0 的 NUL 字符为 true。这些边界覆盖了 BMP 私用前区、孤立代理、代理对与辅助平面四个层次。

最后四条验证 getCppHeapStatistics 的结构契约与边界。`adv_cppheap_brief_and_detailed_modes_shape` 分别调用省略参数的默认模式、brief 模式、detailed 模式以及再来一次 brief 快照，四份结果全部满足六键名精确相同、六字段类型标签 JSON 一致、三个 _bytes 字段都是有限非负 number，说明切换模式只改变内部统计详略而不改顶层 schema。`adv_cppheap_invalid_args_err_invalid_arg_value` 把 medium、空串、全大写 BRIEF、首字母大写 Brief 四种字符串变体和数字、null、true、对象、数组共九个非法首参传入，九次全抛 TypeError 且 code 精确是 ERR_INVALID_ARG_VALUE，大小写不匹配也被拒；显式传 undefined 触发默认形参而返回合法对象，传 brief 再额外给第二个字符串实参也被忽略。这里与前一个函数的 ERR_INVALID_ARG_TYPE 形成鲜明对照：同在 node:v8 下两个 API 校验路径不同，断言必须核对具体 code。`adv_cppheap_shape_stable_across_string_workload` 先记基准键集合，再跑五轮负载（每轮构造两百个 Latin-1 或宽字符拼接串做单字节判定并确认结果都是布尔值），每轮后立刻取快照，五份都通过结构检查且键集合与基准完全一致，说明临时字符串负载不改快照结构。最后 `adv_summary_builder_no_heap_numbers_or_arrays` 用一个 summarize 投影只提取键数量、键拼接、类型标签 JSON 与字节非负布尔四个标量，连续六份快照的摘要序列化逐字节相同，全为可打印 ASCII，且用四位及以上连续数字正则搜索为零命中，保证摘要里既没有波动字节数也没有任何内部数组内容。把运行时遥测接进测试与日志时采用这种投影方式最稳。

## 注意事项与适用边界

- isStringOneByteRepresentation 反映内部表示，不能当字符集校验用：=== 相等的字符串可能返回不同结果，纯 ASCII 长切片也可能为 false，业务判断请查码点或正则。
- 调用前建议先用 typeof 确认参数是原始字符串；装箱 new String、Buffer、TypedArray 与 null 等都会被拒并抛 code 为 ERR_INVALID_ARG_TYPE 的 TypeError。
- 断言 getCppHeapStatistics 时只看六个键名、字段类型标签与非负有限性，不要断言具体内存字节数值，也不要把 space_statistics 或 type_names 数组内容序列化进快照。
- 前者入参错误码是 ERR_INVALID_ARG_TYPE，后者模式参数错误码是 ERR_INVALID_ARG_VALUE，虽都抛 TypeError 但 code 不同。

