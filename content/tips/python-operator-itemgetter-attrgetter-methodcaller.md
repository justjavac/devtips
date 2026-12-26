---
title: operator 三大取值调用器与函数版运算符参数顺序避坑
slug: python-operator-itemgetter-attrgetter-methodcaller
summary: 单索引返回标量多索引返回元组；contains 容器在前，iadd 原地改列表，not_ 是逻辑非而非按位取反。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-19'
publishedAt: '2026-09-19'
tags:
- python
- operator
- itemgetter
- stdlib
---

operator 模块把 Python 的下标取值、属性访问、方法调用以及算术比较运算符封装成可直接传递的函数对象，其中 itemgetter、attrgetter、methodcaller 与 contains、indexOf、add、iadd、truth、not_、is_ 在日常排序、数据清洗和函数式组合里出场率极高，但返回元数、底层协议、参数顺序与原地修改语义都有明确边界。

三个取值与调用工具里最容易先踩错的是 itemgetter 的返回元数规则：传给 itemgetter 的索引参数只有一个时（哪怕这个参数本身是一个 slice 切片对象），返回的是目标对象对该索引取出的原值本身；只有传入两个或更多独立索引参数时才返回 tuple 元组。因此 itemgetter('age') 从字典里取出的是整型标量 30，而 itemgetter('age', 'name') 取出的才是元组；同理对列表用 itemgetter(0, 2) 多下标取值，返回的也固定是元组而不是列表。attrgetter 虽然遵循同样的「单参数返单值、多参数返元组」约定，底层走的却是属性查找协议而非下标协议，并且支持在单个字符串参数里用点号写出嵌套属性路径，这与把两个属性名拆成两个独立参数传给它的语义完全不同。

第二条主线是报错类型的可预测性与协议边界。itemgetter 底层执行目标对象的方括号下标操作，对字典缺键抛 KeyError、对没有实现下标协议的普通实例抛 TypeError（提示对象不可下标）；attrgetter 底层逐跳做属性查找，对字典即使存在同名键也抛 AttributeError，对嵌套路径中不存在的中间属性同样在对应跳抛出 AttributeError；methodcaller 先按名字取属性再立即调用，目标没有该方法名抛 AttributeError，但如果属性存在且只是普通整数等非可调用对象，取属性成功后调用阶段会抛 TypeError 提示该类型不可调用。attrgetter 取方法名时只返回绑定方法对象而不替你调用，这一点与 methodcaller 形成最直接的对照。理解这三个底层动作，就不必靠背表格来猜异常类型。

第三条主线藏在 operator 模块里看似熟悉的函数版运算符中，它们的参数顺序或修改语义常常与直觉相反。contains 与 indexOf 的第一个参数都是容器、第二个才是待查元素，顺序与 in 运算符左侧在右侧、左侧被右侧包含的语感相反：字符串场景把顺序写反时 contains 不报错而是静默返回 False，indexOf 对字符串还按序列元素逐个比较而不是子串查找。add 与 iadd 的差异更实际：对列表调用 add 生成新列表且不动入参，iadd 则调用原地相加协议修改原列表并把同一对象返回，把它用在外部传入的可变参数上会直接污染调用者数据。此外 not_ 是逻辑非而 inv 才是按位取反，eq 与 is_ 分别对应值相等和引用身份。本篇全部结论均在 Python 3.13.10 上由沙盒脚本逐项断言验证，不涉及外部依赖与时钟随机因素。

## 操作与核心参数

下面这段核心代码在独立环境中直接运行即可复现三大工具的核心行为与报错对照：依次打印单双下标取值类型、切片与多下标返回类型、多级排序键、点号嵌套属性路径、方法调用器冻结参数，再对比 contains 参数顺序、add 与 iadd 修改语义以及逻辑非与按位非的差异。读输出时重点看各报错行的异常类名是否与你预期一致。

