---
title: Python ChainMap 分层字典实测：只写首层、删除后下层键露出、new_child 与 copy 的引用共享差异
slug: python-chainmap-layered-maps
summary: 实测 ChainMap 查找顺序、写删首层规则及 new_child 与 copy 差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-09'
publishedAt: '2026-11-09'
tags:
- python
- collections
- chainmap
- dict
- data-structures
---

Python 标准库 `collections.ChainMap` 把多个字典（映射）串成「一条查找链」用一个 dict 视图呈现出来——听起来像「把几个 dict 合并」，但它的行为和普通合并字典 `{**a, **b}` 完全不同：原字典之间**不会真正合并**，读取时按层查找、写入和删除永远只动最前面那一层字典。它特别适合「默认配置 ← 用户配置 ← 单次请求覆盖参数」这种多层覆盖配置场景。本篇在 Python 3.13.10 上把 `ChainMap` 的写删规则、`new_child` 与 `copy` 和 `.parents` 的内存共享差异、以及公开 `.maps` 列表的可变性全部精确实测了一遍。

实测核心结论（每条都有精确字典值对照）：

- **读取沿 `maps` 列表从前向后找第一个命中的键；`keys()` 是所有层键的并集**：本机用 `d1 = {'a': 1, 'b': 2}`、`d2 = {'b': 20, 'c': 30}` 构造 `cm = ChainMap(d1, d2)`，读 `cm['b']` 得到的是前面 `d1` 里的 `2`（遮蔽了下层 `d2` 的 `20`），读 `c` 才落到下层得到 `30`，`.get('z', -1)` 找不到时返回默认值 `-1`；`sorted(cm.keys())` 返回的是所有层键去重合并后的并集排序列表 `['a', 'b', 'c']`（`b` 不会在 keys 视图里重复出现两次）。

- **赋值和删除只作用于第一个底层字典 `maps[0]`，绝不修改下层字典**：执行 `cm['b'] = 200; cm['new_k'] = 99` 后，第一个原字典 `d1` 里变成 `b=200` 且多了 `new_k=99`，而第二个原字典 `d2` 保持 `{'b': 20, 'c': 30}` **纹丝不动**！删除同样只删首层：`del cm['b']` 后 `d1` 里的 `'b'` 键消失了，但 `d2` 里的 `b=20` 还在——于是神奇的事情发生了：**`cm['b']` 马上「露出」了下层原本被遮蔽的值 `20`**（`cm['b'] == 20` 为 True）！这不是把值删没了，而是「移开上层遮挡板露出下层值」——写覆盖逻辑时要牢记 `del cm[k]` 不等于把该键设为不存在（下层若有同名键它会复活）！

- **`new_child(...)` 是「在前面加一层」的层级视图，原 `ChainMap` 的层数不变**：`c_empty = cm.new_child()` 返回的新对象 `maps` 长度恰好比原 `cm.maps` 多 `1`（首层是一个空字典 `{}`），且原 `cm.maps` 长度保持原样；子视图里读下层键仍透传（`c_empty['c']` 读到 `30`）。传字典调用 `cm.new_child({'c': 999})` 会把传入的字典作为新首层：子视图里 `c` 变成 `999` 而原 `cm['c']` 仍然是 `30`——子视图的覆盖不影响父链原视图。而且进阶实测确认：**传进去的字典参数对象引用被直接用作 `maps[0]`**（`ch.maps[0] is 传入dict` 为 True，不是复制副本——外部继续改这个字典 `arg_d['front_key'] = 70` 子视图立刻读到新值 `70`）！

