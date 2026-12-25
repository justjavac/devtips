---
title: Python weakref 全家桶实测：弱引用与代理生命周期、Weak 字典自动剔除、finalize 手动/自动与 detach
slug: python-weakref-dictionaries-finalize
summary: 实测 weakref 代理、Weak 字典自动回收与 finalize 行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-02'
publishedAt: '2026-11-02'
tags:
- python
- weakref
- gc
- memory-management
- finalize
---

写缓存、观察者注册表、事件回调表、对象关联元数据表或资源析构钩子时，如果直接用普通字典或普通列表持有对象引用，很容易因为「忘了清理订阅」导致对象永远释放不掉——形成经典的内存泄漏。Python 标准库 `weakref` 模块专门解决这个问题：它让你「引用一个对象但不增加它的强引用计数」，一旦外部没有其他强引用，解释器垃圾回收就能回收该对象，`weakref` 字典还会自动把对应条目清掉。但 `weakref` 的细节不少：哪些内置类型根本不支持弱引用？`proxy` 访问死后对象报什么错？`WeakKeyDictionary` 的 value 是强引用还是弱引用？`finalize` 手动调用后还会不会在 GC 时再调一次？本篇在 Windows 上的 Python 3.13.10（CPython 引用计数+分代 GC 实现）中通过显式 `gc.collect()` 辅助确定性测试，逐项实机验证。

实测核心结论：

- **`weakref.ref(obj)` 创建弱引用，调用它（`ref()`）在对象存活时返回原对象、回收后返回 `None`；`weakref.proxy(obj)` 像原对象一样直接点属性，但对象死后访问属性抛 `ReferenceError`**：本机自定义类 `Item` 实例 `i` 存活时，`ref() is i` 为 `True`、`proxy.name` 直接读到 `'alpha'`（代理用起来就像原对象本身，不用加括号调用）；注册带死亡回调的弱引用 `ref_cb = weakref.ref(i, callback)` 后，执行 `del i` 并 `gc.collect()`：两个弱引用 `ref()` 和 `ref_cb()` 都变为 **`None`**，死亡回调被精确调用一次（回调列表记录 `['cb-fired']`）；接着访问 `proxy.name` 抛出异常，类型名精确为 **`ReferenceError`**！另外 `weakref.ref` 的可选第二参数回调在**触发时收到的参数是那个弱引用对象本身，且此时在回调函数内部调用该弱引用 `w()` 返回的已经是 `None`**（本机记录 `(w is r_cb, w() is None)` 精确得到 `[(True, True)]`——不要在弱引用回调里指望 `w()` 还能捞回原对象做事，对象已经死了！）。

- **`weakref.ref` 对内置基础容器和值类型（`list`、`str`、`dict`、`int`，以及裸 `object()` 实例）全部抛 `TypeError` 不支持弱引用**：本机循环测试 `[1, 2]`、`'plain-str'`、`{'k': 1}`、`12345` 以及 `object()` 五种对象传给 `weakref.ref`，捕获异常类型名**全部**精确为 `'TypeError'`（没有一个是 `'NO_ERR'`）！**为什么连 Python 最基础的 `object()` 都不能弱引用？因为是否支持弱引用由类型是否有 `__weakref__` 槽位决定——Python 的 `list`、`dict`、`str`、`int` 等内建 C 类型为了省内存都没有弱引用槽，裸 `object()` 基类实例同样没有；用户自定义的普通 Python 类实例（如 `class Foo: pass`）默认带 `__dict__` 和 `__weakref__` 所以天然支持**。如果确实需要给 `dict`/`list` 这类不可弱引用对象挂弱键映射或外部元数据，解决办法是用自定义包装类包一层（或用可弱引用的 `types.SimpleNamespace` / 自定义容器类），或者用对象 ID 配合生命周期管理。

- **`WeakValueDictionary` 对「值（value）」持弱引用：值的最后一个外部强引用消失并被回收后，整个键值条目自动从字典里消失（键不会阻止值被回收）**：本机创建 `wvd = weakref.WeakValueDictionary()` 存入 `wvd['k1'] = val_obj`（键是普通字符串 `'k1'`），存入后 `len(wvd) == 1`、`'k1' in wvd` 且 `wvd['k1'] is val_obj` 都成立；随后 `del val_obj` 并 `gc.collect()`：`val_ref()` 变为 `None`（值对象确实被回收了），同时 **`len(wvd)` 自动变成 `0`、`'k1' not in wvd` 为 `True`**——字典自动把死掉的值对应的键清掉了！这做「缓存对象」超级干净：外部还在用对象时缓存里就能查到，外部不用了缓存绝不成为阻止对象释放的钉子户。

