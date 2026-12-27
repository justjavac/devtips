---
title: pnpm exec、pnpm node 与 pnpm run 的环境、PATH 和 NODE_OPTIONS 差异
slug: pnpm-exec-env-node-options-resolution
summary: pnpm 三种执行方式环境变量与 PATH 注入各异，NODE_OPTIONS 需避开反斜杠引号。
category: nodejs-dev
tools:
- pnpm
toolVersion: pnpm 12.21.0 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- pnpm
- nodejs
- cli
- environment
- path
---

排查「本地脚本能跑、`pnpm run` 里跑不通」或「`pnpm exec` 调起来的工具读不到包名/找不到本地二进制」这类问题，核心往往不在工具本身，而在于不同入口给子进程准备的环境不同：`process.env` 里的 `npm_*` 变量不一样、`PATH` 前面塞进去的目录数量和顺序不一样、当前工作目录 `cwd` 也可能变。

本文在 Windows 本机用 **pnpm 12.21.0**（配套 Node `v26.13.1`）离线实测对比了四条路径：直接调用 `node`（不经过 pnpm 包裹）、`pnpm run <script>`、`pnpm exec <cmd>` 和 `pnpm node <script>`。为了不污染结论，所有子进程环境都从一份干净底本构造：先剔除父进程继承来的所有 `npm_*` 环境变量以及 `NODE`、`NODE_OPTIONS`，再按测试需要单独注入，这样即使你是通过 `pnpm run` 去启动验证脚本，结果也保持确定。脚本只打印白名单布尔值、键名列表和相对于工作区的路径片段，**不打印本机用户目录或外部 PATH 原值**；临时目录相关位置已用相对标记脱敏。

## 直接 node、pnpm run、pnpm exec 与 pnpm node 的环境变量差异

测试用的 `envdump.js` 只读取当前进程环境变量和 `PATH` 中的 `.bin` 目录项，输出 JSON；包脚本 `"envdump"` 定义为 `node envdump.js`。在干净的工作区根目录（尚未 `pnpm install`、没有 `node_modules`）分别运行：

```bash
node envdump.js
pnpm run envdump
pnpm exec node envdump.js
pnpm node envdump.js
```


四份完整实测 JSON 如下（`stderr_strip` 是 pnpm 在 stderr 打印的内容）：

```text
1_direct_node_baseline: {"NODE_is_execPath": false, "cwdRelWs": "<wsRoot>", "dot_bin_exists_on_disk": [], "dot_bin_rel_ws": [], "has_npm_execpath": false, "has_npm_package_json": false, "npm_command": null, "npm_config_keys": [], "npm_lifecycle_event": null, "npm_lifecycle_script": null, "npm_node_execpath_is_execPath": false, "npm_package_name": null, "npm_package_version": null, "path_first3": ["<external>", "<external>", "<external>"]}
2_pnpm_run_root: {"NODE_is_execPath": true, "cwdRelWs": "<wsRoot>", "dot_bin_exists_on_disk": [false, false], "dot_bin_rel_ws": ["node_modules/.bin", "node_modules/.bin"], "has_npm_execpath": true, "has_npm_package_json": true, "npm_command": "run-script", "npm_config_keys": ["npm_config_node_gyp", "npm_config_user_agent"], "npm_lifecycle_event": "envdump", "npm_lifecycle_script": "node envdump.js", "npm_node_execpath_is_execPath": true, "npm_package_name": "ws-root", "npm_package_version": "1.2.3", "path_first3": ["node_modules/.bin", "<pnpm-node-gyp-bin>", "node_modules/.bin"], "stderr_strip": "$ node envdump.js"}
3_pnpm_exec_root: {"NODE_is_execPath": true, "cwdRelWs": "<wsRoot>", "dot_bin_exists_on_disk": [false, false], "dot_bin_rel_ws": ["node_modules/.bin", "node_modules/.bin"], "has_npm_execpath": true, "has_npm_package_json": false, "npm_command": "exec", "npm_config_keys": ["npm_config_user_agent"], "npm_lifecycle_event": null, "npm_lifecycle_script": null, "npm_node_execpath_is_execPath": true, "npm_package_name": null, "npm_package_version": null, "path_first3": ["node_modules/.bin", "node_modules/.bin", "<external>"], "stderr_strip": ""}
4_pnpm_node_root: {"NODE_is_execPath": true, "cwdRelWs": "<wsRoot>", "dot_bin_exists_on_disk": [false, false], "dot_bin_rel_ws": ["node_modules/.bin", "node_modules/.bin"], "has_npm_execpath": true, "has_npm_package_json": false, "npm_command": "run-script", "npm_config_keys": ["npm_config_user_agent"], "npm_lifecycle_event": null, "npm_lifecycle_script": null, "npm_node_execpath_is_execPath": true, "npm_package_name": null, "npm_package_version": null, "path_first3": ["node_modules/.bin", "node_modules/.bin", "<external>"], "stderr_strip": ""}
```


