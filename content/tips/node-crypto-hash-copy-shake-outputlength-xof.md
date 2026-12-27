---
title: Node Hash.copy 与 SHAKE 实测：长度参数与弃用警告
slug: node-crypto-hash-copy-shake-outputlength-xof
summary: copy 分叉哈希状态，SHAKE 长度传给 createHash，Node 26 省略长度会触发警告。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-13'
publishedAt: '2026-09-13'
tags:
- nodejs
- crypto
- hash
- shake
- xof
---

在 Node.js 里做分块校验、多候选并行摘要或可扩展输出哈希时，Hash.prototype.copy 能从已吸收的哈希中间状态分叉出互相独立的新实例，而 shake128 与 shake256 这类可扩展输出函数通过 createHash 的 outputLength 选项指定字节长度，理解这两条 API 的参数位置、继承差异与 Node v26 弃用警告规则，才能避免静默拿到错误长度摘要。

很多人把摘要当成「喂完数据最后一次性算结果」的线性流程，遇到同一前缀比较多个候选后缀就每次重喂整个前缀；`hash.copy` 直接克隆已处理前缀的底层状态，原实例与副本之后各自 update 互不影响。但这套 copy 思维不能套到 HMAC 上：本机实测 createHmac 的对象不是 Hash 实例，原型上根本没有 copy，硬调只抛 TypeError。本篇主线是 Hash 分叉、类型差异与 SHAKE 长度规则。

SHAKE 是可扩展输出函数，输出字节数由调用方指定。第一个坑是参数放错位置：outputLength 是传给 createHash 第二参数选项对象的字段，不是 digest 的参数；误传给 digest 时不报参数错误而是按默认 32 字节输出并打弃用警告。只要在 createHash 显式传合法整数长度，同算法同输入不同长度摘要之间满足严格流前缀关系，短输出的 hex 就是长输出的开头片段，改长度不会让整条摘要重排。

Node v26 的关键变化是 DEP0198：省略 outputLength 跑 shake 摘要退出码仍为 0，shake128 默认 16 字节、shake256 默认 32 字节，但 stderr 会多出含进程号与 DeprecationWarning 字样的警告，破坏测试 stderr 为空的断言。配置键值是 undefined 同样触发警告退回 32 字节。因此主进程直接调用一律传整数字面量，故意省略的实验放进捕获 stderr 的子进程做。

## 操作与核心参数

下面代码演示 sha256 前缀 copy 出独立分支并与重算摘要核对，对照 HMAC 无 copy 的差异；再用显式 outputLength 验证 shake128 前缀关系、零长度空 Buffer、负数与非 XOF 错误码，最后在带超时子进程里观察省略长度的默认字节数与 DEP0198 警告及摘要后调 copy 的终态错误码。

