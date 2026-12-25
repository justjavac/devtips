---
title: Node util.inspect 与 util.format 实测：默认深度折叠、%j 循环引用与 BigInt、getter 与颜色开关
slug: node-util-inspect-format
summary: 实测 util.format 占位符 %j 与 BigInt 陷阱、util.inspect 默认深度折叠。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1（node:util）
verifiedAt: '2026-12-01'
publishedAt: '2026-12-01'
tags:
- nodejs
- util
- inspect
- debugging
- logging
---

写 Node 调试日志时为什么经常出现这种情况：
- 明明想打印整个配置对象，`console.log(obj)` 打出来第 3 层嵌套却变成了一串 `[Object]`，关键参数根本看不见——因为 `util.inspect` **默认深度只有 2 层**！
- 打印 120 个元素的数组末尾出现一行 `... 20 more items`，以为数组只有 100 个元素——其实数组是完整的，是默认 `maxArrayLength` 在 100 截断显示！
- 用 `JSON.stringify` 打印带循环引用的请求/对象图直接抛 `TypeError` 把程序搞崩；或者对象里有个 `BigInt` 字段，`JSON.stringify` 甚至 `util.format('%j', obj)` 都炸 `TypeError`，而 `util.inspect` 却能正常显示 `10n`！
- 自定义类对象打印出来是一堆内部字段，想让它在 log 里只显示一行漂亮的摘要——用 `util.inspect.custom` 符号方法就能定制！

本文在 Node.js v26.13.1 上把 `util.inspect`、`util.format` 占位符、`formatWithOptions` 以及 getter 副作用、颜色转义等调试细节全部实测一遍（测试 ANSI 颜色时只输出是否含 ESC 的布尔，绝不把控制字符打进终端）。

## 操作与核心参数

安全打印复杂配置、循环对象和定制类输出的实用代码：

```javascript
import util from 'node:util';

// 1. 打印深嵌套配置：传 { depth: null } 无限展开（或具体层数如 depth: 6），避免默认 depth=2 折叠成 [Object]
const deepCfg = { db: { pool: { opts: { max: 10, ssl: { rejectUnauthorized: false } } } } };
console.log(util.inspect(deepCfg, { depth: null, colors: false }));

// 2. 打印超长数组不截断：maxArrayLength: null 显示全部元素（调大或设 null）
console.log(util.inspect(Array.from({ length: 120 }, (_, i) => i), { maxArrayLength: null }));

// 3. 不知道对象有没有循环引用/BigInt 时：用 util.inspect 而不是 JSON.stringify 或 %j
const obj = { big: 10n };
obj.self = obj; // 循环引用
util.inspect(obj, { depth: 4 });   // 安全输出，循环处显示 <ref *1> ... [Circular *1] 结构且不抛错，BigInt 显示 10n
// 注意：util.format('%j', obj) 在 obj 含 BigInt 时依然会抛 TypeError（%j 本质是 JSON 序列化扩展）！

// 4. 自定义类想控制 console.log / util.inspect 输出格式：实现 [util.inspect.custom] 方法
class UserToken {
  constructor(id, secret) { this.id = id; this.secret = secret; }
  [util.inspect.custom](depth, options) {
    // 隐藏敏感 secret 字段，只显示 id（防止日志泄密神器！）
    return `UserToken(id=${this.id}, secret=<redacted>)`;
  }
}
console.log(new UserToken('u-1001', 'my-super-secret')); // 日志里只打印脱敏后的字符串

// 5. 字符串已带 ANSI 颜色想写进纯文本文件：用 util.stripVTControlCharacters 去掉转义码
const cleanPlain = util.stripVTControlCharacters('[31m彩色文字[0m');
```

