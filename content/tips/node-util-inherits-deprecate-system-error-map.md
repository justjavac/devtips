---
title: util.inherits、deprecate 与系统错误 Map 实测
slug: node-util-inherits-deprecate-system-error-map
summary: 实测 util.inherits 原型边界、deprecate 警告与系统错误 Map
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-07'
publishedAt: '2026-08-07'
tags:
- nodejs
- util
- deprecation
- prototype
---

本文实测 `node:util` 中三个容易靠名字猜错行为的函数：`util.inherits`、`util.getSystemErrorMap` 和 `util.deprecate`，把原型链改动、系统错误码编码和弃用警告触发时机讲清楚。

这三个 API 虽然都不新，但在 Node 生态里依然天天见面：维护旧回调库会遇到 `util.inherits`，排查系统错误会碰到 `err.errno` 负数，给旧接口加迁移提示则会用 `util.deprecate`。三者都有反直觉细节：`util.inherits` 返回的不是子类而是 `undefined`；`getSystemErrorMap` 里的键不是 `os.constants.errno` 那套正整数而是负的 libuv 码；`util.deprecate` 只对同一个包装函数实例警告一次，包装器本身的名字还会变成固定字符串。全站这几处此前没有专文展开，`promisify` 与 `getSystemErrorName` 的参数边界已有专文，本篇只在互逆对照时顺带调用后一个函数，不展开重复内容。

实测原型继承部分有两个反直觉点。第一，`util.inherits` 不会复制父构造器上的静态属性，也不会改变子构造器函数本身的 `[[Prototype]]`（它仍是 `Function.prototype`），这一点和 ES6 的 `class extends` 会同时建立构造器静态继承链完全不同。第二，在 Node v26.13.1 上它是在原有的 `Child.prototype` 对象上原地修改内部原型指针，而不是换一个新对象——所以调用前已经挂在 `prototype` 上的自有方法不会丢。与此同时，`util.inherits` 只管原型链，不会替你调用父构造函数初始化实例字段。

`deprecate` 部分的关键则是警告的去重粒度、参数属性缺省形态和全局抑制方式。警告按「包装器实例」计数：同一个包装器调三次只发一条，但同一个目标函数包出两个不同包装器就各发一条，哪怕消息文本完全相同。未传 code 时警告对象没有自有 code 属性，直接 JSON 序列化会丢键。抑制警告有三条实测路径：进程内改 `process.noDeprecation`、启动参数 `--no-deprecation`、以及按自定义弃用 code 用 `--disable-warning` 精准关闭。所有子进程都通过 `spawnSync` 内存捕获输出并在 `finally` 清理临时目录，绝不把带随机进程号的原始 stderr 直接转发到外层终端。

## 操作与核心参数

核心代码先在主进程里验证 `util.inherits` 的原地原型修改、构造器描述符四要素和无静态继承链，再读取系统错误 Map 的规模、负键数量和 `EACCES` 条目，最后用两次完全相同的子进程运行验证 `deprecate` 的长度保持、参数透传与按实例单次警告。子脚本移除默认警告打印器改为自己收集，在 `setImmediate` 里输出 JSON 保证 `nextTick` 阶段的警告已派发。

阅读输出看三处：`ctor_desc` 连续四个 true 对应 value 指向子构造器、可写、不可枚举、可配置；`map_meta` 四个值依次是是否 Map 实例、本机 size 85、负键数 85 和函数 `length` 0；`dep_lens_rs` 输出竖线分隔的两段，左段 `2,2` 表示原函数与包装器 `length` 都是 2，右段 `15,2,5` 是三次调用结果，随后 `dep_w1` 与 `dep_w2` 展示有自定义 code 与无 code 时 `String(w.code)` 的精确字符串。

```javascript
import util from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const out = (s) => process.stdout.write(s + '\n');
function Parent(a) { this.a = a; }
Parent.prototype.kind = function () { return 'P'; };
Parent.staticProp = 'P_STATIC';
function Child(a, b) { Parent.call(this, a); this.b = b; }
Child.prototype.early = function () { return 'early'; };
const protoRef = Child.prototype;
const retInh = util.inherits(Child, Parent);
const inst = new Child(3, 4);
const dCtor = Object.getOwnPropertyDescriptor(Child.prototype, 'constructor');
out('inherits_ret_undef=' + (retInh === undefined));
out('inherits_inplace=' + (protoRef === Child.prototype && typeof Child.prototype.early === 'function'));
out('ctor_desc=' + [dCtor.value === Child, dCtor.writable, !dCtor.enumerable, dCtor.configurable].join(','));
out('no_static_chain=' + (Object.getPrototypeOf(Child) === Function.prototype && Child.staticProp === undefined && Child.super_ === Parent));
out('inst_fields_and_kind=' + [inst.a, inst.b, inst.kind(), inst instanceof Parent].join(','));
const m = util.getSystemErrorMap();
let neg = 0; for (const k of m.keys()) if (k < 0) neg++;
out('map_meta=' + [m instanceof Map, m.size, neg, util.getSystemErrorMap.length].join(','));
out('eac_entry=' + [-4092, m.get(-4092)[0], m.get(-4092)[1], util.getSystemErrorName(-4092)].join('|'));
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'core_dep_'));
try {
  const childFile = path.join(td, 'dep_c.mjs');
  const lines = [
    "import util from 'node:util';", "process.removeAllListeners('warning'); const ws = [];",
    "process.on('warning', (w) => ws.push({ name: w.name, codeStr: String(w.code), msg: w.message }));",
    'function fn(a, b) { return (this && this.k ? this.k : 0) + a + b; }',
    "const w1 = util.deprecate(fn, 'use_new_instead', 'DEP_DEMO_1'); const w2 = util.deprecate(fn, 'plain_dep_msg');",
    'const rs = [w1.call({ k: 10 }, 2, 3), w1(1, 1), w2(2, 3)];',
    "setImmediate(() => process.stdout.write(JSON.stringify({ lens: [fn.length, w1.length], rs, ws, cnt: ws.length }) + '\\n'));",
  ];
  fs.writeFileSync(childFile, lines.join('\n'), 'utf8');
  const opt = { cwd: td, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 };
  const c1 = spawnSync(process.execPath, [childFile], opt);
  const c2 = spawnSync(process.execPath, [childFile], opt);
  if (c1.status !== 0 || c2.status !== 0 || c1.stderr !== '' || c2.stderr !== '' || c1.stdout !== c2.stdout) throw new Error('dep child check failed');
  const j = JSON.parse(c1.stdout);
  out('dep_lens_rs=' + j.lens.join(',') + '|' + j.rs.join(','));
  out('dep_warn_cnt=' + j.cnt);
  out('dep_w1=' + [j.ws[0].name, j.ws[0].codeStr, j.ws[0].msg].join('|'));
  out('dep_w2=' + [j.ws[1].name, j.ws[1].codeStr, j.ws[1].msg].join('|'));
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}
out('tmp_cleaned=' + (!fs.existsSync(td)));
```

