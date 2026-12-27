---
title: rlcompleter 状态机与补全后缀：缓存陷阱与属性过滤
slug: python-rlcompleter-complete-state-machine
summary: complete 仅在 state=0 重算缓存；换文本须重置 state，callable 括号取决于参数表。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-27'
publishedAt: '2026-08-27'
tags:
- python
- rlcompleter
- readline
- completion
- stdlib
---

脱离 readline 与交互终端，直接实例化标准库 rlcompleter.Completer 调用 complete 方法，讲透 REPL 按 Tab 补全背后的状态机、后缀生成、缓存与属性过滤规则。

在 Python 交互式解释器里输入 os.pa 按 Tab 能跳出 os.path，输入类实例后面加点号按 Tab 能列出方法，这些体验背后并不神秘，核心实现就是纯 Python 文件 Lib/rlcompleter.py 里的 Completer 类。很多开发者以为它必须依赖 GNU readline 或真实终端才能工作，其实模块顶部 try import readline 失败时只是把内部标记置为 False，Completer 类本身照常可实例化，直接调用 .complete(text, state) 就能纯内存确定性测试所有规则。这给写单元测试、给自研 REPL 或简易代码编辑器做补全适配层带来了极大便利，但也意味着你得自己搞懂它的调用协议——Completers 的官方 docstring 写得很简短：对同一个 text 从 state 等于 0 开始连续递增调用直到返回 None，很多人照着字面做完一轮循环，却在用户修改输入文本后直接拿 state 等于 1 继续问，结果拿到了上一轮完全不相干的旧候选。

本篇所有断言都在本机 Python 3.13.10 上直接实例化 Completer 完成，自定义测试类固定包含普通属性、单下划线私有属性、列表属性、带默认参数的方法以及 @property 描述符属性，候选收集辅助函数只返回纯 list，遇到 None 立即 break，绝不混入自定义哨兵字符串污染列表长度。实测覆盖的反直觉细节非常密集：构造器传入空字典 {} 与不传参数 None 走的行为分支不同，use_main_ns 的值是整数 1 或 0 而不是布尔 True/False，用 is True 断言整数 1 会直接失败；实例的 namespace 属性对默认构造器而言是首次补全时才惰性绑定的，实例的 matches 缓存属性也是在第一次执行 complete 后才出现在实例字典里。另外 global_matches 返回列表并不是全局字母序——关键字永远排最前，随后按你传入字典的插入遍历顺序拼接，最后才是 builtins 字典，而且 complete 对全局补全同样不做 sort；只有属性补全 attr_matches 在返回前显式调用了 matches.sort()。

更值得关注的是安全性与副作用边界。读源码可以看到 complete 对含点号的文本走 attr_matches，内部先用正则提取最后一个点前缀作为表达式 expr，然后执行 eval(expr, self.namespace) 求出对象，再调用 dir 与 getattr 去判断成员是否 callable 以决定加不加括号。模块 docstring 自带明确的 WARNING：属性补全不是纯静态字符串匹配，遇到带自定义 __getattr__ 或 __dir__ 钩子的对象会执行对象自己的 Python 代码。本篇用两个良性的纯计数实验把这条边界实证出来：一个是外部列表记录次数的 @property getter，证明补全确实不会执行 property 的取值函数（对应 bpo-44752 专门优化）；另一个是自定义 __dir__ 返回虚构属性名并配合 __getattr__ 记录调用名的类，实测补全一次 complete(text, 0) 后 __dir__ 被调一次、__getattr__ 被触发访问对应属性名，而随后 state 等于 1 的调用因为直接读缓存并没有再次触发钩子。理解这些机制后，你既能写出符合 readline 协议的补全适配器，也知道为什么只能对可信命名空间和干净数据对象使用它。

## 操作与核心参数

下面这段核心代码在纯内存里演示 complete 从 state 0 到耗尽返回 None 的标准序列、callable 开闭括号规则与关键字三类后缀、跨 text 不换 state 读到旧缓存与重置 state 0 恢复、属性三级下划线过滤与 @property 无括号结果，以及 use_main_ns 整数标志。输出 7 行固定 xxx=true 便于核对。

```python
import rlcompleter
class BoxDemo:
    def __init__(self):
        self.name_val = 11
        self._secret = 99
        self.items_list = [1, 2]
    def run_item(self, x=1):
        return x
    @property
    def prop_val(self):
        return 5
def dt_func_one():
    return 1
def collect(comp, text):
    out = []
    for st in range(50):
        v = comp.complete(text, st)
        if v is None:
            break
        out.append(v)
    return out
ns = {'dt_alpha_one': 1, 'dt_alpha_two': 2, 'plain_other': 4}
c = rlcompleter.Completer(ns)
seq = [c.complete('dt_alpha', s) for s in range(3)]
cf = rlcompleter.Completer({'dt_func_one': dt_func_one})
ok_suffix = collect(cf, 'dt_func_one') == ['dt_func_one()'] and rlcompleter.Completer({}).complete('len', 0) == 'len('
ck = rlcompleter.Completer({})
ok_kw = ck.complete('try', 0) == 'try:' and ck.complete('final', 0) == 'finally:' and ck.complete('Tr', 0) == 'True' and ck.complete('lambd', 0) == 'lambda '
cs = rlcompleter.Completer(ns)
cs.complete('dt_alpha', 0)
stale, fresh = cs.complete('plain_other', 1), None
fresh = cs.complete('plain_other', 0)
ca = rlcompleter.Completer({'box': BoxDemo(), 'num_obj': 123})
want_box = ['box.items_list', 'box.name_val', 'box.prop_val', 'box.run_item(']
ok_attr = collect(ca, 'box.') == want_box and collect(ca, 'box._') == ['box._secret'] and collect(ca, 'box.run') == ['box.run_item(']
ok_attr = ok_attr and collect(ca, 'num_obj.bit_length') == ['num_obj.bit_length()']
ok_none = ca.complete('box().run', 0) is None and ca.complete('box["a"].run', 0) is None and ca.complete('no_such_obj_zz.attr', 0) is None
dt_core_global = 7
cd, ce = rlcompleter.Completer(), rlcompleter.Completer({})
ok_main = cd.use_main_ns == 1 and type(cd.use_main_ns) is int and ce.use_main_ns == 0 and type(ce.use_main_ns) is int
ok_main = ok_main and cd.complete('dt_core_global', 0) == 'dt_core_global'
rows = [('state_seq', seq == ['dt_alpha_one', 'dt_alpha_two', None]), ('callable_suffix', ok_suffix), ('keyword_suffix', ok_kw)]
rows += [('cache_state0', stale == 'dt_alpha_two' and fresh == 'plain_other'), ('attr_levels', ok_attr), ('expr_guard', ok_none), ('main_ns_flag', ok_main)]
for k, v in rows:
    print('rl_' + k + '=' + str(bool(v)).lower())
```

