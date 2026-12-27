---
title: platform 平台探测：版本号假象与 architecture 回退
slug: python-platform-uname-architecture-win32ver
summary: 判 Win11 读 release，architecture 非解释器路径回退空 linkage。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-10'
publishedAt: '2026-08-10'
tags:
- python
- stdlib
- platform
- windows
---

在 Windows 上用标准库 platform 做系统与解释器身份探测时，最稳妥的纪律是版本判断读 release 或 win32_ver 首项、文件位宽与格式判断同时检查 architecture 返回元组的两个分量、以及 uname 字段一律按值比较。

很多跨平台脚本在 Windows 11 上翻车，是因为看到 system 为 Windows 就顺手写 `version` 以 `11` 开头判断系统大版本，结果本机实测 `platform.release()` 返回字符串 `11`，而 `platform.version()` 返回 `10.0.26300`，连 `win32_ver()` 四元组的第二项也仍然是 `10.0.26300`。更反直觉的是 `architecture`：它在 Unix 上依赖外部 `file` 命令解析二进制头，而在 `win32` 平台上 `_syscmd_file` 函数一上来就直接返回默认空串，根本不打开目标文件；于是真实解释器路径能得到 `64bit` 配 `WindowsPE`，其它任何路径（哪怕是把真 PE 二进制原样复制成另一个文件名）都静默返回 `64bit` 配空字符串 linkage。

`platform.uname()` 返回的 `uname_result` 也不是普通六元命名元组那么简单。本机 Python 3.13.10 的 `platform.py` 里，它继承自只有 5 个槽位的命名元组基类，把 `processor` 字段改成一个惰性缓存属性，再通过重写迭代、下标和长度协议对外伪装成 6 元素元组。这直接解释了为什么 `len(u)` 是 6、`_fields` 有 6 个名字、按属性访问 `processor` 能拿到 CPU 型号串，而 `repr(u)` 打印出来却只有前 5 个字段、完全看不到 `processor`。把它当成普通 namedtuple 做日志序列化或调试比对的人，往往会漏掉处理器信息或误判两次结果不一致。

本篇把 `platform` 分成三组能力逐一实机核对：操作系统身份四件套（`system`、`release`、`version`、`machine`）与 `node`、`processor`、`uname`、`win32_ver`；解释器构建信息族（`python_version` 到 `python_build`）与 `sys` 的对应关系；跨平台兼容函数在 Windows 上的空值回退（`libc_ver`、`mac_ver`、`system_alias` 以及已移除的 `linux_distribution`）。正文中主机名 `node` 与 `processor` 的具体字符串来自本机实测，跨机器部署脚本只应把它们当动态观测值或一致性变量使用，绝不能硬编码进断言。

## 操作与核心参数

下面这段核心代码只依赖标准库并在独立临时目录中完成全部文件测试，演示如何在同一进程内同时验证 `uname` 的惰性字段与值比较、`win32_ver` 的四元组结构，以及 `architecture` 对真解释器和四种非默认路径的分层回退。代码特意把 Python 解释器本体复制成临时目录里的 `copied_python.exe` 再测一次 `architecture`，用实机结果证明 Windows 分支并没有去读取文件里的 PE 头，而是只做了路径字符串是否等于 `sys.executable` 的比较。

阅读输出时重点看 `linkage` 后面的引号内容：真实解释器显示 `linkage` 为 `WindowsPE`，而不存在文件、伪造 MZ 头文件、普通文本文件和改名复制的真实 PE 四项全部显示 `linkage` 为空字符串。第一行打印的 `release` 与 `version` 并排摆在一起，可以直观看到 Windows 11 的 `release` 是 `11` 而 `version` 仍以 `10.0` 开头；最后一行确认临时目录已随上下文管理器退出自动清理。

