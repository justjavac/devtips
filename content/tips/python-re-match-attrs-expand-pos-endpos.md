---
title: re.Match 索引分组与 expand 及 pos 窗口边界实测
slug: python-re-match-attrs-expand-pos-endpos
summary: Match 切片与浮点下标都抛 IndexError，pos 与 endpos 只是窗口边界而非整串首尾
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-26'
publishedAt: '2026-09-26'
tags:
- python
- regex
- match
- re
---

在 Python 3.13.10 中，re 模块搜索或匹配成功后返回的 re.Match 对象不只是一个字符串容器，它同时保存了原字符串引用、编译后的 Pattern 引用、搜索窗口的 pos 与 endpos 以及所有分组的坐标区间，而切片下标、lastgroup、模板展开转义和窗口边界的实际行为与很多开发者的第一印象并不一致。

先看最常被当成理所当然的取值和下标操作。Match 支持 `m[0]`、`m[1]` 和 `m['分组名']` 这种整数或字符串下标，未参与匹配的编号组返回 None，但一旦下标超出合法范围，异常类型远比想象中统一：`m[-1]`、`m[99]`、`m[1.5]`（浮点数）、`m['nope']`、`m[(1,)]` 甚至切片 `m[1:]` 全部抛 IndexError 且消息一字不差都是 no such group，而不是 TypeError 或返回元组。原因是 Match 底层分组查找对非整数的可哈希对象会按组名尝试解析，解析失败统一落到组不存在的分支；只有传不可哈希对象（例如列表 `m[[1]]`）才会在进入组查找前先被字典式哈希检查拦下抛 TypeError。还有一个隐蔽细节：布尔值是 int 的子类，`m[True]` 取的是第 1 组，`m[False]` 取的是第 0 组整匹配，在条件表达式里把布尔表达式结果直接当下标传进去就会悄悄错位。

分组状态属性里最容易误判的是 lastindex 与 lastgroup 的关系，以及 Match 对象本身的真值和哈希语义。lastindex 记录的是匹配过程中最后一个闭合分组的编号，而 lastgroup 只有在这个编号对应的分组恰好有名字时才非空：分支 `(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))` 走第二分支匹配到未命名第 3 组时，lastindex 是 3 但 lastgroup 是 None；如果改成嵌套 `(a(b))`，外层第 1 组比内层第 2 组更晚闭合，lastindex 反而等于 1。同时未参与匹配分组的 `span()` 统一返回 (-1, -1)，而 group(0, 1, 3) 多参形式返回包含 None 的元组，groups(default) 与 groupdict(default) 的默认值只补未匹配分组、不会篡改已匹配内容，groupdict 里也只出现命名分组键。另外空串匹配对象 `re.match` 得到的结果虽然 span 是 (0, 0)、group() 为空串，布尔值却是 True，所以用 `if m:` 判断匹配成功是对的，但拿 `m.group()` 当真假判断就会把空匹配误判成失败；两个内容完全相同的 Match 对象用 `==` 比较也是 False，放进 set 或当 dict 键时按对象身份而非文本值去重。

expand 模板展开和 pos/endpos 窗口则是第三个重灾区。模板里 `\1` 和 `\g<1>` 都能引用分组，但 `\100` 被解析成三位八进制数（十进制 64 即字符 @），`\08` 会展开成 NUL 字符再接字符 8；组编号超出范围（如 `\4`）抛的是 `re.PatternError`（3.13 中 `re.PatternError` 与 `re.error` 是同一对象），而不存在的组名 `\g<nope>` 抛的却是 IndexError（isinstance 检查 re.error 为 False），未匹配的分组展开结果是空串。窗口方面，`m.pos` 与 `m.endpos` 记录的是传给搜索方法的窗口边界而不是匹配起止 span，`^` 与 `\A` 并不把 pos 当作字符串开头（多行模式 `^` 只要看到 pos 前一个字符是换行照样能匹配），`$` 允许紧贴窗口末尾的换行符之前而 `\Z` 严格钉在 endpos，后顾 `(?<=...)` 与词边界 `\b` 都会读取 pos 之前的字符，向前断言 `(?=...)` 则读不过 endpos——把切片窗口当整段隔离文本去推理锚点，几乎必踩坑。

## 操作与核心参数

下面这段核心代码在 Python 3.13.10 下直接运行，对照输出演示 Match 对象引用与窗口属性、各种合法与非法下标的异常类型和消息、分组默认值填充与 lastindex/lastgroup 分叉、regs 与未匹配分组坐标、expand 八进制陷阱与两类异常分层，以及 `$` 对比 `\Z`、后顾越界读取与 fullmatch 窗口语义。

```python
import re

pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
s = 'xx abc-123 yy abc-zz end'
m = pat.search(s, 3, len(s))
m2 = pat.search(s, 13, 20)

print('identity and window:', m.re is pat, m.string is s, m.pos, m.endpos, m.span())
print('index values:', m[0], m['first'], m[3], m[True])
print('groups and dicts:', m2.groups('NA'), m2.groupdict('GD'), m.group(0, 1, 3))
print('lastindex vs lastgroup:', (m.lastindex, m.lastgroup), (m2.lastindex, m2.lastgroup))
print('regs and unmatched span:', m2.regs, m2.span(2))

for key in (-1, 99, 1.5, 'nope', slice(1, None)):
    try:
        m[key]
    except IndexError as exc:
        print('index error for', repr(key), type(exc).__name__, str(exc))

try:
    m[[1]]
except TypeError as exc:
    print('list index error:', type(exc).__name__, str(exc))

print('expand basics:', m.expand(r'\1-\g<1>-\g<first>-\\'))
print('expand octal and unmatched:', repr(m.expand(r'\100')), repr(m.expand(r'\3')), [ord(c) for c in m.expand(r'\08')])
for tpl in (r'\4', r'\g<nope>'):
    try:
        m.expand(tpl)
    except Exception as exc:
        print('expand error:', type(exc).__name__, isinstance(exc, re.error), str(exc))

w = 'xxdef\nabc\n'
d_span = re.compile(r'def$').search(w, 2, 6)
z_m = re.compile(r'def\Z').search(w, 2, 6)
print('dollar vs backslash-Z at endpos=6:', d_span.span() if d_span else None, z_m)
print('lookbehind reads before pos:', re.compile(r'(?<=xx)def').search(w, 2, 10).span())
print('fullmatch window (0,5) vs (0,8):',
      re.compile(r'[a-z]+').fullmatch('xxabc def\nend', 0, 5).span(),
      re.compile(r'[a-z]+').fullmatch('xxabc def\nend', 0, 8))
print('empty match truthy:', bool(re.match(r'', 'abc')), re.match(r'', 'abc').span())
```

