---
title: Node 直方图导出恢复、CDF 分布与滑窗淘汰实测
slug: node-perf-hooks-histogram-export-snapshot-sliding-cdf
summary: export 与 importHistogram 恢复独立实例；滑窗统计须走 snapshot 且按整块淘汰。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-30'
publishedAt: '2026-12-30'
tags:
- nodejs
- perf-hooks
- histogram
- observability
---

本篇基于 Node.js v26.13.1 的 perf_hooks 模块，用固定整数样本纯内存实测直方图的二进制导出与导入、快照隔离、CDF 与互补分布、百分位容器形态、双样本统计检验以及按记录条数切块的滑动窗口。

用直方图做接口耗时或负载监控时，最常见的麻烦不在记录样本本身，而在样本之外的生命周期与数据形态：想跨进程汇总或落盘缓存时要把直方图序列化再恢复，恢复出来的对象到底跟原实例共不共享内部状态、接收端传 base64 字符串会不会报错，直觉经常靠不住。实测 export() 返回的是普通 Uint8Array 而不是 Buffer，同参数同记录历史的导出字节逐字节相等；importHistogram 则明确区分参数类型错误与参数内容损坏两种错误码，虽然它们都抛 TypeError。恢复后的直方图与原直方图双向独立，给原实例追加样本或给导入实例追加样本都不会串到对方身上。

第二个高频误区出在属性名与对象形状上：样本总数读 count 而不是 totalCount，后者不存在，放进对象字面量做 JSON 序列化还会因 undefined 被静默丢键；实例上的 percentiles 是 Map 而非普通对象，写中括号下标只能拿到 undefined，但每次访问它又返回新 Map 实例；而 toJSON() 里的 percentiles 反而是可 JSON 序列化的普通对象。空直方图 min 初始哨兵等于 2 的 63 次方这个有限数，mean 是 NaN，经 JSON 文本往返后变 null。超出 highest 量程的样本不进 count 与 max，而是累加进 exceeds 溢出计数，单看均值和最大值容易漏掉长尾恶化。

进阶部分最有工程价值的发现是 createSlidingWindowHistogram 的接口形态：滑窗对象自身没有 count、min、mean 等统计属性，必须先调 snapshot() 取合并视图。并且按 recordsPerChunk 模式切块时，新起一个块会一次性淘汰最老的一整块而不是淘汰一条样本，导致窗口样本数呈锯齿震荡、均值在块边界跳变。本篇刻意全程使用 recordsPerChunk 模式与固定整数序列，不引入定时器或睡眠等待，让滑窗淘汰的每一步四元组都能跨机器、跨负载精确复现，同时配合 cdf、ccdf 与四种双样本统计方法讲清各自回答的问题和方向约定。

## 操作与核心参数

这段核心代码演示导出恢复与滑窗两条主线：先构造样本 10、20、20、30 的直方图并导出导入，再向原实例追加 40 观察计数分叉，随后打印 cdf 与 ccdf、Map 与对象的百分位取法。接着用 recordsPerChunk 为 2、chunks 为 2 的滑窗记录 5 个数并打印每次快照四元组，最后展示不相交分布的 KS 与 Cliff 方向及 base64 桥接恢复。输出全为确定的纯 ASCII 文本。

```javascript
import perf_hooks from 'node:perf_hooks';
import { Buffer } from 'node:buffer';

const h = perf_hooks.createHistogram({ lowest: 1, highest: 100000, precision: 5 });
for (const v of [10, 20, 20, 30]) h.record(v);
const exp = h.export();
const h2 = perf_hooks.importHistogram(exp);
console.log('export_u8=' + (exp instanceof Uint8Array) + ' bytes_len=' + exp.length);
console.log('restored_count_min_max=' + [h2.count, h2.min, h2.max].join(','));
h.record(40);
console.log('independent_counts=' + h.count + ',' + h2.count);
console.log('cdf20_ccdf20=' + h.cdf(20) + ',' + h.ccdf(20));
console.log('pmap_keys=' + [...h.percentiles.keys()].join(','));
console.log('map_get50_vs_obj50=' + h.percentiles.get(50) + ',' + h.percentiles[50] + ',' + h.toJSON().percentiles[50]);

const sh = perf_hooks.createSlidingWindowHistogram({ recordsPerChunk: 2, chunks: 2, lowest: 1, highest: 10000, precision: 3 });
const rows = [];
for (const v of [10, 20, 30, 40, 50]) {
  sh.record(v);
  const s = sh.snapshot();
  rows.push([s.count, s.min, s.max, s.mean].join(':'));
}
console.log('sliding_rows=' + rows.join(' '));

const a = perf_hooks.createHistogram({ lowest: 1, highest: 100000, precision: 3 });
const c = perf_hooks.createHistogram({ lowest: 1, highest: 100000, precision: 3 });
for (const v of [10, 20, 30, 40]) a.record(v);
for (const v of [1010, 1020, 1030, 1040]) c.record(v);
console.log('ks_cliffs_dir=' + a.ksTest(c) + ',' + a.cliffsD(c) + ',' + c.cliffsD(a));
const b64 = Buffer.from(exp).toString('base64');
console.log('b64_bridge_count=' + perf_hooks.importHistogram(Buffer.from(b64, 'base64')).count);
```

