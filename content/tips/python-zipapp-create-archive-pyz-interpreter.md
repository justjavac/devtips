---
title: Python zipapp 打包 .pyz 可执行归档：ZipAppError、入口模板与 shebang 边界实测
slug: python-zipapp-create-archive-pyz-interpreter
summary: 实测 zipapp 打包校验、入口模板返回值忽略与 filter 边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-30'
publishedAt: '2026-09-30'
tags:
- python
- zipapp
- pyz
- packaging
---

Python 标准库 zipapp 可以把目录打包成单个 .pyz 可执行压缩包直接交给 python 运行，但入口函数返回值会被忽略、默认会把 __pycache__ 一起打进去、filter 过滤目录不会连带过滤子文件，遇到已有 __main__.py 时再传 main 会直接抛 ZipAppError。

想把一个小工具发给同事又不想要完整安装包时，.pyz（zip application）是最轻量的交付形态之一：一个文件，`python app.pyz` 就能跑，带 shebang 且在 Unix 上赋予执行权限后甚至能像脚本一样直接执行。标准库 zipapp 模块的 `__all__` 只有三项（`ZipAppError`、`create_archive`、`get_interpreter`），上手极快。

可一旦从「跑通的 demo」走向「给团队发正式工具包」，就有不少实测才清楚的细节：`ZipAppError` 其实是 `ValueError` 的子类；`create_archive` 成功时返回 `None` 而不是目标路径；`target` 省略时在目录源旁边生成同名 `.pyz`；`compressed=False` 默认值意味着纯未压缩存储且 `__pycache__` 原样打入；`main="pkg:go"` 生成的入口 `__main__.py` 只是直接调用函数而不接 `sys.exit`，所以函数 `return 5` 进程退出码仍是 **0**；更微妙的是把输出路径放进源目录里第一次能打包成功、第二次跑就会被覆盖保护拒绝。

本篇在 Python 3.13.10 上把全部参数分支、生成模板文本、覆盖保护触发时机、`get_interpreter` 文件游标副作用、内存 BytesIO 接口和复制归档 shebang 行为逐条实测，附完整可复现的沙盒脚本。

## 操作与核心参数

下面这段核心代码用 `tempfile.TemporaryDirectory()` 隔离测试目录，演示了默认压缩与过滤行为、`interpreter` shebang 写入与读取、`main` 生成入口模板及返回值被忽略、覆盖保护异常以及 `io.BytesIO` 纯内存目标。所有临时文件退出上下文自动清理，直接保存运行即可。

```python
import io
import subprocess
import sys
import tempfile
import zipapp
import zipfile
from pathlib import Path

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    src = root / "app_src"
    (src / "sub").mkdir(parents=True)
    (src / "__main__.py").write_text('import sys\nprint("APP_ENTRY", sys.argv[1:])\n', encoding="utf-8", newline="\n")
    (src / "sub" / "helper.py").write_text("VALUE = 42\n", encoding="utf-8", newline="\n")
    (src / "__pycache__").mkdir()
    (src / "__pycache__" / "junk.pyc").write_bytes(b"FAKE")

    # 1. 默认压缩为 ZIP_STORED 且不过滤 __pycache__；自定义 filter 按相对 arcname Path 过滤
    plain = root / "plain.pyz"
    zipapp.create_archive(str(src), target=str(plain))
    with zipfile.ZipFile(plain) as zf:
        print("default names =", sorted(zf.namelist()))
        print("default compress types =", sorted({i.compress_type for i in zf.infolist()}))

    # 2. compressed=True 用 ZIP_DEFLATED（目录条目仍存为 STORED）；interpreter 写 shebang；main 模板自动生成 __main__.py
    no_main_src = root / "lib_src"
    (no_main_src / "mypkg").mkdir(parents=True)
    (no_main_src / "mypkg" / "__init__.py").write_text(
        'def go():\n    print("GO_CALLED")\n    return 5\n', encoding="utf-8", newline="\n"
    )
    pyz = root / "app.pyz"
    zipapp.create_archive(
        str(no_main_src), target=str(pyz), interpreter="/usr/bin/env python3",
        main="mypkg:go", compressed=True,
        filter=lambda p: "__pycache__" not in p.parts,
    )
    print("shebang interpreter =", zipapp.get_interpreter(str(pyz)))
    with zipfile.ZipFile(pyz) as zf:
        print("generated __main__.py =", repr(zf.read("__main__.py").decode("utf-8")))

    # 入口函数 return 5 不会成为进程退出码（模板只调用函数不接 sys.exit）
    r = subprocess.run([sys.executable, str(pyz)], capture_output=True, text=True, encoding="utf-8", timeout=20)
    print("run rc / stdout =", r.returncode, repr(r.stdout))

    # 3. ZipAppError 是 ValueError 子类；bytesIO 内存目标可用且不关闭调用者流
    try:
        zipapp.create_archive(str(src), target=str(src / "__main__.py"))
    except zipapp.ZipAppError as e:
        print("overwrite guard ZipAppError (ValueError subclass) =", isinstance(e, ValueError))
        print("guard message =", str(e).split(" overwrites")[1])

    buf = io.BytesIO()
    zipapp.create_archive(str(src), target=buf, interpreter="py3")
    print("bytesIO len>0 and still open =", len(buf.getvalue()) > 0, not buf.closed)
```

