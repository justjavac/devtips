---
title: Python runpy 动态执行脚本与模块：run_name、init_globals 引用共享与 sys 状态恢复实测
slug: python-runpy-run-path-run-module-globals-sys-restore
summary: 实测 runpy 的命名、浅拷贝与 sys 状态恢复边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-29'
publishedAt: '2026-09-29'
tags:
- python
- runpy
- importlib
- sys-modules
---

Python 标准库 runpy 的 `run_path` 与 `run_module` 会在当前进程内执行目标代码，其中 `run_path` 总是会通过内部临时模块上下文改写 `sys.modules` 和 `sys.argv[0]` 再恢复，而 `run_module` 是否做这两件事完全取决于 `alter_sys` 参数，两者对全局字典、模块缓存和警告的处理差异很大。

在 Python 3.13.10 上实机测试可以看到，`run_path` 默认把 `__name__` 设为字面字符串 `<run_path>`、`__package__` 设为空字符串、`__spec__` 与 `__loader__` 设为 None，同时即便 `alter_sys` 参数在 `run_path` 签名里根本不存在，它依然会用内部 `_ModifiedArgv0` 上下文把 `sys.argv[0]` 改成目标文件路径，并用 `_TempModule` 在 `sys.modules["<run_path>"]` 下临时挂一个模块对象，执行结束后再移除或还原。

`init_globals` 也不是把传入字典直接拿来当执行命名空间：底层 `_run_code` 是在全新的空字典上调用 `update(init_globals)` 再覆盖 `__name__`、`__file__` 等魔术变量，所以传入字典本身的键集合不会被改动，但字典里存放的可变对象（例如列表）仍然按引用共享；执行结束后返回给调用方的是临时模块 `__dict__` 的 `.copy()` 浅拷贝，修改返回字典里的键绑定不会写回 `init_globals`。

如果执行路径是目录或 zip 文件，`run_path` 还会走 `_get_main_module_details` 分支：临时把路径插入 `sys.path[0]`、读取其中的 `__main__.py`、临时摘除 `sys.modules["__main__"]` 以避开旧 `__loader__` 干扰，并在 `finally` 中把 `sys.path` 恢复原样。而 `run_module` 对目标包的父包会执行真实的 `__import__`（父包会留在 `sys.modules` 中），目标模块本身却不会因执行而导入进 `sys.modules`（除非把 `alter_sys` 设为 True）。

## 操作与核心参数

下面这段核心代码在自动清理的临时目录中生成一个独立脚本和一个演示包，依次验证 `run_path` 的默认与自定义 `run_name`、`init_globals` 不被原地改写但内部列表按引用共享、`sys.argv[0]` 执行前后恢复，以及 `run_module` 在 `alter_sys` 取 False 和 True 时对 `sys.modules` 与 `sys.argv[0]` 的不同处理。

代码还把目标脚本内部的 `print` 输出显式收进 `io.StringIO`（通过 `contextlib.redirect_stdout`），并用 `warnings.catch_warnings`（开启 `record` 记录模式） 捕获重复执行已导入模块触发的 RuntimeWarning，最后用 `try/finally` 清理 `sys.path` 和测试包缓存。把代码保存为 `runpy_demo.py` 后直接用 `python runpy_demo.py` 即可运行，全程不访问外网。

```python
import contextlib
import importlib
import io
import runpy
import sys
import tempfile
import warnings
from pathlib import Path

with tempfile.TemporaryDirectory(prefix="runpy_demo_") as td:
    root = Path(td)
    script = root / "tool_script.py"
    script.write_text(
        "import sys\n"
        "info = (__name__, __package__, __spec__ is None, __file__)\n"
        "argv0_seen = sys.argv[0]\n"
        "slot_present = __name__ in sys.modules\n"
        "total = seed + 10\n"
        "buf.append('from_target')\n"
        "print('inner stdout message')\n",
        encoding="utf-8",
    )

    init_g = {"seed": 32, "buf": []}
    argv0_before = sys.argv[0]
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        ret = runpy.run_path(str(script), init_globals=init_g)
    print("run_path default __name__ =", ret["info"][0])
    print("run_path __package__ =", repr(ret["info"][1]))
    print("run_path __spec__ is None =", ret["info"][2])
    print("run_path __file__ is target path =", ret["info"][3] == str(script))
    print("sys.argv[0] inside is target file =", ret["argv0_seen"] == str(script))
    print("sys.argv[0] restored after =", sys.argv[0] == argv0_before)
    print("<run_path> still in sys.modules =", "<run_path>" in sys.modules)
    print("captured inner stdout =", repr(captured.getvalue()))
    print("init_globals keys after =", sorted(init_g.keys()))
    print("returned dict is new dict =", ret is not init_g)
    print("init_globals inner list after =", init_g["buf"])
    print("returned total =", ret["total"])

    with contextlib.redirect_stdout(io.StringIO()):
        named = runpy.run_path(str(script), init_globals={"seed": 1, "buf": []}, run_name="pkg.sub.tool")
    print("custom run_name __name__ and __package__ =", named["info"][0], named["info"][1])

    pkg = root / "demo_pkg"
    pkg.mkdir()
    task_file = pkg / "task.py"
    (pkg / "__init__.py").write_text("pkg_flag = True\n", encoding="utf-8")
    (pkg / "__main__.py").write_text("entry_name = __name__\n", encoding="utf-8")
    task_file.write_text(
        "import sys\n"
        "snap = (__name__, __package__, __file__, __spec__.name, sys.argv[0], __name__ in sys.modules)\n",
        encoding="utf-8",
    )
    sys.path.insert(0, td)
    try:
        r_off = runpy.run_module("demo_pkg.task")
        name, pkg_name, file_path, spec_name, argv0_off, in_mod_off = r_off["snap"]
        print("run_module alter_sys=False __name__ =", name)
        print("run_module alter_sys=False __package__ =", pkg_name)
        print("run_module alter_sys=False __spec__.name =", spec_name)
        print("run_module alter_sys=False argv0 untouched =", argv0_off == argv0_before)
        print("run_module alter_sys=False in sys.modules inside =", in_mod_off)
        print("run_module alter_sys=False in sys.modules after =", "demo_pkg.task" in sys.modules)

        r_on = runpy.run_module("demo_pkg.task", alter_sys=True)
        argv0_on = r_on["snap"][4]
        in_mod_on = r_on["snap"][5]
        print("run_module alter_sys=True argv0 equals file =", argv0_on == file_path == str(task_file))
        print("run_module alter_sys=True in sys.modules inside =", in_mod_on)
        print("run_module alter_sys=True in sys.modules after =", "demo_pkg.task" in sys.modules)

        r_pkg = runpy.run_module("demo_pkg")
        print("run_module package name __name__ =", r_pkg["entry_name"])

        importlib.import_module("demo_pkg.task")
        with warnings.catch_warnings(record=True) as ws:
            warnings.simplefilter("always")
            runpy.run_module("demo_pkg.task")
        print("already imported warning count =", len(ws))
        print("warning category =", ws[0].category.__name__)
        print("warning message =", str(ws[0].message))

        (pkg / "boom.py").write_text("raise ValueError('boom-demo')\n", encoding="utf-8")
        argv_before_boom = sys.argv[0]
        try:
            runpy.run_module("demo_pkg.boom", run_name="boom_slot", alter_sys=True)
        except ValueError as exc:
            print("boom caught message =", str(exc))
            print("boom argv0 restored and slot removed =", sys.argv[0] == argv_before_boom and "boom_slot" not in sys.modules)
    finally:
        sys.path.remove(td)
        for mod_name in list(sys.modules):
            if mod_name == "demo_pkg" or mod_name.startswith("demo_pkg."):
                del sys.modules[mod_name]
```

