---
title: Node util.stripVTControlCharacters 剥除 ANSI 与 OSC 序列：BEL/ST 终止与残余边界实测
slug: node-util-stripvtcontrolcharacters-ansi-osc-strip
summary: 实测 stripVTControlCharacters 剥除 ANSI 序列边界。
category: terminal-shell
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-28'
publishedAt: '2026-09-28'
tags:
- nodejs
- util
- ansi
- osc
- terminal
---

Node.js `node:util` 的 `stripVTControlCharacters(str)` 是字符串到字符串的纯函数，用来剥除 ANSI 等控制序列，但它按正则模式匹配而非终端状态机，边界行为有不少实测细节。

基础能力上，它不仅剥 SGR 颜色（普通色、256 色、24 位 RGB 与冒号参数），也剥非 SGR 的 CSI（光标移动、清屏）和带 `?` 的私有模式序列。OSC 无论用 BEL 还是 ST（ESC 加反斜杠）结尾都能剥净开闭标记只留可见文字；单字节 C1 的 CSI（0x9b）会被剥，而 C1 的 OSC（0x9d 与 0x9c）却保留。

参数校验很严格：数字、`null`、Buffer、对象、Symbol 甚至 `new String` 包装对象都不自动转字符串，统一抛 `code` 为 `ERR_INVALID_ARG_TYPE` 的 `TypeError`。无 ESC 字节的普通方括号文本也不会被误删。

另有两点值得注意：对 DCS、未闭合 OSC 等畸形输入只做前缀匹配，可能留下 ESC、BEL 或载荷残余，不宜当安全清除器；`util.inspect` 彩色输出剥色后在常规选项下与关颜色一致，但 `showHidden: true` 等场景会因折行宽度按带色串计算而出现换行差异。

## 操作与核心参数

下面这段核心代码全程在纯内存中操作字符串（不读写文件、不访问网络），源码里只用 `String.fromCharCode(27)` 和 `String.fromCharCode(7)` 构造 ESC 与 BEL 而不含任何字面控制字节；通过 `show` 辅助函数把结果用 JSON 序列化并把非 ASCII 字符转成 `\uXXXX` 形式打印，因此终端里看到的一行行都是纯 ASCII、控制字符位置一目了然。

把代码保存为 `strip_core.mjs` 后用 Node.js v26.13.1 直接执行即可，所有非字符串调用都包在 try/catch 里以文本形式输出错误码与消息，不会产生未捕获异常：

```javascript
import util from 'node:util';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const strip = util.stripVTControlCharacters;

const show = (v) => JSON.stringify(v).replace(/[^\x20-\x7e]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

const cap = (fn) => {
  try {
    return 'OK ' + show(fn());
  } catch (e) {
    return `${e.name} (${e.code}) ${e.message}`;
  }
};

console.log('node version =', process.version);
console.log('strip length and named same =', strip.length, util.stripVTControlCharacters === strip);
console.log('SGR 31m red =', show(strip(ESC + '[31mred' + ESC + '[0m')));
console.log('SGR 256 color =', show(strip(ESC + '[38;5;208m' + 'orange' + ESC + '[0m')));
console.log('SGR 24bit rgb =', show(strip(ESC + '[38;2;10;20;30m' + 'rgb' + ESC + '[0m')));
console.log('CSI erase line 2K =', show(strip(ESC + '[2Kline')));

const oscBel = ESC + ']8;;https://example.test' + BEL + 'LINK' + ESC + ']8;;' + BEL;
const oscSt = ESC + ']8;;https://example.test' + ESC + '\\' + 'LINK' + ESC + ']8;;' + ESC + '\\';
console.log('OSC hyperlink BEL end =', show(strip(oscBel)));
console.log('OSC hyperlink ST end =', show(strip(oscSt)));
console.log('bare bracket string kept =', show(strip('[31mred[0m]')));

const ml = ESC + '[32mline1' + ESC + '[0m\nline2 ' + ESC + '[1mbold' + ESC + '[0m\r\nline3';
console.log('multiline strip =', show(strip(ml)));

const c1csi = String.fromCharCode(0x9b);
const c1osc = String.fromCharCode(0x9d) + '0;title' + String.fromCharCode(0x9c) + 'after';
console.log('C1 CSI 0x9b strip =', show(strip(c1csi + '31mred')));
console.log('C1 OSC 0x9d kept unchanged =', strip(c1osc) === c1osc);

const obj = { a: 1, b: 'text', list: [1, 2, 3] };
const cInsp = util.inspect(obj, { colors: true });
const pInsp = util.inspect(obj, { colors: false });
console.log('inspect default strip equals plain =', strip(cInsp) === pInsp);

const reObj = { re: /abc/gi };
const cHid = strip(util.inspect(reObj, { colors: true, showHidden: true }));
const pHid = util.inspect(reObj, { colors: false, showHidden: true });
console.log('inspect showHidden strip equals plain =', cHid === pHid);
console.log('inspect showHidden stripped text =', show(cHid));
console.log('inspect showHidden plain text =', show(pHid));

for (const v of [undefined, null, 123, Buffer.from('abc'), new String('abc')]) {
  console.log('non-string input ->', cap(() => strip(v)));
}

const prog = ESC + '[2K\rProgress: 10%' + ESC + '[2K\rProgress: 100%' + ESC + '[0m';
console.log('progress CR text after strip =', show(strip(prog)));
console.log('unicode preserved =', show(strip(ESC + '[32m\u4e2d\u6587' + ESC + '[0m')));
```