| 使用要点 | 本机实测行为 | 使用要点 |
|---|---|---|
| '`create_archive` 完整签名 | `(source, target=None, interpreter=None, main=None, filter=None, compressed=False)`；成功返回 `None` | 不要拿返回值当输出路径，输出路径需自己保留或按默认规则推导' |
| '`main` 入口字符串格式 | 必须含单个冒号 `mod:fn` 且两侧点分段都是合法标识符；可用 `a.b:Cls.method` 多层属性 | 空模块 `:fn`、空函数 `mod:`、多冒号 `a:b:c`、连字符模块名均报 ZipAppError' |
| '`interpreter` 参数 | 非 None 时在归档最前面写入 `#!` 加该字符串加换行；目录源且目标为文件路径时还会附加可执行权限位 | 写 `python3` 还是 `/usr/bin/env python3` 要匹配目标环境 PATH 约定' |
| '`compressed` 默认 False | False 时文件以 `ZIP_STORED`（压缩类型码 0）存储；True 时文件以 `ZIP_DEFLATED`（类型码 8）压缩，但目录条目仍是 0 | 追求小体积传 `compressed=True`；判断压缩率时别把目录条目算进去' |
| '`filter` 回调入参 | 收到的是相对源目录的相对路径 Path（如 `Path("sub/x.py")`），对每个文件与目录各调用一次 | 排除缓存目录用路径分段判断 `' + '__pycache__' + '` 不在 parts 中，别只按目录名过滤' |
| '`get_interpreter(archive)` | 接受文件路径、PathLike 或二进制文件对象；首两字节是 `#!` 则返回该行字符串，否则返回 `None` | 传入文件对象时不会替你关闭，且文件游标会停在读完位置' |

## 为什么 CI 里 .pyz 包「第二次构建失败」「函数返回错误码 CI 却绿了」

先解一个让很多构建脚本困惑的坑：为了省目录，你把输出路径设在源目录内部，比如 `create_archive("src", target="src/app.pyz", ...)`。第一次构建跑得好好的——因为源码先执行 `files_to_add = sorted(source.rglob("*"))` 在目标文件还不存在时收集快照，覆盖保护检查 `if target in files_to_add` 没命中，于是正常产出了压缩包（而且包内不会包含正在写的自己）。结果第二天源目录里已经有上次留下的 `src/app.pyz` 了，再跑同一条命令直接炸出 `ZipAppError`，报错原文是 `The target archive ... overwrites one of the source files.`（前缀后半段固定）！这个保护检查发生在打开目标文件写入之前——实测把 `target` 指向已存在的源文件如 `lib.py` 时也会触发同样拒绝，且原 `lib.py` 字节内容一个字节都没被破坏。所以干净的工程做法永远把 `.pyz` 产物输出到源目录之外的独立 `dist` 目录，或者每次打包前先清理旧目标（虽然清理已存在旧目标也能避开第二次报错，但放在源外更干净，也不会让旧归档混进下次文件收集清单）。

第二个让 CI 假绿的问题是 `main` 入口模板。当你写 `main="mypkg:go"` 且源目录没有 `__main__.py` 时，zipapp 用 `MAIN_TEMPLATE` 生成三行代码：编码声明注释、`import mypkg` 和 `mypkg.go()`——最后一行**没有** `sys.exit(...)` 包裹！实测把 `go()` 写成打印一行后 `return 5`，打包后运行整个 .pyz 子进程拿到的退出码是 **0** 而不是 5；而另一组在入口函数里显式 `raise SystemExit(7)` 的测试，子进程退出码精确变成 **7**（stderr 为空，因为 `SystemExit` 带整数退出码时不打印堆栈）。所以你的 `go()` 要么自己显式 `sys.exit(main())` 或抛 `SystemExit(code)`，要么让 `main` 指向的函数内部处理退出码——只写一个 `return exit_code` 然后指望 zipapp 帮你退出，线上任务失败会被 CI 当成成功放行！

第三个是 `filter` 对目录的语义。很多人想当然地写 `filter=lambda p: p.name != "__pycache__"`，以为拒绝目录项后里面的文件自然也进不去。实测 zipapp 的实现是把 `source.rglob("*")` 摊平成排好序的平面列表，对每个条目独立问一次 `filter(arcname)`——对目录 `subd` 返回 False 只是**没往 zip 里写目录条目本身**，紧接着轮到 `subd/x.py` 时 `p.name` 是 `x.py` 判断通过，结果包里没有目录项却出现了 `subd/x.py` 文件（zip 格式允许没有显式目录项的文件，解压程序照样能解出目录结构）！正确写法是检查路径分段：`"__pycache__" not in p.parts and p.suffix != ".pyc"`，这样才能同时把缓存目录和里面所有 `.pyc` 都干净排除。注意 `main` 生成的合成 `__main__.py` **不会**传给 `filter`（实测 filter 收到的键里只有真实文件 `lib.py`，生成入口仍会写入归档）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import io
import subprocess
import sys
import tempfile
import warnings
import zipapp
import zipfile
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def run_pyz(p, *args):
    r = subprocess.run([sys.executable, str(p), *args], capture_output=True, text=True, encoding='utf-8', timeout=20)
    return r.returncode, r.stdout, r.stderr


ROOT = Path(tempfile.mkdtemp(prefix='za-basic-'))

