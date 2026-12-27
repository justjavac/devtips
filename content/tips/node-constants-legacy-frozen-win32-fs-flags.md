---
title: Node constants 冻结合并快照与 Windows fs 标志位陷阱实测
slug: node-constants-legacy-frozen-win32-fs-flags
summary: 遗留 constants 冻结快照受 crypto 加载顺序影响；fs.constants 老键只读却可挂新键。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-10'
publishedAt: '2026-08-10'
tags:
- nodejs
- constants
- filesystem
- windows
---

在 Node.js 里混用遗留模块 node:constants 与各子模块自带常量对象时，真正的坑在于冻结快照受加载顺序影响、isFrozen 与 isExtensible 错位，以及 Windows 特有的 errno 和权限检查语义。

先看 node:constants 的官方身份：源码注释写明 `Deprecation Code: DEP0008` 与「仅文档层面弃用」，所以本机 Node v26.13.1 运行 `import` 或 `require` 都不会向 stderr 打 DeprecationWarning。它的实现是从 `internalBinding('constants')` 取出内部桶，按 `os.dlopen`、`os.errno`、`os.priority`、`os.signals`、`fs`、`crypto` 顺序 `ObjectAssign` 浅拷贝到全新普通对象 `exports`，最后调 `ObjectFreeze` 返回——因此它是首次加载时刻的冻结快照，与 `fs.constants` 等模块对象引用全不相同。

快照语义直接引出 250 与 251 键差异：内部 crypto 桶的 `defaultCipherList` 在 crypto 初始化后才补齐。独立 CJS 模块里若先 `require('constants')` 再 `require('crypto')`，聚合对象在首次加载时已被冻结，键总数恒为 250 且永远不会补进 `defaultCipherList`；若先 `require('crypto')` 再 `require('constants')`，冻结时名单已齐，总数就是 251。而在主 `.mjs` 里写静态 `import` 时模块链接与初始化顺序随写法而变，直接对主对象 `Object.keys` 总数写死断言极不稳妥，所以精确总数断言应放到独立 `.cjs` 子进程里做。

另一个反直觉层次在 `Object.isFrozen` 上：实测 `fs.constants` 等五个子模块常量对象的 `isFrozen` 全是 `false`、`isExtensible` 全是 `true`，但修改它们的老键仍抛 `TypeError`！原因是老常量键被逐键定义成 `writable` 与 `configurable` 均为 `false` 的数据属性，而对象本身未 `preventExtensions`——于是出现「老键改不动、却能挂新键」的分层现象。再叠加 Windows 下 `EAGAIN` 与 `EWOULDBLOCK` 数值不等、`accessSync` 的 `X_OK` 对文本文件放行、只读文件报 `EPERM` 而非 `EACCES`，凭 Linux 经验写跨平台代码很容易中招。

## 操作与核心参数

下面的核心代码在 `os.tmpdir()` 下建唯一临时目录，并在 `finally` 里先恢复文件权限再整体删除。前半段打印 `constants` 与 `fs.constants` 的冻结/可扩展矩阵、43 个 fs 键的包含关系、Windows 下 `EACCES` 与 `EAGAIN` 和 `EWOULDBLOCK` 的数值差异，以及 `zlib` 顶层 `Z_*` 在 `getOwnPropertyNames`（36 个）和 `Object.keys`（0 个）下的非枚举反差。

后半段实测 `accessSync` 对普通 `.txt` 四种模式全放行、只读后 `W_OK` 报 `EPERM`、非法模式报 `ERR_OUT_OF_RANGE`，再用两个按固定先后顺序 `require` 的 `.cjs` 子进程文件验证 250 与 251 两种快照。所有子进程 stdio 均设 `stdio` 首项为 `'ignore'` 并管道捕获输出，不会污染外层 stderr，输出跨运行逐字节一致。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const c = require('constants');
const cc = crypto.constants;
let roWCode = '', allOkBefore = false, mode99Code = '', eRangeName = '';
let clean = false, r1 = null, r2 = null;
const td = fs.mkdtempSync(path.join(os.tmpdir(), 'core_const_'));
try {
  const txtP = path.join(td, 'a.txt');
  fs.writeFileSync(txtP, 'demo', 'utf8');
  const modes = [fs.constants.F_OK, fs.constants.R_OK, fs.constants.W_OK, fs.constants.X_OK];
  allOkBefore = modes.every(m => { try { fs.accessSync(txtP, m); return true; } catch { return false; } });
  fs.chmodSync(txtP, 0o444);
  try { fs.accessSync(txtP, fs.constants.W_OK); } catch (e) { roWCode = e.code; }
  fs.chmodSync(txtP, 0o666);
  try { fs.accessSync(txtP, 99); } catch (e) { mode99Code = e.code; eRangeName = e.constructor.name; }
  const f1 = path.join(td, 'c_first.cjs');
  const f2 = path.join(td, 'crypto_first.cjs');
  fs.writeFileSync(f1, "const c=require('constants');const a=Object.keys(c).length;require('crypto');process.stdout.write(JSON.stringify({n0:a,has0:'defaultCipherList' in c,n1:Object.keys(c).length}));\n", 'utf8');
  fs.writeFileSync(f2, "require('crypto');const c=require('constants');process.stdout.write(JSON.stringify({n:Object.keys(c).length,hasDef:'defaultCipherList' in c}));\n", 'utf8');
  const opts = { encoding: 'utf8', cwd: td, stdio: ['ignore', 'pipe', 'pipe'] };
  r1 = JSON.parse(execFileSync(process.execPath, [f1], opts));
  r2 = JSON.parse(execFileSync(process.execPath, [f2], opts));
} finally {
  try { fs.chmodSync(path.join(td, 'a.txt'), 0o666); } catch {}
  fs.rmSync(td, { recursive: true, force: true });
  clean = !fs.existsSync(td);
}

