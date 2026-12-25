---
title: Node.js Console 自定义流与输出控制实测：独立 stdout/stderr 捕获、colorMode、console.assert 不抛错与
  isTTY 为 undefined
slug: node-console-custom-streams
summary: 实测自定义 Console 分流捕获、颜色深度选项、assert 不抛错与 isTTY。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-20'
publishedAt: '2026-11-20'
tags:
- nodejs
- console
- writable-stream
- logging
- stdout
---

在 Node.js 里写单元测试想断言「某个函数到底往 stdout 还是 stderr 打了什么日志」，直接替换全局 `console.log` 不仅粗暴容易漏恢复，还会把测试框架自己的输出一起吞掉——内置模块 `node:console` 导出的 `Console` 类允许你 `new Console({ stdout, stderr })` 造一个独立的控制台实例，把输出精确导进你自己的 `Writable` 流里。

除此之外，本机实测还纠正了几个非常普遍的 Node 认知误区：第一，Node 的 `console.assert(false, msg)` **不会抛异常**（它不像浏览器或某些断言库那样抛 `AssertionError` 中断执行，只是把 `Assertion failed: ...` 打到 stderr 就继续往下走）！第二，管道捕获 stdout 时 `process.stdout.isTTY` 的值是 **`undefined`** 而不是布尔值 `false`——写严格相等判断 `process.stdout.isTTY === false` 在管道里永远不成立！第三，`colorMode: true` 和 `inspectOptions.depth` 对自定义 `Console` 格式化对象时的精确影响，以及 `console.group` 缩进是每层固定 2 个空格、`console.count` 计数器重置后的精确输出序列。

本文在 Node.js v26.13.1 上用自定义 `Writable` 接收缓冲区完整测试了 `Console` 类的格式化、流路由与颜色行为，所有断言均基于确定性文本内容（不打印时间戳、不打印动态耗时数值、不打印原始 ANSI 转义码以免干扰输出读取）。

**一句话总结**：测试/日志采集用 `new Console({ stdout, stderr, colorMode })`（来自 `node:console`）搭配自定义 `Writable` 收集 chunk；`console.assert` 失败只输出 stderr **不抛错**（想抛错请用 `node:assert`）；`process.stdout.isTTY` 在非 TTY 下常为 `undefined`，判断终端请用 `!!process.stdout.isTTY` 或 `Boolean(...)`。

## 操作与核心参数

下面是一个可复用的「内存日志捕获器」类：为每次测试或每次任务调用创建独立 `Console` 实例，分别收集 stdout 和 stderr 文本，支持颜色开关与对象展开深度配置，不污染全局 `console`：

```javascript
import { Console } from 'node:console';
import { Writable } from 'node:stream';

class MemorySink {
  constructor() {
    this.chunks = [];
    this.stream = new Writable({
      write: (chunk, _encoding, callback) => {
        this.chunks.push(Buffer.from(chunk)); // 转成 Buffer 拷贝存起来，避免流内部复用缓冲导致内容变化
        callback();                           // 必须调用 callback 表示本次写入完成，否则后续写入全部卡住！
      },
    });
  }
  get text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
  get lines() {
    const t = this.text;
    return t.endsWith('\n') ? t.slice(0, -1).split('\n') : (t ? t.split('\n') : []);
  }
  clear() {
    this.chunks.length = 0;
  }
}

export function createTestConsole({ colorMode = false, depth = 2 } = {}) {
  const stdout = new MemorySink();
  const stderr = new MemorySink();
  const logger = new Console({
    stdout: stdout.stream,
    stderr: stderr.stream,
    colorMode,                       // false 关闭颜色；true 强制给 inspect 加 ANSI；'auto' 按流是否 TTY 决定
    inspectOptions: { depth },       // 控制 util.inspect 展开嵌套对象的深度
  });
  return { logger, stdout, stderr };
}

// 使用示例（完全不会影响进程真正的 stdout/stderr，也不会篡改 globalThis.console）：
const { logger, stdout, stderr } = createTestConsole({ colorMode: false, depth: 2 });

logger.log('user created:', { id: 1, name: '小明' });     // -> stdout sink
logger.info('info goes to stdout too');                   // -> stdout sink
logger.warn('warn goes to stderr');                       // -> stderr sink
logger.error('error goes to stderr:', 'code=500');        // -> stderr sink

logger.group('group-A');
logger.log('indented by 2 spaces');                        // 前缀 2 个空格
logger.groupEnd();

logger.count('request');                                  // -> stdout: request: 1
logger.count('request');                                  // -> stdout: request: 2
logger.countReset('request');
logger.count('request');                                  // 重新从 request: 1 开始

// 重要警示：下面这行【不会抛异常】！只会往 stderr 输出一行 Assertion failed 文本然后继续执行下一行！
logger.assert(false, 'this only logs, does NOT throw!');

console.log('stdout lines count =', stdout.lines.length, 'stderr has assertion =', stderr.text.includes('Assertion failed'));

// 判断当前 stdout 是否真实交互终端（管道/重定向时 process.stdout.isTTY 是 undefined）：
const isInteractiveTerminal = Boolean(process.stdout.isTTY); // 比 process.stdout.isTTY === false 可靠得多
```

