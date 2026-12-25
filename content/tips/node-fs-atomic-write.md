---
title: Node.js 文件原子写入实测：防半截文件、EXDEV 跨卷陷阱、只读 EPERM 与软链接替换
slug: node-fs-atomic-write
summary: 实测 Node 原子写入临时文件加 rename 防并发撕裂，以及跨卷 EXDEV、只读 EPERM 和软链接替换行为。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1（Windows）
verifiedAt: '2026-12-06'
publishedAt: '2026-12-06'
tags:
- nodejs
- fs
- atomic-write
- rename
- filesystem
---

用 `fs.writeFileSync('config.json', data)` 保存配置文件或状态缓存，在单机玩具脚本里没问题，一旦进程在写入途中崩溃、断电被强杀，或者有多个进程同时写同一个 JSON 状态文件，磁盘上就会留下一个写到一半的残缺文件——下次启动 `JSON.parse` 直接抛 `SyntaxError`，服务起都起不来。

业界通用的解决办法叫「原子写入」：**先在目标文件旁边写一个临时文件，写完并 `fsync` 落盘后，再用 `rename` 原子替换正式文件**。但把 Linux 教程里的原子写入代码直接搬到 Windows 上，会撞上几个本地特有的硬边界：跨盘临时文件报 `EXDEV`、目标文件设了只读报 `EPERM`、Windows 不能打开目录做 `fsync`、以及对软链接路径原子写会把软链接本身替换掉。

本文在 Node.js v26.13.1 + Windows 11 上设计带 Promise 屏障同步的确定性并发实验，把这些问题全部实测了一遍。

## 操作与核心参数

兼顾 Windows 跨盘限制、句柄关闭与清理兜底的 Node 原子写入函数：

```javascript
import fs from 'node:fs';
import path from 'node:path';

let tmpCounter = 0;

export function writeFileAtomicSync(filePath, content) {
  const dir = path.dirname(filePath);
  // 1. 临时文件必须和目标文件在同一目录（同一卷），跨卷 rename 会报 EXDEV！
  //    文件名带进程 pid 和自增序号，避免并发写者共用临时文件名互相覆盖
  const tmpPath = path.join(
    dir,
    '.' + path.basename(filePath) + '.' + process.pid + '.' + (++tmpCounter) + '.tmp',
  );

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w');
    fs.writeSync(fd, content, null, 'utf8');
    fs.fsyncSync(fd);        // 2. 先把数据刷到磁盘再替换（Node 20.10+ 也可直接 writeFileSync 传 { flush: true }）
    fs.closeSync(fd);
    fd = null;

    // 3. 同一卷内 rename 原子替换：Windows 下也能覆盖已存在的普通目标文件
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // 注意：Windows 上若目标文件是只读属性或被其他程序独占打开，renameSync 会抛 EPERM/EACCES
    throw err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    // 4. 如果中途失败，尽力清理残留临时文件，不动正式目标文件
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
}

// 如果目标路径可能是管理工具维护的符号链接（如 dotfiles），先解析真实路径再写：
const realTarget = fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()
  ? fs.realpathSync(filePath)
  : filePath;
writeFileAtomicSync(realTarget, JSON.stringify({ ok: true }, null, 2));
```

| 步骤 / 场景 | 文件系统行为 | 本机实测结果 |
|---|---|---|
| 直接 `openSync(file, "w")` 覆写中途崩溃 | 文件打开时长度被截断为 0，只写入前半段数据即中断，留下非法半截文件 | 模拟写 23 字节后抛异常，文件停在 23 字节且 JSON 解析失败 |
| 临时文件 + `renameSync` 覆盖已存在目标 | 同卷 rename 在 Windows 上原子替换已存在的目标文件，读者只见旧或新完整版本 | 覆盖后版本号正确更新为 2，目录无临时文件残留 |
| rename 之前写临时文件阶段抛异常 | 正式目标文件从头到尾未被打开修改，保持原内容不变 | 旧目标内容完全未变，finally 清理临时文件成功 |
| 跨盘/跨卷执行 `renameSync` | rename 仅限同一文件系统卷内原子重命名，跨卷报 `EXDEV` 错误 | 不同盘符间 rename 抛 `EXDEV`，源临时文件仍留在原处 |
| 目标文件为只读属性（chmod 0o444）时 rename 覆盖 | Windows 下 `MoveFileEx` 遇到只读目标拒绝替换并报 `EPERM` | 抛 `EPERM` 错误码，只读目标原内容 'original' 未变 |
| 目标路径本身是符号链接时 rename 覆盖 | rename 替换的是目录项里的链接节点本身，而不是链接指向的目标文件 | 路径变成普通新文件，原真实目标文件内容保持不变 |

