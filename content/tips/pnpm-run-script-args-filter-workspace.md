---
title: pnpm 12 脚本参数转发与 workspace 过滤执行实测
slug: pnpm-run-script-args-filter-workspace
summary: pnpm 12 脚本参数原样透传且不吞双横线；过滤与递归运行默认跳过缺脚本项，失败时顶层退出码多收敛为 1。
category: nodejs-dev
tools:
- pnpm
toolVersion: pnpm 12.21.0 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- pnpm
- nodejs
- workspace
- monorepo
- cli
---

从 npm 或旧版 pnpm 迁移到 pnpm 12 后，`pnpm run` 的参数转发和 workspace 批量执行有不少「肌肉记忆」会失灵：比如习惯性加在脚本名后面的 `--`，在 pnpm 12 里会原封不动传给业务脚本；比如以为 `--filter` 只跑一个包所以退出码应该等于脚本的退出码，实测顶层 `pnpm` 却返回 1。CI 里只要参数解析错一位或者退出码判断偏一格，就可能漏跑测试或者把失败流水线判成成功。

本文全部命令都在 Windows 本机用 **pnpm 12.21.0** 实机验证（`pnpm node --version` 实测为 `v26.13.1`，对照的 `npm` 实测为 `11.20.0`）。测试在临时目录自建本地 workspace，全部脚本都是本地 `node xxx.js` 打印标记或按指定码退出，**不需要 `pnpm install`、不下载任何依赖**。pnpm 的自身选项与脚本参数容易混淆的地方，下文都会把参数放在什么位置写清楚；打印结果中的临时路径已用占位方式脱敏（实测输出汇总为无路径的 JSON 行）。

## 本地测试 workspace 结构

主工作区包含根包 `ws-root`、子包 `pkg-a`（位于 `packages/a`）和带 scope 的子包 `@scope/pkg-b`（位于 `packages/b`）。为了让递归执行顺序可验证，`pkg-a` 在 `dependencies` 里声明了对 `@scope/pkg-b` 的 `"workspace:*"` 依赖（**只声明依赖关系供 pnpm 构建拓扑图使用，不执行安装**）。`pnpm-workspace.yaml` 内容如下：

```text
packages:
  - 'packages/*'
```


根包 `package.json`（`packages/a` 和 `packages/b` 结构相同，`name` 分别为 `pkg-a`、`@scope/pkg-b`）示例：

```json
{
  "name": "ws-root",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "argv": "node argv.js",
    "hello": "node hello.js",
    "fail": "node fail3.js"
  }
}
```


各脚本对应的小文件内容非常直白：

- `argv.js`：打印 `'MARK_ARGV=' + JSON.stringify({pkg: process.env.npm_package_name, argv: process.argv.slice(2)})`，用来观察脚本真正收到的 `process.argv.slice(2)`。
- `hello.js`：打印 `MARK_HELLO=<包名>`。
- `only-a.js`：只在 `pkg-a` 里配置 `"only-a": "node only-a.js"`，打印 `MARK_ONLY_A=pkg-a`，用来模拟「部分包才有这个脚本」。
- `fail3.js` / `fail7.js` / `fail5.js`：向 stderr 打印 `MARK_FAIL=<包名>` 后分别 `process.exit(3)` / `process.exit(7)` / `process.exit(5)`。根包 `fail` 退出码 3，`pkg-a` 的 `fail` 退出码 7，`@scope/pkg-b` 的 `fail` 退出码 5。

准备脚本时的实测版本信息：

```text
0_versions: {"exit_code": 0, "node_via_pnpm": "v26.13.1", "pnpm": "12.21.0"}
```


## pnpm run 参数转发：pnpm 12 与 npm 11 的差异

在工作区根目录对根包执行下面这组命令（脚本名是 `argv`）：

```bash
pnpm run argv foo bar
pnpm run argv -- foo bar
pnpm run argv --if-present
pnpm run argv -- --if-present
pnpm run argv --reporter=silent
pnpm argv foo -- --bar
```


`pnpm` 侧逐条运行的真实参数捕获结果如下（每条同时列出了 `stdout` 里解析出的 `argv`、包名 `pkg`、顶层退出码 `rc` 以及 `stderr` 内容）：

