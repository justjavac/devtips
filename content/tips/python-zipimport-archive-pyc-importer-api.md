---
title: zipimport 压缩包导入实测：pyc 布局与缓存刷新
slug: python-zipimport-archive-pyc-importer-api
summary: 实测 zipimport 的 pyc 布局限制、importer 前缀差异与缓存句柄边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-15'
publishedAt: '2026-09-15'
tags:
- python
- zipimport
- pyc
- importlib
---

把 .zip 压缩包路径直接放进 sys.path 后由 zipimport 加载包、字节码与资源文件，最需要注意的不是能不能 import，而是包结构布局、importer 前缀作用域以及 Windows 文件句柄释放规则。

很多人已经把 zipimport 用得很熟，却从未区分它与 zipapp、zipfile 的边界：zipapp 关心的是如何把脚本目录打包成带入口的 .pyz 并用命令行启动，zipfile 关心的是压缩与解压读写参数，而本篇聚焦的是解释器运行时的导入机制——当 zip 路径作为条目出现在 sys.path 里时，sys.path_hooks 中的 zipimporter 如何接管模块查找、如何把包内路径映射成看似磁盘文件的 __file__ 与 __cached__，以及它如何缓存压缩包目录索引。实测 Python 3.13.10 在导入 zip 内源码模块后，__loader__ 的类型就是 zipimporter，包内相对导入和跨模块函数调用全部正常，__file__ 是由「zip 路径 + 包内路径」拼成的虚拟字符串（Windows 原生路径里 zip 之后用反斜杠分隔），甚至 __cached__ 也会拼出指向 zip 内部 __pycache__ 目录下对应 cp313 字节码文件的虚拟路径——即便你打开 zip 看 namelist，里面根本没有任何 __pycache__ 条目！导入过程既不修改 zip 的字节内容，也不回写字节码缓存或改变 zip 的修改时间，理解这一点能消除「导入 zip 会在原地生成缓存文件」的误解。

第二个高频误区来自 Python 目录布局经验向压缩包的直接迁移。在磁盘目录里，没有 __init__.py 的目录可以按 PEP 420 作为隐式命名空间包被导入，但在 zip 压缩包中 zipimport 不创建这种命名空间包：实测 zip 里只放 zns/submod.py 而不放 __init__.py 时，import 会直接抛 ModuleNotFoundError，提示找不到顶层包名。同样反直觉的是字节码布局：如果你用真实的 py_compile 把源码编译成 .pyc，再按现代磁盘缓存的习惯放进包内的 __pycache__/mod.cpython-313.pyc 路径下，同时保留包的 __init__.py 源码，那么包本身能导入，但 find_spec 查找子模块会返回 None，import 子模块照样抛 ModuleNotFoundError；反而把编译好的字节码按老式平铺布局直接命名为包根下的 __init__.pyc 和 mod.pyc 放进 zip（不放 .py 源文件），包与子模块都能正常导入，__file__ 也以 .pyc 结尾。更细的是同包同时存在传统 mod.pyc 与 mod.py 时的优先级：实测哪怕先把 .pyc 写进 zip 再写 .py，加载器依然优先执行 .py 源码（返回值与 .py 一致、__file__ 以 .py 结尾），而把单独的 .pyc 放进另一个只有字节码的包时又能正常跑出编译前的函数结果。要预编译纯字节码包分发，必须写平铺的传统 .pyc 文件名，不能照搬 __pycache__ 目录结构。

第三类踩坑集中在 zipimporter 的方法契约与 Windows 句柄生命周期。根 importer 的 prefix 为空串，查顶层包、取包级源码或代码对象都正常，但对它调用 get_code、get_source、get_filename 传带点包子模块全名会抛 ZipImportError，find_spec 对同一名称却返回 None，is_package 查不存在模块也不返回 False 而是抛 ZipImportError；路径写成「zip 路径加包内子路径」构造出的子 importer 带非空 prefix（规范化后带斜杠尾缀），在子 importer 上查短模块名或完整限定名都能拿到代码与源码。资源读取上，pkgutil.get_data 直接返回原始 bytes，importlib.resources.files 返回的对象类型是 zipfile._path.Path，它在读取后会在对象存活期间持有打开的压缩包句柄——Windows 实测只要这个 Path 对象还活着，对 zip 执行 unlink 删除就抛 PermissionError，把引用置 None 并做垃圾回收后立刻解锁可删，已 import 的包模块本身并不锁 zip。另外运行时覆盖同名 zip 后不调用 importlib.invalidate_caches()，zipimporter 内部缓存的旧目录清单不会刷新，新增模块 find_spec 仍返回 None；刷新后 importer 实例身份不变，却能找到新模块并通过 reload 读到新代码。下文测试均用 with 管理 ZipFile 并在 finally 恢复全部导入状态与句柄。

## 操作与核心参数

下面这段核心代码在临时目录里创建一个包含源码包、数据文件以及无 __init__.py 目录的 zip，把 zip 路径插入 sys.path 并刷新导入缓存后执行导入。它会依次打印加载器类型与计算结果、子模块虚拟 __file__ 与 __cached__ 路径、pkgutil 读到的资源字节串以及 importlib.resources.files 返回的具体类型。

随后代码用根 zipimporter 分别演示顶层包 is_package 查询成功、对带点包子模块调用 get_code 抛 ZipImportError，以及导入无 __init__.py 的 zip 内目录抛 ModuleNotFoundError。最后 finally 块完整恢复 sys.path、清理新增的 sys.modules 与 sys.path_importer_cache 条目并释放资源对象引用，退出临时目录上下文后打印临时目录已不存在，证明清理闭环没有句柄残留。

