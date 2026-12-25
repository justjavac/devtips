---
title: Node.js process.argv 与 NODE_OPTIONS 实测：-e 参数索引偏移、execArgv 与标志继承坑
slug: node-argv-node-options
summary: 实测 Node 启动参数数组、execArgv 与 NODE_OPTIONS 环境变量。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-09'
publishedAt: '2026-12-09'
tags:
- nodejs
- cli
- dev-env
- troubleshooting
---

写 Node 命令行工具或包装器脚本时，经常要读用户传给脚本的参数（`process.argv`），有时也会用 `NODE_OPTIONS` 环境变量给 Node 进程统一注入运行参数。这两套机制在以下地方有非常容易踩的坑：

1. `process.argv` 的前两项随启动方式变化：
   - 运行 `node script.mjs alpha beta` 时，`argv[0]` 是 node 可执行文件路径、`argv[1]` 是脚本路径，**用户参数从下标 2 开始（`argv.slice(2)`）**；
   - 运行 `node -e "代码" alpha beta`（eval 模式）时，**`argv[1]` 直接就是第一个用户参数 `'alpha'`**（中间没有脚本文件路径占位）——`slice(1)` 才拿全用户参数，`slice(2)` 会把第一个用户参数 `'alpha'` 悄悄丢掉！
2. 传给 `node` 自身的标志（如 `--no-warnings`、`--max-old-space-size=128`）**不会出现在 `process.argv` 里**，而是收在 `process.execArgv` 数组里；脚本位置之后的同名参数则留在 `process.argv`。
3. `NODE_OPTIONS` 环境变量可以给每个新启动的 node 子进程注入 Node 运行参数（实测传 `--max-old-space-size=48` 对子进程 V8 堆上限的效果跟命令行直接加这个 flag 一模一样）——但它有黑名单限制（比如 `--eval` 不允许放进 `NODE_OPTIONS`）；而且通过 `NODE_OPTIONS` 注入的标志**不会出现在 `process.execArgv` 数组里**（进阶实测 `--no-warnings` 经 NODE_OPTIONS 注入后 `execArgv` 查找结果为 false）！
4. 给 `node -e` 脚本传以 `-` 开头的参数（如 `-x`）不加 `--` 分隔时会被 Node 当成自己的选项而拒绝报错。

下面全部在本机用真实子进程 `spawnSync` 实测。

## 操作与核心参数

process.argv、execArgv 与 NODE_OPTIONS 环境变量使用示例：

```javascript
import { spawnSync } from 'node:child_process';

// 1) 判断用户参数在 process.argv 里的起点：脚本文件模式从 index 2 起；node -e 模式从 index 1 起
//    判断方法：看是否 eval 模式（process.execArgv 包含 -e / --eval，或 process.argv[1] 是否等于脚本文件名）
//    更稳的做法：把参数放在 -- 后面并用 slice 找到分隔位置，或写独立脚本文件运行避免歧义

// 2) 标准脚本文件里取用户参数（推荐形式：node cli.js [args...]）
const userArgs = process.argv.slice(2);

// 3) 区分「传给 node 的 flags」和「传给脚本的 args」：
//    process.execArgv  只包含命令行上直接传给 node 可执行程序的 flags（如 ['--max-old-space-size=512']）
//    process.argv      包含 [nodeExe, scriptPath, ...脚本参数]，不含 node 自身 flags
console.log('node flags:', process.execArgv);
console.log('script args:', userArgs);

// 4) 子进程继承/追加 Node 运行参数的标准方式：设置子进程 env.NODE_OPTIONS
const child = spawnSync(process.execPath, ['app.js'], {
  env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=1024`.trim() },
  encoding: 'utf8'
});
//    注意：--eval/-e、--check 等属于不允许出现在 NODE_OPTIONS 里的标志，放进去会让子进程启动即报错退出非零！

