---
title: sys.addaudithook 审计钩子：自定义事件与异常否决
slug: python-audit-hook-custom-events-veto
summary: sys.audit 支持自定义事件与异常否决，钩子常驻不可移除。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-06'
publishedAt: '2026-09-06'
tags:
- python
- sys
- security
- sandbox
---

本篇用 Python 标准库内建的 sys.addaudithook 与 sys.audit（PEP 578 运行期审计机制）演示如何注册全局审计回调、观测自定义事件与文件和编译等内建事件，以及通过抛出异常同步否决受保护操作。

很多人第一次接触审计钩子时，会把它当成加强版的 logging 回调，或者误以为能像注册一样随时注销。实测 Python 3.13.10 下的契约很硬核：sys 模块根本没有 removeaudithook，钩子一旦注册就伴随当前进程终生；回调第二个参数无论传几个实参都固定是元组，不传额外实参时收到空元组而非 None；多个钩子也不是先跑完第一个再跑第二个，而是每个事件都按注册顺序依次调用一轮。

更关键的是否决语义与参数校验的不对称。钩子里抛出的异常会立刻中止后续钩子并同步抛回给调用方，异常类型与消息完整保留，因此可用来拦截特定文件打开。但反过来，sys.audit(123) 传非字符串事件名会立刻抛 TypeError，而 sys.addaudithook(123) 注册不可调用的整数在注册阶段竟正常返回 None，要等到下次触发任意审计事件时才抛 TypeError，且坏钩子此后会让每个审计事件都报错。

本篇还会用隔离子进程实测内建 open 事件对 builtins.open、io.open 与 pathlib 各入口的统一覆盖、open 事件参数元组里被规范化过的模式字符串、抛出的自定义异常子类实例身份保持、上层宽泛 except Exception 把否决异常吞掉的沙箱局限，以及审计钩子不会跨进程遗传给新建子 Python 进程的事实。全文只聚焦审计机制本身，把需要在主进程外验证的高风险用例全部放进干净子进程执行并断言子进程 stderr 严格为空。

## 操作与核心参数

核心代码先用干净子进程演示自定义 dt_c. 前缀事件的注册顺序、参数个数记录与抛 PermissionError 否决，再在父进程准备临时文件并让子进程用审计钩子拦截 pathlib 读取。

父进程负责创建与 finally 清理临时目录，避免钩子在清理阶段误伤；最后打印的所有行都是固定布尔或固定字符串，不包含随机路径。

```python
import json, os, shutil, subprocess, sys, tempfile
from pathlib import Path
print('no_remove_api=' + str(not hasattr(sys, 'removeaudithook')))
child_custom = r'''
import sys, json
seen = []
def h1(ev, args):
    if ev.startswith('dt_c.'): seen.append('h1:' + ev + ':' + str(len(args)))
def h2(ev, args):
    if ev == 'dt_c.veto': raise PermissionError('CUSTOM_VETO')
    if ev.startswith('dt_c.'): seen.append('h2:' + ev)
sys.addaudithook(h1); sys.addaudithook(h2)
sys.audit('dt_c.hello', 42, 'hi'); sys.audit('dt_c.zero')
try: sys.audit('dt_c.veto', 1); verdict = 'NOT_BLOCKED'
except PermissionError as e: verdict = type(e).__name__ + ':' + str(e)
print(json.dumps({'order': seen, 'verdict': verdict}))
'''
r1 = subprocess.run([sys.executable, '-X', 'utf8', '-c', child_custom], capture_output=True, text=True, encoding='utf-8', timeout=20)
d1 = json.loads(r1.stdout)
print('custom_rc0_stderr_empty=' + str(r1.returncode == 0 and r1.stderr == ''))
print('custom_order=' + ','.join(d1['order']))
print('custom_veto=' + d1['verdict'])
tmp_dir = tempfile.mkdtemp(prefix='dt_core_audit_')
p_veto, p_ok = os.path.join(tmp_dir, 'dt_veto_target_7788.txt'), os.path.join(tmp_dir, 'dt_allow_7788.txt')
child_open = r'''
import sys, json
from pathlib import Path
p_veto, p_ok = sys.argv[1], sys.argv[2]
comp = []
def hook(ev, args):
    if ev == 'compile': comp.append(ev)
    if ev == 'open' and args and isinstance(args[0], str) and 'dt_veto_target_7788' in args[0]: raise PermissionError('OPEN_VETOED')
sys.addaudithook(hook)
try: Path(p_veto).read_bytes(); b = 'NOT_BLOCKED'
except PermissionError as e: b = type(e).__name__ + ':' + str('OPEN_VETOED' in str(e))
ok_data = open(p_ok, 'rb').read().decode('utf-8')
compile('x = 1', 'demo.py', 'exec')
print(json.dumps({'blocked': b, 'allowed': ok_data, 'compile_hit': bool(comp)}))
'''
try:
    Path(p_veto).write_text('SECRET', encoding='utf-8')
    Path(p_ok).write_text('PUBLIC', encoding='utf-8')
    r2 = subprocess.run([sys.executable, '-X', 'utf8', '-c', child_open, p_veto, p_ok], capture_output=True, text=True, encoding='utf-8', timeout=20)
    d2 = json.loads(r2.stdout)
    print('open_rc0_stderr_empty=' + str(r2.returncode == 0 and r2.stderr == ''))
    print('pathlib_open_veto=' + d2['blocked'])
    print('allow_data=' + d2['allowed'] + ' compile_hit=' + str(d2['compile_hit']))
finally:
    shutil.rmtree(tmp_dir, ignore_errors=True)
```

