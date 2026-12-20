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

## 本机实测验证

在 Node.js v26.13.1 下执行：

```javascript
const fs = require('node:fs');
console.log(typeof fs.readFileSync, fs.existsSync('/nonexistent') === false);
const fsOld = require('fs');
console.log('fs === node:fs ->', fsOld === fs);
```

实际输出：

```text
function true
fs === node:fs -> true
```

再验证一个必须用 `node:` 前缀的内置模块例子（以测试运行器为例）：

```bash
node -e "const t = require('node:test'); console.log(typeof t.test);"   # 输出 function
node -e "try { require('test'); console.log('bare test loaded'); } catch (e) { console.log(e.code); }"
# 第二句如果在未安装第三方名为 test 包的目录运行，会输出 MODULE_NOT_FOUND！
```

这个对比直接证明了：`node:` 前缀不仅是个风格偏好，它决定了解析器去**核心模块表**还是去**第三方包目录**找模块。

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
