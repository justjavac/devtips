---
title: Node.js perf_hooks 性能测量实测：mark/measure 边界、负 duration、detail 不继承与 PerformanceObserver
slug: node-perf-hooks-measure
summary: 实测 perf_hooks 打点计时、DOMException 错误与事件循环延迟统计。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-21'
publishedAt: '2026-11-21'
tags:
- nodejs
- perf-hooks
- performance
- benchmark
- profiling
---

写 Node.js 代码测一段函数耗时或事件循环卡顿，标准工具是内置 `node:perf_hooks`——但它的 `measure` 对不存在的标记名抛的是 `name` 为 `SyntaxError`、数字 `code` 为 `12` 的 DOMException；显式传 `{ start, end }` 时 `end < start` 允许得到负 duration；`measure` 也不会继承 `startMark` 的 `detail`（默认为 `null`），这些细节跟直觉差很远。

很多人测耗时第一反应是 `Date.now()` 前后相减——`Date.now()` 是墙上时钟，系统时间被 NTP 校时往回拨时算出来会出现负耗时；`performance.now()` 则是单调递增时钟，相对进程起点 `performance.timeOrigin` 计量，不受系统时钟跳变影响。进一步用 `performance.mark` 打点、`performance.measure` 量区间，再把统计交给 `PerformanceObserver` 异步订阅，就能避免在主流程里手动收集一堆数字对象。至于评估 Node 服务响应抖动，`monitorEventLoopDelay` 和 `performance.eventLoopUtilization()` 比肉眼猜「是不是 CPU 满了」靠谱得多——但实测发现 `monitorEventLoopDelay` 返回的对象上根本没有 `elapsed` 属性（读出来是 `undefined`），统计值的单位是**纳秒**而不是毫秒！

本文在 Node.js v26.13.1 上用纯本地内存与定时器离线实测了 `perf_hooks` 的这些接口。所有时间类断言只检查非负性、单调性、固定数值参数和字段存在性，不把波动的实时毫秒数写进输出，保证每次运行在干净沙盒中结果完全一致。

**一句话总结**：`performance.now()` 单调不受校时影响；`measure` 找不到起点标记抛 `name='SyntaxError'`、`code=12` 的 `DOMException`（别按字符串 `ERR_*` 去匹配 `e.code`）；`measure` 的 `detail` 不继承标记的 detail（省略时为 `null`）；`monitorEventLoopDelay` 的统计值单位是纳秒且没有 `elapsed` 属性。

## 操作与核心参数

下面是一个生产可用的性能打点与异步收集封装：用 `performance.mark/measure` 测函数耗时、用 `PerformanceObserver` 统一消费指标并定期清理全局时间线条目，避免内存缓慢增长：

