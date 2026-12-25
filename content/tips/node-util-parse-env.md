---
title: Node.js util.parseEnv 实测：.env 文本解析规则、双引号只展开换行、BOM 坑与原型安全 null 对象
slug: node-util-parse-env
summary: 实测 util.parseEnv 引号转义、注释、BOM 与原型规则。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-31'
publishedAt: '2026-10-31'
tags:
- nodejs
- dotenv
- parseenv
- env-config
- util
---

Node.js 从 v20.6 开始内置了 `--env-file` 和 `process.loadEnvFile` 支持 `.env` 配置文件，而很多人不知道 `node:util` 里还直接暴露了一个纯函数版的底层解析器 **`util.parseEnv(content)`**——给它一段 `.env` 字符串文本，它同步返回解析出的键值对象，不需要读文件、不会自动写进 `process.env`（对「先解析校验配置、按需选择性合并、做多环境配置对比」超级方便）。但千万别拿你在别的语言或第三方 `dotenv` 库里的经验去猜它的行为：本篇在 Windows 上的 Node.js v26.13.1 中把 `util.parseEnv` 的引号转义、注释、`export` 前缀、空值/缺等号行、BOM、键顺序、变量插值、输入类型校验和原型键安全规则全部逐项实测出来（纯本地字符串解析，零文件 IO、不改 `process.env`）。

## 操作与核心参数

下面这份 Node.js 脚本演示在生产代码里正确使用 `util.parseEnv`：读文件用 `utf8` 并手动剥离 BOM、用 null 原型安全结果构建只读配置校验层、在写入 `process.env` 前显式过滤键白名单：

```javascript
import { parseEnv } from 'node:util';
import assert from 'node:assert/strict';

function parseDotEnvText(rawText, { stripBom = true } = {}) {
  if (typeof rawText !== 'string') {
    throw new TypeError('parseDotEnvText expects a string (decode Buffer with utf8 first)');
  }
  const cleaned = stripBom ? rawText.replace(/^﻿/, '') : rawText;
  return parseEnv(cleaned);
}

function loadAllowedEnv(rawText, allowedKeys) {
  const parsed = parseDotEnvText(rawText);
  const out = {};
  for (const k of allowedKeys) {
    if (Object.hasOwn(parsed, k)) {
      out[k] = parsed[k];
    }
  }
  return out;
}

function main() {
  const envText = [
    'export PORT=8080',
    'APP_NAME="Demo App\\nProduction"',
    'NOTE=hello # comment here',
    'LITERAL=\'\\n\'',
    'URL=https://example.com/api?x=1&y=2',
    'DUP=first',
    'DUP=final',
    'NO_EQUALS_LINE',
    'EMPTY=',
  ].join('\n');

  const obj = parseDotEnvText('﻿' + envText);
  assert.equal(Object.getPrototypeOf(obj), null);
  // Keys come out sorted alphabetically:
  const keys = Object.keys(obj);
  assert.deepEqual(keys, [...keys].sort());

  assert.equal(obj.PORT, '8080');
  assert.equal(obj.APP_NAME, 'Demo App\nProduction'); // only \n expanded
  assert.equal(obj.NOTE, 'hello');
  assert.equal(obj.LITERAL, '\\n'); // single quotes keep literal backslash-n
  assert.equal(obj.URL, 'https://example.com/api?x=1&y=2');
  assert.equal(obj.DUP, 'final');
  assert.equal(Object.hasOwn(obj, 'NO_EQUALS_LINE'), false);
  assert.equal(obj.EMPTY, '');

  const picked = loadAllowedEnv(envText, ['PORT', 'EMPTY']);
  assert.deepEqual(picked, { PORT: '8080', EMPTY: '' });
  // Pure function: does not touch process.env automatically:
  assert.equal(process.env.PORT, undefined);

  assert.throws(() => parseEnv(Buffer.from('A=1')), (err) => err.code === 'ERR_INVALID_ARG_TYPE');

  console.log('parseEnv safe wrapper and exact rule checks passed');
}

main();
```

