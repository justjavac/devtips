---
title: npm pack 本地打包实测：files 白名单与强制包含、.npmignore 优先级、dry-run 脚本副作用
slug: npm-pack
summary: 实测 npm pack 文件白名单与强制包含、忽略文件优先级与 dry-run 脚本副作用。
category: dev-basics
tools:
- nodejs
- npm
toolVersion: npm 11.20.0（Node.js v26.13.1，Windows）
verifiedAt: '2026-12-06'
publishedAt: '2026-12-06'
tags:
- npm
- npm-pack
- packaging
- release
- devops
---

发包到 npm 前如果不先跑一遍 `npm pack --dry-run`，经常会出现两类事故：一是把 `.env`、测试数据、源码草稿甚至几十个 MB 的构建缓存一起发出去泄露内部信息；二是反过来漏装了入口文件，别人装完 `require` 直接报 `MODULE_NOT_FOUND`。

关于 `npm pack` 的文件筛选规则，网上很多教程讲的「`.gitignore` 会改名成 `.npmignore` 塞进包」「`--dry-run` 只是纯预览不会执行脚本」「`main` 入口写错文件名也会被拦下」等说法，在 npm 11 实测下来有的已经过时、有的甚至完全相反——尤其是 **`npm pack --dry-run` 居然会真实执行 `prepack` 和 `postpack` 脚本并在磁盘上留下文件**！

本文用 npm 11.20.0（Node.js v26.13.1）完全离线做本地打包，再用 Python 标准库 `tarfile` 真实解开生成的 `.tgz` 包逐项核对，把 npm pack 的真实规则摆到台面上。

## 操作与核心参数

发包前安全检查与打包验收的实用命令组合：

```bash
# 1. 发包前先看将打入包的完整文件列表、大小和 integrity（不生成 .tgz 文件，但注意：默认会跑 prepack/postpack！）
npm pack --dry-run

# 2. 输出结构化 JSON 方便脚本自动核对文件清单（CI 里强烈推荐）
npm pack --dry-run --json

# 3. 只想纯预览文件列表、坚决禁止执行任何 prepack/postpack 生命周期脚本（审查陌生包必加）：
npm pack --dry-run --ignore-scripts --json

# 4. CI 里打包并把 .tgz 产物直接输出到指定目录（不用去包里找文件再移动）
npm pack ./packages/my-lib --pack-destination ./dist-artifacts

# 5. package.json 推荐配置：用 files 白名单精确圈定发布目录，比在 .npmignore 里逐个排除安全得多
# {
#   "name": "@scope/demo-tool",
#   "main": "./dist/index.js",
#   "types": "./dist/index.d.ts",
#   "files": ["dist", "README.md"],
#   "bin": { "my-cli": "./bin/cli.js" }
# }

# 6. 检查生成的 tgz 真实内容（Git Bash / Linux 下；Windows PowerShell 里可用 tar -tf）
tar -tzf scope-demo-tool-1.2.3.tgz
```

| 配置 / 命令选项 | 真实打包规则 | 本机实测结果 |
|---|---|---|
| `package.json` 的 `files` 数组 | 白名单机制：只收录列出的文件/目录；未列出的 src、test、.env 等默认排除 | `src/raw.ts`、`test/`、`.env` 全部未进包，`lib` 目录整体进包 |
| 强制包含文件（README、LICENSE、package.json、`main`） | 即使不在 `files` 白名单甚至写进忽略规则，npm 仍会强制放进包 | README/LICENSE 未写 files 也进包；main 指向的入口强制包含 |
| 同时存在 `.npmignore` 和 `.gitignore` | `.npmignore` 优先级更高：只要存在 `.npmignore`，`.gitignore` 就被忽略（前提是没有 `files` 白名单主导） | `.npmignore` 未忽略 `dist/` 时，`.gitignore` 里的 `dist/` 照样进包 |
| `.npmignore` / `.gitignore` 文件本身是否入包 | npm 11 下两者本身都被默认排除，不会把 `.gitignore` 改名成 `.npmignore` 塞进包 | tar 包内既无 `.gitignore` 也无 `.npmignore`，无改名打包现象 |
| `npm pack --dry-run` | 不写出最终 `.tgz` 文件，但默认照样执行 `prepack` 与 `postpack` 脚本！ | 磁盘上真实生成了 prepack 产物和 postpack 标记文件 |
| 加 `--ignore-scripts` | 跳过 `prepack`、`prepare`、`postpack` 等生命周期脚本执行 | 加 `--ignore-scripts` 后 prepack/postpack 均未执行 |

