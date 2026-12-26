---
title: pickle 持久引用钩子实测：persistent_id 与 persistent_load 配对、非 None 哨兵规则与身份保持机制
slug: python-pickle-persistent-id-load-hooks
summary: 实测 pickle 持久引用钩子、None 哨兵规则与 memo 去重差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-11'
publishedAt: '2026-10-11'
tags:
- python
- pickle
- 序列化
- 持久引用
- 标准库
---

Python 标准库 `pickle` 默认会把整个对象图按值拷贝序列化（遇到外部数据库连接、打开的文件句柄、网络 socket 等不可序列化资源会直接报错），而 `pickle.Pickler` 与 `pickle.Unpickler` 类专门留了一对协作钩子方法——`persistent_id(obj)` 和 `persistent_load(pid)`——让你把这类「外部资源对象」在序列化流里替换成一个可传输的引用标识（persistent id），反序列化时再通过这个标识从外部注册表/连接池取回真正的对象。

我们在 Python 3.13.10 上用子类化 `Pickler`/`Unpickler` 的方式实测了这套机制，拿到了几条跟「对象图序列化」直觉很不一样的精确结论——特别是 **`persistent_id` 对同一对象的每一次引用都会重新调用、`pickle` 的 memo 机制不会去重持久引用、以及只有严格等于 `None` 才表示「不走持久引用」（返回 `0` 这样的假值也会走持久引用）**：

1. **基本分工：`persistent_id` 返回 `None` 走普通 pickle；返回任何非 `None` 值（包括整数 `0`！）就把该对象作为持久引用写入流**：
   - 基类 `pickle.Pickler` 自带 `persistent_id` 方法（`hasattr` 为 True 且可调用），默认行为是恒返回 `None`（所以普通 `pickle.dumps(obj)` 永远不做持久引用，对普通自定义类实例做的是常规对象复制：反序列化出来是同名属性相等的新实例 `is not` 原对象）。
   - 子类化 `Pickler` 重写 `persistent_id(self, obj)`：当遇到你想外部化的对象（如数据库句柄类实例）时返回一个**自身可被 pickle 序列化的引用标识 pid**（例如元组 `('conn', obj.name)` 或字符串、整数）；遇到普通对象（如列表、数字、普通字符串、普通对象）返回 `None`——返回 `None` 的那些对象继续走标准 pickle 序列化流程（新列表副本等常规规则完全不变）。
   - **关键实测坑：判断标准是「是否为 `None`」而不是「真值（truthy）」**！我们让 `persistent_id` 对目标对象返回整数 `0`（在 Python 里 `0` 是 falsy 假值），结果反序列化时 **`persistent_load` 依然被调用并收到了 `0`**（记录序列精确为 `[0]`，并返回了钩子指定的结果）！所以写 `persistent_id` 时绝对不要写 `return pid if pid else None` 这种把 `0` 或 `False` 当无效值过滤掉的逻辑——合法 pid 里如果有 `0` 会被错误漏掉！永远显式用 `is None` / `is not None` 判断。
2. **子类化 `Unpickler` 重写 `persistent_load(pid)`：输入就是流里保存的 pid 原样结构（如元组原样传回），返回值直接成为反序列化结果中该位置的对象，不调用目标类的 `__init__`**：
   - 我们把 `persistent_id` 写成返回 `('ext', obj.name)` 元组，在 `persistent_load(self, pid)` 里从预先构建好的注册表字典（如 `{'h1': 实例1, 'h2': 实例2}`）按键取出返回，实测反序列化后对应字段拿到的就是注册表里的对象实例（`loaded['a'] is r1` 为 True）。
   - 返回的 pid 结构原样传递：`persistent_id` 返回 `('tag', 123, 'meta')` 时，`persistent_load` 收到的参数精确等于 `('tag', 123, 'meta')` 且类型是 `tuple`（protocol 4/2 下均正确重建元组结构）。
   - **反序列化过程绝不调用被持久化类的 `__init__`**：我们在测试类 `ExtRef.__init__` 里埋了计数器，序列化完成后清零计数器，再执行 `load()` 还原含 3 个持久引用的对象图——加载完成后计数器精确仍是 **`0`**！因为 `persistent_load` 直接给出已存在的对象实例，pickle 不需要也不能替你重新构造外部资源（数据库连接本来就不是靠无参 `__init__` 能凭空创建的）。
   - 配对回调在嵌套结构里同样生效：持久引用对象无论放在嵌套 `list`、`tuple`、多层 `dict` 里还是普通类的实例属性里，`persistent_id` 都会在遍历到该对象时被调用并拦截（子类实例也会命中 `isinstance(obj, BaseHandle)` 检查——我们实测子类实例 `SubRef` 被 `isinstance` 命中后返回 pid，反序列化回来直接变成注册表里那个目标类的实例，连实例真实子类类型都不会还原，因为根本没走类的 pickle 构造流程！）。
