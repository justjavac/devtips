---
title: mailbox 的 mbox 与 Maildir 读写差异及避坑
slug: python-mailbox-mbox-maildir-format-storage
summary: mbox 需手动 close 且读回保留大于号前缀，Windows Maildir 写标志位因冒号文件名报 123。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-01'
publishedAt: '2026-09-01'
tags:
- python
- email
- mailbox
- windows
---

用 Python 标准库 `mailbox` 模块在 Windows 上读写本地邮件存档时，`mbox` 单文件格式与 `Maildir` 目录格式并不是一套「换种目录结构」的等价接口：前者句柄不支持 `with`、返回旧式 `mboxMessage`、正文里的 `>From` 原样保留，后者虽然在 Windows 能正常投递和读取邮件，一旦落盘修改已读标志位就会因为文件名里的英文冒号撞上 NTFS 限制而报 `OSError`（`winerror` 为 `123`）。

`mbox` 格式用一个文件顺序存放所有邮件，靠行首精确为 `From ` 的行充当邮件之间的分隔信封。Python 的 `mailbox.mbox` 在打开方式上最不像现代上下文管理器：实例没有 `__enter__` 方法，写 `with mailbox.mbox(...)` 会直接抛 `TypeError`，必须显式调用 `close()`（Windows 下文件句柄不关会让临时目录清理直接报权限占用错误），把操作包在 `try/finally` 里最稳妥。它的 `add` 方法只接收邮件消息一个参数，返回的是 `int` 整数键；默认键查找也有「映射不对称」性格——`get` 查不到返回 `None`，`remove` 删不到却抛 `KeyError`，`discard` 删不到则静默成功。

邮件对象层面的兼容层差异坑过无数照搬现代 `EmailMessage` 教程的人。`mailbox.mbox` 默认 `get` 返回的是继承自经典 `email.message.Message` 的 `mboxMessage`，它没有 `EmailMessage` 上的 `get_content()` 便捷方法，调用即抛 `AttributeError`；而且信封发件人与 `From:` 邮件头是两回事：不给消息设置信封行就 `add` 时，写盘工具方法会自动生成以 `MAILER-DAEMON` 开头并附带当前 GMT 时间串的信封行，读回来 `get_from()` 返回的是去掉 `From ` 前缀后的「发件人加时间」字符串，并不是单纯的邮箱地址。另外 `mb.add` 根本不接受 `from_` 关键字参数，`from_` 只是消息对象 `set_from` 方法的参数名。

`Maildir` 把每封邮件存成独立文件，目录职责分明：`tmp` 放正在写入的临时文件，`new` 放新投递未读邮件，`cur` 放已读邮件，它的键是 `str` 类型。Maildir 规范给邮件加标志位靠把文件名后缀改成 `2,标志` 并在前面加冒号分隔——在 Linux 这是天经地义的重命名，在 Windows NTFS 上冒号是保留给数据流语法的非法文件名字符，Win32 重命名直接拒绝并报系统错误码 `123`（文件名、目录名或卷标语法不正确）。本篇在 Windows Python 3.13.10 上把增删查、信封转义、标志位与 `factory` 工厂函数的真实边界逐条跑实。

## 操作与核心参数

下面核心代码在系统临时目录里分别创建 `mbox` 与 `Maildir` 邮箱，全部句柄都在 `try/finally` 中先 `close()` 再清理目录：演示 `with` 报错、`int` 键与无 `get_content` 方法、`>From` 前缀保留与行级还原、缺失键的读取与删除差异，以及 `Maildir` 在 Windows 改标志位报 `winerror` 为 `123` 后邮箱仍完好可删。

```python
import email.message
import mailbox
import tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as td:
    mp = Path(td) / 'demo.mbox'
    msg = email.message.EmailMessage()
    msg['Subject'], msg['From'] = 'First', 'alice@example.com'
    msg.set_content('Line1\nFrom inside body\nLine3')
    try:
        with mailbox.mbox(str(mp)) as _m:
            pass
        with_err = 'NONE'
    except TypeError:
        with_err = 'TypeError'
    print('with_raises=' + with_err)
    mb = mailbox.mbox(str(mp), create=True)
    try:
        k = mb.add(msg)
        mb.flush()
        got = mb.get(k)
        body = got.get_payload()
        fixed = [ln[1:] if ln.startswith('>From ') else ln for ln in body.splitlines()]
        print(f'key={type(k).__name__} type={type(got).__name__} has_gc={hasattr(got, "get_content")}')
        print(f'gt_kept={">From inside body" in body} restored={fixed == ["Line1", "From inside body", "Line3"]}')
        try:
            mb.remove(999999)
            rm_err = 'NONE'
        except KeyError:
            rm_err = 'KeyError'
        print(f'get_missing_none={mb.get(999999) is None} remove_missing={rm_err} env={got.get_from().split()[0]}')
    finally:
        mb.close()
    md = mailbox.Maildir(str(Path(td) / 'md'), create=True)
    try:
        mk = md.add(msg)
        subs = sorted(p.name for p in (Path(td) / 'md').iterdir() if p.is_dir())
        try:
            md.set_flags(mk, 'S')
            win_err = 'NONE'
        except OSError as e:
            win_err = getattr(e, 'winerror', None)
        intact = len(md) == 1 and 'Line1' in md.get_message(mk).get_payload()
        md.remove(mk)
        print(f'subs={",".join(subs)} key={type(mk).__name__} winerr={win_err} intact={intact} left={len(md)}')
    finally:
        md.close()
```

