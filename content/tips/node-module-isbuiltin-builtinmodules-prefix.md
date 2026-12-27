---
title: isBuiltin 与 builtinModules 前缀判定差异实测
slug: node-module-isbuiltin-builtinmodules-prefix
summary: 'isBuiltin 同时认裸名和 node: 前缀且容错非字符串；includes 查普通模块前缀会漏判。'
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-16'
publishedAt: '2026-08-16'
tags:
- nodejs
- esm
- builtin-modules
- module
---

node:module 导出的 module.isBuiltin 函数与 module.builtinModules 数组都能辅助识别内建模块，但契约不同：isBuiltin 同时接受普通裸名与 node: 前缀名并容错非字符串输入，builtinModules 则是以裸名为主、混有 5 个特殊 node: 条目的原始名称数组。

写依赖审计、打包器 external 外置规则或 import 白名单扫描时，很多 Node.js 工具习惯写 `builtinModules.includes(specifier)` 判断来源是不是内置模块。这段代码对 `'fs'`、`'path'` 完全正常，一旦遇到 `'node:fs'` 或 `'node:fs/promises'` 这种规范前缀写法就会返回 false，把内建模块误判成需要从 npm 安装的第三方包。更反直觉的是同样带前缀的 `'node:test'` 在 `includes` 里却又返回 true，让漏判呈现“一部分前缀能过、一部分不能过”的隐蔽状态。

本篇在 Node.js v26.13.1 上把这对函数与数组逐项测透。本机 `builtinModules` 长度精确为 67，元素全字符串且无重复；其中以 `node:` 开头的精确只有 5 个条目：`node:ffi`、`node:sea`、`node:sqlite`、`node:test` 与 `node:test/reporters`，其余 62 个都是不含冒号的裸名或裸子路径（如 `'fs/promises'`、`'assert/strict'`）。简言之：`isBuiltin` 对普通模块同时认裸名与 `node:` 前缀名，而 5 个特殊模块只认前缀名（裸 `test` 等返回 false）；数组原样收录字符串，普通项只存裸名导致 `includes` 找不到带前缀串。

边界契约上，`isBuiltin` 对 `null`、`undefined`、数字、`NaN`、布尔、对象、数组或 Symbol 都不抛异常，统一返回严格的布尔 `false`，因此能直接作为回调传给 `filter` 而不必先写类型守卫。划界说明：`node:` 前缀的加载语义与 `process.getBuiltinModule` 模块加载探测已有本站专文详述，本篇不调用模块加载或磁盘包查找接口，全部围绕纯内存的 `module.isBuiltin` 与 `module.builtinModules` 展开。

## 操作与核心参数

核心代码用 `node:assert/strict` 硬断言六组代表说明符在 `isBuiltin` 与 `builtinModules.includes` 下的布尔组合，覆盖普通裸名、普通带前缀名、带子路径前缀名、裸 test 与 `node:test`。

随后打印 5 个 `node:` 特殊条目完整数组、`builtinModules` 本机构建总条数、对混合依赖数组直接调用 `filter(isBuiltin)` 的结果，以及 8 种非字符串输入全部返回布尔 false 的结论。输出全部来自断言通过的固定值，不含路径或随机数据。

```javascript
import assert from 'node:assert/strict';
import { isBuiltin, builtinModules } from 'node:module';

const pairs = [
  ['fs', true, true],
  ['node:fs', true, false],
  ['fs/promises', true, true],
  ['node:fs/promises', true, false],
  ['test', false, false],
  ['node:test', true, true],
];

for (const [spec, wantFn, wantInc] of pairs) {
  assert.equal(isBuiltin(spec), wantFn, spec + ' isBuiltin');
  assert.equal(builtinModules.includes(spec), wantInc, spec + ' includes');
  console.log(spec.padEnd(16) + ' isBuiltin=' + wantFn + ' includes=' + wantInc);
}

const specialEntries = builtinModules.filter(s => s.startsWith('node:'));
assert.deepEqual(specialEntries, ['node:ffi', 'node:sea', 'node:sqlite', 'node:test', 'node:test/reporters']);

const nonStrings = [null, undefined, 0, false, NaN, {}, [], Symbol('x')];
assert.ok(nonStrings.every(v => isBuiltin(v) === false));

const filtered = ['fs', 'node:fs', 'node:test', 'test', 123].filter(isBuiltin);
assert.deepEqual(filtered, ['fs', 'node:fs', 'node:test']);

console.log('builtinModules total entries: ' + builtinModules.length);
console.log('node: entries (' + specialEntries.length + '): ' + JSON.stringify(specialEntries));
console.log('filter(isBuiltin) on mixed deps: ' + JSON.stringify(filtered));
console.log('all non-string inputs return boolean false: true');
```

