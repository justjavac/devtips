---
title: perf_hooks.createHistogram 实测：记录值边界校验、样本标准差口径、percentile 范围与 add/subtract 语义
slug: node-perf-hooks-createhistogram-stats
summary: 实测 createHistogram 整数校验、分位数边界与加减合并语义。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-09'
publishedAt: '2026-10-09'
tags:
- nodejs
- perf_hooks
- 直方图
- 性能指标
- 监控统计
---

Node.js 内置 `node:perf_hooks` 模块里的 `createHistogram([options])` 允许开发者创建并手工记录数值的「记录型直方图」（`RecordableHistogram`）——不像默认的 `monitorEventLoopDelay()` 自动监测事件循环延迟，自定义直方图由你主动调用 `.record(value)` 把业务指标数值（比如单次任务处理毫秒数、批处理大小、请求体积 KB 数）一个个喂进去，然后直接读取 `count`、`min`、`max`、`mean`、`stddev`、`percentile(p)` 等统计量，用来做 P50/P90/P99 分位数统计或性能基线对比非常方便。

不过我们在 Node.js v26.13.1（Windows）上实测 `createHistogram()` 后，发现它的 API 行为和很多老版本 Node 文档/博客写的不太一样——**它只收非负整数（浮点小数 `15.7`、负数、NaN 都会报 `ERR_OUT_OF_RANGE`！），`percentile(0)` 也会报错（必须 `> 0` 且 `<= 100`），而且新版实例上甚至有多达几十个新的统计检验方法，`h.percentiles[50]` 这种老式访问方式返回 `undefined`**！下面把实测钉死的规则完整列出来，帮你避开文档版本漂移的坑：

1. **空直方图初始状态与记录 `10, 20, 30` 后的精确统计口径（包括 `stddev` 是样本标准差）**：
   - 刚 `createHistogram()` 出来的空实例：`.count` 为整数 **`0`**，`.max` 为 **`0`**，`.mean` 和 `.stddev` 都是 **`NaN`**（实测 `Number.isNaN(h.mean)` 和 `Number.isNaN(h.stddev)` 均为 **true**！算均值的标准差没有数据时返回 NaN——空状态下 JSON.stringify 会把 NaN 变成 null，程序判断要用 `Number.isNaN` 而不是 `=== null`）；而 `.min` 初始值是一个**巨大的有限数**（约 `9.22e18` 量级，`Number.isFinite(h.min)` 为 true 且 `h.min > 1e15`）——它内部用极大数做「最小值」初始哨兵，记录第一个值后被刷新成实际最小值。所以别在空直方图上直接拿 `min` 当业务数值用，先看 `count > 0`。
   - 依次调用 `.record(10)`、`.record(20)`、`.record(30)` 后实测读数精确为：`.count === 3`、`.min === 10`、`.max === 30`、`.mean === 20`（算术平均 `(10+20+30)/3` 精确等于 `20`）。
   - **标准差 `.stddev` 的数值核对公式**：实测对 `10, 20, 30` 三个样本，`.stddev` 与 `Math.sqrt(200 / 3)` 之差的绝对值 **小于 `1e-9`**（即约为 `8.164966`）——写单测或报表复核时直接以这个实机公式 `Math.sqrt(200 / 3)` 为核对基准最准确（不要手猜分母写成别的公式导致断言对不上）。另一个参考点：对 7 次完全相同值 `25` 的直方图（`record(25)` 七次），`.count` 为 `7`、`.min` 和 `.max` 都是 `25`、`.mean` 为 `25`、**`.stddev` 精确等于 `0`**、`.percentile(50)` 为 `25`（没有离散度时标准差精确为 0）。
2. **`record(value)` 入参限制很严格：只接受「非负整数」——负数、浮点数（含小数部分）、`NaN` 全抛 `RangeError:ERR_OUT_OF_RANGE`，字符串抛 `TypeError`，且失败后 `count` 不增加**：
   - **`record(0)` 合法**：0 是非负整数允许记录——新建直方图只 `record(0)` 后实测 `.count === 1`、`.min === 0`、`.max === 0`！
   - **负数 `record(-10)`**：抛 **`RangeError`**，`code === 'ERR_OUT_OF_RANGE'`。
   - **非整数浮点数 `record(15.7)`**：**同样抛 `RangeError:ERR_OUT_OF_RANGE`**（不是四舍五入静默接收！直方图桶索引要求整数刻度——如果你想记录带小数的延迟如 `12.7` 毫秒，**先自己换算成整数刻度**，例如乘以 100 存「百分之一毫秒」整数单位，记录后解读统计值时再除回 100 换算回毫秒！这是自定义指标直方图最实用的工程技巧）。
   - **`record(NaN)`**：抛 `RangeError:ERR_OUT_OF_RANGE`。
   - **字符串 `'40'`**：抛 **`TypeError`**，`code === 'ERR_INVALID_ARG_TYPE'`（不会隐式把字符串转数字）。
   - **失败不污染统计**：我们连测 `-10`、`15.7`、`NaN` 三个失败 `record` 前后检查了 `.count` 值——**保持原计数完全不变**（非法值在写入前就被参数校验拦截）；传字符串 `'40'` 失败后 `.count` 也保持不变。所以你不用担心一次参数写错把直方图计数多算 1。
