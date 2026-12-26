---
title: Python shelve 持久化字典实测：writeback 可变对象缓存陷阱、sync 清空脱钩、flag 四模式与 Python 3.13 sqlite
  后端
slug: python-shelve-writeback-persistence
summary: 实测 shelve 的 writeback 缓存、sync 脱钩、flag 模式与 dbm.sqlite3 后端特性。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-22'
publishedAt: '2026-10-22'
tags:
- python
- shelve
- dbm
- 持久化
- 缓存
---

`shelve.open` 把字典形式的数据持久化到本机数据库文件（键必须是字符串、值经 pickle 序列化），默认 `writeback=False` 下取出列表或字典就地修改后若不重新赋值，关闭后修改会全部丢失。

它是标准库自带、零第三方依赖的轻量键值存储，适合脚本缓存配置、保存小型索引和记录爬虫去重状态。但在 Python 3.13 上它的底层已经悄悄变了：默认后端变成 **`dbm.sqlite3`**（磁盘上是**单个无扩展名 SQLite 文件**，不再是老教程里的 `.dat`/`.dir` 多文件对）；同时围绕 `writeback` 缓存、`sync()` 清空引用、`flag` 打开模式、非字符串键报错类型和 Windows 文件锁，有一连串不看源码根本想不到的坑。本文在 Windows + Python 3.13.10 上用真实落盘文件和重开读取逐项实测并给出了安全使用模板。

## 操作与核心参数

下面核心示例用 `with shelve.open(...)` 上下文管理器自动关闭句柄，直观对比默认 `writeback=False` 丢修改与 `writeback=True` 自动回写两种行为，并演示显式写回（`s[key] = obj`）这一最稳妥的做法：

```python
import dbm
import shelve
import tempfile
from pathlib import Path


with tempfile.TemporaryDirectory() as td:
    p = str(Path(td) / 'prefs')

    with shelve.open(p) as s:
        s['list'] = [1, 2]
        fetched = s['list']
        fetched.append(99)
        print('writeback=False before close in-memory list:', s['list'])
        s['other'] = 'keep me'

    with shelve.open(p) as s:
        print('writeback=False after reopen list:', s['list'])
        print('assigned key persisted:', s['other'])

    with shelve.open(p, writeback=True) as s:
        got = s['list']
        got.append(77)
        print('writeback=True immediate read:', s['list'])
        print('same object from cache:', s['list'] is got)

    with shelve.open(p) as s:
        print('writeback=True persisted after close:', s['list'])
        s['list'] = [100]
        print('explicit reassignment works on any mode:', s['list'] == [100])

    print('dbm.whichdb reports backend:', dbm.whichdb(p))
```

| 实测行为要点 | 默认值或签名 | 实测行为要点 |
|---|---|---|
| `shelve.open(filename, flag='c', protocol=None, writeback=False)` | `filename` 路径；`protocol` 为 pickle 协议版本（`None` 时取 `shelve.DEFAULT_PROTOCOL` 即 4） | `shelve.open` 没有 `keyencoding` 参数（`Shelf` 类才有，默认 `utf-8`）；本机 `pickle.HIGHEST_PROTOCOL` 为 5 |
| `flag='c'`（默认） | 读写模式打开，文件不存在则创建，存在则保留原数据 | 已有键保留，新写入键追加 |
| `flag='n'` | 读写模式，**始终新建空库覆盖旧库** | 在已有数据的文件上打开 `n` 会立刻清空旧键（内部长度变 0），重开后只剩新写入的键 |
| `flag='r'` 与 `flag='w'` | `r` 只读、`w` 读写，二者都要求数据库文件已存在 | 文件不存在时两者都抛 `dbm.error` 实例；`r` 下写入或删除键抛 `dbm.sqlite3.error`（同样属于 `dbm.error` 子类） |
| `writeback=False`（默认） | 不缓存读取出的值，每次 `s[k]` 重新 unpickle 新对象 | 连续两次 `s[k]` 返回不同对象引用；就地改列表不落盘，必须重新执行 `s[k] = obj` |
| `writeback=True` | 把读取或赋值的条目缓存在 `s.cache` 字典中，`close()` 时统一回写 | 同键多次读取返回同一对象引用（`is` 为 True）；直接 `s[k] = v` 赋值也会立刻把值放入缓存并写入底层 dict |
| `s.sync()` | 手动把缓存条目写回底层存储 | 执行后 **`self.cache` 被重置为空字典 `{}`**，之前持有的对象引用会脱钩；底层 `dbm.sqlite3` 对象本身没有 `sync` 方法 |
| 键类型与关闭后行为 | 键必须是 `str`，内部按 `keyencoding` 编码成 bytes | 传 `int` 或 `bytes` 键抛 `AttributeError`（不是 `TypeError`，源码直接调用 `key.encode()`）；`close()` 后读取抛 `ValueError`，重复 `close()` 安全 |

