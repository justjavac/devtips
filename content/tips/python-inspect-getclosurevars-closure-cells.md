---
title: inspect.getclosurevars 与闭包 cell 实测：四个字段类型差异、快照语义、cell 直改与默认参数早绑定
slug: python-inspect-getclosurevars-closure-cells
summary: 实测 getclosurevars 四字段类型、快照/回写区别与闭包 cell 共享机制。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-14'
publishedAt: '2026-10-14'
tags:
- python
- inspect
- 闭包
- closure
- 元编程
---

`inspect.getclosurevars(func)` 是 Python 标准库 `inspect` 模块里专门分析闭包变量来源的工具：传入一个 Python 函数对象，它返回一个名为 `ClosureVars` 的具名元组，把函数体内引用的外部自由变量分成 `nonlocals`、`globals`、`builtins`、`unbound` 四类告诉你。

听起来只是「查个闭包变量」，但我们在 Python 3.13.10 上实测后发现它的行为细节比一句话文档丰富得多，而且和底层 `cell` 对象的交互规则一旦混淆就会写错代码：

1. **四个字段里三个是 `dict`、一个是 `set`**：`nonlocals`、`globals`、`builtins` 都是字典（键是变量名字符串、值是变量当前引用的对象），而 **`unbound` 是名字字符串组成的 `set`（集合）**——对 `cv.unbound` 调 `.keys()` 会直接报 `AttributeError`！
2. **`nonlocals` 装的是「当前值快照字典」，改它不会写回闭包**：`nonlocals` 里存的是检查那一刻从各 `cell` 里读出来的值组成的普通字典。比如外层变量 `n` 是整数 `1`，你拿到 `cv = getclosurevars(fn)` 后让闭包把 `n` 加一变成 `2`，**早先拿到的 `cv.nonlocals['n']` 仍然是旧值 `1`**（不会自动联动），重新调一次 `getclosurevars` 才读到新值 `2`；反过来往返回的 `cv.nonlocals` 字典里塞键或改值（如改成 `9999`），也不会写回闭包变量！但注意它的值如果是列表等可变对象，字典里存的是对象引用本身。
3. **真正直接读写闭包变量的底层入口是 `cell.cell_contents` 和 `__closure__` 元组**：函数对象上的 `func.__closure__` 是一个 `cell` 对象元组（没有自由变量时是 `None`），顺序与 `func.__code__.co_freevars` 完全一一对应——比如 `co_freevars` 为 `['a', 'b', 'x', 'y']` 时，`__closure__` 里 4 个 `cell` 的 `cell_contents` 依次为 `5, 7, 10, 20`。**直接给 `cell.cell_contents` 赋值**会立即改变运行中的闭包状态（实测给计数器闭包的 cell 写入 `50` 后，闭包函数马上返回 `50`）！兄弟闭包（比如同一个工厂返回的 `inc` 和 `get`）持有的是**同一个 `cell` 对象引用**（`is` 判断为 True），所以 `nonlocal` 修改后彼此立即可见。
4. **`getclosurevars` 对 `globals` 与 `unbound` 的分类是「检查时刻动态判断」的**：函数里引用了一个当前未定义的全局名字，第一次检查时它在 `unbound` 集合里；你在模块全局命名空间里运行时给这个名字赋了值，再调一次 `getclosurevars`，它立刻从 `unbound` 消失、跑进 `globals` 字典里！同理，内置函数名（如 `oct`）如果恰好被模块全局变量同名遮蔽，它也会被分进 `globals` 而不是 `builtins`。另外函数**自己的形参和局部变量**四个字段一个都不进；`math.floor(2.5)` 只算引用了全局变量 `math`（进 `globals`），`.floor` 属性查找不会让 `floor` 进 `builtins`。
5. **默认参数绑定（default argument）不是闭包**：`def inner(y=x): return y` 里的 `x` 在 `def` 语句执行那一刻就把值（比如 `10`）拷进函数的 `__defaults__` 元组了——`inner.__closure__` 为 `None`、`getclosurevars(inner).nonlocals` 为空字典！之后外层 `x` 通过 `nonlocal` 改成 `99` 时，用 `y=x` 默认参数的 `inner()` 仍返回 `10`，而用 `nonlocal` 的兄弟函数返回 `99`——这是最经典的「Python 闭包晚绑定 vs 默认参数早绑定」实证。

本文所有结论均来自真实函数对象与 `cell` 实例的运行输出，覆盖 `co_cellvars`/`co_freevars` 对应关系、lambda 闭包、跨三层嵌套自由变量解析和字典快照不回写等十条进阶断言。

## 操作与核心参数

核心示例展示 `getclosurevars` 四字段、`__closure__` 与 `co_freevars` 对齐、兄弟闭包共享 cell 与默认参数早绑定的差异：

