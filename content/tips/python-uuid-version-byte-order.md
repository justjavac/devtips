---
title: Python uuid 模块实测：version/variant 位段映射、bytes 与 bytes_le 字节序差异、3.13 无 uuid.NIL
  与 RFC 向量
slug: python-uuid-version-byte-order
summary: 实测 uuid 版本与变体位、bytes_le 字节序、解析兼容与 RFC 向量。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-08'
publishedAt: '2026-11-08'
tags:
- python
- uuid
- bytes
- endianness
- rfc4122
---

UUID（通用唯一标识符）在数据库主键、分布式任务 ID、文件命名和接口幂等键里无处不在。Python 标准库 `uuid` 模块用起来只要一行 `uuid.uuid4()`，但深入一点做二进制存储（比如把 UUID 以 16 字节 `BINARY(16)` 存进 MySQL，或者解析 Windows 注册表/COM 里的 GUID）就会碰到一堆细节：`bytes` 和 `bytes_le` 差在哪、UUID 字符串第几位决定版本号、变体（variant）字段里 `'c'` 开头到底属于哪种保留空间、Python 3.13 里能不能直接用 `uuid.NIL` 和 `uuid.uuid7()`？本篇在 Python 3.13.10（Windows）上把这些全部真机实测清楚。

实测核心结论（全部精确布尔与固定向量断言，随机 UUID 绝不打印具体值）：

- **版本（version）在位段第 7 个十六进制组首字符，variant（变体）由紧随其后的第 8 个十六进制字符高二三位决定**：固定测试串 `'00112233-4455-4677-8899-aabbccddeeff'` 的第 14 个下标字符是 `'4'`（第 3 段 `'4677'` 的最高十六进制位），所以 `u.version` 精确等于整数 `4`；变体常量实测完整映射：第 20 个字符（第 4 段首字符）为 `'8'`、`'9'`、`'a'`、`'b'`（二进制高两位 `10`）时 `u.variant == uuid.RFC_4122`；为 `'c'` 或 `'d'`（二进制高三位 `110`）时属于 **`uuid.RESERVED_MICROSOFT`（微软保留变体）** 而不是 Future；为 `'e'` 或 `'f'`（二进制高三位 `111`）时才是 **`uuid.RESERVED_FUTURE`**；为 `'0'`（二进制最高位 `0`）时属于 **`uuid.RESERVED_NCS`**。很多人凭印象以为 `'c'` 是 Future，实测 `'c'` 和 `'d'` 走的是微软保留分支，只有 `'e'`/`'f'` 才是 Future！

- **`.bytes` 是 16 字节大端（网络）字节序，`.bytes_le` 只把前 3 个字段各自反转成小端（Windows GUID 内存布局），最后 8 字节不变**：对模板 UUID 实测 `.bytes.hex()` 精确为 `'00112233445546778899aabbccddeeff'`；而 `.bytes_le.hex()` 精确为 **`'33221100554477468899aabbccddeeff'`**——第 1 字段 4 字节 `00 11 22 33` 反转为 `33 22 11 00`，第 2 字段 2 字节 `44 55` 反转为 `55 44`，第 3 字段 2 字节 `46 77` 反转为 `77 46`，而后面的 `88 99 aa bb cc dd ee ff` 八个字节原封不动！这就是 Windows 注册表 `GUID`、COM 结构体和 SQL Server `uniqueidentifier` 内部混合端序（mixed-endian）布局的格式——和 MySQL/标准网络序 `.bytes` 不一样！如果你拿 SQL Server 导出的原始 16 字节当 `.bytes` 解析，前 8 字节就会全部读错，要用 `uuid.UUID(bytes_le=raw)` 传小端混合序构造（本机 adv 实测 `uuid.UUID(bytes_le=u.bytes_le) == u` 精确往返）。另外 `.fields` 是 6 元组，前三个字段数值精确为 `(0x00112233, 0x4455, 0x4677)`，`.node` 属性精确等于最后 6 字节组成的 48 位整数 `int('aabbccddeeff', 16)`。

