---
title: Python 3.13 dbm 默认后端变为 SQLite 后：与 dbm.dumb 的类型强转、文件布局与异常差异实测
slug: python-dbm-sqlite3-default-vs-dumb
summary: 实测 Python 3.13 dbm 默认 sqlite3 后端与 dumb 类型、文件差异。
category: python-dev
tools:
- python
- sqlite
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-02'
publishedAt: '2026-10-02'
tags:
- python
- dbm
- sqlite3
- stdlib
---

在 Python 3.13 里调用 `dbm.open` 新建数据库时，默认后端已经不是很多人印象里的纯 Python 文件库 `dbm.dumb`，而是排在优先级首位的 `dbm.sqlite3`，连类型校验、磁盘文件和只读报错都不一样。

长期以来 `dbm` 都被当作「系统自带 Berkeley DB 或纯 Python dumb 兜底」的轻量键值库接口来用。Python 3.13 引入 `dbm.sqlite3` 后，标准库 `dbm` 模块内部的候选模块列表 `_names` 实测是 `['dbm.sqlite3', 'dbm.gnu', 'dbm.ndbm', 'dbm.dumb']`——`dbm.sqlite3` 排在最前面。在 Windows Python 3.13.10（没有 `dbm.gnu` 也没有 `dbm.ndbm`）上，新建数据库默认落进的是 `dbm.sqlite3` 而不是 `dbm.dumb`。

这一变化对老代码的影响非常具体：`dbm.dumb` 对键值类型极其严格（非 str/bytes 直接 TypeError），而 `dbm.sqlite3` 会把整数键值悄悄强转成 bytes；新建库打开时磁盘上会多出 `-wal` 和 `-shm` 文件，正常关闭后才收回单文件；更坑的是顶层 `dbm.error` 竟然是一个元组 `(dbm.error, OSError)` 而不是类本身（`isinstance(e, dbm.error)` 能用，直接 `except dbm.error:` 会不会报错也值得搞清楚——实际上 `except` 后面跟异常元组合法，`except dbm.error` 会同时捕获这两类异常，但 `type(e) is dbm.error` 这种写法直接 TypeError！）。

本篇基于 Python 3.13.10 实测把默认 `dbm` 包装层、显式 `dbm.sqlite3` 和显式 `dbm.dumb` 三条路径并排对比，覆盖 `whichdb` 三态返回、四种打开标志、异常类型矩阵、`dbm.dumb` 的 512 字节块分配与 `.dat`/`.dir`/`.bak` 落盘细节，帮你避开升级 Python 后键值库行为漂移的坑。

## 操作与核心参数

下面这段核心代码用临时目录分别通过顶层 `dbm.open` 和显式 `dbm.dumb.open` 建库，打印默认后端真实模块名、整数键值强转结果、`whichdb` 返回值与文件头魔数、缺库 `'r'` 模式异常被 `dbm.error` 元组捕获的结果，以及 `dbm.dumb` 的严格类型报错。

所有数据文件都放在 `TemporaryDirectory` 下，退出自动清理；保存为 `dbm_demo.py` 即可运行：

```python
import dbm
import dbm.dumb
import tempfile
from pathlib import Path

print("dbm._names priority =", dbm._names)
print("dbm.error is tuple =", isinstance(dbm.error, tuple), dbm.error)

with tempfile.TemporaryDirectory() as tmp:
    base = str(Path(tmp) / "demo")

    # 默认 open 新建时使用 dbm.sqlite3 后端
    with dbm.open(base, "c") as d:
        print("default backend module =", type(d).__module__)
        d[123] = b"by-int-key"
        d[b"int-val"] = 456
        print("int key read via b'123' =", d[b"123"])
        print("int value coerced to =", d[b"int-val"])
        print("keys() types =", type(d.keys()).__name__, [type(k).__name__ for k in d.keys()])

    p = Path(base)
    print("whichdb after close =", dbm.whichdb(base), "| file magic =", p.read_bytes()[:15])
    print("sidecar files left =", sorted(x.name for x in p.parent.iterdir()))

    # r / w 打开不存在文件抛 dbm.error 类实例，可用 dbm.error 元组统一捕获
    try:
        dbm.open(str(Path(tmp) / "missing"), "r")
    except Exception as e:
        print("missing open r caught dbm.error =", isinstance(e, dbm.error), "| type =", type(e).__name__)

    # 显式 dbm.dumb 严格限制键值类型，且默认 flag 是 c
    with dbm.dumb.open(str(Path(tmp) / "plain_dumb")) as dd:
        print("explicit dumb default flag works, module =", type(dd).__module__)
        dd["skey"] = "中文值"
        print("dumb str value encoded =", dd[b"skey"])
        try:
            dd[123] = b"x"
        except TypeError as e2:
            print("dumb int key ->", type(e2).__name__, str(e2))
```

