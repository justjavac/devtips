---
title: opcode.opmap 与 opname 查表规则及分类列表避坑实战
slug: python-opcode-opmap-opname-table
summary: opcode 各分类表索引坐标系不同，has* 装整数编号而 cmp_op 是字符串元组。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-29'
publishedAt: '2026-08-29'
tags:
- python
- opcode
- bytecode
- dis
- stdlib
---

opcode 模块提供 CPython 字节码的助记符映射表、分类列表与栈效果查询函数，写静态分析器、字节码 linter 或教学解释器时应该直接查这些结构化表，而不是用正则去切 dis 打印出来的文本行。

做过 Python 反汇编的人大多熟悉 `dis.dis()` 或 `dis.get_instructions()`，前者输出给人看的排版文本，后者产出带 `.opname`、`.opcode`、`.oparg` 字段的结构化指令对象。但当你要统计一批函数里某类指令出现的频次、判断一个操作码是否携带参数、或者计算一段指令序列对求值栈的净影响时，`opcode` 模块自身的查找表才是更直接的数据源。例如要判断数值操作码是否带参数，`op in opcode.hasarg` 一次成员判断就有明确语义，完全不必先构造 `Instruction` 列表再去解析字符串。本文主线聚焦 `opcode` 模块自身的字典、列表、元组、常量与 `stack_effect` 函数，`dis` 只在进阶小节用来交叉验证表的一致性。

在 Python 3.13.10 上实测，`opcode.opname` 是长度为 268 的 `list`，下标 0 对应的助记符是 `'CACHE'`；而 `opcode.opmap` 是长度为 150 的 `dict`，把 150 个助记符名映射到互不重复的操作码整数。`opname` 比 `opmap` 长得多，是因为 `opname` 按全部数值槽位排布（覆盖未映射槽位或内部槽位区间），而 `opmap` 只收命名映射项。二者满足严格的反向索引关系：对 `opmap` 里任意键值对，把值拿到 `opname` 里按下标取，恰好还原出原键名。本机实测 `LOAD_CONST`、`LOAD_FAST`、`BINARY_OP`、`CALL`、`RETURN_VALUE` 五个常见助记符对应的编号依次是 83、85、45、53、36——这组整数在 3.13.10 完全确定，但一旦跨 Python 大版本就很可能失效，CPython 几乎每次小版本都会重排或增删操作码，业务代码必须运行时查 `opmap` 而不能把 83 硬编码成 `LOAD_CONST`。

本篇最值得记住的避坑点，是这些查表容器「看着像一回事，实际坐标系完全不同」。`hasarg`、`hasconst` 等 `has*` 家族装的全是整数操作码编号，因此用整数去 `in` 判断返回 True，用助记符字符串去 `in` 判断不报错却永远返回 False——这是一个没有任何异常提示的静默逻辑 bug。反过来，`cmp_op` 既不是 `list` 也不装整数，它是长度为 6 的字符串 `tuple`，存放 `('<' , ...)` 这类比较运算符文本，供 `COMPARE_OP` 的参数当下标去索引；而下划线开头的 `_inline_cache_entries` 字典又是以助记符字符串为键、缓存槽数为值。除此之外，`stack_effect` 的前两个参数仅限位置传参、`jump` 仅限关键字传参，传错调用形式直接抛 `TypeError`。把这些坐标系和签名约束逐一实测钉牢，你的字节码分析工具才不会出现「跑得通但算错」的隐患。

## 操作与核心参数

下面这段核心代码全部在内存中完成、不触碰磁盘文件，演示 `opname` 与 `opmap` 规模、五个助记符本机编号、`hasconst` 数值与字符串成员判断差异、`hasjabs` 空表以及 `cmp_op` 元组类型。

后半段调用 `stack_effect` 计算基础与随 `oparg` 变化的净栈值，查询 `_inline_cache_entries` 配额，再用 `dis.get_instructions` 交叉验证 `opname` 查表与 `hasarg` 成员关系两条一致性不变量。输出均为固定短行。

```python
import dis
import opcode

LC = opcode.opmap['LOAD_CONST']
PT = opcode.opmap['POP_TOP']
RV = opcode.opmap['RETURN_VALUE']


def sample_fn(a, b):
    c = a + b
    return c + 1


keys5 = ['LOAD_CONST', 'LOAD_FAST', 'BINARY_OP', 'CALL', 'RETURN_VALUE']
ins = list(dis.get_instructions(sample_fn))
ice = opcode._inline_cache_entries
vals = list(opcode.opmap.values())

print('opname_len_and_first:', len(opcode.opname), opcode.opname[0])
print('opmap_len_and_five_codes:', len(opcode.opmap), [opcode.opmap[k] for k in keys5])
print('roundtrip_and_unique_ok:', all(opcode.opname[v] == k for k, v in opcode.opmap.items()) and len(set(vals)) == len(vals))
print('hasconst_num_vs_str:', LC in opcode.hasconst, 'LOAD_CONST' in opcode.hasconst)
print('hasjabs_and_hasjrel_len:', len(opcode.hasjabs), len(opcode.hasjrel))
print('cmp_op_tuple_and_first:', isinstance(opcode.cmp_op, tuple), opcode.cmp_op[0])
print('stack_effect_lc_pt_rv:', opcode.stack_effect(LC), opcode.stack_effect(PT), opcode.stack_effect(RV))
print('call_se_oparg0_and_2:', opcode.stack_effect(opcode.opmap['CALL'], 0), opcode.stack_effect(opcode.opmap['CALL'], 2))
print('ice_load_attr_and_const_get:', ice.get('LOAD_ATTR'), ice.get('LOAD_CONST'))
print('dis_crosscheck_ok:', all(opcode.opname[i.opcode] == i.opname for i in ins) and all((i.opcode in opcode.hasarg) == (i.oparg is not None) for i in ins))
```