```javascript
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const fresh = (s) => crypto.createHash('sha256').update(s).digest('hex');
const base = crypto.createHash('sha256').update('prefix-');
const bA = base.copy();
const bB = base.copy();
bA.update('A');
bB.update('B');
base.update('C');
const dA = bA.digest('hex');
const dB = bB.digest('hex');
const dC = base.digest('hex');
console.log('three_branches_distinct_and_match_fresh:', new Set([dA, dB, dC]).size === 3 && dA === fresh('prefix-A') && dB === fresh('prefix-B') && dC === fresh('prefix-C'));

const hm = crypto.createHmac('sha256', 'k');
console.log('hmac_not_hash_and_no_copy:', hm instanceof crypto.Hash === false && hm.copy === undefined);

const s16 = crypto.createHash('shake128', { outputLength: 16 }).update('abc').digest();
const s64 = crypto.createHash('shake128', { outputLength: 64 }).update('abc').digest('hex');
console.log('shake128_len16_and_prefix_of_64:', s16.length === 16 && s64.length === 128 && s64.startsWith(s16.toString('hex')));

const z = crypto.createHash('shake256', { outputLength: 0 }).update('abc').digest();
console.log('shake256_outputLength_0_is_empty_buffer:', Buffer.isBuffer(z) && z.length === 0);

const codes = {};
try { crypto.createHash('shake256', { outputLength: -1 }); } catch (e) { codes.neg = e.code; }
try { crypto.createHash('sha256', { outputLength: 16 }); } catch (e) { codes.nonxof = e.code; }
console.log('range_err_and_non_xof_codes:', codes.neg + ' / ' + codes.nonxof);

const childCode = "const c=require('node:crypto');const a=c.createHash('shake128').update('abc').digest();const b=c.createHash('shake256').update('abc').digest();process.stdout.write(a.length+','+b.length);";
const r = spawnSync(process.execPath, ['-e', childCode], { encoding: 'utf8', timeout: 10000, windowsHide: true });
console.log('child_implicit_lengths_and_dep0198:', r.stdout + ' warn=' + (r.stderr.includes('DEP0198') && r.stderr.includes('outputLength')));

const fin = crypto.createHash('sha256').update('x');
fin.digest();
let copyErr = '';
try { fin.copy(); } catch (e) { copyErr = e.code; }
console.log('copy_after_digest_error_code:', copyErr);
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `hash.copy` 方法（无参调用形式） | 克隆当前哈希内部已处理状态并返回一个新的 Hash 实例 | 副本与原实例独立且原实例不 finalize；对 SHAKE 不传选项调用 copy 时新分支长度按默认 32 字节而非继承原长度 |
| `hash.copy` 的可选选项对象参数 | 给克隆出的新哈希分支指定选项，SHAKE 下支持覆盖长度字段 | 对 shake256 显式传 outputLength 为 24 或 40 时分支摘要分别为对应字节数且与原长度摘要保持前缀一致 |
| `createHash` 选项 `outputLength` | XOF 专用输出字节数选项，传给 createHash 第二参数而非 digest | 0 合法返回空 Buffer；负数或小数抛 ERR_OUT_OF_RANGE；字符串或 null 抛 ERR_INVALID_ARG_TYPE |
| 省略长度或传 undefined 的回退行为 | 不显式给整数 outputLength 时 Node v26 的回退行为 | shake128 默认 16、shake256 默认 32 字节且退出码 0，stderr 输出 DEP0198 警告并提及 outputLength |
| 非 XOF 定长算法携带 outputLength 选项 | 给 sha256 这类定长算法误传 outputLength 选项时的行为 | createHash 阶段同步抛错且码为 ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH，选项不会被忽略 |
| `digest` 方法的编码参数与哈希终态 | 接收可选字符串编码名返回 Buffer 或字符串，调用后实例进入终态 | 误把选项传给 digest 会忽略并触发默认长度警告；摘要后再 update 或 copy 报 ERR_CRYPTO_HASH_FINALIZED |
| `Hmac` 实例与 `Hash` 类型边界差异 | createHmac 创建的认证码实例，继承自 Transform 流体系 | 不是 crypto.Hash 实例，原型无 copy 属性，调用抛 TypeError；分叉共享前缀需新建 Hmac 分别喂数据 |

## 分块哈希多候选分支与升级 Node 26 去警告

设想你在实现一个内容寻址存储或分块校验工具：大量数据块共享一个固定包头，你需要对「公共包头加候选元数据 A」「公共包头加候选元数据 B」分别算 SHA-256 摘要，同时把校验算法切换成 SHAKE-256 以便按存储索引要求输出 32 字节或 64 字节指纹。朴素做法每算一个候选就重新实例化并把几百 KB 的公共包头重新 update 一遍，白白重复喂数据。改用 `hash.copy()` 可以先对包头做一次 `update`，随后针对每个候选克隆状态再喂各自后缀，既省去重复输入又保证每条分支独立。预期结果是每条分支摘要与从头一次性喂完整输入算出的摘要逐字节相等，原哈希实例在 copy 后依然能继续 update 并正常 digest。

接入 SHAKE 输出时务必把长度来源规范化好再传给 `createHash`。如果长度配置来自环境变量或外部 JSON 文本，原始值很可能是字符串或 undefined：实测字符串形式的数字会在 createHash 阶段直接抛 ERR_INVALID_ARG_TYPE，而配置对象里字段值是 undefined 虽然不会抛异常，却会按默认 32 字节输出并在 stderr 打 DEP0198 警告。稳妥做法是在读取配置边界处显式转成整数并校验非负整数与业务允许范围，校验失败就在业务代码里快速报错，不要把未校验的原值塞进选项对象。取摘要统一调用无参 `digest` 拿 Buffer 再按需转十六进制字符串或切片，不要把长度选项再塞给 digest 方法。

升级存量项目到 Node v26 时处理 DEP0198 建议分两步走。第一步先找出所有隐式 SHAKE 调用：这些代码以前分别默认产出 16 字节（shake128）和 32 字节（shake256），升级后虽然返回值长度没变、进程退出码也还是 0，但 stderr 多出警告会让严格校验 stderr 为空或无输出的单元测试失败。修复方式是为每一处 `createHash` 补上明确的整数 `outputLength`，保持原有默认字节数可以确保历史指纹值不变——例如 shake256 补 32 字节后摘要 hex 与旧版完全一致，因为显式 32 字节只是显式指定了原先的默认值。第二步如果暂时需要给旧依赖的 CI 流水线降噪，可用 `--disable-warning=DEP0198` 启动参数只定向屏蔽这一条警告，实测子进程 stdout 仍是 16,32 而 stderr 完全为空；相比一刀切屏蔽所有弃用警告的全局开关，定向参数不会掩盖其他未来升级风险，但根因治理仍是补齐显式长度。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const results = {};

function runCheck(name, fn) {
  try {
    results[name] = (fn() === true);
  } catch {
    results[name] = false;
  }
}

function freshSha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

runCheck('hash_copy_branches_match_fresh_hashes', () => {
  const base = crypto.createHash('sha256').update('prefix-');
  const b1 = base.copy();
  const b2 = base.copy();
  b1.update('A');
  b2.update('B');
  base.update('C');
  const hA = b1.digest('hex');
  const hB = b2.digest('hex');
  const hC = base.digest('hex');
  return (
    new Set([hA, hB, hC]).size === 3 &&
    hA === freshSha256Hex('prefix-A') &&
    hB === freshSha256Hex('prefix-B') &&
    hC === freshSha256Hex('prefix-C')
  );
});

runCheck('hash_copy_preserves_buffered_binary_state', () => {
  const base = crypto.createHash('sha256').update('ff00ab', 'hex');
  const branch = base.copy();
  base.update('11', 'hex');
  branch.update('22', 'hex');
  const h1 = base.digest('hex');
  const h2 = branch.digest('hex');
  return (
    h1 === freshSha256Hex(Buffer.from('ff00ab11', 'hex')) &&
    h2 === freshSha256Hex(Buffer.from('ff00ab22', 'hex'))
  );
});

runCheck('hash_copy_returns_independent_live_instance', () => {
  const h = crypto.createHash('sha256').update('abc');
  const c = h.copy();
  const diffObj = c !== h;
  const protoOk = c instanceof crypto.Hash && h instanceof crypto.Hash;
  const methodsOk = typeof c.copy === 'function' && typeof c.update === 'function' && typeof c.digest === 'function';
  const hc = c.digest('hex');
  const hh = h.digest('hex');
  return (
    diffObj && protoOk && methodsOk &&
    hc === freshSha256Hex('abc') &&
    hh === freshSha256Hex('abc')
  );
});

runCheck('hmac_has_no_copy_and_not_hash_instance', () => {
  const hm = crypto.createHmac('sha256', 'k');
  const freshHmac = crypto.createHmac('sha256', 'k').update('x').digest('hex');
  return (
    !(hm instanceof crypto.Hash) &&
    !('copy' in hm) &&
    typeof hm.copy === 'undefined' &&
    hm instanceof crypto.Hmac &&
    hm.constructor.name === 'Hmac' &&
    crypto.Hash.prototype.isPrototypeOf(hm) === false &&
    hm.update('x').digest('hex') === freshHmac
  );
});

runCheck('shake128_output_length_and_prefix_relation', () => {
  const b16 = crypto.createHash('shake128', { outputLength: 16 }).update('abc').digest();
  const h64 = crypto.createHash('shake128', { outputLength: 64 }).update('abc').digest('hex');
  const s256_16 = crypto.createHash('shake256', { outputLength: 16 }).update('abc').digest('hex');
  return (
    Buffer.isBuffer(b16) &&
    b16.length === 16 &&
    b16.toString('hex').length === 32 &&
    h64.length === 128 &&
    h64.startsWith(b16.toString('hex')) &&
    b16.toString('hex') !== s256_16
  );
});

runCheck('shake256_output_length_and_hex_ratio', () => {
  const b16 = crypto.createHash('shake256', { outputLength: 16 }).update('abc').digest();
  const b64 = crypto.createHash('shake256', { outputLength: 64 }).update('abc').digest();
  const h64 = crypto.createHash('shake256', { outputLength: 64 }).update('abc').digest('hex');
  return (
    Buffer.isBuffer(b16) && Buffer.isBuffer(b64) &&
    b16.length === 16 && b64.length === 64 &&
    h64.length === 128 &&
    h64.startsWith(b16.toString('hex'))
  );
});

runCheck('shake128_large_output_length_stream_prefix', () => {
  const small = crypto.createHash('shake128', { outputLength: 32 }).update('stream-test').digest('hex');
  const bigBuf = crypto.createHash('shake128', { outputLength: 1024 }).update('stream-test').digest();
  const bigHex = bigBuf.toString('hex');
  return (
    small.length === 64 &&
    bigBuf.length === 1024 &&
    bigHex.length === 2048 &&
    bigHex.startsWith(small)
  );
});

runCheck('shake_output_length_zero_returns_empty_buffer', () => {
  const z256 = crypto.createHash('shake256', { outputLength: 0 }).update('abc').digest();
  const z128 = crypto.createHash('shake128', { outputLength: 0 }).update('abc').digest();
  return (
    Buffer.isBuffer(z256) && z256.length === 0 && z256.toString('hex') === '' &&
    Buffer.isBuffer(z128) && z128.length === 0
  );
});

runCheck('non_xof_sha256_rejects_output_length_option', () => {
  let errCode = null;
  try {
    crypto.createHash('sha256', { outputLength: 16 });
  } catch (err) {
    errCode = err && err.code;
  }
  const normalLen = crypto.createHash('sha256').update('abc').digest().length;
  return errCode === 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH' && normalLen === 32;
});

runCheck('implicit_shake_child_dep0198_default_lengths', () => {
  const childCode = [
    "import crypto from 'node:crypto';",
    "const a = crypto.createHash('shake128').update('abc').digest();",
    "const b = crypto.createHash('shake256').update('abc').digest();",
    "process.stdout.write(String(a.length) + ',' + String(b.length));",
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  return (
    !r.error &&
    r.status === 0 &&
    r.signal === null &&
    typeof r.stdout === 'string' &&
    r.stdout === '16,32' &&
    typeof r.stderr === 'string' &&
    r.stderr.includes('DEP0198') &&
    r.stderr.includes('outputLength')
  );
});

const keys = [
  'hash_copy_branches_match_fresh_hashes',
  'hash_copy_preserves_buffered_binary_state',
  'hash_copy_returns_independent_live_instance',
  'hmac_has_no_copy_and_not_hash_instance',
  'shake128_output_length_and_prefix_relation',
  'shake256_output_length_and_hex_ratio',
  'shake128_large_output_length_stream_prefix',
  'shake_output_length_zero_returns_empty_buffer',
  'non_xof_sha256_rejects_output_length_option',
  'implicit_shake_child_dep0198_default_lengths',
];
const failed = keys.filter((k) => results[k] !== true);
if (failed.length > 0) {
  throw new Error('failed checks: ' + failed.join(','));
}
for (const k of keys) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hash_copy_branches_match_fresh_hashes=true
hash_copy_preserves_buffered_binary_state=true
hash_copy_returns_independent_live_instance=true
hmac_has_no_copy_and_not_hash_instance=true
shake128_output_length_and_prefix_relation=true
shake256_output_length_and_hex_ratio=true
shake128_large_output_length_stream_prefix=true
shake_output_length_zero_returns_empty_buffer=true
non_xof_sha256_rejects_output_length_option=true
implicit_shake_child_dep0198_default_lengths=true
```