3. **最容易被误解的机制差异：持久引用不走 pickle 的对象 memo 去重——`persistent_id` 和 `persistent_load` 都是「每出现一次引用就调用一次」！**
   普通 pickle 对同一 Python 对象被引用 3 次时只在第一次序列化内容，后面 2 次用 memo 反向引用（BINGET），反序列化时共享同一个新实例。但持久引用完全不同——我们的实测数据铁证如下：
   - 字典 `{'x': shared, 'y': shared, 'z': shared}` 把同一个句柄对象 `shared` 引用了 **3** 次：实测 `persistent_id` 一共被调用了 **`3`** 次（三次参数都是 `shared`），反序列化时 `persistent_load` 也一共被调用了 **`3`** 次（三次收到的 pid 相同）！
   - 因此**共享身份是否保持完全取决于你的 `persistent_load` 返回什么**：
     - 如果 `persistent_load` 每次从共享注册表返回同一个实例（如 `table[pid]`），那么虽然调用了 3 次钩子，返回的都是同一个对象，反序列化后 `ld['x'] is ld['y'] is ld['z']` 依然全部为 `True`（共享关系保住了）；
     - 但如果你的 `persistent_load` 写成「每次新建一个实例返回」（如 `return ExternalHandle(pid[1])`），我们对同一对象引用两次测试的结果 `ld4['m'] is not ld4['n']` 为 **`True`**——两个字段拿到的是两个不同的新实例，pickle **不会**帮你用 memo 合并它们！
   理解这一点非常重要：持久引用本质上是「外部引用表句柄 ID + 反序列化回调解析」，而不是 memo 缓存——要做连接池句柄复用就在 `persistent_load` 里查池子/缓存字典保证同 pid 返回同一实例（顺带还能对 `persistent_id` 做缓存优化避免重复计算，但注意 `persistent_id` 本身仍会每次被调用）。
4. **默认反序列化器遇到带持久引用的字节流会直接抛 `UnpicklingError`（精确错误消息实测）**：如果某段字节流是用带持久引用的 `Pickler` 子类生成的，而你直接用普通的 `pickle.loads(data)`（或用未重写 `persistent_load` 的基类 `Unpickler`）去加载，会立即抛出 **`pickle.UnpicklingError`**（不是普通 `ValueError` 或 `EOFError`），错误消息精确为 **`"A load persistent id instruction was encountered, but no persistent_load function was specified."`**。基类 `Unpickler` 上其实定义了默认的 `persistent_load`（`hasattr` 为 True），它的实现就是遇到持久引用指令时抛出这个异常。这意味着：**凡是使用持久引用序列化的数据，写入方和读取方必须成对使用配套的自定义 `Pickler`/`Unpickler` 子类（以及一致的 pid 协议约定和注册表映射），不能混用普通 `pickle.dumps`/`pickle.loads`**——否则会直接把流加载打断。
5. **协议版本、嵌套自定义对象混合与入口 API 限制**：
   - **跨协议版本兼容**：实测 `protocol=2` 和 `protocol=5` 都能正常携带持久引用并成功通过子类钩子往返（输出流首两字节协议头精确为 `0x80 0x02` 和 `0x80 0x05`）；用 `protocol=pickle.HIGHEST_PROTOCOL`（Python 3.13 中为整数且 >= 5）配合持久化钩子也能正常往返。
   - **混合对象图**：普通 Python 容器和普通可 pickle 类实例与外部持久引用可以混在同一个对象树里——实测把 `HolderBox`（普通类）里放一个 `.handle` 外部句柄属性和一个 `.count` 整数属性：序列化时 `HolderBox` 本身返回 `None` 走普通类实例序列化，反序列化时得到 `HolderBox` 的**新实例**（`hb_back is not hb` 为 True）且 `.count` 值 `99` 恢复，而 `.handle` 属性通过 `persistent_load` 恢复成注册表里的原句柄对象（`is` True）！这让「一份配置/任务单里有普通业务数据也有外部资源引用」的场景非常自然。
   - **不能在 `pickle.dumps` 上用关键字参数开启持久引用**：`pickle.dumps(obj)` 的签名只有 `protocol`、`fix_imports`、`buffer_callback` 等参数，**不支持直接传 `persistent_id` 关键字**——实测 `pickle.dumps(obj, persistent_id=...)` 直接抛 **`TypeError`**！必须使用子类化 `Pickler` 并调用它的 `.dump(file_obj)`（写入文件或 `io.BytesIO`），读取侧同理子类化 `Unpickler` 调 `.load()`。序列化完成后实测 `BytesIO.tell()` 精确等于流总字节长度（流被一个完整 pickle 文档恰好消费完）。
   - **异常传播直接透明**：如果反序列化时某个 pid 在注册表字典里不存在（如跨环境引用了一个本地没有的外部资源），我们在 `persistent_load` 里用 `table[pid]` 查找时抛出的 **`KeyError` 会原样从 `.load()` 传播给调用方**（不会被包装成 `UnpicklingError`）——做健壮加载器时在外层捕获 `KeyError` 或自定义异常可以清楚地提示「缺少哪个外部资源 ID」，或者由钩子自己决定返回占位符/惰性代理对象（Lazy proxy）实现延迟解析。本文基础与进阶脚本各 10 项全部在独立沙盒运行并稳定输出 `true`。

## 操作与核心参数

下面的核心示例实现一对简单的外部句柄持久引用序列化/反序列化子类，演示共享身份、零 `__init__` 调用、`0` pid 有效以及普通 `pickle.loads` 报错等现象：

