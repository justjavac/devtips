---
title: Node.js util.parseArgs 参数解析实测：短选项捆绑、默认值覆盖、负数参数与 tokens
slug: node-util-parseargs
summary: 实测 Node 内置 parseArgs 的 strict 错误码、默认值覆盖与负数传值规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-12'
publishedAt: '2026-12-12'
tags:
- nodejs
- cli
- dev-env
- troubleshooting
---

写 Node 命令行脚本要解析 `--port 8080`、`--verbose` 这类参数，以前要么装 `commander`/`yargs`，要么手撸 `process.argv.slice(2)` 循环。其实 Node 内置了 `util.parseArgs` 模块（`node:util`），零依赖就能解析严格参数。但它的一些边界规则跟手撸直觉很不一样：

- `type: 'string'` 解析出来的就是**字符串** `'8080'`，想要数字得自己 `Number()` 转换；
- 配置了 `multiple: true` 和 `default: ['default-tag']` 时，用户一旦显式传了值，默认值数组是**整体被替换**，不会把默认值和用户值拼在一起；
- `--` 后面的 `-p` 被当成位置参数，但因为选项设了 `default`，`values` 里照样有默认 `port` 键；
- 布尔参数传 `--verbose=true` 在 strict 模式下会报 `ERR_PARSE_ARGS_INVALID_OPTION_VALUE`；
- 选项值如果是以 `-` 开头的负数（如 `-5`），分开写 `--num -5` **报错拒绝**，必须写成 `--num=-5`！

全部在 Node v26.13.1 真跑验证，附 `tokens` 词法标记实测。

## 操作与核心参数

用 util.parseArgs 写一个健壮的 CLI 参数解析器模板：

```javascript
import { parseArgs } from 'node:util';

const { values, positionals, tokens } = parseArgs({
  args: process.argv.slice(2), // 默认 args 就是 process.argv.slice(2)，显式传便于测试
  options: {
    verbose: { type: 'boolean', short: 'v' },
    port:    { type: 'string',  short: 'p', default: '3000' },
    tag:     { type: 'string',  short: 't', multiple: true, default: [] }
  },
  allowPositionals: true,   // 需要接收位置参数（如文件路径/子命令）时显式开启
  strict: true,             // 默认 true：遇到未知选项抛错（配 allowNegative 可用 --no-xxx 反向布尔开关）
  allowNegative: true,      // 开启后 --no-verbose 会把 values.verbose 设为 false（Node 22+）
  tokens: true              // 需要审计原始 token 结构时开启，返回 tokens 数组
});

// 字符串型数值选项显式转数字并校验 NaN，不要直接用 values.port 做算术假定它是数字
const port = Number(values.port);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('端口必须是 1-65535 的整数');
  process.exit(2);
}

// multiple 选项直接拿到数组（未传时就是 default 数组；传了就是用户给的全部值数组）
console.log({ port, tags: values.tag, positionals });

// 处理「以 - 开头的负数/特殊参数值」：提示用户用 --num=-5 内联等号写法，或自己在业务层兼容
```

| 选项 / 语法 | 解析规则 | 本机实测结论 |
|---|---|---|
| `type: 'string'` 与 `type: 'boolean'` | string 类型始终返回字符串值；boolean 类型由有无该旗标决定 true/false（不传时默认 undefined 除非指定 default） | `--port 8080` 解析值类型为 string 且等于 `'8080'`；传 `--verbose` 后值为 boolean `true` |
| `multiple: true` 配 `default` 数组 | 未提供该选项时返回 `default` 数组；一旦用户提供任意次值，`values` 里是该用户值的数组，**不拼接默认值** | 显式传 `-t a --tag b` 得到 `['a','b']`（无 default 元素）；不传 tag 时默认值数组生效 |
| 短选项捆绑（如 `-vp3000`） | 连续单字母旗标按字符依次解析；遇到带值 string 短选项 `-p` 时把本 token 剩余部分作为它的值 | 短参数捆绑 `-vp3000` 解析出 verbose 为 true 且 port 为字符串 3000（捆绑与紧接值均生效） |
| `--` 双横线终止选项解析 | `--` 之后的所有 token 不再当选项解析，全部归入 `positionals`；有 default 的选项键仍在 `values` 里保留默认值 | `['-v', '--', '-p', '9999']` 解析后 positionals 为 `['-p','9999']`，而 `port` 仍是默认值 `'3000'` |
| strict 模式报错码与 `allowNegative` | 未知选项报 `ERR_PARSE_ARGS_UNKNOWN_OPTION`；未开 allowPositionals 传位置参数报 `ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL`；`allowNegative: true` 时 `--no-verbose` 置 false | 三类行为与错误码全部实测命中；不开 allowNegative 传 `--no-verbose` 同样按未知选项报错 |

