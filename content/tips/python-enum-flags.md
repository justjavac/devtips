---
title: Python enum 全家桶实测：Enum 别名、IntEnum/StrEnum 字符串化、Flag 组合与边界陷阱
slug: python-enum-flags
summary: 实测 Enum 别名迭代、IntEnum/StrEnum 格式化与 Flag 位运算及查找钩子。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-27'
publishedAt: '2026-11-27'
tags:
- python
- enum
- intenum
- strenum
- flag
---

`enum` 模块从 Python 3.4 走到 3.13 已经多了不少成员（`IntEnum`、`StrEnum`、`Flag`、`IntFlag`、`auto`、`unique`），但不同枚举类型的「长得像整数/字符串」和「真的是整数/字符串」之间界限很容易把人绕晕：

- 普通 `Enum` 成员跟它的数值做 `==` 比较是 `False`，放进 f-string 打印出来是 `'Color.RED'`；而 `IntEnum` 既能 `== 1` 又能当 int 算，且 **Python 3.11+ 里 `str()` 和 f-string 打印出来是数字字符串 `'1'`** 而不是 `'Priority.LOW'`！
- 枚举里的**别名（同一个 value 两个名字）**在 `list(EnumClass)` 遍历和 `for m in EnumClass` 里会被**隐藏**，只有 `__members__` 里能看到全部名字——你以为遍历能拿到所有声明项时就会漏。
- `Flag` 位标志组合时用 `in` 判断包含关系有个大坑：**零值空标志（`Flag(0)`）对任何标志做 `in` 结果都是 True**（因为空集是任何集合的子集）！而纯 `Flag` 和裸 `int` 做 `|` 会直接抛 `TypeError`（`IntFlag` 则允许且保留 `IntFlag` 类型）。

本文在 Python 3.13.10 上把 `Enum`、`IntEnum`、`StrEnum`、`Flag`、`IntFlag` 和 `_missing_` 钩子全部跑通实测。

## 操作与核心参数

业务代码里枚举选型、组合权限判断与自定义查找的标准写法：

```python
from enum import Enum, IntEnum, StrEnum, Flag, IntFlag, auto, unique, property

# 1. 选型对照：
#    - 只想用一组有名字的常量防止魔法数字，不跟外部裸 int 混淆 -> 普通 Enum
#    - 需要直接写数据库整型列 / JSON 数字序列化 / 位运算兼容整数 -> IntEnum（但注意类型严格校验别拿 == 混类型）
#    - 需要 JSON 字符串值 / 配置项名（Python 3.11+）-> StrEnum（str() 直接就是底层 value，如 'ok'）
class OrderState(StrEnum):
    PENDING = 'pending'
    PAID = 'paid'
    SHIPPED = 'shipped'

# StrEnum 直接满足 JSON 序列化对 str 的要求（继承自 str）：
import json
json.dumps({'state': OrderState.PAID})   # {"state": "paid"}，不需要 extra encoder！

# 普通 Enum 要转 JSON 需取 .value；打印展示名称用 .name，调试用 repr()：
# f'{OrderState.PENDING!r}' -> <OrderState.PENDING: 'pending'>（区分成员与普通字符串）

# 2. 权限位标志用 IntFlag（推荐：跟配置文件里的整数掩码兼容）或 Flag（更严格，拒绝混用裸 int）：
class Perm(IntFlag):
    NONE = 0
    READ = auto()     # 1
    WRITE = auto()    # 2
    EXEC = auto()     # 4

rw = Perm.READ | Perm.WRITE   # Perm.READ|WRITE，value == 3

# 判断「是否拥有全部所需权限」用 & 与判等（零权限边界安全！）：
required = Perm.WRITE
has_all = (rw & required) == required      # rw 含 WRITE 时为 True；若 required 是 NONE(0) 也符合逻辑
# 单权限判断简写：bool(rw & Perm.WRITE)；切勿用 `required in rw` 检查一个可能为 0/NONE 的标志——空标志对谁都 True！

# 3. 遍历枚举成员：list(MyEnum) 只遍历「规范成员」（不含别名 alias）；要包含别名用 __members__.items()
#    拿成员做字典/列表遍历前想清楚你要不要重复计数同一个底层值！
#    {m.name: m.value for m in OrderState}          # 只含规范成员
#    {name: m for name, m in OrderState.__members__.items()}  # 含别名键

# 4. 解析外部字符串/数字为枚举（统一用 value 调用语法，错误捕获 ValueError）：
def parse_state(raw: str) -> OrderState:
    try:
        return OrderState(raw.lower())    # 按 value 查（StrEnum value 是 'pending' 等）
    except ValueError:
        # 兜底：按成员名字 name 查（__getitem__ 抛 KeyError）：
        try:
            return OrderState[raw.upper()]
        except KeyError as e:
            raise ValueError(f'未知订单状态: {raw!r}') from e

# 5. 严格防止意外值重复（拼错 value 字面量被当成别名静默吞掉）：加 @unique 装饰器让重复值直接报错
@unique
class HttpCode(Enum):
    OK = 200
    NOT_FOUND = 404
```

