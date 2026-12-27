---
title: syncBuiltinESMExports 同步 CJS 补丁到 ESM
slug: node-module-syncbuiltinesmexports
summary: syncBuiltinESMExports 零参无返回值，显式刷新内建 ESM 命名导出绑定。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-15'
publishedAt: '2026-08-15'
tags:
- nodejs
- esm
- cjs
- module
---

module.syncBuiltinESMExports 是 node:module 导出的零参数桥接函数，作用是在你修改了内建模块的 CommonJS 导出对象属性之后，把这些新属性值显式同步刷新到对应内建模块的 ESM 命名导出绑定上。

Node.js 的内建模块同时存在两套入口形态：一套是 CommonJS 风格的导出对象（在 ESM 里用默认导入 `import pathCjs from 'node:path'` 拿到的 pathCjs 就是这个对象），另一套是 ESM 的命名导出与命名空间对象（例如顶层 `import { join as esmJoin } from 'node:path'` 引入的命名导入绑定，或者 `import * as pathNs` 拿到的模块命名空间对象上的同名属性）。直觉上很多人会以为它们俩像指向同一个变量的两个别名，改一边另一边立刻跟着变——实测完全不是这样：把 pathCjs 上的 join 属性替换成新函数后，还没调用同步函数时，CJS 对象上的属性确实已经是新函数了，但用 `import` 引入的 ESM 命名标识符和命名空间属性读到的仍然是旧函数。只有显式调用一次 `syncBuiltinESMExports()` 之后，ESM 侧命名导出才刷新成新函数引用。node: 前缀本身的作用与内建模块基础引用已有专文讲解，本篇一句带过不展开，第三方包的包内 exports 字段解析也不是本篇范围，主角 100% 是这个把 CJS 改动桥接到内建 ESM 命名导出的同步函数。

本篇在 Node.js v26.13.1 的 Windows 环境里围绕纯函数 `node:path` 的 `join` 做内存补丁演示（刻意避开文件系统读写函数和进程核心方法，防止打桩本身干扰正在运行的测试进程或 Node 加载器），实测出三组互相咬合、但又必须严格区分的事实。第一，这个函数的 `.length` 精确为 0，也就是零参函数，调用时写成 `syncBuiltinESMExports()` 而不传模块名参数；它的返回值严格为 undefined，不返回模块对象也不返回变更清单。第二，ESM 命名导入是 Live Binding（活动绑定）：同一个顶层 import 标识符从头到尾没有被重新赋值，但在 `syncBuiltinESMExports()` 前后它的读取值会从原函数变成补丁函数、恢复同步后又变回原函数；`import * as pathNs` 命名空间对象上的同名属性读取值也跟着一起更新。第三，局部 `const` 变量快照不受同步影响——无论你在补丁前用 CJS 解构风格保存了 `const snap = pathCjs.join`，还是把 ESM 导入值拷进局部常量 `const ref = esmJoin`，同步后你手里的局部变量仍然指向当初保存的那个函数对象。

文章还会用实测数据划清另外两条边界：一是同步函数只刷新内建模块 ESM 初始化时已确定的导出名字的值，给 CJS 导出对象新增一个原本不存在的属性名再同步，ESM 模块命名空间里并不会凭空多出这个新导出名字；二是非函数导出属性（例如 `node:path` 的 `sep` 字符串）同样遵循先改 CJS、再调同步、ESM 才刷新的机制。最后我们会把测试打桩时最容易写出无限递归和测试后现场污染的坑讲透：包装器内部必须调用提前保存的原函数局部引用而不是已被替换的属性名，恢复现场时必须先把 CJS 属性改回原函数再调一次同步函数把 ESM 绑定也还原，两层顺序缺一不可。

## 操作与核心参数

下面这段核心代码使用 ESM 命名导入、默认导入和命名空间导入三种方式同时引入 `node:path` 与 `node:module`，先打印同步函数的 `.length` 形参个数以及默认导出属性与命名导入引用是否同一个函数，再展示三阶段时序：改 `pathCjs.join` 为补丁箭头函数后未同步前 `esmJoin` 仍是原函数；调用 `namedSync()` 返回值是 undefined 且同步后 `esmJoin` 与 `pathNs.join` 立刻等于补丁函数；提前保存的局部常量 `snapshotJoin` 则保持不变。

接着演示给 CJS 导出对象临时新增自定义属性 `dtExtraProp123` 再同步后检查该名字是否出现在 ESM 命名空间对象里（打印 false），随后立刻 delete 并再次同步清理；再展示一个闭包持有原函数引用的安全包装器如何把原逻辑结果拼上固定后缀。整个补丁与新增属性都放在 try 块里，finally 中无条件把 `pathCjs.join` 恢复为原函数引用、删除临时属性并再次调用 `namedSync()` 同步 ESM 绑定，最后一行打印恢复后的 ESM 命名导入和 CJS 属性双双回到初始原函数引用的布尔值，现场零残留。