| 本机 Python 3.13.10 实测要点 | 类型、默认值与坐标系 | 本机 Python 3.13.10 实测要点 |
|---|---|---|
| `opmap` | `dict`，助记符字符串映射到操作码整数，本机共 150 项 | 值互不重复且都小于 `len(opname)`；反查用 `opname[opmap[name]]` 精确回到原名 |
| `opname` | `list`，按下标索引操作码整数返回助记符字符串，长度 268 | 下标 0 精确为 `CACHE`；长度大于 `opmap` 因为覆盖全部数值槽位区间 |
| `hasarg` / `hasconst` | `list` of `int`，元素是带参数的操作码编号，分别长 99 与 3 | 必须写数值 `in` 列表做成员判断；用助记符字符串查会得到静默 False |
| `hasjrel` / `hasjabs` / `hasjump` | `list` of `int` 相对跳转、绝对跳转与总跳转分类表 | `hasjabs` 为空列表长度 0；`hasjrel` 与 `hasjump` 长度均为 11 且集合相等 |
| `cmp_op` | `tuple` of `str`，长度 6，供比较指令参数当下标索引 | 首元素为 `<` 且包含 ==；完整元组为 `<`、<=、==、!=、`>`、>= |
| `EXTENDED_ARG` / `HAVE_ARGUMENT` | 两个 `int` 常量，本机值分别为 71 与 44 | 编号大于 44 的命名操作码有 106 个但 `hasarg` 只有 99 项，阈值比较不能替代成员判断 |
| `stack_effect(op, oparg, ...)` | 栈效果查询函数，前两参仅限位置，`jump` 仅限关键字传参 | 返回净栈变化 `int`；`oparg` 影响 `CALL` 等指令结果，非法编号抛 `ValueError` |
| `_inline_cache_entries` | `dict`，键为助记符 `str`、值为缓存槽数 `int`，长度 19 | `LOAD_ATTR` 配额 9、`LOAD_GLOBAL` 4；`.get` 查无缓存项返回 `None` 不抛错 |

## 编写不依赖反汇编文本的函数指令统计器

假设你要为一个代码质量工具开发「函数指令特征扫描器」，输入一批 Python 函数对象，输出每个函数里常量加载指令占比、带参指令比例、条件或相对跳转指令数量，以及粗略的求值栈净变化趋势，用来发现极端膨胀的函数或作为编译原理课程的教学演示数据。最偷懒的做法是调用 `dis.dis(fn)` 捕获屏幕字符串再按空格切列，但 `dis` 输出里夹杂行号、字节偏移、箭头跳转标记、`>>` 标签和换行格式，Python 3.13 又会把相邻局部变量加载合并成类似 `LOAD_FAST_LOAD_FAST` 的超指令，文本切列规则只要版本微调就会错位。改用 `opcode` 查表配合 `dis.get_instructions` 迭代器取数值字段，整条链路不碰任何人类可读文本。

具体实现可以分四步落地。第一步在模块初始化时一次性准备好快速查找结构：用 `opcode.opmap['LOAD_CONST']` 取出常量加载的当前版本编号，再用 `frozenset(opcode.hasarg)` 和 `frozenset(opcode.hasconst)` 把整数列表转成只读哈希集合。虽然本机 `hasarg` 只有 99 个元素，单次 `in` 列表扫描最多比较 99 次看起来不快也不慢，但扫描全项目几千个函数时，把 O(n) 线性列表查找换成 O(1) 集合查找是标准工程习惯，而且 `frozenset` 不可变，避免分析过程中被意外篡改。本机进阶脚本已经验证了 `frozenset(opcode.hasarg)` 的长度同为 99，并且对所有数值槽位的成员判断与原始 `hasarg` 列表完全一致。