| API / 属性 / 方法 | 返回类型与默认形态 | 本机实测行为与边界 |
|---|---|---|
| export() 与 importHistogram() | 导出返回 Uint8Array，导入接收 Uint8Array 并返回新实例 | 同参数同样本导出字节完全一致；导入后与源实例双向脱钩；传字符串报类型码错误 |
| count 与 totalCount 属性 | count 返回 number 整数计数；实例没有 totalCount 属性 | 读 totalCount 得到 undefined，对象字面量中该键经 JSON.stringify 后会被直接省略 |
| exceeds 与 exceedsBigInt | 超出量程样本的溢出计数，分别返回 number 与 bigint | 样本大于 highest 时 exceeds 加一而 count、max、mean 均不变，监控量程需同时看它 |
| countBigInt 等 BigInt 读取器 | countBigInt、minBigInt、maxBigInt、percentileBigInt 返回 bigint | 与普通 number 读取器一一对应；number 与 bigint 直接用加号混算会抛 TypeError |
| cdf(value) 与 ccdf(value) | 分别返回 P(X 小于等于 x) 与 P(X 大于 x) 的数值比例 | 闭区间含重复值统计；互补相加为 1，精确二进制分数点可用严格等号验证 |
| percentiles 与 toJSON() | 实例 percentiles 是 Map；toJSON().percentiles 是普通对象 | Map 默认 5 个键用 get 取值且每次访问返回新 Map；toJSON 结果用下标属性访问可 JSON 化 |
| createSlidingWindowHistogram() | 返回只有 record、reset、snapshot 三个方法的滑窗对象 | 必须二选一指定切分方式；chunks 合法范围 1 到 1024；读统计必须先调 snapshot() |

## 跨进程汇总延迟分布并做固定样本基准回归

假设你在给多进程服务做延迟监控与发布回归：各进程在本地用直方图累积耗时，定期导出给聚合进程做分布合并，并对比新旧版本或两个时间窗的分布位移。同时你要为滑窗监控写基准测试，要求任何机器和负载下都得到一致期望值。常见坑是传输格式选错、把滑窗当普通直方图读属性，或用定时睡眠凑窗口导致测试抖动。

传输链路建议生产端先取 snapshot() 固定状态再调 export() 得到 Uint8Array；要走 JSON 或文本消息字段时用 Buffer 转 base64。接收端先用 Buffer.from 按 base64 解码回字节再调 importHistogram，并按 e.code 分流：ERR_INVALID_ARG_TYPE 说明上游传错类型（如忘解码直接传字符串），ERR_INVALID_ARG_VALUE 说明字节对但内容损坏，两类告警分开处理。

滑窗测试构造参数选 recordsPerChunk 与 chunks，样本用固定整数，每次 record 后立刻取 snapshot() 比对四元组。读实例分位用 percentiles.get，读摘要下标用 toJSON()，SLO 违约比例直接看 ccdf(阈值) 并同步监控 exceeds。预期结果是往返统计字段完整、错误可分类告警、滑窗按条数确定性淘汰，测试零睡眠完成。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import perf_hooks from 'node:perf_hooks';
import { Buffer } from 'node:buffer';