```javascript
import module from 'node:module';
import { syncBuiltinESMExports as namedSync } from 'node:module';
import pathCjs from 'node:path';
import * as pathNs from 'node:path';
import { join as esmJoin } from 'node:path';

const origJoin = pathCjs.join;
const origEsmJoin = esmJoin;
const snapshotJoin = pathCjs.join;
const patched = (...args) => 'PATCHED:' + args.join('|');

console.log('arity:', namedSync.length, 'same_fn:', module.syncBuiltinESMExports === namedSync);
try {
  pathCjs.join = patched;
  console.log('before sync esmJoin===origJoin:', esmJoin === origJoin);
  const ret = namedSync();
  console.log('sync return undefined:', ret === undefined);
  console.log('after sync esmJoin===patched:', esmJoin === patched, 'ns_join===patched:', pathNs.join === patched);
  console.log('esmJoin call:', esmJoin('a', 'b'));
  console.log('local snapshot unchanged:', snapshotJoin === origJoin);

  pathCjs.dtExtraProp123 = 42;
  namedSync();
  console.log('new CJS prop in ESM namespace:', 'dtExtraProp123' in pathNs);
  delete pathCjs.dtExtraProp123;
  namedSync();

  const orig = origJoin;
  const wrapper = (...args) => orig(...args) + '|W';
  pathCjs.join = wrapper;
  namedSync();
  console.log('wrapper matches orig+|W:', esmJoin('a', 'b') === orig('a', 'b') + '|W');
} finally {
  pathCjs.join = origJoin;
  delete pathCjs.dtExtraProp123;
  namedSync();
}
console.log('restored esmJoin===origEsmJoin:', esmJoin === origEsmJoin, 'cjs_restored:', pathCjs.join === origJoin);
```

| 实测行为与同步边界 | 性质与默认值 | 实测行为与同步边界 |
|---|---|---|
| `syncBuiltinESMExports()` 签名 | 零参数函数，`.length` 精确为 `0`，无默认参数 | 调用写零参括号不传模块名；对函数本体无参调用是固定约定 |
| 同步函数返回值 | 返回类型为 `undefined` 的过程式函数 | 返回值不是命名空间对象，不能接返回值后链式读取导出属性 |
| 导出函数引用同一性 | `node:module` 默认导出属性与命名导出同一引用 | 两种引入方式引用完全相等，命名空间导入调用效果也一致 |
| `pathCjs` CJS 导出对象 | 默认导入得到的对象对应 CJS 导出对象本身 | `join` 描述符可写可配置，赋值后 CJS 侧立即可见新值 |
| `import { join }` 命名导入 | ESM 活动绑定，初始化后未同步时不跟随 CJS 改动 | 调同步函数后立即刷新为新值，同一标识符读取值随之变化 |
| `import * as pathNs` 命名空间 | 模块命名空间对象，属性外部只读且不可配置 | `pathNs.join` 同步后也更新；直接给 `pathNs.join` 赋值抛错 |
| 局部 `const` 保存的引用 | 普通局部变量，保存那一刻固定指向某函数对象 | 后续补丁与同步都不会改写该局部变量里存放的旧引用 |
| CJS 新增未存在的属性名 | 同步只刷新内建 ESM 初始化时已确定的导出名值 | 新增自定义键同步后 ESM 命名空间仍无此键，delete 后需清理 |

## 测试桩注入覆盖 ESM 与 CJS 双视图

设想你在维护一个 Node.js 测试工具链，业务代码里一部分老模块用 CommonJS 的 `require` 引用 `node:path`，另一部分新模块直接用 ESM 的 `import { join } from 'node:path'` 命名导入来拼路径。现在你想在测试运行时给路径拼接函数注入一个观测桩，统计业务代码调用时传入了哪些参数，并在返回结果里加一个可识别的测试标记，测试结束后把环境恢复干净好跑下一组用例。如果你只修改 CJS 导出对象的 `pathCjs.join` 属性，然后用 ESM 写的那个业务模块一跑，你会发现 ESM 模块里 `import` 进来的 `join` 压根没走你的桩——它仍然调用最初的函数。原因很简单：内建模块的 ESM 命名导出不是每次读取都去查一遍 CJS 对象属性，而是模块实例化时建立的导出绑定，`syncBuiltinESMExports()` 正是让两套视图重新对齐的官方同步入口。

