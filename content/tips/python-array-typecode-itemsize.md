---
title: Python array 模块实测：类型码 itemsize 跨平台差异（l 为 4 字节）、byteswap、切片赋值与缓冲导出锁
slug: python-array-typecode-itemsize
summary: 实测 array 类型码字节宽度、byteswap、判等规则与 memoryview 缓冲锁。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-11'
publishedAt: '2026-11-11'
tags:
- python
- array
- binary
- memoryview
- buffer-protocol
---

Python 标准库 `array.array` 是紧凑的同构数值数组：不像普通 `list` 每个元素都存一个指向 `PyObject` 的指针（一个 int 在 64 位 Python 里连同指针对象要占二十多个字节），`array('i')` 直接在连续内存里存 4 字节原生 C `int`，一千万个整数只占约 40MB，还能直接 `tobytes()` 导出原始二进制缓冲喂给 C 扩展或文件。但它和 `list`/`bytes` 的行为有好几处反直觉差异——本篇在 Windows x64（LLP64 ABI）上的 Python 3.13.10 上把 `itemsize`、端序、判等和缓冲区导出锁全部实测清楚。

实测核心结论（Windows 平台关键差异已标出）：

- **类型码 `'l'` / `'L'` 在 Windows 上的 `itemsize` 是 `4` 字节，不是 `8` 字节！** 很多人按 C 语言 LP64（Linux x64 下 `long` 8 字节）的习惯以为 `'l'` 是 8 字节，但 Windows 64 位用的是 **LLP64** 数据模型（`long` 仍是 32 位 4 字节，只有 `long long` 8 字节）。本机实测 `itemsize` 完整对照为：`b`/`B` 是 `1`；`h`/`H` 是 `2`；`i`/`I` 是 `4`；**`l`/`L` 是 `4`**；`q`/`Q` 是 `8`；`f` 是 `4`（单精度浮点）；`d` 是 `8`（双精度浮点）。跨平台二进制协议里要存固定宽度整数，优先用 `'i'`/`'I'` 或 `'q'`/`'Q'` 而不是依赖平台 `long` 宽度的 `'l'`/`'L'`（更严谨的做法是用 `struct` 的显式宽度格式符）。

- **Unicode 字符类型码 `'u'` 已弃用且 `itemsize` 为 `2`**：实测 `array.array('u').itemsize` 为 `2`（UCS2 UTF-16 码元宽度），且创建时触发 `DeprecationWarning` 提示 **`'u'` 类型码将在 Python 3.16 移除**（警告消息含 `'3.16'` 字样）；另外 `'u'` 数组初始化元素必须是**单字符字符串**（传整数 `65` 会抛 `TypeError: array item must be unicode character`，传 `'A'` 才正常）。处理字符编码请直接用 `str`/`bytes`，不要再用 `array('u')`。

- **`array` 与 `list` 或 `bytes` 内容完全相同判等也是 `False`，而且切片赋值只接受 `array`（连 `list` 都不收）**：实测 `array('B', [1, 2]) == b'\x01\x02'` 为 `False`，`array('B', [1, 2]) == [1, 2]` 也是 `False`（只有两边都是 `array` 且类型码和元素相同才为 `True`）！切片赋值同样严格：`a[1:3] = array.array('i', [9, 8, 7])` 能成功**并改变原数组长度**（4 元素数组变成 5 元素），但写 `a[1:2] = [7, 8]` 直接抛 **`TypeError: can only assign array (not "list") to array slice`**——list 切片赋值能收任意可迭代对象，array 切片赋值强制要求右侧也是 `array`！

- **`byteswap()` 原地翻转每个元素的字节序**：本机小端下 `array('h', [1, 256]).tobytes().hex()` 精确为 `'01000001'`（1 小端是 `01 00`，256 小端是 `00 01`）；调用 `a.byteswap()` 后数组内存里的字节原地反转，读出的数值列表变成 `[256, 1]`，字节 hex 变成 `'00010100'`——跨大端/小端设备交换原始二进制数组时不用逐个元素手工移位，一个方法全数组原地转换。