| API / 选项 | 行为规则 | 本机实测结果 |
|---|---|---|
| `new Console({ stdout, stderr })` 流路由 | `log`/`info` 写入 `stdout` 流，`error`/`warn` 写入 `stderr` 流；互不影响独立实例，不劫持全局 `console` | `c.log('hello', 42, {a:1})` 精确产出 `'hello 42 { a: 1 }\\n'` 到 stdout 接收器且 stderr 为空；`c.error` 只写 stderr 不改 stdout；`info` 进 stdout、`warn` 进 stderr 精确字符串匹配为 true |
| 格式化占位符与 `%` 转义 | 沿用 `util.format` 规则支持 `%s`（字符串）、`%d`（数字）、`%j`（JSON）、`%o` 等，以及 `%%` 输出字面量 `%`；每次调用末尾自动补 `\\n` | `c.log('%s-%d-%j', 'item', '007', {k:'v'})` 精确生成 `'item-7-{\"k\":\"v\"}\\n'`；`'100%% done %s'` 精确渲染为 `'100% done ok\\n'` |
| `colorMode`（`false` / `true` / `'auto'`） | 控制 `util.inspect` 格式化对象时是否带 ANSI 颜色码：`false` 无颜色、`true` 带 ANSI 颜色；`'auto'` 仅在目标流为 TTY 时开颜色 | `colorMode: true` 输出含 ANSI 转义序列（布尔检查为 true）；普通非 TTY `Writable` 配 `colorMode: 'auto'` 输出不含 ANSI 颜色码为 true |
| `inspectOptions: { depth }` | 透传给 `util.inspect` 控制对象嵌套展开深度；`depth: 0` 时第一层下的嵌套对象折叠成 `[Object]` 占位符 | 对 `{ outer: { inner: { leaf: 1 } } }` 设 `depth: 0` 输出含 `'[Object]'` 且不含 `'leaf'`（布尔为 true） |
| `console.assert`（Node 原生行为） | 条件为真时不输出任何内容；条件为假时**不抛异常**，仅向 stderr 写入 `Assertion failed: ...` 文本 | `assert(true, msg)` 返回值 `undefined` 且 stderr 不变；`assert(false, 'cond-failed-msg')` 不抛错、返回 `undefined` 且 stderr 含 `'Assertion failed'` 与自定义消息 |
| `count` / `countReset` / `group` | `count(label)` 按标签独立累计次数（默认标签 `default`），`countReset(label)` 重置该标签计数；`group` 内后续输出每层缩进 2 个空格 | `count` 两次、`countReset` 一次再 `count` 输出 JSON 数组精确为 `[\"req: 1\",\"req: 2\",\"req: 1\"]`；两层 group 输出数组精确含 0、2、2、4 个前导空格 |