// 5) 用 node -e 内联执行代码并给用户脚本传以 - 开头的参数时：加 -- 双横线终止 node 自身选项解析
//    node -e "console.log(process.argv.slice(1))" -- -x --foo
//    输出 TAIL 类似 ['-x', '--foo']，不加 -- 直接传 -x 会被 node 当成未知自身选项而退出非零
```

| 启动方式 / 属性 | 数组内容与规则 | 本机实测结果 |
|---|---|---|
| `node script.mjs alpha 'beta gamma'` 的 `process.argv` | `argv[0]` 等于 `process.execPath`，`argv[1]` 是脚本文件路径，`argv.slice(2)` 为用户参数数组 | 脚本模式下 `argv[0]` 等于 execPath 为 true，`argv[1]` 文件名匹配，`slice(2)` 精确等于 `['alpha', 'beta gamma']` |
| `node -e code alpha 'beta gamma'` 的 `process.argv` | eval 模式无脚本文件路径占位：`argv[1]` 直接是第一个用户参数 `'alpha'`，用户参数从 `slice(1)` 开始 | `argv[1]` 为 `'alpha'`（true）；`slice(1)` 精确等于两元素用户参数；而 `slice(2)` 只剩 `'beta gamma'`（丢掉首参数） |
| `process.execArgv` 与 `process.argv` 分工 | node 可执行程序自身的命令行 flags 从 `argv` 剥离收进 `execArgv`；脚本名之后同名的 flag 字符串属于脚本参数留在 `argv` | CLI 传 `--no-warnings --max-old-space-size=128` 时两个都在 `execArgv` 中且不在脚本用户参数里；脚本参数传 `--inspect` 时它出现在 `argv` 而非 `execArgv` |
| `NODE_OPTIONS` 环境变量 | 为新 node 进程注入运行参数；对内存上限等 flag 的效果与命令行直传一致；非法标志导致子进程非零退出 | `NODE_OPTIONS` 传 `--max-old-space-size=48` 时子进程堆上限数值与 CLI 直传该 flag 的子进程完全相等且不同于默认；传不存在 flag 时子进程非零退出 |
| 以 `-` 开头的 eval 参数与 `NODE_OPTIONS` 黑名单 | `node -e` 后的 `-x` 未加 `--` 会被 node 当自身选项拒绝；加 `--` 后 `-x` 传给脚本；`--eval` 禁止放进 `NODE_OPTIONS` 而 `--no-warnings` 允许 | 不加 `--` 传 `-x` 子进程非零退出；加 `--` 后 `['-x', '--foo']` 完整进脚本参数；`NODE_OPTIONS` 含 `--eval` 时子进程非零退出，含 `--no-warnings` 时退出码 0 |

## 基础实测：起真实子进程对比 script 模式与 eval 模式的 argv、execArgv 和 NODE_OPTIONS

脚本在临时目录写一个专门输出 JSON 的探针脚本（返回 `argv[0]` 是否等于 `process.execPath`、`argv[1]` 文件名、`slice(1)`、`slice(2)` 和 `execArgv` 数组），然后用 `spawnSync(process.execPath, ...)` 分别以 `node 脚本路径` 和 `node -e 内联代码` 两种模式传入同样的 `'alpha'` 与 `'beta gamma'` 参数运行，再测 node 自身 flags 分布、`NODE_OPTIONS` 对 V8 堆上限的影响与非法 `NODE_OPTIONS` 启动失败结果。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const probeFile = path.resolve('argv-probe.mjs');
const probeSrc = [
  "const out = {",
  "  argv0_is_exec: process.argv[0] === process.execPath,",
  "  argv1_base: process.argv[1] ? process.argv[1].split(/[\\\\/]/).pop() : null,",
  "  tail1: process.argv.slice(1),",
  "  tail2: process.argv.slice(2),",
  "  execArgv: process.execArgv",
  "};",
  "console.log(JSON.stringify(out));"
].join('\n');
fs.writeFileSync(probeFile, probeSrc, 'utf8');

// 1. node script.mjs arg1 arg2 -> user args at slice(2)
const rScript = spawnSync(process.execPath, [probeFile, 'alpha', 'beta gamma'], { encoding: 'utf8' });
assert.equal(rScript.status, 0, rScript.stderr);
const js = JSON.parse(rScript.stdout.trim());
console.log('script_argv0_equals_execpath=' + js.argv0_is_exec);
console.log('script_argv1_is_script_filename=' + (js.argv1_base === 'argv-probe.mjs'));
console.log('script_user_args_slice2_exact=' + (JSON.stringify(js.tail2) === JSON.stringify(['alpha', 'beta gamma'])));

// 2. node -e code arg1 arg2 -> NO script path in argv[1]; user args start at index 1!
const codeInline = probeSrc;
const rEval = spawnSync(process.execPath, ['-e', codeInline, 'alpha', 'beta gamma'], { encoding: 'utf8' });
assert.equal(rEval.status, 0, rEval.stderr);
const je = JSON.parse(rEval.stdout.trim());
console.log('eval_argv1_is_first_user_arg_alpha=' + (je.argv1_base === 'alpha'));
console.log('eval_user_args_slice1_exact=' + (JSON.stringify(je.tail1) === JSON.stringify(['alpha', 'beta gamma'])));
console.log('eval_naive_slice2_would_drop_first_arg=' + (JSON.stringify(je.tail2) === JSON.stringify(['beta gamma'])));

// 3. Node's own flags go into execArgv and NOT process.argv
const rFlags = spawnSync(process.execPath, ['--no-warnings', '--max-old-space-size=128', probeFile, 'foo'], { encoding: 'utf8' });
assert.equal(rFlags.status, 0, rFlags.stderr);
const jf = JSON.parse(rFlags.stdout.trim());
console.log('node_cli_flags_in_execArgv_not_argv=' + (
  jf.execArgv.includes('--no-warnings') &&
  jf.execArgv.includes('--max-old-space-size=128') &&
  !jf.tail2.includes('--no-warnings') &&
  jf.tail2[0] === 'foo'
));

// Script argument that happens to look like a Node flag after script name stays in argv, not execArgv
const rLook = spawnSync(process.execPath, [probeFile, '--inspect'], { encoding: 'utf8' });
const jl = JSON.parse(rLook.stdout.trim());
console.log('script_arg_named_like_node_flag_stays_in_argv=' + (jl.tail2.includes('--inspect') && !jl.execArgv.includes('--inspect')));

// 4. NODE_OPTIONS environment variable applies flags to child node process
const heapCode = "const v8 = require('node:v8'); console.log('LIMIT_MB=' + Math.round(v8.getHeapStatistics().heap_size_limit/1048576) + ' EXECARGV=' + JSON.stringify(process.execArgv));";
const rNoOpt = spawnSync(process.execPath, ['-e', heapCode], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
const rEnvOpt = spawnSync(process.execPath, ['-e', heapCode], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=48' } });
const rCliOpt = spawnSync(process.execPath, ['--max-old-space-size=48', '-e', heapCode], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
const limitEnv = (rEnvOpt.stdout.match(/LIMIT_MB=(\d+)/) || [])[1];
const limitCli = (rCliOpt.stdout.match(/LIMIT_MB=(\d+)/) || [])[1];
const limitBase = (rNoOpt.stdout.match(/LIMIT_MB=(\d+)/) || [])[1];
console.log('node_options_env_limit_matches_cli_flag=' + (limitEnv === limitCli && limitEnv !== limitBase && Number(limitEnv) > 0));

// Invalid NODE_OPTIONS option makes child exit non-zero
const rBad = spawnSync(process.execPath, ['-e', 'console.log(1)'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--definitely-bogus-node-flag-xyz' } });
console.log('invalid_NODE_OPTIONS_child_exit_nonzero=' + (rBad.status !== 0));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
script_argv0_equals_execpath=true
script_argv1_is_script_filename=true
script_user_args_slice2_exact=true
eval_argv1_is_first_user_arg_alpha=true
eval_user_args_slice1_exact=true
eval_naive_slice2_would_drop_first_arg=true
node_cli_flags_in_execArgv_not_argv=true
script_arg_named_like_node_flag_stays_in_argv=true
node_options_env_limit_matches_cli_flag=true
invalid_NODE_OPTIONS_child_exit_nonzero=true
```

