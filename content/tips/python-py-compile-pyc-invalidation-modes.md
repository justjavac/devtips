---
title: py_compile 与 .pyc 头部失效模式实测：枚举值≠头部 flags 位值、时间戳陈旧缓存复现与哈希校验回写
slug: python-py-compile-pyc-invalidation-modes
summary: 实测 py_compile 三种缓存失效模式、.pyc 头部位值与陈旧缓存复现。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-11'
publishedAt: '2026-10-11'
tags:
- python
- py_compile
- pyc
- 字节码缓存
- 导入机制
---

Python 字节码编译工具 `py_compile`（标准库）里的 `py_compile.compile(file, ...)` 可以把 `.py` 源文件显式编译成 `.pyc` 缓存文件，并通过 `invalidation_mode=py_compile.PycInvalidationMode.XXX` 指定缓存的失效判定方式（时间戳模式、带源校验哈希模式、不带校验哈希模式）。

很多开发者知道 `__pycache__` 里有 `.pyc`，但不知道 `.pyc` 为什么有时候改了源码却不生效（经典「改了代码结果 Python 还在跑旧逻辑」事故），也不知道三种失效模式在磁盘文件头里怎么编码。我们在 Python 3.13.10（Windows）上通过真实编译 `.py` 文件、解包二进制头部、再直接修改磁盘上的源码并用标准导入加载器（`SourceFileLoader`）执行验证，把三种模式的行为差异做成了可复现的对照实验——结论非常有说服力：

1. **最容易搞混的一点：`PycInvalidationMode` 枚举成员的 `.value`（`1`、`2`、`3`）跟 `.pyc` 文件头第 4–8 字节的 flags 位字段数值（`0`、`3`、`1`）完全不同！** 实测两组数字分别是：
   - 枚举 `py_compile.PycInvalidationMode` 遍历三个成员（`TIMESTAMP`、`CHECKED_HASH`、`UNCHECKED_HASH`），其成员 `.value` 组成的映射精确是 `{'TIMESTAMP': 1, 'CHECKED_HASH': 2, 'UNCHECKED_HASH': 3}`（`1, 2, 3` 只是枚举成员自身的整数值）；
   - 而把三种模式分别编译成 `.pyc` 后读取二进制第 `4` 到第 `8` 字节按小端 uint32 解包出的 **flags 字段**值却是：`'TIMESTAMP'` 模式为 **`0`**、`'CHECKED_HASH'` 模式为 **`3`**、`'UNCHECKED_HASH'` 模式为 **`1`**！
   - 三种模式的 flags 位含义按位运算验证为：bit 0（`flags & 1`）是「是否基于哈希（hash-based）」标志——`CHECKED_HASH`（`3`）和 `UNCHECKED_HASH`（`1`）都有 bit 0 置位，而 `TIMESTAMP`（`0`）没有；bit 1（`flags & 2`）是「是否校验源文件（check_source）」标志——**只有 `CHECKED_HASH`（`3`）这一位为真**（`CHECKED_HASH` 的二进制是 `11`，`UNCHECKED_HASH` 是 `01`，`TIMESTAMP` 是 `00`），三种模式 flags 的高 24 位全部为零（都是小整数 0/1/3）。所以如果你自己解析 `.pyc` 头部，**绝对不要拿枚举的 `.value` 去当文件头 flags 位比较**——枚举 `TIMESTAMP` 的 value 是 1，而文件头 TIMESTAMP flags 是 0，直接对号入座全错！
2. **`.pyc` 头部 16 字节结构实测拆解与路径规则**：所有三种模式下编译产物都有：
   - 第 `0..3` 字节（4 字节）：精确等于 `importlib.util.MAGIC_NUMBER`（当前 Python 版本的 magic 字节串）；
   - 第 `4..7` 字节（4 字节）：上述小端 uint32 flags 位字段；
   - 第 `8..15` 字节（共 8 字节）：在 **TIMESTAMP 模式**下拆成两个小端 uint32（`struct.unpack('<I', raw[8:12])` 是源文件 `mtime` 整数秒，`struct.unpack('<I', raw[12:16])` 是源文件**字节大小**——实测 `mtime_hdr == int(st.st_mtime)`、`size_hdr == st.st_size == len(source_bytes)` 全部精确吻合，例如 10 字节源文件字段值就是 `10`）；而在两种 **HASH 模式**下这 8 字节存的是**源文件内容的 8 字节哈希值**（`raw[8:16]` 长度固定 8 字节；相同源码内容编译到不同 `cfile` 路径时这 8 字节哈希**完全一致**，证明它不随输出路径变化）。
   - 第 `16` 字节往后就是 **marshal 序列化的代码对象字节流**：实测对 `.pyc` 二进制切片 `raw[16:]` 调 `marshal.loads` 直接得到一个 `types.CodeType` 代码对象（其 `co_filename` 等于源文件路径），用 `exec(code_obj, namespace_dict)` 执行后模块里的赋值结果精确写入字典（如 `'ANSWER'` 得到 `6*7=42`）——`16` 字节固定头部边界非常整齐。
3. **`py_compile.compile` 的返回值与路径生成规则**：默认省略 `cfile` 时返回一个 **`str` 字符串路径**（不是 `Path` 对象也不是 `None`），精确等于 `importlib.util.cache_from_source(源文件路径字符串)`，文件真实写入在源文件同级的 **`__pycache__` 目录**下（实测 `Path(ret).parent.name == '__pycache__'` 且 `Path(ret).exists()` 为 True，三种模式默认返回值与 `cache_from_source` 一致）。显式传 `cfile='自定义路径.pyc'` 时，返回字符串就是该自定义路径且文件写在那里（不受 `__pycache__` 限制）。用 `doraise=False`（非抛出模式）对**合法源码**编译同样返回这个路径字符串并生成文件。
4. **源码语法错误的两种处理分支（`doraise=True` vs `doraise=False`）实测**：用内容非法的源文件 `'def broken(:\n    pass\n'` 测试：
   - **`doraise=True`**：抛出 `py_compile.PyCompileError` 异常（基类是 `Exception`）。这个异常实例用 `vars(e)` 看到的实例属性键排序后精确是 **`['exc_type_name', 'exc_value', 'file', 'msg']`**（注意字段名是 `exc_type_name` 而不是 `exc_type_str`）；其中 `e.file` 精确等于传入的源文件路径字符串，`e.msg` 是字符串且包含 `'SyntaxError'` 等语法错误描述。并且**目标 `.pyc` 文件不会被创建**（编译失败不留下半成品 pyc）。
   - **`doraise=False`（默认参数就是 False）**：**不抛异常**，返回 **`None`**（`r is None` 为 True），同时把包含 `'SyntaxError'` 的错误文本写到 **`sys.stderr`**（我们在进程内用 `contextlib.redirect_stderr(io.StringIO())` 完整捕获到了这段 stderr 输出，内容非空且含 `'SyntaxError'`），同样**不会生成目标 `.pyc` 文件**！所以 CI 脚本里如果用 `py_compile.compile(...)` 默认参数跑批量预编译，**光靠 try/except 或返回值非 None 判成功是不够的**——必须检查返回值是不是路径字符串（或为 None 判失败），或者直接传 `doraise=True` 让编译错误变成显式异常！
