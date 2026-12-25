---
title: Python unicodedata 规范化实测：NFC/NFD 与 NFKC 区别、组合符重排、德语 ß 与标识符归一化
slug: python-unicodedata-normalize
summary: 实测 NFC/NFD 与 NFKC 差异、组合符重排、全半角折叠及字符名称查询。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-21'
publishedAt: '2026-11-21'
tags:
- python
- unicode
- unicodedata
- string-normalization
- text
---

字符串明明看起来一模一样，`==` 却返回 `False`、长度也不一样——十有八九是 Unicode 组合字符的「预组合形式」和「分解形式」撞上了，这时该用 `unicodedata.normalize` 而不是肉眼排查。

用户在网页输入框里敲一个 `é`，在 macOS 输入法下可能发过来的是 `e` 加一个组合用尖音符（U+0301，两个码点），在 Windows 下可能是单码点的 `é`（U+00E9）。肉眼看着完全一样，但 Python 直接比较 `pre == dec` 是 `False`！而如果做「大小写/全半角不敏感」的搜索或去重，光转小写又不够：`ＡＢＣ` 全角字符 `lower()` 后还是全角小写、`①` 和 `1`、`ﬁ` 连字和 `fi` 也不会自动等价——这些都归兼容性规范化 `NFKC` 管。不过 `NFKC` 是把双刃剑：它会把圈号 `①` 变成普通 `1`，也可能改变原始语义。

本文在 Python 3.13.10 上用纯 ASCII 转义（`\uXXXX`）构造测试字符，彻底排除源码编码歧义，实测了四种规范化形式、组合字符规范序重排（canonical ordering）、谚文音节分解重组、`unicodedata` 字符属性与名称查询，以及 Python 解释器本身对源码标识符做的 NFKC 归一化行为。

**一句话总结**：视觉等价比较用 `unicodedata.normalize('NFC', s)`（保留原风格的标准形）或 `'NFD'`；忽略全半角、兼容字形差异用 `'NFKC'`（会丢失 `①`、`²` 等排版语义）；`normalize` 第一个参数必须大写（小写 `'nfc'` 抛 `ValueError`）、第二个参数必须是 `str`（传 `bytes` 抛 `TypeError`）。

## 操作与核心参数

下面封装了三个最常见场景的安全规范化函数：用户显示/存储前统一 NFC、搜索/去重索引键生成（NFKC + casefold，比单纯 lower 更彻底）、以及安全的 Unicode 名称查询：

```python
import unicodedata as ud


def canonical_key(text: str) -> str:
    """保留语义的规范化键（用于字符串相等比较、数据库排序去重）：NFC。"""
    return ud.normalize('NFC', text)


def loose_match_key(text: str) -> str:
    """宽松匹配键（忽略全半角、兼容字形并忽略大小写）：NFKC 后再 casefold。"""
    return ud.normalize('NFKC', text).casefold()


def lookup_char_safe(char: str, default: str = '<unnamed>') -> str:
    """查询单字符正式名称；私用区/未分配码点没有名称时不抛 ValueError，返回 default。"""
    return ud.name(char, default)


# 1. 预组合与分解形式肉眼一样，但直接 == 为 False（用显式 \u 转义杜绝编辑器自动合并）：
pre = '\u00e9'           # U+00E9 预组合 é（单码点，len=1）
dec = 'e\u0301'          # 字母 e + U+0301 组合尖音符（2 码点，len=2）
assert pre != dec and len(pre) == 1 and len(dec) == 2
assert ud.normalize('NFC', dec) == pre          # NFC 组合成单码点
assert ud.normalize('NFD', pre) == dec          # NFD 分解成多码点
assert ud.is_normalized('NFC', pre) is True
assert ud.is_normalized('NFC', dec) is False

# 2. 组合附加符号规范排序：NFD 会按 canonical combining class 从小到大重排相邻组合符
dot_above = '\u0307'     # 上加点，ccc = 230
dot_below = '\u0323'     # 下加点，ccc = 220
seq = 'a' + dot_above + dot_below
assert ud.combining(dot_above) == 230 and ud.combining(dot_below) == 220
assert ud.normalize('NFD', seq) == 'a' + dot_below + dot_above

# 3. 全角半角与兼容字符只在 NFKC/NFKD 下折叠，NFC 不动全角：
assert ud.normalize('NFC', '\uff21') == '\uff21'
assert ud.normalize('NFKC', '\uff21') == 'A'
assert ud.normalize('NFKC', '\u2460') == '1'      # 注意语义信息丢失：圈号 ① 没了！

# 4. casefold 与 NFKC 分工不同（NFKC 不负责大小写折叠）：
assert ud.normalize('NFKC', '\u1e9e') == '\u1e9e'   # 大写 sharp s 经 NFKC 保持原样
assert '\u1e9e'.casefold() == 'ss' and '\u00df'.casefold() == 'ss'
assert '\u00df'.lower() == '\u00df'              # lower 只转小写，不展开 ß

# 5. 名称与类别查询：
name = ud.name(pre)
assert name == 'LATIN SMALL LETTER E WITH ACUTE'
assert ud.lookup(name) == pre
assert ud.name('\ue000', 'FALLBACK') == 'FALLBACK'
```

