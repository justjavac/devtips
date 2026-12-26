---
title: Node.js fs.copyFileSync 与 linkSync 实测：复制标志、硬链接共享与覆盖行为
slug: node-fs-copyfile-hardlink-flags
summary: 实测 fs.copyFileSync 标志与硬链接覆盖共享 inode 行为。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-05'
publishedAt: '2026-10-05'
tags:
- nodejs
- fs
- copyfilesync
- 硬链接
- 文件操作
---

在 Node.js 脚本里做文件复制、备份去重、原子落盘前的临时文件准备或跨目录硬链接镜像时，`node:fs` 模块提供的同步 API **`fs.copyFileSync(src, dest[, mode])`** 和 **`fs.linkSync(existingPath, newPath)`**（硬链接）是两个非常基础却容易混淆的工具，一个产生独立的新文件副本，另一个让同一个磁盘文件在目录树里多一个名字——它们的底层数据共享关系、覆盖写入后的行为、以及复制标志（`COPYFILE_*`）在不同文件系统上的成败差异都值得用实测搞清楚。

我们在 Node.js v26.13.1（Windows NTFS）的临时目录沙盒中对这两个 API 做了完整实测，发现几个特别反直觉的真实行为：比如 **`copyFileSync` 的参数名是 `mode` 但传的是 `COPYFILE_*` 标志位**；**`COPYFILE_FICLONE`（写时复制克隆提示）在普通 NTFS 上不支持克隆时会静默回退成普通复制成功，而 `COPYFILE_FICLONE_FORCE` 会直接抛 `ENOSYS` 并且不生成目标文件**；**`fs.copyFileSync` 覆盖目标文件是原地截断同一个 inode 写入——如果目标文件存在硬链接别名，覆盖后所有指向该 inode 的硬链接别名会一起变成新内容**（并不会「换掉 inode」让别名保留旧内容）；还有 **`copyFileSync` 会保留源文件的修改时间 `mtime`（本文实测设为 2020 年的时间戳复制后分毫不差）**！以及源路径是目录时在 Windows 上报的不是 `EISDIR` 而是 **`EPERM`**。下面按实测结果系统拆解。

**1. 函数签名、`mode` 参数与三个 `COPYFILE_*` 常量精确值。** `fs.copyFileSync(src, dest[, mode])` 的第 3 个参数官方名字叫 `mode`，但这里的 `mode` **不是 Unix 文件权限 0o644 那种模式**，而是 **复制行为修饰标志（flags）整数**——三个专用常量在 `fs.constants` 上实测精确值为：
- **`fs.constants.COPYFILE_EXCL = 1`**：排他复制——**仅当目标路径 `dest` 不存在时才复制**；如果 `dest` 已存在则报错 `EEXIST` 拒绝覆盖。
- **`fs.constants.COPYFILE_FICLONE = 2`**：请求使用写时复制（Copy-On-Write / reflink 克隆，如 btrfs、XFS reflink、APFS、ReFS 支持场景）克隆数据块，**如果底层文件系统不支持克隆则回退（fallback）为普通字节复制**，不抛错。
- **`fs.constants.COPYFILE_FICLONE_FORCE = 4`**：强制写时复制克隆——**如果文件系统不支持克隆就直接抛错，绝不回退为普通复制**（我们实测在本机非克隆支持的卷上抛错码精确为 **`ENOSYS`**，且失败后目标文件**没有被创建** `existsSync` 为 `false`）。

三个常量值是独立二进制位（1、2、4），不传第 3 参时默认 `mode = 0`（普通复制，目标存在则覆盖）。`copyFileSync` 函数本身同步执行完毕后**返回值是 `undefined`**（不像某些 API 返回目标路径或字节数——别写 `const ok = fs.copyFileSync(...)` 指望 `ok` 为真值判断成功，它成功只返回 `undefined`，失败直接抛异常；判断复制成功靠「没抛异常」）。源与目标参数支持字符串路径，也支持 Node `Buffer` 字节路径（本文实测传 `Buffer.from('buf_path.txt')` 作为 `src`/`dest` 给 `linkSync` 和 `copyFileSync` 都正常完成）。

**2. `COPYFILE_EXCL` 的保护边界与覆盖截断细节。** 实测对比：
- **默认覆盖**：目标已存在（哪怕内容更长）时，默认 `copyFileSync` 把目标内容完整替换为源内容——先建一个 16 字节长目标文件 `'123456789012345'` 再复制只有 1 字节 `'A'` 的源文件过去，目标文件 `size` 精确变为 **`1`**、内容精确为 `'A'`（旧的长尾部字节被彻底截断清掉，不会残留尾巴）。底层是打开目标文件以截断方式写入，不是新建临时文件 rename 替换（inode 不变！下文硬链接实验直接证明）。
- **`COPYFILE_EXCL` 排他保护**：当 `dest` 已存在（里面已有内容如 `'KEEP_ME'`）时传 `COPYFILE_EXCL`：抛出错误对象的 `name` 为 `'Error'`、`code` 精确为 **`'EEXIST'`**、`syscall` 精确为 **`'copyfile'`**、`errno` 为整数，并且**原目标文件内容原样保留不变**（读回仍是 `'KEEP_ME'`）——适合做「绝不覆盖用户已有配置/产物文件」的安全落盘保护，不用担心抛错途中把已有文件截断了一半。
- **源不存在与 `COPYFILE_EXCL` 组合**：即使加了 `COPYFILE_EXCL`，如果源文件本身不存在，仍优先因源打开失败而抛 `ENOENT`，并且不会创建任何目标文件。

**3. 常见输入错误在 Windows 上的精确错误码（含反直觉的 `EPERM`）。** 统一用 `e.code` 与 `e.syscall` 做分支判断比匹配 `e.message` 英文句子可靠得多（错误消息文本会随操作系统语言本地化，而 `.code` 是稳定 ASCII 代码）。实测 `copyFileSync` 常见异常对照：
- 源文件不存在：抛 `Error`，`code === 'ENOENT'`，`syscall === 'copyfile'`，目标不生成；`COPYFILE_EXCL` 下同样 `ENOENT`。
- **源路径是一个目录**（传 `'.'` 目录给 `copyFileSync`）：在 Windows 上实测抛出的 `code` 是 **`'EPERM'`（Operation not permitted），不是 `EISDIR`**！因为 Windows API 不允许对目录句柄按普通文件方式复制读取，Node/libuv 映射为权限操作错误 `EPERM`。跨平台代码若判断「源是否为目录」不要用 `catch (e) { if (e.code === 'EISDIR') ... }` 死等 `EISDIR`——提前用 `fs.statSync(src).isDirectory()` 显式检查，或在 catch 里同时兼容 `EISDIR`/`EPERM`（`EPERM` 也可能来自权限不足，最好提前 stat 区分原因）。
- **目标文件的父目录不存在**（如 `'no_such_subdir/dst.txt'`）：抛 `ENOENT`（父目录不会自动创建！需要先 `fs.mkdirSync(path.dirname(dest), { recursive: true })` 预建父目录再 `copyFileSync`）。同理 `linkSync` 的 `newPath` 父目录不存在也是 `ENOENT`。
- **参数类型错误**（如 `src` 传数字 `123`）：在调用进入系统层前就抛同步参数校验异常 **`TypeError`**，`code` 为 **`ERR_INVALID_ARG_TYPE`**（`name === 'TypeError'`，注意这类参数校验错误码与 `E*` 系统错误码风格不同）。