try:
    def c_meta():
        sig = str(inspect.signature(zipapp.create_archive))
        mro = zipapp.ZipAppError.__mro__
        return (zipapp.__all__ == ['ZipAppError', 'create_archive', 'get_interpreter']
                and sig == '(source, target=None, interpreter=None, main=None, filter=None, compressed=False)'
                and mro[:3] == (zipapp.ZipAppError, ValueError, Exception)
                and zipapp.MAIN_TEMPLATE == '# -*- coding: utf-8 -*-\nimport {module}\n{module}.{fn}()\n'
                and zipapp.shebang_encoding == 'utf-8')
    add('public_all_signature_exception_mro_template_and_encoding_consts', c_meta)

    def c_no_entry_error():
        s = ROOT / 'no_entry_src'
        s.mkdir()
        (s / 'util.py').write_text('X = 1\n', encoding='utf-8')
        tgt = ROOT / 'no_entry.pyz'
        err = None
        try:
            zipapp.create_archive(str(s), target=str(tgt))
        except Exception as e:
            err = e
        return (isinstance(err, zipapp.ZipAppError) and isinstance(err, ValueError)
                and str(err) == 'Archive has no entry point' and not tgt.exists())
    add('dir_without_main_py_and_no_main_raises_zipapp_error_and_writes_nothing', c_no_entry_error)

    def c_default_archive():
        s = ROOT / 'src_def'
        s.mkdir()
        (s / '__main__.py').write_text('import sys\nprint("MAIN_OK", sys.argv[1:])\n', encoding='utf-8')
        (s / 'lib.py').write_text('VAL = 42\n', encoding='utf-8')
        (s / '__pycache__').mkdir()
        (s / '__pycache__' / 'cached.pyc').write_bytes(b'FAKE_PYC')
        t = ROOT / 'def.pyz'
        ret = zipapp.create_archive(str(s), target=str(t))
        with zipfile.ZipFile(t) as zf:
            names = sorted(zf.namelist())
            ctypes = {i.compress_type for i in zf.infolist()}
        rc, out, serr = run_pyz(t, 'a1', 'b 2')
        return (ret is None and t.exists()
                and names == ['__main__.py', '__pycache__/', '__pycache__/cached.pyc', 'lib.py']
                and ctypes == {zipfile.ZIP_STORED} and zipfile.ZIP_STORED == 0
                and rc == 0 and out == "MAIN_OK ['a1', 'b 2']\n" and serr == '')
    add('default_uncompressed_zip_stored_includes_pycache_and_runs_with_args', c_default_archive)

    def c_compressed_filter_main():
        s = ROOT / 'src_cf'
        (s / 'sub').mkdir(parents=True)
        (s / 'sub' / 'x.py').write_text('X = 1\n', encoding='utf-8')
        (s / 'lib.py').write_text('def run():\n    print("LIB_RAN")\n    return 99\n', encoding='utf-8')
        t = ROOT / 'comp.pyz'
        seen = []

        def flt(p):
            seen.append(p)
            return p.name != 'skip_me'

        zipapp.create_archive(str(s), target=str(t), main='lib:run', filter=flt, compressed=True)
        with zipfile.ZipFile(t) as zf:
            names = sorted(zf.namelist())
            ctypes = {i.compress_type for i in zf.infolist() if not i.is_dir()}
            dir_ctypes = {i.compress_type for i in zf.infolist() if i.is_dir()}
            gen_main = zf.read('__main__.py').decode('utf-8')
        rc, out, serr = run_pyz(t)
        expected_main = zipapp.MAIN_TEMPLATE.format(module='lib', fn='run')
        return (ctypes == {zipfile.ZIP_DEFLATED} and dir_ctypes <= {zipfile.ZIP_STORED} and zipfile.ZIP_DEFLATED == 8
                and all(not p.is_absolute() for p in seen)
                and '__main__.py' not in [p.name for p in seen]
                and '__main__.py' in names and gen_main == expected_main
                and rc == 0 and out == 'LIB_RAN\n' and serr == '')
    add('compressed_true_uses_deflate_and_filter_relative_paths_and_generated_main', c_compressed_filter_main)

    def c_interpreter_shebang_and_zip_read():
        s = ROOT / 'src_sh'
        s.mkdir()
        (s / '__main__.py').write_text('print("SH_OK")\n', encoding='utf-8')
        t = ROOT / 'sh.pyz'
        zipapp.create_archive(str(s), target=str(t), interpreter='/usr/bin/env python3')
        raw = t.read_bytes()
        gi = zipapp.get_interpreter(str(t))
        with zipfile.ZipFile(t) as zf:
            m_bytes = zf.read('__main__.py')
        rc, out, serr = run_pyz(t)
        return (raw.startswith(b'#!/usr/bin/env python3\n') and gi == '/usr/bin/env python3'
                and m_bytes.decode('utf-8').replace('\r\n', '\n') == 'print("SH_OK")\n' and rc == 0 and out == 'SH_OK\n' and serr == '')
    add('interpreter_shebang_prefix_zipfile_reads_past_it_and_get_interpreter_path', c_interpreter_shebang_and_zip_read)

    def c_conflict_and_invalid_main():
        s_main = ROOT / 'src_has_main'
        s_main.mkdir()
        (s_main / '__main__.py').write_text('pass\n', encoding='utf-8')
        (s_main / 'lib.py').write_text('def run():\n    pass\n', encoding='utf-8')
        e1 = None
        try:
            zipapp.create_archive(str(s_main), target=str(ROOT / 'c1.pyz'), main='lib:run')
        except Exception as e:
            e1 = e
        s_plain = ROOT / 'src_plain_for_m'
        s_plain.mkdir()
        (s_plain / 'lib.py').write_text('def run():\n    pass\n', encoding='utf-8')
        bad_msgs = []
        for m in ('nocolon', 'a:b:c', ':fn', 'mod:'):
            try:
                zipapp.create_archive(str(s_plain), target=str(ROOT / ('bad_' + str(len(bad_msgs)) + '.pyz')), main=m)
                bad_msgs.append('NO_ERR')
            except Exception as e:
                bad_msgs.append((type(e) is zipapp.ZipAppError, str(e)))
        expected_bad = [(True, 'Invalid entry point: ' + m) for m in ('nocolon', 'a:b:c', ':fn', 'mod:')]
        return (type(e1) is zipapp.ZipAppError and str(e1) == 'Cannot specify entry point if the source has __main__.py' and bad_msgs == expected_bad)
    add('conflict_main_with_main_py_and_four_invalid_main_formats_zipapp_error', c_conflict_and_invalid_main)

    def c_target_none_and_missing_source():
        s = ROOT / 'mysrc'
        s.mkdir()
        (s / '__main__.py').write_text('print(1)\n', encoding='utf-8')
        ret = zipapp.create_archive(str(s), target=None)
        sibling = s.with_suffix('.pyz')
        miss_err = None
        try:
            zipapp.create_archive(str(ROOT / 'no_such_dir_xyz'), target=str(ROOT / 'm.pyz'))
        except Exception as e:
            miss_err = e
        return (ret is None and sibling.exists() and sibling.name == 'mysrc.pyz'
                and type(miss_err) is zipapp.ZipAppError and str(miss_err) == 'Source does not exist')
    add('target_none_creates_sibling_pyz_returns_none_and_missing_source_message', c_target_none_and_missing_source)

    def c_main_return_value_ignored():
        s = ROOT / 'src_ret'
        s.mkdir()
        (s / 'mymod.py').write_text('def go():\n    print("RAN_RETURN_5")\n    return 5\n', encoding='utf-8')
        t = ROOT / 'ret5.pyz'
        zipapp.create_archive(str(s), target=str(t), main='mymod:go')
        with zipfile.ZipFile(t) as zf:
            body = zf.read('__main__.py').decode('utf-8')
        rc, out, serr = run_pyz(t)
        return rc == 0 and out == 'RAN_RETURN_5\n' and serr == '' and body.endswith('mymod.go()\n') and 'sys.exit' not in body
    add('main_entry_function_return_5_ignored_process_exit_code_stays_0', c_main_return_value_ignored)

    def c_get_interpreter_fileobj_and_pos():
        s = ROOT / 'src_gi'
        s.mkdir()
        (s / '__main__.py').write_text('pass\n', encoding='utf-8')
        t_no = ROOT / 'gi_no.pyz'
        t_yes = ROOT / 'gi_yes.pyz'
        zipapp.create_archive(str(s), target=str(t_no))
        zipapp.create_archive(str(s), target=str(t_yes), interpreter='/usr/bin/python3 -u')
        with open(t_no, 'rb') as f1:
            r1 = zipapp.get_interpreter(f1)
            open1 = not f1.closed
            pos1 = f1.tell()
        with open(t_yes, 'rb') as f2:
            r2 = zipapp.get_interpreter(f2)
            open2 = not f2.closed
            pos2 = f2.tell()
            after2 = f2.read(2)
        attr_err = None
        try:
            zipapp.get_interpreter(None)
        except Exception as e:
            attr_err = type(e).__name__
        return (r1 is None and open1 and pos1 == 2
                and r2 == '/usr/bin/python3 -u' and open2 and pos2 == len(b'#!/usr/bin/python3 -u\n') and after2 == b'PK'
                and attr_err == 'AttributeError')
    add('get_interpreter_accepts_fileobj_leaves_it_open_and_leaves_cursor_after_prefix', c_get_interpreter_fileobj_and_pos)

    def c_bytesio_roundtrip():
        s = ROOT / 'src_buf'
        s.mkdir()
        (s / '__main__.py').write_text('print("BUF_OK")\n', encoding='utf-8')
        out_buf = io.BytesIO()
        r = zipapp.create_archive(str(s), target=out_buf, interpreter='py')
        out_bytes = out_buf.getvalue()
        gi = zipapp.get_interpreter(io.BytesIO(out_bytes))
        with zipfile.ZipFile(io.BytesIO(out_bytes)) as zf:
            body = zf.read('__main__.py')
        src_buf = io.BytesIO(out_bytes)
        copy_buf = io.BytesIO()
        zipapp.create_archive(src_buf, target=copy_buf, interpreter=None)
        copy_bytes = copy_buf.getvalue()
        return (r is None and not out_buf.closed and gi == 'py' and out_bytes.startswith(b'#!py\n')
                and body.decode('utf-8').replace('\r\n', '\n') == 'print("BUF_OK")\n'
                and copy_bytes.startswith(b'PK') and zipapp.get_interpreter(io.BytesIO(copy_bytes)) is None
                and not src_buf.closed and not copy_buf.closed)
    add('in_memory_bytesio_target_and_copy_source_keep_caller_streams_open', c_bytesio_roundtrip)
