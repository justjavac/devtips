---
title: Python 帧自省：_getframe 与 FrameInfo 下标陷阱
slug: python-sys-getframe-inspect-stack-frameinfo
summary: 分清 f_back 链、六字段 FrameInfo 与五字段 Traceback，避开下标与引用坑。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-17'
publishedAt: '2026-08-17'
tags:
- python
- inspect
- sys
- frame
---

在 Python 业务代码的某一行同步调用栈自省接口抓取当前执行现场，关键是厘清 sys._getframe 与 inspect.currentframe 的帧对象指针链、inspect.stack 与 getouterframes 返回的六字段 FrameInfo，以及异常 traceback 上 getinnerframes 和 getframeinfo 的类型与顺序差异。

很多线上排障、参数审计装饰器和调用来源统计并不需要开启全程行跟踪钩子，只需在函数执行到某一行时立刻回答：我是谁、谁调用我、每一层对应哪个文件哪一行。sys._getframe(0) 与 inspect.currentframe() 在 CPython 上返回同一个 frame 对象，沿 f_back 属性逐层向外就是完整 Python 调用帧链表，每层的 f_code.co_name 给出代码名、f_lineno 给出当前行号。模块作为脚本顶层运行时只有一层模块帧，co_name 是带尖括号的 <module>，f_back 为 None，此时再向深度 1 要调用者就会抛出消息固定为 call stack is not deep enough 的 ValueError。

把帧对象包装成可读记录时最容易踩两类坑。第一类是下标错位：inspect.stack 和 getouterframes 返回的列表元素是 FrameInfo 具名元组，六个字段依次为 frame、filename、lineno、function、code_context、index，下标 0 是帧对象而非路径，下标 1 才是文件名，函数名在下标 3，凭直觉取下标极易错位。第二类是首参类型记混：getouterframes 吃 frame 且包含传入帧本身，getinnerframes 吃 traceback 按 tb_next 顺序收集，误传帧对象直接报 AttributeError。

异常现场还有一处反直觉差异：在 catch_mid 中捕获 raise_deep 抛出的 ValueError 后，e.__traceback__ 链的首节点 tb.tb_frame 指向外层捕获帧 catch_mid，沿 tb_next 才走到真正抛错的内层帧 raise_deep，所以 getinnerframes(tb) 的函数名顺序是外层在前、内层在后，方向与 inspect.stack 的内层在前正好相反；而 getframeinfo(tb) 返回的根本不是 FrameInfo，而是只有五个字段、不含 frame 字段的 Traceback 具名元组。掌握这三套返回结构的字段、方向与持有引用关系，再配合用完即删临时帧引用的卫生习惯，才能在日志、诊断和测试断言里既拿准信息又不拽住整串栈帧内存。

## 操作与核心参数

下面这段核心代码在 outer_fn 到 mid_fn 再到 inner_fn 调用链中核对当前帧与 f_back 指针、FrameInfo 属性与下标对应，并在异常捕获现场检查 traceback 链、getinnerframes 与误传帧对象报错。代码只打印两行固定英文标记，主动 del 临时帧引用，重复运行输出一致。

```python
import sys
import inspect
def raise_deep():
    raise ValueError('demo_err')
def catch_mid():
    try:
        raise_deep()
    except ValueError as e:
        tb = e.__traceback__
        assert [fi.function for fi in inspect.getinnerframes(tb)] == ['catch_mid', 'raise_deep']
        assert tb.tb_frame.f_code.co_name == 'catch_mid' and tb.tb_next.tb_frame.f_code.co_name == 'raise_deep'
        gfi = inspect.getframeinfo(tb)
        assert type(gfi).__name__ == 'Traceback' and len(gfi) == 5 and 'frame' not in gfi._fields
        assert gfi.function == 'catch_mid'
        try:
            inspect.getinnerframes(tb.tb_frame)
            raise SystemExit(1)
        except AttributeError as ae:
            assert str(ae) == "'frame' object has no attribute 'tb_frame'"
def inner_fn():
    f = sys._getframe(0)
    assert sys._getframe(1) is f.f_back and inspect.currentframe() is f
    names, cur = [], f
    while cur is not None:
        names.append(cur.f_code.co_name)
        cur = cur.f_back
    assert names == ['inner_fn', 'mid_fn', 'outer_fn', '<module>']
    st = inspect.stack()
    fi0 = st[0]
    assert len(fi0) == 6 and fi0.frame is f and fi0[3] == 'inner_fn' and fi0[1] == f.f_code.co_filename
    assert fi0.lineno > 0 and (fi0.code_context is None or isinstance(fi0.code_context, list))
    assert [x.function for x in inspect.getouterframes(f.f_back)] == ['mid_fn', 'outer_fn', '<module>']
    del f, st, fi0, cur
    return names
def mid_fn():
    return inner_fn()
def outer_fn():
    return mid_fn()
assert outer_fn() == ['inner_fn', 'mid_fn', 'outer_fn', '<module>']
catch_mid()
try:
    sys._getframe(1)
    raise SystemExit(1)
except ValueError as e:
    assert str(e) == 'call stack is not deep enough'
print('back_chain_and_depth_index_ok')
print('frameinfo_6fields_traceback_5fields_ok')
```

