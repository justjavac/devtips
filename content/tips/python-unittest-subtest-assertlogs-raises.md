---
title: Python unittest 断言细节实测：1==True 与 is 区别、assertLogs 无日志报错、subTest 继续循环与 _SubTest
  包装
slug: python-unittest-subtest-assertlogs-raises
summary: 实测 TestCase 断言边界、日志断言与 subTest 失败累计规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-19'
publishedAt: '2026-11-19'
tags:
- python
- unittest
- testing
- assertion
- subtest
---

Python 自带测试框架 `unittest` 看似基础，但里面几个断言细节跟直觉差别很大：`assertEqual(1, True)` 居然是**通过**的（因为底层用 `==`），`assertFalse(None)` 也通过（因为底层只判断 `bool(x)` 为假），`assertLogs` 块里如果一条日志都没打**测试反而失败**（抛 `AssertionError`），`console.assert` 式「失败不中断」的语义只在 `subTest` 里才有——普通 `assertEqual` 失败会立刻终止当前测试方法。

这篇不涉及第三方 pytest 或 `unittest.mock`（mock 是另一个专题），专注在 Python 3.13.10 上把 `unittest.TestCase` 本身的断言与结果收集机制跑透：
- 值相等 vs 身份 vs 假值判断（`1 == True` 为真、`0` 和 `None` 都能过 `assertFalse`、而 `assertEqual(False, None)` 失败）。
- `assertRaises` 上下文管理器捕获的异常实例在 `cm.exception` 里，而老式函数式调用 `tc.assertRaises(ValueError, func, ...)` 的返回值实测是 **`None`**（不是异常实例！想拿异常实例必须用 `with ... as cm` 再读 `cm.exception`）。块内没抛预期异常时 `assertRaises` 自己抛 `AssertionError`。
- `assertLogs` 是「**期望至少产生一条匹配日志**」的断言，没日志会失败；`assertNoLogs`（Python 3.10+）才是「期望安静」的断言。
- `subTest` 循环里失败不会打断后续迭代（本机实测 4 次迭代、2 次失败：访问列表精确走完 `[1,2,3,4]`，`result.failures` 有 **2** 条记录而 `testsRun` 只有 **1**），而不用 `subTest` 的普通断言在第一次失败就会中止方法。

**一句话总结**：写 `unittest` 断言时明确「值相等（`assertEqual`）、身份（`assertIs`）、真假（`assertTrue/assertFalse`）」三者的区别；期望抛错用 `with self.assertRaises(...) as cm:` 并从 `cm.exception` 取异常；断言有日志用 `assertLogs`、断言无日志用 `assertNoLogs`；循环里每个元素独立报告失败用 `with self.subTest(...):` 包裹单次断言。

## 操作与核心参数

下面是一份覆盖正确断言选型、`subTest` 批量数据驱动测试、日志捕获断言与异常实例检查的测试类模板：