console.log(`c_frozen=${Object.isFrozen(c)} c_extensible=${Object.isExtensible(c)} fs_extensible=${Object.isExtensible(fs.constants)} fs_frozen=${Object.isFrozen(fs.constants)}`);
console.log(`fs_keys=${Object.keys(fs.constants).length} fs_in_c=${Object.keys(fs.constants).every(k => k in c && c[k] === fs.constants[k])}`);
console.log(`win_errno EACCES=${os.constants.errno.EACCES} EAGAIN=${os.constants.errno.EAGAIN} EWOULDBLOCK=${os.constants.errno.EWOULDBLOCK} errno_keys=${Object.keys(os.constants.errno).length}`);
console.log(`zlib top_Z ownNames=${Object.getOwnPropertyNames(zlib).filter(k => k.startsWith('Z_')).length} keys=${Object.keys(zlib).filter(k => k.startsWith('Z_')).length} ZLIB_VERNUM=${zlib.constants.ZLIB_VERNUM} hex=${zlib.constants.ZLIB_VERNUM.toString(16)}`);
console.log(`crypto traps has_RSA_PSS_PADDING=${'RSA_PSS_PADDING' in cc} has_upper_SSLV3=${'SSL_OP_NO_SSLV3' in cc} PSS=${cc.RSA_PKCS1_PSS_PADDING} AUTO_eq_MAX=${cc.RSA_PSS_SALTLEN_AUTO === cc.RSA_PSS_SALTLEN_MAX_SIGN}`);
console.log(`access X_OK_on_txt_ok=${allOkBefore} readonly_W_code=${roWCode} mode99=${eRangeName}:${mode99Code} tmp_cleaned=${clean}`);
console.log(`order c_first n0=${r1.n0} has0=${r1.has0} after_crypto n1=${r1.n1}`);
console.log(`order crypto_first n=${r2.n} hasDef=${r2.hasDef}`)
```

| Windows 实测值与避坑要点 | 结构、描述符或数值域 | Windows 实测值与避坑要点 |
|---|---|---|
| `node:constants`（遗留聚合） | CJS `require` 返回已冻结普通对象，ESM 的 `default` 与之同一引用 | `Object.isFrozen` 为真且 `isExtensible` 为假；浅合并顺序决定快照内容，不随子模块后补键更新 |
| `fs.constants` 权限与打开标志 | `F_OK`、`X_OK`、`W_OK`、`R_OK` 为 0、1、2、4；10 个 `O_` 标志与 Linux 值域不同 | 如 `O_CREAT` 为 256（十六进制 `0x100`）、`O_SYNC` 为 134217728；位或组合时按常量名而不要硬编码数字 |
| `fs.constants` 的 `S_` 与 `UV_` 键 | 8 个 `S_` 键与 18 个 `UV_` 键（5 个 `UV_FS_O_`、3 个 `COPYFILE`、2 个 `SYMLINK`、8 个 `DIRENT`） | Windows 无 `S_IFSOCK`、`S_IXUSR`（读取得 `undefined`）；`UV_FS_O_TEMPORARY` 为 64 等扩展标志位存在 |
| `os.constants.errno` | 134 个键全部包含在聚合 `constants` 中且值相等，值均为正整数 CRT 错误码 | `EACCES` 为 13、`EAGAIN` 为 11、`EWOULDBLOCK` 为 140（后两者在 Windows 不相等，与 Linux 不同） |
| `os.constants` 优先级与 `dlopen` | `priority` 有 6 个键且负值代表更高优先级；`dlopen` 在 Windows 为空对象 | `PRIORITY_HIGHEST` 为 -20、`PRIORITY_HIGH` 为 -14；Windows 没有 POSIX 的 `RTLD_*` 加载标志 |
| `zlib` 顶层 `Z_*` 与 `zlib.constants` | 顶层 `Z_*` 共 36 个但 `enumerable` 为假；`zlib.constants` 共 171 个可枚举键 | `Object.keys(zlib)` 找不到任何 `Z_` 键，需用 `getOwnPropertyNames` 或 `zlib.constants`；171 含 64 Brotli 与 63 Zstd 键 |
| `crypto.constants` 拼写与填充值 | 共 57 个键（23 个 `SSL_OP_`）；RSA-PSS 常量全名带 `PKCS1` | 正确名是 `RSA_PKCS1_PSS_PADDING`（值 6）和 `SSL_OP_NO_SSLv3`（小写 v，值 33554432），漏写或大写 V 得 `undefined` |

## 跨平台文件权限预检与标志位组合封装

假设你在写 Node.js 文件部署预检工具，需要组装打开标志传给 `fs.openSync`、用 `fs.accessSync` 预检权限，再把系统错误码映射成业务错误。业务代码应优先引用 `fs.constants`（语义明确且 43 键与聚合模块同值），若要自定义扩展常量集合，用展开语法 `{ ...fs.constants }` 复制新对象再加自定义键——**不要**直接往 `fs.constants` 上挂属性：虽然实测能挂成功且能用 `delete` 删掉，但同进程所有模块共享同一引用，临时键会污染其他模块遍历结果。

Windows 权限预检最容易漏判 `EPERM`。本机把普通文本文件 `chmodSync` 改成 `0o444` 后，`fs.accessSync` 传 `W_OK` 抛出的 `.code` 是 **`EPERM`** 而非 Linux 程序员惯用的 `EACCES`；恢复 `0o666` 后重新通过。同样反 Linux 直觉的是 `X_OK`：对普通 `.txt` 传 `X_OK` 或把权限位合并成数值 7、6 都成功不抛错——Windows 的 `access` 不检查 Unix 可执行位，判断「能否当程序运行」应结合扩展名与可执行格式，不能靠 `X_OK`。

错误码与常量值域同样要分平台、分命名空间看。Windows 的 `os.constants.errno` 是正整数 CRT 编号：`EACCES` 为 13、`EPERM` 为 1；尤其 `EAGAIN` 是 `11` 而 `EWOULDBLOCK` 是 `140`（Linux 上常同为 11 的等价码到了 Windows 数值不同），判断「资源暂不可用」必须把两个值都考虑。压缩常量里 `zlib` 的级别、刷新模式和返回码也大量重数（`Z_OK` 与 `Z_NO_COMPRESSION` 都是 `0`），必须按参数用途选名字；`crypto` 里要用 RSA-PSS 填充必须写全 `RSA_PKCS1_PSS_PADDING`（值 6），漏掉 `PKCS1` 得到 `undefined` 传入选项只会换来晦涩的 OpenSSL 报错。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import * as cnsEsm from 'node:constants';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const c = require('constants');
const checks = {};
const errs = [];
const runCheck = (name, fn) => {
  try { checks[name] = fn() === true; } catch (e) { checks[name] = false; errs.push(name + ': ' + (e && e.stack ? e.stack : String(e))); }
};

runCheck('module_cjs_esm_identity_refs', () => {
  const cNode = require('node:constants');
  return c === cNode
    && cnsEsm.default === c
    && cnsEsm.F_OK === 0 && cnsEsm.F_OK === c.F_OK
    && cnsEsm.O_CREAT === 256
    && c !== fs.constants && c !== crypto.constants && c !== os.constants && c !== zlib.constants
    && typeof c === 'object' && c !== null;
});

runCheck('fs_constants_partition_43', () => {
  const fk = Object.keys(fs.constants);
  const fOk = fk.filter(k => k.endsWith('_OK') && k.length === 4).length;
  const fO = fk.filter(k => k.startsWith('O_')).length;
  const fCp = fk.filter(k => k.startsWith('COPYFILE_')).length;
  const fUv = fk.filter(k => k.startsWith('UV_')).length;
  const fS = fk.filter(k => k.startsWith('S_')).length;
  return fk.length === 43 && fOk === 4 && fO === 10 && fCp === 3 && fUv === 18 && fS === 8
    && (fOk + fO + fCp + fUv + fS) === 43;
});

runCheck('fs_s_keys_exact_no_posix_bits', () => {
  const sKeys = Object.keys(fs.constants).filter(k => k.startsWith('S_')).sort().join(',');
  return sKeys === 'S_IFCHR,S_IFDIR,S_IFIFO,S_IFLNK,S_IFMT,S_IFREG,S_IRUSR,S_IWUSR'
    && !('S_IFSOCK' in fs.constants)
    && !('S_IXUSR' in fs.constants)
    && fs.constants.S_IXUSR === undefined
    && fs.constants.S_IFREG !== undefined;
});

runCheck('fs_all_43_in_aggregate_equal', () => {
  const fk = Object.keys(fs.constants);
  const missing = fk.filter(k => !(k in c)).length;
  const diffs = fk.filter(k => c[k] !== fs.constants[k]).length;
  return missing === 0 && diffs === 0 && fk.length === 43 && c.F_OK === fs.constants.F_OK;
});

runCheck('open_and_access_flags_exact_hex', () => {
  const exp = {
    F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4,
    O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_APPEND: 8,
    O_CREAT: 256, O_TRUNC: 512, O_EXCL: 1024,
    O_DIRECT: 33554432, O_DSYNC: 67108864, O_SYNC: 134217728,
  };
  for (const [k, v] of Object.entries(exp)) {
    if (c[k] !== v || fs.constants[k] !== v) return false;
  }
  return (c.O_CREAT | c.O_WRONLY | c.O_TRUNC) === 769
    && (0x100).toString(16) === '100' && (256).toString(16) === '100'
    && c.O_DIRECT.toString(16) === '2000000' && c.O_SYNC.toString(16) === '8000000'
    && c.O_DSYNC.toString(16) === '4000000';
});

runCheck('copyfile_and_uv_fs_exact', () => {
  const fc = fs.constants;
  const uvKeys = Object.keys(fc).filter(k => k.startsWith('UV_'));
  const grpO = uvKeys.filter(k => k.startsWith('UV_FS_O_')).length;
  const grpCp = uvKeys.filter(k => k.startsWith('UV_FS_COPYFILE_')).length;
  const grpSym = uvKeys.filter(k => k.startsWith('UV_FS_SYMLINK_')).length;
  const grpDent = uvKeys.filter(k => k.startsWith('UV_DIRENT_')).length;
  return fc.COPYFILE_EXCL === 1 && fc.COPYFILE_FICLONE === 2 && fc.COPYFILE_FICLONE_FORCE === 4
    && fc.UV_FS_COPYFILE_EXCL === 1 && fc.UV_FS_COPYFILE_FICLONE === 2 && fc.UV_FS_COPYFILE_FICLONE_FORCE === 4
    && fc.UV_FS_O_RANDOM === 16 && fc.UV_FS_O_SEQUENTIAL === 32 && fc.UV_FS_O_TEMPORARY === 64
    && fc.UV_FS_O_SHORT_LIVED === 4096 && fc.UV_FS_O_FILEMAP === 536870912
    && fc.UV_FS_SYMLINK_DIR === 1 && fc.UV_FS_SYMLINK_JUNCTION === 2
    && grpO === 5 && grpCp === 3 && grpSym === 2 && grpDent === 8 && uvKeys.length === 18;
});

runCheck('os_errno_134_and_win_values', () => {
  const oc = os.constants;
  const top = Object.keys(oc).sort().join(',');
  const en = oc.errno;
  const ek = Object.keys(en);
  const inC = ek.filter(k => k in c).length;
  const diffs = ek.filter(k => c[k] !== en[k]).length;
  const posAll = ek.every(k => typeof en[k] === 'number' && en[k] > 0);
  return top === 'UV_UDP_REUSEADDR,dlopen,errno,priority,signals'
    && oc.UV_UDP_REUSEADDR === 4
    && ek.length === 134 && inC === 134 && diffs === 0 && posAll
    && en.EACCES === 13 && en.EAGAIN === 11 && en.EWOULDBLOCK === 140
    && en.EAGAIN !== en.EWOULDBLOCK
    && en.ENOENT === 2 && en.EPERM === 1 && en.EEXIST === 17 && en.EINVAL === 22
    && en.EISDIR === 21 && en.ENOTDIR === 20 && en.EBUSY === 16;
});

runCheck('os_signals_priority_dlopen_exact', () => {
  const oc = os.constants;
  const sigKeys = Object.keys(oc.signals).sort();
  const pr = oc.priority;
  return sigKeys.length === 11
    && oc.signals.SIGABRT === 22 && oc.signals.SIGBREAK === 21 && oc.signals.SIGFPE === 8
    && oc.signals.SIGHUP === 1 && oc.signals.SIGILL === 4 && oc.signals.SIGINT === 2
    && oc.signals.SIGKILL === 9 && oc.signals.SIGQUIT === 3 && oc.signals.SIGSEGV === 11
    && oc.signals.SIGTERM === 15 && oc.signals.SIGWINCH === 28
    && Object.keys(pr).length === 6
    && pr.PRIORITY_ABOVE_NORMAL === -7 && pr.PRIORITY_BELOW_NORMAL === 10
    && pr.PRIORITY_HIGH === -14 && pr.PRIORITY_HIGHEST === -20
    && pr.PRIORITY_LOW === 19 && pr.PRIORITY_NORMAL === 0
    && Object.keys(oc.dlopen).length === 0;
});

runCheck('zlib_constants_171_and_overlap', () => {
  const zc = zlib.constants;
  const zk = Object.keys(zc);
  const nz = zk.filter(k => k.startsWith('Z_')).length;
  const nb = zk.filter(k => k.startsWith('BROTLI_')).length;
  const nzstd = zk.filter(k => k.startsWith('ZSTD_')).length;
  const rest = zk.filter(k => !k.startsWith('Z_') && !k.startsWith('BROTLI_') && !k.startsWith('ZSTD_')).sort().join(',');
  return zk.length === 171 && nz === 36 && nb === 64 && nzstd === 63
    && rest === 'DEFLATE,DEFLATERAW,GUNZIP,GZIP,INFLATE,INFLATERAW,UNZIP,ZLIB_VERNUM'
    && zc.ZLIB_VERNUM === 4897 && zc.ZLIB_VERNUM.toString(16) === '1321'
    && !('ZLIB_VERSION' in zc)
    && zc.Z_OK === 0 && zc.Z_STREAM_END === 1 && zc.Z_STREAM_ERROR === -2 && zc.Z_BUF_ERROR === -5
    && zc.Z_DEFAULT_COMPRESSION === -1 && zc.Z_FINISH === 4 && zc.Z_SYNC_FLUSH === 2 && zc.Z_FULL_FLUSH === 3
    && zc.Z_OK === zc.Z_NO_COMPRESSION && zc.Z_OK === zc.Z_DEFAULT_STRATEGY
    && zc.Z_STREAM_END === zc.Z_FILTERED && zc.Z_FINISH === zc.Z_FIXED
    && zc.Z_FULL_FLUSH === zc.Z_RLE && zc.Z_HUFFMAN_ONLY === 2;
});

runCheck('crypto_constants_57_naming_values', () => {
  const cc = crypto.constants;
  const ck = Object.keys(cc);
  const nSsl = ck.filter(k => k.startsWith('SSL_OP_')).length;
  return ck.length === 57 && nSsl === 23
    && cc.RSA_PKCS1_PADDING === 1 && cc.RSA_PKCS1_OAEP_PADDING === 4 && cc.RSA_PKCS1_PSS_PADDING === 6
    && cc.RSA_PSS_SALTLEN_AUTO === -2 && cc.RSA_PSS_SALTLEN_DIGEST === -1 && cc.RSA_PSS_SALTLEN_MAX_SIGN === -2
    && cc.RSA_PSS_SALTLEN_AUTO === cc.RSA_PSS_SALTLEN_MAX_SIGN
    && cc.SSL_OP_NO_SSLv3 === 33554432 && cc.SSL_OP_NO_TLSv1_3 === 536870912 && cc.SSL_OP_NO_COMPRESSION === 131072
    && !('RSA_PSS_PADDING' in cc) && cc.RSA_PSS_PADDING === undefined
    && !('SSL_OP_NO_SSLV3' in cc) && cc.SSL_OP_NO_SSLV3 === undefined
    && ('SSL_OP_NO_SSLv3' in cc)
    && c.RSA_PKCS1_PSS_PADDING === cc.RSA_PKCS1_PSS_PADDING;
});

assert.equal(Object.keys(checks).length, 10);
const failed = Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k);
if (failed.length > 0) {
  process.stderr.write('CHECK_FAILED: ' + failed.join(',') + '\n' + errs.join('\n').slice(0, 2000) + '\n');
  process.exit(1);
}
process.stdout.write(Object.keys(checks).map(k => k + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_cjs_esm_identity_refs=true
fs_constants_partition_43=true
fs_s_keys_exact_no_posix_bits=true
fs_all_43_in_aggregate_equal=true
open_and_access_flags_exact_hex=true
copyfile_and_uv_fs_exact=true
os_errno_134_and_win_values=true
os_signals_priority_dlopen_exact=true
zlib_constants_171_and_overlap=true
crypto_constants_57_naming_values=true
```