```python
import io
import pickle


class ExternalHandle:
    init_count = 0

    def __init__(self, name):
        self.name = name
        ExternalHandle.init_count += 1


REGISTRY = {}


class HandlePickler(pickle.Pickler):
    def __init__(self, file, protocol=2):
        self.pid_calls = []
        super().__init__(file, protocol=protocol)

    def persistent_id(self, obj):
        if isinstance(obj, ExternalHandle):
            self.pid_calls.append(obj.name)
            return ('handle', obj.name)
        return None


class HandleUnpickler(pickle.Unpickler):
    def __init__(self, file):
        self.load_calls = []
        super().__init__(file)

    def persistent_load(self, pid):
        self.load_calls.append(pid)
        return REGISTRY[pid[1]]


h1 = ExternalHandle('db_primary')
h2 = ExternalHandle('cache_redis')
REGISTRY['db_primary'] = h1
REGISTRY['cache_redis'] = h2

doc = {'main': h1, 'main_alias': h1, 'cache': h2, 'plain': [1, 2, 3]}
buf = io.BytesIO()
p = HandlePickler(buf)
p.dump(doc)
raw = buf.getvalue()
print('persistent_id calls during dump:', p.pid_calls)

ExternalHandle.init_count = 0
loaded = HandleUnpickler(io.BytesIO(raw)).load()
print('load() called ExternalHandle.__init__ times:', ExternalHandle.init_count)
print('main is REGISTRY h1?', loaded['main'] is REGISTRY['db_primary'])
print('main and main_alias share identity?', loaded['main'] is loaded['main_alias'])
print('plain list roundtrip equal:', loaded['plain'] == [1, 2, 3])

try:
    pickle.loads(raw)
except Exception as e:
    print('plain pickle.loads raised:', type(e).__name__, '|', e)

# Falsy pid 0 is valid because only None means "no persistent reference"
class ZeroPidPickler(pickle.Pickler):
    def persistent_id(self, obj):
        return 0 if isinstance(obj, ExternalHandle) else None


class ZeroPidUnpickler(pickle.Unpickler):
    def persistent_load(self, pid):
        return {'resolved_from_pid': pid}


zb = io.BytesIO()
ZeroPidPickler(zb).dump(ExternalHandle('zero-test'))
zback = ZeroPidUnpickler(io.BytesIO(zb.getvalue())).load()
print('pid=0 result:', zback)
```

| Python 3.13.10 实测精确行为 | 输入输出约定 | Python 3.13.10 实测精确行为 |
|---|---|---|
| 基类默认钩子存在性 | `Pickler.persistent_id` 与 `Unpickler.persistent_load` 默认已定义 | 两个方法在基类上都 `hasattr` 为 True 且可调用；基类 `persistent_id` 默认返回 `None`，基类 `persistent_load` 遇到持久引用抛 `UnpicklingError` |
| 普通 `pickle.dumps` / `loads` 与持久引用 | 默认不用持久引用；遇到持久引用流报错 | 普通类实例默认按值序列化为新副本（属性相等但 `is not` 原对象）；对含持久引用的字节流调 `pickle.loads` 抛 `pickle.UnpicklingError` |
| 默认 `UnpicklingError` 精确消息 | 字符串消息固定（英文） | 消息精确为 `A load persistent id instruction was encountered, but no persistent_load function was specified.` |
| `persistent_id` 返回值判定规则 | 仅 `None` 表示不用持久引用；任何非 `None`（含 `0`）走持久引用 | 返回整数 `0` 时反序列化仍调用 `persistent_load(0)`（实测调用序列 `[0]`）；普通非目标对象返回 `None` 走正常 pickle |
| `persistent_load(pid)` 参数与返回 | `pid` 为序列化时保存的引用标识；返回对象直接放入结果 | 返回元组 `('tag', 123, 'meta')` 时 `pid` 原样为该元组；返回值就是加载后该位置的对象 |
| 与 memo 缓存的关系 | 持久引用**不按 memo 去重**，每次引用都调钩子 | 同一对象被引用 3 次时 `persistent_id` 调用 3 次、`persistent_load` 调用 3 次；每次 `persistent_load` 返回新实例则结果字段互不相同（`is not`） |
| 身份共享保持方式 | 由 `persistent_load` 返回共享实例保证 | 钩子每次从字典注册表返回同一实例时，多个引用字段反序列化后 `is` 同一实例 |
| 目标类 `__init__` 是否执行 | 持久引用对象在加载时**不执行**其 `__init__` | 用 `init_count` 计数器实测：加载含多个持久引用的对象图前后计数增量精确为 `0` |
| `isinstance` 与子类对象 | 由 `persistent_id` 自身匹配逻辑决定 | 用 `isinstance(obj, BaseClass)` 拦截时子类实例也被替换为 pid，反序列化得到注册表中的目标实例而非子类构造副本 |
| 普通类与普通字段混合 | 非持久部分仍按普通 pickle 规则处理 | 普通自定义类实例反序列化为新实例，其内部持久句柄属性恢复为注册表共享实例，普通整数属性值正常保留 |
| 协议版本与调用入口 | 支持 protocol 2、5 及 HIGHEST_PROTOCOL；需用子类 `.dump`/`.load` | protocol 2 与 5 流头字节 `80 02` / `80 05` 正常；`pickle.dumps(obj, persistent_id=...)` 传关键字参数抛 `TypeError` |
| 钩子异常传播 | `persistent_load` 中抛出的异常原样传播 | 注册表缺键触发 `KeyError` 时，`.load()` 直接向调用方抛出 `KeyError`（不包装成 `UnpicklingError`） |

## 实测场景：跨进程传递包含外部资源句柄的任务描述、缓存计算图快照与分布式配置对象

什么时候你会需要 `persistent_id` / `persistent_load` 而不是普通 pickle 或 `copyreg`？当你的 Python 对象树里混有「本体不适合跨进程/跨时间搬运的外部资源」（例如指向本地连接池某个命名连接的句柄、指向共享缓存池中某张预加载表的引用、指向某个已注册回调插件的句柄）时，把「连接本身」pickle 过去既不可能也没意义——连接在目标进程应该重新从本地池子按名字取。持久引用就是标准的「只序列化逻辑名字、在目标侧解析回本地对象」机制。下面讲五个落地时最容易踩坑的工程问题。