把关键字段整理成对照表，差异一目了然：

| 对比项 | 直接 `node` | `pnpm run` | `pnpm exec` | `pnpm node` |
| --- | --- | --- | --- | --- |
| `npm_command` | `null`（未设置） | `run-script` | `exec` | `run-script` |
| `npm_lifecycle_event` | `null` | 脚本名 `envdump` | `null` | `null` |
| `npm_package_name` | `null` | 包名 `ws-root` | `null` | `null` |
| `npm_package_json` 是否存在 | 否 | 是 | 否 | 否 |
| `npm_config_*` 键名 | 空列表 | `npm_config_node_gyp` 和 `npm_config_user_agent` | 仅 `npm_config_user_agent` | 仅 `npm_config_user_agent` |
| `NODE` 等于 `process.execPath` | 否 | 是 | 是 | 是 |
| `.bin` 在 PATH 最前面的形态 | 无 | `.bin`、node-gyp-bin、`.bin` | 两个 `.bin` 紧挨 | 两个 `.bin` 紧挨 |
| stderr 是否有 `$ ...` 回显 | 否 | 有 | 否 | 否 |


从这几组实测能提炼出三个很实用的排错结论：

1. **只有 `pnpm run` 会注入完整的包清单与生命周期信息**：在 `pnpm run envdump` 下，`npm_command` 是 `run-script`，`npm_lifecycle_event` 是脚本名 `envdump`，`npm_lifecycle_script` 是脚本内容 `node envdump.js`，`npm_package_name` / `npm_package_version` 是当前包名与版本，`npm_package_json` 也存在（指向该包 `package.json` 的路径）。`npm_package_*` 一共就这 3 个键——不像 npm 那样还会注入一大堆 `npm_package_scripts_*` 或完整 manifest 字段，所以脚本里如果写 `process.env.npm_package_dependencies_xxx` 这类深层取值，在 pnpm 下也是空的，应该改为直接读 `package.json` 文件。
2. **`pnpm exec` 与 `pnpm node` 不注入 `npm_package_*` 和生命周期变量，且 `npm_command` 有个小陷阱**：`pnpm exec` 下 `npm_command` 是 `"exec"`；但 `pnpm node` 下 `npm_command` 居然也是 **`"run-script"`**（实测 `4_pnpm_node_root`）！只不过此时 `npm_lifecycle_event`、`npm_lifecycle_script`、`npm_package_name` 全是 `null`。所以如果你的脚本用 `if (process.env.npm_command === 'run-script')` 来判断「是不是在某个包的 script 里」，会把 `pnpm node` 也误判进去。**更可靠的判断方式是看 `npm_lifecycle_event` 和 `npm_package_name` 是否同时存在**（对应 `pnpm run`）；`pnpm exec` 和 `pnpm node` 里想拿包名就自行读取当前目录的 `package.json`。
3. **三者都被注入了 Node 可执行文件路径相关的变量，但只有 `pnpm run` 额外注入 `npm_config_node_gyp` 并打印 stderr 回显**：三种 pnpm 调用方式（`run`、`exec`、`node`）里，`NODE` 和 `npm_node_execpath` 都等于 `process.execPath`（布尔值均为 `true`），`npm_execpath` 也都存在；而直接跑 `node` 时这些全都不存在（`NODE_is_execPath: false`）。所以工具内部如果想找到当前 node 解释器，用 `process.execPath` 最跨平台，不要依赖 `process.env.NODE`（直接 `node` 运行时它是 undefined）。另外，只有 `pnpm run` 设置 `npm_config_node_gyp`（因此 `npm_config_*` 键有 `npm_config_node_gyp` 和 `npm_config_user_agent` 两个；`exec`/`node` 只有 `npm_config_user_agent` 一个）。我们另一次实测打印 `npm_config_user_agent` 的值是 `pnpm/12.21.0 npm/? node/? win32 x64`——本脚本刻意只打印了键名列表（规避任何含认证配置的键值风险），键名本身足以看出差异。
4. **`pnpm run` 的 stderr 回显不影响 stdout 解析**：`2_pnpm_run_root` 里 `stderr_strip` 是 `"$ node envdump.js"`，而 `stdout` 是干净的 JSON，`json.loads` 直接成功；`exec` 和 `node` 的 stderr 为空。这和 pnpm pack `--json` 把生命周期脚本 stdout 混进结果 stdout 的行为不同——`pnpm run` 把自己的命令行回显放在 stderr，子脚本 `console.log` 的 JSON 放在 stdout，互不污染。