![Node Hash.copy 与 SHAKE 实测：长度参数与弃用警告 终端实测输出截图](/images/node-crypto-hash-copy-shake-outputlength-xof-output.png)

先看 `hash.copy()` 的状态分叉正确性。`hash_copy_branches_match_fresh_hashes=true` 验证对同一 sha256 实例吸收字符串前缀后连续 copy 两份，两条副本分别追加不同后缀、原实例追加第三个后缀，三个摘要两两不同且逐一等于直接对完整拼接输入重新算 sha256 的 hex 结果。`hash_copy_preserves_buffered_binary_state=true` 进一步用十六进制编码喂入二进制字节序列再分叉，分支各自追加不同字节后得到的摘要与对完整字节 Buffer 重算的结果完全一致，说明 copy 克隆的是底层 OpenSSL 哈希状态与已缓冲数据而非只记字符串历史。`hash_copy_returns_independent_live_instance=true` 则确认副本与源对象不是同一引用、两者都是 crypto.Hash 实例且具备 copy/update/digest 方法，副本先 digest 不会把源对象锁死，源对象随后仍能正常 digest 出预期值。

第四项检查把 HMAC 与 Hash 的继承边界划清。`hmac_has_no_copy_and_not_hash_instance=true` 对 createHmac 结果同时断言了五件事：instanceof crypto.Hash 为 false，对象上用 in 运算符查 copy 为 false，copy 属性值 typeof 为 undefined，instanceof crypto.Hmac 为 true，constructor.name 为 Hmac，且 Hash.prototype 上的 isPrototypeOf 检查对该对象返回 false；随后给它 update 字符串再 digest 得到的 hex 与全新同密钥同输入的 Hmac 结果一致。也就是说 Hmac 本身功能正常，只是它和 Hash 在流基类下各自分叉，不存在从 Hash 继承来的 copy 接口，业务代码里不能写通用接口假设所有哈希类对象都能分叉。

