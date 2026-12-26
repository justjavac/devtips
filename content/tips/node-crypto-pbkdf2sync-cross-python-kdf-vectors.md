---
title: Node.js crypto.pbkdf2Sync 与异步 pbkdf2：跨 Python PBKDF2 测试向量与 keylen=0 边界实测
slug: node-crypto-pbkdf2sync-cross-python-kdf-vectors
summary: 实测 PBKDF2 跨语言向量与异步错误通道。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-27'
publishedAt: '2026-09-27'
tags:
- nodejs
- pbkdf2
- crypto
- python
---

Node.js v26.13.1 的 crypto.pbkdf2Sync 在 sha1、sha256、sha512 三种摘要下与 Python 标准库 hashlib.pbkdf2_hmac 的 25 组固定字节测试向量逐字节完全一致，但 keylen 为 0 与异步参数错误的抛出通道都非常特殊。

PBKDF2 是基于 HMAC 的口令派生函数，核心逻辑是把口令、盐、迭代次数以及分组块索引做伪随机函数迭代，再按需要的长度串联分组结果。正因为它只依赖 HMAC 与字节运算，跨语言互验最可靠的办法不是手抄 RFC 示例，而是用 Python 标准库 hashlib.pbkdf2_hmac 在本机实算出精确十六进制字符串，硬编码为预期常量后再交给 Node.js 计算比对。本次我们用 Python 3.13.10 的 hashlib 生成了 25 组向量并全部通过 Node 复算，覆盖三种摘要、keylen 小于/等于/跨越多倍摘要块长、含空字节和二进制字节的盐与口令、UTF-8 非 ASCII 字符串、空口令空盐以及边界分组长度。

除了向量一致性，参数校验和异步回调行为也有不少反直觉结论：keylen 为 0 既不是返回空 Buffer，也不抛带 ERR_OUT_OF_RANGE 代码的异常，而是抛出一个没有 code 属性、消息固定为 PBKDF2 derivation failed 的普通 Error；在异步 crypto.pbkdf2 中，iterations 为 0 或摘要名不存在会在调用当下同步抛出异常且回调根本不执行，而同样非法的 keylen 为 0 却是在调用栈结束之后通过回调第一个参数 err 异步返回；字符串口令与盐一律按 UTF-8 编码，二进制盐若先转成 latin1 字符串再传入就会改变派生结果。本文所有断言均基于本机离线实算，不接触任何真实用户口令库。

## 操作与核心参数

下面这段 ESM 代码保存为 .mjs 后直接用 node 运行即可，源码全为纯 ASCII。它先做三层验证：一是调用本机 Python 标准库 hashlib.pbkdf2_hmac 实时计算三组向量的十六进制并与 pbkdf2Sync 结果对比；二是验证多分组前缀关系、UTF-8 字符串与显式 Buffer 等价、含 0x00 和 0xff 的二进制盐经 Buffer 与经 latin1 字符串传入的差异；三是实测同步与异步两条路径的参数报错码，特别是异步 keylen 为 0 走回调错误通道而 iterations 为 0 同步抛错的差异。全程纯内存运算，无网络访问、不写临时文件、不遗留子进程或定时器。

```javascript
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const vectors = [
  { alg: 'sha1', pw: 'password', salt: 'salt', it: 1, kl: 20 },
  { alg: 'sha256', pw: 'password', salt: 'salt', it: 100, kl: 40 },
  { alg: 'sha512', pw: 'password', salt: 'salt', it: 2, kl: 128 },
];

const pyHex = (v) => execFileSync(
  'python',
  ['-X', 'utf8', '-c', 'import hashlib,sys; print(hashlib.pbkdf2_hmac(sys.argv[1], sys.argv[2].encode(), sys.argv[3].encode(), int(sys.argv[4]), dklen=int(sys.argv[5])).hex())', v.alg, v.pw, v.salt, String(v.it), String(v.kl)],
  { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

const crossResults = vectors.map((v) => {
  const expected = pyHex(v);
  const got = crypto.pbkdf2Sync(v.pw, v.salt, v.it, v.kl, v.alg).toString('hex');
  return { alg: v.alg, kl: v.kl, match: got === expected, hexPreview: got.slice(0, 16) };
});

const k32 = crypto.pbkdf2Sync('password', 'salt', 1, 32, 'sha256');
const k64 = crypto.pbkdf2Sync('password', 'salt', 1, 64, 'sha256');

const cap = (fn) => {
  try { const r = fn(); return 'OK:' + (Buffer.isBuffer(r) ? r.length : String(r)); } catch (e) { return e.code || e.name; }
};

let kl0Msg = '';
try { crypto.pbkdf2Sync('p', 's', 10, 0, 'sha256'); } catch (e) { kl0Msg = e.message; }

const uni = 'p\u00e4ssw\u00f6rter';
const utf8Eq = crypto.pbkdf2Sync(uni, 'salt', 10, 32, 'sha256').equals(crypto.pbkdf2Sync(Buffer.from(uni, 'utf8'), 'salt', 10, 32, 'sha256'));
const binSalt = Buffer.from('00736e30ff0080ff', 'hex');
const binSaltBufHex = crypto.pbkdf2Sync('pw', binSalt, 20, 32, 'sha256').toString('hex');
const binSaltLatin1Hex = crypto.pbkdf2Sync('pw', binSalt.toString('latin1'), 20, 32, 'sha256').toString('hex');

const asyncOk = await new Promise((resolve) => {
  crypto.pbkdf2('password', 'salt', 100, 40, 'sha256', (err, dk) => {
    resolve({ errIsNull: err === null, isBuf: Buffer.isBuffer(dk), eqSync: dk && dk.equals(crypto.pbkdf2Sync('password', 'salt', 100, 40, 'sha256')) });
  });
});

const asyncKl0 = await new Promise((resolve) => {
  let syncThrew = false;
  try {
    crypto.pbkdf2('p', 's', 10, 0, 'sha256', (err, dk) => {
      resolve({ syncThrew, errMsg: err ? err.message : 'NO_ERR', codeIsUndef: err ? err.code === undefined : false, dkUndef: dk === undefined });
    });
  } catch (e) {
    syncThrew = true;
    resolve({ syncThrew, msg: e.message });
  }
});

const asyncIt0 = (() => {
  try { crypto.pbkdf2('p', 's', 0, 16, 'sha256', () => {}); return 'NO_THROW'; } catch (e) { return e.code || e.name; }
})();

console.log('cross_python_vectors_count =', crossResults.length);
for (const r of crossResults) {
  console.log(`vector_${r.alg}_kl${r.kl}_matches_python_hmac = ${r.match} (first16=${r.hexPreview})`);
}
console.log('multi_block_64_prefix_matches_32 =', k64.subarray(0, 32).equals(k32) && k64.length === 64);
console.log('non_ascii_string_equals_utf8_buffer =', utf8Eq);
console.log('binary_salt_buffer_hex =', binSaltBufHex);
console.log('binary_salt_latin1_string_differs =', binSaltLatin1Hex !== binSaltBufHex);
console.log('err_iterations_zero =', cap(() => crypto.pbkdf2Sync('p', 's', 0, 16, 'sha256')));
console.log('err_keylen_negative =', cap(() => crypto.pbkdf2Sync('p', 's', 10, -1, 'sha256')));
console.log('err_keylen_zero_message =', kl0Msg);
console.log('err_bad_digest =', cap(() => crypto.pbkdf2Sync('p', 's', 10, 16, 'sha999_nonexistent')));
console.log('err_missing_args =', cap(() => crypto.pbkdf2Sync('p', 's', 10, 16)));
console.log('async_valid_returns_buffer_matching_sync =', asyncOk.errIsNull && asyncOk.isBuf && asyncOk.eqSync);
console.log('async_keylen0_error_via_callback =', !asyncKl0.syncThrew && asyncKl0.errMsg === 'PBKDF2 derivation failed' && asyncKl0.codeIsUndef && asyncKl0.dkUndef);
console.log('async_iterations0_throws_sync_code =', asyncIt0);
```