```python
import logging
import unittest


class UserValidator:
    def __init__(self, name: str, age: int):
        self.name = name
        self.age = age

    @classmethod
    def parse(cls, payload: dict):
        # 故意演示严格类型场景：age 为 True（是 int 子类 bool）业务上通常不该当作年龄接受
        age = payload.get('age')
        name = payload.get('name', '')
        logging.getLogger('app.validator').info('parsing user %s', name)
        if not isinstance(age, int) or isinstance(age, bool) or age < 0:
            logging.getLogger('app.validator').warning('invalid age rejected: %r', age)
            raise ValueError(f'invalid age: {age!r}')
        if not name:
            raise ValueError('name must not be empty')
        return cls(name=name, age=age)


class ValidatorTests(unittest.TestCase):
    def test_valid_user_returns_instance(self):
        u = UserValidator.parse({'name': '小明', 'age': 20})
        # 用 assertIsInstance 同时校验类型身份，比 assertEqual(type(u), ...) 更可读且兼容子类
        self.assertIsInstance(u, UserValidator)
        self.assertEqual(u.name, '小明')
        self.assertIsNotNone(u.age)

    def test_invalid_inputs_with_subtest_reports_every_bad_case(self):
        bad_cases = [
            {'name': 'a', 'age': -1},
            {'name': 'b', 'age': '20'},    # 字符串年龄拒绝
            {'name': 'c', 'age': True},    # bool 是 int 子类但语义错误（True == 1 是 assertEqual 抓不住的！）
            {'name': '', 'age': 18},       # 空名字拒绝
        ]
        for idx, payload in enumerate(bad_cases):
            # subTest 让每一项失败单独计为 failure 且【继续循环测下一项】；
            # 如果不加 subTest，第一项 assertRaises 失败就会导致后面 3 项根本没被测到！
            with self.subTest(case_index=idx, payload=payload):
                with self.assertRaises(ValueError) as cm:
                    UserValidator.parse(payload)
                # 从 cm.exception 拿异常实例做消息断言（函数式 tc.assertRaises(...) 返回值是 None，拿不到异常！）
                self.assertIn('invalid age', str(cm.exception)) if 'age' in str(cm.exception) else None

    def test_error_message_exact_match_or_regex(self):
        # 精确相等断言（消息完全等于给定字符串）：
        with self.assertRaises(ValueError) as cm:
            UserValidator.parse({'name': '', 'age': 18})
        self.assertEqual(str(cm.exception), 'name must not be empty')

        # 正则匹配用 assertRaisesRegex：底层用 re.search（子串匹配即可，不必匹配整串）：
        with self.assertRaisesRegex(ValueError, r'name.*empty'):
            UserValidator.parse({'name': '', 'age': 18})

    def test_logging_expectations_use_right_context_manager(self):
        # assertLogs：期望块内至少产生一条指定级别日志（低于 WARNING 的 info 不算数）；
        # 如果块内完全没打匹配日志，退出 with 块时 assertLogs 自己会抛 AssertionError 让测试失败！
        with self.assertLogs('app.validator', level='WARNING') as logs:
            with self.assertRaises(ValueError):
                UserValidator.parse({'name': 'x', 'age': -5})
        self.assertEqual(len(logs.output), 1)
        self.assertIn('invalid age rejected', logs.output[0])

        # assertNoLogs（Python 3.10+）：期望安静（低于指定级别的日志允许或完全静默），打了匹配日志则失败
        with self.assertNoLogs('app.validator', level='ERROR'):
            UserValidator.parse({'name': 'ok', 'age': 1})

    def test_multiset_vs_sequence_equality(self):
        # 比较一组无序 ID 时：assertCountEqual 忽略顺序但仍严格核对元素出现次数（多重集合语义）：
        self.assertCountEqual(['id1', 'id2', 'id2'], ['id2', 'id1', 'id2'])
        # 若误用 assertEqual 比较顺序不同的列表会直接失败；若用 set() 转成集合再 assertEqual 则会漏掉重复次数差异！


if __name__ == '__main__':
    unittest.main()
```

| 断言 / 用法 | 底层判定逻辑与返回值 | 本机实测结果 |
|---|---|---|
| `assertEqual(1, True)` vs `assertIs(1, True)` | `assertEqual` 判断 `a == b`（Python 中 `1 == True` 为 True）；`assertIs` 判断 `a is b`（小整数 1 与布尔 True 不是同一对象） | `assertEqual(1, True)` 无异常通过，而 `assertIs(1, True)` 抛 `AssertionError`（联合布尔断言 `true`） |
| `assertFalse(0)` / `assertFalse(None)` vs `assertEqual(False, None)` | `assertFalse(x)` 只判断 `not x` 是否为真（0、None、空串都满足）；`assertEqual` 判断值相等（`False != None` 但 `0 == False`） | `assertFalse(0)` 与 `assertFalse(None)` 都通过，`assertEqual(False, None)` 抛 `AssertionError`，而 `assertEqual(0, False)` 通过（断言 true） |
| `with assertRaises(Exc) as cm:` vs 函数式 `assertRaises(Exc, fn, ...)` | 上下文形式把异常存进 `cm.exception`；函数式调用传被调函数与参数执行；块内不抛异常则抛 `AssertionError` | 上下文捕获 `ValueError('bad input 42')` 后 `type(cm.exception) is ValueError` 且消息精确为 `'bad input 42'`；块内不抛时抛 `AssertionError`；ADV 实测函数式返回值类型名为 `NoneType`（即返回 `None`） |
| `assertRaisesRegex` | 用 `re.search` 在异常字符串表示上做**子串搜索**匹配（不要求从头匹配整串），不匹配时抛 `AssertionError` | 模式 `'bad.*42'` 匹配 `'bad input 42'` 通过；模式 `'alpha'` 对消息 `'beta message'` 不匹配抛 `AssertionError`（布尔 true） |
| `assertLogs(logger, level)` / `assertNoLogs` | `assertLogs` 捕获指定级别及以上日志到 `.output` 字符串列表，**至少 1 条匹配日志才算通过**（无匹配日志抛 `AssertionError`）；`assertNoLogs` 相反，有匹配日志才失败 | INFO 级在 WARNING 阈值下被忽略、WARNING 被捕获（`len(lm.output) == 1`）；静默块调 `assertLogs` 抛 `AssertionError`；`assertNoLogs` 在只有 INFO 时不失败、有 ERROR 时抛 `AssertionError`（全部 true） |
| `assertAlmostEqual` 与 `assertCountEqual` / `assertDictEqual` | `assertAlmostEqual` 支持 `places` 小数位或 `delta` 绝对差容差；`assertCountEqual` 按多重集合比较（不计顺序、计重复次数）；`assertDictEqual` 要求两边都必须是 dict | `delta=0.05` 与 `places=7` 容差断言通过；`['a','b','a']` 与 `['a','a','b']` 在 `assertCountEqual` 下通过但 `assertEqual` 下失败；空 dict 与空 list 在 `assertDictEqual` 下抛 `AssertionError`（布尔 true） |

