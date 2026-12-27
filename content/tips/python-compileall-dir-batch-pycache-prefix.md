---
title: compileall 实测：目录递归深度、quiet 三档流向与缓存外置
slug: python-compileall-dir-batch-pycache-prefix
summary: 实测 compileall 目录递归深度、quiet 三档流向、布尔返回契约与外置缓存前缀。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-02'
publishedAt: '2026-09-02'
tags:
- python
- compileall
- pycache
- pyc
- ci
---

Python 标准库 `compileall` 能把整棵源码目录树批量预编译成 `.pyc` 字节码缓存，配合 `sys.pycache_prefix` 还能把缓存整体外置到源码目录之外。

很多团队第一次在 CI 打包脚本里调用 `compile_dir` 时，都会带着三个默认直觉：目录里只要有一个 `.py` 语法坏了就会抛异常中断构建、编译报错会写到标准错误流、想不生成缓存只能靠环境变量手动挨个目录删。我们在 Python 3.13.10（Windows）上把这三条直觉逐一实测推翻：`compile_dir` 遇到语法坏文件既不向外抛异常也不中断其余文件编译，而是把全部能编的文件编完再返回布尔 `False`；所有进度和错误诊断全部经 `print` 写到标准输出，标准错误流长度恒为 `0`；想把缓存搬出源码树，正解是运行期属性 `sys.pycache_prefix` 或解释器启动环境变量 `PYTHONPYCACHEPREFIX`，两者都让源码目录里一个 `.pyc` 都不落。

另一组高频误用出在参数名字上。`maxlevels` 的函数签名默认值是 `None` 而不是整数 `0`，内部会替换成当前解释器的递归深度上限，而显式给 `maxlevels` 传 `0` 时只编译根目录当前这一层的 `.py` 文件、完全不进子目录；`rx` 参数名字像正则过滤器，源码里却在匹配成功时提前返回当前成功标记跳过该文件——它是一份排除名单而不是包含白名单。还有一处比语法坏文件更隐蔽的坑：把根目录路径拼错、目录根本不存在时，底层目录遍历函数吞掉列目录异常并返回空列表，`compile_dir` 在三档 `quiet` 下全部返回 `True`。

本篇用本机真实跑通的沙盒脚本与核心代码把这套行为讲透：四文件测试树在 `quiet` 取 `2` 下零打印产出恰好 `4` 个 `__pycache__` 缓存，`maxlevels` 为 `0` 和 `1` 分别精确产出 `1` 和 `2` 个缓存，默认不加 `force` 二次编译时全部 `.pyc` 纳秒修改时间不变而 `force` 设为真 全部严格变大；同时用 `contextlib.redirect_stdout` 和 `io.StringIO` 在内存里截住 `quiet` 三档输出，精确验证诊断流向，并用隔离子进程验证 `PYTHONPYCACHEPREFIX` 下导入模块也不在源码目录落缓存。

## 操作与核心参数

下面这份核心代码在 `tempfile.TemporaryDirectory` 自动清理的临时目录里搭多组小目录树，并用统一封装的 `cd` 辅助函数把每次 `compile_dir` 的标准输出和标准错误都截到 `io.StringIO` 内存里，因此脚本自身标准错误严格为空、输出全是固定布尔与计数。第一段演示干净两文件树在 `quiet` 取 `2` 下返回 `True`、产出 `2` 个缓存且两段流全空；第二段用相同结构另起目录验证 `maxlevels` 设 `0` 时只编译根层得到 `1` 个缓存。

后三段聚焦工程避坑：混入 `good.py` 与语法错误的 `bad.py` 后，`quiet` 取 `2` 返回 `False`、好文件缓存仍生成、坏文件缓存不存在且两段流为空，而改 `quiet` 取 `1` 后错误文本回到标准输出且标准错误长度仍为 `0`；最后设置 `sys.pycache_prefix` 指向外部目录编译 `m.py`，确认源码目录 `.pyc` 数为 `0`、外置目录为 `1`，并在 `finally` 里把前缀恢复为 `None` 后打印恢复布尔值为真。

```python
import compileall, contextlib, io, sys, tempfile
from pathlib import Path

tag = sys.implementation.cache_tag

def cd(path, **kw):
    so, se = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
        ok = compileall.compile_dir(str(path), **kw)
    return ok, so.getvalue(), se.getvalue()
with tempfile.TemporaryDirectory() as td:
    base = Path(td)
    clean = base / 'clean'
    (clean / 'pkg').mkdir(parents=True)
    (clean / 'a.py').write_text('x = 1\n', encoding='utf-8')
    (clean / 'pkg' / 'b.py').write_text('y = 2\n', encoding='utf-8')
    ok_full, so_full, se_full = cd(clean, quiet=2)
    clean_streams = so_full == '' and se_full == ''
    print(f'full_q2_ret={ok_full} pyc={len(list(clean.rglob("*.pyc")))} clean_streams={clean_streams}')
    lvl0 = base / 'lvl0'
    (lvl0 / 'pkg').mkdir(parents=True)
    (lvl0 / 'a.py').write_text('x = 1\n', encoding='utf-8')
    (lvl0 / 'pkg' / 'b.py').write_text('y = 2\n', encoding='utf-8')
    ok_l0, _, _ = cd(lvl0, maxlevels=0, quiet=2)
    print(f'maxlevels0_ret={ok_l0} pyc={len(list(lvl0.rglob("*.pyc")))}')
    mixed = base / 'mixed'
    mixed.mkdir()
    (mixed / 'good.py').write_text('g = 1\n', encoding='utf-8')
    (mixed / 'bad.py').write_text('def broken(:\n    pass\n', encoding='utf-8')
    ok_q2, so_q2, se_q2 = cd(mixed, quiet=2)
    good_pyc = (mixed / '__pycache__' / f'good.{tag}.pyc').is_file()
    bad_pyc = (mixed / '__pycache__' / f'bad.{tag}.pyc').exists()
    q2_silent = so_q2 == '' and se_q2 == ''
    print(f'bad_q2_ret={ok_q2} good_pyc={good_pyc} bad_pyc={bad_pyc} silent={q2_silent}')
    ok_q1, so_q1, se_q1 = cd(mixed, quiet=1, force=True)
    print(f'bad_q1_ret={ok_q1} err_on_stdout={"SyntaxError" in so_q1} stderr_len={len(se_q1)}')
    src2 = base / 'src2'
    src2.mkdir()
    (src2 / 'm.py').write_text('v = 3\n', encoding='utf-8')
    ext = base / 'ext'
    ext.mkdir()
    sys.pycache_prefix = str(ext)
    try:
        cd(src2, quiet=2)
        in_src, in_ext = len(list(src2.rglob('*.pyc'))), len(list(ext.rglob('*.pyc')))
    finally:
        sys.pycache_prefix = None
    print(f'prefix_src_pyc={in_src} prefix_ext_pyc={in_ext} restored={sys.pycache_prefix is None}')
```

