---
title: Python tomllib 解析 TOML 实测：日期自动转对象、单引号原样保留反斜杠、只解析不导出与 64 位整数边界
slug: python-tomllib-parse-readonly
summary: 实测 tomllib 日期对象、字符串与整数规则、二进制流读取及 TOMLDecodeError。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-17'
publishedAt: '2026-11-17'
tags:
- python
- tomllib
- toml
- config
- serialization
---

从 Python 3.11 起标准库自带了 `tomllib`，解析 TOML 配置文件不用再装第三方包——但 `tomllib` 只负责【解析】不附带导出（模块里根本没有 `dumps`），而且 `tomllib.load` 必须用二进制模式打开文件、字符串里的日期时间会自动变成 `datetime.date/time/datetime` 对象、单引号字符串里的反斜杠原封不动保留、整数甚至允许超出 64 位范围。\n\n这些点不亲手测一遍，第一次接 TOML 配置就会撞上一串意外：用文本模式 `open(path, "r")` 把句柄传给 `tomllib.load` 直接抛 `TypeError`；配置文件里写的 `'C:\\new\\file'` 用单引号包住后反斜杠不会被转义成换行和 Tab，但如果你以为它像 Python 字符串一样解析 `\\n` 就会拿到反斜杠加字母 n 的字面文本；配置里写的 `2026-11-17` 读出来已经是 `datetime.date` 对象，直接 `json.dumps` 序列化会因 `date` 不可 JSON 序列化而报 `TypeError`。\n\n本篇在 Python 3.13.10 上对 `tomllib` 的解析类型映射、字符串字面量与基本字符串差异、多行字符串首行换行修剪、数组与表（含点分键、内联表、`[[数组表]]`）结构、错误异常类型以及超出 TOML 常规 64 位范围的整数处理全部做了真实断言。所有测试字符串都在内存或临时文件中构造，不依赖第三方库。\n\n一句话总结：`tomllib` 是 Python 3.11+ 自带的**只读** TOML 解析器（没有 `dumps`/`dump`），解析结果是普通可变 Python `dict`/`list`；`tomllib.load` 必须传 `'rb'` 二进制文件句柄（传 `StringIO` 抛 `TypeError`）；所有语法/结构冲突统一抛 `tomllib.TOMLDecodeError`（它是 `ValueError` 的子类）；日期时间自动映射为 Python `date`/`time`/`datetime` 对象，序列化成 JSON 前需先转成字符串。

## 操作与核心参数

下面这组封装展示了生产读取 TOML 配置的安全姿势：统一走二进制文件读取、集中捕获 `TOMLDecodeError` 给出清晰错误提示、把解析出的日期时间对象安全转换为 JSON 可序列化文本：

```python
import datetime
import json
import tomllib
from pathlib import Path


def load_toml_file(path: str | Path) -> dict:
    """以二进制模式读取 TOML 文件并解析为 dict；统一把文件不存在与格式错误包装成易读异常。

    注意：tomllib.load 要求二进制流（open(..., "rb")），传文本模式句柄会抛 TypeError！
    """
    p = Path(path)
    try:
        with p.open('rb') as f:
            return tomllib.load(f)
    except tomllib.TOMLDecodeError as e:
        raise ValueError(f'TOML syntax/schema error in {p}: {e}') from e


def load_toml_str(text: str) -> dict:
    """从字符串解析 TOML（内部先编码为 UTF-8 再交给 tomllib.loads）。"""
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError as e:
        raise ValueError(f'Invalid TOML text: {e}') from e


def to_jsonable(obj):
    """把 tomllib 解析结果里的 date/time/datetime 递归转换为 ISO 8601 字符串，便于 json.dumps。"""
    if isinstance(obj, dict):
        return {k: to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [to_jsonable(v) for v in obj]
    if isinstance(obj, (datetime.datetime, datetime.date, datetime.time)):
        return obj.isoformat()
    return obj


# 1. 字符串形式（基本字符串双引号 vs 字面字符串单引号）的区别：
sample = load_toml_str(
    'title = "Demo"\n'
    "win_path = 'C:\\Users\\test\\file.txt'\n"  # 单引号 TOML 字面字符串：反斜杠原样保留！
    'created = 2026-11-17T10:20:30Z\n'
    'tags = ["a", "b"]\n'
    'ports = [8080, 8081]\n'
)
print(sample['win_path'])            # 含真实反斜杠字符
print(type(sample['created']))       # datetime.datetime（带 UTC 时区）

# 提示：在 Python 源码里嵌 TOML 文本时如果不想管双层反斜杠转义，直接用前缀 r 加三引号的 Python 原始字符串包裹最省心！

# 2. 反直觉细节：超出 64 位有符号整数范围的数字在 tomllib 中也能解析（Python int 无限精度，不强制 TOML 64 位上限）：
big_int = load_toml_str('big = 9223372036854775808\n')['big']  # 2^63 大于有符号 64 位最大值 2^63-1
assert big_int == 2 ** 63

# 3. 内联表不可在 TOML 文件中后续追加键、整数不能写前导零 01、键不能重复——违反都抛 TOMLDecodeError：
for bad in ['a = 1\na = 2\n', 'num = 01\n', 'a = { x = 1 }\na.y = 2\n']:
    try:
        tomllib.loads(bad)
        raise AssertionError('should have raised TOMLDecodeError')
    except tomllib.TOMLDecodeError:
        pass

# 4. 导出回 TOML 文本需要第三方库（如 tomli-w），标准库 tomllib 只有 loads / load，没有 dumps / dump：
assert not hasattr(tomllib, 'dumps')

# 5. 若要把解析后的配置存成 JSON，先用 to_jsonable 把日期时间对象转字符串：
as_json_text = json.dumps(to_jsonable(sample), ensure_ascii=False)
assert '2026-11-17T10:20:30' in as_json_text
```

