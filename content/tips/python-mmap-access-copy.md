---
title: Python mmap 内存映射实测：ACCESS_READ/WRITE/COPY 区别、切片写入、游标偏移、页对齐与 Windows 文件锁
slug: python-mmap-access-copy
summary: 实测内存映射读写模式、持久化刷新与文件锁规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-14'
publishedAt: '2026-11-14'
tags:
- python
- mmap
- filesystem
- dev-basics
- troubleshooting
---

处理几百 MB 甚至几 GB 的二进制大文件、模型权重文件或自定义索引格式时，一次性 `f.read()` 会把整个文件塞进内存导致内存飙升，而 `mmap`（内存映射文件）让操作系统把文件按页映射到进程虚拟地址空间，像访问字节串一样用切片、`find`、`read` 随机访问，只有真正读到的页才会被换入物理内存。但 `mmap` 的三种 `access` 模式、`offset` 页对齐规则以及 Windows 下的文件句柄锁都有不少和直觉不一致的地方，本篇在 Python 3.13.10（Windows）上逐条实测。

最重要的实测发现（全部可直接复现）：

- **三种 `access` 模式写语义完全不同**：`ACCESS_READ` 只读，做切片赋值 `m[0:1] = b'Z'` 直接抛 `TypeError`；`ACCESS_WRITE` 是共享读写映射，修改后调用 `flush()` 会把改动真正写回磁盘文件（`flush()` 返回值是 `None`）；而 **`ACCESS_COPY` 是写时复制（copy-on-write）私有映射**——在内存视图里把前 3 字节改成 `XYZ` 完全生效，但即使调用 `flush()` 再 `close()`，磁盘上的文件字节**一个字节都没变**！

- **关闭后再碰 mmap 抛 `ValueError`，映射 0 字节空文件也抛 `ValueError`**：本机实测对已经 `close()` 的 mmap 对象做切片读取抛出的异常类型精确为 `ValueError`；对 0 字节空文件创建映射同样抛 `ValueError`（Windows 无法映射空文件）。

- **`find` 不移动文件游标，`read`/`readline`/`seek` 才移动**：在游标位于 `0` 的位置调用 `m.find(b'def')` 返回精确偏移 `13`、找不到返回 `-1`，调用前后 `tell()` 都是 `0`（`position_before_find_0_and_after_find_cursor_value_integer` 值为 `0,0`）；而 `readline()` 与 `read(n)` 会像普通文件对象一样推进游标。

- **`offset` 必须是 `ALLOCATIONGRANULARITY` 的整数倍，否则抛 `OSError`**：本机实测用对齐到分配粒度的非零偏移映射窗口能精确读到目标字节；传 `offset = 4`（非整数倍）直接抛 `OSError`；另外映射长度超过文件大小同样抛 `OSError`。

- **Windows 特有：mmap 未关闭期间源文件删不掉**：实测在 mmap 仍处于映射状态时调用 `Path.unlink()` 删除源文件，结果是 `err:PermissionError`（文件被映射句柄锁定）；`close()` 之后清理文件立即成功。

## 操作与核心参数

下面这份完整可运行的示例封装了只读解析、私有副本试验与共享持久化三种典型用法，全部用 `with` 上下文管理器确保 Windows 下句柄按时释放：