```python
import gc, importlib, importlib.resources, pkgutil, sys, tempfile, zipfile
from pathlib import Path
from zipimport import ZipImportError, zipimporter

with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td_str:
    td = Path(td_str)
    zpath = td / 'demo.zip'
    with zipfile.ZipFile(zpath, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('zpkg/__init__.py', 'from . import mod\nVAL = 10\n')
        zf.writestr('zpkg/mod.py', 'def val():\n    return 8\n')
        zf.writestr('zpkg/data.txt', 'demo-data\n')
        zf.writestr('zns/submod.py', 'X = 1\n')
    orig_path, orig_cache, orig_mods = list(sys.path), dict(sys.path_importer_cache), dict(sys.modules)
    trav = im_root = None
    try:
        sys.path.insert(0, str(zpath))
        importlib.invalidate_caches()
        import zpkg, zpkg.mod
        rel_file = zpkg.mod.__file__.replace(str(zpath), '<ZIP>').replace('\\', '/')
        rel_cache = zpkg.mod.__cached__.replace(str(zpath), '<ZIP>').replace('\\', '/')
        print('loader:', type(zpkg.__loader__).__name__, 'sum:', zpkg.VAL + zpkg.mod.val())
        print('module __file__:', rel_file)
        print('virtual __cached__:', rel_cache)
        print('pkgutil data:', pkgutil.get_data('zpkg', 'data.txt'))
        trav = importlib.resources.files('zpkg')
        print('resources.files type:', type(trav).__module__ + '.' + type(trav).__name__)
        trav = None
        gc.collect()
        im_root = zipimporter(str(zpath))
        print('root is_package zpkg:', im_root.is_package('zpkg'))
        for label, fn in [
            ('root get_code zpkg.mod', lambda: im_root.get_code('zpkg.mod')),
            ('zip namespace dir import', lambda: importlib.import_module('zns.submod')),
        ]:
            try:
                fn()
            except Exception as exc:
                print(label + ':', type(exc).__name__)
    finally:
        trav = im_root = None
        sys.path[:] = orig_path
        for k in list(sys.modules.keys()):
            if k not in orig_mods: sys.modules.pop(k, None)
        for k in list(sys.path_importer_cache.keys()):
            if k not in orig_cache: sys.path_importer_cache.pop(k, None)
        sys.path_importer_cache.update(orig_cache)
        importlib.invalidate_caches()
        gc.collect()
print('tempdir cleaned:', not Path(td_str).exists())
```

| 本机实测返回或抛错行为 | 在导入体系中的角色 | 本机实测返回或抛错行为 |
|---|---|---|
| sys.path 中加入 zip 文件路径 | 触发 sys.path_hooks 中的 zipimporter 接管查找 | 配合 importlib.invalidate_caches 后导入包与相对导入均正常 |
| zipimporter 构造器的路径参数 | 支持纯 zip 路径或 zip 加包内子目录路径 | 不存在的子目录前缀也能构造成功，实际查找时才报找不到模块 |
| importer.prefix 与 archive 属性 | 分别表示包内子路径前缀与压缩包归档自身路径 | 根 importer 的 prefix 为空串；子 importer 的 prefix 带尾部分隔符 |
| get_code、get_source、get_filename | 按名称取代码对象、源码字符串与文件虚拟路径 | 根 importer 传带点包子模块名抛 ZipImportError，子 importer 传短名或全名均可 |
| find_spec 与 is_package 查询 | 查找模块的规格说明对象或判断目标是否为包 | find_spec 找不到返回 None；is_package 对不存在模块抛 ZipImportError |
| get_data 方法按路径读取压缩包资源 | 按照包内以斜杠分隔的资源路径读取原始字节数据 | 存在文件返回 bytes；不存在路径或目录路径抛 errno 为 0 的 OSError |
| importlib.resources.files 资源遍历 | 返回可组合路径的 Traversable 读取包内资源 | zip 中实际类型为 zipfile._path.Path，读取后持有句柄需释放引用 |

## 插件压缩包热更新与受限环境分发实战

设想一个桌面应用或本地服务支持插件扩展：运维把第三方交付的插件 zip 放进插件目录，宿主程序在启动时把 zip 路径追加到 sys.path，然后按约定 import 插件包入口模块，并用 pkgutil.get_data 或 importlib.resources 读取模板与配置资源。直接挂载 zipimport 的好处是不需要先解压到临时目录，避免多实例并发解压互相覆盖和残留文件清理问题。打包时必须按 zipimport 的真实规则组装：普通包一定要有 __init__.py，子模块直接放源码 .py（实测 deflate 压缩条目能正常导入执行并读出解压后的资源字节）或预编译后按传统平铺的模块名 .pyc 放在包根；不要只塞 __pycache__ 目录，也不要指望无 __init__.py 的目录在 zip 里作为命名空间包自动被发现。

热更新是 zipimport 最容易出线上事故的环节。假设同名 plugin.zip 已经挂载在 sys.path 上，运维用覆盖方式把新版本写进这个 zip。此时如果直接 import 包里新增的模块，大概率得到 ModuleNotFoundError 或 find_spec 返回 None——因为 sys.path_importer_cache 里缓存的 zipimporter 实例内部仍保留着旧目录索引表。正确顺序是替换 zip 完成后立刻调用 importlib.invalidate_caches()：实测这会调用缓存中该 zipimporter 实例上的 invalidate_caches 方法清空内部缓存，且缓存的 importer 对象身份不变，随后 find_spec 就能找到新文件。但已经在 sys.modules 里的旧模块对象不会自动更新代码——对简单模块调用 importlib.reload 才会重读当前 zip 的源码（实测常量从 1 改成 999 刷新缓存后 reload 确实读到 999）。对于有状态复杂插件，更稳妥的做法是新版 zip 用带版本号的独立文件名并调整 sys.path 顺序，避免原地覆盖导致新旧类引用混杂。

在 Windows 上还要把句柄管理写进卸载与清理流程。zipimporter 查找模块时按需读取并关闭 zip，正常 import 完模块后并不会长期锁住压缩包（实测清理后可以直接重命名 zip）；真正锁住 zip 的是 importlib.resources.files 返回的 zipfile._path.Path 对象在读取内容时打开的底层 ZipFile 句柄，只要 Traversable 或其子路径对象还被局部变量或缓存字典引用，Windows 就不允许删除或覆盖该 zip。读取资源时用完及时释放 Traversable 引用，或优先用 pkgutil.get_data 这类用完即关的读法。另外 sys.path 上如果误放了非 zip 文件，直接构造 zipimporter 会抛 ZipImportError，但正常 import 不会卡死：导入系统跳过坏路径继续搜后面的有效目录，并把该路径在 sys.path_importer_cache 里缓存为 None。排查「加了 sys.path 却不生效」时看缓存值是 None 还是 zipimporter 实例即可快速定位。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import gc
import importlib
import importlib.resources
import importlib.util
import os
import pkgutil
import py_compile
import sys
import tempfile
import types
import zipfile
from pathlib import Path
from zipimport import ZipImportError, zipimporter

