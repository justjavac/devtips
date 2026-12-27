---
title: npm ci 干净安装实测：为什么它删整个 node_modules、锁文件强校验与 file 依赖软链陷阱
slug: npm-ci-clean-install
summary: 实测 npm ci 清空重装、锁文件强校验与生命周期脚本边界，以及 file 依赖软链与压缩包差异。
category: dev-basics
tools:
- nodejs
- npm
toolVersion: npm 11.20.0（Node.js v26.13.1）
verifiedAt: '2026-12-17'
publishedAt: '2026-12-17'
tags:
- nodejs
- dev-env
- troubleshooting
---

CI 流水线或新同事拉代码时，标准建议都是「用 `npm ci` 不要用 `npm install`」。但 `npm ci` 并不是「干净一点的 npm install」：它有一套完全不同于 `npm install` 的硬规则——**没有 `package-lock.json` 直接拒绝运行**；`package.json` 和锁文件有一点不同步就报 `EUSAGE` 退出；**先把整个 `node_modules` 目录删掉**再严格按锁文件还原；而且从不修改锁文件。

同时实测还发现了一个很多人踩过的坑：你在本地用 `"file:../my-lib"` 写的本地目录依赖，跟压缩包形式的 `file:../my-lib-1.0.0.tgz` 依赖，在 `node_modules` 里一个是链接、一个是独立副本，`npm ci` 之后的表现完全不同。下面全部断网离线（`--offline` + 本地依赖）在本机真实执行验证。

## 操作与核心参数

CI 与本地复现最常用的 npm ci 参数组合：

```bash
# 标准 CI 干净安装（严格按 package-lock.json 还原，失败即报错）
npm ci

# 完全禁止生命周期脚本（审计不可信依赖、或沙箱无编译工具链时常用）
npm ci --ignore-scripts

# 只装生产依赖、跳过 devDependencies（注意锁文件本身不变）
npm ci --omit=dev

# 内网/离线缓存已预热环境强制离线安装（不访问 registry）
npm ci --offline --no-audit --no-fund

# 对比：npm install 会按 package.json 范围解析并可能更新 package-lock.json
```

| 特性 / 参数 | npm ci 的行为 | 与 npm install 的关键差异 |
|---|---|---|
| 锁文件要求 | 必须存在 package-lock.json（或 npm-shrinkwrap.json），缺失立即报错退出 | npm install 没有锁文件时会自动生成一份新的 |
| 依赖声明同步检查 | package.json 与锁文件不一致时报 `EUSAGE`（提示必须同步）并退出非零 | npm install 会顺手更新锁文件把版本装成新声明的样子 |
| 对 node_modules 的处理 | **安装前删除整个 node_modules 目录**再重建（连目录里的临时垃圾文件一起清掉） | npm install 做增量增删改，保留无关多余文件并尝试复用已有目录 |
| 是否改写锁文件 | 绝不改写 package-lock.json（实测安装前后 SHA256 哈希完全相同） | npm install 在依赖范围或版本变动时会改写锁文件 |
| 生命周期脚本 | 默认执行依赖的 preinstall/install/postinstall；加 `--ignore-scripts` 才全部跳过 | 两者默认行为一致，都执行脚本，都可加 `--ignore-scripts` |
| 目录型 `file:../pkg` 依赖 | 在 node_modules 中创建指向源目录的链接（Windows 重解析点），改源目录立即生效 | 与 `npm install` 相同；但 `file:` 指向 `.tgz` 包时才是解包出来的独立副本 |

## 基础实测：用本地打包 tgz 离线安装，人为弄脏 node_modules 后再跑 npm ci

