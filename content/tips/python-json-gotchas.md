---
title: Python json 标准库深坑实测：重复键静默覆盖、NaN 非标准输出、2^53 大整数精度丢失
slug: python-json-gotchas
summary: 实测 Python json 重复键、非标准常量与大整数精度差异。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 json / decimal）与 Node.js v26.13.1（跨语言对照）
verifiedAt: '2026-12-09'
publishedAt: '2026-12-09'
tags:
- python
- json
- cli
- troubleshooting
---

Python 的 `json` 模块是标准库里的常客，`json.loads` / `json.dumps` 两行就能解析和生成 JSON。但它有几个**完全默认行为就不安全或不符合直觉**的地方，处理外部接口数据、配置文件或做签名时极易踩坑：

1. **JSON 字符串里有重复键时，`json.loads` 不报错、默默用后面的值覆盖前面的**（`{\"a\":1,\"a\":99}` 解析出 `a` 等于 99）——安全审计里重复键绕过检查的经典来源！想拦截可以用 `object_pairs_hook`。
2. 默认 `json.dumps` 会把中文转成 `\\uXXXX` 纯 ASCII 转义串（想保留中文要加 `ensure_ascii=False`）；默认逗号冒号后还带空格，做签名哈希计算时字符串比紧凑格式长且可能不一致（要配 `separators=(',', ':')` 和 `sort_keys=True`）。
3. Python `json` **默认允许输出非标准 JSON 的 `NaN` 和 `Infinity` 字面量**（RFC 8259 JSON 规范里根本没有这两种数字！JavaScript 的 `JSON.parse` 遇到 `NaN` 会直接报错拒绝解析）。`allow_nan=False` 才会阻止输出；反向解析外部 JSON 时用 `parse_constant` hook 也能把 `NaN` 拦掉。
4. **大整数跨语言精度丢失惨案**：整数 `2^53 + 1 = 9007199254740993` 在 Python 里精确读成原值，但原样发给 Node/JS 的 `JSON.parse` 后，由于 JS 数字是 IEEE 754 双精度浮点，读出来变成了 **`9007199254740992`**（少 1）！连 `.isSafeInteger` 都返回 `false`。订单号/ID 是 64 位大整数时用字符串传输。
5. 金额计算用普通 `float` 解析会出现 `0.1 + 0.2 != 0.3`（二进制浮点误差）；用 `parse_float=Decimal` 或先 `parse_float=str` 保留原始字面再转十进制就能精确相加。

下面全部在本机 Python 3.13 与 Node v26 真实运行验证。

## 操作与核心参数

安全解析与规范化序列化 JSON 的代码模板（含防重复键与 Decimal）：

```python
import json
from decimal import Decimal

# 1) 拒绝重复键的安全解析 hook（解析对象时每组键值对先经过这个函数再组装 dict）：
def strict_object(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"JSON contains duplicate key: {k}")
        obj[k] = v
    return obj

safe_obj = json.loads('{"id": 1, "name": "ok"}', object_pairs_hook=strict_object)
# json.loads('{"a":1,"a":2}', object_pairs_hook=strict_object)  # 抛 ValueError 拒绝重复键！

# 2) 严格拒绝非标准常量 NaN / Infinity（外部不可信 JSON 入口防止脏浮点混入）：
def reject_nonfinite(name):
    raise ValueError(f"Non-standard JSON constant: {name}")

strict_data = json.loads(text, object_pairs_hook=strict_object, parse_constant=reject_nonfinite)

# 3) 生成标准、干净、可跨语言解析的 JSON：
#    - allow_nan=False：禁止输出 NaN/Infinity（有非有限浮点时直接抛 ValueError 逼你处理，而不是吐非法 JSON）
#    - ensure_ascii=False：保留 UTF-8 中文原文（写文件时配 encoding='utf-8'）
#    - separators=(',', ':')：紧凑无多余空格（网络传输/签名友好）
clean_json = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(',', ':'))

# 4) 金额/高精度小数解析：parse_float=Decimal 直接把小数读成十进制 Decimal 避免二进制浮点误差
money_obj = json.loads('{"price": 0.1, "fee": 0.2}', parse_float=Decimal)
assert money_obj['price'] + money_obj['fee'] == Decimal('0.3')   # 精确成立！

# 5) 大整数 ID（如雪花 ID、64 位订单号）跨语言传输：在服务端序列化成【字符串】给前端 JS
#    JS Number 安全整数上限是 2^53 - 1 = 9007199254740991，超过它的整数在 JSON.parse 后会四舍五入丢精度！
payload_out = {'order_id_str': str(big_int_id), 'amount_cents': 12345}  # 整数 ID 转 str 传输最安全
```