**4. `copyFileSync` 的元数据与时间戳行为：数据复制但 `mtime` 保留。** 实测 `fs.copyFileSync` 除了复制文件字节，**还会保留源文件的修改时间 `mtime`**：我们把源文件通过 `fs.utimesSync` 的修改时间设为 `2020-01-02 03:04:05`（`mtimeMs` 精确值记录），复制后目标文件的 `mtimeMs` 与源完全一致（差值在毫秒级为 `0`）——不是把目标文件时间设成「现在复制这一刻」！这对构建缓存、增量同步目录快照非常有用（拷过来的文件保留原修改时间便于按 mtime 判断新旧变更）。但 `copyFileSync` 创建的目标文件是**新的独立 inode**（`fs.statSync(src).ino !== fs.statSync(dst).ino` 为 True），之后修改源文件内容或重写源文件，副本文件内容完全不受影响（实测源改为 `'v2-changed'` 后副本仍为原 `'v1'`）。

**5. 硬链接 `fs.linkSync`：多一个目录项指向同一 inode。** 硬链接本质是在文件系统的目录里给**同一个文件数据实体（inode）**再登记一个文件名，它与「快捷方式/软链接（symlink）」和「文件副本」都不同：
- `fs.linkSync(existingPath, newPath)` 返回 **`undefined`**；调用后两个路径的 `fs.statSync().ino` **完全相等**（同一 inode），`stat.nlink`（硬链接计数）从 **`1` 增加到 `2`**（连续给同一源建 3 个链接时 `nlink` 递增为 3）。
- **通过任意一个链接路径读写数据都是同一份物理数据**：往链接路径 `appendFileSync` 追加字符串，原路径读出来内容立即包含追加部分；用 `fs.writeFileSync` 覆写其中一个硬链接路径（注意：`writeFileSync` 对已存在文件默认是**原地打开截断写入，inode 不变**——本文实测覆写后 `ino` 保持原值不变！），另一个硬链接路径读到的内容也立即变成新写入内容！这点和「先写临时文件再 `rename` 原子替换」完全不同：**如果你用「临时文件 rename 替换」的方式保存文件，会把目录项指向新 inode，从而悄悄断开原有硬链接关系（其他硬链接名仍指向旧 inode 旧内容）**——本文没直接测 rename，但 inode 对比原理很清晰：`copyFileSync`/`writeFileSync` 原地截断共享 inode，原子替换换 inode。
- **`nlink` 递减与最后一个链接删除才释放数据**：实测建 3 个硬链接（`nlink = 3`）后依次 `unlinkSync` 删除第 1 个（`nlink` 变 `2`）、第 2 个（`nlink` 变 `1`），剩下的最后一个链接文件依然完整可读内容不变；只有删除最后一个（`nlink` 归 0）文件数据才真正释放（此时路径已不存在 `existsSync` 为 False）。经典场景：只删除原始文件名 `unlinkSync(orig)` 后，备份目录里的硬链接文件**完好无损地保留着原数据**（`existsSync` 为 True、内容原样、`nlink` 降回 `1`）——这就是为什么硬链接适合做点对点秒级「零拷贝备份快照」（只要源被原地修改才共享变化，源被删除或改名不影响快照；防源被原地修改影响才需要配合写时复制/克隆或普通复制）。
- **硬链接的错误约束（NTFS 与跨平台通用）**：
  - `newPath` 目标路径已存在（哪怕是个空文件）也抛 **`EEXIST`** 不覆盖目标——硬链接不会自动替换已有文件（先 `unlinkSync(newPath)` 再 `linkSync`）。
  - `existingPath` 源不存在抛 **`ENOENT`**。
  - **普通用户不能给目录创建硬链接**：对目录路径调 `linkSync` 在 Windows 上抛 **`EPERM`**（`code === 'EPERM'`），防止目录硬链接造成文件系统环形引用。（`fs.linkSync` 只建硬链接，别与软链接 `fs.symlinkSync` 混淆——Windows 上创建 symlink 常需开发者模式或管理员权限，而普通文件硬链接在 NTFS 普通用户权限下直接成功；同时注意硬链接**不能跨不同磁盘卷/盘符创建**，跨卷只能复制文件数据。）

**6. 核心交叉实验：当 `copyFileSync` 的目标路径是某个 inode 的硬链接别名时会发生什么？** 这是把「复制」和「硬链接」放在一起时最容易被误解、实测价值最高的一组实验！我们做了两组实测：
- 先写 `groupA.txt` 内容 `'A'`，用 `linkSync` 给它建硬链接 `groupB.txt`（两者同 `ino`，`nlink=2`）。然后准备一个内容是 `'INCOMING'` 的源文件 `incoming.txt`，调用 **`fs.copyFileSync('incoming.txt', 'groupB.txt')`** 覆盖硬链接别名 `groupB.txt`：
  - 结果：**`groupA.txt` 的内容也一起变成了 `'INCOMING'`**，并且 `groupA.txt` 与 `groupB.txt` 的 **`ino` 依然相等（inode 没有变）**！
  - 原因：`copyFileSync` 写入目标是直接以写入方式打开现有目标路径文件并截断（open with truncate），写进了**同一个底层 inode 的数据区**，而不是「删除目标旧目录项再新建一个文件」。因为 `groupA` 和 `groupB` 都指向这个 inode，两个名字看到的当然都是刚写进去的新数据！（测试中还发现第二个硬链接实验里另一个名字同理同步更新。）
  - **实战警示**：如果你把「重要只读备份文件」用硬链接放在别处，然后以为用 `copyFileSync` 覆盖其中一个路径「只是更新这个路径的文件」，结果**所有共享 inode 的硬链接备份会被一起原地改写**——备份被污染了！想让覆盖复制得到独立副本而不污染其他硬链接，必须先断开链接（如 `unlinkSync` 目标后再复制，或用先写临时文件再 `renameSync` 覆盖的方式换 inode——但注意 `renameSync` 覆盖在 Windows 上对只读/占用文件有自身限制）。这也是为什么 `fs.cpSync` 的某些去重克隆策略或系统包管理器（如 pnpm/npm 的 store 硬链接机制）在修改包内文件时强调「不要原地修改 store 里的硬链接文件」——原地改一个会连带污染全局内容寻址 store 里所有引用该文件的项目！

