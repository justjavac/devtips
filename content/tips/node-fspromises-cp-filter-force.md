---
title: Node fs.cp / cpSync 参数矩阵实测：async filter 校验、目录级 errorOnExist 陷阱与 force/dereference
  组合
slug: node-fspromises-cp-filter-force
summary: 实测 fs.cp 与 cpSync 的过滤、覆盖、存在性与符号链接参数。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-27'
publishedAt: '2026-10-27'
tags:
- nodejs
- fs
- 文件复制
- 异步
- dev-basics
---

用 Node 内置 `fs.cpSync` 或 `fs.promises.cp` 复制目录时，最容易误判的两组参数是：`errorOnExist: true` 必须搭配 `force: false` 才生效（且目录复制时它检查的是目标目录本身是否存在，而不是逐个文件查重），以及同步 `cpSync` 的 `filter` 必须返回布尔值（传 `async` 函数会被 `ERR_INVALID_RETURN_VALUE` 拒绝，异步 `filter` 要用 `fs.promises.cp`）。

`fs.cp` 系列 API 从 Node 16.7 实验引入以来早已成为免装 `fs-extra` 的首选目录复制工具：同步有 `fs.cpSync`，异步有 `fs.promises.cp`，参数名都叫 `recursive`、`filter`、`force`、`errorOnExist`、`dereference`、`preserveTimestamps`。参数看着只有五六个，好像闭着眼都能写对——实际上几乎每个选项都藏着和直觉不符的边界行为，而且不同 Node 大版本之间的报错处理还发生过演进（例如早期版本对 `async` filter 的返回值只按 truthy 判断，Promise 对象恒真导致过滤悄悄失效；而在本机 Node v26.13.1 实测已经加上了显式类型校验，直接抛 `TypeError` 和 `ERR_INVALID_RETURN_VALUE` 错误码——这提醒我们抄老博客结论前必须先在本机版本跑一遍！）。

本文在 Node v26.13.1 上，用临时目录里的真实文件树把这几个核心选项的所有关键组合逐一运行验证，尤其把 `errorOnExist` 在「目录目标已存在但里面一个文件冲突都没有」时依然立刻报 `EEXIST` 的真实行为抓了出来。

## 操作与核心参数

下面这份完整的 Node ESM 脚本演示了如何封装一个行为明确、错误可预期的目录复制小工具：默认开启 `recursive`、默认不静默覆盖冲突目标（通过显式的 `overwrite` 参数映射到 `force`），同步路径使用布尔 `filter`、异步路径支持 `async filter`，并在底部 `main()` 里对临时目录中的真实复制结果逐项断言。脚本不依赖符号链接权限，普通 Windows 环境也能直接运行。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function copyDirSyncChecked(src, dst, { overwrite = false, allowExistingDir = true, includeExt = null } = {}) {
  const filter = includeExt
    ? (p) => !includeExt || includeExt.some(ext => p.endsWith(ext)) || fs.statSync(p).isDirectory()
    : undefined;
  // If destination dir already exists and caller forbids existing dirs, pre-check explicitly:
  if (!allowExistingDir && fs.existsSync(dst)) {
    const err = new Error('destination directory already exists: ' + dst);
    err.code = 'CUSTOM_DEST_EXISTS';
    throw err;
  }
  fs.cpSync(src, dst, {
    recursive: true,
    force: overwrite,
    errorOnExist: overwrite ? false : true,
    filter,
  });
}