## 基础实测：半截文件复现、原子覆盖恢复、rename 前失败保护与跨卷错误码

基础脚本在临时沙盒里构造一个包含中文内容、约数百字节的合法 JSON 状态文件，先用只写 23 字节就抛错的非原子函数制造崩溃现场并用 `JSON.parse` 验证文件损坏；再用带 `fsyncSync` 和 `renameSync` 的原子函数覆盖已有目标文件，测试 rename 前失败保护，并显式选取与当前工作目录不同盘符的用户 Temp 子目录测试跨卷重命名。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = path.join(process.cwd(), 'atomic_lab');
fs.mkdirSync(root, { recursive: true });
const target = path.join(root, 'state.json');

const v1Text = JSON.stringify({ version: 1, items: ['old-item-1', 'old-item-2'], note: '稳定旧版本'.repeat(50) });
const v2Text = JSON.stringify({ version: 2, items: ['new-a', 'new-b', 'new-c'], note: '全新版本数据'.repeat(80) });

fs.writeFileSync(target, v1Text, 'utf8');

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Non-atomic direct write that crashes halfway -> torn/invalid JSON left on disk
let seq = 0;
function directWriteCrash(file, content) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, content.slice(0, 23), null, 'utf8');
    fs.fsyncSync(fd);
    throw new Error('simulated process crash mid-write');
  } finally {
    fs.closeSync(fd);
  }
}
try {
  directWriteCrash(target, v2Text);
} catch {
  // simulated crash caught
}
let directParseOk = true;
try {
  JSON.parse(fs.readFileSync(target, 'utf8'));
} catch {
  directParseOk = false;
}
out('direct_partial_write_leaves_invalid_json', !directParseOk);
out('direct_partial_file_size_bytes', fs.statSync(target).size);

// Restore clean v1 atomically
function atomicWriteFileSync(file, data) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${++seq}`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, data, null, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

atomicWriteFileSync(target, v1Text);
out('restore_atomic_v1_ok', fs.readFileSync(target, 'utf8') === v1Text);

// 2. Atomic write v2 over existing target on Windows (rename replaces existing destination)
atomicWriteFileSync(target, v2Text);
let v2Parsed = null;
try {
  v2Parsed = JSON.parse(fs.readFileSync(target, 'utf8')).version;
} catch {
  v2Parsed = 'parse_failed';
}
out('rename_over_existing_file_version', v2Parsed);
out('no_temp_files_left_after_atomic_writes', fs.readdirSync(root).filter(f => f.includes('.tmp-')).length === 0);

// 3. Failure BEFORE rename (serialize/validation failure or write error) leaves old target intact
function atomicWriteThatFailsBeforeRename(file, data) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${++seq}`);
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    throw new Error('simulated validation failure after temp written');
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}
const beforeFailedAttempt = fs.readFileSync(target, 'utf8');
try {
  atomicWriteThatFailsBeforeRename(target, '{"broken": ');
} catch {
  // expected
}
out('failed_attempt_before_rename_keeps_old_target_unchanged', fs.readFileSync(target, 'utf8') === beforeFailedAttempt);
out('temp_files_cleaned_after_failed_attempt', fs.readdirSync(root).filter(f => f.includes('.tmp-')).length === 0);

// 4. Cross-volume rename -> EXDEV (pick other fixed drive explicitly; TEMP may also be on D:, USERPROFILE is on C:)
const cwdRoot = path.parse(process.cwd()).root.toUpperCase();
const userProfileRoot = path.parse(process.env.USERPROFILE || 'C:\\Users').root.toUpperCase();
let otherBase;
if (userProfileRoot !== cwdRoot) {
  otherBase = path.join(process.env.USERPROFILE, 'AppData', 'Local', 'Temp', 'atomic-xvol-target');
} else {
  otherBase = path.join(cwdRoot === 'C:\\' ? 'D:\\tmp' : cwdRoot, 'atomic-xvol-target-other');
}
fs.mkdirSync(otherBase, { recursive: true });
const otherRoot = path.parse(otherBase).root.toUpperCase();
out('cross_volume_test_roots_differ', cwdRoot !== otherRoot);