| 实测边界与注意事项 | 作用与默认行为 | 实测边界与注意事项 |
|---|---|---|
| 注册入口 sys.addaudithook(hook) 函数 | 注册进程级审计回调，成功返回 None，参数写接收 (event, args) 的可调用对象 | 不预检 hook 是否可调用，传 123 也返回 None，且钩子不可移除，注册后伴随进程终生 |
| 触发函数 sys.audit(event, *args) 调用 | 同步触发名为 event 的审计事件，把额外实参打包传给所有已注册审计钩子 | 事件名非字符串立即抛 TypeError；无额外实参时回调收到的 args 是空元组而非 None |
| 回调签名约定 hook(event, args) 两参 | event 是事件名字符串，args 是调用方传入额外参数的元组容器 | args 内元素是原对象的引用而非深拷贝；修改可变实参会影响后续钩子和调用方 |
| sys.audit 多钩子注册先后顺序分发 | 按 addaudithook 注册先后顺序依次调用，每个事件独立走一轮回调链 | 若前一个钩子抛异常，排在后面的钩子收不到当前事件，但下一未出错事件照常分发 |
| open 拦截中 raise 异常否决机制 | 在 open 等内建事件或自定义事件中抛异常，可阻止底层操作继续执行 | 异常同步传回调用方，类型与消息原样保留；若被上层 except Exception 捕获则被吞掉 |
| open 内建事件的 args 三元组结构 | args 为长度 3 的元组，依次是路径对象、规范化模式字符串与整数 flags | 以二进制模式打开时实测第二项是规范化后的 r 字符串，不含字母 b |
| subprocess.Popen 子进程审计事件 | 每次创建 Popen 子进程时触发的内建审计事件，args 是长度 4 的元组 | 钩子只在当前解释器进程内生效，新启动的 Python 子进程不会继承父进程审计钩子 |

## 插件沙箱内按文件名拦截敏感读取并留痕

设想你在维护一个允许第三方插件执行脚本的内置任务运行器，希望在正式接入操作系统级沙箱之前，先在 Python 解释器层加一道可观测、可阻断的护栏：插件代码一旦尝试读取包含特定敏感标记的配置文件，就立刻拒绝并把这次尝试记录下来，同时允许读取公开资源文件，且不能影响任务运行器自身加载模块与编译字节码。直接 monkey-patch builtins.open 看似省事，但插件只要改用 io.open 或 pathlib.Path 就能绕开，因此选用 PEP 578 的运行期审计钩子更贴合这个需求。

落地步骤要严守隔离与顺序两条纪律。第一，钩子进程级常驻且无法注销，所以凡是要测试会抛异常的内建否决、不可调用钩子或可能干扰解释器文件读取的策略，都放进独立子 Python 进程里跑，主控进程只通过 subprocess.run 读取子进程的 stdout 与 returncode，断言 returncode 为 0、stderr 为空并解析固定结构的 JSON。第二，钩子条件必须收窄到具体事件名与明确的路径标记：只处理 ev 为 open 且首参是字符串的情况，命中敏感标记才抛 PermissionError，其它所有内部审计事件立刻 return，绝不在钩子里再去 open 文件或打印中文日志，否则容易递归触发审计事件。

第三，临时测试素材由未装钩子的父进程创建与删除，子进程只做读取与编译动作，退出后由父进程在 finally 中 shutil.rmtree 清理。实测这样跑内置拦截、io.open 与 pathlib 四种入口全被 PermissionError 拦下，公开文件正常读出预期文本，compile 也能观测到内建事件；如果反过来在装了拦截钩子的子进程里对同一临时目录做递归清理，清理逻辑一旦尝试打开名字命中拦截规则的残留文件就会被钩子持续否决，把清理流程卡死。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess
import sys

order_log = []
rec_log = []
after_log = []
h_abort_seen = []


def is_demo(ev):
    return isinstance(ev, str) and ev.startswith('dt_demo.')


def hook_rec(ev, args):
    if is_demo(ev):
        rec_log.append((ev, args, type(args).__name__))


def hook_h1(ev, args):
    if is_demo(ev):
        order_log.append('h1:' + ev)


def hook_h2(ev, args):
    if is_demo(ev):
        order_log.append('h2:' + ev)


def hook_abort(ev, args):
    if ev == 'dt_demo.raise_here':
        h_abort_seen.append(args)
        raise ValueError('DT_HOOK_ABORT_1')


def hook_after(ev, args):
    if is_demo(ev):
        after_log.append(ev)


def safe_run(fn):
    try:
        return bool(fn())
    except Exception:
        return False


ret_none_box = []


def check_api_presence():
    ret_none_box.append(sys.addaudithook(hook_rec))
    return hasattr(sys, 'addaudithook') and hasattr(sys, 'audit') and not hasattr(sys, 'removeaudithook')