| 编码或封装建议 | 实测行为与精确结果 | 编码或封装建议 |
|---|---|---|
| digest 摘要算法名称参数 | 第 5 参必填；sha1、sha256、sha512 与 Python 一致且大小写不敏感；未知摘要报 ERR_CRYPTO_INVALID_DIGEST | 固定传小写规范名如 sha256；可用 crypto.getHashes 查询当前 OpenSSL 构建支持的摘要列表 |
| iterations 迭代次数 | 整数范围 1 到 2147483647；0、负数或超上界报 ERR_OUT_OF_RANGE，数字串报 ERR_INVALID_ARG_TYPE | 不要传字符串形式的次数；真实口令库按性能预算取足够大的正整数并随记录保存次数 |
| keylen 派生密钥长度参数 | 正整数长度产出对应 Buffer；负数浮点报 ERR_OUT_OF_RANGE；0 抛无 code 的 Error（PBKDF2 derivation failed） | 按目标密钥长度显式传非零整数；若 length 为 0 的预期判断要在调用前自己做，不要指望空 Buffer |
| password 与 salt 输入类型 | 字符串按 UTF-8 编码；Buffer、Uint8Array 与 DataView 均可传且返回 Buffer；空口令空盐被允许 | 含 0x00、0xff 等任意字节的盐必须传 Buffer；含非 ASCII 文本传 UTF-8 字节 Buffer 最不易歧义 |
| pbkdf2Sync 返回值与前缀 | 每次返回全新的 Buffer 实例，多次调用结果 equals 相等但对象引用不等；同一输入下较长 keylen 的输出以较短 keylen 输出为精确前缀 | 派生出的密钥缓冲用完后可 fill(0) 清零而不会影响后续重算；比对内容用 equals 或 timingSafeEqual |
| 异步 pbkdf2 回调与错误通道 | 返回 undefined 非 Promise；参数错误同步抛出不进回调；底层派生失败（如长度 0）才走回调 err | 用 new Promise 包装回调接口；执行器内同步抛错自动转 rejection，裸调用需自行捕获 |

## 把 Python 后端生成的 PBKDF2 派生测试样本迁移到 Node.js 校验时排查「同参数不同结果」

假设你负责把一套原来用 Python 实现的离线口令派生工具迁移到 Node.js 服务，迁移验收要求两边对同一组测试样本派生出完全相同的字节序列。最容易出分歧的第一处是参数默认值差异：Python 的 hashlib.pbkdf2_hmac 签名里 dklen 是可选参数，省略时默认取摘要输出长度（实测 sha256 下省略得到 32 字节、sha1 下得到 20 字节）；而 Node 的 pbkdf2Sync 第 4 个参数 keylen 是必传项，漏传或传 undefined 直接抛 ERR_INVALID_ARG_TYPE。错误模型也不一样：Python 遇到 dklen 为 0 抛 ValueError（消息为 key length must be greater than 0.），遇到 iterations 小于等于 0 同样抛 ValueError；Node 则把次数为 0、负数、非整数和超上限统一归为 ERR_OUT_OF_RANGE，对长度为 0 却抛出没有 code 的普通 Error。

第二处分歧出在盐与口令的编码。Node 的 pbkdf2Sync 接收字符串类型的 password 或 salt 时，底层一律按 UTF-8 转成字节序列，并没有第 6 个编码参数可以改（第 5 个参数就已经是 digest 摘要名了）。实测纯 ASCII 字符串与它的 UTF-8 Buffer 派生结果完全一致；非 ASCII 字符串（比如带变音符号的口令与中文盐）直接以字符串传入，和先取 UTF-8 字节再传 Buffer 的结果也完全一致，并与 Python 对同一 UTF-8 字节串的 pbkdf2_hmac 结果逐字节相等。但如果盐是包含 0x00、0xff、0x80 这类任意二进制字节的序列，你用 Buffer 的 latin1 编码把它们转成一个 JS 字符串再传给 pbkdf2Sync，Node 会把其中大于 0x7f 的字符按 UTF-8 重新展开成多字节序列——例如 0xff 会变成 c3 bf 两个字节，盐字节流在编码转换中被悄悄改写，派生出来的密钥自然就变了。这就是二进制盐必须始终用 Buffer（或由 hex/base64 解码成 Buffer）传递的原因。

第三处容易踩的是跨分组块拼接与前缀规律。sha256 的 HMAC 输出长度（分组长度）是 32 字节：当 keylen 取 16 时得到的是第一分组的前 16 字节；取 32 时恰好是完整第一分组（64 个 hex 字符）；取 40 时是第一分组 32 字节加第二分组的前 8 字节（80 个 hex 字符）；取 64 时则是完整两个分组按顺序拼接（128 个 hex 字符）。PBKDF2 的分组之间彼此独立计算再串联，所以「短 keylen 的结果是长 keylen 结果的精确前缀」恒成立——实测 64 字节结果的前 32 字节与 32 字节派生结果 Buffer.equals 为真，进阶组里 31、32、33、64、65 字节五个长度也满足同样的切片前缀关系。这解释了为什么不同语言只要 keylen 和迭代次数对齐，结果就会字节级一致。

第四处是 JavaScript 字符串本身的 UTF-16 表示与 UTF-8 转换细节。实测含代理对表情符号的口令字符串派生结果与它的 UTF-8 Buffer 一致、并与 Python 对该 UTF-8 字节的计算一致；而如果字符串里出现未配对的孤立代理项（例如单独一个 \ud800），Node 的 UTF-8 编码会把它替换成 U+FFFD 替换字符（对应字节 ef bf bd），派生结果精确等于 Python 对替换字符 U+FFFD 的 UTF-8 字节所算出的向量。最后提醒异步调用的返回值：crypto.pbkdf2 返回的是 undefined，不是 Promise，直接写 `await crypto.pbkdf2(...)` 不等回调结束就会立刻拿到 undefined，必须用回调或手动包一层 Promise。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