```javascript
import { performance, PerformanceObserver, monitorEventLoopDelay } from 'node:perf_hooks';

// 1. 高精度单调时钟：测单次函数耗时最简单可靠的方式就是 performance.now() 差值
const t0 = performance.now();
// ... 执行被测同步代码 ...
const elapsedMs = performance.now() - t0; // 单位毫秒（可带小数），单调非负，不受系统改时间影响

// 2. 推荐：mark + measure + PerformanceObserver 异步消费（业务代码只管打点，不直接处理统计对象）
const metrics = [];
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    // entryType: 'mark' 或 'measure'；单位毫秒
    metrics.push({ name: entry.name, type: entry.entryType, durationMs: entry.duration, startMs: entry.startTime, detail: entry.detail });
  }
});
observer.observe({ entryTypes: ['mark', 'measure'] }); // 订阅新的 mark 和 measure

export async function measureAsync(name, fn, detail) {
  const startMark = `${name}:start:${performance.now()}`; // 并发生成唯一标记名防同名覆盖混淆（简单场景也可固定名配合 clearMarks）
  performance.mark(startMark, { detail });
  try {
    return await fn();
  } finally {
    // 显式给 measure 传 detail！实测 measure 不会继承 startMark 的 detail（省略时 entry.detail 为 null）
    const m = performance.measure(name, { start: startMark, detail: detail ?? null });
    // 及时清理中间标记防止 performance 时间线条目无限堆积
    performance.clearMarks(startMark);
    // 想主动移除已消费的 measure 条目可调用 clearMeasures(name) 或 clearMeasures()（按业务留存策略决定）
  }
}

// 3. 必须知道的错误处理细节：
//    measure 引用了不存在的标记名时，抛的是 DOMException：name === 'SyntaxError'，code === 12（数字，不是字符串 ERR_xxx）！
try {
  performance.measure('bad', 'never-marked-name');
} catch (err) {
  if (err.name === 'SyntaxError') {
    // 起点或终点 mark 不存在：在这里捕获处理，不要用 err.code === 'ERR_...' 判断
  } else {
    throw err;
  }
}

// 4. 清理全局性能条目（measure/mark 默认会留在全局缓冲区供 getEntriesByName 查询，长期运行需定期清理）：
// performance.clearMarks();    // 不传参数清空所有 mark；传具体名字只删对应名字
// performance.clearMeasures(); // 不传参数清空所有 measure

// 5. 事件循环延迟直方图（评估服务卡顿）：
const eld = monitorEventLoopDelay({ resolution: 20 }); // resolution 单位毫秒，采样间隔
eld.enable();
// 运行一段时间后读取（统计值单位是【纳秒】，换算毫秒需除以 1e6）：
// const meanMs = eld.mean / 1e6, p99Ms = eld.percentile(99) / 1e6;
// 注意：eld 没有 elapsed 属性（读出来 undefined）！读完一批后调 eld.reset() 清零重新累计，停止监控调 eld.disable()：
eld.disable();
eld.reset();

// 6. 事件循环利用率（0 到 1 之间的比率）：
const elu = performance.eventLoopUtilization();
// elu.utilization: 非空闲利用率；elu.idle 与 elu.active 单位毫秒

// 用完关闭 observer 释放监听：
// observer.disconnect();
```

| 接口 / 调用形式 | 行为规则与返回值 | 本机实测结果 |
|---|---|---|
| `performance.now()` 与 `timeOrigin` | `now()` 返回相对 `timeOrigin` 的单调递增毫秒数（可带小数）；`timeOrigin` 为进程时间原点对应的 epoch 毫秒数，两者相加约等于墙上 `Date.now()` | `timeOrigin` 为正有限数、`now()` 单调非减为 `true`；`timeOrigin + now()` 与 `Date.now()` 差值在 10 秒容差内为 `true`（不打印动态数值） |
| `performance.mark(name, { detail })` | 在全局性能时间线上记一个 `entryType` 为 `mark` 的条目，`startTime` 为当前 `now()`，可通过 `getEntriesByName(name, 'mark')` 按类型过滤取出 | 标记 `step-a` 查询返回长度 1 的数组，`entryType` 为 `'mark'`、`name` 精确为 `'step-a'` |
| `performance.measure(name, startMark, endMark)` 与错误 | 测量两个已存在标记之间的区间，生成 `entryType` 为 `measure` 条目；起点或终点标记不存在时抛 `DOMException` | 正常两点测量 `duration >= 0`；引用不存在的起点标记抛出 `constructor` 为 `DOMException`、`name` 为 `SyntaxError`、数字 `code` 为 `12` 的错误 |
| `measure` 数值 `options` 形式 | 支持 `{ start, duration }` 或 `{ start, end }` 显式数值参数；只给 `start` 或只给标记名时不给 `end` 则测到当前时刻；显式 `end < start` 不抛错而是产生负 `duration` | `{ start: 200, end: 100 }` 实测产生 `duration` 精确值 `-100`；`{ start: 50, duration: 25 }` 产生 `startTime === 50` 且 `duration === 25`；只传起点标记名时 `duration >= 0` |
| `detail` 字段与继承规则 | `mark` 与 `measure` 都支持 `detail` 自定义负载并挂在返回条目的 `.detail` 上；但 `measure` 未显式给 `detail` 时**不继承**起点标记的 `detail`，默认为 `null` | 显式传 `detail` 时对象字段 `tag`、`n` 完整保留；从带 `detail: 'src-detail'` 的标记创建 `measure` 而不传 `detail` 时，条目 `detail` 实测值为 `NULL`（即 `null`） |
| `PerformanceObserver` 订阅 | 支持 `observe({ entryTypes: [...] })` 订阅多类或 `observe({ type: 'mark' })` 订阅单类；回调参数 `list.getEntries()` 返回该批条目数组；`disconnect()` 停止订阅 | `entryTypes: ['mark','measure']` 同时收到标记与测量条目并正常断开；`type: 'mark'` 收到的条目全部为 `mark` 类型 |