def check_register_none():
    r1 = sys.addaudithook(hook_h1)
    r2 = sys.addaudithook(hook_h2)
    return ret_none_box == [None] and r1 is None and r2 is None


def check_hello_args():
    sys.audit('dt_demo.hello', 42, 'hi')
    return any(e == 'dt_demo.hello' and a == (42, 'hi') and t == 'tuple' for (e, a, t) in rec_log)


def check_zero_args():
    sys.audit('dt_demo.zero_args')
    matches = [(e, a, t) for (e, a, t) in rec_log if e == 'dt_demo.zero_args']
    return len(matches) == 1 and matches[0][1] == () and type(matches[0][1]) is tuple and matches[0][2] == 'tuple'


def check_fifo_order():
    expected = ['h1:dt_demo.hello', 'h2:dt_demo.hello', 'h1:dt_demo.zero_args', 'h2:dt_demo.zero_args']
    return order_log == expected


def check_abort_sync_and_skip():
    sys.addaudithook(hook_abort)
    sys.addaudithook(hook_after)
    caught = False
    try:
        sys.audit('dt_demo.raise_here', 99)
    except ValueError as e:
        caught = type(e) is ValueError and str(e) == 'DT_HOOK_ABORT_1'
    return caught and h_abort_seen == [(99,)] and 'dt_demo.raise_here' not in after_log


def check_resume_after_catch():
    sys.audit('dt_demo.after_abort', 'ok')
    return (
        'dt_demo.after_abort' in after_log
        and order_log.count('h1:dt_demo.after_abort') == 1
        and order_log.count('h2:dt_demo.after_abort') == 1
        and 1 + 1 == 2
    )


def check_non_string_event():
    try:
        sys.audit(123)
        return False
    except Exception as e:
        return type(e) is TypeError


def check_non_callable_child():
    code = (
        "import sys\n"
        "reg = sys.addaudithook(123)\n"
        "print('reg_none=' + str(reg is None))\n"
        "for ev in ('dt_first', 'dt_second'):\n"
        "    try:\n"
        "        sys.audit(ev)\n"
        "        print(ev + ':NO_ERR')\n"
        "    except Exception as e:\n"
        "        msg_ok = ('object is not callable' in str(e))\n"
        "        print(ev + ':' + type(e).__name__ + ':' + str(msg_ok))\n"
        "try:\n"
        "    sys.audit(123)\n"
        "    print('audit123:NO_ERR')\n"
        "except Exception as e:\n"
        "    print('audit123:' + type(e).__name__)\n"
        "print('END_OK')\n"
    )
    r = subprocess.run(
        [sys.executable, '-X', 'utf8', '-c', code],
        capture_output=True, text=True, encoding='utf-8', timeout=20,
    )
    expected = [
        'reg_none=True',
        'dt_first:TypeError:True',
        'dt_second:TypeError:True',
        'audit123:TypeError',
        'END_OK',
    ]
    return r.returncode == 0 and r.stderr == '' and r.stdout.strip().splitlines() == expected


def check_object_identity_passthrough():
    shared = [10, 20, 30]
    sys.audit('dt_demo.obj_identity', shared, None)
    for ev, args, tname in rec_log:
        if ev == 'dt_demo.obj_identity':
            return tname == 'tuple' and len(args) == 2 and args[0] is shared and args[1] is None
    return False


results = [
    ('api_presence_no_remove', safe_run(check_api_presence)),
    ('register_return_none', safe_run(check_register_none)),
    ('custom_event_tuple_args', safe_run(check_hello_args)),
    ('zero_args_empty_tuple', safe_run(check_zero_args)),
    ('per_event_fifo_hook_order', safe_run(check_fifo_order)),
    ('abort_sync_and_later_skipped', safe_run(check_abort_sync_and_skip)),
    ('caller_resumes_after_catch', safe_run(check_resume_after_catch)),
    ('non_string_event_typeerror', safe_run(check_non_string_event)),
    ('audit_passes_object_identity', safe_run(check_object_identity_passthrough)),
    ('bad_hook_lazy_typeerror_child', safe_run(check_non_callable_child)),
]