| 本机实测行为与边界 | 参数与签名特征 | 本机实测行为与边界 |
|---|---|---|
| `util.inherits(ctor, superCtor)` | `.length` 为 2，原地修改既有 `ctor.prototype` 的内部原型指针 | 返回 `undefined`；`Child.prototype` 原对象不变，提前挂的自有方法保留 |
| `constructor` 描述符与 `super_` | 重设原型上的 `constructor` 并在构造器上加 `super_` 指向父构造器 | `constructor` 为可写、不可枚举、可配置且值是子构造器；`super_` 是自有静态属性 |
| 静态继承与实例字段初始化 | 不动 `Object.getPrototypeOf(Child)`，不自动调用父构造函数 | `Object.getPrototypeOf(Child)` 仍是 `Function.prototype`，父静态属性不继承；实例字段需手动 `Parent.call(this, ...)` |
| `util.getSystemErrorMap()` | 无参数（`.length` 为 0），返回 `Map` 实例 | 本机 size 为 85 且键全为负 libuv 整数；值是 `[code名, 英文消息]` 二元数组 |
| Map 键与 errno 数字体系 | 键是 `-4092` 这类 libuv 负码，不是字符串 code 名或 CRT 正码 | `m.get('EACCES')` 为 `undefined`，`os.constants.errno.EACCES` 在 Windows 为 13 不等于 -4092 |
| `util.deprecate(fn, msg, code)` | 三形参 `.length` 为 3，第三参自定义 code 可选 | 返回新包装函数且保留原函数 `length`；包装器 `.name` 固定为 `'deprecated'`；`this`、实参和返回值透传 |
| 警告去重与警告对象字段 | 按包装实例闭包标志去重；未传 code 时无自有 `code` 属性 | 同实例多次调用只警告一次，不同实例各警告一次；`name` 均为 `DeprecationWarning` |
| 抑制途径与精准关闭 | `process.noDeprecation = true`、`--no-deprecation`、`--disable-warning=CODE` | 前两种让默认警告 stderr 字节数变 0 而功能不变；按 code 关闭只隐藏对应 code 的警告 |

## 旧版回调库迁移与依赖弃用治理的落地排查

设想你接手了一个维护多年的 Node.js 内部工具库，里面既有用 `util.inherits` 写的旧式类层次，又有为了兼容保留的旧命名函数，最近在 Windows 上排查文件报错时日志里只打印出 `err.errno` 是 -4058 这样的负数，新同事对照 `os.constants.errno` 表怎么都查不到。团队准备做一次温和重构：不一次性删掉旧 API，而是加弃用提示让调用方逐步迁移，同时把历史继承链摸清。

先处理继承链，最危险的误写是把 `util.inherits` 当工厂函数写 `const Sub = util.inherits(Sub, Base)`——实测返回 `undefined`，直接把 `Sub` 覆盖没了。其次是以为它像 ES6 `extends` 一样继承静态方法：实测 `Object.getPrototypeOf(Child)` 仍是 `Function.prototype`，父静态属性拿不到。虽然 Node v26.13.1 原地改原型使提前挂好的自有方法保留，团队规范仍建议统一先调 `util.inherits` 再挂原型方法。实例字段必须在子构造函数里显式 `Parent.call(this, ...)`，漏写时原型方法照常可用但父类字段是 `undefined`。要用父方法可用 `Child.super_` 借调；本身已用 ES6 `class` 的代码优先继续用 `extends`。

处理错误码要分清两套数字。Windows 本机文件系统抛出的 `ENOENT` 错误 `e.errno` 实测是 `-4058`（libuv 负码，`e.code` 为 `'ENOENT'`），可直接用 `util.getSystemErrorMap().get(e.errno)` 查到对应英文消息，或与 `getSystemErrorName` 互查。但 `os.constants.errno.EACCES` 是 CRT 正整数 13，传进 Map 查会得到 `undefined`；拿字符串 `'EACCES'` 当 Map 键查同样是 `undefined`，因为键是数值型 libuv 负码。本机 Map 共 85 项且键全负，跨版本断言结构别写死 85。

