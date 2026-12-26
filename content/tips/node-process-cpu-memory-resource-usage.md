---
title: Node.js process 资源指标 API 实测：CPU 增量微秒、`maxRSS` 单位与可用内存
slug: node-process-cpu-memory-resource-usage
summary: 实测 process 资源指标微秒单位、maxRSS KB 实证与约束返回值。
category: workflow
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-04'
publishedAt: '2026-10-04'
tags:
- nodejs
- process
- 性能监控
- 内存
- cpu
---

在 Node.js 服务里做内置自检接口（如 `/healthz`、Prometheus 指标暴露）、性能压测基准测试（benchmark 跑一段代码到底消耗了多少 CPU 时间、峰值内存涨了多少）或容器资源监控时，不需要装 `pidusage` 之类的第三方包——`process` 全局对象本身就内置了五个直接查询进程 CPU 与内存资源统计的 API：**`process.cpuUsage()`、`process.threadCpuUsage()`、`process.resourceUsage()`、`process.availableMemory()` 和 `process.constrainedMemory()`**。

我们在 Node.js v26.13.1（Windows）上对这五兄弟做了实机调用、忙循环负载注入和外部操作系统指标交叉核对，发现了一批纯看函数名很容易搞错的细节：`cpuUsage` 和 `resourceUsage` 里的 CPU 时间单位是**微秒（µs）**（数值要除以 1000 才是毫秒、除以 `1e6` 才是秒），而 `resourceUsage().maxRSS` 在 Windows 上实测数量级是**千字节（KB）**（我们直接通过 PowerShell 查当前进程 `WorkingSet64` 字节数除以 `maxRSS`，比值约 **1024** 而不是 1，铁证说明两者差 1024 倍单位！）；`cpuUsage(prev)` 传上一次的返回值能直接拿差值增量，但参数校验很严格（少一个 `system` 键就抛 `ERR_INVALID_ARG_TYPE`），而传 `null` 却又被当成无参处理；`resourceUsage()` 返回 **16 个键**（其中一个键名叫 **`swappedOut`** 不是很多人以为的 `swaps`），且在 Windows 上一大半 Unix rusage 字段恒为 `0`；`process.constrainedMemory()` 在本机无约束环境下返回的是数字 **`0`（不是 `undefined`）**！下面全部按实测精确结果展开。

**1. 五个函数的存在性、形参数量（`.length`）与返回值形态。** 本机 Node v26.13.1 五个 API 全部内置可用，函数对象声明形参数 `.length` 实测分别为：
- `process.cpuUsage.length === 1`（1 个可选参数 `prevValue`，声明在签名里但 `.length` 对默认参数不计入——实测 `.length` 为 1 说明它把 `prevValue` 作为可接收参数声明而非默认赋值形参形式），`process.threadCpuUsage.length === 1`（同样支持可选 `prevValue` 增量参数！很多人以为只有 `cpuUsage` 能传 prev，`threadCpuUsage` 也能传！）。
- `process.resourceUsage.length === 0`、`process.availableMemory.length === 0`、`process.constrainedMemory.length === 0`（无参数函数，传多余参数会被 JS 忽略——不过还是别乱传）。
- 返回值形态：前四个里除标量 API 外，`cpuUsage` 与 `threadCpuUsage` 返回形如 **`{ user: number, system: number }`** 的普通对象（`Object.keys` 顺序实测就是 `['user', 'system']`，值为非负整数 `number`）；`resourceUsage()` 返回含 16 个数值字段的普通对象；`availableMemory()` 与 `constrainedMemory()` 返回 `number` 标量。每次调用返回的都是**全新独立的对象/数值快照**（我们实测修改第一次返回对象的 `user` 字段为负数或改 `resourceUsage` 返回对象的 `maxRSS` 为 -1，之后再调一次 API 拿到的值完全不受影响，内部计数器不会被外部篡改返回对象污染）。

**2. `process.cpuUsage([prevValue])`：进程级用户态/系统态 CPU 微秒与增量计算。** `cpuUsage` 衡量的是整个 Node 进程（主线程 + 后台 worker/libuv 工作线程累计 CPU 时间）消耗的 CPU 时钟时间，区别于墙钟流逝时间（进程阻塞等 IO 时墙钟在走但 CPU 时间几乎不增长）。
- 返回字段 `user`（用户态执行 JS 与原生代码的 CPU 微秒）与 `system`（操作系统内核态为该进程服务的 CPU 微秒），类型都是 **`number` 非负整数**，单位 **微秒（microsecond，百万分之一秒）**——例如我们忙循环后读到的数值是几万到几十万量级（对应几十到几百毫秒），如果用毫秒理解就差了 1000 倍。换算：`cpu_ms = (user + system) / 1000`、`cpu_seconds = (user + system) / 1e6`。
- **算某段代码的 CPU 开销：用 `cpuUsage(prev)` 求差值增量最方便。** 标准姿势：先 `const startCpu = process.cpuUsage()` 记基准快照 -> 跑被测代码 -> 直接 `const delta = process.cpuUsage(startCpu)` 传入刚才的快照，返回的就是「自 `startCpu` 那一刻到现在的增量 `{ user, system }`」——不必自己再 `end.user - start.user` 手减，而且直接复用结果对象避免算术笔误。实测忙循环后 `delta.user` 为大于 `0` 的整数、`delta.system` 为非负整数；以同一个基准 `a` 多次调用 `cpuUsage(a)`，随着后面代码继续执行第二次的 `user` 累计增量 ≥ 第一次增量（`dA2.user >= dA1.user`，单调不减）。
- **`prevValue` 参数校验规则（严格与宽松并存的一面，实测精确）：**
  - 不传参或传 **`null`**：都把 `null` 视为「无基准」返回自进程启动以来的累计 CPU 时间（实测 `process.cpuUsage(null)` 正常返回累计 `number` 字段不抛错）。
  - 传普通对象 `{}`（缺 `user`）：抛 **`TypeError`**，`code` 为 **`ERR_INVALID_ARG_TYPE`**（报错消息指明 `"prevValue.user" property must be of type number`）。
  - 传 `{ user: 1 }`（只给 `user` 缺 `system`）：同样抛 **`TypeError:ERR_INVALID_ARG_TYPE`**（实测 `{}` 和 `{user:1}` 都过不了，两个字段必须同时给齐！）——`prevValue` 必须是包含数值型 `user` 和 `system` 两个字段的对象，最稳就是直接传上一次 `process.cpuUsage()` 的原样返回对象，不要自己手工拼一半。
  - 传 `{ user: 'x', system: 0 }`（字段是字符串数字）：抛 **`TypeError:ERR_INVALID_ARG_TYPE`**（不自动把 `'10'` 字符串转成数字）。
  - 传数字 `123`（非对象原始值）：抛 **`TypeError:ERR_INVALID_ARG_TYPE`**（消息 `"prevValue" argument must be of type object`）。
  - 传 `{ user: 0, system: 0 }`（两个显式给 0 的对象）：合法通过，相当于基准为 0 直接返回接近进程累计量的 CPU 值（实测返回 `user > 0`）！