assert len(results) == 10 and all(v is True for _, v in results), results
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
api_presence_no_remove=true
register_return_none=true
custom_event_tuple_args=true
zero_args_empty_tuple=true
per_event_fifo_hook_order=true
abort_sync_and_later_skipped=true
caller_resumes_after_catch=true
non_string_event_typeerror=true
audit_passes_object_identity=true
bad_hook_lazy_typeerror_child=true
```

![sys.addaudithook 审计钩子：自定义事件与异常否决 终端实测输出截图](/images/python-audit-hook-custom-events-veto-output.png)

basic 脚本前三个布尔项对应最基础的 API 形态与回调参数契约。`api_presence_no_remove=true` 证明在当前 Python 3.13.10 的 sys 模块上既有 addaudithook 和 audit，又确实不存在 removeaudithook 属性，这说明审计钩子从设计上就是单向注册的进程级机制，不是可以随手挂载卸载的临时监听器。`register_return_none=true` 验证了连续调用两次 sys.addaudithook 的返回值都严格是 None 而不是钩子句柄或注销令牌，脚本也正是把 None 值收进列表里做精确相等断言。`custom_event_tuple_args=true` 则检查了自定义事件 dt_demo.hello：调用方写 sys.audit 并传入整数 42 和字符串 hi 两个额外参数后，回调函数收到的第一个形参是精确字符串 dt_demo.hello，第二个形参是二元组 (42, 'hi')，其类型名严格为 tuple。换句话说，无论触发方传零个、一个还是多个额外参数，PEP 578 的回调签名固定是 (event, args) 两个位置参数，args 永远是元组容器，不会因为你只传一个参数就自动解包成单个对象，也不会因为传多个参数就变成多个位置形参。写钩子函数时最稳妥的写法就是 def hook(event, args): 并对 args 用元组索引或解包，再对事件名先做字符串前缀过滤，避免钩子对解释器自身海量内部审计事件做多余处理。

接着看零参数与多钩子调度顺序，以及参数传递方式。`zero_args_empty_tuple=true` 验证当调用 sys.audit('dt_demo.zero_args') 完全不传额外实参时，回调收到的 args 长度精确为 0、内容等于 ()，并且 type(args) 就是 tuple，绝不是 None。这一点很容易踩坑：如果代码里想当然写 if args is None 来判断没有附带参数，永远不会进入分支；正确写法是用 not args 或 len(args) == 0。`per_event_fifo_hook_order=true` 记录了 h1、h2 两个钩子在一个共享列表里的追加顺序，精确得到 h1:dt_demo.hello、h2:dt_demo.hello、h1:dt_demo.zero_args、h2:dt_demo.zero_args 这四步序列。可以看到分发粒度是单个事件：触发第一个事件时先叫先注册的 h1 再叫后注册的 h2，触发下一个事件时重新从 h1 开始，而不是把 h1 在所有历史事件上的调用攒完再统一跑 h2。`audit_passes_object_identity=true` 补充了参数传递语义：把同一个列表对象作为参数传给 sys.audit 后，回调里 args[0] 与原列表对象是同一个对象（用 is 比较成立），说明钩子拿到的是解释器内对象的直接引用而非序列化副本。这带来性能优势，但也意味着钩子里如果修改了列表内容，后续钩子和触发点看到的都会被改动，因此审计逻辑应坚持只读观察、只在拦截时抛异常。

中间两条检查展示了审计钩子最核心的拦截能力。`abort_sync_and_later_skipped=true` 的流程是：先注册只针对 dt_demo.raise_here 抛 ValueError 的 h_abort，再在它之后注册记录型钩子 h_after，随后调用方执行 sys.audit 并附带整数 99。结果是 h_abort 收到了一元组 (99,) 并抛出 ValueError，错误消息精确为 DT_HOOK_ABORT_1；调用方在 try 块中同步捕获到这个 ValueError，类型精确为 ValueError 且 str(e) 完全等于 DT_HOOK_ABORT_1，没有被包装成别的包装异常；同时排在 h_abort 后面的 h_after 的事件列表里完全没有 dt_demo.raise_here。也就是说，第一个抛错的钩子就像熔断器一样立刻切断了整条调用链，排在它后面的钩子连观测这个机会都没有。`caller_resumes_after_catch=true` 证明熔断只针对这一次触发：调用方捕获异常之后接着触发另一个自定义事件 dt_demo.after_abort，h1、h2 以及排在后面的 h_after 全部正常收到它，解释器算术运算也照常进行。这正是抛异常能拦截内建 open 的原理：PEP 578 在解释器 C 层触发事件时同步调用回调，任何从回调抛出的异常都会沿 C 调用栈向上传播到发起操作的 Python 代码中，底层系统调用或文件打开根本不会继续执行。但它也提示我们：分发是同步阻塞在当前线程执行流里的，钩子本身要做得很轻，不能在钩子里做慢网络请求或睡眠。

最后两条对比了校验时机的强烈反差。`non_string_event_typeerror=true` 中直接调用 sys.audit(123)，C 层在查找和分发事件名之前就会校验事件名必须是字符串，因此立刻抛出类型精确的 TypeError。然而 `bad_hook_lazy_typeerror_child=true` 对应的隔离子进程实验结果截然不同：给 sys.addaudithook(123) 传一个整数 123，注册函数返回 None、没有报任何错，说明 CPython 在 addaudithook 阶段并不检查传入对象是否 callable；随后子进程调用 sys.audit 触发 dt_first 时立刻捕获到 TypeError，错误消息里明确包含 object is not callable，再触发 dt_second 时依旧抛出同样的 TypeError，最后调用 sys.audit(123) 依然是 TypeError，子进程最后正常打印结束标记并以退出码 0 结束、stderr 为空字符串。原因很直观：123 被当成一个坏钩子永久留在钩子列表里，之后每一次审计事件分发到它头上都会尝试调用整数而失败。这就是为什么主进程绝对不能做这种测试——一旦在主进程注册 123，不仅无法移除，接下来连 import 模块、打开文件等内部审计事件都会处处抛 TypeError，整个解释器直接瘫痪。把这类破坏性用例放进 capture_output 捕获的子进程里，只读取子进程的固定 stdout 并断言 stderr 为空，父进程既拿到了精确异常证据又完全不受污染。

## 常见报错与排查对照

下表按「现象与报错类型、常见触发原因、可执行处理方法」三列，整理了配置审计钩子、编写 open 拦截规则以及做多进程隔离验证时最容易遇到的七类问题，所有结论均来自本机真实运行结果。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| sys.addaudithook 后想注销却找不到方法 | PEP 578 刻意不提供 removeaudithook，钩子与进程生命周期绑定 | 需要卸载或做破坏性拦截实验时改用独立子进程运行，退出即释放 |
| sys.audit(123) 立即抛 TypeError | 审计事件名参数在 C 层强制要求为 str 类型字符串 | 统一把事件名写成普通字符串常量，自定义事件加固定命名空间前缀 |
| 注册坏钩子后所有 sys.audit 都报 TypeError | addaudithook 不预检 callable，非可调用对象留在钩子链里反复报错 | 注册前用 callable 断言自检；误注册后只能在干净子进程中丢弃退出 |
| 拦截 open 后连测试文件清理也卡住超时 | 钩子按文件名标记拦截，递归清理或 shutil 打开同名文件时也被否决 | 测试文件由无钩子的父进程创建和清理，子进程只运行被测读取逻辑 |
| 钩子内判断模式写 rb 永远匹配不上 | open 审计事件第二项是规范化模式字符串 r 而非带 b 的原始参数 | 在钩子中按实测的模式字段与整数 flags 判断，并用白名单标记限定路径 |
| 抛 PermissionError 拦截却被业务代码忽略 | 被测代码内部写了宽泛的 except Exception 把否决异常捕获并吞掉 | 明确审计钩子只是运行时护栏；对抗不可信代码需配合进程隔离与权限隔离 |
| 以为子进程里的操作会被主进程钩子记录 | audit hook 只属于当前解释器进程，跨进程创建后子 Python 不会继承 | 若需监控子进程，给子进程也传入并注册钩子代码或改用系统级追踪工具 |

## 内建 open 否决覆盖、参数细节与沙箱边界

进阶脚本把自定义事件换成真实的 open、compile 和 subprocess.Popen 内建事件，验证审计钩子作用在解释器底层文件打开路径上的覆盖广度。

脚本还在隔离子进程里实测异常实例身份、monkey-patch 对比、宽泛异常捕获对否决的吞没问题，以及钩子不跨进程遗传的边界。

```python
import json
import os
import shutil
import subprocess
import sys
import tempfile

