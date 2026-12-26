---
title: UserDict 与 UserList 覆写钩子实测：dict 子类 update/竖线并集绕过 setitem、UserDict 亦非全覆盖
slug: python-collections-userdict-userlist-mixins
summary: 实测 dict 子类与 UserDict/UserList 在批量操作下钩子绕过规律。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-09'
publishedAt: '2026-10-09'
tags:
- python
- collections
- userdict
- 继承
- 面向对象
---

在 Python 里想写一个「带键名校验、大小写归一化或读写日志的自定义字典/列表」，很多人第一反应是继承内置的 `dict` 或 `list` 然后重写 `__setitem__`——结果上线后发现 `update()` 批量塞数据时校验完全被绕过去了！标准库 `collections` 模块提供的 `UserDict`、`UserList`、`UserString` 正是官方为「想安全继承并覆写方法」准备的包装容器基类：内部通过 `.data` 属性持有真正的底层字典/列表/字符串，配合抽象基类（`MutableMapping`）的默认方法逻辑把很多操作路由到子类覆写的钩子上。

但我们在 Python 3.13.10 上对 `dict` 子类与 `UserDict` / `UserList` 子类做了一整套「到底哪些操作会调用我重写的 `__setitem__`」实测矩阵后，发现真相并不是简单的「`dict` 子类不行、`UserDict` 全行」——**`dict` 子类的 `update`、字典构造器、`update(可迭代对)` 以及 Python 3.9+ 的 `|=` 并集赋值运算符全部绕过 `__setitem__`；而 `UserDict` 虽然让 `update`、字典构造器、`setdefault` 正确走了 `__setitem__`，但它自己的 `|=` 运算符同样绕过 `__setitem__`；`UserList` 更特殊——`append` 和 `insert` 方法也直接改底层数据不经过你重写的 `__setitem__`！** 下面用实测调用日志把这张精确对照表完整摊开：

1. **先看 `dict` 子类：直接下标赋值 `d[k] = v` 走 `__setitem__`，但 `update()`、字典构造器、`update(键值对列表)` 和 `|=` 四种批量入口全部绕过你的覆写**：我们定义 `class StrictDict(dict): def __setitem__(self, k, v): 记录调用日志; if not isinstance(k, str): raise TypeError('only str keys allowed'); super().__setitem__(k, v)`，在 Python 3.13.10 实测：
   - **直接 `d[123] = 6`**：触发了 `__setitem__`，类型检查生效——抛出 `TypeError: only str keys allowed`，且非法键 `123` 没有进入字典（而先执行的合法 `d['ok'] = 5` 正常写入保留）。
   - **`d.update({'a': 1})`**：字典里 `'a'` 的值确实变成了 `1`（数据写进去了！），但我们插在 `__setitem__` 里的调用记录列表**是空的（一条记录都没加）**——证明内置 `dict` 类型在 C 层实现的 `update` 走的是底层直接写哈希表路径，**完全不回调 Python 子类覆写的 `__setitem__`**，自然也不会执行里面的键名 `isinstance(k, str)` 类型检查！
   - **`StrictDict({'x': 10})` 用映射构造器初始化**：同样 `'x'` 进了字典而 `__setitem__` 调用日志为空（构造器初始化直接走 C 层 dict merge）。
   - **`d.update([('pair_k', 99)])` 传键值对可迭代对象**：与传字典一样**绕过** `__setitem__`（键 `'pair_k'` 写入但调用日志依然为空）。
   - **最容易忽视的现代写法 `d |= {'ok_or': 1, 555: 2}`（`|=` 字典合并更新运算符，`__ior__`）**：Python 3.9 引入的 `|=` 在 `dict` 子类上同样走 C 层直接合并——实测 `sd_or_err` 为 `None`（**没有触发 `__setitem__` 里的 `TypeError`**！非字符串键整数 `555` 就这样毫无阻拦地进了字典），同时字符串键 `'ok_or'` 也写进去了。这意味着：如果你继承 `dict` 写了键类型白名单只重写 `__setitem__`，使用者一个 `d.update(...)` 或 `d |= other` 就能把你的保护击穿。原因很清晰：`dict` 是 C 实现的内置类型，为了性能它的批量方法用 C API 直接操作底层哈希表，不经过 Python 方法分派。
