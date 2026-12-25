---
title: structuredClone 与 JSON 深拷贝实测：内建类型保留、原型丢失、别名拓扑与 transfer 转移
slug: node-structured-clone
summary: 实测 structuredClone 深拷贝的类型保留、循环引用、类原型丢失与 transfer 转移。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-16'
publishedAt: '2026-12-16'
tags:
- nodejs
- cli
- troubleshooting
---

JavaScript 做对象深拷贝，以前最流行的土办法是 `JSON.parse(JSON.stringify(obj))`；现在 Node.js 和现代浏览器都原生内置了全局函数 `structuredClone()`。很多文章只说它「能深拷贝 Date 和循环引用」，但真正用起来还有几个很关键的细节：**class 实例拷完 `instanceof` 会变 false 且方法全丢**；同一个子对象被两个字段引用时，`structuredClone` 保留这种共享别名关系而 JSON 会拆成两份；还能通过 `transfer` 选项把 `ArrayBuffer` 的所有权**直接转移**给副本、把原缓冲区立刻清零分离。

这篇在 Node v26.13.1 下逐项实测对比两种拷贝的真实差异。

## 操作与核心参数

日常深拷贝的标准用法与不可克隆边界：

```javascript
// 基础深拷贝：原生全局函数，无需 import 任何包
const copy = structuredClone(sourceValue);

// 拷贝 Error 实例（保留 name、message、stack）
const clonedErr = structuredClone(new TypeError('timeout'));

// 转移 ArrayBuffer 所有权（transfer）：原 buffer 立即被 detach（byteLength 变 0），副本零拷贝接管底层内存
const buf = new ArrayBuffer(1024);
const movedView = structuredClone(new Uint8Array(buf), { transfer: [buf] });
console.log(buf.byteLength); // 0 —— 原缓冲区已分离！

// 以下值不能 structuredClone，会同步抛 DataCloneError：
// - 函数 function / 箭头函数
// - Symbol 值
// - WeakMap、WeakSet、WeakRef、Promise
// 需要保留 class 方法或原型时：不要用 structuredClone 替代构造器/序列化协议，
// 可手动构造 new MyClass(copyPlain) 或使用显式的 toJSON/fromJSON 映射。
```

| 数据类型 / 场景 | `JSON.parse(JSON.stringify())` | `structuredClone()` |
|---|---|---|
| `Date` / `Map` / `Set` / `RegExp` | Date 变 ISO 字符串；Map、Set、RegExp 全变成空对象 `{}`（数据全丢） | 完整保留原生类型、内容、时戳、正则 pattern 与 flags |
| `undefined` 属性值、`NaN`、`Infinity` | `undefined` 键被直接丢弃；`NaN` 和 `Infinity` 被转成 `null` | `undefined` 键保留存在，`NaN` 与 `Infinity` 原样保留为数字特殊值 |
| 循环引用对象（`obj.self = obj`） | 直接抛 `TypeError: Converting circular structure to JSON` | 支持循环引用，副本的 self 指向副本自身而非原对象 |
| 同一子对象被多处引用（内部别名） | JSON 序列化把共享引用展开成两份**互相独立**的新对象（改变一处另一处不变） | 按引用图拓扑拷贝：副本里两个字段仍指向**同一个**克隆子对象（且与原对象无关） |
| 函数、Symbol、WeakMap、Promise、class 原型方法 | 函数与 Symbol 属性被静默丢弃（或变 null）；class 实例变普通 JSON 对象 | 函数 / Symbol / WeakMap / Promise 直接抛 `DataCloneError`（显式失败好于静默丢数据）；class 实例保留自有属性但**丢失原型与方法** |

## 基础实测：一次对比 Date/Map/Set/RegExp/循环引用/类实例/不可枚举属性的克隆结果

脚本在 Node v26 下构造含丰富内建类型、特殊数值、`undefined` 字段与嵌套数组的对象，以及独立构造的循环引用对象、`Point` class 实例和带非枚举属性的对象，分别用 JSON 往返与 `structuredClone` 做拷贝，逐项检测副本类型、结构、原型链和深改隔离性，并把不可克隆的函数异常名称打印出来断言为 `DataCloneError`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';

const original = {
  when: new Date('2026-12-16T08:00:00.000Z'),
  tags: new Set(['a', 'b']),
  map: new Map([['k1', 1], ['k2', 2]]),
  re: /ab+c/gi,
  undefVal: undefined,
  nanVal: NaN,
  infVal: Infinity,
  nested: [{ x: 1 }, { x: 2 }]
};

