---
title: util.toUSVString 孤立代理替换与类型转换坑
slug: node-util-tousvstring-lone-surrogate
summary: toUSVString 左到右替换孤立代理；null 可用而 Symbol 抛 TypeError。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-22'
publishedAt: '2026-08-22'
tags:
- nodejs
- unicode
- utf16
---

Node.js 内置模块 node:util 提供的 toUSVString 能把任意输入按规范转成字符串并把 UTF-16 孤立代理码元统一替换为 U+FFFD，本文实测它的左到右扫描规则、ToString 类型转换边界与调用场景。

先把主题边界划清楚：字符串原型上的 isWellFormed 与 toWellFormed 方法（含正则细节与原型扩展用法）已有 node-string-utf16-surrogate-normalize 专文讲解，本文主角是独立的模块级函数 util.toUSVString——WHATWG 规范里的 USVString（Unicode 标量值字符串）在 Node 侧的显式转换入口。toWellFormed 在本文只作为一个精确对照参照出现，不展开原型方法的内部细节。util.toUSVString 与原型方法最大的分水岭在于：它是一个接收 input 形参的普通函数（函数 .length 为 1），拿到任何类型的参数都先执行 ECMAScript 的 ToString 抽象操作，再对得到的 UTF-16 字符串做孤立代理清洗。这带来了两个直接后果：传入 null 或 undefined 时它不抛错，而是分别返回普通字符串 null 与 undefined；但传入 Symbol 时它却抛 TypeError，而不是像全局 String() 包装函数那样返回 Symbol 描述文本。

第二条主线是 UTF-16 码元层面的左到右单遍扫描规则。UTF-16 中合法代理对必须「高代理在前（0xD800 到 0xDBFF）、低代理在后（0xDC00 到 0xDFFF）」，顺序颠倒绝不配对。扫描器从左往右走：遇到高代理时先看紧挨着的下一个码元是不是低代理——是则把这两个码元作为合法对原样保留并一次跳过两个码元；不是则把当前这一个高代理替换成单个 U+FFFD 并只前进一步。遇到没被前一对消费的低代理同样替换成单个 U+FFFD，其余不在代理区间的码元一律原样保留。这套规则最精妙的表现是「高、高、低」三连序列：第一个高代理因为右边是高代理而被替换，但第二个高代理右边正好是低代理于是配成合法对保留——结果是一个 U+FFFD 加一个完整合法对，总码元数仍然是 3 个不变（合法代理对保留两个码元，单个替换也是一进一出，所以任何输入的 UTF-16 length 码元数都严格不变）。

第三条主线是搞清它的输入类型转换机制到底走哪条路。非字符串输入并不做报错拦截：整数、浮点数、布尔值、BigInt 都会先按 ToString 转成十进制或布尔文本，自定义 toString 的对象会先执行 toString 拿到字符串再清洗，数组先按逗号拼接，而 Buffer 则会调用它自己的 UTF-8 解码 toString——不是按字节逐个映射成码点。同时为了避免打印孤立代理或 U+FFFD 字符引发生成环境编码与校验问题，本文测试全部用长度加四位小写十六进制码元列表（例如 3:fffd,d800,dc00）或布尔断言来表达结果，所有数字与异常类名均来自 Node.js v26.13.1 本机实测。

## 操作与核心参数

下面这段核心代码演示 util.toUSVString 最典型的六类输入行为，并通过本地 codes 辅助函数把字符串转成「码元长度:四位十六进制码元列表」纯 ASCII 形式打印，绝不把含孤立代理或 U+FFFD 的原始字符串直接输出到控制台。代码里同时用 node:assert/strict 对关键结果做了硬断言，断言不过会直接以非零码退出。

逐行对照输出即可验证核心规律：第 1 行孤立高代理变成 1:fffd（长度仍为 1 个码元）；第 2 行「高、高、低」序列变成 3:fffd,d800,dc00——首码元被替换而后两个码元组成合法对保留；第 3、4 行的合法 emoji 代理对与中文 BMP 字符都显示 unchanged 为 true（普通非 ASCII 字符不会被误伤）；第 5 行把 null、undefined 和 BigInt 分别转成文本 null、undefined、123；最后两行则点出两个类型边界——Symbol 输入抛出 TypeError，而全局 String(Symbol) 却能工作（长度 9）；原型方法 toWellFormed 借调到 null 上抛 TypeError，而独立函数 toUSVString(null) 返回文本 null。

```javascript
import { toUSVString } from 'node:util';
import assert from 'node:assert/strict';

function codes(s) {
  const hex = [];
  for (let i = 0; i < s.length; i++) {
    hex.push(s.charCodeAt(i).toString(16).padStart(4, '0'));
  }
  return `${s.length}:${hex.join(',')}`;
}

const loneHigh = '\uD800';
const triple = '\uD800\uD800\uDC00';
const pair = '\uD83D\uDE00';
const cjk = '\u6280\u5de7';

assert.equal(codes(toUSVString(loneHigh)), '1:fffd');
assert.equal(codes(toUSVString(triple)), '3:fffd,d800,dc00');
assert.equal(toUSVString(pair), pair);
assert.equal(toUSVString(cjk), cjk);
assert.equal(toUSVString(null), 'null');
assert.equal(toUSVString(undefined), 'undefined');
assert.equal(toUSVString(123n), '123');

console.log('lone_high codes:', codes(toUSVString(loneHigh)));
console.log('high_high_low codes:', codes(toUSVString(triple)));
console.log('valid_pair unchanged:', toUSVString(pair) === pair);
console.log('cjk BMP unchanged:', toUSVString(cjk) === cjk);
console.log('coerce null/undef/bigint:', toUSVString(null), toUSVString(undefined), toUSVString(123n));

let symErr = 'no_error';
try {
  toUSVString(Symbol('s'));
} catch (e) {
  symErr = e.name;
}
console.log('symbol input throws:', symErr, '| String(Symbol) works:', String(Symbol('s')).length);

let twfNullErr = 'no_error';
try {
  String.prototype.toWellFormed.call(null);
} catch (e) {
  twfNullErr = e.name;
}
console.log('toWellFormed(null) throws:', twfNullErr, '| toUSVString(null):', toUSVString(null));
```