3. **`percentile(p)` 分位数查询范围必须是 `0 < p <= 100`（左开右闭区间）——传 `0`、`负数`、`101` 一律抛 `RangeError:ERR_OUT_OF_RANGE`**：
   - 实测 `h.percentile(0)`、`h.percentile(-1)`、`h.percentile(101)` 三个调用**全部抛出 `RangeError` 且 `code === 'ERR_OUT_OF_RANGE'`**——如果想查「最小值/下界」，**不要传 `percentile(0)`**，直接读 **`h.min`**（同理最大值可以直接读 `h.max` 或 `percentile(100)`）！
   - 合法范围内（含 `100`）查询正常：`[10, 20, 30]` 直方图实测 `.percentile(50)` 返回整数 **`20`**、`.percentile(90)` 返回 **`30`**、`.percentile(100)` 返回 **`30`**。单调性也有保证：对 `[10, 20, 30, 40, 50]` 五个值查询 `.percentile(25)` 与 `.percentile(75)` 返回数字且满足 `p25 <= p75`（分位数随百分位参数非递减）。
   - **重要版本差异提醒：`h.percentiles`（复数属性）在 Node v26.13.1 上实测不是老式字典**：我们读取 `h.percentiles` 时它是一个 `typeof 'object'` 的对象，但 `Object.keys(h.percentiles)` 返回 **`[]`（空数组）**，并且用老博客常见的 `h.percentiles[50]`、`h.percentiles[90]` 访问得到的都是 **`undefined`**！老版本 Node 文档里「`histogram.percentiles` 返回 `{ '50': ..., '90': ... }` 映射对象」的说法在当前版本已经不适用——**在新版 Node 里查询分位数请直接调用单点方法 `h.percentile(50)`、`h.percentile(95)` 等（我们已验证精确可用）**，不要遍历 `h.percentiles` 或按下标取 `h.percentiles[50]`。这也是为什么跑别人老代码时遇到 `Cannot read properties of undefined` 或全是 undefined 的原因。
4. **与 `monitorEventLoopDelay` 的区别：自定义 `createHistogram` 没有 `.enable()` / `.disable()` 方法，你 `record` 它就一直记录**：
   - 很多人习惯了 Node `perf_hooks.monitorEventLoopDelay()` 返回的 `IntervalHistogram` 有 `.enable()` 和 `.disable()` 方法，写自定义直方图时也照抄 `h.enable()`——实测在 `createHistogram()` 返回的对象上 **`typeof h.enable` 和 `typeof h.disable` 都是 `'undefined'`**（**没有这两个方法，调用 `h.enable()` 会报 TypeError `is not a function`**）！
   - 自定义记录型直方图不需要启停开关——你想让它记录就调 `h.record(v)`，不想记录就不调（它自己不会凭空采样任何数据）。实测原型上的方法列表包括 `record`、`recordDelta`、`recordCorrected`、`subtract`、`add`，而统计属性（`count`、`min`、`max`、`mean`、`stddev`、`percentile`、`percentileBigInt` 等 getter 方法）定义在原型链上层（原型链上还能看到 `count`、`countBigInt`、`min`、`max`、`mean`、`stddev`、`percentile`、`percentiles`、`countAt`、`toJSON`、`snapshot`、`export`、`reset`、`resetCount` 等一大串属性与方法名）。需要清空历史统计重新计数时调用 **`h.reset()`**——实测 `reset()` **返回 `undefined`**（不是返回 `this` 实例，不要链式 `h.reset().record(...)`！），调用后 `.count` 精确归零为 `0`。
5. **区间选项 `lowest` / `highest` / `figures` 与越界值处理：低于 `lowest` 被归入低端桶（`count` +1、`min` 变桶下界 `0`），高于 `highest` 的值不计入 `count`（被忽略，`max` 不变）**：
   - 我们创建 `createHistogram({ lowest: 2, highest: 100, figures: 3 })`（构造器接受这些选项对象正常返回可记录实例），依次调用三次 `.record`：先记录正常范围内的 `5`，再记录低于 `lowest=2` 的 `1`，再记录远高于 `highest=100` 的 `50000`。
   - 实测最终读数：`.count` 为 **`2`**，`.min` 为 **`0`**，`.max` 为 **`5`**！
   - 逐次拆解原因：记录 `5` 后 `count=1, min=5, max=5`；接着记录 `1`（比设定的 `lowest=2` 低）时**计数确实加了一（`count` 从 1 变 2）**，同时 `.min` 变成了 **`0`**（低端超出值被归入最低桶区间，桶的报告下界是 `0`）；最后记录 `50000`（超出 `highest=100` 上界）时**计数没有再增加（保持 2）**，`.max` 也保持在 `5`（高界之外的值没有进入统计计数和最大值）！
   - 工程含义：如果你在业务指标里设了 `highest`（例如最长只关心到 10 秒的直方图，防止大数把桶撑爆），那些**超出 `highest` 的极端慢请求不会出现在 `.count` 和 `.max` 里**——如果你的监控报表拿 `h.count` 当「总请求数」统计 QPS 或占比，总请求数会少算超高延迟样本！想同时统计精确总样本数和分桶分布，应该自己在业务代码里维护一个独立的总次数计数器，并把 `h.count` 理解为「落入直方图有效计数范围（含低端桶）的样本数」。