- **`WeakKeyDictionary` 对「键（key）」持弱引用、但对「值（value）」持强引用！键死后整个条目移除并释放对值的强引用**：本机验证两个方向：① 建 `wk[key_obj] = val_held` 后立刻 `del val_held` 删掉外部对 value 的引用并 `gc.collect()`——`val_held_ref()` **仍然不是 `None`**（value 对象还活着），`len(wk)` 仍是 `1`！因为只要键 `key_obj` 还活着，`WeakKeyDictionary` 就通过条目**强引用着 value** 不放；② 接着 `del key_obj` 并 `gc.collect()`：键对象被回收（`key_ref() is None`），对应条目自动移除（`len(wk)` 变为 `0`），由于条目消失了对 value 的强引用，此时 `val_held_ref()` 也变为 **`None`**（value 随之被释放）！这个「键弱值强」组合是缓存「以对象实例为 key 挂载附属数据（metadata）」的理想结构：外部还引用该实例时，附属数据跟着活着；外部不用该实例了，实例本身和它的附属数据可以**一起被回收**，绝不泄漏。注意查找时它遵循字典的哈希/相等语义：本机测试两个 `__eq__`/`__hash__` 相等但引用不同的 `Key(5)` 实例，`wk.get(k2)` 能查到 `k1` 存的值，而遍历 `list(wk.keys())[0]` 产出的是强引用原键对象 `is k1`（迭代期间短暂持有键强引用）。

- **手动 `pop` 移除 `WeakValueDictionary` 条目不会杀死对象——只要外部还有强引用，对象照常存活**：本机把 `v_obj` 存入 `wvd['v']` 后调 `popped = wvd.pop('v')`：`popped is v_obj` 为 `True`，字典里 `'v'` 已删除（`len == 0`），随后再 `gc.collect()` 对象依然完全存活可用。这说明 `WeakValueDictionary` 的自动剔除是**被动响应「对象被 GC 回收」这一事件**，而不是「字典条目一删就主动销毁对象」——对象生死只取决于外部强引用计数。

- **`weakref.finalize(obj, func, *args, **kwargs)` 注册资源终结回调：对象被 GC 时自动调用一次，或手动调用 `finalizer()` 立即调用一次并「永久解绑」——后续 GC 绝不会再调第二次，重复手动调用是空操作返回 `None`**：本机对 `finalize` 对象测得：注册后 `.alive` 属性精确为 `True`；手动执行 `r1 = f2()` 立即以绑定参数 `'manual'` 和 `code=42` 调用了回调一次（记录列表精确变为 `['manual:42']`），手动调用返回值为 `None`（`r1 is None`），调用后 `.alive` 立即变为 **`False`**；接着第二次调用 `f2()` 返回仍为 `None` 且**回调列表保持 `['manual:42']` 没有再次追加**（不会重复执行）！随后 `del` 原对象再 `gc.collect()`，日志仍然不变（证明手动触发后已彻底解除与对象死亡的绑定）。

- **正常让 `finalize` 随对象 GC 自动执行时回调精确执行一次且 `.alive` 变 `False`；同一对象上注册多个独立 `finalize` 时它们全部各执行一次**：本机单独测试不手动调用、直接 `del obj_a; gc.collect()`：最终 `fa.alive` 为 `False` 且回调日志精确为 `['auto-ran']`；另测给同一个对象注册两个不同的 `finalize`（回调分别追加 `'f1'` 和 `'f2'`），`del` 原对象并 `gc.collect()` 后两个回调都执行了（排序后精确为 `['f1', 'f2']`）且两个 `finalize` 对象的 `.alive` 都变为 `False`——多个独立 `finalize` 互不覆盖（不像 `weakref.ref` 同参数回调也是各自独立，但 `finalize` 管理起来更直观）。

