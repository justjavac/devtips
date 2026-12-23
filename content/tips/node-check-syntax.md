---
title: 'node --check：不运行代码也能提前查出语法错误'
slug: node-check-syntax
summary: 'node --check 只解析不执行 JS 文件，语法错误返回非零退出码，CI 预检神器。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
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

## 实测记录：语法错误与正常文件的退出码对比

准备两个文件：`broken.js` 里故意在对象字面量中多打了一个逗号，`valid.mjs` 是合法的 ESM 模块。分别运行 `node --check` 并捕获退出码：

```powershell
node --check broken.js
```

```text
D:\Cache\temp\dt-shots-29\node-check\broken.js:1
const cfg = { port: 8080,, host: "localhost" };
                         ^

SyntaxError: Unexpected token ','
[退出码 = 1]
```

```powershell
node --check valid.mjs
```

```text
(无输出) [退出码 = 0]
```

![node --check：不运行代码也能提前查出语法错误 终端实测输出截图](/images/node-check-syntax-output.png)

观察两组结果的差别：

- 对 `broken.js`：`node --check` 定位到出错行（第 1 行）并在出错列画了一个 `^` 指针指向多余逗号的位置，给出 `SyntaxError: Unexpected token ','`，最后**退出码为 1**。注意这里 Node 并未执行文件内容（没有发起请求、没有改文件），只做了语法解析；
- 对 `valid.mjs`：标准输出和标准错误都为空，**退出码为 0**。文件带 `export` 关键字因为是 `.mjs` 后缀按 ESM 解析，顺利通过。

在 CI 或提交前检查脚本里，`node --check` 是零副作用的预检手段。如果要批量检查整个 `src/` 目录下的 `.js` 文件，用下面这段能在 Git Bash 里直接跑的循环（处理了带空格路径并正确传递退出码）：

```bash
fail=0
while IFS= read -r f; do
  if ! node --check "$f" >/dev/null 2>&1; then
    echo "语法错误: $f"
    node --check "$f" 2>&1 | head -8
    fail=1
  fi
done < <(find src -name "*.js" -o -name "*.mjs")
[ "$fail" -eq 0 ] && echo "全部通过" || exit 1
```

一个容易踩的坑：`.js` 文件默认按 CommonJS 解析（除非最近的 `package.json` 里有 `"type": "module"`），如果普通 `.js` 文件写了顶层 `import`/`export` 并因此报错，先确认项目的模块类型配置是否与运行方式匹配。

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

## 常见报错与排查对照

`node --check` 是 CI 预检利器，但把它当成 linter 或类型检查器就会误判安全性。这几个边界先搞清楚：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| .js 文件里有顶层 await，node --check 报错，但改成 .mjs 就通过了 | --check 按模块类型规则解析文件：.mjs 固定按 ESM 解析，.cjs 固定按 CJS；.js 则看最近 package.json 的 "type" 字段（默认 commonjs） | 顶层 await 只允许在 ESM 中使用：要么改 .mjs，要么在包 package.json 加 "type":"module"，要么把 await 包进 async 函数 |
| node --check 返回 0，部署一跑却报 Cannot find module 或 ReferenceError | --check 只做语法解析（生成 AST），不解析模块图、不查找依赖文件是否存在，也不做变量作用域运行期检查 | 把 --check 定位为「语法门禁」，完整验证还要跑测试或做一次 dry-run / 构建打包 |
| --check 通过了某个带敏感配置初始化的文件，结果预检过程把生产环境写坏了 | 只有文件确实「被执行」才会有副作用——但如果你为了图省事把 node --check 写成了 node 执行，或者测试脚本误用了 node -r 加载文件，就会触发顶层代码 | 严格只用 node --check 传文件路径参数；下方脚本用「检查前后是否生成标记文件」证明 --check 阶段标记文件不会生成 |
| 检查 .vue、.svelte 或含 JSX/TS 类型注解的 .tsx 文件报 Unexpected token | --check 用的是 Node 原生 V8 解析器，不认未编译的 JSX 与大部分非 JS 语法（Node 26 对纯擦除型 .ts 类型擦除的支持也取决于版本与扩展名） | 单文件 JS 预检交给 node --check；框架 SFC 和 TSX 交给各自的编译器/esbuild/tsc --noEmit |
| 管道把代码传给 node --check 提示需要文件名，或想批量检查几百个文件嫌慢 | --check 支持从 stdin 读取源码（不带文件参数直接管道传入），但几百个文件逐个 spawn node 进程每次启动开销约 30~50ms | 少量文件用 stdin 检查很方便（如 echo 代码后经管道给 node --check）；大规模项目优先用构建器/esbuild 一次性 parse 或并行分批 spawn |

## 进阶实战：模块类型判定、零执行证明与「不查依赖」边界实测

这一段用一组子进程实验把 `node --check` 的能力边界画清楚：同一个带顶层 `await` 的 `.js` 放在 `type: module` 和 `type: commonjs` 两个包里退出码有何不同？检查一个「会写标记文件的脚本」后标记文件会不会出现？import 一个不存在的模块能不能通过检查？

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'checklab-'));

function check(file, args = []) {
  const r = spawnSync(process.execPath, ['--check', ...args, file], { cwd: work, encoding: 'utf8' });
  const cleanLines = (r.stderr || '').split(/\r?\n/).filter(l => l.trim() && !l.includes('Warning:') && !l.startsWith('Make sure') && !l.startsWith('Node.js v'));
  const synLine = cleanLines.find(l => l.includes('SyntaxError'));
  const firstErr = synLine || cleanLines.slice(-3).join(' | ');
  return { code: r.status, summary: firstErr };
}

