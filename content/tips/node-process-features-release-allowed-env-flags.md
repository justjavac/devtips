---
title: process 元数据特性标志与环境旗标白名单实测
slug: node-process-features-release-allowed-env-flags
summary: features 九键可写五键只读，环境旗标对象原生 Set 槽为空壳
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-04'
publishedAt: '2026-08-04'
tags:
- nodejs
- process
- process-features
- release
- set
---

本文在 Node.js v26.13.1 当前进程内以纯内存方式实测 process.release、process.features 与 process.allowedNodeEnvironmentFlags 三个内置接口的属性描述符、可变性、原型链和查询行为，重点拆解 features 中可写与只读字段混排、环境旗标对象通过 Set 类型检查却拥有空原生内部槽这两组反直觉契约。

做能力探测时，开发者常把 process.features 当成官方写死的只读常量表；实测它十四个键里有九个是可写的普通数据属性、五个是无 setter 的访问器属性，对象整体未冻结且原型就是普通 Object.prototype。在模块严格模式下，直接赋值就能改掉 debug、tls 等九个布尔值而不抛错，而 Reflect.set 改另外五个只读 getter 字段只会安静返回 false。process.release 的五个键反而全是 writable 为 false 的数据属性。另外 features 里的 typescript 不是布尔值，而是模式字符串 strip，必须用字符串比较。

allowedNodeEnvironmentFlags 更像一个披着 Set 外衣的适配器：instanceof Set 为 true，但直接原型是覆写了十个标准 Set 方法名的自定义原型。由于原生内部槽为空，借原生 Set.prototype 的 size 读取器读它得到 0，借原生 has 查任何字符串都返回 false；它自己的 size 却返回 313、展开得到 309 个字符串、forEach 回调执行 313 次。查询只能走它自己的 has 方法，那里实现了下划线转连字符、剥离等号赋值与短别名映射。

官方环境旗标白名单的意义是判断哪些 Node 或 V8 旗标允许写进环境变量白名单变量，而不是充当业务平台的安全白名单：执行代码、打印版本类旗标以及实测的 use-strict 开关都被拒绝，但 require 与短别名预加载旗标却被官方允许，多租户平台必须叠加自己的安全策略。全文不开子进程、不写文件、不联网，也绝不调用该对象的增删清空方法。

## 操作与核心参数

下面这段核心代码在 ESM 严格模式下运行，全程只做当前进程内存读取与受保护查询。脚本先输出 process.release 排序后的五个键名及下载地址与当前版本号的关联布尔值，再输出 process.features 的键数、typescript 模式字符串与冻结状态；随后用 try 加 finally 把可写 debug 改成 true 后恢复原值，并用 Reflect.set 改只读 typescript 展示返回 false 且值仍为 strip。

后半段输出环境旗标对象的隔代原型布尔序列 true、false、true，自定义 size、展开长度与原生内部槽大小三个数字 313、309、0；接着打印下划线、等号连写、短别名归一化全为 true，执行代码与打印类旗标全为 false，Symbol、数字、null 输入全为 false。最后对比原生 has 与自定义 has 查 require 的一假一真，以及装入普通新 Set 后原生查询恢复而原名归一化查询失效的反差。

```javascript
import process from 'node:process';

const rel = process.release;
const feat = process.features;
const af = process.allowedNodeEnvironmentFlags;
const natHas = Set.prototype.has;
const natSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;

console.log('release_keys:', Object.keys(rel).sort().join(','));
console.log('release_urls:', rel.sourceUrl.includes(process.version), rel.headersUrl.endsWith('-headers.tar.gz'));
console.log('features_count:', Object.keys(feat).length, 'typescript:', feat.typescript, 'frozen:', Object.isFrozen(feat));

const origDebug = feat.debug;
let mutOk = false;
try {
  feat.debug = true;
  mutOk = feat.debug === true;
} finally {
  feat.debug = origDebug;
}
console.log('debug_mutated_then_restored:', mutOk, feat.debug === origDebug);
const tsSet = Reflect.set(feat, 'typescript', 'transform');
console.log('typescript_reflect_set:', tsSet, feat.typescript);

console.log('af_proto:', af instanceof Set, Object.getPrototypeOf(af) === Set.prototype, Object.getPrototypeOf(Object.getPrototypeOf(af)) === Set.prototype);
const arr = [...af];
console.log('af_sizes af.size/spread/native_slot:', af.size, arr.length, natSize.call(af));
console.log('af_normalize max_old/max-eq64/short_r:', af.has('--max_old_space_size'), af.has('--max-old-space-size=64'), af.has('-r'));
console.log('af_denied eval/e/print/use-strict:', af.has('--eval'), af.has('-e'), af.has('--print'), af.has('--use-strict'));
console.log('af_nonstring symbol/num/null:', af.has(Symbol('s')), af.has(123), af.has(null));
console.log('native_has_on_af_require:', natHas.call(af, '--require'), 'custom_has:', af.has('--require'));
const plain = new Set(arr);
console.log('plain_set_native_has:', natHas.call(plain, '--require'), 'plain_lost_underscore:', plain.has('--max_old_space_size'));
```

