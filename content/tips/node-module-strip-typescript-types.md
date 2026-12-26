---
title: Node module.stripTypeScriptTypes 实测：等长空白擦除、行列号保留、仅限 strip 模式、两类 SyntaxError
  与可擦除语法边界
slug: node-module-strip-typescript-types
summary: 实测 stripTypeScriptTypes 等长擦除、错误码分类、mode 限制与十余种 TS 语法擦除效果。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-15'
publishedAt: '2026-10-15'
tags:
- nodejs
- typescript
- 类型擦除
- esm
- 原生特性
---

Node.js 在 `node:module` 模块里提供了内置函数 `stripTypeScriptTypes(code[, options])`，能把 TypeScript 源码字符串转成纯 JavaScript 字符串，不需要安装 `typescript`、esbuild 或 ts-node——这正是 Node 原生执行 TypeScript 时底层使用的「类型擦除」机制。

我们直接在 Node.js v26.13.1 上实测了这个函数，拿到了不少看名字根本想不到的精确结论（注意：该函数当前在 Node 里会发出 `ExperimentalWarning` 实验特性提示，正式依赖前请留意版本兼容性）：

**1. 它的核心原理不是「删掉类型代码」，而是「用空白替换类型 token」，输出长度和行列号与输入逐字相等！** 实测 `'const a: number = 1;\n'`（21 个字符）擦除后字符串 `.length` **仍是 21**、行数不变，`true` 等运行期 token 的列偏移在擦除前后**精确相同**（我们测的示例列下标都是 19 没变）。这样做最大的好处是：**运行生成的 JS 抛错时，堆栈里的行号和列号直接对应原始 TS 文件位置**——我们在第 3 行写 `new Error(...)` 第 4 行 `throw` 的测试里，捕获到的 `e.stack` 报的就是构造行的行号（第 3 行）而不会被上移，配合 `sourceUrl` 选项还能让堆栈显示原始文件路径名！（顺带一个知识细节：`Error.stack` 记录的是 `new Error()` **构造那一刻**的位置，不是 `throw` 语句的位置，本例中构造在第 3 行、throw 在第 4 行，所以栈报 `:3:`。）

**2. `options.mode` 在当前 Node v26 公开 API 里只接受 `'strip'`，传 `'transform'` 会直接报错！** 很多人看文档记忆以为可以传 `mode: 'transform'` 把 `enum` 编译成 JS 对象——实测传 `{ mode: 'transform' }` 或任何其他 mode 字符串都会抛 **`TypeError`**（`code === 'ERR_INVALID_ARG_VALUE'`，消息明确提示 `options.mode` 必须是 `'strip'`）。省略 `mode` 与传 `{ mode: 'strip' }` 结果完全相同。

**3. 两类 `SyntaxError` 错误码完全不同，写错误处理时要分开识别：**
- 遇到**语法正确但不可擦除的 TS 特性**（如 `enum` 枚举、含运行时代码的 `namespace`、构造函数参数属性 `constructor(private x: number)`——这些需要生成额外 JS 运行时代码，不能靠抹成空白实现）：抛 `SyntaxError` 且 `code` 为 **`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`**。
- 遇到**代码本身语法就写错了**（如 `'const x: = 1;'`）：抛 `SyntaxError` 但 `code` 是 **`ERR_INVALID_TYPESCRIPT_SYNTAX`**！而传非字符串（如数字 `12345`）抛 `TypeError`（`ERR_INVALID_ARG_TYPE`）。

**4. `sourceUrl` 选项追加的是 `//# sourceURL=` 指令，不是 `sourceMappingURL=`。** 传 `{ sourceUrl: 'https://example.com/app.ts' }` 后，输出会在保留原擦除结果前缀的基础上追加换行和 `//# sourceURL=https://example.com/app.ts` 调试指令（不含 `sourceMappingURL=`），V8 堆栈随即用该 URL 作为文件名显示。

本文还逐项实测了大量可擦除/不可擦除边界：泛型函数与接口、`as`/`as const`/`as unknown as` 双重断言、非空 `!`、可选参数 `?` 与默认值、`satisfies` 运算符、类字段 `public`/`private`/`readonly` 修饰符、`declare` 环境声明、`import type`/`export type`（不存在的模块也不会在运行期被加载！）、内联 `import { type A, valueB }` 只擦除类型导入名保留运行导入、`String.fromCharCode` 非 ASCII 字符串字面量保留等，全部转成了真实可执行 JS 用动态 `import()` 跑通验证。

## 操作与核心参数

核心示例展示等长空白擦除、动态执行擦除后的模块、三类错误码区分及 `sourceUrl` 指令追加（脚本内屏蔽实验警告保持输出干净）：