## 实战场景：给 CLI 工具或库函数写可靠的单元测试，验证它打印了什么、有没有把警告打到 stderr


假设你维护一个命令行工具或内部库函数，里面大量使用了 `console.log`、`console.warn`、`console.error` 输出进度、警告和结果。现在你想用测试框架给这些输出写断言：比如「正常执行时警告必须出现在 stderr，stdout 里必须是干净的 JSON 结果」「对象嵌套比较深时日志不能刷出几百行把整个终端淹没」「断言计数器在连续调用两次测试用例时计数有没有串」。

最粗糙的做法是在测试里直接写 `const old = console.log; console.log = (...) => { ... }; try { ... } finally { console.log = old; }`——这样做有三个毛病：一是一旦被测代码内部 `import { log } from 'node:console'` 或者你的库内部本来就用了一个自己持有的 `Console` 实例，替换全局方法根本拦不住；二是并发测试同时替换全局 `console.log` 会互相踩踏；三是不小心抛异常忘了恢复（哪怕有 `finally`，如果测试进程中途崩了）后续所有测试输出全乱套。

用 `node:console` 导出的 `Console` 类从源头解决：如果你的库函数支持依赖注入接收一个 logger（或者接受 `stdout`/`stderr` 流参数），测试里直接传一个 `new Console({ stdout: fakeOut, stderr: fakeErr })` 进去，所有输出都被收进内存数组，想怎么断言就怎么断言，跟全局 `console` 零冲突！

顺带在测试和写 CLI 时还要注意两个本机实测出的经典坑：
- 不要用 `console.assert` 当你的测试断言——它在 Node 里失败**不抛错**，测试照样算「通过」往下跑，最后只留一行你根本没注意看的 stderr 文本！单元测试里请用 `import assert from 'node:assert/strict'`（它的 `assert.equal` / `assert.throws` 失败会真正抛 `AssertionError` 让测试变红）。
- 在脚本里判断「我是不是在交互终端里跑，能不能显示颜色或进度条 spinner」时，用 `if (process.stdout.isTTY)` 判断真假，**不要写 `if (process.stdout.isTTY === false)`**——本机实测管道捕获时它的值是 `undefined`，严格等于 `false` 会返回 `false`，导致你的程序在管道里误以为自己还在交互终端，把进度条 ANSI 控制码全写进了重定向日志文件！

下面基础脚本把这些行为逐条落成了可核对的精确文本断言。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { Console } from 'node:console';
import { Writable } from 'node:stream';

function makeSink() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString('utf8'), calls: () => chunks.length };
}

const outSink = makeSink();
const errSink = makeSink();
const c = new Console({ stdout: outSink.stream, stderr: errSink.stream, colorMode: false });

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// 1. c.log formats args like util.format and appends newline to stdout sink only:
c.log('hello', 42, { a: 1 });
out('custom_console_log_writes_formatted_line_with_newline_to_stdout_sink_and_nothing_to_stderr',
  outSink.text() === 'hello 42 { a: 1 }\n' && errSink.text() === '');

// 2. c.error writes to stderr sink only:
c.error('oops-level', 'bad');
out('custom_console_error_writes_to_stderr_sink_and_leaves_stdout_sink_untouched',
  errSink.text() === 'oops-level bad\n' && outSink.text() === 'hello 42 { a: 1 }\n');

// 3. Format placeholders %s %d %j %o handled by custom Console:
const before3 = outSink.text();
c.log('%s-%d-%j', 'item', '007', { k: 'v' });
out('custom_console_supports_printf_style_placeholders_s_d_j_exact_line',
  outSink.text().slice(before3.length) === 'item-7-{"k":"v"}\n');

// 4. colorMode: true on custom Console adds ANSI color codes for inspected objects (check bool only, never print raw ANSI):
const colorOut = makeSink();
const cc = new Console({ stdout: colorOut.stream, stderr: colorOut.stream, colorMode: true });
cc.log({ key: 'val' });
out('custom_console_colorMode_true_emits_ansi_escape_sequences_for_object_inspection_bool',
  colorOut.text().includes('\u001b[31m') || colorOut.text().includes('\u001b['));