| 本机实测边界与异常 | 功能与返回结构 | 本机实测边界与异常 |
|---|---|---|
| m.re / m.string / m.pos / m.endpos | 编译后 Pattern 对象、原字符串对象以及本次搜索传入的窗口起止边界 | re 与 string 可用 is 验证对象身份，pos 与 endpos 不等于匹配起止 span |
| m[-1] / m[1.5] / m[1:] 下标 | 负下标、浮点下标、切片及不存在的组名或元组键的访问 | 统一抛消息为 no such group 的 IndexError，切片不返回元组 |
| m[[1]] 传入不可哈希列表作为下标对象 | 把列表等不可哈希对象作为下标传给 Match 或 group 方法 | 先做哈希检查抛 TypeError 提示 unhashable type，不走组名解析 |
| m.group(*args) 单参与多参返回形式 | 无参返回第 0 组字符串，单参返回对应分组，多参返回元组结果 | 任一参数组不存在即整体抛 IndexError，允许重复传同一组得到重复值 |
| groups(default) 与 groupdict(default) | 批量取 1 到 N 号分组元组或仅含命名分组的字典并给未匹配组填默认值 | groups 不含第 0 组，groupdict 不含未命名分组键，默认值只填未匹配组 |
| lastindex 与 lastgroup 属性 | 最后闭合分组编号与对应组名，regs 给出含第 0 组的全部区间元组 | 最后闭合组未命名时 lastgroup 为 None，未匹配组坐标为 (-1, -1) |
| m.expand(template) 模板展开方法 | 按替换模板展开组引用、转义序列与八进制字符并返回新字符串 | 组编号超范围抛 PatternError 属于 re.error，未知组名抛非 re.error 的 IndexError |
| pat.search(s, pos, endpos) | 在 pos 到 endpos 的半开窗口内搜索匹配并返回带窗口属性的 Match | pos 负数和超长按零与串长截断，pos 大于 endpos 返回 None 不抛错 |

## 日志切片截取子串时锚点与坐标错位排查

对整行日志局部窗口调用 `pat.search(s, pos, endpos)` 常踩两类锚点坑：模式写 `^` 想匹配这段窗口起点却没命中（非多行 `^` 只认真串首），写 `$` 或 `\Z` 时又因 endpos 是否包含换行符而结果分叉；同时 `m.pos` 记录的是窗口起点而非真实匹配起点，把它当匹配位置打印偏移会框错字符。

捕获可选分支后做模板回填也有隐蔽异常分层：模板写 `\4` 超出组数抛 `PatternError`（属于 `re.error`），而写 `\g<typo>` 组名不存在抛的却是 `IndexError`（不是 `re.error`），只写 `except re.error` 会漏掉后者。安全做法是坐标一律读 `span()` 或 `start()`，批量取组用 `groups(default)` 或 `groupdict(default)`，组引用统一写 `\g<名字>` 形式并把 PatternError 与 IndexError 分开捕获，需要整串首尾语义时先切子串。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import re
import sys


def check_match_core_attrs_identity():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    s = 'xx abc-123 yy abc-zz end'
    m = pat.search(s, 3, len(s))
    return (
        m is not None
        and m.re is pat
        and m.string is s
        and m.pos == 3
        and m.endpos == len(s)
        and m.span() == (3, 10)
        and m.group() == 'abc-123'
        and m.group() == m[0]
        and m.group(0) == m[0]
    )


def check_index_int_str_none_semantics():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m = pat.search('xx abc-123 yy', 3, 12)
    return (
        m[0] == 'abc-123'
        and m[1] == 'abc'
        and m['first'] == 'abc'
        and m[2] == '123'
        and m['g2'] == '123'
        and m[3] is None
        and m[True] == 'abc'
        and m[False] == 'abc-123'
    )


def check_index_bad_key_indexerror():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m = pat.search('abc-123', 0, 7)
    bad_keys = [-1, 99, 1.5, 1.0, 'nope', (1,), slice(1, None), slice(0, 2), None]
    for key in bad_keys:
        try:
            m[key]
            return False
        except IndexError as exc:
            if type(exc) is not IndexError or str(exc) != 'no such group':
                return False
        except Exception:
            return False
    for fn in (lambda: m.group('nope'), lambda: m.group(-1), lambda: m.span(99)):
        try:
            fn()
            return False
        except IndexError as exc:
            if str(exc) != 'no such group':
                return False
        except Exception:
            return False
    return True


def check_index_unhashable_list_typeerror():
    pat = re.compile(r'(?P<first>[a-z]+)-(\d+)')
    m = pat.search('abc-123', 0, 7)
    for fn in (lambda: m[[1]], lambda: m.group([1])):
        try:
            fn()
            return False
        except TypeError as exc:
            if 'unhashable type' not in str(exc):
                return False
            if type(exc) is not TypeError:
                return False
        except Exception:
            return False
    return True


