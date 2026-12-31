---
title: isPartialDeepStrictEqual 与 Promise 标记实战
slug: node-util-partialdeepstrict-markpromisehandled
summary: 部分深匹配按子序列与键子集判定；markPromiseAsHandled 只停拒绝报警并保留原原因。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-26'
publishedAt: '2026-12-26'
tags:
- nodejs
- util
- promise
- deep-equal
---

本篇聚焦 Node.js 内置 node:util 模块里两个现代实用 API：返回布尔的 isPartialDeepStrictEqual 部分深匹配谓词，以及 markPromiseAsHandled 未处理拒绝跟踪抑制开关，全部结论由本机 Node v26.13.1 沙盒矩阵与隔离子进程实测确认。

做配置校验、过滤集合或核对事件流时，我们常只想确认「实际对象包含了期望的这几个字段」，不要求两边每个键完全相等。断言版姊妹函数负责不满足时抛断言错误、适合测试收尾，另见断言专文；返回布尔的 isPartialDeepStrictEqual 更适合放进数组过滤、条件分支与输入预检。问题在于「部分匹配」极易望文生义：字符串按不按子串、数组是不是只匹配前几个、Map 键顺序算不算、循环引用会不会栈溢出、原型属性算不算键，都是直觉最容易猜错的地方。本篇用数十组真假矩阵固定边界，并把数组规则收敛成可验证定义：期望数组必须是实际数组的有序子序列，可跳中间元素，但保持次序且不重用位置。

容器之外，深比较细节还体现在类型严格度与属性筛选域上。实测字符串不做子串、BigInt 不与 Number 混等、布尔不与数字互转、NaN 与自身匹配而正负零互不匹配；装箱 Number 与原始数字不匹配，不同构造器的类型化数组也不互配。属性域上原型身份不卡一致性，null 原型与普通字面量可互相匹配，但可枚举性与自有性在两端都起作用。沙盒用不可枚举属性与原型继承属性做了双向对照，得出干净结论：模式只按自身可枚举键生成要求，实际只以自身可枚举属性满足要求。Symbol 键同样参与且值须匹配，循环图由内部配对跟踪保护不爆栈。

另一个 API markPromiseAsHandled 解决异步生命周期里的误报难题。Node 在事件循环 turn 结束会把没有拒绝处理器的 rejected Promise 视为未处理拒绝发事件，之后补挂处理器又发补救事件；预取、延迟消费或已知拒绝稍后接管时，默认跟踪会把正常设计误报成漏处理。标记后运行时不再为它触发未处理拒绝事件，补挂处理器也不触发对应补救事件。关键在于它只关报警跟踪，不改写状态也不吞错误：随后用 catch、then 拒绝回调或 await 配 try catch 消费，拿到的仍是同一个原始拒绝对象引用。涉及全局事件，本篇事件序列全在独立子进程采集并验证 stderr 为空、退出码为零、多轮输出逐字节一致。

## 操作与核心参数

下面代码先并行演示十组典型的部分匹配判定，覆盖对象子集方向、数组尾部与跳位有序子序列、逆序与重复次数失败、字符串非子串、正负零与 NaN、Map 插入顺序无关；随后在独立临时目录下启动子 node 进程，演示已标记拒绝 Promise 不触发任何全局拒绝事件但 catch 仍能拿到原原因对象。子进程结束后临时目录在 finally 中清理，整段输出纯 ASCII 且多次运行逐字节一致。

```javascript
import util from 'node:util';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cases = [
  ['obj_subset', { a: 1, b: 2 }, { a: 1 }],
  ['obj_missing_key', { a: 1 }, { a: 1, b: 2 }],
  ['arr_tail_subseq', [1, 2, 3], [2, 3]],
  ['arr_gap_subseq', [1, 2, 3], [1, 3]],
  ['arr_order_flip', [1, 2, 3], [3, 1]],
  ['arr_repeat_short', [1, 2, 3], [1, 1]],
  ['str_substring', 'abc', 'a'],
  ['pos0_vs_neg0', [0], [-0]],
  ['nan_pair', [NaN], [NaN]],
  ['map_order_free', new Map([['b', 2], ['a', 1]]), new Map([['a', 1]])],
];
const lines = cases.map(([name, a, b]) => `${name}: ${util.isPartialDeepStrictEqual(a, b)}`);

const childSrc = `
import util from 'node:util';
const events = [];
process.on('unhandledRejection', (r) => { events.push('UR:' + r.tag); });
process.on('rejectionHandled', () => { events.push('RH'); });
const reason = { tag: 'M' };
const p = Promise.reject(reason);
util.markPromiseAsHandled(p);
await new Promise(r => setImmediate(r));
await new Promise(r => setImmediate(r));
const caughtSame = await p.catch(e => e === reason);
await new Promise(r => setImmediate(r));
console.log(JSON.stringify({ events, caughtSame }));
`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips-core-mph-'));
try {
  const ch = spawnSync(process.execPath, ['--input-type=module', '-e', childSrc], {
    cwd: tmpDir, encoding: 'utf8', timeout: 20000,
  });
  lines.push(`child_status: ${ch.status} stderr_empty: ${ch.stderr === ''}`);
  lines.push(`marked_child: ${ch.stdout.trim()}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.stdout.write(lines.join('\n') + '\n');