## 实战场景：排查 Node 服务间歇性响应变慢——函数耗时打点与事件循环延迟一起抓


线上 Node 服务出现一个接口偶尔从 5ms 变成 80ms，你第一反应往往是「数据库慢了」或者「网络抖了」，于是加了一堆 `console.time` / `console.timeEnd` 在日志里捞数字。问题有三个：一是 `console.timeEnd` 每次直接往终端/日志流同步或异步写字符串，高并发下输出量很大；二是只看业务函数耗时看不出来「是不是进程里的其他回调把事件循环堵住了」——业务代码本身只跑了 2ms，但它排在事件循环队列里等了 60ms 才被调度执行，从外部看延迟一样暴涨！

`perf_hooks` 的组合拳正好同时看这两层：
1. **业务步骤耗时**：用 `performance.mark` / `performance.measure` 打点，用 `PerformanceObserver` 在异步回调里批量收走 `measure` 条目写入你自己的指标缓冲（比如聚合成每分钟直方图或上报 APM），不需要每跑一次就立刻 `console.log`。
2. **事件循环卡顿与饱和度**：开启 `monitorEventLoopDelay({ resolution: 20 })` 观察事件循环延迟的 P99（第 99 百分位），再配 `performance.eventLoopUtilization()` 看事件循环利用率——如果业务函数自身 `duration` 很短但 `eventLoopUtilization.utilization` 接近 1 且 `percentile(99)` 换算成毫秒后飙高，说明是进程内同步 CPU 任务（JSON 大对象序列化、正则回溯、压缩计算）把事件循环堵死了；反过来如果事件循环很空闲但接口耗时高，瓶颈多半在下游 I/O。

另外调试时打印条目前建议像本机脚本这样只提取结构化字段或做布尔检查，避免把每次变化的浮点毫秒数硬编码进测试快照——耗时断言应该断「范围、单调性、相对关系」，不断「精确等于某毫秒数」。

下面基础脚本演示了打点、查询、清理与异步观察者的完整生命周期。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { performance, PerformanceObserver } from 'node:perf_hooks';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// 1. timeOrigin is positive finite and performance.now() monotonic non-decreasing:
const t1 = performance.now();
let acc = 0;
for (let i = 0; i < 200000; i++) acc += i;
const t2 = performance.now();
out('time_origin_is_positive_finite_number_and_now_is_monotonic_non_decreasing',
  Number.isFinite(performance.timeOrigin) && performance.timeOrigin > 0 && t2 >= t1 && Number.isFinite(t2) && acc > 0);

// 2. performance.mark creates mark entries and getEntriesByName filters:
performance.mark('step-a');
performance.mark('step-b');
const marksA = performance.getEntriesByName('step-a', 'mark');
out('performance_mark_creates_entry_with_entryType_mark_and_exact_name_and_getEntriesByName_filters',
  marksA.length === 1 && marksA[0].entryType === 'mark' && marksA[0].name === 'step-a' && typeof marksA[0].startTime === 'number');

// 3. performance.measure between marks:
performance.measure('span-ab', 'step-a', 'step-b');
const meas = performance.getEntriesByName('span-ab', 'measure');
out('performance_measure_between_marks_creates_measure_entry_with_nonnegative_duration_and_startTime',
  meas.length === 1 && meas[0].entryType === 'measure' && meas[0].duration >= 0 && meas[0].name === 'span-ab');