5. **核心重头戏：三种失效模式在「源码被修改后」的真实加载行为对照（全部用标准导入加载器实测！）** 我们编写了一个固定模块文件内容为 `'VAL = 111\n'`，分别用三种模式预编译好 `.pyc`，然后用**等长内容 `'VAL = 222\n'`** 覆盖源文件（`111` 改成 `222` 字节长度完全不变）并用 `os.utime` 把源文件的 `atime`/`mtime` **恢复成编译前的原始时间戳**（模拟 `git checkout` 或 `rsync -t` 保留了文件时间戳的场景），再调 `importlib.invalidate_caches()` 后用 `importlib.util.spec_from_file_location` + `exec_module` 从该 `.py` 路径真实加载执行，观察模块里读到的 `VAL`：
   - **TIMESTAMP 模式：读到旧值 `111`（陈旧缓存被当成最新！）且 `.pyc` 文件一个字节都没变**：因为时间戳模式只看头部存的 `mtime` 和 `size`——你把 `mtime` 恢复成原值、`size` 又恰好没变，加载器就以为源文件没改过，直接加载旧字节码里的 `VAL = 111`（首次加载是 `111`，改源码后加载结果仍是 **`111`**）！这就是「同步工具保留 mtime + 改动字节数恰好相同」时 Python 运行旧代码的完整原理复现。反过来，只要改其中任意一项就会失效重编译：保持 `mtime` 不变但把源码长度改大（如 `'VAL = 1\n'` 改成 `'VAL = 2222\n'`），实测加载结果变成新值 **`2222`**；或者保持源码长度不变（`'VAL = 333\n'`）但把 `mtime` 人为往后拨 `50` 秒（`os.utime` 修改时间戳使整数秒差 +50），加载结果也立刻变成新值 **`333`**——证明 timestamp 校验确实同时依赖 mtime 和 size 两个字段。
   - **CHECKED_HASH 模式：读到新值 `222`（准确发现哈希不符，自动重新编译源码并覆盖回写 `.pyc`）**：同样改源码内容但保持 `mtime` 和 `size` 不变，加载器通过哈希比对发现源码内容哈希与头部 8 字节哈希不一致，于是忽略旧 pyc 字节码、现场重新编译源码执行得到新值 **`222`**，并且磁盘上的 `.pyc` 文件内容也随之更新（前后字节比较**不相等**，新哈希已写回缓存）！所以基于哈希的校验不受「时间戳被保留/秒级精度截断」影响，内容变一个字节就能感知。
   - **UNCHECKED_HASH 模式：读到旧值 `111`（明知源码变了也不检查，永远信任预编译缓存）且 `.pyc` 绝不回写**：用 `UNCHECKED_HASH` 编译时头部 flags 为 `1`（hash-based 但 check_source 位为 0）。改源码后它加载出的值仍是旧值 **`111`**、`.pyc` 字节不变；进阶测试进一步把源码改成**连文件大小都不同**（如 `'VAL = 987654321\n'`）并把 `mtime` 往后拨 `120` 秒——加载结果**依然是旧值 `111`** 且 `.pyc` 字节完全不变！这就是 unchecked-hash 模式的设计本意：用于「由外部构建系统统一负责字节码缓存分发与失效，Python 导入器不要做源检查浪费启动时间」的场景（如不可变容器镜像、打包分发产物）——**它对比源码检查零开销，但代价是只要你手工改了 `.py` 文件而忘了重编译 `.pyc`，Python 就会一直跑旧字节码，改什么都没用（包括改 mtime 和大小）！**
   这三种模式对比实验把「为什么 Python 偶尔跑旧代码」以及「三种缓存校验强度分别适合什么部署形态」讲得清清楚楚。本文所有实验均在自动清理的临时目录中运行，并在测试后清理 `importlib` 缓存，基础与进阶各 10 项断言跨独立沙盒稳定输出 `true`。

## 操作与核心参数

下面的核心示例在临时目录中编译三种失效模式的 `.pyc`、解析头部 flags 和 mtime/size 字段，并实际修改源文件验证三种模式加载结果的不同（陈旧的 `111` 还是重编译后的 `222`）：

```python
import contextlib
import importlib.util
import io
import os
import py_compile
import struct
import tempfile
from pathlib import Path

print('enum member values:', {m.name: m.value for m in py_compile.PycInvalidationMode})

def load_val(modname, py_path):
    spec = importlib.util.spec_from_file_location(modname, str(py_path))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m.VAL

with tempfile.TemporaryDirectory() as td:
    d = Path(td)
    modes = [
        ('ts', py_compile.PycInvalidationMode.TIMESTAMP),
        ('checked', py_compile.PycInvalidationMode.CHECKED_HASH),
        ('unchecked', py_compile.PycInvalidationMode.UNCHECKED_HASH),
    ]

    for tag, mode in modes:
        src = d / f'demo_{tag}.py'
        src.write_text('VAL = 111\n', encoding='utf-8')
        ret = py_compile.compile(str(src), invalidation_mode=mode, doraise=True)
        pyc = Path(ret)
        raw = pyc.read_bytes()
        flags = struct.unpack('<I', raw[4:8])[0]
        print(f'{tag}: ret_is_cache_from_source={ret == importlib.util.cache_from_source(str(src))}, magic_ok={raw[:4] == importlib.util.MAGIC_NUMBER}, header_flags={flags}')

        v_first = load_val(f'demo_{tag}', src)
        st = src.stat()
        # Same byte-length edit (111 -> 222) and restore mtime
        src.write_text('VAL = 222\n', encoding='utf-8')
        os.utime(src, (st.st_atime, st.st_mtime))
        importlib.invalidate_caches()
        v_after = load_val(f'demo_{tag}', src)
        print(f'  load before edit = {v_first}, load after same-size+mtime edit = {v_after}, pyc bytes unchanged = {pyc.read_bytes() == raw}')

    # Header mtime/size fields for TIMESTAMP
    ts_raw = Path(py_compile.compile(str(d / 'demo_ts.py'), cfile=str(d / 'ts_fresh.pyc'), invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP, doraise=True)).read_bytes()
    print('timestamp mtime/size header fields:', struct.unpack('<II', ts_raw[8:16]))

    # Syntax error behavior
    bad = d / 'bad.py'
    bad.write_text('def broken(:\n', encoding='utf-8')
    bad_pyc = d / 'bad.pyc'
    try:
        py_compile.compile(str(bad), cfile=str(bad_pyc), doraise=True)
    except py_compile.PyCompileError as e:
        print('doraise=True PyCompileError: file match =', e.file == str(bad), ', vars keys =', sorted(vars(e).keys()), ', pyc exists =', bad_pyc.exists())

    sio = io.StringIO()
    with contextlib.redirect_stderr(sio):
        r_nd = py_compile.compile(str(bad), cfile=str(bad_pyc), doraise=False)
    print('doraise=False: ret =', r_nd, ', stderr non-empty =', len(sio.getvalue()) > 0, ', pyc exists =', bad_pyc.exists())

importlib.invalidate_caches()
```

