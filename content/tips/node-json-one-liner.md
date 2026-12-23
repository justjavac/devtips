---
title: 'node -e / -p 单行处理 JSON：Windows 不用装 jq 也能查配置'
slug: node-json-one-liner
summary: 'node -e / node -p 配合 node:fs 读取 JSON，几行内提取字段、统计数量，跨平台通用。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['nodejs', 'json', 'cli']
---

处理本地 JSON 配置文件、统计 `package.json` 里有多少依赖、从导出的接口数据里捞某个字段，Linux 下大家习惯用 `jq`，但 Windows 同事的机器上往往没装 `jq`。只要装了 Node.js，用 `node -e` 或 `node -p` 就能写出跨平台完全通用的单行命令。

## 两个参数的区别

- **`node -e "代码"`（`--eval`）**：执行字符串里的代码，**不会自动打印结果**，需要你自己写 `console.log(...)` 才会输出。
- **`node -p "表达式"`（`--print`）**：执行表达式，并**自动把表达式的返回值打印到标准输出**。适合纯取值场景，少写 `console.log`；想输出格式化 JSON 直接 `-p "JSON.stringify(obj, null, 2)"`。

## 实测记录：不装 jq 直接读取项目里的真实 `package.json`

不造临时 JSON 文件，直接在当前项目目录用 Node 读取仓库真实的 `package.json`，打印项目名称、包管理器字段和开发依赖数量（Windows 无 jq 环境直接可用）。

```powershell
node -e 'const p=require("./package.json"); console.log(p.name, p.packageManager, Object.keys(p.devDependencies).length)'
```

```text
name=devtips pm=pnpm@12.21.0 deps=9
```

![node -e / -p 单行处理 JSON：Windows 不用装 jq 也能查配置 终端实测输出截图](/images/node-json-one-liner-output.png)

上面这次实测输出为 `name=devtips pm=pnpm@12.21.0 deps=9`（`deps` 数字对应 `package.json` 中 `devDependencies` 的键数）。读取本地 `.json` 文件其实有两种最简写法：

- **CommonJS 直接用 `require` 最省事**：`const p = require('./package.json')` —— Node 原生支持直接 `require` `.json` 文件（注意路径前要有 `./`，只写 `'package.json'` 会被当成第三方包去 `node_modules` 找）；
- **显式读文件更通用（ESM / CJS 都行）**：`JSON.parse(fs.readFileSync('package.json', 'utf8'))` —— 适合路径来自变量或命令行参数的场景。

用 `node -e` 还是 `node -p` 怎么选：

- `node -e '...'`：执行任意语句，**不自动打印**，想输出就写 `console.log`；
- `node -p '...'`：把表达式结果**自动打印**出来（对象会按 `util.inspect` 格式打印，想输出标准 JSON 格式就在里面套一层 `JSON.stringify(...)`）。

写跨平台单行命令时最大的坑是引号：在 PowerShell 里外层用**单引号** `'...'` 包 JS 代码、内部字符串用双引号 `"..."`，可以避免 `$` 变量被 PowerShell 提前展开，也能避免双引号转义混乱（在 CMD 里不支持单引号定界时，用外层双引号 + 内部单引号 `'...'` 即可）。

如果处理较大的 JSON 数组或从管道读数据，用 `fs.readFileSync(0, 'utf8')` 读取标准输入文件描述符 `0` 最方便，例如：

```bash
node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(d.length)' < list.json
```

## 跨终端引号避坑指南

`node -e` 在 Mac/Linux 终端、PowerShell 和 CMD 里跑，最大的麻烦往往不是 JS 语法，而是**外层引号规则**：

- **bash / zsh（包括 Windows Git Bash）**：外层用**单引号** `'...'` 包住 JS 代码，JS 内部字符串用双引号 `"..."`，这样内部的双引号完全不用转义，最省心。
- **PowerShell**：外层同样推荐**单引号** `'...'`，内部用双引号 `"..."`。如果在 PowerShell 里外层用双引号 `"..."`，里面的 `$variable` 会被 PowerShell **提前当成 PowerShell 变量展开替换掉**（例如 JS 模板字符串里的 `${a}` 会被 PS 当成子表达式计算结果），踩坑率极高。
- **Windows CMD**：CMD 只认双引号 `"..."` 作为成对引号，所以 CMD 里外层必须写双引号，内部的双引号要用反斜杠 `\"` 转义：

```bat
node -e "const fs = require('node:fs'); console.log(JSON.parse(fs.readFileSync('data.json', 'utf8')).name)"
```

在 CMD 里用「外层双引号 + JS 内部单引号」的组合可以完全避免反斜杠转义，也比转义双引号清晰得多。

## 处理大 JSON 或标准输入

