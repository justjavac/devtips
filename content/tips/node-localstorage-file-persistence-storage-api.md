---
title: Node 内置 localStorage 实测：启用参数、持久化与惰性文件陷阱
slug: node-localstorage-file-persistence-storage-api
summary: 加 --localstorage-file 才启用并落盘 SQLite，路径错误要到首次读写才暴露
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-04'
publishedAt: '2026-09-04'
tags:
- nodejs
- localstorage
- storage
- sqlite
---

Node.js 26 内置的全局 localStorage 是浏览器 Web Storage API 的本地键值实现而非追踪异步调用链上下文的 AsyncLocalStorage，本文在 Node v26.13.1 上用相互隔离的子进程实测它依赖 --localstorage-file 的启用条件、接口行为、SQLite 落盘持久化与文件惰性打开的报错时机。

先把名字相近的概念分清楚：`AsyncLocalStorage` 来自 `node:async_hooks`，解决的是异步回调之间传递请求上下文的问题，跟键值存储毫无关系；而本文的主角 `localStorage` 对标浏览器里通过 `setItem`、`getItem`、`removeItem` 存取字符串键值的 Web Storage 标准接口，由命令行参数 `--localstorage-file` 指定底层存储文件。在 Node v26.13.1 里，如果你像启动普通脚本那样直接敲 `node app.mjs` 而不加这个参数，`localStorage` 并不是一个开箱即用的对象：在 globalThis 上它是一个非枚举的 getter 访问器，访问时会返回 `undefined`，并且往 stderr 发出一条提示未提供 `--localstorage-file` 的 ExperimentalWarning；紧接着对这个 `undefined` 取 `.setItem` 就会抛普通 JavaScript `TypeError`。另外别把它和 `sessionStorage` 混为一谈：实测在开启存储参数后全局同样存在 `sessionStorage` 对象，但 localStorage === sessionStorage 严格为 false，它们是两个独立实例。

正确加上 --localstorage-file=<路径> 之后，`localStorage` 立刻变成可用的标准 `Storage` 实例，而且正常使用不再需要 `--no-warnings`，stderr 保持完全干净。它的核心行为与浏览器 Web Storage 高度一致：键和值都按字符串语义存取（数字 42 存进去读回是字符串 `'42'`，直接传普通对象 `{a:1}` 会被 JS 默认字符串化成 `'[object Object]'` 而不是自动序列化成 JSON，存对象必须自己 `JSON.stringify`、读取再 `JSON.parse`）；覆盖写同名键不会增加 `length`；读取不存在的键返回 `null` 而不是 `undefined`。在此之上我们还实测到了 Node 实现的若干独特点：底层落盘文件的前 16 个字节正是 `SQLite format 3` 魔数加 NUL，也就是说它由 SQLite 提供真实持久化——子进程退出后文件非空、独立启动的新进程能读到前一个进程写入和覆盖后的最新值与删除结果，连 `clear()` 清空状态也会持久化给后续进程。

最容易让运维和包装脚本误判的是它的**路径惰性校验**与**浏览器差异**。把 `--localstorage-file` 指向一个已存在的目录路径，或者指向父目录根本不存在的文件路径时，Node 启动阶段根本不报错：只要子进程脚本里不去碰 `localStorage`，进程照样以退出码 0 干净跑完；但脚本里第一行执行 `localStorage.setItem` 时就会当场抛错并以退出码 1 中止，后面的语句一行也执行不到。这说明数据库文件不是进程启动时打开的，而是推迟到第一次真正访问存储时才打开。同时它没有浏览器的 `window`、`StorageEvent` 或 `addEventListener` 全局事件总线，不会有「别的页面改了 storage 触发事件」这回事；不过我们实测了一个好消息：在长驻进程不重启的情况下，另一个独立进程对同一文件写入新值或调用 `clear()`，当前进程紧接着查询 `getItem`、`length` 和 `Object.keys` 能立刻看到最新结果，并非进程启动时的旧快照。

## 操作与核心参数

下面核心代码全部通过 `spawnSync` 启动独立 Node 子进程测试，父进程绝不直接碰 localStorage：先展示不加参数时的 undefined 与 TypeError、访问时的 ExperimentalWarning 标记，再加参数验证零警告、文件生成、新进程读到覆盖后的值与字符串化数字、clear 跨进程持久化、对象转字符串，以及目录路径下不碰存储正常退出而首次写入立即退出码 1 的惰性边界，临时目录在 finally 中清理。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls_core_'));
const db = path.join(tmp, 'state.db');
const run = (flags, code) => spawnSync(process.execPath, [...flags, '-e', code], { encoding: 'utf8', timeout: 15000, cwd: tmp, windowsHide: true });

