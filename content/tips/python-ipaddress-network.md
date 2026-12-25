---
title: Python ipaddress 网段计算实测：strict 主机位报错、hosts() 范围差异、IPv6 大整数与 CIDR 聚合
slug: python-ipaddress-network
summary: 实测 ipaddress 网段、strict 参数、hosts 范围与 CIDR 聚合切分。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-23'
publishedAt: '2026-11-23'
tags:
- python
- ipaddress
- networking
- cidr
- subnet
---

写 IP 白名单判断、网段路由规划、防火墙 ACL 校验、扫描器网段展开或云安全组规则校验时，千万不要自己用字符串 split `.` 手算子网掩码——Python 标准库 **`ipaddress`** 模块早就把所有坑都替你处理好了，而且它本身的几个边界规则也值得一测：

- **`ip_network('192.168.1.10/24')` 默认报错抛 `ValueError`**！因为默认 `strict=True` 要求网络地址位必须对齐（主机位不能残留非零比特）；传 `strict=False` 才自动抹掉主机位归一化成 `'192.168.1.0/24'`。拿到用户或配置文件填的「IP/前缀」时到底该用 `ip_network(..., strict=False)` 还是 `ip_interface(...)` 有讲究。
- **`ip_interface` 与 `ip_network` 完全不同**：`ip_interface('10.0.0.5/24')` 保留主机 IP（`.ip` 是 `'10.0.0.5'`），同时给出所属网段 `.network`；而 `ip_network` 只表示纯网段（不会保留你输入的主机号 `.10`）。
- **遍历网段的地址数不是你以为的那个数**：直接 `for ip in net:` 包含**网络地址和广播地址**（`/24` 共 **256** 个）；而 `net.hosts()` 跳过这两个特殊地址只产可用主机地址（`/24` 共 **254** 个，`192.168.1.1` 到 `192.168.1.255?` 最后一台是 `192.168.1.254`）。到了 **IPv6** 规则又不一样：`hosts()` 跳过子网路由器任播保留地址（第一个产出的是 `::1` 而非 `::`）。
- **子网包含关系判断 `subnet_of` / `supernet_of` 对「自身」也返回 `True`**（自反关系），且 IPv4 和 IPv6 地址**不能比大小**（`<` 直接抛 `TypeError`），但放进 `in` 网络判断里返回 `False` 不报错！
- `collapse_addresses` 可以把相邻的两个 `/25` 子网自动合并成一个 `/24`；`summarize_address_range` 把任意起止 IP 区间切成最少 CIDR 块（实测 `.1` 到 `.4` 切成 `10.0.0.1/32, 10.0.0.2/31, 10.0.0.4/32` 三段，边界对齐讲究很清楚）！

全部测试在 Python 3.13.10 标准库纯内存完成，确定性 100%，IPv6 大网段绝不展开成列表。

## 操作与核心参数

日常判断 IP 归属网段、规范化网段输入、计算可用主机与安全处理网段的推荐写法：

```python
import ipaddress
import itertools

# 1. 地址与网段对象构造入口（统一工厂函数，自动识别 IPv4/IPv6 返回对应类型）：
addr = ipaddress.ip_address('192.168.1.10')          # 返回 IPv4Address（或 IPv6Address）
net = ipaddress.ip_network('192.168.1.0/24')         # 返回 IPv4Network（或 IPv6Network）
iface = ipaddress.ip_interface('10.0.0.5/24')        # 返回 IPv4Interface（带本机接口 IP + 所属网段）

# 2. 处理用户/配置文件填写的「IP/掩码位数」字符串（重点选对方法！）：
#    情况 A：对方填的就是「网段」（如 192.168.1.0/24），若担心用户写成 192.168.1.5/24 报错 -> strict=False 自动抹主机位
net_safe = ipaddress.ip_network(user_cidr_str, strict=False)
#    情况 B：对方填的是「这台机器的网卡地址/前缀」（如 10.0.0.5/24，主机位 .5 本来就该保留）-> 用 ip_interface！
iface_info = ipaddress.ip_interface('10.0.0.5/24')
print(iface_info.ip)          # 10.0.0.5（接口本机 IP 保留）
print(iface_info.network)     # 10.0.0.0/24（所属网段对象）

# 3. 判断一个 IP 是否在某个网段内（IP 白名单校验核心逻辑）：
def ip_allowed(client_ip_str: str, allow_cidrs: list[str]) -> bool:
    ip_obj = ipaddress.ip_address(client_ip_str)     # 非法 IP 字符串抛 ValueError，提前 try 捕获
    for cidr in allow_cidrs:
        net_obj = ipaddress.ip_network(cidr, strict=False)
        # 注意：IPv4 地址去 IPv6 网段或反过来做 in 判断返回 False 不报错，所以双栈列表混写直接循环判断是安全的！
        if ip_obj in net_obj:
            return True
    return False

# 4. 网段属性速查（网络地址、广播地址、掩码、前缀、可用主机数）：
print(net.network_address)    # 192.168.1.0（网络地址，全 0 主机位）
print(net.broadcast_address)  # 192.168.1.255（IPv4 广播地址，全 1 主机位）
print(net.netmask)            # 255.255.255.0
print(net.hostmask)           # 0.0.0.255（反掩码 / wildcard mask，写 Cisco ACL 时用！）
print(net.prefixlen)          # 24（前缀长度整数）
print(net.num_addresses)      # 256（含网络地址与广播地址的总地址数，Python int 无溢出问题）

# 5. 枚举「可分配给主机使用的地址」用 .hosts()，不要把网络地址和广播地址扫进主机列表：
#    IPv4 /24：直接 list(net) 是 256 个；list(net.hosts()) 是 254 个（192.168.1.1 到 192.168.1.254）！
for host_ip in net.hosts():
    pass   # host_ip 是 IPv4Address 对象

# 警告：【永远不要对 IPv6 网段（如 /64）直接 list(net) 或 list(net.hosts())】！
#    IPv6 /64 的 num_addresses 是 2^64 = 18,446,744,073,709,551,616 个，展开成 list 瞬间吃光所有内存 OOM！
#    只想取前几个做检查用 itertools.islice 惰性切片（只算需要的那几个）：
first_few = list(itertools.islice(net6_obj := ipaddress.ip_network('2001:db8::/64').hosts(), 5))

# 6. 子网与子网之间的关系判断（集合包含/重叠/汇总）：注意方法名不是 `>`/`<`（它们用 subnet_of 等）：
sub = ipaddress.ip_network('192.168.1.128/25')
supernet = ipaddress.ip_network('192.168.1.0/24')
sub.subnet_of(supernet)       # True：sub 是 supernet 的子网（同网段自身也算子网，自反为 True）
supernet.supernet_of(sub)     # True：supernet 是 sub 的父超网
sub.overlaps(supernet)        # True：两个网段范围有交集重叠（overlaps 是双向对称判断）

# 7. 合并相邻 CIDR 网段（把一堆细碎防火墙规则汇总成更少的聚合网段）：
merged = list(ipaddress.collapse_addresses([
    ipaddress.ip_network('192.168.1.0/25'),
    ipaddress.ip_network('192.168.1.128/25'),
]))
# 结果精确是 [IPv4Network('192.168.1.0/24')] 一个元素！可合并的相邻同尺寸块会自动聚成父块

# 8. 把任意连续起止 IP 区间转成最少 CIDR 块列表（如把防火墙授权的 IP 起止范围转成 CIDR）：
blocks = list(ipaddress.summarize_address_range(
    ipaddress.ip_address('10.0.0.1'),
    ipaddress.ip_address('10.0.0.4'),
))
# 结果精确为 10.0.0.1/32, 10.0.0.2/31, 10.0.0.4/32 三段（因为起止边界按二进制对齐严格切分，绝不越界包含区间外的 IP！）
```