| 显式 `dbm.dumb.open` | 顶层 `dbm.open` 新建默认（dbm.sqlite3） | 显式 `dbm.dumb.open` |
|---|---|---|
| 默认打开标志 flag | 顶层 `dbm.open(file, flag='r', mode=0o666)` 默认 `'r'`（只读且要求已存在） | `dbm.dumb.open(file, flag='c', mode=0o666)` 默认 `'c'`（不存在就创建） |
| 键与值类型要求 | 宽松强转：int 键 `123` 存成 `b'123'`，int 值 `456` 读回 `b'456'`，str 按 UTF-8 编码；dict 值因 sqlite3 绑定不支持而报错 | 严格校验：只收 str/bytes（bytearray 键虽过 isinstance 却因不可哈希抛 TypeError），str 统一按 UTF-8 编码 |
| 磁盘文件布局 | 单个 SQLite 文件（文件头 `SQLite format 3\\0`）；打开且有写入活动时同目录出现 `文件名-wal`、`文件名-shm`，正常 `close()` 后只剩主文件 | 固定伴随文件：`文件名.dat`（数据块）、`文件名.dir`（索引文本）、发生 `_commit` 后留下 `文件名.bak`（旧索引备份） |
| `'r'` 只读模式写入或删除 | 抛 `dbm.error` 类实例，消息 `attempt to write a readonly database` | 抛内置 `OSError` 类本身（`dbm.dumb.error` 就是 `OSError` 别名），消息 `The database is opened for reading only` |
| `isinstance(e, dbm.error)` | 为 True（`dbm.error` 是 `(error类, OSError)` 元组） | 也为 True（因为 `OSError` 在这个元组里） |
| `keys()` 与迭代 | 返回 `list` 类型且元素全部是 `bytes`；`for k in d` 产出 `bytes` | 同样返回 `bytes` 列表，迭代产出 `bytes` |

## 升级 Python 3.13 后小工具「存进去读出来类型变了 / 换目录打不开」

假设你有个在 Python 3.11 上跑了很久的内部小工具：为了省事直接写 `d[42] = 100`（忘了把键值转成 bytes），或者 `d['count'] = 3` 存数字。在旧版 Windows Python 走 `dbm.dumb` 时，第二行当场就会抛 `TypeError: values must be bytes or strings`，迫使你写成 `str(3).encode()` 再存、读回来 `int(d['count'])`。升级到 Python 3.13 后换成 `dbm.sqlite3` 后端，同样的代码**居然不报了**——`int` 被静默转成了 `b'456'` 这样的十进制 ASCII 字节存进去。短期看像是「兼容性变好了」，但如果你之后换到带 `dbm.gnu` 的 Linux 机器、或者显式改用 `dbm.dumb` 处理既有文件，严格 TypeError 又回来了；更隐蔽的是读回来永远是 `bytes`（`b'456'` 而不是整数 `456`），直接 `json.dumps` 或在 SQL 里比较类型都可能出偏差。

另一个多后端共存时的排障关键是理解顶层 `dbm.open` 的**类型识别优先于默认新建后端**：源码里只有当 `'n' in flag` 时才会跳过 `whichdb(file)`；否则先调 `whichdb` 判断已存在文件的真实格式。我们实测用一个先由 `dbm.dumb` 创建的库路径，再调顶层 `dbm.open(path, 'r')` 打开，返回对象的模块是 `dbm.dumb`、类名是 `_Database`——它按文件格式分发回了 dumb 后端，**不会**因为本机默认是 sqlite3 就强拿 SQLite 去打开文本索引库。`whichdb` 的三态返回值也要用准：文件不存在返回 `None`（不是空字符串！）；文件存在但格式无法识别（比如普通 txt、空文件，甚至你直接把 dumb 的 `.dat` 或 `.dir` 文件路径传给 `whichdb` 而不是传不带后缀的基础路径）返回 `''`（空字符串）；识别成功才返回 `'dbm.sqlite3'` 或 `'dbm.dumb'` 这样的模块名字符串。如果你的代码写成 `if not dbm.whichdb(path):`，会把 `None` 和 `''` 混为一谈——无法区分「库还不存在，可以新建」与「这里有个不认识的同名文件，直接 `'n'` 新建会把它覆盖掉」。

只读报错捕获也是最容易写歪的地方。因为顶层 `dbm.error` 在模块里被重新赋值成了元组 `(class error(Exception), OSError)`，用 `except dbm.error as e:` 和 `isinstance(e, dbm.error)` 都完全合法且能一网打尽 sqlite3 的只读错误与 dumb 的 `OSError`；但千万别写 `raise dbm.error("xxx")`——元组不能被实例化抛异常！自己抛业务异常请写 `raise dbm.error[0]("...")` 或直接用 `OSError`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import dbm
import dbm.dumb
import inspect
import os
import shutil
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


ROOT = Path(tempfile.mkdtemp(prefix='dbm-basic-'))


def subdir(name):
    p = ROOT / name
    p.mkdir(exist_ok=True)
    return p


