---
title: importlib.reload 与 sys.modules 实测：原地重跑残留、旧引用不更新、pyc 陈旧缓存与半更新现场
slug: python-importlib-reload-sys-modules
summary: 实测 reload 原地更新规则、旧引用残留、sys.modules 与 pyc 缓存陷阱。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-18'
publishedAt: '2026-10-18'
tags:
- python
- importlib
- reload
- sys-modules
- 热重载
---

`importlib.reload(module)` 会在**保留原模块对象**的前提下重新执行模块顶层代码并原地刷新它的命名空间字典，而普通再次 `import` 只查 `sys.modules` 缓存、根本不会重跑模块体。

听起来 reload 像是「让模块变成最新代码」，但我们用带执行日志的临时目录模块在 Python 3.13.10 实测后，发现它有七八个反直觉的边界：旧函数引用和旧类实例不会自动升级、`reload` 不会删除新源码里已删掉的旧属性、模块顶层列表是整体重新赋值而不是原地清空修改、模块中途抛异常会把执行了一半的新变量留在 `__dict__` 里，甚至同秒同字节长度改写源文件会被 `.pyc` 字节码缓存误判成未修改而继续跑旧代码。

这篇文章把 `import` 缓存、`reload` 原地语义、`from mod import x` 的旧绑定、`sys.modules.pop` 重建、`spec_from_file_location` 手动加载为何不能直接 `reload` 以及 `.pyc` 校验条件串成一套可复现的实验。无论你是写开发服务器热重载、插件热更新、交互式 REPL 工作流，还是调试「明明改了代码怎么行为没变」，这些实测结论都能直接解释现象。

## 操作与核心参数

核心示例用顶层写日志统计模块体执行次数，直观对比普通重导入、`reload` 原地刷新、旧函数引用、残留旧属性、`sys.modules` 弹出重导与 `.pyc` 同 mtime 同大小陈旧缓存：

```python
import importlib
import os
import sys
import tempfile
import time
from pathlib import Path

LF = chr(10)
with tempfile.TemporaryDirectory() as td:
    base = Path(td)
    name = 'demo_reload_mod'
    pf = base / (name + '.py')
    logf = base / 'runs.log'

    def write_src(val, bump):
        pf.write_text(
            'VAL = ' + str(val) + LF
            + 'with open(' + repr(str(logf)) + ', "a", encoding="utf-8") as f: f.write("run' + chr(92) + 'n")' + LF
            + 'def calc(x):' + LF + '    return x + ' + str(val) + LF,
            encoding='utf-8',
        )
        t = time.time() + bump
        os.utime(str(pf), (t, t))
        importlib.invalidate_caches()

    sys.path.insert(0, str(base))
    try:
        write_src(10, 10)
        m1 = importlib.import_module(name)
        old_fn = m1.calc
        m_again = importlib.import_module(name)
        print('reimport same obj:', m_again is m1, 'runs so far:', len(logf.read_text().splitlines()))

        write_src(200, 20)
        m2 = importlib.reload(m1)
        print('reload same obj:', m2 is m1, 'VAL:', m2.VAL, 'new calc(1):', m2.calc(1), 'old ref calc(1):', old_fn(1))
        print('runs after reload:', len(logf.read_text().splitlines()))

        sys.modules.pop(name, None)
        m3 = importlib.import_module(name)
        print('after sys.modules pop new obj:', m3 is not m1, 'runs:', len(logf.read_text().splitlines()))
    finally:
        sys.path.remove(str(base))
        sys.modules.pop(name, None)
        importlib.invalidate_caches()
```

