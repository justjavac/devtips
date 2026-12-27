---
title: Node fs.statfs 磁盘空间统计：8 字段与错误分发差异
slug: node-fs-statfs-disk-free-space-fields
summary: fs.statfs 返回 8 个整数字段，可用字节按 bavail 乘 bsize 算，注意错误分发差异。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-07'
publishedAt: '2026-09-07'
tags:
- nodejs
- fs
- disk
- filesystem
---

本篇详解 Node.js 内置 `fs.statfsSync`、回调版 `fs.statfs` 与 `fs.promises.statfs` 三个磁盘文件系统统计接口的返回结构、字段换算、选项与三类错误分发路径，用不变量断言替代易波动的绝对余量数字，给出跨平台可用的磁盘空间预检方法。

很多 Node 服务在写大文件、解压包或落盘日志前想检查磁盘剩余空间，第一反应是去起子进程跑 `df` 或 `wmic` 再解析文本——这不仅慢，还要处理不同平台命令不存在、列格式随语言区域变化的麻烦。其实 Node 从 v19.6.0 起就内置了跨平台 `fs.statfs` 家族（本机 v26.13.1 实测），直接调用操作系统底层统计接口返回结构化对象，不必解析任何外部命令输出。不过在 Windows 上返回对象的字段构成、原型链和特殊字段取值有不少与 Linux 直觉不同的地方。

先看字段：本机返回对象的自有可枚举属性是 8 个，排序后为 bavail 到 type 这八个统计键（脚本用精确字符串断言全部键名）。Windows NTFS 上 `type`、`files`、`ffree` 实测为 0，另 5 个块字段大于 0 且 `bsize` 等于 `frsize`。原型为 `StatFs.prototype` 而非 `Object.prototype`，字段全是自有属性；非特权可用字节按 `bavail * bsize` 计算。

第二个重灾区是错误分发时机：同步版遇错误直接同步抛；Promise 版（含传 `123` 类型错误）返回随后 reject 的 Promise 而不抛同步异常；最坑的是回调版 `fs.statfs(123, cb)`——类型错误同步抛且回调根本不被调用，而 `ENOENT` 才异步交给回调首参。此外 `{ throwIfNoEntry: false }` 对 `statfs` 无效，`{ bigint: true }` 三种形式都支持。下文结论均经本机实测。

## 操作与核心参数

下面代码只读查询 `os.tmpdir()` 所在文件系统（不创建任何文件）：打印 8 个排序字段、`number` 非负整数与块大小不变量、Windows 三个零值字段与 bsize === frsize，验证 `bigint: true` 和三种调用形式键集合一致；最后对比传 `123` 时回调版同步抛与 Promise 版 reject 的差异，以及阈值函数在极端阈值下的布尔结果。

```javascript
import fs from 'node:fs';
import os from 'node:os';

const dir = os.tmpdir();
const s = fs.statfsSync(dir);
const keys = Object.keys(s).sort();
console.log('keys_count:', keys.length, keys.join(','));

const vals = Object.values(s);
console.log('all_nonneg_int:', vals.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0));
console.log('win_zero_fields:', s.type === 0, s.files === 0, s.ffree === 0, 'bsize_eq_frsize:', s.bsize === s.frsize);
console.log('invariants:', s.bavail <= s.bfree && s.bfree <= s.blocks && s.bsize >= s.frsize && s.frsize > 0);

const sb = fs.statfsSync(dir, { bigint: true });
console.log('bigint_bsize_type_pos:', typeof sb.bsize, sb.bsize > 0n);

const cb = await new Promise((res, rej) => fs.statfs(dir, (e, st) => (e ? rej(e) : res(st))));
const pr = await fs.promises.statfs(dir);
console.log('three_forms_same_keys:', [s, cb, pr].every((x) => Object.keys(x).sort().join(',') === keys.join(',')));

let cbSyncThrew = false;
try {
  fs.statfs(123, () => {});
} catch (e) {
  cbSyncThrew = e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE';
}
let prWasPromise = false;
let prRejects = false;
try {
  const p = fs.promises.statfs(123);
  prWasPromise = p instanceof Promise;
  await p;
} catch (e) {
  prRejects = prWasPromise && e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE';
}
console.log('arg_type_cb_syncthrow_pr_reject:', cbSyncThrew, prRejects);

async function hasEnoughDiskSpace(d, minBytes) {
  const st = await fs.promises.statfs(d);
  return st.bavail * st.bsize >= minBytes;
}
console.log('threshold_extremes:', await hasEnoughDiskSpace(dir, 1), await hasEnoughDiskSpace(dir, Number.MAX_SAFE_INTEGER));
```

| Node v26.13.1 Windows 实测行为 | 类型与默认值 | Node v26.13.1 Windows 实测行为 |
|---|---|---|
| `fs.statfsSync(path[, options])` | 同步调用，返回 `StatFs` 实例对象 | 8 个自有可枚举字段全部为 `number` 整数；错误同步抛出，不接受数字 fd |
| `fs.statfs(path[, options], cb)` | 回调版接口，支持 2 参或带 options 的 3 参重载 | 异步系统错误经回调首参返回且第二参为 undefined；参数类型错误同步抛出且不调用回调 |
| `fs.promises.statfs(path[, options])` | Promise 版本，调用立即返回 Promise | 所有错误（含参数类型非法与 ENOENT）都通过 Promise reject 传递，不同步抛出 |
| `options.bigint` 数值类型选项 | 布尔选项，默认按 false 处理返回 `number` | 传 `true` 时 8 个字段全部变成 `bigint`；三种调用形式及 3 参回调重载均支持 |
| `options.throwIfNoEntry` 选项 | `fs.stat` 等接口支持但 `statfs` 忽略 | 对 `statfs` 家族无效：传 `{ throwIfNoEntry: false }` 查不存在路径依然报 `ENOENT` |
| `bavail` / `bfree` / `bsize` / `frsize` | 可用块数、总空闲块数以及最优块大小等基础字段 | 本机 `bsize === frsize` 且大于 0，非特权可用字节数为 `bavail * bsize` |
| `type` / `files` / `ffree` 字段 | 文件系统类型码与 inode 计数相关字段 | Windows NTFS 本机实测三者均为 0；其余五字段 `blocks`、`bfree`、`bavail`、`bsize`、`frsize` 均大于 0 |