// 4. measure with unknown startMark error code/name:
try {
  performance.measure('bad-span', 'no-such-mark-xyz-123');
  out('measure_with_nonexistent_start_mark_throws_DOMException_SyntaxError_name_and_code_12_bool', false);
} catch (e) {
  out('measure_with_nonexistent_start_mark_throws_DOMException_SyntaxError_name_and_code_12_bool',
    e.constructor.name === 'DOMException' && e.name === 'SyntaxError' && e.code === 12);
}

// 5. Explicit numeric options start/end allow negative duration:
const negEntry = performance.measure('neg-span', { start: 200, end: 100 });
out('performance_measure_explicit_options_start_200_end_100_yields_exact_duration_value', negEntry.duration);

// 6. detail payload roundtrip:
performance.mark('detail-mark', { detail: { tag: 'hello-detail', n: 7 } });
performance.measure('detail-meas', { detail: { tag: 'meas-detail' } });
const dm = performance.getEntriesByName('detail-mark', 'mark')[0];
const dmeas = performance.getEntriesByName('detail-meas', 'measure')[0];
out('performance_entries_preserve_custom_detail_object_fields_exactly',
  dm.detail && dm.detail.tag === 'hello-detail' && dm.detail.n === 7 && dmeas.detail && dmeas.detail.tag === 'meas-detail');

// 7. clearMarks specific vs clearMeasures all:
performance.clearMarks('step-a');
out('clearMarks_specific_name_removes_step_a_but_leaves_step_b_and_other_marks_intact',
  performance.getEntriesByName('step-a', 'mark').length === 0 && performance.getEntriesByName('step-b', 'mark').length === 1);
performance.clearMeasures();
out('clearMeasures_empties_all_measure_entries_while_marks_remain_untouched',
  performance.getEntriesByType('measure').length === 0 && performance.getEntriesByType('mark').length >= 2);

// 8. Node has no navigation entry by default; getEntries returns non-empty array:
out('node_performance_getEntriesByType_navigation_is_empty_and_getEntries_returns_array',
  performance.getEntriesByType('navigation').length === 0 && Array.isArray(performance.getEntries()) && performance.getEntries().length > 0);

// 9. timeOrigin + now approximates Date.now within 10s tolerance (no dynamic number printed):
const wallDiff = Math.abs((performance.timeOrigin + performance.now()) - Date.now());
out('timeOrigin_plus_now_tracks_epoch_Date_now_within_10_seconds_tolerance_bool', wallDiff < 10000);

