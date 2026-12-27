---
title: Node v8 堆空间与代码统计：13 个空间结构与不变量断言实战
slug: node-v8-heap-space-and-code-statistics
summary: 用 v8 空间与代码统计接口观测堆结构时，断言键集合与非负有限不变量而非波动字节数。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-17'
publishedAt: '2026-08-17'
tags:
- nodejs
- v8
- memory
- heap
---

用 Node.js 内置 node:v8 模块的 getHeapSpaceStatistics 与 getHeapCodeStatistics 观测 V8 堆内部具名内存空间与代码元数据占用时，工程上的核心原则是断言稳定的结构与不变量，而不是把实时波动的字节数写进硬编码预期。

这两个接口分工很明确：getHeapSpaceStatistics() 返回一个非空数组，数组里每一项对应 V8 堆内的一个具名空间（space），在本机 Node.js v26.13.1 下精确包含 13 个空间项，每一项都只有 5 个键——字符串类型的空间名 space_name，以及 space_size、space_used_size、space_available_size、physical_space_size 四个数值尺寸字段；getHeapCodeStatistics() 返回一个非 null 的普通对象（不是数组），固定只有 4 个与字节码、机器代码、脚本源码及性能分析元数据相关的尺寸键。两个函数都是零参数函数（函数 .length 形参数均为 0），纯同步调用，不需要开启外部诊断协议或引入第三方原生扩展。

为什么要反复强调「只断言结构与非负有限数不变量」？因为 V8 的垃圾回收器、对象晋升、页分配与即时编译（JIT）都在进程运行的每一毫秒动态工作：你上一行代码刚读完一组尺寸，下一行再调一次接口时，部分空间的 space_used_size 可能已经因为一次回收或一批新对象分配而改变。在我们的预探针里连续分配数万个对象后对比两次快照，就有多个空间的已用字节读数发生了肉眼可见的变化，但空间名列表、每个空间的字段键集合、数值的非负有限性这些结构性质纹丝不动。此外，每个空间项里的四个尺寸字段受内部页管理和空闲块开销影响，不能想当然地写出「已用加可用恒等于空间容量」这种简单加减等式当成断言定律——本机快照中就观察到了三者不满足这种精确加法关系的情况。

从概念地图上理解这 13 个空间，可以把它们按职责分成新生代（如 new_space、new_large_object_space）、老生代（如 old_space、large_object_space）、代码空间（code_space、code_large_object_space）、只读空间（read_only_space）以及跨 Isolate 共享与可信保护相关空间（shared_*、trusted_* 系列）。至于总堆水位概览 getHeapStatistics 和进程内存指标 process.memoryUsage，它们已有各自的适用文章，本篇只在进阶末尾用极短篇幅对照「各空间已用量之和」与总堆统计口径的差异，不展开全字段清单，也不重复进程内存指标用法。

## 操作与核心参数

下面这段核心代码演示一套稳健断言模板：核对 getHeapCodeStatistics 四键集合与非负有限数不变量，核对 getHeapSpaceStatistics 数组形态、每项五键与空间名唯一性，并按名找到 old_space 做上限内核对。代码不打印任何实时字节数，只输出三行固定键名文本。

```javascript
import v8 from 'node:v8';
import assert from 'node:assert/strict';

const cs = v8.getHeapCodeStatistics();
assert.ok(cs !== null && typeof cs === 'object' && !Array.isArray(cs));
const codeKeys = Object.keys(cs).sort();
assert.deepStrictEqual(codeKeys, [
  'bytecode_and_metadata_size', 'code_and_metadata_size',
  'cpu_profiler_metadata_size', 'external_script_source_size',
]);
for (const k of codeKeys) {
  assert.ok(typeof cs[k] === 'number' && Number.isFinite(cs[k]) && cs[k] >= 0);
}

const spaces = v8.getHeapSpaceStatistics();
assert.ok(Array.isArray(spaces) && spaces.length > 0);
const names = spaces.map(x => x.space_name);
assert.equal(new Set(names).size, names.length);
const expectedKeys = ['physical_space_size', 'space_available_size', 'space_name', 'space_size', 'space_used_size'];
for (const item of spaces) {
  assert.deepStrictEqual(Object.keys(item).sort(), expectedKeys);
  assert.equal(typeof item.space_name, 'string');
  for (const f of ['space_size', 'space_used_size', 'space_available_size', 'physical_space_size']) {
    assert.ok(typeof item[f] === 'number' && Number.isFinite(item[f]) && item[f] >= 0);
  }
}

const oldSpace = spaces.find(x => x.space_name === 'old_space');
assert.ok(oldSpace !== undefined && oldSpace.space_name === 'old_space');
const hs = v8.getHeapStatistics();
const sumUsed = spaces.reduce((acc, x) => acc + x.space_used_size, 0);
assert.ok(sumUsed > 0 && sumUsed <= hs.heap_size_limit);

console.log('code_stat_keys=' + codeKeys.join(','));
console.log('space_entry_keys=' + expectedKeys.join(','));
console.log('old_space_found_by_name_and_values_finite=true');
```