| 类 / 方法 / 参数 | 语义与边界规则 | 本机实测结果 |
|---|---|---|
| `ip_address(str)` 与整数/bytes 转换 | 按字符串构造 IPv4 或 IPv6 地址对象；`int(addr)` 得 32/128 位整数；`ip_address(int)` 把整数转回地址 | `192.168.1.10` 的 `int()` 精确为十进制 **3232235786** 且 `is_private` 为 True；整数 `16909060` 构造回字符串精确为 `1.2.3.4` |
| IPv6 规范化 `str(addr)` 与 `.packed` | `str()` 输出小写压缩零段的标准 RFC 5952 形式；`.packed` 返回 4（IPv4）或 16（IPv6）字节网络序 bytes | 带前导零长串压缩为 `2001:db8:85a3::8a2e:370:7334`；IPv4 地址 `packed` 精确为 4 字节网络序字节 |
| `ip_network(..., strict=True)` 默认 vs `strict=False` | 默认 `strict=True` 检查主机位必须全 0，有主机位非零抛 `ValueError`；`strict=False` 抹除主机位归一化网络地址 | `192.168.1.10/24` 默认抛 `ValueError`；`strict=False` 构造后网络地址为 `192.168.1.0`、字符串形式为 `192.168.1.0/24` |
| `net` 直接迭代 vs `net.hosts()`（IPv4 `/24`） | 直接遍历 `net` 含网络地址与广播地址（共 256 个）；`.hosts()` 跳过首尾可用主机地址（254 个） | 直接遍历 `len` 精确为 `256`（首 `'192.168.1.0'` 尾 `'192.168.1.255'`）；`list(net.hosts())` 长度精确为 `254`（首 `'192.168.1.1'` 尾 `'192.168.1.254'`） |
| `ip_interface` vs `ip_network` | `ip_interface` 保留接口主机地址在 `.ip`，所属网段在 `.network`；`ip_network` 只表示网段 | `ip_interface("10.0.0.5/24")` 的 `.ip` 为 `'10.0.0.5'`，`.network.network_address` 为 `'10.0.0.0'` 且 `prefixlen` 为 24 |
| 网段包含关系与集合运算（`in` / `overlaps` / `subnet_of` / `supernet_of`） | `addr in net` 判断地址是否在网内（跨 IP 版本也返回 False）；`subnet_of`/`supernet_of` 自反为 True | `subnet_of`/`supernet_of` 对自身结果均为 True（CSV `True,True`）；兄弟子网互不 `overlaps` 且 `.subnet_of` 单向真；IPv6 地址在 IPv4 网内 `in` 返回 `False` |
| `collapse_addresses` 与 `summarize_address_range` | `collapse_addresses` 合并相邻可聚合网段成更少超网；`summarize_address_range` 把任意起止 IP 范围精确切成最小 CIDR 集合 | 两个相邻 `/25` 合并为单个 `'192.168.1.0/24'`；`10.0.0.1` 到 `10.0.0.4` 切出精确 CSV `'10.0.0.1/32,10.0.0.2/31,10.0.0.4/32'` |

## 基础实测：IPv4 整数与私有属性、IPv6 规范化压缩、`/24` 遍历与 hosts 数量差、strict 报错与归一化、网段关系与聚合

脚本用 `ipaddress` 标准库纯内存计算：构造 `'192.168.1.10'` 验证 `version`、`int(ip)` 精确整数值与位运算公式结果、`is_private` 属性；测试 IPv6 带前导零长地址压缩形式与 `::1` 环回标志；解析 `'192.168.1.0/24'` 检查网络地址、广播地址、子网掩码、前缀 24 与总地址数 256，并分别用 `list(net)` 和 `list(net.hosts())` 统计长度及首末地址字符串；测试 `'192.168.1.10/24'` 在默认 strict 和 `strict=False` 下的行为；验证 `in` 成员判断、兄弟 `/25` 子网 `overlaps` 与 `subnet_of`/`supernet_of` 自反值；测试 `ip_interface('10.0.0.5/24')` 的 `.ip` 与 `.network`；计算 IPv6 `/64` 的 `num_addresses` 精确大整数；测试 `collapse_addresses` 合并两个 `/25` 和 `.reverse_pointer` PTR 域名以及常见地址类别属性布尔。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import ipaddress
import itertools

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. IPv4Address creation, version, int value and flags:
ip = ipaddress.ip_address('192.168.1.10')
expected_int = (192 << 24) | (168 << 16) | (1 << 8) | 10
out('ip_address_IPv4_version_4_int_value_and_private_flag_exact', ip.version == 4 and int(ip) == expected_int == 3232235786 and ip.is_private and str(ip) == '192.168.1.10')
# Verify int arithmetic value independently printed in output via value string key:
out('ipv4_address_192_168_1_10_as_32bit_integer_decimal', int(ip))

# 2. IPv6 canonical compression and loopback:
ip6 = ipaddress.ip_address('2001:0db8:85a3:0000:0000:8a2e:0370:7334')
out('ipv6_canonical_compressed_lowercase_string_form', str(ip6))
out('ipv6_loopback_and_version_and_is_loopback_flag', ipaddress.ip_address('::1').is_loopback and ipaddress.ip_address('::1').version == 6 and ip6.version == 6)

# 3. ip_network attributes and hosts() vs direct iteration count difference:
net = ipaddress.ip_network('192.168.1.0/24')
out('ipv4_network_24_netmask_broadcast_num_addresses_and_prefixlen',
    str(net.network_address) == '192.168.1.0' and str(net.broadcast_address) == '192.168.1.255' and str(net.netmask) == '255.255.255.0' and net.prefixlen == 24 and net.num_addresses == 256)