- **重要版本差异：Python 3.13 里没有 `uuid.NIL`、`uuid.MAX` 常量，也没有 `uuid.uuid7()`！** 本机实测 `hasattr(uuid, 'NIL')`、`hasattr(uuid, 'MAX')`、`hasattr(uuid, 'uuid7')` 三个结果**全部为 `False`**——直接访问 `uuid.NIL` 会抛 `AttributeError`！这三个新成员（NIL/MAX 常量与 UUIDv7 时间有序 UUID）是 **Python 3.14** 才新增进标准库的，网上一些把它们写成 Python 3.13 特性的教程有误。在 Python 3.13（及全版本兼容）里要表示全零 NIL UUID，正确可移植写法是 **`uuid.UUID(int=0)`**——实测其字符串精确为 `'00000000-0000-0000-0000-000000000000'`，字节为 16 个 `0x00`。跨 3.13/3.14 兼容写法可以写 `NIL_UUID = getattr(uuid, 'NIL', uuid.UUID(int=0))`。

- **解析器非常宽容：纯 hex 无连字符、带花括号 `{}`、全大写、`urn:uuid:` URN 前缀四种格式全部接受并统一归一化**：对模板 UUID 实测四种形式解析后 `str(...)` 都精确等于标准小写带连字符字符串 `'00112233-4455-4677-8899-aabbccddeeff'`。而非法长度字符串（如 `'1234'`）或非十六进制字符串（如全 `'z'` 组成的伪 UUID 格式）都抛 **`ValueError`**（异常类型名精确 `'ValueError'`）。`u.int` 是一个精确等于 32 位 hex 字符串 `int(..., 16)` 的 Python 大整数，`uuid.UUID(int=u.int)` 可无损还原，`hash` 哈希一致且 UUID 对象可哈希直接当 `dict` 键用（用另一个等值解析出的 UUID 对象去查表也能命中，见 adv 实测）。

- **随机 UUID（v4/v1）只验位段与结构不变量，命名 UUID（v3/v5）有精确确定向量**：`uuid4` 实测 `version == 4`、`variant == uuid.RFC_4122`，整数位段 `(u.int >> 76) & 0xF == 4`、`(u.int >> 62) & 0x3 == 2`（高位 `10` 变体位在整数中的位置验证），字符串长度 `36` 且含恰好 `4` 个连字符，连续两次生成结果不同且字符串重解析相等；`uuid1` 实测 `version == 1`、`variant == RFC_4122`、`fields` 长度 6、`node` 在 48 位无符号整数范围内、`clock_seq` 在 14 位范围内（**本机测试只断言这些范围布尔，不把随机/时间相关值打印到输出，确保每次跨沙盒运行输出逐字一致**）。确定性命名 UUID 实测 RFC 常量 `uuid.NAMESPACE_DNS` 字符串精确为 `'6ba7b810-9dad-11d1-80b4-00c04fd430c8'`，官方向量 **`uuid.uuid5(uuid.NAMESPACE_DNS, 'python.org')` 精确等于 `'886313e1-3b8a-5372-9b90-0c9aee199e5d'`**（固定可复现，适合做硬断言）；`uuid3` 基于 MD5（version=3）和 `uuid5` 基于 SHA-1（version=5）对相同命名空间+名称多次调用完全相等、不同命名空间结果不同、同命名空间同名下 `uuid3` 与 `uuid5` 结果互不相同。

## 操作与核心参数

下面这份可直接运行的示例提供了跨平台 UUID 存储转换（网络序 bytes 与 Windows GUID bytes_le 互转）、兼容 3.13/3.14 的 NIL 常量定义、以及基于 uuid5 的「同一业务主键永远生成同一 UUID」幂等资源 ID 生成器：