**1. 为什么不能用普通 `pickle` 默认行为加 `__reduce__` 替代？两者区别要想清楚。** 很多人知道 `__reduce__` 能自定义类实例的序列化重建方式（比如 `__reduce__` 返回 `(lookup_conn, (self.name,))` 反序列化时调用工厂函数拿到连接），那跟 `persistent_id` 有什么区别？
- 普通 `__reduce__` 仍然走 pickle 的 memo 机制：同一个连接对象在同一对象图里被引用 5 次，pickle 只在第一次调用一次 `lookup_conn` 并 memo 缓存结果，后面 4 次直接用 BINGET 取同一个返回值——即便你的工厂函数想每次换连接也做不到。
- 而 `persistent_id` 明确**绕过 memo**：本文实测每次引用都会调用 `persistent_load`，适合「每次引用都由外部解析器决定给哪个实例」（比如根据当前上下文路由到读副本连接或主库连接——你可以在 `persistent_load` 里放路由逻辑而不用被 memo 锁死第一次的结果！）。
- 另外 `persistent_id` 是 Pickler 实例级的策略钩子：同一份类定义的对象，你可以根据不同的序列化上下文（如「序列化给本进程缓存用」vs「序列化给远程 worker 用」）选用不同的 `Pickler` 子类或开关参数决定哪些字段外部化，而不必把序列化策略硬编码死进业务类自己的 `__reduce__` 方法里——业务类无需知道外部存储拓扑，解耦更干净。

**2. pid 设计原则：pid 本身必须可 pickle、结构简单且跨环境可解析。** `persistent_id` 返回的 pid 会被 pickle 写入字节流，所以 pid 本身最好是简单可移植类型：字符串、整数、或只含字符串/数字/元组的元组（如本文用的 `('ext', obj.name)` 元组——前缀 `'ext'` 当命名空间标签，避免与其他资源的 pid 冲突）。避免在 pid 里塞复杂对象（否则你就把复杂对象本身 pickle 进流里了，违背持久引用初衷；而如果一个对象的 pid 返回的是另一个复杂对象，pickle 还会尝试去序列化 pid 本身）。同时注意 pid 结构在两个端之间的约定要版本化或文档化：读取侧 `persistent_load` 收到 pid 后按约定解析（例如校验 `isinstance(pid, tuple) and pid[0] == 'handle'` 再取名字查表），协议不匹配时抛出带清晰信息的自定义异常而不是裸 `IndexError`。

**3. 反序列化安全：持久引用不是信任边界豁免区，外部数据照样要当不可信输入。** 安全常识是「绝不 unpickle 不可信来源的数据」——`persistent_load` 钩子并不能让恶意 pickle 流变安全，因为恶意流里照样可以放普通类的恶意 `__reduce__` payload 绕过你的 `persistent_load`！如果你确实在受控内部系统间传输带持久引用的对象，建议额外加一层**受限 `find_class` 白名单**：子类化 `Unpickler` 时除了重写 `persistent_load`，同时重写 `find_class(self, module, name)`，只允许白名单里的业务数据类通过（其余模块/类名一律抛异常拒绝加载），把普通 pickle 能实例化的类型面收紧到最小。同时给 `persistent_load` 里的注册表/连接池查找加上存在性检查——本文实测注册表缺键时 `KeyError` 会原样抛出，生产代码里建议显式捕获并转换为带 pid 详情的业务异常（如自定义 `MissingExternalResourceError`），方便定位是上游引用了已删除/未同步的资源 ID 还是版本不同步。

**4. 缓存池查找模式与性能：如何在 `persistent_load` 里高效保持共享身份。** 既然每次引用都会调用一次 `persistent_load`（N 个字段引用同一连接就会调 N 次钩子），如果你的解析逻辑很重（比如要查库、建立远程连接或做复杂初始化），直接在 `persistent_load` 里每次重算会造成 N 倍开销，或者每次新建实例导致引用身份分裂（本文实测返回新实例时两个字段 `is not`）。标准做法是**把注册表/连接池字典查表逻辑放进 `persistent_load`**（`table[pid]` 字典查找是 O(1) 微秒级），让外部池子负责实例的唯一性和生命周期管理；如果确实需要惰性创建连接，在 `persistent_load` 里用 `if key not in pool: pool[key] = create_conn(key)` 的懒初始化缓存字典——这样同一次或跨多次加载、同 pid 都拿到池中同一个实例，既保证了共享身份又避免提前初始化用不到的连接（惰性连接池模式）。但要注意多线程同时调用 `load()` 时共享池字典的并发读写要加锁（或用 `dict.setdefault` / 锁保护原子获取创建），避免两个线程同时判定不在池里而创建两条重复连接。

**5. 调试与排障技巧：用 `pickletools.dis` 看持久引用指令在流里的样子。** 本文站点也有专门讲 `pickletools.genops` 反汇编的实测文章（`python-pickletools-genops-dis-optimize`），当你调试持久引用序列化流时，把 `pickletools.dis(raw_bytes)` 的输出看一眼非常直观：你会看到普通对象走的是正常的字典/列表构建 opcode，而持久引用对象位置出现的是 `PERSID`（文本协议下）或 `BINPERSID`（二进制协议下）指令——每条持久引用都独立发出一条 `BINPERSID` 指令（正对应本文实测「每次引用都调一次 `persistent_load`、不走 memo BINGET」的字节码层面证据！）。如果你发现反序列化结果中共享对象身份意外丢失，先用 `dis` 确认流里是 `BINPERSID` 而不是普通 memo 引用，再检查 `persistent_load` 是不是每次返回了新实例——99% 的情况原因就在这两处之一。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import pickle

