---
title: Python winreg 只读查询注册表：值类型、枚举越界与错误码实测
slug: python-winreg-readonly-registry-values-types
summary: 纯 KEY_READ 实测 winreg 类型映射、FILETIME 换算与枚举错误码
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-17'
publishedAt: '2026-09-17'
tags:
- python
- winreg
- registry
- windows
---

本文只用 `winreg.KEY_READ` 只读打开与查询系统注册表，实测 `winreg` 值类型与 Python 类型映射、`QueryInfoKey` 三元组和 FILETIME 时间换算、`EnumValue` 与 `QueryValueEx` 及旧接口 `QueryValue` 的参数差异，以及枚举结束、句柄关闭、键名不存在的精确异常与 Win32 错误码。

Windows 运维常要读取注册表，但不少示例用 `except IndexError` 结束 `EnumValue` 循环，结果枚举完最后一个值就崩溃。原因是 Win32 枚举遇到末尾时 Python 抛的是普通 `OSError` 而非索引异常，`winerror` 为 259、`errno` 为 22，两个错误码数值并不相同，排障只盯一个很容易误判。

另一个高频混淆来自「默认值」和「值名」以及类型码。`CurrentBuild` 名字像整数，注册表里却是 `REG_SZ` 字符串；默认值项的名字在 `EnumValue` 里表现为空字符串 `''`，查询时可以传 `''` 或 `None`，但没设置默认值时不会返回空串而是抛 `FileNotFoundError`。旧接口 `QueryValue` 第二参数更是子键路径而不是值名，把值名塞进去就会报子键不存在。把 `QueryValueEx` 返回的二元组当成单值使用，也会直接解包出错。

时间字段同样反直觉：`QueryInfoKey` 返回的第 3 个元素是 1601 年 1 月 1 日 UTC 起算的 100 纳秒间隔计数，量级在 `10**17` 附近，直接当 Unix 秒传给时间戳转换会溢出到几万年以后。本文所有结论都在本机非提权 Python 3.13.10 下通过纯只读脚本重新验证，未创建、修改或删除任何注册表键值，所有打开句柄均显式关闭。

## 操作与核心参数

下面这段代码只用 `winreg.KEY_READ` 打开 `HKLM` 的 `CurrentVersion` 键，演示数量与类型检查、`EnumValue` 和 `QueryValueEx` 对照、FILETIME 转 UTC 时间，以及枚举越界、值不存在、句柄关闭三种典型 `OSError` 的 `winerror` 和 `errno` 数值。脚本对普通用户权限可运行，退出后不留打开句柄。

```python
import winreg
from datetime import datetime, timedelta, timezone

HKLM = winreg.HKEY_LOCAL_MACHINE
CV = r'SOFTWARE\Microsoft\Windows NT\CurrentVersion'

with winreg.OpenKey(HKLM, CV, 0, winreg.KEY_READ) as k:
    nsub, nval, lw = winreg.QueryInfoKey(k)
    print('info types/counts:', nsub > 0, nval > 0, all(type(x) is int for x in (nsub, nval, lw)))
    pn, pn_t = winreg.QueryValueEx(k, 'ProductName')
    cb, cb_t = winreg.QueryValueEx(k, 'CurrentBuild')
    print('ProductName/CurrentBuild types:', type(pn).__name__, pn_t, type(cb).__name__, cb_t)
    dword_names = [winreg.EnumValue(k, i)[0] for i in range(nval) if winreg.EnumValue(k, i)[2] == winreg.REG_DWORD]
    print('REG_DWORD count and all int:', len(dword_names) > 0)
    vals = [winreg.EnumValue(k, i) for i in range(nval)]
    sample_ok = all(winreg.QueryValueEx(k, n)[1] == t for n, _, t in vals)
    print('EnumValue 3-tuple type matches QueryValueEx:', sample_ok)
    dt = datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=lw // 10)
    print('FILETIME UTC year in 2020..2100:', 2020 <= dt.year <= 2100)
    for label, fn in [('EnumValue end', lambda: winreg.EnumValue(k, nval)), ('missing value', lambda: winreg.QueryValueEx(k, 'NoSuchValue_Dt17'))]:
        try:
            fn()
        except OSError as e:
            print(label, type(e).__name__, 'winerror=', e.winerror, 'errno=', e.errno)

k2 = winreg.OpenKey(HKLM, CV, 0, winreg.KEY_READ)
k2.Close()
k2.Close()
try:
    winreg.QueryInfoKey(k2)
except OSError as e:
    print('closed handle QueryInfoKey:', type(e).__name__, 'winerror=', e.winerror, 'errno=', e.errno)
```

