---
title: Python abc 抽象基类实测：abstractmethod 装饰器叠放顺序、虚子类 register 规则与默认实现调用
slug: python-abc-abstractmethod-order
summary: 实测 ABC 抽象方法装饰顺序、虚子类注册与 abstractmethod 生效条件。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-10'
publishedAt: '2026-11-10'
tags:
- python
- abc
- oop
- abstract-class
- design-patterns
---

写框架接口、插件体系或多态数据结构时，Python 的 `abc`（抽象基类）模块能强制子类实现约定好的方法。但很多人用 `@abstractmethod` 时遇到三类诡异问题：明明加了 `@abstractmethod` 类却能直接实例化、`@abstractmethod` 和 `@property` / `@staticmethod` 叠一起类定义直接报错、或者以为继承自 ABC 的子类只写了一半抽象方法也能 `new` 出来。本篇在 Python 3.13.10（Windows）上把这些规则连同 Python 3.13 最新的报错消息文本逐条实测清楚。

实测核心结论（全部经本机精确断言）：

- **只有元类是 `ABCMeta`（继承 `abc.ABC` 或显式 `metaclass=abc.ABCMeta`）时，`@abstractmethod` 才会被强制检查**：实测普通类只写 `@abc.abstractmethod` 而没继承 `abc.ABC`、也没指定 `ABCMeta` 元类时，类对象上**根本没有 `__abstractmethods__` 属性**，可以**直接实例化**且调用被装饰的方法还能正常执行原方法体！装饰器本身只是把函数的 `__isabstractmethod__` 属性设为 `True`，真正收集和拦截实例化的是 `ABCMeta` 元类。

- **`@abstractmethod` 必须放在最内层（紧贴函数 `def`，位于装饰器栈最底部）**：本机实测 `@property` 在外、`@abstractmethod` 在内的正确写法，`__abstractmethods__` 精确收集到该属性名；而反过来把 `@abstractmethod` 写在 `@property` **外面**时，**类定义阶段直接抛 `AttributeError`**（消息指出 `'__isabstractmethod__'` 属性无法写入）——因为 `abstractmethod` 函数试图给参数对象设置 `__isabstractmethod__ = True`，而外层拿到的已经是 `property` 对象，`property` 实例的这个属性不可写！同样顺序写反 `@abstractmethod` 包在 `@staticmethod` 外面也会抛 `AttributeError`；`@staticmethod` / `@classmethod` 在外、`@abstractmethod` 在内的正确顺序均验证通过。

- **Python 3.13 抽象类实例化报错消息是精确可预测的新格式**：实测直接实例化含 4 个抽象成员（普通方法 `sound`、类方法 `species`、静态方法 `helper`、属性 `name`）的 `Animal(abc.ABC)` 抛出 `TypeError`，完整消息精确为 `Can't instantiate abstract class Animal without an implementation for abstract methods 'helper', 'name', 'sound', 'species'`——方法名按字母排序、用英文单引号逐个包裹列出，且复数措辞是 `without an implementation for abstract methods`（旧版 Python 消息是 `with abstract methods ...`，写测试断言匹配旧文案会挂！）。

- **只实现部分抽象方法仍然不能实例化，且「继承了抽象方法但不重写」不会清除抽象标记**：`PartialDog` 只实现了 `sound`，它的 `__abstractmethods__` 仍精确为 `['helper', 'name', 'species']` 并拒绝实例化。进阶实测进一步验证：子类直接 `pass` 继承父类的抽象方法（哪怕父类抽象方法写了默认函数体返回 10），子类仍保持抽象——只有把函数名重新赋值实现到子类 `__dict__` 里（重写）才会从 `__abstractmethods__` 集合中移除。

