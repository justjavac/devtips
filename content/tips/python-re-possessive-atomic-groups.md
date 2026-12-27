---
title: Python 占有量词与原子组实测：回溯锁定边界与静默漏替换
slug: python-re-possessive-atomic-groups
summary: 占有量词与原子组锁定内部已消费字符或分支，不再回退；误加到仍需让位的模式会让替换静默失效。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-09'
publishedAt: '2026-09-09'
tags:
- python
- re
- regex
- backtracking
- stdlib
---

Python 3.11 起加入的占有量词与原子组能直接锁住正则内部已经做出的消费决策，在 Python 3.13.10 上用来裁剪回溯路径非常直接，但前提是把不准回退的范围与仍然可以改选的外层边界弄清楚。

普通贪婪量词并不是傻乎乎地一口吞到底：比如 `a*` 在字符串 `aaa` 上会先吞掉全部三个字符，可一旦后面的 `a` 因为无字符可用而失败，引擎就会回退一步，把最后一个 `a` 让给后面的模式，于是 `a*a` 整体匹配成功。把量词改成占有写法 `a*+` 后，含义变为「按原规则尽量多吃，但吃下去的字符一个也不吐出来」，所以 `a*+` 吞完三个 `a` 后尾部 `a` 匹配失败且拒绝回退，整条模式在 `re.match` 下返回 `None`。原子组 `(?>...)` 把同一思想推广到一段子模式：组内先按正常优先级尝试分支与量词，一旦组本身匹配成功离开组边界，外部后续失败时不允许再退回组内重新分配或改选分支。

最容易误判的地方是以为「锁定」等于「结果总变短」或「结果总变 False」。本机实测 `a{1,3}+a` 对 `aaaa` 全匹配成功：占有量词吃满上限 3 个 `a` 后，仍剩下 1 个正好够后面的 `a` 使用；只有上限扩大到能吃光输入的 `a{1,4}+a` 才失败。同样，`re.search` 与 `re.findall` 在后续模式不与已消费字符冲突时，结果和普通量词完全一致，连匹配跨度与空匹配位置都不变。真正改变结果的场景几乎都来自「后续模式仍需要从前面量词吞掉的字符集里拿字符」或「分支组内首选分支能走通、但出口条件不满足」。

另外两个边界在写业务正则时非常关键。其一是原子性只管组内，不管外层并列分支：当整条候选分支失败时，正则引擎依然可以尝试正则中位于原子组之外的下一个并列分支。其二是给原子组外面再套普通量词时，外层的重复次数仍然可以回退——外层可以整轮放弃一次重复，只是不能钻进已经完成的那一轮里换分支。把这两条和「占有写法可能让脱敏替换静默零命中」放在一起理解，才能既享受削减回溯的收益，又不写出把明文原样放过的正则。

## 操作与核心参数

下面代码在短字符串上直接对照普通贪婪、占有量词与原子组的 `match` 和 `fullmatch` 结果，观察分支顺序如何决定原子组成败，再演示把 `\d*\d{4}` 误改成 `\d*+\d{4}` 时脱敏替换静默漏掉明文的对照，并打印原子组内部捕获组与外层分支兜底的实测值。

```python
import re

print('a*a on aaa:', re.match(r'a*a', 'aaa') is not None)
print('a*+a on aaa:', re.match(r'a*+a', 'aaa') is not None)
print('(?>a*)a on aaa:', re.match(r'(?>a*)a', 'aaa') is not None)

for pat in (r'(ab|a)b', r'(?>ab|a)b', r'(?>a|ab)b'):
    m = re.fullmatch(pat, 'ab')
    print(f'fullmatch {pat} on ab ->', m.group(0) if m else None)

print('a{1,3}+a on aaaa:', bool(re.fullmatch(r'a{1,3}+a', 'aaaa')))
print('a{1,4}+a on aaaa:', bool(re.fullmatch(r'a{1,4}+a', 'aaaa')))

text = 'card=12345678'
leaked = re.sub(r'\d*+\d{4}', '[MASK]', text)
masked = re.sub(r'\d*\d{4}', '[MASK]', text)
print('possessive mask result:', leaked)
print('greedy mask result:', masked)
assert leaked == 'card=12345678' and masked == 'card=[MASK]'

m = re.match(r'(?>a(b))c', 'abc')
print('capture inside atomic group:', m.group(1))
print('outer alt fallback on aa:', bool(re.fullmatch(r'(?:a*+a|aa)', 'aa')))
print('re.error is re.PatternError:', re.error is re.PatternError)
```