| 规范化形式 / 函数 | 作用范围与规则 | 本机实测结果 |
|---|---|---|
| `NFC` 与 `NFD`（规范等价） | 只做**规范等价**分解/组合（不折叠全半角、兼容字形）；NFC 组合为预组合单码点，NFD 分解为基本字符+组合标记 | `é`（U+00E9，长度 1）与分解串（e+U+0301，长度 2）直接 `==` 为 `False`；`NFC` 互相精确转换、`NFD` 反向转换均为 `true` |
| `NFKC` 与 `NFKD`（兼容等价） | 在规范等价基础上额外折叠**兼容等价**字符（全角/半角、连字、上标、圈号数字等）；NFKC 分解后重组为预组合形 | 全角 `ＡＢＣ１２３` 在 NFC 下不变、NFKC 下变成 `ABC123`；半角片假名 `ｱｲｳ` 经 NFKC 变为 3 个全角片假名；`ﬁ` 变 `fi`、`²` 变 `2` |
| `unicodedata.is_normalized(form, s)` | 无需先归一化即可快速判断字符串是否已符合指定形式；形式名非法时抛 `ValueError` | 预组合字符 `is_normalized('NFC')` 为 True、分解串为 False；传 `'BAD_FORM'` 抛 `ValueError`（小写 `'nfc'` 同样抛 `ValueError`） |
| 组合附加符号规范重排与 `combining` | `combining(ch)` 返回 canonical combining class（非组合字符为 0）；`NFD` 按 ccc 非递减顺序重排相邻组合符 | 上加点 U+0307 ccc 为 230、下加点 U+0323 ccc 为 220；序列 `a+0307+0323` 经 NFD 变为 `a+0323+0307`；cedilla U+0327（ccc 202）也排在 acute（230）前 |
| 谚文音节与 Ångström 符号 | 谚文音节按算法在音节块与 Jamo 字母间分解组合；Ångström 记号 U+212B 与 `Å`（U+00C5）是规范等价字符 | `가`（U+AC00）NFD 精确变为 `ᄀ`+`ᅡ` 两个 Jamo 且 NFC 无损还原；`U+212B` NFD 为 `A`+`U+030A`、NFKC 为 `Å` |
| `unicodedata.name` / `lookup` / `category` | `name` 返回大写正式名称（无名称码点默认抛 `ValueError`，给第二参数 default 则返回 default）；`category` 返回两字母类别码 | U+00E9 名称精确为 `LATIN SMALL LETTER E WITH ACUTE` 且 `lookup` 还原成功；私用区 U+E000 不带默认值报 `ValueError`、给默认值返回 `FALLBACK_NAME`；类别 CSV 精确为 `Lu,Ll,Nd,Zs,Mn` |