// 10. PerformanceObserver receives new mark and measure entries asynchronously:
await new Promise((resolve, reject) => {
  const seen = [];
  const timer = setTimeout(() => { obs.disconnect(); reject(new Error('observer callback timeout')); }, 3000);
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) seen.push(e.name);
    if (seen.includes('async-mark') && seen.includes('async-meas')) {
      clearTimeout(timer);
      obs.disconnect();
      out('PerformanceObserver_with_entryTypes_receives_mark_and_measure_entries_and_disconnects_cleanly', true);
      resolve();
    }
  });
  obs.observe({ entryTypes: ['mark', 'measure'] });
  performance.mark('async-mark');
  performance.measure('async-meas', { start: 10, duration: 5 });
});

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
time_origin_is_positive_finite_number_and_now_is_monotonic_non_decreasing=true
performance_mark_creates_entry_with_entryType_mark_and_exact_name_and_getEntriesByName_filters=true
performance_measure_between_marks_creates_measure_entry_with_nonnegative_duration_and_startTime=true
measure_with_nonexistent_start_mark_throws_DOMException_SyntaxError_name_and_code_12_bool=true
performance_measure_explicit_options_start_200_end_100_yields_exact_duration_value=-100
performance_entries_preserve_custom_detail_object_fields_exactly=true
clearMarks_specific_name_removes_step_a_but_leaves_step_b_and_other_marks_intact=true
clearMeasures_empties_all_measure_entries_while_marks_remain_untouched=true
node_performance_getEntriesByType_navigation_is_empty_and_getEntries_returns_array=true
timeOrigin_plus_now_tracks_epoch_Date_now_within_10_seconds_tolerance_bool=true
PerformanceObserver_with_entryTypes_receives_mark_and_measure_entries_and_disconnects_cleanly=true
```

![Node.js perf_hooks 性能测量实测：mark/measure 边界、负 duration、detail 不继承与 PerformanceObserver 终端实测输出截图](/images/node-perf-hooks-measure-output.png)


基础输出 11 行全部为 `true` 或干净的固定数值（`-100`），没有任何波动的实时时间数字：

前 3 行是计时基准与基本打点：`time_origin_is_positive_finite_number_and_now_is_monotonic_non_decreasing=true` 确认单调时钟性质以及 `timeOrigin` 的合法性；`performance_mark_creates_entry_with_entryType_mark_and_exact_name_and_getEntriesByName_filters=true` 与 `performance_measure_between_marks_creates_measure_entry_with_nonnegative_duration_and_startTime=true` 确认 `mark` 与 `measure` 条目的 `entryType`、`name` 字段和查询过滤都符合标准，两点间测量的 `duration` 非负。

第 4 行是最重要的异常排障提醒：`measure_with_nonexistent_start_mark_throws_DOMException_SyntaxError_name_and_code_12_bool=true`——在 Node v26.13.1 里，`measure` 找不到起点标记抛的是 **DOMException**，其 `name` 属性是 `'SyntaxError'`，而遗留的 `code` 属性是**数字 `12`**！所以如果你在 `catch` 里写 `if (err.code === 'ERR_INVALID_ARG_VALUE')` 或 `typeof err.code === 'string'` 来判断这类错误，会完全漏掉它——应该判断 `err.name === 'SyntaxError'`（或用消息内容辅助定位）。

第 5 行 `performance_measure_explicit_options_start_200_end_100_yields_exact_duration_value=-100` 给出实测精确值 `-100`：显式传数值选项 `{ start: 200, end: 100 }` 时，`measure` 不会替你做合理性拦截，直接按 `end - start` 算出负 duration `-100`！这意味着你自己计算选项时间戳时如果把顺序传反，会得到负耗时而不是报错。

第 6 行 `performance_entries_preserve_custom_detail_object_fields_exactly=true` 证明显式传入的 `detail` 对象能原样挂到性能条目上供 `PerformanceObserver` 读取（很适合放 traceId、请求标签等上下文元数据，方便异步消费端关联请求）。

第 7、8 行验证清理 API 的粒度：`clearMarks('step-a')` 只删名为 `step-a` 的标记而保留其他标记；`clearMeasures()` 不传参数清空全部 measure 但不动 mark。第 9 行 `node_performance_getEntriesByType_navigation_is_empty_and_getEntries_returns_array=true` 提醒从浏览器转来的开发者：**Node 里默认没有浏览器那种 `navigation` 性能条目**（`getEntriesByType('navigation')` 返回空数组），别照搬 Web Performance API 的导航计时示例。第 10 行确认 `timeOrigin + now()` 与墙上时间 `Date.now()` 同步一致。

第 11 行 `PerformanceObserver_with_entryTypes_receives_mark_and_measure_entries_and_disconnects_cleanly=true` 证明异步观察者能完整收到新产生的 mark 和 measure 并在 `disconnect()` 后干净释放，脚本正常退出。


## 常见报错与排查对照


使用 `perf_hooks` 时最常见的困惑是「抛错对象字段跟想的不一样」「测出来的值单位不对」或「内存条目越攒越多」。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 捕获 `performance.measure` 错误后判断 `err.code === 'ERR_INVALID_PERFORMANCE_MARK'` 永远不成立 | 该错误是 `DOMException`：`err.name` 为 `'SyntaxError'`，遗留数字 `err.code` 为 `12`（不是 Node 系统错误的 `ERR_*` 字符串 code） | 改用 `err.name === 'SyntaxError'` 识别未找到性能标记的错误；也可在 `measure` 前用 `performance.getEntriesByName(markName, 'mark').length > 0` 确认标记存在 |
| 测出来某段耗时是负数，怀疑机器时钟坏了 | 用了 `Date.now()` 遇到系统校时回拨，或在 `performance.measure` 里显式传了 `end < start` 的数值选项（本机实测 `start:200,end:100` 精确输出 `-100`） | 计时一律用 `performance.now()` 或 `performance.mark/measure` 的标记引用（不要自己算时间戳传给数值 options）；检查显式 `options` 里 `start` 与 `end` 的传参顺序 |
| 给 `performance.mark(name, { detail: {...} })` 附带了上下文对象，然后在对应的 `measure` 条目上读 `entry.detail` 拿到 `null` | `measure` 的 `detail` **不继承**起点标记的 `detail`，省略时默认为 `null`（本机实测字符串输出为 `NULL`） | 在 `performance.measure(name, { start: startMark, detail: myDetail })` 的 options 里显式再传一次 `detail` 对象 |
| 读取 `monitorEventLoopDelay()` 直方图的 `h.elapsed` 打印出来是 `undefined`，或者把 `h.mean` 当毫秒显示大得离谱 | 该直方图对象没有 `elapsed` 属性（本机实测 `'elapsed' in h` 为 false）；其 `mean`、`percentile(p)` 等统计值单位是**纳秒（ns）**而非毫秒 | 毫秒换算用 `h.mean / 1e6` 和 `h.percentile(99) / 1e6`；按窗口统计时每读取完一批调用一次 `h.reset()` 清零重计（`reset()` 返回 `undefined`） |
| 服务跑了几天后进程内存缓慢上涨，堆快照里大量 `PerformanceMark` / `PerformanceMeasure` 对象 | `mark()` / `measure()` 产生的条目默认保留在全局性能条目缓冲区供事后查询，从不清理会一直累积 | 在 `PerformanceObserver` 消费完条目后（或定期定时器中）调用 `performance.clearMarks()` 与 `performance.clearMeasures()` 清理已处理条目；`measure()` 后直接拿返回值对象做临时统计而不依赖全局缓冲区残留 |
| 从 Web 浏览器博客复制的代码里调用 `performance.getEntriesByType('navigation')[0].duration` 报 `Cannot read properties of undefined` | Node.js 默认性能时间线上没有浏览器的 `navigation` 类型条目（本机实测返回空数组） | 在 Node 中先自己 `mark` 再 `measure`；如果需要 HTTP 请求耗时，使用 `perf_hooks` 针对你的请求封装计时，或用 `http`/`fetch` 相关的 diagnostic_channel 诊断通道订阅网络指标 |

## 进阶实测：`measure` 参数组合、`detail` 精确默认值、同名条目多类型查询与 ELU/ELD 统计


进阶脚本补齐了 `measure` 各参数组合的细节：`{ start, duration }` 选项的精确映射、从带 `detail` 的标记建测量时 `detail` 的真实默认值（精确为 `null`）、同名 mark 与 measure 同时存在时 `getEntriesByName` 不带类型参数的返回行为、单 `type` 模式 `PerformanceObserver` 过滤效果、`clearMarks()` 无参清空全部标记，以及 `monitorEventLoopDelay` 和 `performance.eventLoopUtilization()` 的字段范围。


```javascript
import { performance, PerformanceObserver, monitorEventLoopDelay } from 'node:perf_hooks';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// 1. measure with only startMark measures from mark to now -> duration >= 0:
performance.mark('only-start');
const m1 = performance.measure('only-start-to-now', 'only-start');
out('measure_with_only_startMark_measures_until_now_and_duration_is_nonnegative',
  m1.entryType === 'measure' && m1.duration >= 0 && typeof m1.startTime === 'number');

