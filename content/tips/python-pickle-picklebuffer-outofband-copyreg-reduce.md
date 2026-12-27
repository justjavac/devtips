---
title: pickle 带外缓冲区 PickleBuffer 与归约重构陷阱实测
slug: python-pickle-picklebuffer-outofband-copyreg-reduce
summary: 实测 PickleBuffer 重放类型随 buffers 变化且只按顺序配对，并核归约与注册边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-15'
publishedAt: '2026-09-15'
tags:
- python
- pickle
- copyreg
- serialization
---

用协议 5 的 PickleBuffer 把大缓冲区放到字节流之外传输、用 __reduce__ 定制实例重构并用 copyreg 为非侵入式类注册归约函数，关键在于弄清回传配对规则与副作用边界。

很多开发者第一次看到 PickleBuffer 时，会以为只要对象外面套一层它，pickle.dumps 就会自动走零拷贝带外通道，或者以为反序列化回来的对象仍然是原来的缓冲区类型。本机 Python 3.13.10（Windows）实测把这几个直觉一次性推翻：第一，3.13 的最高协议号 HIGHEST_PROTOCOL 是 5，但默认协议号 DEFAULT_PROTOCOL 仍然是 4，直接对 PickleBuffer 调用不带 protocol 参数的 dumps 会在序列化阶段抛 PicklingError，消息提示它只能用协议 5 及以上处理；第二，buffer_callback 回调本身要求协议不低于 5，在 protocol 设为 4 却传回调参数时会直接抛 ValueError，连回调函数都不会执行一次；第三，只有被显式包进 PickleBuffer 的对象才会进入带外候选路径，裸的 bytes 与 bytearray 即使长达十万字节，也会原样内联进字节流，回调触发次数为 0，而裸的 memoryview 连默认序列化都过不去，直接抛 TypeError。这些不是边角怪癖，而是协议 5 在设计上有意把「普通不可变字节串」与「显式声明要共享的缓冲区视图」区分开来的结果：前者走紧凑内联编码避免额外对象分配，后者把缓冲区生命周期与主数据流解耦，方便交给共享内存、管道或套接字等外部通道搬运。

带外反序列化侧的细节比序列化侧更容易被误用。loads 的 buffers 参数接收的是一个可迭代对象，解释器每读到流里的一个外部缓冲区引用，就顺序消费迭代器里的下一个元素，它既不记录发送端某个缓冲区对应的哈希或名字，也不核对元素长度与原始声明是否一致。实测把两个独立缓冲区的重放列表逆序传入，loads 完全不报错，而是安静地把两段数据互换后塞进结果；反过来，少传一个缓冲区（或传空列表）会抛 UnpicklingError 提示外部缓冲区不足，而不传 buffers 参数时抛出的 UnpicklingError 文案又是另一种「流引用了带外数据但未给 buffers 参数」，尾部多塞一个用不到的缓冲区则会被直接忽略并正常返回结果。另一个反直觉点是返回元素的具体 Python 类型：在底层反序列化实现里，如果 buffers 里给的是 PickleBuffer 实例，反序列化出来就是 PickleBuffer；给 bytes 出来是 bytes；给 memoryview 或 bytearray 时出来统一是 memoryview 视图（bytearray 会被包成可写视图）。所以消费端拿到的到底是字节拷贝还是共享视图、后续能不能原地修改，取决于你在 buffers 里喂了什么，生产代码若对类型有假设就必须在重放后显式转换或校验。

自定义重构与第三方类归约同样有清晰的先后次序和全局副作用边界。__reduce__ 返回五元组时，第二个元素必须是元组（传列表会在 dumps 阶段直接抛 PicklingError），反序列化时先用 callable 加 args 构造对象——只要 callable 是目标类本身，它的 __init__ 就会真实再跑一遍，与默认 pickle 绕过 __init__ 分配空实例的行为截然不同；随后先消费 listiter 调用 append 填列表项，再消费 dictiter 调 __setitem__ 填键值，最后才处理 state：类若定义了 __setstate__ 就把 state 交给它处理，否则默认把字典 state 合并进实例的 __dict__。因此如果目标容器类没有 append 方法却被给了 listiter，会在填充阶段抛 AttributeError；没有 __setitem__ 而给了 dictiter 则抛 TypeError。至于 copyreg.pickle，它写入的是全局共享的 copyreg.dispatch_table，不仅 pickle 会查这张表，标准库 copy.copy 也会按同一张表走定制归约；它只对注册时的精确类型生效，子类不会继承表项，而且在注册阶段就会检查归约函数是否可调用，传字符串或整数等非 callable 当场抛 TypeError 且不会破坏旧表项。下文所有脚本与 coreCode 都只使用纯内存构造器与纯 Python 函数，绝不借 __reduce__ 执行 shell 命令或发起网络请求，并在 try/finally 里精确恢复全局表。

## 操作与核心参数

下面这段核心代码在同一进程里依次演示四组关键事实：先用 PickleBuffer 包 4 KB 数据走协议 5 带外序列化并观察线上字节长度，再用不同的 buffers 元素类型重放；随后演示逆序传 buffers 造成的静默内容对调，以及裸 memoryview 与协议 4 序列化 PickleBuffer 的报错类型；最后用演示类展示 copyreg 只作用于精确类型而子类仍走默认归约。