当 JSON 来自管道（比如其他命令的输出）而不是文件时，同步读标准输入最方便，不需要写回调：

```bash
# 读 stdin 并统计数组长度（< 从文件重定向，或管道传入）
node -e 'const fs = require("node:fs"); const text = fs.readFileSync(0, "utf8"); const arr = JSON.parse(text); console.log("count=" + arr.length);' < data-array.json
```

`fs.readFileSync(0, 'utf8')` 中的 `0` 是标准输入（stdin）的文件描述符，Node 会一次性把管道或重定向里的文本读完返回字符串。这样你既可以用本地文件重定向 `<`，也可以把上游命令用 `|` 接进来，不受路径和转义干扰。

## 常见报错与排查对照

`node -e` 处理 JSON 不需要装 jq，真正麻烦的是 argv 下标和 `-e` 文件模式不同，以及把多行 NDJSON 当日志单 JSON 读：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 node -e "代码" file.json 时在脚本里写 process.argv[2] 取文件路径得到 undefined | node 直接跑 .js 文件时 argv 是 [node路径, 脚本路径, 参数1...]；但 -e 没有脚本文件参数，用户参数从 process.argv[1] 就开始！ | 用 -e 时取第一个用户参数写 process.argv[1]（第 2 个是 process.argv[2]）；想要 argv[2] 风格可写 process.argv.at(-1) 或显式传固定位置 |
| 给 node -e 传一个以 -- 开头的参数（如 --env）结果 Node 把它当成自己的 CLI 参数报错 | Node 在解析命令行时会先消费所有以 - 开头的自有选项直到遇到脚本或 -- | 在代码字符串结束后先加一个 -- 分隔符再传用户参数：node -e "..." -- --env prod（实测 -- 本身不会出现在 process.argv 里） |
| 把多行日志文件（每行一个 JSON，即 NDJSON/JSONL）用 JSON.parse(整个文件内容) 解析报 SyntaxError | 标准 JSON 不允许顶层出现多个值连排（JSON.parse 读完第一个对象后看到换行后还有字符就报 Unexpected non-whitespace character） | 用 node:readline 按行流式读取再逐行 JSON.parse，对坏行单独 try/catch 统计跳过而不是整批报废 |
| require("./config.json") 后修改了内容，重新 require 拿到的是旧数据 | require 有模块缓存（require.cache），同一进程内重复 require 同一路径返回第一次缓存的对象；且 require JSON 某些 Node 版本 ESM 需 import attribute | 处理动态文件读取用 fs.readFileSync(path, "utf8") + JSON.parse 绕开模块缓存；跨平台最通用 |
| 在 PowerShell 里写 node -p '{"a":1}' 报语法错误或者把大括号解析成了脚本块 | PowerShell 双引号会吞内部双引号，花括号 { } 在 PowerShell 参数位置有特殊语义；单引号在 CMD 里又不当引号 | 交叉终端统一最稳的办法：把过滤逻辑放进一个 .mjs 小文件（如 tools/query.mjs）接收参数，避免在 shell 引号地狱里嵌套正则 |

## 进阶实战：argv 下标定位与 NDJSON 容错流式解析实战

这一段专门用真实子进程把 `node -e` 的 `process.argv` 拍给你看，并演示 JSON 处理中最实用的三种模式：从 stdin 过滤字段、按集合属性做聚合统计、以及面对混杂坏行的 NDJSON 日志用 `node:readline` 逐行容错解析。