| 本机实测行为与边界 | 默认取值与作用 | 本机实测行为与边界 |
|---|---|---|
| `dir`（必填根目录路径位置参数说明） | 必填参数，指定要批量预编译的根目录；内部经 `_walk_dir` 枚举文件并逐个交给 `compile_file` | 目录下非 `.py` 文件会被跳过且不报错；名字恰好是 `__pycache__` 的子目录会被 `_walk_dir` 直接跳过不进入 |
| `maxlevels`（向下递归子目录层数上限） | 签名默认值是 `None`，内部替换为 `sys.getrecursionlimit()`，即默认几乎不限递归层数 | 实测设为 `0` 只编根目录本层得 `1` 个缓存，设为 `1` 编根加一层子目录共 `2` 个；计的是向下进子目录层数 |
| `force`（强制重编译忽略缓存开关） | 默认 `False`：比对源文件整数秒 mtime 与 `.pyc` 头部 12 字节，一致则跳过编译直接返回成功 | 默认二次编译时 4 个 `.pyc` 的 `st_mtime_ns` 全部不变；改 `True` 后 4 个文件时间戳全部严格变大且总数仍为 `4` |
| `quiet`（标准输出静默档位选择项） | 默认 `0` 打进度和错误；`1` 只打错误；`2` 完全静默。三档诊断文本全部经 `print` 写到标准输出 | 实测混入语法错误文件时 `0` 和 `1` 的标准错误长度都是 `0`、诊断在标准输出；`2` 标准输出和标准错误全空 |
| `rx`（传入已编译正则排除匹配对象参数） | 默认 `None`；传入编译后的正则对象，在 `compile_file` 内用 `rx.search(fullname)` 匹配完整路径 | 方向与直觉相反：它是排除器而不是白名单。实测排除匹配 `b.py` 结尾的正则后 `b.py` 不生成缓存，其余文件正常生成且总返回 `True` |
| `workers`（并行进程池工作进程数） | 默认 `1` 在当前进程内顺序循环编译；非 `1` 时才导入 `ProcessPoolExecutor` 走进程池 | 传负数直接抛 `ValueError` 且消息含 `workers must be greater or equal to 0`；进程内固定用默认 `1` |
| `legacy` 传统布局与路径映射参数组 | `legacy` 默认关走缓存子目录；`ddir` 等只改代码对象里记录的文件路径名 | 开启 `legacy` 后在源码旁直接写缓存文件不建子目录；`ddir` 与剥离前缀参数同传会抛 `ValueError` |

## 容器镜像预热字节码且不污染只读源码层

设想你在做 Python 服务的容器镜像与 CI 构建流水线：源码层通过只读挂载或分层打包拷贝进镜像，你希望容器冷启动时直接命中 `.pyc` 字节码缓存减少导入耗时，同时又不希望 `__pycache__` 目录混进源码层、触发镜像层缓存失效或弄脏代码目录。团队里还有一类常见需求是只想预热应用包顶层模块，不想把深层测试目录与夹具目录里的成百上千个辅助脚本也扫一遍。`compile_dir` 的 `maxlevels` 正好提供按层数截断的预热粒度：设 `0` 只处理入口目录顶层的 `.py`，设 `1` 把第一层子包也带上。

具体操作分四步走最稳。第一步先用 `Path(src_dir).is_dir()` 确认源码根目录真实存在——本机实测 `compile_dir` 对不存在的目录会静默返回 `True`，这一步不能省。第二步在镜像构建阶段通过环境变量 `PYTHONPYCACHEPREFIX` 指定一个独立的缓存目录作为缓存前缀；如果是在已经启动的 Python 构建脚本进程内调用，则直接给 `sys.pycache_prefix` 赋值并用 `try/finally` 恢复原值。实测在运行期把 `sys.pycache_prefix` 设为外部目录后调用 `compile_dir` 并配 `quiet` 取 `2`，源码树内递归搜到的 `.pyc` 数量精确为 `0`，外部缓存目录里按完整路径镜像生成了全部 `4` 个 `.pyc`，且用 `importlib.util.cache_from_source` 计算出的目标路径确实落在外部目录下。

第三步把质量门挂在返回值而不是异常捕获上：先拿到 `compile_dir` 的返回布尔值再判断是否继续打包。为什么必须先以 `quiet` 取 `2` 跑一次？因为 `quiet` 取 `2` 保证成功和失败两种路径都不往终端乱写进度或半截错误堆栈，布尔结果干净可控；一旦发现返回 `False`，立刻对同一目录补跑一次 `quiet` 取 `1` 并用 `io.StringIO` 接住标准输出，把含错误标题与 `SyntaxError` 的文本写进 CI 日志，这样既不漏坏文件又能一眼看到坏在哪个文件第几行。第四步验证缓存落点与导入一致性：检查源码树递归找不到 `.pyc`、外部缓存目录存在预期模块文件后，再用同一个 `PYTHONPYCACHEPREFIX` 环境启动子 Python 实际导入目标模块，确认导入阶段同样把字节码写在外置缓存而不回写源码目录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import compileall
import contextlib
import importlib.util
import inspect
import io
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
TAG = sys.implementation.cache_tag

def run_cd(d, **kw):
    so, se = (io.StringIO(), io.StringIO())
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
        r = compileall.compile_dir(str(d), **kw)
    return (r, so.getvalue(), se.getvalue())