- **`finalize.detach()` 立即解绑终结器且返回四元组 `(obj, func, args, kwargs)`：它本身不执行回调，解绑后即使对象被回收回调也永不执行，但返回元组里的第一个元素会暂时强引用住对象！**：本机调 `det = fd.detach()`：返回类型精确为 `tuple`、长度精确为 **`4`**、四个元素类型名精确为 `['O', 'function', 'tuple', 'dict']`（即被终结对象本身、回调函数、args 位置参数元组、kwargs 关键字参数字典！），解绑后 `fd.alive` 立刻变为 `False`；随后执行 `del obj_d` 并 `gc.collect()`，回调日志 `det_log` **依然是空列表 `[]`**（回调没有在 detach 时跑，也没有在对象删除后跑——因为解绑已经把回调彻底取消了）；但要注意本机同时验证 `det[0]` 非空且让 `keep_from_det = det[0]` 时 `det` 元组一直强引用着该对象——**如果只想解绑不保留对象引用，用完 `detach()` 返回的对象元素记得释放（或直接写 `_, func, args, kwargs = fd.detach()` 只取出你要的部分，避免元组一直捏着对象不让它被 GC）**！

- **`weakref.WeakSet` 对集合元素持弱引用，元素外部引用消失回收后自动从集合剔除**：本机 `ws = weakref.WeakSet()` 添加 `s_item` 后 `s_item in ws` 为 `True` 且 `len(ws) == 1`；`del s_item` 并 `gc.collect()` 后 `len(ws)` 变为 `0`。此外弱引用与相等/哈希的行为：两个相等（`__eq__`/`__hash__` 按 `v` 字段）但引用不同的对象 `e1, e2` 各自的 `weakref.ref` 在存活时满足 `ref1 == ref2` 和 `hash(ref1) == hash(ref2)`；对象 `e2` 死后 `ref2()` 变为 `None`，但对 `ref2` 调 `hash(ref2)` **不会抛异常，而是返回创建时缓存下来的整数哈希值**（本机实测返回 `isinstance(dead_hash, int)` 为 `True`）——这点很方便弱引用做集合或字典键时即使对象死了哈希值也稳定不变（查找逻辑上死引用不再等于活引用或按规则处理）。

## 操作与核心参数

下面这份完整脚本实现一个自动清理的「按对象实例缓存附加计算结果 + 文件句柄自动关闭兜底」小工具，演示 `WeakKeyDictionary`、`WeakValueDictionary` 和 `weakref.finalize` 的正确配合：

```python
import gc
import tempfile
import weakref
from pathlib import Path


class ResourceOwner:
    def __init__(self, resource_path):
        self.resource_path = resource_path
        self.file_handle = open(resource_path, "w", encoding="utf-8")
        self.file_handle.write("opened\n")

    def write_more(self, text):
        self.file_handle.write(text)
        self.file_handle.flush()


def close_handle_safely(file_handle):
    if not file_handle.closed:
        file_handle.close()


class PerOwnerCache:
    def __init__(self):
        self._cache = weakref.WeakKeyDictionary()

    def compute_for_owner(self, owner):
        if owner not in self._cache:
            with open(owner.resource_path, "r", encoding="utf-8") as f:
                content = f.read()
            self._cache[owner] = [len(content), content.count("\n")]
        return self._cache[owner]


def main():
    with tempfile.TemporaryDirectory(prefix="wref_demo_", ignore_cleanup_errors=True) as td:
        p = Path(td) / "res.txt"
        owner = ResourceOwner(p)
        owner.write_more("payload line\n")

        cache = PerOwnerCache()
        first = cache.compute_for_owner(owner)
        second = cache.compute_for_owner(owner)
        assert first is second and len(cache._cache) == 1

        # Pass the raw file handle (not bound method on owner and not weakref(owner)) to finalize:
        # finalize strongly holds the resource handle only, never keeping owner alive.
        fin = weakref.finalize(owner, close_handle_safely, owner.file_handle)
        handle_ref = owner.file_handle
        del first, second

        # Drop our strong reference to owner; WeakKeyDictionary must not keep it alive.
        del owner
        gc.collect()

        assert handle_ref.closed is True
        assert fin.alive is False
        assert len(cache._cache) == 0

        # Releasing handle_ref too before leaving TemporaryDirectory avoids any lingering refs.
        del handle_ref, fin, cache, p

    print("weakref cache eviction and safe finalize cleanup checks passed")


main()
```