## 实测场景：选择「默认模式显式写回」还是「writeback=True」，并处理并发读取与 Windows 文件锁

在 Windows 上做配置缓存或小型 KV 存储，推荐两条路线：短生命周期批量处理用默认 `writeback=False`，改完数据后显式写一句 `s[key] = value`（意图清晰、内存不囤积缓存）；对象图关系复杂、需要在脚本里原地改多个嵌套字段时，可以用 `writeback=True` 并配合 `with` 块确保退出时自动 `sync()` 和关闭。千万不要在 Windows 上让 `shelve` 句柄跨 `TemporaryDirectory` 生命周期或跨 `os.remove` 未关闭——实测打开状态下句柄持有 SQLite 文件锁，直接删除或清理目录会报 `PermissionError`（WinError 32）。下面完整基础脚本 10 项断言覆盖了签名默认值、`dbm.sqlite3` 单文件后端确认、`writeback` 真假两种落盘差异、非字符串键的 `AttributeError`、四种 flag 模式、`close` 幂等与关闭后 `ValueError`、Unicode 键和可 pickle 值往返，以及不同 pickle 协议写入的键混合读取。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import dbm
import inspect
import pickle
import shelve
import tempfile
from contextlib import closing
from pathlib import Path


def exc_type(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def is_dbm_error(fn):
    try:
        fn()
        return False
    except Exception as e:
        return isinstance(e, dbm.error)


def main():
    checks = {}
    sig = inspect.signature(shelve.open)
    checks['shelve_open_default_flags_protocol_and_no_keyencoding_param_bool'] = (
        sig.parameters['flag'].default == 'c'
        and sig.parameters['protocol'].default is None
        and sig.parameters['writeback'].default is False
        and 'keyencoding' not in sig.parameters
        and shelve.DEFAULT_PROTOCOL == 4 and pickle.HIGHEST_PROTOCOL == 5
    )

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        p_default = str(base / 'store_a')
        d = shelve.open(p_default)
        try:
            backend_mod = type(d.dict).__module__
            d['init'] = 'ok'
        finally:
            d.close()
        files = [x for x in base.iterdir() if x.is_file()]
        with closing(shelve.open(p_default)) as d_re:
            re_ok = d_re['init'] == 'ok'
        checks['default_backend_is_dbm_sqlite3_single_file_and_reopens_cleanly_bool'] = (
            backend_mod == 'dbm.sqlite3' and len(files) == 1 and files[0].name == 'store_a'
            and files[0].stat().st_size > 0 and re_ok
        )

        p_wb0 = str(base / 'wb_false')
        with closing(shelve.open(p_wb0)) as s:
            s['list'] = [1, 2]
            fetched = s['list']
            fetched.append(99)
            mem_after_mut = s['list']
            s['direct'] = [3]
        with closing(shelve.open(p_wb0)) as s2:
            disk_list = list(s2['list'])
            disk_direct = list(s2['direct'])
        checks['default_writeback_false_discards_in_place_mutation_of_fetched_list_bool'] = (
            mem_after_mut == [1, 2] and disk_list == [1, 2] and disk_direct == [3]
        )

        p_wb1 = str(base / 'wb_true')
        with closing(shelve.open(p_wb1, writeback=True)) as s:
            s['wb'] = [10]
            got = s['wb']
            got.append(20)
            mem_now = list(s['wb'])
        with closing(shelve.open(p_wb1)) as s2:
            disk_now = list(s2['wb'])
        checks['writeback_true_tracks_mutation_of_cached_mutable_and_saves_on_close_bool'] = (
            mem_now == [10, 20] and disk_now == [10, 20]
        )

        p_keys = str(base / 'keys')
        with closing(shelve.open(p_keys)) as s:
            s['alpha'] = 1
            s['beta'] = 2
            e_int = exc_type(lambda: s.__setitem__(123, 'x'))
            e_bytes = exc_type(lambda: s.__setitem__(b'bk', 'x'))
            keys_all_str = all(type(k) is str for k in s.keys())
            checks_keys = (
                e_int is AttributeError and e_bytes is AttributeError
                and keys_all_str and 'alpha' in s and len(s) == 2 and s.get('missing_k', 'fallback') == 'fallback'
            )
        checks['non_string_keys_raise_attributeerror_and_keys_iter_yield_str_bool'] = checks_keys

        p_missing_r = str(base / 'missing_r')
        p_missing_w = str(base / 'missing_w')
        ro_write_err = False
        ro_del_err = False
        with closing(shelve.open(p_keys, flag='r')) as ro:
            ro_val_ok = ro['alpha'] == 1
            ro_write_err = is_dbm_error(lambda: ro.__setitem__('z', 1))
            ro_del_err = is_dbm_error(lambda: ro.__delitem__('alpha'))
        checks['flag_r_and_w_on_missing_db_raise_dbm_error_and_flag_r_blocks_writes_bool'] = (
            is_dbm_error(lambda: shelve.open(p_missing_r, flag='r'))
            and is_dbm_error(lambda: shelve.open(p_missing_w, flag='w'))
            and ro_write_err and ro_del_err and ro_val_ok
        )

        p_flags = str(base / 'flags_store')
        with closing(shelve.open(p_flags)) as s:
            s['orig'] = 1
        with closing(shelve.open(p_flags, flag='c')) as s_c:
            s_c['added'] = 2
            c_count = len(s_c)
        with closing(shelve.open(p_flags, flag='n')) as s_n:
            n_len_inside = len(s_n)
            s_n['fresh_only'] = True
        with closing(shelve.open(p_flags)) as s_after:
            after_keys = sorted(s_after.keys())
        checks['flag_c_keeps_old_keys_while_flag_n_wipes_database_to_empty_bool'] = (
            c_count == 2 and n_len_inside == 0 and after_keys == ['fresh_only']
        )

        p_close = str(base / 'close_test')
        s_close = shelve.open(p_close)
        s_close['x'] = 42
        s_close.close()
        e_after_close = exc_type(lambda: s_close['x'])
        e_second_close = exc_type(lambda: s_close.close())
        checks['access_after_close_raises_valueerror_and_second_close_is_safe_bool'] = (
            e_after_close is ValueError and e_second_close is None
        )

        p_uni = str(base / 'unicode_vals')
        cn_key = chr(0x4E2D) + chr(0x6587)
        cn_val = chr(0x503C) + chr(0x1F680)
        raw_bin = bytes([0, 255, 10, 13])
        with closing(shelve.open(p_uni)) as s:
            s[cn_key] = cn_val
            s['bin'] = raw_bin
            s['tup'] = (1, 'two', None)
            s['del_me'] = 1
            del s['del_me']
            del_removed = 'del_me' not in s and len(s) == 3
        with closing(shelve.open(p_uni)) as s2:
            checks['unicode_keys_and_pickleable_values_roundtrip_and_delete_work_bool'] = (
                del_removed and list(s2[cn_key]) == list(cn_val) and s2[cn_key] == cn_val
                and type(s2['bin']) is bytes and s2['bin'] == raw_bin and s2['tup'] == (1, 'two', None)
            )

        p_proto = str(base / 'protocols')
        with closing(shelve.open(p_proto, protocol=0)) as s:
            s['legacy_key'] = {'v': [1, 2]}
        with closing(shelve.open(p_proto, protocol=pickle.HIGHEST_PROTOCOL)) as s:
            s['high_key'] = (3, 4)
        with closing(shelve.open(p_proto)) as s_def:
            checks['keys_written_with_different_pickle_protocols_read_by_default_open_bool'] = (
                s_def['legacy_key'] == {'v': [1, 2]} and s_def['high_key'] == (3, 4)
            )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
shelve_open_default_flags_protocol_and_no_keyencoding_param_bool=true
default_backend_is_dbm_sqlite3_single_file_and_reopens_cleanly_bool=true
default_writeback_false_discards_in_place_mutation_of_fetched_list_bool=true
writeback_true_tracks_mutation_of_cached_mutable_and_saves_on_close_bool=true
non_string_keys_raise_attributeerror_and_keys_iter_yield_str_bool=true
flag_r_and_w_on_missing_db_raise_dbm_error_and_flag_r_blocks_writes_bool=true
flag_c_keeps_old_keys_while_flag_n_wipes_database_to_empty_bool=true
access_after_close_raises_valueerror_and_second_close_is_safe_bool=true
unicode_keys_and_pickleable_values_roundtrip_and_delete_work_bool=true
keys_written_with_different_pickle_protocols_read_by_default_open_bool=true
```

![Python shelve 持久化字典实测：writeback 可变对象缓存陷阱、sync 清空脱钩、flag 四模式与 Python 3.13 sqlite 后端 终端实测输出截图](/images/python-shelve-writeback-persistence-output.png)

前三条确认了 Python 3.13 的新底层与缓存主逻辑：`shelve_open_default_flags_protocol_and_no_keyencoding_param_bool=true` 核对 `shelve.open` 只有 `filename`、`flag`、`protocol`、`writeback` 四个参数（`protocol` 设为 `None` 是默认参数值，而内部 `shelve.DEFAULT_PROTOCOL` 常量是 `4`，`pickle.HIGHEST_PROTOCOL` 是 `5`），且 `keyencoding` 不在 `shelve.open` 签名里。`default_backend_is_dbm_sqlite3_single_file_and_reopens_cleanly_bool=true` 实测默认打开后在目录里只产生一个与传入路径同名的文件 `'store_a'`（没有额外后缀），底层 `type(s.dict).__module__` 精确为 `dbm.sqlite3`，关闭重开数据正常。`default_writeback_false_discards_in_place_mutation_of_fetched_list_bool=true` 和 `writeback_true_tracks_mutation_of_cached_mutable_and_saves_on_close_bool=true` 给出核心对比：默认模式下取出 `[1, 2]` 后 `append(99)`，内存里再读 `s['list']` 依然是 `[1, 2]`（因为每次读取都重新反序列化了新对象！），而 `writeback` 设为 `True` 模式下缓存了同一个列表引用，`append(777)` 后立刻可见且关闭落盘后仍在。

第 5~8 行是参数、模式与生命周期细节：`non_string_keys_raise_attributeerror_and_keys_iter_yield_str_bool=true` 实测传 `123` 或 `b'bk'` 当键抛出的是 **`AttributeError`**（`'int' object has no attribute 'encode'`），因为源码直接写 `key.encode(self.keyencoding)` 没做 `isinstance(key, str)` 预检——所以捕获键错误时只写 `except TypeError` 会漏掉！`flag_r_and_w_on_missing_db_raise_dbm_error_and_flag_r_blocks_writes_bool`（对应键 `flag_r_and_w_on_missing_db_raise_dbm_error_and_flag_r_blocks_writes_bool=true`）确认 `flag` 设为 `'r'` 和 `'w'` 在文件不存在时都抛 `isinstance(e, dbm.error)` 为 True 的异常（报错文案明确提示 `use 'c' or 'n' flag to create a new db`），而 `'r'` 模式下写入或删除抛 `dbm.sqlite3.error`（也是 `dbm.error` 子类），原有值保持不变。`flag_c_keeps_old_keys_while_flag_n_wipes_database_to_empty_bool=true` 验证 `'c'` 在保留 `'orig'` 的基础上加新键（长度 2），而 `'n'` 打开瞬间库内长度就变成 `0`，写进新键关闭后旧键彻底不见——**在已有数据文件上误传 `flag` 设为 `'n'` 等于清空整库**！`access_after_close_raises_valueerror_and_second_close_is_safe_bool=true` 表明关闭后再访问抛 `ValueError`（`invalid operation on closed shelf`），但重复调用 `close()` 不会报错（幂等）。

最后两行验证值序列化兼容性：`unicode_keys_and_pickleable_values_roundtrip_and_delete_work_bool=true` 证明 Unicode 键（中文键配中文与 emoji 值）通过默认 UTF-8 `keyencoding` 正常往返，字节串（含 `0x00`、`0xff`）、嵌套元组中的 `None` 也原样保留，`del` 删除后键消失且长度减少。`keys_written_with_different_pickle_protocols_read_by_default_open_bool=true` 说明每个键的值都是一条**独立的 pickle 字节流**：先后用 `protocol` 设为 `0` 和 `protocol` 设为 `5`（`HIGHEST_PROTOCOL`）打开写入不同键，最后用默认 `open` 一次性读取两个键都能正确 unpickle（`pickle.Unpickler` 按流自身协议字节解析，不要求全库统一协议）。

## 常见报错与排查对照

在生产脚本里使用 `shelve` 时最常见的六类问题与规避方法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 改了 `d['config']['timeout'] = 30`，脚本正常结束也没报错，重开发现配置没保存 | 默认 `writeback=False` 不追踪取出的可变对象内部修改，Python 进程退出前也不会隐式帮你保存 | 改完后显式执行 `d['config'] = cfg`，或打开时传 `writeback=True` 并确保调用 `close()` |
| 用 `flag='n'` 打开已有的生产缓存文件想追加一条记录，结果原记录全没了 | `'n'` 是 new 模式，会无条件清空已有数据库重建 | 需要保留已有内容时用默认 `'c'`；只在明确要重建全新索引/缓存文件时才用 `'n'` |
| 拿整数 ID 当键写入报 `AttributeError: 'int' object has no attribute 'encode'` | `Shelf` 直接对键调用 `.encode()`，未做类型检查抛自定义提示 | 存入前把键显式转成字符串 `str(id)`；读取时同样用字符串键访问 |
| 脚本结束清理临时目录或移动 `.db` 文件报 `PermissionError: [WinError 32] 另一个程序正在使用此文件` | Windows 上 SQLite/dbm 文件句柄未关闭，锁住底层文件导致移动或删除失败 | 始终用 `with shelve.open(path) as s:` 或 `try/finally` 显式 `s.close()`，确认所有 `flag='r'` 只读句柄也已关闭后再删目录 |
| 写了 `writeback=True`，改了列表后手动调了一次 `s.sync()`，之后再改这个列表引用又丢了 | `s.sync()` 在回写缓存后会把 `s.cache` 重置为空字典，旧引用不再挂在缓存上 | 把 `sync()` 当作「当前这批修改的结算点」：调用后若要继续原地修改，必须重新从 `s[key]` 取一次最新引用再改 |
| 写入进程还没关闭，另一个进程/句柄以只读方式打开想立刻读到刚写的一行，结果报 `dbm.sqlite3.error` | `dbm.sqlite3` 后端事务尚未提交（且该对象没有 `sync` 提交接口），第二个连接看不到未提交的表结构/数据 | 采用「写入方写完整批并关闭 → 读取方再打开」的串行访问模型；并发读写场景直接上标准 `sqlite3` 库 |

## 进阶验证：对象身份与 cache 字典机制、sync 脱钩实验、with 协议与并发只读句柄实测

进阶部分结合 `shelve.Shelf` 的源码行为做机制级验证：为什么 `writeback=False` 每次读回不同对象而 `writeback=True` 返回同一引用？`s.cache` 里到底什么时候放进键？`sync()` 后旧引用为什么会脱钩？另外实测 `with` 自动关闭、文件锁释放、`dbm.whichdb`、直接包装 `dbm` 对象的 `Shelf` 构造器、`MutableMapping` 混入方法、写者未关闭时读者报错的精确边界，以及值层面自定义对象 pickle 与 lambda 失败类型。

```python
import dbm
import inspect
import os
import pickle
import shelve
import tempfile
from pathlib import Path


class SimplePoint:
    def __init__(self, x, y):
        self.x = x
        self.y = y

    def __eq__(self, other):
        return isinstance(other, SimplePoint) and (self.x, self.y) == (other.x, other.y)


def exc_class(fn):
    try:
        fn()
        return None
    except Exception as e:
        return type(e)


def raises_dbm_error(fn):
    try:
        fn()
        return False
    except Exception as e:
        return isinstance(e, dbm.error)


def main():
    checks = {}

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)

        p_ident = str(base / 'ident')
        with shelve.open(p_ident, writeback=True) as s:
            s['k'] = [1]
            wb_a = s['k']
            wb_b = s['k']
            wb_same_ref = wb_a is wb_b
        with shelve.open(p_ident, writeback=False) as s2:
            wb0_a = s2['k']
            wb0_b = s2['k']
            checks['writeback_true_caches_by_identity_while_false_unpickles_fresh_objects_bool'] = (
                wb_same_ref and (wb0_a is not wb0_b) and wb0_a == wb0_b
            )

        p_cache = str(base / 'cache_assign')
        s_cache = shelve.open(p_cache, writeback=True)
        try:
            s_cache['new_key'] = [5]
            s_cache['second'] = 9
            keys_in_cache = 'new_key' in s_cache.cache and 'second' in s_cache.cache
        finally:
            s_cache.close()
        checks['writeback_true_setitem_places_assigned_value_directly_into_cache_bool'] = (
            keys_in_cache
        )

        p_sync = str(base / 'sync_detach')
        s_sync = shelve.open(p_sync, writeback=True)
        try:
            s_sync['k'] = [1]
            got = s_sync['k']
            got.append(2)
            before_ok = s_sync['k'] == [1, 2] and len(s_sync.cache) == 1
            s_sync.sync()
            cache_empty_after_sync = s_sync.cache == {}
            got.append(999)
            s_read_after_mut_old = list(s_sync['k'])
            ref_reattached_new = s_sync['k'] is got
        finally:
            s_sync.close()
        with shelve.open(p_sync) as disk_check:
            persisted_list = list(disk_check['k'])
        checks['sync_empties_cache_and_detaches_previously_held_references_bool'] = (
            before_ok and cache_empty_after_sync
            and s_read_after_mut_old == [1, 2] and not ref_reattached_new and persisted_list == [1, 2]
        )

        p_ctx = str(base / 'ctx')
        with shelve.open(p_ctx, writeback=True) as sc:
            sc['nums'] = [1]
            sc['nums'].append(2)
            inside_val = list(sc['nums'])
        e_outside_ctx = exc_class(lambda: sc['nums'])
        with shelve.open(p_ctx) as s_after:
            persisted_ctx = list(s_after['nums'])
        checks['with_statement_on_shelve_open_closes_on_exit_and_persists_writeback_changes_bool'] = (
            inside_val == [1, 2] and e_outside_ctx is ValueError and persisted_ctx == [1, 2]
        )

        p_lock = str(base / 'lock_release')
        s_lock = shelve.open(p_lock)
        s_lock['a'] = 1
        dict_has_sync = hasattr(s_lock.dict, 'sync')
        s_lock.close()
        os.remove(p_lock)
        checks['default_sqlite_backend_dict_has_no_sync_method_and_close_releases_windows_file_lock_bool'] = (
            (not dict_has_sync) and (not os.path.exists(p_lock))
        )

        p_wd = str(base / 'whichdb_store')
        with shelve.open(p_wd) as swd:
            swd['x'] = 1
        checks['dbm_whichdb_identifies_existing_store_backend_and_returns_none_for_missing_bool'] = (
            dbm.whichdb(p_wd) == 'dbm.sqlite3' and dbm.whichdb(str(base / 'missing_whichdb')) is None
        )

        raw_p = str(base / 'raw_dbm_wrapped')
        raw_db = dbm.open(raw_p, 'c')
        sh_wrap = shelve.Shelf(raw_db, keyencoding='utf-8')
        sh_wrap['wrapped'] = {'ok': True}
        sh_wrap.close()
        raw_read_after_close = None
        try:
            raw_read_after_close = raw_db[b'wrapped']
        except Exception as e:
            raw_read_after_close = type(e).__name__
        checks['manual_shelf_supports_keyencoding_and_close_closes_wrapped_dbm_object_bool'] = (
            'keyencoding' in inspect.signature(shelve.Shelf).parameters
            and raw_read_after_close == 'error'
        )

        p_mm = str(base / 'mapping_methods')
        with shelve.open(p_mm) as mm:
            mm['a'] = 1
            sd_exist = mm.setdefault('a', 99)
            sd_new = mm.setdefault('b', 2)
            popped_b = mm.pop('b')
            mm.update({'c': 3, 'd': 4})
            before_popitem_len = len(mm)
            pi = mm.popitem()
            pi_key_gone = pi[0] not in mm and len(mm) == before_popitem_len - 1 and isinstance(pi, tuple)
            e_pop_missing = exc_class(lambda: mm.pop('missing_q'))
            pop_default_ok = mm.pop('missing_q', 'fallback') == 'fallback'
            checks['shelf_inherits_mutablemapping_mixin_semantics_bool'] = (
                sd_exist == 1 and sd_new == 2 and popped_b == 2 and pi_key_gone
                and e_pop_missing is KeyError and pop_default_ok
            )

        p_conc = str(base / 'concurrent_read')
        w = shelve.open(p_conc)
        ro = None
        ro_err = False
        try:
            w['first'] = 1
            ro = shelve.open(p_conc, flag='r')
            try:
                ro['first']
            except Exception as e:
                ro_err = isinstance(e, dbm.error)
        finally:
            if ro is not None:
                ro.close()
            w.close()
        with shelve.open(p_conc, flag='r') as r_later:
            later_val = r_later['first']
        checks['second_handle_read_before_writer_close_hits_dbm_error_but_after_close_reads_bool'] = (
            ro_err is True and later_val == 1
        )

        p_obj = str(base / 'custom_obj')
        orig_pt = SimplePoint(3, 4)
        with shelve.open(p_obj) as so:
            so['pt'] = orig_pt
            so['pt_list'] = [SimplePoint(1, 2), SimplePoint(3, 4)]
        with shelve.open(p_obj) as so2:
            back_pt = so2['pt']
            back_list = so2['pt_list']
            obj_ok = (
                isinstance(back_pt, SimplePoint) and back_pt == orig_pt and back_pt is not orig_pt
                and len(back_list) == 2 and back_list[0] == SimplePoint(1, 2)
            )
        lam_err = None
        with shelve.open(str(base / 'lambda_test')) as sl:
            try:
                sl['fn'] = lambda x: x + 1
            except Exception as e:
                lam_err = isinstance(e, (AttributeError, pickle.PicklingError))
        checks['custom_picklable_values_roundtrip_via_pickle_while_lambdas_cannot_be_pickled_bool'] = (
            obj_ok and lam_err is True
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
writeback_true_caches_by_identity_while_false_unpickles_fresh_objects_bool=true
writeback_true_setitem_places_assigned_value_directly_into_cache_bool=true
sync_empties_cache_and_detaches_previously_held_references_bool=true
with_statement_on_shelve_open_closes_on_exit_and_persists_writeback_changes_bool=true
default_sqlite_backend_dict_has_no_sync_method_and_close_releases_windows_file_lock_bool=true
dbm_whichdb_identifies_existing_store_backend_and_returns_none_for_missing_bool=true
manual_shelf_supports_keyencoding_and_close_closes_wrapped_dbm_object_bool=true
shelf_inherits_mutablemapping_mixin_semantics_bool=true
second_handle_read_before_writer_close_hits_dbm_error_but_after_close_reads_bool=true
custom_picklable_values_roundtrip_via_pickle_while_lambdas_cannot_be_pickled_bool=true
```

前三条把 `cache` 生命周期从源码层面用实验证明：`writeback_true_caches_by_identity_while_false_unpickles_fresh_objects_bool=true` 验证 `writeback` 设为 `True` 下连续两次 `s['k']` 用 `is` 判断为 True（同一个缓存对象），而默认模式 `is` 为 False（每次从磁盘字节新 unpickle 一个对象）。`writeback_true_setitem_places_assigned_value_directly_into_cache_bool=true` 展示源码 `__setitem__` 的两个动作——除了立刻 pickle 写入底层 `self.dict`，还会执行 `self.cache[key] = value`，所以**只赋值从未读取过的键也会出现在 `s.cache` 里**！`sync_empties_cache_and_detaches_previously_held_references_bool=true` 完整复现了 `sync()` 全过程：先确认缓存长度为 1 且值含已修改的 `2`；调用 `s.sync()` 后 `s.cache` 变成空 `{}`；此时往旧变量 `got` 里再 `append(999)`，从 shelf 读到的 `s['k']` 依然只是 `[1, 2]`（因为重新走数据库 unpickle 出了新对象），且新取出的对象与旧 `got` 不是同一个引用；关闭重开后磁盘里保存的也是 `sync()` 结算时的 `[1, 2]`。

第 4~7 条验证上下文、文件锁与后端探测：`with_statement_on_shelve_open_closes_on_exit_and_persists_writeback_changes_bool=true` 确认 `shelve.Shelf` 实现了 `__enter__`/`__exit__`，退出 `with` 块自动走 `close()`（先 `sync` 回写再关底层库），块外再访问原变量 `sc` 报 `ValueError`，新打开句柄能读到持久化的 `[1, 2]`。`default_sqlite_backend_dict_has_no_sync_method_and_close_releases_windows_file_lock_bool=true` 实测底层 `s.dict` 没有 `sync` 属性（`hasattr` 为 False，因此 `Shelf.sync()` 最后那句 `if hasattr(self.dict, 'sync'): self.dict.sync()` 不会执行），并且 `s.close()` 之后立即 `os.remove(p_lock)` **成功删除文件无权限错误**——直接证明句柄与文件锁随关闭释放。`dbm_whichdb_identifies_existing_store_backend_and_returns_none_for_missing_bool=true` 给出 `dbm.whichdb(path)` 的结果：存在文件返回字符串 `'dbm.sqlite3'`，不存在路径返回 `None`。`manual_shelf_supports_keyencoding_and_close_closes_wrapped_dbm_object_bool=true` 说明若要自定义键编码或控制底层 dbm 后端，可用 `shelve.Shelf(dbm.open(raw_p, 'c'), keyencoding='utf-8')` 手动包装（`Shelf.__init__` 有 `keyencoding` 参数），并且调用 `sh_wrap.close()` 会连同底层的 `raw_db` 一起关闭（之后访问 `raw_db` 抛 `error`）。

最后三条验证混入方法、并发边界与 pickle 值：`shelf_inherits_mutablemapping_mixin_semantics_bool=true` 确认标准字典方法都能用——`setdefault` 对已存在键返回旧值不覆盖、对新键写入并返回给定值，`pop` 返回并删除、`update` 批量写入、`popitem()` 返回二元组且删除该键（键被删掉、总数减一），`pop` 不存在键抛 `KeyError` 而传默认值形式正常返回默认值。`second_handle_read_before_writer_close_hits_dbm_error_but_after_close_reads_bool=true` 在严格的 `try/finally` 双句柄保护下实测：写者 `w` 写了键还没关，另开 `flag` 设为 `'r'` 的 `ro` 读取时抛 `dbm.error` 子类异常；当 `w` 和 `ro` 都在 `finally` 中关闭后再打开只读句柄，就能正常读到 `first` 值 `1`——**在 `dbm.sqlite3` 后端下不要边写边让另一个句柄并发读同一文件**。最后 `custom_picklable_values_roundtrip_via_pickle_while_lambdas_cannot_be_pickled_bool=true` 表明值走完整 pickle：模块顶层定义的自定义类实例 `SimplePoint` 往返后类型和字段值都对且是新实例，而 `lambda` 函数作为值存入时抛 pickle 序列化错误（`AttributeError` 或 `pickle.PicklingError`）——值能存自定义对象不代表能存函数闭包！

## 注意事项与适用边界

- 键固定要求是 `str`，自定义类键（如元组键）哪怕可 pickle 也不行（键不走 pickle，直接 `.encode()`）；需要复杂键编码时请自己序列化键为字符串再存。
- 值用 pickle 序列化意味着**读取进程必须能 import 到写入时的自定义类定义**；跨独立进程共享数据时优先存纯 dict/list/int/str 基本类型，避免类路径耦合，且绝不打开不可信来源的 shelve 文件（反序列化 pickle 有风险）。
- 在 Windows 上务必保证所有读写句柄在删除、覆盖或临时目录回收前关闭；使用 `with shelve.open(...) as s:` 是最省心且防泄漏的写法（底层抛异常时也会尝试关闭）。
- 若业务需要多进程并发读写、事务或 SQL 查询，请直接用 Python 3.13 底层同源的 `sqlite3` 模块；`shelve` 适合单写者、低频读写的本地配置与缓存场景。