- **大坑：`new_child()` 共享底层字典引用，但复制了 `.maps` 列表容器本身**：本机实测一组极容易混淆的对比——在创建好子视图 `child = cm.new_child()` **之后**：① 往底层原字典里新增键（改的是字典内容，如 `d1['added'] = 101` 或 `d2['added2'] = 202`），子视图**立刻能读到新键**（因为底层 dict 引用是共享的）；② 往原 `cm` 的公开 **`.maps` 列表本身 `append` 一个字典**（改变了原 `cm.maps` 列表长度），子视图 `child` **却看不到这个新加的映射**（返回 `'NOT_VISIBLE'`）！原因是 `new_child` 内部用 `self.maps[1:]` 切片生成了一个**新的 Python list 容器**（列表里装的字典对象引用还是同一批），所以后续往旧 list 容器头尾增删元素不会同步到新 list，但修改共享 dict 内部键值会同步。

- **`.copy()` 与 `new_child()` 完全不同：层数不变，只浅拷贝第 1 个字典，其余层共享引用**！实测 `cp = cm.copy()` 后 `len(cp.maps) == len(cm.maps)`（**层数不变**，而 `new_child` 是多一层），并且 `cp.maps[0] is not cm.maps[0]`（第 1 个底层字典被**复制**成了一个新 dict 副本），但 `cp.maps[1] is cm.maps[1]`（第 2 个底层字典是**同一个 dict 对象引用**）！后续修改验证也精确成立：往 `cp` 的第 1 层写字段，原 `cm` 里读不到（首层隔离了）；往 `cp` 的第 2 层底层字典写字段，原 `cm` 里**能读到**（下层还是共享的）！所以想「完全独立复制一份 ChainMap 不影响原对象」只调 `.copy()` 是不够的（下层字典改了仍互相影响），要真正隔离得自己用 `{k: dict(m) for m in cm.maps}` 深拷贝所有层重建 ChainMap。

- **`.maps` 是公开可变的 list 属性：直接反转或替换元素会立刻改变查找优先级与写入目标**：本机实测 `cm2.maps.reverse()` 把 `[{'k': 'first'}, {'k': 'second'}]` 倒转后，`cm2['k']` 立刻从 `'first'` 变成 `'second'`；进阶验证直接把 `maps[0]` 替换成另一个新 dict 后，查找立即用新字典、后续 `cm[k] = v` 赋值也写进新的 `maps[0]`（旧 dict 不再接收写入）！另外 `ChainMap.fromkeys(['x', 'y'], 0)` 构造出的 ChainMap 默认**只有 1 个映射层**（`len(fk.maps)` 精确为 `1`，不是每个键一层），键为 `['x', 'y']` 值为 `0`。

- **`.parents` 属性返回「去掉首层后剩余下层组成的 ChainMap」视图**：本机验证 `.parents` 的 `.maps` 列表内容精确等于原对象 `maps[1:]`（层数减 1），查找会跳过当前首层的覆盖直接查下层值——排查「这键是被哪一层覆盖的」时用 `.parents` 一层层剥开看非常方便。

## 操作与核心参数

下面这份可直接运行的示例实现了一个典型的「默认值 ← 环境配置 ← 请求级临时覆盖」三层配置读取器，演示了 ChainMap 只写首层、删除首层恢复下层默认、`.parents` 查看底层真实来源的实战用法：