| 语义解释与断言注意事项 | 返回结构与数据类型 | 语义解释与断言注意事项 |
|---|---|---|
| `v8.getHeapSpaceStatistics()` 零参接口 | 零参数函数，返回非空数组而非对象字典，详见脚本实测断言 | 按数组元素遍历或按 space_name 查找；本机含 13 项且空间名互不重复 |
| `space_name` 空间名称标识字段含义 | 字符串类型，每项空间独有的名字标识符，详见脚本实测断言 | 同一快照内唯一不重复，适合做 find 或 Map 索引键，不要硬编码数组下标 |
| `space_size` 与 `space_used_size` | number 类型字段，非负且为有限数值 | 前者为该空间当前提交的容量口径，后者为已用字节口径；值随分配与 GC 波动 |
| `space_available_size` 等另两键 | number 类型字段，非负且为有限数值 | 分别对应可用空间与物理内存页尺寸统计；只断言类型和非负有限不变量 |
| 每个空间项元素的五个键字段集合核对（实测关键项） | 固定五个键名，没有多余或缺失的字段，详见脚本实测断言 | 含空间名与四个尺寸字段，排序后键名列表精确匹配脚本内五键常量数组 |
| `v8.getHeapCodeStatistics()` 接口 | 零参数函数，返回非 null 普通统计对象 | 键集合固定为四个代码/字节码/源码/分析元数据字段，二次调用键集合不变 |
| `code_and_metadata_size` 等四个键 | 四个字段的值均为非负有限 number 类型 | 涵盖机器代码与元数据、字节码与元数据、外部脚本源码及 CPU 分析元数据尺寸 |
| 按空间名查找并判空的安全封装模式设计（实测关键项） | find 找不到时返回 undefined，自行转 null 或默认值 | 跨 Node/V8 大版本空间列表可能增减，find 后判空再取字段可避免 TypeError |

## 内存监控单元测试不写死字节数的断言改造

设想团队给 Node 服务写了一个分空间内存采样模块，定期上报 new_space、old_space 与代码空间指标。初版单元测试为了「测得严」，断言两次连续调用的 space_used_size 必须相等，还写了「已用加可用恒等于空间容量」的加减等式。结果测试在本机时绿时红、在 CI 并行节点上更频繁失败——多跑几个测试文件就会改变分配与垃圾回收时机，两次读取之间字节数根本不该被假定不变。

改造方向是把测试分三层：第一层只断言结构契约——返回非空数组（本机精确 13 项），每项非 null 非数组且键集合精确等于那五个键，space_name 互不重复；代码统计接口返回非 null 非数组对象且四键精确匹配。第二层只断言数值不变量——四个尺寸字段和四个代码统计值逐一满足 typeof 为 number、Number.isFinite 为真且大于等于 0，这能精准抓住字段改名、缺字段变成 undefined、出现 NaN 等真实破坏，而放过正常字节波动。第三层验证业务查找封装：按 space_name 用 find 查找并在读取前判空，查不到时明确降级返回 null。

业务监控则应把采样当趋势水位指标看时间序列曲线，而不是要求单次字节数复现。预期结果是单元测试跨机器、跨负载稳定全绿。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import v8 from 'node:v8';
import assert from 'node:assert/strict';