| 本机实测行为与边界 | 作用与匹配规则 | 本机实测行为与边界 |
|---|---|---|
| `a*+` 和 `a++` 星号与加号占有量词写法 | 分别匹配前导零次或一次以上的字符，吃满后拒绝吐出任何已匹配字符 | 在 `aaa` 上 `a*+` 搭配后续 `a` 失败而 `a*` 成功；单独全匹配 `a++` 仍能正常吃掉整串 `a` |
| `a?+` 与 `a{1,3}+` 可选及有界占有量词写法 | 占有可选与有界占有重复，上限内贪婪吃满且不回退让位 | `a?+a` 全匹配单个 `a` 失败；`a{1,3}+a` 全匹配 `aaaa` 成功，说明不是结果总变假 |
| `(?>...)` 原子组（锁定组内分支与消费） | 包装一段子模式，离开组后锁定内部已选分支与消费位置 | 分支组首选 `ab` 时原子组不再改选 `a`；调换分支顺序让首选为 `a` 后同一输入转为匹配成功 |
| `re.sub` 替换函数搭配占有量词写法 | 对输入执行全局替换，未找到匹配位置时原样返回输入字符串 | 把尾部仍吃数字的模式改成占有量词会零命中且不报错，脚本实测替换结果与未脱敏原文逐字相同 |
| `re.findall` 查找全部非重叠匹配结果 | 返回所有非重叠匹配或捕获内容，重叠跨度按左到右推进 | 在无需回溯的样例中占有与普通星号输出列表一致；空匹配策略与普通星号相同会产生空串项 |
| 量词内部捕获组与外部反向引用的对应关系说明 | 原子组不改分组编号，匹配成功后内部捕获值照常可读 | `(?>a(b))c` 的 `group(1)` 为 `b`；外部反向引用仍能引用该组捕获文本完成后续匹配 |
| `re.error` 与 `re.PatternError` 异常类别名 | Python 3.13 中两者为同一个异常类的别名引用 | 实测 `re.error is re.PatternError` 为真，异常类名为 `PatternError`，`isinstance` 均成立 |

## 日志账号脱敏从普通正则迁移到占有量词

设想你在维护一条日志清洗流水线，需要把日志里 card 字段后面的账号数字做掩码处理。现有规则是保留行内前缀、把数字段整体替换成 `[MASK]`，用 `re.sub` 对一批形如 card=12345678 的字符串做替换。有人看到正则性能文章说「占有量词可以避免回溯」，于是顺手把 `\d*` 改成 `\d*+`，指望 `\d*+\d{4}` 跑得更快更稳。这个改动在语法上完全合法，Python 3.13.10 编译和运行都不报任何错误，可替换结果却是原文原封不动返回：`\d*+` 先把后面所有数字吞光，尾部的 `\d{4}` 永远拿不到四个字符，而又不允许 `\d*+` 吐出四个数字，整条模式在每个数字串上都失败。

这类故障最危险的地方在于它是静默逻辑回退而不是异常。`re.sub` 在没有匹配点时的契约就是返回原字符串，因此监控里没有报错、单测里如果只断言「运行不抛异常」也会全绿，但敏感字段就这样以明文进入日志仓库或第三方观测平台。本机用短样例 card=12345678 实测，占有版本输出仍是完整的 card=12345678，普通版本则正确变成 card=[MASK]。同理，如果把通用的「字母数字 token 末尾校验位」模式从 `\w*(\w)` 改成 `\w*+(\w)`，后面括号里的捕获组永远分不到字符，原本用来提取尾字符的分组也会直接失配。

正确的迁移姿势是先用「冲突字符是否同类」筛选候选模式。后续需要的分隔符或字面量如果不在前面量词的字符类里，例如 `a*+b` 配 `aaab`，前面吃掉 `a` 不会影响后面找 `b`，此时占有量词不改变匹配跨度，又能阻止前缀部分失败后无休止地回退重试；反过来，像 `a*+a`、`\d*+\d{4}`、`\w*+(\w)` 这种尾部还要吃同一类字符的结构，必须把量词改回普通写法，或者重新设计不重叠的分隔结构。迁移验收时不要只看耗时，要把「普通版能匹配而新版漏匹配」的差集样本与 `re.sub` 替换前后对照纳入回归测试，所有测试样本用不超过二十字符的短串就足以暴露语义分叉。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import re
import sys


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def check_greedy_vs_possessive():
    m = re.match(r'a*a', 'aaa')
    p = re.match(r'a*+a', 'aaa')
    return m is not None and m.span() == (0, 3) and m.group(0) == 'aaa' and p is None


def check_atomic_star():
    a = re.match(r'(?>a*)a', 'aaa')
    b = re.match(r'(?>a*)b', 'aaab')
    return a is None and b is not None and b.group(0) == 'aaab' and b.span() == (0, 4)