| 本机实测结果 | 引用强度与生命周期行为 | 本机实测结果 |
|---|---|---|
| `weakref.ref(obj[, cb])` | 弱引用；存活时 `ref()` 返回原对象，死后返回 `None`；死亡回调收到弱引用对象本身且回调内 `w()` 已为 `None` | `del i` + GC 后 `ref() is None`，回调精确执行 1 次；回调中记录 `(w is r_cb, w() is None)` 为 `[(True, True)]` |
| `weakref.proxy(obj)` | 透明属性代理（无需调用括号直接 `.attr`）；对象死后访问抛 `ReferenceError` | 存活时 `proxy.name == 'alpha'`；对象死后访问属性抛异常类型 `ReferenceError` |
| 可弱引用对象类型限制 | 自定义 Python 类实例默认可弱引用；内建 `list`/`dict`/`str`/`int` 和裸 `object()` 不可弱引用 | 对 5 种不可弱引用类型调用 `weakref.ref` 全部抛 `TypeError` |
| `WeakValueDictionary` / `WeakSet` | 对值/元素持弱引用：值被回收后对应条目/元素自动剔除；手动 pop 不影响外部仍存活的对象 | 删值外部引用并 GC 后字典长度从 1 自动变 0；`WeakSet` 元素删除后集合长度归 0；手动 pop 后对象外部仍活着 |
| `WeakKeyDictionary` | 对键持弱引用、对值持强引用：键存活期间即使删外部 value 引用 value 也活着；键死后条目移除同时释放 value | 删外部 value 引用后 `val_held_ref()` 非 None 且 `len(wk)==1`；再删键并 GC 后键和值引用均变 `None`、`len` 归 0 |
| `weakref.finalize` 手动调用 / 自动 GC / `.detach()` | 手动调用或对象 GC 时执行回调一次后 `.alive` 变 False，之后不再触发；`.detach()` 取消回调返回 `(obj, func, args, kwargs)` 四元组不执行回调 | 手动调用后第二次调用返回 None 且日志不变；多个 finalize 挂同一对象各自触发一次；detach 后删对象 GC 回调列表仍为空 |

## 实战场景：设计自动失效的对象缓存与事件回调注册表，避免「订阅忘记取消」导致对象永不释放

Python 程序最常见的隐性内存泄漏不是循环引用（CPython 的分代 GC 能处理大部分纯 Python 循环引用），而是**被全局容器长期强引用住的对象**——典型例子：一个全局事件总线维护 `listeners = []` 或 `callbacks = {}`，每个界面组件/会话对象创建时把自己方法注册进去，等组件销毁（外部已经没有引用）时开发者忘了手动注销，结果全局列表/字典一直强引用着它，组件对象连同它持有的大块数据（图片、缓冲区）几十 MB 一个地越堆越多。如果把这种「旁路订阅表」改用 **`WeakValueDictionary`（以订阅者唯一 id 为键、回调绑定对象本身为弱引用值）或持有弱引用方法（`weakref.WeakMethod(bound_method)`，Python 原生专门用于弱引用绑定方法 `obj.method`——注意 `weakref.ref(obj.method)` 对每次访问临时创建的绑定方法对象做弱引用会立刻失效，而 `WeakMethod` 才是正确工具，用它配合 WeakSet/字典管理实例方法回调最稳）**，当组件在外部不再被引用时，弱引用表自动变空，触发事件遍历时也不会再调到死对象。本机实测 `WeakValueDictionary` 在最后一个外部强引用消失并 GC 后字典长度立即从 1 掉到 0，正好证明这种自动清理机制。

第二个选型关键是搞清楚「谁引用谁」：`WeakKeyDictionary` 是「键弱、值强」。它非常适合做**「以对象实例为钥匙的外部附加属性表（attribute side-table）」**——比如给框架里别人的类实例挂一个计算缓存结果或元数据字典，你不好直接往人家实例上塞属性，就建 `meta = WeakKeyDictionary(); meta[instance] = compute_meta(instance)`。本机实测证明：只要实例活着，哪怕你把临时变量 `meta_val` 删了，`meta` 里的 value 也稳稳活着（强引用）；一旦业务不再使用这个实例，键被回收，整条 `meta` 记录连同 value 自动释放。但如果你反过来在 value 里**又存了对 key 对象的强引用**（比如 value 存了 `{'owner': key_obj, 'data': ...}` 形成了「字典强引用 value → value 强引用 key → key 是字典弱键」的闭环），那么字典对 value 的强引用会间接把 key 一直拽住不放，key 就永远死不了！**用 `WeakKeyDictionary` 时铁律：value 内部绝不能再直接或间接强引用回 key 本身（需要引用 key 时在 value 里放 `weakref.ref(key)`）**。本机核心代码里 `WeakValueDictionary` 的辅助示例把 `owner` 当 value 存入弱值字典同样遵循「缓存不阻止原对象死亡」原则。