CACHE_TAG = sys.implementation.cache_tag


def norm_path(s):
    return os.path.normcase(os.path.normpath(str(s)))


def slash(s):
    return str(s).replace('\\', '/')


def snapshot_state():
    return list(sys.path), dict(sys.path_importer_cache), dict(sys.modules)


def restore_state(snap):
    orig_path, orig_cache, orig_modules = snap
    sys.path[:] = orig_path
    for k in list(sys.modules.keys()):
        if k not in orig_modules:
            sys.modules.pop(k, None)
    for k, v in orig_modules.items():
        sys.modules[k] = v
    for k in list(sys.path_importer_cache.keys()):
        if k not in orig_cache:
            sys.path_importer_cache.pop(k, None)
    sys.path_importer_cache.update(orig_cache)
    importlib.invalidate_caches()
    gc.collect()


def check_sys_path_import_and_loader(td):
    z = td / 'b1.zip'
    init_src = 'from . import mod\nVAL = 10\n'
    mod_src = 'def val():\n    return 8\nSUM = 10 + 8\n'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('pkga/__init__.py', init_src)
        zf.writestr('pkga/mod.py', mod_src)
    snap = snapshot_state()
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import pkga
        import pkga.mod
        ok_loader = type(pkga.__loader__) is zipimporter and type(pkga.mod.__loader__) is zipimporter
        ok_file = slash(pkga.__file__) == slash(str(z) + '/pkga/__init__.py') and slash(pkga.mod.__file__) == slash(str(z) + '/pkga/mod.py')
        return ok_loader and ok_file and pkga.VAL == 10 and pkga.mod.val() == 8 and pkga.mod.SUM == 18
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_cached_virtual_pycache_path(td):
    z = td / 'b2.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('pycb/__init__.py', 'A = 1\n')
        zf.writestr('pycb/mod.py', 'B = 2\n')
    snap = snapshot_state()
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import pycb.mod
        expected_cached = slash(str(z)) + f'/pycb/__pycache__/mod.{CACHE_TAG}.pyc'
        got_cached = slash(pycb.mod.__cached__)
        with zipfile.ZipFile(z, 'r') as zf:
            names = zf.namelist()
        no_pycache_in_zip = all('__pycache__' not in n for n in names)
        return got_cached == expected_cached and no_pycache_in_zip and not Path(pycb.mod.__cached__).exists()
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_pkgutil_get_data_and_resources_files(td):
    z = td / 'b3.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('rdata/__init__.py', 'X = 5\n')
        zf.writestr('rdata/data.txt', 'hello-data\n')
    snap = snapshot_state()
    trav = None
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import rdata
        d = pkgutil.get_data('rdata', 'data.txt')
        trav = importlib.resources.files('rdata')
        tname = type(trav).__name__
        tmod = type(trav).__module__
        txt = trav.joinpath('data.txt').read_text(encoding='utf-8')
        return d == b'hello-data\n' and tname == 'Path' and tmod == 'zipfile._path' and txt == 'hello-data\n'
    except Exception:
        return False
    finally:
        trav = None
        restore_state(snap)


def check_windows_handle_lock_and_release(td):
    z = td / 'b4.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('lockp/__init__.py', 'V = 1\n')
        zf.writestr('lockp/data.txt', 'payload\n')
    snap = snapshot_state()
    trav = None
    ok = False
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import lockp
        trav = importlib.resources.files('lockp')
        txt = trav.joinpath('data.txt').read_text(encoding='utf-8')
        locked = False
        try:
            z.unlink()
        except PermissionError:
            locked = True
        if locked:
            trav = None
            gc.collect()
            z.unlink()
            ok = txt == 'payload\n' and not z.exists()
    except Exception:
        ok = False
    finally:
        trav = None
        gc.collect()
        restore_state(snap)
    return ok


def check_zip_namespace_dir_not_imported(td):
    z = td / 'b5.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('zns/submod.py', 'x = 1\n')
    snap = snapshot_state()
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        err_name = ''
        try:
            import zns.submod
        except ModuleNotFoundError as e:
            err_name = str(e)
        with zipfile.ZipFile(z, 'r') as zf:
            names = zf.namelist()
        return (
            "No module named 'zns'" in err_name
            and 'zns' not in sys.modules
            and 'zns.submod' not in sys.modules
            and names == ['zns/submod.py']
        )
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_legacy_pyc_layout_imports(td):
    src_dir = td / 'b6_src'
    src_dir.mkdir()
    init_py = src_dir / '__init__.py'
    mod_py = src_dir / 'mod.py'
    init_py.write_text('V = 1\n', encoding='utf-8')
    mod_py.write_text('def val():\n    return 123\n', encoding='utf-8')
    pyc_init = src_dir / 'init_build.pyc'
    pyc_mod = src_dir / 'mod_build.pyc'
    py_compile.compile(str(init_py), cfile=str(pyc_init), doraise=True)
    py_compile.compile(str(mod_py), cfile=str(pyc_mod), doraise=True)
    z = td / 'b6.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.write(pyc_init, 'legp/__init__.pyc')
        zf.write(pyc_mod, 'legp/mod.pyc')
    snap = snapshot_state()
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import legp.mod
        return (
            legp.mod.val() == 123
            and slash(legp.mod.__file__) == slash(str(z) + '/legp/mod.pyc')
            and slash(legp.__file__) == slash(str(z) + '/legp/__init__.pyc')
        )
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_pycache_pyc_layout_not_recognized(td):
    src_dir = td / 'b7_src'
    src_dir.mkdir()
    mod_py = src_dir / 'mod.py'
    mod_py.write_text('def val():\n    return 456\n', encoding='utf-8')
    pyc_mod = src_dir / f'mod.{CACHE_TAG}.pyc'
    py_compile.compile(str(mod_py), cfile=str(pyc_mod), doraise=True)
    z = td / 'b7.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('ccp/__init__.py', 'V = 2\n')
        zf.write(pyc_mod, f'ccp/__pycache__/mod.{CACHE_TAG}.pyc')
    snap = snapshot_state()
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import ccp
        spec = importlib.util.find_spec('ccp.mod')
        mod_err = False
        try:
            import ccp.mod
        except ModuleNotFoundError:
            mod_err = True
        return ccp.V == 2 and spec is None and mod_err
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_zipimporter_prefix_and_methods(td):
    init_src = 'V = 10\n'
    mod_src = 'def val():\n    return 9\n'
    z = td / 'b8.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('zpk/__init__.py', init_src)
        zf.writestr('zpk/mod.py', mod_src)
    im_root = None
    im_sub = None
    try:
        im_root = zipimporter(str(z))
        im_sub = zipimporter(str(z) + '/zpk')
        root_ok = (
            im_root.prefix == ''
            and im_root.is_package('zpk') is True
            and im_root.get_source('zpk') == init_src
            and isinstance(im_root.get_code('zpk'), types.CodeType)
            and Path(im_root.archive) == z
        )
        sub_ok = (
            slash(im_sub.prefix) == 'zpk/'
            and im_sub.is_package('mod') is False
            and isinstance(im_sub.get_code('mod'), types.CodeType)
            and isinstance(im_sub.get_source('mod'), str)
            and im_sub.get_source('mod') == mod_src
        )
        return root_ok and sub_ok
    except Exception:
        return False
    finally:
        im_root = None
        im_sub = None
        gc.collect()