接着三组看 SHAKE 显式长度与 XOF 流性质。`shake128_output_length_and_prefix_relation=true` 验证 shake128 指定 16 字节时返回 Buffer 长度为 16 且 hex 长度为 32，指定 64 字节时 digest 传 hex 得到 128 个字符，64 字节 hex 以 16 字节 hex 为精确前缀，且同输入同 16 字节长度的 shake128 与 shake256 摘要不同——输出长度相同不代表算法可互换。`shake256_output_length_and_hex_ratio=true` 对 shake256 确认 16 与 64 字节 Buffer 长度准确、hex 字符串长度严格是字节数两倍（128 个字符）且默认 digest 返回值就是 Buffer 实例。`shake128_large_output_length_stream_prefix=true` 把跨度拉大到 32 字节对 1024 字节：1024 字节 Buffer 转出的 2048 字符 hex 依然以 32 字节的 64 字符 hex 开头，证明 XOF 流前缀性质不受长度大小影响，输出就是从同一无限扩展流里截前 N 字节。

最后三条覆盖边界值、非 XOF 拒绝与版本警告。`shake_output_length_zero_returns_empty_buffer=true` 实测 shake256 与 shake128 的 outputLength 传 0 都被允许，返回的是 Buffer.isBuffer 为 true 且长度为 0 的空 Buffer，hex 转换结果是空字符串而不是抛错。`non_xof_sha256_rejects_output_length_option=true` 验证给定长算法 sha256 的 createHash 传 outputLength 为 16 会同步抛错且错误码精确为 ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH，而不传该选项的 sha256 摘要仍是正常 32 字节。`implicit_shake_child_dep0198_default_lengths=true` 通过 spawnSync 启动带 10 秒超时的子进程跑故意省略 outputLength 的 shake128 和 shake256：子进程退出码 0、signal 为 null、error 为空，stdout 精确等于字符串 16,32，stderr 同时包含 DEP0198 与 outputLength；子进程的 stderr 被完整捕获在内存里没有透传到父进程，因此主脚本 stderr 依然干净。