![Node.js process.argv 与 NODE_OPTIONS 实测：-e 参数索引偏移、execArgv 与标志继承坑 终端实测输出截图](/images/node-argv-node-options-output.png)

第一组跑 `node argv-probe.mjs alpha 'beta gamma'`（脚本文件模式）：子进程报告 `process.argv[0]` 严格等于 `process.execPath`（node 可执行程序完整路径，`script_argv0_equals_execpath=true`），`process.argv[1]` 的文件名部分精确是探针脚本名 `argv-probe.mjs`（`script_argv1_is_script_filename=true`），而 `process.argv.slice(2)` 切片出来精确等于用户传入的两个参数数组 `['alpha', 'beta gamma']`（`script_user_args_slice2_exact=true`）。这就是我们平时写 `node xxx.js 参数...` 时习惯用 `process.argv.slice(2)` 的原因——前两个坑位被 node 自己和脚本路径占了。

第二组立刻颠覆固定 slice(2) 的习惯：用 `node -e 代码 alpha 'beta gamma'`（eval 模式）启动同样的探针代码时，子进程里 `process.argv[1]` 不再是任何脚本路径，而是**第一个用户参数 `'alpha'`**（`eval_argv1_is_first_user_arg_alpha=true`）！用户参数的完整切片是 `process.argv.slice(1)`，精确等于两元素数组（`eval_user_args_slice1_exact=true`）；如果你还按老习惯写 `process.argv.slice(2)`，拿到的切片只剩 `['beta gamma']`——第一个参数 `'alpha'` 被无声无息地扔掉了（`eval_naive_slice2_would_drop_first_arg=true`）！所以写「支持 `node script.js` 也支持 `node -e` 或直接嵌进引导代码运行」的通用参数解析器时，**不要硬编码死 slice(2)**：最简单稳妥的办法是把用户参数放在 `--` 分隔符之后，或者在独立脚本入口文件里解析参数（文件入口天然有脚本路径占位）。

