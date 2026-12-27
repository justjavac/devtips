---
title: keyword 硬软关键字实测：kwlist 与 compile 边界
slug: python-keyword-hard-soft-kwlist-identifiers
summary: 35 个硬关键字不可赋值，4 个软关键字依上下文可兼任普通标识符。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-03'
publishedAt: '2026-09-03'
tags:
- python
- keyword
- syntax
- identifiers
---

keyword 模块把 Python 的硬关键字与软关键字分成两份名单暴露出来，理解它们不是简单的禁用词表差异而是语法解析上下文差异，才能在代码生成与标识符校验里既不误杀合法名字也不漏掉语法错误。

在 Python 3.13 中，硬关键字共 35 个，涵盖 if、for、while、class、def、return，以及首字母大写的保留常量 True、False、None 和早已成为正式保留字的 async、await；软关键字只有 4 个，依次是下划线 _、分支词 case、匹配语句词 match 以及 Python 3.12 起用于类型别名语句的 type。硬关键字在任何标识符槽位都会被词法与语法层面直接拦下，而软关键字只有在特定父语法结构出现时才被解析器当成语法词。

最反直觉的一点是 iskeyword 和 issoftkeyword 的底层并不是带类型检查的字符串函数，而是冻结集合的包含判断方法：对整数、None、空串这类可哈希非字符串它们宽容地返回 False，但对列表、字典这类不可哈希对象却会直接抛出 TypeError；而且你即使往模块暴露的 kwlist 列表里追加新词，iskeyword 的判定结果也不会跟着变，因为它查的是模块导入那一刻冻结好的集合。这些细节只要凭函数名望文生义，几乎必踩。

本篇在 Python 3.13.10 上用内存 compile 编译与隔离命名空间 exec 执行，对全部 35 个硬关键字与 4 个软关键字逐一做了赋值左值、del 删除目标、属性名、关键字实参名以及 match 语句父上下文的对照实验，所有结论都直接来自解释器真实解析结果。读完你会得到一套可以直接放进代码生成器和模板引擎里的标识符合法性判定规则，以及一份按语法位置划分的软关键字安全边界表。

## 操作与核心参数

下面这段纯内存代码先打印两份关键字列表的长度、排序与精确成员，再定义一个只捕获 `SyntaxError` 的编译辅助函数，对全部 35 个硬关键字与 4 个软关键字做赋值左值批量测试，并对大小写敏感、`async` 与 `await` 归属、`match` 与 `case` 的父语法上下文、`type` 别名语句建立类型别名对象等关键点逐项打印固定结果。全程不读写任何文件。

```python
import keyword

kw = keyword.kwlist
skw = keyword.softkwlist
print('kwlist_len35_sorted:', len(kw) == 35 and kw == sorted(kw))
print('softkwlist_exact:', skw)
print('sets_disjoint:', set(kw).isdisjoint(skw))


def has_syntax_err(src):
    try:
        compile(src, '<demo>', 'exec')
        return False
    except SyntaxError:
        return True


print('all_35_hard_lhs_syntaxerror:', all(has_syntax_err(f'{k} = 1') for k in kw))
print('all_4_soft_lhs_assign_ok:', all(not has_syntax_err(f'{k} = 1') for k in skw))
print('non_str_hashable_false:', [keyword.iskeyword(x) for x in (123, None, '')])
print('case_sensitive_if_If_true_True:', [keyword.iskeyword(s) for s in ('if', 'If', 'true', 'True')])
print('async_await_hard:', keyword.iskeyword('async') and keyword.iskeyword('await'))
print('match_var_and_stmt_ok:', not has_syntax_err('match = 42') and not has_syntax_err('match 5:\n    case 5:\n        pass'))
print('bare_case_colon_err:', has_syntax_err('case 5:\n    pass'))
print('type_var_and_alias_ok:', not has_syntax_err('type = 7') and not has_syntax_err('type MyAlias = int'))
ns = {}
exec('type MyAlias = int', ns)
print('type_alias_binds_name:', 'MyAlias' in ns and type(ns['MyAlias']).__name__ == 'TypeAliasType')
```

