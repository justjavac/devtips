---
title: pnpm pack 发包清单验证：files 白名单、bin 入口与 dry-run 实测
slug: pnpm-pack-files-bin-dry-run-contents
summary: pnpm pack 用 files 白名单与排序否定控量，发包前用 dry-run 核对清单防漏防夹带。
category: nodejs-dev
tools:
- pnpm
toolVersion: pnpm 12.21.0 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- pnpm
- nodejs
- npm
- package-json
- ci
---

发布 npm 包时最常见的两类事故，一类是该带的文件没带（例如只把编译产物 `dist` 加进了白名单，却忘了包实际引用的入口或运行时资源），另一类是不该进包的文件全进了（例如 `.env`、测试夹具、大体积 source map 或上一次生成的 `.tgz`）。这类问题在 `npm publish` 或上传到内部 registry 之前，完全可以用 `pnpm pack` 在本机零网络、零发布地把包打出来检查。

本文所有结论均在 Windows 本机用 **pnpm 12.21.0** 实测（`packageManager` 如需显式声明也写 `pnpm@12.21.0` 以免触发版本切换拉取）。测试在系统临时目录下自建小项目完成，没有执行 `pnpm install`，只用 `pnpm pack` 与 Python 标准库 `tarfile` 检查生成的压缩包。下文输出中的临时根目录统一替换为 `<tmpdir>` 表示脱敏，其余文件路径、文件名、字段与退出码均为实机原样结果。

日常排查时可以先用这几条命令（在本机包目录里执行）：

```bash
pnpm --version
pnpm pack --dry-run
pnpm pack --dry-run --json
pnpm pack --pack-destination ../release
```


其中 `--dry-run` 与 `--json` 组合时输出结构化清单，方便接进 CI 校验脚本。但要注意 `--dry-run` 下的 JSON 字段比真实打包少两个键，下面先看默认行为。

## 默认打包范围与包内 package.json 的变化

为了看清默认规则，测试包故意不设置 `files` 字段，在根目录放了 `README.md`、`LICENSE`、`CHANGELOG.md`、`NOTICE`、`.env`、`.env.local`、`.npmrc`、`pnpm-lock.yaml`、`debug.log`（被 `.gitignore` 里的 `*.log` 忽略）、`node_modules` 假目录，以及 `src`、`test`、`dist`、`bin` 目录。`package.json` 里还写了 `"main": "dist/index.js"`、字符串形式的 `"bin": "./bin/cli.js"`、`"packageManager": "pnpm@12.21.0"` 和一组生命周期脚本。

`pnpm pack --json` 真实打包并解包 `.tgz` 后的实测结果如下：

```text
1_real_pack_no_files: {"dry_run_json_keys": ["filename", "files", "name", "version"], "exit_code": 0, "filename": "demo-pack-probe-1.2.3.tgz", "integrity_is_sha512": true, "size_positive": true}
1_default_tar_contents: {"all_under_package_prefix": true, "auto_meta_present": true, "env_local_packed": true, "env_packed": true, "excluded_defaults_absent": true, "has_src_and_test": true, "modes": {"package/bin/cli.js": "0o755", "package/dist/index.js": "0o644"}}
1_packed_manifest_and_hooks: {"bin_in_tar": {"pack-probe": "./bin/cli.js"}, "dry_run_exit_code": 0, "hook_order_in_pack_json_stdout": ["PREPACK_RAN", "PREPARE_RAN", "POSTPACK_RAN"], "hooks_in_dry_run_stdout": ["PREPACK_RAN", "PREPARE_RAN"], "packageManager_in_tar": false, "remaining_script_keys": ["build", "postinstall", "prepublish"], "removed_script_keys": ["postpack", "postpublish", "prepack", "prepare", "prepublishOnly", "publish"]}
```


逐条对照输出可以确认几个关键事实：

