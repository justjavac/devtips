---
title: registerHooks 虚拟 ESM 模块加载与钩子契约实测
slug: node-module-registerhooks-virtual-module
summary: registerHooks 自造钩子对象返回须带短路标记为真，后注册的钩子先执行。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-01'
publishedAt: '2026-09-01'
tags:
- nodejs
- esm
- modules
- hooks
---

在 Node.js 里用 `node:module` 的 `module.registerHooks` 做模块 Mock 或在内存里挂载虚拟 ES 模块时，同步 `resolve` 与 `load` 钩子的返回契约比直觉严格得多，短路标记、异步函数与 ESM 缓存规则只要错一处就会让动态导入失败或拿到旧模块。

先区分 Node 里两族容易混在一起的钩子注册 API。导入 `node:module` 后，`registerHooks` 与 `register` 都是函数，但它们面向不同模型：`registerHooks` 是同步钩子注册入口，注册的 `resolve` 和 `load` 回调在当前模块加载流程里同步执行并直接返回普通对象；而 `register` 面向的是异步 loader 链、通常配合独立 loader 线程或异步钩子使用。本篇主线只深入 `registerHooks`：`registerHooks(hooks)` 调用后返回一个对象类型的句柄，句柄上带有 `deregister` 方法（实测 `typeof handle.deregister` 为 `function`），调用它即可把这一组注册的钩子从加载链上摘除。另外实测 `registerHooks` 也接受空对象参数（不给回调时不拦截任何模块）。

两个钩子的分工与「委托下一棒」契约是透明拦截的基础。`resolve(specifier, context, nextResolve)` 的第一个参数 `specifier` 是 `import` 语句里写的原始说明符（比如一个自定义包名），要拦截它时返回描述对象如包含自定义协议 URL（例如以 `dtvirtual:` 开头的内存协议地址）、`format` 为 `module` 以及 `shortCircuit` 为 `true` 的对象；`load(url, context, nextLoad)` 收到的 `url` 就是 `resolve` 返回的那个 URL，匹配时直接返回带 `format: "module"`、内存里的 JS 源码字符串 `source` 以及 `shortCircuit: true` 的对象。而对于所有你不关心的普通模块（内置模块、磁盘上的 `.mjs` 文件、第三方包），务必显式写 `return nextResolve(specifier, context)` 或 `return nextLoad(url, context)` 把请求交还给链上的下一棒函数，这样钩子的存在对其余模块完全透明。

最后两个在官方简介里很少展开、但写测试必踩的运行机制是多钩子顺序与模块缓存。多个 `registerHooks` 句柄同时存在时执行顺序是「后进先出」（后注册的钩子被包在最外层、最先被调用），因此后注册的钩子拦截同名说明符的优先级更高；而 Node 的 ESM 模块缓存是按解析后的最终 URL 字符串键控的——同一 URL 第二次 import 时 `resolve` 仍会执行，但 `load` 不会再次运行，并且 `deregister()` 注销钩子并不会清空已经缓存好的模块命名空间。本篇在 Windows Node.js v26.13.1 上把这些行为连同精确错误码全部实机测出。

## 操作与核心参数

下面核心代码是纯内存 ESM 脚本（以 `.mjs` 运行即可，顶层支持 `await`，无需任何磁盘文件）：注册一个 `resolve` 与 `load` 钩子把虚拟包名映射到自定义协议 URL 并提供内存源码，动态 `import` 后验证导出常量与函数计算结果、确认内置 `node:path` 不受影响，再注销句柄验证虚拟说明符报模块找不到错误码，最后演示省略 `shortCircuit` 时的报错码。

```javascript
import * as mod from 'node:module';
import * as path from 'node:path';

const handles = [];
try {
  const h = mod.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'dt-demo-virtual') return { url: 'dtvirtual:demo_main', format: 'module', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'dtvirtual:demo_main') return { format: 'module', source: 'export const answer = 42; export const double = (n) => n * 2;', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  handles.push(h);

  const m = await import('dt-demo-virtual');
  console.log(`answer=${m.answer} double21=${m.double(21)}`);
  const p = await import('node:path');
  console.log('builtin_next_ok=' + (p.join('a', 'b') === path.join('a', 'b')));

  h.deregister();
  let codeAfter = 'NO_ERR';
  try { await import('dt-demo-virtual'); } catch (e) { codeAfter = e.code; }
  console.log('after_deregister_code=' + codeAfter);

  const h2 = mod.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'dt-demo-nosc') return { url: 'dtvirtual:demo_nosc', format: 'module' };
      return nextResolve(specifier, context);
    },
  });
  handles.push(h2);
  let noscCode = 'NO_ERR';
  try { await import('dt-demo-nosc'); } catch (e) { noscCode = e.code; }
  h2.deregister();
  console.log('no_shortcircuit_code=' + noscCode);
} finally {
  for (const h of handles) {
    try { h.deregister(); } catch {}
  }
}
```