| 使用与避坑建议 | 本机 3.13.10 实测行为 | 使用与避坑建议 |
|---|---|---|
| `run_path`（参数 path_name，可选 init_globals 与 run_name） | 直接按文件路径编译执行；默认 `__name__` 是 `<run_path>`，`__spec__` 与 `__loader__` 均为 None，`__package__` 默认空串 | 目标脚本若用 `__name__` 等于主入口名的分支判断，默认 `run_path` 不会进入主入口分支 |
| `run_path` 自定义 `run_name` | `__name__` 变为自定义值，`__package__` 取自 `run_name` 最后一个点号前的部分（如 `a.b.c` 对应 `a.b`），`__spec__` 仍为 None | 不要指望 `run_path` 的自定义 `run_name` 自动生成合法的包导入上下文，相对导入不可用 |
| `run_path` 目录或 zip 路径 | 查找路径下的 `__main__.py`，临时把路径插到 `sys.path[0]`，`sys.argv[0]` 改为该目录或 zip 路径本身而非 `__main__.py` 文件路径 | 执行期间子模块的 `import` 可能命中这个临时目录，结束后会移出 `sys.path` |
| `init_globals` 预置字典 | 用 `update` 合并进新字典再覆盖 `__name__` 等魔术属性；传入字典键集合不变，可变值按引用共享；返回字典是浅拷贝 | 预置初始数据时避免让被测代码意外改写共享列表，需要隔离请自行 `copy.deepcopy` |
| `run_module` 与 `alter_sys` | 参数为 False 时不改 `sys.argv[0]`、不挂模块进缓存；为 True 时改 `argv[0]` 并临时挂载目标模块 | 模拟主入口运行可传包名并开启 `alter_sys`，默认会把包名解析到 `包名.__main__` |
| 已导入目标模块的 RuntimeWarning | 当目标 `mod_name`（非包）已存在于 `sys.modules` 时发出 RuntimeWarning；消息里引用的是 `mod_name` 而非 `run_name` | 在插件宿主里反复热执行前要么接受警告并捕获，要么先评估模块缓存对结果的影响 |

## 插件宿主热执行脚本后污染全局状态与主模块缓存排查

假设你在写一个桌面工具的插件运行器：用户在界面上点「试运行」按钮，你希望用插件脚本的路径执行它，把一份共享的配置字典塞进去当全局变量，执行完把插件里定义的函数和结果字典拿出来调用。第一次写代码时很自然会想到 `exec(open(p).read(), cfg_dict)`，结果插件代码里的 `__file__`、`__name__` 全是宿主主程序的，或者插件执行中 import 自己时拿到半截模块；改用标准库 `runpy` 后，这些坑大多被内部上下文管理器接管了，但仍有几个反直觉点会在真实业务里踩中。

第一个常见怪现象是「明明传了 `run_name` 取值为 `__main__` 想让插件走主入口分支，可 `sys.modules["__main__"]` 里却没有插件刚定义的变量，甚至插件里写 `sys.modules[__name__].some_attr` 直接 AttributeError」。本机实测证实：在 `run_module` 只把 `run_name` 设为主入口名且 `alter_sys` 保持 False 的调用下，执行命名空间是一个全新的 `{}` 字典，`__name__` 确实等于 `__main__`，而 `sys.modules["__main__"]` 仍然指向宿主自己的主模块，两者完全不是同一个字典（实测 `sys.modules[__name__].__dict__ is globals()` 为 False）。因此只要 `alter_sys` 保持 False，代码里凡是依赖「`sys.modules[__name__]` 就是当前模块」的技巧都会落空。反过来，如果用 `run_path` 跑普通脚本，即便 `run_name` 是默认的 `<run_path>`，内部 `_TempModule` 也会挂一个临时模块到 `sys.modules["<run_path>"]`，所以此时 `sys.modules[__name__].__dict__ is globals()` 反而是 True——两种入口在这一点上恰好相反。

第二个高频事故是「把全局配置字典传给 `init_globals`，跑完发现里面的列表被插件改脏了」。实测 `init_globals` 顶层键不会被写回（比如你在里面预置了 `__name__` 也会被目标 `run_name` 覆盖回正确值，而传入字典里的 `__name__` 仍是原值），但字典值是浅合并：我们在脚本里对传入的列表执行 `.append("from_target")` 后，调用方手里的原列表也多了这一项。另一个容易误判的地方是返回字典的身份：它是临时模块全局字典的 `.copy()`，你在调用方把返回字典里的某个结果键改成别的值，不会反向污染 `init_globals`，再次执行也会拿到干净的新字典。

第三个典型线上报错是「测试时先 import 过一遍模块，再用 `run_module` 跑同名的模块，日志里冒出一堆 RuntimeWarning，甚至在 pytest 严格警告模式下直接变测试失败」。实测该警告文本精确为模块名出现在 `sys.modules` 的提示（消息里两次出现的名字都是 `mod_name` 而不是 `run_name`，即使 `run_name` 设成一个全新字符串也照样警告）。注意检查条件是 `existing is not None and not hasattr(existing, "__path__")`：也就是说普通的已导入模块会触发，而只有父包已经在 `sys.modules`、目标子模块还没被导入时不会触发。把这些边界搞清楚后，插件宿主才能在「每次干净沙盒执行」与「允许复用父包缓存」之间做出明确选择。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import importlib
import inspect
import io
import os
import runpy
import shutil
import sys
import tempfile
import warnings
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except BaseException:
        checks[name] = False


