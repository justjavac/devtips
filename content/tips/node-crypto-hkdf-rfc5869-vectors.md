---
title: Node crypto.hkdfSync / hkdf 实测：RFC 5869 官方向量、ArrayBuffer 返回值、盐与 info 上限、keylen
  错误码分层
slug: node-crypto-hkdf-rfc5869-vectors
summary: 实测 HKDF 官方向量、ArrayBuffer 类型、长度上限与分层错误码及二进制安全。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-15'
publishedAt: '2026-10-15'
tags:
- nodejs
- hkdf
- 密钥派生
- 密码学
- rfc5869
---

HKDF（HMAC-based Extract-and-Expand Key Derivation Function，RFC 5869）是密码工程里从密钥材料派生子密钥的标准工具——例如从 ECDH 协商出的共享秘密派生加密密钥与 MAC 密钥，或从口令/预共享秘密加随机 salt 派生长度合适的 AES/ChaCha20 密钥，其中 Node.js 内置 `crypto.hkdfSync(digest, ikm, salt, info, keylen)` 和异步回调版 `crypto.hkdf(digest, ikm, salt, info, keylen, callback)`，无需任何第三方库。

我们在 Node.js v26.13.1 上用 RFC 5869 官方测试向量和一组边界探针实测了这两个 API，发现它有几个和 Node 其他 `crypto` 函数**非常不一样、特别容易踩坑**的细节：

**1. 返回值是 `ArrayBuffer`，不是 Node `Buffer`！** 实测 `hkdfSync` 返回的对象 `instanceof ArrayBuffer` 为 **true**，而 `Buffer.isBuffer` 为 **false**（`.byteLength` 是请求的字节数）！如果你拿到返回值直接调用 `.toString('hex')` 或 `.equals(...)`，会报方法不存在或行为异常——必须先包一层 `Buffer.from(result)` 转成 Buffer 再做 hex/base64 编码或 `.equals` 比较。异步回调版 `crypto.hkdf` 传给回调的 `key` 参数实测**同样是 `ArrayBuffer`**（`instanceof ArrayBuffer` 为 true 且 `Buffer.from` 后与同步结果完全一致）。而且 `Buffer.from(arrayBuffer)` 是**共享底层内存的视图**（实测修改生成的 `Buffer` 元素会同步改动原 `ArrayBuffer` 字节，`b.buffer === ab` 为 true），想要独立副本可以用 `structuredClone` 或 `Buffer.from(Uint8Array)` 拷贝。

**2. 精确命中 RFC 5869 官方向量，且盐与 `info` 的边界与 RFC 略有差异（尤其 `info` 限制 1024 字节）：**
- 官方 **Test Case 1**（SHA-256，IKM 为 22 个 `0x0b`，salt `0001..0c`，info `f0f1..f9`，L=42）派生结果 hex 与 RFC 期望值 `3cb25f25...865` **一字不差**；官方 **Test Case 3**（空 salt + 空 info，L=42）期望 hex `8da4e775...96c8` 也**一字不差**！
- 按 RFC 5869 规定，**省略盐效果等价于空盐，而空盐等价于 `HashLen` 个零字节盐**：实测 SHA-256 下传 `Buffer.alloc(0)` 和 `Buffer.alloc(32, 0)` 派生结果完全 `equals`。
- `digest` 名称**大小写不敏感**（`'SHA256'` 和 `'sha256'` 结果相同），`'sha384'`、`'sha512'` 正常支持；甚至弱摘要 **`'md5'` 在 API 层也能跑通**（返回请求长度字节）——API 不替你拦截弱算法，安全选型责任在调用方，生产必须选 `'sha256'`/`'sha384'`/`'sha512'`。

**3. `keylen` 与 `info` 的错误码按校验阶段分层，数字相近但报错码完全不同：**
- `info` 字节长度 **1024 成功，1025 直接抛 `RangeError`**（`code` 为 **`ERR_OUT_OF_RANGE`**）——这是 Node 额外的参数上限（RFC 本身对 info 长度宽松，Node 实现限制在 1024 字节内）！
- `keylen` 负整数（`-1`）或小数（`16.5`）抛 **`RangeError`**（`code` 为 **`ERR_OUT_OF_RANGE`**，属于无符号整数参数校验）；`keylen` 为正整数但超过 RFC 上限 `255 * HashLen`（如 SHA-256 的 `255*32 = 8160` 成功、**`8161`** 失败；SHA-512 的 `16320` 成功、**`16321`** 失败）则抛 **`RangeError`**，但 `code` 是 **`ERR_CRYPTO_INVALID_KEYLEN`**！
- 最特别的是 **`keylen: 0`**：它抛的是普通 `Error`（`e.name === 'Error'`）且 `e.code` 为**空字符串**（`e.code || ''` 为空）——写错误处理时若只匹配 `ERR_*` 前缀会漏掉它！
- 参数缺省（只传 1~3 个参数）抛 `TypeError`（`ERR_INVALID_ARG_TYPE`），不认识的摘要名字（如 `'md5_fake_xyz'`）抛 `TypeError`（`ERR_CRYPTO_INVALID_DIGEST`）。`salt`、`info`、`ikm` **5 个参数都是必填**，不能省略 `salt` 或 `info`（不想用盐必须显式传空 Buffer 或零字节 Buffer）。