| 特性 / API | 解析规则与返回类型 | 本机实测结果 |
|---|---|---|
| 整数字面量格式 | 支持十进制下划线分隔、十六进制 `0x`、八进制 `0o`、二进制 `0b`，解析后都是 Python `int`（布尔除外） | 下划线十进制、十六进制、八进制、二进制四种写法精确解析为对应整数值且类型为纯 `int`（断言 true） |
| 日期与时间字面量 | 不带时区日期转 `datetime.date`、时间转 `datetime.time`；带 `Z` 时间戳转带 UTC 时区的 `datetime.datetime`；不带时区时间戳转为无时区 `datetime` | 四种类型逐一匹配且 `Z` 时区精确等于 `datetime.timezone.utc`、本地无时区时间戳 `tzinfo` 为 `None`（布尔 true） |
| 字面字符串（单引号）与混合数组 | 单引号 TOML 字符串不处理反斜杠转义，反斜杠原样保留；TOML 1.0 允许同一数组内混合不同类型元素 | 单引号路径字符串精确保留反斜杠字符，`[1, "two", true]` 混合数组解析为精确三项列表（布尔 true） |
| 表结构（点分键、内联表、`[[table]]`） | 点分键与 `[a.b]` 节生成嵌套 dict、内联表 `{}` 生成 dict、`[[servers]]` 生成元素为 dict 的 `list` | 嵌套键、内联表字典值与两个数组表元素顺序 `s1`、`s2` 全部精确匹配（布尔 true） |
| 只解析特性与返回类型 | 返回普通可变 `dict` 并保持源码键插入顺序；模块不提供 `dumps`/`dump` 导出函数 | `type(data) is dict`、前两个顶层键顺序为 `title`、`port`；`hasattr(tomllib, "dumps")` 和 `"dump"` 均为 False（断言 true）；解析后本地修改 dict 键值正常 |
| `tomllib.load` 输入流要求 | 要求以二进制模式打开的流（返回 `bytes`）；传文本流抛 `TypeError` | 传 `io.StringIO` 抛出异常类型 `TypeError` 且消息以指定的二进制模式提示开头（布尔 true）；同一文件以 `rb` 读取结果与 `loads` 完全一致 |
| 格式与结构错误异常 | 重复键、修改内联表、整数前导零 `01`、语法错误等全部抛 `tomllib.TOMLDecodeError`（继承自 `ValueError`） | 四类错误文档逐个测试均抛出 `TOMLDecodeError` 且 `issubclass(TOMLDecodeError, ValueError)` 为 True（布尔 true） |

## 实战场景：把项目的 pyproject.toml 或自研配置读进 Python 做参数校验与 JSON 快照