```python
import operator as op


class User:
    def __init__(self, name, city):
        self.name = name
        self.addr = type('Addr', (), {'city': city})()

    def greet(self, prefix='Hi'):
        return prefix + '-ok'


u = User('Li', 'Shanghai')
d = {'name': 'ana', 'age': 30}
people = [('Bob', 30), ('Al', 30), ('Cy', 25)]

r1 = op.itemgetter('age')(d)
r2 = op.itemgetter('age', 'name')(d)
print('ig_arity:', type(r1).__name__, r1, 'and', type(r2).__name__, r2)
print('ig_slice_and_multi:', op.itemgetter(slice(1, 3))([0, 10, 20, 30]), op.itemgetter(0, 2)([10, 20, 30]))
print('sort_multi_key:', sorted(people, key=op.itemgetter(1, 0)))

print('attr_dotted:', op.attrgetter('addr.city')(u))
print('attr_multi:', op.attrgetter('name', 'addr.city')(u))
print('methodcaller:', list(map(op.methodcaller('startswith', 'he'), ['hello', 'hi', 'he'])))
print('mc_center_kw:', op.methodcaller('center', 7, '*')('ab'), op.methodcaller('greet', prefix='Yo')(u))

try:
    op.itemgetter('name')(u)
except TypeError as exc:
    print('ig_on_obj_err:', type(exc).__name__)
try:
    op.attrgetter('name')(d)
except AttributeError as exc:
    print('ag_on_dict_err:', type(exc).__name__)
try:
    op.attrgetter('addr', 'city')(u)
except AttributeError as exc:
    print('ag_two_args_vs_dotted_err:', type(exc).__name__)

print('contains_b_in_a:', op.contains('hello', 'ell'), 'reversed_str:', op.contains('ell', 'hello'))
a1 = [1, 2]
r_add = op.add(a1, [3])
a2 = [1, 2]
r_iadd = op.iadd(a2, [3])
print('add_vs_iadd:', a1, r_add, '|', a2, r_iadd is a2)
print('truth_not_inv_eq_is:', op.truth(5), op.not_(5), op.inv(5), op.eq([1], [1]), op.is_([1], [1]))
```

| 实测返回与边界行为 | 底层操作与参数约定 | 实测返回与边界行为 |
|---|---|---|
| `itemgetter` 单索引取值模式 | 对目标执行方括号下标取值 `obj[k]`，参数为一个键、下标或切片 | 返回原元素标量或切片子序列本身；缺键抛 `KeyError`，不可下标对象抛 `TypeError` |
| `itemgetter` 多索引组合取值模式 | 按给定索引顺序逐个取值后组装成新元组返回给调用方 | 无论原目标是列表还是元组都返回 `tuple`；任一键缺失即抛异常不返回部分结果 |
| `attrgetter` 单字符串点号路径 | 在单个字符串内按点号逐跳调用属性查找 `getattr` 直到末端 | `'addr.city'` 取嵌套属性返回标量；若写成 `'addr', 'city'` 两个参数则改为并列取两属性 |
| `attrgetter` 多属性并列参数列表 | 对同一目标分别取多个并列属性并打包成结果元组返回 | 任一属性不存在抛 `AttributeError`；取到方法是返回绑定方法对象而不自动调用 |
| `methodcaller` 方法名与冻结参数 | 先按名取目标方法属性，再冻结的位置与关键字参数调用它 | 返回每次调用的结果；目标无该方法抛 `AttributeError`，属性不可调用时抛 `TypeError` |
| `contains(a, b)` 与 `indexOf(a, b)` | 第一个参数是容器 `a`、第二个是元素 `b`，对应 `b in a` 与序列索引 | 两个字符串写反顺序时 `contains` 静默返回 False；`indexOf` 对字符串按单字符元素比较 |
| `add` / `iadd` 与 `truth` / `not_` | `add` 走普通相加协议，`iadd` 优先走原地相加协议；`not_` 是逻辑非 | 可变列表 `iadd` 原地改原对象并返回同一引用；`not_(5)` 得 False，按位非请用 `inv(5)` 得 -6 |

## 混合字典列表与对象列表的统一排序清洗流水线

假设一批导入数据同时存在字典记录和带嵌套地址属性的对象记录：字典列表要按年龄升序、同年龄再按姓名字典序排列，对象列表要按嵌套城市分组。对字典列表用 sorted 配合 itemgetter 复合键一次返回元组即可多级排序；遇到数值列降序而字符串列升序的混合需求，利用排序稳定性先排次要键再排主键。对对象列表则用 attrgetter 点号路径直接取嵌套属性。

清洗阶段批量判断前缀或去空白时，用 methodcaller 冻结参数传给 map 比写匿名函数更直观，但接入前必须确认目标协议：字典键不要交给 attrgetter，普通实例不要交给 itemgetter，处理外部传入列表时优先用返回新列表的 add 方式避免污染上游数据。操作步骤上建议先取一条样本分别跑单个取值器确认返回标量还是元组，再批量接入排序或映射；预期结果是排序顺序稳定、嵌套字段读取准确且原输入列表不被意外改动，遇到键缺失或属性缺失能立即从异常类名判断是下标路径还是属性路径写错。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import operator as op
import pathlib
import warnings


class Addr:
    def __init__(self, city):
        self.city = city


class User:
    def __init__(self, name='Li', city='Shanghai'):
        self.name = name
        self.addr = Addr(city)

    def greet(self, prefix='Hi'):
        return prefix + '-ok'


class HasAttr:
    x = 42


