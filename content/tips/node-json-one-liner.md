---
title: 'node -e / -p 单行处理 JSON：Windows 不用装 jq 也能查配置'
slug: node-json-one-liner
summary: 'node -e / node -p 配合 node:fs 读取 JSON，几行内提取字段、统计数量，跨平台通用。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