第三组区分 `process.argv` 与 `process.execArgv`：启动命令行给 node 传 `--no-warnings` 和 `--max-old-space-size=128` 两个 node 自身运行标志，子进程检查这两个标志都在 `process.execArgv` 里、且都不在脚本的用户参数 `slice(2)` 里（同时第一个用户参数是 `'foo'`，联合判断 `node_cli_flags_in_execArgv_not_argv=true`）——Node 在启动时把自己要消化的 flags 从 argv 里摘出来放进了 `execArgv`。反过来，把标志放在脚本文件名**后面**传给脚本（`node argv-probe.mjs --inspect`）：`--inspect` 虽然名字跟 Node 调试参数一模一样，但因为位置在脚本路径之后，它作为普通脚本参数留在了 `process.argv` 里而**没有**进 `execArgv`（`script_arg_named_like_node_flag_stays_in_argv=true`）——所以调试启动加 `--inspect` 想给 node 生效必须写在脚本路径**前面**，写在脚本后面只是传给业务代码的普通字符串。

第四、五行测试 `NODE_OPTIONS` 环境变量：给子进程 env 设置 `NODE_OPTIONS` 为 `--max-old-space-size=48`，子进程内读取 V8 堆上限统计出来的 MB 数值，与直接在命令行加 `--max-old-space-size=48` 参数启动的子进程堆上限数值**完全相等**，且与空 `NODE_OPTIONS` 默认堆上限不同（联合布尔 `node_options_env_limit_matches_cli_flag=true`）——`NODE_OPTIONS` 确实是在 Node 启动解析选项时被当作额外命令行参数读进去的，对运行时参数（内存、警告开关等）同样生效。而给它传一个根本不存在的假 flag（`--definitely-bogus-node-flag-xyz`）时，Node 进程**连用户代码都没执行就在启动阶段报错退出非零**（`invalid_NODE_OPTIONS_child_exit_nonzero=true`）。这也是为什么 CI/容器镜像里乱配 `NODE_OPTIONS` 会让整批 node 进程集体起不来。