def check_atomic_branch_order():
    normal = re.fullmatch(r'(ab|a)b', 'ab')
    locked = re.fullmatch(r'(?>ab|a)b', 'ab')
    swapped = re.fullmatch(r'(?>a|ab)b', 'ab')
    return (
        normal is not None
        and normal.group(0) == 'ab'
        and locked is None
        and swapped is not None
        and swapped.group(0) == 'ab'
    )


def check_optional_and_bounded_possessive():
    return (
        re.fullmatch(r'a?a', 'a') is not None
        and re.fullmatch(r'a?+a', 'a') is None
        and re.fullmatch(r'a{1,4}a', 'aaaa') is not None
        and re.fullmatch(r'a{1,4}+a', 'aaaa') is None
        and re.fullmatch(r'a{1,3}+a', 'aaaa') is not None
        and re.fullmatch(r'a{2,4}+', 'aaa') is not None
    )


def check_findall_compatible_case():
    got_p = re.findall(r'a*+', 'aaa b')
    got_n = re.findall(r'a*', 'aaa b')
    got_g = re.findall(r'(a*+)b?', 'aabaa')
    return got_p == ['aaa', '', '', ''] and got_p == got_n and got_g == ['aa', 'aa', '']


def check_search_spans_without_conflict():
    m1 = re.search(r'\d++', 'a123b456')
    m2 = re.search(r'\d+', 'a123b456')
    star_p = re.search(r'\d*+', 'a123b456')
    star_n = re.search(r'\d*', 'a123b456')
    p_all = re.search(r'a++', 'aaa')
    return (
        m1 is not None
        and m2 is not None
        and m1.span() == (1, 4)
        and m2.span() == (1, 4)
        and m1.group(0) == '123'
        and star_p is not None
        and star_n is not None
        and star_p.span() == (0, 0)
        and star_n.span() == (0, 0)
        and p_all is not None
        and p_all.span() == (0, 3)
        and re.search(r'a++a', 'aaa') is None
        and re.search(r'a+a', 'aaa').span() == (0, 3)
    )


def check_sub_silent_noop_possessive():
    masked_p = re.sub(r'\d*+\d{4}', '[MASK]', 'acct=12345678')
    masked_n = re.sub(r'\d*\d{4}', '[MASK]', 'acct=12345678')
    sub_a_p = re.sub(r'a++a', 'X', 'aaaa aab')
    sub_a_n = re.sub(r'a+a', 'X', 'aaaa aab')
    return (
        masked_p == 'acct=12345678'
        and masked_n == 'acct=[MASK]'
        and sub_a_p == 'aaaa aab'
        and sub_a_n == 'X Xb'
    )


def check_atomic_capture_groups_preserved():
    m = re.match(r'(?>a(b))c', 'abc')
    ref = re.fullmatch(r'(?>a(b))c\1', 'abcb')
    named = re.match(r'(?>(?P<x>a+)b)c', 'aabc')
    return (
        m is not None
        and m.group(1) == 'b'
        and m.groups() == ('b',)
        and ref is not None
        and ref.group(1) == 'b'
        and named is not None
        and named.group('x') == 'aa'
        and named.groups() == ('aa',)
        and named.span(1) == (0, 2)
    )


def check_repeated_group_numbering():
    m = re.match(r'(a)+', 'aaa')
    mix = re.match(r'(a)(?>b(c))', 'abc')
    noncap = re.fullmatch(r'(?>a)', 'a')
    return (
        m is not None
        and m.group(1) == 'a'
        and m.groups() == ('a',)
        and len(m.groups()) == 1
        and mix is not None
        and mix.groups() == ('a', 'c')
        and mix.span() == (0, 3)
        and noncap is not None
        and noncap.groups() == ()
    )


def check_uncontested_fullmatch_agreement():
    patterns = (r'a+', r'a++', r'(?>a+)', r'a*', r'a*+', r'(?>a*)')
    inputs = ('a', 'aa', 'aaaa')
    all_ok = True
    for s in inputs:
        for pat in patterns:
            if re.fullmatch(pat, s) is None:
                all_ok = False
    empty_ok = (
        re.fullmatch(r'a++', '') is None
        and re.fullmatch(r'(?>a+)', '') is None
        and re.fullmatch(r'a*+', '') is not None
        and re.fullmatch(r'(?>a*)', '') is not None
    )
    return all_ok is True and empty_ok is True