- **`.env` 和 `.env.local` 默认都会被打进包**：输出里 `env_packed` 与 `env_local_packed` 都是 `true`。pnpm pack 没有内置的 `.env` 防泄漏豁免，只要 `.gitignore` 或 `.npmignore` 没忽略它、或者 `files` 白名单没把它挡在外面，密钥文件就会进 tar 包。本例中 `.gitignore` 只写了 `*.log`，所以 `debug.log` 没进包，`.env` 却进了。
- **默认排除项实测生效**：`node_modules`、`pnpm-lock.yaml`、`.npmrc`、`.gitignore` 自身都没进包（`excluded_defaults_absent` 为 `true`）。不设 `files` 时 `src/index.ts`、`test/a.test.js`、`docs` 这类目录都会原样打入，所以包体积很容易失控。
- **元数据自动包含且不可被忽略**：`package.json`、`README.md`、`LICENSE` 始终在包内。额外补测确认 `README` / `readme.md` / `readme.txt`（大小写与扩展名不敏感）以及 `LICENSE-MIT`、`LICENCE`、`LICENCE.md` 也会自动包含，即便写进 `.npmignore` 也排除不掉。`CHANGELOG.md` 和 `NOTICE` 只在未设置 `files` 时默认出现；一旦设置 `files` 白名单，它们就不再自动保留（后面输出可见）。
- **tar 内路径统一带 `package/` 前缀，权限位已规范化**：所有成员路径都以 `package/` 开头。在 Windows 上创建的文件，打包后 `bin/cli.js` 的 tar mode 是 `0o755`（可执行），普通文件 `dist/index.js` 是 `0o644`（见 `modes`）。带作用域的包名 `@demo/pack-probe` 生成的默认压缩包文件名是去掉 `@` 和 `/` 的 `demo-pack-probe-1.2.3.tgz`。

包内的 `package/package.json` 与你工作区的源 `package.json` **并不完全相同**，pnpm 12 默认会做一层清单处理（帮助里叫 manifest obfuscation）：

- 顶层 `packageManager` 字段被打包流程剥离（`packageManager_in_tar` 为 `false`）。补充对照加上 `--skip-manifest-obfuscation` 后，它会原样保留在包内清单里。
- 字符串形式的 `"bin": "./bin/cli.js"` 被规范化成了对象 `{"pack-probe": "./bin/cli.js"}`，键名取**去掉 scope 后的包名**（`pack-probe`）。如果源里写的是对象 `{"demo-cli": "./bin/cli.js"}`，键名按你写的保留。
- `scripts` 里有一批钩子被剥离：本次实测剥掉了 `prepack`、`postpack`、`prepare`、`prepublishOnly`、`publish`、`postpublish`；保留了 `build`、`postinstall`、`prepublish`（另测 `preinstall`、`install`、`prebuild` 也保留）。这样做是为了避免消费者安装你的包时误执行打包或发布钩子。`files` 字段本身在包内 `package.json` 中依然保留。
- `--dry-run --json` 的顶层键只有 `filename`、`files`、`name`、`version` 四个（`dry_run_json_keys`），不像真实 `pack --json` 还额外给 `integrity`（`sha512-` 开头）和 `size`（字节数）。写校验脚本时不要假设 dry-run 能给你哈希或体积。

生命周期钩子的触发时机也很有讲究。`hook_order_in_pack_json_stdout` 记录了 stdout 中三个标记出现的先后位置，真实 `pnpm pack` 依次出现了 `PREPACK_RAN`、`PREPARE_RAN`、`POSTPACK_RAN`（且都在最终输出的 JSON 对象之前），说明真实 `pack` 执行了 `prepack`、`prepare` 和 `postpack` 三个钩子；而 `hooks_in_dry_run_stdout` 里只有 `PREPACK_RAN` 和 `PREPARE_RAN`，**`--dry-run` 不执行 `postpack`**。另外，因为钩子打印在 stdout，使用 `--json` 时 stdout 开头会先出现 `PREPACK_RAN` 这类文本，再出现 JSON 对象。直接对整个 stdout 调 `json.loads` 会失败，本文脚本采用从 `{\n  "name"` 起始位置截取后解析的方式处理；更稳妥的做法是让自己的 `prepack`/`prepare` 脚本保持静默或把日志写到 stderr。

## files 白名单、否定顺序与子目录规则

设置 `files` 白名单是控制包内容的主力手段。下面三组测试共用同一批磁盘文件（含 `dist/.hidden` 点文件、`dist/maps/a.map` 嵌套 map 文件、`bin/cli.js` 等），只改 `package.json` 里的 `files` 数组：

```text
2_files_dist_bin_neg_map: ["bin/cli.js", "dist/.hidden", "dist/index.js", "dist/keep.js", "dist/maps/a.map", "dist/maps/sub/b.map", "LICENSE", "package.json", "README.md"]
2b_negation_before_positive: {"files": ["bin/cli.js", "dist/.hidden", "dist/index.js", "dist/index.js.map", "dist/keep.js", "dist/maps/a.map", "dist/maps/sub/b.map", "LICENSE", "package.json", "README.md"], "map_packed_again": true}
2c_neg_dir_and_dotfile: ["bin/cli.js", "dist/.hidden", "dist/index.js", "dist/index.js.map", "dist/keep.js", "LICENSE", "package.json", "README.md"]
```