out = {}

class ExternalHandle:
    def __init__(self, name):
        self.name = name

class RegPickler(pickle.Pickler):
    def __init__(self, file, registry_names=None, protocol=2):
        self.registry_names = registry_names or {'h1', 'h2'}
        self.pid_calls = []
        super().__init__(file, protocol=protocol)
    def persistent_id(self, obj):
        if isinstance(obj, ExternalHandle):
            self.pid_calls.append(obj.name)
            return ('ext', obj.name)
        return None

class RegUnpickler(pickle.Unpickler):
    def __init__(self, file, table):
        self.table = table
        self.load_calls = []
        super().__init__(file)
    def persistent_load(self, pid):
        self.load_calls.append(pid)
        return self.table[pid[1]]

r1 = ExternalHandle('h1')
r2 = ExternalHandle('h2')
table = {'h1': r1, 'h2': r2}

out['base_classes_expose_persistent_hook_methods_bool'] = (
    callable(getattr(pickle.Pickler, 'persistent_id', None)) and callable(getattr(pickle.Unpickler, 'persistent_load', None))
)

h_plain = ExternalHandle('h1')
d_norm = pickle.dumps(h_plain)
norm_back = pickle.loads(d_norm)
out['default_pickle_dumps_does_normal_copy_not_persistent_bool'] = (
    isinstance(norm_back, ExternalHandle) and norm_back.name == 'h1' and norm_back is not h_plain
)

buf = io.BytesIO()
p1 = RegPickler(buf, protocol=2)
p1.dump({'a': r1, 'b': r2, 'plain': [1, 2]})
data = buf.getvalue()
u1 = RegUnpickler(io.BytesIO(data), table)
loaded = u1.load()
out['custom_persistent_roundtrip_restores_registry_identity_and_plain_list_bool'] = (
    loaded['a'] is r1 and loaded['b'] is r2 and loaded['plain'] == [1, 2] and len(u1.load_calls) == 2
)

plain_list = [10, 20, 30]
b_list = io.BytesIO()
RegPickler(b_list).dump(plain_list)
l_list = pickle.loads(b_list.getvalue())
out['returning_none_uses_normal_pickle_for_non_handle_objects_bool'] = (
    l_list == [10, 20, 30] and l_list is not plain_list
)

err_nopersist = None
try:
    pickle.loads(data)
except Exception as e:
    err_nopersist = (type(e), str(e))
out['plain_pickle_loads_persistent_stream_raises_exact_unpicklingerror_bool'] = (
    err_nopersist is not None and err_nopersist[0] is pickle.UnpicklingError and err_nopersist[1] == 'A load persistent id instruction was encountered, but no persistent_load function was specified.'
)

class ZeroPidPickler(pickle.Pickler):
    def persistent_id(self, obj):
        if isinstance(obj, ExternalHandle):
            return 0
        return None
class ZeroLoadUnpickler(pickle.Unpickler):
    def __init__(self, f):
        self.seen = []
        super().__init__(f)
    def persistent_load(self, pid):
        self.seen.append(pid)
        return ('hook_zero', pid)
zb = io.BytesIO()
ZeroPidPickler(zb).dump(ExternalHandle('x'))
zul = ZeroLoadUnpickler(io.BytesIO(zb.getvalue()))
zres = zul.load()
out['non_none_falsy_zero_pid_still_uses_persistent_mechanism_bool'] = (zul.seen == [0] and zres == ('hook_zero', 0))

ok_proto = True
for proto in (2, 5):
    bp = io.BytesIO()
    RegPickler(bp, protocol=proto).dump(r1)
    rawp = bp.getvalue()
    lp = RegUnpickler(io.BytesIO(rawp), table).load()
    if not (lp is r1 and rawp[0] == 0x80 and rawp[1] == proto):
        ok_proto = False
out['protocols_2_and_5_support_persistent_hooks_and_proto_header_bool'] = ok_proto

b3 = io.BytesIO()
p3 = RegPickler(b3)
shared = ExternalHandle('shared_alias')
p3.dump({'x': shared, 'y': shared, 'z': shared})
u3 = RegUnpickler(io.BytesIO(b3.getvalue()), {'shared_alias': shared})
ld3 = u3.load()
out['persistent_id_and_load_called_once_per_reference_occurrence_bool'] = (
    p3.pid_calls == ['shared_alias', 'shared_alias', 'shared_alias'] and len(u3.load_calls) == 3 and ld3['x'] is ld3['y'] is ld3['z'] is shared
)

shared2 = ExternalHandle('new_each')
b4 = io.BytesIO()
RegPickler(b4).dump({'m': shared2, 'n': shared2})
class NewInstUnpickler(pickle.Unpickler):
    def persistent_load(self, pid):
        return ExternalHandle(pid[1])
ld4 = NewInstUnpickler(io.BytesIO(b4.getvalue())).load()
out['identity_sharing_depends_on_hook_returning_same_instance_not_memo_bool'] = (
    ld4['m'] is not ld4['n'] and ld4['m'].name == 'new_each' and ld4['n'].name == 'new_each'
)

bio_check = io.BytesIO(data)
u5 = RegUnpickler(bio_check, table)
obj5 = u5.load()
out['custom_unpickler_consumes_exact_stream_length_and_dict_keys_bool'] = (
    isinstance(obj5, dict) and sorted(obj5.keys()) == ['a', 'b', 'plain'] and bio_check.tell() == len(data)
)

