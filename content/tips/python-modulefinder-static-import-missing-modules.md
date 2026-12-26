---
title: Python modulefinder.ModuleFinder 静态依赖扫描：badmodules 结构、死分支折叠与绝不执行目标代码
slug: python-modulefinder-static-import-missing-modules
summary: 实测 ModuleFinder 依赖扫描与缺失模块判定。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-27'
publishedAt: '2026-09-27'
tags:
- python
- modulefinder
- static-analysis
- imports
---

ModuleFinder.run_script 通过编译源码并扫描字节码指令来静态收集依赖，不执行被测模块的顶层代码，但它的入口模块固定记为 __main__，badmodules、globalnames 和 starimports 的值结构都与常见猜测不同。

在 Python 3.13.10 中，标准库 modulefinder 并没有按抽象语法树去识别 import 语句的上下文，而是先用内建 compile 把文件编译成代码对象，再借助 dis 模块的内部辅助函数找出导入指令与名称存储指令，并递归遍历常量里的嵌套代码对象。这个实现选择带来了一连串可以直接测量到的后果：写在 try 里并用 except ImportError 捕获的可选导入依然会被记进 badmodules；写在 __name__ 等于 __main__ 判断块里或普通函数体里的导入也会被扫描；而 if 0 恒假分支因为编译阶段就被常量折叠掉了，里面的导入连字节码都没留下，扫描器完全看不到。

本次在本机 Python 3.13.10 上用独立临时目录构造了包含包、相对导入、星号导入、语法错误文件、可选缺失模块和普通缺失模块的源码树做了完整实测：side.py 顶层写入标记文件的副作用代码从未运行，目标模块也没有进入当前进程的 sys.modules。同时探针还确认了几个必须提前知道的边界：普通模块 from 导入不存在的符号不会进 badmodules，而包导入缺失子模块会进；星号导入对 Python 模块直接合并 globalnames 且忽略 __all__，对 C 扩展和内建模块才写 starimports；report 方法不接收 file 参数。下面把精确数据结构和可复现代码一起给出。

## 操作与核心参数

下面这段代码在 Python 3.13.10 下自包含运行：在系统临时目录里创建入口脚本 app.py、本地包 pkg_a（含子模块与相对导入）、普通模块 mod_b、存在但只应放在死分支里的 dead_mod.py，以及一个顶层会写标记文件的 side.py。随后用显式 path 构造 ModuleFinder 执行 run_script，捕获 report 输出并逐项打印真实统计结果。整个过程用 try 与 finally 清理临时目录，不修改 sys.path，也不向 stderr 输出任何内容；所有打印标签与数值一一对应。

```python
import contextlib
import io
import modulefinder
import shutil
import sys
import tempfile
import warnings
from pathlib import Path

results = {}
td = tempfile.mkdtemp(prefix='mf-core-')
try:
    src = Path(td) / 'src'
    (src / 'pkg_a').mkdir(parents=True)
    marker = Path(td) / 'side_effect_marker.txt'

    (src / 'mod_b.py').write_text('B1 = 10\nB2 = 20\n', encoding='utf-8')
    (src / 'pkg_a' / '__init__.py').write_text('PKG = 1\n', encoding='utf-8')
    (src / 'pkg_a' / 'sub.py').write_text('from . import helper\nSUB = 2\n', encoding='utf-8')
    (src / 'pkg_a' / 'helper.py').write_text('H = 3\n', encoding='utf-8')
    (src / 'dead_mod.py').write_text('DEAD = 4\n', encoding='utf-8')
    (src / 'side.py').write_text(
        "open(" + repr(str(marker)) + ", 'w').write('executed')\nSIDE = 5\n",
        encoding='utf-8',
    )
    app_lines = [
        'import mod_b',
        'import pkg_a.sub',
        'import side',
        'try:',
        '    import optional_missing_xyz_abc',
        'except ImportError:',
        '    pass',
        'import definitely_missing_mod_123',
        'if 0:',
        '    import dead_branch_missing_999',
        '    import dead_mod',
        "if __name__ == '__main__':",
        '    import main_guard_missing_555',
    ]
    (src / 'app.py').write_text('\n'.join(app_lines) + '\n', encoding='utf-8')

    clean_path = [str(src)] + [p for p in sys.path if 'site-packages' not in p.lower()]
    path_before = list(sys.path)
    with warnings.catch_warnings(record=True):
        warnings.simplefilter('ignore')
        mf = modulefinder.ModuleFinder(path=clean_path)
        mf.run_script(str(src / 'app.py'))

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        mf.report()
    report_q_lines = [ln for ln in buf.getvalue().splitlines() if ln.startswith('?')]
    entry_gn = sorted(mf.modules['__main__'].globalnames.keys())

    results = {
        'module_names': sorted(mf.modules.keys()),
        'badmodules_keys': sorted(mf.badmodules.keys()),
        'try_except_optional_in_badmodules': 'optional_missing_xyz_abc' in mf.badmodules,
        'regular_missing_importers': mf.badmodules.get('definitely_missing_mod_123'),
        'dead_if0_missing_absent': 'dead_branch_missing_999' not in mf.badmodules and 'dead_branch_missing_999' not in mf.modules,
        'dead_py_file_absent_from_modules': 'dead_mod' not in mf.modules,
        'main_guard_missing_in_badmodules': 'main_guard_missing_555' in mf.badmodules,
        'top_level_side_effect_executed': marker.exists(),
        'target_modules_absent_from_sys_modules': all(k not in sys.modules for k in ('mod_b', 'pkg_a', 'side', 'dead_mod')),
        'sys_path_unchanged': sys.path == path_before,
        'report_missing_line_count': len(report_q_lines),
        'report_first_missing_line': report_q_lines[0] if report_q_lines else '',
        'entry_globalnames_contains_dead_branch_name': 'dead_branch_missing_999' in entry_gn,
        'entry_globalnames_count': len(entry_gn),
    }
finally:
    shutil.rmtree(td, ignore_errors=True)

print('entry_key_in_modules = __main__')
print('module_names_sorted =', ','.join(results['module_names']))
print('badmodules_keys_sorted =', ','.join(results['badmodules_keys']))
print('try_except_optional_in_badmodules =', results['try_except_optional_in_badmodules'])
print('regular_missing_importer_map =', results['regular_missing_importers'])
print('dead_if0_branch_completely_ignored =', results['dead_if0_missing_absent'])
print('existing_dead_py_not_scanned =', results['dead_py_file_absent_from_modules'])
print('main_guard_import_in_badmodules =', results['main_guard_missing_in_badmodules'])
print('top_level_side_effect_executed =', results['top_level_side_effect_executed'])
print('target_modules_not_in_sys_modules =', results['target_modules_absent_from_sys_modules'])
print('sys_path_unchanged =', results['sys_path_unchanged'])
print('report_question_lines_count =', results['report_missing_line_count'])
print('report_first_question_line =', results['report_first_missing_line'])
print('entry_globalnames_count =', results['entry_globalnames_count'])
print('temp_fixture_removed =', not Path(td).exists())
```