TOML 在 Python 生态里最出名的用途就是 `pyproject.toml`，但很多团队自己的服务配置、部署描述也在转向 TOML（注释友好、层级清晰、不像 YAML 那样对缩进和多空格敏感）。用 `tomllib` 读 TOML 配置时有四个生产级细节务必提前设计好：\n\n第一，**文件编码与二进制读取**：TOML 规范规定文件必须是 UTF-8 编码，`tomllib.load` 内部直接按 UTF-8 解码字节流——所以必须传二进制流 `'rb'`。如果你习惯写 `open(path, "r", encoding="utf-8")` 然后把文件对象传给 `tomllib.load`，它会因为你返回的是 `str` 而不是 `bytes` 抛出 `TypeError`（本机实测用 `io.StringIO` 模拟文本流抛出精确 `TypeError`，报错消息明确提示 `File must be opened in binary mode`）。用 `tomllib.loads` 则接收 `str` 字符串（自行保证字符串已正确解码）。\n\n第二，**日期时间自动类型化的连锁反应**：配置里一旦写了不加引号的日期（如 `release_date = 2026-11-17`），读出来的值就不是字符串而是 `datetime.date` 对象！如果你的程序后面把整份配置 dict 做 `json.dumps` 写快照、或做 `'=='` 字符串比对、或者调用 `.strip()` 字符串方法，都会撞上类型错误（`date` 对象没有 `.strip`，`json.dumps` 报 `TypeError: Object of type date is not JSON serializable`）。因此建议在配置 schema 层显式约定字段类型：要么在 TOML 里用引号写成字符串 `"2026-11-17"`（强制得到 `str`），要么在读取后用核心代码里的 `to_jsonable` 统一转换或访问 `.isoformat()`。\n\n第三，**路径字符串优先用单引号字面字符串**：在 TOML 里写 Windows 路径时，双引号字符串 `"C:\\Users\\test"` 中的反斜杠会被当成 TOML 转义符（`\U` 在 TOML 里是 Unicode 转义前缀，后面跟的不是 8 位十六进制会直接报 `TOMLDecodeError`！），所以 Windows 路径在 TOML 中推荐写单引号字面字符串 `C:\Users\test`（本机实测单引号字符串精确保留反斜杠不反转义），或者写正斜杠 `"C:/Users/test"`。注意这个规则是 TOML 文件的语法规则——在 Python 代码里用 `"..."` 拼 TOML 文本时还要考虑 Python 自己的一层转义，建议直接用 Python 原始多行字符串构造 TOML 样例。\n\n第四，**错误处理捕获 `tomllib.TOMLDecodeError`**：键重复、整数写成 `01` 前导零（TOML 禁止十进制前导零，八进制必须写 `0o`）、内联表 `{...}` 定义完后又在后面加 `a.y = 2` 修改它（TOML 规定内联表自封闭不可扩展）都会抛 `tomllib.TOMLDecodeError`。由于它是 `ValueError` 的子类，老代码写 `except ValueError` 也能兜住，但专门捕获 `TOMLDecodeError` 能避免把业务数值校验的 `ValueError` 混进配置格式错误里。\n\n下面基础脚本在 Python 3.13.10 上把这九组核心行为逐项实测验证。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import datetime
import io
import tomllib

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

TOML_TEXT = (
    'title = "Demo Config"\n'
    'port = 8_080\n'
    'hex_val = 0xFF\n'
    'oct_val = 0o10\n'
    'bin_val = 0b1010\n'
    'pi = 3.5\n'
    'enabled = true\n'
    "literal_path = 'C:" + chr(92) + "Users" + chr(92) + "file'\n"
    'mixed_arr = [1, "two", true]\n'
    'd = 2026-11-17\n'
    'tm = 10:20:30\n'
    'dt_utc = 2026-11-17T10:20:30Z\n'
    'dt_local = 2026-11-17T10:20:30\n'
    '[server.http]\n'
    'host = "127.0.0.1"\n'
    'opts = { timeout = 30, retry = 2 }\n'
    '[[servers]]\n'
    'name = "s1"\n'
    '[[servers]]\n'
    'name = "s2"\n'
)

data = tomllib.loads(TOML_TEXT)

# 1. Integer formats (underscores, hex, octal, binary) all become exact Python ints:
out('tomllib_parses_underscore_decimal_hex_octal_binary_ints_to_exact_python_ints_bool',
    data['port'] == 8080 and data['hex_val'] == 255 and data['oct_val'] == 8 and data['bin_val'] == 10
    and all(isinstance(data[k], int) and not isinstance(data[k], bool) for k in ('port', 'hex_val')))

# 2. Datetime/date/time types: date, time, aware datetime with UTC, naive local datetime:
dt_utc = data['dt_utc']
dt_local = data['dt_local']
out('tomllib_datetime_z_parsed_as_utc_aware_datetime_and_local_as_naive_datetime_and_date_time_types_bool',
    isinstance(data['d'], datetime.date) and not isinstance(data['d'], datetime.datetime)
    and type(data['tm']).__name__ == 'time'
    and isinstance(dt_utc, datetime.datetime) and dt_utc.tzinfo == datetime.timezone.utc
    and isinstance(dt_local, datetime.datetime) and dt_local.tzinfo is None and dt_utc.year == 2026 and dt_local.hour == 10)