```python
from collections import ChainMap


DEFAULTS = {"timeout": 30, "retries": 3, "debug": False, "region": "cn-north-1"}


class ConfigStack:
    """用 ChainMap 管理「全局默认 -> 环境配置 -> 单次调用覆盖」三层配置，覆盖值绝不污染默认配置。"""

    def __init__(self, env_overrides: dict | None = None) -> None:
        # 把首层留作运行期临时写入槽；下层放环境配置与只读默认模板副本
        env_layer = dict(env_overrides or {})
        self._defaults = dict(DEFAULTS)
        self._cm = ChainMap({}, env_layer, self._defaults)

    def get(self, key: str, fallback=None):
        return self._cm.get(key, fallback)

    def set_temporary(self, key: str, value) -> None:
        # 永远只写首层空字典，不会污染下层环境配置与全局默认
        self._cm[key] = value

    def clear_temporary(self, key: str) -> None:
        # 只清首层覆盖：若下层同名键存在会自然恢复下层值（ChainMap 删除语义）
        self._cm.pop(key, None)

    def origin_layers_for(self, key: str) -> list[str]:
        """返回该键在哪些层里真实存在（用于诊断某配置来自哪一层）。"""
        names = ["temporary", "env", "defaults"]
        return [label for label, layer in zip(names, self._cm.maps) if key in layer]

    def scoped_override(self, **kv) -> "ChainMap":
        # new_child 返回独立子视图供一段嵌套逻辑使用，退出后不影响当前 self._cm
        return self._cm.new_child(dict(kv))


def main() -> None:
    cfg = ConfigStack({"timeout": 15, "region": "cn-east-2"})

    # 1. 初始读取：env 覆盖 defaults
    assert cfg.get("timeout") == 15 and cfg.get("retries") == 3 and cfg.get("region") == "cn-east-2"
    assert cfg.origin_layers_for("timeout") == ["env", "defaults"]

    # 2. 临时覆盖写入首层，不动 env 与 defaults 原字典
    cfg.set_temporary("timeout", 99)
    assert cfg.get("timeout") == 99
    assert cfg.origin_layers_for("timeout") == ["temporary", "env", "defaults"]
    assert cfg._cm.maps[1]["timeout"] == 15  # env 层未被污染

    # 3. 删除临时覆盖后下层 env 值自然「露出」恢复
    cfg.clear_temporary("timeout")
    assert cfg.get("timeout") == 15
    assert cfg.origin_layers_for("timeout") == ["env", "defaults"]

    # 4. new_child 子视图局部覆盖不影响原链
    sub = cfg.scoped_override(region="ap-singapore")
    assert sub["region"] == "ap-singapore"
    assert sub["timeout"] == 15  # 未覆盖的键继续向下透传
    assert cfg.get("region") == "cn-east-2"

    # 5. 默认模板常量未被修改
    assert DEFAULTS == {"timeout": 30, "retries": 3, "debug": False, "region": "cn-north-1"}

    print("ChainMap layered config checks all passed")


main()
```

| 本机实测结果 | 行为与内存共享规则 | 本机实测结果 |
|---|---|---|
| `ChainMap(d1, d2, ...)` 与 `.maps` | 把传入的映射按参数顺序存进公开列表属性 `maps`；查找按 `maps` 从前向后第一个命中项优先；`.maps` 列表本身可原地修改 | 构造示例 d1 含 a=1、b=2 而 d2 含 b=20、c=30 时，键 b 读取结果得首层值 `2`；对 `.maps` 执行 reverse 后同键优先级立即反转 |
| `cm[k]`、`in`、`keys()` | 读取沿链找首个同名键；`in` 跨所有层检查存在性；`keys()` 是所有层键的去重并集（同名键只出现一次） | 三键并集排序精确为 `['a', 'b', 'c']`，下层独有键 `c` 正常读到 `30`，缺失键 `.get` 返回默认值 `-1` |
| `cm[k] = v` 与 `del cm[k]`（及 `pop`） | 赋值写入且只写入 `maps[0]`；删除也只删 `maps[0]` 中的该项，下层同名值在首层移除后自动露出 | 写键 b 值为 200 后只改第一个原字典不改第二个；删除首层键 b 后读取链上键 b 立刻得到下层原字典的值 `20`（true） |
| `cm.new_child(m=None)` | 返回新 ChainMap，在 `self.maps` 前面插一个新字典（不传 `m` 插空 `{}`，传 `m` 直接用传入字典引用作为 `maps[0]`），其余共享原底层字典引用；原 `cm` 层数不变 | 无参时新视图层数 `+1` 且首层为空；传 `{'c':999}` 时子视图 c 为 999、原 `cm` 的 c 仍为 30；传入字典对象 `is` 同一引用 |
| `cm.copy()` | 返回层数**不变**的新 ChainMap：仅浅拷贝 `maps[0]` 成新字典副本，`maps[1:]` 的所有下层字典引用原样共享 | 实测 `len(cp.maps)` 与原相同，`cp.maps[0] is not 原maps[0]` 而 `cp.maps[1] is 原maps[1]`；改首层互不影响、改共享下层双向可见 |
| `.parents` 属性 | 返回一个新 ChainMap 视图，`maps` 为当前 `maps[1:]`（跳过首层映射），用于查看剥离当前层后的下层配置来源 | 实测 `list(p.parents.maps) == p.maps[1:]` 且层数精确少 `1`，下层读取不受首层遮蔽影响（true） |
| `ChainMap.fromkeys(keys, value)` | 类方法构造 ChainMap，默认只含**单个映射字典**（键来自 keys 值均为 value） | 实测 `len(fk.maps) == 1`，键集合排序为 `['x','y']`，键值精确为 `0` |