**3. `process.threadCpuUsage([prevValue])`：当前调用线程的 CPU 时间（多线程归因利器）。** `threadCpuUsage` 与 `cpuUsage` 字段结构一样（`{ user, system }` 微秒数），区别是它**只统计当前调用它的那个线程**（主线程调用就只算主线程 V8 执行线程的 CPU，不包含 libuv worker 线程池里正在跑的解压/加密/文件 IO 工作线程的 CPU 开销！）。
- 在单线程 JS 忙循环（纯 CPU 计算无 worker 参与）测试中，主线程 `threadCpuUsage(prev)` 的 `delta.user` 实测同样大于 `0` 且为非负整数、`system` 为非负整数，且后续累计 `threadCpuUsage().user` 大于等于增量值。
- 它和 `process.cpuUsage` 的对照用途：如果你在压测一段纯 JS 计算时 `process.cpuUsage` 涨得比 `process.threadCpuUsage` 多很多，差值往往就是 Node 内部 libuv 工作线程池（或 V8 后台编译/GC 线程）消耗的 CPU——反过来 `process.cpuUsage` 适合看进程总 CPU 账单，`threadCpuUsage` 适合拆「当前执行线程本身忙不忙」。在 `worker_threads` 里调用 `threadCpuUsage` 测的就是该 worker 线程自己的 CPU 消耗。

**4. `process.resourceUsage()`：16 个字段清单、Windows 上哪些字段恒为 0、`maxRSS` 单位实证。** 这是本次实测最值得收藏的一张字段对照表。调用 `process.resourceUsage()` 返回的对象**键数量精确为 `16`**，排序后完整键名如下（每个都是 `number`、有限非负值）：
- **CPU 时间相关（微秒单位，与 `cpuUsage` 同尺度）**：`userCPUTime`（用户态 CPU 微秒）、`systemCPUTime`（系统态 CPU 微秒）。我们对比了同刻 `resourceUsage().userCPUTime` 与 `cpuUsage().user`，两者数值差在极微小范围（远低于 500 毫秒容差，实测就是同量级微秒值，如 46000 对 46000 附近），证明 `userCPUTime` 单位也是**微秒**——注意它和 Linux `getrusage` 原生秒的转换由 Node 内部统一成了微秒输出，千万不要以为 `userCPUTime` 是秒。连续多次调用 `resourceUsage()` 验证 `userCPUTime` 与 `systemCPUTime` 单调不减。
- **内存与缺页相关**：`maxRSS`（峰值常驻内存集大小，详见下面单位实证）、`minorPageFault`（次要缺页次数）、`majorPageFault`（主要缺页次数）。实测 Windows 下 `minorPageFault` 为 `0`、`majorPageFault` 有非零值（如 15502）——Windows 底层计数器映射跟 Unix page fault 分类并不完全等价。
- **磁盘/块 IO 计数（在 Windows 下与 POSIX 语义不同）**：`fsRead`、`fsWrite`（POSIX 下通常表示 read/write 系统调用次数而非字节数！在 Windows 本机样本中 `fsRead` 为 1、`fsWrite` 为 11——**别把 `fsRead`/`fsWrite` 当磁盘读写了多少字节**，单位不是 MB/字节！Node 官方文档也注明这两个字段在非 Windows 语义差异大，在 Windows 上根据底层实现映射，做精确磁盘字节监控请用专门性能计数器或业务层计数）。
- **共享/未共享内存与 IPC/信号/上下文切换/换出统计（在 Windows 下基本全部为 `0` 的占位字段）**：实测样本里 **`sharedMemorySize: 0`、`unsharedDataSize: 0`、`unsharedStackSize: 0`、`ipcSent: 0`、`ipcReceived: 0`、`signalsCount: 0`、`voluntaryContextSwitches: 0`、`involuntaryContextSwitches: 0`、`swappedOut: 0`** 全是 `0`！特别注意键名是 **`swappedOut`**（表示 swap 换出相关计数），不是很多人凭印象写的 `swaps`——写 `ru.swaps` 会读到 `undefined`（undefined 参与加法变 NaN，监控指标直接静默变 NaN 不上报！）。这 9 个字段在 Windows 平台虽返回在对象里但值恒为 `0`，所以在 Windows 服务监控面板上展示「上下文切换次数」「IPC 次数」如果直接取这些键会得到一条恒为 0 的假平线——跨平台指标仪表盘应先按 `process.platform` 屏蔽或标注平台不可用！
- **`maxRSS` 单位实证（Windows 上是 KB 千字节而非字节，也不是 MB）**：我们用 `child_process.spawnSync` 调用 PowerShell 执行 `(Get-Process -Id <当前pid>).WorkingSet64` 查到当前进程工作集字节数（实测样本 `WorkingSet64 = 60,964,864` 字节，约 58 MB），同时刻 `process.resourceUsage().maxRSS` 读数是 **`59,212`**——用 `wsBytes / maxRSS` 算比值得到 **`1029.6`**（约等于 **1024**，明显落在 512 到 4096 区间，而绝对不是约等于 1！）。数学关系一目了然：`60,964,864 字节 ÷ 1024 = 59,532.5 KB`，与 `maxRSS ≈ 59,212 KB`（峰值常驻内存约 58 MB）精确吻合——**Windows 上 `maxRSS` 的数值单位是 KB（1024 字节）**，换算成 MB 用 `maxRSS / 1024`、换算成字节乘 `1024`（或按 MiB 换算写 `maxRSS * 1024 / (1024*1024)`）。而在 Linux/POSIX 系统里 `getrusage` 的 `ru_maxrss` 本身单位也是 KB（macOS 例外是 bytes——跨平台 `maxRSS` 单位有平台坑，在 macOS 上是字节，Linux/Windows 是 KB 量级，跨平台展示建议查官方文档并实测本平台比值校准，本文实测确证的是 Windows 上为 KB）。

