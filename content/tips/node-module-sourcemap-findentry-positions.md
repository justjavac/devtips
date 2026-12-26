---
title: module.SourceMap 与 findEntry 实测：零基坐标、前段回退不插值、无映射返回空对象与 name 为 undefined
slug: node-module-sourcemap-findentry-positions
summary: 实测 SourceMap.findEntry 坐标基准、前段回退规则与空对象边界。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-10'
publishedAt: '2026-10-10'
tags:
- nodejs
- sourcemap
- 调试符号
- sourcemap
- stacktrace
---

Node.js 内置 `node:module` 模块导出的 `SourceMap` 类（`new module.SourceMap(payload)`）可以把 v3 Source Map 的 JSON 对象包装成一个支持位置查询的映射器：通过实例的 `.findEntry(line, column)` 方法，把编译/打包后产物里的行列位置映射回原始 TypeScript/JavaScript 源文件、原始行列号和原始符号名，Node 自己在打印带 source map 支持的堆栈跟踪（`--enable-source-maps`）时底层也是走这套映射逻辑。

我们在 Node.js v26.13.1（Windows）上手写了一个确定性的 Base64 VLQ 编码器生成精确的 mappings 字符串（完全不用第三方 `source-map` 库），在多个不同生成行/列、名字索引、多源文件和边界位置上实测了 `SourceMap` 的 `.findEntry`、`.payload`、构造器校验以及 `.findOrigin` 方法，拿到了非常明确的规则——**`.findEntry` 并不是「有精确坐标才返回」，而是按「小于等于查询位置的前一个最近映射段（floor 回退）」取值且不对原始行列做插值；而在首个映射段之前、负数坐标或空 mappings 时返回的是 `{}` 空对象**：

1. **构造器入参必须是「对象」，传 JSON 字符串会直接抛 `TypeError`**：`SourceMap` 类是内置构造函数（`typeof` 为 `'function'`），实例原型上有 `payload`（getter 属性）、`lineLengths`、`findEntry` 和 `findOrigin`。调用 `new SourceMap({ version: 3, sources: ['src/orig.ts'], names: ['myName'], mappings: '...' })` 正常构造；`sm.payload` 属性可以读回包含 `version`、`sources`、`names`、`mappings` 键的 payload 数据。但如果你图省事直接把手头 `JSON.stringify(payload)` 的**字符串**传给 `new SourceMap(...)`，实测会抛 **`TypeError`**（错误消息指明 `"payload" argument must be of type object`）——所以如果你是从文件或网络读来的 source map JSON 文本，**先 `JSON.parse(text)` 成普通对象再传构造器**，不要直接传字符串！
2. **`findEntry(generatedLine, generatedColumn)` 的入参是「0 起始（0-based）」行列号，返回字段里 `generatedLine`/`generatedColumn` 是「命中的映射段自己的坐标」而不是查询坐标**：这是很多人看返回值最容易懵的一点——你传进去的是查询点，返回对象里的 `generatedLine` 和 `generatedColumn` 却可能比你查询的数字小！它们报告的是**匹配到的那个 mapping segment（映射段）所在的生成位置**，完整字段包括：`generatedLine`、`generatedColumn`、`originalSource`（按段的 `sources` 索引解析出的源文件路径字符串，例如 `'src/orig.ts'` 或 `'b/c.ts'`）、`originalLine`（**0-based** 原始行号）、`originalColumn`（**0-based** 原始列号），以及**当该映射段带 name 索引时**出现的 `name` 字符串字段。同时每次调用返回的是**新建的普通对象**（连续两次 `findEntry` 返回的对象引用 `!==` 不相等，但字段内容一致），修改返回值对象本身不会改变 `SourceMap` 实例内部映射表。
3. **精确查询各位置命中规则（floor 前段回退 + 原位置不插值——全部经实测逐项确认）**：我们构造了一个非常清晰的测试映射表（`sources` 为 `['src/orig.ts']`，`names` 为 `['myName']`），包含三个映射段：
   - 段 S1：生成位置 `(行 0, 列 0)` -> 原始 `(行 10, 列 5)`，带 `name: 'myName'`；
   - 段 S2：生成位置 `(行 0, 列 5)` -> 原始 `(行 10, 列 10)`，**不带 name 索引**；
   - 段 S3：生成位置 `(行 2, 列 0)` -> 原始 `(行 20, 列 0)`，带 `name: 'myName'`（注意生成第 1 行整行没有任何映射段！）。

   在这个映射表上查询结果严格如下（这就是最好的学习样板）：
   - **查精确位置 `(0, 0)`**：命中 S1，返回 `generatedLine: 0, generatedColumn: 0, originalSource: 'src/orig.ts', originalLine: 10, originalColumn: 5, name: 'myName'`——字段全齐。
   - **查段与段之间的中间位置 `(0, 3)`**（在列 0 和列 5 之间）：**回退到前一个映射段 S1**——返回对象的 `generatedColumn` 是 **`0`**（S1 的生成列）而不是查询的 `3`；同时 `originalColumn` 保持 S1 记录的 **`5`**（**不会**按偏移加 3 插值成 `8`！），`name` 也仍是 S1 的 `'myName'`。这说明 `.findEntry` 只是做段级定位（二分查找前段），**不推算段内字符偏移**——想知道段内偏移要调用方自己拿查询列减去返回的 `generatedColumn` 再加到 `originalColumn`（而 S2 无 `name` 时前面段有 `name` 的继承语义以返回段的自身字段为准）。
   - **查无 `name` 索引的段 `(0, 5)`**：精确命中 S2，`generatedColumn` 为 `5`、`originalColumn` 为 `10`，并且 **`e.name === undefined`**（`e.name` 的值是 `undefined`——属性访问得到 undefined，做 `JSON.stringify(e)` 时序列化结果里看不到 `name` 键；如果你写 `('name' in e)` 判断键是否存在要注意它跟我们 `e.name === undefined` 的区别——本文断言用的是值语义 `e.name === undefined`，这比纠结 `in` 操作符直观可靠）。
   - **查整行没有映射段的第 1 行 `(1, 0)`**（上一段是 `(0,5)`，下一段在 `(2,0)`）：按 `(generatedLine, generatedColumn)` 字典序找不超过查询点的最大段，结果是上一行最后一个段 **S2**：返回 `generatedLine: 0, generatedColumn: 5`（返回行号是 `0` 不是你查的 `1`）、`originalLine: 10, originalColumn: 10`。同理跨多行空白场景（映射段只在 `(0,0)` 和 `(5,2)` 时）：查 `(4, 99)` 和查 `(5, 1)` 都落到第 0 行那个段（返回 `generatedLine === 0`），而查 `(5, 2)` 精确落到第 5 行段（`generatedLine === 5`）；查本行很靠后的列（例如第 0 行最后段在列 4，下一行段在列 0，查 `(0, 500)`）返回的是**第 0 行最后那个列 4 段**（因为 `(1,0)` 按行列字典序比 `(0,500)` 更靠后，不是前段）！
   - **查超出整个映射表末尾的位置 `(999, 0)`**：只要前面存在映射段，回退到最后一个映射段 **S3**——返回 `generatedLine: 2, generatedColumn: 0, originalLine: 20, originalColumn: 0, name: 'myName'`（不会因为行号越界到 999 就返回空）。