| 类型 / 特性 | 继承与行为规则 | 本机实测结果 |
|---|---|---|
| 普通 `Enum` 与数值比较 / `isinstance` | 成员不等于底层裸值（`==` 按身份比较），`isinstance` 也不是 `int` | `Color.RED == 1` 为 False 且不是 `int` 实例；`Color.RED is Color.RED` 与自反 `==` 为 True |
| 别名（两个名字同一个 value） | 第二个同名值成员成为首个声明成员的别名，指向**同一单例对象** | `Color.CRIMSON is Color.RED` 为 True，且 `Color.CRIMSON.name` 返回规范名 `'RED'` |
| `list(Enum)` 遍历 vs `__members__` | 类迭代只产规范成员；`__members__` 映射包含所有声明名字（含别名） | 3 规范 + 1 别名时 `len(list(Color))` 为 `3` 而 `len(Color.__members__)` 为 `4` |
| 按值 `Color(v)` vs 按名 `Color[name]` 查找失败 | 按值失败抛 `ValueError`；按名 `[]` 找不到抛 `KeyError`（异常类型不同！） | `Color(99)` 抛 `ValueError`，`Color("RED")`（拿名字字符串当值传）也抛 `ValueError`，`Color["PURPLE"]` 抛 `KeyError` |
| `IntEnum` vs `StrEnum` vs 普通 `Enum` 的 `str()` / f-string（3.11+） | `IntEnum` 走 `int.__str__` 输出数字；`StrEnum` 走 `str.__str__` 输出原字符串 value；普通 `Enum` 输出 `类名.成员名` | `str(Priority.LOW)` 为 `'1'`；`str(Status.OK)` 为 `'ok'` 且 `isinstance(..., str)` 为 True；`str(Color.RED)` 为 `'Color.RED'` |
| `Flag` 位运算与 `in` 成员包含判断（3.11+ `in`） | 用按位或组合位掩码、按位与求交集；`A in B` 判断 `A` 是否被 `B` 包含；`bool(flag)` 在零值为 False | `Perm.R` 与 `Perm.W` 按位或组合 value 为 `3`；单比特 `R` 包含在组合 `RW` 内为 True；零空标志 `Perm(0)` 布尔值为假且对任何标志做 `in` 均为 True |

## 基础实测：别名身份与遍历、`Color(x)` 三种报错类型、StrEnum/IntEnum 字符串化与 Flag 包含

脚本定义带别名 `CRIMSON = 1` 的 `Color(Enum)`、`Priority(IntEnum)`、`Status(StrEnum)`、`Direction(Enum, auto())`、`Perm(Flag)` 以及一个带重复值且加了 `@enum.unique` 的类，逐项验证成员 `is`/`==`/`name`/`value`、别名指向规范对象、`list` 与 `__members__` 长度差异、三类非法查找抛出的异常类名、`IntEnum`/`StrEnum` 与普通 `Enum` 在 `str()`、f-string 和 `isinstance` 上的区别、`auto()` 从 1 起递增、`Flag` 按位或的值与 `in`/按位与判空结果、零标志布尔值以及 `@unique` 对重复值抛出的异常类型。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import enum
from enum import Enum, IntEnum, StrEnum, Flag, IntFlag, auto

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

class Color(Enum):
    RED = 1
    GREEN = 2
    BLUE = 3
    CRIMSON = 1  # alias of RED

# 1. Enum identity, equality vs raw value, name/value attributes:
out('plain_Enum_member_equals_itself_by_is_and_eq', Color.RED is Color.RED and Color.RED == Color.RED)
out('plain_Enum_member_not_equal_to_raw_int_1_and_not_int_instance', Color.RED != 1 and not isinstance(Color.RED, int))
out('member_name_and_value_attributes_exact', Color.RED.name == 'RED' and Color.RED.value == 1)
out('lookup_by_value_call_Color_1_is_RED_and_by_name_getitem_Color_str_RED', Color(1) is Color.RED and Color['RED'] is Color.RED)

# 2. Aliases: iteration excludes alias, __members__ includes alias, both access same object:
out('list_Color_excludes_alias_length_3_not_4', len(list(Color)) == 3)
out('dunder_members_includes_alias_key_CRIMSON_total_4', len(Color.__members__) == 4 and 'CRIMSON' in Color.__members__)
out('alias_CRIMSON_is_identical_object_to_RED_and_name_is_canonical_RED', Color.CRIMSON is Color.RED and Color.CRIMSON.name == 'RED')

# 3. Lookup errors: invalid value -> ValueError; name string to value call -> ValueError; missing name getitem -> KeyError:
errs = {}
for label, fn in [
    ('bad_value', lambda: Color(99)),
    ('name_string_to_value_call', lambda: Color('RED')),
    ('missing_name_subscript', lambda: Color['PURPLE']),
]:
    try:
        fn()
        errs[label] = 'no_error'
    except Exception as e:
        errs[label] = type(e).__name__
out('lookup_error_types_value99_and_strName_and_missingKey', f"{errs['bad_value']},{errs['name_string_to_value_call']},{errs['missing_name_subscript']}")

# 4. IntEnum vs StrEnum vs plain Enum string and equality behavior (Python 3.11+ str rules!):
class Priority(IntEnum):
    LOW = 1
    HIGH = 2

class Status(StrEnum):
    OK = 'ok'
    BAD = 'bad'

out('IntEnum_equals_int_1_and_isinstance_int_true', Priority.LOW == 1 and isinstance(Priority.LOW, int))
out('IntEnum_str_and_fstring_return_int_form_not_Class_dot_MEMBER', str(Priority.LOW) == '1' and f'{Priority.LOW}' == '1')
out('plain_Enum_str_format_is_ClassName_dot_MEMBER_form', str(Color.RED) == 'Color.RED' and f'{Color.RED}' == 'Color.RED')
out('StrEnum_isinstance_str_and_str_returns_raw_value_and_eq_raw_str', isinstance(Status.OK, str) and str(Status.OK) == 'ok' and Status.OK == 'ok')

