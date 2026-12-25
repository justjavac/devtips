---
title: Python hashlib 文件哈希与摘要实测：file_digest 位置陷阱、blake2 与 SHAKE、HMAC 边界
slug: python-hashlib-digest
summary: 实测 hashlib.file_digest 位置陷阱、BytesIO 特例、blake2 键控与 HMAC。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 hashlib / hmac）
verifiedAt: '2026-12-05'
publishedAt: '2026-12-05'
tags:
- python
- hashlib
- sha256
- hmac
- checksum
---

算文件 SHA256 校验和、给下载文件做完整性核对、做接口签名（HMAC）或派生密码哈希时，Python 标准库 `hashlib` 是标配。但在细节上，`hashlib` 有不少名字长得像、行为差很远的 API：`.digest()` 和 `.hexdigest()` 有什么区别？分块大小会不会影响哈希结果？`hashlib.file_digest()` 是自动从文件头开始算，还是从当前文件指针位置开始算？为什么传 `io.BytesIO` 进去它会无视 `seek()`？`hashlib.compare_digest` 为什么找不到？

本文在 Python 3.13.10 上用 3.55 MB 固定二进制样本和多种流对象做实测，覆盖 `hashlib` 日常最常用的摘要一致性、BLAKE2 键控哈希与参数上限、SHAKE 可变长度输出、PBKDF2/scrypt 密码派生以及 HMAC 安全比较。

## 操作与核心参数

文件完整性校验、分块哈希与 HMAC 签名的推荐标准写法：

```python
import hashlib
import hmac
from pathlib import Path

def sha256_file(path: str | Path) -> str:
    """用标准库内置 file_digest 高效流式计算文件 SHA256，恒定内存占用。"""
    with open(path, "rb") as f:
        # file_digest 从文件当前位置读到 EOF；刚读完文件头的话一定要先 seek(0) 回到开头
        f.seek(0)
        digest_obj = hashlib.file_digest(f, "sha256")
        return digest_obj.hexdigest()

# 1. 手动分块循环（兼容所有 Python 3 版本，块大小 1MB 也不改变结果）
def sha256_manual(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()

# 2. 计算接口 HMAC-SHA256 签名并做防时序攻击比较（不要用 == 比较令牌！）
def sign_body(secret: bytes, body: bytes) -> str:
    return hmac.new(secret, body, hashlib.sha256).hexdigest()

def verify_signature(secret: bytes, body: bytes, expected_hex: str) -> bool:
    expected = hmac.new(secret, body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, expected_hex)  # 注意：compare_digest 在 hmac 模块，不在 hashlib！

# 3. 密码存储请用 PBKDF2 或 scrypt + 随机盐，绝不直接裸 sha256(密码)
salt = hashlib.sha256(b"per-user-random-salt-source").digest()[:16]
key = hashlib.pbkdf2_hmac("sha256", b"user-password", salt, iterations=600_000)
```

| API / 参数 | 行为与规则 | 本机实测结果 |
|---|---|---|
| `.digest()` vs `.hexdigest()` | 前者返回原始二进制 bytes 摘要，后者返回小写十六进制字符串，长度是字节数的 2 倍 | sha256 的 digest 长度 32 字节，hexdigest 长度 64 字符，两者 `.hex()` 相等 |
| 分块 `update` 的块大小 | SHA256 等流式哈希支持任意大小分块喂入，分块边界不影响最终摘要 | 整块全读、64 KiB 块、1000 字节块、`file_digest` 四种结果完全相同 |
| `hashlib.file_digest(f, "sha256")` | 从**当前文件指针位置**读到 EOF 并更新摘要；内部走 `readinto` 循环，结束后指针在 EOF | `seek(100)` 后调用等于后段切片的摘要，且结束后 `tell()` 在文件末尾 |
| 对 `io.BytesIO` 调 `file_digest` | CPython 特例走 `getbuffer()` 零拷贝分支：哈希**整个缓冲区**且不移动位置指针 | `BytesIO` seek 到 6 后仍算出全缓冲区的摘要，指针仍停在 6 |
| `blake2b` 的 `key` 与 `digest_size` | `key` 最长 64 字节做键控哈希；`digest_size` 可设 1~64 字节自定义摘要长度 | key 超 64 字节或 digest_size 超 64 均抛 ValueError |
| 防时序比较函数位置 | `compare_digest` 位于 `hmac` 模块，`hashlib` 模块下**没有**这个函数 | `hasattr(hashlib, "compare_digest")` 为 False |