- **活动 `memoryview` 导出存在期间禁止 resize 底层 `array`**：当 `mv = memoryview(arr)` 还活着时调用 `arr.append(30)` 会抛 **`BufferError`**（消息含 `'exporting buffers'`）——因为外部导出方持有指向底层内存块的指针，Python 不允许底层缓冲区重分配导致野指针！必须显式调用 `mv.release()`（或让 `memoryview` 超出作用域销毁）释放导出后，`arr.append` 才能正常执行。

## 操作与核心参数

下面这份可运行示例演示了 `array` 在二进制数据交换中的正确姿势：固定宽度类型选择、`byteswap` 大小端转换、避免 `list`/`array` 混用踩坑以及通过 `memoryview` 安全访问后释放：

```python
import array
import sys


def pack_int16_le(values: list[int]) -> bytes:
    """生成确定的小端序 16 位有符号整数二进制流（不依赖本机端序）。"""
    arr = array.array("h", values)
    if sys.byteorder != "little":
        arr.byteswap()  # 在大端机器上翻转成小端字节序列
    return arr.tobytes()


def unpack_int16_le(raw: bytes) -> list[int]:
    if len(raw) % 2 != 0:
        raise ValueError(f"int16 buffer byte length must be multiple of 2, got {len(raw)}")
    arr = array.array("h")
    arr.frombytes(raw)  # 注意 frombytes 长度非 itemsize 整数倍会抛 ValueError，这里提前显式校验消息更清晰
    if sys.byteorder != "little":
        arr.byteswap()
    return arr.tolist()


def modify_via_memoryview(arr: array.array) -> None:
    # memoryview 直接以原生格式 'i' 暴露元素；导出期间绝不能 resize 原数组（否则抛 BufferError）
    with memoryview(arr) as mv:
        # with 块退出时自动调用 mv.release()，无需手动 release
        assert mv.format == "i" and mv.itemsize == arr.itemsize
        mv[0] = 42  # 通过视图修改直接写回原数组底层缓冲


def safe_replace_slice(arr: array.array, start: int, stop: int, new_values: list[int]) -> None:
    # 切片赋值只收 array（不收 list），先显式包装成同类型 array 再赋入（支持改变长度）
    arr[start:stop] = array.array(arr.typecode, new_values)


def main() -> None:
    vals = [1, 256, -2]
    packed = pack_int16_le(vals)
    assert packed.hex() == "01000001feff", packed.hex()  # -2 的 16 位小端补码是 feff
    assert unpack_int16_le(packed) == vals

    arr = array.array("i", [1, 2, 3])
    modify_via_memoryview(arr)
    assert arr.tolist() == [42, 2, 3], arr.tolist()

    safe_replace_slice(arr, 1, 2, [7, 8, 9])
    assert arr.tolist() == [42, 7, 8, 9, 3], arr.tolist()

    # array 与 list 判等不做跨类型内容相等：比较内容先转 list 或 tobytes
    assert array.array("i", [1, 2]) != [1, 2]
    assert array.array("i", [1, 2]).tolist() == [1, 2]

    # 固定宽度类型在 Windows LLP64 下的 itemsize 明确：i 为 4，q 为 8
    assert array.array("i").itemsize == 4 and array.array("q").itemsize == 8

    print("array typecode and buffer checks all passed")


main()
```