| 实测确认的结果 | 代码层面发生了什么 | 实测确认的结果 |
|---|---|---|
| 普通 `import m` / `importlib.import_module(name)` | 先查 `sys.modules[name]`，命中则直接返回已有模块对象，跳过模块体执行 | `m_import_again is m1` 为 True，顶层日志文件行数保持 1，`sys.modules[name]` 仍是同一对象 |
| `importlib.reload(m)` 成功路径 | 校验 `m.__name__` 在 `sys.modules` 中后按模块名重新查找 spec，在**同一个** `m.__dict__` 上重新执行模块代码 | 返回对象 `m2 is m1` 为 True，`m2.__dict__ is 旧字典` 为 True，`sys.modules[name]` 不变；重新赋值的属性与新函数生效 |
| 外部保存的旧函数引用 `f = m.calc` 或 `from m import calc` | `reload` 把新函数对象赋给 `m.__dict__["calc"]`，但不会追踪并改写其他模块或局部变量里已经绑定的旧函数引用 | `f_old_ref(1)` 仍执行旧函数体返回 `11`，而 `m2.calc(1)` 返回 `201`；`from` 导入的变量同样停在旧值 `10` |
| 新源码删掉的旧属性（如 `OLD_KEY`） | `reload` 不会先 `clear()` 模块字典，只执行新源码并覆盖其中出现的名字 | 旧源码的 `OLD_KEY = "legacy"` 在 `reload` 后仍可用（`hasattr` 为 True、值仍是 `'legacy'`），即使中途失败后又成功 reload 也依然残留 |
| 模块顶层容器如 `ITEMS = [...]` | 新源码执行 `ITEMS = ["b"]` 会**新建列表并重新绑定名字**，不是对旧列表做切片替换或原地 clear+extend | `m.ITEMS == ["b"]`，外部早先保存的 `old_list` 仍是 `["a"]`，且 `m.ITEMS is old_list` 为 False |
| `class Box` 重定义与旧实例 | `class` 语句每次执行都创建新的类对象并绑定到 `Box` 名字上 | 旧实例 `old_inst` 对 `reload` 后的 `m.Box` 做 `isinstance` 返回 **False**，对 reload 前保存的 `OldBox` 仍是 True |
| 模块体中途抛异常（半更新状态） | 异常直接从 `exec` 冒出，不 rollback 已经写入 `m.__dict__` 的前半段赋值，`sys.modules` 条目也不移除 | `RuntimeError` 原样抛出；raise 之前赋的 `NEW_VAR` 留在模块上，raise 之后的 `VAL` 没更新仍是旧值；`sys.modules[name] is m` 仍为 True |
| `sys.modules.pop(name)` 后再 import | 缓存条目消失，下次 `import` 当作全新模块创建新 `module` 对象并执行完整模块体 | 新模块 `m3 is not m1` 为 True，模块体日志执行次数加一；但旧引用 `m1` 和旧函数仍活着且互不干扰 |
| `spec_from_file_location` + `exec_module` | 只构造独立模块对象并执行 loader，**不会自动**写入 `sys.modules` | 同一文件加载两次得到两个互不相干的模块对象、各自的 `class C` 跨实例 `isinstance` 为 False；未放入 `sys.modules` 时直接 `reload` 抛 `ImportError` |
| `.pyc` 字节码缓存校验 | CPython 默认时间戳型 pyc 记录源文件整数秒 `mtime` 和字节大小，两者一致就认为缓存有效 | 改成同字节长度的新源码再把 `st_mtime_ns` 用 `os.utime` 恢复成原值后，`reload` 仍执行旧字节码得到旧值 `111`；改字节长度并推前 mtime 后才拿到新值 |

## 实测场景：为开发期插件热重载与「生成代码后强制生效」设计可靠的重载流程

如果你在做开发期热重载工具（类似 Web 框架的 autoreload 或游戏脚本热更新），理解了上面的机制后就能明白为什么「在插件函数里 reload 一下模块」往往达不到预期。

**第一个实战坑：改了代码但旧类实例行为完全没变。** 你的模块里定义了 `class Handler`，宿主在启动时创建了 10 个 `Handler()` 实例放在列表里。你修改源码后调用 `importlib.reload(plugin_mod)`，`plugin_mod.Handler` 确实指向新类了，但那 10 个旧实例的 `__class__` 仍指向旧类对象——实测对旧实例调用 `isinstance(old_inst, plugin_mod.Handler)` 结果是 `False`！同理，宿主在 reload 之前通过 `from plugin_mod import handle` 或直接调用保存下来的回调函数引用，也永远指向旧函数。想让热重载真正生效，要么宿主**每次调用都通过模块属性间接寻址**（即始终写 `plugin_mod.handle(...)` 而不是在启动时 `fn = plugin_mod.handle` 缓存到局部/全局变量），要么在 reload 后主动销毁并重建所有实例、重新绑定回调。