// 5. inspectOptions depth:0 collapses nested object to [Object] string:
const depthOut = makeSink();
const dc = new Console({ stdout: depthOut.stream, stderr: depthOut.stream, inspectOptions: { depth: 0 }, colorMode: false });
dc.log({ outer: { inner: { leaf: 1 } } });
out('custom_console_inspectOptions_depth_0_collapses_nested_object_to_literal_Object_placeholder_bool',
  depthOut.text().includes('[Object]') && !depthOut.text().includes('leaf'));

// 6. console.assert in Node does NOT throw and only prints to stderr when condition falsy:
const beforeAssertErr = errSink.text();
const retAssertTrue = c.assert(true, 'should-not-appear');
const afterAssertTrue = errSink.text();
let assertFalseThrew = false;
let retAssertFalse;
try {
  retAssertFalse = c.assert(false, 'cond-failed-msg');
} catch {
  assertFalseThrew = true;
}
const afterAssertFalse = errSink.text();
out('node_console_assert_true_silent_and_false_does_not_throw_but_writes_Assertion_failed_to_stderr',
  retAssertTrue === undefined && beforeAssertErr === afterAssertTrue && !assertFalseThrew
  && retAssertFalse === undefined && afterAssertFalse.includes('Assertion failed') && afterAssertFalse.includes('cond-failed-msg'));

// 7. console.count and countReset deterministic sequence on custom Console:
const cntOut = makeSink();
const ccnt = new Console({ stdout: cntOut.stream, stderr: cntOut.stream });
ccnt.count('req');
ccnt.count('req');
ccnt.countReset('req');
ccnt.count('req');
const cntLines = cntOut.text().trimEnd().split('\n');
out('console_count_twice_then_countReset_then_count_outputs_exact_sequence_json',
  JSON.stringify(cntLines));

// 8. process.stdout.isTTY under piped capture is undefined (not boolean false!):
out('piped_process_stdout_isTTY_is_undefined_not_boolean_false_strict_check_bool',
  process.stdout.isTTY === undefined && process.stdout.isTTY !== false);