读输出时注意第一个数字：4 KB 负载对应的主数据流只有二十几个字节，回调收到的元素是 PickleBuffer、其 raw 视图类型是 memoryview；重放时给 bytes 副本得到 bytes，给原 PickleBuffer 列表得到 PickleBuffer，互换列表顺序后两段文本随之互换。末尾最后一行确认 copyreg.dispatch_table 在 finally 块执行后已经恢复到修改前的状态，没有把测试污染留给后续代码。

```python
import copyreg
import pickle

payload = bytes(range(256)) * 16
captured = []
wire = pickle.dumps({'buf': pickle.PickleBuffer(payload)}, protocol=5, buffer_callback=captured.append)
print('wire bytes:', len(wire), 'callback count:', len(captured), 'raw type:', type(captured[0].raw()).__name__)
as_bytes = pickle.loads(wire, buffers=[bytes(b.raw()) for b in captured])['buf']
as_pb = pickle.loads(wire, buffers=captured)['buf']
print('replay bytes type:', type(as_bytes).__name__, 'match:', as_bytes == payload)
print('replay PickleBuffer type:', type(as_pb).__name__, 'match:', bytes(as_pb.raw()) == payload)
as_pb.release()
pair_cb = []
pair_wire = pickle.dumps([pickle.PickleBuffer(b'FIRST'), pickle.PickleBuffer(b'SECND')], protocol=5, buffer_callback=pair_cb.append)
swapped = pickle.loads(pair_wire, buffers=[pair_cb[1], pair_cb[0]])
print('swapped buffers result:', [bytes(x.raw()).decode('ascii') for x in swapped])
for label, fn in [
    ('bare memoryview', lambda: pickle.dumps(memoryview(b'ab'), protocol=5)),
    ('proto4 PickleBuffer', lambda: pickle.dumps(pickle.PickleBuffer(b'ab'), protocol=4)),
]:
    try:
        fn()
    except Exception as exc:
        print(label, 'raises:', type(exc).__name__)

class DemoBase:
    def __init__(self, n):
        self.n = n

class DemoSub(DemoBase):
    pass

had_old = DemoBase in copyreg.dispatch_table
old_cb = copyreg.dispatch_table.get(DemoBase)
try:
    copyreg.pickle(DemoBase, lambda o: (str, ('N=' + str(o.n),)))
    b_out = pickle.loads(pickle.dumps(DemoBase(3)))
    s_out = pickle.loads(pickle.dumps(DemoSub(4)))
    print('copyreg Base ->', type(b_out).__name__, b_out, '| Sub ->', type(s_out).__name__, s_out.n)
finally:
    if had_old:
        copyreg.dispatch_table[DemoBase] = old_cb
    else:
        copyreg.dispatch_table.pop(DemoBase, None)
print('dispatch_table restored:', (DemoBase in copyreg.dispatch_table) == had_old)
```

| 本机实测行为与使用边界 | 默认值与在协议中的角色 | 本机实测行为与使用边界 |
|---|---|---|
| protocol 序列化协议版本参数选项 | 省略时默认仍为协议 4，协议 5 需显式指定 | PickleBuffer 必须协议不低于 5，省略 protocol 按 4 处理并抛 PicklingError |
| buffer_callback 带外回调函数 | 仅协议 5 及以上才支持的关键字回调参数 | 每遇到一个 PickleBuffer 调用一次并传入该对象，协议 4 传回调直接抛 ValueError |
| PickleBuffer.raw 底层视图方法 | 无参数，返回底层缓冲区的 memoryview 视图 | 每次调用返回新视图对象；包 bytes 时 readonly 为真，包 bytearray 时为假 |
| PickleBuffer.release 释放方法 | 无参数，释放该对象当前持有的底层缓冲区引用 | 重复调用幂等不报错；释放后调 raw 或再 dumps 均抛 ValueError |
| loads 的 buffers 重放参数 | 按顺序提供带外缓冲区数据来源的可迭代对象 | 元素类型决定返回元素类型；少给抛 UnpicklingError，多给尾部项静默忽略 |
| __reduce__ 五元组返回结构约定 | 依次为 callable、args、state、listiter、dictiter | args 必须是元组；先 append 列表项再写键值最后处理 state |
| copyreg.pickle 非侵入注册函数 | 接收目标类与归约函数并写入 dispatch_table | 只匹配精确类型不含子类；reducer 不可调用时注册当场抛 TypeError |

## 大缓冲区跨进程搬运与第三方容器接入实战

