---
title: ZoneInfo 强缓存与 reset_tzpath 不清缓存实测
slug: python-zoneinfo-zoneinfo-cache-tzpath-from-file
summary: 实测 ZoneInfo 缓存共享身份、reset_tzpath 不清缓存与 from_file 非缓存直读规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-24'
publishedAt: '2026-09-24'
tags:
- python
- zoneinfo
- timezone
- stdlib
---

本文实测 Python 标准库 zoneinfo 在 Windows 上解析 IANA 时区键时的强缓存与实例身份规则、TZPATH 与 tzdata 包的查找顺序，以及 ZoneInfo.from_file 直读二进制时区文件的独立语义。

在 Windows 上没有 Unix 常见的系统时区目录，本机 Python 3.13.10 实测 `zoneinfo.TZPATH` 初始值是空元组，但只要安装了 `tzdata` wheel 包，调用 `ZoneInfo` 传入 `Asia/Shanghai` 依然能直接得到东八区偏移。很多脚本作者以为查到时区后就完成了，忽略了两个更深层的机制：一是 `ZoneInfo` 内部维护按 key 字符串索引的强缓存，同名 key 反复构造会返回同一个对象实例；二是 `ZoneInfo` 没有按 key 比较相等性，`==` 与 `hash` 走对象身份语义。清缓存前后两个 key 完全相同的实例用 `==` 比较结果为假，放进以时区对象为键的字典或要求哈希一致的缓存键里就会出现反直觉结果。另外本机 `tzdata` 版本实测为 2025.3，正文中的偏移数值均基于这份数据文件实测得出。

查找路径与缓存的组合是另一个高频踩坑点。模块级 `zoneinfo.reset_tzpath` 只替换全局 `TZPATH` 元组，并不会触碰 `ZoneInfo` 已经建好的缓存，因此改了目录之后立刻再取同名时区，拿到的仍然是改动之前缓存的老实例，必须显式调用 `ZoneInfo.clear_cache` 才会真正按新目录重新查找。同时 `clear_cache` 是类方法而非模块函数，写成 `zoneinfo.clear_cache` 会直接抛出 `AttributeError`。`reset_tzpath` 本身还会校验参数类型与绝对路径，但对环境变量 `PYTHONTZPATH` 的处理走的是另一条带告警与过滤的路径：显式传相对路径列表抛 `ValueError`，而环境变量里的相对路径只发出 `InvalidTZPathWarning` 并剔除，两者行为截然不同，排错时很容易误判。

当你需要绕开全局路径与全局缓存加载私有 TZif 文件，或者处理纽约夏令时秋季回拨的歧义时刻、春季拨快的空洞时刻时，`ZoneInfo.from_file` 与 `fold` 参数就成了关键工具。实测 `from_file` 的签名是 `(file_obj, /, key=None)`，只接受带 `read` 方法的二进制流而不接受路径字符串，每次调用都返回全新的非缓存实例，不传 key 时 `.key` 属性为 `None`。夏令时部分则揭示了两个极易写错的规律：重叠时刻 fold=0 的偏移大于 fold=1，而跳变空隙里大小顺序恰好反转；用本地时间转 UTC 再转回原时区的墙钟往返法可以稳定区分正常、歧义与不存在这三类时刻。全文每条结论都对应下方沙盒脚本的真实断言输出。

## 操作与核心参数

下面这段核心代码按执行顺序演示四组关键对照：先对比同名 `ZoneInfo` 缓存共享实例、`no_cache` 独立实例与 `clear_cache(only_keys=...)` 选择性清理后的身份和相等性变化；再演示 `reset_tzpath` 修改目录后旧缓存依然命中、清理缓存后回落到 `tzdata` 包查找的完整过程，并用 `try/finally` 恢复原始 `TZPATH` 与缓存状态，避免污染同进程后续逻辑。

后半段用 `tzdata` 包内的真实 TZif 文件演示 `from_file` 带 key 与不带 key 的差异，再给出纽约夏令时正常、重叠、跳变三类时刻的往返判别函数输出，最后验证找不到时区时抛出的 `ZoneInfoNotFoundError` 确实是 `KeyError` 子类，以及 `.args[0]` 与 `str(e)` 在引号包裹上的区别。运行代码即可对照打印出的布尔值与偏移结果理解每条规则。