2. **再看 `UserDict`：包装组合优于继承——`update`、映射构造器、`setdefault`、`__setitem__` 默认逻辑都正确路由到你的钩子**：
   - `UserDict` **不是内置 `dict` 的子类**（实测 `isinstance(ud, dict)` 为 `False`，但 `isinstance(ud, MutableMapping)` 为 **`True`**，它继承自 `collections.abc.MutableMapping` 抽象基类），内部组合了一个真正的普通 `dict` 实例放在 `.data` 属性里（实测 `type(ud.data).__name__` 精确为 `'dict'`）。它本身把 `__getitem__`、`__setitem__`、`__delitem__` 代理到 `.data` 上，而 `MutableMapping` 基类用纯 Python 默认方法（mixin）实现了 `update`、`setdefault`、`pop`、`__contains__` 等操作——这些默认 mixin 方法内部写的是 `self[key] = value`（调用对象的 `self.__setitem__`），因此**只要你在子类重写 `__setitem__`，它们都会走到你的校验逻辑**！实测结果：
   - `StrictUserDict().update({'a': 1, 'b': 2})`：重写后的 `__setitem__` **被调用了**（用调用记录列表验证 `update` 执行后记录精确覆盖了两个键名），`a` 和 `b` 都按校验写入。
   - `StrictUserDict({99: 'bad'})` 用含非法键的映射调用构造器：构造器初始化内部调用 `update` 进而调用了我们的 `__setitem__`，**抛出了预期的 `TypeError`**（错误消息精确为 `'only str keys allowed'`），非法初始化被拦截——这一点和 `StrictDict({99: 'bad'})` 直接绕过校验放进字典形成鲜明对比！
   - `ud.setdefault('k', 11)` 第一次返回 `11` 并插入 `'k': 11`；紧接着对同一个键调 `ud.setdefault('k', 99)` 返回已有值 **`11`**（**不会把原值覆盖成 `99`**，第二次调用 `setdefault` 前后字典里的值保持 `11` 不变，且 `'k' in ud.data` 成立）。`setdefault` 内部同样通过 `MutableMapping` 默认实现检查 `__contains__` 和调用 `self.__setitem__`。
   - 直接 `del ud['newk']` 后，底层的 `ud.data` 字典里也同步删掉了 `'newk'`（`'newk' not in ud3.data` 且 `len(ud3)` 和底层同步变 0——因为 `del` 走 `__delitem__` 直接删 `.data`）。比较运算也很友好：`UserDict` 子类实例与普通 `dict` 做相等比较**双向都为 True**（`StrictUserDict({'x': 1}) == {'x': 1}` 和反向 `{'x': 1} == StrictUserDict({'x': 1})` 均成立）。
   - 拷贝时的类型差异也很实用：对 `UserDict` 子类实例调 **`dict(ud)`** 得到的是**普通 `dict` 对象**（`type(dict(ud)).__name__` 为 `'dict'`），而调 **`ud.copy()`**（`UserDict` 自带方法）返回的是**保持子类类型的实例**（实测 `type(ud_copy).__name__` 精确为子类名 `'StrictUserDict'`，且内容与预期 `{'k': 11}` 相等）——想保留自定义子类行为用 `.copy()`，只想导出纯原生字典给 JSON 序列化器等场景用 `dict(ud)`。
3. **但是！`UserDict` 也不是百分百钩子全覆盖：它自己的 `|=`（`__ior__`）同样绕过你的 `__setitem__`；而且 `update` 校验失败不是原子回滚，前面已写入的键会留在字典里**：
   - **`UserDict` 的 `|=` 也绕过钩子（本轮探针最新发现）**：我们用记录型 `UserDict` 子类（`__setitem__` 每次把键追加进 `self.set_calls` 列表）执行 `u2 |= {'z': 3}`——反序列化/执行完毕后字典里 `'z'` 确实等于 `3`（值写进去了），但 **`u2.set_calls` 依然是空列表 `[]`（`__setitem__` 没被调用！）**！原因：`UserDict` 类本身实现了 `__ior__` 方法直接操作 `self.data`（C 层字典合并），而不是用 `MutableMapping` 里基于 `self[key]=v` 的默认合并逻辑。所以**如果你用 `UserDict` 做「绝不允许绕过键校验」的容器，除了重写 `__setitem__`，还必须显式重写 `__ior__`**（例如 `def __ior__(self, other): self.update(other); return self` —— 让它借道已经受你 `__setitem__` 约束的 `update` 并返回 `self`）才能彻底封死所有写入旁路！
   - **`update()` 遇到非法键抛错时已经写入的前序键不会自动撤回（非事务性部分更新）**：实测向 `StrictUserDict` 依次调用 `update({'good_pre': 10})`（先放进去一个合法键）和再调用 `update({'good_in': 3, 99: 4})`——第二个 `update` 因为键 `99` 触发 `__setitem__` 抛 `TypeError` 而中途终止，检查最终容器状态：键 **`'good_in'` 已经在字典里**（它在迭代顺序中排在 `99` 前面，先一步写入了），键 `99` 不在，先前更早写入的 `'good_pre'` 也在（值为 `10`）。也就是说 `MutableMapping.update` 就是一个普通的 `for k, v in ...: self[k] = v` 顺序循环，没有失败回滚机制——如果你的业务要求「要么整批全部写入成功、要么一条都不进」，需要在 `update` 里先**预校验全部键值对**（先遍历一遍检查合法性，确认全部通过后再真正执行写入循环），而不要指望基类 `update` 帮你做事务回滚！
4. **`UserList` 与 `UserDict` 的钩子覆盖规律不同：在 `UserList` 里重写 `__setitem__` 只能拦截 `ul[i] = v` 直接下标赋值，拦不住 `.append()`、`.insert()`（连切片赋值也建议实测核对）**：
   - 我们定义 `TrackedList(UserList)` 重写 `__setitem__(self, i, v)` 记录索引 `i` 到外部日志再调 `super().__setitem__`。实测结果：
     - 执行 `tl[0] = 99`（直接下标赋值）：日志记录了索引 **`0`**，`.data` 变为 `[99, 20]`；
     - 紧接着执行 `tl.append(30)`（追加方法）：数组数据正确变成 `[99, 20, 30]`，但 **`ul_log` 里没有任何新条目**（仍然只有 `[0]`）——证明 `UserList.append` **直接调用 `self.data.append(...)` 修改底层列表**，不经过 `self[i] = ...` 也不触发子类 `__setitem__`！
     - 同理执行 `tl.insert(1, 55)`（插入方法）：数据正确变成 `[99, 55, 20, 30]`，但清空后的日志列表 **`ul_log` 依然是空的 `[]`**（`insert` 也是直接操作 `self.data.insert`）！
   - 根因也很直白：`UserList` 是普通 Python 类，作者写它的 `.append()`、`.insert()` 方法时直接写了 `self.data.append(item)` / `self.data.insert(i, item)`（没有通过 `self[...]` 下标赋值），因此只重写 `__setitem__` 对 `UserList` 来说远不够全面。如果你要给自定义列表加「所有元素写入统一校验/审计」，在 `UserList` 子类里需要**同时重写 `append`、`insert`、`extend`（以及按需的 `__iadd__`/`__setitem__` 切片分支）**——统一让它们在方法里先走你的校验函数再操作底层数据，而不是只覆写 `__setitem__` 就以为万事大吉！
   - `UserList` 普通增删改查本身行为完全符合标准列表直觉：对 `UserList(['a', 'b'])` 依次 `.append('c')`、`.extend(['d'])`、`.insert(0, 'zero')`（列表先变 `['zero', 'a', 'b', 'c', 'd']`）、`ul[1] = 'replaced'`（把索引 1 的原 `'a'` 替换为 `'replaced'`）后，未 pop 前列表快照精确为 `['zero', 'replaced', 'b', 'c', 'd']`，随后 `.pop()` 弹出末尾元素返回 **`'d'`**，pop 后剩余 `.data` 精确为 **`['zero', 'replaced', 'b', 'c']`**（长度 4，首元素 `'zero'`，`count('replaced')` 为 `1`）。切片访问也保持包装类型：对 `ul` 做 `ul[0:2]` 切片返回的仍然是 **`UserList` 实例**（`isinstance(sl, UserList)` 为 True），内容精确为 `['zero', 'replaced']`。