| 实测行为与跨平台边界 | 作用与返回类型 | 实测行为与跨平台边界 |
|---|---|---|
| `mailbox.mbox(path, create=True)` | 打开或新建 mbox 单文件邮箱，文件存在时追加打开不清空 | 默认 `create` 为 `True` 不会截断旧邮件；实例无 `__enter__`，需 `try/finally` 手动 `close` |
| `mb.add(message)` 与 `mb.get(key)` | `add` 返回 `int` 键，`get` 返回消息对象或缺失时返回 `None` | `add` 只收一个参数（传 `from_` 关键字抛 `TypeError`）；`get` 默认返回 `mboxMessage` |
| `mb.remove(key)` 与 `mb.discard(key)` | 按键删除邮件；`discard` 对不存在的键静默忽略 | `remove` 删除不存在键抛 `KeyError`；删除后原键不再出现在 `keys()` 中 |
| `mb.get_bytes(key, from_=...)` | 返回邮件原始字节；`from_` 参数控制是否含信封分隔行 | `from_` 默认 `False` 剥离首行 `From ` 信封；传 `True` 保留信封行；`get_file` 保留 CRLF 字节 |
| `mboxMessage.get_from()` 与 `get_payload()` | `get_from` 返回信封行去 `From ` 后的内容，`get_payload` 返回正文文本 | 默认信封发件人是 `MAILER-DAEMON` 加时间；正文原 `From ` 行写盘加 `>` 后读回仍保留 `>` |
| `mailbox.Maildir(dirname, create=True)` | 创建或打开含 `cur`、`new`、`tmp` 三个子目录的邮箱 | `add` 返回 `str` 键且新邮件落在 `new/` 下，`cur/` 初始文件数为 0，`tmp` 无残留 |
| `md.set_flags(key, flags)` | 通过修改文件名 `info` 后缀写邮箱级标志位 | Windows NTFS 上因冒号路径报 `OSError` 且 `winerror` 为 `123`；`remove_flag` 仅在该标志已存在时尝试重命名 |

## Windows 本地归档千封导出邮件并标已读的方案

设想你在 Windows 工作站写维护脚本，从邮件客户端导出一批历史 `.eml` 邮件归档到本地，要求脚本先幂等入库（重复运行不能把旧归档清空，也不能在文件被占用时删不干净临时文件），再支持按「已处理/已读」做标记，下次只处理未读邮件；正文中偶尔含有邮件转发讨论原文留下的行首 `From ` 文字，必须保证归档后的正文能正确读取。团队里有人提议直接用 `Maildir` 按 Linux 教程给邮件打 `S` 标志，这恰恰会在 Windows 落盘那一刻翻车。

更稳的 Windows 落地方案是主存档用 `mbox`、标志位走邮件头或外部索引二选一。第一步用 `mb = mailbox.mbox(archive_path, create=True)` 打开单文件归档，紧接着进入 `try:` 并在 `finally:` 里无条件执行 `mb.close()`——`create` 取 `True` 在文件已存在时直接复用而不清空（基础脚本验证重开后 2 封邮件原样保留），想要现代 `EmailMessage` 的 `get_content()` 就在构造函数里传 `factory`，写回调用 `email.message_from_bytes` 配 `email.policy.default` 转换。第二步逐封读取导出的 `.eml` 字节解析成邮件对象后 `mb.add(m)`，记录返回的整数键列表；写入完成后调用 `mb.flush()` 再 `close()`。

第三步处理已读标志：如果不想维护外部状态表，直接利用 `mbox` 原生标志机制——在内存消息对象上调用 `add_flag("R")` 或 `set_flags`（它会把 `R` 写进 `Status` 邮件头，把 `D` 等写进 `X-Status` 邮件头），然后用 `mb[k] = msg` 原位替换该键对应邮件并 `mb.flush()`，下次 `mb.get(k).get_flags()` 就能在 Windows 上稳定读回标志，完全不需要冒号文件名。反过来，如果业务确实必须用 `Maildir` 与外部邮件客户端交互，在 Windows 上只做 `md.get` 或遍历读正文，把「已读键名集合」记录到你自己的 JSON 或 SQLite 索引里，绝不要调用 `md.set_flags` 去重命名带冒号的文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import email.message
import email.policy
import mailbox
import tempfile
from pathlib import Path

ORIG_BODY = 'Line1\nFrom inside body line\nLine3'
EXPECTED_GT_BODY = 'Line1\n>From inside body line\nLine3\n'


@contextlib.contextmanager
def open_mbox(path):
    mb = mailbox.mbox(str(path), create=True)
    try:
        yield mb
    finally:
        mb.close()


@contextlib.contextmanager
def open_maildir(path):
    md = mailbox.Maildir(str(path), create=True)
    try:
        yield md
    finally:
        md.close()


def make_msg(subject, body, sender='alice@example.com'):
    m = email.message.EmailMessage()
    m['Subject'] = subject
    m['From'] = sender
    m['To'] = 'bob@example.com'
    m.set_content(body)
    return m


def c_mbox_no_context_manager_typeerror():
    with tempfile.TemporaryDirectory() as td:
        mp = Path(td) / 'a.mbox'
        mb = mailbox.mbox(str(mp), create=True)
        try:
            no_enter = not hasattr(mb, '__enter__') and hasattr(mb, 'close') and hasattr(mb, 'flush')
        finally:
            mb.close()
        with_err = None
        try:
            with mailbox.mbox(str(mp)) as m:
                pass
        except Exception as e:
            with_err = type(e).__name__
        return no_enter and with_err == 'TypeError'


def c_mbox_add_int_keys_and_len():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'b.mbox') as mb:
            len0 = len(mb)
            k1 = mb.add(make_msg('First', 'one'))
            k2 = mb.add(make_msg('Second', 'two'))
            keys = list(mb.keys())
            return (
                len0 == 0
                and type(k1) is int
                and type(k2) is int
                and len(mb) == 2
                and all(isinstance(k, int) for k in keys)
                and len(set(keys)) == 2
            )


def c_mbox_message_type_no_get_content():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'c.mbox') as mb:
            k1 = mb.add(make_msg('First', ORIG_BODY))
            got = mb.get(k1)
            has_gc = hasattr(got, 'get_content')
            attr_err = False
            try:
                got.get_content()
            except AttributeError:
                attr_err = True
            return (
                type(got) is mailbox.mboxMessage
                and type(got).__name__ == 'mboxMessage'
                and isinstance(got, email.message.Message)
                and not has_gc
                and attr_err
            )