```python
import datetime
import pathlib
import shutil
import tempfile
import tzdata
import zoneinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

z1 = ZoneInfo('Asia/Shanghai')
nc = ZoneInfo.no_cache('Asia/Shanghai')
print('cache shared:', z1 is ZoneInfo('Asia/Shanghai'), '| no_cache distinct:', nc is not z1)
ZoneInfo.clear_cache(only_keys=['Asia/Shanghai'])
z3 = ZoneInfo('Asia/Shanghai')
dt = datetime.datetime(2025, 1, 1)
print('clear_cache: new is not old ->', z3 is not z1, '| z1 == z3:', z1 == z3, '| z1 offset:', z1.utcoffset(dt))

td = tempfile.mkdtemp(prefix='demo_tz_')
old_tzpath = zoneinfo.TZPATH
try:
    zoneinfo.reset_tzpath([td])
    print('reset_tzpath cached hit is z3:', ZoneInfo('Asia/Shanghai') is z3)
    ZoneInfo.clear_cache()
    print('tzdata fallback offset(h):', int(ZoneInfo('Asia/Shanghai').utcoffset(dt).total_seconds() // 3600))
finally:
    zoneinfo.reset_tzpath()
    ZoneInfo.clear_cache()
    shutil.rmtree(td, ignore_errors=True)
print('TZPATH restored:', zoneinfo.TZPATH == old_tzpath)

tz_file = pathlib.Path(tzdata.__file__).resolve().parent / 'zoneinfo' / 'Asia' / 'Shanghai'
with open(tz_file, 'rb') as f:
    zf = ZoneInfo.from_file(f, key='Custom/Sh')
with open(tz_file, 'rb') as f:
    zf_nokey = ZoneInfo.from_file(f)
print('from_file key:', zf.key, '| no-key is None:', zf_nokey.key is None, '| eq z1:', zf == z1)

ny = ZoneInfo('America/New_York')
def kind(d):
    r0 = d.replace(tzinfo=ny, fold=0).astimezone(datetime.timezone.utc).astimezone(ny)
    r1 = d.replace(tzinfo=ny, fold=1).astimezone(datetime.timezone.utc).astimezone(ny)
    if not (r0.replace(tzinfo=None) == d and r1.replace(tzinfo=None) == d):
        return 'gap'
    return 'fold' if r0.fold != r1.fold else 'normal'

for d in (datetime.datetime(2025, 6, 1, 12, 0), datetime.datetime(2025, 11, 2, 1, 30), datetime.datetime(2025, 3, 9, 2, 30)):
    print('classify', d.strftime('%m-%d %H:%M'), '->', kind(d))
try:
    ZoneInfo('No/Such_Zone_0924')
except ZoneInfoNotFoundError as e:
    print('KeyError subclass:', isinstance(e, KeyError), '| args[0]:', e.args[0])
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `ZoneInfo(key)` 构造器入口 | 按 IANA key 构造并走内部强缓存，接受 1 个参数 | 同名同 key 多次构造返回同一实例；单独写 `key=` 关键字合法，但位置与关键字同时传会计为 2 个参数抛 TypeError |
| `ZoneInfo.no_cache(key)` | 类方法，绕过缓存构造独立实例，签名为 `(key)` | 既不读取已有缓存也不写入缓存，连续两次返回不同实例；支持 `key=` 关键字传参，已有缓存实例不受影响 |
| `ZoneInfo.clear_cache(only_keys=None)` | 类方法清空缓存，`only_keys` 仅限关键字 | 无参清空全部；`only_keys` 仅清指定 key，位置传参抛 TypeError |
| `zoneinfo.reset_tzpath(to=None)` | 模块函数，修改全局 `TZPATH` 元组 | 不自动清缓存；无参调用重读当前环境变量 `PYTHONTZPATH`；要求绝对路径列表，失败时保持原 `TZPATH` 不变 |
| `ZoneInfo.from_file(file_obj, /, key=None)` | 类方法，从二进制流读取 TZif 时区数据 | `file_obj` 仅限位置参数，`key` 可位置可关键字；绕过缓存每次返回新实例，不传 key 时 `.key` 为 `None` |
| `fold` 与 `.utcoffset(dt)` | `fold` 默认 0，区分夏令时回拨重叠时刻 | 需先附加 `tzinfo` 或调用 `tz.utcoffset(dt)`；naive 对象直接调返回 `None` |
| `zoneinfo.available_timezones()` | 返回可用 IANA 时区名称的集合 `set` | 合并扫描 `TZPATH` 目录与 `tzdata` 包清单；本机实测集合含 `Asia/Shanghai` 与 `UTC`，数量达数百个 |

## 跨地区排程服务校验夏令时与热加载私有规则

假设你在 Windows 上维护一个跨地区定时排程与日志时间换算服务，运营后台提交 IANA 时区名和本地墙钟时间，由服务换算成 UTC 存储，并且 occasionally 需要加载客户自带的一套时区数据包而不想立刻重启进程。直接写 `tz = ZoneInfo(name)` 然后把本地时间 `.replace(tzinfo=tz)` 转 UTC 是最常见也最危险的写法：对不存在的春季跳变时刻，Python 不会报错而是按 fold 规则映射到一个偏移，换算回本地后墙钟时间已经悄悄偏移了一小时。

稳妥的第一步是用往返判别函数做入口校验：把提交的无 tzinfo 的本地 datetime 分别附上 fold=0 和 fold=1，各自经 `astimezone(timezone.utc)` 再转回原 `ZoneInfo`，比较去掉 tzinfo 后的墙钟时间是否仍等于原输入。实测普通时刻两种 fold 往返墙钟一致且偏移相同；秋季回拨重叠时刻两种 fold 往返墙钟也都等于原时间且 `.fold` 保持不变，但 `utcoffset` 相差一小时，此时应当要求调用方显式指定是第一次出现还是第二次出现的时刻；春季跳变空隙时刻两种 fold 往返后的墙钟分别变成 03:30 与 01:30，都不等于原输入 02:30，直接拒绝并返回明确的校验错误。注意别把 naive datetime 直接 `.utcoffset()` 当成判别依据，实测那样只会拿到 `None`。

第二步是处理私有 TZif 数据与热更新。如果私有规则只对单个调用链生效，优先用 `ZoneInfo.from_file` 配合 `io.BytesIO` 或 `open(path, "rb")` 读取文件，显式传一个业务内唯一的 `key` 标签方便日志辨认，全程不动进程级 `TZPATH`，也不会命中或污染全局 `ZoneInfo` 缓存。如果必须让 `ZoneInfo(name)` 走新目录，正确顺序是在受控锁内先 `zoneinfo.reset_tzpath([绝对目录])` 再 `ZoneInfo.clear_cache()`，随后验证新实例确实来自新目录而不是旧的缓存对象；整个测试或临时切换过程写在 `try` 里，在 `finally` 中执行无参 `zoneinfo.reset_tzpath()` 恢复默认查找并再次清理缓存。按本机沙盒实测，当自定义目录里放入了一个名为 `Asia/Shanghai` 但内容来自东京的 TZif 文件后，清缓存再取的实例偏移会变成九小时，而未清缓存前取到的仍是原八小时实例，这正说明顺序写反会读到旧数据。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import datetime
import importlib.metadata as md
import inspect
import os
import shutil
import tempfile
import zoneinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def check_cache_identity_shared():
    try:
        ZoneInfo.clear_cache()
        z1 = ZoneInfo('Asia/Shanghai')
        z2 = ZoneInfo('Asia/Shanghai')
        dt = datetime.datetime(2025, 1, 15, 12, 0)
        return (
            z1 is z2
            and z1.key == 'Asia/Shanghai'
            and str(z1) == 'Asia/Shanghai'
            and repr(z1) == "zoneinfo.ZoneInfo(key='Asia/Shanghai')"
            and z1.utcoffset(dt) == datetime.timedelta(hours=8)
            and z1.dst(dt) == datetime.timedelta(0)
        )
    except Exception:
        return False


def check_no_cache_distinct_instances():
    try:
        ZoneInfo.clear_cache()
        z1 = ZoneInfo('Asia/Shanghai')
        z3 = ZoneInfo.no_cache('Asia/Shanghai')
        z4 = ZoneInfo.no_cache('Asia/Shanghai')
        z5 = ZoneInfo.no_cache(key='Asia/Shanghai')
        dt = datetime.datetime(2025, 1, 15, 12, 0)
        return (
            z3 is not z4
            and z3 is not z1
            and z5 is not z3
            and ZoneInfo('Asia/Shanghai') is z1
            and z3.key == z4.key == z1.key == 'Asia/Shanghai'
            and z3.utcoffset(dt) == z1.utcoffset(dt)
        )
    except Exception:
        return False


def check_clear_cache_classmethod_only():
    try:
        try:
            _ = zoneinfo.clear_cache
            module_attr_missing = False
        except AttributeError:
            module_attr_missing = True
        sig = str(inspect.signature(ZoneInfo.clear_cache))
        return (
            not hasattr(zoneinfo, 'clear_cache')
            and module_attr_missing
            and hasattr(ZoneInfo, 'clear_cache')
            and sig == '(*, only_keys=None)'
            and not hasattr(ZoneInfo, 'reset_tzpath')
            and callable(zoneinfo.reset_tzpath)
        )
    except Exception:
        return False


def check_identity_eq_after_clear():
    try:
        ZoneInfo.clear_cache()
        z1 = ZoneInfo('Asia/Shanghai')
        h1 = hash(z1)
        ZoneInfo.clear_cache()
        z_new = ZoneInfo('Asia/Shanghai')
        dt = datetime.datetime(2025, 1, 15, 12, 0)
        zutc = ZoneInfo('UTC')
        return (
            z_new is not z1
            and (z1 == z_new) is False
            and hash(z_new) != h1
            and z1.utcoffset(dt) == z_new.utcoffset(dt)
            and z1 is not ZoneInfo.no_cache('Asia/Shanghai')
            and (zutc == datetime.timezone.utc) is False
            and zutc.utcoffset(dt) == datetime.timezone.utc.utcoffset(dt)
        )
    except Exception:
        return False


def check_only_keys_selective_evict():
    try:
        ZoneInfo.clear_cache()
        sh1 = ZoneInfo('Asia/Shanghai')
        tk1 = ZoneInfo('Asia/Tokyo')
        ZoneInfo.clear_cache(only_keys=['Asia/Shanghai'])
        sh2 = ZoneInfo('Asia/Shanghai')
        tk2 = ZoneInfo('Asia/Tokyo')
        try:
            ZoneInfo.clear_cache(['Asia/Shanghai'])
            pos_ok = False
        except TypeError:
            pos_ok = True
        ZoneInfo.clear_cache()
        return sh2 is not sh1 and tk2 is tk1 and pos_ok
    except Exception:
        return False


def check_ctor_strict_single_pos_arg():
    try:
        errs = []
        for fn in (
            lambda: ZoneInfo('Asia/Shanghai', 'UTC'),
            lambda: ZoneInfo('Asia/Shanghai', key='k'),
            lambda: ZoneInfo('Asia/Shanghai', key='Asia/Shanghai'),
        ):
            try:
                fn()
            except TypeError as e:
                errs.append(str(e))
        zkw = ZoneInfo(key='Asia/Shanghai')
        try:
            ZoneInfo(foo='bar')
        except TypeError as e:
            badkw = str(e)
        try:
            ZoneInfo()
        except TypeError as e:
            noarg = str(e)
        try:
            inspect.signature(ZoneInfo)
            sig_err = None
        except ValueError as e:
            sig_err = str(e)
        return (
            errs == ['ZoneInfo() takes at most 1 argument (2 given)'] * 3
            and zkw.key == 'Asia/Shanghai'
            and badkw == "ZoneInfo() missing required argument 'key' (pos 1)"
            and noarg == "ZoneInfo() missing required argument 'key' (pos 1)"
            and sig_err is not None
            and 'no signature found' in sig_err
        )
    except Exception:
        return False


def check_tzpath_reset_keeps_cache():
    td = tempfile.mkdtemp(prefix='tz_empty_')
    old_tzpath = zoneinfo.TZPATH
    try:
        ZoneInfo.clear_cache()
        z_before = ZoneInfo('Asia/Shanghai')
        zoneinfo.reset_tzpath([td])
        tz_now = zoneinfo.TZPATH
        z_after = ZoneInfo('Asia/Shanghai')
        return (
            isinstance(tz_now, tuple)
            and tz_now == (td,)
            and z_after is z_before
            and zoneinfo.TZPATH == (td,)
        )
    except Exception:
        return False
    finally:
        zoneinfo.reset_tzpath()
        ZoneInfo.clear_cache()
        shutil.rmtree(td, ignore_errors=True)


def check_tzdata_fallback_after_clear():
    td = tempfile.mkdtemp(prefix='tz_missing_root_')
    missing = os.path.join(td, 'does_not_exist_subdir')
    try:
        ZoneInfo.clear_cache()
        z_old = ZoneInfo('Asia/Shanghai')
        zoneinfo.reset_tzpath([missing])
        ZoneInfo.clear_cache()
        z_new = ZoneInfo('Asia/Shanghai')
        dt = datetime.datetime(2025, 1, 15, 12, 0)
        ver = md.version('tzdata')
        return (
            z_new is not z_old
            and z_new.key == 'Asia/Shanghai'
            and z_new.utcoffset(dt) == datetime.timedelta(hours=8)
            and isinstance(ver, str)
            and len(ver) >= 4
        )
    except Exception:
        return False
    finally:
        zoneinfo.reset_tzpath()
        ZoneInfo.clear_cache()
        shutil.rmtree(td, ignore_errors=True)


def check_tzpath_validation_errors():
    old_tzpath = zoneinfo.TZPATH
    msgs = []
    try:
        for arg in ([123], 'notalist', ['rel_dir_0924'], [b'D:/bytes_root_0924']):
            try:
                zoneinfo.reset_tzpath(arg)
            except (TypeError, ValueError) as e:
                msgs.append((type(e).__name__, str(e)))
        unchanged = zoneinfo.TZPATH == old_tzpath
        zoneinfo.reset_tzpath()
        restored = zoneinfo.TZPATH == old_tzpath
        return (
            unchanged
            and restored
            and len(msgs) == 4
            and msgs[0][0] == 'TypeError'
            and msgs[0][1] == 'expected str, bytes or os.PathLike object, not int'
            and msgs[1][0] == 'TypeError'
            and 'tzpaths must be a list or tuple' in msgs[1][1]
            and msgs[2][0] == 'ValueError'
            and 'Paths should be absolute' in msgs[2][1]
            and msgs[3][0] == 'TypeError'
            and msgs[3][1].startswith('All elements of a tzpath sequence')
        )
    except Exception:
        return False
    finally:
        zoneinfo.reset_tzpath()


def check_not_found_is_keyerror_subclass():
    try:
        try:
            ZoneInfo('Nonexistent/Zone_XYZ_0924')
            raised = False
            str_s = ''
            arg0 = ''
        except ZoneInfoNotFoundError as e:
            raised = True
            str_s = str(e)
            arg0 = e.args[0]
        zones = zoneinfo.available_timezones()
        return (
            issubclass(ZoneInfoNotFoundError, KeyError)
            and raised
            and str_s.startswith("'")
            and str_s.endswith("'")
            and arg0 == 'No time zone found with key Nonexistent/Zone_XYZ_0924'
            and str_s[1:-1] == arg0
            and isinstance(zones, set)
            and 'Asia/Shanghai' in zones
            and 'UTC' in zones
            and len(zones) > 100
        )
    except Exception:
        return False


checks = [
    ('cache_identity_shared', check_cache_identity_shared),
    ('no_cache_distinct_instances', check_no_cache_distinct_instances),
    ('clear_cache_classmethod_only', check_clear_cache_classmethod_only),
    ('identity_eq_after_clear', check_identity_eq_after_clear),
    ('only_keys_selective_evict', check_only_keys_selective_evict),
    ('ctor_strict_single_pos_arg', check_ctor_strict_single_pos_arg),
    ('tzpath_reset_keeps_cache', check_tzpath_reset_keeps_cache),
    ('tzdata_fallback_after_clear', check_tzdata_fallback_after_clear),
    ('tzpath_validation_errors', check_tzpath_validation_errors),
    ('not_found_is_keyerror_subclass', check_not_found_is_keyerror_subclass),
]
results = []
for name, fn in checks:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cache_identity_shared=true
no_cache_distinct_instances=true
clear_cache_classmethod_only=true
identity_eq_after_clear=true
only_keys_selective_evict=true
ctor_strict_single_pos_arg=true
tzpath_reset_keeps_cache=true
tzdata_fallback_after_clear=true
tzpath_validation_errors=true
not_found_is_keyerror_subclass=true
```