在这个场景里落地的第一步是选对打桩目标和函数引用来源。一定要选 `node:path` 的 `join` 这类纯计算函数，不要去改文件读写、进程退出或模块加载器自身的核心方法——一旦你把 Node 运行测试本身依赖的底层函数改坏了，测试还没跑到断言进程就先崩了。补丁函数本身写成纯函数，例如返回固定标记加上参数拼接结果，内部绝不调用同名被替换属性。如果你想写「保留原功能只做增强」的包装器，正确写法是在改属性之前先存好 `const orig = pathCjs.join`，然后在包装器闭包里调用 `orig(...args)`；千万不要在包装器函数体里写 `pathCjs.join(...)`，因为赋值 `pathCjs.join = wrapper` 之后 `pathCjs.join` 指向的就是包装器自己，一调用立刻自我递归直到栈溢出。同理，也不要在包装器里调用模块顶层的 `import { join as esmJoin }` 标识符，因为同步之后 `esmJoin` 也指向了包装器，同样会绕成死循环。

第二步是把「哪些引用会更新、哪些不会」的预期写进测试断言，避免误判补丁生效范围。打桩前先把模块顶层 `import { join as esmJoin }` 的初始引用、CJS 默认对象上的 `pathCjs.join` 和 `import * as pathNs` 命名空间上的 `pathNs.join` 记下来，再额外声明一个局部常量 `const snapshotJoin = pathCjs.join` 模拟业务代码提前把函数解构缓存到局部变量的场景。当你把 `pathCjs.join` 换成补丁函数还没调同步时，断言 `esmJoin` 和 `pathNs.join` 还严格等于原函数引用，这一步确认了补丁还没有泄漏到 ESM 视图；接着调用一次 `syncBuiltinESMExports()`，立刻断言返回值是 undefined、`esmJoin === 补丁函数` 为 true、`pathNs.join === 补丁函数` 也为 true，并且真正调用 `esmJoin` 得到的返回值是补丁函数产生的固定标记字符串。与此同时检查 `snapshotJoin` 仍然严格等于最初的原函数引用——这一点对理解测试边界至关重要：如果你的业务模块在顶层写的是先把函数解构存进局部常量、后续只调这个局部常量，那么即使调了同步函数也改不了它手里已经攥着的函数对象；只有活的 ESM 导入绑定会被刷新。

第三步也是保证测试套件可重复运行的生命线：恢复顺序与彻底清理。恢复现场时顺序绝对不能反——必须先把 `pathCjs.join` 改回最初保存的原函数引用，然后再调用一次 `syncBuiltinESMExports()`；如果顺序颠倒先调了同步函数再把 CJS 属性改回去，同步函数那一刻读到的还是补丁函数，就会把 ESM 命名导出再次刷成补丁函数，留下一个 CJS 是原函数而 ESM 是补丁函数的「分裂现场」，后续用 ESM 导入的测试用例全都会莫名其妙命中残留补丁。同理如果你在测试里临时往 `pathCjs` 上新增过自定义属性名，恢复时也要先 `delete` 掉该属性再调用同步函数，确保 CJS 对象自身属性列表也回到初始状态。整套清理动作放进 try/finally 块里，并在 finally 结束后加上一行 `esmJoin` 与初始 ESM 引用严格相等、`pathCjs.join` 与初始 CJS 引用严格相等、`pathNs.join` 也相等的断言，才能从机制上保证打桩实验无论中间断言成功还是抛错退出，进程内的内建模块现场都被完整还原。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import module from 'node:module';
import { syncBuiltinESMExports as namedSync } from 'node:module';
import pathCjs from 'node:path';
import * as pathNs from 'node:path';
import { join as esmJoin } from 'node:path';

const results = [];
const push = (key, cond) => {
  results.push([key, cond === true]);
};

const origJoin = pathCjs.join;
const origEsmJoin = esmJoin;
const patched = (...args) => 'PATCHED:' + args.join('|');

try {
  push(
    'export_fn_type_and_named_identity',
    typeof module.syncBuiltinESMExports === 'function' &&
      typeof namedSync === 'function' &&
      namedSync === module.syncBuiltinESMExports,
  );

  push(
    'arity_zero_no_module_arg',
    namedSync.length === 0 && module.syncBuiltinESMExports.length === 0,
  );

  push(
    'initial_esm_cjs_same_reference',
    esmJoin === origJoin && pathCjs.join === origJoin && pathNs.join === origJoin && pathNs.join === esmJoin,
  );

  pathCjs.join = patched;
  push(
    'cjs_patch_visible_immediately_on_cjs',
    pathCjs.join === patched && pathCjs.join('a', 'b') === 'PATCHED:a|b',
  );

  push(
    'before_sync_esm_named_not_updated',
    esmJoin !== patched && esmJoin === origJoin && esmJoin === origEsmJoin,
  );

  push(
    'before_sync_esm_namespace_not_updated',
    pathNs.join === origJoin && pathNs.join !== patched && pathNs.join === esmJoin,
  );

  const retSync = namedSync();
  push('sync_call_returns_undefined', retSync === undefined && namedSync.length === 0);

  push(
    'after_sync_esm_named_is_patched',
    esmJoin === patched && esmJoin !== origJoin && esmJoin !== origEsmJoin,
  );

  push(
    'after_sync_esm_call_hits_patch_and_ns_updates',
    esmJoin('a', 'b') === 'PATCHED:a|b' && pathNs.join === patched && pathNs.join('x', 'y') === 'PATCHED:x|y',
  );
} finally {
  pathCjs.join = origJoin;
  namedSync();
}

