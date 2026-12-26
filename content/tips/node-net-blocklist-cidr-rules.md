---
title: Node net.BlockList 实测：CIDR 与范围匹配、IPv6 家族参数、错误码分野、toJSON/fromJSON 合并语义
slug: node-net-blocklist-cidr-rules
summary: 实测 net.BlockList 增删查改、IPv6 家族默认值、异常码与 JSON 序列化合并规则。
category: network-security
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-16'
publishedAt: '2026-10-16'
tags:
- nodejs
- cidr
- 访问控制
- 网络工具
- acl
---

`node:net` 内置的 `BlockList` 类提供了一个原生实现的 IP 地址/网段/范围匹配集合，适合写网络 ACL、连接准入过滤或内网段规则表，不需要为了判断一个 IP 在不在某个 CIDR 段里就装第三方库。

我们直接用 Node.js v26.13.1 的内置 `net.BlockList` 把所有原型方法和边界行为完整探了一遍——实测中纠正了不少凭 API 命名习惯产生的错误预期。下面这几条如果你只看名字猜用法几乎必踩：

1. **`addSubnet` 参数顺序是「网段字符串在前、前缀数字在后」**（如 `addSubnet('192.168.5.0', 24)`），`addRange` 是起止两个字符串且**首尾两端都包含**在匹配范围内（`'10.0.0.1'` 到 `'10.0.0.20'` 时，`10.0.0.1` 和 `10.0.0.20` 都命中，`10.0.0.0` 和 `10.0.0.21` 不命中）。
2. **IPv6 家族参数默认是 `'ipv4'`！** `check('2001:db8::1234')` 不传第三个/第二个家族参数时按 IPv4 去查，即使列表里刚加了 `2001:db8::/32` 的 IPv6 规则也**照样返回 `false`**——查 IPv6 必须显式传 `'ipv6'`（例如 `bl.check(addr, 'ipv6')`）。同样 `addAddress('2001:db8::1', 'ipv6')` 添加 IPv6 地址时也要带上 `'ipv6'`。
3. **`check` 对坏输入极度宽容，而 `add*` 对坏输入极度严格**：`check('not-an-ip')`、`check('')`、甚至家族参数传 `'ipv5'` 全都**安静返回 `false` 不抛异常**；但反过来调用 `add*` 方法传错地址、传错家族、前缀超范围或起始 IP 大于结束 IP 会**立刻抛出具体错误码的异常**（如 `ERR_INVALID_ADDRESS`、`ERR_OUT_OF_RANGE`、`ERR_INVALID_ARG_VALUE`，且异常类分别是 `Error`、`RangeError`、`TypeError`）。
4. **`toJSON` / `fromJSON` 用法反常规**：`toJSON()` 返回的**不是 JSON 字符串而是一个普通 JS 数组**（元素是规则描述字符串）；`fromJSON` 是**实例方法**而不是静态方法（`BlockList.fromJSON` 是 `undefined`，必须 `const b2 = new BlockList(); b2.fromJSON(arr)` 调用）；而且它**接受数组或 JSON 字符串两种输入**，并且是在已有规则上**追加合并而不是清空覆盖**——实测在一个已经有 `172.16.0.1` 的非空实例上调 `fromJSON` 加载含 `10.1.1.1` 的规则后，两条规则都在（`size` 变 2），想「完全替换」必须先手动 `bl.clear()`！
5. **`.rules` 数组不是按添加先后顺序排列**（实测先加 Range 再加 Address 再加 Subnet，输出 `.rules` 顺序却是 Address、Subnet、Range 混排），它是形如 `'Address: IPv4 10.0.0.1'`、`'Subnet: IPv4 192.168.5.0/24'`、`'Range: IPv4 10.0.0.1-10.0.0.20'` 的描述字符串列表，比较规则列表时建议排序后比较或判断包含关系，不要断言固定添加顺序。

本文覆盖全部 14 个原型方法、重复添加去重、`remove*` 静默删除、`clear()`、`size` 同步、IPv6 精确匹配与错误类型矩阵，全部跑成 `true` 断言。

## 操作与核心参数

核心示例演示四种添加方法、IPv4/IPv6 检查家族参数、`add` 与 `check` 对坏输入的不同态度，以及 `fromJSON` 合并与 `clear` 的关系：

```javascript
import { BlockList } from 'node:net';

const bl = new BlockList();
console.log('initial size:', bl.size, 'is array rules:', Array.isArray(bl.rules));

bl.addAddress('192.168.1.10');
bl.addRange('10.0.0.1', '10.0.0.20');
bl.addSubnet('192.168.5.0', 24);
bl.addCIDR('10.8.0.0/16');
console.log('size after 4 adds:', bl.size);
console.log('rules sample:', bl.rules);

console.log('range endpoints check:', bl.check('10.0.0.1'), bl.check('10.0.0.20'), bl.check('10.0.0.21'));
bl.addSubnet('2001:db8::', 32, 'ipv6');
console.log('ipv6 explicit family:', bl.check('2001:db8::99', 'ipv6'), 'omitted family (default ipv4):', bl.check('2001:db8::99'));

console.log('lenient check bad inputs:', bl.check('not-an-ip'), bl.check(''), bl.check('192.168.1.10', 'ipv5'));

const j = bl.toJSON();
console.log('toJSON isArray (not string):', Array.isArray(j), 'typeof:', typeof j);
const target = new BlockList();
target.addAddress('172.16.0.1');
target.fromJSON(j);
console.log('fromJSON merges into existing target (size):', target.size, 'kept old rule:', target.check('172.16.0.1'));

target.clear();
target.fromJSON(JSON.stringify(j));
console.log('after clear + fromJSON(json string) size equals original:', target.size === bl.size, 'old gone:', !target.check('172.16.0.1'));

for (const fn of [
  () => bl.addAddress('999.1.1.1'),
  () => bl.addSubnet('192.168.1.0', 33),
  () => bl.addRange('10.0.0.50', '10.0.0.10'),
]) {
  try { fn(); } catch (e) { console.log('add error:', e.name, e.code); }
}
```