| 实测边界与语法依据 | 返回内容与判定语义 | 实测边界与语法依据 |
|---|---|---|
| `kwlist` 模块属性：硬关键字有序列表 | 普通 list 对象，共 35 个字符串且已按字典序排列 | 含 True、False、None 与 async、await，列表可变但改了不影响判定函数 |
| `softkwlist` 模块属性：软关键字列表 | 普通 list 对象，精确依次为下划线、case、match、type | 四个元素与硬关键字集合互不相交，type 用于类型别名语句 |
| `iskeyword` 函数：硬关键字成员判定 | 硬关键字返回 True，其余可哈希输入一律返回 False | 底层是冻结集合成员判断，传不可哈希列表字典会抛 TypeError |
| `issoftkeyword` 函数：软关键字判定 | 四个软关键字返回 True，硬关键字及其他字符串返回 False | 与 iskeyword 判定互补互斥，同样只认字符串字面内容区分大小写 |
| `compile` 内置函数：源码语法合法性验证 | 源码语法合法返回代码对象，语法非法抛 SyntaxError | 只捕获 SyntaxError 即可判定语法合法性，整份源码先编译后执行 |
| `exec` 内置函数：命名空间绑定结果核对 | 在指定字典命名空间执行已编译代码或源码字符串 | 软关键字赋值后键值真实写入字典，type 别名语句只绑定别名名 |
| `frozenset` 集合：成员判定底层数据结构 | iskeyword 与 issoftkeyword 各自绑定的不可变集合 | 可通过函数对象的 self 属性访问到该冻结集合实例 |

## 代码生成器校验用户字段名合法性

假设你在写一个把外部 JSON Schema、数据库表结构或用户自定义表单字段转换成 Python 数据类源码的代码生成器，字段名完全由外部用户决定，什么奇怪的名字都可能进来：有人把字段命名为 match、case、type 或下划线 _，也有人命名为 if、class，还有人直接填 True、None，甚至传进来一个列表或空值。如果生成器只是把字段名原样拼进类体或函数签名里再写出 .py 文件，等到用户运行生成代码时才炸出 SyntaxError，排错体验会非常糟——用户根本不知道是哪个字段名引起的，只会看到生成文件里一长串看不懂的行号。

用 `keyword` 模块配合 `compile` 可以在生成阶段就把这类问题全部拦下。具体分三步：第一步在字段入口先做字符串类型守卫，确认输入是 `str` 且非空后再进入后续判断——因为底层的 `iskeyword` 对列表、字典这类不可哈希输入会直接抛 `TypeError`，前置 `isinstance` 判断能避免校验器自己被脏输入打崩；第二步用 `iskeyword` 过滤掉全部 35 个硬关键字，这一步会把 if、class、async、await 以及大写的 True、False、None 全部挡住，注意它是大小写敏感的，小写 true 能通过判定但极易让读者误读成布尔值，建议代码生成器额外维护一份自己的保留命名黑名单；第三步按字段即将落入的语法位置决定软关键字策略：如果只是生成类体里的属性名（点号后面的属性槽位）或函数默认参数名，实测四个软关键字全部合法，不必一刀切禁掉；如果生成的是可能和 match 语句混排的局部变量赋值，语法上同样允许 match、case 作为变量名，但从可读性角度建议给软关键字加统一后缀做消歧，并在生成完整源文件后、落盘之前，对整份源码调用一次 `compile` 做全量语法预检。

这样做的好处是职责分明：`iskeyword` 负责毫秒级筛掉词法层面的绝对禁区，`compile` 负责兜底任意复杂上下文组合下的真实解析结果，两者结合既不依赖人肉维护的关键字口诀，也不会因为软关键字规则随版本微调而写出过时判断。预期结果是所有字段映射都能提前给出明确的字段级修改建议，而不是把一个藏着 SyntaxError 的半成品源码文件交给下游用户。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import keyword


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def syntax_err(src):
    try:
        compile(src, '<kwtest>', 'exec')
        return False
    except SyntaxError:
        return True


def c_kwlist_list_sorted_unique_len35():
    kw = keyword.kwlist
    return isinstance(kw, list) and len(kw) == 35 and kw == sorted(kw) and len(set(kw)) == 35 and all(isinstance(k, str) for k in kw)