def check_group_multi_default_groups_dict():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m = pat.search('abc-123', 0, 7)
    m2 = pat.search('abc-zz', 0, 6)
    return (
        m.group() == 'abc-123'
        and isinstance(m.group(), str)
        and m.group(0) == 'abc-123'
        and m.group(0, 1, 3) == ('abc-123', 'abc', None)
        and m.group(1, 3) == ('abc', None)
        and m.group('first', 3) == ('abc', None)
        and m.groups() == ('abc', '123', None)
        and m2.groups('NA') == ('abc', 'NA', 'zz')
        and m.groupdict() == {'first': 'abc', 'g2': '123'}
        and m2.groupdict('GD') == {'first': 'abc', 'g2': 'GD'}
        and m2.groupdict() == {'first': 'abc', 'g2': None}
        and set(m2.groupdict().keys()) == {'first', 'g2'}
    )


def check_lastindex_lastgroup_branch_asymmetry():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m = pat.search('abc-123', 0, 7)
    m2 = pat.search('abc-zz', 0, 6)
    mn = re.match(r'(a(b))', 'ab')
    return (
        m.lastindex == 2
        and m.lastgroup == 'g2'
        and m2.lastindex == 3
        and m2.lastgroup is None
        and m2[3] == 'zz'
        and m2[2] is None
        and mn.lastindex == 1
        and mn.lastgroup is None
        and mn.group(1) == 'ab'
        and mn.group(2) == 'b'
    )


def check_regs_span_unmatched_sentinels():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m2 = pat.search('xx abc-zz', 3, 9)
    return (
        m2 is not None
        and m2.regs == ((3, 9), (3, 6), (-1, -1), (7, 9))
        and len(m2.regs) == 4
        and m2.span(0) == (3, 9)
        and m2.span() == m2.span(0)
        and m2.span('first') == (3, 6)
        and m2.span(2) == (-1, -1)
        and m2.start(2) == -1
        and m2.end(2) == -1
        and m2.span('g2') == (-1, -1)
        and m2.start('g2') == -1
        and m2.end('g2') == -1
    )


def check_expand_templates_and_errors():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m = pat.search('abc-123', 0, 7)
    m_nb = pat.search('abc-zz', 0, 6)

    t1 = m.expand(r'\1-\g<1>-\g<first>-\g<0>')
    t2 = m.expand(r'\\')
    t3 = m.expand(r'\n')
    t4 = m.expand(r'\3')

    name_err_ok = False
    try:
        m.expand(r'\g<nope>')
    except IndexError as exc:
        name_err_ok = (
            isinstance(exc, IndexError)
            and not isinstance(exc, re.error)
            and "unknown group name 'nope'" in str(exc)
        )

    return (
        t1 == 'abc-abc-abc-abc-123'
        and t2 == '\\'
        and t3 == '\n'
        and len(t3) == 1
        and ord(t3) == 10
        and t4 == ''
        and m_nb.expand(r'[\g<g2>][\2]') == '[][]'
        and name_err_ok
        and (re.PatternError is re.error)
    )


def check_expand_numeric_and_group_errors():
    pat = re.compile(r'(?P<first>[a-z]+)-(\d+)')
    m = pat.search('abc-123', 0, 7)

    t100 = m.expand(r'\100')
    t08 = m.expand(r'\08')
    t0 = m.expand(r'\0')
    t377 = m.expand(r'\377')

    ref_err_ok = False
    for tpl in (r'\4', r'\g<4>'):
        try:
            m.expand(tpl)
        except re.PatternError as exc:
            if isinstance(exc, re.error) and type(exc).__name__ == 'PatternError' and 'invalid group reference 4' in str(exc):
                ref_err_ok = True
        except Exception:
            ref_err_ok = False

    return (
        t100 == '@'
        and [ord(c) for c in t08] == [0, 56]
        and [ord(c) for c in t0] == [0]
        and ord(t377) == 255
        and ref_err_ok
    )


def check_pos_endpos_window_and_types():
    pat = re.compile(r'abc')
    m = pat.search('abc', -5, 99)
    m_hi = re.compile(r'').search('abc', 99, 100)
    pos_none_ok = all(
        getattr(pat, fn)('abcabc', 4, 2) is None
        for fn in ('match', 'search', 'fullmatch')
    )

    type_err_cnt = 0
    for args in (('0',), (0, '5'), (1.5,), (None,)):
        try:
            pat.search('abc', *args)
        except TypeError as exc:
            if 'cannot be interpreted as an integer' in str(exc):
                type_err_cnt += 1

    m_kw = pat.search('xxabc', pos=2, endpos=5)
    m_flag = re.search('ABC', 'xxabc', 2)

    return (
        (m.pos, m.endpos, m.span()) == (0, 3, (0, 3))
        and m_hi is not None
        and (m_hi.pos, m_hi.endpos, m_hi.span()) == (3, 3, (3, 3))
        and pos_none_ok
        and type_err_cnt == 4
        and m_kw is not None
        and (m_kw.pos, m_kw.endpos) == (2, 5)
        and m_flag is not None
        and m_flag.span() == (2, 5)
    )


checks = [
    ('match_core_attrs_identity', check_match_core_attrs_identity),
    ('index_int_str_none_semantics', check_index_int_str_none_semantics),
    ('index_bad_key_indexerror', check_index_bad_key_indexerror),
    ('index_unhashable_list_typeerror', check_index_unhashable_list_typeerror),
    ('group_multi_default_groups_dict', check_group_multi_default_groups_dict),
    ('lastindex_lastgroup_branch_asymmetry', check_lastindex_lastgroup_branch_asymmetry),
    ('regs_span_unmatched_sentinels', check_regs_span_unmatched_sentinels),
    ('expand_templates_and_errors', check_expand_templates_and_errors),
    ('expand_numeric_and_group_errors', check_expand_numeric_and_group_errors),
    ('pos_endpos_window_and_types', check_pos_endpos_window_and_types),
]

results = []
for key, fn in checks:
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or len({k for k, _ in results}) != 10 or not all(v for _, v in results):
    failed = ','.join(k for k, v in results if not v)
    sys.stderr.write('failed checks: ' + failed + '\n')
    sys.exit(1)