push(
  'restore_via_finally_and_resync',
  esmJoin === origEsmJoin &&
    pathCjs.join === origJoin &&
    pathNs.join === origEsmJoin &&
    esmJoin('a', 'b') === origJoin('a', 'b') &&
    (namedSync() === undefined) &&
    esmJoin === origJoin,
);

if (results.length !== 10 || results.some(([, v]) => v !== true)) {
  const bad = results.filter(([, v]) => v !== true).map(([k]) => k);
  console.error('node basic failed: ' + bad.join(',') + ' len=' + results.length);
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
export_fn_type_and_named_identity=true
arity_zero_no_module_arg=true
initial_esm_cjs_same_reference=true
cjs_patch_visible_immediately_on_cjs=true
before_sync_esm_named_not_updated=true
before_sync_esm_namespace_not_updated=true
sync_call_returns_undefined=true
after_sync_esm_named_is_patched=true
after_sync_esm_call_hits_patch_and_ns_updates=true
restore_via_finally_and_resync=true
```

![syncBuiltinESMExports 同步 CJS 补丁到 ESM 终端实测输出截图](/images/node-module-syncbuiltinesmexports-output.png)

基础脚本在一个独立的 Node 进程里对 `node:path` 的 `join` 做三阶段时序测试，所有阶段布尔值都在各自时刻立即计算并推进结果数组，最后在 try 块结束、finally 执行完恢复之后才做统一输出判断。前两行 `export_fn_type_and_named_identity=true` 与 `arity_zero_no_module_arg=true` 把 API 形态说清楚：从 `node:module` 默认导入对象上读到的 `module.syncBuiltinESMExports` 的 typeof 是 function，和 ESM 命名导入进来的 `namedSync` 是严格相等的同一个函数引用，而且两者的 `.length` 都精确等于 0。`.length` 为 0 是 JavaScript 函数形参列表为空的直接证据，说明调用它的标准姿势就是写一对空括号 `syncBuiltinESMExports()`，它不接收模块名字符串参数让你只同步某一个模块，而是面向内建模块 ESM 导出绑定的统一刷新接口。

`initial_esm_cjs_same_reference=true` 记录打桩前的初始状态：模块顶层 `import { join as esmJoin }` 引入的命名绑定读取值与 `pathCjs.join` 严格相等、都等于初始保存的 `origJoin`，并且 `import * as pathNs` 命名空间对象上的 `pathNs.join` 也等于同一个函数，三者初始是同一个函数对象引用。接着把 `pathCjs.join` 赋值为测试补丁函数 `patched`（该函数返回固定前缀加参数以竖线字符拼接的字符串），下一行 `cjs_patch_visible_immediately_on_cjs=true` 确认 CJS 这一侧是立即生效的普通属性赋值：`pathCjs.join === patched` 立刻为 true，直接调用 `pathCjs.join('a', 'b')` 返回的正是补丁函数拼出的标记串。

然后两行的结果最容易让初次接触的人惊讶：`before_sync_esm_named_not_updated=true` 与 `before_sync_esm_namespace_not_updated=true`。在只改了 CJS 属性、还没有调用任何同步函数的这个时间点上，`esmJoin` 不等于 patched、仍然严格等于 origJoin（也就是最初模块加载时的 ESM 绑定值），而且 `pathNs.join` 也仍然等于 origJoin 而不是 patched。这说明内建模块的 ESM 命名导出槽位与 CJS 导出对象的属性并不是同一个内存存储位置——修改 CJS 属性只会写 CJS 导出对象自身那个属性槽，不会自动把 ESM 模块环境记录里的导出绑定一起改掉，同步动作需要显式触发。

紧接着三行展示显式同步后的效果。`sync_call_returns_undefined=true` 验证调用 `namedSync()` 的返回值严格是 undefined，并且调用后函数 `.length` 依然是 0。`after_sync_esm_named_is_patched=true` 检查同步之后 `esmJoin === patched` 立刻变成 true 且不再等于初始的 `origEsmJoin`——请注意这里的 `esmJoin` 从脚本第 6 行 import 声明之后就没有被重新赋值过（ESM import 绑定也根本不允许外部重新赋值），它之所以能从不等于 patched 变成严格等于 patched，是因为 ESM 命名导入是 Live Binding 活动绑定，每次读取 `esmJoin` 都是去模块导出记录里取当前存放的函数引用，`syncBuiltinESMExports()` 正是把新引用写进了这条导出记录。`after_sync_esm_call_hits_patch_and_ns_updates=true` 进一步验证行为而不只是引用：直接调用 `esmJoin('a', 'b')` 返回值精确为 PATCHED 拼接 a 和 b 的固定标记串，证明业务代码经 ESM 命名导入调到的函数体确实换成了补丁逻辑；同时 `pathNs.join` 也同步变成了 patched，说明命名空间对象上的对应导出属性共享同一份导出绑定更新。

最后一行 `restore_via_finally_and_resync=true` 在 finally 块执行完之后断言，验证现场完全归零：finally 里先把 `pathCjs.join` 改回 `origJoin` 再调一次 `namedSync()`，出来后检查 `esmJoin` 严格等于最初记录的 `origEsmJoin`、`pathCjs.join` 严格等于 `origJoin`、`pathNs.join` 也回到原函数、调用 `esmJoin` 的结果和原函数一致，并且最后再额外调一次 `namedSync()` 它的返回值仍是 undefined 且 `esmJoin` 继续保持原引用不变——顺带证明了恢复后的重复同步是幂等安全的，不会把已经还原的状态又搞乱。

## 常见报错与排查对照

内建模块 CJS 与 ESM 双视图的补丁问题通常不是抛错，而是「改了没生效」「部分模块生效部分没生效」或「测试之间互相污染」，下表对照常见现象与根因给出处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 改了 CJS 属性但 ESM 导入仍调旧函数 | 只改了 CJS 导出对象属性，未刷新 ESM 命名导出绑定 | 改完 CJS 属性后调用一次 `syncBuiltinESMExports()` 再测 ESM 导入 |
| 调用同步函数后拿返回值当对象报错 | `syncBuiltinESMExports()` 返回 `undefined` 而非模块对象 | 零参调用后不接收返回值，直接从原导入标识符读取最新导出 |
| 业务代码里部分调用点没走补丁 | 业务提前把函数解构保存进局部常量导致引用固定 | 理解局部快照不随同步改写，测试前避免提前缓存被测函数引用 |
| 包装器执行时栈溢出无限递归 | 补丁函数内部又调用了已被替换的 `pathCjs.join` 属性 | 补丁前保存 `orig` 局部引用，包装器闭包只调用 `orig` 委托原逻辑 |
| 给 CJS 加新属性同步后 ESM 里找不到 | ESM 命名导出键名集合在模块实例化时已固定，不新增键 | 补丁已有导出键的值，不要指望同步函数给 ESM 动态新增导出名 |
| 测试之间互相串桩、后面用例误命中补丁 | 只恢复了 CJS 属性忘了再同步，或恢复顺序颠倒 | finally 里先还原 CJS 属性再调同步函数，并断言两侧引用均复原 |
| 想直接改命名空间对象属性却抛错 | `import * as` 命名空间属性外部只读且 `configurable` 为假 | 只修改 CJS 导出对象上的可写属性，再通过同步函数刷新 ESM 侧 |

## 活动绑定与局部快照、命名空间只读及键集固定

进阶脚本把「同一模块不同引用方式」拆成并排对照组：CJS 对象属性、顶层 ESM 命名导入活动绑定、模块命名空间对象属性、CJS 预解构局部常量、ESM 导入值拷贝成的局部常量、命名空间导入的 module 函数，以及非函数导出 `sep` 字符串。通过在两阶段补丁之间插读中间状态，验证 ESM 导出记录到底是「持续自动追踪 CJS 属性」还是「每次同步时刷新一次快照值」。

另外还实测了给 CJS 导出对象动态新增原本不存在的导出键名后模块命名空间键集合的变化、给命名空间属性直接赋值的报错类型与属性描述符，以及全部临时补丁在 finally 中的彻底还原。所有临时属性在测试结束后一律 delete 并再次调用同步函数确认清理。

```javascript
import module from 'node:module';
import * as modNs from 'node:module';
import { syncBuiltinESMExports as namedSync } from 'node:module';
import pathCjs from 'node:path';
import * as pathNs from 'node:path';
import { join as esmJoin, sep as esmSep } from 'node:path';

const results = [];
const push = (key, cond) => {
  results.push([key, cond === true]);
};

const origJoin = pathCjs.join;
const origEsmJoin = esmJoin;
const origSep = pathCjs.sep;
const origEsmSep = esmSep;
const origNsKeyList = Object.getOwnPropertyNames(pathNs).slice().sort().join(',');

const cjsDestJoin = pathCjs.join;
const prevEsmLocalRef = esmJoin;
const patched = (...args) => 'PATCHED:' + args.join('|');

let stageRestore1 = false;
let stageSepRestored = false;

try {
  pathCjs.join = patched;
  namedSync();
  push(
    'local_const_snapshot_not_updated_by_sync',
    cjsDestJoin !== patched &&
      cjsDestJoin === origJoin &&
      prevEsmLocalRef === origJoin &&
      esmJoin === patched &&
      pathCjs.join === patched,
  );

  pathCjs.join = origJoin;
  namedSync();
  stageRestore1 = esmJoin === origEsmJoin && pathCjs.join === origJoin;

  let calls = 0;
  const orig = origJoin;
  const wrapper = (...args) => {
    calls += 1;
    return orig(...args) + '|W';
  };
  const expectedWrapped = orig('a', 'b') + '|W';
  pathCjs.join = wrapper;
  namedSync();
  const gotWrapped = esmJoin('a', 'b');
  push(
    'wrapper_delegates_saved_orig_no_recursion',
    esmJoin === wrapper &&
      gotWrapped === expectedWrapped &&
      calls === 1 &&
      pathCjs.join === wrapper,
  );

  pathCjs.sep = 'XX_SEP';
  const sepBeforeSyncUnchanged = esmSep === origEsmSep && esmSep !== 'XX_SEP';
  namedSync();
  const sepAfterSyncUpdated = esmSep === 'XX_SEP' && esmSep === pathCjs.sep && pathNs.sep === 'XX_SEP';
  pathCjs.sep = origSep;
  namedSync();
  stageSepRestored = esmSep === origEsmSep && pathCjs.sep === origSep && pathNs.sep === origEsmSep;
  push('non_function_sep_string_also_synced', sepBeforeSyncUnchanged && sepAfterSyncUpdated);

  pathCjs.dtExtraProp123 = 42;
  namedSync();
  const nsKeysAfterAdd = Object.getOwnPropertyNames(pathNs).slice().sort().join(',');
  push(
    'extra_new_prop_not_added_to_esm_namespace',
    ('dtExtraProp123' in pathCjs) &&
      pathCjs.dtExtraProp123 === 42 &&
      !('dtExtraProp123' in pathNs) &&
      !Object.hasOwn(pathNs, 'dtExtraProp123') &&
      nsKeysAfterAdd === origNsKeyList,
  );

  delete pathCjs.dtExtraProp123;
  namedSync();
  push(
    'delete_extra_prop_and_resync_cjs_clean',
    !('dtExtraProp123' in pathCjs) &&
      !('dtExtraProp123' in pathNs) &&
      Object.getOwnPropertyNames(pathNs).slice().sort().join(',') === origNsKeyList &&
      esmJoin === pathCjs.join,
  );

  const nsTagOk = pathNs[Symbol.toStringTag] === 'Module' && Object.prototype.toString.call(pathNs) === '[object Module]';
  const nsLiveNow = pathNs.join === esmJoin && pathNs.join === pathCjs.join;
  let assignThrewTypeError = false;
  try {
    pathNs.join = origJoin;
  } catch (e) {
    assignThrewTypeError = e instanceof TypeError;
  }
  push(
    'namespace_live_readonly_and_module_tag',
    nsTagOk && nsLiveNow && assignThrewTypeError && pathNs.join === esmJoin,
  );

  const dCjs = Object.getOwnPropertyDescriptor(pathCjs, 'join');
  const dNs = Object.getOwnPropertyDescriptor(pathNs, 'join');
  push(
    'cjs_mutable_descriptor_esm_ns_not_configurable',
    dCjs.writable === true &&
      dCjs.configurable === true &&
      dCjs.enumerable === true &&
      dNs.configurable === false &&
      dNs.enumerable === true &&
      pathNs.join === pathCjs.join &&
      pathNs.join !== origJoin,
  );

  const modFnSame = modNs.syncBuiltinESMExports === namedSync && modNs.syncBuiltinESMExports === module.syncBuiltinESMExports;
  pathCjs.join = patched;
  const retModNs = modNs.syncBuiltinESMExports();
  push(
    'namespace_import_of_module_fn_also_syncs',
    modFnSame && retModNs === undefined && esmJoin === patched && pathCjs.join === patched,
  );

  const p1 = (...args) => 'P1:' + args.join(',');
  const p2 = (...args) => 'P2:' + args.join(',');
  pathCjs.join = p1;
  namedSync();
  const atP1 = esmJoin === p1;
  pathCjs.join = p2;
  const stillP1BeforeSecondSync = esmJoin === p1 && esmJoin !== p2 && pathCjs.join === p2;
  namedSync();
  const atP2AfterSecondSync = esmJoin === p2 && pathNs.join === p2;
  push('multiple_patches_last_sync_wins_two_stage', atP1 && stillP1BeforeSecondSync && atP2AfterSecondSync);
} finally {
  pathCjs.join = origJoin;
  pathCjs.sep = origSep;
  delete pathCjs.dtExtraProp123;
  namedSync();
}

push(
  'final_cleanup_state_completely_restored',
  stageRestore1 &&
    stageSepRestored &&
    pathCjs.join === origJoin &&
    esmJoin === origEsmJoin &&
    pathNs.join === origEsmJoin &&
    pathCjs.sep === origSep &&
    esmSep === origEsmSep &&
    !('dtExtraProp123' in pathCjs) &&
    !('dtExtraProp123' in pathNs) &&
    Object.getOwnPropertyNames(pathNs).slice().sort().join(',') === origNsKeyList &&
    esmJoin('a', 'b') === origEsmJoin('a', 'b'),
);

if (results.length !== 10 || results.some(([, v]) => v !== true)) {
  const bad = results.filter(([, v]) => v !== true).map(([k]) => k);
  console.error('node adv failed: ' + bad.join(',') + ' len=' + results.length);
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
local_const_snapshot_not_updated_by_sync=true
wrapper_delegates_saved_orig_no_recursion=true
non_function_sep_string_also_synced=true
extra_new_prop_not_added_to_esm_namespace=true
delete_extra_prop_and_resync_cjs_clean=true
namespace_live_readonly_and_module_tag=true
cjs_mutable_descriptor_esm_ns_not_configurable=true
namespace_import_of_module_fn_also_syncs=true
multiple_patches_last_sync_wins_two_stage=true
final_cleanup_state_completely_restored=true
```

第一行 `local_const_snapshot_not_updated_by_sync=true` 把 Live Binding 和局部变量的边界一次性讲透了。脚本在改补丁之前同时保存了两个局部量：CJS 风格解构保存的 `cjsDestJoin` 以及把 ESM 导入值赋给局部常量的 `prevEsmLocalRef`。当把 `pathCjs.join` 改成 patched 并调完同步函数后，同一时刻四元组断言全部成立：`cjsDestJoin` 不等于 patched 而仍等于 origJoin、`prevEsmLocalRef` 也等于 origJoin，而真正的顶层导入标识符 `esmJoin` 已经严格等于 patched、`pathCjs.join` 也等于 patched。这说明 Live Binding 活动绑定的「活」属于 ESM 模块的 import 绑定本身，不属于你随手用 const 拷出来的变量——一旦把函数引用读出来赋给普通局部变量，那个局部变量就是指向当时那个函数对象的普通指针快照，后续无论同步多少次都不会有人回头改写你的局部变量。这也直接解释了为什么有些测试里改了 CJS 又调了同步函数，业务代码里某些调用点依然走旧函数：去检查那些业务模块是不是在顶层把函数提前缓存成了局部常量了。

`wrapper_delegates_saved_orig_no_recursion=true` 验证了安全包装器打桩的标准范式：脚本把 `origJoin` 存进闭包变量 `orig`，定义一个记录调用次数计数器并返回 `orig(...args)` 结果拼接固定后缀的包装器 `wrapper`。把 `pathCjs.join` 设为 wrapper 并同步后，ESM 侧 `esmJoin` 严格等于 wrapper 本身，调用一次 `esmJoin('a', 'b')` 得到的字符串精确等于「原函数对同样参数的返回值再加后缀」，而且计数器恰好只增加了 1 次。这里没有硬编码 Windows 反斜杠分隔符或 POSIX 正斜杠分隔符来比对路径结果，而是用 `orig('a', 'b')` 现场计算参照值，因此无论平台路径分隔符习惯如何都能稳定比较——这是一个值得借鉴的跨平台测试断言技巧。同时内部委托的是提前保存的局部 `orig` 引用，全程没有触碰 `pathCjs.join` 或 `esmJoin`，所以既不会自我递归也不会丢掉原路径拼接逻辑。

`non_function_sep_string_also_synced=true` 证明 `syncBuiltinESMExports` 并不是只针对函数导出的特殊逻辑，它对内建模块的普通值导出属性同样生效：脚本选取 `node:path` 的字符串导出 `sep`（描述符同样可写可配置），把 `pathCjs.sep` 改成一个临时的 ASCII 标记字符串后，未调同步前 ESM 的 `esmSep` 导入仍等于初始的 `origEsmSep`；调用一次 `namedSync()` 之后，`esmSep` 立即等于新字符串值、同时等于 `pathCjs.sep`，命名空间上的 `pathNs.sep` 也变成同一个新值；随后把 `pathCjs.sep` 恢复原值并再调一次同步，`esmSep` 立即变回 `origEsmSep` 且命名空间属性也同步复原。这个对照把底层机制说得更明白了：同步动作本质上就是把内建模块 CJS 导出对象上各已登记名字对应的当前属性值，拷贝刷新到 ESM 模块对应的导出槽位中。

接下来三行聚焦模块命名空间对象的只读性质与键名集合固定性，是进阶部分最有分量的两个机制结论。先看 `extra_new_prop_not_added_to_esm_namespace=true`：在往 `pathCjs` 上新挂一个从未存在过的自定义属性 `dtExtraProp123`（赋值为 42）之前，先保存了 `Object.getOwnPropertyNames(pathNs)` 排序后的完整键名串快照。添加属性并调用 `namedSync()` 之后，五个条件同时成立：`dtExtraProp123` 这个键确实存在于 CJS 导出对象上（in 判断为 true）且值等于 42；但在 ESM 命名空间对象 `pathNs` 上用 in 运算符查它结果为 false、`Object.hasOwn` 自有属性判断也是 false；而且同步前后 `pathNs` 的全部自有属性名列表排序拼接后逐字完全相等，一个键名都没多出来！这说明 `syncBuiltinESMExports` 同步的是内建模块 ESM 模块初始化时就已经确定的那组命名导出名字的「值」，它不会给一个已经实例化完成的 ESM 模块命名空间动态铸造出一个全新的导出名字。随后的 `delete_extra_prop_and_resync_cjs_clean=true` 则确认 `delete` 掉这个 CJS 自定义属性并再次同步后，CJS 侧属性消失、ESM 侧依然无此键、命名空间键列表仍与最初一致，且原有命名导出同步机制保持正常。

再看 `namespace_live_readonly_and_module_tag=true` 与 `cjs_mutable_descriptor_esm_ns_not_configurable=true` 这对姊妹断言。在模块命名空间对象 `pathNs` 上，`pathNs[Symbol.toStringTag]` 是 Module，`Object.prototype.toString.call(pathNs)` 得到的是标准的 `[object Module]` 标签，确认它是按规范实现的模块命名空间奇异对象；同时读取 `pathNs.join` 与当前 `esmJoin` 严格相等（此刻两者都指向尚未恢复的包装器或补丁函数，都等于 `pathCjs.join`，所以两边活动绑定读取的是同一条导出记录的值）。而当你在 ESM 模块代码（默认严格模式）里尝试直接写 `pathNs.join = origJoin` 给它赋值时，抛出的异常是 TypeError，赋值没有生效。属性描述符对比进一步给出结构原因：CJS 导出对象上的 `join` 描述符 `writable`、`configurable`、`enumerable` 三个标志全是 true，就是一个普通的可写数据属性；而 ESM 命名空间上 `join` 的描述符 `configurable` 是 false、`enumerable` 是 true，外部赋值会被拒绝。这组对比从机制上解释了为什么打内建模块的桩必须走「改 CJS 导出对象属性 + 调同步函数刷新 ESM 绑定」这条路，而不能直接去改 ESM 命名空间对象。

最后三行补全调用入口、多阶段覆盖和最终现场核验。`namespace_import_of_module_fn_also_syncs=true` 检查通过 `import * as modNs from 'node:module'` 命名空间导入拿到的 `modNs.syncBuiltinESMExports` 也与命名导入引用严格相同，调用它返回 undefined 且同样能完成从 CJS 到 ESM 的同步。`multiple_patches_last_sync_wins_two_stage=true` 回答了一个很细但很重要的问题：已经同步过一次之后，ESM 绑定是不是从此就「粘」在 CJS 属性上了？脚本先把 `pathCjs.join` 设为 p1 并调一次同步，确认 `esmJoin` 变成 p1；接着把 `pathCjs.join` 改成另一个函数 p2 但故意不调同步，此时立刻检查 `esmJoin` 仍然是 p1 而不是 p2（尽管 `pathCjs.join` 已经是 p2 了）；再调一次同步，`esmJoin` 和 `pathNs.join` 才一起跳到 p2。这证明两次同步之间 ESM 导出绑定保持稳定不随 CJS 改动自动漂移，每次显式同步才会把当时的 CJS 属性值刷进导出记录，后一次同步覆盖前一次同步的结果。收尾一行 `final_cleanup_state_completely_restored=true` 在整体 finally 执行完毕后汇总验证：过程中两个恢复检查点状态正常，当前 CJS 的 `join` 与 `sep`、ESM 的 `esmJoin` 与 `esmSep`、命名空间的 `pathNs.join` 全部回到最初捕获的原引用，临时属性在 CJS 和命名空间两边都不存在，命名空间键列表与初始完全一致，实际调用 `esmJoin` 结果与原函数完全相同。

## 注意事项与适用边界

- `syncBuiltinESMExports()` 是零参数函数且返回 `undefined`，调用写空括号即可；它面向内建模块导出绑定整体刷新，不传模块名参数。
- 同步只刷新当前进程内内建模块已确定的 ESM 命名导出值，不会新增 ESM 导出键名，也改不了业务代码早已缓存的局部常量引用。
- 包装器闭包内必须调用预先保存的原函数局部变量委托原逻辑，不能调用 `pathCjs.join` 或同名 ESM 导入标识符以防自我递归死循环。
- 恢复现场顺序必须是先把 CJS 导出属性改回原函数再调用同步函数；新增过临时属性先 `delete` 再同步，放在 `try/finally` 中执行。