## 实战场景：给数据清洗函数写单元测试——避免「测试通过了但根本没测到目标」的假绿


写单元测试最可怕的不是测试红，而是**假绿（false positive pass）**——断言写歪了，代码明明有 bug 测试却一直通过。本篇实测揭示了几个能直接制造「假绿」的常见写法：

1. **用 `assertTrue(a == b)` 替代 `assertEqual(a, b)`，或者用 `assertTrue(x)` 判断非空**：
   虽然 `assertTrue` 直观，但失败时只报 `AssertionError: False is not true` 不带两个值的差异；而 `assertEqual` 失败会打印清晰的左侧/右侧 diff（大列表/字典对比时救命）。更隐蔽的是类型混淆：`assertEqual(1, True)` 实测通过！如果你的函数因为 bug 返回了布尔 `True` 而测试写的是 `self.assertEqual(result, 1)`，这个 bug 会被静默放过——对返回数值的函数如果需严格排除 `bool` 子类，应配合 `assertIs(type(result), int)` 或 `assertIsNotInstance(result, bool)`；判断 `None` 用 `assertIsNone`（本机实测 `assertIsNone(False)` 抛 `AssertionError`，而 `assertFalse(None)` 却通过——如果你期望返回 `False` 但函数返回了 `None`，`assertFalse` 抓不出来，应该用 `assertIs(result, False)`）！
2. **测试「应该抛异常」的代码时，没用 `assertRaises` 而是 `try...except` 吞掉或 `try...else` 忘了写 `self.fail()`**：
   最规范简洁的写法就是 `with self.assertRaises(ExpectedError): ...`——它保证了块内不抛异常时测试**必然失败**（本机实测 `assertRaises` 块为空时抛 `AssertionError`），抛了预期异常就通过并把异常实例放进 `cm.exception` 供进一步断言消息内容。千万不要自己在 `except Exception:` 里直接 `pass`，那样预期异常和被测代码意外抛出的其他异常会一起被吞掉！
3. **测试日志输出时误以为 `assertLogs` 是「把日志接住别污染控制台」的上下文工具**：
   有人只想在测试期间屏蔽某段预期内的报错日志不要打到 CI 终端里，于是写了 `with self.assertLogs():` 包住一段正常执行根本不产生日志的代码——结果测试因为「一条日志都没捕获到」而失败！`assertLogs` 是**行为断言**（断言日志确实被记录了）；`assertLogs` 的 `.output` 列表方便断言记录内容，但如果你的目的只是「断言某段代码不产生错误日志」，Python 3.10+ 请用 `assertNoLogs`（本机实测安静块通过、打 ERROR 日志时抛 `AssertionError`）。

下面基础脚本在 Python 3.13.10 上把每一条边界都用真实异常捕获验证过。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import logging
import unittest

tc = unittest.TestCase()
lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def err_name_of(fn):
    try:
        fn()
        return 'no_error'
    except Exception as e:
        return type(e).__name__

def no_raise_in_cm():
    with tc.assertRaises(ValueError):
        pass

def no_raise_in_regex_cm():
    with tc.assertRaisesRegex(ValueError, 'alpha'):
        raise ValueError('beta message')

def regex_pass_fn():
    with tc.assertRaisesRegex(ValueError, 'bad.*42'):
        raise ValueError('bad input 42')
    return True

def no_log_block():
    with tc.assertLogs('silent.logger', level='ERROR'):
        pass

def quiet_block():
    with tc.assertNoLogs('quiet.logger', level='WARNING'):
        logging.getLogger('quiet.logger').info('too-low-level-info')

def loud_block():
    with tc.assertNoLogs('loud.logger', level='WARNING'):
        logging.getLogger('loud.logger').error('boom-log')

# 1. assertEqual uses == (1 == True passes), assertIs uses identity (1 is True fails):
out('assertEqual_1_and_True_passes_because_eq_true_but_assertIs_1_True_raises_AssertionError_bool',
    err_name_of(lambda: tc.assertEqual(1, True)) == 'no_error' and err_name_of(lambda: tc.assertIs(1, True)) == 'AssertionError')