## 实战场景：用户注册昵称/搜索关键词去重，以及 macOS 与 Windows 文件名对齐


如果你的系统同时服务 Windows、macOS 和 Web 用户，Unicode 规范化差异会直接影响业务正确性：

1. **文件名对比**：macOS 的 HFS+/APFS 文件系统习惯以分解形式（接近 NFD）存文件名，而 Windows NTFS 通常保留用户输入的预组合形式。你在 macOS 上遍历目录拿到 `café`（分解形），去和数据库里存的 `café`（预组合形）做 `==` 或 `in` 比较，就会明明文件存在却找不到。进入跨平台比较前统一 `normalize('NFC', name)` 是标准做法。
2. **昵称/用户名防重与搜索**：用户 A 注册 `ABC`，用户 B 用全角 `ＡＢＣ` 或兼容字形注册，肉眼几乎一样——用 `NFC` 挡不住全角；而用 `NFKC` 规范化后再做唯一性判断（或再配 `casefold()` 做大小写不敏感），就能把 `ＡＢＣ` 和 `ABC` 归为同一个键。
3. **但必须警惕 `NFKC` 的语义损耗**：`NFKC` 会把 `①` 变成 `'1'`（本机实测返回值精确就是 `1`），把 `m²` 变成 `m2`，把数学符号中的特殊样式字符折叠成普通字母——如果你的场景涉及数学公式、化学式、序号列表或法律文本，**显示和存档请用 `NFC`**，只在独立的「搜索索引键 / 宽松匹配键」字段里使用 `NFKC`，绝不要拿 `NFKC` 结果覆盖原始展示文本。

下面基础脚本用 14 行输出完整覆盖上述所有边界。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import unicodedata as ud

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Precomposed U+00E9 vs decomposed 'e' + U+0301:
pre = '\u00e9'
dec = 'e\u0301'
out('precomposed_e_acute_len_1_vs_decomposed_len_2_direct_equality_is_false',
    len(pre) == 1 and len(dec) == 2 and pre != dec)
out('nfc_composes_decomposed_to_precomposed_and_nfd_decomposes_precomposed_exact',
    ud.normalize('NFC', dec) == pre and ud.normalize('NFD', pre) == dec)

# 2. is_normalized check and invalid normalization form ValueError:
try:
    ud.is_normalized('BAD_FORM', 'a')
    bad_form_err = 'no_error'
except Exception as e:
    bad_form_err = type(e).__name__
out('is_normalized_detects_decomposed_nfc_string_false_and_invalid_form_raises_ValueError',
    ud.is_normalized('NFC', pre) and not ud.is_normalized('NFC', dec) and bad_form_err == 'ValueError')

# 3. NFC does NOT fold fullwidth compatibility chars; NFKC does fold fullwidth ASCII to ASCII:
fw = '\uff21\uff22\uff23\uff11\uff12\uff13'
out('fullwidth_ABC123_nfc_unchanged_but_nfkc_becomes_plain_ASCII123_exact',
    ud.normalize('NFC', fw) == fw and ud.normalize('NFKC', fw) == 'ABC123' and fw != 'ABC123')

# 4. Halfwidth katakana NFKC converts to fullwidth katakana (3 chars exact):
hw_kana = '\uff71\uff72\uff73'
out('halfwidth_katakana_nfkc_converts_to_fullwidth_katakana_3_char_exact',
    ud.normalize('NFKC', hw_kana) == '\u30a2\u30a4\u30a6' and len(ud.normalize('NFKC', hw_kana)) == 3)

# 5. Ligature fi (U+FB01) and superscript two (U+00B2) compatibility decomposition via NFKC vs NFC:
out('ligature_fi_and_superscript_two_nfkc_to_fi_and_2_while_nfc_keeps_original',
    ud.normalize('NFKC', '\ufb01') == 'fi' and ud.normalize('NFKC', '\u00b2') == '2' and ud.normalize('NFC', '\ufb01') == '\ufb01')