看输出能总结出四条实用规律：

1. **目录条目递归包含，连点文件也不放过**：`files: ["dist", "bin", "!dist/*.map"]` 的结果里不仅有 `dist/index.js`、`dist/keep.js`，还有 `dist/.hidden`（点文件 `.hidden` 被包含），以及嵌套目录里的 `dist/maps/a.map`、`dist/maps/sub/b.map`。`!dist/*.map` 只排除了 `dist` 直属的 `dist/index.js.map`——`*` 不跨目录分隔符，子目录里的 `.map` 照样进包。
2. **否定规则按顺序匹配，放在正向前无效**：把 `files` 改成 `["!dist/*.map", "dist"]` 后，`dist/index.js.map` 重新出现在清单里（`map_packed_again: true`）。原因是 `!dist/*.map` 这条否定先执行，后面再列的 `dist` 又把它覆盖、把整个目录（含 `.map` 文件）加回了白名单。所以固定写法是**先列要包含的路径，最后列 `!` 否定项**。
3. **否定目录路径本身即可排除整棵子树**：`files: ["dist", "!dist/maps"]`（输出 `2c`）里，`dist/maps` 目录整个被排除，里面的 `a.map` 和 `sub/b.map` 全部消失，不需要逐个文件写否定。
4. **写精确 glob 时只匹配对应层级**：额外用 `files: ["dist/*.js", "!dist/skip.js"]` 测过，结果只包含 `dist/keep.js`，不含 `dist/sub/a.js`，也不含非 `.js` 的 `dist/style.css`。想要目录下全部内容就写目录名（如 `"dist"`），不要写成 `"dist/*"` 后又以为递归到了深层（实测精确 glob `dist/*.js` 不匹配子目录文件）。

还有一个新手容易忽略的点：即使把 `.env` 显式写进 `files`（例如 `files: ["dist", ".env"]`），它也会被打进包。白名单只负责「圈定范围」，不会替你审查白名单里的文件是否安全。

## main、bin、exports 与忽略文件的优先级

当 `files` 为空数组 `[]` 时，并不是包里只剩 `package.json`。下面测试同时给了 `main: "dist/index.js"`、`exports: {".": "./esm/entry.js"}`、`bin` 字符串，以及 `.npmignore`/`.gitignore` 组合：

```text
3_files_empty_main_bin_exports: ["bin/cli.js", "dist/index.js", "LICENSE", "package.json", "README.md"]
4_files_vs_root_and_sub_ignore: ["dist/.hidden", "dist/index.js", "dist/index.js.map", "dist/keep.js", "dist/maps/a.map", "dist/maps/sub/b.map", "dist/sub/keep.js", "LICENSE", "package.json", "README.md"]
```


两条结论直接影响发包是否漏文件：

- **`main` 和 `bin` 入口文件强制包含，优先级高于白名单和根忽略文件**：第 3 组 `files: []` 时，包内清单是 `bin/cli.js`、`dist/index.js`、`LICENSE`、`package.json`、`README.md` 五项——`main` 指向的 `dist/index.js` 和 `bin` 指向的 `cli.js` 即使不在白名单里也被补进来了。另测把 `.npmignore` 写成忽略 `cli/` 和 `lib/`，`bin` 和 `main` 入口文件依然保留。相反，**`exports` 字段指向的目标文件不受这个强制保护**：第 3 组里 `exports` 指向 `./esm/entry.js`，但 `esm/entry.js` 根本没进清单（`files3` 里没有它）。现在纯 ESM 包只写 `exports` 不写 `main` 很常见，如果把 `esm` 目录漏出 `files` 白名单，打出来的包 `exports` 就会指向一个不存在的文件，消费者 `import` 时直接报 `ERR_MODULE_NOT_FOUND`。
- **设置 `files` 白名单后，根目录的 `.npmignore` 和 `.gitignore` 不再过滤白名单命中的文件，但子目录自己的 `.npmignore` 仍然生效**：第 4 组里 `files: ["dist"]`，根 `.npmignore` 写了 `dist/keep.js`、根 `.gitignore` 写了 `dist/index.js`，结果 `dist/keep.js` 和 `dist/index.js` 全都进包了；只有写在 `dist/.npmignore` 里的 `sub/nested-skip.js` 真正被排除（`dist/sub/nested-skip.js` 不在清单里，`dist/sub/keep.js` 在）。与此同时 `package.json`、`README.md` 与 `LICENSE` 依旧自动附带。所以排查「明明写了 `.npmignore` 为什么没排除掉」时，先看是不是 `files` 白名单覆盖了根忽略规则，或者忽略文件写错了层级。