sys.stdout.write('\n'.join(k + '=true' for k, _ in results) + '\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
match_core_attrs_identity=true
index_int_str_none_semantics=true
index_bad_key_indexerror=true
index_unhashable_list_typeerror=true
group_multi_default_groups_dict=true
lastindex_lastgroup_branch_asymmetry=true
regs_span_unmatched_sentinels=true
expand_templates_and_errors=true
expand_numeric_and_group_errors=true
pos_endpos_window_and_types=true
```

![re.Match 索引分组与 expand 及 pos 窗口边界实测 终端实测输出截图](/images/python-re-match-attrs-expand-pos-endpos-output.png)

第一段围绕身份引用与索引下标展开。`match_core_attrs_identity=true` 断言 `m.re is pat` 与 `m.string is s` 都是 True，也就是 Match 直接持有传入的编译模式对象和原字符串对象引用，不会复制原串；同时 `m.pos` 是传入搜索方法的 3，`m.endpos` 是原串长度 24，而 `m.span()` 是实际命中的 `(3, 10)`，清楚区分了「窗口边界」和「匹配区间」两套坐标。`index_int_str_none_semantics=true` 验证 0 号组返回整匹配、字符串键 `'first'` 与编号 1 等价、未参与匹配的编号 3 返回 None，并实测 `m[True]` 得到第 1 组、`m[False]` 得到第 0 组。`index_bad_key_indexerror=true` 把 -1、99、1.5、1.0、'nope'、单元素元组 `(1,)`、切片 `slice(1, None)` 与 `None` 共 9 种键逐一在 try/except 里试过：全部抛出 `type(exc) is IndexError` 且 `str(exc)` 精确等于 `'no such group'` 的异常，连 `m.group('nope')`、`m.group(-1)` 和 `m.span(99)` 也报同样消息；切片返回元组的直觉之所以落空，是因为 Match 的 `__getitem__` 把非整数可哈希键统一送往组名查找分支，切片哈希后找不到同名组便落到组不存在错误。`index_unhashable_list_typeerror=true` 形成鲜明对照：传列表 `[1]` 给 `m[[1]]` 或 `m.group([1])` 时先触发不可哈希检查抛 `TypeError` 且消息含 `unhashable type`，而不是 IndexError——用 `except IndexError` 捕获一切非法下标的写法会漏掉这类输入错误。

第二段看批量分组接口与 lastindex/lastgroup 错觉。`group_multi_default_groups_dict=true` 精确核对了 `group()` 无参返回字符串、`group(0, 1, 3)` 多参返回元组 `('abc-123', 'abc', None)`、`groups()` 只含 1 到 N 号组（不含 0 号整匹配）、`m2.groups('NA')` 把未匹配组替换为 `'NA'` 而保留已匹配的 `'zz'`，以及 `groupdict('GD')` 键集合只有 `'first'` 和 `'g2'` 两个命名组、不含未命名第 3 组，未匹配命名组填默认值 `'GD'` 而不传参时填 None。`lastindex_lastgroup_branch_asymmetry=true` 对照两种分支：第一分支（命名组 g2 最后闭合）`lastindex` 为 2、`lastgroup` 为 `'g2'`；第二分支由未命名第 3 组最后闭合时 `lastindex` 为 3 而 `lastgroup` 为 None——所以 `lastgroup` 并不是 `lastindex` 的字符串形式，它只是用 lastindex 去查组名表、查不到名就返回 None。同一断言还验证了嵌套分组 `(a(b))` 匹配 `ab` 时 `lastindex` 是 1 而非 2：因为外层左括号在第 1 位、右括号比内层右括号更靠后闭合，lastindex 记录的是「最后完成闭合」的分组编号。`regs_span_unmatched_sentinels=true` 验证 `m2.regs` 是以第 0 组开头的二元组元组，未匹配第 2 组位置精确为 `(-1, -1)`，并且 `span(2)`、`start(2)`、`end(2)` 以及用组名 `'g2'` 查询都给出 `(-1, -1)` 或 `-1`，不会自动回退到相邻分组。

第三段逐条拆解 expand 模板规则。`expand_templates_and_errors=true` 确认 `\1`、`\g<1>`、`\g<first>` 都能引用同一分组，`\\` 展开成单个反斜杠字符，模板中的反斜杠加字母 n 的换行转义展开成码位 10 的单字符；未匹配组 `\3` 或 `[\g<g2>][\2]` 展开为空串（拼出来就是 `'[][]'`）；最关键的是 `\g<nope>` 抛的是 `IndexError`、消息含 `unknown group name 'nope'` 且 `isinstance(exc, re.error)` 为 False，同时断言 `re.PatternError is re.error` 在 3.13.10 为 True。`expand_numeric_and_group_errors=true` 把数字陷阱彻底验清：`\100` 被当成三位八进制 `100`（八进制 100 等于十进制 64）展开成单字符 `'@'` 而不是「第 1 组接两个 0」；`\08` 解析出八进制 `\0`（码位 0 的 NUL 字节）再接普通字符 `'8'`，`[ord(c) for c in ...]` 精确等于 `[0, 56]`（脚本只在内部断言码位列表，绝不向 stdout 打印控制字符）；`\0` 单独展开就是 `[0]`；而 `\4` 与 `\g<4>` 因组编号超出总组数抛 `PatternError`（`type(exc).__name__` 确为 `'PatternError'`，`isinstance(exc, re.error)` 为 True，消息含 `invalid group reference 4`）。因此写替换模板时想要十进制拼接或紧跟数字的组引用，永远优先用 `\g<1>` 尖括号语法把组名与后续数字显式隔开，并同时准备捕获 PatternError 与 IndexError 两类异常。

第四段核对 pos/endpos 窗口边界与类型契约。`pos_endpos_window_and_types=true` 表明给 `pat.search('abc', -5, 99)` 传越界窗口后返回的 `m.pos` 被截断为 0、`m.endpos` 被截断为串长 3（m.pos 和 m.endpos 保存的是截断后的窗口值）；当 pos 传 99、endpos 传 100 超出串长时同样截断到 3，空模式仍能在这个位置匹配出 `span() == (3, 3)` 的空串匹配。而 `pos > endpos`（例如 4 和 2）在 `match`、`search`、`fullmatch` 三个方法上都安静返回 None 不抛错，符合区间为空即无匹配的逻辑；传字符串 `'0'`、浮点 `1.5`、None 作 pos 或字符串 `'5'` 作 endpos 共 4 种组合全部抛 TypeError 且消息含 `cannot be interpreted as an integer`。脚本还验证了关键字参数写法 `pat.search('xxabc', pos=2, endpos=5)` 正常生效，以及模块级函数 `re.search('ABC', 'xxabc', 2)` 的第 3 个位置参数其实是 `flags`（2 就是 `re.IGNORECASE`），结果命中 `(2, 5)` 而非设置 pos——想在模块级函数上传 pos 只能先 `re.compile` 再调 Pattern 的方法。

## 常见报错与排查对照

下表整理了 Match 对象在分组索引、expand 模板展开、span 坐标读取和 pos/endpos 窗口裁剪过程中最常见的异常与误判，按报错类型、触发机制和处理建议三列对照，方便定位正则后处理代码里的边界问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| IndexError: no such group | 使用负下标、浮点数、切片、不存在的组名或超范围组号访问 Match | 先通过 pattern.groupindex 核对合法组名与编号，用 try/except IndexError 兜底 |
| TypeError: unhashable type: 'list' | 把列表、字典等不可哈希对象当分组下标传给下标或 group 方法 | 下标只传整数或字符串组名，调用前做 isinstance 类型检查 |
| PatternError: invalid group reference 4 at position 1 | expand 模板里写了超出实际分组数的数字引用如反斜杠 4 或 g<4> | 改用带尖括号的命名组引用形式，捕获 re.error（即 PatternError）做模板降级 |
| IndexError: unknown group name 'nope' | expand 模板里 g<尖括号> 写了不存在的命名分组触发组名查找失败 | 注意它不属于 re.error，需单独捕获 IndexError 或在展开前校验模板组名表 |
| 展开结果混入 NUL 控制字符 | 把反斜杠 08 当组号拼接导致八进制零字符解析 | 组号与后续数字拼接统一用尖括号 g<数字> 写法避免歧义 |
| lastgroup 为 None 但 lastindex 有值 | 最后闭合的是未命名分组，lastgroup 查不到对应组名按规则返回 None | 判断最后参与组优先读 lastindex 整数，需要组名时再结合 lastgroup 判空 |
| 锚点匹配范围与预期窗口不一致现象 | 误把 pos 当整串开头处理锚点，或对 Match 的 m.pos 属性当匹配起点使用 | 计算偏移统一用 start() 或 span()，需要绝对串首语义时先切子串再匹配 |

## 窗口锚点后顾词边界与哈希语义进阶

进阶脚本把 Match 放进更细的匹配语境里检验：`^`、`^` 多行、`$`、`\Z` 在不同 pos/endpos 组合下的落点差异，后顾、`\b` 词边界读取窗口左侧字符与前看被 endpos 截断的对比，空匹配真值与对象身份哈希，expand 非法转义和 bytes 模板类型契约，量词分组 lastindex、pos/endpos 负数与超界截断、模块函数 flags 位置参数陷阱以及多参 group 原子性与 `pattern.groups`/`groupindex` 元数据对应关系。

```python
import re
import sys


def check_adv_anchor_caret_and_a_window():
    s_m = 'xx\ndef'
    p_m = re.compile(r'^def', re.M)
    p_plain = re.compile(r'^def')
    p_a = re.compile(r'\Adef')
    s_plain = 'xxdef'

    m_spans = [p_m.search(s_m, pos, 6).span() if p_m.search(s_m, pos, 6) else None for pos in (0, 2, 3, 4)]
    plain_spans = [p_plain.search(s_plain, pos, 5).span() if p_plain.search(s_plain, pos, 5) else None for pos in (0, 2)]
    a_spans = [p_a.search('def', pos, 3).span() if p_a.search('def', pos, 3) else None for pos in (0, 1)]

    return (
        m_spans == [(3, 6), (3, 6), (3, 6), None]
        and plain_spans == [None, None]
        and a_spans == [(0, 3), None]
        and p_plain.search(s_plain, 0, 5) is None
        and re.compile(r'^xx').search('xxdef', 0, 5).pos == 0
    )


def check_adv_dollar_vs_z_endpos_newline():
    s2 = 'xxdef\nabc\n'
    p_d = re.compile(r'def$')
    p_z = re.compile(r'def\Z')
    p_dm = re.compile(r'def$', re.M)

    cases = [(2, 5), (2, 6), (0, 6), (3, 6), (0, 10)]
    d_res = []
    z_res = []
    dm_res = []
    for pos, endp in cases:
        md = p_d.search(s2, pos, endp)
        mz = p_z.search(s2, pos, endp)
        mm = p_dm.search(s2, pos, endp)
        d_res.append(md.span() if md else None)
        z_res.append(mz.span() if mz else None)
        dm_res.append(mm.span() if mm else None)

    return (
        d_res == [(2, 5), (2, 5), (2, 5), None, None]
        and z_res == [(2, 5), None, None, None, None]
        and dm_res == [(2, 5), (2, 5), (2, 5), None, (2, 5)]
    )


def check_adv_lookbehind_wordboundary_before_pos():
    s = 'xxdef\nabc\n'
    p_lb = re.compile(r'(?<=xx)def')
    m1 = p_lb.search(s, 2, 10)
    m2 = p_lb.search(s, 2, 5)
    m3 = p_lb.search(s, 4, 10)

    sb = 'xx def yydef'
    wb = re.compile(r'\bdef')
    w_pos3 = wb.search(sb, 3)
    w_nonword = wb.search('xx def', 3)
    w_wordprev = wb.search('xxdef', 2)

    return (
        m1 is not None and m1.span() == (2, 5) and (m1.pos, m1.endpos) == (2, 10)
        and m2 is not None and m2.span() == (2, 5)
        and m3 is None
        and w_pos3 is not None and w_pos3.span() == (3, 6)
        and w_nonword is not None and w_nonword.span() == (3, 6)
        and w_wordprev is None
    )


def check_adv_lookahead_endpos_fullmatch_window():
    p_la = re.compile(r'def(?=abc)')
    la_short = p_la.search('defabc', 0, 3)
    la_full = p_la.search('defabc', 0, 6)

    p_fm = re.compile(r'[a-z]+')
    s = 'xxabc def\nend'
    fm1 = p_fm.fullmatch(s, 0, 5)
    fm2 = p_fm.fullmatch(s, 0, 8)
    fm3 = p_fm.fullmatch(s, 0, 13)
    fm4 = p_fm.fullmatch('xxabc def', 2, 5)
    m_normal = p_fm.match('xxabc def', 2, 5)

    return (
        la_short is None
        and la_full is not None and la_full.span() == (0, 3)
        and fm1 is not None and fm1.span() == (0, 5) and (fm1.pos, fm1.endpos) == (0, 5)
        and fm2 is None
        and fm3 is None
        and fm4 is not None and fm4.span() == (2, 5)
        and m_normal is not None and m_normal.span() == (2, 5)
    )


def check_adv_match_bool_empty_hash_identity():
    me = re.match(r'', 'abc')
    a = re.match(r'\d+', '123')
    b = re.match(r'\d+', '123')
    pat = re.compile(r'[a-z]+', re.I)
    c = pat.fullmatch('AbC')
    return (
        me is not None
        and bool(me) is True
        and me.span() == (0, 0)
        and me.group() == ''
        and (a == b) is False
        and a is not b
        and len({a, b}) == 2
        and len({a: 1, b: 2}) == 2
        and len({a, a}) == 1
        and a.re.pattern == r'\d+'
        and c is not None and c.group() == 'AbC' and c.re is pat and c.re.flags == pat.flags and a.re.pattern == pat.pattern.replace('[a-z]+', r'\d+')
    )


def check_adv_expand_bad_escape_and_bytes():
    pat = re.compile(r'(?P<first>[a-z]+)-(\d+)')
    m = pat.search('abc-123', 0, 7)

    q_ok = False
    try:
        m.expand(r'\q')
    except re.PatternError as exc:
        q_ok = isinstance(exc, re.error) and 'bad escape' in str(exc)

    none_ok = False
    try:
        m.expand(None)
    except TypeError:
        none_ok = True

    mb_src = b'ab'
    mb = re.match(b'a(b)', mb_src)
    bytes_ok = (
        mb is not None
        and isinstance(mb.group(0), bytes)
        and mb.group(1) == b'b'
        and mb.string is mb_src
        and mb.expand(br'\1') == b'b'
        and mb.expand(br'<\g<1>>') == b'<b>'
    )
    bytes_tpl_err = False
    try:
        mb.expand(r'\1')
    except TypeError:
        bytes_tpl_err = True

    return q_ok and none_ok and bytes_ok and bytes_tpl_err and m.expand(r'\g<1>-\1') == 'abc-abc'


def check_adv_lastindex_quantifier_and_alternation():
    mq = re.match(r'(ab)+', 'ababab')
    p2 = re.compile(r'(?P<a>x)(?:(?P<b>y)|z)')
    mxz = p2.match('xz')
    mxy = p2.match('xy')
    p3 = re.compile(r'(?P<one>a)|(?P<two>b)')
    mb = p3.match('b')

    return (
        mq.lastindex == 1
        and mq.group(1) == 'ab'
        and mq.groups() == ('ab',)
        and mq.span(1) == (4, 6)
        and mxz.lastindex == 1
        and mxz.lastgroup == 'a'
        and mxz.groups() == ('x', None)
        and mxy.lastindex == 2
        and mxy.lastgroup == 'b'
        and mb.lastindex == 2
        and mb.lastgroup == 'two'
    )


def check_adv_pos_endpos_negative_clamp_bytes():
    s = 'abc'
    m_neg = re.compile(r'abc').search(s, -1, 99)
    m_neg_e = re.compile(r'').search(s, 0, -1)
    m_none_e = re.compile(r'abc').search(s, 0, -1)
    m_past = re.compile(r'').search(s, 99, 100)
    m_eq = re.compile(r'').search(s, 2, 2)

    return (
        m_neg is not None and (m_neg.pos, m_neg.endpos) == (0, 3)
        and m_neg_e is not None and m_neg_e.span() == (0, 0) and (m_neg_e.pos, m_neg_e.endpos) == (0, 0)
        and m_none_e is None
        and m_past is not None and m_past.span() == (3, 3) and m_past.pos == 3 and m_past.endpos == 3
        and m_eq is not None and m_eq.span() == (2, 2)
    )


def check_adv_module_flags_vs_pattern_pos_args():
    s = 'xxabc'
    m_mod = re.search('ABC', s, 2)
    m_mod_no_pos = re.search(r'^abc', 'xxabc', re.I)
    pat = re.compile('b')
    m_3arg = pat.search('abc', 1)
    m_3args = pat.search('abc', 1, 3)
    err4 = False
    try:
        pat.search('abc', 0, 3, 99)
    except TypeError:
        err4 = True
    m_full = pat.search('abcb', 0, 3)

    return (
        m_mod is not None and m_mod.span() == (2, 5)
        and m_mod_no_pos is None
        and m_3arg is not None and (m_3arg.pos, m_3arg.endpos, m_3arg.span()) == (1, 3, (1, 2))
        and m_3args is not None and (m_3args.pos, m_3args.endpos) == (1, 3)
        and err4
        and m_full is not None and m_full.span() == (1, 2)
    )


def check_adv_multi_group_atomicity_and_re_pattern():
    pat = re.compile(r'(?P<first>[a-z]+)-(?:(?P<g2>\d+)|(\w+))')
    m = pat.search('abc-123', 0, 7)
    dup = m.group(1, 1) == ('abc', 'abc') and m.group('first', 'first') == ('abc', 'abc')
    err1 = False
    try:
        m.group(0, 99)
    except IndexError as exc:
        err1 = str(exc) == 'no such group'
    err2 = False
    try:
        m.group(0, 'nope')
    except IndexError as exc:
        err2 = str(exc) == 'no such group'

    return (
        dup
        and err1
        and err2
        and m.re.groups == 3
        and len(m.regs) == m.re.groups + 1
        and dict(m.re.groupindex) == {'first': 1, 'g2': 2}
        and m.re.groupindex['first'] == 1
        and m.re.groupindex['g2'] == 2
        and m.span('first') == (m.start(1), m.end(1))
        and m.span('g2') == (m.start(2), m.end(2))
    )


checks = [
    ('adv_anchor_caret_and_a_window', check_adv_anchor_caret_and_a_window),
    ('adv_dollar_vs_z_endpos_newline', check_adv_dollar_vs_z_endpos_newline),
    ('adv_lookbehind_wordboundary_before_pos', check_adv_lookbehind_wordboundary_before_pos),
    ('adv_lookahead_endpos_fullmatch_window', check_adv_lookahead_endpos_fullmatch_window),
    ('adv_match_bool_empty_hash_identity', check_adv_match_bool_empty_hash_identity),
    ('adv_expand_bad_escape_and_bytes', check_adv_expand_bad_escape_and_bytes),
    ('adv_lastindex_quantifier_and_alternation', check_adv_lastindex_quantifier_and_alternation),
    ('adv_pos_endpos_negative_clamp_bytes', check_adv_pos_endpos_negative_clamp_bytes),
    ('adv_module_flags_vs_pattern_pos_args', check_adv_module_flags_vs_pattern_pos_args),
    ('adv_multi_group_atomicity_and_re_pattern', check_adv_multi_group_atomicity_and_re_pattern),
]

results = []
for key, fn in checks:
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))