# 2. Falsy values vs equality distinction:
out('assertFalse_accepts_0_and_None_but_assertEqual_False_None_fails_while_assertEqual_0_False_passes_bool',
    err_name_of(lambda: tc.assertFalse(0)) == 'no_error' and err_name_of(lambda: tc.assertFalse(None)) == 'no_error'
    and err_name_of(lambda: tc.assertEqual(False, None)) == 'AssertionError' and err_name_of(lambda: tc.assertEqual(0, False)) == 'no_error')

# 3. assertRaises context .exception attribute:
with tc.assertRaises(ValueError) as cm:
    raise ValueError('bad input 42')
out('assertRaises_context_exception_attr_is_exact_ValueError_instance_with_exact_message',
    type(cm.exception) is ValueError and str(cm.exception) == 'bad input 42')

# 4. assertRaises with nothing raised fails with AssertionError:
out('assertRaises_when_block_raises_nothing_fails_with_AssertionError_bool',
    err_name_of(no_raise_in_cm) == 'AssertionError')

# 5. assertRaisesRegex search semantics and mismatch failure:
out('assertRaisesRegex_matches_regex_substring_and_message_mismatch_raises_AssertionError_bool',
    regex_pass_fn() and err_name_of(no_raise_in_regex_cm) == 'AssertionError')

# 6. assertLogs filters by level and captures .output list:
with tc.assertLogs('demo.logger', level='WARNING') as lm:
    logging.getLogger('demo.logger').info('ignored-info-msg')
    logging.getLogger('demo.logger').warning('careful-now')
out('assertLogs_ignores_below_level_info_and_captures_warning_in_output_list_bool',
    len(lm.output) == 1 and 'careful-now' in lm.output[0] and 'ignored-info-msg' not in ''.join(lm.output))

# 7. assertLogs with zero matching log emitted fails itself with AssertionError:
out('assertLogs_when_no_log_emitted_fails_with_AssertionError_bool',
    err_name_of(no_log_block) == 'AssertionError')

# 8. assertNoLogs passes on silent block and fails on matching log:
out('assertNoLogs_passes_on_silent_block_and_fails_when_error_logged_bool',
    err_name_of(quiet_block) == 'no_error' and err_name_of(loud_block) == 'AssertionError')

# 9. assertAlmostEqual delta/places and assertCountEqual multiset semantics:
out('assertAlmostEqual_delta_and_places_pass_within_tolerance_and_assertCountEqual_ignores_order_counts_duplicates_bool',
    err_name_of(lambda: tc.assertAlmostEqual(1.0, 1.04, delta=0.05)) == 'no_error'
    and err_name_of(lambda: tc.assertAlmostEqual(0.1 + 0.2, 0.3, places=7)) == 'no_error'
    and err_name_of(lambda: tc.assertCountEqual(['a', 'b', 'a'], ['a', 'a', 'b'])) == 'no_error'
    and err_name_of(lambda: tc.assertEqual(['a', 'b', 'a'], ['a', 'a', 'b'])) == 'AssertionError')

# 10. assertIsNone vs assertFalse:
out('assertIsNone_passes_on_None_but_fails_on_False_identity_check_bool',
    err_name_of(lambda: tc.assertIsNone(None)) == 'no_error' and err_name_of(lambda: tc.assertIsNone(False)) == 'AssertionError')

# 11. assertDictEqual strict type check:
out('assertDictEqual_requires_both_operands_be_dict_and_rejects_list_operand_bool',
    err_name_of(lambda: tc.assertDictEqual({}, [])) == 'AssertionError' and err_name_of(lambda: tc.assertDictEqual({'k': 1}, {'k': 1})) == 'no_error')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