| 实测行为与报错码边界 | 契约要求与默认值 | 实测行为与报错码边界 |
|---|---|---|
| `resolve(specifier, context, nextResolve)` | 解析钩子：把导入说明符映射到模块 URL；非拦截目标必须调 `nextResolve` 委托 | 拦截时返回含 `url`、`shortCircuit: true` 的普通对象；只返回字符串会报类型/返回属性错误码 |
| `load(url, context, nextLoad)` | 加载钩子：按 URL 提供源码；`source` 支持字符串、`ArrayBuffer` 或 TypedArray | 自造返回对象时 `format` 必填（缺省报 `ERR_UNKNOWN_MODULE_FORMAT`），`shortCircuit` 必须为 `true` |
| 钩子返回里的 `shortCircuit` 布尔字段 | 布尔值：自造钩子结果不委托给后续默认解析/加载时必须传 `true` | 自造对象不调 next 时省略或传 false 均抛 TypeError 与 ERR_INVALID_RETURN_PROPERTY_VALUE |
| 钩子回调的 `context` 上下文对象参数 | 普通对象：含 `conditions` 条件数组与 `parentURL` 等字段 | `conditions` 是数组（含 `node` 等解析条件字符串），`parentURL` 属性存在 |
| `nextResolve` / `nextLoad` 函数 | 第 3 个回调参数：链上的下一棒解析或加载函数 | 返回其调用结果可合法继续链式处理（由链包装层处理状态），直接裸返回 `undefined` 会报无 `code` 的 `TypeError` |
| `registerHooks` 回调同步性约束 | 钩子必须同步返回普通对象，不能写成 `async` 函数 | `async` 函数注册本身不报错，到 `import` 时才拒绝并抛 `ERR_INVALID_RETURN_PROPERTY_VALUE` |
| 句柄 `deregister()` 方法 | 注销当前句柄对应的整组 resolve 与 load 钩子 | 注销后原虚拟裸说明符报 `ERR_MODULE_NOT_FOUND`；已缓存的自定义 URL 直接再 import 仍命中缓存 |

## 构建插件原型在内存挂载虚拟配置模块

设想你在给一个内部工具链写构建插件原型：上游构建阶段生成了一份动态配置，希望业务代码能像引用普通包一样写 `import config from "dt:runtime-config"`（或命名导入其中的常量与函数），但在插件原型阶段你不想真的去 `node_modules` 里建包、也不想往磁盘写一个临时 `.mjs` 文件再去清理。与此同时，业务代码里还有几百处 `import` 内置模块和普通源码文件，它们必须完全照常工作；单元测试还要在同一进程里先后测试两套不同的配置实现。

用 `registerHooks` 实现非常干净。在测试或构建流程入口准备一个 `handles = []` 数组专门保存所有注册返回的句柄，然后调用 `mod.registerHooks` 传入 `resolve` 和 `load` 两个方法（方法简写或普通函数均可，注意不要加 `async`）。在 `resolve` 里先判断 `specifier` 是否等于我们的虚拟包名：命中时返回 `{ url: "dtvirtual:runtime-config", format: "module", shortCircuit: true }`（`url` 用自定义协议加唯一路径字符串充当模块身份，`shortCircuit: true` 阻止继续走默认包解析）；未命中时一律 `return nextResolve(specifier, context)`。在 `load` 里判断 `url === "dtvirtual:runtime-config"`：命中时返回 `{ format: "module", source: 你的源码字符串, shortCircuit: true }`，源码字符串里照常写 `export default {...}` 或 `export const ...`；未命中时一律 `return nextLoad(url, context)`。注册完成后，业务代码或测试用例直接 `await import("dt:runtime-config")` 就能拿到真实编译执行后的模块命名空间，导入导出函数也能直接调用；同时 `import("node:path")` 和通过 `pathToFileURL` 引入的真实 `.mjs` 文件都会经 `nextResolve`/`nextLoad` 正常走通。如果测试不同配置版本，有两个可叠加的做法：一是在测试之间调用句柄 `deregister()` 注销旧钩子后再注册新钩子；二是要注意 ESM 缓存规则——由于缓存按解析后的 `url` 键控，如果新旧两次解析映射到的是**同一个** URL，第二次 import 会命中模块缓存、拿到旧的命名空间且根本不会执行新的 `load` 函数！进阶脚本用计数器实测了同一 URL 两次 import 时 `resolve` 调了 2 次而 `load` 只调 1 次。所以在同一进程内测试不同源码内容时，最稳的办法是给每次测试用例分配不同的自定义 `url` 字符串（例如把用例编号拼进 URL 路径后缀里，像基础脚本里两个不同 URL 映射同名说明符那样彻底隔离缓存）。

收尾清理的标准模板是外层 `try/finally`：在 `try` 里执行所有 `await import` 测试与业务断言，在 `finally` 里遍历 `handles` 逐个调用 `h.deregister()`（包一层空捕获保护，本机实测对同一个句柄重复 `deregister` 也不会抛错），并清理测试临时目录。全部注销后再 `await import("node:path")` 做一次健康检查，确认钩子链已经还原干净，不会影响同进程后续其它测试文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import * as mod from 'node:module';
import * as path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const handles = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-rhooks-basic-'));

async function withHooks(hooks, fn) {
  const h = mod.registerHooks(hooks);
  handles.push(h);
  try {
    return await fn(h);
  } finally {
    try { h.deregister(); } catch {}
    const idx = handles.indexOf(h);
    if (idx >= 0) handles.splice(idx, 1);
  }
}

async function expectImportCode(spec) {
  try {
    await import(spec);
    return 'NO_ERR';
  } catch (e) {
    return e.code;
  }
}

async function cApiShape() {
  if (typeof mod.registerHooks !== 'function' || typeof mod.register !== 'function') return false;
  return await withHooks({}, async (h) => {
    return typeof h === 'object' && h !== null && typeof h.deregister === 'function';
  });
}