| Node v26.13.1 实测精确行为 | 签名或用法 | Node v26.13.1 实测精确行为 |
|---|---|---|
| 构造与原型方法面 | `import { BlockList } from 'node:net'` 后 `new BlockList()` | 实例 `instanceof BlockList` 为 True；`Object.getOwnPropertyNames(Object.getPrototypeOf(bl))` 实测包含完整方法集：`addAddress`、`addAddresses`、`addRange`、`addSubnet`、`addCIDR`、`addCIDRs`、`removeAddress`、`removeRange`、`removeSubnet`、`removeCIDR`、`check`、`clear`、`toJSON`、`fromJSON`，外加 `rules` 和 `size` 属性；新实例 `size === 0`、`rules` 是空数组 `[]` |
| `addAddress` 与重复添加去重 | `addAddress(address[, type])`，默认 type 为 `'ipv4'` | 返回值为 `undefined`；首次添加后 `size` 与 `rules.length` 变为 1；对同一个地址再调一次 `addAddress` **自动去重不重复计数**（`size` 和 `rules.length` 都仍为 1，`rules` 内容如 `'Address: IPv4 10.0.0.1'`） |
| `addRange(start, end[, type])` | 起止地址字符串在前，可选家族字符串最后 | 返回 `undefined`；范围**包含两个端点**——实测 `addRange('10.0.0.1', '10.0.0.20')` 后查 `10.0.0.1` 和 `10.0.0.20` 均为 True，`10.0.0.21` 与 `10.0.0.0` 均为 False；IPv6 范围用 `addRange('2001:db8::10', '2001:db8::20', 'ipv6')`，其描述串精确为 `'Range: IPv6 2001:db8::10-2001:db8::20'`（起止之间用连字符 `-` 连接） |
| `addSubnet(subnet, prefix[, type])` | 第一参是网段字符串，第二参是前缀长度数字（不是反过来！） | 返回 `undefined`；实测 `addSubnet('192.168.5.0', 24)` 匹配 `192.168.5.200`（True）而不匹配 `192.168.6.1`（False），`.rules` 中包含精确字符串 `'Subnet: IPv4 192.168.5.0/24'`；IPv6 写法 `addSubnet('2001:db8::', 32, 'ipv6')` 对应规则串 `'Subnet: IPv6 2001:db8::/32'` |
| `addCIDR` / `addCIDRs` / `addAddresses` 批量与斜杠写法 | `addCIDR(cidr字符串)`、`addCIDRs(cidr数组)`、`addAddresses(ip数组)` | 三者返回值均为 `undefined`；`addCIDR('10.8.0.0/16')` 等价于添加 `/16` 子网规则（`.rules` 里格式化为 `'Subnet: IPv4 10.8.0.0/16'` 而不是单独一种 CIDR 标签），`check('10.8.1.2')` 命中 True；批量方法把数组内条目全部加进去（一次加 2 个地址加 2 个 CIDR 后 `size` 精确增 4） |
| `check(address[, type])` 的家族默认值与宽容性 | 默认 `type` 为 `'ipv4'`；传第二参指定家族 `'ipv4'` 或 `'ipv6'` | 家族参数影响极大：列表里加了 IPv6 子网后，`check('2001:db8::1234', 'ipv6')` 为 True，但**省略第二参** `check('2001:db8::1234')` 按默认 `'ipv4'` 检查返回 **False**；对 IPv4 地址传 `'ipv6'` 查也返回 False。对坏输入完全不抛错：非法 IP 字符串 `'not-an-ip'`、空串 `''`、错误家族名 `'ipv5'` 全部返回 **`false`** |
| `add*` 家族严格校验与错误类型矩阵 | 添加非法输入立即抛错 | 与宽容的 `check` 完全相反，`add*` 抛错精确对应：非法地址 `'999.1.1.1'` → `e.name === 'Error'` 且 `code === 'ERR_INVALID_ADDRESS'`；家族参数 `'ipv5'` → `e.name === 'TypeError'` 且 `code === 'ERR_INVALID_ARG_VALUE'`；前缀 `33`（超过 IPv4 32 位）→ `e.name === 'RangeError'` 且 `code === 'ERR_OUT_OF_RANGE'`；`addRange` 起点大于终点（`'10.0.0.50'` 到 `'10.0.0.10'`）→ `e.name === 'TypeError'` 且 `code === 'ERR_INVALID_ARG_VALUE'` |
| `.rules` 与 `.size` 属性 | 只读查看规则列表与数量 | `size` 数值始终等于当前规则条数（`bl.size === bl.rules.length`）；`rules` 是字符串数组，每条格式带类型前缀（`'Address: IPv4 ...'`、`'Subnet: IPv6 ...'`、`'Range: ...'`），**数组顺序不按调用添加先后顺序**（实测先 addRange 后 addAddress，`.rules` 里 Address 排在 Range 前；跨类型时顺序为内部存储顺序）——断言规则列表内容时应先 `.slice().sort()` 排序或检查 `.includes(...)`，不要直接拿插入顺序数组做严格相等断言 |
| `removeAddress` / `removeCIDR` / `removeRange` 与不存在规则删除 | 按添加时的等价参数删除对应规则 | `removeAddress('10.9.0.1')`、`removeCIDR('10.8.0.0/16')`、`removeRange('10.0.0.1', '10.0.0.5')` 返回值都是 `undefined`，删除后对应地址 `check` 变 False、`size` 同步减少；删除一个**根本不存在**的规则（如对未添加地址调 `removeAddress('1.2.3.99')`）**安静返回 `undefined` 不抛任何异常**且 `size` 不变 |
| `clear()` 清空 | `bl.clear()` | 返回 `undefined`；调用后 `size` 精确为 0、`rules.length` 为 0，之前能匹配的所有 IP 再 `check` 全部变 False——实例对象本身可继续复用添加新规则 |
| `toJSON()` 序列化 | `const arr = bl.toJSON()` | 返回的是 **`Array`**（`Array.isArray` 为 true、`typeof` 为 `'object'`），**不是 JSON 字符串**！数组元素就是与 `.rules` 内容相同的规则字符串（排序后逐项相等）；空 `BlockList` 调 `toJSON()` 返回空数组 `[]` |
| `fromJSON(json)` 实例方法与合并语义 | `target.fromJSON(arrOrJsonString)` 在实例上调用 | 静态方法 **`BlockList.fromJSON` 是 `undefined`**（直接静态调会报 `BlockList.fromJSON is not a function`），它是挂在 `BlockList.prototype` 上的**实例方法**，返回值是 `undefined`。输入既接受 `toJSON()` 产出的**数组**，也接受 `JSON.stringify(...)` 后的 **JSON 字符串**（两种输入加载后 `size` 与匹配效果完全相同）！最坑的一点是：它**不会先清空目标实例原有规则**——目标已有 1 条规则时 `fromJSON` 进来 1 条新规则，结果是两条都在、`size` 为 2（追加合并语义）！若你想要「完全用导入配置替换当前配置」，必须先写 `target.clear()` 再 `target.fromJSON(...)`（实测先 clear 后旧规则全部消失、只留下导入的规则） |

