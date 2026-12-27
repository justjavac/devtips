---
title: stringprep 表谓词与映射：单字符契约与冻结 3.2 深坑
slug: python-stringprep-table-functions-b2-map
summary: stringprep 按单码点查表与映射，无 map_table_b1，且绑定冻结 Unicode 3.2 库。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-27'
publishedAt: '2026-08-27'
tags:
- python
- stringprep
- rfc3454
- unicode
- stdlib
---

用 Python 标准库底层模块 stringprep 的 17 个表判定谓词、B.2 与 B.3 两个映射函数及冻结 Unicode 3.2 字符数据库，讲清单字符粒度、表重叠与映射收敛的真实规则。

处理国际化域名、SASL 口令预处理或研究 RFC 3454 StringPrep 规范时，很多人会直接 import stringprep，然后凭函数名字猜测它的行为：以为它像 str.lower 或 str.translate 那样接收整段字符串一次洗完，以为存在对应的 map_table_b1 可以把 B.1 表字符映射掉，或者以为带 map 字样的 B.3 会把全角字母转成半角 ASCII。本机 Python 3.13.10 实测告诉我们，这些直觉几乎条条踩空：map_table_b1 根本不存在，访问直接抛 AttributeError；所有包装好的 in_table 与 map_table 函数形参都要求恰好一个码点的字符串，传整段文本大部分函数立刻抛 TypeError，唯独 in_table_c11 悄悄返回 False。底层还分成两套接口：函数收单字符 str，而 b1_set、b3_exceptions 等原始容器存的是整数 ord 码点，把 str 直接丢进 int 集合做 in 判断不会报错，只会静默返回 False 造成漏判。

本篇另一个贯穿全篇的重点是版本坐标系：stringprep 第 8 行写的是 from unicodedata import ucd_3_2_0 as unicodedata，并用断言锁死 unidata_version 为 3.2.0，所以它的 unicodedata 属性并不是普通模块，而是 unicodedata.UCD 实例对象，连模块常见的 __name__ 属性都没有。与 Python 3.13.10 自带现代标准库 unicodedata 的 15.1.0 对照，emoji 码位 U+1F600 在冻结库里 category 是 Cn（未分配），在现代库里是 So（其他符号），于是 in_table_a1 对 emoji 返回 True。这不是 bug，而是 IDNA 2003 规范要求绑定 Unicode 3.2 的结果；反过来也说明绝不能拿 in_table_a1 去充当现代文本里「字符是否真实存在」的通用检测器。所有特殊码位（代理 U+D800、替换 U+FFFD、非字符 U+FFFE 等）在脚本与正文中一律用码位表达式构造或 ASCII 码位记号描述，只输出布尔断言，绝不把原始码点字符写进终端输出。

在映射算法层面，本篇把源码五步流程拆到中间变量逐行核对，找到几个教科书级反直觉细节：map_table_b3 先查 650 条 b3_exceptions 例外字典，未命中才回退 Python 字符串的 lower，所以拉丁连字 U+FB01 能拆成两个字母 fi，普通 lower 却拆不开；全角大写 U+FF21 不在例外表里，B.3 与 B.2 的结果竟然都是全角小写 U+FF41 而非半角 a，根源在 B.2 第五步 b 等于 c 时返回的是首次映射 al 而非 NFKC 中间结果 b。大写 sharp S 码位 U+1E9E 则更特殊：B.3 单独跑只得到小写 ß，B.2 经过第二轮 B.3 命中例外表才变成 ss。理解这些分支后，你会清楚知道 stringprep 只是 RFC 3454 的单字符表原语，生产域名的完整 IDNA 转换应交给标准库 encodings.idna 或成熟 IDNA 库，自己拿两三个谓词拼接域名清洗上线存在严重安全边界缺陷。

## 操作与核心参数

下面这段核心代码在纯内存中核对 27 个公开符号与 17 个谓词的精确清单、B.2 与 B.3 的代表映射值、参数长度异常边界、冻结 UCD 与现代库的版本差，以及 B.1 过滤加 B.2 逐字符拼接的效果。所有非 ASCII 码点都用 chr(0x...) 在内存构造，终端只打印 8 行固定的 xxx=true，全部为 true 即说明断言通过。