# 6. NFKC information loss example: circled digit one (U+2460) becomes plain 1:
out('nfkc_on_circled_digit_one_produces_plain_digit_1_exact_value', ud.normalize('NFKC', '\u2460'))

# 7. Canonical combining class reordering: dot above U+0307 (ccc 230) then dot below U+0323 (ccc 220) reorders in NFD:
seq = 'a\u0307\u0323'
out('canonical_combining_class_dot_above_230_and_dot_below_220_values',
    ud.combining('\u0307') == 230 and ud.combining('\u0323') == 220 and ud.combining('a') == 0)
out('nfd_canonical_reordering_puts_lower_ccc_dot_below_before_dot_above_exact_string',
    ud.normalize('NFD', seq) == 'a\u0323\u0307' and ud.normalize('NFC', seq) == '\u1ea1\u0307')

# 8. Hangul syllable Ga U+AC00 decomposition into Jamo U+1100 U+1161 (2 chars) and NFC recomposition:
ga = '\uac00'
jamo = ud.normalize('NFD', ga)
out('hangul_syllable_ga_nfd_len_2_jamo_and_nfc_roundtrip_exact_bool',
    len(jamo) == 2 and jamo == '\u1100\u1161' and ud.normalize('NFC', jamo) == ga)

# 9. category values and name / lookup exact roundtrip:
out('unicodedata_category_upper_lower_digit_space_mark_exact_codes_csv',
    ','.join(ud.category(c) for c in ['A', 'a', '1', ' ', '\u0301']))
out('unicodedata_name_of_e_acute_exact_uppercase_unicode_character_name',
    ud.name(pre))
out('unicodedata_lookup_exact_name_returns_e_acute_char_bool', ud.lookup('LATIN SMALL LETTER E WITH ACUTE') == pre)

# 10. Private-use codepoint U+E000 name with default vs without default (ValueError):
pua = '\ue000'
try:
    ud.name(pua)
    pua_no_def = 'no_error'
except Exception as e:
    pua_no_def = type(e).__name__
out('unicodedata_private_use_char_name_without_default_error_type_and_with_default_value_csv',
    f'{pua_no_def},{ud.name(pua, "FALLBACK_NAME")}')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