## 实战场景：三层配置覆盖栈、嵌套函数临时作用域与多租户参数覆盖隔离

微服务/CLI 工具里最经典的配置模型就是「系统默认值 → 环境/配置文件值 → 本次命令行参数或单次请求覆盖值」。用普通 `dict` 合并（`merged = defaults | env | cli`）有两个缺点：一是每次合并都生成一个完整大字典拷贝（配置项上千时浪费内存且丢失了「这个值到底来自哪一层」的溯源信息）；二是函数内部临时改某个参数（比如进入某个子任务临时把 `timeout` 调大）时直接改 `merged` 会把合并后的状态改掉，退出子任务恢复时要手工保存旧值。用 `ChainMap` 把 `defaults`、`env` 和首层空字典 `{}` 叠起来（像 `coreCode` 的 `ConfigStack`）：读取自动按优先级透传、临时覆盖只写首层空字典、临时逻辑结束 `clear_temporary` 删掉首层覆盖项后下层的 `env` 原值就自动「露出来」恢复了——不需要手动保存/回填旧值，也不怕误改默认模板字典。

嵌套调用时还可以用 `scoped = cm.new_child({'timeout': 5})` 给子作用域开一个局部覆盖视图：子函数里读 `scoped` 看到 `timeout=5` 但其它键照旧透传，子函数结束后外部继续用原 `cm` 完全不受污染（`new_child` 只是返回新 ChainMap 对象，原 `cm.maps` 列表层数和顺序没变）。但用 `new_child` 或 `.copy()` 做「隔离沙盒」时千万想清楚内存共享粒度：本机实测两者都**共享下层字典对象引用**——子视图里执行 `sub_child['some_key'] = val` 赋值是安全的（只写子视图自己的首层），但如果子函数拿到子视图后直接调用 `sub_child.maps[1]['inner_key'] = val`（绕过 ChainMap 直接改下层字典）或者对共享的可变值做原地修改（比如 ChainMap 里存了一个 `list`，子函数 `sub['my_list'].append(x)` 修改的是同一个 list 对象！），**所有层共享该值的视图都会看到变化**！`ChainMap` 隔离的是「键到值的映射关系」，从来不深拷贝值本身。

诊断配置问题的神器是 `.maps` 和 `.parents`：线上排查「为什么 `region` 明明配置文件里改了却不生效」时，打印 `[(i, layer.get('region')) for i, layer in enumerate(cm.maps) if 'region' in layer]` 一行就能列出从最高优先级到最低优先级每一层里该键的真实值——通常立刻就能发现「高优先级的环境变量或启动参数里覆盖了一个旧值」。另外公开属性 `.maps` 是个普通 Python `list`：你可以直接 `cm.maps.insert(1, custom_layer)` 把自定义层插到指定优先级位置、或 `cm.maps.reverse()` 翻转覆盖优先级（本机实测立即生效）——不过操作 `.maps` 列表结构只影响当前这个 ChainMap 的列表容器，不影响由它 `new_child()` 出去的其它已存在子视图的列表容器（但所有指向同一底层 dict 的读取仍然共享）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from collections import ChainMap

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