```python
import os
import platform
import shutil
import sys
import tempfile

sys.stdout.reconfigure(newline='\n')
u = platform.uname()
assert type(u).__name__ == 'uname_result' and isinstance(u, tuple) and u == platform.uname()
assert u._fields == ('system', 'node', 'release', 'version', 'machine', 'processor')
assert all(getattr(u, f) == u[i] for i, f in enumerate(u._fields))
assert 'processor=' not in repr(u) and len(u._asdict()) == 6
assert platform.system() == 'Windows' and platform.release() == '11'
assert platform.version() == '10.0.26300' and not platform.version().startswith('11')
assert platform.python_version_tuple() == ('3', '13', '10')
assert platform.win32_ver() == ('11', '10.0.26300', 'SP0', 'Multiprocessor Free')
assert platform.libc_ver() == ('', '') and platform.mac_ver() == ('', ('', '', ''), '')
assert not hasattr(platform, 'linux_distribution')
def fmt(a):
    return f'{a[0]} linkage={a[1]!r}'
a_self = platform.architecture()
a_exe = platform.architecture(sys.executable)
assert a_self == ('64bit', 'WindowsPE') and a_exe == a_self
with tempfile.TemporaryDirectory() as td:
    fake, txt = os.path.join(td, 'fake.exe'), os.path.join(td, 'note.txt')
    miss, cp = os.path.join(td, 'missing.exe'), os.path.join(td, 'copied_python.exe')
    with open(fake, 'wb') as f:
        f.write(b'MZ' + b'\x00' * 200)
    with open(txt, 'wb') as f:
        f.write(b'plain text\n')
    shutil.copyfile(sys.executable, cp)
    a_miss, a_fake = platform.architecture(miss), platform.architecture(fake)
    a_txt, a_cp = platform.architecture(txt), platform.architecture(cp)
assert all(a == ('64bit', '') for a in (a_miss, a_fake, a_txt, a_cp))
print('os=' + platform.system(), 'release=' + platform.release(), 'version=' + platform.version())
print('machine=' + platform.machine(), 'python=' + platform.python_version(), 'impl=' + platform.python_implementation())
print('win32_ver=' + '/'.join(platform.win32_ver()))
print('uname_fields_ok=True index_match=True repr_omits_processor=True')
print('arch_self=' + fmt(a_self), 'arch_exe=' + fmt(a_exe))
print('arch_missing=' + fmt(a_miss), 'arch_fake=' + fmt(a_fake))
print('arch_txt=' + fmt(a_txt), 'arch_real_pe_copy=' + fmt(a_cp))
print('temp_dir_cleaned=' + str(not os.path.exists(td)))
```

| Windows 11 实测值与关键边界 | 返回结构与类型 | Windows 11 实测值与关键边界 |
|---|---|---|
| `platform.uname()` | 返回 `uname_result`，是 tuple 子类实例，`_fields` 声明 6 个字段名 | 字段依次为 system、node、release、version、machine、processor；`processor` 惰性求值，值比较用 双等号运算符 |
| `platform.win32_ver()` | 返回长度为 4 的普通 `tuple`，4 个元素全是 `str` | 本机为 11、10.0.26300、SP0、Multiprocessor Free；首项 release 与系统版本号不是同一字符串 |
| `platform.architecture()` | 返回 `(bits, linkage)` 二元素普通元组，默认参数为 `sys.executable` | 默认与传 `sys.executable` 返回 64bit 和 WindowsPE；`bits` 默认按指针字节数乘 8 计算 |
| `platform.architecture(p)` | 参数 `p` 为其它路径或空串时返回 `(bits, linkage)` 预设结果 | 文件不存在、假 MZ、文本文件、目录甚至真 PE 副本都返回 64bit 与空串 linkage，不抛异常 |
| `python_version_tuple()` | 返回普通 `tuple`，元素全部是字符串而非整数 | 本机精确为字符串三元组 3、13、10；`python_version()` 返回 `3.13.10`，是 `sys.version` 的前缀 |
| `python_build()` 与分支族 | `python_build` 返回 2 元素 tuple，其余分支函数返回 `str` | 分支为 tags/v3.13.10，修订号 `4fd8843`，编译器 `MSC v.1944 64 bit (AMD64)`，实现名 `CPython` |
| `libc_ver` 与 `mac_ver` | `libc_ver` 返回二元组，`mac_ver` 返回含三元组的嵌套三元组 | Windows 上 `libc_ver` 为两个空串；`mac_ver` 外层长度是 3，第二项本身又是长度 3 的空串元组 |

## 安装包架构门禁与 Windows 11 兼容分支判别