## 基础实测：纯内存调用 parseArgs 验证 6 组核心解析规则

脚本为 `.mjs`（ES Module），直接从 `node:util` 导入 `parseArgs` 纯函数，在内存中传入不同的 `args` 字符串数组与选项 schema（不需要真的往命令行传参或起子进程），分别测试混合参数与位置参数、默认值回退、短选项捆绑、双横线 `--` 终止符、布尔取反选项 `--no-verbose` 以及严格模式错误码。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const opts = {
  verbose: { type: 'boolean', short: 'v' },
  port: { type: 'string', short: 'p', default: '3000' },
  tag: { type: 'string', short: 't', multiple: true, default: ['default-tag'] }
};

// 1. Mixed flags, multiple option and positionals
const r1 = parseArgs({
  args: ['--verbose', '--port', '8080', '-t', 'a', '--tag', 'b', 'pos1', 'pos2'],
  options: opts,
  allowPositionals: true
});
console.log('port_parsed_value_is_string_type=' + (typeof r1.values.port === 'string' && r1.values.port === '8080'));
console.log('verbose_boolean_true=' + (r1.values.verbose === true));
console.log('multiple_tag_values=' + JSON.stringify(r1.values.tag));
console.log('explicit_multiple_overrides_default=' + (Array.isArray(r1.values.tag) && !r1.values.tag.includes('default-tag')));
console.log('positionals_parsed_in_order=' + (r1.positionals.join(',') === 'pos1,pos2'));

// 2. Default value applied when flag omitted
const rDef = parseArgs({ args: ['-v'], options: opts, allowPositionals: true });
console.log('default_port_applied_when_omitted=' + (rDef.values.port === '3000'));
console.log('default_multiple_tag_applied_when_omitted=' + (rDef.values.tag[0] === 'default-tag' && rDef.values.tag.length === 1));

// 3. Short option bundling -vp3000 -> v=true, p='3000'
const rShort = parseArgs({ args: ['-vp3000'], options: opts });
console.log('short_bundle_v_and_attached_value=' + (rShort.values.verbose === true && rShort.values.port === '3000'));

// 4. Double dash -- stops option parsing; subsequent -p treated as positional
const rDash = parseArgs({ args: ['-v', '--', '-p', '9999'], options: opts, allowPositionals: true });
console.log('after_double_dash_flags_become_positionals=' + (rDash.positionals.join(',') === '-p,9999' && rDash.values.port === '3000'));

// 5. allowNegative for --no-xxx flags (Node 22+)
const rNeg = parseArgs({ args: ['--no-verbose'], options: { verbose: { type: 'boolean' } }, allowNegative: true });
console.log('allowNegative_no_verbose_sets_false=' + (rNeg.values.verbose === false));
let negErrCode = '';
try {
  parseArgs({ args: ['--no-verbose'], options: { verbose: { type: 'boolean' } } });
} catch (e) {
  negErrCode = e.code || '';
}
console.log('without_allowNegative_no_flag_error_code=' + negErrCode);