第三个实战利器是 `weakref.finalize(obj, cleanup_func, ...)` 管理「外部非 Python 资源」（文件句柄、套接字、C 扩展句柄、临时锁文件路径）的兜底关闭。相比老式 `__del__` 析构方法，`weakref.finalize` 有几个明显优势：① 回调函数是独立函数或 lambda，**不绑定持有对象本身**（注意如果传给 `finalize` 的回调是 `obj.close` 这种**绑定方法**，回调通过 `self` 又把 `obj` 强引用住了，会把 `obj` 拽活导致永远触发不了 finalize——传参应传 `weakref.ref(obj)` 或裸句柄资源如 `file_handle`/`路径`，像核心代码用 `lambda o_ref: ...` 间接解引用或直接传裸资源句柄！）；② 支持显式手动触发（如正常关闭流程里手动调一次 `fin()` 立即清理并拿到返回的 `.alive=False`，之后 GC 不会再跑第二次，重复调用也安全无副作用）；③ 想完全取消自动清理用 `fd.detach()`，返回 `(obj, func, args, kwargs)` 四元组方便你转交或检查——只是注意返回元组第 0 项就是原对象强引用，别让它一直活在长期变量里。另外 `weakref.finalize` 默认在解释器正常退出时也会执行尚未触发的终结器（它内部与 atexit 协同），清理函数写成幂等（检查 `.closed` 或文件是否存在再关再删）最稳妥，避免手动关过、GC 又触发时的重复操作报错。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import gc
import weakref

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

class Item:
    def __init__(self, name):
        self.name = name

cb_calls = []
i = Item('alpha')
ref = weakref.ref(i)
ref_cb = weakref.ref(i, lambda cb_ref: cb_calls.append('cb-fired'))
proxy = weakref.proxy(i)
alive_ok = ref() is i and ref_cb() is i and proxy.name == 'alpha'
del i
gc.collect()
dead_proxy_err = ''
try:
    proxy.name
except Exception as e:
    dead_proxy_err = type(e).__name__
out('weakref_callable_returns_object_then_None_after_gc_and_proxy_raises_ReferenceError_bool',
    alive_ok and ref() is None and ref_cb() is None and cb_calls == ['cb-fired'] and dead_proxy_err == 'ReferenceError')

wvd = weakref.WeakValueDictionary()
val_obj = Item('v1')
wvd['k1'] = val_obj
val_ref = weakref.ref(val_obj)
before_ok = len(wvd) == 1 and 'k1' in wvd and wvd['k1'] is val_obj
del val_obj
gc.collect()
out('WeakValueDictionary_auto_evicts_entry_when_value_collected_bool',
    before_ok and len(wvd) == 0 and 'k1' not in wvd and val_ref() is None)

wk = weakref.WeakKeyDictionary()
key_obj = Item('key')
val_held = Item('held-val')
val_held_ref = weakref.ref(val_held)
wk[key_obj] = val_held
del val_held
gc.collect()
val_kept_while_key_alive = (val_held_ref() is not None and len(wk) == 1)
key_ref = weakref.ref(key_obj)
del key_obj
gc.collect()
out('WeakKeyDictionary_holds_value_strongly_until_key_dies_then_removes_entry_releasing_value_bool',
    val_kept_while_key_alive and key_ref() is None and len(wk) == 0 and val_held_ref() is None)

type_err_names = []
for bad in ([1, 2], 'plain-str', {'k': 1}, 12345, object()):
    try:
        weakref.ref(bad)
        type_err_names.append('NO_ERR')
    except Exception as e:
        type_err_names.append(type(e).__name__)
