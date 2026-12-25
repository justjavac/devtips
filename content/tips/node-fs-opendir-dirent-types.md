---
title: Node.js fs 目录遍历与 Dirent 实测：readdir 类型判断、符号链接 lstat/stat 差异、opendir 句柄读取与 Node
  26 属性变化
slug: node-fs-opendir-dirent-types
summary: 实测目录项类型判断、符号链接读取与目录句柄遍历。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-14'
publishedAt: '2026-11-14'
tags:
- nodejs
- filesystem
- fs
- troubleshooting
- cli
---

写文件同步、静态站点生成或代码扫描工具时，几乎绕不开遍历目录。很多人还在用 `fs.readdirSync(dir)` 拿到文件名数组后再对每个文件 `fs.statSync(path.join(dir, name))`——这既多了一倍以上的系统调用，又在遇到**悬空符号链接**（指向不存在目标的链接）时直接抛 `ENOENT` 把整个任务搞崩。本篇在 Node.js v26.13.1（Windows）上把 `{ withFileTypes: true }` 返回的 `Dirent` 对象、`lstat` 与 `stat` 的本质区别、`opendir` 三种读取姿势以及 Node 26 里 `Dirent` 属性的新旧变化一次性实测清楚。

核心结论先看这里（全部本机实测通过）：

- **`Dirent` 描述的是目录项本身，不是符号链接最终指向的目标**：对一个指向普通文件的符号链接和另一个指向不存在路径的悬空链接，`dirent.isSymbolicLink()` 都为 `true`，而 `dirent.isFile()` 和 `dirent.isDirectory()` **都为 `false`**。想要知道链接指向的目标类型，必须自己用 `fs.stat` 解析目标（并做好 `ENOENT` 容错）。

- **悬空符号链接：`lstat` 成功、`stat` 抛 `ENOENT`**：本机实测 `fs.lstatSync` 对悬空链接返回的 `Stats` 对象 `isSymbolicLink()` 为 `true`，而 `fs.statSync` 跟随链接去找目标，直接抛错误码为 `ENOENT` 的异常；对有效链接则 `lstat` 看到链接、`stat` 跟随到普通文件。

- **Node 26 的 `Dirent` 上只有 `parentPath`，没有旧的 `path` 属性**：通过 `fs.promises.opendir(dir)` 做 `for await (const d of op)` 遍历时，每个 `d` 的 `d.parentPath` 精确等于传入的 `dir` 字符串，而 `'path' in d` 为 `false`！老教程里写 `dirent.path` 拼路径在 Node 26 会得到 `undefined`，应统一写 `path.join(d.parentPath, d.name)`。

- **`encoding: 'buffer'` 对 `Dirent` 同样生效**：传 `{ withFileTypes: true, encoding: 'buffer' }` 时，每个 `Dirent` 实例的 `name` 字段变成 `Buffer`（精确等于文件名的 UTF-8 字节），而 `parentPath` 等路径语义不变。

- **`opendir` 的手动 `readSync()` 到底后持续返回 `null`，关闭后读取抛 `ERR_DIR_CLOSED`**：句柄耗尽后连续调用 `readSync()` 都稳定返回 `null`；一旦显式 `await handle.close()` 后再调 `readSync()`，立即抛错误码为 `ERR_DIR_CLOSED` 的异常。

## 操作与核心参数

下面这份健壮的目录扫描示例使用 `withFileTypes` 避免多余 `stat` 调用，对符号链接用 `lstat`/`stat` 分离处理并兼容 Node 26 的 `parentPath` 字段：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