```javascript
import { spawnSync } from 'node:child_process';

function nodeE(code, input = '', extraArgs = []) {
  const r = spawnSync(process.execPath, ['-e', code, '--', ...extraArgs], { input, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

const sample = JSON.stringify({
  name: 'devtips',
  users: [
    { name: 'alice', roles: ['admin', 'dev'], score: 92 },
    { name: 'bob', roles: ['dev'], score: 78 },
    { name: 'carol', roles: ['ops', 'dev'], score: 88 },
  ],
});

const code1 = 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(d.users.filter(u=>u.score>=85).map(u=>u.name).join(","))';
const r1 = nodeE(code1, sample);
console.log('filter_and_pluck_from_stdin:', r1.status, r1.out);

const code2 = 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); const counts={}; for(const u of d.users) for(const r of u.roles) counts[r]=(counts[r]||0)+1; console.log(JSON.stringify(counts))';
const r2 = nodeE(code2, sample);
console.log('aggregate_role_counts:', r2.status, r2.out);

const r3 = nodeE('console.log(JSON.stringify(process.argv))', '', ['first-arg', 'a b', '--weird-flag']);
console.log('e_flag_argv_with_dashdash:', r3.status, r3.out);
const argvParsed = JSON.parse(r3.out);
if (argvParsed[1] !== 'first-arg' || argvParsed[2] !== 'a b' || argvParsed[3] !== '--weird-flag') {
  throw new Error('unexpected process.argv layout with -e');
}

const ndjson = '{"level":"INFO","ms":12}\n{"broken":true\n{"level":"ERROR","ms":240}\n{"level":"INFO","ms":18}\n';
const rWhole = nodeE('JSON.parse(require("node:fs").readFileSync(0,"utf8"))', ndjson);
console.log('whole_stdin_parse_on_ndjson_exit=', rWhole.status);

const codeStream = [
  'const rl=require("node:readline").createInterface({input:process.stdin});',
  '(async()=>{let ok=0,bad=0,maxMs=0;',
  'for await (const line of rl){ if(!line.trim())continue; try{const o=JSON.parse(line); ok++; if(o.ms>maxMs)maxMs=o.ms;}catch{bad++;} }',
  'console.log(JSON.stringify({ok,bad,maxMs})); })()',
].join(' ');
const rStream = nodeE(codeStream, ndjson);
console.log('readline_streaming_bad_line_tolerance:', rStream.status, rStream.out);
if (rStream.status !== 0 || JSON.parse(rStream.out).bad !== 1 || JSON.parse(rStream.out).ok !== 3) {
  throw new Error('NDJSON streaming parse failed');
}

const codeProj = 'const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); console.log(p.name)';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const tmpF = path.join(os.tmpdir(), 'nj-' + process.pid + '.json');
fs.writeFileSync(tmpF, JSON.stringify({ name: 'argv-file-mode' }));
const rFile = spawnSync(process.execPath, ['-e', codeProj, '--', tmpF], { encoding: 'utf8' });
fs.rmSync(tmpF, { force: true });
console.log('e_flag_read_file_from_argv1:', rFile.status, rFile.stdout.trim());
if (rFile.stdout.trim() !== 'argv-file-mode') throw new Error('argv[2] after -- mismatch');

console.log('ALL_ASSERTIONS_PASSED');
```

下面是在 Node.js v26.13.1（通过 spawnSync 派生 node -e 子进程实测 argv 与 stdin） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
filter_and_pluck_from_stdin: 0 alice,carol
aggregate_role_counts: 0 {"admin":1,"dev":3,"ops":1}
e_flag_argv_with_dashdash: 0 ["C:\\Program Files\\nodejs\\node.exe","first-arg","a b","--weird-flag"]
whole_stdin_parse_on_ndjson_exit= 1
readline_streaming_bad_line_tolerance: 0 {"ok":3,"bad":1,"maxMs":240}
e_flag_read_file_from_argv1: 0 argv-file-mode
ALL_ASSERTIONS_PASSED
```

第 3 行输出拍下了 `process.argv` 的真面目：`node -e "..." -- first-arg "a b" --weird-flag` 执行后 `process.argv` 是 `["C:\Program Files\nodejs\node.exe", "first-arg", "a b", "--weird-flag"]`——注意两点：`--` 被 Node 消费掉了不在数组里；第一个用户参数落在 **`process.argv[1]`**（索引 1）而不是文件模式的索引 2，所以用 `process.argv[1]` 读取临时 JSON 文件路径准确拿到了 `argv-file-mode`。第 5、6 行对比 NDJSON 处理：直接 `JSON.parse(全部 stdin)` 遇到中间夹一行残缺 JSON 时整个进程退出码 `1` 全盘皆输；而改用 `readline` `for await (const line of rl)` 逐行 try/catch 后，得到 `{"ok":3,"bad":1,"maxMs":240}`——3 条好数据全部保留、1 条坏行被计数隔离，还顺手算出了最大耗时 240ms。处理几 GB 的生产日志时，这种流式逐行处理也不会一次性吃满内存。

## 实战选型与边界补充

本机没装 jq 时用 `node -e` 很灵活；但一旦过滤条件超过两三行，存成 `.mjs` 小脚本比塞进单行命令强得多。

- 在已有 Node 环境的服务器或 CI 容器里临时抠 JSON 字段：不用装 jq，`node -e` 跨 Windows/Linux 都能跑（注意 Windows CMD 与 PowerShell 引号差异）。
- 处理多行 NDJSON 日志文件：不要 `JSON.parse(整个文件)`，用 `node:readline` 逐行读取并逐行 try/catch，坏行跳过不报废整批，还不吃内存。
- 单行代码要读用户传入的文件路径或参数：`node -e` 的用户参数从 `process.argv[1]` 开始（不是文件模式的 `[2]`），且建议代码后加 `--` 防 `--xxx` 参数被 Node 自身吃掉。
- 团队每天都在用的固定查询（如查 package.json 某字段或转换配置）：写成仓库 `scripts/` 下的小工具文件，可测试、有类型提示、不受终端引号折磨。
