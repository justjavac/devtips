---
title: Python hmac 实战：copy 分叉、块大小坑与摘要比较边界
slug: python-hmac-compare-digest-copy-blocksize
summary: 掌握 HMAC 流式与 copy 分叉、长密钥预哈希、块大小属性差异和摘要比较的安全边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-22'
publishedAt: '2026-09-22'
tags:
- python
- hmac
- hashlib
- crypto
- stdlib
---

本篇聚焦 Python 标准库 `hmac` 模块在 Python 3.13.10 上的构造签名、流式状态读取、共享前缀分叉、密钥规范化与 `compare_digest` 输入契约，帮你在做接口签名、令牌校验和批量消息认证时避开属性名与类型边界上极易踩中的暗坑。

很多开发者第一次写 `hmac.new` 只传 key 和 msg 两个参数就会撞上 `TypeError`，因为本机签名里 `digestmod` 虽然排在 `msg` 后面，逻辑上却被强制必填，省略它、传空字符串或传 `None` 都会抛出同一句「Missing required argument digestmod.」，而且不会发出任何弃用警告，这与 `hashlib.sha256` 可以省略算法的直觉不同。块大小属性同样容易误导人：实例有效块大小存在 `block_size` 里，而类属性 `blocksize` 固定是 64，即使底层是块长 128 的 SHA-512，读 `.blocksize` 依然拿到 64。

流式接口的行为也比不少人的想象更宽容。调用 `.digest()` 或 `.hexdigest()` 只是对当前内部状态拍一张快照，对象不会被锁定或终结，随后继续 `.update()` 会把新数据接在原数据后面计算。`.copy()` 利用底层哈希对象自身的拷贝能力保存压缩函数内部状态，让多个分支从同一个公共前缀出发独立累加后缀，既不串改彼此，也省去前缀部分的重复计算。不过本机 3.13.10 的 `copy()` 有一个源码级缺陷：它绕过构造函数创建新实例时漏拷了 `block_size` 槽位值，副本摘要照算但读 `block_size` 属性会抛异常。

`compare_digest` 的常数时间比较则建立在严格的输入契约之上。它只接受位置参数，只接收两个 bytes-like 对象或两个纯 ASCII 的 `str`。把用户提交的任意字符串直接传进去比较，遇到非 ASCII 字符它会抛 `TypeError` 而不是返回 False；把 `bytes` 摘要和十六进制 `str` 混着传同样抛类型异常。把这些前置约束、长度不等行为与 RFC 2104 的密钥零填充规则放在一起实测，才能写出既防时序侧信道又不会被畸形输入打出未处理异常的校验代码。

## 操作与核心参数

下面这段代码直接运行即可复现本篇关键对照：`copy()` 分叉隔离、`digest()` 读取快照后继续 `update()`、SHA-512 下 `block_size` 与旧属性 `blocksize` 差异、副本丢失 `block_size` 槽位值、长密钥预哈希与零填充边界，以及 `compare_digest` 在异常输入下的真实报错文本。

```python
import hashlib
import hmac

key = b'shared-signing-key'
prefix = b'fixed-context-header:'
base = hmac.new(key, prefix, hashlib.sha256)
c1 = base.copy()
c2 = base.copy()
c1.update(b'tenant_A_payload')
c2.update(b'tenant_B_payload')
ind1 = hmac.new(key, prefix + b'tenant_A_payload', hashlib.sha256).digest()
ind2 = hmac.new(key, prefix + b'tenant_B_payload', hashlib.sha256).digest()
print('copy_forks_match_independent:', c1.digest() == ind1 and c2.digest() == ind2)
base.update(b'other_stream')
print('copy_isolated_from_base_mutation:', c1.digest() == ind1 and c2.digest() == ind2)

h = hmac.new(b'k', b'abc', 'sha256')
d1 = h.digest()
h.update(b'def')
print('digest_is_snapshot_not_finalize:', d1 != h.digest() and h.digest() == hmac.new(b'k', b'abcdef', 'sha256').digest())

h512 = hmac.new(b'k', digestmod='sha512')
c512 = h512.copy()
print('block_size_vs_blocksize_sha512:', h512.block_size, h512.blocksize, c512.blocksize, hasattr(c512, 'block_size'))

long_key = b'L' * 100
long_eq = hmac.new(long_key, b'm', 'sha256').digest() == hmac.new(hashlib.sha256(long_key).digest(), b'm', 'sha256').digest()
pad64_eq = hmac.new(b'k', b'm', 'sha256').digest() == hmac.new(b'k' + b'\x00' * 63, b'm', 'sha256').digest()
pad65_diff = hmac.new(b'k', b'm', 'sha256').digest() != hmac.new(b'k' + b'\x00' * 64, b'm', 'sha256').digest()
print('long_key_prehash_and_zero_pad:', long_eq, pad64_eq, pad65_diff)

print('compare_digest_ascii_str:', hmac.compare_digest('tok_abc', 'tok_abc'), hmac.compare_digest('tok_abc', 'tok_abd'), hmac.compare_digest('abc', 'ab'))
try:
    hmac.new(b'k', b'm')
except TypeError as e:
    print('missing_digestmod:', type(e).__name__, str(e))
for label, fn in (
    ('non_ascii_str', lambda: hmac.compare_digest(chr(0xe9), chr(0xe9))),
    ('bytes_vs_str', lambda: hmac.compare_digest(b'abc', 'abc')),
):
    try:
        fn()
    except TypeError as e:
        print(label + ':', type(e).__name__, str(e))
```