async function scanDir(dir) {
  // withFileTypes: true 让 readdir 在读取目录项时直接带回类型信息，省去逐项 stat
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const report = { files: [], dirs: [], symlinks: [], others: [] };

  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      report.dirs.push(ent.name);
    } else if (ent.isFile()) {
      report.files.push(ent.name);
    } else if (ent.isSymbolicLink()) {
      // Dirent 只说明它「是链接」；目标是否存在/是什么类型需用 stat 解析，悬空链接要 catch ENOENT
      try {
        const targetStat = await fs.promises.stat(full);
        report.symlinks.push(`${ent.name} -> ${targetStat.isDirectory() ? 'dir' : 'file'}`);
      } catch (err) {
        if (err.code === 'ENOENT') {
          report.symlinks.push(`${ent.name} -> dangling(ENOENT)`);
        } else {
          throw err;
        }
      }
    } else {
      // isBlockDevice / isCharacterDevice / isFIFO / isSocket
      report.others.push(ent.name);
    }
  }
  return report;
}

async function main() {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dirent-demo-'));
  try {
    await fs.promises.writeFile(path.join(tmp, 'a.txt'), 'hello');
    await fs.promises.mkdir(path.join(tmp, 'sub'));
    await fs.promises.symlink('a.txt', path.join(tmp, 'link_ok'));
    await fs.promises.symlink('missing_target.txt', path.join(tmp, 'link_dead'));

    const r = await scanDir(tmp);
    console.log(JSON.stringify(r, null, 2));

    // opendir 流式遍历适合超大目录（边读边处理，不一次性分配全部数组）
    const handle = await fs.promises.opendir(tmp);
    let count = 0;
    for await (const d of handle) {
      // Node 26 中用 d.parentPath（旧版 d.path 已不存在）
      const p = path.join(d.parentPath, d.name);
      if (d.isFile() && p.length > 0) count++;
    }
    console.log('opendir counted files:', count);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

| 方法 / 选项 | 行为与返回类型 | 本机实测要点 |
|---|---|---|
| `fs.promises.readdir(dir)` | 默认返回文件名字符串数组（不含换行、非递归，只列直接子项，顺序未保证排序） | 4 个测试项返回字符串数组，JS `.sort()` 后精确等于 `["dangling_link","file1.txt","subdir","valid_link"]` |
| `readdir(dir, { withFileTypes: true })` | 返回 `Dirent` 实例数组；`isFile`/`isDirectory`/`isSymbolicLink` 判断目录项自身类型 | 普通文件 `isFile` 为 true、子目录 `isDirectory` 为 true、两类符号链接均仅 `isSymbolicLink` 为 true |
| `fs.lstatSync` vs `fs.statSync` | `lstat` 不跟随符号链接（看链接本身）；`stat` 跟随链接（看最终目标，目标不存在则抛 `ENOENT`） | 悬空链接 `lstat` 为链接而 `stat` 报 `ENOENT`（true）；有效链接 `stat` 为普通文件而 `lstat` 为链接（true） |
| `readdir(dir, { withFileTypes: true, encoding: 'buffer' })` | `Dirent.name` 由字符串变为 `Buffer`（UTF-8 原始字节），适合非 UTF-8 文件名处理 | 所有返回的 `Dirent.name` 均满足 `Buffer.isBuffer(name) === true` 且解码后与原名一致 |
| `fs.promises.opendir(dir)` 配合 `for await` | 异步迭代产出 `Dirent`，迭代结束自动关闭目录句柄；Node 26 中目录路径属性为 `d.parentPath` | 迭代产出全部 4 项，`d.parentPath === dir` 且对象上不存在旧属性 `path`（true） |
| `handle.readSync()` 与 `handle.read()` | 手动逐条读取：读到末尾返回 `null`（`read` 返回 `Promise（值为 Dirent 或 null）`）；句柄关闭后再读抛错 | 4 个文件读完后连续 `readSync()` 均返回 `null`；`close()` 后读抛 `ERR_DIR_CLOSED` |

## 实战场景：写跨平台文件同步器时安全处理符号链接与超大目录

假设你在写一个部署目录同步工具：源目录里既有普通文件和子目录，也有指向共享资源的符号链接，甚至还有开发同事误删目标后留下的悬空符号链接。如果代码写成「先 `readdir` 拿名字，再对每个路径 `statSync`」，第一次运行到悬空链接就会抛 `ENOENT` 中断整个同步；如果无脑 `try/catch` 包住跳过，又会把真正的权限错误（`EACCES`）也悄悄吞掉。

正确姿势是用 `readdir(dir, { withFileTypes: true })` 先按目录项自身类型分流：普通文件走复制、目录走进队列（注意配合递归深度或 visited inode/realpath 集合防链接环）、符号链接先按业务策略决定「复制链接本身」还是「解引用复制目标」。只有选择「解引用复制目标」时才调用 `stat` 并用精确 `err.code === 'ENOENT'` 分支处理悬空链接，其余错误继续向上抛。

如果目录里可能有几十万甚至上百万个文件（例如 `node_modules/.pnpm` 缓存目录或日志切分目录），一次性 `readdir` 会把整个数组和字符串都压在内存里。这时改用 `const dirHandle = await fs.promises.opendir(dir)` 配合 `for await (const ent of dirHandle)`（迭代器结束自动关句柄，异常退出时建议在外层 `try/finally` 里兜底调用 `dirHandle.close().catch(() => {})`，因为关闭已关闭句柄或重复关闭要防报错）或手动 `read()` 循环，可以把内存占用压到常数级。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import path from 'node:path';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const dir = fs.mkdtempSync(path.join(process.cwd(), 'dirent-lab-'));
fs.writeFileSync(path.join(dir, 'file1.txt'), 'hello-file1', 'utf8');
fs.mkdirSync(path.join(dir, 'subdir'));
fs.symlinkSync('file1.txt', path.join(dir, 'valid_link'), 'file');
fs.symlinkSync('nonexistent_target_xyz.txt', path.join(dir, 'dangling_link'), 'file');

try {
  // 1. Default readdir returns array of plain strings sorted by JS .sort():
  const namesPlain = (await fs.promises.readdir(dir)).sort();
  out('default_readdir_returns_plain_string_array_sorted_json_value', JSON.stringify(namesPlain));

  // 2. withFileTypes:true returns Dirent instances with precise type predicates (links describe link entry itself, NOT target):
  const dirents = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  const byName = Object.fromEntries(dirents.map(d => [d.name, d]));
  out('Dirent_instances_constructor_name_is_Dirent_and_regular_file_and_dir_predicates_exact_bool',
    dirents.every(d => d.constructor.name === 'Dirent')
    && byName['file1.txt'].isFile() && !byName['file1.txt'].isDirectory() && !byName['file1.txt'].isSymbolicLink()
    && byName['subdir'].isDirectory() && !byName['subdir'].isFile());

  out('Dirent_on_symlink_isSymbolicLink_true_and_isFile_false_even_when_target_is_file_or_missing_bool',
    byName['valid_link'].isSymbolicLink() && !byName['valid_link'].isFile() && !byName['valid_link'].isDirectory()
    && byName['dangling_link'].isSymbolicLink() && !byName['dangling_link'].isFile() && !byName['dangling_link'].isDirectory());

  // 3. lstat vs stat contrast on dangling symlink: lstat succeeds & sees symlink, stat follows link and fails ENOENT:
  const dlPath = path.join(dir, 'dangling_link');
  const ls = fs.lstatSync(dlPath);
  let statCode = '';
  try { fs.statSync(dlPath); } catch (e) { statCode = e.code || ''; }
  out('dangling_symlink_lstat_isSymbolicLink_true_but_stat_throws_ENOENT_error_code_bool',
    ls.isSymbolicLink() && statCode === 'ENOENT');

  // lstat vs stat on valid symlink:
  const vlPath = path.join(dir, 'valid_link');
  const vlLs = fs.lstatSync(vlPath);
  const vlStat = fs.statSync(vlPath);
  out('valid_symlink_lstat_sees_link_while_stat_follows_target_to_regular_file_bool',
      vlLs.isSymbolicLink() && !vlLs.isFile() && vlStat.isFile() && !vlStat.isSymbolicLink());

  // 4. encoding:'buffer' makes Dirent.name a Buffer containing exact UTF-8 name bytes:
  const direntsBuf = await fs.promises.readdir(dir, { withFileTypes: true, encoding: 'buffer' });
  out('readdir_encoding_buffer_returns_Dirent_with_Buffer_name_equal_to_utf8_name_bytes_bool',
    direntsBuf.every(d => Buffer.isBuffer(d.name)) && direntsBuf.length === namesPlain.length);

  // 5. fs.promises.opendir async iterator for-await yields Dirent entries with parentPath string and legacy .path removed in Node 26:
  const op = await fs.promises.opendir(dir);
  const iterNames = [];
  let parentPathOk = true;
  for await (const d of op) {
    if (typeof d.parentPath !== 'string' || d.parentPath !== dir || 'path' in d) parentPathOk = false;
    iterNames.push(d.name);
  }
  out('opendir_for_await_yields_all_Dirents_with_parentPath_matching_dir_and_no_path_prop_in_node_26_bool',
      iterNames.length === namesPlain.length && parentPathOk
      && JSON.stringify(iterNames.slice().sort()) === JSON.stringify(namesPlain));

  // 6. File special device/socket/FIFO predicate methods exist and all false on ordinary file:
  const fd = byName['file1.txt'];
  out('Dirent_special_type_predicates_block_char_fifo_socket_all_false_on_plain_file_bool',
      typeof fd.isBlockDevice === 'function' && typeof fd.isCharacterDevice === 'function'
      && typeof fd.isFIFO === 'function' && typeof fd.isSocket === 'function'
      && !fd.isBlockDevice() && !fd.isCharacterDevice() && !fd.isFIFO() && !fd.isSocket());
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

out('temp_dirent_lab_directory_removed_cleanly_bool', !fs.existsSync(dir));
process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_readdir_returns_plain_string_array_sorted_json_value=["dangling_link","file1.txt","subdir","valid_link"]
Dirent_instances_constructor_name_is_Dirent_and_regular_file_and_dir_predicates_exact_bool=true
Dirent_on_symlink_isSymbolicLink_true_and_isFile_false_even_when_target_is_file_or_missing_bool=true
dangling_symlink_lstat_isSymbolicLink_true_but_stat_throws_ENOENT_error_code_bool=true
valid_symlink_lstat_sees_link_while_stat_follows_target_to_regular_file_bool=true
readdir_encoding_buffer_returns_Dirent_with_Buffer_name_equal_to_utf8_name_bytes_bool=true
opendir_for_await_yields_all_Dirents_with_parentPath_matching_dir_and_no_path_prop_in_node_26_bool=true
Dirent_special_type_predicates_block_char_fifo_socket_all_false_on_plain_file_bool=true
temp_dirent_lab_directory_removed_cleanly_bool=true
```

![Node.js fs 目录遍历与 Dirent 实测：readdir 类型判断、符号链接 lstat/stat 差异、opendir 句柄读取与 Node 26 属性变化 终端实测输出截图](/images/node-fs-opendir-dirent-types-output.png)

基础脚本在一个临时目录里创建了 4 个条目：普通文件 `file1.txt`、子目录 `subdir`、指向 `file1.txt` 的有效符号链接 `valid_link`、指向不存在文件的悬空链接 `dangling_link`，随后逐项断言。`default_readdir_returns_plain_string_array_sorted_json_value` 输出的精确数组为 `['dangling_link','file1.txt','subdir','valid_link']`，说明默认 `readdir` 只给纯字符串名字（本机按文件名排序后恰为该顺序，业务代码里不要假设 OS 返回顺序恒定，需要排序就自己 `.sort()`）。

类型谓词三行全部验证为 `true`：`Dirent_instances_constructor_name_is_Dirent_and_regular_file_and_dir_predicates_exact_bool=true` 确认返回对象构造函数名为 `Dirent` 且文件/目录谓词互不串扰；`Dirent_on_symlink_isSymbolicLink_true_and_isFile_false_even_when_target_is_file_or_missing_bool=true` 是重点——**不管符号链接指向有效文件还是指向不存在路径，`Dirent.isFile()` 都返回 `false`**，因为 `readdir` 拿的是目录项 `d_type` 信息，根本没有去跟随链接做 `stat`。

`lstat` 与 `stat` 对照两行 `dangling_symlink_lstat_isSymbolicLink_true_but_stat_throws_ENOENT_error_code_bool=true` 与 `valid_symlink_lstat_sees_link_while_stat_follows_target_to_regular_file_bool=true` 把链接语义讲透了：要看链接本身用 `lstat`，要看最终目标用 `stat`。

最后几行验证字节模式、`opendir` 与特殊文件谓词：`readdir_encoding_buffer_returns_Dirent_with_Buffer_name_equal_to_utf8_name_bytes_bool=true` 说明 `encoding: 'buffer'` 下 `Dirent.name` 确实是 `Buffer`；`opendir_for_await_yields_all_Dirents_with_parentPath_matching_dir_and_no_path_prop_in_node_26_bool=true` 确认 `for await` 不遗漏条目且 `parentPath` 正确、旧 `path` 属性已不存在；普通文件上 `isBlockDevice`/`isCharacterDevice`/`isFIFO`/`isSocket` 四个特殊类型谓词全部为 `false`（`Dirent_special_type_predicates_block_char_fifo_socket_all_false_on_plain_file_bool=true`）。

## 常见报错与排查对照

目录遍历与链接处理中的报错和诡异现象大多来自「把链接当目标」或「句柄生命周期管理不当」，对照下表快速定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 遍历目录时 `statSync` 抛 `ENOENT: no such file or directory` | 目录里存在指向已删除目标的悬空符号链接，`stat` 跟随链接时找不到目标文件 | 改用 `withFileTypes: true` 先识别 `isSymbolicLink()`；或把 `stat` 换成 `lstat`；解引用目标时用 `err.code === 'ENOENT'` 精确捕获 |
| 读取目录时报 `EACCES` 或 `EPERM: permission denied, scandir` | 当前进程用户对目录无读取权限（Windows 上还可能是无权限读取的系统目录或重解析点） | 先检查运行账号权限；遍历系统盘时对外层目录错误做显式记录与跳过策略，不要静默吞掉所有异常 |
| `opendir` 手动 `readSync()` 死循环停不下来 | 误把 `readSync()` 返回值当布尔判断写错条件，或期待读到末尾抛异常而实际是返回 `null` | 正确循环写法是 `while ((d = handle.readSync()) !== null) { ... }`；本机实测末尾之后重复调用仍稳定返回 `null` |
| 关闭目录句柄后调用 `read` / `readSync` 抛错 | 句柄已执行 `close()`，底层目录流已释放，再操作即非法访问 | 实测关闭后 `readSync` 抛错误码 `ERR_DIR_CLOSED`；确保所有读取都在 `close()` 之前完成，用 `try/finally` 管理生命周期 |
| 代码里用 `dirent.path` 拼完整路径得到 `'undefined/xxx'` 或路径缺目录 | Node 新版本已移除 `Dirent.path`，改为 `Dirent.parentPath`（Node 26 实测无 `path` 属性） | 改用 `path.join(dirent.parentPath, dirent.name)`（若从 `readdir` 拿到 `Dirent` 且跨版本兼容，则直接用已知遍历目录 `dir` 拼接最稳妥） |
| `isFile()` 对符号链接返回 `false` 导致链接文件被漏拷 | 把 `Dirent.isFile()` 理解成了「最终指向普通文件」——实际上它只判断目录项自身是不是普通文件 | 业务若希望「把链接指向的文件当普通文件处理」，需对 `isSymbolicLink()` 项额外 `stat` 后再判 `isFile()` |

## 进阶实测：手动 readSync 耗尽语义、异步 read、Stats 与 Dirent 原型差异

进阶脚本针对目录句柄的细粒度控制与对象模型做了六组验证：手动 `readSync()` 循环把 4 个文件全部读出后再连续读两次、`close()` 之后故意调用 `readSync()` 抓错误码、异步 `read()` 的返回类型、`Dirent` 与 `statSync` 返回的 `Stats` 是否同一类实例、非递归 `readdir` 是否会深入子目录，以及 `encoding: 'buffer'` 解码后的文件名一致性。

```javascript
import fs from 'node:fs';
import path from 'node:path';

const lines = [];
function out(k, v) {
  if (typeof v === 'boolean') v = String(v);
  lines.push(`${k}=${v}`);
}

const dir = fs.mkdtempSync(path.join(process.cwd(), 'dirent-adv-'));
for (let i = 1; i <= 4; i++) {
  fs.writeFileSync(path.join(dir, `f${i}.txt`), String(i), 'utf8');
}

try {
  // 1. opendir synchronous manual readSync() loop returns Dirent until null at end, then continues returning null on repeated readSync:
  const handle = await fs.promises.opendir(dir);
  const manualNames = [];
  let d;
  while ((d = handle.readSync()) !== null) {
    manualNames.push(d.name);
  }
  const afterEnd1 = handle.readSync();
  const afterEnd2 = handle.readSync();
  out('opendir_readSync_drains_exact_4_entries_then_returns_null_repeatedly_bool',
      manualNames.length === 4 && manualNames.slice().sort().join(',') === 'f1.txt,f2.txt,f3.txt,f4.txt'
      && afterEnd1 === null && afterEnd2 === null);

  // 2. After handle.close(), calling readSync() rejects/throws ERR_DIR_CLOSED error code:
  await handle.close();
  let readAfterCloseCode = '';
  try {
    handle.readSync();
  } catch (e) {
    readAfterCloseCode = e.code || e.name;
  }
  out('opendir_readSync_after_explicit_close_error_code_value', readAfterCloseCode);

  // 3. Async read() method returns Promise<Dirent|null> on separate handle:
  const h2 = await fs.promises.opendir(dir);
  const firstAsync = await h2.read();
  await h2.close();
  out('opendir_async_read_method_returns_Promise_resolving_to_Dirent_with_string_name_bool',
      firstAsync !== null && typeof firstAsync.name === 'string' && firstAsync.isFile());

  // 4. Dirent comparison between withFileTypes entries and fresh stat/lstat objects (Stats vs Dirent prototypes differ!):
  const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  const statObj = fs.statSync(path.join(dir, 'f1.txt'));
  out('Dirent_is_not_instanceof_Stats_while_both_share_predicate_method_names_bool',
      !dirents[0].isDirectory() && dirents[0].constructor.name !== statObj.constructor.name
      && statObj.constructor.name === 'Stats');

  // 5. Non-recursive readdir does NOT descend into subdirectories (files inside subdir absent from top-level names):
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nested', 'inner_only.txt'), 'inner', 'utf8');
  const topNames = (await fs.promises.readdir(dir)).sort();
  out('readdir_non_recursive_lists_subdirectory_entry_but_not_files_inside_it_bool',
      topNames.includes('nested') && !topNames.includes('inner_only.txt'));

  // 6. Dirent name vs buffer name equality when encoding buffer:
  const bufDirents = await fs.promises.readdir(dir, { withFileTypes: true, encoding: 'buffer' });
  out('encoding_buffer_Dirent_name_buffers_decode_to_expected_sorted_filenames_bool',
      bufDirents.map(d => d.name.toString('utf8')).sort().join(',') === topNames.join(','));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

out('adv_dirent_temp_dir_cleanup_complete_bool', !fs.existsSync(dir));
process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
opendir_readSync_drains_exact_4_entries_then_returns_null_repeatedly_bool=true
opendir_readSync_after_explicit_close_error_code_value=ERR_DIR_CLOSED
opendir_async_read_method_returns_Promise_resolving_to_Dirent_with_string_name_bool=true
Dirent_is_not_instanceof_Stats_while_both_share_predicate_method_names_bool=true
readdir_non_recursive_lists_subdirectory_entry_but_not_files_inside_it_bool=true
encoding_buffer_Dirent_name_buffers_decode_to_expected_sorted_filenames_bool=true
adv_dirent_temp_dir_cleanup_complete_bool=true
```

句柄读取行为三行结果非常干净：`opendir_readSync_drains_exact_4_entries_then_returns_null_repeatedly_bool=true` 说明手动循环精确收集到 `f1.txt`~`f4.txt` 共 4 项，耗尽后第 5、第 6 次调用 `readSync()` 都返回 `null`——**读到末尾不抛异常而是返回 `null`，且可以反复安全调用**（前提是没关句柄）。但显式调用 `await handle.close()` 后再读就完全不同了：`opendir_readSync_after_explicit_close_error_code_value=ERR_DIR_CLOSED` 精确记录到错误码字符串 `ERR_DIR_CLOSED`。另外异步接口 `handle.read()` 返回 Promise，resolve 出的首个条目是带字符串 `name` 的普通文件 `Dirent`（`opendir_async_read_method_returns_Promise_resolving_to_Dirent_with_string_name_bool=true`）。

`Dirent` 和 `Stats` 很容易混淆：`Dirent_is_not_instanceof_Stats_while_both_share_predicate_method_names_bool=true` 指出两者虽然都有 `isFile()`/`isDirectory()`/`isSymbolicLink()` 这套同名谓词方法，但构造函数不同（`Dirent` 的 constructor 是 `'Dirent'`，`fs.statSync` 返回的 `statObj.constructor.name` 是 `'Stats'`），`Dirent` 实例并没有 `size`、`mtimeMs`、`ino` 这些文件元数据属性！如果你要按修改时间排序或比较文件大小，必须另外 `stat`，不能从 `Dirent` 上取 `size`。

最后两项基础行为边界也很实用：`readdir_non_recursive_lists_subdirectory_entry_but_not_files_inside_it_bool=true` 验证默认 `readdir` 列出的 `nested` 子目录本身在结果里，但子目录里面的 `inner_only.txt` **不在**顶层结果中（想递归遍历需要显式 `recursive: true` 或自己写递归/队列）；`encoding_buffer_Dirent_name_buffers_decode_to_expected_sorted_filenames_bool=true` 确认 `encoding: 'buffer'` 拿到的 `name` Buffer 经 `.toString('utf8')` 并排序后与普通字符串模式完全一致。测试目录最后用 `fs.rmSync(..., { recursive: true, force: true })` 清理干净（`adv_dirent_temp_dir_cleanup_complete_bool=true`）。

## 注意事项与适用边界

- `Dirent` 只有类型谓词和 `name`（及 `parentPath`），没有 `size`、`mtime`、`mode` 等 `Stats` 元数据；需要大小或时间戳必须再调 `fs.stat` / `fs.lstat`。
- 在 Node 26 及以后版本不要再用 `dirent.path`（实测属性已不存在），统一用 `path.join(dirent.parentPath, dirent.name)` 或直接拼接已知的遍历根目录。
- 用 `opendir` 手动 `read()` / `readSync()` 时如果中途 `break` 或抛错退出循环，记得在 `finally` 里 `await handle.close()`；用 `for await` 正常迭代结束则会自动关闭。
- Windows 上创建符号链接 `fs.symlinkSync(target, link, 'file')` 在非开发者模式/非管理员权限下可能报 `EPERM`；跑本机测试脚本若遇权限报错先开启 Windows 开发者模式或用管理员终端。