设想一个图像预处理或日志块聚合服务：主进程把若干原始像素块、索引字典和少量元数据打成一个 dict，通过本机管道或共享内存通道发给多个工作进程，数据块动辄几百 KB 到数 MB。如果直接 pickle.dumps，十万字节的裸 bytes 会整块内联进主字节流，拷贝开销和字节流体积同步膨胀，而且接收方无法区分哪些字段是真正需要共享的大块内存。把大块负载显式包成 PickleBuffer 并把 protocol 显式设为 5、同时挂上 buffer_callback 收集回调对象后，主字节流只剩二十几个字节左右，真实负载通过独立通道发送，接收端再用独立通道收集到的缓冲区列表作为 loads 的 buffers 参数重放。工程上必须在独立通道协议里同时写明消息序号与缓冲区序号，绝不能依赖带外流自己保证配对顺序。对于高频往返的服务，还建议在序列化端用计数器核对回调次数是否与预期缓冲区数一致，一旦发现裸 bytes 意外混进本应运行的带外字段导致主流突然膨胀，就能在第一现场抓到结构误用而不是等带宽打满再排查。

接收端要先把「来源可信与顺序一致」当成硬约束来设计：发送方按回调触发顺序写入独立通道，接收方按相同顺序收集，并在重放前核对收集到的缓冲区数量与业务协议声明的数量一致；如果业务只接受不可变字节或特定的可写视图，重放后立刻做一次显式转换，例如按约定取 bytes 或 memoryview，而不是猜测 loads 默认返回哪种类型。重放完成后如果接收方不再需要某个 PickleBuffer 包装对象，可以调用 release 释放它持有的引用，但要注意一旦对同一份字节流重复重放测试，就不能复用已被释放掉的回调对象去构造新流。对于历史遗留第三方类（不方便改源码给它加 __reduce__），优先评估 copyreg.pickle 在进程启动初始化阶段一次性注册，而不是在每个请求线程里反复注册和注销，因为 dispatch_table 是进程级全局字典，运行时频繁改写它会影响同进程内其他不相关组件对该类型实例的序列化结果，甚至波及 copy.copy 的浅拷贝行为。

写自定义 __reduce__ 时把「无副作用构造」放在第一位：如果不想让用户自定义类的 __init__ 在每次反序列化时重跑（例如 __init__ 里会打开句柄、校验昂贵资源或累计全局计数），就不要把类本身放在 callable 位置，而是写一个工厂函数用 cls.__new__(cls) 分配实例并做轻量初始化，或者使用标准库 copyreg 提供的基于 __new__ 的构造辅助。反序列化端一旦使用了自定义 __reduce__，还要留意安全模型——pickle 本身就不是为不可信数据设计的，带外 buffers 只是替代字节流里的一段字节载荷，它既不提供身份认证也不提供完整性保护，任何把外部传入的 buffers 列表直接喂给 loads 的服务，都必须先保证传输通道本身可信且长度与顺序经过核对；如果业务只是想把少量结构化配置发给不可信客户端，应当改用 JSON 这类纯数据格式，把 pickle 严格留在自己控制的信任边界内部。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import pickle


def check_public_api_raw_release():
    try:
        pb = pickle.PickleBuffer(b'abc')
        methods = [m for m in dir(pb) if not m.startswith('_')]
        ok = methods == ['raw', 'release'] and not hasattr(pb, 'is_in_band')
        pb.release()
        return ok
    except Exception:
        return False


def check_raw_returns_new_memoryview():
    try:
        pb_b = pickle.PickleBuffer(b'hello')
        r1 = pb_b.raw()
        r2 = pb_b.raw()
        ok_b = isinstance(r1, memoryview) and (r1 is not r2) and r1.readonly and bytes(r1) == b'hello'
        pb_b.release()
        pb_ba = pickle.PickleBuffer(bytearray(b'world'))
        raw_ba = pb_ba.raw()
        ok_ba = isinstance(raw_ba, memoryview) and not raw_ba.readonly and bytes(raw_ba) == b'world'
        pb_ba.release()
        return ok_b and ok_ba
    except Exception:
        return False


def check_bare_bytes_inline_no_callback():
    try:
        payload = b'x' * 100000
        cb = []
        data = pickle.dumps(payload, protocol=5, buffer_callback=cb.append)
        loaded = pickle.loads(data)
        return len(cb) == 0 and len(data) > 100000 and type(loaded) is bytes and loaded == payload
    except Exception:
        return False


def check_bare_bytearray_inline_no_callback():
    try:
        payload = bytearray(b'y' * 100000)
        cb = []
        data = pickle.dumps(payload, protocol=5, buffer_callback=cb.append)
        loaded = pickle.loads(data)
        return len(cb) == 0 and len(data) > 100000 and type(loaded) is bytearray and loaded == payload
    except Exception:
        return False


def check_bare_memoryview_typeerror():
    try:
        pickle.dumps(memoryview(b'abc'), protocol=5)
        return False
    except TypeError as e:
        return 'cannot pickle memoryview objects' in str(e)
    except Exception:
        return False


def check_picklebuffer_memoryview_oob_ok():
    try:
        buf = bytearray(b'z' * 4096)
        cb = []
        d = pickle.dumps({'buf': pickle.PickleBuffer(memoryview(buf))}, protocol=5, buffer_callback=cb.append)
        if len(cb) != 1 or len(d) >= 200 or not isinstance(cb[0], pickle.PickleBuffer):
            return False
        out = pickle.loads(d, buffers=cb)
        return isinstance(out['buf'], pickle.PickleBuffer) and bytes(out['buf'].raw()) == bytes(buf)
    except Exception:
        return False