| 实测返回与工程注意事项 | 协议与源码判定条件 | 实测返回与工程注意事项 |
|---|---|---|
| Completer(namespace=None) | namespace 非空且非 dict 抛 TypeError；为 None 时 use_main_ns=1，否则为 0 | 显式传 dict（含空 dict {}）时实例直接绑定该 dict；默认 None 首次 complete 才绑定 __main__.__dict__ |
| complete(text, state) 状态机 | 仅 state==0 时重算 self.matches 并按是否含点号分派；state>0 直接索引 self.matches[state] | 索引越界捕获 IndexError 返回 None；换 text 不重置 state 会读旧缓存甚至返回上一轮候选 |
| global_matches 关键字来源 | 遍历 kwlist 加 softkwlist：try/finally 加冒号，8 个特定词不加后缀，其余关键字加一个空格 | try 补全为带冒号串、final 得 finally 加冒号、Tr 得 True 无空格、lambd 得 lambda 加一个尾部空格 |
| global_matches 字典来源与 _callable_postfix | 依次查 self.namespace 与 builtins.__dict__ 并用 seen 去重；非 callable 原样返回，callable 先加开括号 | inspect.signature 参数表为空才补闭括号（如 dt_func_one()），有参数含默认参只留开括号（如 len(） |
| attr_matches 正则与 eval | 用正则提取点前 expr 与点后 attr，对 expr 执行 eval，正则匹配失败或求值异常返回空列表 | box().run、box["a"].run 首 state 返回 None；正则未锚定结尾，box.run_item(x) 会被截断解析 |
| attr_matches 下划线过滤与放宽 | attr 为空设 noprefix 为单下划线，attr 为单下划线设为双下划线，其余为 None；空结果循环放宽 | box. 隐藏私有与 dunder 得 4 项；box._ 放行单下划线私有名仍挡双下划线；box.__ 出现 dunder 成员 |
| @property 描述符的特殊处理分支 | isinstance(getattr(type(obj), word, None), property) 为真时直接 append 候选并 continue | 候选形如 box.prop_val 不带括号，且不会调用 getter 函数；非 property 属性仍会 getattr 检查 callable |
| use_main_ns 与 namespace 绑定 | complete 开头若 self.use_main_ns 为真则执行 self.namespace = __main__.__dict__ | use_main_ns 类型是 int 值 1 或 0 而非 bool；默认实例每次 complete 自动跟随 __main__ 全局字典更新 |

## 为沙盒代码编辑器编写隔离补全适配层

假设你在给团队内部的 Python 脚本沙盒写一个轻量 Web 编辑器补全后端：前端编辑器在用户敲代码停顿或按 Tab 时，把光标前的当前标识符文本 text 发给后端，后端在用户当前脚本的命名空间字典 ns 里返回候选列表。为了安全与隔离，你不能让补全器去补全 __main__ 模块的全局变量，而希望它只看沙盒执行命名空间 ns 的内容；同时你希望函数补全出来带括号、用户接着输参数时只补半个开括号，私有成员默认不打扰但用户主动敲下划线时又愿意展示。最直接的方案就是实例化 rlcompleter.Completer(ns)，复用标准库现成的规则，前端或后端适配层负责维护每个会话、每个补全上下文的 state 游标。

第一版实现很容易写出这样的伪代码：后端缓存一个全局 Completer 实例，用户每次请求补全就从上次结束的位置接着加一调 complete。用户在输入框里先敲 dt_alpha 按了一次 Tab 看到第一个候选 dt_alpha_one，接着没有继续按 Tab 而是删掉重敲了 plain_other 并触发了自动补全——如果后端只传 text 和自增游标而忘记在新 text 到来时把 state 归零，就会重现本篇 adv 里的经典脏读：complete 对 state 非 0 的调用根本不看你新传的 text，直接返回 self.matches 列表里对应下标的旧元素，用户明明敲的是 plain_other 却收到 dt_alpha_two。更糟的是如果旧缓存更短，直接索引越界被 except IndexError 捕获返回 None，表现成「有时补全莫名失灵」的偶发 bug。修复方案非常明确：在适配层把 key 设为规范化后的 text（以及命名空间版本号），只要 text 发生变化或重新开始一次补全会话，第一次调用必须传 state=0，随后对同一个 text 递增 1、2 直到拿到 None 为止。

第二层设计是命名空间隔离与顺序预期。显式传入 ns 字典的 Completer(ns) 会把 use_main_ns 设为整数 0，complete 不会把它改写成 __main__.__dict__，所以你增删 ns 里的键（例如沙盒执行了新的赋值语句往同一 dict 里塞了新变量），下一次 state=0 调用就会实时看到新键。但要注意两点：一是它除了搜你的 ns 还会自动搜 builtins.__dict__，空命名空间也能补出 len 加开括号；如果 ns 里自己定义了同名普通变量比如整型 len，它会遮蔽内置函数 len，补全结果是不带括号的原名。二是返回顺序并不是前端容易假设的全局字典序：global_matches 关键字排在最前面，随后按 ns 的键插入顺序来，只有属性补全结果经过字母排序。前端若直接展示列表，建议按返回顺序原样显示或自行做稳定排序，不要一边递增 state 一边对单条流式结果假设顺序。最后，若补全对象包含外部传入的复杂实例，务必在隔离进程里运行补全逻辑，因为属性补全的 eval、getattr、dir 都会真实执行对象代码，不要把不可信业务对象直接暴露在主服务进程内。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import rlcompleter


class DTDemo:
    def __init__(self):
        self.name_val = 11
        self._secret = 99
        self.items_list = [1, 2]

    def run_item(self, x=1):
        return x

    @property
    def prop_val(self):
        return 5


def dt_func_one():
    return 1


def make_ns():
    return {'dt_alpha_one': 1, 'dt_alpha_two': 2, 'dt_beta_one': 3, 'plain_other': 4, '_dt_private': 5}


def collect(comp, text):
    items = []
    for state in range(50):
        val = comp.complete(text, state)
        if val is None:
            break
        items.append(val)
    return items


def check_sig_and_identity():
    ns = make_ns()
    c = rlcompleter.Completer(ns)
    return str(inspect.signature(rlcompleter.Completer)) == '(namespace=None)' and c.namespace is ns and type(c.use_main_ns) is int and c.use_main_ns == 0


def check_dir_names():
    ca = rlcompleter.Completer({'box': DTDemo()})
    before = sorted(n for n in dir(ca) if not n.startswith('_'))
    return before == ['attr_matches', 'complete', 'global_matches', 'namespace', 'use_main_ns']


def check_alpha_states():
    c = rlcompleter.Completer(make_ns())
    seq = [c.complete('dt_alpha', s) for s in range(3)]
    return seq == ['dt_alpha_one', 'dt_alpha_two', None] and type(seq[2]).__name__ == 'NoneType'


def check_dt_and_private_prefix():
    c = rlcompleter.Completer(make_ns())
    return collect(c, 'dt_') == ['dt_alpha_one', 'dt_alpha_two', 'dt_beta_one'] and collect(c, '_dt') == ['_dt_private']


def check_full_name_self():
    c = rlcompleter.Completer(make_ns())
    return collect(c, 'dt_beta_one') == ['dt_beta_one'] and c.complete('dt_beta_one', 0) == 'dt_beta_one' and c.complete('dt_beta_one', 1) is None


def check_callable_postfix():
    cf = rlcompleter.Completer({'dt_func_one': dt_func_one, 'dt_plain_int': 10})
    ce = rlcompleter.Completer({})
    return collect(cf, 'dt_func_one') == ['dt_func_one()'] and collect(cf, 'dt_plain_int') == ['dt_plain_int'] and ce.complete('len', 0) == 'len('


def check_method_postfix():
    ca = rlcompleter.Completer({'box': DTDemo(), 'num_obj': 123})
    return collect(ca, 'box.run_item') == ['box.run_item('] and collect(ca, 'num_obj.bit_length') == ['num_obj.bit_length()']


def check_keyword_suffixes():
    ck = rlcompleter.Completer({})
    return (
        ck.complete('try', 0) == 'try:'
        and ck.complete('final', 0) == 'finally:'
        and ck.complete('Tr', 0) == 'True'
        and ck.complete('Fals', 0) == 'False'
        and ck.complete('lambd', 0) == 'lambda '
        and collect(ck, 'try') == ['try:']
        and collect(ck, 'lambd') == ['lambda ']
    )


def check_box_dot_four():
    ca = rlcompleter.Completer({'box': DTDemo()})
    items = collect(ca, 'box.')
    return len(items) == 4 and items == ['box.items_list', 'box.name_val', 'box.prop_val', 'box.run_item('] and 'box._secret' not in items and 'box.__dict__' not in items


def check_underscore_levels():
    ca = rlcompleter.Completer({'box': DTDemo()})
    one_u = collect(ca, 'box._')
    two_u = collect(ca, 'box.__')
    return one_u == ['box._secret'] and 'box.__dict__' not in one_u and 'box.__class__()' in two_u and 'box._secret' not in two_u and two_u == sorted(two_u)


checks = [
    ('signature_and_namespace_identity', check_sig_and_identity),
    ('dir_before_complete_five_names', check_dir_names),
    ('state_machine_alpha_exhaustion', check_alpha_states),
    ('state_machine_dt_and_private_prefix', check_dt_and_private_prefix),
    ('full_name_prefix_matches_self', check_full_name_self),
    ('callable_postfix_zero_vs_nonzero_params', check_callable_postfix),
    ('method_postfix_bound_and_builtin', check_method_postfix),
    ('keyword_suffix_three_categories', check_keyword_suffixes),
    ('attr_box_dot_four_sorted_items', check_box_dot_four),
    ('attr_underscore_progressive_filter', check_underscore_levels),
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
signature_and_namespace_identity=true
dir_before_complete_five_names=true
state_machine_alpha_exhaustion=true
state_machine_dt_and_private_prefix=true
full_name_prefix_matches_self=true
callable_postfix_zero_vs_nonzero_params=true
method_postfix_bound_and_builtin=true
keyword_suffix_three_categories=true
attr_box_dot_four_sorted_items=true
attr_underscore_progressive_filter=true
```

![rlcompleter 状态机与补全后缀：缓存陷阱与属性过滤 终端实测输出截图](/images/python-rlcompleter-complete-state-machine-output.png)

basic 前 3 行 `signature_and_namespace_identity=true`、`dir_before_complete_five_names=true`、`state_machine_alpha_exhaustion=true` 建立了构造契约与状态机的最基本事实。`signature_and_namespace_identity=true` 核对 inspect.signature(rlcompleter.Completer) 字符串精确为 (namespace=None)，传入自定义字典 ns 后实例的 c.namespace is ns 为 True——保存的是你传入字典对象本身的引用而非副本，同时显式传字典时 use_main_ns 的类型严格为 int 且值等于 0。`dir_before_complete_five_names=true` 检查的是刚构造、还没调用过任何 complete 的新实例：过滤掉下划线开头的属性名后，dir 的非下划线名字精确为 attr_matches、complete、global_matches、namespace、use_main_ns 五个。这里有个源码细节值得注意：类上只有前两个方法和 complete 方法定义，namespace 是 __init__ 里绑定的实例属性，而 matches 缓存属性此时根本还没创建——所以默认无参构造器在首次 complete 之前实例字典里连 namespace 都没有。`state_machine_alpha_exhaustion=true` 演示官方标准用法：对固定字典里的 dt_alpha_one 与 dt_alpha_two 两个键，用 text 等于 dt_alpha 依次调 state 为 0、1、2，返回值精确依次为字符串 dt_alpha_one、字符串 dt_alpha_two 和 None，耗尽返回值的类型名精确为 NoneType。只要看到 None 就代表这一轮候选耗尽，调用方应当停止递增 state，而不是继续往上加到 10、20。

第 4、5 两行 `state_machine_dt_and_private_prefix=true` 与 `full_name_prefix_matches_self=true` 讲清了前缀匹配的边界规则。在测试字典包含 dt_alpha_one、dt_alpha_two、dt_beta_one、plain_other、_dt_private 五个键（按此插入顺序写入）的前提下，`state_machine_dt_and_private_prefix=true` 验证 dt_ 前缀收集到的纯候选列表为这三个 dt_ 名字、不含 plain_other 也不含下划线开头的 _dt_private——因为下划线名字的第二个字符不是 d，不满足 startswith 前缀相等；但当你把输入前缀改成 _dt 时，候选列表精确等于只有 _dt_private 一个元素的列表，随后再读一个 state 就是 None。源码 global_matches 对 namespace 与 builtins 里的名字只做 word[:n] == text 切片相等判断，没有任何「默认隐藏下划线名字」的逻辑，这一点和后面属性补全默认隐藏下划线形成鲜明对比。`full_name_prefix_matches_self=true` 则回答了一个常见疑问：当用户已经把名字打全成 dt_beta_one 再按 Tab 会怎样？实测 state 为 0 时依然返回字符串 dt_beta_one（前缀比较用的是切片相等 startswith 语义，包含字串与自身相等的情形），state 为 1 才返回 None。也就是说已经完整的唯一候选再按一下 Tab 不会跳到别的词，而是先把这个名字本身返回一次。

第 6、7、8 三行 `callable_postfix_zero_vs_nonzero_params=true`、`method_postfix_bound_and_builtin=true`、`keyword_suffix_three_categories=true` 把补全字符串「尾巴长什么样」的三大来源规则一次性讲透。先看 `callable_postfix_zero_vs_nonzero_params=true`：自定义命名空间里放了一个零参数函数 dt_func_one 和一个整数值 dt_plain_int，补全前者返回单元素列表只含字符串 dt_func_one()——开闭圆括号成对齐全；补全后者返回裸名字 dt_plain_int 没有任何括号。再把命名空间换成空字典 {} 补全 len，第一候选精确是只有半个开括号的字符串 len(：这个函数不在你给的空字典里，而是从 builtins.__dict__ 里自动回退搜出来的。括号为何有时闭合有时张开？看 _callable_postfix 源码：只要 callable(val) 为真就先给 word 拼一个左圆括号，然后尝试 inspect.signature(val).parameters；参数表为空才再拼一个右圆括号，有任意参数就保留单左括号，inspect.signature 抛 ValueError 也保留单左括号。`method_postfix_bound_and_builtin=true` 把这条规则放到属性方法上验证：绑定方法 box.run_item 虽然定义签名是 self 加 x=1，绑定后 self 已扣除但仍剩参数 x，所以只返回 box.run_item(；而整数对象 123 的内置方法 bit_length 参数表为空，返回完整闭合的 num_obj.bit_length()。注意 x=1 有默认值不等于零参数，只要参数列表非空就留半个开括号等你填参。最后 `keyword_suffix_three_categories=true` 核对关键字来源：先查 keyword.kwlist 加 keyword.softkwlist（本机分别为 35 个与 4 个），其中 try 和 finally 特判追加英文冒号，所以补全返回 try:，输入前缀 final 也能匹配出 finally:；False、None、True、break、continue、pass、else、_ 这 8 个特殊词不加任何后缀，所以前缀 Tr 精确得 True、前缀 Fals 精确得 False；其余关键字统一在尾部加一个空格，输入 lambd 返回字符串 lambda （最后一个字符是真实空格 U+0020），而且 lambda 根本不在测试命名空间里，纯粹来自关键字表。

最后两行 `attr_box_dot_four_sorted_items=true` 与 `attr_underscore_progressive_filter=true` 展示属性补全在下划线前缀上的递进放行机制。对固定测试实例 box 调用 collect 收集到 None 为止，`attr_box_dot_four_sorted_items=true` 断言拿到恰好 4 个元素且精确等于排序列表 box.items_list、box.name_val、box.prop_val、box.run_item(。逐项拆解：items_list 是 list、name_val 是 int 都不可调用所以裸名；prop_val 是 @property 属性走 bpo-44752 分支直接 append 不带括号；run_item 带参数所以带半个开括号。候选里既没有单下划线私有的 _secret，也没有任何 __dict__、__class__ 之类的 dunder 魔法属性，因为源码在 attr 为空串时把过滤前缀 noprefix 设为单个下划线字符，循环条件 not (noprefix and word[:n+1] == noprefix) 会排除所有第一个字符是下划线的词，并且属性候选最后统一做了 matches.sort() 按字符串字典序排序。`attr_underscore_progressive_filter=true` 接着验证用户主动敲下划线时的变化：输入 box._ 时 attr 等于单下划线，noprefix 变为双下划线，此时只过滤双下划线开头的词，单下划线的 _secret 被放行出来，收集列表精确为只有 box._secret 一个元素，同时列表里仍不含双下划线的 box.__dict__；而当用户输入 box.__（两个下划线）时 attr 长度 n 等于 2、noprefix 落入 else 分支变为 None 不再过滤下划线，收集结果按字符串排序且包含 dunder 候选（例如 box.__class__()），反而不再包含单下划线的 _secret（因为前缀 word[:2] == attr 要求前两字符是双下划线）。这就构成了「不打下划线看公开、打一个下划线放开私有、打两个下划线看魔法成员」的三级递进设计。

## 常见报错与排查对照

当你把 Completer 接入自己的 REPL、编辑器插件或自动化测试框架时，遇到的怪现象大多来自状态游标未重置、参数类型判断误用布尔比较、对补全顺序的想当然或对钩子副作用的忽略。下面这张表按具体现象列出原因与直接可落地的处理方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 更换输入前缀后却返回旧候选词项 | 新 text 仍从 state=1 或更大游标调用 complete，源码不重算 self.matches 直接索引旧列表 | text 变化或新会话开始时强制从 state=0 调起，直到拿到 None 为止连续递增游标 |
| use_main_ns is True 断言失败 | use_main_ns 在 __init__ 里赋的是整数 1 或 0，类型为 int 而非布尔 bool | 用 type(x) is int and x == 1 或简单 == 1 比较，不要用 is True 判整数 1 |
| Completer(非字典) 报 TypeError | 传入非空非 dict 参数触发 __init__ 里的显式类型检查 raise TypeError | 显式传入 dict 命名空间，或者不传参使用默认 None 进入 __main__ 绑定模式 |
| callable 补全只有半个开括号 | 目标 callable 经 inspect.signature 检查参数表非空（哪怕参数有默认值），规则故意不闭合 | 这是预期设计而非 bug：只有零参数函数才补完整括号对，方便用户继续输入参数 |
| 自定义变量 len 补全不带括号 | namespace 中的同名键先于 builtins 进入 seen 集合，后缀按命名空间里 int 值算 | 理解 namespace 优先级遮蔽行为；检查字典键值是否是预期 callable 对象 |
| box().run 补全直接返回 None | 属性正则只认标识符点链作基对象表达式，不匹配带函数调用括号或下标的中间链 | 先把中间表达式结果赋给命名空间里的标识符变量，再对该变量点号做补全 |
| 纯空白 text 单测结果跨机不稳定 | 源码对 not text.strip() 有专门分支，行为依赖内部 _readline_available 标记 | 单元测试主线避开纯空白 text，使用具体非空标识符前缀做确定性断言 |
| 补全操作触发业务对象的钩子副作用 | attr_matches 会 eval 基对象表达式并调 dir 与 getattr，钩子代码被真实执行 | 只对干净可信数据对象补全；不可信对象放到隔离子进程执行并限制资源 |

## 脏缓存复现、字典遍历顺序与求值钩子证据

进阶脚本针对状态机内部 self.matches 的复用方式、命名空间字典引用与增删联动、global_matches 的 seen 去重与来源拼接顺序、属性正则的非末尾锚定特性、@property 与实际钩子的执行差异、noprefix 自动放宽循环共 10 个深层机制逐一实测。

```python
import builtins
import __main__
import rlcompleter

prop_log = []


class DTDemo:
    def __init__(self):
        self.name_val = 11
        self._secret = 99
        self.items_list = [1, 2]

    def run_item(self, x=1):
        return x

    @property
    def prop_val(self):
        prop_log.append('getter_ran')
        return 5


class OnlyPriv:
    def __dir__(self):
        return ['_only_priv']

    def __getattr__(self, name):
        return 7


def collect(comp, text):
    items = []
    for state in range(50):
        val = comp.complete(text, state)
        if val is None:
            break
        items.append(val)
    return items


def check_use_main_ns():
    dt_global_probe_var = 99
    globals()['dt_global_probe_var'] = 99
    try:
        cd = rlcompleter.Completer()
        pre_clean = 'namespace' not in cd.__dict__ and cd.use_main_ns == 1 and type(cd.use_main_ns) is int
        got = cd.complete('dt_global_probe_var', 0)
        bound = cd.namespace is __main__.__dict__
        ns_fixed = {'dt_keep': 1}
        c_fixed = rlcompleter.Completer(ns_fixed)
        c_fixed.complete('dt_keep', 0)
        fixed_ok = c_fixed.namespace is ns_fixed and c_fixed.use_main_ns == 0 and type(c_fixed.use_main_ns) is int
        return pre_clean and got == 'dt_global_probe_var' and bound and fixed_ok and dt_global_probe_var == 99
    finally:
        globals().pop('dt_global_probe_var', None)


def check_non_dict_ns():
    err_ok = False
    try:
        rlcompleter.Completer([1])
    except TypeError:
        err_ok = True
    empty = {}
    ce = rlcompleter.Completer(empty)
    return err_ok and ce.namespace is empty and ce.use_main_ns == 0 and type(ce.use_main_ns) is int and ce.complete('len', 0) == 'len('


def check_stale_cache():
    ns = {'dt_alpha_one': 1, 'dt_alpha_two': 2, 'plain_other': 4}
    cs = rlcompleter.Completer(ns)
    no_matches_attr_before = 'matches' not in cs.__dict__
    first = cs.complete('dt_alpha', 0)
    stale = cs.complete('plain_other', 1)
    cs2 = rlcompleter.Completer(ns)
    cs2.complete('dt_alpha', 0)
    skip_oor = cs2.complete('plain_other', 2)
    recovered = cs.complete('plain_other', 0)
    return no_matches_attr_before and first == 'dt_alpha_one' and stale == 'dt_alpha_two' and skip_oor is None and recovered == 'plain_other' and cs.matches == ['plain_other']


def check_live_namespace_mutation():
    ns_live = {'dt_live_old': 1}
    cl = rlcompleter.Completer(ns_live)
    before = collect(cl, 'dt_live')
    ns_live['dt_live_new'] = 2
    after_add = collect(cl, 'dt_live')
    del ns_live['dt_live_old']
    after_del = collect(cl, 'dt_live')
    return before == ['dt_live_old'] and after_add == ['dt_live_old', 'dt_live_new'] and after_del == ['dt_live_new'] and cl.namespace is ns_live


def check_global_order():
    ck = rlcompleter.Completer({'pa_custom': 1})
    kw_first = ck.global_matches('pa') == ['pass', 'pa_custom'] and sorted(['pass', 'pa_custom']) != ['pass', 'pa_custom']
    cu = rlcompleter.Completer({'dt_beta_one': 3, 'dt_alpha_one': 1})
    gm = cu.global_matches('dt_')
    seq = [cu.complete('dt_', s) for s in range(3)]
    return kw_first and gm == ['dt_beta_one', 'dt_alpha_one'] and seq == ['dt_beta_one', 'dt_alpha_one', None]


def check_seen_dedup_shadow():
    c_shadow = rlcompleter.Completer({'len': 123})
    shadow_ok = c_shadow.global_matches('len') == ['len'] and c_shadow.complete('len', 0) == 'len'
    c_norm = rlcompleter.Completer({})
    b_in_ns = rlcompleter.Completer({'__builtins__': 123}).global_matches('__builtins__') == []
    hidden_bi = c_norm.global_matches('__builtins__') == []
    return shadow_ok and b_in_ns and hidden_bi


def check_non_ident_rejected():
    ca = rlcompleter.Completer({'box': DTDemo()})
    r1 = ca.complete('box().run', 0)
    r2 = ca.complete('box["a"].run', 0)
    r3 = ca.complete('no_such_obj_zz.attr', 0)
    non_anchor = ca.complete('box.run_item(x)', 0)
    return r1 is None and r2 is None and r3 is None and collect(ca, 'box().run') == [] and non_anchor == 'box.run_item('


def check_property_not_evaluated():
    prop_log.clear()
    obj = DTDemo()
    ca = rlcompleter.Completer({'box': obj})
    all_b = collect(ca, 'box.')
    one_b = collect(ca, 'box.prop_val')
    ca.complete('box._', 0)
    clean_before = prop_log == []
    val = obj.prop_val
    return clean_before and all_b.count('box.prop_val') == 1 and one_b == ['box.prop_val'] and val == 5 and prop_log == ['getter_ran']


def check_hooks_invoked():
    calls = []
    dir_calls = []

    class HookBox:
        def __dir__(self):
            dir_calls.append('dir')
            return ['ghost_item']

        def __getattr__(self, name):
            calls.append(name)
            return 1

    ch = rlcompleter.Completer({'hb': HookBox()})
    first = ch.complete('hb.', 0)
    second = ch.complete('hb.', 1)
    return first == 'hb.ghost_item' and second is None and dir_calls == ['dir'] and calls == ['ghost_item']


def check_noprefix_relax():
    cop = rlcompleter.Completer({'op': OnlyPriv()})
    rel = collect(cop, 'op.')
    ca = rlcompleter.Completer({'box': DTDemo()})
    normal = collect(ca, 'box.')
    relaxed_hit = 'op._only_priv' in rel and 'op.__dict__' in rel and len(rel) > 20 and rel == sorted(rel)
    normal_strict = 'box.__dict__' not in normal and 'box._secret' not in normal and len(normal) == 4
    return relaxed_hit and normal_strict


checks = [
    ('use_main_ns_int_types_and_binding', check_use_main_ns),
    ('non_dict_namespace_rejected_typeerror', check_non_dict_ns),
    ('stale_matches_cache_cross_text_trap', check_stale_cache),
    ('namespace_mutation_live_on_state0', check_live_namespace_mutation),
    ('global_matches_order_keywords_then_ns', check_global_order),
    ('global_matches_seen_dedup_namespace_shadows', check_seen_dedup_shadow),
    ('attr_non_identifier_expr_returns_none', check_non_ident_rejected),
    ('property_descriptor_skips_getter', check_property_not_evaluated),
    ('attr_hooks_eval_dir_getattr_triggered', check_hooks_invoked),
    ('attr_relax_noprefix_fallback', check_noprefix_relax),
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
use_main_ns_int_types_and_binding=true
non_dict_namespace_rejected_typeerror=true
stale_matches_cache_cross_text_trap=true
namespace_mutation_live_on_state0=true
global_matches_order_keywords_then_ns=true
global_matches_seen_dedup_namespace_shadows=true
attr_non_identifier_expr_returns_none=true
property_descriptor_skips_getter=true
attr_hooks_eval_dir_getattr_triggered=true
attr_relax_noprefix_fallback=true
```

进阶第一组三行 `use_main_ns_int_types_and_binding=true`、`non_dict_namespace_rejected_typeerror=true`、`stale_matches_cache_cross_text_trap=true` 把构造器分流与状态缓存机制钉死。`use_main_ns_int_types_and_binding=true` 验证了默认无参构造器的三种状态：新实例 use_main_ns 等于 1 且 type 严格为 int（不是 bool），首次 complete 之前实例字典 __dict__ 里还没有 namespace 键；脚本往 __main__ 全局命名空间临时写入独有变量名再调默认实例的 complete，立即补全出该变量名，且此时 cd.namespace is __main__.__dict__ 为 True，证明源码里的 self.namespace = __main__.__dict__ 是在每次 complete 开头惰性执行而非 __init__ 时绑定；对照组显式传入自定义 dict 的实例在 complete 之后 namespace 仍然是同一个 dict 对象、use_main_ns 仍为整数 0，不会被切到 __main__（脚本用 finally 清理了临时全局变量保持环境干净）。`non_dict_namespace_rejected_typeerror=true` 对照了 __init__ 里两行判断的微妙配合：源码先写 if namespace and not isinstance(namespace, dict): raise TypeError(...)，所以传非空列表 [1] 直接抛 TypeError；但空字典 {} 在布尔上下文里是假值，跳过了这个报错，随后 if namespace is None 为 False 进入 else 分支设置 use_main_ns 为 0 并把 self.namespace 绑定到该空 dict，接着调用 complete 补全 len 仍从 builtins 拿到只有开括号的 len(。`stale_matches_cache_cross_text_trap=true` 复现了本机制最危险的坑：新实例调用 complete(dt_alpha, 0) 之前实例 __dict__ 里没有 matches 属性，第一次 state=0 才创建它；拿到第一个候选 dt_alpha_one 后，不换 state=0 直接对另一个 text 调 complete(plain_other, 1)，实测返回的是旧缓存下标 1 的字符串 dt_alpha_two 而不是 plain_other！另一个新实例在只做了 state=0（缓存里只有两个元素）后直接调 state=2 得到 None，因为 self.matches[2] 抛 IndexError 被源码捕获转成 None；最后对该实例正确从 state=0 调用 plain_other，立即恢复返回 plain_other，实例上的 matches 列表也被重算覆盖成只含 plain_other 的新列表。

第二组三行 `namespace_mutation_live_on_state0=true`、`global_matches_order_keywords_then_ns=true`、`global_matches_seen_dedup_namespace_shadows=true` 解释候选列表「内容从哪来、按什么顺序排、重名怎么算」。`namespace_mutation_live_on_state0=true` 从刚传入的单键字典开始，收集 dt_live 得到单元素列表 dt_live_old；随后不改 Completer 实例，直接往原字典里插入新键 dt_live_new，下一次 collect 从 state=0 重新计算后立刻得到两个元素的列表（顺序为 dt_live_old 在前、dt_live_new 在后，正是字典插入顺序），再从原字典删除第一个键后候选只剩 dt_live_new，且整个过程中 cl.namespace is ns_live 始终为 True。这印证了「传 dict 是传引用」与「只有 state=0 才反映变更」两条规则同时成立——如果你在同一轮 state 0、1、2 循环中途改了字典，state 1、2 看到的仍是旧快照。`global_matches_order_keywords_then_ns=true` 实测了排序顺序：命名空间传入 pa_custom，补全前缀 pa 时 global_matches 返回两元素列表，第一个却是关键字 pass 而不是 pa_custom——尽管按 Python 字符串字典序比较下划线排在 s 前面（pa_custom 更小），关键字来源依然排在最前。进一步用故意逆字母序插入的字典（先写 dt_beta_one 再写 dt_alpha_one）测试，global_matches 返回列表与 complete 依次在 state 0、1、2 返回的序列完全一致，都是 dt_beta_one 在前、dt_alpha_one 在后——证明 complete 调 global_matches 后并不排序，保留字典插入顺序，这与属性补全最后 sort 的行为截然不同。`global_matches_seen_dedup_namespace_shadows=true` 揭示去重集合 seen 的两个作用：它初始化时只含字符串 __builtins__，即使你在 namespace 里塞一个名为 __builtins__ 的键，global_matches 对该前缀也返回空列表；而命名空间里放入整数值键 len 时，global_matches 对前缀 len 只返回单元素列表（裸名不带括号），complete 第一候选也是裸名 len——因为字典遍历先走 self.namespace 再走 builtins.__dict__，namespace 的 len 先进 seen，内置函数 len 被去重跳过，后缀自然按命名空间里的 int 值（非 callable）来算。

第三组两行 `attr_non_identifier_expr_returns_none=true` 与 `property_descriptor_skips_getter=true` 展示属性补全的解析边界与 bpo-44752 安全优化。`attr_non_identifier_expr_returns_none=true` 在 state=0 下实测三个文本都返回 None，收集列表均为空：带函数调用括号的基链 box().run、带下标索引的基链 box["a"].run，以及基对象在命名空间和 builtins 里根本不存在的 no_such_obj_zz.attr。前两者是因为正则 r"(\w+(\.\w+)*)\.(\w*)" 里的 expr 部分只接受标识符与点号组合，匹配不到左括号或方括号位置就返回空列表；第三者则是 eval(expr, self.namespace) 抛 NameError 被 except Exception 接住返回空列表。但同一行断言里还藏着一个源码正则的细节：re.match 只从字符串开头匹配、没有末尾锚点，所以传入 box.run_item(x) 时正则照样在括号处截断提取出 expr 为 box、attr 为 run_item，实测 complete 在 state=0 返回 box.run_item(——这个返回值甚至不以原始输入 text 的开头完整前缀呈现，说明调用方若要严格保证 readline 的「补全串以 text 开头」约定，应自己在适配层过滤不符合预期返回串的候选。`property_descriptor_skips_getter=true` 用外部计数列表 prop_log 验证了 @property 的特殊待遇：测试类 DTDemo 的 prop_val getter 一旦被真正执行就会往 prop_log 写入标记并返回整数 5；补全器先跑了整个 box. 的完整收集、单独 box.prop_val 前缀收集（候选精确是 box.prop_val 没有括号）以及一次下划线属性补全，随后立即检查 prop_log 仍为空列表——getter 一次都没跑！最后测试代码显式访问实例的 obj.prop_val 属性，返回 5 且 prop_log 变成只有一条记录的单元素列表，反证这个 getter 本身确实会写日志、之前没写完全是补全器刻意绕开的结果。源码在遍历 words 时用 getattr(type(thisobject), word, None) 取类上的描述符对象做 isinstance 检查是否为 property，是就直接 append 字符串候选并 continue，既不读实例属性值也不计算括号后缀，避免了「只是敲个点按 Tab 就把昂贵或有副作用的属性函数执行了」的事故。

最后两行 `attr_hooks_eval_dir_getattr_triggered=true` 与 `attr_relax_noprefix_fallback=true` 用良性钩子证据与自动放宽实测收尾。`attr_hooks_eval_dir_getattr_triggered=true` 构造了一个自定义 HookBox 类：__dir__ 方法被调用时往 dir_calls 列表追加记录并返回只含虚构属性名 ghost_item 的列表，__getattr__ 被调用时往 calls 列表追加被访问的名字并返回整数 1。补全器实例在命名空间 hb 绑定该实例后执行 complete(hb., 0)，实测返回字符串 hb.ghost_item；紧接着调 state=1 返回 None（因为只有 1 个候选）；检查两个记录列表，dir_calls 精确等于只含一次记录的单元素列表，calls 也精确等于只含字符串 ghost_item 的单元素列表！这一结果同时证明了四件事：第一，补全确实执行了对象的 __dir__ 钩子来枚举候选词集合（虚构名被补出来也佐证了这一点）；第二，在生成候选后缀时确实对非 property 属性调用了 getattr，因返回值 1 不可调用所以最终候选无括号；第三，state 大于 0 的第二次调用读的是缓存 self.matches，没有再次触发 __dir__ 或 __getattr__——钩子只在 state=0 重算阶段执行一次。叠加基对象求值用的 eval(expr, self.namespace)，就构成官方 docstring 警告「补全可能执行任意对象代码」的完整证据链。`attr_relax_noprefix_fallback=true` 则演示了 attr_matches 末尾 while True 循环的自动放宽：对自定义 __dir__ 只返回 _only_priv、__getattr__ 返回 7 的 OnlyPriv 实例输入空前缀属性 text 为 op.，源码初始 noprefix 是单下划线，第一轮把所有单下划线开头的名字（包括 _only_priv 与类合并进来的全部 dunder 成员）都过滤掉导致 matches 为空，循环进入放宽分支把 noprefix 改成双下划线（在 n 为 0 时切片长度与双下划线不等使过滤实际放开），于是第二轮拿到了匹配并 break。实测候选里既有 op._only_priv 又有 dunder 名 op.__dict__、总数超过 20 且保持排序；对照普通实例的 box. 第一轮就拿到 4 个公开匹配直接 break，因此绝不包含 box.__dict__ 或 box._secret。源码循环条件写为 if matches or not noprefix: break，即只要已有匹配或 noprefix 已放宽到 None 就停止，否则按单下划线到双下划线再到 None 的顺序逐级放开。

## 注意事项与适用边界

- complete 的缓存只在 state=0 重算：调用方必须在每次输入文本变化时重置 state=0 连续调用至 None；跨 text 传非 0 state 会读到上一轮 self.matches 的旧候选或静默返回 None。
- use_main_ns 的值是整数 1 或 0（类型为 int 而非 bool）；默认构造器首次 complete 才绑定 __main__.__dict__，显式传 dict 则固定使用该 dict 并叠加 builtins。
- 属性补全会执行 eval 求基对象表达式并调用对象的 __dir__ 与 __getattr__（非 property 属性走 getattr），钩子代码有真实副作用；不要对不可信来源对象在主进程里直接跑补全，需隔离执行。
- 源码对纯空白 text（text.strip() 为空）有专门的 readline 插入制表符分支，返回值依赖 _readline_available；编写单元测试请避开纯空白 text，主线使用非空具体前缀保证跨环境确定性。