// 2. measure with numeric options start+duration:
const m2 = performance.measure('start-plus-duration', { start: 50, duration: 25 });
out('measure_with_explicit_start_50_and_duration_25_sets_entry_startTime_and_duration_exact',
  m2.startTime === 50 && m2.duration === 25);

// 3. measure detail default when omitted (record exact string of detail value):
performance.mark('dm-source', { detail: 'src-detail' });
const m3 = performance.measure('dm-default-detail', { start: 'dm-source' });
const detailRepr = m3.detail === null ? 'NULL' : (typeof m3.detail === 'string' ? m3.detail : JSON.stringify(m3.detail));
out('measure_from_mark_without_explicit_detail_detail_value_string', detailRepr);

// 4. getEntriesByName without entryType returns both mark and measure sharing same name:
performance.mark('same-name');
performance.measure('same-name', { start: 1, duration: 2 });
const bothTypes = performance.getEntriesByName('same-name');
out('getEntriesByName_without_type_filter_returns_both_mark_and_measure_entries_sharing_name',
  bothTypes.length === 2 && new Set(bothTypes.map(e => e.entryType)).size === 2);

// 5. PerformanceObserver with type option receives only specified entryType:
let onlyMarks = false;
await new Promise((resolve, reject) => {
  const o = new PerformanceObserver((list, observer) => {
    const arr = list.getEntries();
    onlyMarks = arr.length > 0 && arr.every(e => e.entryType === 'mark') && typeof observer.disconnect === 'function';
    clearTimeout(timer);
    o.disconnect();
    resolve();
  });
  const timer = setTimeout(() => { o.disconnect(); reject(new Error('obs timeout')); }, 3000);
  o.observe({ type: 'mark', buffered: false });
  performance.mark('obs-new-mark-1');
});
out('PerformanceObserver_with_single_type_mark_receives_only_mark_entries_and_disconnects', onlyMarks);