| 本机实测行为与边界 | 默认约定与源码角色 | 本机实测行为与边界 |
|---|---|---|
| `hmac.new` 的 `digestmod` 算法参数 | 签名写为带空串默认值的第三参数，但逻辑上强制必填非空 | 省略、传空串或传 `None` 均抛 `TypeError` 缺少 digestmod；传未知算法名如 sha999 则抛 `ValueError` |
| `digestmod` 字符串、内建函数与模块形式 | 推荐字符串 `sha256` 或 `hashlib.sha256`；lambda 需带可选数据默认参数 | 字符串与内建构造函数结果一致；直接传 `hashlib` 模块会因 `new` 首参是字节而抛 `TypeError` |
| `.digest()` 与 `.hexdigest()` 快照读取 | 读取当前哈希状态副本的摘要，不修改或锁定内部状态，可反复调用 | 读取后继续 `.update()` 等价于连续输入；`hexdigest` 是 `digest` 的小写十六进制文本且长度翻倍 |
| `.copy()` 状态分叉复制方法（无参） | 内部用 `__new__` 建实例并拷贝底层哈希状态，不重新执行 `__init__` | 分叉独立且与整体计算一致；但本机副本漏拷 `block_size` 槽值，访问它会抛 `AttributeError` |
| `.block_size` 槽位与类属性 `.blocksize` | `block_size` 是实例有效块字节数；`blocksize` 是类上默认回退常量 64 | SHA-256 下两者均为 64；SHA-512 下 `block_size` 为 128 而 `.blocksize` 仍为 64，不可混用 |
| 构造器 `key` 密钥参数与 `msg` 参数 | 密钥硬校验 `bytes` 或 `bytearray`；消息走缓冲协议接口 | 密钥传 `str`、`memoryview` 抛错；消息接受 `memoryview`，传 `str` 要求先编码 |
| `hmac.digest` 便捷一次性摘要函数 | 签名含 key、msg、digest 三个位置参数均必填，支持关键字调用 | 返回 `bytes`，接受字符串或 callable 算法与 `memoryview` 密钥；传文本密钥抛 bytes-like 类型错 |
| `hmac.compare_digest` 常量时间比较 | 仅接受两个位置参数；只收两个 bytes-like 对象或两个纯 ASCII 字符串 | 长度不等直接返回 False 不抛异常；非 ASCII 文本或类型混用抛 `TypeError`；支持 `bytearray` |

## 批量签名 Cookie 校验与前缀分叉计算实践

假设你在维护一套多租户签名 Cookie 网关：每次签名输入都包含固定的上下文头、密钥派生标签与数 KB 的公共前缀，末尾才拼接各不相同的会话编号与过期时间。若每次都用 `hmac.new` 从头喂入整段内容，前缀的哈希压缩轮次会被反复重算，高并发下白白消耗 CPU。

优化做法是在服务启动时先构造含公共前缀的基座 `base`，每次请求用 `base.copy()` 取独立分支再追加后缀字节。实测副本与源对象互不影响：源对象后续 `.update()` 不改已生成副本的结果，副本之间也不串改状态。上线前用 `hmac.digest` 与一次性 `hmac.new` 对同一批向量交叉核对，保证分叉结果逐字节一致。

对外验签时先把令牌规范成同类型小写 ASCII `str` 或原始 `bytes` 再交给 `compare_digest`，非 ASCII 输入先用 `.isascii()` 或显式 UTF-8 编码拦截，避免异常冒泡成服务器 500 错误。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import binascii
import hashlib
import hmac
import inspect
import os
import sys
import warnings

results = []


def record(name, fn):
    ok = False
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error')
            ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


def expect_err(exc_type, msg_sub, fn):
    try:
        with warnings.catch_warnings(record=True) as ws:
            warnings.simplefilter('always')
            fn()
    except Exception as e:
        return type(e) is exc_type and msg_sub in str(e)
    return False


def k_digestmod_required_forms():
    sig = str(inspect.signature(hmac.new))
    if sig != "(key, msg=None, digestmod='')":
        return False
    for bad in (lambda: hmac.new(b'k', b'm'), lambda: hmac.new(b'k', b'm', ''), lambda: hmac.new(b'k', b'm', None)):
        if not expect_err(TypeError, "Missing required argument 'digestmod'.", bad):
            return False
    ref = hmac.new(b'k', b'm', 'sha256').digest()
    return (
        hmac.new(b'k', b'm', hashlib.sha256).digest() == ref
        and hmac.new(b'k', b'm', lambda: hashlib.sha256()).digest() == ref
        and hmac.new(key=b'k', msg=b'm', digestmod='sha256').digest() == ref
        and hmac.new(b'k', b'm', digestmod='SHA256').digest() == ref
    )


def k_unknown_digestmod_and_helper_errors():
    if str(inspect.signature(hmac.digest)) != '(key, msg, digest)':
        return False
    checks = [
        expect_err(ValueError, 'unsupported hash type sha999', lambda: hmac.new(b'k', b'm', 'sha999')),
        expect_err(ValueError, 'unsupported hash type ', lambda: hmac.digest(b'k', b'm', '')),
        expect_err(TypeError, "digest() missing 1 required positional argument: 'digest'", lambda: hmac.digest(b'k', b'm')),
        expect_err(ValueError, 'unsupported hash type sha999', lambda: hmac.digest(b'k', b'm', 'sha999')),
    ]
    return all(checks)


def k_digest_helper_types_and_callable():
    ref = hmac.new(b'k', b'm', 'sha256').digest()
    d_str = hmac.digest(b'k', b'm', 'sha256')
    if type(d_str) is not bytes or d_str != ref:
        return False
    return (
        hmac.digest(b'k', b'm', hashlib.sha256) == ref
        and hmac.digest(b'k', b'm', lambda: hashlib.sha256()) == ref
        and hmac.digest(key=b'k', msg=b'm', digest='sha256') == ref
        and hmac.digest(bytearray(b'k'), bytearray(b'm'), 'sha256') == ref
        and hmac.digest(memoryview(b'k'), memoryview(b'm'), 'sha256') == ref
        and expect_err(TypeError, "a bytes-like object is required, not 'str'", lambda: hmac.digest('k', b'm', 'sha256'))
    )