```python
import stringprep
import unicodedata as modern_ud

def raises_typeerror(fn, arg):
    try:
        fn(arg)
    except TypeError:
        return True
    return False

names = sorted(n for n in dir(stringprep) if not n.startswith('_'))
preds = [n for n in names if n.startswith('in_table_')]
maps = [n for n in names if n.startswith('map_table')]
ok_api = len(names) == 27 and len(preds) == 17 and maps == ['map_table_b2', 'map_table_b3']
ok_api = ok_api and not hasattr(stringprep, 'map_table_b1') and len(stringprep.b1_set) == 27 and len(stringprep.b3_exceptions) == 650
c = stringprep
ok_b2 = c.map_table_b2('A') == 'a' and c.map_table_b2(chr(0xDF)) == 'ss' and c.map_table_b2(chr(0x212A)) == 'k'
ok_b2 = ok_b2 and c.map_table_b2(chr(0x3A3)) == chr(0x3C3) and c.map_table_b2(chr(0x3C2)) == chr(0x3C3)
ok_b3 = c.map_table_b3(chr(0xFB01)) == 'fi' and ord(chr(0xFB01).lower()) == 0xFB01
ok_b3 = ok_b3 and ord(c.map_table_b3(chr(0xFF21))) == 0xFF41 and ord(c.map_table_b3(chr(0xFF21))) != 0x61
ok_arity = raises_typeerror(c.map_table_b2, 'ab') and raises_typeerror(c.in_table_c12, '')
ok_arity = ok_arity and c.in_table_c11('ab') is False and c.in_table_c11(' ') is True
u = c.unicodedata
emoji = chr(0x1F600)
ok_ucd = u.unidata_version == '3.2.0' and modern_ud.unidata_version == '15.1.0' and type(u).__name__ == 'UCD'
ok_ucd = ok_ucd and u.category(emoji) == 'Cn' and modern_ud.category(emoji) == 'So' and c.in_table_a1(emoji) is True
tri_sp = (c.in_table_c11(' '), c.in_table_c12(' '), c.in_table_c11_c12(' '))
tri_nb = (c.in_table_c11(chr(0xA0)), c.in_table_c12(chr(0xA0)), c.in_table_c11_c12(chr(0xA0)))
tri_ct = (c.in_table_c21(chr(9)), c.in_table_c22(chr(9)), c.in_table_c21_c22(chr(9)))
ok_space_ctrl = tri_sp == (True, False, True) and tri_nb == (False, True, True) and tri_ct == (True, False, True)
ok_bidi = c.in_table_d1(chr(0x05D0)) and not c.in_table_d2(chr(0x05D0)) and not c.in_table_d1('a') and c.in_table_d2('a')
ok_tabs = c.in_table_b1(chr(0xAD)) and c.in_table_c4(chr(0xFFFE)) and not c.in_table_a1(chr(0xFFFE))
ok_tabs = ok_tabs and c.in_table_c5(chr(0xD800)) and c.in_table_c6(chr(0xFFFD)) and not c.in_table_c7(chr(0xFFFD))
sample = 'Ab' + chr(0xDF) + chr(0xAD)
joined = ''.join(c.map_table_b2(ch) for ch in sample if not c.in_table_b1(ch))
ok_combo = joined == 'abss' and c.map_table_b2(chr(0x1E9E)) == 'ss' and c.map_table_b3(chr(0x1E9E)) == chr(0xDF)
out = [('api_shape_ok', ok_api), ('b2_values_ok', ok_b2), ('b3_rules_ok', ok_b3), ('arity_ok', ok_arity), ('frozen_ucd_ok', ok_ucd), ('space_ctrl_ok', ok_space_ctrl and ok_bidi), ('tables_ok', ok_tabs), ('charwise_ok', ok_combo)]
for k, v in out:
    print(k + '=' + str(bool(v)).lower())
```

| 实测行为与易错边界 | 源码定义与输入契约 | 实测行为与易错边界 |
|---|---|---|
| map_table_b2 主映射函数入口 | 主映射函数：先 B.3 得 al，再两轮 NFKC 与逐字符 B.3，按 b 与 c 是否相等决定返回 c 或 al | 单字符输入返回任意长度 str；A 得 a、U+00DF 得 ss、两种 sigma 都归 U+03C3；多字符或空串抛 TypeError |
| map_table_b3 单步底层辅助映射函数 | 单步映射：b3_exceptions.get(ord(code)) 非 None 时返回例外字符串，否则返回 code.lower() | 连字 U+FB01 展开为 fi 而普通 lower 不变；全角 U+FF21 落到 lower 得全角 U+FF41，不做半角宽度剥离 |
| in_table_b1(code) / b1_set | B.1 恒映射为空字符表：谓词实现为 ord(code) in b1_set，b1_set 是 27 个整数组成的原生 set | 没有 map_table_b1 函数，落表字符应在预处理时删除；0xAD 在集合里而单字符 str 直接查集合返回 False |
| in_table_c11 / c12 / c11_c12 | c11 判 code 等于普通空格 U+0020；c12 判 category 为 Zs 且非 U+0020；c11_c12 判整个 Zs 类别 | 三者是子集与并集关系；c11 源码只做字符串相等比较，传多字符 ab 不抛错只返回 False，其余 16 个谓词抛 TypeError |
| in_table_c21 / c22 / c21_c22 | c21 判码点小于 128 且类别 Cc；c22 判非 ASCII 的 Cc 或 30 个特殊整数；合并版判 Cc 或落在特殊集合 | Tab、NUL、DEL 上三者分别为真、假、真；NEL 码位 U+0085 上翻转为假、真、真，覆盖 ASCII 与非 ASCII 控制 |
| in_table_a1 / in_table_c4 | a1 判冻结 3.2 category 为 Cn 且排除非字符区间；c4 判 0xFDD0 到 0xFDEF 或低 16 位为 FFFE、FFFF | 非字符 U+FFFE 在 c4 为 True 在 a1 为 False；emoji U+1F600 因冻结 3.2 未分配而在 a1 为 True |
| in_table_c6 / c7 / c8 / c9 | 分别查 c6_set（5 个）、c7_set（12 个）、c8_set（15 个）、c9_set（97 个）整数码点集合 | c6 区间是 0xFFF9 到 0xFFFD，替换符 U+FFFD 落在 c6 而非 c7；c7 是 0x2FF0 到 0x2FFB 表意描述符区间 |
| in_table_d1 / in_table_d2 | 按冻结 3.2 库的 bidirectional 属性判定：d1 要求属于 R 或 AL，d2 要求恰好等于 L | 希伯来字母 U+05D0 上 d1 为 True、d2 为 False；ASCII 字母 a 与 A 上相反，别凭表编号猜方向，直接记双向属性条件 |

## 审查遗留名称预处理助手的清洗误判

设想你在维护一段多年前的国际化标签预处理代码，仓库里有个自写的 clean_label 函数，注释写着「参考 RFC 3454 做的 StringPrep 映射」，实现却是把整段 label 字符串直接传给 stringprep.map_table_b2(label)，又在前面加了一道 if stringprep.in_table_b1(label): label = "" 的整串判断。线上用户反馈某批含软连字符的输入清洗结果与测试环境不一致，还有同事提交工单要求补上 stringprep.map_table_b1 调用，理由是「B.1 是映射表，应该有个 map 函数把它抹掉」。接手这种代码时第一步不是继续打补丁，而是先用单码点探针把模块的接口契约和底层数据类型摸清楚：确认公开名字到底有哪些、底层容器装的是 str 还是 int、映射函数允许传多长、遇到冻结库未分配的现代字符会发生什么。