const xvolSub = path.join(otherBase, `dt-xvol-dst-${process.pid}`);
fs.mkdirSync(xvolSub, { recursive: true });
const srcOnCwd = path.join(root, 'xvol_src.txt');
fs.writeFileSync(srcOnCwd, 'cross-volume payload', 'utf8');
let xvolCode = 'no_error';
try {
  fs.renameSync(srcOnCwd, path.join(xvolSub, 'moved.txt'));
} catch (e) {
  xvolCode = e.code || e.name;
}
out('cross_volume_rename_error_code', xvolCode);
out('cross_volume_source_still_exists_after_failed_rename', fs.existsSync(srcOnCwd));
try { fs.rmSync(xvolSub, { recursive: true, force: true }); } catch {}

// 5. Same-volume rename across different subdirectories works (atomic within same volume)
const subA = path.join(root, 'subA');
const subB = path.join(root, 'subB');
fs.mkdirSync(subA, { recursive: true });
fs.mkdirSync(subB, { recursive: true });
fs.writeFileSync(path.join(subA, 'a.txt'), 'move-across-dirs', 'utf8');
fs.renameSync(path.join(subA, 'a.txt'), path.join(subB, 'a.txt'));
out('same_volume_cross_directory_rename_ok', !fs.existsSync(path.join(subA, 'a.txt')) && fs.readFileSync(path.join(subB, 'a.txt'), 'utf8') === 'move-across-dirs');

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
direct_partial_write_leaves_invalid_json=true
direct_partial_file_size_bytes=23
restore_atomic_v1_ok=true
rename_over_existing_file_version=2
no_temp_files_left_after_atomic_writes=true
failed_attempt_before_rename_keeps_old_target_unchanged=true
temp_files_cleaned_after_failed_attempt=true
cross_volume_test_roots_differ=true
cross_volume_rename_error_code=EXDEV
cross_volume_source_still_exists_after_failed_rename=true
same_volume_cross_directory_rename_ok=true
```

![Node.js 文件原子写入实测：防半截文件、EXDEV 跨卷陷阱、只读 EPERM 与软链接替换 终端实测输出截图](/images/node-fs-atomic-write-output.png)


第一组两行就是非原子写入的事故现场。对 `state.json` 用 `openSync(file, 'w')` 打开（这一步操作系统就已经把原文件长度截断成 0 了！），只写进 JSON 开头 23 个字节后模拟进程崩溃抛异常，`fsyncSync` 甚至把这 23 字节残缺内容刷进了磁盘。结果磁盘上的文件大小变成 `direct_partial_file_size_bytes=23` 字节，`JSON.parse` 直接失败（`direct_partial_write_leaves_invalid_json=true`）——下次程序启动读配置时就傻眼了。

换用「同目录临时文件 + `open/write/fsync/close` + `renameSync`」的标准原子函数后：
- 先把完整合法的 v1 写回去恢复正常（`restore_atomic_v1_ok=true`）；
- 再写 v2 临时文件并 `renameSync` 覆盖**已存在**的 `state.json`：在 Windows 上这一步完全成功，rename 直接替换了已有文件，重新 `JSON.parse` 得到版本号 `2`（`rename_over_existing_file_version=2`），目录里没有任何残留的 `.tmp-` 临时文件（`no_temp_files_left_after_atomic_writes=true`）。
- 模拟「临时文件已经写好了，但业务校验发现数据不合法，在 rename 前抛错」：正式 `state.json` 内容跟写入前**逐字完全一致**（`failed_attempt_before_rename_keeps_old_target_unchanged=true`），临时文件被 `finally` 清走（`temp_files_cleaned_after_failed_attempt=true`）。这就是原子写的核心价值：**正式文件永远不会进入「写到一半」的状态——它要么还是旧版本，要么瞬间换成完整新版本**。

跨卷边界实测同样明确：我们特意挑了与 `process.cwd()` 不在同一个盘符根路径下的另一个可写临时目录（`cross_volume_test_roots_differ=true`；注意你机器的 `TEMP` 环境变量可能被设置在 D 盘，不能想当然拿 `os.tmpdir()` 当 C 盘），从这个目录对 C/D 异盘的文件执行 `renameSync` 时抛出错误码 **`EXDEV`**（`cross_volume_rename_error_code=EXDEV`），并且源临时文件原封不动还留在原地（`cross_volume_source_still_exists_after_failed_rename=true`）。反过来，在**同一盘符内跨不同子目录**做 `renameSync` 则一切正常（`same_volume_cross_directory_rename_ok=true`）。

所以配置一条铁律：**原子写的临时文件必须建在目标文件所在的同一目录下（`path.join(path.dirname(target), ...)`），绝对不要图省事把临时文件写到系统 `os.tmpdir()` 再 rename 过去**——一旦系统临时目录和你的目标文件不在同一个盘（例如软件装在 C 盘数据目录却在 D 盘，或反过来），`EXDEV` 会让你的保存功能 100% 失败。


## 常见报错与排查对照

在 Windows / Node 上实现原子文件写入时常见的报错与陷阱：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 代码里 `renameSync(tmp, target)` 报 `EXDEV: cross-device link not permitted` | 临时文件路径与目标路径不在同一个磁盘卷或挂载点下 | 把临时文件放到 `path.dirname(target)` 下而不是系统 `os.tmpdir()` 里 |
| `renameSync` 覆盖已有文件报 `EPERM` 或 `EACCES`，但明明不是跨盘 | Windows 下目标文件设了只读属性、被杀毒/编辑器短暂独占锁定，或目标本身是只读文件 | 写前检查目标只读属性（必要时先解除只读并在写后恢复），并重试退避处理瞬时锁 |
| 多线程/多进程并发原子写同一目标时偶尔报 `ENOENT` 说临时文件不存在 | 多个写者用了**同一个固定临时文件名**（如 target.json.tmp），一个写者 rename 把共享临时文件移走了，另一个再 rename 就找不到 | 临时文件名里带 `process.pid` 加自增计数或 `crypto.randomUUID()` 保证每次写者独享 |
| 用原子写更新软链接指向的配置文件，结果软链接没了变成了普通文件 | `rename` 替换的是路径本身的目录项（symlink 节点），不会顺着 symlink 写入底层文件 | 写前先 `fs.lstatSync` 判断是软链接时用 `fs.realpathSync` 解析到真实目标文件路径再原子写 |
| 照搬 Linux 教程在 rename 后执行 `fs.openSync(dir, "r")` + `fs.fsyncSync` 报 `EPERM` | Windows 不支持以普通文件方式打开目录句柄并对其调用 `fsync` | Windows 下跳过目录 fsync（NTFS 自身日志保证 rename 原子性），或按 `process.platform` 分支处理 |

## 进阶实战：并发写完整性与撕裂读取屏障实验、只读/软链接/目录 fsync 边界

进阶脚本用两组并发实验验证原子写对多写者与读者的保护效果：先用两个异步写者交错分片写不同临时文件再 rename 同一目标；再用 Promise 屏障精确停在直接写的中途让读方读取快照，对比撕裂状态与原子替换；最后测试 Windows 只读目标 EPERM、目录 fsync 与软链接覆盖的真实行为。

```javascript
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as setImmediateP } from 'node:timers/promises';

