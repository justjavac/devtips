---
title: RegExp 的 d 标志与 .indices 捕获组区间实战避坑
slug: node-regexp-d-hasindices-indices-groups
summary: 加 d 标志后匹配数组多出 .indices 区间数组，但未匹配组是 undefined 且 JSON 序列化会丢弃它。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-05'
publishedAt: '2026-09-05'
tags:
- nodejs
- regexp
- javascript
- unicode
---

JavaScript 正则表达式的 d 标志（hasIndices）让 exec 与 matchAll 返回的匹配数组额外携带捕获组起止位置的 .indices 区间数组，本篇在 Node.js v26.13.1 上实测它的索引坐标系、可选组边界与序列化保留规则。

先分清属性的归属位置：开启 d 后 hasIndices 是 RegExp 实例继承自 RegExp.prototype 的只读 getter（描述符只有 get 没有 set，ESM 严格模式手动赋值抛 TypeError），而 exec 返回的 match 数组自身没有 hasIndices，多出来的是数组属性 indices。不加 d 时正则的 hasIndices 为 false，结果数组连 indices 自有属性都不存在（index 起始下标属性则始终存在）。indices 的长度恒等于 match.length，元素 0 对应整个匹配、其后各元素对应编号捕获组，参与匹配的元素是左闭右开二元区间 [start, end)，满足源串 s.slice(...pair) 严格等于对应捕获文本的恒等式。含命名组时 m.indices.groups 以组名映射到与数字组一致的区间，且 m.groups 与 m.indices.groups 的原型都为 null；无命名组时 m.indices.groups 值为 undefined，但 indices 上仍存在值为 undefined 的自有 groups 属性，由于它不是数字下标所以不改变 indices.length。

未参与匹配的组与空匹配组必须严格区分。可选组没命中时 m[i]、m.indices[i] 和两侧 groups 的对应值全部是 undefined（不是 [0,0] 也不是 null），尽管 groups 里该键名用 in 检查仍存在；而 [0,0] 表示在位置 0 匹配到了空字符串（如 a* 在纯 b 串开头命中空串），代表真实参与了匹配但宽度为 0。消费区间时直接解构 ([s, e]) 遇到 undefined 会抛 TypeError，稳妥写法是先判 p == null 再 slice。另一个核心事实是坐标单位：indices 使用 UTF-16 码元下标而不是 Unicode 码点序号，emoji 在 JS 里占 2 个码元，实测 emoji 加 abc 的字符串 .length 为 5 而 Array.from 码点数只有 4，/abc/d 的区间是 [2,5] 而非从 1 开始，即便加 u 标志匹配整个含 emoji 模式 /😀abc/du 的区间也是 [0,5]。这套坐标与原生 slice、substring 完全一致，但若拿 indices 去切 Array.from 的码点数组就会错位（实测切出 bc 而不是 abc）。

区间还精确反映匹配跨度边界：普通非捕获 lookbehind 与 lookahead 里的字符不计入全匹配区间，但写在 lookbehind 内部的捕获组区间会落在主匹配起点之前（实测组区间 [3,5] 而全匹配区间 [5,10]，slice 恒等式依然成立）；重复组内层捕获区间记录最后一次迭代跨度，反向引用重复出现的文本不新增索引项。最后也是生产中最常踩的坑：indices 虽然描述符 writable、enumerable、configurable 全 true，但 JSON.stringify 序列化数组时只处理数字下标，挂在 match 数组上的 indices、groups、index、input 会被全部丢弃；直接序列化 m.indices 也会丢掉它身上的 groups。相比之下 structuredClone 深拷贝能完整保留 indices 与 groups 且与原对象隔离，对象展开 {...m} 摊到普通对象后 JSON 也能留住 indices，而 m.slice()、Array.from(m) 或 [...m] 只拷贝元素会丢光 indices。跨接口传输时应显式构造普通对象 DTO，并把未匹配项统一转成 null。

## 操作与核心参数

下面代码用纯内存字符串演示 hasIndices 与 indices 的归属位置、命名组区间与 slice 核对、未匹配可选组的 undefined 安全映射、emoji 前缀下 UTF-16 跨度、matchAll 配 dg 的绝对偏移，以及直接 JSON.stringify 丢区间与显式 DTO 保留区间的对照。

```javascript
const s = 'date=2026-12-27 rest';
const re = /(?<year>\d{4})-(?<month>\d{2})/d;
const m = re.exec(s);
console.log('re.hasIndices=' + re.hasIndices + ' m.hasIndices=' + m.hasIndices + ' isArr=' + Array.isArray(m.indices));
console.log('indices=' + JSON.stringify(m.indices));
console.log('m0=' + m[0] + ' slice0=' + s.slice(...m.indices[0]) + ' sliceYear=' + s.slice(...m.indices.groups.year));

const mo = /(?<main>a)(?<opt>b)?/d.exec('a only');
console.log('optional_unmatched pair=' + mo.indices[2] + ' safe=' + JSON.stringify(mo.indices.map(p => p == null ? null : 'a only'.slice(...p))));

const em = '😀abc';
const me = /abc/d.exec(em);
console.log(`emoji len=${em.length} cpLen=${Array.from(em).length} span=${JSON.stringify(me.indices[0])} slice=${em.slice(...me.indices[0])}`);

const all = [...'ab_cd_ef'.matchAll(/[a-z]{2}/dg)].map(x => JSON.stringify(x.indices[0]));
console.log('matchAll dg spans=' + all.join(' '));

const mNo = /abc/.exec('xxabcxx');
console.log('without_d indices=' + mNo.indices + ' hasOwn=' + Object.prototype.hasOwnProperty.call(mNo, 'indices'));

const dumped = JSON.stringify(m);
const dto = { text: m[0], spans: m.indices.map(p => [...p]), named: { ...m.indices.groups } };
const back = JSON.parse(JSON.stringify(dto));
console.log('stringify_match=' + dumped);
console.log('dto_roundtrip_span0=' + JSON.stringify(back.spans[0]) + ' sliceYearBack=' + s.slice(...back.named.year));
```

