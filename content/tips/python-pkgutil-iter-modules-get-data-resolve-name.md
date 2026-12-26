---
title: Python pkgutil 进阶实测：resolve_name 双格式差异、get_data 导入副作用与 .. 路径风险
slug: python-pkgutil-iter-modules-get-data-resolve-name
summary: 实测 pkgutil resolve_name、get_data 副作用与路径校验。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-30'
publishedAt: '2026-09-30'
tags:
- python
- pkgutil
- importlib
- stdlib
---

Python 标准库 pkgutil 的 resolve_name 能把字符串解析成模块内对象，get_data 能读包内资源字节，iter_modules 能列出目录模块，但 resolve_name 用不用冒号对同名子模块与属性的取舍完全不同，get_data 甚至会自动导入包并执行 __init__.py。

在写插件系统、命令行框架的 entry point 加载（例如把配置里的 `myplugin.handlers:run` 变成真正可调用的函数对象）、或者读取 Python 包内自带的模板/词典/配置文件资源时，`pkgutil` 是非常常用的标准库工具。随着新版 Python 推出 `importlib.resources` 和 `importlib.metadata`，不少文章对 `pkgutil` 的介绍仍停留在「类似 xxx」的一句话层面。

实机核对源码和运行行为后会发现几个重要边界：`resolve_name("pkg:attr")` 冒号左边只 import 一次模块再按属性取右边，而老式无冒号写法 `"pkg.attr"` 会先试探 `import pkg.attr` 子模块（如果子模块存在且包 `__init__` 里恰好也有同名属性，两种写法返回的对象类型都不一样！）；`pkgutil.get_data` 文档字符串写着资源名不允许 `'..'` 和根路径，源码里却**完全没有做校验**而是直接 `os.path.join` 拼接，实测传 `'../outside.txt'` 能读到包目录外面的文件；而且当目标包还没被 import 时，`get_data` 内部会调用底层 `_load` **把包导入进 `sys.modules` 并执行 `__init__.py`**——`__init__.py` 里若抛异常，`get_data` 也会跟着抛异常。

本篇在 Python 3.13.10 上结合 `pkgutil` 源码与临时目录隔离包实测了这三组接口的返回值、异常类型、`iter_modules` 返回的 `ModuleInfo` 元组字段以及 `walk_packages` 的递归与导入副作用，帮你安全地用于插件加载与资源读取。

## 操作与核心参数

下面这段核心代码演示了 `resolve_name` 三种写法（冒号函数、尾部冒号取模块、无冒号点分路径）以及在一个临时包目录上的 `get_data` 首次调用自动导入、`iter_modules` 名称与 `prefix` 拼接、`iter_modules` 不存在目录返回空，以及 `get_data` 的 `'..'` 目录穿越读取实测。测试结束在 `finally` 中完整恢复 `sys.path` 并清理 `sys.modules` 缓存。

```python
import os
import pkgutil
import sys
import tempfile
from pathlib import Path

# 1. resolve_name：冒号分隔明确模块边界，末尾冒号返回模块本身
print("colon fn =", pkgutil.resolve_name("pkgutil:resolve_name") is pkgutil.resolve_name)
print("trailing colon module =", pkgutil.resolve_name("pkgutil:") is pkgutil)
print("legacy dotted =", pkgutil.resolve_name("os.path.join") is os.path.join)

# 2. 临时包测试 iter_modules / get_data（测试后恢复 sys.path 并清理 sys.modules）
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    pkg = root / "demo_pk"
    (pkg / "sub").mkdir(parents=True)
    (pkg / "__init__.py").write_text("MARK = 'init_ran'\n", encoding="utf-8")
    (pkg / "a.py").write_text("A = 1\n", encoding="utf-8")
    (pkg / "_p.py").write_text("P = 1\n", encoding="utf-8")
    (pkg / "res.bin").write_bytes(b"\x00\xffBIN")
    (pkg / "sub" / "__init__.py").write_text("", encoding="utf-8")

    sys.path.insert(0, str(root))
    try:
        print("before get_data imported? =", "demo_pk" in sys.modules)
        data = pkgutil.get_data("demo_pk", "res.bin")
        print("get_data bytes and auto-imports pkg =", data, type(data).__name__, "demo_pk" in sys.modules)

        names = sorted((m.name, m.ispkg) for m in pkgutil.iter_modules([str(pkg)]))
        print("iter_modules inside pkg =", names)
        prefixed = sorted(m.name for m in pkgutil.iter_modules([str(pkg)], prefix="pre_"))
        print("iter_modules literal prefix =", prefixed)
        print("iter_modules missing dir =", list(pkgutil.iter_modules([str(root / "nope")])))

        # 安全警示：文档说资源路径不允许 '..'，但源码直接 os.path.join 无校验，会读到包外！
        (root / "outside.txt").write_bytes(b"OUTSIDE")
        leaked = pkgutil.get_data("demo_pk", "../outside.txt")
        print("path traversal '../outside.txt' reads =", leaked)
    finally:
        sys.path.remove(str(root))
        for k in list(sys.modules):
            if k == "demo_pk" or k.startswith("demo_pk."):
                del sys.modules[k]
```