finally:
    import shutil
    shutil.rmtree(ROOT, ignore_errors=True)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_all_signature_exception_mro_template_and_encoding_consts=true
dir_without_main_py_and_no_main_raises_zipapp_error_and_writes_nothing=true
default_uncompressed_zip_stored_includes_pycache_and_runs_with_args=true
compressed_true_uses_deflate_and_filter_relative_paths_and_generated_main=true
interpreter_shebang_prefix_zipfile_reads_past_it_and_get_interpreter_path=true
conflict_main_with_main_py_and_four_invalid_main_formats_zipapp_error=true
target_none_creates_sibling_pyz_returns_none_and_missing_source_message=true
main_entry_function_return_5_ignored_process_exit_code_stays_0=true
get_interpreter_accepts_fileobj_leaves_it_open_and_leaves_cursor_after_prefix=true
in_memory_bytesio_target_and_copy_source_keep_caller_streams_open=true
```

![Python zipapp 打包 .pyz 可执行归档：ZipAppError、入口模板与 shebang 边界实测 终端实测输出截图](/images/python-zipapp-create-archive-pyz-interpreter-output.png)

基础脚本 10 个断言全部 `true`，逐组对应真实输出键的含义与实测数字如下：

- 模块契约与入口缺失：公开常量与签名键 `public_all_signature_exception_mro_template_and_encoding_consts` 验证了 `__all__` 恰好是 `ZipAppError, create_archive, get_interpreter` 三项，`ZipAppError.__mro__` 前三项依次为 `ZipAppError`、`ValueError`、`Exception`，`MAIN_TEMPLATE` 精确等于带 `{module}` 与 `{fn}` 占位符的三行模板，`shebang_encoding` 是 `utf-8`。`dir_without_main_py_and_no_main_raises_zipapp_error_and_writes_nothing` 确认目录里没有 `__main__.py` 也没传 `main` 时抛消息为 `Archive has no entry point` 的 `ZipAppError`，且目标文件根本没在磁盘上生成。
- 默认与压缩打包行为：`default_uncompressed_zip_stored_includes_pycache_and_runs_with_args` 里源目录放了 `__main__.py`、`lib.py` 和伪造的 `__pycache__/cached.pyc`，默认打包后 zip 条目排序恰好是这四个（含 `__pycache__/` 目录项与 `.pyc`），所有条目压缩类型都是 `ZIP_STORED`（0），用 `sys.executable` 运行并传 `'a1'`、`'b 2'` 两个参数输出精确为 `MAIN_OK [...]` 且 stderr 为空。`compressed_true_uses_deflate_and_filter_relative_paths_and_generated_main` 验证 `compressed` 对应值 `True` 后所有文件条目都是 `ZIP_DEFLATED`（8）、目录条目保持 `ZIP_STORED`，filter 收到的全是相对路径（非绝对路径）且不含合成的 `__main__.py`，生成入口文本精确匹配模板，入口函数打印并 `return 99` 后进程退出码仍是 0。
- shebang 与入口校验：`interpreter_shebang_prefix_zipfile_reads_past_it_and_get_interpreter_path` 里传 `interpreter` 对应值 `"/usr/bin/env python3"` 后文件头字节以 `#!/usr/bin/env python3\n` 开头，`get_interpreter` 读回完全相同的字符串，而 Python 标准库 `zipfile.ZipFile` 能自动处理前面多出的 shebang 字节、正常读出内部 `__main__.py`（因为 zip 中央目录偏移由 EOCD 定位，前置字节不碍事），显式用 `python` 运行也能执行。`conflict_main_with_main_py_and_four_invalid_main_formats_zipapp_error` 验证了同时存在源 `__main__.py` 与 `main` 参数时消息为 `Cannot specify entry point if the source has __main__.py`，以及四种非法 `main` 格式各自精确报 `Invalid entry point: ...`。
- 默认输出路径与底层流接口：`target_none_creates_sibling_pyz_returns_none_and_missing_source_message` 确认目录源 `target` 对应值 `None` 在源目录同级创建 `mysrc.pyz`（源名 `mysrc` 经 `with_suffix(".pyz")` 得到）并返回 `None`，不存在的源目录抛 `Source does not exist`。`main_entry_function_return_5_ignored_process_exit_code_stays_0` 再次固定 `return 5` 退出码仍为 0。`get_interpreter_accepts_fileobj_leaves_it_open_and_leaves_cursor_after_prefix` 显示无 shebang 归档读完首两字节后游标停在位置 **2**（文件对象保持打开），有 shebang 时游标停在 shebang 行末尾换行之后、紧接着读两个字节就是 zip 魔数 `PK`（调用者如果接着要读 zip 内容得自己处理偏移或重新打开，但通常直接用路径或 `ZipFile` 最省事）。`in_memory_bytesio_target_and_copy_source_keep_caller_streams_open` 验证全部用 `io.BytesIO` 读写内存归档可行，复制去掉 shebang 后首字节回到 `PK`，且调用者传入的所有流对象都不会被关闭。

