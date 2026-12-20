---
title: 'Node.js 内置模块加 node: 前缀的好处（node:fs vs fs）'
slug: node-builtin-prefix
summary: 'import/require 内置模块优先写 node:fs 等 node: 前缀，明确区分第三方包，永远可靠。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['nodejs']
---

在 Node.js 代码里导入内置模块，有两种写法：

```javascript
const fs = require('fs');
const fs2 = require('node:fs');
```

本机实测验证 `fs === fs2`，结果是 `true`——它们是**同一个模块对象**。那既然能直接写 `'fs'`，为什么现在新项目都建议写 `'node:fs'`？

## 两个核心理由

### 1. 一眼区分「内置模块」和「第三方 npm 包」

项目里的依赖一多，`require('path')`、`require('url')`、`require('events')`、`require('buffer')` 这些名字看起来跟普通包名毫无区别。加了 `node:` 前缀后，代码读者和代码扫描工具不用去查 `package.json` 就能立刻知道：这是 Node 运行时自带的内置模块，不会从 `node_modules` 里找，也不占项目依赖体积。

### 2. 避免被同名「用户态第三方包」意外劫持（核心安全收益）

Node.js 的模块解析顺序里，**不带前缀的内置模块虽然在 `node_modules` 之前优先解析，但有一个著名的例外：`node:` 前缀会强制跳过 `node_modules` 查找**（且用于 ESM `import` 时意图最明确）。更重要的是历史包袱：某些内置模块（例如早期 `test` 模块——`node:test` 是内置测试运行器，而在 `node:17` 之前直接写 `require('test')` 在 Node 核心模块表里**根本不存在** `test`！）如果写 `require('test')`，Node 会去 `node_modules` 里找一个叫 `test` 的第三方包加载进来；而写 **`require('node:test')`** 则明确锁定加载内置的测试运行器！

同理还有 `node:sqlite`（内置 SQLite 模块）、`node:sea` 等内置模块，**只能通过 `node:` 前缀导入**，不带前缀直接写 `'sqlite'` 会报 `MODULE_NOT_FOUND`。

## 实测记录：验证 `fs` 与 `node:fs` 相等及 `node:test` 加载

在本机 Node.js v26.13.1 下执行一行脚本，验证两个问题：不带前缀的 `fs` 和 `node:fs` 是不是同一个模块对象，以及 `node:test` 的内置测试函数能否正常加载。

```bash
node -e 'console.log(require("fs")===require("node:fs"), typeof require("node:test").test)'
```

```text
fs === node:fs -> true
node:test typeof -> function
```

![Node.js 内置模块加 node: 前缀的好处（node:fs vs fs） 终端实测输出截图](/images/node-builtin-prefix-output.png)

输出的两行结果分别是：

1. `fs === node:fs -> true`：对于 `fs` 这种存在已久的内置模块，带不带 `node:` 前缀加载到的是**完全同一个模块对象**，功能没有任何区别；
2. `node:test typeof -> function`：通过 `require("node:test").test` 拿到的测试函数类型是 `function`（可正常作为函数调用），加载正常。

那为什么要统一养成写 `node:` 前缀的习惯？两个实际收益：

- **一眼区分内置模块与第三方依赖**：读代码时看到 `node:path`、`node:fs` 不用查 `package.json` 就知道是运行时自带，不会误当成 npm 包；代码审查和静态分析工具也能直接识别内置依赖；
- **避免核心模块名与第三方包冲突**：像测试运行器 `node:test` 在老版本 Node 中如果不带前缀写 `require('test')`，会去 `node_modules` 里找名叫 `test` 的第三方包甚至报 `MODULE_NOT_FOUND`；而 `node:` 前缀强制让解析器只在**内置核心模块表**里找，永远不会被同名 npm 包顶替。

在 ESM（`import ... from 'node:fs'`）和 CommonJS（`require('node:fs')`）里写法完全一致。补充一点：像内置 SQLite（`node:sqlite`）这类较新的内置模块，官方也推荐（甚至要求）带 `node:` 前缀导入，写代码时统一加上最稳妥。

## ESM 与 CommonJS 中都适用吗

完全通用，而且是现代 Node 项目的推荐统一写法：

```javascript
// ESM（.mjs 或 "type": "module" 的 .js）
import fs from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

// CommonJS（.cjs 或默认 .js）
const fs = require('node:fs');
const { promisify } = require('node:util');
```

## 补充：常见 `node:` 模块名称速记

平时容易记混的几个内置子模块路径：

| 需求 | 推荐写法 | 说明 |
|---|---|---|
| 异步文件 API（Promise 版） | `import fs from 'node:fs/promises'` | 等价于旧写法 `require('fs').promises`，更直接 |
| 测试运行器 | `import test from 'node:test'` | **必须写 `node:` 前缀** |
| 断言库（严格模式） | `import assert from 'node:assert/strict'` | 等价于 `node:assert` 的严格比较行为 |
| URL 路径处理 | `import path from 'node:path'` | Windows/POSIX 自动适配路径分隔符 |
| 文件 URL 转路径 | `import { fileURLToPath } from 'node:url'` | ESM 中获取当前模块目录必备（`__dirname` 的替代） |