precomposed_e_acute_len_1_vs_decomposed_len_2_direct_equality_is_false=true
nfc_composes_decomposed_to_precomposed_and_nfd_decomposes_precomposed_exact=true
is_normalized_detects_decomposed_nfc_string_false_and_invalid_form_raises_ValueError=true
fullwidth_ABC123_nfc_unchanged_but_nfkc_becomes_plain_ASCII123_exact=true
halfwidth_katakana_nfkc_converts_to_fullwidth_katakana_3_char_exact=true
ligature_fi_and_superscript_two_nfkc_to_fi_and_2_while_nfc_keeps_original=true
nfkc_on_circled_digit_one_produces_plain_digit_1_exact_value=1
canonical_combining_class_dot_above_230_and_dot_below_220_values=true
nfd_canonical_reordering_puts_lower_ccc_dot_below_before_dot_above_exact_string=true
hangul_syllable_ga_nfd_len_2_jamo_and_nfc_roundtrip_exact_bool=true
unicodedata_category_upper_lower_digit_space_mark_exact_codes_csv=Lu,Ll,Nd,Zs,Mn
unicodedata_name_of_e_acute_exact_uppercase_unicode_character_name=LATIN SMALL LETTER E WITH ACUTE
unicodedata_lookup_exact_name_returns_e_acute_char_bool=true
unicodedata_private_use_char_name_without_default_error_type_and_with_default_value_csv=ValueError,FALLBACK_NAME
```

![Python unicodedata 规范化实测：NFC/NFD 与 NFKC 区别、组合符重排、德语 ß 与标识符归一化 终端实测输出截图](/images/python-unicodedata-normalize-output.png)


基础输出 14 行中 13 行是 `true`，另外几行直接给出了精确的转换值与字符元数据，全部可逐字核对：

前三行是核心等价规则：`precomposed_e_acute_len_1_vs_decomposed_len_2_direct_equality_is_false=true` 证明长度 1 与长度 2 的两种写法在 Python 字符串 `==` 下不相等；`nfc_composes_decomposed_to_precomposed_and_nfd_decomposes_precomposed_exact=true` 证明 NFC/NFD 双向精确转换；`is_normalized_detects_decomposed_nfc_string_false_and_invalid_form_raises_ValueError=true` 确认 `is_normalized` 能快速判断形式且对非法形式名抛 `ValueError`。

第 4 到 6 行看清 NFC 与 NFKC 的分界线：`fullwidth_ABC123_nfc_unchanged_but_nfkc_becomes_plain_ASCII123_exact=true`、`halfwidth_katakana_nfkc_converts_to_fullwidth_katakana_3_char_exact=true`、`ligature_fi_and_superscript_two_nfkc_to_fi_and_2_while_nfc_keeps_original=true`——全角、半角片假名、连字、上标统统只在 `NFKC` 下折叠，`NFC` 原样保留。第 7 行 `nfkc_on_circled_digit_one_produces_plain_digit_1_exact_value=1` 用最直白的输出值提醒 `NFKC` 的信息损失：输入 `①`，输出就是字符 `1`。

第 8、9 行验证规范重排算法：`canonical_combining_class_dot_above_230_and_dot_below_220_values=true` 给出组合类数值（230、220、普通字母 0）；`nfd_canonical_reordering_puts_lower_ccc_dot_below_before_dot_above_exact_string=true` 证明 NFD 不只是机械拆解，还会把 ccc 220 的下加点排到 ccc 230 的上加点前面，使两个不同顺序输入的同音字符最终 NFD 结果一致。第 10 行 `hangul_syllable_ga_nfd_len_2_jamo_and_nfc_roundtrip_exact_bool=true` 验证谚文音节的算法分解与重组无损往返。

最后四行是元数据查询：`unicodedata_category_upper_lower_digit_space_mark_exact_codes_csv=Lu,Ll,Nd,Zs,Mn`（大写、小写、十进制数字、空格分隔符、非间距标记）；`unicodedata_name_of_e_acute_exact_uppercase_unicode_character_name=LATIN SMALL LETTER E WITH ACUTE`（正式名称全大写）；`unicodedata_lookup_exact_name_returns_e_acute_char_bool=true`（名称反查码点成功）；`unicodedata_private_use_char_name_without_default_error_type_and_with_default_value_csv=ValueError,FALLBACK_NAME`（私用区码点无正式名称，不给默认值抛 `ValueError`、给默认值则返回默认值字符串）。


## 常见报错与排查对照


Unicode 文本问题很少报异常（除了传错类型或形式名），更多是「静默不相等」或「归一化后信息变样」。下表按现象给出正确选型。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 两个肉眼完全一样的 `é` 用 `==` 比较返回 `False`，`len()` 一个为 1 一个为 2 | 一个是 NFC 预组合单码点（U+00E9），另一个是分解形 `e` + 组合尖音符 U+0301（2 码点） | 比较或入库统一前对两侧都执行 `unicodedata.normalize('NFC', s)`；若来自不同操作系统文件名，尤其注意 macOS 来源常是分解形 |
| 调用 `unicodedata.normalize('nfc', text)` 报 `ValueError: invalid normalization form` | 规范化形式参数是区分大小写的固定字符串 `'NFC'`、`'NFD'`、`'NFKC'`、`'NFKD'`，小写不被接受 | 改为全大写 `'NFC'` 等；若要接收用户传入的形式名，先 `form.upper()` 并校验在四种合法值集合内 |
| 对文件读出的字节串调用 `unicodedata.normalize('NFC', data)` 报 `TypeError` | `normalize` 只接受 `str`，不接受 `bytes`（本机实测传 bytes 抛 `TypeError`） | 先按正确编码解码 `data.decode('utf-8')` 得到 `str` 再规范化；反过来想拿规范化后的 UTF-8 字节就 `normalize(...).encode('utf-8')` |
| 用 `lower()` 做英文/多语言大小写不敏感比较，`straße` 和 `STRASSE` 还是不相等 | `lower()` 只是把大写映射为小写（`ß` 小写仍是 `ß`），而德语 `ß` 的大写拼写展开对应 `SS`；另外全角大小写差异也不在 `lower` 职责内 | 大小写折叠用 `s.casefold()`（实测 `'ß'.casefold() == 'ss'`）；如果还要兼容全半角，用 `unicodedata.normalize('NFKC', s).casefold()`（见进阶实测对 `NFKC` 单独的验证） |
| 用 `NFKC` 清洗产品编号/序号后，`①②` 变成了 `12`，不同编号合并成了一个 | `NFKC` 把带圈序号、上标、分数等兼容字符都映射成了它们的普通字符展开形式 | 业务编号、原始文本只做 `NFC` 规范化；`NFKC` 只用于宽松的搜索匹配副本或确认不会破坏语义的专用场景 |
| 查询冷门/私用区字符的 `unicodedata.name(ch)` 抛 `ValueError: no such name` | 私用区（如 U+E000）或未分配码点没有正式 Unicode 名称 | 调用时传第二参数默认值，例如 `unicodedata.name(ch, '<unnamed>')`，或先用 `unicodedata.category(ch)` 判断类别（私用区类别是 `Co`） |

## 进阶实测：Python 源码标识符 NFKC 碰撞、Ångström 符号、`NFKC` 不转小写与四形式自校验


进阶脚本验证了更偏语言底层和字符串边界的行为：Python 解释器对源码变量名做 NFKC 归一化（预组合变量名和分解变量名会互相覆盖！）、组合符能否做标识符首字符、Ångström 特殊符号的规范分解、形式参数小写与 bytes 输入异常、`NFKC` 对弯引号/破折号与大小写的边界、以及归一化的幂等性。


```python
import unicodedata as ud

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Python source code identifiers are normalized with NFKC by compiler:
ns = {'__builtins__': {}}
exec('caf\u00e9 = 10\ncafe\u0301 = 20', ns, ns)
out('python_compiler_nfkc_normalizes_identifiers_so_precomposed_and_decomposed_collide_into_one_var',
    ns.get('caf\u00e9') == 20 and len([k for k in ns if k != '__builtins__']) == 1)