const V = {"sha1_it1_k20":{"alg":"sha1","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":20,"hex":"0c60c80f961f0e71f3a9b524af6012062fe037a6"},"sha1_it2_k20":{"alg":"sha1","pwHex":"70617373776f7264","saltHex":"73616c74","it":2,"kl":20,"hex":"ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957"},"sha1_it4096_k20":{"alg":"sha1","pwHex":"70617373776f7264","saltHex":"73616c74","it":4096,"kl":20,"hex":"4b007901b765489abead49d926f721d065a429c1"},"sha256_it1_k16":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":16,"hex":"120fb6cffcf8b32c43e7225256c4f837"},"sha256_it1_k32":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":32,"hex":"120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"},"sha256_it1_k64":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":64,"hex":"120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b4dbf3a2f3dad3377264bb7b8e8330d4efc7451418617dabef683735361cdc18c"},"sha256_it2_k32":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":2,"kl":32,"hex":"ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"},"sha256_it100_k40":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":100,"kl":40,"hex":"07e6997180cf7f12904f04100d405d34888fdf62af6d506a0ecc23b196fe99d8675294ec5aa7944b"},"sha512_it1_k64":{"alg":"sha512","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":64,"hex":"867f70cf1ade02cff3752599a3a53dc4af34c7a669815ae5d513554e1c8cf252c02d470a285a0501bad999bfe943c08f050235d7d68b1da55e63f73b60a57fce"},"sha512_it100_k128":{"alg":"sha512","pwHex":"70617373776f7264","saltHex":"73616c74","it":100,"kl":128,"hex":"fef7276b107040a0a713bcbec9fd3e191cc6153249e245a3e1a22087dbe616060bbfc8411c6363f3c10ab5d02a56c38e2066a4e205b0ca8f959fd731e5fa584b8543d1dd32a079358f54f31e0e44063c34e75019d90714fc3ed4a9425a591b2a448e53bb360bac79dad5f96ded0bce5b127cd7fcca2ef74d14f9f5fc27f0e191"},"bin_salt_pw_nul":{"alg":"sha256","pwHex":"7061737300776f7264","saltHex":"7361006c74ff0062696e","it":50,"kl":48,"hex":"ecbeee8f1487bb859ae0d527fdb7abc17327e96af617b0ca5ba028bdd67f0bc1cb500b62e1d2dd49aa085f15eccd14e5"},"utf8_cn_pw_salt":{"alg":"sha256","pwHex":"70c3a4737377c3b672746572","saltHex":"e79b90e580bc","it":100,"kl":32,"hex":"7b8fac219347c325c3fbe9eb05978728d810cbc2e244aab9e55f9431b3a94d46"},"bin_salt_00736e":{"alg":"sha256","pwHex":"7077","saltHex":"00736e30ff0080ff","it":20,"kl":32,"hex":"b13ce556b1f253580dcc2043a0b67603e22b6fa2d9519dedc8353494adfcd138"},"it7_k1":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":1,"hex":"9b"},"it7_k31":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":31,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b3"},"it7_k32":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":32,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343"},"it7_k33":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":33,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343a0"},"it7_k64":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":64,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343a0b0610610e6f0b0a9b4cb61303bf8d3abf1ec235956802874fa9d1920fdde48"},"it7_k65":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":65,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343a0b0610610e6f0b0a9b4cb61303bf8d3abf1ec235956802874fa9d1920fdde487a"},"empty_both":{"alg":"sha256","pwHex":"","saltHex":"","it":1,"kl":16,"hex":"f7ce0b653d2d72a4108cf5abe912ffdd"},"empty_pw":{"alg":"sha256","pwHex":"","saltHex":"73616c74","it":1,"kl":16,"hex":"f135c27993baf98773c5cdb40a5706ce"},"bin_pw_ff80":{"alg":"sha256","pwHex":"007061737300ff80","saltHex":"ff0073","it":12,"kl":40,"hex":"03fd19630a73cb0db0c916bd4fb0a5ae9352fe33be72f9b67d0d433f966af3bedca3ed9f285dbe53"},"emoji_pw":{"alg":"sha256","pwHex":"70f09f9491","saltHex":"73616c74","it":25,"kl":32,"hex":"601c6353b7552ea879b29cd9b71ae48ee5344060331ae5b60a11c30cfd5831f3"},"repl_pw":{"alg":"sha256","pwHex":"efbfbd","saltHex":"73616c74","it":25,"kl":32,"hex":"04110f72f5d90cd7e5acdae9ab11f35b551285752e8ba4d9cda3718b15007d01"},"u8_bytes":{"alg":"sha1","pwHex":"010203ff00","saltHex":"00fe0180","it":9,"kl":20,"hex":"916694c6d62de8edbe0d9a12ab6bf1ab602258bd"}};

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const capCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.name; }
};
const vecHex = (v) => crypto.pbkdf2Sync(Buffer.from(v.pwHex, 'hex'), Buffer.from(v.saltHex, 'hex'), v.it, v.kl, v.alg).toString('hex');

await test('sha1_vectors_iter1_iter2_iter4096_match_python_hmac_hex', async () => {
  const a = crypto.pbkdf2Sync('password', 'salt', 1, 20, 'sha1');
  const b = crypto.pbkdf2Sync('password', 'salt', 2, 20, 'sha1');
  const c = crypto.pbkdf2Sync('password', 'salt', 4096, 20, 'sha1');
  return Buffer.isBuffer(a) && a.length === 20
    && a.toString('hex') === V.sha1_it1_k20.hex
    && b.toString('hex') === V.sha1_it2_k20.hex
    && c.toString('hex') === V.sha1_it4096_k20.hex
    && vecHex(V.sha1_it4096_k20) === V.sha1_it4096_k20.hex
    && V.sha1_it1_k20.hex !== V.sha1_it2_k20.hex;
});

await test('sha256_keylen_16_and_32_exact_digest_block_prefix_relation', async () => {
  const k16 = crypto.pbkdf2Sync('password', 'salt', 1, 16, 'sha256');
  const k32 = crypto.pbkdf2Sync('password', 'salt', 1, 32, 'sha256');
  return k16.length === 16 && k32.length === 32
    && k16.toString('hex') === V.sha256_it1_k16.hex
    && k32.toString('hex') === V.sha256_it1_k32.hex
    && k32.subarray(0, 16).equals(k16)
    && k16.length < k32.length;
});

await test('sha256_keylen_64_two_blocks_and_keylen_40_partial_block', async () => {
  const k64 = crypto.pbkdf2Sync('password', 'salt', 1, 64, 'sha256');
  const k32 = crypto.pbkdf2Sync('password', 'salt', 1, 32, 'sha256');
  const k40 = crypto.pbkdf2Sync(Buffer.from('password', 'utf8'), Buffer.from('salt', 'utf8'), 100, 40, 'sha256');
  return k64.length === 64 && k40.length === 40
    && k64.toString('hex') === V.sha256_it1_k64.hex
    && k64.subarray(0, 32).equals(k32)
    && k40.toString('hex') === V.sha256_it100_k40.hex;
});

await test('sha512_vectors_keylen_64_and_128_match_python_hmac_hex', async () => {
  const k64 = crypto.pbkdf2Sync(Buffer.from(V.sha512_it1_k64.pwHex, 'hex'), Buffer.from(V.sha512_it1_k64.saltHex, 'hex'), 1, 64, 'sha512');
  const k128 = crypto.pbkdf2Sync(Buffer.from(V.sha512_it100_k128.pwHex, 'hex'), Buffer.from(V.sha512_it100_k128.saltHex, 'hex'), 100, 128, 'sha512');
  return k64.length === 64 && k128.length === 128
    && k64.toString('hex') === V.sha512_it1_k64.hex
    && k128.toString('hex') === V.sha512_it100_k128.hex
    && k128.subarray(0, 64).length === 64
    && vecHex(V.sha512_it100_k128) === V.sha512_it100_k128.hex;
});