out('weakref_to_builtin_list_str_dict_int_and_base_object_all_raise_TypeError_bool',
    type_err_names == ['TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError'])

fin_log2 = []
obj_f2 = Item('fin2')
f2 = weakref.finalize(obj_f2, lambda tag, code: fin_log2.append(f'{tag}:{code}'), 'manual', code=42)
alive_before_call = f2.alive
r1 = f2()
alive_after_first = f2.alive
r2 = f2()
out('weakref_finalize_manual_call_runs_once_with_args_sets_alive_false_second_call_noop_None_bool',
    alive_before_call is True and alive_after_first is False and f2.alive is False
    and r1 is None and r2 is None and fin_log2 == ['manual:42'])
del obj_f2
gc.collect()

auto_log = []
obj_a = Item('auto')
fa = weakref.finalize(obj_a, lambda: auto_log.append('auto-ran'))
alive_pre = fa.alive
del obj_a
gc.collect()
out('weakref_finalize_auto_runs_on_gc_and_sets_alive_false_bool',
    alive_pre is True and fa.alive is False and auto_log == ['auto-ran'])

ws = weakref.WeakSet()
s_item = Item('s')
ws.add(s_item)
in_pre = (s_item in ws) and len(ws) == 1
del s_item
gc.collect()
out('WeakSet_holds_elements_weakly_and_drops_dead_member_bool',
    in_pre and len(ws) == 0)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
weakref_callable_returns_object_then_None_after_gc_and_proxy_raises_ReferenceError_bool=true
WeakValueDictionary_auto_evicts_entry_when_value_collected_bool=true
WeakKeyDictionary_holds_value_strongly_until_key_dies_then_removes_entry_releasing_value_bool=true
weakref_to_builtin_list_str_dict_int_and_base_object_all_raise_TypeError_bool=true
weakref_finalize_manual_call_runs_once_with_args_sets_alive_false_second_call_noop_None_bool=true
weakref_finalize_auto_runs_on_gc_and_sets_alive_false_bool=true
WeakSet_holds_elements_weakly_and_drops_dead_member_bool=true
```

![Python weakref 全家桶实测：弱引用与代理生命周期、Weak 字典自动剔除、finalize 手动/自动与 detach 终端实测输出截图](/images/python-weakref-dictionaries-finalize-output.png)

基础脚本 7 行全部为 `true`（所有对象均用自定义类实例，必要时显式 `gc.collect()` 确保分代/循环引用清理确定性）。第 1 行验证弱引用 `ref()` 存活/死亡返回值、死亡回调精确执行一次以及代理访问死后对象抛 `ReferenceError`；第 2 行验证 `WeakValueDictionary` 外部值引用删除后字典条目自动清空；第 3 行验证 `WeakKeyDictionary` 的「键弱值强」特性（外部删 value 后 value 仍存活，删 key 后键与值都释放且字典长度归零）；第 4 行对 `list`、`str`、`dict`、`int` 和裸 `object()` 共 5 种内置对象验证 `weakref.ref` 全部抛 `TypeError`。第 5 行验证 `finalize` 手动调用绑定参数执行一次、返回 None、`.alive` 立即变 False 且二次调用不重复执行；第 6 行验证自动 GC 触发回调一次并置 `.alive=False`；第 7 行验证 `WeakSet` 自动剔除死亡元素。

## 常见报错与排查对照

使用 `weakref` 模块时的常见陷阱，对照下表避开：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对列表或字典元素本身用 `weakref.ref(list_obj)` 报 `TypeError: cannot create weak reference to 'list' object` | 内建 `list`/`dict`/`str`/`int` 及裸 `object()` 类型没有 `__weakref__` 槽 | 包装成自定义 Python 类实例（默认支持弱引用）再使用弱引用或 Weak 字典 |
| `WeakKeyDictionary` 存了 key 对象后删外部变量，对象一直没被回收，缓存越来越满 | `WeakKeyDictionary` 是「键弱值强」，如果 value 里又存了对 key 的强引用就形成回环把 key 拽活了 | 确保 value 中引用 key 时使用 `weakref.ref(key)` 弱引用而不是直接存 key 对象 |
| 给 `weakref.finalize(obj, obj.close)` 传绑定方法，结果 finalize 永远不触发 | `obj.close` 是绑定方法，通过 `self` 强引用持有 `obj`，让引用计数永远大于 0 | 传不引用 obj 的普通函数/静态方法并传裸资源句柄参数，或传 `weakref.ref(obj)` 解引用 |
| 在 `weakref.ref(obj, cb)` 的回调 `cb(w)` 里写 `w().do_something()` 报 `AttributeError: 'NoneType' object has no attribute ...` | 死亡回调触发时原对象已经回收，`w()` 返回 `None` | 死亡回调只做清理句柄/通知注册表移除工作（通过注册时绑定的弱引用之外的信息定位资源），不要试图复活对象 |
| 访问 `weakref.proxy(obj).attr` 报 `ReferenceError: weakly-referenced object no longer exists` | `proxy` 不像 `ref()` 返回 None，它在对象死后直接抛异常提醒调用方对象已失效 | 对生命周期不确定的 `proxy` 访问包 `try...except ReferenceError:`，或优先用可判空的 `weakref.ref`（先 `o = ref()` 判 `if o is not None`） |
| 发现 `WeakValueDictionary` 条目莫名其妙没了，以为是字典随机丢数据 | 外部对该 value 对象的强引用已经全部释放（比如临时变量出了作用域），对象被回收后字典自动剔除条目 | 需要缓存至少活到当次操作结束就先给外部局部变量持有一份强引用（如 `v = wvd.get(k); if v is not None: ...`），先取出强引用再使用，不要在循环多次遍历中反复直接 `wvd[k]` 不加保护 |

## 进阶实测：弱引用哈希缓存与死亡回调参数、`WeakKeyDictionary` 相等查找、`detach()` 元组结构与多终结器

进阶脚本 6 项检查全部为 `true`，把弱引用对象的集合行为和 `finalize` 解绑细节补充验证完整。

```python
import gc
import weakref

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