做弃用治理建议每个入口都传第三个参数 `code` 并统一前缀，消息写清替代函数。默认 stderr 会带上方括号 code 标识，用户既能用 `--no-deprecation` 关掉全部弃用提示，也能用 `--disable-warning` 加具体 code 精准屏蔽某一个——实测后者让子 stderr 字节数变 0 且结果 stdout 不变。库代码内部千万不要在顶层偷设 `process.noDeprecation = true`：它是进程级全局开关，会把宿主和其它依赖的警告一起吞掉。测试警告本身放在独立子进程里收集 `warning` 事件，不污染测试主进程。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const checks = {};
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'util_b_'));

try {
  function Parent(a) { this.a = a; }
  Parent.prototype.kind = function () { return 'P'; };
  Parent.staticProp = 'P_STATIC';
  function Child(a, b) { Parent.call(this, a); this.b = b; }
  Child.beforeInherit = 'KEEP';
  const retInh = util.inherits(Child, Parent);

  checks.inherits_signature_and_return = (
    typeof util.inherits === 'function' && util.inherits.length === 2 && retInh === undefined
  );

  const desc = Object.getOwnPropertyDescriptor(Child.prototype, 'constructor');
  checks.inherits_prototype_and_ctor_desc = (
    Object.getPrototypeOf(Child.prototype) === Parent.prototype &&
    desc !== undefined && desc.value === Child &&
    desc.writable === true && desc.enumerable === false && desc.configurable === true
  );

  class EsChild extends Parent {}
  checks.inherits_super_and_static_isolation = (
    hasOwn(Child, 'super_') && Child.super_ === Parent &&
    !hasOwn(Child, 'staticProp') && Child.staticProp === undefined &&
    Child.beforeInherit === 'KEEP' &&
    Object.getPrototypeOf(Child) === Function.prototype &&
    Object.getPrototypeOf(EsChild) === Parent && EsChild.staticProp === 'P_STATIC'
  );

  const inst = new Child(3, 4);
  function BareChild(a, b) { this.b = b; }
  util.inherits(BareChild, Parent);
  const bareInst = new BareChild(3, 4);
  checks.inherits_instance_and_parent_call = (
    inst.a === 3 && inst.b === 4 && inst.kind() === 'P' &&
    inst instanceof Child && inst instanceof Parent &&
    Object.getPrototypeOf(inst) === Child.prototype &&
    Child.super_.prototype.kind.call(inst) === 'P' &&
    bareInst.a === undefined && bareInst.b === 4 && bareInst.kind() === 'P'
  );

  function Parent2() {}
  Parent2.prototype.baseM = function () { return 'base'; };
  function Child2() {}
  Child2.prototype.earlyM = function () { return 'early'; };
  const protoBefore2 = Child2.prototype;
  util.inherits(Child2, Parent2);
  const forInKeys = [];
  for (const k in new Child2()) forInKeys.push(k);
  forInKeys.sort();
  checks.inherits_inplace_keeps_methods = (
    protoBefore2 === Child2.prototype &&
    typeof Child2.prototype.earlyM === 'function' &&
    hasOwn(Child2.prototype, 'earlyM') &&
    JSON.stringify(Object.getOwnPropertyNames(Child2.prototype).sort()) === JSON.stringify(['constructor', 'earlyM']) &&
    new Child2().earlyM() === 'early' &&
    new Child2().baseM() === 'base' &&
    JSON.stringify(forInKeys) === JSON.stringify(['baseM', 'earlyM'])
  );

  const m = util.getSystemErrorMap();
  let negKeyCount = 0;
  let allPairsOk = true;
  const first5 = [];
  for (const [k, v] of m) {
    if (Number.isInteger(k) && k < 0) negKeyCount++;
    if (typeof k !== 'number' || !Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') {
      allPairsOk = false;
    }
    if (first5.length < 5) first5.push([k, v[0]]);
  }
  checks.error_map_shape_and_neg_keys = (
    util.getSystemErrorMap.length === 0 && m instanceof Map && m.size === 85 &&
    negKeyCount === 85 && allPairsOk && Object.keys(m).length === 0
  );

  checks.error_map_first_five_exact = (
    JSON.stringify(first5) === JSON.stringify([
      [-4093, 'E2BIG'], [-4092, 'EACCES'], [-4091, 'EADDRINUSE'], [-4090, 'EADDRNOTAVAIL'], [-4089, 'EAFNOSUPPORT'],
    ])
  );

  const findByCode = (code) => {
    for (const [k, v] of m) if (v[0] === code) return { key: k, msg: v[1] };
    return null;
  };
  const eac = findByCode('EACCES');
  const eno = findByCode('ENOENT');
  let fsErr = null;
  try {
    fs.readFileSync(path.join(td, 'definitely_missing_0807.txt'));
  } catch (e) {
    fsErr = e;
  }
  checks.error_map_samples_and_errno_contrast = (
    eac !== null && eac.key === -4092 && eac.msg === 'permission denied' &&
    eno !== null && eno.key === -4058 && eno.msg === 'no such file or directory' &&
    util.getSystemErrorName(-4092) === 'EACCES' &&
    util.getSystemErrorName(-4058) === 'ENOENT' &&
    os.constants.errno.EACCES === 13 && os.constants.errno.EACCES !== eac.key &&
    fsErr !== null && fsErr.code === 'ENOENT' && fsErr.errno === -4058 &&
    m.get(fsErr.errno)[0] === 'ENOENT'
  );

  const childPath = path.join(td, 'dep_child.mjs');
  const childSrc = [
    "import util from 'node:util';",
    "process.removeAllListeners('warning');",
    'const warnings = [];',
    "process.on('warning', (w) => {",
    '  warnings.push({',
    '    name: w.name, codeType: typeof w.code, codeStr: String(w.code),',
    '    msg: w.message, hasCodeKey: Object.prototype.hasOwnProperty.call(w, \'code\'),',
    "    tsPrefix: w.toString().includes('DeprecationWarning'),",
    '  });',
    '});',
    'function targetFn(a, b) { return (this && this.tag ? this.tag : 0) + a + b; }',
    "const w1 = util.deprecate(targetFn, 'use_new_api_instead', 'DEP_DEV_CUSTOM_1');",
    "const w2 = util.deprecate(targetFn, 'plain_dep_msg_without_code');",
    'const sameRef = w1 === targetFn;',
    'const rA = w1.call({ tag: 100 }, 2, 3);',
    'const rB = w1.call({ tag: 100 }, 5, 7);',
    'const rC = w1.call({ tag: 100 }, 1, 1);',
    'const rD = w2(1, 2);',
    'setImmediate(() => {',
    '  process.stdout.write(JSON.stringify({',
    '    lengths: { orig: targetFn.length, w1: w1.length, w2: w2.length, depFn: util.deprecate.length },',
    '    sameRef, calls: [rA, rB, rC, rD], count: warnings.length, warnings,',
    '    noDepType: typeof process.noDeprecation,',
    "  }) + '\\n');",
    '});',
  ].join('\n');
  fs.writeFileSync(childPath, childSrc, 'utf8');

  const opts = { cwd: td, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 };
  const c1 = spawnSync(process.execPath, [childPath], opts);
  const c2 = spawnSync(process.execPath, [childPath], opts);

  const c1Ok = c1.status === 0 && c2.status === 0 && c1.stderr === '' && c2.stderr === '' && c1.stdout === c2.stdout;
  const j = c1Ok ? JSON.parse(c1.stdout) : null;
  checks.deprecate_meta_and_passthrough = Boolean(c1Ok && j &&
    j.lengths.orig === 2 && j.lengths.w1 === 2 && j.lengths.w2 === 2 && j.lengths.depFn === 3 &&
    j.sameRef === false && JSON.stringify(j.calls) === JSON.stringify([105, 112, 102, 3]) &&
    util.deprecate.length === 3 && typeof util.deprecate === 'function'
  );
  checks.deprecate_once_and_code_fields = Boolean(c1Ok && j &&
    j.count === 2 && j.warnings.length === 2 && j.noDepType === 'undefined' &&
    j.warnings[0].name === 'DeprecationWarning' &&
    j.warnings[0].codeType === 'string' && j.warnings[0].codeStr === 'DEP_DEV_CUSTOM_1' &&
    j.warnings[0].msg === 'use_new_api_instead' && j.warnings[0].hasCodeKey === true &&
    j.warnings[0].tsPrefix === true &&
    j.warnings[1].name === 'DeprecationWarning' &&
    j.warnings[1].codeType === 'undefined' && j.warnings[1].codeStr === 'undefined' &&
    j.warnings[1].msg === 'plain_dep_msg_without_code' && j.warnings[1].hasCodeKey === false &&
    j.warnings[1].tsPrefix === true
  );
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}