假设你在写一个 Windows 桌面软件的安装器前置检查脚本，需要根据当前运行环境决定是否允许继续安装 64 位组件，并为 Windows 11 开启专属分支。最常见也最危险的做法是：用 `platform.version()` 是否以 `10` 开头判断系统太旧直接拒绝，或者看到 `architecture(某路径)[0]` 返回 `64bit` 就认定对方传进来的 DLL 或 EXE 一定是 64 位 PE 文件。在本机实测事实面前这两步都会出错：Windows 11 的 `version()` 恰恰以 `10.0` 开头，而随便一个不存在的文件或文本文件传给 `architecture()` 也都返回第一位为 `64bit` 的元组。

正确的门禁顺序应当先把「解释器身份」与「任意文件身份」分开处理。对操作系统版本，直接取 `platform.release() == "11"`（或调用 `win32_ver()` 取首项），若需要构建号细分（例如区分 Windows 11 早期 22000 与后续 26100 系列），再对 `platform.version()` 或 `win32_ver()[1]` 按点号拆成整数元组比较，不要直接拿字符串比大小，因为字符串 `"9"` 在字典序上会大于 `"10"`。对运行中解释器的位数与格式，`platform.architecture()` 无参调用在 `sys.platform` 为 `win32` 时走 `_default_architecture` 回退得到 `WindowsPE`，它同样不等于扫描任意第三方二进制：如果业务确实要校验外部 EXE 是不是 PE 以及目标机器架构，应该读取文件头 DOS 头偏移与 PE 签名机器类型字段，或者使用专门的 PE 解析库，而不是依赖 `platform.architecture(自定义路径)` 的第二项。

把这段探测逻辑落到部署清单或诊断日志时，建议一次性采集 `system`、`release`、`version`、`machine`、`python_version`、`python_implementation` 和 `architecture()` 这些稳定结构信息，同时保留 `uname` 的六字段值用于现场排障。日志里若要输出 `uname`，优先显式拼接六个字段或转成字典并注明 `processor` 的取值规则，因为直接打印 `repr(u)` 会把处理器字段漏掉。涉及主机名 `node`（本机为 `justjavac-pc`）与处理器描述串（本机为 Intel64 Family 6 Model 183 Stepping 1, GenuineIntel）时，把它们作为诊断上下文记录即可，切勿写入跨机器共用的配置键或测试基线。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import inspect
import io
import platform
import sys
import warnings


def guard(fn):
    buf = io.StringIO()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            with contextlib.redirect_stderr(buf):
                return bool(fn())
    except Exception:
        return False


def check_system_release_version():
    s, r, v = platform.system(), platform.release(), platform.version()
    return (
        type(s) is str and type(r) is str and type(v) is str
        and s == 'Windows' and r == '11' and v == '10.0.26300'
        and v.count('.') == 2
    )


def check_win11_prefix_trap():
    return (
        platform.release() == '11'
        and platform.version().startswith('10.0')
        and not platform.version().startswith('11')
        and platform.win32_ver()[0] == '11'
        and platform.win32_ver()[1].startswith('10.0')
    )


def check_machine_processor():
    m, p = platform.machine(), platform.processor()
    return (
        type(m) is str and type(p) is str
        and m == 'AMD64' and m == m.upper()
        and p == 'Intel64 Family 6 Model 183 Stepping 1, GenuineIntel'
    )


def check_node_final():
    n = platform.node()
    u = platform.uname()
    return type(n) is str and n == 'justjavac-pc' and n == u.node and u.node == u[1]


def check_python_version_family():
    vt = platform.python_version_tuple()
    pv = platform.python_version()
    return (
        pv == '3.13.10' and type(pv) is str
        and type(vt) is tuple and vt == ('3', '13', '10')
        and all(type(x) is str for x in vt)
        and sys.version.startswith(pv)
        and sys.version_info[:3] == (3, 13, 10)
    )


def check_python_build_info():
    pb = platform.python_build()
    return (
        platform.python_implementation() == 'CPython'
        and platform.python_implementation().lower() == 'cpython'
        and platform.python_compiler() == 'MSC v.1944 64 bit (AMD64)'
        and platform.python_branch() == 'tags/v3.13.10'
        and platform.python_revision() == '4fd8843'
        and type(pb) is tuple and len(pb) == 2
        and pb == ('tags/v3.13.10:4fd8843', 'Dec  2 2025 15:08:18')
    )