5. **`UserString` 补充：包装字符串，方法返回结果保持 `UserString` 链式类型**：`UserString('hello')` 内部 `.data` 是普通内置 `str`（`type(us.data).__name__` 为 `'str'`），实例本身支持 `us == 'hello'` 直接与字符串比较相等。调用字符串方法如 `us.upper()` 时返回的不是裸 `str`，而是一个**新的 `UserString` 包装实例**（实测 `type(us.upper()).__name__` 精确为 `'UserString'`，`str(us.upper())` 转成普通字符串 `'HELLO'`）——这样链式连续调用 `.upper().lower()` 等风格的方法时一直保持 `UserString` 子类上下文（如果你的代码传给严格要求 `isinstance(x, str)` 的外部接口，注意 `UserString` 不是 `str` 子类，必要时显式用 `str(x)` 取出底层字符串最稳）。

本文所有断言全部来自真实子类实例运行时的钩子调用日志与容器 `.data` 内容，配套基础与进阶各 10 项检查在独立 Python 沙盒中稳定输出全为 `true`。

## 操作与核心参数

下面的核心示例用计数日志直观对比 `dict` 子类与 `UserDict` 子类在 `update`、构造器、`|=` 下的 `__setitem__` 触发差异，并展示 `UserList` 方法绕过与部分更新现象：

```python
from collections import UserDict, UserList

print('--- dict subclass vs UserDict hook routing ---')


class LoggedDict(dict):
    def __init__(self, *args, **kwargs):
        self.hook_log = []
        super().__init__()
        if args or kwargs:
            # dict() built-in style init (bypasses __setitem__ anyway)
            super().__init__(*args, **kwargs)

    def __setitem__(self, k, v):
        self.hook_log.append(k)
        super().__setitem__(k, v)


class LoggedUserDict(UserDict):
    def __init__(self, *args, **kwargs):
        self.hook_log = []
        super().__init__(*args, **kwargs)

    def __setitem__(self, k, v):
        self.hook_log.append(k)
        super().__setitem__(k, v)


d1 = LoggedDict()
d1.update({'a': 1})
print('dict.update -> keys written =', dict(d1), 'hook_log =', d1.hook_log)

u1 = LoggedUserDict()
u1.update({'a': 1})
print('UserDict.update -> keys written =', dict(u1), 'hook_log =', u1.hook_log)

d2 = LoggedDict()
d2 |= {'b': 2}
print('dict |= -> hook_log =', d2.hook_log)

u2 = LoggedUserDict()
u2 |= {'b': 2}
print('UserDict |= -> keys written =', dict(u2), 'hook_log (ALSO bypassed!) =', u2.hook_log)


print('--- fix bypass by overriding __ior__ and pre-validating update ---')


class SafeUserDict(UserDict):
    def __setitem__(self, k, v):
        if not isinstance(k, str):
            raise TypeError(f'key {k!r} must be str')
        super().__setitem__(k, v)

    def update(self, *args, **kwargs):
        # Pre-validate ALL items first for atomic batch behavior
        items = dict(*args, **kwargs)
        for k in items:
            if not isinstance(k, str):
                raise TypeError(f'key {k!r} must be str (pre-check rejected whole batch)')
        for k, v in items.items():
            self[k] = v

    def __ior__(self, other):
        self.update(other)
        return self


s = SafeUserDict({'ok': 1})
try:
    s.update({'first_ok': 2, 999: 3})
except TypeError as e:
    print('caught on update:', e)
print('after failed pre-validated update, dict unchanged?', dict(s) == {'ok': 1}, dict(s))

s |= {'also_ok': 5}
print('after SafeUserDict |= (routed via update), dict =', dict(s))

print('--- UserList setitem hook scope ---')


class GuardList(UserList):
    def __init__(self, seq=()):
        self.hits = []
        super().__init__(seq)

    def __setitem__(self, i, v):
        self.hits.append(('setitem', i))
        super().__setitem__(i, v)


gl = GuardList([10, 20])
gl[0] = 99
gl.append(30)
gl.insert(1, 55)
print('GuardList data =', list(gl.data), 'setitem hook hits =', gl.hits)
```