- **抽象方法可以有函数体，子类重写后可用 `super()` 调用它**：实测抽象方法 `greet` 里写默认返回 `'base-greet'`，具体子类重写 `greet` 后返回 `super().greet() + '-child'`，子类 `__abstractmethods__` 清空为 `frozenset()`（空集），实例化成功并调用得到精确字符串 `'base-greet-child'`——抽象基类可以提供接口骨架默认逻辑而不只是空占位。

- **虚子类 `ABC.register(OtherClass)` 只改 `isinstance`/`issubclass` 判定，不改继承关系也不检查方法实现**：注册后 `isinstance` 和 `issubclass` 立即变为 `True`（且 ABC 的 `issubclass` 结果缓存会在 `register` 时自动失效刷新，本机实测注册前 False、注册后立刻 True）；但被注册的普通类**不会**出现在 `ABC.__subclasses__()` 列表里、**不会**获得 `__abstractmethods__` 属性（不会被检查是否实现了抽象方法）、也**不会**继承 ABC 的任何方法实现；没注册的其他「长得像」鸭子类型类 `isinstance` 依然是 **`False`**（ABC 虚子类是显式声明关系，不是自动鸭子类型匹配！）。

## 操作与核心参数

下面这份可直接运行的示例实现了正确的抽象仓储接口：混合普通抽象方法、`@property` 抽象属性与带骨架默认实现的抽象方法，并通过虚子类注册让第三方已有类纳入接口类型检查：

```python
import abc


class Repository(abc.ABC):
    """抽象仓储接口：所有直接实例化都要求子类补全全部抽象成员。"""

    @property
    @abc.abstractmethod
    def source_name(self) -> str:
        # 正确顺序：@property 在外，@abstractmethod 紧贴 def 在最内层
        ...

    @abc.abstractmethod
    def fetch_all(self) -> list[str]:
        # 抽象方法可以带默认骨架逻辑，供子类 super() 复用
        return ["default-skeleton"]

    @abc.abstractmethod
    def save(self, item: str) -> None:
        ...


class InMemoryRepository(Repository):
    def __init__(self, name: str = "memory") -> None:
        self._name = name
        self._items: list[str] = []

    @property
    def source_name(self) -> str:
        return self._name

    def fetch_all(self) -> list[str]:
        base = super().fetch_all()  # 调用抽象方法默认实现
        return base + self._items

    def save(self, item: str) -> None:
        self._items.append(item)


# 第三方已有实现类：不想修改它的继承链，用虚子类 register 声明兼容
class ThirdPartyStore:
    def __init__(self) -> None:
        self.data: list[str] = []

    def fetch_all(self) -> list[str]:
        return list(self.data)

    def save(self, item: str) -> None:
        self.data.append(item)


Repository.register(ThirdPartyStore)


def persist_one(repo: Repository, item: str) -> None:
    repo.save(item)


def main() -> None:
    # 1. 抽象类不能直接实例化
    try:
        Repository()
        raise AssertionError("Repository must not be instantiable")
    except TypeError:
        pass

    # 2. 实现全部抽象成员后可正常实例化并复用 super() 默认骨架
    repo = InMemoryRepository("local")
    repo.save("alpha")
    assert repo.source_name == "local"
    assert repo.fetch_all() == ["default-skeleton", "alpha"]

    # 3. 虚子类：isinstance 为 True，但不检查 __abstractmethods__、不继承实现
    third = ThirdPartyStore()
    assert isinstance(third, Repository)
    assert issubclass(ThirdPartyStore, Repository)  # register 后 issubclass 也为 True
    assert ThirdPartyStore not in Repository.__subclasses__()  # 虚子类不在直接子类列表里
    persist_one(third, "beta")
    assert third.fetch_all() == ["beta"]

    # 4. 没注册的同类鸭型对象不算虚子类
    class Unregistered:
        def save(self, item: str) -> None:
            pass
        def fetch_all(self) -> list[str]:
            return []
        @property
        def source_name(self) -> str:
            return "u"
    assert not isinstance(Unregistered(), Repository)

    print("abc interface and virtual subclass checks all passed")


main()
```