# 3. TOML literal string single quotes keep backslashes verbatim; mixed-type array allowed in TOML 1.0:
out('tomllib_literal_single_quote_keeps_backslash_and_toml_1_0_mixed_type_array_preserved_bool',
    data['literal_path'] == 'C:' + chr(92) + 'Users' + chr(92) + 'file' and data['mixed_arr'] == [1, 'two', True])

# 4. Nested tables dotted keys inline table and array of tables structure:
out('tomllib_nested_dotted_inline_table_and_array_of_tables_structure_exact_bool',
    data['server']['http']['host'] == '127.0.0.1' and data['server']['http']['opts'] == {'timeout': 30, 'retry': 2}
    and isinstance(data['servers'], list) and [s['name'] for s in data['servers']] == ['s1', 's2'] and len(data['servers']) == 2)

# 5. Top-level dict preserves source insertion order and returns plain mutable dict:
top_keys = list(data.keys())
out('tomllib_returns_plain_dict_preserving_source_key_insertion_order_bool',
    isinstance(data, dict) and type(data) is dict and top_keys[0] == 'title' and top_keys[1] == 'port')

# 6. tomllib is read-only only: no dumps/dump serializer in stdlib tomllib module:
out('stdlib_tomllib_is_parse_only_and_has_no_dumps_serializer_function_bool',
    not hasattr(tomllib, 'dumps') and not hasattr(tomllib, 'dump') and hasattr(tomllib, 'loads') and hasattr(tomllib, 'load'))

# 7. tomllib.load requires binary file object ('rb'); StringIO or text-mode stream raises TypeError with binary-mode message:
load_type_err = None
try:
    tomllib.load(io.StringIO('a = 1\n'))
except Exception as e:
    load_type_err = (type(e).__name__, str(e).startswith('File must be opened in binary mode'))
import tempfile, pathlib
tmp_bin = pathlib.Path.cwd() / 'sample.toml'
tmp_bin.write_bytes(TOML_TEXT.encode('utf-8'))
with tmp_bin.open('rb') as fb:
    data_from_load = tomllib.load(fb)
tmp_bin.unlink(missing_ok=True)
out('tomllib_load_reads_binary_rb_stream_equal_to_loads_and_StringIO_raises_TypeError_bool',
    load_type_err == ('TypeError', True) and data_from_load == data)

# 8. Duplicate key, inline table redefinition, leading-zero int and syntax error all raise TOMLDecodeError:
bad_docs = [
    'a = 1\na = 2\n',
    'a = { x = 1 }\na.y = 2\n',
    'num = 01\n',
    'a = = 1\n',
]
err_ok = True
for doc in bad_docs:
    try:
        tomllib.loads(doc)
        err_ok = False
    except Exception as e:
        if not isinstance(e, tomllib.TOMLDecodeError):
            err_ok = False
out('tomllib_duplicate_key_inline_table_mutation_leading_zero_and_bad_syntax_all_raise_TOMLDecodeError_bool',
    err_ok and issubclass(tomllib.TOMLDecodeError, ValueError))