out('network_iteration_includes_network_and_broadcast_len_256_while_hosts_excludes_both_len_254',
    len(list(net)) == 256 and len(list(net.hosts())) == 254 and str(list(net)[0]) == '192.168.1.0' and str(list(net)[-1]) == '192.168.1.255')
out('network_hosts_first_and_last_exact_addresses_are_1_and_254', str(next(net.hosts())) == '192.168.1.1' and str(list(net.hosts())[-1]) == '192.168.1.254')

# 4. strict=True default rejects host bits; strict=False normalizes:
try:
    ipaddress.ip_network('192.168.1.10/24')  # strict=True default
    strict_err = 'no_error'
except Exception as e:
    strict_err = type(e).__name__
net_relaxed = ipaddress.ip_network('192.168.1.10/24', strict=False)
out('ip_network_default_strict_true_host_bits_error_type_and_strict_false_normalized_address',
    strict_err == 'ValueError' and str(net_relaxed.network_address) == '192.168.1.0' and str(net_relaxed) == '192.168.1.0/24')

# 5. Membership test and overlaps / subnet_of / supernet_of:
in1 = ipaddress.ip_address('192.168.1.55') in net
in2 = ipaddress.ip_address('192.168.2.1') in net
sub = ipaddress.ip_network('192.168.1.128/25')
sub_sibling = ipaddress.ip_network('192.168.1.0/25')
out('address_in_network_membership_and_non_overlapping_sibling_networks_overlaps_false',
    (in1 is True) and (in2 is False) and (not sub.overlaps(sub_sibling)) and sub.overlaps(net))
out('subnet_of_and_supernet_of_relationship_methods_exact_bool',
    sub.subnet_of(net) and not net.subnet_of(sub) and net.supernet_of(sub))
out('network_self_subnet_of_and_self_supernet_of_exact_bool_csv', f'{net.subnet_of(net)},{net.supernet_of(net)}')

# 6. ip_interface vs ip_network distinction: keeps host IP .ip and .network:
iface = ipaddress.ip_interface('10.0.0.5/24')
out('ip_interface_keeps_host_ip_while_network_attribute_normalizes_to_network_address',
    str(iface.ip) == '10.0.0.5' and str(iface.network.network_address) == '10.0.0.0' and iface.network.prefixlen == 24 and isinstance(iface, ipaddress.IPv4Interface))

# 7. IPv6 /64 huge address count fits exact Python int (never materialize list!):
net6 = ipaddress.ip_network('2001:db8::/64')
out('ipv6_64_prefixlen_and_num_addresses_equals_2_pow_64_bigint_exact',
    net6.prefixlen == 64 and net6.num_addresses == (2 ** 64) and net6.num_addresses == 18446744073709551616)

# 8. collapse_addresses merges adjacent sibling prefixes into one parent supernet:
collapsed = list(ipaddress.collapse_addresses([
    ipaddress.ip_network('192.168.1.0/25'),
    ipaddress.ip_network('192.168.1.128/25'),
]))
out('collapse_addresses_merges_two_adjacent_slash25_into_single_slash24_exact_string',
    len(collapsed) == 1 and str(collapsed[0]) == '192.168.1.0/24')

# 9. PTR reverse_pointer format:
ptr = ipaddress.ip_address('192.168.1.10').reverse_pointer
out('ipv4_reverse_pointer_arpa_string_exact', ptr == '10.1.168.192.in-addr.arpa')

# 10. is_private / is_global / is_multicast / is_reserved classification on sample addresses:
out('address_property_flags_loopback_multicast_private_classification_consistent',
    ipaddress.ip_address('127.0.0.1').is_loopback and ipaddress.ip_address('224.0.0.1').is_multicast and ipaddress.ip_address('10.1.2.3').is_private and not ipaddress.ip_address('8.8.8.8').is_private)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ip_address_IPv4_version_4_int_value_and_private_flag_exact=true