| 实测布尔结果与工程提示 | 返回值规则 | 实测布尔结果与工程提示 |
|---|---|---|
| isBuiltin('fs') 或 isBuiltin('fs/promises') | 裸名内建模块与裸子路径都返回布尔 true | `builtinModules.includes` 对这两种裸名也都是 true，因为数组里收录的本来就是它们的裸名字符串 |
| isBuiltin('node:fs') 或 isBuiltin('node:fs/promises') | 普通内建带 `node:` 前缀同样返回 true | 对应 `builtinModules.includes` 为 false——数组存的是裸名 `'fs'` 与 `'fs/promises'`，不含普通模块的前缀串 |
| isBuiltin('node:test') 与 `node:test/reporters` | 5 个特殊前缀内建模块之一返回 true | 数组原样收录了 `'node:test'` 与 `'node:test/reporters'`，故 `includes` 也为 true |
| isBuiltin('test')、isBuiltin('sqlite') 等裸特殊名 | 返回 false（裸名不是 Node 内建别名） | 对应的 `builtinModules.includes` 也是 false；这 5 个特殊模块只有带 `node:` 前缀的名字才算内建入口 |
| 非字符串输入（null、对象、数字、Symbol 等） | 统一返回严格布尔值 false 且不抛异常 | 数组、包装字符串对象、无原型对象、BigInt、函数输入实测也都返回 false，可直接当谓词回调传给 filter |
| 空串、`'node'`、`'node:'`、`'NODE:FS'` | 全部返回布尔 false，严格区分大小写 | `builtinModules.includes` 对这些同样为 false；协议前缀 `node:` 不能大写，光杆 `node` 也不是模块名 |
| 伪造子路径如 `'fs/nonexistent_sub_xyz'` | 返回 false，不做简单的目录前缀放行 | `'fs/'` 带尾随斜杠也为 false；对比合法的 `'fs/promises'` 为 true，说明查的是真实内建表而非 `startsWith` |
| `builtinModules` 数组本身（本构建 67 项） | 67 个字符串且无重复，62 个无冒号裸名 + 5 个前缀项 | 数组长度随 Node 版本增减不要写死进业务逻辑；数组中每个元素传给 `isBuiltin` 实测都返回 true |

## 静态扫描项目依赖时准确区分内建模块与第三方包

假设你写一个团队依赖治理工具：扫描业务仓库的 `import` 来源和 `package.json` 依赖声明，剔除 Node 内建模块后，只对剩下的第三方 npm 包做漏洞与许可证审计。团队成员习惯不一，有人写 `'fs'`，有人写 `'node:fs'`，有人用 `'node:fs/promises'`、`'assert/strict'` 或 `'node:test'`。工具第一版用 `builtinModules.includes(spec)`，报告里立刻冒出几十个 `'node:fs'`、`'node:path'` 的“未声明第三方依赖”告警，全是误报；而 `'node:test'` 又不在告警里——因为它恰好在那 5 个前缀条目里。这种半对半错的规则比全错更难排查，容易误导新人往 `package.json` 里补装根本不存在的 npm 包。

改成 `import { isBuiltin } from 'node:module'` 后，直接写 `deps.filter(isBuiltin)` 就能一步得到准确内建列表（同时容纳 `'fs'`、`'node:fs'`、`'node:test'`，自动排除裸 `'test'`、虚构包名、`null` 与数字），再取补集 `deps.filter(s => !isBuiltin(s))` 得到互不重叠的第三方候选列表——实测两组长度之和等于原长度且无交集。上游 AST 字段若是非字符串也不用提前包类型判断，直接传进函数就安全得到 false。