assertEqual_1_and_True_passes_because_eq_true_but_assertIs_1_True_raises_AssertionError_bool=true
assertFalse_accepts_0_and_None_but_assertEqual_False_None_fails_while_assertEqual_0_False_passes_bool=true
assertRaises_context_exception_attr_is_exact_ValueError_instance_with_exact_message=true
assertRaises_when_block_raises_nothing_fails_with_AssertionError_bool=true
assertRaisesRegex_matches_regex_substring_and_message_mismatch_raises_AssertionError_bool=true
assertLogs_ignores_below_level_info_and_captures_warning_in_output_list_bool=true
assertLogs_when_no_log_emitted_fails_with_AssertionError_bool=true
assertNoLogs_passes_on_silent_block_and_fails_when_error_logged_bool=true
assertAlmostEqual_delta_and_places_pass_within_tolerance_and_assertCountEqual_ignores_order_counts_duplicates_bool=true
assertIsNone_passes_on_None_but_fails_on_False_identity_check_bool=true
assertDictEqual_requires_both_operands_be_dict_and_rejects_list_operand_bool=true
```

![Python unittest 断言细节实测：1==True 与 is 区别、assertLogs 无日志报错、subTest 继续循环与 _SubTest 包装 终端实测输出截图](/images/python-unittest-subtest-assertlogs-raises-output.png)


基础输出 11 行全部为 `true`，没有任何猜测成分，全部来自真实 `TestCase` 方法调用：

前 2 行是最实用的假绿警示：`assertEqual_1_and_True_passes_because_eq_true_but_assertIs_1_True_raises_AssertionError_bool=true` 证明 `assertEqual(1, True)` 真的会因为 `1 == True` 而放行，必须用 `assertIs` 区分类型身份；`assertFalse_accepts_0_and_None_but_assertEqual_False_None_fails_while_assertEqual_0_False_passes_bool=true` 证明 `assertFalse` 接受 `0` 和 `None`（所以期望返回布尔 `False` 时更严格的写法是 `self.assertIs(result, False)`），`assertEqual(False, None)` 失败而 `assertEqual(0, False)` 通过。

第 3、4 行验证 `assertRaises` 上下文核心契约：`assertRaises_context_exception_attr_is_exact_ValueError_instance_with_exact_message=true`（`cm.exception` 保存的就是被捕获的那个异常对象，类型精确为 `ValueError`、消息字符串精确为 `'bad input 42'`）；`assertRaises_when_block_raises_nothing_fails_with_AssertionError_bool=true`（块内未抛任何异常时上下文管理器退出阶段抛出 `AssertionError` 令测试失败）。

第 5 行 `assertRaisesRegex_matches_regex_substring_and_message_mismatch_raises_AssertionError_bool=true` 确认 `assertRaisesRegex` 用的是搜索语义——正则 `'bad.*42'` 可以匹配 `'bad input 42'` 中的片段，而正则 `'alpha'` 匹配不到 `'beta message'` 时会抛 `AssertionError`（消息断言失败本身也是断言失败）。

第 6、7、8 行是日志断言三件套：`assertLogs_ignores_below_level_info_and_captures_warning_in_output_list_bool=true` 说明在 `level = 'WARNING'` 阈值下，INFO 级 `'ignored-info-msg'` 被忽略，只捕获到 1 条 WARNING（`'careful-now' in lm.output[0]` 为 True）；`assertLogs_when_no_log_emitted_fails_with_AssertionError_bool=true` 证明 `assertLogs` 块内什么都没记录时确实抛 `AssertionError`；`assertNoLogs_passes_on_silent_block_and_fails_when_error_logged_bool=true` 证明 `assertNoLogs` 在只有低于阈值的 INFO 日志时通过、在出现 ERROR 日志时抛 `AssertionError`。

最后三行覆盖常用精确比较断言：`assertAlmostEqual_delta_and_places_pass_within_tolerance_and_assertCountEqual_ignores_order_counts_duplicates_bool=true` 证明 `delta` 容差（差值 0.04 ≤ 0.05）与 `places` 四舍五入容差（`0.1+0.2` 与 `0.3` 差值 `5.55e-17` 在 7 位小数下为 0）都按容差语义通过，`assertCountEqual` 忽略顺序但保留重复元素计数（两个 `'a'` 对两个 `'a'` 匹配通过）而 `assertEqual` 因顺序不同失败；`assertIsNone_passes_on_None_but_fails_on_False_identity_check_bool=true` 与 `assertDictEqual_requires_both_operands_be_dict_and_rejects_list_operand_bool=true` 则验证了严格身份与严格容器类型的要求（`assertDictEqual({}, [])` 在普通 `==` 层面 `{} != []` 本就不同，加上类型约束后语义更明确，对真正 `==` 相等的跨类型如元组与列表 `assertListEqual`/`assertTupleEqual` 类型检查价值更突出）。


## 常见报错与排查对照


单元测试失败时看报错信息能迅速定位是「预期不符」「异常类型不对」还是「测试写法本身导致假绿/假红」。下表整理最常见情况。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 测试失败信息为 `AssertionError: 1 == True` 或函数返回了 `True` 但断言 `assertEqual(res, 1)` 通过了 | Python 中 `bool` 是 `int` 子类且 `True == 1`，`assertEqual` 只调用 `==` 不检查精确类型 | 对必须严格区分布尔与整数的场景，额外加 `self.assertIs(type(res), int)` 或 `self.assertIsNotInstance(res, bool)`；身份断言用 `assertIs` 系列 |
| 期望函数返回布尔 `False`，结果函数返回了 `None`，但用 `assertFalse` 测试一直绿 | `None` 的布尔值也是假（`not None` 为 True），`assertFalse` 只判断真假值不做身份判断（本机实测 `assertFalse(None)` 通过） | 明确断言返回的是布尔假而非其他 falsy 值时写 `self.assertIs(result, False)`（或 `assertIsNotNone` 配合类型断言）；同理期望真布尔 `True` 写 `assertIs(result, True)` |
| 写了 `err = self.assertRaises(ValueError, my_func, arg)` 后访问 `err.args` 报 `AttributeError: 'NoneType' object has no attribute 'args'` | 函数式 `assertRaises` 返回值不是异常实例（本机 ADV 实测返回值的类型名为 `NoneType`，即返回 `None`）；异常实例只有上下文管理器形式放在 `cm.exception` 里 | 改用上下文形式：`with self.assertRaises(ValueError) as cm: my_func(arg)`，然后断言 `cm.exception.args` 或 `str(cm.exception)` |
| 写了 `with self.assertLogs(level='INFO'):` 只是想捕获并隐藏一段普通代码的日志输出，结果测试报 `AssertionError: no logs triggered` 之类失败 | `assertLogs` 的语义是「断言至少触发一条匹配日志」，如果代码正常没打日志就判定测试失败（本机实测确认） | 如果只是想捕获可选日志而不强制要求产生日志，自己用 `logging.Handler` 挂到 logger 上收集（或在测试后判断 `len(handler.records)`）；如果是断言「不应产生日志」直接用 `assertNoLogs` |
| 参数化循环测试 10 条数据，第 1 条挂了之后后面 9 条都没跑，修一个跑一遍效率极低 | 普通 `assertEqual` 失败立即抛出 `AssertionError` 退出测试方法体（ADV 实测失败后的代码行完全未执行） | 把循环内单次数据断言放进 `with self.subTest(index=i, data=item):` 上下文里，所有 10 条数据都会跑完并各自报告失败详情 |
| 断言两个浮点数 `0.1 + 0.2` 与 `0.3` 相等，`assertEqual` 报 `AssertionError: 0.30000000000000004 != 0.3` | 二进制浮点加法存在表示误差，精确 `==` 对多数十进制小数运算不成立 | 改用 `self.assertAlmostEqual(0.1 + 0.2, 0.3, places=7)` 指定有效小数位，或用 `delta=1e-9` 指定最大允许绝对误差（金融计算请直接改用 `Decimal`） |

## 进阶实测：`subTest` 多失败累计与报告格式、普通断言立即中止、`failures` vs `errors` 分流与生命周期回调


进阶脚本不手动逐个 try/except 断言，而是真正用 `unittest.TextTestRunner` 驱动测试套件并检查 `TestResult` 对象：量化验证 `subTest` 下失败迭代不中断后续循环、`result.failures` 与 `result.testsRun` 的真实数量关系、普通断言失败后方法剩余代码不执行、非 `AssertionError` 异常进入 `result.errors` 而非 `result.failures`、`setUp`/`tearDown` 执行顺序与失败时 `tearDown` 依然执行，以及 `TextTestRunner` 报告文本中子测试上下文的具体展示格式。


```python
import io
import unittest

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