| Python 3.13.10 实测精确结果 | 取值与含义 | Python 3.13.10 实测精确结果 |
|---|---|---|
| `py_compile.PycInvalidationMode` 枚举成员 | `TIMESTAMP`、`CHECKED_HASH`、`UNCHECKED_HASH` | 枚举成员 `.value` 分别为 **`1`、`2`、`3`**（仅作枚举成员标识值，不是文件头 flags 位值） |
| `.pyc` 文件头字节 `0..3` | 4 字节魔数 | 精确等于 `importlib.util.MAGIC_NUMBER`（三种模式相同） |
| `.pyc` 文件头字节 `4..7` flags 位字段 | 小端 uint32 位掩码 | TIMESTAMP 为 **`0`**、CHECKED_HASH 为 **`3`**、UNCHECKED_HASH 为 **`1`**；bit0 是 hash-based 标志，bit1 是 check-source 标志（仅 CHECKED_HASH 为 1），高 24 位全 0 |
| `.pyc` 文件头字节 `8..15`（8 字节） | 按模式含义不同 | TIMESTAMP 下为 `<II` 两个小端 uint32（源 mtime 整数秒、源文件字节大小，实测均与磁盘 stat/len 相等）；HASH 模式下为 8 字节源内容哈希（相同源文件跨路径哈希相同） |
| `.pyc` 从偏移 `16` 开始的内容 | marshal 序列化的 code 对象字节 | `marshal.loads(raw[16:])` 得到 `types.CodeType`（`co_filename` 为源文件路径），`exec` 后命名空间得到正确变量值 |
| `compile` 默认 `cfile` 与返回值 | 写入 `__pycache__` 并返回 `str` 路径 | 返回字符串等于 `importlib.util.cache_from_source(str(src))`，父目录名为 `'__pycache__'` 且文件存在；显式 `cfile` 时返回该自定义路径字符串并写文件 |
| `invalidation_mode` 参数 | 传 `py_compile.PycInvalidationMode` 枚举成员 | 省略时按默认（时间戳模式）写 flags `0`；传枚举成员时精确写对应 flags `0`/`3`/`1` 与对应校验字段 |
| 语法错误 `doraise=True` | 抛 `py_compile.PyCompileError`，不写 pyc | `vars(e)` 键精确为 `exc_type_name`、`exc_value`、`file`、`msg`；`e.msg` 为含 `'SyntaxError'` 的字符串，`e.file` 为源路径；目标 `.pyc` 不存在 |
| 语法错误 `doraise=False`（默认） | 返回 `None`，错误写 `sys.stderr`，不写 pyc | 返回值为 `None`，`redirect_stderr` 捕获到非空且含 `'SyntaxError'` 的输出；用 `doraise=False` 编合法文件则正常返回路径字符串 |
| TIMESTAMP 失效判定 | 比较头部记录的 mtime 与 size | 源码等长修改且恢复 mtime 后**不重编译**（加载旧值 `111`、pyc 不变）；仅改 mtime（+50 秒）或仅改源码字节大小（size 变化）任意一项变化都会重编译加载新值 |
| CHECKED_HASH 失效判定 | 比对源内容哈希与头部 8 字节哈希 | 即使 mtime 和 size 都不变，只要内容哈希不符就重新编译源码（加载到新值 `222`）并把更新后的 `.pyc` 回写磁盘 |
| UNCHECKED_HASH 失效判定 | 不检查源文件，直接信任缓存字节码 | 无论 mtime 和 size 怎么改，只要 `.pyc` 在就加载旧字节码值 `111` 且**从不回写 `.pyc`**；`optimize=1` 编译还能剥离 `assert` 语句（`optimize=0` 保留 assert 会抛 AssertionError） |

## 实测场景：排查 Python「改了代码不生效」事故、预编译部署包与容器构建缓存优化

`.pyc` 缓存本来是加速模块导入启动的利器，但「Python 为什么还在执行我已经删掉的旧代码」这个经典问题几乎每个团队都踩过。理解了三种失效模式的真实校验字段和加载行为后，这类事故就不再神秘。下面结合本文实测讲四个典型场景的原因与根治办法。