def make_tree(root):
    root = Path(root)
    (root / 'pkg' / 'deep').mkdir(parents=True)
    (root / 'pkg' / 'skipdir').mkdir(parents=True)
    files = {'a.py': 'x = 1\n', 'pkg/b.py': 'y = 2\n', 'pkg/deep/c.py': 'z = 3\n', 'pkg/skipdir/d.py': 'w = 4\n'}
    for rel, content in files.items():
        (root / rel).write_text(content, encoding='utf-8')
    return root

def make_bad_tree(root):
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    (root / 'good.py').write_text('g = 10\n', encoding='utf-8')
    (root / 'bad.py').write_text('def broken(:\n    pass\n', encoding='utf-8')
    return root

def check_sig_defaults():
    sig = inspect.signature(compileall.compile_dir)
    p = sig.parameters
    return p['maxlevels'].default is None and p['force'].default is False and (p['quiet'].default == 0) and (p['workers'].default == 1) and (p['legacy'].default is False) and (sys.pycache_prefix is None) and (TAG == 'cpython-313')

def check_default_tree_four_pyc():
    with tempfile.TemporaryDirectory() as td:
        root = make_tree(Path(td) / 'src')
        r, so, se = run_cd(root, quiet=2)
        pycs = list(root.rglob('*.pyc'))
        expected = [root / '__pycache__' / ('a.' + TAG + '.pyc'), root / 'pkg' / '__pycache__' / ('b.' + TAG + '.pyc'), root / 'pkg' / 'deep' / '__pycache__' / ('c.' + TAG + '.pyc'), root / 'pkg' / 'skipdir' / '__pycache__' / ('d.' + TAG + '.pyc')]
        return r is True and so == '' and (se == '') and (len(pycs) == 4) and all((p.parent.name == '__pycache__' for p in pycs)) and all((p.is_file() for p in expected))

def check_maxlevels_depth_counts():
    with tempfile.TemporaryDirectory() as td:
        b = Path(td)
        r0 = make_tree(b / 't0')
        r1 = make_tree(b / 't1')
        ok0 = run_cd(r0, maxlevels=0, quiet=2)
        ok1 = run_cd(r1, maxlevels=1, quiet=2)
        pyc0 = [p.relative_to(r0).as_posix() for p in r0.rglob('*.pyc')]
        pyc1 = [p.relative_to(r1).as_posix() for p in r1.rglob('*.pyc')]
        return ok0[0] is True and ok0[1] == '' and (ok0[2] == '') and (ok1[0] is True) and (ok1[1] == '') and (ok1[2] == '') and (pyc0 == ['__pycache__/a.' + TAG + '.pyc']) and (len(pyc1) == 2) and ('__pycache__/a.' + TAG + '.pyc' in pyc1) and ('pkg/__pycache__/b.' + TAG + '.pyc' in pyc1)

def check_default_skip_keeps_mtime():
    with tempfile.TemporaryDirectory() as td:
        root = make_tree(Path(td) / 'src')
        r1, _, _ = run_cd(root, quiet=2)
        before = {p: p.stat().st_mtime_ns for p in root.rglob('*.pyc')}
        time.sleep(0.05)
        r2, so2, se2 = run_cd(root)
        after = {p: p.stat().st_mtime_ns for p in root.rglob('*.pyc')}
        return r1 is True and r2 is True and (len(before) == 4) and (before == after) and (se2 == '') and ("Listing '" in so2) and ('Compiling ' not in so2)

def check_force_true_rewrites_pyc():
    with tempfile.TemporaryDirectory() as td:
        root = make_tree(Path(td) / 'src')
        r1, _, _ = run_cd(root, quiet=2)
        before = {p: p.stat().st_mtime_ns for p in root.rglob('*.pyc')}
        time.sleep(0.05)
        r2, so2, se2 = run_cd(root, force=True, quiet=2)
        after = {p: p.stat().st_mtime_ns for p in root.rglob('*.pyc')}
        return r1 is True and r2 is True and (len(after) == 4) and (set(after) == set(before)) and all((after[k] > before[k] for k in before)) and (so2 == '') and (se2 == '')

def check_syntax_error_returns_false():
    with tempfile.TemporaryDirectory() as td:
        root = make_bad_tree(Path(td) / 'src')
        r, so, se = run_cd(root, quiet=2)
        good_pyc = root / '__pycache__' / ('good.' + TAG + '.pyc')
        bad_pyc = root / '__pycache__' / ('bad.' + TAG + '.pyc')
        return type(r) is bool and r is False and (so == '') and (se == '') and good_pyc.is_file() and (not bad_pyc.exists())

def check_quiet_three_levels_streams():
    with tempfile.TemporaryDirectory() as td:
        b = Path(td)
        r0, so0, se0 = run_cd(make_bad_tree(b / 'q0'), quiet=0)
        r1, so1, se1 = run_cd(make_bad_tree(b / 'q1'), quiet=1)
        r2, so2, se2 = run_cd(make_bad_tree(b / 'q2'), quiet=2)
        clean_dir = b / 'clean'
        clean_dir.mkdir()
        (clean_dir / 'ok.py').write_text('k = 1\n', encoding='utf-8')
        rc1, soc1, sec1 = run_cd(clean_dir, quiet=1, force=True)
        return r0 is False and se0 == '' and (len(so0) > 0) and ('SyntaxError' in so0) and ("Listing '" in so0) and ('Compiling ' in so0) and (r1 is False) and (se1 == '') and (len(so1) > 0) and ('Error compiling' in so1) and ('SyntaxError' in so1) and ("Listing '" not in so1) and ('Compiling ' not in so1) and (r2 is False) and (so2 == '') and (se2 == '') and (rc1 is True) and (soc1 == '') and (sec1 == '')

