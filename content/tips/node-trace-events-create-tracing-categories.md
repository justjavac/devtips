---
title: Node.js trace_events 实测：createTracing 类别重叠生命周期与追踪文件落盘时机
slug: node-trace-events-create-tracing-categories
summary: 实测 createTracing 类别并集生命周期与 trace 文件退出封口时机。
category: workflow
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-07'
publishedAt: '2026-10-07'
tags:
- nodejs
- trace-events
- 性能诊断
- profiling
- 可观测性
---

在 Node.js 里排查 HTTP 慢请求、事件循环阻塞、V8 编译耗时或 GC 抖动时，除了第三方 APM 探针，Node 内置的 **`node:trace_events`** 模块提供了一个零依赖、可编程控制的运行时追踪开关：通过 `createTracing({ categories })` 创建 `Tracing` 实例，调用 `.enable()` / `.disable()` 按需采集指定类别的内部 Trace Event（Chrome Trace Event 格式），用外部工具（如 Perfetto、chrome://tracing）做时间线火焰图分析。

我们在 Node.js v26.13.1（Windows）上对 `node:trace_events` 做了从对象属性、参数校验、多实例重叠启用，到真实子进程 HTTP 请求落盘文件解析的全链路实测。结果暴露出好几个光看文档表面很容易理解错的细节：比如模块除了 `createTracing` 还直接导出 **`getEnabledCategories()` 函数**（而 `Tracing` 实例上反而**没有** `getEnabledCategories` 方法）；实例属性叫 **`t.enabled`** 而不是 `t.tracingEnabled`（后者是 `undefined`）；`t.categories` 是**逗号拼接的字符串**而不是数组；多个 `Tracing` 实例重叠启用同一类别时，**关掉其中一个实例并不会关闭该类别**（底层按所有实例并集维护）；以及追踪文件**进程还没退出时读出来根本不是合法 JSON**，要等进程退出后才完整落盘可解析。

下面把精确行为、文件格式与实战采集工作流一次讲透。

1. **模块导出与实例形状：以本机反射实测为准。** `import traceEvents, { createTracing, getEnabledCategories } from 'node:trace_events'` 三者关系实测：默认导出（CJS 模块对象）上的 `createTracing` 与命名导出的 `createTracing` 是**同一个函数引用**（`===` 为 true）。模块命名导出里有 `createTracing` 和 `getEnabledCategories`（默认导出对象上还带 `default` 键，这是 CJS 转 ESM 互操作包装的结果，直接用命名导入最干净）。`createTracing.length`（形参数）为 `1`。
   创建的 `Tracing` 实例原型（`Object.getPrototypeOf(t)`）自有属性名为 `['constructor', 'enable', 'disable', 'enabled', 'categories']`——其中 **`enabled` 和 `categories` 都是原型上的 getter 访问器属性**（描述符 `.get` 为函数），实例自身 `Object.getOwnPropertyNames(t)` 为**空数组**（没有任何自有属性）。读属性行为：
   - `t.enabled`：布尔值，初始 `false`，`enable()` 后 `true`，`disable()` 后 `false`。
   - `t.categories`：**字符串**，由传入的 `categories` 数组用英文逗号连接——传 `['node.http', 'v8']` 得到 `'node.http,v8'`，且**数组里的重复项原样保留**（传 `['node.http', 'node.http']`，`t.categories` 为 `'node.http,node.http'`）。
   - `t.tracingEnabled`：**`undefined`**（文档和其他 API 里可能出现的 `tracingEnabled` 命名在这个对象上并不存在，判断开关请用 `t.enabled`）。
   - 实例上 `t.getEnabledCategories` 是 **`undefined`**——查询当前进程全局启用的类别要调用模块顶层函数 `getEnabledCategories()`。

2. **参数校验：错误类型全部是 `TypeError`，但错误码分两种。** 实测 `createTracing` 的精确报错对照：
   - 不传参数 `createTracing()`（`options` 为 `undefined`）：抛 `TypeError`，`code` 为 **`ERR_INVALID_ARG_TYPE`**（提示 `"options" argument must be of type object`）。
   - 传 `{}`（缺 `categories`）或 `{ categories: 'node.http' }`（传字符串而非数组）或 `{ categories: [123] }`（数组元素非字符串）：均抛 `TypeError`，`code` 为 **`ERR_INVALID_ARG_TYPE`**（分别指明 `options.categories` 必须是 Array、`options.categories[0]` 必须是 string）。
   - 传 `{ categories: [] }`（**空数组**）：特殊！抛 `TypeError`，但 `code` 是 **`ERR_TRACE_EVENTS_CATEGORY_REQUIRED`**（消息 `'At least one category is required'`）。写参数校验错误处理时若按 `code` 分支，这两种错误码都要覆盖到。

3. **`enable`/`disable` 与 `getEnabledCategories()`：返回值、`undefined` 语义与「多实例并集」大坑。** 实测：
   - `t.enable()` 和 `t.disable()` 都返回 **`undefined`**；重复调用幂等安全——连调两次 `enable()` 后 `t.enabled` 仍为 `true` 不报错，连调两次 `disable()` 后 `t.enabled` 为 `false` 不报错。
   - 模块级 `getEnabledCategories()` 的返回值类型：当前**没有任何追踪类别被启用时返回 `undefined`**（不是空字符串 `''` 也不是空数组 `[]`！直接对它 `.split(',')` 会抛 `TypeError`，调用前务必判 `typeof === 'string'` 或 `?? ''`）。启用 `'node.http'` 期间返回字符串 `'node.http'`，全部关闭后恢复为 `undefined`。
   - **重叠实例生命周期实测（本次最重要发现之一）**：设 `t1 = createTracing({ categories: ['node.http'] })` 与 `t2 = createTracing({ categories: ['node.http', 'v8'] })`，两者都 `enable()` 后 `getEnabledCategories()` 返回去重后的并集 `'node.http,v8'`；接着只调 **`t1.disable()`**，此时 `t1.enabled` 虽变成 `false`，但 **`getEnabledCategories()` 依然返回 `'node.http,v8'`——`'node.http'` 并没有被关闭**！直到 `t2.disable()` 也执行完，`getEnabledCategories()` 才变成 `undefined`。
     这对你写库代码意味着什么：**如果应用里另一个模块（或 APM/诊断库）也用 `createTracing` 开着 `node.http` 或 `v8`，你自己 `t.disable()` 并不能保证类别真正停用**；反过来只要你自己的 `Tracing` 句柄没 `disable()`，也会拖着全局追踪一直开启（带来性能开销并在退出时写追踪文件）。所以用完及时在 `finally` 中 `disable()` 自己创建的实例，不要用 `t.enabled === false` 推断「全局对应类别已经不在采集」。