def check_protocol4_callback_valueerror():
    try:
        cb = []
        pickle.dumps(pickle.PickleBuffer(b'abc'), protocol=4, buffer_callback=cb.append)
        return False
    except ValueError as e:
        return 'protocol >= 5' in str(e) and len(cb) == 0
    except Exception:
        return False


def check_protocol4_buffer_picklingerror():
    try:
        try:
            pickle.dumps(pickle.PickleBuffer(b'abc'), protocol=4)
            return False
        except pickle.PicklingError as e1:
            msg1 = 'protocol >= 5' in str(e1)
        default_ok = False
        try:
            pickle.dumps(pickle.PickleBuffer(b'abc'))
        except pickle.PicklingError as e2:
            default_ok = 'protocol >= 5' in str(e2)
        return pickle.HIGHEST_PROTOCOL == 5 and pickle.DEFAULT_PROTOCOL == 4 and msg1 and default_ok
    except Exception:
        return False


def check_protocol5_inband_loads_bytes():
    try:
        pb = pickle.PickleBuffer(b'inband5')
        d = pickle.dumps(pb, protocol=5)
        out = pickle.loads(d)
        pb.release()
        return len(d) < 100 and type(out) is bytes and out == b'inband5'
    except Exception:
        return False


def check_release_lifecycle_errors():
    try:
        pb = pickle.PickleBuffer(b'released-data')
        pb.release()
        pb.release()
        raw_err = False
        try:
            pb.raw()
        except ValueError as e:
            raw_err = 'operation forbidden on released PickleBuffer object' in str(e)
        cb = []
        dumps_err = False
        try:
            pickle.dumps(pb, protocol=5, buffer_callback=cb.append)
        except ValueError as e:
            dumps_err = 'operation forbidden on released PickleBuffer object' in str(e)
        return raw_err and dumps_err and len(cb) == 0
    except Exception:
        return False


results = [
    ('public_api_raw_release', check_public_api_raw_release()),
    ('raw_returns_new_memoryview', check_raw_returns_new_memoryview()),
    ('bare_bytes_inline_no_callback', check_bare_bytes_inline_no_callback()),
    ('bare_bytearray_inline_no_callback', check_bare_bytearray_inline_no_callback()),
    ('bare_memoryview_typeerror', check_bare_memoryview_typeerror()),
    ('picklebuffer_memoryview_oob_ok', check_picklebuffer_memoryview_oob_ok()),
    ('protocol4_callback_valueerror', check_protocol4_callback_valueerror()),
    ('protocol4_buffer_picklingerror', check_protocol4_buffer_picklingerror()),
    ('protocol5_inband_loads_bytes', check_protocol5_inband_loads_bytes()),
    ('release_lifecycle_errors', check_release_lifecycle_errors()),
]

failed = [k for k, v in results if v is not True]
if failed or len(results) != 10:
    import sys
    sys.stderr.write('FAILED_KEYS: ' + ','.join(failed) + '\n')
    sys.exit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_api_raw_release=true