| 注意事项 | 实测结构与返回值 | 注意事项 |
|---|---|---|
| ModuleFinder 构造签名 | 构造共四参数（path、debug、excludes、replace_paths）；path 传 None 时默认引用 sys.path 列表本身 | 推荐显式传独立 path 列表；默认引用 sys.path 时若后续原地改动列表会影响搜索路径 |
| run_script 与模块键名 | run_script(pathname) 返回 None；入口文件固定以 __main__ 为键存入 modules，而不是文件名去扩展名 | 读取入口依赖时用 mf.modules["__main__"]；想要按文件名建键的接口是 load_file |
| Module 实例上的关键属性列表 | 含 __name__、__file__、__path__ 与字典属性 globalnames、starimports；后两者值均为整数 1 | 包的 __path__ 是目录列表而普通模块为 None；C 扩展与内建模块的 __code__ 为 None |
| badmodules 嵌套字典 | 外层键是缺失模块名，内层 dict 的键是引用方模块的 __name__（caller 为 None 时记为短横线字符 -），值都是整数 1 | 判断某模块是否缺失查外层键；定位是谁引入了缺失依赖直接遍历内层字典键 |
| globalnames 字典来源 | 来自字节码模块级 STORE_NAME 名称收集与 Python 模块星号导入合并；函数内局部变量 STORE_FAST 不计入 | 缺失模块的绑定名也会出现在 globalnames 中，不能用 globalnames 判断导入是否成功 |
| report 与缺失统计辅助方法 | report() 返回 None 并打印到 sys.stdout，不收 file 参数；any_missing_maybe 返回两个有序列表 | 捕获文本用 redirect_stdout 包 StringIO；any_missing 为 missing 加 maybe 拼接且不再重排序 |

## 静态扫描入口脚本的依赖清单并解释「为什么 try 包裹的可选依赖仍报缺失」

假设你要为一个命令行脚本生成离线打包依赖清单，脚本里有正常的本地包导入、try 与 except ImportError 包裹的可选加速模块导入，还有一条防御性的顶层缺失导入。把入口交给 ModuleFinder 的 run_script 后，你会在 badmodules 里同时看到普通缺失模块和那个已经被 except ImportError 接住的模块。这不是 bug，而是字节码扫描的天然语义：compile 生成的代码里 try 块照样包含 IMPORT_NAME 与 STORE_NAME 指令，扫描器只识别这些指令位置上的名字，并不维护「当前指令是否位于 try 异常处理保护区」的控制流状态。实测中 try 包裹的 optional_missing_xyz_abc 与普通缺失导入一样出现在 badmodules 中，对应内层字典都是 {"__main__": 1}（即引用方模块名为 __main__、计数值为 1），而同写法的 opt_present 因为磁盘上真实存在 opt_present.py 被正常载入 modules。

死分支的行为则完全由编译器常量折叠决定。实测 app.py 里写 if 0 的死分支，里面的死分支缺失导入 dead_branch_missing_999 和磁盘上真实存在的 dead_mod.py 都没有进入 modules、badmodules 或入口的 globalnames——因为 Python 3.13 的编译器在生成字节码时就把恒假分支删掉了。反过来，if 1 真分支里的导入、if __name__ == "__main__" 判断块里的导入（因为 __name__ 是运行时变量，编译期无法折叠）以及普通函数体内部的 import 全都会被扫描到：实测 main_guard_missing_555 与函数内的 func_local_missing_777 都在 badmodules 里，引用方记为 __main__。这里有个细节：函数内的局部绑定使用 STORE_FAST 指令，而扫描器只收集 STORE_NAME 类名称，所以 func_local_missing_777 进入了 badmodules，却不会以键的形式进入入口模块的 globalnames；函数内的普通局部变量名也同样不在 globalnames 中。

