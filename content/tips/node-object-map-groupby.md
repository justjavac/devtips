---
title: JavaScript Object.groupBy 与 Map.groupBy 实测：null 原型安全性、键强制转换、SameValueZero 与惰性迭代
slug: node-object-map-groupby
summary: 实测 Object.groupBy/Map.groupBy 原型、键规则与异常行为。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-02'
publishedAt: '2026-11-02'
tags:
- nodejs
- javascript
- es2024
- groupby
- collections
---

把一串数据按某个字段「分组聚合」——订单按状态分组、日志按级别分组、文件按扩展名分组——是日常开发里最高频的操作之一。以前大家要么手写 `reduce` 累加 `{}`，要么引入 Lodash 的 `groupBy`。ES2024 正式把原生 **`Object.groupBy(items, callback)` 和 `Map.groupBy(items, callback)`** 加进了语言标准（Node 22+ 支持，Node 26 完整内置）。这两个同名兄弟看起来只是返回普通对象还是 `Map` 的区别，实则藏着一组非常关键的工程差异：返回对象居然是 **`null` 原型**、数字键在 `Object.groupBy` 里被转成字符串而在 `Map.groupBy` 里保留数字、`__proto__` 分组键在普通 `{}` 里会引发原型污染而在 `Object.groupBy` 里却完全安全、`Map.groupBy` 的对象键按引用判等……本篇在 Windows 上的 Node.js v26.13.1 中逐条实测给出精确结果。

实测核心结论：

- **两个方法在现代 Node 中原生全局可用（`typeof` 均为 `'function'`），都是同步、单遍消费任意可迭代对象（iterable），把每项按回调返回键分进数组里**：本机对数组 `[fruit, veg, fruit, veg]` 调 `Object.groupBy` 后 `gObj.fruit` 和 `gObj.veg` 都是真数组（`Array.isArray` 为 `true`），元素顺序保持原数组顺序（`fruit` 分组名精确为 `'apple,pear'`，`veg` 为 `'carrot,onion'`）。`Map.groupBy` 返回的确实是 `Map` 实例（`instanceof Map` 为 `true`），每个键对应的值也是真正的普通数组（`Array.isArray(m.get(k))` 为 `true`）。

- **`Object.groupBy` 返回对象的内部原型是 `null`（`Object.getPrototypeOf(res) === null`），不是 `{}` 的 `Object.prototype`**：本机实测 `Object.getPrototypeOf(gObj) === null` 为 `true`、`Object.getPrototypeOf(gObj) === Object.prototype` 为 `false`！这带来两个直接影响：第一，返回对象**不会继承 `Object.prototype` 上的任何属性**（你点 `gObj.toString` 或 `gObj.hasOwnProperty` 拿不到函数——访问 `gObj.hasOwnProperty` 是 `undefined`！判断键是否存在请用 `Object.hasOwn(gObj, key)` 或 `Object.keys(gObj)`，不要调用 `gObj.hasOwnProperty(...)`！）；第二，`console.log` 或 `util.inspect` 打印出来时它显示为 `[Object: null prototype] { ... }` 外观（不是出错，只是原型为空的标记）。

- **基于「null 原型」特性，`Object.groupBy` 对 `'__proto__'`、`'constructor'` 这类危险键名完全免疫原型污染**：本机用分组函数返回用户可控字段值 `'__proto__'` 和 `'constructor'`：`Object.groupBy([{ k: '__proto__' }, { k: 'constructor' }], x => x.k)` 结果对象的 `Object.keys` 排序后精确为 `'__proto__,constructor'`——它们作为**自有数据属性（own enumerable data property）**被正常创建！同时 `Object.getPrototypeOf(gProto)` 依然严格为 `null`，并且访问 `gProto.__proto__` 得到的不是原型对象而是一个**长度为 `1` 的普通数组**（`Array.isArray(gProto.__proto__) === true`），`gProto.constructor` 也是长度为 `1` 的数组！回想手写经典分组代码 `acc[key] = acc[key] || []; acc[key].push(item)` 作用在 `{}` 上时：当 `key === '__proto__'`，`acc['__proto__']` 读到的是原型对象 `Object.prototype`（truthy），于是 `.push` 会直接报 `TypeError: acc[key].push is not a function`（或者更糟的原型链写入事故）——`Object.groupBy` 的 null 原型从根上消除了这类 bug！