| Node.js v26.13.1 实测行为 | 规范转换与扫描规则 | Node.js v26.13.1 实测行为 |
|---|---|---|
| input 参数为普通字符串与 BMP 字符 | 先走 ToString（原串已是字符串直接保留），再扫描 UTF-16 码元区间 | ASCII、中文 BMP、合法代理对 emoji 原样保留且值相等；U+FFFD 本身也原样保留 |
| input 参数为孤立高代理或孤立低代理 | 高代理后未紧跟低代理、或低代理单独出现时替换为单个 U+FFFD | 单个孤立高或低均得长度 1 的 fffd；连续两个高代理得两个 fffd 长度不变 |
| input 参数为代理序列混排边界的扫描结果 | 左到右单遍扫描，合法对一次消费两码元，否则当前码元单独消费一码元 | 低高颠倒顺序得两个 fffd；高高低序列得 fffd 加完整 d800,dc00 合法对 |
| input 参数为 null、undefined 或数值 | 对参数直接执行规范 ToString 抽象操作，不执行接收者非空检查 | null 得文本 null、undefined 得文本 undefined、BigInt 123n 得 123，均不报错 |
| input 参数为 Symbol 值时的报错行为 | 规范 ToString 对 Symbol 不隐式调用字符串转换而直接抛类型错误 | 抛 TypeError 实例且 e.code 为 undefined；与 String(Symbol) 不抛错形成对照 |
| input 参数为普通对象、数组或装箱值 | 按 ToPrimitive 字符串提示先 toString 再 valueOf，拿到原始值后转字符串 | 自定义 toString 先取串再清洗；数组逗号拼接；装箱字符串拆箱；失败抛对应异常 |
| input 参数为 Buffer 或 TypedArray | 不读取原始字节，统一走对象自身 toString 方法后再做 USV 清洗 | Buffer 按自身 UTF-8 解码再清洗；Uint8Array 按逗号拼接十进制字节数字符串 |

## 外部日志与接口字段写入前的标量清洗实战

设想你在维护一个把外部数据汇总成结构化日志并推送到下游平台的 Node.js 服务：上游 JSON 解析后的字段有时不是字符串（可能是 null、数字甚至嵌套对象），还有些来源通过字符串拼接或切分字节错误地带入了孤立 UTF-16 代理码元。Node.js 字符串本身在内存里允许存放孤立代理而不报错，但一旦把这些字符串交给要求 Unicode 标量值（USVString）的 Web 平台接口、编码器或者严格校验文本合法性的下游协议，就可能被隐式替换成 U+FFFD、触发序列化差异或在不同工具链之间产生不一致结果。在数据离开你的进程边界之前统一用 util.toUSVString 收口，可以让「哪些代理被保留、哪些被替换」在字符串层面提前确定下来。

推荐的接入步骤分四步。第一步在入口处显式从 node:util 导入 toUSVString（命名导入 import 加花括号即可，也可从默认导入的 util 对象上取，两者在 ESM 与 CJS 下是同一个函数引用），不要试图去 String.prototype 或全局对象上找这个方法——它不在字符串原型上。第二步根据上游数据可信度决定是否加 try/catch：如果上游字段可能是普通字符串、数字、布尔、null 或 undefined，直接 toUSVString(value) 即可，无需先写 String(value)（直接传还能保留 null 和 undefined 的规范转换语义）；但如果上游是不可信插件传入的对象（自定义 toString 可能抛异常或返回非原始值）或者可能是 Symbol 类型的参数，就应当包一层 try/catch 捕获 TypeError 或其他自定义异常，按业务降级为明确的替代文本或跳过该字段。

第三步把清洗放在正确的管道位置：如果你之后本来就要把字符串用 Buffer.from(text, "utf8") 或 TextEncoder 编码成 UTF-8 字节发送，要知道 UTF-8 编码器本身遇到孤立代理也会把它编码成 U+FFFD 的三个字节（EF BF BD）——提前调 toUSVString 的意义在于，让你在编码之前就用字符串长度、索引、正则或等值比较看到最终一致的标量形态，避免「字符串阶段一种长度、编码或解码之后另一种内容」的认知错位。第四步明确不可逆性：toUSVString 把孤立代理换成 U+FFFD 是不可逆的有损替换，原始码点一旦丢失就无法找回；如果你的职责是原样转发未知文本而不允许丢信息，就不要中途调它做「清洗」，应当只在上游协议明确要求 USVString 的出口调用。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import utilDefault, { toUSVString } from 'node:util';
import * as utilNs from 'node:util';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

function codes(s) {
  const hex = [];
  for (let i = 0; i < s.length; i++) {
    hex.push(s.charCodeAt(i).toString(16).padStart(4, '0'));
  }
  return `${s.length}:${hex.join(',')}`;
}

function throwsTypeError(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e.name === 'TypeError' && e instanceof TypeError;
  }
}

function checkExportsArityAndIdentity() {
  assert.equal(typeof toUSVString, 'function');
  assert.equal(toUSVString.length, 1);
  assert.equal(utilDefault.toUSVString, toUSVString);
  assert.equal(utilNs.toUSVString, toUSVString);
  assert.equal(createRequire(import.meta.url)('node:util').toUSVString, toUSVString);
  return true;
}

function checkAsciiCjkEmojiPreserved() {
  const a = toUSVString('abc');
  assert.equal(codes(a), '3:0061,0062,0063');
  assert.ok(a === 'abc' && typeof a === 'string');

  const cjk = '技巧';
  const b = toUSVString(cjk);
  assert.equal(codes(b), '2:6280,5de7');
  assert.ok(b === cjk);

  const pair = '\uD83D\uDE00';
  const c = toUSVString(pair);
  assert.equal(codes(c), '2:d83d,de00');
  assert.ok(c === pair);

  const w = 'hello\uD83D\uDE00';
  assert.equal(toUSVString(w), w);
  return true;
}