| 实测行为与边界 | 所在位置与形态 | 实测行为与边界 |
|---|---|---|
| RegExp 实例的 hasIndices 只读属性 | 定义在 RegExp.prototype 上的 getter，开启 d 标志时为 true。 | 本机实测实例无该自有属性，描述符 set 为 undefined；ESM 严格模式手动赋值抛 TypeError。 |
| 匹配结果数组上的 indices 区间数组属性 | 仅开启 d 时由 exec 或 matchAll 在返回数组上附加的普通数组属性。 | length 等于 m.length；不加 d 时该自有属性完全不存在，而不是空数组或 null。 |
| 左闭右开区间二元组结构 start 与 end | 左闭右开半开区间，坐标单位为 UTF-16 码元下标。 | 对所有已参与匹配的项，s.slice 展开区间恒等于对应捕获文本；可直接展开进 slice。 |
| indices.groups 命名组区间对象 | 命名组名到对应二元区间的映射对象，无命名组时值为 undefined。 | 含命名组时原型为 null（与 m.groups 一致）；indices 始终有名为 groups 的自有属性但不占 length。 |
| 正则中未参与匹配的可选捕获组所对应的索引值 | 可选组或交替分支未命中时该捕获组对应的索引值。 | m[i]、m.indices[i] 与 groups 对应项全部严格为 undefined；groups 里键名仍存在。 |
| 正则捕获组匹配到空字符串时的起止相等区间对 | 组参与匹配但消耗零个字符时的合法起止对。 | 本机 a* 在 bbb 上匹配空串得到区间 [0,0]，与未参与匹配的 undefined 含义截然不同。 |
| matchAll 迭代配合 g 与 d 标志组合 | 要求正则带 g 才允许迭代；加 d 后每次迭代元素带绝对区间。 | 不带 g 调 matchAll 抛 TypeError；带 dg 时各 match 的区间是相对原始整串的绝对 UTF-16 偏移。 |
| RegExp 的 flags 属性中 d 标志排序 | RegExp.prototype.flags 按规范固定顺序拼接所有已开启标志字母。 | 本机实测 d 同时配 g 时 flags 字符串为 dg 即 d 排在 g 前；重复写 dd 构造正则会抛 SyntaxError。 |

## 高亮区间映射在 emoji 与 JSON 中的错位排查

想象你在 Node.js 服务端实现一个日志模板高亮与敏感字段脱敏接口：前端编辑器把一整段文本发给后端，后端用带命名捕获组的正则找出日期、用户令牌和邮箱等片段，把每段的起止位置返回给前端做高亮标注或直接做区间替换。第一版开发者没加 d 标志，为了算捕获子串的位置用了 s.indexOf(m[i]) 搜索子串下标，结果模板里同一个词出现两次时所有区间都指到了第一次出现的位置，高亮框全叠在一起。改成加 d 标志后，你用 indices 里的 [start, end) 直接回切源串，重复词问题立刻解决——这也是 indices 相比手写 indexOf 的根本优势：区间来自正则引擎匹配时的真实扫描位置，不受重复子串干扰。

但第二版上线前测试两个场景接连翻车。第一个场景是日志里含 emoji 或生僻扩展汉字，前端同事收到区间后为了「方便按字符处理」先用 Array.from(text) 把文本拆成码点数组再按区间 splice，结果 emoji 后面的所有高亮位置整体向左偏了一位，把相邻汉字也框了进去。原因正是 indices 用的是 JS 原生 UTF-16 码元下标（emoji 算 2 个码元），Array.from 拆出的数组下标是 Unicode 码点序号（emoji 算 1 个元素）。正确的对齐方式是前端直接用原生 text.slice(start, end) 或 substring 读取和替换，这两个 API 与 indices 处于同一坐标系；如果业务里确实维护的是码点数组，就必须先把 UTF-16 偏移换算成码点偏移，不能混用。

第二个场景出在接口返回与前端消费环节：后端图省事写了 res.json({ matches: allMatches }) 把 matchAll 产出的 match 数组直接塞进响应 JSON，前端解析后访问 m.indices 全是 undefined，高亮全部失效；而本地调试时 console.log(matchArray) 明明能看到末尾附带的 indices 和 groups，极具迷惑性。修复时你们先把 indices 单独抽出来 JSON.stringify，又发现 groups 对象跟着没了（因为 indices 本身也是数组），而且未参与匹配的可选组在 spans 数组里从 undefined 变成了 null、在 groups 对象里连键名都消失了，前端一处直接解构 [s, e] 的代码在 null 上抛 TypeError。最终定型的稳定契约是后端显式构造纯数据 DTO：每个匹配输出一个普通对象，包含 text、spans（每个二元组拷贝成新数组，未匹配项统一写成 null）以及 named（当 m.indices.groups 存在时通过 Object.entries 与 Object.fromEntries 生成普通对象，不存在时用空对象兜底，同样把 undefined 归一成 null）。前端守卫统一写 if (pair == null) 跳过未参与组，这样 undefined 与 null 两种空形态都安全兼容，区间、命名组和原始匹配文本才能完整无损地穿过 JSON 边界。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
const results = [];
const record = (key, fn) => {
  try {
    results.push([key, fn() === true]);
  } catch {
    results.push([key, false]);
  }
};