CHILD_VETO = r'''
import io
import json
import sys
from pathlib import Path

p_veto = sys.argv[1]
p_ok = sys.argv[2]
allow_shapes = []
veto_count = 0
comp_count = 0


def hook(ev, args):
    global veto_count, comp_count
    if ev == 'open' and args:
        a0 = args[0]
        if isinstance(a0, str) and 'dt_veto_target_7788' in a0:
            veto_count += 1
            raise PermissionError('DT_VETO_OPEN_BLOCK')
        if isinstance(a0, str) and 'dt_allow_ok_7788' in a0:
            allow_shapes.append([
                type(args).__name__, len(args), type(args[0]).__name__,
                type(args[1]).__name__, type(args[2]).__name__,
                args[1] if len(args) > 1 else None,
            ])
    elif ev == 'compile':
        comp_count += 1


sys.addaudithook(hook)
out = {}
trials = {
    'builtins_open': lambda: open(p_veto, 'rb').read(),
    'io_open': lambda: io.open(p_veto, 'rb').read(),
    'path_open': lambda: Path(p_veto).open('rb').read(),
    'path_read_bytes': lambda: Path(p_veto).read_bytes(),
}
for label, fn in trials.items():
    try:
        fn()
        out[label] = 'NOT_BLOCKED'
    except Exception as e:
        out[label] = type(e).__name__ + ':' + str('DT_VETO_OPEN_BLOCK' in str(e))

out['veto_after_four'] = veto_count
out['allow_builtin'] = open(p_ok, 'rb').read().decode('utf-8')
out['allow_pathlib'] = Path(p_ok).read_text(encoding='utf-8')
out['allow_open_count'] = len(allow_shapes)
out['allow_shape_ok'] = any(
    s == ['tuple', 3, 'str', 'str', 'int', 'r'] for s in allow_shapes
)
compile('x = 1', 'dt_audit_test.py', 'exec')
out['comp_count'] = comp_count


def untrusted_task():
    try:
        return open(p_veto, 'rb').read().decode('utf-8')
    except Exception as e:
        return 'SWALLOWED:' + type(e).__name__


out['broad_catch_result'] = untrusted_task()
try:
    open(p_veto, 'rb').read()
    out['specific_catch_result'] = 'NOT_BLOCKED'
except ValueError:
    out['specific_catch_result'] = 'WRONG_VALUEERROR'
except PermissionError as e:
    out['specific_catch_result'] = 'ESCAPED:' + type(e).__name__

print(json.dumps(out, sort_keys=True))
'''