def check_root_importer_dotted_submodule_fails(td):
    z = td / 'b9.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('rdot/__init__.py', 'V = 1\n')
        zf.writestr('rdot/mod.py', 'M = 2\n')
    im_root = None
    try:
        im_root = zipimporter(str(z))
        results = []
        for meth in ('get_code', 'get_source', 'get_filename'):
            try:
                getattr(im_root, meth)('rdot.mod')
                results.append(False)
            except ZipImportError as e:
                results.append("can't find module 'rdot.mod'" in str(e))
        spec_none = im_root.find_spec('rdot.mod') is None
        spec_pkg = im_root.find_spec('rdot') is not None
        return all(results) and spec_none and spec_pkg
    except Exception:
        return False
    finally:
        im_root = None
        gc.collect()


def check_is_package_missing_get_data_and_cache(td):
    z = td / 'b10.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('gdata/__init__.py', 'G = 1\n')
        zf.writestr('gdata/mod.py', 'M = 2\n')
        zf.writestr('gdata/data.txt', 'hello-data\n')
    snap = snapshot_state()
    im_root = None
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import gdata.mod
        im_root = zipimporter(str(z))
        is_pkg_err = False
        try:
            im_root.is_package('nonexistent_xyz')
        except ZipImportError as e:
            is_pkg_err = "can't find module 'nonexistent_xyz'" in str(e)
        data_ok = im_root.get_data('gdata/data.txt') == b'hello-data\n'
        nope_err = False
        try:
            im_root.get_data('nope.txt')
        except OSError as e:
            nope_err = type(e) is OSError and e.errno == 0
        keys_norm = [norm_path(k) for k in sys.path_importer_cache.keys()]
        cache_has_both = norm_path(str(z)) in keys_norm and norm_path(str(z) + '/gdata') in keys_norm
        return is_pkg_err and data_ok and nope_err and cache_has_both
    except Exception:
        return False
    finally:
        im_root = None
        restore_state(snap)


def run_all(td):
    return [
        ('sys_path_import_and_loader', check_sys_path_import_and_loader(td)),
        ('cached_virtual_pycache_path', check_cached_virtual_pycache_path(td)),
        ('pkgutil_get_data_and_resources_files', check_pkgutil_get_data_and_resources_files(td)),
        ('windows_handle_lock_and_release', check_windows_handle_lock_and_release(td)),
        ('zip_namespace_dir_not_imported', check_zip_namespace_dir_not_imported(td)),
        ('legacy_pyc_layout_imports', check_legacy_pyc_layout_imports(td)),
        ('pycache_pyc_layout_not_recognized', check_pycache_pyc_layout_not_recognized(td)),
        ('zipimporter_prefix_and_methods', check_zipimporter_prefix_and_methods(td)),
        ('root_importer_dotted_submodule_fails', check_root_importer_dotted_submodule_fails(td)),
        ('is_package_missing_get_data_and_cache', check_is_package_missing_get_data_and_cache(td)),
    ]


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td_str:
    td_path = Path(td_str)
    results = run_all(td_path)
    gc.collect()

temp_clean = not Path(td_str).exists()
failed = [k for k, v in results if v is not True]
if failed or len(results) != 10 or not temp_clean:
    sys.stderr.write('FAILED_KEYS: ' + ','.join(failed) + ' temp_clean=' + str(temp_clean) + '\n')
    sys.exit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sys_path_import_and_loader=true
