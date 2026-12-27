---
title: Python addsitedir 与 .pth 实测：路径解析与代码重执行
slug: python-site-addsitedir-pth-path-and-import
summary: addsitedir 追加并去重路径，.pth 的 import 行每次都会重跑，报错则跳过本文件剩余行。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-13'
publishedAt: '2026-09-13'
tags:
- python
- site
- pth
- sys-path
- stdlib
---

在 Python 进程运行期间把外部插件或工具目录接入模块搜索路径时，site.addsitedir 会读取目录下所有 .pth 文件并同时处理路径条目与以 import 开头的代码行，理解它的解析基准、去重依据和异常中断方式，才能避免环境配置偏离预期。

很多人第一次接触 .pth 文件是在虚拟环境的 site-packages 里，以为它只是解释器启动时一次性扫描的静态清单，其实标准库 site 模块导出的 addsitedir 只是普通函数，测试夹具或插件加载器在运行时也能直接调用。它与虚拟环境激活脚本的分工很清楚：激活脚本主要改环境变量与入口路径，而 addsitedir 直接在当前进程内修改 `sys.path` 并处理目录下的 .pth 文件；与手动 append 相比，它额外完成了路径规范化去重和可执行行展开。

对照本机 Python 3.13.10 的 site.py 源码与实测可以看到，普通路径行是按 sitedir 拼接再做绝对路径规范化，基准是站点目录而非当前工作目录，不存在的路径会被存在性检查跳过。空行和首字符为井号的注释行被忽略；可执行行的判定则是严格顶格且以 import 加空格或制表符开头，命中后整行交给 exec 执行，一行内可用分号串联多个操作。前导空格的 import 或 from 开头的导入语句都不在可执行前缀之内，只会被当成普通路径行处理。

最需要警惕的是路径去重与代码执行互不绑定：第二次对同一目录调 addsitedir，`sys.path` 不会重复追加，但 .pth 里的 import 行会再执行一次，非幂等副作用就会叠加。另外可执行行抛异常时不会向外抛出，而是往 stderr 打印行号、回溯与剩余行忽略提示后跳过当前 .pth 剩余行。掌握模块级幂等守卫、BOM 兼容与 finally 恢复 `sys.path` 的写法，才能在插件加载中安全使用这套机制。

## 操作与核心参数

下面代码在临时目录里构造含注释、点号、相对目录、不存在目录、绝对目录与 import 行的 .pth 文件，连续调用两次 site.addsitedir，打印返回值是否为空、净新增路径数、相对路径解析位置、模块导入常量与日志变化，对照第二次路径不变而代码行重跑的现象，并在 finally 恢复原始 `sys.path` 与模块缓存。