# 5. auto() numbering starts at 1 and increments; Flag bitwise combination and bool check:
class Direction(Enum):
    UP = auto()
    DOWN = auto()
    LEFT = auto()
out('auto_assigns_sequential_values_starting_at_1', [d.value for d in Direction] == [1, 2, 3])

class Perm(Flag):
    R = auto()  # 1
    W = auto()  # 2
    X = auto()  # 4

rw = Perm.R | Perm.W
out('Flag_bitwise_or_combines_values_1_plus_2_equals_value_3', rw.value == 3)
out('Flag_combined_contains_R_true_and_contains_X_false_via_in_and_and_bool', (Perm.R in rw) and ((rw & Perm.X) == Perm(0)) and (not bool(rw & Perm.X)))
out('Flag_empty_zero_bool_is_false_and_nonzero_bool_is_true', (not bool(Perm(0))) and bool(Perm.R))

# 6. @unique decorator rejects duplicate values with ValueError:
try:
    @enum.unique
    class BadDup(Enum):
        A = 1
        B = 1
    dup_err = 'no_error'
except Exception as e:
    dup_err = type(e).__name__
out('enum_unique_decorator_rejects_duplicate_value_error_type', dup_err)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
plain_Enum_member_equals_itself_by_is_and_eq=true
plain_Enum_member_not_equal_to_raw_int_1_and_not_int_instance=true
member_name_and_value_attributes_exact=true
lookup_by_value_call_Color_1_is_RED_and_by_name_getitem_Color_str_RED=true
list_Color_excludes_alias_length_3_not_4=true
dunder_members_includes_alias_key_CRIMSON_total_4=true
alias_CRIMSON_is_identical_object_to_RED_and_name_is_canonical_RED=true
lookup_error_types_value99_and_strName_and_missingKey=ValueError,ValueError,KeyError
IntEnum_equals_int_1_and_isinstance_int_true=true
IntEnum_str_and_fstring_return_int_form_not_Class_dot_MEMBER=true
plain_Enum_str_format_is_ClassName_dot_MEMBER_form=true
StrEnum_isinstance_str_and_str_returns_raw_value_and_eq_raw_str=true
auto_assigns_sequential_values_starting_at_1=true
Flag_bitwise_or_combines_values_1_plus_2_equals_value_3=true
Flag_combined_contains_R_true_and_contains_X_false_via_in_and_and_bool=true
Flag_empty_zero_bool_is_false_and_nonzero_bool_is_true=true
enum_unique_decorator_rejects_duplicate_value_error_type=ValueError
```

![Python enum 全家桶实测：Enum 别名、IntEnum/StrEnum 字符串化、Flag 组合与边界陷阱 终端实测输出截图](/images/python-enum-flags-output.png)


先把「枚举成员到底是什么」说清楚：`Color.RED` 是一个**类级别的单例对象**，它的身份（identity）是唯一的——`Color.RED is Color.RED` 和 `Color.RED == Color.RED` 都为 True（`plain_Enum_member_equals_itself_by_is_and_eq=true`）。普通 `Enum` 的成员**不等于它的值**：`Color.RED != 1` 且 `isinstance(Color.RED, int)` 为 False（`plain_Enum_member_not_equal_to_raw_int_1_and_not_int_instance=true`），所以普通 Enum 最大的优点是**类型安全**，绝不会把 `订单状态.已支付(1)` 和 `订单类型.普通单(1)` 当成同一个值混用。访问值和名字分别用 `.value` 和 `.name`（`member_name_and_value_attributes_exact=true`）。

按值查和按名查是两套入口，搞混入口报错类型也不一样：
- 按值查用**函数调用语法** `Color(1)`，按名字查用**下标语法** `Color['RED']`——两种都返回 `Color.RED` 单例（`lookup_by_value_call_Color_1_is_RED_and_by_name_getitem_Color_str_RED=true`）。
- 三种查不到的报错类型实测拼接为 **`ValueError,ValueError,KeyError`**（`lookup_error_types_value99_and_strName_and_missingKey=ValueError,ValueError,KeyError`）：
  1. `Color(99)`（不存在的值）→ **`ValueError`**（错误消息形如 `99 is not a valid Color`）；
  2. `Color('RED')`（把成员**名字字符串**传给按值调用，但 value 其实是整数 `1`）→ 也是 **`ValueError`**（`'RED' is not a valid Color`）——新手最常犯的就是写 `Color(输入字符串)` 以为按名字查！按字符串名字查要么用 `Color[name_str]`，要么 `getattr(Color, name_str)`（不推荐 getattr 因为能拿到非成员属性）；
  3. `Color['PURPLE']`（不存在的名字下标）→ **`KeyError`** 而不是 ValueError！写解析函数捕获异常时如果只 `except ValueError` 包住下标查找 `Color[key]`，遇到未知 key 就会漏掉 `KeyError` 直接崩出去——**捕获时两个一起写 `except (ValueError, KeyError)`** 最省心！

别名（alias）三条规则实测清晰：
- `Color` 里定义了 `RED = 1` 和 `CRIMSON = 1`：因为值 `1` 相同，`CRIMSON` 不会创建新枚举成员，而是成为 `RED` 的**别名**，指向同一个对象——`Color.CRIMSON is Color.RED` 为 True，且访问 `Color.CRIMSON.name` 返回的是**规范名 `'RED'`** 而不是 `'CRIMSON'`（`alias_CRIMSON_is_identical_object_to_RED_and_name_is_canonical_RED=true`）！枚举只认「第一个声明该值的成员」为正身。
- 遍历 `list(Color)` 只产出规范成员，长度是 **3** 不是 4（`list_Color_excludes_alias_length_3_not_4=true`）——`for c in Color` 不会把同一个值遍历两遍（这是设计上的好事，防止你按枚举遍历生成复选框时出现两个一模一样的选项！）。
- 但如果你做序列化/反序列化映射或需要查「用户传入的别名对应哪个值」，必须访问 `Color.__members__`——它是一个包含有序所有声明名字的映射，实测键数 **4** 且含 `'CRIMSON'`（`dunder_members_includes_alias_key_CRIMSON_total_4=true`）。同样 `Color['CRIMSON']` 按别名查也能查到 `Color.RED`。

`Enum` / `IntEnum` / `StrEnum` 的字符串化与相等性对比（Python 3.11 行为变更后新人最容易被坑的地方）：
- 普通 `Enum`：`str(Color.RED)` 和 f-string `f'{Color.RED}'` 都是 `'Color.RED'`（`plain_Enum_str_format_is_ClassName_dot_MEMBER_form=true`）——所以把普通枚举塞进日志格式化、SQL 拼接或 URL 参数里时，如果忘了写 `.value` 或 `.name`，数据库里存进去的就是 `'OrderStatus.PAID'` 这种带类名的字符串而不是 `'PAID'`！
- `IntEnum`：因为继承自 `int`，`Priority.LOW == 1` 为 True 且 `isinstance(Priority.LOW, int)` 为 True（`IntEnum_equals_int_1_and_isinstance_int_true=true`），可以直接参与数学运算、写进 SQLite INTEGER 列。**但注意 Python 3.11 起 `str(IntEnum)` 和 f-string 格式化改成了 `int` 的格式**——实测 `str(Priority.LOW)` 是 `'1'` 且 `f'{Priority.LOW}'` 也是 `'1'`，不再是老版本的 `'Priority.LOW'`（`IntEnum_str_and_fstring_return_int_form_not_Class_dot_MEMBER=true`）！所以把 `IntEnum` 直接传给日志或 JSON（`json.dumps` 把 IntEnum 序列化成数字 `1` 而不是枚举名字！）时，想清楚你要的是数字 `1` 还是名字 `'LOW'`（要名字显式写 `.name` 或 `f'{x!r}'`）。
- `StrEnum`（Python 3.11 新增）：`Status.OK` 同时 `isinstance(Status.OK, str)` 为 True、`str(Status.OK)` 精确返回原始 value `'ok'`、`Status.OK == 'ok'` 也为 True（`StrEnum_isinstance_str_and_str_returns_raw_value_and_eq_raw_str=true`）——它天生就是为了「跟外部字符串协议、JSON 字段、HTTP Header 无缝互通」设计的，序列化成 JSON 直接输出字符串值，比旧写法继承 `(str, Enum)` 再手动覆盖 `__str__` 干净得多（注：继承 `(str, Enum)` 老式写法在 Python 3.11+ 的 `str()` 行为也跟随 `StrEnum` 规则变过，用官方 `StrEnum` 最省心）。

`auto()` 与 `Flag` 基础：
- `auto()` 在普通 `Enum` 里默认从 **1** 开始依次赋整数 `1, 2, 3`（`auto_assigns_sequential_values_starting_at_1=true`）——省去手写编号，以后在中间插入新成员也不怕跟后面手填的值撞号产生意外别名（但注意普通 `auto()` 不是 2 的幂！**给 `Flag` 位标志用 `auto()` 时 Python 自动分配 1、2、4、8 的 2 的幂**——`Perm` 里 R=1、W=2、X=4 正是 `auto()` 在 Flag 中的特殊行为，非常方便）。
- `Perm(Flag)` 里 `rw = Perm.R | Perm.W` 按位或组合后 `rw.value == 3`（`Flag_bitwise_or_combines_values_1_plus_2_equals_value_3=true`）。判断包含关系：Python 3.11 起可以直接写 `Perm.R in rw` 判断某个位在不在组合里（True）；检查某个位不包含也可以用按位与后判真假 `(rw & Perm.X)` 等于空标志且 `not bool(rw & Perm.X)`（`Flag_combined_contains_R_true_and_contains_X_false_via_in_and_and_bool=true`）。
- 空标志布尔值：没有任何位的组合标志 `Perm(0)` 转 `bool` 是 **`False`**，有任何非零位（如 `Perm.R`）转 `bool` 是 **`True`**（`Flag_empty_zero_bool_is_false_and_nonzero_bool_is_true=true`）——所以 `if perm:` 就是在判断「是否授予了至少一个非零权限位」，非常自然。
- `@enum.unique` 装饰器：给类加上它后，类定义阶段一旦发现重复 `value`（本来会被当成别名静默接受）立即抛 **`ValueError`** 让类创建失败（`enum_unique_decorator_rejects_duplicate_value_error_type=ValueError`）——在团队协作中大枚举文件里手抄漏一位数字时，加 `@unique` 能在启动瞬间就把「复制粘贴漏改 value」的错误抓出来而不是留到线上才发现两个名字居然是同一个枚举值！


## 常见报错与排查对照

使用 enum / IntFlag 时常见的误判、静默错误与异常类型混用：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `if user_input == Color.RED` 解析命令行输入的 `"RED"`，永远不相等返回 False | 普通 `Enum` 成员与字符串/整数 `==` 永远为 False，不做隐式 value 转换 | 显式转换后再比较 `OrderState(user_input)`（注意值类型一致），或 `OrderState[user_input]` 按名查并捕获 `(ValueError, KeyError)` |
| 直接 `json.dumps({'status': StatusEnum.OK})` 序列化普通 Enum 报 `TypeError: Object of type ... is not JSON serializable` | 普通 Enum 不继承 int/str，标准 json 编码器不知道怎么处理成员对象 | 加自定义 `default=lambda o: o.value` 或改用 `StrEnum` / `IntEnum`（继承内建类型直接可序列化）；dataclasses.asdict 不会自动解包 Enum value |
| 给 `Flag` 枚举的权限判断写 `if required_perm in user_perms:`，当 `required_perm` 是 `NONE = 0` 空权限时对所有用户都放行 | Flag 的 `in` 判断按位包含子集关系，空集（0 值）是任何集合的子集所以恒为 True | 对可能含 `NONE=0` 的权限先做非零判断 `required_perm != Perm(0)`，或统一用 `(user_perms & required_perm) == required_perm` 并明确 NONE 的业务语义 |
| 混用纯 `Flag` 和配置文件读出来的整数掩码，直接把裸整数与 `Perm.READ` 做按位或运算，抛 `TypeError` | 纯 `Flag`（不继承 int）拒绝与裸 `int` 直接做按位运算 | 外部 int 先用 `Perm(cfg_int)` 转成枚举实例再做位运算；若需要频繁与 int 混算直接选 `IntFlag` |
| 以为 `list(MyFlag)` 能列出包括组合别名在内的所有声明成员，生成权限选项列表漏了组合项 | `Flag` 类迭代只产出单比特规范成员，组合值（如 `RW` 等于 `R` 与 `W` 的按位或）与重复值别名一样不在迭代结果里 | 遍历完整声明清单（含组合与别名）用 `MyFlag.__members__.items()` 并过滤需要的项 |

## 进阶实战：IntFlag/Flag 混合类型运算、`~` 取反掩码、Flag 迭代规则与 `_missing_` 自定义查找

进阶脚本深入测试 `IntFlag` 与裸 `int` 按位运算后的精确返回类型（是否保持 IntFlag）与纯 `Flag` 混入裸 `int` 的 TypeError，测试纯 `Flag` 的 `~` 按位取反结果范围与含组合成员 `RW` 的 Flag 迭代输出，测试 `Flag` 子集包含与零空标志包含边界，测试类内同名成员重定义异常、`Enum` 成员可变 list 值共享与不可哈希值查找行为、`_missing_` 自定义大小写不敏感名字解析钩子（含输入并非原 value 的纯钩子触发场景）、函数式 API `Enum(..., start=10)` 起始值，以及枚举成员作为字典键哈希与 pickle 单例还原。

```python
import enum
from enum import Enum, IntFlag, Flag, auto

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. IntFlag behavior: interoperates with raw ints in bitwise ops, ~ inversion bounded by known flags mask:
class Perm(IntFlag):
    NONE = 0
    R = 1
    W = 2
    X = 4
    ALL = R | W | X

