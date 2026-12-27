---
title: meta_path 钩子：只写 exec_module 为何报导入错误
slug: python-importlib-meta-path-finder-exec-module
summary: 自定义导入加载器须成对实现两个钩子方法，先缓存后执行且失败自动回滚。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-20'
publishedAt: '2026-08-20'
tags:
- python
- importlib
- meta-path
- module
---

在 sys.meta_path 上挂自定义查找器与加载器可以把内存代码接入 Python 导入系统，但 PEP 451 协议里 find_spec、create_module、exec_module 与 sys.modules 的执行顺序存在几条必须严格遵守的硬契约。

执行普通 import 时，Python 先按 sys.meta_path 顺序调用各查找器的 find_spec(fullname, path, target)，谁返回 ModuleSpec 就由谁接管；返回 None 表示不归自己管，继续交给下一个查找器。拿到 spec 后若 loader 提供 create_module(spec) 就调用它，返回 None 时由系统创建默认 module 实例。随后导入系统先把模块放进 sys.modules，再调 exec_module(module) 填充属性。本机实测前三个事件严格依次为 find_spec、create_module、exec_module，且顶级模块导入时 find_spec 收到的 path 和 target 都是 None。

最反直觉的规则是：普通鸭子类只写 exec_module 却完全不写 create_module，导入会抛 ImportError，消息精确为 loaders that define exec_module() must also define create_module()，而且 exec_module 没执行、模块也没进缓存。很多人只写 exec_module 却能跑，是因为继承了 importlib.abc.Loader——基类默认的 create_module 返回 None，恰好通过检查。同时 exec_module 内部查 sys.modules[name] 已是当前模块自己，内部再 import 自身也直接返回同一对象；一旦 exec_module 抛异常，导入系统会自动把它从 sys.modules 移除。

本篇聚焦首次导入的 PEP 451 生命周期、spec_from_loader 元数据与 invalidate_caches() 分发。普通首次导入 target 为 None，热重载 target 与旧 from 绑定等归专文 python-importlib-reload-sys-modules，本篇不展开 reload 测试；importlib.metadata 也另有专文。下文异常文本与顺序均在 Python 3.13.10 实跑验证。

## 操作与核心参数

核心代码实现最小但安全的内存导入钩子：DemoFinder 只对固定白名单里的 dt_core_demo_ok 和 dt_core_demo_bad 两个名字返回 ModuleSpec，其余一律返回 None；DemoLoader 成对实现 create_module（返回 None）与 exec_module。exec_module 内记录模块是否已在 sys.modules，坏模块则抛出 RuntimeError 验证回滚。

外层用 try/finally 包裹：finally 通过切片赋值 `sys.meta_path[:] = saved_meta` 原地恢复列表内容并保持列表身份不变，同时清理测试模块在 sys.modules 的键。断言通过后打印七行固定 ASCII 结果：answer 为 42、二次导入同一对象、exec_module 只跑一次、执行期间已在缓存、默认 spec 无 `__file__`、坏模块原样抛 `demo_fail` 且缓存已回滚。代码不读磁盘，可重复运行。

```python
import importlib, importlib.util, sys
OK, BAD = 'dt_core_demo_ok', 'dt_core_demo_bad'
ALLOWED = {OK, BAD}
state = {'ok_exec': 0, 'in_cache': False}
saved_meta = list(sys.meta_path)
class DemoLoader:
    def __init__(self, fail=False):
        self.fail = fail
    def create_module(self, spec):
        return None
    def exec_module(self, module):
        if self.fail:
            raise RuntimeError('demo_fail')
        state['ok_exec'] += 1
        state['in_cache'] = (sys.modules.get(module.__name__) is module)
        module.answer = 42
class DemoFinder:
    def find_spec(self, fullname, path=None, target=None):
        if fullname not in ALLOWED:
            return None
        return importlib.util.spec_from_loader(fullname, DemoLoader(fullname == BAD))
finder = DemoFinder()
sys.meta_path.insert(0, finder)
try:
    m1 = importlib.import_module(OK)
    m2 = importlib.import_module(OK)
    cached = (m1 is m2 and state['ok_exec'] == 1)
    origin_ok = (m1.__spec__.origin is None and m1.__spec__.has_location is False and not hasattr(m1, '__file__'))
    err_msg = ''
    try:
        importlib.import_module(BAD)
    except RuntimeError as exc:
        err_msg = str(exc)
    rolled_back = (BAD not in sys.modules)
finally:
    sys.meta_path[:] = saved_meta
    for name in ALLOWED:
        sys.modules.pop(name, None)
assert cached and state['in_cache'] and origin_ok and err_msg == 'demo_fail' and rolled_back
assert sys.meta_path == saved_meta and OK not in sys.modules
print('IMPORT_ANSWER=' + str(m1.answer))
print('CACHE_SAME=' + str(cached))
print('EXEC_COUNT=' + str(state['ok_exec']))
print('IN_CACHE_DURING_EXEC=' + str(state['in_cache']))
print('NO_FILE=' + str(not hasattr(m1, '__file__')))
print('BAD_MSG=' + err_msg)
print('BAD_ROLLBACK=' + str(rolled_back))
```