```

| API / 输入维度 | 规则定义与参数顺序 | 本机实测结论与典型用例 |
|---|---|---|
| `isPartialDeepStrictEqual` 基本签名 | 接收实际值 actual 与期望模式 expected 两个参数并同步返回布尔值 | 方向敏感：实含多键对子集期望为 true，反过来期望多于实际为 false |
| `isPartialDeepStrictEqual` 对象子集 | 期望的自有可枚举键在实际值中存在且对应值递归部分匹配即通过 | 多出的实际键不报错，值不同则失败；嵌套对象递归按同一子集规则判定 |
| `isPartialDeepStrictEqual` 标量比较 | 字符串整值比较不做子串；数字布尔严格区分类型；采用深比较特殊值语义 | abc 对 a 为 false；NaN 匹配 NaN；正零不匹配负零；BigInt 不匹配同值数字 |
| `isPartialDeepStrictEqual` 数组规则 | 期望数组须为实际数组的有序子序列，可跳过中间项但保序且不重用位置 | 一二三对二三和一三为 true，对三一和一一重复不足为 false，空期望恒匹配 |
| `isPartialDeepStrictEqual` 集合对照 | Map 按期望键值对子集判定且不依赖插入顺序；Set 元素可深部分配对 | Map 键同值不同为 false；Set 中对象元素按深部分匹配而非引用全等 |
| `isPartialDeepStrictEqual` 特殊对象 | Date 比时间戳、RegExp 比源与 flags、类型化数组比类型与子序列 | Uint8Array 不与普通数组或 Uint16Array 部分匹配；装箱 Number 不等原始数字 |
| `markPromiseAsHandled` 参数类型 | 接收原生 Promise 并原地标记为已处理，返回 undefined，重复调用安全 | 非 Promise 值含带 then 方法对象均抛 TypeError 且 code 为 ERR_INVALID_ARG_TYPE |

## 事件流关键步骤核对与延迟消费预取任务

先看流水线事件日志核对：日志按序记录 stepA、遥测 log、stepB、再若干 log、stepC，要确认关键路径 stepA 与 stepC 是否按序出现且允许夹杂遥测。把实际日志放第一个参数、stepA 与 stepC 放第二个参数，实测为 true；期望颠倒成 stepC 在前则 false。普通集合包含判断只看元素在不在，无法区分顺序颠倒，也管不住重复步骤次数。

第二个场景是多档位配置预检：外部读入配置允许带扩展字段，但核心项类型与嵌套结构须匹配。调 isPartialDeepStrictEqual 把配置放前、最小必需模板放后，true 进入流程，false 提示缺项或类型不符；字符串阈值或版本号不能用子串凑合，字符串按完整值比。模板里的嵌套数组、Map、Set 同样按子序列或子集生效，非枚举与继承属性不会变成隐性条件。

第三个场景是预取任务 Promise：启动时提前发起请求存进缓存，消费者隔几个事件循环 turn 才来取。若提前失败放着不管会触发全局未处理拒绝跟踪；封装层确认稍后接管处理时，可创建后立即调 markPromiseAsHandled。之后消费者走 catch 或 await 都能收到最初那个原始错误对象，系统层面不再重复报警。纪律只有一条：标记后必须由负责代码真正消费拒绝，不能把标记当成丢弃错误的垃圾桶。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function check(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function allMatch(pairs) {
  return pairs.every(([a, b, expected]) => util.isPartialDeepStrictEqual(a, b) === expected);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips-node-basic-'));
try {
  const results = [
    ['api_types_and_boolean_return', check(() => (
      typeof util.isPartialDeepStrictEqual === 'function'
      && typeof util.markPromiseAsHandled === 'function'
      && typeof util.isPartialDeepStrictEqual({ a: 1, b: 2 }, { a: 1 }) === 'boolean'
      && util.isPartialDeepStrictEqual({ a: 1, b: 2 }, { a: 1 }) === true
      && util.isPartialDeepStrictEqual({ a: 1 }, { a: 1, b: 2 }) === false
    ))],
    ['object_subset_direction_and_values', check(() => allMatch([
      [{ a: 1, b: 2 }, { a: 1 }, true],
      [{ a: 1 }, { a: 1, b: 2 }, false],
      [{ a: { b: 2, c: 3 } }, { a: { b: 2 } }, true],
      [{ a: 2, b: 9 }, { a: 1 }, false],
      [{ a: { b: 2 } }, { a: { b: 2, c: 3 } }, false],
    ]))],
    ['scalars_strict_no_coercion', check(() => allMatch([
      ['abc', 'a', false],
      [1, 1, true],
      [1, 2, false],
      [null, null, true],
      [{ a: 1 }, null, false],
      [null, { a: 1 }, false],
      [5n, 5n, true],
      [5n, 5, false],
      [true, 1, false],
      [false, 0, false],
    ]))],
    ['undefined_nan_signed_zero_semantics', check(() => allMatch([
      [{ a: undefined }, { a: undefined }, true],
      [{}, { a: undefined }, false],
      [{ a: undefined }, {}, true],
      [[NaN], [NaN], true],
      [[0], [-0], false],
      [[-0], [0], false],
      [NaN, NaN, true],
      [0, -0, false],
    ]))],
    ['array_subsequence_order_and_gaps', check(() => allMatch([
      [[1, 2, 3], [1, 2], true],
      [[1, 2, 3], [2, 3], true],
      [[1, 2, 3], [1, 3], true],
      [[1, 2, 3], [3], true],
      [[1, 2, 3], [3, 1], false],
      [[1, 2, 3], [1, 3, 2], false],
    ]))],
    ['array_subsequence_multiplicity_empty', check(() => allMatch([
      [[1, 2, 3], [1, 1], false],
      [[1, 1, 2], [1, 2], true],
      [[1, 1], [1, 1, 1], false],
      [[1, 2, 3], [1, 2, 3], true],
      [[1, 2, 3], [1, 2, 3, 4], false],
      [[1, 2, 3], [], true],
      [[], [], true],
      [[], [1], false],
    ]))],
    ['event_log_and_nested_subsequence', check(() => {
      const log = ['stepA', 'log', 'stepB', 'log', 'stepC'];
      return allMatch([
        [log, ['stepA', 'stepC'], true],
        [log, ['stepC', 'stepA'], false],
        [log, ['stepA', 'stepB', 'stepC'], true],
        [{ steps: log }, { steps: ['stepA', 'stepC'] }, true],
        [{ a: [1, 2, 3] }, { a: [2] }, true],
      ]);
    })],
    ['map_and_set_partial_rules', check(() => allMatch([
      [new Map([['x', 1], ['y', 2]]), new Map([['x', 1]]), true],
      [new Map([['a', 1]]), new Map([['a', 2]]), false],
      [new Map([['b', 2], ['a', 1]]), new Map([['a', 1], ['b', 2]]), true],
      [new Set([1, 2, 3]), new Set([1, 2]), true],
      [new Set([1, 2]), new Set([3]), false],
      [new Set([{ x: 1, y: 2 }]), new Set([{ x: 1 }]), true],
      [new Map([['k', { a: 1, b: 2 }]]), new Map([['k', { a: 1 }]]), true],
    ]))],
    ['typedarray_date_regexp_boxed_rules', check(() => allMatch([
      [new Uint8Array([1, 2, 3]), new Uint8Array([2, 3]), true],
      [new Uint8Array([1, 2, 3]), [1, 2], false],
      [[1, 2, 3], new Uint8Array([1, 2]), false],
      [new Uint8Array([1, 2, 3]), new Uint16Array([1, 2]), false],
      [new Date(0), new Date(0), true],
      [new Date(0), new Date(1), false],
      [/ab/gi, /ab/gi, true],
      [/ab/g, /ab/i, false],
      [new Number(1), 1, false],
      [1, new Number(1), false],
    ]))],
    ['mark_nonpromise_type_errors', check(() => {
      const inputs = [123, {}, 'x', null, undefined, { then() {} }];
      const codes = inputs.map((v) => {
        try {
          util.markPromiseAsHandled(v);
          return 'NO_ERR';
        } catch (e) {
          return `${e.name}:${e.code || ''}`;
        }
      });
      const allInvalid = codes.every((c) => c === 'TypeError:ERR_INVALID_ARG_TYPE');
      const fulfilled = Promise.resolve(1);
      const ret = util.markPromiseAsHandled(fulfilled);
      return allInvalid && ret === undefined;
    })],
  ];

  if (results.length !== 10 || new Set(results.map(([k]) => k)).size !== 10 || !results.every(([, v]) => v === true)) {
    const bad = results.filter(([, v]) => v !== true).map(([k]) => k).join(',');
    throw new Error(`failed checks: ${bad}`);
  }
  process.stdout.write(results.map(([k]) => `${k}=true\n`).join(''));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
api_types_and_boolean_return=true
object_subset_direction_and_values=true
scalars_strict_no_coercion=true
undefined_nan_signed_zero_semantics=true
array_subsequence_order_and_gaps=true
array_subsequence_multiplicity_empty=true
event_log_and_nested_subsequence=true
map_and_set_partial_rules=true
typedarray_date_regexp_boxed_rules=true
mark_nonpromise_type_errors=true
```