def c_softkwlist_exact_four_order():
    skw = keyword.softkwlist
    return isinstance(skw, list) and skw == ['_', 'case', 'match', 'type'] and skw == sorted(skw) and skw is not keyword.kwlist


def c_hard_soft_sets_disjoint():
    kw = keyword.kwlist
    skw = keyword.softkwlist
    return set(kw).isdisjoint(set(skw)) and len(set(kw) | set(skw)) == 39


def c_iskeyword_issoftkeyword_mutually_exclusive():
    kw = keyword.kwlist
    skw = keyword.softkwlist
    hard_ok = all(keyword.iskeyword(k) is True and keyword.issoftkeyword(k) is False for k in kw)
    soft_ok = all(keyword.issoftkeyword(k) is True and keyword.iskeyword(k) is False for k in skw)
    b_types = type(keyword.iskeyword).__name__ == 'builtin_function_or_method' and type(keyword.issoftkeyword).__name__ == 'builtin_function_or_method'
    return hard_ok and soft_ok and b_types


def c_iskeyword_hashable_non_str_false():
    vals = [keyword.iskeyword(x) for x in (123, None, '', b'if', ('if',), 3.14)]
    svals = [keyword.issoftkeyword(x) for x in (123, None, '')]
    return vals == [False] * 6 and svals == [False, False, False]


def c_iskeyword_unhashable_raises_typeerror():
    errs = []
    for fn, arg in ((keyword.iskeyword, []), (keyword.issoftkeyword, {}), (keyword.iskeyword, {})):
        try:
            fn(arg)
            errs.append('none')
        except Exception as e:
            errs.append(type(e).__name__ if 'unhashable type' in str(e) else 'other')
    return errs == ['TypeError', 'TypeError', 'TypeError']


def c_case_sensitive_literals_and_async_hard():
    return (
        keyword.iskeyword('if') is True
        and keyword.iskeyword('If') is False
        and keyword.iskeyword('True') is True
        and keyword.iskeyword('true') is False
        and keyword.iskeyword('False') is True
        and keyword.iskeyword('None') is True
        and keyword.iskeyword('async') is True
        and keyword.iskeyword('await') is True
        and keyword.issoftkeyword('async') is False
    )


def c_all_35_hard_keywords_lhs_syntaxerror():
    return all(syntax_err(f'{k} = 1') for k in keyword.kwlist)


def c_all_4_soft_keywords_lhs_assign_ok():
    skw = keyword.softkwlist
    ns = {}
    exec('match = 1\ncase = 2\ntype = 3\n_ = 4', ns)
    return all(not syntax_err(f'{k} = 1') for k in skw) and ns['match'] == 1 and ns['case'] == 2 and ns['type'] == 3 and ns['_'] == 4 and not syntax_err('true = 1')


def c_kwlist_list_mutation_not_in_frozenset():
    kw = keyword.kwlist
    snapshot = list(kw)
    fake = 'dt_fake_kw_tmp_999'
    before_is = keyword.iskeyword(fake)
    try:
        kw.append(fake)
        during = len(kw) == 36 and keyword.iskeyword(fake) is False
    finally:
        if fake in kw:
            kw.remove(fake)
    restored = kw == snapshot and len(kw) == 35 and before_is is False
    return during and restored


results = [
    ('kwlist_list_sorted_unique_len35', run_check(c_kwlist_list_sorted_unique_len35)),
    ('softkwlist_exact_four_order', run_check(c_softkwlist_exact_four_order)),
    ('hard_soft_sets_disjoint', run_check(c_hard_soft_sets_disjoint)),
    ('iskeyword_issoftkeyword_mutually_exclusive', run_check(c_iskeyword_issoftkeyword_mutually_exclusive)),
    ('iskeyword_hashable_non_str_false', run_check(c_iskeyword_hashable_non_str_false)),
    ('iskeyword_unhashable_raises_typeerror', run_check(c_iskeyword_unhashable_raises_typeerror)),
    ('case_sensitive_literals_and_async_hard', run_check(c_case_sensitive_literals_and_async_hard)),
    ('all_35_hard_keywords_lhs_syntaxerror', run_check(c_all_35_hard_keywords_lhs_syntaxerror)),
    ('all_4_soft_keywords_lhs_assign_ok', run_check(c_all_4_soft_keywords_lhs_assign_ok)),
    ('kwlist_list_mutation_not_in_frozenset', run_check(c_kwlist_list_mutation_not_in_frozenset)),
]