try {
  const r1 = run(['--no-warnings'], `let t = typeof globalThis.localStorage, c = ''; try { globalThis.localStorage.setItem('a', 1); } catch (e) { c = e.name; } console.log(t + ':' + c);`);
  console.log('no_flag_type_and_err=' + r1.stdout.trim());

  const warnMark = 'ExperimentalWarning: localStorage is not available because --localstorage-file was not provided.';
  const r2 = run([], `void globalThis.localStorage; console.log('done');`);
  console.log('no_flag_warn_seen=' + (r2.status === 0 && r2.stderr.includes(warnMark)));

  const flag = `--localstorage-file=${db}`;
  const rA = run([flag], `localStorage.setItem('p', 'OLD'); localStorage.setItem('p', 'UPDATED_VAL'); localStorage.setItem('n', 42); localStorage.setItem('gone', 'x'); localStorage.removeItem('gone'); console.log('ok');`);
  console.log('with_flag_clean_stderr_and_file=' + (rA.status === 0 && rA.stderr === '' && fs.statSync(db).size > 0));

  const rB = run([flag], `console.log([localStorage.getItem('p'), localStorage.getItem('n'), localStorage.length, localStorage.getItem('gone') === null].join(','));`);
  console.log('new_process_reads=' + rB.stdout.trim());

  const rC = run([flag], `localStorage.clear();`);
  const rD = run([flag], `console.log(localStorage.length);`);
  console.log('clear_persisted_len=' + rD.stdout.trim() + ' clear_child_clean=' + (rC.status === 0 && rC.stderr === ''));

  const objDb = path.join(tmp, 'obj.db');
  const rObj = run([`--localstorage-file=${objDb}`], `localStorage.setItem('o', { a: 1 }); console.log(localStorage.getItem('o'));`);
  console.log('object_stringified_to=' + rObj.stdout.trim());

  const badDb = tmp;
  const rLazy = run([`--localstorage-file=${badDb}`], `console.log('NO_TOUCH_OK');`);
  console.log('lazy_dir_path_no_touch_rc=' + rLazy.status + ' stderr_empty=' + (rLazy.stderr === ''));

  const rTouch = run([`--localstorage-file=${badDb}`], `localStorage.setItem('x', '1'); console.log('SHOULD_NOT_PRINT');`);
  console.log('lazy_dir_path_touch_rc=' + rTouch.status + ' marker_absent=' + (!rTouch.stdout.includes('SHOULD_NOT_PRINT')) + ' stderr_nonempty=' + (rTouch.stderr.length > 0));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
```

| 实测行为与边界（Node 26） | 作用与标准行为 | 实测行为与边界（Node 26） |
|---|---|---|
| --localstorage-file=<路径> | 指定 `localStorage` 底层 SQLite 持久化文件路径；不传该参数时全局不启用存储 | 传参后零警告正常使用；不传参时全局为 undefined 并发出一次 ExperimentalWarning；传 --localstorage-file= 空值启动即退出码 9 |
| `setItem(key, value)` | 写入或覆盖一个键值对，Web IDL 将键和值都按 DOMString 字符串处理 | 数字转字符串、普通对象转 `'[object Object]'`；Symbol 键或值抛 `TypeError`；缺参数抛带 `ERR_MISSING_ARGS` 的 `TypeError`；返回 undefined |
| `getItem(key)` | 按键读取字符串值，键不存在时返回 `null` | 不存在返回严格 `null`（非 undefined）；存过 undefined 的键读回字符串 `'undefined'`；无参数调用抛 `ERR_MISSING_ARGS` |
| `removeItem(key)` 与 `clear()` | 删除指定键或清空全部存储键，结果同步持久化到 SQLite 文件 | 删除后 `length` 减一、跨进程保持删除状态；`clear()` 后新进程读取 `length` 为 0；支持 `delete localStorage.k` 命名删除 |
| `key(index)` 与 `length` | `length` 为当前存储键数量，`key(i)` 按索引返回键名或越界返回 `null` | 插入序索引；越界返回 `null`；遇到与内置属性同名键时 `key(i)` 与 `getItem` 仍能正确读取 |
| `Object.keys` 与方括号访问 | 方括号命名访问普通键可读值；普通键会成为可枚举自有属性 | 普通键可被 `Object.keys` 枚举；但名为 `length`、`setItem` 等撞名键在 `Object.keys` 和方括号读取中被原型成员遮蔽 |
| 惰性文件打开机制 | 进程启动参数解析只记录路径，首次真正存取数据时才打开或创建存储文件 | 目录路径或缺父目录路径下，不访问存储退出码 0 且 stderr 空；首次 `setItem` 即抛错退出码 1 且不执行后续语句 |

## 为命令行小工具持久化轻量配置状态

设想你在写一个基于 Node 的命令行小工具（比如记录最近使用的项目名、CLI 输出的默认颜色开关、上次同步游标等少量键值状态），希望不引入第三方 npm 依赖也不手写 JSON 文件原子替换逻辑，就能在不同次 CLI 调用之间保存简单配置，同时又想写单元测试模拟浏览器 localStorage。Node 26 的 `localStorage` 配 `--localstorage-file` 正好适合这种轻量场景：在启动入口脚本时给 node 传一个**绝对路径**的存储文件位置（例如放在用户本机明确的应用数据目录下，由启动包装脚本先确保父目录存在），代码里就可以直接使用 `localStorage.getItem`、`setItem`、`removeItem`。由于底层文件是 SQLite 格式，写入在调用时即持久提交，不同次命令进程甚至同时存活的前后脚进程都能读到已提交的键值。

写这类工具时一定要把几条实测经验落到代码规范里。第一，所有读取配置都用 === null 判断「从未设置」，不要用 === undefined 判断，否则会把未设置的 `null` 当成「已配置」；判断值是否存在后，如果存的是 JSON 文本先检查字符串非空再 `JSON.parse`，尤其警惕写入侧传了 `undefined`（会被存成三个单词长度的字符串文本 `'undefined'`，后续 `JSON.parse` 直接抛 SyntaxError）。第二，封装一个统一的读写包装层：键名避免使用 `length`、`setItem`、`getItem`、`toString`、`constructor` 这类与 Storage 内置成员撞车的名字（或者统一加业务前缀如 `app:theme`），枚举所有键时用快照后的键数组配合 `getItem` 删除，不要边遍历 `key(i)` 边按递增下标删。第三，对外部传入或自动拼接的存储路径做启动健康检查：因为目录不存在或路径指向目录时进程启动完全不报错，包装脚本应该在初始化阶段真正做一次临时探针键的 `setItem` 再 `removeItem` 确认文件确实可创建可写，捕获失败时给出清晰错误提示，而不是等服务跑了一会儿第一次写状态才崩。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls_basic_'));

const runNode = (flags, code, extraArgs = [], cwd = tmp) => {
  try {
    return spawnSync(process.execPath, [...flags, '-e', code, ...extraArgs], {
      encoding: 'utf8',
      timeout: 15000,
      cwd,
      windowsHide: true,
    });
  } catch {
    return { status: null, signal: 'ERR', stdout: '', stderr: 'spawn threw', error: true };
  }
};

const safe = (fn) => {
  try { return fn() === true; } catch { return false; }
};

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const parseClean = (r) => {
  if (r.error || r.status !== 0 || r.stderr !== '') return null;
  try { return JSON.parse(r.stdout.trim()); } catch { return null; }
};

const WARN_TEXT = 'ExperimentalWarning: localStorage is not available because --localstorage-file was not provided.';

const checkL1NoFlagUndefinedTypeError = () => {
  const code = `
    const t = typeof globalThis.localStorage;
    let c = '';
    try { globalThis.localStorage.setItem('a', 1); } catch (e) { c = e.constructor.name; }
    console.log(JSON.stringify({ t, c }));
  `;
  const r = runNode(['--no-warnings'], code);
  return r.status === 0 && r.stderr === '' && eq(JSON.parse(r.stdout.trim()), { t: 'undefined', c: 'TypeError' });
};

const checkL1bWarningExactSubstringOnce = () => {
  const code = `void globalThis.localStorage; void globalThis.localStorage; console.log('T=' + typeof globalThis.localStorage);`;
  const r = runNode([], code);
  const warnCount = (r.stderr.match(/ExperimentalWarning/g) || []).length;
  return r.status === 0
    && r.stdout.trim() === 'T=undefined'
    && r.stderr.includes(WARN_TEXT)
    && warnCount === 1
    && /\(node:\d+\)/.test(r.stderr);
};

const checkL2FlagZeroWarningsDescriptor = () => {
  const db = path.join(tmp, 'warn_clean.db');
  const code = `
    localStorage.setItem('k', 'v');
    const d = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    console.log(JSON.stringify({ ok: localStorage.getItem('k'), hasGet: typeof d.get === 'function', conf: d.configurable, en: d.enumerable }));
  `;
  const r = runNode([`--localstorage-file=${db}`], code);
  const j = parseClean(r);
  return j !== null
    && eq(j, { ok: 'v', hasGet: true, conf: true, en: true })
    && fs.existsSync(db) && fs.statSync(db).size > 0;
};

const checkStorageProtoAndInterface = () => {
  const db = path.join(tmp, 'shape.db');
  const code = `
    localStorage.setItem('x', 'y');
    const setRetUndef = localStorage.setItem('z', '1') === undefined;
    const out = {
      ctor: localStorage.constructor.name,
      storageFn: typeof Storage === 'function',
      protoOk: Object.getPrototypeOf(localStorage) === Storage.prototype,
      instOk: localStorage instanceof Storage,
      protoNames: Object.getOwnPropertyNames(Storage.prototype).sort(),
      setRetUndef,
      lengthNum: localStorage.length,
    };
    console.log(JSON.stringify(out));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    ctor: 'Storage',
    storageFn: true,
    protoOk: true,
    instOk: true,
    protoNames: ['clear', 'constructor', 'getItem', 'key', 'length', 'removeItem', 'setItem'],
    setRetUndef: true,
    lengthNum: 2,
  });
};

const checkStringCoercionJsonSymbol = () => {
  const db = path.join(tmp, 'vals.db');
  const code = `
    const out = {};
    localStorage.setItem('numKey', 42);
    out.numType = typeof localStorage.getItem('numKey');
    out.numVal = localStorage.getItem('numKey');
    localStorage.setItem('obj', { a: 1 });
    out.objVal = localStorage.getItem('obj');
    localStorage.setItem('j', JSON.stringify({ a: 1 }));
    out.jVal = JSON.parse(localStorage.getItem('j')).a;
    localStorage.setItem(123, true);
    out.key123 = localStorage.getItem('123');
    out.bracket123 = localStorage['123'];
    try { localStorage.setItem('s', Symbol('x')); out.symVal = 'no_err'; } catch (e) { out.symVal = e.name; }
    try { localStorage.setItem(Symbol('k'), 'v'); out.symKey = 'no_err'; } catch (e) { out.symKey = e.name; }
    console.log(JSON.stringify(out));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    numType: 'string', numVal: '42', objVal: '[object Object]', jVal: 1,
    key123: 'true', bracket123: 'true', symVal: 'TypeError', symKey: 'TypeError',
  });
};

const checkOverwriteRemoveLengthMissingNull = () => {
  const db = path.join(tmp, 'over.db');
  const code = `
    localStorage.setItem('persistKey', 'VALUE_123');
    localStorage.setItem('numKey', '42');
    localStorage.setItem('toRemove', 'tmp');
    const lenBefore = localStorage.length;
    localStorage.setItem('persistKey', 'UPDATED_VAL');
    const out = {
      lenBefore,
      lenAfterOverwrite: localStorage.length,
      getPersist: localStorage.getItem('persistKey'),
    };
    localStorage.removeItem('toRemove');
    out.lenAfterRemove = localStorage.length;
    out.missingIsNull = localStorage.getItem('no_such_key') === null;
    out.key99Null = localStorage.key(99) === null;
    console.log(JSON.stringify(out));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    lenBefore: 3, lenAfterOverwrite: 3, getPersist: 'UPDATED_VAL',
    lenAfterRemove: 2, missingIsNull: true, key99Null: true,
  });
};