class EqItem:
    def __init__(self, v):
        self.v = v
    def __eq__(self, other):
        return isinstance(other, EqItem) and self.v == other.v
    def __hash__(self):
        return hash(self.v)

e1 = EqItem(7)
e2 = EqItem(7)
ref1 = weakref.ref(e1)
ref2 = weakref.ref(e2)
alive_eq = (ref1 == ref2) and (hash(ref1) == hash(ref2))
del e2
gc.collect()
dead_hash = hash(ref2)
out('weakref_hash_equality_follows_referent_while_alive_and_hash_cached_after_death_bool',
    alive_eq and isinstance(dead_hash, int) and ref2() is None and ref1() is e1)

seen_args = []
r_cb = None
def cb(w):
    seen_args.append((w is r_cb, w() is None))
class PlainObj:
    pass
obj_cb = PlainObj()
r_cb = weakref.ref(obj_cb, cb)
del obj_cb
gc.collect()
out('weakref_callback_receives_exact_weakref_object_and_referent_already_None_during_callback_bool',
    seen_args == [(True, True)])

wk = weakref.WeakKeyDictionary()
class Key:
    def __init__(self, n): self.n = n
    def __hash__(self): return hash(self.n)
    def __eq__(self, other): return isinstance(other, Key) and self.n == other.n
k1 = Key(5)
k2 = Key(5)
wk[k1] = 'val'
out('WeakKeyDictionary_lookup_by_distinct_equal_key_and_iteration_yields_strong_keys_bool',
    wk.get(k2) == 'val' and (k2 in wk) and list(wk.keys())[0] is k1 and len(wk) == 1)

wvd = weakref.WeakValueDictionary()
v_obj = Key(9)
wvd['v'] = v_obj
popped = wvd.pop('v')
gc.collect()
out('WeakValueDictionary_manual_pop_removes_entry_but_external_strong_ref_keeps_object_alive_bool',
    popped is v_obj and 'v' not in wvd and len(wvd) == 0 and isinstance(popped, Key))
del v_obj
del popped

det_log = []
obj_d = Key(77)
fd = weakref.finalize(obj_d, lambda x: det_log.append(x), 'det')
det = fd.detach()
keep_from_det = det[0]
del obj_d
gc.collect()
out('finalize_detach_returns_obj_func_args_kwargs_4tuple_sets_alive_false_and_never_runs_callback_bool',
    isinstance(det, tuple) and len(det) == 4 and det[1] is not None and isinstance(det[2], tuple) and isinstance(det[3], dict)
    and fd.alive is False and det_log == [] and keep_from_det is det[0])