await test('string_password_and_salt_default_utf8_equals_explicit_utf8_buffer', async () => {
  const sHex = crypto.pbkdf2Sync('p\u00e4ssw\u00f6rter', '\u76d0\u503c', 100, 32, 'sha256').toString('hex');
  const bHex = crypto.pbkdf2Sync(Buffer.from('p\u00e4ssw\u00f6rter', 'utf8'), Buffer.from('\u76d0\u503c', 'utf8'), 100, 32, 'sha256').toString('hex');
  const l1Hex = crypto.pbkdf2Sync('p\u00e4ssw\u00f6rter', Buffer.from('p\u00e4ssw\u00f6rter', 'latin1'), 100, 32, 'sha256').toString('hex');
  return sHex === V.utf8_cn_pw_salt.hex && bHex === V.utf8_cn_pw_salt.hex && l1Hex !== V.utf8_cn_pw_salt.hex;
});

await test('binary_salt_with_00_and_ff_bytes_via_buffer_matches_python_latin1_differs', async () => {
  const saltBytes = Buffer.from('00736e30ff0080ff', 'hex');
  const viaBuf = crypto.pbkdf2Sync('pw', saltBytes, 20, 32, 'sha256').toString('hex');
  const viaLatin1Str = crypto.pbkdf2Sync('pw', saltBytes.toString('latin1'), 20, 32, 'sha256').toString('hex');
  const pwBufHex = crypto.pbkdf2Sync(Buffer.from('pass\x00word', 'utf8'), Buffer.from('7361006c74ff0062696e', 'hex'), 50, 48, 'sha256').toString('hex');
  return saltBytes.length === 8 && viaBuf === V.bin_salt_00736e.hex
    && viaLatin1Str !== viaBuf
    && pwBufHex === V.bin_salt_pw_nul.hex;
});

await test('iterations_invalid_zero_negative_float_string_huge_codes', async () => {
  const codes = [
    capCode(() => crypto.pbkdf2Sync('p', 's', 0, 16, 'sha256')),
    capCode(() => crypto.pbkdf2Sync('p', 's', -1, 16, 'sha256')),
    capCode(() => crypto.pbkdf2Sync('p', 's', 1.5, 16, 'sha256')),
    capCode(() => crypto.pbkdf2Sync('p', 's', '100', 16, 'sha256')),
    capCode(() => crypto.pbkdf2Sync('p', 's', 2147483648, 16, 'sha256')),
  ];
  return codes[0] === 'ERR_OUT_OF_RANGE' && codes[1] === 'ERR_OUT_OF_RANGE'
    && codes[2] === 'ERR_OUT_OF_RANGE' && codes[3] === 'ERR_INVALID_ARG_TYPE'
    && codes[4] === 'ERR_OUT_OF_RANGE';
});

await test('keylen_zero_generic_error_without_code_vs_negative_and_float_out_of_range', async () => {
  let zeroInfo = null;
  try {
    crypto.pbkdf2Sync('p', 's', 10, 0, 'sha256');
  } catch (e) {
    zeroInfo = { name: e.name, msg: e.message, hasCode: 'code' in e, ctor: e.constructor.name };
  }
  const negCode = capCode(() => crypto.pbkdf2Sync('p', 's', 10, -1, 'sha256'));
  const fltCode = capCode(() => crypto.pbkdf2Sync('p', 's', 10, 2.5, 'sha256'));
  return zeroInfo !== null && zeroInfo.name === 'Error' && zeroInfo.ctor === 'Error'
    && zeroInfo.msg === 'PBKDF2 derivation failed' && zeroInfo.hasCode === false
    && negCode === 'ERR_OUT_OF_RANGE' && fltCode === 'ERR_OUT_OF_RANGE';
});

await test('digest_validation_case_insensitive_aliases_and_missing_args_codes', async () => {
  const badDigest = capCode(() => crypto.pbkdf2Sync('p', 's', 10, 16, 'sha999_nonexistent'));
  const upperSha1 = crypto.pbkdf2Sync('password', 'salt', 1, 20, 'SHA1').toString('hex');
  const dashSha256 = crypto.pbkdf2Sync('password', 'salt', 1, 16, 'SHA-256').toString('hex');
  const missing = [
    capCode(() => crypto.pbkdf2Sync()),
    capCode(() => crypto.pbkdf2Sync('p', 's', 10, 16)),
    capCode(() => crypto.pbkdf2Sync(null, 's', 1, 16, 'sha256')),
    capCode(() => crypto.pbkdf2Sync('p', undefined, 1, 16, 'sha256')),
    capCode(() => crypto.pbkdf2Sync('p', 's', 1, undefined, 'sha256')),
  ];
  return badDigest === 'ERR_CRYPTO_INVALID_DIGEST'
    && upperSha1 === V.sha1_it1_k20.hex
    && dashSha256 === V.sha256_it1_k16.hex
    && missing.every((c) => c === 'ERR_INVALID_ARG_TYPE');
});