```text
1_arg_forward: {"argv": ["foo", "bar"], "cmd_tail": "run argv foo bar", "pkg": "ws-root", "rc": 0, "stderr": "$ node argv.js foo bar"}
1_arg_forward: {"argv": ["--", "foo", "bar"], "cmd_tail": "run argv -- foo bar", "pkg": "ws-root", "rc": 0, "stderr": "$ node argv.js -- foo bar"}
1_arg_forward: {"argv": ["--if-present"], "cmd_tail": "run argv --if-present", "pkg": "ws-root", "rc": 0, "stderr": "$ node argv.js --if-present"}
1_arg_forward: {"argv": ["--", "--if-present"], "cmd_tail": "run argv -- --if-present", "pkg": "ws-root", "rc": 0, "stderr": "$ node argv.js -- --if-present"}
1_arg_forward: {"argv": ["--reporter=silent"], "cmd_tail": "run argv --reporter=silent", "pkg": "ws-root", "rc": 0, "stderr": "$ node argv.js --reporter=silent"}
1_arg_forward: {"argv": ["foo", "--", "--bar"], "cmd_tail": "argv foo -- --bar", "pkg": "ws-root", "rc": 0, "stderr": "$ node argv.js foo -- --bar"}
1_arg_forward: {"argv": ["x", "--", "y"], "cmd_tail": "pkg-a run argv x -- y", "pkg": "pkg-a", "rc": 0, "stderr": "$ node argv.js x -- y"}
```


这里最反直觉、也最值得记住的一点是：**在 pnpm 12.21.0 中，脚本名之后的所有内容都直接透传给脚本，pnpm 自身不吞掉 `--`**。看结果：

- `pnpm run argv foo bar` 与 `pnpm run argv -- foo bar` 的结果不同：前者脚本 `process.argv.slice(2)` 是 `["foo", "bar"]`，后者是 `["--", "foo", "bar"]`——`--` 作为字面量字符串留在了 argv 里！如果你的脚本把第一个位置参数当子命令（例如 `node cli.js build`），多传一个 `--` 就会让 `build` 跑到 `process.argv[3]` 去，导致子命令解析失败。
- 以 `-` 开头的参数放在脚本名后也**不会**被 pnpm 抢走：`pnpm run argv --if-present` 传给脚本的是 `["--if-present"]`；连 `pnpm run argv --reporter=silent` 传给脚本的也是 `["--reporter=silent"]`（因此它并没有让 pnpm 静默，stderr 照样输出了 `$ node argv.js --reporter=silent`）。
- 省略 `run` 的简写形式规则一致：`pnpm argv foo -- --bar` 传给脚本的是 `["foo", "--", "--bar"]`。
- 配合 `--filter` 时同样如此：`pnpm --filter pkg-a run argv x -- y` 在 `pkg-a` 里执行，脚本收到 `["x", "--", "y"]`。
- **stderr 里是 pnpm 的命令回显，stdout 是干净的脚本输出**：所有非递归 `pnpm run` 的输出里，`stderr` 都有一行 `$ node argv.js ...`（即实际执行的命令行），业务 `console.log` 的内容在 `stdout` 里。写脚本解析子进程输出时，读 `stdout` 即可；反过来如果你直接在终端肉眼看输出，注意 `$ ...` 那一行不是报错。

再看同机上 `npm` 11.20.0 的对照实测（缓存目录通过环境变量指到临时目录，避免污染本机缓存）：

```text
2_npm_arg_forward: {"args": "argv foo bar", "argv": ["foo", "bar"], "rc": 0}
2_npm_arg_forward: {"args": "argv -- foo bar", "argv": ["foo", "bar"], "rc": 0}
2_npm_arg_forward: {"args": "argv --if-present", "argv": [], "rc": 0}
2_npm_arg_forward: {"args": "argv -- --if-present", "argv": ["--if-present"], "rc": 0}
```


对比可以画成一张清晰的表（单元格内以 `argv` 实际数组为准）：

| 命令写法 | pnpm 12.21.0 脚本 argv | npm 11.20.0 脚本 argv |
| --- | --- | --- |
| 脚本名后加 `foo bar` | `["foo", "bar"]` | `["foo", "bar"]` |
| 脚本名后加 `-- foo bar` | `["--", "foo", "bar"]` | `["foo", "bar"]` |
| 脚本名后加 `--if-present` | `["--if-present"]` | `[]`（被 npm 自身吞掉） |
| 脚本名后加 `-- --if-present` | `["--", "--if-present"]` | `["--if-present"]` |