![Node constants 冻结合并快照与 Windows fs 标志位陷阱实测 终端实测输出截图](/images/node-constants-legacy-frozen-win32-fs-flags-output.png)

基础输出前两行讲清聚合模块形态与 `fs` 键空间划分。`module_cjs_esm_identity_refs=true` 验证 `require('constants')` 与 `require('node:constants')` 严格同一引用、`cnsEsm.default` 也与它相等、`cnsEsm.F_OK` 等于 `0`，同时它与 `fs.constants`、`crypto.constants`、`os.constants`、`zlib.constants` 四个对象引用**全不相等**——印证源码里 `ObjectAssign` 浅拷贝进新对象再 `ObjectFreeze` 的机制。`fs_constants_partition_43=true` 把 `Object.keys(fs.constants)` 精确拆成 4 个权限键（`_OK` 后缀长度 4）、10 个 `O_`、3 个 `COPYFILE_`、18 个 `UV_` 和 8 个 `S_`，合计 `4+10+3+18+8` 等于 `43`，前缀互斥且总和等于总数说明划分完备无遗漏。

第三至第六行核对 `fs.constants` 的值与超集关系。`fs_s_keys_exact_no_posix_bits=true` 验证 8 个 `S_` 键排序后精确为 `S_IFCHR,S_IFDIR,S_IFIFO,S_IFLNK,S_IFMT,S_IFREG,S_IRUSR,S_IWUSR`，而 `S_IFSOCK` 与 `S_IXUSR` 都不存在（读取得 `undefined`）——Windows 没有 POSIX 套接字类型与执行位宏。`fs_all_43_in_aggregate_equal=true` 验证这 43 键**全部**在聚合 `c` 中（缺失 0）且值全等（差异 0）；这里刻意不断言 `c` 的总键数或差值（207 会随 250/251 快照变成 208），只断言与快照无关的恒等关系。`open_and_access_flags_exact_hex=true` 核对 `F_OK` 0、`X_OK` 1、`W_OK` 2、`R_OK` 4、`O_RDONLY` 0、`O_WRONLY` 1、`O_RDWR` 2、`O_APPEND` 8、`O_CREAT` 256（hex `100`）、`O_TRUNC` 512、`O_EXCL` 1024 与 `O_DIRECT` 33554432（`2000000`）、`O_DSYNC` 67108864（`4000000`）、`O_SYNC` 134217728（`8000000`）在两处完全一致，按位或组合 `O_CREAT`、写、截断得十进制 `769`。`copyfile_and_uv_fs_exact=true` 核对 `COPYFILE_*` 三个值 `1`、`2`、`4` 及同名 `UV_FS_COPYFILE_*`、`UV_FS_O_RANDOM` 16、`SEQUENTIAL` 32、`TEMPORARY` 64、`SHORT_LIVED` 4096、`FILEMAP` 536870912、符号链接 `1`/`2`，并确认 18 个 `UV_` 精确由 5 个 `UV_FS_O_`、3 个 `COPYFILE`、2 个 `SYMLINK`、8 个 `DIRENT` 组成。