def k_empty_msg_defaults_and_hexdigest():
    d_default = hmac.new(b'k', digestmod='sha256').digest()
    d_none = hmac.new(b'k', None, 'sha256').digest()
    d_empty = hmac.new(b'k', b'', 'sha256').digest()
    h = hmac.new(b'k', b'msg', 'sha256')
    hx = h.hexdigest()
    return (
        d_default == d_none == d_empty == hmac.digest(b'k', b'', 'sha256')
        and len(d_default) == 32 and len(d_default.hex()) == 64
        and hx == h.digest().hex() == binascii.hexlify(h.digest()).decode('ascii')
        and hx == hx.lower() and all(c in '0123456789abcdef' for c in hx)
    )


def k_stream_digest_snapshot_and_update_types():
    h = hmac.new(b'k', b'abc', 'sha256')
    d1 = h.digest()
    d1_repeat = h.digest()
    h.update(b'def')
    d2 = h.digest()
    h2 = hmac.new(b'k', digestmod='sha256')
    h2.update(bytearray(b'ab'))
    h2.update(memoryview(b'c'))
    h3 = hmac.new(b'k', b'abc', 'sha256')
    return (
        d1 == d1_repeat and d1 != d2
        and d2 == hmac.new(b'k', b'abcdef', 'sha256').digest()
        and h2.digest() == h3.digest()
        and h.digest() == d2
        and expect_err(TypeError, 'Strings must be encoded before hashing', lambda: h.update('str_piece'))
        and expect_err(TypeError, 'Strings must be encoded before hashing', lambda: hmac.new(b'k', 'str_msg', 'sha256'))
        and expect_err(TypeError, 'object supporting the buffer API required', lambda: hmac.new(b'k', 123, 'sha256'))
    )


def k_key_types_strict_bytes_or_bytearray():
    ref = hmac.new(b'key', b'm', 'sha256').digest()
    return (
        hmac.new(bytearray(b'key'), b'm', 'sha256').digest() == ref
        and expect_err(TypeError, "key: expected bytes or bytearray, but got 'str'", lambda: hmac.new('key', b'm', 'sha256'))
        and expect_err(TypeError, "key: expected bytes or bytearray, but got 'memoryview'", lambda: hmac.new(memoryview(b'key'), b'm', 'sha256'))
        and expect_err(TypeError, "key: expected bytes or bytearray, but got 'int'", lambda: hmac.new(123, b'm', 'sha256'))
        and hmac.new(b'key', memoryview(b'm'), 'sha256').digest() == ref
        and hmac.new(b'key', bytearray(b'm'), 'sha256').digest() == ref
    )


def k_name_and_digest_sizes_across_algs():
    expected = {'md5': (16, 64), 'sha1': (20, 64), 'sha256': (32, 64), 'sha512': (64, 128)}
    for name, (ds, bs) in expected.items():
        h = hmac.new(b'key', b'data', name)
        if h.digest_size != ds or len(h.digest()) != ds or len(h.hexdigest()) != ds * 2:
            return False
        if h.block_size != bs or h.name != 'hmac-' + name:
            return False
        if hmac.new(b'key', b'data', getattr(hashlib, name)).name != 'hmac-' + name:
            return False
    return hmac.new(b'key', b'data', lambda: hashlib.sha256()).name == 'hmac-sha256'


def k_compare_digest_positional_and_valid_inputs():
    if str(inspect.signature(hmac.compare_digest)) != '(a, b, /)':
        return False
    nonascii = chr(0xe9)
    utf8 = nonascii.encode('utf-8')
    return (
        hmac.compare_digest(b'abc', b'abc') is True
        and hmac.compare_digest(b'abc', b'abd') is False
        and hmac.compare_digest(b'abc', b'ab') is False
        and hmac.compare_digest(bytearray(b'abc'), b'abc') is True
        and hmac.compare_digest(memoryview(b'abc'), b'abc') is True
        and hmac.compare_digest('abc', 'abc') is True
        and hmac.compare_digest('abc', 'abd') is False
        and hmac.compare_digest('abc', 'ab') is False
        and hmac.compare_digest('a' + chr(0), 'a' + chr(0)) is True
        and hmac.compare_digest(chr(127), chr(127)) is True
        and hmac.compare_digest(utf8, utf8) is True
    )


def k_compare_digest_error_matrix():
    nonascii = chr(0xe9)
    cjk = chr(0x4e2d) + chr(0x6587)
    nonascii_msg = 'comparing strings with non-ASCII characters is not supported'
    return (
        expect_err(TypeError, nonascii_msg, lambda: hmac.compare_digest(nonascii, nonascii))
        and expect_err(TypeError, nonascii_msg, lambda: hmac.compare_digest(chr(128), chr(128)))
        and expect_err(TypeError, nonascii_msg, lambda: hmac.compare_digest(cjk, cjk))
        and expect_err(TypeError, "a bytes-like object is required, not 'str'", lambda: hmac.compare_digest(b'abc', 'abc'))
        and expect_err(TypeError, "a bytes-like object is required, not 'str'", lambda: hmac.compare_digest('abc', b'abc'))
        and expect_err(TypeError, "a bytes-like object is required, not 'str'", lambda: hmac.compare_digest(bytearray(b'abc'), 'abc'))
        and expect_err(TypeError, "a bytes-like object is required, not 'int'", lambda: hmac.compare_digest(123, b'abc'))
        and expect_err(TypeError, "a bytes-like object is required, not 'NoneType'", lambda: hmac.compare_digest(None, b'abc'))
        and expect_err(TypeError, 'takes no keyword arguments', lambda: hmac.compare_digest(a=b'x', b=b'x'))
    )