![ZoneInfo 强缓存与 reset_tzpath 不清缓存实测 终端实测输出截图](/images/python-zoneinfo-zoneinfo-cache-tzpath-from-file-output.png)

基础脚本前十项检查全部返回真，覆盖了缓存、构造器与 `TZPATH` 三组核心行为。`cache_identity_shared=true` 与 `no_cache_distinct_instances=true` 说明内部强缓存只服务于普通构造器：连续两次 `ZoneInfo('Asia/Shanghai')` 满足 `is` 相等，而 `no_cache` 每次生成不同实例且不写入缓存，调用后原缓存实例引用保持不变。`clear_cache_classmethod_only=true` 验证了函数归属：模块 `zoneinfo` 上访问 `clear_cache` 触发 `AttributeError`，它的 `__getattr__` 只为 `TZPATH` 做了动态转发，`clear_cache` 挂在类上且签名是 `(*, only_keys=None)`；同时类上也没有 `reset_tzpath` 属性，该函数只在模块层导出。`identity_eq_after_clear=true` 和 `only_keys_selective_evict=true` 则证明清缓存只影响后续查找映射，不会让已经拿到的旧对象失效，旧实例仍能算出相同的八小时偏移，且只按 `only_keys` 清理上海时，东京实例的身份完全不变。