按本文的 basic 脚本跑一遍就能立刻定位这批历史病灶：长度 2 的字符串进 map_table_b2 直接抛 TypeError，所以原代码只要收到多字符标签就必然炸在入口，根本走不到逐字符清洗；就算外层包了 try/except 吞掉异常返回原文，清洗也形同虚设。而 in_table_b1 用整段字符串去判，同样会因 ord 多字符而抛 TypeError，只是被外层 except 悄悄盖住。更隐蔽的是有人绕过函数去直接查 b1_set，写出 if ch not in stringprep.b1_set 时传对了单字符，却在单元测试里误写 "字符串片段 in b1_set" 断言没删干净——由于 b1_set 是整数集合，str 查询永远 False，测试表面上「绿」了却什么都没验证。把容器键类型统一用 ord 断言钉死后，这类静默失效就不再可能发生。

第二步是按业务目的决定是否真的该用这套原语。如果目标是做 RFC 3454 研究、写测试基准或者对照 IDNA 2003 规范逐条核对冻结表行为，正确姿势是先用 for ch in text 把文本拆成单码点，先按 in_table_b1 过滤常映射为空的字符，再逐字符调用 map_table_b2 并 join——本篇招牌样本 Ab 加 sharp S 加软连字符经这条链路精确得到 abss。如果目标是把现代用户输入里的 emoji 判为「非法不存在的字符」，那 in_table_a1 会给出灾难性误导，因为冻结 3.2 把 U+1F600 视为 Cn 未分配。而如果最终目的是生成可安全解析的国际化域名，就不要拿这些原语自己拼简化版 nameprep 上线，完整流程还有 NFKC 位置、C 类禁止表、双向规则与hyphen 规则等约束，直接调用标准库 encodings.idna 的编码入口或经过审计的 IDNA 2008 库才稳妥。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import stringprep
import unicodedata as modern_ud

PUBLIC_27 = ['b1_set', 'b3_exceptions', 'c22_specials', 'c6_set', 'c7_set', 'c8_set', 'c9_set', 'in_table_a1', 'in_table_b1', 'in_table_c11', 'in_table_c11_c12', 'in_table_c12', 'in_table_c21', 'in_table_c21_c22', 'in_table_c22', 'in_table_c3', 'in_table_c4', 'in_table_c5', 'in_table_c6', 'in_table_c7', 'in_table_c8', 'in_table_c9', 'in_table_d1', 'in_table_d2', 'map_table_b2', 'map_table_b3', 'unicodedata']
PRED_17 = ['in_table_a1', 'in_table_b1', 'in_table_c11', 'in_table_c11_c12', 'in_table_c12', 'in_table_c21', 'in_table_c21_c22', 'in_table_c22', 'in_table_c3', 'in_table_c4', 'in_table_c5', 'in_table_c6', 'in_table_c7', 'in_table_c8', 'in_table_c9', 'in_table_d1', 'in_table_d2']


def raises_typeerror(fn, arg):
    try:
        fn(arg)
    except TypeError:
        return True
    except Exception:
        return False
    return False


def check_public_names():
    names = sorted(n for n in dir(stringprep) if not n.startswith('_'))
    return names == PUBLIC_27 and len(names) == 27


def check_pred_names():
    preds = sorted(n for n in dir(stringprep) if n.startswith('in_table_'))
    return preds == PRED_17 and len(preds) == 17 and all(callable(getattr(stringprep, n)) for n in preds)


def check_map_names():
    maps = sorted(n for n in dir(stringprep) if n.startswith('map_table'))
    no_b1_attr = not hasattr(stringprep, 'map_table_b1')
    call_err = False
    try:
        getattr(stringprep, 'map_table_b1')(' ')
    except AttributeError:
        call_err = True
    return maps == ['map_table_b2', 'map_table_b3'] and no_b1_attr and call_err


def check_containers():
    return (
        type(stringprep.b1_set) is set and len(stringprep.b1_set) == 27
        and type(stringprep.b3_exceptions) is dict and len(stringprep.b3_exceptions) == 650
        and type(stringprep.c22_specials) is set and len(stringprep.c22_specials) == 30
        and type(stringprep.c6_set) is set and len(stringprep.c6_set) == 5
        and type(stringprep.c7_set) is set and len(stringprep.c7_set) == 12
        and type(stringprep.c8_set) is set and len(stringprep.c8_set) == 15
        and type(stringprep.c9_set) is set and len(stringprep.c9_set) == 97
    )


def check_int_keys():
    sh = chr(0xAD)
    lig = chr(0xFB01)
    return (
        0xAD in stringprep.b1_set and sh not in stringprep.b1_set
        and 0xFB01 in stringprep.b3_exceptions and lig not in stringprep.b3_exceptions
        and stringprep.b3_exceptions.get(ord(lig)) == 'fi'
        and stringprep.b3_exceptions.get(ord('a')) is None
    )


def check_frozen_ucd():
    u = stringprep.unicodedata
    return (
        u.unidata_version == '3.2.0' and modern_ud.unidata_version == '15.1.0'
        and u.unidata_version != modern_ud.unidata_version
        and type(u).__name__ == 'UCD' and not hasattr(u, '__name__')
        and u is not modern_ud
    )


def check_b2_basic():
    s_cap = stringprep.map_table_b2(chr(0x3A3))
    s_fin = stringprep.map_table_b2(chr(0x3C2))
    b_ss = stringprep.map_table_b2(chr(0xDF))
    return (
        stringprep.map_table_b2('A') == 'a'
        and b_ss == 'ss' and len(b_ss) == 2
        and s_cap == chr(0x3C3) and s_fin == chr(0x3C3) and s_cap == s_fin
        and stringprep.map_table_b2(chr(0x212A)) == 'k'
        and all(isinstance(x, str) for x in (stringprep.map_table_b2('A'), b_ss, s_cap, stringprep.map_table_b2(chr(0x212A))))
        and stringprep.map_table_b2('A') == 'A'.casefold()
        and b_ss == chr(0xDF).casefold()
    )


def check_b3_rules():
    fw_b3 = stringprep.map_table_b3(chr(0xFF21))
    lig = chr(0xFB01)
    return (
        ord(fw_b3) == 0xFF41 and ord(fw_b3) != 0x61
        and stringprep.map_table_b3(lig) == 'fi'
        and ord(lig.lower()) == 0xFB01 and lig.lower() != 'fi'
        and stringprep.map_table_b3('1') == '1'
        and stringprep.map_table_b3(chr(0x20)) == ' '
        and stringprep.map_table_b3(chr(0xDF)) == 'ss'
    )