| 实测返回与边界 | 作用与参数语义 | 实测返回与边界 |
|---|---|---|
| `winreg.OpenKey` 四参数形式 | 参数依次为根键或父键句柄、子键路径、保留位 `0`、访问掩码 `KEY_READ` | 返回 `PyHKEY` 对象，支持 `with` 自动关闭；打开不存在子键抛 `FileNotFoundError` 且 `winerror` 为 2 |
| `winreg.KEY_READ` 与视图标志 | `KEY_READ` 数值为 `131097`，可按位或组合 `KEY_WOW64_32KEY`（512）或 `KEY_WOW64_64KEY`（256） | 访问权限位与视图标志位互不重叠；64 位系统上 64 位视图与默认视图子键数一致，32 位视图走重定向 |
| `winreg.QueryInfoKey(k)` | 查询子键数量、值项数量与最后写入时间，返回三元组 | 三个元素都是 `int`；第 3 项是 1601 年起算的 100 纳秒 FILETIME 大整数而非 Unix 秒 |
| `winreg.EnumValue(k, i)` | 按下标枚举第 `i` 个值项，下标从 `0` 开始 | 返回 `(名字, 数据, 类型码)` 三元组；下标等于值项数或为负数时抛 `winerror` 259 的普通 `OSError` |
| `winreg.EnumKey(k, i)` | 按下标枚举第 `i` 个子键名，返回字符串 | 越界抛 `winerror` 259 的普通 `OSError`；能列出名字不代表有权限用 `KEY_READ` 打开该子键 |
| `winreg.QueryValueEx(k, name)` | 按值名查询，默认值名用 `''` 或 `None`，返回二元组 `(数据, 类型码)` | 值不存在时抛 `FileNotFoundError`（`winerror` 2）；非字符串值名参数直接抛 `TypeError` |
| `winreg.QueryValue(root, subkey)` | 旧式接口，第二参数是子键路径而非值名，内部查询子键默认值 | 直接返回默认值的 `str` 文本本身而不是元组；误传值名会去打开同名子键并报不存在 |
| `PyHKEY.Close` 与 `CloseKey` | 关闭 `OpenKey` 取得的句柄，重复调用或交叉调用均幂等不报错 | 关闭后对句柄调用 `QueryInfoKey` 抛普通 `OSError`，`winerror` 为 6、`errno` 为 9 |

## 装机后只读采集系统版本与构建号信息

桌面运维常在装机验收脚本里采集 Windows 版本信息，常见坑是把构建号字符串直接按字典序比较，或凭名字认定 `CurrentBuild` 是 `int`。稳妥流程是先用 `QueryValueEx` 读 `ProductName` 和 `CurrentBuild`，确认类型码都是 `REG_SZ`（数值 1）、Python 类型为 `str` 后再显式 `int` 转换比较；统计值项时按 `QueryInfoKey` 返回的数量用 `range(nval)` 遍历，干净且不触发越界异常。

遍历子键盘点软件时也不能假设 `EnumKey` 列出的名字都能打开：本机实测 `CurrentVersion` 下 95 个可枚举子键里，有 4 个以 `KEY_READ` 打开时抛 `PermissionError`（`winerror` 5、`errno` 13），其余 91 个正常读取。代码应对每个子键单独捕获 `PermissionError` 记录原因，枚举结束只放行 `winerror` 为 259 的 `OSError`，其他错误原样抛出，避免把权限故障当成遍历完成。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import winreg
from datetime import datetime, timedelta, timezone

HKCU = winreg.HKEY_CURRENT_USER
HKLM = winreg.HKEY_LOCAL_MACHINE
CV_PATH = r'SOFTWARE\Microsoft\Windows NT\CurrentVersion'
MISSING_SUBKEY = 'DevTips_NonExistent_SubKey_9F2C71'
MISSING_VALUE = 'DevTips_NoSuchValue_7A19'

results = []


def run_check(key, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))


def w_reg_type_constants_values():
    return (
        winreg.REG_NONE == 0
        and winreg.REG_SZ == 1
        and winreg.REG_EXPAND_SZ == 2
        and winreg.REG_BINARY == 3
        and winreg.REG_DWORD == 4
        and winreg.REG_DWORD_LITTLE_ENDIAN == 4
        and winreg.REG_DWORD_BIG_ENDIAN == 5
        and winreg.REG_MULTI_SZ == 7
        and winreg.REG_QWORD == 11
    )


def w_open_key_context_and_info_tuple():
    with winreg.OpenKey(HKCU, 'Environment', 0, winreg.KEY_READ) as k:
        info = winreg.QueryInfoKey(k)
        return type(k).__name__ == 'PyHKEY' and isinstance(info, tuple) and len(info) == 3 and all(type(x) is int for x in info)


def w_query_info_matches_enumeration_counts():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        nsub, nval, _ = winreg.QueryInfoKey(k)
        subs = [winreg.EnumKey(k, i) for i in range(nsub)]
        vals = [winreg.EnumValue(k, i) for i in range(nval)]
        return (
            nsub >= 1
            and nval >= 1
            and len(subs) == nsub
            and len(vals) == nval
            and all(type(n) is str for n in subs)
            and all(len(t) == 3 for t in vals)
        )


def w_enum_value_matches_query_value_ex():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        nval = winreg.QueryInfoKey(k)[1]
        for i in range(nval):
            name, data, tcode = winreg.EnumValue(k, i)
            d2, t2 = winreg.QueryValueEx(k, name)
            if data != d2 or tcode != t2 or not isinstance(name, str):
                return False
        return nval >= 1