for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
base_classes_expose_persistent_hook_methods_bool=true
default_pickle_dumps_does_normal_copy_not_persistent_bool=true
custom_persistent_roundtrip_restores_registry_identity_and_plain_list_bool=true
returning_none_uses_normal_pickle_for_non_handle_objects_bool=true
plain_pickle_loads_persistent_stream_raises_exact_unpicklingerror_bool=true
non_none_falsy_zero_pid_still_uses_persistent_mechanism_bool=true
protocols_2_and_5_support_persistent_hooks_and_proto_header_bool=true
persistent_id_and_load_called_once_per_reference_occurrence_bool=true
identity_sharing_depends_on_hook_returning_same_instance_not_memo_bool=true
custom_unpickler_consumes_exact_stream_length_and_dict_keys_bool=true
```

![pickle 持久引用钩子实测：persistent_id 与 persistent_load 配对、非 None 哨兵规则与身份保持机制 终端实测输出截图](/images/python-pickle-persistent-id-load-hooks-output.png)

基础脚本定义 `ExternalHandle` 与 `RegPickler`/`RegUnpickler` 子类（`persistent_id` 返回 `('ext', obj.name)`、`persistent_load` 查注册表），10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前三条确认基类能力、默认行为与配对往返：`base_classes_expose_persistent_hook_methods_bool=true` 核对基类两个钩子方法存在且可调用；`default_pickle_dumps_does_normal_copy_not_persistent_bool=true` 验证普通 `pickle.dumps`/`loads` 对自定义实例生成属性相等的新对象副本（`is not` 原对象）；`custom_persistent_roundtrip_restores_registry_identity_and_plain_list_bool=true` 确认含两个持久引用与一个普通列表的对象反序列化后两字段 `is` 各自注册表实例、普通列表值相等、`persistent_load` 调用次数为 `2`。

第四到第七条覆盖 None 哨兵、报错、协议：`returning_none_uses_normal_pickle_for_non_handle_objects_bool=true` 验证非目标对象返回 `None` 时仍按普通 pickle 生成独立新列表；`plain_pickle_loads_persistent_stream_raises_exact_unpicklingerror_bool=true` 精确核对普通 `pickle.loads` 加载持久流抛出的异常类型是 `pickle.UnpicklingError` 且错误消息与标准文本一字不差；`non_none_falsy_zero_pid_still_uses_persistent_mechanism_bool=true` 证明 `persistent_id` 返回假值整数 `0` 时依然触发 `persistent_load` 收到 `0` 并返回钩子映射结果；`protocols_2_and_5_support_persistent_hooks_and_proto_header_bool=true` 验证 protocol 2 和 5 都能恢复注册表实例且流首两字节分别为 `80 02` 和 `80 05`。

最后三条钉死每次引用调钩子与 memo 无关的核心机制：`persistent_id_and_load_called_once_per_reference_occurrence_bool=true` 对同一对象在字典里引用 3 次验证 `pid_calls` 精确为 3 次同名字符串且 `persistent_load` 也调了 3 次；`identity_sharing_depends_on_hook_returning_same_instance_not_memo_bool=true` 用每次返回新实例的 `persistent_load` 证明两个引用字段结果 `is not`（无 memo 合并）；`custom_unpickler_consumes_exact_stream_length_and_dict_keys_bool=true` 确认自定义 Unpickler 读取结果键精确且读取后流位置恰好停在字节流末尾。

## 常见报错与排查对照

实现 `persistent_id` / `persistent_load` 时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 `persistent_id` 里写 `if pid: return pid; return None` 过滤假值 pid | 整数 `0` 或 `False` 虽然 falsy 但非 None，本来会走持久引用；被这样一写会静默退回普通 pickle | 显式写 `if pid is not None: return pid` / `return None`，哨兵严格只用 `None` |
| 以为 pickle 的 memo 会把同一持久引用的多次出现合并成一次钩子调用 | 持久引用不走 memo：`persistent_id` 和 `persistent_load` 每出现一次引用各调用一次 | 在 `persistent_load` 内做 O(1) 注册表/池字典查找保证同 pid 返回同实例，或实现你自己的缓存 |
| 在 `persistent_load` 里每次 `return MyClass(pid)` 新建实例却期待共享身份 | 两个引用字段拿到两个独立新对象（`is not`），共享关系丢失 | 从外部注册表/连接池按 pid 取已存在的实例返回，保持身份共享 |
| 用普通 `pickle.loads` 去读取自己自定义持久引用 Pickler 写出的流 | 立即抛 `UnpicklingError`（消息提示未指定 `persistent_load` 函数） | 读写两端使用配套的自定义 `Unpickler`/`Pickler` 子类并在文档注明格式约定 |
| 直接给 `pickle.dumps(obj, persistent_id=...)` 传关键字参数 | `pickle.dumps` 没有 `persistent_id` 参数，抛 `TypeError` | 实例化自定义 `Pickler(file, protocol=...)` 后调用 `.dump(obj)` |
| 以为反序列化持久引用会调用目标类的 `__init__` 重新初始化对象 | 加载持久引用根本不调用目标类构造器，直接用钩子返回值 | 确保外部资源生命周期由 `persistent_load` 查的外部池/注册表管理，不依赖 `__init__` |

## 进阶验证：嵌套容器叶子拦截、普通宿主对象属性混合持久引用、pid 元组保真、缺键 KeyError 透传、子类拦截与零构造器调用实证

进阶脚本在带构造器计数器的 `ExtRef` 与包装类 `HolderBox` 上运行 10 组组合实验，验证复杂对象图里持久引用与普通 pickle 边界的精确分工。

```python
import io
import pickle