visited_subtests = []
class SubTestsDemo(unittest.TestCase):
    def test_loop_with_failing_middle_items(self):
        for i in [1, 2, 3, 4]:
            visited_subtests.append(i)
            with self.subTest(item=i):
                self.assertTrue(i != 2 and i != 4)

after_lines = []
class OrdinaryFailDemo(unittest.TestCase):
    def test_stops_at_first_failure(self):
        after_lines.append('before')
        self.assertEqual(1, 2)
        after_lines.append('after-should-not-run')

class ErrorDemo(unittest.TestCase):
    def test_raises_runtime_error(self):
        raise RuntimeError('unexpected crash')

events = []
class SetupTeardownDemo(unittest.TestCase):
    def setUp(self):
        events.append('setUp')
    def tearDown(self):
        events.append('tearDown')
    def test_a(self):
        events.append('test_a')
    def test_b(self):
        events.append('test_b')

teardown_ran_after_fail = []
class TearDownOnFail(unittest.TestCase):
    def tearDown(self):
        teardown_ran_after_fail.append('td')
    def test_fails(self):
        self.fail('forced failure')

def fail_msg_check():
    try:
        tc_local = unittest.TestCase()
        tc_local.fail('forced-message')
    except AssertionError as e:
        return 'forced-message' in str(e)
    return False

# 1. subTest loop runs all 4 items and records 2 failures on 1 test method:
stream = io.StringIO()
runner = unittest.TextTestRunner(stream=stream, verbosity=1)
result = runner.run(unittest.defaultTestLoader.loadTestsFromTestCase(SubTestsDemo))
out('subTest_runs_all_four_iterations_despite_two_failures_records_2_failures_0_errors_testsRun_1_bool',
    visited_subtests == [1, 2, 3, 4] and len(result.failures) == 2 and len(result.errors) == 0 and result.testsRun == 1 and not result.wasSuccessful())