function ok(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function errInfo(fn) {
  try {
    fn();
    return 'NO_ERR';
  } catch (e) {
    return `${e.name}|${e.code || 'NOCODE'}`;
  }
}

function makeBase() {
  const h = perf_hooks.createHistogram({ lowest: 1, highest: 100000, precision: 5 });
  for (const v of [10, 20, 20, 30]) h.record(v);
  return h;
}

function checkExportDeterministic() {
  const hA = makeBase();
  const hB = makeBase();
  const expA = hA.export();
  const expB = hB.export();
  let byteEq = expA.length === expB.length && expA.length > 0;
  for (let i = 0; byteEq && i < expA.length; i++) {
    if (expA[i] !== expB[i]) byteEq = false;
  }
  const hC = perf_hooks.createHistogram({ lowest: 1, highest: 100000, precision: 5 });
  hC.record(11);
  const diffBytes = Buffer.compare(Buffer.from(expA), Buffer.from(hC.export())) !== 0;
  return expA instanceof Uint8Array && !(expA instanceof DataView) && byteEq && diffBytes && Buffer.from(expA).toString('base64') === Buffer.from(expB).toString('base64');
}

function checkImportRoundtrip() {
  const hA = makeBase();
  const expA = hA.export();
  const hImp = perf_hooks.importHistogram(expA);
  return hImp !== hA && hImp.count === 4 && hImp.min === 10 && hImp.max === 30 && hImp.percentile(50) === hA.percentile(50) && hImp.percentile(50) === 20 && hImp.mean === hA.mean && hImp.mean === 20 && hImp.exceeds === hA.exceeds;
}

function checkImportIndependence() {
  const hA = makeBase();
  const hImp = perf_hooks.importHistogram(hA.export());
  hA.record(40);
  const oneWay = hA.count === 5 && hA.max === 40 && hImp.count === 4 && hImp.max === 30 && hImp.min === 10;
  hImp.record(50);
  const twoWay = hImp.count === 5 && hImp.max === 50 && hA.count === 5 && hA.max === 40;
  return oneWay && twoWay;
}

function checkImportErrorCodesAndBridge() {
  const nonU8 = ['str', 123, null, {}].map((v) => errInfo(() => perf_hooks.importHistogram(v)));
  const expectedType = JSON.stringify(nonU8) === JSON.stringify(Array(4).fill('TypeError|ERR_INVALID_ARG_TYPE'));
  const shortVal = errInfo(() => perf_hooks.importHistogram(new Uint8Array([1, 2, 3]))) === 'TypeError|ERR_INVALID_ARG_VALUE';
  const hA = makeBase();
  const expA = hA.export();
  const viaBuffer = perf_hooks.importHistogram(Buffer.from(expA));
  const b64 = Buffer.from(expA).toString('base64');
  const viaBase64Decoded = perf_hooks.importHistogram(Buffer.from(b64, 'base64'));
  return expectedType && shortVal && Buffer.isBuffer(expA) === false && Buffer.from(expA) instanceof Uint8Array && viaBuffer.count === 4 && viaBase64Decoded.count === 4 && viaBase64Decoded.max === 30;
}

function checkEmptySentinels() {
  const e = perf_hooks.createHistogram({ lowest: 1, highest: 1000, precision: 5 });
  return e.count === 0 && e.min === Math.pow(2, 63) && Number.isFinite(e.min) && e.max === 0 && Number.isNaN(e.mean) && Number.isNaN(e.stddev) && e.exceeds === 0 && typeof e.totalCount === 'undefined' && e.countBigInt === 0n && e.exceedsBigInt === 0n;
}

function checkCountNotTotalCountJson() {
  const h = makeBase();
  const payload = JSON.stringify({ totalCount: h.totalCount, count: h.count });
  return h.count === 4 && typeof h.totalCount === 'undefined' && !('totalCount' in h) && payload === '{"count":4}';
}

function checkExceedsOverflow() {
  const hC = perf_hooks.createHistogram({ lowest: 1, highest: 1000, precision: 5 });
  for (const v of [10, 20, 30]) hC.record(v);
  const beforeMean = hC.mean;
  hC.record(999999);
  const afterOne = hC.count === 3 && hC.max === 30 && hC.min === 10 && hC.mean === beforeMean && beforeMean === 20 && hC.exceeds === 1 && hC.exceedsBigInt === 1n && hC.countBigInt === 3n;
  hC.record(888888);
  return afterOne && hC.exceeds === 2 && hC.count === 3 && hC.max === 30 && hC.mean === 20;
}

function checkResetSemantics() {
  const h = makeBase();
  const s = h.snapshot();
  const ret = h.reset();
  const afterOk = ret === undefined && h.count === 0 && h.min === Math.pow(2, 63) && h.max === 0 && Number.isNaN(h.mean) && h.exceeds === 0;
  const snapKept = s.count === 4 && s.min === 10 && s.max === 30 && s.mean === 20;
  const j = JSON.parse(JSON.stringify(h.toJSON()));
  return afterOk && snapKept && j.mean === null && j.count === 0 && j.min === Math.pow(2, 63);
}

function checkBigIntGettersAndMixError() {
  const h = makeBase();
  let mixThrows = false;
  try {
    const _unused = h.count + h.countBigInt;
    void _unused;
  } catch (e) {
    mixThrows = e instanceof TypeError;
  }
  return h.count === 4 && typeof h.count === 'number' && h.countBigInt === 4n && typeof h.countBigInt === 'bigint' && h.minBigInt === 10n && h.maxBigInt === 30n && h.percentileBigInt(50) === 20n && typeof h.percentileBigInt(50) === 'bigint' && h.percentile(50) === 20 && BigInt(h.count) === h.countBigInt && Number(h.percentileBigInt(50)) === h.percentile(50) && mixThrows;
}

function checkToJsonPlainPercentiles() {
  const h = makeBase();
  const j = h.toJSON();
  const keysOk = Object.keys(j).sort().join(',') === 'count,ewmaErrorRate,ewmaMean,ewmaStddev,exceeds,kurtosis,max,mean,min,percentiles,skewness,stddev';
  const p = j.percentiles;
  const roundTrip = JSON.parse(JSON.stringify(j));
  return typeof j === 'object' && j !== null && !Array.isArray(j) && keysOk && j.count === 4 && j.min === 10 && j.max === 30 && j.mean === 20 && j.exceeds === 0 && typeof p === 'object' && p !== null && !Array.isArray(p) && !(p instanceof Map) && p[50] === 20 && p[50] === h.percentile(50) && p['50'] === h.percentile(50) && p[0] === 10 && p[100] === 30 && roundTrip.percentiles['50'] === 20;
}

const results = [
  ['export_uint8_deterministic_bytes', ok(checkExportDeterministic)],
  ['import_roundtrip_restores_fields', ok(checkImportRoundtrip)],
  ['import_two_way_independent', ok(checkImportIndependence)],
  ['import_error_codes_and_buffer_bridge', ok(checkImportErrorCodesAndBridge)],
  ['empty_histogram_sentinel_values', ok(checkEmptySentinels)],
  ['count_exists_totalcount_omitted_json', ok(checkCountNotTotalCountJson)],
  ['overflow_exceeds_not_in_count_max', ok(checkExceedsOverflow)],
  ['reset_undefined_and_empty_json_null_mean', ok(checkResetSemantics)],
  ['bigint_getters_and_mix_typeerror', ok(checkBigIntGettersAndMixError)],
  ['tojson_plain_object_percentiles', ok(checkToJsonPlainPercentiles)],
];

if (results.length !== 10 || new Set(results.map(([k]) => k)).size !== 10 || !results.every(([, v]) => v === true)) {
  throw new Error('failed checks: ' + results.filter(([, v]) => !v).map(([k]) => k).join(','));
}
for (const [k] of results) console.log(`${k}=true`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_uint8_deterministic_bytes=true
import_roundtrip_restores_fields=true
import_two_way_independent=true
import_error_codes_and_buffer_bridge=true
empty_histogram_sentinel_values=true
count_exists_totalcount_omitted_json=true
overflow_exceeds_not_in_count_max=true
reset_undefined_and_empty_json_null_mean=true
bigint_getters_and_mix_typeerror=true
tojson_plain_object_percentiles=true
```

![Node 直方图导出恢复、CDF 分布与滑窗淘汰实测 终端实测输出截图](/images/node-perf-hooks-histogram-export-snapshot-sliding-cdf-output.png)

导出与导入的前四行输出 `export_uint8_deterministic_bytes=true`、`import_roundtrip_restores_fields=true`、`import_two_way_independent=true`、`import_error_codes_and_buffer_bridge=true` 构成完整闭环。构造两个参数相同（lowest 1、highest 100000、precision 5）并都按序记录 10、20、20、30 的直方图，调 export() 得到的对象满足 instanceof Uint8Array 且不是 Buffer 实例，长度大于 0，两份导出结果长度相等且逐字节相等，转成 base64 字符串也一致；换一组不同样本记录后导出的字节明显不同。把第一份字节交给 importHistogram 得到的实例 hImp 与原对象 hA 不是同一引用，count 恢复为 4、min 为 10、max 为 30、中位数 percentile(50) 为 20 且与原实例一致、mean 同为 20、exceeds 也一致。独立性是双向的：恢复后往 hA 里 record 40，hA 变成 count 5、max 40，hImp 仍是 count 4、max 30、min 10；接着反向往 hImp 里 record 50，hImp 变成 count 5、max 50，hA 依然保持自己的 count 5、max 40，证明底层内部存储完全脱钩。输入校验必须看错误码而不能只看异常类：传字符串、数字、null、普通对象四种非 Uint8Array 值全部抛 name 为 TypeError 且 code 为 ERR_INVALID_ARG_TYPE 的异常；传 new Uint8Array 只给 1、2、3 三个字节这种类型对但内容无效的输入，抛出的依然是 TypeError，但 code 变成 ERR_INVALID_ARG_VALUE。同时 Buffer 是 Uint8Array 的子类，把导出字节 Buffer.from 包一层或直接转 base64 再解码成 Buffer 后导入都能成功恢复 count 4 与 max 30——所以网络传 base64 文本时必须先在接收端解码成字节，直接传字符串只会撞 ERR_INVALID_ARG_TYPE。

计数口径与空状态的四个键 `empty_histogram_sentinel_values=true`、`count_exists_totalcount_omitted_json=true`、`overflow_exceeds_not_in_count_max=true`、`reset_undefined_and_empty_json_null_mean=true` 纠正常见监控盲区。新创建的空直方图 count 为 0、max 为 0、exceeds 为 0，min 不是 Infinity 也不是 0，而是精确等于 Math.pow(2, 63)（且 Number.isFinite 为真），mean 与初始标准差都是 NaN（Number.isNaN 判定为真），countBigInt 为 0n、exceedsBigInt 为 0n；所以判空绝不能写 min 等于 Infinity 或 min 为 0，可靠口径是 count 等于 0。实例上根本没有 totalCount 属性（in 检查为 false），读出来是 undefined；如果写对象字面量同时放 totalCount 与 count 再 JSON.stringify，输出精确是只有 count 字段的 JSON 字符串，undefined 键被静默丢弃——仪表盘少了总数字段却看不到报错往往就是这么来的。超出量程测试用 highest 为 1000 的直方图先记 10、20、30，再记 999999：count 仍停在 3、max 仍是 30、min 仍是 10、mean 仍是精确整数 20，只有 exceeds 从 0 变 1；再记一笔 888888，exceeds 变 2 而 count、max、mean 依旧不动（对应 countBigInt 为 3n、exceedsBigInt 为 1n）。也就是说所有分位、均值、最大最小值和 count 只描述落在量程内的样本，长尾慢请求若超出 highest 会悄悄流入 exceeds 而不推高 max——配置 highest 偏小又不看 exceeds 的监控会严重低估尾部延迟。reset() 则原地清空并返回 undefined，重置后 count、min、max、mean、exceeds 回到空哨兵态，而重置前调 snapshot() 留存的快照对象仍保持原 count 4 与统计值；空直方图的 toJSON() 对象里 mean 在 JS 中还是数值 NaN，但经 JSON.stringify 再 JSON.parse 后变成 null（JSON 规范没有 NaN 字面量），同时重置后序列化出的 min 就是 2 的 63 次方的数值。

第九行 `bigint_getters_and_mix_typeerror=true` 与第十行 `tojson_plain_object_percentiles=true` 对照两种数值类型与容器形态。BigInt 读取器在样本 10、20、20、30 上精确返回：countBigInt 为 4n（typeof 为 bigint）、minBigInt 为 10n、maxBigInt 为 30n、percentileBigInt(50) 为 20n 且 typeof 也是 bigint，而 count 与 percentile(50) 分别是 number 类型的 4 和 20。用 BigInt(h.count) 或 Number(percentileBigInt 结果) 做显式类型转换后比较完全相等；但如果直接写 h.count 加 h.countBigInt，JavaScript 会当场抛 TypeError，脚本用 try 捕获验证了这一语言级限制——混用两种数值类型前必须显式统一类型。toJSON() 返回非数组普通对象，排序后的 12 个自有键精确为 count、ewmaErrorRate、ewmaMean、ewmaStddev、exceeds、kurtosis、max、mean、min、percentiles、skewness、stddev 这组名字，其中 count 4、min 10、max 30、mean 20、exceeds 0 都是普通 number。最实用的是它的 percentiles 字段也是普通对象而非 Map：既可以用数字写法下标访问键 50，也可以用字符串键写法访问，结果都是 20 且等于 percentile(50)，键 0 对应 10、键 100 对应 30；把它整个 JSON.stringify 再 parse 回来后，用字符串键 50 依然能读出 20。这就是实例 percentiles（Map）与序列化摘要 percentiles（对象）的明确分工：内存里按数值百分位键查询用 Map 的 get，对外导出做 JSON 用 toJSON 的普通对象。

## 常见报错与排查对照

下面把直方图导出恢复、计数口径、空值序列化、溢出监控、BigInt 混算以及滑窗参数配置中最常见的报错和错误用法汇总成排查表，第三列给出按本机实测验证过的具体修复路径。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| importHistogram 传 base64 字符串报 TypeError | 导入函数只接受 Uint8Array 字节序列，code 为 ERR_INVALID_ARG_TYPE | 先用 Buffer.from 按 base64 解码还原字节再传给 importHistogram |
| 导入二进制内容损坏同样抛 TypeError 难以区分 | 字节类型正确但负载非法时 code 是 ERR_INVALID_ARG_VALUE | 捕获后按 e.code 分支处理，类型码查序列化管线，值码查数据损坏 |
| 序列化对象里找不到总样本数 totalCount | 实例没有 totalCount 属性，undefined 值键被 JSON.stringify 省略 | 样本总数统一读 count 或 countBigInt，导出对象也读 toJSON().count |
| 空直方图均值上报后污染聚合计算或变 null | 空状态 mean 为 NaN，参与算术传播 NaN，JSON 文本序列化成 null | 先用 count 等于 0 判空跳过均值上报，接收端对 null 与缺失值做兜底 |
| 调大样本后 max 与 mean 长期不变 | 超出 highest 的样本进入 exceeds 而不计入桶内统计 | 上调 highest 量程，并在告警里同时检查 exceeds 与溢出占比 |
| 对 count 与 countBigInt 直接相加抛 TypeError | ECMAScript 禁止 number 与 bigint 不加转换直接算术混算 | 先统一用 BigInt() 或 Number() 转换到同一类型再做算术 |
| 滑窗对象直接读 sh.count 或 sh.mean 得 undefined | 滑窗容器自身不暴露统计属性，统计值在 snapshot() 结果上 | 每次读取先取 const s = sh.snapshot()，再从 s 上读所需统计字段 |

## 进阶实测：CDF 分数、双样本检验与滑窗锯齿淘汰

进阶部分先验证快照独立性、cdf 与 ccdf 的精确分数口径及 percentiles Map 形态，再用完全相同与平移不相交的两组分布核对四种双样本统计方法的数值与方向，最后以闭式公式解释滑窗按整块淘汰产生的锯齿震荡。

```javascript
import perf_hooks from 'node:perf_hooks';

function ok(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function errInfo(fn) {
  try {
    fn();
    return 'NO_ERR';
  } catch (e) {
    return `${e.name}|${e.code || 'NOCODE'}`;
  }
}

function makeDist(samples, precision = 3) {
  const h = perf_hooks.createHistogram({ lowest: 1, highest: 100000, precision });
  for (const v of samples) h.record(v);
  return h;
}

function makeSh(rpc = 2, chunks = 2) {
  return perf_hooks.createSlidingWindowHistogram({ recordsPerChunk: rpc, chunks, lowest: 1, highest: 100000, precision: 5 });
}

function checkSnapshotIsolationAndExport() {
  const h = makeDist([10, 20, 30], 5);
  const s = h.snapshot();
  h.record(40);
  const afterRecord = s.count === 3 && s.min === 10 && s.max === 30 && h.count === 4 && h.max === 40;
  h.reset();
  const afterReset = s.count === 3 && s.min === 10 && s.max === 30 && h.count === 0;
  const h2 = perf_hooks.createHistogram({ lowest: 1, highest: 1000, precision: 5 });
  h2.record(10);
  h2.record(20);
  h2.record(99999);
  const s2 = h2.snapshot();
  h2.reset();
  const imp = perf_hooks.importHistogram(s.export());
  return s !== h && afterRecord && afterReset && s2.count === 2 && s2.exceeds === 1 && imp.count === 3 && imp.max === 30;
}

function checkCdfCcdfExactAndMonotonic() {
  const hE = makeDist([10, 20, 20, 30], 5);
  const exact = hE.cdf(1) === 0 && hE.cdf(10) === 0.25 && hE.cdf(20) === 0.75 && hE.cdf(30) === 1 && hE.cdf(99999) === 1 && hE.ccdf(10) === 0.75 && hE.ccdf(20) === 0.25;
  const comp = hE.cdf(10) + hE.ccdf(10) === 1 && hE.cdf(20) + hE.ccdf(20) === 1;
  const mono = hE.cdf(15) <= hE.cdf(25) && hE.ccdf(15) >= hE.ccdf(25) && hE.cdf(5) <= hE.cdf(10);
  const nearOne = Math.abs(hE.cdf(15) + hE.ccdf(15) - 1) < 1e-12 && Math.abs(hE.cdf(25) + hE.ccdf(25) - 1) < 1e-12;
  return exact && comp && mono && nearOne;
}

function checkPercentilesMapSemantics() {
  const hE = makeDist([10, 20, 20, 30], 5);
  const pm = hE.percentiles;
  const pm2 = hE.percentiles;
  const keys = [...pm.keys()].join(',');
  const sameEntries = JSON.stringify([...pm.entries()]) === JSON.stringify([...pm2.entries()]);
  return pm instanceof Map && pm.size === 5 && keys === '0,50,75,87.5,100' && pm.get(50) === 20 && pm.get(0) === 10 && pm.get(100) === 30 && pm.get(87.5) === hE.percentile(87.5) && typeof hE.percentiles[0] === 'undefined' && typeof hE.percentiles[50] === 'undefined' && pm !== pm2 && sameEntries && typeof pm.get === 'function';
}

function checkTwoSampleIdenticalAndWelch() {
  const a = makeDist([10, 20, 30, 40]);
  const b = makeDist([10, 20, 30, 40]);
  const wb = a.welchTest(b);
  const keysOk = Object.keys(wb).sort().join(',') === 'confidenceInterval,degreesOfFreedom,pValue,tStatistic';
  const ci = wb.confidenceInterval;
  return a.ksTest(b) === 0 && a.cliffsD(b) === 0 && b.cliffsD(a) === 0 && a.cohensD(b) === 0 && b.cohensD(a) === 0 && typeof wb === 'object' && wb !== null && keysOk && wb.tStatistic === 0 && wb.degreesOfFreedom === 6 && wb.pValue === 1 && ci.lower < 0 && ci.upper > 0 && ci.lower <= ci.upper;
}

function checkShiftedKsCliffsCohen() {
  const a = makeDist([10, 20, 30, 40]);
  const c = makeDist([1010, 1020, 1030, 1040]);
  const d = makeDist([20, 30, 40, 50]);
  return a.ksTest(c) === 1 && c.ksTest(a) === 1 && a.cliffsD(c) === -1 && c.cliffsD(a) === 1 && a.cohensD(c) < 0 && c.cohensD(a) > 0 && Math.abs(a.cohensD(c) + c.cohensD(a)) < 1e-9 && Math.abs(a.ksTest(d) - d.ksTest(a)) < 1e-12 && a.ksTest(d) >= 0 && a.ksTest(d) <= 1;
}

function checkWelchShiftedDirectionAndCi() {
  const a = makeDist([10, 20, 30, 40]);
  const c = makeDist([1010, 1020, 1030, 1040]);
  const wc = a.welchTest(c);
  const wr = c.welchTest(a);
  return wc.tStatistic < 0 && wr.tStatistic > 0 && Math.abs(wc.tStatistic + wr.tStatistic) < 1e-9 && wc.degreesOfFreedom > 0 && Math.abs(wc.degreesOfFreedom - wr.degreesOfFreedom) < 1e-9 && wc.pValue >= 0 && wc.pValue < 1e-6 && Math.abs(wc.pValue - wr.pValue) < 1e-12 && wc.confidenceInterval.upper < 0 && wc.confidenceInterval.lower < wc.confidenceInterval.upper && wr.confidenceInterval.lower > 0;
}

function checkSlidingSurfaceAndOptionErrors() {
  const sh = makeSh(2, 2);
  const surface = typeof sh.record === 'function' && typeof sh.reset === 'function' && typeof sh.snapshot === 'function' && typeof sh.count === 'undefined' && typeof sh.min === 'undefined' && typeof sh.max === 'undefined' && typeof sh.mean === 'undefined';
  sh.record(10);
  const hasOneViaSnap = sh.snapshot().count === 1;
  const errs = JSON.stringify([
    errInfo(() => perf_hooks.createSlidingWindowHistogram({ chunks: 2 })),
    errInfo(() => perf_hooks.createSlidingWindowHistogram({ chunks: 0, recordsPerChunk: 2 })),
    errInfo(() => perf_hooks.createSlidingWindowHistogram({ chunks: 1025, recordsPerChunk: 2 })),
    errInfo(() => perf_hooks.createSlidingWindowHistogram({ recordsPerChunk: 2, chunkDuration: 100, chunks: 2 })),
  ]);
  const expected = '["TypeError|ERR_INVALID_ARG_VALUE","RangeError|ERR_OUT_OF_RANGE","RangeError|ERR_OUT_OF_RANGE","TypeError|ERR_INVALID_ARG_VALUE"]';
  const b1 = perf_hooks.createSlidingWindowHistogram({ chunks: 1, recordsPerChunk: 2 });
  const b2 = perf_hooks.createSlidingWindowHistogram({ chunks: 1024, recordsPerChunk: 2 });
  return surface && hasOneViaSnap && errs === expected && b1.snapshot().count === 0 && b2.snapshot().count === 0;
}

function checkSlidingSevenStepMatrix() {
  const sh = perf_hooks.createSlidingWindowHistogram({ recordsPerChunk: 2, chunks: 2, lowest: 1, highest: 10000, precision: 3 });
  const seq = [];
  for (const v of [10, 20, 30, 40, 50, 60, 70]) {
    sh.record(v);
    const s = sh.snapshot();
    seq.push([s.count, s.min, s.max, s.mean]);
  }
  const expected = [[1, 10, 10, 10], [2, 10, 20, 15], [3, 10, 30, 20], [4, 10, 40, 25], [3, 30, 50, 40], [4, 30, 60, 45], [3, 50, 70, 60]];
  return JSON.stringify(seq) === JSON.stringify(expected);
}

function checkSlidingClosedFormWindowFormula() {
  const cases = [[2, 2], [3, 2], [3, 3], [1, 4]];
  for (const [rpc, chunks] of cases) {
    const sh = makeSh(rpc, chunks);
    for (let n = 1; n <= 20; n++) {
      sh.record(n * 10);
      const s = sh.snapshot();
      const cnt = Math.min(Math.floor((n - 1) / rpc), chunks - 1) * rpc + ((n - 1) % rpc) + 1;
      const expMin = 10 * (n - cnt + 1);
      const expMax = 10 * n;
      if (!(s.count === cnt && s.min === expMin && s.max === expMax && Math.abs(s.mean - (expMin + expMax) / 2) < 1e-9)) {
        return false;
      }
      const lowerBound = (chunks - 1) * rpc + 1;
      if (!(cnt <= chunks * rpc)) return false;
      if (n >= lowerBound && cnt < lowerBound) return false;
    }
  }
  return true;
}

function checkSlidingSnapshotAndReset() {
  const sh = perf_hooks.createSlidingWindowHistogram({ recordsPerChunk: 2, chunks: 2, lowest: 1, highest: 10000, precision: 3 });
  for (const v of [10, 20, 30, 40]) sh.record(v);
  const snapAt40 = sh.snapshot();
  for (const v of [50, 60, 70, 80]) sh.record(v);
  const liveNow = sh.snapshot();
  const keptBeforeReset = snapAt40.count === 4 && snapAt40.min === 10 && snapAt40.max === 40 && liveNow.count === 4 && liveNow.min === 50 && liveNow.max === 80;
  const r = sh.reset();
  const sr = sh.snapshot();
  return keptBeforeReset && r === undefined && sr.count === 0 && sr.min === Math.pow(2, 63) && sr.max === 0 && Number.isNaN(sr.mean) && snapAt40.count === 4 && snapAt40.max === 40;
}

const results = [
  ['snapshot_isolated_and_keeps_exceeds', ok(checkSnapshotIsolationAndExport)],
  ['cdf_ccdf_exact_and_monotonic', ok(checkCdfCcdfExactAndMonotonic)],
  ['percentiles_map_keys_and_new_instance', ok(checkPercentilesMapSemantics)],
  ['twosample_identical_and_welch_shape', ok(checkTwoSampleIdenticalAndWelch)],
  ['shifted_ks_cliffs_cohen_relations', ok(checkShiftedKsCliffsCohen)],
  ['welch_shifted_direction_ci_pvalue', ok(checkWelchShiftedDirectionAndCi)],
  ['sliding_surface_and_option_errors', ok(checkSlidingSurfaceAndOptionErrors)],
  ['sliding_seven_step_exact_matrix', ok(checkSlidingSevenStepMatrix)],
  ['sliding_closed_form_window_formula', ok(checkSlidingClosedFormWindowFormula)],
  ['sliding_snapshot_kept_and_reset_clears', ok(checkSlidingSnapshotAndReset)],
];

if (results.length !== 10 || new Set(results.map(([k]) => k)).size !== 10 || !results.every(([, v]) => v === true)) {
  throw new Error('failed checks: ' + results.filter(([, v]) => !v).map(([k]) => k).join(','));
}
for (const [k] of results) console.log(`${k}=true`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
snapshot_isolated_and_keeps_exceeds=true
cdf_ccdf_exact_and_monotonic=true
percentiles_map_keys_and_new_instance=true
twosample_identical_and_welch_shape=true
shifted_ks_cliffs_cohen_relations=true
welch_shifted_direction_ci_pvalue=true
sliding_surface_and_option_errors=true
sliding_seven_step_exact_matrix=true
sliding_closed_form_window_formula=true
sliding_snapshot_kept_and_reset_clears=true
```

前三行 `snapshot_isolated_and_keeps_exceeds=true`、`cdf_ccdf_exact_and_monotonic=true`、`percentiles_map_keys_and_new_instance=true` 覆盖快照与分布查询。样本 10、20、30 的直方图取快照 s 后再 record 40，原实例变 count 4、max 40，s 仍是 count 3、min 10、max 30；对原实例 reset() 后原实例 count 归 0，s 仍保持 3 并能用 export 加 importHistogram 重新导入出 count 3、max 30。另一个含 2 个量程内样本和 1 个超上限样本的直方图，其快照同时保留 count 2 与 exceeds 1，原实例 reset 清空后快照的 exceeds 仍是 1，说明快照是真正独立的历史截面。CDF 在干净样本 [10,20,20,30]（precision 5 下各值独立成桶）上精确为：cdf(1) 为 0，cdf(10) 为 0.25（小于等于 10 的 1 个占四分之一），cdf(20) 为 0.75（小于等于 20 的含两个重复 20 共 3 个），cdf(30) 与 cdf(99999) 都为 1；ccdf(10) 精确为 0.75（严格大于 10 的 3 个），ccdf(20) 精确为 0.25（严格大于 20 的 1 个）。0.25 与 0.75 都是精确二进制分数，所以 cdf 加 ccdf 严格等于 1；对非二分分数查询点（如 15、25）则断言 cdf 单调不减、ccdf 单调不增且两者之和与 1 偏差小于 1e-12，不硬编码长小数严格等号。percentiles 是 instanceof Map 且 size 为 5，keys 拼接精确为 0,50,75,87.5,100——默认给的不是常见的 90、95、99 组合，而是最小值 0、中位数 50、四分位 75、八分位 87.5、最大值 100。用 get 读 get(50) 为 20、get(0) 为 10、get(100) 为 30，get(87.5) 与 percentile(87.5) 相同；写 hE.percentiles[50] 或 [0] 中括号属性访问拿到 undefined。两次读取 percentiles 属性得到的 Map 引用互不相等（每次返回新 Map 实例），但 entries 展开序列化后键值内容完全一致，按独立容器对待即可。

双样本统计三行 `twosample_identical_and_welch_shape=true`、`shifted_ks_cliffs_cohen_relations=true`、`welch_shifted_direction_ci_pvalue=true` 用确定整数样本验证统计口径。precision 3 下 a 记录 10、20、30、40（均值 25），b 与 a 相同，c 记录右移 1000 的 1010、1020、1030、1040（均值 1025，与 a 区间完全不相交）。a 对 b 的 ksTest、cliffsD、cohensD 全精确为 0，反向 cliffsD 与 cohensD 也为 0；ksTest 返回的是经验分布最大距离统计量 D 本身而不是 p 值，重合时自然为 0。welchTest(b) 返回普通对象，排序键精确为 confidenceInterval、degreesOfFreedom、pValue、tStatistic，tStatistic 为 0，degreesOfFreedom 精确为 6（n1 等于 n2 为 4 且等方差），pValue 精确为 1，置信区间满足下界小于 0、上界大于 0 且有序。对不相交的 a 与 c：ksTest 精确达理论上界 1 且双向都是 1（距离对称无方向）；cliffsD 有方向性，a.cliffsD(c) 精确为 -1、c.cliffsD(a) 精确为 1（非参数优势度反映随机取样占优方向）；cohensD 在 a 对 c 小于 0、c 对 a 大于 0，两者之和绝对值小于 1e-9（比硬编码无理长小数稳健）；对部分重叠的 d（样本 20、30、40、50），双向 ksTest 差值小于 1e-12 且值在 0 到 1 之间。Welch 显著位移下 wc 等于 a.welchTest(c) 的 tStatistic 小于 0、pValue 大于等于 0 且小于 1e-6（本机实测在 1e-11 量级）、置信区间上界小于 0 且下界小于上界，整条区间都在 0 以下；反向 c.welchTest(a) 的 tStatistic 大于 0、双向 t 值之和绝对值小于 1e-9、自由度差小于 1e-9、p 值差小于 1e-12、反向置信区间下界大于 0。方向约定总结：cliffsD、cohensD、welchTest 的 tStatistic 与置信区间都按「this 相对参数实例」的方向计算（小的 a 对大 c 全负，反过来全正），ksTest 恒非负对称。比较两版本耗时分布时固定 baseline 与 candidate 角色，把 pValue（统计显著性）与 cliffsD、cohensD、KS 距离（效应幅度与占优方向）结合起来看，别只看单一 p 值下业务结论。

滑窗前两行 `sliding_surface_and_option_errors=true` 与 `sliding_seven_step_exact_matrix=true` 先钉死接口形状与精确矩阵。滑窗对象上 record、reset、snapshot 都是 function，但直接读 sh.count、sh.min、sh.max、sh.mean 全为 undefined；record 10 后调 sh.snapshot().count 才得到 1。构造选项四连测的异常 name 加 code JSON 精确对应：只传 chunks 2（缺切分模式）是 TypeError 配 ERR_INVALID_ARG_VALUE；chunks 0 配 recordsPerChunk 2 是 RangeError 配 ERR_OUT_OF_RANGE；chunks 1025 同样 RangeError 配 ERR_OUT_OF_RANGE；同时传 recordsPerChunk 2 与 chunkDuration 100 加 chunks 2 又是 TypeError 配 ERR_INVALID_ARG_VALUE。结论：recordsPerChunk 与 chunkDuration 必须恰好二选一，chunks 合法闭区间 1 到 1024（脚本实测 chunks 取 1 和 1024 均可构造且初始 snapshot count 为 0）。选项组合约束失败给的是值错误码 ERR_INVALID_ARG_VALUE 而非类型码。测试选按条数模式而不选按墙钟毫秒模式，正是为了让结果不依赖时钟、调度与睡眠精度。

最后 `sliding_closed_form_window_formula=true` 与 `sliding_snapshot_kept_and_reset_clears=true` 解释锯齿成因并给出闭式公式。recordsPerChunk 为 2、chunks 为 2 表示每 2 条封一块、最多保留 2 块，且当前未满的新块也计入 snapshot。依次记录 10、20、30、40、50、60、70，七步四元组 [count, min, max, mean] 精确为：[1,10,10,10]、[2,10,20,15]、[3,10,30,20]、[4,10,40,25]、[3,30,50,40]、[4,30,60,45]、[3,50,70,60]。第 5 条 50 到来时要开第 3 块，最老的 [10,20] 被整块淘汰而非只掉一个 10，窗口变为 [30,40,50]，count 从 4 跌回 3、min 从 10 跳到 30、mean 从 25 跳到整数 40；第 6 条填满当前块恢复 4 条，第 7 条再开块淘汰 [30,40] 又跌回 3。锯齿震荡使短窗口指标在块边界天然敏感，单点阈值告警易误报。通用闭式公式经脚本在 4 组块容量 rpc 与块数 chunks 组合（2/2、3/2、3/3、1/4）各记 20 个 10n 样本全部验证：第 n 条时保留完整块数为 min(floor((n-1)/rpc), chunks 减 1)，窗口样本总数 cnt 等于该完整块数乘 rpc 再加 ((n-1) % rpc) 加 1。窗口始终装最近 cnt 条连续样本，故 min 精确等于 10 乘 (n 减 cnt 加 1)、max 精确等于 10n、mean 与首尾均值偏差小于 1e-9；所有 n 下 cnt 不超过 chunks 乘 rpc，进入稳态（n 大于等于 (chunks 减 1) 乘 rpc 加 1）后不低于 (chunks 减 1) 乘 rpc 加 1。当 rpc 为 1 时每记一条就封一块，淘汰粒度缩到 1 条，cnt 变成平滑的 min(n, chunks) 不再锯齿回落——块容量与块大小选择的权衡直接由此决定。快照测试里记到 40 保存的 snapAt40 在继续记 50 至 80 后仍是 count 4、min 10、max 40，实时快照已是 count 4、min 50、max 80；sh.reset() 返回 undefined，新快照 count 0、min 回到 2 的 63 次方、max 0、mean 为 NaN，而历史快照 count 4 与 max 40 原样保留。

## 注意事项与适用边界

- 跨网络或 JSON 传输 export() 字节时可用 base64 编码，但接收端必须先解码回 Uint8Array 再调 importHistogram，直接传字符串必报参数类型错。
- 监控均值、分位或最大值时务必同步观察 exceeds 溢出计数；超出 highest 的慢请求不进入 count 也不推高 max，量程过窄会让长尾隐身。
- 实例 percentiles 是 Map 而 toJSON().percentiles 是普通对象，前者用 get 后者用属性下标；混用访问方式会静默拿到 undefined 而不报错。
- 滑窗按 recordsPerChunk 以整块为单位淘汰，count 和 mean 在块边界锯齿跳变；短窗口阈值告警应加平滑或调大块容量避免单点误判。

