---
title: Node createCipheriv 元数据预检与 GCM 认证失败陷阱
slug: node-crypto-symmetric-cipherinfo-fips-gcm-pitfalls
summary: GCM 解密在 final 前就吐出明文，认证失败抛的 Error 还没有 code 属性，排查不能只看错误码。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-28'
publishedAt: '2026-12-28'
tags:
- nodejs
- crypto
- aes-gcm
- createcipheriv
---

在 Node.js 里用 node:crypto 的 createCipheriv 与 createDecipheriv 做对称加密时，套件元数据查询、参数预检报错类型、填充块输出时机和 AES-GCM 认证失败形态都很容易与直觉不符。

元数据查询本身就有几处反直觉细节。getCipherInfo 查不到返回 undefined 不抛错，首参支持名称与整数 NID；第二参 options 是匹配约束：给 CBC 传 32 字节密钥长查不到，给 GCM 传 16 字节 IV 长却会写进返回的 ivLength。chacha20-poly1305 的 blockSize 属性存在但值为 undefined，in 和 Object.keys 可见而 JSON.stringify 会丢。且 aes-256-gcm 的 name 返回短名 id-aes256-gcm，blockSize 报 1 而非 16。

加解密阶段的报错要分成两层看。JS 层参数预校验里，密钥长度错给 RangeError 配 ERR_CRYPTO_INVALID_KEYLEN，IV 长度错却给 TypeError 配 ERR_CRYPTO_INVALID_IV，套件名不存在则 name 是基类 Error；现代 Node 下给 ECB 传 undefined 或省略第三参 IV 都会报 ERR_INVALID_ARG_TYPE，显式传 null 才稳妥。底层 OpenSSL 在 final 阶段抛出的 ERR_OSSL 错误码可能受进程内错误队列状态干扰，所以本篇底层失败断言全部放进独立子进程隔离验证，业务侧则建议先自己预检块长度。

最危险的是 AES-256-GCM 的认证解密边界。我们在独立子进程里实测确认：无论 tag 内容被改、漏传 tag，还是密文首字节被翻转 1 位，解密器的 update 在 final 前就把全部 31 字节结果吐出来了，直到 final 才抛出一个 name 为 Error、身上没有 code 属性的异常。密文未改而 tag 错时，update 吐出的就是完整真明文；密文被翻一位时，update 输出的对应位也跟着变。本篇全部用固定 Buffer 与已知测试向量做确定性验证，不使用随机数或其他接口形态。

## 操作与核心参数

下面的 Node 核心脚本全部在同一个进程内运行且不依赖随机数，先演示 getCipherInfo 的查询特征：打印 aes-256-gcm 的规范化 name（id-aes256-gcm）、blockSize 为 1 和默认 ivLength 为 12，确认给 aes-128-cbc 请求 32 字节密钥长度时返回 undefined，再对照 chacha20-poly1305 的 blockSize 键在对象里存在但在 JSON 串里消失。

随后脚本用 FIPS-197 标准向量验证 AES-128-ECB 无填充加密的密文十六进制精确为 69c4 开头那串已知答案，演示 CBC 在明文刚好 16 字节时 update 出 16 字节、final 再追加 16 字节填充块使总长变 32，并捕获给 ECB 传 undefined IV 的 ERR_INVALID_ARG_TYPE 与 GCM 提前取标签的 ERR_CRYPTO_INVALID_STATE。最后用固定的 32 字节密钥和 12 字节 IV 打印 GCM 密文与标签的已知十六进制，并完成一次标签校验通过的解密往返。

```javascript
import crypto from 'node:crypto';

const gcmInfo = crypto.getCipherInfo('aes-256-gcm');
console.log('gcm_info_name=' + gcmInfo.name + ' blockSize=' + gcmInfo.blockSize + ' ivLength=' + gcmInfo.ivLength);
console.log('cbc_32key_match_is_undef=' + (crypto.getCipherInfo('aes-128-cbc', { keyLength: 32 }) === undefined));
const chacha = crypto.getCipherInfo('chacha20-poly1305');
console.log('chacha_has_key=' + ('blockSize' in chacha) + ' json_has_key=' + JSON.stringify(chacha).includes('blockSize'));

const k16 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const p16 = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const iv16 = Buffer.alloc(16, 0x11);
const ecb = crypto.createCipheriv('aes-128-ecb', k16, null);
ecb.setAutoPadding(false);
const ctEcb = Buffer.concat([ecb.update(p16), ecb.final()]);
console.log('fips197_ecb=' + ctEcb.toString('hex'));

const cbc = crypto.createCipheriv('aes-128-cbc', k16, iv16);
const uCbc = cbc.update(p16);
const fCbc = cbc.final();
console.log('cbc_block_multiple_lens=' + [uCbc.length, fCbc.length].join(',') + ' ct_len=' + (uCbc.length + fCbc.length));

try {
  crypto.createCipheriv('aes-128-ecb', k16, undefined);
} catch (e) {
  console.log('ecb_undef_iv_code=' + e.code);
}

const k32 = Buffer.alloc(32, 0x22);
const iv12 = Buffer.alloc(12, 0x33);
const plain = Buffer.from('Hello GCM deterministic payload', 'ascii');
const enc = crypto.createCipheriv('aes-256-gcm', k32, iv12);
try { enc.getAuthTag(); } catch (e) { console.log('early_tag_code=' + e.code); }
const ctG = Buffer.concat([enc.update(plain), enc.final()]);
const tag = enc.getAuthTag();
console.log('gcm_ct_hex=' + ctG.toString('hex'));
console.log('gcm_tag_hex=' + tag.toString('hex'));
const dec = crypto.createDecipheriv('aes-256-gcm', k32, iv12);
dec.setAuthTag(tag);
const back = Buffer.concat([dec.update(ctG), dec.final()]);
console.log('gcm_roundtrip_ok=' + back.equals(plain));
```