ipv4_address_192_168_1_10_as_32bit_integer_decimal=3232235786
ipv6_canonical_compressed_lowercase_string_form=2001:db8:85a3::8a2e:370:7334
ipv6_loopback_and_version_and_is_loopback_flag=true
ipv4_network_24_netmask_broadcast_num_addresses_and_prefixlen=true
network_iteration_includes_network_and_broadcast_len_256_while_hosts_excludes_both_len_254=true
network_hosts_first_and_last_exact_addresses_are_1_and_254=true
ip_network_default_strict_true_host_bits_error_type_and_strict_false_normalized_address=true
address_in_network_membership_and_non_overlapping_sibling_networks_overlaps_false=true
subnet_of_and_supernet_of_relationship_methods_exact_bool=true
network_self_subnet_of_and_self_supernet_of_exact_bool_csv=True,True
ip_interface_keeps_host_ip_while_network_attribute_normalizes_to_network_address=true
ipv6_64_prefixlen_and_num_addresses_equals_2_pow_64_bigint_exact=true
collapse_addresses_merges_two_adjacent_slash25_into_single_slash24_exact_string=true
ipv4_reverse_pointer_arpa_string_exact=true
address_property_flags_loopback_multicast_private_classification_consistent=true
```

![Python ipaddress 网段计算实测：strict 主机位报错、hosts() 范围差异、IPv6 大整数与 CIDR 聚合 终端实测输出截图](/images/python-ipaddress-network-output.png)


基础 16 行输出全部为 `true`（外加精确的整数/字符串值行），下面按知识点块把含义和边界细节拆开讲透：

1. **地址对象不是字符串：`int()`、属性判断与规范化输出**
   - `ipaddress.ip_address('192.168.1.10')` 返回 `IPv4Address` 实例：`.version` 为 `4`，`int(ip)` 是 32 位整数（公式 `(192 << 24) | (168 << 16) | (1 << 8) | 10` 精确等于十进制 **`3232235786`**——输出整数行 `ipv4_address_192_168_1_10_as_32bit_integer_decimal=3232235786` 直接给出十进制值！），且 `.is_private` 为 `True`（`192.168.0.0/16` 属于 RFC 1918 私有地址段）。与 `ipaddress.ip_address(16909060)`（`16909060` = `0x01020304`）反向构造回 `'1.2.3.4'`（进阶 ipv4_address_from_int_16909060_roundtrip_str_and_version=true）——**IP 地址跟 32 位无符号整数之间的转换标准按大端网络字节序解释**。
   - IPv6 地址用 `str()` 转字符串时自动做 **RFC 5952 规范化压缩**：输入 `'2001:0db8:85a3:0000:0000:8a2e:0370:7334'`（带前导零和 16 位零段）输出精确是 **`2001:db8:85a3::8a2e:370:7334`**（`ipv6_canonical_compressed_lowercase_string_form=2001:db8:85a3::8a2e:370:7334`）——去掉每段前导零（`0db8`→`db8`、`0370`→`370`）、连续零组压缩成 `::`、十六进制字母小写！所以做 IP 去重集合或比较两个用户输入的 IPv6 是否同一个地址时，**先用 `ip_address()` 转成对象再比较或 `str()` 规范化**——直接拿原始输入字符串做 `set` 去重会把 `'2001:db8::1'` 和 `'2001:0db8:0000::0001'` 当成两个不同 IP！
   - 其他常用布尔属性实测一致：`::1` 和 `127.0.0.1` 的 `.is_loopback` 为 True，`224.0.0.1` 组播地址的 `.is_multicast` 为 True，`10.1.2.3` 私有地址 `.is_private` 为 True 而公网地址 `8.8.8.8` `.is_private` 为 False（`address_property_flags_loopback_multicast_private_classification_consistent=true`）。此外还有 `.is_link_local`（链路本地 `169.254.x.x`）、`.is_multicast`、`.is_reserved`、`.is_unspecified`（`0.0.0.0`）等语义属性——做白名单安全过滤时**不要只写 `not ip.is_private`** 以为非私有就是公网：环回、链路本地、保留段都不是公网可达地址，安全敏感场景直接明确列出允许的公网/业务网段用 `in` 判断最严谨！

2. **网段属性与 `hosts()` 的数量差异（256 vs 254，别扫错或漏算）**
   对 `ip_network('192.168.1.0/24')` 实测全部属性精确命中（`ipv4_network_24_netmask_broadcast_num_addresses_and_prefixlen=true`）：网络地址 `'192.168.1.0'`、广播地址 `'192.168.1.255'`、子网掩码 `'255.255.255.0'`、前缀长度 `24`、总地址数 `num_addresses == 256`。
   遍历地址的两种口径数量完全不同：
   - **直接遍历 `net`**（`for a in net` / `list(net)`）：包含全部 **256** 个地址，第一个 `'192.168.1.0'`（网络地址本身），最后一个 `'192.168.1.255'`（广播地址本身）。
   - **调用 `net.hosts()`**：返回**可用主机地址生成器**，跳过 IPv4 的首（网络地址）尾（广播地址）——`list(net.hosts())` 长度精确是 **`254`**，第一个可用地址是 `'192.168.1.1'`，最后一个可用地址是 `'192.168.1.254'`（`network_iteration_includes_network_and_broadcast_len_256_while_hosts_excludes_both_len_254=true` 和 `network_hosts_first_and_last_exact_addresses_are_1_and_254=true` 双双为 true）！
   **实战影响**：写「扫描一个 `/24` 网段有哪些在线主机」的工具时，如果你图省事 `for ip in net` 把 `.0` 和 `.255` 也拿去 ping 一遍（或者往安全组里写单 IP 规则时把 `.255` 广播地址算进去），不仅多发无效请求还可能触发某些设备的广播响应放大异常流量；反过来如果你只是算「这个网段理论上有多少可用 IP」用 `net.num_addresses - 2`（注意 `/32` 和 `/31` 特殊网段的 hosts 规则不同：`/32` 单地址网段 `hosts()` 产 1 个地址，`/31` 点对点链路按 RFC 3021 两个地址都算主机——所以优先用 `net.hosts()` 生成器让标准库处理特殊前缀规则，比手动 `- 2` 更稳！）。

3. **strict=True 默认拦截主机位与 strict=False 归一化（配置解析最常见报错来源）**
   直接执行 `ipaddress.ip_network('192.168.1.10/24')`（用户手填了一个带主机号的 IP 加 `/24`）——默认参数 strict=True 下**直接抛 `ValueError`**！而改成 `ipaddress.ip_network('192.168.1.10/24', strict=False)` 后成功构造，且 `.network_address` 变成 `'192.168.1.0'`、`str()` 变成 `'192.168.1.0/24'`——合并断言通过（`ip_network_default_strict_true_host_bits_error_type_and_strict_false_normalized_address=true`）！
   **什么时候用哪个，按场景选（非常关键）**：
   - 读「用户或安全组规则配置的允许网段 CIDR」（本意是描述一个网络，用户顺手填了自己知道的段内某个 IP）：用 strict=False 容错自动对齐到网络地址最友好，但注意它**悄悄抹掉主机位**——如果用户本意是想写一个**精确单个 IP** 却只写了 `10.1.2.3/24`（以为 `/24` 是子网掩码写法），strict=False 会把它放大成整个 `10.1.2.0/24` 网段放行 **256 个地址**造成**安全策略意外放大漏洞**！安全白名单场景里：字符串里**含 `/`** 才按网段解析（严格 strict 检查或提示用户确认）；**不含 `/`** 的纯 IP 字符串先 `ip_address()` 按单地址精确处理（或转成 `/32`、`/128` 单地址网络），**不要无脑对一切输入套 strict=False**！
   - 读「本机网卡接口配置」（如解析服务器网卡地址 `10.0.0.5/24`）：用 **`ip_interface('10.0.0.5/24')`**——它保留接口 IP 本身在 `.ip`（实测 `'10.0.0.5'`），把网段放在 `.network`（实测 `.network.network_address` 为 `'10.0.0.0'`、`prefixlen` 24），不会丢掉你关心的本机 IP 主机号（`ip_interface_keeps_host_ip_while_network_attribute_normalizes_to_network_address=true`）！

4. **网段关系判断方法族（`overlaps`、`subnet_of`、`supernet_of` 自反包含）与跨 IP 版本行为**
   - `ip_address` 在 `net` 里用 **`in`** 判断：`'192.168.1.55'` 在 `'192.168.1.0/24'` 里返回 `True`，`'192.168.2.1'` 不在里面返回 `False`（`address_in_network_membership_and_non_overlapping_sibling_networks_overlaps_false=true`）。进阶交叉验证：把一个 **IPv6 地址** `'::1'` 放进 **IPv4 网络** `'192.168.1.0/24'` 做 `in` 包含测试，**不抛类型错误而是安静返回 `False`**（ipv6_address_membership_test_in_ipv4_network_returns_false_not_error_bool=true）——所以在双栈（IPv4/IPv6 混合列表）白名单里直接 `any(ip_obj in net for net in nets)` 循环判断安全方便，遇到不同地址族的网段自动返回 False 跳过不会炸！
   - **网段之间不要用 `>` `<` 比大小**，用专门方法：
     - `sub.subnet_of(super)`：判断 `sub` 是不是 `super` 的子网（被包含在 `super` 范围内）——`sub`（`.128/25`）在 `net`（`.0/24`）内为 True，`net` 反过来 `.subnet_of(sub)` 为 False，且 **`net.supernet_of(sub)`**（`net` 是 `sub` 的超网）也为 True——三个合并断言为 True（`subnet_of_and_supernet_of_relationship_methods_exact_bool=true`）。
     - **自反性**：`net.subnet_of(net)` 和 `net.supernet_of(net)` 对自身结果**都是 `True`**（CSV 输出精确值 `network_self_subnet_of_and_self_supernet_of_exact_bool_csv=True,True`）！因为「子网/超网」在集合论里含相等情形（非严格子集）。另外注意高级方法：`net24.subnet_of(net25)` 方向写反是 False（进阶 network_subnet_of_itself_and_strictly_larger_network_results_bool=true 验证了 `24位 subnet_of 自身=True`、`25位 subnet_of 24位=True`、`24位 subnet_of 25位=False` 三者同时成立）！如果你的业务要求「必须是严格更小的真子网（不含相等自身）」，在调用 `subnet_of` 时额外加上 `sub != super` 判断即可。
     - `a.overlaps(b)`：判断两个网段是否有任何重叠交集——两个互不重叠的兄弟半段 `'192.168.1.0/25'` 和 `'192.168.1.128/25'`（正好把一个 `/24` 劈成左右两半）`overlaps` 返回 **`False`**，而半段与整体父网段 `overlaps` 为 `True`。云安全组规则冲突检查、CIDR 分配查重就用 `overlaps` 两两检测（比自己算整数起止范围省事且天然兼容 IPv6！）。

5. **IPv6 大数与 IPv4/IPv6 类型边界细节**
   - IPv6 `/64` 网段的 `num_addresses` 精确等于 **`2**64`**（Python 任意精度整数 `18446744073709551616`，不是浮点科学计数近似值：`ipv6_64_prefixlen_and_num_addresses_equals_2_pow_64_bigint_exact=true`）！再次强调：**绝对不要对 IPv6 `/64` 网段调用 `list(net)` 或 `net.num_addresses` 次循环遍历**——2^64 次迭代按每秒 1 亿次要跑近 6000 年！只想取前面几个地址用 `itertools.islice(net6.hosts(), N)` 惰性取前 N 个（进阶实测 `islice(..., 3)` 精确返回 `2001:db8::1,2001:db8::2,2001:db8::3`：`:...` 惰性字符串列表 `ipv6_network_lazy_first_3_hosts_via_islice_exact_strings_no_materialization`）！
   - **IPv6 的 `hosts()` 起点规则与 IPv4 不同**：IPv6 `/64` 调 `.hosts()` 第一个产出的地址是 **`2001:db8::1`**（跳过了 `2001:db8::` 基地址本身：ipv6_network_hosts_first_yielded_address_exact_string_measure_anycast_rule=2001:db8::1）——因为 IPv6 规范保留子网第一个地址作为子网路由器任播地址（Subnet-Router anycast address），`ipaddress` 的 IPv6 `hosts()` 按规范跳过第一个地址但**没有**广播地址概念所以保留后面的地址直到末尾。所以「IPv6 `hosts()` 数量 = `num_addresses - 1`」（跳首不跳尾，与 IPv4 跳首又跳尾不同）——这也是为什么不建议自己死写 `num_addresses - 2` 公式而要用 `hosts()` 的直接原因！
   - **IPv4 与 IPv6 地址大小比较抛 `TypeError`**：`ip_address('192.168.1.1') < ip_address('::1')` 直接抛出 **`TypeError`**（进阶输出 comparing_IPv4Address_with_IPv6Address_less_than_result_or_error_type=TypeError）——不同 IP 协议版本的地址不能比大小（先把它们混在一个列表里 `.sort()` 如果有混族地址会直接抛 `TypeError` 崩掉！如果确实需要把 v4/v6 地址放一起排序，用排序键 key=lambda ip: (ip.version, int(ip))：先按版本号 4 在 6 前分组、再按同族整数值排，既稳定又不抛错——超实用的排序 key 配方！）。

6. **两个网段汇总利器 `collapse_addresses` 与 `reverse_pointer`**
   - `collapse_addresses`：给可迭代的一组网段对象，把**相邻且同尺寸可以合并成父块**的网段自动折叠合并——传入 `'192.168.1.0/25'` 和 `'192.168.1.128/25'` 两个正好互补的半段，输出列表**只有 1 个元素**，字符串精确为 `'192.168.1.0/24'`（`collapse_addresses_merges_two_adjacent_slash25_into_single_slash24_exact_string=true`）！适合聚合压缩路由表、白名单安全组规则（几千条相邻小规则压成几十条超网规则，减少规则条数配额占用）。注意只有按二进制对齐的相邻同前缀块才会合并（差一个落单 `/32` 不会硬并进 `/24` 把无关地址也包进来，剩余块原样保留并排序输出）。
   - `.reverse_pointer` 属性：IPv4 地址 `'192.168.1.10'` 的反向 DNS PTR 查询域名精确是 **`10.1.168.192.in-addr.arpa`**（`ipv4_reverse_pointer_arpa_string_exact=true`）——字节顺序反转加 `.in-addr.arpa` 后缀（IPv6 则是逆序半字节 nibble 加 `.ip6.arpa`）——自己写 DNS 反向解析查询脚本时不用手拆 IP 反转字符串，`addr.reverse_pointer` 一行生成标准查询名！


## 常见报错与排查对照

使用 `ipaddress` 处理网段与白名单时的常见报错、放大风险与内存陷阱：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析用户填写的网段配置 `ip_network("192.168.1.50/24")` 直接抛 `ValueError: ... has host bits set` | `ip_network` 默认 `strict=True` 要求主机位全零，带主机 IP 号抛错 | 若业务本意是网段则用 `strict=False` 归一化；若本意可能是接口 IP 则改用 `ip_interface()` 保留 `.ip`；若是白名单防放大则先校验是否真为用户确认的网段 |
| 写 IP 白名单校验直接拿字符串 `client_ip.startswith("192.168.1")` 判断前缀，结果 `'192.168.10.5'` 也被误判在 `'192.168.1'` 网段里 | 字符串前缀匹配把点分十进制十进制字符串当普通字符拼，段边界完全不对（1 段前缀撞上 10 段） | 用 `ipaddress.ip_address(client_ip) in ipaddress.ip_network("192.168.1.0/24")` 按真实二进制网络位匹配，跨段误判归零 |
| 对 IPv4 和 IPv6 混合地址列表直接 `.sort()` 报 `TypeError: '<' not supported between instances of ...` | `IPv4Address` 和 `IPv6Address` 不同类型不支持 `<` 比较（本文实测抛 `TypeError`） | 排序加复合键 `key=lambda a: (a.version, int(a))`（先按 IP 版本再按数值排），或排序前先用 `isinstance` 分成 IPv4/IPv6 两个列表 |
| 把 IPv6 默认路由或一个大 `/64` 网段直接 `for ip in net:` 展开扫描或 `list(net)`，程序内存暴涨卡死或 OOM | IPv6 `/64` 有 `2^64` 个地址（约 1844 亿亿个），Python `num_addresses` 用大整数如实表示 | IPv6 网络绝不全量迭代物化；如需抽样检查用 `itertools.islice` 取固定前几个；做存活探测改用已知目标地址清单或被动邻居表读取 |
| 在 IPv4 网段可用主机计算里手写 `num_addresses - 2` 去给 `/31` 或 `/32` 或 IPv6 网段算可用主机数，结果算出负数或差 1 个数 | `/32`（1 个地址）、`/31`（RFC 3021 点对点 2 地址）以及 IPv6（无广播、跳首不跳尾）规则各不相同 | 直接调用标准库 `net.hosts()` 生成器获取可用地址（长度统计 `sum(1 for _ in net.hosts())` 小网段可用，大 IPv6 别计数） |
| 以为 `ipaddress.ip_address(...).is_private == True` 的反面就是公网可路由地址，把链路本地 `169.254.x.x`、保留段当公网放行 | Python 的 `is_private` 与 `is_global` 不是简单互反布尔，特殊用途地址（环回、链路本地、保留段）既非私有也非全球公网 | 做公网准入校验显式同时检查 `ip.is_global` 并按需排除额外特殊属性，或用显式允许的 CIDR 白名单做精确包含判断 |

## 进阶实战：自反 subnet_of 复核、`summarize_address_range` 非对齐区间切分、IPv6 惰性主机与跳首规则、跨族比较 TypeError、scope_id 与 ACL 反掩码

进阶脚本验证：`subnet_of` 在自身、子网、父网三个方向上的精确布尔组合；`summarize_address_range` 对 `'10.0.0.1'` 到 `'10.0.0.4'` 非整段起止区间的最小 CIDR 切分精确结果与单地址退化 `/32`；对 IPv6 `/64` 用 `itertools.islice` 惰性取前 3 个 `hosts()` 地址；IPv6 `hosts()` 第一个产出地址是否为 `::1` 跳过任播基地址；IPv4 与 IPv6 `<` 比较异常类型与跨族 `in` 返回 False；畸形 IP 与超界 `/33` 的异常类型；带 `%12` 作用域 ID 的 IPv6 地址 `.scope_id` 属性；整数 `16909060` 到 `'1.2.3.4'` 转换；`netmask` 与 `hostmask` 反掩码字符串；`with_prefixlen`/`with_netmask`/`with_hostmask` 输出格式；`.packed` 网络序字节属性。

```python
import ipaddress
import itertools

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. subnet_of reflexive check clarified from basic (print exact bool): measure independently clean:
net24 = ipaddress.ip_network('192.168.1.0/24')
net25 = ipaddress.ip_network('192.168.1.128/25')
out('network_subnet_of_itself_and_strictly_larger_network_results_bool', (net24.subnet_of(net24)) and (net25.subnet_of(net24)) and (not net24.subnet_of(net25)))