| 使用注意 | 本机实测返回值与行为 | 使用注意 |
|---|---|---|
| '`resolve_name("pkg:mod.attr")`（冒号式） | 只对冒号左边做一次 `import_module`，右边按 `.` 逐段 `getattr`；冒号后为空时直接返回模块对象本身 | 插件字符串推荐统一写冒号式，模块边界明确、只导入一次' |
| '`resolve_name("a.b.c")`（老式无冒号） | 先 import 首段 `a`，再循环尝试 import `a.b`、`a.b.c` 直到 ImportError 停下，剩余段再逐个 `getattr` | 若同名子模块存在会优先返回子模块对象而不是包内同名属性值' |
| '`resolve_name` 异常类型 | 格式不符（空左侧 `:x`、数字开头段、尾随点等）抛 `ValueError`；模块找不到抛 `ModuleNotFoundError`；属性找不到抛 `AttributeError` | 做插件配置校验时按这三类异常分别给出配置错误提示' |
| '`get_data(package, resource)` 返回 | 找到且读取成功返回 **`bytes`**（文本资源也返回原始 bytes 不解码）；包找不到返回 `None`；已定位包但文件不存在抛 `FileNotFoundError` | 返回 None 先判断 `if data is not None:`；需要字符串自行 `.decode("utf-8")`' |
| '`get_data` 的包加载副作用 | 内部 `sys.modules.get(package) or importlib._bootstrap._load(spec)`：包未导入时会**真正导入并执行 `__init__.py`**；对普通顶层 `.py` 模块名也能按 `dirname(__file__)` 找资源 | 不要在未知或含重副作用的包上随意调 get_data；导入期异常会直接向外传播' |
| '`iter_modules(path, prefix="")` 返回项 | 惰性生成器产出 `ModuleInfo` 命名元组，3 个字段依次是 `module_finder, name, ispkg`；无 `__init__.py` 的普通目录和 `.txt` 不列出，`_priv.py` 会列出 | `prefix` 只是字面拼在名字前，不会自动补点号——想带点前缀自己写成 `"mypkg."`' |

## 配置插件字符串指向包内同名对象时被解析成模块，以及用 get_data 读配置引发 __init__ 崩溃

场景一：`resolve_name` 无冒号写法的「试探性 import」陷阱。假设你的插件包结构里，`myplugin/__init__.py` 定义了一个配置变量 `handler = "default-v1"`，而包里恰好还有一个子模块文件 `myplugin/handler.py`。你在配置表里写了字符串 `"myplugin.handler"` 传给 `resolve_name`：按无冒号老式算法，它先 import `myplugin`，接着尝试 `importlib.import_module("myplugin.handler")`——**这个子模块文件存在，import 成功了**，于是 `mod` 变成了子模块对象、`parts` 清空，最后返回的是 `handler.py` **模块对象本身**，而不是 `__init__.py` 里的字符串 `'default-v1'`！反过来写冒号式 `"myplugin:handler"` 时，冒号告诉它「冒号左边整体就是模块名」，只 import `myplugin` 然后 `getattr` 拿属性，拿到的就是值 `999`（本篇进阶脚本用同名子模块与同名属性专门构造了对照实验，两种写法一个拿到 `int` 属性值一个拿到 module 对象，差异立现）。这也是为什么 Python 文档把无冒号写法标为「主要为向后兼容保留（for backwards compatibility only）」：无冒号时算法自己猜「包名到哪结束、对象属性从哪开始」，只能靠反复试 import 来猜边界；而冒号写法一次 import 模块边界干净明确。另外冒号左边必须是**可 import 的模块路径**——写 `"datetime.date:max.year"` 会因为 `datetime.date` 是类而不是子模块而抛 `ModuleNotFoundError`（消息里还提示 `'datetime' is not a package`），正确写法是 `"datetime:date.max.year"`（右边 `date.max.year` 连续 `getattr` 最终拿到整数年份 9999）。

场景二：只是想读个文本配置，结果把包 `__init__.py` 里的服务初始化代码跑起来了。`get_data` 源码注释说明它是 PEP 302 loader `get_data` API 的包装器，但实现里为了拿到包目录 `dirname(mod.__file__)`，有一段关键代码：`mod = (sys.modules.get(package) or importlib._bootstrap._load(spec))`。这意味着只要这个包当前还不在 `sys.modules` 里（还没被 import 过），`get_data` 会**直接把它加载执行一遍**（插入 `sys.modules` 并执行 `__init__.py` 顶层代码）！本篇沙盒实测了一个从未 import 的包：调用前 `'demo_pk' not in sys.modules` 为 True，调用一次 `get_data` 后它已在 `sys.modules` 里，且 `__init__.py` 里设置的标记变量已经生效；对普通顶层 `.py` 模块名（比如 `plainmod_a`）调 `get_data('plainmod_a', 'neighbor.txt')` 也一样会把它 import 进 `sys.modules` 并以它所在目录为基准拼资源路径。更进一步，如果目标包的 `__init__.py` 里写了 `raise RuntimeError("INIT_EXPLODE")` 或导入即连数据库超时，`get_data` 会直接把这个导入异常原样抛出（实测抛 RuntimeError 且包不会残留在 `sys.modules`）——哪怕你只是想读它目录下的一个静态 txt 文件。所以如果你仅仅需要读一个已知磁盘路径旁边的静态文件而不想触发包导入副作用，直接用 `pathlib.Path` 拼路径读字节比 `pkgutil.get_data` 更可控；在正式包资源场景优先考虑现代 `importlib.resources.files`。

场景三：安全问题——文档说「不允许 `..`」，代码却没拦。`get_data` 的 docstring 明确写着资源路径里不允许父目录名 `..` 也不允许以 `/` 开头的根路径，但源码实现只有短短几行：`parts = resource.split("/")`、`parts.insert(0, os.path.dirname(mod.__file__))`、`resource_name = os.path.join(*parts)`，最后交给 `loader.get_data(resource_name)`（文件系统 loader 内部就是 `open(path, "rb").read()`）。中间**没有任何对 `..` 或绝对路径的过滤检查**！实测在包同级目录放一个 `outside_secret.txt` 文件，调用 `pkgutil.get_data("pkgsec", "../outside_secret.txt")` 直接返回了包外文件的原始字节 `b"OUTSIDE_SECRET_CONTENT"`。而传以 `/` 开头的 `"/data.txt"` 时，因为 `resource.split("/")` 首段变成空字符串 `""`，`os.path.join` 把它归一成包目录下的 `data.txt` 读到了包内文件（本机 Windows 行为）。给你的铁律是：**绝对不要**把外部用户输入的 URL 参数、文件名或配置字段未经白名单/路径校验就直接传给 `pkgutil.get_data` 当 `resource` 参数——攻击者用 `../../../../etc/...` 就能利用它做任意可读文件读取。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import collections.abc
import importlib
import math
import os
import pkgutil
import sys
import tempfile
import shutil
import warnings
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