## 常见报错与排查对照

下表汇总 zipapp 在生成、运行、复制与合并文件时的常见报错与异常表现，重点区分 `ZipAppError`（参数/源规则错误）与运行期 Python 自身报错。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 'ZipAppError: Archive has no entry point | 源目录没有 __main__.py，同时 create_archive 也没传 main 参数 | 给目录补一个 __main__.py，或显式传合法 `main="模块:函数"` 入口' |
| 'ZipAppError: Cannot specify entry point if the source has __main__.py | 源目录已经有 __main__.py，却又额外指定了 main 参数，两者冲突 | 二选一：删掉旧的 __main__.py 让生成器产出，或不传 main 用现成的' |
| 'ZipAppError: Invalid entry point: ... | main 缺少冒号、有多余冒号、冒号任一侧为空、含连字符或以数字开头的非标识符分段 | 按 `包.子模块:函数或属性链` 格式修正，各段需通过 Python `isidentifier()`' |
| 'ZipAppError: The target archive ... overwrites one of the source files. | 目标归档已存在于源目录内（如上次打包产物放在源目录里第二次重跑），或目标就是某个源文件路径 | 把 target 放到源目录之外的输出目录；需要覆盖源外旧产物时无需担心此检查' |
| '运行 .pyz 时入口函数明明返回了非零码，进程退出码却是 0 | zipapp 生成的 __main__.py 直接写 `模块.函数()` 而不调用 sys.exit 包装返回值 | 在入口函数内部显式 `raise SystemExit(code)` 或调用 `sys.exit(code)`，不要只 return 退出码' |
| '打出的包体积偏大、里面混进了 .pyc 或测试临时文件 | 默认 filter=None 不过滤任何 rglob 文件，且 compressed=False 不做 deflate 压缩 | 设置 `compressed=True` 并传按 `p.parts` 过滤的 filter 排除 `__pycache__` 和 `.pyc`' |
| 'AttributeError: NoneType object has no attribute write（源是已有归档文件） | source 传的是已有压缩归档文件路径（走复制分支）却把 target 留成了 None——复制分支不自动推导同级 .pyz 目标名 | 源是已有归档文件时必须显式给出可写的 target 路径或二进制可写流对象' |

## 进阶实测：覆盖保护触发时机、filter 目录不剪枝、复制去 shebang 与模板边界

进阶脚本专门压测那些只有仔细读源码或连续跑两遍才会发现的边角行为：覆盖保护为什么第一次能过第二次才拦、filter 返回 False 对目录项与子项的实际差异、复制归档时旧 shebang 是保留还是剥除、以及 `main` 模板对嵌套模块和点分属性的支持边界。所有归档写入都在独立临时目录中进行，并在测试结束统一清理。