```python
import importlib, os, site, sys, tempfile
from pathlib import Path

orig = list(sys.path)
mods = ('hello_mod', 'extra_mod')
try:
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
        sd = os.path.join(td, 'site_demo')
        rel = os.path.join(sd, 'rel_lib')
        extra = os.path.join(td, 'extra_lib')
        os.makedirs(rel)
        os.makedirs(extra)
        Path(rel, 'hello_mod.py').write_text("TAG = 'HELLO'\nLOG = []\n", encoding='utf-8')
        Path(extra, 'extra_mod.py').write_text("TAG = 'EXTRA'\n", encoding='utf-8')
        lines = ['# demo pth', '.', 'rel_lib', 'missing_xyz_dir', extra,
                 'import hello_mod; hello_mod.LOG.append("ran")']
        Path(sd, 'demo.pth').write_text('\n'.join(lines) + '\n', encoding='utf-8', newline='\n')
        ret = site.addsitedir(sd)
        import hello_mod, extra_mod
        log1 = list(hello_mod.LOG)
        path_before = list(sys.path)
        site.addsitedir(sd)
        print('return_is_None:', ret is None)
        print('added_new_path_entries:', sum(1 for p in sys.path if p not in orig))
        print('rel_resolved_absolute:', os.path.abspath(rel) in sys.path)
        print('missing_skipped:', all('missing_xyz_dir' not in p for p in sys.path))
        print('imported_tags:', hello_mod.TAG + ',' + extra_mod.TAG)
        print('log_first_call:', log1)
        print('second_dedup_and_reexec:', sys.path == path_before and hello_mod.LOG == ['ran', 'ran'])
finally:
    sys.path[:] = orig
    for m in mods:
        sys.modules.pop(m, None)
    importlib.invalidate_caches()
print('sys_path_restored:', sys.path == orig)
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `site.addsitedir` 的位置参数 `sitedir` | 指定要加入 sys.path 并扫描其中 .pth 文件的站点目录 | 传入目录本身先按规范化路径去重后追加到 sys.path 末尾，即使目录不存在也会先追加它自身再静默返回 |
| `known_paths` 集合参数（可选） | 默认是空值 None，传入已有路径规范化集合可避免重复加入 | 默认不传时函数返回 None，显式传入集合时原地更新该集合并原样返回同一个集合对象 |
| .pth 普通路径行（含点号与相对目录） | 每行一个路径，单个点号代表 .pth 所在的站点目录本身 | 相对行相对 .pth 所在目录解析为绝对路径而非相对当前工作目录，经绝对路径规范化后追加到 sys.path 末尾 |
| 不存在的路径行与顶格井号注释、空白行规则 | 注释要求首字符就是井号，空行或纯空白行直接跳过 | 不存在路径因存在性检查失败而不加入 sys.path；带前导空格的井号行不被识别为注释而是按路径处理 |
| 顶格 import 加空格或制表符的可执行行 | 不当作路径处理，而是整行作为 Python 代码交给 exec 执行 | 必须顶格且 import 后紧跟空格或制表符，前导空格让它退化为普通路径行；from 导入语句同样按路径处理 |
| 关于 .pth 文件后缀筛选与文件名排序规则 | 只处理目录直属且后缀为 .pth、文件名不以点开头的文件 | 按文件名字典序升序逐个处理，不递归子目录；内容先按带签名 UTF-8 解码支持 BOM，失败再回退到区域编码 |
| 可执行行异常时的内部捕获与文件剩余行截断 | 在 addpackage 内捕获异常并写错误说明到 stderr 流 | 向 stderr 输出出错行号、异常回溯和剩余行被忽略提示后中断当前 .pth 剩余行，后续其它 .pth 文件仍照常处理 |

## CI 沙盒挂载插件 .pth 目录与幂等初始化

假设你在维护一套内部自动化工具链，插件代码和公共封装模块分别存放在仓库外的两个目录里，测试流水线希望在不改动虚拟环境 site-packages、也不永久污染 CI 镜像的前提下，把这两个目录接入当前 Python 进程，并让插件自带的初始化钩子只在首次接入时生效一次。常见替代方案是自己写循环解析配置文件再逐行 append 到 `sys.path`，但这样容易漏掉去重、空行和相对路径规范化细节。改用 Python 原生 .pth 配合 `site.addsitedir`，可以直接复用解释器自带的解析与存在性过滤语义，同时让同一份目录清单在本地调试和 CI 容器里保持一致结构。预期结果是：调用后相对子目录解析到插件根目录下、外部绝对目录照常可用，插件模块可以正常导入，而重复挂载不会把钩子执行两次。这里还要把 .pth 挂载与 PYTHONPATH 环境变量区分开：PYTHONPATH 只在解释器启动时由初始化流程读取一次，而 addsitedir 是运行期显式调用，适合在测试运行器内部按需挂载多个相互隔离的插件包。

具体操作可以分成准备素材、执行挂载、核验状态三步。准备阶段在受控的站点目录里写好一份 .pth：注释井号顶格放在第一字符，普通路径行只写相对子目录名或完整绝对路径，确认相对路径基准是该 .pth 所在目录而非进程当前工作目录，避免在 .pth 里写 from 导入语句或缩进 import 行。挂载阶段先保存原始 `sys.path` 列表副本和当前工作目录快照，在 try 块里调用 `site.addsitedir` 并用显式断言检查返回值与新增路径；如果流程中需要切换工作目录模拟其他任务，也务必把切目录包在内部 try/finally 里及时切回，避免后续相对路径断言受干扰。初始化逻辑不要直接塞进 .pth 代码行做累加计数，而是让代码行调用独立模块中的初始化函数，函数内部用模块级布尔标记判断是否已经跑过首次初始化，把幂等边界收敛到模块作用域。同时注意 `sys.path` 追加位置在列表尾部，如果插件目录与系统已装包存在同名顶层模块，已排在前面或已缓存进 `sys.modules` 的模块会优先命中，必要时应先确认目标模块未被提前导入。

验收与清理阶段决定这套方法能否长期留在 CI 里稳定运行。验收时不要只看调用有没有抛异常，因为本机实测可执行行报错时 `addsitedir` 依然正常返回 None，出错 .pth 文件的剩余行会被静默丢弃。可靠断言应当覆盖三点：目标绝对路径在 `sys.path` 中出现且大小写规范化后只有一份、从目标目录导入的模块常量和预期一致、初始化函数的真实业务计数恰好等于预期次数。如果怀疑某行代码执行失败，测试内可以用 `contextlib.redirect_stderr` 接住标准错误并断言包含出错行号和剩余行忽略提示，而不是放任 traceback 污染 CI 日志。收尾必须放在外层 finally：用原始快照切片赋回 `sys.path`、调用导入缓存失效函数、按名字移除测试专用模块的 `sys.modules` 缓存，最后退出临时目录上下文后再确认磁盘临时目录已被删除，确保连续跑几十次测试结果完全可重复。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import importlib
import os
import site
import sys
import tempfile

TEST_MODS = {
    'pthmod_a',
    'pthmod_b',
    'pth_mark_mod',
    'guard_once_mod',
}

orig_path = list(sys.path)
orig_cwd = os.getcwd()
results = {}
td_seen = None


def write_text(path, text):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)


try:
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
        td_seen = td
        sitedir = os.path.join(td, 'site_one')
        rel_sub = os.path.join(sitedir, 'rel_sub')
        abs_sub = os.path.join(td, 'outside_abs')
        other_cwd = os.path.join(td, 'other_cwd')
        os.makedirs(rel_sub)
        os.makedirs(abs_sub)
        os.makedirs(other_cwd)

        write_text(os.path.join(rel_sub, 'pthmod_a.py'), "VALUE = 'REL_A'\n")
        write_text(os.path.join(abs_sub, 'pthmod_b.py'), "VALUE = 'ABS_B'\n")
        write_text(os.path.join(rel_sub, 'pth_mark_mod.py'), "LOG = []\n")

        pth_file = os.path.join(sitedir, 'demo.pth')
        pth_body = '\n'.join([
            '# leading hash comment',
            '',
            '.',
            'rel_sub',
            'nonexistent_dir_abc_xyz_0913',
            abs_sub,
            'import pth_mark_mod; pth_mark_mod.LOG.append("ran_import_line")',
            '',
        ]) + '\n'
        write_text(pth_file, pth_body)

        try:
            try:
                os.chdir(other_cwd)
                ret1 = site.addsitedir(sitedir)
                results['addsitedir_returns_none_by_default'] = (ret1 is None)
            except Exception:
                results['addsitedir_returns_none_by_default'] = False

            try:
                sd_abs = os.path.abspath(sitedir)
                cnt = sum(1 for p in sys.path if os.path.abspath(p) == sd_abs)
                results['sitedir_and_dot_added_once'] = (cnt == 1 and sd_abs in sys.path)
            except Exception:
                results['sitedir_and_dot_added_once'] = False

            try:
                rel_abs = os.path.abspath(rel_sub)
                wrong_cwd_rel = os.path.abspath(os.path.join(other_cwd, 'rel_sub'))
                results['relative_pth_entries_resolve_to_sitedir'] = (
                    rel_abs in sys.path
                    and os.path.isabs(rel_abs)
                    and wrong_cwd_rel not in sys.path
                )
            except Exception:
                results['relative_pth_entries_resolve_to_sitedir'] = False

            try:
                results['abs_entry_added_and_nonexistent_skipped'] = (
                    os.path.abspath(abs_sub) in sys.path
                    and os.path.join(sitedir, 'nonexistent_dir_abc_xyz_0913') not in sys.path
                )
            except Exception:
                results['abs_entry_added_and_nonexistent_skipped'] = False

            try:
                import pthmod_a
                import pthmod_b
                results['pth_paths_make_modules_importable'] = (
                    pthmod_a.VALUE == 'REL_A' and pthmod_b.VALUE == 'ABS_B'
                )
            except Exception:
                results['pth_paths_make_modules_importable'] = False

            try:
                import pth_mark_mod
                results['import_line_exec_runs_once_first_call'] = (
                    pth_mark_mod.LOG == ['ran_import_line']
                )
            except Exception:
                results['import_line_exec_runs_once_first_call'] = False

            try:
                path_before_second = list(sys.path)
                site.addsitedir(sitedir)
                results['repeat_addsitedir_dedups_path_reexecs_line'] = (
                    sys.path == path_before_second
                    and pth_mark_mod.LOG == ['ran_import_line', 'ran_import_line']
                )
            except Exception:
                results['repeat_addsitedir_dedups_path_reexecs_line'] = False
        finally:
            os.chdir(orig_cwd)

        guard_site = os.path.join(td, 'guard_site')
        guard_mod_dir = os.path.join(guard_site, 'rel_guard_dir')
        os.makedirs(guard_mod_dir)
        guard_src = (
            "CALLS = 0\n"
            "INIT_COUNT = 0\n"
            "READY = False\n"
            "def bump():\n"
            "    global CALLS, INIT_COUNT, READY\n"
            "    CALLS += 1\n"
            "    if not READY:\n"
            "        READY = True\n"
            "        INIT_COUNT += 1\n"
            "        return 'init_once'\n"
            "    return 'already_ready'\n"
        )
        write_text(os.path.join(guard_mod_dir, 'guard_once_mod.py'), guard_src)
        write_text(
            os.path.join(guard_site, 'g.pth'),
            'rel_guard_dir\nimport guard_once_mod; guard_once_mod.bump()\n',
        )
        try:
            site.addsitedir(guard_site)
            site.addsitedir(guard_site)
            import guard_once_mod
            results['module_level_guard_makes_init_idempotent'] = (
                guard_once_mod.CALLS == 2 and guard_once_mod.INIT_COUNT == 1
            )
        except Exception:
            results['module_level_guard_makes_init_idempotent'] = False

        try:
            from_site = os.path.join(td, 'from_site')
            os.makedirs(from_site)
            write_text(
                os.path.join(from_site, 'c.pth'),
                '#comment\n   \n\nfrom os import path\n# import site\n',
            )
            before_fs = list(sys.path)
            site.addsitedir(from_site)
            added_fs = [p for p in sys.path if p not in before_fs]
            results['comment_blank_and_from_lines_ignored'] = (
                len(added_fs) == 1
                and os.path.normcase(added_fs[0]) == os.path.normcase(from_site)
            )
        except Exception:
            results['comment_blank_and_from_lines_ignored'] = False
finally:
    sys.path[:] = orig_path
    os.chdir(orig_cwd)
    importlib.invalidate_caches()
    for mod_name in list(sys.modules):
        if mod_name in TEST_MODS:
            del sys.modules[mod_name]

try:
    results['finally_cleanup_restores_path_and_modules'] = (
        sys.path == orig_path
        and os.getcwd() == orig_cwd
        and td_seen is not None
        and not os.path.exists(td_seen)
        and all(m not in sys.modules for m in TEST_MODS)
    )
except Exception:
    results['finally_cleanup_restores_path_and_modules'] = False

keys = [
    'addsitedir_returns_none_by_default',
    'sitedir_and_dot_added_once',
    'relative_pth_entries_resolve_to_sitedir',
    'abs_entry_added_and_nonexistent_skipped',
    'pth_paths_make_modules_importable',
    'import_line_exec_runs_once_first_call',
    'repeat_addsitedir_dedups_path_reexecs_line',
    'module_level_guard_makes_init_idempotent',
    'comment_blank_and_from_lines_ignored',
    'finally_cleanup_restores_path_and_modules',
]
failed = [k for k in keys if results.get(k) is not True]
if failed:
    raise AssertionError('failed checks: ' + repr(failed))
for k in keys:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
addsitedir_returns_none_by_default=true
sitedir_and_dot_added_once=true
relative_pth_entries_resolve_to_sitedir=true
abs_entry_added_and_nonexistent_skipped=true
pth_paths_make_modules_importable=true
import_line_exec_runs_once_first_call=true
repeat_addsitedir_dedups_path_reexecs_line=true
module_level_guard_makes_init_idempotent=true
comment_blank_and_from_lines_ignored=true
finally_cleanup_restores_path_and_modules=true
```