const EXPECTED_SPACES = [
  'read_only_space', 'new_space', 'old_space', 'code_space', 'shared_space',
  'trusted_space', 'shared_trusted_space', 'new_large_object_space',
  'large_object_space', 'code_large_object_space', 'shared_large_object_space',
  'shared_trusted_large_object_space', 'trusted_large_object_space',
];
const EXPECTED_SPACE_KEYS = ['physical_space_size', 'space_available_size', 'space_name', 'space_size', 'space_used_size'];
const EXPECTED_CODE_KEYS = ['bytecode_and_metadata_size', 'code_and_metadata_size', 'cpu_profiler_metadata_size', 'external_script_source_size'];
const SIZE_FIELDS = ['space_size', 'space_used_size', 'space_available_size', 'physical_space_size'];

const s = v8.getHeapSpaceStatistics();
const cs = v8.getHeapCodeStatistics();
const names = s.map(x => x.space_name);

const ok1 = typeof v8.getHeapSpaceStatistics === 'function' && v8.getHeapSpaceStatistics.length === 0
  && typeof v8.getHeapCodeStatistics === 'function' && v8.getHeapCodeStatistics.length === 0;

const ok2 = Array.isArray(s) && s.length === 13 && s.length > 0 && !Array.isArray(cs) && typeof cs === 'object' && cs !== null;
assert.deepStrictEqual(names, EXPECTED_SPACES);
const ok3 = names.length === 13 && names.join(',') === EXPECTED_SPACES.join(',');
const ok4 = new Set(names).size === names.length && new Set(names).size === 13;

const ok5 = s.every(x => x !== null && typeof x === 'object' && Object.keys(x).length === 5
  && Object.keys(x).sort().join(',') === EXPECTED_SPACE_KEYS.join(','));
const ok6 = s.every(x => typeof x.space_name === 'string' && x.space_name.length > 0
  && SIZE_FIELDS.every(f => typeof x[f] === 'number' && Number.isFinite(x[f]) && x[f] >= 0));

const ok7 = Object.keys(cs).length === 4 && Object.getPrototypeOf(cs) !== null;
assert.deepStrictEqual(Object.keys(cs).sort(), EXPECTED_CODE_KEYS);
const ok8 = Object.keys(cs).sort().join(',') === EXPECTED_CODE_KEYS.join(',');
const ok9 = Object.keys(cs).every(k => typeof cs[k] === 'number' && Number.isFinite(cs[k]) && cs[k] >= 0);

const oldEntry = s.find(x => x.space_name === 'old_space');
const newEntry = s.find(x => x.space_name === 'new_space');
const ok10 = oldEntry !== undefined && oldEntry.space_name === 'old_space'
  && Number.isFinite(oldEntry.space_used_size) && oldEntry.space_used_size >= 0
  && newEntry !== undefined && newEntry.space_name === 'new_space';