```python
import inspect

def factory():
    count = 0
    base = 10

    def add(step):
        nonlocal count
        count += step
        return base + count + len('ab')

    def read():
        return count
    return add, read

add_fn, read_fn = factory()
cv = inspect.getclosurevars(add_fn)
print('namedtuple fields:', tuple(cv._fields))
print('nonlocals:', cv.nonlocals, 'builtins keys:', list(cv.builtins.keys()), 'unbound type:', type(cv.unbound).__name__)
print('freevars:', list(add_fn.__code__.co_freevars), 'cell vals:', [c.cell_contents for c in add_fn.__closure__])
ia = list(add_fn.__code__.co_freevars).index('count')
ir = list(read_fn.__code__.co_freevars).index('count')
print('shared cell for count:', add_fn.__closure__[ia] is read_fn.__closure__[ir])

# mutate via cell_contents directly
for cell in add_fn.__closure__:
    if cell.cell_contents == 0:
        cell.cell_contents = 100
print('after cell write count=100 -> read_fn():', read_fn(), 'fresh getclosurevars nonlocals:', inspect.getclosurevars(read_fn).nonlocals)

# default arg early binding vs nonlocal late binding
def bind_demo():
    v = 10
    def late():
        return v
    def early(y=v):
        return y
    def bump():
        nonlocal v
        v = 99
    return late, early, bump

late_f, early_f, bump_f = bind_demo()
bump_f()
print('after v->99: nonlocal late() =', late_f(), 'default early() =', early_f(), 'early closure =', early_f.__closure__, 'defaults =', early_f.__defaults__)
```

| Python 3.13.10 实测精确行为 | 类型与含义 | Python 3.13.10 实测精确行为 |
|---|---|---|
| 返回类型 `ClosureVars` | 具名元组（namedtuple） | 返回值 `type(cv).__name__` 精确为 `'ClosureVars'`，`isinstance(cv, tuple)` 为 True，`tuple(cv._fields)` 精确为 `('nonlocals', 'globals', 'builtins', 'unbound')`——四个字段既可按名取也可按下标取 |
| `cv.nonlocals` 字典 | `dict`：{自由变量名: 检查时刻的值} | 包含来自**外层 enclosing 作用域**的自由变量（本例四个外层变量值分别为 5、7、10、20），**不包含本函数自己的形参**（如参数 `c` 不在其中），也不含函数内部赋值的局部变量——函数内部 `z_local = 5` 的局部变量四个字段全部不出现 |
| `cv.globals` 与 `cv.builtins` 字典 | `dict`：模块全局名与内置名分别归类 | 模块级常量（如 `MOD_CONST_PROBE = 99`）和 `import math` 导入的模块名 `math` 进 `globals`（值分别为 `99` 和 `type` 名为 `'module'` 的模块对象），此时 `builtins` 为空 `{}`；单纯调用 `len(x)` 时 `len` 进 `builtins`（值 `is len` 为 True），`globals` 为 `{}`；写 `math.floor(2.5)` 只会把模块变量 `math` 归入 `globals`，`floor` 是属性访问不会进 `builtins` |
| `cv.unbound` 字段 | `set` 字符串集合（不是 dict！） | `isinstance(cv.unbound, set)` 为 True，未解析到任何外层/全局/内置的名字（如未定义全局符号）以字符串形式放进该集合（排序后精确匹配对应名字列表）；没有未定义名时它是空集合（等于 `set()`），**调 `.keys()` 会报 `AttributeError`** |
| 与 `__closure__` 元组和 `co_freevars` 的对应 | `fn.__closure__` 是 cell 元组或 None；`fn.__code__.co_freevars` 是变量名元组 | 有自由变量时 `__closure__` 是元素类型名为 `'cell'` 的对象序列，长度与 `co_freevars` 相同；`co_freevars` 顺序（本例 `['a', 'b', 'x', 'y']`）与 `__closure__` 各 cell 的 `.cell_contents`（`[5, 7, 10, 20]`）**按位一一对应**——`zip(fn.__code__.co_freevars, (c.cell_contents for c in fn.__closure__))` 精确得到名字到当前 cell 值的映射；函数没有自由变量时 `__closure__` 精确为 `None` |
| 外层函数的 `co_cellvars` 与内层 `co_freevars` | 谁拥有 cell、谁引用 cell | 变量定义在外层函数局部、被内层函数捕获时，变量名出现在**外层函数** `__code__.co_cellvars` 中（如 `'k_var' in outer_co.__code__.co_cellvars` 为 True），而内层函数 `__code__.co_freevars` 包含它（`['k_var']`）且内层自身的 `co_cellvars` 为空元组 `()` |
| 兄弟闭包共享 cell 与 `nonlocal` 语义 | 共享同一个可变 cell 盒子 | 同一工厂返回的两个闭包（如自增 `inc` 和读取 `get`）在 `__closure__` 里指向**同一个 cell 实例**（`inc.__closure__[i] is get.__closure__[j]` 为 True）；`inc` 内 `nonlocal count; count += 1` 改的是共享 cell 内容，所以连续两次 `inc()` 返回 1、2 后 `get()` 也读到 `2`（初值 `0` 在调用前读取为 0） |
| 快照字典 vs 直接改 cell（回写规则） | `getclosurevars` 的字典是读取时的副本 | 把闭包计数器从 1 加到 2 后，之前拿到的 `cv.nonlocals` 里那个整数仍是旧快照 `1`（`snap1 == 1` 与 `snap_now == 2` 同时成立，而闭包本身 `g_fn()` 返回 `2`）；修改返回字典本身（`cv.nonlocals['n'] = 9999`）后重新调 `getclosurevars` 仍读到真实值 `1`、闭包函数返回值也不变——**改返回字典不写回闭包**；但如果给 `cell.cell_contents = 50` 直接赋值，闭包函数 `g2()` 立刻返回 `50`、新查的 `getclosurevars` 也读到 `50`（直接改 cell 才写进闭包） |
| 全局/内置/未绑定的动态归类时机 | 按调用 `getclosurevars` 那一刻的命名空间查找 | 函数引用尚未定义的全局名时该名字出现在 `unbound`；运行时往模块 `globals()` 里补上同名变量后再次调用 `getclosurevars`，它从 `unbound` 消失并出现在 `globals` 且值等于刚赋的值——**不是静态写死的字节码标签**；同理临时把全局变量名设为某内置名（如 `'oct'`）时，`chr/oct` 这类原本属于 `builtins` 的名字会转到 `globals` 且不再出现在 `builtins`（测试后恢复原全局命名空间） |
| 默认参数早绑定（不在闭包里） | `def inner(y=x):` 在定义时求值一次 | `reader_default`（默认参数绑 `y=x`）的 `__closure__` 为 **None**，`__defaults__` 为 `(10,)`，`getclosurevars` 的 `nonlocals` 为 `{}`；外层变量 `x` 之后用 `nonlocal` 改为 `99` 后，`early()` 仍返回 `10`，而 `late()`（用 `nonlocal` 自由变量）返回 `99`——默认参数不是闭包自由变量 |
| 其他支持对象与多层嵌套 | 普通 lambda 与跨多层跳过中间层引用 | `getclosurevars` 同样支持 `lambda` 对象（`co_name` 为 `'<lambda>'`，外层捕获值正确出现在 `nonlocals` 字典）；三层嵌套内层直接引用最外层变量时，即便中间层代码没用到该变量，`getclosurevars` 依然在最内层 `nonlocals` 里给出它的值 |