第二步遍历指令并严格区分「哪些表用整数查、哪些表用下标取」。对每条非 `CACHE` 指令，判断参数携带情况用 `ins.opcode in hasarg_set`（进阶交叉验证里这一判断与非缓存指令的 `ins.oparg is not None` 在样本 8 条指令上 100% 等价）；做常量加载分类时把 `ins.opcode` 与 `hasconst` 里的整数编号比较，而不是拿 `ins.opname` 字符串去 `hasconst` 里找。碰到 `COMPARE_OP` 时它的参数 `arg` 是小整数，要得到人类可读比较运算符必须写 `opcode.cmp_op[ins.arg]` 用下标去元组里取字符串，而不是写 `opname in cmp_op`。如果还要计算 `stack_effect`，记得第一个参数传数值操作码、第二个参数传 `oparg`（仅限位置传参），需要指定控制流分支时写关键字参数 jump=...，并对可能超出合法定义范围的原始字节码数值捕获 `ValueError`。 第三步在输出报告时明确标注 Python 版本。你可以把 `'LOAD_CONST': 83` 之类的本机实测映射放进测试夹具里断言当前环境，同时在文档里注明这些编号来自 Python 3.13.10；一旦用户把工具跑在 3.12 或 3.14 上，编号断言可能失败但查表逻辑本身无需改动——只要你的业务统计始终调用 `opcode.opmap.get(name)` 取运行时编号、用 `opcode.opname.get` 不可行（`opname` 是列表，越界会抛 `IndexError`，对列表应先确认下标范围或用 0 <= op < len(opcode.opname) 判断），程序就能跟随当前解释器自动适配。对于跳转偏移、内联缓存槽这类跟大版本强绑定的细节，也不要照搬旧教程的绝对跳转假设：本机 `hasjabs` 已经是空列表，所有跳转都在 `hasjrel` 这套相对偏移坐标里。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import opcode

results = []


def run_case(key, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))


def case_public_names():
    names = sorted(n for n in dir(opcode) if not n.startswith('_'))
    expected = [
        'EXTENDED_ARG', 'HAVE_ARGUMENT', 'MIN_INSTRUMENTED_OPCODE', 'cmp_op',
        'hasarg', 'hascompare', 'hasconst', 'hasexc', 'hasfree', 'hasjabs',
        'hasjrel', 'hasjump', 'haslocal', 'hasname', 'i', 'op', 'opmap',
        'opname', 'stack_effect',
    ]
    return names == expected and callable(opcode.stack_effect) and isinstance(opcode.cmp_op, tuple)


def case_table_sizes():
    return (
        type(opcode.opname) is list
        and len(opcode.opname) == 268
        and opcode.opname[0] == 'CACHE'
        and type(opcode.opmap) is dict
        and len(opcode.opmap) == 150
        and 'CACHE' in opcode.opmap
        and isinstance(opcode.opmap['CACHE'], int)
    )


def case_five_codes():
    keys = ['LOAD_CONST', 'LOAD_FAST', 'BINARY_OP', 'CALL', 'RETURN_VALUE']
    vals = [opcode.opmap[k] for k in keys]
    return vals == [83, 85, 45, 53, 36] and all(isinstance(v, int) for v in vals)


def case_bidirectional():
    return (
        all(opcode.opname[v] == k for k, v in opcode.opmap.items())
        and max(opcode.opmap.values()) < len(opcode.opname)
        and len(set(opcode.opmap.values())) == len(opcode.opmap)
        and opcode.opname[opcode.opmap['LOAD_CONST']] == 'LOAD_CONST'
        and len(opcode.opname) > len(opcode.opmap)
    )


def case_hasarg_ints():
    return (
        isinstance(opcode.hasarg, list)
        and len(opcode.hasarg) == 99
        and all(isinstance(x, int) and not isinstance(x, bool) for x in opcode.hasarg)
        and len(set(opcode.hasarg)) == len(opcode.hasarg)
    )


def case_hasconst_coords():
    names = [opcode.opname[i] for i in opcode.hasconst]
    return (
        isinstance(opcode.hasconst, list)
        and len(opcode.hasconst) == 3
        and names == ['LOAD_CONST', 'RETURN_CONST', 'INSTRUMENTED_RETURN_CONST']
        and (opcode.opmap['LOAD_CONST'] in opcode.hasconst)
        and ('LOAD_CONST' not in opcode.hasconst)
        and (opcode.opmap['LOAD_CONST'] in opcode.hasarg)
        and (opcode.opmap['POP_TOP'] not in opcode.hasarg)
    )


def case_jump_and_other_lists():
    return (
        opcode.hasjabs == []
        and type(opcode.hasjabs) is list
        and len(opcode.hasjrel) == 11
        and len(opcode.hasjump) == 11
        and set(opcode.hasjump) == set(opcode.hasjrel)
        and len(opcode.hasname) == 17
        and len(opcode.haslocal) == 10
        and len(opcode.hasfree) == 5
        and len(opcode.hascompare) == 1
    )


def case_cmp_op_tuple():
    return (
        isinstance(opcode.cmp_op, tuple)
        and len(opcode.cmp_op) == 6
        and opcode.cmp_op == ('<', '<=', '==', '!=', '>', '>=')
        and opcode.cmp_op[0] == '<'
        and '==' in opcode.cmp_op
        and all(isinstance(x, str) for x in opcode.cmp_op)
    )


def case_threshold_constants():
    return (
        isinstance(opcode.EXTENDED_ARG, int)
        and opcode.EXTENDED_ARG == 71
        and opcode.opname[opcode.EXTENDED_ARG] == 'EXTENDED_ARG'
        and isinstance(opcode.HAVE_ARGUMENT, int)
        and opcode.HAVE_ARGUMENT == 44
        and opcode.HAVE_ARGUMENT not in opcode.hasarg
        and min(opcode.hasarg) == 45
        and sum(1 for v in opcode.opmap.values() if v > opcode.HAVE_ARGUMENT) == 106
        and opcode.opmap['POP_BLOCK'] > opcode.HAVE_ARGUMENT
        and opcode.opmap['POP_BLOCK'] not in opcode.hasarg
    )