## 基础实测：带 scope 包名、files 白名单、dry-run 与真实 tarball 结构核对

脚本创建 `@scope/demo-tool`（版本 1.2.3）测试包目录，配置 `files: ["lib", "bin/cli.js"]` 和 `main: "lib/index.js"`，放入 README、LICENSE、src 源码、test 测试、.env、debug.log 和 node_modules 依赖文件。先跑 `npm pack --dry-run --json` 解析 JSON 清单，再跑真实 `npm pack --json` 并用 Python `tarfile` 解开 `.tgz` 检查目录前缀与内部 `package.json`，最后测试从外层目录用 `--pack-destination` 指定产物输出目录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import json
import shutil
import subprocess
import tarfile
from pathlib import Path

npm_exe = shutil.which('npm.cmd') or shutil.which('npm') or 'npm.cmd'

ROOT = Path.cwd() / 'npm_pack_lab'
PKG = ROOT / 'pkg'
(PKG / 'lib').mkdir(parents=True)
(PKG / 'bin').mkdir(parents=True)
(PKG / 'src').mkdir(parents=True)
(PKG / 'test').mkdir(parents=True)
(PKG / 'node_modules' / 'dep').mkdir(parents=True)

pkg_json = {
    'name': '@scope/demo-tool',
    'version': '1.2.3',
    'description': 'DevTips npm pack lab package',
    'main': 'lib/index.js',
    'bin': {'demo-tool': './bin/cli.js'},
    'files': ['lib', 'bin/cli.js'],
}
(PKG / 'package.json').write_text(json.dumps(pkg_json, indent=2), encoding='utf-8')
(PKG / 'lib' / 'index.js').write_text("module.exports = { ok: true };\n", encoding='utf-8')
(PKG / 'lib' / 'helper.js').write_text("module.exports = () => 1;\n", encoding='utf-8')
(PKG / 'lib' / 'debug.log').write_text('debug log content\n', encoding='utf-8')
(PKG / 'bin' / 'cli.js').write_text('#!/usr/bin/env node\nconsole.log("hi");\n', encoding='utf-8')
(PKG / 'src' / 'raw.ts').write_text('export const x: number = 1;\n', encoding='utf-8')
(PKG / 'test' / 'a.test.js').write_text('// test file\n', encoding='utf-8')
(PKG / 'README.md').write_text('# Demo Tool\nReadme content\n', encoding='utf-8')
(PKG / 'LICENSE').write_text('MIT License placeholder text\n', encoding='utf-8')
(PKG / '.env').write_text('SECRET_TOKEN=should_not_ship\n', encoding='utf-8')
(PKG / 'node_modules' / 'dep' / 'index.js').write_text('module.exports = 1;\n', encoding='utf-8')

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_npm(*args, cwd=PKG):
    r = subprocess.run([npm_exe, *args], cwd=str(cwd), capture_output=True, text=True, encoding='utf-8', timeout=60)
    if r.returncode != 0:
        raise RuntimeError(f'npm {args} failed rc={r.returncode}: {r.stderr}\n{r.stdout}')
    return r

# 1. dry-run --json
r_dry = run_npm('pack', '--dry-run', '--json')
dry_data = json.loads(r_dry.stdout)
entry = dry_data[0]
dry_files = sorted(f['path'] for f in entry['files'])
out('dry_run_json_result_is_list_len', len(dry_data))
out('dry_run_tarball_filename', entry['filename'])
out('dry_run_creates_no_tgz_on_disk', len(list(PKG.glob('*.tgz'))) == 0)
out('dry_run_files_count', len(dry_files))
out('dry_run_packed_paths', ','.join(dry_files))
out('files_whitelist_lib_dir_included', 'lib/index.js' in dry_files and 'lib/helper.js' in dry_files)
out('files_whitelist_excludes_src_and_test', 'src/raw.ts' not in dry_files and 'test/a.test.js' not in dry_files)
out('readme_included_even_not_in_files', 'README.md' in dry_files)
out('license_included_even_not_in_files', 'LICENSE' in dry_files)
out('package_json_always_included', 'package.json' in dry_files)
out('dotenv_excluded', '.env' not in dry_files)
out('lib_debug_log_included_or_excluded', 'lib/debug.log' in dry_files)
out('node_modules_excluded_even_not_requested', 'node_modules/dep/index.js' not in dry_files)
out('integrity_hash_algo_prefix', entry.get('integrity', '')[:7])
out('unpacked_size_ge_packed_size', entry['unpackedSize'] >= entry['size'])
out('file_entry_keys', ','.join(sorted(entry['files'][0].keys())))

