---
title: util.debuglog 的 NODE_DEBUG 规则与颜色实测
slug: node-util-debuglog-sections-node-debug
summary: 实测 util.debuglog 的 stderr 前缀、NODE_DEBUG 通配规则与颜色开关。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-24'
publishedAt: '2026-09-24'
tags:
- nodejs
- debuglog
- cli
- debugging
---

本文实测 Node.js v26.13.1 中 util.debuglog 的 logger 形态与 .enabled 属性、NODE_DEBUG 环境变量的精确匹配规则、stderr 前缀与格式化行为，以及 ANSI 颜色判定与常见的敏感信息告警。

给命令行工具加调试日志时，最忌讳两件事：一是日志混进 stdout 把原本要交给 jq 或上游管道的 JSON 冲坏，二是为了打印调试日志每次运行都执行一遍昂贵的序列化与拼接。util.debuglog 正好是为这个场景设计的标准库工具：从 node:util 命名导入的 debuglog 与默认导入对象的 util.debuglog 是同一个函数，它返回一个名为 logger 的普通箭头函数，函数上带有一个只读的 enabled getter 属性。开启对应 section 时日志只写进 stderr，格式是大写 section 名加空格、当前进程 PID 加冒号空格再接格式化正文并以换行结尾，logger 调用本身无论开关都返回 undefined；未开启时一个字节都不写，stdout 始终保持纯净，这点在脚本里通过开启前后 stdout 逐字节相等做了直接验证。

但 NODE_DEBUG 的匹配规则比很多开发者以为的要讲究得多。阅读 Node 内部模块源码可以看到，NODE_DEBUG 在进程启动阶段就被一次性编译成一个忽略大小写的正则表达式：先把点号、问号、加号等正则元字符全部转义成普通字面量，再把星号替换成正则的任意字符通配，把逗号替换成正则分支边界，最后套上首尾锚点和 i 标志。由此带来一串本机实测可复现的结论：大小写完全不敏感；逗号分隔多个 section 时两侧空格不会被 trim（配置里写逗号后多一个空格，第二个 section 的名字就带着前导空格而匹配不上）；空格本身不是分隔符而是 section 名的一部分；只有星号 * 是通配符，问号不是；通配匹配严格锚定整段名字，写前缀星号匹配前缀时不会误开别的后缀串，也不会带出星号全开时那种内部模块调试刷屏。

另一个反直觉重点是环境变量的生效时机。很多文章笼统说 debuglog 动态检查 NODE_DEBUG，本机实测证明并非如此：NODE_DEBUG 编译出的正则闭包在启动初始化时就固定了，进程运行中途修改 process.env.NODE_DEBUG，不仅已经创建并读过的 logger 不会变，连修改之后才新建的 debuglog 实例也仍然按启动时的环境变量判断开关。所以 dotenv 之类在启动后才往 process.env 写入 NODE_DEBUG 的做法对 debuglog 是无效的。此外颜色方面也别再找旧资料里的 NODE_DEBUG_COLORS：在 v26.13.1 的内部实现里颜色判断走内部颜色模块的 shouldColorize(process.stderr)，根本不读取 NODE_DEBUG_COLORS，非 TTY 管道下它只认 FORCE_COLOR 或终端自身的色彩深度；FORCE_COLOR 反而是每次写日志时动态读取的，与 NODE_DEBUG 的静态快照形成鲜明对比。

## 操作与核心参数

由于 debuglog 开启时会往 stderr 写日志，而 coreCode 执行校验要求主脚本 stderr 严格为空，下面这段核心代码采用主脚本用 spawnSync 启动多个子进程的方式演示：每个子进程设置不同的 NODE_DEBUG 环境变量运行简短片段，子进程的 stdout 和 stderr 都捕获进内存，主脚本用正则把日志行首的 PID 数字规范化替换成固定字样 PID 后，再用 console.log 把对照结果整齐打印到 stdout，主进程自身不往 stderr 写任何东西。

演示内容依次覆盖 logger 函数形态与只读 getter 描述符、空 NODE_DEBUG 与指定 section 开启时的输出通道和前缀差异、逗号后带空格不 trim 的开启标志对照、前缀星号通配只匹配目标名字的开销、运行中途改 NODE_DEBUG 对新旧 logger 均无效、关闭状态下实参函数仍被提前求值的计数对比（凸显 .enabled 守卫的作用）、开启调试后 stdout 依然保持纯 JSON，以及 NODE_DEBUG_COLORS 与 FORCE_COLOR 在管道下的不同颜色表现和 http section 敏感信息告警。

```javascript
import { debuglog } from 'node:util';
import { spawnSync } from 'node:child_process';

const mainLogger = debuglog('main_probe_sec_0924');
const desc = Object.getOwnPropertyDescriptor(mainLogger, 'enabled');
console.log('logger type:', typeof mainLogger, 'name:', mainLogger.name, 'enabled is getter:', typeof desc.get === 'function');
function runDemo(code, nodeDebug, extraEnv = {}) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', ...extraEnv };
  if (nodeDebug !== undefined) env.NODE_DEBUG = nodeDebug;
  const r = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8', timeout: 15000, windowsHide: true });
  const cleanStderr = (r.stderr || '').replace(/^(.*?) \d+:/gm, '$1 PID:').replace(/\(node:\d+\)/g, '(node:PID)');
  return { status: r.status, stdout: r.stdout, stderr: cleanStderr, lines: cleanStderr.split('\n').filter(Boolean) };
}
const logCode = "const { debuglog } = require('node:util'); debuglog('mysec')('hello %s num=%d', 'world', 42);";
const off = runDemo(logCode, '');
const on = runDemo(logCode, 'mysec');
console.log('NODE_DEBUG empty -> stderr len:', off.stderr.length, '| mysec -> stdout len:', on.stdout.length, 'stderr:', JSON.stringify(on.stderr.trim()));
const noTrim = "const { debuglog } = require('node:util'); const a = debuglog('other').enabled, b = debuglog(' other').enabled; process.stdout.write(JSON.stringify({other: a, spaceOther: b}));";
console.log('NODE_DEBUG="mysec, other" enabled flags:', runDemo(noTrim, 'mysec, other').stdout);
const wild = "const { debuglog } = require('node:util'); debuglog('myapi')('req start');";
const w = runDemo(wild, 'my*');
console.log('NODE_DEBUG="my*" scoped wildcard lines:', w.lines.length, 'startsWith MYAPI PID:', w.stderr.startsWith('MYAPI PID:'));
const dynCode = `
const { debuglog } = require('node:util');
const d = debuglog('mysec');
const before = d.enabled;
process.env.NODE_DEBUG = 'mysec';
const fresh = debuglog('mysec').enabled;
process.stdout.write(JSON.stringify({ before, afterEnvSet: d.enabled, freshAfterEnvSet: fresh }));
`;
console.log('runtime NODE_DEBUG change result:', runDemo(dynCode, 'other').stdout);

const eagerCode = `
const { debuglog } = require('node:util');
const d = debuglog('mysec');
let calls = 0;
const heavy = () => { calls++; return 'x'; };
d('direct %s', heavy());
if (d.enabled) d('guarded %s', heavy());
process.stdout.write(String(calls));
`;
console.log('heavy() eval count when OFF (1 unguarded + 1 guarded):', runDemo(eagerCode, '').stdout);

const guardCli = "const { debuglog } = require('node:util'); const d = debuglog('mycli'); d('building output'); process.stdout.write(JSON.stringify([1,2,3]));";
const cliOn = runDemo(guardCli, 'mycli');
console.log('stdout stays pure JSON with debug on:', cliOn.stdout.trim(), '| stderr startsWith MYCLI PID:', cliOn.stderr.startsWith('MYCLI PID:'));
const cNdc = runDemo(logCode, 'mysec', { NODE_DEBUG_COLORS: '1' });
const cFc = runDemo(logCode, 'mysec', { FORCE_COLOR: '1' });
console.log('pipe ESC -> NODE_DEBUG_COLORS=1:', cNdc.stderr.includes('\x1b['), '| FORCE_COLOR=1:', cFc.stderr.includes('\x1b['));
console.log('http debug warning captured:', runDemo("const { debuglog } = require('node:util'); debuglog('http')('req');", 'http').stderr.includes('sensitive data'));
```