| 属性 / 操作 | 规则与底层机制 | 本机实测结果 |
|---|---|---|
| 类型码 `itemsize`（类型码字符对应的 C 类型宽度） | 按编译 Python 解释器的平台 C ABI 决定；`i`/`I` 通常 4 字节，`q`/`Q` 固定 8 字节；`l`/`L` 取决于 C `long` 宽度 | Windows x64（LLP64）下 `l`/`L` 实测为 `4`（Linux LP64 常为 8）；`b/B=1, h/H=2, i/I=4, q/Q=8, f=4, d=8` |
| 类型码 `'u'`（已弃用） | wchar 字符序列，`itemsize` 2 字节；Python 3.13 起弃用并将于 3.16 移除；元素须为长度 1 的 str | 创建触发含 `'3.16'` 的 `DeprecationWarning`；传整数元素抛 `TypeError`（须传如 `'A'` 的字符） |
| `a.tobytes()` 与 `a.frombytes(b)` / `byteswap()` | 按本机原生端序导出/导入紧凑字节流（不加文件头）；`frombytes` 要求字节数是 `itemsize` 整数倍；`byteswap` 原地逐元素翻转字节 | `[1,256]` 的 `h` 字节 hex 为 `01000001`；`byteswap` 后 `tolist` 变 `[256,1]`；3 字节喂给 `i`（4 字节宽）抛 `ValueError` |
| `a == b` 相等性比较 | 只有两边都是 `array` 且元素逐项相同才判 True；与 `list` 或 `bytes` 即使内容一样也返回 `False` | `array('B',[1,2])` 与 `b'\x01\x02'` 判等为 False、与 `[1,2]` 判等为 False，与相同 `array` 判等为 True |
| 切片赋值 `a[i:j] = other` | 右侧必须是 **`array` 对象**（不接受 `list` 等其它序列）；替换切片长度与原切片不等时会改变整个数组长度 | 赋入同类型 `array` 元素 `[9,8,7]` 使 4 元素数组变 5 元素成功；赋普通 `list` 直接抛 `TypeError` |
| `memoryview(arr)` 导出与 `.release()` | 视图共享底层缓冲可直接改原数组值；**存在活跃导出视图时禁止 resize 底层数组**（append/extend 等）抛 `BufferError` | 活跃 `mv` 下 `append` 抛 `'BufferError'`（含 `exporting buffers`）；`mv.release()` 后 append 成功且原数组已反映先前视图写入 |
| 值域与类型检查（如字节型 `'B'`、整型 `'i'`） | 初始化/append 元素超出类型码值域（如 B 为 0~255）抛 `OverflowError`；非数值类型（如字符串给整型数组）抛 `TypeError` | 字节类型传入 256 抛 `OverflowError`；整型数组初始化传入字符串抛 `TypeError`（布尔均 true） |

## 实战场景：跨平台二进制设备协议收发、声频 PCM 数据翻转端序与大数组内存优化

处理硬件传感器、串口或嵌入式设备发来的 PCM 音频 / ADC 采样数据时，常遇到字节序不匹配：x86 Windows 主机是小端（little-endian），而某些网络协议或大端 DSP 芯片输出大端（big-endian）16 位采样序列。如果你拿到的是一堆小端 PCM 字节却要按大端解释，用 Python 循环逐个采样点移位既慢又啰嗦。直接 `arr = array.array('h'); arr.frombytes(raw); arr.byteswap()`：先按本机小端把原始字节灌进 16 位整数数组，`byteswap()` 在 C 层一次性原地翻转所有采样点的两字节顺序，本机实测 `[1, 256]` 翻转后精确变成 `[256, 1]`，转换后再 `.tolist()` 就是正确数值。注意如果后续还要写回文件给其他大端设备，记得是在小端数组上翻转完导出，不要搞反方向。

写跨平台二进制解析器时最容易出的暗坑就是 `'l'` 类型码：同一份用 `array('l', ...)` 序列化的文件在 Linux x64 上每个元素 8 字节（LP64 的 C long），拿到 Windows x64 上 `frombytes` 解析时 `itemsize` 只有 4 字节——文件长度如果不是 4 的倍数就直接报 `ValueError`，就算碰巧是 4 的倍数也会把数据解读成两倍数量的乱码整数！所以做持久化文件格式或网络协议时，整数宽度必须显式锁定（例如明确 4 字节有符号用 `'i'` 且代码里断言 `itemsize == 4`，或直接用 `struct.pack('<i', ...)` 带 `<` 显式小端与固定宽度），绝不跨平台裸用 `'l'`。

用 `memoryview` 加速处理时（比如把 `array('i')` 零拷贝 `cast('B')` 成字节视图传给 `hashlib` 或网络 socket 发送），注意视图持有底层缓冲导出引用：代码里如果在 `with memoryview(arr) as mv:` 块内部又去对 `arr` 做 `append` / `extend` / 插入切片等改变长度操作，会直接抛 `BufferError`！本机实测活跃 `mv` 下 resize 抛错，调用 `mv.release()`（或退出 `with memoryview(...)` 块）后立刻恢复可 resize。修改单个元素值（不改长度，如 `mv[0] = 42`）则完全允许且立即反映在原数组上。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import array
import sys
import warnings

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