关于「静态分析不执行目标代码」的验证，最稳妥的办法是在被测模块顶层放一句立即写标记文件的代码，再检查标记文件在 run_script 后是否不存在。本机实测标记文件不存在，同时 sys.path 列表内容未变，而且所有被测本地模块（pkg_a、mod_b、side、dead_mod 等）都没有出现在当前进程的 sys.modules 中。不过测试时别写「sys.modules 键集合前后完全不变」这种断言——实测它会失败，因为 modulefinder 底层调用 PathFinder.find_spec 查找文件时，importlib 机制会惰性加载 importlib.metadata、zipfile、tokenize 等一堆标准库辅助模块到 sys.modules。只有被测目标模块本身不进 sys.modules，才能精确证明你的业务代码没有被导入执行。

还有一个 Windows 与第三方环境混跑时容易撞上的硬错误：如果直接给 ModuleFinder 传入包含整个 sys.path（含 site-packages）的路径，并让被测模块间接扫进大型第三方包，一旦碰到某个无 __init__.py 的命名空间包目录（例如 site-packages 下 setuptools 的 _vendor 目录），PathFinder 返回的 spec.loader 是 None，而 modulefinder 第 69 行直接调用 spec.loader.is_package(name)，会抛 AttributeError 并中止整个扫描。本机探针实测了这个崩溃，堆栈里 name 为 _vendor、origin 为 None。规避方法是保持被测夹具或业务顶层搜索路径干净，利用 excludes 排除无关大包，并把传给 ModuleFinder 的 path 限定在需要的源码目录与必要标准库路径内。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import io
import modulefinder
import shutil
import sys
import tempfile
import warnings
from pathlib import Path


def build_fixture():
    td = tempfile.mkdtemp(prefix='mfbasic-')
    src = Path(td) / 'src'
    src.mkdir()
    marker = Path(td) / 'TOP_LEVEL_EXECUTED.marker'
    (src / 'pkg_a').mkdir()
    (src / 'pkg_a' / '__init__.py').write_text("PKG_INIT = 'yes'\n", encoding='utf-8')
    (src / 'pkg_a' / 'sub.py').write_text("from . import rel_mod\nSUB = 1\n", encoding='utf-8')
    (src / 'pkg_a' / 'rel_mod.py').write_text("R = 1\n", encoding='utf-8')
    (src / 'mod_b.py').write_text("B1 = 10\nB2 = 20\n__all__ = ['B1']\n", encoding='utf-8')
    (src / 'dead_mod.py').write_text("D = 1\n", encoding='utf-8')
    (src / 'if1_mod.py').write_text("I1 = 1\n", encoding='utf-8')
    (src / 'opt_present.py').write_text("OP = 1\n", encoding='utf-8')
    (src / 'side.py').write_text(
        "open(" + repr(str(marker)) + ", 'w').write('ran')\nSIDE = 1\n",
        encoding='utf-8',
    )
    app_code = '\n'.join([
        'import mod_b',
        'from mod_b import B2',
        'import pkg_a.sub',
        'import side',
        'import sys',
        'try:',
        '    import optional_missing_xyz_abc',
        'except ImportError:',
        '    pass',
        'try:',
        '    import opt_present',
        'except ImportError:',
        '    pass',
        'import definitely_missing_mod_123',
        'if 0:',
        '    import dead_branch_missing_999',
        '    import dead_mod',
        'if 1:',
        '    import if1_mod',
        "if __name__ == '__main__':",
        '    import main_guard_missing_555',
        'def f():',
        '    import func_local_missing_777',
        '    local_var = 123',
        '    return local_var',
        'assigned_var = 42',
    ]) + '\n'
    (src / 'app.py').write_text(app_code, encoding='utf-8')
    return td, src, marker


TD, SRC, MARKER = None, None, None
checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