![Python addsitedir 与 .pth 实测：路径解析与代码重执行 终端实测输出截图](/images/python-site-addsitedir-pth-path-and-import-output.png)

先看函数返回与基础路径规则。`addsitedir_returns_none_by_default=true` 确认默认调用形式下 `site.addsitedir` 返回值是 `None`，这一点从返回值上看不到任何新增信息，因为所有效果都是原地修改 `sys.path`。`sitedir_and_dot_added_once=true` 揭示了源码里一个常被忽略的顺序：函数在扫描 .pth 之前先把 sitedir 自身通过 makepath 规范化后加入 `sys.path`，而 .pth 里再写一行点号解析出的还是同一个绝对路径，两者按 normcase 去重后只保留一份。`relative_pth_entries_resolve_to_sitedir=true` 特意在调用前把工作目录切到了临时目录下的另一个子目录，结果 rel_sub 依然解析为站点目录下的绝对路径而没有跑到当前工作目录下，这对应源码里的 makepath 拼接逻辑而非 os.getcwd。`abs_entry_added_and_nonexistent_skipped=true` 则同时验证了显式绝对路径正常入列和不存在的 nonexistent_dir_abc_xyz_0913 被存在性检查过滤掉。

再看导入效果与核心可执行行行为。`pth_paths_make_modules_importable=true` 说明挂在相对子目录 rel_sub 里的模块与挂在站点目录外部绝对目录 abs_sub 里的模块都能被正常 import，且读取到的模块常量分别为预期字符串，证明相对与绝对两种条目最终都只是 `sys.path` 里普通的绝对路径项。这也解释了为什么测试脚本在挂载前特意切到别的子目录仍然能导入成功：只要 sitedir 传对，相对行落点就不会随工作目录漂移。`import_line_exec_runs_once_first_call=true` 验证第一次调用 addsitedir 后测试模块里的日志列表恰好是只含一条记录 ran_import_line 的列表，说明以 import 空格开头的整行确实被 exec 执行并访问到了已可导入的测试模块；脚本把追加日志的语句与 import 写在同一行用分号隔开，正是 .pth 可执行行最常见的单行写法。

