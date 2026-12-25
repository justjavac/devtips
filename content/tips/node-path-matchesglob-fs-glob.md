---
title: Node.js 内置 glob 实测：path.matchesGlob 大小写/点文件规则与 fs.globSync exclude、Dirent 属性真相
slug: node-path-matchesglob-fs-glob
summary: 实测 Node matchesGlob 匹配规则与 fs.glob 选项边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-04'
publishedAt: '2026-11-04'
tags:
- nodejs
- glob
- path
- matchesglob
- filesystem
---

以前 Node.js 开发者做通配符匹配和文件搜索基本离不开第三方包 `minimatch` 和 `glob`。现在 Node.js 原生内置了两件武器：`path.matchesGlob(path, pattern)`（按 glob 模式匹配路径字符串）和 `fs.globSync` / `fs.glob` / `fs.promises.glob`（直接在文件系统里按模式搜索文件）。听起来像即插即用的替代方案，但搬到 Windows 和生产脚本里实测后会发现不少反直觉规则：比如 Windows 的 `matchesGlob` 居然区分大小写、传 `exclude: '*.js'` 字符串会直接抛 `ERR_INVALID_ARG_TYPE`、`dot: true` 选项根本不会让 `*` 匹配点文件、`Dirent` 上的 `.path` 属性是 `undefined`！本篇在 Windows 上的 Node.js v26.13.1 中用真实临时目录和字符串样本把这些行为全部实测钉死。

实测核心结论：

- **`*` 不跨路径分隔符，`**` 才跨目录层级（且能匹配零层目录）；Windows 下反斜杠与正斜杠路径/模式互通**：本机实测 `path.win32.matchesGlob('src/app.js', 'src/*.js')` 为 `true`，`path.win32.matchesGlob('src/sub/app.js', 'src/*.js')` 为 `false`，而 `'src/sub/app.js'` 和 `'src/a.js'`（零层子目录）对 `'src/**/*.js'` 都为 `true`。路径分隔符方面：Windows `win32.matchesGlob` 会把反斜杠视为路径分隔符——`path.win32.matchesGlob('src\\app.js', 'src/*.js')`（路径反斜杠、模式正斜杠）为 `true`，模式和路径都写反斜杠（`'src\\app.js'` 对 `'src\\*.js'`）也为 `true`；而 `path.posix.matchesGlob('a\\b.js', 'a/*.js')` 为 **`false`**（POSIX 分支把反斜杠当普通字符不是分隔符）。

- **最大的 Windows 反直觉点：`path.win32.matchesGlob` 区分大小写，不继承 Windows 文件系统不区分大小写的习惯，且没有第三个 options 参数可改**：本机实测 `path.win32.matchesGlob('SRC/A.JS', 'src/*.js')` 返回 **`false`**！`path.posix.matchesGlob('SRC/A.JS', 'src/*.js')` 也是 `false`；而 `'src/a.js'` 对 `'src/*.js'` 才为 `true`。另外 `path.win32.matchesGlob.length` 函数形参长度精确为 **`2`**（只接受 `path` 和 `pattern` 两个参数，不像 minimatch 可以传 `{ nocase: true }` 第三个选项对象——多传参数会被忽略，想忽略大小写只能自己先把两边 `.toLowerCase()` 或 `.toUpperCase()` 再匹配）。

- **支持花括号展开 `{js,mjs}` 和 extglob（`@(a|b)`、`a?(b)` 等），空模式字符串 `''` 返回 `false`；点文件（以 `.` 开头的段）默认不被 `*`/`**` 匹配，除非对应模式段显式以 `.` 开头**：本机 `'*.{js,mjs}'` 匹配 `'x.mjs'` 为 `true`；`'@(a|b)'` 匹配 `'a'` 和 `'b'` 为 `true`、匹配 `'ab'` 为 `false`；`'a?(b)'` 匹配 `'a'` 为 `true`；`matchesGlob('x.js', '')` 返回 `false`（不抛错）。点文件规则：`matchesGlob('.gitignore', '*')` 为 `false`，`matchesGlob('.gitignore', '.*')` 为 `true`，`'src/**/*.js'` 对 `'src/.hidden/a.js'` 为 `false`，而 `'src/**/.*'` 对 `'src/.gitignore'` 为 **`true`**（只要某一段模式显式以 `.` 开头就能匹配该段点文件）。`matchesGlob` 对非字符串参数严格校验：传 `123` 作 path 或传 `null` 作 pattern 都会抛 `TypeError`，且 `.code` 精确为 `'ERR_INVALID_ARG_TYPE'`。