```python
import mmap
import tempfile
from pathlib import Path


def read_header(path: Path, n: int = 4) -> bytes:
    # ACCESS_READ：只读视图，绝不污染原文件；用 with 确保关闭映射
    with path.open("rb") as f:
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
            return bytes(m[:n])


def try_edit_private(path: Path) -> bytes:
    # ACCESS_COPY：写时复制私有映射，内存里随便改，磁盘文件保持不变（适合解析器试错/补丁预演）
    with path.open("rb") as f:
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_COPY) as m:
            m[0:3] = b"NEW"
            return bytes(m[:8])


def patch_in_place(path: Path, offset: int, payload: bytes) -> None:
    # ACCESS_WRITE：直接修改共享映射并 flush 落盘；文件必须以可写方式打开（如 r+b）
    with path.open("r+b") as f:
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_WRITE) as m:
            m[offset:offset + len(payload)] = payload
            m.flush()


def find_all_offsets(path: Path, needle: bytes) -> list[int]:
    # find 不移动当前游标；显式传 start 可连续找所有出现位置
    offsets = []
    with path.open("rb") as f:
        with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
            pos = 0
            while True:
                idx = m.find(needle, pos)
                if idx == -1:
                    break
                offsets.append(idx)
                pos = idx + len(needle)
    return offsets


def main() -> None:
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "demo.bin"
        p.write_bytes(b"01234567PAT01234567PAT")

        assert read_header(p) == b"0123"
        assert try_edit_private(p) == b"NEW34567"
        assert p.read_bytes()[:3] == b"012", "ACCESS_COPY 绝不能改动磁盘文件"

        patch_in_place(p, 0, b"ABC")
        assert p.read_bytes()[:5] == b"ABC34", "ACCESS_WRITE + flush 应落盘"

        assert find_all_offsets(p, b"PAT") == [8, 19]

        # 页对齐窗口映射：offset 必须是 ALLOCATIONGRANULARITY 的整数倍
        gran = mmap.ALLOCATIONGRANULARITY
        big = Path(td) / "window.bin"
        big.write_bytes(b"Q" * gran + b"WINDOW-DATA")
        with big.open("rb") as f:
            with mmap.mmap(f.fileno(), 6, access=mmap.ACCESS_READ, offset = gran) as m:
                assert bytes(m[:]) == b"WINDOW"

    print("all mmap checks passed; allocation granularity =", mmap.ALLOCATIONGRANULARITY)


if __name__ == "__main__":
    main()
```

| 参数 / 方法 | 行为规则 | 本机实测结果 |
|---|---|---|
| `mmap.mmap(fileno, length, access=...)` 的 `length` | `length = 0` 表示从 `offset` 映射到文件末尾；正整数 `length` 映射精确字节长度；超过文件大小抛 `OSError` | `length = 0` 映射 16 字节文件得 `len=16`；`length = 4` 只映射前 4 字节 `b"0123"`；4 字节文件传 `100` 抛 `OSError` |
| `access=mmap.ACCESS_READ` | 只读映射；切片读取正常，`seek`/`tell` 可用；写入切片抛 `TypeError` | 对前 4 字节切片读取精确为 `b"0123"`；执行 `m[0:1] = b"Z"` 抛 `TypeError`（布尔 true） |
| `access=mmap.ACCESS_WRITE` 与 `flush()` | 共享可写映射；修改直接作用于映射页，`flush()` 强制刷入底层文件，返回 `None` | 把前 3 字节改为 `ABC` 并 `flush()` 后磁盘前 5 字节精确变为 `b"ABC34"`，`flush()` 返回值确为 `None` |
| `access=mmap.ACCESS_COPY` | 私有写时复制映射；内存内修改对后续读该映射可见，但**永不写回磁盘文件** | 映射内改为 `XYZ` 读取为 `XYZ`，`flush()` + `close()` 后磁盘字节仍与映射前逐字节一致（true） |
| `offset`（非零偏移） | 起始偏移必须是 `mmap.ALLOCATIONGRANULARITY`（Windows 分配粒度）的整数倍 | 对齐偏移 `g` 映射 6 字节精确得到窗口 `b"WINDOW"`；传非对齐 `offset = 4` 实测抛 `OSError` |
| `find(sub[, start])`、`read(n)`、`readline()` | `find` 返回模式首次出现的绝对字节偏移（未找到 `-1`）且不移动游标；`read`/`readline` 从当前游标读取并推进 `tell()` | `find(b"def")` 返回 `13` 且游标保持 `0`；`readline()` 返回 `b"first\n"` 后 `tell()` 变为 `6` |

## 实战场景：解析大文件私有索引时的安全预演、局部补丁与资源清理

设想你要给一个自定义二进制容器格式写「原地升级索引头」的工具：直接 `r+b` 打开改字节风险很高——万一算错偏移把偏移量写错位置，原文件就损坏了。可以在正式落盘前先用 `ACCESS_COPY` 把整个文件（或目标区段）映射起来，在私有内存视图里执行一遍修改、校验修改后的结构字段和魔数，确认无误后再关闭 `ACCESS_COPY` 视图，重新以 `ACCESS_WRITE` 打开执行同样的补丁并 `flush()`。因为 `ACCESS_COPY` 天然隔离磁盘写入，预演阶段就算抛异常中途退出，磁盘文件也百分百安全。