脚本全程在临时沙盒目录内通过本机 `npm-cli.js` 调用 npm（传入 `--offline --no-audit --no-fund` 确保零外网请求）。先造一个带 `postinstall` 写标记文件脚本的本地包 `dep-a` 并用 `npm pack` 打成 `.tgz`，在测试项目里以 `file:../dep-a-1.0.0.tgz` 声明依赖执行 `npm install --ignore-scripts` 生成锁文件；随后篡改已安装的 `index.js`、丢入额外垃圾文件，再执行 `npm ci --ignore-scripts` 检验还原能力；最后分别制造锁文件不同步与缺失锁文件两种错误现场观察退出码与错误码。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function findNpmCli() {
  const w = spawnSync('where.exe', ['npm'], { encoding: 'utf8' });
  assert.equal(w.status, 0, 'npm not found in PATH');
  const lines = w.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    const cand = path.join(path.dirname(line), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(cand)) return cand;
  }
  for (const p of process.env.PATH.split(path.delimiter)) {
    const cand = path.join(p, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error('npm-cli.js not found');
}
const npmCli = findNpmCli();

function npm(args, cwd) {
  const r = spawnSync(process.execPath, [npmCli, ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CI: '1', NPM_CONFIG_UPDATE_NOTIFIER: 'false', NPM_CONFIG_FUND: 'false', NPM_CONFIG_AUDIT: 'false' }
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const root = process.cwd();
const depDir = path.join(root, 'dep-a');
fs.mkdirSync(depDir, { recursive: true });
const goodJs = 'module.exports = "good-v1";\n';
fs.writeFileSync(path.join(depDir, 'index.js'), goodJs);
fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify({
  name: 'dep-a', version: '1.0.0', main: 'index.js',
  scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'postinstall.flag\',\'ran\')"' }
}, null, 2));

const pk = npm(['pack', '--offline', '--pack-destination', root, '.'], depDir);
assert.equal(pk.code, 0, 'npm pack failed: ' + pk.out);
const tgzPath = path.join(root, 'dep-a-1.0.0.tgz');
assert.ok(fs.existsSync(tgzPath));

const app = path.join(root, 'app');
fs.mkdirSync(app, { recursive: true });
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
  name: 'demo-app', version: '1.0.0', private: true,
  dependencies: { 'dep-a': 'file:../dep-a-1.0.0.tgz' }
}, null, 2));

const install = npm(['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], app);
assert.equal(install.code, 0, 'initial install failed: ' + install.out);
const lockPath = path.join(app, 'package-lock.json');
const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(lockPath)).digest('hex');

const installedJs = path.join(app, 'node_modules', 'dep-a', 'index.js');
const isSymlink = fs.lstatSync(path.join(app, 'node_modules', 'dep-a')).isSymbolicLink();
console.log('tarball_dep_not_symlink=' + (!isSymlink));
assert.equal(isSymlink, false);

// Dirty node_modules: corrupt installed file and drop extraneous junk file
fs.writeFileSync(installedJs, 'module.exports = "CORRUPTED";\n');
fs.writeFileSync(path.join(app, 'node_modules', 'extra-junk.txt'), 'junk');

const ci1 = npm(['ci', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], app);
assert.equal(ci1.code, 0, 'npm ci failed: ' + ci1.out);
const hashAfter = crypto.createHash('sha256').update(fs.readFileSync(lockPath)).digest('hex');
console.log('ci_wiped_extra_junk_file=' + (!fs.existsSync(path.join(app, 'node_modules', 'extra-junk.txt'))));
console.log('ci_restored_corrupted_dep_file=' + (fs.readFileSync(installedJs, 'utf8') === goodJs));
console.log('ci_lockfile_sha256_unchanged=' + (hashBefore === hashAfter));
console.log('ci_ignore_scripts_skipped_postinstall=' + (!fs.existsSync(path.join(app, 'node_modules', 'dep-a', 'postinstall.flag'))));
assert.ok(!fs.existsSync(path.join(app, 'node_modules', 'extra-junk.txt')));
assert.equal(fs.readFileSync(installedJs, 'utf8'), goodJs);
assert.equal(hashBefore, hashAfter);

const ciScripts = npm(['ci', '--offline', '--no-audit', '--no-fund'], app);
console.log('ci_without_ignore_scripts_exit_zero=' + (ciScripts.code === 0));
console.log('ci_postinstall_flag_exists=' + fs.existsSync(path.join(app, 'node_modules', 'dep-a', 'postinstall.flag')));

// Make package.json and lockfile out of sync using a local folder dep (no network needed)
const extraDir = path.join(root, 'dep-extra');
fs.mkdirSync(extraDir, { recursive: true });
fs.writeFileSync(path.join(extraDir, 'package.json'), JSON.stringify({ name: 'dep-extra', version: '1.0.0', main: 'index.js' }));
fs.writeFileSync(path.join(extraDir, 'index.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
  name: 'demo-app', version: '1.0.0', private: true,
  dependencies: { 'dep-a': 'file:../dep-a-1.0.0.tgz', 'dep-extra': 'file:../dep-extra' }
}, null, 2));
const ciBad = npm(['ci', '--offline', '--no-audit', '--no-fund'], app);
console.log('ci_out_of_sync_exit_nonzero=' + (ciBad.code !== 0));
console.log('ci_out_of_sync_has_EUSAGE=' + (ciBad.out.includes('EUSAGE') && ciBad.out.includes('in sync')));
assert.notEqual(ciBad.code, 0);
assert.ok(ciBad.out.includes('EUSAGE'), ciBad.out);