| 本机实测触发条件与易错边界 | 契约职责与返回值约定 | 本机实测触发条件与易错边界 |
|---|---|---|
| `finder.find_spec(fullname, path, target)` | 判断模块是否归本查找器负责；负责则返回 ModuleSpec，否则返回 None 让位后续查找器 | 顶级模块 path 与 target 均为 None；包内子模块 path 非 None；普通 import 的 target 为 None |
| `spec_from_loader(name, loader, ...)` | 构造带 name 与 loader 的 ModuleSpec，可选 is_package 与 origin 等关键字参数 | 默认 origin 为 None、has_location 为 False、模块无 __file__；is_package=True 给空列表搜索路径 |
| `loader.create_module(spec)` | 模块创建钩子，返回自定义模块实例，或返回 None 让系统创建默认 types.ModuleType 实例 | 鸭子类有 exec_module 却没有此方法会抛精确消息的 ImportError；返回子类实例会被完整保留 |
| `loader.exec_module(module)` | 在已创建的模块对象上写入属性和函数，填充模块命名空间，返回值会被忽略 | 执行前模块已放入 sys.modules；抛异常时原异常类型传播且模块自动移出 sys.modules |
| `importlib.abc.Loader` | 加载器抽象基类，自带默认 create_module 实现（返回 None） | 只继承基类并覆写 exec_module 即可正常工作；基类 create_module 不被视作缺失 |
| `sys.modules` 与导入缓存优先级 | 进程级已加载模块缓存字典，优先级高于 sys.meta_path 查找器列表 | 二次 import、from 导入与 import_module 都先查缓存；删缓存键重导会创建全新模块对象 |
| `spec.submodule_search_locations` | 标记模块是否为包以及子模块搜索位置；非 None 表示是包，导入后映射到模块 __path__ | 普通内存模块为 None 且没有 __path__，导入其子模块直接抛 ModuleNotFoundError |
| `finder.invalidate_caches()` | 可选方法，供 importlib.invalidate_caches() 遍历 sys.meta_path 时逐个调用以清空内部缓存 | 未实现该方法不会报错，系统会跳过；finder 自己缓存 spec 时必须实现它才能拿到新版本 |

## 插件内存加载与远程模块接入实战

设想你维护一个插件平台：插件代码由服务端下发或存放在数据库里，不想落临时 `.py` 文件触发磁盘权限或扫描问题，又希望业务侧照常写 `import dt_plugin_x` 或 `from dt_plugin_x import handler`。标准做法就是自定义 `sys.meta_path` 钩子，按四步落地：第一，划定严格命名空间边界（例如统一 `dt_plugin_` 前缀加一张注册表），finder 的 `find_spec` 先检查名字是否在管辖集合内，不在就第一行 `return None`，绝不拦截标准库懒加载；第二，把模块导出符号设计成在 `exec_module(module)` 里直接给 `module` 赋属性，`create_module` 返回 None 走默认模块创建；第三，需要包内子模块时用 `spec_from_loader(name, loader, is_package=True)` 开启包搜索位置，并在子模块 `find_spec` 里处理非 None 的 `path` 参数；第四，用上下文管理器封装钩子安装与卸载，`finally` 里切片恢复 `sys.meta_path[:]` 并清理本次测试模块在 `sys.modules` 的键。

接入后最高频的三类线上问题都能用本篇实测机制解释。其一是业务代码写 `open(module.__file__)` 读插件旁边的模板，结果抛 `AttributeError`：纯内存模块默认 `origin` 为 None、`has_location` 为 False，本就没有 `__file__`，业务侧应写 `getattr(mod, "__file__", None)` 判空，或由 loader 把附带资源显式挂成模块属性。其二是 loader 的 `exec_module` 抛了 `RuntimeError` 或 `KeyError` 而非 `ImportError`，排查者误以为系统吞了异常——实际上业务异常按原类型传播，外层若只写 `except ImportError` 会接不住，调试时应先看原始异常类型和堆栈。其三是动态注册了新插件名、重新执行 `import` 却提示 `ModuleNotFoundError`：如果 finder 把「模块名是否存在」的查询结果缓存在了自己的字典里，Python 或业务方没有调用 `importlib.invalidate_caches()` 时它不会自动重查；给 finder 补上该方法清空内部字典后，一次 invalidate_caches 调用即可让它刷新。

测试与热更新还要分清两层缓存：想强制重走 `find_spec` 与 `exec_module`，光写普通 `import` 没用，因为 `sys.modules` 缓存优先于查找器；受控测试应先 `sys.modules.pop(name, None)` 再重导，并注意旧变量仍指向旧模块对象（reload 细节归重载专文）。恢复列表时用 `sys.meta_path[:] = saved` 原地切片赋值，不要写 `sys.meta_path = saved` 重新绑定变量名——外部代码可能仍持有原列表引用，切片恢复既保留原对象身份又立即清掉残留钩子。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import importlib
import importlib.abc
import importlib.util
import sys
import types

PFX = 'dt_sbx_im_b_'
PKG1 = PFX + 'specmod'
PKG2 = PFX + 'lifemod'
SELF = PFX + 'selfmod'
RET = PFX + 'retmod'
MINERR = PFX + 'minerr'
ABC = PFX + 'abcmode'
DCK = PFX + 'duckok'
CM = PFX + 'custommod'
CACHE = PFX + 'cachemod'
BAD = PFX + 'badmod'
UNMATCHED = PFX + 'missing888'