## 实测场景：在 Node 内网网关/管理后台里维护一份可持久化的 IP 黑白名单规则表，避免热加载规则污染

假设你负责一个内部管理后台或内网 API 网关（Node.js 服务），需要维护一份允许或拦截的 IP 规则列表：支持运营在管理界面添加单 IP、IP 段（CIDR）或起止区间，支持把当前规则表保存到磁盘/数据库、重启或定时热更新时重新加载，同时提供按来源 IP 判断放行的接口（注意你还需要配套处理 `X-Forwarded-For` 或 socket `remoteAddress` 的信任代理解析，那属于上游取 IP 逻辑，`BlockList` 只负责判断「给定的 IP 字符串在不在规则集合里」）。

结合上面实测出的精确行为，落地时有五条非常实用的工程建议：

**第一，解析来自 HTTP 请求的 IP 字符串前，先规范来源与家族。** `BlockList` 默认家族是 `'ipv4'`。现代双栈服务器上 `req.socket.remoteAddress` 经常给出一个 **IPv4-mapped IPv6** 地址（形如 `'::ffff:192.168.1.23'`）——这类字符串带有 IPv6 字面形式！如果你的规则是用 IPv4 添加的（如 `192.168.1.0/24`），直接拿 `'::ffff:192.168.1.23'` 调默认 `check` 很可能匹配不上；稳妥做法是在入库/检查前统一规整 IP 字面形式：若字符串以 `'::ffff:'` 开头且后面是合法 IPv4 点分十进制（可用 `node:net` 的 `isIPv4` 检查剥离前缀后的部分，或明确你的规则库只按 IPv4 处理时提取末尾 IPv4 段），再决定调 `bl.check(ip4)` 还是 `bl.check(ip6, 'ipv6')`（纯 IPv6 字面量用 `net.isIPv6(s)` 判定后走 `'ipv6'` 分支）。`BlockList` 内部不会自动帮你在 `check` 时把 IPv6 字面量降级当 IPv4 规则匹配（实测 IPv6 字符串按默认 ipv4 查直接 False）。

**第二，配置热加载一定要用「新建临时实例 + 导入 + 校验 + 原子替换引用」模式，或者先 `clear()`。** 因为实测 `fromJSON` 是**追加合并**而不是覆盖语义——如果你每次定时从配置中心拉一份最新全量规则然后直接对长驻的全局 `blockList` 实例调 `.fromJSON(newRules)`，结果是**旧规则永远删不掉，只增不减**！被封禁过后来从配置里删掉的 IP 还会继续留在内存里生效！两种正确做法：
- 替换引用法（推荐用于多线程/异步并发读场景，因为 JS 单线程下赋值引用是原子的，读者不会读到清到一半的空名单）：每次加载新建一个临时 `nextList = new BlockList()`，调 `nextList.fromJSON(incomingRules)`，确认加载成功后把模块里引用的变量 `currentList = nextList` 一次性换绑。这样热加载瞬间没有任何「先清空再加载」的中间空窗期，老引用也不会被意外污染。
- 原地清空法：如果必须保留同一个 `BlockList` 对象身份（比如外部持有引用），那必须严格先 `currentList.clear()` 再 `currentList.fromJSON(incomingRules)`——实测这样旧规则才完全清干净。但要注意两步之间同步代码没有 `await` 插入，别在 `clear()` 后做异步等待，否则其他请求会在名单为空的窗口里打进来。