def check_runtime_prefix_external_cache():
    saved = sys.pycache_prefix
    ext = None
    try:
        with tempfile.TemporaryDirectory() as td:
            b = Path(td)
            src = make_tree(b / 'src')
            ext = b / 'extcache'
            ext.mkdir()
            sys.pycache_prefix = str(ext)
            try:
                r, so, se = run_cd(src, quiet=2)
                src_pyc = list(src.rglob('*.pyc'))
                ext_pyc = list(ext.rglob('*.pyc'))
                cs = Path(importlib.util.cache_from_source(str(src / 'pkg' / 'b.py')))
                inside_ext = str(cs).startswith(str(ext) + os.sep)
                ok = r is True and so == '' and (se == '') and (len(src_pyc) == 0) and (len(ext_pyc) == 4) and cs.is_file() and inside_ext
            finally:
                sys.pycache_prefix = saved
            return ok and sys.pycache_prefix == saved
    except Exception:
        try:
            sys.pycache_prefix = saved
        except Exception:
            pass
        return False

def check_env_prefix_child_import():
    with tempfile.TemporaryDirectory() as td:
        b = Path(td)
        src = b / 'srcmod'
        src.mkdir()
        (src / 'mymod.py').write_text('VALUE = 42\n', encoding='utf-8')
        ext = b / 'envcache'
        ext.mkdir()
        code = 'import sys; sys.path.insert(0, sys.argv[1]); import mymod; print(mymod.VALUE)'
        env = dict(os.environ)
        env['PYTHONPYCACHEPREFIX'] = str(ext)
        cp = subprocess.run([sys.executable, '-X', 'utf8', '-c', code, str(src)], cwd=str(b), env=env, capture_output=True, text=True, timeout=30)
        expected_name = 'mymod.' + TAG + '.pyc'
        found = list(ext.rglob(expected_name))
        return cp.returncode == 0 and cp.stdout.strip() == '42' and (cp.stderr == '') and (len(list(src.rglob('*.pyc'))) == 0) and (len(found) == 1) and found[0].is_file()

def check_legacy_and_param_guards():
    with tempfile.TemporaryDirectory() as td:
        b = Path(td)
        lg = b / 'lg'
        lg.mkdir()
        (lg / 'm.py').write_text('a = 1\n', encoding='utf-8')
        r_lg, so_lg, se_lg = run_cd(lg, legacy=True, quiet=2)
        w_err = ''
        try:
            compileall.compile_dir(str(lg), workers=-1)
        except ValueError as e:
            w_err = str(e)
        d_err = ''
        try:
            compileall.compile_dir(str(lg), ddir='/dst', stripdir='/src')
        except ValueError as e:
            d_err = str(e)
        cp_max = inspect.signature(compileall.compile_path).parameters['maxlevels'].default
        return r_lg is True and so_lg == '' and (se_lg == '') and (lg / 'm.pyc').is_file() and (not (lg / '__pycache__').exists()) and (w_err == 'workers must be greater or equal to 0') and (d_err == 'Destination dir (ddir) cannot be used in combination with stripdir or prependdir') and (cp_max == 0)

def main():
    checks = [('sig_defaults_verified', check_sig_defaults), ('default_tree_four_pyc', check_default_tree_four_pyc), ('maxlevels_depth_counts', check_maxlevels_depth_counts), ('default_skip_keeps_mtime', check_default_skip_keeps_mtime), ('force_true_rewrites_pyc', check_force_true_rewrites_pyc), ('syntax_error_returns_false', check_syntax_error_returns_false), ('quiet_three_levels_streams', check_quiet_three_levels_streams), ('runtime_prefix_external_cache', check_runtime_prefix_external_cache), ('env_prefix_child_import', check_env_prefix_child_import), ('legacy_and_param_guards', check_legacy_and_param_guards)]
    results = []
    for name, fn in checks:
        try:
            ok = fn() is True
        except Exception:
            ok = False
        results.append((name, ok))
    assert len(results) == 10 and all((v is True for _, v in results)), results
    for k, _ in results:
        print(f"{k}={('true' if _ else 'false')}")