一句话总结：**npm 11 会用 `--` 作为分隔符并把它剥掉，在 `--` 之后才能传以 `-` 开头的参数给脚本；而 pnpm 12 不剥 `--`，脚本名之后的一切原样下发**。从 npm 迁过来的脚本如果写了 `pnpm run test -- --runInBand`，在 pnpm 12 里测试框架会多收到一个 `--` 参数；遇到测试框架报「无法识别的参数 --」或者位置参数错位时，先打印 `process.argv.slice(2)` 核对一下，把多余的 `--` 去掉。

## pnpm 自身选项的位置与 --filter 匹配方式

既然 `run <script>` 之后的参数都归脚本所有，那么 pnpm 自己的选项（`--filter`、`--if-present`、`--fail-if-no-match`、`--workspace-concurrency` 等）该放哪里？答案是**放在 `run` 子命令前面**（写成 `pnpm --filter <pkg> --if-present run <script>`），不要放到脚本名后面。实测对比：

```text
3_pnpm_flag_position: {"fail_if_no_match_after_script_rc": 0, "fail_if_no_match_before_run_rc": 1, "no_match_default_rc": 0, "no_match_default_scope0": true}
```


- `--filter does-not-exist run hello` 匹配不到任何包时，默认**不报错、退出码为 0**，stdout 输出 `Scope: 0 of 3 workspace projects` 和 `No projects matched...`。如果希望过滤条件写错时让 CI 失败，要用 `pnpm --filter does-not-exist --fail-if-no-match run hello`——选项在 `run` 前，实测退出码变为 **1**。
- 如果把 `--fail-if-no-match` 放到 `run hello` 后面（`pnpm --filter does-not-exist run hello --fail-if-no-match`），它不再作为 pnpm 选项生效，实测退出码仍是 **0**。CI 里加了「防漏跑」开关却放错位置，等于白加。

`--filter` 本身支持包名、相对路径和通配符，三种常见写法实测都能精确命中并只跑对应包：

```text
4_filter_run: {"filter": "pkg-a", "hello_lines": ["MARK_HELLO=pkg-a"], "rc": 0}
4_filter_run: {"filter": "./packages/a", "hello_lines": ["MARK_HELLO=pkg-a"], "rc": 0}
4_filter_run: {"filter": "@scope/*", "hello_lines": ["MARK_HELLO=@scope/pkg-b"], "rc": 0}
```


`--filter pkg-a`（按包名）、`--filter ./packages/a`（按路径）、`--filter @scope/*`（按名称 glob 匹配到 `@scope/pkg-b`）都成功执行，退出码均为 0。另外注意 `--filter` 筛选出某个包执行时，子进程的工作目录 `cwd` 是该子包自己的目录（`packages/a`），不是工作区根目录——脚本里的相对路径按子包目录解析。

## -r 递归范围、拓扑顺序与缺失脚本

`-r`（`--recursive`）在工作区里批量跑脚本时，有三个边界实测结果直接决定了 CI 会不会漏跑或多跑：

```text
4_recursive_root_scope_and_topo_order: {"-r_default_hello_order": ["MARK_HELLO=@scope/pkg-b", "MARK_HELLO=pkg-a"], "-r_default_scope_line": ["Scope: 2 of 3 workspace projects"], "-r_with_root_hello_order": ["MARK_HELLO=ws-root", "MARK_HELLO=@scope/pkg-b", "MARK_HELLO=pkg-a"], "all_rc": [0, 0, 0], "workspace_root_-w": ["MARK_HELLO=ws-root"]}
5_missing_script_behaviors: {"-r_partial_missing_no_if_present": {"only_a_lines": ["MARK_ONLY_A=pkg-a"], "rc": 0}, "filter_pkg_b_no_if": {"err_code": "ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT", "rc": 1}, "if_present_after_script": {"err_code_recursive": true, "rc": 1}, "if_present_before_run": {"rc": 0, "stdout_empty": true}, "non_recursive_if_present": {"rc": 0, "stdout_and_stderr_empty": true}, "non_recursive_missing": {"err_code": "ERR_PNPM_NO_SCRIPT", "rc": 1}}
```


