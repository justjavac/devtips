---
title: types 动态构造函数与绑定方法：argdefs 参数名与闭包空态陷阱
slug: python-types-functiontype-methodtype-cell-dynamicattr
summary: 实测 FunctionType 的 argdefs 参数名坑、CellType 空态与共享规则及描述符路由。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-08'
publishedAt: '2026-08-08'
tags:
- python
- types
- closure
- descriptor
- cpython
---

本篇围绕 Python `types` 模块中直接操作运行期对象模型的四个构件——`FunctionType`、`CellType`、`MethodType` 与 `DynamicClassAttribute`——实测它们的构造签名、属性来源、共享存储与异常边界，帮你在动态拼装函数和编写特殊描述符时避开反直觉的坑。

先用类型身份定位：在 Python 3.13.10 上，`types.FunctionType` 与 `type(lambda: 0)` 和 `types.LambdaType` 是同一类型；`CellType` 的身份就是闭包 `__closure__` 元素的类型。`BuiltinFunctionType` 与 `BuiltinMethodType` 也是同一内置可调用类型，而 `str.join`、`str.__len__`、`int.real` 分属三种不同的描述符类型。`FunctionType` 的签名共六个参数 `code`、`globals`、`name`、`argdefs`、`closure`、`kwdefaults`，第四参的关键字名是 `argdefs` 而非 `defaults`。

理解 `FunctionType` 的核心是分清代码对象与函数对象：默认参数、注解和自定义属性挂在函数对象上而非 `code` 对象上，因此新建函数的 `__doc__` 虽从代码常量继承，`__defaults__` 却是 `None`，`__annotations__` 和 `__dict__` 也是全新空字典。此外 `__globals__` 与传入字典同一引用；自定义 `name` 只改 `__name__` 不改来自 `co_qualname` 的 `__qualname__`；`__module__` 取 `globals` 的 `'__name__'` 键，缺该键时为 `None`。

其余三件构件各有核心机制。`CellType` 是闭包存储盒：共享同一 cell 实例的函数同步可见内容修改，不同 cell 互不干扰；直读空 cell 属性抛 `ValueError('Cell is empty')`，函数内字节码读空自由变量则抛带 `.name` 的 `NameError`。`MethodType` 不做 `self` 类归属检查，`__self__` 与 `__func__` 只读，同参数包装对象判等且哈希相等。`DynamicClassAttribute` 在 `Lib/types.py` 中以非 `property` 子类的 Python 类实现：实例访问走 `fget`，类访问默认抛空参 `AttributeError()` 以路由到元类 `__getattr__`。

## 操作与核心参数

下面的 `coreCode` 不建文件也不引用 `__file__`，在本机以 `python -X utf8` 加 `-c` 在随机空目录连跑验证过。前半段编译名为 `calc` 的代码对象并用 `argdefs` 传 `(5,)` 构造 `f`：输出显示 `__name__` 为 `f_custom` 而 `__qualname__` 为 `calc`，`__defaults__` 为 `(5,)`，`f(3)` 初始算得 `108`，把 `g` 字典里的 `offset` 改为 200 后立刻变 `208`，证明 `__globals__` 共享同一字典。

后半段用共享 `CellType` 演示闭包：`f_shared(1)` 在 cell 改为 50 后得 `51`，而原闭包 `orig(1)` 仍为 `11`；空 cell 直读打印 `ValueError Cell is empty`。`MethodType` 调用得 `21`，并输出相等 True、不同对象 False、哈希相等 True。末尾 `DynamicClassAttribute` 让实例访问得 `inst:9`、类访问经元类兜底得 `meta:item`，普通类的 `hasattr(Item, 'item')` 为 False，全部输出跨次运行逐字节一致。

```python
import sys
import types
sys.stdout.reconfigure(newline='\n')
src = 'def calc(a, b=10):\n    "doc_calc"\n    return a + b + offset\n'
ns = {}
exec(src, ns)
code = ns['calc'].__code__
g = {'offset': 100, '__name__': 'demo_mod'}
f = types.FunctionType(code, g, 'f_custom', (5,))
plain = types.FunctionType(code, {'offset': 1})
print('name_qualname', f.__name__, f.__qualname__, 'defaults', f.__defaults__, 'doc', f.__doc__)
print('module_and_no_source_default', f.__module__, 'plain_defaults', plain.__defaults__)
print('globals_identity_call_and_mut', f.__globals__ is g, f(3))
g['offset'] = 200
print('after_globals_mutate_call', f(3))
def make_adder():
    v = 10
    def add_v(x):
        return x + v
    return add_v

orig = make_adder()
cell = types.CellType(20)
f_shared = types.FunctionType(orig.__code__, {}, None, None, (cell,))
cell.cell_contents = 50
empty_c = types.CellType()
try:
    _ = empty_c.cell_contents
except ValueError as e:
    print('empty_cell_error', type(e).__name__, e.args[0])
print('shared_vs_orig_cell', f_shared(1), orig(1))
def mul(self, k):
    return self.n * k

box = type('BoxVal', (), {'n': 7})()
m = types.MethodType(mul, box)
m2 = types.MethodType(mul, box)
print('method_call_eq_hash', m(3), m == m2, m is m2, hash(m) == hash(m2))
desc = types.DynamicClassAttribute(lambda self: 'inst:' + str(self.n))
class Item:
    item = desc
    def __init__(self, n):
        self.n = n
class MetaRoute(type):
    def __getattr__(cls, name):
        return 'meta:' + name
class RoutedItem(Item, metaclass=MetaRoute):
    pass
print('dca_instance_class_hasattr', RoutedItem(9).item, RoutedItem.item, hasattr(Item, 'item'))
```