record('has_indices_on_regexp_not_match', () => {
  const re = /(?<year>\d{4})-(?<month>\d{2})/d;
  const m = re.exec('date=2026-12-27 rest');
  return re.hasIndices === true
    && Object.prototype.hasOwnProperty.call(re, 'hasIndices') === false
    && m !== null
    && m.hasIndices === undefined
    && Object.prototype.hasOwnProperty.call(m, 'hasIndices') === false
    && Array.isArray(m.indices) === true
    && re.flags === 'd'
    && /(a)/dg.flags === 'dg';
});

record('indices_shape_length_and_halfopen_slice', () => {
  const s = 'date=2026-12-27 rest';
  const m = /(?<year>\d{4})-(?<month>\d{2})/d.exec(s);
  if (m.indices.length !== m.length || m.length !== 3 || m.index !== 5) return false;
  if (JSON.stringify(m.indices[0]) !== '[5,12]' || m[0] !== '2026-12') return false;
  for (let i = 0; i < m.length; i++) {
    const pair = m.indices[i];
    if (!Array.isArray(pair) || pair.length !== 2) return false;
    if (s.slice(pair[0], pair[1]) !== m[i]) return false;
    if (pair[1] - pair[0] !== m[i].length) return false;
  }
  return true;
});

record('indices_groups_named_spans_and_null_proto', () => {
  const s = 'date=2026-12-27 rest';
  const m = /(?<year>\d{4})-(?<month>\d{2})/d.exec(s);
  const keys = Object.keys(m.indices.groups).sort().join(',');
  return keys === 'month,year'
    && JSON.stringify(m.indices.groups.year) === JSON.stringify(m.indices[1])
    && m.indices.groups.month[1] === m.indices[2][1]
    && s.slice(...m.indices.groups.year) === m.groups.year
    && s.slice(...m.indices.groups.month) === m.groups.month
    && Object.getPrototypeOf(m.indices.groups) === null
    && Object.getPrototypeOf(m.groups) === null
    && Object.prototype.hasOwnProperty.call(m.indices, 'groups')
    && m.indices.length === m.length;
});

record('unmatched_optional_group_undefined', () => {
  const s2 = 'a only';
  const m2 = /(?<main>a)(?<opt>b)?/d.exec(s2);
  const guarded = m2.indices.map((p) => (p == null ? null : s2.slice(...p)));
  return m2[2] === undefined
    && m2.indices[2] === undefined
    && m2.groups.opt === undefined
    && m2.indices.groups.opt === undefined
    && JSON.stringify(m2.indices[0]) === '[0,1]'
    && JSON.stringify(m2.indices[1]) === '[0,1]'
    && Object.prototype.hasOwnProperty.call(m2.indices.groups, 'opt')
    && 'opt' in m2.indices.groups
    && JSON.stringify(guarded) === '["a","a",null]';
});

record('no_d_flag_no_indices_property', () => {
  const reNo = /abc/;
  const mNo = reNo.exec('xxabcxx');
  const allG = [...('xxabcabc'.matchAll(/abc/g))];
  const plainGMatch = 'xxabcabc'.match(/abc/dg);
  return reNo.hasIndices === false
    && !Object.prototype.hasOwnProperty.call(mNo, 'indices')
    && mNo.indices === undefined
    && mNo.index === 2
    && allG.every((x) => x.indices === undefined)
    && Array.isArray(plainGMatch)
    && plainGMatch[0] === 'abc'
    && plainGMatch.indices === undefined;
});

record('utf16_code_unit_offsets_with_emoji', () => {
  const em = '😀abc';
  const mEm = /abc/d.exec(em);
  const mEmDu = /😀abc/du.exec(em);
  const codePointSlice = Array.from(em).slice(...mEm.indices[0]).join('');
  return em.length === 5
    && Array.from(em).length === 4
    && JSON.stringify(mEm.indices[0]) === '[2,5]'
    && em.slice(...mEm.indices[0]) === 'abc'
    && JSON.stringify(mEmDu.indices[0]) === '[0,5]'
    && em.slice(...mEmDu.indices[0]) === '😀abc'
    && codePointSlice === 'bc';
});

record('matchall_dg_absolute_offsets_and_flags', () => {
  const s2 = 'ab_cd_ef';
  const all = [...s2.matchAll(/[a-z]{2}/dg)];
  let noGThrows = false;
  try {
    [...s2.matchAll(/[a-z]{2}/d)];
  } catch (e) {
    noGThrows = e instanceof TypeError;
  }
  return all.length === 3
    && all.every((x) => Array.isArray(x.indices) && Array.isArray(x.indices[0]))
    && all.map((x) => JSON.stringify(x.indices[0])).join(' ') === '[0,2] [3,5] [6,8]'
    && /(a)/dg.flags === 'dg'
    && noGThrows;
});

record('lookaround_and_repetition_span_semantics', () => {
  const mLook = /(?<=item-)(\d{3})(?=-ok)/d.exec('xx item-123-ok yy');
  const mRep = /(?<outer>(?<inner>x)+)/d.exec('xxx');
  return mLook[0] === '123'
    && mLook.index === 8
    && JSON.stringify(mLook.indices[0]) === '[8,11]'
    && JSON.stringify(mLook.indices[1]) === '[8,11]'
    && mRep.groups.inner === 'x'
    && JSON.stringify(mRep.indices.groups.inner) === '[2,3]'
    && JSON.stringify(mRep.indices[2]) === '[2,3]'
    && 'xxx'.slice(...mRep.indices.groups.inner) === mRep.groups.inner;
});