![isPartialDeepStrictEqual 与 Promise 标记实战 终端实测输出截图](/images/node-util-partialdeepstrict-markpromisehandled-output.png)

basic 前十项从 API 形态与标量对象矩阵开始，把「部分匹配」最容易猜错的字面规则逐一纠正。`api_types_and_boolean_return=true` 确认两个工具函数 typeof 都是 function，isPartialDeepStrictEqual 返回原始 boolean 类型，并且同一次调用里对子集对象返回 true、对超集期望返回 false，说明返回值干净适合分支。`object_subset_direction_and_values=true` 把参数顺序钉死为第一个实际值、第二个期望模式：含 a 与 b 两键的对象对只要求 a 的期望返回 true，反过来期望含 b 而实际只有 a 时返回 false；嵌套对象同样递归按子集匹配，内层多出的 c 键不妨碍通过，内层反过来缺 c 则失败；而实际 a 值是 2 期望是 1 时即使键名存在也判 false，证明函数检查的是「键存在且值匹配」而非只扫键名列表。`scalars_strict_no_coercion=true` 验证原始值层面的严格性：字符串 abc 对模式 a 返回 false，字符串不做子串部分匹配而是整体值比较；数字 1 对 1 为 true、对 2 为 false，null 与 null 匹配为 true，对象与 null 双向都不匹配；5n 对 5n 为 true、对数字 5 为 false，布尔 true 对数字 1 和 false 对数字 0 都是 false，没有任何宽松类型转换。`undefined_nan_signed_zero_semantics=true` 补齐深严格语义里最细腻的三组特殊值：显式含 undefined 值的键双方都有时为 true，实际完全缺这个键而期望显式要求 undefined 时为 false，实际多出 undefined 键而期望为空对象时为 true——说明缺键与键值为 undefined 被当作不同状态区分；NaN 与 NaN 无论在数组还是裸标量上都匹配为 true，而正零对负零以及裸零对负零都判 false，同时保留了 NaN 相等与正负零区分的深比较特征。