## 常见报错与排查对照

process.argv 与 NODE_OPTIONS 相关常见疑惑速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 同一段解析代码用 `node cli.js` 跑正常，换 `node -e "..."` 跑就少第一个参数 | `node -e` 没有脚本路径占 argv[1]，用户参数从 index 1 开始（实测 slice(2) 丢首参） | 统一用独立脚本文件入口（slice(2)）；若必须支持 eval 启动，检测 `process.execArgv` 是否含 `-e`/`--eval` 或显式用 `--` 分隔参数位置 |
| 给脚本传 `--inspect` 想让 node 开调试，结果程序没开调试端口 | `--inspect` 放在了脚本路径后面，被当成脚本业务参数传给 process.argv（实测 `execArgv` 里没有它） | Node 自身的 flags 放在脚本路径之前：`node --inspect app.js`；脚本自己的参数放在脚本路径之后 |
| 在父 Node 脚本里临时给 `process.env.NODE_OPTIONS` 赋值，发现当前进程内存/行为没变，子进程却变了 | `NODE_OPTIONS` 只在**新 Node 进程启动解析阶段**读取一次，运行中修改 env 不会改变当前已启动的 V8 参数（进阶实测当前堆不变、新子进程变化） | 需要当前进程就生效的启动参数必须在启动当前进程时通过 CLI flag 或外层 env 传好；运行中设 NODE_OPTIONS 只用于派生子进程 |
| 给所有 node 子进程配了统一的 `NODE_OPTIONS='--require ./hook.js'`，部分带特殊模式的调用报错 | `NODE_OPTIONS` 会传给你起的**每一个** Node 进程（包括工具链内部自己 spawn 的小 helper 子进程），且 `--eval` 等不允许的标志会被拒绝 | 在 NODE_OPTIONS 里只放官方允许的安全运行时 flag；业务专用预加载脚本确认所有子工具进程都能承受再全局配 |
| 子进程明明传了 `--max-old-space-size=8192` 到 `process.argv`，以为 `execArgv` 应该包含它 | 放在脚本路径后的参数属于应用参数留在 `process.argv`，不是 node 自身 flag（`execArgv` 不含） | 调整 V8 堆上限用 `node --max-old-space-size=8192 app.js`（脚本前）或子进程 `NODE_OPTIONS` 环境变量 |

## 进阶实战：`--` 分隔 eval 参数、`NODE_OPTIONS` 运行时改环境只影响子进程与黑名单及 execArgv 差异

进阶脚本验证五个进阶细节：用 `node -e` 执行打印参数切片的代码并传 `-x`——不加 `--` 时 Node 把 `-x` 当未知自身选项拒绝，加 `--` 后 `['-x', '--foo']` 完整传给脚本参数；在一个正在运行的 Node 进程里修改自己的 `process.env.NODE_OPTIONS` 指向 40MB 堆上限，测当前进程自身堆上限不变、而新 spawn 的子进程堆上限变小；测试 `NODE_OPTIONS` 中的黑名单 flag `--eval`（拒绝、子进程退出非零）与允许项 `--no-warnings`（允许、退出码 0）；检查经 `NODE_OPTIONS` 注入的 `--no-warnings` 是否出现在 `process.execArgv` 里（实测不包含！）；对比 `process.argv0` 与 `process.argv[0]` 是否相等。