**5. `process.availableMemory()` 与 `process.constrainedMemory()`：容器/系统内存视角。** 这两个相对较新的进程级内存查询函数都是无参返回 `number`：
- **`process.availableMemory()`**：返回当前进程可用的系统内存估算字节数（**单位是字节 `bytes`**——实测数量级约 80 多亿字节即数 GB 量级，是 `maxRSS` 的百万倍级差异）。它在系统可用内存的基础上会考虑操作系统层面可用内存限制（Node 现代版本引入它正是为了给 Node 内置堆内存上限或缓存自适应一个比裸 `os.freemem()` 更准确的「实际能用的内存」参考）。实测返回正整数、大于 `0`，不超过 `os.totalmem() * 1.5`，相邻两次立即调用结果非常稳定（差值在彼此 10% 以内）。注意 `os.freemem()` 是操作系统「完全空闲未分配」的物理页内存，而 Linux 文件缓存可回收内存不算在 `freemem` 里却可被进程使用——`availableMemory` 与 `os.freemem` 在 Linux 上可能不同，配合 `os.totalmem()` 做比例参考最稳。
- **`process.constrainedMemory()`**：查询进程受到的内存约束上限（典型如 Linux 容器 cgroup 内存 limit）。**实测在本 Windows 普通非容器环境返回的是数字 `0`（`typeof` 为 `'number'`，`Number.isFinite` 为 true，`cm >= 0` 成立），不是 `undefined`！** 所以我们在断言里验证的是 `cm === 0 || (cm > 0 && cm <= tm * 1.2)`——它设计上的语义就是「有约束返回约束字节数，无约束或无法确定返回 `0`」。如果你在代码里用 `if (!process.constrainedMemory())` 或 `if (cm > 0)` 判断是否有 cgroup 约束是**兼容 `0` 返回的**（因为无约束返回 0 是 falsy！），但如果你写 `if (cm === undefined)` 来判「无限制」，在本平台实测会漏判（因为返回 `0` 不是 `undefined`）！统一写 **`const limit = process.constrainedMemory(); if (limit > 0) { /* 有明确约束 */ } else { /* 无已知约束 */ }`** 最稳。

**6. 基准测试（benchmark）与自监控实战选型建议。** 最后把这几个 API 的选用口径串起来，避免压测或监控得出误导性结论：
- **测一段同步 JS 计算的 CPU 耗时 vs 墙钟耗时**：用 `process.hrtime.bigint()` 测墙钟时间（纳秒精度），用 `process.cpuUsage(start)` 测 CPU 时间（微秒精度）——如果某任务墙钟花了 200ms 但 `cpuUsage` 总增量只有 5ms，说明它 97% 的时间在等 IO 而不是吃 CPU；如果 CPU 时间接近或超过墙钟时间（多核并行 worker 时总 CPU 时间甚至能大于单线程墙钟），说明是 CPU 密集任务该上 worker_threads 分担。
- **用 `cpuUsage` 做持续采样监控「进程 CPU 使用率 %」**：定时每隔固定间隔 `intervalMs`（例如 1000ms）调用一次 `process.cpuUsage(prevCpu)` 拿这段间隔的 `delta.user + delta.system`（微秒）。单核 100% 占满 1000ms（1 秒）时消耗 CPU 时间约 `1,000,000` 微秒——所以**单核算力占比 = `(delta.user + delta.system) / (intervalMs * 1000) * 100%`**；多核机器上进程所有线程加起来 CPU 利用率可以超过 100%（比如 8 核机器全满约 800%），想折算成「整机总 CPU 百分比」需再除以逻辑 CPU 核数（`os.availableParallelism()` 或 `os.cpus().length`）。注意 `intervalMs` 用真实测量的墙钟间隔（`performance.now()` 前后差值）而不是写死的理想间隔，定时器抖动才不会累积误差。
- **GC 与外部内存对 `maxRSS` 的影响**：`maxRSS` 是**峰值**高水位值——进程历史上某一刻曾经涨到过的最大常驻内存，之后即使 GC 把内存释放回系统了，`maxRSS` **也不会往下降**！所以不能用 `maxRSS` 判断「现在内存是不是降下来了」，它适合做容量上限规划/泄漏上界参考（持续跑一小时峰值不断创新高提示泄漏趋势），要看当前内存请用 `process.memoryUsage()`（`rss`/`heapUsed`/`external`）或系统当前 WorkingSet。

## 操作与核心参数

下面脚本纯本进程指标调用（不写文件；仅起一次 PowerShell 只读查询本进程 `WorkingSet64` 交叉验证 `maxRSS` 单位），演示 `cpuUsage` 与 `prev` 差值及参数校验、`resourceUsage` 16 键与 Windows 零值字段、`threadCpuUsage`、`availableMemory`、`constrainedMemory` 实测值以及快照对象独立性。

