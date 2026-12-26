---
title: Node Intl.NumberFormat 实测：德/法千分位陷阱、默认 halfExpand 与 halfEven 差异、JPY/CNY 货币小数位与
  formatToParts 拆解
slug: node-intl-numberformat-locale-rounding
summary: 实测 Intl.NumberFormat 多 locale 分隔符、舍入模式、货币默认值与部件拆解。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-19'
publishedAt: '2026-10-19'
tags:
- nodejs
- intl
- numberformat
- 国际化
- 数字格式化
---

Node v26.13.1 内置完整 ICU 支持的 `Intl.NumberFormat`，不需要任何第三方库就能按指定语言地区格式化千分位数字、货币、百分比、紧凑记数和单位，并支持 `roundingMode`、`roundingIncrement`、`formatToParts` 等现代选项。

实测下来有几点和直觉差距很大：第一，`'fr-FR'` 法语千分位分隔符不是普通空格而是 **`U+202F` 窄不换行空格**，肉眼像空格但 `.includes(' ')` 为 False；格式化后的字符串无论 `'1,234.56'` 还是 `'1.234,56'` 都**不能直接丢给 `Number()` 转回数值**（结果是 `NaN`）；第二，默认舍入模式是 `'halfExpand'` 而不是银行家舍入 `'halfEven'`（且测试小数如 `1.005` 有二进制浮点近似坑，测试舍入要用精确二进制分数如 `1.25`）；第三，货币默认小数位由币种决定（`'JPY'` 日元 0 位、`'CNY'` 2 位）；第四，`minimumIntegerDigits` 补零发生在千分位分组之前（`42` 补 4 位得到 `'0,042'` 带逗号！），`useGrouping: 'never'` 字符串写法直接抛 `RangeError`（要用布尔 `false`）。本文用显式固定 locale 逐项实测了精确输出字符串。

## 操作与核心参数

核心代码显式指定固定 locale 字符串（不依赖操作系统默认语言），对比德/美/法千分位格式、舍入模式精确边界、货币小数位默认值和 `formatToParts` 输出结构：

```javascript
function main() {
  const n = 1234567.89;
  const de = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 }).format(n);
  const us = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n);
  const fr = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 }).format(n);
  console.log('de / us:', de, '|', us);
  console.log('fr codepoints:', Array.from(fr, (c) => c.codePointAt(0)).join(','));
  console.log('Number() parse of formatted strings -> isNaN:', Number.isNaN(Number(de)), Number.isNaN(Number(us)));

  const opts = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
  console.log('default roundingMode resolved:', new Intl.NumberFormat('en-US').resolvedOptions().roundingMode);
  console.log('halfExpand on 1.25:', new Intl.NumberFormat('en-US', { ...opts, roundingMode: 'halfExpand' }).format(1.25));
  console.log('halfEven on 1.25 and 1.75:', new Intl.NumberFormat('en-US', { ...opts, roundingMode: 'halfEven' }).format(1.25), new Intl.NumberFormat('en-US', { ...opts, roundingMode: 'halfEven' }).format(1.75));

  const jpy = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'JPY' });
  const cny = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'CNY' });
  console.log('JPY default fraction digits and format:', jpy.resolvedOptions().maximumFractionDigits, jpy.format(1234.5));
  console.log('CNY default maxFractionDigits:', cny.resolvedOptions().maximumFractionDigits);

  const parts = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).formatToParts(1234.5);
  console.log('USD parts types joined:', parts.map((p) => p.type).join(','));
}

main();
```