## 常见报错与排查对照

Node 加密模块报错码层次很细，同样是摘要长度不对，可能来自选项传错位置、类型不对、算法不支持或实例已完成哈希。下面按本机实测错误码与现象整理常见踩坑点，便于对照快速定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 摘要字节数不对且 stderr 出现弃用警告 | 把 outputLength 传给了 digest 方法或根本没传该选项 | 只在 createHash 第二参数选项里写整数 outputLength，digest 只传编码名 |
| createHash 阶段抛 ERR_OUT_OF_RANGE | outputLength 传了负数或 1.5 这类非整数数值 | 传入非负整数，配置值先校验 Number.isInteger 与范围 |
| 配置长度传字符串抛 ERR_INVALID_ARG_TYPE | 环境变量或 JSON 文本里的长度未转成数字类型 | 先用 Number 转换并配合整数校验，拒绝 null 与非数值字符串 |
| 调 hm.copy 提示不是函数 TypeError | Hmac 实例不继承 Hash，原型上没有 copy 方法 | 每个分支新建 createHmac 实例分别 update 前缀与后缀 |
| 对已 digest 的哈希继续操作报终态错误 | copy、二次 digest 或继续 update 已完成实例 | 在第一次 digest 前提前 copy 好分支，每条分支只 digest 一次 |
| 省略长度时测试因 stderr 非空而失败 | Node v26 DEP0198 警告写往 stderr 即使退出码为 0 | 补齐显式 outputLength；旧依赖临时过渡用 --disable-warning 定向屏蔽 |
| 给 sha256 传长度选项报 EVP 非 XOF 错误 | 定长哈希不支持可扩展输出长度参数而非忽略它 | 只对 shake128 或 shake256 传 outputLength，定长算法去掉该选项 |
| Shake 分支 copy 后长度变回 32 字节 | 无参 copy 未继承源实例的自定义 outputLength 选项 | 对 XOF 分支调用 copy 时显式传带 outputLength 的选项对象 |

## XOF 分支 copy 长度与弃用警告精确触发条件