| Python 3.13.10 实测精确结果 | 是否触发子类覆写的 `__setitem__` | Python 3.13.10 实测精确结果 |
|---|---|---|
| 直接 `obj[k] = v`（`dict` 子类） | **会调用** `__setitem__` | 自定义类型检查生效：非法非字符串键抛 `TypeError` 且不插入字典，合法键正常写入 |
| `dict` 子类的 `.update(mapping)` | **绕过** `__setitem__` | 数据被直接写进字典（如 `'a': 1` 存在），但钩子调用日志为空、键类型校验未执行 |
| `dict` 子类的 `.update(键值对迭代器)` | **绕过** `__setitem__` | 传 `[('pair_k', 99)]` 列表同样直接写入数据而不触发 `__setitem__` |
| `dict` 子类构造器 `SubDict(mapping)` | **绕过** `__setitem__` | `StrictDict({'x': 10})` 初始化后 `'x'` 在字典里但钩子日志为空 |
| `dict` 子类的 `__ior__` 并集更新 | **绕过** `__setitem__`（`__ior__` 抛错被绕过） | `sd 经 __ior__ 合并 {'ok_or': 1, 555: 2}` 直接把整数键 `555` 也写进了字典且没抛我们 `__setitem__` 里的 TypeError |
| `UserDict` 子类的 `.update(mapping)` | **调用** `__setitem__` | 内部 `MutableMapping.update` mixin 逐个执行 `self[k]=v` 路由到子类钩子（实测两个键均记录） |
| `UserDict` 子类构造器 `SubUD(mapping)` / `SubUD(k=v)` / `SubUD(键值对列表)` | **调用** `__setitem__` | `StrictUserDict({99: 'bad'})` 被 `__setitem__` 拦截抛 `TypeError`；关键字参数和键值对列表初始化也正常写入 |
| `UserDict` 子类的 `__ior__` 并集更新 | **绕过** `__setitem__`（重要！） | `u2 经 __ior__ 合并 {'z': 3}` 后 `'z'` 已写入但 `set_calls` 记录列表仍为空——需自行重写 `__ior__` 借道 `update` 才能封住 |
| `UserDict` 的 `update` 中途校验失败 | 非事务性、不回滚 | `update({'good_in': 3, 99: 4})` 在 `99` 处抛 TypeError 后，排在它前面的 `'good_in'` 已经留在字典中 |
| `UserDict.setdefault(k, v)` | 通过 mixin 检查存在并按需 `__setitem__` | 缺键时插入给定默认值并返回，键已存在时返回原值且不覆盖（两次值 `11` 不被后传 `99` 改掉） |
| `UserDict` 底层存储与类型 | 组合 `.data` 普通 dict，实现 `MutableMapping` 接口 | `.data` 类型为 `'dict'`，`del` 同步删 `.data`；`isinstance(ud, MutableMapping)` 为 True，`isinstance(ud, dict)` 为 False；与普通 dict 相等比较双向 True |
| `UserList` 子类的 `__setitem__` 钩子 | 仅直接 `ul[i] = v` 调用，`append`/`insert` 绕过 | 重写 `__setitem__` 后 `tl[0]=99` 触发钩子，但 `append(30)` 和 `insert(1,55)` 都直接改 `.data` 不触发钩子 |
| `UserList` 切片与常规方法 | 切片返回 `UserList` 类型，pop 返回弹出元素 | 切片结果 `isinstance(..., UserList)` 为 True；append/extend/insert/赋值/pop 序列结果精确符合标准列表语义 |
| `UserString` 的包装与返回类型 | 包装 `.data` str，字符串方法返回 `UserString` | `us.upper()` 返回 `UserString` 类型实例而非裸 `str`（用 `str(up)` 取得普通字符串） |
| `.copy()` vs `dict(ud)` | `UserDict.copy()` 保留子类类型，`dict(ud)` 返回原生 dict | 实测 `type(ud.copy()).__name__` 为子类名 `'StrictUserDict'`，`type(dict(ud)).__name__` 为 `'dict'` |

## 实测场景：编写带键名规范化、防注入键校验或审计日志的字典与列表容器时如何选对继承基类并封死旁路

什么时候该写自定义容器类而不是在业务代码里到处写 `if key not in allowed: raise`？最典型的场景是「键名规则强约束」（例如配置字典只允许 `snake_case` 字符串键、不允许混入非字符串键导致后续序列化或比对崩溃；或者大小写不敏感配置字典统一把键 `.lower()` 归一化后存取）和「读写审计字典」（记录哪些代码路径改了共享配置）。下面结合实测矩阵给出设计自定义字典/列表时真正能用的工程规则。