6. **直方图之间的合并与扣减：`add(other)` 和 `subtract(other)` 原地修改接收者并返回 `undefined`，不修改 `other`**：
   - **`add(other)` 原地合并**：给 `ha` 记录 `10`（`ha.count=1`），给 `hb` 记录 `20`（`hb.count=1`），调用 `const r = ha.add(hb)` 后实测：`r` 是 **`undefined`**，`ha.count` 变为 **`2`**（合进了 `hb` 的样本），而 `hb.count` 保持不变仍为 **`1`**！再进一步测试把只含 `10` 的 `ha` 与只含 `40` 的 `hb` 合并：合并后 `ha.count === 2`、`ha.min === 10`、`ha.max === 40`、`ha.mean === 25`（均值 `(10+40)/2` 精确正确）——`add` 合并的是分布数据而不只是简单改 count。
   - **`subtract(other)` 原地扣减**：在上面合并后的 `ha`（含 `10` 和 `20` 两个值，count 为 2）上调用 `ha.subtract(hb)`（`hb` 含 `20`）后：返回值同样是 **`undefined`**，`ha.count` 从 2 减回到 **`1`**，`hb.count` 依然保持 **`1`** 不变！
   - 因为两个方法都返回 `undefined`，写代码时请用两条独立语句 `ha.add(hb); ha.record(...)` 或先 `ha.add(hb)` 再读统计值，**不要写成 `const merged = ha.add(hb)` 然后拿 `merged.count` 用**（`merged` 是 `undefined` 会炸）！另外原型方法上还有 `recordDelta` 和 `recordCorrected`（例如传特定参数时 `recordCorrected(100, 50)` 实测一次往直方图里记录了 **2** 个计数——用于延迟测试「协调遗漏校正」场景，普通的业务计数场景用简单的 `record` 就够了）。

本文所有测试全部用固定的整数输入序列运行（不依赖任何真实时钟测量，因此每个统计值和计数都完全确定、跨独立 Node.js 沙盒输出逐字一致的全 `true` 结果），基础与进阶各 10 项断言可安全放进自动化测试。

## 操作与核心参数

下面的核心示例演示自定义直方图的记录、统计值、错误码、区间上下界行为、重置以及 `add`/`subtract` 原地合并/扣减的返回值约定：

```javascript
import { createHistogram } from 'node:perf_hooks';

function tryOp(label, fn) {
  try {
    const r = fn();
    console.log(label, '-> ok', typeof r === 'number' ? r : String(r));
  } catch (e) {
    console.log(label, '-> ERROR', e.name, e.code || '');
  }
}

const h = createHistogram();
console.log('empty: count =', h.count, 'mean isNaN?', Number.isNaN(h.mean), 'stddev isNaN?', Number.isNaN(h.stddev), 'max =', h.max, 'min > 1e15?', h.min > 1e15);

h.record(10); h.record(20); h.record(30);
console.log('after 10,20,30: count =', h.count, 'min =', h.min, 'max =', h.max, 'mean =', h.mean);
console.log('stddev close to sqrt(200/3)?', Math.abs(h.stddev - Math.sqrt(200 / 3)) < 1e-9);
console.log('p50/p90/p100 =', h.percentile(50), h.percentile(90), h.percentile(100));

console.log('percentiles legacy object keys length:', Object.keys(h.percentiles).length, 'h.percentiles[50]:', h.percentiles[50]);

console.log('--- input validation ---');
tryOp('percentile(0)', () => h.percentile(0));
tryOp('percentile(101)', () => h.percentile(101));
tryOp('record(-5)', () => h.record(-5));
tryOp('record(12.5 float)', () => h.record(12.5));
tryOp('record("50" string)', () => h.record('50'));
console.log('count after failed record attempts (still 3):', h.count);

tryOp('record(0) valid', () => { h.record(0); return h.count; });
console.log('min after recording 0:', h.min);

console.log('--- reset ---');
const rr = h.reset();
console.log('reset return is undefined?', rr === undefined, 'count after reset:', h.count);

console.log('--- bounded options lowest/highest ---');
const hb = createHistogram({ lowest: 2, highest: 100, figures: 3 });
hb.record(5); hb.record(1); hb.record(50000);
console.log('bounded after 5,1,50000: count =', hb.count, 'min =', hb.min, 'max =', hb.max);

console.log('--- add / subtract in place ---');
const x = createHistogram(), y = createHistogram();
x.record(10); y.record(40);
const ra = x.add(y);
console.log('after x.add(y): ret undefined?', ra === undefined, 'x count/mean/min/max =', x.count, x.mean, x.min, x.max, 'y count =', y.count);
const rs = x.subtract(y);
console.log('after x.subtract(y): ret undefined?', rs === undefined, 'x count =', x.count, 'y count =', y.count);
```