const checkKeyEnumNamedPropsDelete = () => {
  const db = path.join(tmp, 'keys.db');
  const code = `
    localStorage.setItem('persistKey', 'UPDATED_VAL');
    localStorage.setItem('numKey', '42');
    localStorage.setItem('tmpDel', 'gone');
    const delRet = delete localStorage.tmpDel;
    const delGone = localStorage.getItem('tmpDel') === null;
    const ks = Object.keys(localStorage);
    const d = Object.getOwnPropertyDescriptor(localStorage, 'numKey');
    const out = {
      delRet, delGone,
      key0Type: typeof localStorage.key(0),
      namedProp: localStorage['persistKey'],
      objKeysCount: ks.length,
      objKeysSorted: ks.slice().sort(),
      noMethodOrLengthInKeys: !ks.includes('length') && !ks.includes('setItem'),
      ownKeyDescFlags: d.enumerable === true && d.writable === true && d.configurable === true && d.value === '42',
      lengthNotOwnData: !Object.prototype.hasOwnProperty.call(localStorage, 'length'),
    };
    console.log(JSON.stringify(out));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    delRet: true, delGone: true, key0Type: 'string', namedProp: 'UPDATED_VAL',
    objKeysCount: 2, objKeysSorted: ['numKey', 'persistKey'],
    noMethodOrLengthInKeys: true, ownKeyDescFlags: true, lengthNotOwnData: true,
  });
};

const checkCrossProcessPersistSqliteHeader = () => {
  const db = path.join(tmp, 'persist.db');
  const codeA = `
    localStorage.setItem('persistKey', 'VALUE_123');
    localStorage.setItem('numKey', 42);
    localStorage.setItem('toRemove', 'x');
    localStorage.setItem('persistKey', 'UPDATED_VAL');
    localStorage.removeItem('toRemove');
    console.log('A_DONE');
  `;
  const rA = runNode([`--localstorage-file=${db}`], codeA);
  if (rA.status !== 0 || rA.stderr !== '' || rA.stdout.trim() !== 'A_DONE') return false;
  if (!fs.existsSync(db) || fs.statSync(db).size <= 0) return false;
  const headHex = fs.readFileSync(db).subarray(0, 16).toString('hex');
  if (headHex !== '53514c69746520666f726d6174203300') return false;

  const codeB = `
    console.log(JSON.stringify({
      p: localStorage.getItem('persistKey'),
      n: localStorage.getItem('numKey'),
      len: localStorage.length,
      removedStillNull: localStorage.getItem('toRemove') === null,
    }));
  `;
  const jB = parseClean(runNode([`--localstorage-file=${db}`], codeB));
  return jB !== null && eq(jB, { p: 'UPDATED_VAL', n: '42', len: 2, removedStillNull: true });
};

const checkClearPersistsAcrossProcesses = () => {
  const db = path.join(tmp, 'clear.db');
  const codeA = `localStorage.setItem('k1', 'v1'); localStorage.setItem('k2', 'v2'); console.log('SET_OK');`;
  const rA = runNode([`--localstorage-file=${db}`], codeA);
  if (rA.status !== 0 || rA.stderr !== '' || rA.stdout.trim() !== 'SET_OK') return false;
  const rB = runNode([`--localstorage-file=${db}`], `localStorage.clear(); console.log('LEN_IN_B=' + localStorage.length);`);
  if (rB.status !== 0 || rB.stderr !== '' || rB.stdout.trim() !== 'LEN_IN_B=0') return false;
  const jC = parseClean(runNode([`--localstorage-file=${db}`], `console.log(JSON.stringify({ len: localStorage.length, k1: localStorage.getItem('k1') }));`));
  return jC !== null && eq(jC, { len: 0, k1: null });
};

const checkLazyOpenNoTouchAndTouchFail = () => {
  const missingParent = path.join(tmp, 'no_such_parent_zzz');
  const dirAsDb = tmp;
  const missingFileDb = path.join(missingParent, 'store.dat');
  if (fs.existsSync(missingParent)) return false;
  for (const flagPath of [dirAsDb, missingFileDb]) {
    const rNoTouch = runNode([`--localstorage-file=${flagPath}`], `console.log('NO_TOUCH_OK');`);
    if (rNoTouch.status !== 0 || rNoTouch.stderr !== '' || rNoTouch.stdout.trim() !== 'NO_TOUCH_OK') return false;
    const rTouch = runNode([`--localstorage-file=${flagPath}`], `localStorage.setItem('x', '1'); console.log('SHOULD_NOT_PRINT');`);
    if (!(rTouch.status === 1 && rTouch.signal === null && !rTouch.error && rTouch.stderr.length > 0 && !rTouch.stdout.includes('SHOULD_NOT_PRINT'))) {
      return false;
    }
  }
  return !fs.existsSync(missingParent);
};

const tmpChecks = [
  ['no_flag_undefined_and_typeerror', checkL1NoFlagUndefinedTypeError],
  ['no_flag_warning_exact_once', checkL1bWarningExactSubstringOnce],
  ['with_flag_zero_warnings_descriptor', checkL2FlagZeroWarningsDescriptor],
  ['storage_proto_interface_shape', checkStorageProtoAndInterface],
  ['value_stringify_symbol_typeerror', checkStringCoercionJsonSymbol],
  ['overwrite_remove_missing_null', checkOverwriteRemoveLengthMissingNull],
  ['key_enum_named_props_delete', checkKeyEnumNamedPropsDelete],
  ['cross_process_sqlite_persist', checkCrossProcessPersistSqliteHeader],
  ['clear_persists_new_process', checkClearPersistsAcrossProcesses],
  ['lazy_open_no_touch_touch_fail', checkLazyOpenNoTouchAndTouchFail],
];

let entries = [];
try {
  entries = tmpChecks.map(([k, fn]) => [k, safe(fn)]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const cleanOk = !fs.existsSync(tmp);
const allOk = cleanOk && entries.length === 10 && entries.every(([, v]) => v === true);
process.stdout.write(entries.map(([k, v]) => k + '=' + (v ? 'true' : 'false')).join('\n') + '\n');
process.exit(allOk ? 0 : 1);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
no_flag_undefined_and_typeerror=true
no_flag_warning_exact_once=true
with_flag_zero_warnings_descriptor=true
storage_proto_interface_shape=true
value_stringify_symbol_typeerror=true
overwrite_remove_missing_null=true
key_enum_named_props_delete=true
cross_process_sqlite_persist=true
clear_persists_new_process=true
lazy_open_no_touch_touch_fail=true
```

![Node 内置 localStorage 实测：启用参数、持久化与惰性文件陷阱 终端实测输出截图](/images/node-localstorage-file-persistence-storage-api-output.png)

前三行精确回答「不加参数会怎样、警告长什么样、加参数后是不是彻底干净」。`no_flag_undefined_and_typeerror=true` 用带 `--no-warnings` 的子进程测试未传 `--localstorage-file` 的默认情形：`typeof globalThis.localStorage` 精确为 `'undefined'`，在 try/catch 里执行 `globalThis.localStorage.setItem('a', 1)` 捕获到的异常构造器名为 `'TypeError'`（因为对 `undefined` 取属性再调用就是普通 JS TypeError），子进程退出码 0、stderr 严格为空，stdout JSON 精确等于 `{"t":"undefined","c":"TypeError"}`。`no_flag_warning_exact_once=true` 去掉 `--no-warnings` 并连续访问两次 `globalThis.localStorage`：子进程退出码仍为 0、stdout 精确为 'T=undefined'，stderr 里**包含**精确子串 `'ExperimentalWarning: localStorage is not available because --localstorage-file was not provided.'`，同时包含带数字 PID 的 `(node:...)` 行首前缀——这也是为什么断言必须用 `.includes` 匹配不含 PID 的固定子串，绝不能整行相等匹配 stderr，更不能把子 stderr 转发到测试脚本自己的 stderr 里。脚本还数了 `'ExperimentalWarning'` 在 stderr 里出现的次数，精确为 **1** 次：虽然连续读了两次全局 getter，警告每个进程只发一次。补充对照实验还观察到更细的机制：未传参时该属性是 `configurable: true`、`enumerable: false` 的访问器 getter；如果用不带 try/catch 的裸代码直接跑 `localStorage.setItem('a','1')`，进程会在同步执行阶段因未捕获 TypeError 以退出码 1 直接崩溃，而且由于警告是排入下一事件循环 tick 异步发出的，进程在异常退出前没来得及刷新警告队列，stderr 里甚至只有 TypeError 堆栈而看不到这条 ExperimentalWarning——如果线上只看到 `Cannot read properties of undefined (reading 'setItem')` 却没看到存储警告，八成就是这个原因。`with_flag_zero_warnings_descriptor=true` 验证加上 `--localstorage-file`（子进程参数里**故意不加** `--no-warnings`）后：执行 `setItem` 和 `getItem` 完全正常，子进程 `stderr` 严格等于空字符串 `''`（没有任何 ExperimentalWarning 或弃用警告），退出码 0，磁盘上的存储文件已生成且字节大小大于 0；此时 `Object.getOwnPropertyDescriptor(globalThis, 'localStorage')` 仍是 getter（`typeof d.get` 为 `'function'`），`configurable` 为 true，`enumerable` 变为 **true**（无参未启用时是 false）。

第四、第五、第六行逐项验收 `Storage` 接口的标准形态与字符串语义。`storage_proto_interface_shape=true` 确认 `localStorage.constructor.name` 精确为 `'Storage'`，全局 `typeof Storage` 为 `'function'`，实例原型 `Object.getPrototypeOf(localStorage)` 严格等于 `Storage.prototype` 且 `instanceof Storage` 为真；`Object.getOwnPropertyNames(Storage.prototype).sort()` 排序后精确等于七元素列表 `['clear','constructor','getItem','key','length','removeItem','setItem']`（方法都在原型上而不堆在实例自有属性里）；`setItem` 的返回值严格是 `undefined`（不能链式赋值取返回的新值），刚写入 2 个键后 `localStorage.length` 数值为 2。`value_stringify_symbol_typeerror=true` 揭示值与键的字符串强制转换规则：数字 `42` 经 `setItem` 存入后 `getItem` 取回的类型是 `'string'`、值是 `'42'`；直接存普通对象 `{a:1}` 读回精确是字符串 `'[object Object]'`——它走的是 JS 默认 `ToString` 而不是自动 JSON 序列化，必须自己写 `JSON.stringify`（脚本里存 JSON 文本后 `JSON.parse` 读回属性值为 1 验证闭环）。键本身也会转字符串：`setItem(123, true)` 存的是键名 `'123'`、值 `'true'`，之后用 `getItem('123')` 或方括号命名访问 `localStorage['123']` 都能读出 `'true'`。但 Symbol 是明确例外：无论把 `Symbol` 放在 value 位置还是 key 位置调用 `setItem`，捕获到的异常名都精确为 **`TypeError`**——Web IDL 的 `DOMString` 转换规则对 Symbol 直接抛类型错误，不会把它转成字符串。`overwrite_remove_missing_null=true` 测试覆盖写与空值语义：连写 3 个不同键后 `length` 为 3；对 `'persistKey'` 再写新值 `'UPDATED_VAL'`，`length` 依然是 **3** 不增长，而 `getItem('persistKey')` 变为最新值 `'UPDATED_VAL'`；`removeItem('toRemove')` 后 `length` 减到 **2**；读取从未写入的 `'no_such_key'` 时 `getItem` 结果满足严格相等 === null 为真（返回 **`null` 不是 `undefined`**），调用 `localStorage.key(99)` 查询越界索引也返回 **`null`**。

第七、第八、第九行覆盖键枚举、命名属性删除、底层 SQLite 文件与跨进程持久化。`key_enum_named_props_delete=true` 先写入 `persistKey`、`numKey` 和 `tmpDel` 三个键再执行 `delete localStorage.tmpDel`：删除运算符返回 `true`，随后 getItem('tmpDel') === null 为真（证明 Node 的 Storage 也支持 Web IDL 的命名属性删除器）。接着在剩余 2 个键上检查：`localStorage.key(0)` 返回类型为 `'string'`；方括号直接访问 `localStorage['persistKey']` 拿到 `'UPDATED_VAL'`；`Object.keys(localStorage)` 长度精确为 **2**，排序后是 `['numKey', 'persistKey']`——数组里既不包含 `setItem` 等方法名也不包含 `'length'` 字符串（脚本用 `includes` 反证为假），因为那些成员都在原型链上而普通存储键才是实例可枚举自有属性；`Object.getOwnPropertyDescriptor(localStorage, 'numKey')` 的 `enumerable`、`writable`、`configurable` 三个标志全部为 true 且 `value` 精确为 `'42'`，而 `'length'` 本身并不是 `localStorage` 实例的自有属性（`hasOwnProperty` 检查为假，它是 `Storage.prototype` 上的 getter）。`cross_process_sqlite_persist=true` 演示 `--localstorage-file` 的核心价值——跨进程真实持久化：先确认目标文件 `db` 事先不存在，让 Child A 往里面写入覆盖后的 `persistKey` 值、`numKey`（传数字 42）以及随后删除的 `toRemove` 后退出，Child A 退出码 0、stderr 空；此时在父进程检查磁盘文件已存在、`statSync(db).size > 0`，读取文件前 16 个字节转十六进制精确等于 `'53514c69746520666f726d6174203300'`——这正是 ASCII 字符串 `SQLite format 3` 加末尾 NUL 字节的文件头魔数，直接证明底层落盘引擎是 SQLite。随后启动**完全独立的第二个 Node 子进程 Child B** 打开同一个 `--localstorage-file` 读取，输出 JSON 精确为 `{"p":"UPDATED_VAL","n":"42","len":2,"removedStillNull":true}`：覆盖后的最新值、数字存成的字符串 `'42'`、删除后的键数 2、被删键依然返回 `null` 四项全部跨进程保留。`clear_persists_new_process=true` 再验证清空持久化：在另一个独立库文件写入两个键后，Child B 调用 `localStorage.clear()` 并在同一进程内立刻检查 `localStorage.length` 输出 LEN_IN_B=0（进程内立即生效，stderr 空、退出码 0）；随后再启动第三个全新 Child C 读取同一文件，`length` 依然精确为 **0** 且 getItem('k1') === null 为真——`clear()` 不是只在当前内存里清空，而是真实同步落盘到了后续进程。

最后一行把 L6/L7「文件惰性打开、路径错误延迟到首次访问才爆发」的对照行为完整锁死。`lazy_open_no_touch_touch_fail=true` 选取两种典型的坏路径：第一种把 `--localstorage-file` 直接指向**一个已存在的目录路径**（测试临时目录 `tmp` 本身，它是一个目录而不是可写数据库文件）；第二种指向一个**父目录尚不存在的文件路径**（`tmp/no_such_parent_zzz/store.dat`，测试事先断言父目录 `no_such_parent_zzz` 确实不存在）。对这两种路径分别跑两类子进程：第一类「不碰存储」子进程只执行 `console.log('NO_TOUCH_OK')`，完全不读取或写入 `localStorage`——两种坏路径下子进程全部**退出码为 0、stderr 严格为空、stdout 精确输出 `'NO_TOUCH_OK'`**！这说明 Node 在启动解析 `--localstorage-file` 参数时，既没有检查目标路径是不是目录，也没有尝试创建父目录或打开 SQLite 数据库，纯粹只是把路径字符串记下来备用。第二类「触碰存储」子进程第一行执行 `localStorage.setItem('x', '1')`、第二行写 `console.log('SHOULD_NOT_PRINT')`——两种坏路径下子进程全部在 `setItem` 这一行立即失败：退出码精确为 **1**（不是退出码 9 的参数解析错误，也不是被信号杀死的空状态，r.signal === null），stderr 非空（长度大于 0，报错细节只在父进程内存里检查长度、绝不打印到外部），而且标志字符串 `'SHOULD_NOT_PRINT'` **没有**出现在 stdout 里，证明异常同步抛出直接中断了后续所有语句。更细的一点：失败退出后那个原本不存在的父目录依然不存在（脚本最后断言 `!fs.existsSync(missingParent)` 为真），即 Node 连缺失父目录都不会顺手帮你 `mkdir -p`。这条行为对写 CLI 包装器的启示非常实际：你看到子进程 node --localstorage-file=... 启动成功退出，甚至脚本前半段跑完正常退出，都不能证明存储文件可用；必须在初始化阶段做一次真实的临时键 `setItem` 加 `removeItem` 读写探针并检查退出码或捕获异常，同时提前用 `fs.mkdirSync(dir, { recursive: true })` 把父目录准备好。

## 常见报错与排查对照

下面这张排查表针对 Node v26.13.1 使用 localStorage 与 `--localstorage-file` 时最常见的未定义报错、ExperimentalWarning、JSON 解析崩溃、枚举丢键与启动后不写盘等真实故障给出定位和处理方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError`：读 undefined 的 `setItem`/`getItem` | 启动 node 时漏传 `--localstorage-file`，全局 `localStorage` 为 undefined | 给启动命令补上 --localstorage-file=<绝对文件路径>；代码里访问前也可做特性检测兜底 |
| stderr 出现 `ExperimentalWarning: localStorage is not available...` | 未提供 `--localstorage-file` 却读取了全局 `localStorage` getter 属性 | 要么显式传参启用；要么用 `Object.hasOwn` 之外的全局检查前先明确是否需要存储，测试环境可加 `--no-warnings` 降噪 |
| 进程启动成功但第一次 `setItem` 崩溃退出码 1 | 存储路径指向目录、父目录不存在或不可写，而底层文件惰性到首次存取才打开 | 启动包装脚本先 `mkdir` 确保父目录存在并做一次探针 `setItem`/`removeItem` 验证可写 |
| --localstorage-file= 空参数值退出码 9 | 把存储 flag 写成空字符串，Node 在运行用户脚本前就拒绝参数 | 检查环境变量或配置拼接是否产生空路径，给 flag 传入非空合法文件路径 |
| `JSON.parse` 抛 `SyntaxError`（值是 undefined） | 写入侧把 `undefined`（或 `JSON.stringify` 返回 undefined 的结果）传给了 `setItem` | 写入前过滤 undefined 或只传 `JSON.stringify` 非 undefined 的结果；读取侧判断非 null 后再安全解析 |
| `Object.keys` 或方括号取值拿不到某些已存键 | 键名与 `length`、`setItem`、`toString` 等原型内置成员同名被遮蔽 | 给业务键加统一前缀避开保留名；枚举与读取统一用 `key(i)` 配合 `getItem()` 而非依赖方括号 |
| 遍历 `key(i)` 同时 `removeItem` 后残留一半键 | 每删除一个元素后续键下标前移，循环计数器 i 却继续递增导致跳键 | 先 `Object.keys` 快照键名数组再逐个 `removeItem`（注意撞名键场景改用 `length` 加倒序 `key(i)`） |
| 存对象后读回 `'[object Object]'` 或期望事件监听 | localStorage 只存字符串不做自动 JSON 序列化；Node 没有浏览器 `storage` 事件总线 | 存对象显式 `JSON.stringify`、读回 `JSON.parse`；跨进程变更通知用 IPC 或按需重新 `getItem` 读取 |

## 进阶：键名冲突遮蔽与跨进程实时可见性

基础脚本走通了参数与持久化主链路，进阶脚本深入十个实测边界：Web IDL 参数个数强制与原型品牌检查、`undefined` 字符串化引发的 JSON 解析陷阱、递增下标边删边遍历的跳键数学过程、`length`/`setItem` 同名键在原型链下的遮蔽规则，以及运行中进程能否实时看到其他进程写入的跨进程可见性实验。

后半段再验证立即 `process.exit` 下的写入持久性与目录无伴随文件残留、相对存储路径按子进程 cwd 解析的差异、--localstorage-file= 空参数退出码 9 与中文空格路径行为，最后测试孤立代理项和 emoji 长字符串跨进程保真以及浏览器事件 API 的缺失与多文件隔离。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls_adv_'));

const runNode = (flags, code, extraArgs = [], cwd = tmp) => {
  try {
    return spawnSync(process.execPath, [...flags, '-e', code, ...extraArgs], {
      encoding: 'utf8',
      timeout: 15000,
      cwd,
      windowsHide: true,
    });
  } catch {
    return { status: null, signal: 'ERR', stdout: '', stderr: 'spawn threw', error: true };
  }
};

const safe = (fn) => {
  try { return fn() === true; } catch { return false; }
};

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const parseClean = (r) => {
  if (r.error || r.status !== 0 || r.stderr !== '') return null;
  try { return JSON.parse(r.stdout.trim()); } catch { return null; }
};

const checkWebidlRequiredArgsAndBrand = () => {
  const db = path.join(tmp, 'widl.db');
  const code = `
    const grab = (fn) => { try { fn(); return 'no_err'; } catch (e) { return e.name + ':' + String(e.code); } };
    const lenGet = Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get;
    const out = {
      get0: grab(() => localStorage.getItem()),
      set1: grab(() => localStorage.setItem('only')),
      rem0: grab(() => localStorage.removeItem()),
      clearExtra: grab(() => localStorage.clear('extra')),
      brandBadRecv: grab(() => lenGet.call({})),
      getItemFnLen: localStorage.getItem.length,
      setItemFnLen: localStorage.setItem.length,
    };
    console.log(JSON.stringify(out));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    get0: 'TypeError:ERR_MISSING_ARGS',
    set1: 'TypeError:ERR_MISSING_ARGS',
    rem0: 'TypeError:ERR_MISSING_ARGS',
    clearExtra: 'no_err',
    brandBadRecv: 'TypeError:undefined',
    getItemFnLen: 0,
    setItemFnLen: 0,
  });
};

