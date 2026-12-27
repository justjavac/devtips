---
title: Node tty.isatty 实测：isTTY 差异与流原型链
slug: node-tty-isatty-stream-proto-check
summary: 实测 tty.isatty 布尔返回与 process.isTTY 的 undefined 差异。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-24'
publishedAt: '2026-08-24'
tags:
- nodejs
- tty
- streams
- cli
- terminal
---

本篇实测 Node.js 内置模块 `node:tty` 的三类导出成员：`tty.isatty(fd)` 终端判定函数、`tty.ReadStream` 与 `tty.WriteStream` 两个类的只读原型结构，以及非 TTY 环境下 `process` 标准流上 `isTTY` 属性为什么是 `undefined` 而不是 `false` 的判定细节。

写跨终端与 CI 的 Node 命令行工具时，几乎都要先回答一个问题：现在的标准输入或标准输出到底接在人的交互终端上，还是接在管道、普通文件或重定向目标上？答案直接决定能不能输出颜色控制码、能不能移动光标画进度条、键盘输入要不要按原始模式逐键处理。Node 提供了两条看起来很像的询问路径：一条是函数 `tty.isatty(fd)`，传入数字文件描述符返回原生布尔值；另一条是标准流实例上的属性 `process.stdout.isTTY`。很多初学者把它们当成完全等价的布尔开关，在非 TTY 下写 `if (process.stdout.isTTY === false)` 想关闭进度条，结果分支一次都没进去。

在 Node.js v26.13.1 Windows 上，runner 捕获输出使用的是非 TTY 管道，本机实测恰好把「非 TTY 分支」看得清楚：`tty.isatty` 对三个标准 fd（`0`、`1`、`2`）、普通磁盘文件 fd、已关闭旧 fd，乃至负数 `-1`、字符串 `'0'` 和 `null` 参数，全部安静返回原始布尔 `false` 而不抛异常；而同一时刻三个标准流的 `.isTTY` 的 `typeof` 全是 `'undefined'`。也就是说函数给确定的 `false`，属性给 `undefined`——`undefined` 与 `false` 严格相等比较为假，但两者在 `!process.stdout.isTTY` 真值判断里都会让条件通过。

`node:tty` 导出的两个流类也各有分工，本篇全程不实例化流、不调用任何光标或模式方法，只用只读属性名、描述符和原型链反射摸清结构。两个类的直接原型都是 `net.Socket.prototype`，链上类名依次为 `Socket`、`Duplex`、`Readable`、`Stream`、`EventEmitter`。但原型自有属性差异明显：`WriteStream.prototype` 有 9 个非构造器自有名，其 `isTTY` 是值为布尔 `true` 的数据属性且无 `get` 访问器；`ReadStream.prototype` 自有非构造器名只有 `'setRawMode'` 一个，其原型层 `isTTY` 为 `undefined`。原始模式控制键盘输入处理，方法归属输入流符合职责设计。

## 操作与核心参数

下面这段核心代码同步只读检查 `node:tty`：核对导出三键、标准 fd 与非法参数的 `false` 布尔返回，在临时目录验证普通文件 fd 与已关闭旧 fd 都返回 `false`，句柄先关再删目录。

后半段检查三个标准流 `isTTY` 类型为 `'undefined'`，对照 `=== false` 与 `!` 取反差异，并遍历原型确认 `setRawMode` 只在 `ReadStream.prototype`，输出七行固定 ASCII 文本。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tty from 'node:tty';