class RecordingLoader:
    def __init__(self, log, mode='plain'):
        self.log = log
        self.mode = mode
        self.in_mod_during_exec = False
        self.self_same = None

    def create_module(self, spec):
        self.log.append('create_module:' + spec.name)
        return None

    def exec_module(self, module):
        name = module.__name__
        self.log.append('exec_module:' + name)
        self.in_mod_during_exec = (sys.modules.get(name) is module)
        if self.mode == 'self':
            inner = importlib.import_module(name)
            self.self_same = (inner is module)
        module.answer = 42
        module.doubled = lambda x: x * 2
        if self.mode == 'ret':
            return {'wrong': 1}
        return None

class TestFinder:
    def __init__(self, log):
        self.log = log
        self.loaders = {}
        self.kwargs = {}
        self.find_counts = {}
        self.inv_count = 0

    def register(self, name, loader, **kw):
        self.loaders[name] = loader
        self.kwargs[name] = kw

    def find_spec(self, fullname, path=None, target=None):
        if fullname not in self.loaders:
            return None
        self.find_counts[fullname] = self.find_counts.get(fullname, 0) + 1
        self.log.append('find_spec:{}:path_is_none={}:target_is_none={}'.format(fullname, path is None, target is None))
        return importlib.util.spec_from_loader(fullname, self.loaders[fullname], **self.kwargs[fullname])

    def invalidate_caches(self):
        self.inv_count += 1

class DuckOnlyExecLoader:
    def __init__(self, state):
        self.state = state
    def exec_module(self, module):
        self.state.append('duck_exec_called')
        module.x = 1

class AbcOnlyLoader(importlib.abc.Loader):
    def exec_module(self, module):
        module.abc_val = 77

class DuckPairLoader:
    def create_module(self, spec):
        return None
    def exec_module(self, module):
        module.v = 88

class CustomMod(types.ModuleType):
    pass

class CustomLoader:
    def create_module(self, spec):
        return CustomMod(spec.name)
    def exec_module(self, module):
        module.tag = 'custom_created'

class BadExecLoader:
    def __init__(self, log):
        self.log = log
        self.saw_cached = False
    def create_module(self, spec):
        self.log.append('create_module:' + spec.name)
        return None
    def exec_module(self, module):
        self.log.append('exec_module:' + module.__name__)
        self.saw_cached = (sys.modules.get(module.__name__) is module)
        raise RuntimeError('boom_in_exec')

log = []
finder = TestFinder(log)
duck_state = []
bad_loader = BadExecLoader(log)
finder.register(PKG1, RecordingLoader(log))
finder.register(PKG2, RecordingLoader(log))
self_loader = RecordingLoader(log, mode='self')
finder.register(SELF, self_loader)
finder.register(RET, RecordingLoader(log, mode='ret'))
finder.register(MINERR, DuckOnlyExecLoader(duck_state))
finder.register(ABC, AbcOnlyLoader())
finder.register(DCK, DuckPairLoader())
finder.register(CM, CustomLoader())
finder.register(CACHE, RecordingLoader(log))
finder.register(BAD, bad_loader)

def check_spec_defaults_and_dunders():
    m = importlib.import_module(PKG1)
    return (
        callable(importlib.util.spec_from_loader)
        and importlib.machinery.ModuleSpec.__name__ == 'ModuleSpec'
        and m.__name__ == PKG1
        and m.__spec__.name == PKG1
        and m.__spec__.loader is m.__loader__
        and m.__loader__ is finder.loaders[PKG1]
        and m.__spec__.origin is None
        and m.__spec__.has_location is False
        and not hasattr(m, '__file__')
        and m.__package__ == ''
        and m.answer == 42
        and m.doubled(5) == 10
        and sys.modules[PKG1] is m
    )

def check_lifecycle_event_order():
    importlib.import_module(PKG2)
    ev = [e for e in log if PKG2 in e][:3]
    want = [
        'find_spec:{}:path_is_none=True:target_is_none=True'.format(PKG2),
        'create_module:' + PKG2,
        'exec_module:' + PKG2,
    ]
    return ev == want

def check_exec_before_sys_modules():
    m = importlib.import_module(SELF)
    ld = finder.loaders[SELF]
    return ld.in_mod_during_exec is True and ld.self_same is True and finder.find_counts[SELF] == 1 and sys.modules[SELF] is m

def check_exec_return_value_ignored():
    m = importlib.import_module(RET)
    return type(m) is types.ModuleType and isinstance(m, types.ModuleType) and m.answer == 42 and 'wrong' not in m.__dict__

def check_duck_only_exec_importerror():
    before = len(duck_state)
    captured = None
    try:
        importlib.import_module(MINERR)
    except ImportError as exc:
        captured = (type(exc), str(exc))
    return (
        captured is not None
        and captured[0] is ImportError
        and captured[1] == 'loaders that define exec_module() must also define create_module()'
        and len(duck_state) == before
        and finder.find_counts.get(MINERR, 0) == 1
        and MINERR not in sys.modules
    )

def check_abc_loader_default_create():
    m_abc = importlib.import_module(ABC)
    m_dk = importlib.import_module(DCK)
    return (
        m_abc.abc_val == 77
        and type(m_abc).__name__ == 'module'
        and type(m_abc) is types.ModuleType
        and m_abc.__loader__.__class__.__name__ == 'AbcOnlyLoader'
        and m_dk.v == 88
    )

def check_custom_create_module_subclass():
    cm = importlib.import_module(CM)
    return type(cm).__name__ == 'CustomMod' and isinstance(cm, CustomMod) and cm.tag == 'custom_created' and cm.__spec__.name == CM and cm.__loader__.__class__.__name__ == 'CustomLoader'