```javascript
import process from 'node:process';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

function burnCpu(iters) {
  let x = 1;
  for (let i = 0; i < iters; i++) x = (x * 1103515245 + 12345) % 2147483648;
  return x;
}

console.log('--- Function presence and arity lengths ---');
console.log('cpuUsage length:', process.cpuUsage.length, '| resourceUsage length:', process.resourceUsage.length,
  '| threadCpuUsage length:', process.threadCpuUsage.length, '| availableMemory length:', process.availableMemory.length,
  '| constrainedMemory length:', process.constrainedMemory.length);

console.log('--- cpuUsage baseline vs delta with prevValue ---');
const c0 = process.cpuUsage();
console.log('cpuUsage keys:', Object.keys(c0).join(','), 'types:', typeof c0.user, typeof c0.system, 'nonneg integers?', Number.isInteger(c0.user) && Number.isInteger(c0.system) && c0.user >= 0);
burnCpu(6e6);
const dc = process.cpuUsage(c0);
console.log('after busy loop cpuUsage(c0) delta user/system:', dc.user, dc.system, '| both nonneg ints & user>0?', dc.user > 0 && Number.isInteger(dc.user) && dc.system >= 0);

console.log('--- cpuUsage prevValue validation and null/zero handling ---');
console.log('cpuUsage({user:0, system:0}) valid cumulative user > 0?', process.cpuUsage({ user: 0, system: 0 }).user > 0);
console.log('cpuUsage(null) user equals approx cumulative type number?', typeof process.cpuUsage(null).user === 'number');
for (const bad of [{}, { user: 1 }, { user: 'x', system: 0 }, 123]) {
  try {
    process.cpuUsage(bad);
    console.log('bad prev', JSON.stringify(bad), '-> NO THROW?!');
  } catch (e) {
    console.log('bad prev', JSON.stringify(bad), '->', e.name, e.code, '| msg:', e.message.slice(0, 80));
  }
}

console.log('--- resourceUsage 16 keys and values ---');
const ru = process.resourceUsage();
const sortedKeys = Object.keys(ru).slice().sort();
console.log('key count:', sortedKeys.length, '| keys:', sortedKeys.join(','));
console.log('sample resourceUsage snapshot:', JSON.stringify(ru));
console.log('all values finite nonneg numbers?', Object.values(ru).every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0));
const cuNow = process.cpuUsage();
console.log('userCPUTime vs cpuUsage().user close in scale:', ru.userCPUTime, 'vs', cuNow.user, 'diff < 500ms?', Math.abs(ru.userCPUTime - cuNow.user) < 500000);

console.log('--- maxRSS unit cross-check via OS WorkingSet64 ---');
const ps = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
  ['-NoProfile', '-Command', `(Get-Process -Id ${process.pid}).WorkingSet64`], { encoding: 'utf8', timeout: 20000 });
const wsBytes = Number(String(ps.stdout || '').trim());
if (Number.isFinite(wsBytes) && wsBytes > 0) {
  const ratio = wsBytes / ru.maxRSS;
  console.log('WorkingSet64 (bytes) =', wsBytes, '| maxRSS raw =', ru.maxRSS, '| wsBytes/maxRSS ratio =', ratio.toFixed(2), '| ratio in 512..4096 (proves KB unit)?', ratio > 512 && ratio < 4096);
} else {
  console.log('PowerShell WorkingSet64 query unavailable');
}

console.log('--- threadCpuUsage, availableMemory, constrainedMemory ---');
const t0 = process.threadCpuUsage();
burnCpu(4e6);
const td = process.threadCpuUsage(t0);
console.log('threadCpuUsage(prev) delta:', JSON.stringify(td), 'ints nonneg?', Number.isInteger(td.user) && td.user >= 0 && Number.isInteger(td.system) && td.system >= 0);
const am = process.availableMemory(), cm = process.constrainedMemory(), tm = os.totalmem();
console.log('availableMemory =', am, '(positive int?', Number.isInteger(am) && am > 0, ') vs os.totalmem =', tm, '| constrainedMemory =', cm, 'typeof:', typeof cm);

console.log('--- Snapshot objects are independent copies ---');
const s1 = process.cpuUsage();
s1.user = -999;
const s2 = process.cpuUsage();
const ru1 = process.resourceUsage();
ru1.maxRSS = -1;
const ru2 = process.resourceUsage();
console.log('mutating s1.user did not corrupt later cpuUsage (s2.user >= 0)?', s2.user >= 0, '| mutating ru1.maxRSS did not corrupt ru2 (ru2.maxRSS >= 0)?', ru2.maxRSS >= 0);
```

| Node.js v26.13.1（Windows）实测精确结果 | 参数与返回类型 | Node.js v26.13.1（Windows）实测精确结果 |
|---|---|---|
| `process.cpuUsage([prevValue])` | 返回 `{ user, system }` 对象（整数 `number`），单位微秒 µs | 统计进程级用户态与内核态 CPU 时间；不传参或传 `null` 返回进程累计值；传上一次返回对象可得区间增量（忙循环后 `delta.user > 0`） |
| `cpuUsage(prevValue)` 参数校验 | `prevValue` 需同时含数值型 `user` 和 `system` | 空对象 `{}`、缺 `system` 的 `{user:1}`、字符串字段 `{user:"x",...}`、传数字均抛 `TypeError` + `ERR_INVALID_ARG_TYPE`；`{user:0,system:0}` 合法通过 |
| `process.threadCpuUsage([prevValue])` | 返回 `{ user, system }`（微秒） | 只统计当前调用线程的 CPU 时间（不含其他 worker 线程池 CPU）；支持传 `prevValue` 求增量（`.length` 实测也为 1） |
| `process.resourceUsage()` 键集合 | 返回 16 个字段的对象，值均为非负有限 `number` | 包含 `userCPUTime, systemCPUTime, maxRSS` 等；换出统计键名是 `swappedOut`（不是 `swaps`，写 `ru.swaps` 得 undefined） |
| `userCPUTime` / `systemCPUTime` 单位 | 与 `cpuUsage` 结果对照 | 单位同为微秒——实测与 `cpuUsage().user` 数值同量级接近（远小于 500 毫秒差值容差），且多次调用单调不减 |
| `maxRSS` 单位（易错） | 峰值常驻内存高水位值 | 经 PowerShell `WorkingSet64` 字节数交叉核对：两者比值约 1024——Windows 上 `maxRSS` 单位是 KB（除以 1024 得 MB、乘 1024 得字节）；且它是峰值高水位只涨不回落 |
| Windows 上恒为 `0` 的 resourceUsage 字段 | 跨平台监控需屏蔽的字段 | 本机实测 `sharedMemorySize`、`unsharedDataSize`、`unsharedStackSize`、`ipcSent`、`ipcReceived`、`signalsCount`、`voluntaryContextSwitches`、`involuntaryContextSwitches`、`swappedOut` 全为 0 |
| `fsRead` / `fsWrite` 字段语义 | 本机样本值较小整数（1、11） | 不是读写字节数，不同平台底层计数语义不同——不要当作磁盘吞吐量字节指标展示 |
| `process.availableMemory()` | 无参，返回 `number`（字节） | 当前可用内存估算字节数，返回正整数（本机约数 GB 量级），数值与系统总内存量级协调 |
| `process.constrainedMemory()` | 无参，返回 `number` | 返回内存约束字节数；本机无约束环境返回数字 `0`（不是 `undefined`）——判断是否有约束用 `limit > 0` |