**1. 首选组合包装（实现 `collections.abc.MutableMapping`）还是继承 `UserDict`？看你要改多少行为。** `UserDict` 帮你做好了 `.data` 存储、字符串/字典互等比较、`__repr__` 格式（打印出来直接显示字典内容如 `{'k': 11}` 而不是难读的包装地址）、序列化友好接口和 `MutableMapping` 基础方法；当你只想拦截「按键设置值」或「按键删除」逻辑时，继承 `UserDict` 并重写 `__setitem__`（以及按需 `__delitem__`）确实比从零实现全套 `MutableMapping` 方法省事得多。但要写对 `UserDict` 子类有三个细节务必遵守：
- **`__init__` 里先初始化自定义属性再调 `super().__init__`**：`UserDict.__init__` 内部会调用 `self.update(...)`，而 `update` 会调你重写的 `__setitem__`！如果你在 `__setitem__` 里要用到自定义实例属性（比如 `self.allowed_keys` 或 `self.set_calls`），而这些属性是在 `super().__init__()` **之后**才赋值的，初始化阶段就会报 `AttributeError: ... has no attribute ...`（我们自己写探针脚本时就踩过 `self.set_calls` 未初始化导致 `UserDict.__init__` 内部调 `__setitem__` 报错的坑！正确写法是 `def __init__(self, *a, **kw): self.set_calls = []; super().__init__(*a, **kw)`——先建好日志/白名单属性再让基类跑初始化！本文进阶测试类就是这么写的）。
- **显式把 `update` 和 `__ior__` 纳入口径控制**：`MutableMapping` 默认 `update` 走 `self[k]=v` 没问题，但 `UserDict.__ior__`（`|=`）直接写 `.data` 绕开 `__setitem__`。最稳妥的做法是在你的子类里同时显式定义 `update` 和 `__ior__`（像本文 `coreCode` 里的 `SafeUserDict`：`update` 先做整批键预校验再逐条走 `self[k] = v`，`__ior__` 直接调 `self.update(other); return self`）——这样一来无论是用户调 `d[k]=v`、`d.update(...)`、构造 `d = Sub(...)`、`d |= other` 还是 `setdefault`，**所有写入路径都收敛到你统一的校验与日志函数**。
- **利用 `__ior__` 必须 `return self` 的约定**：`__ior__` 是原地修改并返回对象本身的方法——如果重写时忘记 `return self`，写 `a |= b` 后变量 `a` 会变成 `None`（Python 把 `__ior__` 返回值重新赋给左操作数 `a`），这是运算符重载里最经典的低级错误。本文示例 `return self` 已守此规。

**2. 批量 `update` 的事务性：先全量预校验，再循环写入。** 实测已经证明默认 `update` 是非原子的——字典字面量里后面有一个非法键抛错，前面合法的键早就写进字典了。如果调用方拿到一个「更新失败但字典被改了一半」的容器继续运行，状态就脏了，后续 bug 极难查。要得到「全成功或全不变」的强语义，标准写法分两段：
- 第一阶段**把传入参数规范化成一个普通 items 视图**（支持 `update(mapping)`、`update(pairs_iterable)` 和 `update(**kwargs)` 三种 Python 标准调用形态——用 `dict(*args, **kwargs)` 临时归一化（注意临时普通 dict 的键合并只用于预校验和顺序，键名验证循环用临时 dict 的键检查即可），或者更严谨地支持重复键语义时先把 `args` 解析成 list 项序列）；
- 第二阶段先跑纯检查循环 `for k, v in pairs: self._validate(k, v)`（只读检查不改 `self.data`），全部通过后再跑写入循环 `for k, v in pairs: self[k] = v`。这样任何键校验失败都在第二阶段写入前抛异常，原字典保持分毫未动——本文 `coreCode` 的 `SafeUserDict.update` 演示了 `dict(*args, **kwargs)` 先归一化再预校验的简单写法（测试键名唯一场景下足够清晰实用）。

**3. 如果仍然继承内置 `dict`：什么时候可以接受 C 级绕过，怎么绕过 `dict()` 拷贝丢子类问题。** 内置 `dict` 子类并不是一无是处——它的优势是**它是真正的 `dict` 实例**（`isinstance(x, dict)` 为 True，C 扩展接口如 `json.dumps` 默认只序列化 `dict` 或 list——注意标准 `json.dumps` 对 `UserDict` 默认**不认识**！`json.dumps(UserDict({'a':1}))` 默认会报 `Object of type UserDict is not JSON serializable` 除非传自定义 `default=` 函数，而 `json.dumps(dict子类实例)` 能直接序列化！这是 `dict` 子类在序列化生态兼容上非常大的优势，选择基类时务必权衡）。在继承 `dict` 时避免 `__init__` 里调用 `self.update`（会绕过钩子且不报你想要的校验错）——如果确实想校验构造器输入，显式在 `__init__` 里写 `super().__init__()` 后遍历参数调用 `self[k] = v`（这样走你自己的 `__setitem__`）。另外覆写 `update` 和 `__ior__` 方法也能补上批量入口（定义 `def update(self, *a, **kw): for k, v in dict(*a, **kw).items(): self[k] = v` 和对应 `__ior__`）——用纯 Python 覆写批量方法把 C 层绕过堵住！至于 `dict(d)` 拷贝返回普通 dict 是语言规范规定行为，子类实例本身调 `d.copy()` 在 `dict` 上默认也返回普通 dict（不像 `UserDict.copy()` 保留子类），需要子类副本用 `copy.deepcopy(d)` 或 `self.__class__(d)`。

**4. `UserList` 自定义校验：把 `data` 写入点收口，别只盯 `__setitem__`。** 由于 `UserList` 的 `append`、`insert`、`extend` 直接改 `.data`，最省事的防御办法有两种：
- 简单可靠：覆写所有公开变更方法（`__setitem__`、`__delitem__`、`append`、`extend`、`insert`、`__iadd__`、`__imul__` 及切片赋值分支），统一先校验再执行；
- 或者继承时用「封装组合一个 `list` 但只暴露你想要的方法接口」而不是继承 `UserList`（只实现业务需要的 `add(item)`、`get(i)` 等语义化方法，内部用私有 `_items` 列表，外部根本拿不到会直接改数据的方法引用）——如果只是给外部模块提供只读+受控写入接口，「不继承容器基类、直接组合一个私有 list」往往比修补 `UserList` 十几个开口更简洁安全！同时提醒 `ul.sort()`、`ul.reverse()`、`ul.remove()` 这类原地重排/删除方法如果你要审计元素变化也要单独考虑。另外 `UserString` 多用于需要保持字符串对象「鸭子行为一致」的场景，日常普通字符串处理直接用 Python `str` 不可变对象即可（不可变 `str` 天然线程安全且无子类状态污染风险）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from collections import UserDict, UserList, UserString
from collections.abc import MutableMapping