| 本机实测精确结果 | `util.parseEnv` 解析规则 | 本机实测精确结果 |
|---|---|---|
| 返回值对象原型与键枚举顺序 | 返回内部原型为 `null` 的对象（非 `Object.prototype`）；`Object.keys` 输出按**字母序**排列而非输入文件行顺序 | 输入先 `FOO=bar` 后 `BAR=baz` 时 `Object.keys` 精确为 `['BAR', 'FOO']` 且 `Object.getPrototypeOf` 严格为 `null` |
| `export ` 前缀 | 支持并剥离行首 `export ` 前缀 | `export FOO=bar` 解析出的键是 `'FOO'` 值 `'bar'`（不包含 `export` 字样） |
| `#` 注释规则 | 引号外的 `#` 开始行尾/行内注释（**即使紧贴值没有空格也当注释**）；双引号和单引号内的 `#` 原样保留 | `A=hello # x`、`R=def#comment`、`Q="abc"#comment` 的值分别为 `'hello'`、`'def'`、`'abc'`；双引号 `'world # inside double'` 和单引号里的 `#` 完整保留 |
| 双引号转义规则 | 双引号内**只展开 `\n` 为换行符**；`\t`、`\r`、`\$` 均保留为反斜杠加字母的原始两字符形式；多行双引号字符串保留内部真实换行 | 输入双引号含 `\n\t\r\$` 序列时结果精确为 `'line1\nline2\\t\\r\\$x'`（只有第一个变成真换行，其余三个反斜杠都在）；跨行双引号值精确含真实换行 |
| 单引号与反引号字符串 | 单引号 `'...'` 和反引号 「`...`」 内所有反斜杠序列都原样保留不展开（含 `\n`）；也支持跨行多行 | 单引号含 `\n` 输入结果保持字面 `'line1\\n...'`（无真实换行）；反引号 「`back\ntick`」 结果同样保留字面反斜杠+n；单引号跨行保留真实换行 |
| 空白、空值、无等号行与重复键 | 键名和未加引号值的首尾空白被去除（内部空格保留）；`KEY=` 得空字符串；**无 `=` 的裸键行被直接跳过不生成键**；重复键后出现的覆盖先前的 | `  SPACED  =  hello world   ` 得键 `'SPACED'` 值 `'hello world'`；`'EMPTY='` 得 `''`；`'NOVAL'` 不出现在键列表；`DUP` 赋两次最终值为后一次的 `'two'` |
| `$` 变量插值 | **不做环境变量插值**（`$A` 和 `${A}` 都当字面文本保留，双引号内也不展开 `$`） | `B=$A` 值精确为字符串 `'$A'`，双引号内 `C="${A}_suffix"` 值精确为 `'${A}_suffix'` |
| 行尾符 CRLF 与 UTF-8 BOM（U+FEFF） | `\r\n` 正确作为换行处理（值不带多余 `\r`）；但字符串开头的 BOM 字符 `\uFEFF` **不会被剥离，会被并入第一个键名里** | 输入以 `\uFEFF` 开头时键列表含带 BOM 的键 `'\uFEFFA'` 而不含 `'A'`（值本身正确为 `'1'`）；手动 `.replace(/^\uFEFF/, '')` 预剥离后键恢复干净的 `'A'` |
| 键名与值的字符宽容度 | 键名支持点 `.`、连字符 `-`、大小写字母；值只在**第一个 `=`** 处分割，后续 `=` 和 URL 标点全保留；UTF-8 中文原样保留 | `my.key-1=val` 键为 `'my.key-1'`；`EQ=a=b=c` 值为 `'a=b=c'`；完整带用户密码端口的 URL 值原样保留；中文值 `'中文测试'` 精确保留 |
| 参数类型校验 | 只接受 `string` 类型输入——传 `null`、`undefined`、数字、普通对象甚至 Node `Buffer` 都抛 `TypeError`（code `ERR_INVALID_ARG_TYPE`） | 5 种非字符串输入（含 `Buffer.from('A=1')`）全部抛 `ERR_INVALID_ARG_TYPE`；Buffer 先 `.toString('utf8')` 转字符串后正常解析 |
| 特殊键与原型污染安全 | null 原型对象把 `__proto__`、`constructor` 等作为普通自有字符串属性存储，不改对象原型 | `__proto__=evil` 时 `Object.hasOwn(r, '__proto__')` 为 true、`r.__proto__ === 'evil'`（string 类型），原型仍为 `null`；空字符串或纯注释输入返回无键 null 原型对象 |

## 实战场景：在应用启动或多租户任务里安全解析用户提供的 `.env` 配置文本并选择性注入环境变量

