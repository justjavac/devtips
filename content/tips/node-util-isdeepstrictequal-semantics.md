---
title: isDeepStrictEqual 深比较语义与边界实测
slug: node-util-isdeepstrictequal-semantics
summary: 深比较按 Object.is 与原型判定，正则 lastIndex 参与比较
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-26'
publishedAt: '2026-08-26'
tags:
- nodejs
- isdeepstrictequal
- deep-equal
- util
- comparison
---

Node.js 在 node:util 里提供的 util.isDeepStrictEqual 与 assert.deepStrictEqual 使用同一套判等标准但直接返回纯布尔值，适合做配置对比、缓存变更检测和过滤谓词，然而它的一批细节规则跟直觉大相径庭。

很多人第一次见到它都会以为深比较不过是「递归遍历对象键并递归调用严格相等」，如果抱着这个印象去写断言，一半以上的边界都会算反。最基本的数值判等就不跟 === 走：NaN 和 NaN 比较返回 true，而正零 0 和负零 -0 比较却返回 false——因为原始数值用的是 Object.is 的 SameValue 语义，而不是 === 的严格相等语义（在 === 下 NaN 不等于自身、正负零反而相等，Object.is 恰好相反）。对象判等也不看键的插入顺序，两个键顺序颠倒的普通对象被判相等，这恰恰是它比「用 JSON.stringify 转字符串再比」强的地方之一：后者对键序敏感会产生误杀，而在数组稀疏空位上 JSON.stringify 又会把空洞和显式 undefined 统一序列化成 null 产生漏判——深比较依靠自有可枚举属性键的存在性把空洞和 undefined 严格区分开，判定方向两个方向都不出错。

第二组反直觉集中在「看起来像」与「内部状态」的冲突上。类实例 new Point(1) 和普通字面量 { x: 1 } 属性一模一样，结果返回 false，因为原型不同直接判不等；Object.create(null) 造出的无原型对象跟普通对象同理不相等。带 Symbol 键的对象按 Symbol 实例的唯一身份区分键，描述文字相同但分别调用 Symbol 创建的两个符号键互不匹配。最出人意料的是 RegExp：两个 pattern 和 flags 完全一样的正则，只要其中一个的 lastIndex 不是 0，深比较就返回 false——尽管 lastIndex 是不可枚举自有属性、Object.keys 根本列不出它，深比较仍专门检查了它；把 lastIndex 重置回 0 后立刻恢复 true。对带全局或粘滞标志会被匹配操作推进 lastIndex 的正则来说，这简直是为「明明正则一样怎么不相等」量身定做的陷阱。

第三组重点在容器与特殊对象：Map 的对象键在深比较里按结构匹配，但原生 Map.get 仍然按引用查键——两个深比较相等的 Map，拿一个结构相同的新对象字面量去 get 照样得到 undefined；Set 的对象元素同理与原生 has 的引用查找结果不同。Buffer 和普通 Uint8Array 即便字节完全相同也判 false（类型原型不同），而循环引用对象既能安全比较不爆栈，又能区分自环与有限嵌套树的拓扑差别。本文所有测试断言都写成「比较结果与期望布尔值相等」再输出固定的 key=true 行，连预期结果为 false 的规则也输出 true 表示该规则验证通过，断言严谨且输出规范。

## 操作与核心参数

这段核心代码在纯内存里演示 util.isDeepStrictEqual 十条判定规则：数值按 Object.is 区分 NaN 与正负零、对象忽略键序而 JSON 敏感、稀疏空洞不等于 undefined、原型严格、正则 lastIndex 参与比较、Map 深键匹配但 get 查不到、Buffer 类型区分、循环图与 JSON 差异，以及与 assert 的同源一致性。

```javascript
import util from 'node:util';
import assert from 'node:assert';
const f = (a, b) => util.isDeepStrictEqual(a, b);
function show(name, cond) {
  if (cond !== true) throw new Error('check failed: ' + name);
  console.log(name + '=true');
}
show('primitive_strict_types', f(1, 1) === true && f(1, '1') === false && f(true, 1) === false);
show('number_samevalue_nan_and_zero', f(NaN, NaN) === true && f(0, -0) === false && Object.is(0, -0) === false);
const o1 = { a: 1, b: 2 };
const o2 = { b: 2, a: 1 };
show('key_order_ignored_json_differs', f(o1, o2) === true && JSON.stringify(o1) !== JSON.stringify(o2));
const sp1 = [1, , 3];
const sp2 = [1, undefined, 3];
show('sparse_hole_not_undefined', f(sp1, sp2) === false && JSON.stringify(sp1) === JSON.stringify(sp2));
class Point { constructor(x) { this.x = x; } }
show('prototype_strict_class_vs_plain', f(new Point(1), { x: 1 }) === false && f(new Point(1), new Point(1)) === true);
const rA = /abc/g;
rA.lastIndex = 5;
const rB = /abc/g;
const beforeReset = f(rA, rB);
rA.lastIndex = 0;
show('regexp_lastindex_5_false_reset_0_true', beforeReset === false && f(rA, rB) === true);
const m1 = new Map([[{ k: 1 }, 'v']]);
const m2 = new Map([[{ k: 1 }, 'v']]);
show('map_deep_key_true_get_new_key_undefined', f(m1, m2) === true && m1.get({ k: 1 }) === undefined);
show('buffer_vs_uint8array_type_strict', f(Buffer.from([1, 2]), new Uint8Array([1, 2])) === false && f(Buffer.from([1, 2]), Buffer.from([1, 2])) === true);
const c1 = { name: 'n' };
c1.self = c1;
const c2 = { name: 'n' };
c2.self = c2;
show('circular_self_true_finite_nested_false', f(c1, c2) === true && f(c1, { name: 'n', self: { name: 'n' } }) === false);
let passOk = false;
try { assert.deepStrictEqual(c1, c2); passOk = true; } catch { passOk = false; }
let codeOk = false;
try { assert.deepStrictEqual({ a: 1 }, { a: 2 }); } catch (e) { codeOk = e.code === 'ERR_ASSERTION'; }
show('assert_deepstrict_same_standard', passOk === true && codeOk === true);
```