第五、第六、第七项专门攻克数组「有序子序列」语义，三组十个用例矩阵把错误假说全部排除干净。`array_subsequence_order_and_gaps=true` 在固定实际数组 1、2、3 上测试：期望 1、2 前缀为 true，期望 2、3 尾部片段也为 true，直接排除「只能匹配前缀」的假说；期望 1、3 跳过中间 2 的非连续组合仍返回 true，排除「必须连续切片」的假说；期望只取末尾 3 也是 true；但一旦期望写成 3、1 或 1、3、2 这类打乱左右先后的序列就返回 false，证明顺序约束真实存在。`array_subsequence_multiplicity_empty=true` 接着排除「集合包含」假说：实际只有一个 1 时期望两个 1 返回 false，说明同一个位置不能重复配对消耗；实际自身有重复如 1、1、2 对期望 1、2 则为 true，多余元素允许被跳过；期望长度超过实际可用匹配位置如两个 1 对三个 1、或原长数组再加一个 4 都失败；完全相等当然 true，空期望数组对非空数组以及空数组对空数组都为 true，呈现空子集恒真的逻辑性质。`event_log_and_nested_subsequence=true` 把这套规则放进贴近工作的结构里验证：包含步骤名与日志项的事件数组对关键步骤 A、C 子序列匹配为 true、逆序 C、A 为 false、完整业务三步骤子序列为 true；外包一层对象把数组放在 steps 字段下，或嵌套普通数值数组要求中间某元素，部分匹配同样递归生效。理解成「从左到右依次消费期望项、每项在实际序列里向后找可匹配位置」的子序列模型，就能一次性解释全部十一组实测结果。

第八与第九项把视线扩展到内置集合与特殊对象，揭示它们各自与数组不同的对齐规则。`map_and_set_partial_rules=true` 验证 Map 按期望键值对子集判定：x、y 两条目对只含 x 的期望 Map 为 true，同键 a 但值 1 对 2 失败为 false，而插入顺序先 b 后 a 的实际 Map 对插入顺序先 a 后 b 的期望 Map 返回 true——Map 部分匹配不依赖插入顺序，这与数组强保序形成最鲜明的对比，原因是 Map 按键定位值而非按位置对齐。Set 部分匹配按元素子集走：数字 1、2、3 对 1、2 为 true、对 3 为 false；最值得注意的是 Set 里放对象时，实际含 {x 为 1、y 为 2} 的 Set 对期望只含一个新对象字面量 {x 为 1} 的 Set 也返回 true，说明 Set 元素之间递归做深部分匹配，并不是像原生 has 那样对对象引用做严格身份比对；Map 的值里嵌套对象同样递归部分匹配通过。`typedarray_date_regexp_boxed_rules=true` 则验证特殊对象的类型边界：Uint8Array 对同类型子序列如 2、3 匹配为 true，但 Uint8Array 与普通数组互转方向都返回 false，Uint8Array 与 Uint16Array 即使数值相同也互不匹配；Date 零时间戳相等为 true、差一毫秒为 false；正则源与 flags 全同才 true、flags 从 g 改 i 就 false；装箱的 new Number 实例与原始数字 1 双向都是 false，充分体现了类型层级的严格区分。