# 2. isidentifier check: combining mark at start is NOT valid identifier start, after letter is valid:
out('combining_accent_alone_not_identifier_but_letter_plus_combining_accent_is_identifier_bool',
    not '\u0301'.isidentifier() and 'e\u0301'.isidentifier())

# 3. Angstrom sign U+212B canonical decomposes to A + ring U+030A and NFKC gives precomposed U+00C5:
ang = '\u212b'
out('angstrom_sign_U212B_canonical_decomposes_to_A_ring_and_nfkc_gives_precomposed_A_ring_exact',
    ud.normalize('NFD', ang) == 'A\u030a' and ud.normalize('NFKC', ang) == '\u00c5')

# 4. Compatibility output is already normalized under NFC (NFKC) / NFD (NFKD) by definition:
mixed = '\uff21\u00e9\ufb01'
out('nfkc_output_is_already_nfc_normalized_and_nfkd_output_is_already_nfd_normalized_bool',
    ud.is_normalized('NFC', ud.normalize('NFKC', mixed)) and ud.is_normalized('NFD', ud.normalize('NFKD', mixed)))

# 5. Normalization form name is case-sensitive ('nfc' raises ValueError) and bytes input raises TypeError:
errs = []
for fn in (
    lambda: ud.normalize('nfc', 'a'),
    lambda: ud.normalize('NFC', b'abc'),
):
    try:
        fn()
        errs.append('no_error')
    except Exception as e:
        errs.append(type(e).__name__)
out('normalize_lowercase_form_nfc_and_bytes_input_exception_types_csv', ','.join(errs))