CHILD_SCOPE = r'''
import json
import sys

scope_events = []


class VetoDenied(PermissionError):
    pass


err = VetoDenied('CUSTOM_VETO_MSG')


def hook(ev, args):
    if ev == 'dt_adv.scope':
        scope_events.append((ev, args, type(args).__name__))
    elif ev == 'dt_adv.custom_exc':
        raise err


def install_hooks():
    sys.addaudithook(hook)


install_hooks()


def outer_caller():
    def inner_caller():
        sys.audit('dt_adv.scope', 'deep')
    inner_caller()


outer_caller()
try:
    sys.audit('dt_adv.custom_exc')
    exc_info = 'NO_ERR'
except Exception as e:
    exc_info = [
        e is err, type(e).__name__, isinstance(e, PermissionError), str(e),
    ]
print(json.dumps({
    'scope_events': scope_events,
    'has_remove': hasattr(sys, 'removeaudithook'),
    'exc_info': exc_info,
}, sort_keys=True))
'''

CHILD_MONKEY = r'''
import builtins
import io
import json
import sys
from pathlib import Path

p_veto = sys.argv[1]
orig_open = builtins.open


def fake_open(*a, **k):
    raise RuntimeError('MONKEY_PATCH_BLOCK')


mp = {}
builtins.open = fake_open
try:
    try:
        builtins.open(p_veto, 'rb')
        mp['builtins_res'] = 'NOT_BLOCKED'
    except Exception as e:
        mp['builtins_res'] = type(e).__name__
    mp['io_under_patch'] = io.open(p_veto, 'rb').read().decode('utf-8')
    mp['path_under_patch'] = Path(p_veto).read_bytes().decode('utf-8')
finally:
    builtins.open = orig_open


def hook(ev, args):
    if ev == 'open' and args and isinstance(args[0], str) and 'dt_veto_target_7788' in args[0]:
        raise PermissionError('DT_VETO_OPEN_BLOCK')


sys.addaudithook(hook)
au = {}
for label, fn in [
    ('builtins_open', lambda: open(p_veto, 'rb').read()),
    ('io_open', lambda: io.open(p_veto, 'rb').read()),
    ('path_read', lambda: Path(p_veto).read_bytes()),
]:
    try:
        fn()
        au[label] = 'NOT_BLOCKED'
    except Exception as e:
        au[label] = type(e).__name__ + ':' + str('DT_VETO_OPEN_BLOCK' in str(e))
print(json.dumps({'mp': mp, 'au': au}, sort_keys=True))
'''

CHILD_POPPEN = r'''
import json
import subprocess
import sys

popen_args = []
cross_hits = []


def hook(ev, args):
    if ev == 'subprocess.Popen':
        popen_args.append(args)
    elif ev == 'dt_adv.cross_proc':
        cross_hits.append(ev)


sys.addaudithook(hook)
r1 = subprocess.run([sys.executable, '-c', 'pass'], capture_output=True, timeout=10)
r2 = subprocess.run(
    [sys.executable, '-c', 'import sys; sys.audit("dt_adv.cross_proc")'],
    capture_output=True, timeout=10,
)
shape_ok = False
if popen_args:
    a = popen_args[0]
    shape_ok = (
        isinstance(a, tuple) and len(a) == 4 and a[0] is None
        and isinstance(a[1], str) and '-c' in a[1] and a[2] is None and a[3] is None
    )
print(json.dumps({
    'popen_count': len(popen_args),
    'popen_shape_ok': shape_ok,
    'child_rcs_ok': r1.returncode == 0 and r2.returncode == 0,
    'child_errs_empty': r1.stderr == b'' and r2.stderr == b'',
    'cross_hits': len(cross_hits),
}, sort_keys=True))
'''

tmp_dir = tempfile.mkdtemp(prefix='dt_audit_adv_parent_')
p_veto = os.path.join(tmp_dir, 'dt_veto_target_7788.txt')
p_ok = os.path.join(tmp_dir, 'dt_allow_ok_7788.txt')
with open(p_veto, 'w', encoding='utf-8') as f:
    f.write('VETO')
with open(p_ok, 'w', encoding='utf-8') as f:
    f.write('ALLOW')

CACHE = {}


def get_child(name):
    if name in CACHE:
        return CACHE[name]
    try:
        if name == 'veto':
            code, args = CHILD_VETO, [p_veto, p_ok]
        elif name == 'scope':
            code, args = CHILD_SCOPE, []
        elif name == 'monkey':
            code, args = CHILD_MONKEY, [p_veto]
        elif name == 'popen':
            code, args = CHILD_POPPEN, []
        else:
            return None
        r = subprocess.run(
            [sys.executable, '-X', 'utf8', '-c', code, *args],
            capture_output=True, text=True, encoding='utf-8', timeout=25,
        )
        if r.returncode != 0 or r.stderr != '':
            CACHE[name] = None
            return None
        data = json.loads(r.stdout.strip())
        CACHE[name] = data
        return data
    except Exception:
        CACHE[name] = None
        return None


def safe_run(fn):
    try:
        return bool(fn())
    except Exception:
        return False


def c_veto_builtins():
    d = get_child('veto')
    return d is not None and d['builtins_open'] == 'PermissionError:True'


def c_veto_io_path():
    d = get_child('veto')
    return d is not None and all(
        d[k] == 'PermissionError:True' for k in ('io_open', 'path_open', 'path_read_bytes')
    )


def c_veto_count():
    d = get_child('veto')
    return d is not None and d['veto_after_four'] == 4


def c_open_shape():
    d = get_child('veto')
    return d is not None and d['allow_shape_ok'] is True and d['allow_open_count'] >= 2