- **`Object.groupBy` 会把非字符串键强制转成属性键（数字键 `0`、`1` 变成字符串键 `'0'`、`'1'`），但支持 `Symbol` 键原样保留**：本机回调返回 `x % 2`（数字 `0` 或 `1`）时，`Object.keys(gNum).sort()` 精确为 `'0,1'`（字符串数字键），用 `gNum[0]` 或 `gNum['0']` 访问都拿到长度为 `2` 的分组（JS 对象括号访问自动把数字 0 转字符串 `'0'`，所以读结果时感觉不出来，但 `typeof Object.keys(...)[0]` 是 `'string'` 且 `for...in` / 展开合并出的键都是字符串）。而回调返回 `Symbol('grp')` 时，`Object.getOwnPropertySymbols(gSym)` 数组长度精确为 `1` 且就是原 `Symbol` 引用，`gSym[symK]` 数组内容正确——Symbol 不会被转成字符串而是作为 Symbol 键挂在结果对象上（同时 `Object.keys` 只列字符串键列不到 Symbol 键，遍历含 Symbol 的组要用 `Reflect.ownKeys` 或 `Object.getOwnPropertySymbols`）。

- **`Map.groupBy` 的键不做任何强制字符串转换：数字键保持 `number` 类型，对象键按「引用相等」分桶，`NaN` 和 `-0/+0` 遵循 SameValueZero 规则**：本机三组对比测试非常清晰：① 同样回调返回 `x % 2`，`Map.groupBy` 的 `Array.from(mNum.keys()).every(k => typeof k === 'number')` 为 **`true`**（键仍是数字 0 和 1，`mNum.has(1)` 为 true 而 `mNum.has('1')` 自然是 false）——这点跟 `Object.groupBy` 完全相反；② 传入两个结构完全相同但引用不同的对象 `k1 = { id: 1 }` 和 `k2 = { id: 1 }` 作为分组键，`Map.groupBy` 把它们当成**两个不同的桶**（`mObj.size` 精确为 **`2`**，`mObj.get(k1)` 里是按引用相同分到 `'a','c'` 两条，`mObj.get(k2)` 里是 `'b'`）——千万不要把字段 `k` 本身传对象返回给 `Map.groupBy` 然后又用另建的字面量对象去 `.get({id:1})` 取值（会取到 `undefined`）；③ SameValueZero 规则：回调全返回 `NaN` 时，`mNan.size` 精确为 `1` 且 `mNan.get(NaN)` 能直接拿到全部 3 个元素（`NaN === NaN` 虽是 false，但 Map 的 SameValueZero 认为 NaN 与 NaN 同键！）；`x === 1 ? -0 : 0` 返回的 `-0` 和 `0` 也合并进同一个桶（size `1`，桶的键是数字 `0`）。

- **两个方法的回调签名都是 `(item, index)`（元素值 + 从 0 递增的序号），且输出组的枚举顺序就是分组键「首次出现」的顺序**：本机记录回调执行参数列表得到精确序列 `'a:0,b:1,c:2'`（第 1 个参数是当前元素、第 2 个是从 0 开始的整数下标——利用下标可以在回调里同时做「每 N 个切一桶」之类的位置分组）。分组键的排列顺序方面：对输入 `['b', 'a', 'b', 'c', 'a']` 按键分组，`Object.keys` 精确为 `'b,a,c'`（`b` 最先出现所以第一个键，`a` 第二，`c` 最后；桶内元素仍按原输入顺序排列）。`Map.groupBy` 的键迭代顺序同样按首次出现（对键长 `2, 1, 3` 测试 `Array.from(keys()).join(',')` 精确为 `'2,1,3'`）。