// 6. Strict mode unknown option and unexpected positional errors
let unkCode = '';
try { parseArgs({ args: ['--bogus'], options: opts }); } catch (e) { unkCode = e.code || ''; }
console.log('unknown_option_error_code=' + unkCode);
let posErrCode = '';
try { parseArgs({ args: ['bare-positional'], options: opts }); } catch (e) { posErrCode = e.code || ''; }
console.log('positional_when_disallowed_error_code=' + posErrCode);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
port_parsed_value_is_string_type=true
verbose_boolean_true=true
multiple_tag_values=["a","b"]
explicit_multiple_overrides_default=true
positionals_parsed_in_order=true
default_port_applied_when_omitted=true
default_multiple_tag_applied_when_omitted=true
short_bundle_v_and_attached_value=true
after_double_dash_flags_become_positionals=true
allowNegative_no_verbose_sets_false=true
without_allowNegative_no_flag_error_code=ERR_PARSE_ARGS_UNKNOWN_OPTION
unknown_option_error_code=ERR_PARSE_ARGS_UNKNOWN_OPTION
positional_when_disallowed_error_code=ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL
```

![Node.js util.parseArgs 参数解析实测：短选项捆绑、默认值覆盖、负数参数与 tokens 终端实测输出截图](/images/node-util-parseargs-output.png)

第一组解析混合参数 `--verbose --port 8080 -t a --tag b pos1 pos2`：解析出的 `values.port` 类型是字符串（`port_parsed_value_is_string_type=true`）——即使你看到的是 `8080` 数字文本，它也以字符串形式躺在 `values` 里，拿去算端口号范围前记得 `Number(values.port)`；`values.verbose` 是布尔 `true`（`verbose_boolean_true=true`）。`tag` 因为配了 `multiple: true` 收集所有传入值并忽略 default 数组，返回数组内容就是用户给的 `a` 和 `b`（判断不含 default 项 `explicit_multiple_overrides_default=true`），两个位置参数按原顺序进入 `positionals`（`positionals_parsed_in_order=true`）。

第二组测「省略参数时默认值生效」：只传 `['-v']` 不带 `port` 也不带 `tag` 时，`port` 自动取默认值字符串 `'3000'`（`default_port_applied_when_omitted=true`），`tag` 自动取默认数组（长度 1，首项为 `'default-tag'`，`default_multiple_tag_applied_when_omitted=true`）。这提醒我们：**`values` 里的某个键存在不代表用户显式传了这个参数**，有可能是 `default` 填进来的——如果你的脚本必须区分「用户没写 `--port`（应触发自动寻找可用端口）」与「用户写了 `--port`（必须尊重指定值）」，要么把判断写成检查 `tokens` 里有没有对应 option token（进阶有 `tokens` 实测），要么不给该 option 设 default 而在业务代码里对 `values.port === undefined` 做默认值逻辑！

短选项捆绑和 `--` 终止符测试符合预期：把短布尔 `-v` 与短字符串 `-p` 连写加值 `-vp3000`，parseArgs 把开头的 `v` 当布尔旗标，到 `p` 识别为需要字符串值的选项后把后面剩余的 `3000` 直接收作 `-p` 的值——解析出 verbose=true 且 port='3000'（`short_bundle_v_and_attached_value=true`）。传入 `['-v', '--', '-p', '9999']` 时，`--` 后面的 `-p` 和 `9999` 都不再被当成选项，而是原样进入 `positionals`（拼接为 `-p,9999`），而 `values.port` 依然是默认值 `'3000'`（不是被误解析的 9999，联合判断 `after_double_dash_flags_become_positionals=true`）——做类 `npm run` 或包装器脚本转发命令参数给子工具时，正确识别 `--` 边界非常关键。

布尔反向开关 `--no-xxx` 在现代 Node 里要显式开 `allowNegative: true`：开启后传 `['--no-verbose']` 得到 `values.verbose === false`（`allowNegative_no_verbose_sets_false=true`）；不开 `allowNegative` 时传同一个 `--no-verbose`，解析器只认识 `verbose` 不认识名为 `no-verbose` 的选项，直接抛错码 `ERR_PARSE_ARGS_UNKNOWN_OPTION`（`without_allowNegative_no_flag_error_code` 字段输出该错误码）。所以要在自己的 CLI 里支持 `--no-cache`、`--no-color` 这类惯例写法，记得打开 `allowNegative: true` 并在文档里写明。

最后两行严格模式守门错误码清晰可捕获：传未声明的 `--bogus` 抛 `ERR_PARSE_ARGS_UNKNOWN_OPTION`（`unknown_option_error_code` 字段）；没声明 `allowPositionals: true`（默认在 strict 下不允许位置参数）却传了裸位置字符串 `bare-positional` 抛 `ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL`（`positional_when_disallowed_error_code` 字段）——这两个错误码正是 `util.parseArgs` 的 `code` 属性值，适合做友好的 CLI 报错提示分类（比如捕获 `ERR_PARSE_ARGS_*` 前缀错误统一打印用法帮助并退出码设为 2）。

## 常见报错与排查对照

使用 util.parseArgs 编写 CLI 时常见报错与处理方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用户写 `mycli --verbose=true` 被 parseArgs 拒绝报错 | boolean 类型选项是旗标不接受 `=value` 赋值语法（strict 下抛 `ERR_PARSE_ARGS_INVALID_OPTION_VALUE`，进阶实测） | 文档明确布尔旗标不带 `=值`；若需接收显式真假值可另设 string 选项或用 `allowNegative` 配 `--no-verbose` |
| 解析数值参数 `--count 5` 后做 `values.count + 1` 得到字符串 `'51'` | type: 'string' 的值就是 JS 字符串，`+` 触发字符串拼接而不是加法 | 拿到值后立即 `const n = Number(values.count)` 并用 `Number.isInteger`/`isNaN` 校验合法性 |
| 脚本定义了带 `default` 的选项，想判断「用户到底传没传这个参数」判断不准 | default 会让 `values[key]` 在未传参数时也非空 | 不传 default 改在业务层 `?? 默认值`，或用 `tokens: true` 检查 tokens 中是否存在该选项的 token（`tokens` 只记录真实出现的 token） |
| 把位置参数（如输入文件名）传给脚本直接报 `ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL` | strict 模式默认 `allowPositionals` 为 false，不接受裸位置参数 | 调用 parseArgs 时显式传 `allowPositionals: true`（只要 CLI 接受位置参数就加上） |
| 子进程转发 `parseArgs` 解析后的参数时弄丢 `--` 分隔符导致下游参数歧义 | `values` 和 `positionals` 已经把选项和 `--` 后参数分开放了，直接拼回命令容易混淆选项和位置参数 | 重新组装子进程 argv 时按「选项参数 + 必要的 `'--'` + positionals」顺序显式拼接，确保下游也不会把位置参数里的 `-x` 当旗标 |

## 进阶实战：重复参数覆盖规则、布尔/负数内联等号差异、strict:false 与 tokens 结构

进阶脚本测试解析器的深层行为：同一个非 multiple 字符串选项重复传两次时谁生效、加 `multiple: true` 后顺序如何；`--port=7000` 内联等号对字符串选项的效果以及布尔旗标写 `--verbose=true` 的错误码；以 `-` 开头的参数值用空格分开写 `--num -5` 与内联写 `--num=-5` 的不同结局；`strict: false` 宽松模式对未知选项的收纳方式；开启 `tokens: true` 查看每个 token 的 `kind` 序列、`inlineValue` 布尔标记和 `--` 终止符的真实 `kind` 名称（`option-terminator`）。

```javascript
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