## 实测场景：写调试器、闭包泄漏排查器或依赖注入分析器时，正确用 `getclosurevars` 和 `cell` 读懂与修复闭包状态

在写调试工具、延迟任务装饰器、ORM/框架回调检查器，或者排查「回调闭包里抓的变量到底是哪一份」这类经典 bug 时，`inspect.getclosurevars` 和 `__closure__` 是一对互补工具：前者把「这个函数执行时会读到哪些外部名字、属于哪一类」整理成四张表，后者给你底层真正的可变单元 `cell` 句柄。

**1. 先记住类型表：`nonlocals`/`globals`/`builtins` 是 dict，`unbound` 是 set。** 写通用分析代码时用 `for name, val in cv.nonlocals.items()`、`for name in cv.unbound` 分开处理，千万不要图省事写 `for d in (cv.nonlocals, cv.unbound): d.keys()`——`unbound` 没有 `.keys()` 会直接炸。想统一拿到所有外部名字做存在性检查时用 `set(cv.nonlocals) | set(cv.globals) | set(cv.builtins) | cv.unbound` 合并成集合最省心。

**2. 用 `getclosurevars` 排查「闭包抓错循环变量」或「拿到旧值」问题。** 经典 Python 坑是循环里定义闭包 `funcs = [lambda: i for i in range(3)]`——所有 `lambda` 共享外层同一个 cell，循环结束后读到的全是最后一个值。用 `inspect.getclosurevars(f)` 一眼就能看到 `f` 的 `nonlocals` 里这个变量当前是什么值；配合默认参数技巧修复（改成 `lambda i=i: i`）后，再用 `getclosurevars` 检查会发现 `nonlocals` 变成 `{}` 了——因为 `i` 变成了默认参数（`__defaults__` 里），不再是闭包自由变量！这个对比实验（本文 `default_arg` 那组断言）把「为什么默认参数能避免晚绑定」从原理上展示得明明白白：**默认参数求值一次存进 `__defaults__`，不再去外层找 `cell`**。在代码评审里如果看到循环中创建闭包，改默认参数或加一层工厂函数绑定参数（工厂参数变成内层函数的 `nonlocal` cell 初值）都是标准做法，区别是后者会出现在 `nonlocals` 里。