def check_uname_shape_fields():
    u1, u2 = platform.uname(), platform.uname()
    fields = ('system', 'node', 'release', 'version', 'machine', 'processor')
    attrs_ok = all(getattr(u1, f) == u1[i] for i, f in enumerate(fields))
    dict_keys = sorted(u1._asdict().keys())
    expected_keys = ['machine', 'node', 'processor', 'release', 'system', 'version']
    return (
        type(u1).__name__ == 'uname_result'
        and isinstance(u1, tuple) and u1._fields == fields
        and u1 == u2 and attrs_ok and dict_keys == expected_keys
    )


def check_uname_values_repr():
    u = platform.uname()
    expected = (
        'Windows', 'justjavac-pc', '11', '10.0.26300', 'AMD64',
        'Intel64 Family 6 Model 183 Stepping 1, GenuineIntel',
    )
    r = repr(u)
    return (
        tuple(u) == expected
        and u.system == 'Windows' and u.release == '11' and u.version == '10.0.26300'
        and u.machine == 'AMD64' and u.processor == expected[5]
        and u._asdict()['processor'] == u[5]
        and 'processor=' not in r and 'system=' in r and 'machine=' in r
    )


def check_arch_self_pe():
    a0, a1 = platform.architecture(), platform.architecture(sys.executable)
    params = inspect.signature(platform.architecture).parameters
    return (
        type(a0) is tuple and type(a1) is tuple
        and a0 == ('64bit', 'WindowsPE') and a1 == ('64bit', 'WindowsPE')
        and a0[0] == '64bit' and a0[1] == 'WindowsPE'
        and list(params) == ['executable', 'bits', 'linkage']
        and params['executable'].default == sys.executable
        and params['bits'].default == '' and params['linkage'].default == ''
    )


def check_win32_ver_tuple():
    w1, w2 = platform.win32_ver(), platform.win32_ver()
    sig = str(inspect.signature(platform.win32_ver))
    return (
        type(w1) is tuple and len(w1) == 4 and w1 == w2
        and w1 == ('11', '10.0.26300', 'SP0', 'Multiprocessor Free')
        and all(type(x) is str for x in w1)
        and sig == "(release='', version='', csd='', ptype='')"
    )