function checkLoneHighAndLowReplaced() {
  const cases = [
    ['\uD800', '1:fffd'],
    ['\uDC00', '1:fffd'],
    ['\uD800\uD801', '2:fffd,fffd'],
    ['\uDBFF', '1:fffd'],
    ['\uDFFF', '1:fffd'],
  ];
  for (const [input, wantCodes] of cases) {
    const out = toUSVString(input);
    assert.equal(typeof out, 'string');
    assert.equal(codes(out), wantCodes, wantCodes);
    assert.notEqual(out, input);
  }
  return true;
}

function checkPairEdgesAndSwappedOrder() {
  assert.equal(codes(toUSVString('\uD83D\uDE00\uD800')), '3:d83d,de00,fffd');
  assert.equal(codes(toUSVString('\uDC00\uD83D\uDE00')), '3:fffd,d83d,de00');
  assert.equal(codes(toUSVString('\uDC00\uD800')), '2:fffd,fffd');
  assert.equal(codes(toUSVString('\uDBFF\uDFFF')), '2:dbff,dfff');
  assert.equal(toUSVString('\uDBFF\uDFFF'), '\uDBFF\uDFFF');
  return true;
}

function checkHighHighLowGreedyScan() {
  assert.equal(codes(toUSVString('\uD800\uD800\uDC00')), '3:fffd,d800,dc00');
  assert.equal(codes(toUSVString('\uD800\uDC00\uDC00')), '3:d800,dc00,fffd');
  assert.equal(codes(toUSVString('\uDC00\uD800\uDC00')), '3:fffd,d800,dc00');
  const s = '\uD800\uD800\uDC00';
  const out = toUSVString(s);
  assert.equal(out.length, s.length);
  assert.equal(out.charCodeAt(0), 0xfffd);
  assert.equal(out.charCodeAt(1), 0xd800);
  assert.equal(out.charCodeAt(2), 0xdc00);
  return true;
}

function checkSurrogateRangeBoundaries() {
  assert.equal(codes(toUSVString('\uD7FF')), '1:d7ff');
  assert.equal(codes(toUSVString('\uE000')), '1:e000');
  assert.ok(toUSVString('\uD7FF') === '\uD7FF');
  assert.ok(toUSVString('\uE000') === '\uE000');
  const fffd = String.fromCharCode(0xfffd);
  assert.equal(codes(toUSVString(fffd)), '1:fffd');
  assert.ok(toUSVString(fffd) === fffd);
  const emptyOut = toUSVString('');
  assert.equal(emptyOut.length, 0);
  assert.equal(codes(emptyOut), '0:');
  assert.equal(emptyOut, '');
  return true;
}

function checkNonStringPrimitiveCoercions() {
  const cases = [
    [123, '123', '3:0031,0032,0033'],
    [1.5, '1.5', '3:0031,002e,0035'],
    [null, 'null', '4:006e,0075,006c,006c'],
    [undefined, 'undefined', '9:0075,006e,0064,0065,0066,0069,006e,0065,0064'],
    [true, 'true', '4:0074,0072,0075,0065'],
    [123n, '123', '3:0031,0032,0033'],
    [0, '0', '1:0030'],
  ];
  for (const [input, wantStr, wantCodes] of cases) {
    const out = toUSVString(input);
    assert.equal(typeof out, 'string');
    assert.ok(out === wantStr);
    assert.equal(codes(out), wantCodes);
  }
  return true;
}

function checkObjectArrayBufferPaths() {
  const obj = { toString() { return '\uD800x\uDC00'; } };
  assert.equal(codes(toUSVString(obj)), '3:fffd,0078,fffd');
  assert.equal(codes(toUSVString(['a', '\uD800'])), '3:0061,002c,fffd');
  assert.equal(codes(toUSVString(Buffer.from('hi', 'utf8'))), '2:0068,0069');
  assert.equal(codes(toUSVString(Buffer.from('你', 'utf8'))), '1:4f60');
  assert.equal(toUSVString(Buffer.from('hi', 'utf8')), 'hi');
  return true;
}

function checkSymbolThrowsUnlikeStringWrapper() {
  const sym = Symbol('s');
  assert.ok(throwsTypeError(() => toUSVString(sym)));
  let codeProp = 'sentinel';
  let isInst = false;
  try {
    toUSVString(sym);
  } catch (e) {
    codeProp = e.code;
    isInst = e instanceof TypeError;
  }
  assert.equal(codeProp, undefined);
  assert.ok(isInst);
  assert.equal(String(sym), 'Symbol(s)');
  assert.equal(String(sym).length, 9);
  assert.ok(throwsTypeError(() => toUSVString(Object.create(null))));
  return true;
}

function checkWellFormedPrototypeContrast() {
  assert.equal('\uD800'.isWellFormed(), false);
  assert.equal('\uD83D\uDE00'.isWellFormed(), true);
  assert.equal(String.prototype.toWellFormed.call(123), '123');
  assert.equal(codes(String.prototype.toWellFormed.call('\uD800')), '1:fffd');
  assert.ok(throwsTypeError(() => String.prototype.toWellFormed.call(null)));
  assert.ok(throwsTypeError(() => String.prototype.toWellFormed.call(undefined)));
  assert.ok(throwsTypeError(() => String.prototype.toWellFormed.call(Symbol('s'))));
  assert.ok(toUSVString(null) === 'null');
  return true;
}