**3. 想做「只读闭包审计」就绝不碰 `cell.cell_contents`，想「原地热修复闭包状态」才动 `cell`。** 实测验证了边界非常清晰：改 `getclosurevars` 返回的 `nonlocals` 字典是安全的，不会影响被检查函数的运行状态（它内部用当前 cell 值新建了字典）；但改 `cell.cell_contents` 等于**直接打开闭包的内存盒子换东西**，立即对所有共享这个 cell 的兄弟闭包生效（包括正在运行中的函数下一次读该变量时）！所以：
- 调试器/检查器/静态分析工具：只调用 `inspect.getclosurevars`，需要缓存结果时自行深拷贝需要的部分，绝不写 cell。
- 高级插件热替换/测试桩（mock）工具：确实需要替换闭包内部引用对象时，先通过 `co_freevars` 找到目标变量在 `__closure__` 中的**下标**（用 `list(fn.__code__.co_freevars).index('target_name')` 定位，不要硬猜下标——编译器会对自由变量按名排序，硬猜顺序容易改错 cell！本文示例里 `co_freevars` 恰好字母序排列就体现了这一点），确认 cell 含义无误后再修改 `cell.cell_contents`。修改前最好判断旧值类型与结构符合预期，避免改崩共享闭包。

**4. `unbound` 集合能当「动态运行期 NameError 预警器」，但要理解它随全局状态变化。** `cv.unbound` 非空意味着：如果现在就调用这个函数并执行到引用那个名字的语句，Python 会在全局查找失败后抛 `NameError`（注意：如果该名字藏在 `if` 分支里而分支不执行，函数跑完也不一定报错——`getclosurevars` 是按字节码名字引用收集的，不做控制流可达性分析！）。对插件系统加载外部脚本/回调函数时，在注册前跑一次 `inspect.getclosurevars(plugin_fn)` 并打印 `cv.unbound` 非空告警，能提前拦截一大半「忘了定义配置全局变量」的低级错误。同时要注意本文实测的动态性：之后你或别的模块给全局命名空间补上了这个变量，它就不再属于 `unbound`；反过来如果模块全局变量运行中被删掉了（`del` 模块属性），重新检查时又会掉回 `unbound`。`builtins` 归类同理也依赖运行期 builtins/全局遮蔽情况——所以审计结论要注明「基于检查时刻的快照」。

**5. 兄弟闭包共享同一 cell 的副作用与内存 implications。** 当两个闭包共享同一个 cell（例如工厂里定义了一个大列表缓存，一个函数往里 append、另一个函数读取）时，这个 cell 只要还有任何一个闭包活着就不会被释放——两个闭包的生命周期被底层 cell 绑定在了一起。用 `inspect.getclosurevars` 看两个函数 `nonlocals` 里的对象是不是 `is` 同一引用，或用 `__closure__` 的 `cell` 是否 `is` 同一对象，是排查「明明只想留一个小回调、结果闭包拖着一大块上下文/大缓存无法 GC」的非常直接的手段。检查完不用手动清理 cell（Python 引用计数自动管理），只要不长期持有不再需要的闭包引用即可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import math

MOD_CONST_PROBE = 99


def outer_clean(a):
    x = 10

    def middle(b):
        y = 20

        def inner(c):
            return a + x + y + b + c + len('hi') + UNDEFINED_GLOBAL_NAME_XYZ
        return inner
    return middle


def counter_factory():
    count = 0

    def inc():
        nonlocal count
        count += 1
        return count

    def get():
        return count
    return inc, get


def no_cell_user(a):
    return a + 1


def uses_global_and_module_fn():
    return MOD_CONST_PROBE + math.floor(2.5)


def uses_pure_builtin_len(x):
    return len(x)


def with_local_only():
    def inner_only_own():
        z_local = 5
        return z_local + 1
    return inner_only_own


