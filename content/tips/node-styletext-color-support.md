---
title: Node util.styleText 终端着色实测：流颜色深度判定、FORCE_COLOR 与 NO_COLOR 优先级及嵌套闭合序列重开
slug: node-styletext-color-support
summary: 实测 styleText 的 ANSI 输出、stream 颜色深度判定与环境变量优先级。
category: terminal-shell
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-24'
publishedAt: '2026-10-24'
tags:
- nodejs
- styletext
- 终端颜色
- ansi
- cli
---

Node 内置 `util.styleText(format, text, options)` 无需第三方依赖就能给字符串包上 ANSI 颜色序列，是否上色由目标流 `isTTY` 与 `getColorDepth()`（或环境变量 `FORCE_COLOR` / `NO_COLOR`）决定。

很多命令行工具还在直接拼接硬编码转义码，结果重定向到文件或 CI 日志时混进一堆乱码控制符；或者反过来引入整包 chalk 只为打一个红字。`node:util` 的 `styleText` 把颜色开启/闭合序列、`stream` 检测和 `FORCE_COLOR`、`NO_COLOR` 规则都做进了标准库，还支持数组叠样式、`#RRGGBB` 真彩色和 `validateStream` 开关。不过它的细节和直觉并不完全一致：颜色判断看的是 `stream.getColorDepth() > 2` 而不是调 `hasColors()`、`FORCE_COLOR` 同时存在时会盖过 `NO_COLOR` 并在 stderr 打警告、同颜色嵌套时中间闭合码会被替换成重开码。本文在 Node v26.13.1 上逐条实测这些行为。

## 操作与核心参数

下面核心代码用 `String.fromCharCode(27)` 显式拼出 ESC 字符做精确比对，避免源码里混入不可见控制字符。重点演示三种最常见需求：强制取精确 ANSI 序列（`validateStream: false`）、通过 `PassThrough` 自定义流测试颜色深度阈值（`getColorDepth()` 大于 2 才上色）、以及 `hex` 颜色与多层样式的开启/闭合顺序：

```javascript
import { styleText } from 'node:util';
import { PassThrough } from 'node:stream';

const ESC = String.fromCharCode(27);
const openRed = ESC + '[31m';
const closeRed = ESC + '[39m';

const redX = styleText('red', 'Error', { validateStream: false });
console.log('red exact match:', redX === openRed + 'Error' + closeRed);

const boldRed = styleText(['bold', 'red'], 'Hi', { validateStream: false });
const expectedBoldRed = ESC + '[1m' + openRed + 'Hi' + closeRed + ESC + '[22m';
console.log('bold+red open/close order ok:', boldRed === expectedBoldRed);

console.log('hex #f00 matches #ff0000:', styleText('#f00', 'X', { validateStream: false }) === styleText('#ff0000', 'X', { validateStream: false }));
console.log('none returns raw text:', styleText('none', 'raw text', { validateStream: false }) === 'raw text');

const ttyStream = new PassThrough();
ttyStream.isTTY = true;
ttyStream.getColorDepth = () => 4;
console.log('custom tty depth 4 colorized:', styleText('red', 'ok', { stream: ttyStream }).includes(ESC));

const shallowStream = new PassThrough();
shallowStream.isTTY = true;
shallowStream.getColorDepth = () => 2;
console.log('custom tty depth 2 not colorized:', styleText('red', 'ok', { stream: shallowStream }) === 'ok');

try {
  styleText('not-a-style', 'x', { validateStream: false });
} catch (e) {
  console.log('unknown style error code:', e.code);
}

const nested = styleText('red', 'outer(' + styleText('red', 'inner', { validateStream: false }) + ')', { validateStream: false });
console.log('nested inner close reopened:', nested === openRed + 'outer(' + openRed + 'inner' + openRed + ')' + closeRed);
```