raw_returns_new_memoryview=true
bare_bytes_inline_no_callback=true
bare_bytearray_inline_no_callback=true
bare_memoryview_typeerror=true
picklebuffer_memoryview_oob_ok=true
protocol4_callback_valueerror=true
protocol4_buffer_picklingerror=true
protocol5_inband_loads_bytes=true
release_lifecycle_errors=true
```

![pickle 带外缓冲区 PickleBuffer 与归约重构陷阱实测 终端实测输出截图](/images/python-pickle-picklebuffer-outofband-copyreg-reduce-output.png)

先看对象表面与内联行为的前四条断言。`public_api_raw_release=true` 验证 PickleBuffer 实例公开的非下划线方法确实只有 raw 和 release 两个，网上如果有人提到不存在的 is_in_band 之类判断方法，直接调用只会触发 AttributeError，判断包装关系应当用 isinstance。`raw_returns_new_memoryview=true` 说明 raw 每次返回新的 memoryview 视图实例，两个对象用 is 比较为 False 但内容一致；只读性继承自底层对象——包 bytes 时 readonly 为 True，包 bytearray 时为 False，这对需要原地写回共享缓冲区的场景很关键。`bare_bytes_inline_no_callback=true` 与 `bare_bytearray_inline_no_callback=true` 一起证明，十万字节的裸 bytes 和裸 bytearray 在协议 5 下依然整块内联：回调列表为空，主字节流长度超过十万字节，loads 还原类型也分别保持 bytes 和 bytearray。可见仅仅传协议 5 参数本身不会把普通字节串变成带外缓冲区，显式包装才是分流开关。

中间三条断言解释什么对象才配进入带外通道，以及协议版本门槛如何拦截误用。`bare_memoryview_typeerror=true` 复现裸 memoryview 直接传给 dumps 抛 TypeError，消息为 cannot pickle memoryview objects；`picklebuffer_memoryview_oob_ok=true` 紧接着证明，把 memoryview 包进 PickleBuffer 再传 protocol 为 5 并给 buffer_callback 后就能正常序列化：回调恰好收到 1 个 PickleBuffer 实例，主数据流长度不到 200 字节（coreCode 对 4096 字节负载实测线上只有 23 字节），重放内容与原缓冲区一致且元素类型为 PickleBuffer。`protocol4_callback_valueerror=true` 验证了 protocol 为 4 同时传 buffer_callback 时抛出 ValueError，消息包含 protocol >= 5，而且异常在回调执行前就抛出，回调计数保持 0，说明参数合法性检查先于任何数据写出。

`protocol4_buffer_picklingerror=true` 把版本坑的两个变体合并验证：显式传 protocol 为 4 时 PickleBuffer 抛 PicklingError，消息同样提示 protocol >= 5；更隐蔽的是完全不传 protocol 参数时，Python 3.13.10 的 DEFAULT_PROTOCOL 实测仍是 4（尽管 HIGHEST_PROTOCOL 已经是 5），因此省略 protocol 的默认 dumps 也会撞上同一个 PicklingError——这也是很多代码「明明装了支持协议 5 的新版 Python 却报协议不够」的根因。`protocol5_inband_loads_bytes=true` 展示另一个常被忽略的降级分支：协议设为 5 但不给 buffer_callback 时，PickleBuffer 不报错，而是退回带内序列化写入主字节流，loads 还原出的类型是 bytes 而非 PickleBuffer 或 memoryview，包装视图在这一路径里完全消失。也就是说，协议 5 带内与带外的差异不只是「走不走回调」，还直接改变接收端拿到的 Python 类型。

最后一行 `release_lifecycle_errors=true` 检查释放语义与幂等性。连续调用两次 release 不抛异常，说明释放操作有幂等保护；但一旦释放完成生命周期就不可逆，此时再访问 raw 会抛 ValueError，消息固定包含 operation forbidden on released PickleBuffer object，把整个已释放对象再次传给 dumps 时也会在序列化阶段抛出同样的 ValueError，而且 buffer_callback 根本不会被调用（回调计数为 0）。在跨进程发送流水线里，释放时机必须安排在主序列化与外部缓冲区发送都完成之后，切忌在主流还没完成 dumps 或发送方还需要回调对象的 raw 视图去写通道时提前 release。把十条合起来就形成可靠心智模型：显式写协议 5、明确包装 PickleBuffer、显式传两侧回调与列表、明确重放后的类型，并在生命周期终点才释放。

## 常见报错与排查对照

下表汇总本机实测与开发中高频遇到的序列化、反序列化异常现象。排查时先看异常类是 ValueError、PicklingError 还是 UnpicklingError，再核对协议参数、回调次数与重放列表长度，通常能快速定位根因。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 默认 dumps 包装对象抛 PicklingError | 省略 protocol 时默认协议为 4，低于协议 5 门槛 | 显式传 protocol 为 5；不需要带外时去掉 PickleBuffer 包装 |
| 同时传 protocol 4 与回调抛 ValueError | buffer_callback 是协议 5 才引入的参数，回调计数保持 0 | 把 protocol 改为 5 或更高；若必须用低版本协议则移除回调参数 |
| 直接 dumps 裸视图抛 TypeError | memoryview 未实现默认 pickle 归约支持 | 先包一层 PickleBuffer 走协议 5，或转成 bytes 后序列化 |
| 重放时报外部缓冲区数量不足错误 | buffers 迭代器里可用元素少于流中引用的外部缓冲区个数 | 检查独立通道是否漏收分片；重放前核对缓冲区数量 |
| 重放之后两段缓冲区数据发生互换 | buffers 只按顺序消费不核对身份，列表顺序传反 | 给独立通道消息加显式序号并按序号重建有序列表 |
| 重放出来的元素类型与预期不一致 | loads 返回类型随 buffers 传入元素类型变化 | 在 buffers 里统一传 bytes 副本，或重放后显式类型转换 |
| 非连续切片包装后抛 PicklingError | memoryview 步长不为 1 导致底层内存块非连续 | 先用 bytes 拷贝成连续内存再包装 PickleBuffer |
| copyreg 注册时抛 callable 检查错误 | 第二个参数传了字符串、数字等非可调用对象 | 传入函数或带 __call__ 的可调用对象并检查函数签名 |

## 带外重放信任边界、五元组顺序与 copyreg 全局表

进阶脚本把视角从「能不能序列化」推进到「重放时谁决定语义」以及「全局注册表如何安全修改」。第一组断言检验 loads 的 buffers 类型映射、顺序配对缺陷、缺失与多余处理及非连续视图拒绝逻辑。

第二组断言深入 __reduce__ 五元组的执行顺序、__init__ 是否重跑、工厂函数配合默认 state 合并以及非法元组报错时机；最后实测 copyreg 对子类不继承、对浅拷贝同样生效，且非法注册不污染旧表项。

```python
import copy
import copyreg
import pickle
import sys


ORIG_DISPATCH = dict(copyreg.dispatch_table)
INIT_CALLS = []
PLAIN_INIT_COUNT = [0]
PROD_INIT_COUNT = [0]