| 使用与注意点 | 本机 v26.13.1 实测剥除结果 | 使用与注意点 |
|---|---|---|
| SGR 颜色与文本样式参数序列 | 普通色、256 色、24 位 RGB、复合参数、冒号分隔参数及空参数 SGR 均完整剥除 | 颜色样式剥离最干净的一类；不影响中间的普通文字内容 |
| 非 SGR 的普通 CSI 控制序列 | 清行、光标上移、清屏、归位以及带问号的私有模式开关均被剥除 | 带叹号或美元符号等部分中间字节的 CSI 可能不匹配原样保留 |
| OSC 超链接开闭与窗口标题序列 | BEL 结尾和 ST（ESC 加反斜杠）结尾两种形式都剥除标记只留中间可见文字 | OSC 0 标题与 OSC 8 超链接开闭均支持；OSC 52 剪贴板数据体在测试形式下也被剥 |
| 不含 ESC 字节的普通方括号文本 | 缺少 ESC 引入字节的文本如字面方括号加数字序列原样返回不动 | 可以放心处理含数组下标说明的普通日志，不会把正常文本当颜色码删掉 |
| 非字符串类型参数的错误输入行为 | 所有非原始 string 类型均抛 TypeError，err.code 为 ERR_INVALID_ARG_TYPE | Buffer 或 String 包装对象也不会自动转字符串；先显式调用 toString 再传入 |
| C1 单字节控制码与 CR 回车保留 | 单字节 CSI（0x9b）剥除但单字节 OSC（0x9d）保留；普通文本中的 CR 与 LF 保留 | 剥除不等于终端仿真：进度条回车与中间百分比文本仍留在结果字符串里 |

## 清洗 CI 混合终端日志时区分「剥除控制序列」与「还原屏幕画面」

假设你在写一个 CI 日志聚合工具：子进程输出里既有普通的编译错误文本，又混杂了彩色编译器输出的 SGR 序列、进度条的擦行与光标上移序列、某些终端链接插件注入的 OSC 8 超链接，甚至还有为了好看而输出的窗口标题修改序列。你想在把日志入库或塞进 HTML 页面之前先拿到「肉眼可见的那层文本」。最直觉的想法是调用 `util.stripVTControlCharacters` 一行搞定，方向没错，但你必须先搞清楚它**剥什么、留什么**，否则入库后的文本可能比预想的多出控制字节。

先验证最日常的场景。对带 `ESC[31m` 和 `ESC[0m` 的普通彩色日志，`ESC[38;5;208m` 的 256 色、`ESC[38;2;10;20;30m` 的真彩色、`ESC[1;4;31m` 的粗体下划线组合，以及用冒号分隔的 `ESC[38:2:10:20:30m`，实测都能完整剥掉颜色码而只留中间文字。OSC 超链接更是常见需求：无论是 BEL 结尾的 `ESC]8;;https://...` 加标签再加 `ESC]8;;` 加 BEL，还是用 `ESC` 加反斜杠（ST 序列）作为结束符的版本，剥除后都精确剩下链接显示文字 `LINK`，开闭 OSC 本身一个字节都不剩。反过来，如果字符串里没有 ESC 字节、只有 `'[31mred[0m'` 这种普通可见字符，函数会原样返回不做任何改动——这意味着你不会因为用户文本里恰好出现方括号数字而误删正常内容。

接着看多行与终端重绘的边界。把带 ANSI 颜色的三行文本（其中混有 LF 和 CRLF）送进去，颜色码被剥掉而 LF 与 CRLF 原封不动保留。但换成进度条场景就不同了：输入 `ESC[2K` 加回车符再写 `Progress: 10%`，再 `ESC[2K` 加回车写 `Progress: 100%`，剥除结果是 `\rProgress: 10%\rProgress: 100%`——回车符 `\r` 保留着，中间状态 `10%` 也没有被后面的 `100%` 覆盖。原因是这个函数只删除转义序列本身，**不模拟终端的光标移动和覆写语义**；如果你的业务目标是「还原终端最终屏幕画面」，剥控制码只是第一步，后面还需要终端仿真层或自行按回车分段处理。

最后是非字符串输入与字符集。源码建议用 `String.fromCharCode(27)` 和 `String.fromCharCode(7)` 在运行时拼接测试序列，这样既避免源码文件混入肉眼看不见的原始控制字节，也避免仓库里误带 ESC 字节。当上游传进来的是 `Buffer`（比如刚 `Buffer.concat` 完忘了 `.toString('utf8')`）时，函数**不会**像某些工具函数那样悄悄帮你 `toString`，而是立刻抛 `TypeError`，`code` 为 `ERR_INVALID_ARG_TYPE`，消息明确写出 `The "str" argument must be of type string. Received an instance of Buffer`。所以在数据管道边界上应当显式完成编码解码（`buf.toString('utf8')`）再调它，同时保留对中文与 emoji 等多字节 Unicode 字符的完好保留。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';
import { stripVTControlCharacters as namedStrip } from 'node:util';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const strip = util.stripVTControlCharacters;