def check_arity_strict():
    b2_multi = 'A' + chr(0xDF)
    b3_multi = chr(0xFF21) + chr(0xFB01)
    fn_multi = [stringprep.in_table_c12, stringprep.in_table_c22, stringprep.in_table_b1, stringprep.in_table_a1]
    ok = all(raises_typeerror(f, 'ab') and raises_typeerror(f, '') for f in fn_multi)
    return (
        ok
        and raises_typeerror(stringprep.map_table_b2, b2_multi)
        and raises_typeerror(stringprep.map_table_b2, '')
        and raises_typeerror(stringprep.map_table_b3, b3_multi)
        and raises_typeerror(stringprep.map_table_b3, '')
    )


def check_c11_quirk():
    c = stringprep
    return (
        c.in_table_c11('ab') is False and c.in_table_c11('') is False
        and c.in_table_c11(' ') is True and c.in_table_c11(chr(0xA0)) is False
        and c.in_table_c11_c12(' ') is True and c.in_table_c12(' ') is False
    )


checks = [
    ('public_names_exact_27', check_public_names),
    ('predicate_names_exact_17', check_pred_names),
    ('map_functions_only_b2_b3', check_map_names),
    ('container_types_and_sizes', check_containers),
    ('containers_keyed_by_ord_int', check_int_keys),
    ('frozen_ucd_version_and_ucd_type', check_frozen_ucd),
    ('b2_single_char_mappings', check_b2_basic),
    ('b3_fullwidth_and_ligature_rules', check_b3_rules),
    ('single_char_arity_enforced', check_arity_strict),
    ('c11_len2_quirk_returns_false', check_c11_quirk),
]

results = []
for key, fn in checks:
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((key, ok))

assert len(results) == 10 and len({k for k, _ in results}) == 10
for key, ok in results:
    print(f"{key}={'true' if ok else 'false'}")
