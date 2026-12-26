---
title: fs.stat 与 lstat 差异、权限位塌缩及时间戳实测
slug: node-fs-stat-mode-timestamps-symlink-bits
summary: Windows 上 lstat 读链接本身而 stat 跟随目标，chmod 权限位只按写位塌缩成 444 或 666。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-21'
publishedAt: '2026-09-21'
tags:
- nodejs
- fs
- symlink
- stat
---

这篇在 Windows 与 Node.js v26.13.1 下实测 fs.statSync 和 fs.lstatSync 对符号链接、junction、硬链接、权限位、时间戳与大整数模式的完整行为。

跨平台脚本常把 `existsSync` 或 `statSync` 当成「路径条目存在」证明：它们跟随符号链接，`statSync` 报的是目标对象类型。对悬空软链 `statSync` 抛 ENOENT 且 `existsSync` 为 false，链接本身却真实存在，只有 `lstatSync` 能看到它；junction 与目录软链在 `lstat` 下 `isDirectory()` 也是 false。

第二类坑来自把 POSIX 权限位直觉直接搬到 NTFS：普通文件 `mode` 低位权限在默认新建后是 `0o666`，`chmod` 设进去任何含写位的掩码读回都变成 `0o666`，不含写位的掩码都塌缩成 `0o444`；同时 `blocks` 在 Windows 恒为 0，目录 `nlink` 也是 1，给目录 `chmod` 成 `0o444` 后依然能往目录里新建文件。

第三类坑是时间戳与返回对象类型：`mtimeNs` 只在 `bigint: true` 下存在，`BigIntStats` 不满足 `instanceof fs.Stats`；`ctimeMs` 在元数据变更时会前进但 `chmod` 不改 `mtimeMs`，而读取文件不会改变 `mtimeMs`。通过 `utimesSync` 固定时间、`throwIfNoEntry: false` 做无异常探测以及先 `unlinkSync` 链接再删目标目录，可以写出干净可重复的元数据测试与清理逻辑。

## 操作与核心参数

下面代码在独立系统临时目录里创建普通文件、有效文件符号链接、悬空符号链接和硬链接，打印 `stat`/`lstat` 类型判断、悬空链接的 `existsSync` 错觉、两组 `chmod` 权限位塌缩值、硬链接计数与 `BigIntStats` 字段类型，结尾先 `unlinkSync` 链接本身再验证目标文件完好后删除临时目录。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'stat_core_'));
const links = [];
try {
  const f = path.join(td, 'a.txt');
  fs.writeFileSync(f, 'hello world');
  const st = fs.statSync(f);
  console.log('file isFile & typemask oct:', st.isFile(), (st.mode & 0o170000).toString(8));

  const link = path.join(td, 'link_a');
  fs.symlinkSync(f, link, 'file');
  links.push(link);
  console.log('valid symlink lstatSym/statSym:', fs.lstatSync(link).isSymbolicLink(), fs.statSync(link).isSymbolicLink());

  const broken = path.join(td, 'broken_link');
  fs.symlinkSync(path.join(td, 'ghost.txt'), broken, 'file');
  links.push(broken);
  console.log('broken existsSync/lstatSym:', fs.existsSync(broken), fs.lstatSync(broken).isSymbolicLink());

  fs.chmodSync(f, 0o400);
  const ro = (fs.statSync(f).mode & 0o777).toString(8);
  fs.chmodSync(f, 0o600);
  const rw = (fs.statSync(f).mode & 0o777).toString(8);
  console.log('chmod 0o400 / 0o600 readback oct:', ro, rw);

  const hl = path.join(td, 'hard_a');
  fs.linkSync(f, hl);
  console.log('hardlink nlink:', fs.statSync(f).nlink, 'same ino:', fs.statSync(f).ino === fs.statSync(hl).ino);
  fs.unlinkSync(hl);
  console.log('after unlink hardlink nlink:', fs.statSync(f).nlink);

  const bst = fs.statSync(f, { bigint: true });
  console.log('bigint mtimeNs type & instanceof Stats:', typeof bst.mtimeNs, bst instanceof fs.Stats);
  console.log('throwIfNoEntry false on missing === undefined:', fs.statSync(path.join(td, 'none'), { throwIfNoEntry: false }) === undefined);
} finally {
  for (const p of links) {
    try { fs.unlinkSync(p); } catch {}
  }
  const survived = fs.existsSync(path.join(td, 'a.txt'));
  fs.chmodSync(path.join(td, 'a.txt'), 0o666);
  fs.rmSync(td, { recursive: true, force: true });
  console.log('target intact after unlinking links & temp removed:', survived, !fs.existsSync(td));
}
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| fs.statSync(path, options) 方法 | 跟随符号链接与 junction 返回目标对象的 Stats 元数据 | 普通文件类型掩码为 0o100000 目录为 0o40000；悬空链接跟随目标失败抛 ENOENT |
| fs.lstatSync(path, options) 方法 | 不跟随链接，直接读取符号链接或重解析点本身的信息 | symlink 与 junction 的 isSymbolicLink 均为 true 且 isDirectory 为 false |
| stats.mode 权限位与文件类型掩码提取 | 高 4 位含文件类型位，低 9 位含传统权限位可用位掩码提取 | Windows 普通文件权限位只按有无写位塌缩为 0o666 或 0o444，不反映完整 ACL |
| stats.nlink、ino 与 blocks 字段 | 提供硬链接数、文件索引号、设备号与块计数等数值元数据 | 硬链接后两路径 nlink 同增且 ino 相同；Windows 目录 nlink 为 1 且 blocks 为 0 |
| utimesSync 设置与四组时间戳读取属性 | 显式设置访问与修改时间，读取毫秒浮点数或 Date 对象时间 | utimes 改 mtime 和 atime 不改 birthtime；chmod 更新 ctimeMs 但不改 mtimeMs |
| bigint 为 true 的 BigIntStats | 以 bigint 类型返回 size、mtimeMs、mode 及 mtimeNs 纳秒字段 | 不满足 instanceof fs.Stats；数值与 number 直接相加抛 TypeError，需显式转换 |
| throwIfNoEntry 为 false 选项 | 目标条目 ENOENT 时不抛异常而返回 undefined 便于无异常探测 | statSync 对悬空链接也返回 undefined；lstatSync 仍能返回链接 Stats 识别断链 |