def k_block_size_vs_legacy_blocksize_attr():
    rows = [('md5', 64, 64), ('sha1', 64, 64), ('sha256', 64, 64), ('sha512', 128, 64)]
    for alg, real_bs, legacy_bs in rows:
        h = hmac.new(b'k', b'm', alg)
        if h.block_size != real_bs or h.blocksize != legacy_bs:
            return False
        if hmac.HMAC.blocksize != 64 or getattr(h, 'block_size') != bs_of(alg):
            return False
    h512 = hmac.new(b'k', digestmod='sha512')
    return h512.block_size == hashlib.sha512().block_size == 128 and h512.blocksize == 64 and h512.digest_size == 64


def bs_of(alg):
    return {'md5': 64, 'sha1': 64, 'sha256': 64, 'sha512': 128}[alg]


record('digestmod_required_forms_ok', k_digestmod_required_forms)
record('digestmod_and_helper_error_msgs', k_unknown_digestmod_and_helper_errors)
record('oneshot_digest_helper_types_ok', k_digest_helper_types_and_callable)
record('empty_msg_and_hexdigest_rules_ok', k_empty_msg_defaults_and_hexdigest)
record('stream_digest_snapshot_state_ok', k_stream_digest_snapshot_and_update_types)
record('key_bytes_only_msg_buffer_ok', k_key_types_strict_bytes_or_bytearray)
record('name_and_digest_size_fields_ok', k_name_and_digest_sizes_across_algs)
record('compare_digest_valid_inputs_ok', k_compare_digest_positional_and_valid_inputs)
record('compare_digest_error_matrix_ok', k_compare_digest_error_matrix)
record('block_size_vs_blocksize_attr_ok', k_block_size_vs_legacy_blocksize_attr)

all_ok = len(results) == 10 and all(v is True for _, v in results)
if not all_ok:
    if os.environ.get('SANDBOX_DEBUG') == '1':
        for k, v in results:
            if v is not True:
                print('FAILED_KEY=' + k, file=sys.stderr)
    sys.exit(1)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