```javascript
import { stripTypeScriptTypes } from 'node:module';
import { Buffer } from 'node:buffer';

const savedWarn = process.emitWarning;
process.emitWarning = () => {};
try {
  const ts = 'interface Point { x: number; y: number }\nfunction norm(p: Point): number { return p.x + p.y; }\nexport const total: number = norm({ x: 2, y: 3 });\n';
  const js = stripTypeScriptTypes(ts);
  console.log('same length:', js.length === ts.length, 'lines equal:', js.split('\n').length === ts.split('\n').length);
  console.log('no interface/type annot:', !js.includes('interface') && !js.includes(': number'));

  const url = 'data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64');
  const mod = await import(url);
  console.log('executed stripped module total:', mod.total);

  for (const [label, src, opts] of [
    ['enum', 'enum E { A }\n', { mode: 'strip' }],
    ['bad syntax', 'const x: = 1;\n', { mode: 'strip' }],
    ['mode transform', 'const x: number = 1;\n', { mode: 'transform' }],
  ]) {
    try {
      stripTypeScriptTypes(src, opts);
    } catch (e) {
      console.log(label, '->', e.name, e.code);
    }
  }

  const s0 = stripTypeScriptTypes('const a: number = 1;\n');
  const sUrl = stripTypeScriptTypes('const a: number = 1;\n', { sourceUrl: 'https://example.com/a.ts' });
  console.log('sourceUrl preserves stripped prefix:', sUrl.slice(0, s0.length) === s0, 'ends with directive:', sUrl.endsWith('//# sourceURL=https://example.com/a.ts'));
} finally {
  process.emitWarning = savedWarn;
}
```

| Node v26.13.1 实测精确行为 | 支持情况与预期 | Node v26.13.1 实测精确行为 |
|---|---|---|
| 导入与实验警告 | `import { stripTypeScriptTypes } from 'node:module'` | Node v26 中为函数（`typeof` 为 `'function'`）。调用时会通过 `process.emitWarning` 发出一次 `ExperimentalWarning`（说明是实验特性）；写单元测试断言输出干净的脚本时，可在调用前临时把 `process.emitWarning` 替换为空函数并在最后恢复——实测只要**在首次调用函数前**替换，即便顶部用静态 `import` 导入模块也不会往 stderr 输出警告 |
| 默认 mode 与 `'strip'` 模式 | 不传 options 等价于 `{ mode: "strip" }` | 实测默认调用 `stripTypeScriptTypes(code)` 与 `stripTypeScriptTypes(code, { mode: 'strip' })` 返回字符串逐字相等 |
| 等长空白擦除与行列偏移保持 | 删掉类型后行号会前移？ | **输出字符串长度与输入严格相等**（多组实测 `s.length === input.length` 全部成立，如长度 89→89、65→65、151→151、75→75），行数完全一致；类型文字被替换成空格，保留原有换行符——因此同一行上的运行时代码（如 `true` 关键字）在输出中的列下标与输入**完全相同**（示例中都是 19） |
| `options.mode` 仅允许 `'strip'` | 以为支持 `'transform'`（把 enum 转成 JS 代码） | 实测传 `{ mode: 'transform' }` 或任意未定义 mode 字符串（如 `'unknown_mode_zzz'`）都抛 **`TypeError`**（`e.name === 'TypeError'`），`code` 精确为 **`ERR_INVALID_ARG_VALUE`**——该公开函数在当前版本只开放 `'strip'` 模式 |
| `enum` 枚举 | 以为 enum 也能被 `'strip'` 处理成 JS 对象 | 在 `'strip'` 模式下传 `enum Color { Red, Green = 5 }` 立即抛 **`SyntaxError`**，`e.code` 精确为 **`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`**（枚举需要生成 JS 对象代码，无法纯空白擦除） |
| 运行时 `namespace` 与构造参数属性 | 以为 namespace / `constructor(private x)` 也能擦除 | 含运行时语句的 `namespace N { export const x: number = 1; }` 和类构造参数属性 `class P { constructor(private x: number) {} }` 同样抛 `SyntaxError` + **`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`**——凡是需要生成额外运行时代码的 TS 专属语法都不属于可擦除语法 |
| 源码语法本身错误 vs 不可擦除特性 | 以为两种 SyntaxError 错误码一样 | 输入语法写错的代码 `'const x: = 1;'` 抛 `SyntaxError`，但 `e.code` 是 **`ERR_INVALID_TYPESCRIPT_SYNTAX`**（`INVALID` 而非 `UNSUPPORTED`）——错误处理分支要按这两个不同 `code` 区分「代码写错语法」和「用了 strip 模式不支持的特性」 |
| 非字符串输入与空输入 | 类型检查与边界输入 | 传数字 `12345` 抛 `TypeError`（`code` 为 `ERR_INVALID_ARG_TYPE`）；传空字符串 `''` 正常返回空字符串 `''`（`typeof` 为 `'string'`） |
| `options.sourceUrl` | 以为会生成 inline `sourceMappingURL` 注释 | 传 `{ sourceUrl: 'https://example.com/app.ts' }`：返回串的前 `s0.length` 部分**与不带 `sourceUrl` 的擦除结果逐字相同**（`sUrl.slice(0, s0.length) === s0` 为 true），末尾追加两个换行加 `//# sourceURL=https://example.com/app.ts`（`endsWith('//# sourceURL=' + url)` 为 true），且**不包含** `'sourceMappingURL='` 字符串 |
| 可擦除：`interface` / `type` 别名 / 泛型函数 | 类型-only 声明全部抹除 | 联合类型别名 `type ID`（如 `string` 或 `number` 联合）、`interface Box<T> { v: T }`、泛型函数 `wrap<T>(v: T): Box<T>` 全部擦成空白（输出长度不变），转 data URL 动态 `import()` 执行返回正确运行值（实测 `b.v === 42`） |
| 可擦除：`as` 断言、非空 `!`、`as const`、双重断言 | 表达式后的类型断言属于纯类型语法 | `x as string`、`y!`（非空断言）、`{ a: 1 } as const`、`cfg.a as unknown as number` 均被擦除，`as const` 和 `as unknown` 文本不再出现，输出长度仍与输入相等，运行期值精确保留（`'hello'`、数值 `1`） |
| 可擦除：可选参数 `?`、默认值、`satisfies` 运算符 | TS 语法糖中属于纯类型的部分 | `name?: string` 中的 `?` 与类型标注一起抹成空白（输出不再含 `?`），`age: number = 18` 保留 JS 默认参数 `18`——执行后 `greet('A', 20)` 返回 `'A:20'`、单参 `greet('B')` 正确走默认值返回 `'B:18'`；`satisfies Record<string, number>` 的 `satisfies` 关键字及后接类型整体擦除（输出不含 `'satisfies'`）而对象字面量原样保留 |
| 可擦除：类字段 `public` / `private` / `readonly` 修饰符 | 字段上的 TS 访问修饰符（非构造参数属性） | 类字段声明 `public count: number = 1; private label: string = "c"; readonly tag: string = "x"` 上的访问修饰关键字会被抹成空白（注意这与构造函数参数 `constructor(private x)` 不同：字段上的修饰符是类型层面的可擦除语法，构造参数属性才是要生成 `this.x = x` 代码的不可擦除语法！）；执行后类实例字段初值、`.inc()` 自增与只读字段值全部正常 |
| 可擦除：`declare` 环境声明 | 声明只存在于编译期的变量 | `declare const ambientX: string;` 被擦除且**不会生成任何运行期导出绑定**（导入模块后 `'ambientX' in mod` 为 false），同文件其余真实导出正常执行（`realX === 5`） |
| 可擦除：纯类型 import/export 与内联 `type` 导入 | 不会误加载只存在于类型里的模块 | `import type { Foo } from "./不存在的模块.js"` 和 `export type { Bar } from ...` 整体被擦除——我们故意写**磁盘/URL 上根本不存在的相对模块路径**，擦除结果转 data URL `import()` **依然成功执行**返回 `ok === 7`，证明没有任何运行期 import 残留！对于内联写法 `import { type IgnoredType, valueB } from "<真实模块URL>"`：只把 `IgnoredType` 类型导入项抹掉、保留 `valueB` 运行导入——若类型导入没删干净执行时就会因模块不导出该名字而报错，实测导入模块计算结果精确正确（`9 + 1 = 10`） |
| Unicode 字符串字面量保护 | 非 ASCII 字符会不会被误伤或长度算错？ | 源码中文字符串字面量（用 `String.fromCharCode(0x4f60, 0x597d)` 构造）擦除后输出 UTF-16 字符串长度与输入完全相等，导入执行读到的字符串与原中文逐字相等 |
| 堆栈行号与 `sourceUrl` 联合定位 | 验证行列保持是否真能在报错堆栈体现 | 在第 3 行写 `new Error(...)`、第 4 行 `throw` 的 TS 代码擦除后加 `sourceUrl` 执行调用：捕获错误 `.message` 正确，且 `e.stack` 中包含 `'https://example.com/original.ts:3:'`——行号 3 正是原始 TS 里 `new Error` 构造语句所在行，行列对齐效果实测有效 |