第二个常见需求是生成“本机内建模块清单”文档：不要把 `builtinModules` 的 67 个字符串当成统一格式的裸模块名列表，里面混着 5 个前缀项；盲目把所有项的 `node:` 前缀剥掉，又会造出 `'test'`、`'sqlite'` 这 5 个并不是内建入口的假裸名。展示时保留原始 `node:` 全名标注特殊项最稳妥。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';
import moduleDefault, { isBuiltin, builtinModules } from 'node:module';

const checks = {};

checks.export_shapes_and_identity_ok = (
  typeof isBuiltin === 'function' &&
  isBuiltin.length === 1 &&
  Array.isArray(builtinModules) &&
  moduleDefault.isBuiltin === isBuiltin &&
  moduleDefault.builtinModules === builtinModules
);

checks.builtin_modules_invariants_ok = (
  builtinModules.length === 67 &&
  builtinModules.every(x => typeof x === 'string') &&
  new Set(builtinModules).size === builtinModules.length
);

const prefixedEntries = builtinModules.filter(x => x.startsWith('node:'));
checks.node_prefix_entries_exact_five = (
  prefixedEntries.length === 5 &&
  JSON.stringify(prefixedEntries) === JSON.stringify(['node:ffi', 'node:sea', 'node:sqlite', 'node:test', 'node:test/reporters']) &&
  builtinModules.length - prefixedEntries.length === 62
);

const normalPairs = ['fs', 'fs/promises', 'path', 'http', 'assert/strict'].every(name => (
  isBuiltin(name) === true &&
  builtinModules.includes(name) === true &&
  isBuiltin('node:' + name) === true &&
  builtinModules.includes('node:' + name) === false
));
checks.plain_builtin_prefix_true_includes_false = normalPairs;

checks.special_test_prefix_only_matrix = (
  isBuiltin('test') === false &&
  builtinModules.includes('test') === false &&
  isBuiltin('node:test') === true &&
  builtinModules.includes('node:test') === true &&
  isBuiltin('node:test/reporters') === true &&
  builtinModules.includes('node:test/reporters') === true &&
  isBuiltin('test/reporters') === false &&
  builtinModules.includes('test/reporters') === false
);

const otherSpecials = ['sqlite', 'sea', 'ffi'].every(name => (
  isBuiltin('node:' + name) === true &&
  builtinModules.includes('node:' + name) === true &&
  isBuiltin(name) === false &&
  builtinModules.includes(name) === false
));
checks.special_sqlite_sea_ffi_matrix_ok = otherSpecials;

const nonStrings = [null, undefined, 0, false, NaN, {}, [], Symbol('a'), 123, true, () => {}];
checks.non_string_inputs_strict_false = nonStrings.every(v => {
  const r = isBuiltin(v);
  return r === false && typeof r === 'boolean';
});

const filteredOne = ['fs', 'fake_xyz', 'node:path', 123].filter(isBuiltin);
const filteredTwo = ['test', 'node:test', null].filter(isBuiltin);
checks.isbuiltin_direct_filter_callback_ok = (
  JSON.stringify(filteredOne) === JSON.stringify(['fs', 'node:path']) &&
  JSON.stringify(filteredTwo) === JSON.stringify(['node:test'])
);

checks.case_empty_unknown_all_false_both = ['NODE:FS', 'FS', 'node', 'node:', '', 'nonexistent_builtin_xyz_123'].every(s => (
  isBuiltin(s) === false && builtinModules.includes(s) === false
));

const mismatchCandidates = [
  'fs', 'node:fs', 'node:fs/promises', 'node:path', 'node:http', 'node:assert/strict',
  'node:timers/promises', 'node:util/types', 'node:stream/promises', 'node:test', 'test', 'nonexistent_builtin_xyz_123',
];
const onlyIsBuiltinTrue = mismatchCandidates.filter(s => isBuiltin(s) && !builtinModules.includes(s));
checks.prefix_only_mismatch_exact_eight = JSON.stringify(onlyIsBuiltinTrue) === JSON.stringify([
  'node:fs', 'node:fs/promises', 'node:path', 'node:http', 'node:assert/strict',
  'node:timers/promises', 'node:util/types', 'node:stream/promises',
]);