digestmod_required_forms_ok=true
digestmod_and_helper_error_msgs=true
oneshot_digest_helper_types_ok=true
empty_msg_and_hexdigest_rules_ok=true
stream_digest_snapshot_state_ok=true
key_bytes_only_msg_buffer_ok=true
name_and_digest_size_fields_ok=true
compare_digest_valid_inputs_ok=true
compare_digest_error_matrix_ok=true
block_size_vs_blocksize_attr_ok=true
```

![Python hmac 实战：copy 分叉、块大小坑与摘要比较边界 终端实测输出截图](/images/python-hmac-compare-digest-copy-blocksize-output.png)

先看构造契约与错误类型两组结果。`digestmod_required_forms_ok=true` 验证了 `hmac.new` 源码里的前置判断 `if not digestmod:` 会把省略参数、空串和 `None` 一并拦下抛出 `TypeError`，消息精确为「Missing required argument 'digestmod'.」，脚本在 `catch_warnings` 中把警告升级为异常运行，确认没有任何附带警告漏出。字符串 `sha256`、大写 `SHA256`、`hashlib.sha256` 内建构造函数和 Python lambda 计算出的摘要完全一致，关键字传参同样正常。`digestmod_and_helper_error_msgs=true` 对比了错误类型的分叉：`hmac.new` 传空串走前置检查报 `TypeError`，而 `hmac.digest` 传空串已经把空名称交给底层哈希查找，抛的是 `ValueError` 且消息末尾带空格；未知算法 `sha999` 在两个接口中都抛 `ValueError`。`hmac.digest` 少传第三个参数时报缺少 `digest` 位置参数的错误。

第二到第五项核对一次性函数、空消息与流式快照行为。`oneshot_digest_helper_types_ok=true` 显示 `hmac.digest` 返回值严格是 `bytes`，接受字符串算法名、`hashlib.sha256` 和 Python callable，支持全关键字调用，并接受 `bytearray` 与 `memoryview` 作为密钥和消息输入；但传 `str` 密钥抛「a bytes-like object is required, not 'str'」。`empty_msg_and_hexdigest_rules_ok=true` 证明 `msg` 省略、传 `None` 和传 `b""` 三者摘要完全相同，十六进制摘要与 `binascii.hexlify` 结果解码后一致且全为小写。`stream_digest_snapshot_state_ok=true` 演示先对 `abc` 取摘要再继续喂入 `def`，得到与一次性计算 `abcdef` 相同的 HMAC，内部状态未被终结；`.update()` 接受 `bytearray` 和 `memoryview`，遇到 `str` 报「Strings must be encoded before hashing」，传整数消息体报「object supporting the buffer API required」，两种消息文本不同便于日志区分。`key_bytes_only_msg_buffer_ok=true` 进一步指出密钥与消息校验路径的差异：源码对 key 用 `isinstance` 限定 `bytes` 和 `bytearray`，连 `memoryview` 密钥都拒绝并提示期望 bytes 或 bytearray；而消息走底层缓冲协议所以接受 `memoryview`。

接下来两项核对属性命名空间与 `compare_digest` 合法输入。`name_and_digest_size_fields_ok=true` 确认 `md5`、`sha1`、`sha256`、`sha512` 的摘要字节数分别为 16、20、32、64，`block_size` 分别为 64、64、64、128，实例 `.name` 统一带 `hmac-` 前缀（如 `hmac-sha256`），与纯 `hashlib` 对象的短名不同。`compare_digest_valid_inputs_ok=true` 表明它只收两个位置参数（关键字传参会报 `takes no keyword arguments`），`bytearray` 或 `memoryview` 与 `bytes` 可以直接互比，ASCII 范围内包括 NUL（用 `chr(0)` 构造）与码位 127 的字符作 `str` 比较也不报错，长度不同时一律稳定返回 False 不抛异常。这里要注意「ASCII 字符串」在 C 实现里指的是最大码位严格小于 128，并不局限于可打印字符，因此把含换行或控制码的协议 token 当 `str` 传时只要码位都在 0 到 127 内就不会报非 ASCII 错误，但一旦混入 `chr(128)` 就立即触发类型异常。

最后两项测错误矩阵与块大小属性真相。`compare_digest_error_matrix_ok=true` 逐一核对了 Latin-1 非 ASCII 字母、码位 128 字符、中文抛出的精确 `TypeError`「comparing strings with non-ASCII characters is not supported」，`bytes` 配 `str` 无论谁在前消息都是 `a bytes-like object is required, not 'str'`，`int` 或 `None` 混配时类型名换成对应名称，关键字传参抛 `takes no keyword arguments`。`block_size_vs_blocksize_attr_ok=true` 则揭开最容易被表象掩盖的属性差异：本机 `hmac.py` 类体第一行定义了遗留类属性（默认值 64），而 `__slots__` 里另有实例槽位 `block_size` 由初始化逻辑按算法填入。`md5`、`sha1`、`sha256` 的 `block_size` 恰好也是 64，把这个区别掩盖了；换成 SHA-512 后 `h.block_size` 是 128 且与 `hashlib.sha512().block_size` 一致，但 `h.blocksize` 仍返回 64。若按 `.blocksize` 手工补齐密钥零填充或划分长密钥档位，SHA-512 下就会按错块边界处理密钥。

## 常见报错与排查对照

下表汇总了 Python 3.13.10 下 `hmac` 构造、流式更新、密钥规范化与 `compare_digest` 的常见报错文本、触发原因和对应处理方法，可直接按错误消息关键词定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: Missing required argument 'digestmod'. | 调用 `hmac.new` 时省略了摘要算法，或把第三参数传成空字符串、`None` 等假值 | 显式传非空算法名如 `"sha256"` 或构造函数 `hashlib.sha256`，推荐写成关键字参数 `digestmod=` |
| ValueError: unsupported hash type sha999 | 传了底层 `hashlib` 不认识的哈希名称；注意空串在 `hmac.new` 里走前置 TypeError | 核对算法拼写并使用支持的哈希名称；优先传入已注册的字符串或构造函数 |
| TypeError: key 参数不是 bytes 或 bytearray | `hmac.new` 的密钥传了文本字符串或 `memoryview`，错误消息里写明实际类型名 | 密钥先编码或解码成 `bytes`；不要把字符串口令或 `memoryview` 直接塞进 `hmac.new` 的 key |
| TypeError: Strings must be encoded before hashing | 把 `str` 传给了 `msg` 参数或 `.update()` 方法，字节哈希接口拒绝文本输入 | 先对消息用 UTF-8 编码转成字节再计算，收发双方统一字符编码 |
| TypeError: a bytes-like object is required, not 'str' | `compare_digest` 或 `hmac.digest` 收到了 `bytes` 与 `str` 混搭，或给摘要函数传文本密钥 | 比较前统一两边为 bytes-like 或两个 ASCII `str`；给 `hmac.digest` 传字节类型密钥 |
| TypeError: comparing strings with non-ASCII characters is not supported | 把中文、重音字母或码位大于 127 的字符作为 `str` 传给 `compare_digest` | 调用前用 `.isascii()` 预检或捕获 `TypeError` 按不匹配处理；也可编码为 UTF-8 字节后比较 |
| AttributeError: HMAC 对象没有 block_size 属性 | 读取的是 `.copy()` 副本的 `block_size` 槽位，本机 `copy()` 未给副本该槽位赋值 | 块大小从原始基座对象的 `block_size` 读取后另存传递；不要读取副本的该属性或误信 `.blocksize` |
| RuntimeWarning: block_size 过小回退 64 | 自定义摘要对象的块大小属性小于 16 或缺失时，库回退到类默认块大小 64 并发警告 | 为自定义摘要类正确暴露真实块大小；测试中用 `warnings.catch_warnings` 显式捕获断言 |

## 深入 copy 槽位遗漏与密钥边界验证

进阶脚本深入拆开 `hmac.HMAC` 在本机 3.13.10 源码里的内部结构，重点验证多分支交错写入时的状态隔离、`copy()` 不复制 `block_size` 槽位值的精确后果、长密钥预哈希与满块边界、零填充等价的数学条件、自定义摘要对象触发 `RuntimeWarning` 的回退逻辑，以及 RFC 4231 官方向量和两条内部初始化路径的一致性。

```python
import binascii
import hashlib
import hmac
import os
import sys
import types
import warnings

results = []


def record(name, fn):
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


def k_copy_fork_matches_independent():
    key = b'fork-secret-key-0922'
    prefix = b'common-prefix-header-and-context-' * 4
    base = hmac.new(key, prefix, hashlib.sha256)
    suffixes = [b'', b'suffix-0', b'suffix-1-longer', bytes(range(32)), b'suffix-4' * 20]
    copies = [base.copy() for _ in suffixes]
    for c, s in zip(copies, suffixes):
        if s:
            c.update(s)
    for c, s in zip(copies, suffixes):
        expected = hmac.new(key, prefix + s, hashlib.sha256).digest()
        if c.digest() != expected or c.hexdigest() != expected.hex():
            return False
    return copies[0].digest() == base.digest() and copies[1].digest() != copies[2].digest()


def k_copy_isolation_interleaved_mutation():
    key = b'iso-key'
    base = hmac.new(key, b'PREFIX:', hashlib.sha256)
    c1 = base.copy()
    c2 = base.copy()
    c1.update(b'A1')
    base.update(b'BASE_MUT')
    if c2.digest() != hmac.new(key, b'PREFIX:', 'sha256').digest():
        return False
    base_after_mut = base.digest()
    c2.update(b'B2')
    c1.update(b'A2')
    c3 = c1.copy()
    c3.update(b'C3')
    expected_c3 = hmac.new(key, b'PREFIX:A1A2C3', 'sha256').digest()
    return (
        c1.digest() == hmac.new(key, b'PREFIX:A1A2', 'sha256').digest()
        and c3.digest() == expected_c3
        and base.digest() == base_after_mut == hmac.new(key, b'PREFIX:BASE_MUT', 'sha256').digest()
        and c2.digest() == hmac.new(key, b'PREFIX:B2', 'sha256').digest()
        and type(c1) is hmac.HMAC and c1.digest_size == 32 and c1.name == 'hmac-sha256'
    )