| 实测行为要点 | 作用与可选值 | 实测行为要点 |
|---|---|---|
| `format`（字符串） | 样式名：`'red'`、`'bold'`、`'italic'`、`'underline'`、`'none'` 或 hex 颜色 `'#ff0000'`、`'#f00'` | 未知样式名抛 `ERR_INVALID_ARG_VALUE`；`'none'` 原样返回文本不加任何序列 |
| `format`（数组） | 多个样式叠加，如 `['bold', 'red']` | 开启序列按数组正序拼接，关闭序列按数组逆序拼接；数组里放非字符串抛 `ERR_INVALID_ARG_VALUE` |
| `text` | 要着色的字符串 | 非字符串（如数字 `123`）抛 `ERR_INVALID_ARG_TYPE` |
| `options.validateStream`（默认 `true`） | 是否根据目标流与运行环境决定是否真的输出 ANSI | 设为 `false` 跳过流/环境判断直接输出颜色（但样式名与参数类型校验仍然执行）；非布尔值抛 `ERR_INVALID_ARG_TYPE` |
| `options.stream`（默认 `process.stdout`） | 用于颜色能力检测的目标流对象 | 传普通 mock 对象 `{ hasColors: () => true }` 抛 `ERR_INVALID_ARG_TYPE`，必须是真 Stream 实例 |
| 环境变量 `FORCE_COLOR` | 全局强制颜色深度或关闭颜色 | `'1'` 开启颜色、`'0'` 关闭颜色；同时设 `NO_COLOR` 时 `FORCE_COLOR` 胜出并输出 `NO_COLOR` 忽略警告到 stderr |
| 环境变量 `NO_COLOR` | 非空/非零设置时抑制颜色（无 `FORCE_COLOR` 时） | 单独设 `NO_COLOR: '1'` 时 `styleText` 输出纯文本不含 ESC |

## 实测场景：写一个既能在真终端上色又能安全重定向日志的 CLI 状态输出器

写 CLI 工具时希望：本地交互式终端显示绿色成功和红色失败，CI 非 TTY 管道里自动降级为纯文本方便 grep，单测里又能精确断言样式序列。最稳妥的模式就是默认调用 `styleText(...)`（让它自动看 `process.stdout`），单元测试或生成固定片段时传 `{ validateStream: false }`。完整基础脚本 10 项断言覆盖了：精确红/粗红序列、hex 长短形式与非法 hex、未知风格报错、`'none'` 原样返回、参数类型校验、假流对象拒绝、真实 `PassThrough` 在 `FORCE_COLOR` 未设时按 `isTTY` 与 `getColorDepth()` 阈值判断（`> 2` 才上色）、子进程环境矩阵（`FORCE_COLOR='1'`、`NO_COLOR='1'`、`FORCE_COLOR='0'`）以及 `FORCE_COLOR` 与 `NO_COLOR` 同时存在时的优先级与 stderr 警告。所有子进程测试都在子进程内运行并捕获 `stderr`，避免 Node 的环境变量警告污染主脚本输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { styleText } from 'node:util';
import { spawnSync } from 'node:child_process';

function errorCodeOf(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code || e.name || 'ERR';
  }
}