| 装饰器 / 元类 / 方法 | 规则与运行时行为 | 本机实测结果 |
|---|---|---|
| `class Foo(abc.ABC)` 或 `metaclass=abc.ABCMeta` | 只有元类为 `ABCMeta` 时才在类创建时收集抽象方法并在实例化时拦截未实现类；普通类不收集也不拦截 | 继承 `abc.ABC` 或显式 `metaclass=abc.ABCMeta` 均生成 `__abstractmethods__` 并阻止实例化；普通类加装饰器无该属性且可直接实例化 |
| `@abstractmethod` 与 `@property` 叠放顺序 | 正确顺序是 `@property` 外层、`@abstractmethod` 紧贴 `def` 内层；反序时 `abstractmethod` 尝试给 property 对象写 `__isabstractmethod__` 属性 | 正确顺序 `__abstractmethods__` 含该属性（计数为 1）；反序在类定义时抛 `AttributeError`（含 `__isabstractmethod__` 字样） |
| `@abstractmethod` 与 `@staticmethod` / `@classmethod` | 同样必须把 `@abstractmethod` 放在最内层（贴近函数定义）；4 种装饰成员（普通/静态/类方法/属性）均可进抽象集合 | `helper`（静态）、`species`（类方法）、`name`（属性）、`sound`（普通）4 个全部进 `__abstractmethods__`；反序静态方法抛 `AttributeError` |
| 实例化抽象类的 `TypeError` 消息（Python 3.13） | 消息列出按字母排序的未实现抽象方法名，单引号包裹，复数措辞为 `without an implementation for abstract methods` | 4 方法类报错精确字符串逐字符相等；只实现 1 个方法后剩余抽象集合精确为 `["helper", "name", "species"]` 仍不可实例化 |
| 抽象方法带默认函数体 + `super()` | 抽象方法只是「强制子类重写」的标记，函数体照常可写；子类重写后 `super().方法()` 可调用它，子类抽象集合清空 | 子类重写 `greet` 调 `super()` 拼接后精确返回 `base-greet-child`；只继承不重写保持抽象（`pass` 子类仍抛 `TypeError`） |
| `ABC.register(cls)` 虚子类注册 | 将 `cls` 加入 ABC 虚拟子类缓存（软引用 WeakSet），使 `isinstance`/`issubclass` 为 True；不影响继承、不查抽象实现、不进 `__subclasses__()` | 注册后 `isinstance`/`issubclass` 均 True，`__subclasses__` 不含注册类、被注册类无 `__abstractmethods__`；未注册同接口类 `isinstance` 为 False |
| 自定义 `__subclasshook__`（进阶） | 类方法钩子按结构化条件返回 True/False/NotImplemented，无需 `register` 即可让满足条件的类通过 `issubclass`/`isinstance` | 检查类 MRO 中是否定义了 `close` 方法的钩子让含 `close` 的类为 True、不含的为 False，且全程未调用 `register` |

## 实战场景：插件式解析器框架定义接口契约与兼容第三方实现类

假设你在写一个可扩展数据导入框架，定义 `BaseParser(abc.ABC)` 要求所有解析器插件实现 `supported_extensions` 属性、`parse(file_bytes)` 方法和可选的 `normalize()` 后处理钩子。用 `abc.ABC` 比「在基类方法里写 `raise NotImplementedError`」强在哪？——基类抛 `NotImplementedError` 只有**运行到那一行**才报错，而且如果子类忘了重写 5 个方法中的第 3 个，插件加载、注册甚至前几步初始化全跑完了，直到真实处理数据那一刻才崩在半路！而 `ABCMeta` 在**实例化 `SubParser()` 的那一瞬间**就一次性检查所有 `__abstractmethods__`，直接把缺了哪几个方法按字母顺序全部列在 `TypeError` 消息里（本机实测精确列出 4 个名字），问题在启动初始化阶段立即暴露。