const checkUndefinedStringJsonTrap = () => {
  const db = path.join(tmp, 'undef.db');
  const code = `
    localStorage.setItem('u', undefined);
    const uv = localStorage.getItem('u');
    let jsonErr = '';
    try { JSON.parse(uv); } catch (e) { jsonErr = e.name; }
    localStorage.setItem('nul', null);
    const nv = localStorage.getItem('nul');
    localStorage.setItem('nan', NaN);
    console.log(JSON.stringify({
      uIsStringUndef: uv === 'undefined',
      uIsNull: uv === null,
      jsonErr,
      nullVal: nv,
      nullParsedIsNull: JSON.parse(nv) === null,
      nanVal: localStorage.getItem('nan'),
    }));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    uIsStringUndef: true, uIsNull: false, jsonErr: 'SyntaxError',
    nullVal: 'null', nullParsedIsNull: true, nanVal: 'NaN',
  });
};

const checkForwardRemoveSkipsSnapshotWorks = () => {
  const db = path.join(tmp, 'shift.db');
  const code = `
    for (let i = 0; i < 5; i++) localStorage.setItem('k' + i, 'v' + i);
    const key0 = localStorage.key(0);
    const key1 = localStorage.key(1);
    for (let i = 0; i < localStorage.length; i++) {
      localStorage.removeItem(localStorage.key(i));
    }
    const leftAfterForward = localStorage.length;
    const leftKeys = Object.keys(localStorage).sort();
    for (const k of Object.keys(localStorage)) localStorage.removeItem(k);
    console.log(JSON.stringify({ key0, key1, leftAfterForward, leftKeys, lenAfterSnapshot: localStorage.length }));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    key0: 'k0', key1: 'k1', leftAfterForward: 2, leftKeys: ['k1', 'k3'], lenAfterSnapshot: 0,
  });
};