try {
  const esmDir = path.join(work, 'esm-proj');
  const cjsDir = path.join(work, 'cjs-proj');
  fs.mkdirSync(esmDir, { recursive: true });
  fs.mkdirSync(cjsDir, { recursive: true });
  fs.writeFileSync(path.join(esmDir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(cjsDir, 'package.json'), '{"type":"commonjs"}');

  const topLevelAwait = 'const v = await Promise.resolve(42); console.log(v);\n';
  fs.writeFileSync(path.join(esmDir, 'app.js'), topLevelAwait);
  fs.writeFileSync(path.join(cjsDir, 'app.js'), topLevelAwait);
  fs.writeFileSync(path.join(cjsDir, 'app.mjs'), topLevelAwait);

  console.log('esm_js_with_tla=', check(path.join(esmDir, 'app.js')).code);
  const cjsTla = check(path.join(cjsDir, 'app.js'));
  console.log('cjs_js_with_tla=', cjsTla.code, cjsTla.summary.slice(0, 140));
  console.log('mjs_with_tla=', check(path.join(cjsDir, 'app.mjs')).code);

  const marker = path.join(work, 'SIDE_EFFECT_EXECUTED.txt');
  const sideEffectFile = path.join(work, 'side.mjs');
  fs.writeFileSync(sideEffectFile, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const sc = check(sideEffectFile);
  const markerAfterCheck = fs.existsSync(marker);
  spawnSync(process.execPath, [sideEffectFile], { cwd: work, encoding: 'utf8' });
  const markerAfterRun = fs.existsSync(marker);
  console.log(`pure_parse_proof check_exit=${sc.code} marker_after_check=${markerAfterCheck} marker_after_real_run=${markerAfterRun}`);
  if (sc.code !== 0 || markerAfterCheck !== false || markerAfterRun !== true) throw new Error('non-execution proof failed');

  const unresolved = path.join(work, 'unresolved.mjs');
  fs.writeFileSync(unresolved, "import { nope } from './does-not-exist-xyz.mjs';\nundefinedFunctionCall(nope);\n");
  console.log('unresolved_import_and_call_check_exit=', check(unresolved).code);

  const dupLet = path.join(work, 'dup.cjs');
  fs.writeFileSync(dupLet, 'let count = 1;\nlet count = 2;\n');
  const dup = check(dupLet);
  console.log('duplicate_let_check_exit=', dup.code, 'has_syntax_error=', dup.summary.includes('SyntaxError'));

  const stdinRes = spawnSync(process.execPath, ['--check'], { input: 'const ok = (a, b) => a + b;\n', encoding: 'utf8' });
  const stdinBad = spawnSync(process.execPath, ['--check'], { input: 'const = ;\n', encoding: 'utf8' });
  console.log(`stdin_check good_exit=${stdinRes.status} bad_exit=${stdinBad.status}`);

  if (cjsTla.code === 0 || check(path.join(esmDir, 'app.js')).code !== 0 || dup.code !== 1 || stdinRes.status !== 0 || stdinBad.status !== 1) {
    throw new Error('syntax check expectations failed');
  }
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
```

下面是真实跑出来的结果而非手写的示意：在 Node.js v26.13.1（通过 spawnSync 派生子进程验证退出码） 临时沙盒中执行该脚本退出码为 0，输出为：

```text
esm_js_with_tla= 0
cjs_js_with_tla= 1 SyntaxError: await is only valid in async functions and the top level bodies of modules
mjs_with_tla= 0
pure_parse_proof check_exit=0 marker_after_check=false marker_after_real_run=true
unresolved_import_and_call_check_exit= 0
duplicate_let_check_exit= 1 has_syntax_error= true
stdin_check good_exit=0 bad_exit=1
ALL_ASSERTIONS_PASSED
```

结果非常干净：同一句顶层 `await` 代码，放在 `"type":"module"` 目录下的 `.js` 中 `--check` 退出码是 `0`，放在 `"type":"commonjs"` 目录下退出码为 `1`（`SyntaxError: await is only valid in async functions and the top level bodies of modules`），而不管放在哪个目录 `.mjs` 都是 `0`——证明解析模式确实由包类型和扩展名决定。第 4 组「纯解析证明」最有说服力：`node --check side.mjs` 返回 `0` 后磁盘上 `marker_after_check=False`（标记文件没有生成），真正 `node side.mjs` 执行后才变成 `True`！同时 `unresolved_import_and_call_check_exit=0` 说明 import 不存在的文件路径、调用不存在的函数名这类问题 `--check` 一律放行。最后 stdin 模式也很顺手：往 `node --check` 的标准输入喂合法代码退出码 0、喂语法残缺代码退出码 1，适合编辑器「检查未保存的缓冲区内容」场景。

## 使用建议与替代方案

`node --check` 是极速语法门卫，不是类型检查器或模块解析器；明白它查什么不查什么才能把它放对位置。

- CI 快速拦截明显写坏的 JS（少括号、重复声明、CJS 里误写顶层 await）：跑 `node --check` 成本极低，文件生成/配置脚本提交前预检很合适。
- 编辑器检查用户尚未保存的缓冲区文本：把文本通过标准输入传给 `node --check`，无需落盘生成临时文件就能拿到退出码和行列报错。
- 想验证依赖路径是否存在、变量有没有定义或 TypeScript 类型错误：别指望 `--check`，跑真实的单元测试、构建器或 `tsc --noEmit`。
- 批量检查带 JSX/TSX 或框架单文件组件源码：不要直接喂给 `node --check`（原生 V8 解析器不认 JSX），交给项目现有的 bundler 或编译器做检查。