| 实测行为与关键边界 | 类型与默认值 | 实测行为与关键边界 |
|---|---|---|
| `FunctionType` 参数签名 | 六参数依次为 code、globals、name、argdefs、closure、kwdefaults，后五个默认 None | 第 4 参关键字名是 `argdefs`；写 `defaults` 关键字抛 TypeError，但传 list 的报错文案却写 `arg 4 (defaults)` |
| 名称、限定名与模块 | `__name__` 取 `name` 参数或 `co_name`，`__qualname__` 取自 `co_qualname` | 自定义 `name` 只改 `__name__`；`__module__` 读 `globals` 的 `'__name__'` 键，缺该键时为 Python `None` |
| 默认参数与关键字默认参数 | `argdefs` 为 tuple 或 None，`kwdefaults` 为 dict 或 None | 源码位置默认值不继承；`argdefs` 可给原无默认值的形参补值；元组容器不接受 list |
| `__globals__` 与内建查找 | 与传入 `globals` 同一引用；新建函数的 `__dict__` 为全新空字典 | 不像 `exec` 那样往 `globals` 注入 `__builtins__` 键；`globals` 显式给了自定义 `__builtins__` 字典时函数优先使用它 |
| 文档、属性字典与注解 | `__doc__` 取自代码常量表首项，`__dict__` 与 `__annotations__` 为新建 `{}` | 原函数对象上的注解和自定义属性不会复制到新函数，需要克隆时须手工逐个赋值 |
| `CellType` 与 `.cell_contents` | 零参构造空 cell，单参构造带初值 cell，类型名为 `'cell'` | 属性可读写也可 `del`；空态直读抛 `ValueError('Cell is empty')`；函数内字节码读空自由变量抛 `NameError` |
| `closure` 第 5 参校验 | 必须是长度等于 `co_freevars` 数量的 tuple，元素全为 `CellType` | 传 `()` 抛长度 ValueError；传 None 或 list 抛容器类型 TypeError；元素非 cell 抛 expected cell 的 TypeError |
| `MethodType(func, obj)` | `__self__` 为 `obj`，`__func__` 为 `func`，名称与 docstring 转发自函数 | 不限制 `self` 类型；`__self__`/`__func__` 只读；两个同参数包装对象 `==` 与 hash 相等但 `is` 不等 |
| `DynamicClassAttribute` | 独立 Python 类非 `property` 子类，参数为 `fget, fset, fdel, doc` | 类访问默认抛空参 `AttributeError()` 触发元类 `__getattr__`；抽象标记为真时类访问返回描述符自身；实例写入需 `fset` |

## 沙盒表达式插件的动态函数装载与虚拟类属性设计

设想你在维护一个 Python 3.13 规则沙盒：业务方提交计算折扣的函数源码，宿主编译一次拿到代码对象后，为每个租户生成独立函数并注入各自的 `globals` 配置字典，既不让插件改动宿主全局变量，也不让源码默认参数或原函数上的调试属性混进新实例。`FunctionType` 正好满足：新函数拥有自己的 `__dict__` 和默认参数表，共享字节码但指向独立 `globals`。落地时务必用 `argdefs` 传位置默认元组，并接受改 `name` 不改 `__qualname__` 的事实——日志里两个名字不一致是预期设计而非数据串台。

沙盒还有两类配套需求。一是同组步骤共享计数、跨组隔离：一笔订单的几个函数共享同一个 `CellType`，下一笔订单换新 cell，修改 `cell_contents` 时同组函数同步可见。封装工厂时先用 `len(code.co_freevars)` 核对长度并按 `co_freevars` 顺序排列元组，避免把长度 `ValueError` 与容器 `TypeError` 混为一谈。二是把策略函数绑定到不同会话对象并用 `set` 去重：`MethodType` 结果满足相等且哈希一致，重复包装不会重复入集合；但 `__self__` 只读，换绑会话须新建 `MethodType`。

最后是「双视图属性」：实例访问 `cfg.item` 希望走 `fget` 返回实时计算串，类访问 `Cfg.item` 则希望交给元类 `__getattr__` 返回虚拟说明。普通 `property` 在类上返回自身，无法触发元类 `__getattr__`；`DynamicClassAttribute` 靠在类访问抛 `AttributeError` 实现转向。实测普通基类实例拿到 `'label:alpha'`，而 `hasattr(Item, 'item')` 为 False；挂到带 `MetaRoute` 元类的子类后，类访问返回 `'META_item'` 而实例仍返回 `'label:beta'`。若 `fget` 带抽象标记，类访问会返回描述符本身。按顺序跑通 basic 与 adv 脚本即可一次核对全部 20 项行为。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import sys
import types

sys.stdout.reconfigure(newline='\n')