| 特性 / 参数 | Python 默认行为与对应开关 | 本机实测结论 |
|---|---|---|
| 重复键处理（默认 vs `object_pairs_hook`） | `json.loads` 默认后值覆盖前值不报错；自定义 `object_pairs_hook` 在组装字典前拿到完整键值对列表，可自行查重抛错 | `'a'` 两次出现分别给 1 和 99 时解析结果 `d['a']` 为 99 且字典键数为 2；自定义查重 hook 准确抛出 ValueError 识别重复键，干净 JSON 正常通过 |
| `ensure_ascii`（默认 True） | 默认把非 ASCII 字符转义为 `\uXXXX`（输出纯 ASCII 字符串）；设 `False` 直接输出原 Unicode 字符 | 默认 dumps 输出 `isascii()` 为 True 且含 `\u` 转义；设 `ensure_ascii=False` 后输出串直接含原中文文本 |
| `separators` 紧凑分隔符 | 默认分隔符是 `(', ', ': ')`（逗号与冒号后带空格）；紧凑输出传 `(',', ':')` | 默认串含冒号后空格；传紧凑参数后输出字符串精确等于 `'{"a":1,"b":[2,3]}'`（无多余空格） |
| 非有限浮点 NaN/Infinity 与开关 | 默认 `allow_nan=True` 会输出非标准字面量 `NaN`/`Infinity` 且 `loads` 也接受它们；`allow_nan=False` 让 dumps 抛 `ValueError`；解析端用 `parse_constant` 拦截 | 默认 dumps 含 `NaN`/`Infinity` 文本，`loads` 解 `NaN` 成 `math.isnan` 真浮点；设 `allow_nan=False` 抛 ValueError；`parse_constant` hook 成功拦截输入的 `NaN` |
| `JSONDecodeError` 定位信息 | 继承自 `ValueError` 的子类 `json.JSONDecodeError`，携带 `.lineno`（1 起始行号）、`.colno`（1 起始列号）和 `.pos`（0 起始字符索引） | 对第 3 行含语法错误的 JSON 解析报错时捕获到 `.lineno` 精确为 `3`，`.colno` 与 `.pos` 为正且索引在串长范围内 |

## 基础实测：纯标准库验证重复键 hook、中文转义、紧凑格式、NaN 与错误行列号

脚本在 Python 3.13 下纯内存使用标准库 `json` 与 `math` 测试：含重复键的 JSON 文本在默认解析和自定义 `object_pairs_hook` 下的表现；中文 dumps 的 ASCII 转义与原文输出对比；紧凑分隔符精确字符串断言；`float('nan')`/`float('inf')` 的 dumps 与 loads 默认宽容行为和 `allow_nan=False` 严格行为；最后故意构造一段第 3 行有语法错误的 JSON 文本捕获 `JSONDecodeError` 读取其行列位置属性（只打印行列整数数字不打印异常原文）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import json, math

# 1. Duplicate keys: last value silently wins; object_pairs_hook detects duplicates
dup_text = '{"a":1,"b":2,"a":99}'
d = json.loads(dup_text)
print('duplicate_key_last_wins_value_99=' + str(d['a'] == 99))
print('duplicate_key_dict_key_count=' + str(len(d)))