for (const [k, v] of Object.entries(checks)) {
  assert.strictEqual(v, true, 'check failed: ' + k);
}
assert.equal(Object.keys(checks).length, 10);
assert.equal(new Set(Object.keys(checks)).size, 10);
for (const k of Object.keys(checks)) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_shapes_and_identity_ok=true
builtin_modules_invariants_ok=true
node_prefix_entries_exact_five=true
plain_builtin_prefix_true_includes_false=true
special_test_prefix_only_matrix=true
special_sqlite_sea_ffi_matrix_ok=true
non_string_inputs_strict_false=true
isbuiltin_direct_filter_callback_ok=true
case_empty_unknown_all_false_both=true
prefix_only_mismatch_exact_eight=true
```

![isBuiltin 与 builtinModules 前缀判定差异实测 终端实测输出截图](/images/node-module-isbuiltin-builtinmodules-prefix-output.png)

前 3 行验证导出形态、数组基本不变量与特殊前缀名单。`export_shapes_and_identity_ok=true` 确认 `isBuiltin` 的 `typeof` 是 `'function'` 且 `.length` 精确为 1，`builtinModules` 满足 `Array.isArray` 为 true；默认导出属性与命名导入引用严格相等（“moduleDefault.isBuiltin === isBuiltin” 与 “moduleDefault.builtinModules === builtinModules” 均 true），两种导入方式拿到的是同一函数与同一数组。`builtin_modules_invariants_ok=true` 核实本机 Node v26.13.1 下数组长度精确为 67、元素全是字符串、用 `new Set` 去重后大小仍为 67（无重复元素）；67 只是本构建快照，业务逻辑不要拿数组长度当判定条件。`node_prefix_entries_exact_five=true` 过滤以 `'node:'` 开头的条目：长度精确为 5，`JSON.stringify` 后精确等于 `["node:ffi","node:sea","node:sqlite","node:test","node:test/reporters"]`（顺序也一致），其余 62 项全部不带 `node:` 前缀——像 `'fs/promises'`、`'assert/strict'` 这类子路径在数组里也是不带前缀的裸形式。

第 4 至第 6 行给出普通内建与特殊前缀内建的两组精确矩阵。`plain_builtin_prefix_true_includes_false=true` 对 `'fs'`、`'fs/promises'`、`'path'`、`'http'`、`'assert/strict'` 五个普通模块（含一级裸名与斜杠裸子路径）逐一验证：裸名在 `isBuiltin` 和 `includes` 都是 true；加 `'node:'` 前缀后 `isBuiltin` 仍是 true，但 `includes` 立刻变 false！因为 `includes` 只是数组字符串精确查找，普通项只存裸名，自然找不到 `'node:fs'` 字符串；而 `isBuiltin` 同时理解普通模块的两种写法。`special_test_prefix_only_matrix=true` 看 `test` 家族反转：裸 `'test'` 在两个判断里双 false（留给第三方包生态，Node 没给测试模块注册裸 `test` 别名）；`'node:test'` 与 `'node:test/reporters'` 双双为 true（它们本身就是数组里原样收录的前缀条目）；裸 `'test/reporters'` 则双 false。`special_sqlite_sea_ffi_matrix_ok=true` 把 `'sqlite'`、`'sea'`、`'ffi'` 也按同规则验证：带 `node:` 前缀双 true，去前缀裸名双 false。所以 5 个特殊内建统一遵循“带前缀双 true、裸名双 false”，与普通模块的“裸名双 true、前缀名一 true 一 false”形成清晰对照。

第 7 与第 8 行验证非字符串容错与 `filter` 直接回调。`non_string_inputs_strict_false=true` 把 `null`、`undefined`、数字 `0`、`false`、`NaN`、对象 `{}`、数组 `[]`、`Symbol('a')`、数字 `123`、布尔 `true` 和空函数共 11 种非字符串挨个传入：每个返回值都严格 “=== false” 且 `typeof` 结果为 `'boolean'`，没有一次抛异常——说明 `isBuiltin` 内部先判类型，不是上来就对参数调字符串方法的脆弱实现。`isbuiltin_direct_filter_callback_ok=true` 直接把函数引用传给 `filter`：对 `['fs', 'fake_xyz', 'node:path', 123]` 得到精确的 `['fs', 'node:path']`（数字滤掉、前缀内建保留）；对 `['test', 'node:test', null]` 得到精确的 `['node:test']`（裸 test 和 null 滤掉）——不用写箭头函数包装，也不怕 `filter` 回调多传下标参数影响结果。

最后 2 行检查大小写与空串边界并汇总不一致清单。`case_empty_unknown_all_false_both=true` 验证 `'NODE:FS'`、`'FS'`、`'node'`、`'node:'`、空串 `''` 和 `'nonexistent_builtin_xyz_123'` 在 `isBuiltin` 与 `includes` 里全为 false——连 `'node:'` 协议前缀部分都必须小写，光写 `'node'` 或 `'node:'` 也不是模块名。`prefix_only_mismatch_exact_eight=true` 从 12 个候选串中筛出“`isBuiltin` 为 true 但 `includes` 为 false”的项，结果精确是 8 个带前缀普通模块：`node:fs`、`node:fs/promises`、`node:path`、`node:http`、`node:assert/strict`、`node:timers/promises`、`node:util/types`、`node:stream/promises`。名单里不含 `'node:test'`（它两边都为 true）也不含 `'test'`（两边都为 false）——这 8 项集中体现了普通模块前缀形式在数组精确查找中的盲区。

## 常见报错与排查对照

下表列出在 Node.js 项目中使用 `isBuiltin` 或 `builtinModules` 做模块归类时最常见的八类误判现象、代码原因与修复方案，帮助你在写依赖扫描、打包外置或白名单校验时避开前缀与类型陷阱。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 'node:fs' 被依赖审计当成第三方包报错 | 用 `builtinModules.includes(spec)` 查带 `node:` 前缀的普通内建名，数组里只有裸 `'fs'` | 改用 `module.isBuiltin(spec)` 统一判定，它能同时识别裸名、`node:` 前缀与子路径前缀形式 |
| 'node:test' 没被误判而 'node:fs' 被漏判 | `builtinModules` 里专门收录了 5 个带 `node:` 前缀的特殊条目但普通项只收裸名 | 认清数组是原始规范名快照而非通用谓词，所有是否内建的判断统一走 `isBuiltin` 函数 |
| 拿裸 'test' 当 Node 测试模块判为内建 | 凭直觉以为内建模块都有裸名别名，实际裸 `'test'` 未注册为 Node 内建入口 | 测试与特殊模块统一写带 `node:` 的完整说明符 `'node:test'`，用 `isBuiltin` 预判确认 |
| 静态扫描脏数据时 isBuiltin 之外自己先炸了 | 代码在调判定前自作主张写 `s.trim()` 或 `s.startsWith('node:')`，遇到 null 或数字抛 TypeError | 模块名是否内建的判断直接调 `isBuiltin(s)`，非字符串它原生返回 false，不需要先调字符串方法 |
| 直接把 builtinModules 所有项剥掉 node: 前缀用 | 剥掉前缀后 5 个特殊模块变成 `'test'`、`'sqlite'` 等不被 Node 识别的非法裸模块名 | 展示或引用时保留这 5 项的 `node:` 前缀；只在剥掉后 `isBuiltin` 仍为 true 的普通项上剥前缀 |
| 开发者自定义字符串前缀正则把假子路径错误放行 | 自己写 `startsWith('fs')` 或 `startsWith('node:fs')` 判断内建，把 `'fs/nonexistent_sub_xyz'` 也算内建 | 不要手写前缀正则代替官方判定，直接调 `isBuiltin` 查真实内建注册表，精确拦截伪造子路径 |
| 把大写 'NODE:FS' 或协议头 'node:' 传给 includes | 模块说明符与前缀严格区分大小写，空串或残缺协议头本来就不在清单里 | 校验配置来源拼写是否规范，按精确小写说明符传入；别把 `node:` 字符串本身当内建模块 |
| 担心直接写 filter(isBuiltin) 回调参数污染 | 误以为 Array.filter 传入的 index、array 参数会干扰 `isBuiltin` 第二个形参 | `isBuiltin.length` 为 1 且只读取第一个参数，多余回调参数被安全忽略，可直接写 `filter(isBuiltin)` |

## 剥前缀陷阱、装箱与非原型对象边界及纯函数契约

进阶脚本从工程实战与集合关系两个角度深挖 `isBuiltin` 与 `builtinModules` 的边界：模拟真实依赖数组对比 `filter(isBuiltin)` 和 `filter(includes)` 的误杀清单；验证把 `builtinModules` 所有 `node:` 前缀暴力剥掉后会产生哪 5 个假内建裸名。

随后测试装箱字符串 `new String('fs')`、无原型对象 `Object.create(null)`、BigInt 等特殊值是否仍安全返回 false，测试伪造子路径和尾随斜杠，并验证 `isBuiltin` 忽略多余实参、不修改原数组以及 `filter` 二分的完备互斥性。

```javascript
import assert from 'node:assert/strict';
import { isBuiltin, builtinModules } from 'node:module';