def c_mbox_missing_get_none_remove_keyerror():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'd.mbox') as mb:
            k1 = mb.add(make_msg('First', 'one'))
            k2 = mb.add(make_msg('Second', 'two'))
            get_missing_none = mb.get(999999) is None
            getitem_keyerror = False
            try:
                _ = mb[999999]
            except KeyError:
                getitem_keyerror = True
            discard_ok = mb.discard(999999) is None
            mb.remove(k2)
            after_remove = len(mb) == 1 and k2 not in mb.keys() and k1 in mb.keys()
            remove_again_keyerror = False
            try:
                mb.remove(k2)
            except KeyError:
                remove_again_keyerror = True
            return get_missing_none and getitem_keyerror and discard_ok and after_remove and remove_again_keyerror


def c_mbox_reopen_create_true_persists():
    with tempfile.TemporaryDirectory() as td:
        mp = Path(td) / 'e.mbox'
        mb1 = mailbox.mbox(str(mp), create=True)
        try:
            mb1.add(make_msg('First', 'one'))
            mb1.add(make_msg('Second', 'two'))
            mb1.flush()
        finally:
            mb1.close()
        mb2 = mailbox.mbox(str(mp), create=True)
        try:
            subjects = sorted(m['Subject'] for m in mb2)
            ok = len(mb2) == 2 and subjects == ['First', 'Second']
        finally:
            mb2.close()
        return ok


def c_mbox_envelope_mailer_daemon_and_add_kw():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'f.mbox') as mb:
            k1 = mb.add(make_msg('First', ORIG_BODY))
            got = mb.get(k1)
            gf = got.get_from()
            gu = got.get_unixfrom()
            kw_typeerror = False
            try:
                mb.add(make_msg('X', 'x'), from_='custom@example.com')
            except TypeError:
                kw_typeerror = True
            return (
                type(gf) is str
                and gf.startswith('MAILER-DAEMON ')
                and 'alice@example.com' not in gf
                and gu == 'From ' + gf
                and getattr(got, 'from_', None) is None
                and kw_typeerror
            )


def c_from_escape_kept_in_all_readers():
    with tempfile.TemporaryDirectory() as td:
        mp = Path(td) / 'g.mbox'
        with open_mbox(mp) as mb:
            k1 = mb.add(make_msg('First', ORIG_BODY))
            mb.flush()
            raw = mp.read_bytes()
            got = mb.get(k1)
            p_str = got.get_payload()
            p_bytes = got.get_payload(decode=True)
            modern = email.message_from_bytes(mb.get_bytes(k1), policy=email.policy.default)
            p_modern = modern.get_content()
            restored = [ln[1:] if ln.startswith('>From ') else ln for ln in p_str.splitlines()]
            return (
                raw.startswith(b'From ')
                and b'>From inside body line' in raw
                and p_str == EXPECTED_GT_BODY
                and p_bytes == EXPECTED_GT_BODY.encode('ascii')
                and p_modern == EXPECTED_GT_BODY
                and restored == ['Line1', 'From inside body line', 'Line3']
            )


def c_from_lowercase_and_prefixed_untouched():
    with tempfile.TemporaryDirectory() as td:
        mp = Path(td) / 'h.mbox'
        body = 'from lower\n>From already\nEnd'
        with open_mbox(mp) as mb:
            k1 = mb.add(make_msg('Mix', body))
            mb.flush()
            raw = mp.read_bytes()
            lines = mb.get(k1).get_payload().splitlines()
            return (
                b'\r\nfrom lower\r\n' in raw
                and b'\r\n>From already\r\n' in raw
                and b'>>From' not in raw
                and lines[:2] == ['from lower', '>From already']
            )


def c_maildir_dirs_str_key_new_subdir():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'md'
        with open_maildir(root) as md:
            subs = sorted(p.name for p in root.iterdir() if p.is_dir())
            mk = md.add(make_msg('M1', 'body text one'))
            mm = md.get_message(mk)
            return (
                subs == ['cur', 'new', 'tmp']
                and type(mk) is str
                and len(md) == 1
                and len(list((root / 'new').iterdir())) == 1
                and len(list((root / 'cur').iterdir())) == 0
                and len(list((root / 'tmp').iterdir())) == 0
                and type(mm).__name__ == 'MaildirMessage'
                and mm.get_flags() == ''
                and 'body text one' in mm.get_payload()
            )


def c_maildir_flag_set_winerror_123_recover():
    with tempfile.TemporaryDirectory() as td:
        with open_maildir(Path(td) / 'md2') as md:
            mk = md.add(make_msg('M1', 'body text one'))
            win_set = None
            win_add = None
            try:
                md.set_flags(mk, 'S')
            except OSError as e:
                win_set = (type(e).__name__, getattr(e, 'winerror', None))
            try:
                md.add_flag(mk, 'S')
            except OSError as e:
                win_add = (type(e).__name__, getattr(e, 'winerror', None))
            intact_after_fail = (
                len(md) == 1
                and md.get_message(mk).get_flags() == ''
                and 'body text one' in md.get_message(mk).get_payload()
            )
            md.remove(mk)
            return (
                win_set == ('OSError', 123)
                and win_add == ('OSError', 123)
                and intact_after_fail
                and len(md) == 0
            )


results = [
    ('mbox_no_context_manager_typeerror', c_mbox_no_context_manager_typeerror()),
    ('mbox_add_int_keys_and_len', c_mbox_add_int_keys_and_len()),
    ('mbox_message_type_no_get_content', c_mbox_message_type_no_get_content()),
    ('mbox_missing_get_none_remove_keyerror', c_mbox_missing_get_none_remove_keyerror()),
    ('mbox_reopen_create_true_persists', c_mbox_reopen_create_true_persists()),
    ('mbox_envelope_mailer_daemon_and_add_kw', c_mbox_envelope_mailer_daemon_and_add_kw()),
    ('from_escape_kept_in_all_readers', c_from_escape_kept_in_all_readers()),
    ('from_lowercase_and_prefixed_untouched', c_from_lowercase_and_prefixed_untouched()),
    ('maildir_dirs_str_key_new_subdir', c_maildir_dirs_str_key_new_subdir()),
    ('maildir_flag_set_winerror_123_recover', c_maildir_flag_set_winerror_123_recover()),
]