最关键的是第二条调用带来的对比结果：`repeat_addsitedir_dedups_path_reexecs_line=true` 同时断言了第二次调用前后 `sys.path` 列表完全相等（长度不变且顺序不变）以及同一个日志列表变成包含两条相同元素的列表。原因在于源码里 known_paths 默认从当前 `sys.path` 现有项重建规范化集合，路径追加前检查规范化键不在集合里才 append，所以路径被去重；而 import 分支位于路径判断之前，只要行前缀匹配就直接 exec 然后 continue，完全不查 known_paths，因此每次调用都会重跑。`module_level_guard_makes_init_idempotent=true` 给出了工程解法：被导入模块内部维护一个模块级布尔标记和两个计数器，两次调用后代码行入口函数的调用计数是 2 而真正执行初始化的计数仍是 1。把幂等责任放在模块内部，而不是指望调用者永远只调一次 addsitedir，才能同时兼容启动脚本重复加载和测试夹具反复挂载两种场景。

最后两条关注忽略规则与收尾安全。`comment_blank_and_from_lines_ignored=true` 的检查结果很有代表性：它断言该测试站点目录调用后新增的 `sys.path` 项总数恰好只有站点目录自身这一条，也就是说 .pth 里的顶格井号注释、纯空白行、以及 `from os import path` 这行既没有触发代码执行，也没有贡献任何业务路径项——因为 from 行不匹配 import 前缀，被当成路径拼接后目录不存在而跳过；另一个井号后紧跟 import 的注释行同样被首字符井号规则忽略。`finally_cleanup_restores_path_and_modules=true` 确认退出临时目录上下文后 `sys.path` 与初始快照逐元素一致、当前工作目录回到原位、所有测试模块名都已从 `sys.modules` 移除、临时目录在磁盘上不再存在。这套清理顺序很重要：先恢复路径再清缓存，并在离开临时目录上下文之后验证目录删除，才能保证多轮运行互不干扰。