function main() {
  const checks = [
    ['exports_arity_and_esm_cjs_identity', checkExportsArityAndIdentity],
    ['ascii_cjk_emoji_preserved_unchanged', checkAsciiCjkEmojiPreserved],
    ['lone_high_and_lone_low_replaced_fffd', checkLoneHighAndLowReplaced],
    ['swapped_low_high_and_pair_edges', checkPairEdgesAndSwappedOrder],
    ['high_high_low_left_to_right_pairing', checkHighHighLowGreedyScan],
    ['surrogate_boundaries_and_existing_fffd_kept', checkSurrogateRangeBoundaries],
    ['non_string_tostring_primitives_and_bigint', checkNonStringPrimitiveCoercions],
    ['object_array_and_buffer_tostring_paths', checkObjectArrayBufferPaths],
    ['symbol_throws_typeerror_unlike_string_wrapper', checkSymbolThrowsUnlikeStringWrapper],
    ['iswellformed_and_towellformed_boundary_diffs', checkWellFormedPrototypeContrast],
  ];
  assert.equal(checks.length, 10);
  assert.equal(new Set(checks.map(([k]) => k)).size, 10);
  const lines = [];
  for (const [key, fn] of checks) {
    assert.equal(fn(), true, key);
    assert.match(key, /^[a-z][a-z0-9_]*$/);
    lines.push(`${key}=true`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_arity_and_esm_cjs_identity=true
ascii_cjk_emoji_preserved_unchanged=true
lone_high_and_lone_low_replaced_fffd=true
swapped_low_high_and_pair_edges=true
high_high_low_left_to_right_pairing=true
surrogate_boundaries_and_existing_fffd_kept=true
non_string_tostring_primitives_and_bigint=true
object_array_and_buffer_tostring_paths=true
symbol_throws_typeerror_unlike_string_wrapper=true
iswellformed_and_towellformed_boundary_diffs=true
```

![util.toUSVString 孤立代理替换与类型转换坑 终端实测输出截图](/images/node-util-tousvstring-lone-surrogate-output.png)

第 1 行 `exports_arity_and_esm_cjs_identity=true` 验证了模块导出形态：命名导入的 toUSVString 类型为 function，形参个数 length 为 1；default 默认导入对象的 .toUSVString、import * as 命名空间对象上的 .toUSVString、以及通过 createRequire 拿到的 CJS node:util 上的 toUSVString 四者与命名导入全等（=== 成立）——ESM 与 CJS 共享同一个内置模块函数对象，没有包装层差异。第 2 行 `ascii_cjk_emoji_preserved_unchanged=true` 证明它不是只保留 ASCII 的过滤器：普通 abc 的码元编码为 3:0061,0062,0063 且与原串相等；中文 BMP 字符的码元是 6280 与 5de7 原样保留；合法 emoji 代理对保留为 2:d83d,de00（两个码元不拆开）；含 emoji 的正常字符串转换后与输入值相等（=== 成立）——JS 字符串是不可变原始值，这里说的是值相等而非对象引用身份。第 3 行 `lone_high_and_lone_low_replaced_fffd=true` 覆盖了孤立代理的基本替换：单个 D800、单个 DC00、连续两个高代理 D800 与 D801、以及代理区间两端极值 DBFF 单独出现和 DFFF 单独出现，全部各自换成对应个数的 fffd（长度分别为 1、1、2、1、1 个码元），结果与含代理的原输入不相等。

第 4、5、6 行 `swapped_low_high_and_pair_edges=true`、`high_high_low_left_to_right_pairing=true` 与 `surrogate_boundaries_and_existing_fffd_kept=true` 把 UTF-16 配对的方向性与扫描步进讲透。第 4 行四组用例依次是：合法对加尾部孤立高得 3:d83d,de00,fffd；孤立低加合法对得 3:fffd,d83d,de00；「低在前高在后」颠倒顺序得 2:fffd,fffd（两个都落单各自替换）；最大合法代理对 DBFF 加 DFFF 原样保留为 2:dbff,dfff。第 5 行重点测贪心左到右配对：「高、高、低」（D800、D800、DC00）结果是 3:fffd,d800,dc00——位置 0 的高代理右边是高代理不能配对，换成 fffd 后游标只前进 1 格到位置 1；位置 1 的高代理右边正好是位置 2 的低代理，两者配成合法对保留并一次跳过 2 格，结果码元数保持 3 不变，实测 out 三个 charCodeAt 依次是 0xfffd、0xd800、0xdc00。同组另外两种排列也精确符合步进规则：「高、低、低」得 3:d800,dc00,fffd（前两码元先配对消费，剩下的低代理再换 fffd），「低、高、低」得 3:fffd,d800,dc00（低代理先换 fffd，后两个高低再配对）。第 6 行检查代理区间精确闭边界：代理区前一个码点 D7FF 与代理区后一个码点 E000 都原样保留（1:d7ff 与 1:e000，未被误伤）；合法的 U+FFFD 字符本身也是合法标量值，传进去再出来仍是 fffd 且值相等；空字符串输出长度 0（codes 为 0:）。

第 7、8、9 行 `non_string_tostring_primitives_and_bigint=true`、`object_array_and_buffer_tostring_paths=true` 与 `symbol_throws_typeerror_unlike_string_wrapper=true` 聚焦非字符串输入的 ToString 规则。第 7 行七组输入返回的 typeof 全部是 string：数字 123 得 3 个数字码元、1.5 得含小数点 002e 的 1.5、null 得文本 null 的四个码元、undefined 得九个字母码元、true 得 true 四字母，BigInt 字面量 123n 也顺利转成 123 三个数字码元而不抛错，数字 0 得单字符 0。第 8 行验证对象、数组与 Buffer 的各自 toString 路径：自定义 toString 返回「孤立高 + x + 孤立低」时先拿到该串再清洗成 3:fffd,0078,fffd（x 是 0078 被保留）；数组 [a, 孤立高] 先按 Array.prototype.toString 用逗号连接成含 002c 的串再清洗得 3:0061,002c,fffd；Buffer 传 hi 得到 2:0068,0069，传 UTF-8 编码的汉字「你」得到 1:4f60——证明 Buffer 走的是自身 UTF-8 解码的 toString 而不是逐字节转码点。第 9 行戳破了「等价于 String() 包装」的直觉：Symbol("s") 传给 toUSVString 抛出 TypeError，e 是 TypeError 的 instanceof 实例且 e.code 为 undefined；而 String(sym) 不抛错，返回文本长度为 9（Symbol(s)）。把「null 不报错」「BigInt 转十进制」「Symbol 抛 TypeError」这三条放在一起看，就构成它严格走规范 ToString 抽象操作而非 String() 包装器的铁证（String() 对 Symbol 有专门特判分支，规范 ToString 对 Symbol 则直接抛 TypeError）。

第 10 行 `iswellformed_and_towellformed_boundary_diffs=true` 给出与原型方法的第一组精确分界：原型布尔检查方法对孤立高返回 false、对合法对返回 true（注意它返回布尔而不是字符串）；原型转换方法借调到数字 123 上同样返回文本 123（说明 toWellFormed 后续也走 ToString，所以「能不能接数字」并不是两者的差异），对孤立高也替换为 1:fffd；真正的分水岭是 null、undefined 和 Symbol 接收者：toWellFormed 借调到 null、undefined、Symbol 上全部抛 TypeError，而独立函数 toUSVString(null) 安然返回文本 null。原因是原型方法开头先执行 RequireObjectCoercible(this) 拒绝 null 与 undefined 基值，再谈 ToString；而普通函数参数没有这个「this 非空检查」前置门槛，直接对 input 参数执行 ToString。

## 常见报错与排查对照

下表整理了使用 util.toUSVString 及与字符串原型转换方法对照时最常见的七类报错与误用现象，三列依次对应现象或异常类型、常见触发原因与可操作的解决办法。所有异常名称、码元 hex 编码与布尔结果均来自 Node.js v26.13.1 本机实测，输出展示统一采用纯 ASCII 的码元编码文本而不打印原始代理或 U+FFFD 字符。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError（输入为 Symbol 值） | 直接把 Symbol 传给 toUSVString，规范 ToString 遇到 Symbol 抛错 | 调用前先检查 typeof 是否为 symbol，按业务用显式文本或包装器处理后再清洗 |
| toWellFormed 借调 null 抛 TypeError | 把独立函数当原型方法混用：原型方法先执行 RequireObjectCoercible 拒绝 null | 处理可能为 null 或 undefined 的值时直接调用独立函数 toUSVString 而非借调原型 |
| TypeError（无原型空对象入参） | Object.create(null) 没有 toString 与 valueOf，ToPrimitive 拿不到原始值 | 入口先确认入参类型；对任意不可信对象调用时统一放在 try/catch 保护内 |
| 自定义 RangeError 从转换中冒出 | 对象自定义 toString 或 Symbol.toPrimitive 内部主动抛出业务异常 | toUSVString 不包裹业务异常，外层捕获原异常并按异常类型做降级处理 |
| 结果里的 U+FFFD 无法还原原代理 | 误把有损 USV 替换当成可逆转义，期望从 U+FFFD 找回原来的码点 | 明确清洗是有损操作；需要无损保留原始码元时改走带转义的序列化格式 |
| Buffer 转换结果不是按字节码展开 | 以为 toUSVString 对 Buffer 逐字节转码点，实际先调用 buf.toString() | 牢记它先走 Buffer 的 UTF-8 解码再清洗；要指定编码请先显式 buf.toString(编码) |
| 误在原型或全局对象上查找该方法调用 | 把 util.toUSVString 当成字符串实例方法或浏览器全局函数直接调用 | 统一从 node:util 模块导入后按普通函数 toUSVString(value) 形式调用 |

## 穷举扫描不变量与序列化往返对照

进阶脚本对 util.toUSVString 做了更严格的算法与协议级验证：用七个覆盖代理边界与非代理区的代表码点组成全部 343 个三码元排列做分类穷举，逐项与独立实现的参考扫描器对比，同时检验码元长度不变、幂等投影、输出良构以及与 UTF-8 编码再解码往返结果完全一致。

在算法之外，进阶部分还验证了 Symbol.toPrimitive 收到的 hint 字符串与普通对象 toString/valueOf 回退顺序、空原型对象与不可调用 toString 的报错类型、Buffer 与 Uint8Array 在同为二进制容器时的不同转换路径、toWellFormed 在七种接收者上的完整抛错对照矩阵、以及 ES2019 well-formed JSON.stringify 对孤立代理做无损转义与 toUSVString 有损替换的本质区别。

```javascript
import utilDefault, { toUSVString } from 'node:util';
import * as utilNs from 'node:util';
import assert from 'node:assert/strict';

function codes(s) {
  const hex = [];
  for (let i = 0; i < s.length; i++) {
    hex.push(s.charCodeAt(i).toString(16).padStart(4, '0'));
  }
  return `${s.length}:${hex.join(',')}`;
}

function referenceUsv(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const cu = str.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out.push(cu, next);
          i++;
          continue;
        }
      }
      out.push(0xfffd);
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      out.push(0xfffd);
    } else {
      out.push(cu);
    }
  }
  return String.fromCharCode(...out);
}