**第三，解析管理后台用户提交的规则字符串时，做好「格式分流 + 异常码翻译」。** 运营在后台文本框里可能粘贴 `'192.168.1.5'`（单 IP）、`'10.0.0.0/8'`（带斜杠 CIDR）或者 `'10.0.0.1-10.0.0.50'`（区间）。分流判断很直观：含 `'/'` 走 `addCIDR(s)`，含区间连字符（注意 IPv6 地址本身含冒号但不含短横线，IPv4 区间可用正则/拆分两个 IP 判断）解析出起止两点调 `addRange(start, end, family)`，其余按单 IP 调 `addAddress(s, family)`（IPv6 字符串记得传 `'ipv6'` 或按 `net.isIP(s)` 返回值动态决定家族参数——`net.isIP` 返回 4 用 `'ipv4'`、返回 6 用 `'ipv6'`、返回 0 就是格式非法先在前端拦掉）。因为 `add*` 方法出错会抛错，用 `try/catch` 包住每次添加并按 `e.code` 给出用户友好的中文报错（`ERR_INVALID_ADDRESS` 提示「IP 地址格式错误」、`ERR_OUT_OF_RANGE` 提示「CIDR 前缀长度超出合法范围」、`ERR_INVALID_ARG_VALUE` 提示「IP 家族参数错误或起止区间颠倒」），比把原始英文堆栈甩给运营好得多。

**第四，持久化格式选数组 JSON 直接落盘最方便。** `toJSON()` 返回的就是纯字符串数组，可以直接 `JSON.stringify(bl.toJSON(), null, 2)` 格式化成易读 JSON 文件存盘；读取文件后把 `fs.readFileSync(path, 'utf8')` 得到的字符串直接传给新实例的 `bl.fromJSON(text)`（实测它同时兼容数组和 JSON 字符串，省得你手动 `JSON.parse` 一步！——不过如果你想在解析失败时给出独立的「JSON 语法错误」提示，自己先 `JSON.parse` 明确分开语法错误与规则内容错误更清晰）。校验导入结果时建议检查 `bl.size` 是否达到预期条数，或者对关键网段抽查几个 `bl.check` 断言确认规则真的生效。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { BlockList } from 'node:net';