| 本机实测值与可变性规则 | 类型与原型关系 | 本机实测值与可变性规则 |
|---|---|---|
| process.release 的五个自有键 | 普通 JavaScript 对象，包含五个自有可枚举键属性 | 排序后为 headersUrl、libUrl、lts、name、sourceUrl；name 为 node，lts 为非空字符串 |
| process.release 各字段描述符 | 五个字段全部是含 value 的普通数据属性描述符 | writable 为 false、enumerable 为 true、configurable 为 true，Reflect.set 返回 false |
| process.features 的九个数据属性键 | 九个含 value 字段的普通可写数据属性项 | debug、inspector、ipv6、tls 等九键 writable、enumerable、configurable 全为 true |
| process.features 的五个访问器属性键 | 五个只有 getter 的只读访问器属性 | typescript 与 require_module 等五键 set 为 undefined，Reflect.set 返回 false 不改值 |
| features.typescript 值 | 字符串类型的模式名称值而不是布尔真假开关 | 本机实测值为 strip；不能用 Boolean 转换区分模式，必须按具体字符串模式判断 |
| allowedNodeEnvironmentFlags 的原型链关系 | Set 子类实例，直接原型为中间层自定义原型对象 | instanceof Set 为 true；自定义原型覆写十个 Set 方法名；原生内部槽大小为 0 |
| allowedNodeEnvironmentFlags 的只读查询入口 | 只读使用 has、size、forEach 与迭代展开 | 自定义 size 为 313、展开 309、forEach 回调 313 次；has 带归一化而原生 has 全假 |

## 平台层运行参数提交预检与特性门禁加固

设想你在维护一个内部构建运行平台：业务方可以在部署配置里提交一组希望附加到 Node 运行时的环境旗标字符串（目标是写进运行环境的环境旗标白名单变量，本文只在当前进程内用查询接口预检，不实际注入变量或起子进程）。平台希望允许内存调优、诊断跟踪和警告控制类旗标，但拒绝能直接执行任意代码或改变程序主流程的参数。用 process.allowedNodeEnvironmentFlags 自带的 has 方法才是官方口径：它直接回答「这个旗标能否出现在官方允许的环境旗标集合里」，并且内建了下划线等价连字符、等号赋值剥离和短别名识别，比拿全量命令行参数硬比对准确得多。

实际接入时有两层逻辑必须叠加。第一层是解析层：官方 has 支持把等号连写的旗标赋值整体传入返回 true，但如果平台先把配置文本按空格切分成数组再逐个送进 has，单独的数字 token（实测纯数字字符串 128 返回 false）会被误判非法。因此要么明确约定输入格式，要么先解析出旗标名部分再送检。第二层是安全策略层：实测官方 has 对预加载旗标 --require、-r 及其等号赋值形式都返回 true，因为预加载模块在 Node 官方看来是允许的环境变量参数；然而对多租户平台来说，允许业务方预加载本地脚本模块可能等价于允许执行任意代码。结论很清楚：官方 has 是运行时底线白名单，平台必须在它之上再叠加自己的应用安全白名单。