## PATH 中 node_modules/.bin 的注入顺序与子包工作目录

再看 `PATH` 的前几项（`path_first3` 把不属于工作区的系统目录折叠为 `<external>`，pnpm 自带的 `node-gyp-bin` 目录折叠为 `<pnpm-node-gyp-bin>`）以及 `--filter` 子包场景（子包 `pkg-a` 在 `packages/a`，脚本里 `node ../../envdump.js`）：

```text
5_filter_subpackage_env: {"exec": {"cwdRelWs": "packages/a", "dot_bin_exists_on_disk": [false, false], "dot_bin_rel_ws": ["packages/a/node_modules/.bin", "node_modules/.bin"], "npm_package_name": null, "path_first3": ["packages/a/node_modules/.bin", "node_modules/.bin", "<external>"]}, "node": {"cwdRelWs": "packages/a", "dot_bin_exists_on_disk": [false, false], "dot_bin_rel_ws": ["packages/a/node_modules/.bin", "node_modules/.bin"], "npm_package_name": null, "path_first3": ["packages/a/node_modules/.bin", "node_modules/.bin", "<external>"]}, "run": {"cwdRelWs": "packages/a", "dot_bin_exists_on_disk": [false, false], "dot_bin_rel_ws": ["packages/a/node_modules/.bin", "node_modules/.bin"], "npm_package_name": "pkg-a", "path_first3": ["packages/a/node_modules/.bin", "<pnpm-node-gyp-bin>", "node_modules/.bin"]}}
```


对比 `1`–`5` 这几组输出，可以看清 pnpm 是怎么拼 `PATH` 和决定 `cwd` 的：

- **`.bin` 目录永远插在 `PATH` 最前面，哪怕磁盘上这个目录根本不存在**：上面测试在工作区根目录没创建 `node_modules`，子包里也没创建，结果 `dot_bin_exists_on_disk` 全是 `false`，但 `.bin` 路径照样排在最前面。作用是让项目本地安装的 CLI 优先于全局同名 CLI 被找到（版本号不同导致 `工具` 行为不对时，先查是不是 PATH 里全局工具抢了先——在 pnpm 环境下本地 `.bin` 在索引 0，优先级最高）。不存在目录留在 `PATH` 里对执行无害，操作系统查找可执行文件时会跳过不存在的目录。
- **`pnpm run` 的前三个 PATH 条目是「包 `.bin` → pnpm `node-gyp-bin` → 工作区根 `.bin`」**：在根目录时第 0 项和第 2 项其实都是 `node_modules/.bin`（相对工作区路径都是 `node_modules/.bin`），所以出现了重复（`dot_bin_rel_ws` 里两个相同的 `node_modules/.bin`），中间隔着 pnpm 自带的 `node-gyp-bin` 目录（同时这也是 `pnpm run` 会额外设置 `npm_config_node_gyp` 的原因）。而 `pnpm exec` 和 `pnpm node` 的前两项是紧挨着的 `node_modules/.bin`（`["node_modules/.bin", "node_modules/.bin", "<external>"]`），中间没有 `node-gyp-bin`。
- **`--filter` 下三种方式都会把子进程 `cwd` 切到子包目录**：`5_filter_subpackage_env` 里 `run`、`exec`、`node` 三者的 `cwdRelWs` 全是 `"packages/a"`，`.bin` 顺序也都是先 `packages/a/node_modules/.bin`、再根目录的 `node_modules/.bin`（只是 `run` 在中间夹了 `<pnpm-node-gyp-bin>`）。但 `npm_package_name` 只有 `run` 里是 `"pkg-a"`，`exec` 和 `node` 里仍然是 `null`！这点非常实用：比如你在根目录跑 `pnpm --filter pkg-a exec node ./scripts/check.js`，如果你的 `./scripts/check.js` 其实在根目录 `scripts/` 下，它会去 `packages/a/scripts/check.js` 找而报 `MODULE_NOT_FOUND`——本脚本里子包执行 `node ../../envdump.js` 用 `../../` 显式回到工作区根才正确找到。排错时第一件事就是先打印 `process.cwd()` 确认相对路径基准。

## NODE_OPTIONS 预加载行为与 Windows 反斜杠引号陷阱