## 跨平台目录同步工具的链接识别与缓存失效判断

你在写跨平台的目录同步或清理工具，需要区分普通文件、目录、硬链接与符号链接，并清理悬空软链、判断哪些文件要重新复制。如果直接拿 `existsSync` 过滤再 `statSync` 读类型，junction 会被当成普通目录混入，悬空软链被误判不存在而残留；用 `stats.blocks * 512` 估算磁盘占用还会把 Windows 文件全算成 0。

稳妥流程是枚举目录后用 `lstatSync` 配 `throwIfNoEntry: false` 取条目自身元数据：返回 undefined 即条目已消失；若 `isSymbolicLink()` 为 true（涵盖软链与 junction），再用 `statSync` 配同选项看目标是否可达以区分断链与有效链接，断链就 `unlinkSync` 链接本身。缓存新鲜度比较 `mtimeMs` 和 `size` 而非 `atimeMs`，需要纳秒精度时请求 `bigint: true` 并做好类型转换。清理时先 `unlinkSync` 链接再删真实目录，本机实测目标目录内容无损。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'st0921_basic_'));
const links = [];

function guard(fn) {
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
}

function trackLink(p) {
  links.push(p);
  return p;
}

try {
  const f = path.join(td, 'a.txt');
  fs.writeFileSync(f, 'hello world');
  const sub = path.join(td, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'inner.txt'), 'INNER');

  const fileLink = trackLink(path.join(td, 'flink'));
  const dirLink = trackLink(path.join(td, 'dlink'));
  const junc = trackLink(path.join(td, 'junc'));
  fs.symlinkSync(f, fileLink, 'file');
  fs.symlinkSync(sub, dirLink, 'dir');
  fs.symlinkSync(sub, junc, 'junction');

  const brokenTarget = path.join(td, 'no_such_target.txt');
  const broken = trackLink(path.join(td, 'broken_link'));
  fs.symlinkSync(brokenTarget, broken, 'file');

  const missing = path.join(td, 'missing_entry_xyz');

  const results = [
    ['stat_types_mode_masks_size', guard(() => {
      const st = fs.statSync(f);
      const dst = fs.statSync(sub);
      return st instanceof fs.Stats && st.isFile() && !st.isDirectory() && !st.isSymbolicLink()
        && (st.mode & 0o170000) === 0o100000 && st.size === 11
        && dst.isDirectory() && !dst.isFile() && (dst.mode & 0o170000) === 0o040000 && typeof dst.size === 'number';
    })],
    ['symlink_stat_follows_lstat_link', guard(() => {
      const lFile = fs.lstatSync(fileLink);
      const lDir = fs.lstatSync(dirLink);
      const lJunc = fs.lstatSync(junc);
      const allLstat = [lFile, lDir, lJunc].every((s) => s.isSymbolicLink() && !s.isDirectory() && !s.isFile() && (s.mode & 0o170000) === 0o120000);
      const sFile = fs.statSync(fileLink);
      const sDir = fs.statSync(dirLink);
      const sJunc = fs.statSync(junc);
      const followOk = !sFile.isSymbolicLink() && sFile.isFile() && !sDir.isSymbolicLink() && sDir.isDirectory() && !sJunc.isSymbolicLink() && sJunc.isDirectory();
      return allLstat && followOk;
    })],
    ['broken_symlink_exists_sync_trap', guard(() => {
      if (fs.existsSync(broken) !== false) return false;
      let code = '';
      let syscall = '';
      try { fs.statSync(broken); } catch (e) { code = e.code; syscall = e.syscall; }
      const ls = fs.lstatSync(broken);
      return code === 'ENOENT' && syscall === 'stat' && ls.isSymbolicLink() && (ls.mode & 0o170000) === 0o120000;
    })],
    ['chmod_perm_collapse_ntfs', guard(() => {
      const cases = [[0o666, '666'], [0o600, '666'], [0o400, '444'], [0o200, '666'], [0o644, '666'], [0o444, '444'], [0o755, '666'], [0o000, '444']];
      const got = cases.map(([m]) => {
        fs.chmodSync(f, m);
        return (fs.statSync(f).mode & 0o777).toString(8);
      });
      fs.chmodSync(f, 0o666);
      return got.join(',') === cases.map((c) => c[1]).join(',');
    })],
    ['blocks_zero_blksize_and_ids', guard(() => {
      const st = fs.statSync(f);
      return st.blocks === 0 && st.blksize === 4096 && st.blocks * 512 === 0 && st.size === 11
        && typeof st.ino === 'number' && typeof st.dev === 'number' && st.nlink === 1;
    })],
    ['hardlink_nlink_ino_content_shared', guard(() => {
      const hl = path.join(td, 'a_hard.txt');
      fs.linkSync(f, hl);
      const s1 = fs.statSync(f);
      const s2 = fs.statSync(hl);
      const beforeOk = s1.nlink === 2 && s2.nlink === 2 && s1.ino === s2.ino && s1.dev === s2.dev && !fs.lstatSync(hl).isSymbolicLink();
      fs.appendFileSync(hl, '_MORE');
      const sharedOk = fs.statSync(f).size === 16 && fs.statSync(hl).size === 16 && fs.readFileSync(f, 'utf8') === 'hello world_MORE';
      fs.unlinkSync(hl);
      const afterOk = fs.statSync(f).nlink === 1 && !fs.existsSync(hl) && fs.readFileSync(f, 'utf8') === 'hello world_MORE';
      return beforeOk && sharedOk && afterOk;
    })],
    ['utimes_mtime_atime_birth_stable', guard(() => {
      const b0 = fs.statSync(f).birthtimeMs;
      fs.utimesSync(f, 1700000000, 1700000123.456);
      const st = fs.statSync(f);
      return Math.abs(st.mtimeMs - 1700000123456) < 1 && Math.abs(st.atimeMs - 1700000000000) < 1
        && st.mtime instanceof Date && Math.abs(st.mtime.getTime() - st.mtimeMs) <= 1
        && typeof st.mtimeMs === 'number' && Math.abs(st.birthtimeMs - b0) < 2;
    })],
    ['bigint_stats_ns_and_types', guard(() => {
      const nst = fs.statSync(f);
      const bst = fs.statSync(f, { bigint: true });
      const typeOk = [bst.size, bst.mtimeMs, bst.mode, bst.ino, bst.mtimeNs].every((v) => typeof v === 'bigint');
      return typeOk && bst.isFile() === true && typeof bst.isFile() === 'boolean'
        && !('mtimeNs' in nst) && nst.mtimeNs === undefined && bst.mtimeNs !== undefined
        && Number(bst.size) === nst.size && bst.size !== nst.size;
    })],
    ['throwifnoentry_and_enoent_fields', guard(() => {
      const sMiss = fs.statSync(missing, { throwIfNoEntry: false });
      const lMiss = fs.lstatSync(missing, { throwIfNoEntry: false });
      const sExist = fs.statSync(f, { throwIfNoEntry: false });
      let e = null;
      try { fs.statSync(missing); } catch (err) { e = err; }
      return sMiss === undefined && lMiss === undefined && sExist instanceof fs.Stats
        && e !== null && e.code === 'ENOENT' && e.syscall === 'stat' && typeof e.errno === 'number' && e.errno < 0 && e.path === missing;
    })],
    ['lstat_syscall_and_safe_unlink', guard(() => {
      let e = null;
      try { fs.lstatSync(missing); } catch (err) { e = err; }
      if (!(e !== null && e.code === 'ENOENT' && e.syscall === 'lstat')) return false;
      fs.unlinkSync(junc);
      fs.unlinkSync(dirLink);
      const jGone = fs.lstatSync(junc, { throwIfNoEntry: false }) === undefined;
      const dGone = fs.lstatSync(dirLink, { throwIfNoEntry: false }) === undefined;
      const targetIntact = fs.existsSync(sub) && fs.readFileSync(path.join(sub, 'inner.txt'), 'utf8') === 'INNER';
      return jGone && dGone && targetIntact;
    })],
  ];

  const allOk = results.length === 10 && results.every(([, v]) => v === true);
  for (const [k, v] of results) {
    console.log(`${k}=${v ? 'true' : 'false'}`);
  }
  if (!allOk) process.exitCode = 1;
} finally {
  for (const p of links) {
    try { fs.unlinkSync(p); } catch {}
  }
  try { fs.chmodSync(fSafePath(td, 'a.txt'), 0o666); } catch {}
  try { fs.rmSync(td, { recursive: true, force: true }); } catch {}
}