**第二个实战坑：A 依赖 B 时只 reload B，A 手里的副本还是旧的。** 如果模块 `dep_b` 顶层写了 `from dep_a import VAL` 或 `ALIAS = dep_a.VAL`，那么 `reload(dep_a)` 只改了 `dep_a` 自己字典里的 `VAL`，`dep_b.ALIAS` 实测依然停在旧值 `10`，必须再 `importlib.reload(dep_b)` 才会变成新值 `99`。而且如果 `dep_b` 顶层执行过有副作用的操作（如向注册表 append 自己的回调），直接盲目 `reload(dep_b)` 还可能重复注册——热重载框架通常要维护依赖图按拓扑顺序 reload，并提供模块级的状态清理钩子。

**第三个实战坑：代码生成工具改写 `.py` 后测试仍跑旧逻辑。** 很多代码生成器在同一秒内重写文件，且新内容和旧内容碰巧字节数一样（例如把常量 `111` 改成 `999`）。CPython 的时间戳 `.pyc` 头只记录**整数秒 mtime** 和**字节大小**（纳秒 mtime 虽在 `stat` 里很精确，pyc 头里却截断为秒），两个字段都没变时加载器直接信任 `__pycache__` 里的旧字节码。我们在临时目录把 `VAL = 111` 改成等长的 `VAL = 999` 并用 `os.utime(ns=...)` 恢复原 `st_mtime_ns`，`importlib.reload` 读出来赫然还是 `111`！规避方法有三条：生成器写完文件后调用 `importlib.invalidate_caches()` 只是清内存目录缓存、不够防 pyc，最好同时删掉对应 `__pycache__` 下的 `.pyc` 或用 `touch` 把 mtime 推到下一秒之后，或者开发工具直接给生成模块用独立 `spec_from_file_location` 每次起新模块名加载（并确保模块名在 `sys.modules` 中的映射由你自己管理）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import importlib
import importlib.util
import os
import sys
import tempfile
import time
from pathlib import Path

LF = chr(10)


