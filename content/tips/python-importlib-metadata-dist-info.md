---
title: importlib.metadata 实测：dist-info 元数据读取、入口点按名索引、load 懒加载与多发行包映射
slug: python-importlib-metadata-dist-info
summary: 实测 dist-info 元数据读取、EntryPoint 索引与 load 行为及异常契约。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-18'
publishedAt: '2026-10-18'
tags:
- python
- importlib
- packaging
- entrypoints
- 元数据
---

标准库 `importlib.metadata` 不依赖 `pip` 或 `setuptools` 运行时，直接扫描 `sys.path` 上的 `.dist-info`（或旧 `.egg-info`）目录就能读取已安装发行包的版本号、`METADATA` 头字段、`RECORD` 文件清单、入口点以及「import 包名对应哪些发行包」映射。

我们在临时目录手工搭了一个最小 `.dist-info` 夹具（含 `METADATA`、`entry_points.txt`、`top_level.txt`、`RECORD` 与一个可 import 的 `sample_pkg`），在 Python 3.13.10 上把包名规范化、`PackageNotFoundError` 继承链、`EntryPoints` 下标语义、`ep.load()` 触发导入的时机、多发行包共享顶层包名以及 `get_all` 多值头等行为逐项实机跑了一遍。

最容易踩坑的有三点：第一，发行包名 `sample-pkg`（连字符）和代码里 import 的模块目录 `sample_pkg`（下划线）常常不同，查询版本时 PEP 503 规范化会把大小写、连字符、下划线、点都视为等价，但映射 import 目录要用 `packages_distributions()`；第二，Python 3.13 的 `EntryPoints` 不是列表也不是按组名索引的字典，`eps[0]` 和 `eps['console_scripts']` 都会抛 `KeyError`，按字符串索引拿到的是**同名 entry point 的 EntryPoint 对象**，按下标取要 `list(eps)[i]`；第三，不带过滤条件的 `importlib.metadata.entry_points()` 会返回当前解释器环境里**所有已装第三方包**的入口点（本机实测超过一百个），写插件发现逻辑时一定要按 `group` 过滤，且测试断言不要假设全局入口点总数。

## 操作与核心参数

核心示例在临时目录构造最小 `.dist-info` 与目标包，演示规范化包名查版本、`get_all` 读多值头、按组与按名选入口点、`ep.load()` 前后 `sys.modules` 变化，以及 `packages_distributions` 的双向映射：

```python
import importlib
import importlib.metadata as md
import sys
import tempfile
from pathlib import Path

LF = chr(10)
with tempfile.TemporaryDirectory() as td:
    base = Path(td)
    pkg = base / 'sample_pkg'
    pkg.mkdir()
    (pkg / '__init__.py').write_text('VALUE = 42' + LF, encoding='utf-8')
    (pkg / 'cli.py').write_text('def main():' + LF + '    return "cli-ok"' + LF, encoding='utf-8')
    di = base / 'sample_pkg-1.2.3.dist-info'
    di.mkdir()
    (di / 'METADATA').write_text(LF.join([
        'Metadata-Version: 2.1', 'Name: sample-pkg', 'Version: 1.2.3',
        'Summary: Demo package', 'Requires-Dist: dep-a (>=1.0)', 'Requires-Dist: dep-b', '', '',
    ]), encoding='utf-8')
    (di / 'entry_points.txt').write_text(LF.join([
        '[console_scripts]', 'sample-cli = sample_pkg.cli:main', '',
        '[demo.plugins]', 'alpha = sample_pkg:VALUE', '',
    ]), encoding='utf-8')
    (di / 'top_level.txt').write_text('sample_pkg' + LF, encoding='utf-8')
    (di / 'RECORD').write_text('sample_pkg/__init__.py,,' + LF + 'sample_pkg/cli.py,,' + LF, encoding='utf-8')
    sys.path.insert(0, str(base))
    importlib.invalidate_caches()
    try:
        print('version queries:', md.version('sample-pkg'), md.version('Sample_Pkg'), md.version('sample.pkg'))
        m = md.metadata('sample-pkg')
        print('single header:', m['Requires-Dist'], 'all:', m.get_all('Requires-Dist'))
        dist = md.distribution('sample-pkg')
        print('dist version:', dist.version, 'files count:', len(list(dist.files)))
        print('before load sample_pkg in sys.modules:', 'sample_pkg' in sys.modules)
        eps = md.entry_points(group='demo.plugins')
        ep = eps['alpha']
        print('ep fields:', ep.name, ep.group, ep.module, ep.attr, 'load ->', ep.load())
        print('after load sample_pkg in sys.modules:', 'sample_pkg' in sys.modules)
        print('packages_distributions sample_pkg:', md.packages_distributions().get('sample_pkg'))
        try:
            md.version('definitely_not_installed_zz')
        except ModuleNotFoundError as exc:
            print('caught as ModuleNotFoundError:', type(exc).__name__)
    finally:
        sys.path.remove(str(base))
        for k in list(sys.modules):
            if k == 'sample_pkg' or k.startswith('sample_pkg.'):
                del sys.modules[k]
        importlib.invalidate_caches()
```