进阶脚本进一步核对参数校验发生的精确阶段、SHAKE 实例 copy 时的长度继承陷阱、XOF 在 Node Hash API 下的一次性终态模型、配置里 undefined 字段与省略属性的等价性以及定向屏蔽弃用警告的启动参数。所有直接 SHAKE 调用仍显式传整数 outputLength，故意测试 undefined 属性与省略长度的场景放在带超时的 spawnSync 子进程内执行并把子进程 stderr 捕获到内存断言，保证父进程 stderr 始终为零字节。

```javascript
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const results = {};

function runCheck(name, fn) {
  try {
    results[name] = (fn() === true);
  } catch {
    results[name] = false;
  }
}

runCheck('shake_negative_and_fractional_length_range_error_stage', () => {
  const checkOne = (val) => {
    let stage = 'createHash';
    try {
      const h = crypto.createHash('shake256', { outputLength: val });
      stage = 'after_createHash';
      h.update('abc');
      stage = 'after_update';
      h.digest();
      return false;
    } catch (err) {
      return stage === 'createHash' && err instanceof RangeError && err.code === 'ERR_OUT_OF_RANGE';
    }
  };
  return checkOne(-1) && checkOne(1.5);
});

runCheck('shake_string_and_null_length_type_error_at_create', () => {
  const checkTypeErr = (val) => {
    let reachedNext = false;
    try {
      crypto.createHash('shake256', { outputLength: val });
      reachedNext = true;
    } catch (err) {
      return !reachedNext && err instanceof TypeError && err.code === 'ERR_INVALID_ARG_TYPE';
    }
    return false;
  };
  const okNumStr = crypto.createHash('shake256', { outputLength: Number('16') }).update('abc').digest().length === 16;
  return checkTypeErr('16') && checkTypeErr(null) && okNumStr;
});

runCheck('hash_operations_after_digest_finalized_code', () => {
  const h = crypto.createHash('sha256').update('x');
  h.digest();
  const codes = [];
  try { h.copy(); } catch (e) { codes.push(e.code); }
  try { h.digest(); } catch (e) { codes.push(e.code); }
  try { h.update('y'); } catch (e) { codes.push(e.code); }
  return (
    codes.length === 3 &&
    codes.every((c) => c === 'ERR_CRYPTO_HASH_FINALIZED')
  );
});

runCheck('xof_copy_without_options_defaults_to_32_bytes', () => {
  const fresh = (s, n) => crypto.createHash('shake256', { outputLength: n }).update(s).digest('hex');
  const xb = crypto.createHash('shake256', { outputLength: 24 }).update('ab');
  const c1 = xb.copy();
  xb.update('c');
  c1.update('c');
  const h0 = xb.digest('hex');
  const h1 = c1.digest('hex');
  return (
    h0.length / 2 === 24 &&
    h1.length / 2 === 32 &&
    h0 === fresh('abc', 24) &&
    h1 === fresh('abc', 32)
  );
});

runCheck('xof_copy_explicit_output_length_overrides_branch', () => {
  const fresh = (s, n) => crypto.createHash('shake256', { outputLength: n }).update(s).digest('hex');
  const xb = crypto.createHash('shake256', { outputLength: 24 }).update('ab');
  const cSame = xb.copy({ outputLength: 24 });
  const cLong = xb.copy({ outputLength: 40 });
  xb.update('z');
  cSame.update('z');
  cLong.update('z');
  const h0 = xb.digest('hex');
  const hSame = cSame.digest('hex');
  const hLong = cLong.digest('hex');
  return (
    h0.length === 48 &&
    hSame.length === 48 &&
    hLong.length === 80 &&
    h0 === fresh('abz', 24) &&
    hSame === h0 &&
    hLong === fresh('abz', 40) &&
    hLong.startsWith(h0)
  );
});

runCheck('shake_second_digest_throws_not_sequential_squeeze', () => {
  const hx = crypto.createHash('shake256', { outputLength: 16 }).update('abc');
  const first = hx.digest();
  let secondCode = null;
  try {
    hx.digest();
  } catch (e) {
    secondCode = e && e.code;
  }
  return Buffer.isBuffer(first) && first.length === 16 && secondCode === 'ERR_CRYPTO_HASH_FINALIZED';
});

runCheck('shake_subarray_slices_consistent_across_lengths', () => {
  const s1 = crypto.createHash('shake128', { outputLength: 8 }).update('abc').digest();
  const s2 = crypto.createHash('shake128', { outputLength: 16 }).update('abc').digest();
  const tailNeeded = crypto.createHash('shake128', { outputLength: 16 }).update('abc').digest().subarray(8, 16);
  const tailAgain = crypto.createHash('shake128', { outputLength: 16 }).update('abc').digest().subarray(8, 16);
  return (
    s1.equals(s2.subarray(0, 8)) &&
    !s1.equals(s2.subarray(8, 16)) &&
    tailNeeded.equals(tailAgain) &&
    tailNeeded.length === 8
  );
});

runCheck('hmac_fork_requires_fresh_instance_and_copy_typeerror', () => {
  const hm = crypto.createHmac('sha256', 'secret').update('common-');
  let typeErrOk = false;
  try {
    hm.copy();
  } catch (e) {
    typeErrOk = e instanceof TypeError;
  }
  const forkA = crypto.createHmac('sha256', 'secret').update('common-A').digest('hex');
  const forkB = crypto.createHmac('sha256', 'secret').update('common-B').digest('hex');
  const reuseOrig = hm.update('C').digest('hex');
  const freshC = crypto.createHmac('sha256', 'secret').update('common-C').digest('hex');
  return typeErrOk && forkA !== forkB && forkA !== reuseOrig && reuseOrig === freshC;
});

runCheck('undefined_output_length_property_triggers_dep0198', () => {
  const childCode = [
    "import crypto from 'node:crypto';",
    "const b = crypto.createHash('shake256', { outputLength: undefined }).update('x').digest();",
    "process.stdout.write(String(b.length));",
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  return (
    !r.error &&
    r.status === 0 &&
    r.stdout === '32' &&
    typeof r.stderr === 'string' &&
    r.stderr.includes('DEP0198')
  );
});

runCheck('disable_warning_flag_suppresses_dep0198_only', () => {
  const childCode = [
    "import crypto from 'node:crypto';",
    "const a = crypto.createHash('shake128').update('abc').digest();",
    "const b = crypto.createHash('shake256').update('abc').digest();",
    "process.stdout.write(a.length + ',' + b.length);",
  ].join('\n');
  const r = spawnSync(
    process.execPath,
    ['--disable-warning=DEP0198', '--input-type=module', '-e', childCode],
    { encoding: 'utf8', timeout: 10000, windowsHide: true },
  );
  return (
    !r.error &&
    r.status === 0 &&
    r.stdout === '16,32' &&
    r.stderr === ''
  );
});

const keys = [
  'shake_negative_and_fractional_length_range_error_stage',
  'shake_string_and_null_length_type_error_at_create',
  'hash_operations_after_digest_finalized_code',
  'xof_copy_without_options_defaults_to_32_bytes',
  'xof_copy_explicit_output_length_overrides_branch',
  'shake_second_digest_throws_not_sequential_squeeze',
  'shake_subarray_slices_consistent_across_lengths',
  'hmac_fork_requires_fresh_instance_and_copy_typeerror',
  'undefined_output_length_property_triggers_dep0198',
  'disable_warning_flag_suppresses_dep0198_only',
];
const failed = keys.filter((k) => results[k] !== true);
if (failed.length > 0) {
  throw new Error('failed checks: ' + failed.join(','));
}
for (const k of keys) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
shake_negative_and_fractional_length_range_error_stage=true
shake_string_and_null_length_type_error_at_create=true
hash_operations_after_digest_finalized_code=true
xof_copy_without_options_defaults_to_32_bytes=true
xof_copy_explicit_output_length_overrides_branch=true
shake_second_digest_throws_not_sequential_squeeze=true
shake_subarray_slices_consistent_across_lengths=true
hmac_fork_requires_fresh_instance_and_copy_typeerror=true
undefined_output_length_property_triggers_dep0198=true
disable_warning_flag_suppresses_dep0198_only=true
```