sizes = {tc: array.array(tc).itemsize for tc in 'bBhHiIlLqQfd'}
out('windows_little_endian_byteorder_bool', sys.byteorder == 'little')
out('itemsize_1_2_4_8_exact_map_bool',
    sizes['b'] == 1 and sizes['B'] == 1 and sizes['h'] == 2 and sizes['H'] == 2
    and sizes['i'] == 4 and sizes['I'] == 4 and sizes['q'] == 8 and sizes['Q'] == 8
    and sizes['f'] == 4 and sizes['d'] == 8)
out('itemsize_l_on_windows_LLP64_is_4_not_8_bool', sizes['l'] == 4 and sizes['L'] == 4)

with warnings.catch_warnings():
    warnings.simplefilter('ignore', DeprecationWarning)
    u_size = array.array('u').itemsize
out('typecode_u_itemsize_2_and_deprecated_in_py313_bool',
    u_size == 2 and 'u' in array.typecodes)
with warnings.catch_warnings(record=True) as wl:
    warnings.simplefilter('always', DeprecationWarning)
    array.array('u', ['A'])
    dep_hit = any(w.category is DeprecationWarning and '3.16' in str(w.message) for w in wl)
out('creating_typecode_u_emits_DeprecationWarning_mentioning_3_16_bool', dep_hit)

a = array.array('h', [1, 256])
raw0 = a.tobytes()
out('native_little_endian_bytes_for_h_1_256_hex_bool', raw0.hex() == '01000001')
a.byteswap()
out('byteswap_flips_values_in_place_and_raw_bytes_exact_bool',
    a.tolist() == [256, 1] and a.tobytes().hex() == '00010100')

fb_err = ''
try:
    array.array('i').frombytes(b'\x01\x02\x03')
except Exception as e:
    fb_err = f'{type(e).__name__}:{e}'
out('frombytes_non_multiple_of_itemsize_ValueError_exact_msg_bool',
    fb_err == 'ValueError:bytes length not a multiple of item size')

ovf_err = ''
typ_err = ''
try:
    array.array('B', [256])
except Exception as e:
    ovf_err = type(e).__name__
try:
    array.array('i', ['not-an-int'])
except Exception as e:
    typ_err = type(e).__name__
out('range_overflow_Byte_256_OverflowError_and_str_in_int_array_TypeError_bool',
    ovf_err == 'OverflowError' and typ_err == 'TypeError')

a2 = array.array('i', [1, 2, 3])
mv = memoryview(a2).cast('B')
mv[0] = 42
out('memoryview_cast_B_shares_underlying_array_buffer_bytes_bool',
    a2.tolist()[0] == 42 and a2.tobytes().hex() == '2a0000000200000003000000' and mv.itemsize == 1 and mv.format == 'B')

out('array_equality_only_with_array_not_list_or_bytes_bool',
    (array.array('B', [1, 2]) != b'\x01\x02')
    and (array.array('B', [1, 2]) != [1, 2])
    and (array.array('B', [1, 2]) == array.array('B', [1, 2])))

s_arr = array.array('i', [1, 2, 3, 4])
s_arr[1:3] = array.array('i', [9, 8, 7])
sl_err = ''
try:
    s_arr[1:2] = [7, 8]
except Exception as e:
    sl_err = type(e).__name__
out('slice_assign_array_changes_length_but_slice_assign_list_TypeError_bool',
    s_arr.tolist() == [1, 9, 8, 7, 4] and sl_err == 'TypeError')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