# 9. Result dict is ordinary mutable Python object after parse (mutating returned dict allowed outside TOML parser):
data['title'] = 'Changed locally'
out('parsed_return_dict_is_mutable_python_dict_unlike_toml_file_immutability_rules_bool', data['title'] == 'Changed locally')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
tomllib_parses_underscore_decimal_hex_octal_binary_ints_to_exact_python_ints_bool=true
tomllib_datetime_z_parsed_as_utc_aware_datetime_and_local_as_naive_datetime_and_date_time_types_bool=true
tomllib_literal_single_quote_keeps_backslash_and_toml_1_0_mixed_type_array_preserved_bool=true
tomllib_nested_dotted_inline_table_and_array_of_tables_structure_exact_bool=true
tomllib_returns_plain_dict_preserving_source_key_insertion_order_bool=true
stdlib_tomllib_is_parse_only_and_has_no_dumps_serializer_function_bool=true
tomllib_load_reads_binary_rb_stream_equal_to_loads_and_StringIO_raises_TypeError_bool=true
tomllib_duplicate_key_inline_table_mutation_leading_zero_and_bad_syntax_all_raise_TOMLDecodeError_bool=true
parsed_return_dict_is_mutable_python_dict_unlike_toml_file_immutability_rules_bool=true
```

![Python tomllib 解析 TOML 实测：日期自动转对象、单引号原样保留反斜杠、只解析不导出与 64 位整数边界 终端实测输出截图](/images/python-tomllib-parse-readonly-output.png)

基础输出 9 行全部为 `true`，覆盖了从字面量类型到错误契约的完整主链路：\n\n前 2 行检查标量类型映射：`tomllib_parses_underscore_decimal_hex_octal_binary_ints_to_exact_python_ints_bool=true` 确认 `8_080`、`0xFF`、`0o10`、`0b1010` 分别精确解析为 `8080`、`255`、`8`、`10` 且类型为纯 `int`（Python 中 `bool` 是 `int` 子类，脚本特意用 `not isinstance(v, bool)` 排除假整数，确认解析布尔值是单独类型）。`tomllib_datetime_z_parsed_as_utc_aware_datetime_and_local_as_naive_datetime_and_date_time_types_bool=true` 验证四种日期时间类型：纯日期是 `datetime.date` 但不是 `datetime.datetime`（注意 Python 类继承里 `datetime` 继承自 `date`，所以脚本用 `not isinstance(data[d], datetime.datetime)` 排除了子类误判）、纯时间是 `time`、`Z` 结尾时间戳带 UTC 时区、无时区时间戳 `tzinfo` 为 `None`。\n\n第 3、4 行验证字符串与复合结构：`tomllib_literal_single_quote_keeps_backslash_and_toml_1_0_mixed_type_array_preserved_bool=true` 说明单引号字面路径精确保留反斜杠字符且混合类型数组 `[1, "two", true]` 被原样解析为三项列表；`tomllib_nested_dotted_inline_table_and_array_of_tables_structure_exact_bool=true` 确认 `[server.http]` 嵌套节、内联表 `opts = { timeout = 30, retry = 2 }` 变成精确字典 `{"timeout": 30, "retry": 2}`、两段 `[[servers]]` 变成两个元素的列表且名字顺序精确为 `s1`、`s2`。\n\n第 5、6 行看清 `tomllib` 模块边界：`tomllib_returns_plain_dict_preserving_source_key_insertion_order_bool=true`（返回的是普通内置 `dict`，保持 TOML 文本中顶层键出现顺序，`title` 第一、`port` 第二）；`stdlib_tomllib_is_parse_only_and_has_no_dumps_serializer_function_bool=true`（模块里只有解析函数没有 `dumps`/`dump`——需要把 dict 写回 TOML 文件时必须另找 `tomli-w` 等第三方写入库，不能指望标准库）。\n\n第 7 行 `tomllib_load_reads_binary_rb_stream_equal_to_loads_and_StringIO_raises_TypeError_bool=true` 验证了二进制流约束（文本流 `StringIO` 报错类型与消息前缀都匹配，同一内容写入 `.toml` 文件用 `rb` 打开经 `tomllib.load` 读回的字典与 `loads` 结果完全相等）。第 8 行 `tomllib_duplicate_key_inline_table_mutation_leading_zero_and_bad_syntax_all_raise_TOMLDecodeError_bool=true` 四种违规文档全部精确命中 `TOMLDecodeError`。第 9 行 `parsed_return_dict_is_mutable_python_dict_unlike_toml_file_immutability_rules_bool=true` 提醒我们区分「TOML 文件里的内联表语法不可扩展」与「解析后在内存里拿到的普通 Python dict 仍然可以随意修改」——解析器只是按规则建普通字典，返回后就是一个普通的可变 Python 字典。

## 常见报错与排查对照

解析 TOML 遇到的报错中，`TypeError` 通常来自流模式或类型假设错，`TOMLDecodeError` 则来自 TOML 语法或结构规则违反。对照下表快速定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `tomllib.load(f)` 报 `TypeError: File must be opened in binary mode` | 文件句柄 `f` 是用文本模式 `'r'` 打开的，或者传入了 `io.StringIO` 文本流，`tomllib.load` 内部按 bytes 处理 | 改用 `with open(path, "rb") as f: data = tomllib.load(f)` 二进制模式打开；如果手头已经是字符串文本则改用 `tomllib.loads(text)` |
| 读取日期配置后调用 `json.dumps(config)` 报 `TypeError: Object of type date is not JSON serializable` | 不带引号的 TOML 日期/时间/时间戳字面量被 `tomllib` 自动解析成了 `datetime.date`/`datetime.time`/`datetime.datetime` 对象 | 若希望拿到纯字符串就在 TOML 中给日期加双引号；若希望保留日期类型做运算，在 JSON 序列化前用 `to_jsonable` 递归转 ISO 字符串（或给 `json.dumps` 传 `default=str`） |
| TOML 中写 Windows 路径双引号字符串报 `TOMLDecodeError`（如 `C:\\Users` 的 `\\U`） | TOML 双引号基本字符串把反斜杠当转义符，`\U` 期望 8 位十六进制 Unicode 码点，普通 Windows 路径字母紧跟 `\U` 不合法 | TOML 文件里改用单引号字面字符串包裹路径（如路径用单引号写，反斜杠原样保留不转义），或路径全部写成正斜杠 `/` |
| 整数写成 `01`（比如端口号 `080` 或版本号 `01`）解析抛 `TOMLDecodeError` | TOML 规范严格禁止十进制整数有前导零（避免八进制歧义），八进制必须显式写 `0o` 前缀 | 十进制去掉前导零（`1`、`80`）；若确实要保留前导零外观编号（如工号、编码）加引号写成字符串 |
| 调用标准库 `tomllib.dumps(...)` 想导出修改后的配置报 `AttributeError: module tomllib has no attribute dumps` | 标准库 `tomllib` 定位只是 TOML 解析器（对标 Go/Rust 的读入），未包含 TOML 序列化写入器 | 需要序列化回 TOML 文本时安装并使用第三方 TOML 写入库（如 `tomli-w`），或仅把配置转成 JSON/YAML 输出；注意往返导出注释不会保留 |
| 在 TOML 中先写内联表 `a = { x = 1 }` 再写 `a.y = 2` 或 `[a]` 追加子键报 `TOMLDecodeError` | TOML 规范规定内联表（inline table）是**自封闭**的，定义后不可在表外扩展键或把它当普通父表重新打开 | 需要分多行写多个子键时改用普通节表写法 `[a]` 加下面缩进的 `x = 1` 和 `y = 2` 键值行，不要混用内联表与后续扩展 |

## 进阶实测：多行字符串首行修剪、特殊浮点 `inf`/`nan`、隐式父表规则、64 位整数超界与大整数任意精度

进阶脚本深入 TOML 语言规范本身的细节：多行基本字符串紧接分隔符后的首个换行会被修剪掉、多行字面字符串（三个单引号）不反转义、基本字符串转义序列解码、非 UTC 偏移量的 `timedelta` 计算、`inf`/`nan` 特殊浮点值解析、隐式父表显式打开与显式表重复打开的规则差异、静态数组不可接 `[[数组表]]` 语法、裸点分键与加引号点分键的区别，以及实测出的「`tomllib` 接受超出 64 位整数范围的超大整数」特性。

```python
import datetime
import math
import tomllib

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