def case_stack_effect_basics():
    return (
        opcode.stack_effect(opcode.opmap['LOAD_CONST']) == 1
        and opcode.stack_effect(opcode.opmap['POP_TOP']) == -1
        and opcode.stack_effect(opcode.opmap['RETURN_VALUE']) == -1
        and all(
            isinstance(opcode.stack_effect(opcode.opmap[n]), int)
            for n in ('LOAD_CONST', 'POP_TOP', 'RETURN_VALUE')
        )
    )


run_case('public_names_sorted_exact', case_public_names)
run_case('opname_opmap_lengths_and_cache', case_table_sizes)
run_case('five_mnemonic_codes_exact', case_five_codes)
run_case('bidirectional_lookup_consistent', case_bidirectional)
run_case('hasarg_list_ints_lengths', case_hasarg_ints)
run_case('hasconst_membership_coordinate_trap', case_hasconst_coords)
run_case('hasjrel_full_hasjabs_empty', case_jump_and_other_lists)
run_case('cmp_op_tuple_strings_exact', case_cmp_op_tuple)
run_case('extended_arg_and_have_arg_threshold', case_threshold_constants)
run_case('stack_effect_basic_three_values', case_stack_effect_basics)

assert len(results) == 10 and len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
if not all(v for _, v in results):
    raise SystemExit(1)
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_names_sorted_exact=true
opname_opmap_lengths_and_cache=true
five_mnemonic_codes_exact=true
bidirectional_lookup_consistent=true
hasarg_list_ints_lengths=true
hasconst_membership_coordinate_trap=true
hasjrel_full_hasjabs_empty=true
cmp_op_tuple_strings_exact=true
extended_arg_and_have_arg_threshold=true
stack_effect_basic_three_values=true
```

![opcode.opmap 与 opname 查表规则及分类列表避坑实战 终端实测输出截图](/images/python-opcode-opmap-opname-table-output.png)

basic 脚本全部在内存中完成 10 项断言，零文件写入，覆盖 `opcode` 公开符号清单、双向映射表规模与整数不变量、分类列表元素类型以及 `stack_effect` 基础数值。第一行 `public_names_sorted_exact=true` 断言把 `dir(opcode)` 过滤掉下划线开头名字后的 19 个非私有公开名排序后与固定列表完全相等。这份列表里除了熟悉的 `opmap`、`opname`、`cmp_op` 与各个 `has*` 之外，还有全大写的 `EXTENDED_ARG`、`HAVE_ARGUMENT`、`MIN_INSTRUMENTED_OPCODE`，以及两个极短的名字 `i` 和 `op`。后两者不必深入展开，但写「公开表清单」断言时不能漏掉它们，否则 `dir` 过滤结果就会多出两个元素。注意 `_inline_cache_entries` 以单下划线开头，因此不会出现在这份非下划线过滤清单中，但用 `hasattr(opcode, '_inline_cache_entries')` 检查确实存在。

第二到第四行验证核心映射结构。`opname_opmap_lengths_and_cache=true` 确认 `opcode.opname` 类型严格为 `list`、长度 268、首元素 `'CACHE'`，`opcode.opmap` 类型严格为 `dict`、长度 150，并且 `'CACHE' in opcode.opmap` 为真、其值是 `int`（实测为 0）。`five_mnemonic_codes_exact=true` 断言 `['LOAD_CONST', 'LOAD_FAST', 'BINARY_OP', 'CALL', 'RETURN_VALUE']` 五个键依次查 `opmap` 得到的整数列表精确等于 `[83, 85, 45, 53, 36]`，且每个元素都是 `int`。`bidirectional_lookup_consistent=true` 一次性验证了三条双向一致性不变量：对所有 `opmap` 键值对都有 `opname[v]` 等于键名 `k`；最大映射值小于 `len(opname)`（所有编号都是合法下标）；`set(opmap.values())` 去重后的元素个数等于 `opmap` 长度 150（助记符与编号一一对应，反查无歧义）。这三条合起来才是安全互查的数学基础。

`hasarg_list_ints_lengths=true` 与 `hasconst_membership_coordinate_trap=true` 钉死了最容易写出静默 bug 的坐标系问题。`hasarg` 是 `list`，长度精确 99，里面每个元素都是 `int`（脚本特意排除了 `bool` 子类干扰）且无重复值（集合化后仍是 99 个）。`hasconst` 同样是 `list`，长度只有 3，把这 3 个整数下标拿到 `opname` 里反查助记符，精确得到 `['LOAD_CONST', 'RETURN_CONST', 'INSTRUMENTED_RETURN_CONST']`——也就是说在 3.13.10 中只有这 3 种操作码从常量池取参数，`RETURN_VALUE` 并不在其中。实测成员判断结果形成鲜明反差：把 `opmap['LOAD_CONST']`（整数 83）放进 `hasconst` 判断返回 True，把字符串 `'LOAD_CONST'` 放进 `hasconst` 判断返回 False。Python 的 `in` 运算符只做元素相等性比较，元素类型不匹配时安静地返回 `False` 而不抛任何异常，所以字符串误查能一路通过测试之外的手工冒烟而埋下逻辑错误。同一行还验证了 `LOAD_CONST` 在 `hasarg` 中而 `POP_TOP` 不在 `hasarg` 中（`POP_TOP` 编号为 32，无参数）。

`hasjrel_full_hasjabs_empty=true` 用列表长度讲清了 Python 3.11 以来跳转模型的演进：在 Python 3.10 及更早时代还有绝对跳转指令，而本机 `opcode.hasjabs` 是精确为空的 `list`（长度 0），`hasjrel` 与 `hasjump` 长度则都是 11 且两者转成集合后完全相等。换句话说，当前版本常规命名跳转指令全部属于相对偏移跳转（成员包括 `FOR_ITER`、`JUMP_FORWARD`、`JUMP_BACKWARD`、各 `POP_JUMP_IF_*` 与 `SEND` 等 11 个名字）。该行还核对了 `hasname` 长 17、`haslocal` 长 10、`hasfree` 长 5、`hascompare` 长 1（唯一成员反查助记符为 `COMPARE_OP`）。`cmp_op_tuple_strings_exact=true` 确认 `cmp_op` 是 `tuple` 而非 `list`，长度 6，完整内容按顺序精确等于 `('<' , ...)` 展开后的六个字符串 ('<', '<=', '==', '!=', '>', '>=')，索引 0 是 `'<'` 且 '==' in opcode.cmp_op 为真。它是给 `COMPARE_OP` 的整数 `arg` 当下标索引用的查找表，坐标是「小整数 `arg` 下标映射到运算符字符串」，跟 `has*` 的「操作码编号成员映射到布尔」完全不同。

最后两行聚焦常量与基础栈效果。`extended_arg_and_have_arg_threshold=true` 断言 `EXTENDED_ARG` 是 `int` 且值精确为 71，`opname[71]` 反查正好回到 `'EXTENDED_ARG'`；`HAVE_ARGUMENT` 也是 `int` 且值为 44，但 44 本身不在 `hasarg` 中（`opname[44]` 在本机是 `'WITH_EXCEPT_START'`），`hasarg` 的最小元素是 45。更关键的是统计对比：当前 `opmap` 中编号大于 44 的命名操作码共有 106 个，而 `hasarg` 只有 99 个成员——编号大于阈值却不带参数的指令确实存在（例如 `POP_BLOCK` 编号 263 大于 44，却不在 `hasarg` 中）。这组数字直接否定了死背阈值常量做比较的做法，判断带参与否唯一稳妥的标准是 `op in opcode.hasarg`。收尾的 `stack_effect_basic_three_values=true` 确认 `stack_effect` 对 `LOAD_CONST`、`POP_TOP`、`RETURN_VALUE` 分别返回 `int` 整数 1、-1、-1：压入一个常量净增 1，弹出栈顶净减 1，返回指令弹出一个返回值使当前帧求值栈净减 1。

## 常见报错与排查对照

下表整理了查 `opcode` 表与调用 `stack_effect` 时最常见的误用现象、触发原因与对应的正确写法，覆盖跨版本硬编码、元素坐标系混淆与参数传递约束三类问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把编号 83 写死当 `LOAD_CONST` 导致跨版本失效 | CPython 小版本会重排字节码编号，83 只是 3.13.10 本机实测值 | 运行时用 `opcode.opmap` 按助记符名取编号，用 `opname` 按下标反查 |
| 用字符串查 `hasarg` 永远得到 False | `hasarg` 等列表装的是整数编号而不是助记符字符串 | 先经 `opmap` 转成整数编号再做 `in` 成员判断，或把 `hasarg` 转 `frozenset` |
| 用操作码数值当下标去索引 `cmp_op` 报越界 | `cmp_op` 是按小整数参数 `arg`（0 到 5）索引的运算符元组 | 对 `COMPARE_OP` 用 `cmp_op[arg]` 取运算符字符串，不要用操作码编号索引 |
| 用整数编号索引 `_inline_cache_entries` 抛 `KeyError` | 该字典键是助记符字符串（如 `LOAD_ATTR`）而不是整数编号 | 先由 `opname[op]` 得到助记符字符串再用 `.get(name, 0)` 查询缓存槽数 |
| 对 `stack_effect` 用 opcode= 关键字传参抛 `TypeError` | 签名中第一个参数在斜杠 `/` 左侧，属于仅限位置参数 | 把操作码编号作为第一个位置参数直接传入，不写形参名关键字 |
| 把 `jump` 当第三个位置参数传入抛 `TypeError` | `jump` 在星号 `*` 右侧，属于仅限关键字参数 | 需要指定跳转分支时显式写关键字形式 jump=True 或 jump=False |
| 把越界或未定义操作码编号传给 `stack_effect` 抛 `ValueError` | 传入负数或超过合法定义范围的操作码编号（如 255、999） | 静态解析原始字节时捕获 `ValueError`，或用 0 <= op < len(opname) 配合表判断 |

## 栈效果传参约束与内联缓存配额表实测

adv 脚本在纯内存中深挖 `stack_effect` 的签名与参数边界：哪些参数仅限位置或关键字、`oparg` 如何改变 `CALL` 与 `BUILD_LIST` 的栈效果、`jump` 真正影响哪些指令，以及非法编号抛出的异常类型。

随后验证 `hasarg` 转 `frozenset` 的等价性、内联缓存字典的键类型与配额差异，并用 `dis.get_instructions` 交叉核对表一致性。

```python
import dis
import inspect
import opcode