class R1:
    def __init__(self, v):
        INIT_CALLS.append(v)
        self.v = v
        self.items = []
        self.mapping = {}
        self.log = []

    def append(self, item):
        self.items.append(item)
        self.log.append(('append', item))

    def __setitem__(self, key, value):
        self.mapping[key] = value
        self.log.append(('setitem', key, value))

    def __setstate__(self, state):
        self.log.append(('setstate', state))
        self.saved_state = state

    def __reduce__(self):
        return (R1, (self.v,), {'extra': {'k': 5}}, iter([10, 20]), iter([('z', 9)]))


class PlainInit:
    def __init__(self, v):
        PLAIN_INIT_COUNT[0] += 1
        self.v = v


class NoApp:
    def __reduce__(self):
        return (NoApp, (), None, iter([1]), None)


class NoSetItem:
    def __reduce__(self):
        return (NoSetItem, (), None, None, iter([('a', 1)]))


class BadArgs:
    def __reduce__(self):
        return (BadArgs, [1], None, None, None)


class ProdCls:
    def __init__(self, v):
        PROD_INIT_COUNT[0] += 1
        self.v = v

    def __reduce__(self):
        return (make_prod, (self.v,), {'extra_k': 99}, None, None)


def make_prod(v):
    obj = ProdCls.__new__(ProdCls)
    obj.v = v * 3
    return obj


class CopyBase:
    def __init__(self, x):
        self.x = x


class CopySub(CopyBase):
    pass


def reducer_to_str(obj):
    return (str, ('FROM_CB_' + str(obj.x),))


def check_buffers_type_mapping_exact():
    try:
        cb = []
        payload = b'payload-buffer-123'
        d = pickle.dumps({'b': pickle.PickleBuffer(payload)}, protocol=5, buffer_callback=cb.append)
        r_pb = pickle.loads(d, buffers=[pickle.PickleBuffer(payload)])['b']
        r_mv = pickle.loads(d, buffers=[memoryview(payload)])['b']
        r_bytes = pickle.loads(d, buffers=[bytes(payload)])['b']
        r_ba = pickle.loads(d, buffers=[bytearray(payload)])['b']
        ok_types = isinstance(r_pb, pickle.PickleBuffer) and type(r_mv) is memoryview and type(r_bytes) is bytes and type(r_ba) is memoryview
        ok_vals = all(bytes(x.raw() if isinstance(x, pickle.PickleBuffer) else x) == payload for x in (r_pb, r_mv, r_bytes, r_ba))
        return ok_types and ok_vals
    except Exception:
        return False


def check_buffers_swapped_silent_swap():
    try:
        cb = []
        d = pickle.dumps([pickle.PickleBuffer(b'FIRST_11'), pickle.PickleBuffer(b'SECND_22')], protocol=5, buffer_callback=cb.append)
        out = pickle.loads(d, buffers=[cb[1], cb[0]])
        vals = [bytes(x.raw() if isinstance(x, pickle.PickleBuffer) else x).decode('ascii') for x in out]
        return vals == ['SECND_22', 'FIRST_11']
    except Exception:
        return False


def check_buffers_missing_and_noarg_errors():
    try:
        cb = []
        d = pickle.dumps([pickle.PickleBuffer(b'a'), pickle.PickleBuffer(b'b')], protocol=5, buffer_callback=cb.append)
        empty_msg = ''
        try:
            pickle.loads(d, buffers=[])
        except pickle.UnpicklingError as e:
            empty_msg = str(e)
        one_missing = False
        try:
            pickle.loads(d, buffers=[cb[0]])
        except pickle.UnpicklingError as e:
            one_missing = 'not enough out-of-band buffers' in str(e)
        noarg_msg = ''
        try:
            pickle.loads(d)
        except pickle.UnpicklingError as e:
            noarg_msg = str(e)
        return (
            'not enough out-of-band buffers' in empty_msg
            and one_missing
            and 'out-of-band data' in noarg_msg
            and 'buffers' in noarg_msg
        )
    except Exception:
        return False


def check_buffers_extra_silently_ignored():
    try:
        cb = []
        d = pickle.dumps([pickle.PickleBuffer(b'AA'), pickle.PickleBuffer(b'BB')], protocol=5, buffer_callback=cb.append)
        extra = pickle.PickleBuffer(b'EXTRA')
        out = pickle.loads(d, buffers=[cb[0], cb[1], extra])
        texts = [bytes(x.raw() if isinstance(x, pickle.PickleBuffer) else x).decode('ascii') for x in out]
        extra.release()
        return texts == ['AA', 'BB']
    except Exception:
        return False


def check_noncontiguous_memoryview_rejected():
    try:
        pb = pickle.PickleBuffer(memoryview(b'abcdef')[::2])
        cb = []
        try:
            pickle.dumps(pb, protocol=5, buffer_callback=cb.append)
            return False
        except pickle.PicklingError as e:
            return 'non-contiguous' in str(e) and len(cb) == 0
    except Exception:
        return False