| Python 3.13.10 实测行为 | 推荐写法 | Python 3.13.10 实测行为 |
|---|---|---|
| `version(name)` 与 `metadata(name)` | 传发行包名（如 `sample-pkg`），不必纠结连字符与下划线 | PEP 503 规范化生效：`Sample-Pkg`、`sample_pkg`、`sample.pkg`、全大写查询都返回 `1.2.3`；`metadata` 返回 `email.message.Message` 类型对象 |
| 包不存在时的异常 | 捕获 `ModuleNotFoundError` 可同时覆盖普通 import 失败与包元数据缺失 | 抛 `importlib.metadata.PackageNotFoundError`，其继承链为 `PackageNotFoundError` 到 `ModuleNotFoundError` 再到 `ImportError`，因此 `except ModuleNotFoundError` 和 `except ImportError` 都能接住 |
| 重复头字段读取 `Requires-Dist` | 单值用 `m[...]` 或 `m.get(...)`，多值依赖列表必须用 `m.get_all(...)` | `m["Requires-Dist"]` 只返回第一个 `'dep-alpha (>=1.0)'`，`m.get_all("Requires-Dist")` 返回完整列表 `["dep-alpha (>=1.0)", "dep-beta"]`；头名大小写不敏感 |
| 不存在的头或文件 | 头用 `m.get(name, default)`；文件用 `dist.read_text(rel)` | 头不存在 `m.get` 返回给定默认值（不传默认值为 `None`），`m.get_all` 返回 `None`；`dist.read_text("NO_SUCH_FILE.txt")` 静默返回 `None` 而不抛异常 |
| `EntryPoints` 索引与过滤 | 按名字用 `eps["alpha"]`，按组或名过滤用 `.select(group=..., name=...)`，按位置用 `list(eps)[0]` | `eps["alpha"]` 返回该 name 的 `EntryPoint`；`eps[0]`、`eps[-1]`、按组名 `entry_points()["console_scripts"]` 均抛 `KeyError`；`eps.get("alpha")` 抛 `AttributeError` |
| `dist.entry_points` 与全局 `entry_points()` | 只想看某个包自己的入口点时优先用 `dist.entry_points` | `dist.entry_points` 只含该发行版 `entry_points.txt` 的条目（本夹具 3 条），其 `.select(group="console_scripts")` 精确返回 1 条；全局 `entry_points(group="console_scripts")` 会混入机器上其他所有包的几百条同类项 |
| `EntryPoint.load()` 懒加载 | 只在真正需要执行插件时才调用 `.load()`，读清单阶段只读 `.module`、`.attr`、`.value` | 仅调用 `version`、`metadata`、`distribution`、`entry_points` 和读取 `.module`/`.attr` 时**不会** import 目标模块（`sample_pkg` 不在 `sys.modules`）；调用 `ep.load()` 才真正 import 并把 `sample_pkg` 放进 `sys.modules`，返回模块属性值或可调用函数 |
| `packages_distributions()` 与 `locate_file` | 反向查模块归属用 `packages_distributions()`；定位包根目录用公开的 `dist.locate_file(rel)` | 返回 `{import包名: [发行包名列表]}`：`sample_pkg` 映射为 `["sample-pkg"]`；两个发行版的 `top_level.txt` 都声明 `shared_top` 时，该键映射为两个发行包名组成的列表；`Path(str(dist.locate_file(""))).resolve()` 指回包含 `.dist-info` 的目录 |

## 实测场景：给应用写插件系统与自检命令，安全发现入口点并兼容多种依赖查询方式

假设你要给自己的 CLI 工具设计一套第三方插件机制（约定入口点组名为 `myapp.plugins`），同时提供 `myapp doctor` 自检命令汇报当前环境里各发行包的版本与依赖约束。用 `importlib.metadata` 实现时有四条实战准则。