def expect_err(exc_type, args0, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        return len(e.args) > 0 and e.args[0] == args0
    except Exception:
        return False
    return False


def make_adder():
    v = 1
    def add_v(x):
        return x + v
    return add_v


results = []

ok_identity = (
    types.FunctionType is type(lambda: 0)
    and types.FunctionType is types.LambdaType
    and type(make_adder().__closure__[0]) is types.CellType
    and types.BuiltinFunctionType is types.BuiltinMethodType
    and type(len) is types.BuiltinFunctionType
    and type(str.join) is types.MethodDescriptorType
    and type(str.__len__) is types.WrapperDescriptorType
    and type(int.real) is types.GetSetDescriptorType
    and str(inspect.signature(types.FunctionType)) == '(code, globals, name=None, argdefs=None, closure=None, kwdefaults=None)'
)
results.append(('type_identity_and_signature', ok_identity))

src = 'def target(a, b=10):\n    "doc_of_target"\n    return a + b + base\n'
ns = {'base': 100, '__name__': 'orig_mod'}
exec(src, ns)
orig_fn = ns['target']
orig_fn.__annotations__ = {'a': 'int'}
orig_fn.custom_tag = 'orig_only'
code_obj = orig_fn.__code__

g1 = {'base': 1000, '__name__': 'gen_mod'}
f_def = types.FunctionType(code_obj, g1)
ok_def_attrs = (
    f_def.__globals__ is g1
    and f_def.__name__ == 'target'
    and f_def.__qualname__ == 'target'
    and f_def.__defaults__ is None
    and f_def.__kwdefaults__ is None
    and f_def.__doc__ == 'doc_of_target'
    and f_def.__module__ == 'gen_mod'
    and f_def.__dict__ == {}
    and f_def.__annotations__ == {}
    and f_def(5, 2) == 1007
    and expect_err(TypeError, "target() missing 1 required positional argument: 'b'", f_def, 5)
    and orig_fn(5) == 115
)
results.append(('default_function_attributes', ok_def_attrs))

f_d2 = types.FunctionType(code_obj, {'base': 7}, 'renamed_fn', (20,), None)
f_mod = types.FunctionType(code_obj, {'base': 3, '__name__': 'explicit_pkg'}, 'mod_fn')
ok_renamed = (
    f_d2.__name__ == 'renamed_fn'
    and f_d2.__qualname__ == 'target'
    and f_d2.__module__ is None
    and f_d2.__defaults__ == (20,)
    and f_d2(5) == 32
    and f_d2(5, 3) == 15
    and f_mod.__module__ == 'explicit_pkg'
    and f_mod.__name__ == 'mod_fn'
)
results.append(('renamed_function_attributes', ok_renamed))

kw_src = 'def kwf(a, *, k="dflt_kw"):\n    "kwf_doc"\n    return (a, k)\n'
kns = {}
exec(kw_src, kns)
kns['kwf'].__annotations__ = {'a': 'int'}
kw_code = kns['kwf'].__code__
f_kw2 = types.FunctionType(kw_code, {}, name='kw_created', argdefs=(10,), kwdefaults={'k': 'from_kw'}, closure=None)
f_kw3 = types.FunctionType(kw_code, {}, kwdefaults={'k': 'k0'})
f_kw6 = types.FunctionType(kw_code, {}, 'kw_pos6', (5,), None, {'k': 'p6k'})
ok_kw_defaults = (
    f_kw2() == (10, 'from_kw')
    and f_kw2(5, k='explicit') == (5, 'explicit')
    and f_kw2.__kwdefaults__ == {'k': 'from_kw'}
    and f_kw2.__defaults__ == (10,)
    and f_kw2.__annotations__ == {}
    and f_kw2.__doc__ == 'kwf_doc'
    and f_kw2.__name__ == 'kw_created'
    and f_kw2.__qualname__ == 'kwf'
    and f_kw3(3) == (3, 'k0')
    and f_kw6() == (5, 'p6k')
)
results.append(('keyword_only_defaults_via_kwdefaults', ok_kw_defaults))

f_kw_argdefs = types.FunctionType(code_obj, {'base': 2}, 'pa_kw', argdefs=(30,))
ok_kw_name_trap = (
    f_kw_argdefs(1) == 33
    and expect_err(
        TypeError,
        "function() got an unexpected keyword argument 'defaults'. Did you mean 'kwdefaults'?",
        types.FunctionType, code_obj, {'base': 1}, 'x', defaults=(1,),
    )
)
results.append(('argdefs_keyword_and_default_trap', ok_kw_name_trap))

ok_ctor_errs = (
    expect_err(TypeError, "function() argument 'globals' must be dict, not list", types.FunctionType, code_obj, [])
    and expect_err(TypeError, "function() argument 'code' must be code, not str", types.FunctionType, 'not_code', {})
    and expect_err(TypeError, 'arg 4 (defaults) must be None or tuple', types.FunctionType, code_obj, {'base': 1}, 'x', [1, 2])
    and expect_err(TypeError, "function() argument 'code' must be code, not int", types.FunctionType, 123, {})
)
results.append(('function_constructor_type_errors', ok_ctor_errs))

adder0 = make_adder()
freevars_ok = adder0.__code__.co_freevars == ('v',)
cell0 = types.CellType(50)
shared_fn = types.FunctionType(adder0.__code__, {}, 'cf', None, (cell0,))
first_calls = shared_fn(5) == 55 and adder0(5) == 6 and cell0.cell_contents == 50 and freevars_ok
cell0.cell_contents = 200
after_mut = shared_fn(5) == 205 and adder0(5) == 6
fn_a = types.FunctionType(adder0.__code__, {}, 'fa', None, (cell0,))
fn_b = types.FunctionType(adder0.__code__, {}, 'fb', None, (cell0,))
cell0.cell_contents = 300
two_shared = fn_a(1) == 301 and fn_b(1) == 301 and fn_a.__code__ is fn_b.__code__
results.append(('closure_shares_cell_storage', first_calls and after_mut and two_shared))

ce = types.CellType()
empty_read_ok = expect_err(ValueError, 'Cell is empty', lambda: ce.cell_contents)
ce.cell_contents = 'filled'
filled_ok = ce.cell_contents == 'filled' and type(ce).__name__ == 'cell'
del ce.cell_contents
deleted_ok = expect_err(ValueError, 'Cell is empty', lambda: ce.cell_contents)
results.append(('empty_cell_lifecycle_valueerror', empty_read_ok and filled_ok and deleted_ok))


class Box:
    def __init__(self, v):
        self.v = v


def add_to_v(self, amount):
    return self.v + amount


class Demo:
    def calc(self, x):
        return x * 2


b = Box(10)
m = types.MethodType(add_to_v, b)
m2 = types.MethodType(add_to_v, b)
m_str = types.MethodType(lambda self, suffix: self.upper() + suffix, 'abc')
d = Demo()
bm1 = d.calc
bm2 = types.MethodType(Demo.__dict__['calc'], d)
self_ro = False
try:
    m.__self__ = Box(99)
    self_ro = False
except AttributeError:
    self_ro = True
try:
    m.__func__ = add_to_v
    func_ro = False
except AttributeError:
    func_ro = True
ok_method = (
    type(m) is types.MethodType
    and isinstance(m, types.MethodType)
    and m(5) == 15
    and m.__self__ is b
    and m.__func__ is add_to_v
    and m.__name__ == 'add_to_v'
    and m == m2
    and not (m is m2)
    and hash(m) == hash(m2)
    and len({m, m2}) == 1
    and m_str('!') == 'ABC!'
    and m_str.__self__ == 'abc'
    and bm1 == bm2
    and not (bm1 is bm2)
    and bm2(6) == 12
    and self_ro
    and func_ro
)
results.append(('method_binding_equality_readonly', ok_method))


def fget_label(self):
    'label_doc_from_fget'
    return 'label:' + self.name


dc_desc = types.DynamicClassAttribute(fget_label)


class Item:
    item = dc_desc

    def __init__(self, name):
        self.name = name


class MetaRoute(type):
    def __getattr__(cls, name):
        return 'META_' + name


class RoutedItem(Item, metaclass=MetaRoute):
    pass


it = Item('alpha')
class_access_err = False
try:
    _ = Item.item
except AttributeError as e:
    class_access_err = (e.args == ())
set_err_ok = False
try:
    it.item = 'new_val'
except AttributeError as e:
    set_err_ok = (e.args and e.args[0] == "can't set attribute")
ok_dca = (
    (types.DynamicClassAttribute.__doc__ or '').strip().splitlines()[0] == 'Route attribute access on a class to __getattr__.'
    and not issubclass(types.DynamicClassAttribute, property)
    and not isinstance(dc_desc, property)
    and dc_desc.fget is fget_label
    and dc_desc.fset is None
    and dc_desc.fdel is None
    and dc_desc.__doc__ == 'label_doc_from_fget'
    and it.item == 'label:alpha'
    and hasattr(it, 'item')
    and class_access_err
    and not hasattr(Item, 'item')
    and 'item' in Item.__dict__
    and RoutedItem.item == 'META_item'
    and RoutedItem('beta').item == 'label:beta'
    and set_err_ok
    and it.item == 'label:alpha'
)
results.append(('dynamic_class_attribute_basic_routing', ok_dca))

bad = [k for k, v in results if v is not True]
if bad or len(results) != 10:
    sys.stderr.write('FAILED CHECKS: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in results:
    sys.stdout.write(k + '=true\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
type_identity_and_signature=true
default_function_attributes=true
renamed_function_attributes=true
keyword_only_defaults_via_kwdefaults=true
argdefs_keyword_and_default_trap=true
function_constructor_type_errors=true
closure_shares_cell_storage=true
empty_cell_lifecycle_valueerror=true
method_binding_equality_readonly=true
dynamic_class_attribute_basic_routing=true
```

![types 动态构造函数与绑定方法：argdefs 参数名与闭包空态陷阱 终端实测输出截图](/images/python-types-functiontype-methodtype-cell-dynamicattr-output.png)

前三项 `type_identity_and_signature=true`、`default_function_attributes=true`、`renamed_function_attributes=true` 说明身份签名、默认继承与重命名。身份项核对了 `FunctionType` 与 lambda 类型同一、闭包元素为 `CellType`、`BuiltinFunctionType` 与 `BuiltinMethodType` 同一，以及三种描述符类型，并用 `inspect.signature` 精确匹配六参数顺序。默认属性项给原函数加注解和自定义属性后再构造：新函数 `__globals__` 与传入字典同一，`__defaults__` 为 None，而 `__doc__` 为 `'doc_of_target'`、`__module__` 取字典指定的 `'gen_mod'`，`__dict__` 与注解字典均为新建空字典；`f_def(5, 2)` 按新字典 `base` 为 1000 算出 `1007`，少传 `b` 则抛缺少必需位置参数的 `TypeError`。重命名项里 `__name__` 变 `'renamed_fn'` 而 `__qualname__` 仍是 `'target'`，新默认元组 `(20,)` 让 `f_d2(5)` 得 `32`、显式传参覆盖后得 `15`；`globals` 没有 `'__name__'` 键时 `__module__` 为 `None`，提供模块名键时取对应字符串。

接下来三项 `keyword_only_defaults_via_kwdefaults=true`、`argdefs_keyword_and_default_trap=true`、`function_constructor_type_errors=true` 覆盖关键字默认值与参数解析错误。`kwf` 原本要求位置参数 `a` 而关键字 `k` 有源码默认值；传入 `argdefs` 元组 `(10,)` 和 `kwdefaults` 字典后，`f_kw2()` 无参调用即得 `(10, 'from_kw')`（`argdefs` 给 `a` 补了位置默认值），显式调用得 `(5, 'explicit')`，注解仍是空字典；只传 `kwdefaults` 时仍需传 `a`。参数名对照里，用 `argdefs` 关键字传 `(30,)` 算出 `33` 正常，改用 `defaults` 关键字则抛 `TypeError`：`function() got an unexpected keyword argument 'defaults'. Did you mean 'kwdefaults'?`——解释器按拼写距离推荐了关键字-only 表，位置默认表的正解仍是 `argdefs`。构造器类型错误项断言：`globals` 传 list 报 `must be dict, not list`，首参传非代码对象报 `must be code, not str` 或 `not int`，第四参传 list `[1, 2]` 报 `arg 4 (defaults) must be None or tuple`。

闭包两项 `closure_shares_cell_storage=true` 和 `empty_cell_lifecycle_valueerror=true` 展示引用共享与空态生命周期。原闭包捕获外层 `v` 为 1（`co_freevars` 为 `('v',)`，调用得 `6`），把新 cell `CellType(50)` 放进 `(cell0,)` 构造后 `shared_fn(5)` 得 `55` 而原闭包仍为 `6`；改 `cell0.cell_contents` 为 `200` 后 `shared_fn(5)` 立即变 `205` 而原闭包不变；再让 `fn_a`、`fn_b` 共享同一 `cell0` 并设为 `300`，两函数双双返回 `301`。可见闭包捕获的是 cell 引用而非数值快照，每次调用实时读取 cell——多层闭包共享 `nonlocal` 变量与循环晚绑定现象都源于此。空 cell 测试确认 `CellType()` 零参构造合法，初始读取 `cell_contents` 抛 `ValueError` 且 `e.args[0]` 为 `'Cell is empty'`；赋 `'filled'` 后正常读回；执行 `del ce.cell_contents` 后再读又抛同一消息。

最后两项 `method_binding_equality_readonly=true` 与 `dynamic_class_attribute_basic_routing=true` 验证方法绑定与类访问路由。m = MethodType(add_to_v, b) 后 `m(5)` 得 `15`，`__self__`、`__func__` 与传入对象同一，`__name__` 继承 `'add_to_v'`；同参数再建的 `m2` 与 `m` 相等且哈希相同但不是同一对象，放进 set 长度仍为 1。把字符串 `'abc'` 作 `self` 绑定后调用 `upper()` 类逻辑可得 `'ABC!'`，证明不检查接收者类型；手工包装函数与点号取得的 `d.calc` 相等而不 `is` 同一；给 `__self__` 或 `__func__` 赋值都抛 `AttributeError`。`DynamicClassAttribute` 项先断言 docstring 首行是 `Route attribute access on a class to __getattr__.`，它不是 `property` 子类、`fset`/`fdel` 为 None、`__doc__` 继承自 `fget`。实例访问得 `'label:alpha'` 且 `hasattr` 为 True；类访问抛空参 `AttributeError`，所以类字典里虽有该描述符，`hasattr` 在类上却为 False；放到带自定义元类的子类上后，类访问得 `'META_item'` 而实例仍得 `'label:beta'`；无 setter 写入抛拒绝赋值的 `AttributeError` 且值不变。

## 常见报错与排查对照

排查时按阶段分桶：构造期的 `TypeError` 和长度 `ValueError` 尚未生成函数，先核对 `argdefs` 拼写、tuple 容器与 `co_freevars` 个数；cell 访问期区分直读属性的 `ValueError` 与函数内读取的 `NameError`；描述符类访问抛空参 `AttributeError` 常是刻意路由信号。断言优先比对 `e.args[0]` 与异常类型。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 提示 unexpected keyword argument 'defaults' | 调用 `FunctionType` 把第四参按关键字写成了 `defaults` | 改用正确关键字名 `argdefs` 传元组，或直接作为第 4 个位置参数传入 |
| `TypeError: arg 4 (defaults) must be None or tuple` | 第四参传了 list 而非 tuple，被报错文案里的 defaults 字样误导 | 用 `tuple(...)` 显式转成元组；位置默认值容器只接受 tuple 或 None |
| `TypeError: target() missing 1 required positional argument: 'b'` | 以为源码里的默认 `10` 会被自动继承，没传 `argdefs` 调用时也漏参 | 构造时显式传 `argdefs` 元组，或调用时把该参数完整传入 |
| 默认参数数量或对齐位置与预期不符 | `__defaults__` 按 Python 规则对齐形参列表末尾 N 个位置参数而非任意子集 | 关键字-only 参数默认值放 `kwdefaults` 字典，普通位置默认值核对末尾对齐个数 |
| `ValueError: Cell is empty` | 直接读取未填充的空 cell 或执行 `del cell_contents` 后再次读取 | 先写入 `cell_contents` 赋值填充再读，或用 try/except 捕获 ValueError 走初始化 |
| closure 抛长度 `ValueError` 或容器/元素 `TypeError` | 传 `()` 长度不够；传 `None` 或 list；元组里装了非 cell 对象 | 按 `co_freevars` 构造等长 `CellType` 元组；无自由变量代码保持 `closure` 为默认 None |
| 改 `m.__self__` 抛 `AttributeError` 或实例写 DCA 属性报 `can't set attribute` | `MethodType` 绑定属性只读；`DynamicClassAttribute` 未提供 `fset` | 用原函数新建 `MethodType` 换绑；给描述符通过 `.setter()` 补上写回调 |
| 运行脚本时标准库内部报 `ImportError` 或类型符号缺失 | 自定义脚本命名为 `types.py` 或 `enum.py` 放在当前目录，遮蔽了标准库模块 | 改名为带业务前缀的文件名并切到干净目录执行，别在标准库同名文件里测标准库 |

## 闭包空态异常分流、内建查找定制与方法二次包装进阶

进阶脚本深入运行期交互：先验证 `__globals__` 双向共享与自定义 `__builtins__` 字典对内建函数查找的接管（`FunctionType` 不向 `globals` 注入 `'__builtins__'` 键），以及同 code 派生函数修改各自元数据时互不污染；再检验 `closure` 元组严格按 `co_freevars` 位置而非变量名映射，交换 cell 顺序就会交换变量读到的值。

随后验证空 cell 在直读属性与函数内读取两条路径分别抛 `ValueError` 和带 `.name` 的 `NameError`，以及 `nonlocal` 变量被 `del` 后真实闭包 cell 同样变空；方法部分核对已绑定方法挂类属性后 `__get__` 不重绑 `self`、`self` 相等性口径与二次包装的参数叠加错误。最后对照源码实测描述符抽象分支与 `overwrite_doc` 文档继承，并用四构件组合流水线收尾。

```python
import sys
import types
from types import SimpleNamespace

sys.stdout.reconfigure(newline='\n')


def expect_err(exc_type, args0, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        return len(e.args) > 0 and e.args[0] == args0
    except Exception:
        return False
    return False


src = 'def target(a, b=10):\n    "doc_of_target"\n    return a + b + base\n'
ns = {}
exec(src, ns)
code_obj = ns['target'].__code__

ns_bump = {}
exec('def bump_g():\n    global base\n    base = base + 5\n    return base\n', ns_bump)
g_mut = {'base': 3}
f_mut = types.FunctionType(ns_bump['bump_g'].__code__, g_mut)
f_mut_twice = (f_mut(), f_mut())

ns_len = {}
exec('def use_len(a=1):\n    return base + len([a])\n', ns_len)
co_len = ns_len['use_len'].__code__
gp2 = {'base': 10}
fp2 = types.FunctionType(co_len, gp2)
cb2 = {'len': lambda x: 999}
gp3 = {'base': 10, '__builtins__': cb2}
fp3 = types.FunctionType(co_len, gp3)
ok_globals = (
    fp2.__globals__ is gp2
    and '__builtins__' not in gp2
    and fp2(1) == 11
    and fp3(1) == 1009
    and fp3.__builtins__ is cb2
    and f_mut_twice == (8, 13)
    and g_mut['base'] == 13
)
results = [('globals_dict_identity_and_builtins', ok_globals)]

fa = types.FunctionType(code_obj, {'base': 1})
fb = types.FunctionType(code_obj, {'base': 1})
fa.tag = 'only_a'
fa.__defaults__ = (99,)
fa.__qualname__ = 'Custom.Scope.q'
fa.__module__ = 'custom.mod'
ok_meta_indep = (
    fa.__code__ is code_obj
    and fb.__code__ is code_obj
    and not (fa is fb)
    and fa.__dict__.get('tag') == 'only_a'
    and 'tag' not in fb.__dict__
    and fa(1) == 101
    and fb.__defaults__ is None
    and fa.__qualname__ == 'Custom.Scope.q'
    and fa.__name__ == 'target'
    and fa.__module__ == 'custom.mod'
)
results.append(('function_metadata_objects_independent', ok_meta_indep))


def outer_pair():
    alpha = 10
    beta = 20
    def pair(x):
        return (alpha, beta, x)
    return pair


pair0 = outer_pair()
pair_co = pair0.__code__
ca, cb = types.CellType(1), types.CellType(2)
f_ord1 = types.FunctionType(pair_co, {}, 'c1', None, (ca, cb))
f_ord2 = types.FunctionType(pair_co, {}, 'c2', None, (cb, ca))
ok_freevar_order = (
    pair_co.co_freevars == ('alpha', 'beta')
    and f_ord1(5) == (1, 2, 5)
    and f_ord2(5) == (2, 1, 5)
    and expect_err(ValueError, 'pair requires closure of length 2, not 1', types.FunctionType, pair_co, {}, 'c3', None, (ca,))
)
results.append(('closure_tuple_order_freevars', ok_freevar_order))


def outer_alpha():
    alpha = 7
    def plus_alpha(x):
        return alpha + x
    return plus_alpha


plus0 = outer_alpha()
empty_c = types.CellType()
fn_empty_cl = types.FunctionType(plus0.__code__, {}, 'ea', None, (empty_c,))
direct_empty_verr = expect_err(ValueError, 'Cell is empty', lambda: empty_c.cell_contents)
call_nameerr = False
try:
    fn_empty_cl(2)
except NameError as e:
    call_nameerr = (
        e.name == 'alpha'
        and e.args[0] == "cannot access free variable 'alpha' where it is not associated with a value in enclosing scope"
    )
empty_c.cell_contents = 40
results.append(('empty_cell_direct_vs_call_errors', direct_empty_verr and call_nameerr and fn_empty_cl(2) == 42))


def make_pair_nonlocal():
    v = 7
    def inner_del():
        nonlocal v
        val = v
        del v
        return val
    def read_v():
        return v
    return inner_del, read_v


id1, rv1 = make_pair_nonlocal()
same_cell_before = id1.__closure__[0] is rv1.__closure__[0]
cell_v = rv1.__closure__[0]
del_ret = id1()
after_del_verr = expect_err(ValueError, 'Cell is empty', lambda: cell_v.cell_contents)
after_del_call_nameerr = False
try:
    rv1()
except NameError as e:
    after_del_call_nameerr = (e.name == 'v')
cm = types.CellType([1, 2])
cm.cell_contents.append(3)
c1, c2 = types.CellType(10), types.CellType(10)
c1.cell_contents = 99
results.append((
    'nonlocal_del_and_cell_mutable_contents',
    same_cell_before and del_ret == 7 and after_del_verr and after_del_call_nameerr
    and cm.cell_contents == [1, 2, 3] and c1 is not c2 and c2.cell_contents == 10,
))


def fn_list(self):
    return len(self)


class HostM:
    pass


m_shared = types.MethodType(lambda self, k: k + 1, SimpleNamespace(tag='s'))
HostM.bm = m_shared
ma = types.MethodType(fn_list, [1, 2])
mb = types.MethodType(fn_list, [1, 2])
m_simple = types.MethodType(lambda self, k: k + 1, 'self_s')
del_self_err = False
try:
    del m_simple.__self__
except AttributeError:
    del_self_err = True
del_func_err = False
try:
    del m_simple.__func__
except AttributeError:
    del_func_err = True
try:
    wrapped_bound = types.MethodType(m_shared, 'other_self')
    double_bind_ok = (
        wrapped_bound.__func__ is m_shared
        and wrapped_bound.__self__ == 'other_self'
        and expect_err(TypeError, '<lambda>() takes 2 positional arguments but 3 were given', wrapped_bound, 5)
    )
except Exception:
    double_bind_ok = False
results.append((
    'method_descriptor_self_identity_and_wrap',
    HostM.bm is m_shared and HostM().bm is m_shared
    and m_shared.__get__(object(), HostM) is m_shared
    and not (ma == mb) and ma.__self__ == mb.__self__ and len({ma, mb}) == 2
    and isinstance(hash(ma), int) and del_self_err and del_func_err and double_bind_ok,
))


def documented_fn(self, x):
    'bound_doc_text'
    return x * 3


m_doc = types.MethodType(documented_fn, 'recv')
ok_m_doc = (
    m_doc.__name__ == 'documented_fn'
    and m_doc.__qualname__ == documented_fn.__qualname__
    and m_doc.__doc__ == 'bound_doc_text'
    and m_doc(4) == 12
    and m_doc.__func__(None, 4) == 12
)
results.append(('method_metadata_forwarding', ok_m_doc))


def fget_abs(self):
    return 'abs_val'


fget_abs.__isabstractmethod__ = True
d_abs = types.DynamicClassAttribute(fget_abs)


class AbsBase:
    item = d_abs


class MetaRoute2(type):
    def __getattr__(cls, name):
        return 'META2_' + name


class AbsSub(AbsBase, metaclass=MetaRoute2):
    pass


d_zero = types.DynamicClassAttribute()
d_doc_only = types.DynamicClassAttribute(doc='only_doc')


class NoFgetHost:
    x = d_doc_only


no_fget_msg = expect_err(AttributeError, 'unreadable attribute', lambda: NoFgetHost().x)
results.append((
    'dca_abstract_and_missing_fget_branches',
    d_abs.__isabstractmethod__ is True
    and d_abs.__doc__ is None
    and AbsBase.item is d_abs
    and AbsSub.item is d_abs
    and AbsSub().item == 'abs_val'
    and d_zero.fget is None and d_zero.fset is None and d_zero.fdel is None and d_zero.overwrite_doc is True
    and d_doc_only.fget is None and d_doc_only.__doc__ == 'only_doc' and d_doc_only.overwrite_doc is False
    and no_fget_msg,
))


def fg_rw(self):
    'fg_doc'
    return self._v


def fs_rw(self, val):
    self._v = val * 2


def fd_rw(self):
    del self._v


base_d = types.DynamicClassAttribute(fg_rw)
rw_d = base_d.setter(fs_rw).deleter(fd_rw)
getter_d = rw_d.getter(lambda self: 'new_' + str(self._v))


class SubDCA(types.DynamicClassAttribute):
    pass


sub_d = SubDCA(fg_rw).setter(fs_rw)


class Kv:
    attr = rw_d

    def __init__(self):
        self._v = 3


def fg_named_new(self):
    'fg_named_doc'
    return self._v


getter_named = rw_d.getter(fg_named_new)
getter_d_doc = getter_d.__doc__
getter_named_doc = getter_named.__doc__

kv = Kv()
before_v = kv.attr
kv.attr = 10
after_set_v = kv.attr
getter_call_val = getter_d.fget(kv)
del kv.attr
read_after_del_raises = False
try:
    _ = kv.attr
except AttributeError:
    read_after_del_raises = True

class OnlyGet:
    a = base_d


og = OnlyGet()
set_no_cb_err = expect_err(AttributeError, "can't set attribute", setattr, og, 'a', 5)
del_no_cb_err = expect_err(AttributeError, "can't delete attribute", delattr, og, 'a')
d_explicit = types.DynamicClassAttribute(fg_rw, doc='keep_doc')

results.append((
    'dca_setter_deleter_getter_chaining',
    base_d.fset is None and base_d.fdel is None
    and rw_d.fset is fs_rw and rw_d.fdel is fd_rw and rw_d.fget is fg_rw and rw_d.__doc__ == 'fg_doc'
    and getter_d_doc == 'fg_doc' and getter_named_doc == 'fg_named_doc'
    and getter_d.fset is fs_rw and getter_d.fdel is fd_rw and getter_call_val == 'new_20'
    and type(sub_d) is SubDCA and isinstance(sub_d, types.DynamicClassAttribute)
    and before_v == 3 and after_set_v == 20 and not hasattr(kv, '_v') and read_after_del_raises
    and set_no_cb_err and del_no_cb_err
    and d_explicit.getter(fg_named_new).__doc__ == 'keep_doc'
))

ns_comb2 = {}
exec('def make_b():\n    shared = 0\n    def bump(self, step):\n        return self.base + shared + step\n    return bump\n', ns_comb2)
bump_proto = ns_comb2['make_b']()
bump_code = bump_proto.__code__
cell_sh = types.CellType(100)
fn_s1 = types.FunctionType(bump_code, {}, 'bs1', None, (cell_sh,))
fn_s2 = types.FunctionType(bump_code, {}, 'bs2', None, (cell_sh,))
m_b1 = types.MethodType(fn_s1, SimpleNamespace(base=10))
m_b2 = types.MethodType(fn_s2, SimpleNamespace(base=20))
pre_cell_vals = (m_b1(1), m_b2(1))
cell_sh.cell_contents = 200
post_cell_vals = (m_b1(1), m_b2(1))


class PipeHost:
    state = types.DynamicClassAttribute(lambda self: self.bound(5))

    def __init__(self):
        self.bound = m_b1


class PipeMeta(type):
    def __getattr__(cls, name):
        return 'PIPE_META_' + name


class PipeSub(PipeHost, metaclass=PipeMeta):
    pass


ph = PipeSub()
results.append((
    'combined_closure_method_dca_pipeline',
    bump_code.co_freevars == ('shared',)
    and pre_cell_vals == (111, 121)
    and post_cell_vals == (211, 221)
    and ph.state == 215
    and PipeSub.state == 'PIPE_META_state',
))

bad = [k for k, v in results if v is not True]
if bad or len(results) != 10:
    sys.stderr.write('FAILED CHECKS: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in results:
    sys.stdout.write(k + '=true\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
globals_dict_identity_and_builtins=true
function_metadata_objects_independent=true
closure_tuple_order_freevars=true
empty_cell_direct_vs_call_errors=true
nonlocal_del_and_cell_mutable_contents=true
method_descriptor_self_identity_and_wrap=true
method_metadata_forwarding=true
dca_abstract_and_missing_fget_branches=true
dca_setter_deleter_getter_chaining=true
combined_closure_method_dca_pipeline=true
```

前三项 `globals_dict_identity_and_builtins=true`、`function_metadata_objects_independent=true`、`closure_tuple_order_freevars=true` 划清共享与独立边界。脚本编译调用 `len([a])` 的代码：传给不含 `'__builtins__'` 键的字典后，该字典里仍没有这个键（不同于 `exec` 自动注入），函数用系统 `len` 得 `11`；若在 `globals` 里显式放入自定义 `__builtins__` 字典把 `len` 换成返回 `999` 的函数，结果变为 `1009` 且函数 `__builtins__` 属性与该字典 `is` 同一。`global base` 累加函数连调两次得 `(8, 13)` 且外部字典同步变 `13`，证明 `global` 读写的就是同一 `__globals__`。元数据独立性测试里改其中一个函数的默认元组、属性字典、限定名和模块后，另一个函数完全不变。闭包顺序测试中 `pair` 的 `co_freevars` 为 `('alpha', 'beta')`，`ca` 为 1、`cb` 为 2：按 `(ca, cb)` 传返回 `(1, 2, 5)`，对调成 `(cb, ca)` 变 `(2, 1, 5)`；只传一个 cell 则抛 `ValueError`：`pair requires closure of length 2, not 1`（前缀取代码对象函数名）。

空 cell 与真实闭包两项 `empty_cell_direct_vs_call_errors=true` 和 `nonlocal_del_and_cell_mutable_contents=true` 揭示容错最易漏的异常分流。用自由变量 `alpha` 的代码配空 cell 构造后：外部直读 `cell_contents` 抛 `ValueError('Cell is empty')`，而调用 `fn_empty_cl(2)` 抛的是 `NameError`，异常对象 `e.name` 为 `'alpha'` 且消息指明自由变量未绑定；给空 cell 填入 `40` 后该函数无需重建即算出 `42`。真实闭包里 `inner_del` 用 `nonlocal v` 执行 `del v`：它与 `read_v` 共享同一 cell 对象（`__closure__[0]` 为 `is` 同一），删除后 cell 直读抛 `ValueError`、调用 `read_v()` 抛 `NameError`——空态并非手工 `CellType` 专属。cell 存的是引用，列表内容可原地追加修改，而独立 cell 互不影响。写框架容错时若只捕获 `ValueError` 而漏掉调用闭包函数时的 `NameError`，遇到 `del` 掉的自由变量就会漏异常。

方法两项 `method_descriptor_self_identity_and_wrap=true` 与 `method_metadata_forwarding=true` 纠正两个常见误解。其一，已绑定方法挂到类属性 `HostM.bm` 后，无论从类还是实例访问，甚至直接调其 `__get__`，返回的都是原方法对象自身而不会把 `__self__` 换成新实例。其二，两个内容相等（列表值相等）但 `is` 不同的列表作 `self` 时，两方法 ma == mb 为 False 且放入 set 得两个元素，说明判等看绑定身份而非深比较；对 `__self__` 或 `__func__` 执行 `del` 也抛 `AttributeError`。二次包装已绑定方法时构造并不报错：新对象的 `__func__` 是原方法、`__self__` 是新目标，但调用时外层又注入一层 self，底层函数收到三个参数而抛 `TypeError`（消息 `<lambda>() takes 2 positional arguments but 3 were given`）。元数据转发项确认 `__name__`、`__qualname__`、`__doc__` 都继承自被包函数，正常调用与显式 `__func__` 调用结果一致。

最后三项 `dca_abstract_and_missing_fget_branches=true`、`dca_setter_deleter_getter_chaining=true`、`combined_closure_method_dca_pipeline=true` 对照标准库源码分支与组合链路。给 `fget` 设抽象标记后，`__get__` 在类访问分支直接返回描述符自身而不抛 `AttributeError`：`AbsBase.item` 与带元类兜底的 `AbsSub.item` 都是 `d_abs` 本身，元类 `__getattr__` 完全没被调用，而实例访问照常返回 `'abs_val'`。零参 `DynamicClassAttribute()` 可构造且 `overwrite_doc` 为 True；只传 `doc` 字符串时 `overwrite_doc` 变 False，实例读无 `fget` 的描述符报消息 `unreadable attribute` 的 `AttributeError`。链式 `.setter()`/`.deleter()`/`.getter()` 通过 `type(self)` 派生所以子类类型保留，实例读写删闭环正常；`overwrite_doc` 控制换 `fget` 时是否采纳新文档串，显式传过文档的对象始终保留指定值；无回调写入、删除分别报 `can't set attribute` 与 `can't delete attribute`。组合测试中共享 cell 从 `100` 改为 `200` 后，绑定到不同 `base` 对象的两个方法无需重建就由 `(111, 121)` 变为 `(211, 221)`；再经 DCA 暴露时实例算出 `215`、类经元类兜底得 `'PIPE_META_state'`，证明闭包存储、`self` 绑定与类级路由三层机制可以无损叠加。

## 注意事项与适用边界

- 测试脚本切勿命名为 `types.py` 或 `enum.py`：脚本目录排在 `sys.path` 首位会遮蔽标准库，导致 `import enum` 内部 `from types import ...` 加载你自己的文件而崩溃；请改用带业务前缀的文件名。
- `FunctionType` 不继承原函数的 `__defaults__`、`__kwdefaults__`、注解和自定义属性，也不复制 `globals`；克隆函数时要显式传 `argdefs` 与 `kwdefaults` 并手工搬运需要的注解，别指望源码默认值自动带过来。
- `DynamicClassAttribute` 不是 `property` 子类，且 `__isabstractmethod__` 为真时类访问返回描述符自身而不触发元类 `__getattr__`；元类兜底逻辑要先判断抽象描述符与它的 `isinstance` 类型。
- 组装 `closure` 元组须按 `co_freevars` 的顺序和长度放 `CellType`；空 cell 在直读属性时抛 `ValueError`、在函数内调用读取时抛 `NameError`，容错两处都要覆盖，打印调试避开带内存地址的 `repr`。