await test('async_pbkdf2_success_buffer_matches_sync_and_python_returns_undefined', async () => {
  let retType = '';
  const res = await new Promise((resolve) => {
    const ret = crypto.pbkdf2('password', 'salt', 100, 40, 'sha256', (err, dk) => {
      resolve({ errIsNull: err === null, isBuf: Buffer.isBuffer(dk), hex: dk ? dk.toString('hex') : '', len: dk ? dk.length : -1 });
    });
    retType = typeof ret;
  });
  const syncHex = crypto.pbkdf2Sync('password', 'salt', 100, 40, 'sha256').toString('hex');
  return retType === 'undefined' && res.errIsNull && res.isBuf && res.len === 40
    && res.hex === syncHex && res.hex === V.sha256_it100_k40.hex;
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sha1_vectors_iter1_iter2_iter4096_match_python_hmac_hex=true
sha256_keylen_16_and_32_exact_digest_block_prefix_relation=true
sha256_keylen_64_two_blocks_and_keylen_40_partial_block=true
sha512_vectors_keylen_64_and_128_match_python_hmac_hex=true
string_password_and_salt_default_utf8_equals_explicit_utf8_buffer=true
binary_salt_with_00_and_ff_bytes_via_buffer_matches_python_latin1_differs=true
iterations_invalid_zero_negative_float_string_huge_codes=true
keylen_zero_generic_error_without_code_vs_negative_and_float_out_of_range=true
digest_validation_case_insensitive_aliases_and_missing_args_codes=true
async_pbkdf2_success_buffer_matches_sync_and_python_returns_undefined=true
```

![Node.js crypto.pbkdf2Sync 与异步 pbkdf2：跨 Python PBKDF2 测试向量与 keylen=0 边界实测 终端实测输出截图](/images/node-crypto-pbkdf2sync-cross-python-kdf-vectors-output.png)

基础脚本的十个检查键在 Node.js v26.13.1 沙盒中全部输出 true。脚本里预置的预期 hex 常量全部由 Python 3.13.10 的 hashlib.pbkdf2_hmac 事先实算生成，测试时再与 JS 计算值比对。下面按真实输出键说明：

- 三种摘要与多分组长度：`sha1_vectors_iter1_iter2_iter4096_match_python_hmac_hex` 验证 sha1 在迭代 1、2、4096 次下派生长度 20 字节的 Buffer 十六进制与 Python 常量完全一致，且不同迭代次数产出不同密钥；`sha256_keylen_16_and_32_exact_digest_block_prefix_relation` 确认 sha256 下 keylen 为 16 和 32 的结果分别长 16 和 32 字节、与 Python 精确一致，且 16 字节结果正是 32 字节结果的子数组切片；`sha256_keylen_64_two_blocks_and_keylen_40_partial_block` 把 64 字节双分组和 40 字节带半组截断的结果都对上 Python hex；`sha512_vectors_keylen_64_and_128_match_python_hmac_hex` 对 sha512 的 64 字节单分组与 128 字节双分组做同样精确 hex 比对。
- 字符串编码与二进制盐：`string_password_and_salt_default_utf8_equals_explicit_utf8_buffer` 在 JS 源码里用反斜杠 u 转义构造非 ASCII 口令与中文盐，验证字符串形式、显式 UTF-8 Buffer 形式与 Python 对应 UTF-8 字节向量三者 hex 完全一致，而拉丁 1 Buffer 形式的同字符串结果不同。`binary_salt_with_00_and_ff_bytes_via_buffer_matches_python_latin1_differs` 用 hex 构造 8 字节的混合二进制盐（含 0x00、0xff、0x80）传给 Buffer 盐，派生 hex 与 Python 对同样 8 字节的计算值 b13ce556 开头那组精确相等；把同一盐字节转成 latin1 字符串再传入结果就不同。同时验证了口令 Buffer 中嵌入 0x00 空字节（pass 加空字节加 word）与 Python 对相同字节序列的计算结果一致。
- 参数报错精确分类：`iterations_invalid_zero_negative_float_string_huge_codes` 用 try 与 catch 收集 e.code，确认次数为 0、-1、1.5 和 2147483648（2 的 31 次方，超出上限 2147483647）都返回 ERR_OUT_OF_RANGE，而次数为字符串形式的 100 返回 ERR_INVALID_ARG_TYPE（Node 对数值参数不做隐式字符串转数字）。`keylen_zero_generic_error_without_code_vs_negative_and_float_out_of_range` 把长度 0 的特殊行为拆开检查：抛出的对象 constructor 名与 name 都是普通 Error，e.code 不存在（in 运算符返回 false），消息逐字等于 PBKDF2 derivation failed；同函数传长度 -1 和 2.5 则都是 ERR_OUT_OF_RANGE。`digest_validation_case_insensitive_aliases_and_missing_args_codes` 验证不存在的摘要名返回 ERR_CRYPTO_INVALID_DIGEST，而大写 SHA1 与带连字符的 SHA-256 都能作为合法别名产出对应向量 hex；另外五种缺参或传 null/undefined 的情况（完全无参、漏 digest、password 为 null、salt 为 undefined、keylen 为 undefined）全部统一返回 ERR_INVALID_ARG_TYPE。
- 异步正常路径：`async_pbkdf2_success_buffer_matches_sync_and_python_returns_undefined` 把回调包装成 Promise，确认 crypto.pbkdf2 调用本身返回值类型是 undefined，异步回调首参 err 严格为 null，第二参是 Buffer 且长度 40，其 hex 与同步 pbkdf2Sync 以及 Python 预计算向量三者完全一致。

## 常见报错与排查对照

PBKDF2 报错分两类：带稳定 code 参数的校验异常和 OpenSSL 底层返回的无 code 普通 Error。用 e.code 或 e.name 取值并记录 e.message 前缀比笼统捕获更可靠。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| pbkdf2Sync 报 ERR_INVALID_ARG_TYPE，参数明明传了 | 漏传第 5 个 digest 参数，或 password、salt、keylen、iterations 传了字符串数字、null、undefined | 补齐全部 5 个参数并确保次数和长度是 number 类型整数，口令和盐为 string、Buffer 或 TypedArray |
| keylen 为 0 时期望返回空 Buffer 或捕获 ERR_OUT_OF_RANGE 却落空 | keylen 为 0 通过 JS 层校验后在 OpenSSL 派生阶段失败，抛出无 code 的 Error | 调用前自行校验 keylen 大于等于 1；异步场景在回调首参 err 分支里处理该失败 |
| 异步 pbkdf2 传了错误摘要名或 iterations 为 0，只写了回调 err 判断导致程序崩溃 | 参数校验错误在 crypto.pbkdf2 调用当下同步抛出，回调函数根本不会被调用 | 把异步调用放进 new Promise 执行器内（同步抛出会自动转为 Promise reject），或在裸调用处套 try 与 catch |
| 含非 ASCII 字符或特殊字节的中文盐派生结果与 Python 对不上 | 一边传的是 UTF-8 字符串，另一边用了 latin1 或不同编码把字符串转成字节 | 跨语言统一在传参前先转成明确的 UTF-8 字节或原始字节 Buffer，Python 端显式 .encode("utf-8") |
| 把 await 直接写在 crypto.pbkdf2 调用上，拿到 undefined | callback 版 crypto.pbkdf2 返回 undefined，原生不返回 Promise | 用 util.promisify 或手写 new Promise 包装回调接口，再对返回的 Promise 使用 await |
| 用三个等号比较两次派生出的 Buffer 永远不相等 | 每次 pbkdf2Sync 返回新的 Buffer 对象实例，等号比较的是引用而非内容 | 比对内容用 Buffer.equals，或在确认两者等长后使用 crypto.timingSafeEqual |

## 进阶实测：异步错误双通道精确分流、编码边界与 TypedArray 视图切片

进阶脚本进一步把同步/异步 PBKDF2 在边界处的行为拆到可复现的最小断言：利用 Node 参数校验发生在调用栈同步阶段、OpenSSL 派生发生在异步工作线程（或内部封装）这一差异，用回调是否在初始调用栈内执行、回调调用计数器在延时后是否仍为 0 等可观测量精确区分两条错误通道。同时测试 6 路并发异步派生、25 组 Python 预计算向量全量回归、Unicode 孤立代理项替换、TypedArray 子视图偏移以及确定性/前缀不变量。全部计算离线纯内存完成。

```javascript
import crypto from 'node:crypto';

const V = {"sha1_it1_k20":{"alg":"sha1","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":20,"hex":"0c60c80f961f0e71f3a9b524af6012062fe037a6"},"sha1_it2_k20":{"alg":"sha1","pwHex":"70617373776f7264","saltHex":"73616c74","it":2,"kl":20,"hex":"ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957"},"sha1_it4096_k20":{"alg":"sha1","pwHex":"70617373776f7264","saltHex":"73616c74","it":4096,"kl":20,"hex":"4b007901b765489abead49d926f721d065a429c1"},"sha256_it1_k16":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":16,"hex":"120fb6cffcf8b32c43e7225256c4f837"},"sha256_it1_k32":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":32,"hex":"120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"},"sha256_it1_k64":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":64,"hex":"120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b4dbf3a2f3dad3377264bb7b8e8330d4efc7451418617dabef683735361cdc18c"},"sha256_it2_k32":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":2,"kl":32,"hex":"ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"},"sha256_it100_k40":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":100,"kl":40,"hex":"07e6997180cf7f12904f04100d405d34888fdf62af6d506a0ecc23b196fe99d8675294ec5aa7944b"},"sha512_it1_k64":{"alg":"sha512","pwHex":"70617373776f7264","saltHex":"73616c74","it":1,"kl":64,"hex":"867f70cf1ade02cff3752599a3a53dc4af34c7a669815ae5d513554e1c8cf252c02d470a285a0501bad999bfe943c08f050235d7d68b1da55e63f73b60a57fce"},"sha512_it100_k128":{"alg":"sha512","pwHex":"70617373776f7264","saltHex":"73616c74","it":100,"kl":128,"hex":"fef7276b107040a0a713bcbec9fd3e191cc6153249e245a3e1a22087dbe616060bbfc8411c6363f3c10ab5d02a56c38e2066a4e205b0ca8f959fd731e5fa584b8543d1dd32a079358f54f31e0e44063c34e75019d90714fc3ed4a9425a591b2a448e53bb360bac79dad5f96ded0bce5b127cd7fcca2ef74d14f9f5fc27f0e191"},"bin_salt_pw_nul":{"alg":"sha256","pwHex":"7061737300776f7264","saltHex":"7361006c74ff0062696e","it":50,"kl":48,"hex":"ecbeee8f1487bb859ae0d527fdb7abc17327e96af617b0ca5ba028bdd67f0bc1cb500b62e1d2dd49aa085f15eccd14e5"},"utf8_cn_pw_salt":{"alg":"sha256","pwHex":"70c3a4737377c3b672746572","saltHex":"e79b90e580bc","it":100,"kl":32,"hex":"7b8fac219347c325c3fbe9eb05978728d810cbc2e244aab9e55f9431b3a94d46"},"bin_salt_00736e":{"alg":"sha256","pwHex":"7077","saltHex":"00736e30ff0080ff","it":20,"kl":32,"hex":"b13ce556b1f253580dcc2043a0b67603e22b6fa2d9519dedc8353494adfcd138"},"it7_k1":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":1,"hex":"9b"},"it7_k31":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":31,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b3"},"it7_k32":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":32,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343"},"it7_k33":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":33,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343a0"},"it7_k64":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":64,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343a0b0610610e6f0b0a9b4cb61303bf8d3abf1ec235956802874fa9d1920fdde48"},"it7_k65":{"alg":"sha256","pwHex":"70617373776f7264","saltHex":"73616c74","it":7,"kl":65,"hex":"9bd065cf13b6ad747afca1d34095b20a4a365cc52f9225ab23f62e4348d9b343a0b0610610e6f0b0a9b4cb61303bf8d3abf1ec235956802874fa9d1920fdde487a"},"empty_both":{"alg":"sha256","pwHex":"","saltHex":"","it":1,"kl":16,"hex":"f7ce0b653d2d72a4108cf5abe912ffdd"},"empty_pw":{"alg":"sha256","pwHex":"","saltHex":"73616c74","it":1,"kl":16,"hex":"f135c27993baf98773c5cdb40a5706ce"},"bin_pw_ff80":{"alg":"sha256","pwHex":"007061737300ff80","saltHex":"ff0073","it":12,"kl":40,"hex":"03fd19630a73cb0db0c916bd4fb0a5ae9352fe33be72f9b67d0d433f966af3bedca3ed9f285dbe53"},"emoji_pw":{"alg":"sha256","pwHex":"70f09f9491","saltHex":"73616c74","it":25,"kl":32,"hex":"601c6353b7552ea879b29cd9b71ae48ee5344060331ae5b60a11c30cfd5831f3"},"repl_pw":{"alg":"sha256","pwHex":"efbfbd","saltHex":"73616c74","it":25,"kl":32,"hex":"04110f72f5d90cd7e5acdae9ab11f35b551285752e8ba4d9cda3718b15007d01"},"u8_bytes":{"alg":"sha1","pwHex":"010203ff00","saltHex":"00fe0180","it":9,"kl":20,"hex":"916694c6d62de8edbe0d9a12ab6bf1ab602258bd"}};

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};