def write_mod(py_file, val, extra_line=''):
    lines = [
        f'VAL = {val}',
        'def calc(x):',
        f'    return x + {val}',
        f'STAG = "{val}"',
    ]
    if extra_line:
        lines.append(extra_line)
    py_file.write_text(LF.join(lines) + LF, encoding='utf-8')
    # Bump mtime well away and change size naturally via different values if same size also touch future time
    now_t = time.time() + 10
    os.utime(str(py_file), (now_t, now_t))


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        mod_name = 'reload_target_devtips_a'
        py_file = base / f'{mod_name}.py'
        log_file = base / 'exec_count.log'
        src1 = (
            f'VAL = 10' + LF
            + f'with open({str(log_file)!r}, "a", encoding="utf-8") as _f: _f.write("run" + chr(10))' + LF
            + 'def calc(x):' + LF + '    return x + 10' + LF
            + 'OLD_KEY = "legacy"' + LF
        )
        py_file.write_text(src1, encoding='utf-8')
        sys.path.insert(0, str(base))
        importlib.invalidate_caches()
        try:
            m1 = importlib.import_module(mod_name)
            count_after_import1 = len(log_file.read_text(encoding='utf-8').splitlines())
            m_import_again = importlib.import_module(mod_name)
            count_after_import2 = len(log_file.read_text(encoding='utf-8').splitlines())
            checks['normal_reimport_uses_sys_modules_cache_without_reexecuting_module_body_bool'] = (
                m_import_again is m1 and count_after_import1 == 1 and count_after_import2 == 1
                and sys.modules[mod_name] is m1 and m1.VAL == 10
            )

            f_old_ref = m1.calc
            count_before_reload = m1.VAL
            src2 = (
                'VAL = 200' + LF
                + f'with open({str(log_file)!r}, "a", encoding="utf-8") as _f: _f.write("run" + chr(10))' + LF
                + 'def calc(x):' + LF + '    return x + 200' + LF
                + 'NEW_KEY = "fresh"' + LF
            )
            py_file.write_text(src2, encoding='utf-8')
            now_t = time.time() + 20
            os.utime(str(py_file), (now_t, now_t))
            importlib.invalidate_caches()

            m2 = importlib.reload(m1)
            count_after_reload = len(log_file.read_text(encoding='utf-8').splitlines())
            checks['reload_mutates_same_module_object_in_place_and_reruns_body_updating_namespace_bool'] = (
                count_before_reload == 10 and m2 is m1 and sys.modules[mod_name] is m2
                and count_after_reload == 2 and m2.VAL == 200 and m2.calc(1) == 201
            )

            checks['old_saved_function_reference_still_executes_old_function_body_after_reload_bool'] = (
                f_old_ref(1) == 11 and m2.calc(1) == 201 and f_old_ref is not m2.calc
            )

            checks['attribute_removed_from_new_source_persists_on_module_dict_after_reload_bool'] = (
                hasattr(m2, 'OLD_KEY') and m2.OLD_KEY == 'legacy'
                and hasattr(m2, 'NEW_KEY') and m2.NEW_KEY == 'fresh'
            )

            # Pop sys.modules -> fresh module object and fresh execution (side effect log increments)
            sys.modules.pop(mod_name, None)
            m3 = importlib.import_module(mod_name)
            count_after_pop_import = len(log_file.read_text(encoding='utf-8').splitlines())
            checks['removing_from_sys_modules_then_import_creates_new_module_and_reexecutes_body_bool'] = (
                m3 is not m1 and count_after_pop_import == 3 and m3.VAL == 200
            )

            # spec_from_file_location manual loading with real module name does not auto-register sys.modules
            spec_a = importlib.util.spec_from_file_location(mod_name, str(py_file))
            mod_a = importlib.util.module_from_spec(spec_a)
            sys.modules.pop(mod_name, None)
            before_exec_sysmods = mod_name in sys.modules
            spec_a.loader.exec_module(mod_a)
            after_exec_sysmods = mod_name in sys.modules
            spec_b = importlib.util.spec_from_file_location(mod_name, str(py_file))
            mod_b = importlib.util.module_from_spec(spec_b)
            spec_b.loader.exec_module(mod_b)
            checks['spec_from_file_location_exec_does_not_auto_insert_sys_modules_and_instances_isolated_bool'] = (
                not before_exec_sysmods and not after_exec_sysmods
                and mod_a is not mod_b and mod_a.__name__ == mod_name
                and mod_a is not m3
            )

            reload_err = None
            try:
                importlib.reload(mod_a)
            except Exception as exc:
                reload_err = (type(exc), str(exc))
            checks['reload_module_not_present_in_sys_modules_raises_importerror_naming_module_bool'] = (
                reload_err is not None and issubclass(reload_err[0], ImportError)
                and (mod_name + ' not in sys.modules') in reload_err[1]
            )

            sys.modules[mod_name] = mod_a
            try:
                m_re_manual = importlib.reload(mod_a)
                manual_reload_ok = m_re_manual is mod_a and m_re_manual.VAL == 200
            finally:
                sys.modules.pop(mod_name, None)
            checks['inserting_manual_module_into_sys_modules_enables_successful_reload_bool'] = manual_reload_ok
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            sys.modules.pop(mod_name, None)
            importlib.invalidate_caches()

    # .pyc stale trap: same byte size + exact restored mtime_ns -> reload reads stale cached bytecode!
    with tempfile.TemporaryDirectory() as td2:
        b2 = Path(td2)
        pf = b2 / 'cache_probe_devtips.py'
        pf.write_bytes(b'VAL = 111' + LF.encode('ascii'))
        sys.path.insert(0, str(b2))
        importlib.invalidate_caches()
        try:
            mc = importlib.import_module('cache_probe_devtips')
            st = pf.stat()
            pf.write_bytes(b'VAL = 999' + LF.encode('ascii'))
            os.utime(str(pf), ns=(st.st_atime_ns, st.st_mtime_ns))
            m_stale = importlib.reload(mc)
            stale_val = m_stale.VAL

            pf.write_bytes(b'VAL = 9999' + LF.encode('ascii'))
            future_t = time.time() + 30
            os.utime(str(pf), (future_t, future_t))
            importlib.invalidate_caches()
            m_fresh = importlib.reload(mc)
            fresh_val = m_fresh.VAL
            checks['pyc_cache_same_mtime_ns_and_same_byte_size_serves_stale_code_on_reload_bool'] = (
                stale_val == 111 and fresh_val == 9999
            )
        finally:
            if str(b2) in sys.path:
                sys.path.remove(str(b2))
            sys.modules.pop('cache_probe_devtips', None)
            importlib.invalidate_caches()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