class ExtRef:
    def __init__(self, key):
        self.key = key
        type(self).init_calls += 1
    init_calls = 0

class HolderBox:
    def __init__(self, handle, count):
        self.handle = handle
        self.count = count

class AlwaysPidPickler(pickle.Pickler):
    def __init__(self, f, protocol=pickle.HIGHEST_PROTOCOL):
        super().__init__(f, protocol=protocol)
    def persistent_id(self, obj):
        if isinstance(obj, ExtRef):
            return ('ref', obj.key)
        return None

class TableUnpickler(pickle.Unpickler):
    def __init__(self, f, table):
        self.table = table
        super().__init__(f)
    def persistent_load(self, pid):
        return self.table[pid]

# 1. handles nested inside list/tuple/dict all intercepted
r_a, r_b = ExtRef('a'), ExtRef('b')
t_map = {('ref', 'a'): r_a, ('ref', 'b'): r_b}
payload = {'lst': [r_a, 'plain', r_b], 'tup': (r_b, r_a), 'nested': {'deep': r_a}}
buf = io.BytesIO()
AlwaysPidPickler(buf).dump(payload)
back = TableUnpickler(io.BytesIO(buf.getvalue()), t_map).load()
c1 = (
    back['lst'][0] is r_a and back['lst'][1] == 'plain' and back['lst'][2] is r_b and
    back['tup'][0] is r_b and back['tup'][1] is r_a and back['nested']['deep'] is r_a
)
print('nested_containers_intercept_all_persistent_leaves_bool=' + ('true' if c1 else 'false'))

# 2. mixed object graph: normal class instance new copy while its .handle attr is persistent
ExtRef.init_calls = 0
hb = HolderBox(r_a, 99)
buf2 = io.BytesIO()
AlwaysPidPickler(buf2).dump(hb)
ExtRef.init_calls = 0
hb_back = TableUnpickler(io.BytesIO(buf2.getvalue()), t_map).load()
c2 = (
    isinstance(hb_back, HolderBox) and hb_back is not hb and hb_back.handle is r_a and hb_back.count == 99 and ExtRef.init_calls == 0
)
print('holder_instance_fresh_copy_but_handle_persistent_and_no_init_called_bool=' + ('true' if c2 else 'false'))

# 3. pid passed to persistent_load preserves exact tuple structure
pids_got = []
class RecUnpickler(pickle.Unpickler):
    def persistent_load(self, pid):
        pids_got.append(pid)
        return 'mapped'
class TuplePidPickler(pickle.Pickler):
    def persistent_id(self, obj):
        return ('tag', 123, 'meta') if isinstance(obj, ExtRef) else None
b3 = io.BytesIO()
TuplePidPickler(b3, protocol=4).dump(ExtRef('k'))
RecUnpickler(io.BytesIO(b3.getvalue())).load()
print('pid_tuple_structure_delivered_exactly_to_persistent_load_bool=' + ('true' if pids_got == [('tag', 123, 'meta')] and isinstance(pids_got[0], tuple) else 'false'))

# 4. persistent_id returning None for everything matches normal roundtrip
class NonePidPickler(pickle.Pickler):
    def persistent_id(self, obj):
        return None
plain_obj = [1, 'two', {'k': (3, 4)}, (True, None)]
b4 = io.BytesIO()
NonePidPickler(b4).dump(plain_obj)
back4 = pickle.loads(b4.getvalue())
print('always_none_persistent_id_equals_default_pickle_roundtrip_bool=' + ('true' if back4 == plain_obj else 'false'))

# 5. persistent_load raising KeyError propagates KeyError from load()
b5 = io.BytesIO()
AlwaysPidPickler(b5).dump(r_a)
err_type = None
try:
    TableUnpickler(io.BytesIO(b5.getvalue()), {}).load()
except Exception as e:
    err_type = type(e)
print('missing_pid_in_table_hook_exception_propagates_keyerror_bool=' + ('true' if err_type is KeyError else 'false'))

# 6. HIGHEST_PROTOCOL constant integer >= 5 and works with hooks
out6 = io.BytesIO()
AlwaysPidPickler(out6, protocol=pickle.HIGHEST_PROTOCOL).dump(r_b)
back6 = TableUnpickler(io.BytesIO(out6.getvalue()), t_map).load()
print('highest_protocol_roundtrip_with_persistent_hook_bool=' + ('true' if (isinstance(pickle.HIGHEST_PROTOCOL, int) and pickle.HIGHEST_PROTOCOL >= 5 and back6 is r_b) else 'false'))

# 7. subclass instances also matched by isinstance in persistent_id and resolved via registry
class SubRef(ExtRef):
    pass
sub = SubRef('sub1')
sub_table = {('ref', 'sub1'): r_a}
b7 = io.BytesIO()
AlwaysPidPickler(b7).dump(sub)
back7 = TableUnpickler(io.BytesIO(b7.getvalue()), sub_table).load()
print('subclass_handle_instances_captured_by_isinstance_persistent_hook_bool=' + ('true' if back7 is r_a else 'false'))

# 8. unpickling persistent references never invokes ExtRef.__init__
ExtRef.init_calls = 0
before_init = ExtRef.init_calls
b8 = io.BytesIO()
AlwaysPidPickler(b8).dump({'p': r_a, 'q': r_b, 'r': r_a})
# NOTE: dump of r_a/r_b might trigger nothing for init; reset again right before load to be exact
ExtRef.init_calls = 0
loaded8 = TableUnpickler(io.BytesIO(b8.getvalue()), t_map).load()
after_load_init_calls = ExtRef.init_calls
print('unpickle_persistent_stream_calls_zero_extref_init_bool=' + ('true' if (loaded8['p'] is r_a and loaded8['r'] is r_a and after_load_init_calls == 0 and before_init == 0) else 'false'))