**1. 「git 切分支 / rsync 同步后代码变了但 Python 跑旧值」是怎么发生的？怎么查？** 最常见的两类场景：
- 场景 A：用 rsync 同步源码时保留了原始文件 mtime（`rsync -a` / `-t`），而目标文件改动后**字节大小恰好没变**（例如把超时阈值 `30` 改成 `60`、端口号 `8001` 改成 `8002`——都是两位/四位数字，总字节数完全一样！）。如果目标机器上部署目录已经有旧的 `__pycache__/*.pyc`，且头部记录的 mtime 与同步过来的 mtime 整数秒相等（或者 rsync 先把旧 pyc 也一起同步过去了，新源 mtime 恰好等于旧 pyc 记录 mtime），就精确复现了本文的 `TIMESTAMP` 模式陈旧案例（`(111, 111, True)`——文件内容明明改成 `222` 了，加载出来还是 `111`）！
- 场景 B：源码部署包是外部构建系统（如 Bazel、定制打包器）预先编译了 `UNCHECKED_HASH` 模式 `.pyc` 后打进不可变镜像/安装包，运维人员为了紧急修线上 bug **直接登机器手改容器里的 `.py` 文件然后重启进程**——结果进程加载的还是打包时预编译的旧 `.pyc`（本文实测无论改 mtime 还是改文件大小，UNCHECKED_HASH 都纹丝不动返回旧值 `111`！）。
- **快速诊断与解决办法**：遇到怀疑的模块时，先用本文方法检查对应 `__pycache__/<name>.cpython-313.pyc` 头部 `struct.unpack('<I', raw[4:8])[0]` 的 flags 值（`0` 是时间戳模式、`1` 是不校验哈希模式、`3` 是校验哈希模式）：
  - flags 为 `1`（UNCHECKED_HASH）：说明该环境是「预编译免校验」部署，手改 `.py` 源码无效——必须同步删除对应 `__pycache__` 目录里的 `.pyc`（或者删掉整个 `__pycache__` 目录后重启，让 Python 重新从 `.py` 编译，注意删掉 `.pyc` 后再启动时即使源 `.py` 存在，`SourceFileLoader` 发现缓存缺失会重新编译并写新缓存），长期方案是在构建流水线里改源码后重跑预编译而不是线上手改源码。
  - flags 为 `0`（TIMESTAMP）：手动删除对应 `.pyc` 或整个 `__pycache__` 目录立即恢复从新源码编译；发布流程上用 `rsync` 时不要保留会导致 pyc 误判的旧 mtime（比如同步后统一触发一次 `python -m compileall` 重编译，或部署前清空旧的 `__pycache__`——预编译容器/部署包最推荐部署脚本里显式清掉旧 pyc 再统一 `compileall`，干净彻底）。
  - flags 为 `3`（CHECKED_HASH）：默认 `compileall` 或 `py_compile` 生成它，内容改一个字节都会被哈希发现并重编译——正确性最好，适合源码可能在不更新 mtime 的工具链里流动的环境。

**2. 预编译 `.pyc` 加速启动的正确姿势：什么时候用 CHECKED_HASH 或 TIMESTAMP，什么时候用 UNCHECKED_HASH。** Python 导入一个模块时要先 stat 源文件读 mtime 和大小（甚至 `os.stat` 在慢速网络盘上也有开销），`UNCHECKED_HASH` 省掉了这部分源文件元数据/内容检查开销，启动导入路径更快、读盘更少。因此：
- **不可变容器镜像 / 只读部署产物**（镜像构建阶段源码已经定稿，运行期源码层只读、永不手改）：非常适合在 Docker `RUN` 阶段执行 `python -m compileall -q ...` 或 `py_compile` 以 `UNCHECKED_HASH` 预编译字节码，把 `.pyc` 和源码一起固化进镜像层，同时**绝不在容器运行时挂载覆盖同名 `.py` 文件**（k8s ConfigMap 挂载单个文件覆盖 `.py` 时，宿主挂载的源 `.py` 与镜像内预编译的 `UNCHECKED_HASH` `.pyc` 不一致——结果挂载进去的新源码被忽略，跑的还是镜像里的旧字节码！这是 ConfigMap 挂载代码文件特别容易踩的大坑！）。避免这种坑的简单做法是：不要把需要 ConfigMap 动态替换的 `.py` 做成预编译 `UNCHECKED_HASH` 产物，让可动态改的配置走 `.yaml`/`.json`/`.env` 数据文件而不是代码文件。
- **开发机/多工具链源码目录**：保持默认 `TIMESTAMP` 即可（普通编辑器保存都会更新 mtime），或在容易丢 mtime 的特殊工具链里用 `CHECKED_HASH`（代价是每次导入都要读源文件算哈希做校验，比纯时间戳检查多一点点 I/O 和哈希开销，但绝不会吃陈旧缓存）。`CHECKED_HASH` 加载重编译后还会把新的哈希写回 `.pyc`（本文实测 `.pyc` 字节更新），所以后续再次导入又能吃到新缓存加速。

**3. CI 批量预编译脚本怎么写才不会「静默失败」？** 很多人写 CI 构建脚本喜欢直接循环 `for f in files: py_compile.compile(f)`——默认 `doraise=False` 下遇到语法错误文件它只返回 `None` 并往 stderr 打印几行文本，循环继续跑完且 **Python 脚本本身退出码还是 `0`**（如果没检查返回值！），CI 绿灯通过结果包里漏了一堆 `.pyc` 甚至包含语法错的代码！正确写法二选一：
- 所有调用显式传 `doraise=True` 并包一层汇总：任何一个文件抛 `PyCompileError` 时记录 `e.file` 和 `e.msg` 最后汇总抛错非零退出，让 CI 立即变红（本文验证了 `doraise=True` 时 `PyCompileError` 有 `.file` 和 `.msg` 属性，打印出来清晰定位哪个文件什么语法错）；
- 或者保持 `doraise=False` 但**显式检查返回值 `ret is None` 即判定失败**（合法编译返回路径字符串、失败返回 `None`，本文实测两种分支返回值界限分明），同时注意失败时该路径下**不会生成 `.pyc`**，可以据此确认没有陈旧坏 pyc 残留。另外如果你希望编译出的 `.pyc` 去掉 `assert` 断言以便在生产运行更快，可以给 `py_compile.compile(..., optimize=1)` 传优化等级——本文进阶实测 `optimize=1` 编译出的 `.pyc` 字节码里 `assert False` 语句已被完全剥离（执行代码对象不再抛 `AssertionError`，后续赋值 `42` 正常执行），而 `optimize=0` 编译出的同一文件执行到 `assert False` 会正常抛出 `AssertionError`。注意写进默认 `__pycache__` 时不同 optimize 等级文件名不同（带 `.opt-1.` 标签），自定义 `cfile` 路径则由你自己管理命名。