record('indices_mutable_and_exec_returns_fresh_arrays', () => {
  const s = 'date=2026-12-27 rest';
  const re = /(?<year>\d{4})-(?<month>\d{2})/d;
  const m = re.exec(s);
  const mOther = re.exec(s);
  const desc = Object.getOwnPropertyDescriptor(m, 'indices');
  const before = m[0];
  m.indices[0][0] = 999;
  return desc.writable === true
    && desc.enumerable === true
    && desc.configurable === true
    && m.indices[0][0] === 999
    && m[0] === before
    && mOther.indices !== m.indices
    && mOther.indices[0][0] === 5
    && mOther.indices[0] !== m.indices[0];
});

record('json_stringify_array_drops_indices_props', () => {
  const s = 'date=2026-12-27 rest';
  const m = /(?<year>\d{4})-(?<month>\d{2})/d.exec(s);
  const j = JSON.stringify(m);
  const parsed = JSON.parse(j);
  const ji = JSON.stringify(m.indices);
  const jSpread = JSON.stringify({ ...m });
  return j === '["2026-12","2026","12"]'
    && !j.includes('"indices"')
    && !j.includes('"groups"')
    && !j.includes('"index"')
    && Array.isArray(parsed)
    && parsed.indices === undefined
    && parsed.groups === undefined
    && !ji.includes('"groups"')
    && jSpread.includes('"indices"');
});

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  const bad = results.filter(([, v]) => !v).map(([k]) => k).join(',');
  throw new Error('failed checks: ' + bad);
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
has_indices_on_regexp_not_match=true
indices_shape_length_and_halfopen_slice=true
indices_groups_named_spans_and_null_proto=true
unmatched_optional_group_undefined=true
no_d_flag_no_indices_property=true
utf16_code_unit_offsets_with_emoji=true
matchall_dg_absolute_offsets_and_flags=true
lookaround_and_repetition_span_semantics=true
indices_mutable_and_exec_returns_fresh_arrays=true
json_stringify_array_drops_indices_props=true
```

![RegExp 的 d 标志与 .indices 捕获组区间实战避坑 终端实测输出截图](/images/node-regexp-d-hasindices-indices-groups-output.png)

basic 前四行 `has_indices_on_regexp_not_match=true`、`indices_shape_length_and_halfopen_slice=true`、`indices_groups_named_spans_and_null_proto=true` 与 `unmatched_optional_group_undefined=true` 建立了 indices 的基础模型。对正则 `/(?<year>\d{4})-(?<month>\d{2})/d` 执行后，re.hasIndices 为 true 而实例上无该自有属性，m.hasIndices 是 undefined 且 m 上没有 hasIndices 自有属性，m.indices 是数组且长度等于 m.length；flags 在 d 与 g 同时存在时为 dg。对字符串 date 等号后接 2026-12-27 再跟空格和 rest 的样本，整个正则只匹配年月部分 m[0] 等于 2026-12，m.index 为 5，m.indices.length 为 3 等于 m.length 为 3，indices[0] 精确为 [5,12]，展开 slice 后精确切回 2026-12；循环验证全部 3 个区间都满足 pair.length 为 2、slice(pair) 等于 m[i] 且区间宽度等于 m[i].length。命名组部分 Object.keys(m.indices.groups) 排序后拼接精确为 month,year，year 与数字组 1 区间完全一致，month 区间末值等于数字组 2 区间末值，m.groups 与 m.indices.groups 原型均为 null，indices 上确实有 groups 自有属性且 indices.length 仍等于 3。可选组测试在 a only 上匹配 (?<main>a)(?<opt>b)? 时第 3 项 m[2]、m.indices[2]、m.groups.opt、m.indices.groups.opt 全部严格等于 undefined，第 0 和第 1 组区间都是 [0,1]，groups 里 opt 键真实存在（hasOwnProperty 与 in 都为 true），用 p == null 守卫映射后得到干净的 [a, a, null]。

第 5 行 `no_d_flag_no_indices_property=true` 把「没开 d」时的状态讲得很死：普通 /abc/ 的 hasIndices 为 false，exec 结果 mNo 上没有 indices 自有属性（hasOwnProperty 为 false），读取值是 undefined，但 index 属性照常为 2。即便正则带 g 用 matchAll 迭代，只要不带 d 每个元素的 indices 同样是 undefined；而调用字符串的 match 方法配 dg（带 g）返回的是纯字符串数组，结果数组本身以及里面的字符串都没有 indices 属性（match 加 g 的结果本来就不是匹配数组列表而是字符串列表）。

第 6、7、8 行展示了坐标系与匹配边界中最容易算错的几个位置。`utf16_code_unit_offsets_with_emoji=true` 实测 emoji 加 abc 的字符串 .length 为 5、Array.from 长度只有 4，/abc/d 的 indices[0] 精确为 [2,5]，em.slice(2,5) 切回 abc，但用 Array.from(em) 按相同区间切分拼接得到的却是 bc；而 / 完整含 emoji 模式 /du 加 u 标志匹配整个串时区间仍是 [0,5] 而不是 [0,4]，再次确认 u 标志改变的是匹配语义而 indices 坐标依旧是 UTF-16 码元。`matchall_dg_absolute_offsets_and_flags=true` 对 ab_cd_ef 用 /[a-z]{2}/dg 做 matchAll 拿到 3 个结果，每个结果都有数组形式的 indices，各自的 indices[0] 序列化后按空格连接精确为 [0,2]、[3,5]、[6,8]，全部相对原始整串计算；而同样带 d 但不带 g 去调 matchAll 则如期抛出 TypeError。`lookaround_and_repetition_span_semantics=true` 验证非捕获环视与重复组：向前环视 item- 与向后环视 -ok 里的字符不占用匹配跨度，中间数字捕获组匹配 123 时全匹配 index 为 8，indices[0] 与 indices[1] 都是 [8,11]；重复组 (?<inner>x)+ 在 xxx 上匹配后 inner 文本是最后一次迭代的 x，indices.groups.inner 与 indices[2] 都是 [2,3]，slice 回切结果与 inner 文本相等。

最后两行 `indices_mutable_and_exec_returns_fresh_arrays=true` 与 `json_stringify_array_drops_indices_props=true` 分别检验内存可变性与序列化陷阱。indices 描述符的 writable、enumerable、configurable 三个标记全为 true：手动把 m.indices[0][0] 改成 999 后该位置确实变成 999，但 m[0] 字符串保持 2026-12 不变（字符串本身只读不受影响，不过手动改完后 slice 区间就不再与 m[0] 对应了）；再次执行同一个正则对象 re.exec 得到的 mOther 拥有全新的 indices 数组和内层二元组引用（均不等于前一次对象），起点仍是未受污染的 5，说明每次 exec 都新分配结果结构而不复用缓存数组。JSON 测试直接断言 JSON.stringify(m) 精确等于只含三个匹配文本的数组字面量，字符串里不含 indices、groups 或 index 键名，JSON.parse 回来的是普通数组且 parsed.indices 与 parsed.groups 均为 undefined；与此同时直接 JSON.stringify(m.indices) 也不含 groups 键（因为 indices 本身是数组），而展开成普通对象后 JSON.stringify 里就能找到 indices。

## 常见报错与排查对照

下表归纳使用 d 标志与 .indices 时在类型判断、坐标换算、空组守卫和数据传输环节最常见的错误现象。排错时先确认正则是否带 d、源串是否含增补字符以及区间对象有没有经过 JSON 数组序列化。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 访问 m.indices 得到 undefined 后取 [0] 报错 | 正则字面量或构造函数漏写 d 标志，结果数组上根本没有 indices 属性。 | 在正则末尾加 d 标志并用 re.hasIndices 自检；读取前确认 match 非 null。 |
| 对 m.indices 直接解构 [s, e] 抛 TypeError | 未参与匹配的可选组在 indices 对应位置是 undefined，不能直接解构二元组。 | 先用 pair == null 判空跳过或映射成 null，确认非空后再使用 slice 或解构。 |
| 用 Array.from 切分文本后按 indices 取子串错位 | indices 是 UTF-16 码元偏移而 Array.from 下标是码点序号，遇 emoji 偏移不一致。 | 统一用源字符串原生 slice 或 substring 配 indices；码点场景先换算下标体系。 |
| console.log 能看到 indices 但接口收到后消失 | JSON.stringify 对数组只序列化数字下标元素，忽略挂在数组上的非索引属性。 | 不要直接序列化 match 或 m.indices，显式组装普通对象 DTO 承载区间与命名区间。 |
| JSON 反序列化后守卫 pair !== undefined 仍报错 | JSON 会把数组中的 undefined 元素转成 null，null 不等于 undefined。 | 前端守卫统一写 pair == null（松散相等同时覆盖 null 和 undefined）或用 p 为假值分支处理。 |
| 带 g 正则配 d 调 String.prototype.match 找不到区间 | 字符串 match 方法在带 g 时返回纯字符串数组，不返回逐个带 indices 的匹配对象。 | 需要每个匹配的 indices 时改用 [...str.matchAll(re)] 并确保正则同时带 g 和 d。 |
| 以为未匹配可选组区间是 [0,0] 导致切片错位 | 未参与匹配组为 undefined，而 [0,0] 代表在位置 0 匹配了空字符串。 | 严格区分 pair === undefined（未参与）与 pair 首尾相等（空匹配）两种业务含义。 |
| 手动修改 m.indices 后区间与 m[0] 对不上 | indices 及其内层二元组是普通可变数组，而 m[i] 捕获文本不会随之更新。 | 只读使用区间；如需排序或调整位置请拷贝成独立普通对象数组再操作。 |

## 环视内捕获、空匹配区分与结构化克隆矩阵深测

进阶脚本聚焦生产使用中更高阶的边界组合：JSON 往返时 undefined 在数组与对象里的两种不同归宿、structuredClone 与 slice 和对象展开的拷贝差异、lookbehind 内捕获组区间落在主匹配之前、空匹配与未匹配的本质区别、多 emoji 混合串偏移，以及反向引用和 lastIndex 对区间的影响。

```javascript
const results = [];
const record = (key, fn) => {
  try {
    results.push([key, fn() === true]);
  } catch {
    results.push([key, false]);
  }
};