## 常见报错与排查对照

实际把 .pth 与 addsitedir 用在插件加载、测试隔离或本地工具链里时，问题往往表现为「路径好像没生效」或「日志多打了一遍」，而且很多错误根本不会向外抛异常。下面这张表汇总了本机实测中最典型的现象、对应源码原因与可直接落地的处理办法，方便对照排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 addsitedir 有返回值可直接拿路径列表 | 默认 known_paths 参数为空时函数内部把返回值重置回 None | 不要接收返回值当列表用，直接读取并比对修改后的 `sys.path` |
| .pth 里的相对目录跑到了当前工作目录下查找 | 误以为相对行按进程当前工作目录解析 | 源码按 sitedir 拼接相对行，只有目录不存在才会被跳过 |
| 期望第二次 addsitedir 不重复执行初始化代码 | 路径去重只查 known_paths，import 分支在此之前直接 exec | 只放纯路径行，或在被导入模块顶层加布尔守卫做幂等保护 |
| .pth 写了 from 包导入语句却完全没执行 | 可执行行判定只认 import 加空格或制表符开头 | 改用单行自包含的 import 语句并用分号串联所需操作 |
| import 行前缩进了几个空格结果没执行 | 行首判断未 strip 左侧空白，带空格前缀退化为路径行 | 可执行行必须顶格写，注释井号同理也要放在行首第一字符 |
| 可执行行报错但函数正常返回且后续路径丢失 | 内部捕获异常打印到 stderr 并 break 忽略本文件剩余行 | 检查 stderr 的 Error processing line 行号提示并调整条目顺序 |
| PowerShell 写出的 .pth 首行解析异常或乱码 | Windows PowerShell 5.1 写 UTF-8 默认带 BOM 字节 | 本机按带签名 UTF-8 解码兼容 BOM，跨平台统一用 UTF-8 保存 |
| 重复调用后模块名冲突或 sys.path 残留污染 | 测试脚本未在 finally 中恢复路径与清理模块缓存 | 保存原路径快照并在 finally 切片赋回、invalidate_caches |

## addsitedir 返回值与 .pth 中断去重边界

基础脚本覆盖了常规路径与幂等初始化，进阶脚本进一步核对源码里十条影响排障的分支：显式传入 known_paths 集合时的返回对象、不存在的站点目录先追加自身再返回、普通文件路径通过存在性检查、行首空格与 import 后制表符匹配、.pth 排序与点开头文件跳过、UTF-8 BOM 首行兼容、异常后只中断当前文件、Windows 规范化大小写去重与嵌套 .pth 不递归扫描。测试全部限制在临时目录与内存标记内完成，并在 finally 中恢复解释器状态。