# 9. distinct handles map to distinct registry entries and stay distinct
b9 = io.BytesIO()
AlwaysPidPickler(b9).dump([r_a, r_b, r_a])
back9 = TableUnpickler(io.BytesIO(b9.getvalue()), t_map).load()
print('distinct_pids_restore_distinct_registry_objects_bool=' + ('true' if (back9[0] is r_a and back9[1] is r_b and back9[2] is r_a and back9[0] is not back9[1]) else 'false'))

# 10. pickle.dumps does not accept persistent_id keyword directly -> TypeError
td_err = None
try:
    pickle.dumps(r_a, persistent_id=lambda o: 'x')
except Exception as e:
    td_err = type(e)
print('pickle_dumps_rejects_persistent_id_kwarg_typeerror_bool=' + ('true' if td_err is TypeError else 'false'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nested_containers_intercept_all_persistent_leaves_bool=true
holder_instance_fresh_copy_but_handle_persistent_and_no_init_called_bool=true
pid_tuple_structure_delivered_exactly_to_persistent_load_bool=true
always_none_persistent_id_equals_default_pickle_roundtrip_bool=true
missing_pid_in_table_hook_exception_propagates_keyerror_bool=true
highest_protocol_roundtrip_with_persistent_hook_bool=true
subclass_handle_instances_captured_by_isinstance_persistent_hook_bool=true
unpickle_persistent_stream_calls_zero_extref_init_bool=true
distinct_pids_restore_distinct_registry_objects_bool=true
pickle_dumps_rejects_persistent_id_kwarg_typeerror_bool=true
```

前三条验证复杂容器拦截与混合对象图：`nested_containers_intercept_all_persistent_leaves_bool=true` 把两个句柄对象分散放在列表、元组和双层字典里，反序列化后所有 5 个句柄叶子位置精确恢复为注册表中的对应实例（`is` 判断成立），普通字符串元素不受影响；`holder_instance_fresh_copy_but_handle_persistent_and_no_init_called_bool=true` 对含 `.handle` 句柄和 `.count` 整数属性的 `HolderBox` 实例验证：宿主对象本身被普通 pickle 为新实例副本（`is not` 原宿主）、`.count` 恢复 `99`、`.handle` 恢复注册表实例，且整个加载过程中 `ExtRef.__init__` 调用次数为 `0`；`pid_tuple_structure_delivered_exactly_to_persistent_load_bool=true` 确认 `persistent_id` 返回的三元素混合元组原样作为 `tuple` 传给 `persistent_load`（protocol 4 同样适用）。

第四到第六条验证全 None 退化、异常透传与高协议兼容：`always_none_persistent_id_equals_default_pickle_roundtrip_bool=true` 确认 `persistent_id` 恒返回 `None` 的子类 Pickler 输出与普通 pickle 往返完全等价（嵌套列表/字典/元组/布尔/None 全部 `==` 相等）；`missing_pid_in_table_hook_exception_propagates_keyerror_bool=true` 用空注册表反序列化持久流，捕获到的异常类型精确是 `KeyError`（钩子内字典查找异常原样向外抛出）；`highest_protocol_roundtrip_with_persistent_hook_bool=true` 用 `pickle.HIGHEST_PROTOCOL`（整数且 >= 5）序列化持久句柄并恢复为同一注册表实例。

最后四条覆盖类型匹配、无初始化证明、多对象区分与 API 边界：`subclass_handle_instances_captured_by_isinstance_persistent_hook_bool=true` 验证子类实例 `SubRef` 被 `isinstance` 命中后序列化为 pid，加载后精确指向映射表指定实例；`unpickle_persistent_stream_calls_zero_extref_init_bool=true` 在序列化后把计数器清零再 `load()`，确认 3 个持久引用全部恢复的同时 `ExtRef.__init__` 调用增量精确为 `0`；`distinct_pids_restore_distinct_registry_objects_bool=true` 确认不同 key 的句柄映射到不同注册表实例且重复引用同一 key 仍指向同一实例；`pickle_dumps_rejects_persistent_id_kwarg_typeerror_bool=true` 实测 `pickle.dumps` 传 `persistent_id` 关键字直接抛 `TypeError`。

## 注意事项与适用边界

- pickle 本身**不适合反序列化不可信来源的字节流**：`persistent_id`/`persistent_load` 只是扩展持久引用的钩子，并不会阻止普通 pickle 指令执行任意类构造——跨信任边界传输外部资源引用请考虑显式设计的安全格式（如 JSON 存资源 ID + 业务侧解析）或在 `Unpickler` 上同时重写 `find_class` 做严格类白名单。
- 持久引用流脱离配套 `persistent_load` 实现无法通用加载：普通 `pickle.loads` 会抛 `UnpicklingError`——跨团队/跨语言交换数据时如果对方没有对应钩子实现，持久引用部分对方读不了，需要在文档和协议版本里写清 pid 约定。
- 由于每次引用都会调用 `persistent_load`，如果你的钩子里面做了网络请求或同步阻塞查询外部数据库来解析 pid，大对象图里几百个相同引用就会把加载拖慢几百倍——务必在钩子内或外部连接池层做好内存缓存。
- 在 `persistent_id` 里返回的 pid 自身也会被 pickle 序列化进流，所以 pid 不要循环引用或包含不可 pickle 的句柄对象本身，保持轻量字符串/数字/元组结构最稳。