record('adv_json_null_fallbacks_and_undefined_loss', () => {
  const s = 'date=2026-12 rest';
  const m = /(?<year>\d{4})-(?<month>\d{2})(?:-(?<day>\d{2}))?/d.exec(s);
  const dto = {
    text: m[0],
    spans: m.indices.map((p) => (p ? [...p] : null)),
    named: Object.fromEntries(
      Object.entries(m.indices.groups).map(([k, p]) => [k, p ? [...p] : null]),
    ),
  };
  const back = JSON.parse(JSON.stringify(dto));
  const rawIdxJson = JSON.parse(JSON.stringify(m.indices));
  const rawGroupsJson = JSON.parse(JSON.stringify(m.indices.groups));
  return back.spans.length === m.length
    && s.slice(...back.spans[0]) === m[0]
    && s.slice(...back.named.year) === m.groups.year
    && back.spans[3] === null
    && back.named.day === null
    && ('day' in back.named)
    && rawIdxJson[3] === null
    && rawIdxJson[3] !== undefined
    && !('day' in rawGroupsJson);
});

record('adv_structuredclone_keeps_indices_slice_and_spread_differ', () => {
  const s = 'date=2026-12-27 rest';
  const re = /(?<year>\d{4})-(?<month>\d{2})/d;
  const m = re.exec(s);
  const sc = structuredClone(m);
  const scInitialOk = sc.indices[0][0] === 5 && sc.indices.groups !== undefined;
  sc.indices[0][0] = 888;
  const sl = m.slice();
  const sp = { ...m };
  const spBack = JSON.parse(JSON.stringify(sp));
  return Array.isArray(sc)
    && scInitialOk
    && sc.indices[0][0] === 888
    && sc.indices !== m.indices
    && m.indices[0][0] === 5
    && sc.indices.groups !== undefined
    && s.slice(...sc.indices.groups.year) === '2026'
    && sl.indices === undefined
    && Array.from(m).indices === undefined
    && Array.isArray(spBack.indices)
    && s.slice(...spBack.indices[1]) === '2026';
});

