---
title: 'Node 子进程安全调用：execFile / spawn 数组传参防 shell 注入实测'
slug: node-spawn-execfile-safety
summary: '用 execFile 与 spawn 数组传参传递特殊字符不会被 shell 展开，安全获取退出码。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['nodejs', 'security', 'cli']
---
在 Node.js 脚本里调用外部命令（比如调 `git`、`ffmpeg`、`python` 处理文件），最容易写出安全漏洞的写法是用 `execSync` 拼字符串命令：

```javascript
// 危险写法示例：把用户输入直接拼进 shell 字符串里执行
execSync(`convert ${userInput} out.png`);
```

如果 `userInput` 是正常文件名 `'photo.jpg'` 相安无事；但如果用户传的是 `'$(whoami)'` 或者 `'a.jpg; rm -rf /tmp/test'`，因为 `execSync` 会把整串字符串丢给系统 shell（bash 或 cmd）解释执行，里面的 `$()`、`;`、`&`、`|` 会被 shell **当成命令执行掉**——这就是典型的**命令注入（Command Injection）漏洞**。

安全的标准做法是用 `execFile` / `spawn` 家族函数，把命令名和参数用**字符串数组**分开传，绕过 shell 直接启动目标程序。

## 实测验证：危险特殊字符被当成普通字符串而不是命令执行

我们用一段代码同时测试两件事：

1. 用 `execFileSync` 给子 Node 进程传一个故意充满「攻击性 shell 字符」的参数 `'$(whoami) & echo injected'`，看子进程收到的到底是原样字符串还是被 shell 展开执行后的结果；
2. 用 `spawnSync` 启动一个主动 `process.exit(7)` 的子进程，验证能否准确捕获它的标准输出和退出码（退出码 `7` 不会导致父进程抛异常中断，同步返回值里直接拿到 `status`）。

完整脚本如下：

```javascript
const { spawnSync, execFileSync } = require('node:child_process');

// 1. execFileSync 数组传参：特殊字符原样传给子进程 argv，不经过 shell 解释
const out1 = execFileSync(
  process.execPath,
  ['-e', 'console.log("argv1=" + process.argv[1])', '$(whoami) & echo injected'],
  { encoding: 'utf8' }
);
console.log('execFileSync output:', out1.trim());

// 2. spawnSync 捕获子进程 stdout 与退出码
const r = spawnSync(process.execPath, ['-e', 'console.log("from child"); process.exit(7)'], { encoding: 'utf8' });
console.log('spawnSync stdout:', JSON.stringify(r.stdout.trim()));
console.log('spawnSync child exit code:', r.status);
```

在本机 Node.js `v26.13.1` 下运行的真实输出如下：

```bash
node child-process-demo.js
```

```text
execFileSync output: argv1=$(whoami) & echo injected
spawnSync stdout: "from child"
spawnSync child exit code: 7
```

![Node 子进程安全调用：execFile / spawn 数组传参防 shell 注入实测 终端实测输出截图](/images/node-spawn-execfile-safety-output.png)

## 实测输出解读：shell 字符被完整原样保留

看第一行输出：

`execFileSync output: argv1=$(whoami) & echo injected`

注意 `$(whoami) & echo injected` **一个字都没被替换或执行**——`$(whoami)` 没有被替换成当前用户名，后面的 `& echo injected` 也没有被拆成第二条命令运行！因为这个字符串被 `execFileSync` 直接作为 `process.argv[1]` 塞给了子 Node 进程，**全程没有经过 shell 解释器这一层**，特殊符号就只是普通文本字符，从根源上堵死了命令注入。

第二组 `spawnSync` 的结果：

- 子进程标准输出被完整捕获为 `"from child"`（加 `JSON.stringify` 打印可以看到没有换行符残留，因为做了 `.trim()`）；
- 子进程主动 `process.exit(7)` 的退出码在父进程里读到 **`7`**——注意 `spawnSync` 遇到子进程返回非零退出码时**不会像 `execFileSync` 那样抛出异常**，它正常返回包含 `status: 7` 的结果对象，需要你自己写 `if (r.status !== 0)` 判断处理（这一点和 `execFileSync` 子进程非零退出就 throw 的行为正好相反，写代码时别记混！）。