assert all(ok for _, ok in results)
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_names_exact_27=true
predicate_names_exact_17=true
map_functions_only_b2_b3=true
container_types_and_sizes=true
containers_keyed_by_ord_int=true
frozen_ucd_version_and_ucd_type=true
b2_single_char_mappings=true
b3_fullwidth_and_ligature_rules=true
single_char_arity_enforced=true
c11_len2_quirk_returns_false=true
```

![stringprep 表谓词与映射：单字符契约与冻结 3.2 深坑 终端实测输出截图](/images/python-stringprep-table-functions-b2-map-output.png)

basic 输出的前 3 行 `public_names_exact_27=true`、`predicate_names_exact_17=true`、`map_functions_only_b2_b3=true` 锁死了模块的公开 API 骨架。对 dir(stringprep) 过滤掉下划线开头的内部名后，排序得到的 27 个名字精确等于 RFC 3454 表结构的实现清单，其中 in_table_ 前缀的谓词恰好 17 个——注意里面包含两个合并查询函数 in_table_c11_c12 与 in_table_c21_c22，它们把 C.1.1 与 C.1.2、C.2.1 与 C.2.2 两张子表合并成一个谓词方便调用方一次判大类，所以别按编号臆造 in_table_c11_2 之类不存在的名字。map_table_ 前缀只有 map_table_b2 与 map_table_b3 两个，没有 map_table_b1：源码里 B.1 表在 RFC 中的定义就是「常映射为空字符串」，映射结果是固定的空串，不存在需要按字符查表转换的映射函数，只需要用 in_table_b1 谓词判断是否落表、落表就删掉。脚本实测调用 getattr(stringprep, "map_table_b1") 或写 stringprep.map_table_b1 都触发 AttributeError，异常短类名精确为 AttributeError。

接着看容器与数据库三行 `container_types_and_sizes=true`、`containers_keyed_by_ord_int=true`、`frozen_ucd_version_and_ucd_type=true`，它们揭示了新手最容易静默写错的两层坐标系。第一层的 `container_types_and_sizes=true` 核对了 7 个底层表数据容器的精确类型和长度：b1_set 是原生 set 长度 27，b3_exceptions 是 dict 长度 650，c22_specials 是 set 长度 30，c6_set 是 set 长度 5，c7_set 是 set 长度 12，c8_set 是 set 长度 15，c9_set 是 set 长度 97——注意 type(x) 都是普通 set 而不是 frozenset，它们是可变的模块级全局对象，业务代码只读就好，原地 add 或改字典值会污染同进程其他调用者。第二层 `containers_keyed_by_ord_int=true` 证明这些集合与字典的键全部是整数码点：源码 in_table_b1 写的是 ord(code) in b1_set，map_table_b3 写的是 b3_exceptions.get(ord(code))。所以整数 0xAD 在 b1_set 中为 True，而 chr(0xAD) 这个单字符字符串直接 in 进去得到 False；整数 0xFB01 是 b3_exceptions 的键，连字字符串本身不在键集合里，而 b3_exceptions.get(ord(lig)) 才能取到 fi，用 ord("a") 查普通字母返回 None。在 Python 里对 set 用 in 传错 str 类型不会抛 TypeError，dict.get 传 str 查 int 键也不会报错只回 None——这就是「直接查底层容器传错类型静默漏判」的根源。第三行 `frozen_ucd_version_and_ucd_type=true` 则验证了 stringprep.unicodedata 的 unidata_version 精确为 3.2.0，现代标准库 import unicodedata 的 unidata_version 精确为 15.1.0，两者不相等；stringprep.unicodedata 的类型名是 UCD，hasattr 查 __name__ 返回 False，证明它是 unicodedata.UCD 实例而非模块对象。

第 7、8 两行 `b2_single_char_mappings=true` 与 `b3_fullwidth_and_ligature_rules=true` 把两个映射函数的实测差异钉死在精确字符串上。`b2_single_char_mappings=true` 覆盖 5 个招牌输入：普通大写 A 经 B.2 得到小写 a；拉丁小写 sharp S 码位 U+00DF 经 B.2 得到两个 ASCII 字符组成的 ss，返回长度从 1 变成 2，打破「映射函数一定一对一」的直觉；大写希腊 Sigma U+03A3 与词尾终末 Sigma U+03C2 两个不同输入在 B.2 下都映射到普通小写 sigma U+03C3，输出字符串相等；长得像字母 K 的 Kelvin 符号 U+212A 被映射成普通 ASCII 小写 k。这五个样本的返回类型都是 str，且映射结果与对应字符在 Python 3.13 里的 casefold 结果相等，但请记住源码路径：它们相等是 B.3 例外表与冻结 NFKC 组合出来的结果，不代表 B.2 等价于 str.casefold。`b3_fullwidth_and_ligature_rules=true` 则展示 B.3 的两个关键分支：拉丁连字 U+FB01 在 650 条例外表里存有例外值 fi，所以 map_table_b3 返回两个字母 fi；对照组直接对同一个字符调普通字符串方法 lower，返回码位仍是 0xFB01 原字符本身，根本拆不开连字——这直观证明了 b3_exceptions 的存在意义。而全角大写 U+FF21 不在例外字典中，走兜底 code.lower()，Python 的 lower 只改变大小写属性不剥离全角宽度，所以 ord 结果是全角小写 U+FF41（整数 0xFF41）而不是 ASCII 的 0x61。普通数字 1 映射后仍是 1，普通空格 U+0020 在 B.3 下也原样不变。

最后两行 `single_char_arity_enforced=true` 与 `c11_len2_quirk_returns_false=true` 给所有调用者敲响参数长度的警钟。契约上所有包装函数都要求传入恰好 1 个码点的单字符字符串，因为源码内部大量调用 ord(code)、unicodedata.category(code) 或 unicodedata.bidirectional(code)，而 Python 的 ord 要求长度严格为 1。脚本实测 map_table_b2 对多字符组合（A 拼 sharp S）和空串都抛 TypeError，map_table_b3 对多字符（全角 A 拼连字）和空串也抛 TypeError；in_table_c12、in_table_c22、in_table_b1、in_table_a1 四个代表性谓词对长度 2 的 ab 和长度 0 的空串同样全部抛 TypeError。但 `c11_len2_quirk_returns_false=true` 显示了一个打破「传错类型长度必报错」幻想的例外：in_table_c11 源码只有一行 return code == " "，它只做字符串相等比较，根本不碰 ord 或 category，所以对 ab、空串甚至任意长字符串都不抛异常，只返回布尔 False；只有传入恰好是普通 ASCII 空格 U+0020 时才为 True，对不换行空格 NBSP 也是 False。与此同时该行还断言了 in_table_c11_c12 对普通空格为 True 而 in_table_c12 为 False，印证合并谓词的覆盖关系。把这两行放在一起读就能得出铁律：绝不要把整段待清洗文本一次性喂给 in_table 或 map_table 函数，正确方式永远是先 for ch in text 迭代，保证每次迭代变量天然就是长度 1 的单码点字符串。

## 常见报错与排查对照

下面这张对照表汇总了在单测、清洗脚本或规范原型里直接调用 stringprep 表函数与底层容器时最常见的踩坑现象。每行给出可观察到的报错或错误结果、背后的源码触发机制，以及立即可执行的修正办法，方便你按症状快速定位到接口层级或坐标系问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| AttributeError 找不到 map_table_b1 | 误以为 B.1 表有对应映射函数；RFC B.1 是恒映射为空字符串的集合表，Python 只提供谓词 | 改用 in_table_b1(ch) 判断单字符，返回 True 时在逐字符拼接阶段直接丢弃该字符 |
| in_table 或 map_table 抛 TypeError | 把多字符片段、空字符串或整段文本传给了内部调用 ord()、category() 的单字符 API | 改用 for ch in text 逐字符迭代调用；先用 len(text) == 1 做入口断言；用 join 收集结果 |
| in_table_c11 对错误输入不报错 | 其源码仅为 code == 空格字符串比较，传多字符或空串只返回 False 不抛 TypeError | 不要靠捕获 TypeError 校验输入长度，在封装层显式检查 len(code) == 1 再调用 |
| 查 b1_set 或 b3_exceptions 永远查不到 | 底层容器存的是整数 ord 码点，却把单字符 str 直接传给 in 或 dict.get 导致静默未命中 | 统一先 ord(ch) 转成整数再查容器；业务代码优先走包装好的 in_table_* 和 map_table_* 函数 |
| map_table_b3 全角字母没变成半角 | 全角大写 U+FF21 不在例外表，回退执行 lower 只转全角小写 U+FF41 不做 NFKC 宽度折叠 | 需要宽度折叠时明确调用 Unicode 规范化函数处理目标域，或核对 B.2 实际分支结果 |
| in_table_a1 把现代 emoji 判为未分配 | A.1 绑定 RFC 3454 指定的冻结 Unicode 3.2.0 库，U+1F600 在该版本 category 为 Cn | 理解这是历史协议兼容行为；现代文本字符有效性检查改用现代 unicodedata 库判定 |
| Access stringprep.unicodedata.__name__ 报错 | 该属性是 unicodedata.UCD 实例而非普通模块对象，实例上没有 __name__ 属性 | 用 type(u).__name__ 查看类型名（值为 UCD），版本号读取 u.unidata_version 属性 |
| 把逐字符简化拼接当生产域名清洗 | 完整 IDNA 2003 nameprep 还含 NFKC 顺序、C 表禁用检查与双向规则，单表原语只是局部步骤 | 生产域名处理使用标准库 encodings.idna 或成熟 IDNA 库；自拼代码仅限规范研究与测试基准 |

## 17 谓词真值矩阵与 B.2 五步收敛双分支实测

进阶脚本把视野从单个函数扩展到谓词之间的集合关系、冻结库边界与 B.2 内部五步流程的真实中间变量。所有断言仍在纯内存中完成，特殊码位只经 chr 构造后参与布尔比较。阅读下面 10 行输出时，可以对照正文里每组三元组与区间边界理解为什么这些表既有并集关系又会跨表重叠。

```python
import stringprep
import unicodedata as modern_ud