先看参数校验的精确时机与错误分类。`shake_negative_and_fractional_length_range_error_stage=true` 在 createHash 调用后立即置阶段标记为下一阶段，结果负数 -1 和小数 1.5 抛错时阶段标记仍停留在 createHash：说明这两个值都在创建哈希对象阶段同步抛出，错误是 RangeError 实例且错误码均为 ERR_OUT_OF_RANGE，根本走不到 update 和 digest。`shake_string_and_null_length_type_error_at_create=true` 对照检查类型错误：字符串 16 和 null 同样在 createHash 阶段抛出 TypeError，错误码为 ERR_INVALID_ARG_TYPE 且 createHash 返回行未被执行；而先经 Number 转换得到的整数 16 则正常产出 16 字节 Buffer。两种错误码区分非常实用：RangeError 是数值类型对但取值不合法，ERR_INVALID_ARG_TYPE 是传进来的根本不是 number 类型。

第二组把摘要终态与 copy 时机绑定验证。`hash_operations_after_digest_finalized_code=true` 先对 sha256 实例做一次 digest，随后分别尝试调用 copy、再次 digest 和继续 update，三次捕获到的错误码严格组成三个元素且全部等于 ERR_CRYPTO_HASH_FINALIZED。这说明 finalize 之后实例被彻底封死，想保留中间状态分叉必须在第一次 digest 之前完成 copy；不能在拿到一次摘要后再回头复制状态。配合基础组里 copy 不 finalize 源对象的结论，标准模式很清晰：喂入公共前缀、按需多次 copy 出分支、各分支独立 update 后缀、每个实例只调用一次 digest。