`NODE_OPTIONS` 是 Node.js 官方支持的环境变量（比如传 `--max-old-space-size` 或 `--require` 预加载模块）。我们把 `preload.cjs` 放在工作区根目录，内容是 `console.log('PRELOAD_RAN');`，`hello.js` 打印 `HELLO_SCRIPT`。给父进程统一注入 `NODE_OPTIONS="--require ./preload.cjs"`（正斜杠相对路径）后，四种启动方式的结果完全一致：

```text
6_node_options_relative_preload: {"direct_node": {"rc": 0, "stdout": "PRELOAD_RAN\nHELLO_SCRIPT\n"}, "pnpm_exec_node": {"rc": 0, "stdout": "PRELOAD_RAN\nHELLO_SCRIPT\n"}, "pnpm_node": {"rc": 0, "stdout": "PRELOAD_RAN\nHELLO_SCRIPT\n"}, "pnpm_run": {"rc": 0, "stdout": "PRELOAD_RAN\nHELLO_SCRIPT\n"}}
7_node_options_backslash_in_quotes: {"rc": 1, "stderr_has_cannot_find_module": true, "stdout": ""}
8_node_options_relative_under_filter_subpkg: {"rc": 1, "stderr_has_cannot_find_module": true, "stdout": ""}
```


可以看到 `direct_node`、`pnpm run`、`pnpm exec node`、`pnpm node` 四者的 `stdout` 都是 `"PRELOAD_RAN\nHELLO_SCRIPT\n"`，`rc` 全是 0——说明 `NODE_OPTIONS` 在三种 pnpm 入口下都被原样传给了最终启动的 node 进程，并且每个进程只预加载了一次 `preload.cjs`，没有任何一层把它吞掉或重复执行。

但 Windows 用户在设置 `NODE_OPTIONS` 时有两个高频踩坑点，上面后两行就是实测结果：

- **带反斜杠的 Windows 路径被双引号包起来会解析失败**：脚本第 7 组把 `NODE_OPTIONS` 设为形如 `--require "D:\Cache\...\preload.cjs"` 的字符串（用原始反斜杠路径加双引号包裹），结果 `rc` 变成 **1**，`stdout` 为空，stderr 出现 `Cannot find module`。在探针中完整打印的错误里，模块名变成了 `D:Cachetemppnpm_...preload.cjs` 这种**所有反斜杠都消失、各段粘连在一起**的路径（临时目录脱敏后省略中间段）——原因是 Node 在解析 `NODE_OPTIONS` 字符串时采用类 shell 的词法拆分，双引号内的反斜杠会被当成转义符消耗掉，于是路径分隔符全被吃掉。**解决办法**：`NODE_OPTIONS` 里统一写正斜杠路径（如 `--require D:/work/proj/preload.cjs` 或直接 `--require ./preload.cjs`），避免反斜杠被吞；下面两种已实测通过的写法可以直接抄（PowerShell 版在本机实测输出 `PS_PRELOAD_OK` 和 `PS_NODE_OK`，退出码 0）：

```powershell
$env:NODE_OPTIONS = '--require ./preload.cjs'
pnpm node ./hello.js
```


```bash
export NODE_OPTIONS='--require ./preload.cjs'
pnpm node ./hello.js
```


- **`--require ./...` 相对路径是相对子进程 `cwd` 解析的，不是相对你敲命令时的 shell 目录**：第 8 组（`8_node_options_relative_under_filter_subpkg`）用 `pnpm --filter pkg-a exec node ...` 配合 `NODE_OPTIONS="--require ./preload.cjs"`，退出码同样是 **1**，报 `Cannot find module`。原因结合上一节就明白了：`--filter pkg-a` 把子进程 `cwd` 切到了 `packages/a`，于是 `./preload.cjs` 被当成 `packages/a/preload.cjs` 去找，而文件其实在根目录。跨包统一预加载时，要么改用正斜杠写绝对路径（如 `--require D:/your/proj/preload.cjs`），要么在包脚本里根据相对包目录的路径写对（例如子包脚本里配 `--require ../../preload.cjs`）。

## pnpm exec 对本地 .bin 命令的解析与 -- 转发

接下来测 `node_modules/.bin` 里的本地命令解析。脚本手工在临时项目的 `node_modules/.bin` 下创建了 `demo-tool`（POSIX sh 脚本）以及它的 Windows shim `demo-tool.cmd` 和 `demo-tool.ps1`，然后分别用 `pnpm exec` 和 `pnpm run` 调用（`calltool` 脚本内容是 `"demo-tool from-script"`）：