const order = [
  'inherits_signature_and_return',
  'inherits_prototype_and_ctor_desc',
  'inherits_super_and_static_isolation',
  'inherits_instance_and_parent_call',
  'inherits_inplace_keeps_methods',
  'error_map_shape_and_neg_keys',
  'error_map_first_five_exact',
  'error_map_samples_and_errno_contrast',
  'deprecate_meta_and_passthrough',
  'deprecate_once_and_code_fields',
];
if (fs.existsSync(td)) process.exit(1);
for (const k of order) {
  if (checks[k] !== true) {
    process.stderr.write('check failed: ' + k + '\n');
    process.exit(1);
  }
}
process.stdout.write(order.map((k) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
inherits_signature_and_return=true
inherits_prototype_and_ctor_desc=true
inherits_super_and_static_isolation=true
inherits_instance_and_parent_call=true
inherits_inplace_keeps_methods=true
error_map_shape_and_neg_keys=true
error_map_first_five_exact=true
error_map_samples_and_errno_contrast=true
deprecate_meta_and_passthrough=true
deprecate_once_and_code_fields=true
```

![util.inherits、deprecate 与系统错误 Map 实测 终端实测输出截图](/images/node-util-inherits-deprecate-system-error-map-output.png)

继承前三项 `inherits_signature_and_return=true`、`inherits_prototype_and_ctor_desc=true` 和 `inherits_super_and_static_isolation=true` 确认了基础契约。`util.inherits` 是函数、`.length` 为 2、调用返回严格 `undefined`，不是返回新构造器的工厂；它让 `Object.getPrototypeOf(Child.prototype)` 精确等于 `Parent.prototype`，并把原型上的 `constructor` 重设为指向 `Child` 的数据属性，描述符中 `writable` 为 true、`enumerable` 为 false、`configurable` 为 true。同时 `Child` 新增自有静态属性 `super_` 指向 `Parent`，父构造器的 `staticProp` 没被复制（`hasOwnProperty` 为 false 且读值为 `undefined`），`Child` 原有的 `beforeInherit` 保持 `'KEEP'`；关键对照是 `Object.getPrototypeOf(Child)` 仍为 `Function.prototype`，而 ES6 `class EsChild extends Parent` 的构造器原型是 `Parent` 且 `EsChild.staticProp` 能读到 `'P_STATIC'`。

实例与原地保留看 `inherits_instance_and_parent_call=true` 与 `inherits_inplace_keeps_methods=true`。子构造器里手动写了 `Parent.call(this, a)` 时，`new Child(3, 4)` 的 `.a` 为 3、`.b` 为 4、`inst.kind()` 返回 `'P'`，`instanceof` 对 `Child` 和 `Parent` 都是 true，直接原型为 `Child.prototype`，用 `Child.super_.prototype.kind.call(inst)` 借调父方法也得 `'P'`。没写 `Parent.call` 的 `BareChild` 实例 `.b` 为 4、`.kind()` 返回 `'P'`，但父类字段 `.a` 是 `undefined`。原地性测试先记下 `protoBefore2` 并提前挂 `earlyM`：调用后 `protoBefore2 === Child2.prototype` 为 true，`earlyM` 仍为自有函数，`getOwnPropertyNames` 排序精确等于 `['constructor', 'earlyM']`，实例调 `earlyM()` 和父方法 `baseM()` 分别得 `'early'`、`'base'`；`for...in` 可枚举键排序只有 `['baseM', 'earlyM']` 不含 `constructor`，印证不可枚举标志的作用。

错误 Map 结构由 `error_map_shape_and_neg_keys=true` 和 `error_map_first_five_exact=true` 验证。`util.getSystemErrorMap.length` 为 0，返回 `Map` 实例，本机 `m.size` 为 85；遍历全部条目时满足整数且小于 0 的键计数恰为 85，每个值都是长度 2 的数组且两个元素都是字符串，`Object.keys(m).length` 为 0。迭代前 5 项的 `[键, code名]` 精确是 `-4093` 配 `E2BIG`、`-4092` 配 `EACCES`、`-4091` 配 `EADDRINUSE`、`-4090` 配 `EADDRNOTAVAIL`、`-4089` 配 `EAFNOSUPPORT`，即从 -4093 逐项减 1 的 libuv 负码。

`error_map_samples_and_errno_contrast=true` 做了编码对照与真实系统错误闭环。`EACCES` 键为 `-4092`、消息 `'permission denied'`，`ENOENT` 键为 `-4058`、消息 `'no such file or directory'`，用负键调 `util.getSystemErrorName` 分别精确返回 `'EACCES'` 与 `'ENOENT'`。但 `os.constants.errno.EACCES` 在 Windows 上是正整数 `13` 且与 -4092 不等。脚本又在临时目录 `fs.readFileSync` 一个不存在文件并捕获异常，实测 `e.code` 为 `'ENOENT'`、`e.errno` 恰为 `-4058`，用 `m.get(e.errno)` 能直接取出 `ENOENT` 条目——系统调用错误的 `err.errno`、Map 负键和 `getSystemErrorName` 参数属于同一套 libuv 编码。

最后两行 `deprecate_meta_and_passthrough=true` 和 `deprecate_once_and_code_fields=true` 来自子脚本连跑两次：两次子进程退出码都是 0、`stderr` 长度都是 0（子进程内移除了默认警告打印器），且两次 `stdout` 字符串逐字节相等。JSON 中原函数与两个包装器的 `length` 都为 2、`util.deprecate.length` 为 3，`sameRef` 为 false，四次调用结果精确为 `[105, 112, 102, 3]`，说明 `this`、实参和返回值完全透传。收集到的警告共 2 条：第 1 条来自调三次的 `w1`，`name` 为 `'DeprecationWarning'`，`codeType` 为 `'string'`、`codeStr` 为 `'DEP_DEV_CUSTOM_1'`，消息 `'use_new_api_instead'`，有自有 `code` 属性且 `toString` 含 `DeprecationWarning`；第 2 条来自调一次的 `w2`，`name` 同为 `'DeprecationWarning'`，`codeType` 为 `'undefined'`、`codeStr` 为字符串 `'undefined'`，`hasCodeKey` 为 false，消息 `'plain_dep_msg_without_code'`。默认 `typeof process.noDeprecation` 也实测为 `'undefined'`。

## 常见报错与排查对照

这张对照表汇总 `util` 这三族工具在 Node v26.13.1 Windows 上最容易踩中的误用。注意很多坑不会抛异常——返回 `undefined`、查到 `undefined` 或只是少打/多打一条警告——所以单元测试里不能只写「调用不抛错」，必须对返回值类型、原型指针、描述符属性和捕获到的警告字段做精确断言。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `const Sub = util.inherits(Sub, Base)` 后 Sub 不能用 | `util.inherits` 原地改原型并返回 `undefined`，不是返回构造器的工厂 | 先定义函数 `Sub`，再单独一行调用 `util.inherits(Sub, Base)` 不接返回值 |
| 子类实例读不到父静态属性以为继承了 | `util.inherits` 不改构造器自身的原型，不建立静态继承链 | 显式在子构造器上挂载所需静态引用，或改用 ES6 `class extends` |
| 实例方法在但父类字段 `this.x` 是 `undefined` | `util.inherits` 只管原型链，不会替你调用父构造函数 | 在子构造函数开头显式写 `Parent.call(this, x)` 初始化实例字段 |
| 把 `w.code` 直接塞进 JSON 结果键丢了 | 未传 code 时 `w.code` 为 `undefined`，`JSON.stringify` 省略 `undefined` 值属性 | 先映射成字符串 `String(w.code)`、`null` 或 `typeof` 类型字符串再序列化 |
| 包装函数名丢了想断言原名失败 | `util.deprecate` 保留形参个数 `.length`，但包装器函数 `.name` 固定为 `'deprecated'` | 需要保留可辨识名字时在库文档注明，不要在代码里依赖包装器 `.name` |
| 拿 `os.constants.errno` 正码去查错误 Map 查不到 | Map 的键是 libuv 负错误码（如 -4092），而 CRT errno 常量为正值（如 13） | 对系统调用 `err.errno`（负 libuv 码）用 Map 查，或先按字符串 code 名遍历匹配 |
| 期望同一包装函数每次调用都打印弃用提示 | 同一 `util.deprecate` 返回实例内部有闭包标志，只发一次警告 | 理解一次警告语义；测试警告时用新包装实例或隔离子进程 |
| 在主进程同步调完包装器立刻断言警告数失败 | 警告事件经 `process.nextTick` 异步派发，同步刚调完监听器还没收到 | 放到独立子进程并在 `setImmediate` 回调里汇总警告后输出结果 |

## 包装器闭包隔离与原型链原地改写的边界

进阶脚本把三个 API 推到更细的边界：保留默认 stderr 打印器时的三种抑制路径与按 code 精准关闭、包装器 `.name` 与 0 到 3 参数长度保持、目标函数首调即抛异常时的警告行为、Map 键类型严格性，以及多层 `inherits` 链、重复调用幂等性和运行时改挂父构造器对既有实例的影响。

弃用相关断言全部通过同一个带子模式分支的子脚本用 `spawnSync` 启动本地 Node 子进程完成，共运行 6 个子进程；子进程标准输入忽略、标准输出和标准错误全部管道捕获到内存，外层只做长度、正则计数和 JSON 字段断言，绝不把子 stderr 原文透传。

```javascript
import util from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const checks = {};
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'util_a_'));