第七、八两行检查 `os.constants` 三个子空间与顶层结构。`os_errno_134_and_win_values=true` 验证顶层键排序后精确为 `UV_UDP_REUSEADDR,dlopen,errno,priority,signals`、`UV_UDP_REUSEADDR` 为 `4`；`errno` 共 `134` 键、全在 `c` 中同值且全为正数，`EACCES` 13、`EAGAIN` 11、`EWOULDBLOCK` 140（断言二者不等）、`ENOENT` 2、`EPERM` 1、`EEXIST` 17、`EINVAL` 22、`EISDIR` 21、`ENOTDIR` 20、`EBUSY` 16 全部为 CRT 正码。`os_signals_priority_dlopen_exact=true` 核对 `signals` 11 键含 Windows 特有 `SIGBREAK` 21 与 `SIGWINCH` 28、`SIGINT` 2、`SIGTERM` 15 等值；`priority` 6 键中 `PRIORITY_HIGHEST` 为 `-20`、`HIGH` 为 `-14`、`ABOVE_NORMAL` 为 `-7`（负值代表高优先级），`NORMAL` 为 `0`、下方为 `10` 和 `19`；`dlopen` 键数为 `0`（Windows 无 `RTLD_*`）。

最后两行对比 `zlib` 与 `crypto` 常量表。`zlib_constants_171_and_overlap=true` 验证 `zlib.constants` 共 `171` 键：`Z_` 36、`BROTLI_` 64、`ZSTD_` 63 加其余 8 键（精确名单 `DEFLATE,DEFLATERAW,GUNZIP,GZIP,INFLATE,INFLATERAW,UNZIP,ZLIB_VERNUM`），`ZLIB_VERNUM` 为 `4897`（hex `1321`）且无 `ZLIB_VERSION` 键；同时核对 `Z_OK` 0、`Z_STREAM_END` 1、`Z_STREAM_ERROR` -2、`Z_BUF_ERROR` -5、`Z_DEFAULT_COMPRESSION` -1、`Z_FINISH` 4、`Z_SYNC_FLUSH` 2、`Z_FULL_FLUSH` 3 以及跨域重数现象（`Z_OK` 与无压缩和默认策略同为 0、`Z_FINISH` 与 `Z_FIXED` 同为 4、`Z_HUFFMAN_ONLY` 与同步刷新同为 2）。`crypto_constants_57_naming_values=true` 验证 `crypto.constants` 共 `57` 键、`SSL_OP_` 前缀 `23` 个，精确值 RSA 填充 `1`/`4`/`6`、盐长 `AUTO` 与 `MAX_SIGN` 同为 `-2`（`DIGEST` 为 `-1`）、三个 SSL 开关 `33554432`、`536870912`、`131072`，并确认 `'RSA_PSS_PADDING'`（少写 PKCS1）与 `'SSL_OP_NO_SSLV3'`（大写 V）用 `in` 检测均为 `false`、读取为 `undefined`，而小写 v 的 `SSL_OP_NO_SSLv3` 存在且聚合 `c` 中 RSA-PSS 值与其相等。