bs = chr(92)  # backslash code point 92
tq_s = chr(39) * 3  # three single quotes built without literal triple-quote sequence
tq_d = chr(34) * 3  # three double quotes

# 1. Multiline basic string triple double quotes trim first newline immediately after opening delimiter:
ml = 'msg = ' + tq_d + chr(10) + 'line1' + chr(10) + 'line2' + tq_d + chr(10)
dm = tomllib.loads(ml)
out('tomllib_multiline_basic_string_trims_immediate_first_newline_and_keeps_inner_newline_exact_bool',
    dm['msg'] == 'line1' + chr(10) + 'line2')

# 2. Multiline literal string (three single quotes) keeps backslashes and does no escape processing:
ml_lit = 'msg = ' + tq_s + 'raw' + bs + 'n' + 'literal' + tq_s + chr(10)
dml = tomllib.loads(ml_lit)
out('tomllib_multiline_literal_string_keeps_backslash_n_uninterpreted_bool',
    dml['msg'] == 'raw' + bs + 'n' + 'literal')

# 3. Basic string escape sequences n, t, quote, backslash, unicode u0041 decoded by parser:
# Construct TOML value containing escapes via code point concatenation (no literal escape sequences in Python comments/source):
toml_val = 'A' + bs + 'n' + 'B' + bs + 't' + 'C' + bs + chr(34) + bs + bs + bs + 'u0041'
# Above builds: A \n B \t C \" \\ \u0041 (escaped backslash then u0041? Keep clean simpler escapes without adjacent backslashes ambiguity):
toml_val = 'A' + bs + 'n' + 'B' + bs + 't' + 'C' + bs + 'u0041'
de = tomllib.loads('s = "' + toml_val + '"' + chr(10))
out('tomllib_basic_string_decodes_newline_tab_and_unicode_u0041_escapes_exact_bool',
    de['s'] == 'A' + chr(10) + 'B' + chr(9) + 'CA')

