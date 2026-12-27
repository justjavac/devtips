---
title: shutil 权限时间同步与磁盘容量和所有权实测
slug: python-shutil-copystat-copymode-disk-usage-chown
summary: 实测 copymode/copystat 元数据分层、disk_usage 结构错误码与 chown 账户解析顺序。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-07'
publishedAt: '2026-08-07'
tags:
- python
- shutil
- metadata
- filesystem
---

本文在 Windows 临时目录中实测 `shutil` 的 `copymode`、`copystat`、`disk_usage` 与 `chown`，理清权限、时间戳、字节内容与账户解析各自的真实边界。

很多脚本把文件元数据当成一个不可分割的整体，结果该保留的修改时间没保住，或者只调了一个看似会复制状态的函数却忘了同步字节内容。`shutil` 的底层函数其实有清晰的分层：`copymode` 只处理权限模式，`copystat` 处理权限与 stat 时间戳但绝不碰文件内容，`copyfile` 只搬运字节，`copy2` 才是先搬运字节再调 `copystat` 的组合。理解这条分层链，比死记每个函数的中文译名更能避免线上事故。实测中 `copymode` 和 `copystat` 的返回值都是 `None`，而且两者的签名里 `follow_symlinks` 都是仅关键字参数，多传一个位置参数就会直接抛 `TypeError`。

时间戳与权限测试在 Windows NTFS 上还有两个容易被忽略的细节。第一，NTFS 的时间戳精度是 100 纳秒，测试固定时间戳时选取 1000 纳秒整数倍的数值（如 `1700000000123000000` 与 `1700000000456000000`）可以保证 `os.utime` 写入纳秒值和 `os.stat` 读回 `st_atime_ns` 与 `st_mtime_ns` 完全无损相等，不会差出几十或几百纳秒。第二，读取目标文件字节本身可能触发访问时间刷新，写基线断言时应先读字节再取基准 `stat`，避免把测试代码自身的读取误判为被测函数的副作用。另外 Windows 上 `os.chmod` 的只读标志通过写权限位体现，实测源文件设为八进制 `0o444` 后 `os.access` 检查写权限稳定返回 `False`，复制只读权限到目标后目标同样变为不可写。

`disk_usage` 和 `chown` 则展示了跨平台标准库在 Windows 上的两套真实面孔。`disk_usage` 返回的是名为 `usage` 的三元命名元组，接受字符串、`pathlib.Path` 和 `bytes` 三种路径形式；它的 `used` 与 `free` 随后台写盘实时波动，自动化断言只能检查结构和健全不变量，绝不能把两次调用的剩余字节数写死相等。`chown` 在 Windows 上也不是网上常说的「一律抛 `NotImplementedError`」：两个账户参数都不给时抛 `ValueError`，传不存在的用户名或组名时抛 `LookupError`，而且连目标文件都不存在时也先抛 `LookupError`。本文全程只用确定不存在的虚构账户名测试失败分支，绝不传真实用户名，也绝不会修改任何文件的所有者。关于 `follow_symlinks` 参数还要说明本文边界：签名里默认值为 True，但本篇所有断言都针对普通文件上的关键字传参形式，没有创建符号链接去测跟随开关——在 Windows 上创建符号链接常需要管理员权限或开发者模式，跨机器复现容易引入环境差异，因此正文只把签名事实和关键字调用行为讲清楚，不编造未实测的软链接分支结论。

## 操作与核心参数

下面这段核心代码在随机临时目录里一次演示四个函数族的边界：`copymode` 同步只读权限却保留目标原有字节与修改时间，`copystat` 额外把访问时间和修改时间都同步到固定纳秒值但仍不复制内容，`copyfile` 与 `copy2` 对新目标修改时间的处理差异，以及 `disk_usage` 的元组结构、字节与 Path 路径总容量一致性和不存在路径的双错误码。最后三行用安全失败分支展示 `chown` 的异常类型序列。

运行时请重点看 `copymode_mode_only=True` 与 `copystat_stat_not_bytes=True` 这两行：它们同时为 True 说明两种 stat 类函数都不会改动目标文件字节。再看 `du_errno_winerror=True`，它验证的是 `errno` 等于 2 而 `winerror` 等于 3。代码没有打印任何实时剩余空间字节数或临时目录绝对路径，结束时 `tempdir_cleaned=True` 表示临时目录连同只读文件都已恢复权限并清理干净。