def sample_fn(a, b):
    c = a + b
    return c + 1


results = []


def run_case(key, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))


def case_stack_effect_sig():
    return str(inspect.signature(opcode.stack_effect)) == '(opcode, oparg=None, /, *, jump=None)'


def case_kw_and_pos_errors():
    ok_kw = False
    try:
        opcode.stack_effect(opcode=opcode.opmap['LOAD_CONST'])
    except TypeError:
        ok_kw = True
    ok_pos3 = False
    try:
        opcode.stack_effect(opcode.opmap['LOAD_CONST'], None, True)
    except TypeError:
        ok_pos3 = True
    return ok_kw and ok_pos3


def case_call_oparg_effect():
    op_call = opcode.opmap['CALL']
    return (
        opcode.stack_effect(op_call, 0) == -1
        and opcode.stack_effect(op_call, 2) == -3
        and opcode.stack_effect(op_call) == opcode.stack_effect(op_call, 0)
        and opcode.stack_effect(op_call, None) == -1
    )


def case_build_list_oparg():
    op_bl = opcode.opmap['BUILD_LIST']
    return (
        opcode.stack_effect(op_bl, 0) == 1
        and opcode.stack_effect(op_bl, 2) == -1
        and opcode.stack_effect(op_bl) == 1
    )