async function cVirtualExports() {
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-virtual-pkg-basic') {
        return { url: 'dtvirtual:pkg_basic_main', format: 'module', shortCircuit: true };
      }
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:pkg_basic_main') {
        return {
          format: 'module',
          source: 'export const answer = 42; export function add(a, b) { return a + b; }',
          shortCircuit: true,
        };
      }
      return next(url, ctx);
    },
  }, async () => {
    const m = await import('dt-virtual-pkg-basic');
    return m.answer === 42 && m.add(20, 22) === 42 && typeof m.add === 'function';
  });
}

async function cBuiltinNextResolve() {
  return await withHooks({
    resolve(spec, ctx, next) { return next(spec, ctx); },
    load(url, ctx, next) { return next(url, ctx); },
  }, async () => {
    const p = await import('node:path');
    const osm = await import('node:os');
    return typeof p.join === 'function' && p.join('a', 'b') === path.join('a', 'b') && typeof osm.platform === 'function';
  });
}

async function cRealFileNextLoad() {
  const fp = path.join(tmp, 'real_basic.mjs');
  fs.writeFileSync(fp, 'export const realVal = 77;\n', 'utf8');
  const href = pathToFileURL(fp).href;
  return await withHooks({
    resolve(spec, ctx, next) { return next(spec, ctx); },
    load(url, ctx, next) { return next(url, ctx); },
  }, async () => {
    const m = await import(href);
    return m.realVal === 77;
  });
}

async function cContextShape() {
  let captured = null;
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'node:os') captured = ctx;
      return next(spec, ctx);
    },
  }, async () => {
    await import('node:os');
    return captured !== null
      && typeof captured === 'object'
      && Array.isArray(captured.conditions)
      && captured.conditions.includes('node')
      && 'parentURL' in captured;
  });
}

async function cLifoOrder() {
  const order = [];
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'node:os') order.push('C_first');
      return next(spec, ctx);
    },
  }, async () => {
    return await withHooks({
      resolve(spec, ctx, next) {
        if (spec === 'node:os') order.push('D_second');
        return next(spec, ctx);
      },
    }, async () => {
      await import('node:os');
      return order.join(' -> ') === 'D_second -> C_first';
    });
  });
}

async function cLaterWinsAndFallback() {
  const mk = (u, who) => ({
    resolve(spec, ctx, next) {
      if (spec === 'dt-dup-basic') return { url: u, format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === u) return { format: 'module', source: `export const who = "${who}";`, shortCircuit: true };
      return next(url, ctx);
    },
  });
  const hC = mod.registerHooks(mk('dtvirtual:basic_dup_c', 'C'));
  handles.push(hC);
  const hD = mod.registerHooks(mk('dtvirtual:basic_dup_d', 'D'));
  handles.push(hD);
  try {
    const d1 = await import('dt-dup-basic');
    hD.deregister();
    const d2 = await import('dt-dup-basic');
    return d1.who === 'D' && d2.who === 'C';
  } finally {
    try { hD.deregister(); } catch {}
    try { hC.deregister(); } catch {}
    for (const hh of [hD, hC]) {
      const idx = handles.indexOf(hh);
      if (idx >= 0) handles.splice(idx, 1);
    }
  }
}

async function cDeregisterNotFound() {
  let insideOk = false;
  await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-dereg-check') return { url: 'dtvirtual:basic_dereg_target', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:basic_dereg_target') return { format: 'module', source: 'export const v = 1;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    const m = await import('dt-dereg-check');
    insideOk = m.v === 1;
  });
  const codeAfter = await expectImportCode('dt-dereg-check');
  return insideOk && codeAfter === 'ERR_MODULE_NOT_FOUND';
}

async function cCjsRequireThroughHooks() {
  const req = createRequire(import.meta.url);
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-cjs-virt-basic') return { url: 'dtvirtual:cjs_basic_mod', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:cjs_basic_mod') return { format: 'module', source: 'export const reqVal = 31;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    const r = req('dt-cjs-virt-basic');
    return r.reqVal === 31 && req('node:path').join('x', 'y') === path.join('x', 'y');
  });
}

async function cCleanStateAfterAll() {
  const codeBasic = await expectImportCode('dt-virtual-pkg-basic');
  const osm = await import('node:os');
  return handles.length === 0 && codeBasic === 'ERR_MODULE_NOT_FOUND' && typeof osm.platform() === 'string';
}

const checks = [
  ['api_functions_and_handle_shape', cApiShape],
  ['virtual_esm_exports_and_values', cVirtualExports],
  ['builtin_next_resolve_transparent', cBuiltinNextResolve],
  ['real_file_next_load_transparent', cRealFileNextLoad],
  ['context_conditions_and_parent_shape', cContextShape],
  ['hooks_lifo_stacking_order', cLifoOrder],
  ['later_hook_wins_and_fallback', cLaterWinsAndFallback],
  ['deregister_restores_module_not_found', cDeregisterNotFound],
  ['cjs_require_also_intercepted', cCjsRequireThroughHooks],
  ['all_deregistered_clean_environment', cCleanStateAfterAll],
];