def check_reduce_tuple_fill_order_and_init():
    try:
        orig = R1(7)
        INIT_CALLS.clear()
        loaded = pickle.loads(pickle.dumps(orig))
        expected_log = [
            ('append', 10),
            ('append', 20),
            ('setitem', 'z', 9),
            ('setstate', {'extra': {'k': 5}}),
        ]
        ok_r = (
            INIT_CALLS == [7]
            and loaded.log == expected_log
            and loaded.items == [10, 20]
            and loaded.mapping == {'z': 9}
            and loaded.v == 7
        )
        p = PlainInit(5)
        before = PLAIN_INIT_COUNT[0]
        pl = pickle.loads(pickle.dumps(p))
        ok_plain = PLAIN_INIT_COUNT[0] == before and pl.v == 5 and isinstance(pl, PlainInit)
        return ok_r and ok_plain
    except Exception:
        return False


def check_reduce_invalid_tuple_rejected():
    try:
        no_app_err = False
        try:
            pickle.loads(pickle.dumps(NoApp()))
        except AttributeError as e:
            no_app_err = 'append' in str(e)
        no_set_err = False
        try:
            pickle.loads(pickle.dumps(NoSetItem()))
        except TypeError as e:
            no_set_err = 'does not support item assignment' in str(e)
        bad_args_err = False
        try:
            pickle.dumps(BadArgs())
        except pickle.PicklingError as e:
            bad_args_err = 'must be a tuple' in str(e)
        return no_app_err and no_set_err and bad_args_err
    except Exception:
        return False


def check_reduce_factory_and_default_state():
    try:
        orig = ProdCls(2)
        before = PROD_INIT_COUNT[0]
        loaded = pickle.loads(pickle.dumps(orig))
        return (
            PROD_INIT_COUNT[0] == before
            and isinstance(loaded, ProdCls)
            and loaded.v == 6
            and loaded.__dict__.get('extra_k') == 99
            and loaded.__dict__ == {'v': 6, 'extra_k': 99}
        )
    except Exception:
        return False


def check_copyreg_exact_type_not_subclass():
    had_base = CopyBase in copyreg.dispatch_table
    old_base = copyreg.dispatch_table.get(CopyBase)
    try:
        ret = copyreg.pickle(CopyBase, reducer_to_str)
        rb = pickle.loads(pickle.dumps(CopyBase(1)))
        rs = pickle.loads(pickle.dumps(CopySub(2)))
        cp = copy.copy(CopyBase(9))
        return (
            ret is None
            and type(rb) is str
            and rb == 'FROM_CB_1'
            and isinstance(rs, CopySub)
            and rs.x == 2
            and (CopySub not in copyreg.dispatch_table)
            and type(cp) is str
            and cp == 'FROM_CB_9'
        )
    except Exception:
        return False
    finally:
        if had_base:
            copyreg.dispatch_table[CopyBase] = old_base
        else:
            copyreg.dispatch_table.pop(CopyBase, None)


def check_copyreg_noncallable_immediate_typeerror():
    had_base = CopyBase in copyreg.dispatch_table
    old_base = copyreg.dispatch_table.get(CopyBase)
    try:
        copyreg.pickle(CopyBase, reducer_to_str)
        err_ok = False
        try:
            copyreg.pickle(CopyBase, 'not_a_callable')
        except TypeError as e:
            err_ok = 'reduction functions must be callable' in str(e)
        still_same = copyreg.dispatch_table.get(CopyBase) is reducer_to_str
        return err_ok and still_same
    except Exception:
        return False
    finally:
        if had_base:
            copyreg.dispatch_table[CopyBase] = old_base
        else:
            copyreg.dispatch_table.pop(CopyBase, None)


results = [
    ('buffers_type_mapping_exact', check_buffers_type_mapping_exact()),
    ('buffers_swapped_silent_swap', check_buffers_swapped_silent_swap()),
    ('buffers_missing_and_noarg_errors', check_buffers_missing_and_noarg_errors()),
    ('buffers_extra_silently_ignored', check_buffers_extra_silently_ignored()),
    ('noncontiguous_memoryview_rejected', check_noncontiguous_memoryview_rejected()),
    ('reduce_tuple_fill_order_and_init', check_reduce_tuple_fill_order_and_init()),
    ('reduce_invalid_tuple_rejected', check_reduce_invalid_tuple_rejected()),
    ('reduce_factory_and_default_state', check_reduce_factory_and_default_state()),
    ('copyreg_exact_type_not_subclass', check_copyreg_exact_type_not_subclass()),
    ('copyreg_noncallable_immediate_typeerror', check_copyreg_noncallable_immediate_typeerror()),
]

clean_table = copyreg.dispatch_table == ORIG_DISPATCH

failed = [k for k, v in results if v is not True]
if failed or len(results) != 10 or not clean_table:
    sys.stderr.write('FAILED_KEYS: ' + ','.join(failed) + ' clean_table=' + str(clean_table) + '\n')
    sys.exit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