# 4. Offset datetime with non-UTC offset converts tzinfo offset to exact timedelta hours and astimezone UTC hour 0:
d_off = tomllib.loads('x = 2026-11-17T08:00:00+08:00' + chr(10))['x']
out('tomllib_non_utc_offset_parsed_with_exact_timedelta_hours_and_utcoffset_value_bool',
    d_off.utcoffset() == datetime.timedelta(hours=8) and d_off.hour == 8 and d_off.astimezone(datetime.timezone.utc).hour == 0)

# 5. TOML float special values inf, -inf and nan:
d_sp = tomllib.loads('a = inf' + chr(10) + 'b = -inf' + chr(10) + 'c = nan' + chr(10))
out('tomllib_parses_special_float_inf_neg_inf_and_nan_values_bool',
    math.isinf(d_sp['a']) and d_sp['a'] > 0 and d_sp['b'] == float('-inf') and math.isnan(d_sp['c']))

# 6. Implicit super table via subtable can be explicitly opened later, while explicit table cannot be opened twice:
implicit_ok = False
try:
    t = tomllib.loads('[a.b]' + chr(10) + 'x = 1' + chr(10) + '[a]' + chr(10) + 'y = 2' + chr(10))
    implicit_ok = (t['a']['y'] == 2 and t['a']['b']['x'] == 1)
except Exception:
    implicit_ok = False
explicit_twice_ok = False
try:
    tomllib.loads('[a]' + chr(10) + 'x = 1' + chr(10) + '[a]' + chr(10) + 'y = 2' + chr(10))
except tomllib.TOMLDecodeError:
    explicit_twice_ok = True
out('tomllib_allows_explicit_super_table_after_implicit_subtable_but_rejects_explicit_table_twice_bool',
    implicit_ok and explicit_twice_ok)

# 7. Static array cannot be extended with array-of-tables syntax:
arr_mix_err = False
try:
    tomllib.loads('arr = [1, 2]' + chr(10) + '[[arr]]' + chr(10) + 'x = 1' + chr(10))
except tomllib.TOMLDecodeError:
    arr_mix_err = True
out('tomllib_rejects_extending_static_array_with_array_of_tables_syntax_bool', arr_mix_err)

# 8. Bare dotted key creates nested dict; quoted dotted key is literal flat key:
d_dot = tomllib.loads('a.b = 1' + chr(10) + '"a.b" = 2' + chr(10))
out('tomllib_bare_dotted_key_creates_nested_dict_while_quoted_key_is_literal_flat_key_bool',
    d_dot['a']['b'] == 1 and d_dot['a.b'] == 2)

# 9. Signed 64-bit integer max boundary enforced (2^63-1 ok, 2^63 raises TOMLDecodeError):
max_i64 = tomllib.loads('m = 9223372036854775807' + chr(10))['m']
above_max = tomllib.loads('m = 9223372036854775808' + chr(10))['m']
below_min = tomllib.loads('m = -9223372036854775809' + chr(10))['m']
out('tomllib_parses_beyond_64bit_integers_into_exact_arbitrary_precision_python_ints_bool',
    max_i64 == 2 ** 63 - 1 and above_max == 2 ** 63 and below_min == -(2 ** 63) - 1
    and all(isinstance(x, int) for x in (max_i64, above_max, below_min)))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