def case_jump_kw_semantics():
    op_sc = opcode.opmap['SETUP_CLEANUP']
    op_pj = opcode.opmap['POP_JUMP_IF_FALSE']
    exc_names = [opcode.opname[i] for i in opcode.hasexc]
    return (
        opcode.stack_effect(op_sc, 0, jump=True) == 2
        and opcode.stack_effect(op_sc, 0, jump=False) == 0
        and opcode.stack_effect(op_pj, 0, jump=True) == -1
        and opcode.stack_effect(op_pj, 0, jump=False) == -1
        and exc_names == ['SETUP_CLEANUP', 'SETUP_FINALLY', 'SETUP_WITH']
    )


def case_invalid_op_value_error():
    oks = []
    for bad in (999, -1, 255):
        try:
            opcode.stack_effect(bad)
            oks.append(False)
        except ValueError:
            oks.append(True)
        except Exception:
            oks.append(False)
    return all(oks) and opcode.stack_effect(0) == 0


def case_frozenset_mirror():
    s_arg = frozenset(opcode.hasarg)
    return (
        isinstance(s_arg, frozenset)
        and len(s_arg) == 99
        and all((op in s_arg) == (op in opcode.hasarg) for op in range(len(opcode.opname)))
    )


def case_inline_cache_shape():
    ice = opcode._inline_cache_entries
    expected_top6 = [
        ('BINARY_OP', 1), ('BINARY_SUBSCR', 1), ('CALL', 3),
        ('COMPARE_OP', 1), ('CONTAINS_OP', 1), ('FOR_ITER', 1),
    ]
    return (
        hasattr(opcode, '_inline_cache_entries')
        and isinstance(ice, dict)
        and len(ice) == 19
        and all(isinstance(k, str) and isinstance(v, int) for k, v in ice.items())
        and sorted(ice.items())[:6] == expected_top6
    )


def case_inline_cache_lookup():
    ice = opcode._inline_cache_entries
    raised = False
    try:
        ice['LOAD_CONST']
    except KeyError:
        raised = True
    return (
        ice.get('LOAD_ATTR') == 9
        and ice.get('LOAD_GLOBAL') == 4
        and ice.get('LOAD_CONST') is None
        and ('LOAD_CONST' not in ice)
        and raised
        and 'LOAD_ATTR' in ice
    )


def case_dis_crosscheck():
    ins = list(dis.get_instructions(sample_fn))
    ins_c = list(dis.get_instructions(sample_fn, show_caches=True))
    cache_named = sum(1 for i in ins_c if i.opname == 'CACHE')
    fields_ok = all(
        all(hasattr(i, f) for f in ('opname', 'opcode', 'oparg', 'arg', 'argval', 'offset'))
        for i in ins
    )
    return (
        len(ins) == 8
        and all(opcode.opname[i.opcode] == i.opname for i in ins)
        and all((i.opcode in opcode.hasarg) == (i.oparg is not None) for i in ins if i.opname != 'CACHE')
        and fields_ok
        and len(ins_c) == 8
        and cache_named == 0
    )


run_case('stack_effect_signature_exact', case_stack_effect_sig)
run_case('stack_effect_kwarg_and_pos3_type_error', case_kw_and_pos_errors)
run_case('stack_effect_call_oparg_sensitive', case_call_oparg_effect)
run_case('stack_effect_build_list_oparg_sensitive', case_build_list_oparg)
run_case('stack_effect_jump_kw_on_hasexc', case_jump_kw_semantics)
run_case('stack_effect_invalid_op_value_error', case_invalid_op_value_error)
run_case('hasarg_frozenset_mirror_equiv', case_frozenset_mirror)
run_case('inline_cache_dict_str_keys_top6', case_inline_cache_shape)
run_case('inline_cache_get_vs_index', case_inline_cache_lookup)
run_case('dis_instructions_crosscheck_tables', case_dis_crosscheck)