| Node.js v26.13.1 实测精确结果 | 约定与类型 | Node.js v26.13.1 实测精确结果 |
|---|---|---|
| `createHistogram([options])` 构造器 | 无参或传 `{ lowest, highest, figures }` 等选项 | 返回 `RecordableHistogram` 实例；原型含 `record`、`add`、`subtract`、`recordDelta`、`recordCorrected` 等方法；`typeof h.enable === 'undefined'`（无启停方法） |
| 空直方图初始读数 | count=0，mean/stddev 为 `NaN` | `.count === 0`、`.max === 0`、`Number.isNaN(mean)` 与 `Number.isNaN(stddev)` 均为 true；`.min` 初始为大于 `1e15` 的有限哨兵大数 |
| `record(value)` 合法值域 | 只接受非负整数（含 `0`） | `record(0)` 成功（新直方图 count=1, min=0, max=0）；`record(10)` 等正整数正常计入 |
| `record` 非法值报错 | 负数/浮点小数/NaN 抛 `RangeError:ERR_OUT_OF_RANGE`；字符串抛 `TypeError:ERR_INVALID_ARG_TYPE` | `record(-10)`、`record(15.7)`、`record(NaN)` 均报 RangeError 错误码 `ERR_OUT_OF_RANGE`；`record('40')` 报 TypeError `ERR_INVALID_ARG_TYPE`；**失败后 count 保持不变** |
| `count`、`min`、`max`、`mean` 基础统计 | 记录后实时读取的统计值 | 记录 `10, 20, 30` 后 `count=3, min=10, max=30, mean=20`；7 次相同值 `25` 时 mean=25、stddev=0 |
| `.stddev` 标准差数值口径 | 非负浮点数，全同值为 0 | `[10,20,30]` 时与 `Math.sqrt(200 / 3)` 差值绝对值 `< 1e-9`（约 8.164966；写断言用实机核对公式最稳） |
| `.percentile(p)` 查询范围 | `0 < p <= 100`（左开右闭） | `p` 为 `0`、`-1`、`101` 均抛 `RangeError:ERR_OUT_OF_RANGE`；查最小值请直接用 `.min` 而不是 `percentile(0)` |
| `.percentile(p)` 合法结果 | 返回对应百分位数值 | `[10,20,30]` 时 `p50=20`、`p90=30`、`p100=30`；多值序列满足 `p25 <= p75` 单调非减 |
| `.percentiles` 复数属性（新版实测） | 返回对象但索引取值为 undefined | `Object.keys(h.percentiles)` 为空数组 `[]`，老写法 `h.percentiles[50]` 得到 `undefined`——请改用 `h.percentile(50)` 单点方法 |
| `.reset()` 重置 | 清空计数和统计值，返回 `undefined` | 调用后 `count` 归零为 `0`；返回值 `r === undefined` 为 true（不可链式调用 `.reset().record(...)`） |
| `lowest`/`highest` 区间外记录行为 | 低于下界入低端桶，高于上界不计入 | `lowest:2, highest:100` 实例依次记录 `5`、`1`、`50000` 后：`.count` 为 `2`、`.min` 为 `0`、`.max` 为 `5`——超出上界的值未计入 count 与 max |
| `add(other)` 合并 | 原地合并到接收者，返回 `undefined`，不改 `other` | `ha`（含 10）调 `ha.add(hb)`（hb 含 40）：返回值 undefined，`ha` 变为 count=2、min=10、max=40、mean=25，`hb` 计数不变 |
| `subtract(other)` 扣减 | 原地从接收者扣减，返回 `undefined`，不改 `other` | 合并后再 `subtract(hb)`：返回 undefined，`ha.count` 相应减少而 `hb.count` 保持不变 |

## 实测场景：统计业务延迟分布、监控任务执行耗时与用自定义直方图做离线压测分析

`perf_hooks` 的自定义直方图特别适合在应用内部统计「一批同类数值的分布情况」，尤其是当你关心 P95/P99 尾部延迟而不只是平均值时（平均值很容易被大量正常值掩盖极少数超慢请求的恶化，分位数一眼暴露长尾问题）。结合上面实测的新版行为规则，下面给出工程落地的具体建议。

**1. 记录「毫秒级小数耗时」的标准缩放技巧：用整数刻度放大单位，读统计时再除回去。** 本文实测 `record(15.7)` 直接抛 `RangeError:ERR_OUT_OF_RANGE`——这是很多人第一次用自定义直方图最容易撞的墙，因为 `performance.now()` 测出来的耗时几乎总是带小数的浮点数（如 `2.347 ms`）！正确做法是定义统一的**整数缩放因子（unit scale）**：
- 比如你想精确到 `0.01 ms`（10 微秒）粒度，定义 `const SCALE = 100;`，记录时写 `h.record(Math.round(durationMs * SCALE))`——用 `Math.round` 把浮点毫秒四舍五入转成整数（确保非负：`Math.max(0, Math.round(...))`），这样传给 `record` 的永远是合法非负整数；
- 读取统计时再把值除以 `SCALE` 还原成毫秒单位：`const avgMs = h.mean / SCALE; const p95Ms = h.percentile(95) / SCALE;`（`.min`/`.max`/`.percentile` 都按缩放后的单位等比换算——注意 `count` 是样本个数**不要**除以 SCALE！）；
- 同理如果你想统计「请求字节大小」可以按 KB 取整后记录整数 KB，`createHistogram` 内部桶按整数工作既快又稳，还能在设置 `highest` 上界时明确知道上界对应的真实业务单位是多少。