```python
import inspect
import os
import shutil
import sys
import tempfile
from pathlib import Path
sys.stdout.reconfigure(newline='\n')
fa, fm = 1700000000123000000, 1700000000456000000
def chown_err(fn):
    try:
        fn()
        return 'NO_ERR'
    except Exception as e:
        return type(e).__name__
print('sig_cm=' + str(inspect.signature(shutil.copymode)) + ' | ' + 'sig_cs=' + str(inspect.signature(shutil.copystat)))
with tempfile.TemporaryDirectory() as td:
    src, dst = Path(td) / 'src.txt', Path(td) / 'dst.txt'
    try:
        src.write_bytes(b'alpha_bytes'); dst.write_bytes(b'beta_existing_bytes')
        os.utime(src, ns=(fa, fm))
        os.utime(dst, ns=(fa + 10**9, fm + 2 * 10**9))
        os.chmod(src, 0o444)
        r_cm = shutil.copymode(src, dst)
        cm_ok = r_cm is None and not os.access(dst, os.W_OK) and dst.read_bytes() == b'beta_existing_bytes' and os.stat(dst).st_mtime_ns == fm + 2 * 10**9
        print('copymode_mode_only=' + str(cm_ok))
        os.chmod(src, 0o666); os.chmod(dst, 0o666)
        r_cs = shutil.copystat(src, dst)
        cs_ok = r_cs is None and os.stat(dst).st_atime_ns == os.stat(src).st_atime_ns == fa and os.stat(dst).st_mtime_ns == fm and dst.read_bytes() == b'beta_existing_bytes'
        print('copystat_stat_not_bytes=' + str(cs_ok))
        p_cf, p_c2 = Path(td) / 'cf.txt', Path(td) / 'c2.txt'
        shutil.copyfile(src, p_cf)
        shutil.copy2(src, p_c2)
        print('copyfile_diff_copy2_eq_mtime=' + str(os.stat(p_cf).st_mtime_ns != fm and os.stat(p_c2).st_mtime_ns == fm))
        du_b, du_p = shutil.disk_usage(os.fsencode(td)), shutil.disk_usage(Path(td))
        du_ok = du_b._fields == ('total', 'used', 'free') and len(du_b) == 3 and all(type(v) is int for v in du_b) and du_b.total > 0 and du_b.used >= 0 and du_b.free > 0 and du_b.total == du_p.total
        print('disk_usage_invariants=' + str(du_ok))
        try:
            shutil.disk_usage(os.path.join(td, 'missing_dir_zz'))
            print('du_missing_codes=False')
        except FileNotFoundError as e:
            print('du_errno_winerror=' + str((e.errno, e.winerror) == (2, 3)))
        print('chown_none=' + chown_err(lambda: shutil.chown(dst, user=None, group=None)))
        print('chown_bad_user=' + chown_err(lambda: shutil.chown(dst, user='someuser')))
        print('chown_missing_file_bad_user=' + chown_err(lambda: shutil.chown(os.path.join(td, 'no_f.txt'), user='u')))
    finally:
        [os.chmod(os.path.join(td, n), 0o666) for n in os.listdir(td)]
print('tempdir_cleaned=' + str(not os.path.exists(td)))
```

| 本机实测结果与边界 | 参数与默认行为 | 本机实测结果与边界 |
|---|---|---|
| `shutil.copymode` | 参数为 src 与 dst，`follow_symlinks` 为仅关键字参数且默认 True | 返回 `None`；目标写权限跟随源变只读，字节内容、atime 与 mtime 均不变 |
| `shutil.copystat` | 参数为 src 与 dst，`follow_symlinks` 仅关键字；同步 stat 元数据 | 返回 `None`；目标访问与修改时间都精确同步源值，但字节内容仍不复制 |
| `shutil.copyfile` 对照 | 只把源文件字节写入新目标或覆盖已有目标文件 | 内容相等，但目标 `st_mtime_ns` 是本次复制的新时间，不等于源固定旧时间 |
| `shutil.copy2` 对照 | 内部先 `copyfile` 搬运字节再调用 `copystat` 补齐元数据 | 内容与源一致且 `st_mtime_ns` 等于源；覆盖长目标会截断并带回只读权限 |
| `shutil.disk_usage` | 参数为 path，返回三元命名元组 `usage`，含 total、used、free | 接受字符串、`Path`、`bytes`、盘符根与相对路径；同卷 `total` 相等且元素全 `int` |
| `shutil.chown` | 参数 path、user、group，`dir_fd` 与 `follow_symlinks` 仅关键字 | 两账户皆空抛 `ValueError`；不存在的用户或组名抛 `LookupError` 而非未实现错误 |
| 账户解析先后顺序 | `chown` 先解析账户名或组名得到 SID，再处理目标文件安全属性 | 目标文件不存在而用户名为虚构值时仍先抛 `LookupError`，不抛文件不存在错 |
| 测试安全与精度约定 | 固定时间戳取 1000 纳秒整数倍；只读文件退出前恢复可写权限 | 消除 100 纳秒刻度舍入差；防止 Windows 只读属性阻碍临时目录删除 |

## 构建脚本里同步文件权限与排查磁盘容量边界

假设你在维护一个 Windows 桌面应用的离线打包流水线：构建产物先由编译器输出到临时工作区，随后复制到发布暂存目录，部分第三方工具文件会被标记为只读模板。上线前你发现暂存目录里某些模板文件内容还是旧的，权限位却已经变成只读，排查脚本后定位到有人在修补元数据时只调用了 `copymode`，或者误以为 `copystat` 会连文件字节内容一起同步。