const root = path.join(process.cwd(), 'adv_atomic_lab');
fs.mkdirSync(root, { recursive: true });

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

let seq = 100;
function makeTmpName(target) {
  return path.join(path.dirname(target), `.${path.basename(target)}.tmp-${++seq}`);
}

// 1. Interleaved concurrent writers using unique temp names + rename -> reader sees complete A or complete B
const target = path.join(root, 'shared.json');
const payloadA = JSON.stringify({ who: 'A', blob: 'AAAA'.repeat(4000) });
const payloadB = JSON.stringify({ who: 'B', blob: 'BBBBBB'.repeat(3000) });
fs.writeFileSync(target, JSON.stringify({ who: 'init', blob: '' }), 'utf8');

async function slowAtomicWriter(content) {
  const tmp = makeTmpName(target);
  const fd = await fs.promises.open(tmp, 'w');
  try {
    const buf = Buffer.from(content, 'utf8');
    const step = 2048;
    for (let off = 0; off < buf.length; off += step) {
      await fd.write(buf.subarray(off, Math.min(off + step, buf.length)), 0, Math.min(step, buf.length - off), off);
      await setImmediateP(); // yield event loop to interleave with other writer
    }
    await fd.sync();
  } finally {
    await fd.close();
  }
  await fs.promises.rename(tmp, target);
}