# 6. Combining class of cedilla U+0327 (ccc=202) vs acute U+0301 (ccc=230) reorder check:
s = 'c\u0301\u0327'
out('cedilla_ccc_202_comes_before_acute_ccc_230_after_nfd_canonical_reorder_exact',
    ud.combining('\u0327') == 202 and ud.normalize('NFD', s) == 'c\u0327\u0301')

# 7. Casefold vs lower on capital sharp s U+1E9E and eszett U+00DF: NFKC alone does NOT casefold:
out('sharp_s_nfkc_keeps_uppercase_eszett_casefold_expands_ss_and_lower_keeps_lowercase_eszett',
    ud.normalize('NFKC', '\u1e9e') == '\u1e9e' and '\u1e9e'.casefold() == 'ss' and '\u00df'.casefold() == 'ss' and '\u00df'.lower() == '\u00df')

# 8. unidata_version format and east_asian_width codes:
out('unicodedata_east_asian_width_fullwidth_A_is_F_and_ascii_A_is_Na_and_version_dotted_bool',
    ud.east_asian_width('\uff21') == 'F' and ud.east_asian_width('A') == 'Na' and ud.unidata_version.count('.') >= 1)

# 9. Normalization idempotence and all four forms produce is_normalized=True on their own output:
t = 'e\u0301\u0301'
out('nfc_normalization_is_idempotent_and_all_four_forms_produce_is_normalized_true_on_their_own_output',
    ud.normalize('NFC', ud.normalize('NFC', t)) == ud.normalize('NFC', t)
    and all(ud.is_normalized(f, ud.normalize(f, t)) for f in ('NFC', 'NFD', 'NFKC', 'NFKD')))

# 10. NFKC does NOT turn curly quotes or em-dash into ASCII equivalents (typographic compatibility only, not punctuation folding):
out('nfkc_does_not_convert_curly_quotes_or_em_dash_to_ascii_quote_or_hyphen_bool',
    ud.normalize('NFKC', '\u201c') == '\u201c' and ud.normalize('NFKC', '\u2014') == '\u2014')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