if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sig_defaults_verified=true
default_tree_four_pyc=true
maxlevels_depth_counts=true
default_skip_keeps_mtime=true
force_true_rewrites_pyc=true
syntax_error_returns_false=true
quiet_three_levels_streams=true
runtime_prefix_external_cache=true
env_prefix_child_import=true
legacy_and_param_guards=true
```

![compileall 实测：目录递归深度、quiet 三档流向与缓存外置 终端实测输出截图](/images/python-compileall-dir-batch-pycache-prefix-output.png)

先看基础脚本第 1 到第 3 条输出：`sig_defaults_verified=true` 用 `inspect.signature` 钉死了 `compile_dir` 的真实默认值——`maxlevels` 是 `None`、`force` 是 `False`、`quiet` 是 `0`、`workers` 是 `1`、`legacy` 是 `False`，同时确认本机解释器缓存标签精确为 `cpython-313` 且初始 `sys.pycache_prefix` 为 `None`。缓存标签不要手写死，拼期望缓存文件名时用 `sys.implementation.cache_tag` 拼，跨小版本迁移脚本才不会写错文件名。接着 `default_tree_four_pyc=true` 在含 `a.py`、`pkg/b.py`、`pkg/deep/c.py`、`pkg/skipdir/d.py` 四文件的树上以 `quiet` 取 `2` 编译：返回值严格为原生布尔真，标准输出和标准错误长度都是 `0`，递归找到 `4` 个 `.pyc` 且父目录名全为 `__pycache__`，四个按缓存标签拼出的预期位置文件逐一存在。第 3 条 `maxlevels_depth_counts=true` 把层数语义坐实：`maxlevels` 为 `0` 时只有根目录的 `a` 缓存这 `1` 个文件，`pkg` 里的 `b.py` 都没被编译；`maxlevels` 为 `1` 时 `pkg/b.py` 被编出来使总数变成 `2`，而 `pkg/deep/c.py` 与 `pkg/skipdir/d.py` 仍未编译。源码里目录遍历函数的递归判断是深度值大于 `0` 且每下一层减 `1`，正好解释了这两个精确计数。

第 4、5 条对比了 `force` 的开关效果。`default_skip_keeps_mtime=true` 先完整预编译一次，间隔 `0.05` 秒后用默认参数跑第二遍：四个 `.pyc` 的 `st_mtime_ns` 前后完全相等，一个都没重写；同时截获的标准输出里仍然包含目录列表进度文本，却完全不包含编译动作进度文本，标准错误依然为空。原因在于 `compile_file` 源码里，非强制模式下读取源文件整数秒 mtime 打包成期望头，若与 `.pyc` 文件头一致就直接返回当前成功标记跳过写入，所以目录列表照样打印、编译动作整行省略。第 5 条 `force_true_rewrites_pyc=true` 随后以强制模式加完全静默再跑一遍：返回值仍为原生布尔真，缓存总数仍是 `4` 不会翻倍，但四个文件的纳秒修改时间全部严格大于之前记录的值——强制重编译是原地覆盖同名缓存文件，时间戳断言用严格大于配合短暂间隔在 NTFS 上多轮验证非常稳定。

第 6、7 条是全篇最重要的质量门与流向证据。`syntax_error_returns_false=true` 构造只有好文件和坏文件的目录，调用 `compile_dir` 并设 `quiet` 取 `2`：函数没有抛出异常，而是返回了类型严格为原生布尔的假值；与此同时好文件的 `.pyc` 已经生成在 `__pycache__` 下，坏文件的 `.pyc` 不存在，两段捕获流都是空串。源码里目录循环对每个文件失败只做把总成功标记置假而不跳出循环，`compile_file` 内部捕获编译阶段抛出的编译错误异常对象转成布尔返回，所以单个文件失败被转换成「本次假、总结果假但继续往后编」。`quiet_three_levels_streams=true` 进一步把三档 `quiet` 在同一坏目录上对比清楚：第 `0` 档返回假、标准错误为空而标准输出非空且同时含 `SyntaxError`、目录进度与编译进度字样；第 `1` 档返回假、标准错误仍为空、标准输出非空且含编译失败标题和 `SyntaxError`，但两类进度行全部消失；第 `2` 档则连错误文本也不打，两段流长度精确为 `0`。同一检查还补测了干净目录下第 `1` 档：因为没有错误可打，标准输出长度也是 `0`。这直接对应源码中控制进度打印的条件分支与 `quiet` 大于等于 `2` 提前跳过错误打印的结构。

最后三条验证缓存外置、环境变量与参数护栏。`runtime_prefix_external_cache=true` 在 `try` 块里把 `sys.pycache_prefix` 指向源码树外的空目录，`compile_dir` 跑完后源码树找到的 `.pyc` 数为 `0`、外部目录恰好 `4` 个，且 `importlib.util.cache_from_source` 对子包文件计算出的缓存路径落在外部目录前缀下并真实存在，`finally` 恢复后前缀回到原值 `None`。`env_prefix_child_import=true` 用子进程环境变量 `PYTHONPYCACHEPREFIX` 跑 `python -X utf8` 导入目标模块：子进程退出码 `0`、输出预期数值、标准错误为空，源码目录零 `.pyc`，外置目录里递归找到恰好 `1` 个目标模块缓存文件（不断言外置目录全局总数，因为解释器启动时加载的标准库缓存也会写进前缀目录）。第 10 条 `legacy_and_param_guards=true` 验证传统布局参数开启后直接在源码旁写出 `.pyc` 且不创建 `__pycache__` 目录，同时钉死两个护栏：负工作进程数抛消息精确的 `ValueError`，目标路径前缀与剥离前缀参数同传抛互斥 `ValueError`，并确认 `compile_path` 的默认深度是 `0`（与 `compile_dir` 默认不限深度正好相反）。

## 常见报错与排查对照

把上面实测过的边界行为浓缩成下面这张排障表，覆盖返回值误判、流重定向抓空、目录拼写不存在、排除正则写反以及缓存外置后路径找不到等高频事故，便于在 CI 构建或镜像预热失败时逐行对照定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `compile_dir` 当语句调用不判返回值导致坏文件上线 | `compile_dir` 对语法错误聚合返回布尔 `False` 而不抛异常，混入坏文件也不会中断进程 | CI 脚本必须显式判断返回布尔值，为 `False` 时主动 `raise SystemExit(1)` 让流水线失败 |
| 只重定向 `sys.stderr` 去抓编译报错结果抓了个空 | `compileall` 内所有进度与错误详情都用 `print` 写到 `sys.stdout`，标准错误流始终为空 | 用标准库输出重定向配合内存字符串对象截流，或直接用 `quiet` 取 `2` 静默后只看返回值 |
| 以为 `quiet` 取 `1` 能完全静默，结果 CI 日志还是打出 `SyntaxError` | `quiet` 取 `1` 只关掉目录与编译进度打印，遇到失败仍打印错误标题与异常详情到标准输出 | 完全不想要任何打印（包括坏文件诊断）用 `quiet` 取 `2`；想直接看失败原因才保留 `quiet` 取 `1` |
| 源码目录路径写错不存在，`compile_dir` 居然返回 `True` | 底层 `_walk_dir` 捕获列目录的 `OSError` 后返回空列表，外层循环不执行使成功标记保持 `True` | 调用前先 `Path(d).is_dir()` 自检目录存在；不要只靠 `compile_dir` 返回值判断路径拼写是否正确 |
| 给 `compile_dir` 传 `rx` 想只编译某类文件，结果该类全被漏掉 | `rx` 匹配成功时函数直接返回当前成功标记提前退出，语义是排除匹配项而非只包含匹配项 | 把 `rx` 当排除正则使用（如跳过特定文件名），并在测试里断言目标文件确实生成了缓存 |
| 同一秒内改了源码且字节长度没变，旧 `.pyc` 依然被复用 | 默认时间戳模式只比对整数秒修改时间与头部字节，同秒同长度改动不会触发重新编译 | 构建打包或改完立即预热缓存时显式传 `force` 设为真，强制无视时间戳头重新编译所有 `.py` |
| 设了 `sys.pycache_prefix` 后在外部缓存根目录找不到对应文件 | 外置缓存按源码完整路径镜像生成多级目录结构，不在外部目录根下平铺文件名，只看一层会漏 | 用 `importlib.util.cache_from_source` 计算准确目标路径，或在外部缓存目录上递归查找模块缓存 |
| 容器只读挂载源码层时希望预编译缓存放到独立可写层 | 默认字节码缓存落在源码旁 `__pycache__`，只读源码目录不适合直接写入缓存子目录 | 启动前设 `PYTHONPYCACHEPREFIX` 指向可写外置目录，或运行期改 `sys.pycache_prefix` 并用 `finally` 恢复 |

## 进阶机制拆解：排除正则、秒级时间戳盲区与多档缓存

基础脚本覆盖了最常用的目录批量编译契约，进阶脚本进一步验证 `compile_dir` 及同模块 `compile_path` 的底层边界：不存在的目录为何返回真、排除正则如何跳过文件、同一整数秒内改代码为何被当成最新缓存跳过、`optimize` 传列表如何一次产出多档缓存，以及 `ddir`、`stripdir`、`prependdir` 究竟改的是磁盘文件位置还是代码对象里记录的 `co_filename` 路径。所有用例均在自动清理的临时目录内执行，涉及 `sys.path` 的测试都在 `finally` 恢复原列表并断言无残留。

```python
import compileall
import contextlib
import importlib.util
import io
import marshal
import os
import re
import sys
import tempfile
from pathlib import Path
TAG = sys.implementation.cache_tag