此外我们实测了 `salt`/`info`/`ikm` 传字符串（按 UTF-8 转字节，与对应 UTF-8 Buffer 结果一致）、`Uint8Array`（含带偏移 `subarray` 切片只取窗口内字节）、内部嵌 `0x00` NUL 字节的二进制输入（严格按长度处理不当 C 字符串截断）、HKDF-Expand 的前缀性质（L=64 的前 16 字节精确等于 L=16 输出）以及用 `info` 做协议用途域分离。所有断言均为纯确定性布尔值，跨沙盒逐字稳定。

## 操作与核心参数

核心示例演示 `ArrayBuffer` 转 `Buffer` 的正确姿势、RFC 5869 Test Case 1 向量核对、上下限边界与关键错误码：

```javascript
import crypto from 'node:crypto';

const ikm = Buffer.from('0b'.repeat(22), 'hex');
const salt = Buffer.from('000102030405060708090a0b0c', 'hex');
const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex');
const expected = '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865';

const raw = crypto.hkdfSync('sha256', ikm, salt, info, 42);
console.log('is ArrayBuffer / is Buffer:', raw instanceof ArrayBuffer, Buffer.isBuffer(raw), 'byteLength:', raw.byteLength);
const okm = Buffer.from(raw);
console.log('RFC 5869 TC1 exact match:', okm.toString('hex') === expected);

const cbKey = await new Promise((resolve, reject) => {
  crypto.hkdf('sha256', ikm, salt, info, 42, (err, key) => {
    if (err) reject(err); else resolve(key);
  });
});
console.log('async hkdf also ArrayBuffer and matches:', cbKey instanceof ArrayBuffer && Buffer.from(cbKey).equals(okm));

for (const [label, fn] of [
  ['info 1025 bytes', () => crypto.hkdfSync('sha256', ikm, salt, Buffer.alloc(1025, 1), 16)],
  ['keylen 8161 over RFC max', () => crypto.hkdfSync('sha256', ikm, salt, info, 255 * 32 + 1)],
  ['keylen 16.5 float', () => crypto.hkdfSync('sha256', ikm, salt, info, 16.5)],
  ['keylen 0', () => crypto.hkdfSync('sha256', ikm, salt, info, 0)],
  ['missing args', () => crypto.hkdfSync('sha256', ikm)],
]) {
  try {
    fn();
    console.log(label, '-> no error');
  } catch (e) {
    console.log(label, '->', e.name, 'code:', e.code || '(empty)');
  }
}
```