```python
import io
import os
import shutil
import subprocess
import sys
import tempfile
import warnings
import zipapp
import zipfile
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


ROOT = Path(tempfile.mkdtemp(prefix='za-adv-'))

try:
    def c_filter_dir_not_pruning_children():
        s = ROOT / 'f_src'
        (s / 'subd').mkdir(parents=True)
        (s / '__main__.py').write_text('pass\n', encoding='utf-8')
        (s / 'subd' / 'x.py').write_text('X = 1\n', encoding='utf-8')
        t1 = ROOT / 'f1.pyz'
        t2 = ROOT / 'f2.pyz'
        zipapp.create_archive(str(s), target=str(t1), filter=lambda p: p.name != 'subd')
        zipapp.create_archive(str(s), target=str(t2), filter=lambda p: 'subd' not in p.parts)
        with zipfile.ZipFile(t1) as z1, zipfile.ZipFile(t2) as z2:
            n1 = sorted(z1.namelist())
            n2 = sorted(z2.namelist())
        return (n1 == ['__main__.py', 'subd/x.py'] and n2 == ['__main__.py'])
    add('filter_false_on_dir_skips_only_dir_entry_not_children_unless_parts_tested', c_filter_dir_not_pruning_children)

    def c_main_dotted_and_identifier_rules():
        s = ROOT / 'dotted_src'
        (s / 'a' / 'b').mkdir(parents=True)
        (s / 'a' / '__init__.py').write_text('', encoding='utf-8')
        (s / 'a' / 'b' / '__init__.py').write_text('def run():\n    pass\nclass Cls:\n    @staticmethod\n    def method():\n        pass\n', encoding='utf-8')
        t1 = ROOT / 'm_a.pyz'
        t2 = ROOT / 'm_b.pyz'
        zipapp.create_archive(str(s), target=str(t1), main='a.b:run')
        zipapp.create_archive(str(s), target=str(t2), main='a.b:Cls.method')
        with zipfile.ZipFile(t1) as z1, zipfile.ZipFile(t2) as z2:
            b1 = z1.read('__main__.py').decode('utf-8')
            b2 = z2.read('__main__.py').decode('utf-8')
        errs = []
        for bad in ('pkg-name:fn', '1mod:fn', 'a..b:fn'):
            try:
                zipapp.create_archive(str(s), target=str(ROOT / ('inv_' + str(len(errs)) + '.pyz')), main=bad)
                errs.append('NO_ERR')
            except Exception as e:
                errs.append((type(e) is zipapp.ZipAppError, str(e)))
        exp_errs = [(True, 'Invalid entry point: ' + b) for b in ('pkg-name:fn', '1mod:fn', 'a..b:fn')]
        return (b1 == '# -*- coding: utf-8 -*-\nimport a.b\na.b.run()\n'
                and b2 == '# -*- coding: utf-8 -*-\nimport a.b\na.b.Cls.method()\n'
                and errs == exp_errs)
    add('main_dotted_module_and_dotted_attribute_templates_and_identifier_checks', c_main_dotted_and_identifier_rules)

    def c_inside_target_first_vs_second_run():
        s = ROOT / 'inside_src'
        s.mkdir()
        (s / '__main__.py').write_text('print("IN_OK")\n', encoding='utf-8')
        t = s / 'out.pyz'
        zipapp.create_archive(str(s), target=str(t))
        with zipfile.ZipFile(t) as zf:
            names = sorted(zf.namelist())
        err = None
        try:
            zipapp.create_archive(str(s), target=str(t))
        except Exception as e:
            err = e
        return (names == ['__main__.py'] and type(err) is zipapp.ZipAppError
                and isinstance(err, ValueError)
                and str(err) == f'The target archive {t} overwrites one of the source files.')
    add('first_target_inside_source_ok_but_second_run_overwrite_guard_raises', c_inside_target_first_vs_second_run)

    def c_existing_source_file_guard_protects_data():
        s = ROOT / 'guard_src'
        s.mkdir()
        (s / '__main__.py').write_text('print(1)\n', encoding='utf-8')
        (s / 'lib.py').write_text('ORIGINAL_CONTENT = "KEEP_ME"\n', encoding='utf-8')
        err = None
        try:
            zipapp.create_archive(str(s), target=str(s / 'lib.py'))
        except Exception as e:
            err = e
        after = (s / 'lib.py').read_text(encoding='utf-8')
        return (type(err) is zipapp.ZipAppError and 'overwrites one of the source files.' in str(err)
                and after == 'ORIGINAL_CONTENT = "KEEP_ME"\n')
    add('target_pointing_to_existing_source_file_rejected_before_truncation', c_existing_source_file_guard_protects_data)

    def c_copy_archive_shebang_and_entry_preservation():
        s = ROOT / 'copy_src'
        s.mkdir()
        (s / '__main__.py').write_text('print("COPY_OK")\n', encoding='utf-8')
        (s / 'pkg_data.txt').write_text('data-payload', encoding='utf-8')
        orig = ROOT / 'orig.pyz'
        zipapp.create_archive(str(s), target=str(orig), interpreter='/usr/bin/env python3')
        c_none = ROOT / 'copy_no_sh.pyz'
        c_new = ROOT / 'copy_new_sh.pyz'
        zipapp.create_archive(str(orig), target=str(c_none), interpreter=None)
        zipapp.create_archive(str(orig), target=str(c_new), interpreter='/usr/bin/python3.13')
        with zipfile.ZipFile(orig) as z0, zipfile.ZipFile(c_none) as z1, zipfile.ZipFile(c_new) as z2:
            n0 = sorted(z0.namelist())
            same_entries = sorted(z1.namelist()) == n0 and sorted(z2.namelist()) == n0 and z1.read('pkg_data.txt') == b'data-payload' and z2.read('pkg_data.txt') == b'data-payload'
        buf_out = io.BytesIO()
        zipapp.create_archive(str(orig), target=buf_out, interpreter='py3')
        return (same_entries and c_none.read_bytes().startswith(b'PK') and zipapp.get_interpreter(str(c_none)) is None
                and zipapp.get_interpreter(str(c_new)) == '/usr/bin/python3.13'
                and buf_out.getvalue().startswith(b'#!py3\n') and not buf_out.closed)
    add('copy_archive_replaces_or_strips_shebang_and_preserves_zip_entries', c_copy_archive_shebang_and_entry_preservation)

    def c_pathlike_and_relative_paths_posix_arcnames():
        base = ROOT / 'relpath_base'
        s = base / 'rel_src'
        (s / 'sub').mkdir(parents=True)
        (s / '__main__.py').write_text('pass\n', encoding='utf-8')
        (s / 'sub' / 'x.py').write_text('X=1\n', encoding='utf-8')
        old_cwd = os.getcwd()
        try:
            os.chdir(str(base))
            zipapp.create_archive('rel_src', target='rel_out.pyz')
            t = base / 'rel_out.pyz'
            zipapp.create_archive(Path('rel_src'), target=Path('rel_out2.pyz'))
        finally:
            os.chdir(old_cwd)
        with zipfile.ZipFile(t) as zf1, zipfile.ZipFile(base / 'rel_out2.pyz') as zf2:
            n1 = sorted(zf1.namelist())
            n2 = sorted(zf2.namelist())
        return (t.exists() and n1 == n2 and n1 == ['__main__.py', 'sub/', 'sub/x.py']
                and all('/' in n or not n.endswith('/') for n in n1) and all('\\' not in n for n in n1))
    add('relative_str_and_pathlike_sources_and_targets_produce_posix_relative_arcnames', c_pathlike_and_relative_paths_posix_arcnames)

    def c_explicit_systemexit_propagates_vs_return():
        s = ROOT / 'sys_exit_src'
        s.mkdir()
        (s / 'm.py').write_text('def f():\n    raise SystemExit(7)\ndef g():\n    return 8\n', encoding='utf-8')
        t1 = ROOT / 'se7.pyz'
        t2 = ROOT / 'ret8.pyz'
        zipapp.create_archive(str(s), target=str(t1), main='m:f')
        zipapp.create_archive(str(s), target=str(t2), main='m:g')
        r1 = subprocess.run([sys.executable, str(t1)], cwd=str(ROOT), capture_output=True, text=True, encoding='utf-8', timeout=20)
        r2 = subprocess.run([sys.executable, str(t2)], cwd=str(ROOT), capture_output=True, text=True, encoding='utf-8', timeout=20)
        lines1 = zipapp.MAIN_TEMPLATE.format(module='m', fn='f').splitlines()
        return (r1.returncode == 7 and r1.stderr == '' and r2.returncode == 0
                and lines1 == ['# -*- coding: utf-8 -*-', 'import m', 'm.f()'])
    add('entry_explicit_SystemExit_7_propagates_to_process_rc_while_return_8_ignored', c_explicit_systemexit_propagates_vs_return)

    def c_integrity_and_dir_entries():
        s = ROOT / 'int_src'
        (s / 'd1').mkdir(parents=True)
        (s / '__main__.py').write_text('pass\n', encoding='utf-8')
        (s / 'd1' / 'a.bin').write_bytes(bytes(range(200)))
        t = ROOT / 'int.pyz'
        zipapp.create_archive(str(s), target=str(t), compressed=True)
        with zipfile.ZipFile(t) as zf:
            names = zf.namelist()
            comment = zf.comment
            bad_member = zf.testzip()
            blob = zf.read('d1/a.bin')
        return ('d1/' in names and 'd1' not in names and comment == b'' and bad_member is None and blob == bytes(range(200)))
    add('archive_dir_entries_trailing_slash_and_zip_crc_integrity_comment_defaults', c_integrity_and_dir_entries)

    def c_filter_sorted_unique_calls_order():
        s = ROOT / 'ord_src'
        (s / 'b_dir').mkdir(parents=True)
        (s / '__main__.py').write_text('pass\n', encoding='utf-8')
        (s / 'b_dir' / 'c.py').write_text('C=1\n', encoding='utf-8')
        (s / 'a.py').write_text('A=1\n', encoding='utf-8')
        (s / 'z.txt').write_text('Z', encoding='utf-8')
        calls = []

        def rec_filter(p):
            calls.append(p.as_posix())
            return True

        t = ROOT / 'ord.pyz'
        zipapp.create_archive(str(s), target=str(t), filter=rec_filter)
        expected = ['__main__.py', 'a.py', 'b_dir', 'b_dir/c.py', 'z.txt']
        return calls == expected and calls == sorted(calls) and len(set(calls)) == len(calls)
    add('filter_called_once_per_rglob_entry_in_sorted_relative_posix_order', c_filter_sorted_unique_calls_order)

    def c_get_interpreter_pathlike_and_valueerror_catch():
        s = ROOT / 'catch_src'
        s.mkdir()
        (s / '__main__.py').write_text('pass\n', encoding='utf-8')
        t = ROOT / 'catch.pyz'
        zipapp.create_archive(str(s), target=t, interpreter='/custom/py3')
        gi_path = zipapp.get_interpreter(Path(t))
        caught_as_valueerror = False
        try:
            raise zipapp.ZipAppError('manual')
        except ValueError as e:
            caught_as_valueerror = (isinstance(e, zipapp.ZipAppError) and e.__class__.__module__ == 'zipapp')
        return gi_path == '/custom/py3' and caught_as_valueerror
    add('get_interpreter_accepts_PathLike_and_ZipAppError_is_ValueError_subclass', c_get_interpreter_pathlike_and_valueerror_catch)
finally:
    shutil.rmtree(ROOT, ignore_errors=True)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
filter_false_on_dir_skips_only_dir_entry_not_children_unless_parts_tested=true
main_dotted_module_and_dotted_attribute_templates_and_identifier_checks=true
first_target_inside_source_ok_but_second_run_overwrite_guard_raises=true
target_pointing_to_existing_source_file_rejected_before_truncation=true
copy_archive_replaces_or_strips_shebang_and_preserves_zip_entries=true
relative_str_and_pathlike_sources_and_targets_produce_posix_relative_arcnames=true
entry_explicit_SystemExit_7_propagates_to_process_rc_while_return_8_ignored=true
archive_dir_entries_trailing_slash_and_zip_crc_integrity_comment_defaults=true
filter_called_once_per_rglob_entry_in_sorted_relative_posix_order=true
get_interpreter_accepts_PathLike_and_ZipAppError_is_ValueError_subclass=true
```