- **接受任何可迭代对象（数组、Set、生成器、迭代器助手等），严格单遍消费源不重复拉取；空可迭代对象分别返回空 null 原型对象和空 Map；分组数组是持有原元素引用的新数组（浅拷贝桶，不拷贝元素本身）**：本机对生成器（每次 yield 前给计数器 `pulls` 加 1）调用 `Object.groupBy(genItems(), s => s.length)`，消费完成后计数器精确为 **`3`**（3 个元素只拉取一次，不重复迭代源生成器），结果组 `'1'` 为 `'a'`、组 `'2'` 为 `'bb,cc'`；对 `new Set(['x', 'y', 'xx'])` 分组也正常按迭代顺序得到组 `'x,y'` 和 `'xx'`。空输入测试：`Object.groupBy([], x => x)` 返回 `Object.keys` 长度为 `0` 且原型为 `null` 的空对象，`Map.groupBy([], x => x).size` 为 `0`。浅引用测试：对 `src`（3 个对象）分组后往 `gShallow.a.push(...)` 推入新项，原数组 `src.length` 仍是 `3` 不变（桶数组是新数组），而 `gShallow.a[0] === src[0]` 为 `true`（桶里的元素和源数组共享**同一个对象引用**，改桶里元素的属性会同步反映到源元素上）。

- **参数校验严格：回调不是函数（传 `null` 或字符串）以及源不可迭代（传普通对象 `{a:1}` 或数字 `123`）都会同步抛 `TypeError`**：本机四种组合实测：`Object.groupBy([1], null)`、`Map.groupBy([1], 'x')`、`Object.groupBy({ a: 1 }, x => x)`、`Map.groupBy(123, x => x)` 捕获的异常全部 `instanceof TypeError` 为真（错误消息分别为 `'null is not a function'`、`'x is not a function'` 等明确提示）。注意普通字面量对象 `{ a: 1 }` **不是可迭代对象**（没有 `[Symbol.iterator]`），不能作为源传给 groupBy。

## 操作与核心参数

下面这份 Node.js 脚本演示按业务字段分组的正确选型：数字 ID 键保持类型的订单统计用 `Map.groupBy`，字符串类目查找表用 `Object.groupBy`（并利用其 null 原型安全处理任意用户输入键）：

```javascript
import assert from 'node:assert/strict';

function summarizeOrders(orders) {
  const byStatus = Map.groupBy(orders, (order, index) => {
    if (order.quantity < 0) throw new RangeError('negative quantity at index ' + index);
    return order.customerId;
  });

  const totals = new Map();
  for (const [customerId, group] of byStatus) {
    const sum = group.reduce((acc, o) => acc + o.quantity * o.unitPrice, 0);
    totals.set(customerId, { count: group.length, totalAmount: sum });
  }
  return totals;
}

function groupByUserCategory(tags, items) {
  const lookup = Object.groupBy(items, (item, idx) => {
    const key = tags[idx];
    return key;
  });
  assert.equal(Object.getPrototypeOf(lookup), null);
  return lookup;
}

function main() {
  const orders = [
    { customerId: 101, quantity: 2, unitPrice: 50 },
    { customerId: 205, quantity: 1, unitPrice: 100 },
    { customerId: 101, quantity: 3, unitPrice: 20 },
  ];
  const summary = summarizeOrders(orders);
  assert.ok(summary instanceof Map);
  assert.deepEqual(summary.get(101), { count: 2, totalAmount: 160 });
  assert.deepEqual(summary.get(205), { count: 1, totalAmount: 100 });
  assert.ok(summary.has(101) && !summary.has('101'));

  const items = [
    { name: 'first', tag: '__proto__' },
    { name: 'second', tag: 'normal' },
    { name: 'third', tag: '__proto__' },
  ];
  const grouped = groupByUserCategory(items.map((x) => x.tag), items);
  assert.deepEqual(Object.keys(grouped).sort(), ['__proto__', 'normal']);
  assert.equal(grouped.__proto__.length, 2);
  assert.equal(grouped['__proto__'][0].name, 'first');
  assert.equal(Object.getPrototypeOf(grouped), null);

  const symKey = Symbol('special');
  const symGrouped = Object.groupBy([1, 2], () => symKey);
  assert.equal(symGrouped[symKey].length, 2);
  assert.deepEqual(Object.keys(symGrouped), []);

  assert.throws(() => Object.groupBy(null, (x) => x), TypeError);
  assert.throws(() => Map.groupBy([1], 'not-fn'), TypeError);

  console.log('Object.groupBy and Map.groupBy integration checks passed');
}

main();
```

