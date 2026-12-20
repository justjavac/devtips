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

## 本机实测

准备一个示例 JSON 文件 `data.json`：

```json
{"name":"devtips","tools":["git","node"],"active":true}
```

执行单行命令提取字段（在 Windows Git Bash 中测试）：

```bash
node -e 'const fs = require("node:fs"); const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(d.name, d.tools.length, d.tools.join(","));' data.json
```

本机实际输出：

```text
devtips 2 git,node
```

注意命令末尾的 `data.json`：在 `node -e` 中传入的额外位置参数，从 **`process.argv[1]`** 开始取（不是普通脚本常见的 `process.argv[2]`！）。因为 `-e` 模式没有脚本文件名占位，`process.argv[0]` 是 `node` 可执行文件路径，`process.argv[1]` 就直接是你传入的第一个自定义参数 `data.json`。

用 `node -p` 则可以把表达式返回值直接格式化输出：

```bash
node -p 'const fs = require("node:fs"); JSON.stringify(JSON.parse(fs.readFileSync("package.json", "utf8")).scripts, null, 2)'
```

这条命令会直接把当前项目 `package.json` 里的 `scripts` 字段格式化（带缩进）打印出来，非常方便快速查看某台陌生机器上有哪些 npm 脚本。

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
