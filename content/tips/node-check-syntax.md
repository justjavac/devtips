---
title: 'node --check：不运行代码也能提前查出语法错误'
slug: node-check-syntax
summary: 'node --check 只解析不执行 JS 文件，语法错误返回非零退出码，CI 预检神器。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['nodejs', 'cli']
---

有些脚本文件依赖特定环境变量、数据库连接或命令行参数，直接 `node script.js` 一跑就连数据库、改文件，一旦报错就留下一堆脏数据。但如果只是想在运行前确认「这个 JS 文件语法写得对不对、括号配没配对」，用 `node --check` 可以**只做语法解析，一行用户代码都不执行**。

## 基本用法

```bash
# 检查单个文件
node --check ./src/app.js

# ESM 模块（.mjs）同样支持
node --check ./src/server.mjs

# 在脚本/CI 里检查退出码
node --check ./src/app.js || exit 1
```

退出码约定很干净：**语法正确退出码为 `0` 且不输出任何内容；语法错误退出码为 `1`** 并打印出错文件路径、行号、插入符号（`^`）位置和具体的 `SyntaxError` 信息。

## 本机实测验证

在临时目录准备两个文件：

`bad.js`（故意在第 2 个键前多写了一个逗号）：
```javascript
const x = { a: 1,, b: 2 };
```

`good.mjs`（合法的 ESM 语法）：
```javascript
const x = { a: 1, b: 2 };
export default x;
```

在本机（Node.js `v26.13.1`）运行 `node --check`：

对 `bad.js` 的输出（stderr）与退出码：

```text
D:\Cache\temp\tmp.qeTAcs7HQw\bad.js:1
const x = { a: 1,, b: 2 };
                 ^

SyntaxError: Unexpected token ','
    at wrapSafe (node:internal/modules/cjs/loader:1900:18)
    at checkSyntax (node:internal/main/check_syntax:88:3)

bad exit=1
```

对 `good.mjs` 的结果：

```text
good exit=0
（无任何标准输出或错误输出）
```

可以看到 `node --check` 把出错的精确位置（第 1 行、第 18 个字符处的 `^` 指针）和错误类型（`Unexpected token ','`）直接指了出来，而且没有任何副作用执行发生。`good.mjs` 带 `export` 关键字因为是 `.mjs` 后缀（ESM 模式解析），也顺利通过了检查退出码为 0。

## 它与 `node -c` 和编辑器的区别

- **`-c` 是 `--check` 的短别名**：`node -c app.js` 与 `node --check app.js` 完全等价，在 Linux/macOS 手敲命令时少敲几个字符。
- **和 `node --print` / `node -e` 不同**：`--check` 绝不执行代码，即使代码顶层写了 `process.exit(1)` 或 `throw new Error('boom')`，语法合法时 `--check` 一样返回 `0`——它只负责看「文法是否合法」，不负责判断「运行时逻辑对不对」。

## 需要注意的两个边界

1. **`.js` 文件按什么模块模式解析**：Node 解析 `.js` 文件时会依据最近的 `package.json` 中的 `"type"` 字段决定按 CommonJS 还是 ESM 解析。在默认 `"type": "commonjs"`（或未设置）的目录里，如果 `.js` 文件写了顶层 `import`/`export` 但项目其实靠 bundler 打包，直接 `node --check` 可能报语法错误——改成 `.mjs` 后缀检查，或确保 `package.json` 里配置了正确的 `"type": "module"`。
2. **批量检查整个目录怎么办**：`node --check` 一次只接收一个文件参数（传多个文件会报多余参数错误）。要批量预检项目里的脚本文件，配合 shell 循环最方便（支持带空格路径）：
   ```bash
   find ./src -name "*.js" -o -name "*.mjs" | while IFS= read -r f; do
     node --check "$f" || { echo "Syntax check failed: $f"; exit 1; }
   done
   ```
   不过 `while` 子 shell 里的 `exit` 在管道循环中只退出子 shell，脚本更严谨的写法用进程替换：`while IFS= read -r f; do ... done < <(find ./src -name "*.js")`。放到 CI 里，这 10 行小脚本比把整个测试套件跑一遍快得多。