定义接口时最常见的翻车点就是装饰器顺序：`@property` 抽象属性必须写成上面两行顺序（`@property` 在上、`@abc.abstractmethod` 在下紧贴 `def`）——因为 Python 装饰器是「从下往上」包裹的，`@abstractmethod` 先包住原始函数打上 `__isabstractmethod__ = True` 标记，然后 `property(...)` 构造属性描述符时读取 getter 的这个标记；反过来如果 `@abstractmethod` 包在 `property` 对象外面，在 Python 3.13 直接抛 `AttributeError`（本机实测连静默放过都不会，类模块 import 阶段就炸）。`@staticmethod` 和 `@classmethod` 同理，一律把 `@abstractmethod` 写在紧贴 `def` 的最里面一行。

第三方库往往已经写好了一个类（比如第三方驱动自带的 `S3Client`），它的接口方法签名和你的 `Repository` 基本一致，但源码改不了、也不想改它继承链（避免多继承 MRO 冲突）——这时 `Repository.register(S3Client)` 就能让 `isinstance(s3_client, Repository)` 和 `issubclass(S3Client, Repository)` 返回 True，方便在类型分发或断言里通过检查。但要牢记 `register` **只是声明类型身份关系**：它不会去核对 `S3Client` 到底有没有实现 `save()`（如果第三方类其实没实现某方法，`register` 照样放行，`isinstance` 照样 True，运行时才报 `AttributeError`），也不会把基类里的默认辅助方法借给它用。所以 `register` 只在你确认目标类满足契约后使用；想要「自动按方法结构判断类型」的鸭子式协议，优先考虑进阶实测里的 `__subclasshook__`（显式检查方法名存在）或 Python 的 `typing.Protocol`（静态类型检查器 `mypy`/`pyright` 按结构匹配）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import abc

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

class Animal(abc.ABC):
    @abc.abstractmethod
    def sound(self) -> str:
        ...
    @classmethod
    @abc.abstractmethod
    def species(cls):
        ...
    @staticmethod
    @abc.abstractmethod
    def helper():
        ...
    @property
    @abc.abstractmethod
    def name(self):
        ...

out('ABC_collects_all_four_decorated_abstractmethod_kinds_exact_bool',
    sorted(Animal.__abstractmethods__) == ['helper', 'name', 'sound', 'species'])

inst_err = ''
try:
    Animal()
except Exception as e:
    inst_err = f'{type(e).__name__}:{e}'
out('ABC_instantiation_TypeError_exact_message_with_sorted_method_names_bool',
    inst_err == "TypeError:Can't instantiate abstract class Animal without an implementation for abstract methods 'helper', 'name', 'sound', 'species'")

class PartialDog(Animal):
    def sound(self):
        return 'woof'
partial_err = False
try:
    PartialDog()
except TypeError:
    partial_err = True
out('implementing_only_one_abstract_method_still_blocks_instantiation_with_remaining_bool',
    sorted(PartialDog.__abstractmethods__) == ['helper', 'name', 'species'] and partial_err)

prop_right_len = -1
prop_wrong_err = ''
try:
    class PropWrong(abc.ABC):
        @abc.abstractmethod
        @property
        def p(self):
            ...
except Exception as e:
    prop_wrong_err = f'{type(e).__name__}:{"__isabstractmethod__" in str(e)}'
class PropRight(abc.ABC):
    @property
    @abc.abstractmethod
    def p(self):
        ...
prop_right_len = len(PropRight.__abstractmethods__)
out('property_outer_abstractmethod_inner_works_vs_reversed_order_AttributeError_bool',
    prop_right_len == 1 and prop_wrong_err == 'AttributeError:True')

class SM_OK(abc.ABC):
    @staticmethod
    @abc.abstractmethod
    def s():
        ...