构造器的参数严格性由 `ctor_strict_single_pos_arg=true` 给出精确边界。内置 C 类型的 `ZoneInfo` 本身不能被 `inspect.signature` 解析而抛 `ValueError`，参数个数检查由底层 C 参数解析逻辑完成：只传 `ZoneInfo(key='Asia/Shanghai')` 完全合法，但一旦同时给出位置参数和 `key` 关键字参数，哪怕两者字符串值一模一样，底层看到的参数总数也是 2 个，统一抛出 `ZoneInfo() takes at most 1 argument (2 given)`。完全不传 `key` 时先触发缺少必需参数检查，即使传了未知关键字 `foo` 得到的也是 `missing required argument 'key' (pos 1)`，这一点在写参数包装函数时很容易误判报错原因。`not_found_is_keyerror_subclass=true` 则提醒我们 `ZoneInfoNotFoundError` 继承自 `KeyError`，它的 `__str__` 沿用 `KeyError` 的表示习惯给整段消息套上引号，直接打印日志会显得像多了一层字符串引号，而 `e.args[0]` 保存的是干净的原始文本。

`TZPATH` 相关三项断言是线上热切换时区数据最容易踩坑的地方。`tzpath_reset_keeps_cache=true` 证实调用 `zoneinfo.reset_tzpath([目录])` 后 `TZPATH` 元组确实变成了新目录，但紧接着取 `Asia/Shanghai` 返回的还是改动前缓存的那个实例（`is` 相等），说明查找顺序是先查实例缓存，只有未命中缓存时才会进入 `find_tzfile` 遍历 `TZPATH` 文件系统目录，都找不到时才回落到 `tzdata` wheel 包内的 `zoneinfo` 目录读取。`tzdata_fallback_after_clear=true` 进一步验证：在指向完全不存在子目录的 `TZPATH` 并清空缓存后，`Asia/Shanghai` 依然能解析出八小时偏移，兜底来源正是版本为 2025.3 的 `tzdata` 包，这也是 Windows 默认 `TZPATH` 为空元组却能开箱即用的原因。

最后是路径参数校验规则，`tzpath_validation_errors=true` 把四类失败输入放在同一个检查里验证并确认失败后 `TZPATH` 未被破坏。列表元素含整数 123 时在 `os.fspath` 阶段抛 `TypeError`，消息为 `expected str, bytes or os.PathLike object, not int`；直接传字符串 `notalist` 而不是列表或元组时抛 `TypeError` 并提示 `tzpaths must be a list or tuple`；传相对路径列表抛 `ValueError`，消息指出存在相对路径；传字节路径元素虽然能通过 `os.fspath`，但后续明确要求元素必须是 `str`，于是抛另一种 `TypeError`。理解这四类校验也有助于区分它与无参 `reset_tzpath()` 的差异：无参调用从环境变量 `PYTHONTZPATH` 解析路径时，遇到相对路径并不抛错，而是发出 `InvalidTZPathWarning` 并把非法项过滤掉。

