---
title: 'Node 子进程安全调用：execFile / spawn 数组传参防 shell 注入实测'
slug: node-spawn-execfile-safety
summary: '用 execFile 与 spawn 数组传参传递特殊字符不会被 shell 展开，安全获取退出码。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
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