function throwsTypeError(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e.name === 'TypeError' && e instanceof TypeError;
  }
}

function checkExhaustiveCategoryTriplesMatchReference() {
  const alpha = [0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0x0061];
  const dec = new TextDecoder('utf-8');
  const enc = new TextEncoder();
  let total = 0;
  let refMatch = 0;
  let lenMatch = 0;
  let utf8Match = 0;
  for (const a of alpha) {
    for (const b of alpha) {
      for (const c of alpha) {
        const s = String.fromCharCode(a, b, c);
        const out = toUSVString(s);
        total++;
        if (out === referenceUsv(s)) refMatch++;
        if (out.length === s.length) lenMatch++;
        if (dec.decode(enc.encode(s)) === out) utf8Match++;
      }
    }
  }
  assert.equal(total, 343);
  assert.equal(refMatch, 343);
  assert.equal(lenMatch, 343);
  assert.equal(utf8Match, 343);
  assert.equal(codes(toUSVString('\uD800\uD800\uDC00\uDC00')), '4:fffd,d800,dc00,fffd');
  assert.equal(codes(toUSVString('\uDC00\uDC00\uD800\uD800')), '4:fffd,fffd,fffd,fffd');
  return true;
}

function checkIdempotenceAndWellFormedOutputs() {
  const alpha = [0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0x0061];
  let total = 0;
  let idemCount = 0;
  let wfCount = 0;
  for (const a of alpha) {
    for (const b of alpha) {
      const s = String.fromCharCode(a, b, a);
      const once = toUSVString(s);
      const twice = toUSVString(once);
      total++;
      if (twice === once) idemCount++;
      if (once.isWellFormed() && !('\uD800\uD800'.isWellFormed())) wfCount++;
    }
  }
  assert.equal(total, 49);
  assert.equal(idemCount, 49);
  assert.equal(wfCount, 49);
  return true;
}