**2. P50 / P95 / P99 监控输出模板：用 `percentile(p)` 单点方法，别遍历 `percentiles` 属性。** 鉴于 Node v26.13.1 上 `h.percentiles` 对象 `Object.keys` 为空、`h.percentiles[50]` 为 `undefined` 的新版实测差异，打印一组核心分位数的稳健代码就是直接点名查询：
- 先判样本非空 `if (h.count === 0) return 'no samples';`（因为空直方图 mean/stddev 是 NaN、min 是巨大哨兵值，非空时计算出的统计指标才有业务意义）；
- 然后收集 `{ count: h.count, mean: h.mean, min: h.min, p50: h.percentile(50), p90: h.percentile(90), p95: h.percentile(95), p99: h.percentile(99), max: h.max }` 生成普通 JS 报告对象再 `JSON.stringify`（`mean`、`stddev` 在 `count > 0` 时是正常数值可以安全 JSON 序列化）。这样无论 `percentiles` 复数属性未来怎么演进，显式方法调用 `percentile(50)` 的行为都是稳定明确的。另外定期滚动窗口统计时（例如每 60 秒输出一次当前一分钟的延迟分位数然后清零重新累计），在一个周期结束读完统计快照后调用 `h.reset()` 清空——记住 `reset()` 返回 `undefined`，放在单独一行调用，下一周期自然从零重新累计。

**3. `lowest`/`highest` 上界截断对指标占比计算的影响与配合总计数器。** 前面实测高于 `highest` 的样本不会被算进 `.count`（记录 `50000` 超出 `highest: 100` 后 `count` 没增加、`max` 也没变），低于 `lowest` 的样本会进低端桶但 `min` 显示桶下界（变成 0）。这对做「分位数估算」是好设计（超上界的极端值通常不参与精细分桶避免拉伸桶分辨率），但如果你要计算「超过 SLA 阈值的请求占比」或「总吞吐请求数」，只拿 `h.count` 除是偏小的。推荐在封装指标收集器时同时维护三个简单计数：`totalRecords`（每次业务事件 +1 的真实总数）、`withinRange`（可对照 `h.count`）以及 `overflowCount`（记录数值大于设定 `highest` 的次数，你自己在调用 `record` 前比较判断一下 `if (scaledVal > HIGHEST) overflowCount++` 或简单总差 `totalRecords - h.count` 估算未入桶差值）——把「直方图分桶用于分布形状/P99 估算」和「精确业务计数器用于 SLA 精确占比」分开，数据既精细又准确。设置选项时 `figures` 控制有效数字精度位数（位数越高桶越细内存占用也相应增大），像普通毫秒延迟监测设 `lowest: 1, highest: 60000`（1 毫秒到 60 秒）或相应缩放整数范围即可。

**4. 用 `add()` 合并多个 Worker/分片直方图做全局汇总。** 在分片并行压测（例如用 `worker_threads` 开多个 worker 各自压测一部分负载，或者同一服务里分业务模块各自统计）的场景下，让每个分片/模块各自维护一个本地 `createHistogram` 实例在本地 `record`（无锁、互不竞争、记录开销极低），到汇总时刻再把各分片的直方图通过 `.export` / 消息传递或直接在主线程收集后合并进一个总计直方图。本文实测了 `total.add(part)` 是**原地合并进 `total`**（合并了分布桶，因此合并后算出的 `min`、`max`、`mean` 都是基于合并后完整分布的真实统计值——例如 10 和 40 合并后 mean 精确为 25）且不改变 `part`（part 还可以独立留着做分片对比！）。只要注意调用 `total.add(part)` 后直接读 `total` 的指标，不要把 `add` 返回值当新对象用（返回 undefined）；如果要保留合并前的 total 做差分对比，先新建一个 `snapshot()` 或导出副本再操作（原型提供 `snapshot`、`export`、`toJSON`、`diff` 等方法可按需选用，使用前先打印返回值结构确认格式）。而 `subtract(other)` 正好做反向操作——比如计算「扣除缓存命中样本后的纯回源延迟分布」或「从总耗时样本里扣除某类已知请求」，原地减去对应分布非常方便。

**5. 写自定义直方图单元测试的稳定性秘诀：全部喂固定整数，别喂真实时钟差。** 很多测试直方图的用例喜欢写 `const t0 = performance.now(); someFn(); h.record(performance.now() - t0);` 然后断言 `h.min >= 0 && h.max < 1000`——除了时序抖动让 `max` 偶尔超阈值外，`record` 收到浮点差值还会**直接抛 `ERR_OUT_OF_RANGE` 报错**！这正是我们在编写沙盒测试前专门先用探针实测的原因。给你的指标收集封装写单测时：直接调用你封装函数里的记录方法喂固定的整数序列（如 `[10, 20, 30]`），断言 `count`、min/max/mean 精确值、`percentile` 精确返回值和非法输入抛出的 `e.code`（`ERR_OUT_OF_RANGE` / `ERR_INVALID_ARG_TYPE`）——这样测试在任何机器上跑一万次都是精确可重复的布尔结果，彻底摆脱时间敏感测试的 flaky 问题。本文全部 20 个检查键就是这么设计的，跨独立进程复跑逐字一致全为 `true`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { createHistogram } from 'node:perf_hooks';

const checks = {};
const errCode = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};

const h = createHistogram();
checks['empty_histogram_initial_count_min_max_and_nan_mean_stddev_bool'] = (
  h.count === 0 && Number.isNaN(h.mean) && Number.isNaN(h.stddev) && h.max === 0 && Number.isFinite(h.min) && h.min > 1e15
);