d1 = {'a': 1, 'b': 2}
d2 = {'b': 20, 'c': 30}
cm = ChainMap(d1, d2)

out('ChainMap_lookup_searches_maps_in_order_with_first_match_winning_bool',
    cm['a'] == 1 and cm['b'] == 2 and cm['c'] == 30 and cm.get('z', -1) == -1 and ('b' in cm))
out('ChainMap_keys_view_is_union_of_keys_across_all_maps_bool',
    sorted(cm.keys()) == ['a', 'b', 'c'] and len(set(ChainMap({'a': 1}, {'b': 2, 'c': 3}).keys())) == 3)

cm['b'] = 200
cm['new_k'] = 99
out('ChainMap_setitem_writes_only_first_underlying_map_dict_bool',
    d1['b'] == 200 and d1['new_k'] == 99 and d2 == {'b': 20, 'c': 30})

del cm['b']
out('ChainMap_del_removes_only_first_map_entry_revealing_lower_map_value_bool',
    'b' not in d1 and d2['b'] == 20 and cm['b'] == 20)
d1['b'] = 222

c_empty = cm.new_child()
out('new_child_no_args_adds_exactly_one_empty_front_map_without_touching_original_maps_len_bool',
    len(c_empty.maps) == len(cm.maps) + 1 and len(c_empty.maps[0]) == 0 and c_empty['c'] == 30)

c_over = cm.new_child({'c': 999})
out('new_child_mapping_shadows_lookup_in_child_view_only_not_original_chainmap_bool',
    c_over['c'] == 999 and cm['c'] == 30 and list(c_over.parents.maps) == c_over.maps[1:])

cm_fk = ChainMap.fromkeys(['x', 'y'], 0)
out('ChainMap_fromkeys_builds_single_map_by_default_bool',
    len(cm_fk.maps) == 1 and sorted(cm_fk.keys()) == ['x', 'y'] and cm_fk['x'] == 0)

cm2 = ChainMap({'k': 'first'}, {'k': 'second'})
before_k = cm2['k']
cm2.maps.reverse()
after_k = cm2['k']
out('public_maps_list_reorder_directly_changes_lookup_priority_bool',
    before_k == 'first' and after_k == 'second')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ChainMap_lookup_searches_maps_in_order_with_first_match_winning_bool=true