try:
    TD, SRC, MARKER = build_fixture()
    clean_path = [str(SRC)] + [p for p in sys.path if 'site-packages' not in p.lower()]
    sys_path_before = list(sys.path)
    fixture_module_names = {
        'app', 'pkg_a', 'pkg_a.sub', 'pkg_a.rel_mod',
        'mod_b', 'side', 'dead_mod', 'if1_mod', 'opt_present',
    }
    mf = modulefinder.ModuleFinder(path=clean_path)
    rv = mf.run_script(str(SRC / 'app.py'))
    path_untouched = (sys.path == sys_path_before)
    no_fixture_in_sys_modules = all(name not in sys.modules for name in fixture_module_names)
    entry_mod = mf.modules.get('__main__')
    gn = sorted(entry_mod.globalnames.keys()) if entry_mod is not None else []
    star = entry_mod.starimports if entry_mod is not None else None

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rep_rv = mf.report()
    rep_text = buf.getvalue()
    try:
        mf.report(file=io.StringIO())
        report_kw_type_error = False
    except TypeError:
        report_kw_type_error = True

    miss_sorted = [
        'definitely_missing_mod_123',
        'func_local_missing_777',
        'main_guard_missing_555',
        'optional_missing_xyz_abc',
    ]

    add('constructor_signature_and_default_path_identity_and_return_none', lambda: (
        str(inspect.signature(modulefinder.ModuleFinder)) == '(path=None, debug=0, excludes=None, replace_paths=None)'
        and modulefinder.ModuleFinder().path is sys.path
        and mf.path == clean_path
        and rv is None
        and modulefinder.ModuleFinder.report.__doc__ is not None
    ))

    add('run_script_keys_entry_named_main_and_expected_module_set', lambda: (
        sorted(mf.modules.keys()) == [
            '__main__', 'if1_mod', 'mod_b', 'opt_present',
            'pkg_a', 'pkg_a.rel_mod', 'pkg_a.sub', 'side', 'sys',
        ]
        and 'app' not in mf.modules
        and entry_mod is not None
        and entry_mod.__file__ == str(SRC / 'app.py')
        and entry_mod.__path__ is None
    ))

    add('static_analysis_never_executes_module_top_level_side_effects', lambda: (
        not MARKER.exists()
        and path_untouched
        and no_fixture_in_sys_modules
        and Path(sys.modules['__main__'].__file__).resolve() != (SRC / 'app.py').resolve()
        and 'side' in mf.modules
        and mf.modules['side'].__file__ == str(SRC / 'side.py')
        and 'pkg_a' not in sys.modules
        and 'side' not in sys.modules
    ))

    add('package_paths_and_relative_import_resolution', lambda: (
        mf.modules['pkg_a'].__path__ == [str(SRC / 'pkg_a')]
        and mf.modules['pkg_a.sub'].__file__ == str(SRC / 'pkg_a' / 'sub.py')
        and 'pkg_a.rel_mod' in mf.modules
        and mf.modules['pkg_a.sub'].globalnames.get('SUB') == 1
        and 'rel_mod' in mf.modules['pkg_a.sub'].globalnames
    ))

    add('globalnames_dict_records_store_names_even_for_missing_imports', lambda: (
        isinstance(entry_mod.globalnames, dict)
        and gn == [
            'B2', 'assigned_var', 'definitely_missing_mod_123', 'f', 'if1_mod',
            'main_guard_missing_555', 'mod_b', 'opt_present', 'optional_missing_xyz_abc',
            'pkg_a', 'side', 'sys',
        ]
        and set(entry_mod.globalnames.values()) == {1}
        and 'local_var' not in entry_mod.globalnames
        and 'func_local_missing_777' not in entry_mod.globalnames
        and 'B1' not in entry_mod.globalnames
    ))

    add('starimports_empty_dict_without_star_imports', lambda: (
        isinstance(star, dict)
        and star == {}
    ))

    add('try_except_import_error_missing_module_still_in_badmodules', lambda: (
        mf.badmodules == {
            'definitely_missing_mod_123': {'__main__': 1},
            'func_local_missing_777': {'__main__': 1},
            'main_guard_missing_555': {'__main__': 1},
            'optional_missing_xyz_abc': {'__main__': 1},
        }
        and mf.badmodules['optional_missing_xyz_abc'] == {'__main__': 1}
        and mf.modules['opt_present'].globalnames.get('OP') == 1
        and 'opt_present' not in mf.badmodules
    ))

    add('dead_if0_branch_eliminated_while_if1_main_guard_and_func_scanned', lambda: (
        'dead_branch_missing_999' not in mf.badmodules
        and 'dead_branch_missing_999' not in mf.modules
        and 'dead_branch_missing_999' not in entry_mod.globalnames
        and 'dead_mod' not in mf.modules
        and 'dead_mod' not in mf.badmodules
        and 'if1_mod' in mf.modules
        and 'main_guard_missing_555' in mf.badmodules
        and 'func_local_missing_777' in mf.badmodules
        and mf.badmodules['func_local_missing_777'] == {'__main__': 1}
    ))

    add('report_redirect_stdout_returns_none_and_lists_missing_modules', lambda: (
        rep_rv is None
        and len(rep_text.splitlines()) >= 10
        and rep_text.splitlines()[0] == ''
        and rep_text.splitlines()[1] == '  Name                      File'
        and 'Missing modules:' in rep_text
        and '? definitely_missing_mod_123 imported from __main__' in rep_text.splitlines()
        and '? optional_missing_xyz_abc imported from __main__' in rep_text.splitlines()
        and report_kw_type_error
    ))

    add('any_missing_and_any_missing_maybe_sorted_lists_consistent', lambda: (
        mf.any_missing() == miss_sorted
        and mf.any_missing_maybe() == (miss_sorted, [])
        and sorted(mf.badmodules.keys()) == miss_sorted
    ))
finally:
    if TD is not None:
        shutil.rmtree(TD, ignore_errors=True)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