if len(results) != 10 or not all(v is True for _, v in results):
    raise SystemExit('one or more keyword basic checks failed: ' + repr(results))

for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
kwlist_list_sorted_unique_len35=true
softkwlist_exact_four_order=true
hard_soft_sets_disjoint=true
iskeyword_issoftkeyword_mutually_exclusive=true
iskeyword_hashable_non_str_false=true
iskeyword_unhashable_raises_typeerror=true
case_sensitive_literals_and_async_hard=true
all_35_hard_keywords_lhs_syntaxerror=true
all_4_soft_keywords_lhs_assign_ok=true
kwlist_list_mutation_not_in_frozenset=true
```

![keyword 硬软关键字实测：kwlist 与 compile 边界 终端实测输出截图](/images/python-keyword-hard-soft-kwlist-identifiers-output.png)

先看两份名单本身的精确形态：`kwlist_list_sorted_unique_len35=true` 确认 `keyword.kwlist` 是 `list` 类型、长度精确为 35、元素全是字符串、没有重复且本身已经按字典序排好（与排序后的副本相等）。这 35 个硬关键字完整名单按字典序依次为：False、None、True、and、as、assert、async、await、break、class、continue、def、del、elif、else、except、finally、for、from、global、if、import、in、is、lambda、nonlocal、not、or、pass、raise、return、try、while、with、yield，可以作为校验器的基准参照表。`softkwlist_exact_four_order=true` 确认 `softkwlist` 也是 `list`，原始顺序精确就是下划线、case、match、type 这四个字符串（这个顺序本身也恰好是字典序），并且它与 `kwlist` 不是同一个列表对象。4 个软关键字里，case 和 match 服务于结构化模式匹配语句，下划线在模式匹配里充当通配模式，而 type 是 Python 3.12 为类型别名语句引入的软关键字——这也是很多只背老 3 个软关键字资料容易漏掉的一个。随后 `hard_soft_sets_disjoint=true` 验证两份集合互不相交且并集大小恰为 39 个词，没有任何一个词既在硬名单又在软名单里。

接着看判定函数本身的行为与类型：`iskeyword_issoftkeyword_mutually_exclusive=true` 对全部 35 个硬关键字断言 `iskeyword` 返回布尔 `True` 而 `issoftkeyword` 返回布尔 `False`，对全部 4 个软关键字断言恰好相反，并且两个函数对象的类型名都是内建方法类型 `builtin_function_or_method` 而不是普通 Python 函数。为什么？标准库 `Lib/keyword.py` 文件末尾两行写得明明白白：把硬关键字列表转成冻结集合后取它的成员包含方法赋给 `iskeyword`，把软关键字列表转成冻结集合后同样取包含方法赋给 `issoftkeyword`。这一行源码直接解释了两组看似矛盾的输入测试。一组是 `iskeyword_hashable_non_str_false=true`：传入整数 123、`None`、空字符串、字节串、元组和浮点数这些**可哈希**非字符串对象，两个判定函数都不抛异常而是返回 `False`，因为它们根本没有先做字符串类型检查，只是直接问冻结集合「有没有这个成员」。另一组是 `iskeyword_unhashable_raises_typeerror=true`：传入空列表和空字典这类**不可哈希**对象时，集合查找必须先对目标对象计算哈希值，于是直接抛出 `TypeError` 异常且异常消息里带有不可哈希类型说明。所以工程校验函数若接收外部任意类型输入，最稳妥仍然是先判 `isinstance(s, str)`。

大小写与历史遗留词误区在 `case_sensitive_literals_and_async_hard=true` 里被一次钉死：小写 if 是硬关键字而大写开头 If 返回 `False`；大写 T 的 True、以及 False 和 None 都返回 `True`，因为它们属于硬关键字保留常量，而小写 true 返回 `False`（把小写 true 放在赋值号左边编译能顺利通过，它只是一个普通标识符，但写代码时极易误导读者，不建议用作变量名）。同一条断言还确认 `async` 与 `await` 在 Python 3.13 的 `iskeyword` 下均为 `True`、`issoftkeyword` 均为 `False`——一些十几年前从 Python 2 迁移过来的教程把它们当软关键字讲，在本机实测里它们是货真价实的硬关键字。随后两项编译测试用解释器自己投票：`all_35_hard_keywords_lhs_syntaxerror=true` 把 35 个硬关键字逐个填进赋值语句左侧编译，35 个全部抛出 `SyntaxError`（测试辅助函数只捕获 `SyntaxError`，其他异常绝不吞掉），连 True、False、None 也不能通过赋值重新绑定，从语法根部锁死了保留常量；`all_4_soft_keywords_lhs_assign_ok=true` 则验证四个软关键字放在赋值左侧全部编译成功，并在独立的新字典里 exec 执行后真实写入了对应整数值，连小写 true 赋值也能编译通过。

最后一项 `kwlist_list_mutation_not_in_frozenset=true` 演示了模块数据属性与判定函数解耦的细节：在受控的 `try` 块里往 `keyword.kwlist` 这个普通列表对象末尾 append 一个伪造词，列表长度立刻从 35 变成 36，但紧接着调用 `keyword.iskeyword` 查这个刚塞进去的伪造词，返回值依然是 `False`；随后在 `finally` 块里把它 remove 掉，列表内容恢复成与实验前快照逐项相等、长度回到 35。原因依然是那两行源码：模块导入时就已经用当时的 `kwlist` 内容构造好了一个不可变的 `frozenset` 并绑定了它的成员方法，此后对可变列表 `kwlist` 的增删改都不会 retroactively 重建那个冻结集合。日常代码绝不应该去改模块全局列表（会影响别的代码读到的列表内容），需要自定义保留词表时自己新建一个 `set` 存附加词做并集判断即可。

## 常见报错与排查对照

下面这张排查表整理了在标识符校验、代码生成和动态编译场景里最常见的七类报错与误判现象，涵盖把软关键字一刀切误杀、给判定函数传不可哈希输入崩溃、保留常量与大小写混淆、分支子句脱离父语句孤立生成以及先执行后编译等典型问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 软关键字被一刀切当成禁用词拒绝 | 不分语法位置把所有软关键字都当成非法标识符处理 | 按目标槽位判断属性名参数名允许软关键字再按需做可读性消歧 |
| 给 iskeyword 传列表对象抛 TypeError | 底层冻结集合成员查找需要先计算参数哈希值 | 校验入口先判 isinstance 为字符串再调用模块判定函数 |
| 给 True 或 None 重新赋值报语法错 | 首字母大写的 True、False、None 是保留硬关键字 | 变量命名避开这三个常量名大小写敏感小写 true 也非好选择 |
| 脱离 match 单独生成 case 子句失败 | case 分支子句只在 match 语句父语法结构内被识别 | 生成 case 分支时连同外层 match 头部与正确缩进一起输出 |
| 命名 type 变量后内置函数被遮蔽 | type 软关键字做普通变量名语法允许但会覆盖内置函数名 | 生成器维护内置常用函数避让清单对冲突字段自动加后缀 |
| 生成文件运行到一半才报语法错误 | Python 对完整编译单元先整体编译成功后才执行任何语句 | 写出文件或 exec 之前先对整份源码调用一次 compile 预检 |
| 修改 kwlist 列表后判定结果不变化 | iskeyword 绑定导入期创建的 frozenset 而非活动态列表 | 不要修改模块全局列表自定义扩展保留词另用独立集合存放 |

## 软关键字父语法上下文与别名语句实证

基础脚本证明了赋值左值上的软硬分界，进阶脚本进一步用 `compile` 与 `exec` 测试更丰富的语法槽位：case 分支离开 match 父语句后的编译结果、属性名与关键字实参槽位、`del` 删除目标、type 别名语句建立的运行时对象类型、整段源码先编译后执行的原子性，以及 `iskeyword` 绑定的冻结集合本体，帮你建立一套按语法位置判断标识符合法性的完整框架。

```python
import keyword


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def syntax_err(src):
    try:
        compile(src, '<kwadv>', 'exec')
        return False
    except SyntaxError:
        return True