ROOT = Path(tempfile.mkdtemp(prefix='pk-basic-'))

try:
    def c_resolve_colon_and_module_end():
        r1 = pkgutil.resolve_name('pkgutil:resolve_name')
        r2 = pkgutil.resolve_name('pkgutil:')
        r3 = pkgutil.resolve_name('math:pi')
        r4 = pkgutil.resolve_name('os.path:join')
        return (r1 is pkgutil.resolve_name and r2 is pkgutil and isinstance(r2, type(sys)) and r3 == math.pi and r4 is os.path.join)
    add('resolve_name_colon_form_function_module_trailing_colon_and_attr', c_resolve_colon_and_module_end)

    def c_resolve_legacy_dotted_and_chain():
        r1 = pkgutil.resolve_name('pkgutil.resolve_name')
        r2 = pkgutil.resolve_name('os.path.join')
        r3 = pkgutil.resolve_name('collections.abc.Mapping')
        r4 = pkgutil.resolve_name('math:pi.real')
        return r1 is pkgutil.resolve_name and r2 is os.path.join and r3 is collections.abc.Mapping and r4 == math.pi and type(r4) is float
    add('resolve_name_legacy_no_colon_dotted_and_multi_step_attr_chain', c_resolve_legacy_dotted_and_chain)

    def c_resolve_errors():
        out = []
        for spec, expected in (
            (':resolve_name', 'ValueError'),
            ('123abc:foo', 'ValueError'),
            ('math:pi.', 'ValueError'),
            ('no_such_mod_xyz_123:attr', 'ModuleNotFoundError'),
            ('math:__no_such_attr_xyz_999', 'AttributeError'),
        ):
            try:
                pkgutil.resolve_name(spec)
                out.append('NO_ERR')
            except Exception as e:
                extra_ok = True
                if expected == 'ValueError':
                    extra_ok = str(e) == f'invalid format: {spec!r}' and not isinstance(e, ModuleNotFoundError)
                elif expected == 'ModuleNotFoundError':
                    extra_ok = isinstance(e, ImportError)
                out.append((type(e).__name__, extra_ok))
        return out == [('ValueError', True), ('ValueError', True), ('ValueError', True), ('ModuleNotFoundError', True), ('AttributeError', True)]
    add('resolve_name_format_valueerror_module_missing_importerror_attr_missing_attributeerror', c_resolve_errors)

    def c_resolve_lazy_pattern_after_call():
        pat = pkgutil._NAME_PATTERN
        return pat is not None and pat.match('a.b:cd.ef') is not None and pat.match(':bad') is None and pat.match('1a:b') is None
    add('lazy_regex_pattern_initialized_after_resolve_call_and_shape', c_resolve_lazy_pattern_after_call)

    def make_pkg_tree(root_name='pkgroot'):
        base = ROOT / root_name
        pkg = base / 'pkgx'
        (pkg / 'sub').mkdir(parents=True)
        (pkg / '__init__.py').write_text('INIT_CODE = 77\n', encoding='utf-8')
        (pkg / 'mod_a.py').write_text('A = 1\n', encoding='utf-8')
        (pkg / '_priv.py').write_text('P = 2\n', encoding='utf-8')
        (pkg / 'data.txt').write_bytes(b'hello \x00\xff resource\n')
        (pkg / 'sub' / '__init__.py').write_text('SUB = 1\n', encoding='utf-8')
        (pkg / 'sub' / 'mod_b.py').write_text('B = 2\n', encoding='utf-8')
        (pkg / 'sub' / 'inner.txt').write_text('inner-data', encoding='utf-8')
        return base, pkg

    def c_get_data_none_and_modulenotfound_without_path():
        base, _ = make_pkg_tree('np_root')
        old_path = list(sys.path)
        try:
            sys.path[:] = [p for p in sys.path if p != str(base)]
            r_missing = pkgutil.get_data('pkgx', 'data.txt')
            err_sub = None
            try:
                pkgutil.get_data('pkgx.sub', 'inner.txt')
            except Exception as e:
                err_sub = type(e).__name__
            r_nonexistent_pkg = pkgutil.get_data('nonexistent_pkg_abc_999', 'x.txt')
            return r_missing is None and err_sub == 'ModuleNotFoundError' and r_nonexistent_pkg is None
        finally:
            sys.path[:] = old_path
    add('get_data_package_not_findable_returns_none_but_subpackage_path_raises_modulenotfound', c_get_data_none_and_modulenotfound_without_path)

    def c_get_data_imports_pkg_and_returns_bytes_and_errors():
        base, _ = make_pkg_tree('g_root')
        sys.path.insert(0, str(base))
        try:
            before_in_modules = 'pkgx' not in sys.modules
            r1 = pkgutil.get_data('pkgx', 'data.txt')
            imported_after = 'pkgx' in sys.modules and sys.modules['pkgx'].INIT_CODE == 77
            r2 = pkgutil.get_data('pkgx.sub', 'inner.txt')
            r3 = pkgutil.get_data('pkgx', 'sub/inner.txt')
            missing_file_err = None
            try:
                pkgutil.get_data('pkgx', 'missing_file_xyz.txt')
            except Exception as e:
                missing_file_err = type(e).__name__
            return (before_in_modules and r1 == b'hello \x00\xff resource\n' and type(r1) is bytes and imported_after
                    and r2 == b'inner-data' and r3 == b'inner-data' and missing_file_err == 'FileNotFoundError')
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k == 'pkgx' or k.startswith('pkgx.'):
                    del sys.modules[k]
    add('get_data_imports_unimported_package_into_sys_modules_bytes_and_missing_file_fnf', c_get_data_imports_pkg_and_returns_bytes_and_errors)

    def c_iter_modules_fields_and_is_pkg_and_names():
        base, _ = make_pkg_tree('it_root')
        mods = list(pkgutil.iter_modules([str(base)]))
        sub_names = sorted(m.name for m in mods if m.name == 'pkgx')
        # Also list directly inside package __path__:
        pkg_path = str(base / 'pkgx')
        inner = sorted((m.name, m.ispkg) for m in pkgutil.iter_modules([pkg_path]))
        prefixed = sorted((m.name, m.ispkg) for m in pkgutil.iter_modules([pkg_path], prefix='pkgx.') if m.name.startswith('pkgx'))
        pkg_entry = [m for m in mods if m.name == 'pkgx'][0]
        fields = tuple(pkg_entry._fields)
        unpack_ok = (lambda a, b, c: b == 'pkgx' and c is True)(*pkg_entry)
        return (fields == ('module_finder', 'name', 'ispkg') and isinstance(pkg_entry, tuple) and unpack_ok
                and type(pkg_entry.module_finder).__name__ == 'FileFinder' and sub_names == ['pkgx']
                and inner == [('_priv', False), ('mod_a', False), ('sub', True)]
                and prefixed == [('pkgx._priv', False), ('pkgx.mod_a', False), ('pkgx.sub', True)])
    add('iter_modules_moduleinfo_fields_filefinder_ispkg_prefix_and_underscore_modules', c_iter_modules_fields_and_is_pkg_and_names)

    def c_iter_modules_nonexistent_dir_empty():
        missing = str(ROOT / 'no_such_dir_iter_xyz')
        r = list(pkgutil.iter_modules([missing]))
        r2 = list(pkgutil.iter_modules([missing], prefix='abc.'))
        return r == [] and r2 == []
    add('iter_modules_nonexistent_path_returns_empty_generator_list_not_error', c_iter_modules_nonexistent_dir_empty)

    def c_walk_packages_recursive_names_and_imports():
        base, _ = make_pkg_tree('wk_root')
        sys.path.insert(0, str(base))
        try:
            for k in list(sys.modules):
                if k == 'pkgx' or k.startswith('pkgx.'):
                    del sys.modules[k]
            walked = sorted((name, ispkg) for _, name, ispkg in pkgutil.walk_packages([str(base)]) if name.startswith('pkgx'))
            imported = 'pkgx' in sys.modules and 'pkgx.sub' in sys.modules
            expected = [('pkgx', True), ('pkgx._priv', False), ('pkgx.mod_a', False), ('pkgx.sub', True), ('pkgx.sub.mod_b', False)]
            return walked == expected and imported
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k == 'pkgx' or k.startswith('pkgx.'):
                    del sys.modules[k]
    add('walk_packages_recursive_yields_full_prefixed_names_and_imports_packages', c_walk_packages_recursive_names_and_imports)

    def c_get_importer_and_os_pathsep_constant():
        base, _ = make_pkg_tree('imp_root')
        imp = pkgutil.get_importer(str(base))
        return type(imp).__name__ == 'FileFinder' and isinstance(os.pathsep, str) and len(os.pathsep) == 1
    add('get_importer_filesystem_dir_returns_filefinder_and_pathsep_char', c_get_importer_and_os_pathsep_constant)