| 接口 / 参数 | 作用与默认语义 | 本机实测返回值与坑点 |
|---|---|---|
| getCipherInfo(nameOrNid, options) | 查询套件元数据，首参支持小写或大写字符串名以及整数 NID | 查不到返回 undefined 不抛错；name 可能返回 OID 短名；非字符串对象入参抛 ERR_INVALID_ARG_TYPE |
| getCipherInfo 的 options 过滤参 | 用 keyLength 和 ivLength 等条件约束匹配，默认不填则按套件常规参数 | 固定 keyLength 不匹配返回 undefined；GCM 支持的 ivLength 会在匹配通过后写入返回对象 |
| createCipheriv(name, key, iv) | 创建 Cipheriv 同步加解密流对象，密钥与 IV 用字节 Buffer 传入最明确 | JS 层参数预校验错误码稳定；ECB 第三参须显式传 null，传 undefined 或省略会报类型错误 |
| cipher.setAutoPadding(flag) | 设置 CBC 等分组模式是否启用 PKCS#7 自动填充，默认开启 | 16 字节整数倍明文开启填充时 final 额外吐出整块 16 字节；关掉后要求块对齐否则 final 抛错 |
| cipher.update 流式数据喂入方法 | 喂入明文并立即返回当前可产出的密文块，内部自行缓冲零头字节 | 任意切分多次喂入不改变拼接后的最终密文；分组模式残块在凑满前 update 输出长度可为零 |
| cipher.final 与 getAuthTag | final 冲刷剩余块与填充；GCM 加密端在 final 之后调 getAuthTag 取标签 | GCM 提前取标签抛 ERR_CRYPTO_INVALID_STATE；final 后重复取标签内容相等 |
| decipher.setAuthTag(tag) | 解密端设置期望的认证标签，标签长度须符合预期 authTagLength | 8 字节短标签当场抛 ERR_CRYPTO_INVALID_AUTH_TAG；长度对但内容错或没设标签都拖到 final 才报错 |

## 用固定向量回归校验对称加密配置与参数预检流程

设想你在 Node 服务里封装一个对称加解密模块，配置中心允许运维填写套件名称、密钥长度和 IV 长度。上线前你想用一组固定密钥与 IV 在 CI 里做确定性的已知答案测试，确保当前 Node 与 OpenSSL 环境的填充规则和 GCM 标签长度符合预期，并让配置错误在创建加密器之前就暴露出来。

前置预检直接用 getCipherInfo 而不是裸调 createCipheriv 试错：先确认返回值不是 undefined，再核对 info 的 keyLength 和 ivLength。比对名字时留意 name 可能是 id-aes256-gcm 这种 OID 短名；打印元数据排错也别只看 JSON.stringify，因为 undefined 值字段会被静默省略。若用 AES-128-ECB 做测试，第三参务必显式写 null，不要用 undefined 占位。

做 GCM 业务解密时，把 update 和 final 返回的 Buffer 先收进数组暂存，只有 final 顺利返回后才拼接使用，任何一步抛错都整批丢弃并返回统一失败提示，不要按 e.code 过滤解密失败。测试里写死 key 和 IV 是为了逐字节复现结果，生产环境则绝不能在同一个密钥下复用固定 IV，必须为每条消息生成唯一随机 nonce。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import crypto from 'node:crypto';

function errCodeName(fn) {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.name + '|' + (e.code === undefined ? 'NOCODE' : e.code); }
}