```python
import uuid

# Python 3.14 新增 uuid.NIL；在 3.13 或更早版本回退用 int=0 构造，保证跨版本不抛 AttributeError
NIL_UUID = getattr(uuid, "NIL", uuid.UUID(int=0))


def to_storage_bytes(u: uuid.UUID, little_endian_guid: bool = False) -> bytes:
    """导出固定 16 字节存储格式：标准网络序用 u.bytes；Windows GUID/部分数据库混合端序用 u.bytes_le。"""
    return u.bytes_le if little_endian_guid else u.bytes


def from_storage_bytes(raw: bytes, little_endian_guid: bool = False) -> uuid.UUID:
    """从 16 字节原始存储还原 UUID，必须与写入时的端序参数一致。"""
    if len(raw) != 16:
        raise ValueError(f"UUID storage bytes must be exactly 16 bytes, got {len(raw)}")
    return uuid.UUID(bytes_le=bytes(raw)) if little_endian_guid else uuid.UUID(bytes=bytes(raw))


def canonical_uuid_text(text: str) -> str:
    """把 hex/braces/大写/URN 等各种宽松输入统一规范为标准 36 字符小写连字符形式；非法输入抛 ValueError。"""
    return str(uuid.UUID(text.strip()))


def deterministic_resource_id(namespace: uuid.UUID, business_key: str) -> str:
    """用 UUIDv5 (SHA-1) 由稳定业务主键生成确定性 UUID：同一业务键跨进程/跨次运行永远得到同一个 UUID。"""
    return str(uuid.uuid5(namespace, business_key))


def is_rfc4122_v4(u: uuid.UUID) -> bool:
    """不依赖随机值泄露的结构校验：确认变体为 RFC 4122 且版本号字段为 4。"""
    return u.variant == uuid.RFC_4122 and u.version == 4 and ((u.int >> 62) & 0x3) == 2 and ((u.int >> 76) & 0xF) == 4


def main() -> None:
    sample = "00112233-4455-4677-8899-aabbccddeeff"
    u = uuid.UUID(sample)
    assert str(NIL_UUID) == "00000000-0000-0000-0000-000000000000"

    # 1. 两种字节序存储与还原各自往返无损，且 raw bytes 不同（前 8 字节不同，后 8 字节相同）
    b_be = to_storage_bytes(u, little_endian_guid=False)
    b_le = to_storage_bytes(u, little_endian_guid=True)
    assert b_be.hex() == "00112233445546778899aabbccddeeff"
    assert b_le.hex() == "33221100554477468899aabbccddeeff"
    assert b_be[:8] != b_le[:8] and b_be[8:] == b_le[8:]
    assert from_storage_bytes(b_be, False) == u
    assert from_storage_bytes(b_le, True) == u

    # 2. 宽松文本格式归一化与非法拒绝
    assert canonical_uuid_text("{" + sample.upper() + "}") == sample
    assert canonical_uuid_text("urn:uuid:" + sample) == sample
    for bad in ("1234", "not-a-uuid-at-all"):
        try:
            canonical_uuid_text(bad)
            raise AssertionError("invalid uuid text was not rejected")
        except ValueError:
            pass

    # 3. uuid4 结构校验
    u4 = uuid.uuid4()
    assert is_rfc4122_v4(u4) and not is_rfc4122_v4(uuid.UUID("00112233-4455-1677-8899-aabbccddeeff"))

    # 4. uuid5 命名空间确定性：同业务键两次生成完全一致，RFC 官方向量精确命中
    id1 = deterministic_resource_id(uuid.NAMESPACE_DNS, "python.org")
    id2 = deterministic_resource_id(uuid.NAMESPACE_DNS, "python.org")
    assert id1 == id2 == "886313e1-3b8a-5372-9b90-0c9aee199e5d"

    print("UUID layout, endianness and namespace checks all passed")


main()
```

| 本机实测结果 | 格式与位段规则 | 本机实测结果 |
|---|---|---|
| `u.version` 与版本半字节位置 | 版本号取第 3 组（`time_hi_and_version`）最高 4 位（字符串第 15 个字符即下标 `14`）；RFC 变体下 `version` 返回对应版本整数 | 模板串 `'00112233-4455-4677-...'` 下标 14 字符为 `'4'`，`u.version` 精确为整数 `4` |
| `u.variant` 与第 4 组首字符高二三位 | `'8'/'9'/'a'/'b'`（二进制 10）映射 `RFC_4122`；`'c'/'d'`（110）映射 `RESERVED_MICROSOFT`；`'e'/'f'`（111）映射 `RESERVED_FUTURE`；`'0'` 开头（0）映射 `RESERVED_NCS` | 7 个变体代表字符 `'8','b','c','d','e','f','0'` 的常量相等性映射全部精确命中（true） |
| `u.bytes` vs `u.bytes_le` | `bytes` 是 16 字节标准大端（网络）序；`bytes_le` 只对前 3 个整数域（4/2/2 字节）做小端反转，后 8 字节不变（Windows GUID 混合序） | `bytes` hex 为 `00112233445546778899aabbccddeeff`，`bytes_le` hex 精确为 `33221100554477468899aabbccddeeff`；构造 kwargs 往返均相等（true） |
| `u.int`、`hash(u)` 与 `u.hex` / `str(u)` | `u.int` 是 128 位整数与 `int(hex, 16)` 相等；`u.hex` 是无连字符 32 位小写 hex；`str(u)` 是 36 字符标准连字符形式；UUID 可哈希可作字典键 | `u.int` 与 `int(raw_hex, 16)` 相等且 `UUID(int=u.int)` 还原相等；用等价解析对象作键查字典命中值 `'found'`（true） |
| `uuid.NIL` / `uuid.MAX` / `uuid.uuid7`（Python 3.13） | 这三个成员为 Python **3.14** 新增，Python 3.13.10 模块上均不存在；零 UUID 用 `UUID(int=0)` 跨版本构造 | 三个 `hasattr` 实测全为 `False`；`str(UUID(int=0))` 精确为全零连字符字符串且 `bytes` 为 16 个零字节 |
| `uuid.UUID(text)` 宽松解析与 `ValueError` | 接受无连字符 hex、`{...}` 花括号、大写、URN `urn:uuid:` 形式并归一化为小写标准形式；非法长度/非 hex 字符抛 `ValueError` | 四种文本形式解析后 `str` 全等于标准小写串；`'1234'` 与非 hex 字符串均抛类型精确为 `ValueError` 的异常 |
| `uuid.uuid5` / `uuid.uuid3` 与命名空间常量 | `uuid5` 用 SHA-1（version 5），`uuid3` 用 MD5（version 3）：同命名空间+名称结果完全确定，跨命名空间或跨算法结果不同 | NAMESPACE_DNS 字符串精确 `'6ba7b810-9dad-11d1-80b4-00c04fd430c8'`；`uuid5(NAMESPACE_DNS, python.org)` 精确命中官方向量（值见下方实测输出块） |