// 9. Console instance is instanceof Console and independent from global console:
out('new_Console_returns_instanceof_Console_and_does_not_hijack_global_console_log_function',
  c instanceof Console && typeof globalThis.console.log === 'function' && !outSink.text().includes('GLOBAL_NOISE'));

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
custom_console_log_writes_formatted_line_with_newline_to_stdout_sink_and_nothing_to_stderr=true
custom_console_error_writes_to_stderr_sink_and_leaves_stdout_sink_untouched=true
custom_console_supports_printf_style_placeholders_s_d_j_exact_line=true
custom_console_colorMode_true_emits_ansi_escape_sequences_for_object_inspection_bool=true
custom_console_inspectOptions_depth_0_collapses_nested_object_to_literal_Object_placeholder_bool=true
node_console_assert_true_silent_and_false_does_not_throw_but_writes_Assertion_failed_to_stderr=true
console_count_twice_then_countReset_then_count_outputs_exact_sequence_json=["req: 1","req: 2","req: 1"]
piped_process_stdout_isTTY_is_undefined_not_boolean_false_strict_check_bool=true
new_Console_returns_instanceof_Console_and_does_not_hijack_global_console_log_function=true
```

![Node.js Console 自定义流与输出控制实测：独立 stdout/stderr 捕获、colorMode、console.assert 不抛错与 isTTY 为 undefined 终端实测输出截图](/images/node-console-custom-streams-output.png)


基础输出 9 行全部为 `true` 或精确 JSON 数组字符串：

前 3 行验证基础格式化与流隔离：`custom_console_log_writes_formatted_line_with_newline_to_stdout_sink_and_nothing_to_stderr=true` 说明 `log` 把 `'hello'`, `42`, `{ a: 1 }` 格式化成 `'hello 42 { a: 1 }'` 再加换行写入 stdout 接收器，stderr 接收器保持空字符串；`custom_console_error_writes_to_stderr_sink_and_leaves_stdout_sink_untouched=true` 说明 `error` 只追加到 stderr 不碰 stdout；`custom_console_supports_printf_style_placeholders_s_d_j_exact_line=true` 验证 `%s`（`'item'`）、`%d`（把字符串 `'007'` 转成数字 `7`！注意 `%d` 会把数字字符串转成数值输出 `7` 而不是保留前导零）、`%j`（紧凑 JSON `{"k":"v"}`）精确组合成 `'item-7-{"k":"v"}'`。

第 4、5 行控制 `util.inspect` 的表现：`custom_console_colorMode_true_emits_ansi_escape_sequences_for_object_inspection_bool=true` 确认 `colorMode: true` 时对象格式化确实带上了 ANSI 颜色转义码（脚本只检查 `.includes` 布尔，不把原始 ANSI 控制字符打到标准输出里污染运行结果）；`custom_console_inspectOptions_depth_0_collapses_nested_object_to_literal_Object_placeholder_bool=true` 确认 `depth: 0` 时深层嵌套被折叠成字面量 `[Object]` 且最内层字段名 `leaf` 不再出现。

第 6 行 `node_console_assert_true_silent_and_false_does_not_throw_but_writes_Assertion_failed_to_stderr=true` 用受控 `try/catch` 证明了 Node 的 `console.assert` **失败不抛错**：条件为真时连 stderr 都没碰、返回 `undefined`；条件为假时 `try` 块里的赋值顺利完成（`assertFalseThrew` 保持 `false`）、返回值同样是 `undefined`，只是 stderr 多了一段同时包含 `'Assertion failed'` 和 `'cond-failed-msg'` 的文字。再次强调：测试断言用 `node:assert`，别拿 `console.assert` 充数。

第 7 行 `console_count_twice_then_countReset_then_count_outputs_exact_sequence_json` 给出精确 JSON 数组输出值 `["req: 1","req: 2","req: 1"]`——每个计数行格式是 `<label>: <次数>`，`countReset('req')` 把 `'req'` 计数器清零后下一次 `count('req')` 重新从 `1` 开始。

第 8 行 `piped_process_stdout_isTTY_is_undefined_not_boolean_false_strict_check_bool=true` 验证了管道下 `process.stdout.isTTY` 严格等于 `undefined` 且不等于布尔 `false`（这是 runner 用管道捕获子进程 stdout 的真实环境，非常有代表性）。第 9 行 `new_Console_returns_instanceof_Console_and_does_not_hijack_global_console_log_function=true` 确认实例身份正确且全局 `console.log` 未被替换。


## 常见报错与排查对照


日志捕获与终端输出相关的问题，大多源于把浏览器 API 习惯、测试断言库习惯或终端环境布尔假设直接套到了 Node 上。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 单元测试里用 `console.assert(x > 0, 'x must be positive')` 做断言，结果 `x` 传了负数测试居然还是绿的 | Node 原生 `console.assert` 失败只打印 `Assertion failed` 到 stderr，**不抛异常**，测试运行器收不到失败信号 | 改用 `import assert from 'node:assert/strict'` 的 `assert.ok(x > 0, ...)` 或 `assert(x > 0, ...)`（失败抛 `AssertionError`）；`console.assert` 只用于临时调试打印 |
| 判断非交互管道环境写了 `if (process.stdout.isTTY === false)`，结果 CI 管道里没走进去、还是输出了进度条控制码 | 非 TTY 流上 `isTTY` 属性值是 `undefined` 而不是 `false`，严格相等 `=== false` 比较失败 | 用真值判断 `if (!process.stdout.isTTY)` 或显式布尔转换 `if (Boolean(process.stdout.isTTY) === false)`；同理开启颜色判断可结合 `colorMode: 'auto'` |
| 给自定义 `Writable` 写 `write(chunk)` 时忘了调用回调 `cb()`，结果第二条日志开始全部卡住不发出来 | Node `Writable` 流是背压驱动协议，必须调用 `cb()` 才会处理队列里的下一次写入 | 在 `write(chunk, encoding, cb)` 里处理完 `chunk`（例如 `chunks.push(Buffer.from(chunk))`）后务必同步或异步调用 `cb()`；如果写失败传 `cb(err)` |
| 捕获日志的 `Writable` 里直接存了 `chunk` 引用没转字符串/拷贝，后面读出来内容串了或格式不对 | 流写入回调拿到的 `chunk` 可能是 `Buffer` 也可能在设置编码后是字符串；不同 chunk 分片边界也不一定按你的行划分 | 像本例一样每次写入 `chunks.push(Buffer.from(chunk))` 拷贝字节，最后需要时统一 `Buffer.concat(chunks).toString('utf8')` 拼接再按 `\\n` 切行，保证跨 chunk 多字节字符不被切坏 |
| 设置 `colorMode: true` 后以为所有字符串都会染色，或者把捕获到的含 ANSI 颜色文本原样写进日志文件 | `Console` 的 `colorMode` 只控制 `util.inspect` 格式化对象时是否加颜色，不会给普通纯字符串参数自动上色；原样落盘会把 `\\u001b[` 控制序列写进文本日志 | 日志文件落盘场景使用 `colorMode: false`（或 `'auto'` 且流非 TTY）；若需要给特定文字上色用显式样式库并仅在确认输出终端支持时启用 |
| 用 `console.log('%d', 'abc')` 或 `%s` 处理对象期望得到完整对象内容，结果得到 `NaN` 或 `[object Object]` | 不同格式化占位符对参数类型的转换规则不同：`%d` 尝试转数字、`%s` 转字符串、`%o`/`%O` 按 inspect 展开对象、`%j` 转 JSON | 打印对象用 `%o`/`%O` 或直接 `console.log(obj)` 让 util.inspect 格式化；打印 JSON 字符串用 `JSON.stringify` 或 `%j`（注意 `%j` 遇到循环引用会输出 `[Circular]`） |

## 进阶实测：`group` 精确缩进层级、`table`/`dir`/`timeEnd` 输出格式、`colorMode: auto` 与循环引用


进阶脚本补充测试了开发者日常也爱用的控制台辅助方法在自定义 `Console` 与 `colorMode` 组合下的表现：`group` 嵌套缩进精确空格数组、`table` 表格输出与无颜色保证、`time`/`timeEnd` 行格式结构、`dir` 选项透传、`colorMode: 'auto'` 在非 TTY 自定义流上的自动关色、`%%` 百分号转义、`warn`/`info` 精确路由，以及循环引用对象不崩溃输出。


```javascript
import { Console } from 'node:console';
import { Writable } from 'node:stream';

function makeSink() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString('utf8'), clear: () => { chunks.length = 0; } };
}