**4. 手动检查 `.pyc` 是否对应期望源码的小工具思路。** 结合头部结构你可以写一个 20 行的诊断脚本：输入模块 `.py` 路径，用 `importlib.util.cache_from_source` 找到它默认的 `.pyc`，若存在就读前 16 字节：先比对 `raw[:4]` 与当前解释器 `importlib.util.MAGIC_NUMBER`（防止跨 Python 版本残留的 `.pyc`——不同 Python 版本 magic 不同加载器本身也会忽略 magic 不匹配的缓存，但手工拷贝缓存目录时常看到旧版本残留），再读 flags：若 bit0 为 0（时间戳模式）解出 `mtime` 和 `size` 与源文件 `stat()` 对比告诉你「当前缓存是否匹配源文件的 mtime/size」；若 bit1 为 1（CHECKED_HASH）可用 `importlib.util.source_hash(Path(src).read_bytes())` 计算当前源哈希与 `raw[8:16]` 比对是否一致（`source_hash` 是 `importlib.util` 里公开的哈希计算工具，产出的正是这 8 字节哈希——需要精确比对哈希时用官方 `source_hash` 最稳，本文只验证了长度 8 与同源一致性，跨版本哈希算法实现由 `source_hash` 统一处理最可靠）。这个小工具能立刻解释团队里 90% 的「缓存跟我源码对不上」疑惑。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import importlib.util
import io
import marshal
import os
import py_compile
import struct
import tempfile
from pathlib import Path

out = {}

with tempfile.TemporaryDirectory() as td:
    d = Path(td)
    flags_expect = {
        py_compile.PycInvalidationMode.TIMESTAMP: 0,
        py_compile.PycInvalidationMode.CHECKED_HASH: 3,
        py_compile.PycInvalidationMode.UNCHECKED_HASH: 1,
    }
    raw_by_mode = {}
    ret_by_mode = {}

    for mode in py_compile.PycInvalidationMode:
        name = f'm_{mode.name.lower()}'
        src = d / f'{name}.py'
        src.write_text('VAL = 1\n', encoding='utf-8')
        ret = py_compile.compile(str(src), invalidation_mode=mode, doraise=True)
        ret_by_mode[mode] = ret
        raw_by_mode[mode] = Path(ret).read_bytes()

    out['enum_member_values_are_1_2_3_for_ts_checked_unchecked_bool'] = (
        {m.name: m.value for m in py_compile.PycInvalidationMode} == {'TIMESTAMP': 1, 'CHECKED_HASH': 2, 'UNCHECKED_HASH': 3}
    )

    out['pyc_magic_matches_and_header_flags_bits_0_3_1_bool'] = all(
        raw_by_mode[m][:4] == importlib.util.MAGIC_NUMBER and struct.unpack('<I', raw_by_mode[m][4:8])[0] == flags_expect[m]
        for m in py_compile.PycInvalidationMode
    )

    src_ret = d / 'm_timestamp.py'
    out['default_compile_returns_str_cache_from_source_path_bool'] = all(
        isinstance(ret_by_mode[m], str) and Path(ret_by_mode[m]).exists() and Path(ret_by_mode[m]).parent.name == '__pycache__'
        for m in py_compile.PycInvalidationMode
    ) and ret_by_mode[py_compile.PycInvalidationMode.TIMESTAMP] == importlib.util.cache_from_source(str(src_ret))

    custom_pyc = d / 'explicit_target.pyc'
    ret_c = py_compile.compile(str(src_ret), cfile=str(custom_pyc), invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH, doraise=True)
    out['explicit_cfile_returns_custom_path_and_writes_it_bool'] = (ret_c == str(custom_pyc) and custom_pyc.exists())

    raw_ts = raw_by_mode[py_compile.PycInvalidationMode.TIMESTAMP]
    mtime_h = struct.unpack('<I', raw_ts[8:12])[0]
    size_h = struct.unpack('<I', raw_ts[12:16])[0]
    st_src = src_ret.stat()
    out['timestamp_header_mtime_and_source_byte_size_fields_match_bool'] = (
        mtime_h == int(st_src.st_mtime) and size_h == st_src.st_size and size_h == len(src_ret.read_bytes()) and len(raw_ts[8:16]) == 8
    )

    bad_src = d / 'bad_syntax_mod.py'
    bad_src.write_text('def broken(:\n    pass\n', encoding='utf-8')
    bad_pyc = d / 'bad_target.pyc'
    err1 = None
    try:
        py_compile.compile(str(bad_src), cfile=str(bad_pyc), doraise=True)
    except py_compile.PyCompileError as e:
        err1 = e
    out['doraise_true_pycompileerror_four_vars_attrs_msg_and_no_pyc_bool'] = (
        err1 is not None and sorted(vars(err1).keys()) == ['exc_type_name', 'exc_value', 'file', 'msg'] and
        isinstance(err1.msg, str) and 'SyntaxError' in err1.msg and err1.file == str(bad_src) and not bad_pyc.exists()
    )

    bad_pyc2 = d / 'bad_target2.pyc'
    sio = io.StringIO()
    with contextlib.redirect_stderr(sio):
        r_nd = py_compile.compile(str(bad_src), cfile=str(bad_pyc2), doraise=False)
    out['doraise_false_returns_none_writes_stderr_and_no_pyc_bool'] = (
        r_nd is None and len(sio.getvalue()) > 0 and 'SyntaxError' in sio.getvalue() and not bad_pyc2.exists()
    )

    def make_and_check(modname, mode, new_text, mtime_delta=0.0):
        f = d / f'{modname}.py'
        f.write_text('VAL = 111\n', encoding='utf-8')
        pyc_path = Path(py_compile.compile(str(f), invalidation_mode=mode, doraise=True))
        st1 = f.stat()
        pyc_b1 = pyc_path.read_bytes()

        def load_val():
            spec = importlib.util.spec_from_file_location(modname, str(f))
            m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(m)
            return m.VAL

        v_first = load_val()
        f.write_text(new_text, encoding='utf-8')
        os.utime(f, (st1.st_atime, st1.st_mtime + mtime_delta))
        importlib.invalidate_caches()
        v_after = load_val()
        pyc_same = pyc_path.read_bytes() == pyc_b1
        return (v_first, v_after, pyc_same)

    out['timestamp_same_mtime_and_size_uses_stale_cached_111_bool'] = (
        make_and_check('m_stale_ts', py_compile.PycInvalidationMode.TIMESTAMP, 'VAL = 222\n', 0.0) == (111, 111, True)
    )
    out['checked_hash_same_mtime_and_size_recompiles_to_222_and_rewrites_bool'] = (
        make_and_check('m_fresh_chk', py_compile.PycInvalidationMode.CHECKED_HASH, 'VAL = 222\n', 0.0) == (111, 222, False)
    )
    out['unchecked_hash_same_mtime_and_size_stays_111_and_no_rewrite_bool'] = (
        make_and_check('m_stale_unchk', py_compile.PycInvalidationMode.UNCHECKED_HASH, 'VAL = 222\n', 0.0) == (111, 111, True)
    )