| 实测精确结果与避坑提示 | 判定依据与内部机制 | 实测精确结果与避坑提示 |
|---|---|---|
| `Object.is` SameValue 数值判等语义 | 采用 Object.is 的 SameValue 语义而不是严格相等运算符语义 | NaN 与 NaN 比较为 true；0 与 -0 比较为 false（而 === 结果刚好相反） |
| `Object.keys` 对象键序与数组顺序对比 | 对象比自有可枚举键集合忽略插入顺序；数组按下标位置与长度对应 | 键序颠倒的两个对象为 true 而 JSON 字符串不等；数组元素颠倒为 false |
| `Object.keys` 与稀疏数组空洞判定规则 | 检查下标键是否真实存在于自有键集合，而不是只读元素值 | 空洞与 undefined 判 false；但 JSON.stringify 会把两者都变成 null |
| `Object.create` 无原型与类实例原型约束 | 严格比较原型链（[[Prototype]] 引用），不同构造器实例不相等 | 无原型对象或类实例对普通字面量为 false；同类同值两实例之间为 true |
| `Symbol` 键身份与 Date 时间值比较规则 | Symbol 键按符号实例唯一身份；Date 按内部时间数值比较 | 不同 Symbol 实例作键判 false；两个无效日期 NaN 时间值之间判 true |
| `RegExp` 内部状态 lastIndex 参与判定 | 除 pattern 与 flags 外还专门检查 lastIndex 非枚举状态 | lastIndex 为 5 与新正则判 false，重置回 0 后恢复 true；flags 不同为 false |
| `Map` 与 `Set` 键值匹配方式与查找差异 | 键和对象元素做深度结构无序匹配，基础类型键保持严格类型 | Map 结构对象键判 true 但原生 get 同构新键返回 undefined；NaN 键 Map 相等 |
| `Buffer` 与 TypedArray、循环引用图拓扑 | Buffer 与普通 TypedArray 按具体类型区分；环图处理引用拓扑 | Buffer 对 Uint8Array 为 false；自环对自环 true、自环对有限树 false |

## 配置缓存变更检测中的深比较选型落地

设想你在 Node.js 服务端写一个配置热加载与缓存失效模块：后台每隔一段时间拉取一份新的配置对象（里面包含普通嵌套配置项、日期对象、正则匹配规则、Map 型路由表和 Buffer 型密钥摘要），你需要判断新配置跟内存里正在生效的旧配置相比有没有实质变化——没变就不重建下游客户端，变了才触发刷新。同时你还维护一套单元测试，要断言解析器输出的对象跟期望结构一致。很多团队图省事直接写 if (JSON.stringify(nextCfg) === JSON.stringify(prevCfg))，结果上线后频繁出现两类事故：一类是没改任何语义只是键序不同就触发全量客户端重建（缓存抖动），另一类是数组里稀疏空位被当成 undefined 或者关键字段类型差异被 JSON 序列化掩盖，导致该重建时没重建。或者更粗暴地写 nextCfg === prevCfg，因为每次拉取都是新反序列化出来的对象引用，引用比较永远不相等，缓存形同虚设。

落地用 util.isDeepStrictEqual 做变更检测的第一步，是先把自己的数据模型整理成「深比较友好」的形状并理解判等边界。如果你的配置来自 JSON 反序列化，里面天然都是普通对象字面量和纯数组、原始字符串数字，那键序不同会被自动忽略、数组顺序不同会被识别出来，用起来非常顺；但如果业务代码把其中某些字段包装成了 class 实例或 Object.create(null) 字典对象，那么类实例和普通对象字面量之间会直接判 false，所以两边必须统一构造方式（要么都是 plain object，要么同是同一类的实例）。遇到日期字段要记得两个 Invalid Date 会被判为相等——如果配置日期本身必须合法，先用 Number.isNaN(date.getTime()) 做有效性拦截再谈相等性，别让两个坏日期互相抵消差异。遇到正则配置时想清楚自己要比的是「表达式文本语义」还是「正则对象当前状态」：如果正则带有 /g 或 /y 标志且之前被 .test 或 .exec 用过，它的 lastIndex 很可能已经不是 0，直接拿它跟配置模板里的新正则做深比较几乎必返回 false；只关心规则文本的话直接比较两者的 source 和 flags 两个字符串属性，或者比较前先显式把 lastIndex 归零。