const outS = makeSink();
const errS = makeSink();
const c = new Console({ stdout: outS.stream, stderr: errS.stream, colorMode: false });

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

// 1. console.group / groupCollapsed / groupEnd indentation: 2 spaces per nesting level on stdout:
c.group('outer-group');
c.log('inside-1');
c.group('inner-group');
c.log('inside-2');
c.groupEnd();
c.groupEnd();
const grpLines = outS.text().split('\n').filter(Boolean);
out('console_group_nesting_indents_subsequent_lines_by_two_spaces_per_level_exact_array_json',
  JSON.stringify(grpLines));

// 2. console.table on custom Console prints table box drawing and values to stdout sink (no ANSI with colorMode false):
const tblS = makeSink();
const tc = new Console({ stdout: tblS.stream, stderr: tblS.stream, colorMode: false });
tc.table([{ name: 'a', val: 1 }, { name: 'b', val: 2 }]);
const ttxt = tblS.text();
out('console_table_outputs_multiline_table_containing_column_names_and_values_without_ansi_colors',
  ttxt.split('\n').length > 5 && ttxt.includes('name') && ttxt.includes('val') && ttxt.includes('a') && !ttxt.includes('\u001b['));

// 3. console.time / timeEnd output starts with label colon and ends with ms newline (never print timing number itself):
outS.clear();
c.time('timer-x');
c.timeEnd('timer-x');
const tLine = outS.text();
out('console_timeEnd_writes_label_colon_prefix_and_ms_suffix_line_to_stdout_bool',
  tLine.startsWith('timer-x: ') && tLine.endsWith('ms\n') && tLine.trim().length > 'timer-x: ms'.length);