const keys = Object.keys(tty).sort().join(',');
if (keys !== 'ReadStream,WriteStream,isatty') process.exit(1);
const stdFalse = tty.isatty(0) === false && tty.isatty(1) === false && tty.isatty(2) === false;
const boolType = typeof tty.isatty(1) === 'boolean' && tty.isatty(1) !== 0;
const invalidFalse = tty.isatty(-1) === false && tty.isatty('0') === false && tty.isatty(null) === false;
function checkFileFds() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-core-tty-'));
  try {
    const fp = path.join(tmp, 'plain.txt');
    fs.writeFileSync(fp, 'plain text content', 'utf8');
    const fd = fs.openSync(fp, 'r');
    const openRes = tty.isatty(fd) === false;
    fs.closeSync(fd);
    return openRes && tty.isatty(fd) === false;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
const fileOk = checkFileFds();
const procTypes = [process.stdin, process.stdout, process.stderr].every(s => typeof s.isTTY === 'undefined');
const stdoutTrap = (process.stdout.isTTY === false) === false && (!process.stdout.isTTY) === true;
const chainOf = (Cls) => {
  const names = [];
  let p = Object.getPrototypeOf(Cls.prototype);
  while (p && p !== Object.prototype) {
    names.push(p.constructor.name);
    p = Object.getPrototypeOf(p);
  }
  return names.join(',');
};
const chain = 'Socket,Duplex,Readable,Stream,EventEmitter';
const chainOk = chainOf(tty.ReadStream) === chain && chainOf(tty.WriteStream) === chain;
const wIsTTY = tty.WriteStream.prototype.isTTY === true && tty.ReadStream.prototype.isTTY === undefined;
const rMethods = Object.getOwnPropertyNames(tty.ReadStream.prototype).filter(n => n !== 'constructor');
const rawOk = rMethods.length === 1 && rMethods[0] === 'setRawMode' && typeof tty.WriteStream.prototype.setRawMode === 'undefined';
if (!(stdFalse && boolType && invalidFalse && fileOk)) process.exit(1);
if (!(procTypes && stdoutTrap && chainOk && wIsTTY && rawOk)) process.exit(1);
console.log('module_keys=' + keys);
console.log('isatty_std_fds_false_boolean=' + (stdFalse && boolType));
console.log('isatty_invalid_false=' + invalidFalse + ' closed_fd_false_file_ok=' + fileOk);
console.log('process_isTTY_all_undefined=' + procTypes);
console.log('strict_false_trap_guard_ok=' + stdoutTrap);
console.log('proto_chain=' + chain);
console.log('proto_isTTY_and_setRawMode_split=true');
```

| Node.js v26.13.1 非 TTY 实测值 | 语义与只读检查方式 | Node.js v26.13.1 非 TTY 实测值 |
|---|---|---|
| `tty.isatty(fd)` 判定函数 | 传入数字文件描述符做终端判定，返回原生布尔值且对异常输入宽容 | 非 TTY 下 fd `0`、`1`、`2` 与普通文件 fd 全返回布尔 `false` |
| `isatty` 已关闭 fd 与非法参数输入 | 覆盖已关闭 fd、负数 `-1`、字符串 `'0'` 与 `null` 参数 | 全部不抛异常并返回原始布尔 `false`，`Object.is` 与 `false` 相等 |
| `process.stdout.isTTY` 属性 | 反映当前标准流实例是否为 TTY 流，非 TTY 包装流不设该属性值 | 三个标准流该属性全为 `undefined`，严格等于 `false` 的比较为假 |
| `tty.ReadStream.prototype` | 只读自有属性名与属性描述符，不实例化也不调用方法 | 非构造器自有名仅 `setRawMode` 一个函数，原型上无 `isTTY` 描述符 |
| `tty.WriteStream.prototype` | 只读 9 个非构造器自有名及 `isTTY` 属性描述符 | `isTTY` 为值 `true` 的数据属性（无 `get`），原型上无 `setRawMode` |
| `net.Socket` 共同直接父原型与继承链 | 从 `Object.getPrototypeOf` 沿链收集类名并与 `net` 模块类比对 | 直接原型均为 `net.Socket.prototype`，类名链共 Socket 起五个环节 |
| `tty` 模块导出键与 ESM 命名导入对照 | `Object.keys(tty).sort()` 默认导出与命名空间导入对象对照 | 排序键精确为 `ReadStream`、`WriteStream`、`isatty` 三个键 |

## 给 CLI 进度条与彩色日志选对 TTY 门卫

设想你在写一个同时面向开发者和 CI 流水线的 Node 构建报告 CLI：在本地交互终端里，你希望输出彩色状态标签、用光标移动原地刷新进度条；而在 CI 日志收集器或输出重定向到文件时，你希望自动关闭颜色转义码和光标控制序列、输出干净可检索的纯文本日志。最简单的需求判断写法是用 `process.stdout.isTTY` 做真值判断——写 `if (process.stdout.isTTY)` 时，非 TTY 下它是 `undefined` 属于假值，自然走进无颜色分支；在真 TTY 下它是 `true` 走彩色分支。最忌讳的是画蛇添足写成 `process.stdout.isTTY === false`：本机实测非 TTY 管道下该属性是 `undefined` 而非布尔 `false`，严格相等比较返回 `false`，于是「非 TTY 时执行的清理样式代码」反而被跳过。

如果你的门卫代码想拿到确定的布尔 `true` 或 `false` 类型做配置合并、参数校验或 JSON 状态上报，有两条稳妥写法。第一条用 `process.stdout.isTTY === true` 做正向严格判断，非 TTY 下表达式结果是确定的 `false`；第二条用 `tty.isatty(process.stdout.fd)`（标准输出 fd 实测恒为数字 `1`），它直接对文件描述符问操作系统或底层句柄类型，返回值天生就是原始布尔值，而且就算你对已关闭 fd 或非常规 fd 调用也不会抛异常。需要注意两者的语义对象略微不同：`tty.isatty(fd)` 只问这个 fd 是不是终端设备；`process.stdout.isTTY` 反映的是 Node 启动时为这个标准流包装出的流实例是否带 TTY 身份标记。日常标准输出场景里两者结论一致，但排查自定义封装流时最好知道自己读的是 fd 还是流实例。

当你进一步需要键盘逐键交互（比如自制方向键菜单）时，会碰到 `ReadStream` 上的 `setRawMode` 方法——它在原型上归属输入流而不是输出流，开启后关闭行缓冲与回显让每次按键立即到达数据流。安全纪律必须写进代码骨架：只在确认标准输入是 TTY 时才开启，并用 `try/finally` 加上退出信号处理保证无论正常结束还是抛错都调用一次恢复规范模式的方法，否则用户退出程序后会发现键盘打字不再显示在屏幕上。而日常 CI 分支判断根本不需要碰原始模式，本篇的只读反射方法也已经足够让你在不碰坏宿主终端的前提下搞清楚这些方法都在哪个原型上。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tty from 'node:tty';

function boolOf(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function inTempFile(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-tty-b-'));
  try {
    const fp = path.join(tmp, 'plain.txt');
    fs.writeFileSync(fp, 'plain text file content', 'utf8');
    return fn(fp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function chainNames(Cls) {
  const names = [];
  let p = Object.getPrototypeOf(Cls.prototype);
  while (p && p !== Object.prototype) {
    names.push(p.constructor.name);
    p = Object.getPrototypeOf(p);
  }
  return names;
}

const c1 = boolOf(() => {
  const sorted = Object.keys(tty).sort();
  return JSON.stringify(sorted) === '["ReadStream","WriteStream","isatty"]'
    && sorted.join(',') === 'ReadStream,WriteStream,isatty'
    && typeof tty.isatty === 'function'
    && typeof tty.ReadStream === 'function'
    && typeof tty.WriteStream === 'function';
});

const c2 = boolOf(() => (
  tty.isatty(1) === false && tty.isatty(2) === false && tty.isatty(0) === false
  && typeof tty.isatty(1) === 'boolean' && tty.isatty(1) !== 0
));

const c3 = boolOf(() => inTempFile((fp) => {
  const fd = fs.openSync(fp, 'r');
  try {
    const r1 = tty.isatty(fd);
    const r2 = tty.isatty(fd);
    return r1 === false && r2 === false && typeof r1 === 'boolean';
  } finally {
    fs.closeSync(fd);
  }
}));

const c4 = boolOf(() => inTempFile((fp) => {
  const fd = fs.openSync(fp, 'r');
  fs.closeSync(fd);
  const r = tty.isatty(fd);
  return r === false && typeof r === 'boolean';
}));

const c5 = boolOf(() => (
  tty.isatty(-1) === false && tty.isatty('0') === false && tty.isatty(null) === false
  && typeof tty.isatty(-1) === 'boolean' && typeof tty.isatty('0') === 'boolean' && typeof tty.isatty(null) === 'boolean'
));

const c6 = boolOf(() => (
  process.stdout.isTTY === undefined && process.stderr.isTTY === undefined && process.stdin.isTTY === undefined
  && typeof process.stdout.isTTY === 'undefined' && typeof process.stderr.isTTY === 'undefined' && typeof process.stdin.isTTY === 'undefined'
));

const c7 = boolOf(() => {
  const p = process.stdout.isTTY;
  return (p === false) === false && (!p) === true && (tty.isatty(1) === false) === true
    && process.stdout.fd === 1 && typeof process.stdout.fd === 'number';
});

const chainExpected = '["Socket","Duplex","Readable","Stream","EventEmitter"]';
const c8 = boolOf(() => (
  JSON.stringify(chainNames(tty.ReadStream)) === chainExpected
  && JSON.stringify(chainNames(tty.WriteStream)) === chainExpected
  && tty.ReadStream !== tty.WriteStream
));

const c9 = boolOf(() => {
  const names = Object.getOwnPropertyNames(tty.WriteStream.prototype).filter(n => n !== 'constructor').sort();
  return names.length === 9
    && names.join(',') === '_refreshSize,clearLine,clearScreenDown,cursorTo,getColorDepth,getWindowSize,hasColors,isTTY,moveCursor'
    && typeof tty.WriteStream.prototype.setRawMode !== 'function'
    && !Object.prototype.hasOwnProperty.call(tty.WriteStream.prototype, 'setRawMode');
});

const c10 = boolOf(() => {
  const names = Object.getOwnPropertyNames(tty.ReadStream.prototype).filter(n => n !== 'constructor').sort();
  return JSON.stringify(names) === '["setRawMode"]'
    && names.length === 1
    && typeof tty.ReadStream.prototype.setRawMode === 'function';
});

const results = [
  ['module_keys_three_and_fn_types', c1],
  ['isatty_std_fds_boolean_false', c2],
  ['isatty_regular_file_fd_false', c3],
  ['isatty_closed_fd_false_no_throw', c4],
  ['isatty_neg_str_null_all_false', c5],
  ['process_tty_flag_undefined_not_false', c6],
  ['strict_false_trap_falsy_guard_ok', c7],
  ['proto_chains_socket_duplex_exact', c8],
  ['write_proto_nine_names_no_rawmode', c9],
  ['read_proto_only_setrawmode_fn', c10],
];
const keys = results.map(r => r[0]);
const bad = results.filter(r => r[1] !== true).map(r => r[0]);
if (results.length !== 10 || new Set(keys).size !== 10 || bad.length > 0) {
  process.stderr.write('failed checks: ' + bad.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(keys.map(k => k + '=true\n').join(''));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_keys_three_and_fn_types=true
isatty_std_fds_boolean_false=true
isatty_regular_file_fd_false=true
isatty_closed_fd_false_no_throw=true
isatty_neg_str_null_all_false=true
process_tty_flag_undefined_not_false=true
strict_false_trap_falsy_guard_ok=true
proto_chains_socket_duplex_exact=true
write_proto_nine_names_no_rawmode=true
read_proto_only_setrawmode_fn=true
```

![Node tty.isatty 实测：isTTY 差异与流原型链 终端实测输出截图](/images/node-tty-isatty-stream-proto-check-output.png)

前两行确认模块导出清单与标准 fd 的函数判定结果。`module_keys_three_and_fn_types=true` 断言 `Object.keys(tty).sort()` 的 JSON 序列化精确为 `'["ReadStream","WriteStream","isatty"]'`、逗号拼接精确为 `'ReadStream,WriteStream,isatty'`，并且这三个值 `typeof` 全是 `'function'`（两个是类构造器函数，一个是普通函数）。也就是说 `node:tty` 默认导出对象的可枚举自有键非常精简，就是两个类加一个函数，没有一大串隐藏导出干扰阅读。`isatty_std_fds_boolean_false=true` 在 runner 非 TTY 管道下测 `tty.isatty(1)`、`tty.isatty(2)`、`tty.isatty(0)` 三个标准 fd，结果全部严格等于布尔 `false`，同时 `typeof tty.isatty(1)` 精确为字符串 `'boolean'` 且 `tty.isatty(1) !== 0` 为真——Node 这一层已经把底层 C 库的整数语义包装成了真正的 JavaScript 原始布尔值，不会返回数字 `0` 或 `1`。正文如实说明：本机脚本在捕获管道下验证的是 `false` 分支，在真实交互终端里当标准输出连接控制台时 `tty.isatty(1)` 会返回 `true`，所以沙盒断言只锁定已在管道环境确定的 `false` 与类型属性，不写死管道下必假的 `isatty(1) === true`。

第三到第五行是 `tty.isatty` 作为「宽容门卫谓词」的核心证据。`isatty_regular_file_fd_false=true` 在系统临时目录新建普通文本文件并用同步 `fs.openSync` 拿到真实文件描述符，连续两次调用 `tty.isatty(fd)` 都返回布尔 `false`，随后在 `finally` 中先 `fs.closeSync(fd)` 关闭文件句柄再让外层清理函数执行 `fs.rmSync` 删除目录——这个先后顺序在 Windows 上尤其重要，NTFS 下句柄未关就删目录容易撞见文件占用错误。`isatty_closed_fd_false_no_throw=true` 先把临时文件 fd 关闭，再把同一个旧数字 fd 传给 `tty.isatty`，依然安静返回布尔 `false` 没有进入异常。`isatty_neg_str_null_all_false=true` 把明显不合法的参数类型和数值一次性测全：负数 `-1`、字符串 `'0'`（带引号的字符而不是数字）、以及 `null`，三者全部返回原始布尔 `false` 且不抛 `TypeError` 或 `EBADF`。与 Python `os.get_terminal_size` 在非 TTY 下抛 `OSError` 的风格对比就能看清设计取向：`tty.isatty` 天生是放在 `if` 条件里的布尔门卫，调用方不需要为了防御非法 fd 而给它包一层 `try/catch`。当然工程上也别把随机大整数 fd 当探测手段乱传，用文档语义内或已验证的 fd 与常规边界值最稳。

第六、七两行正面拆解 `undefined` 与 `false` 的判定陷阱。`process_tty_flag_undefined_not_false=true` 断言 `process.stdout`、`process.stderr`、`process.stdin` 三个对象的 `isTTY` 值全为 `undefined` 且 `typeof` 全为字符串 `'undefined'`，它们都不是布尔 `false`。为什么非 TTY 下属性是 `undefined` 而不是 `false`？因为 Node 启动时根据底层 fd 是否为 TTY 决定给 `process.stdout` 包装成什么流实例：只有 TTY 流类才在原型或实例上携带 `isTTY` 标记，普通管道或套接字流包装类根本没有这个属性，读出来自然是原型链都找不到的 `undefined`。`strict_false_trap_falsy_guard_ok=true` 把这个后果写成一组精确布尔等式：令 `p` 为 `process.stdout.isTTY`，表达式 `p === false` 求值结果本身是 `false`（即严格假值比较没认出来非 TTY），而 `!p` 为 `true`，`tty.isatty(1) === false` 也为 `true`，另外 `process.stdout.fd` 精确等于数字 `1` 且 `typeof` 为 `'number'`。这四项合起来给出一条实用编码规范：用属性时要么写 `if (!process.stdout.isTTY)`（或 `if (process.stdout.isTTY === true)` 取正分支），要布尔返回值就用 `tty.isatty(fd)`，唯独避开把非 TTY 想象成 `=== false` 的写法。

最后三行只读检查两个类的原型链与方法分布，全程没有 `new` 任何 TTY 流，也没有调用任何一个方法。`proto_chains_socket_duplex_exact=true` 用 `Object.getPrototypeOf` 从 `prototype` 的直接上一层开始逐级向上走到 `Object.prototype` 之前，收集各层 `p.constructor.name` 组成数组：两个类的结果 JSON 序列化都精确等于 `["Socket","Duplex","Readable","Stream","EventEmitter"]`（共五环），且 `tty.ReadStream !== tty.WriteStream`。这条链说明 TTY 输入输出流在 Node 内部都建立在 `net.Socket` 这一 socket 型流对象之上，往上依次继承双工流、可读流、基础流与事件发射器，天然具备事件监听与流方法能力。`write_proto_nine_names_no_rawmode=true` 把 `WriteStream.prototype` 上排除 `'constructor'` 后的自有属性名排序，精确比对为 `_refreshSize`、`clearLine`、`clearScreenDown`、`cursorTo`、`getColorDepth`、`getWindowSize`、`hasColors`、`isTTY`、`moveCursor` 共 9 个名字，同时断言 `typeof tty.WriteStream.prototype.setRawMode !== 'function'` 且 `hasOwnProperty` 为假——输出流原型上根本没有 `setRawMode`，光标移动、清屏、颜色能力都在这一侧。`read_proto_only_setrawmode_fn=true` 则核对输入流 `ReadStream.prototype` 排除构造器后的自有属性名列表精确只有 `'setRawMode'` 一个元素，且 `typeof` 该属性为 `'function'`。原因很直白：原始模式（raw mode）改变的是终端对键盘输入的规范行缓冲与回显处理，让每个按键字符不等回车就立即进入输入流，属于输入端职责，挂在 `ReadStream.prototype` 上名正言顺。脚本只读描述符与方法引用确认存在性，绝不去调用它改变宿主终端状态。

## 常见报错与排查对照

下表整理了围绕 `tty.isatty`、`process` 流 `isTTY` 属性与原型方法分布最常见的误用现象和处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `process.stdout.isTTY === false` 永不成立 | 非 TTY 管道下该属性是 `undefined` 而不是布尔 `false` | 改用 `!process.stdout.isTTY` 或 `tty.isatty(1) === false` 判断 |
| `tty.isatty` 误套 `try/catch` 或按整数用 | 把它当成会抛错的系统调用或返回 0 与 1 的 C 函数 | 直接当布尔门卫放进条件判断，返回值本身就是布尔类型 |
| 在 `WriteStream` 原型上找不到 `setRawMode` | 把控制键盘输入的原始模式方法当成输出流的方法 | 原始模式属于 `ReadStream` 输入端，输出端用光标与颜色方法 |
| 断言 `ReadStream.prototype.isTTY` 为真失败 | 把实例阶段才设置的标记当成原型层固定属性 | 原型上该值为 `undefined`，真 TTY 实例与 WriteStream 原型另论 |
| 测试脚本调光标方法污染终端输出 | 为了确认方法存在而调用 `cursorTo` 或 `clearLine` 等方法 | 只读 `typeof` 或属性描述符判断方法存在，绝不实际调用 |
| `setRawMode` 退出后键盘不回显 | 真实业务开启 `setRawMode(true)` 后异常退出未恢复模式 | 开启后务必配 `try/finally` 与退出钩子恢复为 `false` |
| Windows 下删临时目录报资源占用 | 普通文件测试 fd 尚未 `closeSync` 就执行 `rmSync` | 在 `finally` 中先关闭全部已打开 fd，再递归删除临时目录 |

## 原型数据属性、描述符与继承拓扑只读验证

进阶脚本继续保持「零实例化、零方法调用、零 ANSI 输出」的纪律，用 `Object.getOwnPropertyDescriptor`、`in` 运算符和 `typeof` 进一步核对原型上的数据属性与访问器差别、`isTTY` 在 `ReadStream.prototype` 上确实连属性描述符都不存在、以及两个流类的直接父原型是否就是同一个 `net.Socket.prototype` 对象。

另外还用同一文件的两个并行打开 fd、标准流 `.fd` 编号与 `.isTTY` 的同源对照、ESM 默认导出与命名空间导入的引用一致性做了交叉验证。文件句柄全部在内层 `finally` 先关再删目录，纯同步执行不留挂起句柄。

```javascript
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tty from 'node:tty';
import * as ttyNs from 'node:tty';

function boolOf(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function inTempFile(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-tty-a-'));
  try {
    const fp = path.join(tmp, 'plain.txt');
    fs.writeFileSync(fp, 'another plain payload', 'utf8');
    return fn(fp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const wNames = Object.getOwnPropertyNames(tty.WriteStream.prototype).filter(n => n !== 'constructor');

const a1 = boolOf(() => {
  const d = Object.getOwnPropertyDescriptor(tty.WriteStream.prototype, 'isTTY');
  return tty.WriteStream.prototype.isTTY === true && typeof tty.WriteStream.prototype.isTTY === 'boolean'
    && d !== undefined && d.value === true && typeof d.get === 'undefined' && typeof d.writable === 'boolean';
});

const a2 = boolOf(() => {
  const d = Object.getOwnPropertyDescriptor(tty.ReadStream.prototype, 'isTTY');
  return tty.ReadStream.prototype.isTTY === undefined && typeof tty.ReadStream.prototype.isTTY === 'undefined'
    && d === undefined && !Object.prototype.hasOwnProperty.call(tty.ReadStream.prototype, 'isTTY');
});

const a3 = boolOf(() => {
  const directR = Object.getPrototypeOf(tty.ReadStream.prototype);
  const directW = Object.getPrototypeOf(tty.WriteStream.prototype);
  const fnNames = wNames.filter(n => n !== 'isTTY');
  const allFns = fnNames.every(n => typeof tty.WriteStream.prototype[n] === 'function');
  return directR === net.Socket.prototype && directW === net.Socket.prototype && directR === directW && allFns;
});

const a4 = boolOf(() => {
  const inputs = [0, 1, 2, -1, '0', null];
  return inputs.every(x => {
    const r = tty.isatty(x);
    return typeof r === 'boolean' && Object.is(r, false) && r !== 0;
  });
});

const a5 = boolOf(() => inTempFile((fp) => {
  const fd1 = fs.openSync(fp, 'r');
  try {
    const fd2 = fs.openSync(fp, 'r+');
    try {
      return tty.isatty(fd1) === false && tty.isatty(fd2) === false;
    } finally {
      fs.closeSync(fd2);
    }
  } finally {
    fs.closeSync(fd1);
  }
}));

const a6 = boolOf(() => {
  const triples = [[process.stdin, 0], [process.stdout, 1], [process.stderr, 2]];
  return triples.every(([s, fdNum]) => (
    s.fd === fdNum && Number.isInteger(s.fd) && tty.isatty(s.fd) === false && s.isTTY === undefined
  ));
});

const a7 = boolOf(() => (
  'on' in tty.ReadStream.prototype && typeof tty.ReadStream.prototype.on === 'function'
  && 'on' in tty.WriteStream.prototype && typeof tty.WriteStream.prototype.on === 'function'
  && 'pipe' in tty.WriteStream.prototype && typeof tty.WriteStream.prototype.pipe === 'function'
  && 'cursorTo' in tty.WriteStream.prototype && !('cursorTo' in tty.ReadStream.prototype)
  && ('setRawMode' in tty.ReadStream.prototype) && !('setRawMode' in tty.WriteStream.prototype)
));

const a8 = boolOf(() => (
  tty.ReadStream.name === 'ReadStream' && tty.WriteStream.name === 'WriteStream'
  && tty.ReadStream.prototype.constructor === tty.ReadStream
  && tty.WriteStream.prototype.constructor === tty.WriteStream
  && tty.ReadStream.prototype !== tty.WriteStream.prototype
));

const a9 = boolOf(() => {
  const dRaw = Object.getOwnPropertyDescriptor(tty.ReadStream.prototype, 'setRawMode');
  const dCur = Object.getOwnPropertyDescriptor(tty.WriteStream.prototype, 'cursorTo');
  const dIs = Object.getOwnPropertyDescriptor(tty.WriteStream.prototype, 'isTTY');
  return dRaw !== undefined && typeof dRaw.value === 'function' && typeof dRaw.get === 'undefined'
    && dCur !== undefined && typeof dCur.value === 'function' && typeof dCur.get === 'undefined'
    && dIs !== undefined && 'value' in dIs && !('get' in dIs);
});

const a10 = boolOf(() => (
  ttyNs.default === tty && ttyNs.isatty === tty.isatty
  && ttyNs.ReadStream === tty.ReadStream && ttyNs.WriteStream === tty.WriteStream
  && Object.keys(tty).length === 3
  && [tty.isatty(1), tty.isatty(1), tty.isatty(1)].every(v => v === false)
));

const results = [
  ['write_proto_tty_flag_data_prop_true', a1],
  ['read_proto_lacks_tty_flag_descriptor', a2],
  ['proto_direct_super_net_socket_same', a3],
  ['isatty_returns_primitive_bool_false', a4],
  ['two_file_fds_both_isatty_false', a5],
  ['stream_fd_numbers_and_tty_flag_undefined', a6],
  ['inherited_stream_and_event_props_split', a7],
  ['ctor_names_backlinks_and_distinct_proto', a8],
  ['method_descriptors_plain_value_fn', a9],
  ['esm_default_named_exports_consistent', a10],
];
const keys = results.map(r => r[0]);
const bad = results.filter(r => r[1] !== true).map(r => r[0]);
if (results.length !== 10 || new Set(keys).size !== 10 || bad.length > 0) {
  process.stderr.write('failed adv checks: ' + bad.join(',') + '\n');
  process.exit(1);
}
process.stdout.write(keys.map(k => k + '=true\n').join(''));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
write_proto_tty_flag_data_prop_true=true
read_proto_lacks_tty_flag_descriptor=true
proto_direct_super_net_socket_same=true
isatty_returns_primitive_bool_false=true
two_file_fds_both_isatty_false=true
stream_fd_numbers_and_tty_flag_undefined=true
inherited_stream_and_event_props_split=true
ctor_names_backlinks_and_distinct_proto=true
method_descriptors_plain_value_fn=true
esm_default_named_exports_consistent=true
```

前两行用属性描述符把 `isTTY` 的存储方式讲透。`write_proto_tty_flag_data_prop_true=true` 对 `WriteStream.prototype` 调 `Object.getOwnPropertyDescriptor(proto, 'isTTY')`，断言描述符对象存在且 `.value` 严格等于 `true`、`typeof` 该属性值是 `'boolean'`，同时 `typeof d.get === 'undefined'` 且 `typeof d.writable === 'boolean'`——这证明 `isTTY` 不是动态计算的 getter 访问器，而是直接挂在原型上的普通数据属性，值就是字面 `true`。`read_proto_lacks_tty_flag_descriptor=true` 检查 `ReadStream.prototype.isTTY`：值是 `undefined`、`typeof` 是 `'undefined'`，并且 `Object.getOwnPropertyDescriptor` 返回的本身就是 `undefined`、`Object.prototype.hasOwnProperty.call` 为 `false`——它不只是值为空，而是原型上**连这个自有属性都没有定义**。这解释了输入与输出 TTY 流在类设计上的差异：输出流类把 `isTTY` 直接固定在原型上作为类级身份标记，而输入流的 `isTTY` 标记留到真正构造实例的阶段再放到实例上（在非 TTY 环境下 `process.stdin` 又不是该类的实例，所以同样读不到 `true`）。读描述符还带来一个纯安全红利：当你只想知道原型成员是不是函数或值时，读 `descriptor.value` 再 `typeof` 不会触发任何 getter 代码执行，比直接读属性名更干净。

第三行 `proto_direct_super_net_socket_same=true` 把原型链第一环从「名字相同」升级成「对象身份相同」：断言 `Object.getPrototypeOf(tty.ReadStream.prototype) === net.Socket.prototype` 与 `Object.getPrototypeOf(tty.WriteStream.prototype) === net.Socket.prototype` 同时为真，且两者的直接父原型对象引用彼此严格相等。也就是说两个 TTY 流类都**直接继承自同一个 `net.Socket` 的 `prototype`**，这与 basic 里 `constructor.name` 链条首环 `'Socket'` 互相印证。该行还遍历了 `WriteStream.prototype` 那 9 个自有名中除 `'isTTY'` 外的 8 个名字，逐一断言 `typeof tty.WriteStream.prototype[n] === 'function'`——只是对函数引用做类型检查，从不加括号调用，因此连 `_refreshSize` 或 `getWindowSize` 这样的名字都只作为只读函数对象验证而不会去碰控制台尺寸。第七行 `inherited_stream_and_event_props_split=true` 用 `in` 运算符（会沿原型链向上找）补充了继承能力视角：`'on' in tty.ReadStream.prototype` 与 `'on' in tty.WriteStream.prototype` 都为真且 `typeof` 为 `'function'`（`EventEmitter` 事件订阅能力沿链继承下来），`'pipe' in tty.WriteStream.prototype` 同样为真且是函数（沿 `Duplex`、`Readable` 链继承的可读流管道能力，说明 `WriteStream` 底层原型链上也能找到流式方法而不只是那几个终端自有方法）；同时 `'cursorTo' in tty.WriteStream.prototype` 为真而 `'cursorTo' in tty.ReadStream.prototype` 为假，`'setRawMode' in tty.ReadStream.prototype` 为真而 `'setRawMode' in tty.WriteStream.prototype` 为假——`in` 沿链查找后的有无关系与自有属性分布完全自洽。

第四、五、六行从输入侧与文件 fd 侧交叉验证布尔返回值和 fd 编号。`isatty_returns_primitive_bool_false=true` 对 `[0, 1, 2, -1, '0', null]` 六个输入逐个断言返回结果满足 `typeof r === 'boolean'`、`Object.is(r, false)` 且 `r !== 0`：`Object.is` 严格区分原始布尔与任何包装对象或数字，`r !== 0` 再补一刀证明它不是数字零，彻底坐实「返回原生布尔 `false` 而非整数 0」这一性质。`two_file_fds_both_isatty_false=true` 在同一个普通临时文件上同时打开两个文件描述符（一个 `'r'` 只读打开、一个 `'r+'` 读写打开），两个 fd 在各自打开期间分别测 `tty.isatty` 都是 `false`，然后在嵌套 `try/finally` 里先关 `fd2` 再关 `fd1`，最外层 `finally` 才删除临时目录——文件打开方式不同、文件描述符不同，但只要是普通磁盘文件就不会被误判成终端。`stream_fd_numbers_and_tty_flag_undefined=true` 把 `[process.stdin, 0]`、`[process.stdout, 1]`、`[process.stderr, 2]` 三组配对逐一核对：`.fd` 精确等于对应数字编号且 `Number.isInteger` 为真，而对这同一个数字 fd 调 `tty.isatty(s.fd)` 得到 `false` 的同时读 `s.isTTY` 得到 `undefined`。同一个底层 fd 身份，函数谓词给确定布尔 `false`、流实例属性给 `undefined`，这组并排结果正是 basic 里概念差异在三个标准流上的完整落地。

最后三行核对构造器反向引用、方法描述符形态与模块导出引用一致性。`ctor_names_backlinks_and_distinct_proto=true` 断言 `tty.ReadStream.name` 精确为 `'ReadStream'`、`tty.WriteStream.name` 为 `'WriteStream'`，各自的 `.prototype.constructor` 指回各自的构造器本身，且两个 `.prototype` 对象引用互不相同——虽然它们共享同一个父原型 `net.Socket.prototype`，但各自的原型层对象彼此独立，因此在 `WriteStream.prototype` 上看到的 9 个终端方法不会混进 `ReadStream.prototype` 的自有名列表。`method_descriptors_plain_value_fn=true` 对 `setRawMode`（在 `ReadStream.prototype` 上）与 `cursorTo`（在 `WriteStream.prototype` 上）的属性描述符断言 `typeof d.value === 'function'` 且 `typeof d.get === 'undefined'`，同时对 `WriteStream` 的 `isTTY` 描述符断言 `'value' in dIs` 为真且 `'get' in dIs` 为假——证明这两个原型方法同样都是普通值数据属性（方法函数字面量挂在原型对象上），不是 getter 包装，因此读取属性描述符不会执行隐式代码。`esm_default_named_exports_consistent=true` 则把模块导入形态收尾核对清楚：以 `import tty from 'node:tty'` 拿默认导出、同时用 `import * as ttyNs from 'node:tty'` 拿命名空间对象，断言 `ttyNs.default === tty` 严格相等、`ttyNs.isatty === tty.isatty`、`ttyNs.ReadStream === tty.ReadStream`、`ttyNs.WriteStream === tty.WriteStream` 全部同引用，且 `Object.keys(tty).length === 3`，最后连续三次调用 `tty.isatty(1)` 结果全为 `false`。所以在 ESM 里你用默认导入再点属性，或者用命名空间导入直接解构 `isatty`，拿到的都是同一个函数引用，行为完全等价，不存在两套不同的 `isatty` 实现。

## 注意事项与适用边界

- 判断非 TTY 时不要写 `process.stdout.isTTY === false`（属性常为 `undefined`）；改用 `!process.stdout.isTTY` 或 `tty.isatty` 更稳妥。
- 本篇沙盒脚本在捕获管道非 TTY 环境下实测锁定的是 `isatty` 返回 `false` 的分支；真实交互终端中 stdout 为 TTY 时 `tty.isatty(1)` 返回 `true`，测试断言要注意运行环境。
- `setRawMode` 属于输入流 `ReadStream`；真实业务开启原始模式后必须在 `try/finally` 和退出处理里恢复为关闭状态，否则用户终端可能停留在不回显的原始模式。
- 只读探测原型时优先读属性描述符与 `typeof` 函数类型，不要为了验证原型链去实例化 `tty.ReadStream` 或 `tty.WriteStream`，也不要调用光标移动或清屏方法污染输出。