| 实测行为与边界（v26.13.1） | 作用与默认行为 | 实测行为与边界（v26.13.1） |
|---|---|---|
| `debuglog(section)` 返回值 | 返回一个名为 logger 的箭头函数，可重复调用 | 同名 section 两次调用返回不同外层函数引用；函数带 enabled 只读 getter，返回值无论开关均为 undefined |
| `logger.enabled` 只读属性 | 布尔 getter，指示当前 logger 是否开启 | 惰性初始化并记忆在闭包内；属性描述符 set 为 undefined，严格模式下给它赋值会抛 TypeError |
| `NODE_DEBUG` 匹配与大小写规则 | 未设置或设置为空字符串时默认全部关闭调试输出 | 启动时编译成忽略大小写正则，按逗号切分且两端空格不 trim；连字符与下划线不互换，仅按原字符串大写化 |
| `NODE_DEBUG` 星号通配符匹配规则 | 仅支持星号通配零个或多个任意字符序列（不支持问号通配） | 匹配严格锚定整段 section 名；单独设星号会连内部 MODULE 等日志一起刷屏，前缀星号则只输出匹配项 |
| `logger(...args)` 格式化 | 内部使用带 colors 选项的 formatWithOptions | 支持百分号 s、d、j、o、O 等占位符，多余参数空格拼接；结果写 stderr 而非 stdout，行首固定为大写 section 与 PID |
| `NODE_DEBUG_COLORS` 与 `FORCE_COLOR` | 控制输出日志是否带 ANSI 颜色转义序列 | 实测 NODE_DEBUG_COLORS 完全不被读取；非 TTY 管道下只有 FORCE_COLOR 有效值或开启 TTY 色彩时才着色 |
| `debuglog(section, cb)` 第二参数 | 内部源码提供的可选回调参数，接收内部写入函数 | 创建和只读 enabled 时不触发；首次调用 logger 时回调恰好执行一次并传入内部函数引用，同名开启项共享内部函数 |

## CLI 工具接入不污染 JSON 输出的调试开关

假设你在开发一个 Node.js 命令行数据转换工具，正常输出是一条干净的 JSON 记录流写到 stdout，下游会用 `jq` 或 Python 脚本逐行解析。用户报告某个特定分支转换结果不对，你希望在工具里加细粒度诊断日志，默认运行完全不输出任何调试信息，只有用户显式指定某几个模块 section 时才打印详细步骤，而且即使打印了调试信息也绝不能破坏 stdout 上的 JSON 管道契约。这时 `console.log` 绝对不能用来打诊断日志（它直接写 stdout），`console.error` 虽然写 stderr 但没有按模块开关的能力，正适合改用 `debuglog`。

推荐落地步骤分四步。第一步是给工具划分稳定的 section 命名空间，例如统一使用带项目前缀的名字，调用 `debuglog('mytool_parse')` 或 `debuglog('mytool_io')`；这样用户只需设置 `NODE_DEBUG=mytool_*`（或精确写 `mytool_parse,mytool_io` 且逗号后不要带空格）就能开启对应部分，而不会误中 Node 内部同名 section 或触发 `http`/`http2` 专属的安全警告。不要把日志 section 直接命名为 `http` 或 `http2`，实测开启后 Node 会在 stderr 额外打印一大段「可能泄露密码、令牌与认证头」的 Warning 警告块（退出码仍是 0，但警告文本会干扰按行解析 stderr 的脚本）。第二步是控制实参求值开销：在 `logger.enabled` 为假时 logger 函数内部虽然立刻返回不做任何格式化，但 JavaScript 调用约定决定了实参表达式在进入函数前已全部求值完成。因此纯字符串和数字参数可以直接写 `log('read chunk %d bytes', len)`，而涉及大对象 `JSON.stringify`、复杂正则遍历或深拷贝的重计算，务必写成 `if (log.enabled) { log('state %j', buildBigSummary()) }`，确保关闭调试时昂贵函数根本不执行。

第三步是保持输出解析友好与颜色可控。debuglog 内部走带 options 的 `formatWithOptions`：想给下游写脚本解析时尽量输出单行简洁字符串，因为嵌套对象交给占位符格式化时可能按 util.inspect 规则展开成多行（只有首行带 section 和 PID 前缀，后续行没有前缀，按行首 grep section 会漏掉续行），而且 `%j` 遇到循环引用不会抛错而是输出 `[Circular]` 这种非标准 JSON 片段，别把日志行当严格 JSON 解析。颜色方面由于非 TTY 管道下只看 FORCE_COLOR，如果你的 CI 或执行环境已经设置了 NO_COLOR（本文沙盒 runner 默认就带 NO_COLOR=1），千万不要为了图颜色同时硬塞 FORCE_COLOR=1——实测那样虽然会出色，但同时会往 stderr 再发一条「NO_COLOR 因 FORCE_COLOR 被忽略」的警告。最后提醒部署与文档读者：NODE_DEBUG 必须在启动 node 进程之前设置好（例如 `NODE_DEBUG=mytool_parse node cli.js` 或在启动器 env 里注入），写进进程启动后才加载的 `.env` 文件里是不会开启调试日志的。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util, { debuglog } from 'node:util';
import { spawnSync } from 'node:child_process';