assert len(results) == 10
assert len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
mbox_no_context_manager_typeerror=true
mbox_add_int_keys_and_len=true
mbox_message_type_no_get_content=true
mbox_missing_get_none_remove_keyerror=true
mbox_reopen_create_true_persists=true
mbox_envelope_mailer_daemon_and_add_kw=true
from_escape_kept_in_all_readers=true
from_lowercase_and_prefixed_untouched=true
maildir_dirs_str_key_new_subdir=true
maildir_flag_set_winerror_123_recover=true
```

![mailbox 的 mbox 与 Maildir 读写差异及避坑 终端实测输出截图](/images/python-mailbox-mbox-maildir-format-storage-output.png)

基础脚本 10 行输出全部以 `=true` 结尾，前 3 行 `mbox_no_context_manager_typeerror=true`、`mbox_add_int_keys_and_len=true` 和 `mbox_message_type_no_get_content=true` 把 `mbox` 对象模型的基础规矩钉死。`mailbox.mbox` 实例的 `hasattr(mb, "__enter__")` 为 `False`，`with` 语句捕获到的异常类型名精确是 `TypeError`（消息为 `mbox` 对象不支持上下文管理协议）；而 `close` 和 `flush` 两个方法都真实存在，所以标准安全写法是手动开 `try/finally`。在空邮箱里第一次 `add` 前 `len(mb)` 为 `0`，连续 `add` 两封后 `len` 变成 `2`，返回的键满足 `type(k) is int` 且所有键都是互不重复的整数。取出的 `mb.get(k)` 精确类型是 `mailbox.mboxMessage`（`type(got) is mailbox.mboxMessage` 为真，也是 `email.message.Message` 子类），`hasattr(got, "get_content")` 为 `False`，真正调用 `got.get_content()` 抛 `AttributeError`——这就是 `EmailMessage` 与 `mailbox` 默认兼容层类型之间的断层。

接下来 4 行讲键操作对称性、幂等重开、信封发件人和 `>From` 转义。`mbox_missing_get_none_remove_keyerror=true` 对不存在的整数键 `999999` 验证三种访问方式：`mb.get(999999)` 返回 `None`、`mb[999999]`（下标 `__getitem__`）抛 `KeyError`、`mb.discard(999999)` 返回 `None` 不报错；再 `mb.remove(k2)` 删除第 2 封后长度减 1 且 `k2` 不在 `keys()` 里，对同一个键再 `remove` 一次就抛 `KeyError`。`mbox_reopen_create_true_persists=true` 把句柄关掉后重新 `mailbox.mbox(path, create=True)` 打开原路径，邮箱里 2 封邮件完好保留、`Subject` 集合仍是 `First` 与 `Second`——`create` 取 `True` 是「不存在才创建」，不是清空重写。`mbox_envelope_mailer_daemon_and_add_kw=true` 验证不给消息设置信封行直接 `add` 时，磁盘首行是 `From MAILER-DAEMON` 加 GMT 时间，读回 `get_from()` 返回以 `MAILER-DAEMON ` 开头且不含 `From:` 头里 `alice@example.com` 的字符串，`get_unixfrom()` 恰好等于 `From ` 加上 `get_from()`，对象上不存在 `from_` 属性（`getattr(got, "from_", None)` 为 `None`），给 `mb.add` 传 `from_` 关键字参数直接抛 `TypeError`。

`from_escape_kept_in_all_readers=true` 与 `from_lowercase_and_prefixed_untouched=true` 这两行是 mbox 正文转义最容易被文章讲错的地方，我们的实测结果比「会自动去前缀」的传闻更具体。写盘时 CPython 的 `_dump_message` 调用带 `mangle_from_` 取 `True` 的参数 的 `email.generator.BytesGenerator`：凡是行首精确匹配大写 `From ` 的行，前面会被加上一个 `>` 写到磁盘上（所以原始文件字节里同时含开头的 `From ` 信封行与转义后的 `>From inside body line`，而 `mailbox.linesep` 在本机是 `b"\r\n"`）。但读回时 `_mboxMMDF.get_message` 只做了一件事——把行分隔符替换回 `b"\n"` 后交给 `mboxMessage`，源码里没有任何去掉 `>` 的反变换。于是三条读路径全部原样带回 `>`：`get_payload()` 精确等于 字符串 Line1 换行 >From inside body line 换行 Line3 再换行，`get_payload(decode=True)` 精确等于对应字节串，用 `email.message_from_bytes(mb.get_bytes(k), policy=email.policy.default)` 转现代 `EmailMessage` 再 `get_content()` 结果仍然带 `>`。做行级还原（只剥离开头为 `>From ` 的行的第一个 `>`）后按行拆分能精确还原 三个元素依次为 `Line1`、`From inside body line`、`Line3` 的列表。`from_lowercase_and_prefixed_untouched=true` 补充两个边界：小写 `from lower` 不在行首大写 `From ` 规则内，磁盘原样不动；已经以 `>From already` 开头的行也不会被二次转义成 `>>From`。

最后两行对比 `Maildir` 在 Windows 的「能用一半」现状。`maildir_dirs_str_key_new_subdir=true` 显示 `mailbox.Maildir(..., create=True)` 自动建好排序后精确为 `cur`、`new`、`tmp` 三个名字组成的列表 的三个目录；`md.add(msg)` 返回 `str` 键（与 mbox 的整数键截然不同），邮箱长度变为 `1`，新邮件文件落在 `new/` 目录（文件数 `1`），`cur/` 和 `tmp/` 文件数都为 `0`（`tmp` 只是原子落盘前的临时暂存目录，写完即改名移走）。`md.get_message(mk)` 返回类型名为 `MaildirMessage` 的实例，初始 `get_flags()` 为空字符串，`get_payload()` 里能读到 `body text one`。`maildir_flag_set_winerror_123_recover=true` 则现场复现 Windows 特有限制：调用邮箱级 `md.set_flags(mk, "S")` 和 `md.add_flag(mk, "S")` 都抛 `type(e).__name__` 为 `OSError` 且 `getattr(e, "winerror", None)` 精确等于 `123` 的异常；失败之后邮箱完全没有损坏——`len(md)` 仍为 `1`、磁盘读出的 `get_flags()` 仍是空串、正文照样能读，紧接着执行 `md.remove(mk)` 删除成功，删除后 `len(md)` 变为 `0`。根因是 `Maildir.set_flags` 把 `flags` 拼成 `2,S` 交给 `set_info`，而后者要重命名成带英文冒号的后缀 `原文件名:2,S`，NTFS 拒绝带冒号的文件名。

## 常见报错与排查对照

下面这张排查表汇总了在 Windows Python 3.13.10 上用 `mailbox` 处理 `mbox` 与 `Maildir` 最常见的报错与看似异常的现象。排查时先分清「邮箱对象级 API」「消息对象级 API」和「底层磁盘文件布局」三层，很多跨平台教程里的写法混用了这三层。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 不支持上下文管理协议 | 直接对 `mailbox.mbox` 实例使用 `with ... as m` 语法 | 改用 `mb = mailbox.mbox(...)` 配合 `try` 与 `finally: mb.close()` 显式关闭句柄 |
| `AttributeError` 无 `get_content` 方法 | 默认 `get` 返回旧式 `mboxMessage`，不是新式 `EmailMessage` | 改用 `get_payload` 读正文，或用 `email.message_from_bytes` 转换，或构造时传 `factory` |
| `KeyError` 删除时报错但读取不报错 | 对不存在键调用了 `remove` 或下标索引（它们会抛 `KeyError`） | 先用 `k in mb` 判断或 `try/except KeyError` 兜底，读取改用返回 `None` 的 `get` |
| 正文里莫名多出 `>` 字符前缀 | mbox 写盘把行首 `From ` 转义成 `>From `，读回时 Python 不剥离该前缀 | 业务确实需要原始行文本时按行处理 `>From ` 前缀，注意原本就带 `>` 的行无法区分 |
| 清理临时目录报 `PermissionError` 占用 | Windows 上 `mbox` 文件句柄未 `close` 就被垃圾回收或继续删文件 | 严格在 `try/finally` 里调用 `close()`，确认关闭后再退出临时目录上下文 |
| `OSError` 且 `winerror` 为 `123` | Windows NTFS 不允许文件名含英文冒号，`Maildir` 改标志触发重命名 | Windows 下避免对 `Maildir` 写标志位，改用外部索引记录已读键或用 `mbox` 头标志 |
| `get_from()` 返回值不是发件人邮箱 | 把信封 `From ` 行内容与 `From:` 邮件头混为一谈，且默认信封是 `MAILER-DAEMON` 加时间 | 读发件人邮件头用 `got["From"]`；读信封行知悉 `get_from` 含地址与时间两部分 |

## 标志位持久化、工厂函数与信封字符串深测

进阶脚本继续深挖四块源码级行为：`mbox` 的 `factory` 与 `get_message` 取值路径差异、`get_bytes` 的 `from_` 开关、信封 `_from` 与 `_unixfrom` 两个字段的独立性、`Status`/`X-Status` 头标志落盘，以及 `>From` 非一一对应的碰撞实证和 `Maildir` 内存标志修改、空标志位写入、`set_flags` 字符排序细节。

```python
import contextlib
import email.message
import email.policy
import mailbox
import tempfile
from pathlib import Path