| 实测行为与边界要点 | 接收参数与返回类型 | 实测行为与边界要点 |
|---|---|---|
| `sys._getframe(depth)` 深度参数 | 接收一个整数深度，返回 frame 帧对象本身 | 深度 0 为当前帧，正数沿 f_back 向外取；模块顶层取深度 1 抛 ValueError，正深度越界消息固定 |
| `inspect.currentframe()` 零参调用 | 零参数函数，CPython 返回当前 frame 对象 | 本机 CPython 实测与 sys._getframe(0) 是同一对象；非 CPython 实现文档允许返回 None |
| `frame.f_back` 与 `f_code.co_name` | f_back 为上一层 frame 或 None，co_name 为字符串 | 沿 f_back 从当前帧向外收集名字，最后停在模块帧 <module>；内层在前、外层在后 |
| `inspect.stack(context)` 调用栈列表 | 零参或传 context 行数，返回 FrameInfo 列表 | 列表第 0 项是当前最内层函数；每项为六字段 FrameInfo，首参 context 控制源码上下文行数 |
| `FrameInfo` 具名元组字段布局 | 具名元组，含 frame 等六个字段，支持属性与下标访问 | 字段顺序为 frame、filename、lineno、function、code_context、index，下标 0 是帧对象而非路径 |
| `inspect.getouterframes` 外层帧列表 | 首参必须是 frame 对象，返回 FrameInfo 列表 | 列表第 0 项就是传入的 frame 本身，再沿 f_back 向外追加调用者帧直到模块帧 |
| `inspect.getinnerframes` 内层帧列表 | 首参必须是 traceback 对象，返回 FrameInfo 列表 | 按 tb 沿 tb_next 链表顺序返回外层到内层的 FrameInfo；误传 frame 报 AttributeError |
| `inspect.getframeinfo` 单点位置信息 | 接收 frame 或 traceback，返回 Traceback 具名元组 | 返回五字段 Traceback，字段为 filename、lineno、function、code_context、index，不含 frame 字段 |

## 线上审计日志只抓调用方函数名的轻量实现

设想内部配置中心的写操作审计需求：每次配置修改时，安全团队要求记录发起写入的业务函数名、源文件行号和往上几层调用链函数名，但不允许开启全局行跟踪钩子拖慢请求。此时在写入函数入口同步调用栈自省接口是最直接的实现。

落地分三步：先用 sys._getframe(0) 或 inspect.currentframe() 拿到当前帧并判空；若只要外层调用者，调用 inspect.getouterframes(f.f_back) 从调用者帧开始向外收集；随后立即把每项的 function、lineno、filename 提取成普通字符串与整数列表，文件名过滤用 fi.filename 与 __file__ 做布尔比较，不把含随机目录的路径打进公开测试输出。

不要把 inspect.stack() 原列表挂进全局缓存或异步队列，因为每个 FrameInfo 都持有 frame 引用，会拽住栈上局部变量长期不放。投影成纯值元组后立刻 del 临时栈列表与帧变量。预期结果是调用来源识别准确、单次开销只发生在抓栈那一行，跨多次请求内存曲线平稳。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import sys

FRAME_FIELDS = ('frame', 'filename', 'lineno', 'function', 'code_context', 'index')
TB_FIELDS = ('filename', 'lineno', 'function', 'code_context', 'index')

m_cur = inspect.currentframe()
m_f0 = sys._getframe(0)
ok1 = (m_cur is not None and m_cur is m_f0 and type(m_f0).__name__ == 'frame'
       and m_f0.f_code.co_name == '<module>' and m_f0.f_back is None)

try:
    sys._getframe(1)
    ok2 = False
except ValueError as e:
    ok2 = str(e) == 'call stack is not deep enough'
except Exception:
    ok2 = False
try:
    sys._getframe(99)
    ok2 = False