checks = [
    ('greedy_star_backtracks_vs_possessive_fails', check_greedy_vs_possessive),
    ('atomic_star_blocks_backtracking_like_possessive', check_atomic_star),
    ('atomic_branch_order_decides_fullmatch', check_atomic_branch_order),
    ('optional_and_bounded_possessive_limits', check_optional_and_bounded_possessive),
    ('findall_same_when_no_backtrack_conflict', check_findall_compatible_case),
    ('search_span_unchanged_when_no_conflict', check_search_spans_without_conflict),
    ('sub_possessive_can_silently_skip_input', check_sub_silent_noop_possessive),
    ('atomic_group_preserves_inner_captures', check_atomic_capture_groups_preserved),
    ('repeated_group_keeps_single_group_number', check_repeated_group_numbering),
    ('uncontested_fullmatch_agreement', check_uncontested_fullmatch_agreement),
]
results = [(name, run_check(fn)) for name, fn in checks]
if len(results) != 10 or not all(v is True for _, v in results):
    for name, ok in results:
        print(f'{name}={ok}')
    sys.exit(1)
for name, _ in results:
    print(f'{name}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
greedy_star_backtracks_vs_possessive_fails=true
atomic_star_blocks_backtracking_like_possessive=true
atomic_branch_order_decides_fullmatch=true
optional_and_bounded_possessive_limits=true
findall_same_when_no_backtrack_conflict=true
search_span_unchanged_when_no_conflict=true
sub_possessive_can_silently_skip_input=true
atomic_group_preserves_inner_captures=true
repeated_group_keeps_single_group_number=true
uncontested_fullmatch_agreement=true
```

![Python 占有量词与原子组实测：回溯锁定边界与静默漏替换 终端实测输出截图](/images/python-re-possessive-atomic-groups-output.png)

前三行直接锁定占有量词与原子组最核心的分叉。`greedy_star_backtracks_vs_possessive_fails=true` 同时断言了普通 `a*a` 在 `aaa` 上匹配成功且 `span` 为 `(0, 3)`、`group(0)` 为 `aaa`，而 `a*+a` 返回 `None`：普通 `a*` 的贪婪只是「优先多试」，失败时允许引擎退一格把字符让给后缀；占有量词的契约是拒绝退让，哪怕拒绝退让会让整条匹配彻底失败。`atomic_star_blocks_backtracking_like_possessive=true` 验证 `(?>a*)a` 在 `aaa` 上同样失败，而 `(?>a*)b` 在 `aaab` 上匹配出完整 `aaab`、跨度 `(0, 4)`，说明原子组包住量词后锁定效果与单量词占有写法一致，而且只要后缀 `b` 不抢 `a` 就能照常成功。`atomic_branch_order_decides_fullmatch=true` 则展示原子组对分支顺序的敏感：普通 `(ab|a)b` 在 `ab` 全匹配成功，因为它选 `ab` 后失败还能退回组内改选 `a`；`(?>ab|a)b` 锁定首选 `ab` 后没有字符留给最后的 `b` 而失败；一旦把组内顺序调成首选 `a`，剩下一个 `b` 正好被后缀吃掉，全匹配立刻转为成功。

第四到第六行解释「为什么占有不等于结果总变短」。`optional_and_bounded_possessive_limits=true` 把 `a?a` 与 `a?+a`、有界 `{1,4}` 普通与占有形式放在同一断言里：普通可选与有界写法可以通过让出一个 `a` 满足尾部条件，占有版本在容量足够吃光输入时失败；但它同时断言 `a{1,3}+a` 对 `aaaa` 全匹配成功、`a{2,4}+` 单独对 `aaa` 全匹配成功，因为前者最多吃 3 个还剩 1 个，后者上限 4 下限时 2 只需吃下 3 个本就完全合规。`findall_same_when_no_backtrack_conflict=true` 对照 `re.findall(r'a*+', 'aaa b')` 与 `r'a*'` 都得到 `['aaa', '', '', '']`，连带捕获的 `(a*+)b?` 在 `aabaa` 上也得到与普通版相同的三个分组结果，证明「不需要回退时占有量词不会偷偷改变单次匹配能吃的长度或空匹配行为」。`search_span_unchanged_when_no_conflict=true` 进一步核对 `re.search`：`\d++` 与 `\d+` 在 `a123b456` 上都从位置 1 匹配到 4，抓到 `123`；而允许匹配零个字符的 `\d*+` 与 `\d*` 都在位置 0 就返回空匹配 `(0, 0)`，因为 `search` 优先最早起点且星号允许零次，这与占有无关。

第七、第八行是工程上最容易踩中的坑与最容易误解的捕获行为。`sub_possessive_can_silently_skip_input=true` 给出两组实测对照：`re.sub(r'a++a', 'X', 'aaaa aab')` 原样返回 `aaaa aab` 而普通 `a+a` 得到 `X Xb`；更贴近业务的是 `\d*+\d{4}` 配 `'acct=12345678'` 原样漏出数字，普通 `\d*\d{4}` 才替换成 `'acct=[MASK]'`。原因在回溯路径被斩断后后缀无解，`re.sub` 按契约跳过无匹配区段且不产生任何异常。`atomic_group_preserves_inner_captures=true` 澄清「原子组会不会把捕获也清掉」的疑问：不会，原子性只限制重选路径，不清除匹配产物——`(?>a(b))c` 成功后 `group(1)` 为 `b`、`groups()` 为 `('b',)`，原子组外的反向引用 `\1` 仍能用这个捕获值把 `abcb` 全匹配成功；命名组 `(?>(?P<x>a+)b)c` 同样能通过 `group('x')` 读出 `'aa'`，且 `span(1)` 精确为 `(0, 2)`。

最后两行补齐分组计数与无冲突全匹配的全貌。`repeated_group_keeps_single_group_number=true` 验证 `(a)+` 在 `aaa` 上虽然重复三次，仍然只有 1 个捕获组编号、`groups()` 长度为 1 且保存最后一次捕获 `'a'`，这属于正则分组编号的基本规则，和是否套原子组无关；混排 `(a)(?>b(c))` 得到 `('a', 'c')`，非捕获原子组 `(?>a)` 的 `groups()` 为空元组。`uncontested_fullmatch_agreement=true` 对 `a+`、`a++`、`(?>a+)`、`a*`、`a*+`、`(?>a*)` 六种写法在纯 `a` 短串 `'a'`、`'aa'`、`'aaaa'` 上做 `re.fullmatch` 全部一致成功，并额外核对空串边界：`a++` 与 `(?>a+)` 因下限为 1 不接受空串，而 `a*+` 与 `(?>a*)` 下限为 0 接受空串。十条输出合起来把一句话讲透：占有与原子改变的是「失败后的可选退路」，不改变成功时组编号、捕获提取或与其他字符不冲突时的匹配跨度。

## 常见报错与排查对照

占有量词与原子组的故障大多不抛异常，而是表现为匹配结果从真变假、捕获组为空或替换原样返回。下面按本机实测现象整理常见误用、底层原因与可直接落地的处理方法，便于在代码评审与排障时对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 账号或卡号脱敏后明文原样保留未变 | 给数字前缀加占有量词后尾部仍要匹配同批数字，后缀拿不到字符导致零命中 | 后缀与量词共享字符类时不要用占有写法；对替换前后增加脱敏覆盖率断言 |
| 原子分支组在 fullmatch 下由真变假 | 组内首选分支吞掉了尾部需要的字符，离开原子组后不允许改选备选分支 | 把更短且能配合后缀的分支放前面，或评估是否真需要禁止组内回退 |
| 误写 a**+ 或 a{2,1}+ 编译失败 | 叠加量词记号触发 multiple repeat，或下限大于上限触发 repeat 范围错误 | 用括号明确量词作用层级；检查有界量词上下限顺序，不要直接连写两个量词 |
| except 判断里纠结 re.error 还是 PatternError | Python 3.13 两类名是同一异常对象别名，异常字符串类型名显示为 PatternError | 直接用 isinstance 捕获 re.error 即可；需要展示类名时预期看到 PatternError |
| 以为原子组失败后外层备选分支也不能试 | 混淆了组内锁定与整条正则路径的排他控制流 | 需要多候选结构时把候选放在原子组外层并列分支中，分别验证各分支命中 |
| 后行断言改用占有量词仍报定宽错误 | re 的后行断言定宽限制与量词是否占有无关，变长重复仍不满足定宽要求 | 改用等宽分支如固定两字符分支，或调整为普通前缀匹配后检查位置 |
| findall 输出里出现空字符串误判异常 | 星号类量词本身允许零次匹配，search 和 findall 按规则推进并保留空匹配 | 需要至少一个字符时把星号换成加号量词，或先用非空约束过滤输入 |
| 为演示性能差异给嵌套量词喂超长坏串 | 病态回溯在普通引擎上呈指数增长，测试进程会被卡到超时而非快速给结果 | 只用二十字符以内的布尔与跨度差验证语义；线上优化靠结构评审不靠长跑压测 |

## 原子组锁定范围、重复计数与编译期边界深挖

进阶脚本进一步划清三条容易混淆的边界：原子组锁定失败后外层并列分支是否仍有兜底机会、原子组外再套普通量词时哪些能退哪些不能退、以及单个占有量词与单个原子包量词在批量输入下是否严格等价，同时核对 Python 3.13 异常属性、后行定宽与局部内联标志。全部样例均为不超过二十字符的短输入，不断言任何耗时数值。

```python
import re
import sys


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def compile_error(pat):
    try:
        re.compile(pat)
    except Exception as exc:
        return exc
    return None


def check_outer_alternative_escape_hatch():
    first_fails = re.fullmatch(r'(?>ab|a)b', 'ab') is None
    outer_alt = re.fullmatch(r'(?:(?>ab|a)b|ab)', 'ab')
    poss_alone = re.fullmatch(r'a*+a', 'aa')
    poss_outer_alt = re.fullmatch(r'(?:a*+a|aa)', 'aa')
    return (
        first_fails is True
        and outer_alt is not None
        and outer_alt.group(0) == 'ab'
        and poss_alone is None
        and poss_outer_alt is not None
        and poss_outer_alt.group(0) == 'aa'
    )


def check_quantified_atomic_releases_iterations():
    wrapped = re.fullmatch(r'(?>a)+a', 'aa')
    direct_poss = re.fullmatch(r'a++a', 'aa')
    normal = re.fullmatch(r'(?:a)+a', 'aa')
    ab_on_abb = re.fullmatch(r'(?>ab|a)+b', 'abb')
    ab_on_abab = re.fullmatch(r'(?>ab|a)+b', 'abab')
    plain_on_abab = re.fullmatch(r'(?:ab|a)+b', 'abab')
    return (
        wrapped is not None
        and direct_poss is None
        and normal is not None
        and ab_on_abb is not None
        and ab_on_abab is None
        and plain_on_abab is not None
    )


def check_quantified_atomic_branch_committed():
    atomic_loop = re.fullmatch(r'(?>a|ab)+c', 'abc')
    plain_loop = re.fullmatch(r'(?:a|ab)+c', 'abc')
    return atomic_loop is None and plain_loop is not None and plain_loop.group(0) == 'abc'


def check_possessive_atomic_equivalence_grid():
    pairs = ((r'a*+', r'(?>a*)'), (r'a++', r'(?>a+)'), (r'a?+', r'(?>a?)'))
    inputs = ('', 'a', 'aa', 'aaa')
    suffixes = ('', 'a', 'aa', 'b')
    count = 0
    for q_poss, q_atom in pairs:
        for s in inputs:
            for suf in suffixes:
                count += 1
                if bool(re.fullmatch(q_poss + suf, s)) != bool(re.fullmatch(q_atom + suf, s)):
                    return False
    return count == 48 and bool(re.fullmatch(r'a*+a', 'aaa')) is False


def check_sub_atomic_branch_lock_leaves_text():
    locked = re.sub(r'(?>ab|a)b', 'X', 'ab xab')
    normal = re.sub(r'(?:ab|a)b', 'X', 'ab xab')
    return locked == 'ab xab' and normal == 'X xX'


def check_word_greedy_tail_group_conflict():
    p = re.match(r'\w*+(\w)', 'abcd')
    n = re.match(r'\w*(\w)', 'abcd')
    f_p = re.findall(r'a++a', 'aaaa')
    f_n = re.findall(r'a+a', 'aaaa')
    fa_p = re.findall(r'a*+b', 'aaab aab')
    return (
        p is None
        and n is not None
        and n.group(1) == 'd'
        and n.span() == (0, 4)
        and f_p == []
        and f_n == ['aaaa']
        and fa_p == ['aaab', 'aab']
    )


def check_python313_pattern_error_alias():
    if re.error is not re.PatternError or type(re.error).__name__ != 'type':
        return False
    specs = (
        (r'a{2,1}+', 'min repeat greater than max repeat', 2),
        (r'a**+', 'multiple repeat', 2),
        (r'(?>a', 'unterminated subpattern', 0),
    )
    for pat, needle, pos in specs:
        err = compile_error(pat)
        if err is None:
            return False
        if not (isinstance(err, re.error) and isinstance(err, re.PatternError)):
            return False
        if type(err).__name__ != 'PatternError':
            return False
        if needle not in err.msg or err.pos != pos:
            return False
    return True


def check_lookbehind_fixed_width_boundary():
    e1 = compile_error(r'(?<=a+)b')
    e2 = compile_error(r'(?<=a|bc)b')
    ok_e1 = isinstance(e1, re.error) and 'fixed-width' in e1.msg
    ok_e2 = isinstance(e2, re.error) and 'fixed-width' in e2.msg
    m1 = re.search(r'(?<=ab|cd)X', 'abX')
    m2 = re.search(r'(?<=ab|cd)X', 'cdX')
    m3 = re.search(r'(?<=ab|cd)X', 'adX')
    return ok_e1 and ok_e2 and m1 is not None and m2 is not None and m3 is None


def check_scoped_flags_and_global_flag_position():
    scoped_ok = (
        re.fullmatch(r'(?i:abc)DEF', 'AbcDEF') is not None
        and re.fullmatch(r'(?i:abc)DEF', 'abcdef') is None
    )
    toggle_ok = (
        re.fullmatch(r'(?i)(?-i:abc)abc', 'abcABC') is not None
        and re.fullmatch(r'(?i)(?-i:abc)abc', 'abcabc') is not None
        and re.fullmatch(r'(?i)(?-i:abc)abc', 'ABCabc') is None
    )
    err = compile_error(r'ab(?i)cd')
    pos_ok = isinstance(err, re.error) and 'global flags' in err.msg and err.pos == 2
    local_off = (
        re.fullmatch(r'(?i)ab(?-i:cd)', 'ABcd') is not None
        and re.fullmatch(r'(?i)ab(?-i:cd)', 'ABCD') is None
    )
    return scoped_ok and toggle_ok and pos_ok and local_off


def check_spans_and_search_positions_after_atomic():
    m = re.match(r'(?>x(a+)y)', 'xaaay')
    bad_search = re.search(r'(?>ab|a)b', 'zab')
    good_search = re.search(r'(?:ab|a)b', 'zab')
    return (
        m is not None
        and m.group(1) == 'aaa'
        and m.span(1) == (1, 4)
        and m.span(0) == (0, 5)
        and m.start() == 0
        and m.end() == 5
        and m.expand(r'\1') == 'aaa'
        and bad_search is None
        and good_search is not None
        and good_search.span() == (1, 3)
    )


checks = [
    ('outer_alternative_escape_hatch_still_works', check_outer_alternative_escape_hatch),
    ('quantified_atomic_releases_whole_iterations', check_quantified_atomic_releases_iterations),
    ('quantified_atomic_branch_committed_per_pass', check_quantified_atomic_branch_committed),
    ('possessive_matches_single_atomic_group_grid', check_possessive_atomic_equivalence_grid),
    ('sub_atomic_branch_lock_leaves_text_unchanged', check_sub_atomic_branch_lock_leaves_text),
    ('word_possessive_tail_group_conflict', check_word_greedy_tail_group_conflict),
    ('pattern_error_alias_and_invalid_possessive_syntax', check_python313_pattern_error_alias),
    ('lookbehind_fixed_width_boundary_verified', check_lookbehind_fixed_width_boundary),
    ('scoped_inline_flags_and_global_flag_position', check_scoped_flags_and_global_flag_position),
    ('span_positions_and_search_after_atomic_lock', check_spans_and_search_positions_after_atomic),
]
results = [(name, run_check(fn)) for name, fn in checks]
if len(results) != 10 or not all(v is True for _, v in results):
    for name, ok in results:
        print(f'{name}={ok}')
    sys.exit(1)
for name, _ in results:
    print(f'{name}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
outer_alternative_escape_hatch_still_works=true
quantified_atomic_releases_whole_iterations=true
quantified_atomic_branch_committed_per_pass=true
possessive_matches_single_atomic_group_grid=true
sub_atomic_branch_lock_leaves_text_unchanged=true
word_possessive_tail_group_conflict=true
pattern_error_alias_and_invalid_possessive_syntax=true
lookbehind_fixed_width_boundary_verified=true
scoped_inline_flags_and_global_flag_position=true
span_positions_and_search_after_atomic_lock=true
```

前三行专门拆解「锁定到底锁住了哪一层」这一最容易被讲错的问题。`outer_alternative_escape_hatch_still_works=true` 用两组对照证明原子锁不锁外层：单独跑 `(?>ab|a)b` 在 `ab` 上全匹配失败，但写成外层并列形式后在 `'ab'` 上 `re.fullmatch` 成功并拿到 `'ab'`；同理单独 `a*+a` 在 `'aa'` 上失败，放进 `aa` 的外层候选并列后仍然成功。原因是正则回溯在离开原子组后只是「不能退回该组内部改主意」，这一条候选分支整体失败时，引擎照旧可以放弃整条分支、跳去尝试并列的下一个分支。`quantified_atomic_releases_whole_iterations=true` 展示第二个反直觉点：`(?>a)+a` 在 `'aa'` 上全匹配成功，而 `a++a` 失败——外层普通加号包在原子组外面时，可以放弃「一整轮重复」来腾出字符，而每一轮内部只消耗一个 `a`；但占有量词直接修饰 `a`，每一颗 `a` 都不准让。该检查还同时验证 `(?>ab|a)+b` 在 `'abb'` 上成功、在 `'abab'` 上失败而普通分支组在 `'abab'` 上成功，说明整轮伸缩与组内改选是两种不同动作。`quantified_atomic_branch_committed_per_pass=true` 再把后者钉死：`(?>a|ab)+c` 对 `'abc'` 全匹配失败，普通 `(?:a|ab)+c` 成功且整体匹配 `'abc'`，因为第一轮原子组已锁定分支 `a`，后续循环无法退回那一轮把它改选成 `ab`。

第四、第五行用批量网格与替换结果把「等价范围」和「不等价场景」分开。`possessive_matches_single_atomic_group_grid=true` 对三组对应写法——星号占有对星号原子、加号占有对加号原子、问号占有对问号原子——在四种输入长度与四种后缀组合共 48 个组合上逐一比对 `re.fullmatch` 布尔值，结果全部一致，并反向确认其中确实存在与普通贪婪写法结果不同的用例，保证网格不是恒真摆设。这说明只针对单个量词时，`a*+` 与 `(?>a*)` 语义等价，原子组的不可替代性在于能包住多步序列或分支结构。`sub_atomic_branch_lock_leaves_text_unchanged=true` 则给出和 basic 不同的替换分叉：对 `'ab xab'` 执行 `re.sub`，普通分支组把两处都替换成 `X` 得到 `'X xX'`，而原子分支组 `(?>ab|a)b` 在每个候选位置都先选 `ab` 导致尾部 `b` 落空且拒绝改选 `a`，最终一处都没替换、原样返回 `'ab xab'`。这提醒做字符串改写时，原子组会同时改变「能否命中」而不只是「内部怎么找」。

第六、第七行聚焦字符类冲突与 Python 3.13 编译异常细节。`word_possessive_tail_group_conflict=true` 验证 `\w*+(\w)` 在 `'abcd'` 上返回 `None`，普通 `\w*(\w)` 则匹配整串并把末尾 `'d'` 捕获到 `group(1)`、跨度 `(0, 4)`；同一检查还确认 `findall` 下 `a++a` 在 `'aaaa'` 上给出空列表而 `a+a` 给出整串，而后缀不冲突的 `a*+b` 在 `'aaab aab'` 上正常抓到两个非重叠片段。`pattern_error_alias_and_invalid_possessive_syntax=true` 实测 `re.error is re.PatternError` 为真且 `type(re.error).__name__` 为 `'type'`，并逐一捕获 `a{2,1}+`、`a**+`、未闭合原子组三种编译错误：它们都同时满足 `isinstance` 对 `re.error` 与 `re.PatternError` 为真、运行时 `type(err).__name__` 显示为 `'PatternError'`，且异常对象的 `msg` 属性分别包含上下限颠倒、`multiple repeat` 与未闭合子模式关键字、`pos` 分别精确落在对应字符偏移位置。这里脚本特意断言 `err.msg` 与 `err.pos` 属性，而不是比对带中文或格式化后缀的完整 `str(err)`，写解析错误日志时同样建议用这两个字段。

最后三行补齐位置跨度以及作为点缀的相邻编译规则，主线仍落在原子语义上。`lookbehind_fixed_width_boundary_verified=true` 验证后行断言并没有因为新量词而放宽：变长重复和不等宽分支编译时照样抛 `re.error` 且错误消息含定宽提示，而等宽双分支后行断言能正常匹配两种等宽前缀、拒绝错误前缀——如果你考虑用占有写法处理后行，先记住定宽检查发生在编译期、根本走不到回溯策略。`scoped_inline_flags_and_global_flag_position=true` 核对局部忽略大小写 `DEF` 大小写边界、`(?-i:...)` 局部关闭忽略大小写的三组字符串对照，并确认全局忽略标志写在表达式中间会因全局标志位置报错且 `pos` 精确为 2，而改用局部作用域写法后在 `'ABcd'` 上成功、在 `'ABCD'` 上失败。`span_positions_and_search_after_atomic_lock=true` 回到本篇主线收尾：原子组内捕获的 `span(1)` 与整体 `span(0)` 精确反映已消费字符位置，`m.expand` 配合反向引用能取回组内文本；同时在带前缀干扰的短串上对比搜索函数，原子分支锁失败导致 `search` 找不到匹配，而普通分支组回溯改选后在靠后位置匹配到子串且跨度为 `(1, 3)`，再次说明「原子锁定」与「搜索起点推进」是两层独立机制。

## 注意事项与适用边界

- 本篇所有性能与安全结论都建立在短样例语义验证上：不要用几十上百字符的嵌套量词坏输入在本机或 CI 里试「病态回溯有多慢」，指数级回溯会直接卡死进程；验证占有与原子差异只需断言匹配布尔、分组文本或 span 即可。
- 占有量词与原子组在 Python 3.11 才加入 re 模块，旧版 Python 不认识这套语法。跨版本脚本若要在 3.10 及更早环境运行，不能假设 `a*+` 或 `(?>...)` 可用，应先确认解释器版本或改用等价的分支重构。
- 捕获组里的反向引用读取的是「该组最后一次成功匹配时留下的文本」，原子组只阻止重选分支、不清空这个值；但在循环或可选分支未命中时，对应组内容可能是未参与匹配的空值状态，取 group 前仍需处理 None 或默认值逻辑。
- Python 3.13 中编译异常对象 type(e).__name__ 显示为 PatternError；测试或监控不要按旧类名字符串硬比较，优先用 isinstance(e, re.error) 判断。