try {
  const childPath = path.join(td, 'adv_child.mjs');
  const childSrc = [
    "import util from 'node:util';",
    'const mode = process.argv[2];',
    "if (mode === 'cli_test') {",
    "  const w = util.deprecate((x) => x * 3, 'cli_hidden_msg', 'DEP_CLI_HIDDEN');",
    '  const val = w(14);',
    "  process.stdout.write(JSON.stringify({ val, noDepType: typeof process.noDeprecation, noDepFlag: process.noDeprecation === true }) + '\\n');",
    "} else if (mode === 'no_dep_assign') {",
    '  process.noDeprecation = true;',
    "  const w = util.deprecate((x) => x * 2, 'hidden_dep_msg', 'DEP_HIDDEN_TEST');",
    '  const val = w(21);',
    "  process.stdout.write(JSON.stringify({ val, noDepNow: process.noDeprecation }) + '\\n');",
    "} else if (mode === 'visible') {",
    "  const w = util.deprecate((x) => x + 1, 'visible_dep_msg_tag', 'DEP_VISIBLE_9');",
    '  const a = w(10);',
    '  const b = w(20);',
    "  setImmediate(() => { process.stdout.write(JSON.stringify({ sum: a + b }) + '\\n'); });",
    "} else if (mode === 'collect_adv') {",
    "  process.removeAllListeners('warning');",
    '  const warnings = [];',
    "  process.on('warning', (w) => {",
    '    warnings.push({ name: w.name, msg: w.message, codeType: typeof w.code, codeStr: String(w.code), hasCodeKey: hasOwnProp(w) });',
    '  });',
    '  function hasOwnProp(o) { return Object.prototype.hasOwnProperty.call(o, \'code\'); }',
    "  const fnSame = function (a, b) { return (a || 0) + (b || 0); };",
    "  const wa = util.deprecate(fnSame, 'same_msg');",
    "  const wb = util.deprecate(fnSame, 'same_msg');",
    '  wa(1); wa(2); wb(5);',
    "  const wThrow = util.deprecate(() => { throw new RangeError('first_throw'); }, 'throw_on_first', 'DEP_THROW_1');",
    "  let errCaught = '';",
    "  try { wThrow(); } catch (e) { errCaught = e.name + ':' + e.message; }",
    '  function checkThis() { return this === undefined; }',
    "  const wThis = util.deprecate(checkThis, 'this_check');",
    '  const strictThisUndef = wThis();',
    '  const fn0 = () => 1;',
    '  const fn1 = (a) => a;',
    '  function fn3(a, b, c) { return a + b + c; }',
    "  const w0 = util.deprecate(fn0, 'm0');",
    "  const w1 = util.deprecate(fn1, 'm1');",
    "  const w3 = util.deprecate(fn3, 'm3');",
    '  setImmediate(() => {',
    '    process.stdout.write(JSON.stringify({',
    '      warnings, totalCount: warnings.length, errCaught, strictThisUndef,',
    '      lengths: [w0.length, w1.length, w3.length],',
    '      wrapperNames: [w0.name, w1.name, w3.name], origFn3Name: fn3.name,',
    "    }) + '\\n');",
    '  });',
    '}',
  ].join('\n');
  fs.writeFileSync(childPath, childSrc, 'utf8');

  const opts = { cwd: td, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 };
  const runChild = (preArgs, mode) => spawnSync(process.execPath, [...preArgs, childPath, mode], opts);

  const sCliDefault = runChild([], 'cli_test');
  const sCliFlag = runChild(['--no-deprecation'], 'cli_test');
  const sNoDepAssign = runChild([], 'no_dep_assign');
  const sVisible = runChild([], 'visible');
  const sVisibleDisabled = runChild(['--disable-warning=DEP_VISIBLE_9'], 'visible');
  const sCollect = runChild([], 'collect_adv');

  const jAssign = sNoDepAssign.status === 0 ? JSON.parse(sNoDepAssign.stdout) : null;
  checks.process_no_dep_assignment = Boolean(jAssign &&
    sNoDepAssign.stderr.length === 0 && jAssign.val === 42 && jAssign.noDepNow === true
  );

  const jCliD = sCliDefault.status === 0 ? JSON.parse(sCliDefault.stdout) : null;
  const jCliF = sCliFlag.status === 0 ? JSON.parse(sCliFlag.stdout) : null;
  checks.cli_no_deprecation_flag = Boolean(jCliD && jCliF &&
    sCliDefault.stderr.length > 0 &&
    sCliDefault.stderr.includes('DeprecationWarning: cli_hidden_msg') &&
    jCliD.val === 42 && jCliD.noDepType === 'undefined' &&
    sCliFlag.stderr.length === 0 && jCliF.val === 42 &&
    jCliF.noDepType === 'boolean' && jCliF.noDepFlag === true
  );

  const matches = sVisible.stderr.match(/DeprecationWarning: visible_dep_msg_tag/g) || [];
  const jVis = sVisible.status === 0 ? JSON.parse(sVisible.stdout) : null;
  checks.default_stderr_single_warning = Boolean(jVis &&
    jVis.sum === 32 && matches.length === 1 &&
    sVisible.stderr.includes('[DEP_VISIBLE_9]') &&
    sVisible.stderr.includes('trace-deprecation') &&
    /\(node:\d+\)/.test(sVisible.stderr)
  );

  checks.cli_disable_warning_by_code = (
    sVisibleDisabled.status === 0 && sVisibleDisabled.stderr.length === 0 &&
    sVisibleDisabled.stdout === sVisible.stdout && sVisible.stdout.length > 0
  );

  const okCollect = sCollect.status === 0 && sCollect.stderr === '';
  const jc = okCollect ? JSON.parse(sCollect.stdout) : null;
  checks.same_message_distinct_wrappers = Boolean(jc &&
    jc.warnings.length === 4 && jc.totalCount === 4 &&
    jc.warnings[0].msg === 'same_msg' && jc.warnings[1].msg === 'same_msg' &&
    jc.warnings[0].name === 'DeprecationWarning' &&
    jc.warnings[0].codeType === 'undefined' && jc.warnings[0].hasCodeKey === false &&
    jc.warnings[1].codeStr === 'undefined'
  );
  checks.throws_still_warns_and_propagates = Boolean(jc &&
    jc.errCaught === 'RangeError:first_throw' &&
    jc.warnings[2].msg === 'throw_on_first' &&
    jc.warnings[2].codeStr === 'DEP_THROW_1' &&
    jc.warnings[2].name === 'DeprecationWarning' &&
    jc.warnings[3].msg === 'this_check' &&
    JSON.stringify(jc.warnings.map((w) => w.msg)) === JSON.stringify(['same_msg', 'same_msg', 'throw_on_first', 'this_check'])
  );
  checks.wrapper_name_and_zero_len = Boolean(jc &&
    JSON.stringify(jc.lengths) === JSON.stringify([0, 1, 3]) &&
    JSON.stringify(jc.wrapperNames) === JSON.stringify(['deprecated', 'deprecated', 'deprecated']) &&
    jc.origFn3Name === 'fn3' && jc.strictThisUndef === true
  );

  const m = util.getSystemErrorMap();
  checks.map_keys_are_numbers_not_strings = (
    m.has(-4092) && JSON.stringify(m.get(-4092)) === JSON.stringify(['EACCES', 'permission denied']) &&
    !m.has('EACCES') && m.get('EACCES') === undefined &&
    !m.has(13) && m.get(13) === undefined &&
    JSON.stringify(m.get(-4058)) === JSON.stringify(['ENOENT', 'no such file or directory'])
  );

  function A(x) { this.x = x; }
  A.prototype.who = function () { return 'A' + this.x; };
  function B(x) { A.call(this, x); }
  util.inherits(B, A);
  function C(x) { B.call(this, x); }
  util.inherits(C, B);
  class EA { constructor(x) { this.x = x; } }
  class EB extends EA {}
  class EC extends EB {}
  const cInst = new C(7);
  checks.inherits_multilevel_and_es6_static = (
    cInst.who() === 'A7' && cInst.x === 7 &&
    cInst instanceof A && cInst instanceof B && cInst instanceof C &&
    C.super_ === B && B.super_ === A &&
    Object.getPrototypeOf(C.prototype) === B.prototype &&
    Object.getPrototypeOf(C) === Function.prototype &&
    Object.getPrototypeOf(EC) === EB
  );

  function R(x) { A.call(this, x); }
  R.prototype.who = function () { return 'R' + this.x; };
  function Sub(x) { R.call(this, x); }
  util.inherits(Sub, R);
  const preRetargetInst = new Sub(5);
  const rAgain1 = util.inherits(Sub, R);
  const rAgain2 = util.inherits(Sub, R);
  const namesAfterRepeat = Object.getOwnPropertyNames(Sub.prototype).sort();
  function D() {}
  D.prototype.who = function () { return 'D' + this.x; };
  util.inherits(Sub, D);
  checks.inherits_idempotent_and_retarget = (
    rAgain1 === undefined && rAgain2 === undefined &&
    JSON.stringify(namesAfterRepeat) === JSON.stringify(['constructor']) &&
    Object.getPrototypeOf(Sub.prototype) === D.prototype &&
    Sub.super_ === D &&
    new Sub(5).who() === 'D5' &&
    preRetargetInst.who() === 'D5' &&
    !(Sub.prototype instanceof R)
  );
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}