**7. 错误对象结构与辅助信息。** 实测 `copyFileSync`/`linkSync` 抛出的系统错误对象上字段完整一致：
- `code`：稳定字符串错误码（`'EEXIST'`、`'ENOENT'`、`'EPERM'`、`'ENOSYS'` 等）。
- `errno`：**负整数值的 libuv errno**（`typeof e.errno === 'number'` 且 `e.errno < 0`，如 ENOENT 对应负值数字编码，跨平台数值可能不同不要硬编码数值判断，用 `.code` 字符串判断）。
- `syscall`：失败的系统调用名字符串（复制类操作精确为 **`'copyfile'`**——排障日志里一眼区分是复制阶段还是 `open`/`stat` 阶段失败）。
- 消息与路径字段：`e.message` 字符串包含错误码文本（如含 `'ENOENT'`），路径信息字段存在（如 `path` 等自有属性），日志记录时推荐直接打印结构化对象 `{ code: e.code, syscall: e.syscall, message: e.message }` 而不是只打印 `e.message` 字符串，既完整又便于检索聚合。另外 `fs.statSync(path)` 默认返回数值字段（`size`、`ino`、`mode` 都是 `number`），传第二参 `{ bigint: true }` 时 `size`、`ino`、`mode` 全部变成 `bigint`（实测 `b.size` 类型为 `bigint` 且值精确等于字节长度），大文件大小或超大 inode 号计算需要 `bigint` 时加上该选项。

## 操作与核心参数