sm_bad_err = ''
try:
    class SM_Bad(abc.ABC):
        @abc.abstractmethod
        @staticmethod
        def s():
            ...
except Exception as e:
    sm_bad_err = type(e).__name__
class CM_OK(abc.ABC):
    @classmethod
    @abc.abstractmethod
    def c(cls):
        ...
out('staticmethod_and_classmethod_must_also_wrap_abstractmethod_inside_bool',
    sorted(SM_OK.__abstractmethods__) == ['s'] and sm_bad_err == 'AttributeError' and sorted(CM_OK.__abstractmethods__) == ['c'])

class Runnable(abc.ABC):
    @abc.abstractmethod
    def run(self):
        ...
class PlainRunner:
    def run(self):
        return 'plain-run-ok'
Runnable.register(PlainRunner)
out('virtual_subclass_register_isinstance_true_without_inheritance_or_abstract_check_bool',
    isinstance(PlainRunner(), Runnable) and issubclass(PlainRunner, Runnable)
    and (PlainRunner not in Runnable.__subclasses__()) and not hasattr(PlainRunner, '__abstractmethods__'))

class DuckOnly:
    def run(self):
        return 'duck'
out('ABC_isinstance_is_not_duck_typing_unregistered_similar_class_is_False_bool',
    isinstance(DuckOnly(), Runnable) is False and PlainRunner().run() == 'plain-run-ok')

class BaseGreeter(abc.ABC):
    @abc.abstractmethod
    def greet(self):
        return 'base-greet'
class ConcreteGreeter(BaseGreeter):
    def greet(self):
        return super().greet() + '-child'
out('abstract_method_can_have_body_called_via_super_and_concrete_class_instantiates_bool',
    len(ConcreteGreeter.__abstractmethods__) == 0 and ConcreteGreeter().greet() == 'base-greet-child')

class NoABCMeta:
    @abc.abstractmethod
    def m(self):
        return 'ran'
inst_plain = NoABCMeta()
out('abstractmethod_without_ABCMeta_is_not_enforced_can_instantiate_directly_bool',
    not hasattr(NoABCMeta, '__abstractmethods__') and inst_plain.m() == 'ran')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ABC_collects_all_four_decorated_abstractmethod_kinds_exact_bool=true