## 常见报错与排查对照

把 `ZoneInfo` 相关报错集中起来看，绝大多数都源于四组概念的混淆：模块函数与类方法的归属、实例缓存与全局 `TZPATH` 的联动、C 构造器的参数个数计数，以及 naive datetime 与附加了 tzinfo 的 aware datetime 在偏移计算上的差异。下表按现象、触发原因和处理办法给出对照，排查时先确认报错发生在 key 校验阶段、TZif 查找阶段还是时区换算阶段，再套用对应处理方案，避免盲目反复清缓存。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `AttributeError: module 'zoneinfo' has no attribute 'clear_cache'` | 把类方法误当成模块级函数调用，模块只暴露 reset_tzpath | 改用 `ZoneInfo.clear_cache()`；若要恢复默认路径调用模块级 `zoneinfo.reset_tzpath()` |
| `TypeError: ZoneInfo() takes at most 1 argument (2 given)` | 同时给了位置参数和 key 关键字，或一次给了两个位置参数 | 只保留一种传参方式，例如只写 `ZoneInfo('UTC')` 或 `ZoneInfo(key='UTC')` |
| 找不到时区报错外层多了一层引号，字符串比对失败 | `ZoneInfoNotFoundError` 继承 `KeyError`，str(e) 自动给消息加引号 | 读取 `e.args[0]` 获取原始消息文本，或捕获后记录 `.key` 等结构化字段 |
| 修改了 `reset_tzpath` 后取到的仍是旧偏移或旧对象 | `reset_tzpath` 只更新 `TZPATH` 元组，不会清除已缓存实例 | 紧接着显式调用 `ZoneInfo.clear_cache()`，并用 `is not` 验证拿到了新实例 |
| `ValueError` 提示包含相对路径，或环境变量路径未生效 | 显式列表要求全为绝对路径；环境变量相对路径只告警并过滤 | 显式传 `os.path.abspath` 后的绝对路径；排查环境变量时留意 `InvalidTZPathWarning` |
| `from_file` 报 `AttributeError` 提示 str 没有 read 或 `Invalid TZif file` | 传入了路径字符串，或以文本模式打开文件导致读出 str 而非 bytes | 用 `open(path, 'rb')` 二进制模式打开，或用 `io.BytesIO(raw_bytes)` 包装字节串 |
| naive datetime 调 `.utcoffset()` 得到 `None`，或跳变时间换算偏差一小时 | 未给 datetime 附加 `tzinfo`，或输入落在夏令时春季不存在的时刻里 | 先 `replace(tzinfo=tz)` 或调用 `tz.utcoffset(naive_dt)`，并用 UTC 往返法预检空隙时刻 |

## from_file 直读优先级与 PEP 495 比较陷阱

进阶脚本把视角从普通构造器转向二进制文件直读、环境变量启动快照、自定义目录优先级以及夏令时与 PEP 495 相等性语义。你会看到 `from_file` 的参数限制和构造器完全不同，`.key` 属性只是外部赋予的标签而不决定偏移内容；也会看到把别的时区 TZif 文件放到自定义 `TZPATH` 对应路径下后，只要清掉缓存就能覆盖 `tzdata` 包内同名条目，而未清缓存的旧引用纹丝不动。

后半部分聚焦 `America/New_York` 在 2025 年 11 月 2 日回拨与 3 月 9 日拨快两个具体日期上的偏移、UTC 时刻差与墙钟往返结果，并实测共享同一 `tzinfo` 对象时 fold=0 与 fold=1 的 `==`、`hash`、减法表现。这些结果直接来自标准库 C 扩展与 `zoneinfo._tzpath` 的真实执行，不是文档文字的简单复述。