def expect_exc(exc_type, needle, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        return needle in str(e)
    except Exception:
        return False
    return False


def run_checks():
    u = User()

    def c_itemgetter_single_scalar_multi_tuple():
        d = {'name': 'ana', 'age': 30}
        r1 = op.itemgetter('age')(d)
        r2 = op.itemgetter('age', 'name')(d)
        r0 = op.itemgetter(0)([9])
        return (
            r1 == 30 and type(r1) is int
            and r2 == (30, 'ana') and type(r2) is tuple
            and r0 == 9 and type(r0) is int
        )

    def c_itemgetter_slice_and_list_tuple_out():
        r_slice = op.itemgetter(slice(1, 3))([0, 10, 20, 30])
        r_multi = op.itemgetter(0, 2)([10, 20, 30])
        r_tup = op.itemgetter(0, 2)((5, 6, 7))
        r_str = op.itemgetter(slice(0, 2))('hello')
        return (
            r_slice == [10, 20] and type(r_slice) is list
            and r_multi == (10, 30) and type(r_multi) is tuple
            and r_tup == (5, 7) and type(r_tup) is tuple
            and r_str == 'he' and type(r_str) is str
        )

    def c_itemgetter_multi_sort_key():
        people = [('Bob', 30), ('Al', 30), ('Cy', 25)]
        s1 = sorted(people, key=op.itemgetter(1, 0))
        s2 = sorted(people, key=op.itemgetter(0))
        return (
            s1 == [('Cy', 25), ('Al', 30), ('Bob', 30)]
            and s2 == [('Al', 30), ('Bob', 30), ('Cy', 25)]
            and people[0] == ('Bob', 30)
            and op.itemgetter(1, 0)(('Al', 30)) == (30, 'Al')
        )

    def c_itemgetter_errors_key_and_type():
        return (
            expect_exc(KeyError, 'age', op.itemgetter('age'), {})
            and expect_exc(TypeError, 'not subscriptable', op.itemgetter('name'), u)
            and expect_exc(IndexError, '', op.itemgetter(5), [1, 2])
            and expect_exc(KeyError, 'b', op.itemgetter('a', 'b'), {'a': 1})
        )

    def c_attrgetter_dotted_path_vs_two_args():
        return (
            op.attrgetter('addr.city')(u) == 'Shanghai'
            and type(op.attrgetter('addr.city')(u)) is str
            and op.attrgetter('name', 'addr.city')(u) == ('Li', 'Shanghai')
            and expect_exc(AttributeError, 'city', op.attrgetter('addr', 'city'), u)
            and expect_exc(AttributeError, 'missing_attr', op.attrgetter('missing_attr.city'), u)
        )

    def c_attrgetter_vs_itemgetter_protocols():
        return (
            op.itemgetter('name')({'name': 'd'}) == 'd'
            and expect_exc(AttributeError, 'dict', op.attrgetter('name'), {'name': 'd'})
            and op.attrgetter('name')(u) == 'Li'
            and expect_exc(TypeError, 'not subscriptable', op.itemgetter('name'), u)
            and op.getitem({'name': 'g'}, 'name') == 'g'
        )

    def c_attrgetter_method_returns_callable_not_call():
        m = op.attrgetter('greet')(u)
        return (
            callable(m) is True
            and type(m).__name__ == 'method'
            and m() == 'Hi-ok'
            and m != 'Hi-ok'
            and op.attrgetter('name')(u) == 'Li'
        )

    def c_methodcaller_pos_kw_and_map():
        return (
            list(map(op.methodcaller('startswith', 'he'), ['hello', 'hi', 'he'])) == [True, False, True]
            and op.methodcaller('center', 7, '*')('ab') == '***ab**'
            and op.methodcaller('greet', prefix='Yo')(u) == 'Yo-ok'
            and op.methodcaller('greet')(u) == 'Hi-ok'
            and list(map(op.methodcaller('strip'), [' a ', ' b '])) == ['a', 'b']
        )

    def c_methodcaller_error_types():
        return (
            expect_exc(AttributeError, 'no_such_method_xyz', op.methodcaller('no_such_method_xyz'), u)
            and expect_exc(TypeError, 'not callable', op.methodcaller('x'), HasAttr())
            and expect_exc(AttributeError, 'upper', op.methodcaller('upper'), {'a': 1})
        )

    def c_three_callers_missing_target_matrix():
        ig_dict = op.itemgetter('a')({'a': 1})
        ag_user = op.attrgetter('name')(u)
        mc_str = op.methodcaller('upper')('ab')
        return (
            ig_dict == 1
            and ag_user == 'Li'
            and mc_str == 'AB'
            and expect_exc(AttributeError, 'a', op.attrgetter('a'), {'a': 1})
            and expect_exc(TypeError, 'subscriptable', op.itemgetter('name'), u)
            and expect_exc(AttributeError, 'upper', op.methodcaller('upper'), {'a': 1})
        )

    checks = [
        ('itemgetter_single_scalar_multi_tuple', c_itemgetter_single_scalar_multi_tuple),
        ('itemgetter_slice_and_list_tuple_out', c_itemgetter_slice_and_list_tuple_out),
        ('itemgetter_multi_sort_key', c_itemgetter_multi_sort_key),
        ('itemgetter_errors_key_and_type', c_itemgetter_errors_key_and_type),
        ('attrgetter_dotted_path_vs_two_args', c_attrgetter_dotted_path_vs_two_args),
        ('attrgetter_vs_itemgetter_protocols', c_attrgetter_vs_itemgetter_protocols),
        ('attrgetter_method_returns_callable_not_call', c_attrgetter_method_returns_callable_not_call),
        ('methodcaller_pos_kw_and_map', c_methodcaller_pos_kw_and_map),
        ('methodcaller_error_types', c_methodcaller_error_types),
        ('three_callers_missing_target_matrix', c_three_callers_missing_target_matrix),
    ]

    results = []
    failed = []
    for key, fn in checks:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter('error')
                ok = bool(fn()) is True
        except Exception as e:
            ok = False
            failed.append(f'{key}: {type(e).__name__}: {e}')
        if not ok:
            failed.append(f'{key}: returned false')
        results.append((key, ok))

    if len(results) != 10 or not all(ok for _, ok in results):
        pathlib.Path('D:/tmp/bf/subagent_0919/debug').mkdir(parents=True, exist_ok=True)
        pathlib.Path('D:/tmp/bf/subagent_0919/debug/operator_basic_fail.txt').write_text(
            '\n'.join(failed), encoding='utf-8'
        )
        raise SystemExit(1)

    for key, _ in results:
        print(f'{key}=true')


if __name__ == '__main__':
    run_checks()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
itemgetter_single_scalar_multi_tuple=true
itemgetter_slice_and_list_tuple_out=true
itemgetter_multi_sort_key=true
itemgetter_errors_key_and_type=true
attrgetter_dotted_path_vs_two_args=true
attrgetter_vs_itemgetter_protocols=true
attrgetter_method_returns_callable_not_call=true
methodcaller_pos_kw_and_map=true
methodcaller_error_types=true
three_callers_missing_target_matrix=true
```

![operator 三大取值调用器与函数版运算符参数顺序避坑 终端实测输出截图](/images/python-operator-itemgetter-attrgetter-methodcaller-output.png)

先看 itemgetter 的四组结果，把返回形状与错误边界一次锁死。`itemgetter_single_scalar_multi_tuple=true` 直接验证单索引与多索引的分水岭：对字典分别取 `'age'` 与 `'age', 'name'`，前者返回类型为 int 的标量 30、后者返回类型为 tuple 的元组，连只传一个下标 `itemgetter(0)([9])` 取出的也是标量整数 9 而不是一元组，所以写解包语句 `a, = ...` 或按元组下标继续取值前必须先确认传入了几个索引参数。`itemgetter_slice_and_list_tuple_out=true` 补上三个形状细节：slice 切片对象是作为一个索引参数传入的，因此对列表取 `slice(1, 3)` 返回列表 `[10, 20]`、对字符串取切片返回字符串 `'he'`；而多索引 `itemgetter(0, 2)` 即使作用在列表上，返回值也是元组 `(10, 30)` 而不是列表，作用在元组上同样返回元组。`itemgetter_multi_sort_key=true` 展示 `itemgetter(1, 0)` 作排序键的威力：脚本对人员三元组列表先按第 2 列年龄升序、同龄再按第 1 列姓名字典序排成 `[('Cy', 25), ('Al', 30), ('Bob', 30)]`，因为 itemgetter 每次返回 `(age, name)` 元组而 Python 元组比较天然按字典序逐级比较；同时断言原列表未被原地改动，单列 `itemgetter(0)` 则按名字字典序排列。

`itemgetter_errors_key_and_type=true` 把三类失败异常严格区分开：字典缺键 `'age'` 和多键取值时第二键 `'b'` 缺失都抛 `KeyError`（多键取值只要中途一个键失败整个调用就失败）；普通 `User` 实例没有实现 `__getitem__`，对它调 `itemgetter('name')` 抛的是 `TypeError` 且消息含 `not subscriptable`，绝不是很多人直觉猜的 `KeyError` 或 `AttributeError`；越界下标取列表则抛 `IndexError`。中间两组对照把 attrgetter 的点号路径讲透：`attrgetter_dotted_path_vs_two_args=true` 确认 `'addr.city'` 作为单个字符串参数返回标量 `'Shanghai'`，而 `'name', 'addr.city'` 两个参数返回元组；若误写成 `'addr', 'city'` 两个独立参数，解释器会去根对象上分别找 `.addr` 和 `.city` 两个并列属性，由于实例根本没有直属 `city` 属性便抛 `AttributeError`，而 `'missing_attr.city'` 在第一跳找不到 `missing_attr` 就抛异常并指出缺失的中间属性名。`attrgetter_vs_itemgetter_protocols=true` 用同一份数据交叉验证协议差异：字典里的键用 `itemgetter` 正常取出，但 `attrgetter('name')` 作用在字典上抛 `AttributeError`，普通实例上 `attrgetter` 正常而 `itemgetter` 抛 `TypeError`；同时顺带确认单次函数版 `operator.getitem` 等价于一次方括号取值。

接着三组聚焦 methodcaller 与「取方法但不调用」的区别。`attrgetter_method_returns_callable_not_call=true` 用自定义类方法证明：`attrgetter('greet')` 作用在实例上返回的是类型名为 `method` 的绑定方法对象，`callable` 判断为真、对象本身不等于返回字符串 `'Hi-ok'`，只有显式写括号调用后才得到 `'Hi-ok'`。如果你需要的只是先取出方法引用稍后再调用，用 `attrgetter` 完全合理；如果想直接得到执行结果，就该用 `methodcaller`。`methodcaller_pos_kw_and_map=true` 验证位置参数与关键字参数冻结：`methodcaller('startswith', 'he')` 配合 `map` 处理三个字符串得到布尔列表 `[True, False, True]`，`methodcaller('center', 7, '*')` 在 `'ab'` 上得到 `'***ab**'`，自定义方法上冻结 `prefix` 关键字得到 `'Yo-ok'` 而不传关键字走默认 `'Hi-ok'`，配合 `map` 做字符串去空白同样干净。`methodcaller_error_types=true` 则揭示两类失败阶段：调用不存在的方法名 `no_such_method_xyz` 在属性查找阶段就抛 `AttributeError`；而目标类上确实存在属性 `x`、只是值是整数 42 时，`methodcaller('x')` 取属性成功、进入调用阶段才抛 `TypeError` 提示不可调用。

最后 `three_callers_missing_target_matrix=true` 把三兄弟放在一张行为矩阵里综合断言：对含键 `'a'` 的字典 `itemgetter` 返回 1 而 `attrgetter` 抛 `AttributeError`；对带 `.name` 属性但不可下标的实例 `attrgetter` 返回 `'Li'` 而 `itemgetter` 抛 `TypeError`；对字符串 `'ab'` 用 `methodcaller('upper')` 得到 `'AB'`，但对字典调 `methodcaller('upper')` 因为字典没有同名方法而抛 `AttributeError`（字符串方法名不会跨类型通用）。一句话记忆口诀就是：`itemgetter` 管方括号、`attrgetter` 管点号取属性（支持点号串联）、`methodcaller` 管点号取方法后立刻加括号调用并冻结参数；选错工具时优先检查异常类型属于键缺失、属性缺失、不可下标还是不可调用，定位方向会快得多。

## 常见报错与排查对照

下面这张排查表覆盖三大 caller 与常用函数版运算符最常出现的报错类型和静默错误结果。第 1 列是现象或典型异常文本特征，第 2 列解释底层触发原因，第 3 列给出立即可用的改法，遇到输出结果与预期不符或抛异常时先按错误类别对号入座。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: cannot unpack non-iterable | 把单索引 itemgetter 的标量返回值当成一元元组去解包 | 单索引直接接收标量；确需元组形态时显式包一层括号或传多个索引 |
| TypeError: 'User' object is not subscriptable | 对未实现下标协议的普通类实例误用 itemgetter | 实例属性取值改用 attrgetter，或给类实现下标方法 |
| AttributeError: 'dict' object has no attribute | 对字典用 attrgetter 取键名（字典键不是对象属性） | 字典按键取值改用 itemgetter，属性对象才用 attrgetter |
| 嵌套属性只想要内层却报 AttributeError | 把 'addr' 和 'city' 写成两个参数导致并列取根对象属性 | 合并成一个点号字符串参数传入 attrgetter 走嵌套路径 |
| TypeError: 'int' object is not callable | methodcaller 指定的属性存在但不是方法而是普通数值 | 改用 attrgetter 取该属性值，或核对目标方法名拼写 |
| contains 写反两个参数静默返回 False | 两个参数都是字符串时反向后变成合法的另一方向子串判断 | 固定记为容器在前元素在后，或用显式 in 表达式代替 |
| 外部列表传入函数后被悄悄追加元素 | 在函数内部对可变入参调用了原地修改语义的 iadd | 改用 op.add 生成新列表，或函数内先复制列表再修改 |

## 参数顺序、原地修改协议与身份比较深坑

基础脚本验证了三大 caller 的主干契约，进阶脚本把目光投向 operator 模块中看似熟悉、实则最容易引发线上静默 bug 的函数版运算符与边界规则：contains 与 indexOf 的参数方向及字符串特例、add/iadd/imul 对列表与自定义类的不同分派、逻辑非与按位非的混淆、eq 与 is_ 在重载 __eq__ 下的分歧，以及 length_hint、排序稳定性与混合升降序组合。下面 10 个布尔结果均由本机真实断言得出。

```python
import operator as op
import pathlib
import warnings


def extend_with_add(xs):
    op.add(xs, [99])
    return xs


def extend_with_iadd(xs):
    op.iadd(xs, [99])
    return xs


class Bag:
    def __init__(self, items):
        self.items = list(items)

    def __add__(self, other):
        return Bag(self.items + other)

    def __iadd__(self, other):
        self.items.extend(other)
        return self


class AlwaysEq:
    def __eq__(self, other):
        return True

    def __bool__(self):
        return False


class HintOnly:
    def __length_hint__(self):
        return 7


def expect_exc(exc_type, needle, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        return needle in str(e)
    except Exception:
        return False
    return False


def run_checks():
    def c_adv_contains_order_and_str_swap():
        return (
            op.contains([10, 20], 20) is True
            and op.contains('hello', 'ell') is True
            and expect_exc(TypeError, 'argument of type', op.contains, 20, [10, 20])
            and op.contains('ell', 'hello') is False
            and ('ell' in 'hello') is True
        )

    def c_adv_indexof_sequence_semantics():
        return (
            op.indexOf([10, 20, 30], 20) == 1
            and expect_exc(TypeError, 'argument of type', op.indexOf, 20, [10, 20])
            and op.indexOf('hello', 'e') == 1
            and expect_exc(ValueError, 'not in sequence', op.indexOf, 'hello', 'ell')
            and 'hello'.index('ell') == 1
        )

    def c_adv_add_vs_iadd_list_mutation():
        a1 = [1, 2]
        r_add = op.add(a1, [3])
        a2 = [1, 2]
        ref2 = a2
        r_iadd = op.iadd(a2, [3])
        caller_a = [5]
        caller_b = [5]
        extend_with_add(caller_a)
        extend_with_iadd(caller_b)
        return (
            a1 == [1, 2] and r_add == [1, 2, 3] and (r_add is a1) is False
            and a2 == [1, 2, 3] and (r_iadd is ref2) is True
            and caller_a == [5] and caller_b == [5, 99]
        )

    def c_adv_imul_and_immutable_iadd():
        a3 = [1, 2]
        r_imul = op.imul(a3, 3)
        s = 'a'
        r_s = op.iadd(s, 'b')
        return (
            a3 == [1, 2, 1, 2, 1, 2] and (r_imul is a3) is True
            and s == 'a' and r_s == 'ab' and (r_s is s) is False
        )

    def c_adv_custom_iadd_method_dispatch():
        b1 = Bag([1])
        r_add = op.add(b1, [2])
        b2 = Bag([1])
        r_iadd = op.iadd(b2, [2])
        return (
            b1.items == [1] and r_add.items == [1, 2] and (r_add is b1) is False
            and b2.items == [1, 2] and (r_iadd is b2) is True
        )

    def c_adv_truth_not_inv_logical_vs_bitwise():
        return (
            op.truth(5) is True
            and type(op.truth(1)) is bool
            and op.truth(0) is False
            and op.truth(None) is False
            and op.truth([]) is False
            and op.not_(5) is False
            and op.not_(0) is True
            and op.inv(5) == -6
            and op.invert(5) == -6
        )

    def c_adv_eq_vs_identity_none_check():
        eq_obj = AlwaysEq()
        return (
            op.eq([1], [1]) is True
            and op.is_([1], [1]) is False
            and op.is_(None, None) is True
            and op.is_not(None, None) is False
            and op.is_not(1, 2) is True
            and op.eq(eq_obj, None) is True
            and op.is_(eq_obj, None) is False
            and (eq_obj == None) is True
        )

    def c_adv_length_hint_and_getitem():
        return (
            op.length_hint([1, 2, 3]) == 3
            and op.length_hint(range(10)) == 10
            and op.length_hint(object()) == 0
            and op.length_hint({1, 2}) == 2
            and op.length_hint(HintOnly()) == 7
            and op.getitem({'k': 9}, 'k') == 9
            and op.getitem([4, 5], 1) == 5
        )

    def c_adv_sort_stability_and_reverse_keys():
        rows = [(1, 'b'), (2, 'a'), (2, 'b'), (1, 'a')]
        mixed = sorted(sorted(rows, key=op.itemgetter(1), reverse=True), key=op.itemgetter(0))
        people = [('Bob', 30), ('Al', 30), ('Cy', 25)]
        return (
            mixed == [(1, 'b'), (1, 'a'), (2, 'b'), (2, 'a')]
            and max(people, key=op.itemgetter(1)) == ('Bob', 30)
            and min(people, key=op.itemgetter(1)) == ('Cy', 25)
        )

    def c_adv_methodcaller_kwargs_and_reuse():
        class G:
            def greet(self, prefix='Hi'):
                return prefix + '-ok'
        g = G()
        m1 = op.methodcaller('greet', prefix='A')
        m2 = op.methodcaller('greet', prefix='B')
        seq = [m1(g), m2(g), m1(g)]
        attr_starts = op.attrgetter('startswith')('abc')
        return (
            seq == ['A-ok', 'B-ok', 'A-ok']
            and list(map(op.methodcaller('upper'), ['a', 'b'])) == ['A', 'B']
            and callable(attr_starts) and attr_starts('a') is True
            and op.methodcaller('startswith', 'a')('abc') is True
            and expect_exc(AttributeError, 'upper', op.methodcaller('upper'), None)
        )

    checks = [
        ('adv_contains_order_and_str_swap', c_adv_contains_order_and_str_swap),
        ('adv_indexof_sequence_semantics', c_adv_indexof_sequence_semantics),
        ('adv_add_vs_iadd_list_mutation', c_adv_add_vs_iadd_list_mutation),
        ('adv_imul_and_immutable_iadd', c_adv_imul_and_immutable_iadd),
        ('adv_custom_iadd_method_dispatch', c_adv_custom_iadd_method_dispatch),
        ('adv_truth_not_inv_logical_vs_bitwise', c_adv_truth_not_inv_logical_vs_bitwise),
        ('adv_eq_vs_identity_none_check', c_adv_eq_vs_identity_none_check),
        ('adv_length_hint_and_getitem', c_adv_length_hint_and_getitem),
        ('adv_sort_stability_and_reverse_keys', c_adv_sort_stability_and_reverse_keys),
        ('adv_methodcaller_kwargs_and_reuse', c_adv_methodcaller_kwargs_and_reuse),
    ]

    results = []
    failed = []
    for key, fn in checks:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter('error')
                ok = bool(fn()) is True
        except Exception as e:
            ok = False
            failed.append(f'{key}: {type(e).__name__}: {e}')
        if not ok:
            failed.append(f'{key}: returned false')
        results.append((key, ok))

    if len(results) != 10 or not all(ok for _, ok in results):
        pathlib.Path('D:/tmp/bf/subagent_0919/debug').mkdir(parents=True, exist_ok=True)
        pathlib.Path('D:/tmp/bf/subagent_0919/debug/operator_adv_fail.txt').write_text(
            '\n'.join(failed), encoding='utf-8'
        )
        raise SystemExit(1)

    for key, _ in results:
        print(f'{key}=true')


if __name__ == '__main__':
    run_checks()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_contains_order_and_str_swap=true
adv_indexof_sequence_semantics=true
adv_add_vs_iadd_list_mutation=true
adv_imul_and_immutable_iadd=true
adv_custom_iadd_method_dispatch=true
adv_truth_not_inv_logical_vs_bitwise=true
adv_eq_vs_identity_none_check=true
adv_length_hint_and_getitem=true
adv_sort_stability_and_reverse_keys=true
adv_methodcaller_kwargs_and_reuse=true
```

前两组结果处理参数顺序与序列元素两类高频暗坑。`adv_contains_order_and_str_swap=true` 把 contains 的方向语义验证得清清楚楚：第一个参数是容器、第二个是元素，所以容器里找元素正常返回布尔真；一旦把整数放到容器位置写成反向参数，底层对容器做可迭代包含检查直接抛 `TypeError`（消息指出 int 类型不可迭代）。最危险的是两个参数恰好都是字符串的情况：反向调用 `op.contains` 不抛任何异常，而是合法地去判断反方向的子串包含，静默返回布尔 False。这解释了为什么代码评审很难一眼看出 contains 参数写反——它不炸只错值。`adv_indexof_sequence_semantics=true` 揭示 `indexOf` 的两个反直觉点：反向传整数同样抛 TypeError；对字符串调用 `op.indexOf('hello', 'e')` 返回索引 1，但传入多字符子串时抛的是 `ValueError`（消息指出元素不在序列中），而同一字符串自带的子串查找方法却返回 1——因为 operator.indexOf 按序列元素逐个做相等比较，字符串的序列元素是单个字符，多字符字符串不是序列中的元素，与普通字符串子串查找语义完全不同。

中间三组结果把可变对象的原地修改语义讲透。`adv_add_vs_iadd_list_mutation=true` 在列表上对照两者：`op.add` 后原列表保持 `[1, 2]` 不动，返回新列表 `[1, 2, 3]` 且不是同一引用；`op.iadd` 后原列表自身变成 `[1, 2, 3]`，返回值与事先保存的引用是同一个对象。脚本还用两个辅助函数做调用者污染实验：函数里执行 `op.add` 却丢弃返回值时外部列表不变；而函数里执行 `op.iadd` 时即使没接收返回值，外部列表也已被追加元素。这正是生产代码里「明明没接收返回列表，入参怎么变了」的根源。`adv_imul_and_immutable_iadd=true` 补充乘法版原地算符与不可变对象边界：`imul` 把列表原地重复并返回同一列表引用；而对不可变字符串执行 `op.iadd` 时原字符串不变、返回新拼接出的字符串，说明 `iadd` 优先调用类型的原地实现，没有原地实现时回退普通相加。`adv_custom_iadd_method_dispatch=true` 用同时实现普通相加与原地相加方法的自定义 `Bag` 类把这一分派钉死：`op.add` 走普通相加生成新实例且原实例内容不变，`op.iadd` 走原地相加直接改原实例内部列表并返回 `self` 引用。

`adv_truth_not_inv_logical_vs_bitwise=true` 纠正一元运算混淆：`op.truth` 等价于布尔转换返回严格布尔类型，对 `0`、`None`、空列表返回 False；`op.not_` 等价于逻辑非关键字，对非零整数 `5` 返回布尔 False、对 `0` 返回 True；真正按位取反是 `op.inv` 与 `op.invert`，对 `5` 按补码取反得整数 `-6`。`adv_eq_vs_identity_none_check=true` 对比值相等与引用身份：`op.eq` 对内容相同的新建列表返回 True 而 `op.is_` 返回 False，`is_` 与 `is_not` 配合 None 的结果也都符合预期。脚本特别构造相等比较恒为 True 的自定义对象：对它用 `op.eq` 判断是否等于 None 返回 True，用 `op.is_` 则稳定返回 False——所以判空或判断单例哨兵优先写 `is None` 或 `op.is_(x, None)`。

最后两组补充小工具、排序组合与调用器复用。`adv_length_hint_and_getitem=true` 实测 `length_hint` 对列表、集合、range 返回真实长度 3、2、10，对无长度方法的普通对象返回默认 0，对只实现长度提示方法的实例返回提示值 7；`op.getitem` 作为单次下标函数正常取值。`adv_sort_stability_and_reverse_keys=true` 展示混合方向排序做法：先按次要字符串列反向排序、再用稳定排序按主键升序排一次，得到第一列升序组内第二列降序的 `[(1, 'b'), (1, 'a'), (2, 'b'), (2, 'a')]`，无需给字符串造负数键；同组还确认并列最大键时 `max` 返回首个最大项 `('Bob', 30)` 而 `min` 返回 `('Cy', 25)`。`adv_methodcaller_kwargs_and_reuse=true` 验证冻结参数复用安全：两个冻结不同 `prefix` 值的 methodcaller 交错调用三次返回 `['A-ok', 'B-ok', 'A-ok']` 互不串扰，`methodcaller('upper')` 也能重复映射不同字符串；对照 `attrgetter('startswith')` 取出的绑定方法仍需显式调用，再次印证 attrgetter 负责取属性、methodcaller 负责直接执行的分工。

## 注意事项与适用边界

- itemgetter 与 attrgetter 的单参数返回标量、多参数返回元组规则极易在解包时踩坑，尤其只有一个参数但该参数是切片对象时返回的是切片子序列而非元组。
- methodcaller 假定目标属性是方法；若属性名拼错抛 `AttributeError`，若属性存在但值不可调用则抛 `TypeError`，排查时要区分是属性缺失还是调用失败。
- 对列表、字典等可变入参使用 `iadd` 或 `imul` 会直接修改原对象并可能污染调用者数据；跨函数边界处理数据时优先使用非原地版本或先显式复制容器。
- `contains` 与 `indexOf` 都是容器在前元素在后；字符串场景参数写反不仅可能不报错，还会返回误导性的 False，字符串包含逻辑直接写 `in` 通常更直观。