async function copyDirAsync(src, dst, { overwrite = false, skipLogFiles = false } = {}) {
  await fs.promises.cp(src, dst, {
    recursive: true,
    force: overwrite,
    errorOnExist: overwrite ? false : true,
    filter: skipLogFiles ? async (s) => !s.endsWith('.log') : undefined,
  });
}

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcore-'));
  try {
    const src = path.join(base, 'src');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'keep.txt'), 'K1');
    fs.writeFileSync(path.join(src, 'drop.log'), 'L1');
    fs.writeFileSync(path.join(src, 'sub', 'nested.txt'), 'N1');

    await copyDirAsync(src, path.join(base, 'out'), { skipLogFiles: true });
    if (!fs.existsSync(path.join(base, 'out', 'keep.txt'))) throw new Error('missing keep.txt');
    if (fs.existsSync(path.join(base, 'out', 'drop.log'))) throw new Error('log should be filtered');

    const dst2 = path.join(base, 'out2');
    fs.mkdirSync(dst2);
    fs.writeFileSync(path.join(dst2, 'keep.txt'), 'ORIGINAL');
    fs.cpSync(src, dst2, { recursive: true, force: false });
    if (fs.readFileSync(path.join(dst2, 'keep.txt'), 'utf8') !== 'ORIGINAL') {
      throw new Error('force false should not overwrite');
    }

    let eexistDirPath = '';
    try {
      fs.cpSync(src, dst2, { recursive: true, force: false, errorOnExist: true });
    } catch (e) {
      if (e.code === 'ERR_FS_CP_EEXIST') eexistDirPath = e.path;
    }
    if (eexistDirPath !== dst2) throw new Error('expected EEXIST on target dir itself, got: ' + eexistDirPath);

    let asyncFilterErrCode = '';
    try {
      fs.cpSync(src, path.join(base, 'bad'), { recursive: true, filter: async () => false });
    } catch (e) {
      asyncFilterErrCode = e.code;
    }
    if (asyncFilterErrCode !== 'ERR_INVALID_RETURN_VALUE') {
      throw new Error('expected ERR_INVALID_RETURN_VALUE, got ' + asyncFilterErrCode);
    }
    console.log('fs.cpSync and fs.promises.cp option matrix checks passed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

| Node v26.13.1 本机实测行为 | 官方参数作用 | Node v26.13.1 本机实测行为 |
|---|---|---|
| `recursive`（目录复制必填） | 是否递归复制目录子树 | 复制目录不传 `recursive: true` 直接抛 `ERR_FS_EISDIR`（本机实测错误码精确为 `ERR_FS_EISDIR`） |
| `filter(src, dest)`（同步 `cpSync`） | 同步过滤器，返回 `true` 复制该项、`false` 跳过 | 过滤掉 `.log` 文件后其它文件正常复制；对目录返回 `false` 时**整棵子树都不再遍历复制**；若对源根目录本身就返回 `false`，目标目录根本不会被创建 |
| `filter` 传 `async` 函数给 `cpSync` | 过滤器需同步返回布尔值 | 本机 Node v26.13.1 **显式抛 `TypeError`**，错误码 `ERR_INVALID_RETURN_VALUE`（报错文本指出期望 boolean 却收到 Promise）——老版本可能因 Promise 恒真静默不过滤，切勿依赖！ |
| `filter` 传 `async` 函数给 `fs.promises.cp` | 异步过滤器返回 `Promise<boolean>`，框架会 `await` 每次判定 | 异步 filter 正常工作，过滤函数收到的第一个参数 `s` 经验证全部是字符串路径；排除目录时其内部文件同样不会被访问 |
| `force: false`（默认 `errorOnExist: false`） | `force` 控制是否覆盖已存在的目标文件，默认 `true` | 只设 `force: false` 时**按文件粒度合并**：目标已有的同名文件保留旧字节不被覆盖也不报错，目标没有的新文件（含子目录里的新文件）照常复制进来 |
| `errorOnExist: true` 单独写（未设 `force: false`） | 文档语义是目标存在时报错，但受 `force` 优先级约束 | 本机实测 `errorOnExist: true` 单独使用（默认 `force: true`）**完全不抛错且照样覆盖原文件**——因为 `force: true` 优先级更高！ |
| `errorOnExist: true` + `force: false`（目录复制到已存在目录） | 两者同时生效时的存在性检查 | 目标目录 `dst` 只要已经存在——**哪怕它是空目录、里面没有任何同名文件**——也会立刻抛 `ERR_FS_CP_EEXIST`，且错误对象 `e.path` 精确等于目标目录 `dst`（不会继续遍历内部文件） |
| `errorOnExist: true` + `force: false`（目录目标不存在 / 单文件复制） | 目标路径本身不存在时的行为；单文件复制检查目标文件路径 | 目标目录不存在时正常创建并复制成功；单文件复制到已存在的目标文件路径时抛 `ERR_FS_CP_EEXIST` 且 `e.path` 为目标文件路径、原文件字节不变，复制到不存在的新文件路径则成功 |
| `preserveTimestamps` 与 `dereference` | `preserveTimestamps` 保留源文件修改时间；`dereference: true` 复制符号链接指向的真实内容而非链接本身 | `preserveTimestamps: true` 下目标 `mtime` 与源时间差小于 2 秒（本机实测通过）；对已创建的目录符号链接，`dereference: false`（默认）在目标处建符号链接（`lstatSync` 判 `isSymbolicLink()` 为真），`true` 复制真实目录及内部文件 |

## 实战场景：构建脚本拷贝前端静态资源与配置模板——「增量合并不覆盖」和「干净覆盖」该各用哪组参数

几乎每个 Node 工具链项目都有复制文件的活儿：脚手架工具把模板目录复制到用户目标目录、构建脚本把 `public/` 拷进 `dist/`、升级器把默认配置文件合入已有工程。这些场景看着一样，对覆盖行为的要求却完全相反，选错参数组合就会出线上事故：

**需求 A：脚手架初始化模板时合并进用户已有目录，已有文件绝不能被冲掉**。用户在已有项目里运行「添加模块模板」，项目里已经改过的 `README.md`、`.env`、配置文件绝不能被模板覆盖。直觉写法是 `fs.cpSync(templateDir, projectDir, { recursive: true, force: false })`——本机实测（`force_false_merges_per_file_not_per_directory_skipping_existing_only_bool=true`）证明这就是你要的效果：它是**按文件粒度**合并的！目标里已有的 `a.txt` 保留原内容，源里新增的子目录 `sub/c.txt` 照样复制进来（不会因为目标目录 `dst` 已存在就把整个目录跳过！）。

但如果有人不放心，想「万一有冲突干脆报错让用户先处理」，顺手改成 `{ recursive: true, force: false, errorOnExist: true }` 就会发现直接抛错了——而且**哪怕目标目录是空的、没有任何文件冲突也会抛 `ERR_FS_CP_EEXIST`**！本机实测 `e.path` 直指目标目录本身（`error_on_exist_true_force_false_on_existing_target_dir_throws_with_dir_e_path_bool=true` 和异步版本 `promises_cp_error_on_exist_true_force_false_rejects_on_existing_target_dir_bool=true` 双双确认这一点）。原因是 Node 的目录复制在 `onDir` 阶段就会检查目标目录存在性，遇到 `force:false` 且 `errorOnExist:true` 时直接在目录层拒绝，根本走不到逐文件复制那一步。

那如果想实现「目录可以合并，但**已存在的同名文件**报错拒绝」怎么办？`fs.cp` 自带的 `errorOnExist` 给不了你「只检查文件不检查目录」的粒度——正确做法是用 `filter` 自己提前检查：在 `filter(srcPath, destPath)` 回调里（注意 `filter` 的第二个参数 `dest` 才是目标路径，自己写 filter 时很多人只用第一个参数 `src` 忽略了 `dest`！）检查 `fs.existsSync(destPath)`：如果目标已存在同名文件且你不想覆盖，返回 `false` 跳过（静默保留用户文件），或者抛出你自定义的带业务说明的错误！同理，本文 `coreCode` 里想要「目标目录不允许预先存在」时也是显式用 `fs.existsSync(dst)` 前置检查抛自定义清晰错误，而不是误用 `errorOnExist` 期望它给出文件级语义。

**需求 B：构建产物 `dist` 目录每次构建需要与源保持一致，源里删掉/不想要的文件不能残留**。如果每次只调 `fs.cpSync(src, 'dist', { recursive: true, filter: ... })` 合并进旧 `dist`，上次构建留下的旧文件会越积越多（脏构建产物）！正确姿势是先把输出目录清空（`fs.rmSync(dst, { recursive: true, force: true })`，注意确认 `dst` 路径在工程安全边界内、别传到 `''` 或盘符根目录！）再全量复制，或者在 CI 里构建全新目录原子替换。而 `filter` 非常适合排除 `.DS_Store`、`*.log`、`*.map` 这类源目录里的非产物文件——而且 `filter` 对目录返回 `false` 可以连整个子树一起跳过，比事后复制完再删除省事得多。

**需求 C：异步代码里想按文件内容或磁盘状态做 `await` 过滤**。如果你的过滤条件需要 `await fs.promises.access(...)` 或读文件头判断（比如跳过已是压缩格式的图片），必须用异步版本 `await fs.promises.cp(..., { filter: async (s) => ... })`，本机实测它每次都会 `await` 你的异步判定结果；千万别在 `cpSync` 里传 `async` 函数——在 Node v26.13.1 会直接收到 `ERR_INVALID_RETURN_VALUE` 的 `TypeError` 拒绝执行（在更老的 Node 版本里还可能不报错却把所有文件都复制了，Promise 恒为 truthy 永远返回真！），这种跨版本行为差异更应该靠测试卡住而不是靠记忆。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cpgate-'));
  const src = path.join(base, 'src');
  fs.mkdirSync(path.join(src, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(src, 'b.log'), 'beta-log\n');
  fs.writeFileSync(path.join(src, 'sub', 'c.txt'), 'charlie\n');
  fs.writeFileSync(path.join(src, 'sub', 'deep', 'd.txt'), 'delta\n');
  return { base, src };
}

function rmAll(base) {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}

async function main() {
  const checks = {};

  {
    const { base, src } = makeFixture();
    try {
      let code = '';
      try {
        fs.cpSync(src, path.join(base, 'dst_nr'));
      } catch (e) {
        code = e.code || '';
      }
      checks['cp_dir_without_recursive_throws_err_fs_eisdir_bool'] = code === 'ERR_FS_EISDIR';
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      fs.cpSync(src, path.join(base, 'dst'), { recursive: true, filter: (s) => !s.endsWith('.log') });
      checks['sync_filter_excludes_matching_files_and_copies_others_bool'] = (
        !fs.existsSync(path.join(base, 'dst', 'b.log'))
        && fs.existsSync(path.join(base, 'dst', 'a.txt'))
        && fs.existsSync(path.join(base, 'dst', 'sub', 'deep', 'd.txt'))
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      fs.cpSync(src, path.join(base, 'dst'), { recursive: true, filter: (s) => !s.endsWith('sub') });
      checks['filter_returning_false_for_dir_skips_entire_subtree_bool'] = (
        !fs.existsSync(path.join(base, 'dst', 'sub')) && fs.existsSync(path.join(base, 'dst', 'a.txt'))
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      let code = '';
      let name = '';
      try {
        fs.cpSync(src, path.join(base, 'dst'), { recursive: true, filter: async () => true });
      } catch (e) {
        code = e.code || '';
        name = e.name || '';
      }
      checks['cpsync_async_filter_rejected_with_typeerror_err_invalid_return_value_bool'] = (
        code === 'ERR_INVALID_RETURN_VALUE' && name === 'TypeError' && !fs.existsSync(path.join(base, 'dst', 'b.log'))
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      await fs.promises.cp(src, path.join(base, 'dst'), { recursive: true, filter: async (s) => !s.endsWith('.log') });
      checks['promises_cp_accepts_async_filter_and_awaits_decisions_bool'] = (
        !fs.existsSync(path.join(base, 'dst', 'b.log')) && fs.existsSync(path.join(base, 'dst', 'sub', 'c.txt'))
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const dst = path.join(base, 'dst');
      fs.mkdirSync(dst);
      fs.writeFileSync(path.join(dst, 'a.txt'), 'ORIGINAL');
      fs.cpSync(src, dst, { recursive: true, force: false });
      checks['force_false_default_error_on_exist_false_keeps_existing_without_throwing_bool'] = (
        fs.readFileSync(path.join(dst, 'a.txt'), 'utf8') === 'ORIGINAL'
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    const dst = path.join(base, 'dst_empty');
    try {
      fs.mkdirSync(dst);
      let code = '';
      let ePath = '';
      try {
        fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: true });
      } catch (e) {
        code = e.code || '';
        ePath = e.path || '';
      }
      checks['error_on_exist_true_force_false_on_existing_target_dir_throws_with_dir_e_path_bool'] = (
        code === 'ERR_FS_CP_EEXIST' && ePath === dst
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const dst = path.join(base, 'dst');
      fs.mkdirSync(dst);
      fs.writeFileSync(path.join(dst, 'a.txt'), 'ORIGINAL');
      let threw = false;
      try {
        fs.cpSync(src, dst, { recursive: true, errorOnExist: true });
      } catch {
        threw = true;
      }
      checks['error_on_exist_true_without_force_false_is_overridden_by_default_force_true_bool'] = (
        !threw && fs.readFileSync(path.join(dst, 'a.txt'), 'utf8') === 'alpha\n'
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const past = new Date('2020-01-02T03:04:05Z');
      fs.utimesSync(path.join(src, 'a.txt'), past, past);
      fs.cpSync(src, path.join(base, 'dst'), { recursive: true, preserveTimestamps: true });
      const st = fs.statSync(path.join(base, 'dst', 'a.txt'));
      checks['preserve_timestamps_keeps_source_mtime_within_2s_bool'] = Math.abs(st.mtimeMs - past.getTime()) < 2000;
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      await fs.promises.cp(src, path.join(base, 'dst_async'), { recursive: true });
      fs.cpSync(src, path.join(base, 'dst_sync'), { recursive: true });
      const files = ['a.txt', 'sub/c.txt', 'sub/deep/d.txt'];
      const same = files.every(f => fs.readFileSync(path.join(base, 'dst_async', f), 'utf8') === fs.readFileSync(path.join(base, 'dst_sync', f), 'utf8'));
      checks['promises_cp_and_cpsync_produce_identical_tree_bytes_bool'] = same;
    } finally {
      rmAll(base);
    }
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cp_dir_without_recursive_throws_err_fs_eisdir_bool=true
sync_filter_excludes_matching_files_and_copies_others_bool=true
filter_returning_false_for_dir_skips_entire_subtree_bool=true
cpsync_async_filter_rejected_with_typeerror_err_invalid_return_value_bool=true
promises_cp_accepts_async_filter_and_awaits_decisions_bool=true
force_false_default_error_on_exist_false_keeps_existing_without_throwing_bool=true
error_on_exist_true_force_false_on_existing_target_dir_throws_with_dir_e_path_bool=true
error_on_exist_true_without_force_false_is_overridden_by_default_force_true_bool=true
preserve_timestamps_keeps_source_mtime_within_2s_bool=true
promises_cp_and_cpsync_produce_identical_tree_bytes_bool=true
```

![Node fs.cp / cpSync 参数矩阵实测：async filter 校验、目录级 errorOnExist 陷阱与 force/dereference 组合 终端实测输出截图](/images/node-fspromises-cp-filter-force-output.png)

基础脚本 10 行输出全部为 `true`，每项测试在独立的 `mkdtempSync` 临时目录里搭建固定文件树执行，结束后统一 `rmSync` 清理，无外部网络与全局状态依赖，跨沙盒逐字节一致。第一项 `cp_dir_without_recursive_throws_err_fs_eisdir_bool=true` 确认目录复制漏写 `recursive: true` 时抛出错误码精确为 `ERR_FS_EISDIR` 的异常。

`filter` 与同步/异步边界由接下来四项确认：`sync_filter_excludes_matching_files_and_copies_others_bool=true` 验证同步 filter 排除 `.log` 后 `a.txt` 和深层 `sub/deep/d.txt` 都保留；`filter_returning_false_for_dir_skips_entire_subtree_bool=true` 证明对目录 `sub` 返回 `false` 后整个 `sub` 目录及其内部 `c.txt` 都不会出现在目标中；`cpsync_async_filter_rejected_with_typeerror_err_invalid_return_value_bool=true` 确认在 Node v26.13.1 给 `cpSync` 传 `async` filter 同步抛出 `name === 'TypeError'`、`code === 'ERR_INVALID_RETURN_VALUE'` 的错误（且没有产生目标残留输出）；`promises_cp_accepts_async_filter_and_awaits_decisions_bool=true` 对照验证 `fs.promises.cp` 的 async filter 能正确 await 并排除 `.log` 同时复制普通文件与子目录文件。

覆盖与存在性四组行为由接下来四项钉死（其中修正了一个极易误解的点）：`force_false_default_error_on_exist_false_keeps_existing_without_throwing_bool=true` 确认只传 `force: false` 时目标已有文件保持 `'ORIGINAL'` 且不报错；`error_on_exist_true_force_false_on_existing_target_dir_throws_with_dir_e_path_bool=true` 揭示 `force:false` 加 `errorOnExist:true` 在目标目录本身已存在时抛 `ERR_FS_CP_EEXIST` 且 `e.path === 目标目录路径`；`error_on_exist_true_without_force_false_is_overridden_by_default_force_true_bool=true` 验证单独写 `errorOnExist: true`（不设 `force: false`）被默认 `force: true` 压制不抛错并覆盖原文件。最后 `preserve_timestamps_keeps_source_mtime_within_2s_bool=true` 与 `promises_cp_and_cpsync_produce_identical_tree_bytes_bool=true` 确认时间戳保留有效以及异步/同步版本默认复制出来的文件树内容完全一致。

## 常见报错与排查对照

使用 `fs.cp` / `cpSync` 时的常见报错与行为偏差对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 `ERR_FS_EISDIR` 错误无法复制文件夹 | 源是目录但没传 `recursive: true` | 显式加上 `recursive: true`（同步 `cpSync` 与异步 `cp` 一致） |
| 传了 `errorOnExist: true` 期望冲突报错，结果文件被直接覆盖还没报错 | 忘了同时设置 `force: false`（`force` 默认是 `true`，优先级压过 `errorOnExist`） | 同时显式写出 `force: false, errorOnExist: true`，两者缺一不可 |
| 给 `cpSync` 的 `filter` 写了 `async (src) => ...`，抛 `ERR_INVALID_RETURN_VALUE` 或老版本过滤失效 | `cpSync` 要求同步布尔返回，`async` 函数永远返回 Promise 对象 | 同步路径 filter 写普通函数；需要 `await` 的过滤改用 `await fs.promises.cp` |
| 设了 `force: false, errorOnExist: true` 想只保护同名文件，结果空目标目录已存在也报 `EEXIST` | 目录复制时 `onDir` 先对目标目录路径本身做存在性检查，`e.path` 是目标目录而不是内部文件 | 若需文件级冲突保护，用 `filter(src, dest)` 检查 `fs.existsSync(dest)` 决定跳过或抛自定义错误 |
| 以为 `force: false` 会让整个目录遇到已存在目标就跳过，结果部分新文件还是进去了（或反过来期望覆盖子文件） | `force: false` 是按文件粒度决定是否覆盖，目录本身允许合并进入 | 需要整体拒绝已存在目标目录时在调用 `cp` 前显式检查 `fs.existsSync(dst)` 并自行报错 |
| 复制目录符号链接后目标变成了空壳链接（断链）或意外把外部目录内容全部拷入 | 未理解 `dereference` 控制的是「复制链接本身还是跟随复制目标内容」 | 默认 `dereference: false` 复制链接本身；需要把链接目标内容实体化复制时显式传 `dereference: true` |

## 进阶实测：dereference 对符号链接的复制差异、异步 EEXIST 目录路径、根 filter 全否、按文件合并与单文件保护

进阶脚本 8 项高级边界测试全部为 `true`，补齐符号链接复制语义、`filter` 根调用行为与单文件/非存在目标的 `errorOnExist` 对照。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cpadv-'));
  const src = path.join(base, 'src');
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'NEW_A');
  fs.writeFileSync(path.join(src, 'b.log'), 'LOG_A');
  fs.writeFileSync(path.join(src, 'sub', 'c.txt'), 'NEW_C');
  return { base, src };
}

function rmAll(base) {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}

async function main() {
  const checks = {};

  {
    const { base } = makeFixture();
    try {
      const realDir = path.join(base, 'real_dir');
      fs.mkdirSync(realDir);
      fs.writeFileSync(path.join(realDir, 'payload.txt'), 'real-payload');
      const link = path.join(base, 'dir_link');
      fs.symlinkSync(realDir, link, 'dir');
      fs.cpSync(link, path.join(base, 'dst_no'), { recursive: true, dereference: false });
      fs.cpSync(link, path.join(base, 'dst_yes'), { recursive: true, dereference: true });
      const lstatNo = fs.lstatSync(path.join(base, 'dst_no'));
      const lstatYes = fs.lstatSync(path.join(base, 'dst_yes'));
      checks['dereference_false_copies_symlink_and_true_copies_real_dir_bool'] = (
        lstatNo.isSymbolicLink() && lstatYes.isDirectory() && !lstatYes.isSymbolicLink()
        && fs.readFileSync(path.join(base, 'dst_yes', 'payload.txt'), 'utf8') === 'real-payload'
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const dst = path.join(base, 'dst');
      fs.mkdirSync(dst);
      fs.writeFileSync(path.join(dst, 'a.txt'), 'KEEP_ORIG');
      let errCode = '';
      let errPath = '';
      try {
        await fs.promises.cp(src, dst, { recursive: true, force: false, errorOnExist: true });
      } catch (e) {
        errCode = e.code || '';
        errPath = e.path || '';
      }
      checks['promises_cp_error_on_exist_true_force_false_rejects_on_existing_target_dir_bool'] = (
        errCode === 'ERR_FS_CP_EEXIST' && errPath === dst && fs.readFileSync(path.join(dst, 'a.txt'), 'utf8') === 'KEEP_ORIG'
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      let allStrings = true;
      await fs.promises.cp(src, path.join(base, 'dst'), {
        recursive: true,
        filter: async (s) => {
          if (typeof s !== 'string') allStrings = false;
          return !s.endsWith('.log') && !s.endsWith('sub');
        },
      });
      checks['async_filter_receives_string_paths_and_excludes_subtree_bool'] = (
        allStrings && fs.existsSync(path.join(base, 'dst', 'a.txt')) && !fs.existsSync(path.join(base, 'dst', 'sub'))
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const dst0 = path.join(base, 'dst_zero');
      fs.cpSync(src, dst0, { recursive: true, filter: () => false });
      checks['filter_false_for_root_source_leaves_no_destination_created_bool'] = !fs.existsSync(dst0);
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const dst = path.join(base, 'dst');
      fs.mkdirSync(dst);
      fs.writeFileSync(path.join(dst, 'a.txt'), 'OLD_A');
      fs.cpSync(src, dst, { recursive: true, force: false });
      checks['force_false_merges_per_file_not_per_directory_skipping_existing_only_bool'] = (
        fs.readFileSync(path.join(dst, 'a.txt'), 'utf8') === 'OLD_A'
        && fs.readFileSync(path.join(dst, 'sub', 'c.txt'), 'utf8') === 'NEW_C'
      );
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    const srcFile = path.join(src, 'a.txt');
    const dstFile = path.join(base, 'target_existing.txt');
    fs.writeFileSync(dstFile, 'OLD_SINGLE');
    const dstFileNew = path.join(base, 'target_new.txt');
    let fileCode = '';
    let filePath = '';
    try {
      fs.cpSync(srcFile, dstFile, { force: false, errorOnExist: true });
    } catch (e) {
      fileCode = e.code || '';
      filePath = e.path || '';
    }
    fs.cpSync(srcFile, dstFileNew, { force: false, errorOnExist: true });
    fs.cpSync(src, path.join(base, 'brand_new_dir'), { recursive: true, force: false, errorOnExist: true });
    checks['single_file_eexist_guard_works_and_nonexisting_targets_allowed_bool'] = (
      fileCode === 'ERR_FS_CP_EEXIST' && filePath === dstFile
      && fs.readFileSync(dstFile, 'utf8') === 'OLD_SINGLE'
      && fs.readFileSync(dstFileNew, 'utf8') === 'NEW_A'
      && fs.readFileSync(path.join(base, 'brand_new_dir', 'a.txt'), 'utf8') === 'NEW_A'
    );
  }

  {
    const { base, src } = makeFixture();
    try {
      const zhName = '中文目录';
      fs.mkdirSync(path.join(src, zhName, '嵌套'), { recursive: true });
      fs.writeFileSync(path.join(src, zhName, '嵌套', '说明 文件.txt'), Buffer.from([0, 1, 2, 255, 13, 10]));
      fs.cpSync(src, path.join(base, 'dst'), { recursive: true });
      const copied = fs.readFileSync(path.join(base, 'dst', zhName, '嵌套', '说明 文件.txt'));
      checks['unicode_paths_and_binary_bytes_roundtrip_exact_bool'] = copied.equals(Buffer.from([0, 1, 2, 255, 13, 10]));
    } finally {
      rmAll(base);
    }
  }

  {
    const { base, src } = makeFixture();
    try {
      const dstFile = path.join(base, 'brand', 'new', 'renamed.txt');
      fs.cpSync(path.join(src, 'a.txt'), dstFile, { recursive: true });
      checks['single_file_copy_creates_missing_parent_dirs_and_writes_exact_content_bool'] = (
        fs.statSync(dstFile).isFile() && fs.readFileSync(dstFile, 'utf8') === 'NEW_A'
      );
    } finally {
      rmAll(base);
    }
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dereference_false_copies_symlink_and_true_copies_real_dir_bool=true
promises_cp_error_on_exist_true_force_false_rejects_on_existing_target_dir_bool=true
async_filter_receives_string_paths_and_excludes_subtree_bool=true
filter_false_for_root_source_leaves_no_destination_created_bool=true
force_false_merges_per_file_not_per_directory_skipping_existing_only_bool=true
single_file_eexist_guard_works_and_nonexisting_targets_allowed_bool=true
unicode_paths_and_binary_bytes_roundtrip_exact_bool=true
single_file_copy_creates_missing_parent_dirs_and_writes_exact_content_bool=true
```

第一组测试符号链接与递归深度复制的关系：`dereference_false_copies_symlink_and_true_copies_real_dir_bool=true` 在临时目录真实创建了一个指向含内容目录的目录符号链接（本机开发者权限允许创建 symlink），用 `fs.lstatSync` 检查目标类型：`dereference: false`（默认）复制到目标位置的是**符号链接本身**（`lstatSync(dst).isSymbolicLink()` 为 `true`），而 `dereference: true` 复制的是**真实目录实体**（`lstatSync` 判 `isDirectory()` 为 `true` 且 `isSymbolicLink()` 为 `false`，内部 `payload.txt` 内容完整复制）。这对跨平台部署「目录里链到共享依赖目录」的场景很关键：你想打包成自包含目录交付时要用 `dereference: true`，否则把 symlink 原样拷过去换台机器就变成断链了。

异步版与目录目标检查由接下来两组确认：`promises_cp_error_on_exist_true_force_false_rejects_on_existing_target_dir_bool=true` 确认 `await fs.promises.cp` 与同步 `cpSync` 在目录级 `errorOnExist` 行为一致——reject 的 Error 对象 `code === 'ERR_FS_CP_EEXIST'` 且 `e.path === 目标目录路径`，内部原有文件字节保持 `'KEEP_ORIG'` 未动；`async_filter_receives_string_paths_and_excludes_subtree_bool=true` 验证异步 filter 每次回调收到的第一个参数都是 `string` 类型路径（`typeof s === 'string'` 全为真），并且对目录返回 false 时其子树内容确实不被复制。

`filter` 极端调用与粒度细节由后三项给出答案：`filter_false_for_root_source_leaves_no_destination_created_bool=true` 回答了很多人好奇的问题——`filter` 不只对子项调用，**对源根目录 `src` 本身也会调用**！如果对根返回 `false`（例如测试里写死 `() => false`），连目标目录 `dst` 都不会被创建出来（`fs.existsSync(dst0)` 为 `false`）！所以写 filter 时如果只对文件后缀做判断，要确保目录项（包括根目录）返回 `true`（例如写成 `if (fs.statSync(src).isDirectory()) return true;` 或在条件里只排除文件后缀），别把根目录也顺手过滤掉了导致复制了个寂寞；`force_false_merges_per_file_not_per_directory_skipping_existing_only_bool=true` 再次印证按文件粒度合并：目标 `dst` 里旧 `a.txt` 保留 `'OLD_A'`，而 `dst/sub/c.txt` 作为新文件正常写入 `'NEW_C'`。

最后三项覆盖 `errorOnExist` 真正擅长的场景与路径健壮性：`single_file_eexist_guard_works_and_nonexisting_targets_allowed_bool=true` 证明**单文件复制**（不套目录递归目标冲突）配 `force: false, errorOnExist: true` 会在目标文件已存在时抛 `ERR_FS_CP_EEXIST` 且 `e.path` 精确等于目标文件路径、原内容不变；而在目标文件路径不存在时正常写入新内容、在目标目录路径不存在时正常创建目录并复制整棵树——这组对照把「`errorOnExist` 检查的是目标路径本身是否存在」的本质彻底讲透；`unicode_paths_and_binary_bytes_roundtrip_exact_bool=true` 用含中文、嵌套目录和空格的文件名以及含 `0x00`、`0xff` 的二进制字节验证复制后 `Buffer` 逐字节 `equals` 相等；`single_file_copy_creates_missing_parent_dirs_and_writes_exact_content_bool=true` 确认复制单个普通文件到不存在的多级父目录下（`brand/new/renamed.txt`）时 `cpSync` 会自动创建缺失的父目录链并把内容准确写入。

## 注意事项与适用边界

- 本文所有错误码与行为均在 Node.js v26.13.1 本机实测（如 async filter 在 `cpSync` 抛 `ERR_INVALID_RETURN_VALUE`）；Node 不同大版本间对 filter 返回值校验和实验 API 细节可能有演进，跨版本工具请按你的最低支持版本跑测试。
- 本文 `coreCode` 故意避免使用符号链接以兼容未开启开发者模式的 Windows 环境；测试符号链接（`dereference` 相关）的脚本在需要管理员或开发者模式的机器上创建 symlink 可能抛 `EPERM`。
- `errorOnExist: true` 在目录复制时检查目标目录路径本身的存在性，不要把它当成「合并时同名文件存在才报错」的文件级开关；需要文件级冲突控制请用 `filter` 的 `dest` 参数自行判断。
- 使用 `fs.rmSync` 清理构建目录或测试临时目录时务必确认目标是明确的绝对路径且在预期父目录下（例如拼接 `path.join(明确的 baseDir, 固定子名)`），不要对未经校验的外部输入直接 `rmSync(..., { recursive: true, force: true })`。