1. **`-r run` 默认不包含工作区根包**：根包也有 `hello` 脚本，但 `pnpm -r --workspace-concurrency=1 run hello` 输出 `Scope: 2 of 3 workspace projects`，只跑了两个子包，没跑根包。想让根包也参与，加 `--include-workspace-root`（实测 `hello` 执行顺序变成 `ws-root`、`@scope/pkg-b`、`pkg-a`，退出码 0）。如果只想跑根包自己的脚本，用 `-w`（即 `--workspace-root`），`pnpm -w run hello` 实测只输出 `MARK_HELLO=ws-root`。
2. **默认按拓扑顺序执行，依赖方排在被依赖方后面**：因为 `pkg-a` 依赖了 `@scope/pkg-b`（`workspace:*`），加上 `--workspace-concurrency=1`（放在 `run` 前，强制单并发）后，执行顺序是 `@scope/pkg-b` 在前、`pkg-a` 在后。这里建议把 `--workspace-concurrency=1` 放在 `run` 之前，这样并发度为 1 时输出按顺序逐条流式打印，`stdout` 里就是干净的脚本标记；如果不限并发（默认并发数大于 1）或加 `--parallel`，pnpm 会并行启动并缓冲输出成 `packages/a hello: ...` 带包名前缀的行，脚本完成顺序会随调度变化（实测同一批 `hello` 多次运行时并行输出里 `a` 和 `b` 的先后不固定）。CI 日志需要稳定顺序做断言时，`--workspace-concurrency=1` 很好用。
3. **`-r` 下部分包缺脚本会自动跳过，但「选中的包全都没有该脚本」才会报 `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`**：看 `5_missing_script_behaviors` 这一行，信息密度很高：
   - `pnpm -r --workspace-concurrency=1 run only-a`：`only-a` 只有 `pkg-a` 有，`@scope/pkg-b` 没有，**不加 `--if-present` 也正常跑完**，`rc=0`，只执行了 `MARK_ONLY_A=pkg-a`。很多人以为递归跑部分包共有的脚本必须加 `--if-present`，其实在 `-r` 下只要有至少一个选中包拥有该脚本，缺失的包就会直接跳过。
   - 换成精确过滤到没有该脚本的包：用路径过滤器选中 `@scope/pkg-b`（它的目录是 `./packages/b`），执行 `pnpm --filter ./packages/b run only-a`，因为选中的包里没有任何一个定义 `only-a`，pnpm 直接报 `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`（`None of the selected packages has a "only-a" script`），退出码为 **1**。把这条和 `does-not-exist` 空匹配（退出码 0、`Scope: 0`）放在一起看，就能分清「一个包都没匹配到」与「匹配到了包但都没这个脚本」是两种完全不同的情况。

这组缺失脚本对照里其他几条同样关键：

- **`--if-present` 放在 `run` 之前**：`pnpm --filter ./packages/b --if-present run only-a` 返回 `rc=0` 且 `stdout` 完全为空，干净跳过。如果放到脚本名后面（`pnpm --filter ./packages/b run only-a --if-present`），由于选项位置错误，`--if-present` 被当成脚本参数（脚本也没机会执行，因为选中的包没有这个脚本），pnpm 依然报 `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT`，退出码是 **1**。同样是加 `--if-present`，位置差几个单词，结果从静默成功变成报错退出。
- **在非递归的普通包目录里**：进入 `packages/b` 后直接 `pnpm run nonexistent`，退出码 1，错误码是 `ERR_PNPM_NO_SCRIPT`（`Missing script: nonexistent`）——注意它与递归模式的 `ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT` 不是同一个错误码，写错误处理或文档检索时别搜混了。加上 `--if-present`（`pnpm --if-present run nonexistent`）后，退出码 0，`stdout` 和 `stderr` 都为空。

## 退出码传递、bail 与 --no-bail

最后看 CI 最关心的退出码。脚本内部 `process.exit(7)` 到底会不会变成 `pnpm` 的退出码 7？实测答案取决于你是否走了递归/过滤通道：

```text
6_exit_code_propagation: {"filter_pkg_a_fail_exit_7_top_rc": 1, "filter_stderr_error_code": "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL", "filter_stderr_has_inner_7": true, "root_run_fail_exit_3_top_rc": 3, "root_stderr_has_exit_3": true}
7_bail_and_no_bail: {"independent_default_bail": {"error_code": "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL", "fail_lines": ["MARK_FAIL=pkg-a"], "top_rc": 1}, "independent_no_bail": {"error_code": "ERR_PNPM_RECURSIVE_FAIL", "fail_lines": ["MARK_FAIL=pkg-a", "MARK_FAIL=pkg-b"], "says_2_packages": true, "top_rc": 1}, "topo_dependent_a_still_skipped_with_no_bail": {"fail_lines": ["MARK_FAIL=@scope/pkg-b"], "says_1_package": true, "top_rc": 1}}
```