进阶输出 10 条全部为 `true`，下面把每条对应的精确实测现象与源码逻辑串起来：

- filter 的平面遍历语义：`filter_false_on_dir_skips_only_dir_entry_not_children_unless_parts_tested` 对比了两种过滤函数产出的 zip 条目排序清单——按名字过滤 `p.name != "subd"` 得到的精确清单是 `["__main__.py", "subd/x.py"]`（目录条目 `subd/` 没了但子文件还在）；按分段过滤 `"subd" not in p.parts` 得到的精确清单只剩 `["__main__.py"]`。另一个 `filter_called_once_per_rglob_entry_in_sorted_relative_posix_order` 用 5 个文件与目录的树验证了 filter 收到的 `arcname.as_posix()` 序列严格等于排序后的列表（本机实测顺序 `__main__.py`、`a.py`、`b_dir`、`b_dir/c.py`、`z.txt`）且无重复调用，证明 filter 按 `sorted(source.rglob("*"))` 的顺序逐个独立调用，目录返回 False 没有任何剪枝递归的效果。
- `main` 模板的点分展开与标识符检查：`main_dotted_module_and_dotted_attribute_templates_and_identifier_checks` 里 `main` 对应值 `"a.b:run"` 生成的 `__main__.py` 精确是 `import a.b` 后调 `a.b.run()`；`main` 对应值 `"a.b:Cls.method"` 同样合法，生成 `import a.b` 后调 `a.b.Cls.method()`（对静态方法/类方法或类调用可直接用，若指向未绑定的普通实例方法则调用时因缺 self 报运行期 TypeError，zipapp 本身只按零实参表达式生成调用）。源码校验方式是 `main.partition(":")` 拆出唯一冒号（多冒号时 `fn` 部分带冒号后续 `isidentifier` 失败）再对 `.` 分段逐段做 `str.isidentifier()`——因此 `'pkg-name:fn'`（连字符）、`'1mod:fn'`（数字开头）、`'a..b:fn'`（空分段）全部精确报 `Invalid entry point: ...`。
- 覆盖保护的两次运行对照：`first_target_inside_source_ok_but_second_run_overwrite_guard_raises` 第一次把输出写到源内新文件 `out.pyz`，zip 内条目只有 `["__main__.py"]` 没有自己；紧接着第二次对同一路径打包，抛出 `ZipAppError`（同时 `isinstance(e, ValueError)` 为 True）且 `str(e)` 精确等于 `The target archive <完整目标路径> overwrites one of the source files.`。而 `target_pointing_to_existing_source_file_guard_protects_data` 故意把 target 指向已存在的源文件 `lib.py`，确认在 `'wb'` 打开截断之前检查就已抛出异常，源文件原内容完好未丢。
- 复制归档分支的 shebang 取舍与路径归一：复制分支（source 传已有归档文件或归档文件流）并不解压重打包 zip，而是按字节流复制！`copy_archive_replaces_or_strips_shebang_and_preserves_zip_entries` 实测：传 `interpreter` 对应值 `None` 复制一个本来带 shebang 的归档时，源码 `_copy_archive` 先丢弃源 shebang 行再按新参数（None 时不写新前缀）写前缀，结果旧 shebang **被剥掉了**（新文件首字节直接是 zip 魔数 `PK`，`get_interpreter` 返回 `None`），并不是「保留原 shebang」；传新 `interpreter` 则替换成新 shebang，两种方式 zip 内部所有条目名称和文件字节都保持不变（子文件字节也完整一致）。`relative_str_and_pathlike_sources_and_targets_produce_posix_relative_arcnames` 验证传字符串相对路径、`pathlib.Path` 对象作为 source 和 target 都能正常处理，生成的条目名统一用 `arcname.as_posix()` 正斜杠（如 `sub/x.py`，绝无 Windows 反斜杠），目录项带尾部 `/`。
- 模板退出语义、完整性与流接口细节：`entry_explicit_SystemExit_7_propagates_to_process_rc_while_return_8_ignored` 把同一模块里的两个函数对照跑了一遍——`raise SystemExit(7)` 使子进程退出码为 7 且 stderr 为空，`return 8` 使子进程退出码为 0，生成的模板行列表精确是编码声明、`import m`、`m.f()` 三行。`archive_dir_entries_trailing_slash_and_zip_crc_integrity_comment_defaults` 确认目录条目以斜杠结尾、`zf.comment` 默认是空字节串 `b""`、`zf.testzip()` 校验所有条目 CRC 后返回 `None` 通过。最后 `get_interpreter_accepts_PathLike_and_ZipAppError_is_ValueError_subclass` 再次确认 `get_interpreter` 接收 `Path` 对象正常返回 shebang 文本，以及 `ZipAppError` 确实可以被 `except ValueError` 一并捕获（它定义在 `zipapp` 模块下，继承自 `ValueError` 而非裸 Exception）。