record('adv_lookbehind_capture_span_before_match_index', () => {
  const s = 'xx item-42';
  const m = /(?<=(it))em-(\d+)/d.exec(s);
  return m !== null
    && m.index === 5
    && m[0] === 'em-42'
    && JSON.stringify(m.indices) !== ''
    && JSON.stringify(m.indices[0]) === '[5,10]'
    && JSON.stringify(m.indices[1]) === '[3,5]'
    && JSON.stringify(m.indices[2]) === '[8,10]'
    && m.indices[1][1] === m.index
    && s.slice(...m.indices[1]) === m[1];
});

record('adv_empty_match_zero_zero_vs_unmatched_undefined', () => {
  const s = 'bbb';
  const emp = /(?<z>a*)/d.exec(s);
  const alt = /(?:(?<a>foo)|(?<b>bar))/d.exec('bar');
  return emp[0] === ''
    && JSON.stringify(emp.indices[0]) === '[0,0]'
    && JSON.stringify(emp.indices[1]) === '[0,0]'
    && JSON.stringify(emp.indices.groups.z) === '[0,0]'
    && emp.indices.groups.z !== undefined
    && emp.indices[0][0] === emp.indices[0][1]
    && alt.indices[1] === undefined
    && JSON.stringify(alt.indices[0]) === '[0,3]'
    && JSON.stringify(alt.indices[2]) === '[0,3]';
});

record('adv_two_emoji_utf16_spans_vs_codepoint_array', () => {
  const s = 'a😀中😀b';
  const spans = [...s.matchAll(/😀/dgu)].map((x) => x.indices[0]);
  const firstCpSlice = Array.from(s).slice(...spans[0]).join('');
  return s.length === 7
    && Array.from(s).length === 5
    && JSON.stringify(spans) === '[[1,3],[4,6]]'
    && s.slice(...spans[0]) === '😀'
    && s.slice(...spans[1]) === '😀'
    && firstCpSlice === '😀中';
});

record('adv_global_and_sticky_lastindex_span_reset', () => {
  const s = 'ab cd';
  const rg = /(\w+)/dg;
  const a1 = rg.exec(s);
  const l1 = rg.lastIndex;
  const a2 = rg.exec(s);
  const l2 = rg.lastIndex;
  const a3 = rg.exec(s);
  const l3 = rg.lastIndex;
  const a4 = rg.exec(s);

  const ry = /(\w+)/dy;
  const y1 = ry.exec(s);
  const yl1 = ry.lastIndex;
  const y2 = ry.exec(s);
  const yl2 = ry.lastIndex;
  const failPlain = /xyz/d.exec('abc');

  return JSON.stringify(a1.indices[0]) === '[0,2]' && l1 === 2
    && JSON.stringify(a2.indices[0]) === '[3,5]' && l2 === 5
    && a3 === null && l3 === 0
    && JSON.stringify(a4.indices[0]) === '[0,2]'
    && JSON.stringify(y1.indices[0]) === '[0,2]' && yl1 === 2
    && y2 === null && yl2 === 0
    && failPlain === null;
});

record('adv_backreference_span_only_in_group_one', () => {
  const re = /(?<tag>[a-z]+)=\k<tag>/dg;
  const bm = [...'abc=abc def=def'.matchAll(re)];
  return bm.length === 2
    && bm[0].indices.length === 2
    && JSON.stringify(bm[0].indices[0]) === '[0,7]'
    && JSON.stringify(bm[0].indices[1]) === '[0,3]'
    && JSON.stringify(bm[0].indices.groups.tag) === '[0,3]'
    && JSON.stringify(bm[1].indices[0]) === '[8,15]'
    && JSON.stringify(bm[1].indices[1]) === '[8,11]'
    && 'abc=abc def=def'.slice(...bm[1].indices[0]) === 'def=def';
});