def modern_factory(f):
    return email.message_from_bytes(f.read(), policy=email.policy.default)


@contextlib.contextmanager
def open_mbox(path, factory=None):
    mb = mailbox.mbox(str(path), factory=factory, create=True)
    try:
        yield mb
    finally:
        mb.close()


@contextlib.contextmanager
def open_maildir(path, factory=None):
    md = mailbox.Maildir(str(path), factory=factory, create=True)
    try:
        yield md
    finally:
        md.close()


def make_msg(subject, body, sender='alice@example.com'):
    m = email.message.EmailMessage()
    m['Subject'] = subject
    m['From'] = sender
    m['To'] = 'bob@example.com'
    m.set_content(body)
    return m


def c_mbox_factory_email_message_and_get_bytes():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'a.mbox', factory=modern_factory) as mb:
            k = mb.add(make_msg('Modern', 'modern body line'))
            via_get = mb.get(k)
            via_item = mb[k]
            via_gm = mb.get_message(k)
            b_def = mb.get_bytes(k)
            b_from = mb.get_bytes(k, from_=True)
            s_def = mb.get_string(k)
            return (
                type(via_get).__name__ == 'EmailMessage'
                and type(via_item).__name__ == 'EmailMessage'
                and hasattr(via_get, 'get_content')
                and 'modern body line' in via_get.get_content()
                and type(via_gm).__name__ == 'mboxMessage'
                and not b_def.startswith(b'From ')
                and b_from.startswith(b'From MAILER-DAEMON ')
                and isinstance(s_def, str)
                and not s_def.startswith('From ')
            )


def c_custom_unixfrom_and_set_from_independent():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'b.mbox') as mb:
            msg = make_msg('Env', 'body')
            msg.set_unixfrom('From alice@example.com 1700000000')
            k = mb.add(msg)
            g = mb.get(k)
            ok_init = g.get_from() == 'alice@example.com 1700000000' and g.get_unixfrom() == 'From alice@example.com 1700000000'
            g.set_from('bob@example.com')
            ok_after_sf = g.get_from() == 'bob@example.com' and g.get_unixfrom() == 'From alice@example.com 1700000000'
            g.set_unixfrom('From carol@example.com 123')
            ok_after_su = g.get_from() == 'bob@example.com' and g.get_unixfrom() == 'From carol@example.com 123'
            return ok_init and ok_after_sf and ok_after_su