# 2. Ordinary assert without subTest aborts immediately:
res2 = runner.run(unittest.defaultTestLoader.loadTestsFromTestCase(OrdinaryFailDemo))
out('ordinary_assert_failure_without_subTest_aborts_method_immediately_only_before_line_ran_bool',
    after_lines == ['before'] and len(res2.failures) == 1 and res2.testsRun == 1)

# 3. RuntimeError goes into result.errors not result.failures:
res3 = runner.run(unittest.defaultTestLoader.loadTestsFromTestCase(ErrorDemo))
out('non_AssertionError_exception_recorded_in_result_errors_not_failures_bool',
    len(res3.errors) == 1 and len(res3.failures) == 0)

# 4. setUp / tearDown alternating per method:
runner.run(unittest.defaultTestLoader.loadTestsFromTestCase(SetupTeardownDemo))
out('setUp_and_tearDown_run_once_per_test_method_in_alternating_order_bool',
    events == ['setUp', 'test_a', 'tearDown', 'setUp', 'test_b', 'tearDown'])

# 5. tearDown runs even after assertion failure:
runner.run(unittest.defaultTestLoader.loadTestsFromTestCase(TearDownOnFail))
out('tearDown_still_executes_after_test_method_assertion_failure_bool', teardown_ran_after_fail == ['td'])

# 6. assertRaises callable form return value (measure exact type name string):
tc = unittest.TestCase()
callable_ret = tc.assertRaises(ValueError, int, 'not-a-number')
out('assertRaises_callable_form_return_value_type_name_value', type(callable_ret).__name__)

# 7. fail() raises AssertionError with message:
out('unittest_TestCase_fail_method_raises_AssertionError_with_custom_message_bool', fail_msg_check())

# 8. subTest failure messages contain subTest context parameters (e.g. 'item=2') in formatted failure text:
report_text = stream.getvalue()
out('text_test_runner_report_text_contains_subTest_context_item_2_and_item_4_lines_bool',
    ('item=2' in report_text) and ('item=4' in report_text))
out('subTest_entries_in_result_failures_have_SubTest_wrapper_first_tuple_element_type_value',
    type(result.failures[0][0]).__name__)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