const checks = {};

const strippedList = builtinModules.map(s => (s.startsWith('node:') ? s.slice(5) : s));
const strippedNotBuiltin = strippedList.filter(s => !isBuiltin(s)).sort();
checks.stripping_prefix_breaks_special_five = (
  new Set(strippedList).size === 67 &&
  JSON.stringify(strippedNotBuiltin) === JSON.stringify(['ffi', 'sea', 'sqlite', 'test', 'test/reporters']) &&
  strippedList.every(s => s.startsWith('node:') === false)
);

const deps = ['fs', 'node:fs', 'path', 'node:path', 'node:test', 'test', 'react_fake_pkg', 'lodash_fake_pkg', null, 42];
const viaIsBuiltin = deps.filter(isBuiltin);
const viaIncludes = deps.filter(x => typeof x === 'string' && builtinModules.includes(x));
checks.real_deps_filter_contrast_matrix = (
  JSON.stringify(viaIsBuiltin) === JSON.stringify(['fs', 'node:fs', 'path', 'node:path', 'node:test']) &&
  JSON.stringify(viaIncludes) === JSON.stringify(['fs', 'path', 'node:test'])
);

const weirdNonStrings = [Object.create(null), new String('fs'), 1n, Symbol(), -0, Infinity, new Date(0), /fs/];
checks.boxed_and_null_proto_strict_false = weirdNonStrings.every(v => isBuiltin(v) === false);