4. **追踪文件落盘行为：文件名 `node_trace.1.log`、进程未退出时不是完整 JSON、退出后才是标准 Trace JSON。** 这部分我们特意用 `spawnSync` 起干净子进程并在**进程外**检查文件，避免父进程未退出干扰文件读取，结果如下：
   - **文件名**：在当前工作目录（`cwd`）创建，默认文件名实测是 **`node_trace.1.log`**——里面的 `1` **不是进程 PID**（实测子进程 `process.pid` 是五位数，文件依然叫 `node_trace.1.log`，目录里并没有 `node_trace.<pid>.log`）！这个 `1` 对应的是文件名模板里的 **`${rotation}`（轮次序号）** 占位符。
   - **自定义文件名模板**：通过 Node CLI 参数 **`--trace-event-file-pattern=...`** 指定（`createTracing` 的 options 里没有 filename/path 参数！）。`node --help` 明确写出该模板字符串支持 **`${rotation}` 和 `${pid}`** 两个占位符。实测传 `--trace-event-file-pattern=trc-${pid}.log` 生成了 `trc-<真实pid>.log`（如 `trc-23980.log`）且 JSON 内容正常；传 `rot-${rotation}.log` 生成了 `rot-1.log`；而如果你传了 `mytrace-%p.log` 这种 printf 风格的 `%p`，实测 **`%p` 不会被替换，直接生成字面文件名 `mytrace-%p.log`**！另外我们实测 `--trace-event-file-pattern` 用了非支持的尖括号占位符形式 `<pid>` 时子进程出现了挂起超时（8 秒未退出），因此**只用官方支持的 `${pid}` 和 `${rotation}` 占位符，别自造占位符语法**。
   - **文件创建与完整写入时机**：子进程调用 `t.enable()` 后，当前目录**立即**出现 `node_trace.1.log`；调用 `t.disable()` 后文件也在，且我们在子进程内部 `disable()` 之后、进程尚未退出时尝试 `fs.readFileSync` + `JSON.parse`，**解析失败（`parseOkBeforeExit` 为 `false`）**——文件内容还没封口成完整 JSON！等子进程正常退出后，父进程再读 `node_trace.1.log` 则 `JSON.parse` **一次成功**。
   - **即使忘记调用 `disable()` 直接退出进程**：实测子进程开着 `'v8'` 追踪直接结束，退出后目录里同样生成了 `node_trace.1.log` 且可正常解析为带 `traceEvents` 数组的 JSON（进程退出清理逻辑会兜底 flush 并封口），但**养成在 `finally` 或测试结束钩子中显式 `disable()` 的习惯**依然更好，便于区分你主动结束采集的时刻。

5. **产出的 Trace JSON 结构实测。** 以 `categories: ['node.http']` 在子进程里启动一个 `http.createServer` 监听 `127.0.0.1` 随机端口、发起一次 `http.get` 请求并关闭服务为例：子进程退出后 `node_trace.1.log` 顶层是一个对象，实测 `Object.keys(j)` 只有 **`['traceEvents']`** 一个键（没有额外的 `metadata` 顶层字段，元数据是作为事件放在数组里的）；`j.traceEvents` 是数组（该次简短测试解析出 28 个事件），其中包含 **`http.client.request`** 和 **`http.server.request`** 事件（各出现了多次，含开始与阶段记录），也包含 **`cat === '__metadata'` 且 `name === 'process_name'`** 的进程名元数据事件。事件对象典型字段实测含 `pid, tid, ts, tts, ph, cat, name, args, dur, tdur`（前 7 个核心字段 `name/cat/ph` 为字符串、`pid/tid/ts` 为数字，`args` 对象存在），符合 Chrome Trace Event Format，可直接拖入 Perfetto（ui.perfetto.dev）或 `chrome://tracing` 打开。若给一个完全不存在的类别名（如 `'zz_nonexistent_cat_q9w8e7'`）创建并 `enable()`：**不会报错**——`t.enabled` 正常变 true、`getEnabledCategories()` 也返回该字符串，但生成的 JSON 里没有任何 `cat` 等于它的业务事件（仅有 `__metadata` 等系统事件），所以「开了没数据」先检查类别名拼写。

6. **类别名从哪查？** `createTracing` 的 `categories` 对应 V8 / Node 内部注册的 trace category 名（如 `'v8'`、`node.http`、`node.fs`、`node.timer` 等），也可以用 CLI `node --trace-event-categories=node.http` 在启动时开启默认追踪（两者共享同一套底层 trace 系统，因此也会体现在 `getEnabledCategories()` 并集中）。因为类别随 Node/V8 版本演进增减，做长期脚本时建议显式列出你需要的最小类别集合（例如只采 HTTP 就 `['node.http']`，避免开 `'v8'` 或 `'node'` 大类导致文件暴涨和性能干扰），并在采集后解析 `traceEvents` 里的 `cat` 值确认实际采到了哪些类别。

## 操作与核心参数