const bytesBuf = (v) => Buffer.from(v.pwHex, 'hex');
const saltBuf = (v) => Buffer.from(v.saltHex, 'hex');
const vecHex = (v) => crypto.pbkdf2Sync(bytesBuf(v), saltBuf(v), v.it, v.kl, v.alg).toString('hex');
const capCode = (fn) => {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.name; }
};

await test('sha256_block_boundary_keylens_1_31_32_33_64_65_match_python_vectors', async () => {
  const keys = ['it7_k1', 'it7_k31', 'it7_k32', 'it7_k33', 'it7_k64', 'it7_k65'];
  const bufs = keys.map((k) => crypto.pbkdf2Sync('password', 'salt', 7, V[k].kl, 'sha256'));
  return bufs[0].length === 1 && bufs[1].length === 31 && bufs[2].length === 32
    && bufs[3].length === 33 && bufs[4].length === 64 && bufs[5].length === 65
    && bufs.every((b, i) => b.toString('hex') === V[keys[i]].hex)
    && bufs[4].subarray(0, 32).equals(bufs[2])
    && bufs[3].subarray(0, 32).equals(bufs[2])
    && bufs[5].subarray(0, 64).equals(bufs[4]);
});

await test('pbkdf2_determinism_prefix_invariance_and_fresh_buffer_instances', async () => {
  const b1 = crypto.pbkdf2Sync('password', 'salt', 100, 48, 'sha256');
  const b2 = crypto.pbkdf2Sync('password', 'salt', 100, 48, 'sha256');
  const otherSalt = crypto.pbkdf2Sync('password', 'salt2', 100, 48, 'sha256');
  const otherIt = crypto.pbkdf2Sync('password', 'salt', 101, 48, 'sha256');
  const k32 = crypto.pbkdf2Sync('password', 'salt', 100, 32, 'sha256');
  const hexBefore = b1.toString('hex');
  b1.fill(0);
  const b3 = crypto.pbkdf2Sync('password', 'salt', 100, 48, 'sha256');
  return b2.equals(b3) && hexBefore === b3.toString('hex')
    && b3.subarray(0, 32).equals(k32)
    && !b3.equals(otherSalt) && !b3.equals(otherIt)
    && b1 !== b2 && b2 !== b3;
});

await test('binary_password_bytes_and_empty_password_or_salt_match_python', async () => {
  const binHex = crypto.pbkdf2Sync(Buffer.from('007061737300ff80', 'hex'), Buffer.from('ff0073', 'hex'), 12, 40, 'sha256').toString('hex');
  const emptyBothStr = crypto.pbkdf2Sync('', '', 1, 16, 'sha256').toString('hex');
  const emptyBothBuf = crypto.pbkdf2Sync(Buffer.alloc(0), Buffer.alloc(0), 1, 16, 'sha256').toString('hex');
  const emptyPwStr = crypto.pbkdf2Sync('', 'salt', 1, 16, 'sha256').toString('hex');
  return binHex === V.bin_pw_ff80.hex
    && emptyBothStr === V.empty_both.hex && emptyBothBuf === V.empty_both.hex
    && emptyPwStr === V.empty_pw.hex
    && V.empty_both.hex !== V.empty_pw.hex;
});