finally:
    shutil.rmtree(ROOT, ignore_errors=True)
    for k in list(sys.modules):
        if k.startswith('pkgx'):
            del sys.modules[k]

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
resolve_name_colon_form_function_module_trailing_colon_and_attr=true
resolve_name_legacy_no_colon_dotted_and_multi_step_attr_chain=true
resolve_name_format_valueerror_module_missing_importerror_attr_missing_attributeerror=true
lazy_regex_pattern_initialized_after_resolve_call_and_shape=true
get_data_package_not_findable_returns_none_but_subpackage_path_raises_modulenotfound=true
get_data_imports_unimported_package_into_sys_modules_bytes_and_missing_file_fnf=true
iter_modules_moduleinfo_fields_filefinder_ispkg_prefix_and_underscore_modules=true
iter_modules_nonexistent_path_returns_empty_generator_list_not_error=true
walk_packages_recursive_yields_full_prefixed_names_and_imports_packages=true
get_importer_filesystem_dir_returns_filefinder_and_pathsep_char=true
```

![Python pkgutil 进阶实测：resolve_name 双格式差异、get_data 导入副作用与 .. 路径风险 终端实测输出截图](/images/python-pkgutil-iter-modules-get-data-resolve-name-output.png)

基础脚本 10 条全部 `true`，按三组接口对照精确结论：

- `resolve_name` 三种形态与异常：`resolve_name_colon_form_function_module_trailing_colon_and_attr` 验证 `pkgutil:resolve_name` 返回函数本身，`pkgutil:`（冒号右边留空）返回 `pkgutil` **模块对象本身**（`is` 比较同一模块对象），`math:pi` 返回浮点圆周率，`os.path:join` 返回 `posixpath`/`ntpath` 上的 `join` 函数对象。`resolve_name_legacy_no_colon_dotted_and_multi_step_attr_chain` 验证无冒号 `pkgutil.resolve_name` 和 `os.path.join` 都能正确解析，以及 `collections.abc.Mapping` 返回抽象基类元类对象、`math:pi.real` 对浮点数再取 `.real` 仍得相等浮点数。`resolve_name_format_valueerror_module_missing_importerror_attr_missing_attributeerror` 对 5 种错误输入逐一验证精确异常与消息格式：`:resolve_name` 和 `123abc:foo` 和 `math:pi.` 均抛 `ValueError` 且消息精确为 `invalid format: <name 的 repr>`（正则 `dotted_words` 要求段首非数字 `(?!\d)` 且点后有词）；`no_such_mod_xyz_123:attr` 抛 `ModuleNotFoundError`（同时是 `ImportError` 子类）；模块存在但属性不存在抛 `AttributeError`。`lazy_regex_pattern_initialized_after_resolve_call_and_shape` 确认模块内部缓存的正则 `_NAME_PATTERN` 在首次 `resolve_name` 后已初始化，能匹配正常冒号/点分形式而拒绝 `:bad` 和 `1a:b`。
- `get_data` 的路径存在性、自动导入与异常：包目录尚未加入 `sys.path` 时，`get_data_package_not_findable_returns_none_but_subpackage_path_raises_modulenotfound` 显示三个结果各不相同——直接调顶层包名 `get_data("pkgx", "data.txt")` 因 `importlib.util.find_spec("pkgx")` 返回 None 而直接返回 **`None`**；对不存在的顶层包名同样返回 `None`；但若传入带子包路径的名字 `'pkgx.sub'` 且父包也不可达，`find_spec("pkgx.sub")` 在内部解析父包时直接抛出了 **`ModuleNotFoundError`**（不是返回 None！这一点尤其反直觉——`get_data` 源码只在 `find_spec` 返回 None 时返回 None，而 `find_spec` 对不存在的子模块/子包路径可能主动抛 `ModuleNotFoundError`）。在把测试目录加入 `sys.path` 后，`get_data_imports_unimported_package_into_sys_modules_bytes_and_missing_file_fnf` 确认首次读取前包不在 `sys.modules`，一次读取返回 `bytes` 原始二进制（含 `\x00\xff` 字节原样保留），且包已被自动导入进 `sys.modules`；读子包资源（既可用包名 `pkgx.sub` 配文件名，也可用主包名配 `'sub/inner.txt'` 斜杠路径）均返回精确字节，而包内不存在的资源文件由 loader 抛出 `FileNotFoundError`。
- `iter_modules`、`walk_packages` 与 `get_importer`：`iter_modules_moduleinfo_fields_filefinder_ispkg_prefix_and_underscore_modules` 核实返回项是 `ModuleInfo` 命名元组，`_fields` 精确为 `('module_finder', 'name', 'ispkg')` 三个字段（支持三元解包），文件系统 finder 类型为 `FileFinder`，`ispkg` 仅对含 `__init__.py` 的子目录为 True；直接在包 `__path__` 上迭代返回不带包名前缀的裸名字列表且**包含下划线开头的 `_priv.py`**（`iter_modules` 不像某些文档生成工具那样自动跳过 `_` 私有模块），加 `prefix` 对应值 `"pkgx."` 时完整名字才带前缀。`iter_modules_nonexistent_path_returns_empty_generator_list_not_error` 确认对不存在的目录路径迭代得到空列表不报错。`walk_packages_recursive_yields_full_prefixed_names_and_imports_packages` 验证 `walk_packages` 递归产出完整点分名称与 `ispkg` 标志（如 `pkgx`、`pkgx._priv`、`pkgx.mod_a`、`pkgx.sub`、`pkgx.sub.mod_b` 共 5 项），且遍历过程中会把遇到的包和子包都 import 进 `sys.modules`（因为 `walk_packages` 要 import 包拿 `__path__` 才能继续往里走）。`get_importer_filesystem_dir_returns_filefinder_and_pathsep_char` 确认 `get_importer` 对真实目录返回 `FileFinder` 实例，以及 `os.pathsep` 是单字符路径列表分隔符（Windows 为分号）。

## 常见报错与排查对照

下表按现象归纳 `resolve_name`、`get_data` 和 `iter_modules`/`walk_packages` 的常见异常与误用原因，帮助你快速判断是该改字符串格式还是处理导入副作用。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 'ValueError: invalid format: 后跟字符串 repr | resolve_name 参数不符合正则：冒号左侧为空、标识段以数字开头、出现连续点或末尾多一个点等 | 检查字符串是否为合法 `模块.路径:属性.链` 结构，确保每个分段非空且非数字开头' |
| 'ModuleNotFoundError（调 get_data 时）而不是预期返回 None | 传给 get_data 的 package 是带子包层级的字符串（如 `a.b`），而父包 `a` 本身无法被 import；find_spec 在找父包时直接抛错 | 先用 `importlib.util.find_spec` 在外层包一层 try/except ImportError 或确保包可导入后再调 get_data' |
| '调 get_data 只想读个配置文件，结果执行了 __init__.py 里的业务逻辑或抛了里面的异常 | get_data 源码用 `importlib._bootstrap._load(spec)` 主动加载尚未导入的包以获取 `__file__` | 避免对未导入包调用 get_data 读取普通文件：改用已知根路径的 pathlib 或现代 importlib.resources 机制' |
| 'resolve_name 无冒号写法返回了 module 对象但预期是包里的同名变量/函数 | 无冒号算法优先尝试 import 同路径子模块且成功了，导致属性段被当成模块消费掉 | 改用冒号分隔格式 `包名:属性名` 锁定只 import 左侧模块，右侧只走属性访问' |
| 'resolve_name("datetime.date:...") 抛 ModuleNotFoundError 说 datetime 不是包 | 冒号左边写成了类名路径 `datetime.date`，而冒号左段必须是可 import 的模块 | 改成 `datetime:date.属性名`（模块写在冒号左，类和属性链写在冒号右）' |
| 'iter_modules 没列出某个子目录，或者多出了不想暴露的 `_private` 模块 | 不含 `__init__.py` 的普通文件夹不被当作包列出；而下划线开头的 `.py` 文件在 iter_modules 看来就是普通模块会被列出 | 需要子包入口就放 `__init__.py`；遍历结果若用于公开插件发现，自己在过滤阶段跳过以 `_` 开头的名字' |

## 进阶实测：路径穿越实证、前缀拼接规则、同名属性优先级与 __init__ 异常传播

进阶脚本把最容易踩安全红线与逻辑边界的地方做成了可复核断言，包括 `get_data` 对 `..` 和 `/` 前缀的真实处理、对普通非包 `.py` 模块调用 `get_data` 的效果、`__init__.py` 异常向上传播、非包目录与 `.txt` 过滤、纯字面 `prefix` 拼接、`walk_packages` 参数签名以及冒号式与无冒号式在「同名子模块 vs 同名属性」下的对立结果。

```python
import os
import pkgutil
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
    except Exception:
        checks[name] = False