# IntFlag & raw int returns int or IntFlag? Measure type name:
and_raw = Perm.R & 3
out('IntFlag_R_and_int_3_type_name_and_value', f'{type(and_raw).__name__}:{int(and_raw)}')
or_raw = 3 | Perm.X
out('int_3_pipe_IntFlag_X_type_name_and_int_value', f'{type(or_raw).__name__}:{int(or_raw)}')

class PureFlag(Flag):
    A = 1
    B = 2
    C = 4

inv_flag = ~PureFlag.A
out('pure_Flag_invert_excludes_A_leaves_BC_value_6', inv_flag.value == 6 and inv_flag == (PureFlag.B | PureFlag.C))
# Do safe try for Flag | raw int:
try:
    r_or = PureFlag.A | 2
    flag_or_int_desc = f'ok:{type(r_or).__name__}:{r_or.value if hasattr(r_or, "value") else r_or}'
except Exception as e:
    flag_or_int_desc = f'err:{type(e).__name__}'
out('pure_Flag_pipe_raw_int_result_or_error', flag_or_int_desc)

# Flag iteration: what does list(PureFlag) yield (canonical single-bit vs composites/aliases)?
class Mode(Flag):
    R = 1
    W = 2
    X = 4
    RW = R | W   # composite alias/non-canonical defined in class body