def run_cd(d, **kw):
    so, se = (io.StringIO(), io.StringIO())
    with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
        r = compileall.compile_dir(str(d), **kw)
    return (r, so.getvalue(), se.getvalue())

def exec_pyc_const(path):
    data = Path(path).read_bytes()
    ns = {}
    exec(marshal.loads(data[16:]), ns)
    return ns

def check_missing_dir_returns_true():
    with tempfile.TemporaryDirectory() as td:
        missing = Path(td) / 'no_such_src_dir'
        r0, so0, se0 = run_cd(missing, quiet=0)
        r1, so1, se1 = run_cd(missing, quiet=1)
        r2, so2, se2 = run_cd(missing, quiet=2)
        return r0 is True and r1 is True and (r2 is True) and (se0 == '') and (se1 == '') and (se2 == '') and (len(so0) > 0) and ("Can't list" in so0) and (len(so1) > 0) and ("Can't list" in so1) and (so2 == '') and (not missing.exists())

def check_walk_skips_pycache_and_nonpy():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'tree'
        (root / '__pycache__').mkdir(parents=True)
        (root / '__pycache__' / 'stray.py').write_text('s = 1\n', encoding='utf-8')
        (root / 'notes.txt').write_text('plain text\n', encoding='utf-8')
        (root / 'real.py').write_text('x = 5\n', encoding='utf-8')
        r, so, se = run_cd(root, quiet=2)
        pycs = [p.relative_to(root).as_posix() for p in root.rglob('*.pyc')]
        expected = '__pycache__/real.' + TAG + '.pyc'
        return r is True and so == '' and (se == '') and (pycs == [expected])

def check_rx_pattern_excludes_matches():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'rx'
        root.mkdir()
        for nm in ('a.py', 'b.py', 'c.py'):
            (root / nm).write_text('v = 1\n', encoding='utf-8')
        r, so, se = run_cd(root, rx=re.compile('b\\.py$'), quiet=2)
        pyc_names = sorted((p.name for p in root.rglob('*.pyc')))
        expected = sorted(['a.' + TAG + '.pyc', 'c.' + TAG + '.pyc'])
        return r is True and so == '' and (se == '') and (pyc_names == expected)

def check_same_second_mtime_stale_cache():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'src'
        root.mkdir()
        mp = root / 'm.py'
        mp.write_text('x = 1\n', encoding='utf-8')
        os.utime(mp, (1700000000, 1700000000))
        r1, _, _ = run_cd(root, quiet=2)
        pyc = root / '__pycache__' / ('m.' + TAG + '.pyc')
        mt1 = pyc.stat().st_mtime_ns
        v1 = exec_pyc_const(pyc)['x']
        mp.write_text('x = 2\n', encoding='utf-8')
        os.utime(mp, (1700000000, 1700000000))
        r2, so2, se2 = run_cd(root, quiet=0)
        v2 = exec_pyc_const(pyc)['x']
        mt2 = pyc.stat().st_mtime_ns
        r3, _, _ = run_cd(root, force=True, quiet=2)
        v3 = exec_pyc_const(pyc)['x']
        return r1 is True and r2 is True and (r3 is True) and (v1 == 1) and (v2 == 1) and (v3 == 2) and (mt1 == mt2) and ('Compiling ' not in so2) and (se2 == '')

def check_multi_optimize_assert_strip():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'src'
        root.mkdir()
        op = root / 'mod.py'
        op.write_text('assert False, "boom"\nval = 7\n', encoding='utf-8')
        r, so, se = run_cd(root, optimize=[0, 2], quiet=2)
        p0 = root / '__pycache__' / ('mod.' + TAG + '.pyc')
        p2 = root / '__pycache__' / ('mod.' + TAG + '.opt-2.pyc')
        p0_match = str(p0) == importlib.util.cache_from_source(str(op))
        p2_match = str(p2) == importlib.util.cache_from_source(str(op), optimization=2)
        err0 = None
        try:
            exec_pyc_const(p0)
        except AssertionError as e:
            err0 = str(e)
        ns2 = exec_pyc_const(p2)
        pyc_count = len(list(root.rglob('*.pyc')))
        return r is True and so == '' and (se == '') and p0.is_file() and p2.is_file() and (pyc_count == 2) and p0_match and p2_match and (err0 == 'boom') and (ns2.get('val') == 7)

def check_ddir_rewrites_recorded_filename():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'src'
        root.mkdir()
        (root / 'top.py').write_text('q = 9\n', encoding='utf-8')
        r, so, se = run_cd(root, ddir='FAKE_BUILD', quiet=2)
        p_d = root / '__pycache__' / ('top.' + TAG + '.pyc')
        co = marshal.loads(p_d.read_bytes()[16:])
        expected_cf = os.path.join('FAKE_BUILD', 'top.py')
        return r is True and so == '' and (se == '') and p_d.is_file() and (co.co_filename == expected_cf) and (str(root) not in co.co_filename)