## Windows 下 bin 脚本 CRLF 换行拦截

在 Windows 上用编辑器或 Python `Path.write_text`（默认会把 `\n` 转成 `\r\n`）写出带 shebang 的 CLI 脚本时，特别容易踩到换行问题。pnpm 12.21.0 对 `bin` 文件做了硬性检查，本机用 `#!/usr/bin/env node\r\n` 的 `cli.js` 实测结果如下：

```text
5_crlf_bin_rejected: {"dry_run": {"err_code_in_stderr": true, "exit_code": 1, "mentions_crlf_shebang": true, "tgz_written": false}, "real": {"err_code_in_stderr": true, "exit_code": 1, "mentions_crlf_shebang": true, "tgz_written": false}}
```


无论 `--dry-run` 还是真实 `pack`，退出码都是 `1`，stderr 带 `ERR_PNPM_BIN_CRLF`，提示 shebang 行以 CRLF（`\r\n`）结尾，并且**不会生成 `.tgz`**。错误信息里明确解释了原因：Unix 系统执行时 `/usr/bin/env` 会把解释器名看成 `node\r`，报 `'node\r': No such file or directory`。

修起来很直接：把 `bin` 声明的所有入口文件保存为 LF 行尾（Git 仓库里配 `.gitattributes`，例如 `*.js text eol=lf` 或针对 CLI 目录强制 LF，并确认 CI 拉代码时也没有把行尾转回 CRLF）。还有一点时序细节值得注意：在带 `prepack` 的包里做 CRLF 测试时，`prepack` 会先执行并打印日志，随后才抛出 `ERR_PNPM_BIN_CRLF`——文件检查发生在 `prepack` 之后，所以报错前生命周期脚本已经对磁盘产生过影响。

## 重复打包夹带旧 tgz、输出目录与 dry-run 副作用

很多人以为 `.tgz` 压缩包或 `--dry-run` 天然是干净的，实测这两处都有反直觉行为：

```text
6_repack_and_destination: {"after_git_or_npmignore_tgz_members": ["package/index.js", "package/package.json"], "pack_dest_auto_created": true, "pack_dest_left_tgz_in_pkg_dir_count": 0, "pack_dest_rc": 0, "pack_dest_tgz_name": ["double-demo-1.0.0.tgz"], "second_pack_members": ["package/double-demo-1.0.0.tgz", "package/index.js", "package/package.json"], "tarball_details_line": ["<tmpdir>\\external_dest\\nested\\double-demo-1.0.0.tgz"]}
7_dry_run_prepack_side_effect: {"exit_code": 0, "generated_file_in_tarball_list": true, "generated_file_left_on_disk": true, "tgz_written_to_disk": false}
```


- **上一次打出来的 `.tgz` 会被下一次打包当作普通文件打进去**：第 6 组连续执行两次 `pnpm pack` 后，第二次生成的 `double-demo-1.0.0.tgz` 里面居然有 `package/double-demo-1.0.0.tgz` 这个成员（`second_pack_members` 里多出这一项）！因为第二次写包时读到的是磁盘上第一次生成的旧 `.tgz`，然后把它覆盖。版本号不变反复本地 `pack` 时，不仅包体积膨胀，还可能把过期产物塞进包里。在 `.npmignore` 里加一行 `*.tgz` 后，下一次包内成员立刻恢复干净的 `package/index.js` 和 `package/package.json`（`after_git_or_npmignore_tgz_members`）。
- **推荐把产物输出到包目录之外**：`pnpm pack --pack-destination <dir>` 支持多级尚不存在的目录，会自动创建（`pack_dest_auto_created: true`，`pack_dest_rc: 0`）。输出目录建在包目录外后，源目录里残留的 `.tgz` 计数为 0（本组清理后 `pack_dest_left_tgz_in_pkg_dir_count: 0`），不会再污染后续打包。默认文本输出末尾的 `Tarball Details` 会打印目标文件的绝对路径（上面已把临时根替换为 `<tmpdir>`）。另外 `--out` 也支持自定义文件名，例如 `--out custom-%s-%v.tgz` 对 `@demo/pkg` 实测产出 `custom-demo-pkg-2.0.0.tgz`（`%s` 是去掉 `@` 并把 `/` 换成 `-` 的安全包名）。
- **`--dry-run` 只是不落盘 `.tgz`，并不是无副作用沙箱**：第 7 组让 `prepack` 往包目录写 `generated.txt`，然后跑 `pnpm pack --dry-run`。结果是退出码 0、磁盘上确实没有生成 `.tgz`（`tgz_written_to_disk: false`），但 `generated.txt` **留在了磁盘上**（`generated_file_left_on_disk: true`），并且**已经出现在这次 dry-run 的包文件清单里**（`generated_file_in_tarball_list: true`）。这同时证明两件事：第一，`prepack` 在文件清单收集之前就执行了，由它编译/生成的产物能被本次打包正确收进去；第二，如果你的 `prepack` 会跑编译器或改写源码目录，`--dry-run` 照样会改动你的工作区。CI 里跑完 `--dry-run` 如果要求工作区干净，记得检查或清理构建副产物。