// JSON round-trip loses many JS types silently
const jsonClone = JSON.parse(JSON.stringify(original));
console.log('json_date_becomes_string=' + (typeof jsonClone.when === 'string' && !(jsonClone.when instanceof Date)));
console.log('json_set_becomes_empty_object=' + (typeof jsonClone.tags === 'object' && Object.keys(jsonClone.tags).length === 0 && !(jsonClone.tags instanceof Set)));
console.log('json_map_becomes_empty_object=' + (jsonClone.map instanceof Map === false && Object.keys(jsonClone.map).length === 0));
console.log('json_regex_lost_to_empty_obj=' + (Object.keys(jsonClone.re).length === 0));
console.log('json_undefined_key_dropped=' + (!('undefVal' in jsonClone)));
console.log('json_nan_and_inf_become_null=' + (jsonClone.nanVal === null && jsonClone.infVal === null));

// Circular reference: JSON throws, structuredClone handles it
const circ = { name: 'root' };
circ.self = circ;
let jsonCircThrew = false;
try { JSON.stringify(circ); } catch (e) { jsonCircThrew = e instanceof TypeError; }
const circCloned = structuredClone(circ);
console.log('json_circular_throws_typeerror=' + jsonCircThrew);
console.log('clone_circular_self_points_to_clone=' + (circCloned.self === circCloned && circCloned !== circ));

// structuredClone preserves built-in types and undefined property
const sc = structuredClone(original);
console.log('clone_date_preserved=' + (sc.when instanceof Date && sc.when.getTime() === original.when.getTime()));
console.log('clone_set_map_sizes=' + sc.tags.size + ',' + sc.map.size);
console.log('clone_regexp_source_flags=' + sc.re.source + '/' + sc.re.flags);
console.log('clone_undefined_key_kept=' + ('undefVal' in sc && sc.undefVal === undefined));

// Deep mutation isolation
sc.nested[0].x = 999;
console.log('deep_mutation_does_not_touch_source=' + (original.nested[0].x === 1));

// Functions / Symbols cannot be cloned -> DataCloneError
let fnCloneErrName = '';
try { structuredClone({ run() {} }); } catch (e) { fnCloneErrName = e.name; }
console.log('clone_function_error_name=' + fnCloneErrName);
assert.equal(fnCloneErrName, 'DataCloneError');

// Class instance loses prototype and methods!
class Point {
  constructor(x) { this.x = x; }
  getDouble() { return this.x * 2; }
}
const pc = structuredClone(new Point(21));
console.log('class_clone_keeps_own_prop=' + (pc.x === 21));
console.log('class_clone_loses_instanceof=' + (!(pc instanceof Point) && Object.getPrototypeOf(pc) === Object.prototype));
console.log('class_clone_loses_method=' + (typeof pc.getDouble === 'undefined'));

// Non-enumerable properties are skipped
const hiddenObj = { visible: 1 };
Object.defineProperty(hiddenObj, 'secret', { value: 42, enumerable: false });
const hc = structuredClone(hiddenObj);
console.log('non_enumerable_prop_skipped=' + (!('secret' in hc) && hc.visible === 1));