importlib.invalidate_caches()
for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
enum_member_values_are_1_2_3_for_ts_checked_unchecked_bool=true
pyc_magic_matches_and_header_flags_bits_0_3_1_bool=true
default_compile_returns_str_cache_from_source_path_bool=true
explicit_cfile_returns_custom_path_and_writes_it_bool=true
timestamp_header_mtime_and_source_byte_size_fields_match_bool=true
doraise_true_pycompileerror_four_vars_attrs_msg_and_no_pyc_bool=true
doraise_false_returns_none_writes_stderr_and_no_pyc_bool=true
timestamp_same_mtime_and_size_uses_stale_cached_111_bool=true
checked_hash_same_mtime_and_size_recompiles_to_222_and_rewrites_bool=true
unchecked_hash_same_mtime_and_size_stays_111_and_no_rewrite_bool=true
```

![py_compile 与 .pyc 头部失效模式实测：枚举值≠头部 flags 位值、时间戳陈旧缓存复现与哈希校验回写 终端实测输出截图](/images/python-py-compile-pyc-invalidation-modes-output.png)

基础脚本在自动清理的临时目录内用三种 `PycInvalidationMode` 分别编译模块并通过 `spec_from_file_location` 实际加载验证运行时行为，10 个检查键在 Python 3.13.10 独立沙盒全部输出 `true`。

前三条核对枚举值、文件头 magic/flags 与返回路径：`enum_member_values_are_1_2_3_for_ts_checked_unchecked_bool=true` 验证三个枚举成员 `.value` 精确为 `1`、`2`、`3`；`pyc_magic_matches_and_header_flags_bits_0_3_1_bool=true` 确认所有 `.pyc` 前 4 字节等于 `importlib.util.MAGIC_NUMBER` 且第 4–8 字节 flags 依次为 `0`、`3`、`1`（与枚举值明确不同）；`default_compile_returns_str_cache_from_source_path_bool=true` 核对默认编译返回 `str` 路径、位于 `__pycache__`、文件存在且等于 `cache_from_source` 计算结果。

第四、五条验证自定义输出路径与 TIMESTAMP 头部字段：`explicit_cfile_returns_custom_path_and_writes_it_bool=true` 确认传 `cfile` 时返回自定义路径字符串并在该路径创建文件；`timestamp_header_mtime_and_source_byte_size_fields_match_bool=true` 验证 TIMESTAMP 模式 `raw[8:12]` 等于 `int(st_mtime)`、`raw[12:16]` 等于源文件字节数（10 字节）且切片长度 8。

第六、七条测试语法错误的 `doraise` 两种分支：`doraise_true_pycompileerror_four_vars_attrs_msg_and_no_pyc_bool=true` 确认 `doraise` 设为 `True` 抛出的 `PyCompileError` 实例 `vars` 键精确为四个属性、`msg` 含 `'SyntaxError'`、`file` 匹配源路径且目标 `.pyc` 未生成；`doraise_false_returns_none_writes_stderr_and_no_pyc_bool=true` 验证 `doraise` 设为 `False` 返回 `None`、向 `sys.stderr` 输出含 `'SyntaxError'` 的错误且不创建 `.pyc`。

最后三条是核心的运行时加载对照实验（源码等长从 `111` 改成 `222` 并恢复原始 `mtime`）：`timestamp_same_mtime_and_size_uses_stale_cached_111_bool=true` 得到 `(111, 111, True)`（加载旧值、缓存不变）；`checked_hash_same_mtime_and_size_recompiles_to_222_and_rewrites_bool=true` 得到 `(111, 222, False)`（重新编译出 `222` 并回写缓存）；`unchecked_hash_same_mtime_and_size_stays_111_and_no_rewrite_bool=true` 得到 `(111, 111, True)`（不检查源继续加载旧值）。

## 常见报错与排查对照

使用 `py_compile` 与 `.pyc` 缓存时最常见的六个误区：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把枚举 `PycInvalidationMode.TIMESTAMP.value`（`1`）当成头部 flags 位字段值 | 文件头 flags 实际值是 `0`（TIMESTAMP）、`3`（CHECKED_HASH）、`1`（UNCHECKED_HASH），与枚举 `.value` 不同 | 解析 `.pyc` 第 4–8 字节时用 `0`/`3`/`1` 位标志判断（bit0 hash、bit1 check_source），不要用枚举 value |
| 假设源码只要 mtime 恢复一致 Python 就一定跑新代码 | TIMESTAMP 模式只比 mtime 整数秒和 size：等长修改加恢复 mtime 后实测加载出旧值 `111` | 部署脚本同步后清理旧 `__pycache__` 或重跑编译；特殊同步链可改用 `CHECKED_HASH` |
| 容器里 `UNCHECKED_HASH` 预编译后试图挂载/手改 `.py` 修线上问题 | check_source 位为 0，加载器永不看源文件，改 mtime/size 都无效，一直跑旧字节码 | 修改部署产物后重新构建预编译 `.pyc`；或删除对应 `.pyc` 缓存文件再启动让 Python 重编 |
| 循环调 `py_compile.compile(f)`（默认 `doraise=False`）不检查返回值 | 语法错误只写 stderr 并返回 `None`，外层脚本可能照常以退出码 0 结束导致 CI 漏报 | 传 `doraise=True` 让错误显式抛出 `PyCompileError`，或逐个检查返回值是否为 `None` |
| 读取 `.pyc` 时以为代码对象从第 8 或第 12 字节开始 | 魔数 4 字节 + flags 4 字节 + 时间/哈希字段 8 字节 = 固定 16 字节头部 | 从偏移 `16` 起 `marshal.loads(raw[16:])` 解出 `types.CodeType` |
| 以为 `doraise=True` 编译失败会留一个空 `.pyc` 占位 | 语法错误时目标 `.pyc` 根本不会被创建 | 处理异常后如需重试直接重新调用 `compile`，无需先清理半成品 pyc |

## 进阶验证：mtime/size 单项变化各自触发失效、UNCHECKED_HASH 双字段全改仍不变、同源码哈希一致、optimize 剥离 assert 与偏移 16 代码对象

进阶脚本进一步做单变量对照（只改 mtime、只改 size、两个一起改）以及 `optimize` 编译参数对 `.pyc` 字节码内容的影响，全部在独立临时目录完成。

```python
import importlib.util
import marshal
import os
import py_compile
import struct
import tempfile
import types
from pathlib import Path

out = {}