def main():
    results = [
        ('system_release_version_match', guard(check_system_release_version)),
        ('win11_version_prefix_mismatch', guard(check_win11_prefix_trap)),
        ('machine_processor_identity', guard(check_machine_processor)),
        ('node_matches_uname_node', guard(check_node_final)),
        ('python_version_tuple_strings', guard(check_python_version_family)),
        ('python_build_family_consistent', guard(check_python_build_info)),
        ('uname_fields_and_index_equal', guard(check_uname_shape_fields)),
        ('uname_repr_hides_processor', guard(check_uname_values_repr)),
        ('architecture_self_is_windowspe', guard(check_arch_self_pe)),
        ('win32_ver_four_tuple_exact', guard(check_win32_ver_tuple)),
    ]
    assert len(results) == 10 and len({k for k, _ in results}) == 10
    assert all(v is True for _, v in results), [k for k, v in results if v is not True]
    sys.stdout.reconfigure(newline='\n')
    for k, _ in results:
        print(k + '=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
system_release_version_match=true
win11_version_prefix_mismatch=true
machine_processor_identity=true
node_matches_uname_node=true
python_version_tuple_strings=true
python_build_family_consistent=true
uname_fields_and_index_equal=true
uname_repr_hides_processor=true
architecture_self_is_windowspe=true
win32_ver_four_tuple_exact=true
```

![platform 平台探测：版本号假象与 architecture 回退 终端实测输出截图](/images/python-platform-uname-architecture-win32ver-output.png)

基础输出前十行按顺序覆盖系统标识、构建信息、uname 结构与两个核心函数返回值。`system_release_version_match=true` 确认 `system()`、`release()`、`version()` 都返回纯字符串，本机精确为 Windows、11、10.0.26300，`version` 恰好有两个点号分成三段数字。`win11_version_prefix_mismatch=true` 把最关键的反直觉点锁死：`release` 是 11 的同时 `version` 以 `10.0` 开头而不以 `11` 开头，`win32_ver()[1]` 同样如此。源码里 `win32_ver` 先取真实 NT 版本字符串，再把点号分隔转整数元组与 `_WIN32_CLIENT_RELEASES` 从高到低比对，表内 `(10, 0, 22000)` 映射为 `11`、`(6, 4, 0)` 映射为 `10`，所以构建号 `26300` 命中 `11` 档而原始 `version` 不改写；服务器系统另有 `_WIN32_SERVER_RELEASES` 表，跨 Server 判断更不应硬编码 `10.0` 前缀。`machine_processor_identity=true` 验证 `machine()` 为大写 AMD64 且等于自身大写，而 `processor()` 是本机完整 CPU 描述串，两者粒度完全不同。

第四至第六行聚焦节点名与 Python 构建身份。`node_matches_uname_node=true` 表明 `platform.node()`、`u.node` 与 `u[1]` 三者完全一致（本机为 `justjavac-pc`）；Windows 没有 `os.uname`，`uname()` 源码走异常回退分支用 `_node()` 生成该槽位，因此同源。`python_version_tuple_strings=true` 强调 `python_version_tuple()` 是普通元组且三个元素全是字符串（`3`、`13`、`10`），不要与 `sys.version_info` 的整数命名元组直接比相等；脚本同时验证了 `sys.version` 以 `python_version()` 为前缀且 `sys.version_info[:3]` 等于整数元组 `(3, 13, 10)`。`python_build_family_consistent=true` 核对 `python_implementation()` 为 `CPython`、编译器串 `MSC v.1944 64 bit (AMD64)`、分支 `tags/v3.13.10`、修订号 `4fd8843`，以及 `python_build()` 长度为 2 的元组 `("tags/v3.13.10:4fd8843", "Dec  2 2025 15:08:18")`——首项用冒号连接分支与修订号，排查「同版本号不同构建」时非常有用。

第七、八两行揭示 `uname_result` 最容易被忽略的结构细节。`uname_fields_and_index_equal=true` 确认类型名为 `uname_result`、`isinstance(u, tuple)` 为真、两次调用用 `==` 比较相等、`_fields` 是六个字段名的元组、六个属性分别等于 `u[0]` 到 `u[5]`，且 `sorted(u._asdict().keys())` 恰好是六个键的字母序。`uname_repr_hides_processor=true` 则验证了 `repr(u)` 包含 system、machine 标签却看不到 processor 标签，尽管 `u.processor`、`u[5]` 和字典里的值都能正常取出！翻看 Python 3.13.10 源码可知底层 `namedtuple` 只有 5 个位置槽位，`processor` 是 `functools.cached_property` 惰性属性，类里虽重写了 `_fields`、`__iter__`、`__getitem__`、`__len__`（因此 `len(u)` 为 6，而底层元组长度仍是 5）却没重写 `__repr__`，默认 repr 只格式化 5 个槽位。虽然模块级 `_uname_cache` 让同进程后续调用命中缓存对象，可移植代码仍应只用 `==` 比较值。

最后两行回到 `architecture` 与 `win32_ver` 的正常返回值和签名。`architecture_self_is_windowspe=true` 验证无参和传 `sys.executable` 都返回普通元组 `("64bit", "WindowsPE")`，并用 `inspect.signature` 确认参数依次是 `executable`、`bits`、`linkage`，其中 `executable` 默认值就是运行时 `sys.executable`（不要凭 Unix 印象以为默认值是 `None`），`bits` 与 `linkage` 默认空串。在 `win32` 下 `bits` 先由指针大小算出 `64bit`，`_syscmd_file` 返回空串后因路径等于 `sys.executable` 落入 `_default_architecture` 分支，把表里第二项 `WindowsPE` 填入 linkage。`win32_ver_four_tuple_exact=true` 验证 `win32_ver()` 返回普通 `tuple`（类型名就是 `tuple`）、长度 4、元素全为 `str`、两次调用相等，精确等于 `("11", "10.0.26300", "SP0", "Multiprocessor Free")`，且四个参数 `release`、`version`、`csd`、`ptype` 的默认值全为空字符串，与探针实测签名字符串一致。

## 常见报错与排查对照

下面这张表汇总了使用 `platform` 做平台与二进制探测时最容易误判或抛错的典型现场，尤其把「看起来成功返回但语义已回退」的静默假阳性单独列出来，方便在评审或排障时快速对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 误判 Win11 为 Win10 或报版本过低 | `platform.version()` 在 Win11 仍以 `10.0` 开头，被 `startswith` 误判 | 改用 `platform.release()` 或 `win32_ver()` 首项，构建号比较先转整数元组 |
| `architecture` 把假文件当 64 位 PE | 只读取返回元组第一位 `64bit`，忽略第二位 linkage 为空串 | 同时检查第二位是否为 `WindowsPE`，任意路径还需警惕它不读文件内容 |
| 硬编码 `architecture` 返回 `WindowsPE` | 把 `sys.executable` 得到的 `WindowsPE` 当成所有路径的通用结果 | 区分默认路径与自定义路径分支，外部二进制自行解析 PE 头机器类型 |
| 日志里 `uname` 丢失处理器型号 | `uname_result` 的 `processor` 是惰性属性，默认 `repr` 只打印 5 个槽位 | 显式读取 `u.processor` 或 `u._asdict()`，不要靠 `repr(u)` 收集完整六字段 |
| `python_version_tuple` 比较报 False | 拿字符串三元组与 `sys.version_info` 的整数命名元组直接比较 | 统一转成整数元组再比，或只用 双等号运算符 比较同类型字符串元组 |
| 跨平台代码引用 `linux_distribution` 报错 | 该旧 API 已在现代 Python 中移除，3.13 的 `platform` 不再提供 | 用 `hasattr` 防御或直接用 `platform.system()`、`freedesktop_os_release` 等现行接口（后者需实测） |
| 把 `node` 或 `processor` 写死进断言 | 主机名与 CPU 型号随机器变化，跨机器 CI 结果自然不同 | 只断言非空字符串与内部一致性，本机精确值仅用于本机核对 |

## 伪造文件回退矩阵与跨平台空值边界

进阶脚本把焦点放在 `architecture` 的静默回退矩阵、跨平台兼容函数在 Windows 上的返回值形状，以及多次调用的稳定性上。它在临时目录里构造不存在文件、带 MZ 魔数的垃圾二进制、纯文本文件、空文件、真实 Python PE 的改名副本和目录路径共六类输入，并配合显式 `bits` 与 `linkage` 预设参数做对照。

所有测试都在临时目录中完成并在退出时自动清理；进阶脚本同时验证了 `libc_ver`、`mac_ver`、`system_alias` 和五次重复采样的一致性，确保回退行为不是偶发现象。

```python
import contextlib
import inspect
import io
import os
import platform
import shutil
import sys
import tempfile
import warnings


def guard(fn):
    buf = io.StringIO()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            with contextlib.redirect_stderr(buf):
                return bool(fn())
    except Exception:
        return False


def arch_nonpe_state(p):
    a = platform.architecture(p)
    return (
        type(a) is tuple and len(a) == 2
        and a == ('64bit', '') and a == (a[0], a[1])
        and a[0] == '64bit' and a[1] == '' and type(a[1]) is str
    )


def check_missing_exe(td):
    p = os.path.join(td, 'definitely_missing_xyz_123.exe')
    return not os.path.exists(p) and arch_nonpe_state(p)


def check_fake_mz(td):
    p = os.path.join(td, 'fake.exe')
    with open(p, 'wb') as f:
        f.write(b'MZnot really a pe file' * 10)
    ok = arch_nonpe_state(p)
    with open(p, 'rb') as f:
        prefix = f.read(2)
    return ok and prefix == b'MZ'


def check_plain_text(td):
    p = os.path.join(td, 'plain.txt')
    with open(p, 'wb') as f:
        f.write(b'hello world\n')
    return arch_nonpe_state(p)


def check_real_pe_copy_presets(td):
    cp = os.path.join(td, 'copied_python.exe')
    shutil.copy2(sys.executable, cp)
    miss = os.path.join(td, 'nope.exe')
    empty_p = os.path.join(td, 'empty.exe')
    open(empty_p, 'wb').close()
    return (
        os.path.isfile(cp) and os.path.getsize(cp) == os.path.getsize(sys.executable)
        and arch_nonpe_state(cp) and arch_nonpe_state(empty_p)
        and platform.architecture(miss, '32bit', 'COFF') == ('32bit', 'COFF')
        and platform.architecture(sys.executable, '32bit', 'ELF') == ('32bit', 'WindowsPE')
    )


def check_dir_and_self_contrast(td):
    real = platform.architecture(sys.executable)
    dir_a = platform.architecture(td)
    return (
        real == ('64bit', 'WindowsPE') and real[1] == 'WindowsPE'
        and type(dir_a) is tuple and dir_a == ('64bit', '') and dir_a != real
        and real[0] == dir_a[0]
    )


def check_libc_ver_empty():
    sig = str(inspect.signature(platform.libc_ver))
    return (
        platform.libc_ver() == ('', '')
        and platform.libc_ver(sys.executable) == ('', '')
        and type(platform.libc_ver()) is tuple and len(platform.libc_ver()) == 2
        and sig == "(executable=None, lib='', version='', chunksize=16384)"
    )


def check_mac_ver_shape():
    m = platform.mac_ver()
    return (
        type(m) is tuple and len(m) == 3
        and m == ('', ('', '', ''), '')
        and m[1] == ('', '', '') and type(m[1]) is tuple and len(m[1]) == 3
        and m[2] == '' and m[0] == ''
    )


def check_linux_distribution_removed():
    names = ('system', 'release', 'version', 'machine', 'architecture', 'libc_ver', 'mac_ver', 'win32_ver')
    return (
        not hasattr(platform, 'linux_distribution')
        and all(hasattr(platform, n) for n in names)
    )


def check_system_alias_passthrough():
    a = platform.system_alias('Windows', '10', 'build')
    b = platform.system_alias('linux', '6.8', 'generic')
    return (
        a == ('Windows', '10', 'build') and type(a) is tuple
        and b == ('linux', '6.8', 'generic') and type(b) is tuple
    )


def check_repeat_5_stable():
    snap = []
    for _ in range(5):
        snap.append((
            platform.system(), platform.release(), platform.version(),
            platform.machine(), platform.python_version(), platform.python_version_tuple(),
            platform.architecture(), platform.win32_ver(), platform.libc_ver(),
            platform.mac_ver(), platform.uname(),
        ))
    return len(set(map(repr, snap))) == 1 and len(snap) == 5


def main():
    with tempfile.TemporaryDirectory() as td:
        file_results = [
            ('arch_missing_exe_fallback', guard(lambda: check_missing_exe(td))),
            ('arch_fake_mz_exe_fallback', guard(lambda: check_fake_mz(td))),
            ('arch_plain_text_txt_fallback', guard(lambda: check_plain_text(td))),
            ('arch_pe_copy_and_presets_fallback', guard(lambda: check_real_pe_copy_presets(td))),
            ('arch_dir_fallback_vs_self_pe', guard(lambda: check_dir_and_self_contrast(td))),
        ]
    cleaned_ok = not os.path.exists(td)
    results = file_results + [
        ('libc_ver_empty_pair_and_sig', guard(check_libc_ver_empty)),
        ('mac_ver_nested_empty_triplet', guard(check_mac_ver_shape)),
        ('linux_distribution_attr_absent', guard(check_linux_distribution_removed)),
        ('system_alias_windows_passthrough', guard(check_system_alias_passthrough)),
        ('repeat_5_snapshot_identical', guard(check_repeat_5_stable)),
    ]
    assert cleaned_ok
    assert len(results) == 10 and len({k for k, _ in results}) == 10
    assert all(v is True for _, v in results), [k for k, v in results if v is not True]
    sys.stdout.reconfigure(newline='\n')
    for k, _ in results:
        print(k + '=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
arch_missing_exe_fallback=true
arch_fake_mz_exe_fallback=true
arch_plain_text_txt_fallback=true
arch_pe_copy_and_presets_fallback=true
arch_dir_fallback_vs_self_pe=true
libc_ver_empty_pair_and_sig=true
mac_ver_nested_empty_triplet=true
linux_distribution_attr_absent=true
system_alias_windows_passthrough=true
repeat_5_snapshot_identical=true
```

前五行的进阶输出把 `architecture` 在 Windows 上的静默回退行为钉成铁案。`arch_missing_exe_fallback=true` 证明路径不存在时不抛 `FileNotFoundError`，而是返回 `("64bit", "")`，第二项类型仍是 `str` 且为空串。`arch_fake_mz_exe_fallback=true` 用真实以 `MZ` 开头的垃圾字节文件验证假 PE 魔数诱饵同样返回 `("64bit", "")`，`arch_plain_text_txt_fallback=true` 则证明普通文本文件结果也相同。最能说明问题的是 `arch_pe_copy_and_presets_fallback=true`：脚本用 `shutil.copy2` 把真实的 `sys.executable` 原样复制成另一个文件名并核对字节大小一致，再测 `architecture(副本路径)` 依然得到 `("64bit", "")`！根源就在源码里 `_syscmd_file` 一开头对 `win32` 等平台直接 `return default`（空串），根本不打开文件；上层看到 `executable` 不等于 `sys.executable` 便跳过默认表，返回 `(bits, linkage)` 预设。该检查还验证了显式预设的精确规则：`architecture(不存在路径, "32bit", "COFF")` 原样返回 `("32bit", "COFF")`，而对 `sys.executable` 传 `("32bit", "ELF")` 却返回 `("32bit", "WindowsPE")`——因为源码中 `bits` 仅在默认表首项非空时覆盖，而 `linkage` 只要默认表第二项非空就会覆盖调用者预设。`arch_dir_fallback_vs_self_pe=true` 补充验证连目录路径也返回 `("64bit", "")`，且它的 `bits` 与真解释器一致、仅 linkage 不同，证明只看第一位位数完全无法区分文件性质。

第六至第八行检查跨平台兼容函数在 Windows 上的空值形态。`libc_ver_empty_pair_and_sig=true` 确认 `libc_ver()` 和 `libc_ver(sys.executable)` 都返回 `("", "")`，长度 2，函数签名四个参数默认值分别为 None、两个空串和整数 16384。该函数本用于解析 ELF 二进制的 GNU libc 版本串，Windows 的 PE 文件没有对应结构，所以恒回退空串，绝不能拿它判断 MSVC 运行时版本。`mac_ver_nested_empty_triplet=true` 纠正了一个高频误记：回退值不是二元组 `("", ("", "", ""))`，而是外层长度为 3 的三元组 `("", ("", "", ""), "")`——外层依次是 release、长度为 3 的 `version_info` 元组和 machine，在 Windows 上这些位置全部填为空字符串。`linux_distribution_attr_absent=true` 验证 `hasattr(platform, "linux_distribution")` 为 `False`，旧接口在 Python 3.13 已彻底移除，同时确认 `system`、`architecture`、`libc_ver` 等八个现行接口属性均存在。

最后两行检查兼容透传与重复调用稳定性。`system_alias_windows_passthrough=true` 验证 `system_alias` 在 Windows 上对 `("Windows", "10", "build")` 与 `("linux", "6.8", "generic")` 都原样返回三元组，不做名称归一化。`repeat_5_snapshot_identical=true` 连续 5 次采集包含系统、版本、架构、`architecture()`、`win32_ver()`、`libc_ver()`、`mac_ver()` 和 `uname()` 的综合元组，把每次的 `repr` 放进集合去重后大小严格为 1，说明这组只读函数在进程内多次调用完全稳定，惰性 `processor` 首次解析也不会改变后续值。注意进阶脚本里主机名与 CPU 型号只参与内部布尔计算、不打印到输出，因此 10 行标记本身不含任何机器专属字符串；如果把测试搬到其它电脑或 CI 机器上，涉及 `node`、`processor` 的断言应改为非空 `str` 或自洽相等检查，避免环境不同导致误报。

把基础与进阶十项对照起来，就能得到一条清晰的工程取舍线：要探测「当前 Python 进程所在的平台」，`system`、`release`、`machine`、无参 `architecture()` 与 `python_*` 系列既快又稳；要探测「磁盘上某个外部二进制文件」，`platform.architecture(路径)` 在 `win32` 下只返回预设回退而非文件解析结果，真正的位数和格式核验应读取 PE 头的 Machine 字段；而跨平台分支判断应直接看返回字符串是否为空，不要指望 `libc_ver`、`mac_ver` 在非目标平台上抛出异常。

## 注意事项与适用边界

- 判断 Win11 别用 version 以 11 开头：本机 release 为 11 但 version 是 10.0.26300，应改用 release、win32_ver 首项或整数构建号比较。
- Windows 下给 architecture 传自定义路径并不会真正解析文件头，非解释器路径常回退为 64bit 加空 linkage，核验外部 PE 请直接读文件头。
- uname 请用双等号做值比较而别断言 is 身份，其 repr 不含 processor 字段；需要处理器型号时显式读取 processor 属性或字典项。
- node 与 processor 字符串随机器硬件变化，libc_ver 和 mac_ver 在 Windows 只回退空值不抛异常，跨机器脚本勿硬编码或用异常分支处理。