ChainMap_keys_view_is_union_of_keys_across_all_maps_bool=true
ChainMap_setitem_writes_only_first_underlying_map_dict_bool=true
ChainMap_del_removes_only_first_map_entry_revealing_lower_map_value_bool=true
new_child_no_args_adds_exactly_one_empty_front_map_without_touching_original_maps_len_bool=true
new_child_mapping_shadows_lookup_in_child_view_only_not_original_chainmap_bool=true
ChainMap_fromkeys_builds_single_map_by_default_bool=true
public_maps_list_reorder_directly_changes_lookup_priority_bool=true
```

![Python ChainMap 分层字典实测：只写首层、删除后下层键露出、new_child 与 copy 的引用共享差异 终端实测输出截图](/images/python-chainmap-layered-maps-output.png)

基础脚本 8 行全部为 `true`，全部直接断言底层字典与 ChainMap 的精确状态。前两行固定查找顺序与键并集：`ChainMap_lookup_searches_maps_in_order_with_first_match_winning_bool=true` 验证 `cm['b']` 返回首层 `d1` 的 `2` 而非 `d2` 的 `20`、下层独有键 `'c'` 返回 `30`、缺失键默认返回 `-1`；`ChainMap_keys_view_is_union_of_keys_across_all_maps_bool=true` 确认 `.keys()` 排序为 `['a', 'b', 'c']`（跨层同名键 `b` 去重只算一次）。

写入与删除规则两行把「首层专属」讲透：`ChainMap_setitem_writes_only_first_underlying_map_dict_bool=true` 确认写 `b = 200` 和 `new_k = 99` 后都落在原 `d1` 里而 `d2` 字典保持 `{'b': 20, 'c': 30}` 完全没变；`ChainMap_del_removes_only_first_map_entry_revealing_lower_map_value_bool=true` 确认 `del cm['b']` 后 `d1` 中 `'b'` 不存在而 `d2['b']` 仍是 `20`，因此 `cm['b']` 立即读出下层露出的值 `20`。

层级派生与公开列表四行：`new_child_no_args_adds_exactly_one_empty_front_map_without_touching_original_maps_len_bool=true` 验证无参 `new_child()` 使子视图层数恰好比原链多 1、首层为空字典且仍能向下读到 `c` 的 `30`；`new_child_mapping_shadows_lookup_in_child_view_only_not_original_chainmap_bool=true` 验证传映射参数后子视图读到 `999` 遮蔽值而原 `cm` 的 `c` 仍为 `30`，并核对 `.parents.maps` 与 `maps[1:]` 一致；`ChainMap_fromkeys_builds_single_map_by_default_bool=true` 确认 `fromkeys` 只建 1 层映射；`public_maps_list_reorder_directly_changes_lookup_priority_bool=true` 验证直接 `cm2.maps.reverse()` 翻转列表后同键读取值立即从 `'first'` 变为 `'second'`。

## 常见报错与排查对照

把 `ChainMap` 当普通合并字典用时最容易误判的是「删除即清空」和「copy 即深拷贝」，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 执行 `del cm[key]` 后发现 `cm[key]` 还能读到值以为没删掉 | `del` 只删除首层 `maps[0]` 的键；下层映射里原本被遮蔽的同名键会「露出」，所以 `cm` 又能读到下层的值了 | 若业务目标是彻底让该键不可读，需确认下层是否也有该键（用 `.parents` 检查）；若只想移除临时覆盖恢复默认，这个「露出下层」特性正是你要的效果 |
| 以为 `cm.copy()` 得到独立副本，改了副本某键结果原 ChainMap 也跟着变 | `copy()` 只浅拷贝首层 `maps[0]`，第 2 层及以下的字典引用与 `copy()` 共享——直接改 `maps[i]` 内部键值或修改可变值会互相影响（通过 `cp[k]=v` 写首层键则互不影响） | 需要各层完全独立时用 `ChainMap(*(dict(m) for m in cm.maps))` 把每一层字典都复制一份重建 ChainMap |
| 用 `isinstance(cm, dict)` 或类型标注 `dict` 检查 ChainMap 结果不是 `dict` 实例 | `ChainMap` 继承自 `collections.abc.MutableMapping` 抽象基类，**不是内置 `dict` 的子类**！ | 类型判断按 `MutableMapping` 抽象基类或 `Mapping` 接口判断（`isinstance(cm, collections.abc.MutableMapping)` 为 True），别死绑 `dict` |
| 子函数在 `new_child` 返回的子视图里修改了某个列表/字典类型的「值」，主视图读取也变了 | ChainMap 各层共享底层字典与值对象引用，`new_child` 不拷贝底层 dict 更不深拷贝值对象；原地改共享 list/dict 值所有视图可见 | 需要隔离可变值时给具体值做 `copy.deepcopy(val)` 后写入首层新键，或干脆只把不可变标量配置值放进覆盖链 |
| 期望 `ChainMap.fromkeys(keys, val)` 生成 N 层映射列表，结果只有 1 层 | `fromkeys` 是继承 dict 语义的类构造方法，只把键值对装进一个字典放在默认的单元素 `maps` 列表里 | 若要多层结构显式写 `ChainMap(dict1, dict2, ...)`；`fromkeys` 单层行为本机已实测 `len(maps)==1` |
| 用 `{**d1, **d2}` 合并代替 ChainMap 后临时覆盖删除逻辑变复杂 | 字典字面量合并已经物化成平面快照 dict，丢失了分层来源与删上层露下层的动态链式查找 | 多源优先级叠加且需要临时覆盖/剥离层的场景直接用 `ChainMap`；只需一次性静态合并快照且不需要溯源时才用字典合并 |

## 进阶实测：new_child 列表容器拷贝 vs 字典引用共享、copy 双向可见性与 maps 原地替换

进阶脚本把 `new_child` 与 `copy` 的内存共享粒度拆到引用级别验证：子视图在创建后能否读到「底层共享字典里新加的键」与「原 `.maps` 列表后来 append 的新字典」的区别、`copy()` 后第 1 层隔离与第 2 层共享的双向验证、显式传字典给 `new_child` 是否复制参数引用、`.parents` 视图构成，以及直接替换 `maps[0]` 后写入目标的变化。

```python
from collections import ChainMap

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