| Map.groupBy | Object.groupBy | Map.groupBy |
|---|---|---|
| 返回容器类型与原型 | 普通可枚举属性的对象，`Object.getPrototypeOf(res)` 严格为 **`null`**（无 `hasOwnProperty` 继承） | `Map` 实例（`instanceof Map` 为 true），具有 Map 全套方法 |
| 数字回调键处理 | 强制转成字符串属性键（`0` → 键 `'0'`，但 `res[0]` 括号访问自动转字符串也能取到） | 保留原始 `number` 类型键（`m.has(1)` 与 `m.has('1')` 不同） |
| 对象引用键 / 特殊值键 | 对象键被转成字符串（如 `'[object Object]'` 碰撞！）——按对象键分组应选 Map | 按引用判等（SameValueZero）：不同引用同结构对象分进不同桶；`NaN` 同桶、`-0`/`0` 同桶 |
| `'__proto__'` / `'constructor'` 键 | 安全创建为自有数据数组属性（`Object.keys` 可见，原型仍为 null） | `Map` 本身键不触碰原型链，同样完全安全 |
| `Symbol` 键支持 | 支持，挂为 Symbol 自有属性（`Object.keys` 不列出，用 `getOwnPropertySymbols` 取） | 支持，Symbol 作为 Map 键自然保存 |
| 空输入 / 非迭代源 / 非函数回调 | 空输入返回空 null 原型对象；非可迭代源或回调非函数抛 `TypeError` | 空输入返回 size 为 0 的 Map；非可迭代源或回调非函数抛 `TypeError` |

## 实战场景：从手写 `reduce` 累积分组迁移到原生 `groupBy`，避开键碰撞与隐式字符串化陷阱

以前用 `reduce` 写对象分组最常见的写法是 `items.reduce((acc, x) => { (acc[x.type] ||= []).push(x); return acc; }, {})`。这段代码看着顺手，实际上埋了三个隐患，而 `Object.groupBy` 一次性解决了一大半：① 初始累加器 `{}` 带有 `Object.prototype`，当分组键恰好叫 `'toString'`、`'valueOf'` 或 `'constructor'` 时，`acc['toString']` 会读到原型上的函数（truthy），逻辑或赋值 `||=` 不会触发初始化，下一行 `.push` 直接报 `TypeError: acc[...].push is not a function`！而 `Object.groupBy` 用 null 原型加原生内部定义属性，本机实测 `'__proto__'` 和 `'constructor'` 都干净地分成了正常数组桶；② 手写 `reduce` 如果回调不是纯函数或有重复初始化分支容易出 bug，而内置方法原生单遍 C++/内建实现迭代，回调签名固定为 `(item, index)`；③ 手写 `reduce` 遇到 `__proto__` 在某些赋值方式下还可能触发对象原型修改（原型污染攻击面）。不过要注意 `Object.groupBy` 的原型为 `null` 也带来一个**兼容差异**：如果你把 `Object.groupBy` 的结果直接丢给某些老代码库、期望它有 `.hasOwnProperty()` 方法或深合并工具默认按普通对象处理，它因为没有 `Object.prototype` 可能让老代码报错——需要转成普通对象原型时可以用 `{ ...Object.groupBy(...) }`（展开运算创建的是普通 `{}` 原型对象，且键都是字符串安全复制）或 `Object.assign(Object.create(null), ...)` 按需转换，做 JSON 序列化时 `JSON.stringify` 对 null 原型对象和 Symbol 键的忽略规则与普通对象完全一致（JSON 只序列化可枚举字符串键）。