```python
import contextlib
import importlib
import io
import os
import site
import sys
import tempfile

orig_path = list(sys.path)
orig_cwd = os.getcwd()
orig_stderr = sys.stderr
results = {}


def write_text(path, text, binary=False):
    if binary:
        with open(path, 'wb') as f:
            f.write(text)
    else:
        with open(path, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)


def check(name, fn):
    try:
        results[name] = (fn() is True)
    except Exception:
        results[name] = False


try:
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
        sd_kp = os.path.join(td, 'sd_kp')
        os.makedirs(os.path.join(sd_kp, 'sub'))
        write_text(os.path.join(sd_kp, 'k.pth'), 'sub\n')

        def f_known_paths():
            kp = set()
            ret = site.addsitedir(sd_kp, kp)
            ok_items = len(kp) >= 2 and all(isinstance(x, str) and x == os.path.normcase(x) for x in kp)
            return ret is kp and ok_items
        check('explicit_known_paths_set_returned_in_place', f_known_paths)

        def f_missing_sitedir():
            missing_sd = os.path.join(td, 'no_such_sitedir_xyz')
            ret = site.addsitedir(missing_sd)
            abs_missing = os.path.abspath(missing_sd)
            return ret is None and abs_missing in sys.path and not os.path.exists(missing_sd)
        check('missing_sitedir_itself_still_appended', f_missing_sitedir)

        sd_file = os.path.join(td, 'sd_file')
        os.makedirs(sd_file)
        write_text(os.path.join(sd_file, 'plain.txt'), 'not a directory\n')
        write_text(os.path.join(sd_file, 'f.pth'), 'plain.txt\n')

        def f_file_entry():
            site.addsitedir(sd_file)
            file_entry = os.path.join(sd_file, 'plain.txt')
            return (
                file_entry in sys.path
                and os.path.isfile(file_entry)
                and not os.path.isdir(file_entry)
            )
        check('regular_file_entry_passes_exists_check', f_file_entry)

        mod_dir = os.path.join(td, 'mod_dir')
        os.makedirs(mod_dir)
        write_text(
            os.path.join(mod_dir, 'pth_from_mod_0913.py'),
            "import sys\nsys._dt_from_exec_0913 = True\nMARK = 'from_mod'\n",
        )
        sd_lead = os.path.join(td, 'sd_lead')
        os.makedirs(sd_lead)
        write_text(
            os.path.join(sd_lead, 'lead.pth'),
            '\n'.join([
                ' import sys; sys._dt_lead_0913 = 1',
                'from pth_from_mod_0913 import MARK',
            ]) + '\n',
        )

        def f_lead_from():
            sys.path.insert(0, mod_dir)
            try:
                site.addsitedir(sd_lead)
                importlib.invalidate_caches()
                return (
                    not hasattr(sys, '_dt_lead_0913')
                    and not hasattr(sys, '_dt_from_exec_0913')
                    and 'pth_from_mod_0913' not in sys.modules
                )
            finally:
                sys.path.remove(mod_dir)
                importlib.invalidate_caches()
        check('leading_space_and_from_lines_treated_as_paths', f_lead_from)

        sd_tab = os.path.join(td, 'sd_tab')
        os.makedirs(sd_tab)
        write_text(
            os.path.join(sd_tab, 'tab.pth'),
            'import' + chr(9) + 'sys; sys._dt_tab_0913 = 42\n',
        )

        def f_tab_exec():
            site.addsitedir(sd_tab)
            return getattr(sys, '_dt_tab_0913', None) == 42
        check('import_tab_prefix_line_is_executed', f_tab_exec)

        sd_sort = os.path.join(td, 'sd_sort')
        os.makedirs(os.path.join(sd_sort, 'dir_a'))
        os.makedirs(os.path.join(sd_sort, 'dir_b'))
        os.makedirs(os.path.join(sd_sort, 'dir_dot'))
        write_text(os.path.join(sd_sort, 'b_second.pth'), 'dir_b\n')
        write_text(os.path.join(sd_sort, 'a_first.pth'), 'dir_a\n')
        write_text(os.path.join(sd_sort, '.hidden.pth'), 'dir_dot\n')

        def f_sorted_dot():
            site.addsitedir(sd_sort)
            ia = sys.path.index(os.path.join(sd_sort, 'dir_a'))
            ib = sys.path.index(os.path.join(sd_sort, 'dir_b'))
            dot_path = os.path.join(sd_sort, 'dir_dot')
            return ia < ib and dot_path not in sys.path
        check('sorted_pth_order_and_dotfile_skipped', f_sorted_dot)

        sd_bom = os.path.join(td, 'sd_bom')
        os.makedirs(os.path.join(sd_bom, 'bomdir'))
        write_text(
            os.path.join(sd_bom, 'bom.pth'),
            b'\xef\xbb\xbfbomdir\n',
            binary=True,
        )

        def f_bom():
            site.addsitedir(sd_bom)
            bom_abs = os.path.join(sd_bom, 'bomdir')
            bom_char = chr(0xFEFF)
            return bom_abs in sys.path and not any(p.startswith(bom_char) for p in sys.path)
        check('utf8_bom_pth_first_line_parsed_cleanly', f_bom)

        sd_err = os.path.join(td, 'sd_err')
        os.makedirs(os.path.join(sd_err, 'before_dir'))
        os.makedirs(os.path.join(sd_err, 'after_dir'))
        os.makedirs(os.path.join(sd_err, 'z_dir'))
        write_text(
            os.path.join(sd_err, 'a_err.pth'),
            'before_dir\nimport nonexistent_pth_pkg_0913_xyz\nafter_dir\n',
        )
        write_text(os.path.join(sd_err, 'z_ok.pth'), 'z_dir\n')

        def f_err_line():
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                ret = site.addsitedir(sd_err)
            err = buf.getvalue()
            return (
                ret is None
                and sys.stderr is orig_stderr
                and 'Error processing line 2' in err
                and 'Remainder of file ignored' in err
                and 'ModuleNotFoundError' in err
                and os.path.join(sd_err, 'before_dir') in sys.path
                and os.path.join(sd_err, 'after_dir') not in sys.path
                and os.path.join(sd_err, 'z_dir') in sys.path
            )
        check('error_line_skips_rest_of_only_that_pth', f_err_line)

        sd_case = os.path.join(td, 'sd_case')
        os.makedirs(os.path.join(sd_case, 'rel_case'))
        write_text(os.path.join(sd_case, 'case.pth'), 'rel_case\nREL_CASE\n')

        def f_case():
            site.addsitedir(sd_case)
            rel_target = os.path.join(sd_case, 'rel_case')
            matches = [
                p for p in sys.path
                if os.path.normcase(os.path.abspath(p)) == os.path.normcase(rel_target)
            ]
            expected_matches = 1 if os.path.normcase('rel_case') == os.path.normcase('REL_CASE') else 2
            return len(matches) == expected_matches
        check('normcase_case_variants_not_duplicated', f_case)

        sd_nest = os.path.join(td, 'sd_nest')
        nested = os.path.join(sd_nest, 'nested')
        os.makedirs(os.path.join(nested, 'inner_dir'))
        write_text(os.path.join(nested, 'inner.pth'), 'inner_dir\n')

        def f_nested():
            site.addsitedir(sd_nest)
            inner_abs = os.path.join(nested, 'inner_dir')
            inner_not_added = inner_abs not in sys.path
            site.addsitedir(nested)
            return inner_not_added and (inner_abs in sys.path)
        check('nested_pth_not_scanned_by_parent', f_nested)
finally:
    sys.path[:] = orig_path
    os.chdir(orig_cwd)
    sys.stderr = orig_stderr
    for attr in ('_dt_lead_0913', '_dt_tab_0913', '_dt_from_exec_0913'):
        if hasattr(sys, attr):
            delattr(sys, attr)
    sys.modules.pop('pth_from_mod_0913', None)
    importlib.invalidate_caches()

keys = [
    'explicit_known_paths_set_returned_in_place',
    'missing_sitedir_itself_still_appended',
    'regular_file_entry_passes_exists_check',
    'leading_space_and_from_lines_treated_as_paths',
    'import_tab_prefix_line_is_executed',
    'sorted_pth_order_and_dotfile_skipped',
    'utf8_bom_pth_first_line_parsed_cleanly',
    'error_line_skips_rest_of_only_that_pth',
    'normcase_case_variants_not_duplicated',
    'nested_pth_not_scanned_by_parent',
]
failed = [k for k in keys if results.get(k) is not True]
if failed:
    raise AssertionError('failed checks: ' + repr(failed))
for k in keys:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
explicit_known_paths_set_returned_in_place=true
missing_sitedir_itself_still_appended=true
regular_file_entry_passes_exists_check=true
leading_space_and_from_lines_treated_as_paths=true
import_tab_prefix_line_is_executed=true
sorted_pth_order_and_dotfile_skipped=true
utf8_bom_pth_first_line_parsed_cleanly=true
error_line_skips_rest_of_only_that_pth=true
normcase_case_variants_not_duplicated=true
nested_pth_not_scanned_by_parent=true
```