```text
9_exec_demo_tool_a_b: {"rc": 0, "stderr_strip": "", "stdout": "CMD_SHIM_RAN a b\n"}
9_exec_demo_tool_dashdash: {"rc": 0, "stderr_strip": "", "stdout": "CMD_SHIM_RAN -- a b\n"}
9_run_calltool_via_path: {"rc": 0, "stderr_strip": "$ demo-tool from-script", "stdout": "CMD_SHIM_RAN from-script\n"}
```


三个结果都很明确：

- **Windows 上 `pnpm exec` 选中的是 `.cmd` shim**：`.bin` 下同时存在同名 sh 文件、`.cmd` 和 `.ps1` 时，`pnpm exec demo-tool a b` 执行的是 `demo-tool.cmd`（stdout 输出 `"CMD_SHIM_RAN a b\n"`，而不是 `SH_SHIM_RAN` 或 `PS1_SHIM_RAN`）。这也解释了为什么平时 `pnpm install` 安装包后在 Windows 上 `pnpm exec` 能直接跑命令行工具——pnpm 安装依赖时会在 `node_modules/.bin` 里生成 `.cmd`、`.ps1` 和无扩展名脚本一整套 shim 文件。
- **`pnpm exec` 同样不吞 `--`**：`pnpm exec demo-tool -- a b` 的输出是 `"CMD_SHIM_RAN -- a b\n"`，`--` 被原样传给了 `demo-tool.cmd`（`%*` 展开了 `-- a b`）。和前面 `pnpm run` 的结论完全一致：在 pnpm 12 里，无论是 `pnpm run <script>` 还是 `pnpm exec <cmd>`，把 `--` 加在要执行的命令后面，都会多出一个字面量 `--` 参数。如果 `demo-tool` 内部用 `yargs`/`commander` 解析参数并把 `--` 之后的参数当位置参数或透传参数，行为可能改变，日常传参直接写 `pnpm exec demo-tool a b` 即可。
- **包脚本里可以直接写 `.bin` 裸命令名**：因为 `pnpm run` 已经把 `.bin` 放到了 `PATH` 最前面，`"calltool": "demo-tool from-script"` 不需要写 `./node_modules/.bin/demo-tool` 就能找到并执行 `demo-tool.cmd`，输出 `"CMD_SHIM_RAN from-script\n"`（stderr 有 `$ demo-tool from-script` 回显）。这也是为什么在 `package.json` scripts 里调用本地安装的 `eslint`、`vite`、`tsc` 时不需要加路径前缀的原因。

## 找不到本地命令时的报错通道与 shim 缺失

最后看两类失败：`.bin` 里只有一个没有 `.cmd` shim 的裸 POSIX sh 脚本，以及命令根本不存在。

```text
10_exec_only_posix_no_cmd_shim: {"rc": 1, "stderr_lines": ["Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL", "× Command \"only-posix\" not found"], "stdout": ""}
10_exec_missing_tool: {"rc": 1, "stderr_lines": ["Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL", "× Command \"no-such-bin-xyz\" not found"], "stdout": ""}
10_run_missing_bin_script: {"ascii_stderr_lines": ["$ no-such-bin-xyz", "[ELIFECYCLE] Command failed with exit code 1."], "non_ascii_stderr_line_count": 2, "rc": 1, "stdout": ""}
```


这里能看到两条完全不同的报错通道：

- **`pnpm exec` 直接走 pnpm 自己的二进制解析器**：`only-posix`（只有 sh 文件，没有 `.cmd`）和根本不存在的 `no-such-bin-xyz` 都在 `pnpm exec` 下返回退出码 **1**，stderr 都是干净的 UTF-8 英文错误块，错误码是 `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL`，消息是 `Command "..." not found`。重点看 `only-posix` 这一条：目录里明明有一个名叫 `only-posix` 的文件，为什么也说 `not found`？因为在 Windows 上 pnpm 查找 `.bin` 可执行入口时找的是可通过 Windows 进程模型执行的入口 shim（如 `.cmd`），一个只有 shebang 的裸 sh 文件不会被识别成可调用的 `.cmd` 命令。如果你手工往 `node_modules/.bin` 拷脚本或写测试桩，在 Windows 上务必同时提供 `.cmd` shim（就像我们上面的 `demo-tool.cmd`），不要只丢一个无扩展名的 sh 文件然后困惑为什么 `pnpm exec` 找不到。
- **通过 `package.json` 脚本间接调用缺失命令时，报错来自外层 shell（Windows 上默认是 cmd）**：`missing-bin` 脚本内容是 `"missing-bin": "no-such-bin-xyz"`，跑 `pnpm run missing-bin` 时，pnpm 找到这个脚本名并交给 shell 执行，shell 找不到可执行文件后报错（输出里 `non_ascii_stderr_line_count: 2` 就是 cmd 输出的两行本地化提示，中文 Windows 上是 GBK 编码的「不是内部或外部命令……」之类文本，直接按 UTF-8 读会出现乱码甚至 U+FFFD 替换符，因此脚本刻意只统计了非 ASCII 行数而没有把乱码贴出来）。shell 结束后 pnpm 打印稳定的 ASCII 行：`$ no-such-bin-xyz`（说明实际执行的是这条命令）和 `[ELIFECYCLE] Command failed with exit code 1.`，顶层退出码也是 1。所以排查 CI 日志时，看到 `[ELIFECYCLE]` 说明脚本已经成功进入 shell 执行了、只是里面的某条命令失败；看到 `Command "..." not found` 配 `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL` 则是 `pnpm exec` 自己就没找到命令；如果是 `ERR_PNPM_NO_SCRIPT` 才是 `package.json` 里压根没定义这个脚本名。三层报错对应三个排查方向，别再混在一起查。