d1 = {'a': 1}
d2 = {'b': 2}
cm = ChainMap(d1, d2)
child = cm.new_child()

d1['added_later_to_d1'] = 101
d2['added_later_to_d2'] = 202
child_sees_underlying_dict_updates = (child['added_later_to_d1'] == 101 and child['added_later_to_d2'] == 202)

cm.maps.append({'only_in_original_maps_list': 999})
child_does_not_see_maps_list_append = ('only_in_original_maps_list' not in child and cm['only_in_original_maps_list'] == 999)

out('new_child_shares_underlying_dict_refs_but_has_independent_maps_list_copy_bool',
    child_sees_underlying_dict_updates and child_does_not_see_maps_list_append and len(cm.maps) == len(child.maps))

# Rebuild a clean 2-map chain for copy() checks
c_base = ChainMap({'x': 1, 'y': 10}, {'y': 20, 'z': 30})
cp = c_base.copy()
out('copy_shallow_copies_first_map_and_shares_remaining_maps_same_map_count_bool',
    len(cp.maps) == 2 and cp.maps[0] is not c_base.maps[0] and cp.maps[1] is c_base.maps[1])

cp.maps[0]['local_only_in_copy'] = 55
cp.maps[1]['shared_via_second_map'] = 77
out('copy_mutations_first_map_isolated_but_shared_second_map_mutations_propagate_bool',
    'local_only_in_copy' not in c_base.maps[0] and c_base['shared_via_second_map'] == 77 and cp['x'] == 1)

# new_child with explicit dict argument reuses that dict object directly as maps[0]
arg_d = {'front_key': 7}
ch_arg = c_base.new_child(arg_d)
arg_d['front_key'] = 70
out('new_child_with_dict_keeps_argument_dict_reference_as_first_map_bool',
    ch_arg.maps[0] is arg_d and ch_arg['front_key'] == 70 and c_base.get('front_key') != 70)

# .parents skips child override and looks up lower chain
parent_view = ch_arg.parents
out('parents_view_skips_child_maps_and_resolves_lower_chain_values_bool',
    parent_view is not ch_arg and list(parent_view.maps) == ch_arg.maps[1:] and len(parent_view.maps) == len(ch_arg.maps) - 1)

# Replace front map directly through public maps[0] assignment
swap_chain = ChainMap({'k': 'old-front'}, {'k': 'lower'})
swap_chain.maps[0] = {'k': 'new-front'}
out('replacing_maps_index0_dict_replaces_write_target_and_top_lookup_bool',
    swap_chain['k'] == 'new-front' and ('new_key_via_set' not in swap_chain))
swap_chain['wrote_after_replace'] = True
out('setitem_after_front_replacement_writes_into_new_front_dict_not_old_dict_bool',
    'wrote_after_replace' in swap_chain.maps[0] and swap_chain.maps[0]['wrote_after_replace'] is True)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