## 常见报错与排查对照

下面这张排查表把 Node `constants` 家族在 Windows 上最容易出现的「静默得到 undefined」「布尔标志误判」与具体错误码混淆现象集中列出，方便在编码和评审时快速对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 主 `.mjs` 里键总数断言 250 或 251 偶发失败 | `constants` 冻结快照随 `crypto` 初始化先后变化，静态 ESM 链接顺序影响快照 | 不在主 `.mjs` 断言总数；需要验证顺序时用固定顺序的独立 `.cjs` 子进程测试 |
| `fs.constants.S_IXUSR` 或 `S_IFSOCK` 得到 `undefined` | Windows 没有 POSIX 完整权限位与套接字文件类型宏 | 不要引用这些键，跨平台权限逻辑改用条件判断或只依赖 Windows 已定义的 8 个 `S_` 键 |
| 遍历 `Object.keys(zlib)` 找不到 `Z_OK` 等常量 | 顶层 `zlib.Z_*` 属性被定义为不可枚举（`enumerable` 为假） | 改用 `zlib.constants` 或 `Object.getOwnPropertyNames(zlib)` 枚举顶层常量 |
| `padding` 传了 `undefined` 导致加密报错 | 误写不存在的 `RSA_PSS_PADDING` 而不是 `RSA_PKCS1_PSS_PADDING` | 核对 `crypto.constants` 真实键名，优先用 `in` 或显式常量引用检查拼写 |
| 大写 V 的 `SSL_OP_NO_SSLV3` 得到 `undefined` | OpenSSL 历史命名在 `SSLv3`、`TLSv1_3` 中使用小写字母 `v` | 改用精确拼写 `SSL_OP_NO_SSLv3`（值为 33554432） |
| 只读文件 `accessSync` 检查 `EACCES` 漏掉异常 | Windows 只读属性触发 `W_OK` 失败时错误码是 `EPERM` 而非 `EACCES` | 权限判断同时处理 `EPERM` 与 `EACCES`，跨平台分支按 `process.platform` 区分 |
| 向 `c.F_OK` 或新增键赋值抛 `TypeError` | ESM 严格模式下修改不可写属性，或向已冻结不可扩展对象加新键 | 不要修改内置常量对象；需要扩展时用展开语法创建自己的局部对象 |