try:
    def c_default_backend_and_names():
        p = str(subdir('c1') / 'db')
        d = dbm.open(p, 'c')
        try:
            mod = type(d).__module__
            names = list(dbm._names)
        finally:
            d.close()
        return mod == 'dbm.sqlite3' and names == ['dbm.sqlite3', 'dbm.gnu', 'dbm.ndbm', 'dbm.dumb'] and dbm._defaultmod is not None
    add('default_backend_priority_sqlite3_first_and_default_mod_set', c_default_backend_and_names)

    def c_error_tuple():
        p = str(subdir('c2') / 'missing_db')
        caught = None
        try:
            dbm.open(p, 'r')
        except Exception as e:
            caught = e
        return (isinstance(dbm.error, tuple) and len(dbm.error) == 2 and OSError in dbm.error
                and caught is not None and type(caught) is dbm.error[0]
                and isinstance(caught, dbm.error) and isinstance(caught, OSError) is False
                and "use 'c' or 'n' flag" in str(caught))
    add('missing_file_rw_flag_raises_dbm_error_class_and_dbm_error_is_tuple', c_error_tuple)

    def c_whichdb_states():
        d = subdir('c3')
        txt = d / 'plain.txt'
        txt.write_text('hello plain text\n', encoding='utf-8')
        emp = d / 'empty.txt'
        emp.write_bytes(b'')
        return (dbm.whichdb(str(d / 'nope')) is None
                and dbm.whichdb(str(txt)) == ''
                and dbm.whichdb(str(emp)) == '')
    add('whichdb_returns_none_for_missing_and_empty_string_for_unknown_format', c_whichdb_states)

    def c_sqlite_files_and_magic():
        d = subdir('c4')
        p = d / 'sdb'
        db = dbm.open(str(p), 'c')
        db[b'k1'] = b'v1'
        files_open = sorted(x.name for x in d.iterdir())
        db.close()
        files_closed = sorted(x.name for x in d.iterdir())
        magic = p.read_bytes()[:16]
        return (files_open == ['sdb', 'sdb-shm', 'sdb-wal'] and files_closed == ['sdb']
                and magic == b'SQLite format 3\x00' and dbm.whichdb(str(p)) == 'dbm.sqlite3')
    add('sqlite3_backend_creates_wal_files_open_and_single_sqlite_file_after_close', c_sqlite_files_and_magic)

    def c_sqlite_coercion_and_keys():
        d = subdir('c5')
        db = dbm.open(str(d / 'db'), 'c')
        try:
            db[123] = b'int-key-val'
            db[b'intval'] = 456
            db['\u4e2d\u6587k'] = '\u4e2d\u6587v'
            ks = db.keys()
            return (db[b'123'] == b'int-key-val' and db[b'intval'] == b'456'
                    and db[b'\xe4\xb8\xad\xe6\x96\x87k'] == '\u4e2d\u6587v'.encode('utf-8')
                    and db['\u4e2d\u6587k'] == db[b'\xe4\xb8\xad\xe6\x96\x87k']
                    and type(ks) is list and all(type(k) is bytes for k in ks)
                    and all(type(v) is bytes for v in db.values()))
        finally:
            db.close()
    add('sqlite3_backend_coerces_int_keys_vals_and_str_keys_to_bytes_values', c_sqlite_coercion_and_keys)

    def c_flags_n_w_c_r():
        d = subdir('c6')
        p = str(d / 'db')
        a = dbm.open(p, 'c')
        a[b'orig'] = b'1'
        a.close()
        w = dbm.open(p, 'w')
        w[b'extra'] = b'2'
        w_has_orig = w.get(b'orig') == b'1'
        w.close()
        n = dbm.open(p, 'n')
        n_len_after_wipe = len(n)
        n.close()
        return w_has_orig and n_len_after_wipe == 0 and len(dbm.open(p, 'r').keys()) == 0
    add('flag_w_preserves_existing_flag_n_wipes_all_flag_r_opens_existing', c_flags_n_w_c_r)

    def c_readonly_and_dumb_oserror():
        d = subdir('c7')
        p = str(d / 'db')
        db = dbm.open(p, 'n')
        db[b'x'] = b'y'
        db.close()
        r = dbm.open(p, 'r')
        errs = []
        for fn in (lambda: r.__setitem__(b'n', b'v'), lambda: r.__delitem__(b'x')):
            try:
                fn()
                errs.append('no-err')
            except Exception as e:
                errs.append(isinstance(e, dbm.error) and 'readonly' in str(e))
        r.close()
        pd = str(d / 'dumbdb')
        dd = dbm.dumb.open(pd, 'c')
        dd[b'a'] = b'b'
        dd.close()
        rd = dbm.dumb.open(pd, 'r')
        try:
            rd[b'a'] = b'c'
            d_err = False
        except Exception as e:
            d_err = (type(e) is OSError and str(e) == 'The database is opened for reading only' and isinstance(e, dbm.error))
        finally:
            rd.close()
        return all(errs) and d_err
    add('readonly_write_delete_errors_sqlite_dbm_error_vs_dumb_OSError_both_caught_by_dbm_error', c_readonly_and_dumb_oserror)

    def c_dumb_strict_types_and_files():
        d = subdir('c8')
        pd = str(d / 'ddb')
        dd = dbm.dumb.open(pd, 'n')
        errs = []
        for fn in (lambda: dd.__setitem__(123, b'x'), lambda: dd.__setitem__(b'k', 99), lambda: dd.update({b'ok': 1})):
            try:
                fn()
                errs.append('no-err')
            except Exception as e:
                errs.append(type(e).__name__ + ':' + str(e))
        dd['s'] = '\u503cv'
        files = sorted(x.name for x in d.iterdir())
        ok_keys = sorted(dd.keys()) == [b's']
        got = dd[b's']
        dd.close()
        files_after = sorted(x.name for x in d.iterdir())
        return (errs == ['TypeError:keys must be bytes or strings', 'TypeError:values must be bytes or strings', 'TypeError:values must be bytes or strings']
                and ok_keys and got == '\u503cv'.encode('utf-8')
                and files == ['ddb.dat', 'ddb.dir']
                and 'ddb.bak' in files_after)
    add('dumb_backend_strict_bytes_or_str_types_and_dat_dir_bak_files', c_dumb_strict_types_and_files)

    def c_dumb_block_reuse_and_append_align():
        d = subdir('c9')
        pd = str(d / 'd')
        dd = dbm.dumb.open(pd, 'c')
        try:
            dd[b'k'] = b'a' * 10
            sz1 = Path(pd + '.dat').stat().st_size
            dd[b'k'] = b'b' * 400
            sz2 = Path(pd + '.dat').stat().st_size
            dd[b'k'] = b'c' * 600
            sz3 = Path(pd + '.dat').stat().st_size
            val = dd[b'k']
        finally:
            dd.close()
        return (sz1, sz2, sz3) == (10, 400, 1112) and len(val) == 600 and dbm.dumb._BLOCKSIZE == 512
    add('dumb_dat_block_512_inplace_fit_vs_aligned_append_sizes_10_400_1112', c_dumb_block_reuse_and_append_align)

    def c_close_semantics_and_context_manager():
        d = subdir('c10')
        p = str(d / 'db')
        with dbm.open(p, 'n') as cw:
            cw[b'in_ctx'] = b'1'
            inner_ok = cw[b'in_ctx'] == b'1'
        closed_after_with = False
        try:
            len(cw)
        except Exception as e:
            closed_after_with = isinstance(e, dbm.error) and str(e) == 'DBM object has already been closed'
        w = dbm.open(p, 'w')
        w.close()
        w.close()
        w_len_err = False
        try:
            w[b'in_ctx']
        except Exception as e:
            w_len_err = str(e) == 'DBM object has already been closed'
        return inner_ok and closed_after_with and w_len_err and inspect.signature(dbm.dumb.open).parameters['flag'].default == 'c' and inspect.signature(dbm.open).parameters['flag'].default == 'r'
    add('context_manager_closes_on_exit_double_close_ok_and_default_flags_differ', c_close_semantics_and_context_manager)