# 2. summarize_address_range covers arbitrary start/end IP range with minimal CIDR blocks (print exact CIDR strings):
blocks = list(ipaddress.summarize_address_range(ipaddress.ip_address('10.0.0.1'), ipaddress.ip_address('10.0.0.4')))
out('summarize_address_range_10_0_0_1_to_10_0_0_4_exact_cidr_blocks_csv', ','.join(str(b) for b in blocks))
out('summarize_address_range_single_address_start_equals_end_returns_single_slash32_block',
    [str(b) for b in ipaddress.summarize_address_range(ipaddress.ip_address('10.0.0.5'), ipaddress.ip_address('10.0.0.5'))] == ['10.0.0.5/32'])

# 3. IPv6 networks huge count safe lazy iteration with islice (only pull first 3 hosts without OOM):
net6 = ipaddress.ip_network('2001:db8::/64')
first3_hosts = [str(h) for h in itertools.islice(net6.hosts(), 3)]
out('ipv6_network_lazy_first_3_hosts_via_islice_exact_strings_no_materialization', ','.join(first3_hosts))

# 4. IPv6 hosts() subtle behavior: does IPv6 .hosts() include or exclude Subnet-Router anycast (first address)? Measure exact first yielded host!
first_host6 = str(next(net6.hosts()))
out('ipv6_network_hosts_first_yielded_address_exact_string_measure_anycast_rule', first_host6)