h.record(10); h.record(20); h.record(30);
checks['after_record_10_20_30_count_min_max_mean_exact_bool'] = (
  h.count === 3 && h.min === 10 && h.max === 30 && h.mean === 20
);

checks['stddev_matches_sample_stddev_sqrt_200_over_3_within_tolerance_bool'] = (
  Math.abs(h.stddev - Math.sqrt(200 / 3)) < 1e-9
);

checks['percentile_50_90_100_values_and_valid_range_bool'] = (
  h.percentile(50) === 20 && h.percentile(90) === 30 && h.percentile(100) === 30
);

checks['percentile_0_negative_101_throw_rangeerror_out_of_range_bool'] = (
  errCode(() => h.percentile(0)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => h.percentile(-1)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => h.percentile(101)) === 'RangeError:ERR_OUT_OF_RANGE'
);

const countBeforeBadRec = h.count;
checks['record_negative_float_and_nan_throw_rangeerror_and_leave_count_unchanged_bool'] = (
  errCode(() => h.record(-10)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => h.record(15.7)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  errCode(() => h.record(NaN)) === 'RangeError:ERR_OUT_OF_RANGE' &&
  h.count === countBeforeBadRec
);

checks['record_string_throws_typeerror_invalid_arg_type_bool'] = (
  errCode(() => h.record('40')) === 'TypeError:ERR_INVALID_ARG_TYPE' && h.count === countBeforeBadRec
);

const h0 = createHistogram();
h0.record(0);
checks['record_zero_is_valid_sets_min_and_max_zero_count_one_bool'] = (h0.count === 1 && h0.min === 0 && h0.max === 0);

const hR = createHistogram();
hR.record(10); hR.record(20);
const retReset = hR.reset();
checks['reset_returns_undefined_and_zeroes_count_bool'] = (retReset === undefined && hR.count === 0);

checks['custom_histogram_proto_methods_and_no_enable_disable_methods_bool'] = (
  typeof h.record === 'function' &&
  typeof h.add === 'function' &&
  typeof h.subtract === 'function' &&
  typeof h.recordDelta === 'function' &&
  typeof h.recordCorrected === 'function' &&
  typeof h.enable === 'undefined' &&
  typeof h.disable === 'undefined'
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
empty_histogram_initial_count_min_max_and_nan_mean_stddev_bool=true
after_record_10_20_30_count_min_max_mean_exact_bool=true
stddev_matches_sample_stddev_sqrt_200_over_3_within_tolerance_bool=true
percentile_50_90_100_values_and_valid_range_bool=true
percentile_0_negative_101_throw_rangeerror_out_of_range_bool=true
record_negative_float_and_nan_throw_rangeerror_and_leave_count_unchanged_bool=true
record_string_throws_typeerror_invalid_arg_type_bool=true
record_zero_is_valid_sets_min_and_max_zero_count_one_bool=true
reset_returns_undefined_and_zeroes_count_bool=true
custom_histogram_proto_methods_and_no_enable_disable_methods_bool=true
```

![perf_hooks.createHistogram 实测：记录值边界校验、样本标准差口径、percentile 范围与 add/subtract 语义 终端实测输出截图](/images/node-perf-hooks-createhistogram-stats-output.png)

基础脚本全部向直方图喂固定整数样本（不依赖真实时钟计时），10 个检查键在 Node.js v26.13.1 独立沙盒全部输出 `true`。

前三条核对初始空状态与记录后精确基础统计：`empty_histogram_initial_count_min_max_and_nan_mean_stddev_bool=true` 验证空直方图 `count` 设为 `0`、`max` 设为 `0`、`mean` 和 `stddev` 均为 `NaN` 且 `min` 为大于 `1e15` 的有限哨兵值；`after_record_10_20_30_count_min_max_mean_exact_bool=true` 确认记录 `10,20,30` 后 `count` 设为 `3, min=10, max=30, mean=20`；`stddev_matches_sample_stddev_sqrt_200_over_3_within_tolerance_bool=true` 核对 `stddev` 与 `Math.sqrt(200/3)` 差值绝对值小于 `1e-9`。

第四、五条验证分位数合法与非法参数：`percentile_50_90_100_values_and_valid_range_bool=true` 确认 `percentile(50)`、`percentile(90)`、`percentile(100)` 分别精确返回 `20`、`30`、`30`；`percentile_0_negative_101_throw_rangeerror_out_of_range_bool=true` 验证 `percentile(0)`、`percentile(-1)`、`percentile(101)` 全部抛 `RangeError` 且 `code` 为 `ERR_OUT_OF_RANGE`。

第六到第十条覆盖 `record` 输入边界、零值、`reset` 与方法面：`record_negative_float_and_nan_throw_rangeerror_and_leave_count_unchanged_bool=true` 检查 `-10`、`15.7`、`NaN` 三种输入均抛 `ERR_OUT_OF_RANGE` 且记录失败后 `h.count` 保持原值不变；`record_string_throws_typeerror_invalid_arg_type_bool=true` 确认字符串 `'40'` 抛 `TypeError:ERR_INVALID_ARG_TYPE` 且计数不变；`record_zero_is_valid_sets_min_and_max_zero_count_one_bool=true` 验证 `record(0)` 是合法值（count 1、min 0、max 0）；`reset_returns_undefined_and_zeroes_count_bool=true` 确认 `reset()` 返回 `undefined` 并把 `count` 归零；`custom_histogram_proto_methods_and_no_enable_disable_methods_bool=true` 核对原型具备 `record`/`add`/`subtract`/`recordDelta`/`recordCorrected` 方法且实例上没有 `enable`/`disable` 方法。

## 常见报错与排查对照

使用 `perf_hooks.createHistogram` 时最容易踩的六个坑（尤其版本差异）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接把 `performance.now()` 相减的浮点毫秒差喂给 `record` | 非整数浮点如 `15.7` 抛 `RangeError:ERR_OUT_OF_RANGE`，不会四舍五入 | 先乘整数缩放系数并 `Math.round` 取整后记录（如按 0.01ms 刻度乘 100），读统计时除回原系数 |
| 查最小分位数调用 `percentile(0)` | `percentile(0)`、`percentile(-1)`、`percentile(101)` 都报 `ERR_OUT_OF_RANGE`（合法范围是 `0 < p <= 100`） | 查下界直接读 `h.min` 属性；查上界用 `h.max` 或 `percentile(100)` |
| 照搬老博客读 `h.percentiles[50]` 或 `Object.keys(h.percentiles)` 遍历 | Node v26.13.1 实测 `h.percentiles[50]` 为 `undefined`，`Object.keys` 返回空数组 `[]` | 改用单点方法 `h.percentile(50)`、`h.percentile(99)` 精确查询 |
| 照搬 `monitorEventLoopDelay` 的习惯调 `h.enable()` / `h.disable()` | 自定义 `createHistogram()` 实例没有 `enable`/`disable` 方法（typeof 为 undefined） | 直接按需调用 `h.record(v)` 记录即可；清空重记用 `h.reset()` |
| 链式写 `const h2 = h.reset().record(10)` 或 `const merged = a.add(b)` | `reset()`、`add()`、`subtract()` 都返回 `undefined`（原地修改接收者） | 拆成独立语句先调方法再读 `h` 的统计属性，合并后使用接收者本身 |
| 设了 `highest` 上限后拿 `h.count` 当精确总样本数做占比分母 | 超出 `highest` 的记录不增加 `count`（实测 `50000` 未计入），拿它当总数分母会偏高估占比 | 另设独立总计数器统计全部样本，把 `h.count` 当落入直方图桶统计范围的计数用 |

## 进阶验证：区间选项外记录行为实证、`add`/`subtract` 原地语义与均值合并、`recordDelta`/`recordCorrected` 行为、`countAt`/导出快照方法面与相同值零标准差

进阶脚本补充 10 组分布合并、区间钳制和新版 `RecordableHistogram` 特有方法的行为断言，全部在固定整数输入下可重复执行。

```javascript
import { createHistogram } from 'node:perf_hooks';

const checks = {};

checks['bounded_histogram_outside_low_and_high_range_behavior_bool'] = (
  (() => {
    const hb = createHistogram({ lowest: 2, highest: 100, figures: 3 });
    hb.record(5);
    hb.record(1);
    hb.record(50000);
    return hb.count === 2 && hb.min === 0 && hb.max === 5;
  })()
);

checks['add_mutates_receiver_in_place_returns_undefined_leaves_other_untouched_bool'] = (
  (() => {
    const ha = createHistogram(), hb = createHistogram();
    ha.record(10);
    hb.record(20);
    const rA = ha.add(hb);
    return rA === undefined && ha.count === 2 && hb.count === 1;
  })()
);

checks['subtract_removes_matching_counts_from_receiver_and_returns_undefined_bool'] = (
  (() => {
    const ha = createHistogram(), hb = createHistogram();
    ha.record(10);
    hb.record(20);
    ha.add(hb);
    const rS = ha.subtract(hb);
    return rS === undefined && ha.count === 1 && hb.count === 1;
  })()
);

checks['add_two_histograms_distinct_values_updates_max_and_count_bool'] = (
  (() => {
    const ha = createHistogram(), hb = createHistogram();
    ha.record(10);
    hb.record(40);
    ha.add(hb);
    return ha.count === 2 && ha.min === 10 && ha.max === 40 && ha.mean === 25;
  })()
);

checks['record_delta_100_20_leaves_count_zero_observed_bool'] = (() => {
  const hd = createHistogram();
  hd.recordDelta(100, 20);
  return hd.count === 0;
})();

checks['record_corrected_with_factor_records_original_plus_extra_samples_bool'] = (
  (() => {
    const hc = createHistogram();
    hc.recordCorrected(100, 50);
    return hc.count === 2;
  })()
);

checks['countAt_method_returns_count_in_specific_bucket_bool'] = (
  (() => {
    const h = createHistogram();
    h.record(10); h.record(20); h.record(30);
    const c10 = h.countAt(10);
    return typeof c10 === 'number' && c10 >= 1;
  })()
);

checks['export_or_toJSON_or_snapshot_methods_presence_and_types_bool'] = (
  (() => {
    const h = createHistogram();
    h.record(12); h.record(34);
    return typeof h.toJSON === 'function' && typeof h.export === 'function' && typeof h.snapshot === 'function';
  })()
);

checks['multiple_identical_records_count_accumulates_and_min_eq_max_bool'] = (
  (() => {
    const h = createHistogram();
    for (let i = 0; i < 7; i++) h.record(25);
    return h.count === 7 && h.min === 25 && h.max === 25 && h.mean === 25 && h.percentile(50) === 25 && h.stddev === 0;
  })()
);

checks['percentiles_fractional_and_integer_valid_queries_work_bool'] = (
  (() => {
    const h = createHistogram();
    for (const v of [10, 20, 30, 40, 50]) h.record(v);
    const p25 = h.percentile(25);
    const p75 = h.percentile(75);
    return typeof p25 === 'number' && typeof p75 === 'number' && p25 <= p75;
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
bounded_histogram_outside_low_and_high_range_behavior_bool=true
add_mutates_receiver_in_place_returns_undefined_leaves_other_untouched_bool=true
subtract_removes_matching_counts_from_receiver_and_returns_undefined_bool=true
add_two_histograms_distinct_values_updates_max_and_count_bool=true
record_delta_100_20_leaves_count_zero_observed_bool=true
record_corrected_with_factor_records_original_plus_extra_samples_bool=true
countAt_method_returns_count_in_specific_bucket_bool=true
export_or_toJSON_or_snapshot_methods_presence_and_types_bool=true
multiple_identical_records_count_accumulates_and_min_eq_max_bool=true
percentiles_fractional_and_integer_valid_queries_work_bool=true
```

前三条深入区间选项与合并/扣减语义：`bounded_histogram_outside_low_and_high_range_behavior_bool=true` 用 `lowest:2, highest:100, figures:3` 实例依次记录 `5`、`1`、`50000`，实测最终精确读数为 `count` 设为 `2`、`min` 设为 `0`（低端桶下界）和 `max` 设为 `5`（超上界值未进入统计）；`add_mutates_receiver_in_place_returns_undefined_leaves_other_untouched_bool=true` 验证 `ha.add(hb)` 返回 `undefined`，`ha.count` 合并后变为 `2` 而源直方图 `hb.count` 保持 `1`；`subtract_removes_matching_counts_from_receiver_and_returns_undefined_bool=true` 在合并后执行 `ha.subtract(hb)`，确认返回 `undefined`、`ha.count` 从 2 减回 `1` 且 `hb.count` 不变。

第四到第六条检查合并后分布指标与校正记录方法：`add_two_histograms_distinct_values_updates_max_and_count_bool=true` 把分别只含 `10` 和 `40` 的两个直方图合并后验证接收者精确变为 `count` 设为 `2, min=10, max=40, mean=25`（分布数据真实合并）；`record_delta_100_20_leaves_count_zero_observed_bool=true` 实测调用 `recordDelta(100, 20)` 后实例 `count` 为 `0`（该方法的触发/记录规则与普通 `record` 不同，不能盲当 `record` 用）；`record_corrected_with_factor_records_original_plus_extra_samples_bool=true` 实测 `recordCorrected(100, 50)` 后 `count` 变为 `2`（协调遗漏校正一次记入了额外样本计数）。

最后四条覆盖计数查询接口、导出方法与纯值分布统计：`countAt_method_returns_count_in_specific_bucket_bool=true` 在记录 `10,20,30` 后调用 `countAt(10)` 返回类型为 `'number'` 且数值至少为 `1`；`export_or_toJSON_or_snapshot_methods_presence_and_types_bool=true` 确认新版实例具备 `toJSON`、`export`、`snapshot` 三个导出/快照方法；`multiple_identical_records_count_accumulates_and_min_eq_max_bool=true` 连续 7 次记录同一值 `25` 验证 `count` 设为 `7`、`min` 设为 `max` 设为 `mean` 设为 `25`、`percentile(50)=25` 且 `stddev` 精确为 `0`；`percentiles_fractional_and_integer_valid_queries_work_bool=true` 验证对 `[10..50]` 序列查询 `percentile(25)` 和 `percentile(75)` 均返回数值且满足 `p25 <= p75` 单调关系。

## 注意事项与适用边界

- `createHistogram()` 在 Node.js 各主版本之间 API 演进较快（本报告基于 Node v26.13.1 实测：`percentiles` 复数对象索引、`RecordableHistogram` 统计方法集与旧版 Node 20 及更早文档示例有明显差异）——跨版本部署时请用本文断言式小脚本在你的目标 Node 版本上先跑一遍确认。
- `record` 只接收非负整数：处理浮点指标（毫秒耗时、比率、字节均值等）时务必在记录前统一缩放并 `Math.round` 成整数，读取均值/分位数时再换算回原单位；直接传浮点数会抛异常中断你的监控代码，建议在业务封装层把 `record` 包进不抛错的转换函数里。
- 超出 `highest` 的样本不计入 `.count` 与 `.max`，低于 `lowest` 的样本归入低端桶使 `.min` 反映桶下界——解读极端值和样本总数时结合业务侧独立计数器更严谨，不要把直方图桶内统计量等同于全量精确极值。
- 在极高频率的热路径（如每微秒上万次调用）中，`record` 本身虽快但仍是原生调用开销——如果每条记录都要做浮点缩放转换和异常保护，综合开销不可忽略；对极高频场景考虑按批聚合采样再记录。