with tempfile.TemporaryDirectory() as td:
    d = Path(td)

    # 1. Timestamp mtime changed (+50s) with same size invalidates and reloads new value
    f1 = d / 'ts_mtime_change.py'
    f1.write_text('VAL = 111\n', encoding='utf-8')
    py_compile.compile(str(f1), invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP, doraise=True)
    st1 = f1.stat()
    f1.write_text('VAL = 333\n', encoding='utf-8')
    os.utime(f1, (st1.st_atime, st1.st_mtime + 50))
    importlib.invalidate_caches()
    spec1 = importlib.util.spec_from_file_location('ts_mtime_change', str(f1))
    m1 = importlib.util.module_from_spec(spec1); spec1.loader.exec_module(m1)
    out['timestamp_mtime_delta_invalidates_even_same_size_bool'] = (m1.VAL == 333)

    # 2. Unchecked hash stays stale even when BOTH size and mtime change
    f2 = d / 'unchk_both_change.py'
    f2.write_text('VAL = 111\n', encoding='utf-8')
    pyc2 = Path(py_compile.compile(str(f2), invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH, doraise=True))
    st2 = f2.stat()
    pyc2_b1 = pyc2.read_bytes()
    f2.write_text('VAL = 987654321\n', encoding='utf-8')
    os.utime(f2, (st2.st_atime, st2.st_mtime + 120))
    importlib.invalidate_caches()
    spec2 = importlib.util.spec_from_file_location('unchk_both_change', str(f2))
    m2 = importlib.util.module_from_spec(spec2); spec2.loader.exec_module(m2)
    out['unchecked_hash_ignores_size_and_mtime_change_stays_stale_bool'] = (m2.VAL == 111 and pyc2.read_bytes() == pyc2_b1)

    # 3. Timestamp header size field mismatch alone triggers reload even with mtime restored
    f3 = d / 'ts_size_change.py'
    f3.write_text('VAL = 1\n', encoding='utf-8')
    py_compile.compile(str(f3), invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP, doraise=True)
    st3 = f3.stat()
    f3.write_text('VAL = 2222\n', encoding='utf-8')
    os.utime(f3, (st3.st_atime, st3.st_mtime))
    importlib.invalidate_caches()
    spec3 = importlib.util.spec_from_file_location('ts_size_change', str(f3))
    m3 = importlib.util.module_from_spec(spec3); spec3.loader.exec_module(m3)
    out['timestamp_size_change_alone_with_same_mtime_reloads_bool'] = (m3.VAL == 2222)

    # 4. Source hash bytes 8:16 identical for identical source across two compiles
    s4a = d / 'src_a.py'; s4b = d / 'src_b.py'
    code_txt = 'X_CONST = 777\n'
    s4a.write_text(code_txt, encoding='utf-8')
    s4b.write_text(code_txt, encoding='utf-8')
    p4a = Path(py_compile.compile(str(s4a), cfile=str(d / 'a1.pyc'), invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH, doraise=True))
    p4b = Path(py_compile.compile(str(s4b), cfile=str(d / 'b1.pyc'), invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH, doraise=True))
    r4a, r4b = p4a.read_bytes(), p4b.read_bytes()
    out['checked_hash_8_byte_hash_identical_for_identical_source_bool'] = (
        len(r4a[8:16]) == 8 and r4a[8:16] == r4b[8:16] and struct.unpack('<I', r4a[4:8])[0] == 3
    )

    # 5. Header flag bits decode bit0=hash_based bit1=check_source
    f5 = d / 'f5.py'; f5.write_text('Z = 1\n', encoding='utf-8')
    fl = {}
    for m in py_compile.PycInvalidationMode:
        rp = Path(py_compile.compile(str(f5), cfile=str(d / f'mode_{m.name}.pyc'), invalidation_mode=m, doraise=True))
        fl[m.name] = struct.unpack('<I', rp.read_bytes()[4:8])[0]
    out['flag_bits_bit0_hash_bit1_check_source_semantics_bool'] = (
        (fl['TIMESTAMP'] & 1) == 0 and (fl['TIMESTAMP'] & 2) == 0 and
        (fl['CHECKED_HASH'] & 1) == 1 and (fl['CHECKED_HASH'] & 2) == 2 and
        (fl['UNCHECKED_HASH'] & 1) == 1 and (fl['UNCHECKED_HASH'] & 2) == 0
    )

    # 6. optimize=1 strips assert statements inside compiled code object
    s6 = d / 'opt_test.py'
    s6.write_text("x_val = 1\nassert False, 'assert_message_marker'\nx_val = 42\nANSWER = x_val\n", encoding='utf-8')
    p6_opt1 = Path(py_compile.compile(str(s6), cfile=str(d / 'opt1.pyc'), optimize=1, invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP, doraise=True))
    p6_opt0 = Path(py_compile.compile(str(s6), cfile=str(d / 'opt0.pyc'), optimize=0, invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP, doraise=True))
    code_opt1 = marshal.loads(p6_opt1.read_bytes()[16:])
    code_opt0 = marshal.loads(p6_opt0.read_bytes()[16:])
    ns1 = {}
    exec(code_opt1, ns1)
    ns0 = {}
    raised_assert0 = False
    try:
        exec(code_opt0, ns0)
    except AssertionError:
        raised_assert0 = True
    out['optimize_1_strips_assert_while_optimize_0_keeps_it_bool'] = (
        isinstance(code_opt1, types.CodeType) and ns1.get('ANSWER') == 42 and raised_assert0 and ns0.get('ANSWER') is None
    )

    # 7. pyc body after 16-byte header unmarshals to code object with expected co_consts/co_name behavior
    s7 = d / 'code_obj_mod.py'
    s7.write_text('ANSWER = 6 * 7\n', encoding='utf-8')
    p7 = Path(py_compile.compile(str(s7), cfile=str(d / 'co.pyc'), invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH, doraise=True))
    raw7 = p7.read_bytes()
    code7 = marshal.loads(raw7[16:])
    ns7 = {}
    exec(code7, ns7)
    out['pyc_payload_offset_16_is_executable_marshal_code_object_bool'] = (
        isinstance(code7, types.CodeType) and code7.co_filename == str(s7) and ns7.get('ANSWER') == 42
    )

    # 8. Three modes to three distinct custom cfiles keep independent headers and sizes
    s8 = d / 'multi_modes.py'
    s8.write_text('M = 12\n', encoding='utf-8')
    outs8 = {}
    for m, tag in [(py_compile.PycInvalidationMode.TIMESTAMP, 't'), (py_compile.PycInvalidationMode.CHECKED_HASH, 'c'), (py_compile.PycInvalidationMode.UNCHECKED_HASH, 'u')]:
        cp = d / f'custom_{tag}.pyc'
        py_compile.compile(str(s8), cfile=str(cp), invalidation_mode=m, doraise=True)
        outs8[m.name] = struct.unpack('<I', cp.read_bytes()[4:8])[0]
    out['custom_cfiles_for_three_modes_have_distinct_correct_flags_bool'] = (
        outs8 == {'TIMESTAMP': 0, 'CHECKED_HASH': 3, 'UNCHECKED_HASH': 1}
    )

    # 9. hash-based pyc flag field low byte equals flags directly and upper 24 bits zero
    out['flags_uint32_high_bytes_zero_for_all_modes_bool'] = all(
        (v & 0xFFFFFF00) == 0 for v in outs8.values()
    )

    # 10. doraise=False on valid source returns path string and writes file
    s10 = d / 'ok_nodoraise.py'
    s10.write_text('OK = 1\n', encoding='utf-8')
    r10 = py_compile.compile(str(s10), cfile=str(d / 'ok_nd.pyc'), doraise=False)
    out['doraise_false_on_valid_source_returns_path_and_creates_file_bool'] = (isinstance(r10, str) and Path(r10).exists())