base_dir = tempfile.mkdtemp(prefix='rp_basic_')
root = Path(base_dir)
script_path = root / 'standalone_mod.py'
script_path.write_text(
    "import sys\n"
    "g_name = __name__\n"
    "g_file = __file__\n"
    "g_pkg = __package__\n"
    "g_spec_is_none = __spec__ is None\n"
    "g_cached_is_none = __cached__ is None\n"
    "g_loader_is_none = __loader__ is None\n"
    "g_doc_is_none = __doc__ is None\n"
    "g_argv0 = sys.argv[0]\n"
    "g_self_in_mod = __name__ in sys.modules\n"
    "g_mod_dict_is_globals = sys.modules[__name__].__dict__ is globals() if __name__ in sys.modules else False\n"
    "g_main_id = id(sys.modules['__main__'])\n"
    "computed = base_val + 5\n"
    "list_ref = extra_list\n"
    "print('TARGET_STDOUT_LINE', __name__)\n",
    encoding='utf-8',
)

pkg = root / 'pkgx'
pkg.mkdir()
(pkg / '__init__.py').write_text('pkg_marker = 101\n', encoding='utf-8')
plain_path = pkg / 'plain.py'
plain_path.write_text(
    "import sys\n"
    "p_name = __name__\n"
    "p_pkg = __package__\n"
    "p_file = __file__\n"
    "p_spec_name = __spec__.name if __spec__ else None\n"
    "p_spec_parent = __spec__.parent if __spec__ else None\n"
    "p_argv0 = sys.argv[0]\n"
    "p_self_in_mod = __name__ in sys.modules\n"
    "p_main_id = id(sys.modules['__main__'])\n"
    "plain_val = 77\n",
    encoding='utf-8',
)
main_file = pkg / '__main__.py'
main_file.write_text(
    "import sys\n"
    "m_name = __name__\n"
    "m_pkg = __package__\n"
    "m_file = __file__\n"
    "m_spec_name = __spec__.name if __spec__ else None\n"
    "m_argv0 = sys.argv[0]\n"
    "m_self_in_mod = __name__ in sys.modules\n"
    "m_main_id = id(sys.modules['__main__'])\n"
    "entry_val = 5\n",
    encoding='utf-8',
)

rundir = root / 'rundir'
rundir.mkdir()
(rundir / '__main__.py').write_text(
    "import sys\n"
    "d_info = (__name__, __package__, __file__, __spec__.name if __spec__ else None, sys.argv[0], sys.path[0])\n",
    encoding='utf-8',
)

sys.path.insert(0, base_dir)
main_before = sys.modules['__main__']
main_id_before = id(main_before)
argv0_before = sys.argv[0]


def run_silent(fn, *args, **kwargs):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        ret = runpy.run_path(fn, *args, **kwargs)
    return ret, buf.getvalue()


def c_sig():
    return (
        str(inspect.signature(runpy.run_path)) == '(path_name, init_globals=None, run_name=None)'
        and str(inspect.signature(runpy.run_module)) == '(mod_name, init_globals=None, run_name=None, alter_sys=False)'
        and sorted(runpy.__all__) == ['run_module', 'run_path']
    )


def c_run_path_default():
    ret, out = run_silent(str(script_path), init_globals={'base_val': 37, 'extra_list': [1, 2]})
    return (
        ret['g_name'] == '<run_path>'
        and ret['g_file'] == str(script_path)
        and ret['g_pkg'] == ''
        and ret['g_spec_is_none'] is True
        and ret['g_cached_is_none'] is True
        and ret['g_loader_is_none'] is True
        and ret['g_doc_is_none'] is True
        and ret['g_argv0'] == str(script_path)
        and ret['computed'] == 42
        and out == 'TARGET_STDOUT_LINE <run_path>\n'
    )


def c_run_path_custom_name():
    ret, out = run_silent(str(script_path), init_globals={'base_val': 3, 'extra_list': []}, run_name='my.custom.tool')
    return (
        ret['g_name'] == 'my.custom.tool'
        and ret['g_pkg'] == 'my.custom'
        and ret['g_spec_is_none'] is True
        and ret['g_file'] == str(script_path)
        and ret['computed'] == 8
        and out == 'TARGET_STDOUT_LINE my.custom.tool\n'
    )


def c_init_globals_untouched():
    shared = [10, 20]
    init_g = {'base_val': 100, '__name__': 'preset_wrong_name', '__package__': 'preset_pkg', 'extra_list': shared}
    snapshot_keys = set(init_g.keys())
    ret, _ = run_silent(str(script_path), init_globals=init_g)
    return (
        ret is not init_g
        and set(init_g.keys()) == snapshot_keys
        and init_g['__name__'] == 'preset_wrong_name'
        and init_g['__package__'] == 'preset_pkg'
        and init_g['base_val'] == 100
        and 'computed' not in init_g
        and ret['__name__'] == '<run_path>'
        and ret['__package__'] == ''
        and ret['computed'] == 105
        and ret['list_ref'] is shared
        and ret['extra_list'] is shared
    )


def c_run_path_sys_modules_and_argv0():
    ret, _ = run_silent(str(script_path), init_globals={'base_val': 1, 'extra_list': []})
    default_ok = (
        ret['g_self_in_mod'] is True
        and ret['g_mod_dict_is_globals'] is True
        and ret['g_main_id'] == main_id_before
        and '<run_path>' not in sys.modules
        and sys.modules['__main__'] is main_before
        and sys.argv[0] == argv0_before
    )
    sentinel = type(sys)('custom_slot_mod')
    sentinel.tag = 'original-sentinel'
    sys.modules['custom_slot_mod'] = sentinel
    try:
        ret2, _ = run_silent(str(script_path), init_globals={'base_val': 2, 'extra_list': []}, run_name='custom_slot_mod')
        restored_ok = (
            ret2['g_self_in_mod'] is True
            and ret2['g_name'] == 'custom_slot_mod'
            and sys.modules['custom_slot_mod'] is sentinel
            and sys.argv[0] == argv0_before
        )
    finally:
        del sys.modules['custom_slot_mod']
    return default_ok and restored_ok and 'custom_slot_mod' not in sys.modules


def c_run_path_existing_restored_extra():
    shared = ['a']
    init_g = {'base_val': 4, 'extra_list': shared}
    ret1, _ = run_silent(str(script_path), init_globals=init_g)
    ret1['computed'] = 999
    ret1['extra_list'] = ['rebound']
    ret2, _ = run_silent(str(script_path), init_globals=init_g)
    return (
        type(ret1) is dict
        and ret2 is not ret1
        and ret2['computed'] == 9
        and ret2['extra_list'] is shared
        and init_g['extra_list'] is shared
        and 'computed' not in init_g
        and 'computed' not in main_before.__dict__
        and 'g_name' not in main_before.__dict__
        and sys.argv[0] == argv0_before
        and '<run_path>' not in sys.modules
        and sys.modules['__main__'] is main_before
    )