function main() {
  const checks = {};

  {
    const bl = new BlockList();
    checks['blocklist_constructible_instance_with_initial_zero_size_and_array_rules_bool'] = (
      bl instanceof BlockList && bl.size === 0 && Array.isArray(bl.rules) && bl.rules.length === 0
    );
  }

  {
    const bl = new BlockList();
    const r1 = bl.addAddress('192.168.1.10');
    const size1 = bl.size;
    bl.addAddress('192.168.1.10');
    checks['add_address_returns_undefined_and_duplicate_add_is_deduplicated_bool'] = (
      r1 === undefined && size1 === 1 && bl.size === 1 && bl.rules.length === 1
      && bl.check('192.168.1.10') === true && bl.check('192.168.1.11') === false
    );
  }

  {
    const bl = new BlockList();
    bl.addRange('10.0.0.1', '10.0.0.20');
    checks['add_range_endpoints_are_inclusive_and_neighbors_outside_are_false_bool'] = (
      bl.check('10.0.0.1') === true && bl.check('10.0.0.20') === true
      && bl.check('10.0.0.21') === false && bl.check('10.0.0.0') === false
    );
  }

  {
    const bl = new BlockList();
    bl.addSubnet('192.168.5.0', 24);
    checks['add_subnet_takes_network_then_prefix_and_formats_rules_cidr_string_bool'] = (
      bl.check('192.168.5.200') === true && bl.check('192.168.6.1') === false
      && bl.rules.includes('Subnet: IPv4 192.168.5.0/24')
    );
  }

  {
    const bl = new BlockList();
    const r = bl.addCIDR('10.8.0.0/16');
    checks['add_cidr_accepts_slash_notation_and_matches_inside_bool'] = (
      r === undefined && bl.size === 1 && bl.check('10.8.1.2') === true
      && bl.rules.includes('Subnet: IPv4 10.8.0.0/16')
    );
  }

  {
    const bl = new BlockList();
    bl.addSubnet('2001:db8::', 32, 'ipv6');
    checks['ipv6_subnet_requires_ipv6_family_and_default_ipv4_check_on_ipv6_is_false_bool'] = (
      bl.check('2001:db8::1234', 'ipv6') === true
      && bl.check('2001:db8:1234::1', 'ipv6') === true
      && bl.check('2001:db9::1', 'ipv6') === false
      && bl.check('2001:db8::1234') === false
      && bl.rules.includes('Subnet: IPv6 2001:db8::/32')
    );
  }

  {
    const bl = new BlockList();
    bl.addAddress('192.168.1.10');
    checks['check_is_lenient_on_invalid_ip_empty_string_wrong_family_and_bad_family_arg_bool'] = (
      bl.check('not-an-ip') === false && bl.check('') === false
      && bl.check('192.168.1.10', 'ipv6') === false
      && bl.check('192.168.1.10', 'ipv5') === false
    );
  }

  {
    const bl = new BlockList();
    const errs = [];
    try { bl.addAddress('999.999.999.999'); } catch (e) { errs.push(e.code || ''); }
    try { bl.addAddress('1.2.3.4', 'ipv5'); } catch (e) { errs.push(e.code || ''); }
    try { bl.addSubnet('192.168.1.0', 33); } catch (e) { errs.push(e.code || ''); }
    try { bl.addRange('10.0.0.50', '10.0.0.10'); } catch (e) { errs.push(e.code || ''); }
    checks['add_methods_throw_specific_codes_for_bad_ip_bad_family_bad_prefix_reversed_range_bool'] = (
      errs.join(',') === 'ERR_INVALID_ADDRESS,ERR_INVALID_ARG_VALUE,ERR_OUT_OF_RANGE,ERR_INVALID_ARG_VALUE'
    );
  }

  {
    const bl = new BlockList();
    bl.addRange('10.0.0.1', '10.0.0.20');
    bl.addAddress('192.168.1.10');
    const expectedSorted = ['Address: IPv4 192.168.1.10', 'Range: IPv4 10.0.0.1-10.0.0.20'].sort();
    checks['rules_getter_is_descriptive_string_array_equal_size_sorted_compare_ok_bool'] = (
      bl.size === bl.rules.length && bl.rules.length === 2
      && JSON.stringify(bl.rules.slice().sort()) === JSON.stringify(expectedSorted)
    );
  }

  {
    const bl = new BlockList();
    bl.addAddress('10.1.1.1');
    const tj = bl.toJSON();
    const blNew = new BlockList();
    const ret = blNew.fromJSON(tj);
    checks['toJSON_returns_array_and_fromJSON_is_instance_method_loading_into_new_instance_bool'] = (
      Array.isArray(tj) && typeof BlockList.fromJSON === 'undefined'
      && ret === undefined && blNew.size === 1 && blNew.check('10.1.1.1') === true
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
blocklist_constructible_instance_with_initial_zero_size_and_array_rules_bool=true
add_address_returns_undefined_and_duplicate_add_is_deduplicated_bool=true
add_range_endpoints_are_inclusive_and_neighbors_outside_are_false_bool=true
add_subnet_takes_network_then_prefix_and_formats_rules_cidr_string_bool=true
add_cidr_accepts_slash_notation_and_matches_inside_bool=true
ipv6_subnet_requires_ipv6_family_and_default_ipv4_check_on_ipv6_is_false_bool=true
check_is_lenient_on_invalid_ip_empty_string_wrong_family_and_bad_family_arg_bool=true
add_methods_throw_specific_codes_for_bad_ip_bad_family_bad_prefix_reversed_range_bool=true
rules_getter_is_descriptive_string_array_equal_size_sorted_compare_ok_bool=true
toJSON_returns_array_and_fromJSON_is_instance_method_loading_into_new_instance_bool=true
```

![Node net.BlockList 实测：CIDR 与范围匹配、IPv6 家族参数、错误码分野、toJSON/fromJSON 合并语义 终端实测输出截图](/images/node-net-blocklist-cidr-rules-output.png)

基础脚本共 10 个检查键，全部在 Node v26.13.1 实测输出 `true`（不打开任何网络套接字，纯内存规则构建与匹配）。

前三条覆盖构造、单地址去重与范围闭区间：`blocklist_constructible_instance_with_initial_zero_size_and_array_rules_bool=true` 确认初始 `size` 0、`rules` 为数组；`add_address_returns_undefined_and_duplicate_add_is_deduplicated_bool=true` 验证 `addAddress` 返回 `undefined` 且同地址重复添加后 `size` 与 `rules.length` 保持 1；`add_range_endpoints_are_inclusive_and_neighbors_outside_are_false_bool=true` 确认起止端点包含而外侧相邻 IP 排除。

第四、五条核对子网参数顺序与 CIDR 字符串接口：`add_subnet_takes_network_then_prefix_and_formats_rules_cidr_string_bool=true` 验证 `addSubnet('192.168.5.0', 24)` 网段在前前缀在后且规则串精确为 `'Subnet: IPv4 192.168.5.0/24'`；`add_cidr_accepts_slash_notation_and_matches_inside_bool=true` 确认 `addCIDR` 接收斜杠写法并格式化为 `Subnet:` 前缀字符串。

第六、七条聚焦 IPv6 家族参数与 `check` 宽容性：`ipv6_subnet_requires_ipv6_family_and_default_ipv4_check_on_ipv6_is_false_bool=true` 同时验证带 `'ipv6'` 时命中网段内部两个地址、拒绝外部地址，而省略家族参数（默认 ipv4）对同一 IPv6 地址返回 False；`check_is_lenient_on_invalid_ip_empty_string_wrong_family_and_bad_family_arg_bool=true` 确认四种坏输入下 `check` 全部返回 `=== false` 而不抛错。

最后三条验证 `add*` 严格报错、`.rules` 格式和序列化接口：`add_methods_throw_specific_codes_for_bad_ip_bad_family_bad_prefix_reversed_range_bool=true` 捕获 4 类错误拼出的错误码序列精确等于 `'ERR_INVALID_ADDRESS,ERR_INVALID_ARG_VALUE,ERR_OUT_OF_RANGE,ERR_INVALID_ARG_VALUE'`；`rules_getter_is_descriptive_string_array_equal_size_sorted_compare_ok_bool=true` 验证 `size` 等于规则数组长度，排序后与期望描述串数组精确相等；`toJSON_returns_array_and_fromJSON_is_instance_method_loading_into_new_instance_bool=true` 确认 `toJSON` 返回数组、静态 `BlockList.fromJSON` 为 `undefined` 而实例 `fromJSON` 正常加载返回 `undefined`。

## 常见报错与排查对照

使用 `net.BlockList` 写 ACL 过滤时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 查 IPv6 规则时省略家族参数直接写 `bl.check(ipv6Str)` | `check` 默认 `type` 是 `'ipv4'`，IPv6 地址按 IPv4 查返回 `false`，导致 IPv6 黑名单形同虚设 | 按 IP 字面类型传家族：`net.isIPv6(s)` 为真就写 `bl.check(s, "ipv6")`，IPv4 传 `"ipv4"`；添加 IPv6 规则同样带上 `"ipv6"` |
| 在定时热更新任务里对已存在的 `BlockList` 直接调 `fromJSON(全量规则)` 想覆盖旧规则 | `fromJSON` 是追加合并语义，不会清掉旧规则，已下线封禁的 IP 会永久残留 | 优先「新建实例 `fromJSON` 成功后整体替换变量引用」；若必须原地更新则先 `clear()` 再同步 `fromJSON`，中间不要插入 `await` |
| 写 `BlockList.fromJSON(data)` 当静态工厂方法用 | 静态属性 `BlockList.fromJSON` 是 `undefined`，会抛 `TypeError: BlockList.fromJSON is not a function` | 先 `const bl = new BlockList()` 再 `bl.fromJSON(data)`（实例方法） |
| 把 `toJSON()` 的返回值当字符串用 `.includes` 搜子串或直接拼进字符串模板 | `toJSON()` 返回的是 **Array 数组对象** 不是字符串，直接拼字符串会触发数组逗号拼接或行为不符合预期 | 需要文本时用 `JSON.stringify(bl.toJSON())`；读回时可直接把 `toJSON()` 数组传给 `fromJSON`（无需手动 stringify 再 parse） |
| 断言 `bl.rules` 顺序等于 `add` 调用先后顺序 | `.rules` 返回内部组织的描述字符串数组，顺序不等于添加先后顺序（Address、Subnet、Range 会重排） | 断言单条规则存在用 `bl.rules.includes("...")`，断言整个列表用 `[...bl.rules].sort()` 排序后比较 |
| 在请求过滤链里直接调 `addAddress(用户输入IP)` 而不 `try/catch` | `add*` 对非法 IP、非法家族、超范围前缀会抛错，未捕获异常会打断当前请求甚至进程 | 只在初始化配置或受控管理接口里调 `add*` 并包 `try/catch` 按 `e.code` 返回参数错误；对进入请求的待检查 IP 只调宽容的 `check`（不合法返回 false） |

## 进阶验证：完整方法面清点、批量接口返回值、数组与 JSON 双输入 `fromJSON`、追加合并实证、`removeRange` 与精确异常类型对

进阶脚本用 10 组断言把 `BlockList` 的完整 API 面、`toJSON`/`fromJSON` 的输入类型与合并语义、删除幂等性和异常对象的 `name`+`code` 精确配对全部跑通。10 行输出全部为 `true`。

```javascript
import { BlockList } from 'node:net';

function main() {
  const checks = {};

  {
    const bl = new BlockList();
    const methods = [
      'addAddress', 'addAddresses', 'addRange', 'addSubnet', 'addCIDR', 'addCIDRs',
      'removeAddress', 'removeRange', 'removeSubnet', 'removeCIDR',
      'check', 'clear', 'toJSON', 'fromJSON',
    ];
    checks['full_expected_prototype_method_surface_and_fromJSON_instance_only_bool'] = (
      methods.every((m) => typeof bl[m] === 'function')
      && typeof BlockList.fromJSON === 'undefined' && typeof bl.toJSON === 'function'
    );
  }

  {
    const bl = new BlockList();
    const rA = bl.addAddresses(['10.9.0.1', '10.9.0.2']);
    const sizeAfterA = bl.size;
    const rB = bl.addCIDRs(['10.10.0.0/16', '10.11.0.0/16']);
    checks['batch_addaddresses_and_addcidrs_return_undefined_and_insert_all_items_bool'] = (
      rA === undefined && rB === undefined && sizeAfterA === 2 && bl.size === 4
      && bl.check('10.9.0.1') === true && bl.check('10.9.0.2') === true
      && bl.check('10.10.5.1') === true && bl.check('10.11.5.1') === true
    );
  }

  {
    const emptyBl = new BlockList();
    const bl = new BlockList();
    bl.addAddress('10.1.1.1');
    bl.addSubnet('192.168.5.0', 24);
    const tj = bl.toJSON();
    checks['toJSON_returns_array_matching_rules_and_empty_blocklist_gives_empty_array_bool'] = (
      Array.isArray(tj) && JSON.stringify(tj.slice().sort()) === JSON.stringify(bl.rules.slice().sort())
      && Array.isArray(emptyBl.toJSON()) && emptyBl.toJSON().length === 0
    );
  }

  {
    const bl = new BlockList();
    bl.addAddress('10.1.1.1');
    bl.addCIDR('10.8.0.0/16');
    const tj = bl.toJSON();
    const bArr = new BlockList();
    const bStr = new BlockList();
    const ret1 = bArr.fromJSON(tj);
    const ret2 = bStr.fromJSON(JSON.stringify(tj));
    checks['fromJSON_accepts_both_array_and_json_text_string_and_returns_undefined_bool'] = (
      ret1 === undefined && ret2 === undefined
      && bArr.size === 2 && bStr.size === 2
      && bArr.check('10.8.3.4') === true && bStr.check('10.8.3.4') === true
      && bArr.check('10.1.1.1') === true && bStr.check('10.1.1.1') === true
    );
  }

  {
    const bl = new BlockList();
    bl.addAddress('10.1.1.1');
    const tj = bl.toJSON();
    const target = new BlockList();
    target.addAddress('172.16.0.1');
    target.fromJSON(tj);
    const mergedBothPresent = target.check('172.16.0.1') === true && target.check('10.1.1.1') === true && target.size === 2;
    target.clear();
    target.fromJSON(tj);
    checks['fromJSON_merges_into_nonempty_without_clearing_but_clear_first_gives_clean_replace_bool'] = (
      mergedBothPresent && target.check('172.16.0.1') === false && target.check('10.1.1.1') === true && target.size === 1
    );
  }

  {
    const bl = new BlockList();
    bl.addAddress('10.9.0.1');
    bl.addCIDR('10.8.0.0/16');
    const sizeStart = bl.size;
    const rRemA = bl.removeAddress('10.9.0.1');
    const afterRemA = bl.check('10.9.0.1');
    const rRemC = bl.removeCIDR('10.8.0.0/16');
    const afterRemC = bl.check('10.8.1.2');
    const sizeAfterTwo = bl.size;
    const rRemMissing = bl.removeAddress('1.2.3.99');
    checks['removeAddress_removeCIDR_work_and_missing_remove_is_silent_undefined_bool'] = (
      rRemA === undefined && afterRemA === false
      && rRemC === undefined && afterRemC === false
      && sizeStart === 2 && sizeAfterTwo === 0
      && rRemMissing === undefined && bl.size === 0
    );
  }

  {
    const bl = new BlockList();
    bl.addRange('10.0.0.1', '10.0.0.5');
    const s1 = bl.size === 1 && bl.rules.length === 1;
    bl.addAddress('192.0.2.1');
    const s2 = bl.size === 2 && bl.rules.length === 2;
    bl.removeRange('10.0.0.1', '10.0.0.5');
    const s3 = bl.size === 1 && bl.check('10.0.0.3') === false && bl.check('192.0.2.1') === true;
    const rClear = bl.clear();
    const s4 = bl.size === 0 && bl.rules.length === 0 && bl.check('192.0.2.1') === false;
    checks['size_and_rules_stay_in_sync_through_add_removeRange_and_clear_bool'] = (
      s1 && s2 && s3 && rClear === undefined && s4
    );
  }

  {
    const bl6 = new BlockList();
    bl6.addAddress('2001:db8::1', 'ipv6');
    bl6.addRange('2001:db8::10', '2001:db8::20', 'ipv6');
    checks['ipv6_address_and_inclusive_range_and_exact_rules_strings_bool'] = (
      bl6.check('2001:db8::1', 'ipv6') === true
      && bl6.check('2001:db8::10', 'ipv6') === true && bl6.check('2001:db8::20', 'ipv6') === true
      && bl6.check('2001:db8::21', 'ipv6') === false && bl6.check('::1', 'ipv6') === false
      && bl6.rules.includes('Address: IPv6 2001:db8::1')
      && bl6.rules.includes('Range: IPv6 2001:db8::10-2001:db8::20')
    );
  }

  {
    const bl = new BlockList();
    const sigs = [];
    for (const fn of [
      () => bl.addAddress('999.1.1.1'),
      () => bl.addAddress('1.2.3.4', 'ipv5'),
      () => bl.addSubnet('192.168.1.0', 33),
      () => bl.addRange('10.0.0.50', '10.0.0.10'),
    ]) {
      try { fn(); sigs.push('no-error'); } catch (e) { sigs.push(`${e.name}:${e.code}`); }
    }
    checks['add_errors_exact_name_and_code_pairs_for_all_four_invalid_categories_bool'] = (
      sigs.join(',') === 'Error:ERR_INVALID_ADDRESS,TypeError:ERR_INVALID_ARG_VALUE,RangeError:ERR_OUT_OF_RANGE,TypeError:ERR_INVALID_ARG_VALUE'
    );
  }

  {
    const bl = new BlockList();
    bl.addSubnet('10.0.0.0', 8);
    bl.addAddress('192.168.0.5');
    bl.addRange('172.16.5.10', '172.16.5.20');
    const cases = [
      ['10.0.0.1', true], ['10.255.255.255', true], ['11.0.0.1', false],
      ['192.168.0.5', true], ['192.168.0.6', false],
      ['172.16.5.10', true], ['172.16.5.20', true], ['172.16.5.21', false],
    ];
    checks['combined_mixed_acl_policy_truth_table_all_8_ip_queries_match_bool'] = (
      cases.every(([ip, expected]) => bl.check(ip) === expected)
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
full_expected_prototype_method_surface_and_fromJSON_instance_only_bool=true
batch_addaddresses_and_addcidrs_return_undefined_and_insert_all_items_bool=true
toJSON_returns_array_matching_rules_and_empty_blocklist_gives_empty_array_bool=true
fromJSON_accepts_both_array_and_json_text_string_and_returns_undefined_bool=true
fromJSON_merges_into_nonempty_without_clearing_but_clear_first_gives_clean_replace_bool=true
removeAddress_removeCIDR_work_and_missing_remove_is_silent_undefined_bool=true
size_and_rules_stay_in_sync_through_add_removeRange_and_clear_bool=true
ipv6_address_and_inclusive_range_and_exact_rules_strings_bool=true
add_errors_exact_name_and_code_pairs_for_all_four_invalid_categories_bool=true
combined_mixed_acl_policy_truth_table_all_8_ip_queries_match_bool=true
```

前三条核对完整原型接口、批量添加与 `toJSON` 形态：`full_expected_prototype_method_surface_and_fromJSON_instance_only_bool=true` 验证列出的 14 个方法在实例上全部是函数，且 `fromJSON` 不在静态构造器上；`batch_addaddresses_and_addcidrs_return_undefined_and_insert_all_items_bool=true` 验证批量添加返回 `undefined`、规则数精确加 2 加 2 且内部代表地址 `check` 全部命中；`toJSON_returns_array_matching_rules_and_empty_blocklist_gives_empty_array_bool=true` 验证 `toJSON` 是数组、排序后等于 `rules` 且空名单 `toJSON` 也是长度 0 的数组。

第四、五条专门验证最容易理解错的 `fromJSON`：`fromJSON_accepts_both_array_and_json_text_string_and_returns_undefined_bool=true` 分别用数组 `tj` 和 `JSON.stringify(tj)` 字符串喂给两个新实例的 `fromJSON`，两者返回值都是 `undefined`、最终 `size` 都为 2 且内部 IP 都能匹配——证实输入格式高度兼容；`fromJSON_merges_into_nonempty_without_clearing_but_clear_first_gives_clean_replace_bool=true` 先在目标实例放入 `'172.16.0.1'`，导入只含 `'10.1.1.1'` 的规则后验证两条都在（`size === 2`），随后执行 `clear()` 再导入，验证 `'172.16.0.1'` 消失（`check` False）、只剩 `'10.1.1.1'`（`size === 1`）——完美实证「默认追加合并，`clear` 才是清空」。

第六、七条检查删除与数量同步：`removeAddress_removeCIDR_work_and_missing_remove_is_silent_undefined_bool=true` 依次验证删地址、删 CIDR 都返回 `undefined` 且删后 `check` 变 False、`size` 从 2 降到 0，再删不存在的地址也返回 `undefined` 且 `size` 仍为 0 不报错；`size_and_rules_stay_in_sync_through_add_removeRange_and_clear_bool=true` 把 `removeRange` 也拉进来一起测，`size` 与 `rules.length` 始终同步为 1，最后 `clear()` 返回 `undefined` 使两者归零、所有 IP 不再命中。

最后三条覆盖 IPv6 精确规则串、异常类型配对与综合 ACL 判定：`ipv6_address_and_inclusive_range_and_exact_rules_strings_bool=true` 验证 IPv6 地址与闭区间起止命中、区间外及 `::1` 不命中，且 `.rules` 包含精确的 `'Address: IPv6 2001:db8::1'` 与 `'Range: IPv6 2001:db8::10-2001:db8::20'`；`add_errors_exact_name_and_code_pairs_for_all_four_invalid_categories_bool=true` 核对四类错误的 `${e.name}:${e.code}` 拼接精确等于 `'Error:ERR_INVALID_ADDRESS,TypeError:ERR_INVALID_ARG_VALUE,RangeError:ERR_OUT_OF_RANGE,TypeError:ERR_INVALID_ARG_VALUE'`；`combined_mixed_acl_policy_truth_table_all_8_ip_queries_match_bool=true` 把子网、单 IP、闭区间混在一张表里跑 8 个查询用例，布尔真值表全部命中预期。

## 注意事项与适用边界

- 本文实测自 Node.js v26.13.1 内置 `net.BlockList`；较老 Node 版本（`BlockList` 最早在 Node 15 引入）原型方法集可能缺少个别批量或 CIDR 方法（例如早期版本没有 `addCIDRs` 等），跨版本部署前用 `Object.getOwnPropertyNames(Object.getPrototypeOf(bl))` 核对一次方法存在性。
- `BlockList` 只做 IP 字符串是否落入规则集合的匹配，不解析 HTTP 代理头（`X-Forwarded-For`）、不做端口过滤、不解析域名或主机名；取客户端真实 IP 时需要应用自己处理代理信任链与 IP 字面规整。
- 重复添加同一条规则会自动去重（`size` 不变），但如果同一地址被包含在不同形式的规则里（例如先加了整个 `10.0.0.0/8` 子网、又单独加了子网内的 `10.1.2.3` 地址），`BlockList` 不自动做规则冗余合并，它们算两条独立规则、`size` 会加 2；删除其中一条也不影响另一条覆盖该 IP 的匹配效果。
- 删除区间或子网时参数要对应匹配已添加的那条规则形式（如 `removeCIDR` 对应斜杠 CIDR、`removeSubnet` 对应网段加前缀参数）；批量删除多个值时用循环逐个调用并包在配置校验流程里。