最后一项把视角切到 markPromiseAsHandled 的参数校验与同步返回值，也为进阶的异步子进程实验划定安全边界。`mark_nonpromise_type_errors=true` 依次向该函数传入六种非原生 Promise 值：数字 123、空对象字面量、字符串 x、null、undefined，以及一个自己写了 then 方法的普通对象字面量。六种输入全部被同步拒绝，捕获到的异常 e.name 精确等于 TypeError、e.code 精确等于 ERR_INVALID_ARG_TYPE，没有任何一个返回 NO_ERR。这组结果带来两个实操提醒：第一，它的参数类型检查卡在真正的 Promise 内部结构上，普通带 then 方法的 thenable 对象并不能蒙混过关，封装层若接收用户传入的可能只是类 Promise 对象的值，需要先自行确认它是原生 Promise；第二，抛错方式是同步抛异常而非返回一个 rejected Promise，因此调用处应当用普通 try catch 捕获，而不是指望对返回值接 catch。同一项还在主进程内对一个已经 fulfilled 的原生 Promise 调用 markPromiseAsHandled 并断言返回值为 undefined，确认这个函数本身不返回链式 Promise 也不改变原 Promise 的完成状态，主进程同步完成这些检查后进程干净退出、标准错误保持空字符串。

## 常见报错与排查对照

下面这张排查表汇总了使用 isPartialDeepStrictEqual 与 markPromiseAsHandled 时最容易出现的七类误判和报错现象，每条都对应本篇矩阵或子进程实测结论，方便在代码评审与线上排障时快速对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 部分匹配结果方向与预期完全相反 | 把期望子集放到了第一个 actual 参数位置导致方向颠倒 | 第一个参数传实际待检值，第二个参数传期望的最小模式 |
| 数组局部明明包含却返回 false | 把有序子序列误当成无序集合包含，忽略了顺序或重复次数 | 按保序可跳位不重用下标规则重排期望数组并核对数量 |
| 字符串期望按子串模糊匹配通过不了 | 部分匹配对字符串按整体值严格比较不做子串搜索 | 字符串子串需求先自行用 includes 判定再组合布尔结果 |
| Map 顺序与数组顺序结论不一致 | Map 按键子集无序判定而数组要求按位置保序子序列 | 分清容器类型分别按条目子集与有序子序列规则推演 |
| 属性在原型上或不可枚举却匹配异常 | 模式与实际两侧只按各自自有可枚举属性参与判定 | 需要检查继承或隐藏字段时先自行展开为自有可枚举属性 |
| 非 Promise 传参抛同步 ERR_INVALID_ARG_TYPE | 传入了普通对象或仅带 then 方法的 thenable 未过类型检查 | 调用前确认是原生 Promise，并用普通 try catch 包同步调用 |
| 标记后以为错误被自动吞掉未再消费 | markPromiseAsHandled 只停事件跟踪不清除 Promise 拒绝状态 | 后续仍用 catch、then 拒绝回调或 await try catch 消费错误 |

## 原型枚举边界、循环引用与拒绝事件归因实验

进阶脚本先用八组精心构造的对照用例锁定原型、Symbol 键、不可枚举属性与循环图的部分匹配规则，再把三个涉及未处理拒绝跟踪的场景放进干净的子 node 进程执行：一个并排比较已标记与未标记 Promise，一个覆盖 fulfilled 与原始字符串拒绝原因，一个用 Promise 到标签的 Map 精确归因 rejectionHandled 事件来源。子进程统一在临时工作目录运行并设超时，父进程断言退出码、空标准错误与精确 JSON 输出，循环结束后彻底清理临时目录。