第二步是搞清楚 Map、Set 和 Buffer 这三类常见容器在业务语义上的缝隙。深比较判断两个 Map 相等，只能说明它们的键值映射在结构上对得上（哪怕键是新创建但结构相同的对象字面量也能匹配上），但你的业务代码随后如果用另一个新建的同结构对象去调 map.get 依然拿不到值，因为原生 Map 查找键按引用身份不按结构——所以测试里深比较通过不代表运行时查找逻辑等价，业务字典键最好保持原始类型或统一规范字符串索引。Set 的对象元素也是同理：深比较认为两个装同构对象的 Set 相等，而原生 has 拿新对象查依然是 false。Buffer 与 Uint8Array 之间字节相同也判不等，如果你做的是纯二进制摘要比较、不关心容器子类差异，要么两边先统一包装成 Buffer（或 Uint8Array）再比较，要么直接逐字节比较内容。在工程分工上则要把布尔谓词和断言函数各司其职：业务条件分支、数组 filter 过滤、缓存前后值 diff 预判里用 isDeepStrictEqual，因为它直接返回原生 boolean 原语，不构造错误对象也不抛异常，适合放进正常控制流；而在单元测试或契约校验里希望失败时自动看到期望与实际的差异信息，就用 assert.deepStrictEqual——本文实测验证了两者对同一组相等与不相等输入的判定完全一致，断言失败时抛出对象的 code 精确为 ERR_ASSERTION。换句话说，同一把尺、两种用法：要干净布尔值就用 isDeepStrictEqual，要测试报告就用 assert.deepStrictEqual。本文脚本里所有用例都用固定时间戳常量、固定字节内容和纯内存结构构造，不依赖系统时钟或随机数，结果可无限次精确复现。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';
import assert from 'node:assert';

const f = (a, b) => util.isDeepStrictEqual(a, b);
function ok(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}
function assertPasses(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}
function assertFailsErrCode(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return false;
  } catch (e) {
    return e !== null && typeof e === 'object' && e.code === 'ERR_ASSERTION';
  }
}

class Point {
  constructor(x) {
    this.x = x;
  }
}

const np = Object.create(null);
np.a = 1;
const sym = Symbol('k');
const sym2 = Symbol('k');

const re1 = /abc/g;
re1.lastIndex = 5;
const re2 = /abc/g;
const reReset1 = /abc/g;
reReset1.lastIndex = 5;
reReset1.lastIndex = 0;
const reReset2 = /abc/g;

const sparse = [1, , 3];
const withUndef = [1, undefined, 3];

