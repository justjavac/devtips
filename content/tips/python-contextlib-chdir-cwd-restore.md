---
title: contextlib.chdir 切目录：as 为 None 与栈恢复报错
slug: python-contextlib-chdir-cwd-restore
summary: chdir 退出按栈恢复 cwd，as 绑定恒为 None，多调退出会抛空栈 IndexError。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-15'
publishedAt: '2026-08-15'
tags:
- python
- contextlib
- context-manager
- filesystem
---

contextlib.chdir 是 Python 3.11 起加入标准库 contextlib 的工作目录上下文管理器，负责在 with 块进入时切到指定目录、退出时按后进先出顺序精确切回进入前的当前工作目录，把手工 os.chdir 搭配 try/finally 的目录恢复保护封装成可嵌套、可组合的标准协议对象。

很多开发者在脚本里切换工作目录时习惯直接写 os.chdir(target)，处理完任务后忘记恢复，一旦后续代码或库函数继续用相对路径打开配置、写日志、读模板，就会因为基准目录已经被悄悄改变而出现文件找不到或写错位置的问题。手写 os.chdir(orig) 放进 finally 虽然能补救单层的异常恢复，但嵌套两层以上时要自己维护每一层的旧目录变量，层层重命名临时变量既啰嗦又容易抄错。contextlib.chdir 内部为实例维护一个旧目录列表栈，每次 __enter__ 先把当时的 os.getcwd() 压入栈中再执行 os.chdir，__exit__ 再从栈顶弹出旧目录路径并切回去；外层的旧目录永远压在栈底，内层退出只弹自己那一层，所以多层嵌套天然满足后进先出的恢复顺序，不会因为内层退出就直接跳回最外层初始目录。

本篇在 Python 3.13.10 的 Windows 环境里围绕这个类的真实行为做实测，覆盖几个最容易被想歪的细节。第一，contextlib.chdir 不是被 @contextmanager 装饰的生成器函数，而是一个由 ABCMeta 元类构建的普通类，继承自 AbstractContextManager；官方文档字符串第一行就明确写着 Non thread-safe，因为当前工作目录在操作系统里是进程级全局状态，一个进程只有一份 cwd，切换它会影响同一进程里的所有线程和挂起后恢复的协程。第二，with contextlib.chdir(d) as p 里的 p 不是目标目录的字符串或 Path 对象，而是严格等于 None，因为 __enter__ 函数体末尾没有写 return 语句；把它当路径对象去调方法会直接触发 AttributeError。

除此之外，文章还会实测正常路径与异常路径下的恢复边界：块内抛出 KeyError 或自定义异常实例时，异常对象原封不动继续向外传播而不被吞掉，同时 cwd 已经恢复；目标目录不存在时抛 FileNotFoundError，目标是普通文件时抛 NotADirectoryError，且两种失败都保持 cwd 不动。最后深入手动调用 __enter__ 与 __exit__ 的协议细节：栈弹空后再多调一次 __exit__ 会抛出消息精确为 pop from empty list 的 IndexError，而完整配对退出后的同一个实例并没有被销毁封死，仍然可以再次进入复用，关键不变量始终是栈深归零。

## 操作与核心参数

下面这段核心代码用标准库 pathlib 与 tempfile 在独立临时根目录下搭出外层目录 dir_one 和它的子目录 dir_two，并预先在外层写好一个固定内容的标记文件 mark.txt，演示嵌套 chdir 的相对路径解析基准、as 绑定值与逐层恢复位置。代码刻意在外层切到 dir_one 之后，给内层传纯相对目录名 dir_two 而不是绝对路径，让读者直接看到内层相对路径是相对于「进入内层那一刻的当前工作目录」解析的；随后在内层和 outer 层分别打印 cwd 是否等于预期绝对路径的布尔值，避免打印随机临时目录路径。

后半段依次演示块内抛 KeyError 后异常类型保留且 cwd 复原、不存在目标与普通文件目标各自的异常类型名，以及手动驱动同一个实例的 __enter__、__exit__ 返回值与二次退出触发 IndexError 的消息核对。运行方式上它可以直接保存为脚本运行，也可以用 python -X utf8 -c 加整段代码字符串执行——代码里没有任何地方依赖 __file__，原目录 orig 在运行开始时通过 os.getcwd() 现场获取；最外层与临时目录块内部各有一层 try/finally 把 cwd 切回 orig，确保 Windows 上 TemporaryDirectory 清理临时目录树之前进程工作目录一定已经离开该目录树，退出后原目录仍然存在且 cwd 复原。