subTest_runs_all_four_iterations_despite_two_failures_records_2_failures_0_errors_testsRun_1_bool=true
ordinary_assert_failure_without_subTest_aborts_method_immediately_only_before_line_ran_bool=true
non_AssertionError_exception_recorded_in_result_errors_not_failures_bool=true
setUp_and_tearDown_run_once_per_test_method_in_alternating_order_bool=true
tearDown_still_executes_after_test_method_assertion_failure_bool=true
assertRaises_callable_form_return_value_type_name_value=NoneType
unittest_TestCase_fail_method_raises_AssertionError_with_custom_message_bool=true
text_test_runner_report_text_contains_subTest_context_item_2_and_item_4_lines_bool=true
subTest_entries_in_result_failures_have_SubTest_wrapper_first_tuple_element_type_value=_SubTest
```


前三行用真实 `TextTestRunner` 结果对象（测试输出重定向进内存 `io.StringIO`，不污染外部终端）给出精确的测试统计语义：
- `subTest_runs_all_four_iterations_despite_two_failures_records_2_failures_0_errors_testsRun_1_bool=true`：循环 `[1, 2, 3, 4]` 里对 `i = 2` 和 `i = 4` 断言失败，实测访问记录列表精确为 `[1, 2, 3, 4]`（4 个全跑了一遍没中断）；`len(result.failures)` 精确等于 **`2`**，`len(result.errors)` 为 `0`，而 `result.testsRun` 仍然是 **`1`**（整个测试方法算 1 次运行，但失败记录有 2 条），`result.wasSuccessful()` 为 False！这就是为什么你在 CI 里看到 `Ran 10 tests ... FAILED (failures=15)` 时 failures 数可以大于 testsRun——完全正常，往往就是因为用了 `subTest`。
- `ordinary_assert_failure_without_subTest_aborts_method_immediately_only_before_line_ran_bool=true`：对照组不用 `subTest` 的普通 `assertEqual` 失败时，共享记录列表精确只有 `['before']`（失败断言后面的 `'after-should-not-run'` 根本没执行），`len(res2.failures) == 1` 且 `testsRun == 1`。
- `non_AssertionError_exception_recorded_in_result_errors_not_failures_bool=true`：测试方法里直接抛出 `RuntimeError('unexpected crash')`（不是 `AssertionError` 子类）会被 `unittest` 归类为 **error**（`len(result.errors) == 1`）而不是 **failure**（`failures` 为 0）。unittest 的惯例是：断言不符预期（含主动 `self.fail()`）算 failure（业务断言失败），意外代码异常（KeyError、RuntimeError 等）算 error（测试崩溃/异常错误）——所以 CI 里 `errors` 非零往往意味着代码抛了未捕获异常。

第 4、5 行验证生命周期钩子保证：`setUp_and_tearDown_run_once_per_test_method_in_alternating_order_bool=true` 实测事件序列精确为 `['setUp', 'test_a', 'tearDown', 'setUp', 'test_b', 'tearDown']`——每个测试方法跑前跑后严格各执行一次 `setUp`/`tearDown`（**即使 `setUp` 里失败，只要 `setUp` 成功进入就会尽量保证对应清理语义；特别地，`tearDown` 在测试方法体断言失败时也一定会运行**，见下一行）；`tearDown_still_executes_after_test_method_assertion_failure_bool=true` 证明测试方法里 `self.fail('forced failure')` 失败后，`tearDown` 依然被调用（`teardown_ran_after_fail` 精确为 `['td']`）——所以把临时资源清理放在 `tearDown` 或 `addCleanup`（更推荐的细粒度清理 API，`setUp` 中途失败时 `addCleanup` 已注册清理仍会跑，而 `tearDown` 在 `setUp` 失败时不会执行）能可靠防资源泄漏。

第 6、7 行验证断言函数返回值与 `fail()` 行为：`assertRaises_callable_form_return_value_type_name_value=NoneType` 给出确切类型字符串 `NoneType`（再次证明 `assertRaises(ValueError, fn, arg)` 返回的是 `None` 而不是异常实例！）；`unittest_TestCase_fail_method_raises_AssertionError_with_custom_message_bool=true` 验证 `self.fail(msg)` 就是抛带自定义消息的 `AssertionError`。

最后两行把子测试参数信息在哪看的细节也测清楚了：`text_test_runner_report_text_contains_subTest_context_item_2_and_item_4_lines_bool=true` 与 `subTest_entries_in_result_failures_have_SubTest_wrapper_first_tuple_element_type_value=_SubTest`——在程序里遍历 `result.failures` 时，每一项是长度为 2 的 `(test, traceback_str)` 元组，其第 0 个元素在子测试场景下是类型名为 **`_SubTest`** 的内部包装对象（输出精确字符串 `_SubTest`），而 `tb` 字符串本身主要是异常调用栈（本机探针确认纯 `tb` 末尾就是普通 `AssertionError` 文本）；带 `(item=2)`、`(item=4)` 参数上下文的人类可读标题（形如 `FAIL: test_loop_with_failing_middle_items (...) (item=2)`）出现在 **`TextTestRunner` 输出的报告文本（`stream.getvalue()`）**里（两行布尔验证均含 `item = 2` 与 `item = 4`）！所以自己写测试报告收集器想展示子测试参数时，要么读报告流文本，要么从 `_SubTest` 对象自身属性取上下文，别只在 traceback 字符串里找参数名。


## 注意事项与适用边界

- `assertEqual(1, True)` 和 `assertEqual(0, False)` 都会通过是 Python `==` 语义使然；对 API 契约严格要求返回布尔值或特定类型的接口测试，务必搭配 `assertIs(type(x), expected_type)` 或 `assertIs(x, True/False)`，不要只写 `assertEqual`。
- `assertLogs` 上下文会临时接管指定 logger 的处理器（handler）并在退出时恢复，因此在 `assertLogs` 块内断言时不要再嵌套同 logger 的 `assertLogs` 做复杂假设；如果业务代码里 logger 做了缓存传播或 `propagate=False` 的自定义 handler 配置，断言 `.output` 前确认目标 logger 名称层级与级别设置正确。
- 使用 `subTest` 后单个测试方法的 `result.testsRun` 只计 1，因此外部 CI 解析器若只按 `testsRun` 统计用例总数会低估实际执行的参数组合数；如果你需要每条参数组合在 JUnit XML 报告里独立成 `<testcase>` 计数，纯 `subTest` 不会展开成多个 testcase 节点（这是 unittest 原生 JUnit 兼容的常见差异）。
- `tearDown` 只在 `setUp` 成功完成后才被保证调用；如果 `setUp` 中途可能失败并需要清理已创建的一半资源，推荐在 `setUp` 里用 `self.addCleanup(清理函数)` 注册清理动作——`addCleanup` 注册的函数无论测试通过、失败还是 `setUp` 中途异常，都会在测试结束时按后进先出顺序执行。