def check_sys_modules_cache_identity():
    m = importlib.import_module(CACHE)
    snap = list(log)
    m2 = __import__(CACHE)
    m3 = importlib.import_module(CACHE)
    ns_imp = {}
    exec('import ' + CACHE + ' as alias_m', ns_imp)
    cnt = sum(1 for e in log if e == 'exec_module:' + CACHE)
    return m2 is m and m3 is m and ns_imp['alias_m'] is m and m.answer == 42 and log == snap and cnt == 1

def check_failed_exec_rollback():
    captured = None
    try:
        importlib.import_module(BAD)
    except RuntimeError as exc:
        captured = (type(exc), str(exc))
    absent_after = BAD not in sys.modules
    try:
        importlib.import_module(BAD)
    except RuntimeError:
        pass
    return (
        captured == (RuntimeError, 'boom_in_exec')
        and bad_loader.saw_cached is True
        and absent_after
        and BAD not in sys.modules
        and finder.find_counts.get(BAD, 0) == 2
        and sum(1 for e in log if e == 'exec_module:' + BAD) == 2
    )

def check_caches_fallback_and_boundary():
    b_inv = finder.inv_count
    importlib.invalidate_caches()
    sub_err = None
    try:
        importlib.import_module(PKG1 + '.sub')
    except ImportError as exc:
        sub_err = type(exc)
    un_err = None
    try:
        importlib.import_module(UNMATCHED)
    except ImportError as exc:
        un_err = exc
    return (
        finder.inv_count - b_inv == 1
        and sub_err is ModuleNotFoundError
        and type(un_err) is ModuleNotFoundError
        and isinstance(un_err, ModuleNotFoundError)
        and isinstance(un_err, ImportError)
        and UNMATCHED not in sys.modules
        and finder.find_counts.get(UNMATCHED, 0) == 0
    )

CHECKS = [
    ('spec_defaults_and_dunders', check_spec_defaults_and_dunders),
    ('lifecycle_event_order', check_lifecycle_event_order),
    ('exec_before_sys_modules', check_exec_before_sys_modules),
    ('exec_return_value_ignored', check_exec_return_value_ignored),
    ('duck_only_exec_importerror', check_duck_only_exec_importerror),
    ('abc_loader_default_create', check_abc_loader_default_create),
    ('custom_create_module_subclass', check_custom_create_module_subclass),
    ('sys_modules_cache_identity', check_sys_modules_cache_identity),
    ('failed_exec_rollback', check_failed_exec_rollback),
    ('caches_fallback_and_boundary', check_caches_fallback_and_boundary),
]

saved_meta = list(sys.meta_path)
orig_meta_id = id(sys.meta_path)
results = []
sys.meta_path.insert(0, finder)
try:
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
finally:
    sys.meta_path[:] = saved_meta
    for k in list(sys.modules):
        if k.startswith(PFX):
            sys.modules.pop(k, None)

clean_ok = (sys.meta_path == saved_meta and id(sys.meta_path) == orig_meta_id and not any(k.startswith(PFX) for k in sys.modules))
if len(results) != 10 or not all(v is True for _, v in results) or not clean_ok:
    if not clean_ok:
        print('FAILED cleanup')
    for k, v in results:
        if v is not True:
            print('FAILED ' + k)
    sys.exit(1)