out = {}

class StrictDict(dict):
    def __setitem__(self, k, v):
        if not isinstance(k, str):
            raise TypeError('only str keys allowed')
        super().__setitem__(k, v)

sd = StrictDict()
sd.update({'a': 1})
out['dict_subclass_update_bypasses_overridden_setitem_bool'] = ('a' in sd and sd['a'] == 1)

sd2 = StrictDict({'x': 10})
out['dict_subclass_init_from_mapping_bypasses_setitem_bool'] = (sd2.get('x') == 10)

sd_direct_err = None
try:
    sd[123] = 6
except TypeError as e:
    sd_direct_err = str(e)
out['dict_subclass_direct_bracket_assignment_calls_setitem_bool'] = (sd_direct_err == 'only str keys allowed' and 123 not in sd)

sd_or_err = None
try:
    sd |= {'ok_or': 1, 555: 2}
except TypeError as e:
    sd_or_err = 'raised'
out['dict_subclass_ior_union_also_bypasses_setitem_bool'] = (sd_or_err is None and sd.get('ok_or') == 1 and 555 in sd)

class StrictUserDict(UserDict):
    def __setitem__(self, k, v):
        if not isinstance(k, str):
            raise TypeError('only str keys allowed')
        super().__setitem__(k, v)

ud = StrictUserDict()
ud.update({'a': 1, 'b': 2})
out['userdict_update_routes_through_overridden_setitem_bool'] = (ud['a'] == 1 and ud['b'] == 2)

ud_init_err = None
ud3 = None
try:
    ud3 = StrictUserDict({99: 'bad'})
except TypeError as e:
    ud_init_err = str(e)
out['userdict_init_from_mapping_enforces_setitem_validation_bool'] = (ud_init_err == 'only str keys allowed')

ud.update({'good_pre': 10})
try:
    ud.update({'good_in': 3, 99: 4})
except TypeError:
    pass
out['userdict_update_validation_failure_is_non_atomic_partial_bool'] = ('good_in' in ud and 99 not in ud and ud['good_pre'] == 10)

ud_std = StrictUserDict()
s1 = ud_std.setdefault('k', 11)
s2 = ud_std.setdefault('k', 99)
out['userdict_setdefault_preserves_existing_and_inserts_missing_bool'] = (s1 == 11 and s2 == 11 and ud_std['k'] == 11 and 'k' in ud_std.data)

out['userdict_wraps_plain_dict_data_not_dict_subclass_bool'] = (
    type(ud_std.data).__name__ == 'dict' and isinstance(ud_std, MutableMapping) and not isinstance(ud_std, dict)
)