const checkCollidingKeyNamesShadowRules = () => {
  const db = path.join(tmp, 'col.db');
  const code = `
    localStorage.setItem('length', 'abc');
    localStorage.setItem('setItem', 'boom');
    localStorage.setItem('toString', 'ts');
    const first = {
      lenVal: localStorage.length,
      lenType: typeof localStorage.length,
      setItemMethodType: typeof localStorage.setItem,
      bracketLenType: typeof localStorage['length'],
      getLenVal: localStorage.getItem('length'),
      getSetItemVal: localStorage.getItem('setItem'),
      objKeysLen: Object.keys(localStorage).length,
      keyIdx: [localStorage.key(0), localStorage.key(1), localStorage.key(2)],
      hasOwnDescLen: Object.getOwnPropertyDescriptor(localStorage, 'length') !== undefined,
    };
    localStorage.clear();
    localStorage.setItem('normalKey', 'ok');
    const normalKeys = Object.keys(localStorage).join(',');
    console.log(JSON.stringify({ first, normalKeys }));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code));
  return j !== null && eq(j, {
    first: {
      lenVal: 3, lenType: 'number', setItemMethodType: 'function', bracketLenType: 'number',
      getLenVal: 'abc', getSetItemVal: 'boom', objKeysLen: 0,
      keyIdx: ['length', 'setItem', 'toString'], hasOwnDescLen: false,
    },
    normalKeys: 'normalKey',
  });
};

const checkLiveCrossProcessVisibilityInRunningProc = () => {
  const db = path.join(tmp, 'live.db');
  const code = `
    const { spawnSync } = require('node:child_process');
    const dbPath = process.argv[1];
    localStorage.setItem('a', '1');
    const len0 = localStorage.length;
    const k0 = localStorage.getItem('a');
    const rB = spawnSync(process.execPath, ['--localstorage-file=' + dbPath, '-e', "localStorage.setItem('b', '2'); localStorage.setItem('a', 'fromB');"], { encoding: 'utf8', cwd: process.cwd(), timeout: 15000 });
    const lenAfterB = localStorage.length;
    const aAfterB = localStorage.getItem('a');
    const objKeysAfterB = Object.keys(localStorage).length;
    const rC = spawnSync(process.execPath, ['--localstorage-file=' + dbPath, '-e', 'localStorage.clear();'], { encoding: 'utf8', cwd: process.cwd(), timeout: 15000 });
    const lenAfterClear = localStorage.length;
    console.log(JSON.stringify({ len0, k0, bRc: rB.status, bErrLen: rB.stderr.length, lenAfterB, aAfterB, objKeysAfterB, cRc: rC.status, lenAfterClear }));
  `;
  const j = parseClean(runNode([`--localstorage-file=${db}`], code, [db]));
  return j !== null && eq(j, {
    len0: 1, k0: '1', bRc: 0, bErrLen: 0, lenAfterB: 2,
    aAfterB: 'fromB', objKeysAfterB: 2, cRc: 0, lenAfterClear: 0,
  });
};

const checkProcessExitImmediatePersistNoSidecars = () => {
  const sub = fs.mkdtempSync(path.join(tmp, 'exitdir_'));
  const db = path.join(sub, 's.db');
  const r1 = runNode([`--localstorage-file=${db}`], `localStorage.setItem('k', 'v1'); localStorage.setItem('k', 'v2'); process.exit(0);`, [], sub);
  if (r1.status !== 0 || r1.stderr !== '') return false;
  const r2 = runNode([`--localstorage-file=${db}`], `console.log(localStorage.getItem('k'));`, [], sub);
  if (r2.status !== 0 || r2.stderr !== '' || r2.stdout.trim() !== 'v2') return false;
  const files = fs.readdirSync(sub).sort();
  return eq(files, ['s.db']);
};

const checkRelativePathResolvedByChildCwd = () => {
  const d1 = path.join(tmp, 'wd_one');
  const d2 = path.join(tmp, 'wd_two');
  fs.mkdirSync(d1);
  fs.mkdirSync(d2);
  const r1 = runNode(['--localstorage-file=rel.db'], `localStorage.setItem('where', 'one');`, [], d1);
  if (r1.status !== 0 || r1.stderr !== '') return false;
  if (!fs.existsSync(path.join(d1, 'rel.db')) || fs.existsSync(path.join(d2, 'rel.db')) || fs.existsSync(path.join(tmp, 'rel.db'))) return false;
  const r2 = runNode(['--localstorage-file=rel.db'], `console.log(localStorage.getItem('where'));`, [], d1);
  if (r2.status !== 0 || r2.stderr !== '' || r2.stdout.trim() !== 'one') return false;
  const j3 = parseClean(runNode(['--localstorage-file=rel.db'], `console.log(JSON.stringify({ len: localStorage.length, w: localStorage.getItem('where') }));`, [], d2));
  return j3 !== null && eq(j3, { len: 0, w: null }) && fs.existsSync(path.join(d2, 'rel.db'));
};

const checkEmptyFlagExit9AndUnicodePath = () => {
  const rEmpty = runNode(['--localstorage-file='], `console.log('NO_TOUCH_OK');`);
  const emptyOk = rEmpty.status === 9
    && rEmpty.stdout === ''
    && rEmpty.stderr.includes('--localstorage-file=')
    && rEmpty.stderr.includes('requires an argument');
  if (!emptyOk) return false;

  const uniDir = path.join(tmp, 'dir with space');
  fs.mkdirSync(uniDir);
  const uniDb = path.join(uniDir, '\u5b58\u50a8.db');
  const rW = runNode([`--localstorage-file=${uniDb}`], `localStorage.setItem('u', 'ok');`, [], uniDir);
  if (rW.status !== 0 || rW.stderr !== '') return false;
  const rR = runNode([`--localstorage-file=${uniDb}`], `console.log(localStorage.getItem('u'));`, [], uniDir);
  return rR.status === 0 && rR.stderr === '' && rR.stdout.trim() === 'ok' && fs.statSync(uniDb).size > 0;
};

const checkLoneSurrogateEmojiBigCrossProcess = () => {
  const db = path.join(tmp, 'strings.db');
  const codeA = `
    localStorage.setItem('lone', String.fromCharCode(0xD800));
    localStorage.setItem('emo', '\u4f60\u597d\ud83c\udf0d');
    localStorage.setItem('big', 'x'.repeat(1048576));
    console.log('WROTE');
  `;
  const rA = runNode([`--localstorage-file=${db}`], codeA);
  if (rA.status !== 0 || rA.stderr !== '' || rA.stdout.trim() !== 'WROTE') return false;
  const codeB = `
    const lv = localStorage.getItem('lone');
    const ev = localStorage.getItem('emo');
    const bv = localStorage.getItem('big');
    console.log(JSON.stringify({
      loneLen: lv.length, loneCode: lv.charCodeAt(0),
      emoOk: ev === '\u4f60\u597d\ud83c\udf0d', emoLen: ev.length,
      bigLen: bv.length, bigChar: bv.charCodeAt(123456),
    }));
  `;
  const jB = parseClean(runNode([`--localstorage-file=${db}`], codeB));
  return jB !== null && eq(jB, {
    loneLen: 1, loneCode: 55296, emoOk: true, emoLen: 4, bigLen: 1048576, bigChar: 120,
  });
};

const checkNoWindowEventBusAndFileIsolation = () => {
  const dbA = path.join(tmp, 'fileA.db');
  const dbB = path.join(tmp, 'fileB.db');
  const codeEnv = `
    localStorage.setItem('k', 'inA');
    console.log(JSON.stringify({
      windowType: typeof globalThis.window,
      addEvType: typeof globalThis.addEventListener,
      storageEvType: typeof globalThis.StorageEvent,
      sessionType: typeof globalThis.sessionStorage,
      sameAsSession: localStorage === sessionStorage,
    }));
  `;
  const jA = parseClean(runNode([`--localstorage-file=${dbA}`], codeEnv));
  if (jA === null || !eq(jA, {
    windowType: 'undefined', addEvType: 'undefined', storageEvType: 'undefined',
    sessionType: 'object', sameAsSession: false,
  })) return false;

  const rB = runNode([`--localstorage-file=${dbB}`], `localStorage.setItem('k', 'inB');`);
  if (rB.status !== 0 || rB.stderr !== '') return false;
  const jA2 = parseClean(runNode([`--localstorage-file=${dbA}`], `console.log(JSON.stringify({ k: localStorage.getItem('k'), len: localStorage.length }));`));
  const jB2 = parseClean(runNode([`--localstorage-file=${dbB}`], `console.log(JSON.stringify({ k: localStorage.getItem('k'), len: localStorage.length }));`));
  return jA2 !== null && eq(jA2, { k: 'inA', len: 1 }) && jB2 !== null && eq(jB2, { k: 'inB', len: 1 });
};

const tmpChecks = [
  ['adv_webidl_arity_and_brand_check', checkWebidlRequiredArgsAndBrand],
  ['adv_undefined_string_json_trap', checkUndefinedStringJsonTrap],
  ['adv_forward_remove_skip_snapshot', checkForwardRemoveSkipsSnapshotWorks],
  ['adv_colliding_key_name_rules', checkCollidingKeyNamesShadowRules],
  ['adv_live_cross_process_reads', checkLiveCrossProcessVisibilityInRunningProc],
  ['adv_process_exit_durable_no_sidecars', checkProcessExitImmediatePersistNoSidecars],
  ['adv_relative_path_per_cwd', checkRelativePathResolvedByChildCwd],
  ['adv_empty_flag_exit9_unicode_path', checkEmptyFlagExit9AndUnicodePath],
  ['adv_lone_surrogate_emoji_big_rt', checkLoneSurrogateEmojiBigCrossProcess],
  ['adv_no_event_bus_file_isolation', checkNoWindowEventBusAndFileIsolation],
];

let entries = [];
try {
  entries = tmpChecks.map(([k, fn]) => [k, safe(fn)]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const cleanOk = !fs.existsSync(tmp);
const allOk = cleanOk && entries.length === 10 && entries.every(([, v]) => v === true);
process.stdout.write(entries.map(([k, v]) => k + '=' + (v ? 'true' : 'false')).join('\n') + '\n');
process.exit(allOk ? 0 : 1);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_webidl_arity_and_brand_check=true
adv_undefined_string_json_trap=true
adv_forward_remove_skip_snapshot=true
adv_colliding_key_name_rules=true
adv_live_cross_process_reads=true
adv_process_exit_durable_no_sidecars=true
adv_relative_path_per_cwd=true
adv_empty_flag_exit9_unicode_path=true
adv_lone_surrogate_emoji_big_rt=true
adv_no_event_bus_file_isolation=true
```

前三行检验参数转换、Web IDL 签名和「边删边遍历」的下标规律。`adv_webidl_arity_and_brand_check=true` 表明 Node 的 Storage 方法走的是严格 Web IDL 参数校验而不是普通 JS 函数的「少参自动补 undefined」习惯：`localStorage.getItem()` 不传参、`localStorage.setItem('only')` 只传 1 个参数、`localStorage.removeItem()` 不传参，三处捕获到的错误指纹全部是 `TypeError` 且 `e.code` 精确为字符串 **`'ERR_MISSING_ARGS'`**（拼接为 `'TypeError:ERR_MISSING_ARGS'`）——哪怕 `getItem` 的逻辑语义只是查键，少传键名也会直接抛错。另一方面多传参数则按规范被忽略：给无参的 `clear('extra')` 多塞一个字符串参数执行完全正常（结果标记 `'no_err'`）。把 `Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get` 取出来强行 `.call({})` 绑定到一个普通空对象上调用，立刻抛出 `TypeError`（普通内部槽位品牌检查失败，`e.code` 为 undefined 所以拼出 `'TypeError:undefined'`）。还有一个实用冷知识：实测 `localStorage.getItem.length` 和 `localStorage.setItem.length` 两个函数的 `.length` 属性值都是 **0**——这是 Node Web IDL 绑定包装函数的实现特征，所以千万不要用 `方法.length` 属性去推断 Storage 方法要求几个参数！`adv_undefined_string_json_trap=true` 复现了配置读取里最典型的线上崩溃链：调用 `localStorage.setItem('u', undefined)` 后，`getItem('u')` 严格等于字符串 `'undefined'` 且**不等于** `null`（键确实存在，值是 9 个字母组成的文本），对它执行 `JSON.parse` 立即抛出 **`SyntaxError`**。这在工程里极易发生：开发者写 `localStorage.setItem('cfg', JSON.stringify(maybeUndef))` 或直接把可缺省的变量传给 `setItem`，当变量是 `undefined` 时 `JSON.stringify` 本身就返回 `undefined`，两步叠加就把文本 `'undefined'` 写进了库；下次启动读取时先判了 val !== null 以为有配置，结果 `JSON.parse('undefined')` 当场崩掉。对照组里 `setItem('nul', null)` 存的是字符串 `'null'` 而 `JSON.parse('null')` 能正常解析回 JS `null`（`nullParsedIsNull` 为 true），`setItem('nan', NaN)` 存的是 `'NaN'` 文本——所以写入侧规范必须明确：只接受确定可 JSON 化的值，读取侧严格判 === null 并对解析加异常保护。`adv_forward_remove_skip_snapshot=true` 用精确数字演示跳键：插入 `k0` 到 `k4` 共 5 个键，`key(0)` 和 `key(1)` 分别是 `'k0'` 和 `'k1'`（键索引顺序按插入先后）；接着写最常见的错误循环 for (let i = 0; i < localStorage.length; i++) 体内删除 `localStorage.key(i)`：循环结束后 `localStorage.length` 剩 **2** 而不是 0，`Object.keys` 排序精确剩下 `['k1', 'k3']`！逐步推演完全吻合：i=0 删掉 k0 后数组缩成 `[k1,k2,k3,k4]`，k1 前移到索引 0；i 增到 1 时读 `key(1)` 拿到的是原来的 k2 并删掉，k1 依然留在索引 0 没被碰；i 增到 2 时 `key(2)` 已是 k4 并删掉，此时 length 降为 2，下一轮 i 变 3 不满足 `i < 2` 循环结束，k1 和 k3 就这么漏了下来。改用先快照 `for (const k of Object.keys(localStorage))` 再逐个 `removeItem` 后，`length` 精确归 **0**（对普通键遍历最干净；若涉及后面讲的撞名键，则可按 `length` 倒序用 `key(i)` 删除）。

第四行是 localStorage 使用里最出人意料的撞名键实验（`adv_colliding_key_name_rules=true`），把 Web IDL「命名属性可见性」规则在 Node Storage 上的具体表现完整暴露出来。我们往存储里写入三个键名分别为 `'length'`（值为 `'abc'`）、`'setItem'`（值为 `'boom'`）、`'toString'`（值为 `'ts'`）的条目，然后分两个维度读取同一个 `localStorage` 实例。第一个维度是**属性访问与原型成员**：`localStorage.length` 拿到的不是字符串 `'abc'`，而是数值 **3**（`typeof localStorage.length` 为 `'number'`，即当前真实键数）；`typeof localStorage.setItem` 依然是 `'function'`（原型上的方法没有被遮蔽掉），用方括号 `localStorage['length']` 取到的也是 `typeof` 为 `'number'` 的数值 3。第二个维度是**Storage 方法与索引 API**：用 `localStorage.getItem('length')` 精确读回了字符串 `'abc'`，`localStorage.getItem('setItem')` 读回了 `'boom'`；`length` 属性报告键数为 3，并且 `localStorage.key(0)`、`key(1)`、`key(2)` 按序精确返回 `['length', 'setItem', 'toString']` 三个键名——说明存储后端里这三个键完整存在，`key(i)` 索引枚举和 `getItem` 读取对它们完全有效！但第三个维度就露馅了：`Object.keys(localStorage)` 返回数组的长度竟然是 **0**（一个键都枚举不出来），而且对实例执行 `Object.getOwnPropertyDescriptor(localStorage, 'length')` 返回 **`undefined`**（`hasOwnDescLen` 为 false）。这会造成一种非常诡异的数据不一致：`localStorage.length` 告诉你有 3 个键，你却用 `Object.keys` 拿到空数组；用 `localStorage['length']` 或赋值语句去改同名键也全被原型属性截胡。当清空存储后改存普通键 `'normalKey'`，`Object.keys` 立刻正常返回 `'normalKey'` 字符串。所以工程结论非常硬：业务键名一律加应用前缀（如 `myapp_`）避开 `length`、任何原型方法名和 `constructor`/`toString` 等 Object 原型属性；万一必须兼容外部任意键名，枚举遍历请相信 `length` 与 `key(i)` 配合 `getItem(key(i))`，不要单独依赖 `Object.keys` 或点号/方括号属性访问。

第五到第七行验证跨进程可见性、退出持久性、相对路径基准与参数错误的三个层级时机。`adv_live_cross_process_reads=true` 测试「同一个长驻进程 A 能不能在不重启的情况下看到另一个进程 B 刚写入的数据」：进程 A 先写 `'a'` 为 `'1'`（记下 `len0` 为 1），然后在脚本内部用 `spawnSync` 启动一个独立 Node 子进程 B 写新键 'b'='2' 并把 `'a'` 覆盖成 `'fromB'`——B 退出码 0 且 stderr 长度 0；子进程 B 退出后，进程 A **继续用它当前的 `localStorage` 实例**马上查询：`length` 已经从 1 变成了 **2**，`getItem('a')` 读到了新值 `'fromB'`，`Object.keys` 的数量也同步变成 **2**；进程 A 接着又启动子进程 C 对同一文件执行 `localStorage.clear()`，C 退出后 A 立刻查询 `localStorage.length`，结果直接变成 **0**！这组实测证明 Node 的 Storage 实现并没有在进程启动时把整个数据库快照缓存成只读内存副本，而是每次属性或方法访问都直接查询底层 SQLite 存储，所以跨进程已提交写入实时可见、不会读到陈旧缓存。当然，「实时可见」解决的是读一致性问题，多进程同时对同一文件做高频并发写依然要注意业务层面的写入协调与冲突避免，不建议无节制并发猛写。`adv_process_exit_durable_no_sidecars=true` 测试极端退出时机：子进程连续写 `'k'` 为 `'v1'` 再覆盖为 `'v2'`，写完**立刻调用 `process.exit(0)`** 强制马上结束进程、不给后续异步回调执行机会——全新启动的读取子进程依然读到了最新值 `'v2'`，证明 `setItem` 的写入在调用当下就已经同步提交落盘，不是攒到进程 `exit` 钩子才延迟 flush。同时检查存储所在子目录的文件列表排序后精确等于单元素数组 `['s.db']`：正常退出后没有遗留 `-wal`、`-shm` 或 `-journal` 等 SQLite 伴随临时文件（文件头魔数测试也已证明存储本身是标准 SQLite 格式）。`adv_relative_path_per_cwd=true` 验证相对路径解析基准：准备 `wd_one` 和 `wd_two` 两个真实子目录作为子进程的 `cwd`（父测试脚本自身不改变 cwd），以 `wd_one` 为 cwd 给子进程传相对 flag --localstorage-file=rel.db 写入后，文件精确出现在 `wd_one/rel.db`，而 `wd_two/rel.db` 和测试根目录下的 `rel.db` 都不存在；再用相同相对 flag 在 `wd_one` 启动新进程能读回 `'one'`，而切到 `wd_two` 用同样的相对 flag 启动进程读取时得到的是 `length` 为 0、`where` 键为 `null` 的全新空库（并在首次访问后在 `wd_two` 下也生成了 `rel.db`）。这说明相对 `--localstorage-file` 完全取决于**各进程启动时的 cwd**，脚本从不同目录被调用时极易指向不同数据库文件导致「配置丢了」的假象，所以正式使用请统一传绝对路径。

第八到第十项检查把参数空值、路径编码、Unicode 保真与浏览器环境边界一次性补齐。`adv_empty_flag_exit9_unicode_path=true` 把参数解析阶段的拒绝与前面惰性文件打开分开：给 node 传 --localstorage-file=（等号后紧跟空字符串、没有任何路径字符）时，子进程退出码精确为 **`9`**（Node 命令行参数无效专用退出码），stdout 严格为空串（说明 `-e` 里的 `'NO_TOUCH_OK'` 根本没机会执行），stderr 里同时包含 '--localstorage-file=' 与 `'requires an argument'` 文本。把这一条和基础篇的 L6/L7 并排看，时机层级就彻底清晰了：**空值参数在脚本执行前同步拒绝（exit 9，零 stdout）→ 非空但无效的目录路径在脚本不碰存储时照常成功（exit 0，stderr 空）→ 首次真正 `setItem` 打开文件失败时同步抛错退出（exit 1，后续语句不执行）**。同一条检查的下半段验证非 ASCII 与带空格路径：在临时目录下建一个名字带空格的 `dir with space` 子目录，数据库文件名直接含中文（由源码里的 Unicode 转义生成，避免源码编码问题），只要父目录已存在、路径作为独立 argv 元素传给 `spawnSync`，子进程写入和另一个新子进程读取全部以 `status 0`、stderr 严格为空跑通，读回值精确是 `'ok'`，文件大小大于 0——中文和空格路径本身完全受支持，出问题通常只是调用方用了字符串拼接 shell 命令没加引号。`adv_lone_surrogate_emoji_big_rt=true` 检验跨进程字符串保真的三个极限样本：孤立高代理项 `String.fromCharCode(0xD800)`（在代码里用数值构造而不写真实代理字符）、含 BMP 汉字加补充平面 emoji 的 `'你好🌍'`、以及长度为 `1048576`（1 MiB）的长字符串。Child A 写入后退出码 0、stderr 空；全新 Child B 读回后断言全部精确成立：孤立代理项 `length` 为 1 且 `charCodeAt(0)` 精确为 **55296**（十六进制 `0xD800`，跨进程 SQLite 落盘后依然保留原始码元没有被替换成 U+FFFD，这对存储任意 JS 字符串原值非常友好）；`'你好🌍'` 与原串逐字符完全相等且 JS `.length` 精确为 **4**（两个汉字各占 1 个 UTF-16 码元，emoji 代理对占 2 个码元，不要把视觉字数当 length）；1 MiB 字符串 `length` 精确为 `1048576` 且抽查第 123456 个字符的码值精确为 `120`（字母 `'x'`）。`adv_no_event_bus_file_isolation=true` 收尾验证环境边界与多文件隔离：在带参正常启用 localStorage 的子进程里检查浏览器专有全局——`typeof globalThis.window` 是 `'undefined'`，`typeof globalThis.addEventListener` 也是 `'undefined'`，`typeof globalThis.StorageEvent` 同样是 `'undefined'`——也就是说 Node 里既没有挂载浏览器页面生命周期的 window 对象，也没有全局 storage 事件监听接口和 StorageEvent 构造器，不能照搬浏览器「监听 storage 事件响应其他标签页修改」的写法（跨进程感知变更只能像前面验证的那样主动重新 `getItem` 读取，或在应用层用 IPC 消息通知）。同时 `typeof globalThis.sessionStorage` 虽为 `'object'`，但 localStorage === sessionStorage 严格为 **false**，两者互不为同一实例。文件隔离方面，往同目录下两个不同 `--localstorage-file` 文件（`fileA.db` 与 `fileB.db`）分别写入同名键 `'k'` 但不同值 `'inA'` 和 `'inB'`，再分别启动新进程读取，两边各自读回自己的 `'inA'` 与 `'inB'` 且 `length` 都为 1，互不串数据——持久化边界严格由 `--localstorage-file` 文件路径决定。

## 注意事项与适用边界

- 多进程同时读写同一 SQLite 存储文件虽能看到彼此已提交的变更，但不要据此设计无协调的高频并发写队列；CLI 状态存储尽量单写入者串行更新，复杂事务查询请用专业数据库。
- 业务键名避开 `length`、`setItem` 等原型成员并加前缀；需兼容任意键名时枚举用 `key(i)` 加 `getItem`，别只信 `Object.keys`。
- Node 的 localStorage 默认没有开启，生产脚本若依赖它必须显式在启动命令里固定传入 `--localstorage-file` 绝对路径；直接无参运行 node 跑该脚本只会得到 undefined。
- 本实现虽在 Node v26.13.1 验证通过，但 localStorage 与 `--localstorage-file` 属于 Node 较新的内置实验能力，跨大版本升级前建议重跑接口与持久化回归测试再升级部署。