assert.ok(jsonCircThrew && sc.when instanceof Date && pc.x === 21 && !(pc instanceof Point));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
json_date_becomes_string=true
json_set_becomes_empty_object=true
json_map_becomes_empty_object=true
json_regex_lost_to_empty_obj=true
json_undefined_key_dropped=true
json_nan_and_inf_become_null=true
json_circular_throws_typeerror=true
clone_circular_self_points_to_clone=true
clone_date_preserved=true
clone_set_map_sizes=2,2
clone_regexp_source_flags=ab+c/gi
clone_undefined_key_kept=true
deep_mutation_does_not_touch_source=true
clone_function_error_name=DataCloneError
class_clone_keeps_own_prop=true
class_clone_loses_instanceof=true
class_clone_loses_method=true
non_enumerable_prop_skipped=true
```

![structuredClone 与 JSON 深拷贝实测：内建类型保留、原型丢失、别名拓扑与 transfer 转移 终端实测输出截图](/images/node-structured-clone-output.png)

JSON 深拷贝的「静默丢数据清单」在前六行一次性全亮了：`Date` 被变成普通字符串（`json_date_becomes_string=true`），`Set` 和 `Map` 和 `RegExp` 统统变成没有任何键的空对象 `{}`（`json_set_becomes_empty_object=true`、`json_map_becomes_empty_object=true`、`json_regex_lost_to_empty_obj=true`）——注意这里最坑的不是报错而是**不报错**，你拷贝完代码照常往下跑，只是数据没了。`undefined` 属性被直接删掉（`json_undefined_key_dropped=true`），`NaN` 和 `Infinity` 都变成 `null`（`json_nan_and_inf_become_null=true`）。遇到循环引用时 JSON 则直接抛 `TypeError`（`json_circular_throws_typeerror=true`）。

`structuredClone` 这边则是另一番天地：循环对象拷贝后副本的 `self` 指向的是**副本自己**而不是原对象（`clone_circular_self_points_to_clone=true`），彻底切断与原图的关联；`Date` 仍然是货真价实的 `Date` 实例且毫秒时间戳一致（`clone_date_preserved=true`），`Set` 和 `Map` 的 size 都保持为 `2`（`clone_set_map_sizes=2,2`），正则的表达式体和 flags 完整保留（`clone_regexp_source_flags=ab+c/gi`，即 `/ab+c/gi`）。`undefined` 这个键在副本里依然存在且值是 `undefined`（`clone_undefined_key_kept=true`），深层数组元素改掉副本的 `nested[0].x` 也不会污染原对象（`deep_mutation_does_not_touch_source=true`）。

不可克隆类型处理得非常「显式」：对象里只要含函数属性，`structuredClone` 直接同步抛出名为 `DataCloneError` 的异常（`clone_function_error_name=DataCloneError`），而不是像 JSON 那样偷偷把函数键删掉。这逼你在边界处显式处理行为逻辑，不会带着残缺数据继续跑。

类实例与非枚举属性部分要特别注意：**`structuredClone` 拷贝 class 实例只拷「自有可枚举数据属性」，不保留原型链**。实测 `new Point(21)` 拷出来后 `x` 属性值还是 `21`（`class_clone_keeps_own_prop=true`），但 `pc instanceof Point` 变成 **false**（副本原型直接变 `Object.prototype`，`class_clone_loses_instanceof=true`），原型上的 `getDouble()` 方法也没了（`typeof pc.getDouble === 'undefined'`，`class_clone_loses_method=true`）！所以拷完想继续当 class 实例用，得手动 `new Point(cloned.x)` 重建，不能指望 `structuredClone` 保留方法。另外 `Object.defineProperty` 定义的 `enumerable: false` 隐藏属性也会被跳过（`non_enumerable_prop_skipped=true`），普通业务数据拷贝没影响，但依赖非枚举元数据的对象要留意。

## 常见报错与排查对照

深拷贝选型与常见报错排查速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 深拷贝带 Date/Map 的缓存对象后，调 `.getTime()` 或 `.get()` 报 `is not a function` | 用了 JSON 深拷贝把 Date 变成字符串、Map 变成普通空对象 | 改用 `structuredClone` 原生保留内建类型；若数据本来就要序列化成 JSON 存库/发网络，提前明确类型编解码 |
| `structuredClone` 报 `DataCloneError` 指到某个组件 state / props 对象 | 待拷对象里挂着回调函数（onClick 等）、Symbol 值或 Promise（常见于前端框架 state 或类实例） | 拷贝前把纯数据字段挑出来构造 plain object（如 `{ id: row.id, tags: [...row.tags] }`），回调与行为逻辑不要塞进被深拷的数据里 |
| 克隆 class 实例后调用它的原型方法报 `xxx is not a function` 或 `instanceof` 判断失效 | `structuredClone` 不克隆原型与自定义方法，只把自有属性拷进普通 Object | 显式写工厂重建：`items.map(x => new ItemModel(structuredClone({ ...x })))`，或在类上实现 `clone()` 方法内部调构造器 |
| 修改深拷贝后某条记录，列表里另一条关联记录的值也跟着变了 | 这是 `structuredClone` 保留共享引用拓扑的正确行为：原对象里 A 和 B 本就引用同一个子对象，副本里对应也共享 | 若业务要求每条记录完全独立互不共享，拷贝前先去重扁平化数据源，或在拷贝后按业务键重新构造独立子对象 |
| 用 `structuredClone(buf, { transfer: [buf.buffer] })` 后原代码继续读 `buf` 拿到空数据 | `transfer` 语义是转移所有权（类似 C++ move），原 ArrayBuffer 被 detach 长度归 0 | 确认转移后不再使用原视图/原 buffer；还需要保留原数据时就别放进 `transfer` 数组，默认 `structuredClone` 不 transfer 是完整复制底层字节 |

## 进阶实战：共享别名拓扑、ArrayBuffer transfer 分离、稀疏数组空洞与 getter 扁平化

进阶脚本测试五个进阶机制：两个字段共享同一个对象引用时 JSON 与 `structuredClone` 对别名关系的不同处理；带 `transfer` 选项克隆视图后原 `ArrayBuffer` 与原 `Uint8Array` 的 `byteLength` 变化以及副本字节完整性；稀疏数组空洞 `[1, , 3]` 在两种拷贝下的差异；`WeakMap`、Promise 与属性值为 Symbol 时的异常名称；`Error` 子类实例克隆结果与含 getter 对象的拷贝行为。

```javascript
import assert from 'node:assert/strict';