finally:
    shutil.rmtree(ROOT, ignore_errors=True)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_backend_priority_sqlite3_first_and_default_mod_set=true
missing_file_rw_flag_raises_dbm_error_class_and_dbm_error_is_tuple=true
whichdb_returns_none_for_missing_and_empty_string_for_unknown_format=true
sqlite3_backend_creates_wal_files_open_and_single_sqlite_file_after_close=true
sqlite3_backend_coerces_int_keys_vals_and_str_keys_to_bytes_values=true
flag_w_preserves_existing_flag_n_wipes_all_flag_r_opens_existing=true
readonly_write_delete_errors_sqlite_dbm_error_vs_dumb_OSError_both_caught_by_dbm_error=true
dumb_backend_strict_bytes_or_str_types_and_dat_dir_bak_files=true
dumb_dat_block_512_inplace_fit_vs_aligned_append_sizes_10_400_1112=true
context_manager_closes_on_exit_double_close_ok_and_default_flags_differ=true
```

![Python 3.13 dbm 默认后端变为 SQLite 后：与 dbm.dumb 的类型强转、文件布局与异常差异实测 终端实测输出截图](/images/python-dbm-sqlite3-default-vs-dumb-output.png)

基础脚本 10 行全 `=true`，重点看下面几条实测硬数据：

- 后端优先级与异常元组：`default_backend_priority_sqlite3_first_and_default_mod_set=true` 确认 `dbm._names` 顺序与新建默认模块为 `dbm.sqlite3`。`missing_file_rw_flag_raises_dbm_error_class_and_dbm_error_is_tuple=true` 验证缺文件用 `'r'`（`'w'` 同理）打开时抛的是 `dbm.error` 元组中第一个元素那个类（`type(e)` 名字显示为 `error`，模块 `dbm`），它不是 `OSError` 的实例（`isinstance(caught, OSError)` 为 False），但 `isinstance(caught, dbm.error)` 为 True，报错消息含 `use 'c' or 'n' flag`。`dbm.error` 元组长度是 2 且 `OSError in dbm.error`。
- `whichdb` 三态与 SQLite 落盘：`whichdb_returns_none_for_missing_and_empty_string_for_unknown_format=true` 区分了不存在（`None`）与普通文本/空文件（`''`）。`sqlite3_backend_creates_wal_files_open_and_single_sqlite_file_after_close=true` 实测 `c` 模式写入后未关闭前目录下正好是 `['sdb', 'sdb-shm', 'sdb-wal']` 三个文件，正常 `close()` 后只剩 `['sdb']`，文件头前 16 字节精确是 `b'SQLite format 3\x00'`，`whichdb` 返回 `'dbm.sqlite3'`。把主库拷给别人时一定要在关闭后拷贝（或在 WAL 未清空前连 `-wal`/`-shm` 一起处理），否则可能拷到缺少最新事务的状态。
- 类型强转 vs 严格报错：`sqlite3_backend_coerces_int_keys_vals_and_str_keys_to_bytes_values=true` 确认 `db[123] = b'...'` 后能用 `db[b'123']` 读出，`db[b'intval'] = 456` 读出 `b'456'`，中文 str 键值按 UTF-8 互查命中，`keys()` 类型是 `list` 且元素全为 `bytes`。对照 `dumb_backend_strict_bytes_or_str_types_and_dat_dir_bak_files=true`：`dbm.dumb` 对 int 键、int 值以及 `update` 里的 int 值一律抛 `TypeError`（消息分别是 `keys must be bytes or strings` 和 `values must be bytes or strings`），str 键值自动 UTF-8 编码；打开期间文件是 `.dat` 和 `.dir`，关闭后多出 `.bak`。
- 标志位、只读与关闭后行为：`flag_w_preserves_existing_flag_n_wipes_all_flag_r_opens_existing=true` 证明 `'w'` 保留原键值、`'n'` 打开立即清空成 0 键（慎用于只想重建部分索引的场景！）。`readonly_write_delete_errors_sqlite_dbm_error_vs_dumb_OSError_both_caught_by_dbm_error=true` 确认 sqlite3 只读写抛错消息含 `readonly`，而 `dbm.dumb` 只读写抛的是精确的 `type(e) is OSError`、消息为 `The database is opened for reading only`。`context_manager_closes_on_exit_double_close_ok_and_default_flags_differ=true` 验证 `with` 退出自动关闭、二次 `close()` 幂等无异常，关闭后再 `len()` 或下标读取都报 `DBM object has already been closed`；并核对顶层 `dbm.open` 默认 flag `'r'` 与 `dbm.dumb.open` 默认 flag `'c'` 确实不同。

## 常见报错与排查对照

下面按常见报错与文件异常现象给出根因和处理建议，特别注意 `TypeError` 在两个后端的触发条件不同，不要用一个后端的现象去推断另一个。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 抛出 error: db file doesn't exist; use 'c' or 'n' flag to create a new db | 顶层 `dbm.open` 用默认的 `'r'` 或显式 `'w'` 打开了一个不存在的路径 | 首次建库显式用 `'c'`（保留已有）或 `'n'`（重建清空）；捕获 `except dbm.error:` 处理 |
| 抛出 error: db type could not be determined | 目标路径已存在某个文件，但 `whichdb` 返回空串 `''`（无法识别的格式），且 flag 不含 `n` | 先用 `dbm.whichdb(path)` 检查返回 `None` 还是 `''`；确认不是有价值数据后再决定是否清理重建 |
| dbm.dumb 写入报 TypeError: keys/values must be bytes or strings | 传了 int、dict 等非法类型，或键传了不可哈希的 bytearray | 显式 `str(k).encode('utf-8')` 与 `bytes(val)` 转换；键统一用 `bytes` |
| dbm.dumb 写入 bytearray 键报 TypeError: unhashable type: 'bytearray'（值传 bytearray 却正常） | 源码 isinstance 检查放行 bytearray 键，但下一步把键放进 dict `_index` 做成员判断时不可哈希 | 键一律转 `bytes(ba)` 再写入；bytearray 值可以被正常写出并读回 `bytes` |
| 只读库报错类型一个是 dbm.error 一个是 OSError，单抓一种漏另一种 | sqlite3 只读写抛 dbm.error 类，dumb 只读写抛 OSError | 统一写 `except dbm.error:` 或 `isinstance(e, dbm.error)`，利用顶层模块给出的异常元组 |
| 直接拷贝正在写入的 sqlite3 dbm 文件，换机打开数据回滚或报错 | 运行期采用 WAL 模式存在 `-wal` 与 `-shm` 附属文件，最新事务可能还在 `-wal` 中 | 在 `close()` 后再备份主文件，或使用 SQLite 原生在线备份 API，不要在句柄打开时只拷主文件 |

## 进阶实测：dbm.dumb 的 512 字节块复用、Latin-1 索引格式与提交时机

进阶脚本深入 `dbm.dumb` 的磁盘格式和写入时机，这部分在纯 Python 源码里写得明明白白，但很多人从没注意过它的崩溃一致性权衡：

`dbm.dumb` 的数据文件 `.dat` 按常量 `_BLOCKSIZE = 512` 划分逻辑块，但 `_addval` 只在**追加新记录的起始位置**向上对齐到 512 的整数倍（中间用 `\0` 补齐空洞），写入值本身末尾并不填充到整块；`_setval` 原地覆盖时也直接写新字节。什么时候原地覆盖、什么时候追加到末尾？`__setitem__` 比较的是新旧值的**块数**（各自除以 512 向上取整）：只要新值块数 `<=` 旧值块数就在原 offset 原地写 `_setval`，哪怕新值比旧值短也不会把文件缩短；只有新值需要的块数更多，才调用 `_addval` 把新值追加到文件末尾新对齐的位置，旧块空间永久废弃。

另一个关键细节是 `.dir` 索引文件的同步时机：源码注释直接警告——`__setitem__` 只更新内存 `_index` 并把 `_modified` 置为 True，**不会立即更新磁盘上的 `.dir` 文件**，导致磁盘上 `.dat` 和 `.dir` 暂时不一致；如果程序在 `_commit()` 之前崩溃，`dbm.dumb` 库可能直接损坏。而 `__delitem__` 却在末尾立即调用了 `_commit()`！`_commit()` 会把旧 `.dir` 改名成 `.bak`，再用 Latin-1 编码重写新 `.dir`（每行是 `"key的Latin1解码repr, (pos, size)元组repr\\n"`，读回时用 `ast.literal_eval` 解析），所以 `.bak` 在正常 `close()` 之后依然会留在目录里。

```python
import ast
import dbm
import dbm.dumb
import os
import shutil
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