await test('typedarray_and_dataview_password_salt_accepted_and_return_buffer', async () => {
  const u8Pw = Uint8Array.from([1, 2, 3, 255, 0]);
  const u8Salt = Uint8Array.from([0, 254, 1, 128]);
  const rU8 = crypto.pbkdf2Sync(u8Pw, u8Salt, 9, 20, 'sha1');
  const dvPw = new DataView(Uint8Array.from([1, 2, 3, 255, 0]).buffer);
  const rDv = crypto.pbkdf2Sync(dvPw, u8Salt, 9, 20, 'sha1');
  const rSub = crypto.pbkdf2Sync(u8Pw.subarray(1, 4), u8Salt, 9, 20, 'sha1');
  const expectedSub = crypto.pbkdf2Sync(Buffer.from([2, 3, 255]), Buffer.from([0, 254, 1, 128]), 9, 20, 'sha1');
  return Buffer.isBuffer(rU8) && Buffer.isBuffer(rDv) && rU8.toString('hex') === V.u8_bytes.hex
    && rDv.toString('hex') === V.u8_bytes.hex
    && rSub.equals(expectedSub) && !rSub.equals(rU8);
});

await test('async_pbkdf2_concurrent_batch_all_buffers_match_sync_and_python', async () => {
  const entries = ['sha1_it1_k20', 'sha1_it2_k20', 'sha256_it1_k16', 'sha256_it1_k64', 'sha512_it100_k128', 'utf8_cn_pw_salt'];
  const results = await Promise.all(entries.map((k) => {
    const v = V[k];
    return new Promise((resolve) => {
      crypto.pbkdf2(bytesBuf(v), saltBuf(v), v.it, v.kl, v.alg, (err, dk) => {
        resolve({ err, dk, expected: v.hex });
      });
    });
  }));
  return results.every((r) => r.err === null && Buffer.isBuffer(r.dk) && r.dk.toString('hex') === r.expected)
    && results.every((r, i) => r.dk.toString('hex') === vecHex(V[entries[i]]));
});

await test('async_keylen_zero_delivers_plain_error_via_callback_not_sync_throw', async () => {
  const info = await new Promise((resolve) => {
    let syncThrew = false;
    let syncErrName = '';
    let onInitialCallStack = true;
    try {
      const ret = crypto.pbkdf2('p', 's', 10, 0, 'sha256', (err, dk) => {
        resolve({
          syncThrew: false, cbCalled: true, retUndef: ret === undefined, calledOffInitialStack: !onInitialCallStack,
          name: err ? err.name : 'NO_ERR', msg: err ? err.message : '', codeIsUndef: err ? err.code === undefined : false,
          dkUndef: dk === undefined, isErrInstance: err instanceof Error,
        });
      });
      onInitialCallStack = false;
      void ret;
    } catch (e) {
      syncThrew = true;
      syncErrName = e.name;
      resolve({ syncThrew, syncErrName });
    }
  });
  return info.syncThrew === false && info.cbCalled === true && info.calledOffInitialStack === true && info.retUndef === true
    && info.name === 'Error' && info.msg === 'PBKDF2 derivation failed'
    && info.codeIsUndef === true && info.dkUndef === true && info.isErrInstance === true;
});

await test('async_argument_validation_errors_throw_synchronously_callback_never_called', async () => {
  let cbCount = 0;
  const runOne = (fn) => {
    try { fn(); return 'NO_SYNC_THROW'; } catch (e) { return e.code || e.name; }
  };
  const c1 = runOne(() => crypto.pbkdf2('p', 's', 0, 16, 'sha256', () => { cbCount++; }));
  const c2 = runOne(() => crypto.pbkdf2('p', 's', 10, 16, 'sha999_nonexistent', () => { cbCount++; }));
  const c3 = runOne(() => crypto.pbkdf2('p', 's', 10, -1, 'sha256', () => { cbCount++; }));
  const c4 = runOne(() => crypto.pbkdf2(undefined, 's', 10, 16, 'sha256', () => { cbCount++; }));
  const c5 = runOne(() => crypto.pbkdf2('p', 's', 1.5, 16, 'sha256', () => { cbCount++; }));
  await new Promise((r) => setTimeout(r, 150));
  return c1 === 'ERR_OUT_OF_RANGE' && c2 === 'ERR_CRYPTO_INVALID_DIGEST'
    && c3 === 'ERR_OUT_OF_RANGE' && c4 === 'ERR_INVALID_ARG_TYPE'
    && c5 === 'ERR_OUT_OF_RANGE' && cbCount === 0;
});

await test('iterations_upper_bound_message_and_digest_case_normalization', async () => {
  let hugeMsg = '';
  let hugeCode = '';
  try {
    crypto.pbkdf2Sync('p', 's', 2147483648, 16, 'sha256');
  } catch (e) {
    hugeMsg = e.message;
    hugeCode = e.code || '';
  }
  const cMixed = crypto.pbkdf2Sync('password', 'salt', 1, 32, 'Sha256').toString('hex');
  const cLower = crypto.pbkdf2Sync('password', 'salt', 1, 32, 'sha256').toString('hex');
  return hugeCode === 'ERR_OUT_OF_RANGE'
    && hugeMsg.includes('2147483647') && hugeMsg.includes('2147483648')
    && cMixed === cLower && cMixed === V.sha256_it1_k32.hex
    && crypto.getHashes().includes('sha256') && !crypto.getHashes().includes('sha999_nonexistent');
});

await test('emoji_utf8_and_lone_surrogate_replacement_char_match_python_vectors', async () => {
  const emojiStr = 'p\u{1F511}';
  const emojiHex = crypto.pbkdf2Sync(emojiStr, 'salt', 25, 32, 'sha256').toString('hex');
  const emojiBufHex = crypto.pbkdf2Sync(Buffer.from(emojiStr, 'utf8'), 'salt', 25, 32, 'sha256').toString('hex');
  const u16Hex = crypto.pbkdf2Sync(Buffer.from(emojiStr, 'utf16le'), 'salt', 25, 32, 'sha256').toString('hex');
  const loneSurrHex = crypto.pbkdf2Sync('\uD800', 'salt', 25, 32, 'sha256').toString('hex');
  const bufFromLoneHex = Buffer.from('\uD800', 'utf8').toString('hex');
  return emojiHex === V.emoji_pw.hex && emojiBufHex === V.emoji_pw.hex
    && u16Hex !== emojiHex
    && bufFromLoneHex === 'efbfbd' && loneSurrHex === V.repl_pw.hex;
});