## 属性描述符分层与 250 对 251 快照实证

进阶脚本聚焦三条深水区主线：一是把 6 个常量容器上的属性描述符、`isExtensible`、`isFrozen` 以及「改老键」「加新键」的实际行为放进 ESM 严格模式实测；二是把 `zlib` 顶层 `Z_*` 的不可枚举陷阱和 `fs.accessSync` 在只读、恢复、缺失、非法模式与组合模式下的表现逐项跑通。

三是在独立临时目录写两个按严格 `require` 顺序编写的 `.cjs` 子脚本，用 `execFileSync` 启动全新 Node 进程取回 JSON 解析结果，彻底消除主 `.mjs` 模块加载顺序对冻结快照的影响，并在结束后确认所有临时目录均已删除。

```javascript
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const c = require('constants');
const checks = {};
const errs = [];
const runCheck = (name, fn) => {
  try { checks[name] = fn() === true; } catch (e) { checks[name] = false; errs.push(name + ': ' + (e && e.stack ? e.stack : String(e))); }
};

const tryMutate = (fn) => {
  try { fn(); return 'NO_THROW'; } catch (e) { return e; }
};

const pairs = [
  ['c', c, 'F_OK', 0],
  ['fs', fs.constants, 'F_OK', 0],
  ['os', os.constants, 'UV_UDP_REUSEADDR', 4],
  ['osErrno', os.constants.errno, 'EACCES', 13],
  ['zlib', zlib.constants, 'Z_OK', 0],
  ['crypto', crypto.constants, 'RSA_PKCS1_PADDING', 1],
];

runCheck('six_descriptors_w0_c0_e1', () => pairs.every(([, obj, key]) => {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  return d && d.writable === false && d.configurable === false && d.enumerable === true
    && !('get' in d) && !('set' in d) && typeof d.value === 'number';
}));

runCheck('frozen_extensible_matrix_layered', () => {
  const cFrozen = Object.isFrozen(c) === true && Object.isExtensible(c) === false;
  const othersOpen = [fs.constants, os.constants, os.constants.errno, zlib.constants, crypto.constants]
    .every(o => Object.isFrozen(o) === false && Object.isExtensible(o) === true);
  return cFrozen && othersOpen && c !== fs.constants;
});

runCheck('mutate_existing_all_throw_keep_val', () => pairs.every(([, obj, key, orig]) => {
  const e = tryMutate(() => { obj[key] = orig + 1000; });
  return e instanceof TypeError && e.constructor.name === 'TypeError' && obj[key] === orig;
}));

runCheck('add_new_key_extensible_asymmetry', () => {
  const eAddC = tryMutate(() => { c.ZZ_NEWKEY_X = 777; });
  const cThrewRight = eAddC instanceof TypeError
    && eAddC.message === 'Cannot add property ZZ_NEWKEY_X, object is not extensible'
    && !('ZZ_NEWKEY_X' in c);
  const targets = [fs.constants, zlib.constants, os.constants.errno, os.constants];
  const othersOk = targets.every(obj => {
    const r = tryMutate(() => { obj.ZZ_NEWKEY_X = 777; });
    if (r !== 'NO_THROW' || obj.ZZ_NEWKEY_X !== 777) return false;
    const d = Object.getOwnPropertyDescriptor(obj, 'ZZ_NEWKEY_X');
    if (!d || d.configurable !== true || d.writable !== true) return false;
    const delOk = delete obj.ZZ_NEWKEY_X;
    return delOk === true && !('ZZ_NEWKEY_X' in obj);
  });
  return cThrewRight && othersOk && Object.isFrozen(c) && !Object.isFrozen(fs.constants);
});

runCheck('zlib_top_z_nonenumerable_36', () => {
  const ownZ = Object.getOwnPropertyNames(zlib).filter(k => k.startsWith('Z_')).length;
  const enumZ = Object.keys(zlib).filter(k => k.startsWith('Z_')).length;
  const d = Object.getOwnPropertyDescriptor(zlib, 'Z_OK');
  return ownZ === 36 && enumZ === 0
    && d && d.enumerable === false && d.writable === false && d.configurable === false
    && ('Z_OK' in zlib) && zlib.Z_OK === 0 && zlib.Z_OK === zlib.constants.Z_OK;
});

const tdAccess = fs.mkdtempSync(path.join(os.tmpdir(), 'node_acc_'));
let accessClean = false;
let resTxt, resCmd, resRo, resRe, resMiss, errMode99, mode7Ok, readonlyWCode;
try {
  const txtP = path.join(tdAccess, 'plain.txt');
  const cmdP = path.join(tdAccess, 'run.cmd');
  const missP = path.join(tdAccess, 'missing.zz');
  fs.writeFileSync(txtP, 'hello', 'utf8');
  fs.writeFileSync(cmdP, '@echo off\n', 'utf8');
  const probeM = (p, modes = [fs.constants.F_OK, fs.constants.R_OK, fs.constants.W_OK, fs.constants.X_OK]) => {
    const out = {};
    for (const m of modes) {
      try { fs.accessSync(p, m); out[m] = 'OK'; } catch (e) { out[m] = e.code; }
    }
    return out;
  };
  const labelOf = (o) => ['F_OK', 'R_OK', 'W_OK', 'X_OK'].map((l, idx) => l + ':' + o[[fs.constants.F_OK, fs.constants.R_OK, fs.constants.W_OK, fs.constants.X_OK][idx]]).join(',');

  const pTxt0 = probeM(txtP);
  const pCmd0 = probeM(cmdP);
  const okFlag = 'F_OK:OK,R_OK:OK,W_OK:OK,X_OK:OK';
  resTxt = (labelOf(pTxt0) === okFlag);
  resCmd = (labelOf(pCmd0) === okFlag);

  fs.chmodSync(txtP, 0o444);
  const pRo = probeM(txtP);
  resRo = (labelOf(pRo) === 'F_OK:OK,R_OK:OK,W_OK:EPERM,X_OK:OK');
  readonlyWCode = (pRo[fs.constants.W_OK] === 'EPERM' && pRo[fs.constants.W_OK] !== 'EACCES');

  fs.chmodSync(txtP, 0o666);
  const pRe = probeM(txtP);
  resRe = (labelOf(pRe) === okFlag);

  const pMiss = probeM(missP);
  resMiss = (labelOf(pMiss) === 'F_OK:ENOENT,R_OK:ENOENT,W_OK:ENOENT,X_OK:ENOENT');

  const e99 = tryMutate(() => fs.accessSync(txtP, 99));
  errMode99 = (e99 instanceof RangeError && e99.constructor.name === 'RangeError' && e99.code === 'ERR_OUT_OF_RANGE');

  mode7Ok = (probeM(txtP, [7, 6])[7] === 'OK' && probeM(txtP, [7, 6])[6] === 'OK');
} finally {
  try { fs.chmodSync(path.join(tdAccess, 'plain.txt'), 0o666); } catch {}
  fs.rmSync(tdAccess, { recursive: true, force: true });
  accessClean = !fs.existsSync(tdAccess);
}

runCheck('access_normal_xok_and_mode7_ok', () => resTxt && resCmd && mode7Ok);
runCheck('access_readonly_eperm_restore_clean', () => resRo && readonlyWCode && resRe && accessClean);
runCheck('access_missing_enoent_mode99_range', () => resMiss && errMode99);

let ordR1 = null, ordR2 = null, ordClean = false;
const tdOrd = fs.mkdtempSync(path.join(os.tmpdir(), 'node_ord_'));
try {
  const f1 = path.join(tdOrd, 'c_first.cjs');
  const f2 = path.join(tdOrd, 'crypto_first.cjs');
  const nl = String.fromCharCode(10);
  fs.writeFileSync(f1, [
    "const c = require('constants');",
    "const n0 = Object.keys(c).length;",
    "const has0 = 'defaultCipherList' in c;",
    "const crypto = require('crypto');",
    "const n1 = Object.keys(c).length;",
    "const has1 = 'defaultCipherList' in c;",
    "process.stdout.write(JSON.stringify({ n0, has0, n1, has1, ccHas: 'defaultCipherList' in crypto.constants, frozen: Object.isFrozen(c), nonNum: Object.keys(c).filter(k => typeof c[k] !== 'number').sort() }) + String.fromCharCode(10));",
  ].join(nl), 'utf8');
  fs.writeFileSync(f2, [
    "require('crypto');",
    "const c = require('constants');",
    "process.stdout.write(JSON.stringify({ n: Object.keys(c).length, hasDef: 'defaultCipherList' in c, nonNum: Object.keys(c).filter(k => typeof c[k] !== 'number').sort(), lens: [c.defaultCipherList.length, c.defaultCoreCipherList.length] }) + String.fromCharCode(10));",
  ].join(nl), 'utf8');
  const opts = { encoding: 'utf8', cwd: tdOrd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30000 };
  ordR1 = JSON.parse(execFileSync(process.execPath, [f1], opts).trim());
  ordR2 = JSON.parse(execFileSync(process.execPath, [f2], opts).trim());
} finally {
  fs.rmSync(tdOrd, { recursive: true, force: true });
  ordClean = !fs.existsSync(tdOrd);
}

runCheck('order_constants_first_250_no_def', () => ordR1 !== null
  && ordR1.n0 === 250 && ordR1.has0 === false
  && ordR1.n1 === 250 && ordR1.has1 === false
  && ordR1.ccHas === true && ordR1.frozen === true
  && JSON.stringify(ordR1.nonNum) === '["defaultCoreCipherList"]');

runCheck('order_crypto_first_251_has_def', () => ordR2 !== null
  && ordR2.n === 251 && ordR2.hasDef === true
  && JSON.stringify(ordR2.nonNum) === '["defaultCipherList","defaultCoreCipherList"]'
  && Array.isArray(ordR2.lens) && ordR2.lens.length === 2 && ordR2.lens[0] === 416 && ordR2.lens[1] === 416
  && ordClean);

assert.equal(Object.keys(checks).length, 10);
const failed = Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k);
if (failed.length > 0) {
  process.stderr.write('CHECK_FAILED: ' + failed.join(',') + '\n' + errs.join('\n').slice(0, 2000) + '\n');
  process.exit(1);
}
process.stdout.write(Object.keys(checks).map(k => k + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
six_descriptors_w0_c0_e1=true
frozen_extensible_matrix_layered=true
mutate_existing_all_throw_keep_val=true
add_new_key_extensible_asymmetry=true
zlib_top_z_nonenumerable_36=true
access_normal_xok_and_mode7_ok=true
access_readonly_eperm_restore_clean=true
access_missing_enoent_mode99_range=true
order_constants_first_250_no_def=true
order_crypto_first_251_has_def=true
```