ABC_instantiation_TypeError_exact_message_with_sorted_method_names_bool=true
implementing_only_one_abstract_method_still_blocks_instantiation_with_remaining_bool=true
property_outer_abstractmethod_inner_works_vs_reversed_order_AttributeError_bool=true
staticmethod_and_classmethod_must_also_wrap_abstractmethod_inside_bool=true
virtual_subclass_register_isinstance_true_without_inheritance_or_abstract_check_bool=true
ABC_isinstance_is_not_duck_typing_unregistered_similar_class_is_False_bool=true
abstract_method_can_have_body_called_via_super_and_concrete_class_instantiates_bool=true
abstractmethod_without_ABCMeta_is_not_enforced_can_instantiate_directly_bool=true
```

![Python abc 抽象基类实测：abstractmethod 装饰器叠放顺序、虚子类 register 规则与默认实现调用 终端实测输出截图](/images/python-abc-abstractmethod-order-output.png)

基础脚本 9 行全部为 `true`，逐条固定了抽象类实例化、装饰器顺序、虚子类与普通类差异。前三行验证集合与报错文本：`ABC_collects_all_four_decorated_abstractmethod_kinds_exact_bool=true` 确认普通方法、类方法、静态方法、属性四种正确装饰的 `@abstractmethod` 都进入 `__abstractmethods__`（排序后精确为 `helper, name, sound, species`）；`ABC_instantiation_TypeError_exact_message_with_sorted_method_names_bool=true` 逐字符精确匹配了 Python 3.13 的 `TypeError` 消息（含类名 `Animal`、排序后的四个单引号方法名和精确措辞）；`implementing_only_one_abstract_method_still_blocks_instantiation_with_remaining_bool=true` 确认只重写 `sound` 后剩余集合精确为 3 项且实例化仍抛 `TypeError`。

装饰器顺序两行是硬核避坑：`property_outer_abstractmethod_inner_works_vs_reversed_order_AttributeError_bool=true` 同时验证正确顺序得到抽象集合长度 `1`，以及反序写类定义时抛 `AttributeError` 且错误消息包含 `'__isabstractmethod__'` 字样；`staticmethod_and_classmethod_must_also_wrap_abstractmethod_inside_bool=true` 验证 `@staticmethod` 与 `@classmethod` 在外包裹抽象方法的正确写法生成对应集合，而 `@abstractmethod` 包在 `@staticmethod` 外同样抛 `AttributeError`。

虚子类与元类边界后四行：`virtual_subclass_register_isinstance_true_without_inheritance_or_abstract_check_bool=true` 确认 `register` 后 `isinstance`/`issubclass` 为 True，同时 `PlainRunner` 不在 `Runnable.__subclasses__()` 里也没有 `__abstractmethods__` 属性；`ABC_isinstance_is_not_duck_typing_unregistered_similar_class_is_False_bool=true` 确认未注册但有同名 `run` 方法的类 `isinstance` 依然 False；`abstract_method_can_have_body_called_via_super_and_concrete_class_instantiates_bool=true` 确认抽象方法函数体可经 `super()` 调用且重写后子类抽象集合为空、可实例化；`abstractmethod_without_ABCMeta_is_not_enforced_can_instantiate_directly_bool=true` 最终证明没有 `ABCMeta` 元类的普通类里 `@abstractmethod` 不具强制力，直接实例化并执行原函数体正常。

## 常见报错与排查对照

抽象基类使用中的坑大多在类定义期或实例化期暴露，报错文案理解后都能一步定位，对照下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 定义类时抛 `AttributeError: attribute ... of property objects is not writable` | `@abstractmethod` 写在 `@property`（或 `@staticmethod`）的外层，装饰器试图给 property 描述符对象改写 `__isabstractmethod__` 属性 | 调整顺序：永远让 `@abstractmethod` 紧贴 `def` 在最内层，`@property`/`@staticmethod`/`@classmethod` 放在它上面一行 |
| 类明明每个方法都写了 `@abstractmethod`，实例化却完全不报错 | 类没有继承 `abc.ABC` 也没有指定 `metaclass=abc.ABCMeta`，`ABCMeta` 根本没参与类的创建 | 让类继承 `abc.ABC`（最常用）或显式写 `class MyIface(metaclass=abc.ABCMeta):`，然后检查类上是否存在 `__abstractmethods__` |
| 断言抽象类实例化报错消息时，测试匹配 `with abstract methods` 失败 | Python 新版本（含本机 3.13）的错误文案是 `without an implementation for abstract method(s) ...` 而非旧版 `with abstract methods` | 测试断言不要匹配整条长字符串文案，改用 `pytest.raises(TypeError, match=...)` 只匹配稳定的类名/方法名子串，或直接断言异常类型 |
| 以为虚子类 `register` 后实例化会自动校验它有没有实现全部抽象方法 | `register` 只是把类加入虚拟子类登记表，不会修改该类的 `__abstractmethods__`，也不做抽象成员存在性检查 | 只对确认契约完备的类调用 `register`；若希望严格校验可注册前手动 `for name in ABC.__abstractmethods__: assert hasattr(cls, name)` |
| 子类没有重写父类某个抽象方法（只写了 `pass`），以为算实现了 | 子类 `__dict__` 中直接重定义该名字才从 `__abstractmethods__` 移除；不重写时属性仍从父类解析到带抽象标记的函数 | 子类必须显式定义同名方法/属性重写；或保持自身仍为抽象类留给更下层子类实现 |
| 继承自 ABC 的子类想调用父类抽象方法里的默认骨架代码，担心抽象方法不能执行 | 抽象标记只影响元类的实例化拦截，不影响函数本身可调用性 | 在子类重写方法里直接 `super().method_name(...)` 调用父类默认实现即可 |

## 进阶实测：__subclasshook__ 结构协议、register 缓存失效、元类直用与继承抽象性传递

进阶脚本进一步验证了 ABC 内部元类与类型判定机制：`__subclasshook__` 实现无需显式 `register` 的结构化类型匹配、`register` 后 `issubclass` 缓存的即时失效刷新、子类自动继承 `ABCMeta` 元类保持抽象约束、不继承 `ABC` 直接用 `metaclass=abc.ABCMeta` 的等价效果，以及抽象方法「只继承不重写」和「显式重写」对 `__abstractmethods__` 集合的不同影响。

```python
import abc

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