for k, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
spec_defaults_and_dunders=true
lifecycle_event_order=true
exec_before_sys_modules=true
exec_return_value_ignored=true
duck_only_exec_importerror=true
abc_loader_default_create=true
custom_create_module_subclass=true
sys_modules_cache_identity=true
failed_exec_rollback=true
caches_fallback_and_boundary=true
```

![meta_path 钩子：只写 exec_module 为何报导入错误 终端实测输出截图](/images/python-importlib-meta-path-finder-exec-module-output.png)

basic 十项检查覆盖从 spec 构造到失败回滚的主干生命周期。`spec_defaults_and_dunders=true` 验证 `m.__name__` 与 `m.__spec__.name` 都是模块全名、`m.__spec__.loader is m.__loader__` 为真且正是注册的 loader 实例——`__spec__` 与 `__loader__` 由导入系统挂载，loader 在 exec_module 里不必手动赋。默认未传 origin 时 `origin is None`、`has_location` 为 False、`hasattr(m, "__file__")` 为 False；顶级非包模块的 `__package__` 实测是空字符串 `""`（是 str 但既非模块名也非父包名）。`lifecycle_event_order=true` 精确核对前三个事件依次为 `find_spec:<name>:path_is_none=True:target_is_none=True`、`create_module:<name>`、`exec_module:<name>`，证明顶级普通导入的 `path` 与 `target` 均为 None，三段顺序严格固定。

`exec_before_sys_modules=true` 在 exec_module 函数体内连测两点：此刻 `sys.modules.get(module.__name__) is module` 为 True；接着在函数体内调 `importlib.import_module(module.__name__)` 导入自身，返回对象与当前 `module` 是同一 `is` 身份，且该名字的 `find_spec` 总调用次数仍为 1。这就是先缓存后执行防循环自引用无限递归的直接证据。`exec_return_value_ignored=true` 让 `exec_module` 写完属性后故意返回一个字典 `{"wrong": 1}`，结果模块仍是普通 `types.ModuleType`，命名空间里有 loader 赋的属性而没有 `wrong` 键——`exec_module` 靠原地修改传入对象生效，返回值被忽略，不能写 `return {...}` 当导出。`custom_create_module_subclass=true` 则从另一头证明系统对自定义模块对象的尊重：`create_module` 返回 `types.ModuleType` 子类 `CustomMod` 的实例，导入后 `type(cm).__name__` 精确为 `"CustomMod"`、`isinstance(cm, CustomMod)` 为 True，`exec_module` 写入的 `tag` 值正确，`__spec__.name` 也被正确挂上，系统没有把它替换成默认模块。

中间两项是全文最硬核的接口契约对照。`duck_only_exec_importerror=true` 用普通类只定义 `exec_module`（无 `create_module` 属性）配 `spec_from_loader` 导入：捕获到 `type(exc) is ImportError`，消息逐字等于 `loaders that define exec_module() must also define create_module()`，且 `find_spec` 已被调用 1 次、自定义 `exec_module` 零调用、模块不在 `sys.modules`。可见检查发生在 find_spec 返回后的模块创建阶段，早于执行。`abc_loader_default_create=true` 给出两条正常路径：继承 `importlib.abc.Loader` 只写 `exec_module`（继承基类默认返回 None 的 `create_module`），导入得到标准 module 类型、`abc_val` 为 77、loader 类名正确；普通鸭子类显式补上返回 None 的 `create_module`（`DuckPairLoader`）也正常拿到属性 88。

最后三项验证缓存幂等、失败回滚与回退分工。`sys_modules_cache_identity=true` 在首导后快照 `log`，随后执行 `__import__`、`importlib.import_module` 和受控空字典上的 `exec("import ... as alias_m", {})`：三者均 `is` 同一模块对象，`log` 与快照完全相等，`exec_module` 日志条数保持 1，说明缓存命中连 `find_spec` 都不调。`failed_exec_rollback=true` 中坏模块 exec 内先确认自己已在 `sys.modules` 再抛 `RuntimeError("boom_in_exec")`：外层捕获类型严格为 `RuntimeError`（未被包装成 ImportError）、消息精确一致，捕获后名字已从 `sys.modules` 移除；紧接着重导会再次触发 find 与 exec（各累计到 2 次）并再次失败。`caches_fallback_and_boundary=true` 确认 `importlib.invalidate_caches()` 使本 finder 计数增量恰为 1；未匹配的测试名因自定义 finder 返回 None，交给后续默认查找器最终抛 `ModuleNotFoundError`（同时 `isinstance` 属于 `ImportError`），自定义 finder 对该名字的 find 计数为 0（根本没被拦截记录）；对非包内存模块导入 `name + ".sub"` 也抛 `ModuleNotFoundError`。记住分工：不归我管就返回 None，只有确定归自己负责但内部故障无法加载时才抛异常。

## 常见报错与排查对照

下表整理自定义导入钩子从挂载到执行最常见的八类报错与偏差现象。定位时先判断失败发生在 find_spec 返回前、模块创建阶段还是 exec_module 内部，再核对 loader 方法成对性与两层缓存残留。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ImportError 提示必须也定义 create_module | 普通鸭子类只写了 exec_module 而没有 create_module 属性，触发创建阶段契约检查 | 给鸭子类补返回 None 的 create_module，或继承 importlib.abc.Loader 用基类默认实现 |
| 访问 module.__file__ 报 AttributeError | 纯内存 spec 默认 has_location 为 False，导入系统不会给模块设置 __file__ 属性 | 改用 getattr(mod, "__file__", None) 判空；资源内容由 loader 通过模块属性提供 |
| exec_module 抛出的业务异常不是 ImportError | 导入系统让 exec_module 内异常原类型向外传播，只负责清理 sys.modules 暂存项 | 捕获真实异常类型排查初始化代码；不要只 except ImportError 而漏掉业务异常 |
| 测试自定义导入后断言日志多出几十行 | find_spec 也会收到标准库懒加载模块的查找调用，无关名字被写进了断言日志 | 只对专属测试前缀或白名单模块名记日志，其余立即返回 None 并原地恢复 meta_path |
| 修改数据源后重复 import 仍是旧值 | 模块已在 sys.modules 中，重复 import 直接返回缓存对象，不再调 find_spec 或 exec_module | 需全新初始化时先 sys.modules.pop(name, None) 再导入，并注意旧变量仍指向旧模块 |
| 导入非包模块的子模块报 ModuleNotFoundError | spec_from_loader 默认未开启 is_package，父模块没有 __path__ 与子模块搜索位置 | 父模块需包含子模块时传 is_package=True，并在子模块 find_spec 处理非 None 的 path |
| exec_module 写成 return 字典后模块是空的 | exec_module 返回值被导入系统忽略，不会用返回字典替换模块的命名空间 | 把导出符号直接赋到传入的 module 属性上，不要用 return 字典导出模块内容 |
| 移除钩子后某些模块仍能正常导入成功 | 这些模块之前已成功导入并留在 sys.modules，缓存命中无需再经过 sys.meta_path | 验证钩子卸载时用未缓存的新模块名测试，或测试结束后清理对应模块缓存键 |

## 包路径、origin 元数据与双层缓存刷新

进阶脚本处理十个更细的分支：包与子模块的搜索位置和 `path` 参数联动、loader 提供 `get_filename` 时自动填 origin 并开启 `has_location`（对比显式传 origin 却仍无 `__file__` 的反直觉现象）、多 finder 返回 None 的接力顺序，以及 `create_module` 预置属性与 `exec_module` 的衔接。

另一半聚焦异常与缓存：`create_module` 抛错有无负缓存、`exec_module` 执行一半抛错后重试是复用旧半成品还是新建对象、finder 自建 spec 缓存时为何光删 `sys.modules` 不够而要靠 `invalidate_caches()`，另外核对 `from` 导入绑定语义与从 `sys.meta_path` 移除 finder 后的即时行为。

```python
import importlib
import importlib.util
import sys
import types