- **非递归执行保留脚本原始退出码**：在根目录跑 `pnpm run fail`（根脚本退出 3），`pnpm` 顶层退出码就是 **3**（`root_run_fail_exit_3_top_rc: 3`），stderr 里也有 `[ELIFECYCLE] Command failed with exit code 3.`。
- **`--filter` 或 `-r` 走 recursive run 通道，顶层退出码统一收敛为 1**：哪怕 `--filter` 只选中了 `pkg-a` 一个包，让它的脚本退出 7，`pnpm` 顶层返回的仍然是 **1**（`filter_pkg_a_fail_exit_7_top_rc: 1`）！stderr 里会同时出现内层提示 `exit code 7.` 和顶层错误码 `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`。所以 shell 脚本里如果写 `code=$?; [ "$code" -eq 7 ]` 来区分业务错误码，在 `pnpm --filter ... run ...` 上会失效——只能判断非零（`$? != 0`），具体原因去 stderr 日志里找 `[ELIFECYCLE]` 行。
- **默认 bail 遇到首个失败就停止调度后续独立任务**：在另一个没有包间依赖的扁平测试工作区 `ws_flat`（`pkg-a` 退出 7、`pkg-b` 退出 5）里，用单并发跑 `pnpm -r --workspace-concurrency=1 run fail`，只出现了 `MARK_FAIL=pkg-a`（`b` 还没轮到就被默认 bail 拦下了），错误码为 `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`。
- **`--no-bail` 让互不依赖的包继续跑完，但不会让依赖失败包的下游继续跑**：加上 `--no-bail` 后（放在 `run` 前），扁平工作区里 `pkg-a` 和 `pkg-b` 都跑了（`fail_lines` 依次为 `MARK_FAIL=pkg-a`、`MARK_FAIL=pkg-b`），错误码变成 `ERR_PNPM_RECURSIVE_FAIL`，并提示 `failed in 2 packages`，顶层退出码仍为 **1**。但在主工作区 `ws` 里（`pkg-a` 拓扑依赖 `@scope/pkg-b`），即便加了 `--no-bail`，`b` 失败后依赖它的 `a` **依然被跳过**（`fail_lines` 只有 `MARK_FAIL=@scope/pkg-b`，提示 `failed in 1 packages`）。这很符合直觉：`--no-bail` 是「不要因为别的无关分支挂了就不跑我」，而不是「上游依赖已经挂了还硬着头皮构建下游」——后者构建出来也不可信。

排错时推荐这样组合使用：平时本地跑测试用 `pnpm --filter <pkg> run <script>` 精确缩小范围；CI 跑整个 monorepo 门禁时用 `pnpm -r --if-present run <script>`（缺脚本只跳过部分包或全部跳过都返回 0，但建议同时用 `--fail-if-no-match` 或确保 filter 拼写正确来防空跑）；如果希望失败时把所有无关包的结果一次跑全方便看完整报告，加 `--no-bail`；脚本里需要透传给测试运行器的 `--watch`、`--grep` 等参数直接跟在脚本名后面即可，不要再画蛇添足加 `--`。

## 完整可复现脚本

下面这一个 Python 脚本会自动在临时目录搭好上述两个 workspace（包括声明 `workspace:*` 拓扑关系、准备不同退出码的脚本文件），按顺序执行文中所有 pnpm 与 npm 对照命令，断言关键结论并打印编号 JSON 结果。全程不执行 `pnpm install`，通过环境变量给 npm 指定临时缓存目录，跑完自动清理临时目录。保存为 `demo_run.py` 后执行：

```bash
python -X utf8 demo_run.py
```