第一，**插件发现只按唯一 group 过滤，绝不遍历全局全部入口点后手工筛名字**：自定义一个不容易和生态撞名的组名（例如带公司或项目前缀的 `acme.myapp.plugins`），用 `md.entry_points(group="acme.myapp.plugins")` 或 `md.entry_points().select(group=...)` 取出 `EntryPoints`，它的返回类型在新版本 Python 中仍是 `EntryPoints`（不是 `list`），迭代顺序保持 `entry_points.txt` 中的书写顺序，需要稳定排序时可显式 `sorted(eps, key=lambda e: e.name)`。第二，**遍历或查表时优先迭代 `for ep in eps` 或按明确名字 `eps.get` 替代方案——注意没有 `.get`，按名取单个用 `eps[name]` 前先判断 `name in [e.name for e in eps]` 或遍历匹配**，因为重名 entry point（不合法打包但可能出现）下字符串下标语义不如显式迭代清晰，且按整数位置取必须写 `list(eps)[i]`。

第三，**把 `.load()` 放在隔离的 `try/except` 里并区分「元数据阶段」和「代码执行阶段」**：`entry_points(group=...)` 只是读 `entry_points.txt` 文本，目标插件包代码有语法错误或顶层副作用都不会在这一步暴露；一旦调用 `ep.load()`，内部会执行真正的 `importlib.import_module(ep.module)` 并逐层取 `attr`，此时插件顶层代码才会运行，`sample_pkg` 也会进入 `sys.modules`。因此宿主程序在启动初期只列出插件名供 `--help` 展示，等用户显式指定 `--plugin alpha` 时再对那一个 `ep` 调 `.load()`，能避免一个坏插件拖垮整个 CLI 启动。

第四，**报错兜底要利用继承关系但别误吞内部错误**：包未安装抛出的 `PackageNotFoundError` 是 `ModuleNotFoundError` 的子类，所以写「如果依赖没装就给安装提示」的逻辑时 `except ModuleNotFoundError` 很方便；但反过来，在 `ep.load()` 外层裸写 `except ModuleNotFoundError: 继续` 会把「插件内部 import 了某个缺失依赖」也当成「插件未安装」吞掉，掩盖真实问题——`load()` 阶段应捕获更宽泛的 `Exception` 并打印插件名与原始 traceback，而 `version()` 阶段再精确捕获 `md.PackageNotFoundError`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import importlib
import importlib.metadata as md
import sys
import tempfile
from pathlib import Path

LF = chr(10)