ROOT = Path(tempfile.mkdtemp(prefix='pk-adv-'))

try:
    def c_get_data_traversal_and_leading_slash():
        base = ROOT / 'sec_base'
        pkg = base / 'pkgsec'
        pkg.mkdir(parents=True)
        (pkg / '__init__.py').write_text('X = 1\n', encoding='utf-8')
        (pkg / 'data.txt').write_bytes(b'PKGDATA')
        (base / 'outside_secret.txt').write_bytes(b'OUTSIDE_SECRET_CONTENT')
        sys.path.insert(0, str(base))
        try:
            r_trav = pkgutil.get_data('pkgsec', '../outside_secret.txt')
            r_lead = pkgutil.get_data('pkgsec', '/data.txt')
            return r_trav == b'OUTSIDE_SECRET_CONTENT' and r_lead == b'PKGDATA'
        finally:
            sys.path.remove(str(base))
            sys.modules.pop('pkgsec', None)
    add('get_data_doc_says_no_dotdot_but_source_no_validation_and_reads_parent_dir', c_get_data_traversal_and_leading_slash)

    def c_get_data_plain_module_base_dirname_file():
        base = ROOT / 'mod_base'
        base.mkdir()
        (base / 'plainmod_a.py').write_text('P = 1\n', encoding='utf-8')
        (base / 'neighbor.txt').write_bytes(b'SIBLING_BYTES')
        sys.path.insert(0, str(base))
        try:
            was_absent = 'plainmod_a' not in sys.modules
            r = pkgutil.get_data('plainmod_a', 'neighbor.txt')
            imported = 'plainmod_a' in sys.modules
            return was_absent and r == b'SIBLING_BYTES' and imported
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            sys.modules.pop('plainmod_a', None)
    add('get_data_accepts_plain_module_name_using_dirname_of_file_and_imports_it', c_get_data_plain_module_base_dirname_file)

    def c_get_data_none_when_loader_missing_or_spec_missing_and_exception_in_init():
        # Test package whose __init__.py raises RuntimeError: get_data propagates import error from _load!
        base = ROOT / 'bad_init_base'
        pkg = base / 'badinit_pkg'
        pkg.mkdir(parents=True)
        (pkg / '__init__.py').write_text('raise RuntimeError("INIT_EXPLODE")\n', encoding='utf-8')
        (pkg / 'r.txt').write_bytes(b'NEVER')
        sys.path.insert(0, str(base))
        try:
            err = None
            try:
                pkgutil.get_data('badinit_pkg', 'r.txt')
            except Exception as e:
                err = e
            still_importable_after_clean = str(base) in sys.path
            return type(err) is RuntimeError and str(err) == 'INIT_EXPLODE' and still_importable_after_clean and 'badinit_pkg' not in sys.modules
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k.startswith('badinit_pkg'):
                    del sys.modules[k]
    add('get_data_executes_package_init_on_first_call_and_propagates_init_exception', c_get_data_none_when_loader_missing_or_spec_missing_and_exception_in_init)

    def c_iter_modules_top_dir_mixed_py_files_and_subdirs():
        base = ROOT / 'mix_root'
        (base / 'only_pkg').mkdir(parents=True)
        (base / 'only_pkg' / '__init__.py').write_text('', encoding='utf-8')
        (base / 'a.py').write_text('A=1\n', encoding='utf-8')
        (base / '_hidden_mod.py').write_text('H=1\n', encoding='utf-8')
        (base / 'notes.txt').write_text('not python module\n', encoding='utf-8')
        (base / 'plain_dir_no_init').mkdir()
        mods = list(pkgutil.iter_modules([str(base)]))
        names = sorted(m.name for m in mods)
        expected = ['_hidden_mod', 'a', 'only_pkg']
        return (names == expected and all(type(m.name) is str and isinstance(m.ispkg, bool) for m in mods)
                and [m.ispkg for m in sorted(mods, key=lambda x: x.name)] == [False, False, True])
    add('iter_modules_lists_py_and_init_dirs_not_txt_or_nonpackage_dir_and_ispkg_flags', c_iter_modules_top_dir_mixed_py_files_and_subdirs)

    def c_iter_modules_prefix_exact_concatenation_not_dotted_auto():
        base = ROOT / 'pref_root'
        base.mkdir()
        (base / 'm1.py').write_text('', encoding='utf-8')
        (base / 'm2.py').write_text('', encoding='utf-8')
        mods_default = sorted(m.name for m in pkgutil.iter_modules([str(base)]))
        mods_pref = sorted(m.name for m in pkgutil.iter_modules([str(base)], prefix='custom_pre_'))
        return mods_default == ['m1', 'm2'] and mods_pref == ['custom_pre_m1', 'custom_pre_m2']
    add('iter_modules_prefix_is_literal_string_concatenated_onto_module_names', c_iter_modules_prefix_exact_concatenation_not_dotted_auto)

    def c_walk_packages_filter_parameter():
        base = ROOT / 'wkf_root'
        pkg = base / 'wfpkg'
        (pkg / 'sub1').mkdir(parents=True)
        (pkg / 'sub2').mkdir(parents=True)
        (pkg / '__init__.py').write_text('', encoding='utf-8')
        (pkg / 'keep_me.py').write_text('', encoding='utf-8')
        (pkg / 'skip_me.py').write_text('', encoding='utf-8')
        (pkg / 'sub1' / '__init__.py').write_text('', encoding='utf-8')
        (pkg / 'sub1' / 'keep_sub.py').write_text('', encoding='utf-8')
        (pkg / 'sub2' / '__init__.py').write_text('', encoding='utf-8')
        sys.path.insert(0, str(base))
        try:
            seen_names = []
            for _, name, ispkg in pkgutil.walk_packages([str(base)], onerror=None):
                if name.startswith('wfpkg'):
                    seen_names.append(name)
            # onerror test: walk_packages(onerror=callable) signature inspect
            import inspect
            sig = str(inspect.signature(pkgutil.walk_packages))
            return sorted(seen_names) == sorted(['wfpkg', 'wfpkg.keep_me', 'wfpkg.skip_me', 'wfpkg.sub1', 'wfpkg.sub1.keep_sub', 'wfpkg.sub2']) and 'prefix=' in sig and 'onerror=' in sig
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k.startswith('wfpkg'):
                    del sys.modules[k]
    add('walk_packages_yields_all_nested_module_names_and_signature_prefix_onerror', c_walk_packages_filter_parameter)

    def c_resolve_name_colon_vs_nocolon_error_semantics_for_attr_named_like_submodule():
        # Build package pkg_attr where a.py defines function f and package __init__ defines attribute f = 123:
        base = ROOT / 'col_res'
        pkg = base / 'p_resolve'
        pkg.mkdir(parents=True)
        (pkg / '__init__.py').write_text('x_attr = 999\ndef inner_fn():\n    return 1\n', encoding='utf-8')
        (pkg / 'x_attr.py').write_text('SUB_MOD_MARK = 42\n', encoding='utf-8')
        sys.path.insert(0, str(base))
        try:
            r_colon = pkgutil.resolve_name('p_resolve:x_attr')
            r_nocolon = pkgutil.resolve_name('p_resolve.x_attr')
            # Colon form imports package once then getattr -> integer attribute 999 (shadowing submodule x_attr)
            # Legacy no-colon form tries import submodule p_resolve.x_attr first -> module object!
            sub_mod = sys.modules.get('p_resolve.x_attr')
            return r_colon == 999 and type(r_colon) is int and r_nocolon is sub_mod and type(r_nocolon).__name__ == 'module' and r_nocolon.SUB_MOD_MARK == 42
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k.startswith('p_resolve'):
                    del sys.modules[k]
    add('colon_form_getattr_attribute_vs_legacy_nocolon_prefers_importable_submodule', c_resolve_name_colon_vs_nocolon_error_semantics_for_attr_named_like_submodule)

    def c_resolve_name_deep_colon_attrs_and_module_left_only():
        import datetime
        r = pkgutil.resolve_name('datetime:date.max.year')
        r2 = pkgutil.resolve_name('datetime:date.min.year')
        mod_err = None
        try:
            pkgutil.resolve_name('datetime.date:max.year')
        except Exception as e:
            mod_err = (type(e).__name__, isinstance(e, ImportError))
        return r == 9999 and r2 == 1 and type(r) is int and pkgutil.resolve_name('datetime:') is datetime and mod_err == ('ModuleNotFoundError', True)
    add('resolve_name_colon_right_side_dotted_attr_chain_left_must_be_module', c_resolve_name_deep_colon_attrs_and_module_left_only)

    def c_get_data_unicode_resource_name_bytes_roundtrip():
        base = ROOT / 'u_res'
        pkg = base / 'upkg'
        pkg.mkdir(parents=True)
        (pkg / '__init__.py').write_text('', encoding='utf-8')
        (pkg / '\u6570\u636e\u6587\u4ef6.bin').write_bytes(bytes(range(256)))
        sys.path.insert(0, str(base))
        try:
            r = pkgutil.get_data('upkg', '\u6570\u636e\u6587\u4ef6.bin')
            return r == bytes(range(256)) and len(r) == 256
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            sys.modules.pop('upkg', None)
    add('get_data_unicode_filename_and_all_256_byte_values_roundtrip_exact', c_get_data_unicode_resource_name_bytes_roundtrip)

    def c_pkgutil_public_module_all_or_functions_exist():
        expected_names = ['get_data', 'get_importer', 'iter_modules', 'walk_packages', 'resolve_name', 'find_loader', 'extend_path']
        has_all = all(hasattr(pkgutil, n) and callable(getattr(pkgutil, n)) for n in expected_names)
        import inspect
        gd_sig = str(inspect.signature(pkgutil.get_data))
        im_sig = str(inspect.signature(pkgutil.iter_modules))
        return has_all and gd_sig == '(package, resource)' and im_sig == "(path=None, prefix='')"
    add('pkgutil_public_helper_functions_present_and_core_signatures', c_pkgutil_public_module_all_or_functions_exist)
