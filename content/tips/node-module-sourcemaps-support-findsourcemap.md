---
title: Node 源码映射开关与 findSourceMap 缓存边界实测
slug: node-module-sourcemaps-support-findsourcemap
summary: process 开关全开三项而 module 开关重置子开关，findSourceMap 只查加载时注册的缓存。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-31'
publishedAt: '2026-12-31'
tags:
- nodejs
- sourcemap
- module
- debugging
---

在 Node.js 中管理源码映射支持时，getSourceMapsSupport、setSourceMapsSupport、process.setSourceMapsEnabled 与 findSourceMap 分别负责读快照、改选项、切组合开关和查映射缓存，本文在隔离子进程里实测这组 API。

两个开关名字相近却语义不同。process.setSourceMapsEnabled 收布尔把三项标志一起设为该值；module.setSourceMapsSupport 也只收布尔，却得到总开关为该值、两子开关 false 的组合并返回 undefined。传含 mode 的对象抛 ERR_INVALID_ARG_TYPE 的 TypeError。process.sourceMapsEnabled 只有 getter，直接赋值也抛 TypeError。

findSourceMap 查的是进程内已注册的映射缓存，不替你临时读磁盘解析 sourceMappingURL。模块在未开支持时加载后业务导出照常返回，事后补开或重复 require 都不补登。反之首次加载那一刻条件满足（启动参数或提前调布尔 API），内联与外置 map 都会登记，可用 SourceMap 实例、版本 3 与 payload.sources 验证。

Windows 路径与 node_modules 过滤也有实测细节：绝对路径、path.resolve、正斜杠路径、path.relative 算出的相对路径或 file 协议 href 字符串都能命中，URL 实例与非字符串返回 undefined，连目录路径本身也返回 undefined，盘符小写查不到而大写能命中。nodeModules 子开关既在加载时决定包内文件是否入缓存，也在查询时决定已缓存条目是否可见；普通目录已缓存映射关开关后仍可查。

## 操作与核心参数

核心代码在父进程不改任何全局映射开关，而是启动两个隔离子进程：第一个在未开支持时加载带内联映射的 cjs 文件，再分别调用两种开关 API 观察快照字段变化与对象参数报错。

第二个带 --enable-source-maps 启动，加载映射版 cjs 与 mjs 模块并核对导出值与 SourceMap 实例来源，最后确认临时目录已删除。

```javascript
import { spawnSync } from 'node:child_process';
function runChild(code, extra = []) {
  const r = spawnSync(process.execPath, [...extra, '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0 || r.stderr !== '') throw new Error('child_failed');
  return JSON.parse(r.stdout.trim());
}
const offCode = [
  "import module from 'node:module'; import process from 'node:process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createRequire } from 'node:module';",
  "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core_sm_off_')); const out = {}; const NL = String.fromCharCode(10);",
  "try { out.defaultJson = JSON.stringify(module.getSourceMapsSupport());",
  "  const b64 = Buffer.from(JSON.stringify({ version: 3, sources: ['https://example.test/src/off_orig.ts'], names: [], mappings: 'AAAA' })).toString('base64');",
  "  const p = path.join(tmp, 'off.cjs'); fs.writeFileSync(p, 'module.exports = 42;' + NL + '//# sourceMappingURL=data:application/json;base64,' + b64 + NL);",
  "  out.cjsExport = createRequire(path.join(tmp, 'e.cjs'))(p); out.findAfterLoadOff = typeof module.findSourceMap(p);",
  "  module.setSourceMapsSupport(true); out.modTrueJson = JSON.stringify(module.getSourceMapsSupport());",
  "  process.setSourceMapsEnabled(true); out.procTrueJson = JSON.stringify(module.getSourceMapsSupport());",
  "  out.findAfterLateEnable = typeof module.findSourceMap(p);",
  "  try { module.setSourceMapsSupport({ enabled: true }); } catch (e) { out.objArgErr = e.name + ':' + e.code; }",
  "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
  "out.tmpGone = !fs.existsSync(tmp); console.log(JSON.stringify(out));",
].join('\n');
const flagCode = [
  "import module from 'node:module'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createRequire } from 'node:module'; import { pathToFileURL } from 'node:url';",
  "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core_sm_flag_')); const out = {}; const NL = String.fromCharCode(10);",
  "try {",
  "  const b64 = Buffer.from(JSON.stringify({ version: 3, sources: ['https://example.test/src/flag_orig.ts'], names: [], mappings: 'AAAA' })).toString('base64');",
  "  const cjsP = path.join(tmp, 'on.cjs'), mjsP = path.join(tmp, 'on.mjs');",
  "  fs.writeFileSync(cjsP, 'module.exports = 5;' + NL + '//# sourceMappingURL=data:application/json;base64,' + b64 + NL); fs.writeFileSync(mjsP, 'export const v = 7;' + NL + '//# sourceMappingURL=data:application/json;base64,' + b64 + NL);",
  "  out.cjsVal = createRequire(path.join(tmp, 'e.cjs'))(cjsP); const sc = module.findSourceMap(cjsP);",
  "  out.cjsInst = sc instanceof module.SourceMap; out.cjsSources = sc ? sc.payload.sources.join(',') : '';",
  "  const m = await import(pathToFileURL(mjsP).href); out.esmVal = m.v; const se = module.findSourceMap(mjsP);",
  "  out.esmInst = se instanceof module.SourceMap; out.esmVer = se ? se.payload.version : -1;",
  "} finally { fs.rmSync(tmp, { recursive: true, force: true }); }",
  "out.tmpGone = !fs.existsSync(tmp); console.log(JSON.stringify(out));",
].join('\n');
const a = runChild(offCode);
const b = runChild(flagCode, ['--enable-source-maps']);
const summary = [
  'default_support: ' + a.defaultJson,
  'module_set_true: ' + a.modTrueJson,
  'process_set_true: ' + a.procTrueJson,
  'object_arg_error: ' + a.objArgErr,
  'loaded_off_find: ' + a.findAfterLoadOff + ' late_enable_find: ' + a.findAfterLateEnable,
  'flag_cjs_registered: ' + (b.cjsVal === 5 && b.cjsInst) + ' sources: ' + b.cjsSources,
  'flag_esm_registered: ' + (b.esmVal === 7 && b.esmInst) + ' version: ' + b.esmVer,
  'temp_dirs_removed: ' + (a.tmpGone && b.tmpGone),
];
process.stdout.write(summary.join('\n') + '\n');
```

| API 或属性 | 参数与返回形态 | 本机子进程实测结论 |
|---|---|---|
| module.getSourceMapsSupport 返回值 | 零参数函数返回含三个布尔字段的对象，字段名排序为 enabled、generatedCode、nodeModules | 默认三项全为 false，返回的是同一个冻结且原型为 null 的对象，改属性会抛 TypeError |
| process.setSourceMapsEnabled 开关 | 只接收布尔参数，同步修改三个支持标志与 process.sourceMapsEnabled | 传 true 三项全 true，传 false 三项全 false，重复调用幂等，非布尔参数抛参数类型错误码 |
| process.sourceMapsEnabled 属性 | 只读访问器属性，初始值为布尔 false，反映进程级源码映射总开关状态 | 描述符有 getter 无 setter，模块严格模式下直接赋值抛无 code 的 TypeError 且不改变原状态 |
| module.setSourceMapsSupport 开关 | 长度为 1 的单参数函数，只收布尔值并返回 undefined | 传 true 得到总开关开而两个子开关为 false，传 false 三项全 false，会覆盖已有子开关状态 |
| module.findSourceMap 查询输入 | 单参数函数，接收文件路径字符串或 file URL 字符串，返回缓存对象或 undefined | 不存在路径、空串、数字、对象、null 与 URL 实例均不抛错地返回 undefined |
| findSourceMap 返回对象身份验证 | 命中时返回 SourceMap 类的实例，映射内容挂在 payload 属性上 | instanceof module.SourceMap 为 true，版本字段为 3，来源字段是标签数组 |
| nodeModules 子开关的双重过滤 | 控制 node_modules 内模块的映射支持以及在 findSourceMap 查询中的可见性 | 内层目录模块在该子开关关闭时加载不入缓存，已缓存条目在该子开关关闭时也查不到 |