## 防夹带实战：当 main 位于被忽略的目录里

前面提到「未设 `files` 时可用 `.npmignore` 排除目录」，但实测发现一个和 `main` 强耦合的坑。下面是无 `files` 字段时 `.npmignore` 不同写法的实测对照：

```text
8_main_force_include_vs_dir_ignore: {"pat=dist/ main=False": [], "pat=dist/ main=True": ["dist/index.js", "dist/secret.txt", "dist/sub/deep.txt"], "pat=dist/* main=True": ["dist/index.js"]}
```


- 没有 `main` 字段时，`.npmignore` 写 `dist/` 能干净地把 `dist/` 整个排掉（`dist` 文件列表为 `[]`）。
- 一旦 `package.json` 写了 `"main": "dist/index.js"`，`.npmignore` 写 `dist/` 时，`dist/` 下的 `index.js`、`secret.txt` 甚至子目录 `sub/deep.txt` **全部进了包**！原因是 `main` 入口强制包含机制为了放行 `main` 所在路径而取消了父目录的忽略，连带让整个目录树重新可被收进包。
- 把忽略写法改成针对文件的 glob `dist/*`，则只放行 `dist/index.js` 这个 `main` 入口，`secret.txt` 和子目录文件都被排除在外（只剩 `["dist/index.js"]`）。对 `.gitignore` 做同样 12 组矩阵测试（`dist/`、`dist`、`dist/*` 三种写法分别配有无 `main` 和 `.gitignore`/`.npmignore`），结果规律完全一致。

所以从防漏和防夹带两头考虑，最稳的工程实践是：**显式使用 `files` 白名单圈定发布目录，否定项写在后面（例如已实测有效的 `!dist/*.map` 排除直属 map、或 `!dist/maps` 排除整个子目录），把 `.tgz` 或敏感文件用 `files` 排除或放到包目录之外，并在发版流水线里把 `--dry-run` 的文件列表和预期清单做自动比对**，而不是只依赖一条 `dist/` 忽略规则。按目录递归包含的特性还要记住：若只允许源码编译产物进包，把源码放到包外或不要写进 `files`。

## 完整可复现脚本

上面各小节的编号输出块（`1_` 到 `8_`）全部来自下面这一个脚本的同一次真实运行。脚本只用 Python 标准库与本地 pnpm，自动在临时目录创建多个隔离子项目，验证后清理；你也可以把 `bash` 里的几条日常命令拷到自己的包里手动执行。保存下面代码为 `demo_pack.py` 后运行（Windows 下建议加 `-X utf8` 确保标准输入输出按 UTF-8 处理）：

```bash
python -X utf8 demo_pack.py
```