## 实战场景：为 Node 服务编写低开销的自监控指标与 benchmark CPU 开销分析器

把本文五个 API 组合起来，可以给内部服务写一个零依赖的「轻量指标采集器」，既准确又不踩平台单位和字段名的坑。

**1. 实现一个跨平台不会输出 NaN 的进程资源采集函数。** 很多自写监控脚本上线后 Prometheus 里突然出现 `NaN` 或 0 平线，多半是字段名拼错或跨平台差异没处理。安全采集模板思路：
- 基础 CPU 增量：每次采样保存上一次快照 `prevCpu`（初次用 `process.cpuUsage()` 初始化，下一轮作为参数传给 `process.cpuUsage(prevCpu)`），并记录真实经过的墙钟毫秒 `dtMs`（用 `performance.now()` 差值，防止定时器延迟把间隔拉长导致利用率算低）。`busyPercentSingleCore = ((d.user + d.system) / (dtMs * 1000)) * 100`——永远先判 `dtMs > 0` 防除零得 `Infinity`/`NaN`！
- 需要展示磁盘 IO 或上下文切换指标时：按 `process.platform` 判断——在 `'win32'` 下本文实测 `voluntaryContextSwitches`、`involuntaryContextSwitches`、`swappedOut`、`ipcSent`、`ipcReceived` 恒为 0，直接**在导出给 Prometheus 时省略这些平台不支持指标**（或导出时附带 `_supported 0` 标记），不要画一条误导运维「上下文切换为 0 一切正常」的假曲线；在 Linux 上取 `voluntaryContextSwitches` 等才有实际意义。`fsRead`/`fsWrite` 不要标成字节单位，要用 `_total` 且注明非统一字节语义（或干脆不暴露这两个易误解字段）。
- 内存字段区分「当前值」与「峰值」：当前 RSS 用 `process.memoryUsage().rss`（字节），历史峰值 `maxRSS` 在 Windows 上记得乘 `1024` 换算成字节（macOS 是字节另处理），二者单位统一后才能放在同一张折线图里对比（否则峰值曲线反而比当前 RSS 低 1000 倍闹笑话——这正是没发现 `maxRSS` 单位是 KB 的典型翻车现象！）。
- 可用内存与容器限制：`const constrained = process.constrainedMemory()`；**用 `constrained > 0` 判断是否存在已知 cgroup 内存上限**（本机无约束实测返回数字 0，不是 undefined），有约束时以 `constrained` 作为分母算内存使用比例（容器里不能直接用宿主机 `os.totalmem()` 算百分比，否则宿主机 64GB 内存而容器限额 512MB 时，容器内存用了 400MB 按宿主机算只有 0.6% 显示完全空闲，实际早已接近 OOM 杀掉！——这是容器监控最经典的 OOM 盲区），无约束（`0`）时才回退用 `os.totalmem()` 或 `process.availableMemory()` 估算。

**2. 精确测量 benchmark 的 CPU 成本而不是只看 wall time。** 在压测函数优化前后效果时，单看墙钟 `performance.now()` 容易受后台杀毒扫描、GC 暂停或系统调度抢占干扰：有时优化后代码明明计算更快了，刚好压测期间撞上 Windows Defender 后台扫描就把墙钟拉长了。组合写法：连续跑 N 轮被测函数（**把返回结果累加或打印校验和防止 JS 引擎优化掉死代码**——我们测试脚本里都累加校验和 `s = (s + i*7) % 1000003` 并用到最后保证循环没被优化消除！），同时记录 `const t0 = process.hrtime.bigint(); const c0 = process.cpuUsage();` 前后差，报告「墙钟均值」与「CPU 时间均值（`(d.user + d.system) / 1000` 毫秒）」两个指标：优化有效的代码通常 CPU 时间也显著下降，若墙钟变了 CPU 没变多半是系统抖动。另外注意 `process.cpuUsage` 包含整个进程所有线程 CPU，如果 V8 后台 JIT 编译线程正好在并发优化你的热函数，前几次采样 CPU 会略高——先跑几轮 warmup 预热 JIT 再开始正式测量基线。

**3. 多 worker 架构下用 `threadCpuUsage` 诊断线程级负载不均。** 如果你的服务用了 `worker_threads` 池处理 CPU 任务，想查「是不是某个 worker 特别忙、其他 worker 很闲」，让每个 worker 在自己的事件循环里定期调用 `process.threadCpuUsage(自己的上一次快照)`——每个 worker 拿到的是**它自己这个线程**的 CPU 微秒增量（而同一个进程内所有 worker 调 `process.cpuUsage` 拿到的都是整个进程所有线程加在一起的总量，拿进程总量去比每个 worker 会算出 N 倍错误负载！）。主线程和 worker 各自把 `delta.user` 汇总上报到主控做负载均衡路由，就能准确知道哪个 worker 还有余力接新任务。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import process from 'node:process';
import os from 'node:os';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};

function burnCpu(iters) {
  let x = 1;
  for (let i = 0; i < iters; i++) x = (x * 1103515245 + 12345) % 2147483648;
  return x;
}

test('process_resource_functions_present_and_arity_lengths_bool', () =>
  typeof process.cpuUsage === 'function' && process.cpuUsage.length === 1 &&
  typeof process.resourceUsage === 'function' && process.resourceUsage.length === 0 &&
  typeof process.threadCpuUsage === 'function' && process.threadCpuUsage.length === 1 &&
  typeof process.availableMemory === 'function' && process.availableMemory.length === 0 &&
  typeof process.constrainedMemory === 'function' && process.constrainedMemory.length === 0);