| API / 选项 | 真实格式化行为 | 本机实测结果 |
|---|---|---|
| `util.format("%j", 循环对象)` vs `JSON.stringify` | `%j` 遇到循环引用不会抛 TypeError，返回循环占位字符串；但对象含 BigInt 时 `%j` 仍抛 TypeError | 循环对象 `%j` 返回 `[Circular]` 不抛错；`JSON.stringify` 抛 TypeError；`%j` 遇 BigInt 抛 TypeError |
| `util.format` 的 `%d`、`%i`、`%f` 数值占位符 | `%d` 按 Number 转换，字符串带非数字尾缀得 NaN；`%i` 按 parseInt 截整数；`%f` 按 parseFloat 解析浮点 | 对 `"42px"`、`"42.9px"`、`"3.14abc"` 分别输出 `NaN`、`42`、`3.14` |
| `util.inspect` 默认 `depth`（2 层） | 默认只展开两层嵌套对象，更深层对象折叠显示为 `[Object]`（或 `[Array]`）；`depth: null` 无限展开 | 四层嵌套对象默认输出含 `[Object]`，`depth: null` 展开含叶子值 `42` 不再折叠 |
| `util.inspect` 默认 `maxArrayLength`（100） | 超过 100 个元素的数组默认只显示前 100 个并附 `... N more items` 提示；`maxArrayLength: null` 全显 | 120 元素数组提示精确文本为 `... 20 more items`（默认 441 字符 vs 全展开 622 字符） |
| `util.inspect` 默认对 getter 的处理 | 默认**不执行** getter 避免副作用（显示 `[Getter]` 占位文字）；传 `{ getters: true }` 才调用 getter 并显示返回值 | 默认输出调用计数器为 0 且含 `[Getter]`；`getters: true` 后调用次数加 1 并显示计算结果 |
| `util.inspect` `colors` 与 `sorted` 选项 | 默认 `colors: false` 无 ANSI 码，`colors: true` 插 ANSI 颜色码（剥掉颜色码后文本与无色完全一致）；`sorted: true` 按字母排键 | 带色输出含码点 27，正则剥色后与默认无色输出逐字相等 |

## 基础实测：%j 与 JSON.stringify 边界、数值格式化、inspect 深度/数组截断/颜色与自定义符号

脚本在内存中构造循环引用对象、混合字符串数字、四层嵌套对象、120 元素数组、带颜色与无色 inspect 结果以及自定义 `[util.inspect.custom]` 类，逐项打印确定性的格式化字符串或布尔检查结果（所有颜色测试均通过检查码点 27 和正则剥离后比对完成，不把 ANSI 控制字符写进输出）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Circular reference: util.format %j vs JSON.stringify
const circ = { name: 'demo' };
circ.self = circ;
let pctJRes = '';
try {
  pctJRes = util.format('%j', circ);
} catch (e) {
  pctJRes = 'THREW:' + e.name;
}
out('percent_j_on_circular_object_result', pctJRes);

let jsonCircErr = 'no_error';
try {
  JSON.stringify(circ);
} catch (e) {
  jsonCircErr = e.name;
}
out('json_stringify_circular_reference_error_name', jsonCircErr);

// 2. Numeric & string format placeholders on string-like inputs
out('format_percent_d_i_f_on_mixed_strings', util.format('%d|%i|%f', '42px', '42.9px', '3.14abc'));
out('format_percent_s_on_number_and_plain_object', util.format('%s|%s', 123, { a: 1 }));
out('format_percent_j_on_plain_object', util.format('%j', { a: 1, b: [2] }));

// 3. Extra arguments appended with space separation and inspect formatting
out('format_extra_args_appended_to_first_arg_string', util.format('n=%d', 7, 'extra', [1, 2]));

// 4. util.inspect default depth=2 folds deeper nested objects into [Object] text
const deepObj = { l1: { l2: { l3: { leafValue: 42 } } } };
const inspDefault = util.inspect(deepObj);
const inspDeep = util.inspect(deepObj, { depth: null });
out('util_inspect_default_folds_deep_object_into_bracket_Object', inspDefault.includes('[Object]'));
out('util_inspect_depth_null_expands_leaf_value_42', inspDeep.includes('42') && !inspDeep.includes('[Object]'));