def c_adv_case_assign_ok_but_bare_case_colon_syntaxerror():
    return (
        not syntax_err('case = 3')
        and syntax_err('case 1:\n    pass')
        and not syntax_err('match 1:\n    case 1:\n        pass')
    )


def c_adv_case_or_pattern_and_wildcard_context():
    ok_or = not syntax_err('match x:\n    case 1 | 2:\n        pass')
    ok_wild = not syntax_err('match x:\n    case _:\n        pass')
    bare_case_wild = syntax_err('case _:\n    pass')
    assign_ok = not syntax_err('match = 1\ncase = 2\n_ = 3')
    return ok_or and ok_wild and bare_case_wild and assign_ok


def c_adv_match_statement_vs_identifier_lhs():
    attr_soft = not syntax_err('obj.match = 1\nobj.case = 2\nobj.type = 3\nobj._ = 4')
    attr_hard = syntax_err('obj.if = 1') and syntax_err('obj.class = 1')
    return (
        not syntax_err('match = 42')
        and not syntax_err('match 5:\n    case 5:\n        pass')
        and syntax_err('match 1')
        and attr_soft
        and attr_hard
    )


def c_adv_type_soft_keyword_alias_and_var():
    ns = {}
    exec('type MyAlias = int', ns)
    ns2 = {}
    exec('type MyAlias = int\ntype Other = str', ns2)
    return (
        not syntax_err('type = 7')
        and not syntax_err('type MyAlias = int')
        and syntax_err('type MyAlias =')
        and 'MyAlias' in ns
        and type(ns['MyAlias']).__name__ == 'TypeAliasType'
        and 'type' not in ns
        and type(ns2['Other']).__name__ == 'TypeAliasType'
    )