assert len(results) == 10 and len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
if not all(v for _, v in results):
    raise SystemExit(1)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
stack_effect_signature_exact=true
stack_effect_kwarg_and_pos3_type_error=true
stack_effect_call_oparg_sensitive=true
stack_effect_build_list_oparg_sensitive=true
stack_effect_jump_kw_on_hasexc=true
stack_effect_invalid_op_value_error=true
hasarg_frozenset_mirror_equiv=true
inline_cache_dict_str_keys_top6=true
inline_cache_get_vs_index=true
dis_instructions_crosscheck_tables=true
```

前两项 `stack_effect_signature_exact=true` 与 `stack_effect_kwarg_and_pos3_type_error=true` 把函数调用的语法边界用签名与异常双重钉死。`inspect.signature(opcode.stack_effect)` 字符串精确等于 '(opcode, oparg=None, /, *, jump=None)'：斜杠 `/` 位于 `oparg` 之后，说明排在它前面的 `opcode` 与 `oparg` 两个参数都是仅限位置参数（positional-only）；星号 `*` 位于 `jump` 之前，说明 `jump` 是仅限关键字参数（keyword-only）。实测把第一个形参名当关键字写 opcode.stack_effect(opcode=...) 会立刻抛 `TypeError`（这里不会跟模块名冲突出错是因为模块函数内部用自己的形参名接收，但用户代码里局部变量名叫 `opcode` 会遮蔽模块本身，建议自己变量用 `op` 或 `op_code` 命名）。同样，试图把第三个参数按位置硬塞进去调用 `stack_effect(op, None, True)` 也抛 `TypeError`。写调用代码时记住口诀：操作码和参数值按位置给，跳转方向写 jump= 关键字。

`stack_effect_call_oparg_sensitive=true` 与 `stack_effect_build_list_oparg_sensitive=true` 证明 `oparg` 绝不是摆设，省略它与传具体数值可能得到不同结果。对 `CALL` 指令（本机 `opmap['CALL']` 为 53），传 `oparg` 为 0 时净栈效果是 -1，传 `oparg` 为 2 时净栈效果变成 -3——函数调用要从栈上消费掉可调用对象以及对应数量的参数再压回结果，参数个数直接改变净减项。省略 `oparg`（默认 `None`）与显式传 `None` 时结果都是 -1，与传 0 相同，说明该指令在 `oparg` 缺省为 `None` 时按 0 个位置参数档位的语义计算。再看 `BUILD_LIST`：传 `oparg` 为 0 时净栈效果是 +1（不弹元素、压入一个空列表），传 `oparg` 为 2 时净栈效果是 -1（弹出 2 个元素合成 1 个列表，净减 1），省略 `oparg` 时同样返回 1。因此如果你写的是估算一段连续字节码栈平衡的静态分析器，必须把指令真实的 `oparg` 传进 `stack_effect`，而不是所有指令都图省事只传第一个参数。

`stack_effect_jump_kw_on_hasexc=true` 给出了关于 `jump` 参数最诚实、最准确的实测结论。在 3.13.10 中扫描所有含 `JUMP` 字样的助记符并不能看到 jump=True 与 jump=False 返回不同值，真正出现差异的是异常处理建立指令家族——也就是 `hasexc` 列表对应的成员。本机把 `hasexc` 里的整数编号用 `opname` 反查，精确得到名字列表 `['SETUP_CLEANUP', 'SETUP_FINALLY', 'SETUP_WITH']`（与 `hasexc` 长度 3 对应）。以 `SETUP_CLEANUP` 为例，stack_effect(op_sc, 0, jump=True) 返回整数 2，而 jump=False 返回 0：这里的 `jump` 参数反映的是是否沿异常处理器接管控制流这一分支进入后续执行时的栈效应差异（进入异常处理路径时栈上需要保留异常处理块相关信息）。与此同时，常见条件跳转 `POP_JUMP_IF_FALSE` 在 jump=True 与 jump=False 下返回值都是 -1（两种去向都要先弹出栈顶条件值），而 `JUMP_FORWARD` 在 jump=True 与 jump=False 下都是 0。所以写分析器时不要凭助记符里有没有 `JUMP` 去猜 `jump` 的影响方向，直接按具体指令调 `stack_effect` 拿结果最稳。

`stack_effect_invalid_op_value_error=true` 和 `hasarg_frozenset_mirror_equiv=true` 覆盖了健壮性与查找效率两个工程点。向 `stack_effect` 分别传入 999、-1、255 这三个超出有效定义范围的整数时，三次都捕获到精确的 `ValueError`（脚本同时确认它们不是被当成通用 `Exception` 蒙混过关，并且没有捕获到非 `ValueError` 分支——循环里非 `ValueError` 会直接记失败），而传入 0（对应 `CACHE` 槽位）返回整数 0。如果你在做不受信任的原始字节流扫描，单凭「字节值在 0 到 255 之间」不能保证 `stack_effect` 接受该编号，比如 255 在本机就会抛 `ValueError`，必须捕获 `ValueError` 或先核对表。`hasarg_frozenset_mirror_equiv=true` 则验证把 99 个元素的 `hasarg` 转成 `frozenset` 后类型为 `frozenset`、长度仍为 99，并且遍历 `range(len(opcode.opname))` 的全部 268 个下标整数，逐个核对 `op in s_arg` 与 `op in opcode.hasarg` 的真假值 100% 一致——集合化只是改变底层查找数据结构提升速度，不改变任何成员语义。

中间两项 `inline_cache_dict_str_keys_top6=true` 与 `inline_cache_get_vs_index=true` 讲清自适应解释器的内联缓存配额表。`_inline_cache_entries` 存在且是 `dict`，长度精确为 19，遍历确认所有键都是 `str`、所有值都是 `int`。请注意这里的键坐标跟 `hasarg` 又反过来了：`hasarg` 列表里装整数操作码编号，而 `_inline_cache_entries` 的键是助记符名字字符串！对 `ice.items()` 排序后的前 6 项精确等于 `[('BINARY_OP', 1), ('BINARY_SUBSCR', 1), ('CALL', 3), ('COMPARE_OP', 1), ('CONTAINS_OP', 1), ('FOR_ITER', 1)]`。典型配额查询方面，`ice.get('LOAD_ATTR')` 返回 9（属性访问预留最多缓存代码单元槽位），`ice.get('LOAD_GLOBAL')` 返回 4，而 `LOAD_CONST` 不使用内联缓存，不在该表中，所以 `ice.get('LOAD_CONST')` 安静地返回 `None` 且 `'LOAD_CONST' not in ice` 为真。若改用直接下标 `ice['LOAD_CONST']` 则会抛出 `KeyError`（脚本在 `try/except KeyError` 中专门验证了确实抛出该异常）。对直接手撸 `co_code` 字节游标的解析器而言，理解这张表至关重要：Python 3.11+ 在 `co_code` 流里为特定指令预留了固定数量的缓存代码单元，如果你按一条指令占一个代码单元（或只按自己猜的宽度）顺序步进而不跳过这些缓存槽，就会把后面缓存里的数据误读成新的操作码编号导致整条流错位。最后提醒一句：该名字以单下划线开头，按 Python 惯例属于内部细节表，跨大版本升级时应核对它在目标版本的键集合与配额是否变化。

收尾的 `dis_instructions_crosscheck_tables=true` 用固定样本函数 `sample_fn(a, b)`（函数体为计算 c = a + b 再返回 `c + 1`）验证了 `dis` 与 `opcode` 同源。默认 `list(dis.get_instructions(sample_fn))` 长度精确为 8，这 8 条指令的数值字段 `i.opcode` 逐个拿到 `opcode.opname[i.opcode]` 查表，结果与 `Instruction` 自带的字符串字段 `i.opname` 全部相等；对每个非 `CACHE` 指令（这 8 条里实际 `CACHE` 命名指令数为 0，非缓存子集就是全部 8 条），判断「`i.opcode in opcode.hasarg`」与判断「`i.oparg is not None`」的真假完全一致；`Instruction` 上 `opname`、`opcode`、`oparg`、`arg`、`argval`、`offset` 六个常用属性全部存在。

探针展开这 8 条指令还能看到一个 3.13 特有的细节：其中包含一条 `LOAD_FAST_LOAD_FAST`（编号 88，`oparg` 为 1，`argval` 是元组 `('a', 'b')`），它把两个局部变量加载合并成了一条超指令——这正是老版本手写 `LOAD_FAST` 序列经验在 3.13 失效的鲜活例子，也说明为什么必须用运行时表查而不是死背指令序列。该断言还如实记录了一个反直觉点：对这一样本调用 list(dis.get_instructions(sample_fn, show_caches=True)) 返回长度同样是 8，其中 opname == 'CACHE' 的条数实测为 0（而不是旧经验猜测的大于 0），本机 `Instruction` 的 `_fields` 元组中包含专门的 `cache_info` 字段。因此写涉及缓存展示的断言时，不要凭「传了 show_caches=True 就一定会多出 `opname` 为 `CACHE` 的行」这种未经实测的假设去写死断言。

## 注意事项与适用边界

- `opmap` 的具体数值与 `opname` 长度随 CPython 版本显著变化：本篇的 83、85、45、53、36 与长度 268、150 只对 Python 3.13.10 成立，跨版本工具必须运行时查表。
- `hasarg` 等列表装整数编号，字符串查 `in` 不报错却恒为 `False`；`cmp_op` 按小整数 `arg` 索引取字符串，`inline_cache` 字典又是字符串键，三者坐标系不能混用。
- `HAVE_ARGUMENT` 为 44 但自身不在 `hasarg` 中，编号大于 44 的命名操作码有 106 个而 `hasarg` 只有 99 个，不要用阈值大小比较替代 `op in opcode.hasarg` 成员测试。
- `stack_effect` 前两参仅限位置、`jump` 仅限关键字，对未定义编号抛 `ValueError`；`_inline_cache_entries` 带单下划线属内部命名约定，解析 `co_code` 时务必正确跳过缓存槽。