```python
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

PNPM = shutil.which("pnpm") or "pnpm.cmd"


def emit(label, obj):
    print(f"{label}: " + json.dumps(obj, ensure_ascii=False, sort_keys=True))


def run_pnpm(cwd, args):
    env = dict(os.environ, CI="true", NO_COLOR="1")
    p = subprocess.run(
        [PNPM, *args], cwd=str(cwd), env=env,
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
    )
    return p.returncode, p.stdout, p.stderr


def write_files(root, files):
    for rel, content in files.items():
        p = Path(root) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        data = content if isinstance(content, bytes) else content.replace("\r\n", "\n").encode("utf-8")
        p.write_bytes(data)


def dry_run_files(cwd):
    rc, out, err = run_pnpm(cwd, ["pack", "--dry-run", "--json"])
    assert rc == 0, (rc, out, err)
    # 若生命周期脚本向 stdout 打印了内容，从首个 '{\n  "name"' 处解析 JSON
    idx = out.find('{\n  "name"')
    data = json.loads(out[idx:])
    return data, [f["path"] for f in data["files"]]


def tar_members_and_pkg(tgz):
    with tarfile.open(tgz, "r:gz") as tf:
        files = {m.name: m for m in tf.getmembers() if m.isfile()}
        names = sorted(files)
        pj = json.loads(tf.extractfile("package/package.json").read().decode("utf-8"))
        modes = {k: oct(files[k].mode) for k in ("package/bin/cli.js", "package/dist/index.js") if k in files}
    return names, pj, modes


with tempfile.TemporaryDirectory(prefix="tip1_pack_") as td:
    tmp = Path(td)
    base_pkg = {
        "name": "@demo/pack-probe",
        "version": "1.2.3",
        "main": "dist/index.js",
        "bin": "./bin/cli.js",
        "packageManager": "pnpm@12.21.0",
        "scripts": {
            "prepack": "node -e \"console.log('PREPACK_RAN')\"",
            "postpack": "node -e \"console.log('POSTPACK_RAN')\"",
            "prepare": "node -e \"console.log('PREPARE_RAN')\"",
            "prepublish": "node -e \"console.log('PREPUBLISH_RAN')\"",
            "prepublishOnly": "node -e \"console.log('PREPUBLISH_ONLY_RAN')\"",
            "publish": "node -e \"console.log('PUBLISH_RAN')\"",
            "postpublish": "node -e \"console.log('POSTPUBLISH_RAN')\"",
            "build": "echo build",
            "postinstall": "node -e \"console.log('POSTINSTALL_RAN')\"",
        },
    }
    common = {
        "README.md": "# Demo Readme\n",
        "LICENSE": "MIT\n",
        "CHANGELOG.md": "# Changelog\n",
        "NOTICE": "notice\n",
        "dist/index.js": "console.log('main');\n",
        "dist/index.js.map": "{}\n",
        "dist/keep.js": "console.log('keep');\n",
        "dist/maps/a.map": "{}\n",
        "dist/maps/sub/b.map": "{}\n",
        "dist/.hidden": "hidden\n",
        "bin/cli.js": "#!/usr/bin/env node\nconsole.log('cli');\n",
        "src/index.ts": "export const x = 1;\n",
        "test/a.test.js": "// test\n",
        "esm/entry.js": "export default 1;\n",
        ".env": "APP_SECRET=demo-secret-value\n",
        ".env.local": "APP_SECRET=local-value\n",
        ".gitignore": "*.log\n",
        ".npmrc": "fund=false\n",
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "debug.log": "log line\n",
        "node_modules/dep/index.js": "module.exports = 1;\n",
    }

    # 1. No files field -> real pack, inspect tar & manifest obfuscation & hook execution
    d1 = tmp / "c1_no_files"
    write_files(d1, common)
    write_files(d1, {"package.json": json.dumps(base_pkg, indent=2)})
    rc, out, err = run_pnpm(d1, ["pack", "--json"])
    assert rc == 0, (out, err)
    data = json.loads(out[out.find('{\n  "name"'):])
    tgz = d1 / data["filename"]
    names, pj, modes = tar_members_and_pkg(tgz)
    emit("1_real_pack_no_files", {
        "exit_code": rc,
        "filename": data["filename"],
        "integrity_is_sha512": data["integrity"].startswith("sha512-"),
        "size_positive": data["size"] > 0,
        "dry_run_json_keys": sorted(list(dry_run_files(d1)[0].keys())),
    })
    emit("1_default_tar_contents", {
        "env_packed": "package/.env" in names,
        "env_local_packed": "package/.env.local" in names,
        "excluded_defaults_absent": not any(
            n in names for n in ("package/node_modules/dep/index.js", "package/pnpm-lock.yaml", "package/.npmrc", "package/.gitignore", "package/debug.log")
        ),
        "auto_meta_present": all(n in names for n in ("package/README.md", "package/LICENSE", "package/CHANGELOG.md", "package/NOTICE", "package/package.json")),
        "has_src_and_test": "package/src/index.ts" in names and "package/test/a.test.js" in names,
        "modes": modes,
        "all_under_package_prefix": all(n.startswith("package/") for n in names),
    })
    rc_d, out_d, err_d = run_pnpm(d1, ["pack", "--dry-run"])
    hook_names = ("PREPACK_RAN", "POSTPACK_RAN", "PREPARE_RAN", "PREPUBLISH_RAN", "POSTINSTALL_RAN")
    hook_order_json = sorted(
        (k for k in hook_names if k in out), key=lambda k: out.find(k)
    )
    emit("1_packed_manifest_and_hooks", {
        "packageManager_in_tar": "packageManager" in pj,
        "bin_in_tar": pj["bin"],
        "remaining_script_keys": sorted(pj["scripts"]),
        "removed_script_keys": sorted(set(base_pkg["scripts"]) - set(pj["scripts"])),
        "hook_order_in_pack_json_stdout": hook_order_json,
        "hooks_in_dry_run_stdout": [k for k in hook_names if k in out_d],
        "dry_run_exit_code": rc_d,
    })
    assert "package/.env" in names and "package/.env.local" in names
    assert "packageManager" not in pj and pj["bin"] == {"pack-probe": "./bin/cli.js"}
    assert hook_order_json == ["PREPACK_RAN", "PREPARE_RAN", "POSTPACK_RAN"]

    # 2. files whitelist + negation order + directory negation
    d2 = tmp / "c2_files"
    write_files(d2, common)
    pj2 = dict(base_pkg, files=["dist", "bin", "!dist/*.map"], scripts={"build": "echo build"})
    write_files(d2, {"package.json": json.dumps(pj2, indent=2)})
    _, files2 = dry_run_files(d2)
    emit("2_files_dist_bin_neg_map", files2)

    pj2b = dict(base_pkg, files=["!dist/*.map", "dist"], scripts={})
    write_files(d2, {"package.json": json.dumps(pj2b, indent=2)})
    _, files2b = dry_run_files(d2)
    emit("2b_negation_before_positive", {"map_packed_again": "dist/index.js.map" in files2b, "files": files2b})

    pj2c = dict(base_pkg, files=["dist", "!dist/maps"], scripts={})
    write_files(d2, {"package.json": json.dumps(pj2c, indent=2)})
    _, files2c = dry_run_files(d2)
    emit("2c_neg_dir_and_dotfile", files2c)

    # 3. main & bin force-included, exports target NOT force-included when files=[]
    d3 = tmp / "c3_meta_only"
    write_files(d3, common)
    pj3 = dict(base_pkg, main="dist/index.js", exports={".": "./esm/entry.js"}, files=[], scripts={})
    write_files(d3, {"package.json": json.dumps(pj3, indent=2)})
    _, files3 = dry_run_files(d3)
    emit("3_files_empty_main_bin_exports", files3)

    # 4. Root ignore files vs subdirectory .npmignore under files whitelist
    d4 = tmp / "c4_ignore"
    write_files(d4, common)
    write_files(d4, {
        "package.json": json.dumps({"name": "ignore-demo", "version": "1.0.0", "files": ["dist"]}),
        "dist/sub/nested-skip.js": "x\n",
        "dist/sub/keep.js": "x\n",
        ".npmignore": "dist/keep.js\n",
        ".gitignore": "dist/index.js\n",
        "dist/.npmignore": "sub/nested-skip.js\n",
    })
    _, files4 = dry_run_files(d4)
    emit("4_files_vs_root_and_sub_ignore", files4)

    # 5. CRLF bin rejection (both dry-run and real pack)
    d5 = tmp / "c5_crlf"
    write_files(d5, {
        "package.json": json.dumps({"name": "crlf-demo", "version": "1.0.0", "bin": "./cli.js"}),
    })
    (d5 / "cli.js").write_bytes(b"#!/usr/bin/env node\r\nconsole.log('hi');\r\n")
    results5 = {}
    for label, args in (("dry_run", ["pack", "--dry-run"]), ("real", ["pack"])):
        rc5, out5, err5 = run_pnpm(d5, args)
        results5[label] = {
            "exit_code": rc5,
            "err_code_in_stderr": "ERR_PNPM_BIN_CRLF" in err5,
            "mentions_crlf_shebang": "shebang line ending with CRLF" in err5,
            "tgz_written": len(list(d5.glob("*.tgz"))) > 0,
        }
    emit("5_crlf_bin_rejected", results5)

    # 6. Second pack includes previous .tgz unless ignored or output outside
    d6 = tmp / "c6_double"
    write_files(d6, {
        "package.json": json.dumps({"name": "double-demo", "version": "1.0.0"}),
        "index.js": "console.log(1);\n",
    })
    run_pnpm(d6, ["pack"])
    run_pnpm(d6, ["pack"])
    names6, _, _ = tar_members_and_pkg(d6 / "double-demo-1.0.0.tgz")
    write_files(d6, {".npmignore": "*.tgz\n"})
    run_pnpm(d6, ["pack"])
    names6b, _, _ = tar_members_and_pkg(d6 / "double-demo-1.0.0.tgz")
    out_dir = tmp / "external_dest" / "nested"
    for old_tgz in d6.glob("*.tgz"):
        old_tgz.unlink()
    rc6, out6, err6 = run_pnpm(d6, ["pack", "--pack-destination", str(out_dir)])
    human_out6 = out6.replace(str(tmp), "<tmpdir>").replace(tmp.as_posix(), "<tmpdir>")
    emit("6_repack_and_destination", {
        "second_pack_members": names6,
        "after_git_or_npmignore_tgz_members": names6b,
        "pack_dest_rc": rc6,
        "pack_dest_auto_created": out_dir.is_dir(),
        "pack_dest_tgz_name": [p.name for p in out_dir.glob("*.tgz")],
        "pack_dest_left_tgz_in_pkg_dir_count": len(list(d6.glob("*.tgz"))),
        "tarball_details_line": [line for line in human_out6.splitlines() if line.startswith("<tmpdir>")],
    })

    # 7. --dry-run still executes prepack side effects on disk
    d7 = tmp / "c7_side_effect"
    write_files(d7, {
        "package.json": json.dumps({
            "name": "side-effect", "version": "1.0.0",
            "scripts": {"prepack": "node prepack.js"},
        }),
        "prepack.js": "require('fs').writeFileSync('generated.txt', 'built\\n'); console.log('PREPACK_WROTE');\n",
        "index.js": "x\n",
    })
    rc7, out7, err7 = run_pnpm(d7, ["pack", "--dry-run"])
    emit("7_dry_run_prepack_side_effect", {
        "exit_code": rc7,
        "generated_file_left_on_disk": (d7 / "generated.txt").exists(),
        "generated_file_in_tarball_list": "generated.txt" in out7.splitlines(),
        "tgz_written_to_disk": len(list(d7.glob("*.tgz"))) > 0,
    })

    assert "dist/index.js.map" not in files2 and "dist/index.js.map" in files2b
    assert "dist/maps/a.map" not in files2c and "dist/.hidden" in files2c
    assert files3 == ["bin/cli.js", "dist/index.js", "LICENSE", "package.json", "README.md"]
    assert "dist/sub/nested-skip.js" not in files4 and "dist/keep.js" in files4
    assert all(v["exit_code"] == 1 and not v["tgz_written"] for v in results5.values())
    assert (d7 / "generated.txt").exists() and rc7 == 0

    # 8. main 入口位于被忽略的目录里时，忽略目录写法与文件 glob 写法的不同结果（无 files 字段）
    leak_cases = {}
    for idx, (pat, has_main) in enumerate([
        ("dist/", False), ("dist/", True), ("dist/*", True),
    ]):
        dk = tmp / f"c8_ignore_{idx}"
        write_files(dk, {
            "package.json": json.dumps({"name": "g", "version": "1.0.0", **({"main": "dist/index.js"} if has_main else {})}),
            "dist/index.js": "main\n",
            "dist/secret.txt": "secret\n",
            "dist/sub/deep.txt": "deep\n",
            ".npmignore": pat + "\n",
        })
        _, files8 = dry_run_files(dk)
        leak_cases[f"pat={pat} main={has_main}"] = [f for f in files8 if f.startswith("dist/")]
    emit("8_main_force_include_vs_dir_ignore", leak_cases)
    assert leak_cases == {
        "pat=dist/ main=False": [],
        "pat=dist/ main=True": ["dist/index.js", "dist/secret.txt", "dist/sub/deep.txt"],
        "pat=dist/* main=True": ["dist/index.js"],
    }

print("ALL_ASSERTIONS_PASSED")
```