PFX = 'dt_sbx_im_a_'
PKG = PFX + 'pkg'
SUB = PKG + '.sub'
GF = PFX + 'getfnmod'
EXO = PFX + 'explicitorig'
EXH = PFX + 'explicithl'
CH = PFX + 'chainmod'
PRE = PFX + 'premod'
FRM = PFX + 'frommod'
BC = PFX + 'badcreate'
FL = PFX + 'flakymod'
MF = PFX + 'memomod'
NOH = PFX + 'removedhook'

class SimpleLoader:
    def __init__(self, log, fn=None):
        self.log = log
        self.fn = fn
        self.count = 0
    def create_module(self, spec):
        return None
    def exec_module(self, module):
        self.count += 1
        self.log.append('exec:' + module.__name__)
        if self.fn:
            self.fn(module)

class FileishLoader(SimpleLoader):
    def get_filename(self, fullname=None):
        return 'D:/dt_virtual/' + (fullname or '') + '.py'

class MainFinder:
    def __init__(self):
        self.specs = {}
        self.log = []
        self.order = None
        self.path_none = {}
    def find_spec(self, fullname, path=None, target=None):
        if fullname not in self.specs:
            return None
        self.path_none[fullname] = (path is None)
        self.log.append('main_find:' + fullname)
        if self.order is not None:
            self.order.append('main_find:' + fullname)
        return self.specs[fullname]()
    def invalidate_caches(self):
        pass

class MemoFinder:
    def __init__(self, loader):
        self.loader = loader
        self.memo = {}
        self.builds = 0
        self.inv_calls = 0
        self.version = 1
    def find_spec(self, fullname, path=None, target=None):
        if fullname != MF:
            return None
        if fullname not in self.memo:
            self.builds += 1
            ver = self.version
            ld = SimpleLoader([], lambda m, v=ver: setattr(m, 'ver', v))
            self.memo[fullname] = importlib.util.spec_from_loader(fullname, ld)
        return self.memo[fullname]
    def invalidate_caches(self):
        self.inv_calls += 1
        self.memo.clear()

def check_package_submodule_search_path():
    f = finder
    ld_p = SimpleLoader(log, lambda m: setattr(m, 'is_root_pkg', True))
    ld_s = SimpleLoader(log, lambda m: setattr(m, 'sub_val', 19))
    f.specs[PKG] = lambda: importlib.util.spec_from_loader(PKG, ld_p, is_package=True)
    f.specs[SUB] = lambda: importlib.util.spec_from_loader(SUB, ld_s, is_package=False)
    p = importlib.import_module(PKG)
    s = importlib.import_module(SUB)
    return (
        isinstance(p.__spec__.submodule_search_locations, list)
        and hasattr(p, '__path__')
        and p.__package__ == PKG
        and f.path_none[PKG] is True
        and f.path_none[SUB] is False
        and s.__package__ == PKG
        and s.sub_val == 19
        and getattr(p, 'sub', None) is s
    )

def check_get_filename_auto_origin_file():
    ld = FileishLoader(log)
    finder.specs[GF] = lambda: importlib.util.spec_from_loader(GF, ld)
    m = importlib.import_module(GF)
    expected = 'D:/dt_virtual/' + GF + '.py'
    return m.__spec__.origin == expected and m.__spec__.has_location is True and m.__file__ == expected

def check_explicit_origin_no_file():
    finder.specs[EXO] = lambda: importlib.util.spec_from_loader(EXO, SimpleLoader(log), origin='mem://v/mod.py')
    def spec_hl():
        sp = importlib.util.spec_from_loader(EXH, SimpleLoader(log), origin='mem://v/mod.py')
        sp.has_location = True
        return sp
    finder.specs[EXH] = spec_hl
    m1 = importlib.import_module(EXO)
    m2 = importlib.import_module(EXH)
    return (
        m1.__spec__.origin == 'mem://v/mod.py'
        and m1.__spec__.has_location is False
        and not hasattr(m1, '__file__')
        and m2.__spec__.has_location is True
        and m2.__file__ == 'mem://v/mod.py'
    )

def check_finder_chain_fallthrough_order():
    order = []
    finder.order = order
    class FirstNone:
        def find_spec(self, fullname, path=None, target=None):
            if fullname == CH:
                order.append('first_none:' + fullname)
            return None
    fn = FirstNone()
    finder.specs[CH] = lambda: importlib.util.spec_from_loader(CH, SimpleLoader(log))
    sys.meta_path.insert(0, fn)
    try:
        importlib.import_module(CH)
    finally:
        if fn in sys.meta_path:
            sys.meta_path.remove(fn)
    want = ['first_none:' + CH, 'main_find:' + CH]
    return order == want and sys.modules[CH].__name__ == CH

def check_create_pre_attrs_preserved():
    class PreLoader:
        def create_module(self, spec):
            m = types.ModuleType(spec.name)
            m.pre = 123
            return m
        def exec_module(self, module):
            module.saw_pre = (getattr(module, 'pre', None) == 123)
            module.post = 456
    finder.specs[PRE] = lambda: importlib.util.spec_from_loader(PRE, PreLoader())
    m = importlib.import_module(PRE)
    return type(m) is types.ModuleType and m.pre == 123 and m.saw_pre is True and m.post == 456 and m.__spec__.name == PRE