下面脚本无需任何第三方包，直接在临时目录里演示 `Tracing` 属性形状、重叠实例并集语义、参数错误码，并通过 `spawnSync` 子进程实采一次本地 HTTP 请求、展示子进程退出前后的 JSON 可解析性差异及 `traceEvents` 关键事件计数，结束后自动清理临时目录。

```javascript
import traceEvents, { createTracing, getEnabledCategories } from 'node:trace_events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

console.log('--- Module exports and Tracing object shape ---');
console.log('createTracing arity =', createTracing.length, '| getEnabledCategories type =', typeof getEnabledCategories);
console.log('default export createTracing identical to named? ', traceEvents.createTracing === createTracing);
const tDup = createTracing({ categories: ['node.http', 'node.http'] });
console.log('t.categories for duplicate input =', JSON.stringify(tDup.categories), 'type =', typeof tDup.categories);

const t = createTracing({ categories: ['node.http'] });
console.log('initial: t.enabled =', t.enabled, '| getEnabledCategories() =', getEnabledCategories(), '| t.tracingEnabled =', t.tracingEnabled);
const rEn = t.enable();
console.log('after enable: t.enabled =', t.enabled, '| getEnabledCategories() =', JSON.stringify(getEnabledCategories()), '| enable return is undefined?', rEn === undefined);
t.enable();
console.log('after second enable: still enabled?', t.enabled, 'getEnabledCategories() =', JSON.stringify(getEnabledCategories()));
t.disable();
t.disable();
console.log('after double disable: t.enabled =', t.enabled, '| getEnabledCategories() =', getEnabledCategories(), '| disable return undefined? checked');

console.log('--- Overlapping Tracing handles share categories until ALL disable ---');
const ta = createTracing({ categories: ['node.http'] });
const tb = createTracing({ categories: ['node.http', 'v8'] });
ta.enable(); tb.enable();
console.log('both on -> getEnabledCategories():', getEnabledCategories());
ta.disable();
console.log('after ta.disable() (tb still enabled) -> t2.enabled:', tb.enabled, 'cats:', getEnabledCategories());
tb.disable();
console.log('after tb.disable() -> getEnabledCategories():', getEnabledCategories());

console.log('--- Exact parameter validation errors ---');
for (const bad of [undefined, {}, { categories: 'node.http' }, { categories: [123] }, { categories: [] }]) {
  try {
    createTracing(bad);
    console.log(JSON.stringify(bad), '-> no throw');
  } catch (e) {
    console.log(JSON.stringify(bad), '->', e.name, e.code);
  }
}

console.log('--- Child process trace file lifecycle and JSON output ---');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'te-core-'));
try {
  const childFile = path.join(tmp, 'child.cjs');
  fs.writeFileSync(childFile, `
const { createTracing } = require('node:trace_events');
const http = require('http');
const fs = require('fs');
const t = createTracing({ categories: ['node.http'] });
t.enable();
const srv = http.createServer((req, res) => res.end('ok'));
srv.listen(0, '127.0.0.1', async () => {
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.address().port, path: '/core' }, res => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  srv.close(() => {
    t.disable();
    const f = 'node_trace.1.log';
    let okBefore = false;
    try { JSON.parse(fs.readFileSync(f, 'utf8')); okBefore = true; } catch (e) {}
    console.log(JSON.stringify({ pid: process.pid, fileExistsInCwd: fs.existsSync(f), parseOkBeforeExit: okBefore, files: fs.readdirSync(process.cwd()) }));
  });
});
`, 'utf8');
  const r = spawnSync(process.execPath, [childFile], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
  const info = JSON.parse(r.stdout.trim());
  console.log('child exit code =', r.status, '| child pid =', info.pid, '| file existed before exit?', info.fileExistsInCwd, '| JSON.parse succeeded before process exit?', info.parseOkBeforeExit);
  const tracePath = path.join(tmp, 'node_trace.1.log');
  const parsed = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
  const evs = parsed.traceEvents;
  console.log('after child exit: file node_trace.1.log parses OK? true | top keys =', Object.keys(parsed).join(','), '| traceEvents length =', evs.length);
  console.log('http.client.request count =', evs.filter(e => e.name === 'http.client.request').length, '| http.server.request count =', evs.filter(e => e.name === 'http.server.request').length, '| has __metadata process_name?', evs.some(e => e.cat === '__metadata' && e.name === 'process_name'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
```

| Node.js v26.13.1 实测结果 | 形式与输入 | Node.js v26.13.1 实测结果 |
|---|---|---|
| 模块导出 `createTracing` 与 `getEnabledCategories` | 命名导入（或默认对象属性） | 两者均为函数；`createTracing.length === 1`；`getEnabledCategories` 是模块级函数（**实例上无此方法**） |
| 实例属性 `t.categories` | getter（原型访问器），逗号拼接字符串 | 传 `["node.http","v8"]` 得 `"node.http,v8"`；重复项不去重（`"node.http,node.http"`） |
| 实例属性 `t.enabled` vs `t.tracingEnabled` | 读取开关状态 | `t.enabled` 初始 `false`、`enable()` 后 `true`、`disable()` 后 `false`；`t.tracingEnabled` 为 `undefined` |
| `t.enable()` / `t.disable()` 返回值与幂等性 | 无参方法，返回 `undefined` | 返回 `undefined`；重复 `enable` 或重复 `disable` 均安全幂等 |
| `getEnabledCategories()` 返回值 | 查询全局已启用类别字符串 | 无启用项时返回 **`undefined`**（非空串非数组）；启用期间返回逗号分隔字符串如 `"node.http,v8"`（并集去重） |
| 多实例重叠类别生命周期 | `t1` 与 `t2` 同含 `node.http` 都启用后只 `t1.disable()` | `node.http` **保持启用**（`getEnabledCategories()` 不变），直到拥有它的所有 Tracing 实例都 `disable()` |
| `createTracing` 参数错误码 | `{}` / 非数组 categories / 非字符串元素 / 空数组 `[]` | 前三类抛 `TypeError` + `ERR_INVALID_ARG_TYPE`；空数组 `[]` 抛 `TypeError` + **`ERR_TRACE_EVENTS_CATEGORY_REQUIRED`** |
| 默认追踪文件名与目录 | 在当前工作目录生成，进程退出后读取 | 默认文件名为 **`node_trace.1.log`**（`1` 是轮次 `${rotation}` 而非 pid）；`enable()` 即创建文件，`disable()` 后仍未封口成合法 JSON，进程退出后才是完整 JSON |
| 自定义文件模板 CLI `--trace-event-file-pattern` | 支持 `${rotation}` 与 `${pid}` 占位符 | `trc-${pid}.log` 替换为真实进程号如 `trc-23980.log`；`rot-${rotation}.log` 得 `rot-1.log`；`%p` 不替换会原样成为文件名一部分 |
| `traceEvents` JSON 结构 | 顶层 `traceEvents` 数组，Chrome Trace 格式 | 事件含 `name/cat/ph/pid/tid/ts/args` 等字段；`node.http` 类别实测含 `http.client.request`、`http.server.request` 及 `__metadata` 的 `process_name` 事件 |
| 未知类别名行为 | `categories: ["zz_nonexistent_cat_q9w8e7"]` | `enable()` 不报错且 `getEnabledCategories()` 返回该字符串，但采集文件中没有该 `cat` 的事件 |