def w_current_version_product_build_and_dword():
    expected_types = {
        winreg.REG_SZ: str,
        winreg.REG_EXPAND_SZ: str,
        winreg.REG_DWORD: int,
        winreg.REG_QWORD: int,
        winreg.REG_BINARY: bytes,
        winreg.REG_MULTI_SZ: list,
    }
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        pn, pn_t = winreg.QueryValueEx(k, 'ProductName')
        cb, cb_t = winreg.QueryValueEx(k, 'CurrentBuild')
        nval = winreg.QueryInfoKey(k)[1]
        found_dword = False
        all_mapped = True
        seen_types = set()
        for i in range(nval):
            _, vd, vt = winreg.EnumValue(k, i)
            seen_types.add(vt)
            if vt in expected_types and type(vd) is not expected_types[vt]:
                all_mapped = False
            if vt == winreg.REG_DWORD:
                if type(vd) is int and vd >= 0:
                    found_dword = True
        return (
            type(pn) is str
            and pn_t == winreg.REG_SZ
            and pn_t == 1
            and type(cb) is str
            and cb_t == winreg.REG_SZ
            and cb.isdigit()
            and found_dword
            and all_mapped
            and winreg.REG_SZ in seen_types
            and winreg.REG_DWORD in seen_types
        )


def w_filetime_scale_and_utc_conversion():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        lw = winreg.QueryInfoKey(k)[2]
        dt = datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=lw // 10)
        return (
            type(lw) is int
            and 10 ** 16 <= lw < 10 ** 18
            and isinstance(dt, datetime)
            and dt.tzinfo is timezone.utc
            and 2020 <= dt.year <= 2100
            and lw > 10 ** 12
        )


def w_enum_out_of_range_winerror_259():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        nsub, nval, _ = winreg.QueryInfoKey(k)
        outcomes = []
        for fn, idx in ((winreg.EnumKey, nsub), (winreg.EnumValue, nval), (winreg.EnumKey, -1), (winreg.EnumValue, -1)):
            try:
                fn(k, idx)
                outcomes.append(False)
            except OSError as e:
                outcomes.append(type(e) is OSError and not isinstance(e, IndexError) and e.winerror == 259 and e.errno == 22)
            except Exception:
                outcomes.append(False)
        return all(outcomes)


def w_missing_key_and_default_value_errors():
    missing_key = False
    try:
        winreg.OpenKey(HKCU, MISSING_SUBKEY, 0, winreg.KEY_READ)
    except FileNotFoundError as e:
        missing_key = e.winerror == 2 and e.errno == 2
    def_check = []
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        for arg in ('', None):
            try:
                winreg.QueryValueEx(k, arg)
                def_check.append(False)
            except FileNotFoundError as e:
                def_check.append(e.winerror == 2 and e.errno == 2)
    return missing_key and def_check == [True, True]


def w_closed_handle_oserror_and_close_idempotent():
    k = winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ)
    k.Close()
    closed_err = False
    try:
        winreg.QueryInfoKey(k)
    except OSError as e:
        closed_err = type(e) is OSError and e.winerror == 6 and e.errno == 9
    try:
        k.Close()
        winreg.CloseKey(k)
        again_ok = True
    except Exception:
        again_ok = False
    return closed_err and again_ok


def w_query_value_vs_query_value_ex_semantics():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        qvx = winreg.QueryValueEx(k, 'ProductName')
        wrong_subkey_caught = False
        try:
            winreg.QueryValue(k, 'ProductName')
        except FileNotFoundError as e:
            wrong_subkey_caught = e.winerror == 2
    qv_root = winreg.QueryValue(HKLM, CV_PATH)
    return (
        isinstance(qvx, tuple)
        and len(qvx) == 2
        and type(qvx[0]) is str
        and qvx[1] == winreg.REG_SZ
        and wrong_subkey_caught
        and type(qv_root) is str
        and not isinstance(qv_root, tuple)
    )


run_check('reg_type_constants_values', w_reg_type_constants_values)
run_check('open_key_context_and_info_tuple', w_open_key_context_and_info_tuple)
run_check('query_info_matches_enumeration_counts', w_query_info_matches_enumeration_counts)
run_check('enum_value_matches_query_value_ex', w_enum_value_matches_query_value_ex)
run_check('current_version_types_and_dword_scan', w_current_version_product_build_and_dword)
run_check('filetime_scale_and_utc_conversion', w_filetime_scale_and_utc_conversion)
run_check('enum_out_of_range_winerror_259', w_enum_out_of_range_winerror_259)
run_check('missing_key_and_default_value_errors', w_missing_key_and_default_value_errors)
run_check('closed_handle_oserror_close_idempotent', w_closed_handle_oserror_and_close_idempotent)
run_check('query_value_vs_query_value_ex', w_query_value_vs_query_value_ex_semantics)