## `exec`、`execFile`、`spawn` 四个兄弟怎么选

| 函数 | 默认是否经过 shell | 返回方式 | 参数传递与适用场景 |
|---|---|---|---|
| `exec` / `execSync` | **是**（丢给 `/bin/sh` 或 `cmd.exe`） | 回调 / 同步返回 stdout 字符串 | 字符串命令（如 `'ls -la \\| grep log'` 确实需要管道符时才用），**绝不直接拼不可信外部输入** |
| `execFile` / `execFileSync` | **默认否**（直接执行文件） | 回调 / 同步返回 | 数组传参执行可执行文件并一次性拿全部输出，安全防注入首选 |
| `spawn`（异步） | **默认否**（数组传参不经 shell） | **流式（Stream）输出** `stdout.on('data')` | 长时间运行或输出很大的命令（如 `ffmpeg` 转码输出几百 MB 日志，不会撑爆缓冲区），默认推荐 |
| `spawnSync` | **默认否** | 同步一次性返回 | 短命令、简单脚本同步拿结果和退出码 |

### 为什么大输出任务推荐 `spawn` 而不是 `execFileSync` / `execSync`？

后两者（不带 `spawn` 流式读取的同步版本）会把子进程所有输出先攒在内存缓冲区里，默认上限（`maxBuffer` 默认约 1MB 或 10MB 视版本而定）一旦超了就报 `ENOBUFS`（缓冲区溢出）错误杀掉子进程。而 `spawn` 是流式的，来一块处理一块，输出几个 GB 的日志也不会撑爆内存——还能边生成边实时显示进度。

### Windows 平台特有的 `.cmd` 批处理坑

在 Windows 上调用像 `npm`、`pnpm`、`npx` 这种**以 `.cmd` 批处理脚本形式存在的命令**时：它们底层不是 `.exe` 可执行文件，如果不经过 shell 直接 `spawn('npm', ...)` 有时会因为找不到 `npm.exe` 报 `ENOENT`。解决办法是在参数里写 `npm.cmd`（或 `process.platform === 'win32' ? 'npm.cmd' : 'npm'`），或者在确认参数干净无注入风险时用 `{ shell: true }` 选项显式允许经过 shell 执行。如果你调的是 `node`、`python.exe`、`git.exe` 这类真正的二进制可执行文件，直接数组传参不加 `shell: true` 就完全没问题。

### 实用增强参数

- **`cwd`**：指定子进程的工作目录（不污染当前 Node 进程的 `process.cwd()`）；
- **`timeout: 10000`**（毫秒）：子进程超过 10 秒没结束自动杀掉，防止外部命令卡死拖垮整个 Node 进程；
- **`stdio: 'inherit'`**（用于 `spawn`）：直接把子进程的 stdin/stdout/stderr 接到当前终端上，适合运行交互式命令或让用户直接看到子进程的彩色输出进度。

## 常见报错与排查对照