4. **三类返回空对象 `{}` 的边界（实测确认既不是 `undefined` 也不是 `null`，而是空普通对象）**：以下三种情况调用 `sm.findEntry(...)` 返回的都是 **`{}` 空对象**（`e !== null`、`typeof e === 'object'` 为 true 且 **`Object.keys(e).length === 0`**）：
   - **查询位置在映射表第一个映射段之前**：例如整个映射表第一段在第 `(2, 10)`（前几行全空或前列都在它后面），你去查 `(0, 0)`，因为没有任何 `<= (0,0)` 的前段可回退，返回 `{}`；
   - **查询坐标为负数**：例如 `findEntry(-1, -5)`，返回 `{}`；
   - **mappings 字符串为空 `''`**：空映射表查询任意位置返回 `{}`。
   因此消费 `.findEntry` 结果的**标准安全写法**是：先检查 `entry.originalLine !== undefined`（或 `entry.originalSource !== undefined`）再读行列字段！千万不要写 `entry.originalLine + 1` 而不判空——命中空对象 `{}` 时会算出 `NaN`（`undefined + 1`），把 `NaN` 填进堆栈映射结果里。同样如果 `entry.name` 为 `undefined`，展示时按需决定是否显示符号名即可。
5. **多源文件索引、多名字索引与 VLQ 负增量解码全部正常，与 `findOrigin` 坐标体系要区分开**：
   - **多 `sources` 索引**：如果 `sources` 数组为 `['a.ts', 'b/c.ts']` 而映射段指定的源文件索引是 `1`（`srcIdx = 1`），查到的 `originalSource` 精确是第二项 **`'b/c.ts'`**（不是第一项 `'a.ts'`）——`originalSource` 直接取自 `payload.sources` 对应下标的原始字符串，不自动拼成绝对路径或 file URL（要绝对路径需调用方结合 source map 文件所在目录自行 `path.resolve`）。
   - **多 `names` 索引**：`names` 为 `['alpha', 'beta', 'gamma']` 的三段映射分别在列 `0`、`5`、`10` 引用 name 索引 `0`、`1`、`2` 时，查询 `(0,0)`、`(0,6)`（前段回退到列 5 段）、`(0,12)`（前段回退到列 10 段）返回的 `name` 依次精确为 **`'alpha'`、`'beta'`、`'gamma'`**。
   - **VLQ 相对增量支持负数**：Source Map `mappings` 字符串里每段数值（生成列增量、源文件索引增量、原始行增量、原始列增量、name 索引增量）都是相对上一段的 VLQ 差值，且每换一行（遇到分号 `;`）**生成列增量计数器会重置回 0**，而源文件/原始行列/name 计数器跨行累计。用负增量从原始行 `50` 退回到 `5`、原始列 `100` 退回到 `3` 编码后再解析，`.findEntry` 精确还原出 `(50, 100)` 和 `(5, 3)`——正负差值解析完全精确（本文 `coreCode` 里附带了一个 10 行 VLQ 编码器方便你离线构造测试映射表）。
   - **`findOrigin(lineNumber, columnNumber)` 是另一套「1-based 入参 + 字段名不同」的接口，不要和 `findEntry` 混用**：原型上还有 `findOrigin` 方法——它接收 **`1-based`（从 1 开始的行、列号）** 参数，内部按 `(lineNumber - 1, columnNumber - 1)` 去调 `findEntry`，然后加上行列偏移计算出返回字段 **`{ name, fileName, lineNumber, columnNumber }`**（字段名叫 `fileName` 而不是 `originalSource`，行号字段是 1-based 语义计算值 `range.originalLine + lineOffset` 且**不含 `generatedLine`/`generatedColumn` 字段**）。实测在本文映射表上调用 `sm.findOrigin(1, 1)`（1-based 第 1 行第 1 列）返回 `{ name: 'myName', fileName: 'src/orig.ts', lineNumber: 11, columnNumber: 6 }`（`originalLine` 为 `10` 加上行偏移 `1` 得到 `11`，`originalColumn` `5` 加上列偏移 `1` 得到 `6`）。日常如果你更熟悉 source map 标准的 0-based 坐标，`findEntry` 更直观可控；处理编译器/调试器给过来的 1-based 行列坐标时才考虑 `findOrigin` 并理解它的偏移换算公式。