```python
import datetime
import io
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import warnings
import tzdata
import zoneinfo
from zoneinfo import ZoneInfo

TZDATA_ROOT = pathlib.Path(tzdata.__file__).resolve().parent
TZ_FILE = TZDATA_ROOT / 'zoneinfo' / 'Asia' / 'Shanghai'
TOKYO_FILE = TZDATA_ROOT / 'zoneinfo' / 'Asia' / 'Tokyo'
UTC_TZ = datetime.timezone.utc


def check_from_file_key_and_positional():
    try:
        import inspect
        sig_ok = str(inspect.signature(ZoneInfo.from_file)) == '(file_obj, /, key=None)'
        with open(TZ_FILE, 'rb') as f1:
            zk = ZoneInfo.from_file(f1, key='Custom/Shanghai')
        with open(TZ_FILE, 'rb') as f2:
            zp = ZoneInfo.from_file(f2, 'PosKey')
        dt = datetime.datetime(2025, 1, 15, 12, 0)
        return (
            sig_ok
            and zk.key == 'Custom/Shanghai'
            and str(zk) == 'Custom/Shanghai'
            and repr(zk) == "zoneinfo.ZoneInfo(key='Custom/Shanghai')"
            and zp.key == 'PosKey'
            and str(zp) == 'PosKey'
            and zk.utcoffset(dt) == datetime.timedelta(hours=8)
            and zp.utcoffset(dt) == datetime.timedelta(hours=8)
        )
    except Exception:
        return False


def check_from_file_posonly_and_arity_errors():
    try:
        out = []
        with open(TZ_FILE, 'rb') as f:
            try:
                ZoneInfo.from_file(file_obj=f)
            except TypeError as e:
                out.append(str(e))
            try:
                ZoneInfo.from_file(f, 'a', 'b')
            except TypeError as e:
                out.append(str(e))
            try:
                ZoneInfo.from_file(f, foo='bar')
            except TypeError as e:
                out.append(str(e))
        return out == [
            'from_file() takes at least 1 positional argument (0 given)',
            'from_file() takes at most 2 arguments (3 given)',
            "from_file() got an unexpected keyword argument 'foo'",
        ]
    except Exception:
        return False


def check_from_file_uncached_and_none_key():
    try:
        with open(TZ_FILE, 'rb') as f1, open(TZ_FILE, 'rb') as f2:
            a = ZoneInfo.from_file(f1)
            b = ZoneInfo.from_file(f2)
            dt = datetime.datetime(2025, 7, 1, 0, 0)
            sa = str(a)
            ra = repr(a)
            ok_key = a.key is None and b.key is None
        return (
            ok_key
            and a is not b
            and (a == b) is False
            and hash(a) != hash(b)
            and a.utcoffset(dt) == b.utcoffset(dt) == datetime.timedelta(hours=8)
            and a is not ZoneInfo('Asia/Shanghai')
            and (a == ZoneInfo('Asia/Shanghai')) is False
            and sa.startswith('zoneinfo.ZoneInfo.from_file(<_io.BufferedReader ')
            and ra.startswith('zoneinfo.ZoneInfo.from_file(<_io.BufferedReader ')
            and 'name=' in sa
        )
    except Exception:
        return False


def check_from_file_stream_type_errors():
    try:
        pstr = str(TZ_FILE)
        errs = {}
        try:
            ZoneInfo.from_file(pstr)
        except Exception as e:
            errs['str_path'] = (type(e).__name__, str(e))
        with open(TZ_FILE, 'r', encoding='latin-1') as ft:
            try:
                ZoneInfo.from_file(ft)
            except Exception as e:
                errs['text_file'] = (type(e).__name__, str(e))
        raw = TZ_FILE.read_bytes()
        zb = ZoneInfo.from_file(io.BytesIO(raw), key='BytesBuf/Sh')
        dt = datetime.datetime(2025, 1, 1, 8, 0)
        return (
            errs.get('str_path') == ('AttributeError', "'str' object has no attribute 'read'")
            and errs.get('text_file') == ('ValueError', 'Invalid TZif file: magic not found')
            and zb.key == 'BytesBuf/Sh'
            and zb.utcoffset(dt) == datetime.timedelta(hours=8)
        )
    except Exception:
        return False


def check_key_normalization_and_windows_sep():
    try:
        norm_bad = ['', './UTC', 'Asia//Shanghai', 'Asia/Shanghai/']
        norm_msgs = []
        for k in norm_bad:
            try:
                ZoneInfo(k)
            except ValueError as e:
                norm_msgs.append('normalized relative paths' in str(e))
        sub_msgs = []
        for k in ('../UTC', '..'):
            try:
                ZoneInfo(k)
            except ValueError as e:
                sub_msgs.append('subdirectories of TZPATH' in str(e))
        abs_msg = ''
        try:
            ZoneInfo('C:/UTC')
        except ValueError as e:
            abs_msg = str(e)
        z_bs = ZoneInfo('Asia\\Shanghai')
        z_sl = ZoneInfo('Asia/Shanghai')
        return (
            norm_msgs == [True] * 4
            and sub_msgs == [True] * 2
            and abs_msg == 'ZoneInfo keys may not be absolute paths, got: C:/UTC'
            and z_bs.key == 'Asia\\Shanghai'
            and z_bs is not z_sl
        )
    except Exception:
        return False


def check_pythontzpath_env_and_warnings():
    td1 = tempfile.mkdtemp(prefix='tz_env_a_')
    td2 = tempfile.mkdtemp(prefix='tz_env_b_')
    old_env = os.environ.get('PYTHONTZPATH')
    try:
        code1 = "import zoneinfo; print(repr(zoneinfo.TZPATH))"
        env1 = dict(os.environ)
        env1['PYTHONTZPATH'] = td1 + os.pathsep + td2
        r1 = subprocess.run([sys.executable, '-X', 'utf8', '-c', code1], capture_output=True, text=True, env=env1, timeout=30)
        code2 = (
            "import os, zoneinfo\n"
            "print(repr(zoneinfo.TZPATH))\n"
            "os.environ['PYTHONTZPATH'] = r'" + td2 + "'\n"
            "print(repr(zoneinfo.TZPATH))\n"
            "zoneinfo.reset_tzpath()\n"
            "print(repr(zoneinfo.TZPATH))\n"
        )
        env2 = dict(os.environ)
        env2.pop('PYTHONTZPATH', None)
        r2 = subprocess.run([sys.executable, '-X', 'utf8', '-c', code2], capture_output=True, text=True, env=env2, timeout=30)
        os.environ['PYTHONTZPATH'] = 'rel_only_bad' + os.pathsep + td1
        with warnings.catch_warnings(record=True) as wlist:
            warnings.simplefilter('always')
            zoneinfo.reset_tzpath()
        warn_ok = (
            len(wlist) == 1
            and issubclass(wlist[0].category, zoneinfo.InvalidTZPathWarning)
            and zoneinfo.TZPATH == (td1,)
        )
        exp1 = repr((td1, td2))
        exp2 = ['()', '()', repr((td2,))]
        return (
            r1.returncode == 0
            and r1.stderr == ''
            and r1.stdout.strip() == exp1
            and r2.returncode == 0
            and r2.stderr == ''
            and r2.stdout.strip().splitlines() == exp2
            and warn_ok
        )
    except Exception:
        return False
    finally:
        if old_env is None:
            os.environ.pop('PYTHONTZPATH', None)
        else:
            os.environ['PYTHONTZPATH'] = old_env
        zoneinfo.reset_tzpath()
        ZoneInfo.clear_cache()
        shutil.rmtree(td1, ignore_errors=True)
        shutil.rmtree(td2, ignore_errors=True)


def check_ny_fold_offsets_and_utc_diff():
    try:
        ny = ZoneInfo('America/New_York')
        amb = datetime.datetime(2025, 11, 2, 1, 30)
        gap = datetime.datetime(2025, 3, 9, 2, 30)
        a0, a1 = amb.replace(tzinfo=ny, fold=0), amb.replace(tzinfo=ny, fold=1)
        g0, g1 = gap.replace(tzinfo=ny, fold=0), gap.replace(tzinfo=ny, fold=1)
        return (
            a0.utcoffset() == datetime.timedelta(hours=-4)
            and a1.utcoffset() == datetime.timedelta(hours=-5)
            and a0.utcoffset() > a1.utcoffset()
            and (a1.astimezone(UTC_TZ) - a0.astimezone(UTC_TZ)) == datetime.timedelta(hours=1)
            and g0.utcoffset() == datetime.timedelta(hours=-5)
            and g1.utcoffset() == datetime.timedelta(hours=-4)
            and g0.utcoffset() < g1.utcoffset()
            and (g1.astimezone(UTC_TZ) - g0.astimezone(UTC_TZ)) == datetime.timedelta(hours=-1)
        )
    except Exception:
        return False


def classify_local(d_naive, tz):
    d0 = d_naive.replace(tzinfo=tz, fold=0)
    d1 = d_naive.replace(tzinfo=tz, fold=1)
    rt0 = d0.astimezone(UTC_TZ).astimezone(tz)
    rt1 = d1.astimezone(UTC_TZ).astimezone(tz)
    wall_ok0 = rt0.replace(tzinfo=None) == d_naive
    wall_ok1 = rt1.replace(tzinfo=None) == d_naive
    if not (wall_ok0 and wall_ok1):
        return 'nonexistent'
    if d0.utcoffset() != d1.utcoffset():
        return 'ambiguous'
    return 'normal'


def check_wall_roundtrip_classifies_gap():
    try:
        ny = ZoneInfo('America/New_York')
        gap = datetime.datetime(2025, 3, 9, 2, 30)
        g0 = gap.replace(tzinfo=ny, fold=0).astimezone(UTC_TZ).astimezone(ny)
        g1 = gap.replace(tzinfo=ny, fold=1).astimezone(UTC_TZ).astimezone(ny)
        amb = datetime.datetime(2025, 11, 2, 1, 30).replace(tzinfo=ny, fold=1)
        amb_rt = amb.astimezone(UTC_TZ).astimezone(ny)
        labels = [
            classify_local(datetime.datetime(2025, 6, 1, 12, 0), ny),
            classify_local(datetime.datetime(2025, 11, 2, 1, 30), ny),
            classify_local(datetime.datetime(2025, 3, 9, 2, 30), ny),
        ]
        return (
            labels == ['normal', 'ambiguous', 'nonexistent']
            and g0.replace(tzinfo=None).time() == datetime.time(3, 30)
            and g1.replace(tzinfo=None).time() == datetime.time(1, 30)
            and g0.fold == 0 and g1.fold == 0
            and amb_rt.fold == 1 and amb_rt.replace(tzinfo=None) == datetime.datetime(2025, 11, 2, 1, 30)
        )
    except Exception:
        return False


def check_custom_tzpath_file_priority_over_tzdata():
    td = tempfile.mkdtemp(prefix='tz_custom_root_')
    old_env = os.environ.get('PYTHONTZPATH')
    try:
        os.environ.pop('PYTHONTZPATH', None)
        dst_dir = pathlib.Path(td) / 'Asia'
        dst_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(TOKYO_FILE, dst_dir / 'Shanghai')
        ZoneInfo.clear_cache()
        z_tzdata = ZoneInfo('Asia/Shanghai')
        zoneinfo.reset_tzpath([td])
        z_cached = ZoneInfo('Asia/Shanghai')
        ZoneInfo.clear_cache()
        z_custom = ZoneInfo('Asia/Shanghai')
        dt = datetime.datetime(2025, 1, 15, 12, 0)
        with open(TZ_FILE, 'rb') as ft:
            tzdata_again = ZoneInfo.from_file(ft)
        return (
            z_cached is z_tzdata
            and z_custom is not z_cached
            and z_custom.key == 'Asia/Shanghai'
            and z_custom.utcoffset(dt) == datetime.timedelta(hours=9)
            and z_tzdata.utcoffset(dt) == datetime.timedelta(hours=8)
            and tzdata_again.utcoffset(dt) == datetime.timedelta(hours=8)
        )
    except Exception:
        return False
    finally:
        if old_env is None:
            os.environ.pop('PYTHONTZPATH', None)
        else:
            os.environ['PYTHONTZPATH'] = old_env
        zoneinfo.reset_tzpath()
        ZoneInfo.clear_cache()
        shutil.rmtree(td, ignore_errors=True)


def check_pep495_datetime_eq_semantics():
    try:
        ny1 = ZoneInfo.no_cache('America/New_York')
        ny2 = ZoneInfo.no_cache('America/New_York')
        amb = datetime.datetime(2025, 11, 2, 1, 30)
        d0 = amb.replace(tzinfo=ny1, fold=0)
        d1 = amb.replace(tzinfo=ny1, fold=1)
        d0_other = amb.replace(tzinfo=ny2, fold=0)
        sh1 = datetime.datetime(2025, 1, 1, 12, 0, tzinfo=ZoneInfo.no_cache('Asia/Shanghai'))
        sh2 = datetime.datetime(2025, 1, 1, 12, 0, tzinfo=ZoneInfo.no_cache('Asia/Shanghai'))
        return (
            (d0 == d1) is True
            and hash(d0) == hash(d1)
            and (d0.astimezone(UTC_TZ) == d1.astimezone(UTC_TZ)) is False
            and (d0 - d1) == datetime.timedelta(0)
            and (d1.astimezone(UTC_TZ) - d0.astimezone(UTC_TZ)) == datetime.timedelta(hours=1)
            and (d0 == d0_other) is False
            and (d0 - d0_other) == datetime.timedelta(0)
            and (sh1 == sh2) is True
        )
    except Exception:
        return False


checks = [
    ('from_file_key_and_positional', check_from_file_key_and_positional),
    ('from_file_posonly_and_arity_errors', check_from_file_posonly_and_arity_errors),
    ('from_file_uncached_and_none_key', check_from_file_uncached_and_none_key),
    ('from_file_stream_type_errors', check_from_file_stream_type_errors),
    ('key_normalization_and_windows_sep', check_key_normalization_and_windows_sep),
    ('pythontzpath_env_and_warnings', check_pythontzpath_env_and_warnings),
    ('ny_fold_offsets_and_utc_diff', check_ny_fold_offsets_and_utc_diff),
    ('wall_roundtrip_classifies_gap', check_wall_roundtrip_classifies_gap),
    ('custom_tzpath_file_priority_over_tzdata', check_custom_tzpath_file_priority_over_tzdata),
    ('pep495_datetime_eq_semantics', check_pep495_datetime_eq_semantics),
]
results = []
for name, fn in checks:
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))

assert len(results) == 10
assert len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
from_file_key_and_positional=true
from_file_posonly_and_arity_errors=true
from_file_uncached_and_none_key=true
from_file_stream_type_errors=true
key_normalization_and_windows_sep=true
pythontzpath_env_and_warnings=true
ny_fold_offsets_and_utc_diff=true
wall_roundtrip_classifies_gap=true
custom_tzpath_file_priority_over_tzdata=true
pep495_datetime_eq_semantics=true
```