```javascript
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// 1. node -e with dash-prefixed script args: without -- node tries to parse -x itself; with -- passes to script
const codePrintTail = "console.log('TAIL=' + JSON.stringify(process.argv.slice(1)))";
const rNoSep = spawnSync(process.execPath, ['-e', codePrintTail, '-x'], { encoding: 'utf8' });
console.log('eval_dash_arg_without_double_dash_node_rejects=' + (rNoSep.status !== 0));

const rWithSep = spawnSync(process.execPath, ['-e', codePrintTail, '--', '-x', '--foo'], { encoding: 'utf8' });
console.log('eval_dash_arg_after_double_dash_passed_to_script=' + (rWithSep.status === 0 && rWithSep.stdout.includes('TAIL=["-x","--foo"]')));
assert.equal(rWithSep.status, 0);

// 2. Setting process.env.NODE_OPTIONS inside running process affects spawned children, not own heap limit
const v8 = await import('node:v8');
const ownBeforeMB = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
const oldNO = process.env.NODE_OPTIONS;
try {
  process.env.NODE_OPTIONS = '--max-old-space-size=40';
  const ownAfterMB = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
  const ch = spawnSync(process.execPath, ['-e', "console.log(Math.round(require('node:v8').getHeapStatistics().heap_size_limit/1048576))"], { encoding: 'utf8' });
  const childMB = Number(ch.stdout.trim());
  console.log('own_heap_unchanged_when_setting_NODE_OPTIONS_at_runtime=' + (ownBeforeMB === ownAfterMB));
  console.log('spawned_child_picks_up_runtime_NODE_OPTIONS=' + (childMB < ownAfterMB && childMB > 0));
} finally {
  if (oldNO === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = oldNO;
}

// 3. Flags disallowed in NODE_OPTIONS: -e / --eval rejected by Node startup
const rEvalNO = spawnSync(process.execPath, ['--version'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--eval=console.log(1)' } });
console.log('eval_flag_in_NODE_OPTIONS_rejected_exit_nonzero=' + (rEvalNO.status !== 0));
const rVerAllowed = spawnSync(process.execPath, ['--version'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--no-warnings' } });
console.log('no_warnings_in_NODE_OPTIONS_allowed_exit_zero=' + (rVerAllowed.status === 0));

// 4. execArgv under NODE_OPTIONS: check whether NODE_OPTIONS flags appear in process.execArgv
const rEA = spawnSync(process.execPath, ['-e', "console.log(JSON.stringify(process.execArgv))"], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--no-warnings' } });
const eaArr = JSON.parse(rEA.stdout.trim());
console.log('node_options_no_warnings_reflected_in_execargv=' + eaArr.includes('--no-warnings'));

// 5. process.argv0 property (original argv[0] string before execPath resolution differences)
const rA0 = spawnSync(process.execPath, ['-e', "console.log(process.argv0 === process.argv[0])"], { encoding: 'utf8' });
console.log('process_argv0_equals_process_argv0_index=' + (rA0.stdout.trim() === 'true'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
eval_dash_arg_without_double_dash_node_rejects=true
eval_dash_arg_after_double_dash_passed_to_script=true
own_heap_unchanged_when_setting_NODE_OPTIONS_at_runtime=true
spawned_child_picks_up_runtime_NODE_OPTIONS=true
eval_flag_in_NODE_OPTIONS_rejected_exit_nonzero=true
no_warnings_in_NODE_OPTIONS_allowed_exit_zero=true
node_options_no_warnings_reflected_in_execargv=false
process_argv0_equals_process_argv0_index=true
```

第一组把给 `node -e` 传 `-` 开头参数的边界钉死：执行 `node -e 打印代码 -x`（不加 `--` 分隔）子进程退出码非零（`eval_dash_arg_without_double_dash_node_rejects=true`）——Node 解析自己启动选项时看到 `-x` 以为是传给 node 的选项，不认识的短选项直接拒绝启动；而在代码和参数之间加上 `--`（`node -e 打印代码 -- -x --foo`）后，`--` 之后的 `-x` 和 `--foo` 不再被 node 自己消化，原封不动传给用户参数——子进程输出切片精确等于 TAIL=["-x","--foo"]，退出码为 0（`eval_dash_arg_after_double_dash_passed_to_script=true`）。**跟大多数 Unix 命令一样，给包装器后的程序传以 `-` 开头的参数时加一道 `--` 是最稳的习惯**。