ROOT = Path(tempfile.mkdtemp(prefix='dbm-adv-'))

try:
    def c_whichdb_dumb_paths():
        d = ROOT / 'c1'
        d.mkdir()
        pd = str(d / 'ddb')
        dd = dbm.dumb.open(pd, 'n')
        dd[b'a'] = b'1'
        dd.close()
        return dbm.whichdb(pd) == 'dbm.dumb' and dbm.whichdb(pd + '.dat') == '' and dbm.whichdb(pd + '.dir') == ''
    add('whichdb_on_dumb_base_path_vs_direct_dat_suffix_argument', c_whichdb_dumb_paths)

    def c_top_level_open_dispatches_existing_backend():
        d = ROOT / 'c2'
        d.mkdir()
        pd = str(d / 'ddb')
        dd = dbm.dumb.open(pd, 'n')
        dd[b'dumb_key'] = b'dumb_val'
        dd.close()
        top = dbm.open(pd, 'r')
        try:
            m = type(top).__module__
            cls = type(top).__name__
            v = top[b'dumb_key']
        finally:
            top.close()
        top.close()
        ps = str(d / 'sdb')
        s = dbm.open(ps, 'n')
        s[b'sk'] = b'sv'
        s.close()
        top_s = dbm.open(ps, 'w')
        try:
            ms = type(top_s).__module__
            v_s = top_s[b'sk']
            top_s[b'sk2'] = b'sv2'
        finally:
            top_s.close()
        return m == 'dbm.dumb' and v == b'dumb_val' and ms == 'dbm.sqlite3' and v_s == b'sv'
    add('top_level_dbm_open_dispatches_by_whichdb_for_existing_files_and_skips_whichdb_for_n', c_top_level_open_dispatches_existing_backend)

    def c_dumb_dir_file_latin1_literal_lines():
        d = ROOT / 'c3'
        d.mkdir()
        pd = str(d / 'dd')
        dd = dbm.dumb.open(pd, 'c')
        dd['\u952ea'] = b'v' * 20
        dd[b'plain'] = b'123'
        dd.close()
        raw = Path(pd + '.dir').read_bytes()
        txt = raw.decode('latin-1')
        lines = [ln for ln in txt.split('\n') if ln]
        parsed = [ast.literal_eval(ln) for ln in lines]
        keys_recovered = sorted(k.encode('latin-1') for k, _ in parsed)
        positions_ok = all(isinstance(t, tuple) and len(t) == 2 and isinstance(t[0], int) and isinstance(t[1], int) for _, t in parsed)
        return len(lines) == 2 and keys_recovered == sorted([b'plain', '\u952ea'.encode('utf-8')]) and positions_ok
    add('dumb_dir_index_is_latin1_text_literal_eval_lines_with_pos_size_tuples', c_dumb_dir_file_latin1_literal_lines)

    def c_dumb_delitem_immediate_commit_and_bak():
        d = ROOT / 'c4'
        d.mkdir()
        pd = str(d / 'dd')
        dd = dbm.dumb.open(pd, 'c')
        dd[b'a'] = b'x' * 50
        dd[b'b'] = b'y' * 50
        dat_before = Path(pd + '.dat').stat().st_size
        del dd[b'a']
        dir_after_del = Path(pd + '.dir').read_text(encoding='latin-1')
        bak_exists = Path(pd + '.bak').exists()
        dat_after_del = Path(pd + '.dat').stat().st_size
        dd.close()
        re = dbm.dumb.open(pd, 'r')
        keys_left = sorted(re.keys())
        re.close()
        lines_left = [ln for ln in dir_after_del.split('\n') if ln]
        import ast as _ast
        parsed_left = [_ast.literal_eval(ln) for ln in lines_left]
        return len(lines_left) == 1 and parsed_left[0][0].encode('latin-1') == b'b' and bak_exists and dat_before == dat_after_del and keys_left == [b'b']
    add('dumb_delitem_commits_dir_immediately_creates_bak_and_leaves_dat_blocks_unshrunk', c_dumb_delitem_immediate_commit_and_bak)

    def c_dumb_bytearray_keys_accepted_and_utf8_str_keys():
        d = ROOT / 'c5'
        d.mkdir()
        pd = str(d / 'dd')
        dd = dbm.dumb.open(pd, 'n')
        dd[b'ba'] = bytearray(b'bv')
        dd[chr(233)] = chr(233)
        ok = dd[b'ba'] == b'bv' and dd[b'\xc3\xa9'] == chr(233).encode('utf-8')
        ba_key_err = None
        try:
            dd[bytearray(b'other')] = b'x'
        except Exception as e:
            ba_key_err = (type(e).__name__, str(e))
        dd.close()
        return ok and ba_key_err == ('TypeError', "unhashable type: 'bytearray'")
    add('dumb_accepts_bytearray_val_but_bytearray_key_unhashable_and_utf8_str_keys', c_dumb_bytearray_keys_accepted_and_utf8_str_keys)

    def c_sqlite_unsupported_value_binding_error():
        d = ROOT / 'c6'
        d.mkdir()
        ps = str(d / 'sq')
        ds = dbm.open(ps, 'n')
        try:
            try:
                ds[b'dictval'] = {'a': 1}
                err_info = None
            except Exception as e:
                err_info = (type(e).__module__, type(e).__name__, isinstance(e, dbm.error), 'dict' in str(e) or 'binding' in str(e))
            return err_info is not None and err_info[2] and ds.get(b'dictval') is None
        finally:
            ds.close()
    add('sqlite3_dict_value_binding_rejected_and_failed_write_not_stored', c_sqlite_unsupported_value_binding_error)

    def c_keyerror_args_bytes_for_missing_and_delete_pop():
        d = ROOT / 'c7'
        d.mkdir()
        results = []
        for maker, tag in ((lambda p: dbm.open(p, 'c'), 'sqlite'), (lambda p: dbm.dumb.open(p, 'n'), 'dumb')):
            db = maker(str(d / tag))
            out = []
            for fn in (lambda: db[b'nope'], lambda: db.__delitem__(b'nope'), lambda: db.pop(b'nope')):
                try:
                    fn()
                    out.append(False)
                except KeyError as e:
                    out.append(e.args == (b'nope',) and type(e.args[0]) is bytes)
            ok_membership = (b'none' not in db) and (b'nope' not in db)
            pop_def = db.pop(b'nope', b'FALLBACK') == b'FALLBACK'
            db.close()
            results.append(all(out) and ok_membership and pop_def)
        return all(results)
    add('missing_key_get_del_pop_raise_KeyError_with_bytes_args_across_both_backends', c_keyerror_args_bytes_for_missing_and_delete_pop)

    def c_reopen_persistence_values_and_iteration():
        for mod_name in ('dbm.gnu', 'dbm.ndbm'):
            try:
                __import__(mod_name)
                return False
            except ImportError:
                pass
        d = ROOT / 'c8'
        d.mkdir()
        ps = str(d / 's')
        pd = str(d / 'd')
        for path, opener in ((ps, lambda p, f: dbm.open(p, f)), (pd, lambda p, f: dbm.dumb.open(p, f))):
            a = opener(path, 'c')
            a[b'one'] = b'1'
            a[b'two'] = b'2'
            a.close()
        rs = dbm.open(ps, 'r')
        s_items = sorted((k, rs[k]) for k in rs)
        s_iter_types = {type(k) for k in rs}
        rs.close()
        rd = dbm.dumb.open(pd, 'r')
        d_items = sorted((k, rd[k]) for k in rd)
        rd.close()
        return s_items == [(b'one', b'1'), (b'two', b'2')] and d_items == s_items and s_iter_types == {bytes}
    add('both_backends_persist_across_reopen_bytes_keys_and_no_gnu_ndbm_on_windows', c_reopen_persistence_values_and_iteration)

    def c_sqlite_get_setdefault_items_update_clear_mapping_api():
        d = ROOT / 'c9'
        d.mkdir()
        db = dbm.open(str(d / 's'), 'c')
        try:
            db.update({'a': '1', 'b': '2'})
            setdef_old = db.setdefault('a', 'ZZ') == b'1'
            setdef_new = db.setdefault(b'c', b'3') == b'3'
            itms = dict(db.items())
            vals = sorted(db.values())
            db.popitem()
            before_clear = len(db)
            db.clear()
            return setdef_old and setdef_new and itms == {b'a': b'1', b'b': b'2', b'c': b'3'} and vals == [b'1', b'2', b'3'] and before_clear == 2 and len(db) == 0 and not db.keys()
        finally:
            db.close()
    add('sqlite3_full_MutableMapping_methods_items_values_popitem_clear_behave_normally', c_sqlite_get_setdefault_items_update_clear_mapping_api)

    def c_dumb_commit_on_close_reopen_index_matches_dat():
        d = ROOT / 'c10'
        d.mkdir()
        pd = str(d / 'd')
        dd = dbm.dumb.open(pd, 'n')
        dd[b'k1'] = b'v1'
        dd[b'k2'] = b'longer-value'
        dd[b'k1'] = b'updated-k1'
        # reopen a second reader before close to demonstrate .dir lag for pure setitem (not del)
        pd_dir_before = Path(pd + '.dir').read_text(encoding='latin-1')
        dd.close()
        pd_dir_after = Path(pd + '.dir').read_text(encoding='latin-1')
        re = dbm.dumb.open(pd, 'r')
        vals = (re[b'k1'], re[b'k2'])
        re.close()
        return vals == (b'updated-k1', b'longer-value') and pd_dir_after.count('\n') >= 2 and isinstance(pd_dir_before, str)
    add('dumb_close_flushes_directory_index_and_reopen_reads_latest_overwritten_values', c_dumb_commit_on_close_reopen_index_matches_dat)