def c_mbox_status_header_flags_persist():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'c.mbox') as mb:
            no_mbox_set_flags = not hasattr(mb, 'set_flags') and not hasattr(mb, 'replace')
            k = mb.add(make_msg('Flag', 'flag body'))
            g = mb.get(k)
            init_empty = g.get_flags() == ''
            g.set_flags('RD')
            mem_ok = g.get_flags() == 'RD' and g.get('Status') == 'R' and g.get('X-Status') == 'D'
            mb[k] = g
            mb.flush()
            g2 = mb.get(k)
            persist_ok = g2.get_flags() == 'RD' and list(mb.keys()) == [k] and len(mb) == 1
            return no_mbox_set_flags and init_empty and mem_ok and persist_ok


def c_gtfrom_non_injective_collision():
    with tempfile.TemporaryDirectory() as td:
        with open_mbox(Path(td) / 'd.mbox') as mb:
            ma = make_msg('A', 'From shared\nend')
            mb_body_b = '>From shared\nend'
            m_b = email.message.EmailMessage()
            m_b['Subject'] = 'B'
            m_b.set_content(mb_body_b)
            orig_differ = ma.get_payload() != m_b.get_payload()
            ka = mb.add(ma)
            kb = mb.add(m_b)
            pa = mb.get(ka).get_payload()
            pb = mb.get(kb).get_payload()
            return (
                orig_differ
                and pa == pb
                and pa.splitlines() == ['>From shared', 'end']
            )


def c_maildir_memory_flag_vs_disk_and_writeback():
    with tempfile.TemporaryDirectory() as td:
        with open_maildir(Path(td) / 'md') as md:
            mk = md.add(make_msg('M1', 'body text one'))
            mm = md.get_message(mk)
            r_set = mm.set_flags('S')
            f_s = mm.get_flags()
            r_add = mm.add_flag('R')
            f_rs = mm.get_flags()
            info_rs = mm.get_info()
            disk_still_empty = md.get_message(mk).get_flags() == '' and md.get_message(mk) is not mm
            flush_ret = md.flush()
            disk_after_flush = md.get_message(mk).get_flags() == ''
            wb_win123 = False
            try:
                md[mk] = mm
            except OSError as e:
                wb_win123 = type(e).__name__ == 'OSError' and getattr(e, 'winerror', None) == 123
            intact = len(md) == 1 and 'body text one' in md.get_message(mk).get_payload()
            md.remove(mk)
            return (
                r_set is None
                and r_add is None
                and f_s == 'S'
                and f_rs == 'RS'
                and info_rs == '2,RS'
                and disk_still_empty
                and flush_ret is None
                and disk_after_flush
                and wb_win123
                and intact
                and len(md) == 0
            )


def c_maildir_flag_edge_cases_and_sorting():
    with tempfile.TemporaryDirectory() as td:
        with open_maildir(Path(td) / 'md2') as md:
            mk = md.add(make_msg('M1', 'body text one'))
            empty_set_win123 = False
            try:
                md.set_flags(mk, '')
            except OSError as e:
                empty_set_win123 = getattr(e, 'winerror', None) == 123
            rm_absent_ok = md.remove_flag(mk, 'S') is None
            read_only_getters = md.get_flags(mk) == '' and md.get_info(mk) == ''

            m1 = mailbox.MaildirMessage()
            m1.set_flags('SSR')
            dup_sort = m1.get_flags() == 'RSS' and m1.get_info() == '2,RSS'

            m2 = mailbox.MaildirMessage()
            m2.set_flags('S')
            m2.add_flag('R')
            m2.add_flag('S')
            dedup_add = m2.get_flags() == 'RS'

            m3 = mailbox.MaildirMessage()
            m3.set_info('plain')
            plain_info = m3.get_flags() == ''
            return empty_set_win123 and rm_absent_ok and read_only_getters and dup_sort and dedup_add and plain_info


def c_maildir_factory_modern_message_get():
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / 'mdf'
        with open_maildir(root, factory=modern_factory) as md:
            mk = md.add(make_msg('F1', 'maildir modern body'))
            via_get = md.get(mk)
            via_item = md[mk]
            gm_attr_err = False
            try:
                md.get_message(mk)
            except AttributeError as e:
                gm_attr_err = 'set_subdir' in str(e)
            return (
                type(via_get).__name__ == 'EmailMessage'
                and type(via_item).__name__ == 'EmailMessage'
                and hasattr(via_get, 'get_content')
                and 'maildir modern body' in via_get.get_content()
                and gm_attr_err
                and md.get_flags(mk) == ''
                and len(list((root / 'new').iterdir())) == 1
                and len(list((root / 'cur').iterdir())) == 0
            )


def c_maildir_contains_file_bytes_iteration():
    with tempfile.TemporaryDirectory() as td:
        with open_maildir(Path(td) / 'md3') as md:
            mk = md.add(make_msg('Iter', 'iter body content'))
            in_md = mk in md
            keys_list = md.keys()
            it_list = list(md)
            with contextlib.closing(md.get_file(mk)) as f:
                f_bytes = f.read()
            b_bytes = md.get_bytes(mk)
            s_str = md.get_string(mk)
            return (
                in_md
                and keys_list == [mk]
                and len(it_list) == 1
                and it_list[0]['Subject'] == 'Iter'
                and isinstance(f_bytes, bytes)
                and f_bytes.replace(b'\r\n', b'\n') == b_bytes
                and b'\r\n' in f_bytes
                and b'\r' not in b_bytes
                and type(it_list[0]).__name__ == 'MaildirMessage'
                and b'iter body content' in b_bytes
                and isinstance(s_str, str)
                and 'Subject: Iter' in s_str
            )