def k_copy_loses_block_size_slot_detail():
    h = hmac.new(b'k', b'm', 'sha512')
    if h.block_size != 128 or h.blocksize != 64 or not hasattr(h, 'block_size'):
        return False
    c = h.copy()
    if c.blocksize != 64 or c.digest_size != 64 or 'block_size' not in dir(c):
        return False
    if hasattr(c, 'block_size'):
        return False
    try:
        _ = c.block_size
        return False
    except AttributeError as e:
        if e.name != 'block_size' or e.obj is not c or 'block_size' not in str(e):
            return False
    c.update(b'tail')
    d1 = c.copy()
    return (
        c.digest() == hmac.new(b'k', b'mtail', 'sha512').digest()
        and d1.digest() == hmac.new(b'k', b'mtail', 'sha512').digest()
        and h.block_size == 128
        and hmac.new(b'k', b'm', 'sha256').copy().blocksize == 64
    )


def k_long_key_prehash_and_exact_block_boundary():
    for alg_name, bs in (('sha256', 64), ('sha512', 128)):
        cons = getattr(hashlib, alg_name)
        optional_data_cons = (lambda c: lambda d=b'': c(d))(cons)
        for klen in (bs + 1, bs * 2, 131, 257):
            long_key = bytes((i % 251) + 1 for i in range(klen))
            expected = hmac.new(cons(long_key).digest(), b'payload', cons).digest()
            for dm in (alg_name, cons, optional_data_cons):
                if hmac.new(long_key, b'payload', dm).digest() != expected:
                    return False
        zero_arg_lam = lambda: hashlib.sha256()
        if hmac.new(b'short-key', b'payload', zero_arg_lam).digest() != hmac.new(b'short-key', b'payload', 'sha256').digest():
            return False
        try:
            hmac.new(b'L' * (bs + 10), b'payload', zero_arg_lam)
            return False
        except TypeError as e:
            if 'takes 0 positional arguments but 1 was given' not in str(e):
                return False
        exact_key = b'Z' * bs
        d_exact = hmac.new(exact_key, b'payload', cons).digest()
        if d_exact == hmac.new(cons(exact_key).digest(), b'payload', cons).digest():
            return False
        if d_exact == hmac.new(exact_key + b'\x00', b'payload', cons).digest():
            return False
    return True


def k_zero_padding_equivalence_boundaries():
    msg = b'zero-pad-check'
    for alg, bs in (('sha256', 64), ('sha512', 128)):
        short_k = b'key123'
        padded_exact = short_k + b'\x00' * (bs - len(short_k))
        padded_extra_small = short_k + b'\x00' * 3
        padded_over = b'k' + b'\x00' * bs
        d_short = hmac.new(short_k, msg, alg).digest()
        k63 = b'A' * (bs - 1)
        if not (hmac.new(short_k, msg, alg).digest() == hmac.new(padded_exact, msg, alg).digest() == hmac.new(padded_extra_small, msg, alg).digest()):
            return False
        if hmac.new(k63, msg, alg).digest() != hmac.new(k63 + b'\x00', msg, alg).digest():
            return False
        k_full = b'A' * bs
        if hmac.new(k_full, msg, alg).digest() == hmac.new(k_full + b'\x00', msg, alg).digest():
            return False
        if d_short == hmac.new(padded_over, msg, alg).digest():
            return False
    return True


class NoBsHash:
    def __init__(self, d=b''):
        self._h = hashlib.sha256(d)

    def update(self, d):
        self._h.update(d)

    def digest(self):
        return self._h.digest()

    def hexdigest(self):
        return self._h.hexdigest()

    def copy(self):
        n = NoBsHash()
        n._h = self._h.copy()
        return n

    @property
    def digest_size(self):
        return self._h.digest_size

    @property
    def name(self):
        return self._h.name


class ValidWrapHash(NoBsHash):
    block_size = 64


class SmallBsHash(NoBsHash):
    block_size = 8


class ModLike:
    def __init__(self, cls):
        self._cls = cls

    def new(self, d=b''):
        return self._cls(d)


def k_pep247_runtime_warnings_fallback():
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter('always')
        h1 = hmac.new(b'key', b'msg', ModLike(NoBsHash))
    if len(ws) != 1 or ws[0].category is not RuntimeWarning:
        return False
    if str(ws[0].message) != 'No block_size attribute on given digest object; Assuming 64.':
        return False
    if h1.block_size != 64 or h1.digest() != hmac.new(b'key', b'msg', 'sha256').digest():
        return False

    with warnings.catch_warnings(record=True) as ws2:
        warnings.simplefilter('always')
        long_key = b'K' * 100
        h2 = hmac.new(long_key, b'msg', ModLike(SmallBsHash))
    if len(ws2) != 1 or ws2[0].category is not RuntimeWarning:
        return False
    if str(ws2[0].message) != 'block_size of 8 seems too small; using our default of 64.':
        return False
    if h2.block_size != 64 or h2.digest() != hmac.new(long_key, b'msg', 'sha256').digest():
        return False

    with warnings.catch_warnings(record=True) as ws3:
        warnings.simplefilter('always')
        h3 = hmac.new(b'key', b'msg', ModLike(ValidWrapHash))
    if len(ws3) != 0 or h3.digest() != hmac.new(b'key', b'msg', 'sha256').digest():
        return False

    try:
        hmac.new(b'key', b'msg', hashlib)
        return False
    except TypeError as e:
        return 'must be str, not bytes' in str(e)