def c_run_path_dir():
    sp_before = list(sys.path)
    ret = runpy.run_path(str(rundir))
    name, pkgname, fname, specname, argv0_seen, sp0_seen = ret['d_info']
    return (
        name == '<run_path>'
        and pkgname == ''
        and fname == str(rundir / '__main__.py')
        and specname == '__main__'
        and argv0_seen == str(rundir)
        and sp0_seen == str(rundir)
        and sys.path == sp_before
        and sys.argv[0] == argv0_before
        and sys.modules['__main__'] is main_before
    )


def c_run_path_errors_and_exc_restore():
    missing = str(root / 'does_not_exist_xyz.py')
    miss_ok = False
    try:
        runpy.run_path(missing)
    except FileNotFoundError as e:
        miss_ok = type(e) is FileNotFoundError and e.errno == 2 and e.filename == missing

    boom_file = root / 'boom_path.py'
    boom_file.write_text("raise KeyError('kp-boom')\n", encoding='utf-8')
    boom_ok = False
    sp_before = list(sys.path)
    try:
        run_silent(str(boom_file), init_globals={'base_val': 9, 'extra_list': []}, run_name='boom_slot_name')
    except KeyError as e:
        boom_ok = (
            e.args == ('kp-boom',)
            and sys.argv[0] == argv0_before
            and 'boom_slot_name' not in sys.modules
            and sys.modules['__main__'] is main_before
            and sys.path == sp_before
        )
    return miss_ok and boom_ok


def c_run_module_plain_alter_false():
    ret = runpy.run_module('pkgx.plain', init_globals={'extra_init': 'yes'})
    pkg_mod = sys.modules.get('pkgx')
    return (
        ret['p_name'] == 'pkgx.plain'
        and ret['p_pkg'] == 'pkgx'
        and ret['p_file'] == str(plain_path)
        and ret['p_spec_name'] == 'pkgx.plain'
        and ret['p_spec_parent'] == 'pkgx'
        and ret['p_argv0'] == argv0_before
        and ret['p_self_in_mod'] is False
        and ret['p_main_id'] == main_id_before
        and ret['plain_val'] == 77
        and ret['extra_init'] == 'yes'
        and 'pkgx.plain' not in sys.modules
        and not hasattr(pkg_mod, 'plain')
        and pkg_mod.pkg_marker == 101
        and sys.argv[0] == argv0_before
        and sys.modules['__main__'] is main_before
    )


def c_run_module_pkg_and_run_name():
    ret_pkg = runpy.run_module('pkgx')
    pkg_ok = (
        ret_pkg['m_name'] == 'pkgx.__main__'
        and ret_pkg['m_pkg'] == 'pkgx'
        and ret_pkg['m_file'] == str(main_file)
        and ret_pkg['m_spec_name'] == 'pkgx.__main__'
        and ret_pkg['m_argv0'] == argv0_before
        and ret_pkg['m_self_in_mod'] is False
        and ret_pkg['entry_val'] == 5
    )
    ret_rn = runpy.run_module('pkgx.plain', run_name='custom_plain_x')
    rn_ok = (
        ret_rn['p_name'] == 'custom_plain_x'
        and ret_rn['p_pkg'] == 'pkgx'
        and ret_rn['p_spec_name'] == 'pkgx.plain'
        and ret_rn['p_argv0'] == argv0_before
        and ret_rn['p_self_in_mod'] is False
        and 'custom_plain_x' not in sys.modules
    )
    return pkg_ok and rn_ok and 'pkgx.__main__' not in sys.modules and sys.argv[0] == argv0_before


add('signatures_defaults_and_all_exports', c_sig)
add('run_path_default_run_name_dunders_and_file', c_run_path_default)
add('run_path_custom_run_name_package_from_rpartition', c_run_path_custom_name)
add('init_globals_not_mutated_shallow_copy_and_name_override', c_init_globals_untouched)
add('run_path_temp_module_in_sys_modules_and_restored', c_run_path_sys_modules_and_argv0)
add('run_path_argv0_restored_and_globals_isolated_from_main', c_run_path_existing_restored_extra)
add('run_path_directory_main_py_sys_path_insert_and_restore', c_run_path_dir)
add('run_path_missing_file_and_exception_restore_sys_state', c_run_path_errors_and_exc_restore)
add('run_module_alter_sys_false_sys_and_package_attr_untouched', c_run_module_plain_alter_false)
add('run_module_package_resolves_main_and_custom_run_name_spec_unchanged', c_run_module_pkg_and_run_name)

assert len(checks) == 10, len(checks)
try:
    sys.path.remove(base_dir)
except ValueError:
    pass
for mod_name in list(sys.modules):
    if mod_name == 'pkgx' or mod_name.startswith('pkgx.'):
        del sys.modules[mod_name]
shutil.rmtree(base_dir, ignore_errors=True)