```python
import contextlib
import os
import tempfile
from pathlib import Path

orig = os.getcwd()
try:
    with tempfile.TemporaryDirectory() as base:
        try:
            d1 = os.path.join(base, 'dir_one')
            d2 = os.path.join(d1, 'dir_two')
            os.makedirs(d2)
            Path(d1, 'mark.txt').write_text('HELLO_D1', encoding='utf-8')
            with contextlib.chdir(d1) as v1:
                print('outer_as_none:', v1 is None)
                print('outer_reads_rel:', Path('mark.txt').read_text(encoding='utf-8'))
                with contextlib.chdir('dir_two') as v2:
                    print('inner_at_d2:', os.getcwd() == d2, 'inner_as_none:', v2 is None)
                print('after_inner_back_d1:', os.getcwd() == d1)
            print('after_outer_restored:', os.getcwd() == orig)
            try:
                with contextlib.chdir(d1):
                    raise KeyError('demo')
            except KeyError:
                print('keyerror_kept_and_restored:', os.getcwd() == orig)
            for target, label in ((os.path.join(base, 'missing'), 'missing'), (Path(d1, 'mark.txt'), 'file')):
                try:
                    with contextlib.chdir(target):
                        pass
                except Exception as e:
                    print(label + '_error:', type(e).__name__, 'cwd_ok:', os.getcwd() == orig)
            cm = contextlib.chdir(d1)
            print('enter_none_and_mid_ok:', cm.__enter__() is None, os.getcwd() == d1)
            print('exit_none_and_back_ok:', cm.__exit__(None, None, None) is None, os.getcwd() == orig)
            try:
                cm.__exit__(None, None, None)
            except IndexError as e:
                print('double_exit_indexerror:', str(e) == 'pop from empty list')
        finally:
            os.chdir(orig)
finally:
    os.chdir(orig)
print('final_cwd_restored:', os.getcwd() == orig)
```

| Python 3.13.10 实测行为与边界 | 签名位置与默认行为 | Python 3.13.10 实测行为与边界 |
|---|---|---|
| `contextlib.chdir(path)` | 类构造器，形参为 `path`，构造阶段只保存参数 | 创建实例本身不改 cwd，`path` 存在实例属性上，`_old_cwd` 初始为空列表 |
| `with chdir(d) as v` | `__enter__` 压栈旧 cwd 后执行 `os.chdir`，隐式返回 `None` | `v` 恒为 `None` 而非路径对象；进入后 cwd 等于目标目录绝对路径 |
| 嵌套传相对路径 | 按进入内层时的当前 cwd 解析相对参数 | 外层在 `d1` 时内层写相对名 `dir_two` 进入 `d1/dir_two`，内层退出回到 `d1` |
| `pathlib.Path` 目标 | `path` 支持 `os.chdir` 接受的 `Path` 路径对象 | 传 `Path` 实例与传字符串绝对路径效果一致，`as` 返回值仍为 `None` |
| 块内抛出异常 | `__exit__` 接收 exc 参数但恢复后直接隐式返回 `None` | 返回 `None` 为假值不抑制异常，原异常对象原样上抛且 cwd 已恢复 |
| 目标不存在或普通文件 | `__enter__` 里 `os.chdir` 失败即抛出底层异常 | 不存在抛 `FileNotFoundError`，普通文件抛 `NotADirectoryError`，cwd 不变 |
| 手动 `cm.__exit__(...)` | 内部对 `_old_cwd` 列表调用 `pop` 后 `os.chdir` | 配对调用返回 `None` 并恢复；栈空再调抛 `IndexError: pop from empty list` |
| 实例退出后再次进入 | 实例未设一次性关闭标志，退出后栈恢复平衡 | 同一实例可再次 `__enter__` 或用 `with` 进入，再次正确恢复 cwd |

## 构建脚本与打包步骤中的目录隔离

设想你负责维护一个内部发布构建脚本：它在项目根目录启动，需要先进入源码子目录读取相对位置的清单文件和版本模板，再进入子模块目录执行一段依赖相对路径的生成逻辑，最后回到项目根目录把产物复制到发布目录。团队里之前的写法是在脚本开头连续调用两次 os.chdir，中间夹杂几层条件分支和提前 return，结果某个分支少写了一次恢复 os.chdir，后续把产物压缩到发布目录时就把压缩包写进了子模块目录，排查了很久才发现 cwd 一直没回来。