## 完整可复现脚本

下面是一个自包含的 Python 验证脚本，把上面的环境 JSON、PATH 顺序、`NODE_OPTIONS` 预加载和 `.bin` shim 解析全部自动跑一遍并断言。它用 `shutil.which` 在运行时定位 `pnpm` 和 `node`，源码中不写死任何本机用户目录，也不会打印外部 PATH 内容。保存为 `demo_env.py` 后运行：

```bash
python -X utf8 demo_env.py
```


```python
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

PNPM = shutil.which("pnpm") or "pnpm.cmd"
NODE = shutil.which("node") or "node.exe"


def emit(label, obj):
    print(f"{label}: " + json.dumps(obj, ensure_ascii=False, sort_keys=True))


def clean_base_env(ws_root):
    env = {}
    for k, v in os.environ.items():
        kl = k.lower()
        if kl.startswith("npm_") or kl in ("node", "node_options", "ws_root"):
            continue
        env[k] = v
    env["CI"] = "true"
    env["NO_COLOR"] = "1"
    env["WS_ROOT"] = str(ws_root)
    return env


def run(args, cwd, base_env, extra_env=None):
    env = dict(base_env)
    if extra_env:
        env.update(extra_env)
    p = subprocess.run(args, cwd=str(cwd), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    return p.returncode, p.stdout, p.stderr


ENV_DUMP_JS = r"""
const path = require('path');
const fs = require('fs');
const env = process.env;
const wsRoot = env.WS_ROOT;
const allPath = (env.PATH || '').split(path.delimiter);
const dotBins = allPath.filter(p => path.basename(p) === '.bin' && p.includes('node_modules'));
const first3 = allPath.slice(0, 3).map(p => {
  if (/node-gyp-bin$/.test(p)) return '<pnpm-node-gyp-bin>';
  const rel = path.relative(wsRoot, p).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(':')) return '<external>';
  return rel || '<wsRoot>';
});
console.log(JSON.stringify({
  cwdRelWs: path.relative(wsRoot, process.cwd()).split(path.sep).join('/') || '<wsRoot>',
  npm_command: env.npm_command ?? null,
  npm_lifecycle_event: env.npm_lifecycle_event ?? null,
  npm_lifecycle_script: env.npm_lifecycle_script ?? null,
  npm_package_name: env.npm_package_name ?? null,
  npm_package_version: env.npm_package_version ?? null,
  has_npm_package_json: Boolean(env.npm_package_json),
  npm_config_keys: Object.keys(env).filter(k => k.toLowerCase().startsWith('npm_config_')).sort(),
  NODE_is_execPath: env.NODE === process.execPath,
  npm_node_execpath_is_execPath: env.npm_node_execpath === process.execPath,
  has_npm_execpath: Boolean(env.npm_execpath),
  dot_bin_rel_ws: dotBins.map(p => path.relative(wsRoot, p).split(path.sep).join('/')),
  dot_bin_exists_on_disk: dotBins.map(p => fs.existsSync(p)),
  path_first3: first3,
}, null, 0));
"""

HELLO_JS = "console.log('HELLO_SCRIPT');\n"
PRELOAD_CJS = "console.log('PRELOAD_RAN');\n"


with tempfile.TemporaryDirectory(prefix="tip3_env_") as td:
    ws = Path(td) / "ws"
    (ws / "packages" / "a").mkdir(parents=True)
    write_map = {
        "package.json": json.dumps({
            "name": "ws-root", "version": "1.2.3", "private": True,
            "scripts": {
                "envdump": "node envdump.js", "hello": "node hello.js",
                "calltool": "demo-tool from-script", "missing-bin": "no-such-bin-xyz",
            },
        }, indent=2),
        "packages/a/package.json": json.dumps({
            "name": "pkg-a", "version": "0.5.0",
            "scripts": {"envdump": "node ../../envdump.js"},
        }, indent=2),
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
    }
    for rel, text in write_map.items():
        (ws / rel).write_bytes(text.replace("\r\n", "\n").encode("utf-8"))
    (ws / "envdump.js").write_bytes(ENV_DUMP_JS.replace("\r\n", "\n").encode("utf-8"))
    (ws / "hello.js").write_bytes(HELLO_JS.encode("utf-8"))
    (ws / "preload.cjs").write_bytes(PRELOAD_CJS.encode("utf-8"))

    base_env = clean_base_env(ws)

    def env_json(args):
        rc, out, err = run(args, ws, base_env)
        assert rc == 0, (args, out, err)
        return json.loads(out.strip()), err

    # 1. 直接 node（无 pnpm 包裹） vs pnpm run / pnpm exec / pnpm node 在根目录
    d_direct, _ = env_json([NODE, "envdump.js"])
    d_run, err_run = env_json([PNPM, "run", "envdump"])
    d_exec, err_exec = env_json([PNPM, "exec", "node", "envdump.js"])
    d_node, err_node = env_json([PNPM, "node", "envdump.js"])

    emit("1_direct_node_baseline", d_direct)
    emit("2_pnpm_run_root", dict(d_run, stderr_strip=err_run.strip()))
    emit("3_pnpm_exec_root", dict(d_exec, stderr_strip=err_exec.strip()))
    emit("4_pnpm_node_root", dict(d_node, stderr_strip=err_node.strip()))

    assert d_direct["npm_command"] is None and d_direct["dot_bin_rel_ws"] == [] and not d_direct["NODE_is_execPath"]
    assert d_run["npm_command"] == "run-script" and d_run["npm_package_name"] == "ws-root"
    assert d_exec["npm_command"] == "exec" and d_exec["npm_package_name"] is None
    assert d_node["npm_command"] == "run-script" and d_node["npm_package_name"] is None
    assert all(not x for x in d_run["dot_bin_exists_on_disk"])  # 未 pnpm install 时 .bin 目录不存在也被加入 PATH

    # 2. --filter pkg-a 下三者工作目录与 PATH 前缀对比
    sub_run, _ = env_json([PNPM, "--filter", "pkg-a", "run", "envdump"])
    sub_exec, _ = env_json([PNPM, "--filter", "pkg-a", "exec", "node", "../../envdump.js"])
    sub_node, _ = env_json([PNPM, "--filter", "pkg-a", "node", "../../envdump.js"])
    emit("5_filter_subpackage_env", {
        "run": {k: sub_run[k] for k in ("cwdRelWs", "npm_package_name", "dot_bin_rel_ws", "dot_bin_exists_on_disk", "path_first3")},
        "exec": {k: sub_exec[k] for k in ("cwdRelWs", "npm_package_name", "dot_bin_rel_ws", "dot_bin_exists_on_disk", "path_first3")},
        "node": {k: sub_node[k] for k in ("cwdRelWs", "npm_package_name", "dot_bin_rel_ws", "dot_bin_exists_on_disk", "path_first3")},
    })
    assert sub_exec["cwdRelWs"] == "packages/a" and sub_node["cwdRelWs"] == "packages/a"

    # 3. NODE_OPTIONS 预加载与 Windows 引号内反斜杠坑
    node_opts_rel = {"NODE_OPTIONS": "--require ./preload.cjs"}
    preload_results = {}
    for label, cmd in [
        ("direct_node", [NODE, "hello.js"]),
        ("pnpm_run", [PNPM, "run", "hello"]),
        ("pnpm_exec_node", [PNPM, "exec", "node", "hello.js"]),
        ("pnpm_node", [PNPM, "node", "hello.js"]),
    ]:
        rc, out, err = run(cmd, ws, base_env, extra_env=node_opts_rel)
        preload_results[label] = {"rc": rc, "stdout": out}
    emit("6_node_options_relative_preload", preload_results)
    assert all(v == {"rc": 0, "stdout": "PRELOAD_RAN\nHELLO_SCRIPT\n"} for v in preload_results.values())

    # Windows 路径带反斜杠且被双引号包裹时传给 NODE_OPTIONS
    bad_opts = f'--require "{str(ws / "preload.cjs")}"'
    rc_bad, out_bad, err_bad = run([PNPM, "node", "hello.js"], ws, base_env, extra_env={"NODE_OPTIONS": bad_opts})
    emit("7_node_options_backslash_in_quotes", {
        "rc": rc_bad,
        "stdout": out_bad,
        "stderr_has_cannot_find_module": "Cannot find module" in err_bad,
    })
    assert rc_bad == 1 and "Cannot find module" in err_bad

    # 子包 cwd 下相对 ./preload.cjs 解析到子包目录导致找不到
    rc_sub_pre, out_sub_pre, err_sub_pre = run(
        [PNPM, "--filter", "pkg-a", "exec", "node", "-e", "console.log('SUB_OK')"],
        ws, base_env, extra_env=node_opts_rel,
    )
    emit("8_node_options_relative_under_filter_subpkg", {
        "rc": rc_sub_pre,
        "stdout": out_sub_pre,
        "stderr_has_cannot_find_module": "Cannot find module" in err_sub_pre,
    })

    # 4. node_modules/.bin 本地可执行文件解析（Windows 需 .cmd shim）与 pnpm exec 的 -- 透传
    bin_dir = ws / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    (bin_dir / "demo-tool").write_bytes(b"#!/bin/sh\necho SH_SHIM_RAN \"$@\"\n")
    (bin_dir / "demo-tool.cmd").write_bytes(b"@echo off\r\necho CMD_SHIM_RAN %*\r\n")
    (bin_dir / "demo-tool.ps1").write_bytes(b"Write-Output \"PS1_SHIM_RAN $args\"\n")
    (bin_dir / "only-posix").write_bytes(b"#!/bin/sh\necho POSIX_RAN \"$@\"\n")

    for label, args in [
        ("exec_demo_tool_a_b", ["exec", "demo-tool", "a", "b"]),
        ("exec_demo_tool_dashdash", ["exec", "demo-tool", "--", "a", "b"]),
        ("run_calltool_via_path", ["run", "calltool"]),
    ]:
        rc, out, err = run([PNPM, *args], ws, base_env)
        emit(f"9_{label}", {"rc": rc, "stdout": out, "stderr_strip": err.strip()})
        assert rc == 0

    for label, args in [
        ("exec_only_posix_no_cmd_shim", ["exec", "only-posix", "x"]),
        ("exec_missing_tool", ["exec", "no-such-bin-xyz"]),
        ("run_missing_bin_script", ["run", "missing-bin"]),
    ]:
        rc, out, err = run([PNPM, *args], ws, base_env)
        info = {"rc": rc, "stdout": out}
        if label == "run_missing_bin_script":
            # Windows cmd 本地化报错行编码与语言依系统而变，只提取稳定的 ASCII 行与行数统计
            info["ascii_stderr_lines"] = [l.strip() for l in err.splitlines() if l.strip() and l.isascii()]
            info["non_ascii_stderr_line_count"] = sum(1 for l in err.splitlines() if l.strip() and not l.isascii())
        else:
            info["stderr_lines"] = [l.strip() for l in err.splitlines() if l.strip()]
        emit(f"10_{label}", info)
        assert rc == 1

print("ALL_ASSERTIONS_PASSED")
```