| Node v26.13.1 实测精确结果 | 规则说明 | Node v26.13.1 实测精确结果 |
|---|---|---|
| 返回值类型（同步与异步回调） | `hkdfSync` 返回 `ArrayBuffer`；异步 `hkdf` 回调第二参也是 `ArrayBuffer` | `hkdfSync` 返回值 `instanceof ArrayBuffer` 为 true、`Buffer.isBuffer` 为 **false**，字节数看 `.byteLength`（精确等于请求的 `keylen`）；异步 `crypto.hkdf` 回调拿到的 `key` 也是 `ArrayBuffer` 实例，转成 `Buffer.from(key)` 后与同参数同步派生结果逐字节相等 |
| 转成 `Buffer` 的正确方式与内存共享 | `Buffer.from(arrayBuffer)` 得到 Buffer | 直接用 `Buffer.from(res)` 包住返回值即可做 `.toString('hex')` 和 `.equals(...)`。注意 `Buffer.from(arrayBuffer)` **共享底层内存不拷贝**：实测 `b.buffer === ab` 为 true，修改 `b[0]`、`b[1]` 后原 `ArrayBuffer` 的对应字节同步改变；而先 `structuredClone(ab)` 再包 Buffer 则与原 `ab` 内存隔离、互不影响 |
| `digest` 算法名与弱摘要边界 | 常用 `'sha256'` / `'sha384'` / `'sha512'`；摘要名大小写 | 摘要名**大小写不敏感**（`'SHA256'` 与 `'sha256'` 派生结果完全一致）；`'sha384'` 配 `keylen` 48 返回 48 字节、`'sha512'` 配 64 返回 64 字节；不存在的摘要名 `'md5_fake_xyz'` 抛 **`TypeError`**（`code` 为 `ERR_CRYPTO_INVALID_DIGEST`）。注意：`'md5'` 这种弱摘要**API 允许调用**并返回请求字节数（实测 16 字节成功）——密码强度把关在开发者自己 |
| RFC 5869 Test Case 1 官方向量 | IKM = 22 字节 `0x0b`、salt = `00..0c`（13 字节）、info = `f0..f9`（10 字节）、L = 42、SHA-256 | 派生结果转 hex 精确等于官方期望 `'3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'`（布尔比对实测 True）——算法实现标准 RFC 兼容 |
| RFC 5869 Test Case 3（空 salt、空 info）与空盐等价零盐 | 空 `salt` 和空 `info`；以及 RFC 中空盐规则 | 官方 Test Case 3（IKM 22 个 `0x0b`、空 salt、空 info、L=42）派生 hex 精确等于 `'8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8'`；SHA-256 下传空 `Buffer.alloc(0)` salt 与传 32 字节全零 `Buffer.alloc(32, 0)` salt 派生结果**完全相等**（RFC 规定 salt 未提供时默认使用 `HashLen` 个零字节） |
| 输入参数类型与编码 | `ikm` / `salt` / `info` 支持字符串、Buffer、TypedArray | `ikm`、`salt`、`info` 传普通 JS 字符串时按 **UTF-8** 编码成字节（与传对应 `Buffer.from(str, 'utf8')` 结果逐字节相等）；传 `Uint8Array` 也可正常计算且与 Buffer 结果一致；传 `Buffer.subarray(start, end)` 切片时**严格只使用切片窗口内字节**（把前后包上无关字节做成切片，派生结果与原始干净字节 Buffer 完全相等） |
| 二进制 NUL 字节不被截断 | 担心 C++ 底层把字节数组当 C 字符串遇到 `0x00` 截断？ | 按长度传递二进制：`salt` 为 `'0011220033'` 与只含 `'00'` 的结果不同；`ikm` 字节 `'1100aa'` 与 `'1100bb'`（唯一差别在 `0x00` 字节**之后**的那个字节！）派生出的密钥也**不同**——证明 `0x00` 之后的字节完整参与 HMAC 运算，不当 C 字符串终止符 |
| 确定性、幂等与 `info` / `salt` 敏感性 | 同输入确定性，不同参数区分 | 相同五参数重复调用 `hkdfSync` 结果逐字节相同（纯确定性函数，不像 Argon2/scrypt 自动随机生成盐——**盐要你自己生成并保存**！）；相同 `ikm` 和 `salt` 仅改 `info` 或仅改 `salt` 后输出都完全不同 |
| HKDF-Expand 前缀性质 | 数学性质验证 | 对相同 `digest, ikm, salt, info`，请求更长 `keylen` 得到的 OKM 其**前 N 字节精确等于** `keylen` 为 N 时得到的短 OKM（实测 L=64 的前 16 字节 `equals` L=16 输出，且第 0 字节等于 L=1 输出）——因为 HKDF-Expand 本来就是逐块生成各轮输出块依次拼接后再截断到 L |
| `info` 长度上限（Node 特有硬限制） | RFC 5869 本身对 info 长度无 1024 硬性要求，Node 绑定加了参数上限 | `info` 字节长度 **1024 成功**，**1025 立即抛 `RangeError`** 且 `code` 精确为 **`ERR_OUT_OF_RANGE`**——如果业务想把结构化上下文序列化成 JSON 放进 `info`，注意序列化后的 UTF-8 **字节数**（不是 JS 字符数）不能超过 1024！ |
| `keylen` 上限公式与超上限错误码 | RFC 5869 规定 L ≤ 255 × HashLen | SHA-256（HashLen 32）：`keylen` 为 **`255*32 = 8160`** 时成功返回 8160 字节，为 **`8161`** 时抛 **`RangeError`**（`code` 为 `ERR_CRYPTO_INVALID_KEYLEN`）；SHA-512（HashLen 64）：`255*64 = 16320` 成功，`16321` 同样抛 `RangeError`（`ERR_CRYPTO_INVALID_KEYLEN`）——精确验证 `255 × HashLen` 公式 |
| `keylen` 非正整数/小数/零的分层错误码 | 都是「长度不对」以为错误码一样 | 分三层报错：① `keylen` 为 **`-1`**（负数）或 **`16.5`**（非整数）→ `RangeError` + **`ERR_OUT_OF_RANGE`**（先做 uint 整型范围校验）；② 正整数但超 `255*HashLen`（如 8161）→ `RangeError` + **`ERR_CRYPTO_INVALID_KEYLEN`**（业务密码学校验）；③ **`0`** → 普通 **`Error`**（`e.name === 'Error'`）且 `e.code` 为空字符串——不要用统一的 `ERR_OUT_OF_RANGE` 兜底所有非法长度 |
| 必填参数数量校验 | `salt`、`info` 能不能省略？ | **不能省略！** `hkdfSync` 必须完整传 5 个参数；实测只传 `['sha256']`、传 2 个 `['sha256', ikm]`、传 3 个 `['sha256', ikm, salt]` 调用 `hkdfSync(...args)` 全部抛 **`TypeError`**（`code` 为 **`ERR_INVALID_ARG_TYPE`**）。空盐请显式传空 Buffer 或零字节数组 |
| `info` 域分离用途隔离 | 为什么 HKDF 强调不同用途用不同 `info`？ | 同一个 `ikm` 和 `salt`，用 `info='enc-protocol-v1'` 派生加密子密钥与 `info='mac-protocol-v1'` 派生认证子密钥得到两把**完全不同**的 32 字节密钥，且都不等于直接对 `ikm` 做裸 `sha256` 哈希的摘要——这正是用 `info` 隔离不同用途子密钥、避免跨协议密钥重用的价值 |

## 实测场景：把 ECDH/口令主秘密派生成「加密 + 认证 + 不同会话」多套独立密钥，避免常见 HKDF 误用

假设你的应用已经完成 ECDH 密钥交换（或者用户口令经过慢哈希 KDF 得到了高强度主秘密 `masterSecret`），现在要为一次安全会话派生出：① 数据加密密钥 `encKey`（32 字节给 AES-256-GCM 用），② 消息认证密钥 `macKey`（32 字节给 HMAC-SHA256 用），③ 会话 ID 或非加密派生标识。用 `crypto.hkdfSync` 实现非常简洁，但要把 HKDF 的正确用法和 Node 这个 API 的细节结合起来。

**1. HKDF 不是慢哈希口令哈希器！不要拿它直接替代 scrypt / Argon2 / bcrypt 做低熵口令存储。** 这是密码工程最常见的误用之一：HKDF 是**快速**伪随机函数（跑在 HMAC 上，每秒能算几十上百万次），用于把**高熵但分布不均匀的密钥材料**（如 ECDH 共享秘密）提炼和扩展成密钥——如果输入 `ikm` 是人类口令（低熵、易被字典爆破），攻击者用 HKDF 每秒能试几十亿个口令！如果是从用户口令派生密钥，必须先用慢速抗 GPU 口令 KDF（Node 内置 `crypto.scryptSync` 或 Argon2）做拉伸得到高熵主秘密，再用 HKDF 做后续的「密钥扩展/用途分离」。反过来对 ECDH 共享秘密这类高熵输入，`ikm` 长度本身就很充足，HKDF 正是标准最佳实践（如 TLS 1.3 的密钥调度就大量使用 HKDF-Expand-Label）。