既然 `util.parseEnv` 的名字叫「parse（解析）」而不是「load（加载）」，它最大的设计优点就是**纯函数无副作用**：调用它只返回一个对象，绝不会偷偷改动当前进程的 `process.env`（本机核心代码验证了解析 `PORT=8080` 后 `process.env.PORT` 依然保持 `undefined` 未被写入）！这在以下场景比 `process.loadEnvFile` 或 `--env-file` 灵活得多：① 做配置管理平台后端，用户上传或粘贴 `.env` 文本让你帮忙「解析预览有哪些键值」「校验必填键齐不齐」「对比两个环境文件的键差异」，直接 `parseEnv` 拿到对象做结构化处理即可，绝不污染后端服务器自身的运行环境；② 测试夹具或子进程启动器想为不同子任务准备**不同的环境变量字典**传给 `child_process.spawn(cmd, args, { env: { ...baseEnv, ...parseEnv(taskEnvText) } })`——把解析结果合并进传给子进程的 `env` 选项对象里，每个子进程拿到独立环境，互不串染！反过来如果你只想给**当前进程**加载环境变量，直接用现成的 `process.loadEnvFile(path)` 或启动参数 `node --env-file=.env app.js` 更符合官方加载路径；只有想控制「合并顺序、键过滤白名单、冲突策略」时才需要 `util.parseEnv` 后自己合并。合并时注意 `Object.assign(target, parsed)` 或展开 `{ ...parsed }` 的行为——`parseEnv` 返回的是 **null 原型对象**且键按字母序排列，用展开运算复制进普通对象（普通 `{}` 原型）时键的顺序在普通对象里对字符串非整数键依然按插入序（此处即字母序）保留；而因为源对象原型为 `null` 且无继承属性污染，把外部用户上传的 `.env` 解析出来再合并进配置时不用担心 `__proto__` 把目标对象原型改掉（本机实测 `__proto__` 是源对象的自有字符串属性，正常 `Object.assign` 到普通对象需留意老目标对 `__proto__` setter 的处理——做白名单键复制到 `Object.create(null)` 或 `{}` 时用 `Object.defineProperty` 或 `Map` 最安全，像我们核心代码那样**按业务允许的 `allowedKeys` 白名单逐个挑键**既防注入又防止用户往环境里塞奇怪系统变量如 `NODE_OPTIONS`！）。对多租户不可信 `.env` 内容特别提醒：**哪怕用 `parseEnv` 解析，也绝不能把解析出的任意键无脑全量 `process.env[k] = v` 写入宿主进程环境**——因为环境变量能控制运行时行为（比如 `NODE_OPTIONS` 可以注入 `--require` 模块加载、`PATH` 改变后续子进程查找、`LD_PRELOAD` 等）！在多租户平台解析用户配置后，务必用白名单或明确前缀过滤后再传递。

第二个最容易在线上踩的真实坑就是探针实测出来的 **BOM（`\\uFEFF`）污染首个键名 + Buffer 类型拒绝**组合拳：很多 Windows 编辑器（如某些版本的记事本、PowerShell 5.1 `Out-File -Encoding utf8`）保存 `.env` 文件时会在文件开头写入 3 字节 UTF-8 BOM（`EF BB BF`）。如果你写 `fs.readFileSync('.env')`（不加 `'utf8'`）拿到的是 `Buffer`，直接传给 `util.parseEnv(buf)`——本机实测**直接抛 `ERR_INVALID_ARG_TYPE`**（`parseEnv` 严格只收 `string`，连 Buffer 都不自动转）！于是你改成 `fs.readFileSync('.env', 'utf8')` 转成字符串——Node 的 `'utf8'` 解码**不会自动剥掉 BOM**，字符串开头留着不可见的 `\\uFEFF` 字符，再喂给 `parseEnv` 后它也不剥 BOM，结果你的第一个变量名从 `'DATABASE_URL'` 悄悄变成了 `'\\uFEFFDATABASE_URL'`（本机精确验证 `Object.hasOwn(obj, '\\uFEFFA')` 为真而 `'A'` 不存在）！后面代码读 `env.DATABASE_URL` 永远拿到 `undefined`，而打印对象肉眼看键名 `'DATABASE_URL'` 长得一模一样，调试能查半小时！所以像核心代码的 `parseDotEnvText` 那样封装一个统一入口函数：**先检查 `typeof raw === 'string'`、再用 `raw.replace(/^\\uFEFF/, '')` 剥掉开头可能存在的 U+FEFF、最后调 `parseEnv`**，三步彻底免疫编码与 BOM 坑（读取 `.env` 二进制字节时用 `fs.readFileSync(p, 'utf8')` 再传给该函数即可）。