function checkToStringHintAndCallOrder() {
  let hintSeen = 'init';
  const o1 = {
    [Symbol.toPrimitive](h) {
      hintSeen = h;
      return '\uD800z';
    },
  };
  const r1 = toUSVString(o1);
  assert.equal(hintSeen, 'string');
  assert.equal(codes(r1), '2:fffd,007a');

  let cnt = 0;
  const o2 = {
    toString() { cnt++; return '\uD800'; },
    valueOf() { cnt += 100; return 1; },
  };
  const r2 = toUSVString(o2);
  assert.equal(cnt, 1);
  assert.equal(codes(r2), '1:fffd');

  const o3 = {
    toString() { return { nested: true }; },
    valueOf() { return 42; },
  };
  assert.equal(toUSVString(o3), '42');

  const o4 = { toString() { return 'from_ts'; }, valueOf() { return 'from_vo'; } };
  assert.equal(toUSVString(o4), 'from_ts');
  return true;
}

function checkNullProtoNonCallableAndCustomThrow() {
  assert.ok(throwsTypeError(() => toUSVString(Object.create(null))));
  assert.ok(throwsTypeError(() => toUSVString({ toString: 123 })));
  let caughtName = '';
  let caughtMsg = '';
  let isRange = false;
  try {
    toUSVString({
      toString() {
        throw new RangeError('custom-ts-fail');
      },
    });
  } catch (e) {
    caughtName = e.name;
    caughtMsg = e.message;
    isRange = e instanceof RangeError;
  }
  assert.equal(caughtName, 'RangeError');
  assert.equal(caughtMsg, 'custom-ts-fail');
  assert.ok(isRange);
  return true;
}

function checkBoxedStringsAndPrimitiveReturn() {
  const boxed = new String('\uD800');
  assert.equal(codes(toUSVString(boxed)), '1:fffd');
  const boxedAscii = toUSVString(new String('abc'));
  assert.ok(boxedAscii === 'abc');
  assert.equal(typeof boxedAscii, 'string');
  assert.ok(!(boxedAscii instanceof String));
  const boxedNum = new Number(77);
  assert.equal(toUSVString(boxedNum), '77');
  return true;
}

function checkBufferUtf8VsUint8ArrayVsEncoder() {
  assert.equal(codes(toUSVString(Buffer.from('\u4f60', 'utf8'))), '1:4f60');
  assert.equal(codes(toUSVString(Buffer.from([0xff, 0xfe]))), '2:fffd,fffd');
  const bLone = Buffer.from('\uD800', 'utf8');
  assert.equal(bLone.length, 3);
  assert.deepEqual(Array.from(bLone), [0xef, 0xbf, 0xbd]);
  assert.equal(codes(toUSVString(bLone)), '1:fffd');

  const u8 = new Uint8Array([104, 105]);
  assert.equal(u8.toString(), '104,105');
  assert.equal(codes(toUSVString(u8)), '7:0031,0030,0034,002c,0031,0030,0035');
  assert.equal(toUSVString(u8), '104,105');
  return true;
}

function checkToWellFormedRequireObjectCoercibleMatrix() {
  const inputs = [undefined, null, 123, true, 'abc', '\uD800', Symbol('x')];
  const summary = [];
  for (const v of inputs) {
    let usvTag = 'ERR';
    try {
      usvTag = codes(toUSVString(v));
    } catch (e) {
      usvTag = 'ERR:' + e.name;
    }
    let twfTag = 'ERR';
    try {
      twfTag = codes(String.prototype.toWellFormed.call(v));
    } catch (e) {
      twfTag = 'ERR:' + e.name;
    }
    summary.push(`${usvTag}|${twfTag}`);
  }
  assert.deepEqual(summary, [
    '9:0075,006e,0064,0065,0066,0069,006e,0065,0064|ERR:TypeError',
    '4:006e,0075,006c,006c|ERR:TypeError',
    '3:0031,0032,0033|3:0031,0032,0033',
    '4:0074,0072,0075,0065|4:0074,0072,0075,0065',
    '3:0061,0062,0063|3:0061,0062,0063',
    '1:fffd|1:fffd',
    'ERR:TypeError|ERR:TypeError',
  ]);

  const borrowed = String.prototype.toWellFormed;
  assert.ok(throwsTypeError(() => borrowed()));
  assert.equal(borrowed.call('\uD83D\uDE00\uDC00'), toUSVString('\uD83D\uDE00\uDC00'));
  return true;
}

function checkModuleExportLocationAndDescriptors() {
  assert.equal(typeof String.prototype.toUSVString, 'undefined');
  assert.equal(Object.hasOwn(String.prototype, 'toUSVString'), false);
  assert.equal(Object.hasOwn(globalThis, 'toUSVString'), false);
  assert.equal(Object.hasOwn(Buffer.prototype, 'toUSVString'), false);
  assert.equal(typeof Buffer.from('a').toUSVString, 'undefined');
  assert.equal(Object.hasOwn(utilDefault, 'toUSVString'), true);
  assert.equal(Object.hasOwn(utilNs, 'toUSVString'), true);
  const desc = Object.getOwnPropertyDescriptor(utilDefault, 'toUSVString');
  assert.equal(desc.value, toUSVString);
  assert.equal(typeof desc.writable, 'boolean');
  return true;
}

function checkRealisticPayloadAndLargeRepeat() {
  const payload = 'log:' + '\u6280\u5de7' + '\uD83D\uDE00' + '\uD800' + 'sep:' + '\uDC00';
  const out = toUSVString(payload);
  assert.equal(codes(out), '14:006c,006f,0067,003a,6280,5de7,d83d,de00,fffd,0073,0065,0070,003a,fffd');
  assert.ok(out.isWellFormed());

  const chunk = 'a\uD800';
  const big = chunk.repeat(10000);
  const bigOut = toUSVString(big);
  assert.equal(big.length, 20000);
  assert.equal(bigOut.length, 20000);
  assert.equal(codes(bigOut.slice(0, 6)), '6:0061,fffd,0061,fffd,0061,fffd');
  for (let i = 0; i < bigOut.length; i++) {
    const cu = bigOut.charCodeAt(i);
    if (i % 2 === 0) {
      assert.equal(cu, 0x0061);
    } else {
      assert.equal(cu, 0xfffd);
    }
  }
  return true;
}

