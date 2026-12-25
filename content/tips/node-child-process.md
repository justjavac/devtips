---
title: Node.js child_process 实测：spawn 传参防注入、事件顺序与 exec 的 maxBuffer 陷阱
slug: node-child-process
summary: 实测 spawn 与 exec 的区别：参数原样传递、事件触发顺序、命令找不到与输出缓冲上限。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-25'
publishedAt: '2026-12-25'
tags:
- nodejs
- cli
- security
---

Node.js 调用外部命令几乎人人都会写 `exec('xxx ' + userInput)` 或 `spawn('xxx', args)`，但这两种写法的底层行为差别巨大：`exec` 把整段字符串交给系统 shell（Windows 是 `cmd.exe`）解释再执行并一次性缓冲全部输出；而 `spawn` 默认不经过 shell，直接把参数数组逐个交给目标进程。

本文在 Windows 本机 Node.js v26.13.1 上实跑验证四件事：含空格、分号、`&`、竖线的参数在 `spawn` 下能否原样到达子进程；`spawn` 子进程的 `spawn`、`exit`、`close` 事件先后顺序；命令根本不存在时 `shell: false` 与 `shell: true` 的表现差别；以及 `exec` 系 API 的 `maxBuffer` 缓冲上限到底什么时候爆。

## 操作与核心参数

日常调外部命令首选 `spawn`（流式输出、不经 shell），参数数组原样传入；只在确实需要 shell 管道语法时才考虑 shell 模式：

```javascript
import { spawn } from 'node:child_process';

const child = spawn('node', ['script.js', '参数 带空格', '普通参数'], {
  shell: false,              // 默认就是 false：不经过 cmd/bash，参数不会被 shell 二次解释
  cwd: './workdir',          // 子进程工作目录
  env: { ...process.env, APP_MODE: 'prod' },
});
child.stdout.setEncoding('utf8'); // 设编码防止跨 chunk 汉字乱码
child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));
child.on('error', (err) => console.error('启动失败:', err.code));
child.on('close', (code, signal) => console.log('退出码:', code, '信号:', signal));
```

