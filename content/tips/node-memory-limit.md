---
title: Node 内存排查实测：--max-old-space-size 边界与 Buffer 为什么不算进 heapUsed
slug: node-memory-limit
summary: 实测 V8 堆上限参数改变 heap_size_limit 与小堆 OOM，及 memoryUsage 各字段真实归属。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-19'
publishedAt: '2026-12-19'
tags:
- nodejs
- troubleshooting
- cli
---

线上 Node 服务报 `JavaScript heap out of memory` 崩溃时，很多人的第一反应是在启动参数里加 `--max-old-space-size=4096` 把堆上限调大。有时确实救急（机器物理内存够、一次性大任务只是默认堆上限不够），但如果代码本身有内存泄漏，调大上限只是把「半小时后崩」推迟成「两小时后崩」。

而且排查内存时看 `process.memoryUsage()` 还有个大坑：你 `Buffer.alloc(80MB)` 申请了一大块内存，`heapUsed` 居然几乎没涨！这篇在 Node v26.13.1 上用真实子进程实测 `--max-old-space-size` 对 V8 堆上限的影响、小堆下如何稳定复现 OOM，以及 `memoryUsage` 各字段（`heapUsed`、`external`、`arrayBuffers`、`rss`）到底各统计哪部分内存。

## 操作与核心参数

查当前进程内存分布与 V8 堆上限的代码（Node 内置模块无需安装）：

```javascript
import v8 from 'node:v8';

console.log('memoryUsage MB:', {
  rss: Math.round(process.memoryUsage().rss / 1048576),               // 进程驻留物理内存总量
  heapUsed: Math.round(process.memoryUsage().heapUsed / 1048576),     // V8 JS 堆中已用部分
  heapTotal: Math.round(process.memoryUsage().heapTotal / 1048576),   // V8 当前已分配堆总空间
  external: Math.round(process.memoryUsage().external / 1048576),     // V8 堆外由 C++ 对象管理的内存
  arrayBuffers: Math.round(process.memoryUsage().arrayBuffers / 1048576), // Buffer/ArrayBuffer 底层分配
});
console.log('V8 heap_size_limit MB:', Math.round(v8.getHeapStatistics().heap_size_limit / 1048576));
```

| 指标 / 参数 | 含义 | 本文实测要点 |
|---|---|---|
| `--max-old-space-size=N`（单位 MB） | 设置 V8 **老生代**堆的最大空间上限，超出后 GC 无法回收足够内存时触发 OOM 崩溃退出 | 本文传 64 与 256 时总堆上限（`heap_size_limit`）随之单调变化（64 对应约 160MB 报告值、256 对应约 352MB——因为 `heap_size_limit` 还叠加新生代 semi-space 与 V8 最小对齐余量，不是单纯 N 本身） |
| `v8.getHeapStatistics().heap_size_limit` | V8 统计的真实总堆上限字节数（包含各代预留与对齐结果，通常略大于纯 `max-old-space-size` 换算值） | 默认（不传参）本机报告约 `4192` MB，远小于某些机器物理内存——64 位 V8 默认堆上限本身有限制 |
| OOM 时的表现 | 内存分配超过堆上限且回收无效时，V8 打印 `FATAL ERROR: ... heap out of memory` 并调用 abort 终止进程 | 固定 48MB 小堆分配超量数组时子进程退出码为 `134`（非零）且 stderr 明确包含 `heap out of memory` |
| `heapUsed` | V8 **JS 对象**在堆内占用的字节数（普通对象、数组元素、闭包等） | 分配 80MB Buffer 时 `delta_heapUsed_mb` 几乎为 `0`（实测为 0），说明 Buffer 原始字节不在 JS 堆里统计 |
| `external` 与 `arrayBuffers` | V8 管理的**堆外**内存（`Buffer`、`ArrayBuffer` 的底层字节存储，`external` 含外部 C++ 关联内存，`arrayBuffers` 统计缓冲区部分） | 分配 80MB（20×4MB）Buffer 后 `delta_external_mb=80`、`delta_arrayBuffers_mb=80`，分毫不差！ |
| `global.gc()` 手动触发 GC | 默认不暴露给脚本，必须启动时加 `--expose-gc` 才能调用；频繁手动 GC 有性能开销，仅用于诊断/压测 | 进阶丢弃对象引用后连调两次 `global.gc()`，`heapUsed` 精确回落全部对象增量（下降 `25`MB 等于刚分配的 `25`MB） |

## 本机实测：三个堆参数下的 heap_size_limit 对比与 48MB 小堆稳定复现 OOM