# 2. Real pack into default location
r_real = run_npm('pack', '--json')
real_entry = json.loads(r_real.stdout)[0]
tgz_path = PKG / real_entry['filename']
out('real_pack_creates_tgz_file', tgz_path.is_file())
with tarfile.open(tgz_path, 'r:gz') as tf:
    names = tf.getnames()
    regular_files = [m.name for m in tf.getmembers() if m.isfile()]
    out('tar_entries_all_start_with_package_prefix', all(n.startswith('package/') for n in names))
    out('tar_regular_file_count', len(regular_files))
    pj_member = tf.extractfile('package/package.json')
    pj_in_tar = json.loads(pj_member.read().decode('utf-8'))
    out('tar_package_json_version', pj_in_tar['version'])

# 3. pack from parent with --pack-destination into clean directory
dest_dir = ROOT / 'ci-artifacts'
dest_dir.mkdir()
r_dest = run_npm('pack', str(PKG), '--pack-destination', str(dest_dir), '--json', cwd=ROOT)
dest_entry = json.loads(r_dest.stdout)[0]
out('pack_destination_tgz_lands_in_dest_dir', (dest_dir / dest_entry['filename']).is_file())
out('pack_destination_leaves_original_dir_without_extra_new_tgz', len(list(PKG.glob('*.tgz'))) == 1)