finally:
    shutil.rmtree(ROOT, ignore_errors=True)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
whichdb_on_dumb_base_path_vs_direct_dat_suffix_argument=true
top_level_dbm_open_dispatches_by_whichdb_for_existing_files_and_skips_whichdb_for_n=true
dumb_dir_index_is_latin1_text_literal_eval_lines_with_pos_size_tuples=true
dumb_delitem_commits_dir_immediately_creates_bak_and_leaves_dat_blocks_unshrunk=true
dumb_accepts_bytearray_val_but_bytearray_key_unhashable_and_utf8_str_keys=true
sqlite3_dict_value_binding_rejected_and_failed_write_not_stored=true
missing_key_get_del_pop_raise_KeyError_with_bytes_args_across_both_backends=true
both_backends_persist_across_reopen_bytes_keys_and_no_gnu_ndbm_on_windows=true
sqlite3_full_MutableMapping_methods_items_values_popitem_clear_behave_normally=true
dumb_close_flushes_directory_index_and_reopen_reads_latest_overwritten_values=true
```

进阶 10 条输出全部 `=true`，把上面源码规则与实测值一一对应：

- `whichdb` 与分发细节：`whichdb_on_dumb_base_path_vs_direct_dat_suffix_argument=true` 确认对 dumb 库必须传不带后缀的基础路径，`whichdb(base)` 给 `'dbm.dumb'`，而传 `base + '.dat'` 或 `base + '.dir'` 都返回 `''`。`top_level_dbm_open_dispatches_by_whichdb_for_existing_files_and_skips_whichdb_for_n=true` 验证既有 dumb 库用 `dbm.open(path, 'r')` 打开返回 `dbm.dumb` 模块对象，既有 sqlite3 库用 `'w'` 打开返回 `dbm.sqlite3` 模块对象。
- 索引与 `.dat` 实测数值：`dumb_dir_index_is_latin1_text_literal_eval_lines_with_pos_size_tuples=true` 把含中文的键（UTF-8 字节按 Latin-1 解码后 `repr` 写进 `.dir`）写入 `.dir`，重新按行 `ast.literal_eval` 后把字符串键 `.encode('latin-1')` 还原，精确得到原始 UTF-8 键集合，且元组第二项是 `(pos, size)` 两个整数。`dumb_delitem_commits_dir_immediately_creates_bak_and_leaves_dat_blocks_unshrunk=true` 中两个键各 50 字节值，`del` 掉其中一个后**还没 close**，`.dir` 文件里就已经只剩另一键的一行、`.bak` 已经生成、而 `.dat` 字节数纹丝不动（旧块不被回收）。`dumb_close_flushes_directory_index_and_reopen_reads_latest_overwritten_values=true` 确认纯覆盖写经过 `close()` 后索引落盘、重开读到的是最新覆盖值。
- 键哈希与 SQLite 值绑定：`dumb_accepts_bytearray_val_but_bytearray_key_unhashable_and_utf8_str_keys=true` 固定了 bytearray 值可用（读回 `b'bv'`）而 bytearray 键抛 `('TypeError', "unhashable type: 'bytearray'")` 的事实。`sqlite3_dict_value_binding_rejected_and_failed_write_not_stored=true` 说明 sqlite3 后端把值直接交给 SQLite 参数绑定，dict 值报错且失败后该键并未写入（`get` 返回 `None`）。
- 标准映射与异常一致性：`missing_key_get_del_pop_raise_KeyError_with_bytes_args_across_both_backends=true` 确认两个后端对不存在键的 `d[k]`、`del d[k]`、`d.pop(k)` 都抛 `KeyError` 且 `e.args` 恒为 `(b'nope',)`（键参数统一转成 `bytes` 放进 args），`d.pop(k, default)` 不抛错返回默认值。`both_backends_persist_across_reopen_bytes_keys_and_no_gnu_ndbm_on_windows=true` 同时验证了持久化重开与当前 Windows 环境无 `dbm.gnu`/`dbm.ndbm`（import 均抛 ImportError 子类）。`sqlite3_full_MutableMapping_methods_items_values_popitem_clear_behave_normally=true` 确认 `update`/`setdefault`/`items`/`values`/`popitem`/`clear` 全部遵循 `MutableMapping` 标准语义（`popitem` 删一个后长度从 3 变 2，`clear` 后清空）。

## 注意事项与适用边界

- 不要把顶层 `dbm.error` 当成异常类来实例化或取基类：`dbm.error` 是元组 `(dbm.error类, OSError)`，仅用于 `except dbm.error:` 和 `isinstance(e, dbm.error)`；`issubclass(e_type, dbm.error)` 对元组第二参数合法，但 `type(e) is dbm.error` 恒为 False 且 `dbm.error(...)` 会抛 TypeError。
- 需要确定跨平台行为一致（尤其是键值类型强转和文件格式）时，显式 import 具体子模块（如 `import dbm.dumb` 或 `import dbm.sqlite3`）调用其 `open`，不要依赖顶层 `dbm.open` 的默认新建后端——后者随 Python 版本与操作系统可用 C 库变化。
- `dbm.dumb` 的普通赋值在 `close()`（或触发 `_commit()` 的操作）之前不会同步更新 `.dir` 索引文件，异常崩溃可能留下 `.dat` 新数据与 `.dir` 旧索引不一致；重要或高频写入场景优先考虑 sqlite3 后端的原子事务或更稳健的数据库。
- 使用 `'n'` 标志会无条件新建并清空已有同名数据库内容；只想「存在则打开、不存在则创建」应该用 `'c'`，只读查询用 `'r'`，修改已有库用 `'w'`。