for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signatures_defaults_and_all_exports=true
run_path_default_run_name_dunders_and_file=true
run_path_custom_run_name_package_from_rpartition=true
init_globals_not_mutated_shallow_copy_and_name_override=true
run_path_temp_module_in_sys_modules_and_restored=true
run_path_argv0_restored_and_globals_isolated_from_main=true
run_path_directory_main_py_sys_path_insert_and_restore=true
run_path_missing_file_and_exception_restore_sys_state=true
run_module_alter_sys_false_sys_and_package_attr_untouched=true
run_module_package_resolves_main_and_custom_run_name_spec_unchanged=true
```

![Python runpy 动态执行脚本与模块：run_name、init_globals 引用共享与 sys 状态恢复实测 终端实测输出截图](/images/python-runpy-run-path-run-module-globals-sys-restore-output.png)

基础脚本 10 个断言全部输出为 true（值为 true 表示该组精确预期成立），下面按功能分组解释每个键对应的实测含义：

- 签名与 `run_path` 基本命名空间：`signatures_defaults_and_all_exports` 核对 `run_path` 与 `run_module` 的 `inspect.signature` 字符串以及 `__all__` 恰好是这两个函数；`run_path_default_run_name_dunders_and_file` 确认不传 `run_name` 时 `__name__` 是 `<run_path>`、`__package__` 为空串、`__spec__`、`__cached__`、`__loader__`、`__doc__` 全为 None、`__file__` 与传入路径精确一致，并且目标内部的 `print` 被 `redirect_stdout` 完整捕获、外部输出零污染；`run_path_custom_run_name_package_from_rpartition` 验证传入带两层的自定义名字后 `__package__` 按 `rpartition(".")` 取点前缀（两层点时保留前缀，只有单个点号分隔的名字才会把前缀算成包名——对于单层自定义名其前缀为空串，与源码一致）。
- `init_globals` 与返回字典拷贝语义：`init_globals_not_mutated_shallow_copy_and_name_override` 验证预置字典里的假 `__name__` 和 `__package__` 在执行时被覆盖、但调用方原字典里仍是假值，`computed` 只出现在返回字典里，而列表引用在两侧指向同一对象；`run_path_argv0_restored_and_globals_isolated_from_main` 进一步修改返回字典里的键并重跑第二次，证明返回字典彼此独立（`ret2 is not ret1`），且目标变量没有泄漏进真实 `__main__` 的 `__dict__`。
- `sys.modules` 与 `sys.path` 的临时改动及恢复：`run_path_temp_module_in_sys_modules_and_restored` 同时测了默认槽位和预先放入哨兵模块的自定义槽位——执行期间槽位里是当前执行的全局字典所属临时模块，执行结束后默认槽位被删除、原有哨兵模块被原对象还原；`run_path_directory_main_py_sys_path_insert_and_restore` 针对含 `__main__.py` 的目录验证 `__file__` 指向目录里的 `__main__.py`、`__spec__.name` 为 `__main__`、执行时 `sys.argv[0]` 和 `sys.path[0]` 都变成目录路径，结束后 `sys.path` 与 `sys.argv[0]` 逐字节恢复；`run_path_missing_file_and_exception_restore_sys_state` 覆盖不存在的脚本（抛 `FileNotFoundError`，`errno` 为 2，`filename` 为传入路径）以及目标抛 `KeyError` 时两个上下文管理器的异常安全恢复。
- `run_module` 默认（不改动 sys）与包入口：`run_module_alter_sys_false_sys_and_package_attr_untouched` 确认 `alter_sys` 默认取 False 时 `sys.argv[0]` 保持宿主脚本路径、目标名不在 `sys.modules`、父包已导入但包对象上没有自动挂上子模块属性；`run_module_package_resolves_main_and_custom_run_name_spec_unchanged` 验证把包名传给 `run_module` 时默认 `__name__` 和 `__spec__.name` 都解析为 `包名.__main__`，而自定义 `run_name` 时 `__name__` 变成自定义值、`__package__` 仍取自 `__spec__.parent`（仍是原包名而不是自定义名的前缀），`__spec__.name` 也保持原模块名。

## 常见报错与排查对照

runpy 的执行过程大量复用 `importlib` 与 `sys` 状态，很多故障不是抛在 runpy 调用本身，而是发生在目标代码内部依赖的导入上下文和模块缓存上。下面按本机实测到的现象对照原因与处理办法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 目标脚本里的主入口判断分支没有执行 | `run_path` 默认把 `__name__` 设为 `<run_path>`，只有显式传 `run_name` 为主入口名才会匹配相等判断 | 调用 `run_path` 并把 `run_name` 设为 `__main__`；若用 `run_module` 跑包则可直接传包名让它解析 `__main__` |
| 包内脚本里的相对导入报 ImportError 或 TypeError | `run_path` 跑普通文件时 `__spec__` 为 None、`__package__` 通常为空串，Python 无法推算相对导入锚点 | 包内模块改用 `run_module("包.模块")` 执行，让 `__package__` 与 `__spec__` 来自真实的模块 spec |
| 传入 `init_globals` 的列表或字典执行后被改脏 | `_run_code` 只做浅层 `update`，嵌套可变对象仍是同一个引用，只有顶层字典键重新绑定互不影响 | 传给插件前对敏感配置做深拷贝；或只传不可变值和纯数据副本进去 |
| 插件内 `sys.modules[__name__]` 取到旧模块或宿主主模块 | `alter_sys` 为 False 时不替换 `sys.modules` 对应项；若模块先前已被 import，里面挂的是旧模块对象 | 需要自引用与标准模块形态一致时把 `alter_sys` 开启为 True，或让插件代码直接使用函数内局部变量而非回查 `sys.modules` |
| pytest 或严格警告过滤下报 RuntimeWarning 失败 | 目标 `mod_name` 已经存在于 `sys.modules`（先前 import 过），`runpy` 认为执行后结果可能与导入副本混淆 | 在 `warnings.catch_warnings`（开启 `record` 记录模式） 里精确捕获这一条 RuntimeWarning，或改用不冲突的模块路径 |
| 反复 `run_module` 执行同一脚本，模块顶层计数器每次从零开始而包初始化只跑一次 | 目标代码每次都在新命名空间执行且不进 `sys.modules`，但父包通过 `__import__` 真实导入后缓存于 `sys.modules` | 理解「父包单例初始化、目标主体每次重跑」的机制；若希望目标也缓存复用请改用标准 `importlib` 导入 |

## 进阶实测：已导入警告、嵌套执行与 alter_sys 恢复栈

进阶脚本把关注点推到上下文管理器嵌套与缓存冲突上：专门测试 `alter_sys` 开启时临时模块在 `sys.modules` 的挂载与恢复（包括 `run_name` 为 `__main__` 时如何替换并还原宿主 `__main__` 模块对象）、目标代码抛异常时是否同样还原、槽位事先已有模块对象时是「恢复旧对象」还是「粗暴删除」，以及重复 `run_module` 时父包初始化与目标主体执行次数的差异。

脚本还在每个检查函数外层用 `warnings.catch_warnings`（开启 `record` 记录模式） 加忽略过滤器兜底，在需要断言警告的用例内部再开一层 `record` 取值为 `True` 加 `always` 过滤器精确收集，因此测试 RuntimeWarning 本身不会往 stderr 打出一个字符。所有临时模块文件都放在 `tempfile.mkdtemp` 创建的独立目录里，结束时统一移出 `sys.path`、清除测试包缓存并删除目录。

```python
import contextlib
import importlib
import io
import os
import runpy
import shutil
import sys
import tempfile
import warnings
import zipfile
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except BaseException:
        checks[name] = False


base_dir = tempfile.mkdtemp(prefix='rp_adv_')
root = Path(base_dir)