const results = [
  ['exports_functions_arity_zero', ok1],
  ['space_stats_array_code_stats_object', ok2],
  ['space_names_exact_ordered_13', ok3],
  ['space_names_unique_13', ok4],
  ['every_space_entry_exact_5_keys', ok5],
  ['space_entries_types_nonneg_finite', ok6],
  ['code_stats_plain_nonnull_object', ok7],
  ['code_stats_exact_4_keys_sorted', ok8],
  ['code_stats_values_nonneg_finite', ok9],
  ['find_old_and_new_space_by_name', ok10],
];
assert.equal(results.length, 10);
assert.equal(new Set(results.map(r => r[0])).size, 10);
if (!results.every(r => r[1] === true)) process.exit(1);
for (const [k] of results) console.log(k + '=true');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_functions_arity_zero=true
space_stats_array_code_stats_object=true
space_names_exact_ordered_13=true
space_names_unique_13=true
every_space_entry_exact_5_keys=true
space_entries_types_nonneg_finite=true
code_stats_plain_nonnull_object=true
code_stats_exact_4_keys_sorted=true
code_stats_values_nonneg_finite=true
find_old_and_new_space_by_name=true
```

![Node v8 堆空间与代码统计：13 个空间结构与不变量断言实战 终端实测输出截图](/images/node-v8-heap-space-and-code-statistics-output.png)

`exports_functions_arity_zero=true` 先从最基础的导出形态验起：v8 默认导入对象上的 getHeapSpaceStatistics 和 getHeapCodeStatistics 都是函数，且函数自身的 .length 属性（形参个数）都精确等于 0——它们是标准的零参数同步函数，调用时直接写空括号即可，不需要传回调、不需要传上下文对象，也不会返回 Promise，所以脚本里没有写任何 await，跑完同步断言进程就自然退出。`space_stats_array_code_stats_object=true` 把两个接口的顶层容器类型分清楚：getHeapSpaceStatistics() 用 Array.isArray 判断为 true（是数组），长度在本机 Node.js v26.13.1 下精确为 13 且大于 0；而 getHeapCodeStatistics() 返回 typeof 为 object、非 null、且 Array.isArray 为 false 的普通对象。新手常犯的错是以为空间统计也返回「以空间名为 key 的对象字典」然后去写 stats.old_space——实测它返回的是数组，每个元素自带 space_name 属性，必须先 map 名字或 find 查找。

接下来三行锁定 13 个空间名的精确列表与唯一性。`space_names_exact_ordered_13=true` 把 s.map(x 得到 space_name) 得到的字符串数组与脚本里写死的 13 个名字做 deepStrictEqual 深度严格相等断言通过：按本机实测顺序依次是 read_only_space、new_space、old_space、code_space、shared_space、trusted_space、shared_trusted_space、new_large_object_space、large_object_space、code_large_object_space、shared_large_object_space、shared_trusted_large_object_space、trusted_large_object_space。`space_names_unique_13=true` 进一步验证把 13 个名字放进 Set 后集合大小仍是 13，等于数组本身长度——没有任何重复空间项，因此用名字做 Map 键或 find 匹配不会撞到同名歧义。同时脚本断言了数组长度精确为 13，这保证在本机这个特定 Node/V8 版本里不仅名字对、顺序对，数量也一个不多一个不少。不过注意正文后面 caveat 也会提醒：这 13 项有序列表是本构建的实测事实，跨 Node/V8 大版本不要假设永远恰好是这 13 项这个顺序。

第五、六两行检查每个空间项的内部解剖结构。`every_space_entry_exact_5_keys=true` 对数组里全部 13 项逐一断言：元素非 null 且 typeof 为 object，Object.keys 数量精确为 5，并且把键名排序后逗号拼接精确等于 physical_space_size、space_available_size、space_name、space_size、space_used_size——没有任何额外私有字段或缺字段。`space_entries_types_nonneg_finite=true` 检查类型和数值底线：每项的 space_name 都是长度大于 0 的字符串，而四个尺寸字段 space_size、space_used_size、space_available_size、physical_space_size 每一个都满足 typeof 为 number、Number.isFinite 返回 true 且数值大于等于 0。为什么这里特意加上 Number.isFinite 而不只写 >= 0？因为在 JavaScript 里 NaN >= 0 是 false（能拦住 NaN），但 typeof NaN 却是 number，而一旦接口异常返回 Infinity 或非法数值语义，光靠 >= 0 也拦不住 Infinity（Infinity >= 0 为 true）；加上 Number.isFinite 才能确保拿到的是正常可参与加减比较的有限实数尺寸。

最后四行转向代码统计对象与按名查找模式。`code_stats_plain_nonnull_object=true` 确认代码统计对象键数精确为 4 且对象原型非 null（普通对象结构，不是奇怪的原始值包装）。`code_stats_exact_4_keys_sorted=true` 用 deepStrictEqual 断言排序后的键数组精确为四个键：bytecode_and_metadata_size（字节码与相关元数据尺寸）、code_and_metadata_size（机器代码与相关元数据尺寸）、cpu_profiler_metadata_size（CPU profiler 元数据尺寸）、external_script_source_size（外部脚本源码在堆上保留的尺寸）。`code_stats_values_nonneg_finite=true` 对这 4 个字段的值逐个做同样的 typeof number、Number.isFinite、大于等于 0 检查并全部通过——同样没有任何一个具体字节数被写死进断言。`find_old_and_new_space_by_name=true` 示范了消费这些数据的正确姿势：用数组的 find 方法按 space_name 精确匹配查找 old_space 和 new_space，先判断返回项 !== undefined（存在且不是 undefined）再读它的 space_used_size 并确认是有限非负数。这套「先按名定位、判空存在、再验类型非负」的组合拳，就是整篇的基本功。

## 常见报错与排查对照

下表汇总了在 Node.js 中使用这两个 V8 统计接口写监控、排障脚本和单元测试时常见的报错、断言误写与跨版本兼容问题，按现象与根因给出处理方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 按属性点取空间字典得到 `undefined` | 误以为 getHeapSpaceStatistics 返回以空间名为键的对象 | 记住它返回数组元素带 space_name，改用 find 或先 new Map 按空间名建索引 |
| 测试断言两次调用字节数相等随机失败 | 在两次调用之间发生对象分配、晋升或 GC 导致读数变化 | 删除数值相等断言，改为断言键集合、空间名列表与非负有限数不变量 |
| 断言已用加可用等于容量恒等式失败 | 分配器页管理、空闲块与内部开销不按简单加减恒等对账 | 撤掉三数加法恒等假设，只对每个字段独立检查有限性与非负性 |
| 按固定数组下标取空间后字段读错 | 不同 Node/V8 版本空间列表顺序或成员可能变化 | 不要依赖下标位置硬编码，统一按 space_name 查找并在读取前判空 |
| 序列化或上报时报 NaN 或类型错误 | 未对返回数值字段做 Number.isFinite 检查或混入非数值字段 | 序列化前白名单挑出 space_name 与四个已验证数值字段，排除未预期内容 |
| 总堆 used_heap_size 与各空间之和不等报错 | getHeapStatistics 与分空间统计的统计口径与时机不完全相同 | 只校验两者各自为正有限数及上限不等式，不强制对账到零误差 |
| 需要字节数硬指标时误改阈值断言 | 把实时波动的容量值当成固定常量写进断言下限 | 监控告警放在业务时间窗口做趋势与超阈值判断，单元测试只测结构契约 |

## 分配压力下的结构稳定性、分组统计与安全查找封装

进阶脚本在更贴近真实运行状态的条件下检验这套契约：在两次快照之间主动构造三万个带字符串载荷的对象分配压力，核对空间名列表与每项键签名是否保持稳定；检验代码统计四键跨调用稳定性与按名直接访问；并按命名规则把 13 个空间拆分成大对象、共享、可信子组做精确核对，同时验证带 null 兜底的查找封装与 JSON 序列化往返。

```javascript
import v8 from 'node:v8';
import assert from 'node:assert/strict';