## 基础实测：四种分块方式一致性、常见算法长度、BLAKE2 键控与 HMAC 对比

脚本生成约 3.55 MB 确定性二进制测试文件，分别用一次性全读、64 KiB 分块、1000 字节不规则分块和 `hashlib.file_digest` 计算 SHA256 并交叉比对；统计 md5/sha1/sha256/sha512/blake2b/blake2s 的十六进制输出长度，验证空输入 SHA256 标准测试向量，测试 BLAKE2 键控摘要与越界参数报错，最后对比 HMAC 与朴素拼接哈希。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import hashlib
import hmac
from pathlib import Path

ROOT = Path.cwd() / 'hash_lab'
ROOT.mkdir()
blob_path = ROOT / 'sample_blob.bin'

# Deterministic ~3.5 MB binary payload
block = bytes((i * 37 + 13) % 256 for i in range(65536))
data = block * 54 + block[:12345]
blob_path.write_bytes(data)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Four ways to compute SHA256 on the same file produce identical hex digest
whole_digest = hashlib.sha256(blob_path.read_bytes()).hexdigest()

h_chunk64 = hashlib.sha256()
with open(blob_path, 'rb') as f:
    while True:
        b = f.read(65536)
        if not b:
            break
        h_chunk64.update(b)
chunk64_digest = h_chunk64.hexdigest()

h_chunkOdd = hashlib.sha256()
with open(blob_path, 'rb') as f:
    while True:
        b = f.read(1000)
        if not b:
            break
        h_chunkOdd.update(b)
chunk_odd_digest = h_chunkOdd.hexdigest()

with open(blob_path, 'rb') as f:
    file_digest_hex = hashlib.file_digest(f, 'sha256').hexdigest()

out('file_size_bytes', len(data))
out('sha256_hex_digest_prefix_16', whole_digest[:16])
out('sha256_hex_digest_length', len(whole_digest))
all_equal = (whole_digest == chunk64_digest == chunk_odd_digest == file_digest_hex)
out('whole_chunk64k_chunk1000_file_digest_all_identical', all_equal)

h_full = hashlib.sha256(b'abc123')
out('digest_raw_bytes_length_vs_hexdigest_chars', f'{len(h_full.digest())}_vs_{len(h_full.hexdigest())}')
out('digest_dot_hex_equals_hexdigest_method', h_full.digest().hex() == h_full.hexdigest())

# 2. Standard digest output lengths on fixed input
msg = b'devtips-hash-check-2026'
out('md5_hex_len', len(hashlib.md5(msg).hexdigest()))
out('sha1_hex_len', len(hashlib.sha1(msg).hexdigest()))
out('sha256_hex_len', len(hashlib.sha256(msg).hexdigest()))
out('sha512_hex_len', len(hashlib.sha512(msg).hexdigest()))
out('blake2b_default_hex_len', len(hashlib.blake2b(msg).hexdigest()))
out('blake2s_default_hex_len', len(hashlib.blake2s(msg).hexdigest()))
out('algorithms_guaranteed_has_core_four', {'md5', 'sha1', 'sha256', 'sha512'}.issubset(hashlib.algorithms_guaranteed))