## 构建产物排查与测试进程里的映射查询

在构建插件或 CI 诊断脚本里，常想确认编译产物加载后源码映射是否已被 Node 接管。常见错法是在测试进程调开关再 require 并断言 findSourceMap 有值：若模块早被加载过或子开关不符预期，查询就会落空。把时序放进独立子进程重现，可区分未注册、被查询过滤与路径不匹配三类原因。

操作时先在子进程决定是否带 --enable-source-maps 启动参数，或在加载业务模块前调布尔开关，再用 createRequire 加载 cjs、用 href 字符串动态 import mjs。确认导出值后检查是否命中 SourceMap 实例、版本是否为 3、payload.sources 是否符合标签。sources 里的 https 地址只是字符串标签，Node 不会为查询发网络请求。

Windows 上查询统一传 path.resolve 原生路径或 href 字符串，别传 URL 实例也别改小写盘符。实验放在 spawnSync 子进程跑，子进程用 mkdtempSync 建临时目录并在 finally 中清理、复原开关，不污染父进程与磁盘。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawnSync } from 'node:child_process';

function runChild(src, extraArgs = []) {
  const r = spawnSync(process.execPath, [...extraArgs, '--input-type=module', '-e', src], {
    encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || r.stderr !== '') {
    throw new Error('child_failed');
  }
  return JSON.parse(r.stdout.trim());
}

function guard(fn) {
  try { return fn() === true; } catch { return false; }
}

const C_STATE_IMPORTS = [
  "import module from 'node:module';",
  "import process from 'node:process';",
];

const C_FS_IMPORTS = [
  "import module from 'node:module';",
  "import process from 'node:process';",
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  "import { createRequire } from 'node:module';",
  "import { pathToFileURL } from 'node:url';",
  "const NL = String.fromCharCode(10);",
  "const mkInline = (label) => 'data:application/json;base64,' + Buffer.from(JSON.stringify({ version: 3, sources: [label], names: [], mappings: 'AAAA' }), 'utf8').toString('base64');",
];

const checks = [
  ['support_defaults_keys_and_lengths', () => {
    const src = [
      ...C_STATE_IMPORTS,
      "const s0 = module.getSourceMapsSupport();",
      "const d = Object.getOwnPropertyDescriptor(process, 'sourceMapsEnabled');",
      "const out = {",
      "  keys: Object.keys(s0).sort().join(','),",
      "  json: JSON.stringify(s0),",
      "  pf: process.sourceMapsEnabled,",
      "  pfType: typeof process.sourceMapsEnabled,",
      "  lens: [module.getSourceMapsSupport.length, module.setSourceMapsSupport.length, process.setSourceMapsEnabled.length, module.findSourceMap.length],",
      "  hasGet: typeof d.get === 'function',",
      "  hasSet: d.set !== undefined,",
      "  frozen: Object.isFrozen(s0),",
      "  protoNull: Object.getPrototypeOf(s0) === null,",
      "  sameRef: s0 === module.getSourceMapsSupport(),",
      "};",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.keys === 'enabled,generatedCode,nodeModules'
      && j.json === '{"enabled":false,"nodeModules":false,"generatedCode":false}'
      && j.pf === false && j.pfType === 'boolean'
      && JSON.stringify(j.lens) === '[0,1,1,1]'
      && j.hasGet === true && j.hasSet === false
      && j.frozen === true && j.protoNull === true && j.sameRef === true;
  }],

  ['process_set_enabled_full_toggle_and_direct_assign', () => {
    const src = [
      ...C_STATE_IMPORTS,
      "const initJson = JSON.stringify(module.getSourceMapsSupport());",
      "const out = { initJson };",
      "process.setSourceMapsEnabled(true);",
      "out.onJson = JSON.stringify(module.getSourceMapsSupport());",
      "out.pfOn = process.sourceMapsEnabled;",
      "process.setSourceMapsEnabled(true);",
      "out.onJsonRepeat = JSON.stringify(module.getSourceMapsSupport());",
      "process.setSourceMapsEnabled(false);",
      "out.offJson = JSON.stringify(module.getSourceMapsSupport());",
      "out.pfOff = process.sourceMapsEnabled;",
      "process.setSourceMapsEnabled(false);",
      "out.offJsonRepeat = JSON.stringify(module.getSourceMapsSupport());",
      "try { process.sourceMapsEnabled = true; out.assignErr = 'NO_THROW'; } catch (e) { out.assignErr = e.name + ':' + (e.code || 'NOCODE'); }",
      "out.pfAfterAssign = process.sourceMapsEnabled;",
      "out.finalJson = JSON.stringify(module.getSourceMapsSupport());",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.initJson === '{"enabled":false,"nodeModules":false,"generatedCode":false}'
      && j.onJson === '{"enabled":true,"nodeModules":true,"generatedCode":true}' && j.pfOn === true && j.onJsonRepeat === j.onJson
      && j.offJson === j.initJson && j.pfOff === false && j.offJsonRepeat === j.offJson
      && j.assignErr === 'TypeError:NOCODE' && j.pfAfterAssign === false && j.finalJson === j.initJson;
  }],

  ['set_support_strict_bool_and_subflag_reset', () => {
    const src = [
      ...C_STATE_IMPORTS,
      "const initJson = JSON.stringify(module.getSourceMapsSupport());",
      "const badVals = [{ enabled: true }, { mode: 'off' }, { mode: 'file' }, { mode: 'bundle' }, { mode: 'not_a_real_mode' }, 'true', 'false', 1, 0, null, undefined, {}, new Boolean(true)];",
      "let badOkCount = 0;",
      "let stateUnchanged = true;",
      "for (const v of badVals) {",
      "  try { module.setSourceMapsSupport(v); } catch (e) { if (e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE') badOkCount++; }",
      "  if (JSON.stringify(module.getSourceMapsSupport()) !== initJson || process.sourceMapsEnabled !== false) stateUnchanged = false;",
      "}",
      "const retTrue = module.setSourceMapsSupport(true);",
      "const afterTrue = JSON.stringify(module.getSourceMapsSupport());",
      "const pfAfterTrue = process.sourceMapsEnabled;",
      "process.setSourceMapsEnabled(true);",
      "module.setSourceMapsSupport(true);",
      "const afterTrueAgain = JSON.stringify(module.getSourceMapsSupport());",
      "process.setSourceMapsEnabled(true);",
      "module.setSourceMapsSupport(false);",
      "const afterFalseFromAllTrue = JSON.stringify(module.getSourceMapsSupport());",
      "module.setSourceMapsSupport(false);",
      "const finalJson = JSON.stringify(module.getSourceMapsSupport());",
      "console.log(JSON.stringify({ nBad: badVals.length, badOkCount, stateUnchanged, retUndef: retTrue === undefined, afterTrue, pfAfterTrue, afterTrueAgain, afterFalseFromAllTrue, finalJson }));",
    ].join('\n');
    const j = runChild(src);
    const J0 = '{"enabled":false,"nodeModules":false,"generatedCode":false}';
    const JMOD = '{"enabled":true,"nodeModules":false,"generatedCode":false}';
    return j.nBad === 13 && j.badOkCount === 13 && j.stateUnchanged === true
      && j.retUndef === true && j.afterTrue === JMOD && j.pfAfterTrue === true
      && j.afterTrueAgain === JMOD && j.afterFalseFromAllTrue === J0 && j.finalJson === J0;
  }],

  ['process_set_enabled_rejects_non_bool', () => {
    const src = [
      ...C_STATE_IMPORTS,
      "const badVals = ['bad', '', 'true', 'false', 1, 0, -1, null, undefined, {}, []];",
      "let okCount = 0;",
      "let stateClean = true;",
      "for (const v of badVals) {",
      "  try { process.setSourceMapsEnabled(v); } catch (e) { if (e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE') okCount++; }",
      "  if (process.sourceMapsEnabled !== false || module.getSourceMapsSupport().enabled !== false) stateClean = false;",
      "}",
      "console.log(JSON.stringify({ n: badVals.length, okCount, stateClean }));",
    ].join('\n');
    const j = runChild(src);
    return j.n === 11 && j.okCount === 11 && j.stateClean === true;
  }],

  ['find_missing_nonstrings_and_plain_cjs', () => {
    const src = [
      ...C_FS_IMPORTS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_b5_'));",
      "const out = {};",
      "try {",
      "  const s0 = module.getSourceMapsSupport();",
      "  out.flagJson = JSON.stringify(s0);",
      "  out.missingUndef = module.findSourceMap(path.join(tmp, 'absent.cjs')) === undefined;",
      "  out.nonStrUndef = [null, undefined, 123, {}, ''].every(v => module.findSourceMap(v) === undefined);",
      "  const plainP = path.join(tmp, 'plain.cjs');",
      "  fs.writeFileSync(plainP, 'module.exports = 5;' + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  out.plainVal = require(plainP);",
      "  out.plainFind = typeof module.findSourceMap(plainP);",
      "} finally { fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src, ['--enable-source-maps']);
    return j.flagJson === '{"enabled":true,"nodeModules":true,"generatedCode":true}'
      && j.missingUndef === true && j.nonStrUndef === true
      && j.plainVal === 5 && j.plainFind === 'undefined' && j.tmpGone === true;
  }],

  ['cjs_esm_loaded_off_no_retroactive_register', () => {
    const src = [
      ...C_FS_IMPORTS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_b6_'));",
      "const out = {};",
      "try {",
      "  const cjsP = path.join(tmp, 'm_off.cjs');",
      "  const mjsP = path.join(tmp, 'm_off.mjs');",
      "  fs.writeFileSync(cjsP, 'module.exports = 42;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/cjs_off.ts') + NL, 'utf8');",
      "  fs.writeFileSync(mjsP, 'export const v = 7;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/esm_off.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  out.beforeCjs = typeof module.findSourceMap(cjsP);",
      "  out.beforeEsm = typeof module.findSourceMap(mjsP);",
      "  out.cjsVal = require(cjsP);",
      "  out.afterCjsReq = typeof module.findSourceMap(cjsP);",
      "  const em = await import(pathToFileURL(mjsP).href);",
      "  out.esmVal = em.v;",
      "  out.afterEsmImport = typeof module.findSourceMap(mjsP);",
      "  process.setSourceMapsEnabled(true);",
      "  out.pfAfterEnable = process.sourceMapsEnabled;",
      "  out.afterEnableCjs = typeof module.findSourceMap(cjsP);",
      "  out.afterEnableEsm = typeof module.findSourceMap(mjsP);",
      "  out.cjsValAgain = require(cjsP);",
      "  out.afterReRequire = typeof module.findSourceMap(cjsP);",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.beforeCjs === 'undefined' && j.beforeEsm === 'undefined'
      && j.cjsVal === 42 && j.afterCjsReq === 'undefined'
      && j.esmVal === 7 && j.afterEsmImport === 'undefined'
      && j.pfAfterEnable === true && j.afterEnableCjs === 'undefined' && j.afterEnableEsm === 'undefined'
      && j.cjsValAgain === 42 && j.afterReRequire === 'undefined' && j.tmpGone === true;
  }],

  ['cli_flag_cjs_and_external_map_registered', () => {
    const src = [
      ...C_FS_IMPORTS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_b7_'));",
      "const out = {};",
      "try {",
      "  const cjsP = path.join(tmp, 'm_cjs.cjs');",
      "  fs.writeFileSync(cjsP, 'module.exports = 42;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/cjs_orig.ts') + NL, 'utf8');",
      "  const extJsP = path.join(tmp, 'ext.cjs');",
      "  fs.writeFileSync(path.join(tmp, 'ext.cjs.map'), JSON.stringify({ version: 3, sources: ['https://example.test/src/ext_orig.ts'], names: [], mappings: 'AAAA' }), 'utf8');",
      "  fs.writeFileSync(extJsP, 'module.exports = 99;' + NL + '//# sourceMappingURL=ext.cjs.map' + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  out.beforeCjs = typeof module.findSourceMap(cjsP);",
      "  out.cjsVal = require(cjsP);",
      "  const smC = module.findSourceMap(cjsP);",
      "  out.cjsInst = smC instanceof module.SourceMap;",
      "  out.cjsType = typeof smC;",
      "  out.cjsVer = smC ? smC.payload.version : -1;",
      "  out.cjsSources = smC ? smC.payload.sources.join(',') : '';",
      "  out.cjsSrcLen = smC ? smC.payload.sources.length : -1;",
      "  out.extVal = require(extJsP);",
      "  const smE = module.findSourceMap(extJsP);",
      "  out.extInst = smE instanceof module.SourceMap;",
      "  out.extVer = smE ? smE.payload.version : -1;",
      "  out.extSources = smE ? smE.payload.sources.join(',') : '';",
      "} finally { fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src, ['--enable-source-maps']);
    return j.beforeCjs === 'undefined' && j.cjsVal === 42
      && j.cjsInst === true && j.cjsType === 'object' && j.cjsVer === 3
      && j.cjsSources === 'https://example.test/src/cjs_orig.ts' && j.cjsSrcLen === 1
      && j.extVal === 99 && j.extInst === true && j.extVer === 3
      && j.extSources === 'https://example.test/src/ext_orig.ts' && j.tmpGone === true;
  }],

  ['cli_flag_esm_inline_and_external_registered', () => {
    const src = [
      ...C_FS_IMPORTS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_b8_'));",
      "const out = {};",
      "try {",
      "  const m1 = path.join(tmp, 'e1.mjs');",
      "  fs.writeFileSync(m1, 'export const v = 7;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/esm_orig.ts') + NL, 'utf8');",
      "  const m2 = path.join(tmp, 'e2.mjs');",
      "  fs.writeFileSync(path.join(tmp, 'e2.mjs.map'), JSON.stringify({ version: 3, sources: ['https://example.test/src/esm_ext_orig.ts'], names: [], mappings: 'AAAA' }), 'utf8');",
      "  fs.writeFileSync(m2, 'export const v = 88;' + NL + '//# sourceMappingURL=e2.mjs.map' + NL, 'utf8');",
      "  out.before1 = typeof module.findSourceMap(m1);",
      "  out.before2 = typeof module.findSourceMap(m2);",
      "  const mod1 = await import(pathToFileURL(m1).href);",
      "  const mod2 = await import(pathToFileURL(m2).href);",
      "  out.v1 = mod1.v; out.v2 = mod2.v;",
      "  const sm1 = module.findSourceMap(m1);",
      "  const sm2 = module.findSourceMap(m2);",
      "  out.inst1 = sm1 instanceof module.SourceMap;",
      "  out.inst2 = sm2 instanceof module.SourceMap;",
      "  out.ver1 = sm1 ? sm1.payload.version : -1;",
      "  out.ver2 = sm2 ? sm2.payload.version : -1;",
      "  out.src1 = sm1 ? sm1.payload.sources.join(',') : '';",
      "  out.src2 = sm2 ? sm2.payload.sources.join(',') : '';",
      "} finally { fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src, ['--enable-source-maps']);
    return j.before1 === 'undefined' && j.before2 === 'undefined' && j.v1 === 7 && j.v2 === 88
      && j.inst1 === true && j.inst2 === true && j.ver1 === 3 && j.ver2 === 3
      && j.src1 === 'https://example.test/src/esm_orig.ts'
      && j.src2 === 'https://example.test/src/esm_ext_orig.ts' && j.tmpGone === true;
  }],

  ['early_api_enable_before_load_registers', () => {
    const src = [
      ...C_FS_IMPORTS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_b9_'));",
      "const out = {};",
      "try {",
      "  module.setSourceMapsSupport(true);",
      "  out.modSupportJson = JSON.stringify(module.getSourceMapsSupport());",
      "  const cjsP = path.join(tmp, 'early.cjs');",
      "  fs.writeFileSync(cjsP, 'module.exports = 15;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/early_cjs.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  out.cjsVal = require(cjsP);",
      "  const smC = module.findSourceMap(cjsP);",
      "  out.cjsReg = smC instanceof module.SourceMap && smC.payload.version === 3 && smC.payload.sources.join(',') === 'https://example.test/src/early_cjs.ts';",
      "  process.setSourceMapsEnabled(true);",
      "  const mjsP = path.join(tmp, 'early.mjs');",
      "  fs.writeFileSync(mjsP, 'export const v = 26;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/early_esm.ts') + NL, 'utf8');",
      "  const em = await import(pathToFileURL(mjsP).href);",
      "  out.esmVal = em.v;",
      "  const smE = module.findSourceMap(mjsP);",
      "  out.esmReg = smE instanceof module.SourceMap && smE.payload.version === 3 && smE.payload.sources.join(',') === 'https://example.test/src/early_esm.ts';",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.modSupportJson === '{"enabled":true,"nodeModules":false,"generatedCode":false}'
      && j.cjsVal === 15 && j.cjsReg === true
      && j.esmVal === 26 && j.esmReg === true && j.tmpGone === true;
  }],

  ['find_source_map_path_forms', () => {
    const src = [
      ...C_FS_IMPORTS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_b10_'));",
      "const out = {};",
      "const origCwd = process.cwd();",
      "try {",
      "  const p = path.join(tmp, 'm.cjs');",
      "  fs.writeFileSync(p, 'module.exports = 1;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/p_orig.ts') + NL, 'utf8');",
      "  createRequire(path.join(tmp, 'entry.cjs'))(p);",
      "  const hit = (x) => { const sm = module.findSourceMap(x); return sm instanceof module.SourceMap && sm.payload.version === 3 && sm.payload.sources.join(',') === 'https://example.test/src/p_orig.ts'; };",
      "  const hasUpperDrive = /^[A-Z]:/.test(p);",
      "  out.hasUpperDrive = hasUpperDrive;",
      "  out.nativeHit = hit(p);",
      "  out.resolveHit = hit(path.resolve(p));",
      "  out.fwdHit = hit(p.split(path.sep).join('/'));",
      "  out.hrefHit = hit(pathToFileURL(p).href);",
      "  const rel = path.relative(origCwd, p);",
      "  out.relNonEmpty = typeof rel === 'string' && rel.length > 0;",
      "  out.relHit = hit(rel);",
      "  process.chdir(tmp);",
      "  try { out.bareNameHit = hit('m.cjs'); } finally { process.chdir(origCwd); }",
      "  out.upperDriveHit = hasUpperDrive && hit(p[0].toUpperCase() + p.slice(1));",
      "  out.urlObjUndef = module.findSourceMap(pathToFileURL(p)) === undefined;",
      "  out.lowerDriveUndef = hasUpperDrive && module.findSourceMap(p[0].toLowerCase() + p.slice(1)) === undefined;",
      "  out.missingUndef = module.findSourceMap(path.join(tmp, 'nope.cjs')) === undefined;",
      "} finally { process.chdir(origCwd); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src, ['--enable-source-maps']);
    return j.hasUpperDrive === true
      && j.nativeHit && j.resolveHit && j.fwdHit && j.hrefHit
      && j.relNonEmpty && j.relHit && j.bareNameHit && j.upperDriveHit
      && j.urlObjUndef && j.lowerDriveUndef && j.missingUndef && j.tmpGone;
  }],
];

const results = checks.map(([k, fn]) => [k, guard(fn)]);
const failed = results.filter(([, ok]) => !ok).map(([k]) => k);
if (failed.length || results.length !== 10) {
  throw new Error('FAILED_CHECKS:' + failed.join(','));
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
support_defaults_keys_and_lengths=true
process_set_enabled_full_toggle_and_direct_assign=true
set_support_strict_bool_and_subflag_reset=true
process_set_enabled_rejects_non_bool=true
find_missing_nonstrings_and_plain_cjs=true
cjs_esm_loaded_off_no_retroactive_register=true
cli_flag_cjs_and_external_map_registered=true
cli_flag_esm_inline_and_external_registered=true
early_api_enable_before_load_registers=true
find_source_map_path_forms=true
```

![Node 源码映射开关与 findSourceMap 缓存边界实测 终端实测输出截图](/images/node-module-sourcemaps-support-findsourcemap-output.png)

前三条断言拆开核实两个开关与快照。`support_defaults_keys_and_lengths=true` 在无参数子进程读到默认快照键排序为 enabled,generatedCode,nodeModules，JSON 精确为 `{"enabled":false,"nodeModules":false,"generatedCode":false}`，process.sourceMapsEnabled 初始为 false。四个函数 length 依次为 0、1、1、1。process.sourceMapsEnabled 描述符有 getter 无 setter；快照被冻结、原型为 null、两次读取引用相同。`process_set_enabled_full_toggle_and_direct_assign=true` 显示调 process.setSourceMapsEnabled(true) 后快照为 `{"enabled":true,"nodeModules":true,"generatedCode":true}` 且标志变 true，重复调幂等；调 false 三项复原。ESM 严格模式下直接给该属性赋 true 抛 name 为 TypeError 而 code 为 undefined 的异常（记作 NOCODE），标志不变。`set_support_strict_bool_and_subflag_reset=true` 验证 module 开关：十三种非布尔值（mode 对象、enabled 对象、字符串、数字、null、undefined、包装布尔等）全抛 ERR_INVALID_ARG_TYPE 的 TypeError 且状态不变；传 true 返回 undefined，快照为 `{"enabled":true,"nodeModules":false,"generatedCode":false}`；即使先 process 全开再传 true 也会重置两子开关，传 false 则三项全 false。

参数拒绝矩阵与查询宽容度由 `process_set_enabled_rejects_non_bool=true` 和 `find_missing_nonstrings_and_plain_cjs=true` 对照覆盖。前一条给 process.setSourceMapsEnabled 喂十一种非布尔值：真假字符串、空串、正负数与零、null、undefined、空对象与空数组，每次都抛 instanceof TypeError 且 code 为 ERR_INVALID_ARG_TYPE，失败后 process.sourceMapsEnabled 与快照 enabled 仍都是 false，没有任何隐式强转。把这里的严格修改器和后面的查询函数放一起看很有意思：写操作宁可抛错也不猜调用者意图，查询操作则尽量返回 undefined 让调用方自己分支处理。后一条在 --enable-source-maps 子进程里确认快照 JSON 是 `{"enabled":true,"nodeModules":true,"generatedCode":true}`，查根本没写出来的路径直接返回 undefined 而不抛文件缺失异常；传 null、undefined、数字、普通对象与空串也全部安静返回 undefined。接着写一个只有导出赋值、没有 sourceMappingURL 注释的普通 cjs 并在开启状态 require，导出值正常拿到 5，findSourceMap 却仍返回 undefined。这同时说明两件事：缓存登记的是加载时实际解析出的映射，而且全局开关为 true 只是让 Node 具备处理映射的资格，具体模块没有声明映射时同样不会有缓存条目，业务模块执行成功与映射入缓存是两个相互独立的维度。这也提醒排查者先看开关快照、再看文件是否声明映射注释、最后核对加载顺序，按这三层漏斗逐项排除，比盲目反复重启进程有效得多。

加载时机与启动参数的作用由 `cjs_esm_loaded_off_no_retroactive_register=true` 和 `cli_flag_cjs_and_external_map_registered=true` 对比呈现。第一条在未开支持时写两个内联 base64 映射模块（cjs 导出 42、mjs 导出 v 为 7，来源标签分别为 https://example.test/src/cjs_off.ts 与 esm_off.ts）。加载前两路径 findSourceMap 都是 undefined；require 与动态 import 后业务导出正常拿到 42 与 7，但查映射仍是 undefined；随后在同一子进程调 process.setSourceMapsEnabled(true) 确认标志已开，再查这两个老模块依然 undefined，再 require 一次命中模块缓存也不会补登。第二条带 --enable-source-maps 启动：内联映射 cjs 在 require 前查询为 undefined（说明按加载时机登记而非预扫目录），require 拿到 42 后 findSourceMap 返回 typeof object 的对象、instanceof module.SourceMap 为 true、payload.version 严格为 3、payload.sources 长度 1 且内容就是 https://example.test/src/cjs_orig.ts。同进程再测外置映射：单独写版本 3 的 .map JSON 文件，cjs 末尾 sourceMappingURL 写相对文件名指向它，require 导出 99 后同样命中实例、版本 3 与映射声明的 ext_orig.ts 来源标签。内联与外置登记到缓存的结构形态一致。

ESM 加载、提前调 API 与路径形态由最后三条 `cli_flag_esm_inline_and_external_registered=true`、`early_api_enable_before_load_registers=true` 与 `find_source_map_path_forms=true` 验证。第一条带启动参数动态 import 内联映射 mjs（导出 7）与外置 map 版 mjs（导出 88），加载前均为 undefined，加载后导出正常，两处 findSourceMap 都是 SourceMap 实例、版本 3，来源分别是 https://example.test/src/esm_orig.ts 与 https://example.test/src/esm_ext_orig.ts。第二条不加启动参数全靠代码提前开启：先 module.setSourceMapsSupport(true)（快照是 enabled 为 true 两子开关为 false），再 require 映射 cjs 导出 15，命中实例、版本 3 与来源；再调 process.setSourceMapsEnabled(true) 后动态 import 新 mjs 导出 26，同样命中。可见进程启动参数不是必需条件，关键是模块首次求值那一刻开关已开。第三条路径测试确认原生路径、path.resolve、正斜杠路径、file href 字符串、path.relative 相对路径、chdir 后裸文件名和大写盘符都命中同一来源，而 URL 实例对象、小写盘符路径和不存在路径全返回 undefined，临时目录在 finally 中删净。

## 常见报错与排查对照

调试 Node 源码映射时最常见的困惑是「模块明明能跑但 findSourceMap 查不到」或者「刚改完开关却拿不到预期结果」，这类问题几乎都源于加载时序、子开关重置或路径形态，下面按现象、常见原因与处理方法整理对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| findSourceMap 对已加载模块返回 undefined | 模块加载时源码映射未开启，事后补开开关不会补登历史模块映射 | 在新子进程里先开 --enable-source-maps 或先调开关 API，再首次加载目标模块 |
| setSourceMapsSupport 传配置对象抛错 | 本机版本该函数首参只接受布尔值，不存在对象或 mode 字符串配置形态 | 只传布尔 true 或 false；需要同时控制子开关时用 getSourceMapsSupport 读取后核对 |
| process.sourceMapsEnabled 赋值报错 | 该属性只有 getter 没有 setter，严格模式直接赋值触发 TypeError | 改用 process.setSourceMapsEnabled 方法修改布尔状态，不要直接给属性赋值 |
| node_modules 内模块映射查询不到 | 加载时 nodeModules 子开关为 false 未注册，或当前查询时该子开关被关掉 | 用 process.setSourceMapsEnabled(true) 确保 nodeModules 为 true 后在新进程加载模块 |
| 传 URL 对象或小写盘符查不到映射 | findSourceMap 对非字符串输入直接返回 undefined，且缓存键对盘符大小写敏感 | URL 实例改传 .href 字符串，路径使用 path.resolve 原生规范化形式并保留盘符大写 |
| 重复开关后子开关状态与预期不符 | module.setSourceMapsSupport 会把 nodeModules 和 generatedCode 重置为 false | 若需要三个标志全开或全关，改用 process.setSourceMapsEnabled 传对应布尔值 |
| 临时测试文件残留或开关污染后续用例 | 在共享测试进程内直接改全局映射状态，异常退出时未清理目录或复原 | 用 spawnSync 子进程隔离开关状态，子进程内用 try/finally 删临时目录并恢复默认 |

## 缓存驻留、node_modules 双层过滤与多轮幂等验证

进阶脚本深入验证三个容易被文档一句话带过的机制：开关反复切换时三项子开关的精确状态迁移、普通目录与依赖目录缓存条目在关闭开关后的驻留差异，以及 node_modules 目录模块同时受到加载时注册门槛与查询时可见性过滤的双重影响。

每个实验都由父进程启动独立子进程执行并检查退出码为 0、stderr 严格为空，子进程在 finally 中清理临时目录并复原开关，父进程只解析子进程打印的 JSON 结果，确保任何全局开关操作都不接触父进程本身。

```javascript
import { spawnSync } from 'node:child_process';

function runChildRaw(src, extraArgs = []) {
  const r = spawnSync(process.execPath, [...extraArgs, '--input-type=module', '-e', src], {
    encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || r.stderr !== '') {
    throw new Error('child_failed');
  }
  return r.stdout.trim();
}

function runChild(src, extraArgs = []) {
  return JSON.parse(runChildRaw(src, extraArgs));
}

function guard(fn) {
  try { return fn() === true; } catch { return false; }
}

const C_STATE = [
  "import module from 'node:module';",
  "import process from 'node:process';",
];

const C_FS = [
  "import module from 'node:module';",
  "import process from 'node:process';",
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  "import { createRequire } from 'node:module';",
  "import { pathToFileURL } from 'node:url';",
  "const NL = String.fromCharCode(10);",
  "const mkInline = (label) => 'data:application/json;base64,' + Buffer.from(JSON.stringify({ version: 3, sources: [label], names: [], mappings: 'AAAA' }), 'utf8').toString('base64');",
];

const J0 = '{"enabled":false,"nodeModules":false,"generatedCode":false}';
const J1 = '{"enabled":true,"nodeModules":true,"generatedCode":true}';
const JMOD = '{"enabled":true,"nodeModules":false,"generatedCode":false}';

const checks = [
  ['adv_support_transition_matrix_and_frozen_snapshot', () => {
    const src = [
      ...C_STATE,
      "const s0 = module.getSourceMapsSupport();",
      "const snapInfo = { frozen: Object.isFrozen(s0), protoNull: Object.getPrototypeOf(s0) === null, sameRef: s0 === module.getSourceMapsSupport(), keys: Object.keys(s0).sort().join(',') };",
      "let mutErr = '';",
      "try { s0.enabled = true; mutErr = 'NO_THROW'; } catch (e) { mutErr = e.name; }",
      "const afterMutJson = JSON.stringify(module.getSourceMapsSupport());",
      "const seq = [JSON.stringify(s0)];",
      "process.setSourceMapsEnabled(true); seq.push(JSON.stringify(module.getSourceMapsSupport()));",
      "module.setSourceMapsSupport(true); seq.push(JSON.stringify(module.getSourceMapsSupport()));",
      "process.setSourceMapsEnabled(true); seq.push(JSON.stringify(module.getSourceMapsSupport()));",
      "module.setSourceMapsSupport(false); seq.push(JSON.stringify(module.getSourceMapsSupport()));",
      "module.setSourceMapsSupport(true); seq.push(JSON.stringify(module.getSourceMapsSupport()));",
      "process.setSourceMapsEnabled(false); seq.push(JSON.stringify(module.getSourceMapsSupport()));",
      "console.log(JSON.stringify({ snapInfo, mutErr, afterMutJson, seq }));",
    ].join('\n');
    const raw1 = runChildRaw(src);
    const raw2 = runChildRaw(src);
    const j = JSON.parse(raw1);
    const expSeq = [J0, J1, JMOD, J1, J0, JMOD, J0];
    return raw1 === raw2
      && j.snapInfo.frozen === true && j.snapInfo.protoNull === true && j.snapInfo.sameRef === true
      && j.snapInfo.keys === 'enabled,generatedCode,nodeModules'
      && j.mutErr === 'TypeError' && j.afterMutJson === J0
      && JSON.stringify(j.seq) === JSON.stringify(expSeq);
  }],

  ['adv_proc_and_mod_setters_bad_args_matrix', () => {
    const src = [
      ...C_STATE,
      "const badVals = [null, undefined, 1, 0, -1, NaN, 'true', '', {}, [], () => 1, new Boolean(true), new Boolean(false)];",
      "let pOk = 0, mOk = 0, clean = true;",
      "for (const v of badVals) {",
      "  try { process.setSourceMapsEnabled(v); } catch (e) { if (e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE') pOk++; }",
      "  try { module.setSourceMapsSupport(v); } catch (e) { if (e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE') mOk++; }",
      "  if (process.sourceMapsEnabled !== false || JSON.stringify(module.getSourceMapsSupport()) !== '" + J0 + "') clean = false;",
      "}",
      "console.log(JSON.stringify({ n: badVals.length, pOk, mOk, clean }));",
    ].join('\n');
    const j = runChild(src);
    return j.n === 13 && j.pOk === 13 && j.mOk === 13 && j.clean === true;
  }],

  ['adv_late_enable_batch_never_backfills', () => {
    const src = [
      ...C_FS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a3_'));",
      "const out = {};",
      "try {",
      "  const c1 = path.join(tmp, 'b1.cjs'), c2 = path.join(tmp, 'b2.cjs');",
      "  const m1 = path.join(tmp, 'e1.mjs'), m2 = path.join(tmp, 'e2.mjs');",
      "  fs.writeFileSync(c1, 'module.exports = 101;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/b1.ts') + NL, 'utf8');",
      "  fs.writeFileSync(c2, 'module.exports = 102;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/b2.ts') + NL, 'utf8');",
      "  fs.writeFileSync(m1, 'export const v = 201;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/e1.ts') + NL, 'utf8');",
      "  fs.writeFileSync(m2, 'export const v = 202;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/e2.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  const r1 = require(c1), r2 = require(c2);",
      "  const i1 = await import(pathToFileURL(m1).href), i2 = await import(pathToFileURL(m2).href);",
      "  out.exportsOk = r1 === 101 && r2 === 102 && i1.v === 201 && i2.v === 202;",
      "  const earlyPaths = [c1, c2, m1, m2];",
      "  out.allUndefBefore = earlyPaths.every(p => module.findSourceMap(p) === undefined);",
      "  process.setSourceMapsEnabled(true);",
      "  out.allUndefAfterProcTrue = earlyPaths.every(p => module.findSourceMap(p) === undefined);",
      "  module.setSourceMapsSupport(true);",
      "  out.allUndefAfterModTrue = earlyPaths.every(p => module.findSourceMap(p) === undefined);",
      "  const fc = path.join(tmp, 'fresh.cjs'), fm = path.join(tmp, 'fresh.mjs');",
      "  fs.writeFileSync(fc, 'module.exports = 303;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/fresh_c.ts') + NL, 'utf8');",
      "  fs.writeFileSync(fm, 'export const v = 304;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/fresh_m.ts') + NL, 'utf8');",
      "  out.freshCVal = require(fc);",
      "  const fmMod = await import(pathToFileURL(fm).href);",
      "  out.freshMVal = fmMod.v;",
      "  const smC = module.findSourceMap(fc), smM = module.findSourceMap(fm);",
      "  out.freshCReg = smC instanceof module.SourceMap && smC.payload.version === 3 && smC.payload.sources.join(',') === 'https://example.test/src/fresh_c.ts';",
      "  out.freshMReg = smM instanceof module.SourceMap && smM.payload.version === 3 && smM.payload.sources.join(',') === 'https://example.test/src/fresh_m.ts';",
      "  out.earlyStillUndef = earlyPaths.every(p => module.findSourceMap(p) === undefined);",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.exportsOk && j.allUndefBefore && j.allUndefAfterProcTrue && j.allUndefAfterModTrue
      && j.freshCVal === 303 && j.freshMVal === 304 && j.freshCReg && j.freshMReg
      && j.earlyStillUndef && j.tmpGone;
  }],

  ['adv_non_node_modules_cache_survives_disable', () => {
    const src = [
      ...C_FS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a4_'));",
      "const out = {};",
      "try {",
      "  const regP = path.join(tmp, 'reg_keep.cjs');",
      "  const offP = path.join(tmp, 'loaded_off.cjs');",
      "  fs.writeFileSync(regP, 'module.exports = 41;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/reg_keep.ts') + NL, 'utf8');",
      "  fs.writeFileSync(offP, 'module.exports = 42;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/loaded_off.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  process.setSourceMapsEnabled(true);",
      "  out.v1 = require(regP);",
      "  const smOn = module.findSourceMap(regP);",
      "  out.regOn = smOn instanceof module.SourceMap;",
      "  process.setSourceMapsEnabled(false);",
      "  const smAfterProcFalse = module.findSourceMap(regP);",
      "  out.regAfterProcFalse = smAfterProcFalse instanceof module.SourceMap && smAfterProcFalse.payload.version === 3 && smAfterProcFalse.payload.sources.join(',') === 'https://example.test/src/reg_keep.ts';",
      "  module.setSourceMapsSupport(false);",
      "  out.regAfterModFalse = module.findSourceMap(regP) instanceof module.SourceMap;",
      "  out.hrefAfterFalse = module.findSourceMap(pathToFileURL(regP).href) instanceof module.SourceMap;",
      "  out.flagsOff = JSON.stringify(module.getSourceMapsSupport());",
      "  out.offV = require(offP);",
      "  out.offNotReg = module.findSourceMap(offP) === undefined;",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.v1 === 41 && j.regOn && j.regAfterProcFalse && j.regAfterModFalse && j.hrefAfterFalse
      && j.flagsOff === J0 && j.offV === 42 && j.offNotReg && j.tmpGone;
  }],

  ['adv_node_modules_load_time_gating', () => {
    const src = [
      ...C_FS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a5_'));",
      "const out = {};",
      "try {",
      "  const nmDir = path.join(tmp, 'node_modules', 'pkgz');",
      "  fs.mkdirSync(nmDir, { recursive: true });",
      "  const p1 = path.join(nmDir, 'z1.cjs'), p2 = path.join(nmDir, 'z2.cjs');",
      "  fs.writeFileSync(p1, 'module.exports = 3;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/nm_z1.ts') + NL, 'utf8');",
      "  fs.writeFileSync(p2, 'module.exports = 4;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/nm_z2.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  module.setSourceMapsSupport(true);",
      "  out.loadFlagJson = JSON.stringify(module.getSourceMapsSupport());",
      "  out.v1 = require(p1);",
      "  out.z1DuringOff = module.findSourceMap(p1) === undefined;",
      "  process.setSourceMapsEnabled(true);",
      "  out.z1AfterNmTrue = module.findSourceMap(p1) === undefined;",
      "  out.v1Again = require(p1);",
      "  out.z1AfterReReq = module.findSourceMap(p1) === undefined;",
      "  out.v2 = require(p2);",
      "  const sm2 = module.findSourceMap(p2);",
      "  out.z2FreshReg = sm2 instanceof module.SourceMap && sm2.payload.version === 3 && sm2.payload.sources.join(',') === 'https://example.test/src/nm_z2.ts';",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.loadFlagJson === JMOD && j.v1 === 3 && j.z1DuringOff && j.z1AfterNmTrue && j.v1Again === 3
      && j.z1AfterReReq && j.v2 === 4 && j.z2FreshReg && j.tmpGone;
  }],

  ['adv_node_modules_query_time_visibility_filter', () => {
    const src = [
      ...C_FS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a6_'));",
      "const out = {};",
      "try {",
      "  const nmDir = path.join(tmp, 'node_modules', 'pkgx');",
      "  fs.mkdirSync(nmDir, { recursive: true });",
      "  const nmP = path.join(nmDir, 'inm.cjs'), regP = path.join(tmp, 'regular.cjs');",
      "  fs.writeFileSync(nmP, 'module.exports = 1;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/nm_inm.ts') + NL, 'utf8');",
      "  fs.writeFileSync(regP, 'module.exports = 2;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/regular.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  process.setSourceMapsEnabled(true);",
      "  out.v1 = require(nmP); out.v2 = require(regP);",
      "  const isReg = (x) => module.findSourceMap(x) instanceof module.SourceMap;",
      "  out.bothTrue1 = isReg(nmP) && isReg(regP);",
      "  process.setSourceMapsEnabled(false);",
      "  out.nmHiddenWhenOff = !isReg(nmP) && isReg(regP);",
      "  process.setSourceMapsEnabled(true);",
      "  const smNmBack = module.findSourceMap(nmP);",
      "  out.nmBackWithoutReload = isReg(nmP) && smNmBack.payload.sources.join(',') === 'https://example.test/src/nm_inm.ts';",
      "  module.setSourceMapsSupport(true);",
      "  out.supportOnlyFlag = JSON.stringify(module.getSourceMapsSupport());",
      "  out.nmHiddenSupportOnly = !isReg(nmP) && isReg(regP);",
      "  out.hrefNmHidden = module.findSourceMap(pathToFileURL(nmP).href) === undefined;",
      "  process.setSourceMapsEnabled(true);",
      "  out.hrefNmVisibleAgain = isReg(pathToFileURL(nmP).href);",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src);
    return j.v1 === 1 && j.v2 === 2 && j.bothTrue1 && j.nmHiddenWhenOff && j.nmBackWithoutReload
      && j.supportOnlyFlag === JMOD && j.nmHiddenSupportOnly && j.hrefNmHidden && j.hrefNmVisibleAgain && j.tmpGone;
  }],

  ['adv_api_enable_variants_match_regular_cache', () => {
    const makeChild = (modeExpr, tag) => [
      ...C_FS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a7_" + tag + "_'));",
      "const out = {};",
      "try {",
      "  " + modeExpr,
      "  out.flagJson = JSON.stringify(module.getSourceMapsSupport());",
      "  const cjsP = path.join(tmp, 'reg_" + tag + ".cjs'), mjsP = path.join(tmp, 'reg_" + tag + ".mjs');",
      "  fs.writeFileSync(cjsP, 'module.exports = 77;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/common_cjs.ts') + NL, 'utf8');",
      "  fs.writeFileSync(mjsP, 'export const v = 78;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/common_esm.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  out.cv = require(cjsP);",
      "  out.ev = (await import(pathToFileURL(mjsP).href)).v;",
      "  const sc = module.findSourceMap(cjsP), se = module.findSourceMap(mjsP);",
      "  out.summary = [sc instanceof module.SourceMap, se instanceof module.SourceMap, sc ? sc.payload.version : -1, se ? se.payload.version : -1, sc ? sc.payload.sources.join(',') : '', se ? se.payload.sources.join(',') : ''].join('|');",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const a = runChild(makeChild("module.setSourceMapsSupport(true);", 'mod'));
    const b = runChild(makeChild("process.setSourceMapsEnabled(true);", 'proc'));
    return a.flagJson === JMOD && b.flagJson === J1
      && a.cv === 77 && a.ev === 78 && b.cv === 77 && b.ev === 78
      && a.summary === b.summary
      && a.summary === 'true|true|3|3|https://example.test/src/common_cjs.ts|https://example.test/src/common_esm.ts'
      && a.tmpGone && b.tmpGone;
  }],

  ['adv_path_normalization_two_files_isolated', () => {
    const src = [
      ...C_FS,
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a8_'));",
      "const out = {};",
      "const origCwd = process.cwd();",
      "try {",
      "  const pa = path.join(tmp, 'alpha.cjs'), pb = path.join(tmp, 'beta.cjs');",
      "  fs.writeFileSync(pa, 'module.exports = 31;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/alpha_orig.ts') + NL, 'utf8');",
      "  fs.writeFileSync(pb, 'module.exports = 32;' + NL + '//# sourceMappingURL=' + mkInline('https://example.test/src/beta_orig.ts') + NL, 'utf8');",
      "  const require = createRequire(path.join(tmp, 'entry.cjs'));",
      "  out.va = require(pa); out.vb = require(pb);",
      "  const hitA = (x) => { const s = module.findSourceMap(x); return s instanceof module.SourceMap && s.payload.version === 3 && s.payload.sources.join(',') === 'https://example.test/src/alpha_orig.ts'; };",
      "  const hitB = (x) => { const s = module.findSourceMap(x); return s instanceof module.SourceMap && s.payload.version === 3 && s.payload.sources.join(',') === 'https://example.test/src/beta_orig.ts'; };",
      "  out.formsA = [pa, path.resolve(tmp, 'alpha.cjs'), pa.split(path.sep).join('/'), pathToFileURL(pa).href].every(hitA);",
      "  process.chdir(tmp);",
      "  try { out.dotRelA = hitA('./alpha.cjs'); out.bareRelB = hitB('beta.cjs'); } finally { process.chdir(origCwd); }",
      "  const sa1 = module.findSourceMap(pa), sa2 = module.findSourceMap(pa);",
      "  out.repeatQuerySamePayload = (sa1 instanceof module.SourceMap) && (sa2 instanceof module.SourceMap) && sa1.payload.version === sa2.payload.version && sa1.payload.sources.join(',') === sa2.payload.sources.join(',');",
      "  out.crossNotConfused = !hitA(pb) && !hitB(pa);",
      "  out.dirUndef = module.findSourceMap(tmp) === undefined;",
      "  out.missingUndef = module.findSourceMap(path.join(tmp, 'missing_dir', 'x.cjs')) === undefined;",
      "} finally { process.chdir(origCwd); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src, ['--enable-source-maps']);
    return j.va === 31 && j.vb === 32 && j.formsA && j.dotRelA && j.bareRelB
      && j.repeatQuerySamePayload && j.crossNotConfused && j.dirUndef && j.missingUndef && j.tmpGone;
  }],

  ['adv_proc_enable_10_roundtrip_invariants', () => {
    const src = [
      ...C_STATE,
      "let okCount = 0;",
      "const J0 = '" + J0 + "';",
      "const J1 = '" + J1 + "';",
      "const JMOD = '" + JMOD + "';",
      "const snap = () => JSON.stringify(module.getSourceMapsSupport());",
      "for (let i = 1; i <= 10; i++) {",
      "  if (i % 2 === 1) {",
      "    process.setSourceMapsEnabled(true);",
      "    const a = snap() === J1 && process.sourceMapsEnabled === true;",
      "    process.setSourceMapsEnabled(true);",
      "    const b = snap() === J1;",
      "    module.setSourceMapsSupport(false);",
      "    const c = snap() === J0 && process.sourceMapsEnabled === false;",
      "    if (a && b && c) okCount++;",
      "  } else {",
      "    module.setSourceMapsSupport(true);",
      "    const a = snap() === JMOD && process.sourceMapsEnabled === true;",
      "    process.setSourceMapsEnabled(false);",
      "    const b = snap() === J0 && process.sourceMapsEnabled === false;",
      "    if (a && b) okCount++;",
      "  }",
      "}",
      "process.setSourceMapsEnabled(false);",
      "const finalOk = snap() === J0 && process.sourceMapsEnabled === false;",
      "console.log(JSON.stringify({ okCount, finalOk }));",
    ].join('\n');
    const j = runChild(src);
    return j.okCount === 10 && j.finalOk === true;
  }],

  ['adv_query_no_side_effect_and_isolated_processes', () => {
    const src = [
      ...C_FS,
      "const out = {};",
      "const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devtips_sm_a10_'));",
      "try {",
      "  out.startJson = JSON.stringify(module.getSourceMapsSupport());",
      "  out.q1 = module.findSourceMap(path.join(tmp, 'nothing.cjs')) === undefined;",
      "  out.afterQ1Json = JSON.stringify(module.getSourceMapsSupport());",
      "  process.setSourceMapsEnabled(true);",
      "  const onJson = JSON.stringify(module.getSourceMapsSupport());",
      "  out.q2 = module.findSourceMap(path.join(tmp, 'still_nothing.cjs')) === undefined;",
      "  out.q2NoFlagChange = JSON.stringify(module.getSourceMapsSupport()) === onJson && process.sourceMapsEnabled === true;",
      "} finally { process.setSourceMapsEnabled(false); fs.rmSync(tmp, { recursive: true, force: true }); }",
      "out.tmpGone = !fs.existsSync(tmp);",
      "console.log(JSON.stringify(out));",
    ].join('\n');
    const j = runChild(src, ['--enable-source-maps']);
    const cleanChild = runChild([
      ...C_STATE,
      "console.log(JSON.stringify({ pf: process.sourceMapsEnabled, json: JSON.stringify(module.getSourceMapsSupport()) }));",
    ].join('\n'));
    return j.startJson === J1 && j.q1 === true && j.afterQ1Json === J1
      && j.q2 === true && j.q2NoFlagChange === true && j.tmpGone === true
      && cleanChild.pf === false && cleanChild.json === J0;
  }],
];

const results = checks.map(([k, fn]) => [k, guard(fn)]);
const failed = results.filter(([, ok]) => !ok).map(([k]) => k);
if (failed.length || results.length !== 10) {
  throw new Error('FAILED_CHECKS:' + failed.join(','));
}
process.stdout.write(results.map(([k]) => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_support_transition_matrix_and_frozen_snapshot=true
adv_proc_and_mod_setters_bad_args_matrix=true
adv_late_enable_batch_never_backfills=true
adv_non_node_modules_cache_survives_disable=true
adv_node_modules_load_time_gating=true
adv_node_modules_query_time_visibility_filter=true
adv_api_enable_variants_match_regular_cache=true
adv_path_normalization_two_files_isolated=true
adv_proc_enable_10_roundtrip_invariants=true
adv_query_no_side_effect_and_isolated_processes=true
```

前两条断言把开关快照与异常矩阵收紧到状态机级别。`adv_support_transition_matrix_and_frozen_snapshot` 先确认快照被冻结、原型为 null 且重复读取引用相等；在 ESM 严格模式下给快照的 enabled 属性赋值会抛 TypeError，之后快照 JSON 仍是三项全 false。接着执行七步迁移：初始 `{"enabled":false,"nodeModules":false,"generatedCode":false}`，调 process.setSourceMapsEnabled(true) 变 `{"enabled":true,"nodeModules":true,"generatedCode":true}`，紧接 module.setSourceMapsSupport(true) 变成 enabled 为 true 两子开关为 false，再 process 开 true 回到三项全 true，再 module 传 false 回到全 false，再 module 传 true 回到总开两子关，最后 process 传 false 回到全 false。父进程把同一子进程脚本跑两遍，stdout 字符串逐字节相等。`adv_proc_and_mod_setters_bad_args_matrix` 把十三个非布尔候选同时喂给两个 setter，含 NaN、箭头函数、正负数、字符串、对象数组、null、undefined 和包装布尔对象，两者各十三次命中 TypeError 加 ERR_INVALID_ARG_TYPE，每次失败后 process.sourceMapsEnabled 保持 false、快照保持全 false。包装布尔对象也被拒说明底层看 typeof 而不拆箱。

缓存写入时机与普通条目驻留由 `adv_late_enable_batch_never_backfills` 和 `adv_non_node_modules_cache_survives_disable` 验证。前一条在关支持子进程加载两个映射 cjs（导出 101、102）与两个映射 mjs（导出 201、202），导出值全对而四个 findSourceMap 均为 undefined；先后调 process 开 true 与 module 开 true 后，这四个老路径仍全 undefined；再新写两个映射文件加载拿到 303 与 304，新路径立即命中实例、版本 3 与预期来源，老四个依旧查不到，证明映射缓存只登记开启期间首次求值的模块。这里要分清 Node 里的两个缓存：一个是 CJS 或 ESM 模块导出缓存，另一个是源码映射缓存。早先加载过的模块再次 require 直接命中模块导出缓存，根本不会重新执行模块包装与映射注释解析流程，因此映射缓存永远拿不到第二次机会；文件内容不变、磁盘路径没变都不会改变这一点。后一条先开 process 开关加载普通目录映射拿到 41 并确认入缓存，随后 process 传 false、再 module 传 false 使快照回到三项全 false，该普通文件仍返回 SourceMap 实例，版本与 sources 不变，用 href 字符串查同样命中；而在关闭期新加载的另一个映射文件导出 42 正常却没有入缓存。普通已缓存条目不会因关开关被清除，查询时也不拿当前 enabled 开关去隐藏普通条目，新条目是否入缓存则只取决于加载那一刻的条件。

node_modules 的双层机制由 `adv_node_modules_load_time_gating` 和 `adv_node_modules_query_time_visibility_filter` 验证。前者测加载门槛：建真实 node_modules 包目录放两个映射文件 z1、z2，先用 module.setSourceMapsSupport(true) 让总开关开而 nodeModules 为 false，require z1 导出 3 正常但查不到。这里要和普通临时目录对照看：同样一句 setSourceMapsSupport(true) 在 basic 里能让普通目录映射文件顺利入缓存，唯独落在 node_modules 路径下的模块被跳过，说明加载门槛判的是文件所在路径是否属于依赖目录而非只看总开关。接着 process.setSourceMapsEnabled(true) 打开 nodeModules，z1 仍查不到，再 require z1 走模块缓存也一样；而此刻首次加载同目录新文件 z2 导出 4 正常且立即命中实例、版本 3 与来源，证明目录没有被永久排除，只是首次求值时必须满足子开关条件。后一条证明已缓存条目还有查询时过滤：先全开加载包内与外层普通文件（导出 1、2）都能查到，process 关 false 后普通文件仍可见，包内却变 undefined（用 file 协议 href 字符串查同样 undefined）；再 process 开 true 不重加载直接查，包内映射又出现且来源标签不变。改用 module.setSourceMapsSupport(true) 只开总开关让 nodeModules 保持 false 时，包内再隐藏而普通文件照常可见。开关来回拨动而无需重加载模块就能让条目消失又复活，直接证明底层缓存条目一直在，是 findSourceMap 在查询出口按当前 nodeModules 开关对目标路径做了可见性过滤。

最后四条 `adv_api_enable_variants_match_regular_cache`、`adv_path_normalization_two_files_isolated`、`adv_proc_enable_10_roundtrip_invariants` 与 `adv_query_no_side_effect_and_isolated_processes` 验证开启等价性、多文件隔离与无副作用。第一条在两个独立子进程分别只用 module 开 true 或 process 开 true 后加载普通目录映射 cjs 与 mjs，虽然两边子开关快照不同，但导出 77 与 78 正常且拼出的缓存摘要（实例布尔、版本 3、来源标签）完全一致，说明普通文件注册结果不受子开关差异影响。第二条加载来源不同的 alpha 与 beta 两模块，查询各自命中自己的 sources 不串台，alpha 在原生、resolve、正斜杠和 href 路径下均命中，chdir 后 `./alpha.cjs` 与裸文件名分别命中；连续两次查询同一文件都返回实例且版本来源相同（只断言结构内容一致，不断言包装引用是否同一），传目录路径或缺失目录路径返回 undefined。第三条连跑十轮交替开关组合，每轮核对精确快照 JSON 与布尔标志，十次全中并最终回到全 false。第四条确认查不存在路径不会改变开关快照或标志位，最后另起干净子进程读到初始 process.sourceMapsEnabled 为 false、快照全 false，证明前面子进程的开关改动没有外溢。

## 注意事项与适用边界

- 不要在被测主进程里直接调 setSourceMapsEnabled 或 setSourceMapsSupport 做实验，全局开关与映射缓存是进程级状态，应放进 spawnSync 子进程隔离执行并设置超时。
- module.setSourceMapsSupport(true) 会把两个子开关重置为 false，处理依赖包映射请改用 process.setSourceMapsEnabled(true) 或启动参数。
- Windows 下 findSourceMap 对盘符大小写敏感且拒绝 URL 实例对象（返回 undefined），建议传 path.resolve 路径或 file URL 的 href 字符串。
- 本文基于 Node.js v26.13.1 实测，身份验证只用 instanceof module.SourceMap 与只读 payload.version、payload.sources，不涉及构造器与行列号查找。