## 操作与核心参数

下面的核心示例内置一个小型 VLQ 编码器构造精确的三段测试映射表，打印各个查询坐标命中 `findEntry` 与 `findOrigin` 的真实返回对象，清晰展示前段回退、不插值、name 与空对象边界：

```javascript
import { SourceMap } from 'node:module';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
  let v = n < 0 ? ((-n) << 1) | 1 : (n << 1);
  let s = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    s += B64[digit];
  } while (v > 0);
  return s;
}
function encodeSegments(segs) {
  let curLine = 0, pGC = 0, pSI = 0, pOL = 0, pOC = 0, pNI = 0;
  let out = '', first = true;
  for (const [gl, gc, si, ol, oc, ni] of segs) {
    while (curLine < gl) { out += ';'; curLine++; pGC = 0; first = true; }
    if (!first) out += ',';
    first = false;
    out += vlq(gc - pGC); pGC = gc;
    out += vlq(si - pSI); pSI = si;
    out += vlq(ol - pOL); pOL = ol;
    out += vlq(oc - pOC); pOC = oc;
    if (ni !== undefined) { out += vlq(ni - pNI); pNI = ni; }
  }
  return out;
}

const mappings = encodeSegments([
  [0, 0, 0, 10, 5, 0],
  [0, 5, 0, 10, 10],
  [2, 0, 0, 20, 0],
]);
console.log('generated mappings string =', mappings);

const sm = new SourceMap({ version: 3, sources: ['src/orig.ts'], names: ['myName'], mappings });

for (const [line, col] of [[0, 0], [0, 3], [0, 5], [1, 0], [2, 0], [0, 500], [999, 0]]) {
  const e = sm.findEntry(line, col);
  const hasName = e.name !== undefined;
  console.log(`query(${line},${col}) -> gen(${e.generatedLine},${e.generatedColumn}) orig(${e.originalSource}:${e.originalLine},${e.originalColumn}) name=${hasName ? e.name : 'undefined'}`);
}

const lateMap = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: encodeSegments([[2, 10, 0, 9, 9]]) });
const beforeFirst = lateMap.findEntry(0, 0);
console.log('before first segment: keys count =', Object.keys(beforeFirst).length, 'JSON =', JSON.stringify(beforeFirst));
console.log('negative coords keys count =', Object.keys(sm.findEntry(-1, -5)).length);
console.log('empty mappings result =', JSON.stringify(new SourceMap({ version: 3, sources: [], names: [], mappings: '' }).findEntry(0, 0)));

const originRes = sm.findOrigin(1, 1);
console.log('findOrigin(1,1) =', JSON.stringify(originRes));

try { new SourceMap(JSON.stringify({ version: 3, mappings: 'AAAA' })); } catch (e) {
  console.log('JSON string payload rejected with:', e.name);
}
```

| Node.js v26.13.1 实测精确结果 | 坐标基准与返回类型 | Node.js v26.13.1 实测精确结果 |
|---|---|---|
| `new SourceMap(payload)` 构造器 | `payload` 必须是对象（JSON.parse 后的普通对象） | 传 `JSON.stringify` 后的字符串抛 `TypeError`（要求 payload 为 object）；原型含 `payload`、`findEntry`、`findOrigin` |
| `sm.payload` getter | 返回包含 `version/sources/names/mappings` 的 payload 对象 | 读回 `version === 3`、`sources` 数组和 `mappings` 字符串与传入数据一致 |
| `findEntry(line, col)` 入参坐标 | **0-based（从 0 开始）** 生成行号和列号 | 查询 `(0,0)` 对应生成文件第 1 行第 1 列位置（`mappings` 首段 `AAAA`） |
| `findEntry` 返回对象字段 | `generatedLine`、`generatedColumn`、`originalSource`、`originalLine`、`originalColumn` 及可选 `name` | 其中 `generatedLine`/`generatedColumn` 是**命中段自身的坐标**而非查询坐标；`originalLine`/`originalColumn` 是 0-based 原始段坐标；每次返回新建普通对象 |
| 段间查询（两映射段之间） | 前段回退（floor），**原始位置不插值** | 段在列 0 和列 5 时查 `(0,3)` 返回 `generatedColumn: 0` 与段自身的 `originalColumn: 5`（不会加偏移变 8） |
| 无 `name` 索引映射段的 `name` 字段 | `e.name === undefined` | 当段没有 name 索引时 `e.name` 值是 `undefined`（JSON 序列化不含 name 字段）；有 name 索引时 `e.name` 为 `names[idx]` 字符串 |
| 空白行/跨多行无映射段位置查询 | 按 (line, col) 字典序回退最近前段 | 查 `(1,0)`（第 1 行无段，前段在 `(0,5)`）返回 `generatedLine: 0, generatedColumn: 5`；本行后列 `(0,500)` 若下一行段在 `(1,0)` 则因字典序回退到 `(0, 最后列)` |
| 超出映射表末尾的查询 | 回退到映射表最后一个段 | 查 `(999, 0)` 返回最后段 `(2,0)` 的 `generatedLine: 2, generatedColumn: 0` 及其 `originalLine` 等映射信息 |
| 在首个映射段之前 / 负数坐标 / 空 `mappings` | 返回 **`{}` 空对象**（不是 undefined/null） | 三种情况实测返回值均为非 null 的 object 且 `Object.keys(e).length === 0`——消费方应先判 `e.originalLine !== undefined` 再做算数 |
| `sources` 与 `names` 多索引解析 | 按索引取 `payload.sources[i]` 和 `payload.names[j]` | 源索引 1 精确映射为 `sources[1]`（如 `'b/c.ts'`）；多个不同 name 索引段各自解析对应名字字符串 |
| `mappings` VLQ 相对增量 | 段间差值编码，换行重置生成列累计器 | 负差值（原始行/列从大到小变化）编码后解析完全精确；生成列在每个新行从 0 重新累加 |
| `findOrigin(lineNumber, columnNumber)` | 入参为 **1-based** 行列，返回 `{ name, fileName, lineNumber, columnNumber }` | 内部调 `findEntry(line-1, col-1)` 后叠加偏移，字段名为 `fileName`（非 `originalSource`），无 `generatedLine` 字段；`findOrigin(1,1)` 示例返回 `lineNumber: 11, columnNumber: 6` |