第一组四项检查围绕 `ZoneInfo.from_file` 的参数与流要求展开。`from_file_key_and_positional=true` 确认用 `inspect.signature(ZoneInfo.from_file)` 能读到精确签名 `(file_obj, /, key=None)`：`file_obj` 是仅限位置参数，而 `key` 并不是仅限关键字，写成 `ZoneInfo.from_file(f, 'PosKey')` 位置传参同样有效，传入 `key` 参数指定为 Custom/Shanghai 后 `.key`、`str` 与 `repr` 都反映这个标签。`from_file_posonly_and_arity_errors=true` 验证了三种参数错误文本：以 `file_obj` 作关键字调用时报 `takes at least 1 positional argument (0 given)`，传三个位置参数报 `takes at most 2 arguments (3 given)`，传未知关键字 `foo` 报 `got an unexpected keyword argument 'foo'`。`from_file_uncached_and_none_key=true` 表明每次调用都是独立非缓存对象，即使两个流内容完全相同，`==` 仍为假、哈希也不同，不传 key 时 `.key` 是 `None`，字符串形式会变成 `zoneinfo.ZoneInfo.from_file(<_io.BufferedReader ...>)` 并带上文件对象信息，不利于做短标签展示。

`from_file_stream_type_errors=true` 说明它对文件对象的要求是鸭子类型上的 `read()` 返回字节串：直接传文件路径字符串会在内部调用 `.read()` 时抛 `AttributeError` 提示 `str` 没有 `read` 属性；用文本模式打开 TZif 二进制文件时，`.read()` 返回 `str`，内部按字节魔数 `TZif` 比对失败而抛 `ValueError: Invalid TZif file: magic not found`；而把原始字节塞进 `io.BytesIO` 后传入完全正常，证明它并不限定必须是磁盘文件对象，内存字节缓冲同样可用。`key_normalization_and_windows_sep=true` 揭示了 Windows 路径语义的影响：空串、`./UTC`、双斜杠、末尾斜杠因 `os.path.normpath` 改变长度而报 `normalized relative paths`；`..` 与 `../UTC` 报 `subdirectories of TZPATH`；Windows 绝对路径 `C:/UTC` 报 `may not be absolute paths`。特别地，Windows 反斜杠写法 `Asia\Shanghai` 能通过长度校验并被接受，但 `.key` 保留反斜杠，与普通正斜杠写法是两个不同缓存键和不同实例。