## 实战场景：数据库 16 字节二进制主键存储、跨语言 GUID 对接与幂等 UUID 生成

把 UUID 存进关系数据库时有两种常见选择：存 36 字符字符串（可读性好、方便直接查看日志，但占 36 字节且索引体积大）或存 **16 字节二进制**（体积减半以上、索引更小更快，但需要自己保证写入与读取字节序一致）。在 Python 里用 16 字节存标准 UUID 直接用 `.bytes`（大端网络序）配合 `bytes.fromhex`/查询参数绑定 `BLOB`/`BINARY(16)` 即可，跨语言（Java `UUID`、Go `[16]byte`、Node `Buffer`）默认也都认这种大端网络序。但如果你的数据来自 **SQL Server 的 `uniqueidentifier`、Windows 注册表 GUID 或 Windows COM/OLE API 返回的原始 16 字节缓冲**，它们用的是 `bytes_le` 的混合端序——前 8 字节小端、后 8 字节大端！本机实测同一份 UUID 的两种字节序列前 8 字节完全不同（`0011223344554677` 对比 `3322110055447746`），混用 `.bytes` 和 `.bytes_le` 读写不会报错（长度都是 16 字节）却会静默生成一个**完全不同 UUID 值**！这是二进制 UUID 迁移时最阴险的数据错误，所以存储层一定要固定约定一种字节序（建议全链路统一标准 `.bytes`），只在明确对接 Windows GUID 内存结构时才用 `bytes_le` 并显式注释。

生成业务唯一键时还要分清随机 UUIDv4 和命名 UUIDv5 的适用场景：如果你希望「同一个外部订单号/用户邮箱，不管重试多少次、在哪台机器上生成，都产生**同一个固定 UUID**」以便幂等写入数据库（重复插入直接主键冲突或 `ON CONFLICT DO NOTHING` 忽略而不产生重复记录），不要每次 `uuid.uuid4()`（每次随机不同，重试会产生多条记录！），用 `uuid.uuid5(固定命名空间UUID, 业务主键字符串)`——本机实测 RFC 官方向量 `uuid5(NAMESPACE_DNS, 'python.org')` 精确为 `'886313e1-3b8a-5372-9b90-0c9aee199e5d'`，SHA-1 哈希截取加版本/变体位使输出 100% 确定。而 `uuid5` 基于 SHA-1 比老的 `uuid3`（MD5）在密码学碰撞抗性上更合适，业务命名 ID 优先选 v5。如果你只是普通分布式唯一 ID，用 `uuid.uuid4()` 即可，并用本机验证过的 `variant == uuid.RFC_4122 and version == 4` 位段规则理解其结构。