第三组是进阶里最容易踩中的 SHAKE 专属 copy 陷阱。`xof_copy_without_options_defaults_to_32_bytes=true` 对指定 24 字节 outputLength 的 shake256 吸收前两个字节后无参 copy 一份，再让原实例与副本分别吸收第三个字节：原实例 digest 出 24 字节且与显式 24 字节新算结果相等，但无参 copy 出来的分支 digest 出了 32 字节并且与显式 32 字节新算结果相等，整个过程 stderr 没有任何警告。也就是说无参 copy 没有把原实例的 24 字节长度配置带到新分支上，而是静默落回 32 字节默认输出。`xof_copy_explicit_output_length_overrides_branch=true` 给出正确姿势：显式 copy 并传 outputLength 为 24 时分支得到 24 字节且与原实例摘要完全相同；显式传 40 时分支得到 40 字节并匹配同输入显式 40 字节新算结果，同时 40 字节 hex 以原实例 24 字节 hex 为前缀。对 SHAKE 实例来说，copy 时也像 createHash 一样永远显式写 outputLength，才是最稳妥的习惯。

最后四组澄清 XOF 流式挤压想象与配置边界。`shake_second_digest_throws_not_sequential_squeeze=true` 验证对同一个 shake256 实例第一次 digest 16 字节成功后再调一次 digest 会抛 ERR_CRYPTO_HASH_FINALIZED：虽然底层算法是可扩展流，Node 的 Hash 接口语义仍是一次性输出指定长度然后终结，不能靠连续两次 digest 从同一对象里接出两段不同的流。`shake_subarray_slices_consistent_across_lengths=true` 因此给出非重叠切片的正确取法：8 字节摘要精确等于 16 字节摘要的前 8 字节子数组，而 16 字节摘要的第 8 到 16 字节切片与第一个 8 字节切片不相等（是流上的下一段而非重复块），两次独立计算的 16 字节摘要取出第 8 到 16 字节子数组也完全相等且长度 8，所以想要后续区段就用更大 outputLength 算一次再 subarray。`hmac_fork_requires_fresh_instance_and_copy_typeerror=true` 补上 HMAC 侧结论：直接调用 hm.copy 确实抛 TypeError 实例，而改为为每个分支新建 createHmac 并分别 update 共享前缀后，两条分支摘要互不冲突且原 hm 继续 update 第三条后缀的结果也与全新同输入实例一致。`undefined_output_length_property_triggers_dep0198=true` 在子进程传对象字面量属性值为 undefined：子进程正常退出且 stdout 为字符串 32，stderr 含 DEP0198，证明写了键但值 undefined 与省略键效果相同。`disable_warning_flag_suppresses_dep0198_only=true` 最后用启动参数定向屏蔽 DEP0198 跑同样省略长度的子进程：退出码 0、stdout 保持 16,32 且子 stderr 严格等于空字符串，父进程全程 stderr 干净。

## 注意事项与适用边界

- outputLength 只接受 number 类型的非负整数，布尔值、字符串与 null 都会按参数类型错误拒绝；把配置读入后务必先转换并用 Number.isInteger 配合非负范围检查，避免把布尔 true 当成 1 字节用。
- SHAKE 摘要确定性只取决于算法名、输入字节与 outputLength，跨平台完全一致；但十六进制字符串长度是字节数两倍，把 hex 字符数当字节数比较长度是常见低级失误，优先比较 Buffer。
- DEP0198 警告文本里带有进程 PID，子进程测试断言包含 DEP0198 与 outputLength 子串即可，不要断言 stderr 完整相等或把整段 stderr 打印到主脚本输出。
- --disable-warning=DEP0198 只是临时过渡手段，让旧代码仍按默认 16 或 32 字节输出且不告警；长期应给所有 SHAKE 的 createHash 显式写出长度，避免未来默认值变动。