except ValueError:
    ok2 = ok2
except Exception:
    ok2 = False
ok3_mod = (sys._getframe(-1) is m_f0 and sys._getframe(-99).f_back is None
       and sys._getframe(-99).f_code.co_name == '<module>' and sys._getframe(-99) is sys._getframe(0))

def inner_fn():
    f = sys._getframe(0)
    chain_names = []
    cur = f
    while cur is not None:
        chain_names.append(cur.f_code.co_name)
        cur = cur.f_back
    st = inspect.stack()
    fi0 = st[0]
    go = inspect.getouterframes(f.f_back)
    neg_f = sys._getframe(-5)
    r = {
        'chain': chain_names == ['inner_fn', 'mid_fn', 'outer_fn', '<module>'] and f.f_code.co_name == 'inner_fn' and isinstance(f.f_lineno, int) and f.f_lineno > 0,
        'depth_idx': (sys._getframe(0) is f and sys._getframe(1) is f.f_back and sys._getframe(2) is f.f_back.f_back
                      and sys._getframe(1).f_code.co_name == 'mid_fn' and sys._getframe(2).f_code.co_name == 'outer_fn'
                      and inspect.currentframe() is f),
        'fi6': (isinstance(st, list) and [x.function for x in st[:4]] == ['inner_fn', 'mid_fn', 'outer_fn', '<module>']
                and len(fi0) == 6 and tuple(fi0._fields) == FRAME_FIELDS
                and isinstance(fi0.code_context, list) and isinstance(fi0.index, int)),
        'idx_attr': (fi0[0] is f and fi0.frame is f and fi0[1] == __file__ and fi0.filename == __file__
                     and fi0[2] == fi0.lineno and fi0.lineno > 0 and fi0[3] == fi0.function and fi0[3] == 'inner_fn'),
        'outer_start': ([x.function for x in go[:3]] == ['mid_fn', 'outer_fn', '<module>'] and len(go) == 3
                        and go[0].filename == __file__ and go[0].lineno > 0),
        'neg_inner': neg_f is f and sys._getframe(-1) is f,
    }
    del f, cur, st, fi0, go
    return r

def outer_fn():
    return mid_fn()

def mid_fn():
    return inner_fn()

inner_res = outer_fn()

def raise_deep():
    raise ValueError('chain_probe')

def catch_mid():
    try:
        raise_deep()
    except ValueError as e:
        tb = e.__traceback__
        inner = inspect.getinnerframes(tb)
        chain_ok = (tb.tb_frame.f_code.co_name == 'catch_mid' and tb.tb_next is not None
                    and tb.tb_next.tb_frame.f_code.co_name == 'raise_deep' and tb.tb_next.tb_next is None
                    and e.args == ('chain_probe',))
        inner_ok = ([fi.function for fi in inner] == ['catch_mid', 'raise_deep']
                    and all(len(fi) == 6 and tuple(fi._fields) == FRAME_FIELDS for fi in inner))
        try:
            inspect.getinnerframes(tb.tb_frame)
            wrong_ok = False
        except AttributeError as ae:
            wrong_ok = str(ae) == "'frame' object has no attribute 'tb_frame'"
        gfi = inspect.getframeinfo(tb)
        gfi_ok = (type(gfi).__name__ == 'Traceback' and len(gfi) == 5 and tuple(gfi._fields) == TB_FIELDS
                  and gfi.function == 'catch_mid' and 'frame' not in gfi._fields)
        return chain_ok, inner_ok, wrong_ok, gfi_ok