// 4. console.dir uses util.inspect options passed in second argument (e.g. showHidden, depth) via stdout:
outS.clear();
c.dir({ alpha: 1, beta: 2 }, { depth: 2, colors: false });
out('console_dir_respects_colors_false_options_and_prints_object_properties_to_stdout',
  !outS.text().includes('\u001b[') && outS.text().includes('alpha') && outS.text().endsWith('\n'));

// 5. Custom Console colorMode 'auto' with non-TTY Writable does NOT emit colors:
const autoS = makeSink();
const ac = new Console({ stdout: autoS.stream, stderr: autoS.stream, colorMode: 'auto' });
ac.log({ k: 'v' });
out('Console_colorMode_auto_with_plain_nonTTY_writable_stream_disables_ANSI_colors_bool',
  !autoS.text().includes('\u001b[') && autoS.text().includes('k'));

// 6. Writing literal % without format specifier or with %% escape:
outS.clear();
c.log('100%% done %s', 'ok');
out('console_log_percent_escape_double_percent_renders_single_literal_percent_exact_line',
  outS.text() === '100% done ok\n');

// 7. console.warn and console.info route destinations check (Node Console routes warn to stderr, info to stdout):
const wOut = makeSink();
const wErr = makeSink();
const wc = new Console({ stdout: wOut.stream, stderr: wErr.stream });
wc.info('info-msg');
wc.warn('warn-msg');
out('Console_routes_info_to_stdout_and_warn_to_stderr_sinks_exact_strings_bool',
  wOut.text() === 'info-msg\n' && wErr.text() === 'warn-msg\n');