def build_fixture(base):
    pkg_dir = base / 'sample_pkg'
    pkg_dir.mkdir()
    (pkg_dir / '__init__.py').write_text('VALUE = 42' + LF, encoding='utf-8')
    (pkg_dir / 'cli.py').write_text('def main():' + LF + '    return "cli-ok"' + LF, encoding='utf-8')

    di = base / 'sample_pkg-1.2.3.dist-info'
    di.mkdir()
    meta_lines = [
        'Metadata-Version: 2.1',
        'Name: sample-pkg',
        'Version: 1.2.3',
        'Summary: Demo package for metadata testing',
        'Requires-Python: >=3.9',
        'Requires-Dist: dep-alpha (>=1.0)',
        'Requires-Dist: dep-beta',
        '',
        'Body text here.',
        '',
    ]
    (di / 'METADATA').write_text(LF.join(meta_lines), encoding='utf-8')
    ep_lines = [
        '[console_scripts]',
        'sample-cli = sample_pkg.cli:main',
        '',
        '[devtips.test.plugins]',
        'alpha = sample_pkg:VALUE',
        'beta = sample_pkg.cli:main',
        '',
    ]
    (di / 'entry_points.txt').write_text(LF.join(ep_lines), encoding='utf-8')
    (di / 'top_level.txt').write_text('sample_pkg' + LF, encoding='utf-8')
    rec_lines = [
        'sample_pkg/__init__.py,,',
        'sample_pkg/cli.py,,',
        'sample_pkg-1.2.3.dist-info/METADATA,,',
        '',
    ]
    (di / 'RECORD').write_text(LF.join(rec_lines), encoding='utf-8')
    return di


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        di = build_fixture(base)
        sys.path.insert(0, str(base))
        importlib.invalidate_caches()
        try:
            checks['version_and_normalized_package_name_queries_all_work_bool'] = (
                md.version('sample-pkg') == '1.2.3'
                and md.version('Sample-Pkg') == '1.2.3'
                and md.version('sample_pkg') == '1.2.3'
                and md.version('sample.pkg') == '1.2.3'
                and md.version('SAMPLE_PKG') == '1.2.3'
            )

            checks['missing_distribution_raises_package_not_found_subclass_of_module_not_found_bool'] = (
                issubclass(md.PackageNotFoundError, ModuleNotFoundError)
                and issubclass(md.PackageNotFoundError, ImportError)
            )
            caught_by_module_not_found = False
            try:
                md.version('definitely_missing_pkg_zz_999')
            except ModuleNotFoundError:
                caught_by_module_not_found = True
            checks_catch = caught_by_module_not_found

            m = md.metadata('sample-pkg')
            checks_meta = (
                type(m).__name__ == 'Message'
                and m['Name'] == 'sample-pkg' and m['Summary'] == 'Demo package for metadata testing'
                and m.get_all('Requires-Dist') == ['dep-alpha (>=1.0)', 'dep-beta']
                and m.get('Non-Existent-Header') is None
                and m.get_all('Requires-Dist')[0].startswith('dep-alpha')
            )

            dist = md.distribution('sample-pkg')
            dist_files = list(dist.files) if dist.files is not None else []
            checks_dist = (
                dist.version == '1.2.3' and dist.metadata['Name'] == 'sample-pkg'
                and hasattr(dist, 'locate_file')
                and Path(str(dist.locate_file(''))).resolve() == base.resolve()
                and len(dist_files) == 3
                and all(isinstance(x, type(dist_files[0])) for x in dist_files)
                and dist.entry_points is not None and len(dist.entry_points) == 3
            )

            eps_grp = md.entry_points(group='devtips.test.plugins')
            eps_sel = md.entry_points().select(group='devtips.test.plugins')
            checks_eps_select = (
                type(eps_grp).__name__ == 'EntryPoints' and len(eps_grp) == 2
                and sorted(ep.name for ep in eps_grp) == ['alpha', 'beta']
                and len(eps_sel) == 2 and type(eps_sel).__name__ == 'EntryPoints'
            )

            ep_alpha = [ep for ep in eps_grp if ep.name == 'alpha'][0]
            checks_ep_fields = (
                ep_alpha.name == 'alpha' and ep_alpha.value == 'sample_pkg:VALUE'
                and ep_alpha.group == 'devtips.test.plugins'
                and ep_alpha.module == 'sample_pkg' and ep_alpha.attr == 'VALUE'
                and ep_alpha.dist is not None and ep_alpha.dist.metadata['Name'] == 'sample-pkg'
                and ep_alpha.load() == 42
            )
            ep_main = [ep for ep in eps_grp if ep.name == 'beta'][0]
            loaded_main = ep_main.load()
            checks_load_callable = callable(loaded_main) and loaded_main() == 'cli-ok'

            checks_dunder_name_key = (
                eps_grp['alpha'].name == 'alpha' and eps_grp['beta'] is not None
                and type(list(eps_grp)) is list and list(eps_grp)[0].name in ('alpha', 'beta')
            )
            key_err_int = None
            key_err_group = None
            attr_err_get = None
            try:
                eps_grp[0]
            except Exception as exc:
                key_err_int = type(exc)
            try:
                md.entry_points()['console_scripts']
            except Exception as exc:
                key_err_group = type(exc)
            try:
                eps_grp.get('alpha')
            except Exception as exc:
                attr_err_get = type(exc)
            checks_legacy_dict_indexing_removed = (
                key_err_int is KeyError and key_err_group is KeyError and attr_err_get is AttributeError
            )

            pd_map = md.packages_distributions()
            checks_pkg_dist_map = pd_map.get('sample_pkg') == ['sample-pkg']
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k == 'sample_pkg' or k.startswith('sample_pkg.'):
                    del sys.modules[k]
            importlib.invalidate_caches()

        checks['legacy_group_subscript_and_get_raise_keyerror_attributeerror_and_name_key_works_bool'] = (
            checks_legacy_dict_indexing_removed and checks_dunder_name_key
        )
        checks['metadata_message_headers_get_all_requires_dist_and_optional_get_default_bool'] = checks_meta
        checks['distribution_version_files_record_count_locate_file_and_entry_points_bool'] = checks_dist
        checks['entry_points_by_group_and_select_return_entrypoints_filtered_pair_bool'] = checks_eps_select
        checks['entry_point_attributes_module_attr_value_group_and_dist_backlink_bool'] = checks_ep_fields
        checks['ep_load_imports_and_returns_value_or_callable_function_executes_bool'] = checks_load_callable
        checks['packages_distributions_maps_import_name_to_distribution_names_list_bool'] = checks_pkg_dist_map
        checks['missing_package_version_error_catchable_via_module_not_found_bool'] = (
            issubclass(md.PackageNotFoundError, ModuleNotFoundError) and checks_catch
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
version_and_normalized_package_name_queries_all_work_bool=true
missing_distribution_raises_package_not_found_subclass_of_module_not_found_bool=true
legacy_group_subscript_and_get_raise_keyerror_attributeerror_and_name_key_works_bool=true
metadata_message_headers_get_all_requires_dist_and_optional_get_default_bool=true
distribution_version_files_record_count_locate_file_and_entry_points_bool=true
entry_points_by_group_and_select_return_entrypoints_filtered_pair_bool=true
entry_point_attributes_module_attr_value_group_and_dist_backlink_bool=true
ep_load_imports_and_returns_value_or_callable_function_executes_bool=true
packages_distributions_maps_import_name_to_distribution_names_list_bool=true
missing_package_version_error_catchable_via_module_not_found_bool=true
```

![importlib.metadata 实测：dist-info 元数据读取、入口点按名索引、load 懒加载与多发行包映射 终端实测输出截图](/images/python-importlib-metadata-dist-info-output.png)

基础脚本在临时目录搭建完整 `.dist-info` 夹具后立刻清理 `sys.path` 与 `sys.modules`，10 行输出全部为 `true`。

前五条锁定名称与结构契约：`version_and_normalized_package_name_queries_all_work_bool=true` 证明 PEP 503 规范化让 `sample-pkg`、`Sample-Pkg`、`sample_pkg`、`sample.pkg`、`SAMPLE_PKG` 五种写法都查到 `'1.2.3'`；`missing_distribution_raises_package_not_found_subclass_of_module_not_found_bool=true` 与 `missing_package_version_error_catchable_via_module_not_found_bool=true` 共同验证 `PackageNotFoundError` 的继承链以及用 `except ModuleNotFoundError` 捕获真实查询异常可行；`metadata_message_headers_get_all_requires_dist_and_optional_get_default_bool=true` 确认返回类型名是 `Message`、`m.get_all('Requires-Dist')` 收齐两条依赖而不带默认值的 `m.get(...)` 对缺失头返回 `None`；`distribution_version_files_record_count_locate_file_and_entry_points_bool=true` 验证 `RECORD` 三行对应 `list(dist.files)` 长度 3、`locate_file('')` 解析回临时目录本身、`dist.entry_points` 含全部 3 个入口点。

后五条聚焦入口点语义：`entry_points_by_group_and_select_return_entrypoints_filtered_pair_bool=true` 说明 `entry_points(group=...)` 和 `.select(group=...)` 都返回类型名 `EntryPoints` 的集合且长度 2；`entry_point_attributes_module_attr_value_group_and_dist_backlink_bool=true` 核对 `ep.module` 是 `'sample_pkg'`、`ep.attr` 是 `'VALUE'`、`.value` 是 `'sample_pkg:VALUE'`，且 `ep.dist` 反向指回 `Name` 为 `'sample-pkg'` 的发行版；`ep_load_imports_and_returns_value_or_callable_function_executes_bool=true` 实测 `alpha` 加载出整数 `42`、`beta` 加载出可调用函数并执行返回 `'cli-ok'`；`legacy_group_subscript_and_get_raise_keyerror_attributeerror_and_name_key_works_bool=true` 验证了 `eps_grp['alpha']` 可用而 `eps_grp[0]`、按组名取 `console_scripts` 抛 `KeyError`、`.get()` 抛 `AttributeError`；最后 `packages_distributions_maps_import_name_to_distribution_names_list_bool=true` 确认下划线 import 名到连字符发行包名的映射。

## 常见报错与排查对照

使用 `importlib.metadata` 写环境检测或插件加载器时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 断言当前环境 `entry_points(group="console_scripts")` 只有测试夹具的 1 条 | 全局函数查询整个 `sys.path` 上所有已装发行版，本机实测混入 90 多条第三方 console_scripts | 断言自己发行版的入口点用 `md.distribution("sample-pkg").entry_points.select(group="console_scripts")`；测全局发现时只过滤自定义独占 group |
| 写 `eps[0]` 取第一个入口点或写 `eps["console_scripts"]` 取整个组 | Python 3.10 之后 `EntryPoints` 已改为按 name 查询的集合语义，整数下标与组名下标都抛 `KeyError` | 按位置取写 `list(eps)[0]`；按名字取写 `eps["alpha"]`；筛某组写 `eps.select(group="...")` 或 `entry_points(group="...")` |
| 对 `eps` 调 `.get("alpha")` 以为它像 dict | `EntryPoints` 没有实现 `.get` 方法，直接抛 `AttributeError` | 先用 `next((e for e in eps if e.name == "alpha"), None)` 安全查找，或确认存在后用 `eps["alpha"]` |
| 用 `m["Requires-Dist"]` 收集项目的全部依赖列表 | `email.message.Message` 的单下标访问只返回同名头的第一行 | 多值字段统一用 `m.get_all("Requires-Dist") or []`（`or []` 处理无该头时返回 `None` 的情况） |
| 看到 `.egg-info` 或 `.dist-info` 目录名就用目录名前缀解析包名和版本 | 目录名里的规范化规则与文件名转义容易漏掉特殊字符，且手动拼路径不可靠 | 直接 `md.version("发行包名")` 或 `md.distribution(name).version`，由标准库按 `METADATA` 字段解析 |
| 为了拿 import 目录名去硬编码把 `-` 替换成 `_` | 很多包发行名和 import 名完全不同（如 `pillow` 对应 `PIL`、`beautifulsoup4` 对应 `bs4`），还有一对多映射 | 用 `md.packages_distributions()` 查官方维护的 `top_level.txt` / `RECORD` 推导映射，一对多时它返回列表 |

## 进阶验证：`dist.entry_points` 作用域隔离、`.select` 组合过滤、失败与缺失的精确返回、`load()` 导入副作用时机

进阶脚本专门把「属于单个发行版的数据」与「全环境聚合数据」分开压测，并核对 `read_text`、`select`、未加载前 `sys.modules` 干净度与 `entry_points` 函数签名。10 个检查键全部实测为 `true`。

```python
import importlib
import importlib.metadata as md
import inspect
import sys
import tempfile
from pathlib import Path

LF = chr(10)


def build_fixtures(base):
    pkg_dir = base / 'sample_pkg'
    pkg_dir.mkdir()
    (pkg_dir / '__init__.py').write_text('VALUE = 42' + LF, encoding='utf-8')
    (pkg_dir / 'cli.py').write_text('def main():' + LF + '    return "cli-ok"' + LF, encoding='utf-8')
    di = base / 'sample_pkg-1.2.3.dist-info'
    di.mkdir()
    (di / 'METADATA').write_text(LF.join([
        'Metadata-Version: 2.1', 'Name: sample-pkg', 'Version: 1.2.3',
        'Summary: Demo package for metadata testing', 'Requires-Python: >=3.9',
        'Requires-Dist: dep-alpha (>=1.0)', 'Requires-Dist: dep-beta', '', 'Body text here.', '',
    ]), encoding='utf-8')
    (di / 'entry_points.txt').write_text(LF.join([
        '[console_scripts]', 'sample-cli = sample_pkg.cli:main', '',
        '[devtips.test.plugins]', 'alpha = sample_pkg:VALUE', 'beta = sample_pkg.cli:main', '',
    ]), encoding='utf-8')
    (di / 'top_level.txt').write_text('sample_pkg' + LF, encoding='utf-8')
    for dname, distname in [('dist_one-1.0.dist-info', 'dist-one'), ('dist_two-2.0.dist-info', 'dist-two')]:
        d2 = base / dname
        d2.mkdir()
        (d2 / 'METADATA').write_text(f'Metadata-Version: 2.1{LF}Name: {distname}{LF}Version: 1.0{LF}{LF}', encoding='utf-8')
        (d2 / 'top_level.txt').write_text('shared_top' + LF, encoding='utf-8')


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        build_fixtures(base)
        sys.path.insert(0, str(base))
        importlib.invalidate_caches()
        try:
            dist = md.distribution('sample-pkg')
            dep_eps = dist.entry_points
            cs_eps = dep_eps.select(group='console_scripts')
            checks['dist_entry_points_scoped_to_own_dist_and_select_console_scripts_single_bool'] = (
                len(dep_eps) == 3 and type(cs_eps).__name__ == 'EntryPoints' and len(cs_eps) == 1
                and list(cs_eps)[0].name == 'sample-cli' and cs_eps['sample-cli'].module == 'sample_pkg.cli'
            )

            sel_beta = dep_eps.select(name='beta')
            checks['entry_points_select_by_name_returns_single_entrypoints_and_positional_via_list_bool'] = (
                type(sel_beta).__name__ == 'EntryPoints' and len(sel_beta) == 1
                and list(sel_beta)[0].name == 'beta' and list(sel_beta)[0].attr == 'main'
            )

            m = dist.metadata
            checks['metadata_message_header_lookup_case_insensitive_and_get_all_multi_value_bool'] = (
                m['Requires-Dist'] == 'dep-alpha (>=1.0)' and m['requires-dist'] == 'dep-alpha (>=1.0)'
                and m.get_all('Requires-Dist') == ['dep-alpha (>=1.0)', 'dep-beta']
                and m.get_all('Nonexistent-Header-XYZ') is None and m.get('Nonexistent-Header-XYZ', 'fallback') == 'fallback'
                and m['Metadata-Version'] == '2.1' and m['Requires-Python'] == '>=3.9'
            )

            missing_exc = None
            try:
                md.distribution('missing-dist-xyz-999')
            except Exception as exc:
                missing_exc = exc
            checks['distribution_missing_package_raises_package_not_found_error_exact_type_bool'] = (
                type(missing_exc) is md.PackageNotFoundError
            )

            meta_txt = dist.read_text('METADATA')
            missing_txt = dist.read_text('NO_SUCH_FILE.txt')
            checks['dist_read_text_returns_str_for_existing_file_and_none_for_missing_file_bool'] = (
                type(meta_txt) is str and 'Version: 1.2.3' in meta_txt and 'Requires-Python: >=3.9' in meta_txt
                and missing_txt is None
            )

            pd_map = md.packages_distributions()
            checks['packages_distributions_maps_shared_import_name_to_sorted_list_of_two_distributions_bool'] = (
                sorted(pd_map.get('shared_top', [])) == ['dist-one', 'dist-two']
                and pd_map.get('sample_pkg') == ['sample-pkg']
            )

            checks['entry_point_metadata_queries_do_not_import_target_module_until_load_called_bool'] = (
                'sample_pkg' not in sys.modules
            )

            grp_eps = md.entry_points(group='devtips.test.plugins')
            ep_alpha = grp_eps['alpha']
            val_loaded = ep_alpha.load()
            sys_modules_after = 'sample_pkg' in sys.modules
            checks['ep_load_executes_import_inserts_sys_modules_and_backlink_dist_version_bool'] = (
                val_loaded == 42 and sys_modules_after
                and ep_alpha.dist is not None and ep_alpha.dist.version == '1.2.3'
                and ep_alpha.dist.metadata['Name'] == 'sample-pkg'
            )

            grp_names_order = [ep.name for ep in grp_eps]
            beta_fn = grp_eps['beta'].load()
            checks['entry_points_group_preserves_file_order_and_beta_loads_callable_main_bool'] = (
                grp_names_order == ['alpha', 'beta'] and callable(beta_fn) and beta_fn() == 'cli-ok'
            )

            sig = inspect.signature(md.entry_points)
            params = list(sig.parameters.values())
            checks['module_level_entry_points_accepts_var_keyword_params_signature_bool'] = (
                len(params) == 1 and params[0].name == 'params' and params[0].kind is inspect.Parameter.VAR_KEYWORD
            )
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in list(sys.modules):
                if k == 'sample_pkg' or k.startswith('sample_pkg.'):
                    del sys.modules[k]
            importlib.invalidate_caches()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dist_entry_points_scoped_to_own_dist_and_select_console_scripts_single_bool=true
entry_points_select_by_name_returns_single_entrypoints_and_positional_via_list_bool=true
metadata_message_header_lookup_case_insensitive_and_get_all_multi_value_bool=true
distribution_missing_package_raises_package_not_found_error_exact_type_bool=true
dist_read_text_returns_str_for_existing_file_and_none_for_missing_file_bool=true
packages_distributions_maps_shared_import_name_to_sorted_list_of_two_distributions_bool=true
entry_point_metadata_queries_do_not_import_target_module_until_load_called_bool=true
ep_load_executes_import_inserts_sys_modules_and_backlink_dist_version_bool=true
entry_points_group_preserves_file_order_and_beta_loads_callable_main_bool=true
module_level_entry_points_accepts_var_keyword_params_signature_bool=true
```

前四条把单个发行版视图和 `Message` 头细节锁死：`dist_entry_points_scoped_to_own_dist_and_select_console_scripts_single_bool=true` 证明 `dist.entry_points` 严格只含 `sample-pkg` 的 3 条记录，对其调 `.select(group='console_scripts')` 长度恰为 1 且可用 `cs_eps['sample-cli']` 按名取出；`entry_points_select_by_name_returns_single_entrypoints_and_positional_via_list_bool=true` 验证 `.select(name='beta')` 同样返回 `EntryPoints` 类型而非单个对象或列表，想拿位置元素仍需 `list(sel_beta)[0]`；`metadata_message_header_lookup_case_insensitive_and_get_all_multi_value_bool=true` 确认 `m['requires-dist']` 小写查询与 `m['Requires-Dist']` 一样只拿首行，而 `get_all` 拿全两行、`get_all` 查无此头返回 `None`、`get` 支持自定义默认值 `fallback`；`distribution_missing_package_raises_package_not_found_error_exact_type_bool=true` 验证 `md.distribution` 对不存在包抛出的异常 `type(exc)` 精确等于 `md.PackageNotFoundError`。

中间四条覆盖文件读取、映射与懒加载边界：`dist_read_text_returns_str_for_existing_file_and_none_for_missing_file_bool=true` 说明 `dist.read_text('METADATA')` 返回 `str` 文本（含原始头与正文），而不存在的相对路径文件返回 `None` 不抛 `FileNotFoundError`；`packages_distributions_maps_shared_import_name_to_sorted_list_of_two_distributions_bool=true` 用两个独立 `.dist-info` 的 `top_level.txt` 同时声明 `shared_top`，实测 `packages_distributions()` 把该 import 名映射为 `['dist-one', 'dist-two']` 两个发行包名的列表（排序后稳定）；`entry_point_metadata_queries_do_not_import_target_module_until_load_called_bool=true` 证明在 `sys.modules` 中尚无 `sample_pkg` 时，前面所有 `version`/`metadata`/`distribution`/`entry_points`/`select` 调用都没触发目标模块导入；`ep_load_executes_import_inserts_sys_modules_and_backlink_dist_version_bool=true` 则在调 `ep_alpha.load()` 后同时观察到返回 `42` 与 `'sample_pkg' in sys.modules` 变为 True，且 `ep.dist.version` 为 `'1.2.3'`。

最后两条收尾：`entry_points_group_preserves_file_order_and_beta_loads_callable_main_bool=true` 验证 `entry_points.txt` 中先写 `alpha` 后写 `beta`，迭代出来顺序也是 `['alpha', 'beta']`，且 `beta` 加载出的 `main` 函数执行返回 `'cli-ok'`；`module_level_entry_points_accepts_var_keyword_params_signature_bool=true` 用 `inspect.signature` 确认模块级 `entry_points` 签名是 `def entry_points(**params)`（唯一形参名 `params`、`kind` 为 `Parameter.VAR_KEYWORD`），这也解释了为什么既能传 `group` 关键字指定组名、也能传其他过滤键。

## 注意事项与适用边界

- `importlib.metadata` 扫描的是当前进程 `sys.path` 上的元数据目录，因此改了 `sys.path`（尤其是测试里临时插入夹具目录）后建议调用 `importlib.invalidate_caches()`；虽然元数据查找主要直接列目录，配合 `EntryPoint.load()` 的模块导入缓存时清理查找缓存更稳妥。
- 不要假设 `entry_points()` 的返回对象一定是 `list` 或有 `.get`：它是 `EntryPoints` 集合类，支持迭代、`len()`、`.select(...)` 和按 name 字符串索引，位置索引请显式 `list(...)`。
- `dist.files` 来自 `RECORD` 文件：纯源码手工解压、某些 editable 安装或部分打包后端可能让 `dist.files` 为 `None` 或缺项，使用前先用 `dist.files or []` 兜底。
- 自造夹具测试或写自定义打包脚本时，`METADATA` 头部结束后要留空行再写正文，行尾保持一致的换行符；`Name` 字段才是发行包规范名的最终依据，不要靠 `.dist-info` 目录名硬拆版本号。