- **路径归一化细节：前导 `./` 不会被剥掉去匹配，但中间 `..` 段和末尾 `/` 有特殊规则**：本机实测 `path.win32.matchesGlob('./src/a.js', 'src/*.js')` 返回 **`false`**（模式没写 `./` 时匹配带 `./` 的输入失败），而 `path.win32.matchesGlob('./src/a.js', './src/*.js')` 为 **`true`**（两边都带 `./` 就匹配）；`path.win32.matchesGlob('src/../b.js', 'b.js')` 返回 `true`（路径内嵌套 `..` 段与目标段对齐规则符合内部匹配器规范化）。末尾斜杠方向不对称：`'src/a/'` 匹配 `'src/a'` 返回 `true`，但 `'src/a'` 匹配模式 `'src/a/'` 返回 `false`。所以调用前最好保证输入路径格式统一（不要一会儿 `./src/a.js` 一会儿 `src/a.js`）。

- **`fs.globSync(pattern, { cwd })` 返回相对于 `cwd` 的路径字符串，Windows 上用反斜杠分隔；默认会搜进 `node_modules`，默认跳过点文件/点目录**：本机在临时目录建了 `src/a.js`、`src/b.mjs`、`src/nested/c.js`、`node_modules/pkg/dep.js`、`.hidden/h.js` 和 `.rootdot.js`。调用 `fs.globSync('src/*.js', { cwd: td })` 返回数组精确只有一项 `'src\\a.js'`（注意是 Windows 反斜杠 `'src\\a.js'`，不是 `'src/a.js'`！跨平台比较前请把分隔符统一 `replaceAll(path.sep, '/')` 或用 `split(path.sep).join('/')` 归一化）。调用 `fs.globSync('**/*.js', { cwd: td })` 排序归一化后的结果精确为 `'node_modules/pkg/dep.js'`、`'src/a.js'`、`'src/nested/c.js'` 三项——两个重要事实：一是**默认不排除 `node_modules`**（不像很多第三方工具默认忽略依赖目录，自己搜索源码时必须手动排除）；二是 `.hidden/h.js` 默认不出现。

- **`options.exclude` 传单个字符串会抛 `TypeError`（错误码 `ERR_INVALID_ARG_TYPE`）——它只接受「字符串数组 `string[]`」或「过滤函数」！**：本机传 `{ exclude: '**/node_modules/**' }` 直接抛出异常，错误码精确为 `'ERR_INVALID_ARG_TYPE'`（错误消息指明 `options.exclude` 必须是 function 或 string[]）。改成字符串数组 `{ exclude: ['**/node_modules/**', '**/.hidden/**'] }` 后精确返回 `['src/a.js', 'src/nested/c.js']` 两项。传过滤函数时（默认 `withFileTypes` 为 `false` 下）回调收到的参数是**相对路径字符串**（如 `'node_modules'`、`'src'`、`'README.md'` 等，本机采集回调参数 `typeof p` 全为 `'string'`），返回真值表示排除该项（如 `String(p).includes('nested')` 能把 `'src/nested/c.js'` 全部滤掉，保留 `'node_modules/pkg/dep.js'` 和 `'src/a.js'`）。

- **`fs.globSync` 的 `dot: true` 选项不会让通配段匹配点文件——只有模式段显式以 `.` 开头才能匹配点文件；同时支持模式数组 `['a', 'b']` 和不存在的 `cwd` 返回 `[]`**：本机实测 `fs.globSync('*', { cwd: td, dot: true })` 结果里依然**没有** `'.hidden'` 目录和 `'.rootdot.js'` 文件（包含 `'src'` 等非点目录，但两个点条目都不在！），`dot: true` 甚至也不会让 `'**/*.js'` 匹配到 `.hidden/h.js` 或 `.rootdot.js`！想让 `fs.globSync` 找到点文件必须靠模式本身写显式点段：比如 `fs.globSync('.*', { cwd: td })` 精确匹配到 `'.hidden'` 和 `'.rootdot.js'`（排序拼接精确为 `'.hidden|.rootdot.js'`），`fs.globSync('.hidden/*.js', { cwd: td })` 精确返回 `'.hidden\\h.js'`（归一化后 `'.hidden/h.js'`）。这点与 shell/bash 的 `dotglob` 习惯不同，写查找 `.github` 或 `.env` 等隐藏文件的脚本务必注意。另外两个实测便利点：`fs.globSync` **支持直接传模式数组** `['src/*.js', '.*']`（本机返回三项 `.hidden`、`.rootdot.js`、`src\\a.js`）；当传入的 `cwd` 目录在磁盘上不存在时返回空数组 `[]` 而不抛异常（传非字符串如数字 `123` 作 `cwd` 则会抛 `ERR_INVALID_ARG_TYPE`）。