正确处理顺序应当把「字节复制」和「权限与时间同步」的职责分开：需要完整副本时直接调用 `copy2`，它会先把字节写全再把源修改时间和权限带过来；只有在你已经通过流式解压、分块写入等方式把内容写到目标文件之后，才单独调用 `copystat` 去补齐源文件的权限和两个时间戳。如果你的场景只想让目标文件变得和模板一样只读，但完全不想动内容和时间戳，这时才用 `copymode`。代码之外验证只读效果时，用 `os.access` 检查写权限或直接尝试以写模式打开目标文件：本机实测只读目标直接抛 `PermissionError`，恢复可写权限位后就能正常写入。

打包器同时需要预估暂存分区是否装得下产物，这时调用 `shutil.disk_usage` 传入工作目录的 `pathlib.Path` 即可，不必手工转成字符串。拿到结果后把 `total` 作为分区总容量参考，把 `free` 当作瞬时快照与待写入字节数比较并留出安全余量，不要在单元测试里断言两次调用的 `used` 或 `free` 完全相等。若工作目录配置写错指向不存在的路径，捕获 `FileNotFoundError` 时同时记录 `e.errno` 与 `e.winerror`：本机前者为 2、后者为 3，对应 POSIX 的 `ENOENT` 语义与 Windows 原始路径未找到错误码，运维同事看原生码就能直接对照系统错误表。

清理环节还要注意两点。一是测试或运行期间把文件改成只读后，在退出临时目录上下文前显式 `os.chmod` 恢复 `0o666`，避免外部清理工具或杀毒软件扫描窗口期占用句柄导致删除失败。二是永远不要为了测试所有权功能而给 `chown` 传本机真实存在的用户名或用户组——在具备相应权限的账号下那可能真的改写文件安全描述符。验证参数校验和错误处理分支时，只传空参数或 `'someuser'` 这类明确不存在的名字，并在 `try`/`except` 中分别断言 `ValueError` 与 `LookupError` 的具体消息文本。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import os
import pathlib
import shutil
import stat
import sys
import tempfile

sys.stdout.reconfigure(newline='\n')

FA = 1700000000123000000
FM = 1700000000456000000


def expect_exc(fn, exc_type, msg=None):
    try:
        fn()
    except exc_type as e:
        if msg is not None and e.args[0] != msg:
            return False
        return True
    except Exception:
        return False
    return False