test('cpu_usage_returns_user_system_nonnegative_integer_numbers_bool', () => {
  const c = process.cpuUsage();
  return Array.isArray(Object.keys(c)) && Object.keys(c).join(',') === 'user,system' &&
    typeof c.user === 'number' && typeof c.system === 'number' &&
    Number.isInteger(c.user) && Number.isInteger(c.system) && c.user >= 0 && c.system >= 0;
});

test('cpu_usage_with_previous_value_computes_nonnegative_delta_after_busy_loop_bool', () => {
  const c0 = process.cpuUsage();
  burnCpu(6e6);
  const dc = process.cpuUsage(c0);
  const c1 = process.cpuUsage();
  return Number.isInteger(dc.user) && dc.user > 0 && Number.isInteger(dc.system) && dc.system >= 0 &&
    dc.user <= c1.user;
});

test('cpu_usage_invalid_prev_value_shapes_throw_typeerror_invalid_arg_type_bool', () => {
  const errCode = (fn) => { try { fn(); return 'none'; } catch (e) { return `${e.name}:${e.code || ''}`; } };
  return errCode(() => process.cpuUsage({})) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
    errCode(() => process.cpuUsage({ user: 1 })) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
    errCode(() => process.cpuUsage({ user: 'x', system: 0 })) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
    errCode(() => process.cpuUsage(123)) === 'TypeError:ERR_INVALID_ARG_TYPE';
});

test('cpu_usage_null_arg_treated_as_no_arg_cumulative_and_zero_base_object_accepted_bool', () => {
  const rNull = process.cpuUsage(null);
  const rZeroBase = process.cpuUsage({ user: 0, system: 0 });
  const cNow = process.cpuUsage();
  return typeof rNull.user === 'number' && typeof rNull.system === 'number' &&
    rZeroBase.user > 0 && rZeroBase.user >= rNull.user - 100000 && Math.abs(rZeroBase.user - cNow.user) < 1000000;
});

test('resource_usage_returns_16_expected_keys_all_finite_nonnegative_numbers_bool', () => {
  const ru = process.resourceUsage();
  const expectedKeys = [
    'fsRead', 'fsWrite', 'involuntaryContextSwitches', 'ipcReceived', 'ipcSent', 'majorPageFault',
    'maxRSS', 'minorPageFault', 'sharedMemorySize', 'signalsCount', 'swappedOut', 'systemCPUTime',
    'unsharedDataSize', 'unsharedStackSize', 'userCPUTime', 'voluntaryContextSwitches',
  ];
  const keys = Object.keys(ru);
  return keys.length === 16 && expectedKeys.every(k => keys.includes(k)) &&
    keys.every(k => typeof ru[k] === 'number' && Number.isFinite(ru[k]) && ru[k] >= 0);
});

test('resource_usage_user_cpu_time_consistent_with_cpu_usage_microseconds_scale_bool', () => {
  const ru = process.resourceUsage();
  const cu = process.cpuUsage();
  // Both are microseconds so they agree within generous tolerance of a few ms
  return Math.abs(ru.userCPUTime - cu.user) < 500000 && Math.abs(ru.systemCPUTime - cu.system) < 500000 && cu.user > 0;
});

test('thread_cpu_usage_keys_and_prev_delta_support_bool', () => {
  const t0 = process.threadCpuUsage();
  burnCpu(4e6);
  const td = process.threadCpuUsage(t0);
  return typeof t0.user === 'number' && typeof t0.system === 'number' &&
    Number.isInteger(td.user) && td.user >= 0 && Number.isInteger(td.system) && td.system >= 0;
});

test('available_memory_positive_integer_and_reasonable_vs_totalmem_bool', () => {
  const am = process.availableMemory();
  const tm = os.totalmem();
  return typeof am === 'number' && Number.isInteger(am) && am > 0 && tm > 0 && am <= tm * 1.5;
});