def c_mbox_iter_file_and_flush_semantics():
    with tempfile.TemporaryDirectory() as td:
        mp = Path(td) / 'e.mbox'
        with open_mbox(mp) as mb:
            mb.add(make_msg('S1', 'body one'))
            mb.add(make_msg('S2', 'body two'))
            flush_ret = mb.flush()
            with contextlib.closing(mb.get_file(0)) as f:
                f0 = f.read()
            b0 = mb.get_bytes(0)
            subjects_iter = sorted(m['Subject'] for m in mb)
            return (
                flush_ret is None
                and mp.stat().st_size > 0
                and isinstance(f0, bytes)
                and f0.replace(b'\r\n', b'\n') == b0
                and b'\r' not in b0
                and subjects_iter == ['S1', 'S2']
                and type(iter(mb)).__name__ == 'generator'
            )


def c_maildir_missing_get_remove_discard():
    with tempfile.TemporaryDirectory() as td:
        with open_maildir(Path(td) / 'md4') as md:
            get_missing = md.get('no_such_key_001') is None
            remove_keyerror = False
            try:
                md.remove('no_such_key_001')
            except KeyError:
                remove_keyerror = True
            discard_ok = md.discard('no_such_key_001') is None
            return get_missing and remove_keyerror and discard_ok and len(md) == 0


results = [
    ('mbox_factory_email_message_and_get_bytes', c_mbox_factory_email_message_and_get_bytes()),
    ('custom_unixfrom_and_set_from_independent', c_custom_unixfrom_and_set_from_independent()),
    ('mbox_status_header_flags_persist', c_mbox_status_header_flags_persist()),
    ('gtfrom_non_injective_collision', c_gtfrom_non_injective_collision()),
    ('maildir_memory_flag_vs_disk_and_writeback', c_maildir_memory_flag_vs_disk_and_writeback()),
    ('maildir_flag_edge_cases_and_sorting', c_maildir_flag_edge_cases_and_sorting()),
    ('maildir_factory_modern_message_get', c_maildir_factory_modern_message_get()),
    ('maildir_contains_file_bytes_iteration', c_maildir_contains_file_bytes_iteration()),
    ('mbox_iter_file_and_flush_semantics', c_mbox_iter_file_and_flush_semantics()),
    ('maildir_missing_get_remove_discard', c_maildir_missing_get_remove_discard()),
]