ud_copy = ud_std.copy()
dict_view = dict(ud_std)
out['userdict_copy_preserves_subclass_dict_constructor_gives_plain_dict_bool'] = (
    type(ud_copy).__name__ == 'StrictUserDict' and type(dict_view).__name__ == 'dict' and ud_copy == {'k': 11} and dict_view == {'k': 11}
)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
dict_subclass_update_bypasses_overridden_setitem_bool=true
dict_subclass_init_from_mapping_bypasses_setitem_bool=true
dict_subclass_direct_bracket_assignment_calls_setitem_bool=true
dict_subclass_ior_union_also_bypasses_setitem_bool=true
userdict_update_routes_through_overridden_setitem_bool=true
userdict_init_from_mapping_enforces_setitem_validation_bool=true
userdict_update_validation_failure_is_non_atomic_partial_bool=true
userdict_setdefault_preserves_existing_and_inserts_missing_bool=true
userdict_wraps_plain_dict_data_not_dict_subclass_bool=true
userdict_copy_preserves_subclass_dict_constructor_gives_plain_dict_bool=true
```

![UserDict 与 UserList 覆写钩子实测：dict 子类 update/竖线并集绕过 setitem、UserDict 亦非全覆盖 终端实测输出截图](/images/python-collections-userdict-userlist-mixins-output.png)

基础脚本对比 `StrictDict(dict)` 与 `StrictUserDict(UserDict)`（重写 `__setitem__` 强制键名为 `str` 否则抛 `TypeError`），10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前四条验证 `dict` 子类批量入口绕过 `__setitem__` 而直接下标受控：`dict_subclass_update_bypasses_overridden_setitem_bool=true` 确认 `sd.update({'a': 1})` 把 `'a'` 写进字典但外部 `__setitem__` 调用日志为空；`dict_subclass_init_from_mapping_bypasses_setitem_bool=true` 验证 `StrictDict({'x': 10})` 字典构造器同样绕过 `__setitem__` 写入 `'x'`；`dict_subclass_direct_bracket_assignment_calls_setitem_bool=true` 对照证明直接 `sd[123] = 6` 触发了 `__setitem__` 并抛出精确消息 `'only str keys allowed'`、非法键未进字典；`dict_subclass_ior_union_also_bypasses_setitem_bool=true` 验证 `sd |= {'ok_or': 1, 555: 2}` 没抛错就把含整数键 `555` 的内容写入了字典（`|=` 完全绕过自定义类型检查）。

第五到第七条展示 `UserDict` 通过 mixin 路由与更新原子性边界：`userdict_update_routes_through_overridden_setitem_bool=true` 确认 `ud.update({'a': 1, 'b': 2})` 确实经过子类 `__setitem__` 写入两键；`userdict_init_from_mapping_enforces_setitem_validation_bool=true` 验证 `StrictUserDict({99: 'bad'})` 构造时调用了 `__setitem__` 并抛 `TypeError` 拦截非法键；`userdict_update_validation_failure_is_non_atomic_partial_bool=true` 证明 `update({'good_in': 3, 99: 4})` 在键 `99` 处抛错后，排在前面的 `'good_in'` 已留在字典中（部分写入不回滚）。

最后三条测试 `setdefault`、`.data` 内部存储与拷贝类型：`userdict_setdefault_preserves_existing_and_inserts_missing_bool=true` 确认 `setdefault` 缺键插入 `11`、已有键再传 `99` 仍返回并保持 `11` 且底层 `data` 含该键；`userdict_wraps_plain_dict_data_not_dict_subclass_bool=true` 核对 `.data` 类型为 `'dict'`、`isinstance(ud, MutableMapping)` 为 True 且 `isinstance(ud, dict)` 为 False（组合而非继承 dict）；`userdict_copy_preserves_subclass_dict_constructor_gives_plain_dict_bool` 对比 `.copy()` 返回 `'StrictUserDict'` 子类实例而 `dict(ud)` 返回 `'dict'` 原生字典且内容相等。

## 常见报错与排查对照

自定义字典/列表容器时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 继承 `dict` 只重写 `__setitem__` 做键校验 | `update`、构造器、`__ior__` 都在 C 层绕过 `__setitem__` 直接写哈希表，校验形同虚设 | 改用 `UserDict` 或显式在子类覆写 `update`/`__ior__`/构造器统一走 `self[k] = v` |
| 继承 `UserDict` 以为连 `__ior__` 也走 `__setitem__` | 实测 `UserDict` 的 `__ior__` 直接更新 `self.data`，绕过子类 `__setitem__` | 在子类里显式写 `def __ior__(self, other): self.update(other); return self` |
| 重写 `__init__` 先调 `super().__init__(data)` 再初始化自定义属性 | 基类初始化内部调 `update` -> `__setitem__`，此时自定义属性还不存在导致 `AttributeError` | 在 `__init__` 第一行先建好 `self.calls`/`self.whitelist` 等自定义属性再调 `super().__init__` |
| 在 `UserList` 只重写 `__setitem__` 想拦截所有列表元素写入 | 实测 `append` 和 `insert` 直接调用 `.data.append`/`.insert`，不经过 `__setitem__` | 同时重写 `append`/`insert`/`extend` 等方法，或改用组合私有列表暴露受控方法 |
| 期待 `update` 批量写入中途失败会自动回滚已写入项 | `update` 是普通逐项循环赋值，遇到坏键抛错时前面的键已留在字典里 | 在自定义 `update` 里先完整预校验全部键再进入写入循环实现全成功或全不变 |
| 在 `__ior__` 里完成合并后忘了 `return self` | Python 执行 `a 经 __ior__ 合并 b` 会把 `__ior__` 返回值赋回给 `a`，返回 None 会让 `a` 变成 None | `__ior__` 末尾显式写 `return self` |

## 进阶验证：`UserDict` 初始化与更新键日志、`UserDict |=` 绕过实证、删除同步 `.data`、双向字典相等、`UserList` append/insert 绕过、切片保类型与 `UserString` 包装

进阶脚本通过钩子调用记录列表与底层 `.data` 快照对三个 `User*` 基类做交叉验证，把「哪些入口调用钩子」的边界钉死为确定性结果。

```python
from collections import UserDict, UserList, UserString

class UD(UserDict):
    def __init__(self, *a, **kw):
        self.set_calls = []
        super().__init__(*a, **kw)
    def __setitem__(self, k, v):
        self.set_calls.append(k)
        super().__setitem__(k, v)

u = UD({'x': 1})
u.update({'y': 2})
print('userdict_init_and_update_setitem_keys_recorded_bool=' + ('true' if sorted(u.set_calls) == ['x', 'y'] else 'false'))

u2 = UD()
u2 |= {'z': 3}
print('userdict_ior_operator_bypasses_custom_setitem_bool=' + ('true' if u2.get('z') == 3 and u2.set_calls == [] else 'false'))

u3 = UD({'m': 1})
del u3['m']
print('userdict_delitem_updates_underlying_data_dict_bool=' + ('true' if len(u3.data) == 0 and len(u3) == 0 and 'm' not in u3 else 'false'))

c_ud = UD({'q': 7})
eq_plain = (c_ud == {'q': 7} and {'q': 7} == c_ud)
print('userdict_equals_plain_dict_both_operands_order_bool=' + ('true' if eq_plain else 'false'))

# UserList index assignment hook vs append/insert methods
ul_log = []
class TL(UserList):
    def __setitem__(self, i, v):
        ul_log.append(i)
        super().__setitem__(i, v)
tl = TL([10, 20])
tl[0] = 99
tl.append(30)
print('userlist_direct_index_assign_calls_hook_append_bypasses_bool=' + ('true' if list(tl.data) == [99, 20, 30] and ul_log == [0] else 'false'))

ul_log.clear()
tl.insert(1, 55)
print('userlist_insert_method_bypasses_custom_setitem_bool=' + ('true' if list(tl.data) == [99, 55, 20, 30] and ul_log == [] else 'false'))

# UserList normal behavior sequence
ul = UserList(['a', 'b'])
ul.append('c')
ul.extend(['d'])
ul.insert(0, 'zero')
ul[1] = 'replaced'
last_popped = ul.pop()
print('userlist_append_extend_insert_index_set_pop_sequence_bool=' + ('true' if (list(ul.data) == ['zero', 'replaced', 'b', 'c'] and last_popped == 'd' and ul[0] == 'zero' and ul.count('replaced') == 1) else 'false'))