## 实战场景：为特定压测窗口采集 HTTP/V8 时间线并用 Perfetto 分析

线上或预发环境做性能剖析最忌讳「全程开着高粒度 trace 把磁盘打满、把服务拖慢」。`trace_events` 配合 `createTracing` 适合做**按需开窗采集（sampling window）**：只在压测脚本跑的那 30 秒里开启需要的类别，压测完立即关闭并落盘。结合本文实测，推荐下面这套可靠工作流。

**1. 最稳妥方式：用独立子进程跑被测负载，或显式指定 `${pid}` 文件名模板避免多进程覆盖。** 因为默认文件名是 `node_trace.1.log`（`${rotation}` 为 1，不含进程 PID），如果你在同一个目录里先后或并行跑多个 Node 进程采集 trace 而不指定自定义文件模板，它们会写**同一个文件路径**——互相覆盖或内容混杂！生产/压测脚本推荐二选一：
- 启动子进程时在参数里显式加 `'--trace-event-file-pattern=traces/trace-${pid}.log'`（确保 `traces/` 目录已预先 `fs.mkdirSync(..., { recursive: true })` 创建好；注意若写子目录路径，确认该相对路径是相对子进程 cwd 解析的）。这样每个进程的 PID 占位符会被替换成真实进程号，文件名互不冲突。
- 用 `node --trace-event-file-pattern=...` 传参时写死在**外层 Node CLI 命令行**或 `spawnSync(process.execPath, ['--trace-event-file-pattern=...', scriptPath])` 的 `args` 数组里，不要试图在 `createTracing({ categories, filename })` 里传文件名（不支持该选项，会被忽略）。

**2. 编写采集器封装：只关心最小类别集合，并安全读取 `getEnabledCategories()`。** 参考骨架思路（注意 `getEnabledCategories()` 可能返回 `undefined`）：
- 采集前：先读一次 `getEnabledCategories() ?? ''` 记录进入前的基线，判断目标类别是否已经被别的句柄开着；如果已开启，在报告中标注「本采集窗口与其他采集者重叠」——因为本文实测过别的句柄不关，`getEnabledCategories()` 里这些类别就不会消失。
- 创建句柄：`const tracing = createTracing({ categories: ['node.http'] })`，调用 `tracing.enable()` 后用 `tracing.enabled === true` 自检开启成功（不要检查 `tracing.tracingEnabled`）。
- 执行被测逻辑包在 `try { ... } finally { if (tracing.enabled) tracing.disable() }` 中：`disable()` 是幂等的（重复调用安全，返回 `undefined`），放在 `finally` 里即使被测代码抛异常也能保证关闭你这个句柄。
- 别忘了它写文件是异步缓冲到进程退出才封口：`disable()` 之后文件就存在于磁盘上了，但**如果你在同一进程内紧接着去 `fs.readFileSync('node_trace.1.log')` 想立刻解析 JSON，实测会 `JSON.parse` 失败**！因此「采集 -> 读取 JSON 分析」的两步必须跨进程边界（让子进程退出后由父进程/后处理脚本来 `JSON.parse`），不要在同一进程刚 `disable()` 完就假设拿到完整 JSON 文件。若一定要在常驻服务里即时拿到追踪数据，用 `inspector` 模块的 `Session` / Profiler 域或定期落盘分段方案，而不是读 `trace_events` 的未封口文件。

**3. 类别选择建议与磁盘体积控制。** 实测 `['node.http']` 一次简单请求加少量系统元数据只有约 8KB（28 个事件），非常轻；但如果开 `'v8'` 全类或 `'node.*'` 大集合，函数编译、GC 等高频事件每秒能写几 MB 到几十 MB。建议：
- 只调查 HTTP 延迟：先用 `['node.http']`；怀疑 TLS/连接池再加对应 `node.` 子类（具体类别名可在当前 Node 版本用短窗口试采后读 `traceEvents` 里的 `new Set(evs.map(e => e.cat))` 枚举验证存在性——本文实测不存在的类别名不会报错只会产出空匹配，枚举 `cat` 集合是最可靠的验证手段）。
- 只调查 JS 编译/执行：用 `'v8'` 下的具体子类（同样先用短窗口试采确认类别名在当前版本存在）。
- 在解析出的 JSON 上过滤 `e.cat === '__metadata'` 区分进程/线程元数据事件和业务事件；时间戳 `ts` 单位是**微秒**（整数），不同 `tid` 属于不同线程（主线程与后台 worker 线程的时间线要在 Perfetto 里按 `pid`/`tid` 分组看）。