## 注意事项与适用边界

- 跨 Unix 机器直接执行 `.pyz`（`./app.pyz`）依赖两个前提：打包时传了正确的 `interpreter` shebang 行，且归档文件带有用户可执行权限位（zipapp 在目录源路径目标且 interpreter 非空时会附加 `stat.S_IEXEC` 权限，但 zip 文件本身跨平台拷贝如经 Windows 中转或某些解压复制过程可能丢权限，落盘部署后必要时再 `chmod +x`）。Windows 上则直接用 `python app.pyz` 最稳妥。
- filter 收到的是相对 `arcname` 路径对象而非绝对路径：不要拿它跟文件系统绝对路径做字符串包含比较来判断要不要排除（路径分隔符在 Windows 下 `str(p)` 是反斜杠而 zip 内名称是正斜杠），推荐用 `p.parts`、`p.name`、`p.suffix` 等 Path 分段属性做可移植判断。
- zipapp 不会替你安装第三方依赖到 `.pyz` 里：如果你把包含依赖包目录的整个目录打包，纯 Python 依赖能随包一起跑，但包含 C 扩展 `.pyd`/`.so` 的包依赖特定 Python 版本与操作系统平台；跨平台分发带二进制依赖的工具请优先考虑 pipx 或 PyInstaller 等方案。
- `get_interpreter` 只是读取开头两字节和首行，不验证后面是不是合法 zip 包：任意以 `#!` 开头的普通文本文件传给它也会返回首行字符串；而且传入打开的文件对象后它不会把游标 `seek(0)` 复位，后续还要读同一流时请重新定位或改用路径参数调用。