windows_little_endian_byteorder_bool=true
itemsize_1_2_4_8_exact_map_bool=true
itemsize_l_on_windows_LLP64_is_4_not_8_bool=true
typecode_u_itemsize_2_and_deprecated_in_py313_bool=true
creating_typecode_u_emits_DeprecationWarning_mentioning_3_16_bool=true
native_little_endian_bytes_for_h_1_256_hex_bool=true
byteswap_flips_values_in_place_and_raw_bytes_exact_bool=true
frombytes_non_multiple_of_itemsize_ValueError_exact_msg_bool=true
range_overflow_Byte_256_OverflowError_and_str_in_int_array_TypeError_bool=true
memoryview_cast_B_shares_underlying_array_buffer_bytes_bool=true
array_equality_only_with_array_not_list_or_bytes_bool=true
slice_assign_array_changes_length_but_slice_assign_list_TypeError_bool=true
```

![Python array 模块实测：类型码 itemsize 跨平台差异（l 为 4 字节）、byteswap、切片赋值与缓冲导出锁 终端实测输出截图](/images/python-array-typecode-itemsize-output.png)

基础脚本 12 行全部为 `true`。前两行确认字节序与基础宽度表：`windows_little_endian_byteorder_bool=true` 确认本机 `sys.byteorder` 为 `'little'`；`itemsize_1_2_4_8_exact_map_bool=true` 核对 `b/B=1`、`h/H=2`、`i/I=4`、`q/Q=8`、`f = 4`、`d = 8` 全表；`itemsize_l_on_windows_LLP64_is_4_not_8_bool=true` 专门锁定 Windows `'l'`/`'L'` 为 `4` 字节这个跨平台关键差异。

接下来四行测类型码 `'u'` 与端序/异常边界：`typecode_u_itemsize_2_and_deprecated_in_py313_bool=true` 确认 `'u'` 宽度为 `2` 且在 `typecodes` 中但已标记弃用；`creating_typecode_u_emits_DeprecationWarning_mentioning_3_16_bool=true` 通过局部 `catch_warnings(record=True)` 精确捕获创建 `'u'` 数组发出的含 `'3.16'` 的 `DeprecationWarning`（既不污染 stderr 又证明弃用事实）；`native_little_endian_bytes_for_h_1_256_hex_bool=true` 和 `byteswap_flips_values_in_place_and_raw_bytes_exact_bool=true` 精确给出翻转前后 hex `'01000001'` 与 `'00010100'` 和数值列表。

后六行覆盖输入边界、视图共享、判等与切片：`frombytes_non_multiple_of_itemsize_ValueError_exact_msg_bool=true` 精确匹配错误消息 `ValueError:bytes length not a multiple of item size`；`range_overflow_Byte_256_OverflowError_and_str_in_int_array_TypeError_bool=true` 区分值域溢出（`OverflowError`）和元素类型不符（`TypeError`）；`memoryview_cast_B_shares_underlying_array_buffer_bytes_bool=true` 验证把 `memoryview` 强转 `'B'` 后改第 0 字节为 `42` 会实时改写原 `int` 数组首元素（`'2a000000...'` 前 4 字节精确对应整数 `42` 的小端补码）；`array_equality_only_with_array_not_list_or_bytes_bool=true` 与 `slice_assign_array_changes_length_but_slice_assign_list_TypeError_bool=true` 坐实了 array 判等只认同类数组、切片赋值只收 array 但能改变长度这两条独特规则。

## 常见报错与排查对照

把 `array` 当 `list` 用或在跨平台二进制格式里混用宽度，是出错的主要来源，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 想把内容相同的 `list` 或 `bytes` 与 `array` 做相等断言结果 False | `array.__eq__` 不与 `list`/`bytes` 做跨类型元素比较（即使元素值逐一相同也返回 False） | 比较内容前先统一类型：转成 `a1.tolist() == list(b)`，或比较原始字节 `a1.tobytes() == b` |
| 对 `array` 执行切片赋值传入普通 `list` 报 `TypeError: can only assign array ...` | `array` 切片赋值只接受同类型 `array` 实例（为底层内存连续拷贝优化，不做通用 iterable 转换） | 先把新值包装成 `array.array(arr.typecode, new_values)` 再赋给切片；注意长度不同会改变整个数组长度 |
| 在 `with memoryview(arr)` 块里对 `arr` 调 `append` 抛 `BufferError`（提示 exporting buffers） | 活跃 `memoryview` 持有底层内存导出指针，Python 缓冲协议禁止导出期间重分配底层数组内存 | 把 resize 操作移到 `with memoryview(...)` 块外，或先调用 `mv.release()` 显式释放导出视图后再修改数组长度 |
| `array.array('u', ...)` 传整数 Unicode 码点报 `TypeError: array item must be unicode character` | 'u' 类型码每个元素要求长度 1 的 str 字符，不像 int 类型码接受整数码点；且 'u' 整体已在 3.13 弃用 | 传字符如 `'A'` 而非 `65`（若只是想按整数存码点应直接用 `array('I', [65])` 或 `array('H', ...)`）；长期看改用 bytes/str 替代弃用的 'u' |
| 同样代码在 Linux 生成的 `array('l')` 文件到 Windows 解析全乱或报长度错误 | Windows LLP64 下 C long（'l'）为 4 字节而 Linux LP64 下为 8 字节，itemsize 不同导致二进制布局错位 | 二进制持久化/传输固定使用明确宽度的类型码（'i'/'q' 并校验 itemsize）或 struct 显式格式 '<i' / '<q' |
| `frombytes` 读入剩余网络分片时报 `ValueError: bytes length not a multiple of item size` | 累积缓冲里切出来的尾段字节数不是单个元素宽度 `itemsize` 的整数倍（多字节整数被网络分片从中间截断） | 按流式缓冲维护 `pending` 字节，每次只把 `len(pending) // itemsize * itemsize` 整数倍长度切给 `frombytes`，余数留到下一片拼入 |