try {
  const results = [];
  for (const [k, fn] of checks) {
    const v = await fn();
    results.push([k, v === true]);
  }
  const failed = results.filter(([, v]) => !v).map(([k]) => k);
  if (failed.length > 0 || results.length !== 10) {
    console.error('FAILED: ' + failed.join(','));
    process.exit(1);
  }
  for (const [k] of results) console.log(`${k}=true`);
} finally {
  for (const h of handles) {
    try { h.deregister(); } catch {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
api_functions_and_handle_shape=true
virtual_esm_exports_and_values=true
builtin_next_resolve_transparent=true
real_file_next_load_transparent=true
context_conditions_and_parent_shape=true
hooks_lifo_stacking_order=true
later_hook_wins_and_fallback=true
deregister_restores_module_not_found=true
cjs_require_also_intercepted=true
all_deregistered_clean_environment=true
```

![registerHooks 虚拟 ESM 模块加载与钩子契约实测 终端实测输出截图](/images/node-module-registerhooks-virtual-module-output.png)

基础脚本按顺序串行执行 10 个异步检查（刻意不用 `Promise.all` 并行跑，避免不同测试组的钩子同时挂在链上互相干扰），输出 10 行全部以 `=true` 结尾。首行 `api_functions_and_handle_shape=true` 确认 `node:module` 上 `registerHooks` 与 `register` 都是函数（区分同步 `registerHooks` 与面向异步 loader 链的 `register`），并且调用 `registerHooks` 返回的对象满足 `typeof h` 为 `"object"`、非空且 `typeof h.deregister` 为 `"function"`。第 2 行 `virtual_esm_exports_and_values=true` 是整篇的核心场景：`resolve` 把自定义说明符映射到自定义协议 URL（带 `format` 为 `"module"`、`shortCircuit` 为 `true`），`load` 直接给内存里的 JS 源码字符串返回模块格式（同样带 `shortCircuit` 为 `true`），随后 `await import` 虚拟说明符成功拿到命名空间——导出数字精确等于 `42`，导出函数 `add(20, 22)` 调用结果也精确等于 `42`（`typeof add` 为 `"function"`）。整个过程磁盘上没有为这个虚拟模块创建任何文件，证明 `load` 返回的内存字符串被 Node 当作真实 ESM 源码编译并执行了。

第 3 到第 5 行验证「对非虚拟目标透明委托」与钩子回调的上下文结构。`builtin_next_resolve_transparent=true` 注册一组对任何请求都直接 `return next(spec, ctx)` 和 `return next(url, ctx)` 的透传钩子后，`await import("node:path")` 正常返回内置模块命名空间，`join` 函数存在且 `join("a", "b")` 的结果与直接静态导入的 `path.join("a", "b")` 完全一致，`node:os` 的 `platform` 也照常可用。`real_file_next_load_transparent=true` 在系统临时目录写一个内容为导出 `realVal`（值 `77`）的真实 `.mjs` 文件，用 `pathToFileURL(fp).href` 转成标准文件 URL 后动态 `import`，经由钩子委托后拿到的 `realVal` 精确等于 `77`——内置模块和磁盘真实模块只要委托给 `next`，加载路径完全不受干扰。`context_conditions_and_parent_shape=true` 在一次真实动态导入时截获了 `resolve` 收到的第 2 个参数 `context`：它是普通对象（`typeof` 为 `"object"`），其 `conditions` 属性满足 `Array.isArray`（我们的探针实测该条件数组里含有 `node`、`import` 等条件字符串），并且存在 `parentURL` 属性键。写条件分支时就可以利用 `context.conditions` 判断当前请求环境，用 `context.parentURL` 做调试来源追踪（但不要写死断言 `parentURL` 的绝对路径字符串）。

第 6 到第 8 行三连击验证多钩子组合与注销语义。`hooks_lifo_stacking_order=true` 先注册往共享数组推入 `C_first` 的钩子 C，后注册推入 `D_second` 的钩子 D（两者都调用 `next` 继续往下传），随后动态导入内置模块 `node:os`，数组最终拼成的字符串精确为 `D_second -> C_first`——后注册的 D 最先收到请求，D 调 `nextResolve` 时才轮到早注册的 C 执行，结果再逐层往回传（类似请求管道最外层包装先执行前置逻辑）。`later_hook_wins_and_fallback=true` 把这个顺序规则直接落到「拦截权」上：C 和 D 都拦截同一个虚拟说明符但分别指向两个**不同 URL**（一个导出 `C`、一个导出 `D`），第一次 `import` 拿到的是 `D`（后注册的 D 直接返回自定义结果不调 `next`，C 根本收不到这次请求）；随后只调用 `hD.deregister()` 注销 D，第二次 `import` 同一说明符就回落给仍在注册的 C 处理，拿到的是 `C`（因为前后解析到的 `url` 字符串不同，第二次加载的是另一个 URL 的模块，不会撞上第一个 URL 的 ESM 缓存）。`deregister_restores_module_not_found=true` 验证当负责某个虚拟说明符的唯一钩子被 `deregister()` 注销后，再 `await import` 这个原始虚拟说明符会被 Promise 拒绝（`await` 配合 `try/catch` 干净接住），捕获错误的 `e.code` 精确等于 `"ERR_MODULE_NOT_FOUND"`——默认包解析器收到不认识的裸包名，自然回退到标准的模块找不到错误，这证明 `deregister()` 即时生效且断言错误码比断言含路径的报错文案稳定得多。

最后两行验证跨模块体系拦截能力与全局清理后的环境状态。`cjs_require_also_intercepted=true` 用 `createRequire(import.meta.url)` 在 `.mjs` 中创建 CommonJS 的 `require` 函数，在 `registerHooks` 钩子开启期间用 `require` 加载我们映射的虚拟说明符，同样拿到了内存源码里导出的 `reqVal`（值 `31`）——说明在 Node v26.13.1 里 `registerHooks` 钩子不仅能看到 ESM `import()`，连 `require()` 的模块解析加载也会经过这条钩子链（而 `require("node:path")` 等普通内置模块经由委托完全正常）。`all_deregistered_clean_environment=true` 在所有测试段自己的 `try/finally` 清理完毕后再检查：脚本维护的 `handles` 句柄追踪数组长度精确为 `0`（全部已注销），此时再去 `import` 第 2 行用过的那个早期虚拟说明符得到的标准错误码是 `ERR_MODULE_NOT_FOUND`（证明早期钩子没残留），同时 `import("node:os")` 仍然正常返回平台函数。这套「句柄统一入数组 + 每段测试结束 `finally` 注销 + 末尾健康检查」的写法可以直接搬进项目的测试工具库里。

## 常见报错与排查对照

下表汇总了在 Node.js v26.13.1 使用 `registerHooks` 的高频报错与异常现象。这些错误多在动态 `import` 的 Promise 拒绝阶段触发，建议在导入处捕获并优先查看 `e.name` 与 `e.code`。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ERR_INVALID_RETURN_PROPERTY_VALUE` 提示 `shortCircuit` | 钩子自造返回对象时漏写 `shortCircuit` 或显式写了 `false`（又未调用 `next` 委托） | 自造结果对象里补上 `shortCircuit` 为 `true`；要继续走链则改为返回 `next` 调用结果 |
| `async` 钩子报 `ERR_INVALID_RETURN_PROPERTY_VALUE` | 把 `resolve` 或 `load` 写成了 `async` 函数导致返回 Promise 对象 | 去掉 `async` 关键字让钩子同步返回普通对象；`registerHooks` 是同步钩子接口 |
| `ERR_UNKNOWN_MODULE_FORMAT` 提示格式未知 | `load` 返回对象省略了 `format`，即使 `resolve` 里写了 `format` 也不够 | 确保 `load` 返回对象显式带上 `format`（如 `"module"`），不要只在 `resolve` 里给 |
| `TypeError` 且无 `e.code`（读 `shortCircuit` 报错） | `resolve` 或 `load` 写了裸 `return` 返回 `undefined`，未调用 `next` 委托 | 把「放行给下一个」的分支写成 `return next(spec, ctx)` 或 `return next(url, ctx)` |
| `ERR_MODULE_NOT_FOUND` 在注销钩子后出现 | 钩子已 `deregister`，裸虚拟说明符回落给默认解析器找不到同名安装包 | 属于预期生命周期表现；确认注销时机符合预期，测试后未用到的导入不要继续发起 |
| 改了 `load` 源码但 `import` 仍拿到旧模块内容 | 不同说明符解析到了同一个已加载过的 URL，命中 ESM 模块映射缓存跳过 `load` | 测试不同实现时为每次用例使用互不相同的 `url` 字符串，或换进程隔离模块缓存 |

## 返回契约报错码、模块缓存与注销边界深测

进阶脚本用全新未缓存 URL 逐个隔离实测 `registerHooks` 的返回契约报错码：`shortCircuit` 缺失或显式为 `false`、`async` 钩子在导入阶段报错、字符串返回值与数字源码、裸返回 `undefined`、缺 `format` 的真实异常类型，再深入模块缓存计数、基于 `next` 的源码改写与注销后三种导入路径的不同结局。

```javascript
import * as mod from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const handles = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-rhooks-adv-'));

async function withHooks(hooks, fn) {
  const h = mod.registerHooks(hooks);
  handles.push(h);
  try {
    return await fn(h);
  } finally {
    try { h.deregister(); } catch {}
    const idx = handles.indexOf(h);
    if (idx >= 0) handles.splice(idx, 1);
  }
}

async function captureErrorInfo(fn) {
  try {
    await fn();
    return { name: 'NO_ERR', code: 'NO_ERR' };
  } catch (e) {
    return { name: e.name, code: e.code };
  }
}

async function cResolveNoShortCircuit() {
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-nosc-res') return { url: 'dtvirtual:adv_nosc_res_url', format: 'module' };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_nosc_res_url') return { format: 'module', source: 'export const val = 1;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    const info = await captureErrorInfo(() => import('dt-adv-nosc-res'));
    return info.name === 'TypeError' && info.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE';
  });
}

async function cLoadNoShortCircuit() {
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-nosc-load') return { url: 'dtvirtual:adv_nosc_load_url', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_nosc_load_url') return { format: 'module', source: 'export const val = 1;' };
      return next(url, ctx);
    },
  }, async () => {
    const info = await captureErrorInfo(() => import('dt-adv-nosc-load'));
    return info.name === 'TypeError' && info.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE';
  });
}

async function cLoadExplicitShortCircuitFalse() {
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-sc-false') return { url: 'dtvirtual:adv_sc_false_url', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_sc_false_url') return { format: 'module', source: 'export const val = 1;', shortCircuit: false };
      return next(url, ctx);
    },
  }, async () => {
    const info = await captureErrorInfo(() => import('dt-adv-sc-false'));
    return info.name === 'TypeError' && info.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE';
  });
}

async function cAsyncHooksRejectedAtImport() {
  let regResOk = false;
  let regLoadOk = false;
  const infoRes = await withHooks({
    resolve: async (spec, ctx, next) => {
      if (spec === 'dt-adv-async-res') return { url: 'dtvirtual:adv_async_res_url', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
  }, async () => {
    regResOk = true;
    return await captureErrorInfo(() => import('dt-adv-async-res'));
  });
  const infoLoad = await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-async-load') return { url: 'dtvirtual:adv_async_load_url', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load: async (url, ctx, next) => {
      if (url === 'dtvirtual:adv_async_load_url') return { format: 'module', source: 'export const val = 1;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    regLoadOk = true;
    return await captureErrorInfo(() => import('dt-adv-async-load'));
  });
  return (
    regResOk
    && regLoadOk
    && infoRes.name === 'TypeError'
    && infoRes.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE'
    && infoLoad.name === 'TypeError'
    && infoLoad.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE'
  );
}

async function cBadReturnShapes() {
  const infoStr = await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-bad-str') return 'dtvirtual:bad_string_url';
      return next(spec, ctx);
    },
  }, async () => {
    return await captureErrorInfo(() => import('dt-adv-bad-str'));
  });

  const infoNumSrc = await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-num-src') return { url: 'dtvirtual:adv_num_src_url', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_num_src_url') return { format: 'module', source: 12345, shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    return await captureErrorInfo(() => import('dt-adv-num-src'));
  });

  return (
    infoStr.name === 'TypeError'
    && infoStr.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE'
    && infoNumSrc.name === 'TypeError'
    && infoNumSrc.code === 'ERR_INVALID_RETURN_PROPERTY_VALUE'
  );
}

async function cBareUndefinedResolve() {
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-undef-ret') return undefined;
      return next(spec, ctx);
    },
  }, async () => {
    const info = await captureErrorInfo(() => import('dt-adv-undef-ret'));
    return info.name === 'TypeError' && info.code === undefined;
  });
}

async function cMissingLoadFormatRangeError() {
  const info1 = await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-nofmt-a') return { url: 'dtvirtual:adv_no_fmt_a', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_no_fmt_a') return { source: 'export const val = 1;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    return await captureErrorInfo(() => import('dt-adv-nofmt-a'));
  });

  const info2 = await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-nofmt-b') return { url: 'dtvirtual:adv_no_fmt_b', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_no_fmt_b') return { source: 'export const val = 2;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    return await captureErrorInfo(() => import('dt-adv-nofmt-b'));
  });

  return (
    info1.name === 'RangeError'
    && info1.code === 'ERR_UNKNOWN_MODULE_FORMAT'
    && info2.name === 'RangeError'
    && info2.code === 'ERR_UNKNOWN_MODULE_FORMAT'
  );
}

async function cModuleCacheResolveTwiceLoadOnce() {
  let resolveCalls = 0;
  let loadCalls = 0;
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-cache-mod') {
        resolveCalls++;
        return { url: 'dtvirtual:adv_cache_mod_url', format: 'module', shortCircuit: true };
      }
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_cache_mod_url') {
        loadCalls++;
        return { format: 'module', source: 'export const val = 555;', shortCircuit: true };
      }
      return next(url, ctx);
    },
  }, async () => {
    const c1 = await import('dt-adv-cache-mod');
    const c2 = await import('dt-adv-cache-mod');
    return c1 === c2 && c1.val === 555 && resolveCalls === 2 && loadCalls === 1;
  });
}

async function cLoadWrapsNextLoadMemoryOnly() {
  const fp = path.join(tmp, 'disk_wrap.mjs');
  const original = 'export const base = 10;\n';
  fs.writeFileSync(fp, original, 'utf8');
  const fileUrl = pathToFileURL(fp).href;
  return await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-wrap-file') return { url: fileUrl, shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === fileUrl) {
        const r = next(url, ctx);
        const src = r.source.toString() + '\nexport const wrapped = base + 5;\n';
        return { format: 'module', source: src, shortCircuit: true };
      }
      return next(url, ctx);
    },
  }, async () => {
    const m = await import('dt-adv-wrap-file');
    const diskNow = fs.readFileSync(fp, 'utf8');
    return m.base === 10 && m.wrapped === 15 && diskNow === original;
  });
}

async function cCacheVsSchemeAfterDeregister() {
  let insideOk = false;
  await withHooks({
    resolve(spec, ctx, next) {
      if (spec === 'dt-adv-cache-url-spec') return { url: 'dtvirtual:adv_cached_unique_001', format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url === 'dtvirtual:adv_cached_unique_001') return { format: 'module', source: 'export const answer = 88;', shortCircuit: true };
      return next(url, ctx);
    },
  }, async () => {
    const m = await import('dt-adv-cache-url-spec');
    insideOk = m.answer === 88;
  });

  const cachedDirect = await import('dtvirtual:adv_cached_unique_001');
  const newUrlInfo = await captureErrorInfo(() => import('dtvirtual:adv_never_loaded_002'));
  const specInfo = await captureErrorInfo(() => import('dt-adv-cache-url-spec'));

  return (
    insideOk
    && cachedDirect.answer === 88
    && newUrlInfo.code === 'ERR_UNSUPPORTED_ESM_URL_SCHEME'
    && specInfo.code === 'ERR_MODULE_NOT_FOUND'
  );
}

const checks = [
  ['resolve_missing_shortcircuit_fqid_code', cResolveNoShortCircuit],
  ['load_missing_shortcircuit_fqid_code', cLoadNoShortCircuit],
  ['load_explicit_shortcircuit_false_code', cLoadExplicitShortCircuitFalse],
  ['async_hooks_rejected_at_import_code', cAsyncHooksRejectedAtImport],
  ['bad_return_string_and_source_codes', cBadReturnShapes],
  ['bare_undefined_resolve_typeerror_no_code', cBareUndefinedResolve],
  ['load_missing_format_range_error_code', cMissingLoadFormatRangeError],
  ['module_cache_resolve_twice_load_once', cModuleCacheResolveTwiceLoadOnce],
  ['load_wraps_nextload_source_memory_only', cLoadWrapsNextLoadMemoryOnly],
  ['cached_url_and_scheme_after_deregister', cCacheVsSchemeAfterDeregister],
];

try {
  const results = [];
  for (const [k, fn] of checks) {
    const v = await fn();
    results.push([k, v === true]);
  }
  const failed = results.filter(([, v]) => !v).map(([k]) => k);
  if (failed.length > 0 || results.length !== 10) {
    console.error('FAILED: ' + failed.join(','));
    process.exit(1);
  }
  for (const [k] of results) console.log(`${k}=true`);
} finally {
  for (const h of handles) {
    try { h.deregister(); } catch {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
resolve_missing_shortcircuit_fqid_code=true
load_missing_shortcircuit_fqid_code=true
load_explicit_shortcircuit_false_code=true
async_hooks_rejected_at_import_code=true
bad_return_string_and_source_codes=true
bare_undefined_resolve_typeerror_no_code=true
load_missing_format_range_error_code=true
module_cache_resolve_twice_load_once=true
load_wraps_nextload_source_memory_only=true
cached_url_and_scheme_after_deregister=true
```

前三行把 `shortCircuit` 从「推荐写法」升级为「硬性返回契约」讲清楚。`resolve_missing_shortcircuit_fqid_code=true` 让 `resolve` 对全新说明符返回包含 `url` 与 `format: "module"` 但**不带 `shortCircuit`** 的对象（`load` 本身带了 `shortCircuit: true`）：动态 `import` 拒绝，捕获对象 `name` 精确为 `TypeError`、`code` 精确为 `ERR_INVALID_RETURN_PROPERTY_VALUE`（探针打印的错误首行明确指出期望 `resolve` 钩子的 `shortCircuit` 返回 `true` 但拿到的是 `undefined`）。`load_missing_shortcircuit_fqid_code=true` 对称测试 `load`：`resolve` 正常带 `shortCircuit: true` 把说明符映射到一个**从未加载过的全新 URL**，`load` 返回 `{ format: "module", source: ... }` 但省略 `shortCircuit`，结果同样抛 `TypeError` 和 `ERR_INVALID_RETURN_PROPERTY_VALUE`。`load_explicit_shortcircuit_false_code=true` 进一步把 `load` 返回里的 `shortCircuit` 显式写成布尔 `false`（同样不调用 `next`）：依然抛 `TypeError` 与 `ERR_INVALID_RETURN_PROPERTY_VALUE`（错误文案指出期望 `true` 但拿到 `boolean (false)`）。三行合起来给出精确结论：**在 `registerHooks` 里只要不是通过调用 `next` 继续传递链，而是自己构造普通对象返回，就必须把 `shortCircuit` 设为 `true`**——`false` 不是「处理完再交给下一棒」的开关（链式推进是靠你主动调用 `nextResolve`/`nextLoad` 实现的），省略同样不被接受。

第 4 到第 7 行展示另外五种参数或返回形态错误的精确报错阶段与错误码。`async_hooks_rejected_at_import_code=true` 把最容易误导人的地方拆成两步断言：先验证把 `async resolve` 和 `async load` 传给 `registerHooks` 时**注册动作本身不抛错**（两个 `regOk` 标志都在 `withHooks` 体内成功置为真）；随后实际执行 `await import` 时，两个钩子都在导入阶段以 Promise 拒绝方式失败，`name` 都是 `TypeError`、`code` 都是 `ERR_INVALID_RETURN_PROPERTY_VALUE`。原因是 `async` 函数返回的是 Promise 实例，Node 同步钩子结果校验器直接读取这个 Promise 上的 `shortCircuit` 属性——值自然是 `undefined`，于是立刻以「`shortCircuit` 不符合预期」报错；我们额外在探针里让 `async resolve` 在函数体内部返回带 `shortCircuit: true` 的对象也复现了同样错误码，因为包在 Promise 里面根本没被解开。`bad_return_string_and_source_codes=true` 验证两类返回形状错误：`resolve` 直接返回一个 URL 字符串（很多 loader API 支持返回字符串，但 `registerHooks` 期望对象——字符串原始值取 `shortCircuit` 同样得到 `undefined`）触发 `TypeError` 和 `ERR_INVALID_RETURN_PROPERTY_VALUE`；`load` 返回的 `source` 传数字 `12345`（同时给了 `shortCircuit: true`）也触发同一错误码 `ERR_INVALID_RETURN_PROPERTY_VALUE`（错误文案明确列出 `source` 允许的类型是字符串、`ArrayBuffer` 或 `TypedArray`——我们另用 `Buffer.from` 实测传入二进制源码字符串成功导出目标值，因为 `Buffer` 本身就是 `Uint8Array` 类型的 TypedArray）。`bare_undefined_resolve_typeerror_no_code=true` 验证 `resolve` 里写裸 `return undefined` 且不调 `next` 的行为：导入以 `TypeError` 拒绝，但 **`e.code` 是 `undefined`**（没有标准 Node 错误码字符串，因为错误发生在 Node 内部代码直接读取 `undefined` 值的 `shortCircuit` 属性抛出的原生 TypeError，消息为不能读取 undefined 的 `shortCircuit` 属性），这就是为什么不能写「无返回即放行」的裸返回习惯。`load_missing_format_range_error_code=true` 测了两种省略 `format` 的组合——第一种 `resolve` 给了 `format: "module"` 但 `load` 没给，第二种 `resolve` 和 `load` 都没给——两者的拒绝结果完全一致：异常名 `RangeError`（注意是 `RangeError` 而非 `TypeError`！），错误码 `ERR_UNKNOWN_MODULE_FORMAT`。结合第 9 行实测通过的反向组合（`resolve` 不给 `format` 而 `load` 给 `format` 为 `"module"` 成功执行），可以直接下结论：**决定模块编译格式的 `format` 必须在 `load` 返回结果里给出，`resolve` 里的 `format` 替代不了它**。

第 8、第 9 两行把 ESM 缓存键与基于 `next` 的源码改写插件模式彻底跑通。`module_cache_resolve_twice_load_once=true` 在钩子内部只在命中我们指定说明符和 URL 的分支里分别累加 `resolveCalls` 与 `loadCalls` 计数器，然后连续两次 `await import` 同一个说明符：最终命名空间对象用 `===` 比较为**真**（前后两次返回的是同一个对象引用），导出值为预期的 `555`，而计数器精确为 **`resolveCalls` 等于 `2`、`loadCalls` 等于 `1`**。原因清晰透明：每次 `import(说明符)` 都必须先调 `resolve` 把说明符解析成 URL（所以 `resolve` 跑 2 次），但第 2 次解析得到的 URL 字符串已经存在于 Node 的 ESM 模块映射缓存里了，加载阶段直接取缓存模块而跳过 `load`（所以 `load` 只跑 1 次、模块顶层代码也只执行 1 次）。理解这一点还能避开一个极隐蔽的测试假阳性：如果你测试某个新 `load` 写法时，它的 `url` 恰好是前面测试已经 import 过的文件 URL 或自定义 URL，那么因为命中缓存，`load` 压根不会被调用——即便 `load` 写法有错测试也会「假通过」。这也是我们进阶脚本里每个用例都坚持分配全新唯一 URL 字符串的原因。

`load_wraps_nextload_source_memory_only=true` 演示生产级代码转换插件的标准写法——链式读取真实文件源码再在内存中包装：磁盘临时文件里只写了导出 `base` 为 `10` 的一行代码；`resolve` 把自定义说明符映射到这个文件的 `file:` URL（这里特意只返回 `url` 与 `shortCircuit: true` 省略 `format`，由 `load` 负责格式）；`load` 命中该 `url` 时**先同步调用 `const r = next(url, ctx)`**（委托下一个加载器去磁盘读出真实文件内容），把 `r.source.toString()`（字符串直接返回、Buffer 转成 UTF-8 字符串）后面拼接一段引用 `base` 的新导出语句，再返回 `{ format: "module", source: 拼接后的源码, shortCircuit: true }`（因为我们自造了新结果对象返回而非直接返回 `r`，所以显式补上 `shortCircuit: true`）。结果 `import` 拿到的模块里既有原始文件的 `base`（等于 `10`），又有包装代码新增的导出值（等于 `base` 加 `5` 即 `15`），并且事后重新读取磁盘文件内容逐字符比对仍是**完全没变的原始内容**——源码注入只发生在内存编译输入上，磁盘源文件零污染。最后一行 `cached_url_and_scheme_after_deregister=true` 用「三岔口实验」划清 `deregister()` 与 ESM 缓存各自的势力范围：先在钩子生效时成功导入映射到自定义 URL 的模块（`answer` 为 `88`），随后注销钩子，再分别发起三种 `import`：第一种直接 `import` **刚才已经加载过的那个完整自定义 URL**，竟然仍然成功返回 `answer` 为 `88`——因为它是绝对 URL，默认 `resolve` 直接放行，且模块已存在于缓存中，`load` 不会被调用（`deregister()` 只摘除钩子，**不清除 ESM 缓存**）；第二种 `import` 一个**从未加载过的同协议自定义 URL**，因为没有 `load` 钩子给源码、Node 默认加载器也不认识 `dtvirtual:` 协议，拒绝的错误码精确为 `ERR_UNSUPPORTED_ESM_URL_SCHEME`（注意这个错误码是 `ERR_UNSUPPORTED_ESM_URL_SCHEME` 而不是笼统猜测的其它码）；第三种 `import` 原来的**裸包说明符**，因为没有 `resolve` 钩子再把它映射成自定义 URL，默认按包名去 `node_modules` 找包失败，报 `ERR_MODULE_NOT_FOUND`。三条路径一正两反把「说明符解析」「URL 缓存查找」「默认 URL 协议加载」三个先后阶段划分得清清楚楚，也是理解 `registerHooks` 生命周期最完整的一张心智地图。

## 注意事项与适用边界

- `registerHooks` 回调必须同步返回带 `shortCircuit` 为 `true` 的对象，不要加 `async`；不调 `next` 就不能省略短路标记。
- 放行分支务必显式写 `return next(spec, ctx)` 或 `return next(url, ctx)`，裸 `return` 会抛 `code` 为 `undefined` 的 `TypeError`。
- `load` 返回对象必须带 `format`；`source` 只接受字符串、`ArrayBuffer` 或 TypedArray，虚拟 ESM 给字符串源码加 `module` 格式即可。
- ESM 缓存按解析后的 URL 键控且 `deregister()` 不清缓存：同进程测多份源码要给不同 `url` 字符串，句柄统一在 `finally` 注销。