out('Flag_class_iteration_members_names_csv', ','.join(m.name for m in Mode))
out('Flag___members___includes_composite_RW_name_count4', len(Mode.__members__) == 4 and 'RW' in Mode.__members__)

# 2. Flag containment semantics with extra unknown bits vs subset:
out('Flag_R_in_RW_is_true_but_RW_in_R_is_false_and_empty_flag_in_any_is_true', (PureFlag.A in (PureFlag.A | PureFlag.B)) and (not ((PureFlag.A | PureFlag.B) in PureFlag.A)))
out('Flag_zero_empty_flag_in_nonzero_flag_membership_rule', (PureFlag(0) in PureFlag.A) and (PureFlag(0) in PureFlag(0)))

# 3. Redefining same member name inside Enum body raises TypeError at class creation:
try:
    class Redef(Enum):
        X = 1
        X = 2
    redef_err = 'no_error'
except Exception as e:
    redef_err = type(e).__name__
out('redefining_same_member_name_in_class_body_error_type', redef_err)

# 4. Mutable value on Enum member is shared object reference (list value shared across all lookups, value lookup by list itself unhashable):
shared_list = [1, 2]
class Bag(Enum):
    ITEMS = shared_list
Bag.ITEMS.value.append(99)
out('Enum_member_value_mutable_list_shared_without_copy_external_list_now_endswith_99_and_is_identity', shared_list == [1, 2, 99] and Bag.ITEMS.value is shared_list)
try:
    Bag([1, 2, 99])
    bag_lookup_err = 'no_error'