record('adv_spans_convert_to_interval_dtos_immutable_copy', () => {
  const src = 'foo_bar_baz';
  const ms = [...src.matchAll(/[a-z]+/dg)];
  const intervals = ms.map((x) => ({ text: x[0], start: x.indices[0][0], end: x.indices[0][1] }));
  const sortedDesc = [...intervals].sort((a, b) => b.start - a.start);
  return !Object.isFrozen(ms[0].indices)
    && intervals.length === 3
    && JSON.stringify(intervals.map((i) => [i.start, i.end])) === '[[0,3],[4,7],[8,11]]'
    && intervals.every((i) => src.slice(i.start, i.end) === i.text)
    && sortedDesc[0].text === 'baz'
    && intervals[0].text === 'foo'
    && ms[0].indices[0][0] === 0;
});

record('adv_hasindices_getter_only_and_flag_validation', () => {
  const re = /abc/;
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(re), 'hasIndices');
  let setThrew = false;
  try {
    re.hasIndices = true;
  } catch (e) {
    setThrew = e instanceof TypeError;
  }
  let dupThrew = false;
  try {
    new RegExp('a', 'dd');
  } catch (e) {
    dupThrew = e instanceof SyntaxError;
  }
  return typeof desc.get === 'function'
    && desc.set === undefined
    && setThrew
    && re.hasIndices === false
    && dupThrew
    && new RegExp('a', 'd').hasIndices === true;
});