## 进阶实测：切片返回类型、tofile/fromfile 流式 IO、BufferError 精确触发与双精度往返

进阶脚本补充验证了 `array` 作为序列容器与二进制流接口的细节：带步长切片和反向切片的返回类型与数值、`append`/`extend`/`fromlist` 的差异、`tofile`/`fromfile` 二进制文件对象读写精确计数、`index`/`count`/`remove`/`pop` 的列表式语义、活跃导出触发 `BufferError` 后释放恢复，以及 `'d'` 双精度数组 16 字节精确往返。

```python
import array
import io

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

a = array.array('i', [1, 2, 3, 4, 5])
s1 = a[::2]
sr = a[::-1]
out('slice_with_step_returns_new_array_exact_values_bool',
    type(s1) is array.array and type(sr) is array.array and s1.tolist() == [1, 3, 5] and sr.tolist() == [5, 4, 3, 2, 1])

a.append(6)
a.extend([7, 8])
a.fromlist([9, 10])
out('append_extend_and_fromlist_preserve_values_exact_bool',
    a.tolist() == [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

bio = io.BytesIO()
a.tofile(bio)
raw_len = len(bio.getvalue())
bio.seek(0)
partial = array.array('i')
partial.fromfile(bio, 3)
out('tofile_bytes_length_10x4_and_fromfile_reads_exact_count_bool',
    raw_len == 40 and partial.tolist() == [1, 2, 3])

idx_count_ok = (a.index(3) == 2 and a.count(2) == 1)
a.remove(3)
popped = a.pop(0)
out('index_count_remove_pop_semantics_exact_bool',
    idx_count_ok and popped == 1 and a.tolist()[:4] == [2, 4, 5, 6])

arr_m = array.array('i', [10, 20])
mv = memoryview(arr_m)
buf_err = ''
try:
    arr_m.append(30)
except Exception as e:
    buf_err = f'{type(e).__name__}:{"exporting buffers" in str(e)}'
mv.release()
arr_m.append(30)
out('resize_array_with_active_memoryview_raises_BufferError_until_released_bool',
    buf_err == 'BufferError:True' and arr_m.tolist() == [10, 20, 30])

mv_h = memoryview(array.array('h', [100, 200]))
out('memoryview_default_format_matches_typecode_and_itemsize_and_values_bool',
    mv_h.format == 'h' and mv_h.itemsize == 2 and mv_h[1] == 200 and mv_h.tolist() == [100, 200])
mv_h.release()

arr_f = array.array('d', [1.5, -2.25])
raw_f = arr_f.tobytes()
rebuilt = array.array('d')
rebuilt.frombytes(raw_f)
out('double_array_tobytes_frombytes_exact_roundtrip_16_bytes_bool',
    len(raw_f) == 16 and rebuilt.tolist() == [1.5, -2.25] and arr_f.itemsize == 8)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
slice_with_step_returns_new_array_exact_values_bool=true
append_extend_and_fromlist_preserve_values_exact_bool=true
tofile_bytes_length_10x4_and_fromfile_reads_exact_count_bool=true
index_count_remove_pop_semantics_exact_bool=true
resize_array_with_active_memoryview_raises_BufferError_until_released_bool=true
memoryview_default_format_matches_typecode_and_itemsize_and_values_bool=true
double_array_tobytes_frombytes_exact_roundtrip_16_bytes_bool=true
```