先看参数与存在性判断的反直觉组合。`explicit_known_paths_set_returned_in_place=true` 验证当调用者显式传入一个空集合作为 known_paths 时，函数返回的就是传入的同一个集合对象，且集合里装的都是经 os.path.normcase 处理后的字符串键；源码里用 reset 标志区分默认 None 与外部集合，默认调用退出前把 known_paths 重置为 None 再返回，这就是默认返回 None 而显式传集合返回集合的根因。`missing_sitedir_itself_still_appended=true` 展示了一个非常容易误判的边界：传入根本不存在的站点目录时函数依然返回 None 不报错，但目标绝对路径已经出现在 `sys.path` 里——因为源码先执行 sys.path.append(sitedir)，之后才调用 os.listdir 并用 try 捕获 OSError 静默返回，这与 .pth 内部路径行先检查 os.path.exists 再追加的顺序完全相反。

再看文件类型与行首匹配的字面严格性。`regular_file_entry_passes_exists_check=true` 证明 .pth 路径行里的存在性判断用的是 `os.path.exists` 而不是 `os.path.isdir`，因此把站点目录里的普通文本文件相对路径写进 .pth 也会被追加进 `sys.path`（虽然它是个文件而不是目录，导入器不会把它当包目录扫描）。`leading_space_and_from_lines_treated_as_paths=true` 用带顶层副作用标记的真实测试模块做了验证：.pth 里前导空格的 import 语句与 from 导入语句都没有执行，模块没有进入 `sys.modules`，`sys` 上的测试属性也不存在，原因正是源码 startswith 元组只匹配顶格的 import 空格与 import 制表符两个前缀，且匹配前没有先做 strip。与之对照 `import_tab_prefix_line_is_executed=true` 说明 import 后面紧跟制表符且整体顶格时是明确允许的第二种前缀，测试里用 chr(9) 构造该行后标记值被正确设为 42。行首空白对注释的影响同理：井号不在第一个字符就不会命中 `line.startswith("#")`，只会退化成不存在的路径行。