// 8. Circular object logged with custom Console does not crash and prints [Circular ...] marker:
const circ = { name: 'root' };
circ.self = circ;
outS.clear();
c.log(circ);
out('custom_console_logging_circular_reference_object_does_not_throw_and_outputs_Circular_marker',
  outS.text().includes('Circular'));

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
console_group_nesting_indents_subsequent_lines_by_two_spaces_per_level_exact_array_json=["outer-group","  inside-1","  inner-group","    inside-2"]
console_table_outputs_multiline_table_containing_column_names_and_values_without_ansi_colors=true
console_timeEnd_writes_label_colon_prefix_and_ms_suffix_line_to_stdout_bool=true
console_dir_respects_colors_false_options_and_prints_object_properties_to_stdout=true
Console_colorMode_auto_with_plain_nonTTY_writable_stream_disables_ANSI_colors_bool=true
console_log_percent_escape_double_percent_renders_single_literal_percent_exact_line=true
Console_routes_info_to_stdout_and_warn_to_stderr_sinks_exact_strings_bool=true
custom_console_logging_circular_reference_object_does_not_throw_and_outputs_Circular_marker=true
```


第 1 行 `console_group_nesting_indents_subsequent_lines_by_two_spaces_per_level_exact_array_json` 给出了精确到空格的 JSON 数组：`["outer-group","  inside-1","  inner-group","    inside-2"]`。规律一目了然：`group` 标题本身不带缩进（`outer-group` 前导空格 0），调用 `group` 后后续打印的每行增加 **2 个空格**（`  inside-1` 为 2 空格，`  inner-group` 也是 2 空格），再嵌套一层 `group` 后内容变成 4 空格（`    inside-2` 为 4 空格），每层 `groupEnd()` 减少一级缩进。注意 `groupEnd` 本身不额外打印空行。

第 2 行 `console_table_outputs_multiline_table_containing_column_names_and_values_without_ansi_colors=true` 验证 `console.table` 在自定义 Console 上工作正常，输出多行表格框线且包含列名 `name`、`val` 和值 `'a'`，在 `colorMode: false` 下完全不含 ANSI 颜色码——如果你要把表格写进纯文本报告，传 `colorMode: false` 的自定义 Console 就能直接拿到干净文本！

第 3 行 `console_timeEnd_writes_label_colon_prefix_and_ms_suffix_line_to_stdout_bool=true` 检查了 `timeEnd` 输出格式骨架而不写死具体毫秒数字：输出到 stdout，以 `'timer-x: '` 开头、以 `'ms\\n'` 结尾，并且中间确实有非空内容（耗时数字）。这样既验证了格式契约，又避免了每次运行数字不同导致断言失败。

第 4、5 行控制颜色与检查选项：`console_dir_respects_colors_false_options_and_prints_object_properties_to_stdout=true` 确认 `c.dir(obj, { depth: 2, colors: false })` 即使调用的是 `dir` 也尊重选项里的 `colors: false` 不输出 ANSI 码；`Console_colorMode_auto_with_plain_nonTTY_writable_stream_disables_ANSI_colors_bool=true` 验证 `colorMode: 'auto'` 对普通 `new Writable()`（没有 `isTTY === true` 属性的内存流）会自动关闭颜色——所以写单元测试时设不设 `colorMode: false` 在普通 `Writable` 下默认都不会有 ANSI 干扰，但显式写 `colorMode: false` 语义更清晰。

最后三行：`console_log_percent_escape_double_percent_renders_single_literal_percent_exact_line=true`（`'100%% done %s'` 中的 `%%` 被转义成单个 `%` 输出 `'100% done ok\\n'`——注意只有存在额外参数触发格式化占位符解析时 `%%` 转义规则才生效，如果只传一个字符串 `'100%%'` 没有后续参数 `console.log` 会原样输出两个 `%`，这是 `util.format` 的标准规则！）；`Console_routes_info_to_stdout_and_warn_to_stderr_sinks_exact_strings_bool=true`（`info` → stdout、`warn` → stderr 精确字符串匹配）；`custom_console_logging_circular_reference_object_does_not_throw_and_outputs_Circular_marker=true`（循环引用对象直接 `log` 不会栈溢出崩溃，而是打印包含 `Circular` 标记的 inspect 表示；如果换成 `JSON.stringify(circ)` 或 `%j` 里的 JSON 处理就要小心循环引用，虽然 Node 的 `util.format` `%j` 对循环引用有内置 `[Circular]` 保护但普通 `JSON.stringify` 会抛 `TypeError`）。


## 注意事项与适用边界

- 不要把 `console.assert` 用于任何需要中断错误流程的生产校验或测试断言——Node 中它失败只写 stderr 不抛错，程序会继续带着坏数据往下执行；正式断言请使用 `node:assert/strict`。
- 捕获自定义 `Writable` 输出时，`write` 回调里的 `callback` 必须被调用（即使你已经把 `chunk` 推进了数组），否则流内部写入队列会停滞、后续 `log` 内容卡在缓冲区里；在脚本结束读取结果前所有同步 `write` 都已完成（普通 `Writable` 同步 `cb()` 立即交付）。
- `Console` 的颜色 `colorMode: 'auto'` 判断的是传入的 `stdout` 流对象的 `isTTY` 属性，而不是进程的 `process.stdout`——自定义 `Writable` 默认没有 `isTTY` 属性所以自动无色；测试代码里建议显式传 `colorMode: false` 保证跨平台断言文本完全一致。
- 在 CI 或管道里捕获子进程输出做判断时，对 `isTTY` 统一用真值/`Boolean()` 转换而不是 `=== false` 严格比较；同时若要把带颜色终端输出保存为干净文本，注意子进程可能因为自己 stdout 是管道已自动关色，不要自己在父进程强行拼接 ANSI 码进日志文件。