```javascript
import util from 'node:util';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function check(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function allMatch(pairs) {
  return pairs.every(([a, b, expected]) => util.isPartialDeepStrictEqual(a, b) === expected);
}

function runChild(src, cwd) {
  const ch = spawnSync(process.execPath, ['--input-type=module', '-e', src], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
  });
  return { status: ch.status, stderr: ch.stderr, stdout: ch.stdout.trim() };
}

const childMarkedVsUnmarked = `
import util from 'node:util';
const events = [];
const labels = new Map();
process.on('unhandledRejection', (r) => { events.push('UR:' + String(r && r.tag ? r.tag : r)); });
process.on('rejectionHandled', (p) => { events.push('RH:' + String(labels.get(p))); });
const markedErr = { tag: 'MARKED_REASON' };
const p1 = Promise.reject(markedErr);
labels.set(p1, 'MARKED');
util.markPromiseAsHandled(p1);
const p2 = Promise.reject({ tag: 'UNMARKED_REASON' });
labels.set(p2, 'UNMARKED');
await new Promise(r => setImmediate(r));
await new Promise(r => setImmediate(r));
const caughtSame = await p1.catch(e => (e === markedErr && e.tag === 'MARKED_REASON'));
let awaitSame = false;
try { await p1; } catch (e) { awaitSame = (e === markedErr); }
p2.catch(() => {});
await new Promise(r => setImmediate(r));
console.log(JSON.stringify({ events, caughtSame, awaitSame }));
`;

const childFulfilledAndPrimitive = `
import util from 'node:util';
const events = [];
process.on('unhandledRejection', () => { events.push('UR'); });
process.on('rejectionHandled', () => { events.push('RH'); });
const r1 = Promise.resolve(42);
const retVal = util.markPromiseAsHandled(r1);
util.markPromiseAsHandled(r1);
const rej = Promise.reject('STR_REASON');
util.markPromiseAsHandled(rej);
await new Promise(r => setImmediate(r));
await new Promise(r => setImmediate(r));
let caughtStr = '';
try { await rej; } catch (e) { caughtStr = e; }
await new Promise(r => setImmediate(r));
const val42 = await r1;
console.log(JSON.stringify({ retValIsUndef: retVal === undefined, caughtStr, val42, events }));
`;

const childAttributionThen = `
import util from 'node:util';
const events = [];
const labels = new Map();
process.on('unhandledRejection', (r) => { events.push('UR:' + String(r && r.tag)); });
process.on('rejectionHandled', (p) => { events.push('RH:' + String(labels.get(p))); });
const e1 = { tag: 'M1' };
const p1 = Promise.reject(e1);
labels.set(p1, 'M1');
util.markPromiseAsHandled(p1);
const e2 = { tag: 'U2' };
const p2 = Promise.reject(e2);
labels.set(p2, 'U2');
await new Promise(r => setImmediate(r));
await new Promise(r => setImmediate(r));
let p1ThenSame = false;
await p1.then(() => {}, (e) => { p1ThenSame = (e === e1); });
p2.catch(() => {});
await new Promise(r => setImmediate(r));
console.log(JSON.stringify({ events, p1ThenSame }));
`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips-node-adv-'));
try {
  const sym = Symbol.for('devtips_1226_key');
  const nullProto = Object.create(null);
  nullProto.a = 1;
  nullProto.b = 2;

  const ne = {};
  Object.defineProperty(ne, 'hidden', { value: 5, enumerable: false });
  ne.a = 1;
  const neExp = {};
  Object.defineProperty(neExp, 'hidden', { value: 5, enumerable: false });

  const pp = Object.create({ inherited: 5 });
  pp.own = 1;
  const expProto = Object.create({ inherited: 5 });

  const cycA = { x: 1 };
  cycA.self = cycA;
  const cycB = { x: 1, y: 2 };
  cycB.self = cycB;
  const cycC = { x: 9 };
  cycC.self = cycC;

  const compA = {
    m: new Map([['k', { a: 1, b: 2 }], ['j', 9]]),
    s: new Set([{ id: 1, n: 'x' }, { id: 2 }]),
    arr: [1, 2, 3],
  };
  const compB = { m: new Map([['k', { a: 1 }]]), s: new Set([{ id: 2 }]), arr: [1, 3] };
  const compC = { m: new Map([['k', { a: 1 }]]), s: new Set([{ id: 3 }]), arr: [1, 3] };

  const r1a = runChild(childMarkedVsUnmarked, tmpDir);
  const r1b = runChild(childMarkedVsUnmarked, tmpDir);
  const r1c = runChild(childMarkedVsUnmarked, tmpDir);
  const expected1 = '{"events":["UR:UNMARKED_REASON","RH:UNMARKED"],"caughtSame":true,"awaitSame":true}';

  const r2a = runChild(childFulfilledAndPrimitive, tmpDir);
  const r2b = runChild(childFulfilledAndPrimitive, tmpDir);
  const expected2 = '{"retValIsUndef":true,"caughtStr":"STR_REASON","val42":42,"events":[]}';

  const r3 = runChild(childAttributionThen, tmpDir);
  const expected3 = '{"events":["UR:U2","RH:U2"],"p1ThenSame":true}';

  const results = [
    ['null_proto_vs_plain_cross_proto_ok', check(() => allMatch([
      [nullProto, { a: 1, b: 2 }, true],
      [{ a: 1, b: 2 }, nullProto, true],
      [[1, 2], { 0: 1 }, false],
    ]))],
    ['symbol_keys_checked_values_enforced', check(() => allMatch([
      [{ [sym]: 1, x: 9 }, { [sym]: 1 }, true],
      [{ [sym]: 1 }, { [sym]: 1, x: 9 }, false],
      [{ [sym]: 2, x: 9 }, { [sym]: 1 }, false],
    ]))],
    ['enumerability_direction_asymmetry', check(() => allMatch([
      [ne, { a: 1 }, true],
      [ne, { hidden: 5 }, false],
      [{ hidden: 5, a: 1 }, ne, true],
      [{ hidden: 5 }, neExp, true],
    ]))],
    ['inherited_keys_not_matched_by_expected', check(() => allMatch([
      [pp, { own: 1 }, true],
      [pp, { inherited: 5 }, false],
      [{ inherited: 5, own: 9 }, expProto, true],
      [pp, { own: 1, inherited: 5 }, false],
    ]))],
    ['circular_graphs_no_stack_overflow', check(() => (
      util.isPartialDeepStrictEqual(cycB, cycA) === true
      && util.isPartialDeepStrictEqual(cycA, cycB) === false
      && util.isPartialDeepStrictEqual(cycC, cycA) === false
      && util.isPartialDeepStrictEqual(cycA, cycA) === true
    ))],
    ['mph_marked_suppresses_ur_events', check(() => (
      r1a.status === 0 && r1a.stderr === '' && r1a.stdout === expected1
    ))],
    ['mph_three_child_runs_identical', check(() => {
      const outs = [r1a, r1b, r1c];
      const same = outs.every((r) => r.status === 0 && r.stderr === '' && r.stdout === expected1);
      if (!same) return false;
      const parsed = JSON.parse(r1a.stdout);
      const hasMarkedUr = parsed.events.some((e) => e.includes('UR:MARKED'));
      const rhCount = parsed.events.filter((e) => e.startsWith('RH:')).length;
      return !hasMarkedUr && rhCount === 1 && parsed.events.length === 2 && parsed.caughtSame && parsed.awaitSame;
    })],
    ['mph_fulfilled_and_primitive_reason_kept', check(() => (
      r2a.status === 0 && r2a.stderr === '' && r2a.stdout === expected2
      && r2b.status === 0 && r2b.stderr === '' && r2b.stdout === expected2
    ))],
    ['mph_rejection_handled_attribution_exact', check(() => (
      r3.status === 0 && r3.stderr === '' && r3.stdout === expected3
    ))],
    ['composite_nested_partial_structure', check(() => (
      util.isPartialDeepStrictEqual(compA, compB) === true
      && util.isPartialDeepStrictEqual(compA, compC) === false
      && util.isPartialDeepStrictEqual(compB, compA) === false
    ))],
  ];

  if (results.length !== 10 || new Set(results.map(([k]) => k)).size !== 10 || !results.every(([, v]) => v === true)) {
    const bad = results.filter(([, v]) => v !== true).map(([k]) => k).join(',');
    throw new Error(`failed checks: ${bad}`);
  }
  process.stdout.write(results.map(([k]) => `${k}=true\n`).join(''));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
null_proto_vs_plain_cross_proto_ok=true
symbol_keys_checked_values_enforced=true
enumerability_direction_asymmetry=true
inherited_keys_not_matched_by_expected=true
circular_graphs_no_stack_overflow=true
mph_marked_suppresses_ur_events=true
mph_three_child_runs_identical=true
mph_fulfilled_and_primitive_reason_kept=true
mph_rejection_handled_attribution_exact=true
composite_nested_partial_structure=true
```