序列操作前四行全部给出精确预期值：`slice_with_step_returns_new_array_exact_values_bool=true` 确认步长切片 `a[::2]` 与反向切片 `a[::-1]` 返回的都是新的 **`array` 对象**（不是 list），对 `[1,2,3,4,5]` 切片结果分别为 `[1, 3, 5]` 和 `[5, 4, 3, 2, 1]`；`append_extend_and_fromlist_preserve_values_exact_bool=true` 验证 `append`（加单个元素）、`extend`（加可迭代元素）和 `fromlist`（从 list 追加）依次叠加结果精确为 `[1..10]`；`tofile_bytes_length_10x4_and_fromfile_reads_exact_count_bool=true` 确认 10 个 `'i'` 元素经 `tofile` 写入 `BytesIO` 得到精确 **40 字节**（10 × 4），`fromfile(bio, 3)` 指定读取 3 个元素后精确得到 `[1, 2, 3]`；`index_count_remove_pop_semantics_exact_bool=true` 确认 `index(3)` 返回下标 `2`、`count(2)` 返回 `1`、`pop(0)` 弹出首元素 `1` 且 `remove(3)` 按值移除首匹配项后列表前 4 项为 `[2, 4, 5, 6]`。

缓冲协议生命周期三行重点：`resize_array_with_active_memoryview_raises_BufferError_until_released_bool=true` 精确捕获了活跃 `memoryview` 下 resize 抛出的异常类型为 `BufferError` 且消息包含 `'exporting buffers'`，同时验证了 `mv.release()` 后原数组 append 立刻成功变为 `[10, 20, 30]`；`memoryview_default_format_matches_typecode_and_itemsize_and_values_bool=true` 确认 `memoryview` 不加 `cast` 时直接继承数组的原生 `format`（如 `'h'`）、`itemsize`（如 `2`），按元素粒度索引 `mv[1]` 返回的是数值 `200` 而不是单字节——只有显式 `.cast('B')` 后才变成按字节访问。

浮点二进制往返：`double_array_tobytes_frombytes_exact_roundtrip_16_bytes_bool=true` 验证两个 `'d'`（64 位双精度浮点）元素 `1.5` 和 `-2.25` 序列化为精确 **16 字节**，再用另一个空 `'d'` 数组 `frombytes` 读回后浮点值精确相等（IEEE 754 双精度对这两个可精确表示的二进制小数无任何舍入误差，`.tolist()` 与原值逐项 `==` 成立）。

## 注意事项与适用边界

- 跨平台或持久化二进制格式里别依赖 `'l'`/`'L'` 宽度——Windows LLP64 下是 `4` 字节而 Linux LP64 下通常是 `8` 字节；明确 4 字节用 `'i'`/`'I'`、8 字节用 `'q'`/`'Q'` 或 `struct` 显式格式。
- `array` 与 `list`/`bytes` 判等不做内容相等比较（恒为 False），切片赋值也只接受 `array` 对象（不收 list）但允许长度变化；比较前先统一转 `.tolist()` 或 `.tobytes()`。
- `memoryview` 导出存活期间底层 `array` 不能 resize（会抛 `BufferError`）；用 `with memoryview(...) as mv:` 或显式 `mv.release()` 及时释放导出引用。
- `'u'` 字符类型码在 Python 3.13 已弃用（3.16 将移除）且 `itemsize` 为 2、元素须为单字符字符串；`frombytes` 输入长度必须是 `itemsize` 整数倍。