def c_adv_hard_del_lhs_vs_soft_del_lhs():
    kw = keyword.kwlist
    skw = keyword.softkwlist
    return all(syntax_err(f'del {k}') for k in kw) and all(not syntax_err(f'del {k}') for k in skw)


def c_adv_soft_kwargs_vs_hard_kwargs():
    ns = {}
    exec('def f(match=0, case=0, type=0):\n    return (match, case, type)\nres = f(match=1, case=2, type=3)', ns)
    return ns['res'] == (1, 2, 3) and not syntax_err('f(match=1, case=2)') and syntax_err('f(if=1)') and syntax_err('def g(if=1):\n    pass')


def c_adv_exec_compile_before_run_semantics():
    ns_bad = {}
    bad_src = 'marker_before = 123\nif = 1\n'
    comp_failed = syntax_err(bad_src)
    exec_failed_syntax = False
    try:
        exec(bad_src, ns_bad)
    except SyntaxError:
        exec_failed_syntax = True
    ns_soft = {}
    exec('match = 10\ncase = 20\ntype = 30\n_ = 40', ns_soft)
    vals_ok = all(ns_soft[k] == v for k, v in (('match', 10), ('case', 20), ('type', 30), ('_', 40)))
    return comp_failed and exec_failed_syntax and 'marker_before' not in ns_bad and vals_ok and len([k for k in ns_soft if k != '__builtins__']) == 4


def c_adv_iskeyword_bound_frozenset_self():
    self_kw = getattr(keyword.iskeyword, '__self__', None)
    self_skw = getattr(keyword.issoftkeyword, '__self__', None)
    return (
        isinstance(self_kw, frozenset)
        and isinstance(self_skw, frozenset)
        and set(self_kw) == set(keyword.kwlist)
        and set(self_skw) == set(keyword.softkwlist)
        and len(self_kw) == 35
        and len(self_skw) == 4
    )


def c_adv_nested_compound_soft_contexts():
    src_match = 'for i in range(4):\n    match i:\n        case 0:\n            continue\n        case _:\n            pass\n'
    fn_ns = {}
    exec('def f():\n    type T = int\n    return T\n', fn_ns)
    alias_obj = fn_ns['f']()
    exec(src_match, {})
    return not syntax_err(src_match) and not syntax_err('if True:\n    match = 1\n    case = 2') and type(alias_obj).__name__ == 'TypeAliasType'