第二组用实验展示 `NODE_OPTIONS` 的读取时机：在主 `.mjs` 脚本运行中途，记录自己当前的堆上限 MB 数，然后执行 `process.env.NODE_OPTIONS = '--max-old-space-size=40'` 改环境变量——改完后立刻再测**自己**的堆上限 MB 数没有发生任何变化（`own_heap_unchanged_when_setting_NODE_OPTIONS_at_runtime=true`），但紧接着 spawn 出来的子 Node 进程堆上限数值确实变小且小于父进程（`spawned_child_picks_up_runtime_NODE_OPTIONS=true`）！这再次印证环境变量「出生快照」模型加上 `NODE_OPTIONS` 启动期一次性解析的机制：**改进程内的 `process.env.NODE_OPTIONS` 是一种「只影响后代子进程、不影响当前自己」的操作**。脚本在 `finally` 里恢复原环境变量值，测试无残留。

第三组验证 `NODE_OPTIONS` 的官方黑名单与允许项：往 `NODE_OPTIONS` 里写 `--eval=console.log(1)`（`-e`/`--eval` 属于禁止通过环境变量注入的选项，因为它会直接执行代码，安全风险太大）时，子进程以非零退出码拒绝启动（`eval_flag_in_NODE_OPTIONS_rejected_exit_nonzero=true`）；而换成常见诊断/降噪 flag `--no-warnings` 放进 `NODE_OPTIONS` 时子进程正常执行 `--version` 退出码为 0（`no_warnings_in_NODE_OPTIONS_allowed_exit_zero=true`）。所以团队想在 CI 环境统一给 node 压内存或关掉特定警告写进 `NODE_OPTIONS` 是安全的，但不能把执行脚本入口（`-e`、`--check` 之类）塞进 `NODE_OPTIONS`。

第四行是本轮的一个惊喜实测：**通过 `NODE_OPTIONS` 环境变量传进去的 `--no-warnings` 并不出现在子进程的 `process.execArgv` 数组里**（子进程打印 `process.execArgv` JSON 后查找是否包含 `'--no-warnings'`，结果为 false：`node_options_no_warnings_reflected_in_execargv=false`）！也就是说 `process.execArgv` 只反映**直接写在 `node` 命令行上的选项参数**，环境变量 `NODE_OPTIONS` 提供的选项虽然生效了（前一组已证明内存上限确实生效），却不记入 `execArgv`。如果你的诊断工具想用 `execArgv` 推断「进程当前生效了哪些 node 运行参数」会漏掉从 `NODE_OPTIONS` 注入的那部分——排查线上进程的完整 Node 启动参数时应结合 `NODE_OPTIONS` 环境变量一起看。最后一行验证 `process.argv0` 与 `process.argv[0]` 在本机默认启动下相等（`process_argv0_equals_process_argv0_index=true`，`argv0` 保留的是操作系统传入的原始 argv[0] 字符串，而 `argv[0]` 在某些场景下是 Node 规范化后的 execPath，两者在默认路径启动时相同）。

## 注意事项与适用边界

- 判断用户参数切片位置在通用工具里可以用启发式：`process.execArgv` 里若包含 `-e`、`--eval`、`-p`、`--print` 则走 eval 模式取 `argv.slice(1)`，否则脚本模式取 `argv.slice(2)`——但仍优先推荐显式参数文件或 `--` 分隔，别依赖脆弱猜测
- `NODE_OPTIONS` 环境变量字符串按空格拆 token（也支持带引号包裹含空格的值）：在里面写路径带空格的 `--require "D:\my dir\hook.js"` 引号处理容易出错，Windows 上给子进程传本地预加载脚本直接用命令行参数 `['--require', hookPath, scriptPath]` 数组更不容易出错
- 在 Linux 的 shell 环境里通过 `export NODE_OPTIONS=...` 会影响当前 shell 后续启动的所有 node 进程（包括 npm 内部的 node）：配错了会让 npm/node 全部起不来，排除故障时若 node 启动即报 `node: bad option` 先检查环境变量里有没有残留的 `NODE_OPTIONS`
- `process.execArgv` 是数组对象，不要直接对它 `===` 比较数组字面量（引用不等）；查找具体 flag 用 `.includes()` 或解析后用 `util.parseArgs` 解析（注意 execArgv 里含 node 专有选项需 allowUnknown）