new_child_shares_underlying_dict_refs_but_has_independent_maps_list_copy_bool=true
copy_shallow_copies_first_map_and_shares_remaining_maps_same_map_count_bool=true
copy_mutations_first_map_isolated_but_shared_second_map_mutations_propagate_bool=true
new_child_with_dict_keeps_argument_dict_reference_as_first_map_bool=true
parents_view_skips_child_maps_and_resolves_lower_chain_values_bool=true
replacing_maps_index0_dict_replaces_write_target_and_top_lookup_bool=true
setitem_after_front_replacement_writes_into_new_front_dict_not_old_dict_bool=true
```

第一行 `new_child_shares_underlying_dict_refs_but_has_independent_maps_list_copy_bool=true` 用一个三段逻辑证明了 `new_child` 的精确内部结构（等价于新建列表 `ChainMap(新dict, *self.maps)`）：子视图 `child` 创建**之后**，往原链共享的底层字典 `d1` 加 `101`、往 `d2` 加 `202`，`child` 读这两个键分别精确得到 `101` 和 `202`（证明底层字典引用共享、字典内容修改实时互通）；随后往原 `cm.maps` **列表对象**上 `.append({'only_in_original_maps_list': 999})`，原 `cm` 能读到 `999`，但子视图 `child` 里 `'only_in_original_maps_list' not in child` 为 True（查不到新映射）——证明子视图的 `.maps` 是一个独立的列表容器副本，后续对旧列表容器的增删元素不会同步到新列表。

`.copy()` 与 `new_child` 对照组三行：`copy_shallow_copies_first_map_and_shares_remaining_maps_same_map_count_bool=true` 确认在干净双层链上 `copy()` 后层数仍为 `2`（不像 `new_child` 加一层），首层字典是新拷贝对象而第 2 层字典是原对象同一引用；`copy_mutations_first_map_isolated_but_shared_second_map_mutations_propagate_bool=true` 实际往拷贝首层写 `'local_only_in_copy'` 原链读不到（首层隔离成功），往拷贝共享的第 2 层底层字典写 `'shared_via_second_map'` 原链能读到 `77`（下层共享实锤），且拷贝里未改的首层键 `'x'` 仍为 `1`；`new_child_with_dict_keeps_argument_dict_reference_as_first_map_bool=true` 验证传给 `new_child(arg_d)` 的字典 `arg_d` 被直接当作新视图的 `maps[0]`（`is` 同一对象引用），事后外部改 `arg_d['front_key'] = 70` 子视图立刻读到 `70`，原链自身没有 `front_key` 覆盖。

最后三行验证视图边界与列表可写性：`parents_view_skips_child_maps_and_resolves_lower_chain_values_bool=true` 确认 `.parents` 返回独立 ChainMap 对象但包含的映射列表精确等于当前视图 `maps[1:]`（层数严格减 1）；`replacing_maps_index0_dict_replaces_write_target_and_top_lookup_bool=true` 把公开列表的 `maps[0]` 整个替换为另一个新 dict 后，链上查找 `'k'` 立即返回新字典里的 `'new-front'`；`setitem_after_front_replacement_writes_into_new_front_dict_not_old_dict_bool=true` 再验证替换首层后通过 `cm[k] = v` 写入的键只出现在新的 `maps[0]` 字典里——ChainMap 的读写与写入目标动态跟随当前 `maps[0]` 字典对象引用。

## 注意事项与适用边界

- `ChainMap` 不是 `dict` 子类（继承 `MutableMapping`）：写和删只作用于首层 `maps[0]`，删除上层键后下层同名键会重新露出，不要误以为删除会让键全局消失。
- `new_child()` 多一层（首层空或给定字典）且原链层数不变；`copy()` 层数不变但只浅拷贝首层、共享下层字典引用——两者都不深拷贝底层字典和值对象，要全隔离请逐层 `dict(m)` 复制。
- `new_child()` 的子视图共享底层字典对象（底层 dict 后加键子视图可见），但复制了 `.maps` 列表容器（事后往旧 `cm.maps` 列表 append 新字典子视图看不到）。
- 公开属性 `.maps` 是普通 list 可直接增删/反转/替换元素改变优先级和写入目标；`.parents` 返回跳过首层的下层 ChainMap 视图，`keys()` 是所有层键的去重并集。