| API / 选项 | 底层机制 | 实测关键差异 |
|---|---|---|
| `spawn(cmd, args)`（默认 `shell: false`） | 直接 exec 系统进程，参数数组不经 shell 解析，stdout/stderr 以流事件推送 | 带空格与分号/&/竖线等特殊字符的字符串原样作为单个 argv 传给子进程（实测精确还原） |
| `exec(command)` | 用系统 shell 执行整串命令字符串，执行结束后通过回调一次性返回全部 stdout/stderr | 参数走 shell 拼接有注入与转义风险；返回的是完整字符串而非分块流 |
| `execFile(file, args)` | 直接执行文件不经 shell，但内部仍缓冲 stdout/stderr 到回调 | 与 `exec` 共享 `maxBuffer` 缓冲上限，输出超上限时报 `MAXBUFFER` 错误 |
| `maxBuffer`（`exec`/`execFile` 选项） | 允许缓冲的最大字节数（Node 默认约 1MB） | 本文测试把上限设 64KB、子进程输出 200KB 时立即报 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` |
| `'error'` 事件 vs `'close'` 事件 | `error` 表示进程未能正常启动/通信失败；`close` 在 stdio 流全部关闭后触发（正常退出后总会触发） | 无 shell 找不到命令时先触发 `error(ENOENT)` 再触发 `close`；有 shell 时 shell 能启动所以不触发 `error` 只给非零退出码 |

## 本机实测：特殊字符参数透传、事件顺序与 cwd/env 生效验证

基础脚本用 `spawn` 向 Node 子进程传入 3 个刁钻字符串参数（含空格、分号 `;`、连字符 `&`、竖线 `|` 以及中文和 emoji），由子进程 `JSON.stringify` 回显收到的 `process.argv` 片段，同时监听并记录 `spawn`/`exit`/`close` 三个事件的触发顺序，并测试 `cwd` 与 `env` 选项传入子进程后的真实值，最后用 `exec` 回调对比正常退出与退出码 7 时的回调参数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawn, exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function runSpawn(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...opts });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout: out.trimEnd(), stderr: err.trimEnd() }));
  });
}

// 1. spawn with default shell:false passes tricky strings as EXACT argv without shell parsing
const argsToPass = ['arg with space', 'semi;colon & pipe | chars', '中文参数🚀'];
const r1 = await runSpawn(process.execPath, [
  '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
  ...argsToPass,
]);
const gotArgs = JSON.parse(r1.stdout);
const argvExact = JSON.stringify(gotArgs) === JSON.stringify(argsToPass);

// 2. Event order: spawn -> exit -> close
const order = [];
await new Promise((resolve) => {
  const c = spawn(process.execPath, ['-e', 'process.exit(0)']);
  c.on('spawn', () => order.push('spawn'));
  c.on('exit', () => order.push('exit'));
  c.on('close', () => { order.push('close'); resolve(); });
});

// 3. spawn cwd & env options actually reach child process
const subDir = path.join(process.cwd(), 'child-cwd-sub');
fs.mkdirSync(subDir, { recursive: true });
const r3 = await runSpawn(process.execPath, ['-e', 'console.log(process.env.DEMO_CHILD_VAR + "|" + require("path").basename(process.cwd()))'], {
  cwd: subDir,
  env: { ...process.env, DEMO_CHILD_VAR: 'env-passed-1' },
});

// 4. exec callback buffered result & non-zero exit error.code
const execOut = await new Promise((resolve) => {
  exec('node -e "process.stdout.write(String(6*7))"', (error, stdout, stderr) => {
    resolve({ errorIsNull: error === null, stdout });
  });
});
const execFail = await new Promise((resolve) => {
  exec('node -e "process.stderr.write(\'bad-err\'); process.exit(7)"', (error, stdout, stderr) => {
    resolve({ errCode: error && error.code, stderr });
  });
});

const orderStr = order.join(',');
const ok = r1.code === 0 && argvExact
  && orderStr === 'spawn,exit,close'
  && r3.stdout === 'env-passed-1|child-cwd-sub'
  && execOut.errorIsNull && execOut.stdout === '42'
  && execFail.errCode === 7 && execFail.stderr === 'bad-err';

if (!ok) throw new Error('basic spawn/exec assertions failed');

console.log(`spawn_argv_exact_preserved=${argvExact} argc_received=${gotArgs.length} exit_code=${r1.code}`);
console.log(`child_event_order=${orderStr}`);
console.log(`spawn_env_and_cwd_options: child_env_and_dir=[${r3.stdout}]`);
console.log(`exec_buffered_callback: error_is_null=${execOut.errorIsNull} stdout=[${execOut.stdout}]`);
console.log(`exec_nonzero_exit: error_code=${execFail.errCode} stderr_captured=[${execFail.stderr}]`);
console.log('ALL_ASSERTIONS_PASSED');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
spawn_argv_exact_preserved=true argc_received=3 exit_code=0
child_event_order=spawn,exit,close
spawn_env_and_cwd_options: child_env_and_dir=[env-passed-1|child-cwd-sub]
exec_buffered_callback: error_is_null=true stdout=[42]
exec_nonzero_exit: error_code=7 stderr_captured=[bad-err]
ALL_ASSERTIONS_PASSED
```

![Node.js child_process 实测：spawn 传参防注入、事件顺序与 exec 的 maxBuffer 陷阱 终端实测输出截图](/images/node-child-process-output.png)

第一行证明无 shell 模式的安全性：`spawn_argv_exact_preserved=true` 且 `argc_received=3`——3 个含空格、分号、`&`、竖线的字符串在子进程里收到的就是**一模一样的 3 个独立参数**，没有被拆成更多个参数，也没有触发分号后面的额外命令。`child_event_order=spawn,exit,close` 确认事件顺序严格是「进程启动成功通知 → 进程退出 → 所有标准流句柄关闭」，所以如果你要在流读完后再汇总结果，应该监听 `close` 而不是只监听 `exit`（`exit` 触发时 stdout 缓冲区里可能还有最后一段数据没读完）。`env` 和 `cwd` 选项实测子进程收到 `env-passed-1|child-cwd-sub` 完全生效。`exec` 回调正常时 `error_is_null=true` 拿到 `stdout=[42]`，子进程 `exit 7` 时回调第一个参数的退出码字段（输出里对应 `error_code=7`） 且 stderr 完整捕获 `[bad-err]`——注意 `exec` 的回调 error 对象的 `.code` 就是子进程的退出码（与 `spawn` 的 `'close'` 回调参数命名不同）。