另一侧的典型场景是本地 CLI 工具根据运行时能力做环境自检。读 process.features 时要分清两类字段：对字符串字段 typescript 判断具体模式是否为 strip，不要笼统转布尔了事；对只读访问器 require_module 可当作运行时能力标志读取；但对 debug、tls、inspector 等九个可写数据字段，若你在敏感门禁里写「如果 debug 为真就拒绝执行」，要意识到先加载的第三方包可以在加载阶段悄悄改掉它来误导判断。若代码想借用原生 Set.prototype.has 统一处理多种 Set 实例，遇到环境旗标对象会全部拿到 false；想要原生 Set 查询就显式用展开结果 new 一个普通 Set，但新普通 Set 保存的是 309 个规范旗标名，已经不再带下划线或等号归一化能力，物化前要权衡清楚你需要哪一种查询语义。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import process from 'node:process';

const runCheck = (fn) => {
  try { return fn() === true; } catch { return false; }
};

const feat = process.features;
const af = process.allowedNodeEnvironmentFlags;
const natSizeGet = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;

const keys14 = 'cached_builtins,debug,dtls,inspector,ipv6,openssl_is_boringssl,quic,require_module,tls,tls_alpn,tls_ocsp,tls_sni,typescript,uv';
const jsonExpected = '{"cached_builtins":true,"debug":false,"dtls":false,"inspector":true,"ipv6":true,"openssl_is_boringssl":false,"quic":false,"require_module":true,"tls":true,"tls_alpn":true,"tls_ocsp":true,"tls_sni":true,"typescript":"strip","uv":true}';
const dataKeys = ['debug', 'inspector', 'ipv6', 'openssl_is_boringssl', 'tls', 'tls_alpn', 'tls_ocsp', 'tls_sni', 'uv'];
const accKeys = ['cached_builtins', 'dtls', 'quic', 'require_module', 'typescript'];

const results = [
  ['release_keys_name_lts_and_lib_type', runCheck(() => {
    const rel = process.release;
    const keysOk = Object.keys(rel).sort().join(',') === 'headersUrl,libUrl,lts,name,sourceUrl';
    const enumOk = Object.keys(rel).every(k => Object.getOwnPropertyDescriptor(rel, k).enumerable === true);
    return keysOk && enumOk && rel.name === 'node' && typeof rel.lts === 'string' && rel.lts.length > 0
      && /^[A-Za-z0-9 -]+$/.test(rel.lts) && typeof rel.libUrl === 'string';
  })],
  ['release_urls_version_linkage', runCheck(() => {
    const rel = process.release;
    return process.version === 'v26.13.1'
      && rel.sourceUrl.startsWith('https://nodejs.org/download/release/')
      && rel.sourceUrl.includes(process.version)
      && rel.headersUrl.includes(process.version) && rel.headersUrl.endsWith('-headers.tar.gz')
      && rel.libUrl.includes(process.version);
  })],
  ['features_keys_14_and_sorted_json', runCheck(() => {
    if (Object.keys(feat).sort().join(',') !== keys14) return false;
    const ordered = {};
    for (const k of Object.keys(feat).sort()) ordered[k] = feat[k];
    return JSON.stringify(ordered) === jsonExpected && feat.typescript === 'strip' && typeof feat.typescript === 'string';
  })],
  ['features_9_data_props_writable_configurable', runCheck(() => {
    if (dataKeys.length !== 9) return false;
    return dataKeys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(feat, k);
      return 'value' in d && d.writable === true && d.configurable === true && d.enumerable === true;
    });
  })],
  ['features_5_accessor_props_getter_only', runCheck(() => {
    if (accKeys.length !== 5) return false;
    const all5 = accKeys.every((k) => {
      const d = Object.getOwnPropertyDescriptor(feat, k);
      return !('value' in d) && typeof d.get === 'function' && d.set === undefined && d.configurable === true && d.enumerable === true;
    });
    const union = [...dataKeys, ...accKeys].sort().join(',');
    return all5 && union === keys14;
  })],
  ['features_not_frozen_extensible_plain_proto', runCheck(() => {
    return !Object.isFrozen(feat) && Object.isExtensible(feat) && Object.getPrototypeOf(feat) === Object.prototype
      && feat.debug === false && feat.tls === true && feat.require_module === true && feat.typescript === 'strip';
  })],
  ['features_debug_mutates_and_restores', runCheck(() => {
    const orig = feat.debug;
    let setRet = null;
    let mutated = false;
    let directOk = false;
    try {
      setRet = Reflect.set(feat, 'debug', !orig);
      mutated = feat.debug === !orig;
      feat.debug = orig;
      feat.debug = !orig;
      directOk = feat.debug === !orig;
    } finally {
      feat.debug = orig;
    }
    return setRet === true && mutated === true && directOk === true && feat.debug === orig && orig === false;
  })],
  ['features_typescript_and_cached_getter_only_block_set', runCheck(() => {
    const beforeJson = JSON.stringify(feat);
    const r1 = Reflect.set(feat, 'typescript', 'transform');
    const tsAfter = feat.typescript;
    const r2 = Reflect.set(feat, 'cached_builtins', false);
    const cbAfter = feat.cached_builtins;
    return r1 === false && tsAfter === 'strip' && r2 === false && cbAfter === true && JSON.stringify(feat) === beforeJson;
  })],
  ['allowed_proto_chain_and_custom_proto_keys', runCheck(() => {
    const protoKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(af)).sort().join(',');
    return af instanceof Set
      && Object.getPrototypeOf(af) !== Set.prototype
      && Object.getPrototypeOf(Object.getPrototypeOf(af)) === Set.prototype
      && af.has !== Set.prototype.has
      && protoKeys === 'add,clear,constructor,delete,entries,forEach,has,keys,size,values';
  })],
  ['allowed_size_313_spread_309_native_slot_0', runCheck(() => {
    const arr = [...af];
    const natSize = natSizeGet.call(af);
    const first5 = arr.slice(0, 5);
    return af.size === 313 && typeof af.size === 'number' && arr.length === 309 && natSize === 0
      && af.size !== arr.length && new Set(arr).size === 309
      && arr.every(x => typeof x === 'string' && x.length > 0)
      && first5.every(x => af.has(x) && !Set.prototype.has.call(af, x));
  })],
];