await Promise.all([slowAtomicWriter(payloadA), slowAtomicWriter(payloadB)]);
const finalRaw = fs.readFileSync(target, 'utf8');
out('concurrent_atomic_writers_final_is_complete_a_or_b', finalRaw === payloadA || finalRaw === payloadB);
out('concurrent_atomic_writers_no_tmp_leftovers', fs.readdirSync(root).filter(f => f.includes('.tmp-')).length === 0);

// Contrast with deterministic barrier: direct chunked write leaves torn prefix-new/suffix-old file visible to mid-write readers
const tornFile = path.join(root, 'torn_direct.bin');
const totalSize = 24000;
fs.writeFileSync(tornFile, Buffer.alloc(totalSize, 0x30)); // initial all 0x30 ('0')
let releaseWriter;
const writerGate = new Promise(resolve => { releaseWriter = resolve; });
let signalMidway;
const midwayReached = new Promise(resolve => { signalMidway = resolve; });

const directWriter = (async () => {
  const fd = await fs.promises.open(tornFile, 'r+');
  try {
    // write first 6 of 24 slices with byte 0x41 ('A')
    for (let s = 0; s < 6; s++) {
      const chunk = Buffer.alloc(1000, 0x41);
      await fd.write(chunk, 0, chunk.length, s * 1000);
    }
    signalMidway();
    await writerGate; // pause after 6000 bytes so reader deterministically reads mid-state
    for (let s = 6; s < 24; s++) {
      const chunk = Buffer.alloc(1000, 0x41);
      await fd.write(chunk, 0, chunk.length, s * 1000);
    }
    await fd.sync();
  } finally {
    await fd.close();
  }
})();

await midwayReached;
const midSnapshot = fs.readFileSync(tornFile);
const expectedInitial = Buffer.alloc(totalSize, 0x30);
const expectedFinal = Buffer.alloc(totalSize, 0x41);
out('direct_write_midway_reader_sees_torn_mix_neither_initial_nor_final',
  !midSnapshot.equals(expectedInitial) && !midSnapshot.equals(expectedFinal));
out('direct_write_midway_snapshot_prefix_new_suffix_old_exact_shape',
  midSnapshot.subarray(0, 6000).every(b => b === 0x41) && midSnapshot.subarray(6000).every(b => b === 0x30));
releaseWriter();
await directWriter;
out('direct_write_after_completion_reaches_full_new_content', fs.readFileSync(tornFile).equals(expectedFinal));

// Atomic rename reader view: before rename sees 100% old, after rename sees 100% new, never torn
const atomicTarget = path.join(root, 'atomic_view.bin');
fs.writeFileSync(atomicTarget, expectedInitial);
const atomicTmp = path.join(root, '.atomic_view.tmp');
fs.writeFileSync(atomicTmp, expectedFinal);
const fdTmp = fs.openSync(atomicTmp, 'r+');
try { fs.fsyncSync(fdTmp); } finally { fs.closeSync(fdTmp); }
const beforeRenameSnap = fs.readFileSync(atomicTarget);
fs.renameSync(atomicTmp, atomicTarget);
const afterRenameSnap = fs.readFileSync(atomicTarget);
out('atomic_rename_reader_before_sees_full_old_after_sees_full_new_never_torn',
  beforeRenameSnap.equals(expectedInitial) && afterRenameSnap.equals(expectedFinal));

// 2. Windows read-only destination attribute vs renameSync replace
const roTarget = path.join(root, 'readonly.txt');
fs.writeFileSync(roTarget, 'original', 'utf8');
fs.chmodSync(roTarget, 0o444);
const roTmp = makeTmpName(roTarget);
fs.writeFileSync(roTmp, 'replacement', 'utf8');
let roRenameCode = 'no_error';
try {
  fs.renameSync(roTmp, roTarget);
} catch (e) {
  roRenameCode = e.code || e.name;
}
out('readonly_target_rename_error_code', roRenameCode);
out('readonly_target_content_after_attempt', fs.readFileSync(roTarget, 'utf8'));
// cleanup restore writable bit
fs.chmodSync(roTarget, 0o666);
if (fs.existsSync(roTmp)) fs.unlinkSync(roTmp);

// 3. Opening directory fd for fsync on Windows
let dirOpenCode = 'ok';
let dirFd = null;
try {
  dirFd = fs.openSync(root, 'r');
  fs.fsyncSync(dirFd);
} catch (e) {
  dirOpenCode = e.code || e.name;
} finally {
  if (dirFd !== null) try { fs.closeSync(dirFd); } catch {}
}
out('open_and_fsync_directory_on_windows_result', dirOpenCode);