// 1. Shared reference topology (aliasing): structuredClone preserves graph topology, JSON duplicates objects!
const shared = { count: 1 };
const input = { first: shared, second: shared };
const sc = structuredClone(input);
const jc = JSON.parse(JSON.stringify(input));
console.log('clone_preserves_internal_aliasing=' + (sc.first === sc.second && sc.first !== shared));
console.log('json_breaks_internal_aliasing_into_two_copies=' + (jc.first !== jc.second));
sc.first.count = 99;
console.log('clone_mutating_first_also_seen_by_second=' + (sc.second.count === 99));

// 2. Transferable ArrayBuffer: detaches original underlying memory immediately
const buf = new ArrayBuffer(16);
const view = new Uint8Array(buf);
view[0] = 77; view[15] = 88;
const moved = structuredClone(view, { transfer: [buf] });
console.log('transfer_original_buffer_byteLength=' + buf.byteLength);
console.log('transfer_original_view_byteLength=' + view.byteLength);
console.log('transfer_clone_view_len_and_bytes=' + moved.byteLength + ',' + moved[0] + ',' + moved[15]);
assert.equal(buf.byteLength, 0);
assert.equal(moved.byteLength, 16);
assert.equal(moved[0], 77);

// 3. Sparse array holes vs explicit undefined: JSON turns holes into null
const sparse = [1, , 3];  // index 1 is a hole (not present)
const scSp = structuredClone(sparse);
const jcSp = JSON.parse(JSON.stringify(sparse));
console.log('clone_sparse_hole_preserved=' + (!(1 in scSp) && scSp.length === 3));
console.log('json_sparse_hole_becomes_null=' + (jcSp[1] === null && (1 in jcSp)));

// 4. WeakMap, Promise, WeakRef are NOT cloneable -> DataCloneError
const badTypes = [
  ['weakmap', new WeakMap()],
  ['promise', Promise.resolve(1)],
  ['symbol_value', { s: Symbol('x') }]
];
for (const [label, val] of badTypes) {
  let errName = '';
  try { structuredClone(val); } catch (e) { errName = e.name; }
  console.log(`clone_${label}_throws=${errName}`);
  assert.equal(errName, 'DataCloneError');
}

// 5. Error objects are clonable (preserves name/message/stack presence and Error prototype)
const err = new TypeError('network-timeout');
const clonedErr = structuredClone(err);
console.log('error_clone_is_error_instance=' + (clonedErr instanceof Error) + ' name=' + clonedErr.name + ' msg=' + clonedErr.message);
assert.ok(clonedErr instanceof Error && clonedErr.message === 'network-timeout');