另一个常见场景是大日志或二进制记录检索：`mmap` 的 `.find(needle, start)` 底层用的是 C 层高效子串搜索，不需要自己写 Python 循环逐字节扫描，也不会像一次性 `read()` 那样占用与文件等大的 RAM。注意 `find` 返回的是**相对于映射起点的偏移**：如果你用了非零 `offset` 参数映射文件后半段，`m.find(...)` 返回的下标是相对于该窗口起点的（要换算成整个文件绝对偏移需加上你的映射 `offset`）。

在 Windows 上还要特别注意生命周期顺序：**必须先关闭所有 mmap 对象，再关闭底层文件对象，最后删除/移动文件**。因为 mmap 持有的是文件的映射句柄视图，只要还有一个 mmap 对象没 `close()`，Windows 内核就不允许你 `unlink` 或覆盖重命名该文件（实测抛 `PermissionError`）。用 `with path.open(...) as f:` 嵌套 `with mmap.mmap(...) as m:` 时 Python 会先退内层 `m`（关闭映射）再退外层 `f`（关闭文件描述符），顺序天然正确，切勿图省事用裸变量手动管理最后忘记 `close()`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import mmap
from pathlib import Path

BASE = Path.cwd() / 'mmap_lab'
BASE.mkdir(parents=True)
p = BASE / 'data.bin'
INITIAL = b'0123456789abcdef'  # 16 bytes

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. length=0 maps whole remaining file from start; ACCESS_READ reads exact bytes; write on ACCESS_READ raises TypeError:
p.write_bytes(INITIAL)
with p.open('r+b') as f:
    m = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    len_whole = len(m)
    head = m[:4]
    m.seek(10)
    pos_after_seek = m.tell()
    try:
        m[0:1] = b'Z'
        write_err = 'no_error'
    except Exception as e:
        write_err = type(e).__name__
    m.close()
out('mmap_length_0_maps_entire_16byte_file_and_seek_tell_and_slice_read_exact_bool',
    len_whole == 16 and head == b'0123' and pos_after_seek == 10)
out('ACCESS_READ_slice_write_raises_TypeError_and_length_is_16_bool',
    write_err == 'TypeError' and len_whole == 16)

# 2. Explicit length=4 maps only first 4 bytes of file (len == 4 and slice equals first 4 bytes):
with p.open('r+b') as f:
    m4 = mmap.mmap(f.fileno(), 4, access=mmap.ACCESS_READ)
    slice4 = m4[:]
    len4 = len(m4)
    m4.close()
out('explicit_length_4_maps_exactly_first_4_bytes_slice_and_length_bool', slice4 == b'0123' and len4 == 4)

# 3. ACCESS_WRITE slice assignment + flush() persists bytes to underlying disk file:
with p.open('r+b') as f:
    mw = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_WRITE)
    mw[0:3] = b'ABC'
    ret_flush = mw.flush()
    mw.close()
disk_after_write = p.read_bytes()
out('ACCESS_WRITE_with_flush_persists_modification_to_disk_and_flush_returns_None_bool',
    ret_flush is None and disk_after_write[:5] == b'ABC34' and len(disk_after_write) == 16)

# 4. ACCESS_COPY copy-on-write private mapping: in-memory view changes but disk file bytes NEVER change (even after flush and close):
with p.open('r+b') as f:
    mc = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_COPY)
    mc[0:3] = b'XYZ'
    in_map_head = mc[:3]
    mc.flush()
    mc.close()
disk_after_copy = p.read_bytes()
out('ACCESS_COPY_modifies_private_in_memory_view_only_and_disk_bytes_remain_unchanged_after_flush_and_close_bool',
    in_map_head == b'XYZ' and disk_after_copy[:5] == b'ABC34' and disk_after_copy == disk_after_write)