## 大文件写入与日志落盘前的磁盘容量护栏

设想日志归档服务在写入几 GB 压缩包前先确认目标磁盘空间足够，避免写到一半报磁盘满并留下半截坏文件。团队最初起子进程跑 `df` 解析文本，跨到 Windows 又得换外部命令处理格式；改用内置 `fs.promises.statfs` 后一次系统调用就能拿到原生数值字段。

落地先算对公式：非特权进程应以 `bavail * bsize` 作为可用容量并叠加安全余量（如预估写入量的 1.2 倍），不要用含系统保留块的 `bfree`。超大卷若需纯整数精度可传 `{ bigint: true }`，但阈值也要用 `bigint`，避免与 `number` 混合算术抛类型错误。

错误处理要同时覆盖参数错与运行期错：用 `try/catch` 包住 `await fs.promises.statfs(dir)`，目录不存在的 `ENOENT` 应视为目标路径硬错误抛出而非误报空间不足。改造回调版时除检查回调里的 `err` 外，还要在 `fs.statfs` 调用外层加 `try/catch`，防非字符串参数同步抛错击垮进程。测试只断不变量，不写死余量数值。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const EXPECTED_KEYS = 'bavail,bfree,blocks,bsize,ffree,files,frsize,type';
const KEY_LIST = ['bavail', 'bfree', 'blocks', 'bsize', 'ffree', 'files', 'frsize', 'type'];

function keysOf(o) {
  return Object.keys(o).sort().join(',');
}

function invariantsOk(s) {
  return (
    s.bavail <= s.bfree &&
    s.bfree <= s.blocks &&
    s.bavail <= s.blocks &&
    s.bsize >= s.frsize &&
    s.frsize > 0 &&
    s.bsize > 0 &&
    s.bsize === s.frsize &&
    s.bavail * s.bsize > 0 &&
    s.bavail * s.bsize === s.bavail * s.frsize
  );
}

function checkEightFieldsAndProto() {
  try {
    const s = fs.statfsSync(os.tmpdir());
    if (typeof s !== 'object' || s === null || Array.isArray(s)) return false;
    if (Object.keys(s).length !== 8 || keysOf(s) !== EXPECTED_KEYS) return false;
    if (Object.getOwnPropertyNames(s).sort().join(',') !== EXPECTED_KEYS) return false;
    if (s.constructor?.name !== 'StatFs' || !(s instanceof Object)) return false;
    const proto = Object.getPrototypeOf(s);
    if (proto === null || proto === Object.prototype) return false;
    if (Object.getOwnPropertyNames(proto).sort().join(',') !== 'constructor') return false;
    if (Object.getPrototypeOf(proto) !== Object.prototype) return false;
    if (typeof s.hasOwnProperty !== 'function' || !s.hasOwnProperty('bavail')) return false;
    return proto.constructor.name === 'StatFs';
  } catch {
    return false;
  }
}

function checkTypesIntsAndInvariants() {
  try {
    const s = fs.statfsSync(os.tmpdir());
    for (const k of KEY_LIST) {
      if (typeof s[k] !== 'number' || !Number.isInteger(s[k]) || s[k] < 0) return false;
    }
    return invariantsOk(s);
  } catch {
    return false;
  }
}