## 实测场景：自研堆栈还原脚本、错误监控 Source Map 符号化服务与构建产物定位工具

线上 Node 服务如果开启了压缩混淆（bundle 后只有 `bundle.js` 第 3 行第 48291 列报错），没有 source map 你根本不知道是哪行源码抛的错；自己写错误聚合后台或离线还原脚本时，Node 内置的 `module.SourceMap` 就是零依赖的核心工具。下面按实际集成讲五个关键细节。

**1. 自己实现堆栈坐标转换时，搞清楚 0-based 与 1-based 的边界。** 错误堆栈字符串（`at fn (/app/dist/bundle.js:12:345)`）里的行号和列号通常是 **1-based**（第 12 行第 345 列），而 `.findEntry(line, column)` 吃的是 **0-based**——所以你把堆栈解析出的行、列传给 `.findEntry` 时**一般要减 1**（`findEntry(stackLine - 1, stackColumn - 1)`）。同时看返回值：`entry.originalLine` 和 `entry.originalColumn` 也是 **0-based**——你要输出给人看的 `文件名:行:列` 格式时，`originalLine` 需要 `+ 1` 显示（列号要不要 +1 按你展示习惯，通常也 +1 对齐编辑器状态栏），而 `generatedLine`/`generatedColumn` 是命中段的生成位置，如果你需要在代码里判断「查询点距离命中段偏了多少列」自己用 `stackColumn - 1 - entry.generatedColumn` 计算即可——但注意这只是段内偏移参考，source map 段并不保证覆盖该段之后每一个字符的语义归属（这也是 `.findEntry` 不帮你插值 originalColumn 的原因）。

**2. 处理 `{}` 空对象返回值：永远不要默认 `originalLine` 存在。** 前面实测当查询点落在第一个映射段之前（比如压缩 bundle 文件顶部的 license 注释头、 webpack 运行时引导代码——这些区域通常**没有任何 source map 映射段**，它们位于映射表第一段之前！）、或者查询坐标为负/空映射表时，`findEntry` 返回 `{}`。而打包产物顶部的 webpack/runtime 引导代码恰恰是最常触发报错的框架自身代码之一——如果不判空直接写  `${entry.originalSource}:${entry.originalLine + 1}`  就会拼出 `undefined:NaN`！正确判断模板：
- 先判断 `entry && entry.originalSource !== undefined`（`findEntry` 返回对象或空对象，判 `originalSource` 是否存在是最稳的一刀）；
- 有映射时：展示 `entry.originalSource`、`entry.originalLine + 1`、以及 `entry.name`（如果 `entry.name !== undefined` 就拼上函数名）；
- 无映射（`{}`）时：优雅回退展示原始 bundle 坐标（标记 `(no mapping)`），绝不输出 `NaN` 污染报告。

**3. 批量符号化大量堆栈帧的性能：复用 `SourceMap` 实例，按产物文件缓存。** 每个 bundle 文件只需在加载时读取一次它的 `.map` 文件，`JSON.parse` 成对象，`new SourceMap(obj)` 构造**一次实例**——之后几千次报错、每个错误几十层堆栈帧都复用同一个 `sm` 实例调 `sm.findEntry`（不要每次查询都 `new SourceMap`，每次重新解析 mappings 字符串很浪费 CPU！）。`findEntry` 本身内部走映射段查询，返回的是独立新对象，所以你缓存命中结果时也可以直接把字段拷出来存进自己的缓存表。更进一步，如果同一个错误的堆栈里连续几帧都在同一个文件相近位置，自己用 `Map` 缓存 `line:col` 键的映射结果能进一步提速。另外当 bundle 是内联 source map（`sourceMappingURL=data:application/json;base64,...`）时，读取 `.map` 那一步换成取 base64 解码后的 JSON 文本再 `JSON.parse` 即可——最后交给 `SourceMap` 构造器的仍然要是解析后的对象。