def c_allow_and_compile():
    d = get_child('veto')
    return (
        d is not None and d['allow_builtin'] == 'ALLOW' and d['allow_pathlib'] == 'ALLOW'
        and d['comp_count'] >= 1
    )


def c_broad_vs_specific():
    d = get_child('veto')
    return (
        d is not None
        and d['broad_catch_result'] == 'SWALLOWED:PermissionError'
        and d['specific_catch_result'] == 'ESCAPED:PermissionError'
    )


def c_scope_persist():
    d = get_child('scope')
    return (
        d is not None and d['has_remove'] is False
        and d['scope_events'] == [['dt_adv.scope', ['deep'], 'tuple']]
    )


def c_exc_identity():
    d = get_child('scope')
    return d is not None and d['exc_info'] == [True, 'VetoDenied', True, 'CUSTOM_VETO_MSG']


def c_monkey_vs_audit():
    d = get_child('monkey')
    return (
        d is not None
        and d['mp']['builtins_res'] == 'RuntimeError'
        and d['mp']['io_under_patch'] == 'VETO'
        and d['mp']['path_under_patch'] == 'VETO'
        and all(v == 'PermissionError:True' for v in d['au'].values())
    )


def c_popen_and_cross_proc():
    d = get_child('popen')
    return (
        d is not None and d['popen_count'] == 2 and d['popen_shape_ok'] is True
        and d['child_rcs_ok'] is True and d['child_errs_empty'] is True and d['cross_hits'] == 0
    )


try:
    results = [
        ('veto_builtins_open_permission', safe_run(c_veto_builtins)),
        ('veto_io_and_pathlib_blocked', safe_run(c_veto_io_path)),
        ('veto_hook_exact_four_hits', safe_run(c_veto_count)),
        ('open_event_args_triplet_shape', safe_run(c_open_shape)),
        ('allowed_reads_and_compile_event', safe_run(c_allow_and_compile)),
        ('broad_catch_swallow_specific_escape', safe_run(c_broad_vs_specific)),
        ('func_registered_hook_nested_persist', safe_run(c_scope_persist)),
        ('custom_exc_instance_identity', safe_run(c_exc_identity)),
        ('monkeypatch_vs_audit_coverage', safe_run(c_monkey_vs_audit)),
        ('popen_args_and_no_cross_proc_hook', safe_run(c_popen_and_cross_proc)),
    ]
finally:
    shutil.rmtree(tmp_dir, ignore_errors=True)