results = {}
cleaned = False
with tempfile.TemporaryDirectory() as td:
    try:
        sig_ok = (
            str(inspect.signature(shutil.copystat)) == '(src, dst, *, follow_symlinks=True)'
            and str(inspect.signature(shutil.copymode)) == '(src, dst, *, follow_symlinks=True)'
            and str(inspect.signature(shutil.disk_usage)) == '(path)'
            and str(inspect.signature(shutil.chown)) == '(path, user=None, group=None, *, dir_fd=None, follow_symlinks=True)'
        )
        results['signatures_exact'] = sig_ok

        src = os.path.join(td, 'src.txt')
        dst = os.path.join(td, 'dst.txt')
        dst_orig = b'other_content_longer_9999'
        with open(src, 'wb') as f:
            f.write(b'payload_12345')
        os.utime(src, ns=(FA, FM))
        sst = os.stat(src)
        results['fixed_ns_roundtrip'] = (sst.st_atime_ns == FA and sst.st_mtime_ns == FM)

        with open(dst, 'wb') as f:
            f.write(dst_orig)
        os.utime(dst, ns=(FA + 1000000000, FM + 2000000000))
        dst_pre = os.stat(dst)

        os.chmod(src, 0o444)
        src_ro = not os.access(src, os.W_OK)
        ret_cm = shutil.copymode(src, dst)
        dst_cm = os.stat(dst)
        with open(dst, 'rb') as f:
            cm_bytes = f.read()
        results['copymode_mode_only'] = (
            ret_cm is None
            and src_ro
            and not os.access(dst, os.W_OK)
            and not os.access(src, os.W_OK)
            and cm_bytes == dst_orig
            and dst_cm.st_mtime_ns == dst_pre.st_mtime_ns
        )

        os.chmod(src, 0o666)
        os.chmod(dst, 0o666)
        os.utime(src, ns=(FA, FM))
        os.utime(dst, ns=(FA + 5000000000, FM + 7000000000))
        ret_cs = shutil.copystat(src, dst)
        dst_cs = os.stat(dst)
        s_st2 = os.stat(src)
        with open(dst, 'rb') as f:
            cs_bytes = f.read()
        results['copystat_stat_synced'] = (
            ret_cs is None
            and dst_cs.st_atime_ns == s_st2.st_atime_ns == FA
            and dst_cs.st_mtime_ns == FM
            and (dst_cs.st_mode & stat.S_IWRITE) == (s_st2.st_mode & stat.S_IWRITE)
            and cs_bytes == dst_orig
        )

        os.chmod(src, 0o444)
        shutil.copystat(src, dst)
        results['copystat_readonly_access'] = (
            (not os.access(dst, os.W_OK))
            and bool(os.stat(dst).st_mode & stat.S_IWRITE) == bool(os.stat(src).st_mode & stat.S_IWRITE)
        )
        os.chmod(src, 0o666)
        os.chmod(dst, 0o666)
        os.chmod(src, 0o444)
        os.utime(src, ns=(FA, FM))

        p_cf = os.path.join(td, 'via_copyfile.txt')
        p_c2 = os.path.join(td, 'via_copy2.txt')
        shutil.copyfile(src, p_cf)
        shutil.copy2(src, p_c2)
        with open(p_cf, 'rb') as f1, open(p_c2, 'rb') as f2, open(src, 'rb') as f0:
            cf_b, c2_b, s_b = f1.read(), f2.read(), f0.read()
        os.chmod(src, 0o666)
        results['copy2_vs_copyfile_mtime'] = (
            os.stat(p_cf).st_mtime_ns != FM
            and os.stat(p_c2).st_mtime_ns == FM
            and cf_b == s_b == c2_b
        )

        du = shutil.disk_usage(td)
        results['disk_usage_tuple_shape'] = (
            type(du).__name__ == 'usage'
            and du._fields == ('total', 'used', 'free')
            and len(du) == 3
            and isinstance(du, tuple)
            and all(type(v) is int for v in (du.total, du.used, du.free))
            and du.total == du[0] and du.used == du[1] and du.free == du[2]
            and du.total > 0 and du.used >= 0 and du.free > 0
        )

        du_p = shutil.disk_usage(pathlib.Path(td))
        du_b = shutil.disk_usage(os.fsencode(td))
        results['disk_usage_path_types'] = (
            du_p.total == du.total and du_b.total == du.total
            and du_p._fields == du._fields and du_b._fields == du._fields
        )

        try:
            shutil.disk_usage(os.path.join(td, 'no_such_dir_zz'))
            results['disk_usage_missing_codes'] = False
        except FileNotFoundError as e:
            results['disk_usage_missing_codes'] = (
                e.errno == 2 and getattr(e, 'winerror', None) == 3 and e.errno != e.winerror
            )
        except Exception:
            results['disk_usage_missing_codes'] = False

        e_none = expect_exc(lambda: shutil.chown(dst, user=None, group=None), ValueError, 'user and/or group must be set')
        e_user = expect_exc(lambda: shutil.chown(dst, user='someuser'), LookupError, "no such user: 'someuser'")
        e_notimpl = True
        try:
            shutil.chown(dst, user='someuser')
        except LookupError:
            e_notimpl = not isinstance(e_info_type_holder := sys.exc_info()[1], NotImplementedError)
        except Exception:
            e_notimpl = False
        missing_file = os.path.join(td, 'chown_missing_file.txt')
        e_missing_file_lookup = expect_exc(lambda: shutil.chown(missing_file, user='u'), LookupError)
        results['chown_safe_errors'] = (
            e_none and e_user and e_notimpl and e_missing_file_lookup and not os.path.exists(missing_file)
        )
    finally:
        for name in os.listdir(td):
            p = os.path.join(td, name)
            if os.path.isfile(p):
                os.chmod(p, 0o666)

cleaned = not os.path.exists(td)
order = [
    'signatures_exact',
    'fixed_ns_roundtrip',
    'copymode_mode_only',
    'copystat_stat_synced',
    'copystat_readonly_access',
    'copy2_vs_copyfile_mtime',
    'disk_usage_tuple_shape',
    'disk_usage_path_types',
    'disk_usage_missing_codes',
    'chown_safe_errors',
]
assert cleaned, 'tempdir not cleaned'
for k in order:
    assert results.get(k) is True, 'check failed: ' + k