// Missing lockfile fails before any install
fs.unlinkSync(lockPath);
const ciNoLock = npm(['ci', '--offline', '--no-audit', '--no-fund'], app);
console.log('ci_missing_lock_exit_nonzero=' + (ciNoLock.code !== 0));
console.log('ci_missing_lock_mentions_lockfile=' + (ciNoLock.out.includes('package-lock.json')));
assert.notEqual(ciNoLock.code, 0);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
tarball_dep_not_symlink=true
ci_wiped_extra_junk_file=true
ci_restored_corrupted_dep_file=true
ci_lockfile_sha256_unchanged=true
ci_ignore_scripts_skipped_postinstall=true
ci_without_ignore_scripts_exit_zero=true
ci_postinstall_flag_exists=true
ci_out_of_sync_exit_nonzero=true
ci_out_of_sync_has_EUSAGE=true
ci_missing_lock_exit_nonzero=true
ci_missing_lock_mentions_lockfile=true
```

![npm ci 干净安装实测：为什么它删整个 node_modules、锁文件强校验与 file 依赖软链陷阱 终端实测输出截图](/images/npm-ci-clean-install-output.png)

前两行回答「npm ci 到底会不会清空我改过的 node_modules」：实测它不仅把我们在 `node_modules` 里手丢进去的 `extra-junk.txt` 清得干干净净（`ci_wiped_extra_junk_file=true`），还把被故意改成 `'CORRUPTED'` 的依赖文件完整恢复成了打包时的原始内容（`ci_restored_corrupted_dep_file=true`）。同时锁文件本身的 SHA256 哈希前后一字不差（`ci_lockfile_sha256_unchanged=true`），而打包安装的目录依赖确实是独立目录而不是符号链接（`tarball_dep_not_symlink=true`）。这就是为什么 CI 上跑 `npm ci` 能得到可复现的环境——`node_modules` 里任何手工热修过的补丁都会在下次 `npm ci` 时灰飞烟灭（所以调包请在源包里改或用 `patch-package` 之类写进仓库，千万别去 `node_modules` 里直接改完就提交 CI）。

生命周期脚本部分验证了开关边界：加 `--ignore-scripts` 时 `postinstall.flag` 没有被创建（`ci_ignore_scripts_skipped_postinstall=true`）；不加 `--ignore-scripts` 正常跑 `npm ci` 退出码为 0（`ci_without_ignore_scripts_exit_zero=true`）且 `postinstall.flag` 出现了（`ci_postinstall_flag_exists=true`）。所以**不要默认以为 npm ci 跳过脚本**——恰恰相反它默认执行脚本，在内网沙箱或审计未知包时才显式加 `--ignore-scripts`。

最后四行是 npm ci 作为 CI 守门员最硬的两条规则：往 `package.json` 里加一个本地依赖但没更新锁文件，`npm ci` 直接非零退出（`ci_out_of_sync_exit_nonzero=true`），输出包含 `EUSAGE` 与 `in sync` 同步提示（`ci_out_of_sync_has_EUSAGE=true`）；把锁文件删掉后同样非零退出（`ci_missing_lock_exit_nonzero=true`），报错里明确提到需要 `package-lock.json`（`ci_missing_lock_mentions_lockfile=true`）。对比之下如果你跑的是 `npm install`，这两种情况它都会「体贴地」自动改锁文件装上新依赖——在 CI 里把代码改坏了却不自知，这正是 CI 应该坚持用 `npm ci` 的核心原因。

## 常见报错与排查对照

执行 npm ci 报错或结果不符合预期时，按现象对照排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `npm ERR! code EUSAGE` 且提示 `can only install packages when your package.json and package-lock.json ... are in sync` | 手动改了 package.json 的版本范围或增删依赖，但没同步更新提交 package-lock.json（或合并分支时锁文件解冲突解坏了） | 在本地开发机用正常网络跑 `npm install` 更新并核对锁文件 diff，一起提交后再跑 CI，不要在 CI 里改用 `npm install` 掩盖 |
| `npm ERR! code EUSAGE` 提示需要 existing shrinkwrap / lock file | 仓库里漏提交了 package-lock.json（被 `.gitignore` 误忽略或 .npmignore 规则误伤） | 检查 `.gitignore` 是否忽略了锁文件；应用项目务必提交 package-lock.json（开源库本身包被引用时不带锁文件，但库仓库自身 CI 仍应提交锁文件） |
| CI 上 `npm ci` 报 `EPERM` / `EBUSY` / 文件被占用无法删除 | Windows 上杀毒软件实时扫描、编辑器语言服务或正在运行的 node 进程锁住了旧 node_modules 里的句柄 | 先停掉引用该项目 node_modules 的 dev server 与文件监视器，稍后重试；长期给开发目录加杀软排除项（注意安全边界） |
| 跑完 `npm ci --ignore-scripts` 后某个原生模块（如 esbuild/sharp 等）报错找不到二进制或绑定 | 部分原生包依赖 install/postinstall 脚本下载或放置平台二进制，跳过脚本后二进制没就位 | 只在可信环境去掉 `--ignore-scripts` 正常安装；或单独执行对应包受信任的构建步骤，确认平台 optionalDependencies 完整 |
| 刚提交的本地热修包进了 node_modules，CI 一跑 npm ci 就复现老 bug | 调试时直接改了 node_modules 里的文件没改源包；或者依赖指向本地目录链接而 CI 路径不同 | 把修复写进依赖源码重新发包/打包；monorepo 内部依赖走工作区协议声明，跨机部署不要依赖本机绝对路径 `file:` 链接 |

## 进阶实战：目录链接依赖 vs 压缩包快照依赖，以及 `--omit=dev` 对锁文件的影响

进阶脚本对比两类 `file:` 依赖的真实物理形态：目录形式 `file:../dir-pkg` 与压缩包形式 `file:../dir-pkg-1.0.0.tgz` 分别安装后，用 `fs.lstatSync().isSymbolicLink()` 和 `fs.realpathSync()` 检查链接关系，修改源目录文件后观察 `node_modules` 内读到的内容是否立即变化、`npm ci` 后链接是否保持；随后构造含生产依赖与开发依赖的项目执行 `npm ci --omit=dev`，核对磁盘安装结果与锁文件内容是否保留 dev 条目。

```javascript
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function findNpmCli() {
  const w = spawnSync('where.exe', ['npm'], { encoding: 'utf8' });
  const lines = w.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    const cand = path.join(path.dirname(line), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error('npm-cli.js not found');
}
const npmCli = findNpmCli();
function npm(args, cwd) {
  const r = spawnSync(process.execPath, [npmCli, ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CI: '1', NPM_CONFIG_UPDATE_NOTIFIER: 'false' }
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const root = process.cwd();
// 1. Directory file: dep (junction/symlink to source) vs tarball snapshot dep
const src = path.join(root, 'dir-pkg');
fs.mkdirSync(src, { recursive: true });
fs.writeFileSync(path.join(src, 'index.js'), 'module.exports = "from-dir-v1";\n');
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'dir-pkg', version: '1.0.0', main: 'index.js' }));
const pk = npm(['pack', '--offline', '--pack-destination', root, '.'], src);
assert.equal(pk.code, 0, pk.out);