cached_virtual_pycache_path=true
pkgutil_get_data_and_resources_files=true
windows_handle_lock_and_release=true
zip_namespace_dir_not_imported=true
legacy_pyc_layout_imports=true
pycache_pyc_layout_not_recognized=true
zipimporter_prefix_and_methods=true
root_importer_dotted_submodule_fails=true
is_package_missing_get_data_and_cache=true
```

![zipimport 压缩包导入实测：pyc 布局与缓存刷新 终端实测输出截图](/images/python-zipimport-archive-pyc-importer-api-output.png)

前三条确认基本导入、虚拟路径和资源读取。`sys_path_import_and_loader=true` 把 zip 路径插入 sys.path 并调 invalidate_caches 后，包内相对导入与子模块函数调用全部成功：VAL 为 10、子模块函数返回 8、总和 18，包和子模块的 __loader__ 类型都是 zipimporter，规范化后的 __file__ 精确等于 zip 路径加包内对应 .py 路径。`cached_virtual_pycache_path=true` 检查 __cached__ 被拼成 zip 内 __pycache__ 下带 cache_tag 后缀的虚拟路径，但 zip 的 namelist 没有任何 __pycache__ 条目、磁盘上 Path(cached).exists() 为 False。`pkgutil_get_data_and_resources_files=true` 验证 pkgutil.get_data 读回精确原始 bytes，importlib.resources.files 返回类型模块为 zipfile._path、类名为 Path，读取文本内容一致。`windows_handle_lock_and_release=true` 专门验证 Windows 句柄：Traversable 读完后立刻 unlink zip 抛 PermissionError，把 Traversable 置 None 并 gc.collect() 后 unlink 立即成功——锁住文件的是资源遍历对象的引用，不是 import 本身。

接下来三条对比目录规则与两种 pyc 布局。`zip_namespace_dir_not_imported=true` 确认 zip 里只有 zns/submod.py 而无 __init__.py 时 import 抛 ModuleNotFoundError（提示找不到 zns），失败后 sys.modules 里无 zns 也无 zns.submod，证明 zipimport 不把无 __init__.py 目录当 PEP 420 命名空间包。`legacy_pyc_layout_imports=true` 用真实 py_compile 字节码放在包根 __init__.pyc 和 mod.pyc（无任何 .py）下正常导入，函数返回编译前的 123，包与子模块 __file__ 分别以 __init__.pyc 和 mod.pyc 结尾。`pycache_pyc_layout_not_recognized=true` 把另一个编译好的 .pyc 放进 __pycache__ 路径并配源码 __init__.py：包本身导入成功（V 为 2），但 find_spec 查子模块返回 None、import 子模块抛 ModuleNotFoundError，两个字节码测试用同一份真实编译产物排除了文件损坏干扰。

后三条拆解 zipimporter 方法的 prefix 语义与异常类型。`zipimporter_prefix_and_methods=true` 验证根 importer（prefix 为空串、archive 等于 zip 路径）对顶层包 is_package 为 True、get_source 返回源码、get_code 返回代码对象；子 importer（prefix 规范化后是带尾斜杠的子目录名）对短名 is_package 为 False、get_code 返回代码对象、get_source 返回源码字符串。`root_importer_dotted_submodule_fails=true` 揭示同一对象上的方法差异：根 importer 对带点包子模块名调 get_code、get_source、get_filename 全抛 ZipImportError（消息为 can't find module 加名称），但同名的 find_spec 安静返回 None，对顶层包 find_spec 则返回非空 ModuleSpec。`is_package_missing_get_data_and_cache=true` 补齐边界：is_package 查不存在名字抛 ZipImportError 而非 False；get_data 读存在资源返回 11 字节，读缺失名字抛精确类型 OSError（errno 为 0）而非 ZipImportError；导入子模块后 sys.path_importer_cache 同时缓存了 zip 根路径与「zip 加包子目录」两个规范化键。

把这十条合在一起，就能把 zipimport 的几条反直觉规律串成完整模型：导入只读归档不落盘缓存，__cached__ 只是按命名规则推导出的虚拟路径而非真实文件；包结构认传统 __init__.py 而不认 zip 内隐式命名空间目录，预编译字节码认平铺包根 .pyc 而不认 __pycache__ 目录布局；直接调用 importer 接口时必须分清根 importer 与子 importer 的 prefix 边界，并牢记 find_spec、is_package、get_code、get_data 在找不到目标时分别对应返回 None、抛 ZipImportError、抛 ZipImportError、抛 OSError 四种不同表现，写封装代码时才能用准确的 try 或判空分支接住。

## 常见报错与排查对照

下表整理使用 zipimport 挂载压缩包与直接调用 zipimporter 接口时最常见的失败现象、触发原因和对应处理办法。遇到导入异常先区分是发生在模块查找阶段还是直接调用 importer 方法阶段，两者抛出的异常类型并不相同。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 导入 zip 子模块报 ModuleNotFoundError | 只放了 __pycache__ 下的版本化 pyc 而没放源码或传统 pyc | 改用 .py 源码，或用 py_compile 生成平铺在包根的传统模块名 pyc |
| zip 内无 init 目录导入报 ModuleNotFoundError | zipimport 不支持把 zip 内目录识别为 PEP 420 隐式命名空间包 | 在目录下补一个空的 __init__.py 文件再重新打包并刷新缓存 |
| 根 importer 取子模块代码抛 ZipImportError | 根 importer 的 get_code 等方法不接受带点的子模块全名 | 改用 zip 路径加子包路径构造子 importer，再传不带包名的短模块名 |
| is_package 查询不存在名字抛 ZipImportError | is_package 找不到目标时抛异常而非返回布尔 False | 查询前用 find_spec 判空，或把 is_package 包在 try except 里 |
| get_data 找不到文件抛 OSError 且 errno 为 0 | zipimporter.get_data 对缺失资源不抛 ZipImportError 而抛 OSError | 捕获 OSError 处理缺失分支，路径分隔符统一用斜杠写包内路径 |
| 覆盖同名 zip 后新模块仍找不到 | sys.path_importer_cache 中的 zipimporter 缓存了旧目录索引表 | 替换 zip 文件后立刻调用 importlib.invalidate_caches 刷新缓存 |
| Windows 删除 zip 报 PermissionError 占用 | importlib.resources.files 返回的对象仍引用打开的 ZipFile 句柄 | 删除 zip 前释放所有 Traversable 引用并执行垃圾回收 |
| sys.path 放入非 zip 文件导入混乱 | 路径指向损坏或非 zip 文件导致 zipimporter 构造抛 ZipImportError | 先用 zipfile.is_zipfile 校验再挂载；检查缓存值是否为 None |

## 目录缓存刷新、源码优先级与路径缓存边界

进阶脚本在更贴近线上运行的维度做十组对照实验：验证 zipimporter 在 sys.path_hooks 与 sys.path_importer_cache 中的身份与缓存刷新行为，实测覆盖同名 zip 后 invalidate_caches 前后查找与 reload 的差异，并核对子 importer 对短名和全名的兼容表现。

随后检验不存在子目录前缀的延迟报错、同包内源码 .py 与传统 .pyc 的优先级、坏 zip 路径在导入系统中的跳过与 None 缓存，以及压缩存储导入、只读导入不落缓存、嵌套子包加载和收尾状态零残留。

```python
import gc
import importlib
import importlib.resources
import importlib.util
import os
import pkgutil
import py_compile
import sys
import tempfile
import types
import zipfile
from pathlib import Path
from zipimport import ZipImportError, zipimporter