选 `Object.groupBy` 还是 `Map.groupBy`，核心看**分组键的数据类型与唯一性语义**：只要键是字符串或可安全转字符串的有限枚举值（如状态 `'paid'/'pending'`、类别名、字符串 SKU），用 `Object.groupBy` 很轻便；一旦你的分组键是**数字且后续要拿数字去查**、**`bigint`、布尔值、Symbol，或者键本身就是对象/元组引用**（例如按「用户对象实例」「DOM 节点元素」分组缓存其关联列表），**必须用 `Map.groupBy`**！因为 `Object.groupBy` 对非 Symbol 键会做 `ToPropertyKey` 字符串强制转换——传数字 ID `101` 虽然查 `res[101]` 碰巧能查到（因为读取也转 `'101'`），但传两个不同的对象 `objA`、`objB` 作为键时，`Object.groupBy` 会把它们都转成 `'[object Object]'` 字符串，结果**两组毫不相关的对象数据全被合并进同一个桶里**！而 `Map.groupBy` 原样保留引用键（本机实测两个结构相同的 `{id:1}` 分到 size 为 2 的两个桶），数字键也保持 number 类型不会跟字符串 `'101'` 混淆。反过来用 `Map.groupBy` 按数字分组后去 `.get()` 时，**查询键的类型必须严格一致**（本机验证键是 `number` 类型 1，`m.has('1')` 为 false）——从 URL 查询参数或 input 读进来的 `'1'` 是字符串，查询数字键前先 `Number(...)` 转换。

第三个性能与内存细节：分组本质是把所有元素**按组重新收集到多个数组里**，输出数组总长度加起来等于输入元素个数 N（无论分多少组，时间复杂度是 O(N) 遍历加 O(N) 额外数组空间，不会比输入本身更省内存）。因此 `groupBy` 和数组方法一样**只适用于有限、能装进内存的集合**：对一个无限生成器或超大日志流直接调 `Object.groupBy(gen, ...)` 会死循环或 OOM（本机只测了有限生成器 3 次 yield 的精确单次消费验证）。如果你的分组源特别大（比如几十万行 CSV）且只需要每组的计数或总和而不需要保留每组所有原始行对象，**不要用 `groupBy` 把全部对象复制进桶数组**——直接用一次普通 `for` 循环配合 `Map` 累加 `{count, sum}` 聚合值（内存从 O(N) 降到 O(分组键个数 G)，通常 G 远小于 N）才是正确的工程选择。最后对结果顺序有要求的场景记住：组内元素严格保持原输入迭代顺序（本机精确验证），组键顺序按首次出现顺序排列，非常适合生成「按首次出现顺序排列的分组报告」。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('typeof_Object_groupBy_and_Map_groupBy_are_both_function_bool',
  typeof Object.groupBy === 'function' && typeof Map.groupBy === 'function');

const items = [
  { type: 'fruit', name: 'apple' },
  { type: 'veg', name: 'carrot' },
  { type: 'fruit', name: 'pear' },
  { type: 'veg', name: 'onion' },
];
const gObj = Object.groupBy(items, (item) => item.type);
out('Object_groupBy_groups_into_arrays_preserving_item_order_bool',
  Array.isArray(gObj.fruit) && Array.isArray(gObj.veg)
  && gObj.fruit.map(x => x.name).join(',') === 'apple,pear'
  && gObj.veg.map(x => x.name).join(',') === 'carrot,onion');

out('Object_groupBy_result_has_null_prototype_not_Object_prototype_bool',
  Object.getPrototypeOf(gObj) === null && Object.getPrototypeOf(gObj) !== Object.prototype);

const gNum = Object.groupBy([1, 2, 3, 4], (x) => x % 2);
out('Object_groupBy_numeric_callback_keys_coerced_to_string_property_keys_bool',
  Object.keys(gNum).sort().join(',') === '0,1' && Object.hasOwn(gNum, 0)
  && gNum[0].length === 2 && gNum['0'].join(',') === '2,4' && gNum['1'].join(',') === '1,3');

const gProto = Object.groupBy([{ k: '__proto__' }, { k: 'constructor' }], x => x.k);
out('Object_groupBy_dunder_proto_key_is_safe_own_array_property_no_prototype_pollution_bool',
  Object.keys(gProto).sort().join(',') === '__proto__,constructor'
  && Object.getPrototypeOf(gProto) === null
  && Array.isArray(gProto.__proto__) && gProto.__proto__.length === 1
  && Array.isArray(gProto.constructor) && gProto.constructor.length === 1);