const app1 = path.join(root, 'app-dir-link');
fs.mkdirSync(app1, { recursive: true });
fs.writeFileSync(path.join(app1, 'package.json'), JSON.stringify({
  name: 'app-dir-link', version: '1.0.0', private: true,
  dependencies: { 'dir-pkg': 'file:../dir-pkg' }
}, null, 2));
const in1 = npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], app1);
assert.equal(in1.code, 0, in1.out);
const linkPath = path.join(app1, 'node_modules', 'dir-pkg');
const st = fs.lstatSync(linkPath);
console.log('file_dir_dep_lstat_is_symlink=' + st.isSymbolicLink());
const realTarget = fs.realpathSync(linkPath);
console.log('file_dir_dep_realpath_is_source_folder=' + (path.resolve(realTarget) === path.resolve(src)));

// Edit source folder AFTER install -> visible immediately without reinstall!
fs.writeFileSync(path.join(src, 'index.js'), 'module.exports = "LIVE-EDIT-V2";\n');
const throughNodeModules = fs.readFileSync(path.join(linkPath, 'index.js'), 'utf8');
console.log('editing_source_immediately_visible_in_node_modules=' + (throughNodeModules.includes('LIVE-EDIT-V2')));

// Run npm ci on directory link project
const ciDir = npm(['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], app1);
assert.equal(ciDir.code, 0, ciDir.out);
console.log('npm_ci_keeps_dir_link_pointing_to_source=' + (fs.readFileSync(path.join(linkPath, 'index.js'), 'utf8').includes('LIVE-EDIT-V2')));

// Contrast with tarball dependency: editing source after pack does NOT change installed copy
fs.writeFileSync(path.join(src, 'index.js'), 'module.exports = "TARBALL-SNAPSHOT-V3";\n');
assert.equal(npm(['pack', '--offline', '--pack-destination', root, '.'], src).code, 0);
const app2 = path.join(root, 'app-tgz');
fs.mkdirSync(app2, { recursive: true });
fs.writeFileSync(path.join(app2, 'package.json'), JSON.stringify({
  name: 'app-tgz', version: '1.0.0', private: true,
  dependencies: { 'dir-pkg': 'file:../dir-pkg-1.0.0.tgz' }
}, null, 2));
const in2 = npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], app2);
assert.equal(in2.code, 0, in2.out);
console.log('tarball_install_is_symlink=' + fs.lstatSync(path.join(app2, 'node_modules', 'dir-pkg')).isSymbolicLink());
fs.writeFileSync(path.join(src, 'index.js'), 'module.exports = "EDITED-AFTER-PACK";\n');
console.log('tarball_installed_content_stays_packed_snapshot=' + (fs.readFileSync(path.join(app2, 'node_modules', 'dir-pkg', 'index.js'), 'utf8').includes('TARBALL-SNAPSHOT-V3')));
assert.ok(fs.readFileSync(path.join(app2, 'node_modules', 'dir-pkg', 'index.js'), 'utf8').includes('TARBALL-SNAPSHOT-V3'));