checks.fake_subpath_and_trailing_slash_false = [
  'fs/', 'node:fs/', 'fs/nonexistent_sub_xyz', 'node:fs/nonexistent_sub_xyz', 'fs/nonexistent', 'node:fs/nonexistent',
].every(s => isBuiltin(s) === false && builtinModules.includes(s) === false);

checks.extra_callback_arguments_ignored = (
  isBuiltin('fs', 0, ['fs']) === true &&
  isBuiltin('fake_pkg', 1, ['fake_pkg']) === false &&
  isBuiltin('fs', 'extra', { a: 1 }, 99) === true &&
  JSON.stringify(['fs', 'node:path', 'test'].filter((v, i, arr) => isBuiltin(v, i, arr))) === JSON.stringify(['fs', 'node:path'])
);

checks.module_host_itself_is_normal_entry = (
  isBuiltin('module') === true &&
  builtinModules.includes('module') === true &&
  isBuiltin('node:module') === true &&
  builtinModules.includes('node:module') === false
);

const snapshotBefore = JSON.stringify(builtinModules);
let stableLoop = true;
for (let i = 0; i < 200; i++) {
  if (isBuiltin('node:fs') !== true || isBuiltin('fs') !== true || isBuiltin('test') !== false || isBuiltin(null) !== false) {
    stableLoop = false;
  }
}
checks.repeated_pure_calls_do_not_mutate_list = stableLoop && JSON.stringify(builtinModules) === snapshotBefore;