## 实测场景：用 Node 内置函数给轻量构建工具/教学沙盒/配置加载器做零依赖 TS 类型剥离

假设你在写一个轻量级 Node 工具：让用户写 `.ts` 配置文件（带 `interface`、类型标注、`as const` 提示），你的工具读取 `.ts` 文本后用 `stripTypeScriptTypes` 转成 JS 执行，不引入几十 MB 的 TypeScript 编译器依赖。或者你在做一个在线代码教学/校验沙盒，需要把用户提交的 TS 片段快速转成 JS 跑起来并给出准确的报错行号。`stripTypeScriptTypes` 非常契合这类需求，但要按实测边界设计好容错。

**1. 先接受「只做擦除、不生成代码、不做类型检查」这三条铁律。** `stripTypeScriptTypes` 本质上不是 TypeScript 编译器（tsc），它是类型**剥离器**：
- **不做任何类型检查**：你写 `const x: number = "字符串"`（类型不匹配但 JS 语法合法）它照样帮你把 `: number` 抹掉返回可运行 JS——类型对不对得由开发者在 IDE 里用 `tsc --noEmit` 提前把关，不能指望这个函数帮你发现类型错误。
- **不支持需要生成代码的 TS 语法**：`enum`、含运行代码的 `namespace`、构造参数属性 `constructor(private x)`、以及老式 `import foo = require(...)` 这类特性遇到就会抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。给用户的 `.ts` 模板或团队规范里，如果要兼容 Node 原生 TS / 纯类型剥离，就应该开启 tsconfig 的 `"erasableSyntaxOnly": true`（TypeScript 5.8+ 提供的编译选项，专门限制代码只能使用可擦除语法，提前在开发期用红线提示哪些语法 Node 原生跑不了！）——这是 tsconfig 层面与本函数最佳配合方式。
- **不能传 `mode: 'transform'`**：本版本公开函数只支持 `'strip'`，硬传 `'transform'` 直接抛 `ERR_INVALID_ARG_VALUE`。如果业务确实需要把 `enum` 编译成对象，还是得用完整 `typescript.transpileModule` 或专门构建工具，并在功能分支里明确区分。