CACHE_TAG = sys.implementation.cache_tag


def norm_path(s):
    return os.path.normcase(os.path.normpath(str(s)))


def slash(s):
    return str(s).replace('\\', '/')


def snapshot_state():
    return list(sys.path), dict(sys.path_importer_cache), dict(sys.modules)


def restore_state(snap):
    orig_path, orig_cache, orig_modules = snap
    sys.path[:] = orig_path
    for k in list(sys.modules.keys()):
        if k not in orig_modules:
            sys.modules.pop(k, None)
    for k, v in orig_modules.items():
        sys.modules[k] = v
    for k in list(sys.path_importer_cache.keys()):
        if k not in orig_cache:
            sys.path_importer_cache.pop(k, None)
    sys.path_importer_cache.update(orig_cache)
    importlib.invalidate_caches()
    gc.collect()


def check_hooks_and_cached_importer_identity(td):
    z = td / 'a1.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('hookpkg/__init__.py', 'H = 1\n')
        zf.writestr('hookpkg/mod.py', 'M = 2\n')
    snap = snapshot_state()
    zi_cached = None
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import hookpkg.mod
        zi_cached = sys.path_importer_cache.get(str(z))
        s1 = importlib.util.find_spec('hookpkg.mod')
        s2 = importlib.util.find_spec('hookpkg.mod')
        ret_inv = zi_cached.invalidate_caches() if callable(getattr(zi_cached, 'invalidate_caches', None)) else 'NO_METHOD'
        src_after = zi_cached.get_source('hookpkg')
        return (
            zipimporter in sys.path_hooks
            and type(zi_cached) is zipimporter
            and sys.path_importer_cache.get(str(z)) is zi_cached
            and s1 is not None
            and s2 is not None
            and ret_inv is None
            and isinstance(src_after, str)
            and not hasattr(zi_cached, 'clear_cache')
        )
    except Exception:
        return False
    finally:
        zi_cached = None
        restore_state(snap)


def check_overwrite_zip_invalidate_caches_reload(td):
    z = td / 'a2.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('ovm_one.py', 'X = 1\n')
    snap = snapshot_state()
    zi_before = None
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import ovm_one
        zi_before = sys.path_importer_cache.get(str(z))
        with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
            zf.writestr('ovm_one.py', 'X = 999\n')
            zf.writestr('ovm_two.py', 'Y = 2\n')
        spec_before = importlib.util.find_spec('ovm_two')
        importlib.invalidate_caches()
        spec_after = importlib.util.find_spec('ovm_two')
        zi_after = sys.path_importer_cache.get(str(z))
        importlib.reload(ovm_one)
        return (
            ovm_one.X == 999
            and spec_before is None
            and spec_after is not None
            and zi_before is not None
            and zi_after is zi_before
        )
    except Exception:
        return False
    finally:
        zi_before = None
        restore_state(snap)


def check_sub_importer_get_filename_and_both_names(td):
    z = td / 'a3.zip'
    mod_src = 'def val():\n    return 31\n'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('zpa/__init__.py', 'P = 1\n')
        zf.writestr('zpa/mod.py', mod_src)
    im_sub = None
    try:
        im_sub = zipimporter(str(z) + '/zpa')
        expected_fn = slash(str(z) + '/zpa/mod.py')
        fn1 = slash(im_sub.get_filename('mod'))
        fn2 = slash(im_sub.get_filename('zpa.mod'))
        spec1 = im_sub.find_spec('mod')
        spec2 = im_sub.find_spec('zpa.mod')
        code_obj = im_sub.get_code('zpa.mod')
        return (
            fn1 == expected_fn
            and fn2 == expected_fn
            and spec1 is not None
            and spec2 is not None
            and isinstance(code_obj, types.CodeType)
            and im_sub.get_source('zpa.mod') == mod_src
        )
    except Exception:
        return False
    finally:
        im_sub = None
        gc.collect()


def check_nonexistent_subdir_prefix_lazy_error(td):
    z = td / 'a4.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('zpb/__init__.py', 'P = 1\n')
        zf.writestr('zpb/mod.py', 'M = 1\n')
    zi = None
    try:
        zi = zipimporter(str(z) + '/no_such_sub_dir')
        prefix_ok = slash(zi.prefix) == 'no_such_sub_dir/'
        find_none = zi.find_spec('mod') is None
        code_err = False
        try:
            zi.get_code('mod')
        except ZipImportError:
            code_err = True
        pkg_err = False
        try:
            zi.is_package('mod')
        except ZipImportError:
            pkg_err = True
        return prefix_ok and find_none and code_err and pkg_err
    except Exception:
        return False
    finally:
        zi = None
        gc.collect()