record('adv_d_flag_leaves_matching_semantics_unchanged', () => {
  const s = 'alpha beta gamma delta epsilon';
  const reD = /(?<word>[a-z]+)/dg;
  const rePlain = /(?<word>[a-z]+)/g;
  const mD = [...s.matchAll(reD)];
  const mP = [...s.matchAll(rePlain)];
  if (mD.length !== 5 || mP.length !== 5) return false;
  for (let i = 0; i < mD.length; i++) {
    if (mD[i][0] !== mP[i][0] || mD[i].index !== mP[i].index) return false;
    if (mD[i].groups.word !== mP[i].groups.word) return false;
    if (s.slice(...mD[i].indices[0]) !== mD[i][0]) return false;
    if (s.slice(...mD[i].indices.groups.word) !== mD[i].groups.word) return false;
    if (i > 0 && mD[i - 1].indices[0][1] + 1 !== mD[i].indices[0][0]) return false;
  }
  const joined = mD.map((x) => x[0]).join(' ');
  return joined === s;
});

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  const bad = results.filter(([, v]) => !v).map(([k]) => k).join(',');
  throw new Error('failed checks: ' + bad);
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_json_null_fallbacks_and_undefined_loss=true
adv_structuredclone_keeps_indices_slice_and_spread_differ=true
adv_lookbehind_capture_span_before_match_index=true
adv_empty_match_zero_zero_vs_unmatched_undefined=true
adv_two_emoji_utf16_spans_vs_codepoint_array=true
adv_global_and_sticky_lastindex_span_reset=true
adv_backreference_span_only_in_group_one=true
adv_spans_convert_to_interval_dtos_immutable_copy=true
adv_hasindices_getter_only_and_flag_validation=true
adv_d_flag_leaves_matching_semantics_unchanged=true
```

adv 前两行 `adv_json_null_fallbacks_and_undefined_loss=true` 与 `adv_structuredclone_keeps_indices_slice_and_spread_differ=true` 把「拷贝与序列化矩阵」完整跑了一遍。第一行用可选日期组构造含未匹配第 4 项的正则在 date 串上执行：显式 DTO 把 spans 中未匹配项写成 null、named 通过 Object.entries 加 Object.fromEntries 把各组未匹配项也写成 null，经 JSON.stringify 与 JSON.parse 往返后 spans 长度仍等于 m.length，第 0 区间 slice 回文本等于 m[0]，year 命名区间 slice 回 2026，spans 第 4 项是 null、named.day 是 null 且 in 检查键 day 仍存在。但如果不做转换直接序列化原生结构，JSON.stringify(m.indices) 解析回来的数组第 4 项变成了 null 且严格不等于 undefined，而 JSON.stringify(m.indices.groups) 解析回来的对象里 day 键直接消失（in 检查为 false）——这解释了为什么很多代码在 JSON 往返前用 undefined 判断写得好好的、过一遍接口就崩。第 2 行验证内存拷贝四兄弟：structuredClone(m) 得到的是深拷贝数组且同时保留 indices 和 indices.groups，我们先把副本首区间起点确认是 5、再改成 888，原对象 m.indices[0][0] 依然是 5，且两个 indices 引用不同、用副本 groups.year 区间在原串 slice 仍切回 2026；相比之下 m.slice() 和 Array.from(m) 返回的新数组上 indices 都是 undefined（元素拷贝不会带非索引属性）；而对象展开 {...m} 产生的普通对象经 JSON 序列化往返后 indices 是数组且区间能切回 year 文本。

第 3、4 两行把「区间位置」和「区间是否存在」两个维度彻底讲清。第 3 行 `adv_lookbehind_capture_span_before_match_index=true` 的正则是把捕获组 it 放进 lookbehind 里、后面再匹配 em- 和数字：对字符串 xx item-42，整个匹配 m[0] 是 em-42、m.index 是 5，全匹配区间 indices[0] 为 [5,10]，第二组数字 42 区间是 [8,10]，但 lookbehind 里的第 1 捕获组区间精确为 [3,5]，其终点恰好等于 m.index。这说明在含捕获型环视的正则里，捕获组区间不保证落在 group 0 区间内部，甚至可以从主匹配起点之前开始；然而核心恒等式依然成立——源串 slice(3,5) 切出来的就是 m[1] 文本 it。第 4 行 `adv_empty_match_zero_zero_vs_unmatched_undefined=true` 对照了空匹配与未参与：模式 (?<z>a*) 在 bbb 开头匹配零个字符得到 m[0] 为空字符串，此时 indices[0]、indices[1] 与 groups.z 全部精确是 [0,0] 而不是 undefined，且首尾坐标相等代表宽度为 0 的真实命中；而分支交替模式里未被选中的分支组（如匹配 bar 时的 a 组）在 indices 里严格是 undefined。消费区间时区分这两类情况，才能正确决定是画一个零宽插入光标还是完全不画标记。

第 5、6、7 行检验多增补字符坐标与正则状态机对区间的影响。第 5 行 `adv_two_emoji_utf16_spans_vs_codepoint_array=true` 用 a 加两个 emoji 中间夹一个中文加 b 的混合串，字符串 .length 是 7（两个 emoji 各 2 码元）而码点数是 5，用 /emoji/dgu 全局匹配出的两个区间序列化后精确为 [[1,3],[4,6]]，两段 slice 切回的都是完整 emoji；但若把首区间 [1,3] 直接交给 Array.from(s) 码点数组切片再拼起来，得到的却是 emoji 紧跟中文的「emoji 中」，错位一目了然。第 6 行 `adv_global_and_sticky_lastindex_span_reset=true` 跟踪带 g 与带 y（sticky）正则的 lastIndex 联动：`/(\w+)/dg` 在 ab cd 上连续 exec，第一次 indices[0] 为 [0,2] 且 lastIndex 变 2，第二次跳过空格匹配 indices[0] 为 [3,5] 且 lastIndex 变 5，第三次失败返回 null 并把 lastIndex 重置回 0，第四次重新执行又得到 [0,2]；sticky 的 `/(\w+)/dy` 第一次给 [0,2] 与 lastIndex 2，第二次因为 lastIndex 2 处是空格不能跳字匹配而返回 null 并把 lastIndex 重置回 0。d 标志完全不改 lastIndex 推进或失败重置规则，失败的 exec 返回 null，所以任何循环里都必须先判 m 非 null 再碰 m.indices。第 7 行 `adv_backreference_span_only_in_group_one=true` 用反向引用正则 /(?<tag>[a-z]+)= 加反向引用 加 dg 匹配 abc=abc 与 def=def：每个 match 的 indices.length 只有 2（全匹配加 1 个捕获组，反向引用再匹配到的文本不会新增索引条目），第一处区间组合为 [0,7] 和 [0,3]，第二处精确为 [8,15] 和 [8,11]，捕获组 span 只覆盖第一次出现的 abc，第二次重复文本包含在 group 0 的大区间里。

最后三行验证工程化转换、标志只读契约与语义无副作用。第 8 行 `adv_spans_convert_to_interval_dtos_immutable_copy=true` 从 foo_bar_baz 的全局匹配里抽出 start、end、text 普通对象数组，区间序列化为 [[0,3],[4,7],[8,11]]，原 indices 对象未被冻结（isFrozen 为 false）但区间切回文本与 text 完全一致；按 start 降序排序后产生的新数组首元素是 baz 而原 intervals 首元素仍是 foo、原 ms[0].indices[0][0] 仍为 0，说明把 span 映射成业务 DTO 后做排序过滤不会污染原始 match 对象。第 9 行 `adv_hasindices_getter_only_and_flag_validation=true` 确认 RegExp.prototype 上 hasIndices 描述符的 get 是函数而 set 是 undefined，在严格模式 ESM 中给未开 d 的正则实例强行赋 hasIndices 等于 true 会抛 TypeError 且属性仍保持 false，构造重复标志 d、d 的 new RegExp 会抛 SyntaxError，而通过构造函数正常传 d 的新实例 hasIndices 则为 true。第 10 行 `adv_d_flag_leaves_matching_semantics_unchanged=true` 用五条单词组成的句子对比 /(?<word>[a-z]+)/dg 与同结构不带 d 的 /g 正则：5 次 matchAll 的 m[0]、m.index 和 m.groups.word 逐项完全相等，每个匹配和命名组都能用自身 indices slice 精确切回，且相邻词的区间终点加 1 正好等于下一区间起点（中间恰好隔一个空格），拼回单词序列与原句完全一致——证明 d 标志纯粹是在匹配结果上附加一份只读的坐标快照信息（数组本身可变但引擎语义不变），不改变正则匹配、捕获优先级、回溯结果或游标推进。

## 注意事项与适用边界

- 只有显式带 d 标志的 exec、match（不带 g）与 matchAll（需同时带 g）结果才带 .indices；字符串 match 加 g 返回的是字符串数组没有区间。
- 区间坐标是 UTF-16 码元下标而非字节或码点序号，与 slice、substring 天然兼容，但不要直接拿去索引 Array.from 切出的码点数组或 Buffer 字节。
- 未参与匹配组的索引是 undefined，空匹配组的索引是首尾相等的二元组；经 JSON 数组序列化后 undefined 会变 null，判空建议统一用松散等于 null。
- structuredClone 能深拷贝保留 indices 与 groups，适合进程内复制；跨网络 JSON 传输必须显式构造普通对象 DTO 并拷贝区间，不能直接序列化 match 或 m.indices。