chain_tb_ok, inner_ok, wrong_ok, gfi_ok = catch_mid()
results = [
    ('module_frame_identity', ok1),
    ('module_depth_overflow_error', ok2),
    ('negative_depth_behavior_consistent', ok3_mod and inner_res['neg_inner']),
    ('back_chain_names_order', inner_res['chain']),
    ('depth_index_matches_back', inner_res['depth_idx']),
    ('stack_six_field_frameinfo', inner_res['fi6']),
    ('frameinfo_index_attribute_map', inner_res['idx_attr']),
    ('outerframes_caller_start', inner_res['outer_start']),
    ('traceback_chain_and_innerframes', chain_tb_ok and inner_ok),
    ('wrong_arg_type_and_traceback_type', wrong_ok and gfi_ok),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10 and all(v is True for _, v in results)
del m_cur, m_f0, inner_res
for k, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_frame_identity=true
module_depth_overflow_error=true
negative_depth_behavior_consistent=true
back_chain_names_order=true
depth_index_matches_back=true
stack_six_field_frameinfo=true
frameinfo_index_attribute_map=true
outerframes_caller_start=true
traceback_chain_and_innerframes=true
wrong_arg_type_and_traceback_type=true
```

![Python 帧自省：_getframe 与 FrameInfo 下标陷阱 终端实测输出截图](/images/python-sys-getframe-inspect-stack-frameinfo-output.png)

先看模块顶层这一组结果：`module_frame_identity=true` 表示在脚本作为顶层模块直接执行时，inspect.currentframe() 与 sys._getframe(0) 返回的是同一个 frame 对象，type 的名字是字符串 frame，f_code.co_name 精确等于带尖括号的 <module>，而且 f_back 为 None。这说明 Python 模块顶层的脚本代码本身也运行在一个真实的 Python 栈帧里，只是这个帧不是任何普通函数调用产生的，所以它的 f_back 指针天然是空，整个 f_back 链走到它就是终点。`module_depth_overflow_error=true` 紧接着验证：在模块顶层作用域直接调用 sys._getframe(1) 会抛出 ValueError，且异常文本逐字等于 call stack is not deep enough，同样传入正整数 99 也抛 ValueError。这里特别要注意脚本把这两个 _getframe 调用直接写在模块顶层 try 块里，而没有包进辅助函数——因为 try 语句本身不创建 Python 帧，包一层函数后深度 1 就变成合法的调用者帧了，测出来的就不是模块顶层行为。

`negative_depth_behavior_consistent=true` 记录的是本机 CPython 3.13.10 实测到的负深度现象：模块顶层 sys._getframe(-1) 返回模块帧本身，sys._getframe(-99) 的 f_back 也是 None，而在嵌套函数 inner_fn 内部测到的 sys._getframe(-1) 与 sys._getframe(-5) 都与当前帧 f 是同一对象。换句话说，负深度并没有沿着 f_back 往更外层跳，而是和深度 0 一样落在了当前执行帧上（在模块顶层当前帧恰好就是最外层模块帧，所以表现为回到模块帧）。这是一个非常容易被误读为实现「负索引倒数第几层」的细节：它不是 Python 列表那种负下标语义。工程建议是在所有业务封装里对传入的层数先做非负校验，只把非负整数当合法输入，不要把负深度的具体落点当成跨版本可移植契约来依赖。

中间四行输出完整覆盖了正常函数链与 FrameInfo 结构。`back_chain_names_order=true` 对应 outer_fn 调 mid_fn 再调 inner_fn 的调用链：在 inner_fn 里沿 f_back 收集 co_name 得到的列表精确是 inner_fn、mid_fn、outer_fn、<module> 四项，当前行号 f_lineno 是正整数。`depth_index_matches_back=true` 证明深度参数与 f_back 指针严格一一对应：_getframe(0) 就是 f 本身，_getframe(1) 与 f.f_back 是同一对象，_getframe(2) 与 f.f_back.f_back 是同一对象，函数内的 inspect.currentframe() 同样与 f 同一对象。`stack_six_field_frameinfo=true` 与 `frameinfo_index_attribute_map=true` 则把 FrameInfo 的解剖结构钉死：inspect.stack() 返回普通列表，前四项 function 属性依次是 inner_fn、mid_fn、outer_fn、<module>；首项 fi0 长度恰好为 6，_fields 精确为 frame、filename、lineno、function、code_context、index 六个字段，在真实脚本文件运行时 code_context 是列表而 index 是整数。最实用的是下标对照：fi0[0] 与 fi0.frame 都是帧对象 f，fi0[1] 与 fi0.filename 都等于 __file__（脚本只断言布尔相等，不把路径字符串打到标准输出），fi0[2] 等于行号 fi0.lineno，fi0[3] 才是字符串函数名 inner_fn。一旦习惯用命名属性 .function、.lineno、.filename、.frame，就彻底免疫了下标记错把帧对象当文件名打印的事故。

最后三行把视角从 f_back 链切到 traceback 链。`outerframes_caller_start=true` 验证 inspect.getouterframes(f.f_back) 从传入的调用者帧本身开始向外收集，返回长度恰好为 3，前三项 function 是 mid_fn、outer_fn、<module>，不包含更内层的 inner_fn。`traceback_chain_and_innerframes=true` 验证了异常链结构：在 catch_mid 里捕获 raise_deep 抛出的 ValueError（args 精确为 chain_probe）后，traceback 首节点 tb 的 tb_frame 名字是 catch_mid，tb.tb_next 的帧名字才是 raise_deep，再往后 tb.tb_next.tb_next 就是 None，总共只有两个节点；把这个 tb 传给 inspect.getinnerframes(tb) 得到的列表里两项都是六字段 FrameInfo，函数名依次是 catch_mid 和 raise_deep。`wrong_arg_type_and_traceback_type=true` 给出最后两道防线：把帧对象 tb.tb_frame 误传给 getinnerframes 会抛 AttributeError，消息精确等于 `'frame' object has no attribute 'tb_frame'`（字符串不含任何随机路径，可逐字符硬断言）；而对 tb 调用 inspect.getframeinfo(tb) 返回的对象类型名是 Traceback，长度只有 5，_fields 里没有 frame，.function 为 catch_mid。一句话总结这组输出：getouterframes 与 getinnerframes 虽然都返回六字段 FrameInfo，但前者吃 frame 后者吃 traceback 且链表方向不同；getframeinfo 则返回不含帧引用的五字段 Traceback，单看返回类型名就能分辨。

## 常见报错与排查对照

下表汇总了在 Python 3.13.10 实机运行栈帧自省代码时最常见的报错与结构性误判，按现象对照触发原因和处理方式，方便在写审计、诊断或测试断言代码时快速排错。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ValueError: call stack is not deep enough` | 在模块顶层调用 _getframe(1) 或传入超过实际调用层数的正深度 | 先确认调用位置与所需层数，封装调用深度时先校验为非负整数并捕获 ValueError |
| `AttributeError` 提示无 tb_frame 属性 | 把 frame 帧对象误传给只接收 traceback 的 getinnerframes | 区分首参类型：抓活跃栈用 frame 给 getouterframes，解析异常链把 e.__traceback__ 给 getinnerframes |
| 把 fi[0] 当文件名打印出帧对象 | 误记 FrameInfo 字段顺序，以为第 0 位是 filename | 改用 .filename、.function、.lineno 命名属性；fi[0] 对应 frame 而 fi[1] 才是文件名 |
| 把 getframeinfo 返回值当下标 [0] 取路径 | 以为 getframeinfo 返回 FrameInfo 且首元素是文件名 | getframeinfo 返回五字段 Traceback，首元素 filename 只是下标碰巧为 0，应统一用 .filename |
| 误以为 getinnerframes 结果内层在前 | 把沿 tb_next 收集的外到内顺序与 stack 的内到外顺序混淆 | 记住 traceback 链首节点是外层 tb 帧，getinnerframes 结果外层在前；需要反向再反转列表 |
| 长期缓存 inspect.stack() 原列表导致内存上涨 | FrameInfo 持有 frame 引用，帧又拽住局部变量形成长引用链 | 只保存 function、lineno、filename 投影出的纯值列表，用完 del 临时帧与栈引用 |
| 在 -c 或 stdin 执行时硬断言 code_context 非空 | 标准输入或命令行字符串没有磁盘源文件供 linecache 读取 | 断言时兼容 code_context 与 index 为 None 的情况，文件名用布尔相等比较不硬打印 |

## 命名元组不可变性、context 上下文行数与引用投影

进阶脚本聚焦四组深层机制：嵌套函数内正深度越界与负深度回落到当前帧的统一规律；inspect.stack、getouterframes、getinnerframes 的 context 参数如何影响 code_context 与 index；FrameInfo 作为具名元组的不可变性与 _replace 语义；以及为什么 _replace 不会克隆帧、而轻量投影才能切断帧引用。

```python
import inspect
import sys

FRAME_FIELDS = ('frame', 'filename', 'lineno', 'function', 'code_context', 'index')
TB_FIELDS = ('filename', 'lineno', 'function', 'code_context', 'index')

def probe_exc(fn, exc_cls, msg=None):
    try:
        fn()
        return False
    except exc_cls as e:
        return True if msg is None else str(e) == msg
    except Exception:
        return False

def inner_neg_probe():
    f = sys._getframe(0)
    is_module3 = sys._getframe(3) is f.f_back.f_back.f_back and sys._getframe(3).f_code.co_name == '<module>' and sys._getframe(3).f_back is None
    err4 = False
    try:
        sys._getframe(4)
    except ValueError as e:
        err4 = str(e) == 'call stack is not deep enough'
    except Exception:
        err4 = False
    err50 = False
    try:
        sys._getframe(50)
    except ValueError:
        err50 = True
    except Exception:
        err50 = False
    res = (is_module3 and err4 and err50 and sys._getframe(-1) is f and sys._getframe(-7) is f
           and inspect.currentframe() is f and f.f_code.co_filename == __file__)
    del f
    return res

def mid_neg_probe():
    return inner_neg_probe()

def outer_neg_probe():
    return mid_neg_probe()

ok1 = outer_neg_probe()

def inner_fn():
    f = sys._getframe(0)
    st1 = inspect.stack()
    st3 = inspect.stack(3)
    go_self = inspect.getouterframes(f)
    go_back = inspect.getouterframes(f.f_back)
    go_back_ctx = inspect.getouterframes(f.f_back, context=2)
    fi0 = st3[0]
    s_ctx_ok = (isinstance(st1, list) and len(st1) == 4
                and isinstance(fi0.code_context, list) and 1 <= len(fi0.code_context) <= 3
                and isinstance(fi0.index, int) and 0 <= fi0.index < len(fi0.code_context))
    outer_order_ok = ([x.function for x in go_self] == ['inner_fn', 'mid_fn', 'outer_fn', '<module>']
                      and [x.function for x in go_back] == ['mid_fn', 'outer_fn', '<module>']
                      and len(go_back_ctx) == 3
                      and all(isinstance(x.code_context, list) and 1 <= len(x.code_context) <= 2 for x in go_back_ctx))
    namedtuple_ok = (isinstance(fi0, tuple)
                     and list(fi0._asdict().keys()) == list(FRAME_FIELDS)
                     and probe_exc(lambda: setattr(fi0, 'function', 'other'), AttributeError))
    fi_copy = fi0._replace(lineno=fi0.lineno + 100)
    replace_ok = (fi_copy.lineno == fi0.lineno + 100 and fi0.lineno != fi_copy.lineno
                  and fi_copy.function == fi0.function and fi_copy.frame is fi0.frame)
    lightweight = [(x.function, x.lineno, x.filename == __file__) for x in st1]
    summary_ok = (len(lightweight) == 4
                  and all(isinstance(a, str) and isinstance(b, int) and c is True for a, b, c in lightweight)
                  and all(x.frame.f_code.co_name == x.function for x in st1))
    del f, st1, st3, go_self, go_back, go_back_ctx, fi0, fi_copy
    return s_ctx_ok, outer_order_ok, namedtuple_ok, replace_ok, summary_ok

def mid_fn():
    return inner_fn()

def outer_fn():
    return mid_fn()

s_ctx_ok, outer_order_ok, namedtuple_ok, replace_ok, summary_ok = outer_fn()

def raise_deep():
    raise ValueError('chain_probe')

def catch_mid():
    try:
        raise_deep()
    except ValueError as e:
        tb = e.__traceback__
        gi3 = inspect.getinnerframes(tb, context=3)
        inner_ctx_ok = ([fi.function for fi in gi3] == ['catch_mid', 'raise_deep']
                        and all(isinstance(fi.code_context, list) and 1 <= len(fi.code_context) <= 3 for fi in gi3)
                        and all(isinstance(fi.index, int) and 0 <= fi.index < len(fi.code_context) for fi in gi3))
        gfi_frame = inspect.getframeinfo(tb.tb_frame)
        gfi_tb = inspect.getframeinfo(tb)
        gfi_frame_ok = (type(gfi_frame).__name__ == 'Traceback' and len(gfi_frame) == 5
                        and tuple(gfi_frame._fields) == TB_FIELDS and gfi_frame.function == 'catch_mid'
                        and gfi_frame._asdict()['lineno'] == gfi_frame.lineno and not hasattr(gfi_frame, 'frame'))
        gfi_tb_head_ok = (type(gfi_tb).__name__ == 'Traceback' and gfi_tb.function == tb.tb_frame.f_code.co_name
                          and gfi_tb.lineno == tb.tb_lineno and gfi_tb.filename == __file__)
        inner_lineno_ok = [fi.lineno for fi in gi3] == [tb.tb_lineno, tb.tb_next.tb_lineno]
        return inner_ctx_ok, gfi_frame_ok, gfi_tb_head_ok and inner_lineno_ok

inner_ctx_ok, gfi_frame_ok, gfi_head_lineno_ok = catch_mid()

def order_inner_fn():
    st_local = inspect.stack()
    names_local = [x.function for x in st_local]
    del st_local
    return names_local

def order_mid_fn():
    return order_inner_fn()

def order_outer_fn():
    return order_mid_fn()

stack_names_for_order = order_outer_fn()
def raise_for_order():
    raise ValueError('order_cmp')
def catch_for_order():
    try:
        raise_for_order()
    except ValueError as e:
        return [fi.function for fi in inspect.getinnerframes(e.__traceback__)]
tb_names_for_order = catch_for_order()
order_contrast_ok = (stack_names_for_order == ['order_inner_fn', 'order_mid_fn', 'order_outer_fn', '<module>']
                     and tb_names_for_order == ['catch_for_order', 'raise_for_order'])
del stack_names_for_order, tb_names_for_order

results = [
    ('deep_positive_overflow_negative_current', ok1),
    ('stack_context_arg_and_index_bounds', s_ctx_ok),
    ('outerframes_start_self_vs_parent', outer_order_ok),
    ('frameinfo_namedtuple_immutable_dict', namedtuple_ok),
    ('frameinfo_replace_preserves_frame', replace_ok),
    ('lightweight_summary_no_frame_ref', summary_ok),
    ('innerframes_context_lines_valid', inner_ctx_ok),
    ('getframeinfo_accepts_frame_returns_traceback', gfi_frame_ok),
    ('getframeinfo_tb_head_matches_tb_lineno', gfi_head_lineno_ok),
    ('stack_vs_tb_direction_contrast', order_contrast_ok),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10 and all(v is True for _, v in results)
for k, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
deep_positive_overflow_negative_current=true
stack_context_arg_and_index_bounds=true
outerframes_start_self_vs_parent=true
frameinfo_namedtuple_immutable_dict=true
frameinfo_replace_preserves_frame=true
lightweight_summary_no_frame_ref=true
innerframes_context_lines_valid=true
getframeinfo_accepts_frame_returns_traceback=true
getframeinfo_tb_head_matches_tb_lineno=true
stack_vs_tb_direction_contrast=true
```

`deep_positive_overflow_negative_current=true` 在 outer_neg_probe、mid_neg_probe、inner_neg_probe 三层函数嵌套下再次确认了深度算术的精确边界：从 inner_neg_probe 内部看，深度 0 是自己，深度 1 是 mid_neg_probe，深度 2 是 outer_neg_probe，深度 3 就是 f_back 走三步后到达的模块帧 <module>（且它的 f_back 为 None），因此深度 4 和深度 50 都稳定抛出消息完全相同的 ValueError。与正数越界形成鲜明对照的是，同一作用域内 _getframe(-1) 和 _getframe(-7) 都返回当前帧 f 本身。这组对比比只看模块顶层更有说服力，因为它排除了「负深度被解释成模块帧」的巧合——在函数内部负深度依然返回函数当前帧，说明实现上并没有把负数当成反向索引去遍历 f_back。后续封装自己的 get_caller(depth) 工具时，最稳的做法是显式 if depth 小于 0 抛 ValueError，再调用 sys._getframe(depth)。

接下来两行把 context 参数和 getouterframes 的起点讲透。`stack_context_arg_and_index_bounds=true` 显示：inspect.stack() 默认返回 4 帧列表（inner_fn、mid_fn、outer_fn、<module>），而传入位置参数 context 为 3 调用 inspect.stack(3) 时，首项 fi0 的 code_context 是列表，元素个数在 1 到 3 之间，index 是整数且满足从 0 开始的小于列表长度下标约束。code_context 与 index 的设计本意是：linecache 读取源文件时截取当前行附近最多 context 行源代码文本放进 code_context，index 标明当前执行行在这小段列表里的下标，这样调试器可以把上下文代码整段展示并高亮 index 那一行。`outerframes_start_self_vs_parent=true` 进一步确认 getouterframes 的起点规则：传 f 本身时返回列表从 inner_fn 开始共 4 项，传 f.f_back 时从 mid_fn 开始共 3 项，传 context 为 2 时每一项的 code_context 列表长度都不超过 2。也就是说 getouterframes(frame) 并不「跳过」你给的帧，它的名字 outer 指的是沿着 frame 的 f_back 向外延伸，起点帧本身一定占列表第 0 项。想从调用者开始抓就传 f.f_back 或抓完列表后切掉首项，两种写法结果一致。

`frameinfo_namedtuple_immutable_dict=true` 和 `frameinfo_replace_preserves_frame=true` 揭示了 FrameInfo 的类型本质与引用边界。fi0 不仅是 inspect 模块定义的一个类实例，它同时 isinstance 于内置 tuple（Python 的 collections.namedtuple 子类都继承自 tuple），所以既能取下标也能解包，并且字段在实例创建后不可重新赋值——脚本尝试给 fi0.function 赋新字符串会直接触发 AttributeError。它的 _asdict() 返回普通字典，键的插入顺序与 _fields 完全一致，方便直接转成 JSON 友好的键值结构（不过如果直接 _asdict() 整个 FrameInfo 再 json.dumps，第 0 个键 frame 的 frame 对象不可 JSON 序列化会抛 TypeError，这点在序列化前务必剔除 frame 字段）。_replace 方法演示了一个特别重要的引用语义：fi0._replace 把 lineno 改成原行号加 100 后，新对象 fi_copy.lineno 变了、原对象 fi0.lineno 保持不动、function 保持原值，而 fi_copy.frame 与 fi0.frame 依然指向同一个帧对象。也就是说 _replace 只是按具名元组槽位构造一个新元组，它既不修改正在运行的栈帧行号，也不会复制或克隆出一个新的 Python 虚拟机栈帧。理解了这一点，就不会误以为改 FrameInfo 能改变程序运行状态——栈自省读取的是现场快照描述，绝不是控制执行的手段。

收尾四行把异常链上下文、行号一致性与方向对照补齐。`lightweight_summary_no_frame_ref=true` 验证了实用投影写法：从 st1 提取每项的 (function, lineno, filename 是否等于 __file__) 组成纯值三元组列表，得到四项且类型分别为字符串、整数、布尔值，同时脚本断言了 st1 中每一项的 x.frame.f_code.co_name 都等于 x.function——这解释了为什么函数名属性叫 function：对于普通 Python 函数帧它就是代码对象的 co_name，而对于模块帧 co_name 是 <module>。`innerframes_context_lines_valid=true` 证明 getinnerframes 同样支持 context 关键字参数（传 context 为 3 时返回的两项都是六字段 FrameInfo，code_context 长度在 1 到 3 之间，index 均在合法下标范围内），函数名顺序仍是 catch_mid 然后 raise_deep。`getframeinfo_accepts_frame_returns_traceback=true` 补上了函数类型矩阵的一块拼图：inspect.getframeinfo 不仅接受 traceback，传一个 frame 对象（这里是 tb.tb_frame）也能正常返回五字段 Traceback 具名元组，.function 为 catch_mid，_asdict 里的 lineno 与属性值一致，并且实例上没有 frame 属性。这正是它和 getinnerframes 最锋利的行为分界：getframeinfo 内部只需要定位一个位置（frame 或 traceback 皆可），而 getinnerframes 要沿链表逐个读 tb_frame 和 tb_next，传帧对象自然报 AttributeError。`getframeinfo_tb_head_matches_tb_lineno=true` 用精确行号证明了对应关系：getframeinfo(tb) 的 lineno 等于 tb.tb_lineno，getinnerframes(tb) 返回两项的 lineno 列表精确等于两个节点的 tb.tb_lineno 组成的列表——也就是说 FrameInfo.lineno 与 Traceback.lineno 都来自 traceback 节点记录的传播行号，而不是随意取的当前 f_lineno。最后 `stack_vs_tb_direction_contrast=true` 用一条全新的三函数调用链与一次独立异常做并排对照：order_outer_fn 到 order_mid_fn 到 order_inner_fn 的 inspect.stack 名字列表是内层 order_inner_fn 打头、模块 <module> 收尾；而在 catch_for_order 捕获 raise_for_order 异常后，getinnerframes 给出的顺序却是外层 catch_for_order 在前、内层 raise_for_order 在后。方向相反的根因在于两条指针链的指向语义不同：f_back 指向「我的调用者」，天然从内向外追溯祖先；tb_next 指向异常传播链上的下一个更内层执行点，traceback 链表从外部建立追踪的帧一路串到抛出异常的底层帧。写日志展示「调用栈」时记住这套指针语义，就再也不会把两种列表的顺序写反。

## 注意事项与适用边界

- 本篇只演示同步主动帧内省，不展开行跟踪钩子或断点调试器机制；在 CPython 上 currentframe 非 None，跨实现使用时建议判空或优先确认平台支持。
- FrameInfo 第 0 项是完整 frame 对象，把 inspect.stack 原列表挂到全局缓存会同时拽住整串栈帧及其局部变量，务必提取纯值字段后释放引用。
- sys._getframe 对正深度越界抛 ValueError，而本机实测负深度返回当前帧；业务封装请只接受非负整数深度，不要依赖负深度落点的跨版本稳定性。
- 在命令行 -c 或标准输入执行代码时没有磁盘源文件，code_context 与 index 实测为 None，断言这两项时需兼容 None，文件路径比较用布尔判断。