改用 contextlib.chdir 后，把整段「读清单」逻辑包在 with contextlib.chdir(src_dir): 里，把「进入子模块生成」的逻辑再包在它内部的 with contextlib.chdir(sub_rel): 里。这里 sub_rel 直接用相对子目录名即可，因为它是在进入内层那一刻相对于 src_dir 解析的；但要提醒自己千万不要在 with 后面写 as sub_path 然后指望 sub_path 是新目录路径——实测 sub_path 是 None，想在块里引用目标目录本身，应该在进入前把目标路径算好存进一个 Path 变量里使用。构建中途任何一步抛出异常，例如清单键缺失抛出 KeyError，with 都会先沿着嵌套层级逐层弹出旧目录恢复到项目根目录，再把原始异常继续抛给最外层的错误报告逻辑，日志里看到的仍是真实的业务异常而不是清理代码制造的次生异常。

还有两类容易混进同一个排错流程的错误要在脚本入口就区分清楚。第一类是目标路径写错或上级目录还没创建好：传不存在的目录时 contextlib.chdir 抛 FileNotFoundError；如果误把标记文件本身当成了目录传进去，Windows 上抛的也是精确的 NotADirectoryError 而不是含糊的权限错误，并且这两种失败发生后 cwd 都还停在原地没动，可以在日志里直接提示「目标路径无效」而不用怀疑目录已经被切走。第二类是手工封装或缓存上下文管理器实例时的协议误用：有人把同一个 chdir 实例存进变量后，既写 with cm 又在块内手动调了一次 cm.__exit__，块结束时 with 还会再自动调一次 __exit__，第二次弹出空列表就会抛 IndexError，消息正是 pop from empty list。理解栈深度模型后，这类问题的处理原则只有一条——优先用 with 让解释器自动配对，非手动不可时用 try/finally 包住手动 __enter__ 与 __exit__，并确保原目录 orig 在整个临时任务期间不被删除。

最后要划清多线程与并发任务的适用边界。当前工作目录是操作系统为整个进程保存的单一属性，不是每个线程各有一份，所以 chdir 实例里保存的 _old_cwd 列表只能记录「这个实例进入前 cwd 是什么」，无法把全局 cwd 隔离成线程私有。即使两个线程各自 new 一个不同的 chdir 实例同时运行，线程甲切目录的瞬间线程乙脚下的 cwd 也会跟着变；在 asyncio 里跨 await 挂起点包住 chdir 同理会在协程切换时互相踩踏。因此构建工具里如果有多个工作线程要并发处理不同目录的文件，正确做法是全程用绝对路径或基于 Path(base_dir) 拼接的完整路径读写文件，而不是在各自线程里 chdir；这也是为什么官方文档第一行就专门强调 Non thread-safe。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import os
import sys
import tempfile
from pathlib import Path

orig_cwd = os.getcwd()
checks = []


def run_checks():
    res = []
    res.append((
        'cm_class_metaclass_abcmeta',
        isinstance(contextlib.chdir, type)
        and type(contextlib.chdir).__name__ == 'ABCMeta'
        and inspect.isclass(contextlib.chdir)
        and contextlib.chdir.__module__ == 'contextlib'
        and type(contextlib.chdir).__name__ != 'function',
    ))
    doc_line0 = contextlib.chdir.__doc__.splitlines()[0]
    res.append((
        'cm_doc_non_threadsafe_exact',
        doc_line0 == 'Non thread-safe context manager to change the current working directory.'
        and 'Non thread-safe' in doc_line0,
    ))

    with tempfile.TemporaryDirectory() as base:
        try:
            d1 = os.path.join(base, 'dir_one')
            d2 = os.path.join(d1, 'dir_two')
            os.makedirs(d2)
            marker_path = os.path.join(d1, 'rel_marker.txt')
            with open(marker_path, 'w', encoding='utf-8') as f:
                f.write('IN_DIR_ONE_CONTENT')

            vals = []
            nested_states = []
            content_ok = False
            with contextlib.chdir(d1) as val1:
                vals.append(val1)
                nested_states.append(os.getcwd() == d1)
                with open('rel_marker.txt', encoding='utf-8') as f:
                    content_ok = f.read() == 'IN_DIR_ONE_CONTENT'
                with contextlib.chdir('dir_two') as val2:
                    vals.append(val2)
                    nested_states.append(os.getcwd() == d2)
                nested_states.append(os.getcwd() == d1)
            nested_states.append(os.getcwd() == orig_cwd)
            res.append(('as_target_binding_is_none', vals == [None, None] and all(v is None for v in vals)))
            res.append(('nested_relative_lifo_restore', len(nested_states) == 4 and all(nested_states)))
            res.append(('relative_file_read_in_target', content_ok and Path(marker_path).is_file()))

            attr_err_name = ''
            attr_msg_ok = False
            with contextlib.chdir(d1) as p_val:
                try:
                    p_val.joinpath('x')
                except AttributeError as e:
                    attr_err_name = type(e).__name__
                    attr_msg_ok = ('joinpath' in str(e)) and ('NoneType' in str(e))
            res.append(('as_none_joinpath_attributeerror', attr_err_name == 'AttributeError' and attr_msg_ok and os.getcwd() == orig_cwd))

            saved_exc = None
            try:
                with contextlib.chdir(d1):
                    with contextlib.chdir('dir_two'):
                        raise KeyError('inside_chdir')
            except KeyError as e:
                saved_exc = e
            res.append((
                'keyerror_propagates_and_restores',
                saved_exc is not None
                and type(saved_exc).__name__ == 'KeyError'
                and saved_exc.args == ('inside_chdir',)
                and os.getcwd() == orig_cwd,
            ))

            fnf_name = ''
            try:
                with contextlib.chdir(os.path.join(base, 'no_such_subdir_xyz')):
                    pass
            except BaseException as e:
                fnf_name = type(e).__name__
            cwd_after_fnf = os.getcwd() == orig_cwd

            enotdir_name = ''
            try:
                with contextlib.chdir(marker_path):
                    pass
            except BaseException as e:
                enotdir_name = type(e).__name__
            cwd_after_enotdir = os.getcwd() == orig_cwd

            res.append(('missing_target_filenotfound_cwd_same', fnf_name == 'FileNotFoundError' and cwd_after_fnf))
            res.append(('file_target_notadir_cwd_same', enotdir_name == 'NotADirectoryError' and cwd_after_enotdir))

            cm = contextlib.chdir(d1)
            proto_ok = hasattr(cm, '__enter__') and hasattr(cm, '__exit__') and type(cm).__name__ == 'chdir'
            entered = cm.__enter__()
            mid_ok = os.getcwd() == d1 and entered is None
            exit_ret = cm.__exit__(None, None, None)
            after_ok = exit_ret is None and os.getcwd() == orig_cwd
            res.append(('manual_pair_enter_exit_and_none', proto_ok and mid_ok and after_ok))
        finally:
            os.chdir(orig_cwd)
    return res