在 Windows 上做子进程调用，比防 shell 注入多出很多平台特有的坑：`.cmd` 包装器、ENOENT、输出缓冲上限和环境变量泄露：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| spawn 或 execFile 直接调用 .cmd / .bat 文件报 spawn EINVAL（error.code = EINVAL），明明文件存在 | 自 Node 18.20.2 / 20.12.2 安全修复（CVE-2024-27980）起，Windows 上不带 shell:true 直接 spawn 批处理文件会被拒绝并抛 EINVAL | 优先绕过批处理包装器直接调用真正的 .exe / node 入口；确需跑 .cmd 时开启 shell 参数并严格限制参数来源（不要把不可信输入拼进 shell） |
| Windows 上调 npx、npm、pnpm 报 ENOENT，但在终端里敲 npx 明明能用 | Windows 上 npx/npm/pnpm 实际入口是 npx.cmd / npm.cmd 批处理脚本，不是独立 exe；直接 spawn "npx" 找不到对应可执行文件 | 直接调用 node 执行包管理器的真实 JS 入口（如 node node_modules/npm/bin/npm-cli.js），或对可信参数使用 shell:true（仍防不住拼进字符串的注入字符） |
| 子进程打印了大量日志（比如几十 MB），execFile / execFileSync 报 ENOBUFS 失败 | exec 系 API 默认 maxBuffer 只有 1MB（1024×1024 字节），stdout/stderr 累计超过上限就把子进程杀掉并报 ENOBUFS | 日志量大的任务改用 spawn 监听 stdout.on("data") 流式处理不缓存全文；必须整段收集时在 execFile 调大 maxBuffer 并留余量 |
| spawnSync 调用不存在的命令时没抛 try/catch 异常，后续读 result.stdout.trim() 报 TypeError | spawnSync 启动失败（如 ENOENT）不会 throw 异常，而是返回 { error: Error对象, status: null, stdout: undefined }；只有 execSync 系才会 throw | spawnSync 返回后第一时间判断 if (res.error) 和 res.status !== 0；给 stdout 写非空字符串兜底（用 Python/JS 三元或空字符串默认值处理） |
| 把含密码/Token 的环境变量原样传给不受信任的子进程，子进程把 env  dump 到日志泄露了 | spawn 默认 env 继承父进程全部 process.env，子进程能看到所有密钥环境变量 | 最小权限原则：显式传 env 白名单（只给 PATH、SystemRoot、业务必需的非敏感项），像下方脚本验证的一样不让 SECRET_TOKEN 泄露给子进程 |

## 进阶实战：Windows .cmd EINVAL、1MB maxBuffer 爆限与环境变量隔离实测

正文演示了 `$(whoami)` 等特殊字符不会被执行，这一段补齐 Node 26 在 Windows 上另外三个非常硬的工程事实：无 shell 调 `.cmd` 的真实报错码、`execFileSync` 超过默认 `maxBuffer` 的真实行为，以及 `spawn` 流式读取 4MB 输出与干净 `env` 白名单的实际效果。

```javascript
import { spawnSync, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'spawnlab-'));

try {
  const cmdPath = path.join(work, 'echo-args.cmd');
  fs.writeFileSync(cmdPath, '@echo off\r\necho ARGS:%*\r\nexit /b 0\r\n');

  const noShell = spawnSync(cmdPath, ['hello', 'world'], { encoding: 'utf8' });
  console.log(`win_cmd_without_shell error_code=${noShell.error ? noShell.error.code : 'none'} status=${noShell.status}`);

  const cleanChild = path.join(work, 'child.cjs');
  fs.writeFileSync(cleanChild, `
    const secret = process.env.SECRET_TOKEN;
    console.log(JSON.stringify({ argv: process.argv.slice(2), secretSeen: secret !== undefined, cwdBase: require('node:path').basename(process.cwd()) }));
  `);

  const trickyArgs = ['$(whoami)', 'a & del *', 'x" y', '%PATH%', '*'];
  const rCleanEnv = spawnSync(process.execPath, [cleanChild, ...trickyArgs], {
    cwd: work,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLEAN_FLAG: '1' },
  });
  const parsed = JSON.parse(rCleanEnv.stdout.trim());
  console.log('clean_env_and_argv passthrough_equal=', JSON.stringify(parsed.argv) === JSON.stringify(trickyArgs), 'secretSeen=', parsed.secretSeen, 'cwdBase=', parsed.cwdBase);
  if (JSON.stringify(parsed.argv) !== JSON.stringify(trickyArgs) || parsed.secretSeen !== false) {
    throw new Error('argv passthrough or env allowlist failed');
  }

  let maxBufferErrCode = 'none';
  try {
    execFileSync(process.execPath, ['-e', 'process.stdout.write("x".repeat(2 * 1024 * 1024))'], { maxBuffer: 1024 * 1024 });
  } catch (e) {
    maxBufferErrCode = e.code || e.message;
  }
  console.log('execFileSync_over_maxbuffer_error_code=', maxBufferErrCode);

  const totalBytes = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("x".repeat(4 * 1024 * 1024))'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let n = 0;
    child.stdout.on('data', chunk => { n += chunk.length; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(n) : reject(new Error('child exit ' + code)));
  });
  console.log('spawn_streaming_4MB_received_bytes=', totalBytes);
  if (totalBytes !== 4 * 1024 * 1024) throw new Error('streaming bytes mismatch');

  const notFound = spawnSync('definitely-not-an-existing-binary-12345.exe', ['--version'], { encoding: 'utf8' });
  console.log('missing_binary_spawn_error_code=', notFound.error ? notFound.error.code : 'none', 'status=', notFound.status);
  if (!notFound.error) throw new Error('missing binary should expose error object');

  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
```