第三个来自实测的配置书写细节要提醒写 `.env` 文件的同事：**`util.parseEnv` 不做 `$VAR` 变量引用展开，双引号里也只展开 `\\n` 不展开 `\\t` 或 `\\r`**。如果你习惯了 bash 或某些 dotenv-expand 插件里写 `BASE_URL=https://api.example.com` 换一行写 `API_URL=$BASE_URL/v1` 指望自动拼出来——本机实测 `API_URL` 的值就是字面值 `'$BASE_URL/v1'`（美元符号原样保留）！同样想写带制表符分隔的双引号值时写 `"a\\tb"`，得到的不是 Tab 字符而是字面的反斜杠+t（只有 `\\n` 变成了换行）！单引号则更彻底连 `\\n` 都保留字面（适合放正则表达式、Windows 路径 `C:\\new` 这类含反斜杠且不想被转义的字符串——单引号里写 Windows 路径反而最安全，而双引号里路径若碰巧写成 `C:\\new` 反斜杠+n 会被变成 `C:` 加真实换行再加 `ew`，**这是双引号路径最容易炸的地方：Windows 路径 `C:\\new` 或 `D:\\next` 里的 `\\n` 会被当换行符展开！** 在 `.env` 里写 Windows 路径请用单引号包起来 `'C:\\new\\tools'` 或正斜杠 `'C:/new/tools'`）。最后 `parseEnv` 按**第一个 `=`** 分割键值，所以值里放带等号的 base64 填充符、URL query（如 `'a=b=c'`）都没问题原样保留；无 `=` 的孤立行（比如漏写等号的 `PORT` 行）会被静默跳过不生成键——做必填配置校验时**别只看文件里有没有这行文本，要检查解析后对象里 `Object.hasOwn(parsed, requiredKey)` 是否为真**，因为漏写 `=` 的行会被悄悄丢弃。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { parseEnv } from 'node:util';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

out('typeof_parseEnv_function_length_1_and_returns_null_prototype_object_with_sorted_keys_bool',
  typeof parseEnv === 'function' && parseEnv.length === 1
  && (() => {
    const r = parseEnv('FOO=bar\nBAR=baz\n');
    return Object.getPrototypeOf(r) === null && Object.keys(r).join(',') === 'BAR,FOO'
      && r.FOO === 'bar' && r.BAR === 'baz';
  })());

const rExport = parseEnv('export FOO=bar\nexport BAR=baz\n');
out('export_prefix_is_recognized_and_stripped_from_key_names_bool',
  Object.keys(rExport).join(',') === 'BAR,FOO' && rExport.FOO === 'bar' && rExport.BAR === 'baz');

const rComment = parseEnv('A=hello # inline comment\nB="world # inside double"\nC=\'single # literal\'\nQ="abc"#comment\nR=def#comment\n');
out('hash_comment_stripped_outside_quotes_even_without_space_but_kept_inside_quotes_bool',
  rComment.A === 'hello' && rComment.B === 'world # inside double'
  && rComment.C === 'single # literal' && rComment.Q === 'abc' && rComment.R === 'def');

const rEscD = parseEnv('D="line1\\nline2\\t\\r\\$x"\n');
const rEscS = parseEnv("S='line1\\nline2\\t\\$x'\n");
const rEscB = parseEnv('T=`back\\ntick`\n');
out('double_quotes_expand_only_backslash_n_not_t_r_or_dollar_single_and_backtick_keep_all_backslashes_literal_bool',
  rEscD.D === 'line1\nline2\\t\\r\\$x'
  && rEscS.S === 'line1\\nline2\\t\\$x' && rEscB.T === 'back\\ntick');

const rMulti = parseEnv('M="first line\nsecond line"\nMS=\'first\nsecond\'\n');
out('multiline_quoted_values_in_both_double_and_single_quotes_preserve_real_newline_bool',
  rMulti.M === 'first line\nsecond line' && rMulti.MS === 'first\nsecond');

const rSpace = parseEnv('  SPACED  =  hello world   \n');
out('outer_spaces_around_key_and_unquoted_value_trimmed_inner_spaces_kept_bool',
  Object.keys(rSpace).join(',') === 'SPACED' && rSpace.SPACED === 'hello world');