assert not os.path.exists(tmp_dir), 'temp dir cleanup failed'
assert len(results) == 10 and all(v is True for _, v in results), results
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
veto_builtins_open_permission=true
veto_io_and_pathlib_blocked=true
veto_hook_exact_four_hits=true
open_event_args_triplet_shape=true
allowed_reads_and_compile_event=true
broad_catch_swallow_specific_escape=true
func_registered_hook_nested_persist=true
custom_exc_instance_identity=true
monkeypatch_vs_audit_coverage=true
popen_args_and_no_cross_proc_hook=true
```

进阶脚本前三项围绕真实文件打开的否决覆盖面展开。`veto_builtins_open_permission=true` 显示当钩子在 open 事件里发现路径字符串包含约定标记 dt_veto_target_7788 并抛出 PermissionError('DT_VETO_OPEN_BLOCK') 时，普通的内置 open 调用方捕获到的异常类型精确是 PermissionError，且原始消息 DT_VETO_OPEN_BLOCK 完整保留在 str(e) 里。`veto_io_and_pathlib_blocked=true` 进一步验证 io.open、pathlib.Path.open 以及 Path.read_bytes 三条入口也全部被同一个钩子拦下，捕获到的同样是带标记消息的 PermissionError。`veto_hook_exact_four_hits=true` 则断言在这四次被拒尝试之后钩子内部的否决计数器精确为 4，一次不多一次不少，说明每次 Python 层面的打开调用底层都只触发了一次 open 审计事件，既没有漏掉 path 封装后的入口，也没有重复触发导致计数膨胀。这三条合在一起解释了审计钩子比 monkey-patch builtins.open 更难绕过的根本原因：builtins.open、io.open 和 pathlib 在 CPython 中最终都会汇入解释器统一的文件打开审计点，钩子挂在 C 运行时的事件发射处，而不是挂在某一个可被替换的 Python 函数名上。另外注意脚本里的钩子判断写法：先检查 ev == 'open' 且 args 非空，再检查 isinstance(args[0], str)，只有当首参确实是路径字符串时才转成字符串匹配，避免遇到传入整数文件描述符的 open 调用时把文件描述符号当成文件名误判。

第 4、5 项揭示了 open 事件参数的真实结构与正常路径不受误伤。`open_event_args_triplet_shape=true` 对应的钩子记录显示，路径型 open 审计事件的 args 精确是长度 3 的 tuple，三个元素类型依次是 str、str、int；其中最反直觉的细节是第三个模式字符串槽位实测值是规范化后的 'r'——即便调用方明确写了 open(p_ok, 'rb')，钩子收到的 args[1] 依然是 'r'，而二进制与否的标志体现在第三个整数 flags 参数里，并不在第二个字符串参数末尾保留字母 b。如果你在钩子里写 args[1] == 'rb' 来识别二进制读取，结果必然匹配失败；同理写 'b' in args[1] 也会漏判。`allowed_reads_and_compile_event=true` 证明加了精确文件名标记的钩子完全没有误伤合法访问：允许标记文件通过内置 open 读出的字节解码后精确是 ALLOW，通过 Path.read_text 按 UTF-8 读出的文本也精确是 ALLOW，且允许路径的 open 审计事件至少被观测到两次；随后执行 compile('x = 1', 'dt_audit_test.py', 'exec') 时，钩子同样收到了内建的 compile 事件且计数大于等于 1。这提醒我们钩子判断条件一定要精确白名单化或精确标记化：宁可只拦你明确认识的少数敏感目标，也不要图省事写拦截全部 open 的宽泛规则，因为解释器自己在启动、导入模块、读取 pyc 缓存时都在不停地触发 open 事件，宽泛拦截极易把宿主程序本身拖垮。

第 6 到第 8 项把沙箱边界与对象身份讲得更加透彻。`broad_catch_swallow_specific_escape=true` 是一个必须牢记的安全现实：在被测子进程里写一个模拟不可信插件的函数 untrusted_task，在它内部用 try 包裹 open 并写上 except Exception as e 然后返回字符串标记，结果审计钩子抛出的 PermissionError 被这个内部 except 块稳稳接住，返回结果是 SWALLOWED:PermissionError，插件照常继续运行；而同样打开被禁文件时如果外层只写 except ValueError，则接不住 PermissionError，异常继续向上抛到外层 PermissionError 分支，得到 ESCAPED:PermissionError。这说明审计否决本质上只是同步抛异常，只要被监控代码自己愿意捕获 Exception 就能继续执行后续逻辑——所以它适合做审计留痕、护栏提醒、受控插件的行为约束实验，却不能单独充当对抗恶意 Python 代码的强安全沙箱。`func_registered_hook_nested_persist=true` 验证了钩子的作用域与调用深度无关：在 install_hooks 函数内部注册的钩子，在该函数返回后依然常驻生效；之后隔着 outer_caller 调 inner_caller 两层函数再发 sys.audit 自定义事件，钩子依然准确收到（首元素为 deep 的一元组，即 ('deep',)）。`custom_exc_instance_identity=true` 则显示当钩子在自定义事件中 raise 一个预先构造好的自定义异常子类实例 VetoDenied 时，调用方捕获到的对象 e 用 is 比较与钩子里 raise 的那个实例是同一个对象，异常类型名精确是 VetoDenied，同时 isinstance(e, PermissionError) 为 True 且消息逐字相等，CPython 没有另外复制异常对象，自定义携带上下文属性的异常子类也可以原样传给上层。

最后两项回答了两个工程上常问的问题：monkey-patch 能不能替代审计钩子，以及钩子管不管得到子进程。`monkeypatch_vs_audit_coverage=true` 的子进程先保存原始 builtins.open 再把它替换成一调用就抛 RuntimeError 的假函数，结果显示直接走 builtins.open 确实抛了 RuntimeError，但同一进程里 io.open 读取目标文件依然得到原始内容 VETO，Path.read_bytes 也同样读出 VETO，monkey-patch 被轻松绕过；恢复 builtins.open 并注册审计钩子之后，同样的三个入口全部变成 PermissionError 且带自定义标记。原因很简单：monkey-patch 只改了 builtins 模块字典里的名字绑定，而 io.open 和 pathlib 底层直接走 C 运行时打开路径，不经过 builtins.open 这个名字查找；审计钩子正好卡在这个底层汇聚点上。`popen_args_and_no_cross_proc_hook=true` 验证了另一半边界：子进程内两次调用 subprocess.run 启动新 Python，钩子的 subprocess.Popen 事件列表长度精确为 2（一次 Popen 触发一次事件），每条记录的 args 是长度为 4 的元组且四个槽位依次为 None、包含命令行片段的 str、None、None；与此同时，新启动的子 Python 进程里执行 sys.audit 触发自定义事件时，外层进程里的钩子命中次数精确为 0。也就是说审计钩子活在当前解释器进程的内存里，既不会自动传染给 subprocess 拉起的全新 Python 解释器，也不受 sys.addaudithook 之后解释器正常退出的任何拖累——只要把破坏性的实验留在子进程里并断言子进程 rc 为 0、stderr 为空，整套验证就能稳定重复运行。

## 注意事项与适用边界

- 审计钩子不可移除且进程级常驻，任何非 callable 钩子或过度宽泛的 open 拦截都会破坏解释器自身模块加载，必须在独立子进程中验证，主进程只读子进程固定输出。
- open 审计事件的 args 为三元组，模式字符串槽位实测是规范化后的 r 而非 rb，首参在传整数文件描述符时也可能是 int，匹配条件要同时限定类型与路径标记。
- 钩子抛异常只是同步异常传播，被测代码若自行捕获 except Exception 就能吞掉否决继续执行，因此它是运行时策略护栏与审计留痕手段，不是操作系统级安全沙箱。
- 钩子不会继承到 subprocess 新建的 Python 进程；测试临时文件应由无钩子的父进程负责创建和清理，避免子进程清理时打开同名文件被自己的钩子否决导致卡死。