pkg = root / 'pkgx'
pkg.mkdir()
(pkg / '__init__.py').write_text('pkg_adv_marker = 202\n', encoding='utf-8')
(pkg / '__main__.py').write_text(
    "m_name = __name__\nm_pkg = __package__\n",
    encoding='utf-8',
)
plain_path = pkg / 'plain.py'
plain_path.write_text(
    "import sys\n"
    "p_name = __name__\n"
    "p_pkg = __package__\n"
    "p_file = __file__\n"
    "p_spec_name = __spec__.name if __spec__ else None\n"
    "p_argv0 = sys.argv[0]\n"
    "p_self_in_mod = __name__ in sys.modules\n"
    "p_mod_dict_is_globals = sys.modules[__name__].__dict__ is globals() if __name__ in sys.modules else False\n"
    "p_main_id = id(sys.modules['__main__'])\n"
    "plain_val = 77\n",
    encoding='utf-8',
)
fresh6_path = pkg / 'fresh6.py'
fresh6_path.write_text(
    "import sys\n"
    "f6_name = __name__\n"
    "f6_pkg = __package__\n"
    "f6_argv0 = sys.argv[0]\n"
    "f6_self_in_mod = __name__ in sys.modules\n"
    "f6_mod_dict_is_globals = sys.modules[__name__].__dict__ is globals() if __name__ in sys.modules else False\n"
    "f6_main_id = id(sys.modules['__main__'])\n"
    "f6_val = 606\n",
    encoding='utf-8',
)
(pkg / 'boom.py').write_text(
    "import sys\n"
    "raise ValueError('boom-msg-xyz')\n",
    encoding='utf-8',
)

pkg_no_entry = root / 'pkg_no_entry'
pkg_no_entry.mkdir()
(pkg_no_entry / '__init__.py').write_text('empty_pkg = True\n', encoding='utf-8')

counter_init = root / 'counter_init.txt'
counter_runs = root / 'counter_runs.txt'
pkg_cnt = root / 'pkg_counter'
pkg_cnt.mkdir()
(pkg_cnt / '__init__.py').write_text(
    "from pathlib import Path\n"
    f"_p = Path({str(counter_init)!r})\n"
    "_n = int(_p.read_text()) if _p.exists() else 0\n"
    "_p.write_text(str(_n + 1) + '\\n')\n",
    encoding='utf-8',
)
(pkg_cnt / 'step.py').write_text(
    "from pathlib import Path\n"
    f"_p = Path({str(counter_runs)!r})\n"
    "_old = _p.read_text() if _p.exists() else ''\n"
    "_p.write_text(_old + 'ran\\n')\n"
    "run_val = 10\n",
    encoding='utf-8',
)

sys.path.insert(0, base_dir)
main_before = sys.modules['__main__']
main_id_before = id(main_before)
argv0_before = sys.argv[0]


def c_alter_sys_true_basic():
    ret = runpy.run_module('pkgx.plain', alter_sys=True)
    return (
        ret['p_name'] == 'pkgx.plain'
        and ret['p_pkg'] == 'pkgx'
        and ret['p_file'] == str(plain_path)
        and ret['p_argv0'] == str(plain_path)
        and ret['p_self_in_mod'] is True
        and ret['p_mod_dict_is_globals'] is True
        and ret['p_main_id'] == main_id_before
        and 'pkgx.plain' not in sys.modules
        and sys.argv[0] == argv0_before
        and sys.modules['__main__'] is main_before
    )


def c_alter_sys_true_main_and_exc_restore():
    ret = runpy.run_module('pkgx.plain', run_name='__main__', alter_sys=True)
    normal_ok = (
        ret['p_name'] == '__main__'
        and ret['p_pkg'] == 'pkgx'
        and ret['p_argv0'] == str(plain_path)
        and ret['p_self_in_mod'] is True
        and ret['p_mod_dict_is_globals'] is True
        and ret['p_main_id'] != main_id_before
        and sys.modules['__main__'] is main_before
        and 'plain_val' not in main_before.__dict__
        and sys.argv[0] == argv0_before
    )
    exc_ok = False
    try:
        runpy.run_module('pkgx.boom', run_name='__main__', alter_sys=True)
    except ValueError as e:
        exc_ok = (
            str(e) == 'boom-msg-xyz'
            and sys.modules['__main__'] is main_before
            and sys.argv[0] == argv0_before
            and 'pkgx.boom' not in sys.modules
        )
    return normal_ok and exc_ok


def c_alter_sys_true_preexisting_slot_restored():
    sentinel = type(sys)('custom_keep_slot')
    sentinel.marker = 'keep-me-intact'
    sys.modules['custom_keep_slot'] = sentinel
    try:
        ret = runpy.run_module('pkgx.plain', run_name='custom_keep_slot', alter_sys=True)
        return (
            ret['p_name'] == 'custom_keep_slot'
            and ret['p_pkg'] == 'pkgx'
            and ret['p_spec_name'] == 'pkgx.plain'
            and ret['p_mod_dict_is_globals'] is True
            and sys.modules['custom_keep_slot'] is sentinel
            and sentinel.marker == 'keep-me-intact'
        )
    finally:
        sys.modules.pop('custom_keep_slot', None)


def c_runtime_warning_exact_and_old_module_in_sys_modules():
    orig = importlib.import_module('pkgx.plain')
    try:
        with warnings.catch_warnings(record=True) as ws:
            warnings.simplefilter('always')
            ret = runpy.run_module('pkgx.plain')
        expected_msg = (
            "'pkgx.plain' found in sys.modules after import of package 'pkgx', "
            "but prior to execution of 'pkgx.plain'; this may result in unpredictable behaviour"
        )
        warn_ok = (
            len(ws) == 1
            and ws[0].category is RuntimeWarning
            and str(ws[0].message) == expected_msg
        )
        with warnings.catch_warnings(record=True) as ws2:
            warnings.simplefilter('always')
            ret2 = runpy.run_module('pkgx.plain', run_name='totally_new_run_name_xyz')
        expected_msg2 = expected_msg
        rn_uses_mod_name = (
            len(ws2) == 1
            and str(ws2[0].message) == expected_msg2
            and ret2['p_name'] == 'totally_new_run_name_xyz'
            and ret2['p_self_in_mod'] is False
        )
        return (
            warn_ok
            and ret['p_name'] == 'pkgx.plain'
            and ret['p_self_in_mod'] is True
            and ret['p_mod_dict_is_globals'] is False
            and rn_uses_mod_name
            and sys.modules['pkgx.plain'] is orig
        )
    finally:
        sys.modules.pop('pkgx.plain', None)
        if hasattr(sys.modules.get('pkgx'), 'plain'):
            delattr(sys.modules['pkgx'], 'plain')