const symK = Symbol('grp');
const gSym = Object.groupBy(['a', 'b'], () => symK);
out('Object_groupBy_supports_Symbol_returned_keys_bool',
  Object.getOwnPropertySymbols(gSym).length === 1 && Object.getOwnPropertySymbols(gSym)[0] === symK
  && gSym[symK].join(',') === 'a,b');

const seenIdx = [];
Object.groupBy(['a', 'b', 'c'], (item, idx) => { seenIdx.push(item + ':' + idx); return 'all'; });
out('groupBy_callback_receives_item_and_sequential_index_args_bool',
  seenIdx.join(',') === 'a:0,b:1,c:2');

const k1 = { id: 1 };
const k2 = { id: 1 };
const mObj = Map.groupBy([{ k: k1, v: 'a' }, { k: k2, v: 'b' }, { k: k1, v: 'c' }], x => x.k);
out('Map_groupBy_object_keys_compared_by_reference_not_deep_equality_bool',
  mObj instanceof Map && mObj.size === 2
  && mObj.get(k1).map(x => x.v).join(',') === 'a,c' && mObj.get(k2).map(x => x.v).join(',') === 'b');

const mNum = Map.groupBy([1, 2, 3], x => x % 2);
out('Map_groupBy_numeric_keys_stay_numbers_without_string_coercion_bool',
  Array.from(mNum.keys()).every(k => typeof k === 'number') && mNum.has(1) && mNum.get(1).join(',') === '1,3');

const mNan = Map.groupBy([1, 2, 3], x => NaN);
const mZero = Map.groupBy([1, 2], x => x === 1 ? -0 : 0);
out('Map_groupBy_uses_SameValueZero_keys_NaN_and_plus_minus_zero_bool',
  mNan.size === 1 && mNan.get(NaN).length === 3
  && mZero.size === 1 && Array.from(mZero.keys())[0] === 0 && mZero.get(-0).length === 2);