results = [
    ('adv_case_assign_ok_but_bare_case_colon_syntaxerror', run_check(c_adv_case_assign_ok_but_bare_case_colon_syntaxerror)),
    ('adv_case_or_pattern_and_wildcard_context', run_check(c_adv_case_or_pattern_and_wildcard_context)),
    ('adv_match_statement_vs_identifier_lhs', run_check(c_adv_match_statement_vs_identifier_lhs)),
    ('adv_type_soft_keyword_alias_and_var', run_check(c_adv_type_soft_keyword_alias_and_var)),
    ('adv_hard_del_lhs_vs_soft_del_lhs', run_check(c_adv_hard_del_lhs_vs_soft_del_lhs)),
    ('adv_soft_kwargs_vs_hard_kwargs', run_check(c_adv_soft_kwargs_vs_hard_kwargs)),
    ('adv_exec_compile_before_run_semantics', run_check(c_adv_exec_compile_before_run_semantics)),
    ('adv_iskeyword_bound_frozenset_self', run_check(c_adv_iskeyword_bound_frozenset_self)),
    ('adv_nested_compound_soft_contexts', run_check(c_adv_nested_compound_soft_contexts)),
    ('adv_async_await_hard_not_legacy_soft', run_check(lambda: keyword.iskeyword('async') is True and keyword.iskeyword('await') is True and keyword.issoftkeyword('async') is False and keyword.issoftkeyword('await') is False and syntax_err('async def f():\n    await = 1') and not syntax_err('async def f():\n    await g()'))),
]

if len(results) != 10 or not all(v is True for _, v in results):
    raise SystemExit('one or more keyword adv checks failed: ' + repr(results))