try:
    checks = run_checks()
finally:
    os.chdir(orig_cwd)

final_list = checks
assert len(final_list) == 10 and os.getcwd() == orig_cwd
assert len(final_list) == 10 and len({k for k, _ in final_list}) == 10
bad = [k for k, v in final_list if v is not True]
if bad:
    sys.stderr.write('failed: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in final_list:
    sys.stdout.write(k + '=true\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cm_class_metaclass_abcmeta=true
cm_doc_non_threadsafe_exact=true
as_target_binding_is_none=true
nested_relative_lifo_restore=true
relative_file_read_in_target=true
as_none_joinpath_attributeerror=true
keyerror_propagates_and_restores=true
missing_target_filenotfound_cwd_same=true
file_target_notadir_cwd_same=true
manual_pair_enter_exit_and_none=true
```

![contextlib.chdir 切目录：as 为 None 与栈恢复报错 终端实测输出截图](/images/python-contextlib-chdir-cwd-restore-output.png)

基础脚本把十项核心断言在临时目录树里跑完，并在外层 try/finally 里兜底执行 os.chdir 回到启动时的原始目录，最终一次性输出十行固定结果。开头两行 `cm_class_metaclass_abcmeta=true` 与 `cm_doc_non_threadsafe_exact=true` 先把「它到底是什么」钉死：contextlib.chdir 满足 isinstance 为 type、isinstance(chdir, type) 意义上是一个真正的类，type(contextlib.chdir).__name__ 精确等于 ABCMeta，__module__ 为 contextlib，而不是 type 为元类也不是普通 function；它的 __doc__ 第一行与文档字符串常量逐字比对，正好是以 Non thread-safe 开头的那句英文说明。这个元类细节为什么重要？因为很多人凭「它能在 with 后面用」就猜它是被 @contextmanager 装饰出来的生成器函数，实际上 @contextmanager 装饰后得到的是类型为 function 的普通函数，而 chdir 是可实例化、有 __mro__ 类继承链的类。

紧接着四行 `as_target_binding_is_none=true`、`nested_relative_lifo_restore=true`、`relative_file_read_in_target=true` 与 `as_none_joinpath_attributeerror=true` 解释路径解析和 as 绑定误区。脚本在 d1 下预先写好内容为 IN_DIR_ONE_CONTENT 的 rel_marker.txt，外层 with 切到 d1 后用纯文件名相对路径打开它读到了完全一致的文本，说明切换完成后所有相对路径立即以新 cwd 为解析基准；内层给的是相对名字 dir_two，进入后 cwd 精确等于预先拼好的 d1/dir_two 绝对路径，内层退出后回到 d1，外层退出后回到最初 orig_cwd，四个位置布尔值按顺序全部为 True，这就是严格的后进先出逐层恢复。与此同时两层 with 的 as 变量收集起来是 [None, None]，两个都是 None；脚本故意在进入块里对 as 拿到的变量调用 joinpath 方法，捕获到的异常类型精确为 AttributeError，错误消息里同时包含 NoneType 和 joinpath 字样——新手写 with chdir(d) as p 再写 p.joinpath(...) 踩中的正是这个错误，因为 __enter__ 函数体只写了 append 和 os.chdir 两行语句、没有 return，Python 函数无 return 时默认返回 None。要在块里拿到目标目录路径，必须自己在进入前把 Path(d) 存成普通局部变量。

中间一行 `keyerror_propagates_and_restores=true` 验证异常路径：脚本在外层 d1 里再嵌套一层内层 chdir，在最深处主动 raise KeyError 并带固定参数 inside_chdir，最外层捕获后核对异常类型名是 KeyError、args 元组精确等于单元素元组、且当前 cwd 已经恢复为 orig_cwd。三个条件同时成立说明 __exit__ 没有 suppress 异常——它的函数体末尾执行的是 os.chdir 恢复语句而不是 return True，Python 拿到 None（falsy）就会让 with 语句把原异常继续向外抛；如果是写 @contextmanager 时忘了 yield 后的异常处理或在 finally 里 return 了非空值，异常反而会被悄悄吞掉，chdir 不存在这个问题。

接下来两行 `missing_target_filenotfound_cwd_same=true` 与 `file_target_notadir_cwd_same=true` 记录 Windows 平台上的精确异常分工。传入 base 下一个根本不存在的长名字子目录，抛出的类名是 FileNotFoundError；传入 d1 里真实存在的普通文件 rel_marker.txt 当目标，抛出的类名是 NotADirectoryError，两者退出 except 块后测得 os.getcwd() 依然等于 orig_cwd。NotADirectoryError 值得特别圈出来：有些开发者以为 Windows 对「不是目录」的路径一律报权限或找不到，实测在 CPython 3.13 的 errno 映射下它稳定对应 NotADirectoryError，所以写 except 分支时可以精确区分「路径写错位置了」和「路径指向了文件不是目录」。由于 chdir 源码里 __enter__ 的顺序是先 append 旧目录到栈里再调用 os.chdir(self.path)，os.chdir 失败时 cwd 从未改变过；而 with 语句在 __enter__ 抛错时根本不会去调 __exit__，用临时新实例写 with 时这个实例随后被回收，对外部状态完全零残留。

最后一行 `manual_pair_enter_exit_and_none=true` 把 with 背后的协议动作拆开手动跑了一遍：新建实例后确认 hasattr 同时存在 __enter__ 和 __exit__ 且类型名为 chdir，手动 cm.__enter__() 的返回值是 None 且此刻 cwd 变为 d1，随后 cm.__exit__(None, None, None) 返回值同样是 None 且 cwd 恢复回 orig_cwd。配合最外层函数返回后的 cwd 复核，整条链证明了一件事：with 语句对 chdir 来说没有隐藏魔法，它就是语法糖式地替你调 __enter__、记住返回的 None、在退出或异常时把三个异常信息参数传给 __exit__，真正保证目录安全的是内部那条只进不退遵循栈规则的恢复序列。

## 常见报错与排查对照

下面把使用 contextlib.chdir 时最常见的报错现象、背后触发原因与可直接落地的处理办法整理成对照表，重点区分进入失败、栈配对失衡与并发共享 cwd 三类性质完全不同的问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `AttributeError` 提示 NoneType 无 joinpath | 把 with 的 as 变量当成新路径对象，但 __enter__ 返回 `None` | 进入前自己保存 `target = Path(d)` 局部变量，块内直接用 `target` 拼路径 |
| `IndexError` 消息 pop from empty list | 同一实例在栈已空时多调一次 `__exit__`，或既用 with 又手动退出 | 只用 with 自动管理；必须手动时成对调用并保证栈深最终归零 |
| `FileNotFoundError` 发生在进入语句行 | 传入的 `path` 目标目录不存在，或内部恢复时原目录已被删 | 进入前用 `Path(target).is_dir()` 确认目录存在，且块内不要删 orig |
| `NotADirectoryError` 发生在进入语句行 | `path` 指向一个已存在的普通文件而非目录，系统返回 ENOTDIR | 进入前检查目标是目录而非文件，修正路径到正确目录层级 |
| 嵌套内层相对目录落到了意外位置 | 误以为内层相对路径始终相对脚本启动目录解析 | 给内层传绝对路径，或明确基于「外层 cwd 加子目录名」计算基准 |
| `TypeError` 或路径参数相关报错 | 传入不支持的路径类型，或手动调用时参数写法不当 | `path` 传字符串或 `Path` 对象，手动调用 `__exit__` 时传三个 exc 参数 |
| 多线程并发时相对路径读写错乱 | cwd 是进程全局属性，一个线程 chdir 会影响同进程其他线程 | 多线程场景不切 cwd，统一用绝对路径或 `Path(base_dir)` 拼接完整路径 |
| 临时目录清理时报权限占用或路径不存在 | 退出临时块前进程 cwd 仍停留在被删的临时目录树里 | 在 TemporaryDirectory 内部 finally 先 `os.chdir(orig)` 离开临时树再清理 |

## 内部栈结构、手动协议配对与重入边界

进阶脚本不再只观察常规 with 用法，而是直接驱动实例的底层协议方法，并刻意制造进入失败、连续两次进入、删除原目录等边界条件，观察内部旧目录栈的行为规律。全程只用公开可观测的 cwd 位置、返回值和异常对象本身做布尔断言，并把恢复原始 cwd 的兜底逻辑放在两层 finally 里。

所有测试目录都放在 tempfile 临时根目录下自动回收，最后一个涉及「进入前原目录在块内被删除」的实验在独立受控的临时工作目录中进行，实验末尾立即把进程 cwd 切回真实的原始启动目录，确保后续清理不会因为 cwd 落在已删除目录里而出错。

```python
import contextlib
import inspect
import os
import shutil
import sys
import tempfile
from pathlib import Path

orig_cwd = os.getcwd()


def run_adv():
    res = []
    res.append((
        'abstract_cm_subclass_not_generator',
        issubclass(contextlib.chdir, contextlib.AbstractContextManager)
        and inspect.isclass(contextlib.chdir)
        and (not inspect.isgeneratorfunction(contextlib.chdir))
        and (not hasattr(contextlib.chdir, '__wrapped__'))
        and contextlib.chdir.__mro__[1].__name__ == 'AbstractContextManager',
    ))

    with tempfile.TemporaryDirectory() as base:
        try:
            d1 = os.path.join(base, 'dir_one')
            os.makedirs(d1)
            cm_init = contextlib.chdir(d1)
            res.append((
                'init_only_stores_path_and_empty_stack',
                getattr(cm_init, 'path', None) == d1
                and getattr(cm_init, '_old_cwd', None) == []
                and os.getcwd() == orig_cwd,
            ))

            cm = contextlib.chdir(d1)
            cm.__enter__()
            cm.__exit__(None, None, None)
            sec_err_type = ''
            sec_err_msg = ''
            try:
                cm.__exit__(None, None, None)
            except BaseException as e:
                sec_err_type = type(e).__name__
                sec_err_msg = str(e)
            res.append((
                'unbalanced_exit_indexerror_message',
                sec_err_type == 'IndexError'
                and sec_err_msg == 'pop from empty list'
                and os.getcwd() == orig_cwd,
            ))

            with cm as v_re:
                reenter_in_ok = (v_re is None) and os.getcwd() == d1
            reenter_after_ok = os.getcwd() == orig_cwd
            manual_second_round = (cm.__enter__() is None) and os.getcwd() == d1
            manual_second_exit = (cm.__exit__(None, None, None) is None) and os.getcwd() == orig_cwd
            res.append(('instance_reenter_after_clean_exit', reenter_in_ok and reenter_after_ok and manual_second_round and manual_second_exit))

            cm_stack = contextlib.chdir(d1)
            cm_stack.__enter__()
            after_e1 = os.getcwd() == d1
            cm_stack.__enter__()
            after_e2 = os.getcwd() == d1
            cm_stack.__exit__(None, None, None)
            after_only_one_exit = os.getcwd() == d1
            cm_stack.__exit__(None, None, None)
            after_two_exits = os.getcwd() == orig_cwd
            res.append((
                'double_enter_needs_two_exits_stackdepth',
                after_e1 and after_e2 and after_only_one_exit and after_two_exits,
            ))

            cm_bad = contextlib.chdir(os.path.join(base, 'missing_target_dir_99'))
            fnf_caught = False
            try:
                cm_bad.__enter__()
            except FileNotFoundError:
                fnf_caught = True
            cwd_mid_after_failed_enter = os.getcwd() == orig_cwd
            exit_after_failed = cm_bad.__exit__(None, None, None)
            res.append((
                'failed_enter_cwd_unchanged_and_exit_pop',
                fnf_caught and cwd_mid_after_failed_enter and exit_after_failed is None and os.getcwd() == orig_cwd,
            ))

            marker_file = os.path.join(d1, 'plain_file.txt')
            Path(marker_file).write_text('ABC_TEXT', encoding='utf-8')
            cm_file = contextlib.chdir(marker_file)
            enot_caught = False
            try:
                cm_file.__enter__()
            except NotADirectoryError:
                enot_caught = True
            res.append((
                'file_target_failed_enter_keeps_cwd',
                enot_caught and os.getcwd() == orig_cwd,
            ))

            sentinel = RuntimeError('custom_sentinel_boom')
            caught_obj = None
            try:
                with contextlib.chdir(d1):
                    with contextlib.chdir('..'):
                        raise sentinel
            except RuntimeError as e:
                caught_obj = e
            res.append((
                'exception_identity_and_parent_rel_path',
                caught_obj is sentinel
                and type(caught_obj).__name__ == 'RuntimeError'
                and str(caught_obj) == 'custom_sentinel_boom'
                and os.getcwd() == orig_cwd,
            ))

            cm_exc = contextlib.chdir(d1)
            cm_exc.__enter__()
            ret_exit_exc = cm_exc.__exit__(KeyError, KeyError('explicit_exc'), None)
            res.append((
                'exit_with_exc_args_returns_none_restores',
                ret_exit_exc is None and os.getcwd() == orig_cwd,
            ))

            d_del = os.path.join(base, 'dir_to_delete_before_exit')
            d_work = os.path.join(base, 'work_stay_dir')
            os.makedirs(d_del)
            os.makedirs(d_work)
            os.chdir(d_del)
            cm_del = contextlib.chdir(d_work)
            cm_del.__enter__()
            shutil.rmtree(d_del)
            del_err = ''
            try:
                cm_del.__exit__(None, None, None)
            except BaseException as e:
                del_err = type(e).__name__
            cwd_still_work = os.getcwd() == d_work
            os.chdir(orig_cwd)
            res.append((
                'deleted_orig_dir_exit_raises_filenotfound',
                del_err == 'FileNotFoundError' and cwd_still_work and os.getcwd() == orig_cwd,
            ))
        finally:
            os.chdir(orig_cwd)
    return res


try:
    checks = run_adv()
finally:
    os.chdir(orig_cwd)

assert len(checks) == 10 and len({k for k, _ in checks}) == 10, len(checks)
bad = [k for k, v in checks if v is not True]
if bad or os.getcwd() != orig_cwd:
    sys.stderr.write('failed: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in checks:
    sys.stdout.write(k + '=true\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
abstract_cm_subclass_not_generator=true
init_only_stores_path_and_empty_stack=true
unbalanced_exit_indexerror_message=true
instance_reenter_after_clean_exit=true
double_enter_needs_two_exits_stackdepth=true
failed_enter_cwd_unchanged_and_exit_pop=true
file_target_failed_enter_keeps_cwd=true
exception_identity_and_parent_rel_path=true
exit_with_exc_args_returns_none_restores=true
deleted_orig_dir_exit_raises_filenotfound=true
```

进阶部分先用 `abstract_cm_subclass_not_generator=true` 与 `init_only_stores_path_and_empty_stack=true` 把类的来源和构造期行为拆透。继承链核对显示 chdir 是 contextlib.AbstractContextManager 的直接子类，MRO 依次为 chdir、AbstractContextManager、ABC、object，isinstance 类判断为真、inspect.isgeneratorfunction 为假，并且实例属性上没有 @contextmanager 装饰器通过 functools.wraps 贴上去的 __wrapped__ 属性——这从结构上和生成器式上下文管理器彻底区分开。另一个实用发现是惰性进入：刚执行 cm_init = contextlib.chdir(d1) 时，实例的 path 属性已经是传入的 d1，内部旧目录栈属性还是空列表，而 os.getcwd() 一点都没变；换句话说构造函数只记账不切目录，真正动 cwd 的时刻是 __enter__ 执行的那一刻。这也解释了为什么可以提前把 chdir(d) 实例构造好放进变量，稍后再交给 with 使用，构造本身没有副作用。

接下来三行 `unbalanced_exit_indexerror_message=true`、`instance_reenter_after_clean_exit=true` 与 `double_enter_needs_two_exits_stackdepth=true` 完整刻画了「栈深归 0」这条不变量。当一个实例先完成一次正常配对退出后，再次手动调一次 __exit__ 抛出的异常类名精确为 IndexError，str(e) 字符串逐字等于 pop from empty list，而且这次异常发生在 pop 阶段、还没执行新的 chdir，所以 cwd 依然稳稳停在原始目录——这正是 Python 空列表 list.pop() 的原生报错文本，说明 __exit__ 内部就是直接对保存旧目录的列表做 pop 并把这个元素交给 os.chdir。但报错之后实例并没有坏掉：脚本随后用同一个实例先写 with cm 进入一次再退出，紧接着又手动 __enter__、__exit__ 跑第三轮，每一次都能进入 d1 并在退出时精确回到 orig_cwd，证明它不属于那种退出一次就永久封死的一次性上下文管理器。

连续双 enter 实验则把最容易写错的手动场景演了出来：对同一实例连调两次 __enter__ 而不在中间退出，cwd 两次都在 d1（看起来好像「第二次没切动」），但第一次 __exit__ 之后 cwd 仍然停在 d1 没有回 orig！原因是第一次 enter 压入的旧目录是 orig，第二次 enter 压入的旧目录已经是 d1 了，第一次 pop 弹出来的自然是 d1，只有再调第二次 __exit__ 弹出栈底的 orig 才会真正回到起点。这个结果给手动使用者两条铁律：一是绝不要以为「调了一次 __exit__ 就肯定回到最初目录」，恢复的目标是「与本次 __enter__ 配对的那个进入前目录」；二是绝不要给同一个实例叠加不配对的手动调用。

中间三行 `failed_enter_cwd_unchanged_and_exit_pop=true`、`file_target_failed_enter_keeps_cwd=true` 与 `exception_identity_and_parent_rel_path=true` 深入失败和异常的细节。对指向不存在目录的实例手动调 __enter__ 捕获 FileNotFoundError 后，cwd 仍是 orig_cwd；此时如果再手动调一次 cm.__exit__(None, None, None)，它居然正常返回 None 而没有抛 IndexError，cwd 也仍然是 orig_cwd。这一点和 __enter__ 源码的两行顺序完全吻合——它先执行 self._old_cwd.append(os.getcwd()) 把旧目录压栈，然后才执行 os.chdir(self.path)；后者失败抛错时栈里已经留下了那条刚压入的旧路径，所以手动补调一次 __exit__ 弹出的正是这条记录（在正常 with 语句里 __enter__ 抛错根本不会触发 __exit__，新实例直接丢弃所以没有任何问题，只有复用同一个实例手动驱动时才需要知道这个栈残留规律）。普通文件目标在手动 __enter__ 下同样稳定抛 NotADirectoryError 且 cwd 不变。异常传播测试还额外验证了两个精度：在内层传相对路径 `..` 跳到父目录后抛出预先创建好的同一个 RuntimeError 实例，外层 except 捕获到的对象用 is 判断与原来那个实例是同一个对象（不是重新包装的新异常），字符串消息也一字未改，同时双层 with 已把 cwd 从更深层一路恢复回 orig_cwd。

最后两行 `exit_with_exc_args_returns_none_restores=true` 与 `deleted_orig_dir_exit_raises_filenotfound=true` 覆盖了清理自身的边界。给 __exit__ 显式传入一组非空的异常三元组（异常类、异常实例和 None 回溯占位）时，它依然返回 None 并先把目录切回旧路径——再次确认 chdir 只关心恢复 cwd，对 with 块里发生了什么异常类型不做任何分类拦截。最后一项模拟真实运维事故：先让进程处于临时目录 dir_to_delete_before_exit，进入指向另一目录的 chdir 实例后，趁 cwd 在目标工作目录里时把当初进入前的旧目录整个删掉，再调用 __exit__ 恢复，结果抛出 FileNotFoundError 且 cwd 仍停留在未删除的工作目录。原因很简单：chdir 退出时并不是把「文件系统状态」还原回去，而是拿栈里保存的那串旧路径字符串去执行 os.chdir；那串路径对应的目录在磁盘上已经不存在了，恢复动作本身就会失败。这提醒写临时环境清理脚本的人：把某个目录设为临时基准 cwd 时，绝不要在被保护的代码块里把外层基准目录删掉，否则退出时连清理代码自己都会踩雷。

## 注意事项与适用边界

- with 的 as 绑定值恒为 `None`，不要拿它当路径对象调用 `.joinpath` 或拼字符串；目标路径请在进入前自己用 `Path` 变量保存。
- 当前工作目录是进程级全局状态而非线程私有，多线程并发或跨 `await` 并发协程里不要各自 chdir 隔离任务，改用绝对路径拼接访问文件。
- 手动调用 `__enter__` 与 `__exit__` 必须严格按栈配对；`__enter__` 失败会留下压栈项，复用实例时多余 `__exit__` 会抛 `IndexError`。
- 退出恢复依赖进入前旧目录路径仍然存在；若块内把原目录删除，退出恢复会抛 `FileNotFoundError`，脚本应在临时目录块内先切回外部固定目录再清理。