| 实测精确行为 | 可选值或形式 | 实测精确行为 |
|---|---|---|
| locale 参数（字符串或字符串数组） | 如 `'de-DE'`、`'en-US'`、`'fr-FR'`，或回退数组 `['zh-CN', 'en-US']` | 数组形式选第一个受支持 locale（`resolvedOptions().locale` 精确为数组中第一个受支持项，如 `'zh-CN'`）；显式传 locale 时格式化结果不随本机默认地区变化 |
| 千分位与小数分隔符 | 由 locale 决定 | `'de-DE'` 为点千分逗号小数（`'1.234.567,89'`），`'en-US'` 相反（`'1,234,567.89'`），`'fr-FR'` 用 **`U+202F`** 窄不换行空格做千分位（不是 ASCII 空格） |
| 格式化字符串再用 `Number()` 解析 | 试图把格式化结果还原成数字 | 含千分位逗号或点的字符串传给 `Number()` 实测**均为 `NaN`**——格式化是单向给人看的，解析用户输入不能用 `Number(本地化格式串)` |
| `roundingMode`（默认 `'halfExpand'`） | 支持 `'halfExpand'`、`'halfEven'`、`'trunc'`、`'floor'` 等 | 默认 `'halfExpand'` 下 `1.25` 保留 1 位得 `'1.3'`；`'halfEven'` 银行家舍入下 `1.25` 得 `'1.2'`、`1.75` 得 `'1.8'`；`'trunc'` 下 `1.999` 保留 2 位得 `'1.99'`；`'floor'` 向下取整对负数 `-1.2` 得 `'-2'` |
| `roundingIncrement` | 按指定步长倍数舍入（如 5 或 25 配两位小数） | 步长 5（0.05 倍数）下 `1.23` 得 `'1.25'`；步长 25（0.25 倍数）下 `1.13` 得 `'1.25'`（同时显式给 `minimumFractionDigits: 2, maximumFractionDigits: 2`） |
| `minimumIntegerDigits` 与 `useGrouping` | 整数位最少位数补齐与千分位开关 | 补零先于分组：设 4 位整数位时 `42` 得到 `'0,042'`（含逗号），加 `useGrouping: false` 才得到无逗号 `'0042'`；`useGrouping` 默认 resolved 值为 `'auto'`，传布尔 `true` resolved 为 `'always'`，传字符串 `'never'` 抛 `RangeError` |
| 百分比 `style: 'percent'` | 按比例乘 100 后加百分号 | 默认 `minimumFractionDigits` 和 `maximumFractionDigits` 都是 **0**（`0.256` 格式化为 `'26%'`）；显式给 `maximumFractionDigits: 1` 得到 `'25.6%'` |
| 货币 `style: 'currency'` | 需给 `currency`（如 `'JPY'`、`'CNY'`、`'USD'`）及可选 `currencyDisplay` | 默认小数位随币种 ISO 规则：`JPY` 默认 min/max 小数位为 **0**（`1234.5` 四舍五入成无小数金额），`CNY` 默认最大 2 位；`currencyDisplay: 'code'` 用 ISO 代码作前缀（与数字间有空格分隔符，别硬编码普通空格做整串相等），`'narrowSymbol'` USD 得 `'$12.00'` |
| 记数法 `notation`、有效数字与单位 | `'compact'`、`'scientific'`、`'engineering'`、`maximumSignificantDigits`、`style: 'unit'` | 紧凑记法 `'en-US'` 12345 得 `'12K'`，`'zh-CN'` 得中文万字符结尾的紧凑串；`'scientific'` 得 `'1.235E4'`，`'engineering'` 指数固定 3 的倍数得 `'12.345E3'`；`maximumSignificantDigits: 3` 下 12345 得 `'12,300'`；`unit: 'kilometer-per-hour'` 60 得 `'60 km/h'`；非法 `style: 'money'` 抛 `RangeError` |
| 数字系统、`signDisplay` 与 `supportedLocalesOf` | Unicode 扩展 `u-nu-arab`、`'ar-EG'`、`signDisplay`、静态方法 | 数字系统可切换为阿拉伯-印度数字（codepoints 0x661 起）；`signDisplay: 'always'` 正数加 `+`，`'never'` 连负数负号都隐藏（如 `-5` 变 `'5'`）；`supportedLocalesOf(['de-DE', 'zz-ZZ'])` 过滤掉结构合法但未支持的 locale 返回支持的子集，而结构非法 tag 会抛 `RangeError` |
| `.formatToParts(num)` | 返回 `{ type, value }` 部件数组而不是拼好的字符串 | USD 格式 1234.5 精确返回 6 个部件（currency `$`、integer `1`、group `,`、integer `234`、decimal `.`、fraction `50`），可按 `type` 筛选重组（如去掉 currency 段拼回 `'1,234.50'`）而无需用正则硬删符号 |

## 实测场景：给财务报表组件做按地区展示的金额字符串，同时确保舍入规则和千分位不被悄悄改错