## 常见报错与排查对照

子进程调用最常见的问题与处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `spawn` 报 `ENOENT` 找不到命令，明明命令行手敲能跑 | 脚本/桌面进程启动时 PATH 与交互终端不同，或 Windows 上调 `.cmd` 脚本（如 `npm`/`pnpm`）未指定 shell 或全路径 | 先检查 `process.env.PATH`，必要时用 `npm.cmd` 完整路径或显式参数（Windows 上执行 `.cmd` 批处理需 `shell: true` 或 `cmd.exe /c`）；同时监听 `error` 事件避免未捕获崩溃 |
| 监听 `exit` 事件就拿 stdout 字符串去解析 JSON 偶发失败（JSON 末尾被截掉） | `exit` 只代表进程结束，stdio 管道缓冲里最后一块数据可能还没读完，只有 `close` 才保证流已全部读完 | 在 `close` 事件里处理完整输出，或用 `execFile` 回调拿完整缓冲字符串 |
| `exec` 拉取大量日志时进程报错被截断或返回异常 | 输出字节数超过 `exec` 默认 `maxBuffer`（约 1MB）触发缓冲溢出保护 | 大数据输出改用 `spawn` 流式读取（无 `maxBuffer` 上限）；确实用 `exec`/`execFile` 时按需要调大 `maxBuffer` 但不要无限制放大 |
| Windows 下 `spawn('npm', ...)` 直接 ENOENT | Windows 上 npm 入口是 `npm.cmd` 批处理包装，CreateProcess 不像 cmd 那样自动补 `.cmd` 扩展名 | Windows 平台执行批处理类命令用 `npm.cmd`（或判断 `process.platform === 'win32'` 加 `.cmd`），本文 npm-run 篇的脚本就专门用 `shutil.which('npm.cmd')` 定位 |
| 把用户输入拼进 `exec('ping ' + ip)` 后遭到命令注入 | `exec` 把整串文本交给 `cmd.exe` 或 `sh` 解释，分号、`&` 符号、竖线管道符或反引号都有命令分隔含义 | 改用 `spawn` 加参数数组（`shell: false`）把用户输入作为纯参数元素传入（本文第一行已验证原样透传不执行元字符） |

## 进阶实战：命令不存在时 shell 开关的报错差异与 64KB maxBuffer 超限复现

进阶脚本故意启动一个完全不存在的命令名（`definitely-not-exist-cmd-xyz-98765`），分别用 `shell: false` 和 `shell: true` 观察 `'error'` 事件与 `'close'` 退出码的组合；再让子进程输出 200,000 字节，分别用 `maxBuffer: 64*1024` 的 `execFile` 与无缓冲上限的流式 `spawn` 拉取，对比两边拿到的结果。