PRED_17 = ['in_table_a1', 'in_table_b1', 'in_table_c11', 'in_table_c11_c12', 'in_table_c12', 'in_table_c21', 'in_table_c21_c22', 'in_table_c22', 'in_table_c3', 'in_table_c4', 'in_table_c5', 'in_table_c6', 'in_table_c7', 'in_table_c8', 'in_table_c9', 'in_table_d1', 'in_table_d2']


def raises_typeerror(fn, arg):
    try:
        fn(arg)
    except TypeError:
        return True
    except Exception:
        return False
    return False


def charwise_demo(text):
    kept = [ch for ch in text if not stringprep.in_table_b1(ch)]
    return ''.join(stringprep.map_table_b2(ch) for ch in kept), len(text) - len(kept)


def check_emoji_frozen():
    e = chr(0x1F600)
    return (
        stringprep.unicodedata.category(e) == 'Cn'
        and modern_ud.category(e) == 'So'
        and stringprep.in_table_a1(e) is True
        and stringprep.in_table_a1('a') is False
        and modern_ud.unidata_version == '15.1.0'
        and stringprep.unicodedata.unidata_version == '3.2.0'
    )


def check_space_partition():
    c = stringprep
    samples = [(' ', (True, False, True)), (chr(0x3000), (False, True, True)), (chr(0xA0), (False, True, True))]
    for ch, want in samples:
        got = (c.in_table_c11(ch), c.in_table_c12(ch), c.in_table_c11_c12(ch))
        if got != want or got[2] != (got[0] or got[1]) or (got[0] and got[1]):
            return False
    return True


def check_control_partition():
    c = stringprep
    samples = [
        (chr(9), (True, False, True)),
        (chr(0), (True, False, True)),
        (chr(0x7F), (True, False, True)),
        (chr(0x85), (False, True, True)),
    ]
    for ch, want in samples:
        got = (c.in_table_c21(ch), c.in_table_c22(ch), c.in_table_c21_c22(ch))
        if got != want or got[2] != (got[0] or got[1]):
            return False
    return True


def check_overlap_and_sh_truth():
    zwj = chr(0x200C)
    overlap_ok = (
        stringprep.in_table_b1(zwj) is True
        and stringprep.in_table_c22(zwj) is True
        and stringprep.in_table_c21_c22(zwj) is True
        and 0x200C in stringprep.b1_set and 0x200C in stringprep.c22_specials
    )
    sh_vec = tuple(getattr(stringprep, name)(chr(0xAD)) for name in PRED_17)
    want_vec = (False, True) + (False,) * 15
    return overlap_ok and sh_vec == want_vec


def check_c3_c4_c5():
    c = stringprep
    return (
        c.in_table_c3(chr(0xE000)) is True and c.in_table_c3('a') is False
        and c.in_table_c4(chr(0xFFFE)) is True and c.in_table_a1(chr(0xFFFE)) is False
        and c.in_table_c4(chr(0xFDD0)) is True and c.in_table_a1(chr(0xFDD0)) is False
        and c.in_table_c4(chr(0xFDEF)) is True and c.in_table_c4(chr(0xFDF0)) is False
        and c.in_table_c5(chr(0xD800)) is True and c.in_table_c5('a') is False
    )


def check_c6_to_c9_sets():
    c = stringprep
    return (
        c.c6_set == set(range(0xFFF9, 0xFFFE)) and len(c.c6_set) == 5
        and c.in_table_c6(chr(0xFFFD)) is True and c.in_table_c6(chr(0xFFF9)) is True
        and c.in_table_c6(chr(0xFFF8)) is False and c.in_table_c6(chr(0xFFFE)) is False
        and c.c7_set == set(range(0x2FF0, 0x2FFC)) and len(c.c7_set) == 12
        and c.in_table_c7(chr(0x2FF0)) is True and c.in_table_c7(chr(0x2FFB)) is True
        and c.in_table_c7(chr(0x2FFC)) is False and c.in_table_c7(chr(0xFFFD)) is False
        and c.in_table_c8(chr(8234)) is True and c.in_table_c8('a') is False and len(c.c8_set) == 15
        and c.in_table_c9(chr(917505)) is True and c.in_table_c9('a') is False and len(c.c9_set) == 97
    )


def check_bidi_labels():
    c = stringprep
    return (
        (c.in_table_d1(chr(0x05D0)), c.in_table_d2(chr(0x05D0))) == (True, False)
        and (c.in_table_d1('a'), c.in_table_d2('a')) == (False, True)
        and (c.in_table_d1('A'), c.in_table_d2('A')) == (False, True)
        and c.unicodedata.bidirectional(chr(0x05D0)) == 'R'
        and c.unicodedata.bidirectional('a') == 'L'
    )


def check_arity_sweep():
    raise_cnt = 0
    for name in PRED_17:
        fn = getattr(stringprep, name)
        if name == 'in_table_c11':
            if fn('ab') is not False or fn('') is not False or fn('  ') is not False or fn(' ') is not True:
                return False
        else:
            if not (raises_typeerror(fn, 'ab') and raises_typeerror(fn, '')):
                return False
            raise_cnt += 1
    return raise_cnt == 16


def check_charwise_pipeline():
    sample1 = 'Ab' + chr(0xDF) + chr(0xAD)
    out1, removed1 = charwise_demo(sample1)
    sample2 = 'A' + chr(0xAD) + chr(0x3A3) + chr(0x212A)
    out2, removed2 = charwise_demo(sample2)
    return (
        out1 == 'abss' and len(out1) == 4 and removed1 == 1
        and out2 == 'a' + chr(0x3C3) + 'k' and removed2 == 1
    )