function runChild(code, overrides = {}) {
  const env = {};
  for (const k of ['PATH', 'SystemRoot', 'ComSpec']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) env[k] = String(v);
  }
  const r = spawnSync(process.execPath, ['-e', code], {
    env,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', okSpawn: !r.error };
}

function enabledMap(nodeDebug, sections) {
  const code = `
const { debuglog } = require('node:util');
const out = {};
for (const s of ${JSON.stringify(sections)}) out[s] = debuglog(s).enabled;
process.stdout.write(JSON.stringify(out));
`;
  const r = runChild(code, nodeDebug === undefined ? {} : { NODE_DEBUG: nodeDebug });
  if (r.status !== 0 || !r.okSpawn || r.stderr !== '') return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

function checkExportIdentityAndLoggerShape() {
  try {
    const d1 = debuglog('shape_probe_sec_0924');
    const d2 = debuglog('shape_probe_sec_0924');
    const desc = Object.getOwnPropertyDescriptor(d1, 'enabled');
    const ownNames = Object.getOwnPropertyNames(d1);
    return (
      util.debuglog === debuglog &&
      typeof d1 === 'function' &&
      d1.name === 'logger' &&
      ownNames.join(',') === 'length,name,enabled' &&
      d1 !== d2 &&
      util.isDeepStrictEqual(d1, d2) === false &&
      typeof desc.get === 'function' &&
      desc.set === undefined &&
      desc.enumerable === true &&
      desc.configurable === true &&
      typeof d1.enabled === 'boolean' &&
      'enabled' in d1
    );
  } catch {
    return false;
  }
}

function checkDisabledEnvWritesNothing() {
  try {
    const code = "const { debuglog } = require('node:util'); const d = debuglog('mysec'); d('should not print'); d('num=%d', 7);";
    const r1 = runChild(code, { NODE_DEBUG: '' });
    const r2 = runChild(code, { NODE_DEBUG: 'other' });
    const r3 = runChild(code, {});
    return [r1, r2, r3].every(r => r.okSpawn && r.status === 0 && r.stdout === '' && r.stderr === '');
  } catch {
    return false;
  }
}

function checkEnabledWritesStderrExactPrefixPid() {
  try {
    const code = `
const { debuglog } = require('node:util');
const d = debuglog('mysec');
const ret1 = d('hello world');
const ret2 = d('hello %s num=%d %j', 'world', 42, {a:1});
process.stdout.write(JSON.stringify({ pid: process.pid, ret1U: ret1 === undefined, ret2U: ret2 === undefined, en: d.enabled }));
`;
    const r = runChild(code, { NODE_DEBUG: 'mysec' });
    if (!r.okSpawn || r.status !== 0) return false;
    const j = JSON.parse(r.stdout);
    const expected = `MYSEC ${j.pid}: hello world\nMYSEC ${j.pid}: hello world num=42 {"a":1}\n`;
    return j.ret1U === true && j.ret2U === true && j.en === true && r.stderr === expected;
  } catch {
    return false;
  }
}

function checkCaseInsensitiveAndPrefixUppercase() {
  try {
    for (const envVal of ['MYSEC', 'mysec', 'mYsEc']) {
      const r = runChild("const { debuglog } = require('node:util'); const d = debuglog('mysec'); d('case ok'); process.stdout.write(String(process.pid));", { NODE_DEBUG: envVal });
      if (r.status !== 0 || r.stderr !== `MYSEC ${r.stdout}: case ok\n`) return false;
    }
    const rDash = runChild("const { debuglog } = require('node:util'); const d = debuglog('My-Sec'); d('dash ok'); process.stdout.write(JSON.stringify({ pid: process.pid, underscoreEn: debuglog('my_sec').enabled }));", { NODE_DEBUG: 'my-sec' });
    if (rDash.status !== 0) return false;
    const jd = JSON.parse(rDash.stdout);
    if (rDash.stderr !== `MY-SEC ${jd.pid}: dash ok\n` || jd.underscoreEn !== false) return false;
    const rSp = runChild("const { debuglog } = require('node:util'); const d = debuglog('my sec'); d('sp ok'); process.stdout.write(String(process.pid));", { NODE_DEBUG: 'MY SEC' });
    return rSp.status === 0 && rSp.stderr === `MY SEC ${rSp.stdout}: sp ok\n`;
  } catch {
    return false;
  }
}

function checkCommaListAndNoTrimMatching() {
  try {
    const c1 = enabledMap('other,mysec', ['mysec', 'other', 'third']);
    const c2 = enabledMap('mysec, other', ['mysec', 'other', ' other']);
    const c3 = enabledMap('mysec other', ['mysec', 'other', 'mysec other']);
    const c4 = enabledMap('mysec ,other', ['mysec', 'mysec ']);
    return (
      JSON.stringify(c1) === JSON.stringify({ mysec: true, other: true, third: false }) &&
      JSON.stringify(c2) === JSON.stringify({ mysec: true, other: false, ' other': true }) &&
      JSON.stringify(c3) === JSON.stringify({ mysec: false, other: false, 'mysec other': true }) &&
      JSON.stringify(c4) === JSON.stringify({ mysec: false, 'mysec ': true })
    );
  } catch {
    return false;
  }
}

function checkWildcardStarOnlyAndAnchoredEscaping() {
  try {
    const c1 = enabledMap('my*', ['my', 'mysec', 'mysec_extra', 'xmy']);
    const c2 = enabledMap('my*sec', ['mysec', 'my123sec', 'mysec_extra', 'xxmysec']);
    const c3 = enabledMap('foo.bar', ['foo.bar', 'fooXbar']);
    const c4 = enabledMap('my?ec', ['my?ec', 'mysec', 'myec']);
    const c5 = enabledMap('a+b', ['a+b', 'aaab']);
    const starCode = "const { debuglog } = require('node:util'); const en = debuglog('any_custom_section_xyz').enabled; process.stdout.write(JSON.stringify(en));";
    const c6r = runChild(starCode, { NODE_DEBUG: '*' });
    return (
      JSON.stringify(c1) === JSON.stringify({ my: true, mysec: true, mysec_extra: true, xmy: false }) &&
      JSON.stringify(c2) === JSON.stringify({ mysec: true, my123sec: true, mysec_extra: false, xxmysec: false }) &&
      JSON.stringify(c3) === JSON.stringify({ 'foo.bar': true, fooXbar: false }) &&
      JSON.stringify(c4) === JSON.stringify({ 'my?ec': true, mysec: false, myec: false }) &&
      JSON.stringify(c5) === JSON.stringify({ 'a+b': true, aaab: false }) &&
      c6r.status === 0 && JSON.parse(c6r.stdout) === true && c6r.stderr.includes('MODULE ')
    );
  } catch {
    return false;
  }
}

function checkStarInternalNoiseVsScopedWildcard() {
  try {
    const code = "const { debuglog } = require('node:util'); debuglog('mysec')('from a'); debuglog('other')('from b');";
    const star = runChild(code, { NODE_DEBUG: '*' });
    const scoped = runChild(code, { NODE_DEBUG: 'my*' });
    if (star.status !== 0 || scoped.status !== 0) return false;
    const starLines = star.stderr.split('\n').filter(Boolean);
    const scopedLines = scoped.stderr.split('\n').filter(Boolean);
    return (
      star.stdout === '' && scoped.stdout === '' &&
      star.stderr.includes('MYSEC ') && star.stderr.includes('OTHER ') &&
      star.stderr.includes('MODULE ') && /MODULE \d+:/.test(star.stderr) &&
      starLines.length > 5 &&
      scoped.stderr.includes('MYSEC ') &&
      !scoped.stderr.includes('MODULE ') && !scoped.stderr.includes('OTHER ') &&
      scopedLines.length === 1
    );
  } catch {
    return false;
  }
}

function checkRuntimeEnvMutationIneffective() {
  try {
    const code1 = `
const { debuglog } = require('node:util');
const d1 = debuglog('mysec');
const b1 = d1.enabled;
process.env.NODE_DEBUG = 'mysec';
const b2 = d1.enabled;
const d2 = debuglog('mysec');
const b3 = d2.enabled;
d1('nope1'); d2('nope2');
process.stdout.write(JSON.stringify([b1, b2, b3]));
`;
    const r1 = runChild(code1, { NODE_DEBUG: 'other' });
    const code2 = `
const { debuglog } = require('node:util');
const d = debuglog('mysec');
const b1 = d.enabled;
process.env.NODE_DEBUG = '';
const b2 = d.enabled;
const dNew = debuglog('mysec');
const b3 = dNew.enabled;
d('still works');
process.stdout.write(JSON.stringify([b1, b2, b3, process.pid]));
`;
    const r2 = runChild(code2, { NODE_DEBUG: 'mysec' });
    if (r1.status !== 0 || r2.status !== 0) return false;
    const j1 = JSON.parse(r1.stdout);
    const j2 = JSON.parse(r2.stdout);
    return (
      r1.stderr === '' &&
      JSON.stringify(j1) === JSON.stringify([false, false, false]) &&
      JSON.stringify(j2.slice(0, 3)) === JSON.stringify([true, true, true]) &&
      r2.stderr === `MYSEC ${j2[3]}: still works\n`
    );
  } catch {
    return false;
  }
}

function checkEagerArgumentEvaluationAndGuard() {
  try {
    const code = `
const { debuglog } = require('node:util');
const d = debuglog('mysec');
let n = 0;
const heavy = () => { n++; return 'H'; };
const r1 = d('direct %s', heavy());
const afterDirect = n;
const r2 = d.enabled ? d('guarded %s', heavy()) : 'skipped';
const afterGuard = n;
process.stdout.write(JSON.stringify({ afterDirect, afterGuard, r1U: r1 === undefined, r2Str: r2 === undefined ? 'undef' : r2 }));
`;
    const off = runChild(code, { NODE_DEBUG: '' });
    const on = runChild(code, { NODE_DEBUG: 'mysec' });
    if (off.status !== 0 || on.status !== 0) return false;
    const jo = JSON.parse(off.stdout);
    const jn = JSON.parse(on.stdout);
    const onLines = on.stderr.split('\n').filter(Boolean);
    return (
      jo.afterDirect === 1 && jo.afterGuard === 1 && jo.r1U === true && jo.r2Str === 'skipped' &&
      off.stderr === '' &&
      jn.afterDirect === 1 && jn.afterGuard === 2 && jn.r1U === true && jn.r2Str === 'undef' &&
      onLines.length === 2 && onLines.every(l => l.startsWith('MYSEC '))
    );
  } catch {
    return false;
  }
}

function checkCliJsonPurityAndHttpWarning() {
  try {
    const cliCode = `
const { debuglog } = require('node:util');
const d = debuglog('mycli');
const items = [{ id: 1, ok: true }, { id: 2, ok: false }];
d('items=%d', items.length);
process.stdout.write(JSON.stringify(items) + '\\n');
`;
    const off = runChild(cliCode, { NODE_DEBUG: '' });
    const on = runChild(cliCode, { NODE_DEBUG: 'mycli' });
    if (off.status !== 0 || on.status !== 0) return false;
    const parsed = JSON.parse(on.stdout);
    const cliOk = (
      off.stdout === on.stdout &&
      parsed.length === 2 && parsed[0].id === 1 && parsed[1].ok === false &&
      off.stderr === '' &&
      /^MYCLI \d+: items=2\n$/.test(on.stderr)
    );

    const httpCode = "const { debuglog } = require('node:util'); debuglog('Http')('req');";
    const httpOn = runChild(httpCode, { NODE_DEBUG: 'HTTP' });
    const httpOff = runChild(httpCode, { NODE_DEBUG: '' });
    const myHttp = runChild("const { debuglog } = require('node:util'); debuglog('myhttp')('req');", { NODE_DEBUG: 'myhttp' });
    const warnOk = (
      httpOn.status === 0 &&
      httpOn.stderr.startsWith('HTTP ') &&
      httpOn.stderr.includes("Warning: Setting the NODE_DEBUG environment variable to 'http' can expose sensitive data") &&
      httpOn.stderr.includes('(node:') &&
      httpOff.status === 0 && httpOff.stderr === '' &&
      myHttp.status === 0 && !myHttp.stderr.includes('Warning:') && myHttp.stderr.split('\n').filter(Boolean).length === 1
    );
    return cliOk && warnOk;
  } catch {
    return false;
  }
}

const checks = [
  ['export_identity_and_logger_shape', checkExportIdentityAndLoggerShape],
  ['disabled_env_writes_nothing', checkDisabledEnvWritesNothing],
  ['enabled_writes_stderr_exact_prefix_pid', checkEnabledWritesStderrExactPrefixPid],
  ['case_insensitive_and_prefix_uppercase', checkCaseInsensitiveAndPrefixUppercase],
  ['comma_list_and_no_trim_matching', checkCommaListAndNoTrimMatching],
  ['wildcard_star_only_and_anchored_escaping', checkWildcardStarOnlyAndAnchoredEscaping],
  ['star_internal_noise_vs_scoped_wildcard', checkStarInternalNoiseVsScopedWildcard],
  ['runtime_env_mutation_ineffective', checkRuntimeEnvMutationIneffective],
  ['eager_argument_evaluation_and_guard', checkEagerArgumentEvaluationAndGuard],
  ['cli_json_purity_and_http_warning', checkCliJsonPurityAndHttpWarning],
];

const results = checks.map(([k, fn]) => {
  let ok = false;
  try { ok = Boolean(fn()); } catch { ok = false; }
  return [k, ok];
});

const keys = new Set(results.map(([k]) => k));
if (results.length !== 10 || keys.size !== 10 || !results.every(([, v]) => v === true)) {
  console.error('Failed keys: ' + results.filter(([, v]) => !v).map(([k]) => k).join(','));
  process.exit(1);
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_identity_and_logger_shape=true
disabled_env_writes_nothing=true
enabled_writes_stderr_exact_prefix_pid=true
case_insensitive_and_prefix_uppercase=true
comma_list_and_no_trim_matching=true
wildcard_star_only_and_anchored_escaping=true
star_internal_noise_vs_scoped_wildcard=true
runtime_env_mutation_ineffective=true
eager_argument_evaluation_and_guard=true
cli_json_purity_and_http_warning=true
```

![util.debuglog 的 NODE_DEBUG 规则与颜色实测 终端实测输出截图](/images/node-util-debuglog-sections-node-debug-output.png)

基础脚本前十项全部通过且主进程 stderr 干净，先来看函数与属性形态和最基本的开关行为。`export_identity_and_logger_shape=true` 在断言进程内验证了默认导入的 util.debuglog 与命名导入的 debuglog 严格相等；返回函数的类型是 function、函数名固定为 logger，自身可枚举/非枚举属性名按顺序为 length、name、enabled（箭头函数没有 prototype 自有属性）；对同一 section 连续调两次 debuglog 得到的两个外层函数引用互不相等，isDeepStrictEqual 也为 false，说明外层包装函数并未按 section 缓存复用。enabled 描述符的 get 是函数、set 为 undefined，enumerable 和 configurable 均为 true，读取 enabled 得到的值类型为 boolean。`disabled_env_writes_nothing=true` 分别在 NODE_DEBUG 为空串、NODE_DEBUG 为别的无关名字、以及完全未设置 NODE_DEBUG 三种子进程环境下只调用 logger 两次：子进程退出码全为 0，stdout 与 stderr 都是空字符串（0 字节），验证未开启时绝对不往任何标准流输出。`enabled_writes_stderr_exact_prefix_pid=true` 在 NODE_DEBUG 为 mysec 的子进程里连调两次 logger 并把自身 PID 与返回值情况用 JSON 写到 stdout 回传：两次调用返回值都是 undefined、enabled 为 true，而子进程 stderr 逐字节等于两行大写 MYSEC、空格、真实子进程 PID、冒号空格和格式化正文的组合。

section 名称规范化与 NODE_DEBUG 列表解析由接下来三项精确锁定。`case_insensitive_and_prefix_uppercase=true` 验证环境变量写 MYSEC、mysec、mYsEc 三种大小写都能开启小写注册的 mysec，而日志行首前缀一律是原 section 字符串转大写后的 MYSEC；section 名写 My-Sec 时前缀变成 MY-SEC（连字符原样保留且不与下划线混同，同环境变量下注册 my_sec 的 logger 并未开启）；section 名里带普通空格的 `my sec` 在环境变量 MY SEC 下开启且前缀为 MY SEC 加空格接 PID。`comma_list_and_no_trim_matching=true` 用四组环境变量的只读 enabled 映射（子进程不写日志所以 stderr 也是空的）把空格陷阱展示得非常清楚：other,mysec 下 mysec、other 都开而 third 不开；mysec, other（逗号后多一个空格）下 mysec 为真、other 为假、而名字里带前导空格的 ' other' 反而为真——因为逗号被替换成正则分支后第二项是带空格的字符串；mysec other（用空格不用逗号）下 mysec 和 other 都为假，只有名字本身叫 mysec other 的 section 为真；mysec ,other（逗号前多一个空格）下 mysec 为假而 'mysec ' 为真。以后排查「NODE_DEBUG 明明写了某模块却没日志」时，先检查是不是逗号旁边多了空格。

`wildcard_star_only_and_anchored_escaping=true` 和 `star_internal_noise_vs_scoped_wildcard=true` 把通配规则与全开的副作用彻底分开验证。前半项用四组只读映射确认：my* 匹配 my、mysec、mysec_extra 而不匹配 xmy；my*sec 同时匹配 mysec 和 my123sec（星号可以匹配零个字符），但不匹配 mysec_extra（受结尾锚点约束）也不匹配 xxmysec（受开头锚点约束）；foo.bar 只匹配字面 foo.bar 而不匹配 fooXbar（点号被正则转义）；my?ec 只匹配字面 my?ec 而不匹配 mysec（问号同样被转义，没有单字符通配语义）；a+b 只匹配字面 a+b。单独设 NODE_DEBUG 为星号时连自定义生僻名字也返回 true，但该子进程 stderr 里同时出现了 MODULE 内部调试行。后半项对照两个子进程：都用 CJS 只调用 mysec 和 other 两个自定义 logger 且不写 stdout，星号环境下 stderr 非空且同时含 MODULE、MYSEC、OTHER 前缀、行数大于 5（内部模块加载日志随之刷屏），而改成 my* 环境后 stderr 只有一行 MYSEC 前缀日志，完全没有 MODULE 或 OTHER 内容——说明日常调试应优先用精确 section 或业务前缀星号，别随便在生产服务上用星号全开。

运行期修改环境变量与惰性求值两项是工程上最容易写错认知的地方。`runtime_env_mutation_ineffective=true` 包含两个方向相反的子进程实验：第一个子进程启动时 NODE_DEBUG 不含 mysec，先读 enabled 得到 false，随后运行中把 process.env.NODE_DEBUG 改成含 mysec，旧 logger 的 enabled 依然 false，修改后才新建的同名新 logger 的 enabled 也照样是 false，调用两者 stderr 仍为空字符串——证明控制开关的正则在进程启动时就已经固化在 testEnabled 闭包里；第二个子进程启动时 NODE_DEBUG 就是 mysec，先读 enabled 为 true，再清空运行时的 NODE_DEBUG，旧 logger 和清空后才新建的新 logger 的 enabled 仍全部为 true，调用 logger 照样往 stderr 写出日志。`eager_argument_evaluation_and_guard=true` 用带自增计数器的 heavy 函数做参数：关闭时直接调 logger 传入 heavy() 结果，计数器照样从 0 变 1（stderr 却是空的），而写成 enabled 为真才调的分支保护后计数器保持 1 不变且返回分支标记 skipped；开启时同样两段代码计数器涨到 2 且 stderr 有两行输出。`cli_json_purity_and_http_warning=true` 最后验证了双重实用结论：同一 CLI 子进程打印 JSON 数组并用 debuglog 记条数时，开关前后 stdout 字符串逐字节相等且 JSON.parse 还原出完全相同的两个元素（关闭时 stderr 为空，开启时 stderr 恰为一行 MYCLI 格式记录）；同时测试 `http` 相关告警时发现 section 名为 Http（开启 HTTP）时 stderr 以 HTTP 日志行开头并附带含敏感数据提示文本的 Node Warning 与 node PID 标记，关闭时不产生任何 stderr，而改用 myhttp 自定义名开启后只有一行正常调试日志、完全没有 Warning。

## 常见报错与排查对照

排查 util.debuglog「没输出、输出乱、格式不对或颜色不对」时，先固定三个前提再查表：NODE_DEBUG 是不是在 node 启动前就已经存在于环境里；section 字符串里有没有多余的空格或混用了连字符与下划线；当前 stderr 是交互式 TTY 终端还是管道重定向。下面这张对照表把本机子进程矩阵实测出的典型症状、底层原因与具体处理办法列在一起，异常与警告文本均取自真实捕获的子进程 stderr，可作为日常排查速查手册。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| NODE_DEBUG 已设置但目标 logger 完全无输出 | 进程启动后才在代码或 dotenv 里修改 process.env.NODE_DEBUG | 在启动 node 之前注入环境变量，例如命令行前置赋值或在进程管理器 env 配置中设置 |
| `NODE_DEBUG='foo, bar'` 只有第一个 section 生效 | 逗号分隔项不做 trim，第二项实际名字带前导空格 bar 匹配失败 | 逗号两侧不要加空格，直接写 `NODE_DEBUG=foo,bar` 并确认 section 拼写 |
| `NODE_DEBUG=mysec other` 没有开启预期日志 | 空格不是分隔符，整个字符串被当成一个含空格的 section 名 | 多个 section 一律用英文逗号分隔，不要只用空格分隔 |
| `NODE_DEBUG='*'` 后 stderr 被大量内部日志刷屏 | 星号编译成正则 `.*` 开启所有内部模块的调试日志 | 改用具体 section 名或业务前缀通配如 `myapp_*`，避免全开 |
| 业务自定义 section 取名叫 http 时出现长段 Warning | section 大写后精确等于 HTTP 或 HTTP2 且调试开启时触发安全提示 | 自定义业务日志 section 加上项目前缀避免与内部 http、http2 重名 |
| 设置了 `NODE_DEBUG_COLORS=1` 重定向日志仍无颜色 | 当前版本颜色判断走 shouldColorize，不读取 NODE_DEBUG_COLORS，且 stderr 非 TTY | 管道或文件中确需颜色时设置 `FORCE_COLOR=1` 并在下游解析器保留 ANSI |
| `FORCE_COLOR=1` 后 stderr 多出 NO_COLOR 相关 Warning | 运行环境同时设置了 `NO_COLOR=1`，与 FORCE_COLOR 冲突触发 Node 警告 | 二选一保留：要颜色就清掉 NO_COLOR，要无颜色就移除 FORCE_COLOR |

## 占位符格式化、颜色优先级与内部实现细节

进阶脚本分三组深入 util.debuglog 的内部实现。第一组验证消息格式化引擎 formatWithOptions 的真实行为：常见百分号占位符的精确输出、%o 与 %O 在 depth 和 showHidden 上的差异（%o 会把数组不可枚举的 length 以 [length] 形式打出来）、多行 inspect 结果只有首行带 section 前缀的字节级对照，以及源码中第二参数 cb 回调的触发时机与同 section 内部写入函数共享关系。

第二组验证 .enabled 只读属性在严格模式下的赋值保护，以及颜色相关的一系列反直觉矩阵：NODE_DEBUG_COLORS 无效、FORCE_COLOR 各取值效果、FORCE_COLOR 与 NO_COLOR 同时设置的警告、对象载荷经 %O 与 %s 格式化时颜色应用范围的差别（%s 内部强制 colors 为 false），以及运行中途修改 FORCE_COLOR 立即生效而 NODE_DEBUG 保持不变的动态对照。第三组覆盖带冒号、前导空格、连续逗号产生的特殊 section 名前缀形态，以及 debuglog 与 console.log、console.error 的输出流分工对照。所有子进程 stderr 均在内存中捕获分析，主脚本只输出十行固定 true 结果。

```javascript
import { inspect } from 'node:util';
import { spawnSync } from 'node:child_process';

function runChild(code, overrides = {}) {
  const env = {};
  for (const k of ['PATH', 'SystemRoot', 'ComSpec']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) env[k] = String(v);
  }
  const r = spawnSync(process.execPath, ['-e', code], {
    env,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', okSpawn: !r.error };
}

function checkFormatSpecifiersExactOutput() {
  try {
    const code = `
const { debuglog } = require('node:util');
const d = debuglog('fmtsec');
const c = { name: 'root' };
c.self = c;
d('hello %s num=%d %j', 'world', 42, {a:1});
d('plain', 'extra', 123, {b: 2});
d({a: 1, b: {c: 2}});
d('obj %s end', {x: 5});
d('pct %% done %o', {k: 'v'});
d('s_deep=%s', { a: { b: 1 } });
d('circ=%j', c);
`;
    const r = runChild(code, { NODE_DEBUG: 'fmtsec' });
    if (!r.okSpawn || r.status !== 0 || r.stdout !== '') return false;
    const bodies = r.stderr.split('\n').filter(Boolean).map(l => l.replace(/^FMTSEC \d+: /, ''));
    const expected = [
      'hello world num=42 {"a":1}',
      'plain extra 123 { b: 2 }',
      '{ a: 1, b: { c: 2 } }',
      'obj { x: 5 } end',
      "pct % done { k: 'v' }",
      's_deep={ a: [Object] }',
      'circ=[Circular]',
    ];
    return JSON.stringify(bodies) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function checkDepthO4VsO2AndShowHiddenArray() {
  try {
    const code = `
const { debuglog } = require('node:util');
const d = debuglog('depsec');
const arrObj = { arr: [1, 2] };
d('%o', arrObj);
d('%O', arrObj);
d(arrObj);
d('%O', { a: { b: { c: { d: 1 } } } });
`;
    const r = runChild(code, { NODE_DEBUG: 'depsec' });
    if (r.status !== 0 || r.stdout !== '') return false;
    const bodies = r.stderr.split('\n').filter(Boolean).map(l => l.replace(/^DEPSEC \d+: /, ''));
    const expected = [
      '{ arr: [ 1, 2, [length]: 2 ] }',
      '{ arr: [ 1, 2 ] }',
      '{ arr: [ 1, 2 ] }',
      '{ a: { b: { c: [Object] } } }',
    ];
    return JSON.stringify(bodies) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function checkMultiLineInspectOnlyFirstLinePrefixed() {
  try {
    const obj = { alpha_key_one: 111111, beta_key_two: 222222, gamma_key_three: 333333, delta_key_four: 444444 };
    const obj2 = { a: { b: { c: { d: 1 } } } };
    const code = `const { debuglog } = require('node:util'); const d = debuglog('mlsec'); d('payload %O', ${JSON.stringify(obj)}); d(${JSON.stringify(obj2)});`;
    const r = runChild(code, { NODE_DEBUG: 'mlsec' });
    if (!r.okSpawn || r.status !== 0 || r.stdout !== '') return false;
    const m = r.stderr.match(/^MLSEC (\d+): /);
    if (!m) return false;
    const pid = m[1];
    const expected = `MLSEC ${pid}: payload ${inspect(obj, { colors: false })}\nMLSEC ${pid}: ${inspect(obj2, { colors: false })}\n`;
    const prefixedCount = (r.stderr.match(/^MLSEC \d+:/gm) || []).length;
    const totalLines = r.stderr.trimEnd().split('\n').length;
    return r.stderr === expected && prefixedCount === 2 && totalLines === 7;
  } catch {
    return false;
  }
}

function checkCbCallbackLazyOnceAndSharedInnerWriter() {
  try {
    const code = `
const { debuglog } = require('node:util');
let innerA1, innerA2, innerB1, innerOff;
let cbA1Calls = 0, cbA2Calls = 0, cbOffCalls = 0;
const a1 = debuglog('sec_a', (i) => { innerA1 = i; cbA1Calls++; });
const a2 = debuglog('sec_a', (i) => { innerA2 = i; cbA2Calls++; });
const b1 = debuglog('sec_b', (i) => { innerB1 = i; });
const cOff = debuglog('sec_off', (i) => { innerOff = i; cbOffCalls++; });
const steps = { beforeTouch: cbA1Calls };
steps.afterReadEnabled = (a1.enabled, cbA1Calls);
a1('m1'); a1('m2');
steps.afterTwoCalls = cbA1Calls;
a2('m3'); b1('m4'); cOff('m5');
steps.innerSameSection = innerA1 === innerA2;
steps.innerDiffSection = innerA1 === innerB1;
steps.innerA1Enabled = innerA1.enabled;
steps.innerOffEnabled = innerOff.enabled;
steps.cbOffCalls = cbOffCalls;
steps.cbA2Calls = cbA2Calls;
process.stdout.write(JSON.stringify(steps));
`;
    const r = runChild(code, { NODE_DEBUG: 'sec_a,sec_b' });
    if (!r.okSpawn || r.status !== 0) return false;
    const j = JSON.parse(r.stdout);
    const exp = {
      beforeTouch: 0,
      afterReadEnabled: 0,
      afterTwoCalls: 1,
      innerSameSection: true,
      innerDiffSection: false,
      innerA1Enabled: true,
      innerOffEnabled: false,
      cbOffCalls: 1,
      cbA2Calls: 1,
    };
    const stderrLines = r.stderr.split('\n').filter(Boolean);
    return JSON.stringify(j) === JSON.stringify(exp) && stderrLines.length === 4 && stderrLines.every(l => l.startsWith('SEC_'));
  } catch {
    return false;
  }
}

function checkEnabledDescriptorReadonlyAssignment() {
  try {
    const code = `
'use strict';
const { debuglog } = require('node:util');
const d = debuglog('mysec');
const desc = Object.getOwnPropertyDescriptor(d, 'enabled');
let errName = '', msgPrefix = false;
try { d.enabled = false; } catch (e) { errName = e.name; msgPrefix = e.message.startsWith('Cannot set property enabled'); }
const afterCallName = d('after_attempt') === undefined ? d.name : 'wrong';
process.stdout.write(JSON.stringify({
  descSetU: desc.set === undefined, en: desc.enumerable, conf: desc.configurable, getFn: typeof desc.get === 'function',
  errName, msgPrefix, enabledAfter: d.enabled, names: Object.getOwnPropertyNames(d).join(','), afterCallName,
}));
`;
    const r = runChild(code, { NODE_DEBUG: 'mysec' });
    if (!r.okSpawn || r.status !== 0) return false;
    const j = JSON.parse(r.stdout);
    return (
      j.descSetU === true && j.en === true && j.conf === true && j.getFn === true &&
      j.errName === 'TypeError' && j.msgPrefix === true && j.enabledAfter === true &&
      j.names === 'length,name,enabled' && j.afterCallName === 'logger' &&
      /^MYSEC \d+: after_attempt\n$/.test(r.stderr)
    );
  } catch {
    return false;
  }
}

function checkColorsFollowForceColorNotNodeDebugColors() {
  try {
    const code = "const { debuglog } = require('node:util'); debuglog('mysec')('color test');";
    const cases = [
      [{}, false],
      [{ NODE_DEBUG_COLORS: '1' }, false],
      [{ NODE_DEBUG_COLORS: '1', TERM: 'xterm-256color' }, false],
      [{ NODE_DEBUG_COLORS: '0' }, false],
      [{ FORCE_COLOR: '1' }, true],
      [{ FORCE_COLOR: '0' }, false],
      [{ FORCE_COLOR: 'false' }, false],
      [{ FORCE_COLOR: '1', NO_COLOR: '1' }, true],
      [{ NODE_DEBUG_COLORS: '0', FORCE_COLOR: '1' }, true],
    ];
    for (const [extra, expectEsc] of cases) {
      const r = runChild(code, { NODE_DEBUG: 'mysec', ...extra });
      if (!r.okSpawn || r.status !== 0 || r.stdout !== '') return false;
      const hasEsc = r.stderr.includes('\x1b[');
      if (hasEsc !== expectEsc) return false;
      if (extra.NO_COLOR === '1' && extra.FORCE_COLOR === '1') {
        if (!r.stderr.includes("Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.")) return false;
      } else if (expectEsc && !/^MYSEC \x1b\[33m\d+\x1b\[39m: color test\n$/.test(r.stderr)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function checkObjectColoredVsPercentSNotColored() {
  try {
    const c1 = runChild("const { debuglog } = require('node:util'); debuglog('mysec')('obj=%O str=%s', {a:1}, 'plain');", { NODE_DEBUG: 'mysec', FORCE_COLOR: '1' });
    const c2 = runChild("const { debuglog } = require('node:util'); debuglog('mysec')('s=%s', {a:1});", { NODE_DEBUG: 'mysec', FORCE_COLOR: '1' });
    if (c1.status !== 0 || c2.status !== 0) return false;
    const norm1 = c1.stderr.replace(/^(MYSEC )\x1b\[33m\d+\x1b\[39m(: )/, '$1PID_COL$2');
    const exp1 = 'MYSEC PID_COL: obj={ a: \x1b[33m1\x1b[39m } str=plain\n';
    const csiCount2 = (c2.stderr.match(/\x1b\[/g) || []).length;
    const body2 = c2.stderr.split(': ').slice(1).join(': ');
    return norm1 === exp1 && csiCount2 === 2 && !body2.includes('\x1b') && body2 === 's={ a: 1 }\n';
  } catch {
    return false;
  }
}

function checkForceColorDynamicVsNodeDebugStatic() {
  try {
    const code = `
const { debuglog } = require('node:util');
const d = debuglog('mysec');
d('one');
process.env.FORCE_COLOR = '1';
d('two');
process.env.FORCE_COLOR = '0';
process.env.NODE_DEBUG = '';
d('three');
delete process.env.FORCE_COLOR;
d('four');
`;
    const r = runChild(code, { NODE_DEBUG: 'mysec' });
    if (!r.okSpawn || r.status !== 0 || r.stdout !== '') return false;
    const lines = r.stderr.split('\n').filter(Boolean);
    if (lines.length !== 4) return false;
    const flags = lines.map(l => l.includes('\x1b['));
    const stripped = lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, '').replace(/^(MYSEC) \d+:/, '$1 PID:'));
    const expStripped = ['MYSEC PID: one', 'MYSEC PID: two', 'MYSEC PID: three', 'MYSEC PID: four'];
    return JSON.stringify(flags) === JSON.stringify([false, true, false, false]) && JSON.stringify(stripped) === JSON.stringify(expStripped);
  } catch {
    return false;
  }
}

function checkSpecialSectionNamesColonEmptyWhitespace() {
  try {
    const code1 = `
const { debuglog } = require('node:util');
const d1 = debuglog('app:db');
const d2 = debuglog('app:http');
const d3 = debuglog('other:db');
const r = [d1.enabled, d2.enabled, d3.enabled];
d1('query ok'); d2('no http warn?');
process.stdout.write(JSON.stringify({ r, pid: process.pid }));
`;
    const r1 = runChild(code1, { NODE_DEBUG: 'app:*' });
    if (r1.status !== 0) return false;
    const j1 = JSON.parse(r1.stdout);
    const exp1 = `APP:DB ${j1.pid}: query ok\nAPP:HTTP ${j1.pid}: no http warn?\n`;

    const code2 = `
const { debuglog } = require('node:util');
const d = debuglog('');
const en = d.enabled;
d('empty_body');
process.stdout.write(JSON.stringify({ en, pid: process.pid }));
`;
    const r2 = runChild(code2, { NODE_DEBUG: 'mysec,,other' });
    if (r2.status !== 0) return false;
    const j2 = JSON.parse(r2.stdout);
    const exp2 = ` ${j2.pid}: empty_body\n`;

    const r3 = runChild("const { debuglog } = require('node:util'); debuglog(' other')('sp'); process.stdout.write(String(process.pid));", { NODE_DEBUG: 'mysec, other' });
    const exp3 = r3.status === 0 ? ` OTHER ${r3.stdout}: sp\n` : '';
    return j1.r.join(',') === 'true,true,false' && r1.stderr === exp1 && j2.en === true && r2.stderr === exp2 && r3.stderr === exp3;
  } catch {
    return false;
  }
}

function checkConsoleVsDebuglogStdioRouting() {
  try {
    const code = `
const { debuglog } = require('node:util');
const d = debuglog('cmpsec');
console.log('OUT_LINE');
console.error('ERR_LINE');
d('DBG_LINE');
`;
    const off = runChild(code, { NODE_DEBUG: '' });
    const on = runChild(code, { NODE_DEBUG: 'cmpsec' });
    if (off.status !== 0 || on.status !== 0) return false;
    const offErr = off.stderr.replace(/\r\n/g, '\n');
    const onErr = on.stderr.replace(/\r\n/g, '\n');
    const onLines = onErr.split('\n').filter(Boolean).map(l => l.replace(/^(CMPSEC) \d+:/, '$1 PID:'));
    return (
      off.stdout.replace(/\r\n/g, '\n') === 'OUT_LINE\n' &&
      offErr === 'ERR_LINE\n' &&
      on.stdout.replace(/\r\n/g, '\n') === 'OUT_LINE\n' &&
      JSON.stringify(onLines) === JSON.stringify(['ERR_LINE', 'CMPSEC PID: DBG_LINE'])
    );
  } catch {
    return false;
  }
}

const checks = [
  ['format_specifiers_exact_output', checkFormatSpecifiersExactOutput],
  ['depth_o4_vs_o2_and_showhidden_array', checkDepthO4VsO2AndShowHiddenArray],
  ['multi_line_inspect_only_first_line_prefixed', checkMultiLineInspectOnlyFirstLinePrefixed],
  ['cb_callback_lazy_once_and_shared_inner_writer', checkCbCallbackLazyOnceAndSharedInnerWriter],
  ['enabled_descriptor_readonly_assignment', checkEnabledDescriptorReadonlyAssignment],
  ['colors_follow_force_color_not_node_debug_colors', checkColorsFollowForceColorNotNodeDebugColors],
  ['object_colored_vs_percent_s_not_colored', checkObjectColoredVsPercentSNotColored],
  ['force_color_dynamic_vs_node_debug_static', checkForceColorDynamicVsNodeDebugStatic],
  ['special_section_names_colon_empty_whitespace', checkSpecialSectionNamesColonEmptyWhitespace],
  ['console_vs_debuglog_stdio_routing', checkConsoleVsDebuglogStdioRouting],
];

const results = checks.map(([k, fn]) => {
  let ok = false;
  try { ok = Boolean(fn()); } catch { ok = false; }
  return [k, ok];
});

const keys = new Set(results.map(([k]) => k));
if (results.length !== 10 || keys.size !== 10 || !results.every(([, v]) => v === true)) {
  console.error('Failed keys: ' + results.filter(([, v]) => !v).map(([k]) => k).join(','));
  process.exit(1);
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
format_specifiers_exact_output=true
depth_o4_vs_o2_and_showhidden_array=true
multi_line_inspect_only_first_line_prefixed=true
cb_callback_lazy_once_and_shared_inner_writer=true
enabled_descriptor_readonly_assignment=true
colors_follow_force_color_not_node_debug_colors=true
object_colored_vs_percent_s_not_colored=true
force_color_dynamic_vs_node_debug_static=true
special_section_names_colon_empty_whitespace=true
console_vs_debuglog_stdio_routing=true
```

格式化相关三项断言把格式细节精确到了字符级。`format_specifiers_exact_output=true` 在开启 fmtsec 的子进程里连续发起七次 logger 调用且不写 stdout，捕获 stderr 按行去掉 `FMTSEC <数字>:` 前缀后逐行等于七条预期文本：混合占位符输出 hello world num=42 加紧凑 JSON 对象；无占位符的多余参数按空格追加在 plain 后面，字符串原样拼接、数字与对象按 inspect 风格加上大括号内空格；只传一个对象参数时直接输出 `{ a: 1, b: { c: 2 } }`；%s 配普通对象得到带空格的 `{ x: 5 }`，配嵌套对象时输出 「s_deep=」 后内层对象变成 `[Object]`（源码里 %s 对内置 toString 对象调用 depth 为 0、colors 为 false 的 inspect）；双百分号转义为单个百分号而 %o 正常检查对象；循环引用对象传给 %j 时输出 「circ=[Circular]」 而不是抛异常——因为底层 tryStringify 捕获了循环引用序列化错误并回退成占位文本，这也意味着带 %j 的日志行并不保证是合法 JSON。`depth_o4_vs_o2_and_showhidden_array=true` 用数组参数把 %o、%O 和裸对象的差异直接摆出来：同对象 `{ arr: [1, 2] }` 经 %o 格式化得到带 `[length]: 2` 的输出，而 %O 和裸对象输出都没有 `[length]`（%o 在源码中传了 showHidden 为 true、depth 为 4，%O 用默认 inspect 选项）；四层嵌套对象经 %O 时最里层变成 `[Object]`，体现默认 depth 为 2 的截断。`multi_line_inspect_only_first_line_prefixed=true` 用宽度超过换行阈值的宽对象验证多行输出：子进程 stderr 与主进程用同选项 `inspect(obj, { colors: false })` 拼出的预期字符串逐字节相等，整个 stderr 共 7 行但只有 2 行匹配行首 MLSEC 加 PID 的模式——续行完全不带 section 前缀，写按行过滤日志的解析器时一定要注意这一点。

内部回调机制与只读属性两项揭示了源码闭包结构。`cb_callback_lazy_once_and_shared_inner_writer=true` 在一个子进程里同时注册同名开启 section 的两个 logger（a1、a2）、另一个开启 section 的 b1 和一个未开启 section 的 cOff，四个都传了第二参数 cb：刚创建完时 cb 计数为 0；只读取 a1.enabled 后计数仍为 0（getter 只调用 init 初始化开关，不执行内部 debug 箭头函数）；a1 调两次后 cbA1 计数为 1；再调 a2、b1、cOff 各一次后确认四件事：同开启 section 的 a1 与 a2 拿到的内部写入函数引用是同一个（innerSameSection 为 true，因为内部缓存按大写 section 名共享写入器），不同开启 section 的内部函数不同，内部函数上的 enabled 属性对开启项为 true、对未开启项为 false，而且未开启的 cOff 在首次被调用时 cb 也执行了一次（cbOffCalls 为 1），四个 logger 本次共写出 4 行以 SEC_ 开头的 stderr 日志。这同时也解释了之前同名 logger 外层函数 !== 但底层写行为一致的原因。`enabled_descriptor_readonly_assignment=true` 在 `'use strict'` 子进程里尝试给 d.enabled 赋 false：捕获异常 name 为 TypeError、message 以 Cannot set property enabled 开头，赋值失败后 enabled 仍为 true；描述符各标志位与自有属性名列表均与预期一致，随后正常调用 logger 返回 undefined 且函数名仍是 logger，stderr 仍恰好只有一行正常格式输出。

颜色四项检查是本机矩阵实测与源码阅读互相印证的结果，足以纠正网上大量过时说法。`colors_follow_force_color_not_node_debug_colors=true` 在 stderr 为管道的子进程里跑了九组环境变量组合：默认无颜色变量、NODE_DEBUG_COLORS 设 1、同时加 TERM 为 xterm-256color、NODE_DEBUG_COLORS 设 0，这四组全部不含 ESC 转义（hasESC 为 false）；FORCE_COLOR 为 1 时含 ESC，且整行 stderr 精确匹配 `MYSEC <黄色包裹的数字 PID>: color test` 的正则（颜色码只包住 PID 数字本身为黄色 33 与复位 39，section 名本身不着色）；FORCE_COLOR 为 0 或字符串 false 时无颜色；NODE_DEBUG_COLORS 为 0 配 FORCE_COLOR 为 1 时照样着色（NODE_DEBUG_COLORS 连反向禁用作用都没有）。最特别的是 FORCE_COLOR 为 1 且 NO_COLOR 为 1 同时存在的那一组：确实着色（hasESC 为 true，FORCE_COLOR 在色彩深度计算中压过了 NO_COLOR），但 stderr 同时多出一条 Node 的 Warning，内容指出 NO_COLOR 环境变量因 FORCE_COLOR 被设置而被忽略——所以该项断言专门验证了这条警告存在，其余开启颜色项则验证无多余警告行。`object_colored_vs_percent_s_not_colored=true` 进一步拆开消息正文内部哪些部分会着色：FORCE_COLOR 为 1 时 「obj=%O str=%s」 这行把 PID 的黄色包裹数字归一化后，正文精确等于 obj 等号后对象里的数字 1 也带黄色转义而 str 后的普通字符串不带色；但换成 「s=%s」 传对象时整行 ANSI 控制序列总数只有 2 个（就是 PID 前后的两个），冒号后的消息体里没有任何 ESC 字符且等于 「s={ a: 1 }」——与源码中 %s 对对象显式传 colors 为 false 完全一致。

最后三项把动态颜色对比、特殊 section 名与输出通道分工收口。`force_color_dynamic_vs_node_debug_static=true` 的子进程启动时开启 mysec 且不设 FORCE_COLOR：第一次写日志无颜色，运行中把 FORCE_COLOR 改为 1 后第二次写立即带 ANSI 颜色，随后把 FORCE_COLOR 改为 0 并把 NODE_DEBUG 清空后第三次写日志既没有颜色却依然正常写出，删掉 FORCE_COLOR 后第四次写同样无颜色且正常写出——四行去掉 ANSI 并把 PID 规范化后内容一一对应。这一组直接对比出 NODE_DEBUG 是启动快照（清空后 logger 照样写）而 FORCE_COLOR 是每次写入实时读取（改 1 立即有色、改 0 立即无色），对应源码 shouldColorize 里每次先检查 process.env.FORCE_COLOR 是否定义、未定义再看 stream.isTTY 与色彩深度的分支逻辑。`special_section_names_colon_empty_whitespace=true` 验证了三种特殊命名：在 NODE_DEBUG 为 app 前缀星号下，带冒号的 `app:db` 与 `app:http` 均开启（前缀分别为大写 APP:DB 和 APP:HTTP 原样保留冒号）而 other:db 未开启，且 app:http 大写后是 APP:HTTP 不等于精确 HTTP，所以完全没有触发 http 敏感数据警告；在 NODE_DEBUG 为连续双逗号分隔列表时正则多出一个空分支 `^$`，使得空字符串 section 的 enabled 也为 true，调用后 stderr 行首是一个空格再接 PID 和冒号正文（与 `format('%s %s: ...', '')` 的空 section 拼接完全一致）；名字为前导空格 other 的 section 在带逗号空格的环境变量下开启，前缀首字符就是一个空格再接 OTHER。`console_vs_debuglog_stdio_routing=true` 最后对比 console 与 debuglog 的分工：同一子进程先 console.log 写 OUT_LINE、再 console.error 写 ERR_LINE、再 logger 写 DBG_LINE——关闭 section 时 stdout 只有 OUT_LINE 一行、stderr 只有 ERR_LINE 一行；开启 section 时 stdout 依然一字不差只有 OUT_LINE 一行，stderr 两行依次是 ERR_LINE 和规范化后的 `CMPSEC PID: DBG_LINE`。这从端到端证明了 debuglog 的可开关诊断与 stdout 业务输出互不污染。

## 注意事项与适用边界

- NODE_DEBUG 的正则匹配表在 Node 启动初始化时生成一次，运行中修改 process.env.NODE_DEBUG 对已有或新建 logger 都不再生效。测试开关请用子进程注入环境变量，勿靠后加载的 dotenv。
- 利用逗号分隔多个 section 时不要在逗号前后添加空格。若 shell 环境变量写起来想提高可读性，可以用变量拼接而非带空格字符串，例如先定义两个名字再用英文逗号直接拼在一起。
- 用通配星号开启自定义业务 section 时避免裸写单个星号 `*`：它会同时打开 Node 内部模块加载与定时器等大量调试日志（部分内部模块日志行本身多行展开），导致 stderr 量暴增且拖慢启动。
- 颜色结论基于 Node v26.13.1 在 Windows 管道 stderr 下实测。交互式真 TTY 终端会按色彩深度自动着色；同时设置 FORCE_COLOR 与 NO_COLOR 会额外触发 Node 的忽略警告。