做国际化金额显示时，最容易出的三个线上问题：第一，直接用默认 locale（开发机 `'zh-CN'` 或 `'en-US'`，海外服务器可能是别的 locale），结果同一笔数在不同机器上打印出来的千分位不一样——所以代码里**显式传 locale 参数**才能保证跨环境一致；第二，财务对账要求的舍入规则是「四舍五入」还是「银行家舍入（四舍六入五成双）」没写死，用了默认 `'halfExpand'` 和对端 `'halfEven'` 在 `.5` 尾数上差一分钱——财务计算先定好精确十进制小数规则，格式化时显式传 `roundingMode`（测试舍入规则时选 `1.25`、`1.75` 这种二进制能精确表示的四分之一小数，别拿 `1.005` 测——`1.005` 在 IEEE754 双精度里存的是略小于 `1.005` 的近似值，测出来不是舍入模式差异而是浮点存储差异）；第三，想拿格式化出来的字符串再去加减运算，结果 `NaN`——永远保留原始数值变量用于计算，只把 `format()` 或 `formatToParts()` 的结果用于最后一步展示！下面完整基础脚本 10 项断言全部用显式 locale 比对精确字符串、码点与 `resolvedOptions()` 字段。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
function main() {
  const checks = {};

  checks['de_de_dot_thousands_comma_decimal_vs_en_us_comma_dot_and_number_parse_nan_bool'] = (
    new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 }).format(1234567.89) === '1.234.567,89'
    && new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(1234567.89) === '1,234,567.89'
    && Number.isNaN(Number('1.234.567,89')) && Number.isNaN(Number('1,234,567.89'))
  );

  const frStr = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 }).format(1234567.89);
  const NNBSP = String.fromCharCode(0x202F);
  checks['fr_fr_group_separator_is_narrow_no_break_space_u_202f_not_ascii_space_bool'] = (
    frStr === ('1' + NNBSP + '234' + NNBSP + '567,89') && !frStr.includes(' ')
  );

  checks['default_rounding_half_expand_vs_half_even_bankers_on_exact_quarters_bool'] = (
    new Intl.NumberFormat('en-US').resolvedOptions().roundingMode === 'halfExpand'
    && new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1, roundingMode: 'halfExpand' }).format(1.25) === '1.3'
    && new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1, roundingMode: 'halfEven' }).format(1.25) === '1.2'
    && new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1, roundingMode: 'halfEven' }).format(1.75) === '1.8'
  );

  checks['rounding_mode_trunc_drops_decimals_and_floor_rounds_negative_toward_minus_infinity_bool'] = (
    new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, roundingMode: 'trunc' }).format(1.999) === '1.99'
    && new Intl.NumberFormat('en-US', { maximumFractionDigits: 0, roundingMode: 'floor' }).format(-1.2) === '-2'
  );

  const pctDef = new Intl.NumberFormat('en-US', { style: 'percent' });
  checks['percent_style_scales_by_100_and_defaults_to_zero_fraction_digits_bool'] = (
    pctDef.resolvedOptions().maximumFractionDigits === 0 && pctDef.resolvedOptions().minimumFractionDigits === 0
    && pctDef.format(0.256) === '26%'
    && new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format(0.256) === '25.6%'
  );

  const jpy = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'JPY' });
  const yenSym = String.fromCharCode(0x00A5);
  checks['jpy_currency_defaults_zero_decimals_vs_cny_two_and_currency_display_code_bool'] = (
    jpy.resolvedOptions().maximumFractionDigits === 0 && jpy.resolvedOptions().minimumFractionDigits === 0
    && jpy.format(1234.5) === (yenSym + '1,235')
    && new Intl.NumberFormat('en-US', { style: 'currency', currency: 'CNY' }).resolvedOptions().maximumFractionDigits === 2
  );

  const cnyCode = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'CNY', currencyDisplay: 'code' }).format(1234.5);
  const usdCode = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', currencyDisplay: 'code' }).format(12);
  checks['currency_display_code_uses_iso_prefix_and_two_fraction_digits_for_cny_and_usd_bool'] = (
    cnyCode.startsWith('CNY') && cnyCode.endsWith('1,234.50')
    && usdCode.startsWith('USD') && usdCode.endsWith('12.00') && cnyCode !== usdCode
  );

  const czh = new Intl.NumberFormat('zh-CN', { notation: 'compact' }).format(12345);
  checks['compact_notation_en_us_12k_vs_zh_cn_1_2_wan_char_bool'] = (
    new Intl.NumberFormat('en-US', { notation: 'compact' }).format(12345) === '12K'
    && czh === ('1.2' + String.fromCharCode(0x4E07))
  );

  checks['sign_display_always_never_and_scientific_notation_exact_strings_bool'] = (
    new Intl.NumberFormat('en-US', { signDisplay: 'always' }).format(5) === '+5'
    && new Intl.NumberFormat('en-US', { signDisplay: 'never' }).format(-5) === '5'
    && new Intl.NumberFormat('en-US', { notation: 'scientific' }).format(12345) === '1.235E4'
  );

  const useGroupingNeverRangeErr = (() => {
    try { new Intl.NumberFormat('en-US', { useGrouping: 'never' }); return false; } catch (e) { return e.name === 'RangeError'; }
  })();
  checks['use_grouping_false_disables_groups_but_string_never_invalid_range_error_bool'] = (
    new Intl.NumberFormat('en-US', { useGrouping: false }).format(1234567) === '1234567'
    && new Intl.NumberFormat('en-US', { useGrouping: 'always' }).format(1234567) === '1,234,567'
    && useGroupingNeverRangeErr
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
de_de_dot_thousands_comma_decimal_vs_en_us_comma_dot_and_number_parse_nan_bool=true
fr_fr_group_separator_is_narrow_no_break_space_u_202f_not_ascii_space_bool=true
default_rounding_half_expand_vs_half_even_bankers_on_exact_quarters_bool=true
rounding_mode_trunc_drops_decimals_and_floor_rounds_negative_toward_minus_infinity_bool=true
percent_style_scales_by_100_and_defaults_to_zero_fraction_digits_bool=true
jpy_currency_defaults_zero_decimals_vs_cny_two_and_currency_display_code_bool=true
currency_display_code_uses_iso_prefix_and_two_fraction_digits_for_cny_and_usd_bool=true
compact_notation_en_us_12k_vs_zh_cn_1_2_wan_char_bool=true
sign_display_always_never_and_scientific_notation_exact_strings_bool=true
use_grouping_false_disables_groups_but_string_never_invalid_range_error_bool=true
```

![Node Intl.NumberFormat 实测：德/法千分位陷阱、默认 halfExpand 与 halfEven 差异、JPY/CNY 货币小数位与 formatToParts 拆解 终端实测输出截图](/images/node-intl-numberformat-locale-rounding-output.png)

前三条聚焦分隔符、舍入和极早出现的浮点误区：`de_de_dot_thousands_comma_decimal_vs_en_us_comma_dot_and_number_parse_nan_bool=true` 确认同一数字在 `'de-DE'` 下精确为 `'1.234.567,89'` 而在 `'en-US'` 下精确为 `'1,234,567.89'`；同时 `'1.234.567,89'` 和 `'1,234,567.89'` 两个字符串传给 JS 全局 `Number()` 转换都得到 `NaN`——千分位符号在 JS 数字字面量解析里根本不被接受！`fr_fr_group_separator_is_narrow_no_break_space_u_202f_not_ascii_space_bool=true` 实测 `'fr-FR'` 的输出字符串由 `'1'`、码点 `0x202F`（十进制 8239 的窄不换行空格）、`'234'`、`0x202F`、`'567,89'` 组成，且不含任何普通 ASCII 空格（如果代码里用普通空格 `' '` 去 split 或替换法语数字千分位会一无所获！）。`default_rounding_half_expand_vs_half_even_bankers_on_exact_quarters_bool=true` 用 `1.25` 和 `1.75` 这两个二进制精确值验证：默认 `resolvedOptions().roundingMode` 是 `'halfExpand'`，`1.25` 在默认规则下得到 `'1.3'`，而 `'halfEven'` 规则下 `1.25` 得 `'1.2'`（末位取偶数 2）、`1.75` 得 `'1.8'`（末位取偶数 8）。

第 4~7 行覆盖舍入方向、百分比和货币规则：`rounding_mode_trunc_drops_decimals_and_floor_rounds_negative_toward_minus_infinity_bool=true` 给出两个容易混淆的舍入方向：`trunc` 直接截断小数（`1.999` 保留两位得 `'1.99'` 不进位），而 `floor` 朝**负无穷方向**取整，对负数 `-1.2` 的结果是 `'-2'`（比 `-1` 更小，不是简单砍掉小数得到 `-1`——财务扣减/取整务必分清 `trunc` 和 `floor`）。`percent_style_scales_by_100_and_defaults_to_zero_fraction_digits_bool=true` 确认百分比样式自动把数值乘 100，且默认最小/最大小数位都为 0（`0.256` 直接四舍五入显示为 `'26%'` 而不是 `'25.6%'`），需要一位小数必须显式传 `maximumFractionDigits: 1`（得 `'25.6%'`）。`jpy_currency_defaults_zero_decimals_vs_cny_two_and_currency_display_code_bool=true` 通过 `resolvedOptions()` 验证币种默认小数位：`JPY` 默认 `minimumFractionDigits` 和 `maximumFractionDigits` 都是 **0**（`1234.5` 被格式化为日元符号 `¥` 加 `'1,235'`），而 `'CNY'` 默认最大小数位为 **2**——跨币种金额展示如果不显式传小数位，后端传入统一保留两位小数的数值也会被 JPY 抹成整数。`currency_display_code_uses_iso_prefix_and_two_fraction_digits_for_cny_and_usd_bool=true` 验证 `currencyDisplay: 'code'` 使用 ISO 货币代码前缀：`'CNY'` 格式结果以 `'CNY'` 开头以 `'1,234.50'` 结尾，`'USD'` 以 `'USD'` 开头以 `'12.00'` 结尾——两个字符串不同且都以标准代码标识币种（注意代码与金额之间的分隔空格可能是 NBSP，因此上面用前后缀匹配而非硬编码普通空格整串相等，跨 ICU 版本更稳）。

最后三条是紧凑记法、符号显示与千分开关的坑：`compact_notation_en_us_12k_vs_zh_cn_1_2_wan_char_bool=true` 对比 `'12345'` 的紧凑记法在 `'en-US'` 下精确为 `'12K'`，在 `'zh-CN'` 下精确为 `'1.2'` 加上中文 `'万'` 字（`U+4E07`，脚本用 `fromCharCode` 码点构造预期保持源码纯 ASCII）。`sign_display_always_never_and_scientific_notation_exact_strings_bool=true` 验证 `signDisplay` 的强弱差异：`'always'` 给正数 `5` 加上 `'+'` 得到 `'+5'`，而 `'never'` 对负数 `-5` 直接隐藏负号得到 `'5'`——**在账户余额、涨跌额等对正负敏感场景把 `signDisplay` 设成 `'never'` 会把负资产显示成正数**，风险极高！同一项也验证 `'scientific'` 记数法在 `12345` 上默认给 `'1.235E4'`（4 位有效数字四舍五入）。最后 `use_grouping_false_disables_groups_but_string_never_invalid_range_error_bool=true` 给出选项合法性边界：`useGrouping: false`（布尔值）正常关闭千分位分组得到 `'1234567'`，`'always'` 字符串正常得到 `'1,234,567'`，但凭直觉写字符串 `'never'` 会同步抛出 **`RangeError`**（`useGrouping` 的字符串合法枚举不含 `'never'`，关闭就用布尔 `false`）。

## 常见报错与排查对照

使用 `Intl.NumberFormat` 做数字展示与格式化时最常见的六个坑如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把格式化后的 `'1,234.56'` 或 `'1.234,56'` 再传给 `Number()` 做汇总计算，结果变成 `NaN` 导致总金额全坏 | `Number()` 只认 JS 数字语法（无千分位分组符），不认本地化千分位分隔符 | 所有数学计算始终用原始数字 `number` 或十进制库，只在渲染到界面/打印的最后一刻调用 `.format()`，绝不回 parse 本地化展示串 |
| 测试半分舍入规则时写 `format(1.005)` 期望两位小数得 `'1.01'`，结果得到 `'1.00'` 以为 `roundingMode` 失灵 | `1.005` 在 IEEE 754 二进制双精度中实际存储值略小于 1.005（约为 1.00499999999999989），舍入前已经略小于半界 | 单测舍入模式请选二进制精确分数（如 `1.25`、`1.75` 配 1 位小数），或直接使用精确十进制运算库完成舍入后再格式化 |
| 用字符串匹配去掉法语或德语格式化结果里的「空格」或「点」，结果点全被去掉把千分位删掉或法语空格删不掉 | 法语千分位是 `U+202F` 窄不换行空格不是普通空格；德语的点是千分位不是小数点 | 展示给用户后不要反向清洗字符串做数值；确需程序处理数字请直接用原始数值或 `formatToParts` 按部件 `type` 精确提取 integer/fraction 部件 |
| 用 `minimumIntegerDigits: 4` 给编号补前导零（如 `42` 补成 `0042`），结果打印出来变成 `'0,042'` 多了个逗号 | 补零在千分位分组之前生效，补到 4 位后照常触发千分位逗号 | 生成编号/编码类定长字符串时同时传 `useGrouping: false`（得到 `'0042'`），或直接用 `String(n).padStart(4, '0')` 不经过千分位格式化 |
| 跨币种共用一套货币格式化配置，日元金额莫名其妙被四舍五入丢了小数或人民币多出 0 | 不同 ISO 货币的默认小数位规则不同（JPY 0 位、CNY/USD 2 位） | 读取 `nf.resolvedOptions().minimumFractionDigits` 确认默认位数；若业务统一规定展示位数请显式传 `minimumFractionDigits` 和 `maximumFractionDigits` |
| 把 `useGrouping` 写成字符串 `'never'` 期望关分组直接抛 `RangeError` | `useGrouping` 的字符串枚举不含 `'never'`（合法字符串如 `'auto'`、`'always'`），布尔开关用 `false` | 关闭分组写 `useGrouping: false`；传参前可用 `resolvedOptions().useGrouping` 查看实际生效的规范化值 |

## 进阶验证：`useGrouping` resolved 规范化、`engineering` 指数步长、补零与分组顺序、`roundingIncrement`、阿拉伯数字系统与 `formatToParts` 重组

进阶部分验证 `resolvedOptions()` 规范化细节、记数法与补零顺序、步长舍入、Unicode locale 扩展选择数字系统、locale 数组回退、`formatToParts` 六段精确结构与按类型重组、`narrowSymbol`/`unit` 字符串以及有效数字舍入和 `supportedLocalesOf` 过滤行为。所有输出均使用固定 locale 和 `fromCharCode` 码点构造非 ASCII 预期，保证跨环境确定。

```javascript
function main() {
  const checks = {};

  checks['default_use_grouping_resolved_auto_but_boolean_true_resolves_to_always_bool'] = (
    new Intl.NumberFormat('en-US').resolvedOptions().useGrouping === 'auto'
    && new Intl.NumberFormat('en-US', { useGrouping: true }).resolvedOptions().useGrouping === 'always'
    && new Intl.NumberFormat('en-US', { useGrouping: true }).format(1234567) === '1,234,567'
  );

  checks['engineering_notation_exponent_multiple_of_3_differs_from_scientific_bool'] = (
    new Intl.NumberFormat('en-US', { notation: 'engineering' }).format(12345) === '12.345E3'
    && new Intl.NumberFormat('en-US', { notation: 'scientific' }).format(12345) === '1.235E4'
  );

  checks['minimum_integer_digits_pads_before_grouping_producing_grouped_zero_prefix_bool'] = (
    new Intl.NumberFormat('en-US', { minimumIntegerDigits: 4 }).format(42) === '0,042'
    && new Intl.NumberFormat('en-US', { minimumIntegerDigits: 4, useGrouping: false }).format(42) === '0042'
  );

  checks['rounding_increment_5_and_25_snap_to_step_multiples_bool'] = (
    new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingIncrement: 5 }).format(1.23) === '1.25'
    && new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingIncrement: 25 }).format(1.13) === '1.25'
  );

  const nuFmt = new Intl.NumberFormat('en-US-u-nu-arab');
  checks['unicode_locale_extension_nu_selects_arab_numbering_system_digits_bool'] = (
    nuFmt.resolvedOptions().numberingSystem === 'arab'
    && Array.from(nuFmt.format(12), (c) => c.codePointAt(0)).join(',') === String([0x661, 0x662].join(','))
  );

  const arEgFmt = new Intl.NumberFormat('ar-EG');
  checks['locale_ar_eg_uses_arab_numbering_system_for_123_digits_bool'] = (
    arEgFmt.resolvedOptions().numberingSystem === 'arab'
    && Array.from(arEgFmt.format(123), (c) => c.codePointAt(0)).join(',') === [0x661, 0x662, 0x663].join(',')
  );

  checks['locale_fallback_array_picks_first_supported_locale_in_list_bool'] = (
    new Intl.NumberFormat(['zh-CN', 'en-US']).resolvedOptions().locale === 'zh-CN'
    && new Intl.NumberFormat(['de-DE', 'en-US']).resolvedOptions().locale === 'de-DE'
  );

  const parts = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).formatToParts(1234.5);
  const withoutCurrency = parts.filter((p) => p.type !== 'currency').map((p) => p.value).join('');
  const expectedPairs = JSON.stringify([
    ['currency', '$'], ['integer', '1'], ['group', ','], ['integer', '234'], ['decimal', '.'], ['fraction', '50'],
  ]);
  checks['format_to_parts_exposes_typed_segments_allowing_clean_reassembly_without_symbol_bool'] = (
    JSON.stringify(parts.map((p) => [p.type, p.value])) === expectedPairs
    && withoutCurrency === '1,234.50'
  );

  const narrowUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' }).format(12);
  const unitKmh = new Intl.NumberFormat('en-US', { style: 'unit', unit: 'kilometer-per-hour' }).format(60);
  checks['narrow_symbol_currency_and_unit_style_strings_exact_bool'] = (
    narrowUsd === '$12.00' && unitKmh === '60 km/h'
  );

  const sigFmt = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });
  const invalidStyleErr = (() => {
    try { new Intl.NumberFormat('en-US', { style: 'money' }); return ''; } catch (e) { return e.name; }
  })();
  const supportedLocales = (() => {
    try { return JSON.stringify(Intl.NumberFormat.supportedLocalesOf(['de-DE', 'zz-ZZ'])); } catch (e) { return 'ERR:' + e.name; }
  })();
  checks['significant_digits_rounding_and_invalid_style_range_error_and_supported_locales_bool'] = (
    sigFmt.format(12345) === '12,300' && invalidStyleErr === 'RangeError'
    && supportedLocales === JSON.stringify(['de-DE'])
  );

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_use_grouping_resolved_auto_but_boolean_true_resolves_to_always_bool=true
engineering_notation_exponent_multiple_of_3_differs_from_scientific_bool=true
minimum_integer_digits_pads_before_grouping_producing_grouped_zero_prefix_bool=true
rounding_increment_5_and_25_snap_to_step_multiples_bool=true
unicode_locale_extension_nu_selects_arab_numbering_system_digits_bool=true
locale_ar_eg_uses_arab_numbering_system_for_123_digits_bool=true
locale_fallback_array_picks_first_supported_locale_in_list_bool=true
format_to_parts_exposes_typed_segments_allowing_clean_reassembly_without_symbol_bool=true
narrow_symbol_currency_and_unit_style_strings_exact_bool=true
significant_digits_rounding_and_invalid_style_range_error_and_supported_locales_bool=true
```

前三条解析规范化值、记数法与补零顺序：`default_use_grouping_resolved_auto_but_boolean_true_resolves_to_always_bool=true` 对比 `resolvedOptions().useGrouping` 在两个写法下的真实返回值——不传参默认 resolved 是字符串 `'auto'`，显式传布尔 `true` 则规范化为字符串 `'always'`，格式化 `1234567` 输出 `'1,234,567'`。`engineering_notation_exponent_multiple_of_3_differs_from_scientific_bool=true` 把两种科学记数法变体的结构差异摆明：同一 `12345` 在 `'scientific'` 下指数不限制是 3 的倍数所以是 `'1.235E4'`，在 `'engineering'` 下指数强制为 3 的倍数（`10^3 = 1000`）所以变成 `'12.345E3'`（尾数部分升到两位整数位）——工程计数习惯按 10³ 台阶缩放时选 engineering 正合适。`minimum_integer_digits_pads_before_grouping_producing_grouped_zero_prefix_bool`（对应键 `minimum_integer_digits_pads_before_grouping_producing_grouped_zero_prefix_bool=true`）用两组对照验证补零与分组先后顺序：`minimumIntegerDigits: 4` 默认保留千分位时 `42` 输出 `'0,042'`（先把 `'42'` 左补两个零成 `'0042'`，再对四位数字 `'0042'` 在倒数第三位前插入分组逗号得到 `'0,042'`！），而加上 `useGrouping: false` 关掉千分位后才得到纯补零串 `'0042'`。

第 4~7 条是步长舍入、数字系统与 locale 数组回退：`rounding_increment_5_and_25_snap_to_step_multiples_bool=true` 验证按步长倍数舍入的行为——设 `minimumFractionDigits` 与 `maximumFractionDigits` 均为 2 时，`roundingIncrement: 5`（表示以 0.05 为最小步进单位）把 `1.23` 吸附到最近倍数得到 `'1.25'`，`roundingIncrement: 25`（以 0.25 为步进）把 `1.13` 吸附到 1.25 步位（`1.13` 离 `1.25` 距离 0.12 比离 `1.00` 距离 0.13 更近）得到 `'1.25'`。`unicode_locale_extension_nu_selects_arab_numbering_system_digits_bool` 和 `locale_ar_eg_uses_arab_numbering_system_for_123_digits_bool=true` 用两种途径切换到阿拉伯-印度数字系统：在 `'en-US'` 后附加 Unicode 区域扩展 `'en-US-u-nu-arab'` 或直接指定 `'ar-EG'` 地区 locale，`resolvedOptions().numberingSystem` 都变成 `'arab'`，`format` 输出的数字字符码点精确是 `0x661` 起的阿拉伯-印度数字（`12` 的码点为 1633、1634，`123` 为 1633、1634、1635）——做阿拉伯地区报表或日期时间数字本地化时直接可用，无需手写数字字符映射表。`locale_fallback_array_picks_first_supported_locale_in_list_bool=true` 确认构造函数第一个参数接受 locale 字符串数组：传 `['zh-CN', 'en-US']` 时 `resolvedOptions().locale` 精确为第一个候选 `'zh-CN'`，传 `['de-DE', 'en-US']` 则为 `'de-DE'`。

最后三条展示部件级 API、窄符号/单位样式与有效数字过滤：`format_to_parts_exposes_typed_segments_allowing_clean_reassembly_without_symbol_bool`（对应键 `format_to_parts_exposes_typed_segments_allowing_clean_reassembly_without_symbol_bool=true`）验证美元 1234.5 的 `.formatToParts()` 精确产生 6 个 `{ type, value }` 段——依次是 `currency`（`'$'`）、`integer`（`'1'`）、`group`（`','`）、`integer`（`'234'`）、`decimal`（`'.'`）、`fraction`（`'50'`）。有了 `type` 标签，想自定义排版或去掉货币符号就只需 `parts.filter(p => p.type !== 'currency').map(p => p.value).join('')`，实测拼回 `'1,234.50'` 而不用写正则去匹配可能随 locale 变化的符号字符——相比字符串硬替换稳健得多。`narrow_symbol_currency_and_unit_style_strings_exact_bool=true` 给出 `currencyDisplay: 'narrowSymbol'` 下 USD 的精确输出 `'$12.00'` 和单位样式 `unit: 'kilometer-per-hour'` 在 `60` 时的精确输出 `'60 km/h'`。最后 `significant_digits_rounding_and_invalid_style_range_error_and_supported_locales_bool`（对应键 `significant_digits_rounding_and_invalid_style_range_error_and_supported_locales_bool=true`）核对三件事：`maximumSignificantDigits: 3` 把 `12345` 舍成三位有效数字后保留末尾零补齐位数并加分组，输出 `'12,300'`；非法 `style: 'money'` 抛出 `RangeError`（`e.name === 'RangeError'`）；`Intl.NumberFormat.supportedLocalesOf(['de-DE', 'zz-ZZ'])` 对结构合法但未内置支持的 `'zz-ZZ'` 做过滤而不报错，返回精确支持的列表 `['de-DE']`（注意与**结构非法**的 BCP47 tag 区分——结构不合法如三位字母区域码会抛 `RangeError`，做用户输入 locale 预检时两种错误要分别考虑）。

## 注意事项与适用边界

- 格式化字符串用于人眼阅读，不要作为数据库存储格式、接口传输格式或计算输入——跨系统传输金额请传原始十进制字符串/最小货币单位整数。
- `Intl` 输出细节（如窄不换行空格、货币窄符号、紧凑后缀拼写）绑定内置 ICU 数据版本；跨 Node 版本做精确字符串快照断言前建议显式固定 locale 并优先用 `resolvedOptions` 与部件 `type` 校验。
- `signDisplay: 'never'` 会隐藏负号，`currencyDisplay` 选择 `'symbol'` 时某些币种的货币符号在不同 locale 下形态不同（如 `$` 可能指代多种美元货币），严肃金融界面建议用 `currencyDisplay: 'code'` 明确 ISO 代码避免歧义。
- 浮点数本身有精度边界（超过 `Number.MAX_SAFE_INTEGER` 的整数在传入 `Number` 时已失真）；大整数场景可先转 `BigInt`（`Intl.NumberFormat.format` 支持直接格式化 `BigInt` 值）再格式化，减少精度丢失。