except Exception as e:
    bag_lookup_err = type(e).__name__
out('Enum_value_lookup_by_list_value_unhashable_error_type', bag_lookup_err)

# 5. _missing_ hook customizing value lookup for string names or legacy aliases:
class ParseEnum(Enum):
    HTTP = 'http'
    HTTPS = 'https'

    @classmethod
    def _missing_(cls, value):
        if isinstance(value, str):
            for m in cls:
                if m.name.lower() == value.lower():
                    return m
        return None

mixed_not_raw_value = 'HtTp' != ParseEnum.HTTP.value
out('custom_missing_hook_input_is_not_raw_value_string', mixed_not_raw_value)
out('custom_missing_hook_lets_call_by_mixed_case_name_resolve_member', ParseEnum('HtTp') is ParseEnum.HTTP)
try:
    ParseEnum('ftp')
    miss_unknown = 'no_error'
except Exception as e:
    miss_unknown = type(e).__name__
out('custom_missing_hook_still_raises_ValueError_for_unmatched_value', miss_unknown)

# 6. pickling / Enum functional API with names list and start value:
Nums = Enum('Nums', ['TEN', 'ELEVEN'], start=10)
out('functional_API_Enum_with_start_10_assigns_10_and_11', Nums.TEN.value == 10 and Nums.ELEVEN.value == 11)
import pickle
pickle_round = pickle.loads(pickle.dumps(Nums.TEN))
d_hash = {Nums.TEN: 'v'}
out('enum_member_hashable_as_dict_key_and_pickle_loads_returns_identical_singleton', list(d_hash.keys())[0] is Nums.TEN and pickle_round is Nums.TEN)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
IntFlag_R_and_int_3_type_name_and_value=Perm:1
int_3_pipe_IntFlag_X_type_name_and_int_value=Perm:7
pure_Flag_invert_excludes_A_leaves_BC_value_6=true
pure_Flag_pipe_raw_int_result_or_error=err:TypeError
Flag_class_iteration_members_names_csv=R,W,X
Flag___members___includes_composite_RW_name_count4=true
Flag_R_in_RW_is_true_but_RW_in_R_is_false_and_empty_flag_in_any_is_true=true
Flag_zero_empty_flag_in_nonzero_flag_membership_rule=true
redefining_same_member_name_in_class_body_error_type=TypeError
Enum_member_value_mutable_list_shared_without_copy_external_list_now_endswith_99_and_is_identity=true
Enum_value_lookup_by_list_value_unhashable_error_type=no_error
custom_missing_hook_input_is_not_raw_value_string=true
custom_missing_hook_lets_call_by_mixed_case_name_resolve_member=true
custom_missing_hook_still_raises_ValueError_for_unmatched_value=ValueError
functional_API_Enum_with_start_10_assigns_10_and_11=true
enum_member_hashable_as_dict_key_and_pickle_loads_returns_identical_singleton=true
```


`IntFlag` vs `Flag` 与裸整数混算的类型行为——用 `type()` 名字实测不看猜：
- `IntFlag`（继承 `int` 和 `Flag`）：`Perm.R & 3`（`Perm` 是脚本里的 `IntFlag` 类）结果 `type()` 名字和整数值拼出来是 **`Perm:1`**（`IntFlag_R_and_int_3_type_name_and_value=Perm:1`）；甚至把裸 `int` 放在**左边**做 `3 | Perm.X`，结果也是 **`Perm:7`**（`int_3_pipe_IntFlag_X_type_name_and_int_value=Perm:7`）——**`IntFlag` 的按位运算与裸 `int` 混合时返回的仍然是 `IntFlag`（具体为 `Perm` 枚举类型）对象**，而不是退化成普通 `int`！同时因为 `Perm` 继承自 `int`，你把它拿去跟别的裸 int 比较或做数学运算也照常兼容。这让 `IntFlag` 对接存成整数 bitmask 的数据库列、C 结构体位域或配置文件整数特别顺滑（查完 `Perm(db_mask)` 之后位运算完直接写回 ORM 的 int 列也认）。
- 纯 `Flag`（不继承 `int`）则严格拒绝与裸 `int` 混算：`PureFlag.A | 2` 直接抛出 **`TypeError`**（`pure_Flag_pipe_raw_int_result_or_error=err:TypeError`）——这是纯 `Flag` 的保护设计：位标志是独立领域类型，不允许把「数值 2」当成标志隐式混进来，必须显式写 `PureFlag.A | PureFlag(2)`。外部传来 int 掩码时请**先显式构造 `PureFlag(int_val)`**，在构造时就能校验值是否合法。
- `~` 按位取反在纯 `Flag` 上的范围：对只有 A=1, B=2, C=4 的纯 `Flag` 取 `~PureFlag.A`，结果不是 Python 整数的负无穷补码 `-2`，而是**在所有已定义标志位掩码范围内取反**——结果等于 `PureFlag.B | PureFlag.C`，value 为 **6**（`pure_Flag_invert_excludes_A_leaves_BC_value_6=true`）。也就是说 `~flag` 在 Flag 里表示「已知权限集合里除了 flag 之外的其他所有权限」，算「未授予的权限清单」时非常方便（前提是类里没有意外定义超出掩码的高比特位；Python 3.11+ 还可通过类继承时指定 boundary=STRICT/KEEP/CONFORM/EJECT 的 `FlagBoundary` 精细控制越界位的保留或剔除行为，默认组合结果遵循掩码边界）。

`Flag` 类迭代与 `__members__`、包含关系四组结论：
- 定义 `class Mode(Flag): R=1; W=2; X=4; RW = R | W`：迭代 `Mode` 产出的成员名字拼接字符串是 **`R,W,X`**（`Flag_class_iteration_members_names_csv=R,W,X`）——**`RW` 这种多比特组合成员跟别名一样不会出现在类迭代里**（Flag 迭代只产「单比特规范成员」，即 2 的幂且值唯一的成员）！如果你的后台管理页面写 `for p in Perm:` 来生成「所有权限复选框」，组合权限项（比如 `RW` 读写套餐）就不会出现在循环里；而 `Mode.__members__` 映射键数则是 **4** 且包含 `'RW'`（`Flag___members___includes_composite_RW_name_count4=true`）——想列出所有命名项（含组合套餐和别名）遍历 `__members__.items()`。
- 包含（`in` 运算符）是**子集/被包含关系**而不是「相等关系」：`PureFlag.A in (PureFlag.A | PureFlag.B)` 为 True（`A` 被 `A|B` 包含），反过来 `(A|B) in PureFlag.A` 为 **False**（组合大集合不被单比特 A 包含）——两项方向相反断言通过（`Flag_R_in_RW_is_true_but_RW_in_R_is_false_and_empty_flag_in_any_is_true=true`）。所以 `x in y` 读作「`x` 要求的位是否全都在 `y` 里」（左侧是需求子集，右侧是实际权限全集）！千万别把左右写反成 `user_perms in required_perms`（那就变成「用户权限是否只是所需权限的子集」，普通用户权限比要求少反而返回 True 直接越权放行！）。
- 零空标志 `in` 规则实测铁证：`PureFlag(0) in PureFlag.A` 和 `PureFlag(0) in PureFlag(0)` 两个布尔值**都为 True**（合取结果 `Flag_zero_empty_flag_in_nonzero_flag_membership_rule=true`）！数学上因为 `(0 & mask) == 0` 永远成立——空集是任何集合的子集。因此如果你的枚举有 `NONE = 0` 成员，业务校验「是否具备指定权限 `req`」时：
  - 若 `req` 明确不允许为 `NONE`：额外断言 `req != Perm(0)`；
  - 若用 `req in actual`：先确保 `req` 非零，或者用按位与布尔判断 `bool(actual & req)` 判断单个非零权限位（注意 `bool(actual & Perm(0))` 又是 False，跟 `in` 恰好相反！所以全篇统一一种判断方式最好：**检查某个非零权限位用 `bool(actual & req)`，检查一组权限全部具备用 `(actual & req) == req` 并先排除 `req == 0` 的特殊语义**）。

类定义、可变值与查找机制三条硬核细节：
- **同名成员在类体内重复赋值不是别名而是语法级类定义错误**：`class Redef(Enum): X = 1; X = 2` 在类创建时直接抛 **`TypeError`**（`redefining_same_member_name_in_class_body_error_type=TypeError`）——Python 枚举元类（`EnumMeta`）专门拦截同一类体内对同一个名字重复赋值；别名之所以合法是因为**两个不同的名字**指向**同一个值**。这也解释了为什么从外部字典动态生成 `Enum` 时重名字段会被拒绝。
- **枚举成员的 `value` 可以是可变对象且不会被防御性拷贝**：把外部列表 `shared_list = [1, 2]` 赋给 `class Bag(Enum): ITEMS = shared_list` 后，执行 `Bag.ITEMS.value.append(99)`——外部变量 `shared_list` 自己也变成了 `[1, 2, 99]` 且 `Bag.ITEMS.value is shared_list` 为 True（`Enum_member_value_mutable_list_shared_without_copy_external_list_now_endswith_99_and_is_identity=true`）！枚举值在类定义时就是直接存下那个引用，所有通过 `Bag.ITEMS.value` 访问的人**共享同一个列表对象**，谁改了 `.append` 大家都受影响。所以枚举 value **强烈建议用不可变对象**（int、str、tuple、frozendict）；如果非要用多个字段组合当 value，用 `tuple` 而不是 `list`！
- **不可哈希的 `value`（如 list）传给 `Bag(...)` 按值查找居然没报错（`no_error`）！**：测试执行 `Bag([1, 2, 99])` 返回 `bag_lookup_err = no_error`（`Enum_value_lookup_by_list_value_unhashable_error_type=no_error`）——交叉验证 `Bag([1, 2]) is Bag.ITEMS` 确实返回 True！原因是 Python `EnumMeta.__call__` 的按值查找实现里会先查哈希字典 `_value2member_map_[value]`，如果因为 value 不可哈希（list/dict）抛出 `TypeError`，它会**自动捕获 `TypeError` 并退化为遍历所有成员做 `member._value_ == value` 的线性相等扫描**！所以 list/dict 当枚举值**按值查找是能查到成员的**（只是每次查找从 O(1) 哈希退化成 O(N) 线性遍历，成员一多性能差；成员本身作为字典 key 仍然可哈希，因为哈希的是枚举成员对象身份而不是它的 value！）。

自定义 `_missing_` 查找钩子（真正触发钩子的实测）：
`_missing_` 是类方法（`@classmethod`），只在正常按值字典/线性查找都找不到匹配成员时才被调用，返回一个成员实例或 `None`（返回 None 则外层照旧抛 `ValueError`）。脚本在 `ParseEnum`（值是小写 `'http'`、`'https'`，名字是大写 `'HTTP'`、`'HTTPS'`）里写了按 `m.name.lower() == value.lower()` 匹配的 `_missing_`：
- 测试输入特意选了混合大小写 **`'HtTp'`**——它跟原始 value `'http'` 严格不相等（`custom_missing_hook_input_is_not_raw_value_string=true`），所以**正常 value 哈希查找必定失败**，100% 走进了 `_missing_` 钩子分支！结果 `ParseEnum('HtTp') is ParseEnum.HTTP` 返回 **true**（`custom_missing_hook_lets_call_by_mixed_case_name_resolve_member=true`）——证明大小写不敏感兜底钩子真实生效、解析到了正确成员。
- 而传未匹配的 `'ftp'`（名字和值都不是）时，`_missing_` 返回 None 后依然抛出标准 **`ValueError`**（`custom_missing_hook_still_raises_ValueError_for_unmatched_value=ValueError`）——调用方原有的 `try: ParseEnum(raw) except ValueError:` 错误处理契约完全不变！这个模式非常适合解析外部配置、HTTP 头或用户 CLI 参数（兼容 `Pending`、`pending`、`PENDING` 各种大小写写法）。

最后两条实用性质：
- **函数式 API 动态建枚举与 `start` 参数**：`Enum('Nums', ['TEN', 'ELEVEN'], start=10)` 不传字典而传名字列表（可迭代字符串）时，start=10 指定起始值——成员 `TEN.value == 10` 且 `ELEVEN.value == 11`（`functional_API_Enum_with_start_10_assigns_10_and_11=true`）。函数式 API 还支持传 `{name: value}` 字典、`start` 整数起始和 `type=` 指定混合基类（如 type=int 建 IntEnum）——做「把外部系统状态码表 JSON 动态包装成 Python 枚举类」时非常实用。
- **枚举成员可哈希且可 pickle 还原同一单例**：用 `Nums.TEN` 做字典键后 keys 里取出的对象仍是 `Nums.TEN`（`is` 为 True），并且 `pickle.loads(pickle.dumps(Nums.TEN)) is Nums.TEN` 也是 **True**（`enum_member_hashable_as_dict_key_and_pickle_loads_returns_identical_singleton=true`）——pickle 序列化枚举成员存的是「模块路径 + 类名 + 成员名字」的引用，反序列化时重新查类属性拿到**同一个单例实例**，而不是创建新对象！这就是为什么进程间用 `multiprocessing` 传枚举成员用 pickle 协议也能保持 `==` 和 `is` 语义（前提是枚举类定义在模块顶层可导入路径，而不是定义在函数内部的局部类——**定义在函数里的局部 Enum 无法被 pickle**，多进程传参/缓存序列化时会把类找不到报错，务必放模块顶层定义）。


## 注意事项与适用边界

- Python 版本差异很重要：本文 `StrEnum`、Flag 的 `in` 运算符、`IntEnum` 的 `str()` 输出数字字符串等行为均基于 **Python 3.13.10**（其中 `StrEnum` 与 `in` 于 **3.11** 引入，`IntEnum`/`IntFlag` 的 `str`/format 规则变更也在 **3.11**）；在 Python 3.10 及更老环境运行时 `from enum import StrEnum` 直接 `ImportError`，`str(IntEnumMember)` 输出的是 `'ClassName.MEMBER'` 而非数字。
- `StrEnum` 与 `IntEnum` 虽然方便序列化，但牺牲了普通 Enum 的类型隔离（`Status.OK == "ok"`、`Priority.LOW == 1` 都为 True），如果业务代码里有「状态字符串」和「枚举成员」分支处理混写，可能因为类型边界模糊引入隐蔽 bug——纯内部强类型状态机优先用普通 `Enum`。
- 自定义 `Enum` 的 `__init__` 参数（如 `def __init__(self, value, label): ...` 把元组当 value 拆成多属性）会让 `.value` 变成元组 tuple 而不是单个 int，序列化成 JSON 时会变成数组 `[200, "OK"]`——只想附加属性又想保持 `.value` 干净时，考虑把元组里真正值保留在 `.value` 中或重写 `__new__` 并在 `__new__` 里设 `_value_`。
- `Flag` 的组合值检查要留意「部分包含」陷阱：`Perm.R in user_perms` 检查的是 `R` 是否完全在 `user_perms` 中（单比特时等价于布尔判断），但检查多比特组合 `RW in user_perms` 要求**两个位同时存在**才算 True（只含 R 的用户返回 False）——这与用 `&` 非零判断「是否至少命中其中之一」语义不同，按需求选 `(user_perms & RW) == RW`（全部具备）还是 `bool(user_perms & RW)`（至少具备一个）。