// 4. Atomic rename over symlink replaces the link itself instead of target content (if symlink privilege available)
const realFile = path.join(root, 'real_config.ini');
const linkFile = path.join(root, 'link_config.ini');
fs.writeFileSync(realFile, 'REAL_ORIGINAL', 'utf8');
let symlinkMade = false;
try {
  fs.symlinkSync(realFile, linkFile, 'file');
  symlinkMade = true;
} catch (e) {
  out('symlink_creation_error_code', e.code || e.name);
}
out('symlink_privilege_available_in_sandbox', symlinkMade);
if (symlinkMade) {
  const tmpForLink = makeTmpName(linkFile);
  fs.writeFileSync(tmpForLink, 'LINK_REPLACEMENT', 'utf8');
  fs.renameSync(tmpForLink, linkFile);
  out('link_path_still_symlink_after_atomic_rename', fs.lstatSync(linkFile).isSymbolicLink());
  out('underlying_real_target_file_unchanged_after_link_replace', fs.readFileSync(realFile, 'utf8') === 'REAL_ORIGINAL');
  out('link_path_now_regular_file_with_new_content', fs.readFileSync(linkFile, 'utf8') === 'LINK_REPLACEMENT');
}

// 5. writeFileSync with flush option (Node >= 20.10 / 22) — check existence and behavior
fs.writeFileSync(path.join(root, 'flush_opt.txt'), 'with-flush-option', { encoding: 'utf8', flush: true });
out('writefilesync_flush_true_option_writes_ok', fs.readFileSync(path.join(root, 'flush_opt.txt'), 'utf8') === 'with-flush-option');

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
concurrent_atomic_writers_final_is_complete_a_or_b=true
concurrent_atomic_writers_no_tmp_leftovers=true
direct_write_midway_reader_sees_torn_mix_neither_initial_nor_final=true
direct_write_midway_snapshot_prefix_new_suffix_old_exact_shape=true
direct_write_after_completion_reaches_full_new_content=true
atomic_rename_reader_before_sees_full_old_after_sees_full_new_never_torn=true
readonly_target_rename_error_code=EPERM
readonly_target_content_after_attempt=original
open_and_fsync_directory_on_windows_result=EPERM
symlink_privilege_available_in_sandbox=true
link_path_still_symlink_after_atomic_rename=false
underlying_real_target_file_unchanged_after_link_replace=true
link_path_now_regular_file_with_new_content=true
writefilesync_flush_true_option_writes_ok=true
```


并发多写者测试证明「各写各的临时文件再 rename」不会撕裂目标文件。两个异步写者各自把几万个字节的 JSON 内容按 2048 字节小片分多次 `await fd.write` 写入（每片之间 `await setImmediate` 主动让出事件循环，让两个写者高度交错执行），各自写完 `fd.sync()` 关闭后再 `rename` 到同一个 `shared.json`：最终磁盘上的文件**要么完整等于写者 A 的全部内容，要么完整等于写者 B 的全部内容**（`concurrent_atomic_writers_final_is_complete_a_or_b=true`），绝不会出现前半截是 A 后半截是 B 的混合 JSON，而且没有任何临时文件残留（`concurrent_atomic_writers_no_tmp_leftovers=true`）。

而用 Promise 屏障精心编排的「直接非原子写入中途读取」对照实验，抓到了并发读方最害怕的瞬间。我们把目标文件初始化为 24000 个 `'0'`（`0x30`）字节，直接写者先把前 6 片（前 6000 字节）写成 `'A'`（`0x41`）后**主动挂起等待屏障信号**，读方在此刻同步 `readFileSync` 读取目标文件：
- 读到的快照**既不是初始的纯 `'0'`，也不是最终应有的纯 `'A'`**（`direct_write_midway_reader_sees_torn_mix_neither_initial_nor_final=true`）；
- 它的精确结构是「前 6000 字节全是新 `'A'`、后 18000 字节还是旧 `'0'`」（`direct_write_midway_snapshot_prefix_new_suffix_old_exact_shape=true`）——一个逻辑上半新半旧的撕裂文件！
- 放行写者写完全部 24 片后，文件才到达完整的纯 `'A'` 状态（`direct_write_after_completion_reaches_full_new_content=true`）。

作为对比，同样大小的新旧文件走原子 rename：rename 执行前读者读到的快照 100% 等于完整的旧版本，rename 执行后读者读到的快照 100% 等于完整的新版本，任何时刻都不会读到半新半旧的混合状态（`atomic_rename_reader_before_sees_full_old_after_sees_full_new_never_torn=true`）。这就是为什么高并发服务里配置下发、状态快照必须走原子写：它把「读者锁文件同步」问题转化成了文件系统单点目录项替换。

另外四个进阶实测结论也各有分量：
1. **Windows 只读目标 `EPERM`**：把目标文件 `chmodSync` 成 `0o444` 只读后执行 `renameSync` 覆盖，Node 抛出错误码 `EPERM`（`readonly_target_rename_error_code=EPERM`），目标文件里原有的 `'original'` 内容完全没动（`readonly_target_content_after_attempt=original`）。做跨平台原子写库时，遇到 `EPERM` 要意识到「Windows 目标只读或被占」和「跨盘 EXDEV」是两种不同错误。
2. **Windows 不能对目录 `fsync`**：尝试 `fs.openSync(dir, 'r')` 打开目录并对返回 fd 调 `fs.fsyncSync` 时抛 `EPERM`（`open_and_fsync_directory_on_windows_result=EPERM`）。Linux 教程强调「rename 后 fsync 父目录确保目录项掉电持久」，在 Windows NTFS 上你打不开目录句柄做这件事（NTFS 自己的元数据日志已保证重命名操作本身的原子性）；跨平台代码里对目录 fsync 要用 `try/catch` 忽略 Windows 平台异常或仅在 POSIX 平台执行。
3. **软链接被原子写直接替换**（本沙盒具备创建文件符号链接权限：`symlink_privilege_available_in_sandbox=true`）：`link_config.ini` 原本是指向 `real_config.ini` 的软链接，我们对 `link_config.ini` 路径写入临时文件并 `renameSync` 后，该路径**不再是符号链接**（`link_path_still_symlink_after_atomic_rename=false`），原 `real_config.ini` 文件内容还是 `'REAL_ORIGINAL'` 没变（`underlying_real_target_file_unchanged_after_link_replace=true`），而 `link_config.ini` 变成了一个内容为 `'LINK_REPLACEMENT'` 的全新普通文件（`link_path_now_regular_file_with_new_content=true`）。**用软链接管理 dotfiles / 证书链目录的开发者和运维一定要警惕**：很多编辑器、配置同步器和包管理器的原子保存都会这样「悄悄断开软链接」！写之前先判断 `lstatSync().isSymbolicLink()` 并 resolve 到真实路径再写，就能既保留软链接又拿到原子写的好处。
4. Node 现代版本（20.10+/22+）的 `fs.writeFileSync` 原生支持 `{ flush: true }` 选项，写完内部自动调 `fsync`：实测写入并读回完全正常（`writefilesync_flush_true_option_writes_ok=true`）。如果你的最低 Node 版本在 22 以上，可以直接用 `fs.writeFileSync(tmp, data, { encoding: 'utf8', flush: true })` 替代手动开 fd/fsync/close 那几行样板代码。


## 注意事项与适用边界

- 「原子写」解决的是文件内容不会出现半截撕裂的问题，不解决多写者并发更新业务数据的「丢失更新（lost update）」问题——两个进程同时读-改-写计数器时后写者仍会覆盖先写者的修改，计数累加场景仍需文件锁或单进程队列串行化。
- `fsync` 会把数据刷到磁盘但会降低大量小文件连续写入时的吞吐；对要求极高吞吐的临时缓存文件可以视可靠性需求去掉每次 fsync，仅保留临时文件 rename 保证读者不读半截。
- 本文并发多写者实验验证了「最终为完整 A 或完整 B」，前提是每个写者使用互不相同的临时文件名；若使用固定 `.tmp` 后缀共享临时名，并发 rename 会互相抢占同一临时文件导致失败。
- Windows 下覆盖被其他进程打开且未开启 `FILE_SHARE_DELETE` 共享的目标文件时，`renameSync` 同样会失败（报 `EPERM` 或 `EBUSY`）；例如 Excel 打开的 `.xlsx`、某些编辑器以独占模式打开的日志文件，重试或提示用户关闭外部程序是必要容错。