def check_from_import_cache_semantics():
    def fill(m):
        m.answer = 42
        m.label = 'dt_ok'
    finder.specs[FRM] = lambda: importlib.util.spec_from_loader(FRM, SimpleLoader(log, fill))
    ns = {}
    exec('from ' + FRM + ' import answer as a, label as b', ns)
    m_from = __import__(FRM, fromlist=('answer',))
    m_plain = __import__(FRM)
    return ns['a'] == 42 and ns['b'] == 'dt_ok' and m_from is m_plain and m_from is sys.modules[FRM] and sum(1 for e in log if e == 'exec:' + FRM) == 1

def check_failed_create_no_negative_cache():
    state = {'create': 0, 'exec': 0}
    class BadCreate:
        def create_module(self, spec):
            state['create'] += 1
            raise ValueError('create_boom')
        def exec_module(self, module):
            state['exec'] += 1
    finder.specs[BC] = lambda: importlib.util.spec_from_loader(BC, BadCreate())
    errs = []
    for _ in range(2):
        try:
            importlib.import_module(BC)
        except ValueError as exc:
            errs.append((type(exc), str(exc)))
    return errs == [(ValueError, 'create_boom'), (ValueError, 'create_boom')] and state == {'create': 2, 'exec': 0} and BC not in sys.modules

def check_partial_exec_fresh_retry():
    partials = []
    attempts = {'n': 0}
    class Flaky:
        def create_module(self, spec):
            return None
        def exec_module(self, module):
            attempts['n'] += 1
            if attempts['n'] == 1:
                module.a = 1
                partials.append(module)
                raise KeyError('k_missing')
            module.a = 2
            module.b = 3
    finder.specs[FL] = lambda: importlib.util.spec_from_loader(FL, Flaky())
    err = None
    try:
        importlib.import_module(FL)
    except KeyError as exc:
        err = type(exc)
    after_fail_absent = FL not in sys.modules
    m2 = importlib.import_module(FL)
    return err is KeyError and after_fail_absent and len(partials) == 1 and m2 is not partials[0] and m2.a == 2 and m2.b == 3 and partials[0].a == 1 and attempts['n'] == 2

def check_invalidate_caches_memo_reset():
    mf = MemoFinder(SimpleLoader([]))
    saved = list(sys.meta_path)
    sys.meta_path.insert(0, mf)
    try:
        m1 = importlib.import_module(MF)
        sys.modules.pop(MF, None)
        mf.version = 2
        m2 = importlib.import_module(MF)
        stale_before_inv = (m2.ver == 1 and mf.builds == 1)
        importlib.invalidate_caches()
        sys.modules.pop(MF, None)
        m3 = importlib.import_module(MF)
        class NoInv:
            def find_spec(self, fullname, path=None, target=None):
                return None
        ni = NoInv()
        sys.meta_path.insert(0, ni)
        try:
            importlib.invalidate_caches()
        finally:
            if ni in sys.meta_path:
                sys.meta_path.remove(ni)
        return stale_before_inv and m1.ver == 1 and m3.ver == 2 and mf.builds == 2 and mf.inv_calls >= 1
    finally:
        sys.meta_path[:] = saved
        sys.modules.pop(MF, None)

def check_meta_path_removal_stops_lookup():
    calls = {'n': 0}
    def make():
        calls['n'] += 1
        return importlib.util.spec_from_loader(NOH, SimpleLoader(log))
    finder.specs[NOH] = make
    sys.meta_path.remove(finder)
    err = None
    try:
        importlib.import_module(NOH)
    except ImportError as exc:
        err = type(exc)
    sys.meta_path.insert(0, finder)
    m = importlib.import_module(NOH)
    return err is ModuleNotFoundError and calls['n'] == 1 and m.__name__ == NOH

log = []
finder = MainFinder()

CHECKS = [
    ('package_submodule_search_path', check_package_submodule_search_path),
    ('get_filename_auto_origin_file', check_get_filename_auto_origin_file),
    ('explicit_origin_no_file', check_explicit_origin_no_file),
    ('finder_chain_fallthrough_order', check_finder_chain_fallthrough_order),
    ('create_pre_attrs_preserved', check_create_pre_attrs_preserved),
    ('from_import_cache_semantics', check_from_import_cache_semantics),
    ('failed_create_no_negative_cache', check_failed_create_no_negative_cache),
    ('partial_exec_fresh_retry', check_partial_exec_fresh_retry),
    ('invalidate_caches_memo_reset', check_invalidate_caches_memo_reset),
    ('meta_path_removal_stops_lookup', check_meta_path_removal_stops_lookup),
]

saved_meta = list(sys.meta_path)
orig_meta_id = id(sys.meta_path)
results = []
sys.meta_path.insert(0, finder)
try:
    for key, fn in CHECKS:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((key, ok))
finally:
    sys.meta_path[:] = saved_meta
    for k in list(sys.modules):
        if k.startswith(PFX):
            sys.modules.pop(k, None)

clean_ok = (sys.meta_path == saved_meta and id(sys.meta_path) == orig_meta_id and not any(k.startswith(PFX) for k in sys.modules))
if len(results) != 10 or not all(v is True for _, v in results) or not clean_ok:
    if not clean_ok:
        print('FAILED cleanup')
    for k, v in results:
        if v is not True:
            print('FAILED ' + k)
    sys.exit(1)