const EXPECTED_SPACES = [
  'read_only_space', 'new_space', 'old_space', 'code_space', 'shared_space',
  'trusted_space', 'shared_trusted_space', 'new_large_object_space',
  'large_object_space', 'code_large_object_space', 'shared_large_object_space',
  'shared_trusted_large_object_space', 'trusted_large_object_space',
];
const EXPECTED_CODE_KEYS = ['bytecode_and_metadata_size', 'code_and_metadata_size', 'cpu_profiler_metadata_size', 'external_script_source_size'];
const SIZE_FIELDS = ['space_size', 'space_used_size', 'space_available_size', 'physical_space_size'];

function spaceKeySignature(list) {
  return list.map(x => Object.keys(x).sort().join(',')).join('|');
}
function pickSpaceSize(list, name, field) {
  const hit = list.find(x => x.space_name === name);
  return hit === undefined ? null : hit[field];
}
function shapeAndNumbersOk(list) {
  return Array.isArray(list) && list.length > 0 && list.every(x => x !== null && typeof x === 'object'
    && !Array.isArray(x) && typeof x.space_name === 'string'
    && SIZE_FIELDS.every(f => typeof x[f] === 'number' && Number.isFinite(x[f]) && x[f] >= 0));
}

const s0 = v8.getHeapSpaceStatistics();
const beforeSig = spaceKeySignature(s0);
const beforeNames = s0.map(x => x.space_name);
const junk = [];
for (let i = 0; i < 30000; i++) junk.push({ idx: i, payload: 'v8probe_' + i });
const s1 = v8.getHeapSpaceStatistics();
const afterSig = spaceKeySignature(s1);
const afterNames = s1.map(x => x.space_name);
const ok1 = shapeAndNumbersOk(s1) && beforeSig === afterSig && JSON.stringify(beforeNames) === JSON.stringify(afterNames)
  && JSON.stringify(afterNames) === JSON.stringify(EXPECTED_SPACES);