def c_package_path_no_warn_until_main_imported():
    pkg_mod = sys.modules.get('pkgx') or importlib.import_module('pkgx')
    with warnings.catch_warnings(record=True) as ws1:
        warnings.simplefilter('always')
        r1 = runpy.run_module('pkgx')
    first_ok = len(ws1) == 0 and r1['m_name'] == 'pkgx.__main__' and r1['m_pkg'] == 'pkgx'
    imported_main = importlib.import_module('pkgx.__main__')
    try:
        with warnings.catch_warnings(record=True) as ws2:
            warnings.simplefilter('always')
            r2 = runpy.run_module('pkgx.__main__')
        expected = (
            "'pkgx.__main__' found in sys.modules after import of package 'pkgx', "
            "but prior to execution of 'pkgx.__main__'; this may result in unpredictable behaviour"
        )
        second_ok = (
            len(ws2) == 1
            and ws2[0].category is RuntimeWarning
            and str(ws2[0].message) == expected
            and r2['__name__'] == 'pkgx.__main__'
        )
        return first_ok and second_ok and 'pkgx.__main__' in sys.modules and sys.modules['pkgx.__main__'] is imported_main
    finally:
        sys.modules.pop('pkgx.__main__', None)
        if hasattr(pkg_mod, '__main__'):
            delattr(pkg_mod, '__main__')


def c_alter_sys_false_run_name_main_real_main_untouched():
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter('always')
        ret = runpy.run_module('pkgx.fresh6', run_name='__main__', alter_sys=False)
    main_file_before = main_before.__file__
    return (
        len(ws) == 0
        and ret['f6_name'] == '__main__'
        and ret['f6_pkg'] == 'pkgx'
        and ret['f6_argv0'] == argv0_before
        and ret['f6_self_in_mod'] is True
        and ret['f6_mod_dict_is_globals'] is False
        and ret['f6_main_id'] == main_id_before
        and ret['f6_val'] == 606
        and sys.modules['__main__'] is main_before
        and main_before.__file__ == main_file_before
        and 'f6_val' not in main_before.__dict__
        and 'pkgx.fresh6' not in sys.modules
    )


def c_parent_init_once_target_executes_every_call():
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter('always')
        r1 = runpy.run_module('pkg_counter.step')
        r2 = runpy.run_module('pkg_counter.step')
    init_txt = counter_init.read_text(encoding='utf-8')
    runs_txt = counter_runs.read_text(encoding='utf-8')
    return (
        len(ws) == 0
        and init_txt == '1\n'
        and runs_txt == 'ran\nran\n'
        and r1['run_val'] == 10
        and r2['run_val'] == 10
        and r1 is not r2
        and 'pkg_counter.step' not in sys.modules
        and 'pkg_counter' in sys.modules
    )


def c_run_module_error_paths_exact():
    e1 = None
    try:
        runpy.run_module('no_such_module_abc987')
    except ImportError as e:
        e1 = str(e)
    e2 = None
    try:
        runpy.run_module('.relative_name')
    except ImportError as e:
        e2 = str(e)
    importlib.import_module('pkg_no_entry')
    e3 = None
    try:
        runpy.run_module('pkg_no_entry')
    except ImportError as e:
        e3 = str(e)
    e4 = None
    try:
        runpy.run_module('pkg_no_entry.__main__')
    except ImportError as e:
        e4 = str(e)
    return (
        e1 == 'No module named no_such_module_abc987'
        and e2 == 'Relative module names not supported'
        and e3 is not None
        and "'pkg_no_entry' is a package and cannot be directly executed" in e3
        and e4 == 'No module named pkg_no_entry.__main__'
        and 'pkg_no_entry' in sys.modules
        and 'pkg_no_entry.__main__' not in sys.modules
    )


def c_run_path_zip_archive_branch():
    zp = root / 'bundle.zip'
    with zipfile.ZipFile(zp, 'w') as zf:
        zf.writestr(
            '__main__.py',
            "import sys\n"
            "z_info = (__name__, __package__, __file__, __spec__.name if __spec__ else None, sys.argv[0], sys.path[0], id(sys.modules['__main__']))\n",
        )
    sp_before = list(sys.path)
    ret = runpy.run_path(str(zp))
    z_name, z_pkg, z_file, z_spec_name, z_argv0, z_sp0, z_main_id = ret['z_info']
    return (
        z_name == '<run_path>'
        and z_pkg == ''
        and z_file == os.path.join(str(zp), '__main__.py')
        and z_spec_name == '__main__'
        and z_argv0 == str(zp)
        and z_sp0 == str(zp)
        and z_main_id == main_id_before
        and sys.path == sp_before
        and sys.argv[0] == argv0_before
        and '<run_path>' not in sys.modules
    )


def c_nested_run_path_stack_restoration():
    inner_file = root / 'inner_nested.py'
    inner_file.write_text(
        "import sys\ninner_name = __name__\ninner_argv = sys.argv[0]\n",
        encoding='utf-8',
    )
    outer_file = root / 'outer_nested.py'
    outer_file.write_text(
        "import sys\nimport runpy\n"
        "outer_before_argv = sys.argv[0]\n"
        f"inner_ret = runpy.run_path({str(inner_file)!r}, run_name='nested.inner')\n"
        "outer_after_argv = sys.argv[0]\n"
        "outer_info = (outer_before_argv, inner_ret['inner_argv'], outer_after_argv, __name__, 'nested.inner' in sys.modules)\n",
        encoding='utf-8',
    )
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        ret = runpy.run_path(str(outer_file), run_name='outer.runner')
    b_argv, i_argv, a_argv, o_name, inner_still_mod = ret['outer_info']
    return (
        b_argv == str(outer_file)
        and i_argv == str(inner_file)
        and a_argv == str(outer_file)
        and o_name == 'outer.runner'
        and inner_still_mod is False
        and sys.argv[0] == argv0_before
        and 'outer.runner' not in sys.modules
        and 'nested.inner' not in sys.modules
        and '<run_path>' not in sys.modules
    )


add('alter_sys_true_mounts_temp_module_sets_argv0_restores', c_alter_sys_true_basic)
add('alter_sys_true_run_name_main_and_exception_restore_main', c_alter_sys_true_main_and_exc_restore)
add('alter_sys_true_preexisting_sys_modules_entry_restored', c_alter_sys_true_preexisting_slot_restored)
add('runtime_warning_exact_message_checks_mod_name_not_run_name', c_runtime_warning_exact_and_old_module_in_sys_modules)
add('package_in_sys_modules_no_warn_main_already_imported_warns', c_package_path_no_warn_until_main_imported)
add('run_name_main_alter_sys_false_keeps_real_main_module_untouched', c_alter_sys_false_run_name_main_real_main_untouched)
add('parent_package_init_once_target_body_runs_every_time_no_warning', c_parent_init_once_target_executes_every_call)
add('run_module_error_paths_exception_types_and_exact_messages', c_run_module_error_paths_exact)
add('run_path_zip_archive_sys_path_and_argv0_restored_origin_file', c_run_path_zip_archive_branch)
add('nested_run_path_context_managers_restore_outer_argv0', c_nested_run_path_stack_restoration)

assert len(checks) == 10, len(checks)
try:
    sys.path.remove(base_dir)
except ValueError:
    pass