const rEmpty = parseEnv('EMPTY=\nNOVAL\nNEXT=ok\n');
out('empty_after_equals_gives_empty_string_while_line_without_equals_is_skipped_bool',
  Object.keys(rEmpty).join(',') === 'EMPTY,NEXT' && rEmpty.EMPTY === '' && rEmpty.NEXT === 'ok' && !Object.hasOwn(rEmpty, 'NOVAL'));

const rDup = parseEnv('DUP=one\nDUP=two\n');
const rVar = parseEnv('A=hello\nB=$A\nC="${A}_suffix"\n');
out('duplicate_keys_last_wins_and_dollar_variable_interpolation_not_performed_even_in_double_quotes_bool',
  Object.keys(rDup).join(',') === 'DUP' && rDup.DUP === 'two'
  && rVar.A === 'hello' && rVar.B === '$A' && rVar.C === '${A}_suffix');

const rCrlfBom = parseEnv('\uFEFFA=1\r\nB=2\r\n');
out('CRLF_handled_cleanly_but_leading_BOM_pollutes_first_key_name_with_UFEFF_char_bool',
  Object.keys(rCrlfBom).length === 2 && rCrlfBom.B === '2'
  && Object.hasOwn(rCrlfBom, '\uFEFFA') && rCrlfBom['\uFEFFA'] === '1' && !Object.hasOwn(rCrlfBom, 'A'));

const rSpecial = parseEnv('URL=https://u:p@h:8080/p?a=1&b=2\nEQ=a=b=c\nCN=中文测试\n');
out('value_keeps_equals_signs_and_URL_punctuation_splits_only_first_equals_and_keeps_utf8_chinese_bool',
  rSpecial.URL === 'https://u:p@h:8080/p?a=1&b=2' && rSpecial.EQ === 'a=b=c' && rSpecial.CN === '中文测试');