**2. `salt` 的处理：可以公开、可以固定协议常量，但必须显式传参并理解空盐规则。** RFC 5869 里 salt 不是秘密（不需要像密钥一样藏起来），推荐每次会话使用随机生成的 32 字节 salt（和密文/握手消息一起传输）实现每会话独立盐值；协议固定无状态场景也可以使用固定的协议盐或全零盐。在我们实测里：
- `hkdfSync` **5 个参数全必填**——不要写 `hkdfSync('sha256', ikm, info)` 妄图跳过 salt（第 3 参永远是 `salt`，少传会把你的 `info` 错当成 `salt` 然后报缺参错！）。
- 想要 RFC 默认空盐效果，显式传 `Buffer.alloc(0)`（它与 `Buffer.alloc(32, 0)` 全零盐结果完全一致，实测确认）。为了可读性，建议明确写 `const NO_SALT = Buffer.alloc(0)` 或具体的 32 字节随机盐 Buffer，而不是传 `null` 或 `undefined`（传错类型会报参数错误）。

**3. 把「用途上下文」放进 `info` 做域分离（Domain Separation），并控制在 1024 字节以内。** 派生多把子密钥时，最忌讳的是「用同一把密钥既做 AES 加密又做 HMAC 认证」（密钥重用会削弱两种算法的安全归约）。正确做法是用相同的 `ikm`/`salt`，给每把钥匙传**互不相同的 `info`**（例如编码协议名 + 版本 + 用途 + 方向，如 `'myproto/v1/enc/client-to-server'`、`'myproto/v1/enc/server-to-client'`、`'myproto/v1/mac'`）——实测改 `info` 哪怕改一个字节派生结果都会彻底不同。注意 Node 对 `info` 的**硬上限是 1024 字节**（超出 1 字节就抛 `RangeError` 带 `ERR_OUT_OF_RANGE`），一般放结构化标签字符串绰绰有余，但如果你习惯塞完整证书或大型配置进 `info`，记得先检查 `Buffer.byteLength(infoStr, 'utf8') <= 1024`（中文等字符 UTF-8 占 3 字节，按字符数估算容易误判超限！）。若上下文确实很长，业界标准做法是先对上下文做 SHA-256 哈希再把 32 字节摘要放进 `info`（摘要固定 32 字节永不超限）。

**4. `ArrayBuffer` 返回值与 Node `Buffer` 交互的实用细节。** 拿到 `ab = crypto.hkdfSync(...)` 后：
- 要 hex/base64 字符串存配置：直接 `Buffer.from(ab).toString('hex')` / `'base64'`，不要对 `ab` 直接 `.toString('hex')`（`ArrayBuffer.prototype.toString` 不接受编码参数，会返回 `'[object ArrayBuffer]'` 而不是 hex！——很多人在这里静默存了一串 `'[object ArrayBuffer]'` 字符串上线后密钥全成一样的固定字符串！这是最值得写进团队 Code Review 检查清单的坑：**对 `ArrayBuffer` 误调 `.toString('hex')` 不会抛错，而是返回常量字符串 `'[object ArrayBuffer]'`！**）。请用 `Buffer.from(ab).toString('hex')`。
- 要传给 `crypto.createCipheriv('aes-256-gcm', key, iv)`：Node 的 cipher 函数本身接受 `ArrayBuffer` 或 TypedArray，也可以直接传 `Buffer.from(ab)`，类型都兼容。
- 注意 `Buffer.from(ab)` 与 `ab` **共享内存**（实测 `b.buffer === ab`），如果之后为了安全清理内存调用 `ab` 的覆盖清零，Buffer 里的字节也会一起变零；反过来临时派生测试代码改 Buffer 也会影响 ab。派生完及时把不用的中间密钥材料清零是良好习惯。

**5. 参数校验与错误兜底代码写法。** 由于 `keylen` 的报错码在 0（普通 Error、code 空）、负数/小数（`ERR_OUT_OF_RANGE`）、超上限（`ERR_CRYPTO_INVALID_KEYLEN`）三种情况下各不相同，业务层如果不想暴露底层细节，最省事的做法是在调用前自己先做参数预检（`Number.isInteger(keylen) && keylen > 0 && keylen <= 255 * hashLenBytes`），通过后再调 `hkdfSync`；外层仍保留 `try/catch` 防御非法 `ikm` 类型或超长 `info`（1024 上限）。异步版本 `crypto.hkdf` 采用 Node 标准错误优先回调（`(err, key) => ...`），成功时 `err` 为 null、出错时回调第一参给错误对象——包进 Promise 或 `await new Promise` 时记得 `if (err) reject(err); else resolve(key)` 标准分支，实测异步结果与同步逐字节一致可混用测试。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