normal_reimport_uses_sys_modules_cache_without_reexecuting_module_body_bool=true
reload_mutates_same_module_object_in_place_and_reruns_body_updating_namespace_bool=true
old_saved_function_reference_still_executes_old_function_body_after_reload_bool=true
attribute_removed_from_new_source_persists_on_module_dict_after_reload_bool=true
removing_from_sys_modules_then_import_creates_new_module_and_reexecutes_body_bool=true
spec_from_file_location_exec_does_not_auto_insert_sys_modules_and_instances_isolated_bool=true
reload_module_not_present_in_sys_modules_raises_importerror_naming_module_bool=true
inserting_manual_module_into_sys_modules_enables_successful_reload_bool=true
pyc_cache_same_mtime_ns_and_same_byte_size_serves_stale_code_on_reload_bool=true
```

![importlib.reload 与 sys.modules 实测：原地重跑残留、旧引用不更新、pyc 陈旧缓存与半更新现场 终端实测输出截图](/images/python-importlib-reload-sys-modules-output.png)

基础脚本分三段临时目录夹具（主重载模块、`spec` 手动加载段、`.pyc` 缓存段）跑完并在 `finally` 里彻底还原 `sys.path` 与 `sys.modules`，9 行输出全为 `true`。

前四条回答「普通 import、reload 与残留」：`normal_reimport_uses_sys_modules_cache_without_reexecuting_module_body_bool=true` 证明第二次 `import_module` 返回同一对象且顶层日志行数停在 1；`reload_mutates_same_module_object_in_place_and_reruns_body_updating_namespace_bool=true` 证明改源码后 `reload` 日志行数变 2、`m2 is m1` 为 True、`VAL` 从 10 变 200、`calc(1)` 变 201；`old_saved_function_reference_still_executes_old_function_body_after_reload_bool=true` 显示保存的 `f_old_ref(1)` 仍是 11；`attribute_removed_from_new_source_persists_on_module_dict_after_reload_bool=true` 验证新源码已删的 `OLD_KEY` 仍为 `'legacy'`。

中间四条讲 `sys.modules` 与 `spec_from_file_location`：`removing_from_sys_modules_then_import_creates_new_module_and_reexecutes_body_bool=true` 验证弹出 `sys.modules` 后重导入得到 `m3 is not m1` 且日志行数到 3；`spec_from_file_location_exec_does_not_auto_insert_sys_modules_and_instances_isolated_bool=true` 证明 `exec_module` 前后模块名都不在 `sys.modules`，两次加载对象互不相同；`reload_module_not_present_in_sys_modules_raises_importerror_naming_module_bool=true` 确认不在 `sys.modules` 时 `reload` 抛 `ImportError` 子类且消息包含 `<模块名> not in sys.modules`；`inserting_manual_module_into_sys_modules_enables_successful_reload_bool=true` 同时揭示一个细节——手动把模块塞进 `sys.modules` 后，`reload` 内部会**按模块名重新走 finder 找 spec**，所以本脚本用与磁盘文件同名（且在 `sys.path` 上）的模块名才能 reload 成功；若给模块起了磁盘上不存在的假别名，塞进 `sys.modules` 后 `reload` 也会因找不到 spec 而报 `ModuleNotFoundError`。

最后一条 `pyc_cache_same_mtime_ns_and_same_byte_size_serves_stale_code_on_reload_bool=true` 是整条实验线的高光：同纳秒 mtime + 同字节大小改写后 reload 拿到陈旧 `111`，改字节长度并推前 mtime 后拿到 `9999`，两者同时成立才为 `true`。

## 常见报错与排查对照

围绕 `importlib.reload` 与模块缓存最常见的六个误判：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 认为 `importlib.reload(m)` 会创建一个新模块对象替换 `sys.modules` 里的旧对象 | 实际上它在原对象原地重跑代码，`sys.modules` 里仍是同一个对象 | 需要彻底全新模块对象时用 `sys.modules.pop(name, None)` 后再 `import_module`，或另起独立模块名 |
| 用 `spec_from_file_location` 每次加载不同别名，然后对返回模块直接调 `reload` | 别名不在 `sys.modules` 里时 `reload` 直接抛 `ImportError`；手动塞进 `sys.modules` 又会因 finder 找不到该别名文件而失败 | 用与磁盘 `.py` 文件名一致且在 `sys.path` 上的真实模块名；或者根本不调 `reload`，每次新建 `ModuleSpec` 加载新实例 |
| 在模块 A 顶部写 `from B import func` 后，期望 B 被 reload 时 A 自动用上新函数 | A 的命名空间持有旧函数对象的直接引用，B 的 reload 不会回改 A 的绑定 | 改成 `import B` 并在调用点写 `B.func(...)`，或者在 B 变更后按依赖顺序也 reload A |
| `reload` 抛异常后捕获一下继续用，以为模块状态还是 reload 前的干净版本 | 异常前已执行的新赋值已经写进共享 `__dict__`，且旧值和残留键混杂在一起 | reload 失败后直接把该模块标记为不可用并重启宿主进程；测试环境可 `sys.modules.pop` 后重新 import 干净模块 |
| 代码生成脚本用等长内容覆写 `.py` 后只调 `invalidate_caches()` 再 reload | `invalidate_caches()` 清的是路径查找缓存，不使 mtime/大小未变的 `.pyc` 失效 | 同时清理对应 `__pycache__/*.pyc`，或确保新源码字节长度或整数秒 mtime 至少有一项变化 |
| 修改模块源码删掉一个配置项后靠 reload 清掉运行时旧值 | 新源码不再出现的名字会永久留在模块字典里 | 涉及删除配置/清理状态时走完整模块重建或进程重启，不要依赖 reload 做垃圾回收 |

## 进阶验证：`from` 绑定与类身份陷阱、字典对象身份保持、失败 reload 残留持久化、依赖模块顶层拷贝延迟更新

进阶脚本在一个干净的临时 `sys.path` 目录里把 `reload` 的引用语义和异常恢复路径拆开压测，特别验证了失败 reload 写入的属性在后续成功 reload 后是否被清除（答案：不清除）。10 行输出全部为 `true`。

```python
import importlib
import importlib.util
import os
import sys
import tempfile
import time
from pathlib import Path

LF = chr(10)


def rewrite(pf, text, offset):
    pf.write_text(text, encoding='utf-8')
    t = time.time() + offset
    os.utime(str(pf), (t, t))
    importlib.invalidate_caches()


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        sys.path.insert(0, str(base))
        importlib.invalidate_caches()
        try:
            pn = 'adv_mod_cls_devtips'
            pf = base / (pn + '.py')
            rewrite(pf, LF.join(['VAL = 10', 'ITEMS = ["a"]', 'class Box:', '    pass']) + LF, 10)
            m = importlib.import_module(pn)
            ns = {}
            exec(f'from {pn} import VAL as fv, Box as FB', ns)
            OldBox = m.Box
            old_inst = m.Box()
            old_list = m.ITEMS
            d_before = m.__dict__
            rewrite(pf, LF.join(['VAL = 50', 'ITEMS = ["b"]', 'class Box:', '    pass']) + LF, 20)
            m2 = importlib.reload(m)

            checks['from_import_binding_remains_stale_while_module_attribute_updated_bool'] = (
                ns['fv'] == 10 and m2.VAL == 50 and m2 is m
            )
            checks['old_class_instance_isinstance_new_class_false_but_old_class_true_bool'] = (
                isinstance(old_inst, m2.Box) is False and isinstance(old_inst, OldBox) is True
                and isinstance(ns['FB'](), m2.Box) is False
            )
            checks['module_level_list_rebound_to_new_list_old_external_ref_unchanged_bool'] = (
                m2.ITEMS == ['b'] and old_list == ['a'] and (m2.ITEMS is old_list) is False
            )
            checks['reload_preserves_exact_module_dict_object_identity_bool'] = m2.__dict__ is d_before

            rewrite(pf, LF.join(['NEW_VAR = 777', 'raise RuntimeError("boom_mid_reload")', 'VAL = 999']) + LF, 30)
            err_t, err_msg = None, None
            try:
                importlib.reload(m)
            except Exception as exc:
                err_t, err_msg = type(exc).__name__, str(exc)
            checks['reload_exception_leaves_partially_mutated_module_dict_and_sys_modules_entry_bool'] = (
                err_t == 'RuntimeError' and err_msg == 'boom_mid_reload'
                and getattr(m, 'NEW_VAR', None) == 777 and m.VAL == 50 and sys.modules.get(pn) is m
            )

            rewrite(pf, 'VAL = 77' + LF, 40)
            m_after_fix = importlib.reload(m)
            checks['successful_reload_after_failure_still_keeps_attribute_added_by_failed_run_bool'] = (
                m_after_fix is m and m.VAL == 77 and hasattr(m, 'NEW_VAR') and m.NEW_VAR == 777
            )

            sys.modules.pop(pn, None)
            pop_err = None
            try:
                importlib.reload(m)
            except Exception as exc:
                pop_err = (type(exc).__name__, str(exc))
            checks['reload_after_popping_sys_modules_raises_importerror_with_exact_message_bool'] = (
                pop_err is not None and pop_err[0] == 'ImportError'
                and pop_err[1] == 'module ' + pn + ' not in sys.modules'
            )

            iso_file = base / 'iso_shared_src.py'
            iso_file.write_text('class C:' + LF + '    pass' + LF, encoding='utf-8')
            spec1 = importlib.util.spec_from_file_location('iso_one_cls', str(iso_file))
            im1 = importlib.util.module_from_spec(spec1)
            spec1.loader.exec_module(im1)
            spec2 = importlib.util.spec_from_file_location('iso_two_cls', str(iso_file))
            im2 = importlib.util.module_from_spec(spec2)
            spec2.loader.exec_module(im2)
            checks['two_spec_loaded_modules_same_source_have_distinct_class_objects_and_cross_isinstance_false_bool'] = (
                (im1.C is not im2.C) and isinstance(im1.C(), im2.C) is False
                and im1.__name__ == 'iso_one_cls' and im2.__name__ == 'iso_two_cls'
                and 'iso_one_cls' not in sys.modules and 'iso_two_cls' not in sys.modules
            )

            pa = base / 'dep_a_dt.py'
            pb = base / 'dep_b_dt.py'
            pa.write_text('VAL = 10' + LF, encoding='utf-8')
            pb.write_text('import dep_a_dt' + LF + 'ALIAS = dep_a_dt.VAL' + LF, encoding='utf-8')
            os.utime(str(pa), (time.time() + 60, time.time() + 60))
            os.utime(str(pb), (time.time() + 60, time.time() + 60))
            importlib.invalidate_caches()
            ma = importlib.import_module('dep_a_dt')
            mb = importlib.import_module('dep_b_dt')
            rewrite(pa, 'VAL = 99' + LF, 70)
            importlib.reload(ma)
            b_stale_before_own_reload = mb.ALIAS
            ma_val_after_reload = ma.VAL
            importlib.reload(mb)
            checks['dependent_module_top_level_copy_stale_until_dependent_module_itself_reloaded_bool'] = (
                b_stale_before_own_reload == 10 and ma_val_after_reload == 99 and mb.ALIAS == 99
            )
            checks['reloaded_module_retains_sourcefileloader_and_spec_name_fields_bool'] = (
                ma.__loader__.__class__.__name__ == 'SourceFileLoader' and ma.__spec__.name == 'dep_a_dt'
            )
        finally:
            if str(base) in sys.path:
                sys.path.remove(str(base))
            for k in ['adv_mod_cls_devtips', 'dep_a_dt', 'dep_b_dt', 'iso_one_cls', 'iso_two_cls']:
                sys.modules.pop(k, None)
            importlib.invalidate_caches()

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
from_import_binding_remains_stale_while_module_attribute_updated_bool=true
old_class_instance_isinstance_new_class_false_but_old_class_true_bool=true
module_level_list_rebound_to_new_list_old_external_ref_unchanged_bool=true
reload_preserves_exact_module_dict_object_identity_bool=true
reload_exception_leaves_partially_mutated_module_dict_and_sys_modules_entry_bool=true
successful_reload_after_failure_still_keeps_attribute_added_by_failed_run_bool=true
reload_after_popping_sys_modules_raises_importerror_with_exact_message_bool=true
two_spec_loaded_modules_same_source_have_distinct_class_objects_and_cross_isinstance_false_bool=true
dependent_module_top_level_copy_stale_until_dependent_module_itself_reloaded_bool=true
reloaded_module_retains_sourcefileloader_and_spec_name_fields_bool=true
```

前五条刻画模块字典与类身份的底层细节：`from_import_binding_remains_stale_while_module_attribute_updated_bool=true` 用真实 `exec` 执行 `from <模块> import VAL as fv` 证明 `fv` 停在 `10` 而 `m2.VAL` 为 `50`；`old_class_instance_isinstance_new_class_false_but_old_class_true_bool=true` 和 `module_level_list_rebound_to_new_list_old_external_ref_unchanged_bool=true` 分别验证旧 `Box` 实例对新 `m2.Box` 的 `isinstance` 为 False（但对保存的 `OldBox` 为 True），以及列表 `ITEMS` 是整体换绑而非原地修改；`reload_preserves_exact_module_dict_object_identity_bool=true` 证明前后两次 `m.__dict__` 是**同一个字典对象**（`is` 为 True）——这正是 `reload` 能原地生效的根本原因，也是删不掉旧键的原因。

接下来三条看异常与移除边界：`reload_exception_leaves_partially_mutated_module_dict_and_sys_modules_entry_bool=true` 实测模块执行到第二行 `raise RuntimeError("boom_mid_reload")` 时，第一行写入的 `NEW_VAR` 已是 `777`，第三行 `VAL = 999` 未执行故 `m.VAL` 仍为 `50`，`sys.modules` 里的模块条目纹丝不动；`successful_reload_after_failure_still_keeps_attribute_added_by_failed_run_bool=true` 接着把源码改回只含 `VAL = 77` 再成功 reload，虽然 `VAL` 更新为 `77`，但上一次失败运行写入的 `NEW_VAR` 依然残留为 `777`！这比「成功后残留」更隐蔽：排障时你以为是上次正常代码留下的字段，其实可能来自一次半途崩掉的 reload。`reload_after_popping_sys_modules_raises_importerror_with_exact_message_bool=true` 精确核对弹出 `sys.modules` 后 `reload` 抛 `ImportError`，消息精确等于 `'module adv_mod_cls_devtips not in sys.modules'`。

最后三条覆盖多实例隔离与依赖图：`two_spec_loaded_modules_same_source_have_distinct_class_objects_and_cross_isinstance_false_bool=true` 验证同一 `.py` 经两个不同 spec 名字加载出的两个模块各自独立，它们的 `C` 类互不为同一对象、`isinstance` 交叉判定为 False，且都不进 `sys.modules`；`dependent_module_top_level_copy_stale_until_dependent_module_itself_reloaded_bool=true` 用真实双模块 `dep_a_dt` 与 `dep_b_dt` 复现 `b` 的 `ALIAS` 在只 reload `a` 后仍为 `10`，再 reload `b` 才变 `99`；`reloaded_module_retains_sourcefileloader_and_spec_name_fields_bool=true` 确认正常磁盘模块 reload 后 `__loader__` 类型名仍为 `'SourceFileLoader'`、`__spec__.name` 正确指向模块名。

## 注意事项与适用边界

- 本文实验均在 Windows Python 3.13.10 默认字节码缓存策略下完成；某些 Linux 发行版或打包环境使用 `PYTHONDONTWRITEBYTECODE` 或 checked-hash pyc 时缓存行为不同，但「旧引用不更新、旧属性残留、失败半更新」属于 `reload` 语言语义，跨平台一致。
- 不要在生产服务的多线程请求处理中途随意 `reload` 业务模块：模块顶层重跑不是原子的，其他线程可能恰好读到只初始化了一半的新状态或触发顶层副作用重入。
- 修改 `sys.path`、`sys.modules` 做实验时务必在 `finally` 中恢复现场并调用 `importlib.invalidate_caches()`，否则同一个测试进程里后续测试会误命中前一个实验残留的同名模块。
- 手动构造 `ModuleSpec` 加载插件时，如果需要支持插件内部写相对导入（`from . import helper`），还必须正确设置 `submodule_search_locations`（包场景）和父包导入关系；单纯 `spec_from_file_location` 一个 `.py` 文件只适合无包内相对依赖的单文件模块。