function runCheck(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

const k16 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const p16 = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const iv11 = Buffer.alloc(16, 0x11);

function cbcRun(chunks, autoPad) {
  const c = crypto.createCipheriv('aes-128-cbc', k16, iv11);
  c.setAutoPadding(autoPad);
  const us = chunks.map(ch => c.update(ch));
  const f = c.final();
  return { lens: [...us.map(x => x.length), f.length], ct: Buffer.concat([...us, f]) };
}

const checks = [
  ['ciphers_and_macs_lists_wellformed', () => {
    const c = crypto.getCiphers();
    const m = crypto.getMacs();
    const cOk = c.length > 20 && new Set(c).size === c.length
      && c.every(s => typeof s === 'string' && s.length > 0 && s === s.toLowerCase())
      && ['aes-256-gcm', 'aes-128-cbc', 'aes-128-ecb', 'chacha20-poly1305'].every(n => c.includes(n));
    const mOk = m.length > 2 && new Set(m).size === m.length
      && m.every(s => typeof s === 'string' && s.length > 0 && s === s.toLowerCase());
    return cOk && mOk;
  }],
  ['cipherinfo_gcm_exact_json_case', () => {
    const j = '{"mode":"gcm","name":"id-aes256-gcm","nid":901,"keyLength":32,"blockSize":1,"ivLength":12}';
    const info = crypto.getCipherInfo('aes-256-gcm');
    return JSON.stringify(info) === j
      && JSON.stringify(crypto.getCipherInfo('AES-256-GCM')) === j
      && info.mode === 'gcm' && info.name === 'id-aes256-gcm' && info.nid === 901
      && info.keyLength === 32 && info.blockSize === 1 && info.ivLength === 12;
  }],
  ['cipherinfo_cbc_exact_json_fields', () => {
    const j = '{"mode":"cbc","name":"aes-128-cbc","nid":419,"keyLength":16,"blockSize":16,"ivLength":16}';
    const info = crypto.getCipherInfo('aes-128-cbc');
    return JSON.stringify(info) === j
      && JSON.stringify(crypto.getCipherInfo('AES-128-CBC')) === j
      && info.mode === 'cbc' && info.keyLength === 16 && info.blockSize === 16 && info.ivLength === 16;
  }],
  ['cipherinfo_chacha_undefined_blocksize', () => {
    const chacha = crypto.getCipherInfo('chacha20-poly1305');
    return chacha.mode === 'stream' && chacha.keyLength === 32 && chacha.ivLength === 12
      && chacha.blockSize === undefined
      && typeof chacha.blockSize === 'undefined'
      && 'blockSize' in chacha
      && Object.keys(chacha).includes('blockSize')
      && !JSON.stringify(chacha).includes('blockSize');
  }],
  ['cipherinfo_nid_lookup_unknown_undef', () => {
    return crypto.getCipherInfo('no-such-cipher-xyz-123') === undefined
      && crypto.getCipherInfo(123) === undefined
      && crypto.getCipherInfo(901).name === 'id-aes256-gcm'
      && crypto.getCipherInfo(419).name === 'aes-128-cbc'
      && crypto.getCipherInfo(901).keyLength === 32;
  }],
  ['cipherinfo_options_match_not_override', () => {
    return crypto.getCipherInfo('aes-128-cbc', { keyLength: 32 }) === undefined
      && JSON.stringify(crypto.getCipherInfo('aes-128-cbc', { keyLength: 16 })) === JSON.stringify(crypto.getCipherInfo('aes-128-cbc'))
      && crypto.getCipherInfo('aes-256-gcm', { ivLength: 16 }).ivLength === 16
      && JSON.stringify(crypto.getCipherInfo('aes-256-gcm', { ivLength: 16 })) === '{"mode":"gcm","name":"id-aes256-gcm","nid":901,"keyLength":32,"blockSize":1,"ivLength":16}'
      && crypto.getCipherInfo('aes-256-gcm', { keyLength: 16 }) === undefined;
  }],
  ['cipherinfo_bad_option_arg_types', () => {
    return errCodeName(() => crypto.getCipherInfo({})) === 'TypeError|ERR_INVALID_ARG_TYPE'
      && errCodeName(() => crypto.getCipherInfo('aes-128-cbc', true)) === 'TypeError|ERR_INVALID_ARG_TYPE';
  }],
  ['create_cipheriv_js_param_taxonomy', () => {
    return errCodeName(() => crypto.createCipheriv('aes-128-cbc', Buffer.alloc(10), iv11)) === 'RangeError|ERR_CRYPTO_INVALID_KEYLEN'
      && errCodeName(() => crypto.createCipheriv('aes-128-cbc', k16, Buffer.alloc(8))) === 'TypeError|ERR_CRYPTO_INVALID_IV'
      && errCodeName(() => crypto.createCipheriv('aes-128-ecb', k16, iv11)) === 'TypeError|ERR_CRYPTO_INVALID_IV'
      && errCodeName(() => crypto.createCipheriv('no-such-cipher-abc', k16, iv11)) === 'Error|ERR_CRYPTO_UNKNOWN_CIPHER'
      && errCodeName(() => crypto.createCipheriv('aes-128-cbc', 123, iv11)) === 'TypeError|ERR_INVALID_ARG_TYPE';
  }],
  ['ecb_explicit_null_iv_fips197', () => {
    const ecb = crypto.createCipheriv('aes-128-ecb', k16, null);
    ecb.setAutoPadding(false);
    const ct = Buffer.concat([ecb.update(p16), ecb.final()]);
    const dec = crypto.createDecipheriv('aes-128-ecb', k16, null);
    dec.setAutoPadding(false);
    const back = Buffer.concat([dec.update(ct), dec.final()]);
    return ct.length === 16
      && ct.toString('hex') === '69c4e0d86a7b0430d8cdb78070b4c55a'
      && back.equals(p16)
      && errCodeName(() => crypto.createCipheriv('aes-128-ecb', k16, undefined)) === 'TypeError|ERR_INVALID_ARG_TYPE'
      && errCodeName(() => crypto.createCipheriv('aes-128-ecb', k16)) === 'TypeError|ERR_INVALID_ARG_TYPE'
      && errCodeName(() => crypto.createCipheriv('aes-128-cbc', k16, '0123456789abcdef')) === 'NO_ERR';
  }],
  ['cbc_pkcs7_lens_hex_chunk_prefix', () => {
    const padW = cbcRun([p16], true);
    const padS = cbcRun([p16.subarray(0, 1), p16.subarray(1, 9), p16.subarray(9)], true);
    const nopW = cbcRun([p16], false);
    return JSON.stringify(padW.lens) === '[16,16]'
      && padW.ct.length === 32
      && padW.ct.equals(padS.ct)
      && padW.ct.toString('hex') === '528dda1569a377275b492c6d90bf1308a9214ba575c09da074ab26888ce58220'
      && JSON.stringify(nopW.lens) === '[16,0]'
      && nopW.ct.toString('hex') === '528dda1569a377275b492c6d90bf1308'
      && padW.ct.subarray(0, 16).equals(nopW.ct);
  }],
];

const results = checks.map(([k, fn]) => [k, runCheck(fn)]);
const bad = results.filter(r => r[1] !== true);
if (results.length !== 10 || new Set(results.map(r => r[0])).size !== 10 || bad.length > 0) {
  process.stderr.write('FAILED: ' + bad.map(r => r[0]).join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(r => r[0] + '=true').join('\n') + '\n');
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ciphers_and_macs_lists_wellformed=true
cipherinfo_gcm_exact_json_case=true
cipherinfo_cbc_exact_json_fields=true
cipherinfo_chacha_undefined_blocksize=true
cipherinfo_nid_lookup_unknown_undef=true
cipherinfo_options_match_not_override=true
cipherinfo_bad_option_arg_types=true
create_cipheriv_js_param_taxonomy=true
ecb_explicit_null_iv_fips197=true
cbc_pkcs7_lens_hex_chunk_prefix=true
```

![Node createCipheriv 元数据预检与 GCM 认证失败陷阱 终端实测输出截图](/images/node-crypto-symmetric-cipherinfo-fips-gcm-pitfalls-output.png)

基础脚本前三项把套件枚举与两份核心元数据精确钉死。`ciphers_and_macs_lists_wellformed=true` 没有硬编码列表总长度（OpenSSL 编译选项和 provider 不同会增减列表长度），而是断言 getCiphers 长度大于 20、Set 去重后数量不变、每项都是非空小写字符串，并包含 aes-256-gcm、aes-128-cbc、aes-128-ecb 与 chacha20-poly1305 四个常见套件；getMacs 同样满足长度大于 2、无重复、全小写非空字符串（只枚举名字，不调任何实验性 MAC 工厂接口）。`cipherinfo_gcm_exact_json_case=true` 验证 aes-256-gcm 返回对象的完整 JSON 串与预期固定字符串全等：共 6 个字段，mode 是 gcm，规范化 name 是 id-aes256-gcm 而非查询别名 aes-256-gcm，nid 是数字 901，keyLength 为 32（单位字节），blockSize 是 1 而非 AES 块大小 16（GCM 按流式字节产出密文），默认 ivLength 为 12；传全大写 AES-256-GCM 查询得到的 JSON 完全一致。`cipherinfo_cbc_exact_json_fields=true` 对 aes-128-cbc 同样验证全串相等：mode 为 cbc、name 为 aes-128-cbc、nid 为 419，keyLength、blockSize、ivLength 三个值全部是 16，全大写查询结果也一致。注意这两个长度字段单位都是字节而非比特。

第 4 到第 6 项展示对象序列化与参数匹配里的反常细节。`cipherinfo_chacha_undefined_blocksize=true` 先确认 chacha20-poly1305 的 mode 是 stream、keyLength 32、ivLength 12，再对 blockSize 连做五个判断并全部成立：读取值严格等于 undefined、typeof 为 undefined，可是 in 判断键存在为 true、Object.keys 数组里包含 blockSize，而 JSON.stringify 结果里却不含 blockSize 子串。根源在于它是自有可枚举属性但值恰好是 undefined（流密码没有分组块大小概念），而 JSON.stringify 规范会静默丢弃值为 undefined 的键。排错时判键存在用 in，别只看 JSON 日志。`cipherinfo_nid_lookup_unknown_undef=true` 说明 getCipherInfo 的查空行为：不存在的字符串名返回 undefined 不抛错，传无效整数 123 也返回 undefined；但传有效 NID 901 返回对象且 name 是 id-aes256-gcm、keyLength 是 32，传 NID 419 返回 name 为 aes-128-cbc——首参同时支持名称和整数 NID 两种寻址方式。`cipherinfo_options_match_not_override=true` 把 options 语义测透：给 aes-128-cbc 传 keyLength 32 返回 undefined（固定 16 字节密钥的套件不会按请求强行改 keyLength，而是匹配不上），传 keyLength 16 则返回与默认调用 JSON 全等的对象；给 aes-256-gcm 传 ivLength 16 却返回了对象且 ivLength 变成请求的 16，完整 JSON 也与预期含 16 的串一致，但给 AES-256-GCM 传 keyLength 16 同样返回 undefined。可见 options 是匹配过滤器：固定参数不符就查不到，而 GCM 的可变 ivLength 匹配通过后会反映在返回对象里。

第 7 和第 8 项把参数错误的类型与 code 分布测成了一张清晰对照表。`cipherinfo_bad_option_arg_types=true` 验证 getCipherInfo 首参传普通对象 {} 以及第二参 options 传布尔 true 两种错误调用：两者都抛 TypeError 且 e.code 精确为 ERR_INVALID_ARG_TYPE（脚本辅助函数拼成 name 加竖线加 code 的内部标记做等值断言，最终 stdout 只输出纯 ASCII 布尔行）。`create_cipheriv_js_param_taxonomy=true` 在主进程内连续测五个 createCipheriv 预校验错误，这些都是 JS 层在进 OpenSSL 之前就抛出的错误，code 不经过底层错误队列所以非常稳定：给 aes-128-cbc 传 10 字节密钥抛 RangeError 配 code ERR_CRYPTO_INVALID_KEYLEN；传 8 字节 IV 却抛 TypeError 配 ERR_CRYPTO_INVALID_IV——同样是长度参数错误，密钥长度给 RangeError 而 IV 长度给 TypeError，构造器类并不统一；给 aes-128-ecb 传一个长度合法的 16 字节 IV Buffer 也报 TypeError 配 ERR_CRYPTO_INVALID_IV（ECB 不接受 IV，IV 参数形式合法也没用）；传不存在的套件名时抛出的 e.name 只是基类 Error，code 为 ERR_CRYPTO_UNKNOWN_CIPHER；把密钥传成数字 123 则报 TypeError 配 ERR_INVALID_ARG_TYPE。封装时优先检查 e.code 是否属于 ERR_CRYPTO_ 或 ERR_INVALID_ARG_TYPE 集合，别只靠 instanceof 分类。

最后两项用标准向量与精确分块长度展示字节层面的行为。`ecb_explicit_null_iv_fips197=true` 采用 FIPS-197 附录的官方测试向量：密钥 hex 000102030405060708090a0b0c0d0e0f、明文 hex 00112233445566778899aabbccddeeff，createCipheriv 选 aes-128-ecb 第三参显式传 null 并 setAutoPadding(false)，拼接 update 与 final 得到精确 16 字节密文，hex 精确等于官方答案 69c4e0d86a7b0430d8cdb78070b4c55a；用同样 null IV 和无填充的解密器解回，结果与明文 Buffer.equals 相等。同一项还测了现代 Node 的版本细节：给 ECB 第三参传 undefined 或直接省略第三参，都会抛 TypeError 配 ERR_INVALID_ARG_TYPE（过不了 JS 参数类型预检，并没有把 undefined 当无 IV），因此 ECB 的 IV 位置请老老实实写 null；CBC 第三参传 16 字符 ASCII 字符串 IV 实测也能通过，但仍建议用 Buffer 明确字节。`cbc_pkcs7_lens_hex_chunk_prefix=true` 在 16 字节全 0x11 的固定 IV 下测 CBC 默认 PKCS#7 填充：对恰好 16 字节明文，update 立即输出 16 字节，final 再输出额外 16 字节，长度对 JSON 串精确是 [16,16]，总长 32 字节，密文 hex 精确是 528dda1569a377275b492c6d90bf1308a9214ba575c09da074ab26888ce58220——当明文刚好整块时 PKCS#7 必须再补一个整块的填充字节让解密端无歧义剥离，所以密文反而比明文多 16 字节，且填充块是在 final 才出来的。把明文按 1、8、7 字节分三次 update 后拼接密文与一次喂入相等，说明内部缓冲零头字节、切分不改变最终密文。setAutoPadding(false) 时长度对为 [16,0]，密文正好是带填充密文的前 16 字节前缀，无填充只去掉尾部填充块。

## 常见报错与排查对照

下面这张表汇总了对称加密与元数据预检中最常撞见的报错或反常现象。请特别注意区分异常来自 JS 层参数预校验（code 稳定且带 ERR_CRYPTO_ 前缀）还是 OpenSSL 底层 final 阶段失败。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: ERR_CRYPTO_INVALID_IV | CBC 的 IV 字节长度不对，或给 ECB 传了非空 Buffer IV | 按 getCipherInfo 的 ivLength 核对字节长度，ECB 第三参显式传 null |
| RangeError: ERR_CRYPTO_INVALID_KEYLEN | 密钥 Buffer 的字节长度与套件要求的 keyLength 不一致 | 先用 getCipherInfo 核对 keyLength 字节数再传入密钥 |
| Error: ERR_CRYPTO_UNKNOWN_CIPHER | 传给 createCipheriv 的套件名称不存在（name 为基类 Error） | 先用 getCiphers 或 getCipherInfo 预查套件名，过滤串统一转小写 |
| TypeError: ERR_INVALID_ARG_TYPE | 密钥或 options 传了数字布尔对象等错误类型，或 ECB 第三参传 undefined | 密钥用 Buffer，options 传对象字面量，ECB 的 IV 位置明确写 null |
| Error: ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH | 无填充模式输入未凑满分组整数倍，final 阶段才报错 | 开启填充或提前按块长预检输入长度，底层 OpenSSL 失败码断言用子进程隔离 |
| Error: ERR_OSSL_BAD_DECRYPT | 加解密两侧 autoPadding 设置不匹配或密文不完整导致填充校验失败 | 保持两侧 autoPadding 严格配对，确认密文分块完整后再解密 |
| Error: ERR_CRYPTO_INVALID_STATE | 在 Cipheriv 尚未调用 final 时提前调用 getAuthTag | 严格按 update 到 final 再到 getAuthTag 的顺序取认证标签 |
| TypeError: ERR_CRYPTO_INVALID_AUTH_TAG | setAuthTag 传入的标签字节长度不符合预期 authTagLength | 在 setAuthTag 前检查 tag.length 与协商好的标签长度一致 |

## GCM 解密未验证明文与无 code 异常的安全边界

进阶脚本把重点放在 GCM 认证加密的生命周期与失败现场：先用独立子进程隔离验证 CBC 底层 OpenSSL 错误码，再实测 GCM 固定向量、提前取标签报错、重复取标签、setAuthTag 在 final 前补设、三种认证失败下 update 已吐出明文的铁证，以及 authTagLength 和非 12 字节 IV 的配对往返。

```javascript
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

function errCodeName(fn) {
  try { fn(); return 'NO_ERR'; } catch (e) { return e.name + '|' + (e.code === undefined ? 'NOCODE' : e.code); }
}

function runCheck(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function runChild(body) {
  const ch = spawnSync(process.execPath, ['--input-type=module', '-e', body], { encoding: 'utf8', timeout: 15000 });
  return { status: ch.status, stderr: ch.stderr, out: ch.stdout ? ch.stdout.trim() : '' };
}

const k16 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const p16 = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const iv11 = Buffer.alloc(16, 0x11);
const k32 = Buffer.alloc(32, 0x22);
const iv12 = Buffer.alloc(12, 0x33);
const plain = Buffer.from('Hello GCM deterministic payload', 'ascii');

function cbcRun(chunks, autoPad) {
  const c = crypto.createCipheriv('aes-128-cbc', k16, iv11);
  c.setAutoPadding(autoPad);
  const us = chunks.map(ch => c.update(ch));
  const f = c.final();
  return { lens: [...us.map(x => x.length), f.length], ct: Buffer.concat([...us, f]) };
}

const childPreCbc = "import crypto from 'node:crypto';\nconst k16 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'); const p16 = Buffer.from('00112233445566778899aabbccddeeff', 'hex'); const iv11 = Buffer.alloc(16, 0x11);\n";
const childPreGcm = "import crypto from 'node:crypto';\nconst k32 = Buffer.alloc(32, 0x22), iv12 = Buffer.alloc(12, 0x33), plain = Buffer.from('Hello GCM deterministic payload', 'ascii');\n";

const checks = [
  ['cbc_decrypt_roundtrips_nonblock', () => {
    const padW = cbcRun([p16], true);
    const nopW = cbcRun([p16], false);
    const dPad = crypto.createDecipheriv('aes-128-cbc', k16, iv11);
    const backPad = Buffer.concat([dPad.update(padW.ct), dPad.final()]);
    const dNp = crypto.createDecipheriv('aes-128-cbc', k16, iv11);
    dNp.setAutoPadding(false);
    const backNp = Buffer.concat([dNp.update(nopW.ct), dNp.final()]);
    const msg = Buffer.from('0123456789abc', 'ascii');
    const c3 = crypto.createCipheriv('aes-128-cbc', k16, iv11);
    const ct3 = Buffer.concat([c3.update(msg), c3.final()]);
    const d3 = crypto.createDecipheriv('aes-128-cbc', k16, iv11);
    const back3 = Buffer.concat([d3.update(ct3), d3.final()]);
    return backPad.equals(p16) && backNp.equals(p16) && msg.length === 13 && back3.equals(msg);
  }],
  ['child_cbc_nopad_partial_block_code', () => {
    const body = "const c = crypto.createCipheriv('aes-128-cbc', k16, iv11); c.setAutoPadding(false); const u = c.update(Buffer.from([1,2,3])); try { c.final(); console.log('NO_ERR'); } catch (e) { console.log('uLen=' + u.length + '|' + e.name + '|' + (e.code === undefined ? 'UNDEF' : e.code)); }\n";
    const r = runChild(childPreCbc + body);
    return r.status === 0 && r.stderr === '' && r.out === 'uLen=0|Error|ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH';
  }],
  ['child_cbc_cross_pad_bad_decrypt', () => {
    const body = "const c = crypto.createCipheriv('aes-128-cbc', k16, iv11); c.setAutoPadding(false); const ct = Buffer.concat([c.update(p16), c.final()]); const d = crypto.createDecipheriv('aes-128-cbc', k16, iv11); const du = d.update(ct); try { d.final(); console.log('NO_ERR'); } catch (e) { console.log('uLen=' + du.length + '|' + e.name + '|' + (e.code === undefined ? 'UNDEF' : e.code)); }\n";
    const r = runChild(childPreCbc + body);
    return r.status === 0 && r.stderr === '' && r.out === 'uLen=0|Error|ERR_OSSL_BAD_DECRYPT';
  }],
  ['gcm_fixed_vector_lens_chunk_eq', () => {
    const g1 = crypto.createCipheriv('aes-256-gcm', k32, iv12);
    const u1a = g1.update(plain.subarray(0, 5));
    const u1b = g1.update(plain.subarray(5));
    const f1 = g1.final();
    const tag1 = g1.getAuthTag();
    const g2 = crypto.createCipheriv('aes-256-gcm', k32, iv12);
    const ct2 = Buffer.concat([g2.update(plain), g2.final()]);
    const tag2 = g2.getAuthTag();
    return plain.length === 31
      && u1a.length + u1b.length === 31 && f1.length === 0 && tag1.length === 16
      && ct2.toString('hex') === '3ea6aa861a0c312b45cdff1561b47fff4ccf02f42cd90ad17ab6519af1ee66'
      && tag1.toString('hex') === '1742c76b0c8a9b9fdf5aa46044936056'
      && ct2.equals(Buffer.concat([u1a, u1b, f1]))
      && tag1.equals(tag2);
  }],
  ['gcm_early_tag_err_repeat_after_final', () => {
    const g = crypto.createCipheriv('aes-256-gcm', k32, iv12);
    const early = errCodeName(() => g.getAuthTag());
    const ct = Buffer.concat([g.update(plain), g.final()]);
    const t1 = g.getAuthTag();
    const t2 = g.getAuthTag();
    return early === 'Error|ERR_CRYPTO_INVALID_STATE' && ct.length === 31 && t1.length === 16 && t1.equals(t2);
  }],
  ['gcm_decrypt_tag_before_final_ok', () => {
    const g = crypto.createCipheriv('aes-256-gcm', k32, iv12);
    const ct = Buffer.concat([g.update(plain), g.final()]);
    const tag = g.getAuthTag();
    const d1 = crypto.createDecipheriv('aes-256-gcm', k32, iv12);
    d1.setAuthTag(tag);
    const ok1 = Buffer.concat([d1.update(ct), d1.final()]).equals(plain);
    const d2 = crypto.createDecipheriv('aes-256-gcm', k32, iv12);
    const u2 = d2.update(ct);
    d2.setAuthTag(tag);
    const f2 = d2.final();
    return ok1 && Buffer.concat([u2, f2]).equals(plain);
  }],
  ['child_gcm_wrong_or_missing_tag_unverified', () => {
    const body = `
const g = crypto.createCipheriv('aes-256-gcm', k32, iv12);
const ct = Buffer.concat([g.update(plain), g.final()]);
const tag = Buffer.from(g.getAuthTag()); tag[0] ^= 1;
const d = crypto.createDecipheriv('aes-256-gcm', k32, iv12); d.setAuthTag(tag);
const u = d.update(ct);
try { d.final(); console.log('NO_ERR_1'); } catch (e) { console.log('wrongTag uLen=' + u.length + ' eq=' + u.equals(plain) + ' name=' + e.name + ' inCode=' + ('code' in e) + ' ct=' + typeof e.code); }
const d2 = crypto.createDecipheriv('aes-256-gcm', k32, iv12);
const u2 = d2.update(ct);
try { d2.final(); console.log('NO_ERR_2'); } catch (e) { console.log('noTag uLen=' + u2.length + ' eq=' + u2.equals(plain) + ' name=' + e.name + ' inCode=' + ('code' in e) + ' ct=' + typeof e.code); }
`;
    const r = runChild(childPreGcm + body);
    const expected = [
      'wrongTag uLen=31 eq=true name=Error inCode=false ct=undefined',
      'noTag uLen=31 eq=true name=Error inCode=false ct=undefined',
    ].join('\n');
    return r.status === 0 && r.stderr === '' && r.out === expected;
  }],
  ['child_gcm_tampered_ct_bitflip_diff', () => {
    const body = `
const g = crypto.createCipheriv('aes-256-gcm', k32, iv12);
const ct = Buffer.concat([g.update(plain), g.final()]);
const tag = g.getAuthTag();
const tam = Buffer.from(ct); tam[0] ^= 1;
const d = crypto.createDecipheriv('aes-256-gcm', k32, iv12); d.setAuthTag(tag);
const u = d.update(tam);
try { d.final(); console.log('NO_ERR'); } catch (e) {
  const diff = u.reduce((acc, b, i) => acc + (b !== plain[i] ? 1 : 0), 0);
  console.log('tamper uLen=' + u.length + ' eq=' + u.equals(plain) + ' diff=' + diff + ' xor0=' + (u[0] ^ plain[0]) + ' name=' + e.name + ' inCode=' + ('code' in e) + ' ct=' + typeof e.code);
}
`;
    const r = runChild(childPreGcm + body);
    return r.status === 0 && r.stderr === '' && r.out === 'tamper uLen=31 eq=false diff=1 xor0=1 name=Error inCode=false ct=undefined';
  }],
  ['setauth_tag_len_precheck_timing', () => {
    const eBadLen = errCodeName(() => {
      const d = crypto.createDecipheriv('aes-256-gcm', k32, iv12);
      d.setAuthTag(Buffer.alloc(8));
    });
    const okGoodLen = errCodeName(() => {
      const d = crypto.createDecipheriv('aes-256-gcm', k32, iv12);
      d.setAuthTag(Buffer.alloc(16));
    });
    return eBadLen === 'TypeError|ERR_CRYPTO_INVALID_AUTH_TAG' && okGoodLen === 'NO_ERR';
  }],
  ['gcm_authtag_length_and_iv16_roundtrip', () => {
    const tagsOk = [12, 16].every(tal => {
      const gc = crypto.createCipheriv('aes-256-gcm', k32, iv12, { authTagLength: tal });
      const cc = Buffer.concat([gc.update(plain), gc.final()]);
      const tg = gc.getAuthTag();
      const dc = crypto.createDecipheriv('aes-256-gcm', k32, iv12, { authTagLength: tal });
      dc.setAuthTag(tg);
      return tg.length === tal && cc.length === 31 && Buffer.concat([dc.update(cc), dc.final()]).equals(plain);
    });
    const iv16 = Buffer.alloc(16, 0x44);
    const g16 = crypto.createCipheriv('aes-256-gcm', k32, iv16);
    const c16 = Buffer.concat([g16.update(plain), g16.final()]);
    const tg16 = g16.getAuthTag();
    const d16 = crypto.createDecipheriv('aes-256-gcm', k32, iv16);
    d16.setAuthTag(tg16);
    const ivOk = crypto.getCipherInfo('aes-256-gcm', { ivLength: 16 }).ivLength === 16
      && tg16.length === 16 && Buffer.concat([d16.update(c16), d16.final()]).equals(plain);
    return tagsOk && ivOk;
  }],
];

const results = checks.map(([k, fn]) => [k, runCheck(fn)]);
const bad = results.filter(r => r[1] !== true);
if (results.length !== 10 || new Set(results.map(r => r[0])).size !== 10 || bad.length > 0) {
  process.stderr.write('FAILED: ' + bad.map(r => r[0]).join(',') + '\n');
  process.exit(1);
}
process.stdout.write(results.map(r => r[0] + '=true').join('\n') + '\n');
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cbc_decrypt_roundtrips_nonblock=true
child_cbc_nopad_partial_block_code=true
child_cbc_cross_pad_bad_decrypt=true
gcm_fixed_vector_lens_chunk_eq=true
gcm_early_tag_err_repeat_after_final=true
gcm_decrypt_tag_before_final_ok=true
child_gcm_wrong_or_missing_tag_unverified=true
child_gcm_tampered_ct_bitflip_diff=true
setauth_tag_len_precheck_timing=true
gcm_authtag_length_and_iv16_roundtrip=true
```

前三项先验证 CBC 往返并展示子进程隔离验证底层 OpenSSL 错误码的价值。`cbc_decrypt_roundtrips_nonblock=true` 在进程内测三组解密往返：默认带填充的解密器解开带填充密文完整还原 16 字节原文；setAutoPadding(false) 的解密器解无填充密文同样精确还原原文；再拿 13 字节（非 16 整数倍）的文本用默认填充加密后解密，得到的字节序列与原字符串完全相等，证明非整块明文依靠尾部 PKCS#7 填充也能完整往返。`child_cbc_nopad_partial_block_code=true` 把无填充残块放进独立 node 子进程跑：关闭自动填充后只 update 三个字节 [1,2,3]，实测 update 返回的 Buffer 长度精确是 0——分组密码会把不满一个分组的字节扣在内部缓冲里，不吐半块——接着调 final 抛 name 为 Error 的异常，code 精确为 ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH。子进程自己 catch 后打印一行汇总文本并以退出码 0 结束，父脚本断言子进程 status 为 0、stderr 严格是空串、stdout trim 后与预期精确相等。`child_cbc_cross_pad_bad_decrypt=true` 在另一个干净子进程里测填充错配：先用关闭填充的加密器把 16 字节明文加成无填充块密文，交给默认开启填充的解密器 update，update 返回长度也是 0（带填充的 CBC 解密会把末尾块留在内部待 final 校验剥离，单块密文在 update 阶段还不出字节），随后 final 抛 code 为 ERR_OSSL_BAD_DECRYPT 的 Error。子进程隔离是因为 OpenSSL 错误队列在线程内累积，长进程连续触发底层失败可能残留旧码；每个子进程队列全新且 stderr 严格为空。业务上务必让两侧 autoPadding 配对，并用块长取模提前预检输入长度，别硬编码匹配底层 reason code。

第 4、5、6 项覆盖 GCM 加密侧的确定性向量与标签调用时机。`gcm_fixed_vector_lens_chunk_eq=true` 固定参数为 32 字节全 0x22 的密钥、12 字节全 0x33 的 IV 和长度 31 字节的 ASCII 明文（Hello GCM deterministic payload）。第一个加密器分两段 update（5 字节加 26 字节），两段输出长度之和精确等于明文长 31，final 返回 0 字节 Buffer，getAuthTag 返回 16 字节标签；第二个加密器一次性 update 得到的密文 hex 精确等于已知向量 3ea6aa861a0c312b45cdff1561b47fff4ccf02f42cd90ad17ab6519af1ee66，第一路标签 hex 精确等于 1742c76b0c8a9b9fdf5aa46044936056。分段拼接密文与一次性密文 equals 相等，两路独立加密的标签也 equals 相等。GCM 密文与原文等长、标签独立输出，这组 hex 可直接做回归基准。`gcm_early_tag_err_repeat_after_final=true` 钉死取标签时机：在还没 final 的加密器上调 getAuthTag 立即抛 name 为 Error、code 精确是 ERR_CRYPTO_INVALID_STATE 的异常，因为认证标签要对整个密文流做完认证计算才确定；随后完成 update 与 final 再取标签正常得到 16 字节，连续调两次 getAuthTag 结果 equals 相等。记住顺序永远是 update、final、getAuthTag。`gcm_decrypt_tag_before_final_ok=true` 则实测解密端 setAuthTag 的时间边界：常规在 update 之前设置标签后完整解密还原原文；脚本还验证了先调 decipher.update(ct) 再在 final 之前调 setAuthTag(tag)，同样不报错，且 update 与 final 输出拼接后与原文相等。可见硬约束是早于 final 而非早于 update，但规范上仍建议创建解密器后立刻设好标签。

第 7、8 项是本篇最重要的安全实证，全在干净子进程内捕获后回传纯文本摘要。`child_gcm_wrong_or_missing_tag_unverified=true` 在一个子进程里依次跑两个场景并让子进程打印两行精确文本：第一行把真标签第 0 字节异或 1（内容篡改但长度合法），解密 update 已经吐出全部 31 字节，子进程测得这些字节与原文 Buffer.equals 相等（输出文本里明确记录长度 31、equals 为 true）；随后 final 才抛出 name 为 Error 的异常，code 属性用 in 检查为 false、typeof code 为 undefined。第二行干脆完全不调 setAuthTag 做缺标签解密，结果完全相同：update 照样吐出 31 字节且与原明文逐字节相等，final 抛出同样是 name 为 Error 且没有 code 属性的异常。父进程把两行文本与预期串逐字符比对全等，确认子进程退出码 0 且 stderr 为空。`child_gcm_tampered_ct_bitflip_diff=true` 再换攻击者改密文本体的场景：标签保持正确不变，把密文第 0 字节异或 1，update 依然立刻吐出 31 字节，但这次输出与原明文比较 equals 为 false、不同字节数精确为 1、且第 0 字节上输出与明文的异或差值精确为 1（GCM 的流式异或结构使密文翻转一位直接对应明文翻转一位），随后 final 才抛出同样没有 code 属性的 Error。由此得出三条工程铁律：其一，update 输出在 final 成功前是未验证明文，tag 错时已泄露真明文、密文被改时已混入脏字节，绝不能提前写库或反序列化，必须把分片暂存到 final 成功后再合并；其二，别按 e.code 过滤解密失败，因为这类 Error 没有 code 属性，一旦抛错就整批丢弃；其三，对外只返回统一失败提示以防侧信道差异。

最后两项把标签长度预校验与自定义标签长度、非默认 IV 长度配对测完。`setauth_tag_len_precheck_timing=true` 在同一进程里做一组对照：给默认标签长度 16 字节的 GCM 解密器调 setAuthTag 传 8 字节 Buffer，当场在 setAuthTag 调用内同步抛 TypeError 且 code 精确是 ERR_CRYPTO_INVALID_AUTH_TAG；换成传一个 16 字节全 0 的 Buffer（长度合法但内容肯定不对），setAuthTag 当场顺利返回完全不报错。这与第 7、8 项的 final 阶段失败拼在一起，正好把三个维度区分开：标签长度非法在 setAuthTag 立即抛带 code 的 TypeError；标签内容错或漏传标签拖到 final 才抛没有 code 的 Error；长度预校验只核对字节数，根本不代表标签已经验真。`gcm_authtag_length_and_iv16_roundtrip=true` 测构造器第 4 参扩展 options：加密和解密两侧都传 authTagLength 为 12 时，getAuthTag 取出的标签长度精确是 12、密文长度仍是 31，解密端带同参数往返完整还原明文；authTagLength 传 16 时同样成立。缩短标签省字节但降低抗伪造余量，非协议要求建议保持默认 16 字节。同一项还验证 16 字节 IV（全填 0x44）：先用 getCipherInfo 配 ivLength 16 查得返回 ivLength 精确是 16，再用该 IV 完成加解密，标签长度保持 16、解密结果完整还原原文——getCipherInfo 的 ivLength 预检和实际 createCipheriv 行为完全对得上。生产环境务必遵守 nonce 唯一纪律，固定 IV 仅限可复现测试，不可在同密钥下复用。

## 注意事项与适用边界

- 脚本里写死固定 key 和 IV 只是为了逐字节复现已知测试向量；生产环境在 GCM 下绝不能在同一个密钥上复用 nonce，必须为每条消息生成新的唯一随机 IV。
- GCM 解密器 update 返回的字节在 final 成功前一律是未验证明文，切勿直接写库、解析或覆盖文件；只有 final 不抛错后才能合并暂存结果，报错即整批丢弃。
- GCM 标签内容错误或漏传标签时 final 抛出的 Error 没有 code 属性，捕获逻辑不要按 e.code 过滤解密失败；标签长度非法则当场在 setAuthTag 抛带 code 的 TypeError。
- getCipherInfo 长度单位是字节，name 可能是 OID 短名；options 是匹配约束，undefined 值的 blockSize 会被 JSON.stringify 丢弃。