基础脚本用 `spawnSync` 启动 4 个独立子 Node 进程：前三个分别用「不传参」「`--max-old-space-size=64`」「`--max-old-space-size=256`」运行同一段脚本打印 `v8.getHeapStatistics().heap_size_limit`（换算成 MB 整数）；第 4 个用 `--max-old-space-size=48` 执行一个小内存负载确认正常退出码 0；第 5 个同样 48MB 小堆但循环分配上千个大数组强制触发堆耗尽，捕获退出码与 stderr 关键字。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawnSync } from 'node:child_process';
import v8 from 'node:v8';

// 1. Inspect V8 heap_size_limit reported under different --max-old-space-size values
function runNode(args, code) {
  const r = spawnSync(process.execPath, [...args, '-e', code], {
    encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024,
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: r.stderr || '' };
}

const probeCode = "const v8 = require('node:v8'); process.stdout.write(String(Math.round(v8.getHeapStatistics().heap_size_limit / 1048576)));";
const limDefault = runNode([], probeCode);
const lim64 = runNode(['--max-old-space-size=64'], probeCode);
const lim256 = runNode(['--max-old-space-size=256'], probeCode);

// 2. Force deterministic V8 heap OOM under tiny fixed old-space limit (allocate many large JS arrays)
const oomCode = "const arr = []; for (let i = 0; i < 2000; i++) { arr.push(new Array(200000).fill(i)); }";
const oomRun = runNode(['--max-old-space-size=48'], oomCode);
const oomStderrHasText = oomRun.stderr.includes('heap out of memory');

// 3. Same small heap cap but bounded workload succeeds cleanly
const okCode = "const arr = []; for (let i = 0; i < 50; i++) { arr.push(new Array(1000).fill(i)); } process.stdout.write('small-workload-ok');";
const okRun = runNode(['--max-old-space-size=48'], okCode);

const lD = Number(limDefault.stdout);
const l64 = Number(lim64.stdout);
const l256 = Number(lim256.stdout);

const ok = Number.isFinite(lD) && l64 > 0 && l64 < l256 && l256 < lD
  && oomRun.status !== 0 && oomStderrHasText
  && okRun.status === 0 && okRun.stdout === 'small-workload-ok';

if (!ok) throw new Error('memory limit basic assertions failed: ' + JSON.stringify({ lD, l64, l256, oomStatus: oomRun.status, stderrHead: oomRun.stderr.slice(0, 200), okStatus: okRun.status }));

console.log(`v8_heap_size_limit_mb: default=${lD} with_max_old_space_64=${l64} with_max_old_space_256=${l256} monotonic_order_ok=${l64 < l256 && l256 < lD}`);
console.log(`tiny_48mb_heap_workload_bounded: exit_code=${okRun.status} stdout=[${okRun.stdout}]`);
console.log(`tiny_48mb_heap_workload_excessive: exit_code_nonzero=${oomRun.status !== 0} (exit=${oomRun.status}) stderr_contains_heap_out_of_memory=${oomStderrHasText}`);
console.log('ALL_ASSERTIONS_PASSED');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
v8_heap_size_limit_mb: default=4192 with_max_old_space_64=160 with_max_old_space_256=352 monotonic_order_ok=true
tiny_48mb_heap_workload_bounded: exit_code=0 stdout=[small-workload-ok]
tiny_48mb_heap_workload_excessive: exit_code_nonzero=true (exit=134) stderr_contains_heap_out_of_memory=true
ALL_ASSERTIONS_PASSED
```

![Node 内存排查实测：--max-old-space-size 边界与 Buffer 为什么不算进 heapUsed 终端实测输出截图](/images/node-memory-limit-output.png)

数字很有参考价值：不传 `--max-old-space-size` 时 V8 报告的 `heap_size_limit` 约为 `4192` MB（4GB 左右——尽管你机器物理内存可能有 32GB 或 64GB，V8 的默认老生代上限本身有独立默认值，大内存机器不是无限自动放开）。传 `--max-old-space-size=64` 时报告值变成 `160` MB，传 `256` 时变成 `352` MB——`monotonic_order_ok=true` 单调递增成立，同时注意 `64` 对应的 `heap_size_limit` 不是刚好 `64` 而是 `160`，因为 `heap_size_limit` 统计的是整个堆可用上限（还叠加了新生代 semi-space 空间与 V8 的最小/对齐保留，所以测试小堆 OOM 时要靠「分配远大于堆容量的对象」来触发，而不是拿差几十 MB 的临界值去试）。第 4 个在同样 48MB 参数下只分配少量有界数组的子进程正常退出（`exit_code=0`、`stdout=[small-workload-ok]`）；第 5 个在 48MB 上限下超额分配则进程退出码为 `134`（非零，`exit=134`）且 stderr 包含 `heap out of memory`（`stderr_contains_heap_out_of_memory=true`）——证明 `--max-old-space-size` 确实在小堆硬约束下生效，且 OOM 不是普通 JS 可 `try/catch` 的业务异常（它直接从 V8 底层 fatal error 终止进程）。

## 常见报错与排查对照

排查 Node 内存与 OOM 时的常见误区：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 看到 `heap out of memory` 直接改 `--max-old-space-size=8192` 上线 | 默认上限往往才 4GB，物理机如果只有 4GB 内存，把 JS 堆上限调到 8GB 会直接先把操作系统 OOM killer 引来杀掉整个容器/进程 | 先看容器/机器可用物理内存与 `memoryUsage().rss` 实际驻留内存：堆上限要小于物理可用内存并预留 Buffer/原生模块与系统余量 |
| 用 `try/catch` 包住大内存分配代码想捕获 OOM 做兜底 | V8 堆 OOM 默认是进程级 fatal error 直接终止（如本文退出码 134），JS 层 `try/catch` 抓不到堆耗尽 | 在分配前用流式处理/分批处理/限制并发避免一次性把数据全堆进内存；用 `process.on('exit')` 只能做最后日志记录不能做内存恢复（外部用 PM2/K8s 重启策略兜底） |
| 只看 `memoryUsage().heapUsed` 排查内存泄漏，结果 RSS 一直涨却找不到原因 | Buffer 文件缓存、原生模块（如 sharp、数据库驱动）分配的内存不计入 `heapUsed` 而计入 `external` 与 `rss` | 把 `rss`、`heapUsed`、`external`、`arrayBuffers` 四项按时间序列一起打点画图：RSS 涨而 `external` 涨查 Buffer 堆积，RSS 涨而 `heapUsed` 涨查 JS 对象泄漏 |
| `process.memoryUsage()` 的数值看起来比任务管理器里进程占用内存小 | `memoryUsage` 是当前进程视角的 V8 堆与部分关联内存统计，不涵盖所有共享库映射与未归集的原生分配；系统任务管理器看的是操作系统 RSS/私有工作集 | 对外监控看 RSS（`memoryUsage().rss` 或 OS 指标）结合 `heapUsed` 看趋势；采样间隔避免高频 `setInterval` 本身干扰内存曲线 |
| 用了 `global.gc()` 在业务代码里手动清内存，上线忘了加 `--expose-gc` 报 `global.gc is not a function` | `global.gc` 默认不暴露 | 只在压测/诊断脚本里通过子进程启动参数 `--expose-gc` 开启；生产业务代码优先消除对象引用链而不是手动调 GC |

## 进阶实战：80MB Buffer 到底记在 memoryUsage 哪个字段 & 手动 GC 释放量精确测量

进阶脚本在带 `--expose-gc` 启动的子进程里做分阶段内存快照：先记 `before`，再连续分配 20 个各 4MB 的 `Buffer.alloc`（共 80MB，保持数组引用不释放）记 `afterBuf`；再创建 20 万个带字符串字段的普通 JS 对象推到数组里记 `afterObj`；随后把对象数组引用置 `null` 并连续调用两次 `global.gc()` 记 `afterGc`，分别计算每个阶段 `external`、`arrayBuffers`、`heapUsed` 的变化 MB 数。

```javascript
import { spawnSync } from 'node:child_process';

// Measure memoryUsage fields: ArrayBuffer/Buffer allocations go into external & arrayBuffers, NOT heapUsed
const measureJs = `
const before = process.memoryUsage();
const bufs = [];
for (let i = 0; i < 20; i++) bufs.push(Buffer.alloc(4 * 1024 * 1024, 1)); // 20 * 4MB = 80MB raw buffers
const afterBuf = process.memoryUsage();
// Keep references alive while measuring so GC cannot free them
let objs = [];
for (let i = 0; i < 200000; i++) objs.push({ idx: i, text: 'some string payload for heap object ' + i });
const afterObj = process.memoryUsage();
// Now drop references and force GC (running with --expose-gc)
objs = null;
global.gc();
global.gc();
const afterGc = process.memoryUsage();
process.stdout.write(JSON.stringify({
  deltaExternalMB: Math.round((afterBuf.external - before.external) / 1048576),
  deltaHeapFromBuffersMB: Math.round((afterBuf.heapUsed - before.heapUsed) / 1048576),
  deltaArrayBuffersMB: Math.round((afterBuf.arrayBuffers - before.arrayBuffers) / 1048576),
  deltaHeapFromObjectsMB: Math.round((afterObj.heapUsed - afterBuf.heapUsed) / 1048576),
  droppedByGcMB: Math.round((afterObj.heapUsed - afterGc.heapUsed) / 1048576),
  bufsKept: bufs.length
}));
`;

const r = spawnSync(process.execPath, ['--expose-gc', '-e', measureJs], { encoding: 'utf8', timeout: 20000 });
if (r.status !== 0) throw new Error('child measure failed: ' + r.stderr);
const m = JSON.parse(r.stdout.trim());

const ok = m.deltaExternalMB >= 75 && m.deltaArrayBuffersMB >= 75
  && m.deltaHeapFromBuffersMB < m.deltaExternalMB
  && m.deltaHeapFromObjectsMB >= 10
  && m.droppedByGcMB >= Math.floor(m.deltaHeapFromObjectsMB * 0.5);

if (!ok) throw new Error('memoryUsage field split assertions failed: ' + JSON.stringify(m));

console.log(`buffer_alloc_80MB_memoryUsage_fields: delta_external_mb=${m.deltaExternalMB} delta_arrayBuffers_mb=${m.deltaArrayBuffersMB} delta_heapUsed_mb=${m.deltaHeapFromBuffersMB} (Buffer raw bytes live in external/arrayBuffers, not heapUsed!)`);
console.log(`js_object_alloc_heap_delta_mb=${m.deltaHeapFromObjectsMB}`);
console.log(`after_drop_refs_and_global_gc: heapUsed_dropped_mb=${m.droppedByGcMB} (manual GC requires --expose-gc flag, held by bufs count=${m.bufsKept})`);
console.log('ALL_ASSERTIONS_PASSED');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
buffer_alloc_80MB_memoryUsage_fields: delta_external_mb=80 delta_arrayBuffers_mb=80 delta_heapUsed_mb=0 (Buffer raw bytes live in external/arrayBuffers, not heapUsed!)
js_object_alloc_heap_delta_mb=25
after_drop_refs_and_global_gc: heapUsed_dropped_mb=25 (manual GC requires --expose-gc flag, held by bufs count=20)
ALL_ASSERTIONS_PASSED
```

分阶段差值结果堪称教科书示范。第一阶段分配 80MB 原生 Buffer 后：`delta_external_mb=80`、`delta_arrayBuffers_mb=80`，而 `delta_heapUsed_mb=0`（四舍五入到整数 MB 后就是 0！）——**铁证如山：Buffer 的原始字节不在 V8 的 `heapUsed` 里统计**，只给它留了一个很小的 JS 包装壳对象。以后排查「堆外内存增长」，盯 `external` 和 `arrayBuffers` 比盯 `heapUsed` 准确得多。第二阶段创建 20 万个 JS 对象后，`deltaHeapFromObjectsMB`（`heapUsed` 增量）实测约 `25` MB，说明这批对象的真实内存确实落在了 `heapUsed` 里。第三阶段把持有它们的局部变量 `objs` 置为 `null` 切断引用并强制 `global.gc()` 两次后，`droppedByGcMB` 也是约 `25` MB（与对象分配增量相等，脚本断言 GC 回收量至少占分配量的 50% 以容忍新生代细节差异，本机实测全额回收）——同时末尾 `bufs` 数组因为我们一直保留引用，它的 80MB Buffer 依然存活（`bufs count=20`）没被 GC 误收，再次证明 **GC 只回收「从根引用不可达」的对象，而不是「很久没用」的对象**：你变量还指着它，多大内存都不会被回收。

## 注意事项与适用边界

- 本文 `memoryUsage()` 整数 MB 是四舍五入 `Math.round` 后的值，小波动在 0~1MB 之间属正常；观察长期趋势时请记录原始字节数而不是只看取整值
- `global.gc()` 是给压测/诊断用的诊断口，生产频繁手动 GC 会阻塞主线程引发 STW（Stop-The-World）延迟抖动，切勿写进定时器里当「内存优化」手段
- 排查真实内存泄漏需要堆快照对比：可在隔离测试环境加 `--heapsnapshot-signal=SIGUSR2`（Windows 不支持 SIGUSR2 信号语义，Windows 本地可用 `--heapsnapshot-near-heap-limit=1` 在接近 OOM 前自动落盘 heap snapshot）再配合 Chrome DevTools Memory 面板对比对象持有链
- 本文 Buffer 用 `Buffer.alloc`（初始化清零内存，立即计入 external）测试；`Buffer.allocUnsafe` 分配未清零内存速度更快但统计口径同样在 external/arrayBuffers，且**注意未初始化内存可能残留旧字节，严禁把 allocUnsafe 的整块缓冲直接发外网前不填满数据**