const checks = {};
const test = (name, fn) => {
  try {
    checks[name] = !!fn();
  } catch {
    checks[name] = false;
  }
};

const capCode = (fn) => {
  try {
    fn();
    return 'NO_ERR';
  } catch (e) {
    return e.code || e.name;
  }
};

test('sgr_basic_256_and_24bit_rgb_and_colon_params_stripped_cleanly', () => {
  return strip(ESC + '[31mred' + ESC + '[0m') === 'red'
    && strip(ESC + '[38;5;208morange' + ESC + '[0m') === 'orange'
    && strip(ESC + '[38;2;10;20;30mrgb' + ESC + '[0m') === 'rgb'
    && strip(ESC + '[1;4;31mboldul' + ESC + '[0m') === 'boldul'
    && strip(ESC + '[m' + 'defreset' + ESC + '[0m') === 'defreset'
    && strip(ESC + '[38:2:10:20:30m' + 'colon' + ESC + '[0m') === 'colon'
    && strip(ESC + '[38:5:208m' + 'c256') === 'c256'
    && typeof strip('plain') === 'string';
});

test('csi_non_sgr_cursor_erase_private_mode_stripped_and_bang_intermediate_kept', () => {
  return strip(ESC + '[2Kline') === 'line'
    && strip('a' + ESC + '[1A' + 'b') === 'ab'
    && strip(ESC + '[2Jclear') === 'clear'
    && strip(ESC + '[Hhome') === 'home'
    && strip(ESC + '[?25lhidden' + ESC + '[?25h') === 'hidden'
    && strip(ESC + '[?1000;1006hX' + ESC + '[?1000;1006l') === 'X'
    && strip(ESC + '[!pX') === ESC + '[!pX';
});

test('osc_hyperlink_with_bel_terminator_stripped_keeping_link_label', () => {
  const open = ESC + ']8;;https://example.test' + BEL;
  const close = ESC + ']8;;' + BEL;
  const openQ = ESC + ']8;;https://example.test/a?b=1&c=2' + BEL;
  return strip(open + 'LINK' + close) === 'LINK'
    && strip(openQ + 'TXT' + close) === 'TXT'
    && strip(ESC + ']0;my title' + BEL + 'body') === 'body'
    && strip(open + 'first' + close + ' mid ' + open + 'second' + close) === 'first mid second';
});

test('osc_terminated_by_st_esc_backslash_stripped_same_as_bel_and_mixed', () => {
  const stOpen = ESC + ']8;;https://example.test' + ESC + '\\';
  const stClose = ESC + ']8;;' + ESC + '\\';
  const mixed = 'a' + ESC + '[31m' + 'red' + ESC + '[0m' + ESC + ']8;;https://x.test' + BEL + 'link' + ESC + ']8;;' + BEL + 'z';
  return strip(stOpen + 'LINK' + stClose) === 'LINK'
    && strip(ESC + ']0;my window title' + ESC + '\\' + 'body') === 'body'
    && strip(ESC + ']' + ESC + '\\' + 'after') === 'after'
    && strip(stOpen) === ''
    && strip(mixed) === 'aredlinkz';
});

test('bare_bracket_sequences_without_esc_and_plain_text_not_modified', () => {
  const bare = '[31mred[0m';
  const visible = 'arr[0] = [31] and [2K] and x[38;5;1m';
  return strip(bare) === bare
    && strip(visible) === visible
    && strip('hello plain 123 [ok]') === 'hello plain 123 [ok]'
    && strip('') === ''
    && strip(bare + ESC) === bare + ESC;
});

test('multiline_ansi_text_preserves_lf_crlf_and_visible_content', () => {
  const input = ESC + '[32mline1' + ESC + '[0m\nline2 ' + ESC + '[1mbold' + ESC + '[0m\r\nline3';
  const out = strip(input);
  return out === 'line1\nline2 bold\r\nline3'
    && out.split('\n').length === 3
    && strip(out) === out
    && input !== out;
});

test('c1_single_byte_csi_0x9b_stripped_while_c1_osc_0x9d_kept', () => {
  const c1csi = String.fromCharCode(0x9b);
  const c1osc = String.fromCharCode(0x9d);
  const c1st = String.fromCharCode(0x9c);
  const oscStr = c1osc + '0;title' + c1st + 'after';
  return strip(c1csi + '31mred' + c1csi + '0m') === 'red'
    && strip('A' + c1csi + '38;5;123m' + 'B') === 'AB'
    && strip('A' + c1csi + '31') === 'A'
    && strip(oscStr) === oscStr;
});