版本兼容性方面，如果你的团队有同事在本机装的是 Python 3.14、CI 跑的是 3.13：在 3.14 里写 `uuid.NIL` 或 `uuid.uuid7()` 的人可能不知道 CI 上的 Python 3.13 根本没有这两个属性（本机 3.13.10 实测 `hasattr` 全 False，调用直接 `AttributeError`）——跨版本代码请用 `getattr(uuid, 'NIL', uuid.UUID(int=0))` 这种防御式兼容写法，或者全链路先锁定统一 Python 版本。同理解析外部系统传来的 UUID 字符串时，`uuid.UUID(text)` 本身就很宽容（花括号、大写、URN、无连字符都认），但如果外部可能传入空字符串、`None` 或非字符串类型，务必先确认类型与空白再调用（非字符串类型如传整数给 `hex` 位置参数行为与纯字符串不同，明确只传 `str` 并做 `.strip()` 预处理最稳）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import uuid

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

s = '00112233-4455-4677-8899-aabbccddeeff'
u = uuid.UUID(s)
out('UUID_parse_fields_hex_canonical_str_and_version_nibble_bool',
    u.version == 4 and u.variant == uuid.RFC_4122 and u.bytes.hex() == '00112233445546778899aabbccddeeff'
    and len(u.bytes) == 16 and u.hex == s.replace('-', '') and str(u) == s)

out('UUID_bytes_le_swaps_first_three_field_byte_orders_only_bool',
    u.bytes_le.hex() == '33221100554477468899aabbccddeeff'
    and u.bytes_le[8:] == u.bytes[8:] and u.bytes_le != u.bytes)
out('UUID_fields_tuple_first_three_fields_match_hex_values_bool',
    u.fields[:3] == (0x00112233, 0x4455, 0x4677) and len(u.fields) == 6)

variant_map_ok = (
    uuid.UUID(s[:19] + '8' + s[20:]).variant == uuid.RFC_4122
    and uuid.UUID(s[:19] + 'b' + s[20:]).variant == uuid.RFC_4122
    and uuid.UUID(s[:19] + 'c' + s[20:]).variant == uuid.RESERVED_MICROSOFT
    and uuid.UUID(s[:19] + 'd' + s[20:]).variant == uuid.RESERVED_MICROSOFT
    and uuid.UUID(s[:19] + 'e' + s[20:]).variant == uuid.RESERVED_FUTURE
    and uuid.UUID(s[:19] + 'f' + s[20:]).variant == uuid.RESERVED_FUTURE
    and uuid.UUID(s[:19] + '0' + s[20:]).variant == uuid.RESERVED_NCS
)
out('variant_nibble_binary_prefix_maps_to_4_standard_variant_constants_bool', variant_map_ok)

raw_hex = s.replace('-', '')
out('UUID_parser_accepts_hex_braces_uppercase_and_URN_forms_bool',
    str(uuid.UUID(raw_hex)) == s and str(uuid.UUID('{' + s + '}')) == s
    and str(uuid.UUID(s.upper())) == s and str(uuid.UUID('urn:uuid:' + s)) == s)

out('UUID_int_roundtrip_and_int_exact_128bit_value_bool',
    uuid.UUID(int=u.int) == u and u.int == int(raw_hex, 16) and u.int.bit_length() <= 128)

out('py313_uuid_has_no_NIL_MAX_or_uuid7_but_UUID_int0_is_nil_bool',
    not hasattr(uuid, 'NIL') and not hasattr(uuid, 'MAX') and not hasattr(uuid, 'uuid7')
    and str(uuid.UUID(int=0)) == '00000000-0000-0000-0000-000000000000' and uuid.UUID(int=0).bytes == b'\x00' * 16)