assert tgz_path.is_file() and '.env' not in dry_files
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dry_run_json_result_is_list_len=1
dry_run_tarball_filename=scope-demo-tool-1.2.3.tgz
dry_run_creates_no_tgz_on_disk=true
dry_run_files_count=7
dry_run_packed_paths=LICENSE,README.md,bin/cli.js,lib/debug.log,lib/helper.js,lib/index.js,package.json
files_whitelist_lib_dir_included=true
files_whitelist_excludes_src_and_test=true
readme_included_even_not_in_files=true
license_included_even_not_in_files=true
package_json_always_included=true
dotenv_excluded=true
lib_debug_log_included_or_excluded=true
node_modules_excluded_even_not_requested=true
integrity_hash_algo_prefix=sha512-
unpacked_size_ge_packed_size=false
file_entry_keys=mode,path,size
real_pack_creates_tgz_file=true
tar_entries_all_start_with_package_prefix=true
tar_regular_file_count=7
tar_package_json_version=1.2.3
pack_destination_tgz_lands_in_dest_dir=true
pack_destination_leaves_original_dir_without_extra_new_tgz=true
```

![npm pack 本地打包实测：files 白名单与强制包含、.npmignore 优先级、dry-run 脚本副作用 终端实测输出截图](/images/npm-pack-output.png)


先看 dry-run JSON 报告给我们的关键信息。`npm pack --dry-run --json` 标准输出直接是一个可 `json.loads` 的数组，长度 1（`dry_run_json_result_is_list_len=1`）。预测生成的压缩包文件名是 `scope-demo-tool-1.2.3.tgz`（`dry_run_tarball_filename=scope-demo-tool-1.2.3.tgz`）——**带 scope 的 `@scope/demo-tool` 打包文件名会把开头的 `@` 去掉、中间的 `/` 换成 `-`**，在脚本里写死文件名规则时别写成 `@scope/demo-tool-1.2.3.tgz`。dry-run 模式下磁盘上确实**不会**生成 `.tgz` 文件（`dry_run_creates_no_tgz_on_disk=true`）。

文件清单方面，最终打入的 7 个文件是 `LICENSE,README.md,bin/cli.js,lib/debug.log,lib/helper.js,lib/index.js,package.json`（`dry_run_packed_paths`）。逐条看这里的门道：
- `files` 白名单控制生效：写了 `lib` 目录后里面文件被整体包含（`files_whitelist_lib_dir_included=true`），白名单外的 `src/raw.ts` 和 `test/a.test.js` 都被排除（`files_whitelist_excludes_src_and_test=true`），敏感的 `.env` 也没进包（`dotenv_excluded=true`），`node_modules` 依赖目录被排除（`node_modules_excluded_even_not_requested=true`）。
- **三个「即使不写进 files 也会强制进包」的文件**：`README.md`（`readme_included_even_not_in_files=true`）、`LICENSE`（`license_included_even_not_in_files=true`）和 `package.json`（`package_json_always_included=true`）。所以哪怕你只想发一个干净的最小运行包，README 里的内部说明文字也会公开到 npm 页面上，README 同样要过一遍保密审查！进阶测试还会看到 `main` 入口也是强制包含的。
- **容易漏看的一条**：`lib` 目录里我们故意放了一个 `lib/debug.log` 日志文件，结果它**也被打进包里了**（`lib_debug_log_included_or_excluded=true`）！说明一旦某个目录进了 `files` 白名单，npm 不会自作主张帮你过滤掉目录里的 `.log` 日志文件——务必确保 `dist`/`lib` 目录是干净的构建产物目录，或者在发布前清理调试文件。
- 元数据字段：`integrity` 哈希前缀是 `sha512-`（`integrity_hash_algo_prefix=sha512-`），`files` 列表里每个文件对象只包含 `mode,path,size` 三个键（`file_entry_keys=mode,path,size`）。另外 `unpacked_size_ge_packed_size=false`：因为 `unpackedSize` 统计的是各文件原始字节数之和，不包含 tar 打包时每个文件 512 字节对齐块和目录头带来的额外开销；我们这几个文件都特别小，打出来的 tar.gz 连头部开销后反而比纯文件字节和略大——小包出现 `packed size > unpackedSize` 是正常现象，不是 bug。

真跑一次 `npm pack --json` 并用 `tarfile` 拆包验证：磁盘上生成了真实 `.tgz` 文件（`real_pack_creates_tgz_file=true`），**tar 包里所有条目都以 `package/` 目录作为前缀开头**（`tar_entries_all_start_with_package_prefix=true`）。这就是为什么用 `tar -xzf` 手动解开任何 npm 包都会多出一层 `package/` 文件夹，也是 npm 安装时能把 `package/` 下面内容直接铺进 `node_modules/<包名>/` 的结构约定。包里常规文件共 7 个（`tar_regular_file_count=7`），解出的 `package/package.json` 版本号保持 `1.2.3`（`tar_package_json_version=1.2.3`）。

最后测试 CI 打包常用参数 `--pack-destination`：在外层工作目录执行 `npm pack <包目录> --pack-destination <产物目录>` 后，`.tgz` 文件准确落在指定的 `ci-artifacts` 目录里（`pack_destination_tgz_lands_in_dest_dir=true`），原包目录里没有多出一份新的 `.tgz`（里面只有上一步直接 `npm pack` 留下的那 1 个文件，`pack_destination_leaves_original_dir_without_extra_new_tgz=true`）。在 monorepo 流水线里用它把所有子包的产物统一收拢到一个目录非常顺手。


## 常见报错与排查对照

发布 npm 包时容易踩的打包与忽略规则坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 项目根目录 `.gitignore` 忽略了 `dist/`，结果发包时 `dist` 反而被打进包里了 | 目录下同时存在 `.npmignore` 时 `.gitignore` 完全不生效，而 `.npmignore` 没写忽略 `dist` | 优先在 `package.json` 用 `files` 白名单明确列出发布文件；要么删掉多余的 `.npmignore` 要么在里面同步忽略规则 |
| 配置了 `.npmignore` 想排除 `README` 或 `LICENSE` 减小包体积，发现它们还在包里 | README、LICENSE、package.json 和 `main` 入口属于 npm 强制包含名单 | 接受它们必然随包发布的事实，不要在 README 或入口文件里放任何敏感信息 |
| 跑 `npm pack --dry-run` 做检查，结果工作目录里多了 prepack 编译生成的一堆新文件甚至改了 lockfile | `--dry-run` 只阻止写出最终 tgz，并不阻止生命周期脚本真实执行和修改工作区文件 | 检查未跟踪文件可用 `git status` 复核；审查外部不可信包时加 `npm pack --dry-run --ignore-scripts` |
| 发布出去的包安装后 `import` 报 `MODULE_NOT_FOUND` | `main`/`exports` 指向了没生成或路径写错的文件，或者 `exports` 子路径映射引用了 files 未包含的子文件 | 发包前执行 `npm pack --dry-run --json` 写脚本断言 `main`/`exports` 引用的每个文件都在 `files` 结果里 |
| `npm pack` 控制台打印了构建脚本日志导致解析 `--json` 的脚本 `JSON.parse` 失败 | 生命周期脚本里直接 `console.log` 打印的内容会混入 npm 的标准输出（尤其脚本用自己的 stdout 时） | 让生命周期脚本把日志写到 stderr，或用 `--silent`（`-s`）配合 `--json` 减少非 JSON 噪声，解析时先定位首个 `[` |

## 进阶实战：npm 11 忽略文件真相、prepack/postpack 副作用与 bin/main 规范化

进阶脚本针对三个最常被旧教程讲错的地方做实测：`.npmignore`/`.gitignore` 同时存在与单独存在时的优先级及它们本身是否进包；`prepack`/`postpack` 在 `--dry-run`、`--ignore-scripts` 和真实 pack 下的执行差异；以及 `bin` 字符串简写、`main` 强制包含在 tarball 内的最终形态。

```python
import json
import shutil
import subprocess
import tarfile
from pathlib import Path

npm_exe = shutil.which('npm.cmd') or shutil.which('npm') or 'npm.cmd'

ROOT = Path.cwd() / 'adv_npm_pack_lab'
ROOT.mkdir()

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def run_npm(cwd, *args, check=True):
    r = subprocess.run([npm_exe, *args], cwd=str(cwd), capture_output=True, text=True, encoding='utf-8', timeout=60)
    if check and r.returncode != 0:
        raise RuntimeError(f'npm {args} failed rc={r.returncode}: {r.stderr}\n{r.stdout}')
    return r

# A. .npmignore vs .gitignore precedence (package without files field)
pa = ROOT / 'pkg_ignore'
pa.mkdir()
(pa / 'dist').mkdir()
(pa / 'package.json').write_text(json.dumps({'name': 'ignore-demo', 'version': '1.0.0', 'main': 'index.js'}), encoding='utf-8')
(pa / 'index.js').write_text('module.exports = 1;\n', encoding='utf-8')
(pa / 'dist' / 'bundle.js').write_text('bundle code\n', encoding='utf-8')
(pa / 'debug.tmp').write_text('temp data\n', encoding='utf-8')
(pa / 'notes.log').write_text('log line\n', encoding='utf-8')
(pa / '.gitignore').write_text('dist/\n*.tmp\nnotes.log\n', encoding='utf-8')
(pa / '.npmignore').write_text('*.tmp\nnotes.log\n', encoding='utf-8')

def dry_paths(pkg_dir, extra=()):
    r = run_npm(pkg_dir, 'pack', '--dry-run', '--json', *extra)
    return sorted(f['path'] for f in json.loads(r.stdout)[0]['files']), json.loads(r.stdout)[0]

paths_with_npmignore, _ = dry_paths(pa)
out('with_npmignore_dist_is_included', 'dist/bundle.js' in paths_with_npmignore)
out('with_npmignore_tmp_and_log_excluded', 'debug.tmp' not in paths_with_npmignore and 'notes.log' not in paths_with_npmignore)
out('with_npmignore_gitignore_file_itself_packed', '.gitignore' in paths_with_npmignore)
out('with_npmignore_npmignore_file_itself_packed', '.npmignore' in paths_with_npmignore)

# Real pack to inspect tar name mapping of .gitignore
run_npm(pa, 'pack', '--pack-destination', str(ROOT))
tgz_a = next(ROOT.glob('ignore-demo-*.tgz'))
with tarfile.open(tgz_a, 'r:gz') as tf:
    tar_names = tf.getnames()
out('tar_has_package_dot_npmignore_when_only_npmignore_exists', 'package/.npmignore' in tar_names)
tgz_a.unlink()

# Remove .npmignore -> .gitignore now used; also check how .gitignore is renamed in tarball
(pa / '.npmignore').unlink()
paths_with_gitignore_only, _ = dry_paths(pa)
out('only_gitignore_dist_excluded', 'dist/bundle.js' not in paths_with_gitignore_only)
out('only_gitignore_tmp_excluded', 'debug.tmp' not in paths_with_gitignore_only)
out('only_gitignore_dot_gitignore_listed_in_files', '.gitignore' in paths_with_gitignore_only)
run_npm(pa, 'pack', '--pack-destination', str(ROOT))
tgz_b = next(ROOT.glob('ignore-demo-*.tgz'))
with tarfile.open(tgz_b, 'r:gz') as tf:
    tar_names_b = tf.getnames()
out('tar_renames_gitignore_to_dot_npmignore', 'package/.npmignore' in tar_names_b and 'package/.gitignore' not in tar_names_b)
tgz_b.unlink()

# B. Lifecycle scripts prepack / postpack behavior under --dry-run and --ignore-scripts
pb = ROOT / 'pkg_lifecycle'
pb.mkdir()
gen_js = (
    "const fs = require('fs');\n"
    "fs.writeFileSync('generated-by-prepack.txt', 'generated content\\n');\n"
)
(pb / 'gen.js').write_text(gen_js, encoding='utf-8')
post_js = "const fs = require('fs'); fs.writeFileSync('postpack-marker.txt', 'postpack ran\\n');\n"
(pb / 'post.js').write_text(post_js, encoding='utf-8')
(pb / 'package.json').write_text(json.dumps({
    'name': 'life-demo',
    'version': '1.0.0',
    'main': 'index.js',
    'scripts': {'prepack': 'node gen.js', 'postpack': 'node post.js'},
}), encoding='utf-8')
(pb / 'index.js').write_text('module.exports = 2;\n', encoding='utf-8')

paths_life_dry, entry_life_dry = dry_paths(pb)
prepack_gen_exists_after_dry = (pb / 'generated-by-prepack.txt').is_file()
post_marker_exists_after_dry = (pb / 'postpack-marker.txt').is_file()
out('dry_run_runs_prepack_script_on_disk', prepack_gen_exists_after_dry)
out('dry_run_prepack_generated_file_included_in_package_files', 'generated-by-prepack.txt' in paths_life_dry)
out('dry_run_runs_postpack_script_on_disk', post_marker_exists_after_dry)

# Clean generated files then run with --ignore-scripts --dry-run
for fn in ('generated-by-prepack.txt', 'postpack-marker.txt'):
    p = pb / fn
    if p.exists():
        p.unlink()
paths_life_ign, _ = dry_paths(pb, ('--ignore-scripts',))
out('ignore_scripts_dry_run_skips_prepack_on_disk', not (pb / 'generated-by-prepack.txt').exists())
out('ignore_scripts_dry_run_skips_postpack_on_disk', not (pb / 'postpack-marker.txt').exists())

# Real pack with scripts runs prepack + postpack (stdout of scripts not breaking --json? Capture)
r_real = run_npm(pb, 'pack', '--pack-destination', str(ROOT))
out('real_pack_exitcode_zero_with_scripts', r_real.returncode == 0)
out('real_pack_postpack_marker_written', (pb / 'postpack-marker.txt').is_file())

# C. bin string shorthand normalization and package.json cleanliness in tarball
pc = ROOT / 'pkg_bin'
pc.mkdir()
(pc / 'cli.js').write_text('#!/usr/bin/env node\nconsole.log(1);\n', encoding='utf-8')
(pc / 'package.json').write_text(json.dumps({'name': 'bin-shorthand-demo', 'version': '0.3.0', 'bin': 'cli.js'}), encoding='utf-8')
run_npm(pc, 'pack', '--pack-destination', str(ROOT))
tgz_c = next(ROOT.glob('bin-shorthand-demo-*.tgz'))
with tarfile.open(tgz_c, 'r:gz') as tf:
    pj = json.loads(tf.extractfile('package/package.json').read().decode('utf-8'))
out('bin_string_shorthand_in_tarball_bin_type', type(pj['bin']).__name__)
out('bin_string_shorthand_expanded_key_name', pj['bin'].get('bin-shorthand-demo') if isinstance(pj['bin'], dict) else None)
out('tarball_package_json_has_no_gitHead_or_dist_fields', 'dist' not in pj and '_resolved' not in pj)

# D. main file missing warning / forced inclusion test: files excludes main file -> npm still forces main? Measure!
pd = ROOT / 'pkg_main'
pd.mkdir()
(pd / 'package.json').write_text(json.dumps({'name': 'main-force-demo', 'version': '1.0.0', 'main': 'dist/main.js', 'files': ['README.md']}), encoding='utf-8')
(pd / 'dist').mkdir()
(pd / 'dist' / 'main.js').write_text('module.exports = 9;\n', encoding='utf-8')
(pd / 'README.md').write_text('# main force\n', encoding='utf-8')
paths_d, _ = dry_paths(pd)
out('files_whitelist_only_readme_plus_forced_main', ','.join(paths_d))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
with_npmignore_dist_is_included=true
with_npmignore_tmp_and_log_excluded=true
with_npmignore_gitignore_file_itself_packed=false
with_npmignore_npmignore_file_itself_packed=false
tar_has_package_dot_npmignore_when_only_npmignore_exists=false
only_gitignore_dist_excluded=true
only_gitignore_tmp_excluded=true
only_gitignore_dot_gitignore_listed_in_files=false
tar_renames_gitignore_to_dot_npmignore=false
dry_run_runs_prepack_script_on_disk=true
dry_run_prepack_generated_file_included_in_package_files=true
dry_run_runs_postpack_script_on_disk=true
ignore_scripts_dry_run_skips_prepack_on_disk=true
ignore_scripts_dry_run_skips_postpack_on_disk=true
real_pack_exitcode_zero_with_scripts=true
real_pack_postpack_marker_written=true
bin_string_shorthand_in_tarball_bin_type=str
bin_string_shorthand_expanded_key_name=None
tarball_package_json_has_no_gitHead_or_dist_fields=true
files_whitelist_only_readme_plus_forced_main=README.md,dist/main.js,package.json
```


第一组实测直接刷新对 npm 11 忽略规则的认识（测试包不在 `package.json` 里设 `files` 字段，让 ignore 规则主导筛选）：
1. **`.npmignore` 一旦存在就完全接管 `.gitignore`**：我们让 `.gitignore` 忽略 `dist/`、`*.tmp`、`notes.log`，而 `.npmignore` 只忽略 `*.tmp` 和 `notes.log`。执行 dry-run 后，`dist/bundle.js` **赫然在列**（`with_npmignore_dist_is_included=true`），`.gitignore` 里写的 `dist/` 被彻底无视；而 `.npmignore` 里写的 `*.tmp` 和 `notes.log` 被正常排除（`with_npmignore_tmp_and_log_excluded=true`）。很多人只在 `.gitignore` 里忽略了 `dist/`，却不知道某个老同事早先建过一个空的或不全的 `.npmignore` 导致 `dist/` 直接泄露进发布包——这也是为什么用 `files` 白名单比在黑名单里打地鼠安全得多！
2. 删掉 `.npmignore` 后，`.gitignore` 才被启用来过滤：`dist/bundle.js` 和 `debug.tmp` 立刻都被排除（`only_gitignore_dist_excluded=true`、`only_gitignore_tmp_excluded=true`）。
3. **npm 11 不再把 `.gitignore` 改名塞进包里，也不把 `.npmignore` 本身打进包**：实测两种情况 `.gitignore` 和 `.npmignore` 都不在 `files` 列表里（`with_npmignore_gitignore_file_itself_packed=false`、`only_gitignore_dot_gitignore_listed_in_files=false` 等全为 false），真实解开 tar 包也找不到 `package/.npmignore`（`tar_has_package_dot_npmignore_when_only_npmignore_exists=false`），更不存在「把 `.gitignore` 改名为 `package/.npmignore`」的现象（`tar_renames_gitignore_to_dot_npmignore=false`）。网上「npm 会把 `.gitignore` 改名成 `.npmignore` 打进去，安装包后看到 `.npmignore` 不要奇怪」的老文章，在 npm 11.20 上已经过时了。

第二组是**安全审查必看**的生命周期脚本实测（脚本配了 `prepack` 运行 `node gen.js` 写一个 `generated-by-prepack.txt`，`postpack` 运行 `node post.js` 写一个 `postpack-marker.txt`）：
- 跑 `npm pack --dry-run`：虽然磁盘上没有生成 `.tgz`，但 `prepack` 脚本**真的执行了**并写出了 `generated-by-prepack.txt`（`dry_run_runs_prepack_script_on_disk=true`），而且 `files` 清单里正确包含了这个刚生成的文件（`dry_run_prepack_generated_file_included_in_package_files=true`）——这是 `prepack` 负责在打包前编译构建产物的正常设计，dry-run 需要先让构建脚本跑完才能算出「如果打包会包含哪些文件」。
- 更反直觉的是 **`postpack` 在 `--dry-run` 下也照样执行了**：`postpack` 写的 `postpack-marker.txt` 在 dry-run 结束后赫然出现在磁盘上（`dry_run_runs_postpack_script_on_disk=true`）！也就是说 `postpack`（本意是打包完成后清理临时构建文件用的钩子）在 dry-run 下跑完并没有一个「恢复原状」机制，它留在磁盘上的所有改动都是真实的。
- 加上 **`--ignore-scripts`** 后再跑 `--dry-run`：`prepack` 和 `postpack` 全部不再执行（`ignore_scripts_dry_run_skips_prepack_on_disk=true`、`ignore_scripts_dry_run_skips_postpack_on_disk=true`）。所以如果你在审查一个来路不明的 GitHub 仓库想「先看看它会打什么包」，**千万直接裸跑 `npm pack --dry-run` 在宿主机上跑**——它的 `prepack` 里要是写了下载执行恶意脚本，你已经中招了！安全审查要么加 `--ignore-scripts`，要么放在隔离容器/沙箱里跑。正常真实 `npm pack` 下两个脚本也都正常执行（`real_pack_exitcode_zero_with_scripts=true`、`real_pack_postpack_marker_written=true`）。

最后两组包内结构细节：
- `bin` 字符串简写：在 `package.json` 里写 `"bin": "cli.js"`（字符串而非对象）后，tar 包里 `package/package.json` 的 `bin` 字段**依然是字符串类型**（`bin_string_shorthand_in_tarball_bin_type=str`），没有被展开成 `{"包名": "cli.js"}` 对象存进去（`bin_string_shorthand_expanded_key_name=None`）。展开映射发生在用户执行 `npm install` 链接可执行文件的阶段（未 scope 包以包名为命令名链接），所以你在发布包里看到 `bin` 是字符串是正常且合法的。
- `main` 入口强制包含：`package.json` 里写 `main: "dist/main.js"`，但 `files` 故意只写 `["README.md"]` 把 `dist` 排除在外，最终打出的文件列表却是 `README.md,dist/main.js,package.json`（`files_whitelist_only_readme_plus_forced_main`）！npm 会自动把 `main` 指向的入口文件强制补进包里，防止你因为漏写 `files` 发出一个入口丢失的包。不过**注意这只保证 `main` 这一个主入口**：如果用了现代 `exports` 字段配置多个子路径入口（如 `./utils`、`./client`），那些被 `files` 排除的子文件不一定会被自动补全，仍需把 `exports` 涉及的目录加进 `files`。另外包内 `package.json` 很干净，不含发布过程临时附加的 `dist`、`_resolved` 字段（`tarball_package_json_has_no_gitHead_or_dist_fields=true`）。


## 注意事项与适用边界

- 本文实测环境是 npm 11.20.0（Node.js v26.13.1）；npm 9/10 与 npm 11 在 ignore 细节、默认排除文件和 JSON 字段上可能存在小版本差异，升级 npm 大版本后建议重新跑一次 `npm pack --dry-run --json` 核对发布清单。
- `files` 字段一旦填写就会忽略 `.gitignore`/`.npmignore` 中的大部分排除逻辑（但 `files` 数组内部仍允许用 `.npmignore` 或细粒度规则补充）；要在 `files` 指定的目录里再排除个别子文件，可用 `.npmignore`（其规则在 `files` 目录内依然会被应用）或直接精确列出子文件路径。
- 本文所有 `npm pack` 测试均在本地文件夹离线完成，不涉及发布到 registry；正式发布用 `npm publish` 时还会触发 `prepublishOnly` / `publish` 等额外生命周期钩子（`npm pack` 不会触发 `prepublishOnly` 之外的 publish 钩子），发布前用 `npm publish --dry-run` 再完整演练一遍发布钩子链。
- 如果用 `npm pack --dry-run --json` 输出给脚本解析，而包内 `prepack`/`postpack` 脚本里有 `console.log` 直接写 stdout，可能导致 JSON 前面混入普通文本行；CI 脚本建议给脚本输出重定向到 stderr 或稳妥提取 JSON 数组文本。