前四行把「只读常量」拆成属性描述符与容器可扩展性两层。`six_descriptors_w0_c0_e1=true` 检查六个代表键（跨 `c`、`fs`、`os`、`errno`、`zlib`、`crypto`）的 `Object.getOwnPropertyDescriptor` 全部是 data descriptor：`writable` 和 `configurable` 均为 `false`、`enumerable` 为 `true`，无 getter/setter。`frozen_extensible_matrix_layered=true` 对比容器层面：仅聚合 `c` 是 `isFrozen` 真、`isExtensible` 假，其余五个对象（含 `os.constants` 和 `errno` 本身）全部 `isFrozen` 假、`isExtensible` 真。`mutate_existing_all_throw_keep_val=true` 在 ESM 严格模式下对六个既有键赋值全抛 `TypeError` 且原值不变（仍依次为 0、0、4、13、0、1）——改老键看的是属性 `writable` 标志。`add_new_key_extensible_asymmetry=true` 验证加新键的分叉：给 `c` 加 `ZZ_NEWKEY_X` 抛 `TypeError` 且消息精确为 `Cannot add property ZZ_NEWKEY_X, object is not extensible`；给 `fs.constants`、`zlib.constants`、`os.constants.errno`、`os.constants` 加则成功得 `777`，新属性默认可写可配置，`delete` 返回 `true` 且键消失，`fs.constants` 的 `isFrozen` 依旧为假。这正是规范中 `isFrozen`（不可扩展 + 全部属性不可配置且数据属性不可写）与「属性只读」的本质区别。