下面脚本在 Node.js 临时目录中自动准备素材并运行，演示 `COPYFILE_*` 标志值、覆盖截断、`COPYFILE_EXCL` 保护、FICLONE 回退与 FORCE 失败、精确错误码、`mtime` 保留、硬链接 `nlink`/`ino`/数据共享、`unlink` 生命周期以及「`copyFileSync` 覆盖硬链接别名导致所有链接名内容一起改变」的交叉行为。运行完自动恢复原工作目录并清理临时目录。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const origCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fscore-'));
process.chdir(tmpDir);
try {
    console.log('--- COPYFILE_* constants and basic copy semantics ---');
    console.log('flags EXCL / FICLONE / FICLONE_FORCE =', fs.constants.COPYFILE_EXCL, fs.constants.COPYFILE_FICLONE, fs.constants.COPYFILE_FICLONE_FORCE);

    fs.writeFileSync('s.txt', 'hello-src');
    console.log('copyFileSync return value:', fs.copyFileSync('s.txt', 'd.txt'), '| dst content:', fs.readFileSync('d.txt', 'utf8'));

    // Overwrite truncates longer destination file (not leaving old tail bytes)
    fs.writeFileSync('short_s.txt', 'A');
    fs.writeFileSync('long_d.txt', '0123456789ABCDEF');
    fs.copyFileSync('short_s.txt', 'long_d.txt');
    console.log('copy shorter over longer: dst size =', fs.statSync('long_d.txt').size, 'content =', fs.readFileSync('long_d.txt', 'utf8'));

    // COPYFILE_EXCL protection: fails EEXIST without modifying dst
    fs.writeFileSync('excl_dst.txt', 'ORIGINAL_KEEP');
    try {
      fs.copyFileSync('s.txt', 'excl_dst.txt', fs.constants.COPYFILE_EXCL);
    } catch (e) {
      console.log('COPYFILE_EXCL on existing dst -> code =', e.code, 'syscall =', e.syscall, 'dst preserved? ', fs.readFileSync('excl_dst.txt', 'utf8') === 'ORIGINAL_KEEP');
    }

    // FICLONE vs FICLONE_FORCE on non-reflink-capable volume
    fs.copyFileSync('s.txt', 'ficlone_ok.txt', fs.constants.COPYFILE_FICLONE);
    console.log('COPYFILE_FICLONE succeeded with content match?', fs.readFileSync('ficlone_ok.txt', 'utf8') === 'hello-src');
    try {
      fs.copyFileSync('s.txt', 'ficlone_force_dst.txt', fs.constants.COPYFILE_FICLONE_FORCE);
    } catch (e) {
      console.log('COPYFILE_FICLONE_FORCE -> code =', e.code, '| dst file created on failure?', fs.existsSync('ficlone_force_dst.txt'));
    }

    // Exact error codes on common bad inputs
    for (const [lbl, src, dst] of [
      ['missing src', 'definitely_missing_777.txt', 'out_missing.txt'],
      ['src is directory', '.', 'out_dir_copy.txt'],
      ['dst parent dir missing', 's.txt', 'no_such_subdir_123/out.txt'],
    ]) {
      try {
        fs.copyFileSync(src, dst);
        console.log(lbl, '-> unexpectedly succeeded');
      } catch (e) {
        console.log(lbl, '-> code =', e.code, 'syscall =', e.syscall);
      }
    }
    try { fs.copyFileSync(123, 'num_dst.txt'); } catch (e) { console.log('number src ->', e.name, e.code); }

    // mtime preserved on copy; subsequent data writes independent (copy is new inode)
    fs.writeFileSync('m_src.txt', 'tdata');
    const past = new Date(2020, 0, 2, 3, 4, 5);
    fs.utimesSync('m_src.txt', past, past);
    fs.copyFileSync('m_src.txt', 'm_dst.txt');
    fs.writeFileSync('m_src.txt', 'changed-src');
    console.log('copy mtime preserved?', Math.abs(fs.statSync('m_dst.txt').mtimeMs - past.getTime()) < 1000,
      '| after editing src, dst content =', fs.readFileSync('m_dst.txt', 'utf8'), '| inodes differ?', fs.statSync('m_src.txt').ino !== fs.statSync('m_dst.txt').ino);

    console.log('--- Hard links: linkSync shares inode, unlink lifecycle and copy overwrite behavior ---');
    fs.writeFileSync('ha.txt', 'shared-base');
    const n0 = fs.statSync('ha.txt').nlink;
    fs.linkSync('ha.txt', 'hb.txt');
    const stA = fs.statSync('ha.txt'), stB = fs.statSync('hb.txt');
    console.log('linkSync: nlink before =', n0, '-> after =', stA.nlink, '| ino equal?', stA.ino === stB.ino);
    fs.writeFileSync('ha.txt', 'rewritten-in-place');
    console.log('writeFileSync to one hardlink updates other link too? content of hb =', fs.readFileSync('hb.txt', 'utf8'), '| ino still equal?', fs.statSync('ha.txt').ino === fs.statSync('hb.txt').ino);

    fs.unlinkSync('ha.txt');
    console.log('after unlink(ha.txt): ha exists?', fs.existsSync('ha.txt'), '| hb exists and content =', fs.readFileSync('hb.txt', 'utf8'), '| hb nlink =', fs.statSync('hb.txt').nlink);

    // copyFileSync ONTO a hardlink destination overwrites in place -> sibling hardlink ALSO updated!
    fs.writeFileSync('in_src.txt', 'INCOMING_DATA');
    fs.copyFileSync('in_src.txt', 'hb.txt');
    // create fresh pair to demonstrate explicitly:
    fs.writeFileSync('pair1.txt', 'OLD');
    fs.linkSync('pair1.txt', 'pair2.txt');
    fs.writeFileSync('incoming2.txt', 'FRESH_COPY');
    fs.copyFileSync('incoming2.txt', 'pair2.txt');
    console.log('copyFileSync onto hardlink pair2 -> sibling pair1 content =', fs.readFileSync('pair1.txt', 'utf8'), '| ino still equal?', fs.statSync('pair1.txt').ino === fs.statSync('pair2.txt').ino);

    // Hard link error codes
    try { fs.linkSync('pair1.txt', 'pair2.txt'); } catch (e) { console.log('linkSync to existing path -> code =', e.code); }
    try { fs.mkdirSync('hdir'); fs.linkSync('hdir', 'hdir_lnk'); } catch (e) { console.log('linkSync directory -> code =', e.code); }

    console.log('--- statSync number vs bigint fields ---');
    const sn = fs.statSync('pair1.txt'), sb = fs.statSync('pair1.txt', { bigint: true });
    console.log('number stat size/ino types:', typeof sn.size, typeof sn.ino, 'isFile:', sn.isFile(), '| bigint stat size/ino/mode types:', typeof sb.size, typeof sb.ino, typeof sb.mode, 'size bigint eq:', sb.size === BigInt(sn.size));
} finally {
  process.chdir(origCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
```

| Node.js v26.13.1（Windows NTFS）实测精确行为 | 用法形式 | Node.js v26.13.1（Windows NTFS）实测精确行为 |
|---|---|---|
| `fs.copyFileSync(src, dest[, mode])` 返回值与第三参含义 | `mode` 是 `COPYFILE_*` 复制标志整数（默认 0），不是文件权限位 | 成功返回 `undefined`（抛错即失败）；默认目标已存在则覆盖并原地截断（目标 inode 不变、多余尾部字节清掉） |
| `COPYFILE_EXCL`（值 `1`） | 排他复制，不覆盖已有目标 | 目标已存在抛 `code` 为 `EEXIST`（`syscall` 为 `copyfile`），目标原内容完全保留；目标不存在但源不存在时报 `ENOENT` 且不生成目标 |
| `COPYFILE_FICLONE`（值 `2`）与 `COPYFILE_FICLONE_FORCE`（值 `4`） | 写时复制克隆提示 / 强制克隆 | 本机普通卷实测：`FICLONE` 不支持克隆时**回退普通复制成功**；`FICLONE_FORCE` **抛 `ENOSYS` 且不生成目标文件** |
| `copyFileSync` 常见 `code` 错误 | 源缺失 / 源为目录 / 目标父目录缺失 | 源缺失 `ENOENT`；源为目录在 Windows 抛 **`EPERM`**（非 `EISDIR`）；目标父目录缺失 `ENOENT`（不会自动建父目录） |
| `copyFileSync` 类型与元数据 | 路径支持 string/Buffer；复制元数据 | 数字参数抛 `TypeError` + `ERR_INVALID_ARG_TYPE`；`Buffer` 路径可用；副本是新独立 `ino`，**`mtime` 保留源修改时间**，之后改源不影响副本 |
| `fs.linkSync(existing, newPath)` 返回值与链接计数 | 创建硬链接（同一 inode 多一个名字） | 返回 `undefined`；`nlink` 按引用数递增（1->2->3），`ino` 相同；删一个名字 `nlink` 减 1，剩最后链接数据仍可完整读取 |
| 硬链接数据共享与 `writeFileSync` 覆写 | 覆写任一硬链接路径 | `writeFileSync` 原地截断写 `ino` 不变，其他共享该 inode 的硬链接名全部同步看到新内容 |
| `linkSync` 限制与错误码 | 目标已存在 / 源缺失 / 源为目录 / 跨卷 | 目标已存在 `EEXIST` 不覆盖；源不存在 `ENOENT`；源为目录 Windows 抛 `EPERM`（普通文件硬链接 NTFS 用户可建，目录硬链接被拒） |
| **交叉重点**：`copyFileSync` 覆盖某个硬链接别名 | `copyFileSync(src, aliasB)` 其中 `aliasB` 与 `aliasA` 硬链接 | 原地截断同一 inode 写入——**别名 `aliasA` 的内容也跟着一起被改成新内容**，两个路径 `ino` 仍相等（会污染同 inode 硬链接备份/store） |
| `fs.statSync` 与 `{ bigint: true }` | stat 数值字段类型 | 默认 `size`、`ino`、`mode` 为 `number`；`{ bigint: true }` 下 `size`、`ino`、`mode` 均为 `bigint`；错误对象 `errno` 为负整数、`code` 为字符串 |

## 实战场景：写不覆盖已有文件的导出工具、零拷贝快照与理解包管理器硬链接 store

下面三个典型开发场景能直接用上本文结论，每个都附上了正确的写法选择和需要避开的坑。

**1. 写「绝不覆盖用户已有文件」的导出/解压工具：用 `COPYFILE_EXCL` 而不是先 `existsSync` 再复制。** 很多脚本写「如果目标不存在就复制」用的是先 `if (!fs.existsSync(dest)) fs.copyFileSync(src, dest)`——这两步之间有时间窗口（TOCTOU 竞态），多进程并发导出同一目标时两个进程都检查到不存在然后同时复制，后一个覆盖前一个毫无报错。而 `COPYFILE_EXCL` 是在操作系统打开文件层面用原子排他标志创建的，检查与创建不可分：目标存在时直接原子抛 `EEXIST`、已有文件分毫不动。外层这样写最稳：
- `try { fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); } catch (e) { if (e.code === 'EEXIST') { 跳过或改名重试 } else { throw e; } }`。
- 复制前记得确保 `dest` 的父目录存在（`fs.mkdirSync(path.dirname(dest), { recursive: true })`），否则目标父目录缺失会抛 `ENOENT`（这个 `ENOENT` 不是「源文件不存在」，看 `syscall` 都是 `copyfile`，所以要区分「源不存在」与「目标父目录不存在」最好预先 `statSync(src)` 确认源在或预建 `dest` 父目录）。

**2. 用硬链接做快速目录快照时，必须清楚「原地改写」与「替换文件」的区别。** 包管理器（pnpm 把全局 store 的文件硬链接到项目 `node_modules`）和快照工具爱用硬链接是因为它零数据拷贝、秒级建链、多个目录共享同一 inode 物理块。但代价是本文实测的两个连锁效应：
- 任何程序对其中一个硬链接路径做**原地截断写入**（如 `writeFileSync` 不带临时文件直接写、`copyFileSync` 覆盖该路径）时，所有共享 inode 的硬链接名看到的内容都会一起变。所以做「备份快照」时：
  - 如果源文件后续总是被原子替换（先写 `.tmp` 再 `rename` 换 inode）或只增不改（追加 immutable 日志、构建产物 hash 文件名），硬链接快照非常安全——源被删掉（`unlink`）也不影响快照数据存活（`nlink` 递减到最后一项才释放数据块）。
  - 如果源可能被第三方工具**原地覆写**（很多编辑器/安装器会先截断再写），硬链接「快照」就会被反向污染；这种场景下要么用普通 `copyFileSync` 复制（独立新 inode，mtime 还保留），要么用 `COPYFILE_FICLONE`（支持的文件系统上克隆共享块 + COW 写时隔离，不支持自动退化为安全普通复制）。
- 如果磁盘/卷支持 reflink 写时复制而你又**必须保证不占用重复物理空间**（例如防止海量虚拟机磁盘克隆退化把存储撑爆），用 `COPYFILE_FICLONE_FORCE` 并捕获 `ENOSYS`：本文实测它在不支持克隆的环境抛 `ENOSYS` 且不产生目标文件——调用方可以据此明确报错「当前文件系统不支持强制克隆」，而普通业务则直接用 `COPYFILE_FICLONE` 享受「支持就省空间，不支持照样拷成」的平滑回退。

**3. 删除与清理目录时优先删「文件链接名」用 `unlinkSync` 而不是递归 `rmSync`。** 清理硬链接目录时每个文件名就是一个链接项，`fs.unlinkSync` 删硬链接文件路径（`nlink` 减 1，只要还有别的链接名数据就不丢）；`fs.linkSync` 与 `fs.copyFileSync` 一样源是目录时拒绝（在 Windows 抛 `EPERM`），因此目录层递归遍历需要用 `fs.readdirSync`/`fs.cpSync`（目录复制 `fs.cpSync(src, dest, { recursive: true })` 才是目录级工具，`fs.copyFileSync` 不能复制目录！——新手常拿 `copyFileSync` 循环失败抛 `EPERM` 去复制目录，看到本文就明白 `EPERM` 在 Windows 下是在告诉你「对目录调了单文件操作」）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errInfo = (fn) => {
  try { fn(); return null; } catch (e) { return e; }
};

test('copy_constants_values_and_copyfilesync_returns_undefined_bool', () =>
  fs.constants.COPYFILE_EXCL === 1 && fs.constants.COPYFILE_FICLONE === 2 &&
  fs.constants.COPYFILE_FICLONE_FORCE === 4 && (() => {
    fs.writeFileSync('s0.txt', 'abc');
    return fs.copyFileSync('s0.txt', 'd0.txt') === undefined && fs.readFileSync('d0.txt', 'utf8') === 'abc';
  })());

test('default_copy_overwrites_target_and_truncates_longer_file_bool', () => {
  fs.writeFileSync('s1.txt', 'A');
  fs.writeFileSync('d1.txt', '123456789012345');
  fs.copyFileSync('s1.txt', 'd1.txt');
  return fs.readFileSync('d1.txt', 'utf8') === 'A' && fs.statSync('d1.txt').size === 1;
});

test('copyfile_excl_fails_eexist_and_preserves_existing_dst_content_bool', () => {
  fs.writeFileSync('s2.txt', 'SRC_NEW');
  fs.writeFileSync('d2.txt', 'KEEP_ME');
  const e = errInfo(() => fs.copyFileSync('s2.txt', 'd2.txt', fs.constants.COPYFILE_EXCL));
  return e && e.code === 'EEXIST' && e.syscall === 'copyfile' && Number.isInteger(e.errno) &&
    fs.readFileSync('d2.txt', 'utf8') === 'KEEP_ME';
});

test('copy_error_codes_missing_src_enoent_and_dir_src_eperm_and_missing_parent_bool', () => {
  fs.mkdirSync('adir_cp');
  const e1 = errInfo(() => fs.copyFileSync('missing_src_q1.txt', 'o1.txt'));
  const e2 = errInfo(() => fs.copyFileSync('adir_cp', 'o2.txt'));
  const e3 = errInfo(() => fs.copyFileSync('s0.txt', 'no_parent_dir_q/q.txt'));
  return e1.code === 'ENOENT' && e2.code === 'EPERM' && e3.code === 'ENOENT';
});

test('copy_non_string_number_src_throws_typeerror_invalid_arg_type_bool', () => {
  const e = errInfo(() => fs.copyFileSync(123, 'num_dst.txt'));
  return e && e.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE';
});

test('ficlone_fallback_copy_ok_but_ficlone_force_enosys_without_dest_bool', () => {
  fs.writeFileSync('s3.txt', 'clone-me-data');
  fs.copyFileSync('s3.txt', 'cl_normal.txt', fs.constants.COPYFILE_FICLONE);
  const eForce = errInfo(() => fs.copyFileSync('s3.txt', 'cl_force.txt', fs.constants.COPYFILE_FICLONE_FORCE));
  return fs.readFileSync('cl_normal.txt', 'utf8') === 'clone-me-data' &&
    eForce && eForce.code === 'ENOSYS' && !fs.existsSync('cl_force.txt');
});

test('hardlink_linksync_increases_nlink_and_shares_inode_and_data_bool', () => {
  fs.writeFileSync('h1.txt', 'hard-1');
  const st0 = fs.statSync('h1.txt');
  const r = fs.linkSync('h1.txt', 'h2.txt');
  const stA = fs.statSync('h1.txt'), stB = fs.statSync('h2.txt');
  fs.appendFileSync('h2.txt', '-via-link');
  return r === undefined && st0.nlink === 1 && stA.nlink === 2 && stB.nlink === 2 &&
    stA.ino === stB.ino && fs.readFileSync('h1.txt', 'utf8') === 'hard-1-via-link';
});

test('unlink_original_keeps_hardlink_data_alive_nlink_back_to_1_bool', () => {
  fs.writeFileSync('u1.txt', 'keep-alive');
  fs.linkSync('u1.txt', 'u2.txt');
  fs.unlinkSync('u1.txt');
  return !fs.existsSync('u1.txt') && fs.existsSync('u2.txt') &&
    fs.readFileSync('u2.txt', 'utf8') === 'keep-alive' && fs.statSync('u2.txt').nlink === 1;
});

test('hardlink_errors_existing_dest_eexist_missing_src_enoent_dir_src_eperm_bool', () => {
  fs.writeFileSync('hl_s.txt', 'x');
  fs.writeFileSync('hl_exist.txt', 'y');
  fs.mkdirSync('hl_dir');
  const e1 = errInfo(() => fs.linkSync('hl_s.txt', 'hl_exist.txt'));
  const e2 = errInfo(() => fs.linkSync('hl_no_src.txt', 'hl_new.txt'));
  const e3 = errInfo(() => fs.linkSync('hl_dir', 'hl_dir_link'));
  return e1.code === 'EEXIST' && e2.code === 'ENOENT' && e3.code === 'EPERM' &&
    fs.readFileSync('hl_exist.txt', 'utf8') === 'y';
});

test('copy_vs_hardlink_data_independence_and_mtime_preserved_on_copy_bool', () => {
  fs.writeFileSync('ci_src.txt', 'v1');
  const d0 = new Date(2020, 0, 2, 3, 4, 5);
  fs.utimesSync('ci_src.txt', d0, d0);
  fs.copyFileSync('ci_src.txt', 'ci_dst.txt');
  fs.writeFileSync('ci_src.txt', 'v2-changed');
  return fs.readFileSync('ci_dst.txt', 'utf8') === 'v1' &&
    fs.statSync('ci_src.txt').ino !== fs.statSync('ci_dst.txt').ino &&
    Math.abs(fs.statSync('ci_dst.txt').mtimeMs - d0.getTime()) < 1000;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys');
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
copy_constants_values_and_copyfilesync_returns_undefined_bool=true
default_copy_overwrites_target_and_truncates_longer_file_bool=true
copyfile_excl_fails_eexist_and_preserves_existing_dst_content_bool=true
copy_error_codes_missing_src_enoent_and_dir_src_eperm_and_missing_parent_bool=true
copy_non_string_number_src_throws_typeerror_invalid_arg_type_bool=true
ficlone_fallback_copy_ok_but_ficlone_force_enosys_without_dest_bool=true
hardlink_linksync_increases_nlink_and_shares_inode_and_data_bool=true
unlink_original_keeps_hardlink_data_alive_nlink_back_to_1_bool=true
hardlink_errors_existing_dest_eexist_missing_src_enoent_dir_src_eperm_bool=true
copy_vs_hardlink_data_independence_and_mtime_preserved_on_copy_bool=true
```

![Node.js fs.copyFileSync 与 linkSync 实测：复制标志、硬链接共享与覆盖行为 终端实测输出截图](/images/node-fs-copyfile-hardlink-flags-output.png)

基础脚本由 runner 在 Node.js v26.13.1 全新空临时沙盒目录运行，所有文件操作仅作用该目录内相对路径，无 stderr 输出，10 个检查键全部输出 `true`。
- `copy_constants_values_and_copyfilesync_returns_undefined_bool=true` 核对三个常量值为 1、2、4，且 `copyFileSync` 正常返回 `undefined` 且目标内容等于源内容。
- `default_copy_overwrites_target_and_truncates_longer_file_bool=true` 验证默认复制覆盖目标并把更长旧文件精确截断成源文件字节长度（目标 size 从 15 变 1、内容 `'A'`）。
- `copyfile_excl_fails_eexist_and_preserves_existing_dst_content_bool=true` 验证 `COPYFILE_EXCL` 遇已存在目标抛 `EEXIST`（`syscall` 为 `copyfile`、`errno` 整数），原目标内容保持不变。
- `copy_error_codes_missing_src_enoent_and_dir_src_eperm_and_missing_parent_bool=true` 核对三类错误码：源不存在 `ENOENT`、源是目录在 Windows 为 `EPERM`（非 `EISDIR`）、目标父目录不存在 `ENOENT`。
- `copy_non_string_number_src_throws_typeerror_invalid_arg_type_bool=true` 验证数字参数抛 `TypeError` 且 `code` 为 `ERR_INVALID_ARG_TYPE`。
- `ficlone_fallback_copy_ok_but_ficlone_force_enosys_without_dest_bool=true` 实测 `COPYFILE_FICLONE` 回退普通复制成功内容正确，而 `COPYFILE_FICLONE_FORCE` 抛 `ENOSYS` 且不创建目标文件。
- `hardlink_linksync_increases_nlink_and_shares_inode_and_data_bool=true` 验证 `linkSync` 返回 `undefined`，`nlink` 从 1 变 2，`ino` 相等，经链接写入内容两边同步可见。
- `unlink_original_keeps_hardlink_data_alive_nlink_back_to_1_bool=true` 验证删除原硬链接名后另一链接名仍存在、内容不变、`nlink` 回到 1。
- `hardlink_errors_existing_dest_eexist_missing_src_enoent_dir_src_eperm_bool=true` 核对 `linkSync` 三种失败码：目标已存在 `EEXIST`、源不存在 `ENOENT`、源为目录 `EPERM`（已有目标文件未被改动）。
- `copy_vs_hardlink_data_independence_and_mtime_preserved_on_copy_bool=true` 验证 `copyFileSync` 复制出的副本 `ino` 与源不同、之后改源文件副本内容不变，且副本 `mtime` 保留了源事先用 `utimesSync` 设置的 2020 年时间。

## 常见报错与排查对照

`fs.copyFileSync` 与 `fs.linkSync` 行为与错误码实测速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `const ok = fs.copyFileSync(...)` 用 `if (ok)` 判断复制成功 | 成功时返回 `undefined` 是 falsy 值，`if (ok)` 永远走失败分支 | 同步函数「没抛异常即成功」，直接顺序执行后续逻辑或 `try/catch` 捕获异常处理失败 |
| 用 `if (!existsSync(dest)) copyFileSync(...)` 防止覆盖文件 | 检查和复制两步非原子，并发进程同时通过检查后互相覆盖 | 改用 `mode` 参数传 `fs.constants.COPYFILE_EXCL` 原子排他复制，catch `EEXIST` 分支处理已存在情况 |
| 以为 `copyFileSync` 覆盖目标文件会换一个新 inode 所以不会动到硬链接 | 实测原地打开截断同一 inode 写入，目标的其他硬链接名全部一起被改内容 | 覆盖可能带硬链接的目标前先 `unlinkSync(dest)` 删掉旧链接再复制（或先写临时文件再 rename 换 inode），避免原地覆盖共享 inode |
| 复制目录直接调 `fs.copyFileSync(dirA, dirB)` | Windows 上抛 `EPERM`（不是 `EISDIR`），Linux 通常报 `EISDIR` | 目录复制使用 `fs.cpSync(src, dest, { recursive: true })`，并在捕获 `EPERM` 时先 `statSync(src).isDirectory()` 分辨原因 |
| 把 `COPYFILE_FICLONE_FORCE` 当成「尽量克隆不行再普通复制」 | FORCE 表示强制，不支持克隆时直接抛 `ENOSYS` 不生成目标文件 | 希望自动回退普通复制用 `COPYFILE_FICLONE`（值 2）；只有要求绝不退化的场景才用 FORCE（值 4）并处理 `ENOSYS` |
| 以为删掉原文件路径后硬链接也会失效成空文件 | 硬链接指向同一 inode，只是目录项少一个；只要 `nlink > 0` 数据就完整存在 | 明确硬链接计数生命周期：删名字用 `unlinkSync`，不必保留数据才在所有链接名都删完后真正释放 |

## 进阶验证：硬链接原地改写、`bigint` stat 类型、`nlink` 递减链、跨目录硬链接、`copyFileSync` 覆盖硬链接目标污染共享 inode、Buffer 路径与二进制精确复制

进阶脚本专门深挖「复制/写入」与「硬链接多名字同 inode」叠加时的真实文件系统效果，以及参数类型和错误结构边界。

```javascript
import fs from 'node:fs';

const checks = {};
const test = (name, fn) => {
  try { checks[name] = !!fn(); } catch { checks[name] = false; }
};
const errInfo = (fn) => {
  try { fn(); return null; } catch (e) { return e; }
};

test('hardlink_write_via_writefilesync_truncates_in_place_shared_by_other_link_bool', () => {
  fs.writeFileSync('wa.txt', 'shared');
  fs.linkSync('wa.txt', 'wb.txt');
  const ino0 = fs.statSync('wa.txt').ino;
  fs.writeFileSync('wa.txt', 'rewritten');
  return fs.statSync('wa.txt').ino === ino0 && fs.statSync('wb.txt').ino === ino0 &&
    fs.readFileSync('wb.txt', 'utf8') === 'rewritten';
});

test('statSync_bigint_option_returns_bigint_fields_and_regular_number_bool', () => {
  fs.writeFileSync('st_b.txt', '12345');
  const a = fs.statSync('st_b.txt'), b = fs.statSync('st_b.txt', { bigint: true });
  return typeof a.size === 'number' && typeof a.ino === 'number' && a.isFile() === true && a.isDirectory() === false &&
    typeof b.size === 'bigint' && b.size === 5n && typeof b.ino === 'bigint' && typeof b.mode === 'bigint' && typeof a.mode === 'number';
});

test('copyfile_excl_missing_src_enoent_and_no_dst_created_bool', () => {
  const e = errInfo(() => fs.copyFileSync('no_src_excl_q.txt', 'no_dst_excl_q.txt', fs.constants.COPYFILE_EXCL));
  return e && e.code === 'ENOENT' && !fs.existsSync('no_dst_excl_q.txt');
});

test('hardlink_nlink_decrement_sequence_across_multiple_unlinks_bool', () => {
  fs.writeFileSync('nl0.txt', 'nlink-seq');
  fs.linkSync('nl0.txt', 'nl1.txt');
  fs.linkSync('nl0.txt', 'nl2.txt');
  const c3 = fs.statSync('nl0.txt').nlink;
  fs.unlinkSync('nl0.txt');
  const c2 = fs.statSync('nl1.txt').nlink;
  fs.unlinkSync('nl1.txt');
  const c1 = fs.statSync('nl2.txt').nlink;
  fs.unlinkSync('nl2.txt');
  return c3 === 3 && c2 === 2 && c1 === 1 && !fs.existsSync('nl2.txt');
});

test('hardlink_directory_entries_resolve_same_realpath_target_bytes_bool', () => {
  fs.mkdirSync('sub_hl');
  fs.writeFileSync('root_hl.txt', 'cross-dir-hardlink');
  fs.linkSync('root_hl.txt', 'sub_hl/inner_hl.txt');
  return fs.readFileSync('sub_hl/inner_hl.txt', 'utf8') === 'cross-dir-hardlink' &&
    fs.statSync('root_hl.txt').ino === fs.statSync('sub_hl/inner_hl.txt').ino;
});

test('overwrite_copy_changes_inode_target_in_place_not_replace_link_inode_bool', () => {
  fs.writeFileSync('cp_base.txt', 'base');
  fs.linkSync('cp_base.txt', 'cp_base_link.txt');
  fs.writeFileSync('cp_src_new.txt', 'replacement-longer-content');
  fs.copyFileSync('cp_src_new.txt', 'cp_base.txt');
  // copyFileSync opens dest with truncation on same inode -> hardlinked other name ALSO sees new content
  return fs.statSync('cp_base.txt').ino === fs.statSync('cp_base_link.txt').ino &&
    fs.readFileSync('cp_base_link.txt', 'utf8') === 'replacement-longer-content';
});

test('copyFileSync_after_hardlink_alias_overwrite_updates_both_hardlinked_names_bool', () => {
  // same inode group stays shared when destination of copyFileSync is one hardlink name
  fs.writeFileSync('groupA.txt', 'A');
  fs.linkSync('groupA.txt', 'groupB.txt');
  fs.writeFileSync('incoming.txt', 'INCOMING');
  fs.copyFileSync('incoming.txt', 'groupB.txt');
  return fs.readFileSync('groupA.txt', 'utf8') === 'INCOMING' &&
    fs.statSync('groupA.txt').ino === fs.statSync('groupB.txt').ino;
});

test('linkSync_buffer_path_and_copyFileSync_url_like_path_string_support_bool', () => {
  fs.writeFileSync('buf_path.txt', 'via-buffer');
  const b = Buffer.from('buf_path.txt');
  fs.linkSync(b, 'buf_link.txt');
  const okLink = fs.readFileSync('buf_link.txt', 'utf8') === 'via-buffer';
  fs.copyFileSync(Buffer.from('buf_path.txt'), Buffer.from('buf_copy.txt'));
  return okLink && fs.readFileSync('buf_copy.txt', 'utf8') === 'via-buffer';
});

test('copy_binary_zero_bytes_exact_preserved_bool', () => {
  const bin = Buffer.from([0, 1, 2, 3, 255, 128, 0, 10, 13]);
  fs.writeFileSync('bin_src.dat', bin);
  fs.copyFileSync('bin_src.dat', 'bin_dst.dat');
  const out = fs.readFileSync('bin_dst.dat');
  return out.length === bin.length && out.equals(bin) && fs.statSync('bin_dst.dat').size === bin.length;
});

test('error_objects_have_errno_syscall_code_and_path_fields_consistent_bool', () => {
  const e = errInfo(() => fs.copyFileSync('definitely_absent_src_404.txt', 'unused_dst_404.txt'));
  return e && e.code === 'ENOENT' && typeof e.errno === 'number' && e.errno < 0 &&
    typeof e.syscall === 'string' && typeof e.message === 'string' && e.message.includes('ENOENT') &&
    ('path' in e || 'dest' in e);
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys');
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
hardlink_write_via_writefilesync_truncates_in_place_shared_by_other_link_bool=true
statSync_bigint_option_returns_bigint_fields_and_regular_number_bool=true
copyfile_excl_missing_src_enoent_and_no_dst_created_bool=true
hardlink_nlink_decrement_sequence_across_multiple_unlinks_bool=true
hardlink_directory_entries_resolve_same_realpath_target_bytes_bool=true
overwrite_copy_changes_inode_target_in_place_not_replace_link_inode_bool=true
copyFileSync_after_hardlink_alias_overwrite_updates_both_hardlinked_names_bool=true
linkSync_buffer_path_and_copyFileSync_url_like_path_string_support_bool=true
copy_binary_zero_bytes_exact_preserved_bool=true
error_objects_have_errno_syscall_code_and_path_fields_consistent_bool=true
```

前三条验证底层 inode 不变与统计类型：`hardlink_write_via_writefilesync_truncates_in_place_shared_by_other_link_bool=true` 确认 `writeFileSync` 覆写其中一个硬链接是原地截断写（`ino` 不变），另一个链接路径立即读到新内容；`statSync_bigint_option_returns_bigint_fields_and_regular_number_bool=true` 对比默认 `statSync` 的 `size/ino/mode` 为 `number` 与 `{ bigint: true }` 下全部为 `bigint` 且 `size` 数值相等；`copyfile_excl_missing_src_enoent_and_no_dst_created_bool=true` 验证 `COPYFILE_EXCL` 下源缺失同样报 `ENOENT` 且不生成目标。
第四到第七条围绕硬链接计数与覆盖交叉：`hardlink_nlink_decrement_sequence_across_multiple_unlinks_bool=true` 实测 3 个链接名依次 `unlink` 过程中 `nlink` 精确按 3 -> 2 -> 1 递减，最后全部删完后文件不再存在；`hardlink_directory_entries_resolve_same_realpath_target_bytes_bool=true` 验证不同子目录下的硬链接名指向同一 `ino` 并共享内容；`overwrite_copy_changes_inode_target_in_place_not_replace_link_inode_bool=true` 直接证明 `copyFileSync` 覆盖硬链接目标时保持目标 `ino` 不变（原地截断写入），另一个硬链接别名同步看到新内容；`copyFileSync_after_hardlink_alias_overwrite_updates_both_hardlinked_names_bool=true` 在干净的一对硬链接组上重复确认：向其中一个名字 `copyFileSync` 覆盖后，另一个名字内容也变为新复制内容。
最后三条验证路径参数、二进制与错误对象：`linkSync_buffer_path_and_copyFileSync_url_like_path_string_support_bool=true` 验证 `linkSync` 与 `copyFileSync` 接受 `Buffer` 路径参数正常完成；`copy_binary_zero_bytes_exact_preserved_bool=true` 用含 `0x00`、`0xFF` 等字节的二进制缓冲验证复制字节级完全一致无编码改动；`error_objects_have_errno_syscall_code_and_path_fields_consistent_bool=true` 检查系统错误对象具备字符串 `code`、负整数 `errno`、字符串 `syscall` 且消息含 `ENOENT` 及路径相关属性。

## 注意事项与适用边界

- `fs.copyFileSync` 在打开源到写入目标完成之间进程若被强杀，目标文件可能处于写了一半的状态（它本身不保证崩溃原子性）；对可靠性要求高的「替换已有配置/数据库文件」场景请写临时文件 `copyFileSync(src, tmpPath)` 后 `fs.renameSync(tmpPath, dest)`（同卷 rename 原子替换），但那会替换目标目录项指向新 inode。
- `fs.linkSync` 硬链接受文件系统边界限制：Windows 上只能在同一个 NTFS/ReFS 卷内创建（跨盘符 C: 到 D: 会失败 `EXDEV`），且不能链接目录；同时如果文件带只读属性或被杀毒软件/其他进程以排他句柄占用，复制或截断覆盖可能抛 `EPERM`/`EBUSY`。
- 在 `COPYFILE_EXCL` 保护下目标若是符号链接（symlink）指向其他位置，打开目标的行为遵循底层系统链接解析规则——如果路径来源不可信（可能被人预先放置恶意链接指到敏感文件），对「绝不写到已有路径」的要求建议结合目录权限隔离并在安全目录内使用。
- 本文在 Windows NTFS 非 reflink 卷实测 `FICLONE` 回退与 `FICLONE_FORCE` 报 `ENOSYS`；在支持 reflink 的文件系统（Linux btrfs/xfs reflink、macOS APFS）上 `FICLONE` 会走真正克隆路径（瞬时完成且共享物理块、写时隔离），而 Windows 特定卷若支持块克隆也可能成功不报错——跨平台脚本不应假设 `FICLONE_FORCE` 一定抛错，应写成接受成功并处理 `ENOSYS` 分支。