assert len(results) == 10
assert len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mbox_factory_email_message_and_get_bytes=true
custom_unixfrom_and_set_from_independent=true
mbox_status_header_flags_persist=true
gtfrom_non_injective_collision=true
maildir_memory_flag_vs_disk_and_writeback=true
maildir_flag_edge_cases_and_sorting=true
maildir_factory_modern_message_get=true
maildir_contains_file_bytes_iteration=true
mbox_iter_file_and_flush_semantics=true
maildir_missing_get_remove_discard=true
```

前两行解决「怎样优雅拿到现代 `EmailMessage`」和「信封字符串到底存哪了」。`mbox_factory_email_message_and_get_bytes=true` 在构造 `mbox` 时传入 `factory`（用 `email.message_from_bytes(f.read(), policy=email.policy.default)` 把文件对象转成现代邮件）：此时 `mb.get(k)` 和下标 `mb[k]` 返回的精确类型名都是 `EmailMessage`，具备 `get_content()` 且正文正确读出；但如果改调 `mb.get_message(k)`，返回的却仍是 `mboxMessage`——因为 `Mailbox.__getitem__` 在检测到 `self._factory` 非空时走 `get_file` 加工厂函数分支（自动关闭文件句柄），而 `_mboxMMDF.get_message` 直接用内部的 `self._message_factory` 构造消息对象绕过了 `factory`。同一行还验证了 `mb.get_bytes(k)` 默认剥离首行信封（字节不以 `From ` 开头），而 `mb.get_bytes(k, from_=True)` 保留了以 `From MAILER-DAEMON ` 开头的信封行，`get_string(k)` 默认同样不带信封行。`custom_unixfrom_and_set_from_independent=true` 演示怎样写入确定不含动态时间的自定义信封：在 `mb.add(msg)` 之前给 `EmailMessage` 调用 `msg.set_unixfrom`（源码 `_install_message` 对 `email.message.Message` 正是读取 `message.get_unixfrom()` 作为信封行来源），写入 `From alice@example.com 1700000000` 后读回 `get_from()` 精确等于去掉前 5 个字符的 `alice@example.com 1700000000`。更微妙的是消息对象内部把两者分开存：`set_from` 只改 `_from` 字段、`set_unixfrom` 只改 `_unixfrom` 字段——调用 `g.set_from` 后 `get_from` 变了但 `get_unixfrom` 还是原值，接着调 `g.set_unixfrom` 后 `get_unixfrom` 变了而 `get_from` 仍停在中间值（从磁盘 `get_message` 重新读出时才会由文件首行把两个字段重新同步）。

接下来两行给出 Windows 可用的标志位方案与 `>From` 的数学级碰撞铁证。`mbox_status_header_flags_persist=true` 先断言 `mbox` 没有邮箱级 `set_flags` 方法也没有 `replace` 方法（原位替换用 `mb[k] = g`），随后对刚读出的 `mboxMessage` 初始 `get_flags()` 为空串调用 `g.set_flags("RD")`：内存里 `get_flags()` 立刻变成 `RD`，而且 `g.get("Status")` 精确为 `R`、`g.get("X-Status")` 精确为 `D`（`_mboxMMDFMessage.set_flags` 把 `R`、`O` 放进 `Status` 头，把 `D`、`F`、`A` 等其余字符放进 `X-Status` 头）。再执行 `mb[k] = g` 和 `mb.flush()`，重新 `mb.get(k)` 读出的 `get_flags()` 依然是 `RD`，键列表没有变化——因为 `mbox` 的标志位存在邮件头文字里，根本不涉及文件名冒号重命名，在 Windows 上完整可用！`gtfrom_non_injective_collision=true` 构造两封原始正文不同的邮件：一封正文首行是 `From shared`，另一封正文首行本来就是 `>From shared`。写入前 `get_payload()` 确实不同；经过 mbox 落盘再读回后，两封邮件的 `get_payload()` 字符串完全相等，行列表都是 由 `>From shared` 与 `end` 组成的两行列表——因为 `>From shared` 原样写入，`From shared` 也被转义成 `>From shared`，两者坍缩成同一份字节。这就是为什么简单的「所有 `>From ` 行去掉 `>`」无法同时无损还原两种输入。

后两行半聚焦 `Maildir` 标志位的「内存修改」与「落盘重命名」之间的鸿沟。`maildir_memory_flag_vs_disk_and_writeback=true` 对 `md.get_message(mk)` 返回的 `MaildirMessage` 实例调用 `mm.set_flags("S")` 和 `mm.add_flag("R")`：两个方法返回值都是 `None` 不报错，对象自身的 `get_flags()` 依次变成 `S` 和 `RS`，`get_info()` 变成 `2,RS`；但同一时刻再从磁盘 `md.get_message(mk)` 读取，`get_flags()` 仍然是空字符串，并且新读出的对象与旧 `mm` 不是同一个对象（`is` 判断为假，默认每次都重新实例化），哪怕调用 `md.flush()`（返回 `None`）磁盘标志位也不会变。如果接着尝试通过下标写回 `md[mk] = mm`，`Maildir.__setitem__` 会走 `add` 逻辑给文件名拼上 `:2,RS` 后缀，于是同样抛 `OSError` 且 `winerror` 精确为 `123`；此时邮箱依旧完好（长度 `1`、正文 `body text one` 完整可读），`md.remove(mk)` 仍能正常清空邮箱。`maildir_flag_edge_cases_and_sorting=true` 还挖出三个不看源码很难猜到的边角：第一，`md.set_flags(mk, "")` 传空标志字符串也会抛 `winerror` 为 `123` 的 `OSError`——因为 `Maildir.set_flags` 无条件拼出 `2,` 作为 `info` 传给 `set_info`，而 `2,` 是非空字符串会让 `set_info` 拼出 `:2,` 冒号路径去重命名；第二，`md.remove_flag(mk, "S")` 在邮件当前没有任何标志位时正常返回 `None` 不抛错，因为 `Maildir.remove_flag` 开头有 `if self.get_flags(key):` 判断，当前标志为空串时直接跳过了 `set_flags` 和重命名；第三，`md.get_flags(mk)` 与 `md.get_info(mk)` 只是读取现有文件名的后缀，返回空字符串且不碰磁盘。该测试同时验证了 `MaildirMessage.set_flags("SSR")` 只做字符 `sorted` 不去重，得到 `RSS`（`info` 为 `2,RSS`），而 `add_flag` 内部用 `set` 集合合并去重，连续 `add_flag` 后得到干净的 `RS`，并且当 `set_info` 设置非 `2,` 开头的普通字符串时 `get_flags()` 返回空串。

最后四行把日常遍历、字节接口与缺失键行为补齐成完整工具箱。`maildir_factory_modern_message_get=true` 验证给 `Maildir` 传返回 `EmailMessage` 的 `factory` 时，同样是 `md.get(mk)` 和 `md[mk]` 正常拿到带 `get_content()` 的现代邮件（邮件文件仍留在 `new/` 下、`cur/` 为空，`md.get_flags(mk)` 读文件名得空串），但调用 `md.get_message(mk)` 会抛 `AttributeError` 且消息包含 `set_subdir`——源码 `Maildir.get_message` 在拿到 `self._factory(f)` 的结果后无条件调用 `msg.set_subdir(subdir)` 和 `set_date`，普通 `EmailMessage` 没有这个方法，所以用了非 `MaildirMessage` 的 `factory` 就别混调 `get_message`。`maildir_contains_file_bytes_iteration=true` 和 `mbox_iter_file_and_flush_semantics=true` 验证了底层字节接口与文本接口的换行差异：`mk in md` 成员判断、`md.keys()`、`list(md)` 遍历（产出 `MaildirMessage`，`Subject` 正确）和 mbox 的 `for m in mb` 遍历（`iter(mb)` 类型名是 `generator`）都正常，`mb.flush()` 返回 `None` 且磁盘文件大小大于 0；关键差异在 `get_file(k).read()` 与 `get_bytes(k)` 的字节内容——前者读原始磁盘字节保留 `\r\n`（类型名分别为 `_ProxyFile` 或 `_PartialFile`，用 `contextlib.closing` 包裹确保关闭），后者在返回前把 `b"\r\n"` 全部替换成 `b"\n"`（长度相差的正是那些 `\r` 回车字符字节，把前者做同样替换后两者逐字节相等），用 `get_string(k)` 则直接拿到干净的 `str`。`maildir_missing_get_remove_discard=true` 收尾确认 `Maildir` 的缺失键语义与 `mbox` 一致：`get` 返回 `None`、`remove` 抛 `KeyError`、`discard` 静默返回 `None` 且邮箱长度保持 `0`。

## 注意事项与适用边界

- `mailbox.mbox` 不支持 `with`，Windows 下未关闭句柄会阻塞删文件；所有邮箱实例都要在 `try/finally` 里 `close()`。
- `>From` 写盘加前缀而读回不剥离，原本以 `>From ` 开头的行也不会二次转义；逐字节归档请保存原始字节，别盲目去 `>`。
- Windows NTFS 下对 `Maildir` 写标志位会重命名成带冒号的文件名并报 `OSError`（`winerror` 为 `123`），已读状态请存外部索引。
- `get_from()` 返回信封行去掉 `From ` 后的发件人与时间文本而非纯邮箱地址；指定信封请在 `add` 前调消息的 `set_unixfrom`。