assert.ok(junk.length === 30000);

const csA = v8.getHeapCodeStatistics();
const csB = v8.getHeapCodeStatistics();
const ok2 = Object.keys(csA).sort().join(',') === EXPECTED_CODE_KEYS.join(',')
  && Object.keys(csB).sort().join(',') === EXPECTED_CODE_KEYS.join(',')
  && Object.keys(csA).sort().join(',') === Object.keys(csB).sort().join(',');

const ok3 = ['code_and_metadata_size', 'bytecode_and_metadata_size', 'external_script_source_size', 'cpu_profiler_metadata_size']
  .every(k => Object.prototype.hasOwnProperty.call(csA, k) && typeof csA[k] === 'number' && Number.isFinite(csA[k]) && csA[k] >= 0);

const largeObjs = s1.map(x => x.space_name).filter(n => n.includes('large_object')).sort();
assert.deepStrictEqual(largeObjs, [
  'code_large_object_space', 'large_object_space', 'new_large_object_space',
  'shared_large_object_space', 'shared_trusted_large_object_space', 'trusted_large_object_space',
]);
const ok4 = largeObjs.length === 6;

const sharedGroup = s1.map(x => x.space_name).filter(n => n.startsWith('shared_')).sort();
const trustedGroup = s1.map(x => x.space_name).filter(n => n.includes('trusted')).sort();
assert.deepStrictEqual(sharedGroup, ['shared_large_object_space', 'shared_space', 'shared_trusted_large_object_space', 'shared_trusted_space']);
assert.deepStrictEqual(trustedGroup, ['shared_trusted_large_object_space', 'shared_trusted_space', 'trusted_large_object_space', 'trusted_space']);
const ok5 = sharedGroup.length === 4 && trustedGroup.length === 4;

const pickedOld = pickSpaceSize(s1, 'old_space', 'space_used_size');
const pickedMissing = pickSpaceSize(s1, 'hypothetical_future_space', 'space_used_size');
const ok6 = typeof pickedOld === 'number' && Number.isFinite(pickedOld) && pickedOld >= 0
  && pickedMissing === null
  && ['code_space', 'read_only_space', 'trusted_space'].every(n => s1.find(x => x.space_name === n) !== undefined);

const ok7 = s1.every(x => Object.prototype.hasOwnProperty.call(x, 'space_name')
  && Object.prototype.hasOwnProperty.call(x, 'space_used_size')
  && Object.prototype.hasOwnProperty.call(x, 'space_size')
  && Object.prototype.hasOwnProperty.call(x, 'space_available_size')
  && Object.prototype.hasOwnProperty.call(x, 'physical_space_size'));

const sumUsed = s1.reduce((acc, x) => acc + x.space_used_size, 0);
const hs = v8.getHeapStatistics();
const ok8 = typeof sumUsed === 'number' && Number.isFinite(sumUsed) && sumUsed > 0
  && typeof hs.heap_size_limit === 'number' && Number.isFinite(hs.heap_size_limit) && hs.heap_size_limit > 0
  && sumUsed <= hs.heap_size_limit;

const ok9 = typeof hs.used_heap_size === 'number' && Number.isFinite(hs.used_heap_size) && hs.used_heap_size > 0
  && hs.heap_size_limit > hs.used_heap_size && Number.isFinite(pickedOld);

const roundTrip = JSON.parse(JSON.stringify(s1));
const ok10 = Array.isArray(roundTrip) && roundTrip.length === s1.length
  && JSON.stringify(roundTrip.map(x => x.space_name)) === JSON.stringify(afterNames)
  && spaceKeySignature(roundTrip) === afterSig && shapeAndNumbersOk(roundTrip);