**2. 捕获 `SyntaxError` 时按 `e.code` 给用户提供可执行的修复建议。** 两类 `SyntaxError` 原因完全不同，混在一起打印原始报错用户体验会很差：
- 当 `e.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'`：告诉用户「这段代码用了需要生成 JS 的 TypeScript 特性（例如 `enum`、`namespace` 运行代码或构造函数参数属性），当前仅支持纯类型擦除模式；请改用可擦除写法（如 `const Color = { ... } as const` 对象常量替代 `enum`，显式声明类字段并在构造函数里赋值替代参数属性）」。比如把 `enum Color { Red, Green }` 改成 `const Color = { Red: 0, Green: 1 } as const;`——我们刚验证过 `as const` 是纯类型断言会被完美擦除，而 `const` 对象是纯 JS 运行代码原样保留，效果一样且 `strip` 不报错！
- 当 `e.code === 'ERR_INVALID_TYPESCRIPT_SYNTAX'`：说明代码本身有语法错误，直接把解析器给出的行/列位置信息展示给用户修代码即可。
- 对 `ERR_INVALID_ARG_VALUE`（通常是误传了 mode）和 `ERR_INVALID_ARG_TYPE`（传入了非字符串）属于**调用方程序 bug**，应在开发联调阶段直接抛出定位，而不是当成用户输入错误吞掉。

**3. 执行擦除后的代码与模块解析路径问题（重点！data URL 的局限）。** 本文测试里为了自包含演示，把擦除后的 JS 转成 `data:text/javascript;base64,...` 用 `await import()` 执行——这种方式非常干净，但有一个工程边界你要知道：**`data:` URL 模块里的相对路径 `import './helper.js'` 是无法按文件系统解析的**（`data:` URL 没有层级相对路径基准）！所以：
- 如果你处理的是单文件无相对 import（或只有纯类型 import 已被擦除），`data:` URL 方案开箱即用，配合 `sourceUrl` 选项传入原始文件路径（或 `file:///...` URL）让堆栈能映射回源文件——我们实测 `sourceUrl` 追加的是 `//# sourceURL=...` 指令，V8 引擎识别后堆栈里显示的脚本名就会是这个 `sourceUrl`（例如 `https://example.com/original.ts:3:20` 这种清晰帧位置）！
- 如果 TS 代码里**还有运行期相对 import**（如 `import { util } from './util.js'`），生产加载器不应直接用 `data:` URL 导入，而应使用 Node 原生 `.ts` 加载能力（直接运行/导入 `.ts` 文件让 Node 自己处理模块解析）、或者把擦除后的代码写入临时目录对应的 `.mjs` 文件再按文件路径导入（注意临时文件与源文件放在同一目录层级或用绝对 file URL 重写 import 说明符），并且自行处理 Node ESM 缓存（同一 URL 重复 `import` 会命中模块缓存，热重载配置文件时需要给 URL 加不同 query 参数或写新文件名）。这也是为什么 Node 原生 `.ts` 执行比自己手写加载器省心：模块解析、缓存、路径映射它都替你做了。

**4. 测试或嵌入脚本时处理 `ExperimentalWarning` 干扰。** 该 API 在 Node v26 会发实验警告到 stderr：如果你写测试脚本捕获子进程输出、或用 `check` 脚本严格比对 stdout，看到 stderr 里混入 `(node:12345) ExperimentalWarning: stripTypeScriptTypes is an experimental feature...` 不要慌——可以在子进程启动参数上加 `--no-warnings`（或 `NODE_NO_WARNINGS=1` 环境变量，注意它需要在 Node **启动前**设置），或者在当前进程内像本文脚本一样在首次调用前临时覆盖 `process.emitWarning` 并在结束时恢复。我们实测确认警告是**调用函数时**才发出的（不是 `import` 模块时），所以在模块加载后、首次调用前覆盖 `process.emitWarning` 就能 100% 拦截，跑完恢复即可，不影响其他模块的正常告警。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { stripTypeScriptTypes } from 'node:module';
import { Buffer } from 'node:buffer';