for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_case_assign_ok_but_bare_case_colon_syntaxerror=true
adv_case_or_pattern_and_wildcard_context=true
adv_match_statement_vs_identifier_lhs=true
adv_type_soft_keyword_alias_and_var=true
adv_hard_del_lhs_vs_soft_del_lhs=true
adv_soft_kwargs_vs_hard_kwargs=true
adv_exec_compile_before_run_semantics=true
adv_iskeyword_bound_frozenset_self=true
adv_nested_compound_soft_contexts=true
adv_async_await_hard_not_legacy_soft=true
```

第一组进阶结果把 case 和 match 的「一词两职」解析机制展示得最清楚：`adv_case_assign_ok_but_bare_case_colon_syntaxerror=true` 同时验证了三件事——普通赋值形式的 case 变量赋值编译成功，单独一行带冒号的 case 分支后接缩进语句块（不包在任何 match 语句里）编译抛 `SyntaxError`，而把完全相同的 case 分支块放进 match 语句内部后立刻编译通过。解析器并不是看到 case 这个词就触发分支语法，而是只有在 match 语句块的分支列表位置上才把软关键字解释成子句头。`adv_case_or_pattern_and_wildcard_context=true` 进一步验证了分支内部的模式写法：在 match 语句内写多字面量或模式分支与下划线通配分支都能编译通过，但把带下划线通配的分支子句单独拎出来脱离外层 match 编译同样报 `SyntaxError`；而在普通赋值语句里连续给 match、case、下划线三个名字赋值又完全合法。`adv_match_statement_vs_identifier_lhs=true` 补充了两个位置：一是 match 语句头如果漏掉冒号只剩 match 加数字编译必报 `SyntaxError`（说明特定语法结构本身的形状也必须完整），二是点号后面的属性名槽位给 obj 的 match、case、type、下划线属性赋值全部编译通过，而给 obj 的 if 或 class 属性赋值全部 `SyntaxError`——因为点号后面要求的是标识符词法记号，软关键字在普通标识符位置产生的正是普通标识符记号，硬关键字则永远是专属语法记号。

第二组结果聚焦 type 软关键字和另外三个通用标识符槽位：`adv_type_soft_keyword_alias_and_var=true` 验证给 type 赋值普通整数编译成功，写 Python 3.12 引入的类型别名语句「type MyAlias = int」也编译成功，但写成缺少右侧类型的半截语句「type MyAlias =」立即报 `SyntaxError`；真正 exec 执行完整的类型别名语句后，命名空间字典里出现了 MyAlias 这个键，其值的类型名精确为 TypeAliasType（类型别名专用对象类型），而且命名空间里并没有多出名为 type 的键——语句开头的 type 起的是引导关键字作用，不会绑定变量。给 type 本身赋值成变量虽然合法，却会遮蔽内置的 `type()` 函数，代码生成器要避开这类常见内置名。接着 `adv_hard_del_lhs_vs_soft_del_lhs=true` 换了一个完全独立的语法位置做交叉验证：在 `del` 语句后面直接跟关键字名，35 个硬关键字全部触发 `SyntaxError`，而 4 个软关键字全部编译通过。`adv_soft_kwargs_vs_hard_kwargs=true` 再验证函数定义默认参数与调用关键字实参槽位：参数名写成 match、case、type 的函数定义以及按这三个名字传关键字实参的调用都能编译，exec 运行后函数真实返回了我们传入的 (1, 2, 3) 元组；而把参数名换成 if 无论是定义时还是调用处传参都立刻报 `SyntaxError`。赋值、`del`、属性、参数四处结果完全一致，构成了软关键字属于普通标识符的完整证据链。

第三组结果从编译执行模型和内部对象属性两个角度收口：`adv_exec_compile_before_run_semantics=true` 测试了一段两行源码，第一行给一个标记变量赋整数，第二行故意写一个硬关键字赋值语法错误；先用 `compile` 编译整段文本返回语法错误失败，再用 `exec` 直接执行这段文本同样抛出 `SyntaxError`，而最关键的是执行结束后检查命名空间字典，第一行那个标记变量根本不在字典里——尽管它排在语法错误行之前，也一条语句都没被执行。这实证了 Python 的运行模型是先把整个编译单元完整编译成代码对象，编译成功才进入字节码执行阶段，绝不存在「前面合法的语句先跑一遍、跑到出错行才停」的逐行解释执行。对照组把软关键字赋值放进全新字典 exec 后，四个字典键的值精确为 10、20、30、40，用户自定义键数量正好 4 个（外加解释器自动注入的内置命名空间引用键）。随后 `adv_iskeyword_bound_frozenset_self=true` 读取两个判定函数对象的 self 属性（绑定方法所依附的对象），确认它们各自是一个 `frozenset` 实例，长度分别为 35 和 4，集合元素集合与当前 `kwlist`、`softkwlist` 的元素集合相等。这一步直接把前面「改列表不影响判定」和「不可哈希对象抛 TypeError」两个现象落到了具体的内存对象证据上。

最后一组结果确认嵌套复合语句与 async 语法的现代归属：`adv_nested_compound_soft_contexts=true` 编译了一段在 for 循环体内嵌套 match 语句、内含具体数值分支与通配分支并分别配合 continue 和 pass 的完整代码块，编译和执行全部顺利通过；在 if 缩进块内把 match 和 case 当普通局部变量赋值同样编译成功，说明外层语句的缩进嵌套不会改变软关键字在两个角色间的切换规则。它还在函数体内部测试了局部类型别名语句并返回别名对象，函数定义与执行全部成功，返回值的对象类型名依然是 TypeAliasType。最后 `adv_async_await_hard_not_legacy_soft=true` 再次核对 async 和 await 在 `iskeyword` 下为 `True`、`issoftkeyword` 下为 `False`，并且在 async 异步函数体内部写 await 赋值语句仍然报 `SyntaxError`，而写正常的协程 await 调用表达式则编译通过。这组对照专门用来纠正旧教程把 async、await 归入软关键字的过时说法：判断一个词今天是什么身份，最可靠的办法就是查本机解释器的 `keyword` 模块加一次 `compile` 实测，而不是背历史版本的迁移笔记。

## 注意事项与适用边界

- iskeyword 与 issoftkeyword 对不可哈希的列表字典输入会抛 `TypeError`，接收外部任意类型用户输入时请先做字符串类型检查。
- 软关键字合法不等于语义合适：把变量命名为 `type` 会遮蔽同名内置函数，命名为 `match` 或 `case` 在模式匹配代码旁易误读。
- compile 预编译是对整个编译单元生效的，任何一处硬关键字误用都会让整段源码一条语句也不执行，别指望错误行之前的语句已生效。
- 不要用修改 `keyword.kwlist` 列表的方式自定义关键字表，判定函数绑定的是导入时冻结的集合；需要扩展时请自己维护独立集合。