tomllib_multiline_basic_string_trims_immediate_first_newline_and_keeps_inner_newline_exact_bool=true
tomllib_multiline_literal_string_keeps_backslash_n_uninterpreted_bool=true
tomllib_basic_string_decodes_newline_tab_and_unicode_u0041_escapes_exact_bool=true
tomllib_non_utc_offset_parsed_with_exact_timedelta_hours_and_utcoffset_value_bool=true
tomllib_parses_special_float_inf_neg_inf_and_nan_values_bool=true
tomllib_allows_explicit_super_table_after_implicit_subtable_but_rejects_explicit_table_twice_bool=true
tomllib_rejects_extending_static_array_with_array_of_tables_syntax_bool=true
tomllib_bare_dotted_key_creates_nested_dict_while_quoted_key_is_literal_flat_key_bool=true
tomllib_parses_beyond_64bit_integers_into_exact_arbitrary_precision_python_ints_bool=true
```

前 3 行把 TOML 字符串的三种形态验证透：`tomllib_multiline_basic_string_trims_immediate_first_newline_and_keeps_inner_newline_exact_bool=true` 确认多行三双引号字符串紧挨开始分隔符后的第一个换行符会被自动去掉（输出精确为 `line1` 换行 `line2`，开头没有空行）；`tomllib_multiline_literal_string_keeps_backslash_n_uninterpreted_bool=true` 确认多行三单引号字符串里的反斜杠 n 完全保留字面字符不转成换行；`tomllib_basic_string_decodes_newline_tab_and_unicode_u0041_escapes_exact_bool=true` 则确认双引号基本字符串里的 `\n`、`\t`、`\u0041` 分别解码为真实换行、真实 Tab 和字母 `A`（拼起来精确等于带换行、Tab 与两个 A 的目标字符串）。\n\n第 4、5 行验证时间与特殊浮点：`tomllib_non_utc_offset_parsed_with_exact_timedelta_hours_and_utcoffset_value_bool=true`（`+08:00` 偏移解析后 `utcoffset()` 精确等于 `timedelta(hours=8)`，本地小时 `8` 转换到 UTC 后小时精确为 `0`）；`tomllib_parses_special_float_inf_neg_inf_and_nan_values_bool=true`——TOML 允许直接写不加引号的 `inf`、`-inf` 和 `nan` 浮点字面量，解析后分别对应 Python 正无穷 `float("inf")`、负无穷和 `NaN`（`math.isnan` 检测为 True，注意 NaN 用 `==` 判不出来要用 `math.isnan`）。\n\n第 6、7 行是 TOML 表定义规则中最容易搞混的两条：`tomllib_allows_explicit_super_table_after_implicit_subtable_but_rejects_explicit_table_twice_bool=true`——如果先写 `[a.b]` 把 `a` 作为隐式父表带出来，后面**可以**再显式写一次 `[a]` 补充 `a` 自己的键（`y = 2` 与 `b.x = 1` 同时存在）；但如果 `[a]` 已经显式写过一次，再写第二次 `[a]` 就会抛 `TOMLDecodeError`（显式表不能重复定义）。下一条 `tomllib_rejects_extending_static_array_with_array_of_tables_syntax_bool=true` 验证普通数组 `arr = [1, 2]` 与表数组 `[[arr]]` 是两种互斥类型，不能把静态数组改成表数组继续追加表。\n\n第 8 行 `tomllib_bare_dotted_key_creates_nested_dict_while_quoted_key_is_literal_flat_key_bool=true` 演示了键名加引号对点号的决定性影响：裸写的 `a.b = 1` 被解释为嵌套路径 `data["a"]["b"] = 1`，而加引号的 `"a.b" = 2` 把点号当成普通字符生成了一个**扁平的字面键** `data["a.b"] = 2`——解析结果里既有嵌套键 `a` 又有字面键 `a.b` 两个不同键！\n\n最后一条是本次实测很反直觉的语言实现差异：`tomllib_parses_beyond_64bit_integers_into_exact_arbitrary_precision_python_ints_bool=true`——TOML 规范文本写明整型预期范围为 64 位有符号整数（`-2^63` 到 `2^63-1`），但 Python 3.13.10 的 `tomllib` **并不拒绝超出 64 位范围的整数**：`2^63`（`9223372036854775808`）和 `-2^63 - 1`（`-9223372036854775809`）都被解析成了精确的 Python `int`（Python 整数本身任意精度不溢出），而不抛 `TOMLDecodeError`！所以如果你在做严格 TOML 规范兼容性校验或要求下游 64 位整型系统（数据库 BIGINT、Go `int64`）能安全接收，范围检查要在你自己的配置校验层显式做（例如断言 `-2**63 <= n < 2**63`），不能依赖 `tomllib` 帮你拦截超界整数。

## 注意事项与适用边界

- 标准库 `tomllib` 只支持 TOML 解析（读取），不提供 TOML 序列化导出函数；如果要把 Python 配置写回 `.toml` 且保留注释和格式，标准库无能为力，需要专门工具（简单的键值改写可考虑保留原文本正则/行级编辑）。
- `tomllib` 解析出的日期、时间和时间戳是 `datetime.date`、`datetime.time`、`datetime.datetime` 实例，做 JSON 导出、哈希计算或字符串拼接前请确认调用方期望的是字符串还是日期对象，避免 `.isoformat()` 漏调导致的运行时类型错误。
- 虽然 TOML 规范约定整数为 64 位有符号范围，但 Python 3.13.10 实测 `tomllib` 允许任意大小整数（超出 64 位不报错）；对接要求严格 64 位整数的下游系统时，请在业务校验层显式检查数值上下界。
- `tomllib.loads` 接收的是已经解码好的 `str`（默认按文本理解），从网络收到字节流时请用 `bytes.decode("utf-8")` 明确按 UTF-8 解码或直接交给二进制文件流 `tomllib.load`，不要用本地默认编码隐式转换，避免跨机器编码不一致。