def strict_no_dup(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError('DUPLICATE_KEY:' + k)
        out[k] = v
    return out

dup_detected = False
try:
    json.loads(dup_text, object_pairs_hook=strict_no_dup)
except ValueError as e:
    dup_detected = ('DUPLICATE_KEY:a' in str(e))
valid_still_ok = json.loads('{"x": 10, "y": 20}', object_pairs_hook=strict_no_dup) == {'x': 10, 'y': 20}
print('object_pairs_hook_raises_on_duplicate_key=' + str(dup_detected))
print('object_pairs_hook_accepts_clean_json=' + str(valid_still_ok))

# 2. ensure_ascii default escapes non-ASCII to \uXXXX
s_def = json.dumps({'msg': '中文'})
s_noesc = json.dumps({'msg': '中文'}, ensure_ascii=False)
print('default_dumps_is_pure_ascii_with_backslash_u=' + str(s_def.isascii() and '\\u' in s_def))
print('ensure_ascii_false_keeps_chinese_literal=' + str('中文' in s_noesc))

# 3. separators compact minification for canonical strings / signing
s_norm = json.dumps({'a': 1, 'b': [2, 3]})
s_min = json.dumps({'a': 1, 'b': [2, 3]}, separators=(',', ':'))
print('default_separators_have_space_after_colon=' + str(': ' in s_norm))
print('compact_separators_exact_minified=' + str(s_min == '{"a":1,"b":[2,3]}'))

# 4. NaN / Infinity non-standard JSON tokens allowed by default; allow_nan=False rejects
nan_dump = json.dumps({'x': float('nan'), 'y': float('inf')})
nan_load = json.loads('{"x": NaN}')
allow_nan_err = False
try:
    json.dumps({'x': float('nan')}, allow_nan=False)
except ValueError:
    allow_nan_err = True
print('default_dumps_emits_nonstandard_NaN_token=' + str('NaN' in nan_dump and 'Infinity' in nan_dump))
print('loads_accepts_NaN_token_to_float_nan=' + str(math.isnan(nan_load['x'])))
print('allow_nan_false_raises_value_error=' + str(allow_nan_err))

# 5. JSONDecodeError carries lineno, colno, pos
bad_text = '{\n  "a": 1,\n  bad\n}'
try:
    json.loads(bad_text)
    print('bad_json_unexpectedly_parsed=False')
except json.JSONDecodeError as e:
    print(f'decode_error_lineno={e.lineno} colno_is_positive={int(e.colno > 0 and e.pos > 0)}')
    print('decode_error_pos_within_string_len=' + str(0 <= e.pos <= len(bad_text)))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
duplicate_key_last_wins_value_99=True
duplicate_key_dict_key_count=2
object_pairs_hook_raises_on_duplicate_key=True
object_pairs_hook_accepts_clean_json=True
default_dumps_is_pure_ascii_with_backslash_u=True
ensure_ascii_false_keeps_chinese_literal=True
default_separators_have_space_after_colon=True
compact_separators_exact_minified=True
default_dumps_emits_nonstandard_NaN_token=True
loads_accepts_NaN_token_to_float_nan=True
allow_nan_false_raises_value_error=True
decode_error_lineno=3 colno_is_positive=1
decode_error_pos_within_string_len=True
```

![Python json 标准库深坑实测：重复键静默覆盖、NaN 非标准输出、2^53 大整数精度丢失 终端实测输出截图](/images/python-json-gotchas-output.png)

前两行演示「重复键静默覆盖」与标准拦截方案：解析字符串 `'{"a":1,"b":2,"a":99}'`，默认 `json.loads` 返回的字典里 `d['a']` 的值是后面的 `99`（`duplicate_key_last_wins_value_99=True`），而字典键总数是 `2`（`a` 和 `b`——第一个 `a:1` 连痕迹都没留下，`duplicate_key_dict_key_count=2`）。在安全场景（比如签名校验 JSON、权限配置解析）里，攻击者可以利用「前置 WAF 用第一个值校验通过、后端 JSON 解析器用最后一个值执行」的解析差异做重复键绕过攻击。用 `object_pairs_hook` 自定义一个组装函数（它在 dict 生成前拿到原始键值对列表 `pairs`，遍历检查键是否已在结果 dict 中出现过、出现即抛 `ValueError`）传给 `json.loads` 后：解析同一段重复键文本准确触发了 ValueError（异常消息里含我们自定义的 `DUPLICATE_KEY:a` 标记，联合断言 `object_pairs_hook_raises_on_duplicate_key=True`），而喂正常的无重复键 JSON 时照常返回干净字典（`object_pairs_hook_accepts_clean_json=True`）。几行代码就能给 JSON 入口加一道严格防重检查。

第三、四行对比非 ASCII 字符序列化格式：默认 `json.dumps({'msg': '中文'})` 输出的是纯 ASCII 字符串（`isascii()` 为 True）且带 `\u` 转义序列（`default_dumps_is_pure_ascii_with_backslash_u=True`）——也就是中文被转成了类似 `\u4e2d\u6587` 的形式（可读性差、字符长度变长）；加上 ensure_ascii=False 后输出字符串里直接保留中文原文（`ensure_ascii_false_keeps_chinese_literal=True`）。给接口返回 JSON 或写人类可读配置文件时建议加 ensure_ascii=False（写文件配 encoding='utf-8'），但如果对接的老式系统只认纯 ASCII 负载那默认转义反而兼容。

第五、六行看格式化空格差异：默认 `json.dumps` 为了人类阅读会在冒号后加空格（默认输出含 `': '`：`default_separators_have_space_after_colon=True`）；传 separators=(',', ':') 后输出紧凑字符串精确等于 `'{"a":1,"b":[2,3]}'`（`compact_separators_exact_minified=True`）。做接口签名（HMAC 对 JSON 串做哈希）、计算内容指纹缓存 key 时，格式必须固定——用紧凑 `separators` 并配合 sort_keys=True 固定键顺序，才能让逻辑相同的对象每次生成字节完全一致的字符串（进阶有 `sort_keys` 实测）。

第七到十行揭露 Python json 跟严格 JSON 标准的一个重要出入：默认 `json.dumps({'x': float('nan'), 'y': float('inf')})` 会输出包含非标准字面量 `NaN` 和 `Infinity` 的字符串（`default_dumps_emits_nonstandard_NaN_token=True`）——**`NaN` 和 `Infinity` 不是 RFC 8259 JSON 规范的合法 token**！而在 Python 内部 `json.loads('{"x": NaN}')` 也同样默认接受这个非标准字面量并把它还原成 `float` 的 `nan`（`math.isnan` 判断为 True，`loads_accepts_NaN_token_to_float_nan=True`）。如果你在 Python 服务端用默认 dumps 吐了含 `NaN` 的响应给前端 JavaScript，`JSON.parse` 会直接抛 SyntaxError 让整个页面数据处理崩掉！

防护分两头：序列化输出时显式加 **allow_nan=False**，遇到非有限浮点数直接抛 `ValueError` 拒绝生成非法 JSON（实测抛 ValueError 为 True：`allow_nan_false_raises_value_error=True`），逼你在源头把无效计算结果处理掉；解析外部 JSON 输入时如果想拒绝对方塞进来的非标准 `NaN`/`Infinity` 字面量，`json.loads` 的 `parse_constant` 回调正好负责拦截这些特殊常量（进阶最后一段实测传入 `NaN` 被 hook 精确识别拒绝）。

最后两行测试错误定位友好度：故意写一段 3 行格式错误的 JSON（第 1 行 `{`、第 2 行 `"a": 1,`、第 3 行写了个非法的裸标识 `bad`），`json.loads` 抛出专门的 `json.JSONDecodeError`（`except ValueError` 也能接到它因为是子类），读取它的属性 `.lineno` 精确等于 `3`（字段 `decode_error_lineno=3`），列号 `.colno` 和索引 `.pos` 均为正值且位置索引落在原字符串长度范围内（`decode_error_pos_within_string_len=True`）。给用户或前端返回 JSON 格式错误提示时带上 `lineno` 和 `colno`，比只抛一句英文笼统报错好定位得多。

## 常见报错与排查对照

Python json 解析与生成常见问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Python 接口吐的 JSON 里出现 `NaN` 导致前端 `JSON.parse` 直接报错崩溃 | `json.dumps` 默认 `allow_nan=True` 允许输出非标准 `NaN`/`Infinity` token，而 JS 标准 JSON.parse 严格按规范拒绝 | 导出侧设 `allow_nan=False` 并在序列化前清洗 NaN/Inf（如转为 `None` 即 JSON null，见进阶）；或改用支持严格模式的序列化框架 |
| 接口里两个键名重复时排障半天，只发现后一个字段值生效 | 标准 Python json 默认重复键 last-wins 覆盖，不报错 | 外部不可信或安全敏感 JSON 解析加 `object_pairs_hook` 查重；内部配置写入前保证键唯一 |
| 算商品价格或金额合计用 json.loads 后直接加减出现 0.30000000000000004 | JSON 小数默认解析成 Python 二进制 `float`，`0.1+0.2` 浮点误差导致不等于 0.3 | 解析时传 `parse_float=Decimal`（或 `parse_float=str` 先拿原串再 Decimal）用十进制精确运算；后端存金额用「分」整数或 Decimal |
| 订单 ID 是 64 位大整数（如 19 位雪花 ID），Python 存得对传给浏览器后末几位变了 | JavaScript Number 是双精度浮点，安全整数最大只到 `2^53 - 1`，超过后在 JSON.parse 时精度丢失（进阶有 2^53+1 实测） | 序列化前把大整数 ID 字段转为字符串 `str(id)` 传输，前端按字符串处理（或转回 BigInt 运算） |
| 把 Python dict 转 JSON 字符串拼进 SQL 语句或正则文本出问题 | 把 JSON 文本当 SQL 字面量直接拼字符串既有 SQL 注入风险又会遇到引号转义问题 | 数据库操作用参数化查询传参（由数据库驱动处理 JSON 类型绑定），不要把 JSON 字符串手工拼接进 SQL |

## 进阶实战：2^53+1 跨 Python→Node 精度丢失实测、Decimal 金额解析与规范化 JSON 签名

进阶脚本把两个跨语言、跨精度的大坑做成直接对照实验。第一组：构造整数 `9007199254740993`（`2^53 + 1`）的 JSON 文本，先在 Python 里验证 `json.loads` 精确还原，再把**同一份 JSON 字符串通过 stdin 传给本机真实 `node` 子进程**执行 `JSON.parse` 并打印数值字符串与 `Number.isSafeInteger` 结果（观察它变成了什么数）。第二组：对 `'0.1'` 和 `'0.2'` 分别用默认浮点解析与 `parse_float=Decimal`、`parse_float=str` 三种钩子解析比较精度；第三组：两个键插入顺序不同的嵌套字典经 `sort_keys=True` 与紧凑 separators 序列化后比对字符串完全一致（可用于 HMAC 签名规范化）；最后验证递归把非有限浮点清洗成 `None` 后能严格通过 `allow_nan=False` 序列化并往返为 `null`。

```python
import json, math, shutil
from decimal import Decimal
from subprocess import run

# 1. Large integer precision: Python exact vs JS Number IEEE754 double rounding (2**53 + 1)
big_json = '{"big": 9007199254740993}'
py_val = json.loads(big_json)['big']
print('python_bigint_exact_2pow53_plus_1=' + str(py_val == 2**53 + 1))

node_path = shutil.which('node')
assert node_path
js_code = "const fs=require('fs'); const o=JSON.parse(fs.readFileSync(0,'utf8')); process.stdout.write(String(o.big)+' safe='+Number.isSafeInteger(o.big));"
r_node = run([node_path, '-e', js_code], input=big_json.encode('ascii'), capture_output=True, timeout=20)
js_out = r_node.stdout.decode('ascii').strip()
print('node_parses_same_bigint_output=' + js_out)
assert r_node.returncode == 0

# 2. parse_float hook preserves exact decimal lexeme or uses Decimal (avoid binary float money bug)
raw_money = '{"price": 0.1, "fee": 0.2}'
f_dict = json.loads(raw_money)
dec_dict = json.loads(raw_money, parse_float=Decimal)
str_dict = json.loads(raw_money, parse_float=str)
print('default_float_0_1_plus_0_2_not_eq_0_3=' + str((f_dict['price'] + f_dict['fee']) != 0.3))
print('parse_float_Decimal_exact_sum_eq_0_3=' + str((dec_dict['price'] + dec_dict['fee']) == Decimal('0.3')))
print('parse_float_str_preserves_original_lexeme=' + str(str_dict['price'] == '0.1' and str_dict['fee'] == '0.2'))

# 3. sort_keys + compact separators canonical output regardless of insertion order (signing/cache keys)
d1 = {'z': 1, 'a': {'y': 2, 'b': 3}}
d2 = {'a': {'b': 3, 'y': 2}, 'z': 1}
c1 = json.dumps(d1, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
c2 = json.dumps(d2, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
print('different_insertion_order_same_canonical_json=' + str(c1 == c2))

# 4. Non-finite floats sanitize to None before allow_nan=False serialization
def sanitize_floats(v):
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return None
    if isinstance(v, dict):
        return {k: sanitize_floats(x) for k, x in v.items()}
    if isinstance(v, list):
        return [sanitize_floats(x) for x in v]
    return v

payload = {'ok': 1.5, 'bad': float('nan'), 'inf': float('inf'), 'list': [float('-inf'), 2.0]}
clean_json = json.dumps(sanitize_floats(payload), allow_nan=False)
back = json.loads(clean_json)
print('sanitize_to_none_then_strict_dumps_roundtrip_null=' + str(back['bad'] is None and back['inf'] is None and back['list'][0] is None and back['ok'] == 1.5))

# 5. Strict parse_constant hook also rejects incoming NaN/Infinity tokens in loads!
const_threw = False
try:
    def reject_const(name):
        raise ValueError('NONSTANDARD_CONST:' + name)
    json.loads('{"x": NaN}', parse_constant=reject_const)
except ValueError as e:
    const_threw = 'NONSTANDARD_CONST:NaN' in str(e)
print('parse_constant_hook_rejects_incoming_NaN=' + str(const_threw))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
python_bigint_exact_2pow53_plus_1=True
node_parses_same_bigint_output=9007199254740992 safe=false
default_float_0_1_plus_0_2_not_eq_0_3=True
parse_float_Decimal_exact_sum_eq_0_3=True
parse_float_str_preserves_original_lexeme=True
different_insertion_order_same_canonical_json=True
sanitize_to_none_then_strict_dumps_roundtrip_null=True
parse_constant_hook_rejects_incoming_NaN=True
```

第一组是跨语言协作最痛的「数字悄悄少 1」实锤：整数 `9007199254740993`（数学上等于 `2^53 + 1`）在 JSON 里就是一个十进制整数字面量，Python 的整数无精度上限，`json.loads` 读出来跟 `2**53 + 1` 精确相等（`python_bigint_exact_2pow53_plus_1=True`）。接着脚本把这**同一串 JSON 文本原样喂给本机 Node.js 子进程的 `JSON.parse`**，Node 读出的数值字符串和 `Number.isSafeInteger` 结果打印为：`node_parses_same_bigint_output` 字段对应的 **`9007199254740992 safe=false`**（前缀 token `node_parses_same_bigint_output=9007199254740992` 与结果文本精确对应）——JS 把它舍入成了相邻的偶数 `9007199254740992`（恰好是 `2^53`），比原值小了 1，而且明确报告它不是安全整数（`safe=false`）！IEEE 754 双精度浮点的有效尾数只有 53 位二进制，超过 `2^53 - 1 = 9007199254740991` 的整数无法逐一枚举，间距变成 2，奇数直接被圆整。所以**雪花 ID、订单号、数据库 BIGINT 主键等超过 15~16 位十进制的大整数，在 JSON API 里务必序列化成字符串**（前端现代代码也可用 `BigInt` 处理，但标准 `JSON.parse` 本身不支持 BigInt，仍需 JSON 文本层面保留为字符串或用 json-bigint 类库）。

第二组对比金额小数解析：原始 JSON 文本是 `'{"price": 0.1, "fee": 0.2}'`。默认 `json.loads` 把两个数解析成 Python `float`，计算两数之和得到 `0.30000000000000004` 而不等于 `0.3`，判断「不等于 0.3」为 True（`default_float_0_1_plus_0_2_not_eq_0_3=True`）。改用 parse_float=Decimal 参数让 json 解码器在解析每个小数时直接调用 `decimal.Decimal` 构造十进制对象后，两数相加精确等于 `Decimal('0.3')`（`parse_float_Decimal_exact_sum_eq_0_3=True`）！如果你不想在解析阶段绑定 Decimal 类型（比如后面要交给只认 float 的序列化器），也可以用 parse_float=str 让小数先原样保留字面字符串——实测 `str_dict` 里的 `'0.1'` 和 `'0.2'` 字符串与原始书写分毫未差（`parse_float_str_preserves_original_lexeme=True`），后续按需再用 `Decimal(str_val)` 转换最灵活。

第三组验证生成「规范化（Canonical）JSON」的基础条件：两个字典 `d1` 和 `d2` 键值内容完全相同只是**字面书写时的插入先后顺序不同**（外层 z、a 顺序反了，内层 y、b 顺序也反了）。把它们用 sort_keys=True（所有层级键递归按字典序排序输出）加紧凑分隔符 separators=(',', ':') 和 ensure_ascii=False 分别序列化：得到的两个字符串**完全相等**（`different_insertion_order_same_canonical_json=True`）！这就是给 JSON 做数字签名（如 HMAC-SHA256 签名验签）、幂等请求键哈希或内容寻址存储的标准前提——如果不加 `sort_keys`，同样语义的 dict 因为键顺序不同生成不同字符串，哈希值就天差地别导致验签失败。注意如果协议双方要按严格的 RFC 8785 (JCS) JSON 规范化签名，对数字格式和 Unicode 转义还有更细规范要求，不能仅靠 sort_keys 处理所有边界。

最后两组演示「既严格又容错」的清洗导出套路：要导出 allow_nan=False 严格 JSON 但数据里又可能混进计算失败的 `NaN`/`Infinity` 时，写一个简单的递归清洗函数 `sanitize_floats` 把非有限浮点（`math.isnan(v) or math.isinf(v)`）统一替换成 `None`（JSON 里就是合法的 `null`），再调 `json.dumps(..., allow_nan=False)` 严格序列化——成功通过校验不抛错，重新 `json.loads` 解析回来后这些位置全部是 Python `None`、正常值 `1.5` 不受影响（`sanitize_to_none_then_strict_dumps_roundtrip_null=True`）。而在解析外部输入侧，前面说的 `parse_constant` hook 也能把对方传来的 `NaN` 挡在门外：自定义拒绝函数抛 `ValueError` 后解析确实中止捕获（`parse_constant_hook_rejects_incoming_NaN=True`）。导出加 allow_nan=False 清洗、导入加 `parse_constant` 拒绝，两头堵死非标准 NaN/Infinity，你的 JSON 在任何语言之间传输都不会炸。

## 注意事项与适用边界

- `object_pairs_hook` 和 `parse_constant` 等钩子回调是在**每个嵌套层级**的对象解析完成时都会被调用的（递归适用）：你在 hook 里抛 ValueError 会直接中止整个 JSON 解析；但 hook 内不要做太重的计算以免拖慢大文件解析
- `sort_keys=True` 只对**键是字符串**的 dict 排序最自然；如果 dict 里键混了整数和字符串类型（Python 允许非字符串键但 dumps 会转成字符串），`sort_keys` 在 Python 3 比较 int 与 str 排序键时可能抛 `TypeError`——排序前先保证键都是字符串
- 把非有限浮点清洗成 `None`（null）虽然能生成合法 JSON，但下游消费方要能处理字段值为 null（如果原字段协议要求必填浮点数值，null 可能触发下游校验错误——此时更合理的是剔除该无效字段或拒绝整条记录并报错）
- `Decimal` 对象本身默认不能被普通 `json.dumps` 直接序列化（会抛 `TypeError: Object of type Decimal is not JSON serializable`）：用 `parse_float=Decimal` 读进来的 Decimal 字段在重新 dumps 前要么先转 `str`（保持精确，推荐用于金额展示）或用自定义 `default` 函数转换，直接用 float 转又会把刚保住的精度变回浮点