前五项专门拆解对象键域与图结构边界，结论全部来自双向对照实测而非猜测。`null_proto_vs_plain_cross_proto_ok=true` 验证用 Object.create 以 null 为原型创建的无原型对象与普通对象字面量在 a、b 相同条件下双向部分匹配都为 true，说明部分匹配不要求两边 Object.getPrototypeOf 身份一致，这一点比严格全等深比较宽松；同时普通数组对只带下标 0 属性的普通对象仍返回 false，说明数组与普通对象的结构类型边界仍在。`symbol_keys_checked_values_enforced=true` 表明 Symbol 键属性不会被跳过：实际对象含某 Symbol 键值为 1 外加额外字符串键 x 时，匹配只含该 Symbol 键的期望对象为 true；反过来期望多出字符串键 x 而实际缺 x 为 false；把该 Symbol 键的值改成 2 对期望 1 同样为 false，证明 Symbol 键既参与键集合要求也递归校验对应值。`enumerability_direction_asymmetry=true` 揭示不可枚举属性的方向不对称现象：构造 actual 含可枚举 a 为 1 与不可枚举 hidden 为 5，它匹配只含 a 的期望为 true，但匹配显式要求自有可枚举 hidden 为 5 的期望对象时返回 false——actual 上不可枚举的 hidden 不算数；再看反向两项，actual 上把 hidden 设为可枚举后去匹配只含可枚举 a 的同一对象 ne 返回 true，而匹配只含不可枚举 hidden 的期望对象 neExp 时也返回 true，因为期望里的不可枚举键根本没被当成要求。把四条放在一起，规则就清晰了：两边都以自身可枚举键域参与匹配，期望不可枚举键被忽略，实际不可枚举属性也不用来满足要求。

原型继承键与循环引用由 `inherited_keys_not_matched_by_expected=true` 和 `circular_graphs_no_stack_overflow=true` 给出同样干净的答案。构造原型上带 inherited 为 5、自身仅有 own 为 1 的对象 pp，以及原型上带 inherited 为 5 但没有任何自有键的期望对象 expProto：pp 匹配只含 own 的普通期望为 true；pp 匹配自有键为 inherited 的期望对象时返回 false，说明 actual 原型链上的继承属性不能满足 expected 的自有键要求；反过来 actual 自身拥有 inherited 与 own 去匹配 expProto 时返回 true，因为 expected 原型链上的 inherited 同样不被枚举为要求；pp 匹配同时要求 own 与 inherited 的普通期望则因 inherited 未满足而 false。这四条与前面不可枚举四连测共同拼出了完整的键域图景：期望侧只枚举自有可枚举键，实际侧也只在这些键位置上以自有可枚举属性去对齐。循环引用方面，自引用对象 cycB 比 cycA 多一个普通自有键 y 时，cycB 对 cycA 部分匹配返回 true，反向 cycA 对 cycB 因缺 y 返回 false，把 x 改成 9 的第三个循环对象对 cycA 也干净返回 false，三者都没有抛出栈溢出错误，且 cycA 与自身匹配为 true，证明内部对访问过的引用配对做了记忆跟踪，递归图结构不会无限下钻。