def check_stripdir_prependdir_co_filename():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'src'
        root.mkdir()
        (root / 'top.py').write_text('q = 9\n', encoding='utf-8')
        r, so, se = run_cd(root, stripdir=str(root), prependdir='PKG_ROOT', quiet=2)
        p_d = root / '__pycache__' / ('top.' + TAG + '.pyc')
        co = marshal.loads(p_d.read_bytes()[16:])
        expected_cf = os.path.join('PKG_ROOT', 'top.py')
        conflict_err = ''
        try:
            compileall.compile_dir(str(root), ddir='/dst', prependdir='/pre')
        except ValueError as e:
            conflict_err = str(e)
        return r is True and so == '' and (se == '') and p_d.is_file() and (co.co_filename == expected_cf) and (conflict_err == 'Destination dir (ddir) cannot be used in combination with stripdir or prependdir')

def check_compile_path_short_circuit_false():
    orig_sp = list(sys.path)
    try:
        with tempfile.TemporaryDirectory() as td:
            b = Path(td)
            d1 = b / 'sys1'
            d2 = b / 'sys2'
            d1.mkdir()
            d2.mkdir()
            (d1 / 'bad1.py').write_text('def broken(:\n    pass\n', encoding='utf-8')
            (d2 / 'good2.py').write_text('g = 1\n', encoding='utf-8')
            try:
                sys.path[:] = [str(d1), str(d2), '']
                so, se = (io.StringIO(), io.StringIO())
                with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
                    rc = compileall.compile_path(skip_curdir=1, maxlevels=0, force=True, quiet=2)
            finally:
                sys.path[:] = orig_sp
            return rc is False and so.getvalue() == '' and (se.getvalue() == '') and (len(list(d1.rglob('*.pyc'))) == 0) and (len(list(d2.rglob('*.pyc'))) == 0) and (sys.path == orig_sp)
    except Exception:
        sys.path[:] = orig_sp
        return False

def check_compile_path_sys_path_scan():
    orig_sp = list(sys.path)
    try:
        with tempfile.TemporaryDirectory() as td:
            b = Path(td)
            d1 = b / 'p1'
            d2 = b / 'p2'
            (d2 / 'sub').mkdir(parents=True)
            d1.mkdir()
            (d1 / 'top_a.py').write_text('a = 1\n', encoding='utf-8')
            (d2 / 'top_b.py').write_text('b = 2\n', encoding='utf-8')
            (d2 / 'sub' / 'deep_b.py').write_text('c = 3\n', encoding='utf-8')
            try:
                sys.path[:] = [str(d1), str(d2), '']
                so1, se1 = (io.StringIO(), io.StringIO())
                with contextlib.redirect_stdout(so1), contextlib.redirect_stderr(se1):
                    r1 = compileall.compile_path(skip_curdir=1, maxlevels=0, force=True, quiet=1)
            finally:
                sys.path[:] = orig_sp
            top_a = d1 / '__pycache__' / ('top_a.' + TAG + '.pyc')
            top_b = d2 / '__pycache__' / ('top_b.' + TAG + '.pyc')
            deep_b = d2 / 'sub' / '__pycache__' / ('deep_b.' + TAG + '.pyc')
            return r1 is True and 'Skipping current directory' in so1.getvalue() and (se1.getvalue() == '') and top_a.is_file() and top_b.is_file() and (not deep_b.exists()) and (sys.path == orig_sp)
    except Exception:
        sys.path[:] = orig_sp
        return False

def check_legacy_vs_default_layout():
    with tempfile.TemporaryDirectory() as td:
        b = Path(td)
        d_def = b / 'def'
        d_lg = b / 'lg'
        d_def.mkdir()
        d_lg.mkdir()
        (d_def / 'm.py').write_text('a = 1\n', encoding='utf-8')
        (d_lg / 'm.py').write_text('a = 1\n', encoding='utf-8')
        r_def, _, _ = run_cd(d_def, quiet=2)
        r_lg, _, _ = run_cd(d_lg, legacy=True, quiet=2)
        def_pyc = d_def / '__pycache__' / ('m.' + TAG + '.pyc')
        return r_def is True and r_lg is True and def_pyc.is_file() and (not (d_def / 'm.pyc').exists()) and (d_lg / 'm.pyc').is_file() and (not (d_lg / '__pycache__').exists())

def main():
    checks = [('missing_dir_returns_true', check_missing_dir_returns_true), ('walk_skips_pycache_nonpy', check_walk_skips_pycache_and_nonpy), ('rx_excludes_matching_paths', check_rx_pattern_excludes_matches), ('same_second_stale_skip', check_same_second_mtime_stale_cache), ('multi_opt_assert_stripped', check_multi_optimize_assert_strip), ('ddir_only_changes_filename', check_ddir_rewrites_recorded_filename), ('stripdir_prependdir_mapping', check_stripdir_prependdir_co_filename), ('compile_path_short_circuit', check_compile_path_short_circuit_false), ('compile_path_maxlevels_zero', check_compile_path_sys_path_scan), ('legacy_sibling_layout_diff', check_legacy_vs_default_layout)]
    results = []
    for name, fn in checks:
        try:
            ok = fn() is True
        except Exception:
            ok = False
        results.append((name, ok))
    assert len(results) == 10 and all((v is True for _, v in results)), results
    for k, _ in results:
        print(f"{k}={('true' if _ else 'false')}")