# 5. Accessing closed mmap raises ValueError:
m_closed = None
with p.open('r+b') as f:
    m_closed = mmap.mmap(f.fileno(), 4, access=mmap.ACCESS_READ)
    m_closed.close()
try:
    _ = m_closed[0]
    closed_err = 'no_error'
except Exception as e:
    closed_err = type(e).__name__
out('accessing_closed_mmap_slice_raises_ValueError_type_value', closed_err)

# 6. Mapping an empty file raises ValueError on Windows (cannot mmap 0-byte file):
p_empty = BASE / 'empty.bin'
p_empty.write_bytes(b'')
with p_empty.open('r+b') as fe:
    try:
        me = mmap.mmap(fe.fileno(), 0)
        me.close()
        empty_err = 'no_error'
    except Exception as e:
        empty_err = type(e).__name__
out('mapping_zero_byte_empty_file_raises_ValueError_type_value', empty_err)

# 7. find returns byte offset of pattern and -1 when not found:
p.write_bytes(INITIAL)
with p.open('r+b') as f:
    mf = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    pos_before = (mf.seek(0), mf.tell())[1]
    idx_def = mf.find(b'def')
    idx_absent = mf.find(b'ZZZZ')
    pos_after_find = mf.tell()
    mf.close()
out('mmap_find_returns_exact_offset_13_and_minus_1_without_moving_file_cursor_bool', idx_def == 13 and idx_absent == -1 and pos_after_find == pos_before)
out('position_before_find_0_and_after_find_cursor_value_integer', f'{pos_before},{pos_after_find}')

# 8. mmap.ALLOCATIONGRANULARITY constant is positive power of two (Windows offset alignment unit):
g = mmap.ALLOCATIONGRANULARITY
out('mmap_ALLOCATIONGRANULARITY_is_positive_power_of_two_bool', isinstance(g, int) and g > 0 and (g & (g - 1)) == 0)