def check_source_py_preferred_over_pyc(td):
    src = td / 'a5_src.py'
    src.write_text('def val():\n    return 777\n', encoding='utf-8')
    pyc = td / 'a5_m.pyc'
    py_compile.compile(str(src), cfile=str(pyc), doraise=True)
    z_both = td / 'a5_both.zip'
    with zipfile.ZipFile(z_both, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.write(pyc, 'spb/m.pyc')
        zf.writestr('spb/__init__.py', '')
        zf.writestr('spb/m.py', 'def val():\n    return 111\n')
    z_only = td / 'a5_only_pyc.zip'
    with zipfile.ZipFile(z_only, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('spo/__init__.py', '')
        zf.write(pyc, 'spo/m.pyc')
    snap = snapshot_state()
    try:
        sys.path[:0] = [str(z_both), str(z_only)]
        importlib.invalidate_caches()
        import spb.m
        import spo.m
        return (
            spb.m.val() == 111
            and slash(spb.m.__file__).endswith('/spb/m.py')
            and spo.m.val() == 777
            and slash(spo.m.__file__).endswith('/spo/m.pyc')
        )
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_bad_zip_skipped_and_cached_none(td):
    bad_zip = td / 'a6_bad.zip'
    bad_zip.write_text('this is definitely not a zip archive', encoding='utf-8')
    good_dir = td / 'a6_good'
    good_dir.mkdir()
    (good_dir / 'fallb_xyz_mod.py').write_text('WHO = "gooddir"\n', encoding='utf-8')
    snap = snapshot_state()
    try:
        sys.path[:0] = [str(bad_zip), str(good_dir)]
        importlib.invalidate_caches()
        import fallb_xyz_mod
        direct_err = False
        try:
            zipimporter(str(bad_zip))
        except ZipImportError as e:
            direct_err = 'not a Zip file' in str(e)
        cached_none = (
            str(bad_zip) in sys.path_importer_cache
            and sys.path_importer_cache[str(bad_zip)] is None
        )
        return (
            fallb_xyz_mod.WHO == 'gooddir'
            and slash(fallb_xyz_mod.__file__) == slash(str(good_dir) + '/fallb_xyz_mod.py')
            and direct_err
            and cached_none
        )
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_deflated_zip_imports(td):
    z = td / 'a7_deflated.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr('dfl_pkg/__init__.py', 'D = 1\n')
        zf.writestr('dfl_pkg/mod.py', 'def compute():\n    return 6 * 7\n')
        zf.writestr('dfl_pkg/blob.txt', 'deflated-data\n')
    snap = snapshot_state()
    try:
        with zipfile.ZipFile(z, 'r') as zf:
            types_comp = {info.compress_type for info in zf.infolist()}
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import dfl_pkg.mod
        return (
            zipfile.is_zipfile(z)
            and types_comp == {zipfile.ZIP_DEFLATED}
            and dfl_pkg.mod.compute() == 42
            and pkgutil.get_data('dfl_pkg', 'blob.txt') == b'deflated-data\n'
        )
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_zip_not_modified_and_no_pyc_written(td):
    z = td / 'a8_ro.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('ro_pkg/__init__.py', 'R = 1\n')
        zf.writestr('ro_pkg/mod.py', 'from . import helper\nVAL = helper.H + 1\n')
        zf.writestr('ro_pkg/helper.py', 'H = 41\n')
    before_bytes = z.read_bytes()
    before_mtime = z.stat().st_mtime_ns
    snap = snapshot_state()
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import ro_pkg.mod
        with zipfile.ZipFile(z, 'r') as zf:
            names = zf.namelist()
        cached = ro_pkg.mod.__cached__
        return (
            z.read_bytes() == before_bytes
            and z.stat().st_mtime_ns == before_mtime
            and all('__pycache__' not in n for n in names)
            and ro_pkg.mod.VAL == 42
            and '__pycache__' in slash(cached)
            and not Path(cached).exists()
        )
    except Exception:
        return False
    finally:
        restore_state(snap)


def check_subpackage_inner_and_loader(td):
    z = td / 'a9_nest.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('nest_pkg/__init__.py', 'N = 1\n')
        zf.writestr('nest_pkg/inner/__init__.py', 'I = 2\n')
        zf.writestr('nest_pkg/inner/deep.py', 'def deep_val():\n    return 77\n')
    snap = snapshot_state()
    im_mid = None
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import nest_pkg.inner.deep
        im_mid = zipimporter(str(z) + '/nest_pkg/inner')
        return (
            type(nest_pkg.inner.__loader__) is zipimporter
            and nest_pkg.inner.deep.deep_val() == 77
            and slash(nest_pkg.inner.__file__) == slash(str(z) + '/nest_pkg/inner/__init__.py')
            and slash(im_mid.prefix) == 'nest_pkg/inner/'
            and isinstance(im_mid.get_code('deep'), types.CodeType)
            and 'def deep_val' in im_mid.get_source('deep')
        )
    except Exception:
        return False
    finally:
        im_mid = None
        restore_state(snap)


def check_import_state_and_files_fully_clean(td):
    z = td / 'a10_clean.zip'
    z2 = td / 'a10_clean_renamed.zip'
    with zipfile.ZipFile(z, 'w', compression=zipfile.ZIP_STORED) as zf:
        zf.writestr('cl_pkg/__init__.py', 'C = 1\n')
        zf.writestr('cl_pkg/mod.py', 'M = 2\n')
        zf.writestr('cl_pkg/res.txt', 'resource-ok\n')
    snap = snapshot_state()
    trav = None
    im = None
    ok_inner = False
    try:
        sys.path.insert(0, str(z))
        importlib.invalidate_caches()
        import cl_pkg.mod
        im = zipimporter(str(z))
        trav = importlib.resources.files('cl_pkg')
        ok_inner = cl_pkg.mod.M == 2 and trav.joinpath('res.txt').read_text(encoding='utf-8') == 'resource-ok\n'
    except Exception:
        ok_inner = False
    finally:
        trav = None
        im = None
        gc.collect()
        restore_state(snap)
    gc.collect()
    mods_clean = all(m not in sys.modules for m in ('cl_pkg', 'cl_pkg.mod'))
    td_norm = norm_path(str(td))
    cache_clean = all(td_norm not in norm_path(k) for k in sys.path_importer_cache.keys())
    path_clean = sys.path == snap[0]
    rename_ok = False
    try:
        z.rename(z2)
        rename_ok = z2.exists() and not z.exists()
    except Exception:
        rename_ok = False
    return ok_inner and mods_clean and cache_clean and path_clean and rename_ok


def run_all(td):
    return [
        ('hooks_and_cached_importer_identity', check_hooks_and_cached_importer_identity(td)),
        ('overwrite_zip_invalidate_caches_reload', check_overwrite_zip_invalidate_caches_reload(td)),
        ('sub_importer_get_filename_and_both_names', check_sub_importer_get_filename_and_both_names(td)),
        ('nonexistent_subdir_prefix_lazy_error', check_nonexistent_subdir_prefix_lazy_error(td)),
        ('source_py_preferred_over_pyc', check_source_py_preferred_over_pyc(td)),
        ('bad_zip_skipped_and_cached_none', check_bad_zip_skipped_and_cached_none(td)),
        ('deflated_zip_imports', check_deflated_zip_imports(td)),
        ('zip_not_modified_and_no_pyc_written', check_zip_not_modified_and_no_pyc_written(td)),
        ('subpackage_inner_and_loader', check_subpackage_inner_and_loader(td)),
        ('import_state_and_files_fully_clean', check_import_state_and_files_fully_clean(td)),
    ]


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td_str:
    td_path = Path(td_str)
    results = run_all(td_path)
    gc.collect()

temp_clean = not Path(td_str).exists()
failed = [k for k, v in results if v is not True]
if failed or len(results) != 10 or not temp_clean:
    sys.stderr.write('FAILED_KEYS: ' + ','.join(failed) + ' temp_clean=' + str(temp_clean) + '\n')
    sys.exit(1)

for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
hooks_and_cached_importer_identity=true
overwrite_zip_invalidate_caches_reload=true
sub_importer_get_filename_and_both_names=true
nonexistent_subdir_prefix_lazy_error=true
source_py_preferred_over_pyc=true
bad_zip_skipped_and_cached_none=true
deflated_zip_imports=true
zip_not_modified_and_no_pyc_written=true
subpackage_inner_and_loader=true
import_state_and_files_fully_clean=true
```

前三条聚焦缓存身份、覆盖刷新与名称解析。`hooks_and_cached_importer_identity=true` 确认 zipimporter 在 sys.path_hooks 里，导入后 sys.path_importer_cache 对应 zip 的值是 zipimporter 实例且连续 find_spec 复用同一缓存对象；调用它自身的 invalidate_caches 实例方法返回 None 且之后仍能读源码（本机 3.13.10 并没有名为 clear_cache 的方法，不要猜方法名）。`overwrite_zip_invalidate_caches_reload=true` 实测热更新时间线：导入 X 为 1 的模块后覆盖同名 zip 把 X 改为 999 并加新模块，未调 invalidate_caches 时新模块 find_spec 返回 None；调刷新后新模块 find_spec 立即可见，且 sys.path_importer_cache 里的 zipimporter 实例与覆盖前是同一对象（原实例清内部缓存而非替换），importlib.reload 老模块后读到 X 已变 999。`sub_importer_get_filename_and_both_names=true` 验证子 importer 传短模块名或带包全名时 get_filename 都返回同一个包内 mod.py 虚拟路径，find_spec 两种写法都非 None，get_code 与 get_source 对全名也正常返回代码对象与原源码。

`nonexistent_subdir_prefix_lazy_error=true` 揭示构造器惰性：真实 zip 拼上不存在子目录路径传给 zipimporter 构造器不报错，prefix 是带斜杠尾缀的不存在子目录名；之后 find_spec 返回 None，get_code 和 is_package 抛 ZipImportError——不能把构造成功当成子包目录存在。`source_py_preferred_over_pyc=true` 做双向对照：一个 zip 里先写返回 777 的传统 m.pyc 再写返回 111 的 m.py，导入后返回 111 且 __file__ 以 .py 结尾；另一个 zip 只放那份 m.pyc，导入后确实返回 777 且 __file__ 以 .pyc 结尾——既证明平铺 pyc 可用，又证明并存时优先 .py 源码且与写入 zip 顺序无关。`bad_zip_skipped_and_cached_none=true` 验证坏 zip 不阻塞后续路径：文本文件伪装成 bad.zip 放在 sys.path 最前、有效目录放第二，import 仍从后面目录导入并拿到模块属性；sys.path_importer_cache 里坏路径键存在且值为 None（缓存了无可用 importer 的结果），直接手动构造 zipimporter 则抛 ZipImportError（消息含 not a Zip file）。

接下来三条验证压缩加载、只读语义与嵌套包。`deflated_zip_imports=true` 用 deflate 压缩写入包源码与资源，先检查所有条目 compress_type 确为 ZIP_DEFLATED 且 zipfile.is_zipfile 为 True，挂入后子模块函数返回 42、pkgutil.get_data 读出解压后的原文字节——deflate 条目可透明导入执行。`zip_not_modified_and_no_pyc_written=true` 导入带相对导入依赖的纯源码 zip，导入前后 zip 完整字节与 st_mtime_ns 纳秒时间戳完全不变，namelist 不含 __pycache__，__cached__ 含 __pycache__ 字样但磁盘路径不存在，证明 zipimport 严格只读、放只读卷也能用。`subpackage_inner_and_loader=true` 验证外层包加内层子包加深层模块结构正常导入，内层 __loader__ 是 zipimporter、__file__ 指向 zip 内嵌套路径、深层函数返回预期值；内层子目录对应的 importer prefix 是两层子路径加尾斜杠，对深层模块短名 get_code 返回代码对象、get_source 含目标函数定义。

最后一条 `import_state_and_files_fully_clean=true` 把资源卫生做成显式断言：在一轮真实包导入、手动创建 zipimporter 与 Traversable 读资源后，先释放引用并 gc.collect，再完整恢复 sys.path、sys.modules、sys.path_importer_cache 并调 invalidate_caches，随后断言测试模块在 sys.modules 里全部消失、缓存键不含临时目录路径、sys.path 与初始快照逐项相等，且能对测试 zip 成功 rename（Windows 上若有未关句柄 rename 同样会失败）。外层 TemporaryDirectory 随后顺利删除整个临时目录，主流程确认目录已不存在才打印十行 true。这套顺序可直接搬进测试 fixture 的 teardown 中，根治 Windows 下 zip 测试偶发删不掉临时目录的问题。

## 注意事项与适用边界

- 把预编译字节码打进 zip 时，要用传统平铺的模块名加 .pyc 后缀放在包目录下，现代 __pycache__ 目录加解释器标签文件名的布局在 zipimport 中不会被识别为模块。
- 运行中覆盖同名 zip 后必须先调用 importlib.invalidate_caches 再查找新模块；已加载模块对象不会自动更新，必要时用 importlib.reload 或换独立文件名避免旧引用混用。
- importlib.resources.files 在 zip 包上返回的 Path 对象会在读取后持有压缩包句柄，Windows 下删除、覆盖或重命名 zip 前务必先释放所有相关对象引用并做垃圾回收。
- 注意 zipimporter 各方法异常差异：is_package 与 get_code 找不到目标抛 ZipImportError，find_spec 返回 None，get_data 缺失抛 OSError。