// 2. npm ci --omit=dev keeps lockfile intact but skips devDependencies on disk
const depProd = path.join(root, 'prod-lib');
const depDev = path.join(root, 'dev-lib');
for (const [dir, name] of [[depProd, 'prod-lib'], [depDev, 'dev-lib']]) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = "' + name + '";\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
  assert.equal(npm(['pack', '--offline', '--pack-destination', root, '.'], dir).code, 0);
}
const app3 = path.join(root, 'app-omit');
fs.mkdirSync(app3, { recursive: true });
fs.writeFileSync(path.join(app3, 'package.json'), JSON.stringify({
  name: 'app-omit', version: '1.0.0', private: true,
  dependencies: { 'prod-lib': 'file:../prod-lib-1.0.0.tgz' },
  devDependencies: { 'dev-lib': 'file:../dev-lib-1.0.0.tgz' }
}, null, 2));
assert.equal(npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], app3).code, 0);
const ciOmit = npm(['ci', '--omit=dev', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], app3);
assert.equal(ciOmit.code, 0, ciOmit.out);
console.log('omit_dev_installed_prod_dep=' + fs.existsSync(path.join(app3, 'node_modules', 'prod-lib', 'index.js')));
console.log('omit_dev_skipped_dev_dep=' + (!fs.existsSync(path.join(app3, 'node_modules', 'dev-lib'))));
const lockAfterOmit = JSON.parse(fs.readFileSync(path.join(app3, 'package-lock.json'), 'utf8'));
const lockHasDev = Object.keys(lockAfterOmit.packages || {}).some(k => k.includes('node_modules/dev-lib'));
console.log('lockfile_still_lists_dev_dep_after_omit=' + lockHasDev);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
file_dir_dep_lstat_is_symlink=true
file_dir_dep_realpath_is_source_folder=true
editing_source_immediately_visible_in_node_modules=true
npm_ci_keeps_dir_link_pointing_to_source=true
tarball_install_is_symlink=false
tarball_installed_content_stays_packed_snapshot=true
omit_dev_installed_prod_dep=true
omit_dev_skipped_dev_dep=true
lockfile_still_lists_dev_dep_after_omit=true
```

这组实验把「改本地依赖源码为什么不生效 / 为什么又生效得太快」彻底讲透了。目录形式 `file:../dir-pkg` 安装后，`lstat` 判定 `isSymbolicLink()` 为 `true`（`file_dir_dep_lstat_is_symlink=true`——Windows 上 npm 常创建目录 junction/符号链接重解析点，`lstat` 统一报符号链接），`realpath` 解析出来就是源目录本身（`file_dir_dep_realpath_is_source_folder=true`）。所以你在源目录改一行代码，**不用重新 install**，立刻就能从 `node_modules/dir-pkg/index.js` 读到新内容（`editing_source_immediately_visible_in_node_modules=true`）；即使随后跑了 `npm ci`，它依然指回源目录读到你刚改的内容（`npm_ci_keeps_dir_link_pointing_to_source=true`）。本地联调未发布包时这是巨大便利（但发布前要把 `file:` 换成正式版本号，因为别人机器上没有你的 `../dir-pkg`）。

反观压缩包依赖：`npm pack` 打出来的 tgz 安装后不是链接（`tarball_install_is_symlink=false`），而是解包出来的独立副本。重新打包写入版本 V3 安装后，再把源目录改成别的字符串，已安装副本纹丝不动、保持打包快照内容（`tarball_installed_content_stays_packed_snapshot=true`）。所以用 tgz 形式测试本地包更接近真实用户从 registry 下载的体验；改了源码必须重新 `npm pack` 并刷新安装，才能看到变化——否则会出现「我明明改了源码怎么还是旧逻辑」的错觉。

最后三行验证 `npm ci --omit=dev` 的精确语义：磁盘上生产依赖正常就位（`omit_dev_installed_prod_dep=true`），开发依赖目录完全没安装（`omit_dev_skipped_dev_dep=true`），但打开 `package-lock.json` 看，`dev-lib` 的记录**依然原封不动躺在锁文件里**（`lockfile_still_lists_dev_dep_after_omit=true`）。这点对缓存设计很重要：缓存 `node_modules` 时如果同一份锁文件先跑 `--omit=dev` 再直接复用给需要跑测试（含 devDependencies）的任务，测试工具会找不到——缓存键要把 omit 配置或 NODE_ENV 纳入区分。

## 注意事项与适用边界

- `npm ci` 每次全量删除重建 `node_modules`，大项目本地反复跑一定比 `npm install` 慢，这是设计上的「牺牲增量换确定性」，不要为了本地快就删掉 CI 里的 npm ci
- npm 11 默认仍会运行依赖生命周期脚本（本篇实测 postinstall 标记文件正常生成）；如果团队有脚本供应链安全要求，可在 `.npmrc` 设 `ignore-scripts=true` 并配合按需白名单审批
- monorepo 工作区里 `npm ci` 应在锁文件所在的仓库根目录运行；在子包里单独跑 `npm ci` 找不到根锁文件会直接报 EUSAGE
- `--omit=dev` 只控制安装哪些依赖到磁盘，不会改变 `npm run` 行为——生产环境跑构建（如 `vite build`、`tsc`）若把构建工具装在 devDependencies 又用了 `--omit=dev`，构建阶段会缺命令；应在镜像构建阶段完整装依赖，编译后再裁剪生产依赖