sys.stdout.write(''.join(k + '=true\n' for k in order))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signatures_exact=true
fixed_ns_roundtrip=true
copymode_mode_only=true
copystat_stat_synced=true
copystat_readonly_access=true
copy2_vs_copyfile_mtime=true
disk_usage_tuple_shape=true
disk_usage_path_types=true
disk_usage_missing_codes=true
chown_safe_errors=true
```

![shutil 权限时间同步与磁盘容量和所有权实测 终端实测输出截图](/images/python-shutil-copystat-copymode-disk-usage-chown-output.png)

`signatures_exact=true` 与 `fixed_ns_roundtrip=true` 奠定了整组断言的可比性。四个签名与预期字符串逐一比对完全一致：`copystat` 和 `copymode` 都是 `(src, dst, *, follow_symlinks=True)`，星号意味着第三个参数只能靠关键字传递；`disk_usage` 只有 `(path)`；`chown` 则是 `(path, user=None, group=None, *, dir_fd=None, follow_symlinks=True)`，`dir_fd` 同样被星号挡在位置参数之外。固定时间戳断言为 True 证明在 NTFS 上用 1000 纳秒整数倍写入 `os.utime` 后，`st_atime_ns` 与 `st_mtime_ns` 能精确读回原值，后续所有相等或不等判断都不会被时间戳精度舍入干扰。

`copymode_mode_only=true` 对应的检查覆盖五个同时成立的条件：源文件先写入 `payload_12345` 再 `chmod` 成只读并确认写权限 `os.access` 为 `False`，目标预先写入更长的旧字符串并设了不同的时间戳；执行 `copymode` 后返回值为 `None`，源仍然只读，目标也变成写权限不可访问，目标读回字节仍是原来的旧字符串，目标 `st_mtime_ns` 保持原值不变。这直接证明 `copymode` 只搬运权限位，对文件数据区和修改时间零触碰。紧接着 `copystat_stat_synced=true` 显示换用 `copystat` 后，目标的 `st_atime_ns` 与 `st_mtime_ns` 双双精确等于源上的固定值，写权限位与源一致，但目标字节内容仍然保持旧字符串不变。

第三组权限行 `copystat_readonly_access=true` 把源再次设为只读后调用 `copystat`，确认目标 `os.access` 写权限也变成 `False`，且两者 `st_mode` 中的 `stat.S_IWRITE` 写位布尔值相等。随后恢复可写再跑对照组 `copy2_vs_copyfile_mtime=true`：源固定在旧的 `fixed_mtime`，`copyfile` 产物的 `st_mtime_ns` 不等于固定源时间（它是刚复制时的新时间），`copy2` 产物的 `st_mtime_ns` 精确等于固定源时间，而两个产物读出的字节都与源完全一致。这组对照把「只复制字节」和「字节加元数据」的差异落到了可复现的整数比较上，而不是凭感觉看资源管理器属性页。

磁盘用量部分由 `disk_usage_tuple_shape=true` 和 `disk_usage_path_types=true` 共同保证。返回对象类型名精确为 `usage`，`_fields` 精确等于 `('total', 'used', 'free')`，长度 3、是 `tuple` 实例，三个属性的类型都严格是 `int`（不是浮点字节数），且命名属性与下标 0、1、2 一一对应；健全性只断言 `total` 大于 0、`used` 大于等于 0、`free` 大于 0。跨路径形式只比较不会随毫秒抖动的 `total`：`pathlib.Path` 对象、`os.fsencode` 得到的 `bytes` 路径与原始字符串路径返回的 `total` 全部相等，`_fields` 也完全相同。接着 `disk_usage_missing_codes=true` 确认对不存在目录调用时抛 `FileNotFoundError`，且 `e.errno` 等于 2、`e.winerror` 等于 3，两者不相等正好体现 POSIX 映射码与 Win32 原生码并存的设计。对运维同学来说，在日志里同时保留这两个整数的价值很直接：`errno` 为 2 方便跨平台代码按 POSIX 语义聚合告警，而 `winerror` 为 3 方便直接查 Windows 系统错误码表定位到 `ERROR_PATH_NOT_FOUND`，不用拿 POSIX 码去硬套 Win32 含义。

最后一行 `chown_safe_errors=true` 汇总了四条绝对无副作用的失败断言。两个账户参数都不传时抛 `ValueError` 且 `e.args[0]` 逐字等于 `user and/or group must be set`；传不存在的 `'someuser'` 时抛 `LookupError` 且消息精确为 `"no such user: 'someuser'"`，外层额外验证了它不是 `NotImplementedError`；再给一个根本不存在的目标文件路径配虚构用户 `'u'`，抛出的依然是 `LookupError` 而不是 `FileNotFoundError`。这一顺序证明 `chown` 先做参数非空校验、再解析账户 SID、最后才去碰文件，因此我们在普通开发机上测试这些分支既准确又不会改动任何真实文件的所有者。脚本退出临时目录上下文后额外断言了目录已不存在，全部通过才统一打印这 10 行。

## 常见报错与排查对照

下面这张对照表汇总了在 Windows 上使用这几个函数时最常见的误判、对应真实异常或现象以及可操作的修正办法。排查时建议先分清问题出在「字节内容」「权限与时间」「磁盘容量」还是「账户身份」哪一层，再对照表中列出的异常类型和属性处理，避免用笼统的 `except Exception` 掩盖真正的调用顺序问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调了 `copystat` 后目标内容仍是旧文件 | 把 `copystat` 当成完整文件复制，忽略了它只同步 stat 元数据不搬运字节 | 先复制字节或用流写完目标再 `copystat`，或直接改用 `copy2` 一步完成 |
| `copymode` 后目标修改时间没变以为失效 | 误以为权限同步函数会顺带更新修改时间，实际它刻意不动时间戳 | 确认只读与写权限位已同步即可；需要同步时间戳改用 `copystat` |
| 给 `copymode` 传第三个位置参数抛 `TypeError` | `follow_symlinks` 是星号后的仅关键字参数，位置传参在绑定阶段被拒 | 改用显式关键字参数传递；普通文件保持默认值即可无需传参 |
| `disk_usage` 两次 `free` 差几 KB 断言失败 | 后台进程和系统服务持续写盘，`free` 与 `used` 是实时波动值 | 只断言 `int` 类型、非负不变量与同卷 `total` 相等，业务判断留安全余量 |
| 不存在路径报错里 `errno` 和 `winerror` 不同 | `errno` 为映射后的 POSIX 码 2，`winerror` 为原生 Win32 码 3 | 跨平台逻辑捕获 `FileNotFoundError` 看 `errno`，Windows 排错同时记录 `winerror` |
| Windows 上 `chown` 抛 `LookupError` 很意外 | 误以为 Windows 不支持就只抛 `NotImplementedError`，实际先查账户 SID | 按 `LookupError` 捕获不存在的用户或组名，核对 `e.args[0]` 中的账户名 |
| 目标文件不存在但先报账户错 | 先解析账户后访问目标文件，还没打开文件就已在账户解析阶段失败 | 先确认账户参数无误，再单独用 `os.path.exists` 校验目标路径是否存在 |
| `chown` 两个账户参数都没传抛 `ValueError` | 签名默认两者皆为 `None`，纯参数非空校验直接拒绝全空调用 | 至少显式传一个 `user` 或 `group`，测试失败分支只用虚构账户名 |

## 元数据同步与账户解析顺序的深层边界实测

基础脚本验证了四个函数的标准路径，进阶脚本进一步把参数绑定规则、权限与时间的细粒度组合、失败调用的无副作用保证以及 `copy2` 覆盖已有目标的行为拆开验证。

这一组重点看三个容易在代码审查里漏掉的问题：一是签名里的仅关键字约束是否真的会在运行时抛 `TypeError`；二是当 `copymode` 或 `copystat` 把目标变成只读后，后续写入会触发什么系统级结果；三是 `chown` 失败返回后目标文件的时间戳、权限位与字节内容是否真的一点没变。进阶脚本同样只用临时目录与虚构账户名，所有中间布尔值在进程内核对通过后才统一输出 10 行标记。

```python
import inspect
import os
import shutil
import stat
import sys
import tempfile