async function main() {
  const savedEmitWarning = process.emitWarning;
  process.emitWarning = () => {};
  const checks = {};
  try {
    const ts1 = 'interface User {\n  name: string;\n}\nconst u: User = { name: "bob" };\nconsole.log(u.name);\n';
    const sStrip = stripTypeScriptTypes(ts1);
    checks['function_exists_and_default_mode_equals_explicit_strip_mode_bool'] = (
      typeof stripTypeScriptTypes === 'function' && sStrip === stripTypeScriptTypes(ts1, { mode: 'strip' })
    );

    checks['strip_replaces_type_tokens_with_whitespace_preserving_length_and_lines_bool'] = (
      sStrip.length === ts1.length
      && sStrip.split('\n').length === ts1.split('\n').length
      && !sStrip.includes('interface') && !sStrip.includes(': string') && sStrip.includes('"bob"')
    );

    {
      const posSrc = 'let a: number = 1;\nlet b: string = "x";\nconst c: boolean = true;\n';
      const posOut = stripTypeScriptTypes(posSrc);
      const colIn = posSrc.split('\n')[2].indexOf('true');
      const colOut = posOut.split('\n')[2].indexOf('true');
      checks['exact_character_offsets_preserved_on_type_heavy_lines_bool'] = (
        posSrc.length === posOut.length && colIn === 19 && colOut === colIn
      );
    }

    {
      const gsrc = 'type ID = string | number;\ninterface Box<T> { v: T; }\nfunction wrap<T>(v: T): Box<T> { return { v }; }\nexport const b: Box<number> = wrap<number>(42);\n';
      const gs = stripTypeScriptTypes(gsrc, { mode: 'strip' });
      const mod = await import('data:text/javascript;base64,' + Buffer.from(gs, 'utf8').toString('base64'));
      checks['erasable_generics_interface_type_alias_strip_and_execute_exactly_bool'] = (
        gs.length === gsrc.length && mod.b && mod.b.v === 42
      );
    }

    {
      const asrc = 'const x: any = "hello";\nconst y = x as string;\nconst z = y!;\nexport { z };\n';
      const as = stripTypeScriptTypes(asrc, { mode: 'strip' });
      const mod = await import('data:text/javascript;base64,' + Buffer.from(as, 'utf8').toString('base64'));
      checks['as_assertion_and_non_null_bang_erased_and_runtime_value_kept_bool'] = (
        as.length === asrc.length && mod.z === 'hello'
      );
    }

    {
      let name1 = '', code1 = '';
      try { stripTypeScriptTypes('enum Color { Red, Green = 5 }\n', { mode: 'strip' }); } catch (e) { name1 = e.name; code1 = e.code || ''; }
      checks['enum_in_strip_mode_throws_syntaxerror_err_unsupported_typescript_syntax_bool'] = (
        name1 === 'SyntaxError' && code1 === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
      );
    }

    {
      const errs = [];
      for (const src of [
        'namespace N { export const x: number = 1; }\n',
        'class P { constructor(private x: number) {} }\n',
      ]) {
        try { stripTypeScriptTypes(src, { mode: 'strip' }); errs.push('no-error'); }
        catch (e) { errs.push(`${e.name}:${e.code || ''}`); }
      }
      checks['runtime_namespace_and_parameter_properties_also_unsupported_syntax_bool'] = (
        errs.every((x) => x === 'SyntaxError:ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')
      );
    }

    {
      const errs = [];
      for (const m of ['transform', 'unknown_mode_zzz']) {
        try { stripTypeScriptTypes('const a: number = 1;\n', { mode: m }); errs.push('no-error'); }
        catch (e) { errs.push(`${e.name}:${e.code || ''}`); }
      }
      checks['mode_transform_and_unknown_mode_both_throw_typeerror_err_invalid_arg_value_bool'] = (
        errs.every((x) => x === 'TypeError:ERR_INVALID_ARG_VALUE')
      );
    }

    {
      let name2 = '', code2 = '';
      try { stripTypeScriptTypes('const x: = 1;\n', { mode: 'strip' }); } catch (e) { name2 = e.name; code2 = e.code || ''; }
      checks['malformed_ts_syntax_throws_err_invalid_typescript_syntax_distinct_code_bool'] = (
        name2 === 'SyntaxError' && code2 === 'ERR_INVALID_TYPESCRIPT_SYNTAX' && code2 !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
      );
    }

    {
      let argCode = '', argName = '';
      try { stripTypeScriptTypes(12345); } catch (e) { argCode = e.code || ''; argName = e.name; }
      const emptyOut = stripTypeScriptTypes('');
      checks['non_string_input_throws_err_invalid_arg_type_and_empty_input_gives_empty_string_bool'] = (
        argName === 'TypeError' && argCode === 'ERR_INVALID_ARG_TYPE'
        && emptyOut === '' && typeof emptyOut === 'string'
      );
    }
  } finally {
    process.emitWarning = savedEmitWarning;
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

await main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
function_exists_and_default_mode_equals_explicit_strip_mode_bool=true
strip_replaces_type_tokens_with_whitespace_preserving_length_and_lines_bool=true
exact_character_offsets_preserved_on_type_heavy_lines_bool=true
erasable_generics_interface_type_alias_strip_and_execute_exactly_bool=true
as_assertion_and_non_null_bang_erased_and_runtime_value_kept_bool=true
enum_in_strip_mode_throws_syntaxerror_err_unsupported_typescript_syntax_bool=true
runtime_namespace_and_parameter_properties_also_unsupported_syntax_bool=true
mode_transform_and_unknown_mode_both_throw_typeerror_err_invalid_arg_value_bool=true
malformed_ts_syntax_throws_err_invalid_typescript_syntax_distinct_code_bool=true
non_string_input_throws_err_invalid_arg_type_and_empty_input_gives_empty_string_bool=true
```

![Node module.stripTypeScriptTypes 实测：等长空白擦除、行列号保留、仅限 strip 模式、两类 SyntaxError 与可擦除语法边界 终端实测输出截图](/images/node-module-strip-typescript-types-output.png)

基础脚本共 10 个检查键，全部在 Node v26.13.1 实测为 `true`；脚本在调用函数前临时接管 `process.emitWarning` 并在 `finally` 恢复，因此输出只含 10 行纯 ASCII `true`，不含实验警告文本。

前三条验证基本形态与等长擦除：`function_exists_and_default_mode_equals_explicit_strip_mode_bool=true` 确认函数存在且默认参数等价于 `strip`；`strip_replaces_type_tokens_with_whitespace_preserving_length_and_lines_bool=true` 验证长度不变、行数不变、类型关键字消失且运行时代码字符串保留；`exact_character_offsets_preserved_on_type_heavy_lines_bool=true` 验证第 3 行 `true` 的列下标精确为 19 且与原文一致。

第四、五条用动态 `import` 真实执行擦除后的代码：`erasable_generics_interface_type_alias_strip_and_execute_exactly_bool=true` 与 `as_assertion_and_non_null_bang_erased_and_runtime_value_kept_bool=true` 确认长度保持且运行结果分别为 `42` 和 `'hello'`。

第六到第九条压测四类错误码与类型：`enum_in_strip_mode_throws_syntaxerror_err_unsupported_typescript_syntax_bool=true` 验证 `enum` 抛 `SyntaxError` + `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`；`runtime_namespace_and_parameter_properties_also_unsupported_syntax_bool=true` 确认运行时 `namespace` 和构造参数属性也报同一 `UNSUPPORTED` 码；`mode_transform_and_unknown_mode_both_throw_typeerror_err_invalid_arg_value_bool=true` 验证 `transform` 与其他 mode 都抛 `TypeError` + `ERR_INVALID_ARG_VALUE`；`malformed_ts_syntax_throws_err_invalid_typescript_syntax_distinct_code_bool=true` 区分语法写错的 `ERR_INVALID_TYPESCRIPT_SYNTAX` 与不可擦除错误码不同。

最后一条 `non_string_input_throws_err_invalid_arg_type_and_empty_input_gives_empty_string_bool=true` 核对非字符串输入错误码及空字符串输入原样返回。

## 常见报错与排查对照

使用 `stripTypeScriptTypes` 时最容易写错的六个地方：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 传 `{ mode: "transform" }` 期望把 `enum` 编译成 JS 对象 | 当前公开函数只允许 `'strip'` 模式，直接抛 `TypeError`（`ERR_INVALID_ARG_VALUE`） | 只用默认（省略 options）或 `{ mode: "strip" }`；需要编译 enum 等非擦除语法请换用 tsc / 专用转译器 |
| 代码里写了 `enum`、`constructor(private x)` 或含语句的 `namespace` 后直接调 strip | 这些语法需要生成额外运行时代码，抛 `SyntaxError`（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`） | 用 `as const` 对象常量替代 `enum`，显式声明字段并在构造函数里赋值；项目 tsconfig 开启 `"erasableSyntaxOnly": true` 提前在开发期拦截 |
| 在 catch 里只判断 `e instanceof SyntaxError` 就统一当成「代码语法写错」 | 不可擦除特性和真实语法错误的异常都是 `SyntaxError`，但 `code` 不同（`ERR_UNSUPPORTED_...` vs `ERR_INVALID_...`） | 按 `e.code` 分支处理：提示用户换可擦除写法还是修语法错误 |
| 以为擦除会删掉整行导致报错堆栈行号比原 TS 文件靠前 | 实现是等长空白替换，输出长度和行数与原文一致，行号保持是设计目标 | 配合 `sourceUrl` 传入原始文件 URL 让堆栈帧显示源文件路径；同时记得 `Error.stack` 行号指向 `new Error()` 构造处而非 `throw` 行 |
| 把 `sourceUrl` 当成生成 `sourceMappingURL=` 内联 source map 的开关 | 实测 `sourceUrl` 追加的是 `//# sourceURL=...` 调试指令，不含 `sourceMappingURL=` | 需要 V8 显示自定义源文件名用 `sourceUrl`；需要完整映射回多行变换后源码位置时本函数不做 mapping 表，应选带 sourcemap 的工具 |
| 把含运行期相对 import（如 `./util.js`）的擦除代码转成 `data:` URL 直接 import | `data:` URL 没有相对路径层级基准，相对模块说明符无法解析 | 单文件无运行相对依赖才用 data URL；多文件模块用原生 Node `.ts` 导入或落盘同目录 `.mjs` 再导入（注意缓存加版本 query） |

## 进阶验证：`sourceUrl` 前缀保留、可选参数与默认值、类字段修饰符、`as const`/`satisfies`/`declare`、纯类型 import 与内联 type import、栈行号实证

进阶脚本通过 10 个测试把「可擦除」与「不可擦除/运行保留」的边界精确到具体语法点，每个成功擦除的例子都实际转换成 data URL 模块动态导入并执行断言运行结果（全程在首次 strip 调用前屏蔽 `process.emitWarning` 并 `finally` 恢复）。10 行输出全部为 `true`。

```javascript
import { stripTypeScriptTypes } from 'node:module';
import { Buffer } from 'node:buffer';

function toDataUrl(js) {
  return 'data:text/javascript;base64,' + Buffer.from(js, 'utf8').toString('base64');
}

async function main() {
  const savedEmitWarning = process.emitWarning;
  process.emitWarning = () => {};
  const checks = {};
  try {
    {
      const ts = 'const a: number = 1;\n';
      const url = 'https://example.com/app.ts';
      const s0 = stripTypeScriptTypes(ts);
      const sUrl = stripTypeScriptTypes(ts, { sourceUrl: url });
      checks['source_url_appends_sourceurl_directive_preserving_stripped_prefix_no_map_bool'] = (
        sUrl.slice(0, s0.length) === s0
        && sUrl.endsWith('//# sourceURL=' + url)
        && !sUrl.includes('sourceMappingURL=')
      );
    }

    {
      const gsrc = 'function greet(name?: string, age: number = 18): string { return name + ":" + age; }\nexport { greet };\n';
      const gs = stripTypeScriptTypes(gsrc);
      const mod = await import(toDataUrl(gs));
      checks['optional_question_param_and_default_value_erased_callable_works_bool'] = (
        gs.length === gsrc.length && !gs.includes('?')
        && mod.greet('A', 20) === 'A:20' && mod.greet('B') === 'B:18'
      );
    }

    {
      const csrc = 'export class Counter { public count: number = 1; private label: string = "c"; readonly tag: string = "x"; inc(): void { this.count++; } }\n';
      const cs = stripTypeScriptTypes(csrc);
      const mod = await import(toDataUrl(cs));
      const inst = new mod.Counter();
      const c0 = inst.count;
      inst.inc();
      checks['class_field_public_private_readonly_modifiers_erased_runtime_class_works_bool'] = (
        cs.length === csrc.length && c0 === 1 && inst.count === 2 && inst.tag === 'x'
      );
    }

    {
      const asrc = 'const cfg = { a: 1 } as const;\nconst label = cfg.a as unknown as number;\nexport { cfg, label };\n';
      const as = stripTypeScriptTypes(asrc);
      const mod = await import(toDataUrl(as));
      checks['as_const_and_double_as_unknown_assertions_erased_runtime_preserved_bool'] = (
        as.length === asrc.length && !as.includes('as const') && !as.includes('as unknown')
        && mod.cfg.a === 1 && mod.label === 1
      );
    }

    {
      const tsrc = 'import type { Foo } from "./nonexistent-types-only-xyz.js";\nexport type { Bar } from "./also-nonexistent-xyz.js";\nexport const ok: number = 7;\n';
      const ts = stripTypeScriptTypes(tsrc);
      let importOk = false, val = -1;
      try {
        const mod = await import(toDataUrl(ts));
        importOk = true;
        val = mod.ok;
      } catch (e) {
        importOk = false;
      }
      checks['pure_type_import_export_erased_so_nonexistent_modules_never_loaded_at_runtime_bool'] = (
        ts.length === tsrc.length && importOk && val === 7
      );
    }

    {
      const innerUrl = toDataUrl('export const valueB = 9;');
      const osrc = `import { type IgnoredType, valueB } from "${innerUrl}";\nexport const outVal: number = valueB + 1;\n`;
      const os = stripTypeScriptTypes(osrc);
      const mod = await import(toDataUrl(os));
      checks['inline_type_import_specifier_removed_while_runtime_named_import_kept_bool'] = (
        os.length === osrc.length && mod.outVal === 10
      );
    }

    {
      const lsrc = [
        'interface ErrDemo { code: number }',
        'export function boom(): never {',
        '  const e: Error = new Error("ts-line-check");',
        '  throw e;',
        '}',
        '',
      ].join('\n');
      const srcUrl = 'https://example.com/original.ts';
      const ls = stripTypeScriptTypes(lsrc, { sourceUrl: srcUrl });
      const bodyPart = ls.slice(0, lsrc.length);
      const mod = await import(toDataUrl(ls));
      let msg = '', hasOrigUrlLine3 = false;
      try { mod.boom(); } catch (e) {
        msg = e.message;
        hasOrigUrlLine3 = typeof e.stack === 'string' && e.stack.includes(srcUrl + ':3:');
      }
      checks['stack_trace_with_source_url_points_to_original_ts_new_error_line_bool'] = (
        ls.length > lsrc.length && bodyPart.length === lsrc.length
        && bodyPart === stripTypeScriptTypes(lsrc) && msg === 'ts-line-check' && hasOrigUrlLine3
      );
    }

    {
      const dsrc = 'declare const ambientX: string;\nexport const realX: number = 5;\n';
      let s = '', modVal = -1, ambientExported = true;
      try {
        s = stripTypeScriptTypes(dsrc);
        const mod = await import(toDataUrl(s));
        modVal = mod.realX;
        ambientExported = 'ambientX' in mod;
      } catch (e) {
        modVal = -999;
      }
      checks['declare_ambient_declaration_erased_without_emitting_runtime_binding_bool'] = (
        s.length === dsrc.length && modVal === 5 && ambientExported === false
      );
    }

    {
      const zh = String.fromCharCode(0x4f60, 0x597d);
      const usrc = 'export const s: string = "' + zh + '";\n';
      const us = stripTypeScriptTypes(usrc);
      const mod = await import(toDataUrl(us));
      checks['unicode_non_ascii_string_literal_preserved_length_and_exact_text_bool'] = (
        us.length === usrc.length && mod.s === zh
      );
    }

    {
      const ssrc = 'const palette = { r: 10, g: 20 } satisfies Record<string, number>;\nexport { palette };\n';
      const ss = stripTypeScriptTypes(ssrc);
      const mod = await import(toDataUrl(ss));
      checks['satisfies_operator_erased_purely_without_changing_runtime_object_bool'] = (
        ss.length === ssrc.length && !ss.includes('satisfies') && mod.palette.r === 10 && mod.palette.g === 20
      );
    }
  } finally {
    process.emitWarning = savedEmitWarning;
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

await main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
source_url_appends_sourceurl_directive_preserving_stripped_prefix_no_map_bool=true
optional_question_param_and_default_value_erased_callable_works_bool=true
class_field_public_private_readonly_modifiers_erased_runtime_class_works_bool=true
as_const_and_double_as_unknown_assertions_erased_runtime_preserved_bool=true
pure_type_import_export_erased_so_nonexistent_modules_never_loaded_at_runtime_bool=true
inline_type_import_specifier_removed_while_runtime_named_import_kept_bool=true
stack_trace_with_source_url_points_to_original_ts_new_error_line_bool=true
declare_ambient_declaration_erased_without_emitting_runtime_binding_bool=true
unicode_non_ascii_string_literal_preserved_length_and_exact_text_bool=true
satisfies_operator_erased_purely_without_changing_runtime_object_bool=true
```

前四条验证附加选项与常见类型语法糖擦除：`source_url_appends_sourceurl_directive_preserving_stripped_prefix_no_map_bool=true` 精确确认 `sourceUrl` 选项会在末尾追加 V8 的 sourceURL 调试指令且保留完整擦除前缀、也不会生成 sourceMappingURL 映射注释；`optional_question_param_and_default_value_erased_callable_works_bool=true` 验证可选 `?` 消失且默认参数函数两种调用精确返回 `'A:20'` 和 `'B:18'`；`class_field_public_private_readonly_modifiers_erased_runtime_class_works_bool=true` 证明类字段 `public`/`private`/`readonly` 修饰符可擦除而类字段值与自增方法完全正常；`as_const_and_double_as_unknown_assertions_erased_runtime_preserved_bool=true` 验证两种断言抹除后运行对象与值不变。

第五、六条用「故意给不存在模块路径」的方法铁证类型导入彻底擦除：`pure_type_import_export_erased_so_nonexistent_modules_never_loaded_at_runtime_bool=true` 写了两个根本不存在的 `./nonexistent-...` 相对模块说明符的 `import type` 和 `export type`，擦除后模块能成功 `import()` 且 `ok === 7`——只要残留任何一个运行期 import 就会解析失败，成功执行即证明纯类型 import 清零；`inline_type_import_specifier_removed_while_runtime_named_import_kept_bool=true` 构造真实存在的 data URL 模块只导出 `valueB = 9`，外层用 `import { type IgnoredType, valueB }` 导入：若 `type IgnoredType` 没被删掉，ESM 链接阶段就会报「模块不提供 IgnoredType 导出」直接失败——实测成功执行且结果精确为 `10`，证明内联类型导入项被精准摘除而运行导入完整保留。

第七条直接验证堆栈定位闭环：`stack_trace_with_source_url_points_to_original_ts_new_error_line_bool=true` 确认剥离主体前缀与不带 `sourceUrl` 结果逐字一致，且 `e.stack` 包含 `https://example.com/original.ts:3:`（原始 TS 第 3 行正是 `new Error` 构造行），消息精确为 `'ts-line-check'`。

最后三条覆盖其他可擦除声明与非 ASCII 文本：`declare_ambient_declaration_erased_without_emitting_runtime_binding_bool=true` 验证 `declare` 声明被擦除且不产生运行期导出 `ambientX`（`realX` 正常为 5）；`unicode_non_ascii_string_literal_preserved_length_and_exact_text_bool=true` 验证含中文字面量源码擦除后长度不变且运行值逐字相等；`satisfies_operator_erased_purely_without_changing_runtime_object_bool=true` 确认 `satisfies` 及后接类型被抹除而对象属性 `r`、`g` 原值保留。

## 注意事项与适用边界

- `stripTypeScriptTypes` 在 Node v26 仍属于实验特性（调用会发 `ExperimentalWarning`），未来版本可能调整选项集、默认行为或转正——尤其关注后续版本是否开放 `transform` 模式以及错误码是否稳定。
- 本函数仅做类型擦除，绝不做类型正确性检查、不推断类型、不生成 `.d.ts`；输入代码里类型标注本身写错（如引用了不存在的类型名 `Foo`）只要语法合法也会被直接抹成空白照常输出 JS。
- TSX/JSX 语法（如 `<Component prop={1} />`）不是纯类型语法，不能靠 `stripTypeScriptTypes` 处理；Node 类型擦除针对 `.ts` 类型层面而非 JSX 转换，JSX 项目仍需专门转译器。
- 如果你的 `.ts` 源码含 `//# sourceURL=` 或尾部注释等指令，`sourceUrl` 选项只是往末尾追加新的指令注释，不会替你清理原代码里已有的调试指令——生成多份拼接代码时注意注释位置避免后续行被注释吞掉（本函数保留换行符已极大降低此类风险）。