第五行揭示 `zlib` 顶层常量的不可枚举属性。`zlib_top_z_nonenumerable_36=true` 验证 `Object.getOwnPropertyNames(zlib)` 中 `Z_` 前缀键为 `36` 个，而 `Object.keys(zlib)` 中的 `Z_` 键为 **`0` 个**！`Z_OK` 的描述符三项 `enumerable`、`writable`、`configurable` 全为 `false`，但 `'Z_OK' in zlib` 为真、`zlib.Z_OK` 为 `0` 且等于 `zlib.constants.Z_OK`。因此遍历 zlib 常量必须走 `zlib.constants` 或 `getOwnPropertyNames`，用 `Object.keys(zlib)` 永远一无所获。

第六至第八行是 `fs.accessSync` 的 Windows 实测矩阵（清理前先恢复 `0o666`）。`access_normal_xok_and_mode7_ok=true` 验证 `plain.txt` 与 `run.cmd` 四种模式全 `OK`（`.txt` 的 `X_OK` 也过），合并数值模式 `7`（三位权限位全要）与 `6`（读写）也都放行。`access_readonly_eperm_restore_clean=true` 确认 `chmod` 为 `0o444` 后 `F_OK`、`R_OK`、`X_OK` 仍 `OK`，只有 `W_OK` 失败且错误码精确为 **`EPERM`**（不等于 `EACCES`），恢复 `0o666` 后全部回到 `OK` 且临时目录 `existsSync` 为 `false`。`access_missing_enoent_mode99_range=true` 验证不存在路径四种模式全部报 `ENOENT`（错误码字符串），而模式数字 `99` 抛 `RangeError`（`constructor.name` 同为 `RangeError`）且 `.code` 为 `ERR_OUT_OF_RANGE`（补充探针中 `-1`、`8` 也越界同报此码）。

最后两行用固定顺序 `.cjs` 子进程实证快照。`order_constants_first_250_no_def=true` 中 `c_first.cjs` 先 `require('constants')`：统计键数 `n0` 为 **`250`**、`has0`（是否含 `defaultCipherList`）为 `false`；随后 `require('crypto')` 后再测 `n1` **仍为 `250`**、`has1` 仍为 `false`，而 `crypto.constants` 里含该键（`ccHas` 为真）、`c` 已冻结且非数值键只有 `defaultCoreCipherList`。`order_crypto_first_251_has_def=true` 中 `crypto_first.cjs` 先 `require('crypto')`：总键数 `n` 为 **`251`**、`hasDef` 为 `true`，非数值键数组排序后依次为 `defaultCipherList` 与 `defaultCoreCipherList` 两个键，`lens` 精确为 `[416, 416]`（两个字符串长度都是 416）。两个结果结合 `ordClean`（顺序测试临时目录已清理）证明：`constants` 只冻结加载那一瞬间的快照，crypto 后补的键不会追加；生产代码若需密码套件相关字符串或常量，直接从 `crypto` 模块获取，比依赖遗留聚合模块的加载时序可靠得多。

## 注意事项与适用边界

- 不要在主 `.mjs` 文件里硬断言聚合 `constants` 的总键数或它比 `fs.constants` 多出的键数；总数随 crypto 初始化先后呈 250 或 251 快照。
- `fs.constants` 等对象改老键抛 `TypeError` 但 `isFrozen` 为 `false` 且能加新键；切勿污染共享对象，扩展请用展开语法复制。
- Windows 上 `EAGAIN` 为 11 而 `EWOULDBLOCK` 为 140，只读文件 `accessSync` 写检查报 `EPERM` 而非 `EACCES`，`.txt` 的 `X_OK` 也放行。
- 常量名须精确拼写：RSA-PSS 用 `RSA_PKCS1_PSS_PADDING`，禁 SSLv3 用小写 v 的 `SSL_OP_NO_SSLv3`；`Object.keys(zlib)` 看不到 `Z_*`。