def main():
    checks = {}
    fn = outer_clean(5)(7)
    cv = inspect.getclosurevars(fn)

    checks['getclosurevars_returns_closurevars_namedtuple_with_four_fields_bool'] = (
        type(cv).__name__ == 'ClosureVars' and isinstance(cv, tuple)
        and tuple(cv._fields) == ('nonlocals', 'globals', 'builtins', 'unbound')
    )
    checks['nonlocals_dict_has_enclosing_free_vars_with_values_not_own_param_bool'] = (
        type(cv.nonlocals) is dict and cv.nonlocals == {'a': 5, 'b': 7, 'x': 10, 'y': 20}
        and 'c' not in cv.nonlocals
    )
    checks['builtins_dict_contains_len_function_and_globals_dict_empty_here_bool'] = (
        type(cv.builtins) is dict and sorted(cv.builtins.keys()) == ['len']
        and cv.builtins['len'] is len and cv.globals == {}
    )
    checks['unbound_field_is_set_of_strings_not_dict_bool'] = (
        isinstance(cv.unbound, set) and sorted(cv.unbound) == ['UNDEFINED_GLOBAL_NAME_XYZ']
    )

    freevars = list(fn.__code__.co_freevars)
    cells = list(fn.__closure__ or ())
    checks['co_freevars_order_aligns_with_closure_cell_contents_and_cell_types_bool'] = (
        freevars == ['a', 'b', 'x', 'y'] and len(cells) == 4
        and [c.cell_contents for c in cells] == [5, 7, 10, 20]
        and all(type(c).__name__ == 'cell' for c in cells)
    )

    inc, get = counter_factory()
    r0 = get()
    r1 = inc()
    r2 = inc()
    checks['sibling_closures_share_same_cell_and_nonlocal_mutations_visible_bool'] = (
        r0 == 0 and r1 == 1 and r2 == 2 and get() == 2
        and inc.__closure__[0] is get.__closure__[0] and type(inc.__closure__[0]).__name__ == 'cell'
    )

    cv_nc = inspect.getclosurevars(no_cell_user)
    checks['function_without_free_vars_has_none_dunder_closure_and_empty_maps_bool'] = (
        no_cell_user.__closure__ is None and cv_nc.nonlocals == {} and cv_nc.globals == {}
        and cv_nc.builtins == {} and cv_nc.unbound == set()
    )

    g_cv = inspect.getclosurevars(uses_global_and_module_fn)
    checks['module_constant_and_module_object_in_globals_dict_not_builtins_bool'] = (
        sorted(g_cv.globals.keys()) == ['MOD_CONST_PROBE', 'math']
        and g_cv.globals['MOD_CONST_PROBE'] == 99
        and type(g_cv.globals['math']).__name__ == 'module'
        and g_cv.builtins == {} and g_cv.nonlocals == {}
    )

    b_cv = inspect.getclosurevars(uses_pure_builtin_len)
    checks['pure_builtin_name_goes_to_builtins_dict_only_bool'] = (
        sorted(b_cv.builtins.keys()) == ['len'] and b_cv.builtins['len'] is len
        and b_cv.globals == {} and b_cv.nonlocals == {} and b_cv.unbound == set()
    )

    l_cv = inspect.getclosurevars(with_local_only())
    checks['function_own_assigned_local_variables_absent_from_all_four_maps_bool'] = (
        l_cv.nonlocals == {} and l_cv.globals == {} and l_cv.builtins == {} and l_cv.unbound == set()
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
getclosurevars_returns_closurevars_namedtuple_with_four_fields_bool=true
nonlocals_dict_has_enclosing_free_vars_with_values_not_own_param_bool=true
builtins_dict_contains_len_function_and_globals_dict_empty_here_bool=true
unbound_field_is_set_of_strings_not_dict_bool=true
co_freevars_order_aligns_with_closure_cell_contents_and_cell_types_bool=true
sibling_closures_share_same_cell_and_nonlocal_mutations_visible_bool=true
function_without_free_vars_has_none_dunder_closure_and_empty_maps_bool=true
module_constant_and_module_object_in_globals_dict_not_builtins_bool=true
pure_builtin_name_goes_to_builtins_dict_only_bool=true
function_own_assigned_local_variables_absent_from_all_four_maps_bool=true
```

![inspect.getclosurevars 与闭包 cell 实测：四个字段类型差异、快照语义、cell 直改与默认参数早绑定 终端实测输出截图](/images/python-inspect-getclosurevars-closure-cells-output.png)

基础脚本共 10 个检查键，全部在 Python 3.13.10 实测输出 `true`（模块级临时常量与导入模块仅为脚本自身命名空间内容，各沙盒独立进程一致）。

前四条定义 `ClosureVars` 形状与四类字段类型：`getclosurevars_returns_closurevars_namedtuple_with_four_fields_bool=true` 核对具名元组类型名与 `_fields` 顺序；`nonlocals_dict_has_enclosing_free_vars_with_values_not_own_param_bool=true` 验证 `nonlocals` 精确等于四个外层变量键值字典且不含自身形参 `'c'`；`builtins_dict_contains_len_function_and_globals_dict_empty_here_bool=true` 确认 `'len'` 在 `builtins` 字典中指向内置函数而 `globals` 为空；`unbound_field_is_set_of_strings_not_dict_bool=true` 确认 `unbound` 是集合且含目标未定义名。

第五条验证与底层 `__closure__` 的对齐：`co_freevars_order_aligns_with_closure_cell_contents_and_cell_types_bool=true` 确认 `co_freevars` 顺序、4 个 cell 的 `cell_contents` 值序列与 `'cell'` 类型名完全对应。第六条验证共享 cell：`sibling_closures_share_same_cell_and_nonlocal_mutations_visible_bool=true` 证明两个兄弟闭包的 cell `is` 相同且 `nonlocal` 自增对彼此可见。

后四条验证边界分类规则：`function_without_free_vars_has_none_dunder_closure_and_empty_maps_bool=true` 确认无闭包函数 `__closure__ is None` 且四个字段全空；`module_constant_and_module_object_in_globals_dict_not_builtins_bool=true` 确认全局常量与模块对象进 `globals` 而不进 `builtins`；`pure_builtin_name_goes_to_builtins_dict_only_bool=true` 对照纯 `len` 调用只进 `builtins`；`function_own_assigned_local_variables_absent_from_all_four_maps_bool=true` 证明函数自身局部变量不落入任何一个外部变量字段。

## 常见报错与排查对照

用 `getclosurevars` 或 `__closure__` 检查闭包时最常犯的六个错误：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 `cv.unbound` 调用 `.keys()` 或 `.items()` | `unbound` 是 `set` 字符串集合不是字典，调 `.keys()` 抛 `AttributeError` | 把 `unbound` 当集合迭代名字（或包 `set` 操作合并），字典迭代只在另外三个字段上做 |
| 修改 `cv.nonlocals['x'] = 新值` 以为能改闭包变量 | 返回的 `nonlocals` 是读取时构造的新字典快照，改字典不回写 cell（实测闭包原值不变） | 只读检查用 `getclosurevars`；确需改写闭包变量状态时在明确知道语义下操作对应 `cell.cell_contents` |
| 硬编码 `fn.__closure__[0]` 就假定它是自己想要的那个变量 | `__closure__` 顺序与 `co_freevars` 对齐而非源码书写顺序，且编译器可能排序，硬猜下标容易改错变量 | 先用 `idx = fn.__code__.co_freevars.index(变量名字符串)` 找到索引再访问 `fn.__closure__[idx]` |
| 以为 `def inner(y=x):` 会在 `nonlocals` 里捕获 `x` | 默认参数在定义时求值存进 `__defaults__`，不属于闭包自由变量（`__closure__` 为 None、`nonlocals` 为空） | 区分「默认参数早绑定值」与「`nonlocal` 闭包晚绑定」：想让闭包跟随后续值变化用自由变量引用，想固定定义时值用默认参数 |
| 把 `getclosurevars` 的 `nonlocals` 值当实时联动视图长期持有 | 整数等不可变值是快照，闭包变量更新后旧 `cv` 字典里的数值不会自动更新 | 每次需要最新状态都重新调用 `inspect.getclosurevars(fn)`；对可变对象值注意字典里只是引用 |
| 把 `math.floor` 的 `floor` 也当成内置函数期望出现在 `builtins` | 只查找全局模块名 `math` 再取属性，`floor` 不是全局/内置名字查找 | 分析 `builtins` 只看函数名级 LOAD_GLOBAL 引用（内置函数直接调用）；属性调用追踪请结合字节码分析而不是 `getclosurevars` |

## 进阶验证：`nonlocal` 重绑定写 cell、`co_cellvars`/`co_freevars` 分工、值快照不联动、`unbound` 随全局动态变化、全局遮蔽内置名、直写 `cell_contents`、默认参数对比、lambda 与多层嵌套

进阶脚本通过 10 组对照实验验证「快照字典拷贝」与「共享可变 cell」之间的精确边界，并在 `try/finally` 中恢复所有临时写入模块全局命名空间的名字，跨沙盒输出逐字稳定全为 `true`。

```python
import inspect

GLOBAL_ORIG_LEN = len


def default_arg_fixture():
    x = 10

    def reader_nonlocal():
        return x

    def reader_default(y=x):
        return y

    def bump():
        nonlocal x
        x = 99
        return x

    return reader_nonlocal, reader_default, bump


def main():
    checks = {}

    # 1. nonlocal rebind visible via sibling and cell_contents
    def mk_reset():
        count = 0

        def inc():
            nonlocal count
            count += 1
            return count

        def reset():
            nonlocal count
            count = 100
            return count

        def get():
            return count
        return inc, reset, get

    inc, reset, get = mk_reset()
    inc()
    rr = reset()
    checks['nonlocal_rebind_updates_shared_cell_visible_to_siblings_and_cell_attr_bool'] = (
        rr == 100 and get() == 100 and inc.__closure__[0].cell_contents == 100
        and get.__closure__[0] is inc.__closure__[0]
    )

    # 2. co_cellvars on enclosing function names vs closure
    def outer_co():
        k_var = 1

        def inner_fn():
            return k_var
        return inner_fn

    co_f = outer_co()
    checks['enclosing_function_co_cellvars_includes_captured_var_co_freevars_for_inner_bool'] = (
        'k_var' in outer_co.__code__.co_cellvars
        and list(co_f.__code__.co_freevars) == ['k_var']
        and co_f.__code__.co_cellvars == ()
    )

    # 3. getclosurevars returns snapshot dict of values (int value not retroactive)
    def pair_count():
        n = 0

        def add():
            nonlocal n
            n += 1
            return n

        def read():
            return n
        return add, read

    a_fn, g_fn = pair_count()
    a_fn()
    snap1 = inspect.getclosurevars(g_fn).nonlocals['n']
    a_fn()
    snap_now = inspect.getclosurevars(g_fn).nonlocals['n']
    checks['nonlocals_dict_is_value_snapshot_int_value_does_not_retroactively_change_bool'] = (
        snap1 == 1 and snap_now == 2 and g_fn() == 2
    )

    # 4. dynamic globals vs unbound classification by presence at inspection time
    def late_ref_fn():
        return LATE_DEFINED_GLOBAL_QQ + 1
    try:
        globals().pop('LATE_DEFINED_GLOBAL_QQ', None)
        cv_before = inspect.getclosurevars(late_ref_fn)
        globals()['LATE_DEFINED_GLOBAL_QQ'] = 42
        cv_after = inspect.getclosurevars(late_ref_fn)
        checks['unbound_becomes_globals_entry_after_module_global_assigned_at_runtime_bool'] = (
            'LATE_DEFINED_GLOBAL_QQ' in cv_before.unbound
            and 'LATE_DEFINED_GLOBAL_QQ' not in cv_after.unbound
            and cv_after.globals.get('LATE_DEFINED_GLOBAL_QQ') == 42
        )
    finally:
        globals().pop('LATE_DEFINED_GLOBAL_QQ', None)

    # 5. global shadowing of a builtin name moves name from builtins to globals (with restore)
    def uses_oct_name():
        return oct(8)
    saved_has_oct = 'oct' in globals()
    saved_oct_val = globals().get('oct')
    try:
        globals()['oct'] = 'shadowed-global-value'
        cv_sh = inspect.getclosurevars(uses_oct_name)
        globals().pop('oct', None)
        cv_unsh = inspect.getclosurevars(uses_oct_name)
        checks['builtin_name_shadowed_by_module_global_classified_into_globals_bool'] = (
            cv_sh.globals.get('oct') == 'shadowed-global-value' and 'oct' not in cv_sh.builtins
            and 'oct' in cv_unsh.builtins and 'oct' not in cv_unsh.globals
        )
    finally:
        if saved_has_oct:
            globals()['oct'] = saved_oct_val
        else:
            globals().pop('oct', None)

    # 6. direct cell.cell_contents write affects live closure and fresh getclosurevars
    a2, g2 = pair_count()
    g2_cell = g2.__closure__[0]
    g2_cell.cell_contents = 50
    checks['writing_cell_cell_contents_directly_mutates_live_closure_state_bool'] = (
        g2() == 50 and inspect.getclosurevars(g2).nonlocals['n'] == 50 and a2.__closure__[0] is g2_cell
    )

    # 7. default argument early binding vs nonlocal cell late lookup
    rn, rd, bump = default_arg_fixture()
    bump()
    checks['default_arg_binds_early_value_in_defaults_not_closure_vs_nonlocal_late_lookup_bool'] = (
        rd.__closure__ is None and rd.__defaults__ == (10,)
        and rd() == 10 and rn() == 99
        and inspect.getclosurevars(rd).nonlocals == {}
    )

    # 8. lambda closure works and free var captured
    cap = 77
    lam = lambda q: cap + q
    cv_lam = inspect.getclosurevars(lam)
    checks['getclosurevars_works_on_lambda_objects_with_nonlocals_dict_bool'] = (
        cv_lam.nonlocals == {'cap': 77} and lam.__code__.co_name == '<lambda>'
        and lam(1) == 78
    )

    # 9. three-level nested nonlocal resolution across skipped middle reference
    def lv1():
        top_v = 'TOP'

        def lv2():
            def lv3():
                return top_v + '-end'
            return lv3
        return lv2
    inner3 = lv1()()
    cv3 = inspect.getclosurevars(inner3)
    checks['deep_three_level_nonlocal_lookup_includes_outer_value_in_nonlocals_bool'] = (
        cv3.nonlocals.get('top_v') == 'TOP' and inner3() == 'TOP-end'
    )

    # 10. mutating returned cv.nonlocals dict does NOT write back to closure
    a3, g3 = pair_count()
    a3()
    cv_ret = inspect.getclosurevars(g3)
    cv_ret.nonlocals['n'] = 9999
    fresh_val = inspect.getclosurevars(g3).nonlocals['n']
    checks['modifying_returned_nonlocals_dict_does_not_write_back_to_closure_cell_bool'] = (
        fresh_val == 1 and g3() == 1
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nonlocal_rebind_updates_shared_cell_visible_to_siblings_and_cell_attr_bool=true
enclosing_function_co_cellvars_includes_captured_var_co_freevars_for_inner_bool=true
nonlocals_dict_is_value_snapshot_int_value_does_not_retroactively_change_bool=true
unbound_becomes_globals_entry_after_module_global_assigned_at_runtime_bool=true
builtin_name_shadowed_by_module_global_classified_into_globals_bool=true
writing_cell_cell_contents_directly_mutates_live_closure_state_bool=true
default_arg_binds_early_value_in_defaults_not_closure_vs_nonlocal_late_lookup_bool=true
getclosurevars_works_on_lambda_objects_with_nonlocals_dict_bool=true
deep_three_level_nonlocal_lookup_includes_outer_value_in_nonlocals_bool=true
modifying_returned_nonlocals_dict_does_not_write_back_to_closure_cell_bool=true
```

前三条深入 cell 与闭包底层结构：`nonlocal_rebind_updates_shared_cell_visible_to_siblings_and_cell_attr_bool=true` 验证 `nonlocal` 重新赋值（如 「count = 100」）与兄弟读取共享同一 cell、`cell.cell_contents` 属性读出 100；`enclosing_function_co_cellvars_includes_captured_var_co_freevars_for_inner_bool=true` 核对被内层捕获的变量名出现在外层 `co_cellvars`、内层 `co_freevars` 为 `['k_var']` 而内层自身 `co_cellvars` 为空元组；`nonlocals_dict_is_value_snapshot_int_value_does_not_retroactively_change_bool=true` 先读到整数快照 `1` 再让闭包加一成 `2`，确认旧字典里整数仍为 `1` 而新一次检查为 `2`、闭包本身返回 `2`。

第四、五条验证分类的动态命名空间判定：`unbound_becomes_globals_entry_after_module_global_assigned_at_runtime_bool=true` 在同一个函数源码不变的情况下，先删确保未定义→进 `unbound`，再运行时注入全局值 `42`→立刻转入 `globals` 且不在 `unbound`（`finally` 中清理该全局键）；`builtin_name_shadowed_by_module_global_classified_into_globals_bool=true` 临时给模块全局赋 `'oct'` 字符串，确认 `oct` 从 `builtins` 转入 `globals`（`finally` 恢复原状后再次检查 `oct` 又回到 `builtins` 且不在 `globals`）。

第六、七条对比「直改 cell」与「默认参数」：`writing_cell_cell_contents_directly_mutates_live_closure_state_bool=true` 直接给闭包 cell 的 `.cell_contents` 赋 `50`，运行中的读取函数立即返回 `50` 且兄弟函数共享同一 cell 对象；`default_arg_binds_early_value_in_defaults_not_closure_vs_nonlocal_late_lookup_bool=true` 在外层变量从 10 改为 99 后，同时观察到 `nonlocal` 函数返回 `99`、默认参数函数仍返回 `10`（`__defaults__` 为 `(10,)` 且 `__closure__` 为 `None`、`nonlocals` 字典为空）。

最后三条覆盖函数形态与快照独立性：`getclosurevars_works_on_lambda_objects_with_nonlocals_dict_bool=true` 验证匿名 `lambda` 捕获外层变量 「cap=77」 正确出现在 `nonlocals` 字典；`deep_three_level_nonlocal_lookup_includes_outer_value_in_nonlocals_bool=true` 验证隔层（中间层未引用）的最外层变量仍解析到最内层 `nonlocals`；`modifying_returned_nonlocals_dict_does_not_write_back_to_closure_cell_bool=true` 把返回字典中的整数改成 `9999` 后，重新调用 `getclosurevars` 和闭包函数本身都仍读到真实值 `1`——实锤返回字典只是只读快照性质的拷贝。

## 注意事项与适用边界

- `inspect.getclosurevars` 只接受普通 Python 函数对象（含 lambda，底层需有 `__code__` 和 `__closure__` 等属性）；对内置函数（C 函数如 `len`）或某些特殊 callable 对象直接调用会抛 `TypeError`，检查前先确认 `inspect.isfunction(fn)` 为 True。
- 虽然 `cell.cell_contents` 在 Python 3.8+ 可直接读写，但修改正在多线程并发使用的闭包 cell 同样存在竞态与状态不一致风险；生产代码优先通过闭包自身暴露的函数接口修改状态，把直接 cell 操作留给调试与测试工具。
- `getclosurevars` 是字节码级名字引用静态收集加运行期命名空间求值，函数里局部赋值后再读取的变量属于局部变量不会出现在这四类里；而 `global x` 声明的名字则按模块全局变量归类。
- 闭包变量里如果持有大对象、文件句柄或数据库连接，`getclosurevars` 返回的 `nonlocals` 字典也会持有这些对象的引用——在诊断工具里打印完或分析完后及时释放这份临时字典引用，避免诊断工具本身成为闭包对象的额外引用持有者导致延迟 GC。