test('util_inspect_colors_true_stripped_equals_colors_false_for_common_values', () => {
  const objs = [
    { a: 1, b: 'text', c: [true, null, undefined, { nested: 'deep' }], d: -3.14 },
    { s: 'quote " inside', long: 'x'.repeat(120), fn: function demoFn(a, b) { return a + b; } },
    [1, 'two', { three: [4, 5] }, 'unicode-\u4e2d'],
  ];
  return objs.every((obj) => {
    const colored = util.inspect(obj, { colors: true });
    const plain = util.inspect(obj, { colors: false });
    const out = strip(colored);
    return colored.includes(ESC) && !plain.includes(ESC) && out === plain && strip(plain) === plain;
  });
});

test('non_string_inputs_throw_typeerror_err_invalid_arg_type_not_coerced', () => {
  const vals = [undefined, null, 123, -1.5, true, false, Buffer.from('abc'), { a: 1 }, ['a'], Symbol('s'), new String('abc')];
  const allThrow = vals.every((v) => {
    try {
      strip(v);
      return false;
    } catch (e) {
      return e instanceof TypeError && e.name === 'TypeError' && e.code === 'ERR_INVALID_ARG_TYPE';
    }
  });
  return allThrow
    && capCode(() => strip(undefined)) === 'ERR_INVALID_ARG_TYPE'
    && capCode(() => strip(Buffer.from('abc'))) === 'ERR_INVALID_ARG_TYPE'
    && capCode(() => strip('')) === 'NO_ERR';
});