function checkWindowsZeroInodeAndTypeFields() {
  try {
    for (const p of [os.tmpdir(), process.cwd()]) {
      const s = fs.statfsSync(p);
      if (s.type !== 0 || s.files !== 0 || s.ffree !== 0) return false;
      if (!(s.bsize > 0 && s.frsize > 0 && s.blocks > 0 && s.bfree > 0 && s.bavail > 0)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function checkThreeCallFormsSameShape() {
  return (async () => {
    try {
      const p = os.tmpdir();
      const sy = fs.statfsSync(p);
      if (typeof fs.statfs !== 'function' || typeof fs.promises.statfs !== 'function' || typeof fs.statfsSync !== 'function') return false;
      const cb = await new Promise((resolve, reject) => {
        fs.statfs(p, (err, st) => (err ? reject(err) : resolve(st)));
      });
      const pr = await fs.promises.statfs(p);
      if (keysOf(cb) !== EXPECTED_KEYS || keysOf(pr) !== EXPECTED_KEYS) return false;
      if (cb.constructor?.name !== 'StatFs' || pr.constructor?.name !== 'StatFs') return false;
      const okTypes = (o) => KEY_LIST.every((k) => typeof o[k] === 'number' && Number.isInteger(o[k]) && o[k] >= 0);
      if (!okTypes(sy) || !okTypes(cb) || !okTypes(pr)) return false;
      return invariantsOk(sy) && invariantsOk(cb) && invariantsOk(pr);
    } catch {
      return false;
    }
  })();
}

function checkBigintOptionAllForms() {
  return (async () => {
    try {
      const p = os.tmpdir();
      const sn = fs.statfsSync(p);
      const sb = fs.statfsSync(p, { bigint: true });
      if (keysOf(sb) !== EXPECTED_KEYS) return false;
      if (!KEY_LIST.every((k) => typeof sb[k] === 'bigint')) return false;
      const pr = await fs.promises.statfs(p, { bigint: true });
      const cb = await new Promise((resolve, reject) => {
        fs.statfs(p, { bigint: true }, (err, st) => (err ? reject(err) : resolve(st)));
      });
      if (!KEY_LIST.every((k) => typeof pr[k] === 'bigint' && typeof cb[k] === 'bigint')) return false;
      return sb.bsize > 0n && sb.frsize > 0n && BigInt(sn.bsize) === sb.bsize && sb.bsize === sb.frsize && pr.bsize === cb.bsize;
    } catch {
      return false;
    }
  })();
}

function checkMissingPathErrorsAcrossForms() {
  return (async () => {
    try {
      const missing = path.join(os.tmpdir(), 'dt_statfs_missing_dir_99887766_abcde');
      fs.rmSync(missing, { recursive: true, force: true });
      let syErr = null;
      try {
        fs.statfsSync(missing);
      } catch (e) {
        syErr = e;
      }
      if (!syErr || syErr.code !== 'ENOENT' || syErr.syscall !== 'statfs' || typeof syErr.errno !== 'number') return false;
      if (syErr.path !== missing || !(syErr instanceof Error)) return false;

      let prSyncThrew = false;
      let prErr = null;
      let prIsPromise = false;
      try {
        const pr = fs.promises.statfs(missing);
        prIsPromise = pr instanceof Promise;
        try {
          await pr;
        } catch (e) {
          prErr = e;
        }
      } catch (e) {
        prSyncThrew = true;
        prErr = e;
      }
      if (prSyncThrew || !prIsPromise || !prErr || prErr.code !== 'ENOENT' || prErr.syscall !== 'statfs') return false;

      let flagAfterCall = false;
      const cbRes = await new Promise((resolve) => {
        fs.statfs(missing, (err, st) => {
          resolve({ err, st, afterCallAtCb: flagAfterCall });
        });
        flagAfterCall = true;
      });
      if (!cbRes.err || cbRes.err.code !== 'ENOENT' || cbRes.err.syscall !== 'statfs') return false;
      if (cbRes.st !== undefined || cbRes.afterCallAtCb !== true) return false;
      return typeof cbRes.err.errno === 'number';
    } catch {
      return false;
    }
  })();
}

function checkInvalidArgTypeAcrossForms() {
  return (async () => {
    try {
      for (const bad of [123, null]) {
        let syErr = null;
        try {
          fs.statfsSync(bad);
        } catch (e) {
          syErr = e;
        }
        if (!syErr || !(syErr instanceof TypeError) || syErr.code !== 'ERR_INVALID_ARG_TYPE') return false;

        let prSyncThrew = false;
        let prIsPromise = false;
        let prErr = null;
        try {
          const pr = fs.promises.statfs(bad);
          prIsPromise = pr instanceof Promise;
          try {
            await pr;
          } catch (e) {
            prErr = e;
          }
        } catch (e) {
          prSyncThrew = true;
          prErr = e;
        }
        if (prSyncThrew || !prIsPromise || !prErr || !(prErr instanceof TypeError) || prErr.code !== 'ERR_INVALID_ARG_TYPE') return false;

        let cbSyncErr = null;
        let cbCalled = false;
        try {
          fs.statfs(bad, (err) => {
            cbCalled = true;
            return err;
          });
        } catch (e) {
          cbSyncErr = e;
        }
        await new Promise((r) => setTimeout(r, 10));
        if (!cbSyncErr || !(cbSyncErr instanceof TypeError) || cbSyncErr.code !== 'ERR_INVALID_ARG_TYPE' || cbCalled) return false;
      }
      return true;
    } catch {
      return false;
    }
  })();
}

function checkPathTypesAccepted() {
  try {
    const p = os.tmpdir();
    const sStr = fs.statfsSync(p);
    const sBuf = fs.statfsSync(Buffer.from(p));
    const sUrl = fs.statfsSync(pathToFileURL(p));
    return keysOf(sBuf) === EXPECTED_KEYS && keysOf(sUrl) === EXPECTED_KEYS && invariantsOk(sBuf) && invariantsOk(sUrl) && invariantsOk(sStr);
  } catch {
    return false;
  }
}

function checkThrowIfNoEntryIgnored() {
  return (async () => {
    try {
      const missing = path.join(os.tmpdir(), 'dt_statfs_missing_throwflag_11223344');
      fs.rmSync(missing, { recursive: true, force: true });
      let codeSync = null;
      try {
        fs.statfsSync(missing, { throwIfNoEntry: false });
      } catch (e) {
        codeSync = e.code;
      }
      if (codeSync !== 'ENOENT') return false;
      let codePr = null;
      try {
        await fs.promises.statfs(missing, { throwIfNoEntry: false });
      } catch (e) {
        codePr = e.code;
      }
      return codePr === 'ENOENT';
    } catch {
      return false;
    }
  })();
}

function checkThresholdHelperMonotonicExtremes() {
  return (async () => {
    try {
      async function hasEnoughDiskSpace(dir, minBytes) {
        const st = await fs.promises.statfs(dir);
        return st.bavail * st.bsize >= minBytes;
      }
      const tTiny = await hasEnoughDiskSpace(os.tmpdir(), 1);
      const tHuge = await hasEnoughDiskSpace(os.tmpdir(), Number.MAX_SAFE_INTEGER);
      const tTinyAgain = await hasEnoughDiskSpace(os.tmpdir(), 1);
      return tTiny === true && tHuge === false && tTinyAgain === true && tTiny !== tHuge;
    } catch {
      return false;
    }
  })();
}

const entries = [
  ['statfs_sync_returns_eight_fields_statfs_proto', checkEightFieldsAndProto],
  ['all_eight_fields_nonneg_ints_invariants_hold', checkTypesIntsAndInvariants],
  ['windows_type_files_ffree_are_zero_others_pos', checkWindowsZeroInodeAndTypeFields],
  ['callback_and_promise_results_same_shape_invariants', checkThreeCallFormsSameShape],
  ['bigint_true_option_returns_bigints_all_forms', checkBigintOptionAllForms],
  ['enoent_missing_path_error_across_three_forms', checkMissingPathErrorsAcrossForms],
  ['invalid_arg_type_sync_throw_vs_promise_reject', checkInvalidArgTypeAcrossForms],
  ['string_buffer_and_file_url_paths_accepted', checkPathTypesAccepted],
  ['throwifnoentry_false_option_not_honored_by_statfs', checkThrowIfNoEntryIgnored],
  ['disk_space_threshold_helper_extreme_bounds', checkThresholdHelperMonotonicExtremes],
];

const results = [];
for (const [key, fn] of entries) {
  let ok = false;
  try {
    ok = (await fn()) === true;
  } catch {
    ok = false;
  }
  results.push([key, ok]);
}

const bad = results.filter(([, v]) => !v).map(([k]) => k);
if (results.length !== 10 || bad.length > 0) {
  process.stderr.write('FAILED: ' + bad.join(',') + '\n');
  process.exit(1);
}
for (const [k] of results) {
  process.stdout.write(k + '=true\n');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
statfs_sync_returns_eight_fields_statfs_proto=true
all_eight_fields_nonneg_ints_invariants_hold=true
windows_type_files_ffree_are_zero_others_pos=true
callback_and_promise_results_same_shape_invariants=true
bigint_true_option_returns_bigints_all_forms=true
enoent_missing_path_error_across_three_forms=true
invalid_arg_type_sync_throw_vs_promise_reject=true
string_buffer_and_file_url_paths_accepted=true
throwifnoentry_false_option_not_honored_by_statfs=true
disk_space_threshold_helper_extreme_bounds=true
```

![Node fs.statfs 磁盘空间统计：8 字段与错误分发差异 终端实测输出截图](/images/node-fs-statfs-disk-free-space-fields-output.png)

前三条把返回对象长相和字段不变量钉死。`statfs_sync_returns_eight_fields_statfs_proto=true` 验证 `fs.statfsSync(os.tmpdir())` 返回非 null 普通对象且非数组，`Object.keys` 长度精确为 8、排序拼接结果精确是 `'bavail,bfree,blocks,bsize,ffree,files,frsize,type'`，`Object.getOwnPropertyNames` 排序后也是这 8 个名字（说明没有藏在不可枚举属性里的第 9 个字段）。原型链上 `Object.getPrototypeOf(s)` 不为 null 也不直接等于 `Object.prototype`，它自身的属性名只有 `'constructor'` 一项，`constructor.name` 是 `'StatFs'`，再向上一级原型才是 `Object.prototype`；因此 `s instanceof Object` 为 True，从链上继承的 `s.hasOwnProperty` 是函数且 `s.hasOwnProperty('bavail')` 为 True。`all_eight_fields_nonneg_ints_invariants_hold=true` 验证 8 个字段每个都是 `number`、`Number.isInteger` 为 true 且大于等于 0；不变量上满足 bavail <= bfree、bfree <= blocks、bavail <= blocks、bsize >= frsize > 0、`bsize > 0`、`bavail * bsize > 0`。`windows_type_files_ffree_are_zero_others_pos=true` 在 `os.tmpdir()` 和 `process.cwd()` 两个目录上实测：本机 Windows NTFS 上 `s.type`、`s.files`、`s.ffree` 三者都精确等于 `0`，而 `bsize`、`frsize`、`blocks`、`bfree`、`bavail` 五个字段全部严格大于 0——所以在 Windows 上拿 `files` 或 `ffree` 做 inode 容量告警毫无意义，因为它们根本没填 inode 统计。

第 4、5 条验证三种调用形式同构与 `bigint` 选项。`callback_and_promise_results_same_shape_invariants=true` 确认 `typeof fs.statfs`、`fs.promises.statfs`、`fs.statfsSync` 都是 `'function'`；回调版用 `await new Promise` 包成 Promise 后，其返回对象与 `fs.promises.statfs` 返回对象的排序键集合都和同步版完全一致，且三个对象的 `constructor.name` 都是 `'StatFs'`，各自 8 个值都是非负整数、各自的 bavail <= bfree <= blocks 等不变量分别成立。这里特意没有断言三次独立系统调用之间的 `bavail` 或 `bfree` 精确相等，因为两次调用之间操作系统后台写盘完全可能让空闲块数轻微变动；稳定的对比维度是键名、类型和结构不变量。`bigint_true_option_returns_bigints_all_forms=true` 测 `{ bigint: true }`：同步版、Promise 版以及传选项的三参数回调 `fs.statfs(p, { bigint: true }, cb)` 三种形式返回对象的 8 个字段全部变成 `'bigint'` 类型，`sb.bsize > 0n`、`sb.frsize > 0n`，`bsize` 与 `frsize` 相等且 BigInt(sn.bsize) === sb.bsize 与普通版一致，Promise 版与回调版的 `bigint` 块大小也相等。

第 6、7 两条是本篇最核心的错误分发矩阵（路径不存在 vs 参数类型非法）。`enoent_missing_path_error_across_three_forms=true` 对一个确保不存在的绝对临时目录路径测三种形式：同步版 `fs.statfsSync` 同步抛异常，`e.code` 是 `'ENOENT'`、`e.syscall` 是 `'statfs'`、`typeof e.errno` 是 `'number'`、`e.path` 精确等于传入路径且 `instanceof Error` 为 true；Promise 版调用 `fs.promises.statfs(missing)` 时并没有同步抛出，而是返回了一个真正的 `Promise` 实例（`instanceof Promise` 为 true），随后该 Promise reject，捕获到的错误 `code` 为 `'ENOENT'`、`syscall` 为 `'statfs'`；回调版 `fs.statfs(missing, cb)` 的回调被异步调用（在调用 `fs.statfs` 之后立刻置为 true 的标记变量，进入回调时已经是 true），回调第一个参数 `err` 非 null 且 `code` 为 `'ENOENT'`、`syscall` 为 `'statfs'`，第二个参数 `st` 严格 === undefined（`typeof st` 为 `'undefined'`）。`invalid_arg_type_sync_throw_vs_promise_reject=true` 用 `123` 和 `null` 两种非路径参数对照：同步版同步抛 `instanceof TypeError` 且 code === 'ERR_INVALID_ARG_TYPE'；Promise 版既不抛同步异常也立即返回 Promise（`prSyncThrew` 为 false、`prIsPromise` 为 true），错误从 Promise reject 中拿到，同样是 `TypeError` 与 `'ERR_INVALID_ARG_TYPE'`；唯独回调版 `fs.statfs(bad, cb)` 在调用当下就同步抛出 `TypeError`（`code` 为 `'ERR_INVALID_ARG_TYPE'`），并且等待 10 毫秒后回调标记仍为 false——参数绑定校验失败时回调根本不会被异步调用！这就是为什么回调代码也必须给调用本身套 `try/catch`。

最后三条覆盖路径形态、无效选项与阈值函数封装。`string_buffer_and_file_url_paths_accepted=true` 验证路径参数支持字符串、`Buffer.from(p)` 字节缓冲以及 `pathToFileURL(p)` 文件 URL 三种形态，三者返回对象的键集合都与字符串路径一致，块大小不变量也都成立。`throwifnoentry_false_option_not_honored_by_statfs=true` 戳破一个常见跨 API 迁移误区：熟悉 `fs.statSync` 的人习惯传 `{ throwIfNoEntry: false }` 让不存在路径返回 undefined，但给 `fs.statfsSync(missing, { throwIfNoEntry: false })` 传这个选项时它依然抛出 `'ENOENT'` 错误，`await fs.promises.statfs(missing, { throwIfNoEntry: false })` 也照样以 `'ENOENT'` reject——`statfs` 没有实现 `throwIfNoEntry` 选项，不存在路径只能靠异常处理。`disk_space_threshold_helper_extreme_bounds=true` 实现 `async function hasEnoughDiskSpace(dir, minBytes)`（内部用 `fs.promises.statfs` 取 `st` 并返回 st.bavail * st.bsize >= minBytes），用两个与当前磁盘余量无关的极端阈值测试：minBytes = 1（极小阈值，本机可用字节远大于 1）稳定返回 `true`，minBytes = Number.MAX_SAFE_INTEGER（极大阈值）稳定返回 `false`，再复测一次极小阈值仍为 `true`——纯布尔输出不依赖当前还剩多少 GB 磁盘空间，跨时间、跨机器重跑都完全确定。

## 常见报错与排查对照

下面汇总在 Node.js 里使用 fs.statfs 家族查询磁盘空间时最容易遇到的参数报错、异常未捕获和数值误读现象，给出对应的代码级修正方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 传数字 fd 报 ERR_INVALID_ARG_TYPE | statfs 只收路径（字符串、Buffer、URL），不像 fstat 收文件描述符 | 要查已打开 fd 所在文件元数据用 `fs.fstat`；查文件系统空间先拿到目录路径再调 `statfs` |
| fs.statfs(123, cb) 直接崩溃没进回调 | 回调版参数类型校验失败同步抛 TypeError，不调用回调 | 在调用 `fs.statfs` 外层加 `try/catch` 或提前校验路径参数类型 |
| await fs.promises.statfs(123) 期望同步 throw | Promise 版对非法参数也是返回 rejected Promise 而非同步 throw | 统一用 `await` 配 `try/catch` 或 `await assert.rejects` 捕获 reject 错误 |
| 传 throwIfNoEntry false 后依然抛 ENOENT | `statfs` 不支持 `throwIfNoEntry` 选项，该选项仅对 `stat` 等有效 | 用 `try/catch` 捕获 `code === 'ENOENT'` 分支处理目录不存在情况 |
| 在 Windows 上用 files/ffree 判 inode 耗尽 | Windows NTFS 本机 `type`、`files`、`ffree` 字段恒返回 0 | Windows 容量告警只看块字段（`bavail`、`bsize`），inode 检查只在非零平台启用 |
| 两次连续读取 bavail 断言严格相等失败 | 两次系统调用之间 OS 后台写入导致空闲块数变化 | 测试断言键名、类型与 `bavail <= bfree` 等不变量，不锁死动态数值 |
| bigint 模式阈值比较报类型错误 | `{ bigint: true }` 返回 `bigint` 字段，与 `number` 混合算术会抛错 | 保持阈值与统计字段同为 `bigint`（如 `1n`）后再做乘法与比较 |

## 参数校验时机、原型链结构与大整数边界细节

进阶脚本把参数校验与异步调度的时机差异放大验证：穷举五种非路径输入确认 `fs.promises.statfs` 全部返回 rejected Promise 而不抛同步错；用时间标记证明回调版 `ERR_INVALID_ARG_TYPE` 同步抛而 `ENOENT` 异步回调；并检查 `{ bigint: true }` 下不变量与零值、`StatFs` 自有可枚举字段展开复制、数字文件描述符被拒而 `fstat` 正常、普通文件路径与父目录同构以及三种重载选项组合。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const EXPECTED = 'bavail,bfree,blocks,bsize,ffree,files,frsize,type';
const KEYS = ['bavail', 'bfree', 'blocks', 'bsize', 'ffree', 'files', 'frsize', 'type'];

function keyStr(o) {
  return Object.keys(o).sort().join(',');
}

function allNums(o) {
  return KEYS.every((k) => typeof o[k] === 'number' && Number.isInteger(o[k]) && o[k] >= 0);
}

async function checkCrossCallValueDriftToleratedByInvariants() {
  try {
    const p = os.tmpdir();
    const snaps = [];
    snaps.push(fs.statfsSync(p));
    snaps.push(await fs.promises.statfs(p));
    snaps.push(await new Promise((res, rej) => fs.statfs(p, (e, s) => (e ? rej(e) : res(s)))));
    snaps.push(await fs.promises.statfs(p));
    for (const s of snaps) {
      if (!allNums(s) || keyStr(s) !== EXPECTED) return false;
      if (!(s.bavail <= s.bfree && s.bfree <= s.blocks && s.bsize === s.frsize && s.frsize > 0)) return false;
      if (!(s.bavail * s.bsize >= 0 && Number.isSafeInteger(s.bavail * s.bsize))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function checkPromisesRejectsNotSyncThrowsForAllBadInputs() {
  try {
    for (const bad of [123, null, true, { p: 1 }, []]) {
      let syncThrew = false;
      let p = null;
      try {
        p = fs.promises.statfs(bad);
      } catch {
        syncThrew = true;
      }
      if (syncThrew || !(p instanceof Promise)) return false;
      let err = null;
      try {
        await p;
      } catch (e) {
        err = e;
      }
      if (!err || !(err instanceof TypeError) || err.code !== 'ERR_INVALID_ARG_TYPE') return false;
    }
    await assert.rejects(fs.promises.statfs(123), (e) => e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE');
    return true;
  } catch {
    return false;
  }
}

async function checkCallbackTypeErrorSyncVsEnoentAsyncTiming() {
  try {
    let typeSyncThrew = false;
    let typeCbInvoked = false;
    let typeErr = null;
    try {
      fs.statfs(123, () => {
        typeCbInvoked = true;
      });
    } catch (e) {
      typeSyncThrew = true;
      typeErr = e;
    }
    await new Promise((r) => setTimeout(r, 20));
    if (!typeSyncThrew || typeCbInvoked || !typeErr || typeErr.code !== 'ERR_INVALID_ARG_TYPE') return false;
    if (!(typeErr instanceof TypeError)) return false;

    const missing = path.join(os.tmpdir(), 'dt_adv_statfs_missing_cb_time_55667788');
    fs.rmSync(missing, { recursive: true, force: true });
    let marker = 0;
    const res = await new Promise((resolve) => {
      fs.statfs(missing, (err, st) => {
        resolve({ err, st, markerAtCb: marker });
      });
      marker = 42;
    });
    return res.markerAtCb === 42 && res.err?.code === 'ENOENT' && res.err?.syscall === 'statfs' && res.st === undefined;
  } catch {
    return false;
  }
}

async function checkAssertRejectsEnoentAndErrorProps() {
  try {
    const missing = path.join(os.tmpdir(), 'dt_adv_statfs_missing_ar_44556677');
    fs.rmSync(missing, { recursive: true, force: true });
    let ok = false;
    await assert.rejects(fs.promises.statfs(missing), (e) => {
      ok = (
        e instanceof Error &&
        e.code === 'ENOENT' &&
        e.syscall === 'statfs' &&
        typeof e.errno === 'number' &&
        e.path === missing &&
        typeof e.message === 'string' &&
        e.message.length > 0
      );
      return ok;
    });
    if (!ok) return false;
    let syncE = null;
    try {
      fs.statfsSync(missing);
    } catch (e) {
      syncE = e;
    }
    return syncE !== null && syncE.code === 'ENOENT' && syncE.syscall === 'statfs' && syncE.path === missing;
  } catch {
    return false;
  }
}

async function checkBigintInvariantsAndConversionBoundaries() {
  try {
    const p = os.tmpdir();
    const sb = fs.statfsSync(p, { bigint: true });
    const pr = await fs.promises.statfs(p, { bigint: true });
    const cb = await new Promise((res, rej) => fs.statfs(p, { bigint: true }, (e, s) => (e ? rej(e) : res(s))));
    for (const b of [sb, pr, cb]) {
      if (keyStr(b) !== EXPECTED || !KEYS.every((k) => typeof b[k] === 'bigint')) return false;
      if (!(b.bavail <= b.bfree && b.bfree <= b.blocks && b.bsize >= b.frsize && b.frsize > 0n)) return false;
      if (!(b.bsize === b.frsize && b.bavail * b.bsize > 0n)) return false;
    }
    const s0 = fs.statfsSync(p);
    return KEYS.every((k) => typeof s0[k] === 'number') && typeof sb.type === 'bigint' && sb.type === 0n && sb.files === 0n && sb.ffree === 0n;
  } catch {
    return false;
  }
}

function checkOwnPropertiesEnumerableAndWritableOnPlainObjectOps() {
  try {
    const s = fs.statfsSync(os.tmpdir());
    const desc = Object.getOwnPropertyDescriptor(s, 'bavail');
    if (!desc || desc.enumerable !== true || typeof desc.value !== 'number') return false;
    const copy = Object.assign({}, s);
    const spread = { ...s };
    if (keyStr(copy) !== EXPECTED || keyStr(spread) !== EXPECTED) return false;
    if (!allNums(copy) || !allNums(spread)) return false;
    if (copy.bavail !== s.bavail || copy.bsize !== s.bsize || spread.frsize !== s.frsize) return false;
    const proto = Object.getPrototypeOf(s);
    return Object.getOwnPropertyNames(proto).join(',') === 'constructor' && Object.getPrototypeOf(proto) === Object.prototype;
  } catch {
    return false;
  }
}

function checkPathLikeFormsEquivalentStructureAndFstatContrast() {
  try {
    const p = os.tmpdir();
    const a = fs.statfsSync(p);
    const b = fs.statfsSync(Buffer.from(p, 'utf8'));
    const c = fs.statfsSync(pathToFileURL(p));
    if (keyStr(a) !== keyStr(b) || keyStr(b) !== keyStr(c)) return false;
    if (!(a.bsize === b.bsize && b.bsize === c.bsize && a.frsize === b.frsize && b.frsize === c.frsize)) return false;
    let fdErr = null;
    let fd = null;
    const tmpF = path.join(os.tmpdir(), 'dt_adv_statfs_fd_probe_' + process.pid + '.txt');
    try {
      fs.writeFileSync(tmpF, 'x');
      fd = fs.openSync(tmpF, 'r');
      try {
        fs.statfsSync(fd);
      } catch (e) {
        fdErr = e;
      }
      const fst = fs.fstatSync(fd);
      if (!fst || typeof fst.size !== 'number' || fst.size !== 1) return false;
    } finally {
      if (fd !== null) fs.closeSync(fd);
      fs.rmSync(tmpF, { force: true });
    }
    return fdErr !== null && fdErr instanceof TypeError && fdErr.code === 'ERR_INVALID_ARG_TYPE';
  } catch {
    return false;
  }
}

async function checkStatfsOnExistingFileAndDirSameVolume() {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_statfs_dir_'));
    try {
      const f = path.join(dir, 'inner.txt');
      fs.writeFileSync(f, 'payload');
      const sd = await fs.promises.statfs(dir);
      const sf = await fs.promises.statfs(f);
      const sfs = fs.statfsSync(f);
      if (keyStr(sd) !== EXPECTED || keyStr(sf) !== EXPECTED || keyStr(sfs) !== EXPECTED) return false;
      if (!(sd.bsize === sf.bsize && sf.bsize === sfs.bsize && sd.frsize === sf.frsize)) return false;
      if (!(sf.bavail <= sf.bfree && sf.bfree <= sf.blocks)) return false;
      return allNums(sf) && allNums(sfs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    return false;
  }
}

async function checkThresholdHelperStrictVsNonStrictAndMonotone() {
  try {
    async function hasEnoughDiskSpace(dir, minBytes) {
      const st = await fs.promises.statfs(dir);
      return st.bavail * st.bsize >= minBytes;
    }
    const r1 = await hasEnoughDiskSpace(os.tmpdir(), 0);
    const r2 = await hasEnoughDiskSpace(os.tmpdir(), 1);
    const r3 = await hasEnoughDiskSpace(os.tmpdir(), Number.MAX_SAFE_INTEGER);
    const r4 = await hasEnoughDiskSpace(os.tmpdir(), Number.MAX_SAFE_INTEGER - 1024);
    if (!(r1 === true && r2 === true && r3 === false && r4 === false)) return false;
    const prErrorPath = (async () => {
      try {
        await hasEnoughDiskSpace(path.join(os.tmpdir(), 'dt_missing_dir_for_helper_778899'), 1);
        return 'RESOLVED';
      } catch (e) {
        return e.code;
      }
    })();
    return (await prErrorPath) === 'ENOENT';
  } catch {
    return false;
  }
}

async function checkCallbackOptionsArityOverloadsAllMatch() {
  try {
    const p = os.tmpdir();
    const s0 = fs.statfsSync(p, { bigint: false });
    const cb2 = await new Promise((res, rej) => fs.statfs(p, (e, s) => (e ? rej(e) : res(s))));
    const cb3False = await new Promise((res, rej) => fs.statfs(p, { bigint: false }, (e, s) => (e ? rej(e) : res(s))));
    const cb3True = await new Promise((res, rej) => fs.statfs(p, { bigint: true }, (e, s) => (e ? rej(e) : res(s))));
    const sTrue = fs.statfsSync(p, { bigint: true });
    if (keyStr(s0) !== EXPECTED || keyStr(cb2) !== EXPECTED || keyStr(cb3False) !== EXPECTED || keyStr(cb3True) !== EXPECTED) return false;
    if (!allNums(s0) || !allNums(cb2) || !allNums(cb3False)) return false;
    if (typeof cb3True.bsize !== 'bigint' || typeof sTrue.bsize !== 'bigint' || cb3True.bsize !== sTrue.bsize) return false;
    return cb2.bsize === cb3False.bsize && s0.bsize === cb2.bsize;
  } catch {
    return false;
  }
}

const entries = [
  ['multiple_calls_keep_invariants_without_exact_value_equality', checkCrossCallValueDriftToleratedByInvariants],
  ['promises_statfs_rejects_promise_for_all_nonpath_types', checkPromisesRejectsNotSyncThrowsForAllBadInputs],
  ['callback_arg_type_sync_throw_vs_enoent_async_callback', checkCallbackTypeErrorSyncVsEnoentAsyncTiming],
  ['assert_rejects_enoent_and_error_object_fields', checkAssertRejectsEnoentAndErrorProps],
  ['bigint_true_invariants_and_zero_special_fields', checkBigintInvariantsAndConversionBoundaries],
  ['statfs_fields_own_enumerable_spread_assign_safe', checkOwnPropertiesEnumerableAndWritableOnPlainObjectOps],
  ['path_buffer_url_ok_but_fd_integer_rejected_unlike_fstat', checkPathLikeFormsEquivalentStructureAndFstatContrast],
  ['statfs_on_regular_file_and_parent_dir_same_fs_shape', checkStatfsOnExistingFileAndDirSameVolume],
  ['threshold_helper_zero_max_and_missing_dir_propagation', checkThresholdHelperStrictVsNonStrictAndMonotone],
  ['callback_two_arg_and_options_three_arg_overloads_match', checkCallbackOptionsArityOverloadsAllMatch],
];

const results = [];
for (const [key, fn] of entries) {
  let ok = false;
  try {
    ok = (await fn()) === true;
  } catch {
    ok = false;
  }
  results.push([key, ok]);
}

const bad = results.filter(([, v]) => !v).map(([k]) => k);
if (results.length !== 10 || bad.length > 0) {
  process.stderr.write('FAILED: ' + bad.join(',') + '\n');
  process.exit(1);
}
for (const [k] of results) {
  process.stdout.write(k + '=true\n');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
multiple_calls_keep_invariants_without_exact_value_equality=true
promises_statfs_rejects_promise_for_all_nonpath_types=true
callback_arg_type_sync_throw_vs_enoent_async_callback=true
assert_rejects_enoent_and_error_object_fields=true
bigint_true_invariants_and_zero_special_fields=true
statfs_fields_own_enumerable_spread_assign_safe=true
path_buffer_url_ok_but_fd_integer_rejected_unlike_fstat=true
statfs_on_regular_file_and_parent_dir_same_fs_shape=true
threshold_helper_zero_max_and_missing_dir_propagation=true
callback_two_arg_and_options_three_arg_overloads_match=true
```

前两条把 Promise 版的「只 reject、绝不抛同步异常」契约钉到极限。`promises_statfs_rejects_promise_for_all_nonpath_types=true` 遍历 `[123, null, true, { p: 1 }, []]` 五种非法参数（数字、null、布尔、普通对象、空数组）：每一次直接调用 `fs.promises.statfs(bad)` 时外层 `try` 里的 `syncThrew` 标记都保持 false，返回的 `p` 都满足 `p instanceof Promise`；随后 `await p` 进入 catch 分支，捕获的错误每次都是 `TypeError` 实例且 `code` 严格等于 `'ERR_INVALID_ARG_TYPE'`。最后用 `node:assert/strict` 的 `await assert.rejects(fs.promises.statfs(123), ...)` 断言也通过——这给使用 Promise 风格的代码提供了极大便利：只要写成 `await fs.promises.statfs(p)` 并用 `try/catch` 包住，无论参数类型错了还是路径不存在，错误都统一从 `catch` 里出来，不会出现漏接同步异常的路径。`multiple_calls_keep_invariants_without_exact_value_equality=true` 则从另一个角度强调并发系统下的确定性测试原则：连续用同步、Promise、回调、Promise 四种顺序抓 4 份快照，不断言相邻快照的 `bavail` 或 `bfree` 字节块完全相等（后台进程随时可能分配或释放磁盘块），而是逐份断言 8 键集合、`number` 非负整数类型、bavail <= bfree <= blocks、bsize === frsize 与 `frsize > 0`，以及 `bavail * bsize` 非负且满足 `Number.isSafeInteger`（本机可用字节乘积远小于 2 的 53 次方安全整数上限，用普通 `number` 计算不会丢精度）。

接下来两条把回调版的「双通道错误」与 `assert.rejects` 断言对象属性核对清楚。`callback_arg_type_sync_throw_vs_enoent_async_callback=true` 用一组时间标记实验对照回调版的两种失败：传 `123` 时外层 `try/catch` 捕获到同步抛出的 `TypeError`（`code` 为 `'ERR_INVALID_ARG_TYPE'`），等待 20 毫秒后回调被调用标记依然为 false——回调从未执行；而传不存在路径字符串时，在 `fs.statfs(missing, cb)` 调用语句的下一行立刻把局部标记 `marker` 改成 `42`，等回调触发时读取到的 `markerAtCb` 已经是 `42`（证明回调确实是在当前同步执行栈退出之后才异步触发的），此时 `err.code` 为 `'ENOENT'`、`err.syscall` 为 `'statfs'`、第二参 st === undefined。一句话总结回调版规律：同步参数校验错误走「抛出异常且不回调」，异步系统调用错误走「异步回调首参带 err」。`assert_rejects_enoent_and_error_object_fields=true` 用 `assert.rejects` 的校验函数形式验证 Promise reject 出来的错误对象完整结构：`instanceof Error` 为 true、code === 'ENOENT'、syscall === 'statfs'、typeof errno === 'number'、`path` 等于传入缺失路径、`message` 为非空字符串，并且对照 `statfsSync` 同步抛出的错误也具备相同的 `code`、`syscall` 与 `path` 字段——说明底层 libuv 错误对象在不同接口形态间保持了字段一致性，写错误日志或按 `syscall` 分类处理可以通用。

第 5、6 两条深入 `bigint` 字段数值与原型/自有属性结构。`bigint_true_invariants_and_zero_special_fields=true` 在三种接口的 `{ bigint: true }` 返回对象上验证：8 个键名集合不变，全部值都是 `bigint` 类型；用 `bigint` 字面量做比较 b.bavail <= b.bfree <= b.blocks（拆成两次比较写）、b.bsize >= b.frsize 且 `b.frsize > 0n`、b.bsize === b.frsize 与 `b.bavail * b.bsize > 0n` 全部成立；特殊零值字段在 `bigint` 模式下变为 `0n`（sb.type === 0n、sb.files === 0n、sb.ffree === 0n），同时普通模式 8 个字段仍是 `number`——同一份统计结构在两种数值模式下无缝切换。`statfs_fields_own_enumerable_spread_assign_safe=true` 检查属性描述符与对象拷贝行为：`Object.getOwnPropertyDescriptor(s, 'bavail')` 的 `enumerable` 为 true、`value` 为 `number`，说明 8 个字段全是标准可枚举自有属性；用 `Object.assign({}, s)` 和展开运算符 `{ ...s }` 拷成纯字面量对象后，两者的键集合都完整保留全部 8 个字段、值也都是合法非负整数且 `bavail`、`bsize`、`frsize` 与原对象相等。这对想把 `statfs` 结果存进 JSON 配置、传进结构化克隆或做日志序列化的代码很重要：它虽然原型叫 `StatFs` 不是普通字面量原型，但数据拷贝和 JSON 序列化行为与普通对象完全一致。

最后四条覆盖 fd 误区、文件路径适用性、阈值错误传播和重载参数组合。`path_buffer_url_ok_but_fd_integer_rejected_unlike_fstat=true` 先确认字符串、`Buffer.from(p, 'utf8')` 和 `pathToFileURL(p)` 返回的 `bsize`、`frsize` 完全相同；随后真实创建临时文件并 `fs.openSync` 拿到一个真实打开的文件描述符整数 `fd`，先验证 `fs.fstatSync(fd)` 正常返回 size === 1 的文件状态，再拿同一个真实 `fd` 传给 `fs.statfsSync(fd)`——照样抛 `TypeError` 且 code === 'ERR_INVALID_ARG_TYPE'（`finally` 里关闭 fd 并删除临时文件）。这明确说明数字参数被拒不是因为「123 不是有效 fd」，而是 `statfs` 接口本身就不接受 fd 参数（Windows 底层也是按路径查询挂载卷信息）。`statfs_on_regular_file_and_parent_dir_same_fs_shape=true` 在临时目录里写一个文本文件，分别对目录路径和文件完整路径调 `fs.promises.statfs` 与 `fs.statfsSync`：三者返回 8 键集合一致、`bsize` 与 `frsize` 相等且不变量成立——查询已存在普通文件的路径同样可行（系统返回该文件所在文件系统的统计信息），`finally` 完整清理了临时目录。`threshold_helper_zero_max_and_missing_dir_propagation=true` 测阈值函数四个边界：`minBytes` 为 `0` 和 `1` 时都返回 `true`，为 `Number.MAX_SAFE_INTEGER` 与 `Number.MAX_SAFE_INTEGER - 1024` 时都返回 `false`；同时确认目标目录不存在时 `hasEnoughDiskSpace` 不会把错误吞掉返回 false，而是把 `fs.promises.statfs` 的 `'ENOENT'` 异常原样向上传播给调用方（await 捕获到的 `e.code` 精确为 `'ENOENT'`）——这提醒封装者容量不足与路径不存在是两种不同结果，外层应分开处理。最后 `callback_two_arg_and_options_three_arg_overloads_match=true` 核对回调重载一致性：`fs.statfs(p, cb)` 两参写法、`fs.statfs(p, { bigint: false }, cb)` 三参显式关闭写法、`fs.statfsSync(p, { bigint: false })` 三者键集合相同且字段全为 `number` 整数，`bsize` 三者相等；而 `fs.statfs(p, { bigint: true }, cb)` 与 `fs.statfsSync(p, { bigint: true })` 的 `bsize` 均为 `bigint` 且互相相等。

## 注意事项与适用边界

- `fs.statfs` 只接受路径（字符串、Buffer、文件 URL），不接受文件描述符整数；已打开 fd 请用 `fs.fstat`，查空间先拿目录路径。
- 回调版遇到参数类型错误会同步抛 `TypeError` 且不调用回调，而 `ENOENT` 是异步回调首参返回；回调写法必须在调用外层也加 `try/catch`。
- `{ throwIfNoEntry: false }` 对 `statfs` 家族无效，路径不存在仍会报 `ENOENT`；测试脚本只断言字段不变量，不要断言跨次调用的空闲字节精确相等。
- Windows 下 `type`、`files`、`ffree` 实测为 0，inode 逻辑不要跨平台硬套；`bigint: true` 模式下阈值比较要保持 `bigint` 与 `bigint` 同类型运算。