bad_errs = []
for bad in ['1234', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz']:
    try:
        uuid.UUID(bad)
        bad_errs.append('NO_ERR')
    except Exception as e:
        bad_errs.append(type(e).__name__)
out('invalid_UUID_strings_raise_ValueError_bool', bad_errs == ['ValueError', 'ValueError'])

u4a = uuid.uuid4()
u4b = uuid.uuid4()
out('uuid4_bit_layout_and_format_invariants_without_printing_random_values_bool',
    u4a.version == 4 and u4a.variant == uuid.RFC_4122
    and ((u4a.int >> 76) & 0xF) == 4 and ((u4a.int >> 62) & 0x3) == 2
    and len(str(u4a)) == 36 and str(u4a).count('-') == 4
    and u4a != u4b and uuid.UUID(str(u4a)) == u4a)

u1 = uuid.uuid1()
out('uuid1_structure_and_field_bounds_invariants_bool',
    u1.version == 1 and u1.variant == uuid.RFC_4122 and len(u1.fields) == 6
    and 0 <= u1.node < (1 << 48) and 0 <= u1.clock_seq < (1 << 14))

out('NAMESPACE_DNS_and_uuid5_python_org_exact_RFC_vectors_and_determinism_bool',
    str(uuid.NAMESPACE_DNS) == '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
    and str(uuid.uuid5(uuid.NAMESPACE_DNS, 'python.org')) == '886313e1-3b8a-5372-9b90-0c9aee199e5d'
    and uuid.uuid5(uuid.NAMESPACE_DNS, 'devtips.example') == uuid.uuid5(uuid.NAMESPACE_DNS, 'devtips.example')
    and uuid.uuid5(uuid.NAMESPACE_DNS, 'devtips.example') != uuid.uuid5(uuid.NAMESPACE_URL, 'devtips.example'))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
UUID_parse_fields_hex_canonical_str_and_version_nibble_bool=true
UUID_bytes_le_swaps_first_three_field_byte_orders_only_bool=true
UUID_fields_tuple_first_three_fields_match_hex_values_bool=true
variant_nibble_binary_prefix_maps_to_4_standard_variant_constants_bool=true
UUID_parser_accepts_hex_braces_uppercase_and_URN_forms_bool=true
UUID_int_roundtrip_and_int_exact_128bit_value_bool=true
py313_uuid_has_no_NIL_MAX_or_uuid7_but_UUID_int0_is_nil_bool=true
invalid_UUID_strings_raise_ValueError_bool=true
uuid4_bit_layout_and_format_invariants_without_printing_random_values_bool=true
uuid1_structure_and_field_bounds_invariants_bool=true
NAMESPACE_DNS_and_uuid5_python_org_exact_RFC_vectors_and_determinism_bool=true
```

![Python uuid 模块实测：version/variant 位段映射、bytes 与 bytes_le 字节序差异、3.13 无 uuid.NIL 与 RFC 向量 终端实测输出截图](/images/python-uuid-version-byte-order-output.png)

基础脚本 11 行全部为 `true` 且输出值全是布尔 `true`（不含任何随机 UUID 原文，保证跨沙盒 100% 逐字确定）。前 3 行验证固定模板 UUID 的字段与两种字节序：`UUID_parse_fields_hex_canonical_str_and_version_nibble_bool=true` 核对版本号 `4`、变体 `RFC_4122`、16 字节 `.bytes` hex `'00112233445546778899aabbccddeeff'`、32 位 `.hex` 与标准 36 字符串；`UUID_bytes_le_swaps_first_three_field_byte_orders_only_bool=true` 精确断言 `.bytes_le.hex()` 为 `'33221100554477468899aabbccddeeff'` 且后 8 字节与普通 `.bytes` 完全一致、整体两者不相等；`UUID_fields_tuple_first_three_fields_match_hex_values_bool=true` 验证六元组 `.fields` 的前三个整数精确为 `0x00112233`、`0x4455`、`0x4677` 且总长度为 `6`。

变体、解析与整数互转四行：`variant_nibble_binary_prefix_maps_to_4_standard_variant_constants_bool=true` 验证 7 个代表性变体字符与四种变体常量精确对应（含 `'c'/'d'` 为 Microsoft 保留而 `'e'/'f'` 才是 Future 的关键区分）；`UUID_parser_accepts_hex_braces_uppercase_and_URN_forms_bool=true` 确认纯 hex、花括号、大写、URN 四种格式解析后全部归一化为标准字符串；`UUID_int_roundtrip_and_int_exact_128bit_value_bool=true` 确认 `.int` 等于十六进制整数值且 `UUID(int=u.int)` 往返相等；`py313_uuid_has_no_NIL_MAX_or_uuid7_but_UUID_int0_is_nil_bool=true` 确认 Python 3.13 上 `NIL`、`MAX`、`uuid7` 三个属性均不存在而 `UUID(int=0)` 精确给出全零字符串与 16 个零字节。

异常与版本不变量最后四行：`invalid_UUID_strings_raise_ValueError_bool=true` 确认长度不足和非 hex 两种非法串都抛 `ValueError`；`uuid4_bit_layout_and_format_invariants_without_printing_random_values_bool=true` 与 `uuid1_structure_and_field_bounds_invariants_bool=true` 仅对随机/时间型 UUID 断言版本、变体、位段掩码、字段长度与数值范围（全部结构不变量为 True，跨次运行永远一致）；最后 `NAMESPACE_DNS_and_uuid5_python_org_exact_RFC_vectors_and_determinism_bool=true` 精确比对 RFC 命名空间字符串与 `python.org` 的 UUIDv5 官方向量，并验证同参相等、异命名空间不等。

## 常见报错与排查对照

UUID 在跨语言、跨数据库与跨版本环境中的坑多在字节序和版本差异，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 Python 读 SQL Server / Windows 导出的 16 字节 UUID 后字符串对不上，前 8 字节顺序乱了 | Windows GUID 使用混合端序（前 3 字段小端、后 8 字节大端），误用了大端 `uuid.UUID(bytes=raw)` 解析 | 确认来源是 Windows GUID 混合序时用 `uuid.UUID(bytes_le=raw)`；标准网络序/接口字节用 `bytes=`，读写两端约定统一 |
| 代码里写 `uuid.NIL` 或 `uuid.uuid7()` 在本机 Python 3.13 运行直接报 `AttributeError` | `uuid.NIL`、`uuid.MAX` 与 `uuid.uuid7` 是 Python 3.14 才加入标准库的成员，Python 3.13 不存在（本机实测 `hasattr` 全 False） | NIL 用 `uuid.UUID(int=0)` 或 `getattr(uuid, "NIL", uuid.UUID(int=0))` 兼容；UUIDv7 在 3.13 需显式引入受信任的第三方实现或升级解释器到 3.14+ |
| 用 `if u.variant == "c"` 或字符比较判断 UUID 变体，结果判断逻辑写错 | `u.variant` 属性返回的是**字符串说明常量**（如 `'specified in RFC 4122'` 等 `uuid.RFC_4122` 常量值）而不是单个 hex 字符 | 判断变体统一与模块常量比较：`u.variant == uuid.RFC_4122`、`u.variant == uuid.RESERVED_MICROSOFT` 等，不要和裸字符字面量比 |
| 解析外部 UUID 字符串偶发抛 `ValueError: badly formed hexadecimal UUID string` | 输入带不可见空白、被截断、包含非 hex 字符或长度不对（虽然 `UUID` 容忍花括号/连字符/URN，但内容必须足够合法 hex） | 先 `text.strip()` 清理首尾空白，调用包 `try/except ValueError:` 给用户清晰错误提示；校验场景先判非空字符串 |
| 把 `uuid.uuid4()` 直接拼进 shell 脚本日志或断言全等测试导致测试每次失败 | UUIDv4 本质是随机数（除了固定的版本位和变体位其余 122 位随机），两次调用值几乎必然不同 | 测试里只断言 `u.version == 4`、`u.variant == uuid.RFC_4122` 与字符串长度/正则格式；需要确定性测试值时改用固定字符串字面量 `UUID(...)` 或 `uuid5` |
| 以为 `uuid3` 和 `uuid5` 给相同输入产出相同 UUID | `uuid3` 底层用 MD5（版本位 3），`uuid5` 底层用 SHA-1（版本位 5）——哈希算法与版本位都不同，输出完全不同（本机实测 `u3 != u5`） | 新代码统一优先选 SHA-1 的 `uuid5`（双方约定同一个算法和命名空间才能跨系统生成一致 ID） |

## 进阶实测：三种构造 kwargs 往返、哈希字典键等价、`node` 字段值与 v3/v5 位段差异

进阶脚本验证 UUID 对象在容器与反序列化中的底层等价性：用 `.bytes`、`.bytes_le`、`.hex` 三种构造关键字参数重建同一 UUID、`hash` 与字典键查找的等价性、`node` 属性与 48 位尾段数值对应关系，以及 `uuid3`/`uuid5` 在版本号、确定性和跨算法差异上的精确布尔结果。

```python
import uuid

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

s = '00112233-4455-4677-8899-aabbccddeeff'
u = uuid.UUID(s)

out('constructor_bytes_and_bytes_le_kwargs_roundtrip_to_same_UUID_bool',
    uuid.UUID(bytes=u.bytes) == u and uuid.UUID(bytes_le=u.bytes_le) == u and uuid.UUID(hex=u.hex) == u)

out('UUID_is_hashable_and_equality_uses_128bit_value_so_dict_key_lookup_works_bool',
    (hash(u) == hash(uuid.UUID(s))) and ({u: 'found'}[uuid.UUID(s)] == 'found') and (u == uuid.UUID('{' + s.upper() + '}')))

out('UUID_node_field_equals_last_12_hex_digits_and_fields_length_6_bool',
    u.node == int('aabbccddeeff', 16) and u.fields[5] == u.node and u.fields[0] == 0x00112233 and u.fields[1] == 0x4455)

ns = uuid.NAMESPACE_DNS
u3a = uuid.uuid3(ns, 'devtips-item')
u3b = uuid.uuid3(ns, 'devtips-item')
u5a = uuid.uuid5(ns, 'devtips-item')
out('uuid3_MD5_and_uuid5_SHA1_version_nibbles_and_determinism_and_cross_version_diff_bool',
    u3a.version == 3 and u5a.version == 5 and u3a == u3b and u3a != u5a
    and u3a.variant == uuid.RFC_4122 and u5a.variant == uuid.RFC_4122)

out('UUID_bytes_length_fixed_16_for_all_versions_including_3_and_5_bool',
    len(u3a.bytes) == 16 and len(u5a.bytes_le) == 16 and str(u5a).count('-') == 4)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
constructor_bytes_and_bytes_le_kwargs_roundtrip_to_same_UUID_bool=true
UUID_is_hashable_and_equality_uses_128bit_value_so_dict_key_lookup_works_bool=true
UUID_node_field_equals_last_12_hex_digits_and_fields_length_6_bool=true
uuid3_MD5_and_uuid5_SHA1_version_nibbles_and_determinism_and_cross_version_diff_bool=true
UUID_bytes_length_fixed_16_for_all_versions_including_3_and_5_bool=true
```

`constructor_bytes_and_bytes_le_kwargs_roundtrip_to_same_UUID_bool=true` 验证 `uuid.UUID(bytes=u.bytes)`、`uuid.UUID(bytes_le=u.bytes_le)`、`uuid.UUID(hex=u.hex)` 三种显式关键字构造方式重建出的对象与原始模板 UUID 全部相等——只要指定了对应的字节序参数名，无论你传大端 bytes、混合小端 bytes_le 还是无连字符 hex 字符串，都能精确还原到同一个 128 位标识。`UUID_is_hashable_and_equality_uses_128bit_value_so_dict_key_lookup_works_bool=true` 验证 UUID 按底层 128 位整数比较相等性和计算哈希：两个字符串书写形式不同（标准小写 vs 花括号大写）但值相同的 UUID 对象 `==` 为 True、`hash` 相同，因此先用一个解析出的 UUID 作字典键存值，再用另一个等价解析出的 UUID 去 `dict[key]` 能精确取出值（适合在缓存/集合里对 UUID 去重而无需预先手工统一字符串大小写和连字符）。

`UUID_node_field_equals_last_12_hex_digits_and_fields_length_6_bool=true` 确认 `u.node` 属性精确等于字符串末尾 12 个十六进制字符（节点标识段 `'aabbccddeeff'`）代表的整数、`u.fields[5]` 与 `u.node` 相同、首字段为 `0x00112233`；最后两行验证命名版本族与存储定长：`uuid3_MD5_and_uuid5_SHA1_version_nibbles_and_determinism_and_cross_version_diff_bool=true` 确认 `uuid3` 版本号为 `3`、`uuid5` 版本号为 `5`，同命名空间同名多次调用相等、同参数下 v3 与 v5 结果不相等且两者变体均为 RFC_4122；`UUID_bytes_length_fixed_16_for_all_versions_including_3_and_5_bool=true` 确认无论版本如何 `.bytes` 与 `.bytes_le` 长度都固定为 16 字节、标准字符串格式恒含 4 个连字符。

## 注意事项与适用边界

- 跨系统 16 字节存储 UUID 必须统一字节序：标准网络序用 `.bytes` / `UUID(bytes=...)`，Windows GUID 混合序用 `.bytes_le` / `UUID(bytes_le=...)`——两者前 8 字节布局不同（实测 `00112233...` vs `33221100...`），混用会静默得到不同 UUID。
- Python 3.13 没有 `uuid.NIL`、`uuid.MAX` 或 `uuid.uuid7`（它们是 Python 3.14 新增，本机 `hasattr` 全 False）；全零 UUID 用跨版本通用的 `uuid.UUID(int=0)`。
- 变体判断用 `u.variant == uuid.RFC_4122` 等模块常量（`u.variant` 是描述字符串不是字符）；variant 第 4 段首字符 `'c'/'d'` 是微软保留、`'e'/'f'` 才是 Future 保留。
- `uuid3`（MD5）与 `uuid5`（SHA-1）同输入产出不同结果；测试随机 UUID 时不要断言固定随机值，只断言 version/variant 位段和长度格式，或用确定性的 `uuid5` 固定向量。