for k, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
package_submodule_search_path=true
get_filename_auto_origin_file=true
explicit_origin_no_file=true
finder_chain_fallthrough_order=true
create_pre_attrs_preserved=true
from_import_cache_semantics=true
failed_create_no_negative_cache=true
partial_exec_fresh_retry=true
invalidate_caches_memo_reset=true
meta_path_removal_stops_lookup=true
```

前三项把包路径与 origin 元数据讲透。`package_submodule_search_path=true` 用 `is_package` 参数为 True 创建父包：导入后 `submodule_search_locations` 是 list、模块有 `__path__`、`__package__` 等于包全名自身（普通顶级模块则是空串）；导入子模块时 `find_spec` 收到的 `path` 非 None（`path is None` 记录为 False），子模块 `__package__` 为父包名，且导入完成后父包上的同名属性 `sub` 自动指向子模块实例。`get_filename_auto_origin_file=true` 与 `explicit_origin_no_file=true` 是实测出的反直觉对照：只在 `spec_from_loader` 的 `origin` 参数显式传入字符串 "mem://v/mod.py" 时，`spec.origin` 是这个字符串，但 `has_location` 实测仍为 **False**、模块仍无 `__file__`；而当 loader 定义了 `get_filename` 方法且 `origin` 参数省略（None）时，系统调用 `loader.get_filename(name)` 自动得到路径 origin 并令 `has_location` 变为 True，模块 `__file__` 精确等于该路径。若在显式 origin 基础上手动设 `sp.has_location = True`，`__file__` 也会按该 origin 写入。可见写 `__file__` 看的是 `spec.has_location` 开关，不是 `origin` 是否非 None。

接下来两项看查找器接力与对象复用。`finder_chain_fallthrough_order=true` 在主 finder 前面临时插入一个对测试名返回 None 的上游 finder：导入时共享顺序列表精确为 `["first_none:<name>", "main_find:<name>"]`，随后才进入 create 与 exec；检查完移除上游 finder 并做切片恢复。`create_pre_attrs_preserved=true` 的 `create_module` 返回预挂 `pre = 123` 的普通模块，`exec_module` 里立即读到 `pre == 123` 并补 `post = 456`，最终模块保持同一对象且 `__spec__.name` 正确。`from_import_cache_semantics=true` 验证 `from <name> import answer as a, label as b` 在受控空命名空间里分别绑定 42 和 `"dt_ok"`；对顶级模块 `__import__(name, fromlist=("answer",))` 与普通 `__import__(name)` 返回的都是模块对象本身（区别于包场景下不带 fromlist 返回顶层包），且 `exec_module` 总执行次数仍为 1。

中间两项揭示失败发生在不同阶段时的对象命运。`failed_create_no_negative_cache=true` 让 `create_module` 每次抛 `ValueError("create_boom")`：连续两次导入都抛 `ValueError`（原类型原消息），create 计数为 2、exec 计数为 0、名字始终不在 `sys.modules`——模块对象还没造出来就失败了，导入系统不做负缓存。`partial_exec_fresh_retry=true` 让第一次 `exec_module` 先写 `module.a = 1`、把对象存进外部列表留证再抛 `KeyError("k_missing")`：外层捕获 `KeyError` 且缓存无残留；第二次重试成功写入 `a = 2, b = 3` 后，返回模块与旧半成品不是同一实例（`is not`），旧半成品仍保留 `a == 1` 未被修补，新模块拿到干净的 `a == 2`、`b == 3`，exec 尝试次数恰为 2。

最后两项演示缓存层级与钩子即时生效。`invalidate_caches_memo_reset=true` 中 `MemoFinder` 把 spec 缓存在自己的 `memo` 字典里：首导后手动 pop 掉 `sys.modules` 键并改内部版本号为 2，再 import 拿到的 `ver` 仍是 1（`builds` 只有 1），因为 finder 直接返回了缓存的旧 spec（绑定旧版本 loader）；随后调用 `importlib.invalidate_caches()` 清空 memo，再 pop 模块缓存重导就拿到 `ver == 2`、`builds == 2`。同一项还临时插入一个未实现 `invalidate_caches` 方法的 finder 再调 invalidate，确认未实现该可选方法不会报错。`meta_path_removal_stops_lookup=true` 把已注册名字的 finder 从 `sys.meta_path` 中 remove 后导入同名新模块：抛 `ModuleNotFoundError` 且 finder 构造 spec 次数为 0；重新 insert 回去后立即导入成功、计数变 1，证明 `sys.meta_path` 是按列表当前内容实时生效的。

## 注意事项与适用边界

- 自定义 finder 必须只对专属前缀或白名单内的模块名返回 spec，其余一律返回 None，避免拦截标准库懒加载并污染查找日志。
- 挂载 `sys.meta_path` 钩子必须在 `try/finally` 中用切片赋值原地恢复（如 `sys.meta_path[:] = saved`），并清理测试模块的缓存键。
- 普通鸭子 loader 只写 `exec_module` 会在创建阶段抛 `ImportError`；继承 `importlib.abc.Loader` 可继承默认返回 None 的 `create_module`。
- 纯内存模块默认没有 `__file__`，显式传 `origin` 也不会自动开启 `has_location`；业务侧应先用 `getattr(mod, "__file__", None)` 判断。