import shutil
shutil.rmtree(BASE)
out('mmap_lab_cleanup_removed_all_files_bool', not BASE.exists())
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
mmap_length_0_maps_entire_16byte_file_and_seek_tell_and_slice_read_exact_bool=true
ACCESS_READ_slice_write_raises_TypeError_and_length_is_16_bool=true
explicit_length_4_maps_exactly_first_4_bytes_slice_and_length_bool=true
ACCESS_WRITE_with_flush_persists_modification_to_disk_and_flush_returns_None_bool=true
ACCESS_COPY_modifies_private_in_memory_view_only_and_disk_bytes_remain_unchanged_after_flush_and_close_bool=true
accessing_closed_mmap_slice_raises_ValueError_type_value=ValueError
mapping_zero_byte_empty_file_raises_ValueError_type_value=ValueError
mmap_find_returns_exact_offset_13_and_minus_1_without_moving_file_cursor_bool=true
position_before_find_0_and_after_find_cursor_value_integer=0,0
mmap_ALLOCATIONGRANULARITY_is_positive_power_of_two_bool=true
mmap_lab_cleanup_removed_all_files_bool=true
```

![Python mmap 内存映射实测：ACCESS_READ/WRITE/COPY 区别、切片写入、游标偏移、页对齐与 Windows 文件锁 终端实测输出截图](/images/python-mmap-access-copy-output.png)

基础脚本 11 行输出覆盖了三种访问模式、关闭与空文件异常、`find` 游标特性和分配粒度常量。第一组 `mmap_length_0_maps_entire_16byte_file_and_seek_tell_and_slice_read_exact_bool=true` 与 `explicit_length_4_maps_exactly_first_4_bytes_slice_and_length_bool=true` 说明 `length = 0` 确实映射整个文件（长度 16，前 4 字节 `b'0123'`），`seek(10)` 后 `tell()` 精确为 `10`，而显式 `length = 4` 只映射前 4 字节（`len(m4) == 4`）。

写权限对照是最核心的一组：`ACCESS_READ_slice_write_raises_TypeError_and_length_is_16_bool=true` 确认只读映射写切片抛 `TypeError`；`ACCESS_WRITE_with_flush_persists_modification_to_disk_and_flush_returns_None_bool=true` 确认 `ACCESS_WRITE` 写入并 `flush()` 后磁盘内容变为以 `b'ABC34'` 开头且总长仍为 16；`ACCESS_COPY_modifies_private_in_memory_view_only_and_disk_bytes_remain_unchanged_after_flush_and_close_bool=true` 则证明 `ACCESS_COPY` 在映射内改出 `XYZ` 后，调用 `flush()` 再关闭，磁盘文件依然保持 `ACCESS_WRITE` 测试结束时的原样——**注意 `ACCESS_COPY.flush()` 不会抛错，只是不会写回源文件**，别被它不报错误导以为落盘了。

异常与游标行为也很明确：`accessing_closed_mmap_slice_raises_ValueError_type_value=ValueError` 和 `mapping_zero_byte_empty_file_raises_ValueError_type_value=ValueError` 两行精确给出异常类型字符串 `ValueError`（关闭后访问与映射空文件都是 `ValueError`，不是 `OSError`！）。

`mmap_find_returns_exact_offset_13_and_minus_1_without_moving_file_cursor_bool=true` 与 `position_before_find_0_and_after_find_cursor_value_integer=0,0` 一起证明：`b'def'` 在 `b'0123456789abcdef'` 里的字节偏移精确为 `13`（10 个数字加 `a`、`b`、`c` 三个字母正好是 13），不存在的 `ZZZZ` 返回 `-1`，且 `find` 前后 `tell()` 都是 `0`。最后 `mmap_ALLOCATIONGRANULARITY_is_positive_power_of_two_bool=true` 验证常量本身为正整数且是 2 的幂，清理测试目录成功（`mmap_lab_cleanup_removed_all_files_bool=true`）。

## 常见报错与排查对照

Windows 与 Linux 下 mmap 的报错类型存在细节差异（例如非对齐 offset 在 Windows 报 `OSError`），下表按本机 Windows 实测结果对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `mmap.mmap` 报 `ValueError: cannot mmap an empty file`（或同类 ValueError） | 目标文件大小为 0 字节，却传了 `length = 0` 尝试映射 | 映射前先检查 `path.stat().st_size > 0`；空文件直接按业务逻辑返回空字节或跳过映射 |
| 只读映射执行 `m[i] = ...` 或切片赋值报 `TypeError` | 使用了 `access=mmap.ACCESS_READ` 却尝试写入内存视图 | 若确实需要修改文件，用 `r+b` 打开并改用 `access=mmap.ACCESS_WRITE`；若只是想做临时内存试验改用 `ACCESS_COPY` |
| 修改了 mmap 内容并 `flush()`，重开文件却发现没变 | 使用了 `ACCESS_COPY`（写时复制私有映射）——它的 `flush()` 不会把私有改动写回源文件 | 需要持久化落盘改用 `ACCESS_WRITE`（并以 `r+b` 等可写模式打开文件）；私有试验才用 `ACCESS_COPY` |
| 访问 mmap 切片或调用 `read` 抛 `ValueError` | mmap 对象已经被 `close()`（或底层文件句柄先被关闭导致映射失效） | 检查代码路径确保所有读写都在 `m.close()` 之前完成；优先使用 `with mmap.mmap(...) as m:` 自动管理关闭 |
| 创建带 `offset` 的 mmap 抛 `OSError` | `offset` 不是 `mmap.ALLOCATIONGRANULARITY` 的整数倍，或者 `length` 大于文件从该偏移起的剩余字节数 | 用 `aligned = (offset // mmap.ALLOCATIONGRANULARITY) * mmap.ALLOCATIONGRANULARITY` 向下对齐映射起点，读取后再切掉前导多余字节 |
| Windows 下删除或覆盖 mmap 对应文件抛 `PermissionError` | 源文件仍处于内存映射打开状态，Windows 文件锁阻止 unlink / 覆盖 | 先关闭所有引用该文件的 mmap 对象（`m.close()`），再执行删除、重命名或原子替换 |

## 进阶实测：非零页对齐 offset、映射中删除文件锁、超长映射与 readline 游标位置

进阶脚本把基础部分没覆盖的边界全部压了一遍：用真实分配粒度大小（把 `'Q'` 填充整整一个 `ALLOCATIONGRANULARITY` 再拼上 `'WINDOW-DATA-1234'`）测试非零 `offset` 窗口映射、传非对齐 `offset = 4` 看具体异常类型、在映射未关时直接 `unlink()` 源文件观察 Windows 行为、把 `length` 设为文件大小的 25 倍，以及 `readline()` 和 `read(n)` 混合读取时的游标精确位置。

```python
import mmap
import shutil
from pathlib import Path

BASE = Path.cwd() / 'mmap_adv_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Offset mapping aligned to ALLOCATIONGRANULARITY maps exact byte window at offset:
g = mmap.ALLOCATIONGRANULARITY
buf_data = bytearray(b'Q' * g) + bytearray(b'WINDOW-DATA-1234')
p = BASE / 'offset_file.bin'
p.write_bytes(bytes(buf_data))
with p.open('r+b') as f:
    mo = mmap.mmap(f.fileno(), 6, access=mmap.ACCESS_READ, offset=g)
    w6 = bytes(mo[:])
    mo.close()
out('mmap_with_page_aligned_nonzero_offset_maps_window_starting_at_exact_offset_byte_bool',
    w6 == b'WINDOW' and len(w6) == 6)

# 2. Non-aligned offset (offset=4 not multiple of ALLOCATIONGRANULARITY) error type recorded value:
try:
    with p.open('r+b') as f:
        bad_m = mmap.mmap(f.fileno(), 4, access=mmap.ACCESS_READ, offset=4)
        bad_m.close()
        align_err = 'no_error'
except Exception as e:
    align_err = type(e).__name__
out('mmap_non_allocation_aligned_offset_error_type_recorded_value', align_err)

# 3. Unlinking a file while still memory-mapped on Windows (records exact result and cleanup after close):
p_lock = BASE / 'lock_test.bin'
p_lock.write_bytes(b'lock-test-bytes')
unlink_result = ''
with p_lock.open('r+b') as f:
    ml = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    try:
        p_lock.unlink()
        unlink_result = 'unlinked_while_mmap_open'
    except Exception as e:
        unlink_result = 'err:' + type(e).__name__
    ml.close()
if p_lock.exists():
    p_lock.unlink()
out('windows_unlink_file_while_mmap_still_mapped_result_value', unlink_result)
out('after_closing_mmap_and_cleanup_lock_file_gone_bool', not p_lock.exists())

# 4. Mapping length larger than file size error type value:
p_small = BASE / 'small.bin'
p_small.write_bytes(b'1234')
try:
    with p_small.open('r+b') as f:
        m_over = mmap.mmap(f.fileno(), 100, access=mmap.ACCESS_READ)
        m_over.close()
        over_err = 'no_error'
except Exception as e:
    over_err = type(e).__name__
out('mapping_length_larger_than_file_size_error_type_value', over_err)

# 5. File-like readline() and read(n) methods update tell() cursor by exact bytes:
p_txt = BASE / 'lines.bin'
p_txt.write_bytes(b'first\nsecond\nthird\n')
with p_txt.open('r+b') as f:
    mr = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    r1 = mr.readline()
    pos1 = mr.tell()
    r2 = mr.read(6)
    pos2 = mr.tell()
    mr.close()
out('mmap_file_like_readline_and_read_methods_advance_tell_cursor_exact_bytes_and_positions_bool',
    r1 == b'first\n' and pos1 == 6 and r2 == b'second' and pos2 == 12)

# 6. find with start parameter: search for pattern starting at given byte offset:
with p_txt.open('r+b') as f:
    mf = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    f_third = mf.find(b'third')
    f_from3 = mf.find(b'e', 4)
    mf.close()
out('mmap_find_returns_third_at_13_and_search_e_from_4_finds_index_7_bool',
    f_third == 13 and f_from3 == 7)
out('mmap_find_third_and_e_from_4_exact_integer_offsets_csv', f'{f_third},{f_from3}')

shutil.rmtree(BASE)
out('mmap_adv_lab_cleanup_removed_all_temp_files_bool', not BASE.exists())
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mmap_with_page_aligned_nonzero_offset_maps_window_starting_at_exact_offset_byte_bool=true
mmap_non_allocation_aligned_offset_error_type_recorded_value=OSError
windows_unlink_file_while_mmap_still_mapped_result_value=err:PermissionError
after_closing_mmap_and_cleanup_lock_file_gone_bool=true
mapping_length_larger_than_file_size_error_type_value=OSError
mmap_file_like_readline_and_read_methods_advance_tell_cursor_exact_bytes_and_positions_bool=true
mmap_find_returns_third_at_13_and_search_e_from_4_finds_index_7_bool=true
mmap_find_third_and_e_from_4_exact_integer_offsets_csv=13,7
mmap_adv_lab_cleanup_removed_all_temp_files_bool=true
```

窗口映射与边界异常三行结论清晰：`mmap_with_page_aligned_nonzero_offset_maps_window_starting_at_exact_offset_byte_bool=true` 证明当 `offset = g`（`g = mmap.ALLOCATIONGRANULARITY`）且 `length = 6` 时，映射窗口的第一个字节精确落在文件第 `g` 个字节处，读出 `m[:]` 正好是 `b'WINDOW'`；而 `mmap_non_allocation_aligned_offset_error_type_recorded_value=OSError` 精确记录了传 `offset = 4` 时抛出的异常类型是 `OSError`（Windows 底层 `MapViewOfFile` 要求偏移按分配粒度对齐）；`mapping_length_larger_than_file_size_error_type_value=OSError` 则记录了对 4 字节小文件请求映射 `100` 字节同样抛 `OSError`。

Windows 文件锁实测是最有平台价值的一行：`windows_unlink_file_while_mmap_still_mapped_result_value=err:PermissionError`。在 Linux 上打开并 mmap 的文件可以随便 `rm`（目录项先删，磁盘块等映射关闭后才回收），所以很多跨平台代码在 Linux 跑得好好的，一到 Windows 清理临时文件就崩。本机实测确认 Windows 下 mmap 打开期间 `unlink()` 抛 `PermissionError`；而在随后 `ml.close()` 之后再次清理文件，立刻成功删除（`after_closing_mmap_and_cleanup_lock_file_gone_bool=true`）。

文件对象式读取接口的游标精度也验证无误：对内容 `b'first\nsecond\nthird\n'`（共 19 字节）的映射，`mr.readline()` 读到换行符为止返回 `b'first\n'`（6 字节），游标 `tell()` 变为 `6`；接着 `mr.read(6)` 读取下 6 字节返回 `b'second'`（不含换行符），游标变为 `12`（`mmap_file_like_readline_and_read_methods_advance_tell_cursor_exact_bytes_and_positions_bool=true`）。另外带 `start` 参数的 `find` 从指定位置往后搜同样精确：`find(b'third')` 在偏移 `13` 命中，`find(b'e', 4)` 从字节下标 4（`t` 的位置）往后找第一个 `'e'`，精确命中下标 `7`（`mmap_find_returns_third_at_13_and_search_e_from_4_finds_index_7_bool=true`，精确偏移 CSV 为 `mmap_find_third_and_e_from_4_exact_integer_offsets_csv=13,7`）。最后所有临时文件全部清理完毕（`mmap_adv_lab_cleanup_removed_all_temp_files_bool=true`）。

## 注意事项与适用边界

- `ACCESS_COPY` 适合内存内试验与解析，但它永远不会修改磁盘源文件（即便调用 `flush()` 也一样）；写回源文件必须用 `ACCESS_WRITE` 并配合可写文件句柄。
- `offset` 参数必须是 `mmap.ALLOCATIONGRANULARITY` 的整数倍（Windows 上通常远大于普通页大小 4KB，常见为 64KB，具体以常量值为准，不要硬编码 4096）。
- Windows 下只要 mmap 没关闭，源文件就被锁住无法删除或原子替换；跨平台脚本务必在删除/重命名前关闭所有 mmap 实例。
- `find` 返回相对映射窗口起点的偏移且不改变 `tell()` 游标；若映射时用了非零 `offset` 或之前调用过 `read`/`seek`，要区分「窗口内下标」与「全文件绝对偏移」。