for mod_name in list(sys.modules):
    if mod_name in ('pkgx', 'pkg_counter', 'pkg_no_entry') or mod_name.startswith(('pkgx.', 'pkg_counter.', 'pkg_no_entry.')):
        del sys.modules[mod_name]
shutil.rmtree(base_dir, ignore_errors=True)

for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
alter_sys_true_mounts_temp_module_sets_argv0_restores=true
alter_sys_true_run_name_main_and_exception_restore_main=true
alter_sys_true_preexisting_sys_modules_entry_restored=true
runtime_warning_exact_message_checks_mod_name_not_run_name=true
package_in_sys_modules_no_warn_main_already_imported_warns=true
run_name_main_alter_sys_false_keeps_real_main_module_untouched=true
parent_package_init_once_target_body_runs_every_time_no_warning=true
run_module_error_paths_exception_types_and_exact_messages=true
run_path_zip_archive_sys_path_and_argv0_restored_origin_file=true
nested_run_path_context_managers_restore_outer_argv0=true
```

进阶输出 10 项全部通过（每项值均为 true），具体证据与机制对应如下：

- `alter_sys` 开启后的挂载与主模块替换：`alter_sys_true_mounts_temp_module_sets_argv0_restores` 验证 `alter_sys` 开启时 `sys.argv[0]` 等于源文件路径、执行期间目标名在 `sys.modules` 中且其 `__dict__` 就是 `globals()`、返回后槽位删除；`alter_sys_true_run_name_main_and_exception_restore_main` 进一步把 `run_name` 设为 `__main__` 并配合目标抛 `ValueError` 的模块一起测：执行期间 `sys.modules["__main__"]` 的 `id` 与外层主模块不同（确实换成了临时模块），返回和异常两条路径退出后宿主 `__main__` 对象身份与 `sys.argv[0]` 都精确恢复，宿主字典里也没多出目标变量。
- 预占槽位恢复与 RuntimeWarning 精确触发条件：`alter_sys_true_preexisting_sys_modules_entry_restored` 预先把一个带标记属性的哨兵模块放进自定义 `run_name` 对应的 `sys.modules` 槽位，跑完后槽位里仍是同一个哨兵实例而不是被删掉——这是 `_TempModule` 用列表记录 `_saved_module` 实现的；`runtime_warning_exact_message_checks_mod_name_not_run_name` 验证已导入模块触发恰好 1 条 `RuntimeWarning` 且文本逐字匹配，同时揭示了两个后果：一是执行时 `__name__` 虽在 `sys.modules` 里但指向旧导入模块（所以 `sys.modules[__name__].__dict__ is globals()` 为 False），二是把 `run_name` 换成另一个从未用过的名字仍然触发同样的警告文本，因为 `_get_module_details` 只检查 `mod_name`；`package_in_sys_modules_no_warn_main_already_imported_warns` 对照证明：父包 `pkg` 本身已在 `sys.modules` 但因带 `__path__` 被跳过检查，单独 `run_module("包名")` 零警告，而一旦 `包.__main__` 也已被 import 再执行就会收到 1 条警告。
- 不改动 sys 的主入口名假象与重复执行语义：`run_name_main_alter_sys_false_keeps_real_main_module_untouched` 在不传 `alter_sys` 时把 `run_name` 设为 `__main__`，目标里 `__name__` 是 `__main__`、`__name__ in sys.modules` 也为 True，但 `sys.modules[__name__]` 的真实字典并不是当前 `globals()`，宿主 `__main__.__file__` 和字典内容分毫未动；`parent_package_init_once_target_body_runs_every_time_no_warning` 通过磁盘计数文件精确统计：连续两次 `run_module` 后父包 `__init__.py` 只写了 1 次计数（父包进了缓存），而目标 `step.py` 主体写了 2 行（主体每次重新编译执行且从未进入 `sys.modules`），所以两次之间也都不会触发已导入警告。
- 错误消息、zip 分支与嵌套恢复栈：`run_module_error_paths_exception_types_and_exact_messages` 固定了四类 `ImportError` 文本——不存在的顶层模块报 `No module named ...`、以点开头的相对名报 `Relative module names not supported`、已在 `sys.modules` 中但没有 `__main__.py` 的包报 `is a package and cannot be directly executed` 后缀说明、直接跑包里不存在的 `__main__` 子模块报精确的缺失模块名；`run_path_zip_archive_sys_path_and_argv0_restored_origin_file` 验证 `run_path` 传 zip 文件路径时查找根下 `__main__.py`，`__file__` 是 zip 路径拼接 `__main__.py` 的路径而 `sys.argv[0]` 是 zip 文件路径本身，结束后 `sys.path` 与 `sys.argv[0]` 完整恢复；`nested_run_path_context_managers_restore_outer_argv0` 在外层脚本里嵌套调用内层 `run_path`，证明内层返回后 `sys.argv[0]` 恢复的是外层脚本路径（而非进程最初的脚本路径），外层再退出后才恢复进程原始 `argv[0]`——两个 `_ModifiedArgv0` 上下文像栈一样严格按后进先出工作。

## 注意事项与适用边界

- `run_path` 与 `run_module` 都会先在临时目录或当前 `sys.path` 中通过 `importlib` 寻找并加载代码对象，`run_module` 还会真实导入父包并把它留在 `sys.modules` 里；如果你的测试要求「执行前后 `sys.modules` 完全零变化」，需要在调用方额外快照并恢复测试涉及的包缓存条目，不能只靠 `runpy` 自己清理。
- 目标代码执行期间使用 `print` 会直接写到当前进程的 stdout，在需要把 `runpy` 执行结果包装成结构化输出的服务或构建脚本里，必须像本文示例那样用 `contextlib.redirect_stdout` 配合 `io.StringIO` 捕获，同时注意 `redirect_stdout` 不是线程安全的，多线程宿主里并发跑多个脚本会互相串输出。
- 不要依赖 `__spec__` 与 `__loader__` 在 `run_path` 下存在：普通 `.py` 文件经 `run_path` 执行时 `__spec__` 和 `__loader__` 均为 None，`importlib.reload` 之类的功能在这种命名空间里无法工作；如果插件需要标准包内导入语义，应优先用 `run_module` 并提供 `run_name` 或直接使用 `importlib` 导入。
- 当目标模块代码调用 `sys.exit()` 时抛出的是 `SystemExit` 而非普通 `Exception`；虽然 `runpy` 内部的 `try/finally` 仍会执行并恢复 `sys.argv[0]` 与 `sys.modules` 槽位，但你的宿主代码若只捕获 `Exception` 就会让 `SystemExit` 直接终止整个宿主进程，插件沙盒务必显式处理或隔离 `SystemExit`。