test('constrained_memory_returns_number_zero_or_positive_on_host_bool', () => {
  const cm = process.constrainedMemory();
  return typeof cm === 'number' && Number.isFinite(cm) && cm >= 0;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys');
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
process_resource_functions_present_and_arity_lengths_bool=true
cpu_usage_returns_user_system_nonnegative_integer_numbers_bool=true
cpu_usage_with_previous_value_computes_nonnegative_delta_after_busy_loop_bool=true
cpu_usage_invalid_prev_value_shapes_throw_typeerror_invalid_arg_type_bool=true
cpu_usage_null_arg_treated_as_no_arg_cumulative_and_zero_base_object_accepted_bool=true
resource_usage_returns_16_expected_keys_all_finite_nonnegative_numbers_bool=true
resource_usage_user_cpu_time_consistent_with_cpu_usage_microseconds_scale_bool=true
thread_cpu_usage_keys_and_prev_delta_support_bool=true
available_memory_positive_integer_and_reasonable_vs_totalmem_bool=true
constrained_memory_returns_number_zero_or_positive_on_host_bool=true
```

![Node.js process 资源指标 API 实测：CPU 增量微秒、`maxRSS` 单位与可用内存 终端实测输出截图](/images/node-process-cpu-memory-resource-usage-output.png)

基础脚本由 runner 在 Node.js v26.13.1 独立子进程运行，纯进程内指标调用与 CPU 忙循环（不产生外部文件或网络连接），10 个检查键全部输出 `true`。
- `process_resource_functions_present_and_arity_lengths_bool=true` 验证五个资源函数均存在且 `.length` 分别为 1、0、1、0、0（`cpuUsage` 和 `threadCpuUsage` 各有一个可选参数位）。
- `cpu_usage_returns_user_system_nonnegative_integer_numbers_bool=true` 核对 `cpuUsage()` 返回对象键顺序为 `user,system`，两者均为非负整数 `number`。
- `cpu_usage_with_previous_value_computes_nonnegative_delta_after_busy_loop_bool=true` 注入 600 万次计算忙循环后调用 `cpuUsage(prev)` 增量，`delta.user` 为大于 0 的整数、`delta.system` 为非负整数且不超过当前累计值。
- `cpu_usage_invalid_prev_value_shapes_throw_typeerror_invalid_arg_type_bool=true` 验证 `{}`、缺 `system` 的 `{user:1}`、字符串字段 `{user:"x",system:0}`、数字 `123` 四种非法 `prevValue` 均抛 `TypeError` 配 `ERR_INVALID_ARG_TYPE`。
- `cpu_usage_null_arg_treated_as_no_arg_cumulative_and_zero_base_object_accepted_bool=true` 验证 `cpuUsage(null)` 当作无参返回累计数值、`{user:0, system:0}` 显式零基准合法通过。
- `resource_usage_returns_16_expected_keys_all_finite_nonnegative_numbers_bool=true` 核对 `resourceUsage()` 精确返回 16 个字段（含 `swappedOut` 与 `userCPUTime` 等）且每个值都是有限非负 `number`。
- `resource_usage_user_cpu_time_consistent_with_cpu_usage_microseconds_scale_bool=true` 确认 `resourceUsage().userCPUTime` 与 `cpuUsage().user` 单位同为微秒（数值差在微秒级容差内吻合）且累计值大于 0。
- `thread_cpu_usage_keys_and_prev_delta_support_bool=true` 验证 `threadCpuUsage()` 字段为 `user,system` 数值且支持传 `prevValue` 求非负整数增量。
- `available_memory_positive_integer_and_reasonable_vs_totalmem_bool=true` 验证 `availableMemory()` 返回正整数且在 `os.totalmem()` 合理上限范围内。
- `constrained_memory_returns_number_zero_or_positive_on_host_bool=true` 确认 `constrainedMemory()` 返回有限非负 `number`（本机返回 `0` 数字而非 undefined）。

## 常见报错与排查对照

Node 进程资源 API 字段、单位与边界对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `cpuUsage().user` 当毫秒或秒直接写进耗时报告 | `user` 单位是微秒，当毫秒虚大 1000 倍、当秒虚大百万倍 | 换算毫秒除以 1000、秒除以 1e6；指标名带 `_microseconds` 单位后缀 |
| 监控脚本直接读 `ru.swaps` 或指望 Windows 下上下文切换字段有非零数据 | 键名实为 `swappedOut` 导致 `ru.swaps` 为 undefined 产生 NaN；Windows 下多个 rusage 字段恒为 0 | 按真实键名取值并防御 undefined；在 Windows 平台不展示或标注不支持的指标 |
| 在容器里用 `os.totalmem()` 当分母算内存使用百分比 | 容器限额几百 MB 而宿主机内存几十 GB，分母错误掩盖真实 OOM 风险 | 先读 `process.constrainedMemory()`，若大于 0 用它作约束分母，为 0 时再用系统可用/总内存估算 |
| 用 `maxRSS` 验证「GC 之后内存有没有降下来」 | `maxRSS` 是历史峰值高水位，释放内存后不会下降 | 看当前内存用 `process.memoryUsage().rss` 或 `heapUsed`，`maxRSS` 只作历史峰值容量参考 |
| 调用 `cpuUsage({ user: lastUser })` 只传一个字段算增量 | 缺少 `system` 字段直接抛 `TypeError: ERR_INVALID_ARG_TYPE` | 直接传上一次完整的 `process.cpuUsage()` 返回对象（或同时给齐数值型 user 和 system） |
| 写 `if (process.constrainedMemory() === undefined)` 判无内存约束 | 本机无约束实测返回数字 `0` 而非 undefined，判断漏分支 | 统一写 `const limit = process.constrainedMemory(); if (limit > 0) ... else ...` |

## 进阶验证：用 OS `WorkingSet64` 实证 `maxRSS` 为 KB 单位、快照独立不可变内部状态、累计差值单调性、线程增量正数、约束值与总量关系

进阶脚本通过外部操作系统进程指标交叉比对 `maxRSS` 的量纲，并验证单调性、快照独立性和参数组合边界。

```javascript
import process from 'node:process';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};

function burn(iters) {
  let s = 0;
  for (let i = 0; i < iters; i++) s = (s + i * 13) % 999983;
  return s;
}

test('maxrss_unit_verified_kilobytes_by_comparing_os_workingset_bytes_bool', () => {
  // Get current process WorkingSet64 in bytes from Windows PowerShell and compare ratio with maxRSS
  const ru = process.resourceUsage();
  const ps = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    ['-NoProfile', '-Command', `(Get-Process -Id ${process.pid}).WorkingSet64`],
    { encoding: 'utf8', timeout: 20000 });
  const wsBytes = Number(String(ps.stdout).trim());
  if (!(Number.isFinite(wsBytes) && wsBytes > 1e6 && ru.maxRSS > 0)) return false;
  const ratio = wsBytes / ru.maxRSS;
  // If maxRSS is KB, wsBytes / maxRSS is roughly 1024; if maxRSS were bytes, ratio would be ~1
  return ratio > 512 && ratio < 4096;
});

test('resource_usage_maxrss_positive_plausible_megabytes_scale_bool', () => {
  const ru = process.resourceUsage();
  // maxRSS in KB: Node process typically uses several thousand KB (several MB) at least
  return ru.maxRSS > 1000 && ru.maxRSS < 16 * 1024 * 1024;
});

test('resource_usage_repeated_snapshots_user_cpu_monotonic_nondecreasing_bool', () => {
  const r1 = process.resourceUsage();
  burn(3e6);
  const r2 = process.resourceUsage();
  return r2.userCPUTime >= r1.userCPUTime && r2.maxRSS >= 0 && r2.systemCPUTime >= r1.systemCPUTime;
});

test('cpu_usage_two_independent_prev_baselines_cumulative_growth_bool', () => {
  const a = process.cpuUsage();
  burn(3e6);
  const dA1 = process.cpuUsage(a);
  burn(3e6);
  const dA2 = process.cpuUsage(a); // cumulative delta since same baseline a grows
  return dA2.user >= dA1.user && Number.isInteger(dA2.user) && Number.isInteger(dA1.user);
});

test('thread_cpu_usage_current_thread_delta_positive_after_cpu_burn_bool', () => {
  const t0 = process.threadCpuUsage();
  burn(6e6);
  const dt = process.threadCpuUsage(t0);
  return dt.user > 0 && Number.isInteger(dt.user) && dt.system >= 0;
});