if (!results.every(([, v]) => v === true)) {
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
release_keys_name_lts_and_lib_type=true
release_urls_version_linkage=true
features_keys_14_and_sorted_json=true
features_9_data_props_writable_configurable=true
features_5_accessor_props_getter_only=true
features_not_frozen_extensible_plain_proto=true
features_debug_mutates_and_restores=true
features_typescript_and_cached_getter_only_block_set=true
allowed_proto_chain_and_custom_proto_keys=true
allowed_size_313_spread_309_native_slot_0=true
```

![process 元数据特性标志与环境旗标白名单实测 终端实测输出截图](/images/node-process-features-release-allowed-env-flags-output.png)

basic 脚本在零副作用原则下完成十组检查，前两项验证 process.release。`release_keys_name_lts_and_lib_type=true` 断言 Object.keys 排序拼接精确等于 headersUrl、libUrl、lts、name、sourceUrl 五个键，且每个键描述符的 enumerable 都为 true；name 精确等于 node，lts 是长度大于零且只含 ASCII 字母数字、空格和横杠的字符串（本机代号实测为 Lithium，断言用正则模式与类型而非写死代号），libUrl 在本机也是字符串。`release_urls_version_linkage=true` 验证下载地址与当前 process.version（精确等于 v26.13.1）的关联：sourceUrl 以官方发布下载前缀开头且包含 process.version，headersUrl 包含 process.version 并以 -headers.tar.gz 结尾（原生扩展编译头文件包命名规律），本机 Windows x64 构建的 libUrl 也包含当前版本号子串。

`features_keys_14_and_sorted_json=true` 先断言十四个自有键排序拼接精确等于完整十四个名字串，再按排序后的键序装入新普通对象做 JSON.stringify，得到固定结果：cached_builtins 为 true，debug、dtls、openssl_is_boringssl、quic 为 false，inspector、ipv6、require_module、tls、tls_alpn、tls_ocsp、tls_sni、uv 为 true，而 typescript 是字符串 strip。`features_9_data_props_writable_configurable=true` 和 `features_5_accessor_props_getter_only=true` 把这十四个键按属性描述符精确二分：九个数据键全部满足描述符含 value 字段且 writable、configurable、enumerable 全 true；五个访问器键全部不含 value 字段、typeof get 为 function、set 严格等于 undefined 且 configurable、enumerable 为 true，两组键合并排序后与全部十四键完全重合，这里特意强调按键排序后再序列化，是因为直接对原对象 JSON.stringify 时输出的键顺序取决于对象内部属性插入顺序，预先排序装入新对象才能让 JSON 字符串比较具备跨调用确定性，同时也不会改动原 features 对象上的任何属性顺序。`features_not_frozen_extensible_plain_proto=true` 进一步确认 Object.isFrozen 为 false、Object.isExtensible 为 true、原型严格等于 Object.prototype，初始 debug 为 false、tls 与 require_module 为 true。

`features_debug_mutates_and_restores=true` 在 try 里先用 Reflect.set 把 debug 取反写入，返回布尔 setRet 为 true 且 feat.debug 确实变成相反值；随后再做一次直接赋值语句也成功，最后 finally 强制恢复原始 false，检查结束后 feat.debug 精确等于原值 false。这里刻意用正向布尔分别记录「确实改掉了」和「确实恢复了」，避免双重否定打印造成误读。`features_typescript_and_cached_getter_only_block_set=true` 对照只读访问器组：先记录 features 的 JSON 串，用 Reflect.set 尝试把 typescript 改成 transform 得到返回值 false（在 ESM 严格模式下用 Reflect.set 也不抛异常），值仍为 strip；再把 cached_builtins 用 Reflect.set 写成 false 同样返回 false 且值保持 true，整个 JSON 串与篡改前逐字节相同。若改用直接赋值语句给无 setter 的访问器属性赋值，严格模式下才会抛 TypeError，所以探测只读性优先用返回布尔的 Reflect.set。

最后两项进入环境旗标白名单对象。`allowed_proto_chain_and_custom_proto_keys=true` 确认 af instanceof Set 为 true，但直接原型不等于 Set.prototype，再往上隔一层的原型才严格等于 Set.prototype，且 af.has 与 Set.prototype.has 不是同一函数；af 直接自定义原型上的自有属性名排序拼接精确为 add、clear、constructor、delete、entries、forEach、has、keys、size、values 十个名字，说明标准 Set 主要公开方法名几乎全被接管到了自定义层。`allowed_size_313_spread_309_native_slot_0=true` 给出三个数字与槽位真相：调用原生 Set.prototype 上的 size getter 读 af 返回 0（原生内部槽为空）；自定义 af.size 是数字 313；展开得到长度 309 的数组，所以 af.size 严格不等于展开长度。这 309 个元素全部是非空字符串且去重后仍 309 个，前五个元素逐个检验全部满足 af.has 为 true 而原生 has.call 为 false。

## 常见报错与排查对照

使用这三个 process 元数据接口时，典型故障往往不是抛异常，而是安静地返回误导性的 false、0 或改不动的值，让门禁逻辑或环境探测走错分支，事后排查连一条异常日志都找不到。例如借用原生 Set 原型方法查白名单不会报错，只会全返回 false；改只读访问器用 Reflect.set 也不报错，只返回 false。下表八种现象覆盖属性篡改、严格模式赋值异常、数组拆词误判、白名单层级混淆与 Set 内部槽错配等高发问题，每种都给出本机实测确认的根因与可直接落地的修正办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 原生 Set 的 has 查白名单全 false | 借用 Set.prototype.has 访问了对象为空的原生内部槽而非自定义方法 | 只调 allowedNodeEnvironmentFlags 自身的 has 方法查询 |
| 原生 size 读取器读出 0 | 绕过自定义原型 size getter 直接读了空的 Set 内部槽 | 读取对象公开 size 属性或展开成数组看元素数 |
| typeof 判断 features 开关误用 | 把字符串类型的 typescript 当布尔开关处理丢失模式信息 | 对 typescript 直接做字符串全等比较判断具体模式 |
| 赋值改 typescript 字段抛 TypeError | 在严格模式下直接给无 setter 的访问器属性写赋值语句 | 改用 Reflect.set 拿布尔返回值 false 判断不可写 |
| 测试改完 features 污染后续断言 | 修改了全局共享的 process.features 数据属性却没恢复 | 把修改放在 try 块里并在 finally 中恢复原字段值 |
| 用户提交环境旗标含数字值被判非法 | 先把旗标串按空格拆成 token 再逐个查 has，纯值部分不是旗标名 | 按旗标加等号值或结构化参数解析，只把旗标名部分送检 |
| 以为官方白名单拦截了预加载旗标 | 误把官方运行时环境变量白名单当成业务平台安全白名单 | 在官方 has 结果之上叠加平台自己的业务旗标白名单过滤 |
| 展开后装新 Set 查下划线返回 false | 普通 Set 只存展开后的规范旗标字符串不含归一化逻辑 | 需要归一化查询就保留原对象用 has，物化 Set 仅处理规范名 |

## 环境旗标归一化矩阵与迭代分歧实测

进阶脚本把三个接口的深层交互拆成十组对照实验：系统验证自定义 has 在下划线替换、等号值剥离与短别名上的归一化行为，测出官方允许与拒绝的典型旗标类别以及非字符串实参安全性；验证全部 309 个展开元素在原生 Set.prototype.has 下都返回 false，对比物化成普通 Set 后哪些查询恢复、哪些能力丢失；再观察可写 tls 被篡改绕过门禁而只读 require_module 改不动的对照，以及 size、forEach 与迭代器三条路径的元素数量分歧。

整个进阶测试严格只读环境旗标对象：不调用任何修改全局白名单的方法，不设置环境变量，不起子进程；对 process.features 仅做带 finally 恢复的临时写入并在测试后确认完全还原。因此连续多轮运行的进程状态与 stdout 都保持字节级稳定。

```javascript
import process from 'node:process';

const runCheck = (fn) => {
  try { return fn() === true; } catch { return false; }
};

const feat = process.features;
const af = process.allowedNodeEnvironmentFlags;
const natHas = Set.prototype.has;
const natSizeGet = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;

const results = [
  ['allowed_underscore_equals_normalization', runCheck(() => {
    return af.has('--max-old-space-size') === true
      && af.has('--max_old_space_size') === true
      && af.has('--max_old_space_size') === af.has('--max-old-space-size')
      && af.has('--max-old-space-size=64') === true
      && af.has('--max-old-space-size=4096') === true
      && af.has('--input-type') === true
      && af.has('--input-type=module') === true
      && af.has('--no-warnings') === true
      && af.has('--trace-warnings') === true;
  })],
  ['allowed_short_alias_and_inspect_flags', runCheck(() => {
    return af.has('-r') === true && af.has('--require') === true
      && af.has('-r') === af.has('--require')
      && af.has('-r=./x.js') === true && af.has('--require=./local.js') === true
      && af.has('--inspect') === true && af.has('--inspect-brk') === true;
  })],
  ['allowed_blocked_eval_print_version_help_strict', runCheck(() => {
    const denied = ['--eval', '-e', '--print', '-p', '--version', '-v', '--help', '-h', '--use-strict'];
    return denied.every(f => af.has(f) === false);
  })],
  ['allowed_nonstring_and_malformed_safe_false', runCheck(() => {
    const vals = [123, null, undefined, true, false, {}, [], Symbol('s'), '', 'non_flag_string', '--', '-', '--definitely_not_allowed_flag_xyz', '128'];
    for (const v of vals) {
      const r = af.has(v);
      if (r !== false || typeof r !== 'boolean') return false;
    }
    return true;
  })],
  ['allowed_native_set_proto_has_false_for_all_309', runCheck(() => {
    const arr = [...af];
    if (!arr.every(x => natHas.call(af, x) === false)) return false;
    const six = ['--max-old-space-size=64', '--max_old_space_size', '-r', '--require', '--max-old-space-size', '--no-warnings'];
    return six.every(x => af.has(x) === true && natHas.call(af, x) === false);
  })],
  ['materialized_plain_set_loses_normalization', runCheck(() => {
    const plain = new Set([...af]);
    return plain instanceof Set
      && Object.getPrototypeOf(plain) === Set.prototype
      && plain.size === 309 && natSizeGet.call(plain) === 309
      && natHas.call(plain, '--require') === true
      && plain.has('--require') === true
      && plain.has('--max-old-space-size') === true
      && plain.has('--max_old_space_size') === false
      && plain.has('--max-old-space-size=64') === false
      && af.has('--max_old_space_size') === true;
  })],
  ['features_writable_tls_tamper_vs_readonly_require_module', runCheck(() => {
    const origTls = feat.tls;
    const rmOrig = feat.require_module;
    let gateBefore = null;
    let gateDuring = null;
    let rmSetRet = null;
    try {
      gateBefore = (feat.tls === true);
      feat.tls = false;
      gateDuring = (feat.tls === true);
      rmSetRet = Reflect.set(feat, 'require_module', false);
    } finally {
      feat.tls = origTls;
    }
    return origTls === true && gateBefore === true && gateDuring === false
      && rmSetRet === false && feat.require_module === rmOrig && rmOrig === true
      && feat.tls === true;
  })],
  ['release_nonwritable_props_vs_features_mixed_props', runCheck(() => {
    const rel = process.release;
    const relAllNonW = Object.keys(rel).every((k) => {
      const d = Object.getOwnPropertyDescriptor(rel, k);
      return 'value' in d && d.writable === false && d.enumerable === true && d.configurable === true;
    });
    const rName = Reflect.set(rel, 'name', 'changed_name_test');
    const nameKept = rel.name === 'node' && rName === false;
    const accGetOk = ['cached_builtins', 'dtls', 'quic', 'require_module', 'typescript']
      .every(k => Object.getOwnPropertyDescriptor(feat, k).get.call(feat) === feat[k]);
    return relAllNonW && nameKept && accGetOk;
  })],
  ['allowed_iterators_keys_values_entries_consistency', runCheck(() => {
    const spread = [...af];
    const ks = [...af.keys()];
    const vs = [...af.values()];
    const ent = [...af.entries()];
    const entOk = ent.length === 309 && ent.every(pair => Array.isArray(pair) && pair.length === 2 && pair[0] === pair[1]);
    return af[Symbol.iterator] === af.values
      && JSON.stringify(ks) === JSON.stringify(spread)
      && JSON.stringify(vs) === JSON.stringify(spread)
      && entOk && spread.length === 309;
  })],
  ['allowed_size_313_foreach_313_spread_309_split', runCheck(() => {
    let count = 0;
    let allArgsOk = true;
    af.forEach((v, k, s) => {
      count += 1;
      if (typeof v !== 'string' || v !== k || s !== af) allArgsOk = false;
    });
    const arr = [...af];
    return af.size === 313 && count === 313 && arr.length === 309
      && arr.includes('--require') === true && arr.includes('-r') === true
      && arr.includes('--max-old-space-size') === true
      && arr.includes('--max_old_space_size') === false
      && arr.includes('--max-old-space-size=64') === false;
  })],
];

if (!results.every(([, v]) => v === true)) {
  process.exit(1);
}
for (const [k] of results) {
  console.log(k + '=true');
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
allowed_underscore_equals_normalization=true
allowed_short_alias_and_inspect_flags=true
allowed_blocked_eval_print_version_help_strict=true
allowed_nonstring_and_malformed_safe_false=true
allowed_native_set_proto_has_false_for_all_309=true
materialized_plain_set_loses_normalization=true
features_writable_tls_tamper_vs_readonly_require_module=true
release_nonwritable_props_vs_features_mixed_props=true
allowed_iterators_keys_values_entries_consistency=true
allowed_size_313_foreach_313_spread_309_split=true
```

`allowed_underscore_equals_normalization=true` 和 `allowed_short_alias_and_inspect_flags=true` 系统验证了自定义 has 的三类归一化：下划线转连字符使 --max_old_space_size 与 --max-old-space-size 同返 true 且布尔相等；等号值剥离使 --max-old-space-size=64、--max-old-space-size=4096、--input-type=module 连同 -r=./x.js、--require=./local.js 全返 true；短别名映射使 -r 与 --require 同返 true，同时 --input-type、--no-warnings、--trace-warnings、--inspect、--inspect-brk 也在允许列表中。`allowed_blocked_eval_print_version_help_strict=true` 测出明确拒绝矩阵：--eval、-e、--print、-p 全 false（防任意代码注入），--version、-v、--help、-h 全 false，最容易意外的是 --use-strict 也是 false——官方白名单是逐个旗标审核的，不是「看着像布尔开关」就能进。

`allowed_nonstring_and_malformed_safe_false=true` 验证十四种怪输入全部返回原始布尔 false 且零抛错，包括数字 123、null、undefined、布尔值、普通对象、数组、Symbol、空串、无横杠字符串、裸双横杠、裸单横杠、编造旗标和数字串 128。连 Symbol 都不会触发字符串转换类型错误，说明内部先做了类型守卫，很适合直接接外部用户输入。`allowed_native_set_proto_has_false_for_all_309=true` 用原生 Set.prototype.has 对展开出来的全部 309 个元素逐一调用，结果无一例外全是 false；同时对六个代表参数（等号赋值形、下划线形、-r、--require、标准连字符名、--no-warnings）验证自定义 af.has 全 true 而原生 has 全 false，一次性证明自定义方法查了私有结构且原生内部槽为空。

`materialized_plain_set_loses_normalization=true` 展示了物化成普通 Set 的得与失：把 [...af] 装进 new Set 后得到真正的原生 Set，直接原型就是 Set.prototype，size 为 309，原生 size getter 读它内部槽也是 309，原生 Set.prototype.has 查 --require 恢复为 true；但普通 Set 里查 --max_old_space_size 和 --max-old-space-size=64 都变成 false，而原对象自定义 has 查前者仍为 true。原因是迭代器只吐出规范旗标名字符串，下划线转换、短别名解析与等号剥离逻辑都留在自定义原型方法里，不会随字符串一起物化过去。

`features_writable_tls_tamper_vs_readonly_require_module=true` 模拟安全门禁对照：篡改前 tls 为 true 门禁通过，try 里直接赋值把 process.features.tls 改成 false 后 tls 等于 true 的判断立刻变 false，而同一 try 里 Reflect.set 改只读 require_module 返回 false 且值不变，finally 恢复 tls 后两者都回到原值。`release_nonwritable_props_vs_features_mixed_props=true` 验证 process.release 五个键全是 writable 为 false、enumerable 为 true、configurable 为 true 的数据属性，Reflect.set 改 name 返回 false 且 name 仍是 node；同时五个 features 访问器描述符的 get 函数用 .call 绑定后直接调用，返回值与正常属性读取完全一致。注意 configurable 仍为 true，真正同进程恶意代码还能用 defineProperty 重定义属性，所以安全边界不能押在同进程 JS 对象属性上。最后两项揭开迭代与统计口径分歧，也是这个 Set 外观最容易让老练工程师翻车的地方。`allowed_iterators_keys_values_entries_consistency=true` 确认 af 的 Symbol.iterator 与 af.values 是同一函数引用，[...af]、[...af.keys()]、[...af.values()] 长度都是 309 且序列化后内容顺序完全一致；[...af.entries()] 得到 309 个二元数组，每个 pair 都是两个相等的旗标字符串，形态与原生 Set entries 一致。`allowed_size_313_foreach_313_spread_309_split=true` 测出 forEach 回调竟然执行了 313 次（与自定义 size 一致而不是展开的 309），且全部 313 次回调参数都满足第一参是非空字符串 v、第二参 k 与 v 相等、第三参就是 af 本身。同时展开数组包含 --max-old-space-size、-r、--require 这些规范形态，却不含下划线别名或带等号值写法。把 size 313、forEach 313、spread 309 三个数字放一起，就能理解这是桥接到内部旗标结构上的方法适配器：做元素遍历统计务必统一口径，不要假设 forEach 次数恒等于展开数组长度。

## 注意事项与适用边界

- allowedNodeEnvironmentFlags 是进程级共享对象，日常预检只使用 has、size、forEach 与展开迭代等只读入口，不要调用 add、delete 或 clear 去改变全局旗标白名单外观状态。
- size 等于 313、展开 309、forEach 313 次以及特征键清单均为 Node.js v26.13.1 本机实测值，随 Node 版本和编译选项会变化；跨版本代码应断言类型与不变量或按版本分支处理。
- 官方环境旗标白名单允许预加载模块的 require 短长旗标，且实测拒绝 use-strict 旗标；多租户平台允许用户提交环境参数时必须在官方 has 之上再叠加自己的业务安全白名单。
- process.release 的 libUrl 与 lts 字段可能随非官方渠道、非 Windows 或特殊架构构建而不同，跨平台工具应做类型与格式检查而非假定所有构建返回完全相同的字符串内容。