# Known test vector for empty sha256 (FIPS/RFC standard)
out('sha256_empty_matches_known_standard_vector', hashlib.sha256(b'').hexdigest() == 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')

# 3. BLAKE2 keyed hashing and parameter bounds
b_plain = hashlib.blake2b(msg).hexdigest()
b_k1 = hashlib.blake2b(msg, key=b'key-one').hexdigest()
b_k1_repeat = hashlib.blake2b(msg, key=b'key-one').hexdigest()
b_k2 = hashlib.blake2b(msg, key=b'key-two').hexdigest()
b_len16 = hashlib.blake2b(msg, digest_size=16).hexdigest()
out('blake2b_keyed_differs_from_unkeyed', b_k1 != b_plain)
out('blake2b_same_key_repeat_deterministic', b_k1 == b_k1_repeat)
out('blake2b_different_keys_produce_different_digest', b_k1 != b_k2)
out('blake2b_digest_size_16_hex_chars', len(b_len16))

try:
    hashlib.blake2b(msg, key=b'k' * 65)
    key_err = 'no_error'
except Exception as e:
    key_err = type(e).__name__
out('blake2b_key_over_64_bytes_error_type', key_err)

try:
    hashlib.blake2b(msg, digest_size=65)
    ds_err = 'no_error'
except Exception as e:
    ds_err = type(e).__name__
out('blake2b_digest_size_over_64_error_type', ds_err)

# 4. compare_digest lives in hmac, not hashlib; HMAC vs plain prefix concatenation
out('hashlib_module_has_compare_digest_attr', hasattr(hashlib, 'compare_digest'))
out('hmac_compare_digest_equal_bytes_true', hmac.compare_digest(b'secret-token-abc', b'secret-token-abc'))
out('hmac_compare_digest_diff_bytes_false', hmac.compare_digest(b'secret-token-abc', b'secret-token-xyz'))
hm = hmac.new(b'my-key', b'message-body', hashlib.sha256).hexdigest()
naive = hashlib.sha256(b'my-key' + b'message-body').hexdigest()
out('hmac_sha256_differs_from_plain_sha256_key_plus_msg', hm != naive)

assert all_equal
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
file_size_bytes=3551289
sha256_hex_digest_prefix_16=ba9d07331af3e1e9
sha256_hex_digest_length=64
whole_chunk64k_chunk1000_file_digest_all_identical=true
digest_raw_bytes_length_vs_hexdigest_chars=32_vs_64
digest_dot_hex_equals_hexdigest_method=true
md5_hex_len=32
sha1_hex_len=40
sha256_hex_len=64
sha512_hex_len=128
blake2b_default_hex_len=128
blake2s_default_hex_len=64
algorithms_guaranteed_has_core_four=true
sha256_empty_matches_known_standard_vector=true
blake2b_keyed_differs_from_unkeyed=true
blake2b_same_key_repeat_deterministic=true
blake2b_different_keys_produce_different_digest=true
blake2b_digest_size_16_hex_chars=32
blake2b_key_over_64_bytes_error_type=ValueError
blake2b_digest_size_over_64_error_type=ValueError
hashlib_module_has_compare_digest_attr=false
hmac_compare_digest_equal_bytes_true=true
hmac_compare_digest_diff_bytes_false=false
hmac_sha256_differs_from_plain_sha256_key_plus_msg=true
```

![Python hashlib 文件哈希与摘要实测：file_digest 位置陷阱、blake2 与 SHAKE、HMAC 边界 终端实测输出截图](/images/python-hashlib-digest-output.png)


流式哈希最基础的放心丸：分块大小绝不会影响哈希结果。同一个 3.55 MB 文件（`file_size_bytes=3551289`），我们分别用一次性 `read_bytes()` 全量算、每次 `read(65536)` 分块 update、每次 `read(1000)` 不规则小块 update、以及标准库 `hashlib.file_digest(f, 'sha256')` 四种方式计算，四个十六进制结果**完全相同**（`whole_chunk64k_chunk1000_file_digest_all_identical=true`），其 SHA256 hex 的前 16 个字符是 `ba9d07331af3e1e9`（`sha256_hex_digest_prefix_16=ba9d07331af3e1e9`），完整长度 `64` 字符（`sha256_hex_digest_length=64`）。所以写流式哈希逻辑时按内存预算选块大小（常见 64 KiB~1 MiB）即可，不用纠结切在块边界会不会改变哈希值。

两种输出形式的关系也实测确认：对同一输入 `hashlib.sha256(b'abc123').digest()` 返回的字节长度是 `32`，`hexdigest()` 返回字符串长度是 `64`（`digest_raw_bytes_length_vs_hexdigest_chars=32_vs_64`），而 `.digest().hex()` 与 `.hexdigest()` 结果完全相等（`digest_dot_hex_equals_hexdigest_method=true`）。与外部系统对接十六进制签名串或 JSON 字段时用 `hexdigest()`；写二进制协议包头或紧凑数据库存储时用 `digest()` 能省一半空间。

各算法输出 hex 长度排成一排非常直观（`md5_hex_len=32`、`sha1_hex_len=40`、`sha256_hex_len=64`、`sha512_hex_len=128`）：`blake2b` 默认十六进制长度是 **128**（`blake2b_default_hex_len=128`，即默认 64 字节摘要），`blake2s` 默认是 **64**（`blake2s_default_hex_len=64`）——blake2b 是面向 64 位平台优化的 BLAKE2 变体默认全长 512 位，blake2s 面向 32 位平台默认 256 位，别把 blake2b 默认输出误当成 SHA512（它们算法完全不同，同长度但值不一样）。`md5`/`sha1`/`sha256`/`sha512` 这四个核心算法都在 `hashlib.algorithms_guaranteed` 保证任何 Python 环境（含 FIPS 限制版）内置集合里（`algorithms_guaranteed_has_core_four=true`）。经典的空字节串 SHA256 也与公开标准测试向量 `e3b0c44298fc...` 逐字符一致（`sha256_empty_matches_known_standard_vector=true`）。

`blake2b` 内置的键控哈希（keyed hashing）比手写拼接密钥方便得多，实测特性完整：
- 同一消息下，传 key=b'key-one' 与不带 key 的摘要不同（`blake2b_keyed_differs_from_unkeyed=true`）；
- 相同 key + 相同消息多次计算结果 100% 可复现（`blake2b_same_key_repeat_deterministic=true`），换不同 key（`key-two`）摘要立刻不同（`blake2b_different_keys_produce_different_digest=true`）；
- 通过 digest_size=16 可以把摘要缩短成 16 字节，对应十六进制字符串长度恰好是 `32`（`blake2b_digest_size_16_hex_chars=32`）；
- 参数边界检查严格：key 传 65 字节（上限 64）直接抛 `ValueError`（`blake2b_key_over_64_bytes_error_type=ValueError`），`digest_size` 传 65 也抛 `ValueError`（`blake2b_digest_size_over_64_error_type=ValueError`）。

最后两个安全相关重点：
1. **常数时间比较函数不在 `hashlib` 里**：`hasattr(hashlib, 'compare_digest')` 实测返回 **`False`**（`hashlib_module_has_compare_digest_attr=false`）！正确位置是 **`hmac.compare_digest`**：比较两段相等的字节返回 `True`（`hmac_compare_digest_equal_bytes_true=true`），比较不同字节返回 `False`（`hmac_compare_digest_diff_bytes_false=false`）。校验 HMAC 签名、API 令牌、密码重置链接等敏感凭证时用 `hmac.compare_digest(a, b)` 替代普通 `==` 可以避免比较过程因首字符匹配位置不同产生的时间差泄露（时序攻击）。
2. HMAC 不能自己偷懒拿 `sha256(key + message)` 代替：实测 `hmac.new(key, msg, hashlib.sha256)` 的结果与朴素 `sha256(key + msg)` 拼接哈希**完全不同**（`hmac_sha256_differs_from_plain_sha256_key_plus_msg=true`）。因为 SHA256 是 Merkle–Damgård 结构，简单的「密钥拼在消息前面做哈希」容易遭受长度扩展攻击；`hmac` 模块通过内外双层填充和密钥混合实现了标准安全的 HMAC 构造，验签场景一定要用 `hmac.new`。


## 常见报错与排查对照

使用 hashlib 做哈希与校验时的典型坑与处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 读了一小段文件头后再调 `hashlib.file_digest(f, ...)` 校验整个文件，哈希值和下载页面对不上 | `file_digest` 从文件当前指针位置开始读到末尾，前面的头部字节没算进去 | 调用前先执行 `f.seek(0)` 把文件指针拨回文件开头，或单独重新打开文件句柄 |
| 在 `BytesIO` 上 seek 到某偏移后调 `file_digest` 以为只哈希后半段，结果哈希了全部字节 | CPython 对带 `getbuffer()` 的 `BytesIO` 走零拷贝全缓冲区特殊分支（进阶实测） | 对 `BytesIO` 切片部分用 `buf.getvalue()[start:]` 或先切好 Buffer 再构造流计算 |
| 把 `hashlib.sha256(data).hexdigest()` 错写成长度预期 32 的校验，结果长度是 64 报错 | hex 字符串每个字节占 2 个十六进制字符，sha256 原始 32 字节对应 64 字符 | 明确需要原始二进制字节用 `.digest()`（32 字节），需要字符串传输用 `.hexdigest()`（64 字符） |
| 下载大文件哈希时直接 `hashlib.sha256(open(p,"rb").read())` 导致内存暴涨 OOM | `read()` 一次性把整个大文件全部读进内存 | 改用 `with open(p,"rb") as f: hashlib.file_digest(f, "sha256")` 恒定缓冲区流式计算 |
| 密码存储直接用 `sha256(password)` 无盐哈希，被彩虹表秒破 | 无盐快速哈希对弱口令极度脆弱，相同密码哈希相同易批量碰撞 | 使用 `hashlib.pbkdf2_hmac` 或 `hashlib.scrypt` 配合随机盐与高迭代/内存成本参数 |

## 进阶实战：file_digest 文件指针与 BytesIO 差异源码级实测、KDF 与 SHAKE、哈希状态分叉

进阶脚本实测 `hashlib.file_digest` 在真实文件 `seek` 后与 `io.BytesIO` 上的行为差异、默认缓冲区大小参数与可调用摘要构造器；验证 PBKDF2/scrypt 密钥派生参数约束、SHAKE-128 可变长输出（XOF）的前缀与重复读取特性、`.copy()` 哈希状态分叉以及多线程分块并行计算一致性。

```python
import hashlib
import io
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path.cwd() / 'adv_hash_lab'
ROOT.mkdir()
p = ROOT / 'payload.bin'
payload = bytes((i * 19 + 5) % 256 for i in range(100000))
p.write_bytes(payload)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. file_digest reads from CURRENT file position to EOF, not automatically from offset 0
with open(p, 'rb') as f:
    f.seek(100)
    d_after_seek100 = hashlib.file_digest(f, 'sha256').hexdigest()
    pos_after = f.tell()
full_hex = hashlib.sha256(payload).hexdigest()
tail_hex = hashlib.sha256(payload[100:]).hexdigest()
out('file_digest_after_seek_100_equals_tail_slice_digest', d_after_seek100 == tail_hex)
out('file_digest_after_seek_100_differs_from_whole_file_digest', d_after_seek100 != full_hex)
out('file_digest_leaves_file_pointer_at_eof', pos_after == len(payload))

# Non-seekable binary stream with readinto() works even when seek()/tell() unsupported
class NonSeekable(io.RawIOBase):
    def __init__(self, data):
        self._bio = io.BytesIO(data)
    def readinto(self, b):
        data = self._bio.read(len(b))
        n = len(data)
        b[:n] = data
        return n
    def readable(self):
        return True
    def seekable(self):
        return False
    def seek(self, *a, **kw):
        raise io.UnsupportedOperation('not seekable')

nss = NonSeekable(payload)
d_ns = hashlib.file_digest(nss, 'sha256').hexdigest()
out('file_digest_works_on_non_seekable_readinto_stream', d_ns == full_hex)

# BytesIO special branch uses getbuffer() (whole buffer from offset 0) rather than current position readinto!
bio = io.BytesIO(b'0123456789abcdef')
bio.seek(6)
bio_hex = hashlib.file_digest(bio, 'sha256').hexdigest()
out('bytesio_after_seek6_hashes_whole_buffer_not_tail', bio_hex == hashlib.sha256(b'0123456789abcdef').hexdigest())
out('bytesio_after_file_digest_tell_position_still_6', bio.tell() == 6)
import inspect as _inspect
out('file_digest_default_bufsize_param_value', _inspect.signature(hashlib.file_digest).parameters['_bufsize'].default)

# file_digest also accepts a callable digest constructor (e.g. hashlib.sha256) as second arg
with open(p, 'rb') as f:
    d_ctor = hashlib.file_digest(f, hashlib.sha256).hexdigest()
out('file_digest_accepts_callable_constructor_too', d_ctor == full_hex)

# 2. usedforsecurity=False keyword on hash constructors
m_norm = hashlib.md5(payload).hexdigest()
m_flag = hashlib.md5(payload, usedforsecurity=False).hexdigest()
out('usedforsecurity_false_returns_identical_md5_hex', m_norm == m_flag)

# 3. PBKDF2 and scrypt key derivation
salt = b'fixed-salt-16bytes'
k1 = hashlib.pbkdf2_hmac('sha256', b'correct-horse-battery', salt, 10000)
k1_again = hashlib.pbkdf2_hmac('sha256', b'correct-horse-battery', salt, 10000)
k2_salt = hashlib.pbkdf2_hmac('sha256', b'correct-horse-battery', b'other-salt-16byte', 10000)
k_short = hashlib.pbkdf2_hmac('sha256', b'correct-horse-battery', salt, 10000, dklen=16)
out('pbkdf2_sha256_default_dklen_bytes', len(k1))
out('pbkdf2_sha256_repeat_deterministic', k1 == k1_again)
out('pbkdf2_different_salt_differs', k1 != k2_salt)
out('pbkdf2_custom_dklen_16_truncates_length', len(k_short) == 16 and k1[:16] == k_short)

s1 = hashlib.scrypt(b'password-pw', salt=b'scrypt-salt-16', n=1024, r=8, p=1, dklen=32)
s2 = hashlib.scrypt(b'password-pw', salt=b'scrypt-salt-16', n=1024, r=8, p=1, dklen=32)
out('scrypt_deterministic_32_byte_key', len(s1) == 32 and s1 == s2)

# Invalid scrypt n not power of two raises ValueError
try:
    hashlib.scrypt(b'pw', salt=b'12345678', n=1000, r=8, p=1, dklen=32)
    n_err = 'no_error'
except Exception as e:
    n_err = type(e).__name__
out('scrypt_non_power_of_two_n_error_type', n_err)

# 4. SHAKE XOF variable-length output and prefix property
sh = hashlib.shake_128(b'shake-input')
d16_a = sh.hexdigest(16)
d16_b = sh.hexdigest(16)
d32 = sh.hexdigest(32)
out('shake128_digest_call_repeatable_same_prefix', d16_a == d16_b)
out('shake128_16_hex_is_prefix_of_32_hex_output', d32.startswith(d16_a))
out('shake128_hexdigest_16_char_count', len(d16_a))

# 5. copy() branches hash state independently (streaming checkpoint verification)
h = hashlib.sha256()
h.update(b'common-prefix-data|')
h_copy = h.copy()
h.update(b'branch-A-payload')
h_copy.update(b'branch-B-payload')
out('hash_state_copy_branches_match_independent_hashes',
    h.hexdigest() == hashlib.sha256(b'common-prefix-data|branch-A-payload').hexdigest()
    and h_copy.hexdigest() == hashlib.sha256(b'common-prefix-data|branch-B-payload').hexdigest())

# 6. Parallel hashing with ThreadPoolExecutor matches sequential digests
chunks = [payload[i:i + 10000] for i in range(0, len(payload), 10000)]
seq_hex = [hashlib.sha256(c).hexdigest() for c in chunks]
with ThreadPoolExecutor(max_workers=4) as ex:
    par_hex = list(ex.map(lambda c: hashlib.sha256(c).hexdigest(), chunks))
out('thread_pool_parallel_chunk_hashes_match_sequential', par_hex == seq_hex and len(par_hex) == 10)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
file_digest_after_seek_100_equals_tail_slice_digest=true
file_digest_after_seek_100_differs_from_whole_file_digest=true
file_digest_leaves_file_pointer_at_eof=true
file_digest_works_on_non_seekable_readinto_stream=true
bytesio_after_seek6_hashes_whole_buffer_not_tail=true
bytesio_after_file_digest_tell_position_still_6=true
file_digest_default_bufsize_param_value=262144
file_digest_accepts_callable_constructor_too=true
usedforsecurity_false_returns_identical_md5_hex=true
pbkdf2_sha256_default_dklen_bytes=32
pbkdf2_sha256_repeat_deterministic=true
pbkdf2_different_salt_differs=true
pbkdf2_custom_dklen_16_truncates_length=true
scrypt_deterministic_32_byte_key=true
scrypt_non_power_of_two_n_error_type=ValueError
shake128_digest_call_repeatable_same_prefix=true
shake128_16_hex_is_prefix_of_32_hex_output=true
shake128_hexdigest_16_char_count=32
hash_state_copy_branches_match_independent_hashes=true
thread_pool_parallel_chunk_hashes_match_sequential=true
```


文件指针位置这组实验揭示了 `file_digest` 的两副面孔，做文件哈希工具时一定要知道。对普通磁盘二进制文件（`open(p, 'rb')`）：
- 先 `f.seek(100)` 把指针拨到第 100 字节处，再调用 `hashlib.file_digest(f, 'sha256')`，得到的摘要与切片 `payload[100:]` 的 SHA256 **完全一致**（`file_digest_after_seek_100_equals_tail_slice_digest=true`），而与完整文件的摘要不同（`file_digest_after_seek_100_differs_from_whole_file_digest=true`）——证明它确实从当前文件位置开始往后算，不会自动 rewind！
- 计算结束后文件指针停在了文件末尾 EOF（`pos_after == len(payload)`，`file_digest_leaves_file_pointer_at_eof=true`）。所以如果你想先读文件头元信息再算整个文件的哈希，中间一定要 `f.seek(0)` 复位！

但是对内存字节流 `io.BytesIO`，行为完全反转：我们执行 `bio = io.BytesIO(b'0123456789abcdef'); bio.seek(6)` 后调用 `hashlib.file_digest(bio, 'sha256')`——结果竟然等于**从头开始全部 16 个字节 `'0123456789abcdef'`** 的摘要，而不是第 6 字节之后的尾部切片摘要（`bytesio_after_seek6_hashes_whole_buffer_not_tail=true`），而且调用完之后 `bio.tell()` 依然停在 `6` 不动（`bytesio_after_file_digest_tell_position_still_6=true`）！原因在 CPython 标准库 `hashlib.py` 源码里一目了然：`file_digest` 先检查 `hasattr(fileobj, "getbuffer")`，对 `BytesIO` 直接调用 `getbuffer()` 零拷贝拿到**整个底层字节视图**交给 `digestobj.update(...)`，绕过了正常的 `readinto` 文件指针读取路径。所以在单元测试里用 `BytesIO` 模拟文件测哈希逻辑时，别假设它和磁盘文件的 `seek` 语义一致。

其他 `file_digest` 用法细节：
- 内部复用的读取缓冲区默认大小是 `2**18` = **262144 字节（256 KiB）**（`file_digest_default_bufsize_param_value=262144`），完全不需要你自己操心分块。
- 第二个参数 `digest` 不仅可以传字符串算法名（如 `'sha256'`），也可以直接传哈希构造器可调用对象 `hashlib.sha256`：实测传入 `hashlib.file_digest(f, hashlib.sha256)` 结果与字符串方式一致（`file_digest_accepts_callable_constructor_too=true`）。
- 只要自定义流实现了 `readinto(b)` 和 `readable() == True`（哪怕明确不支持 `seek` 的非阻塞管道/自定义流），`file_digest` 也能正常循环读完（`file_digest_works_on_non_seekable_readinto_stream=true`）——因为它内部用的是 `readinto` 而不是 `read`，只要求对象是可读二进制流即可（非阻塞流读到暂时无数据返回 None 时会抛 `BlockingIOError`）。

算法与密钥派生方面：
- usedforsecurity=False：在非 FIPS 机器上传这个参数算出的 MD5 与直接 `hashlib.md5()` 完全一致（`usedforsecurity_false_returns_identical_md5_hex=true`）。这个参数的意义在于应对开启了 FIPS 140 模式的服务器（那里 OpenSSL 默认禁用 MD5/SHA1），做非安全用途的缓存去重指纹时可加 usedforsecurity=False 避免被拒。
- PBKDF2-HMAC-SHA256（`hashlib.pbkdf2_hmac`）：默认 `dklen`（输出密钥长度）为 SHA256 的 **32 字节**（`pbkdf2_sha256_default_dklen_bytes=32`），同参数重复计算完全确定（`pbkdf2_sha256_repeat_deterministic=true`），换盐后结果不同（`pbkdf2_different_salt_differs=true`），显式传 dklen=16 得到 16 字节且正好是原 32 字节结果的前半段（`pbkdf2_custom_dklen_16_truncates_length=true`）。密码存储迭代次数建议按 OWASP 当前标准用几十万次量级，别用本文测试的小 1 万次。
- `scrypt`（`hashlib.scrypt(password, salt=..., n=..., r=..., p=...)`）：相同参数输出 32 字节且可复现（`scrypt_deterministic_32_byte_key=true`），但 `n` 必须是**大于 1 的 2 的幂**——传 n=1000（不是 2 的幂）直接抛 `ValueError`（`scrypt_non_power_of_two_n_error_type=ValueError`）。
- SHAKE-128 属于可扩展输出函数（XOF）：`hexdigest(n)` 参数 `n` 的单位是**字节数**——调用 `.hexdigest(16)` 返回的是 **32 个**十六进制字符（`shake128_hexdigest_16_char_count=32`），不是 16 个！同一个哈希对象上连续调两次 `.hexdigest(16)` 返回完全相同的摘要（`shake128_digest_call_repeatable_same_prefix=true`），且 16 字节输出正好是 32 字节输出的前半截前缀（`shake128_16_hex_is_prefix_of_32_hex_output=true`）——这意味着你可以先输出 16 字节短哈希做快速比对，需要更高防碰撞强度时再取更长的前缀而不用重算底层状态。

最后两项高级技巧也很稳：
1. `.copy()` 哈希状态快照分叉：把公共前缀（比如文件头或共同请求头）先 update 进 `h`，然后 `h_copy = h.copy()` 复制状态，两个对象分别 update 不同的分支载荷——最终算出的摘要分别等于各自独立完整消息的 sha256（`hash_state_copy_branches_match_independent_hashes=true`）。在下载/上传流式处理中如果很多文件共享同一个大前缀（例如 tar 包内文件、分片协议头），用 `copy()` 可以避免重复哈希公共前缀。
2. 多线程分块并行：把 10 个数据块交给 `ThreadPoolExecutor` 并发调用 `hashlib.sha256(c).hexdigest()`，返回顺序与 `map` 输入顺序一一对应且和顺序计算结果逐项相等（`thread_pool_parallel_chunk_hashes_match_sequential=true`）。注意 OpenSSL 哈希底层计算会释放 GIL，分块独立哈希并行在多核上能吃到 CPU 红利（但单块更新同一个哈希对象的场景必须顺序喂数据，不可并发往同一个 `h` 调 `update`）。


## 注意事项与适用边界

- `hashlib.file_digest` 是 Python 3.11 才新增的函数；在 Python 3.10 及更早版本调用会报 `AttributeError`，兼容旧版本项目请保留分块 `f.read` 循环作为回退方案。
- `file_digest` 默认读取缓冲区约 256 KiB，对于普通 NAS/SSD 文件效率很好；不要传不可读或文本模式打开的文件句柄，必须二进制模式 'rb' 打开，否则报 ValueError。
- SHA256/SHA512 适用于完整性校验和数字签名，但若用于密码哈希存储必须配合慢速密钥派生函数（PBKDF2/scrypt/Argon2）而非裸快速哈希。
- 对同一个 hash 对象并发调用 `.update()` 不是线程安全的（数据更新顺序会交错导致结果不可预期）；并行加速只适用于各线程独立计算不同块/不同文件的哈希，或者先算分块再按序合并逻辑。