constructor_signature_and_default_path_identity_and_return_none=true
run_script_keys_entry_named_main_and_expected_module_set=true
static_analysis_never_executes_module_top_level_side_effects=true
package_paths_and_relative_import_resolution=true
globalnames_dict_records_store_names_even_for_missing_imports=true
starimports_empty_dict_without_star_imports=true
try_except_import_error_missing_module_still_in_badmodules=true
dead_if0_branch_eliminated_while_if1_main_guard_and_func_scanned=true
report_redirect_stdout_returns_none_and_lists_missing_modules=true
any_missing_and_any_missing_maybe_sorted_lists_consistent=true
```

![Python modulefinder.ModuleFinder 静态依赖扫描：badmodules 结构、死分支折叠与绝不执行目标代码 终端实测输出截图](/images/python-modulefinder-static-import-missing-modules-output.png)

基础脚本的十个检查键在干净临时目录下全部输出 true，运行耗时约零点二秒。下面对照真实输出键名解释每一组实测值：

- 构造与入口键名：`constructor_signature_and_default_path_identity_and_return_none` 校验构造器签名四参数及默认值完全匹配源码定义，ModuleFinder() 无参时 mf.path 与 sys.path 是同一个列表对象（is 关系为真），显式传 path 后 mf.path 等于传入列表，run_script 返回 None。`run_script_keys_entry_named_main_and_expected_module_set` 给出本例精确 modules 键集合：__main__、if1_mod、mod_b、opt_present、pkg_a、pkg_a.rel_mod、pkg_a.sub、side、sys 共 9 个键；入口不叫 app 而是 __main__，其 __file__ 指向磁盘上 app.py 的完整路径，__path__ 为 None。
- 静态性与包路径：`static_analysis_never_executes_module_top_level_side_effects` 是核心安全证据——side.py 里顶层写入标记文件的代码从未执行（标记文件不存在），sys.path 未改变，9 个被测目标模块名没有一个进入当前进程的 sys.modules，且当前运行脚本 __main__ 的文件路径也不是被测 app.py。`package_paths_and_relative_import_resolution` 确认 pkg_a 的 __path__ 恰好是包含该包目录的单元素列表，pkg_a.sub 的 __file__ 指向 sub.py，包内 `from . import rel_mod` 把 pkg_a.rel_mod 正确载入 modules，并在 sub 的 globalnames 中记下 SUB 为 1、rel_mod 为 1。
- globalnames 与 starimports 初始形态：`globalnames_dict_records_store_names_even_for_missing_imports` 精确列出了 __main__.globalnames 排序后的 12 个键，其中既包含成功导入的 mod_b、B2、pkg_a，也包含缺失的 optional_missing_xyz_abc 和 definitely_missing_mod_123（因为 import 语句在字节码里生成了模块级存储名称指令），而函数局部变量 local_var 与函数内局部导入绑定 func_local_missing_777 不在其中，所有字典值都等于整数 1；另外只写了 `from mod_b import B2` 没写星号导入，所以 B1 不在入口 globalnames 中。`starimports_empty_dict_without_star_imports` 确认未发生星号导入时 starimports 是空 dict（不是列表）。
- 可选导入与死分支对照：`try_except_import_error_missing_module_still_in_badmodules` 精确比对整个 badmodules 字典只有 4 个键（两个显式普通/可选缺失加上下文函数与主块缺失），try 与 except ImportError 包裹的缺失项同样在 badmodules 里，而存在文件支撑的 opt_present 在 modules 中。`dead_if0_branch_eliminated_while_if1_main_guard_and_func_scanned` 把三组对照放在一起验证：if 0 分支里的缺失名与存在的 dead_mod.py 全部缺席；if 1 分支的 if1_mod 进入 modules；主保护块与函数体里的缺失导入进入 badmodules 且值为 {"__main__": 1}。
- 报告与缺失列表接口：`report_redirect_stdout_returns_none_and_lists_missing_modules` 用 io.StringIO 加 redirect_stdout 捕获 report()，确认返回值为 None、首行为空行、第二行表头精确匹配、包含 Missing modules 标题与两条以半角问号开头的具体缺失行，并确认给 report 传 file 关键字参数会抛 TypeError。`any_missing_and_any_missing_maybe_sorted_lists_consistent` 断言 any_missing() 返回 4 个缺失模块名组成的字母序列表，any_missing_maybe() 返回该列表与空列表组成的二元组，与 badmodules 排序键完全一致。

## 常见报错与排查对照

modulefinder 的许多「误报缺失」源于它只看字节码指令而不求值运行时条件，另一些意外则来自属性结构或输出重定向用法。下面按典型现象整理对应源码行为与处理方法，建议结合 badmodules 内层的引用方模块名一起定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| badmodules 把已经 except ImportError 处理的可选模块也列为缺失 | 扫描器基于字节码 IMPORT_NAME 指令工作，不追踪 try 块与异常处理器的对应关系 | 下游生成依赖清单时按业务可选依赖名单二次过滤 badmodules，或结合 AST 自行标注可选导入 |
| assert mf.modules["app"] 报 KeyError，明明入口文件名是 app.py | run_script 固定用 __main__ 作为入口模块在 modules 字典里的键名 | 改用 mf.modules["__main__"]；若需按文件名建键可改用 load_file（键为去扩展名的文件名） |
| 捕获 report() 输出时报 TypeError 或找不到输出文本 | report(self) 没有 file 参数，固定 print 到当前 sys.stdout，返回值为 None | 用 contextlib.redirect_stdout(io.StringIO()) 包裹 mf.report()，从缓冲区读取字符串 |
| 断言 set(sys.modules) 前后完全不变导致测试失败 | modulefinder 内部查找文件时 importlib 会惰性导入 zipfile、importlib.metadata 等标准库辅助模块 | 改为断言被测业务/夹具模块名不在 sys.modules，并配合顶层写文件标记不存在共同验证 |
| 扫描第三方大型依赖链时抛 AttributeError: NoneType 对象没有 is_package 属性 | 路径里包含的命名空间包 spec.loader 为 None，_find_module 未判空就调用其方法 | 缩小 path 范围排除 site-packages 无关包或使用 excludes 排除大包，必要时只对纯 Python 子集扫描 |
| 把 globalnames 当成「成功导入的符号集合」做依赖分析出错 | globalnames 统计 STORE_NAME 绑定名，导入失败或未存在的符号名同样会被记入 | 判断模块是否解析成功必须查 modules 与 badmodules，不要把 globalnames 当作成功导入证明 |

## 进阶实测：星号导入合并规则、any_missing 分类阈值与语法错误隔离

进阶脚本进一步把 modulefinder 静态推导中最容易误读的四块机制拆开验证：星号导入（import star）如何区分 Python 源码模块与 C 扩展/内建模块、badmodules 里缺失键的内层字典何时出现特殊短横线键、any_missing 与 any_missing_maybe 如何把条目分到确定缺失和疑似缺失、以及依赖文件语法错误与入口脚本自身语法错误的处理差异。所有测试依然在独立临时目录中完成并在 finally 中清理，全程断言结果精确到字典字面量与列表顺序。

```python
import contextlib
import io
import modulefinder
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