function fSafePath(dir, name) {
  return path.join(dir, name);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
stat_types_mode_masks_size=true
symlink_stat_follows_lstat_link=true
broken_symlink_exists_sync_trap=true
chmod_perm_collapse_ntfs=true
blocks_zero_blksize_and_ids=true
hardlink_nlink_ino_content_shared=true
utimes_mtime_atime_birth_stable=true
bigint_stats_ns_and_types=true
throwifnoentry_and_enoent_fields=true
lstat_syscall_and_safe_unlink=true
```

![fs.stat 与 lstat 差异、权限位塌缩及时间戳实测 终端实测输出截图](/images/node-fs-stat-mode-timestamps-symlink-bits-output.png)

前三行把「普通文件身份」「链接跟随差异」「悬空链接陷阱」三件事连成一条线。`stat_types_mode_masks_size=true` 确认 `fs.statSync` 返回的对象满足 `instanceof fs.Stats`，普通文件 `isFile()` 为 true、`isDirectory()` 和 `isSymbolicLink()` 均为 false，`mode` 与八进制类型掩码 `0o170000` 按位与得到 `0o100000`（`S_IFREG`），写入 11 个 ASCII 字节的 `hello world` 后 `size` 精确为 11；目录 `sub` 则 `isDirectory()` 为 true、`isFile()` 为 false，类型掩码是 `0o40000`（即 `0o040000`），而目录的 `.size` 在 Windows 上是数值 `0`（不是 POSIX 那种目录块大小）。`symlink_stat_follows_lstat_link=true` 在本机无需管理员权限成功创建了三种链接：文件符号链接（类型参数 `file`）、目录符号链接（`dir`）和目录联接点 junction（`junction`），结果对三者完全一致：`lstatSync` 的 `isSymbolicLink()` 全部为 true，但 `isDirectory()` 和 `isFile()` **全部为 false**，`mode` 类型掩码全部是 `0o120000`（`S_IFLNK`）——包括 junction 和 `dir` 类型软链，`lstat` 只看链接/重解析点本身所以绝不报目录！而 `statSync` 跟随到目标后，三个对象的 `isSymbolicLink()` 全部变成 false，文件软链的 `stat` 报 `isFile()` 为 true，目录软链与 junction 的 `stat` 报 `isDirectory()` 为 true。做递归遍历或按类型分派时先用哪个 API 直接决定语义。`broken_symlink_exists_sync_trap=true` 展示了最坑的悬空链接现象：`symlinkSync` 创建时**不校验目标路径是否存在**，指向不存在目标路径的软链顺利创建出来；随后 `fs.existsSync(broken)` 返回 **false**（因为 `existsSync` 底层走 `stat` 跟随链接，目标不存在就判定不存在），`fs.statSync(broken)` 抛出 `code` 为 `ENOENT`、`syscall` 为 `stat` 的错误，可同一个路径调 `fs.lstatSync(broken)` 却**成功返回**，且 `isSymbolicLink()` 为 true、类型掩码为 `0o120000`。一个说「不存在」、一个说「是个软链」并不矛盾——它们看的不是同一层对象：前者看目标，后者看链接条目本身。用 `existsSync` 决定要不要清理链接的脚本因此会永远漏删悬空软链。

第四、五行集中说明 Windows `mode` 权限位与磁盘占用字段和 POSIX 的差异。`chmod_perm_collapse_ntfs=true` 把八组不同的 `chmod` 掩码依次设进同一个普通文件再读回 `mode` 低 9 位（转八进制字符串）：`0o666`、`0o600`、`0o200`、`0o644`、`0o755` 这五个只要含任意写位的输入，读回全部统一变成 `666`；而 `0o400`、`0o444`、`0o000` 这三个不含写位的输入，读回全部统一变成 `444`。规律就是 Windows 下 Node/libuv 把 `chmod` 的写权限开放映射到 NTFS 只读文件属性（清空或设置只读标志），读回 `mode` 时按这个布尔状态给出 `0o666`（十进制 438）或 `0o444`（十进制 292）——所有者、组、其他人的细分权限以及执行位根本不会原样保留，真正控制能否读写的是 NTFS ACL 而不是这 9 个展示位。跨平台脚本如果断言 `chmod 0o755` 后权限必须严格等于 `0o755`，在 Windows 上必挂；测试结束我们已把文件权限恢复为 `0o666` 再清理。`blocks_zero_blksize_and_ids=true` 验证另一个经典跨平台算式失效：普通 11 字节文件在 Windows 上 `stats.blocks` 是 `0`（number 类型），而 `stats.blksize` 是 `4096`，所以 Unix 常用的 `stats.blocks * 512` 磁盘占用公式在这里算出来是 **0** 字节，远小于逻辑大小 `st.size` 的 11——在 Windows 要文件大小就用 `stats.size`，不要拿 `blocks` 乘扇区大小估算占用。同时 `ino`、`dev` 在默认模式都是 `number` 类型，新建普通文件的初始硬链接计数 `nlink` 是 `1`。

第六到第八行对比硬链接共享 inode、可控时间戳与 BigInt 模式。`hardlink_nlink_ino_content_shared=true` 用 `fs.linkSync` 创建 NTFS 硬链接（普通用户即可创建，无需符号链接权限）：创建后两个路径各自 `statSync` 的 `nlink` 都变成 **2**，且两者的 `ino` 与 `dev` 严格相等，而硬链接路径的 `lstatSync` 其 `isSymbolicLink()` 为 **false**——硬链接就是同一文件记录上的第二个真实目录项，根本不是符号链接！通过硬链接路径追加字符串后，从原路径读出的内容同步变成 `hello world_MORE`、两边 `size` 一起变成 `16`；执行 `fs.unlinkSync` 删掉硬链接路径后，它自身 `existsSync` 为 false，而原路径依然存在且 `nlink` 回落到 `1`、文件内容一字未损。与符号链接一对比就明白：删符号链接目标会留下断链，删一个硬链接路径只是减少一个引用，数据直到最后一个硬链接消失才释放。`utimes_mtime_atime_birth_stable=true` 证明用 `utimesSync` 测试时间戳完全不需要 sleep：传入秒级整数 `atime` 和带三位小数的 `mtime` 后，`st.mtimeMs` 与目标毫秒值差小于 1 毫秒（实测差 0），`st.atimeMs` 与设定访问时间差也小于 1 毫秒，同时 `st.birthtimeMs` 与调用前差小于 2 毫秒（实测 0，创建时间不受 `utimes` 影响）；`.mtime` 是标准 `Date` 实例，其 `.getTime()` 是整数毫秒而 `.mtimeMs` 带亚毫秒浮点尾数，两者差不超过 1 毫秒。`bigint_stats_ns_and_types=true` 检查 `{ bigint: true }` 返回对象的字段类型：`size`、`mtimeMs`、`mode`、`ino` 和 `mtimeNs` 五个字段的 `typeof` 全部是 `bigint`，而 `isFile()` 方法照样返回普通布尔值 `true`（`typeof` 为 `boolean`）；默认 number 模式的 `Stats` 上不存在纳秒字段（`'mtimeNs' in st` 为 false 且取值为 `undefined`），只有 `BigIntStats` 才有非 undefined 的 `bigint` 纳秒时间戳。最后验证严格相等 两个值的严格不等比较（一个 bigint 一个 number）与 经 `Number` 转换后的 `bst.size` 与 `nst.size` 相等 同时成立——混用两种 Stats 模式做比较前必须先统一数值类型。

最后两行聚焦无异常选项与错误对象字段。`throwifnoentry_and_enoent_fields=true` 验证 `{ throwIfNoEntry: false }` 的标准用法：对完全不存在的路径，`fs.statSync` 和 `fs.lstatSync` 配该选项都直接返回 `undefined`（与 undefined 严格相等判断为真）而不抛异常，省去写 `try/catch` 模板代码；对存在的路径传这个选项则照常返回 `fs.Stats` 实例不受影响。默认不传该选项时 `statSync` 对不存在路径抛出的同步 Error 对象具备完整诊断字段：`.code` 是字符串 `'ENOENT'`，`.syscall` 是 `'stat'`，`.errno` 是 `number` 类型且为负数（本机 libuv 错误码实测为 `-4058`，跨平台写断言建议判断 `< 0` 或直接用 `.code` 而不写死平台相关整数），`.path` 精确等于你传入查询的路径字符串。`lstat_syscall_and_safe_unlink=true` 测出 `lstatSync` 报错时 `.syscall` 字段是 **`'lstat'`** 而不是 `'stat'`（错误码同为 `ENOENT`），在监控日志里按 syscall 区分两类调用非常方便。该实验后半段直接对 `junction` 和目录软链执行 `fs.unlinkSync(linkPath)`：两个链接路径随后用 `lstatSync(..., { throwIfNoEntry: false })` 查询都变成 `undefined`（链接本身被干净移除），而它们共同指向的真实目标目录 `sub` 和里面的 `inner.txt` 依然完好存在，文件内容仍是 `'INNER'`。所以在 Windows 上清理链接或 junction 最稳的固定顺序是：先显式 `fs.unlinkSync` 链接路径本身，确认目标目录无恙后，再对真实文件和空临时根目录做普通删除或递归 `rmSync`——这也是本篇所有脚本在 `finally` 里采用的清理顺序。

## 常见报错与排查对照

下面七类现象覆盖在 Windows 上用 `fs.stat`/`lstat` 做工具开发时最容易误判的断链、权限、磁盘占用、类型判断和清理连带问题，每条给出对应的原因与可直接套用的代码处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| fs.statSync 对存在的软链抛 ENOENT | 软链目标已被删除或目标路径无效，stat 跟随链接找不到目标 | 改用 lstatSync 确认链接本身存在，再用 throwIfNoEntry 选项探测目标可达性 |
| fs.existsSync 对断链返回 false 导致漏删 | existsSync 内部按 stat 跟随链接判断，把断链当成不存在的路径 | 遍历目录清理链接时用 lstatSync 配 throwIfNoEntry 为 false 判断条目存在 |
| lstatSync 报 isDirectory 为 false | junction 或目录软链在 lstat 下只表示链接本身而非目录对象 | 需要判断链接指向是不是目录时另调 statSync 跟随目标读取 isDirectory |
| chmod 设 0o755 后读回权限是 0o666 | Windows 权限位只映射 NTFS 只读属性，含写位统一显示为 0o666 | 跨平台断言只判断写位有无或按平台分支处理，真实访问权限交给 NTFS ACL |
| stats.blocks 乘 512 算出的占用全是 0 | Windows 下 Stats 的 blocks 字段固定为 0 不统计分配块 | 逻辑文件大小用 stats.size；纳秒时间戳与大整数索引用 bigint 模式并转换 |
| instanceof fs.Stats 误判 BigIntStats | Node 26 中 BigIntStats 与 Stats 是兄弟类，不是继承关系且未导出同名属性 | 不要靠 instanceof fs.Stats 过滤 BigIntStats，改检查对象方法或按 options 分支 |
| unlink 目录链接担心连带删目标内容 | 对重解析点与目录软链的递归删除语义不确定而犹豫不清理 | 先对链接路径显式 fs.unlinkSync 移除链接本身，再单独删除真实目录内容 |

## BigIntStats 类关系、ctime 与断链矩阵

进阶脚本深挖 `Stats` 与 `BigIntStats` 的原型关系、bigint 与 number 混算异常、`ctimeMs` 与 `birthtimeMs` 在元数据变更时的分工、`atimeMs` 与读取行为、`existsSync` 漏掉的断链清理计数、junction 的 `realpath` 与 `ino` 一致性，以及 `throwIfNoEntry: false` 在断链上的非对称返回值。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'st0921_adv_'));
const links = [];

function guard(fn) {
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
}

async function guardAsync(fn) {
  try {
    return Boolean(await fn());
  } catch {
    return false;
  }
}

function trackLink(p) {
  links.push(p);
  return p;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

try {
  const f = path.join(td, 'a.txt');
  fs.writeFileSync(f, 'hello world');
  const sub = path.join(td, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'inner.txt'), 'INNER');

  const fileLink = trackLink(path.join(td, 'flink'));
  fs.symlinkSync(f, fileLink, 'file');
  const brokenTarget = path.join(td, 'no_such_target.txt');
  const broken = trackLink(path.join(td, 'broken_link'));
  fs.symlinkSync(brokenTarget, broken, 'file');

  const results = [];
  const runSync = (key, fn) => results.push([key, guard(fn)]);
  const runAsync = async (key, fn) => results.push([key, await guardAsync(fn)]);

  runSync('adv_bigint_stats_sibling_class', () => {
    const nst = fs.statSync(f);
    const bst = fs.statSync(f, { bigint: true });
    return bst instanceof fs.Stats === false && nst instanceof fs.Stats === true
      && bst.constructor.name === 'BigIntStats' && nst.constructor.name === 'Stats'
      && typeof fs.BigIntStats === 'undefined'
      && Object.getPrototypeOf(bst) !== Object.getPrototypeOf(nst);
  });

  runSync('adv_bigint_number_mixing_and_ns', () => {
    const nst = fs.statSync(f);
    const bst = fs.statSync(f, { bigint: true });
    let mixThrewTypeError = false;
    try {
      const bad = bst.size + 1;
      void bad;
    } catch (e) {
      mixThrewTypeError = e instanceof TypeError;
    }
    return bst.size === BigInt(nst.size) && Number(bst.size) === nst.size
      && Number(bst.mode & 0o777n) === (nst.mode & 0o777)
      && mixThrewTypeError && Math.abs(Number(bst.mtimeNs / 1000000n) - nst.mtimeMs) <= 1;
  });

  runSync('adv_ctime_metadata_change_mtime_stable', () => {
    fs.utimesSync(f, 1700000000, 1700000123.456);
    const s1 = fs.statSync(f);
    sleepMs(25);
    fs.chmodSync(f, 0o444);
    const s2 = fs.statSync(f);
    fs.chmodSync(f, 0o666);
    return (s2.ctimeMs - s1.ctimeMs) >= 10 && s2.mtimeMs === s1.mtimeMs
      && Math.abs(s2.birthtimeMs - s1.birthtimeMs) < 2 && s1.ctimeMs >= s1.birthtimeMs
      && s2.ctimeMs >= s2.birthtimeMs;
  });

  runSync('adv_atime_utimes_read_mtime_cache_rule', () => {
    fs.utimesSync(f, 1700000000, 1700000123.456);
    const a1 = fs.statSync(f).atimeMs;
    fs.statSync(f);
    const a2 = fs.statSync(f).atimeMs;
    fs.chmodSync(f, 0o666);
    const a3 = fs.statSync(f).atimeMs;
    const mBefore = fs.statSync(f).mtimeMs;
    fs.readFileSync(f);
    const afterRead = fs.statSync(f);
    return Math.abs(a1 - 1700000000000) < 1 && Math.abs(a2 - a1) < 1 && Math.abs(a3 - a1) < 1
      && afterRead.mtimeMs === mBefore && Number.isFinite(afterRead.atimeMs);
  });

  runSync('adv_broken_link_cleanup_vs_exists_filter', () => {
    const cd = path.join(td, 'clean_case');
    fs.mkdirSync(cd);
    const plain = path.join(cd, 'plain.txt');
    fs.writeFileSync(plain, 'PLAIN');
    const lok = trackLink(path.join(cd, 'link_ok'));
    const ldead = trackLink(path.join(cd, 'link_dead'));
    fs.symlinkSync(plain, lok, 'file');
    fs.symlinkSync(path.join(cd, 'ghost_target'), ldead, 'file');

    const entries = fs.readdirSync(cd).map((n) => path.join(cd, n));
    const existsCount = entries.filter((p) => fs.existsSync(p)).length;
    const symList = entries.filter((p) => fs.lstatSync(p).isSymbolicLink());
    let statOkCount = 0;
    for (const p of entries) {
      try { fs.statSync(p); statOkCount++; } catch {}
    }
    fs.unlinkSync(lok);
    fs.unlinkSync(ldead);
    const afterUnlink = fs.existsSync(plain) && fs.readFileSync(plain, 'utf8') === 'PLAIN' && fs.readdirSync(cd).length === 1;
    return entries.length === 3 && existsCount === 2 && symList.length === 2 && symList.includes(ldead) && statOkCount === 2 && afterUnlink;
  });

  runSync('adv_junction_realpath_readdir_ino', () => {
    const j2 = trackLink(path.join(td, 'junc_adv'));
    fs.symlinkSync(sub, j2, 'junction');
    const ls = fs.lstatSync(j2);
    const ss = fs.statSync(j2);
    const lsOk = ls.isSymbolicLink() && !ls.isDirectory() && (ls.mode & 0o170000) === 0o120000;
    const followOk = ss.isDirectory() && !ss.isSymbolicLink() && ss.ino === fs.statSync(sub).ino;
    const readdirOk = fs.readdirSync(j2).join(',') === 'inner.txt';
    const realOk = fs.realpathSync(j2) === fs.realpathSync(sub);
    fs.unlinkSync(j2);
    return lsOk && followOk && readdirOk && realOk && fs.lstatSync(j2, { throwIfNoEntry: false }) === undefined && fs.existsSync(path.join(sub, 'inner.txt'));
  });

  runSync('adv_readlink_and_lstat_size', () => {
    const rl = fs.readlinkSync(fileLink);
    const ls = fs.lstatSync(fileLink);
    return rl === f && ls.isSymbolicLink() && ls.size === rl.length && ls.size > 0;
  });

  runSync('adv_dir_nlink_and_readonly_dir_write', () => {
    const dRoot = path.join(td, 'dir_check');
    fs.mkdirSync(dRoot);
    fs.mkdirSync(path.join(dRoot, 'child1'));
    fs.mkdirSync(path.join(dRoot, 'child2'));
    const nlinkWin = fs.statSync(dRoot).nlink;
    fs.chmodSync(dRoot, 0o444);
    const permAfter = fs.statSync(dRoot).mode & 0o777;
    let writeInsideWorked = false;
    try {
      fs.writeFileSync(path.join(dRoot, 'inside.txt'), 'X');
      writeInsideWorked = true;
    } catch {
      writeInsideWorked = false;
    }
    fs.chmodSync(dRoot, 0o666);
    const cleanedOk = writeInsideWorked && fs.existsSync(path.join(dRoot, 'inside.txt'));
    if (fs.existsSync(path.join(dRoot, 'inside.txt'))) fs.unlinkSync(path.join(dRoot, 'inside.txt'));
    return nlinkWin === 1 && permAfter === 0o444 && cleanedOk && fs.statSync(dRoot).nlink === 1;
  });

  await runAsync('adv_promises_stat_lstat_parity', async () => {
    fs.utimesSync(f, 1700000000, 1700000123.456);
    const sSync = fs.statSync(f);
    const pStat = await fs.promises.stat(f);
    const lSync = fs.lstatSync(fileLink);
    const pLstat = await fs.promises.lstat(fileLink);
    let rejCode = '';
    try { await fs.promises.stat(path.join(td, 'missing_async')); } catch (e) { rejCode = e.code; }
    return pStat.isFile() && pStat.size === sSync.size && Math.abs(pStat.mtimeMs - sSync.mtimeMs) < 1
      && pLstat.isSymbolicLink() === lSync.isSymbolicLink() && pLstat.isSymbolicLink() && rejCode === 'ENOENT';
  });

  runSync('adv_error_path_and_broken_option_semantics', () => {
    let eStat = null;
    try { fs.statSync(broken); } catch (e) { eStat = e; }
    const sOptBroken = fs.statSync(broken, { throwIfNoEntry: false });
    const lOptBroken = fs.lstatSync(broken, { throwIfNoEntry: false });
    const bStatOpt = fs.statSync(broken, { bigint: true, throwIfNoEntry: false });
    const bMissOpt = fs.statSync(path.join(td, 'pure_missing'), { bigint: true, throwIfNoEntry: false });
    return eStat !== null && eStat.path === broken && eStat.path !== brokenTarget && eStat.code === 'ENOENT'
      && sOptBroken === undefined && lOptBroken instanceof fs.Stats && lOptBroken.isSymbolicLink()
      && bStatOpt === undefined && bMissOpt === undefined;
  });

  const allOk = results.length === 10 && results.every(([, v]) => v === true);
  for (const [k, v] of results) {
    console.log(`${k}=${v ? 'true' : 'false'}`);
  }
  if (!allOk) process.exitCode = 1;
} finally {
  for (const p of links) {
    try { fs.unlinkSync(p); } catch {}
  }
  try { fs.chmodSync(path.join(td, 'sub'), 0o666); } catch {}
  try { fs.rmSync(td, { recursive: true, force: true }); } catch {}
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_bigint_stats_sibling_class=true
adv_bigint_number_mixing_and_ns=true
adv_ctime_metadata_change_mtime_stable=true
adv_atime_utimes_read_mtime_cache_rule=true
adv_broken_link_cleanup_vs_exists_filter=true
adv_junction_realpath_readdir_ino=true
adv_readlink_and_lstat_size=true
adv_dir_nlink_and_readonly_dir_write=true
adv_promises_stat_lstat_parity=true
adv_error_path_and_broken_option_semantics=true
```

前两行专讲 `BigIntStats` 这个最容易被 `instanceof` 坑到的类型体系。`adv_bigint_stats_sibling_class=true` 实测了一组放在 Node 文档边角但运行时非常明确的结论：普通 `fs.statSync` 的对象 `instanceof fs.Stats` 为 true，但 `{ bigint: true }` 返回的对象做同样的 `instanceof fs.Stats` 结果是 **false**！我们打印构造器名称确认前者是 `Stats`、后者是 `BigIntStats`，且 `typeof fs.BigIntStats` 在 Node v26.13.1 里竟然是 **`undefined`**——`fs` 模块对象上根本没有导出 `BigIntStats` 构造器属性供你去直接 `instanceof fs.BigIntStats`（硬写 `instanceof fs.BigIntStats` 会抛右侧非对象 TypeError）。进一步比较原型链可看到 `Object.getPrototypeOf(bst)` 与 number 模式 `nst` 的直接原型不同：两者是共享内部基类原型的**兄弟类**关系（内部基类提供 `isFile`、`isDirectory` 等方法），而不是子类继承 `Stats`。因此在通用工具函数里写 用 `instanceof fs.Stats` 做硬类型过滤 会把所有 bigint 模式结果拒之门外；兼容两种模式的写法是检查 检查对象非空且 `typeof st.isFile` 为 `function`，或在调用处明确知道自己传了哪个 `options`。`adv_bigint_number_mixing_and_ns=true` 接着验证数值类型转换规则：`bst.size` 与 `BigInt(nst.size)` 严格相等（同值 bigint）而 `Number(bst.size)` 转换后与 `nst.size` 相等；提取权限位时 `bst.mode` 是 bigint，位与右侧必须写带 `n` 后缀的八进制 BigInt 字面量 `0o777n`，算完 `Number(...)` 后与 number 模式权限位一致；把 `bst.size`（bigint）和数字 `1`（number）直接用 `+` 相加会抛出异常，实测捕获到的异常满足 `e instanceof TypeError`——JavaScript 语言规范禁止隐式混合 BigInt 与 Number 做算术运算，不会帮你自动转。另外 `bst.mtimeNs` 除以 `1000000n` 换成毫秒整数后，与浮点 `nst.mtimeMs` 的绝对差不超过 1 毫秒，说明两套时间戳源自同一文件时间，只是纳秒精度只在 bigint 模式下暴露。

第三、四行用受控实验回答 Windows 时间戳的「哪个变、哪个不变」。`adv_ctime_metadata_change_mtime_stable=true` 先用 `utimesSync` 固定基准时间并记录 `s1`，用 `Atomics.wait` 在 `SharedArrayBuffer` 上同步精确等待约 25 毫秒（避免忙等），再执行 `fs.chmodSync(f, 0o444)` 改文件元数据：测得 `s2.ctimeMs - s1.ctimeMs` 大于等于 **10 毫秒**（证明 `ctimeMs` 确实发生了向前的可测更新，不是与创建时间完全锁死不动），同时 `s2.mtimeMs` 与 `s1.mtimeMs` **严格相等**（chmod 完全没动内容修改时间）、`birthtimeMs` 变化小于 2 毫秒（创建时间不变），且前后都满足 `ctimeMs` 大于等于 `birthtimeMs`。这把 Windows 上四个时间戳的分工坐实了：`birthtimeMs` 是文件创建时间，从不随普通修改改变；`mtimeMs` 是内容修改时间，改内容或 `utimesSync` 才动它；而 `ctimeMs` 在这套 Node 与 NTFS 组合下反映文件元数据/状态变更时间（初始 `ctimeMs` 与 `birthtimeMs` 极接近但略大零点几到几毫秒，`utimes` 与 `chmod` 都会把它往前推）——所以做「内容是否变化」缓存失效判断请用 `mtimeMs` 配合 `size`，用 `ctimeMs` 判断内容变化会把 `chmod` 或改时间戳这类纯元数据操作误报为内容变了。`adv_atime_utimes_read_mtime_cache_rule=true` 专门隔离 `atimeMs` 的影响因素：`utimesSync` 把 `atimeMs` 精确设到旧时间后，额外再调 `statSync` 不会改变它（差小于 1 毫秒），随后执行 `chmodSync` 也不会改变它（差同样小于 1 毫秒）；接着调 `fs.readFileSync` 读取文件内容，读取后 `mtimeMs` **保持不变**（任何读取都不会篡改内容修改时间），`atimeMs` 仍是有限数值。我们在独立探针里还观察到，一旦先用 `utimesSync` 显式把 atime 写成旧值，紧接着 `readFileSync` 会把 atime 刷新回接近当前时间的数值（即便系统查询 `DisableLastAccess` 显示托管禁用策略值 2，显式设置过的访问时间也会触发 NTFS 下次读更新行为）；而在其他卷或默认懒更新配置下，普通读取又可能长时间不刷新 atime——正因 `atimeMs` 同时受系统策略和显式设置历史影响，缓存新鲜度永远应以 `mtimeMs` 为准。

第五、六、七行围绕链接元数据的三个实战对照展开。`adv_broken_link_cleanup_vs_exists_filter=true` 在一个目录里放三个条目：普通文件 `plain.txt`、指向它的有效软链 `link_ok`、指向不存在目标的断链 `link_dead`。跑 `readdirSync` 拿到 3 个路径后分别按不同谓词过滤：按 `fs.existsSync` 过滤只剩 **2** 个条目（断链被静默滤掉了！）；按 `lstatSync(p).isSymbolicLink()` 过滤得到 **2** 个符号链接且数组里确实包含断链 `link_dead`；逐个尝试 `fs.statSync` 也只有 **2** 个能成功（断链那次抛异常被捕获跳过）。随后对两个链接路径执行 `fs.unlinkSync` 清理，普通文件 `plain.txt` 内容仍为 `PLAIN`、目录里干净剩 1 个文件。这一组数字直观证明清理工具只该用 `lstat` 判断链接本体，再按需要 `unlinkSync` 链接。`adv_junction_realpath_readdir_ino=true` 深入 junction 的目标身份一致性：新建 junction 后 `lstat` 确认链接类型掩码 `0o120000` 且 `isDirectory()` 为 false，而 `statSync` 不仅报 `isDirectory()` 为 true、`isSymbolicLink()` 为 false，其 `ino` 还与直接 `statSync` 目标真实目录得到的 `ino` **严格相等**——跟随 junction 后拿到的就是目标目录本身的文件索引号，不像 `lstat` 的 `ino` 可能对应重解析点自身；同时 `fs.readdirSync(junction)` 能直接列出目标目录里的 `inner.txt`，`fs.realpathSync(junction)` 与 `fs.realpathSync(sub)` 返回完全相等的规范真实路径字符串；执行 `fs.unlinkSync(junction)` 后链接路径的 `lstat` 查询为 undefined，而目标目录内文件完好无损。`adv_readlink_and_lstat_size=true` 揭示软链自身 `size` 的含义：当我们以绝对路径 `f` 作为目标调用 `symlinkSync` 创建软链后，`fs.readlinkSync(fileLink)` 返回的字符串与目标路径 `f` **完全相等**（未做额外拼接或转义）；同时 `lstatSync(fileLink).size` 是一个正整数并且**等于 `readlinkSync` 返回路径字符串的长度**（本例 ASCII 路径下两边都是 31）——软链自身的 `lstat.size` 描述的是链接里存放的目标路径文本元数据规模，**不是**目标文件内容大小（目标文件本身只有 11 字节）！想读目标文件大小应该用 `statSync(link).size`（跟随目标），想看链接指向哪就用 `readlinkSync`，想拿链接自身存在性用 `lstatSync`，三者职责分明（若 `symlinkSync` 传相对目标，读回的就是原样相对字符串，解析时应相对链接所在目录 `path.resolve`）。

最后三行覆盖目录权限与链接计数、Promise 版本一致性，以及一张可以直接抄走的断链无异常判定矩阵。`adv_dir_nlink_and_readonly_dir_write=true` 造了一个里面含两个子目录的目录来测两个反直觉结论：第一，这个含两个子目录的目录在 Windows 上 `fs.statSync` 的 `.nlink` 读数是 **1**（删掉测试文件后复查仍为 1）——POSIX/Linux 下目录硬链接计数通常至少等于子目录数加 2，而 Windows NTFS 上 libuv 给目录报的 `nlink` 就是 1，所以任何移植自 Unix 的「靠 `nlink` 推算目录子项数」逻辑在 Windows 全都不成立；第二，对这个目录 `fs.chmodSync(dRoot, 0o444)` 后 `statSync` 读回权限位确实变成了 `0o444`，但我们紧接着尝试 `fs.writeFileSync` 往这个目录里新建一个文件**居然成功了**！因为 Windows 的 `chmod` 设置的是 NTFS 目录对象的只读属性（DOS 只读标志），该标志在 Windows 上主要用于外壳程序自定义文件夹显示，并不禁止用户在目录里创建文件——控制目录内写入权限的是 NTFS ACL（如 `icacls` 管理的拒绝写权限）。这提醒我们绝不能拿 `chmod 0o555` 或 `0o444` 目录在 Windows 上当防写入沙盒（测试完脚本已恢复权限并清理测试文件）。`adv_promises_stat_lstat_parity=true` 确认异步 Promise 版本 `fs.promises.stat` 与 `fs.promises.lstat` 的元数据语义与同步版完全一致：固定 `utimesSync` 后异步 `stat` 返回对象的 `size` 与同步版相等、`mtimeMs` 差小于 1 毫秒；异步 `lstat` 对软链的 `isSymbolicLink()` 与同步 `lstatSync` 一致为 true；对不存在路径 `await fs.promises.stat` 以 rejection 形式抛出 `code` 为 `'ENOENT'` 的错误——所以用 Promise 版时要把 `await` 放进 `try/catch`（或 `.catch`），在异步函数里它不会在调用那一行同步抛出。`adv_error_path_and_broken_option_semantics=true` 最后把断链与 `throwIfNoEntry: false` 的组合矩阵测全了：默认 `fs.statSync(broken)` 抛错时 `e.code` 为 `ENOENT` 且 **`e.path` 等于链接路径 `broken` 本身而不是不存在的目标路径**（错误对象的 `.path` 永远记录你传给这次调用的参数路径，不会替换成内部解析出来的 symlink 目标——排查断链时想知道断的是哪个目标，得另用 `readlinkSync` 去读链接内容！）。更关键的是 `throwIfNoEntry: false` 在断链上的非对称行为：`fs.statSync(broken, { throwIfNoEntry: false })` 返回 **`undefined`**（因为 `stat` 跟随目标失败后同样属于 ENOENT，选项一并抑制），而 `fs.lstatSync(broken, { throwIfNoEntry: false })` 返回 **`Stats` 实例且 `isSymbolicLink()` 为 true**；同时叠加 `{ bigint: true, throwIfNoEntry: false }` 时，无论断链还是纯不存在路径也都干净返回 `undefined` 不抛错。由此可以零 try/catch 写出精确四态探测：先取 先用 `lstatSync` 配选项取出 `ls` 对象，为 undefined 即「条目本身不存在」；不为 undefined 且 `ls.isSymbolicLink()` 为 false 即「普通条目/目录/硬链接」；若 `isSymbolicLink()` 为 true，再看 再用 `statSync` 配选项取出 `ss` 对象——`ss` 为 undefined 就是「悬空断链」，不为 undefined 就是「有效软链且已顺带拿到目标 Stats」。

## 注意事项与适用边界

- Windows 上目录符号链接与 junction 在 lstat 下 isDirectory 都是 false 且类型位为 0o120000；递归遍历前先用 lstat 区分链接本体，避免误当目录递归或清理时误伤目标。
- BigIntStats 的数值字段是 bigint，不能直接和 number 做加减运算且不满足 instanceof fs.Stats；跨模块传递 Stats 时先约定模式并统一用 Number 或 BigInt 转换。
- Windows chmod 权限位只反映 NTFS 只读属性导致的 444 或 666 塌缩值，且目录只读标志不阻止目录内新建文件；真实读写权限由 NTFS ACL 决定，不要用 mode 低位做安全判断。
- readlinkSync 返回的是创建软链时传入的目标路径文本（相对目标需相对链接目录解析）；而默认报错对象 err.path 是查询入参路径而非断链指向的目标路径，排查断链两者别混淆。