def check_b2_trace_branches():
    b3_cap_sharp = stringprep.map_table_b3(chr(0x1E9E))
    b2_cap_sharp = stringprep.map_table_b2(chr(0x1E9E))
    b3_lunate = stringprep.map_table_b3(chr(0x3F9))
    b2_lunate = stringprep.map_table_b2(chr(0x3F9))
    fw_b3 = stringprep.map_table_b3(chr(0xFF21))
    fw_b2 = stringprep.map_table_b2(chr(0xFF21))
    al_fw = stringprep.map_table_b3(chr(0xFF21))
    b_fw = stringprep.unicodedata.normalize('NFKC', al_fw)
    return (
        b3_cap_sharp == chr(0xDF) and b2_cap_sharp == 'ss'
        and b3_lunate == chr(0x3F2) and b2_lunate == chr(0x3C3)
        and ord(fw_b3) == 0xFF41 and ord(fw_b2) == 0xFF41
        and b_fw == 'a' and fw_b2 != b_fw and fw_b2 == al_fw
    )


checks = [
    ('frozen_vs_modern_emoji_category', check_emoji_frozen),
    ('space_table_c11_c12_partition', check_space_partition),
    ('control_table_c21_c22_partition', check_control_partition),
    ('b1_and_c22_overlap_zwj', check_overlap_and_sh_truth),
    ('c3_c4_c5_and_noncharacter_bounds', check_c3_c4_c5),
    ('c6_c7_c8_c9_exact_set_ranges', check_c6_to_c9_sets),
    ('bidi_d1_d2_direction_labels', check_bidi_labels),
    ('arity_sweep_16_raise_c11_false', check_arity_sweep),
    ('charwise_b1_filter_b2_map_demo', check_charwise_pipeline),
    ('b2_five_step_branch_trace_cases', check_b2_trace_branches),
]

results = []
for key, fn in checks:
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((key, ok))

assert len(results) == 10 and len({k for k, _ in results}) == 10
for key, ok in results:
    print(f"{key}={'true' if ok else 'false'}")