td = tempfile.mkdtemp(prefix='mfadv-')
src = Path(td) / 'src'
src.mkdir()
sys_path_before = list(sys.path)
clean_path = [str(src)] + [p for p in sys.path if 'site-packages' not in p.lower()]

try:
    (src / 'mod_b.py').write_text(
        "B1 = 10\nB2 = 20\n_hidden = 1\n__all__ = ['B1']\nimport dep_local\nimport shared_missing_abc\n",
        encoding='utf-8',
    )
    (src / 'dep_local.py').write_text("D = 1\n", encoding='utf-8')
    (src / 'mod_c.py').write_text("import shared_missing_abc\n", encoding='utf-8')
    (src / 'pk2').mkdir()
    (src / 'pk2' / '__init__.py').write_text("from math import *\nfrom . import missing_sub\nPK2G = 1\n", encoding='utf-8')
    (src / 'pkg_a').mkdir()
    (src / 'pkg_a' / '__init__.py').write_text("P = 1\n", encoding='utf-8')
    (src / 'pkg_a' / 'sub.py').write_text("from . import rel_mod\n", encoding='utf-8')
    (src / 'pkg_a' / 'rel_mod.py').write_text("R = 1\n", encoding='utf-8')
    (src / 'pkg_a' / 'deepmod.py').write_text("from ..outside_pkg import x\n", encoding='utf-8')
    (src / 'synerr_mod.py').write_text("def broken(:\n", encoding='utf-8')
    (src / 'bad_entry.py').write_text("def bad(:\n", encoding='utf-8')
    (src / 'standalone.py').write_text("ST = 5\n", encoding='utf-8')
    (src / 'app2.py').write_text("import mod_b\nimport definitely_missing_mod_123\n", encoding='utf-8')

    app_lines = [
        'from mod_b import *',
        'from mod_b import NO_SUCH_SYM',
        'import mod_c',
        'from math import *',
        'from sys import *',
        'from no_such_star_mod_xyz import *',
        'import pk2',
        'from pk2 import missing_via_from',
        'from pkg_a import missing_sub_xyz',
        'import synerr_mod',
        'import pkg_a.deepmod',
    ]
    (src / 'app.py').write_text('\n'.join(app_lines) + '\n', encoding='utf-8')

    mf = modulefinder.ModuleFinder(path=clean_path)
    mf._safe_import_hook('direct_missing_xyz', None, None)
    mf.run_script(str(src / 'app.py'))
    m = mf.modules['__main__']

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rep_rv = mf.report()
    rep_lines = buf.getvalue().splitlines()
    pkgs_m = mf.modules['pk2']
    pkg_a_m = mf.modules['pkg_a']

    miss_expected = [
        'direct_missing_xyz',
        'no_such_star_mod_xyz',
        'outside_pkg',
        'pkg_a.missing_sub_xyz',
        'shared_missing_abc',
        'synerr_mod',
    ]
    maybe_expected = ['pk2.missing_via_from']
    bad_expected = {
        'direct_missing_xyz': {'-': 1},
        'shared_missing_abc': {'mod_b': 1, 'mod_c': 1},
        'no_such_star_mod_xyz': {'__main__': 1},
        'pk2.missing_sub': {'-': 1},
        'pk2.missing_via_from': {'__main__': 1},
        'pkg_a.missing_sub_xyz': {'__main__': 1},
        'synerr_mod': {'__main__': 1},
        'outside_pkg': {'pkg_a.deepmod': 1},
    }

    add('python_star_import_merges_globalnames_ignores_all_and_not_in_starimports', lambda: (
        m.starimports.get('mod_b') is None
        and 'mod_b' not in m.starimports
        and sorted(m.globalnames.keys()) == [
            'B1', 'B2', 'NO_SUCH_SYM', '__all__', '_hidden', 'dep_local',
            'missing_sub_xyz', 'missing_via_from', 'mod_c', 'pk2', 'pkg_a',
            'shared_missing_abc', 'synerr_mod',
        ]
        and all(v == 1 for v in m.globalnames.values())
    ))

    add('extension_builtin_and_missing_star_imports_record_starimports_dict_only', lambda: (
        isinstance(m.starimports, dict)
        and m.starimports == {'math': 1, 'sys': 1, 'no_such_star_mod_xyz': 1}
        and 'sqrt' not in m.globalnames
        and 'pi' not in m.globalnames
        and pkgs_m.starimports == {'math': 1}
        and sorted(pkgs_m.globalnames.keys()) == ['PK2G', 'missing_sub']
    ))

    add('badmodules_full_structure_importer_dicts_and_dash_for_no_caller', lambda: (
        isinstance(mf.badmodules, dict)
        and mf.badmodules == bad_expected
        and all(isinstance(v, dict) for v in mf.badmodules.values())
    ))

    add('missing_symbol_from_module_vs_missing_submodule_from_package', lambda: (
        'NO_SUCH_SYM' in m.globalnames
        and 'mod_b.NO_SUCH_SYM' not in mf.badmodules
        and 'missing_sub_xyz' in m.globalnames
        and 'pkg_a.missing_sub_xyz' in mf.badmodules
        and mf.badmodules['pkg_a.missing_sub_xyz'] == {'__main__': 1}
        and pkg_a_m.globalnames == {'P': 1}
    ))

    add('relative_from_import_dash_caller_and_too_deep_relative_importer_name', lambda: (
        mf.badmodules['pk2.missing_sub'] == {'-': 1}
        and 'missing_sub' in pkgs_m.globalnames
        and 'pk2.missing_sub' not in mf.any_missing()
        and mf.badmodules['outside_pkg'] == {'pkg_a.deepmod': 1}
        and 'outside_pkg' not in mf.modules
    ))

    add('any_missing_concatenates_sorted_missing_and_maybe_not_global_resort', lambda: (
        mf.any_missing() == miss_expected + maybe_expected
        and mf.any_missing() != sorted(mf.any_missing())
        and mf.any_missing_maybe() == (miss_expected, maybe_expected)
    ))

    add('report_formats_missing_and_maybe_sections_and_importer_lists', lambda: (
        rep_rv is None
        and rep_lines[0:3] == ['', '  Name                      File', '  ----                      ----']
        and '? shared_missing_abc imported from mod_b, mod_c' in rep_lines
        and '? direct_missing_xyz imported from -' in rep_lines
        and 'Submodules that appear to be missing, but could also be global names in the parent package:' in rep_lines
        and rep_lines[rep_lines.index('Submodules that appear to be missing, but could also be global names in the parent package:') + 1] == '? pk2.missing_via_from imported from __main__'
        and not any('pk2.missing_sub' in ln for ln in rep_lines)
        and any(ln.startswith('P pk2 ') for ln in rep_lines)
        and any(ln.startswith('m __main__ ') for ln in rep_lines)
    ))

    def c_syntax():
        syn_in_bad = ('synerr_mod' in mf.badmodules and 'synerr_mod' not in mf.modules)
        mf_bad = modulefinder.ModuleFinder(path=clean_path)
        exc_name = 'NO_EXC'
        try:
            mf_bad.run_script(str(src / 'bad_entry.py'))
        except SyntaxError:
            exc_name = 'SyntaxError'
        return syn_in_bad and exc_name == 'SyntaxError' and mf_bad.modules == {} and mf_bad.badmodules == {}

    add('syntax_error_dependency_caught_but_syntax_error_entry_raises', c_syntax)

    def c_excludes():
        mf_ex = modulefinder.ModuleFinder(path=clean_path, excludes=['mod_b', 'definitely_missing_mod_123'])
        mf_ex.run_script(str(src / 'app2.py'))
        b2 = io.StringIO()
        with contextlib.redirect_stdout(b2):
            mf_ex.report()
        txt = b2.getvalue()
        return (
            'mod_b' not in mf_ex.modules
            and mf_ex.badmodules == {
                'mod_b': {'__main__': 1},
                'definitely_missing_mod_123': {'__main__': 1},
            }
            and mf_ex.any_missing() == []
            and 'Missing modules:' not in txt
            and not any(ln.startswith('?') for ln in txt.splitlines())
        )

    add('excludes_prevents_module_entry_but_keeps_badmodules_and_hides_in_report', c_excludes)

    def c_entrypoints():
        mf4 = modulefinder.ModuleFinder(path=clean_path)
        rv4 = mf4.load_file(str(src / 'standalone.py'))
        mf5 = modulefinder.ModuleFinder(path=clean_path)
        rv5 = mf5.import_hook('pkg_a', None, ['sub'])
        no_target_imported = all(
            k not in sys.modules for k in ('standalone', 'pkg_a', 'mod_b', 'synerr_mod', 'pk2')
        )
        return (
            rv4 is None
            and sorted(mf4.modules.keys()) == ['standalone']
            and mf4.modules['standalone'].__file__ == str(src / 'standalone.py')
            and '__main__' not in mf4.modules
            and rv5 is None
            and sorted(mf5.modules.keys()) == ['pkg_a', 'pkg_a.rel_mod', 'pkg_a.sub']
            and sys.path == sys_path_before
            and no_target_imported
        )

    add('load_file_and_import_hook_entry_points_and_environment_untouched', c_entrypoints)