if len(results) != 10 or len({k for k, _ in results}) != 10 or not all(v for _, v in results):
    failed = ','.join(k for k, v in results if not v)
    sys.stderr.write('failed checks: ' + failed + '\n')
    sys.exit(1)

sys.stdout.write('\n'.join(k + '=true' for k, _ in results) + '\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_anchor_caret_and_a_window=true
adv_dollar_vs_z_endpos_newline=true
adv_lookbehind_wordboundary_before_pos=true
adv_lookahead_endpos_fullmatch_window=true
adv_match_bool_empty_hash_identity=true
adv_expand_bad_escape_and_bytes=true
adv_lastindex_quantifier_and_alternation=true
adv_pos_endpos_negative_clamp_bytes=true
adv_module_flags_vs_pattern_pos_args=true
adv_multi_group_atomicity_and_re_pattern=true
```

第一组专看锚点在 pos/endpos 窗口里的真实语义。`adv_anchor_caret_and_a_window=true` 在 `'xx' 加换行再接 'def'`（其中换行符位于索引 2）上测多行模式 `^def`：pos 传 0、2 甚至 3 都能在 `(3, 6)` 匹配到 `'def'`，但 pos 传 4 就返回 None。这说明多行 `^` 并不是简单地要求匹配位置大于等于 pos，它在检查候选位置时还会看前一个字符是不是换行：pos 等于 3 时前一个字符索引 2 恰好是换行符，所以窗口从 3 开始并不妨碍 `^` 认可 3 是行首；而没有多行标志的普通 `^` 只认真实字符串索引 0，在 `'xxdef'` 上 pos 为 0 或 2 都匹配不到 def，`\A` 同样严格只认索引 0（在 `'def'` 上 pos 传 1 直接 None）。`adv_dollar_vs_z_endpos_newline=true` 用 `'xxdef换行abc换行'` 对比 `$` 与 `\Z`：窗口 endpos 为 5（刚好停在 `'def'` 后、换行前）时两者都在 `(2, 5)` 匹配；当 endpos 扩大到 6（把 `'def'` 后面的换行符也包进窗口）时，`def$` 仍在 `(2, 5)` 匹配成功——因为 `$` 允许在窗口末尾或窗口内最后一个换行符之前收尾，而 `def\Z` 变成 None，因为 Python 的 `\Z` 严格只在 endpos 位置匹配、绝不提前一个换行符；当 endpos 继续扩大到 10 时两者对普通模式都为 None，而开了多行标志的 `def$` 又能越过内部换行在 `(2, 5)` 命中。`adv_lookahead_endpos_fullmatch_window=true` 接着验证窗口两侧的非对称：`def(?=abc)` 在 `'defabc'` 上 endpos 传 3 返回 None（向前断言不能读到 endpos 之外的 `abc`），endpos 传 6 才能匹配；而 `fullmatch` 配合窗口时把 `[pos, endpos)` 视为完整待匹配串，`'xxabc def换行end'` 在 `(0, 5)` 窗口（即 `'xxabc'`）整体匹配 `[a-z]+` 成功且 `m.pos` 为 0、`m.endpos` 为 5，窗口 `(0, 8)` 因含空格失败，在 `'xxabc def'` 上窗口 `(2, 5)` 也能完整匹配 `'abc'`。

第二组验证后顾、词边界与 Match 对象身份语义。`adv_lookbehind_wordboundary_before_pos=true` 显示窗口左边界不是一道隔离墙：`(?<=xx)def` 在 pos 等于 2 时仍能命中 `(2, 5)`，因为后顾读取的是原字符串里 `pos` 之前的字符 `'xx'`（且 m.pos 属性仍记录传入的窗口左端 2 而非后顾起点），pos 推到 4 时才失败；`\b` 词边界同样参考 pos 前一个字符，在 `'xx def'` 上 pos 为 3 时前一个是空格所以构成词边界匹配 `(3, 6)`，在 `'xxdef'` 上 pos 为 2 时前一个是字母 `'x'`、两边都是单词字符所以不构成词边界返回 None。`adv_match_bool_empty_hash_identity=true` 检查 Match 的布尔与容器行为：匹配空串的对象 `re.match(r'', 'abc')` 不为 None、`bool(m)` 严格为 True、`span()` 为 `(0, 0)` 且 `group()` 为空串；两个分别调用产生的相同内容匹配 `a` 与 `b` 之间 `a == b` 是 False、`a is b` 是 False，放进 set 得到长度 2、作为 dict 键放入得到 2 个键，而同一个对象重复放入集合长度为 1——Match 使用对象身份（identity）默认相等与哈希，所以缓存键若按匹配文本或 span 去重不能用 Match 实例本身当键，应该改用 `m.span()` 或 `m.group()` 当键。断言末尾还确认 `m.re` 就是原编译对象且 `m.re.flags` 等于 `pat.flags`。

第三组深入 expand 边界、量词 lastindex 与负数截断。`adv_expand_bad_escape_and_bytes=true` 补充模板错误和 bytes 分支：`m.expand(r'\q')` 抛 `PatternError`（属于 `re.error` 子体系）消息含 bad escape，传 `None` 模板抛 TypeError；对 bytes 正则 `re.match(b'a(b)', ...)` 得到的 Match 对象 `group()` 返回 bytes 且 `m.string is 原 bytes 对象` 成立，用 bytes 模板 `br'\1'` 或 `br'<\g<1>>'` 展开返回对应 bytes，而给它传 str 类型模板 `r'\1'` 则抛 TypeError——模板类型必须和匹配字符串类型一致（str 对 str、bytes 对 bytes）。`adv_lastindex_quantifier_and_alternation=true` 验证量词与交替对 lastindex 的影响：`(ab)+` 重复 3 次匹配后 `group(1)` 只保留最后一次迭代的 `'ab'` 且 `span(1)` 是最后一次的 `(4, 6)`，虽然整个量词从 0 开始匹配；`(?P<a>x)(?:(?P<b>y)|z)` 在走 z 分支（b 组未参与）时 `lastindex` 回退为已匹配的最后组 1 且 `lastgroup` 为 `'a'`，走 y 分支时才变为 2 与 `'b'`，交替 `(?P<one>a)|(?P<two>b)` 走第二分支则为 `lastindex` 2、`lastgroup` 为 `'two'`。`adv_pos_endpos_negative_clamp_bytes=true` 精确确认负数与超界参数并非 Python 切片语义：`pos` 传 -1 截断为 0 而不是 `len-1`，`endpos` 传 -1 同样截断为 0（因此非空模式在 `[0, 0)` 空窗口搜不到，空模式可在 `(0, 0)` 匹配），`pos` 与 `endpos` 传超过串长的 99 或 100 时都截断到串长 3 并在末尾形成 `(3, 3)` 匹配，而 `pos` 等于 `endpos`（同为 2）时空窗口只匹配空模式返回 `(2, 2)`。

第四组把模块函数参数差异与 Pattern 元数据对应起来收尾。`adv_module_flags_vs_pattern_pos_args=true` 演示为什么从 `pat.search(s, pos, endpos)` 换成模块级 `re.search` 容易写错：模块级 `re.search(pattern, string, flags=0)` 只接收 2 到 3 个位置参数，传第 3 个整数 `2` 表示 flags（`re.IGNORECASE`）让 `'ABC'` 在 `'xxabc'` 里命中 `(2, 5)`，给模块级 `re.search` 传 `r'^abc'` 加第 3 个参数 `re.I` 后锚点依然按整串首工作；而编译对象 `pat.search('abc', 1)` 只传 pos 时 `endpos` 默认取字符串全长（属性 `m.endpos` 等于 3），同时传 `(1, 3)` 时 m.pos 和 m.endpos 都记录窗口值，给 `pat.search` 传第 4 个位置参数直接抛 TypeError 消息表明最多 3 个参数；窗口 `(0, 3)` 内搜索 `'b'` 只命中窗口内的 `(1, 2)` 而不会越过 endpos 去碰索引 3 的 `'b'`。`adv_multi_group_atomicity_and_re_pattern=true` 最后核对 group 多参行为与 Pattern 元数据：`m.group(1, 1)` 和 `m.group('first', 'first')` 允许重复参数并返回两个相同元素的元组；多参调用中只要有一个组非法（如 `m.group(0, 99)` 或 `m.group(0, 'nope')`）整个方法就抛消息为 `no such group` 的 IndexError，不会先返回部分结果；`m.re.groups` 为分组总数 3（不含第 0 组），`len(m.regs)` 等于 `groups + 1`，`dict(m.re.groupindex)` 精确是 `{'first': 1, 'g2': 2}`（只含命名组到编号的映射，不含未命名组），按名字取 `span('first')` 与按编号取 `span(1)` 完全一致。

## 注意事项与适用边界

- Match 下标遇到不存在的组、切片、浮点数或负下标都统一抛 IndexError，唯独不可哈希对象会先抛 TypeError；批处理外部输入时若只想兜底组名错误，不要把 except IndexError 写成捕获一切下标异常。
- expand 模板里数字引用紧跟阿拉伯数字或紧跟零时极易被按八进制解析，产生 NUL 等不可见控制字符；涉及组号拼接时一律改用 `\g<数字>` 或命名组 `\g<名字>` 形式，并在模板校验阶段拦截非法组号与未知组名。
- pos 与 endpos 只限制主匹配区间和 m.pos/m.endpos 属性值，后顾与词边界仍会读取 pos 之前的原串字符；若业务要求严格独立子串语义（含词边界隔离），应先切出独立子串再执行搜索或匹配。
- Match 实例按对象身份判等与哈希，放进 set 不会按文本合并；模块级 re.search 第 3 参是 flags 不是 pos，迁移时改用关键字参数。