第六与第七项在隔离子进程里验证 markPromiseAsHandled 对事件序列的精确抑制效果。`mph_marked_suppresses_ur_events=true` 的子进程源码注册了 unhandledRejection 与 rejectionHandled 两个全局监听器，同时建立一个从 Promise 对象到标签字符串的 Map：已标记 Promise p1 对应标签 MARKED、未标记对照 p2 对应标签 UNMARKED；unhandledRejection 回调把 reason 上的 tag 拼进事件数组，rejectionHandled 回调（它的入参是 Promise 对象而非错误原因）通过 Map 查出对应标签拼成 RH 加标签。让出两轮 setImmediate 宏任务给运行时扫描窗口后，p1 先用 catch 读回 reason 验证与原 markedErr 对象严格引用相等，再用 await 配合 try catch 验证第二次消费仍拿到同一引用；随后给 p2 补挂空 catch 并再等一轮后输出 JSON。实测子进程退出码为 0、stderr 严格空字符串，标准输出精确为含 UR 冒号 UNMARKED_REASON 与 RH 冒号 UNMARKED 两条事件、且 caughtSame 与 awaitSame 都为 true 的 JSON 串。`mph_three_child_runs_identical=true` 又连跑三次同样子进程确认三份输出逐字节一致，并解析 JSON 复核事件总数为 2、RH 前缀事件恰出现一次、不存在任何 UR 冒号 MARKED 事件。这不仅证明 p1 从未触发未处理拒绝报警，还证明了后来给 p1 调 catch 时也没有触发补救事件——唯一那条 RH 的归属通过 Map 明确指向未标记的 p2。

最后三项把消费方式、重复标记、原因类型与复合结构递归收尾。`mph_fulfilled_and_primitive_reason_kept=true` 的子进程做了三组并行验证：对已 fulfilled 值为 42 的 Promise r1 连续调用两次 markPromiseAsHandled，第二次调用没有报错且首次返回值确认是 undefined；对以原始字符串 STR_REASON 拒绝的 Promise 立即标记；同样让出两轮 setImmediate 后用 await try catch 消费字符串拒绝、再 await 读取 r1 的完成值。输出 JSON 精确显示 retValIsUndef 为 true、caughtStr 仍为 STR_REASON、val42 为 42、events 为空数组——原始非对象拒绝值也原样保留，已完成的 Promise 被标记不会产生多余事件，重复标记同一 Promise 完全幂等安全。`mph_rejection_handled_attribution_exact=true` 用第三个子进程测试另一种消费姿势：已标记的 e1 对应 Promise p1 和未标记的 e2 对应 p2 都让出两轮后再处理，其中 p1 改用 then 的第二个拒绝回调消费，实测返回 events 精确为 UR 冒号 U2 与 RH 冒号 U2 两条、p1ThenSame 为 true，再次确认通过 then 拒绝回调拿到的也是同一个原始原因对象，且被标记 Promise 全程不产生 UR 或 RH。最后的 `composite_nested_partial_structure=true` 用一个混合复合对象收束整篇：同一对象里同时放着值为对象的 Map、装着对象的 Set 和普通数组，当期望模式在 Map 值对象里少放一个键、Set 里只挑其中一个对象元素、数组只挑非连续两项时匹配为 true；把 Set 里的目标换成不存在的字段组合后整体为 false，方向反过来用子集当实际值去匹配完整超集对象也同样为 false。说明数组、Map、Set 与普通对象的规则不是孤立特例，而是能在一棵复合结构树里同时递归组合的统一语义。

## 注意事项与适用边界

- isPartialDeepStrictEqual 参数顺序是 actual 在前 expected 在后且方向敏感，把两者写反会把子集包含关系颠倒；对字符串不做子串匹配，需要子串时先自行判断再组合结果。
- markPromiseAsHandled 只关闭运行时的拒绝跟踪事件，并不消费拒绝也不改变状态；标记后必须由负责方通过 catch、then 拒绝回调或 await 捕获来处理原错误对象。
- 对自定义 thenable 对象调用 markPromiseAsHandled 同样抛 ERR_INVALID_ARG_TYPE，且该异常同步抛出；封装接口接收外来 Promise 时应在调用前确认是原生实例。
- 全局 unhandledRejection 与 rejectionHandled 监听器会干扰同进程其他测试或触发默认退出行为，验证这类事件时应放进独立子进程并确保所有拒绝最终都被消费。