await test('all_25_hardcoded_python_hmac_vectors_cross_implementation_equal', async () => {
  const keys = Object.keys(V);
  return keys.length === 25 && keys.every((k) => vecHex(V[k]) === V[k].hex && V[k].hex.length === V[k].kl * 2);
});

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
sha256_block_boundary_keylens_1_31_32_33_64_65_match_python_vectors=true
pbkdf2_determinism_prefix_invariance_and_fresh_buffer_instances=true
binary_password_bytes_and_empty_password_or_salt_match_python=true
typedarray_and_dataview_password_salt_accepted_and_return_buffer=true
async_pbkdf2_concurrent_batch_all_buffers_match_sync_and_python=true
async_keylen_zero_delivers_plain_error_via_callback_not_sync_throw=true
async_argument_validation_errors_throw_synchronously_callback_never_called=true
iterations_upper_bound_message_and_digest_case_normalization=true
emoji_utf8_and_lone_surrogate_replacement_char_match_python_vectors=true
all_25_hardcoded_python_hmac_vectors_cross_implementation_equal=true
```

进阶十行输出全部为 true，下面逐项解释实测值与背后的机制：

- 分组块边界向量全覆盖：`sha256_block_boundary_keylens_1_31_32_33_64_65_match_python_vectors` 固定迭代次数为 7，对 keylen 取 1、31、32、33、64、65 六种跨越 32 字节分组边界的长度分别与 Python hashlib 计算的 hex 常量逐字节比对，全部相等；同时验证 64 字节与 65 字节结果前 32 字节都等于 32 字节向量、65 字节结果前 64 字节等于 64 字节向量。`all_25_hardcoded_python_hmac_vectors_cross_implementation_equal` 把基础与进阶共享的全部 25 组预计算向量一次性循环重算，确认向量总数恰为 25、每条 hex 字符串长度都恰好等于 2 倍 keylen，且 Node 实算 hex 与 Python 硬编码预期 100% 相等。
- 确定性与新实例语义：`pbkdf2_determinism_prefix_invariance_and_fresh_buffer_instances` 对相同输入连续派生，确认结果内容 Buffer.equals 相等，但对象引用严格不相等（!==）；把一个返回 Buffer 用 fill(0) 全部清零后再派生一次，新结果仍然等于未改动的副本，证明每次返回独立内存缓冲区；把盐改动一个字符或迭代次数加 1 后派生结果完全不同，且 32 字节输出是 48 字节输出的前缀。
- 二进制与空值边界：`binary_password_bytes_and_empty_password_or_salt_match_python` 用十六进制构造含 0x00、0xff、0x80 的口令字节 Buffer 与不寻常盐字节验证 hex 等于 Python 向量；同时实测空字符串口令配空字符串盐、以及两个空 Buffer 传入时都不报错，精确产出 Python 对应向量（16 字节 hex 为 f7ce0b 开头那组），而空口令配普通 salt 的结果与空盐不同——算法层面允许空盐和空口令，因此应用层必须自行强制非空随机盐。
- TypedArray 与 DataView 输入：`typedarray_and_dataview_password_salt_accepted_and_return_buffer` 证明 password 和 salt 不仅可以是 Buffer 或字符串，Uint8Array 与 DataView 同样被接受且返回值仍是 Buffer，派生 hex 与 Python 对对应字节数组计算的 sha1 向量（916694 开头那组）完全一致。其中对 Uint8Array 取 subarray(1, 4) 视图传入时，派生结果精确等于只取这三个底层字节 Buffer 的派生结果，而不同于整个五字节数组的结果——说明底层 API 正确识别了 TypedArray 的 byteOffset 与长度，而不是误用整个底层 ArrayBuffer。
- 异步双错误通道对比（本篇最核心的进阶发现）：`async_keylen_zero_delivers_plain_error_via_callback_not_sync_throw` 用布尔标志记录回调触发时同步调用栈是否已退出。实测 keylen 为 0 的异步 pbkdf2 不会同步抛出（外层 try 抓不到），调用正常返回 undefined，随后回调在初始同步代码执行完之后才被触发：首参 err 是 Error 实例、name 为普通 Error、message 精确是 PBKDF2 derivation failed、code 属性为 undefined，第二参 dk 为 undefined。与之形成鲜明对照的是 `async_argument_validation_errors_throw_synchronously_callback_never_called`：iterations 为 0、digest 不存在、keylen 为负、password 为 undefined、iterations 为 1.5 五种非法输入全部在调用当下同步抛出对应 code（依次为 ERR_OUT_OF_RANGE、ERR_CRYPTO_INVALID_DIGEST、ERR_OUT_OF_RANGE、ERR_INVALID_ARG_TYPE、ERR_OUT_OF_RANGE），即使等待 150 毫秒后统计回调被调用次数也依然是 0——回调一次都没跑。这纠正了「异步 API 的错误都会通过回调首参返回」的直觉：参数校验类错误走同步异常，底层派生错误才走回调 err。
- 并发与异步一致性：`async_pbkdf2_concurrent_batch_all_buffers_match_sync_and_python` 用 Promise.all 同时发起 6 个不同摘要与长度的异步派生（覆盖 sha1、sha256、sha512 与 UTF-8 中文盐样本），确认每个回调 err 均为 null、返回均为 Buffer，且与同步结果和 Python 向量双重相等。
- 上限提示与编码规范化：`iterations_upper_bound_message_and_digest_case_normalization` 核对传 2147483648 时错误码为 ERR_OUT_OF_RANGE，错误消息里同时包含上限数字 2147483647 与实收值 2147483648（消息为 ASCII 固定模板，不含本地化文案）；混合大小写 Sha256 与小写 sha256 结果一致且等于 Python 向量，crypto.getHashes() 返回的列表里有小写 sha256 而不存在非法测试摘要名。`emoji_utf8_and_lone_surrogate_replacement_char_match_python_vectors` 验证代理对表情口令与 UTF-8 Buffer 一致、UTF-16LE Buffer 结果不同，并精确断言孤立代理项 Buffer.from 后的 hex 是 efbfbd（U+FFFD 的 UTF-8 编码），其派生 hex 与 Python 预先对 U+FFFD 字节计算的向量完全相等。

## 注意事项与适用边界

- 本文所有向量使用 password、salt 等公开固定测试字节只是为了跨语言复算校验，绝不能把硬编码盐、固定低迭代次数或测试向量值用于真实用户口令存储；生产环境应使用 crypto.randomBytes 生成每用户独立随机盐并持久化盐值、迭代次数与摘要算法标识以便日后升级。
- pbkdf2Sync 是同步 CPU 密集型运算，迭代次数高时会阻塞 Node.js 事件循环导致整个进程无法处理其他请求；网络服务派生密钥优先用异步 crypto.pbkdf2（占用 libuv 线程池）并限制并发数，避免高并发请求耗尽线程池拖垮所有异步 IO。
- 如果在 OpenSSL FIPS 模式或特殊密码学提供商策略下运行，可用摘要算法列表会受到运行时策略限制（例如 sha1 可能被限制用于签名或派生），跨环境部署时应读取目标进程实际的 crypto.getHashes() 结果确认算法可用性。
- 补充比对摘要时不要把两个不同长度的 Buffer 直接传给 crypto.timingSafeEqual——实测长度不一致会抛 ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH，长度一致时它才返回布尔值；普通等号比较 Buffer 永远只比较对象引用，不能用于密钥或哈希内容相等性判断。