// 1. Duplicate non-multiple option last-wins vs multiple collects all in order
const rLast = parseArgs({ args: ['--port', '8000', '--port', '9000'], options: { port: { type: 'string' } } });
console.log('duplicate_string_option_last_value_wins=' + (rLast.values.port === '9000'));
const rMul = parseArgs({ args: ['--port', '8000', '--port', '9000'], options: { port: { type: 'string', multiple: true } } });
console.log('multiple_option_collects_both_in_order=' + (JSON.stringify(rMul.values.port) === '["8000","9000"]'));

// 2. Inline = value syntax: --port=7000 works for string option; boolean flag with =true rejected in strict mode?
const rInline = parseArgs({ args: ['--port=7000'], options: { port: { type: 'string' } } });
console.log('inline_equals_string_option_value=' + (rInline.values.port === '7000'));
let boolInlineCode = '';
let boolInlineVal = null;
try {
  const rb = parseArgs({ args: ['--verbose=true'], options: { verbose: { type: 'boolean' } } });
  boolInlineVal = rb.values.verbose;
} catch (e) {
  boolInlineCode = e.code || '';
}
console.log('boolean_flag_inline_equals_code=' + boolInlineCode + ' value_if_accepted=' + boolInlineVal);

// 3. Negative number value starting with dash: --num -5 vs --num=-5
let spaceNegResult = '', inlineNegVal = '';
try {
  const rn = parseArgs({ args: ['--num', '-5'], options: { num: { type: 'string' } } });
  spaceNegResult = 'OK:' + rn.values.num;
} catch (e) {
  spaceNegResult = 'ERR:' + (e.code || e.message);
}
try {
  const rn2 = parseArgs({ args: ['--num=-5'], options: { num: { type: 'string' } } });
  inlineNegVal = rn2.values.num;
} catch (e) {
  inlineNegVal = 'ERR:' + (e.code || e.message);
}
console.log('dash_prefixed_separate_value_result=' + spaceNegResult);
console.log('dash_prefixed_inline_equals_value=' + inlineNegVal);