const mixedPool = ['fs', 'node:fs', 'node:test', 'test', 'path', 'fake_pkg', 'node:sqlite'];
const yesSet = mixedPool.filter(isBuiltin);
const noSet = mixedPool.filter(s => !isBuiltin(s));
checks.partition_complement_disjoint_complete = (
  yesSet.length + noSet.length === mixedPool.length &&
  yesSet.every(s => !noSet.includes(s)) &&
  JSON.stringify(yesSet) === JSON.stringify(['fs', 'node:fs', 'node:test', 'path', 'node:sqlite']) &&
  JSON.stringify(noSet) === JSON.stringify(['test', 'fake_pkg'])
);

const colonItems = builtinModules.filter(s => s.includes(':'));
const bareItems = builtinModules.filter(s => !s.includes(':'));
checks.list_colon_partition_5_and_62 = (
  colonItems.length === 5 &&
  bareItems.length === 62 &&
  colonItems.every(s => s.startsWith('node:')) &&
  bareItems.every(s => !s.startsWith('node:'))
);

checks.all_listed_entries_recognized_by_isbuiltin = (
  builtinModules.every(s => isBuiltin(s) === true) &&
  builtinModules.every(s => builtinModules.includes(s) === true)
);

for (const [k, v] of Object.entries(checks)) {
  assert.strictEqual(v, true, 'check failed: ' + k);
}
assert.equal(Object.keys(checks).length, 10);
assert.equal(new Set(Object.keys(checks)).size, 10);
for (const k of Object.keys(checks)) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
stripping_prefix_breaks_special_five=true
real_deps_filter_contrast_matrix=true
boxed_and_null_proto_strict_false=true
fake_subpath_and_trailing_slash_false=true
extra_callback_arguments_ignored=true
module_host_itself_is_normal_entry=true
repeated_pure_calls_do_not_mutate_list=true
partition_complement_disjoint_complete=true
list_colon_partition_5_and_62=true
all_listed_entries_recognized_by_isbuiltin=true
```

前 2 行直接演示两个最有实战价值的陷阱。`stripping_prefix_breaks_special_five=true` 把 `builtinModules` 里所有以 `'node:'` 开头的字符串切掉前 5 个字符：新数组长度仍是 67、`Set` 大小仍是 67（没有撞名合并）、所有元素都不带 `node:` 前缀，表面看是干净的“全裸名清单”；但用 `isBuiltin` 复核，其中返回 false 的项排序后精确是 `'ffi'`、`'sea'`、`'sqlite'`、`'test'`、`'test/reporters'` 这 5 个名字！剥前缀并没有把特殊项变成合法裸内建，反而造出了 5 个 Node 根本不认的伪裸名。`real_deps_filter_contrast_matrix=true` 用贴近真实项目的混合依赖数组（含 `'fs'`、`'node:fs'`、`'path'`、`'node:path'`、`'node:test'`、裸 `'test'`、两个虚构第三方包名、`null` 和 42）对比两种过滤：`deps.filter(isBuiltin)` 结果精确为 `['fs', 'node:fs', 'path', 'node:path', 'node:test']`（5 个内建全保留，非内建全排除）；而用 `builtinModules.includes`（还加了 “typeof x === 'string'” 保护）结果只有 `['fs', 'path', 'node:test']`——把 `'node:fs'` 和 `'node:path'` 漏掉了，却让 `'node:test'` 侥幸通过！这正解释了为什么该 bug 自测难发现：开发者测试若只写 `'fs'` 和 `'node:test'`，`includes` 全对，直到真实代码出现 `'node:fs'` 才暴雷，因此内建判定必须统一走 `isBuiltin`。

第 3 至第 5 行把输入与回调边界推向极端。`boxed_and_null_proto_strict_false=true` 测试 `Object.create(null)`（无原型方法，若实现做隐式字符串转换会直接抛错）、`new String('fs')`（装箱 String 对象）、`1n`（BigInt）、无参 `Symbol()`、`-0`、`Infinity`、`new Date(0)` 与 `/fs/` 正则：全部严格返回 `false` 不抛错。无原型对象不炸证明内部没有危险隐式强转，装箱字符串返回 false 则证明它只认原始 primitive string、不拆包装对象。`fake_subpath_and_trailing_slash_false=true` 测 `'fs/'`、`'node:fs/'` 及 `'fs/nonexistent_sub_xyz'` 等 6 个假子路径或尾随斜杠串，`isBuiltin` 与 `includes` 全为 false——对比 `'fs/promises'` 为 true，坐实 `isBuiltin` 查的是精确内建表而非 `startsWith('fs/')` 式目录前缀匹配，自己写正则模拟它必会误放行假后缀。`extra_callback_arguments_ignored=true` 说透回调参数问题：手工多传参调用 `isBuiltin('fs', 0, ['fs'])` 或 `isBuiltin('fs', 'extra', { a: 1 }, 99)` 都返回 true，假包名多传参仍返回 false；显式写 “(v, i, arr) => isBuiltin(v, i, arr)” 跑 `filter` 的结果也与直接 `filter(isBuiltin)` 完全一致——与 `.length` 为 1 互证，函数只读首参，多余回调实参被安全忽略。

第 6 至第 8 行验证宿主模块归类、纯函数契约与二分完备性。`module_host_itself_is_normal_entry=true` 测宿主模块自身：裸 `'module'` 双 true，`'node:module'` 为 `isBuiltin` true、`includes` false——连 `node:module` 自己也属于普通裸名收录项而非那 5 个特殊前缀项。`repeated_pure_calls_do_not_mutate_list=true` 连续循环 200 次查询 `'node:fs'`、`'fs'`、`'test'`、`null` 结果恒定，且循环前后 `JSON.stringify(builtinModules)` 完全相等——证明 `isBuiltin` 是无副作用纯函数，调用不会往数组里塞、删或重排元素（数组本身是可变引用，业务方也别去改它）。`partition_complement_disjoint_complete=true` 对 7 元素混合池分别用 `filter(isBuiltin)` 和 “filter(s => !isBuiltin(s))” 分两组：两组长度和精确为原长度 7、交集为空（任意元素不在另一组），内容精确为内建组 `['fs', 'node:fs', 'node:test', 'path', 'node:sqlite']` 与非内建组 `['test', 'fake_pkg']`，用于审计分类时对账无遗漏、无重叠。

最后 2 行从数组结构与集合包含关系收束全篇。`list_colon_partition_5_and_62=true` 按是否含冒号 `:` 分组：含冒号恰好 5 个且全以 `'node:'` 开头，不含冒号恰好 62 个且全不以 `'node:'` 开头（5 加 62 等于 67）——带前缀项与含冒号项完全重合，其余 62 项连冒号都没有（子路径分隔符是 `/` 而非 `:`）。`all_listed_entries_recognized_by_isbuiltin=true` 验证数组全部 67 个元素传给 `isBuiltin` 全部为 true（`every` 通过），且它们自身在 `includes` 中也全为 true。用集合关系一句话总结：`builtinModules` 列出的名字必然都被 `isBuiltin` 认可，“`includes` 为 true”充分蕴含“`isBuiltin` 为 true”；但反向不成立（如 `'node:fs'` 不在数组里却被 `isBuiltin` 认可）——从数学上证明了判定内建模块应选用 `isBuiltin` 而非数组 `includes`。

## 注意事项与适用边界

- 不要在业务代码里断言 `builtinModules.length` 等于固定值 67 来决定逻辑分支，数组长度随 Node 版本内建模块增减变化；67 只作为 v26.13.1 的实测记录。
- `isBuiltin` 只认原始字符串值，装箱后的 `new String('fs')` 对象会返回 false；通常来自 import 语句或配置文件的值本来就是原始字符串，但若上游经过包装需先取值。
- 用 `isBuiltin` 判断 ESM 或 CommonJS 的模块说明符字符串时，它只判断名字是不是内建，不会执行模块加载或检查该内建模块在当前运行参数下是否可用（如特定实验开关状态）。
- 对带查询串或文件后缀的非模块说明符不要传给 `isBuiltin` 期待特殊处理；它面向 Node 内建说明符精确匹配，`node:fs` 能识别而大写或带路径噪声的串一律返回 false。