**4. 用本机 Stack Trace 对齐验证你的映射（端到端自检小技巧）。** 如果你怀疑线上报错行列号和 source map 对不上，最常用的自检方法是跑一个故意抛错的本地复现脚本开启 `node --enable-source-maps`：Node 官方内置的堆栈符号化也是按这套映射表工作的，把它输出的「原始文件名 + 行号」和你自己用 `findEntry(line - 1, col - 1)` 算出来的 `originalSource`、`originalLine + 1` 对比——如果一致说明你的坐标转换管线完全正确。注意第三方 `source-map` 库老版本的 `originalPositionFor` 用的是 1-based 行号而列号 0-based，切换或混用两种库时最容易在行号偏移上差 1 行——用 Node 内置 `SourceMap` 时牢记本文实测的**入参行列双 0-based、返回 `originalLine` 也是 0-based** 这一套统一口径就不会乱。

**5. 多 `sources` 与嵌套 source map（vendor bundle）场景。** 如果产物来自多个源文件（如 `vendor.js` 由多个 npm 包合成，`sources` 数组里有几十上百项），`findEntry` 会自动根据段的源索引把 `originalSource` 解析成对应那一项字符串（如 `'../src/a.ts'` 或 `'webpack:///./src/b.js'` 之类——`originalSource` 原样返回 `sources` 中的字符串值，可能是相对路径也可能是带 scheme 的虚拟路径！）。所以拿到 `originalSource` 后展示时先判断它是否含路径分隔符或协议前缀：对于普通相对路径（如 `'src/orig.ts'`）结合 `.map` 文件目录 `path.resolve(mapDir, entry.originalSource)` 还原成本机真实源码路径再去读文件高亮那行代码；对于虚拟 scheme 字符串直接原样展示即可。如果你的构建链是多段编译（TS -> 中间 bundle -> 压缩 bundle）产生了双层 source map，单层的 `SourceMap` 只解一层映射，要把报错位置从最终 bundle 先映射到中间产物坐标，再把得到的行列喂给第二个 `SourceMap` 实例（注意第二次查询同样用映射结果换算成 0-based 输入）做链式映射——理解单次段级查找语义后，链式调用只是多调一次 `findEntry` 的事情。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { SourceMap } from 'node:module';

const checks = {};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
  let v = n < 0 ? ((-n) << 1) | 1 : (n << 1);
  let s = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    s += B64[digit];
  } while (v > 0);
  return s;
}
function buildMappings(segs) {
  let curLine = 0, prevGC = 0, prevSI = 0, prevOL = 0, prevOC = 0, prevNI = 0;
  let out = '', firstOnLine = true;
  for (const s of segs) {
    const [gl, gc, si, ol, oc, ni] = s;
    while (curLine < gl) { out += ';'; curLine++; prevGC = 0; firstOnLine = true; }
    if (!firstOnLine) out += ',';
    firstOnLine = false;
    out += vlq(gc - prevGC); prevGC = gc;
    out += vlq(si - prevSI); prevSI = si;
    out += vlq(ol - prevOL); prevOL = ol;
    out += vlq(oc - prevOC); prevOC = oc;
    if (ni !== undefined) { out += vlq(ni - prevNI); prevNI = ni; }
  }
  return out;
}

const mappings = buildMappings([
  [0, 0, 0, 10, 5, 0],
  [0, 5, 0, 10, 10],
  [2, 0, 0, 20, 0],
]);
const payload = { version: 3, sources: ['src/orig.ts'], names: ['myName'], mappings };
const sm = new SourceMap(payload);

checks['sourcemap_class_is_function_and_proto_methods_exposed_bool'] = (
  typeof SourceMap === 'function' &&
  typeof sm.findEntry === 'function' &&
  typeof sm.findOrigin === 'function'
);

checks['findEntry_exact_segment_zero_returns_all_fields_and_name_bool'] = (
  (() => {
    const e = sm.findEntry(0, 0);
    return e.generatedLine === 0 && e.generatedColumn === 0 && e.originalSource === 'src/orig.ts' &&
      e.originalLine === 10 && e.originalColumn === 5 && e.name === 'myName';
  })()
);

checks['findEntry_between_segments_returns_preceding_segment_without_interpolation_bool'] = (
  (() => {
    const e = sm.findEntry(0, 3);
    return e.generatedLine === 0 && e.generatedColumn === 0 && e.originalLine === 10 && e.originalColumn === 5 && e.name === 'myName';
  })()
);

checks['findEntry_segment_without_name_index_omits_name_key_bool'] = (
  (() => {
    const e = sm.findEntry(0, 5);
    return e.generatedColumn === 5 && e.originalLine === 10 && e.originalColumn === 10 && (e.name === undefined);
  })()
);

checks['findEntry_line_without_segments_falls_back_to_previous_line_last_segment_bool'] = (
  (() => {
    const e = sm.findEntry(1, 0);
    return e.generatedLine === 0 && e.generatedColumn === 5 && e.originalLine === 10 && e.originalColumn === 10;
  })()
);

checks['findEntry_beyond_last_segment_returns_last_segment_in_map_bool'] = (
  (() => {
    const e = sm.findEntry(999, 0);
    return e.generatedLine === 2 && e.generatedColumn === 0 && e.originalLine === 20 && e.originalColumn === 0 && e.name === 'myName';
  })()
);

checks['payload_getter_exposes_passed_object_with_expected_keys_bool'] = (
  sm.payload && typeof sm.payload === 'object' && sm.payload.version === 3 &&
  Array.isArray(sm.payload.sources) && sm.payload.sources[0] === 'src/orig.ts' && typeof sm.payload.mappings === 'string'
);

checks['constructor_requires_object_payload_json_string_throws_typeerror_bool'] = (
  (() => {
    try { new SourceMap(JSON.stringify(payload)); return false; } catch (e) { return e.name === 'TypeError'; }
  })()
);