const order = [
  'process_no_dep_assignment',
  'cli_no_deprecation_flag',
  'default_stderr_single_warning',
  'cli_disable_warning_by_code',
  'same_message_distinct_wrappers',
  'throws_still_warns_and_propagates',
  'wrapper_name_and_zero_len',
  'map_keys_are_numbers_not_strings',
  'inherits_multilevel_and_es6_static',
  'inherits_idempotent_and_retarget',
];
if (fs.existsSync(td)) process.exit(1);
for (const k of order) {
  if (checks[k] !== true) {
    process.stderr.write('check failed: ' + k + '\n');
    process.exit(1);
  }
}
process.stdout.write(order.map((k) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
process_no_dep_assignment=true
cli_no_deprecation_flag=true
default_stderr_single_warning=true
cli_disable_warning_by_code=true
same_message_distinct_wrappers=true
throws_still_warns_and_propagates=true
wrapper_name_and_zero_len=true
map_keys_are_numbers_not_strings=true
inherits_multilevel_and_es6_static=true
inherits_idempotent_and_retarget=true
```

抑制路径前两条 `process_no_dep_assignment=true` 和 `cli_no_deprecation_flag=true` 覆盖进程内赋值与 CLI 参数。子进程设置 `process.noDeprecation = true`（保留默认警告打印器）后调用包装函数得 42，`noDeprecation` 读回 `true`，子 stderr 字节数为 0。同一未内置赋值的脚本不加参数运行时 stderr 长度大于 0 且含 `DeprecationWarning: cli_hidden_msg`，结果值 42（`x * 3` 乘 14）且 `typeof process.noDeprecation` 为 `'undefined'`；加 `--no-deprecation` 启动后 stderr 长度变为 0，值仍 42，且 `process.noDeprecation` 变为布尔 `true`（`noDepFlag` 为 true）。

`default_stderr_single_warning=true` 和 `cli_disable_warning_by_code=true` 验证默认输出与按 code 消音。默认打印器下子进程对包装器连调 `w(10)` 和 `w(20)`（函数为 `x + 1`），stdout 给出和为 32 的 JSON；外层对捕获 stderr 全局匹配 `DeprecationWarning: visible_dep_msg_tag` 的次数精确为 1，且 stderr 含 `[DEP_VISIBLE_9]`、含 `trace-deprecation` 提示、匹配括号内 `node:` 加数字的 PID 模式——这正是不能把子 stderr 原文外发的原因。改用 `--disable-warning=DEP_VISIBLE_9` 启动同一脚本后，子进程返回码 0、stderr 长度精确为 0，且 `stdout` 与未抑制运行逐字节相同。

实例隔离与异常由 `same_message_distinct_wrappers=true`、`throws_still_warns_and_propagates=true` 和 `wrapper_name_and_zero_len=true` 三连验证。同一目标函数包出同消息 `'same_msg'` 的两个包装器 `wa` 与 `wb`（分别调 2 次和 1 次）各自只发一次警告，再加上抛错包装器和 `this` 检查包装器各调 1 次后警告总数精确为 4，消息顺序严格为 `'same_msg'`、`'same_msg'`、`'throw_on_first'`、`'this_check'`。前两条 `same_msg` 警告都是 `DeprecationWarning`、`codeType` 为 `'undefined'`、`hasCodeKey` 为 false、`codeStr` 为 `'undefined'`——同目标同消息不同实例也各自独立去重。目标首调抛 `RangeError` 时异常同步抛给调用方（捕获文本为 `RangeError:first_throw`）且仍发出了它的首次警告（第三条 codeStr 为 `'DEP_THROW_1'`）。最后三个 0、1、3 参函数包装后 `length` 保持 `[0, 1, 3]`，但 `.name` 全为 `'deprecated'`，原函数名仍为 `'fn3'`；普通 ESM 严格模式调用被包函数时 `this === undefined` 为 true。

`map_keys_are_numbers_not_strings=true` 钉死 Map 键类型：`m.has(-4092)` 为 true 且 `m.get(-4092)` 精确是 `['EACCES', 'permission denied']`，而 `m.has('EACCES')` 为 false、`m.get('EACCES')` 为 `undefined`，`m.has(13)` 为 false、`m.get(13)` 为 `undefined`；`m.get(-4058)` 精确是 `['ENOENT', 'no such file or directory']`。想按字符串 code 名查条目时不能直接拿字符串当键，得遍历 `v[0]` 匹配或先确定负数值键。

最后两条 `inherits_multilevel_and_es6_static=true` 与 `inherits_idempotent_and_retarget=true` 覆盖链式与重定向。三层 `A` 到 `B` 到 `C` 链上 `new C(7)` 调 `who()` 得 `'A7'`、`.x` 为 7，`instanceof` A、B、C 全为 true，`C.super_ === B`、`B.super_ === A`，`C` 构造器原型仍是 `Function.prototype`，而 ES6 三层 `extends` 里 `EC` 的构造器原型是 `EB`。对同一对父子重复调 `util.inherits` 两次返回都是 `undefined` 且自有属性名仍只有 `['constructor']`；随后改调 `util.inherits(Sub, D)` 重定向后，原型指针指向 `D.prototype`、`super_` 变为 `D`，新实例 `who()` 返回 `'D5'`，连重定向前已创建的 `preRetargetInst` 调 `who()` 也变成 `'D5'`（老实例引用的仍是那个被原地改内部原型的 `Sub.prototype` 对象），且 `Sub.prototype instanceof R` 变为 false。

## 注意事项与适用边界

- `util.inherits` 返回 `undefined` 且只管原型链：不要当工厂函数接收返回值，也不要指望它初始化父类实例字段或继承父构造器静态属性。
- `getSystemErrorMap` 的键是数值型 libuv 负码而非字符串 code 名或 CRT 正 errno；本机 size 85 与 Node 版本相关，跨版本断言结构不要写死键总数。
- 包装器 `.name` 固定为 `'deprecated'` 而 `.length` 保留原函数值；无 code 警告没有自有 `code` 属性，序列化前把 `undefined` 映射成字符串或 `null`。
- 不要在共享库顶层设置 `process.noDeprecation = true`（会吞掉整个进程的弃用提示）；优先由用户在启动命令传 `--no-deprecation` 或按 code 精准关闭。