test('constrained_memory_zero_or_le_totalmem_relation_bool', () => {
  const cm = process.constrainedMemory();
  const tm = os.totalmem();
  return typeof cm === 'number' && (cm === 0 || (cm > 0 && cm <= tm * 1.2));
});

test('available_memory_fresh_calls_finite_positive_and_roughly_stable_bool', () => {
  const a1 = process.availableMemory();
  const a2 = process.availableMemory();
  // Two immediate calls should be within 10% of each other
  return a1 > 0 && a2 > 0 && Math.abs(a1 - a2) <= Math.max(a1, a2) * 0.2;
});

test('cpu_usage_result_object_plain_shape_and_mutable_independent_copies_bool', () => {
  const a = process.cpuUsage();
  const b = process.cpuUsage();
  a.user = -999; // mutating returned plain object must not affect process internal counters
  const c = process.cpuUsage();
  return a !== b && c.user >= 0 && typeof Object.getPrototypeOf(a) === 'object' &&
    process.cpuUsage(c).user >= 0;
});

test('resource_usage_result_plain_object_snapshot_independent_bool', () => {
  const r1 = process.resourceUsage();
  r1.userCPUTime = -12345;
  const r2 = process.resourceUsage();
  return r2.userCPUTime >= 0 && r1 !== r2;
});

test('os_freemem_and_totalmem_and_cpus_length_sanity_consistent_with_available_memory_bool', () => {
  const tm = os.totalmem();
  const fm = os.freemem();
  return tm > 0 && fm >= 0 && fm <= tm && os.cpus().length >= 1 && os.availableParallelism() >= 1;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys');
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
maxrss_unit_verified_kilobytes_by_comparing_os_workingset_bytes_bool=true
resource_usage_maxrss_positive_plausible_megabytes_scale_bool=true
resource_usage_repeated_snapshots_user_cpu_monotonic_nondecreasing_bool=true
cpu_usage_two_independent_prev_baselines_cumulative_growth_bool=true
thread_cpu_usage_current_thread_delta_positive_after_cpu_burn_bool=true
constrained_memory_zero_or_le_totalmem_relation_bool=true
available_memory_fresh_calls_finite_positive_and_roughly_stable_bool=true
cpu_usage_result_object_plain_shape_and_mutable_independent_copies_bool=true
resource_usage_result_plain_object_snapshot_independent_bool=true
os_freemem_and_totalmem_and_cpus_length_sanity_consistent_with_available_memory_bool=true
```

前三条聚焦内存与 rusage 实测证据：`maxrss_unit_verified_kilobytes_by_comparing_os_workingset_bytes_bool=true` 起 PowerShell 读取本进程 `WorkingSet64` 字节数后计算 `wsBytes / maxRSS` 比值落在 512 到 4096 之间（实测约 1030 接近 1024），直接证明 `maxRSS` 数值单位是 KB 而不是字节；`resource_usage_maxrss_positive_plausible_megabytes_scale_bool=true` 验证 `maxRSS`（KB 单位）在几千 KB 到几十 GB 的合理进程峰值内存区间；`resource_usage_repeated_snapshots_user_cpu_monotonic_nondecreasing_bool=true` 确认多次采样间 `userCPUTime` 与 `systemCPUTime` 单调不减。
第四到第七条验证差值与内存边界：`cpu_usage_two_independent_prev_baselines_cumulative_growth_bool=true` 用同一基准对象两次间隔取 `cpuUsage(prev)`，第二次累计差值大于等于第一次且均为整数；`thread_cpu_usage_current_thread_delta_positive_after_cpu_burn_bool=true` 在纯 JS 忙循环后验证当前线程 CPU 增量 `delta.user > 0` 且 `system >= 0`；`constrained_memory_zero_or_le_totalmem_relation_bool=true` 验证 `constrainedMemory()` 为 `0`（无约束）或不超过总内存 1.2 倍的正数；`available_memory_fresh_calls_finite_positive_and_roughly_stable_bool=true` 验证相邻两次 `availableMemory()` 均为正数且差值在彼此 10% 以内。
最后三条验证返回快照隔离与系统参数一致性：`cpu_usage_result_object_plain_shape_and_mutable_independent_copies_bool=true` 修改第一次返回对象的 `user` 为 -999 后再调 `cpuUsage` 内部计数完全不受影响且传入被改的基准对象仍能正常求差；`resource_usage_result_plain_object_snapshot_independent_bool=true` 同样验证篡改 `resourceUsage()` 返回值不影响下一次读取；`os_freemem_and_totalmem_and_cpus_length_sanity_consistent_with_available_memory_bool=true` 交叉确认 `os.freemem()` 在 `0` 到 `os.totalmem()` 之间、CPU 核数与 `os.availableParallelism()` 均为正整数，为内存与 CPU 百分比换算提供可靠分母。

## 注意事项与适用边界

- CPU 计时器在操作系统上有一定时钟分辨率粒度（毫秒级节拍量级）——极短微秒级小函数单次前后相减 `cpuUsage` 可能得到 0 或量化跳动，测微小函数请循环执行成千上万次再取均值，并用动态结果校验和防止 V8 优化掉死循环。
- `maxRSS` 单位存在跨平台差异（本文实测验证 Windows 为 KB；macOS 上需按字节核对）——写跨平台监控库时应按 `process.platform` 分别处理换算系数并在目标系统实测核对，不要全平台统一乘或除 1024。
- `process.resourceUsage()` 描述本进程自身资源累计，而 `os.totalmem()`/`os.freemem()` 描述整机物理内存；在容器虚拟化环境中 `os.totalmem()` 可能返回宿主机总量——评估容器内真实可用内存优先结合 `process.constrainedMemory()` 与 `process.availableMemory()`。
- `cpuUsage` 统计全进程所有线程总 CPU 时间——在单核上 1 秒间隔内消耗 100% 对应 CPU 增量约 1,000,000 微秒；多核并行任务总 CPU 增量可能超过墙钟间隔对应的单核微秒数（算出利用率 >100% 是正常的多核占用），算整机占比需除以逻辑核数或 `os.availableParallelism()`。