脚本内所有断言通过后，最后一行输出固定为：

```text
ALL_ASSERTIONS_PASSED
```


## 注意事项

- **发版前把 `--dry-run` 纳入 CI 门禁**：建议用脚本解析 `--dry-run --json` 的 `files` 列表（注意截掉前面钩子打印的非 JSON 文本），断言入口文件、`README`/`LICENSE` 在列表内，同时断言 `.env*`、`*.tgz`、测试夹具等不在列表内；仅看包能 `pack` 成功是不够的。
- **不要混用多套忽略规则猜优先级**：`files` 白名单存在时根 `.npmignore`/`.gitignore` 不会替你过滤白名单，子目录 `.npmignore` 又会生效；最稳妥的是一个包只维护 `files` 白名单加末尾否定项，每次改动后跑一次清单校验。
- **双包入口（`main` 与 `exports`）要分开核对**：`main` 和 `bin` 入口会被强制补进包，但 `exports` 指向的文件不会。现代包如果只配 `exports`，漏写对应目录进 `files` 会在消费端直接报模块找不到。
- **跨平台协作保证 `bin` 入口 LF 换行**：Windows 上编辑器或 Python 默认写文件容易带出 `\r\n`，一旦带 shebang 的脚本行尾是 CRLF，`pnpm pack` 和 `--dry-run` 都会以 `ERR_PNPM_BIN_CRLF` 拒绝且退出码为 1，统一用 `.gitattributes` 锁定换行最省心。