// 6. Property descriptors / getters: structuredClone reads value by ordinary Get (invokes getter once, result is plain data property)
let getCalls = 0;
const withGetter = {
  get computed() { getCalls++; return getCalls * 10; }
};
const gcClone = structuredClone(withGetter);
console.log('getter_invoked_and_flattened_to_value=' + (gcClone.computed === 10 && getCalls === 1 && !('get computed' in gcClone)));
const desc = Object.getOwnPropertyDescriptor(gcClone, 'computed');
console.log('cloned_getter_becomes_data_prop=' + ('value' in desc && desc.get === undefined));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
clone_preserves_internal_aliasing=true
json_breaks_internal_aliasing_into_two_copies=true
clone_mutating_first_also_seen_by_second=true
transfer_original_buffer_byteLength=0
transfer_original_view_byteLength=0
transfer_clone_view_len_and_bytes=16,77,88
clone_sparse_hole_preserved=true
json_sparse_hole_becomes_null=true
clone_weakmap_throws=DataCloneError
clone_promise_throws=DataCloneError
clone_symbol_value_throws=DataCloneError
error_clone_is_error_instance=true name=TypeError msg=network-timeout
getter_invoked_and_flattened_to_value=true
cloned_getter_becomes_data_prop=true
```

第一组是面试和排障都很少被讲透的差异——**引用拓扑保持**。构造 `shared = { count: 1 }` 并赋给 `input.first` 和 `input.second`（输入里两个字段指向同一个对象）：用 `structuredClone` 拷贝后，`sc.first === sc.second` 为 `true` 且不等于原 `shared`（`clone_preserves_internal_aliasing=true`）——副本精确复刻了「两处共享一个子对象」的关系，同时与原对象彻底隔离。接着改 `sc.first.count = 99`，马上就能从 `sc.second.count` 读到 `99`（`clone_mutating_first_also_seen_by_second=true`）。反观 JSON 往返，两个字段被序列化成了两段重复 JSON 文本，解析出来成了**两份互不相干的新对象**（`json_breaks_internal_aliasing_into_two_copies=true`，`jc.first !== jc.second`）。在文档编辑器、AST 图结构或复杂表单状态深拷里，「两个字段本不该共享却被拆成两份」或者「本应隔离却继续共享」都会引发诡异 bug，理解这个差异非常关键。

第二组测试 `transfer` 内存所有权转移：一个 16 字节 `ArrayBuffer`（首字节写 77、末字节写 88）连同视图一起克隆并指定 `transfer: [buf]`。克隆完成后，原缓冲区的 `buf.byteLength` 立即变成 `0`（`transfer_original_buffer_byteLength=0`），连基于它创建的 `view.byteLength` 也同步变成 `0`（`transfer_original_view_byteLength=0`）——底层那块内存已经被 detach 原视图不能再用；而新克隆出的视图长度完整为 16、首尾字节精确为 `77` 和 `88`（`transfer_clone_view_len_and_bytes=16,77,88`）。在 Worker 线程之间传几十 MB 的大 Buffer 时，`transfer` 避免了整块内存拷贝，但要牢记**转移是单向移交，原持有者手里的 buffer 从此作废**。

第三组稀疏数组（sparse array）也很有代表性：字面量 `[1, , 3]` 的索引 `1` 是一个**空洞（hole）**——`in` 运算符判断索引 `1` 根本不存在。`structuredClone` 拷贝后空洞依然是空洞（`1 in scSp` 为 false，`length` 仍为 3：`clone_sparse_hole_preserved=true`）；JSON 因为 JSON 数组规范没有空洞概念，把空洞填成了字面 `null`（`json_sparse_hole_becomes_null=true`），结果 `for (i...)` 循环里 `i in arr` 判断或稀疏矩阵语义就会被改变。

第四组把三类不可克隆值一网打尽：`WeakMap`、`Promise` 以及对象里带 `Symbol` 值，抛出的异常名称**全部**精确等于 `DataCloneError`（`clone_weakmap_throws=DataCloneError`、`clone_promise_throws=DataCloneError`、`clone_symbol_value_throws=DataCloneError`）。相比 JSON 遇到 Symbol 属性值直接当空气忽略，`structuredClone` 宁可报错也不丢数据。最后一组两个正面案例：克隆 `TypeError` 实例时保留 `Error` 原型（`instanceof Error` 为 true）以及 `name`/`message`（`error_clone_is_error_instance=true`，类型为 `TypeError`、消息为 `network-timeout`），做跨上下文错误传递很方便；含 getter 属性的对象拷贝时按普通读取（Get）**执行一次 getter** 把返回结果固化为普通数据属性——实测 getter 只被调用 1 次，副本属性直接就是数值 `10` 且描述符里没有 get 函数（`getter_invoked_and_flattened_to_value=true`、`cloned_getter_becomes_data_prop=true`），所以不用担心副本里还带着旧对象的闭包 getter 引用。

## 注意事项与适用边界

- `structuredClone` 是**深拷贝数据**的通用算法，不支持自定义拷贝策略；遇到大型业务实体优先明确哪些字段是数据、哪些是行为/回调，分层设计比一把梭深拷整个复杂对象更可控
- 虽然现代 Node（17+ 全量提供）和主流现代浏览器均内置全局 `structuredClone`，极老的浏览器或旧版 Node 环境仍需 polyfill；跨 Worker 传递消息时本身底层走的就是同一套结构化克隆算法
- `Map` 和 `Set` 内部如果是复杂对象键（例如 Map 的键本身是一个对象引用），拷贝后 Map 的键也会变成克隆后的新对象键，不能用「原对象引用」去 `clonedMap.get(原键对象)` 查找（会返回 undefined），应按业务键值查找或遍历比对
- 循环引用和深层嵌套结构在 `structuredClone` 中递归处理，超深嵌套对象（数万层纯链式对象）仍可能因调用栈深度报错，扁平化或迭代式序列化更稳