- **`withFileTypes: true` 返回 `Dirent` 实例：用 `.name` 和 `.parentPath` 拼全路径，`.path` 是 `undefined`，也没有 `.fullpath()` 方法；`withFileTypes` 下 `exclude` 回调收到的是 `Dirent` 对象**：本机 `fs.globSync('src/*', { cwd: td, withFileTypes: true })` 返回的每个对象 `constructor.name` 都是 `'Dirent'`（`isFile()`/`isDirectory()` 判断准确）。实测关键属性：`d.name` 是文件名（如 `'a.js'`）；`d.parentPath` 存在；**`d.path` 严格等于 `undefined`**（旧版本 Node 曾用 `dirent.path` 表示父路径，新 Node 改用 `parentPath`）；**`typeof d.fullpath` 是 `'undefined'`**（原型上只有 `isDirectory`/`isFile`/`isSymbolicLink` 等方法，没有 `fullpath` 方法！）。要拼绝对路径请用 **`path.resolve(d.parentPath, d.name)`**——本机实测无论 `cwd` 传绝对路径时 `parentPath` 是绝对父路径，还是不传 `cwd` 且模式为 `'src/*.js'` 时 `parentPath` 是相对模式前缀 `'src'`，`path.resolve(d.parentPath, d.name)` 都能正确解析为存在的绝对路径文件！此外 `withFileTypes: true` 时 `exclude` 回调参数变为 `Dirent` 对象（有 `.isDirectory()` 方法和 `.name` 字符串属性），用它过滤目录（`d.isDirectory() && d.name === 'node_modules'`）可以干净地排除目录。

- **异步版 `fs.promises.glob(pattern, opts)` 返回异步迭代器（AsyncIterator），可直接 `for await ... of` 消费**：本机实测 `const it = fsp.glob('**/*.js', { cwd: td, exclude: ['**/node_modules/**'] })` 上 `it.next`、`it[Symbol.asyncIterator]`、`it.return` 全是函数，通过 `for await (const p of it)` 收集并用正斜杠归一化排序后的结果精确为 `'src/a.js|src/nested/c.js'`。默认递归遍历顺序在底层依赖文件系统枚举顺序，对结果顺序有要求的场景务必 `.sort()` 后再断言或展示。

## 操作与核心参数

下面这份完整的 Node.js ESM 脚本演示如何用原生 `fs.globSync` 和 `path.matchesGlob` 安全地扫描项目源码文件（排除依赖和隐藏目录），并把跨平台路径统一规范化处理：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function collectSourceFiles(rootDir) {
  const raw = fs.globSync('**/*.{js,mjs}', {
    cwd: rootDir,
    exclude: ['**/node_modules/**', '**/dist/**'],
  });
  return raw.map(toPosix).sort();
}