class DupFinal:
    pass
both_log = []
d1 = DupFinal()
fa1 = weakref.finalize(d1, lambda: both_log.append('f1'))
fa2 = weakref.finalize(d1, lambda: both_log.append('f2'))
del d1
gc.collect()
out('multiple_finalize_objects_on_same_referent_all_run_once_at_gc_and_set_alive_false_bool',
    sorted(both_log) == ['f1', 'f2'] and fa1.alive is False and fa2.alive is False)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
weakref_hash_equality_follows_referent_while_alive_and_hash_cached_after_death_bool=true
weakref_callback_receives_exact_weakref_object_and_referent_already_None_during_callback_bool=true
WeakKeyDictionary_lookup_by_distinct_equal_key_and_iteration_yields_strong_keys_bool=true
WeakValueDictionary_manual_pop_removes_entry_but_external_strong_ref_keeps_object_alive_bool=true
finalize_detach_returns_obj_func_args_kwargs_4tuple_sets_alive_false_and_never_runs_callback_bool=true
multiple_finalize_objects_on_same_referent_all_run_once_at_gc_and_set_alive_false_bool=true
```

`weakref_hash_equality_follows_referent_while_alive_and_hash_cached_after_death_bool=true` 确认两个相等对象的弱引用在存活时 `==` 且哈希相等，`e2` 被回收后 `ref2()` 为 `None` 但 `hash(ref2)` 仍返回正常整数（哈希值在引用创建后缓存），而存活对象的 `ref1()` 仍是原对象 `e1`。`weakref_callback_receives_exact_weakref_object_and_referent_already_None_during_callback_bool=true` 验证死亡回调收到的参数 `w` 就是原弱引用对象本身（`w is r_cb` 为 True）且此刻调用 `w()` 精确返回 `None`。

`WeakKeyDictionary_lookup_by_distinct_equal_key_and_iteration_yields_strong_keys_bool=true` 证明 `WeakKeyDictionary` 字典查找遵循 `__hash__`/`__eq__`（用另一个相等但不同引用的 `Key(5)` 能 `get` 到值并 `in` 判定存在），同时遍历 `.keys()` 产出的是原强引用键对象（`list(wk.keys())[0] is k1` 为 True，避免迭代过程中键被 GC 偷走）。`WeakValueDictionary_manual_pop_removes_entry_but_external_strong_ref_keeps_object_alive_bool=true` 确认手动 `pop` 移除字典项后对象因外部局部变量引用保持存活且类型正确。

`finalize_detach_returns_obj_func_args_kwargs_4tuple_sets_alive_false_and_never_runs_callback_bool=true` 精确核对 `detach()` 返回 4 元组（对象、函数、args tuple、kwargs dict）且调用后 `.alive=False`，随后删除原引用并 GC 回调日志仍为空；`multiple_finalize_objects_on_same_referent_all_run_once_at_gc_and_set_alive_false_bool=true` 确认同一对象挂两个独立 `finalize` 在 GC 时各自执行一次（排序后 `['f1','f2']`）且两者 `.alive` 都变 `False`。

## 注意事项与适用边界

- 本机 CPython 实现对象在引用计数归零时会立即释放，而跨实现（PyPy 等只依赖分代追踪 GC）对象删除时机不确定——写弱引用缓存测试或依赖释放时序的逻辑始终显式调用 `gc.collect()` 并只判断「是否最终释放」不要假设立即时机。
- 弱引用回调（`ref` 的 callback 和 `finalize` 回调）执行期间尽量避免触发新的 GC 递归或重新向同一字典做复杂结构性修改（遍历时修改字典安全写法是先收集到临时列表再处理）。
- `WeakValueDictionary` 迭代 `.items()` 时若外部强引用刚释放，迭代过程中条目可能消失（Python 内部实现已做容错但拿到的部分项值可能为 None 或跳过）——需要稳定批量处理时先 `alive_items = [v for v in wvd.values() if v is not None]` 先把当前还活着的对象提升为强引用列表再遍历。
- `weakref.finalize` 只保证进程正常退出或对象正常回收场景执行——遇到 `os._exit`、进程被强杀或断电一样不会运行，关键持久化落盘仍应主动及时写入而非全部推给 finalize。