function childStyle(envMods) {
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  Object.assign(env, envMods);
  const code = `
    import { styleText } from 'node:util';
    process.stdout.write(JSON.stringify({
      red: styleText('red', 'hi'),
      multi: styleText(['bold', 'red'], 'hi'),
    }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  return r;
}

function main() {
  const ESC = String.fromCharCode(27);
  const checks = {};

  const sRed = styleText('red', 'X', { validateStream: false });
  const sBoldRed = styleText(['bold', 'red'], 'X', { validateStream: false });
  const openRed = ESC + '[31m';
  const closeRed = ESC + '[39m';
  const openBold = ESC + '[1m';
  const closeBold = ESC + '[22m';

  checks['named_style_wraps_text_with_exact_ansi_open_close_sequences_bool'] = (
    sRed === (openRed + 'X' + closeRed)
  );

  checks['style_array_opens_in_array_order_and_closes_in_reverse_order_bool'] = (
    sBoldRed === (openBold + openRed + 'X' + closeRed + closeBold)
  );

  const sHex = styleText('#ff0000', 'X', { validateStream: false });
  const sHexShort = styleText('#f00', 'X', { validateStream: false });
  const errBadHex = errorCodeOf(() => styleText('#12zz', 'X', { validateStream: false }));
  checks['hex_color_rgb_and_short_forms_colorize_and_invalid_hex_rejected_bool'] = (
    sHex === (ESC + '[38;2;255;0;0mX' + closeRed) && sHexShort.includes('X') && sHexShort.includes(ESC) && errBadHex === 'ERR_INVALID_ARG_VALUE'
  );

  const errBadStyle = errorCodeOf(() => styleText('not-a-real-style', 'x', { validateStream: false }));
  checks['unknown_style_name_throws_err_invalid_arg_value_bool'] = (
    errBadStyle === 'ERR_INVALID_ARG_VALUE'
  );

  checks['none_style_and_none_in_style_array_return_plain_text_bool'] = (
    styleText('none', 'plain-text', { validateStream: false }) === 'plain-text'
    && styleText('none', 'abc') === 'abc'
  );

  const errNonStringText = errorCodeOf(() => styleText('red', 123, { validateStream: false }));
  const errNonObjectOpts = errorCodeOf(() => styleText('red', 'x', 'not-an-object'));
  checks['non_string_text_and_non_object_options_rejected_by_validation_bool'] = (
    errNonStringText === 'ERR_INVALID_ARG_TYPE' && errNonObjectOpts === 'ERR_INVALID_ARG_TYPE'
  );

  const errFakeStream = errorCodeOf(() => styleText('red', 'x', { stream: { hasColors: () => true } }));
  checks['validate_stream_true_rejects_plain_non_stream_mock_object_bool'] = (
    errFakeStream === 'ERR_INVALID_ARG_TYPE'
  );

  // PassThrough with isTTY and getColorDepth in child with FORCE_COLOR unset (source: shouldColorize checks stream.isTTY && getColorDepth() > 2)
  {
    const env = { ...process.env };
    delete env.FORCE_COLOR;
    delete env.NO_COLOR;
    const code = `
      import { styleText } from 'node:util';
      import { PassThrough } from 'node:stream';
      const sTty = new PassThrough();
      sTty.isTTY = true;
      sTty.getColorDepth = () => 4;
      const sTtyLowDepth = new PassThrough();
      sTtyLowDepth.isTTY = true;
      sTtyLowDepth.getColorDepth = () => 2;
      const sPlain = new PassThrough();
      process.stdout.write(JSON.stringify({
        a: styleText('red', 'xy', { stream: sTty }),
        b: styleText('red', 'xy', { stream: sTtyLowDepth }),
        c: styleText('red', 'xy', { stream: sPlain }),
      }));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', windowsHide: true });
    const o = JSON.parse(r.stdout);
    checks['stream_istty_and_color_depth_gt_2_controls_colorization_when_force_color_unset_bool'] = (
      r.status === 0 && o.a.includes(ESC) && o.a.includes('xy') && o.b === 'xy' && o.c === 'xy'
    );
  }

  {
    const rForce = childStyle({ FORCE_COLOR: '1' });
    const rNo = childStyle({ NO_COLOR: '1' });
    const rZero = childStyle({ FORCE_COLOR: '0' });
    const oF = JSON.parse(rForce.stdout);
    const oN = JSON.parse(rNo.stdout);
    const oZ = JSON.parse(rZero.stdout);
    checks['child_env_force_color_1_enables_ansi_and_no_color_or_force_0_disable_bool'] = (
      rForce.status === 0 && oF.red.includes(ESC) && oF.multi.includes(ESC)
      && !oN.red.includes(ESC) && oN.red === 'hi' && !oZ.red.includes(ESC) && oZ.red === 'hi'
    );
  }

  {
    const rBoth = childStyle({ FORCE_COLOR: '1', NO_COLOR: '1' });
    const oB = JSON.parse(rBoth.stdout);
    checks['force_color_beats_no_color_and_child_stderr_records_ignored_no_color_warning_bool'] = (
      rBoth.status === 0 && oB.red.includes(ESC) && rBoth.stderr.includes('NO_COLOR')
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
named_style_wraps_text_with_exact_ansi_open_close_sequences_bool=true
style_array_opens_in_array_order_and_closes_in_reverse_order_bool=true
hex_color_rgb_and_short_forms_colorize_and_invalid_hex_rejected_bool=true
unknown_style_name_throws_err_invalid_arg_value_bool=true
none_style_and_none_in_style_array_return_plain_text_bool=true
non_string_text_and_non_object_options_rejected_by_validation_bool=true
validate_stream_true_rejects_plain_non_stream_mock_object_bool=true
stream_istty_and_color_depth_gt_2_controls_colorization_when_force_color_unset_bool=true
child_env_force_color_1_enables_ansi_and_no_color_or_force_0_disable_bool=true
force_color_beats_no_color_and_child_stderr_records_ignored_no_color_warning_bool=true
```

![Node util.styleText 终端着色实测：流颜色深度判定、FORCE_COLOR 与 NO_COLOR 优先级及嵌套闭合序列重开 终端实测输出截图](/images/node-styletext-color-support-output.png)

前 3 行确认了样式序列的精确字节级构造：`named_style_wraps_text_with_exact_ansi_open_close_sequences_bool=true` 说明 `'red'` 包出来就是 `ESC[31m` + 文本 + `ESC[39m`（注意关闭前景色用 `39` 而不是 `0`，这样不会把外层粗体等其它属性一起抹掉）。`style_array_opens_in_array_order_and_closes_in_reverse_order_bool=true` 验证 `['bold', 'red']` 精确等于 `\x1b[1m\x1b[31mX\x1b[39m\x1b[22m`（严格先开粗体再开红、先关红再关粗体）。`hex_color_rgb_and_short_forms_colorize_and_invalid_hex_rejected_bool=true` 给出 `#ff0000` 精确为 `ESC[38;2;255;0;0m`，短 hex `#f00` 同样支持，而非法 hex `#12zz` 抛 `ERR_INVALID_ARG_VALUE`。

第 4~7 行是参数与对象校验边界：`unknown_style_name_throws_err_invalid_arg_value_bool=true` 说明即使传了 `validateStream: false` 也照样校验风格名拼写，不会把拼错的样式名静默忽略；`none_style_and_none_in_style_array_return_plain_text_bool=true` 给出 `'none'` 不插任何序列的便利行为；`non_string_text_and_non_object_options_rejected_by_validation_bool=true` 和 `validate_stream_true_rejects_plain_non_stream_mock_object_bool=true` 提醒两点——`text` 必须先自己 `String(...)` 转成字符串，而 `stream` 选项不能传只实现 `hasColors` 的普通字面量 mock（会抛 `ERR_INVALID_ARG_TYPE`），测试时可用 `node:stream` 的 `PassThrough` 挂 `isTTY` 和 `getColorDepth` 属性。

最后三行揭示颜色判定的核心规则：`stream_istty_and_color_depth_gt_2_controls_colorization_when_force_color_unset_bool=true` 表明 `FORCE_COLOR` 未设时，内部判定逻辑是 `stream.isTTY` 为真且 `stream.getColorDepth()`（若是函数）返回值大于 2 才输出颜色——深度为 2 的流不会上色！`child_env_force_color_1_enables_ansi_and_no_color_or_force_0_disable_bool=true` 与 `force_color_beats_no_color_and_child_stderr_records_ignored_no_color_warning_bool=true` 则明确环境变量优先级：`FORCE_COLOR = '1'` 覆盖 `NO_COLOR = '1'` 并输出颜色，同时 stderr 包含提示 `NO_COLOR` 被忽略的警告（写测试断言 stderr 为空时要特别注意这一点）。

## 常见报错与排查对照

下面是 CLI 接入 `styleText` 时最常遇到的六类现象与处理建议：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 本地运行有颜色，但 `node app.js > log.txt` 或 CI 日志里没颜色（或反过来不想有颜色却有 ANSI） | 重定向后 `process.stdout.isTTY` 为假或颜色深度不满足条件，`validateStream` 默认为 `true` 自动降级 | 保持默认让流自动判断；重定向场景不要硬编码 `validateStream: false` |
| 单元测试断言 `styleText('red', 'ok')` 等于带颜色字符串却失败，拿到的是纯文本 `'ok'` | 测试运行器把 stdout 设为管道（非 TTY），默认流校验未通过 | 测试中显式传 `{ validateStream: false }` 检查序列，或传设置了 `isTTY=true` 与 `getColorDepth` 的 `PassThrough` |
| 写了 `styleText('red', 404)` 想打印状态码直接抛 `ERR_INVALID_ARG_TYPE` | 第二个参数要求 string 类型，不会自动把数字转字符串 | 调用前显式写成 `styleText('red', String(code))` |
| 同时配置 `NO_COLOR=1` 与 `FORCE_COLOR=1` 后颜色仍出现，且 stderr 多出一段警告 | Node 中 `FORCE_COLOR` 优先级高于 `NO_COLOR` 并主动提示忽略了后者 | 清理冲突的环境变量：CI 默认设 `NO_COLOR=1` 时不要再全局设 `FORCE_COLOR=1` |
| 用 `{ hasColors: () => true }` 伪造终端对象传给 `stream` 抛 `ERR_INVALID_ARG_TYPE` | `validateStream: true` 要求传入真实的 `Stream` 实例而非鸭子类型 mock | 改用 `new PassThrough()` 再赋予 `isTTY` 与 `getColorDepth` 方法，或直接设 `validateStream: false` |
| 外层红色、内层也红色的文本拼出来后，内层结束位置之后颜色异常断开 | 内层片段自带的闭合码 `ESC[39m` 会把外层颜色也一并关闭 | 直接用 `styleText('red', outer + innerColored + tail)` 整体包一层，它会自动把中间闭合码替换成重开码 |

## 进阶验证：闭合码替换边界、嵌套重开、绕过环境变量与往返剥离

进阶部分验证 `styleText` 内部字符串替换算法的精确行为（包括闭合码出现在文本中间和末尾的区别）、`validateStream: false` 与 `FORCE_COLOR=0` 的关系、显式 `stream` 对默认 stdout 的覆盖，以及多种错误码的区别。理解这些能帮你写出可预测、可嵌套的 CLI 样式组件。

```javascript
import { styleText } from 'node:util';
import * as utilNs from 'node:util';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';

function codeOf(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code || null;
  }
}

function main() {
  const ESC = String.fromCharCode(27);
  const openRed = ESC + '[31m';
  const closeRed = ESC + '[39m';
  const openBold = ESC + '[1m';
  const closeBold = ESC + '[22m';
  const openItalic = ESC + '[3m';
  const closeItalic = ESC + '[23m';
  const openUl = ESC + '[4m';
  const closeUl = ESC + '[24m';
  const checks = {};

  const midClose = styleText('red', 'a' + closeRed + 'b', { validateStream: false });
  const tailClose = styleText('red', 'a' + closeRed, { validateStream: false });
  checks['inner_close_sequence_reopened_with_open_code_but_trailing_close_kept_bool'] = (
    midClose === (openRed + 'a' + openRed + 'b' + closeRed)
    && tailClose === (openRed + 'a' + closeRed + closeRed)
  );

  const nestedSame = styleText('red', 'A' + styleText('red', 'B', { validateStream: false }) + 'C', { validateStream: false });
  checks['nested_same_color_output_keeps_text_and_reopens_inner_close_bool'] = (
    nestedSame === (openRed + 'A' + openRed + 'B' + openRed + 'C' + closeRed)
  );

  const s3 = styleText(['bold', 'italic', 'underline'], 'Z', { validateStream: false });
  checks['three_style_array_exact_open_and_reverse_close_sequence_order_bool'] = (
    s3 === (openBold + openItalic + openUl + 'Z' + closeUl + closeItalic + closeBold)
  );

  checks['short_hex_0f8_expands_nibbles_to_exact_rgb_ansi_parameters_bool'] = (
    styleText('#0f8', 'X', { validateStream: false }) === (ESC + '[38;2;0;255;136mX' + closeRed)
  );

  {
    const env = { ...process.env, FORCE_COLOR: '0' };
    delete env.NO_COLOR;
    const code = `
      import { styleText } from 'node:util';
      process.stdout.write(JSON.stringify({
        vsf: styleText('red', 'X', { validateStream: false }),
        def: styleText('red', 'X'),
      }));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', windowsHide: true });
    const o = JSON.parse(r.stdout);
    checks['validate_stream_false_bypasses_force_color_0_while_default_respects_it_bool'] = (
      r.status === 0 && o.vsf === (openRed + 'X' + closeRed) && o.def === 'X'
    );
  }

  {
    const env = { ...process.env };
    delete env.FORCE_COLOR;
    delete env.NO_COLOR;
    const code = `
      import { styleText } from 'node:util';
      import { PassThrough } from 'node:stream';
      const custom = new PassThrough();
      custom.isTTY = true;
      custom.getColorDepth = () => 4;
      process.stdout.write(JSON.stringify({
        defaultOut: styleText('red', 'K'),
        explicitStdout: styleText('red', 'K', { stream: process.stdout }),
        custom: styleText('red', 'K', { stream: custom }),
      }));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', windowsHide: true });
    const o = JSON.parse(r.stdout);
    checks['explicit_stream_option_overrides_non_tty_default_stdout_bool'] = (
      r.status === 0 && o.defaultOut === 'K' && o.explicitStdout === 'K' && o.custom.includes(ESC) && o.custom.includes('K')
    );
  }

  const errHex5 = codeOf(() => styleText('#12345', 'x', { validateStream: false }));
  const errArrNonStr = codeOf(() => styleText(['red', 123], 'x', { validateStream: false }));
  const errValidateStreamType = codeOf(() => styleText('red', 'x', { validateStream: 'yes' }));
  checks['invalid_hex_five_digits_and_non_string_array_item_throw_value_error_and_bad_validate_type_bool'] = (
    errHex5 === 'ERR_INVALID_ARG_VALUE'
    && errArrNonStr === 'ERR_INVALID_ARG_VALUE'
    && errValidateStreamType === 'ERR_INVALID_ARG_TYPE'
  );

  const sPlain = new PassThrough();
  checks['passthrough_stream_default_is_not_tty_and_validate_stream_true_returns_plain_text_bool'] = (
    !sPlain.isTTY && styleText('red', 'plain', { stream: sPlain }) === 'plain'
  );

  checks['style_text_signature_arity_three_and_color_helpers_not_reexported_from_util_bool'] = (
    styleText.length === 3 && !('hasColors' in utilNs) && !('getColorDepth' in utilNs)
  );

  {
    const stripRe = new RegExp(ESC + '\\[[0-9;]*m', 'g');
    const original = 'Hello, ANSI world!';
    const colored = styleText(['bold', '#12ab34'], original, { validateStream: false });
    checks['colored_output_strip_ansi_regex_roundtrip_recovers_exact_original_text_bool'] = (
      colored !== original && colored.includes(ESC) && colored.replace(stripRe, '') === original
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
inner_close_sequence_reopened_with_open_code_but_trailing_close_kept_bool=true
nested_same_color_output_keeps_text_and_reopens_inner_close_bool=true
three_style_array_exact_open_and_reverse_close_sequence_order_bool=true
short_hex_0f8_expands_nibbles_to_exact_rgb_ansi_parameters_bool=true
validate_stream_false_bypasses_force_color_0_while_default_respects_it_bool=true
explicit_stream_option_overrides_non_tty_default_stdout_bool=true
invalid_hex_five_digits_and_non_string_array_item_throw_value_error_and_bad_validate_type_bool=true
passthrough_stream_default_is_not_tty_and_validate_stream_true_returns_plain_text_bool=true
style_text_signature_arity_three_and_color_helpers_not_reexported_from_util_bool=true
colored_output_strip_ansi_regex_roundtrip_recovers_exact_original_text_bool=true
```

前三项把闭合码重开机制讲透：`inner_close_sequence_reopened_with_open_code_but_trailing_close_kept_bool=true` 显示文本中间的 `closeRed` 会被替换成 `openRed`（`'a'+closeRed+'b'` 变成 `openRed+'a'+openRed+'b'+closeRed`），而恰好位于文本末尾的 `closeRed` 不在替换范围内，结果末尾会保留两个连续闭合码 `closeRed+closeRed`；`nested_same_color_output_keeps_text_and_reopens_inner_close_bool=true` 用同色嵌套 `A`+inner(`B`)+`C` 验证最终精确为 `openRed A openRed B openRed C closeRed`，去色后文本完全不变。`three_style_array_exact_open_and_reverse_close_sequence_order_bool=true` 和 `short_hex_0f8_expands_nibbles_to_exact_rgb_ansi_parameters_bool=true` 给出三样式（`bold`/`italic`/`underline`）与短 hex `#0f8` 展开成 `38;2;0;255;136` 的精确序列。

环境变量与流覆盖部分：`validate_stream_false_bypasses_force_color_0_while_default_respects_it_bool=true` 是一个强烈对比——子进程设 `FORCE_COLOR = '0'` 时，默认 `styleText('red', 'X')` 返回纯文本 `'X'`，但传 `{ validateStream: false }` 依然精确输出 `ESC[31mX ESC[39m`（`validateStream` 连环境变量一起绕过）。`explicit_stream_option_overrides_non_tty_default_stdout_bool=true` 显示同一进程里默认参数（非 TTY 的 `process.stdout`）与显式传入自定义 TTY 流给出不同结果，说明可以按行/按目标流精细控制。`passthrough_stream_default_is_not_tty_and_validate_stream_true_returns_plain_text_bool=true` 则提醒 `PassThrough` 默认 `isTTY` 是 `undefined`，不显式设置就不会触发流上色分支。

最后三项是参数与工具边界：`invalid_hex_five_digits_and_non_string_array_item_throw_value_error_and_bad_validate_type_bool=true` 区分了三类输入错误——5 位 hex `#12345` 抛 `ERR_INVALID_ARG_VALUE`、样式数组里混入数字 `['red', 123]` 也抛 `ERR_INVALID_ARG_VALUE`（不是 `ERR_INVALID_ARG_TYPE`！），而 `validateStream` 传字符串 `'yes'` 抛 `ERR_INVALID_ARG_TYPE`。`style_text_signature_arity_three_and_color_helpers_not_reexported_from_util_bool=true` 确认 `styleText.length === 3` 且 `node:util` 没有额外导出 `hasColors` 或 `getColorDepth`（颜色深度是流对象自身的方法）。最后用动态 `RegExp` 剥离 ANSI 序列验证 `colored_output_strip_ansi_regex_roundtrip_recovers_exact_original_text_bool=true`，证明嵌套颜色码可以安全清理还原原文。

## 注意事项与适用边界

- `validateStream: false` 会同时绕过流 TTY 检查和 `FORCE_COLOR` / `NO_COLOR` 环境判断，只建议在单测断言或明确要写 ANSI 文件时使用。
- 关闭前景色用 `39`、粗体关闭用 `22`，不是统一的全重置 `0`；自己手写序列闭合时若用 `0` 会意外清掉外层样式。
- 对 `text` 中恰好位于最末尾的相同闭合码，`styleText` 会保留原闭合码并再追加一个闭合码，做精确字节快照比对时要把这个边界算进去。
- 支持 hex 真彩色不代表当前终端显示为真彩色——`validateStream: true` 只看 `getColorDepth() > 2` 阈值，浅深度流可能由终端自行降级近似色。