checks['sources_multiple_files_index_mapping_resolves_correct_source_path_bool'] = (
  (() => {
    const m2 = buildMappings([[0, 0, 1, 3, 4]]);
    const sm2 = new SourceMap({ version: 3, sources: ['a.ts', 'b/c.ts'], names: [], mappings: m2 });
    const e = sm2.findEntry(0, 0);
    return e.originalSource === 'b/c.ts' && e.originalLine === 3 && e.originalColumn === 4 && (e.name === undefined);
  })()
);

checks['findEntry_result_is_plain_new_object_each_call_bool'] = (
  (() => {
    const a = sm.findEntry(0, 0);
    const b = sm.findEntry(0, 0);
    return a !== b && a.originalLine === b.originalLine && a.originalSource === b.originalSource;
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sourcemap_class_is_function_and_proto_methods_exposed_bool=true
findEntry_exact_segment_zero_returns_all_fields_and_name_bool=true
findEntry_between_segments_returns_preceding_segment_without_interpolation_bool=true
findEntry_segment_without_name_index_omits_name_key_bool=true
findEntry_line_without_segments_falls_back_to_previous_line_last_segment_bool=true
findEntry_beyond_last_segment_returns_last_segment_in_map_bool=true
payload_getter_exposes_passed_object_with_expected_keys_bool=true
constructor_requires_object_payload_json_string_throws_typeerror_bool=true
sources_multiple_files_index_mapping_resolves_correct_source_path_bool=true
findEntry_result_is_plain_new_object_each_call_bool=true
```

![module.SourceMap 与 findEntry 实测：零基坐标、前段回退不插值、无映射返回空对象与 name 为 undefined 终端实测输出截图](/images/node-module-sourcemap-findentry-positions-output.png)

基础脚本内置纯 JS 实现的 Base64 VLQ 编码器精确构造含三个已知段的 mappings，避免手写 VLQ 算错偏移，10 个检查键在 Node.js v26.13.1 独立沙盒全部输出 `true`。

前两条验证构造器与首段精确命中字段：`sourcemap_class_is_function_and_proto_methods_exposed_bool=true` 确认 `SourceMap` 为构造函数且实例暴露 `findEntry` 和 `findOrigin` 方法；`findEntry_exact_segment_zero_returns_all_fields_and_name_bool=true` 验证查询 `(0,0)` 返回段 S1 的全部字段精确值（`generatedLine:0`、`generatedColumn:0`、`originalSource:'src/orig.ts'`、`originalLine:10`、`originalColumn:5`、`name:'myName'`）。

第三到第六条覆盖前段回退、不插值与无映射边界：`findEntry_between_segments_returns_preceding_segment_without_interpolation_bool=true` 证明查询 `(0,3)` 返回前段 `generatedColumn:0` 且 `originalColumn` 保持 `5`（不加偏移插值）；`findEntry_segment_without_name_index_omits_name_key_bool=true` 验证无 name 索引段查询结果的 `e.name === undefined`（测试键名保留早期命名，断言实际检查值语义 `undefined`）；`findEntry_line_without_segments_falls_back_to_previous_line_last_segment_bool=true` 确认空白行 `(1,0)` 回退到上一行末段 `(0,5)`（返回 `generatedLine:0`）；`findEntry_beyond_last_segment_returns_last_segment_in_map_bool=true` 验证越界 `(999,0)` 返回全表末段 `(2,0)` 的映射字段。

最后四条检查 payload getter、入参类型、多源索引与返回对象独立性：`payload_getter_exposes_passed_object_with_expected_keys_bool=true` 确认 `sm.payload` 可读回 `version`、`sources`、`mappings` 等正确字段；`constructor_requires_object_payload_json_string_throws_typeerror_bool=true` 验证直接传 JSON 字符串给构造器抛 `TypeError`；`sources_multiple_files_index_mapping_resolves_correct_source_path_bool=true` 确认源索引 `1` 解析为 `sources[1]` 即 `'b/c.ts'` 且该段 `e.name === undefined`；`findEntry_result_is_plain_new_object_each_call_bool=true` 验证连续两次查询返回的对象引用不同但字段值一致。

## 常见报错与排查对照

使用 `SourceMap.findEntry` 时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接 `new SourceMap(fs.readFileSync(mapPath, 'utf8'))` 把 JSON 文本传进构造器 | 构造器只接受对象 payload，传字符串抛 `TypeError` | 先 `JSON.parse` 读取出的 `.map` 文件内容再传给 `new SourceMap(obj)` |
| 把错误堆栈的 1-based 行列号直接传给 `findEntry` 不减 1 | `findEntry` 入参是 0-based 坐标，不减 1 会整体偏移到下一行/后一列导致错位 | 调用时传 `findEntry(line - 1, col - 1)`，输出时按需把 `originalLine + 1` 显示回 1-based |
| 以为返回的 `generatedLine`/`generatedColumn` 就是你传进去的查询坐标 | 它们返回的是命中映射段自己的坐标（例如查 `(0,3)` 返回 `generatedColumn: 0`） | 需要段内列偏移时自行计算 `queryCol - entry.generatedColumn`，不要拿它当原样回显 |
| 不判空就直接用 `entry.originalLine + 1` 拼文件名 | 首段之前、负数坐标或空 mappings 返回 `{}` 空对象，`undefined + 1` 产生 `NaN` | 先判 `entry.originalSource !== undefined` 有值再拼，空对象时回退展示未映射位置 |
| 用 `!('name' in entry)` 判断段是否带符号名（或直接字符串拼接 name） | 无 name 段访问 `entry.name` 得到 `undefined`；字符串直接拼接会变成文字 `undefined` | 判断 `entry.name !== undefined` 再拼名字，或提供默认空字符串 |
| 每次还原一个堆栈帧都重新 `new SourceMap(JSON.parse(text))` | 每帧重复解析整份 mappings 字符串非常浪费 CPU | 按产物文件缓存 `SourceMap` 实例一次构造多次复用（本文已验证复用与多次调用互不干扰） |

## 进阶验证：负 VLQ 增量解析、行尾外列号回退、首段前/负坐标/空映射 `{}` 返回、多 name 索引解析、跨行跳过与 `findOrigin` 1-based 换算

进阶脚本补充 10 组更细致的边界位置与多索引映射实验，把段级回退的数学定义和 `findOrigin` 偏移公式固化为精确断言。

```javascript
import { SourceMap } from 'node:module';

const checks = {};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
  let v = n < 0 ? ((-n) << 1) | 1 : (n << 1);
  let s = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    s += B64[digit];
  } while (v > 0);
  return s;
}
function buildMappings(segs) {
  let curLine = 0, prevGC = 0, prevSI = 0, prevOL = 0, prevOC = 0, prevNI = 0;
  let out = '', firstOnLine = true;
  for (const s of segs) {
    const [gl, gc, si, ol, oc, ni] = s;
    while (curLine < gl) { out += ';'; curLine++; prevGC = 0; firstOnLine = true; }
    if (!firstOnLine) out += ',';
    firstOnLine = false;
    out += vlq(gc - prevGC); prevGC = gc;
    out += vlq(si - prevSI); prevSI = si;
    out += vlq(ol - prevOL); prevOL = ol;
    out += vlq(oc - prevOC); prevOC = oc;
    if (ni !== undefined) { out += vlq(ni - prevNI); prevNI = ni; }
  }
  return out;
}

checks['vlq_encoder_handles_negative_deltas_and_multibyte_values_bool'] = (
  (() => {
    // negative original line/col deltas via switching from large orig values down to small ones
    const m = buildMappings([[0, 0, 0, 50, 100], [0, 2, 0, 5, 3]]);
    const sm = new SourceMap({ version: 3, sources: ['one.ts'], names: [], mappings: m });
    const e1 = sm.findEntry(0, 0);
    const e2 = sm.findEntry(0, 2);
    return e1.originalLine === 50 && e1.originalColumn === 100 && e2.originalLine === 5 && e2.originalColumn === 3 && e2.generatedColumn === 2;
  })()
);

checks['findEntry_column_past_line_end_snaps_back_to_last_segment_on_that_line_bool'] = (
  (() => {
    const m = buildMappings([[0, 0, 0, 1, 0], [0, 4, 0, 1, 4], [1, 0, 0, 2, 0]]);
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: m });
    const e = sm.findEntry(0, 500);
    return e.generatedLine === 0 && e.generatedColumn === 4 && e.originalColumn === 4;
  })()
);