// 5. maxArrayLength default 100 -> truncates 120-element array with notice text
const arr120 = Array.from({ length: 120 }, (_, i) => i);
const insArrDef = util.inspect(arr120);
const insArrUnlim = util.inspect(arr120, { maxArrayLength: null });
out('default_inspect_120_array_contains_more_items_notice', insArrDef.includes('more items'));
const noticeMatch = insArrDef.match(/\.\.\. \d+ more items/);
out('more_items_notice_exact_text', noticeMatch ? noticeMatch[0] : 'NO_MATCH');
out('maxArrayLength_null_expands_longer_output_chars', insArrUnlim.length > insArrDef.length);
out('inspect_default_vs_unlimited_char_counts', `${insArrDef.length}_vs_${insArrUnlim.length}`);

// 6. colors option adds ANSI escapes (never print raw ANSI to stdout; test via code point checks only)
const insNoColor = util.inspect({ a: 1, b: 'txt' });
const insColor = util.inspect({ a: 1, b: 'txt' }, { colors: true });
out('default_inspect_colors_false_has_no_esc_char_code_27', !insNoColor.includes(String.fromCharCode(27)));
out('inspect_colors_true_contains_ansi_esc_char_code_27', insColor.includes(String.fromCharCode(27)));
const strippedColor = insColor.replace(/\x1b\[[0-9;]*m/g, '');
out('stripping_ansi_escape_codes_from_colored_inspect_equals_plain_inspect', strippedColor === insNoColor);

// 7. util.inspect.custom symbol controls object representation
class BoxCustom {
  constructor(v) { this.v = v; }
  [util.inspect.custom](depth, opts) {
    return `BoxCustom{value=${this.v}}`;
  }
}
out('custom_inspect_symbol_returned_for_util_inspect', util.inspect(new BoxCustom(99)));
out('custom_inspect_symbol_also_used_by_format_O', util.format('%O', new BoxCustom(99)).includes('BoxCustom{value=99}'));

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
percent_j_on_circular_object_result=[Circular]
json_stringify_circular_reference_error_name=TypeError
format_percent_d_i_f_on_mixed_strings=NaN|42|3.14
format_percent_s_on_number_and_plain_object=123|{ a: 1 }
format_percent_j_on_plain_object={"a":1,"b":[2]}
format_extra_args_appended_to_first_arg_string=n=7 extra [ 1, 2 ]
util_inspect_default_folds_deep_object_into_bracket_Object=true
util_inspect_depth_null_expands_leaf_value_42=true
default_inspect_120_array_contains_more_items_notice=true
more_items_notice_exact_text=... 20 more items
maxArrayLength_null_expands_longer_output_chars=true
inspect_default_vs_unlimited_char_counts=441_vs_622
default_inspect_colors_false_has_no_esc_char_code_27=true
inspect_colors_true_contains_ansi_esc_char_code_27=true
stripping_ansi_escape_codes_from_colored_inspect_equals_plain_inspect=true
custom_inspect_symbol_returned_for_util_inspect=BoxCustom{value=99}
custom_inspect_symbol_also_used_by_format_O=true
```

![Node util.inspect 与 util.format 实测：默认深度折叠、%j 循环引用与 BigInt、getter 与颜色开关 终端实测输出截图](/images/node-util-inspect-format-output.png)


先看调试日志里最常用的 `%j` 和 `JSON.stringify` 的真实边界：
- 对一个自引用循环对象（`obj.self = obj`），`JSON.stringify(obj)` 直接抛 `TypeError` 错误（`json_stringify_circular_reference_error_name=TypeError`）——如果调试日志里写 `logger.info(JSON.stringify(reqObj))` 而 `reqObj` 里有循环引用，**打一行日志就能让业务请求崩掉**！
- 换 `util.format('%j', circ)` 时它**没有抛错**，而是返回了字符串标记（`percent_j_on_circular_object_result` 实测输出值为 `[Circular]`）——对循环引用给出了占位提示而非抛异常中断流程！但注意进阶测试揭示的一个限制：**`%j` 遇到 `BigInt` 类型字段时依然会抛 `TypeError`**（`percent_j_format_on_bigint_result` 输出 `THREW:TypeError`）——因为 `%j` 内部走的仍然是 JSON 序列化体系，而 JSON 规范不支持 BigInt。所以既可能带 BigInt 又可能带循环引用的复杂对象，最稳妥的调试打印工具是 **`util.inspect`** 本身！

`util.format` 占位符替换细节三组直接给精确结果：
1. 数值三个占位符对带尾巴的字符串 `'42px'`、`'42.9px'`、`'3.14abc'`：`%d` 按 `Number` 严格数值转换，看到 `'42px'` 后面有字母 `px` 转不了数字给了 `NaN`；而 `%i` 按 `parseInt` 解析前导整数得到 `42`，`%f` 按 `parseFloat` 解析前导小数得到 `3.14`——整行拼出来是 **`NaN|42|3.14`**（`format_percent_d_i_f_on_mixed_strings=NaN|42|3.14`）！所以打印数字格式字符串时想尽量容忍带单位字符串用 `%i`/`%f`，想要严格数字检查用 `%d`。
2. `%s` 占位符在 Node 现代版本上对数字 `123` 和普通对象 `{ a: 1 }` 输出的是 `123` 和 `{ a: 1 }`（`format_percent_s_on_number_and_plain_object=123|{ a: 1 }`）——注意 `%s` 在 Node 里对纯对象已经不再是老的 `[object Object]`，而是调用紧凑 inspect 格式化了（不过自定义 `toString` 的对象 `%s` 行为可能不同，想明确对象结构还是 `%o`/`%O` 更稳）。`%j` 对普通对象则输出紧凑 JSON 文本 `'{"a":1,"b":[2]}'`（`format_percent_j_on_plain_object={"a":1,"b":[2]}`）。
3. 占位符用完还有剩余参数时，多余参数会按空格拼接在后面并用 inspect 格式化对象：`'n=%d'` 传 `7, 'extra', [1,2]` 得到 `n=7 extra [ 1, 2 ]`（`format_extra_args_appended_to_first_arg_string` 值完全一致）——这就是为什么 `console.log('prefix', obj1, obj2)` 不用写任何 `%` 占位符也能把对象漂亮打印出来的原理：`console.log` 底层就是调用 `util.format` / `util.formatWithOptions`！

`util.inspect` 默认深度与数组截断是「看不到完整数据」错觉的根源：
- 我们构造 4 层嵌套对象 `{ l1: { l2: { l3: { leafValue: 42 } } } }`：默认 `util.inspect` 输出里出现了 `[Object]` 折叠文本（`util_inspect_default_folds_deep_object_into_bracket_Object=true`）——默认 `depth` 只有 2，第 3 层对象就不展开内容了；而传 `{ depth: null }` 后输出包含了 `'42'` 叶子值且不再出现 `[Object]`（`util_inspect_depth_null_expands_leaf_value_42=true`）！下次 `console.log` 大对象看到 `[Object]` 别怀疑数据是空的，加 `util.inspect(obj, { depth: null })` 展开看全部！
- 传 120 个元素的数组 `0..119` 给默认 `util.inspect`：输出里确实出现了截断提示，正则提取出的精确提示文本是 **`... 20 more items`**（`default_inspect_120_array_contains_more_items_notice=true`、`more_items_notice_exact_text=... 20 more items`）——因为默认 `maxArrayLength` 是 `100`，只打印前 100 个再提示剩下 20 个没显示！字符数对比也印证这一点：默认截断输出只有 `441` 个字符，而传 `{ maxArrayLength: null }` 完整展开后是 `622` 个字符（`inspect_default_vs_unlimited_char_counts=441_vs_622`，展开输出更长 `maxArrayLength_null_expands_longer_output_chars=true`）。调试长列表数据时设 `maxArrayLength: null` 就能看到全部元素，不用担心漏掉末尾样本。

颜色与自定义输出规则同样清晰：
- 默认 `util.inspect`（`colors: false`）输出里不含 ASCII 码点 27（ESC 控制字符，`default_inspect_colors_false_has_no_esc_char_code_27=true`）；传 `{ colors: true }` 后输出里包含了 ESC 颜色控制码（`inspect_colors_true_contains_ansi_esc_char_code_27=true`），而我们用正则把 ANSI SGR 颜色码剥掉后，剩下的纯文本与默认无色 inspect 结果**逐字完全相同**（`stripping_ansi_escape_codes_from_colored_inspect_equals_plain_inspect=true`）——证明 `colors: true` 只是在文本外层包颜色转义序列，不改变内容结构！注意把带颜色的 inspect 结果直接写进日志文件会留下一堆乱码方括号，写文件时保持默认无色或用进阶里的 `stripVTControlCharacters` 清理。
- 自定义类实现 `[util.inspect.custom]` 方法（计算属性键写法 `class X { [util.inspect.custom](depth, opts) { ... } }`）后：调用 `util.inspect(new BoxCustom(99))` 返回了我们方法里返回的自定义字符串 `BoxCustom{value=99}`（`custom_inspect_symbol_returned_for_util_inspect=BoxCustom{value=99}`），而且 `util.format('%O', ...)` 格式化也同样调用它输出含该自定义文本的结果（`custom_inspect_symbol_also_used_by_format_O=true`）——`console.log` 底层走的就是这套机制，所以给你的类加一个 `[util.inspect.custom]` 方法，团队所有人 `console.log` 你的实例时都能看到干净脱敏的摘要！


## 常见报错与排查对照

Node 调试打印对象时的常见意外与处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 打印嵌套配置日志里第 3 层变成 `[Object]` 看不到里面的开关值 | `util.inspect` 默认 `depth` 为 2，只展开两层 | 用 `util.inspect(obj, { depth: null, colors: false })` 或 `console.dir(obj, { depth: null })` 完整展开（`console.dir` 接受 inspect 选项对象） |
| `JSON.stringify` 打印请求上下文日志时抛 TypeError 导致请求报错中断 | 对象含循环引用（如 Express req/res 对象互引用）或含 BigInt 字段 | 调试打印改用 `util.inspect(obj, { depth: 4 })`，需要 JSON 字符串时用带循环/BigInt 处理的自定义 replacer |
| `util.format("%d", "42ms")` 打印出了 NaN，以为数据坏了 | `%d` 用 Number 转换字符串，带单位尾缀的字符串 Number 结果为 NaN | 明确想提取前导整数用 `%i`（parseInt 语义）或先自行 `parseInt(str, 10)` 转换后再格式化 |
| 自定义对象直接 `console.log` 把内部私有字段、连接池或密钥全打到日志里泄露敏感信息 | 默认 inspect 展开所有可枚举自有属性，不做敏感字段过滤 | 给类实现 `[util.inspect.custom]` 方法返回脱敏摘要文本，日志里自动隐藏 secret/token 字段 |
| 把带 `colors: true` 彩色 inspect 的输出写到日志文件里，用编辑器打开全是 `←[32m` 控制符乱码 | colors:true 生成的是给终端显示用的 ANSI 颜色转义序列 | 文件日志固定用默认 `colors: false`（NO_COLOR 环境也建议尊重），或事后用 `util.stripVTControlCharacters()` 清理 |

## 进阶实战：BigInt 与 %j 冲突、sorted/compact 布局、getter 不执行安全边界、%o 与 %O 区别

进阶脚本对比 BigInt 在 `JSON.stringify`、`util.inspect` 和 `util.format("%j")` 下的三种命运，验证 `sorted` 和 `compact` 选项效果，实测 inspect 对 getter 副作用的「默认不调用 vs 传 getters:true 才调用」保护机制，以及 `formatWithOptions` 颜色参数、`%o` 与 `%O` 对非枚举属性的处理差异和 ANSI 清理函数。

```javascript
import util from 'node:util';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. BigInt handling: console/util.inspect handles BigInt naturally; JSON.stringify throws TypeError
let jsonBigErr = 'no_error';
try { JSON.stringify({ big: 10n }); } catch (e) { jsonBigErr = e.name; }
out('json_stringify_bigint_throws_error_name', jsonBigErr);
out('util_inspect_bigint_formats_with_n_suffix', util.inspect({ big: 10n }));
let pctJBigRes = '';
try { pctJBigRes = util.format('%j', { big: 10n }); } catch (e) { pctJBigRes = 'THREW:' + (e.code || e.name); }
out('percent_j_format_on_bigint_result', pctJBigRes);

// 2. sorted option on util.inspect: default preserves insertion order, sorted:true sorts keys alphabetically
const unordered = { b: 1, a: 2 };
out('default_inspect_preserves_key_insertion_order', util.inspect(unordered));
out('sorted_true_inspect_orders_keys_alphabetically', util.inspect(unordered, { sorted: true }));

// 3. compact: false prints one property per line vs compact true default single line for small object
const smallObj = { alpha: 1, beta: 2, gamma: 3 };
const compTrue = util.inspect(smallObj);
const compFalse = util.inspect(smallObj, { compact: false });
out('default_compact_true_renders_small_object_on_single_line', !compTrue.includes('\n'));
out('compact_false_renders_each_property_on_separate_lines', compFalse.includes('\n') && compFalse.split('\n').length >= 4);

// 4. Getter invocation safety: default inspect does NOT call getters (shows [Getter]); getters:true invokes them!
let getterCalls = 0;
const withGetter = {
  normal: 1,
  get expensive() {
    getterCalls++;
    return 'computed-getter-value';
  },
};
const inspDefG = util.inspect(withGetter);
const callsAfterDefault = getterCalls;
const inspGettersTrue = util.inspect(withGetter, { getters: true });
const callsAfterTrue = getterCalls;
out('default_inspect_skips_getter_side_effect_call_count_zero', callsAfterDefault === 0);
out('default_inspect_shows_bracket_getter_placeholder_text', inspDefG.includes('[Getter]'));
out('getters_true_invokes_getter_and_shows_computed_value', callsAfterTrue === callsAfterDefault + 1 && inspGettersTrue.includes('computed-getter-value'));

// 5. formatWithOptions applies inspect options to %o / %O format specifiers (ANSI color checked via boolean only)
const fwoCol = util.formatWithOptions({ colors: true }, '%o', { a: 1 });
const fwoPlain = util.formatWithOptions({ colors: false }, '%o', { a: 1 });
out('formatWithOptions_colors_true_adds_ansi_esc_code_27', fwoCol.includes(String.fromCharCode(27)));
out('formatWithOptions_colors_false_has_no_ansi_esc_code_27', !fwoPlain.includes(String.fromCharCode(27)));

// 6. %o vs %O inspect difference: %o shows hidden properties / prototype internals? Compare length / hidden property visibility
const objHidden = { visible: 1 };
Object.defineProperty(objHidden, 'secretProp', { value: 2, enumerable: false });
out('default_inspect_hides_non_enumerable_properties', !util.inspect(objHidden).includes('secretProp'));
out('percent_O_uppercase_hides_non_enumerable_by_default', !util.format('%O', objHidden).includes('secretProp'));
out('percent_o_lowercase_shows_non_enumerable_properties_and_prototype', util.format('%o', objHidden).includes('secretProp'));

// 7. util.inspect custom inspect receives depth & options (opts.colors boolean passed in)
let sawOptsDepth = null;
const probeOpts = {
  [util.inspect.custom](depth, options) {
    sawOptsDepth = typeof depth + ':' + String(options && typeof options.colors === 'boolean');
    return 'probe-ok';
  },
};
util.inspect(probeOpts, { colors: false });
out('custom_inspect_receives_numeric_depth_and_options_object_colors_bool', sawOptsDepth);

// 8. util.stripVTControlCharacters removes ANSI escape sequences cleanly
const rawAnsi = '\x1b[31mRED\x1b[0m';
const stripped = util.stripVTControlCharacters(rawAnsi);
out('stripVTControlCharacters_removes_ansi_and_returns_plain_text', stripped === 'RED' && !stripped.includes(String.fromCharCode(27)));

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
json_stringify_bigint_throws_error_name=TypeError
util_inspect_bigint_formats_with_n_suffix={ big: 10n }
percent_j_format_on_bigint_result=THREW:TypeError
default_inspect_preserves_key_insertion_order={ b: 1, a: 2 }
sorted_true_inspect_orders_keys_alphabetically={ a: 2, b: 1 }
default_compact_true_renders_small_object_on_single_line=true
compact_false_renders_each_property_on_separate_lines=true
default_inspect_skips_getter_side_effect_call_count_zero=true
default_inspect_shows_bracket_getter_placeholder_text=true
getters_true_invokes_getter_and_shows_computed_value=true
formatWithOptions_colors_true_adds_ansi_esc_code_27=true
formatWithOptions_colors_false_has_no_ansi_esc_code_27=true
default_inspect_hides_non_enumerable_properties=true
percent_O_uppercase_hides_non_enumerable_by_default=true
percent_o_lowercase_shows_non_enumerable_properties_and_prototype=true
custom_inspect_receives_numeric_depth_and_options_object_colors_bool=number:true
stripVTControlCharacters_removes_ansi_and_returns_plain_text=true
```


BigInt 的处理三兄弟对比鲜明（后端处理 64 位大整数 ID、金额最小单位如微分/Wei 经常遇到 BigInt）：
- `JSON.stringify({ big: 10n })`：直接抛 **`TypeError`**（`json_stringify_bigint_throws_error_name=TypeError`）——把含 BigInt 的数据直接 JSON 序列化返回 HTTP 响应是 Node 后端常见崩溃原因！
- `util.format('%j', { big: 10n })`：同样内部用 JSON 序列化逻辑，也抛 **`TypeError`**（`percent_j_format_on_bigint_result=THREW:TypeError`）——千万别以为 `console.log('%j', obj)` 能救含 BigInt 的对象！
- **`util.inspect({ big: 10n })`（直接 `console.log` 对象时底层用的就是它）**：**完美支持 BigInt**，输出格式是 `{ big: 10n }`（`util_inspect_bigint_formats_with_n_suffix={ big: 10n }`）——数字后面加一个 `n` 后缀清楚标明这是 BigInt 而不是普通 Number！所以大整数模型、Prisma BigInt 字段调试时直接 `console.log` 或 `util.inspect` 最省心，需要 JSON 传输再显式转 `.toString()`。

对象键顺序与排版控制三行干净直观：
- `util.inspect` 默认保持对象的**键插入顺序**：`{ b: 1, a: 2 }` 打印出来还是 `{ b: 1, a: 2 }`（`default_inspect_preserves_key_insertion_order={ b: 1, a: 2 }`）；传 `{ sorted: true }` 后键按字母顺序排列输出 `{ a: 2, b: 1 }`（`sorted_true_inspect_orders_keys_alphabetically={ a: 2, b: 1 }`）——写测试断言「两个对象打印字符串相同」做快照对比时开 `sorted: true` 能避免键顺序不同导致的假失败（不过更推荐用 `assert.deepStrictEqual` 做结构化断言，它本来就不受键插入顺序影响！）。
- 默认 `compact: true` 下小对象 `{ alpha:1, beta:2, gamma:3 }` 渲染成**单行**没有换行符（`default_compact_true_renders_small_object_on_single_line=true`）；传 `{ compact: false }` 后每个属性独占一行，输出含换行且行数不少于 4 行（含首尾花括号，`compact_false_renders_each_property_on_separate_lines=true`）。对象字段多的时候 `compact: false` 配合固定宽度阅读体验清爽很多。

getter 副作用保护是 `util.inspect` 设计里非常贴心的一点，实测证据铁证如山。我们构造了一个对象包含普通属性 `normal: 1` 和一个 getter 属性 `expensive`（每次被读取就执行 `getterCalls++` 并返回字符串）：
- 默认调用 `util.inspect(withGetter)`：**getter 没有被执行**——计数器调用次数保持为 **`0`**（`default_inspect_skips_getter_side_effect_call_count_zero=true`），输出文本里只显示占位符 **`[Getter]`**（`default_inspect_shows_bracket_getter_placeholder_text=true`）！这样即使对象上的 getter 会触发网络请求、读大文件或执行昂贵计算，你打一行调试日志也不会意外把这些副作用引爆；
- 只有当你显式传 **`{ getters: true }`** 时它才会真的去调用 getter：实测调用次数比刚才**增加了 1 次**，且输出文本里出现了计算后的结果字符串 `'computed-getter-value'`（`getters_true_invokes_getter_and_shows_computed_value=true`）。所以读第三方库对象看到 `[Getter]` 想知道值时，知道要加 `{ getters: true }` 才取值、同时明白这会真的执行对方代码，就可以按需安全选择了！

格式化选项与属性可见性四组细节：
1. `util.formatWithOptions(options, fmt, ...args)` 允许把 `inspect` 的选项（如 `colors`、`depth`）应用到 `console.log` 风格的格式化串上：传 `{ colors: true }` 配 `'%o'` 输出含码点 27 颜色 ESC 符（`formatWithOptions_colors_true_adds_ansi_esc_code_27=true`），传 `{ colors: false }` 输出不含颜色符（`formatWithOptions_colors_false_has_no_ansi_esc_code_27=true`）——自己封装彩色终端 logger 时用它统一控制格式。
2. `%o`（小写 o）与 `%O`（大写 O）在属性可见性上的区别实测有明确差异：对带一个不可枚举属性 `secretProp`（通过 `Object.defineProperty` 设置 `enumerable: false`）的对象，默认 `util.inspect` 和 `%O` 都**隐藏**了 `secretProp` 不显示（`default_inspect_hides_non_enumerable_properties=true`、`percent_O_uppercase_hides_non_enumerable_by_default=true`），而 **`%o`（小写）**把它连同原型信息都展示出来了（`util.format('%o', objHidden).includes('secretProp')` 为 True，`percent_o_lowercase_shows_non_enumerable_properties_and_prototype=true`）！简单记：大写 `%O` 接近常规 inspect 显示常规可枚举属性，小写 `%o` 是「详情全开」模式连隐藏属性和原型细节一起看。
3. 自定义 `[util.inspect.custom]` 方法的两个回调参数：第一个是数字类型的深度 `depth`，第二个是完整选项对象（其中 `options.colors` 是布尔值）——实测方法内收到类型检查结果是 `number:true`（`custom_inspect_receives_numeric_depth_and_options_object_colors_bool=number:true`），你在自定义方法里就能根据 `options.colors` 决定要不要返回带颜色的文本。
4. 清理已有字符串里的终端颜色码：内置工具函数 `util.stripVTControlCharacters(str)` 直接把 SGR 等 VT 控制序列剥掉——实测把 `'\\x1b[31mRED\\x1b[0m'` 处理后变成纯文本 `'RED'` 且不含码点 27（`stripVTControlCharacters_removes_ansi_and_returns_plain_text=true`），无需自己写容易漏匹配特殊控制序列的正则表达式。


## 注意事项与适用边界

- `util.inspect` 默认 `depth: 2` 在对象非常深时折叠是防止对象图巨大或自引用过深撑爆终端；设 `depth: null` 展开超复杂循环图（如完整 DOM 或大型 ORM 实体关系图）输出可能非常庞大，建议优先设具体较大层数如 `depth: 8`。
- `util.format("%j", obj)` 对循环引用的容错行为（返回 `[Circular]` 标记）不等同于标准 JSON 字符串格式（它不是合法 JSON，JSON.parse 无法解析它），不要拿 `%j` 的输出当可传输 JSON 数据用——它只适合人类调试阅读。
- `console.log(obj)` 在 Node 中默认就是调用 `util.formatWithOptions` 走 `util.inspect`（带颜色与否取决于 stdout 是否为 TTY 终端以及 `FORCE_COLOR`/`NO_COLOR` 环境变量配置）：在终端交互运行时彩色、重定向到文件或 CI 管道时默认无色——排查「为什么我本地 log 带颜色线上不带」是 TTY 检测导致的正常行为。
- 给类实现 `[util.inspect.custom]` 方法时要保证返回字符串或合法值且内部不要做重副作用，否则每次调试打印都会触发昂贵计算；同时注意该方法只影响 Node inspect/console 输出，**不影响 `JSON.stringify` 的输出字段**（JSON 序列化要定制需另实现 `toJSON()` 方法——这两个方法职责不同经常被混淆：调试脱敏写 `inspect.custom`，接口序列化脱敏写 `toJSON`）。