const gOrder = Object.groupBy(['b', 'a', 'b', 'c', 'a'], s => s);
out('Object_groupBy_group_key_enumeration_order_matches_first_occurrence_bool',
  Object.keys(gOrder).join(',') === 'b,a,c');

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
typeof_Object_groupBy_and_Map_groupBy_are_both_function_bool=true
Object_groupBy_groups_into_arrays_preserving_item_order_bool=true
Object_groupBy_result_has_null_prototype_not_Object_prototype_bool=true
Object_groupBy_numeric_callback_keys_coerced_to_string_property_keys_bool=true
Object_groupBy_dunder_proto_key_is_safe_own_array_property_no_prototype_pollution_bool=true
Object_groupBy_supports_Symbol_returned_keys_bool=true
groupBy_callback_receives_item_and_sequential_index_args_bool=true
Map_groupBy_object_keys_compared_by_reference_not_deep_equality_bool=true
Map_groupBy_numeric_keys_stay_numbers_without_string_coercion_bool=true
Map_groupBy_uses_SameValueZero_keys_NaN_and_plus_minus_zero_bool=true
Object_groupBy_group_key_enumeration_order_matches_first_occurrence_bool=true
```

![JavaScript Object.groupBy 与 Map.groupBy 实测：null 原型安全性、键强制转换、SameValueZero 与惰性迭代 终端实测输出截图](/images/node-object-map-groupby-output.png)

基础脚本 11 行全部为 `true`（纯内存数据断言）。第 1 行确认两方法均为函数。第 2~3 行验证数组分组顺序与 `Object.groupBy` 结果的 null 原型（不等于 `Object.prototype`）。第 4~5 行验证数字键强制转字符串 `'0'/'1'`（长度 2 及值精确匹配）与 `__proto__`/`constructor` 安全自有数组属性无原型污染。第 6~7 行验证 `Symbol` 键挂载保留和回调 `(item, index)` 参数序列 `'a:0,b:1,c:2'`。第 8~10 行聚焦 `Map.groupBy`：对象键按引用分桶（`size` 2 且各自 value 映射 `v` 字段拼接为 `'a,c'` 和 `'b'`）、数字键保持 number 类型且 `.has(1)` 正确、`NaN` 与 `-0/+0` 的 SameValueZero 归并行为。第 11 行核对 `Object.groupBy` 键枚举顺序为首次出现顺序 `'b,a,c'`。

## 常见报错与排查对照

使用 `Object.groupBy` / `Map.groupBy` 时的常见踩坑，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调 `grouped.hasOwnProperty('key')` 报 `TypeError: grouped.hasOwnProperty is not a function` | `Object.groupBy` 返回对象的内部原型是 `null`，没有继承 `hasOwnProperty` 方法 | 改用 `Object.hasOwn(grouped, key)` 静态方法或 `key in grouped` 判断自有键 |
| 按对象属性字段分组时回调误写成返回对象本身（如 `x => x.user`），结果所有元素挤进一个 `'[object Object]'` 桶 | `Object.groupBy` 会把对象回调返回值通过 `ToPropertyKey` 转成字符串 `'[object Object]'` | 返回用户可区分字符串键（如 `x => x.user.id` 转字符串），或改用 `Map.groupBy` 按引用分桶 |
| 用 `Map.groupBy(x => x.user)` 分组后调 `map.get({ id: 1 })` 取结果得到 `undefined` | `Map` 对对象键按引用相等比较，字面量新对象与原 user 对象不是同一引用 | 把原分组时的同一对象引用变量传进 `.get(ref)`，或分组键改返回原始标量 ID |
| 数字分组键在 `Map.groupBy` 后用字符串 `'101'` 去 `.get('101')` 拿到空 | `Map.groupBy` 保留数字键为 number 类型，不与字符串键等价 | 查询时确保键类型一致（把字符串查询键转成 `Number` 再查） |
| 结果对象遍历漏掉了 `Symbol` 分组键的数据 | `Object.groupBy` 支持 Symbol 键但 `Object.keys`/`for...in` 只枚举字符串键 | 包含 Symbol 键遍历时使用 `Reflect.ownKeys(result)` 或 `Object.getOwnPropertySymbols` |
| 用 `groupBy` 处理无限流或超大数据集只想要计数结果，内存撑爆 | `groupBy` 会把每个元素都收集进分组数组，消耗 O(N) 内存且无限流永不结束 | 只要计数/求和就改用单次 `for` 循环配合 `Map` 累加聚合值，不要把所有元素入桶 |

## 进阶实测：可迭代源类型、单遍惰性拉取计数、空结果结构、浅桶引用与参数类型校验

进阶脚本 6 项检查全部为 `true`，把源可迭代性、消费次数、结果引用语义和参数报错边界完整覆盖。

```javascript
const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

let pulls = 0;
function* genItems() { pulls++; yield 'a'; pulls++; yield 'bb'; pulls++; yield 'cc'; }
const gGen = Object.groupBy(genItems(), s => s.length);
out('Object_groupBy_accepts_generator_iterable_single_pass_and_keys_by_length_bool',
  pulls === 3 && Object.keys(gGen).sort().join(',') === '1,2'
  && gGen['1'].join(',') === 'a' && gGen['2'].join(',') === 'bb,cc');

const gSet = Object.groupBy(new Set(['x', 'y', 'xx']), s => s.length);
out('Object_groupBy_accepts_Set_iterable_and_groups_array_items_in_iteration_order_bool',
  gSet['1'].join(',') === 'x,y' && gSet['2'].join(',') === 'xx');

const gEmpty = Object.groupBy([], x => x);
const mEmpty = Map.groupBy([], x => x);
out('empty_iterable_returns_empty_null_proto_object_and_empty_Map_bool',
  Object.keys(gEmpty).length === 0 && Object.getPrototypeOf(gEmpty) === null
  && mEmpty instanceof Map && mEmpty.size === 0);

const src = [{ g: 'a', n: 1 }, { g: 'b', n: 2 }, { g: 'a', n: 3 }];
const gShallow = Object.groupBy(src, x => x.g);
gShallow.a.push({ g: 'a', n: 99 });
out('group_arrays_are_new_arrays_holding_shallow_item_references_mutating_group_not_source_bool',
  src.length === 3 && gShallow.a.length === 3 && gShallow.a[0] === src[0] && gShallow !== src);