```javascript
import { spawn, execFile } from 'node:child_process';

// 1. Missing command behavior with shell:false vs shell:true
function testMissing(shellFlag) {
  return new Promise((resolve) => {
    const c = spawn('definitely-not-exist-cmd-xyz-98765', [], { shell: shellFlag, stdio: ['ignore', 'pipe', 'pipe'] });
    let errorFired = false;
    let errCode = '';
    let closeCode = null;
    c.on('error', (err) => { errorFired = true; errCode = err.code || ''; });
    c.stdout.on('data', () => {});
    c.stderr.on('data', () => {});
    c.on('close', (code) => { closeCode = code; resolve({ errorFired, errCode, closeCode }); });
  });
}

const noShell = await testMissing(false);
const withShell = await testMissing(true);

// 2. exec maxBuffer overflow vs spawn streaming unlimited output size
const produceBigJs = 'process.stdout.write("x".repeat(200000))';
const execBig = await new Promise((resolve) => {
  execFile(process.execPath, ['-e', produceBigJs], { maxBuffer: 64 * 1024 }, (error, stdout) => {
    resolve({ errCode: error ? String(error.code || '') : '', stdoutLen: stdout ? stdout.length : -1 });
  });
});
const spawnBig = await new Promise((resolve) => {
  const c = spawn(process.execPath, ['-e', produceBigJs]);
  let len = 0;
  c.stdout.on('data', (d) => { len += d.length; });
  c.on('close', (code) => resolve({ code, len }));
});

if (!(noShell.errorFired && noShell.errCode === 'ENOENT' && typeof noShell.closeCode === 'number')) {
  throw new Error('spawn shell:false ENOENT expectation failed: ' + JSON.stringify(noShell));
}
if (withShell.errorFired || withShell.closeCode === 0 || withShell.closeCode === null) {
  throw new Error('spawn shell:true missing command expectation failed: ' + JSON.stringify(withShell));
}
if (!execBig.errCode.includes('MAXBUFFER') || spawnBig.code !== 0 || spawnBig.len !== 200000) {
  throw new Error('maxBuffer / spawn streaming check failed: ' + JSON.stringify({ execBig, spawnBig }));
}

console.log(`spawn_no_shell_missing_cmd: error_event_fired=${noShell.errorFired} error_code=${noShell.errCode} close_code_is_number=${typeof noShell.closeCode === 'number'}`);
console.log(`spawn_with_shell_missing_cmd: error_event_fired=${withShell.errorFired} shell_process_close_code_nonzero=${withShell.closeCode !== 0}`);
console.log(`exec_maxbuffer_64kb_on_200kb_output: error_code=[${execBig.errCode}]`);
console.log(`spawn_streaming_same_output: bytes_received=${spawnBig.len} expected=200000 full_output_preserved=${spawnBig.len === 200000} exit_code=${spawnBig.code}`);
console.log('ALL_ASSERTIONS_PASSED');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
spawn_no_shell_missing_cmd: error_event_fired=true error_code=ENOENT close_code_is_number=true
spawn_with_shell_missing_cmd: error_event_fired=false shell_process_close_code_nonzero=true
exec_maxbuffer_64kb_on_200kb_output: error_code=[ERR_CHILD_PROCESS_STDIO_MAXBUFFER]
spawn_streaming_same_output: bytes_received=200000 expected=200000 full_output_preserved=true exit_code=0
ALL_ASSERTIONS_PASSED
```

第一组结果揭示了一个极易误判的坑：无 shell 时 `error_event_fired=true`、`error_code=ENOENT` 且随后也触发了 `close`（`close_code_is_number=true`，Windows 上 libuv 会把错误映射为负数的退出码数值）。而开了 `shell: true` 后表现完全变了：`error_event_fired=false`（因为 `cmd.exe` 本身成功启动了，操作系统并没有找不到要执行的进程），`shell_process_close_code_nonzero=true`（由 shell 找不到内部命令后返回非零退出码，Windows cmd 通常是 1 或 9009）。所以写错误处理时不能只监听 `error` 事件就以为覆盖了所有失败，**`close` 的非零退出码判断同样不可省**。第二组对比输出缓冲限制：`execFile` 在 200KB 输出撞 64KB `maxBuffer` 时返回错误码 `[ERR_CHILD_PROCESS_STDIO_MAXBUFFER]`；同样这段 200,000 字节输出交给 `spawn` 流式收集则完整拿到 `bytes_received=200000`（`full_output_preserved=true`，退出码 `0`），证明流式 `spawn` 没有那个硬性缓冲上限。

## 注意事项与适用边界

- `spawn` 成功后子进程一旦触发 `'error'` 事件，仍可能紧接着触发 `'close'`（进阶里 ENOENT 两个都来了），在回调里写清理逻辑要防止重复执行（例如用一次性标志位或只在一个事件里收尾状态机）
- 需要把标准输入喂给子进程时用 `child.stdin.write(...)` 后必须调用 `child.stdin.end()`——很多外部程序（包括 Node、Python 的 stdin 读取）收不到 EOF 会一直挂起等待输入，导致看起来「卡死不退出」
- 本文脚本里 `exec` 示例用的命令 `node -e "..."` 走系统 shell，演示退出码字段用 `execFile` 测 `maxBuffer` 时改用参数数组避免引号嵌套；Windows `cmd.exe` 只识别双引号不识别 POSIX 单引号包裹，写跨平台命令字符串时格外小心引号语义
- 杀子进程用 `child.kill()` 在 Windows 上默认对应 `TerminateProcess` 强杀（收到信号名可能为空或显示 SIGTERM 映射），外部命令如果有子进程树（如它自己又拉起了孙进程），Windows 下普通 `kill()` 不会自动杀整棵进程树，需要 `taskkill /pid <pid> /T /F` 或 Job Object 管理