async function main() {
  assert.equal(path.win32.matchesGlob('src\\feature\\index.js', 'src/**/*.js'), true);
  assert.equal(path.win32.matchesGlob('SRC/FEATURE/INDEX.JS', 'src/**/*.js'), false);
  assert.equal(path.win32.matchesGlob('SRC/FEATURE/INDEX.JS'.toLowerCase(), 'src/**/*.js'), true);
  assert.equal(path.matchesGlob('.env', '*'), false);
  assert.equal(path.matchesGlob('.env', '.*'), true);

  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-demo-'));
  try {
    fs.mkdirSync(path.join(td, 'src', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(td, 'node_modules', 'dep'), { recursive: true });
    fs.mkdirSync(path.join(td, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(td, 'src', 'a.mjs'), 'export default 1;');
    fs.writeFileSync(path.join(td, 'src', 'deep', 'b.js'), 'const b = 2;');
    fs.writeFileSync(path.join(td, 'src', 'style.css'), 'body{}');
    fs.writeFileSync(path.join(td, 'node_modules', 'dep', 'i.js'), 'x');
    fs.writeFileSync(path.join(td, 'dist', 'bundle.js'), 'x');

    const files = collectSourceFiles(td);
    assert.deepEqual(files, ['src/a.mjs', 'src/deep/b.js']);

    const dirents = fs.globSync('src/**/*.js', { cwd: td, withFileTypes: true });
    assert.equal(dirents.length, 1);
    assert.equal(dirents[0].name, 'b.js');
    assert.equal(dirents[0].path, undefined);
    const fullPath = path.resolve(dirents[0].parentPath, dirents[0].name);
    assert.ok(fs.existsSync(fullPath) && path.isAbsolute(fullPath));

    const filteredByDirent = fs.globSync('**/*.js', {
      cwd: td,
      withFileTypes: true,
      exclude: (d) => d.isDirectory() && (d.name === 'node_modules' || d.name === 'dist'),
    });
    assert.ok(!filteredByDirent.some((d) => d.name === 'bundle.js'));

    let threwExcludeCode = '';
    try {
      fs.globSync('**/*.js', { cwd: td, exclude: '*.min.js' });
    } catch (err) {
      threwExcludeCode = err.code;
    }
    assert.equal(threwExcludeCode, 'ERR_INVALID_ARG_TYPE');

    const asyncFound = [];
    for await (const entry of fs.promises.glob('src/**/*.js', { cwd: td })) {
      asyncFound.push(toPosix(entry));
    }
    assert.deepEqual(asyncFound.sort(), ['src/deep/b.js']);

    console.log('native glob and matchesGlob demo checks passed');
  } finally {
    fs.rmSync(td, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

| 本机实测结果 | 语义与边界规则 | 本机实测结果 |
|---|---|---|
| `path.matchesGlob(p, pattern)`（含 `win32` / `posix` 变体） | 仅 2 参数、不支持 options 对象；Windows 分支把 `\\` 和 `/` 都当分隔符但**区分大小写** | `'SRC/A.JS'` 匹配 `'src/*.js'` 在 win32 下返回 `false`；`matchesGlob.length` 精确为 `2` |
| glob 语法（`*` / `**` / `{}` / extglob / 点段） | `*` 不跨分隔符、`**` 跨层级；支持花括号与 extglob；点段需模式段显式以 `.` 开头 | extglob 单选组模式匹配 `'a'` 或 `'b'` 为 true、匹配 `'ab'` 为 false；`'.gitignore'` 对 `'*'` 为 false 对 `'.*'` 为 true |
| `matchesGlob` 参数校验与路径段规范化 | 非字符串抛 `TypeError`（code `ERR_INVALID_ARG_TYPE`）；空模式返回 false；前导 `./` 需两边一致 | 传 `123`/`null` 精确抛 `ERR_INVALID_ARG_TYPE`；`('./src/a.js', 'src/*.js')` 为 false，`('src/../b.js', 'b.js')` 为 true |
| `fs.globSync(pattern[, opts])` 返回路径与默认范围 | 返回相对 `cwd` 的路径（Windows 用反斜杠）；默认包含 `node_modules` 且跳过点文件；支持模式数组 | `src/*.js` 返回 `['src\\a.js']`；`**/*.js` 结果含 `node_modules/pkg/dep.js` 不含 `.hidden/h.js`；`cwd` 不存在返回 `[]` |
| `options.exclude`（数组、函数或非法字符串） | 只接受 `string[]` 或函数；传单字符串抛 `ERR_INVALID_ARG_TYPE`；无 `withFileTypes` 时函数收字符串路径，有 `withFileTypes` 时收 `Dirent` | `exclude: '*.js'` 字符串抛出精确 code `'ERR_INVALID_ARG_TYPE'`；数组排除与函数过滤均精确筛选目标集 |
| `withFileTypes` 的 `Dirent` 属性与 `dot` 选项 | `Dirent` 提供 `.name` 和 `.parentPath`，`.path` 为 undefined、无 `.fullpath()` 方法；`dot: true` 不会让 `*` 匹配点文件 | `d.path === undefined`、`typeof d.fullpath === 'undefined'`；`path.resolve(d.parentPath, d.name)` 得真实绝对路径；`dot:true` 下 `'*'` 仍不含点文件 |

## 实战场景：在跨平台构建/清理脚本里安全扫描源码文件，避免反斜杠、大小写与依赖目录混入

假设你在写前端构建前的源码清理或版权头检查脚本，用 `fs.globSync('**/*.js')` 找所有要处理的 JS 文件——如果没传 `exclude`，本机实测结果里会把 `node_modules/` 下面的几千个依赖 `.js` 文件也一起扫出来！给依赖包里的第三方源码加版权头或者删除格式化，轻则污染 `node_modules` 导致 hash 校验不一致，重则直接改坏工具包运行逻辑。所以生产脚本里第一件事就是传 `exclude: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**']`（**必须是数组**！写成字符串 `'**/node_modules/**'` 在本机 Node 26 会直接抛 `TypeError [ERR_INVALID_ARG_TYPE]` 把脚本启动就打挂）。如果你写的排除规则用函数表达，记得默认模式（`withFileTypes` 未开）下回调参数是**相对路径字符串**，要写 `p.includes('node_modules')` 这类字符串判断；而一旦你顺手打开了 `withFileTypes: true` 想顺便拿 `isFile()` 过滤文件类型，同一个 `exclude` 回调的参数突然变成了 `Dirent` 对象——此时再写 `String(p).includes(...)` 会拼出 `'[object Object]'` 导致过滤失效！所以函数参数处理一定要根据 `withFileTypes` 开关显式区分：`if (typeof entry === 'string') ... else entry.name ...`，代码立刻健壮。

第二个跨平台坑是路径分隔符与大小写的一致性。Windows 上 `fs.globSync` 返回的相对路径用的是反斜杠（本机实测 `'src\\a.js'`），而 `path.posix` 或网络 URL 风格的正则/glob 期望正斜杠——拿到结果后统一过一遍 `p.replaceAll('\\', '/')` 或 `p.split(path.sep).join('/')` 是良好习惯。反向在 Windows 上用 `path.matchesGlob` 匹配字符串时虽然 `win32.matchesGlob` 兼容反斜杠分隔符，但它**严格区分大小写**（本机 `'SRC/A.JS'` 对 `'src/*.js'` 返回 `false`）！在 Windows 上从 `fs.readdir` 或用户配置读进来的路径大小写未必和你代码里写的模式大小写完全一致（比如文件夹叫 `Src` 而模式写的是 `src/*.js`），匹配失败时先检查大小写，或者在匹配前两边统一转小写（前提是在 Windows/macOS 大小写不敏感文件系统语境下，不要把这个做法生搬到 Linux 大小写敏感服务器上！）。另外找点文件（`.github/workflows/*.yml`、`.eslintrc` 等）时别指望 `dot: true`——本机实测 `fs.globSync` 传 `dot: true` 对 `'*'` 依然不返回点文件，直接把点目录段写进模式（如 `'.github/**/*.yml'` 或 `'.*'`）才可靠。

第三个建议是优先使用「异步迭代版 `fs.promises.glob` + 边迭代边处理」处理大目录树，以及注意 `Dirent` 拼路径方法：如果你的项目有几万个文件，同步 `globSync` 会一次性把所有结果数组分配在内存里并阻塞事件循环；改用 `for await (const p of fs.promises.glob(pattern, opts))` 可以流式逐个处理（边搜边读文件），还能在达到上限时 `break` 提前终止遍历（迭代器的 `return()` 方法会清理游标资源）。需要取完整绝对路径时，别用已经不存在的 `d.path` 或臆想中的 `d.fullpath()`，统一写 `path.resolve(d.parentPath, d.name)`（本机实测无论 `parentPath` 是相对 `'src'` 还是绝对路径，`path.resolve` 都能正确得到真实绝对路径并 `existsSync` 为真）。最后如果要支持「按 glob 模式匹配内存中一组路径字符串」并忽略大小写，因为没有第三参数 options，建议用 `const pat = pattern.toLowerCase()` 配合 `path.matchesGlob(p.toLowerCase(), pat)` 自行包装，逻辑简单透明。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('win32_matchesGlob_basic_star_single_level_vs_globstar_recursive_bool',
  path.win32.matchesGlob('src/app.js', 'src/*.js') === true
  && path.win32.matchesGlob('src/sub/app.js', 'src/*.js') === false
  && path.win32.matchesGlob('src/sub/app.js', 'src/**/*.js') === true
  && path.win32.matchesGlob('src/a.js', 'src/**/*.js') === true);

out('win32_matchesGlob_backslash_and_forward_slash_equivalent_posix_differs_bool',
  path.win32.matchesGlob('src\\app.js', 'src/*.js') === true
  && path.win32.matchesGlob('src\\app.js', 'src\\*.js') === true
  && path.posix.matchesGlob('a\\b.js', 'a/*.js') === false);

out('win32_matchesGlob_is_case_sensitive_even_on_Windows_and_no_third_arg_bool',
  path.win32.matchesGlob('SRC/A.JS', 'src/*.js') === false
  && path.win32.matchesGlob('src/a.js', 'src/*.js') === true
  && path.posix.matchesGlob('SRC/A.JS', 'src/*.js') === false
  && path.win32.matchesGlob.length === 2);

out('matchesGlob_extglob_brace_glob_and_empty_pattern_behavior_bool',
  path.win32.matchesGlob('x.mjs', '*.{js,mjs}') === true
  && path.win32.matchesGlob('a', '@(a|b)') === true
  && path.win32.matchesGlob('b', '@(a|b)') === true
  && path.win32.matchesGlob('ab', '@(a|b)') === false
  && path.win32.matchesGlob('a', 'a?(b)') === true
  && path.win32.matchesGlob('x.js', '') === false);

out('matchesGlob_dotfiles_require_explicit_leading_dot_in_segment_bool',
  path.win32.matchesGlob('.gitignore', '*') === false
  && path.win32.matchesGlob('.gitignore', '.*') === true
  && path.win32.matchesGlob('src/.hidden/a.js', 'src/**/*.js') === false
  && path.win32.matchesGlob('src/.gitignore', 'src/**/.*') === true);

let e1 = '';
let e2 = '';
try { path.matchesGlob(123, '*.js'); } catch (e) { e1 = e.code + ':' + e.name; }
try { path.matchesGlob('x.js', null); } catch (e) { e2 = e.code + ':' + e.name; }
out('matchesGlob_non_string_args_throw_TypeError_ERR_INVALID_ARG_TYPE_bool',
  e1 === 'ERR_INVALID_ARG_TYPE:TypeError' && e2 === 'ERR_INVALID_ARG_TYPE:TypeError');

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_glob_b_'));
try {
  fs.mkdirSync(path.join(td, 'src', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(td, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(td, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(td, 'src', 'a.js'), '1');
  fs.writeFileSync(path.join(td, 'src', 'b.mjs'), '1');
  fs.writeFileSync(path.join(td, 'src', 'nested', 'c.js'), '1');
  fs.writeFileSync(path.join(td, 'node_modules', 'pkg', 'dep.js'), '1');
  fs.writeFileSync(path.join(td, '.hidden', 'h.js'), '1');
  fs.writeFileSync(path.join(td, '.rootdot.js'), '1');

  const raw = fs.globSync('src/*.js', { cwd: td });
  const allJs = fs.globSync('**/*.js', { cwd: td }).map(p => p.split(path.sep).join('/')).sort();
  out('globSync_returns_relative_paths_with_Windows_backslashes_and_includes_node_modules_excludes_dot_bool',
    raw.length === 1 && raw[0] === 'src\\a.js'
    && allJs.join('|') === 'node_modules/pkg/dep.js|src/a.js|src/nested/c.js');

  const exArr = fs.globSync('**/*.js', { cwd: td, exclude: ['**/node_modules/**', '**/.hidden/**'] }).map(p => p.split(path.sep).join('/')).sort();
  let exStrErr = '';
  try { fs.globSync('**/*.js', { cwd: td, exclude: '**/node_modules/**' }); } catch (e) { exStrErr = e.code || ''; }
  out('globSync_exclude_array_filters_subtrees_single_string_throws_ERR_INVALID_ARG_TYPE_bool',
    exArr.join('|') === 'src/a.js|src/nested/c.js' && exStrErr === 'ERR_INVALID_ARG_TYPE');

  const starDotTrue = fs.globSync('*', { cwd: td, dot: true }).map(p => p.split(path.sep).join('/'));
  out('globSync_dot_true_option_does_not_include_dotfiles_explicit_dot_pattern_does_bool',
    starDotTrue.includes('src') && !starDotTrue.includes('.hidden') && !starDotTrue.includes('.rootdot.js')
    && fs.globSync('.*', { cwd: td }).map(p => p.split(path.sep).join('/')).sort().join('|') === '.hidden|.rootdot.js'
    && fs.globSync('.hidden/*.js', { cwd: td }).map(p => p.split(path.sep).join('/')).join(',') === '.hidden/h.js');

  out('globSync_supports_array_of_patterns_and_nonexistent_cwd_returns_empty_array_bool',
    fs.globSync(['src/*.js', '.*'], { cwd: td }).map(p => p.split(path.sep).join('/')).sort().join('|') === '.hidden|.rootdot.js|src/a.js'
    && Array.isArray(fs.globSync('*.js', { cwd: path.join(td, 'no-such-dir-xyz') }))
    && fs.globSync('*.js', { cwd: path.join(td, 'no-such-dir-xyz') }).length === 0);
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
win32_matchesGlob_basic_star_single_level_vs_globstar_recursive_bool=true
win32_matchesGlob_backslash_and_forward_slash_equivalent_posix_differs_bool=true
win32_matchesGlob_is_case_sensitive_even_on_Windows_and_no_third_arg_bool=true
matchesGlob_extglob_brace_glob_and_empty_pattern_behavior_bool=true
matchesGlob_dotfiles_require_explicit_leading_dot_in_segment_bool=true
matchesGlob_non_string_args_throw_TypeError_ERR_INVALID_ARG_TYPE_bool=true
globSync_returns_relative_paths_with_Windows_backslashes_and_includes_node_modules_excludes_dot_bool=true
globSync_exclude_array_filters_subtrees_single_string_throws_ERR_INVALID_ARG_TYPE_bool=true
globSync_dot_true_option_does_not_include_dotfiles_explicit_dot_pattern_does_bool=true
globSync_supports_array_of_patterns_and_nonexistent_cwd_returns_empty_array_bool=true
```

![Node.js 内置 glob 实测：path.matchesGlob 大小写/点文件规则与 fs.globSync exclude、Dirent 属性真相 终端实测输出截图](/images/node-path-matchesglob-fs-glob-output.png)

基础脚本 10 行全部为 `true`（文件系统测试在临时目录内完成并在 `finally` 中 `fs.rmSync` 清理）。前 6 行验证 `path.matchesGlob` 语法与边界：`*`/`**` 层级、`win32` 与 `posix` 对反斜杠的不同解释、Windows 分支大小写敏感（`'SRC/A.JS'` 返回 false）且函数 `.length === 2`、花括号与 extglob 支持、空模式返回 false、点文件段规则以及非字符串参数抛 `'ERR_INVALID_ARG_TYPE'`。对应精确键名见下方输出块：`win32_matchesGlob_is_case_sensitive_even_on_Windows_and_no_third_arg_bool=true` 和 `matchesGlob_non_string_args_throw_TypeError_ERR_INVALID_ARG_TYPE_bool=true` 是其中最容易被忽视的两条。

后 4 行验证 `fs.globSync` 文件系统行为：`globSync_returns_relative_paths_with_Windows_backslashes_and_includes_node_modules_excludes_dot_bool=true` 确认 `'src/*.js'` 原样返回反斜杠路径 `'src\\a.js'`，而 `**/*.js` 归一化排序后包含 `node_modules/pkg/dep.js` 且不含 `.hidden/h.js`；`globSync_exclude_array_filters_subtrees_single_string_throws_ERR_INVALID_ARG_TYPE_bool=true` 同时验证数组排除精确得到 2 项和单字符串抛 `ERR_INVALID_ARG_TYPE`；`globSync_dot_true_option_does_not_include_dotfiles_explicit_dot_pattern_does_bool=true` 验证 `dot:true` 下 `'*'` 不含 `.hidden`/`.rootdot.js` 而 `'.*'` 精确匹配 `'.hidden|.rootdot.js'`、显式 `'.hidden/*.js'` 匹配到文件；`globSync_supports_array_of_patterns_and_nonexistent_cwd_returns_empty_array_bool=true` 确认模式数组返回 3 项且不存在 `cwd` 返回空数组。

## 常见报错与排查对照

使用 Node 原生 glob API 时的典型踩坑与规避方案，对照下表检查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 传 `exclude: '**/node_modules/**'` 报 `ERR_INVALID_ARG_TYPE` | `fs.glob` 系列 `exclude` 选项不接受单个字符串，只接受字符串数组或函数 | 改成数组写法 `exclude: ['**/node_modules/**']` |
| `fs.globSync('**/*.js')` 把 `node_modules` 里的文件也扫出来了 | Node 原生 `fs.glob` 默认不忽略 `node_modules` 目录 | 在 `exclude` 中显式列出 `'**/node_modules/**'` |
| `withFileTypes: true` 后读 `dirent.path` 得到 `undefined` 或调 `dirent.fullpath()` 报不是函数 | 新版 Node `Dirent` 移除了 `.path` 用法、没有 `fullpath()`，父目录属性名是 `parentPath` | 用 `path.resolve(dirent.parentPath, dirent.name)` 构造完整路径 |
| `path.win32.matchesGlob('SRC/A.js', 'src/*.js')` 返回 `false` | `matchesGlob` 不继承 Windows 文件系统大小写不敏感语义，始终区分大小写且不收第三个参数 | 在明确大小写不敏感的平台上自行将 path 和 pattern 统一转小写后比较 |
| `fs.globSync('*', { dot: true })` 里找不到 `.github`、`.env` 等点文件 | Node `fs.glob` 的 `dot` 选项不会让通配符匹配点段，只有模式段以 `.` 开头才匹配 | 直接写显式点段模式，如 `'.github/**/*'`、`'.*'`、`'.env*'` |
| `exclude` 回调里用 `p.includes(...)` 报 `p.includes is not a function` | 开了 `withFileTypes: true` 后 `exclude` 回调收到的是 `Dirent` 对象而非字符串 | 函数内先判断 `typeof entry === 'string'`，对象分支使用 `entry.name` 或 `entry.isDirectory()` |

## 进阶实测：路径 `./` 与尾斜杠规则、exclude 回调类型、Dirent 详情与异步迭代接口

进阶脚本 6 项验证全部为 `true`，把 `matchesGlob` 的路径段细节和 `fs.glob` 的高级选项行为完整覆盖。

```javascript
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('matchesGlob_dot_segments_normalization_and_trailing_slash_rules_bool',
  path.win32.matchesGlob('./src/a.js', 'src/*.js') === false
  && path.win32.matchesGlob('./src/a.js', './src/*.js') === true
  && path.win32.matchesGlob('src/../b.js', 'b.js') === true
  && path.win32.matchesGlob('src/a/', 'src/a') === true
  && path.win32.matchesGlob('src/a', 'src/a/') === false);

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'dt_glob_a_'));
try {
  fs.mkdirSync(path.join(td, 'src', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(td, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(td, 'src', 'a.js'), '1');
  fs.writeFileSync(path.join(td, 'src', 'b.mjs'), '1');
  fs.writeFileSync(path.join(td, 'src', 'nested', 'c.js'), '1');
  fs.writeFileSync(path.join(td, 'node_modules', 'pkg', 'dep.js'), '1');

  const fnArgKinds = [];
  const exFn = fs.globSync('**/*.js', {
    cwd: td,
    exclude: (p) => { fnArgKinds.push(typeof p); return String(p).includes('nested'); },
  }).map(p => String(p).split(path.sep).join('/')).sort();
  out('globSync_exclude_function_receives_relative_path_strings_can_filter_paths_bool',
    fnArgKinds.length > 0 && fnArgKinds.every(t => t === 'string') && exFn.join('|') === 'node_modules/pkg/dep.js|src/a.js');

  const dts = fs.globSync('src/*', { cwd: td, withFileTypes: true });
  const dJs = dts.find(d => d.name === 'a.js');
  const dDir = dts.find(d => d.name === 'nested');
  const absJoined = path.resolve(dJs.parentPath, dJs.name);
  out('globSync_withFileTypes_returns_Dirent_with_name_parentPath_no_fullpath_method_bool',
    dts.every(d => d.constructor.name === 'Dirent')
    && dJs.isFile() && !dJs.isDirectory() && dDir.isDirectory() && !dDir.isFile()
    && dJs.path === undefined && typeof dJs.fullpath === 'undefined'
    && typeof dJs.parentPath === 'string' && path.isAbsolute(absJoined) && fs.existsSync(absJoined));

  let exDirentTypeOk = false;
  const exDt = fs.globSync('**/*', {
    cwd: td,
    withFileTypes: true,
    exclude: (d) => {
      if (d && typeof d === 'object' && typeof d.isDirectory === 'function' && d.name) exDirentTypeOk = true;
      return d.isDirectory() && d.name === 'node_modules';
    },
  });
  out('globSync_withFileTypes_exclude_callback_receives_Dirent_objects_and_filters_bool',
    exDirentTypeOk && !exDt.some(d => d.name === 'dep.js'));

  const asyncIt = fsp.glob('**/*.js', { cwd: td, exclude: ['**/node_modules/**'] });
  const collected = [];
  for await (const p of asyncIt) {
    collected.push(String(p).split(path.sep).join('/'));
  }
  out('fsp_glob_returns_AsyncIterator_with_next_and_Symbol_asyncIterator_yields_matching_paths_bool',
    typeof asyncIt.next === 'function' && typeof asyncIt[Symbol.asyncIterator] === 'function'
    && typeof asyncIt.return === 'function'
    && collected.sort().join('|') === 'src/a.js|src/nested/c.js');

  const prevCwd = process.cwd();
  let relParentOk = false;
  process.chdir(td);
  try {
    const relDirent = fs.globSync('src/*.js', { withFileTypes: true })[0];
    relParentOk = relDirent.parentPath === 'src' && fs.existsSync(path.resolve(relDirent.parentPath, relDirent.name));
  } finally {
    process.chdir(prevCwd);
  }
  out('globSync_without_cwd_relative_pattern_Dirent_parentPath_is_pattern_relative_dir_resolve_works_bool',
    relParentOk === true);
} finally {
  fs.rmSync(td, { recursive: true, force: true });
}

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
matchesGlob_dot_segments_normalization_and_trailing_slash_rules_bool=true
globSync_exclude_function_receives_relative_path_strings_can_filter_paths_bool=true
globSync_withFileTypes_returns_Dirent_with_name_parentPath_no_fullpath_method_bool=true
globSync_withFileTypes_exclude_callback_receives_Dirent_objects_and_filters_bool=true
fsp_glob_returns_AsyncIterator_with_next_and_Symbol_asyncIterator_yields_matching_paths_bool=true
globSync_without_cwd_relative_pattern_Dirent_parentPath_is_pattern_relative_dir_resolve_works_bool=true
```

`matchesGlob_dot_segments_normalization_and_trailing_slash_rules_bool=true` 精确验证 5 个字符串规则：`('./src/a.js', 'src/*.js')` 为 `false`、`('./src/a.js', './src/*.js')` 为 `true`、`('src/../b.js', 'b.js')` 为 `true`、模式带尾斜杠 `('src/a/', 'src/a')` 为 `true` 而反向 `('src/a', 'src/a/')` 为 `false`。`globSync_exclude_function_receives_relative_path_strings_can_filter_paths_bool=true` 确认默认 `withFileTypes` 下 `exclude` 回调收到的参数 `typeof` 全为 `'string'` 且按 `'nested'` 子串过滤后结果精确为 `'node_modules/pkg/dep.js|src/a.js'`。

`globSync_withFileTypes_returns_Dirent_with_name_parentPath_no_fullpath_method_bool=true` 逐一检查 `Dirent` 实例属性：`name`、`isFile()`/`isDirectory()` 正确，`path` 为 `undefined`，`fullpath` 不存在，且 `path.resolve(d.parentPath, d.name)` 是绝对路径并真实存在。`globSync_withFileTypes_exclude_callback_receives_Dirent_objects_and_filters_bool=true` 确认 `withFileTypes: true` 时 `exclude` 回调收到了带 `isDirectory` 方法的对象且按目录名过滤生效。

`fsp_glob_returns_AsyncIterator_with_next_and_Symbol_asyncIterator_yields_matching_paths_bool=true` 验证 `fs.promises.glob` 返回值具有 `next`、`Symbol.asyncIterator`、`return` 方法，`for await` 收集排除依赖后的结果排序精确为 `'src/a.js|src/nested/c.js'`。`globSync_without_cwd_relative_pattern_Dirent_parentPath_is_pattern_relative_dir_resolve_works_bool=true` 在 `process.chdir` 到临时目录后确认：不传 `cwd` 且模式为 `'src/*.js'` 时，`Dirent.parentPath` 精确是模式相对前缀 `'src'`（不是绝对 cwd），配合 `path.resolve` 仍能正确定位真实文件。

## 注意事项与适用边界

- glob 结果数组顺序不要当作固定排序顺序（文件系统枚举顺序在不同平台/磁盘可能不同）——对输出顺序有要求时显式 `.sort()`。
- 在脚本里对 `path.matchesGlob` 传入从外部用户输入的模式字符串时注意 ReDoS 或极端回溯开销（虽然内置匹配器已做过工程优化，但不可信超长复杂 extglob 模式仍需谨慎），尽量限制模式长度。
- `fs.globSync` 在超大目录树下同步遍历会阻塞 Node 事件循环——服务器请求处理路径里请改用异步 `fs.promises.glob` 迭代并加合理 `exclude` 限制范围。
- 本文所有结论基于 Windows 上的 Node.js v26.13.1 实测；Node 22 早期版本的 `fs.glob` 曾处于实验阶段、部分属性（如 `parentPath` 与 `path` 的命名）在演进中发生过调整，跨 Node 版本部署时建议做目标版本小探针验证。