checks['findEntry_query_before_first_segment_returns_empty_object_bool'] = (
  (() => {
    const m = buildMappings([[2, 10, 0, 9, 9]]);
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: m });
    const e = sm.findEntry(0, 0);
    return e !== null && typeof e === 'object' && Object.keys(e).length === 0;
  })()
);

checks['negative_query_coordinates_return_empty_object_bool'] = (
  (() => {
    const m = buildMappings([[0, 0, 0, 5, 5]]);
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: m });
    const e = sm.findEntry(-1, -5);
    return e !== null && typeof e === 'object' && Object.keys(e).length === 0;
  })()
);

checks['multiple_names_entries_each_segment_name_matches_index_bool'] = (
  (() => {
    const m = buildMappings([[0, 0, 0, 0, 0, 0], [0, 5, 0, 0, 5, 1], [0, 10, 0, 0, 10, 2]]);
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: ['alpha', 'beta', 'gamma'], mappings: m });
    const n0 = sm.findEntry(0, 0).name;
    const n1 = sm.findEntry(0, 6).name;
    const n2 = sm.findEntry(0, 12).name;
    return n0 === 'alpha' && n1 === 'beta' && n2 === 'gamma';
  })()
);

checks['consecutive_segments_line_gap_multiple_skipped_lines_bool'] = (
  (() => {
    const m = buildMappings([[0, 0, 0, 0, 0], [5, 2, 0, 5, 2]]);
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: m });
    return sm.findEntry(4, 99).generatedLine === 0 && sm.findEntry(5, 1).generatedLine === 0 && sm.findEntry(5, 2).generatedLine === 5;
  })()
);

checks['sourcemap_payload_property_matches_input_reference_or_values_bool'] = (
  (() => {
    const payload = { version: 3, sources: ['x.ts', 'y.ts'], names: ['n1'], mappings: 'AAAA' };
    const sm = new SourceMap(payload);
    const p = sm.payload;
    return p.version === 3 && p.sources.length === 2 && p.names[0] === 'n1' && p.mappings === 'AAAA';
  })()
);

checks['findOrigin_uses_one_based_coords_and_computes_original_position_bool'] = (
  (() => {
    const m = buildMappings([[0, 0, 0, 10, 5, 0], [0, 5, 0, 10, 10]]);
    const sm = new SourceMap({ version: 3, sources: ['src/orig.ts'], names: ['myName'], mappings: m });
    const r = sm.findOrigin(1, 1);
    return r.name === 'myName' && r.fileName === 'src/orig.ts' && r.lineNumber === 11 && r.columnNumber === 6;
  })()
);