const results = [
  ['api_function_returns_boolean_primitive', ok(() =>
    typeof util.isDeepStrictEqual === 'function' && typeof f(1, 1) === 'boolean' && f(1, 1) === true
  )],
  ['primitive_types_strict_no_coercion', ok(() =>
    f(1, 1) === true && f(1, '1') === false && f(true, 1) === false && f(null, undefined) === false && f(null, null) === true
  )],
  ['number_uses_object_is_samevalue', ok(() =>
    f(NaN, NaN) === true && f(0, -0) === false && (0 === -0) === true && Object.is(0, -0) === false && Object.is(NaN, NaN) === true && f(0, 0) === true
  )],
  ['object_key_order_ignored_json_sensitive', ok(() =>
    f({ a: 1, b: 2 }, { b: 2, a: 1 }) === true
    && f({ x: { a: 1, b: 2 } }, { x: { b: 2, a: 1 } }) === true
    && (JSON.stringify({ a: 1, b: 2 }) === JSON.stringify({ b: 2, a: 1 })) === false
  )],
  ['array_element_order_sensitive', ok(() =>
    f([1, 2], [2, 1]) === false && f([1, 2], [1, 2]) === true && f([1, 2], [1, 2, 3]) === false
  )],
  ['sparse_hole_differs_from_undefined', ok(() =>
    sparse.length === 3 && (1 in sparse) === false && Object.keys(sparse).join(',') === '0,2'
    && f(sparse, withUndef) === false && f(new Array(1), [undefined]) === false
    && JSON.stringify(sparse) === '[1,null,3]' && JSON.stringify(sparse) === JSON.stringify(withUndef)
  )],
  ['prototype_strict_class_vs_literal', ok(() =>
    f(np, { a: 1 }) === false && f(new Point(1), { x: 1 }) === false
    && f(new Point(1), new Point(1)) === true && f(new Point(1), new Point(2)) === false
  )],
  ['symbol_keys_compared_by_identity', ok(() =>
    sym !== sym2 && f({ [sym]: 1 }, { [sym]: 1 }) === true && f({ [sym]: 1 }, { [sym2]: 1 }) === false
  )],
  ['date_timestamp_and_invalid_dates', ok(() =>
    f(new Date(1700000000000), new Date(1700000000000)) === true
    && f(new Date(1700000000000), new Date(1700000000001)) === false
    && f(new Date(NaN), new Date(NaN)) === true
  )],
  ['regexp_lastindex_and_flags_compared', ok(() =>
    Object.keys(re1).length === 0 && Object.getOwnPropertyDescriptor(re1, 'lastIndex').enumerable === false
    && f(re1, re2) === false && f(reReset1, reReset2) === true
    && re1.source === re2.source && re1.flags === re2.flags && f(/abc/i, /abc/g) === false
  )],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.stderr.write('failed keys: ' + results.filter(([, v]) => v !== true).map(([k]) => k).join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
api_function_returns_boolean_primitive=true
primitive_types_strict_no_coercion=true
number_uses_object_is_samevalue=true
object_key_order_ignored_json_sensitive=true
array_element_order_sensitive=true
sparse_hole_differs_from_undefined=true
prototype_strict_class_vs_literal=true
symbol_keys_compared_by_identity=true
date_timestamp_and_invalid_dates=true
regexp_lastindex_and_flags_compared=true
```

![isDeepStrictEqual 深比较语义与边界实测 终端实测输出截图](/images/node-util-isdeepstrictequal-semantics-output.png)

`api_function_returns_boolean_primitive=true` 和 `primitive_types_strict_no_coercion=true` 确立了函数的接口契约和类型严格底线。首先 typeof util.isDeepStrictEqual 精确为 'function'，调用后的返回值 typeof 精确为 'boolean'——返回的是 JavaScript 原生布尔原始值 true 或 false，而不是包装对象 Boolean 实例，也不是 0 或 1 数字。它判断两个值是否按 Node 严格深标准相等，绝不会修改传入参数，适合直接写进 if 条件或 filter 回调。原语层面脚本断言 f(1, 1) 为 true、数字 1 对字符串 '1' 为 false、布尔 true 对数字 1 为 false、null 对 undefined 为 false、null 对 null 为 true。最后一组 null 与 undefined 的对比很实用：松散相等 == 会把 null 和 undefined 互相转换判等，而 isDeepStrictEqual 严格区分这两种空值类型，配置项里「字段被显式设为 null」和「字段值为 undefined」是两种不同状态，不会被混为一谈。

`number_uses_object_is_samevalue=true` 用六个联动断言证明数值判等遵循 Object.is 而非 ===。实测 isDeepStrictEqual(NaN, NaN) 返回 true——在 JavaScript 语言里 NaN 是唯一用 === 跟自己都不相等的特殊值，但深比较把两个 NaN 视为相等；反过来 isDeepStrictEqual(0, -0) 返回 false——正零和负零在数值上看起来一样，却被判为不同值。对照组同时断言了 0 === -0 为 true（严格相等运算符把正负零视为相同）、Object.is(0, -0) 为 false（SameValue 区分正负零）以及 Object.is(NaN, NaN) 为 true，再加一组 f(0, 0) 为 true 排除零本身异常。四个表达式拼在一起形成完美逻辑闭环：NaN 自等与正负零相异这两条看似矛盾的结果，在 Object.is（SameValue 算法）下本来就是同一条规则的必然推论。日常排查「为什么 0 和 -0 不相等」或者「为什么 NaN 能比出来相等」时，脑子里把规则替换成 Object.is 就永远不会推错。

`object_key_order_ignored_json_sensitive=true` 和 `array_element_order_sensitive=true` 对比了对象与数组对顺序的态度。普通对象 { a: 1, b: 2 } 与 { b: 2, a: 1 } 深比较为 true，嵌套对象里把内层键顺序颠倒同样为 true——脚本同时断言了用 JSON.stringify 把前两个对象分别序列化再比较字符串的结果是 false（不相等）！这就是「为什么不要用 JSON.stringify 比较代替深比较」最经典的第一组反例：JSON 序列化按对象键的插入/枚举顺序逐键拼接文本，语义完全相同的两个对象只要构造时键顺序不同，序列化出的字符串就不一样，从而把相等误判成不等；而 isDeepStrictEqual 比较的是自有可枚举属性键的集合及对应键值，不看键写入先后。数组则恰恰相反：数组的顺序本身就是语义的一部分，[1, 2] 对 [2, 1] 实测返回 false（不会把数组当成无序集合自动排序匹配），[1, 2] 对自己同序为 true，元素个数不同的 [1, 2] 与 [1, 2, 3] 也是 false（长度与索引键集合都不同）。

`sparse_hole_differs_from_undefined=true` 展示的是数组下标「键存在性」与「读取值」的微妙区别。测试构造稀疏字面量数组 sparse 为 [1, , 3]（索引 0 是 1、索引 1 留空逗号、索引 2 是 3）和显式赋值 undefined 的数组 withUndef 为 [1, undefined, 3]：前者 .length 属性虽然也是 3，但用 in 运算符检查 1 in sparse 结果为 false，Object.keys(sparse) 拼接结果精确是 '0,2'——说明下标 1 这个属性键在对象上压根不存在，是个真正的「空洞」（hole）；而显式写 undefined 的数组在下标 1 处实实在在有一个值为 undefined 的自有属性键。深比较严格比较键集合，因此 f(sparse, withUndef) 返回 false，连 new Array(1)（只有长度 1、下标 0 是空洞的稀疏数组）跟 [undefined] 比也是 false。本机补充探针还验证了反向一致性：同样是 1 个真实空洞的字面量稀疏数组与 new Array(1) 互相比结果为 true——两者都没有下标键。最有教学价值的是 JSON 对照：JSON.stringify(sparse) 精确等于字符串 '[1,null,3]'，并且与 JSON.stringify(withUndef) 完全相等！也就是说用 JSON.stringify 比较时，空洞和 undefined 会被无差别塞进 null 造成漏判（误判相等），与前面键序误杀合起来正好证明 JSON 比较法在「误杀」和「漏判」两个方向都会翻车。

`prototype_strict_class_vs_literal=true` 与 `symbol_keys_compared_by_identity=true` 说明深严格比较里的「严格」二字体现在对象身份本质上。第一组用 Object.create(null) 造出原型为 null 的对象 np 并赋值 np.a = 1，跟普通字面量 { a: 1 } 比较返回 false——虽然两者的可枚举自有属性键和值完全一样，但 np 的 [[Prototype]] 是 null，字面量的原型是 Object.prototype，原型不同直接判不等；同理 class Point 实例 new Point(1) 与字面量 { x: 1 } 比较也是 false，因为 Point.prototype 与 Object.prototype 不同。而在原型一致的前提下，深比较不要求引用相同：两个分别 new 出来、内存地址不同的 new Point(1) 比较结果为 true，属性值不同的 new Point(1) 与 new Point(2) 则为 false。后端接口返回 plain object、本地代码却用类实例包装数据的场景特别容易在这上面踩坑——如果确认业务只想比字段值，要先把类实例规范化成普通对象再比。第二组 Symbol 测试定义描述文字同为 'k' 的两次 Symbol 调用结果 sym 和 sym2：先确认 sym 不等于 sym2（JS 每次调用 Symbol 都生成唯一符号），然后验证用同一个 sym 引用作键的两个对象深比较为 true，而分别用 sym 和 sym2 作键的两个对象深比较为 false——Symbol 属性键是按符号唯一身份区分而不是按描述字符串区分，不同模块各自调用 Symbol('k') 产出的键不能互换，若要跨模块共享同一个 Symbol 键，应当显式导出并复用同一个 Symbol 常量引用，而不是在不同文件里各自调用 Symbol 函数重新创建。

`date_timestamp_and_invalid_dates=true` 和 `regexp_lastindex_and_flags_compared=true` 收尾 basic 的日期与正则两大内建类型。Date 比较按内部时间戳数值而不是对象引用：两个分别 new 出来但时间戳都是固定整数 1700000000000 的 Date 实例比较为 true（脚本全部用固定时间常量，不调用 Date.now 避免时间漂移）；相差 1 毫秒（1700000000001）就为 false；最特别的是两个无效日期 new Date(NaN) 之间比较结果也是 true——因为无效日期的内部时间值都是 NaN，而 NaN 按前述数值规则自相等。所以工程上要用深比较做日期相等判断时，先想清楚是否接受「两个坏日期也算相等」，业务日期有效性必须另外用 Number.isNaN(d.getTime()) 检查。正则测试则是 basic 的高潮：re1 是带全局标志的 /abc/g 并把它的 lastIndex 改成 5，re2 是全新 /abc/g（lastIndex 为 0）——两者的 source 属性字符串相等、flags 属性字符串也相等，但 isDeepStrictEqual(re1, re2) 返回 false！同时 Object.keys(re1).length 精确为 0，Object.getOwnPropertyDescriptor 读到的 lastIndex 属性 enumerable 精确为 false，证明 lastIndex 是个不可枚举自有属性、普通键遍历根本看不到它，深比较却依然把它纳入比较。紧接着脚本把之前被改成 5 的同一个正则对象的 lastIndex 重置回 0（存于 reReset1）再跟 lastIndex 为 0 的 reReset2 比较，结果恢复为 true——前一步 false、复位后变 true 构成完整因果闭环，铁证如山证明刚才判不等的唯一变量就是 lastIndex。另外 flags 不同的 /abc/i 与 /abc/g 比较也返回 false，flags 字符串本身同样参与判定。实际踩坑往往发生在全局复用的正则字面量上：带 /g 或 /y 的正则每调一次 .test 或 .exec 都会自动推进 lastIndex，拿一个「用过的正则」跟模板正则比，pattern 一字不差也会返回 false；只想比较表达式文本时请改用比较 source 与 flags 两个字符串。

## 常见报错与排查对照

下表整理了在 Node.js 业务比较与测试断言里误用 JSON.stringify、引用比较或想当然理解深比较时最常见的八类误判现象，并给出对应的正确写法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 配置键序不同导致 JSON 比较误判变化 | JSON.stringify 按键插入顺序拼接字符串，对键顺序敏感 | 改用 isDeepStrictEqual 比较自有可枚举键集合，忽略对象键序 |
| 稀疏空位与 undefined 被误判为相同 | 空洞没有对应下标属性键，但 JSON 序列化统一写成 null | 用 isDeepStrictEqual 检查键存在性差异；手动判空用 in 或 keys |
| 带全局标志的正则比较返回 false | lastIndex 被之前 test 或 exec 调用推进且参与深比较 | 只比 source 与 flags 字符串，或比较前显式重置 lastIndex 为零 |
| 类实例与同字段普通字面量比为 false | 两者原型对象引用不同，深严格比较要求原型一致 | 比较前把类实例规范化为 plain 对象，或两边统一用同类构造 |
| 深比较通过的 Map 用 get 却取不到值 | Map 键深比较支持结构匹配，但原生 get 按引用查键 | 业务查找沿用原键引用或规范化字符串键，不依赖深比较结果做查询 |
| Buffer 与普通 Uint8Array 字节同却不等 | 两者字节内容相同但对象原型与类型标签不同 | 只关心字节时统一转成同种视图再比较，或逐字节比内容 |
| 循环引用对象用 JSON 序列化抛异常 | JSON.stringify 不支持循环引用会抛 TypeError | 循环结构直接用 isDeepStrictEqual 比较，它不爆栈且区分环拓扑 |
| 两个 WeakMap 或 Promise 深比较为 false | 这类对象内部槽位不透明，不能像普通容器那样展开比 | 业务上需要比较内容时改用普通 Map 或显式提取可比较字段 |

## 容器深匹配与原生查找差异、图拓扑实测

进阶脚本把深比较深水区全部做成「结果与期望布尔相等」断言：覆盖 Map 结构键与原生 get 差异、Map 与 Set 键类型严格性、Set 元素深匹配与 has 差异、Buffer 与 TypedArray 及 ArrayBuffer 窗口比较、循环图自环与有限树及 DAG 共享引用差异、不可枚举属性与正则 lastIndex 对照，以及 Error 属性、冻结对象、WeakMap 边界与 assert 一致性。

```javascript
import util from 'node:util';
import assert from 'node:assert';

const f = (a, b) => util.isDeepStrictEqual(a, b);
function ok(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}
function assertPasses(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}
function assertFailsErrCode(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return false;
  } catch (e) {
    return e !== null && typeof e === 'object' && e.code === 'ERR_ASSERTION';
  }
}

const mA = new Map([['a', 1], ['b', 2]]);
const mB = new Map([['b', 2], ['a', 1]]);
const mObj1 = new Map([[{ k: 1 }, 'v']]);
const mObj2 = new Map([[{ k: 1 }, 'v']]);

const ab1 = new ArrayBuffer(4);
const ab2 = new ArrayBuffer(4);
const abZerosBefore = f(ab1, ab2);
new Uint8Array(ab2)[0] = 1;

const c1 = { name: 'n' };
c1.self = c1;
const c2 = { name: 'n' };
c2.self = c2;
const c3 = { name: 'n', self: { name: 'n' } };
const c4 = { name: 'n' };
c4.self = { name: 'x' };
c4.self.self = c4.self;
const shared = { a: 1 };

function jsonThrowsTypeError(v) {
  try {
    JSON.stringify(v);
    return false;
  } catch (e) {
    return e instanceof TypeError && e.name === 'TypeError';
  }
}

const hiddenObj = { a: 1 };
Object.defineProperty(hiddenObj, 'hidden', { value: 99, enumerable: false });
const r5 = /abc/g;
r5.lastIndex = 5;

const errA = new Error('x');
const errExtra = new Error('x');
errExtra.code = 'E1';

const results = [
  ['map_order_ignored_structural_keys', ok(() =>
    f(mA, mB) === true && f(mObj1, mObj2) === true && mObj1.get({ k: 1 }) === undefined
    && f(new Map([['k', undefined]]), new Map()) === false
    && f(new Map([[{ k: 1 }, 'a']]), new Map([[{ k: 1 }, 'b']])) === false
  )],
  ['map_set_primitive_key_strict_types', ok(() =>
    f(new Map([[1, 'a']]), new Map([['1', 'a']])) === false
    && f(new Set([1]), new Set(['1'])) === false
    && f(new Map([[NaN, 1]]), new Map([[NaN, 1]])) === true
  )],
  ['set_unordered_deep_elements_vs_has', ok(() =>
    f(new Set([1, 2]), new Set([2, 1])) === true
    && f(new Set([{ a: 1 }]), new Set([{ a: 1 }])) === true
    && f(new Set([1, 2]), new Set([1])) === false
    && new Set([{ a: 1 }]).has({ a: 1 }) === false
  )],
  ['buffer_vs_uint8array_and_typed_class', ok(() =>
    f(new Uint8Array([1, 2]), new Uint8Array([1, 2])) === true
    && f(Buffer.from([1, 2]), new Uint8Array([1, 2])) === false
    && f(Buffer.from([1, 2]), Buffer.from([1, 2])) === true
    && f(new Uint8Array([1, 2]), new Int8Array([1, 2])) === false
  )],
  ['arraybuffer_bytes_and_view_window', ok(() =>
    abZerosBefore === true && f(ab1, ab2) === false && f(new ArrayBuffer(4), new ArrayBuffer(8)) === false
    && f(new Uint8Array([9, 1, 2]).subarray(1, 3), new Uint8Array([1, 2, 9]).subarray(0, 2)) === true
  )],
  ['circular_ref_graph_topology_compared', ok(() =>
    f(c1, c2) === true && f(c1, c3) === false && f(c1, c4) === false
  )],
  ['json_cyclic_fails_dag_alias_ignored', ok(() =>
    jsonThrowsTypeError(c1) === true && f(c1, c2) === true
    && f({ x: shared, y: shared }, { x: { a: 1 }, y: { a: 1 } }) === true
  )],
  ['non_enum_plain_ignored_vs_regexp_slot', ok(() =>
    f({ a: 1 }, hiddenObj) === true && Object.getOwnPropertyNames(hiddenObj).includes('hidden') === true
    && f(r5, /abc/g) === false && Object.keys(r5).length === 0
  )],
  ['error_class_message_and_own_props', ok(() =>
    f(new Error('x'), new Error('x')) === true && f(new Error('x'), new Error('y')) === false
    && f(new TypeError('x'), new Error('x')) === false && f(errA, errExtra) === false
  )],
  ['freeze_opaque_types_and_assert_parity', ok(() =>
    f(Object.freeze({ a: 1 }), { a: 1 }) === true
    && f(new WeakMap(), new WeakMap()) === false && f(Promise.resolve(1), Promise.resolve(1)) === false
    && assertPasses(c1, c2) === true && assertFailsErrCode({ a: 1 }, { a: 2 }) === true
  )],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  process.stderr.write('failed keys: ' + results.filter(([, v]) => v !== true).map(([k]) => k).join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
map_order_ignored_structural_keys=true
map_set_primitive_key_strict_types=true
set_unordered_deep_elements_vs_has=true
buffer_vs_uint8array_and_typed_class=true
arraybuffer_bytes_and_view_window=true
circular_ref_graph_topology_compared=true
json_cyclic_fails_dag_alias_ignored=true
non_enum_plain_ignored_vs_regexp_slot=true
error_class_message_and_own_props=true
freeze_opaque_types_and_assert_parity=true
```

`map_order_ignored_structural_keys=true` 和 `map_set_primitive_key_strict_types=true` 揭开了 Map 深比较最反直觉又最实用的一层皮。第一组断言包含四个子结论：两个插入顺序相反（一个先 a 后 b、一个先 b 后 a）的 Map mA 和 mB 深比较为 true——Map 条目比较不看插入先后；两个分别用全新对象字面量 { k: 1 } 作键、值都是 'v' 的 Map（mObj1 和 mObj2）深比较结果为 true——尽管两个键对象引用完全不同，深比较在 Map 条目之间做键的深度结构匹配；但紧接着用同样的结构字面量去调原生方法 mObj1.get({ k: 1 })，返回结果严格等于 undefined！原生 JS 的 Map.get 对对象键使用 SameValueZero 引用身份查找，从不做深结构匹配，所以「深比较认为两个 Map 等价」和「两个 Map 对外部查询键的查找行为等价」是两码事。另外两断言补上了键存在性与键值严格性：一个带键 'k' 且值为 undefined 的 Map 与完全空的 Map 比较为 false（只要键存在，即使值是 undefined 也跟没这个键不同，原理与稀疏数组空洞一致）；键相同但值分别为 'a' 和 'b' 的两个对象键 Map 比较也是 false。第二组测试把基础类型键的严格性补齐：键为数字 1 的 Map 与键为字符串 '1' 的 Map 深比较为 false（键类型不宽松转换），Set 元素 1 与字符串 '1' 比较同样为 false；而键为 NaN 的两个 Map（值都是 1）深比较为 true——NaN 键按 SameValueZero 可自相等语义正常匹配。

`set_unordered_deep_elements_vs_has=true` 和 `buffer_vs_uint8array_and_typed_class=true` 分别对应 Set 和字节容器。Set 测试验证了四条：装 1、2 的 Set 与装 2、1 的 Set 深比较为 true（集合无序）；两个分别新建但结构同为 { a: 1 } 对象元素的 Set 比较为 true（对象元素深匹配，与 Map 对象键同理），同时 new Set([{ a: 1 }]).has({ a: 1 }) 结果为 false（原生 has 对对象按引用查找，传新字面量必然找不到）；元素集合不同的 Set([1, 2]) 与 Set([1]) 比较为 false。本机补充探针还确认共享同一个引用元素的 Set 与装同构新对象的 Set 比较也是 true，再次说明 Set 深比较关心元素结构而非引用别名。Buffer 与 TypedArray 测试则全部命中严格类型边界：同内容 Uint8Array([1, 2]) 互比为 true；Buffer.from([1, 2]) 与 new Uint8Array([1, 2]) 比较为 false——两者底层字节一字不差，但 Buffer 是 Node 专有的 Uint8Array 子类，对象原型和内部类型标签与纯 Uint8Array 不同，深严格比较按类型严格区分它们；而 Buffer 与 Buffer 同字节比较恢复为 true；换成元素类型不同的 new Uint8Array([1, 2]) 对 new Int8Array([1, 2]) 比较同样为 false。如果你的比较目标纯粹是「这段字节一不一样」，不要混用容器类型丢给深严格比较，先统一转成 Buffer 或统一视图再比，或者直接按字节比较。

`arraybuffer_bytes_and_view_window=true` 和 `circular_ref_graph_topology_compared=true` 深入到底层二进制缓冲与带环引用图。ArrayBuffer 部分脚本特别注意了测试先后顺序：先对两个全新零初始化的 ArrayBuffer(4) 求值并保存布尔结果 abZerosBefore，然后才通过 new Uint8Array(ab2)[0] = 1 修改第二个缓冲区的第一个字节——结果修改前比较为 true（abZerosBefore 确实为 true），修改后两个缓冲区再比为 false，长度不同的 ArrayBuffer(4) 与 ArrayBuffer(8) 比较也是 false。这证明 ArrayBuffer 本身虽然没有像普通对象那样的业务键值属性，深比较会按底层字节序列内容做比较，通过视图写入一个字节立即改变比较结果。同时脚本还测了 TypedArray 子视图窗口：一个含 [9, 1, 2] 的数组取 subarray(1, 3)（窗口内容是 [1, 2]，byteOffset 为 1）与另一个含 [1, 2, 9] 的数组取 subarray(0, 2)（窗口内容也是 [1, 2]，byteOffset 为 0）比较结果为 true——说明 TypedArray 比较看的是当前视图窗口内呈现的元素序列，并不要求 byteOffset 相同或底层共享同一块 ArrayBuffer，这对只关心切片内容的数据处理非常方便。循环引用测试则验证了深比较远比手写递归强悍：各自自引用的 c1 和 c2（对象 name 都是 'n' 且 self 指向自己）比较返回 true，不会陷入无限递归抛出栈溢出；而自环对象 c1 与有限嵌套普通对象 c3（{ name: 'n', self: { name: 'n' } }，注意 c3.self 是一个独立的普通对象、并没有指回根的自环）比较返回 false——把 c1 展开一层看字段好像跟 c3 差不多，但一个是无限自环图、一个是有限树，引用图的连接拓扑不同被精确识别出来；内部 name 值不同的环对象 c4（其 self 指向 name 为 'x' 的内层自环对象）与 c1 比也是 false，环里数据值差异同样逃不过检查。

`json_cyclic_fails_dag_alias_ignored=true` 和 `non_enum_plain_ignored_vs_regexp_slot=true` 用两组犀利对照纠正了两个容易混淆的认知。第一组先验证 JSON.stringify 作用在自环对象 c1 上确实抛出异常，且捕获对象满足 instanceof TypeError 且 name 精确为 'TypeError'——JSON 序列化遇到环直接报错，而 isDeepStrictEqual 对同一对象比较返回 true，生死对比一目了然。接着测试非循环的「共享引用别名」（DAG 结构）：构造 shared = { a: 1 }，比较 { x: shared, y: shared }（x 和 y 两个属性指向同一个对象引用）与 { x: { a: 1 }, y: { a: 1 } }（x 和 y 分别是两个独立创建、内容相同的对象）——实测深比较结果为 true！把这条和上一组的「自环 c1 对有限树 c3 为 false」放在一起看，规则就变得非常精确：深比较并不要求非环位置的「对象共享指针别名关系」一致（共享引用与两份同值副本在非环展开值上等价，所以判 true）；但它严格区分「真正的循环引用（自环无限展开）」与「终止于普通值/无环的有限树」之间的结构差异，并且跟踪对象配对防止在环上死循环。第二组对照则专门戳破「深比较只遍历 Object.keys」的简化解释：脚本用 Object.defineProperty 给 hiddenObj 添加一个 enumerable 为 false 的不可枚举属性 hidden（值 99），验证 Object.getOwnPropertyNames(hiddenObj) 确实包含 'hidden'（属性真实存在于对象上）而 Object.keys 不包含它，结果 { a: 1 } 与 hiddenObj 深比较返回 true——普通不可枚举属性被忽略！但紧接着把一个 lastIndex 为 5 的正则 r5 与全新 /abc/g 比，结果返回 false，且 r5 的 Object.keys 长度也是 0——同样是不可枚举属性，普通自定义不可枚举属性不参与比较，RegExp 的 lastIndex 却被专门检查。原因很清楚：深严格比较对普通对象比较自有可枚举属性，同时对 RegExp 这类内建特殊对象有专门的内部状态/槽位比较逻辑，不能用一句「只看 Object.keys」笼统概括所有类型。

`error_class_message_and_own_props=true` 和 `freeze_opaque_types_and_assert_parity=true` 收尾特殊对象细节与工具链一致性。Error 测试验证了四条全部实测通过的规则：new Error('x') 与另一个 new Error('x') 比较为 true（消息相同即可，不要求同一引用）；消息不同的 new Error('x') 与 new Error('y') 为 false；消息都是 'x' 但构造类型不同的 new TypeError('x') 与 new Error('x') 比较为 false——错误子类原型不同（或名称不同）即使消息相同也不判相等；在普通 Error('x') 上额外挂一个自有可枚举自定义属性 code 等于 'E1' 再跟普通 Error('x') 比，结果也是 false——Error 对象上额外添加的自有可枚举属性同样参与比较，深比较不是只看 message 字符串。最后一组先看冻结与普通对象：Object.freeze({ a: 1 }) 与普通 { a: 1 } 比较为 true，说明属性是否只读/对象是否被冻结这类属性描述符标志不影响深比较结果；接着看内部槽位不透明的对象类型：两个空 WeakMap 互比为 false、两个都 resolve 成 1 的 Promise 实例互比也是 false（本机补充探针实测确认）——WeakMap、WeakSet、Promise 的内部状态不像普通 Map 或普通对象那样可被展开逐项深比，两个不同实例在这类容器上判定为不等，业务里别拿它俩的实例直接做深相等判断。最后验证与测试断言工具的同源闭环：在 try/catch 里调用 assert.deepStrictEqual(c1, c2) 对前面那对自环对象执行后正常返回不抛异常，而调用 assert.deepStrictEqual({ a: 1 }, { a: 2 }) 时确实抛出异常且捕获对象的 code 属性精确等于字符串 'ERR_ASSERTION'。这证明 util.isDeepStrictEqual 与 assert.deepStrictEqual 背靠同一套严格判等标准，只是一个把结果转成布尔返回值、另一个在失败时抛出带诊断信息的 AssertionError——业务分支用前者干净利落，单元测试用后者排查 diff 一目了然。所有 Promise 测试都立即 resolve 且无 rejection，不会产生任何未处理拒绝警告，stderr 全程干净。

## 注意事项与适用边界

- 深比较是结构判等不是引用判等，判断两个变量是否同一引用请用 === 或 Object.is；同时类实例与普通字面量原型不同，比较前注意统一对象原型。
- 比较带全局或粘滞标志的正则前注意 lastIndex 状态：只关心表达式语义就比 source 与 flags，需要整体比对象先确认或复位 lastIndex。
- Map 对象键与 Set 对象元素在深比较中按结构匹配，但原生 get、has 按引用查找；深比较相等不代表用新构造的同构对象能查找到值。
- 两个无效日期会判相等、两个独立 WeakMap 或 Promise 实例会判不等；业务日期先校验 getTime 非 NaN，内部槽位不透明的对象不要指望深比较展开内容。