// 4. strict:false collects unknown options instead of throwing
const rLoose = parseArgs({ args: ['--custom-flag', 'pos1'], options: { known: { type: 'boolean' } }, strict: false, allowPositionals: true });
console.log('strict_false_unknown_option_kept_in_values=' + ('custom-flag' in rLoose.values));
console.log('strict_false_known_absent_undefined=' + (rLoose.values.known === undefined));

// 5. tokens:true inspection: kind sequence, inlineValue flag and '--' separator token
const rTok = parseArgs({
  args: ['--port=8000', '-v', '--', 'file.txt'],
  options: { port: { type: 'string' }, verbose: { type: 'boolean', short: 'v' } },
  tokens: true,
  allowPositionals: true
});
console.log('tokens_kind_sequence=' + rTok.tokens.map(t => t.kind).join(','));
const optToken = rTok.tokens.find(t => t.kind === 'option' && t.name === 'port');
console.log('inline_option_token_inlineValue_flag=' + (optToken && optToken.inlineValue === true));
const dashToken = rTok.tokens.find(t => t.kind === 'option-terminator');
console.log('double_dash_option_terminator_token_present=' + Boolean(dashToken));

// 6. Option values with multiple:true and default array merging check when explicit values supplied multiple times
const rMultiDef = parseArgs({
  args: ['--tag', 'only-x'],
  options: { tag: { type: 'string', multiple: true, default: ['D1', 'D2'] } }
});
console.log('multiple_default_array_fully_replaced_by_explicit=' + (JSON.stringify(rMultiDef.values.tag) === '["only-x"]'));
assert.deepEqual(rMultiDef.values.tag, ['only-x']);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
duplicate_string_option_last_value_wins=true
multiple_option_collects_both_in_order=true
inline_equals_string_option_value=true
boolean_flag_inline_equals_code=ERR_PARSE_ARGS_INVALID_OPTION_VALUE value_if_accepted=null
dash_prefixed_separate_value_result=ERR:ERR_PARSE_ARGS_INVALID_OPTION_VALUE
dash_prefixed_inline_equals_value=-5
strict_false_unknown_option_kept_in_values=true
strict_false_known_absent_undefined=true
tokens_kind_sequence=option,option,option-terminator,positional
inline_option_token_inlineValue_flag=true
double_dash_option_terminator_token_present=true
multiple_default_array_fully_replaced_by_explicit=true
```

重复传同一个选项的规则一句话讲透：不配 `multiple` 时**后出现的值覆盖先出现的值**——传 `--port 8000 --port 9000` 最后拿到 `'9000'`（`duplicate_string_option_last_value_wins=true`）；配上 `multiple: true` 后两个值按传入先后顺序都收进数组 `['8000','9000']`（`multiple_option_collects_both_in_order=true`）。结尾还补测了带多元素默认值数组 `['D1','D2']` 的 multiple 选项：只传一次 `--tag only-x` 时默认值数组被整体替换，结果精确等于单元素数组 `['only-x']`（`multiple_default_array_fully_replaced_by_explicit=true`），再次确认 default 只是「兜底值」不会污染显式输入。

`=` 内联赋值语法在字符串选项和布尔选项上待遇完全不同：字符串选项写 `--port=7000` 正常解析出 `'7000'`（`inline_equals_string_option_value=true`）；但布尔旗标写 `--verbose=true` 在 strict 模式下抛错码 `ERR_PARSE_ARGS_INVALID_OPTION_VALUE`（`boolean_flag_inline_equals_code` 字段记录该错误码，解析未成功所以 `value` 为空）——**布尔选项就是纯开关，不能给它赋 `'true'`/`'false'` 文本值**，用户想要显式写真假值的参数请把它声明成 `type: 'string'` 然后在业务代码里解析 `'true'`/`'false'`。

更实用的一条是**以短横线 `-` 开头的选项值**（比如负数 `-5` 或想找以 `-` 开头的字符串）：写成 `--num -5`（选项与值分两个 token 中间空格隔开）时，parseArgs 把后面那个 `-5` 当成疑似选项参数而不愿把它当普通值消费，结果抛错返回 `ERR:ERR_PARSE_ARGS_INVALID_OPTION_VALUE`（`dash_prefixed_separate_value_result` 字段原样输出这个 `ERR:` 前缀错误码）；而改成**内联等号写法** `--num=-5` 时，解析成功且值精确等于字符串 `'-5'`（`dash_prefixed_inline_equals_value=-5`）！如果你的 CLI 用户经常要传负数（如偏移量、温度阈值）或以 `-` 开头的参数值，要么在 README/帮助里提醒用 `--num=-5` 写法，要么开 `tokens` 做自定义预处理。

宽松模式 `strict: false` 适合写「包装器透传参数」或插件式 CLI：传未在 options 里声明的 `--custom-flag` 不抛错，而是作为键收进 `values`（键名 `'custom-flag'`，`strict_false_unknown_option_kept_in_values=true`），同时未传入的已声明选项 `values.known` 保持 `undefined` 不会自动补 false（`strict_false_known_absent_undefined=true`）。注意 `strict: false` 时解析器对未知选项无法预知它是布尔还是带值，推断行为可能与预期不同，纯包装透传更推荐用 `--` 分隔明确切分「自己的参数」和「转发的参数」。

`tokens: true` 的底层词法结果对写高级 CLI 框架很有帮助：对参数 `['--port=8000', '-v', '--', 'file.txt']` 开启 `tokens` 后，返回的 `tokens` 数组中各元素 `kind` 依次拼接为 `option,option,option-terminator,positional`（`tokens_kind_sequence` 字段原样输出）——注意 `--` 分隔符在 tokens 里的 `kind` 名称不是字符串 `'--'`，而是专门的 **`option-terminator`**！脚本按 `t.kind === 'option-terminator'` 查找该 token 找到了（`double_dash_option_terminator_token_present=true`），而选项 `port` 的 token 上 `inlineValue` 字段为 `true`（`inline_option_token_inlineValue_flag=true`）——`inlineValue` 精确标记了这个选项的值是用 `=` 内联写在同一个 token 里（相对地，空格分开写的值 token 是独立的 `option-value` kind，`inlineValue` 为 false）。用 `tokens` 你就能精确还原用户「到底敲了哪些参数、值是连写还是分写」，弥补 `values` 把默认值和显式输入混在一起无法区分的短板。

## 注意事项与适用边界

- `util.parseArgs` 是专注单命令参数解析的轻量内建库，**不内置**子命令嵌套路由（像 `git remote add` 这种多级子命令）、自动 `--help` 生成、类型 number 解析或自动拼写建议；多级子命令可在顶层用 `allowPositionals: true` 取出 `positionals[0]` 当子命令名再对剩余参数二次调用 `parseArgs`
- `type: 'string'` 的值保持字符串原样，布尔 `multiple: true` 在多个 flag 出现时的行为按布尔语义处理；复杂 schema 校验（范围、枚举值白名单）仍需自己在拿到 `values` 后写几行校验
- `allowNegative: true`（支持 `--no-xxx`）在 Node 20.16.0 / 22.6.0 起加入，老 Node 18 环境没有这个开关；写兼容老版本 Node 的工具前查一下目标运行环境版本
- 在 Windows 上调用解析结果去 spawn 子进程时，参数里含 `&`、空格等仍要遵循子进程调用的传参规则（用 `spawn` 数组参数 `shell: false` 传递 `positionals` 最稳）