function checkJsonStringifyLosslessVsUsvLossyReplacement() {
  const lone = '\uD800';
  const jText = JSON.stringify(lone);
  assert.equal(jText.length, 8);
  assert.equal(jText.charCodeAt(1), 0x5c);
  for (let i = 0; i < jText.length; i++) {
    const c = jText.charCodeAt(i);
    assert.ok(c >= 0x20 && c <= 0x7e);
  }
  assert.ok(JSON.parse(jText) === lone);

  const cleaned = toUSVString(lone);
  assert.equal(codes(cleaned), '1:fffd');
  const cleanedRound = JSON.parse(JSON.stringify(cleaned));
  assert.equal(cleanedRound.length, 1);
  assert.equal(cleanedRound.charCodeAt(0), 0xfffd);
  assert.notEqual(cleanedRound, lone);

  const encBytes = Array.from(new TextEncoder().encode(lone));
  assert.deepEqual(encBytes, [0xef, 0xbf, 0xbd]);
  return true;
}

function main() {
  const checks = [
    ['exhaustive_343_category_triples_match_scanner', checkExhaustiveCategoryTriplesMatchReference],
    ['idempotent_projection_and_output_is_wellformed', checkIdempotenceAndWellFormedOutputs],
    ['tostring_hint_and_single_primitive_conversion', checkToStringHintAndCallOrder],
    ['null_prototype_noncallable_and_custom_errors', checkNullProtoNonCallableAndCustomThrow],
    ['boxed_string_objects_and_primitive_return_type', checkBoxedStringsAndPrimitiveReturn],
    ['buffer_utf8_decode_vs_uint8array_join_vs_textencoder', checkBufferUtf8VsUint8ArrayVsEncoder],
    ['wellformed_this_require_object_coercible_matrix', checkToWellFormedRequireObjectCoercibleMatrix],
    ['module_own_export_not_on_string_or_global_prototypes', checkModuleExportLocationAndDescriptors],
    ['realistic_payload_and_large_repeat_chunk_invariants', checkRealisticPayloadAndLargeRepeat],
    ['json_stringify_lossless_vs_usv_lossy_replacement', checkJsonStringifyLosslessVsUsvLossyReplacement],
  ];
  assert.equal(checks.length, 10);
  assert.equal(new Set(checks.map(([k]) => k)).size, 10);
  const lines = [];
  for (const [key, fn] of checks) {
    assert.equal(fn(), true, key);
    assert.match(key, /^[a-z][a-z0-9_]*$/);
    lines.push(`${key}=true`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
exhaustive_343_category_triples_match_scanner=true
idempotent_projection_and_output_is_wellformed=true
tostring_hint_and_single_primitive_conversion=true
null_prototype_noncallable_and_custom_errors=true
boxed_string_objects_and_primitive_return_type=true
buffer_utf8_decode_vs_uint8array_join_vs_textencoder=true
wellformed_this_require_object_coercible_matrix=true
module_own_export_not_on_string_or_global_prototypes=true
realistic_payload_and_large_repeat_chunk_invariants=true
json_stringify_lossless_vs_usv_lossy_replacement=true
```

第 1 行 `exhaustive_343_category_triples_match_scanner=true` 是本篇算法正确性的压舱石。我们选了七个码点代表七个等价类：代理区前最后一个非代理 D7FF、最小高代理 D800、最大高代理 DBFF、最小低代理 DC00、最大低代理 DFFF、代理区后第一个非代理 E000，以及普通 ASCII 字母 a（0061）；对这七个代表做全部三三组合共 7 的三次方即 343 个 UTF-16 字符串。对每个字符串用独立的显式游标参考扫描器计算结果并与 util.toUSVString 比较，343 个全部相等，343 个输出长度与输入码元长度完全相等。更有意思的是第 4 项检查：把这 343 个字符串先用 TextEncoder 编成 UTF-8 字节再用 UTF-8 TextDecoder 解码回来，与直接调 toUSVString 的字符串结果 343 个全部相等！原因在于 UTF-8 编码器遇到任何孤立 UTF-16 代理码元时，都会把它编码成 U+FFFD 对应的三个字节（EF、BF、BD），解码回来恰好就是单个 U+FFFD，与左到右单码元替换规则严丝合缝——换句话说，toUSVString 在纯字符串内存里完成了「UTF-8 编码再解码」的标量投影效果，却不产生任何字节缓冲区开销。该行还断言了四码元用例「高高低低」（D800、D800、DC00、DC00）精确得 4:fffd,d800,dc00,fffd（位置 0 高代理落选，位置 1 与 2 配对，位置 3 低代理剩余孤立），以及「低低高高」精确得四个 fffd（两个低代理先各换 fffd，随后两个高代理末尾相邻不配对也各换 fffd）。

第 2 行 `idempotent_projection_and_output_is_wellformed=true` 检验了幂等投影性质：对七类代表的两两组合再加首码元组成的三元组共 49 个样本，每个样本清洗两次的结果与清洗一次完全相等（f(f(x)) 等于 f(x)），且每一次清洗结果调用 isWellFormed 检查都返回 true——只要输入里已无任何孤立代理，左到右再扫一遍找不到需要替换的目标，自然原样输出。第 3 行 `tostring_hint_and_single_primitive_conversion=true` 把 ToString 的底层调用顺序钉死：带 Symbol.toPrimitive 方法的对象收到的 hint 参数精确是字符串 string（不是 default 也不是 number），返回带代理的串后再被清洗成 fffd 与 z；普通对象只实现 toString 与 valueOf 时，toString 只被调用了一次（计数器为 1），valueOf 完全没被调用（计数器没有加上额外的 100）；当 toString 故意返回一个普通对象（非原始值）时，按 OrdinaryToPrimitive 回退规则去调用 valueOf，拿到数字 42 转成文本 42；而普通对象 toString 返回 from_ts、valueOf 返回 from_vo 时最终取 from_ts，证明字符串提示下 toString 优先级高于 valueOf。

第 4、5 行 `null_prototype_noncallable_and_custom_errors=true` 与 `boxed_string_objects_and_primitive_return_type=true` 覆盖对象转换失败与装箱拆箱边界。无原型对象 Object.create(null) 原型链上既没有 toString 也没有 valueOf 可调用，抛 TypeError；把 toString 属性设成数字 123（不可调用）时该方法被跳过，回退到默认 Object.prototype.valueOf 又返回对象自身而非原始值，同样抛 TypeError；而当对象自定义 toString 主动抛出 RangeError 时，toUSVString 不做任何吞异常或改写包装——捕获到的正是原 RangeError 实例（e.name 与 e.message 原样保留）。第 5 行显示装箱对象按 ToPrimitive 正常拆箱：new String 包住的孤立高代理拆成原始字符串后被清洗成 fffd，包普通文本的拆成原始字符串（typeof 为 string 且 instanceof String 为 false——返回的永远是原始字符串值而非装箱对象），new Number(77) 拆箱后转成文本 77。 转换对象与容器还有更细的差异。第 6 行 `buffer_utf8_decode_vs_uint8array_join_vs_textencoder=true` 对比了三种容器或编码路径的差异。Buffer 继承自 Uint8Array 但覆写了 toString 为 UTF-8 解码：含「你」字的 UTF-8 Buffer 被 toUSVString 转成单个 4f60 码元；含两个字节 FF、FE 的无效 UTF-8 Buffer 在 Buffer 自身解码阶段就已经变成了两个 U+FFFD，于是码元是 2:fffd,fffd；把孤立高代理用 Buffer.from 编成 UTF-8 字节时得到精确三个字节 EF、BF、BD（数组深等于 [0xef, 0xbf, 0xbd]），再清洗仍是 1:fffd。而普通 Uint8Array（字节 104 与 105）没有 UTF-8 解码版 toString，调用它的 toString() 得到的是十进制数字用逗号连接的文本 104,105，所以 toUSVString 输出的码元序列精确对应 104,105 这七个字符（1、0、4、逗号、1、0、5），而不是字节 h 和 i！第 7 行 `wellformed_this_require_object_coercible_matrix=true` 把七种输入在 toUSVString 与 toWellFormed.call 下的输出编码或报错名做成七元对照列表并逐项匹配：undefined 和 null 在独立函数下得到正常文本码元、在原型借调下双双 TypeError；数字、布尔、普通串、孤立高在四者下结果两两相同；Symbol 在两者下都抛 TypeError。借出原型方法引用后直接裸调用（ESM 严格模式 this 为 undefined）也抛 TypeError，而把合法对加尾部孤立低的串借调进去结果与独立函数相同。

最后三行 `module_own_export_not_on_string_or_global_prototypes=true`、`realistic_payload_and_large_repeat_chunk_invariants=true` 与 `json_stringify_lossless_vs_usv_lossy_replacement=true` 明确归属边界与使用场景代价。第 8 行确认该方法只挂在 util 模块导出对象上：String.prototype 上没有这个属性名，globalThis 全局对象上没有，Buffer.prototype 上也没有（Buffer 实例读 .toUSVString 是 undefined），而 util 默认导出对象与 ESM 命名空间对象上的 Object.hasOwn 自有属性检查都为 true，默认导出上的属性描述符 value 正是这个函数且描述符具备标准 writable 布尔字段。第 9 行用一段混有日志前缀、中文「技巧」、emoji 合法对、孤立高代理、分隔前缀与孤立低代理的真实风格字符串验证：输出 14 个码元精确匹配预期 hex 列表（中文、emoji 全保留，两个孤立代理各成一个 fffd）且 isWellFormed 为 true；再把「a 加孤立高」重复拼接一万次得到 20000 个码元的长串，转换后码元长度仍是 20000，并且偶数下标码元全为 0061、奇数下标全为 fffd，无一错位。第 10 行揭示了一个常被忽略的协议事实：现代 JavaScript 的 JSON.stringify 遵循 ES2019 well-formed 规范，遇到孤立高代理不会把坏码元原样吐进字符串，而是输出反斜杠 u 加十六进制数字的转义文本——实测长度为 8（两端引号、0x5c 反斜杠、ud800 五个字符），八个字符全部落在可打印 ASCII 区间（0x20 到 0x7E），JSON.parse 后能够 100% 无损还原出原来那个孤立代理（严格相等为 true）！这说明 JSON 字符串转义对孤立代理是「无损保护」而不是「清洗」：而经 toUSVString 清洗后的字符串已经真的变成码元 fffd，再做 JSON 序列化往返得到的依然是 fffd（长度 1、码位 0xfffd），再也回不到原来的 D800。至于为什么函数叫「转成 USV」：TextEncoder 把孤立代理编成 UTF-8 字节时同样得到 EF、BF、BD 三字节，说明 USV 就是合法 Unicode 标量值的世界，而 toUSVString 让你在字符串阶段提前、显式地跨入这个世界，不必等到编码层隐式替换。

## 注意事项与适用边界

- 绝不直接把含 \uD800 等孤立代理或 U+FFFD 的结果字符串原样 console.log 到测试沙盒输出：终端编码差异和替换符可能触发输出校验失败，建议转成十六进制码元编码或断言后打印布尔。
- toUSVString 对 Symbol 参数抛 TypeError（规范 ToString 行为），与全局 String(Symbol) 返回描述文本不同；若输入类型不可控，调用处请加 try/catch 或先用 typeof 分流。
- 该方法对孤立代理的替换是不可逆的有损操作，替换后的 U+FFFD 无法区分原本就存在的替换符；JSON.stringify 的 \ud800 转义反而是可逆无损的，别混淆两者职责。
- toUSVString 不在字符串原型或全局对象上；对 Buffer 调用时先执行其 UTF-8 解码 toString 再清洗代理，不能当作逐字节解码器。