# 5. IPv4 vs IPv6 mixing comparison and type errors:
mix_err = 'no_error'
try:
    _ = ipaddress.ip_address('192.168.1.1') < ipaddress.ip_address('::1')
    mix_err = 'compared_no_error'
except Exception as e:
    mix_err = type(e).__name__
out('comparing_IPv4Address_with_IPv6Address_less_than_result_or_error_type', mix_err)
mix_net_contains = ipaddress.ip_address('::1') in ipaddress.ip_network('192.168.1.0/24')
out('ipv6_address_membership_test_in_ipv4_network_returns_false_not_error_bool', mix_net_contains is False)

# 6. Invalid address / prefix string error types: ValueError for malformed IP, Netmask value >32, IPv6 zone scope IDs support:
for fn in (lambda: ipaddress.ip_address('999.1.1.1'), lambda: ipaddress.ip_network('10.0.0.0/33')):
    pass
errs = []
for fn in (lambda: ipaddress.ip_address('999.1.1.1'), lambda: ipaddress.ip_network('10.0.0.0/33')):
    try:
        fn(); errs.append('no_error')
    except Exception as e:
        errs.append(type(e).__name__)
out('malformed_ip_address_and_out_of_range_prefixlen_error_types_csv', ','.join(errs))

# 7. IPv6 scope_id (zone index like fe80::1%eth0 or %12) support in IPv6Address:
scoped = ipaddress.ip_address('fe80::1%12')
out('ipv6_scoped_zone_id_address_scope_id_attribute_and_version', scoped.scope_id == '12' and scoped.version == 6)

# 8. Integer conversion from 32-bit integer back to IPv4Address and bit length property:
ip_from_int = ipaddress.ip_address(16909060)
out('ipv4_address_from_int_16909060_roundtrip_str_and_version', str(ip_from_int) == '1.2.3.4' and ip_from_int.version == 4)

# 9. netmask vs hostmask inverses (wildcard mask used in ACLs):
net_acl = ipaddress.ip_network('10.10.0.0/16')
out('network_netmask_255_255_0_0_and_hostmask_wildcard_0_0_255_255_exact_strings',
    str(net_acl.netmask) == '255.255.0.0' and str(net_acl.hostmask) == '0.0.255.255')

# 10. with_prefixlen, with_netmask, with_hostmask string representations:
out('network_string_conversions_with_prefixlen_with_netmask_with_hostmask_exact',
    net_acl.with_prefixlen == '10.10.0.0/16' and net_acl.with_netmask == '10.10.0.0/255.255.0.0' and net_acl.with_hostmask == '10.10.0.0/0.0.255.255')