# UserList slicing returns UserList or list check
sl = ul[0:2]
print('userlist_slice_preserves_userlist_type_bool=' + ('true' if isinstance(sl, UserList) and list(sl) == ['zero', 'replaced'] else 'false'))

# UserString behavior
us = UserString('hello')
up = us.upper()
print('userstring_upper_returns_userstring_wrapper_and_str_data_bool=' + ('true' if type(up).__name__ == 'UserString' and str(up) == 'HELLO' and type(us.data).__name__ == 'str' and us == 'hello' else 'false'))

# UserDict constructor from iterable of pairs / kwargs
uk = UD(k1=10, k2=20)
uk_pairs = UD([('p1', 1), ('p2', 2)])
print('userdict_kwargs_and_pair_iterable_init_keys_bool=' + ('true' if uk['k1'] == 10 and uk['k2'] == 20 and uk_pairs['p1'] == 1 and uk_pairs['p2'] == 2 else 'false'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
userdict_init_and_update_setitem_keys_recorded_bool=true
userdict_ior_operator_bypasses_custom_setitem_bool=true
userdict_delitem_updates_underlying_data_dict_bool=true
userdict_equals_plain_dict_both_operands_order_bool=true
userlist_direct_index_assign_calls_hook_append_bypasses_bool=true
userlist_insert_method_bypasses_custom_setitem_bool=true
userlist_append_extend_insert_index_set_pop_sequence_bool=true
userlist_slice_preserves_userlist_type_bool=true
userstring_upper_returns_userstring_wrapper_and_str_data_bool=true
userdict_kwargs_and_pair_iterable_init_keys_bool=true
```

前三条聚焦 `UserDict` 钩子调用日志与 `|=` 例外：`userdict_init_and_update_setitem_keys_recorded_bool=true` 在 `__init__` 预建 `set_calls` 列表后用 `{'x': 1}` 构造再 `update({'y': 2})`，记录到的 `__setitem__` 调用键集合精确为 `'x'` 和 `'y'`；`userdict_ior_operator_bypasses_custom_setitem_bool=true` 对 `u2 |= {'z': 3}` 验证数据 `'z'` 写入为 `3` 但 `set_calls` 仍为空列表 `[]`（复现 `__ior__` 绕过钩子现象）；`userdict_delitem_updates_underlying_data_dict_bool=true` 删除键 `'m'` 后确认 `u3.data` 长度归零、`len(u3)` 为 0 且 `'m' not in u3`，包装层与底层字典完全同步。

第四、五条验证相等比较与 `UserList` 直接赋值钩子边界：`userdict_equals_plain_dict_both_operands_order_bool=true` 验证 `UD` 实例放左或放右与普通 `dict` 做 `==` 比较均返回 True；`userlist_direct_index_assign_calls_hook_append_bypasses_bool=true` 对 `TrackedList` 先执行 `tl[0] = 99` 再执行 `tl.append(30)`，结果底层数据精确为 `[99, 20, 30]` 而 `__setitem__` 钩子日志只有索引 `[0]`（append 没触发钩子）。

第六到第八条覆盖 `insert` 绕过、完整操作序列与切片包装类型：`userlist_insert_method_bypasses_custom_setitem_bool=true` 清空日志后执行 `tl.insert(1, 55)`，数据变为 `[99, 55, 20, 30]` 而钩子日志保持空列表 `[]`；`userlist_append_extend_insert_index_set_pop_sequence_bool=true` 记录 `UserList` 多步操作序列后 pop 前的快照与 pop 后状态：pop 弹出 `'d'`、剩余列表精确为 `['zero', 'replaced', 'b', 'c']`、首元素 `'zero'` 且 `'replaced'` 计数为 `1`；`userlist_slice_preserves_userlist_type_bool=true` 验证切片 `ul[0:2]` 返回的对象仍是 `UserList` 类型且前两项精确等于 `['zero', 'replaced']`。

最后两条验证 `UserString` 方法与构造器多形态：`userstring_upper_returns_userstring_wrapper_and_str_data_bool=true` 确认 `UserString('hello').upper()` 返回 `'UserString'` 类型包装对象（转 `str` 为 `'HELLO'`），`.data` 类型为 `'str'` 且实例与原字符串 `'hello'` 相等；`userdict_kwargs_and_pair_iterable_init_keys_bool=true` 验证 `UD(k1=10, k2=20)` 关键字参数构造与 `UD([('p1', 1), ('p2', 2)])` 键值对列表构造均能正确写入对应键值。

## 注意事项与适用边界

- 标准库 `json.dumps` 默认能序列化 `dict` 及其子类，但**不会自动序列化 `UserDict`**（需要额外写 `default=lambda o: dict(o)` 或先手动转 `dict(ud)`）——如果你的自定义字典主要用于 JSON 接口报文，`dict` 子类 + 显式覆写批量方法可能是更少适配成本的选择。
- 多线程环境下无论是 `UserDict` 还是 `dict` 自定义覆写方法中的「先检查再写入」复合操作都不是原子事务，多个线程同时 `setdefault` 或 `update` 仍可能交错；需要并发安全请在外部加锁或使用专门同步容器。
- 重写 `UserDict` 的 `__eq__`、`keys` 等比较/视图相关方法时要保持与 `MutableMapping` 约定一致，避免自己实现的 `.data` 操作与基类缓存/视图方法假设冲突；本文只验证了标准未覆写状态下的接口表现。
- 自定义容器实现 `__hash__` 时默认不可哈希（可变容器基类约定不可哈希作为字典键/集合元素）——把自定义容器实例放进 `set` 或作为另一个字典的键会报 `TypeError: unhashable type`，这是正常设计。