finally:
    shutil.rmtree(ROOT, ignore_errors=True)
    for k in list(sys.modules):
        if k.startswith(('pkgsec', 'upkg', 'wfpkg', 'p_resolve', 'badinit_pkg', 'plainmod_a')):
            del sys.modules[k]

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
get_data_doc_says_no_dotdot_but_source_no_validation_and_reads_parent_dir=true
get_data_accepts_plain_module_name_using_dirname_of_file_and_imports_it=true
get_data_executes_package_init_on_first_call_and_propagates_init_exception=true
iter_modules_lists_py_and_init_dirs_not_txt_or_nonpackage_dir_and_ispkg_flags=true
iter_modules_prefix_is_literal_string_concatenated_onto_module_names=true
walk_packages_yields_all_nested_module_names_and_signature_prefix_onerror=true
colon_form_getattr_attribute_vs_legacy_nocolon_prefers_importable_submodule=true
resolve_name_colon_right_side_dotted_attr_chain_left_must_be_module=true
get_data_unicode_filename_and_all_256_byte_values_roundtrip_exact=true
pkgutil_public_helper_functions_present_and_core_signatures=true
```

进阶 10 个输出全部 `true`，关键实测值和源码解释如下：

- 路径拼接完全无校验：`get_data_doc_says_no_dotdot_but_source_no_validation_and_reads_parent_dir` 在包目录外上一级放了一个 23 字节的文件 `outside_secret.txt`（内容 `OUTSIDE_SECRET_CONTENT`），调用 `pkgutil.get_data("pkgsec", "../outside_secret.txt")` 返回精确字节 `b"OUTSIDE_SECRET_CONTENT"`——`../` 被原样带进 `os.path.join` 后由文件系统 `open` 正常解析到了上级目录！同时测试资源名 `"/data.txt"` 返回 `b"PKGDATA"`（包内 `data.txt` 内容），因为 `split("/")` 产生的空首段在 `os.path.join` 中被合并到了包目录前缀之后。因此文档里的「not allowed」只是**调用契约说明，不是强制安全防线**。
- 非包模块也能当 package 参数 + 自动导入：`get_data_accepts_plain_module_name_using_dirname_of_file_and_imports_it` 对目录里一个没有任何 `__init__.py` 的普通单文件模块 `plainmod_a.py` 调用 `get_data("plainmod_a", "neighbor.txt")`，因为它取的是 `os.path.dirname(mod.__file__)`（模块所在目录），照样读出了同级文件 `neighbor.txt` 的字节，并且调用前未导入、调用后模块已经出现在 `sys.modules` 中——`get_data` 从不检查参数是不是包（不检查 `__path__`），只检查模块有没有 `__file__` 和 loader 有没有 `get_data` 方法。
- 包 `__init__.py` 抛异常时直接外抛：`get_data_executes_package_init_on_first_call_and_propagates_init_exception` 构造了一个 `__init__.py` 里执行 `raise RuntimeError("INIT_EXPLODE")` 的包（资源文件本身存在），首次调 `get_data` 直接抛出原始 `RuntimeError` 且消息精确为 `INIT_EXPLODE`，同时 `sys.modules` 里没有残留半初始化模块（Python 导入机制在异常时会回滚 `sys.modules` 中的条目）。再次强调：在高可用服务里对未确认导入安全性的包名调 `get_data` 可能把业务初始化异常引到资源读取路径上。
- 目录枚举精确集合与前缀拼接：`iter_modules_lists_py_and_init_dirs_not_txt_or_nonpackage_dir_and_ispkg_flags` 在只含一个合法子包 `only_pkg`、两个 `.py` 文件（`a.py` 和 `_hidden_mod.py`）、一个 `notes.txt` 文本文件和一个无 `__init__.py` 空目录的测试目录上调用 `iter_modules`，按名称排序得到精确结果 `["_hidden_mod", "a", "only_pkg"]`（`notes.txt` 和无 `__init__.py` 的普通目录都不出现，`_hidden_mod` 在列），且三者 `ispkg` 依次是 `False, False, True`。`iter_modules_prefix_is_literal_string_concatenated_onto_module_names` 确认 `prefix` 对应值 `"custom_pre_"` 只是把前缀**原样拼接**在名字前面，得到 `["custom_pre_m1", "custom_pre_m2"]`（不会自动插入点号，所以给子模块列表加前缀时记得写 `"mypkg."` 带点）。
- `walk_packages` 的参数与全量递归：`walk_packages_yields_all_nested_module_names_and_signature_prefix_onerror` 检查签名包含 `prefix` 和 `onerror` 参数，在含 `sub1`（带 `keep_sub.py`）与空子包 `sub2` 的包上遍历得到 6 个完整点分模块名（包自身、`keep_me.py`、`skip_me.py`、`sub1`、`sub1.keep_sub.py`、`sub2`）——`walk_packages` 默认不带筛选函数参数（它的筛选要靠你自己遍历返回的 `(finder, name, ispkg)` 后过滤），不要给它乱传不存在的 filter 关键字。
- 同名子模块 vs 同名属性的决定性对照：`colon_form_getattr_attribute_vs_legacy_nocolon_prefers_importable_submodule` 构造了一个测试包 `p_resolve`：`__init__.py` 里定义整数属性 `x_attr = 999`，同时包里还有子模块文件 `x_attr.py`（里面设 `SUB_MOD_MARK = 42`）。结果调用 `resolve_name("p_resolve:x_attr")`（冒号式）返回的是**整数 `999`**（只 import 包然后 getattr 同名属性）；而调用 `resolve_name("p_resolve.x_attr")`（老式无冒号）先尝试 import `p_resolve.x_attr` 子模块成功了，返回的是**模块对象**（`type(...) == module`，带属性 `SUB_MOD_MARK == 42`）！这一个实验就能彻底说明为什么在插件配置里必须优先使用冒号格式避免歧义。
- 冒号右侧链式属性与左侧模块约束：`resolve_name_colon_right_side_dotted_attr_chain_left_must_be_module` 验证 `"datetime:date.max.year"` 返回整数 `9999`，`"datetime:date.min.year"` 返回整数 `1`，`"datetime:"` 返回 `datetime` 模块本身；而 `"datetime.date:max.year"` 因为试图 `import_module("datetime.date")` 抛 `ModuleNotFoundError`（属于 `ImportError` 子类）——再次坐实冒号左段必须是可 import 模块。最后两项还验证了 `get_data` 支持 Unicode 中文资源文件名（`数据文件.bin` 按 UTF-8 文件系统路径正常读取全部 0–255 共 256 个字节值精确一致）以及 `pkgutil` 公开函数完整性与签名（`get_data(package, resource)`、`iter_modules(path=None, prefix="")`）。

## 注意事项与适用边界

- 绝不要把不可信的外部字符串直接传给 `pkgutil.get_data` 的 `resource` 参数：虽然 docstring 声明不允许 `..` 和根路径，但本机 Python 3.13 源码对参数零校验直接拼路径，实测 `../` 可以越出包目录读取上层任意可读文件；如必须接收外部资源名，请自行拒绝包含 `..` 分段的路径并校验最终 `Path.resolve()` 仍在包目录内。
- 如果你只需要知道某个模块/包是否存在而不想执行它的代码，用 `importlib.util.find_spec(name)`（对子模块仍可能 import 父包执行其 `__init__`，对顶层模块则不执行模块代码）配合隔离子进程检查，不要把 `pkgutil.get_data` 当作无副作用的只读探测工具——它内部会 `_load` 加载未导入的包并执行 `__init__.py`。
- 插件入口字符串解析统一规范成 `package.module:attr.subattr` 冒号格式（必要时用正则提前校验只允许安全标识符字符，避免加载任意非预期模块路径），并显式处理三类错误：`ValueError`（格式错）、`ImportError`（模块缺失或导入失败）、`AttributeError`（目标属性不存在）——其中模块代码运行自身抛出的其他异常也要考虑是否需要兜底捕获记录堆栈。
- `iter_modules` 和 `walk_packages` 只是文件系统/import 层枚举器，不会替你保证列出的模块一定能安全 import（里面可能有语法错误、平台不兼容扩展或重副作用代码）；也不要直接靠 `iter_modules` 跳过下划线模块——它对 `_priv.py` 照样列出，面向用户的插件发现请自行加白名单过滤和导入隔离（如子进程或受限执行环境）。