# 11. Cross-version prefixlen alternative: IPv4 address compressed binary string representation via packed bytes:
out('IPv4Address_packed_property_returns_exact_4_network_order_bytes', ipaddress.ip_address('1.2.3.4').packed == b'\x01\x02\x03\x04' and len(ipaddress.ip_address('2001:db8::1').packed) == 16)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
network_subnet_of_itself_and_strictly_larger_network_results_bool=true
summarize_address_range_10_0_0_1_to_10_0_0_4_exact_cidr_blocks_csv=10.0.0.1/32,10.0.0.2/31,10.0.0.4/32
summarize_address_range_single_address_start_equals_end_returns_single_slash32_block=true
ipv6_network_lazy_first_3_hosts_via_islice_exact_strings_no_materialization=2001:db8::1,2001:db8::2,2001:db8::3
ipv6_network_hosts_first_yielded_address_exact_string_measure_anycast_rule=2001:db8::1
comparing_IPv4Address_with_IPv6Address_less_than_result_or_error_type=TypeError
ipv6_address_membership_test_in_ipv4_network_returns_false_not_error_bool=true
malformed_ip_address_and_out_of_range_prefixlen_error_types_csv=ValueError,ValueError
ipv6_scoped_zone_id_address_scope_id_attribute_and_version=true
ipv4_address_from_int_16909060_roundtrip_str_and_version=true
network_netmask_255_255_0_0_and_hostmask_wildcard_0_0_255_255_exact_strings=true
network_string_conversions_with_prefixlen_with_netmask_with_hostmask_exact=true
IPv4Address_packed_property_returns_exact_4_network_order_bytes=true
```


进阶 13 行输出全部是明确通过的布尔或精确值字符串，把基础篇没细说的底层边界再补齐一遍：

1. **自反与子集关系复核（两组 true 彻底锁死方向感）**：`network_subnet_of_itself_and_strictly_larger_network_results_bool=true` 验证了三元合取：`net24.subnet_of(net24)` 为 True（自身是自己的子网）、`net25.subnet_of(net24)` 为 True（小子网在大父网里）、`net24.subnet_of(net25)` 为 False（大父网不在小子网里）！加上基础部分 network_self_subnet_of_and_self_supernet_of_exact_bool_csv=True,True，可以放心记：
   - `A.subnet_of(B)` 读作「**A 是否落在 B 内部（或等于 B）**」（A 范围 ≤ B 范围）；
   - `A.supernet_of(B)` 读作「**A 是否包住 B（或等于 B）**」（A 范围 ≥ B 范围）；
   - `A.overlaps(B)` 是双向对称的「有无交集」（A 包含 B、B 包含 A 或部分交叉重叠都为 True）；
   - 严格真子集判断用 `A != B and A.subnet_of(B)`——云厂商安全组 CIDR 包含关系校验、路由汇总合法性检查直接用这三件套就不会把父子关系写反！

2. **`summarize_address_range` 二进制边界对齐切分（精确的 3 段 CSV 输出）**：给起始地址 `'10.0.0.1'`、结束地址 `'10.0.0.4'` 调用 `ipaddress.summarize_address_range(start, end)`，产出的最小 CIDR 块列表转字符串逗号拼接精确等于 **`10.0.0.1/32,10.0.0.2/31,10.0.0.4/32`**（`summarize_address_range_10_0_0_1_to_10_0_0_4_exact_cidr_blocks_csv=10.0.0.1/32,10.0.0.2/31,10.0.0.4/32`）！
   为什么是这 3 段而不是一段？理解二进制对齐一看就服：
   - `10.0.0.1` 是奇数末位（二进制 `...0001`），一个大小为 2 或更大的 CIDR 块的网络地址末位必须是偶数（块大小倍数对齐），所以起点 `.1` 只能先单独成一块 **`10.0.0.1/32`**（1 个地址）；
   - 消耗掉 `.1` 之后下一个待覆盖地址是 `.2`（偶数，2 对齐）：可以尝试放 `/31` 块（2 个地址：`.2` 和 `.3`）——块大小 2 要求起始地址是 2 的倍数，`.2` 恰好满足，所以合成一块 **`10.0.0.2/31`**；
   - 剩下最后一个地址 `.4` 落单，单独成一块 **`10.0.0.4/32`**！
   三块地址集合合起来**精确等于 `{.1, .2, .3, .4}`，一个区间外的 `.0` 或 `.5` 都没被误包进来**！这就是「CIDR 块边界必须按块大小二进制对齐」的最直观展示。对比 `collapse_addresses`：collapse 接收一堆已存在的 CIDR 网段做合并；而 `summarize_address_range` 接收的是**任意两个起止 IP 端点**（闭区间含首尾两个地址）帮你从零切出最优 CIDR 覆盖——防火墙「允许 IP 段 10.0.0.1-10.0.0.4」转安全组 CIDR 规则时用它最精确！当起点等于终点时退化为单个 `/32` 块：实测 start=end='10.0.0.5' 返回列表精确等于 `['10.0.0.5/32']`（`summarize_address_range_single_address_start_equals_end_returns_single_slash32_block=true`）。如果传 `start > end`（起点比终点还大）会抛 `ValueError` 报错（区间颠倒保护，使用前确保起止顺序正确）。

3. **IPv6 惰性主机与 `.hosts()` 起点精确值**：
   - 对 `2001:db8::/64` 用 `itertools.islice(net6.hosts(), 3)` 只取前 3 个可用主机字符串，逗号拼接精确为 **`2001:db8::1,2001:db8::2,2001:db8::3`**（`ipv6_network_lazy_first_3_hosts_via_islice_exact_strings_no_materialization` 输出值就是这三段字符串）——生成器惰性计算，只算前 3 个地址就停，绝不碰后面剩下的 2^64 个地址！
   - 第一个 `hosts()` 产出地址精确是 **`2001:db8::1`**（`ipv6_network_hosts_first_yielded_address_exact_string_measure_anycast_rule=2001:db8::1`）——再次确认 IPv6 的 `hosts()` 跳过 `::` 子网基地址（保留作 Subnet-Router 任播地址）从 `::1` 开始给主机地址，跟 IPv4 跳过 `网络地址` 从 `.1` 开始（在 `/24` 里 .1 也是跳过 `.0` 后的第一个）形式一致，但尾部规则不同（IPv6 无广播地址所以最后一个地址 `...ffff` 也在 hosts 里）。做 IPv6 网关地址惯例分配时很多人习惯把网关设在 `::1`——注意 `::1` 正好是 `hosts()` 给的第一个主机地址，跟自动分配地址池规划不冲突。

4. **类型错误与跨族容错对比（两条输出互补）**：
   - 大小比较 `ip_address('192.168.1.1') < ip_address('::1')` 抛 **`TypeError`**（`comparing_IPv4Address_with_IPv6Address_less_than_result_or_error_type=TypeError`）——`IPv4Address` 和 `IPv6Address` 实现 `__lt__` 时会检查对方类型，不同族直接抛 `TypeError` 拒绝比大小（相等 `==` 比较不同族则返回 `False` 不抛错——`==` 判等容忍跨族，`>`/`<` 排序不容忍）。
   - 而成员包含 `'::1' in ip_network('192.168.1.0/24')` 返回 **`False`**（不抛错，`ipv6_address_membership_test_in_ipv4_network_returns_false_not_error_bool=true`）——所以 `in` 判断跨族宽容、`sort` 排序跨族严格，分清这两个差异在双栈混合数据管道里少踩大坑。

5. **输入校验异常类型、IPv6 `scope_id` 与网络序字节**：
   - 非法地址 `'999.1.1.1'`（段值超过 255）和超范围前缀 `'10.0.0.0/33'`（IPv4 前缀最大 32）都抛出 **`ValueError`**——精确 CSV 值 `malformed_ip_address_and_out_of_range_prefixlen_error_types_csv=ValueError,ValueError`！所以用 `try: ipaddress.ip_address(s) except ValueError:` 做用户输入 IP 合法性校验是 Python 标准惯用法（捕获 `ValueError` 一类异常即可覆盖格式错、超界、非法前缀各类输入错误）。
   - IPv6 带区域作用域 ID 的地址（链路本地地址常带网卡 zone 后缀，如 `'fe80::1%12'`）：`ipaddress.ip_address` 支持解析 `%scope` 部分并保存在 **`.scope_id`** 属性上——实测 `'fe80::1%12'` 的 `.scope_id` 字符串为 `'12'` 且 `.version` 为 6（`ipv6_scoped_zone_id_address_scope_id_attribute_and_version=true`）！注意带 scope 的地址在 `.packed` 序列化为原始 16 字节时只打包地址位不含 `%scope` 字符串部分，跨接口路由链路本地地址时必须自己保留好网卡接口索引信息。

6. **掩码/反掩码格式串与 `.packed` 网络序字节（网络设备 ACL 配置直接对接）**
   - 对 `'10.10.0.0/16'` 网络：`.netmask` 是 `'255.255.0.0'`（子网掩码，网络位全 1），而 **`.hostmask`** 是它的按位取反 `'0.0.255.255'`（主机位全 1，Cisco 等网络设备 ACL 里叫 **wildcard mask 通配反掩码**：ACL 里写 `permit ip 10.10.0.0 0.0.255.255 any` 里的第二个地址参数就是 `hostmask` 不是 `netmask`！写网络设备配置生成器把 `netmask` 误填进 wildcard 位置会导致只匹配网络位 0 的奇葩反向规则——记住 `netmask` 正掩码、`hostmask` 反掩码/通配符掩码！），两值精确匹配（`network_netmask_255_255_0_0_and_hostmask_wildcard_0_0_255_255_exact_strings=true`）。
   - 三种字符串输出属性实测全部精确命中（`network_string_conversions_with_prefixlen_with_netmask_with_hostmask_exact=true`）：
     - `net.with_prefixlen` → `'10.10.0.0/16'`（标准前缀数字写法）；
     - `net.with_netmask` → `'10.10.0.0/255.255.0.0'`（用点分十进制子网掩码代替前缀数字的写法，某些老设备配置/路由表接口吃这种格式）；
     - `net.with_hostmask` → `'10.10.0.0/0.0.255.255'`（用通配反掩码表示的写法）。
     一行属性就能在不同设备的 CIDR/掩码表示格式之间切换，不用自己手工格式化 `f'{net.network_address}/{net.netmask}'`。
   - `.packed` 属性返回 IP 地址的**原始网络字节序 bytes**：IPv4 `'1.2.3.4'` 的 `.packed` 精确等于 `b'\x01\x02\x03\x04'`（4 字节），IPv6 `'2001:db8::1'` 的 `.packed` 长度精确为 16 字节——合并断言通过（`IPv4Address_packed_property_returns_exact_4_network_order_bytes=true`）！反过来从二进制 socket 包或二进制文件里读到一个 4 字节或 16 字节切片想变成可读 IP 地址字符串，直接 `str(ipaddress.ip_address(raw_bytes_4_or_16))`——`ip_address()` 也接受 `bytes` 参数自动按 4 字节识别 IPv4、16 字节识别 IPv6！这比手动切片 `int.from_bytes` 再拼点分十进制省几十行代码，写数据包解析器（例如前面学过的 `struct` 解析完 IP 头后直接喂 `bytes` 给 `ip_address`）无缝衔接。


## 注意事项与适用边界

- `ipaddress` 模块做**纯数学与语法计算**（不查询 DNS 域名解析）：传入域名 `'example.com'` 给 `ip_address()` 会直接抛 `ValueError` 而不是去 DNS 查它的 IP；需要先把域名解析成 IP 时用 `socket.getaddrinfo(domain, None)` 或 PowerShell `Resolve-DnsName` 再喂给 `ipaddress`，解析结果注意同时处理 IPv4 与 IPv6 地址族。
- `is_private` 属性基于 Python 标准库内置的特殊用途地址注册表（IANA IPv4/IPv6 Special-Purpose Address Registry）判断，**大版本 Python 更新会同步修订部分特殊网段属性**（例如 CGNAT 共享地址空间 `100.64.0.0/10`、文档保留段 `192.0.2.0/24` 等在不同 Python 小版本的 `is_private`/`is_global` 判定上曾有精确调整）——如果业务策略对某个特殊网段的公私属性高度敏感，**显式用 `ip in ip_network('你的网段')` 白名单判断最稳定可控**，不要隐式依赖属性随 Python 版本漂移的语义。
- 在高度安全敏感的白名单场景里慎用 `strict=False`：用户本想限制一个单 IP 却多写了 `/24`（或写错掩码位数如把 `/32` 写成 `/24`），`strict=False` 会静默把范围扩大到整个网段——严格模式下默认 `strict=True` 报错暴露配置笔误反而更安全，除非你确定用户输入的意图就是「按该网段掩码归一化」。
- 对包含 IPv6 zone index（如 `'fe80::1%12'`）的地址做哈希、比较或转字符串后与其他不带 zone 的同地址比较时留意等价性规则：`.scope_id` 是地址语义的一部分（带不同 `%1` 和 `%2` 的同链路地址作用域不同），解析二进制 `.packed` 字节不会保留 scope 信息，跨网络接口转发时 scope 必须作为单独的接口索引参数传递。