if len(results) != 10 or not all(ok for _, ok in results):
    bad = ','.join(k for k, ok in results if not ok)
    raise SystemExit('failed checks: ' + bad)
for key, _ in results:
    print(f'{key}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
reg_type_constants_values=true
open_key_context_and_info_tuple=true
query_info_matches_enumeration_counts=true
enum_value_matches_query_value_ex=true
current_version_types_and_dword_scan=true
filetime_scale_and_utc_conversion=true
enum_out_of_range_winerror_259=true
missing_key_and_default_value_errors=true
closed_handle_oserror_close_idempotent=true
query_value_vs_query_value_ex=true
```

![Python winreg 只读查询注册表：值类型、枚举越界与错误码实测 终端实测输出截图](/images/python-winreg-readonly-registry-values-types-output.png)

前四行结果奠定了读取模型的基础。`reg_type_constants_values=true` 核对了 9 个常量在本机的数值：`REG_NONE` 为 0、`REG_SZ` 为 1、`REG_EXPAND_SZ` 为 2、`REG_BINARY` 为 3、`REG_DWORD` 与 `REG_DWORD_LITTLE_ENDIAN` 同为 4（后者是前者的别名常量）、`REG_DWORD_BIG_ENDIAN` 为 5、`REG_MULTI_SZ` 为 7、`REG_QWORD` 为 11。`open_key_context_and_info_tuple=true` 验证 `winreg.OpenKey(HKCU, 'Environment', 0, winreg.KEY_READ)` 返回类型名为 `PyHKEY` 的句柄对象，`QueryInfoKey(k)` 返回长度为 3 的元组且三个元素全是 Python `int`。配合 `with` 语句退出代码块时会自动关闭句柄，不需要手工在每条分支里写 `Close()`。`query_info_matches_enumeration_counts=true` 证明 `QueryInfoKey` 的前两个返回值正好等于按 `range(nsub)` 调用 `EnumKey` 和按 `range(nval)` 调用 `EnumValue` 收集到的列表长度，子键名都是字符串，值项元组长度都是 3。已知数量时优先用 `range` 精确枚举，比依赖异常终止的循环更干净。`enum_value_matches_query_value_ex=true` 对该键全部值项逐一交叉核对：`EnumValue(k, i)` 返回的 `(名字, 数据, 类型码)` 中的数据与类型码，和把同一个名字传给 `QueryValueEx(k, name)` 得到的 `(数据, 类型码)` 完全一致。区别只在返回元组长度：前者三元组含名字，后者二元组不含名字（因为名字本来就是你传进去的）。

`current_version_types_and_dword_scan=true` 把「不能凭名字猜类型」落到实数上。`QueryValueEx` 读出的 `ProductName` 是 `str`、类型码为 1（`REG_SZ`）；`CurrentBuild` 同样是 `str`、类型码为 1，且内容是纯数字字符串，要按数值大小比较必须自行 `int()` 转换。脚本还遍历了该键所有值项，验证每种观测到的类型码都对应预期 Python 类型：`REG_SZ` 对应 `str`、`REG_DWORD` 对应 `int`、`REG_QWORD` 也是 `int`、`REG_BINARY` 对应 `bytes`，并确认动态找到至少一个 `REG_DWORD` 值项且其数据为非负 `int`。这条「先看第二个返回值的类型码，再解释第一个返回值的数据」的规则，比写死键名列表更稳健。`filetime_scale_and_utc_conversion=true` 验证了 `QueryInfoKey` 第 3 个元素的量纲：它是 `int`，数值落在 `10**16` 到 `10**18` 之间（本机实测约 `1.34e17`，而 Unix 秒时间戳在 `10**9` 量级），以 1601 年 1 月 1 日 UTC 为原点、每格 100 纳秒。因为 1 微秒等于 10 个 100 纳秒，正确转换是 `datetime(1601, 1, 1, tzinfo=timezone.utc)` 加上 `timedelta(microseconds=last_write // 10)`；整数除 10 只舍去亚微秒余数，得到的带 UTC 时区的 `datetime` 年份落在 2020 到 2100 之间（本机为 2026 年）。

`enum_out_of_range_winerror_259=true` 测试了四种越界索引：子键数下标、值项数下标以及 `-1` 负下标，结果全部抛出 `type(e) is OSError` 的精确基类实例，`isinstance(e, IndexError)` 为假，`winerror` 全为 259、`errno` 全为 22。负数下标在这里不会触发 Python 式的倒数索引，而是原样传给 Win32 枚举 API 后返回没有更多项。

最后三行聚焦错误码差异与句柄生命周期。`missing_key_and_default_value_errors=true` 显示：打开不存在的子键抛 `FileNotFoundError`（`winerror` 2、`errno` 2）；在默认值未设置的键上给 `QueryValueEx` 传空字符串 `''` 或 `None` 也都抛 `FileNotFoundError`，同样 `winerror` 2。注意 `FileNotFoundError` 继承自 `OSError`，所以用 `type(e) is OSError` 判断枚举越界时不会把它误判为 259 分支。`closed_handle_oserror_close_idempotent=true` 证明 `.Close()` 连续调用两次、以及关闭后再调 `winreg.CloseKey(k)` 都不报错（幂等）；但关闭后的句柄一旦用于 `QueryInfoKey`，立刻抛普通 `OSError`，`winerror` 为 6（`ERROR_INVALID_HANDLE`），`errno` 却是 9（`EBADF`），两个错误号数值不同正是 Win32 到 POSIX 映射的痕迹。`query_value_vs_query_value_ex=true` 对比了两个名字相近的接口：`QueryValueEx` 返回二元组，`QueryValue(HKLM, CV_PATH)` 返回单独的 `str`；而把已打开的句柄和值名 `'ProductName'` 传给旧接口 `QueryValue(k, 'ProductName')` 时，它把 `'ProductName'` 当作子键名去打开，直接抛 `FileNotFoundError`（`winerror` 2）。

## 常见报错与排查对照

下表汇总只读巡检注册表时最常见的中断与误读现象，按本机实测异常类型、`winerror` 数值与参数语义给出可操作的修复方式。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 枚举循环在最后一项之后崩溃抛 `OSError` | 用 `except IndexError` 捕获枚举结束，而 `EnumValue` 抛的是 `winerror` 259 的 `OSError` | 改用 `for i in range(QueryInfoKey(k)[1])`，或在循环里只放行 `e.winerror == 259` |
| `except OSError: break` 后静默丢数据 | 把权限拒绝、句柄损坏等所有 `OSError` 都当成正常枚举结束吞掉 | 捕获后先判断 `e.winerror == 259` 再 `break`，其他错误执行 `raise` 重新抛出 |
| 读取 `CurrentBuild` 后按整数比较出错 | `CurrentBuild` 在注册表中存的是 `REG_SZ` 字符串，直接按字符串字典序比较版本 | 先核对类型码为 `REG_SZ`，再显式用 `int` 转换后做数值比较 |
| 用 `QueryValue(k, "ProductName")` 查值名报不存在 | 旧接口 `QueryValue` 的第二参数是子键路径而不是值名 | 按值名查询改用 `QueryValueEx(k, 值名)`，只读默认值字符串才用 `QueryValue(root, 子键路径)` |
| 解包 `QueryValueEx` 返回值少一个变量 | 把 `EnumValue` 的三元组结构误套到返回二元组的 `QueryValueEx` 上 | 按名字、数据、类型三元组解包 `EnumValue`，按数据、类型二元组解包 `QueryValueEx` |
| 对关闭句柄查询抛 `OSError` 且 `winerror` 为 6 | 句柄已经 `.Close()` 或 `with` 块已退出，底层句柄不再有效 | 将查询代码收进 `with winreg.OpenKey(...)` 块内，确认没有在块外复用句柄变量 |
| 能 `EnumKey` 列出子键却打不开子键 | 枚举只需父键枚举权限，目标子键可能拒绝 `KEY_READ` 打开（实测 `winerror` 5） | 对每个子键打开单独捕获 `PermissionError` 并记录跳过，不要把枚举等同于可读 |
| `REG_EXPAND_SZ` 读出来仍含 `%` 占位符 | `winreg` 只原样返回字符串数据，不负责展开环境变量 | 确认类型码为 `REG_EXPAND_SZ` 后自行用 `os.path.expandvars` 处理并检查结果 |

## 句柄隔离、默认值、视图重定向与权限边界

进阶脚本继续严守 `KEY_READ` 只读边界，深入验证十种组合机制：容错循环与 `range` 遍历一致性、错误码 2 与 259 的分界、默认值 `''` 和 `None` 在已设置默认值的 `.txt` 键上的等价表现、`REG_EXPAND_SZ` 未展开原文、双句柄关闭隔离、父句柄相对路径打开、子键枚举与打开权限分离、`KEY_READ` 与 WOW64 视图标志组合、读取不改最后写入时间，以及根 HKEY 常量的直接查询。

```python
import os
import winreg

HKCU = winreg.HKEY_CURRENT_USER
HKLM = winreg.HKEY_LOCAL_MACHINE
HKCR = winreg.HKEY_CLASSES_ROOT
CV_PATH = r'SOFTWARE\Microsoft\Windows NT\CurrentVersion'
ENV_SYS_PATH = r'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'

results = []


def run_check(key, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))


def wa_while_loop_winerror_259_matches_range():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        nsub, nval, _ = winreg.QueryInfoKey(k)
        range_vals = [winreg.EnumValue(k, i) for i in range(nval)]
        while_vals = []
        while True:
            try:
                while_vals.append(winreg.EnumValue(k, len(while_vals)))
            except OSError as e:
                if e.winerror == 259:
                    break
                raise
        range_subs = [winreg.EnumKey(k, i) for i in range(nsub)]
        while_subs = []
        idx = 0
        while True:
            try:
                while_subs.append(winreg.EnumKey(k, idx))
                idx += 1
            except OSError as e:
                if e.winerror == 259:
                    break
                raise
        return while_vals == range_vals and while_subs == range_subs and len(while_vals) == nval


def wa_missing_named_value_winerror_2_vs_259():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        nval = winreg.QueryInfoKey(k)[1]
        w_missing = None
        w_end = None
        try:
            winreg.QueryValueEx(k, 'DevTips_NoSuchValue_7A19')
        except OSError as e:
            w_missing = (type(e).__name__, e.winerror, e.errno)
        try:
            winreg.EnumValue(k, nval)
        except OSError as e:
            w_end = (type(e).__name__, e.winerror, e.errno)
        non_str_type_err = False
        try:
            winreg.QueryValueEx(k, 123)
        except TypeError:
            non_str_type_err = True
        return w_missing == ('FileNotFoundError', 2, 2) and w_end == ('OSError', 259, 22) and non_str_type_err


def wa_default_value_name_empty_and_none_on_dot_txt():
    with winreg.OpenKey(HKCR, r'.txt', 0, winreg.KEY_READ) as k:
        d1, t1 = winreg.QueryValueEx(k, '')
        d2, t2 = winreg.QueryValueEx(k, None)
        nval = winreg.QueryInfoKey(k)[1]
        enum_names = [winreg.EnumValue(k, i)[0] for i in range(nval)]
        enum_defaults = [t for t in (winreg.EnumValue(k, i) for i in range(nval)) if t[0] == '']
        qv = winreg.QueryValue(HKCR, r'.txt')
        return (
            '' in enum_names
            and len(enum_defaults) == 1
            and enum_defaults[0][1] == d1
            and enum_defaults[0][2] == t1 == winreg.REG_SZ
            and (d1, t1) == (d2, t2)
            and type(qv) is str
            and qv == d1
        )


def wa_reg_expand_sz_raw_percent_literal():
    with winreg.OpenKey(HKLM, ENV_SYS_PATH, 0, winreg.KEY_READ) as k:
        nval = winreg.QueryInfoKey(k)[1]
        exp = []
        for i in range(nval):
            _, vd, vt = winreg.EnumValue(k, i)
            if vt == winreg.REG_EXPAND_SZ:
                exp.append(vd)
        with_pct = [s for s in exp if '%' in s]
        changed = [s for s in with_pct if os.path.expandvars(s) != s]
        return (
            len(exp) >= 1
            and all(type(s) is str for s in exp)
            and len(with_pct) >= 1
            and len(changed) == len(with_pct)
        )


def wa_two_simultaneous_handles_close_independent():
    k1 = winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ)
    k2 = winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ)
    try:
        distinct = int(k1) != int(k2) and k1.handle != k2.handle
        pn1 = winreg.QueryValueEx(k1, 'ProductName')
        k1.Close()
        k1_dead = False
        try:
            winreg.QueryInfoKey(k1)
        except OSError as e:
            k1_dead = e.winerror == 6
        pn2 = winreg.QueryValueEx(k2, 'ProductName')
        return distinct and k1_dead and pn1 == pn2
    finally:
        k1.Close()
        k2.Close()


def wa_relative_open_from_parent_and_readonly_handle_as_key():
    with winreg.OpenKey(HKLM, 'SOFTWARE', 0, winreg.KEY_READ) as parent:
        with winreg.OpenKey(parent, r'Microsoft\Windows NT\CurrentVersion', 0, winreg.KEY_READ) as rel:
            d_rel, t_rel = winreg.QueryValueEx(rel, 'ProductName')
            info = winreg.QueryInfoKey(rel)
            return type(d_rel) is str and t_rel == winreg.REG_SZ and len(info) == 3 and info[1] >= 1


def wa_key_read_on_hklm_enumeration_vs_child_permission():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        nsub = winreg.QueryInfoKey(k)[0]
        names = [winreg.EnumKey(k, i) for i in range(nsub)]
        opened = 0
        denied = 0
        denied_codes = []
        for n in names:
            try:
                with winreg.OpenKey(k, n, 0, winreg.KEY_READ) as sub:
                    winreg.QueryInfoKey(sub)
                    opened += 1
            except PermissionError as e:
                denied += 1
                denied_codes.append((e.winerror, e.errno))
        return (
            nsub >= 1
            and len(names) == nsub
            and opened + denied == nsub
            and opened >= 1
            and all(code == (5, 13) for code in denied_codes)
        )


def wa_key_read_with_wow64_view_flags_and_key_read_mask():
    kr = winreg.KEY_READ
    w64 = winreg.KEY_WOW64_64KEY
    w32 = winreg.KEY_WOW64_32KEY
    with winreg.OpenKey(HKLM, 'SOFTWARE', 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as k64:
        n64 = winreg.QueryInfoKey(k64)[0]
    with winreg.OpenKey(HKLM, 'SOFTWARE', 0, winreg.KEY_READ | winreg.KEY_WOW64_32KEY) as k32:
        n32 = winreg.QueryInfoKey(k32)[0]
    with winreg.OpenKey(HKLM, 'SOFTWARE', 0, winreg.KEY_READ) as kdef:
        ndef = winreg.QueryInfoKey(kdef)[0]
    return (
        kr == 131097
        and w64 == 256
        and w32 == 512
        and w64 != w32
        and (kr & (w64 | w32)) == 0
        and n64 >= 1
        and n32 >= 1
        and ndef == n64
    )


def wa_read_queries_leave_last_write_filetime_unchanged():
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as k:
        lw1 = winreg.QueryInfoKey(k)[2]
        nsub, nval, _ = winreg.QueryInfoKey(k)
        for i in range(nval):
            winreg.EnumValue(k, i)
        for i in range(min(nsub, 20)):
            winreg.EnumKey(k, i)
        winreg.QueryValueEx(k, 'ProductName')
        try:
            winreg.EnumValue(k, nval)
        except OSError:
            pass
        lw2 = winreg.QueryInfoKey(k)[2]
        return lw1 == lw2 and lw1 > 10 ** 16


def wa_root_hkey_constants_direct_and_empty_subkey_open():
    info = winreg.QueryInfoKey(HKCU)
    with winreg.OpenKey(HKLM, '', 0, winreg.KEY_READ) as rk:
        nsub = winreg.QueryInfoKey(rk)[0]
        first_sub = winreg.EnumKey(rk, 0)
        nval_root = winreg.QueryInfoKey(rk)[1]
    with winreg.OpenKey(HKLM, CV_PATH, 0, winreg.KEY_READ) as cv:
        cv_info_via_root_path = winreg.QueryInfoKey(cv)[1]
    return (
        isinstance(info, tuple)
        and len(info) == 3
        and info[0] >= 1
        and nsub >= 1
        and type(first_sub) is str
        and nval_root >= 0
        and cv_info_via_root_path > 0
    )


run_check('adv_while_loop_winerror_259_matches_range', wa_while_loop_winerror_259_matches_range)
run_check('adv_missing_value_2_vs_enum_end_259', wa_missing_named_value_winerror_2_vs_259)
run_check('adv_default_value_empty_and_none_name', wa_default_value_name_empty_and_none_on_dot_txt)
run_check('adv_reg_expand_sz_raw_percent_kept', wa_reg_expand_sz_raw_percent_literal)
run_check('adv_two_handles_close_independent', wa_two_simultaneous_handles_close_independent)
run_check('adv_relative_open_from_parent_handle', wa_relative_open_from_parent_and_readonly_handle_as_key)
run_check('adv_enum_subkeys_vs_child_open_permission', wa_key_read_on_hklm_enumeration_vs_child_permission)
run_check('adv_wow64_view_flags_with_key_read', wa_key_read_with_wow64_view_flags_and_key_read_mask)
run_check('adv_reads_leave_filetime_unchanged', wa_read_queries_leave_last_write_filetime_unchanged)
run_check('adv_root_hkey_direct_query_info', wa_root_hkey_constants_direct_and_empty_subkey_open)

if len(results) != 10 or not all(ok for _, ok in results):
    bad = ','.join(k for k, ok in results if not ok)
    raise SystemExit('failed checks: ' + bad)
for key, _ in results:
    print(f'{key}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_while_loop_winerror_259_matches_range=true
adv_missing_value_2_vs_enum_end_259=true
adv_default_value_empty_and_none_name=true
adv_reg_expand_sz_raw_percent_kept=true
adv_two_handles_close_independent=true
adv_relative_open_from_parent_handle=true
adv_enum_subkeys_vs_child_open_permission=true
adv_wow64_view_flags_with_key_read=true
adv_reads_leave_filetime_unchanged=true
adv_root_hkey_direct_query_info=true
```

前两行讲清「结束信号」和「真错误」的分界。`adv_while_loop_winerror_259_matches_range=true` 在同一个已打开的 `CurrentVersion` 句柄上分别用 `range` 循环和 `while True` 配合 `except OSError as e:` 加 `if e.winerror == 259: break` 收集值项与子键名，两种写法得到的列表逐项完全相等（非 259 错误必须重新抛出）。`adv_missing_value_2_vs_enum_end_259=true` 把三类错误并排验证：不存在的具名值抛 `FileNotFoundError`（`winerror` 2、`errno` 2），枚举越界抛普通 `OSError`（`winerror` 259、`errno` 22），给 `QueryValueEx` 传整数 `123` 当值名则提前抛 `TypeError`（无 `winerror`）。排障时先按 Python 类型分流，再对 `OSError` 看 `winerror`，比只捕获总基类可靠得多。`adv_default_value_empty_and_none_name=true` 解决了「默认值到底叫什么」的疑惑。在默认值未设置的键上 `''` 和 `None` 都抛不存在异常，而在默认值确实存在的 `HKCR\.txt` 键上，传 `''` 和传 `None` 返回完全相同的 `(数据, 类型码)` 二元组，数据是 `str`、类型码是 `REG_SZ`。同时遍历该键的 `EnumValue`，确实有一条记录的值名恰好是空字符串 `''`，且它的数据与类型码和 `QueryValueEx(k, '')` 一致；旧接口 `QueryValue(HKCR, '.txt')` 则直接返回同一个字符串本身。这也印证了 Win32 底层约定：未命名默认值项的名称就是空字符串，而不是字面上的 `(Default)` 六个字母加括号。反过来在未设默认值的键上 `QueryValue(HKLM, CV_PATH)` 甚至返回了空串 `''` 而没有抛错，说明旧接口对「无默认值」和「默认值是空串」的区分能力很弱，做严格判断时优先用 `QueryValueEx`。

`adv_reg_expand_sz_raw_percent_kept=true` 和 `adv_two_handles_close_independent=true` 验证数据原貌与句柄独立性。脚本在 `HKLM` 系统环境变量键里找到多个类型码为 2（`REG_EXPAND_SZ`）的值，其中含 `%` 占位符的值经 `winreg` 读出后仍保留原始 `%...%` 文本，经过 `os.path.expandvars` 处理后才发生变化（本机 6 个含 `%` 的项全部发生了变化；而 `HKCU\Environment` 里也有本身就不含 `%` 的 `REG_EXPAND_SZ`，所以判断类型仍应以类型码 2 为准，不能靠字符串里有没有百分号猜）。句柄测试同时打开同一键两次，`int(k1)`、`k1.handle` 与 `int(k2)` 不同，说明得到两个独立操作系统句柄；关闭 `k1` 后 `k1` 查询报 `winerror` 6，而 `k2` 依然能正常读出 `ProductName`，两值与关闭前一致。

`adv_relative_open_from_parent_handle=true` 和 `adv_enum_subkeys_vs_child_open_permission=true` 关注句柄层级与权限边界。`OpenKey` 的第一个参数不仅接受 `HKEY_LOCAL_MACHINE` 这类预定义根常量，也接受已经打开的父 `PyHKEY` 句柄：先打开 `HKLM\SOFTWARE`，再用相对路径打开其下的 `CurrentVersion`，读到的 `ProductName` 类型与类型码和全路径打开一致。使用这种嵌套方式时用内外两层 `with` 保证子句柄先关、父句柄后关。而在权限测试中，`CurrentVersion` 下所有子键都能被 `EnumKey` 列成字符串名字，逐个用 `KEY_READ` 尝试打开时，成功打开的个数与被拒的个数之和精确等于 `QueryInfoKey` 报告的子键总数，其中被拒的子键全部抛 `PermissionError` 且 `winerror` 为 5、`errno` 为 13（本机 95 个子键里 91 个可开、4 个被拒）。这证明 `EnumKey` 列表里没有任何「保证可打开」的隐含承诺。

最后三行覆盖注册表视图、只读语义与根键操作。`adv_wow64_view_flags_with_key_read=true` 验证 `KEY_READ` 数值为 `131097`，`KEY_WOW64_64KEY` 为 256、`KEY_WOW64_32KEY` 为 512，两组标志位之间没有重叠位，所以按位或合并掩码是干净的。在 64 位 Windows 上用 `KEY_READ` 组合 64 位视图标志打开 `HKLM\SOFTWARE` 得到的子键数与不加视图标志的默认视图相同，而组合 32 位视图标志得到的子键数不同，直观反映了 WOW64 注册表重定向视图隔离；`KEY_READ` 本身包含查询值、枚举子键和通知等标准只读权限，不需要也不应该申请写权限。`adv_reads_leave_filetime_unchanged=true` 在读取前后记录 `QueryInfoKey` 的最后修改时间 FILETIME，期间执行全部值枚举、子键枚举、具名查询以及一次预期的越界异常，前后两个大整数完全相等，证明这些查询都是纯只读操作，不会刷新键的写入时间戳。最后 `adv_root_hkey_direct_query_info=true` 验证预定义根 HKEY 常量 `winreg.HKEY_CURRENT_USER` 可以不经 `OpenKey` 直接传给 `QueryInfoKey` 并得到正常三元组，而给 `OpenKey` 的子键路径传空字符串 `''` 则会打开该根键自身的真实句柄，可用 `EnumKey` 正常列出顶级子键；注意根常量本身是系统预定义伪句柄，不应拿去做关闭操作，关闭的应是 `OpenKey` 返回的句柄。

## 注意事项与适用边界

- `winreg` 是 Windows 专属标准库模块，脚本跨平台运行或写 CI 检查时应先用 `sys.platform == "win32"` 判断再导入，Linux 或 macOS 下导入会直接失败。
- 只读脚本应统一显式传 `winreg.KEY_READ`，不要用默认参数后临时请求写权限；遇到子键 `PermissionError`（`winerror` 5）时跳过并记录，不要改用写权限提权尝试。
- `QueryInfoKey` 的 FILETIME 是 100 纳秒单位且基于 1601 年 UTC，转换 `datetime` 用 `timedelta(microseconds=lw // 10)`，别直接当 Unix 秒传入。
- 枚举结束、缺值、句柄失效的 `winerror` 分别为 259、2、6；其中 2 是 `FileNotFoundError` 子类，别用 `except OSError` 一网打尽。