sys.stdout.reconfigure(newline='\n')

FA = 1700000000123000000
FM = 1700000000456000000
P = inspect.Parameter


def kw_only(fn, names):
    params = inspect.signature(fn).parameters
    return all(n in params and params[n].kind == P.KEYWORD_ONLY for n in names)


results = {}
with tempfile.TemporaryDirectory() as td:
    try:
        src = os.path.join(td, 's_adv.txt')
        dst = os.path.join(td, 'd_adv.txt')
        with open(src, 'wb') as f:
            f.write(b'src_bytes_payload')
        with open(dst, 'wb') as f:
            f.write(b'dst_bytes_different_length')

        results['keyword_only_signature_kinds'] = (
            kw_only(shutil.copystat, ('follow_symlinks',))
            and kw_only(shutil.copymode, ('follow_symlinks',))
            and kw_only(shutil.chown, ('dir_fd', 'follow_symlinks'))
            and list(inspect.signature(shutil.chown).parameters) == ['path', 'user', 'group', 'dir_fd', 'follow_symlinks']
        )

        da, dm = FA + 11000000000, FM + 13000000000
        with open(dst, 'rb') as f:
            pre_bytes = f.read()
        os.utime(dst, ns=(da, dm))
        pre_st = os.stat(dst)
        os.chmod(src, 0o444)
        shutil.copymode(src, dst)
        post_st = os.stat(dst)
        with open(dst, 'rb') as f:
            post_bytes = f.read()
        results['copymode_leaves_atime_inode'] = (
            post_st.st_atime_ns == da
            and post_st.st_mtime_ns == dm
            and post_st.st_ino == pre_st.st_ino
            and post_st.st_size == pre_st.st_size == len(pre_bytes)
            and post_bytes == pre_bytes
            and (post_st.st_mode & stat.S_IWRITE) == 0
        )
        os.chmod(src, 0o666)
        os.chmod(dst, 0o666)

        os.utime(src, ns=(FA, FM))
        ret1 = shutil.copystat(src, dst, follow_symlinks=True)
        cs_st = os.stat(dst)
        os.chmod(src, 0o444)
        ret2 = shutil.copymode(src, dst, follow_symlinks=True)
        cm_st = os.stat(dst)
        results['follow_symlinks_keyword_call'] = (
            ret1 is None and ret2 is None
            and cs_st.st_atime_ns == FA and cs_st.st_mtime_ns == FM
            and (cm_st.st_mode & stat.S_IWRITE) == 0
        )
        os.chmod(src, 0o666)
        os.chmod(dst, 0o666)

        try:
            shutil.chown(dst, user=None, group='nogroup_zz_0807')
            results['chown_group_lookup_error'] = False
        except LookupError as e:
            results['chown_group_lookup_error'] = e.args[0] == "no such group: 'nogroup_zz_0807'"
        except Exception:
            results['chown_group_lookup_error'] = False

        with open(dst, 'rb') as f:
            b_b = f.read()
        st_b = os.stat(dst)
        for fn_call in (
            lambda: shutil.chown(dst, user='someuser'),
            lambda: shutil.chown(dst, user=None, group=None),
        ):
            try:
                fn_call()
            except (LookupError, ValueError):
                pass
        st_a = os.stat(dst)
        with open(dst, 'rb') as f:
            b_a = f.read()
        results['chown_failure_preserves_target'] = (
            st_b.st_mtime_ns == st_a.st_mtime_ns
            and st_b.st_atime_ns == st_a.st_atime_ns
            and st_b.st_mode == st_a.st_mode
            and b_a == b_b
        )

        pos_errs = []
        for fn in (shutil.copymode, shutil.copystat):
            try:
                fn(src, dst, False)
                pos_errs.append(False)
            except TypeError:
                pos_errs.append(True)
            except Exception:
                pos_errs.append(False)
        try:
            shutil.chown(dst, None, None, None)
            pos_errs.append(False)
        except TypeError:
            pos_errs.append(True)
        except Exception:
            pos_errs.append(False)
        results['copy_positional_guard_typeerror'] = all(pos_errs) and len(pos_errs) == 3

        md = os.path.join(td, 'missing_dst_zz.txt')
        miss_errs = []
        for fn in (shutil.copymode, shutil.copystat):
            try:
                fn(src, md)
                miss_errs.append(False)
            except FileNotFoundError as e:
                miss_errs.append(e.errno == 2 and not os.path.exists(md))
            except Exception:
                miss_errs.append(False)
        results['missing_dst_file_not_created'] = all(miss_errs) and not os.path.exists(md)

        os.chmod(src, 0o444)
        os.chmod(dst, 0o666)
        shutil.copystat(src, dst)
        blocked = False
        try:
            with open(dst, 'wb') as f:
                f.write(b'x')
        except PermissionError:
            blocked = True
        os.chmod(dst, 0o666)
        unblocked = False
        try:
            with open(dst, 'wb') as f:
                f.write(b'writable_now')
            unblocked = True
        except PermissionError:
            unblocked = False
        results['readonly_dst_blocks_write'] = blocked and unblocked

        drive_root = os.path.splitdrive(td)[0] + os.sep
        base_total = shutil.disk_usage(td).total
        root_ok = shutil.disk_usage(drive_root).total == base_total
        cwd0 = os.getcwd()
        dot_ok = False
        try:
            os.chdir(td)
            dot_ok = shutil.disk_usage('.').total == base_total
        finally:
            os.chdir(cwd0)
        results['disk_usage_root_and_dot_total'] = (
            root_ok and dot_ok and os.getcwd() == cwd0
            and shutil.disk_usage(os.path.splitdrive(td)[0] + os.sep + '.').total == base_total
        )

        os.chmod(src, 0o666)
        with open(src, 'wb') as f:
            f.write(b'fresh_src')
        os.chmod(src, 0o444)
        os.utime(src, ns=(FA, FM))
        with open(dst, 'wb') as f:
            f.write(b'stale_and_much_longer_destination_bytes')
        os.chmod(dst, 0o666)
        os.utime(dst, ns=(FA + 99000000000, FM + 88000000000))
        ret_c2 = shutil.copy2(src, dst)
        with open(dst, 'rb') as f:
            dst_now = f.read()
        results['copy2_overwrites_existing_dst'] = (
            ret_c2 == dst and isinstance(ret_c2, str)
            and dst_now == b'fresh_src'
            and os.stat(dst).st_mtime_ns == FM
            and os.stat(dst).st_size == len(b'fresh_src')
            and not os.access(dst, os.W_OK)
        )
    finally:
        for name in os.listdir(td):
            p = os.path.join(td, name)
            if os.path.isfile(p):
                os.chmod(p, 0o666)