test('node_version_named_export_identity_and_api_function_signature', () => {
  const sample = ESC + '[31m' + 'ok' + ESC + '[0m' + ESC + ']8;;https://x' + BEL + 'link' + ESC + ']8;;' + BEL;
  const once = strip(sample);
  return process.version === 'v26.13.1'
    && typeof util.stripVTControlCharacters === 'function'
    && util.stripVTControlCharacters.length === 1
    && namedStrip === util.stripVTControlCharacters
    && once === 'oklink'
    && strip(once) === once;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sgr_basic_256_and_24bit_rgb_and_colon_params_stripped_cleanly=true
csi_non_sgr_cursor_erase_private_mode_stripped_and_bang_intermediate_kept=true
osc_hyperlink_with_bel_terminator_stripped_keeping_link_label=true
osc_terminated_by_st_esc_backslash_stripped_same_as_bel_and_mixed=true
bare_bracket_sequences_without_esc_and_plain_text_not_modified=true
multiline_ansi_text_preserves_lf_crlf_and_visible_content=true
c1_single_byte_csi_0x9b_stripped_while_c1_osc_0x9d_kept=true
util_inspect_colors_true_stripped_equals_colors_false_for_common_values=true
non_string_inputs_throw_typeerror_err_invalid_arg_type_not_coerced=true
node_version_named_export_identity_and_api_function_signature=true
```

![Node util.stripVTControlCharacters 剥除 ANSI 与 OSC 序列：BEL/ST 终止与残余边界实测 终端实测输出截图](/images/node-util-stripvtcontrolcharacters-ansi-osc-strip-output.png)

基础脚本 10 项检查全部为 true，在干净沙盒中以退出码 0 结束且 stderr 完全为空。下面按输出键说明实测结论：

- SGR 与 CSI 覆盖范围：`sgr_basic_256_and_24bit_rgb_and_colon_params_stripped_cleanly` 验证 `31m` 普通红色、`38;5;208m` 256 色、`38;2;10;20;30m` 真彩色、`1;4;31m` 组合参数、空参数 `[m` 以及冒号分隔的 SGR 参数都能被剥成纯可见文本，返回值类型为 `string` 且函数自身 `length` 属性为 1。`csi_non_sgr_cursor_erase_private_mode_stripped_and_bang_intermediate_kept` 显示非 SGR 的 CSI（`2K` 清行、`1A` 光标上移、`2J` 清屏、`H` 归位）以及私有模式（`?25l` 隐藏光标、`?1000;1006h` 鼠标跟踪）都被剥掉；但带感叹号中间字节的 `ESC[!pX` 不被匹配，原样保留。
- OSC 的 BEL 与 ST 双终止支持：`osc_hyperlink_with_bel_terminator_stripped_keeping_link_label` 确认以 BEL 结束的 OSC 8 超链接（含带查询参数 ?b=1&c=2 的 URL）开闭标记被完整去掉只留标签文字，OSC 0 窗口标题序列同理，同一行多个超链接剥完后可见文字顺序不变。`osc_terminated_by_st_esc_backslash_stripped_same_as_bel_and_mixed` 专门验证了用 ST（两个字符：`ESC` 和反斜杠）结尾的 OSC 超链接与标题同样剥得干干净净（结果精确等于 `LINK` 和 `body`），空参数 OSC 加 ST 直接变空串，BEL 结束的 OSC 与 SGR 混排时只保留可见字符 `aredlinkz`。
- 不误伤普通文本与多行结构：`bare_bracket_sequences_without_esc_and_plain_text_not_modified` 确认没有 ESC 前缀的 `'[31mred[0m'`、arr[0] = [31] 等可见方括号文本完全不变，空字符串输入返回空字符串，末尾单独一个 ESC 字节也不动。`multiline_ansi_text_preserves_lf_crlf_and_visible_content` 验证混合 LF 与 CRLF 的三行彩色文本剥色后精确等于 `line1\nline2 bold\r\nline3`，按 LF 切分仍是 3 行且再次剥除幂等不变。
- 单字节 C1 控制码的差异：`c1_single_byte_csi_0x9b_stripped_while_c1_osc_0x9d_kept` 揭示了一个重要细节——单字节形式的 CSI 引入符（Unicode U+009B，ASCII 值 0x9b）会被识别并剥掉后续参数（含未完整结束的 `0x9b` 加 `31` 也只留下前缀普通字符），但单字节 OSC 引入符 U+009D（0x9d）配 U+009C 结束符组成的序列却**原样保留**（比较 === 完全相等）。如果业务要求把这类 C1 控制字符也清除，需要自行补充处理。
- `util.inspect` 对齐与非字符串报错：`util_inspect_colors_true_stripped_equals_colors_false_for_common_values` 对三组普通对象、嵌套数组、含引号长字符串和函数值验证 `util.inspect(obj, { colors: true })` 带色且含 ESC，剥除后与 `colors: false` 的输出逐字符相等。`non_string_inputs_throw_typeerror_err_invalid_arg_type_not_coerced` 覆盖 `undefined`、`null`、数字、布尔、Buffer、对象、数组、Symbol 和 `new String('abc')` 共 11 个非原始字符串输入，全部同步抛出 `TypeError` 且 `err.code` 精确为 `ERR_INVALID_ARG_TYPE`，没有任何自动转字符串行为；而传空字符串则正常返回不报错。最后的 `node_version_named_export_identity_and_api_function_signature` 核对本机版本为 v26.13.1、命名导出与默认导出上的函数引用全等。

## 常见报错与排查对照

`stripVTControlCharacters` 是模式匹配剥除器而不是严格解析器，排错的核心不是「为什么报错」（它对字符串内容几乎从不报错），而是「为什么剥完还剩控制字节」或「为什么非字符串输入直接抛异常」。下表给出典型异常与残余现象的处理方法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 抛 `ERR_INVALID_ARG_TYPE` 且 `code` 为该值 | 传入了 Buffer、undefined、null 或数字等非原始字符串类型，函数不做隐式类型转换 | 在管道入口显式做 `buf.toString('utf8')` 或 String 转换（对 null 先判空），再调剥除函数 |
| 剥完后字符串里仍残留单个 ESC 或 BEL 字节 | 畸形序列如双 ESC、DCS 载荷或未完整 OSC 按前缀部分匹配，留下 ESC、BEL 或载荷文字 | 若场景要求零控制字节，剥除后再用控制字符正则补清剩余 C0/C1 控制码，不要把本函数当安全边界 |
| C1 单字节 OSC 序列剥不掉 | 函数识别 0x9b 的 C1 CSI 但不处理 0x9d 开头的 C1 OSC（含 0x9c 结束符） | 先在源头规范化为 7 位 ESC 序列，或对 0x9d 与 0x9c 等 C1 控制字符单独做转义过滤 |
| 进度条日志剥完后出现多段百分比和回车符 | 函数保留了 CR 回车字符与各阶段文本，不做终端光标回退覆盖 | 业务若只要最终进度，按回车符切分取最后一段或引入终端屏幕仿真库处理 |
| `util.inspect` 彩色输出剥色后与普通输出换行不同 | `showHidden: true` 等选项下内部折行宽度计算受颜色序列长度影响，布局在剥色前已定 | 需要纯文本就一开始给 `util.inspect` 传 `colors: false`，不要先彩色再剥色来对齐格式 |
| 测试脚本里直接写 ESC 字面字节难以维护 | 把 0x1b 原始控制字节写进源码后编辑器看不见、diff 难审查且易误删 | 在源码里用 `String.fromCharCode(27)` 与 `String.fromCharCode(7)` 运行时构造 ESC 与 BEL |

## 进阶实测：畸形 ESC/OSC 部分匹配、DCS 残余与安全输入边界

进阶脚本把 `stripVTControlCharacters` 放到非理想输入下压测：双 ESC 嵌套、缺少结束符的 OSC、中间夹 CSI 的 OSC、DCS 与 APC 字符串引入符、普通文本里孤立出现的 BEL 字节、C1 形式序列，以及八种非字符串输入的逐字错误消息比对。

同时我们还测试了 `util.inspect` 在 `showHidden: true` 下正则对象折行不一致的现象、200 组固定随机种子拼接序列的幂等性，以及进度条回车与 Unicode 文本的保留边界。所有结果均来自 Node.js v26.13.1 实测，不按正则源码猜测而按真实输入输出对断言。

```javascript
import util from 'node:util';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const strip = util.stripVTControlCharacters;

const checks = {};
const test = (name, fn) => {
  try {
    checks[name] = !!fn();
  } catch {
    checks[name] = false;
  }
};

test('esc_two_byte_sequences_single_char_prefixes_stripped_leaving_payload', () => {
  return strip(ESC + '7') === ''
    && strip(ESC + '8') === ''
    && strip(ESC + 'Mtext') === 'text'
    && strip(ESC + 'Ntext') === 'text'
    && strip(ESC + 'Otext') === 'text'
    && strip(ESC + 'c' + 'reset') === 'reset'
    && strip(ESC + 'P' + 'hello') === 'hello';
});

test('incomplete_csi_and_intermediate_byte_sequences_have_exact_partial_matching', () => {
  return strip('abc' + ESC) === 'abc' + ESC
    && strip('abc' + ESC + '[') === 'abc' + ESC + '['
    && strip(ESC + '[!pX') === ESC + '[!pX'
    && strip(ESC + '[$pX') === ESC + '[$pX'
    && strip(ESC + '[1 qX') === ' qX'
    && strip(ESC + '[?25l' + 'v') === 'v'
    && strip(ESC + '[>0cX') === '0cX'
    && strip(ESC + '[38:2::10:20:30mX') === 'X';
});

test('double_esc_unterminated_osc_and_inner_csi_sequences_exact_outputs', () => {
  const dd = strip(ESC + ESC + '[31mX');
  return dd === ESC + 'X' && dd.length === 2
    && strip(ESC + '7save') === 'ave'
    && strip(ESC + ']0;title only' + 'plain') === 'itle onlyplain'
    && strip(ESC + ']0;') === ';'
    && strip(ESC + ']0;title' + ESC + '[31m' + 'body') === 'itlebody';
});

test('dcs_apc_sequences_not_full_parsed_and_bel_in_plain_text_kept', () => {
  const dcs1In = ESC + 'P0;1|data' + ESC + '\\' + 'afterDCS';
  const dcs1Out = '0;1|data' + ESC + '\\' + 'afterDCS';
  const apcIn = ESC + '_data' + BEL + 'afterAPC';
  const plainBel = 'before' + BEL + 'after';
  return strip(dcs1In) === dcs1Out
    && strip(ESC + 'Pdata' + BEL + 'after') === 'data' + BEL + 'after'
    && strip(apcIn) === apcIn
    && strip(plainBel) === plainBel;
});

test('osc_empty_title_osc52_clipboard_and_trailing_visible_text_cases', () => {
  return strip(ESC + ']' + BEL + 'after') === 'after'
    && strip(ESC + ']hello' + BEL + 'after') === 'after'
    && strip(ESC + ']8;;url' + BEL + 'text-without-closing') === 'text-without-closing'
    && strip(ESC + ']52;c;SGVsbG8=' + BEL + 'after') === 'after'
    && strip(ESC + ']0;') === ';';
});

test('non_string_error_messages_exact_match_for_eight_representative_values', () => {
  const cases = [
    [undefined, 'The "str" argument must be of type string. Received undefined'],
    [null, 'The "str" argument must be of type string. Received null'],
    [123, 'The "str" argument must be of type string. Received type number (123)'],
    [-1.5, 'The "str" argument must be of type string. Received type number (-1.5)'],
    [true, 'The "str" argument must be of type string. Received type boolean (true)'],
    [Symbol('s'), 'The "str" argument must be of type string. Received type symbol (Symbol(s))'],
    [['x'], 'The "str" argument must be of type string. Received an instance of Array'],
    [{ a: 1 }, 'The "str" argument must be of type string. Received an instance of Object'],
    [new String('abc'), 'The "str" argument must be of type string. Received an instance of String'],
  ];
  return cases.every(([val, msg]) => {
    try {
      strip(val);
      return false;
    } catch (e) {
      return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE' && e.message === msg;
    }
  });
});

test('util_inspect_show_hidden_true_line_wrap_differs_after_stripping_for_regexp', () => {
  const obj = { re: /abc/gi };
  const plainNormal = util.inspect(obj, { colors: false });
  const strippedNormal = strip(util.inspect(obj, { colors: true }));
  const colHidden = strip(util.inspect(obj, { colors: true, showHidden: true }));
  const plainHidden = util.inspect(obj, { colors: false, showHidden: true });
  return strippedNormal === plainNormal
    && colHidden === '{\n  re: /abc/gi {\n    [lastIndex]: 0\n  }\n}'
    && plainHidden === '{ re: /abc/gi { [lastIndex]: 0 } }'
    && colHidden !== plainHidden
    && !colHidden.includes(ESC);
});

test('util_inspect_colors_stripped_equals_plain_for_map_set_depth_and_compact_options', () => {
  const objs = [
    { m: new Map([['k', 1]]), s: new Set([1, 2, 'a']), str: 'q"b\nline', arr: [1, 2, 3] },
    { nested: { deep: { deeper: { x: [1, 2, 3] } } }, list: ['a', 'b', 'c', 'd', 'e'] },
  ];
  const optPairs = [
    [{ colors: true }, { colors: false }],
    [{ colors: true, depth: null }, { colors: false, depth: null }],
    [{ colors: true, compact: false }, { colors: false, compact: false }],
  ];
  return optPairs.every(([co, pl]) => objs.every((o) => {
    const a = strip(util.inspect(o, co));
    const b = util.inspect(o, pl);
    return a === b && !a.includes(ESC) && !a.includes(BEL);
  }));
});

test('strip_idempotent_and_input_strings_immutable_over_200_deterministic_compositions', () => {
  const pool = [
    ESC + '[31m', ESC + '[0m', ESC + '[38;5;208m', ESC + '[38;2;1;2;3m', ESC + '[1m',
    ESC + '[2K', ESC + '[1A', ESC + '[?25l', ESC + ']8;;https://x.test' + BEL, ESC + ']8;;' + BEL,
    ESC + ']0;title' + ESC + '\\', 'plain ', '[31m', 'a[0] ', '\n', '\r\n', 'mid', '123',
  ];
  let seed = 123456789;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 200; i++) {
    let s = '';
    const count = 5 + Math.floor(nextRand() * 15);
    for (let j = 0; j < count; j++) {
      s += pool[Math.floor(nextRand() * pool.length)];
    }
    const orig = s;
    const once = strip(s);
    const twice = strip(once);
    if (s !== orig || typeof once !== 'string' || once !== twice) return false;
  }
  return true;
});

test('carriage_return_progress_lines_ansi_removed_but_terminal_redraw_not_emulated_and_unicode_kept', () => {
  const prog = ESC + '[2K\r' + 'Progress: 10%' + ESC + '[2K\r' + 'Progress: 100%' + ESC + '[0m';
  const pOut = strip(prog);
  const uni = ESC + '[1;32m\u4e2d\u6587' + ESC + '[0m' + ' OK \ud83d\ude00';
  return pOut === '\rProgress: 10%\rProgress: 100%'
    && pOut.split('\r').length === 3
    && !pOut.includes(ESC)
    && strip(uni) === '\u4e2d\u6587 OK \ud83d\ude00'
    && strip('\u4e2d\u6587') === '\u4e2d\u6587';
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
esc_two_byte_sequences_single_char_prefixes_stripped_leaving_payload=true
incomplete_csi_and_intermediate_byte_sequences_have_exact_partial_matching=true
double_esc_unterminated_osc_and_inner_csi_sequences_exact_outputs=true
dcs_apc_sequences_not_full_parsed_and_bel_in_plain_text_kept=true
osc_empty_title_osc52_clipboard_and_trailing_visible_text_cases=true
non_string_error_messages_exact_match_for_eight_representative_values=true
util_inspect_show_hidden_true_line_wrap_differs_after_stripping_for_regexp=true
util_inspect_colors_stripped_equals_plain_for_map_set_depth_and_compact_options=true
strip_idempotent_and_input_strings_immutable_over_200_deterministic_compositions=true
carriage_return_progress_lines_ansi_removed_but_terminal_redraw_not_emulated_and_unicode_kept=true
```

进阶脚本 10 项断言全部为 true，下面逐项解释这些精确输出揭示出的实现特征：

- 双字节 ESC 序列剥除范围：`esc_two_byte_sequences_single_char_prefixes_stripped_leaving_payload` 验证两字节 ESC 序列如 `ESC 7`（保存光标）与 `ESC 8`（恢复光标）剥除后变成空字符串，`ESC M`、`ESC N`、`ESC O`、`ESC c` 这四个字符后跟的文本原样保留（如 `Mtext` 变成 `text`，`c` 后接 `reset` 变成 `reset`）。特别注意 `ESC P`（DCS 引入符）只剥掉开头两个字符，后面的 `hello` 载荷文本照常留下——这说明函数并不按字符串终止协议吃掉整段 DCS 内容。
- 不完整 CSI 与中间字节的精确部分匹配：`incomplete_csi_and_intermediate_byte_sequences_have_exact_partial_matching` 记录了一批直接写代码很难猜对的精确输出：单独尾随的 `ESC` 或 `ESC[` 原样保留；带 `!` 或 `$` 中间字节的序列（如 `ESC[!pX`、`ESC[$pX`）原样不动；但 `ESC[1 qX`（空格中间字节）会变成 `' qX'`，`ESC[>0cX` 变成 `'0cX'`，而 `ESC[38:2::10:20:30mX`（双冒号空参数）则完整剥成 `'X'`。`double_esc_unterminated_osc_and_inner_csi_sequences_exact_outputs` 进一步给出证据：连续两个 ESC 再接 `[31mX` 时剥完结果是两个字符（一个 ESC 加字母 `X`），未带终止符的 OSC 标题 `ESC]0;title only` 直接拼普通文本时只剥掉前缀留下 `'itle onlyplain'`，OSC 内部夹一段 `ESC[31m` 时结果为 `'itlebody'`。这些都符合「正则模式逐段匹配替换」而非状态机解析的行为模型，解释了为什么它能幂等（重跑不再变化）却不适合当作严格协议解析器。
- DCS、APC 与普通 BEL 的保留差异：`dcs_apc_sequences_not_full_parsed_and_bel_in_plain_text_kept` 验证带数据的 DCS 序列剥完后只剩下数据体和 ST 的残余（结果里仍能看到 `0;1` 加分隔竖线再接 `data` 的载荷片段，以及 ESC 加反斜杠两个字符），`ESC Pdata` 加 BEL 结尾时 `ESC P` 被去掉但 BEL（0x07）仍留在结果字符串里；APC 引入符（`ESC` 加下划线）序列整串原样保留。而普通文本中孤立出现的 BEL 字节同样原样保留——剥除器只删匹配到的控制序列整体，不会顺手清洗文本里散落的控制字符。
- 空 OSC、OSC 52 与尾部可见文本：`osc_empty_title_osc52_clipboard_and_trailing_visible_text_cases` 确认空 OSC（只有 `ESC]` 加 BEL）剥成空内容、任意 OSC 命令文本到 BEL 为止剥掉后保留后续可见 `after`，OSC 52 剪贴板写入序列加 BEL 后跟 `after` 时结果为 `after`，而前面 OSC 已由 BEL 闭合、后面单独跟的可见说明文字也会完整保留。同时 `ESC]0;` 短串本身会被剥成 `';'`（与上面的未闭合部分匹配行为一致）。
- 非字符串错误消息逐字核对：`non_string_error_messages_exact_match_for_eight_representative_values` 对九种代表值（含额外测的 `new String('abc')`）逐字比对 `err.message`：参数名在消息里固定叫 `"str"`，`undefined`、`null` 直接写明 Received 值，数字区分 `type number (123)` 与 `-1.5`，布尔写 `type boolean (true)`，Symbol 写 `type symbol (Symbol(s))`，数组、对象、Buffer、String 包装对象写 `Received an instance of Array/Object/...`。所有异常都同时满足 `instanceof TypeError` 和 code === 'ERR_INVALID_ARG_TYPE'。提醒一点：错误消息文本属于 Node 内部实现细节，跨大版本升级时建议在测试里主要断言 `err.code` 与异常类型，消息全文比对更适合锁定版本的本地验证。
- `util.inspect` 剥色一致性的适用边界：`util_inspect_show_hidden_true_line_wrap_differs_after_stripping_for_regexp` 用最小对象 `{ re: /abc/gi }` 与 `{ colors: true, showHidden: true }` 选项证明剥色结果**不等于** `{ colors: false, showHidden: true }`：剥色结果是多行缩进形式（`[lastIndex]: 0` 被挤到下一行并带四空格缩进），而直接关颜色的输出是单行 `{ re: /abc/gi { [lastIndex]: 0 } }`——因为 inspect 计算紧凑排版的宽度预算时彩色码占了长度。而 `util_inspect_colors_stripped_equals_plain_for_map_set_depth_and_compact_options` 验证常规选项（默认、`depth: null`、`compact: false`）和 Map/Set/多行字符串/嵌套对象组合下，剥色结果与 `colors: false` 逐字符相等且不含 ESC 或 BEL。所以想要纯文本时直接传 `colors: false` 永远最稳。
- 幂等性、Unicode 与回车保留实测：`strip_idempotent_and_input_strings_immutable_over_200_deterministic_compositions` 用固定种子的线性同余伪随机数把 19 种序列与文本片段拼成 200 个随机字符串，验证对每个字符串剥一次与剥两次结果完全一致（幂等）且原字符串变量未被修改。最后的 `carriage_return_progress_lines_ansi_removed_but_terminal_redraw_not_emulated_and_unicode_kept` 确认进度条样例剥完精确为 `\rProgress: 10%\rProgress: 100%`（按 CR 切分为 3 段且不含 ESC），带绿色样式的中文 `中文` 与 emoji（代理对）剥完后原样保留，验证函数对多字节 Unicode 字符内容完全安全无损。

## 注意事项与适用边界

- `stripVTControlCharacters` 是便利的文本清洗函数而非终端安全消毒器：实测它可能留下孤立的 ESC、BEL、0x9d C1 OSC 或 DCS 载荷文本。如果输出要嵌入不允许出现控制字符的安全边界（如某些终端直显、协议控制通道或日志解析器），建议在其输出之后再过滤一遍剩余 C0 控制字符（保留需要的 LF 等）并核对业务要求。
- 输入类型必须显式是原始字符串（typeof s === 'string'）：传 `String` 包装对象、Buffer、数字或 `null` 都会同步抛 `ERR_INVALID_ARG_TYPE` 的 `TypeError` 而不是自动转换。从子进程 stdout 或网络流收集到的是 Buffer 块时，先按正确编码拼成字符串再调用本函数。
- 不要用先彩色 `util.inspect` 再剥色的方式去替代直接传 `colors: false` 做逐字符比对——普通选项下两者相等，但 `showHidden: true` 等选项会因颜色序列计入宽度预算而产生不同的换行缩进。需要纯文本时直接指定 `colors: false`。
- 本函数只剥除控制序列而不模拟终端状态机，回车符 CR、换行符 LF 和已经被覆盖前的历史文本都会保留在结果里。本文所有行为结论与错误消息文本基于 Node.js v26.13.1（Windows）实测，升级到新的 Node 大版本后建议重跑畸形序列与错误消息断言以捕获内部正则调整。