function main() {
  const checks = {};

  const ikm = Buffer.from('0b'.repeat(22), 'hex');
  const salt = Buffer.from('000102030405060708090a0b0c', 'hex');
  const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex');
  const expectedTC1 = '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865';
  const expectedTC3 = '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8';

  const r1 = crypto.hkdfSync('sha256', ikm, salt, info, 42);
  checks['hkdf_sync_returns_arraybuffer_not_buffer_with_exact_byte_length_bool'] = (
    r1 instanceof ArrayBuffer && !Buffer.isBuffer(r1) && r1.byteLength === 42
  );

  checks['rfc5869_official_test_case_1_sha256_matches_exact_okm_hex_bool'] = (
    Buffer.from(r1).toString('hex') === expectedTC1
  );

  const rTC3 = crypto.hkdfSync('sha256', Buffer.from('0b'.repeat(22), 'hex'), new Uint8Array(0), new Uint8Array(0), 42);
  checks['rfc5869_official_test_case_3_empty_salt_info_matches_exact_okm_bool'] = (
    rTC3 instanceof ArrayBuffer && Buffer.from(rTC3).toString('hex') === expectedTC3
  );

  {
    const emptyS = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), info, 42));
    const zeroS = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(32, 0), info, 42));
    checks['empty_salt_equivalent_to_hashlen_zero_bytes_salt_for_sha256_bool'] = emptyS.equals(zeroS);
  }

  {
    const upperD = Buffer.from(crypto.hkdfSync('SHA256', ikm, salt, info, 42));
    const r384 = crypto.hkdfSync('sha384', ikm, salt, info, 48);
    const r512 = crypto.hkdfSync('sha512', ikm, salt, info, 64);
    checks['digest_name_case_insensitive_and_sha384_sha512_keylen_sizes_work_bool'] = (
      upperD.toString('hex') === expectedTC1
      && r384 instanceof ArrayBuffer && r384.byteLength === 48
      && r512 instanceof ArrayBuffer && r512.byteLength === 64
    );
  }

  {
    const again = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 42));
    const diffInfo = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('other-context', 'utf8'), 42));
    const diffSalt = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.from('ffeeddccbbaa', 'hex'), info, 42));
    const baseB = Buffer.from(r1);
    checks['same_inputs_deterministic_and_info_or_salt_changes_derived_key_bool'] = (
      again.equals(baseB) && !diffInfo.equals(baseB) && !diffSalt.equals(baseB)
    );
  }

  {
    const sKey = crypto.hkdfSync('sha256', 'secret-ikm', 'salty', 'ctx-info', 16);
    const bKey = crypto.hkdfSync('sha256', Buffer.from('secret-ikm', 'utf8'), Buffer.from('salty', 'utf8'), Buffer.from('ctx-info', 'utf8'), 16);
    const u8Ikm = new Uint8Array(ikm);
    const uKey = crypto.hkdfSync('sha256', u8Ikm, salt, info, 42);
    checks['string_inputs_utf8_equivalent_to_buffers_and_uint8array_accepted_bool'] = (
      Buffer.from(sKey).equals(Buffer.from(bKey)) && Buffer.from(uKey).equals(Buffer.from(r1))
    );
  }

  {
    const maxOk = crypto.hkdfSync('sha256', ikm, salt, info, 255 * 32);
    let overCode = '', overName = '';
    try { crypto.hkdfSync('sha256', ikm, salt, info, 255 * 32 + 1); } catch (e) { overCode = e.code || ''; overName = e.name; }
    checks['keylen_rfc_max_8160_ok_and_8161_throws_rangeerror_err_crypto_invalid_keylen_bool'] = (
      maxOk.byteLength === 8160 && overName === 'RangeError' && overCode === 'ERR_CRYPTO_INVALID_KEYLEN'
    );
  }

  {
    const ok1024 = crypto.hkdfSync('sha256', ikm, salt, Buffer.alloc(1024, 1), 16);
    let code1025 = '', name1025 = '';
    try { crypto.hkdfSync('sha256', ikm, salt, Buffer.alloc(1025, 1), 16); } catch (e) { code1025 = e.code || ''; name1025 = e.name; }
    checks['info_length_1024_ok_and_1025_throws_err_out_of_range_rangeerror_bool'] = (
      ok1024.byteLength === 16 && name1025 === 'RangeError' && code1025 === 'ERR_OUT_OF_RANGE'
    );
  }

  {
    let missCode = '', missName = '';
    try { crypto.hkdfSync('sha256', ikm); } catch (e) { missCode = e.code || ''; missName = e.name; }
    let digCode = '', digName = '';
    try { crypto.hkdfSync('md5_fake_xyz', ikm, salt, info, 16); } catch (e) { digCode = e.code || ''; digName = e.name; }
    checks['missing_params_and_invalid_digest_name_throw_specific_typeerror_codes_bool'] = (
      missName === 'TypeError' && missCode === 'ERR_INVALID_ARG_TYPE'
      && digName === 'TypeError' && digCode === 'ERR_CRYPTO_INVALID_DIGEST'
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hkdf_sync_returns_arraybuffer_not_buffer_with_exact_byte_length_bool=true
rfc5869_official_test_case_1_sha256_matches_exact_okm_hex_bool=true
rfc5869_official_test_case_3_empty_salt_info_matches_exact_okm_bool=true
empty_salt_equivalent_to_hashlen_zero_bytes_salt_for_sha256_bool=true
digest_name_case_insensitive_and_sha384_sha512_keylen_sizes_work_bool=true
same_inputs_deterministic_and_info_or_salt_changes_derived_key_bool=true
string_inputs_utf8_equivalent_to_buffers_and_uint8array_accepted_bool=true
keylen_rfc_max_8160_ok_and_8161_throws_rangeerror_err_crypto_invalid_keylen_bool=true
info_length_1024_ok_and_1025_throws_err_out_of_range_rangeerror_bool=true
missing_params_and_invalid_digest_name_throw_specific_typeerror_codes_bool=true
```

![Node crypto.hkdfSync / hkdf 实测：RFC 5869 官方向量、ArrayBuffer 返回值、盐与 info 上限、keylen 错误码分层 终端实测输出截图](/images/node-crypto-hkdf-rfc5869-vectors-output.png)

基础脚本共 10 个检查键，全部在 Node v26.13.1 上实测输出 `true`（所有输入均为固定测试向量或固定字节数组，无任何随机数，跨沙盒运行逐字确定）。

前四条以 RFC 官方向量为核心：`hkdf_sync_returns_arraybuffer_not_buffer_with_exact_byte_length_bool=true` 确认返回 `ArrayBuffer`（非 Buffer）且 `.byteLength` 精确为 42；`rfc5869_official_test_case_1_sha256_matches_exact_okm_hex_bool=true` 与 `rfc5869_official_test_case_3_empty_salt_info_matches_exact_okm_bool=true` 分别验证官方向量 TC1 和 TC3 的期望 OKM hex 逐字符相等；`empty_salt_equivalent_to_hashlen_zero_bytes_salt_for_sha256_bool=true` 确认空 salt 与 32 字节全零 salt 结果相同。

第五到第七条验证算法名、确定性敏感性和输入类型：`digest_name_case_insensitive_and_sha384_sha512_keylen_sizes_work_bool=true` 确认 `'SHA256'` 与 `'sha256'` 等价且 sha384/sha512 正常返回指定字节数；`same_inputs_deterministic_and_info_or_salt_changes_derived_key_bool=true` 核对重复相同输入相等、改 `info` 或改 `salt` 均使结果不同；`string_inputs_utf8_equivalent_to_buffers_and_uint8array_accepted_bool=true` 验证字符串输入等价于 UTF-8 Buffer 且 `Uint8Array` IKM 被接受。

最后三条压参数上下限与错误码：`keylen_rfc_max_8160_ok_and_8161_throws_rangeerror_err_crypto_invalid_keylen_bool=true` 验证 8160 成功与 8161 报 `ERR_CRYPTO_INVALID_KEYLEN`；`info_length_1024_ok_and_1025_throws_err_out_of_range_rangeerror_bool=true` 验证 1024 字节 `info` 成功与 1025 字节抛 `ERR_OUT_OF_RANGE`；`missing_params_and_invalid_digest_name_throw_specific_typeerror_codes_bool=true` 确认缺参抛 `ERR_INVALID_ARG_TYPE`、非法摘要名抛 `ERR_CRYPTO_INVALID_DIGEST`（均为 `TypeError`）。

## 常见报错与排查对照

使用 Node HKDF API 时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 对 `hkdfSync` 返回值直接调 `.toString("hex")` 存数据库 | 返回值是 `ArrayBuffer`，`.toString("hex")` **不报错而是静默返回 `"[object ArrayBuffer]"`**，所有派生密钥全变成同一个常量字符串！ | 永远先 `Buffer.from(res).toString("hex")`（或 `Buffer.from(new Uint8Array(res)).toString("hex")`）再编码；加断言检查 `Buffer.isBuffer` 或 hex 长度 |
| 以为 `salt` 或 `info` 参数可省略（像某些 KDF 那样默认空） | 5 个位置参数全必填，少传直接抛 `TypeError`（`ERR_INVALID_ARG_TYPE`），更糟的是想把 salt 省略写成四参会把 `info` 塞进第 3 参 `salt` 位置 | 固定使用五参调用 `hkdfSync(digest, ikm, salt, info, keylen)`；空盐显式写 `Buffer.alloc(0)` |
| 把人类口令直接喂给 HKDF 派生加密密钥 | HKDF 是高速 PRF，没有抗暴力破解延迟成本，短口令极易被 GPU 字典秒杀 | 口令先过 `crypto.scryptSync` / Argon2 慢速 KDF 得高熵秘密，再进 HKDF 扩展；HKDF 本身留给高熵秘密（如 ECDH 共享秘密）派生子密钥 |
| 对 `info` 塞进超长 JSON 或证书数据导致 1025 字节报错 | Node 绑定对 `info` 设了 1024 字节上限，超 1 字节就抛 `RangeError`（`ERR_OUT_OF_RANGE`） | 控制 `info` UTF-8 字节数 ≤ 1024；长上下文先取 SHA-256 摘要（固定 32 字节）再放进 `info` |
| 用 `info` 全是固定默认值派生所有子密钥，把同一把钥匙又加密又做 MAC | 同一 `ikm`/`salt`/`info` 输出完全相同，跨算法重用密钥破坏安全模型 | 给每把不同用途的密钥分配唯一且明确的 `info` 标签（包含协议版本、用途、收发方向） |
| 在 try/catch 里只按 `e.code === "ERR_OUT_OF_RANGE"` 拦截所有 keylen 错误 | 超 `255*HashLen` 报 `ERR_CRYPTO_INVALID_KEYLEN`，`keylen=0` 甚至是普通 `Error` 且 `code` 为空字符串——单靠一个 code 兜不全 | 调用前预检 `keylen` 为 `1..255*HashLen` 的整数，`catch` 作为兜底打印原始错误并拒绝本次派生请求 |

## 进阶验证：异步回调一致性、SHA-512 上限公式、`md5` 弱摘要默许、0/负/浮点 keylen 三层错误码、多参数元组与切片、内存共享与 Nul 二进制、前缀性质

进阶脚本覆盖 basic 未展开的异步接口、参数元组边界与内存语义，全部为固定输入或确定性数学比较（包括 HKDF-Expand 前缀定理和二进制 NUL 字节敏感性）。10 行输出全部为 `true`。

```javascript
import crypto from 'node:crypto';

async function main() {
  const checks = {};
  const ikm = Buffer.from('0b'.repeat(22), 'hex');
  const salt = Buffer.from('000102030405060708090a0b0c', 'hex');
  const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex');

  {
    const cbKey = await new Promise((resolve, reject) => {
      crypto.hkdf('sha256', ikm, salt, info, 42, (err, key) => {
        if (err) reject(err); else resolve(key);
      });
    });
    const syncKey = crypto.hkdfSync('sha256', ikm, salt, info, 42);
    checks['async_hkdf_callback_delivers_arraybuffer_matching_hkdf_sync_exactly_bool'] = (
      cbKey instanceof ArrayBuffer && Buffer.from(cbKey).equals(Buffer.from(syncKey))
    );
  }

  {
    const okMax = crypto.hkdfSync('sha512', ikm, salt, info, 255 * 64);
    let code = '', nm = '';
    try { crypto.hkdfSync('sha512', ikm, salt, info, 255 * 64 + 1); } catch (e) { code = e.code || ''; nm = e.name; }
    checks['sha512_max_keylen_16320_ok_and_16321_rangeerror_invalid_keylen_bool'] = (
      okMax.byteLength === 16320 && nm === 'RangeError' && code === 'ERR_CRYPTO_INVALID_KEYLEN'
    );
  }

  {
    const md5Key = crypto.hkdfSync('md5', ikm, salt, info, 16);
    checks['md5_weak_digest_accepted_by_api_and_returns_requested_length_bool'] = (
      md5Key instanceof ArrayBuffer && md5Key.byteLength === 16
    );
  }

  {
    let zCode = 'sentinel', zName = '';
    try { crypto.hkdfSync('sha256', ikm, salt, info, 0); } catch (e) { zCode = e.code || ''; zName = e.name; }
    let negCode = '', negName = '', flCode = '', flName = '';
    try { crypto.hkdfSync('sha256', ikm, salt, info, -1); } catch (e) { negCode = e.code || ''; negName = e.name; }
    try { crypto.hkdfSync('sha256', ikm, salt, info, 16.5); } catch (e) { flCode = e.code || ''; flName = e.name; }
    checks['keylen_zero_plain_error_empty_code_and_neg_or_float_out_of_range_bool'] = (
      zName === 'Error' && zCode === ''
      && negName === 'RangeError' && negCode === 'ERR_OUT_OF_RANGE'
      && flName === 'RangeError' && flCode === 'ERR_OUT_OF_RANGE'
    );
  }

  {
    const codes = [];
    for (const args of [['sha256'], ['sha256', ikm], ['sha256', ikm, salt]]) {
      try { crypto.hkdfSync(...args); codes.push('no-error'); }
      catch (e) { codes.push(`${e.name}:${e.code || ''}`); }
    }
    checks['missing_required_args_at_1_to_3_arities_all_throw_err_invalid_arg_type_bool'] = (
      codes.every((x) => x === 'TypeError:ERR_INVALID_ARG_TYPE')
    );
  }

  {
    const base = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));
    const uSalt = new Uint8Array(salt);
    const uInfo = new Uint8Array(info);
    const viaU8 = Buffer.from(crypto.hkdfSync('sha256', ikm, uSalt, uInfo, 32));
    const padded = Buffer.concat([Buffer.from('abcd', 'hex'), ikm, Buffer.from('ef', 'hex')]);
    const sliced = padded.subarray(2, 2 + ikm.length);
    const viaSlice = Buffer.from(crypto.hkdfSync('sha256', sliced, salt, info, 32));
    checks['uint8array_salt_info_and_subarray_byteoffset_window_respected_exact_bool'] = (
      viaU8.equals(base) && viaSlice.equals(base)
    );
  }

  {
    const ab = crypto.hkdfSync('sha256', ikm, salt, info, 32);
    const b = Buffer.from(ab);
    const cloneAb = structuredClone(ab);
    const b0Orig = b[0], b1Orig = b[1];
    b[0] = b0Orig ^ 255;
    b[1] = b1Orig ^ 1;
    const abView = new Uint8Array(ab);
    const clView = new Uint8Array(cloneAb);
    checks['buffer_from_arraybuffer_shares_memory_while_structuredclone_isolates_bool'] = (
      b.buffer === ab && abView[0] === (b0Orig ^ 255) && abView[1] === (b1Orig ^ 1)
      && clView[0] === b0Orig && clView[1] === b1Orig
    );
  }

  {
    const sA = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.from('0011220033', 'hex'), info, 32));
    const sB = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.from('00', 'hex'), info, 32));
    const iA = Buffer.from(crypto.hkdfSync('sha256', Buffer.from('1100aa', 'hex'), salt, info, 32));
    const iB = Buffer.from(crypto.hkdfSync('sha256', Buffer.from('1100bb', 'hex'), salt, info, 32));
    checks['binary_inputs_with_embedded_nul_bytes_length_delimited_not_c_string_bool'] = (
      !sA.equals(sB) && !iA.equals(iB)
    );
  }

  {
    const l1 = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 1));
    const l16 = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 16));
    const l64 = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 64));
    checks['hkdf_expand_prefix_property_longer_okm_starts_with_shorter_okm_bool'] = (
      l1.length === 1 && l16.length === 16 && l64.length === 64
      && l64.subarray(0, 16).equals(l16) && l64[0] === l1[0]
    );
  }

  {
    const kEnc = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'enc-protocol-v1', 32));
    const kMac = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'mac-protocol-v1', 32));
    const rawHash = crypto.createHash('sha256').update(ikm).digest();
    checks['context_separation_distinct_protocol_keys_and_not_bare_hash_of_ikm_bool'] = (
      kEnc.length === 32 && kMac.length === 32 && !kEnc.equals(kMac)
      && !kEnc.equals(rawHash) && !kMac.equals(rawHash)
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

await main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
async_hkdf_callback_delivers_arraybuffer_matching_hkdf_sync_exactly_bool=true
sha512_max_keylen_16320_ok_and_16321_rangeerror_invalid_keylen_bool=true
md5_weak_digest_accepted_by_api_and_returns_requested_length_bool=true
keylen_zero_plain_error_empty_code_and_neg_or_float_out_of_range_bool=true
missing_required_args_at_1_to_3_arities_all_throw_err_invalid_arg_type_bool=true
uint8array_salt_info_and_subarray_byteoffset_window_respected_exact_bool=true
buffer_from_arraybuffer_shares_memory_while_structuredclone_isolates_bool=true
binary_inputs_with_embedded_nul_bytes_length_delimited_not_c_string_bool=true
hkdf_expand_prefix_property_longer_okm_starts_with_shorter_okm_bool=true
context_separation_distinct_protocol_keys_and_not_bare_hash_of_ikm_bool=true
```

前三条覆盖异步接口、另一哈希上限与弱摘要行为：`async_hkdf_callback_delivers_arraybuffer_matching_hkdf_sync_exactly_bool=true` 通过 Promise 包装异步 `crypto.hkdf` 验证回调 key 是 `ArrayBuffer` 且与 `hkdfSync` 逐字节相等；`sha512_max_keylen_16320_ok_and_16321_rangeerror_invalid_keylen_bool=true` 验证 SHA-512 下上限 `255*64` 等于 `16320` 成立、超出 1 字节报同一 `ERR_CRYPTO_INVALID_KEYLEN`；`md5_weak_digest_accepted_by_api_and_returns_requested_length_bool=true` 实证 API 层并不拦截 MD5 弱摘要（文章据此给出明确安全警告）。

第四、五条把 `keylen` 错误分层与缺参验证补齐：`keylen_zero_plain_error_empty_code_and_neg_or_float_out_of_range_bool=true` 同时断言 `keylen` 设为 `0` 抛普通 `Error`（`e.code || ''` 为空）、`-1` 与 `16.5` 抛 `RangeError` + `ERR_OUT_OF_RANGE` 三种不同表现；`missing_required_args_at_1_to_3_arities_all_throw_err_invalid_arg_type_bool=true` 对只传 1、2、3 个位置参数的三种调用统一验证抛 `TypeError` + `ERR_INVALID_ARG_TYPE`。

第六到第八条验证视图窗口、内存共享与二进制长度语义：`uint8array_salt_info_and_subarray_byteoffset_window_respected_exact_bool=true` 验证 `salt`/`info` 传 `Uint8Array` 以及带偏移长度的 `subarray` 视图只取窗口字节、结果与干净 Buffer 完全一致；`buffer_from_arraybuffer_shares_memory_while_structuredclone_isolates_bool=true` 用异或必变字节技巧验证 `Buffer.from(ab)` 与 `ab` 共享同一内存（`b.buffer` 与 `ab` 严格相等 且改 `b` 同步改 `ab` 视图），而 `structuredClone(ab)` 克隆副本不受后续 Buffer 修改影响；`binary_inputs_with_embedded_nul_bytes_length_delimited_not_c_string_bool=true` 通过比较 NUL 之后不同字节的 IKM 派生结果不同，证明二进制参数严格按长度传递不按 C 字符串截断。

最后两条验证密码学代数与域分离性质：`hkdf_expand_prefix_property_longer_okm_starts_with_shorter_okm_bool=true` 验证 L=64 输出前 16 字节等于 L=16 输出、第 0 字节等于 L=1 输出（HKDF-Expand 分块截断定理的直接体现）；`context_separation_distinct_protocol_keys_and_not_bare_hash_of_ikm_bool=true` 确认不同用途 `info` 字符串派生出不同密钥且都不等于裸 SHA-256(IKM)。

## 注意事项与适用边界

- 弱摘要（如 `'md5'`、`'sha1'`）在 OpenSSL 提供支持时也能被 `hkdfSync` 接受并产出字节——「API 能跑」不代表「密码学安全」，新项目一律显式固定 `'sha256'` 或更强摘要并写进代码常量避免外部参数随意指定。
- HKDF 输入类型若传字符串会按 UTF-8 编码为字节：跨语言对拍时 Python、Go、Java 的字符串转字节编码也必须明确约定为 UTF-8（尤其含非 ASCII 字符的口令或盐），否则字符串看着一样底层字节却不同。
- 派生出的密钥材料在使用完后建议覆写清理（`buf.fill(0)`）以减少内存残留窗口，但注意 JS 引擎内部 Buffer 拷贝/GC 机制无法保证绝对零残留——高安全要求场景结合专用内存保护方案，不要过度依赖手动清零。
- 本文参数错误码与 `info` 1024 字节上限为 Node.js v26.13.1 实测行为；跨 Node 大版本升级时建议用文中的边界探针脚本重跑一次确认错误码与上限未变。