// 6. clearMarks() with NO argument clears all marks; clearMeasures() clears measures:
performance.mark('m-to-clear');
performance.clearMarks();
out('clearMarks_called_with_no_arguments_clears_all_mark_entries_completely',
  performance.getEntriesByType('mark').length === 0);
performance.clearMeasures();
out('clearMeasures_clears_all_measure_entries_leaving_zero', performance.getEntriesByType('measure').length === 0);

// 7. monitorEventLoopDelay histogram enable/record/disable/reset:
const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();
await new Promise(r => setTimeout(r, 60));
h.disable();
const statsOk = !('elapsed' in h) && h.elapsed === undefined && Number.isFinite(h.mean) && h.mean > 0 && h.percentile(99) > 0;
const resetRet = h.reset();
out('monitorEventLoopDelay_has_no_elapsed_property_records_positive_ns_stats_and_reset_returns_undefined',
  statsOk && resetRet === undefined);

// 8. performance.eventLoopUtilization() fields in range:
const elu = performance.eventLoopUtilization();
out('performance_eventLoopUtilization_returns_idle_active_nonnegative_and_utilization_between_0_and_1',
  elu.idle >= 0 && elu.active >= 0 && elu.utilization >= 0 && elu.utilization <= 1);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
measure_with_only_startMark_measures_until_now_and_duration_is_nonnegative=true
measure_with_explicit_start_50_and_duration_25_sets_entry_startTime_and_duration_exact=true
measure_from_mark_without_explicit_detail_detail_value_string=NULL
getEntriesByName_without_type_filter_returns_both_mark_and_measure_entries_sharing_name=true
PerformanceObserver_with_single_type_mark_receives_only_mark_entries_and_disconnects=true
clearMarks_called_with_no_arguments_clears_all_mark_entries_completely=true
clearMeasures_clears_all_measure_entries_leaving_zero=true
monitorEventLoopDelay_has_no_elapsed_property_records_positive_ns_stats_and_reset_returns_undefined=true
performance_eventLoopUtilization_returns_idle_active_nonnegative_and_utilization_between_0_and_1=true
```


前两行把 `measure` 参数组合彻底说清：`measure_with_only_startMark_measures_until_now_and_duration_is_nonnegative=true`（只给起点标记名时自动测到当前时刻，`duration` 非负）；`measure_with_explicit_start_50_and_duration_25_sets_entry_startTime_and_duration_exact=true`（显式传 `{ start: 50, duration: 25 }` 时条目 `startTime` 精确等于 `50`、`duration` 精确等于 `25`——这里因为数值是你直接指定的常量，所以可以精确断言相等）。

第三行 `measure_from_mark_without_explicit_detail_detail_value_string=NULL` 是本篇的一个重要实测结论：脚本先建了一个 `detail` 为字符串 `'src-detail'` 的标记 `dm-source`，然后用 `performance.measure('dm-default-detail', { start: 'dm-source' })` 创建测量（不传 `detail`），结果条目的 `detail` 是 **`null`**（脚本把 `null` 转成了大写字符串 `NULL` 打印）——`measure` 不会把起点的 `detail` 顺手带过来，想关联元数据必须在 `measure` 里显式传。

第 4 行 `getEntriesByName_without_type_filter_returns_both_mark_and_measure_entries_sharing_name=true`：用同一个名字 `'same-name'` 分别调一次 `mark` 和一次 `measure` 后，不带第二个类型参数调用 `getEntriesByName('same-name')` 会返回**两条**不同类型的条目（`entryType` 集合大小为 2）！所以当你只想查 mark 时，最好带上第二参数 `'mark'`（如 `getEntriesByName(name, 'mark')`），否则同名 measure 也会混进来。第 5 行 `PerformanceObserver_with_single_type_mark_receives_only_mark_entries_and_disconnects=true` 则验证 `observe({ type: 'mark' })` 只回调 `mark` 条目。

第 6、7 行确认无参清理函数的作用域：`clearMarks()` 不传名字会把所有 mark 条目全部清掉（`getEntriesByType('mark').length === 0`），而 `clearMeasures()` 把 measure 也清到 0——生产代码清理时如果想只清某一组指标，把名字传给 `clearMeasures(name)` 更稳妥。

最后两行是事件循环健康度指标：`monitorEventLoopDelay_has_no_elapsed_property_records_positive_ns_stats_and_reset_returns_undefined=true` 实测确认直方图无 `elapsed` 属性（`undefined`）、运行约 60ms 后 `mean` 与 `percentile(99)` 为正的有限数值（纳秒级）、`reset()` 返回 `undefined`；`performance_eventLoopUtilization_returns_idle_active_nonnegative_and_utilization_between_0_and_1=true` 验证 `eventLoopUtilization()` 返回的 `idle`、`active` 非负且 `utilization` 落在 `[0, 1]` 区间内（它是无量纲比例，适合直接乘以 100 当百分比展示）。


## 注意事项与适用边界

- 不要用 `Date.now()` 做毫秒级以下的精细耗时基准：它不仅精度只有整毫秒，还会受系统时间手动修改或 NTP 回拨影响；统一用 `performance.now()` 或 `mark`/`measure`，其结果为单调时钟毫秒浮点值。
- `performance.mark`/`measure` 的同名条目会在时间线上累积多份（同名 mark 多次调用 `getEntriesByName` 会返回多条而不是覆盖成一条）；并发请求里如果用固定名字打 mark 再去查「最后一个」，容易串号——高并发追踪单个请求时建议用 `AsyncLocalStorage` 或在名称里加请求唯一后缀并在消费后及时清理。
- `monitorEventLoopDelay` 的 `percentile`/`mean`/`min`/`max` 单位都是纳秒，写监控看板时若误当毫秒展示会放大一百万倍；同理分辨率 `resolution` 参数单位才是毫秒，两者单位不同不要混淆。
- `PerformanceObserver` 回调是异步微任务/任务调度的，脚本同步末尾立刻检查数组可能还没收到刚打点的回调；结束时先等回调到达再 `observer.disconnect()`（本机脚本用 Promise 等齐目标条目后才结束，避免了漏收竞态）。