def k_rfc4231_official_vectors_and_stream_split():
    vectors = [
        ('sha256', b'\x0b' * 20, b'Hi There', 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'),
        ('sha256', b'Jefe', b'what do ya want for nothing?', '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'),
        ('sha256', b'\xaa' * 131, b'Test Using Larger Than Block-Size Key - Hash Key First', '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54'),
        ('sha512', b'\x0b' * 20, b'Hi There', '87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cdedaa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854'),
        ('sha512', b'Jefe', b'what do ya want for nothing?', '164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737'),
    ]
    for alg, k, m, hx in vectors:
        if hmac.new(k, m, alg).hexdigest() != hx:
            return False
        if hmac.digest(k, m, alg).hex() != hx:
            return False
        base = hmac.new(k, m[:3], alg)
        c = base.copy()
        c.update(m[3:])
        if c.hexdigest() != hx:
            return False
        if m[3:] != b'' and base.hexdigest() == hx:
            return False
    return True


def k_openssl_fast_path_vs_pure_python_path():
    for alg, bs in (('sha256', 64), ('sha512', 128)):
        builtin_cons = getattr(hashlib, alg)
        py_cons = (lambda cons: lambda d=b'': cons(d))(builtin_cons)
        if type(builtin_cons).__name__ != 'builtin_function_or_method':
            return False
        for key, msg in ((b'short', b'body'), (b'K' * bs, b'body'), (b'L' * (bs + 40), b'body' * 50)):
            fast = hmac.new(key, msg, builtin_cons)
            slow = hmac.new(key, msg, py_cons)
            if fast.digest() != slow.digest() or fast.hexdigest() != slow.hexdigest():
                return False
            if fast.block_size != slow.block_size or fast.block_size != bs or fast.name != slow.name:
                return False
            f1 = fast.copy()
            f2 = slow.copy()
            f1.update(b'extra')
            f2.update(b'extra')
            if f1.digest() != f2.digest():
                return False
    return True


def k_compare_digest_hex_case_and_raw_bytes():
    h = hmac.new(b'secret-key', b'payload', 'sha256')
    raw = h.digest()
    hx = h.hexdigest()
    try:
        hmac.compare_digest(raw, hx)
        return False
    except TypeError as e:
        if "a bytes-like object is required, not 'str'" not in str(e):
            return False
    nonascii_tok = (chr(0xe9) + 'token').encode('utf-8')
    return (
        hmac.compare_digest(raw, raw) is True
        and hmac.compare_digest(raw, raw[:-1] + bytes([raw[-1] ^ 1])) is False
        and hmac.compare_digest(hx, hx.upper()) is False
        and hmac.compare_digest(hx, hx.upper().lower()) is True
        and hmac.compare_digest(hx, '0' * 64) is False
        and hmac.compare_digest(raw.hex().encode('ascii'), hx.encode('ascii')) is True
        and hmac.compare_digest(nonascii_tok, (chr(0xe9) + 'token').encode('utf-8')) is True
        and hmac.compare_digest(nonascii_tok, (chr(0xe9) + 'tokem').encode('utf-8')) is False
    )


def k_copy_large_shared_prefix_fanout_integrity():
    key = hashlib.sha256(b'fanout-master').digest()
    prefix = bytes((i * 7) % 256 for i in range(8192))
    base = hmac.new(key, prefix, hashlib.sha512)
    count = 120
    suffixes = [f'item-{i:04d}'.encode('ascii') for i in range(count)]
    forks = [base.copy() for _ in range(count)]
    order = list(range(count))
    order = order[::2] + order[1::2]
    for idx in order:
        forks[idx].update(suffixes[idx][:3])
    for idx in order:
        forks[idx].update(suffixes[idx][3:])
    for idx in range(count):
        expected = hmac.new(key, prefix + suffixes[idx], hashlib.sha512).digest()
        if forks[idx].digest() != expected:
            return False
    base_copy_now = base.copy()
    base_copy_now.update(b'extra-on-base-copy')
    return base.digest() == hmac.new(key, prefix, hashlib.sha512).digest() and base_copy_now.digest() == hmac.new(key, prefix + b'extra-on-base-copy', hashlib.sha512).digest()


record('copy_fork_matches_independent_ok', k_copy_fork_matches_independent)
record('copy_isolation_interleaved_ok', k_copy_isolation_interleaved_mutation)
record('copy_loses_block_size_slot_ok', k_copy_loses_block_size_slot_detail)
record('long_key_prehash_boundary_ok', k_long_key_prehash_and_exact_block_boundary)
record('zero_padding_equivalence_ok', k_zero_padding_equivalence_boundaries)
record('pep247_runtime_warnings_fallback_ok', k_pep247_runtime_warnings_fallback)
record('rfc4231_official_vectors_ok', k_rfc4231_official_vectors_and_stream_split)
record('openssl_vs_pure_python_paths_ok', k_openssl_fast_path_vs_pure_python_path)
record('compare_digest_hex_case_raw_ok', k_compare_digest_hex_case_and_raw_bytes)
record('copy_shared_prefix_fanout_ok', k_copy_large_shared_prefix_fanout_integrity)

all_ok = len(results) == 10 and all(v is True for _, v in results)
if not all_ok:
    if os.environ.get('SANDBOX_DEBUG') == '1':
        for k, v in results:
            if v is not True:
                print('FAILED_KEY=' + k, file=sys.stderr)
    sys.exit(1)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
copy_fork_matches_independent_ok=true
copy_isolation_interleaved_ok=true
copy_loses_block_size_slot_ok=true
long_key_prehash_boundary_ok=true
zero_padding_equivalence_ok=true
pep247_runtime_warnings_fallback_ok=true
rfc4231_official_vectors_ok=true
openssl_vs_pure_python_paths_ok=true
compare_digest_hex_case_raw_ok=true
copy_shared_prefix_fanout_ok=true
```

前三个键围绕 `.copy()` 分叉的正确性、隔离性与槽位缺陷展开。`copy_fork_matches_independent_ok=true` 对包含空后缀在内的 5 组不同后缀验证了基座 `copy` 后追加的结果与直接对完整前缀加后缀整体计算完全一致，空后缀副本的摘要也恰好等于基座当前摘要。`copy_isolation_interleaved_ok=true` 进一步做交错修改：建好两个副本后先改其中一个并改源对象，再改第二个副本并从第一个副本继续分叉出第三级副本，四个对象最终各自精确等于对应完整字节流的独立 HMAC，说明底层哈希状态是真正独立的深拷贝而非共享引用。紧接着 `copy_loses_block_size_slot_ok=true` 揭露了本机 3.13.10 的实现缺陷：`copy()` 用 `__new__` 绕过 `__init__` 后只给 `digest_size` 与内部哈希槽位赋值，漏了 `__slots__` 声明的 `block_size`，结果在 `dir(c)` 里能找到这个槽位名（返回 True），`hasattr` 判断却是 False 且访问抛 `AttributeError`（异常的 `name` 字段为 `block_size`、`obj` 字段指向副本对象本身）。副本的 `update`、再复制和 `digest_size` 全部正常，但读 `.blocksize` 只会拿到类常量 64，SHA-512 下真实块长 128 必须从原对象的 `block_size` 读取。

中间三个键把 RFC 2104 的密钥规范化与自定义摘要警告测透。`long_key_prehash_boundary_ok=true` 证明密钥长度严格大于块大小时会被先用同一算法哈希成摘要再当密钥（覆盖 SHA-256 与 SHA-512 下块长加 1、两倍块长、131 字节等长度），恰好等于块长不预哈希，而满块密钥再加一个零字节就越界触发预哈希导致结果改变。测试还抓到 Python lambda 作 `digestmod` 的隐藏契约：走纯 Python `_init_old` 路径时长密钥预哈希会把密钥字节作为位置参数传给构造函数，零参数 `lambda: hashlib.sha256()` 在短密钥可用、长密钥直接抛 `TypeError`（提示 lambda 需要 0 个位置参数却给了 1 个），写成带默认参数的 lambda 接收初始字节则两种长度都正常。`zero_padding_equivalence_ok=true` 验证零填充的精确边界：只要补零后总长度不超过块长，短密钥尾部多几个零与补到恰好块长结果完全相同；一旦补零后超过块长（例如单字节密钥补 64 个零成 65 字节），就落入预哈希分支使摘要立刻不同。`pep247_runtime_warnings_fallback_ok=true` 用自定义提供 `.new` 方法的对象触发两条 `RuntimeWarning` 并断言完整文本：缺块大小属性时提示假定使用 64、块大小设为 8（小于 16）时提示块大小看起来太小并回退 64，两者都回退使用块大小 64 且摘要正确；合法提供 64 时捕获列表为空零警告，而直接传 `hashlib` 模块本身会因内部调用把字节当哈希名而抛 `TypeError`。

`rfc4231_official_vectors_ok=true` 用密码学标准的 RFC 4231 向量给实现正确性背书：脚本内置了 HMAC-SHA256 第 1、2、6 号测试用例与 HMAC-SHA512 第 1、2 号测试用例的公开标准十六进制摘要（含 131 字节重复 `0xaa` 密钥的超长密钥用例），用 `hmac.new` 一次性计算、前缀基座 `copy` 后分段续喂以及 `hmac.digest` 便捷函数三条路径算出的结果与官方向量逐字节相等，且分段路径与一次性路径互证。`openssl_vs_pure_python_paths_ok=true` 则验证了本机源码里两条初始化分支的一致性：传 `hashlib.sha256` 这类内建函数时命中内建函数类型走 `_init_hmac`（底层 OpenSSL 一次性 HMAC 对象），传 Python 闭包时走 `_init_old`（分别维护内外两个 `hashlib` 对象并用固定常量字节做异或掩码），两条路径在短密钥、恰满块密钥和超长密钥下的 `digest`、`hexdigest`、`block_size`、`name` 以及 `copy` 后追加结果全部相同。

最后两个键核对常数时间比较的编码细节与大规模分叉场景。`compare_digest_hex_case_raw_ok=true` 纠正三个常见误区：原始摘要 `bytes` 和十六进制 `str` 直接传给 `compare_digest` 会因类型混杂抛 `TypeError`（不是返回 False）；同一十六进制串的小写与大写形式比较返回 False，因为该函数逐字节精确比较而不做大小写折叠，把两边统一转成小写后才返回 True；而把 `bytes.hex()` 结果编码为 ASCII 字节再和 hex 字符串的 ASCII 字节比较则返回 True。含非 ASCII 字符的令牌显式 UTF-8 编码成 `bytes` 后也能安全比较并区分单字符差异。`copy_shared_prefix_fanout_ok=true` 用一个 8192 字节的伪随机二进制公共前缀和 SHA-512 基座创建 120 个副本，按奇偶交错顺序给每个分支先后喂入后缀的前后片段模拟多任务交错调度，120 个最终结果全部等于独立计算的完整 HMAC，基座自身的摘要也保持未污染，证明共享前缀分叉在高并发多后缀场景下既安全又可靠。

## 注意事项与适用边界

- Python 3.13.10 的 `HMAC.copy()` 不会给副本的 `block_size` 槽位赋值，读取它会抛 `AttributeError`；块大小请在原始实例上取好 `block_size` 再传入下游。
- `compare_digest` 防时序攻击的前提是输入类型正确且不会先抛异常；非 ASCII 字符串或 `bytes` 混 `str` 都会抛 `TypeError`，入口必须先做类型与 ASCII 校验。
- 给短密钥尾部补零只有在总长度不超过 `block_size` 时才与原密钥等价；补到块长加 1 会触发预哈希改变结果，绝不要按固定长度盲目多补零。
- 把 Python lambda 传给 `digestmod` 时务必写成可接收可选数据参数的形式，否则密钥长度一旦超过块大小就会在预哈希调用阶段报参数个数不匹配的 `TypeError`。