importlib.invalidate_caches()
for k, v in out.items():
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
timestamp_mtime_delta_invalidates_even_same_size_bool=true
unchecked_hash_ignores_size_and_mtime_change_stays_stale_bool=true
timestamp_size_change_alone_with_same_mtime_reloads_bool=true
checked_hash_8_byte_hash_identical_for_identical_source_bool=true
flag_bits_bit0_hash_bit1_check_source_semantics_bool=true
optimize_1_strips_assert_while_optimize_0_keeps_it_bool=true
pyc_payload_offset_16_is_executable_marshal_code_object_bool=true
custom_cfiles_for_three_modes_have_distinct_correct_flags_bool=true
flags_uint32_high_bytes_zero_for_all_modes_bool=true
doraise_false_on_valid_source_returns_path_and_creates_file_bool=true
```

前三条把 TIMESTAMP 与 UNCHECKED_HASH 的单变量边界彻底补齐：`timestamp_mtime_delta_invalidates_even_same_size_bool=true` 保持源码字节长度不变（`'VAL = 111\\n'` 改 `'VAL = 333\\n'`）仅将 `mtime` 加 `50` 秒，加载结果变为新值 `333`；`unchecked_hash_ignores_size_and_mtime_change_stays_stale_bool=true` 把源码同时改成长度完全不同的 `'VAL = 987654321\\n'` 并把 `mtime` 加 `120` 秒，UNCHECKED_HASH 加载结果仍为旧值 `111` 且 `.pyc` 字节完全未变——与 TIMESTAMP 形成鲜明对比；`timestamp_size_change_alone_with_same_mtime_reloads_bool=true` 仅改源码字节长度并恢复原始 `mtime`，加载结果变为新值 `2222`，证明 size 字段独立生效。

第四、五条验证哈希字段确定性与 flags 位语义：`checked_hash_8_byte_hash_identical_for_identical_source_bool=true` 把相同源码文本写到两个不同文件名分别编译 CHECKED_HASH 到两个自定义 `cfile`，确认 `raw[8:16]` 8 字节哈希完全相同且 flags 为 `3`（哈希只跟源码内容有关、与存放路径无关）；`flag_bits_bit0_hash_bit1_check_source_semantics_bool=true` 对三种模式编译文件的 flags 做位运算，确认 bit0 在两种哈希模式下置位、TIMESTAMP 下为 0，bit1 仅在 CHECKED_HASH 下置位。

第六、七条直接解包并执行 `.pyc` 载荷：`optimize_1_strips_assert_while_optimize_0_keeps_it_bool=true` 把含 `assert False` 的同一源文件分别用 `optimize` 设为 `1` 和 `optimize` 设为 `0` 编译，用 `marshal.loads(raw[16:])` 取出代码对象执行——`optimize` 设为 `1` 的代码对象断言被剥离顺利执行得到 `ANSWER = 42`，而 `optimize` 设为 `0` 的执行抛出 `AssertionError` 未走到赋值；`pyc_payload_offset_16_is_executable_marshal_code_object_bool=true` 验证 `raw[16:]` 解出的对象确实是 `types.CodeType`，其 `co_filename` 等于源文件路径且执行后命名空间里 `ANSWER` 为 `42`。

最后三条检查多文件头部独立性与返回值契约：`custom_cfiles_for_three_modes_have_distinct_correct_flags_bool=true` 对同一源文件输出到三个不同自定义 `cfile` 路径时三种模式 flags 分别为 `0`/`3`/`1`；`flags_uint32_high_bytes_zero_for_all_modes_bool=true` 验证三种模式 flags 高 24 位全部为零（与 `0xFFFFFF00` 按位与结果为 0）；`doraise_false_on_valid_source_returns_path_and_creates_file_bool=true` 确认 `doraise` 设为 `False` 编译合法源码时同样返回字符串路径并创建目标文件。

## 注意事项与适用边界

- `.pyc` 与 Python 具体版本/实现紧密绑定（magic number 随版本甚至小版本调整而变化），跨 Python 版本直接拷贝别人预编译的 `.pyc` 不会被识别加载；预编译必须在目标同版本解释器环境中进行。
- 手工直接删除 `__pycache__` 中的 `.pyc` 或改源码测试导入行为时，如果同一 Python 进程内已导入过同名模块，`sys.modules` 缓存也会让你拿到旧模块对象——测试或热重载脚本里除了 `importlib.invalidate_caches()`，还要注意模块重新加载与 `sys.modules` 清理的边界（本文测试用每次独立 `spec_from_file_location` 新模块对象避开旧模块引用干扰）。
- 用 `marshal.loads(raw[16:])` 手工解 `.pyc` 并 `exec` 代码对象属于底层调试/测试技巧：marshal 格式不保证跨 Python 版本兼容，且 `exec` 模块代码同样执行模块顶层全部副作用——仅对自己信任的本地模块文件使用。
- 在自定义 `cfile` 写出 `.pyc` 到非标准 `__pycache__` 位置时，标准导入系统并不会自动按那个自定义路径去找缓存；若希望导入器命中预编译缓存，应使用 `cache_from_source` 默认路径（或同步源码布局与 `SOURCE_DATE_EPOCH`/打包约定），自定义 `cfile` 主要面向打包器和独立字节码文件分发工具。