```python
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

PNPM = shutil.which("pnpm") or "pnpm.cmd"
NPM = shutil.which("npm") or "npm.cmd"


def emit(label, obj):
    print(f"{label}: " + json.dumps(obj, ensure_ascii=False, sort_keys=True))


def run_cmd(cwd, args, extra_env=None):
    env = dict(os.environ, CI="true", NO_COLOR="1")
    if extra_env:
        env.update(extra_env)
    p = subprocess.run(
        args, cwd=str(cwd), env=env,
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
    )
    return p.returncode, p.stdout, p.stderr


def write_files(root, files):
    for rel, content in files.items():
        p = Path(root) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content.replace("\r\n", "\n").encode("utf-8"))


def pnpm(cwd, args):
    return run_cmd(cwd, [PNPM, *args])


ARGV_JS = "console.log('MARK_ARGV=' + JSON.stringify({pkg: process.env.npm_package_name, argv: process.argv.slice(2)}));\n"
HELLO_JS = "console.log('MARK_HELLO=' + process.env.npm_package_name);\n"
ONLY_A_JS = "console.log('MARK_ONLY_A=' + process.env.npm_package_name);\n"


def fail_js(code):
    return f"console.error('MARK_FAIL=' + process.env.npm_package_name);\nprocess.exit({code});\n"


def argv_from_pnpm_stdout(out):
    line = next(l for l in out.splitlines() if l.startswith("MARK_ARGV="))
    return json.loads(line[len("MARK_ARGV="):])


def argv_from_npm_stdout(out):
    line = next(l for l in out.splitlines() if l.startswith("MARK_ARGV="))
    return json.loads(line[len("MARK_ARGV="):])


def marked_lines(stream, prefix):
    return [l for l in stream.splitlines() if l.startswith(prefix)]


with tempfile.TemporaryDirectory(prefix="tip2_run_") as td:
    td_p = Path(td)
    ws = td_p / "ws"
    write_files(ws, {
        "package.json": json.dumps({
            "name": "ws-root", "version": "1.0.0", "private": True,
            "scripts": {"argv": "node argv.js", "hello": "node hello.js", "fail": "node fail3.js"},
        }, indent=2),
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
        "argv.js": ARGV_JS, "hello.js": HELLO_JS, "fail3.js": fail_js(3),
        "packages/a/package.json": json.dumps({
            "name": "pkg-a", "version": "1.0.0",
            "dependencies": {"@scope/pkg-b": "workspace:*"},
            "scripts": {
                "argv": "node argv.js", "hello": "node hello.js",
                "only-a": "node only-a.js", "fail": "node fail7.js",
            },
        }, indent=2),
        "packages/a/argv.js": ARGV_JS,
        "packages/a/hello.js": HELLO_JS,
        "packages/a/only-a.js": ONLY_A_JS,
        "packages/a/fail7.js": fail_js(7),
        "packages/b/package.json": json.dumps({
            "name": "@scope/pkg-b", "version": "1.0.0",
            "scripts": {"argv": "node argv.js", "hello": "node hello.js", "fail": "node fail5.js"},
        }, indent=2),
        "packages/b/argv.js": ARGV_JS,
        "packages/b/hello.js": HELLO_JS,
        "packages/b/fail5.js": fail_js(5),
    })
    # 第二个独立 workspace：两个子包互不依赖，用于对比默认 bail 与 --no-bail
    write_files(td_p, {
        "ws_flat/package.json": json.dumps({"name": "ws-flat", "version": "1.0.0", "private": True, "scripts": {}}, indent=2),
        "ws_flat/pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
        "ws_flat/packages/a/package.json": json.dumps({
            "name": "pkg-a", "version": "1.0.0", "scripts": {"fail": "node fail.js"},
        }, indent=2),
        "ws_flat/packages/a/fail.js": fail_js(7),
        "ws_flat/packages/b/package.json": json.dumps({
            "name": "pkg-b", "version": "1.0.0", "scripts": {"fail": "node fail.js"},
        }, indent=2),
        "ws_flat/packages/b/fail.js": fail_js(5),
    })

    rc_v, out_v, _ = pnpm(ws, ["--version"])
    rc_n, out_n, _ = pnpm(ws, ["node", "--version"])
    emit("0_versions", {"pnpm": out_v.strip(), "node_via_pnpm": out_n.strip(), "exit_code": rc_v})
    assert out_v.strip() == "12.21.0"

    # 1. 参数转发矩阵
    cases = [
        ["run", "argv", "foo", "bar"],
        ["run", "argv", "--", "foo", "bar"],
        ["run", "argv", "--if-present"],
        ["run", "argv", "--", "--if-present"],
        ["run", "argv", "--reporter=silent"],
        ["argv", "foo", "--", "--bar"],
        ["--filter", "pkg-a", "run", "argv", "x", "--", "y"],
    ]
    results1 = []
    for args in cases:
        rc, out, err = pnpm(ws, args)
        info = argv_from_pnpm_stdout(out)
        results1.append({"cmd_tail": " ".join(args[1:]) if args[0] == "--filter" else " ".join(args), "argv": info["argv"], "pkg": info["pkg"], "rc": rc, "stderr": err.strip()})
    for item in results1:
        emit("1_arg_forward", item)
    assert results1[1]["argv"] == ["--", "foo", "bar"]
    assert results1[2]["argv"] == ["--if-present"]

    # 2. npm 11 对照（缓存目录指向临时目录，不碰用户缓存）
    npm_env = {"npm_config_cache": str(td_p / "npm-cache")}
    npm_cases = [
        ["run", "argv", "foo", "bar"],
        ["run", "argv", "--", "foo", "bar"],
        ["run", "argv", "--if-present"],
        ["run", "argv", "--", "--if-present"],
    ]
    for args in npm_cases:
        rc, out, err = run_cmd(ws, [NPM, *args], extra_env=npm_env)
        assert rc == 0, ("npm failed", NPM, args, rc, out, err)
        emit("2_npm_arg_forward", {"args": " ".join(args[1:]), "argv": argv_from_npm_stdout(out)["argv"], "rc": rc})

    # 3. pnpm 自身选项位置（run 之前 vs 脚本名之后）
    rc_no_match, out_no_match, _ = pnpm(ws, ["--filter", "does-not-exist", "run", "hello"])
    rc_fail_before, _, _ = pnpm(ws, ["--filter", "does-not-exist", "--fail-if-no-match", "run", "hello"])
    rc_fail_after, out_fail_after, _ = pnpm(ws, ["--filter", "does-not-exist", "run", "hello", "--fail-if-no-match"])
    emit("3_pnpm_flag_position", {
        "no_match_default_rc": rc_no_match,
        "no_match_default_scope0": "Scope: 0 of 3 workspace projects" in out_no_match or "No projects matched" in out_no_match,
        "fail_if_no_match_before_run_rc": rc_fail_before,
        "fail_if_no_match_after_script_rc": rc_fail_after,
    })
    assert (rc_no_match, rc_fail_before, rc_fail_after) == (0, 1, 0)

    # 4. --filter 选择与 -r 递归范围、拓扑顺序
    for flt in ("pkg-a", "./packages/a", "@scope/*"):
        rc, out, _ = pnpm(ws, ["--filter", flt, "run", "hello"])
        emit("4_filter_run", {"filter": flt, "hello_lines": marked_lines(out, "MARK_HELLO="), "rc": rc})

    rc_w, out_w, _ = pnpm(ws, ["-w", "run", "hello"])
    rc_r, out_r, _ = pnpm(ws, ["-r", "--workspace-concurrency=1", "run", "hello"])
    rc_rw, out_rw, _ = pnpm(ws, ["-r", "--include-workspace-root", "--workspace-concurrency=1", "run", "hello"])
    emit("4_recursive_root_scope_and_topo_order", {
        "workspace_root_-w": marked_lines(out_w, "MARK_HELLO="),
        "-r_default_hello_order": marked_lines(out_r, "MARK_HELLO="),
        "-r_default_scope_line": [l for l in out_r.splitlines() if l.startswith("Scope:")],
        "-r_with_root_hello_order": marked_lines(out_rw, "MARK_HELLO="),
        "all_rc": [rc_w, rc_r, rc_rw],
    })
    assert marked_lines(out_r, "MARK_HELLO=") == ["MARK_HELLO=@scope/pkg-b", "MARK_HELLO=pkg-a"]

    # 5. 缺失脚本的三种形态与 --if-present 位置
    rc_r_only, out_r_only, _ = pnpm(ws, ["-r", "--workspace-concurrency=1", "run", "only-a"])
    rc_f_noif, _, err_f_noif = pnpm(ws, ["--filter", "./packages/b", "run", "only-a"])
    rc_f_if_before, out_f_if_before, _ = pnpm(ws, ["--filter", "./packages/b", "--if-present", "run", "only-a"])
    rc_f_if_after, _, err_f_if_after = pnpm(ws, ["--filter", "./packages/b", "run", "only-a", "--if-present"])
    rc_nr_no, _, err_nr_no = pnpm(ws / "packages/b", ["run", "nonexistent"])
    rc_nr_if, out_nr_if, err_nr_if = pnpm(ws / "packages/b", ["--if-present", "run", "nonexistent"])
    emit("5_missing_script_behaviors", {
        "-r_partial_missing_no_if_present": {"rc": rc_r_only, "only_a_lines": marked_lines(out_r_only, "MARK_ONLY_A=")},
        "filter_pkg_b_no_if": {"rc": rc_f_noif, "err_code": "ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT" if "ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT" in err_f_noif else None},
        "if_present_before_run": {"rc": rc_f_if_before, "stdout_empty": out_f_if_before == ""},
        "if_present_after_script": {"rc": rc_f_if_after, "err_code_recursive": "ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT" in err_f_if_after},
        "non_recursive_missing": {"rc": rc_nr_no, "err_code": "ERR_PNPM_NO_SCRIPT" if "ERR_PNPM_NO_SCRIPT" in err_nr_no else None},
        "non_recursive_if_present": {"rc": rc_nr_if, "stdout_and_stderr_empty": out_nr_if == "" and err_nr_if == ""},
    })
    assert (rc_f_noif, rc_f_if_before, rc_f_if_after) == (1, 0, 1)

    # 6. 退出码：非递归原样传递 vs --filter / -r 递归压成 1
    rc_root_fail, _, err_root_fail = pnpm(ws, ["run", "fail"])
    rc_filter_fail, _, err_filter_fail = pnpm(ws, ["--filter", "pkg-a", "run", "fail"])
    emit("6_exit_code_propagation", {
        "root_run_fail_exit_3_top_rc": rc_root_fail,
        "root_stderr_has_exit_3": "exit code 3." in err_root_fail,
        "filter_pkg_a_fail_exit_7_top_rc": rc_filter_fail,
        "filter_stderr_has_inner_7": "exit code 7." in err_filter_fail,
        "filter_stderr_error_code": "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL" if "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL" in err_filter_fail else None,
    })
    assert rc_root_fail == 3 and rc_filter_fail == 1

    # 7. 独立失败包 bail vs --no-bail；拓扑依赖失败时 --no-bail 也跳过依赖方
    ws_flat = td_p / "ws_flat"
    rc_bail, out_bail, err_bail = pnpm(ws_flat, ["-r", "--workspace-concurrency=1", "run", "fail"])
    rc_nb, out_nb, err_nb = pnpm(ws_flat, ["-r", "--no-bail", "--workspace-concurrency=1", "run", "fail"])
    rc_dep_nb, _, err_dep_nb = pnpm(ws, ["-r", "--no-bail", "--workspace-concurrency=1", "run", "fail"])
    emit("7_bail_and_no_bail", {
        "independent_default_bail": {
            "top_rc": rc_bail,
            "fail_lines": marked_lines(err_bail, "MARK_FAIL="),
            "error_code": "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL" if "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL" in err_bail else None,
        },
        "independent_no_bail": {
            "top_rc": rc_nb,
            "fail_lines": marked_lines(err_nb, "MARK_FAIL="),
            "error_code": "ERR_PNPM_RECURSIVE_FAIL" if "ERR_PNPM_RECURSIVE_FAIL" in err_nb else None,
            "says_2_packages": "failed in 2 packages" in err_nb,
        },
        "topo_dependent_a_still_skipped_with_no_bail": {
            "top_rc": rc_dep_nb,
            "fail_lines": marked_lines(err_dep_nb, "MARK_FAIL="),
            "says_1_package": "failed in 1 packages" in err_dep_nb,
        },
    })
    assert marked_lines(err_bail, "MARK_FAIL=") == ["MARK_FAIL=pkg-a"]
    assert marked_lines(err_nb, "MARK_FAIL=") == ["MARK_FAIL=pkg-a", "MARK_FAIL=pkg-b"]
    assert marked_lines(err_dep_nb, "MARK_FAIL=") == ["MARK_FAIL=@scope/pkg-b"]

print("ALL_ASSERTIONS_PASSED")
```