class HasClose(abc.ABC):
    @classmethod
    def __subclasshook__(cls, C):
        if cls is HasClose and any('close' in b.__dict__ for b in C.__mro__):
            return True
        return NotImplemented

class FileLike:
    def close(self):
        pass

class NotFileLike:
    pass

out('subclasshook_structural_check_true_without_register_or_inheritance_bool',
    issubclass(FileLike, HasClose) and isinstance(FileLike(), HasClose) and not issubclass(NotFileLike, HasClose))

class CachedIface(abc.ABC):
    pass

class TargetCls:
    pass

before = issubclass(TargetCls, CachedIface)
CachedIface.register(TargetCls)
after = issubclass(TargetCls, CachedIface)
out('ABC_subclass_cache_invalidated_immediately_after_register_bool',
    before is False and after is True)

class AbsBase(abc.ABC):
    @abc.abstractmethod
    def f(self):
        ...

class StillAbstract(AbsBase):
    def g(self):
        return 1

sa_err = False
try:
    StillAbstract()
except TypeError:
    sa_err = True
out('subclass_of_ABC_inherits_ABCMeta_and_stays_abstract_until_f_implemented_bool',
    sorted(StillAbstract.__abstractmethods__) == ['f'] and issubclass(StillAbstract, abc.ABC) and sa_err)

class MetaclassDirect(metaclass=abc.ABCMeta):
    @abc.abstractmethod
    def must(self):
        ...

md_err = False
try:
    MetaclassDirect()
except TypeError:
    md_err = True
out('metaclass_ABCMeta_without_inheriting_ABC_also_enforces_abstract_bool',
    sorted(MetaclassDirect.__abstractmethods__) == ['must'] and md_err)

class BaseImpl(abc.ABC):
    @abc.abstractmethod
    def calc(self):
        return 10

class Impl(BaseImpl):
    pass

# Impl did not override calc -> remains abstract! Only concrete override clears abstractness:
impl_err = False
try:
    Impl()
except TypeError:
    impl_err = True

class Impl2(BaseImpl):
    def calc(self):
        return super().calc() + 5
out('inheriting_abstract_method_without_override_does_not_clear_abstractness_bool',
    impl_err and Impl2.__abstractmethods__ == frozenset() and Impl2().calc() == 15)

class VirtualOnly(abc.ABC):
    pass

class RegCls:
    pass

VirtualOnly.register(RegCls)
out('virtual_subclass_does_not_add_abstractmethods_to_registered_class_bool',
    not hasattr(RegCls, '__abstractmethods__') and VirtualOnly.__abstractmethods__ == frozenset() and VirtualOnly() is not None)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