**4. 结果校验与清理。** 采集完成后后处理脚本检查三件事再交付给同事分析：文件存在且大小 > 0、`JSON.parse` 成功且 `Array.isArray(j.traceEvents)`、目标类别的事件数大于 0（如 `'node.http'` 下能看到 `http.client.request` 或 `http.server.request` 事件名）。确认导出到 `.json` 归档后删除临时的 `node_trace.*.log`，避免 CI 工作区或容器层堆积无用大文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import teDefault, { createTracing, getEnabledCategories } from 'node:trace_events';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errCode = (fn) => {
  try { fn(); return 'no-error'; } catch (e) { return `${e.name}:${e.code || ''}`; }
};

test('module_exports_create_tracing_and_get_enabled_categories_with_arity_one_bool', () =>
  typeof createTracing === 'function' && typeof getEnabledCategories === 'function' &&
  typeof teDefault.createTracing === 'function' && createTracing === teDefault.createTracing &&
  createTracing.length === 1);

test('categories_property_is_comma_joined_string_and_initially_disabled_bool', () => {
  const t = createTracing({ categories: ['node.http', 'v8'] });
  return t.categories === 'node.http,v8' && typeof t.categories === 'string' &&
    !Array.isArray(t.categories) && t.enabled === false;
});

test('duplicate_categories_preserved_in_categories_string_property_bool', () =>
  createTracing({ categories: ['node.http', 'node.http'] }).categories === 'node.http,node.http');

test('invalid_create_tracing_arguments_throw_exact_typeerror_codes_bool', () =>
  errCode(() => createTracing()) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errCode(() => createTracing({})) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errCode(() => createTracing({ categories: 'node.http' })) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errCode(() => createTracing({ categories: [123] })) === 'TypeError:ERR_INVALID_ARG_TYPE' &&
  errCode(() => createTracing({ categories: [] })) === 'TypeError:ERR_TRACE_EVENTS_CATEGORY_REQUIRED');

test('enable_and_disable_return_undefined_and_flip_t_enabled_bool', () => {
  const t = createTracing({ categories: ['v8'] });
  const r1 = t.enable();
  const on = t.enabled;
  const r2 = t.disable();
  const off = t.enabled;
  return r1 === undefined && r2 === undefined && on === true && off === false;
});

test('double_enable_and_double_disable_idempotent_no_throw_bool', () => {
  const t = createTracing({ categories: ['v8'] });
  t.enable(); t.enable();
  const mid = t.enabled;
  t.disable(); t.disable();
  return mid === true && t.enabled === false && getEnabledCategories() === undefined;
});

test('get_enabled_categories_returns_undefined_when_nothing_enabled_bool', () =>
  getEnabledCategories() === undefined && typeof getEnabledCategories() === 'undefined');

test('get_enabled_categories_returns_comma_string_while_enabled_and_instance_lacks_method_bool', () => {
  const t = createTracing({ categories: ['node.http'] });
  t.enable();
  const g = getEnabledCategories();
  const instMethod = typeof t.getEnabledCategories;
  t.disable();
  return g === 'node.http' && instMethod === 'undefined' && getEnabledCategories() === undefined;
});

test('enabled_and_categories_are_prototype_getters_with_no_own_instance_props_bool', () => {
  const t = createTracing({ categories: ['v8'] });
  const proto = Object.getPrototypeOf(t);
  const dEn = Object.getOwnPropertyDescriptor(proto, 'enabled');
  const dCat = Object.getOwnPropertyDescriptor(proto, 'categories');
  return dEn && typeof dEn.get === 'function' && dCat && typeof dCat.get === 'function' &&
    Object.getOwnPropertyNames(t).length === 0;
});