全部断言通过后最后一行固定输出：

```text
ALL_ASSERTIONS_PASSED
```


## 注意事项

- **传参给脚本时不要习惯性加 `--`**：pnpm 12.21.0 会把 `--` 原样传给子脚本（例如 `node ... -- --flag`），而 npm 11 会剥掉第一个 `--`。给脚本传 `--flag` 直接写在脚本名后就行；若子脚本内部还要调下一层命令，额外参数怎么传由子脚本自己决定。
- **pnpm 自身开关一律放在 `run` 或脚本名之前**：`--filter`、`--if-present`、`--no-bail`、`--fail-if-no-match`、`--workspace-concurrency` 放到脚本名后要么被当脚本参数传下去，要么直接失效，导致该跳过的没跳过、该失败的返回 0。
- **不要在 shell 里用具体非零退出码判断 filtered/recursive 失败原因**：`pnpm run` 非递归保留退出码，但 `--filter` 和 `-r` 都收敛成退出码 1，具体内层退出码只在 stderr 的 `[ELIFECYCLE] Command failed with exit code ...` 文本里。
- **注意过滤器写法与默认不含根包**：大型 monorepo 里短包名容易写重，重要流水线建议写全名（如 `@scope/pkg-b`）或精确相对路径（如 `./packages/b`）来定位包；同时记住 `pnpm -r run` 默认不含根包，需要跑根脚本时显式加 `-w` 或 `--include-workspace-root`。