接着看文件级组织规则。`sorted_pth_order_and_dotfile_skipped=true` 同时确认了两个源码过滤条件：目录直属的 .pth 文件先经 sorted 按文件名升序排列再逐个调用 addpackage，所以 a_first.pth 里的路径在 `sys.path` 中的索引小于 b_second.pth；而以点号开头的 .hidden.pth 在 `not name.startswith(".")` 这一步就被过滤掉，它声明的路径根本没有进入 `sys.path`（此外源码 addpackage 还会跳过带系统隐藏属性的 .pth 文件）。`utf8_bom_pth_first_line_parsed_cleanly=true` 验证了开头三个字节为 BOM 的 .pth 文件第一行目录仍被准确识别并加入，且 `sys.path` 中没有任何以 U+FEFF 字符开头的脏路径——源码使用 utf-8-sig 解码并在 UnicodeDecodeError 时回退到区域编码，源码注释还专门解释了兼容 Windows PowerShell 写 UTF-8 BOM 的动机。嵌套规则方面，`nested_pth_not_scanned_by_parent=true` 验证 addpackage 只对传入目录做非递归 os.listdir，子目录里的 inner.pth 在扫描父目录时完全不生效，直到显式对该子目录再调一次 addsitedir 才把内部路径加进去。

最后看错误中断与跨平台去重这两个生产排障关键点。`error_line_skips_rest_of_only_that_pth=true` 用 contextlib.redirect_stderr 捕获了内部输出并断言外层 `sys.stderr` 对象完好复原：addsitedir 本身没有抛异常且返回 None，捕获到的文本里同时包含出错行号提示 Error processing line 2、模块未找到异常名 ModuleNotFoundError 以及 Remainder of file ignored；文件第 1 行的目录在报错前已加入 `sys.path`，第 3 行的目录因 break 被跳过没有加入，而同目录按文件名排在后面的 z_ok.pth 仍然正常处理并加入了它的目录。也就是说「本文件剩余行作废，其它 .pth 文件继续」，在 CI 里看到函数正常返回绝不能等同于 .pth 全部生效。`normcase_case_variants_not_duplicated=true` 则验证在 Windows 上 .pth 同时写大小写不同但指向同一目录的两行时，normcase 把两者都归一为小写键，只会在 `sys.path` 中保留一个匹配项；所有断言结束后外层 finally 统一恢复 `sys.path`、删除测试写入 `sys` 的属性并清理导入缓存。

## 注意事项与适用边界

- site.addsitedir 默认返回 None 并原地追加到 `sys.path` 末尾，若希望模块优先被搜到应考虑插入位置或调整顺序，不要假设它会插到 `sys.path` 最前面遮蔽已有同名包。
- 可执行 import 行每次调用 addsitedir 都会重新 exec，且按整行执行不支持跨物理行，需要多步逻辑时写成单行 import 模块加分号调用该模块的幂等函数，不要在 .pth 里堆复杂业务代码。
- 可执行行异常不会向调用者抛出，只会往 stderr 打印并中断当前 .pth 剩余行；自动化脚本里应像进阶测试那样重定向 stderr 断言关键提示，同时检查后续目录是否确实入列。
- 本机为 Windows Python 3.13.10，normcase 会把路径转小写实现大小写不敏感去重；在大小写敏感的 POSIX 文件系统上 normcase 行为不同，跨平台脚本不要依赖大小写变体路径去重。