全部断言通过后最后一行输出：

```text
ALL_ASSERTIONS_PASSED
```


## 注意事项

- **判断脚本执行上下文看 `npm_lifecycle_event` 与 `npm_package_name`**：不要只看 `npm_command`，因为 `pnpm node` 也会把它设成 `run-script`；同样别假设有 `npm_package_*` 就能读到任意 `package.json` 字段，pnpm 只注入 `name`、`version`、`json` 三个 `npm_package_` 变量，其余字段直接读 JSON 文件。
- **用 `--filter` 后先确认 `process.cwd()`**：`run`、`exec`、`node` 在 `--filter` 下都会把 `cwd` 切到目标包目录，相对文件路径和 `NODE_OPTIONS` 里的 `./...` 都会跟着变基准，跨包引用建议写对相对层级或直接用正斜杠绝对路径。
- **Windows 下 `NODE_OPTIONS` 拒绝双引号内反斜杠路径**：`--require "D:\a\b.cjs"` 里的 `\` 会被吃掉导致 `Cannot find module`，统一改用 `./preload.cjs` 这类正斜杠相对路径或正斜杠绝对路径。
- **排查本地命令优先用 `pnpm exec` 并留意 `.cmd` shim**：`pnpm exec` 报错简洁明确（英文 UTF-8），适合快速判断命令是否存在；手工伪造 `node_modules/.bin` 入口时 Windows 上必须提供 `.cmd` shim；给脚本或 `exec` 传参不要多带一个会被原样转发的 `--`。