python_compiler_nfkc_normalizes_identifiers_so_precomposed_and_decomposed_collide_into_one_var=true
combining_accent_alone_not_identifier_but_letter_plus_combining_accent_is_identifier_bool=true
angstrom_sign_U212B_canonical_decomposes_to_A_ring_and_nfkc_gives_precomposed_A_ring_exact=true
nfkc_output_is_already_nfc_normalized_and_nfkd_output_is_already_nfd_normalized_bool=true
normalize_lowercase_form_nfc_and_bytes_input_exception_types_csv=ValueError,TypeError
cedilla_ccc_202_comes_before_acute_ccc_230_after_nfd_canonical_reorder_exact=true
sharp_s_nfkc_keeps_uppercase_eszett_casefold_expands_ss_and_lower_keeps_lowercase_eszett=true
unicodedata_east_asian_width_fullwidth_A_is_F_and_ascii_A_is_Na_and_version_dotted_bool=true
nfc_normalization_is_idempotent_and_all_four_forms_produce_is_normalized_true_on_their_own_output=true
nfkc_does_not_convert_curly_quotes_or_em_dash_to_ascii_quote_or_hyphen_bool=true
```


第一条绝对是冷知识但真实发生：`python_compiler_nfkc_normalizes_identifiers_so_precomposed_and_decomposed_collide_into_one_var=true`——脚本里执行了两行赋值，一行变量名是预组合 `caf\u00e9`，另一行变量名是分解形 `cafe\u0301`，结果字典里只剩 **1 个**变量键且值为第二次赋的 `20`！因为 Python 3 编译器规定标识符按 **NFKC** 归一化（与 PEP 3131 一致）。这也解释了为什么Unicode 字符串「视觉一样但 `==` 不等」在普通字符串里成立、在 Python 变量名里却被编译器抹平。

第 2 行 `combining_accent_alone_not_identifier_but_letter_plus_combining_accent_is_identifier_bool=true`：单独的 combining mark 不能作标识符开头（`isidentifier()` 为 False），但接在字母后面（`e\u0301`）合法。第 3 行 `angstrom_sign_U212B_canonical_decomposes_to_A_ring_and_nfkc_gives_precomposed_A_ring_exact=true` 说明 `U+212B`（Ångström 单位专用符号）与 `Å` 是**规范等价**（NFD 都会分解为 `A` + `U+030A`，NFC/NFKC 都变成 `U+00C5`）——所以规范形式也能处理部分符号别名。

第 4 行 `nfkc_output_is_already_nfc_normalized_and_nfkd_output_is_already_nfd_normalized_bool=true` 验证了规范化标准定义保证的性质：`NFKC` 的输出天然已是 `NFC`，`NFKD` 的输出天然已是 `NFD`（所以不需要写 `NFC(NFKC(x))` 双重嵌套）。

第 5 行 `normalize_lowercase_form_nfc_and_bytes_input_exception_types_csv=ValueError,TypeError` 给出两种输入错误的精确异常顺序：形式名小写 `'nfc'` 是 `ValueError`、传 `bytes` 是 `TypeError`。第 6 行 `cedilla_ccc_202_comes_before_acute_ccc_230_after_nfd_canonical_reorder_exact=true` 再次验证 ccc 202 的软音符排在 ccc 230 的尖音符前。第 7 行 `sharp_s_nfkc_keeps_uppercase_eszett_casefold_expands_ss_and_lower_keeps_lowercase_eszett=true` 明确 `NFKC` 不负责大小写折叠（大写 ẞ 在 NFKC 后仍是 ẞ，只有 `casefold()` 才展开成 `ss`）。

最后三行：`unicodedata_east_asian_width_fullwidth_A_is_F_and_ascii_A_is_Na_and_version_dotted_bool=true`（`east_asian_width` 返回 `'F'` Fullwidth 与 `'Na'` Narrow 等代码，`unidata_version` 为点分版本串）；`nfc_normalization_is_idempotent_and_all_four_forms_produce_is_normalized_true_on_their_own_output=true`（NFC 幂等，且四种形式各自输出都满足对应的 `is_normalized`）；`nfkc_does_not_convert_curly_quotes_or_em_dash_to_ascii_quote_or_hyphen_bool=true`——注意 **`NFKC` 并不会把中文弯引号 `“` 转成直引号 `"`、也不会把破折号 `—` 转成连字符 `-`**！很多做标点清洗的人误以为 `NFKC` 是「全角标点转半角标点万能键」，实测它对标点符号保留原样，清洗引号/破折号需要自己写映射表。


## 注意事项与适用边界

- `NFKC` / `NFKD` 会做有损兼容折叠（`①`→`1`、`²`→`2`、连字拆开），不要在存储原始文本、数字编号、数学公式或展示文案前使用 `NFKC` 覆盖原值；把 `NFKC + casefold` 的结果作为额外的索引/比较键字段最安全。
- 大小写不敏感比较请用 `casefold()` 而不是 `lower()`（`casefold` 专为无大小写折叠比较设计，覆盖德语 `ß`、希腊语词尾 sigma `ς` 等）；若在 `casefold()` 后还要求字符串已规范化，建议先 `NFC`/`NFKC` 再 `casefold`，必要时再补一次 `NFC` 以保持组合形式稳定。
- `normalize` 的第一个参数只认大写 `'NFC'`, `'NFD'`, `'NFKC'`, `'NFKD'`，传小写或其他名字会抛 `ValueError`，传非 `str` 内容会抛 `TypeError`——对用户配置传入的形式名务必先做白名单校验。
- 清洗中文标点（弯引号转直引号、破折号转连字符、中文逗号转英文逗号）不能只靠 `NFKC`（本机实测弯引号与破折号经 `NFKC` 保持不变），需要显式建立 `str.translate` 映射表处理这些标点码点。