if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
missing_dir_returns_true=true
walk_skips_pycache_nonpy=true
rx_excludes_matching_paths=true
same_second_stale_skip=true
multi_opt_assert_stripped=true
ddir_only_changes_filename=true
stripdir_prependdir_mapping=true
compile_path_short_circuit=true
compile_path_maxlevels_zero=true
legacy_sibling_layout_diff=true
```

前两组输出揭示了目录遍历阶段的两个静默通过行为。`missing_dir_returns_true=true` 对完全不存在的目录路径分别用 `quiet` 的 `0`、`1`、`2` 三档调用 `compile_dir`：三次返回值居然全部是原生布尔真，三段标准错误全空；其中前两档标准输出都非空且包含无法列出目录的提示，而第 `2` 档标准输出也是空串，目标目录自始至终没有被创建出来。看 `_walk_dir` 源码就明白为什么：列目录抛出的系统错误异常被捕获后只在 `quiet < 2` 时打印一句提示，随后把名字列表设为空列表，外层文件循环零次执行，初始为真的成功标记原封不动返回。这条输出和基础篇「坏文件返回假」放在一起构成完整判断：文件存在但语法坏返回假，目录压根不存在反而返回真。第 2 条 `walk_skips_pycache_nonpy=true` 在树里故意放入缓存目录里的游离 `.py`、普通文本文件以及正常源码文件：编译返回真且两段流为空，整棵树里只多出 `1` 个预期模块缓存——目录遍历遇到名字恰好是 `__pycache__` 的目录直接跳过不进入，既不编译里面的游离脚本也不套娃生成嵌套缓存目录，非目录的非 `.py` 文件虽然被枚举出来也被单文件编译入口按扩展名过滤忽略。第 3 条 `rx_excludes_matching_paths=true` 用排除正则匹配以 `b.py` 结尾的路径去扫描三个文件：结果只生成另外两个文件的缓存，目标文件被排除，函数返回真且静默无输出——再次实证排除语义，且匹配对象是完整文件路径而不是单纯文件名。

第 4、5 条深入 `.pyc` 内容与失效判断机制。`same_second_stale_skip=true` 用 `os.utime` 把源文件修改时间显式钉死在固定整数秒时间戳上（不靠机器时钟快慢碰运气），先写入数值 `1` 的赋值语句编译出缓存并用 `marshal` 跳过 16 字节头部读出代码对象执行得到 `1`；随后把源码改成字节长度完全相同的数值 `2` 赋值并再次把修改时间钉回同一个整数秒。此时以默认非强制模式编译：返回真、`.pyc` 纳秒修改时间不变、标准输出里没有编译动作进度行，执行缓存代码拿到的值仍然是旧值 `1`；只有接着传强制参数重编后，代码里的值才变成 `2`。这解释了为什么时间戳模式在同一秒内改完立即构建的场景会用到旧缓存。第 5 条 `multi_opt_assert_stripped=true` 给优化档位参数传包含两档的列表：一次调用就产出两个缓存文件——默认无优化后缀名文件与带 `.opt-2` 标记文件，各自路径都与标准库缓存路径函数算出的结果一致。测试模块里写了主动断言失败语句和变量赋值：直接执行未优化档缓存里的代码对象会抛断言错误且消息符合预期，执行优化档代码则顺利跑完并完成赋值，说明断言剥离确实体现在各自独立的缓存文件里。项目里要为不同运行模式一次性预热多档字节码，传一个档位列表就能完成。

第 6、7 条澄清路径映射参数的真实用途——它们不是缓存物理输出目录重定向。`ddir_only_changes_filename=true` 传虚拟目标前缀后，物理 `.pyc` 依然落在原源码目录的 `__pycache__` 下并真实存在，但从缓存字节流里用 `marshal` 读出的代码对象 `co_filename` 变成了以虚拟前缀拼出的相对路径（与路径拼接函数结果精确相等），且不再包含真实临时目录路径。`stripdir_prependdir_mapping=true` 验证先剥掉源码根前缀再拼新前缀的效果：代码对象记录路径精确等于新前缀加文件名拼出的路径，物理缓存位置仍在原 `__pycache__`，并补测了目标前缀与前置拼接前缀同传同样抛出互斥 `ValueError`。这对可复现构建很有价值：CI 打包机绝对路径或容器内构建路径五花八门，编译进字节码的文件名属性决定将来异常堆栈里显示的源码路径，用这组参数可以把堆栈路径统一成干净的部署路径而不改变缓存落盘位置。

最后三条区分路径列表编译与单目录编译的聚合逻辑，并对比传统布局。`compile_path_short_circuit=true` 把模块搜索路径列表临时替换成「含坏文件的目录一、含好文件的目录二、空串当前目录」后调用 `compile_path` 并关掉当前目录跳过深度限制为顶层：返回假，目录一没有产出缓存符合预期，但目录二里好文件的缓存居然也没生成！原因是 `compile_path` 源码里用逻辑与运算串联每次目录编译结果——Python 的逻辑与一旦左侧累计结果变成假就短路不再调用右侧函数，后续搜索路径目录被整批跳过。测试结束后在 `finally` 恢复原搜索路径列表并断言逐元素相等。第 9 条 `compile_path_maxlevels_zero=true` 在两个都合法的目录上验证默认深度：由于默认递归层数为 `0`，它只编译每个搜索路径目录顶层的 `.py` 而跳过子目录里的文件，两个顶层缓存都存在而深层缓存不存在；当静默档位为 `1` 时标准输出里会出现跳过当前目录的提示（跳过空串当前目录项且静默档位小于 `2` 就会打印这行，而第 `2` 档会连它也静默），标准错误依然为空。收尾的 `legacy_sibling_layout_diff=true` 并排对比默认模式与传统布局模式：默认模式只产出 `__pycache__` 下的带缓存标签文件、源码旁无缓存；传统布局模式只产出源码旁的同名缓存、完全不建缓存子目录，两条路径各自都返回真。

## 注意事项与适用边界

- 实验目录放在自动清理的临时目录里，不碰项目源码缓存；改动 `sys.pycache_prefix` 必须在 `finally` 恢复原值并断言恢复成功，避免影响同进程后续测试。
- 完全静默档会连同语法错误详情一起吞掉只剩布尔结果；建议先用静默档跑预编译，失败时再开只打错误档把截获的标准输出写进构建日志方便定位坏文件。
- 启动前设的环境变量缓存前缀会连解释器启动时加载的标准库缓存也写进外置目录，外置总数会大于源码文件数；断言按目标模块名查找，别断言全局总数。
- 并发工作进程数设为非 `1` 时底层改用进程池，在 Windows 上会重新导入主模块；没有主入口保护的脚本不宜贸然开大并发数，本篇结论均在默认单进程下实测。