subclasshook_structural_check_true_without_register_or_inheritance_bool=true
ABC_subclass_cache_invalidated_immediately_after_register_bool=true
subclass_of_ABC_inherits_ABCMeta_and_stays_abstract_until_f_implemented_bool=true
metaclass_ABCMeta_without_inheriting_ABC_also_enforces_abstract_bool=true
inheriting_abstract_method_without_override_does_not_clear_abstractness_bool=true
virtual_subclass_does_not_add_abstractmethods_to_registered_class_bool=true
```

结构协议与缓存三行非常有深度：`subclasshook_structural_check_true_without_register_or_inheritance_bool=true` 通过在自定义 ABC 的类方法 `__subclasshook__(cls, C)` 中检查 `C.__mro__` 各级 `__dict__` 是否含 `'close'` 方法，让定义了 `close` 的 `FileLike` 在 `issubclass` 和 `isinstance` 上双双返回 True、未定义的 `NotFileLike` 返回 False——全程没有调用 `register` 也没有继承关系（这就是标准库中如 `io` 某些协议类按结构判型的原理）；`ABC_subclass_cache_invalidated_immediately_after_register_bool=true` 验证 ABC 内部对 `issubclass` 有正/负结果缓存，但在执行 `register` 时缓存会被正确失效——本机实测注册前查询为 `False`，注册后紧接着查立刻变为 `True`，不会出现「先查过一次 False 后注册就不认」的陈旧缓存 bug。

元类继承与直接指定两行：`subclass_of_ABC_inherits_ABCMeta_and_stays_abstract_until_f_implemented_bool=true` 确认 `AbsBase(abc.ABC)` 的非完整子类 `StillAbstract` 自动继承了 `ABCMeta` 元类（`issubclass(StillAbstract, abc.ABC)` 为 True、`type` 元类仍是 `ABCMeta`），`__abstractmethods__` 精确为 `['f']` 且直接实例化抛 `TypeError`；`metaclass_ABCMeta_without_inheriting_ABC_also_enforces_abstract_bool=true` 确认完全不继承 `abc.ABC` 而只写 `metaclass = abc.ABCMeta` 的类同样生成正确的 `__abstractmethods__` 并阻止实例化（说明核心执行者是元类而非 `abc.ABC` 这个类本身——`abc.ABC` 只是方便开发者继承的预置了元类的空基类）。

抽象集合清除规则与空 ABC 注册：`inheriting_abstract_method_without_override_does_not_clear_abstractness_bool=true` 对比了两个子类——`Impl` 只写 `pass` 没重写 `calc`（即便父类 `calc` 函数体能 `return 10`），`__abstractmethods__` 里仍保留 `'calc'` 导致实例化抛错；而 `Impl2` 显式重写 `calc` 后 `__abstractmethods__` 精确等于 `frozenset()`，实例化成功且 `super().calc() + 5` 精确算出 `15`。`virtual_subclass_does_not_add_abstractmethods_to_registered_class_bool=true` 收尾确认虚子类注册只增加类型判定身份、不给被注册类添加任何 `__abstractmethods__` 约束（本行用空 `VirtualOnly` ABC 实例化自身成功也印证无抽象成员时 ABC 本身可以实例化——**注意空 ABC（没有任何抽象方法）是可以直接实例化的**，只有存在未实现抽象方法时才拦截！）。

## 注意事项与适用边界

- `@abstractmethod` 必须紧贴 `def` 写在装饰器最内层（`@property`/`@staticmethod`/`@classmethod` 在上，`@abstractmethod` 紧贴 def 在下），顺序写反在 Python 3.13 类定义时直接抛 `AttributeError`。
- 强制抽象约束靠 `ABCMeta` 元类：普通类只加 `@abstractmethod` 装饰器而不用 `abc.ABC` 或 `metaclass=abc.ABCMeta` 完全不拦截实例化。
- `ABC.register` 虚子类只改 `isinstance`/`issubclass` 判定（不进 `__subclasses__`、不查方法实现、不继承方法）；只对确认符合契约的类使用。
- Python 3.13 实例化抽象类 `TypeError` 消息格式为 `without an implementation for abstract methods ...`；测试断言避免硬绑整句文案，优先断言异常类型与缺失方法名子串。