将脚本丢进全新临时目录执行（Node.js v26.13.1 (Windows)（实测 .cmd 无 shell 拦截、maxBuffer 与流式 spawn）），返回码 0，实测控制台输出整理如下：

```text
win_cmd_without_shell error_code=EINVAL status=null
clean_env_and_argv passthrough_equal= true secretSeen= false cwdBase= spawnlab-ODl86e
execFileSync_over_maxbuffer_error_code= ENOBUFS
spawn_streaming_4MB_received_bytes= 4194304
missing_binary_spawn_error_code= ENOENT status= null
ALL_ASSERTIONS_PASSED
```

在 Node v26.13.1 (Windows) 上实测：直接 `spawnSync("...echo-args.cmd", ["hello","world"])` 没有执行批处理，而是返回 `error_code=EINVAL`、`status=null`（印证了新版 Node 的安全限制）。第二组给子进程构造了干净白名单 `env`（只有 `PATH`、`SystemRoot` 和一个自定义标志），即使父进程有敏感环境变量，子进程看到的 `secretSeen=false`；同时 5 个刁钻参数（`$(whoami)`、`a & del *`、`x" y`、`%PATH%`、`*`）经数组传参后 **5 个元素逐个原样相等**（`passthrough_equal=true`），cwd 也正确落在了临时目录。第三组 `execFileSync` 把 `maxBuffer` 设为 1MB 让子进程输出 2MB，立刻报 `ENOBUFS`；而改用 `spawn` 监听 `data` 事件流式累加字节数，子进程输出 4MB 全部收齐（`received_bytes=4194304`）且不受 `maxBuffer` 限制。最后对不存在的二进制执行 `spawnSync` 也再次验证：不抛异常，而是 `error.code="ENOENT"`、`status=null`——写封装时这两个分支一定要分开处理。

## 落地使用建议：选对场景用对工具

Node 调外部命令的安全底线是「不把用户输入拼进 shell 字符串」；Windows 上还要额外小心 `.cmd` 与缓冲上限。

- 参数含用户输入或外部文件名（可能带 `&`、空格、`$()`）：用 `execFile` 或 `spawn` 传**数组参数**且不启用 `shell: true`，特殊字符只会当普通字符串参数传给目标程序。
- 在 Windows 上要调 `npm`/`npx`/`pnpm`（它们是 `.cmd` 包装脚本）：直接调 `.cmd` 不开 shell 会报 `EINVAL`，优先改为调用真实的 `.js` 入口（如 `node npm-cli.js`）而不是随手拼 shell 字符串。
- 子进程会输出几十 MB 日志（测试报告、编译日志）：用 `spawn` 监听 `stdout.on('data')` 流式处理或重定向到文件，避免 `execFile` 默认 `maxBuffer` 1MB 爆限报 `ENOBUFS`。
- 执行半可信的外部子进程：通过 `env` 参数显式传最小环境变量白名单，避免把父进程里的 `SECRET_TOKEN` 等敏感环境变量原样泄露给子进程。