buffers_type_mapping_exact=true
buffers_swapped_silent_swap=true
buffers_missing_and_noarg_errors=true
buffers_extra_silently_ignored=true
noncontiguous_memoryview_rejected=true
reduce_tuple_fill_order_and_init=true
reduce_invalid_tuple_rejected=true
reduce_factory_and_default_state=true
copyreg_exact_type_not_subclass=true
copyreg_noncallable_immediate_typeerror=true
```

前四条把重放类型规则与配对缺陷完整摊开。`buffers_type_mapping_exact=true` 在同一份带外字节流上用四种 buffers 列表重放：传 PickleBuffer 得 PickleBuffer，传 memoryview 得 memoryview，传 bytes 得 bytes，传 bytearray 副本得到的反而是 memoryview 视图——内容全部正确但容器类型与可写性不同，底层对非 bytes 且非 PickleBuffer 的对象会包装成视图返回。`buffers_swapped_silent_swap=true` 把两个缓冲区逆序传入，loads 不报错而是静默还原成对调后的内容，证明流里只记录「第几个外部缓冲区」的序号，没有内容哈希或身份令牌。`buffers_missing_and_noarg_errors=true` 区分三种失败：空列表或少给一个元素时抛 UnpicklingError 提示外部缓冲区数量不足；完全不传 buffers 参数时也抛 UnpicklingError，但文案明确说流引用带外数据而未给 buffers 参数——写监控告警时可据此区分「调用方忘传参数」与「传了列表但数量没对齐」。`buffers_extra_silently_ignored=true` 确认尾部多塞的缓冲区被静默忽略，若误把下一条消息的分片塞进当前列表，当前消息照样能解开。

`noncontiguous_memoryview_rejected=true` 补上内存布局硬约束：用步长为 2 的切片 memoryview 构造 PickleBuffer 时构造对象没问题，但 dumps 时抛 PicklingError（消息含 non-contiguous），且 buffer_callback 未被调用。带外共享要求底层内存物理连续，跨步长视图无法映射成一段平坦字节区间，必须先拷贝成连续字节串。`reduce_tuple_fill_order_and_init=true` 验证五元组两个核心事实：callable 是类本身时，loads 期间 __init__ 真实再跑一次（加载计数记录恰好是参数值），而普通不带 __reduce__ 的对比类在 loads 期间 __init__ 调用次数增量为 0，说明默认归约绕过构造器分配实例；同时事件日志严格等于先 append 两项、再 __setitem__ 一项、最后 __setstate__ 的固定顺序。因此 __setstate__ 里若要对子项做汇总计算，正好能读到已填好的容器；反之若误以为 state 最先执行，就会在钩子里读到空列表。

`reduce_invalid_tuple_rejected=true` 把三类非法元组的报错类型与时机分开：给了 listiter 但对象无 append 方法时，loads 抛 AttributeError；给了 dictiter 但无 __setitem__ 时抛 TypeError，文案含 does not support item assignment；而把第二项 args 写成列表而非元组时，更早的 dumps 阶段就抛 PicklingError 提示第二项必须是 tuple。`reduce_factory_and_default_state=true` 展示干净的可维护模式：五元组首项放普通工厂函数，内部用 __new__ 创建实例并算好字段，loads 期间 __init__ 完全不重跑（计数增量为 0）；类上没有定义 __setstate__ 时，state 字典由默认机制合并进实例 __dict__，实测加载后的 __dict__ 恰好等于工厂算出的字段与 state 键值合并后的结果。注意一旦自定义了 __setstate__，默认字典合并就不会自动发生，必须自己在钩子里写回属性，否则传进去的 state 会被搁置。

最后两条聚焦 copyreg 全局表。`copyreg_exact_type_not_subclass=true` 在受保护块里为基类注册后实测：copyreg.pickle 返回值为 None；基类实例经 dumps 再 loads 得到归约函数指定的 str 结果；子类不在 dispatch_table 里（子类键不存在），仍走默认路径还原为保留属性的子类实例；额外的对比还证明 copy.copy 也读同一张表，对基类实例浅拷贝同样得到归约后的字符串。`copyreg_noncallable_immediate_typeerror=true` 验证在已有正常 reducer 时再传字符串等非 callable 注册，当场抛 TypeError（消息含 reduction functions must be callable），且表中原 reducer 仍是同一个对象引用，没被半途覆盖。脚本在所有断言之外还独立核对整张 dispatch_table 与运行前快照完全相等，证明两处 finally 精确还原了全局状态——在测试套件里用 copyreg 时也应照搬「保存原存在标志与原对象引用、finally 写回或 pop、收尾断言全表无残留」的做法，避免污染同进程其他用例。

## 注意事项与适用边界

- 带外通道与主字节流分开传输时，协议 5 本身不为缓冲区内容生成摘要或身份令牌，接收方必须保证通道可信、分片不乱序，并在重放前核对缓冲区个数。
- 已 release 的 PickleBuffer 不能再次序列化或读取 raw，回调列表若要留作多次重放样本，不要在测试中途释放其中元素，确需释放时放到所有重放之后统一执行。
- 在 __reduce__ 与 copyreg 中绑定的 callable 要能被 pickle 找到；函数局部类未注册进 dispatch_table 时无法直接序列化，会抛 AttributeError 提示找不到局部对象。
- 反序列化不可信来源的 pickle 字节流允许执行任意构造调用，无论是否使用 PickleBuffer 都应对外部输入改用 JSON 等纯数据格式，pickle 仅限可信通道。