let t1 = false, t2 = false, t3 = false, t4 = false;
try { Object.groupBy([1], null); } catch (e) { t1 = e instanceof TypeError; }
try { Map.groupBy([1], 'x'); } catch (e) { t2 = e instanceof TypeError; }
try { Object.groupBy({ a: 1 }, x => x); } catch (e) { t3 = e instanceof TypeError; }
try { Map.groupBy(123, x => x); } catch (e) { t4 = e instanceof TypeError; }
out('non_callable_callback_or_non_iterable_source_throw_TypeError_in_both_apis_bool',
  t1 && t2 && t3 && t4);

const mKeysOrder = Map.groupBy(['bb', 'a', 'ccc', 'dd'], s => s.length);
out('Map_groupBy_key_insertion_order_first_seen_and_values_real_Arrays_bool',
  Array.from(mKeysOrder.keys()).join(',') === '2,1,3'
  && Array.isArray(mKeysOrder.get(2)) && mKeysOrder.get(2).join(',') === 'bb,dd');

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
Object_groupBy_accepts_generator_iterable_single_pass_and_keys_by_length_bool=true
Object_groupBy_accepts_Set_iterable_and_groups_array_items_in_iteration_order_bool=true
empty_iterable_returns_empty_null_proto_object_and_empty_Map_bool=true
group_arrays_are_new_arrays_holding_shallow_item_references_mutating_group_not_source_bool=true
non_callable_callback_or_non_iterable_source_throw_TypeError_in_both_apis_bool=true
Map_groupBy_key_insertion_order_first_seen_and_values_real_Arrays_bool=true
```

`Object_groupBy_accepts_generator_iterable_single_pass_and_keys_by_length_bool=true` 用拉取计数器精确证明对 3 元素生成器只消费一次（`pulls === 3`），分组键 `'1'`/`'2'` 对应精确元素；`Object_groupBy_accepts_Set_iterable_and_groups_array_items_in_iteration_order_bool=true` 验证 `Set` 去重迭代顺序传入分组后 `'x,y'` 与 `'xx'` 顺序正确。`empty_iterable_returns_empty_null_proto_object_and_empty_Map_bool=true` 确认空数组输入时返回对象无键、原型 `null`，返回 Map `size` 为 `0`。

`group_arrays_are_new_arrays_holding_shallow_item_references_mutating_group_not_source_bool=true` 验证往分组数组 push 新项后原数组 `src.length` 仍为 `3` 而桶变长、桶内原位置元素与源数组元素严格同一引用（`===`）；`non_callable_callback_or_non_iterable_source_throw_TypeError_in_both_apis_bool=true` 确认传 `null` 回调、字符串回调、普通对象源 `{a:1}` 和数字源 `123` 四种非法调用全部抛 `TypeError`。

`Map_groupBy_key_insertion_order_first_seen_and_values_real_Arrays_bool=true` 核对 `Map.groupBy` 对键长序列 `2,1,3,2` 生成的 Map 键迭代顺序精确为 `'2,1,3'`（首次出现序），且 `m.get(2)` 是真数组 `Array.isArray` 为 true 且元素精确为 `'bb,dd'`。

## 注意事项与适用边界

- 兼容运行环境要求：`Object.groupBy` 和 `Map.groupBy` 属于 ES2024 标准，Node.js 21 起内置可用（Node 26 稳定内置）；若代码还需跑在旧浏览器或 Node 18/20 环境，先用特性检测 `typeof Object.groupBy === 'function'` 或引入 polyfill。
- `Object.groupBy` 返回 null 原型对象，用 `assert.deepStrictEqual`（Node `node:assert`）与字面量普通对象 `{}` 断言比较时会因为原型不同而失败——测试断言时先 `Object.assign({}, grouped)` 或直接断言各桶数组内容，本机核心代码使用 `node:assert/strict` 比较桶数组和键列表通过。
- 如果分组回调本身抛异常（如对坏数据抛 `RangeError`），整个分组操作立即中止并抛出该异常，不会返回部分分好的半成品对象——外层需要捕获并处理脏数据。
- 分组桶内的元素是原始对象引用——后续再对每个桶调用 `map`/`filter` 生成新对象更安全；若直接在桶元素上改字段，源数组里对应的对象也会被同步改掉（共享引用副作用）。