finally:
    shutil.rmtree(td, ignore_errors=True)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
python_star_import_merges_globalnames_ignores_all_and_not_in_starimports=true
extension_builtin_and_missing_star_imports_record_starimports_dict_only=true
badmodules_full_structure_importer_dicts_and_dash_for_no_caller=true
missing_symbol_from_module_vs_missing_submodule_from_package=true
relative_from_import_dash_caller_and_too_deep_relative_importer_name=true
any_missing_concatenates_sorted_missing_and_maybe_not_global_resort=true
report_formats_missing_and_maybe_sections_and_importer_lists=true
syntax_error_dependency_caught_but_syntax_error_entry_raises=true
excludes_prevents_module_entry_but_keeps_badmodules_and_hides_in_report=true
load_file_and_import_hook_entry_points_and_environment_untouched=true
```

进阶脚本输出全部十行 true，下面按输出键逐项解释实测数值与源码依据：

- 星号导入的两条路径：`python_star_import_merges_globalnames_ignores_all_and_not_in_starimports` 中 mod_b 定义了 B1、B2、_hidden 和 __all__ 列表（仅含 B1）并导入了 dep_local 与缺失的 shared_missing_abc。实测入口执行 `from mod_b import *` 后，starimports 里完全没有 mod_b；而入口 globalnames 排序后是 B1、B2、NO_SUCH_SYM、__all__、_hidden、dep_local、missing_sub_xyz、missing_via_from、mod_c、pk2、pkg_a、shared_missing_abc、synerr_mod 共 13 个键，所有值都是 1。也就是说源码模块星号导入直接把对方静态收集的 globalnames 字典整体合并进来，既不读取 __all__ 过滤（_hidden 和 __all__ 本身都进来了），也会把对方导入的模块名一并带进来。`extension_builtin_and_missing_star_imports_record_starimports_dict_only` 显示 m.starimports 精确等于 {"math": 1, "sys": 1, "no_such_star_mod_xyz": 1}：math 是 C 扩展、sys 是内建模块（它们的 __code__ 属性为 None），即便 math 和 sys 已在 modules 中解析成功，仍会被记入 starimports 且不会把 sqrt、pi 等成员名字合并进 globalnames；而不存在的星号导入模块名则同时出现在 starimports 和 badmodules 中。包 pk2 自己的 starimports 是 {"math": 1}，其 globalnames 只有 PK2G 和 missing_sub。
- badmodules 内层字典与短横线键：`badmodules_full_structure_importer_dicts_and_dash_for_no_caller` 断言了完整的 8 键 badmodules 字典。其中 shared_missing_abc 同时被 mod_b 和 mod_c 导入，内层字典精确为两个模块名映射到 1；direct_missing_xyz 是直接以 caller 为 None 调用安全导入钩子产生的，pk2.missing_sub 则是包内 `from . import missing_sub` 产生的（扫描器处理无名相对导入分支时把 caller 传成 None），两者内层字典都是 {"-": 1}。
- 普通模块属性与包子模块的差别：`missing_symbol_from_module_vs_missing_submodule_from_package` 对比同一入口里的两条 from 导入——从普通模块 mod_b 导入不存在的 NO_SUCH_SYM 时，NO_SUCH_SYM 进了入口 globalnames，但 mod_b.NO_SUCH_SYM 不在 badmodules；而从包 pkg_a 导入不存在的 missing_sub_xyz 时，因为包有 __path__ 会触发动态子模块查找，pkg_a.missing_sub_xyz 进入了 badmodules（值为 __main__ 映射 1），而 pkg_a 自身的 globalnames 仍只有 P 为 1。
- 短横线键为何影响缺失判定与排序：`relative_from_import_dash_caller_and_too_deep_relative_importer_name` 进一步验证 pk2.missing_sub 虽然内层键是短横线而不是 pk2，它却依然不在 any_missing() 结果里，原因是 any_missing_maybe 检查子名 missing_sub 是否在 pk2.globalnames 中——包内那条 import 语句的存储指令已把 missing_sub 放进了 pk2 的 globalnames，于是源码判定为包的全局名而跳过。跨层过深的相对导入（在顶层包 pkg_a 的 deepmod 里写双点相对导入）抛 ImportError 后被记为 badmodules 键 outside_pkg、内层键为真实报错模块名 pkg_a.deepmod。`any_missing_concatenates_sorted_missing_and_maybe_not_global_resort` 精确确认 any_missing_maybe() 返回第一个列表为 6 个确定缺失项、第二个列表为 ["pk2.missing_via_from"]（因为 pk2 有非空 starimports，静态无法确定它是不是通过星号注入的全局名），而 any_missing() 是这两个列表直接相加、不再全局重排序，所以最后的元素是 pk2.missing_via_from。
- report 文本格式：`report_formats_missing_and_maybe_sections_and_importer_lists` 核对 report 首三行精确匹配空行与表头、引用方多个模块按字母序用逗号加空格连接（`mod_b, mod_c`）、无调用方显示为短横线 -、包条目行首是 P 加空格而普通模块是 m 加空格，并精确匹配疑似缺失段落标题行且紧随其后的一行就是 missing_via_from 的报告行；整份报告中没有任何 pk2.missing_sub 的条目。
- 异常隔离与入口点差异：`syntax_error_dependency_caught_but_syntax_error_entry_raises` 验证被依赖模块 synerr_mod.py 语法错误时被安全导入钩子捕获 SyntaxError 并记入 badmodules（modules 中无该项），而入口 bad_entry.py 自身语法错误时 run_script 直接向调用者抛出 SyntaxError，且因为编译发生在 add_module 之前，mf.modules 与 mf.badmodules 都保持空字典。`excludes_prevents_module_entry_but_keeps_badmodules_and_hides_in_report` 显示 excludes 里的 mod_b 不进入 modules，但 mod_b 与被排除的缺失名仍进入 badmodules；与此同时 any_missing() 返回空列表，report 文本里没有 Missing modules 标题和任何问号行（源码在分类前先跳过了 excludes 集合）。`load_file_and_import_hook_entry_points_and_environment_untouched` 确认 load_file 返回 None 且只以文件名注册 standalone 模块、import_hook 带 fromlist 加载包时连带解析了包内子模块及其相对导入模块（得到 pkg_a、pkg_a.rel_mod、pkg_a.sub 三个键），全过程 sys.path 不变且目标模块均未进入 sys.modules。

## 注意事项与适用边界

- modulefinder 依赖 dis 模块的私有辅助接口扫描 CPython 字节码，跨大版本（例如 3.11 与 3.13）的指令布局与常量折叠策略不同，扫描结果不能直接跨版本照搬，应在目标运行版本上重新实测。
- 静态扫描能发现语法层面的缺失模块，却无法处理运行时 sys.path 修改、动态 importlib 导入、__getattr__ 动态属性导出或包在运行时改写 __path__ 的情况；官方源码注释也明确说明它不处理运行时包路径改写。
- 扫描范围包含 site-packages 大型第三方包时既慢又容易遇到命名空间包 loader 为空导致的崩溃；生产扫描建议显式传入最小必要 path 列表并配置 excludes，把单个项目的分析耗时控制在毫秒级。
- 本机实测的「不执行代码」结论针对 run_script 与 ModuleFinder 扫描本身成立；但如果你使用 modulefinder.test 命令行辅助入口或直接调用 load_package 处理带恶意路径钩子的环境，仍应先在隔离临时目录中验证路径解析行为。