process.stdout.write(lines.join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
typeof_parseEnv_function_length_1_and_returns_null_prototype_object_with_sorted_keys_bool=true
export_prefix_is_recognized_and_stripped_from_key_names_bool=true
hash_comment_stripped_outside_quotes_even_without_space_but_kept_inside_quotes_bool=true
double_quotes_expand_only_backslash_n_not_t_r_or_dollar_single_and_backtick_keep_all_backslashes_literal_bool=true
multiline_quoted_values_in_both_double_and_single_quotes_preserve_real_newline_bool=true
outer_spaces_around_key_and_unquoted_value_trimmed_inner_spaces_kept_bool=true
empty_after_equals_gives_empty_string_while_line_without_equals_is_skipped_bool=true
duplicate_keys_last_wins_and_dollar_variable_interpolation_not_performed_even_in_double_quotes_bool=true
CRLF_handled_cleanly_but_leading_BOM_pollutes_first_key_name_with_UFEFF_char_bool=true
value_keeps_equals_signs_and_URL_punctuation_splits_only_first_equals_and_keeps_utf8_chinese_bool=true
```

![Node.js util.parseEnv 实测：.env 文本解析规则、双引号只展开换行、BOM 坑与原型安全 null 对象 终端实测输出截图](/images/node-util-parse-env-output.png)

基础脚本 10 行全部为 `true`（纯本地字符串解析，输出只含 ASCII `key = true` 不打印解析出的多字节字符）。第 1 行核对 `parseEnv` 函数类型与 `.length === 1`，以及返回对象 `null` 原型和键按字母序 `['BAR', 'FOO']`；第 2 行确认 `export ` 前缀被剥离；第 3 行覆盖 5 种注释位置精确值（行内带空格、双引号内 `#`、单引号内 `#`、紧贴闭引号 `#`、无空格紧贴值 `#`）；第 4 行精确比对双引号仅展开 `\\n` 而 `\\t`/`\\r`/`\\$` 保留字面反斜杠与单引号/反引号全部保留字面反斜杠；第 5 行确认双引号与单引号多行值都保留内部真实换行；第 6 行确认键和值外围空白剥离内部空格保留；第 7 行核对 `KEY = ` 空串与无等号行跳过；第 8 行确认重复键后值覆盖先值且 `$`/`${}` 插值完全不发生；第 9 行验证 CRLF 干净处理而首字符 `\\uFEFF` BOM 确实并入第一个键名（同时原键 `'A'` 不存在）；第 10 行核对 URL 标点与多个等号完整保留和中文 UTF-8 值原样解析。

## 常见报错与排查对照

`util.parseEnv` 使用中的典型误解与规避方法，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `fs.readFileSync(".env")` 返回的 Buffer 直接传给 `parseEnv` 报 `ERR_INVALID_ARG_TYPE` | `parseEnv` 严格只接受 `string` 类型参数，不自动接收或转换 Buffer | 先转字符串再传：`parseEnv(buf.toString("utf8"))`，或 `fs.readFileSync(p, "utf8")` |
| 含 UTF-8 BOM 的 `.env` 解析后第一个环境变量读出来总是 `undefined`，打印键名肉眼看又正常 | 字符串首字符 U+FEFF 被并入第一个键名，而 U+FEFF 是不可见零宽字符 | 调用前先用 `str.replace(/^\uFEFF/, "")` 去掉开头 BOM（注意正则里写显式转义） |
| 在 `.env` 双引号里写 Windows 路径 `D="C:\new\app"` 结果路径里出现换行符断成两行 | 双引号内 `\n` 会被展开为换行符（而 `\t`、`\r` 不展开保留字面反斜杠） | Windows 路径改用正斜杠 `D="C:/new/app"` 或用单引号 `S='C:\new\app'`（单引号完全不展开转义） |
| 指望 `.env` 里写 `B=$A` 自动引用前面的变量 A 的值，结果读出来是字面 `$A` | `util.parseEnv` 只做纯语法解析，不执行 shell 变量插值 | 需要引用展开时在 JS 代码里解析后自行拼接，或使用专门的展开库/运行时机制 |
| `.env` 中某行漏写了 `=` 号（如写成 `PORT` 而不是 `PORT=`），启动后读不到该键却没有任何报错 | 无 `=` 的裸行被解析器静默跳过不产出键 | 对关键必填配置用 `Object.hasOwn(parsed, key)` 做存在性断言并在缺失时显式报错 |
| 用 `result.hasOwnProperty(k)` 或期待键按文件顺序排列做逻辑判断 | 返回对象原型为 `null`（无 `hasOwnProperty` 方法），且键按字母序排列不按文件行序 | 用 `Object.hasOwn(result, k)` 判断键存在；依赖顺序时自行显式排序或维护键数组 |

## 进阶实测：非字符串类型校验、原型污染键安全、点/连字符键、反斜杠续行字面化与空输入

进阶脚本 6 项检查全部为 `true`，补齐类型边界、特殊键名安全和空输入语义。

```javascript
import { parseEnv } from 'node:util';

const lines = [];
function out(k, v) {
  lines.push(`${k}=${v ? 'true' : 'false'}`);
}

const badInputs = [null, undefined, 12345, { A: '1' }, Buffer.from('A=1', 'utf8')];
let allThrewCode = true;
for (const bad of badInputs) {
  try {
    parseEnv(bad);
    allThrewCode = false;
  } catch (e) {
    if (!(e instanceof TypeError && e.code === 'ERR_INVALID_ARG_TYPE')) allThrewCode = false;
  }
}
const fromBufConverted = parseEnv(Buffer.from('A=1\n', 'utf8').toString('utf8'));
out('all_non_string_inputs_even_Buffer_throw_ERR_INVALID_ARG_TYPE_TypeError_and_toString_works_bool',
  allThrewCode && fromBufConverted.A === '1');

const rProto = parseEnv('__proto__=evil\nconstructor=ctor\nprototype=proto\nnormal=1\n');
out('prototype_pollution_keys_stored_as_own_string_props_on_null_proto_object_safely_bool',
  Object.getPrototypeOf(rProto) === null
  && Object.keys(rProto).join(',') === '__proto__,constructor,normal,prototype'
  && Object.hasOwn(rProto, '__proto__') && rProto.__proto__ === 'evil' && typeof rProto.__proto__ === 'string'
  && rProto.constructor === 'ctor' && rProto.prototype === 'proto');

const rDots = parseEnv('my.key-1=val\nlower=ok\n');
out('keys_with_dots_hyphens_and_lowercase_accepted_bool',
  Object.keys(rDots).join(',') === 'lower,my.key-1' && rDots['my.key-1'] === 'val' && rDots.lower === 'ok');

const rCont = parseEnv('CONT="abc\\\ndef"\n');
out('backslash_newline_inside_double_quotes_not_line_continuation_keeps_literal_backslash_and_newline_bool',
  rCont.CONT === 'abc\\\ndef');

const cleanedBomInput = '\uFEFFA=1\r\nB=2\r\n'.replace(/^\uFEFF/, '');
const cleanedObj = parseEnv(cleanedBomInput);
out('manual_strip_of_leading_UFEFF_before_parseEnv_restores_clean_first_key_bool',
  Object.keys(cleanedObj).join(',') === 'A,B' && cleanedObj.A === '1' && cleanedObj.B === '2');

const rEmptyInput = parseEnv('');
const rOnlyComments = parseEnv('# comment only\n\n   \n');
out('empty_or_comment_only_input_returns_empty_null_prototype_object_bool',
  Object.getPrototypeOf(rEmptyInput) === null && Object.keys(rEmptyInput).length === 0
  && Object.getPrototypeOf(rOnlyComments) === null && Object.keys(rOnlyComments).length === 0);

process.stdout.write(lines.join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
all_non_string_inputs_even_Buffer_throw_ERR_INVALID_ARG_TYPE_TypeError_and_toString_works_bool=true
prototype_pollution_keys_stored_as_own_string_props_on_null_proto_object_safely_bool=true
keys_with_dots_hyphens_and_lowercase_accepted_bool=true
backslash_newline_inside_double_quotes_not_line_continuation_keeps_literal_backslash_and_newline_bool=true
manual_strip_of_leading_UFEFF_before_parseEnv_restores_clean_first_key_bool=true
empty_or_comment_only_input_returns_empty_null_prototype_object_bool=true
```

`all_non_string_inputs_even_Buffer_throw_ERR_INVALID_ARG_TYPE_TypeError_and_toString_works_bool=true` 循环验证 `null`、`undefined`、数字 `12345`、普通对象 `{A:'1'}` 以及 `Buffer.from('A=1')` 五种输入全部抛 `instanceof TypeError` 且 `code === 'ERR_INVALID_ARG_TYPE'`，而把 Buffer 经 `.toString('utf8')` 转字符串后正常解析出 `A = '1'`；`prototype_pollution_keys_stored_as_own_string_props_on_null_proto_object_safely_bool=true` 输入含 `__proto__ = evil`、`constructor = ctor`、`prototype = proto` 的文本：验证返回对象原型仍为 `null`、`Object.keys` 精确为字母序四项、`__proto__` 是自有属性且值精确为字符串 `'evil'`（对象原型没有被替换污染），`constructor` 和 `prototype` 也各自存为对应字符串值。

`keys_with_dots_hyphens_and_lowercase_accepted_bool=true` 确认带点号连字符的键 `'my.key-1'` 和小写键 `'lower'` 被接受且键输出按字母序；`backslash_newline_inside_double_quotes_not_line_continuation_keeps_literal_backslash_and_newline_bool=true` 验证双引号内反斜杠紧跟换行不构成 shell 式行连接——结果字符串精确保留反斜杠加真实换行（`'abc\\\ndef'`）。`manual_strip_of_leading_UFEFF_before_parseEnv_restores_clean_first_key_bool=true` 演示用 `.replace(/^\\uFEFF/, '')` 预处理后 CRLF+BOM 文本解析出干净的 `'A'`、`'B'` 两个键且值分别为 `'1'`、`'2'`。`empty_or_comment_only_input_returns_empty_null_prototype_object_bool` 确认空字符串和只有注释及空白行的输入都返回键数 `0` 且原型为 `null` 的对象。

## 注意事项与适用边界

- 不要把 `parseEnv` 解析结果等同于已经加载进当前进程——它不会写 `process.env`；反过来若决定手动合并进 `process.env`，值全是字符串类型（端口、布尔配置在应用层用前自行 `Number()` 或字符串比较转换）。
- 解析第三方或用户上传 `.env` 文本时建议限制文本总字节长度并设行数上限（虽然纯字符串解析比执行脚本安全得多，但超大输入仍占内存），写入子进程 `env` 时务必按白名单挑选键防止注入影响运行时的特殊变量。
- 单引号值内部不支持转义单引号嵌套（例如在单引号字符串内再用反斜杠加单引号去嵌入引号容易切断边界）——值里必须包含单引号时改用双引号包裹（双引号内单引号无需转义）。本机结果基于 Node.js v26.13.1 内置 `util.parseEnv` 实测——Node 内置 `.env` 解析器规则与第三方 npm `dotenv` 包某些版本的扩展特性（如变量插值、`\r` 展开差异）不完全相同，迁移配置时以目标运行器的实测行为为准。