assert all(ok for _, ok in results)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
frozen_vs_modern_emoji_category=true
space_table_c11_c12_partition=true
control_table_c21_c22_partition=true
b1_and_c22_overlap_zwj=true
c3_c4_c5_and_noncharacter_bounds=true
c6_c7_c8_c9_exact_set_ranges=true
bidi_d1_d2_direction_labels=true
arity_sweep_16_raise_c11_false=true
charwise_b1_filter_b2_map_demo=true
b2_five_step_branch_trace_cases=true
```

进阶输出第一组三行 `frozen_vs_modern_emoji_category=true`、`space_table_c11_c12_partition=true`、`control_table_c21_c22_partition=true` 展示了「冻结版本差异」与「子表合并」两类结构性规律。`frozen_vs_modern_emoji_category=true` 对 emoji 码位 U+1F600（用 chr(0x1F600) 构造）做了三方核对：stringprep.unicodedata.category 返回字符串 Cn，现代 unicodedata.category 返回字符串 So，而 in_table_a1 对该码位返回 True、对普通字母 a 返回 False。原因在于 A.1 表的定义是「Unicode 3.2 中未分配的非非字符码点」，emoji 在 2002 年的 Unicode 3.2 里还没有被编码进去，所以按规范它属于未分配表；这说明 in_table_a1 本质是「协议指定历史版本的未分配表」，不是「码位不存在表」。`space_table_c11_c12_partition=true` 验证了空格三兄弟的互斥与并集：普通空格 U+0020 上三元组 (c11, c12, c11_c12) 精确为 (True, False, True)；表意空格 U+3000 与 NBSP U+00A0 上三元组都是 (False, True, True)——NBSP 虽然在视觉与排版上特殊，Unicode 类别同样是 Zs 空格分隔符，所以归入 c12 而非 c11。脚本对三组样本都断言了第三个布尔等于前两个的或运算且前两个不同时为 True。`control_table_c21_c22_partition=true` 对控制字符三兄弟做了对称验证：Tab 码位 chr(9)、NUL 码位 chr(0)、DEL 码位 0x7F 三者上三元组 (c21, c22, c21_c22) 全为 (True, False, True)；而非 ASCII 控制符 NEL 码位 U+0085 上精确翻转为 (False, True, True)。源码机制完全对应：c21 额外卡了 ord 小于 128 的 ASCII 门槛，c22 对码点大于等于 128 且 category 为 Cc 的直接放行，合并谓词 c21_c22 则判 category 为 Cc 或落在 c22_specials 中。

第二组三行 `b1_and_c22_overlap_zwj=true`、`c3_c4_c5_and_noncharacter_bounds=true`、`c6_c7_c8_c9_exact_set_ranges=true` 集中打破「17 个表互斥分桶」和「凭编号猜码点区间」两种迷思。`b1_and_c22_overlap_zwj=true` 选取码位 U+200C（十进制 8204，零宽非连接符）做实测：in_table_b1、in_table_c22、in_table_c21_c22 三个谓词同时返回 True，因为整数 8204 同时出现在 b1_set 与 c22_specials 两份列表里——同一个码点可以合法地同时命中多张表。这说明 StringPrep 规范里的表是处理流程中按既定顺序依次经过的检查关卡，而不是互斥的分类抽屉。该行还把软连字符 U+00AD（chr(0xAD)）在所有 17 个谓词上依次跑了一遍组成 17 元组，精确等于只有 in_table_b1 一列为 True、其余 16 列全 False 的向量，和探针真值表完全一致。`c3_c4_c5_and_noncharacter_bounds=true` 覆盖三类特殊区：C.3 判 category 等于 Co（私有使用区），U+E000 为 True 而 a 为 False；C.4 判非字符码点，U+FFFE 在 in_table_c4 为 True 且在 in_table_a1 为 False（A.1 源码显式排除了非字符，所以 U+FFFE 虽在 3.2 无普通字符语义却不归 A.1 而归 C.4），区间边界 0xFDD0 与 0xFDEF 在 c4 为 True，紧邻的 0xFDF0 在 c4 变为 False；C.5 判 category 等于 Cs（代理项），内存中构造 chr(0xD800) 判得 True 而 a 为 False，全程只断言布尔不输出该码点字符。`c6_c7_c8_c9_exact_set_ranges=true` 直接用集合相等锁死区间：c6_set 精确等于 set(range(0xFFF9, 0xFFFE))，所以替换符 U+FFFD 的 in_table_c6 为 True 而 in_table_c7 为 False——彻底纠正把 U+FFFD 塞进 C.7 的常见张冠李戴；c7_set 精确等于 0x2FF0 到 0x2FFB 闭区间 12 个码点（0x2FF0 与 0x2FFB 为 True，0x2FFC 为 False）；c8_set 含 8234 等 15 个双向控制码点（chr(8234) 为 True），c9_set 含 917505 加 96 个标签码点共 97 个整数（chr(917505) 为 True），两者对普通字母 a 均为 False。

第三组两行 `bidi_d1_d2_direction_labels=true` 与 `arity_sweep_16_raise_c11_false=true` 分别解决最容易记反的双向标签和最容易侥幸的异常假设。`bidi_d1_d2_direction_labels=true` 直接按源码条件断言：in_table_d1 判断冻结 3.2 库的 bidirectional 属性是否在 R 或 AL 中（从右向左文字），in_table_d2 判断该属性是否等于 L（从左向右文字）。实测希伯来字母 U+05D0 的 bidirectional 精确为 R，故 d1 为 True、d2 为 False；ASCII 小写 a 与大写 A 的 bidirectional 都是 L，故 d1 为 False、d2 为 True。别去猜 D.1 对应 Left 还是 Right，把 d1 记成 R/AL、d2 记成 L 就永远不会反。`arity_sweep_16_raise_c11_false=true` 则做了一次全量扫描：遍历排序后的全部 17 个 in_table_ 谓词，对长度 2 的 ab 和长度 0 的空串分别调用——除了 in_table_c11 之外的其余 16 个谓词在两种非法长度下全部抛出 TypeError（脚本计数 raise_cnt 精确等于 16），而 in_table_c11 对 ab、空串和两个空格组成的串都返回 False、只对单个普通空格返回 True。这证明 basic 里看到的 c11 特殊性不是个别输入巧合，而是 17 个谓词里唯一不调 ord、不调 category、只做字符串相等比较的函数带来的结构性例外。在编写批量包装器时，哪怕你捕获了 TypeError 做「非单字符输入兜底」，也兜不住 c11 这种返回 False 的情况——必须在入口处用 len(code) == 1 或逐字符迭代来统一保证契约。

最后一组两行 `charwise_b1_filter_b2_map_demo=true` 与 `b2_five_step_branch_trace_cases=true` 把正确用法示范与 B.2 最深层的五步分支证据放在一起。`charwise_b1_filter_b2_map_demo=true` 演示了如何对整段样本执行「先 B.1 过滤、再 B.2 映射、最后 join」的逐字符流水线：第一个样本由字符 A、b、sharp S（U+00DF）和软连字符（U+00AD）共 4 个字符组成，生成器先保留 in_table_b1 为 False 的字符，统计被删掉的字符数精确为 1（软连字符），再把保留的 A、b、sharp S 分别交给 map_table_b2，得到 a、b、ss，拼起来精确等于 4 个字符的字符串 abss；第二个样本 A 加软连字符加大写 Sigma U+03A3 加 Kelvin U+212A 同样删掉 1 个 B.1 字符，拼接结果精确等于小写 a 加普通 sigma U+03C3 加字母 k。再强调一次：这只是演示 B.1 与 B.2 组合原理的简化代码，不是完整的 IDNA 2003 nameprep。`b2_five_step_branch_trace_cases=true` 用真实样本把源码 195 到 203 行的两个返回分支全部验证了一遍。B.2 的五步是：al 等于 map_table_b3(a)；b 等于冻结库 normalize 的 NFKC(al)；bl 等于对 b 里每个字符调 map_table_b3 再 join；c 等于 NFKC(bl)；若 b 不等于 c 返回 c，否则返回 al。大写 sharp S 码位 U+1E9E 在 Unicode 3.2 之后才加入，不在 b3_exceptions 里，所以第一步 al 只是 lower 得到的普通小写 sharp S 码位 U+00DF；中间量 b 也是它；第二轮对 b 逐字符调 map_table_b3 时，U+00DF 在例外表里，被展开成 ss，于是 bl 与 c 都是 ss，b 不等于 c 触发返回 c 的分支——实测 map_table_b3 对它只给 chr(0xDF)，map_table_b2 却给了 ss。类似的还有码位 U+03F9：B.3 单独跑只映射到 0x03F2，B.2 中间 NFKC 把它变成终末 sigma 0x03C2，第二轮 B.3 再把终末 sigma 归一成 0x03C3，b 不等于 c 返回 c 完成多跳归一。而全角大写 U+FF21 走的是另一个分支：al 与 B.3 结果同为全角小写 0xFF41，NFKC 中间量 b 虽然变成了半角 a，但经过第二轮 B.3 和 NFKC 后 c 仍等于 b（两者都是 a），第五步条件 b != c 不成立，于是函数返回的是第一步保存的 al 即全角小写 0xFF41，而不是中间量 b 的半角 a——脚本直接断言了 fw_b2 != b_fw 且 fw_b2 == al_fw，用不可辩驳的实测结果解释了为什么 B.2 对全角 A 同样不输出半角 a。

## 注意事项与适用边界

- stringprep 所有表判断绑定 RFC 3454 指定的冻结 Unicode 3.2.0 库，而非现代 Unicode 库；不能拿 in_table_a1 当现代字符是否存在通用检查器，现代 emoji 会被误判成 Cn。
- 包装函数要求恰好 1 个码点的字符串入参，除 in_table_c11 只返回 False 外其余 16 个谓词与两个映射函数对多字符或空串抛 TypeError；处理文本一律用 for ch in text 逐字符迭代。
- 底层 b1_set、c6_set 等集合与 b3_exceptions 字典以整数 ord 码点为键且为可变全局对象，只读使用不要原地增删；传入 str 查询会静默漏判而不抛错，切勿写进核心逻辑。
- 正文与脚本用 chr(0xD800) 等表达式在内存构造代理、非字符或替换符码位仅用于布尔谓词验证；切勿将这些码点字符本身 print、写入 UTF-8 文件或拼进网络响应，避免编码异常或非法字节序列。