assert not os.path.exists(td), 'tempdir not cleaned'
order = [
    'keyword_only_signature_kinds',
    'copymode_leaves_atime_inode',
    'follow_symlinks_keyword_call',
    'chown_group_lookup_error',
    'chown_failure_preserves_target',
    'copy_positional_guard_typeerror',
    'missing_dst_file_not_created',
    'readonly_dst_blocks_write',
    'disk_usage_root_and_dot_total',
    'copy2_overwrites_existing_dst',
]
for k in order:
    assert results.get(k) is True, 'check failed: ' + k
sys.stdout.write(''.join(k + '=true\n' for k in order))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
keyword_only_signature_kinds=true
copymode_leaves_atime_inode=true
follow_symlinks_keyword_call=true
chown_group_lookup_error=true
chown_failure_preserves_target=true
copy_positional_guard_typeerror=true
missing_dst_file_not_created=true
readonly_dst_blocks_write=true
disk_usage_root_and_dot_total=true
copy2_overwrites_existing_dst=true
```

`keyword_only_signature_kinds=true` 和 `copymode_leaves_atime_inode=true` 把签名约束和 `copymode` 的不变量推到了更细粒度。脚本直接读取 `inspect.signature` 返回的 `Parameter` 对象，确认 `copystat`、`copymode` 的 `follow_symlinks` 以及 `chown` 的 `dir_fd`、`follow_symlinks` 的参数种类 `kind` 都是 `KEYWORD_ONLY`，且 `chown` 五个参数名顺序精确为 path、user、group、dir_fd、follow_symlinks。在 `copymode_leaves_atime_inode` 中，先读目标原字节再设固定访问与修改时间，执行 `copymode` 后不仅 `st_mtime_ns` 不变，`st_atime_ns`、`st_ino`（文件索引号）和 `st_size` 也全部保持原值，读回字节内容不变，只有写权限位被清掉变成只读。

`follow_symlinks_keyword_call=true` 与 `copy_positional_guard_typeerror=true` 从正反两面检验了星号参数规则。正向把关键字参数 `follow_symlinks` 显式传布尔值 True 给普通文件的 `copystat` 和 `copymode`，两者都正常返回 `None` 且权限、时间同步符合预期（注意这里只测普通文件上的关键字传参形式，没有创建符号链接——Windows 创建符号链接常需管理员权限，避免环境不稳定）。反向给 `copymode`、`copystat` 传第三个位置参数 `False`，给 `chown` 传第四个位置参数试图充当 `dir_fd`，三次全部在参数绑定阶段抛出 `TypeError`。这说明仅靠函数签名里的星号就阻断了一切把 `follow_symlinks` 当位置参数写的误写调用。

`chown` 的扩展边界由 `chown_group_lookup_error=true` 和 `chown_failure_preserves_target=true` 两条标记覆盖。第一条把 `user` 留为 `None` 而只传虚构组名 `nogroup_zz_0807` 给 `shutil.chown`，本机抛 `LookupError` 且消息精确为 `"no such group: 'nogroup_zz_0807'"`——不仅用户名会查 SID，只传组名也会走组账户解析并给出对应的 `no such group` 文案，消息前缀与 `no such user` 清晰区分开。第二条先记录目标文件的访问时间、修改时间、`st_mode` 和完整字节内容，再连续触发一次不存在用户 `LookupError` 和一次全空参数 `ValueError`，事后复查 `st_atime_ns`、`st_mtime_ns`、`st_mode` 与文件字节完全一致。注意我们在两次 `stat` 之间特意不读取目标文件内容，避免测试代码自身刷新访问时间而误判为被测函数改动。

不存在目标与只读写入测试对应 `missing_dst_file_not_created=true` 和 `readonly_dst_blocks_write=true`。当目标路径根本不存在时，对普通文件调用 `copymode` 和 `copystat` 都抛 `FileNotFoundError` 且 `e.errno` 等于 2，调用结束后该目标路径依然不存在——也就是说 `copystat` 不会顺手帮你创建目标空文件，必须先有目标文件才能补元数据。后者把只读源 `copystat` 到目标后，立即用写模式打开目标文件实测抛出 `PermissionError`；随后 `chmod` 恢复可写权限，再打开写入就正常成功。这印证了只读属性是通过真实的写权限位生效，而不只是一个可供查看的装饰性标志。

最后两条 `disk_usage_root_and_dot_total=true` 和 `copy2_overwrites_existing_dst=true` 补充了路径形态与覆盖语义。前者确认传盘符根目录字符串、在临时目录内切换工作目录后传相对路径 `'.'`、以及盘符根下带点路径，`disk_usage` 返回的 `total` 都与原临时目录一致，且 `os.getcwd()` 在 `finally` 恢复后与原先完全相同。后者构造一个比源文件长得多的旧目标文件，源设为只读并固定修改时间后调用 `copy2`：返回值精确等于目标路径字符串，目标内容被截断替换为源字节（没有残留旧内容尾巴）、`st_size` 等于新长度、`st_mtime_ns` 等于固定源时间，同时目标也继承了源的只读属性。退出前 `finally` 把目录内全部文件恢复可写权限，保证临时目录彻底清理且 `not os.path.exists(td)` 为 True。另外，`copy2` 覆盖已有目标时返回的是传入的目标路径本身（本机传字符串路径时返回 `str`），调用方可以直接拿返回值继续做后续校验或记录清单；而 `copymode` 和 `copystat` 返回 `None`，不要把它们的返回值当成目标路径字符串去拼接后续路径。

## 注意事项与适用边界

- 测试 `shutil.chown` 严禁传本机真实存在的用户名与组名，只测全空 `ValueError` 或虚构名字的 `LookupError`，防止在有权限环境下真实修改文件所有者。
- 时间戳相等断言用 1000 纳秒整数倍的固定纳秒整数；读取文件内容可能刷新访问时间，比较 `st_atime_ns` 基线时应先读完字节再取基准 `stat`。
- `disk_usage` 的 `used` 与 `free` 随系统实时写盘波动，跨次调用只能断言 `total` 相等与类型、范围不变量，不要硬编码剩余空间或断言两次 `free` 相等。
- 只读权限会真实阻止后续写入：对 `copymode` 或 `copystat` 处理过的只读目标先恢复可写权限再写，清理临时目录前也要确保所有只读文件已恢复可写。