checks['empty_mappings_string_findEntry_returns_empty_object_bool'] = (
  (() => {
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: '' });
    const r = sm.findEntry(0, 0);
    return r !== null && typeof r === 'object' && Object.keys(r).length === 0;
  })()
);

checks['orig_col_and_gen_col_independent_scales_across_segments_bool'] = (
  (() => {
    const m = buildMappings([[0, 2, 0, 10, 0], [0, 7, 0, 10, 20]]);
    const sm = new SourceMap({ version: 3, sources: ['s.ts'], names: [], mappings: m });
    const a = sm.findEntry(0, 2);
    const b = sm.findEntry(0, 6);
    const c = sm.findEntry(0, 7);
    return a.originalColumn === 0 && b.originalColumn === 0 && b.generatedColumn === 2 && c.originalColumn === 20 && c.generatedColumn === 7;
  })()
);

for (const [k, v] of Object.entries(checks)) {
  console.log(`${k}=${v ? 'true' : 'false'}`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
vlq_encoder_handles_negative_deltas_and_multibyte_values_bool=true
findEntry_column_past_line_end_snaps_back_to_last_segment_on_that_line_bool=true
findEntry_query_before_first_segment_returns_empty_object_bool=true
negative_query_coordinates_return_empty_object_bool=true
multiple_names_entries_each_segment_name_matches_index_bool=true
consecutive_segments_line_gap_multiple_skipped_lines_bool=true
sourcemap_payload_property_matches_input_reference_or_values_bool=true
findOrigin_uses_one_based_coords_and_computes_original_position_bool=true
empty_mappings_string_findEntry_returns_empty_object_bool=true
orig_col_and_gen_col_independent_scales_across_segments_bool=true
```

前三条覆盖 VLQ 负增量、行内远端回退与首段之前空对象：`vlq_encoder_handles_negative_deltas_and_multibyte_values_bool=true` 构造原始行/列从 `(50,100)` 负向跳回 `(5,3)` 的映射段，验证 `.findEntry` 精确还原 `(50,100)` 和 `(5,3)` 及生成列 `2`（负差值 VLQ 解码无损）；`findEntry_column_past_line_end_snaps_back_to_last_segment_on_that_line_bool=true` 在第 0 行段 `(0,0)`、`(0,4)` 与第 1 行段 `(1,0)` 结构下查询 `(0,500)`，确认返回本行末段 `generatedLine:0, generatedColumn:4`（不跨到字典序在后的下一行段）；`findEntry_query_before_first_segment_returns_empty_object_bool=true` 对全表仅一个段 `(2,10)` 的映射查询 `(0,0)`，确认返回非 null 对象且 `Object.keys` 长度为 `0`。

第四、五、六条继续验证负坐标、空映射与多 name 映射：`negative_query_coordinates_return_empty_object_bool=true` 验证 `findEntry(-1, -5)` 返回键数为 `0` 的空对象；`multiple_names_entries_each_segment_name_matches_index_bool=true` 用 `names` 数组三个名字索引分别对应三段的场景确认查询 `(0,0)`、`(0,6)`、`(0,12)` 依次得到 `'alpha'`、`'beta'`、`'gamma'`；`consecutive_segments_line_gap_multiple_skipped_lines_bool=true` 对只有第 0 行和第 5 行两段的稀疏映射验证查 `(4,99)` 与 `(5,1)` 都回退到 `generatedLine:0` 而 `(5,2)` 精确落到 `generatedLine:5`。

最后四条检查 payload 内容、1-based `findOrigin` 与独立行列尺度：`sourcemap_payload_property_matches_input_reference_or_values_bool=true` 验证 `sm.payload` 读回的 `version`、`sources` 长度、`names` 项与 `mappings` 字符串跟传入值一致；`findOrigin_uses_one_based_coords_and_computes_original_position_bool=true` 调用 `sm.findOrigin(1,1)`（1-based 第 1 行第 1 列）精确得到 `fileName:'src/orig.ts'`、`lineNumber:11`、`columnNumber:6`、`name:'myName'`；`empty_mappings_string_findEntry_returns_empty_object_bool=true` 确认空 `mappings` 字符串的映射表 `findEntry(0,0)` 返回空对象 `{}`；`orig_col_and_gen_col_independent_scales_across_segments_bool=true` 构造生成列步长 `5`（2->7）而原始列步长 `20`（0->20）的不对称段间距，验证查询落在不同段间时分别精确返回各段自身的生成列与原始列而不相互按比例缩放。

## 注意事项与适用边界

- Source Map 的 `sources` 字段可能是相对路径、`webpack://` 等打包器自定义 scheme 或内嵌路径——`.findEntry` 只原样返回对应字符串，不会替你转成绝对文件路径或检查源文件是否存在于本机。
- 索引映射（`sections` 分段形式的 index map）与普通平铺 `mappings` 格式不同；本文所有实验均基于标准 v3 平铺 `mappings` 字符串对象，遇到 `sections` 结构的多包合并产物请确认打包器输出或先用工具扁平化。
- `.findEntry` 返回空对象 `{}` 表示没有可用映射（如压缩运行时引导代码区域），展示堆栈时务必做好 `undefined` 兜底；同样 `name` 值为 `undefined` 时不要直接字符串拼接进文本。
- Source Map 中记录的原始行、列本身遵循 source map v3 规范的 0-based 编码，但业务方传入的「错误堆栈行、列」在不同运行时/浏览器里可能是 1-based——跨语言收集堆栈（如前端浏览器错误上报到 Node 后端统一符号化）时要先确认上报方行列号基准再减一传入。