const results = [
  ['space_structure_stable_under_alloc', ok1],
  ['code_keys_identical_across_calls', ok2],
  ['code_four_named_props_accessible', ok3],
  ['large_object_partition_six_names', ok4],
  ['shared_and_trusted_name_groups_exact', ok5],
  ['safe_find_helper_null_on_missing', ok6],
  ['own_property_checks_all_five_keys', ok7],
  ['sum_used_positive_within_heap_limit', ok8],
  ['total_used_and_limit_positive_independent', ok9],
  ['json_roundtrip_preserves_structure', ok10],
];
assert.equal(results.length, 10);
assert.equal(new Set(results.map(r => r[0])).size, 10);
if (!results.every(r => r[1] === true)) process.exit(1);
for (const [k] of results) console.log(k + '=true');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
space_structure_stable_under_alloc=true
code_keys_identical_across_calls=true
code_four_named_props_accessible=true
large_object_partition_six_names=true
shared_and_trusted_name_groups_exact=true
safe_find_helper_null_on_missing=true
own_property_checks_all_five_keys=true
sum_used_positive_within_heap_limit=true
total_used_and_limit_positive_independent=true
json_roundtrip_preserves_structure=true
```

`space_structure_stable_under_alloc=true` 直接回应了本篇最核心的工程命题：脚本先记录第一次快照 s0 的空间名数组和每项排序键签名（把每项五个排序键拼接成签名再按数组拼起来），随后用一个 30000 次循环持续分配含索引和字符串载荷的普通对象存入数组 junk（确保分配动作真实发生并保留引用），紧接着立刻取第二次快照 s1。断言结果包含四个层面同时成立：s1 依然满足每个元素都是非数组非 null 对象且四个尺寸字段为非负有限 number；前后两次快照的每项键签名完全相等；前后两次的空间名数组 JSON 序列化结果完全相等；s1 的空间名数组与脚本固定的 13 项标准列表也完全相等。换句话说，在这轮剧烈分配压力中，V8 内部的对象放置、空间占用和回收状态完全可以发生变化（字节数随时在动），但暴露给外部调用者的结构契约——有哪些空间、每个空间叫什么名字、有哪些字段——表现得极其稳定。`code_keys_identical_across_calls=true` 对代码统计对象做同样的跨调用验证：连续两次调用 getHeapCodeStatistics() 得到的 csA 和 csB，排序键列表都与四个标准键完全一致，且两次键列表彼此完全相同（注意脚本只断言键名相同，没有断言两次调用某个字节值相等）。

`code_four_named_props_accessible=true` 避免了只测 Object.keys 带来的盲区：有些人测试时只检查键名列表对了就万事大吉，万一属性名拼写和代码访问不一致（比如对象里键存在但访问时写错变量名）就漏检了。这里直接对四个属性做显式逐个点访问——机器代码相关的 code_and_metadata_size、字节码相关的 bytecode_and_metadata_size、外部脚本源码保留的 external_script_source_size、CPU 分析元数据的 cpu_profiler_metadata_size——验证每个属性都是对象自身拥有的属性（hasOwnProperty），且访问出来的值 typeof 为 number、Number.isFinite 为真并且大于等于 0。这四个指标与 space 数组里的尺寸字段在概念上互相关联但口径独立：getHeapCodeStatistics 聚焦「代码、字节码、脚本源码与分析器元数据」这一类非普通数据对象开销，而 code_space 等空间统计按 V8 内存空间页归属报告容量与已用，因此正文和测试都不写「code_and_metadata_size 必须精确等于 code_space 的 space_used_size」这类跨口径相等断言，只分别验证各自结构与非负数值性质。

接下来两行用纯字符串分类把 13 个空间划分成清晰的概念子集，而且每条分类列表都在 runner 里用 deepStrictEqual 做了精确核对。`large_object_partition_six_names=true` 筛选名字里包含 large_object 的空间项，排序后精确是 6 个名字：code_large_object_space、large_object_space、new_large_object_space、shared_large_object_space、shared_trusted_large_object_space、trusted_large_object_space。为什么是这 6 个？因为 V8 对超过普通页常规容量阈值的大对象（例如很大的数组或大尺寸二进制数据）需要特殊的空间页管理策略，避免在垃圾回收时反复复制搬移巨大的连续内存块，而不同生命周期代际（新生代 new、老生代普通、代码 code 以及共享/可信类别）各自对应了专门的大对象空间——脚本没有硬编码任何字节阈值（阈值随 V8 参数与版本变化），只核对空间命名成员集合。`shared_and_trusted_name_groups_exact=true` 验证另外两组命名规则：以 shared_ 开头的空间名排序后精确为 4 个（shared_large_object_space、shared_space、shared_trusted_large_object_space、shared_trusted_space），名字里包含 trusted 的空间名排序后也精确为 4 个（shared_trusted_large_object_space、shared_trusted_space、trusted_large_object_space、trusted_space）。注意这两个 4 元集合有交集——名字里同时含 shared_ 和 trusted 的空间同时属于共享可信类别，这也解释了为什么 6（含大对象的大集合）加简单子集数不能直接相加等于 13，脚本用独立列表精确匹配避免了错误加总。把概念地图对应到这 13 个名字上：read_only_space 是初始化后内容不可变的只读对象区；new_space 与 new_large_object_space 属于新生代年轻对象与大对象区（短命对象在这里频繁经历复制式回收，大对象直接进专属页避免搬移）；old_space 与 large_object_space 属于老生代常驻/晋升对象与大对象区（回收成本相对更高）；code_space 与 code_large_object_space 存放即时编译后的机器代码块；shared_* 支持跨 Isolate 共享堆对象场景；trusted_* 系列则位于 V8 指针保护与可信堆管理架构下，存放需要额外保护的受管理对象与元数据。

收尾四行把跨版本容错、字段归属与序列化闭环讲完。`safe_find_helper_null_on_missing=true` 测试了一个推荐抄走的辅助函数写法：用 list.find 按传入 space_name 找空间项，找不到（undefined）时返回 null，找到时返回指定字段值；脚本验证传真实的 old_space 读 space_used_size 返回有限非负 number，而传一个假想的不存在空间名时函数干净返回 null，同时确认 code_space、read_only_space、trusted_space 都能用 find 找到。为什么这个封装值得进生产代码？因为不同 Node/V8 大版本的堆空间列表可能增加或移除成员（例如某些 shared 或 trusted 相关空间是较新版本架构演进的产物），如果业务代码写死取某空间而不判空，一旦换运行时版本就是一行 TypeError 崩溃；用 find 加 null 兜底可以把「当前运行时没有这个空间」变成可显式处理的正常分支。`own_property_checks_all_five_keys=true` 用 Object.prototype.hasOwnProperty.call 逐项验证五个键都是每项对象自身直接拥有的属性（不依赖原型链继承碰巧同名属性），字段归属更严谨。`sum_used_positive_within_heap_limit=true` 与 `total_used_and_limit_positive_independent=true` 做最后极短的总堆口径边界对照：脚本把 13 项 space_used_size 用 reduce 累加得到 sumUsed，验证它是有限正数且小于等于 v8.getHeapStatistics().heap_size_limit（堆内存硬上限）；同时验证该接口的 used_heap_size 和 heap_size_limit 都是正有限数且上限严格大于当前总已用量。注意脚本刻意没有断言 sumUsed 等于 used_heap_size——各空间逐项累加与整体堆汇总在内部口径和统计边界上并不要求逐字节严丝合缝，监控代码只要确认它们在各自合理正数范围内、总和在堆硬上限之内即可。最后 `json_roundtrip_preserves_structure=true` 把 s1 用 JSON.stringify 再 JSON.parse 做完整序列化往返，验证还原后的数组长度不变、空间名列表逐项一致、每项键签名一致且四个尺寸字段依旧全部是非负有限数——这证明这两个接口产出的都是干净的纯数据 JSON 结构（没有循环引用、函数或不可序列化的原生句柄），可以直接写日志或发往监控系统。

## 注意事项与适用边界

- 四个尺寸字段都是随分配与垃圾回收实时波动的数值，只断言 number 类型、Number.isFinite 与大于等于 0，绝不断言具体字节魔数或两次调用数值相等。
- 不要想当然断言 space_used_size 加 space_available_size 精确等于 space_size：页管理、空闲块与内部开销不按简单加减对账，实测已观察到不成立的快照。
- 13 个空间的有序列表对应 Node.js v26.13.1 本机实测；跨 Node 或 V8 大版本升级时请按 space_name 用 find 查找并判空兜底，不要硬编码数组下标。
- getHeapStatistics 的汇总字段与分空间累加口径不同，不应强制断言 sumUsed 与 used_heap_size 逐字节相等；监控告警应按时间序列趋势与水位阈值设计。