环境变量与优先级三项检查把全局状态的作用时机讲得很透。`pythontzpath_env_and_warnings=true` 里包含两个子进程对照：启动时注入 `PYTHONTZPATH` 会直接决定初始 `TZPATH`；进程启动后才设置 `os.environ['PYTHONTZPATH']`，`TZPATH` 不会自动变化，只有调用无参 `zoneinfo.reset_tzpath()` 重新读取环境变量才会更新。同一项还验证了当 `PYTHONTZPATH` 混入相对路径时，无参重置只产生一条 `InvalidTZPathWarning` 并保留合法绝对路径。`custom_tzpath_file_priority_over_tzdata=true` 则给出了查找顺序的铁证：脚本把东京的 TZif 文件复制到临时目录的 `Asia/Shanghai` 路径下，在缓存未清时取到的仍是原上海缓存实例（八小时偏移），清缓存后同名实例的偏移变成了东京的九小时偏移，而 `.key` 仍是你传入的 `Asia/Shanghai`，说明非缓存查找严格先扫 `TZPATH` 目录再回落 `tzdata` 包，且偏移内容由 TZif 字节决定而不是由名字决定。

最后三项涉及时区换算最微妙的语义。`ny_fold_offsets_and_utc_diff=true` 确认纽约 2025 年秋季重叠时刻 fold=0 偏移为负四、fold=1 为负五，转成 UTC 后 fold=1 比 fold=0 晚一小时；春季跳变空隙的偏移大小顺序反转，fold=0 为负五、fold=1 为负四，fold=1 对应的 UTC 反而早一小时。`wall_roundtrip_classifies_gap=true` 验证了分类器：空隙时刻 fold=0 往返墙钟落在 03:30、fold=1 落在 01:30 且往返后的 `fold` 都归 0，而重叠时刻往返墙钟保持 01:30 且 `fold` 分别为 0 和 1，所以先判往返墙钟相等性再判偏移是否不同即可稳定区分三类。`pep495_datetime_eq_semantics=true` 则记录了一个高危陷阱：两个共享同一 `tzinfo` 对象的 aware datetime，即使一个 fold=0 一个 fold=1，`==` 结果仍为真、哈希相同、直接相减差为零，只有换算到 UTC 后才相差一小时；而不同 `ZoneInfo` 实例承载的重叠时刻比较又会出现与直觉不符的结果，因此在跨时区比较时刻或做去重键时，务必先 `.astimezone(timezone.utc)` 归一化。

## 注意事项与适用边界

- `ZoneInfo` 实例缓存与 `TZPATH` 都是进程级全局状态且跨线程共享。多线程程序运行时动态修改 `reset_tzpath` 并清缓存会影响所有正在使用同名时区的代码，私有场景优先用 `from_file` 做实例级隔离。
- `ZoneInfo` 的相等与哈希是对象身份语义而非 key 语义。不要把不同时刻构造或清缓存前后的 `ZoneInfo` 实例当作等价键放进字典或集合做去重，需要稳定标识时请统一使用字符串形式的 `.key`。
- naive datetime 直接调 `.utcoffset()` 只会得到 `None`。应先给时间附加 `tzinfo` 或调用 `tz.utcoffset(dt)`，并用 UTC 往返校验排除不存在的本地时刻。
- 本机为 Python 3.13.10 加 `tzdata` 2025.3。若环境未装 `tzdata` 且 `TZPATH` 为空，查找会抛 `ZoneInfoNotFoundError`，部署 Windows 镜像时建议声明该依赖。