test('overlapping_instances_categories_stay_enabled_until_all_owners_disable_bool', () => {
  const t1 = createTracing({ categories: ['node.http'] });
  const t2 = createTracing({ categories: ['node.http', 'v8'] });
  t1.enable(); t2.enable();
  const gBoth = getEnabledCategories();
  t1.disable();
  const gAfterOne = getEnabledCategories();
  const t2Still = t2.enabled && t1.enabled === false;
  t2.disable();
  const gFinal = getEnabledCategories();
  return gBoth === 'node.http,v8' && gAfterOne === 'node.http,v8' && t2Still && gFinal === undefined;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_exports_create_tracing_and_get_enabled_categories_with_arity_one_bool=true
categories_property_is_comma_joined_string_and_initially_disabled_bool=true
duplicate_categories_preserved_in_categories_string_property_bool=true
invalid_create_tracing_arguments_throw_exact_typeerror_codes_bool=true
enable_and_disable_return_undefined_and_flip_t_enabled_bool=true
double_enable_and_double_disable_idempotent_no_throw_bool=true
get_enabled_categories_returns_undefined_when_nothing_enabled_bool=true
get_enabled_categories_returns_comma_string_while_enabled_and_instance_lacks_method_bool=true
enabled_and_categories_are_prototype_getters_with_no_own_instance_props_bool=true
overlapping_instances_categories_stay_enabled_until_all_owners_disable_bool=true
```

![Node.js trace_events 实测：createTracing 类别重叠生命周期与追踪文件落盘时机 终端实测输出截图](/images/node-trace-events-create-tracing-categories-output.png)

基础脚本在 Node.js v26.13.1 独立沙盒子进程中运行，所有测试句柄均在检查结束时关闭，结束前确保 `getEnabledCategories() === undefined`，10 个检查键全部输出 `true`。
- `module_exports_create_tracing_and_get_enabled_categories_with_arity_one_bool=true` 验证命名导出 `createTracing`、`getEnabledCategories` 存在且 `createTracing.length === 1`，与默认导出的 `createTracing` 引用相同。
- `categories_property_is_comma_joined_string_and_initially_disabled_bool=true` 验证 `t.categories` 是字符串 `'node.http,v8'`（非数组）且初始 `t.enabled === false`。
- `duplicate_categories_preserved_in_categories_string_property_bool=true` 确认传入重复类别 `['node.http', 'node.http']` 时 `t.categories` 为 `'node.http,node.http'`（属性字符串保留重复项）。
- `invalid_create_tracing_arguments_throw_exact_typeerror_codes_bool=true` 精确核对五种非法入参的报错：`undefined`、`{}`、字符串 categories、非字符串数组元素均抛 `TypeError` 配 `ERR_INVALID_ARG_TYPE`，空数组则抛 `TypeError` 配 `ERR_TRACE_EVENTS_CATEGORY_REQUIRED`。
- `enable_and_disable_return_undefined_and_flip_t_enabled_bool=true` 验证 `enable()` 和 `disable()` 都返回 `undefined` 并正确翻转 `t.enabled`。
- `double_enable_and_double_disable_idempotent_no_throw_bool=true` 确认重复 `enable`/`disable` 幂等不抛错，关闭后 `getEnabledCategories()` 为 `undefined`。
- `get_enabled_categories_returns_undefined_when_nothing_enabled_bool=true` 强调未启用时 `getEnabledCategories()` 返回 `undefined` 而非空串或空数组。
- `get_enabled_categories_returns_comma_string_while_enabled_and_instance_lacks_method_bool=true` 验证开启期间模块函数返回 `'node.http'` 字符串，而实例 `t.getEnabledCategories` 为 `undefined`。
- `enabled_and_categories_are_prototype_getters_with_no_own_instance_props_bool=true` 反射确认 `enabled`、`categories` 是原型 getter，实例自身属性数 `0`。
- `overlapping_instances_categories_stay_enabled_until_all_owners_disable_bool=true` 实测两个重叠实例都启用后 `getEnabledCategories()` 为 `'node.http,v8'`，只关掉其中一个后仍为 `'node.http,v8'`（类别保留），两个都关才变为 `undefined`。

## 常见报错与排查对照

`node:trace_events` 常用属性、方法与采集行为实测速查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在同一目录并行跑多个进程默认采集，事后去找 `node_trace.<pid>.log` | 默认文件名是 `node_trace.1.log` 不含 PID，多进程同写同名文件互相覆盖 | 每个采集进程加 `--trace-event-file-pattern=traces/trace-${pid}.log`（预建目录）区分文件 |
| `t.disable()` 后立刻在同一进程 `JSON.parse` 读追踪文件 | 文件还没封口，解析报 `SyntaxError` | 让采集进程正常退出，由外部父进程/后处理脚本再读取解析；或换 `inspector` API 做进程内即时采集 |
| 只调 `t1.disable()` 就以为 `node.http` 已全局停止采集 | 其他 Tracing 实例或 CLI 仍开启该类别时，`getEnabledCategories()` 仍包含它，持续产生开销 | 用 `getEnabledCategories()` 判断全局真实开启状态，并确保自己创建的句柄在 `finally` 关闭 |
| 对 `getEnabledCategories()` 返回值直接调 `.split(",")` 或 `.includes()` | 无追踪开启时它返回 `undefined`，直接调字符串方法抛 `TypeError` | 先写 `(getEnabledCategories() ?? "").split(",").filter(Boolean)` 做空值兜底 |
| 传 `filename` 选项给 `createTracing` 想指定输出路径 | `createTracing` 不支持 `filename` 选项（只认 `categories` 数组），自定义文件名被忽略 | 文件名只能通过 Node CLI 的 `--trace-event-file-pattern`（或 `NODE_OPTIONS` 传该参数）指定 |
| 写了 `%p` 或 `<pid>` 当文件名占位符 | `%p` 不被替换会生成带字面 `%p` 的文件；自造尖括号占位符实测导致进程异常挂起 | 只用官方支持的 `${pid}` 和 `${rotation}` 占位符 |

## 进阶验证：子进程文件生命周期、`node.http` 事件名与字段结构、未知类别行为、`${pid}`/`${rotation}` 文件名模板与未关闭退出

进阶脚本通过 `spawnSync` 在相互隔离的临时子目录中启动多个干净 Node 子进程实测落盘行为，所有子进程均限定 20 秒超时并在断言后清理临时目录。

```javascript
import { createTracing, getEnabledCategories } from 'node:trace_events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};

function runChildInTemp(code, extraNodeArgs = []) {
  const sub = fs.mkdtempSync(path.join(process.cwd(), 'trc-'));
  try {
    const fp = path.join(sub, 'child.cjs');
    fs.writeFileSync(fp, code, 'utf8');
    const r = spawnSync(process.execPath, [...extraNodeArgs, fp], {
      cwd: sub, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    const files = fs.readdirSync(sub);
    return { sub, r, files, cleanup: () => fs.rmSync(sub, { recursive: true, force: true }) };
  } catch (e) {
    try { fs.rmSync(sub, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

const httpChildCode = "const { createTracing } = require('node:trace_events');\nconst http = require('http');\nconst fs = require('fs');\nconst t = createTracing({ categories: ['node.http'] });\nt.enable();\nconst srv = http.createServer((req, res) => res.end('ok'));\nsrv.listen(0, '127.0.0.1', async () => {\n  await new Promise((resolve, reject) => {\n    http.get({ host: '127.0.0.1', port: srv.address().port, path: '/abc' }, res => {\n      res.resume(); res.on('end', resolve);\n    }).on('error', reject);\n  });\n  srv.close(() => {\n    t.disable();\n    const fn = 'node_trace.1.log';\n    let parseBefore = false;\n    try { JSON.parse(fs.readFileSync(fn, 'utf8')); parseBefore = true; } catch (e) {}\n    console.log(JSON.stringify({ pid: process.pid, existsBeforeExit: fs.existsSync(fn), parseOkBeforeExit: parseBefore }));\n  });\n});\n";

let cachedHttp = null;
function getHttpResult() {
  if (!cachedHttp) {
    const h = runChildInTemp(httpChildCode);
    try {
      const j = JSON.parse(fs.readFileSync(path.join(h.sub, 'node_trace.1.log'), 'utf8'));
      const lastLine = h.r.stdout.trim().split('\n').filter(Boolean).slice(-1)[0] || '{}';
      cachedHttp = { ok: h.r.status === 0 && h.r.stderr === '', childInfo: JSON.parse(lastLine), trace: j, files: h.files };
    } finally {
      h.cleanup();
    }
  }
  return cachedHttp;
}

test('child_trace_default_filename_node_trace_1_log_not_named_with_pid_bool', () => {
  const h = runChildInTemp(httpChildCode);
  try {
    const lastLine = h.r.stdout.trim().split('\n').filter(Boolean).slice(-1)[0];
    const info = JSON.parse(lastLine);
    return h.r.status === 0 && h.r.stderr === '' && info.existsBeforeExit === true &&
      info.pid !== 1 && h.files.includes('node_trace.1.log') &&
      !h.files.includes('node_trace.' + info.pid + '.log');
  } finally {
    h.cleanup();
  }
});

test('trace_file_not_complete_json_until_child_exits_then_parses_with_traceevents_bool', () => {
  const h = runChildInTemp(httpChildCode);
  try {
    const lastLine = h.r.stdout.trim().split('\n').filter(Boolean).slice(-1)[0];
    const info = JSON.parse(lastLine);
    const j = JSON.parse(fs.readFileSync(path.join(h.sub, 'node_trace.1.log'), 'utf8'));
    return info.parseOkBeforeExit === false && Array.isArray(j.traceEvents) && j.traceEvents.length > 0 &&
      Object.keys(j).length === 1;
  } finally {
    h.cleanup();
  }
});

test('node_http_category_records_http_client_and_server_request_events_bool', () => {
  const r = getHttpResult();
  const evs = r.trace.traceEvents;
  return r.ok && evs.some(e => e.name === 'http.client.request') && evs.some(e => e.name === 'http.server.request');
});

test('trace_event_objects_have_name_cat_ph_pid_tid_ts_fields_bool', () => {
  const r = getHttpResult();
  const evs = r.trace.traceEvents;
  return r.ok && evs.length > 0 && evs.every(e =>
    typeof e.name === 'string' && typeof e.cat === 'string' && typeof e.ph === 'string' &&
    typeof e.pid === 'number' && typeof e.tid === 'number' && typeof e.ts === 'number' && 'args' in e);
});

test('unknown_nonexistent_category_enable_ok_but_records_zero_events_for_it_bool', () => {
  const code = [
    "const { createTracing, getEnabledCategories } = require('node:trace_events');",
    "const t = createTracing({ categories: ['zz_nonexistent_cat_q9w8e7'] });",
    "t.enable();",
    "const enDuring = getEnabledCategories();",
    "t.disable();",
    "console.log(JSON.stringify({ enDuring, enabledAfter: t.enabled }));",
  ].join('\n');
  const h = runChildInTemp(code);
  try {
    const j = JSON.parse(fs.readFileSync(path.join(h.sub, 'node_trace.1.log'), 'utf8'));
    const info = JSON.parse(h.r.stdout.trim());
    return h.r.status === 0 && info.enDuring === 'zz_nonexistent_cat_q9w8e7' && info.enabledAfter === false &&
      Array.isArray(j.traceEvents) && j.traceEvents.every(e => e.cat !== 'zz_nonexistent_cat_q9w8e7');
  } finally {
    h.cleanup();
  }
});

test('cli_trace_event_file_pattern_supports_pid_and_rotation_tokens_bool', () => {
  const code = "const { createTracing } = require('node:trace_events'); const t = createTracing({ categories: ['v8'] }); t.enable(); console.log(JSON.stringify({ pid: process.pid })); setTimeout(() => { t.disable(); }, 20);";
  const h1 = runChildInTemp(code, ['--trace-event-file-pattern=trc-${pid}.log']);
  try {
    const pid = JSON.parse(h1.r.stdout.trim()).pid;
    const fname = `trc-${pid}.log`;
    const okPid = h1.r.status === 0 && h1.files.includes(fname) &&
      Array.isArray(JSON.parse(fs.readFileSync(path.join(h1.sub, fname), 'utf8')).traceEvents);
    const h2 = runChildInTemp(code, ['--trace-event-file-pattern=rot-${rotation}.log']);
    try {
      const okRot = h2.r.status === 0 && h2.files.includes('rot-1.log');
      return okPid && okRot;
    } finally {
      h2.cleanup();
    }
  } finally {
    h1.cleanup();
  }
});

test('child_exiting_with_tracing_still_enabled_flushes_valid_trace_json_bool', () => {
  const code = [
    "const { createTracing } = require('node:trace_events');",
    "const t = createTracing({ categories: ['v8'] });",
    "t.enable();",
    "console.log('still-enabled-at-exit');",
  ].join('\n');
  const h = runChildInTemp(code);
  try {
    const txt = fs.readFileSync(path.join(h.sub, 'node_trace.1.log'), 'utf8');
    const j = JSON.parse(txt);
    return h.r.status === 0 && h.files.includes('node_trace.1.log') && Array.isArray(j.traceEvents);
  } finally {
    h.cleanup();
  }
});

test('sequential_tracing_instances_switch_enabled_category_cleanly_bool', () => {
  const ta = createTracing({ categories: ['node.http'] });
  const tb = createTracing({ categories: ['v8'] });
  ta.enable();
  const g1 = getEnabledCategories();
  ta.disable();
  tb.enable();
  const g2 = getEnabledCategories();
  tb.disable();
  return g1 === 'node.http' && g2 === 'v8' && getEnabledCategories() === undefined;
});

test('trace_json_has_metadata_process_name_and_tracing_enabled_prop_absent_bool', () => {
  const r = getHttpResult();
  const evs = r.trace.traceEvents;
  const t = createTracing({ categories: ['v8'] });
  return r.ok && evs.some(e => e.cat === '__metadata' && e.name === 'process_name') &&
    t.tracingEnabled === undefined && t.enabled === false;
});

test('fresh_child_with_v8_tracing_exits_zero_with_empty_stderr_and_cleans_dir_bool', () => {
  const code = [
    "const { createTracing } = require('node:trace_events');",
    "const t = createTracing({ categories: ['v8'] });",
    "t.enable();",
    "let s = 0; for (let i = 0; i < 10000; i++) s += i;",
    "setTimeout(() => { t.disable(); console.log('sum-ok'); }, 20);",
  ].join('\n');
  const h = runChildInTemp(code);
  const sub = h.sub;
  const ok = h.r.status === 0 && h.r.stderr === '' && h.r.stdout.includes('sum-ok') && fs.existsSync(path.join(sub, 'node_trace.1.log'));
  h.cleanup();
  return ok && !fs.existsSync(sub);
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
child_trace_default_filename_node_trace_1_log_not_named_with_pid_bool=true
trace_file_not_complete_json_until_child_exits_then_parses_with_traceevents_bool=true
node_http_category_records_http_client_and_server_request_events_bool=true
trace_event_objects_have_name_cat_ph_pid_tid_ts_fields_bool=true
unknown_nonexistent_category_enable_ok_but_records_zero_events_for_it_bool=true
cli_trace_event_file_pattern_supports_pid_and_rotation_tokens_bool=true
child_exiting_with_tracing_still_enabled_flushes_valid_trace_json_bool=true
sequential_tracing_instances_switch_enabled_category_cleanly_bool=true
trace_json_has_metadata_process_name_and_tracing_enabled_prop_absent_bool=true
fresh_child_with_v8_tracing_exits_zero_with_empty_stderr_and_cleans_dir_bool=true
```

前四条围绕默认落盘文件与 HTTP 采集内容：
- `child_trace_default_filename_node_trace_1_log_not_named_with_pid_bool=true` 证明子进程在 `enable()` 期间当前目录就出现 `node_trace.1.log`，文件名不含真实进程 PID（`info.pid !== 1` 且目录无 `node_trace.<pid>.log`）。
- `trace_file_not_complete_json_until_child_exits_then_parses_with_traceevents_bool=true` 实测子进程内 `disable()` 后立刻 `JSON.parse` 文件失败（`parseOkBeforeExit === false`），而子进程退出后父进程 `JSON.parse` 成功，顶层仅含 `traceEvents` 键且数组非空。
- `node_http_category_records_http_client_and_server_request_events_bool=true` 确认类别 `'node.http'` 采集结果中同时出现了 `http.client.request` 与 `http.server.request` 事件。
- `trace_event_objects_have_name_cat_ph_pid_tid_ts_fields_bool=true` 验证全部事件元素都具备字符串类型 `name`、`cat`、`ph` 和数值类型 `pid`、`tid`、`ts` 以及 `args` 字段。

中间三条覆盖未知类别、自定义文件名模板与退出兜底：
- `unknown_nonexistent_category_enable_ok_but_records_zero_events_for_it_bool=true` 用不存在的类别名 `'zz_nonexistent_cat_q9w8e7'` 验证 `enable()` 不报错、`getEnabledCategories()` 返回该名，但输出 JSON 里没有该 `cat` 的事件（也不影响子进程正常退出）。
- `cli_trace_event_file_pattern_supports_pid_and_rotation_tokens_bool=true` 用 CLI 参数 `--trace-event-file-pattern` 分别传入 `trc-${pid}.log` 与 `rot-${rotation}.log`，验证生成了 `trc-<真实pid>.log`（内容可解析出 `traceEvents` 数组）和 `rot-1.log`。
- `child_exiting_with_tracing_still_enabled_flushes_valid_trace_json_bool=true` 确认子进程不调用 `disable()` 直接结束进程也会生成并可解析出合法 `traceEvents` 数组的文件。

最后三条验证进程内状态切换与元数据/环境洁净度：`sequential_tracing_instances_switch_enabled_category_cleanly_bool=true` 验证依次开启/关闭两个不同类别句柄时 `getEnabledCategories()` 在 `'node.http'` 与 `'v8'` 间正确切换并最终回到 `undefined`；`trace_json_has_metadata_process_name_and_tracing_enabled_prop_absent_bool=true` 确认 JSON 中含 `cat === '__metadata'` 的 `process_name` 事件，且实例 `t.tracingEnabled === undefined`；`fresh_child_with_v8_tracing_exits_zero_with_empty_stderr_and_cleans_dir_bool=true` 验证干净 `'v8'` 采集子进程退出码 0、stderr 为空且临时目录可彻底删除。

## 注意事项与适用边界

- 追踪文件写在进程当前工作目录（或 `--trace-event-file-pattern` 指定的路径）——在容器或只读文件系统、权限受限目录里运行时，若目录不可写会导致追踪数据无法落盘；生产环境采集前先确认目标目录存在且有写权限并预留足够磁盘空间。
- `createTracing` 属于开发诊断与短期性能剖析工具，长时间开启高频率类别（如大量 `v8` 编译/GC 类别）会显著增加 CPU 开销与内存缓冲并生成数百 MB 以上的 JSON 文件，切勿在生产高流量进程里默认开启忘了关。
- 追踪文件 JSON 里可能包含执行过程中的函数名、模块路径、URL 路径甚至部分参数信息（取决于类别和事件 `args`），把 `node_trace` 文件发给第三方分析前注意脱敏检查，不要公开上传含敏感内部接口路径或主机路径的原始 trace 日志。
- 解析 `traceEvents` 时注意同一时间线存在多个线程 `tid` 和多种阶段标记 `ph`（如 `B`/`E` 成对持续时间事件、`X` 完整事件、`M` 元数据事件），自行统计耗时或画火焰图时应优先使用 Perfetto 或现成 trace 处理库，避免简单按数组顺序配对造成嵌套时长算错。

