---
title: Python unittest.mock 与 patch 实战：打在使用处命名空间、side_effect 与 autospec 边界
slug: python-unittest-mock-patch
summary: 实测 patch 命名空间规则、side_effect 耗尽与 autospec 签名检查。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10（标准库 unittest.mock）
verifiedAt: '2026-12-06'
publishedAt: '2026-12-06'
tags:
- python
- unittest
- mock
- testing
- patch
---

写 Python 单元测试用 `unittest.mock.patch` 替换外部请求、数据库调用或时间函数时，十个新手有八个踩过同一个坑：「我明明 patch 了那个函数，为什么测试里它还是真跑了？！」答案就一句话——**patch 要打在「被测代码查找这个名字的地方」，而不是「函数定义的地方」**。

除了命名空间问题，`side_effect` 列表用完后抛什么错、和 `return_value` 同时给了谁优先、`autospec=True` 到底帮你拦什么、`patch.multiple` 装饰器给函数传参按位置还是按关键字传、`MagicMock` 为什么 `list()` 不报错，这些细节也直接影响测试是真的在守护代码还是自欺欺人。

本文在 Python 3.13.10 下用真实写入临时目录的两个模块做跨模块导入测试，把 `patch`、`patch.object`、`patch.dict`、`patch.multiple`、`side_effect`、`autospec` 和 `MagicMock` 的关键边界全部实跑验证。

## 操作与核心参数

日常单元测试最稳妥的 patch 姿势（记住「在哪用就在哪 patch」）：

```python
from unittest import mock
from unittest.mock import patch, DEFAULT

# 假设被测文件 myapp/order_service.py 里写的是：
#   from myapp.payment_client import charge      # 名字被绑定进 order_service 命名空间
#   def pay(amount):
#       return charge(amount)

# 正确：patch 被测模块里的引用名
with patch("myapp.order_service.charge", autospec=True, return_value={"paid": True}) as m_charge:
    from myapp import order_service
    result = order_service.pay(99)
    m_charge.assert_called_once_with(99)

# 错误示范：如果 patch("myapp.payment_client.charge") 对上面那种 from ... import 写法不会生效，
# 因为 order_service.charge 仍然指向原函数对象！

# side_effect 场景：模拟「第一次超时抛异常，第二次重试成功」
with patch("myapp.order_service.charge", autospec=True) as m_charge:
    m_charge.side_effect = [TimeoutError("gateway timeout"), {"paid": True}]
    # 第一次调用抛 TimeoutError，第二次调用返回 {"paid": True}

# 多个相关对象需要替换时：用上下文管理器或 patch.dict 按名字管理，避免堆叠 @patch 顺序写反
with (
    patch("myapp.order_service.charge", return_value="ok") as m_pay,
    patch.dict("os.environ", {"APP_ENV": "test"}, clear=False),
):
    pass
```

| 参数 / 用法 | 真实行为规则 | 本机实测结果 |
|---|---|---|
| patch 打在使用方模块（`from x import f` 后） | 替换使用方命名空间中的局部变量名引用 | `from` 导入方立即返回 mock 值，patch 定义处则对它无效 |
| `side_effect` 传列表 | 每次调用依次弹出列表一项；元素为异常实例则抛出；列表耗尽后抛 StopIteration | 前两项返回 r1、r2，异常项抛 ValueError，第 4 次抛 StopIteration |
| `side_effect` 与 `return_value` 同时设置 | `side_effect` 优先；`side_effect` 返回 `DEFAULT` 时才回退用 `return_value` | `side_effect` 生效得 SIDE_VAL，返回 `DEFAULT` 后得 RET_VAL |
| `autospec=True` 参数签名检查 | 生成带原函数参数签名的 mock，按真实签名校验调用参数个数与关键字名 | 传多余位置参数被拦截抛 TypeError，普通 Mock 照单全收 |
| `patch.multiple` 值用 `DEFAULT` vs 显式 mock | `DEFAULT` 项自动创建 mock 并作为关键字参数注入装饰函数；显式 mock 只替换属性不注入 | Python 3.13 装饰器注入位置参数个数为 0，仅 `fn_a,fn_b` 关键字 |
| `patch.object` 替换 `@property` | 属性描述符定义在类上，patch 实例属性会因 property 只读抛 AttributeError | patch 类加 `PropertyMock` 成功；直接 patch 实例报 AttributeError |

## 基础实测：命名空间命中对比、自动还原、side_effect 序列与 autospec 校验

脚本在沙盒临时目录写入 `service_api.py`（定义函数）、`consumer.py`（用 `from service_api import fetch_value` 导入后调用）和 `consumer_mod.py`（用 `import service_api` 模块属性调用）三个真实 Python 模块并加入 `sys.path` 导入，分别 patch 定义处和使用处对比返回值，再测试装饰器注入、异常退出恢复、`side_effect` 各种分支、`autospec` 与调用参数记录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
from pathlib import Path
from unittest import mock
from unittest.mock import DEFAULT, MagicMock, patch

LAB = Path.cwd() / 'mock_lab'
LAB.mkdir()
(LAB / 'service_api.py').write_text(
    "def fetch_value():\n"
    "    return 'REAL_SOURCE'\n"
    "\n"
    "def add_pair(a, b=10):\n"
    "    return a + b\n",
    encoding='utf-8',
)
(LAB / 'consumer.py').write_text(
    "from service_api import fetch_value\n"
    "def run_job():\n"
    "    return fetch_value()\n",
    encoding='utf-8',
)
(LAB / 'consumer_mod.py').write_text(
    "import service_api\n"
    "def run_job():\n"
    "    return service_api.fetch_value()\n",
    encoding='utf-8',
)
sys.path.insert(0, str(LAB))
import service_api
import consumer
import consumer_mod

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

out('baseline_consumer_result', consumer.run_job())
out('baseline_consumer_mod_result', consumer_mod.run_job())

# Patch definition module (service_api.fetch_value)
with patch('service_api.fetch_value', return_value='PATCHED_SRC'):
    in_def_src = consumer_mod.run_job()
    in_def_from = consumer.run_job()
out('patch_def_site_affects_module_import_caller', in_def_src)
out('patch_def_site_affects_from_import_caller', in_def_from)
out('patch_restores_original_after_with', consumer_mod.run_job() == 'REAL_SOURCE' and consumer.run_job() == 'REAL_SOURCE')

# Patch where looked up (consumer.fetch_value)
with patch('consumer.fetch_value', return_value='PATCHED_USE_SITE'):
    out('patch_use_site_from_import_caller_result', consumer.run_job())
    try:
        raise RuntimeError('boom inside patch block')
    except RuntimeError:
        pass
out('patch_use_site_restored_after_exit', consumer.run_job() == 'REAL_SOURCE')

# Exception safety of patch restoration
try:
    with patch('consumer_mod.fetch_value' if hasattr(consumer_mod, 'fetch_value') else 'service_api.fetch_value'):
        raise ValueError('forced')
except ValueError:
    pass
out('patch_restores_on_exception_exit', consumer_mod.run_job() == 'REAL_SOURCE')

# Decorator injection
@patch('consumer.fetch_value')
def call_with_decorator(m):
    m.return_value = 'DECO_VAL'
    return consumer.run_job(), isinstance(m, MagicMock)
res_deco, is_mock = call_with_decorator()
out('patch_decorator_injects_mock_and_works', res_deco == 'DECO_VAL' and is_mock)

# side_effect list, exhaustion -> StopIteration
m = mock.Mock()
m.side_effect = ['r1', 'r2', ValueError('bad_item')]
c1 = m()
c2 = m()
try:
    m()
    e3 = 'no_exc'
except Exception as e:
    e3 = type(e).__name__
try:
    m()
    e4 = 'no_exc'
except Exception as e:
    e4 = type(e).__name__
out('side_effect_first_two_values', f'{c1},{c2}')
out('side_effect_third_element_exception_type', e3)
out('side_effect_exhausted_fourth_call_exception_type', e4)

# side_effect vs return_value priority and DEFAULT fallback
m2 = mock.Mock(return_value='RET_VAL', side_effect=lambda: 'SIDE_VAL')
r_side = m2()
m2.side_effect = lambda: DEFAULT
r_def = m2()
out('side_effect_beats_return_value', r_side == 'SIDE_VAL')
out('side_effect_returning_DEFAULT_uses_return_value', r_def == 'RET_VAL')

# side_effect receives same arguments
m3 = mock.Mock(side_effect=lambda x, y=0: x + y)
out('side_effect_function_receives_args_sum', m3(3, y=4))

# autospec signature checking
m_plain = mock.Mock(return_value='X')
m_plain('wrong', extra=123)  # plain Mock accepts anything
out('plain_mock_accepts_arbitrary_args', m_plain.called)

with patch.object(service_api, 'add_pair', autospec=True, return_value=999) as m_spec:
    ok_call = service_api.add_pair(5, b=2)
    try:
        service_api.add_pair(1, 2, 3, 4)
        err_spec = 'no_exc'
    except Exception as e:
        err_spec = type(e).__name__
out('autospec_correct_call_uses_return_value', ok_call == 999)
out('autospec_wrong_args_rejected_exception', err_spec)

# call inspection
mc = mock.Mock()
mc('first', k=1)
mc(2)
out('mock_call_count_after_two_calls', mc.call_count)
out('mock_call_args_list_first_str', str(mc.call_args_list[0]))

# Identity restoration
orig_fn = service_api.fetch_value
with patch.object(service_api, 'fetch_value', return_value='OBJ_PATCH'):
    diff_inside = service_api.fetch_value is not orig_fn
same_after = service_api.fetch_value is orig_fn
out('patch_object_swaps_and_restores_exact_object_identity', diff_inside and same_after)

assert consumer.run_job() == 'REAL_SOURCE'
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
baseline_consumer_result=REAL_SOURCE
baseline_consumer_mod_result=REAL_SOURCE
patch_def_site_affects_module_import_caller=PATCHED_SRC
patch_def_site_affects_from_import_caller=REAL_SOURCE
patch_restores_original_after_with=true
patch_use_site_from_import_caller_result=PATCHED_USE_SITE
patch_use_site_restored_after_exit=true
patch_restores_on_exception_exit=true
patch_decorator_injects_mock_and_works=true
side_effect_first_two_values=r1,r2
side_effect_third_element_exception_type=ValueError
side_effect_exhausted_fourth_call_exception_type=StopIteration
side_effect_beats_return_value=true
side_effect_returning_DEFAULT_uses_return_value=true
side_effect_function_receives_args_sum=7
plain_mock_accepts_arbitrary_args=true
autospec_correct_call_uses_return_value=true
autospec_wrong_args_rejected_exception=TypeError
mock_call_count_after_two_calls=2
mock_call_args_list_first_str=call('first', k=1)
patch_object_swaps_and_restores_exact_object_identity=true
```

![Python unittest.mock 与 patch 实战：打在使用处命名空间、side_effect 与 autospec 边界 终端实测输出截图](/images/python-unittest-mock-patch-output.png)


前四行输出就是「为什么我的 patch 没生效」的标准答案。基线状态下两个模块调用 `run_job()` 都返回 `REAL_SOURCE`。当我们执行 `with patch('service_api.fetch_value', return_value='PATCHED_SRC')`（**patch 定义处**）时：
- 用 `import service_api` 后每次走 `service_api.fetch_value()` 查属性的 `consumer_mod` 成功被替换成 `PATCHED_SRC`（`patch_def_site_affects_module_import_caller=PATCHED_SRC`）；
- 而用 `from service_api import fetch_value` 提前把函数对象绑进自己模块全局字典的 `consumer`，调用结果依然是真实函数返回值 `REAL_SOURCE`（`patch_def_site_affects_from_import_caller=REAL_SOURCE`）！因为 patch 只换了 `service_api` 字典里的键 `'fetch_value'`，`consumer` 字典里的键 `'fetch_value'` 还指着原函数对象，根本没动！

反过来，当我们改成 `patch('consumer.fetch_value', return_value='PATCHED_USE_SITE')`（**patch 使用处**）时，`consumer.run_job()` 立刻返回 `'PATCHED_USE_SITE'`（`patch_use_site_from_import_caller_result=PATCHED_USE_SITE`）。所以记死这条规则：**`import mod` 形式在被测模块里就 patch `被测模块.mod.函数` 或定义模块路径都行（因为每次查属性），但 `from mod import f` 形式必须 patch `被测模块.f`**。

自动恢复能力完全值得信赖：`with` 正常退出、块内主动 `raise RuntimeError` 或 `ValueError` 异常退出后，原函数都被准确还原（`patch_restores_original_after_with=true`、`patch_restores_on_exception_exit=true`），而且恢复后连 `service_api.fetch_value is 原函数对象` 的内存身份都完全一致（`patch_object_swaps_and_restores_exact_object_identity=true`）。装饰器形式 `@patch('consumer.fetch_value')` 会自动把创建的 `MagicMock` 作为参数传给被装饰函数（实测类型是 `MagicMock` 且设置 `return_value` 生效：`patch_decorator_injects_mock_and_works=true`）。

`side_effect` 系列结论（写重试测试必看）：
- 列表模式 `[ 'r1', 'r2', ValueError('bad_item') ]`：第 1、2 次调用返回 `'r1'`、`'r2'`（`side_effect_first_two_values=r1,r2`）；第 3 次因为弹出的元素是异常实例，所以**抛出 `ValueError`**（`side_effect_third_element_exception_type=ValueError`）；列表已经空了之后第 4 次再调用 mock，抛的是 **`StopIteration`**（`side_effect_exhausted_fourth_call_exception_type=StopIteration`）——而不是继续返回最后一项 `'r2'` 或 `'bad'`！很多模拟「有限次数重试」的测试断言写成「循环 5 次」结果第 4 次意外 `StopIteration` 挂掉，就是这个原因。如果不想抛 StopIteration 而是重复最后一项，把 `side_effect` 写成一个自定义函数维护计数器自己返回即可。
- `return_value` 与 `side_effect` 的优先级：两者同时设置时 `side_effect` 赢（`side_effect_beats_return_value=true`）；但如果让 `side_effect` 函数对「普通情况」返回 `unittest.mock.DEFAULT` 常量，mock 就会自动回退使用 `return_value`（`side_effect_returning_DEFAULT_uses_return_value=true`）——这让你能只为少数特殊参数写分支逻辑，其余走统一返回值。
- `side_effect` 函数原样接收传给 mock 的实参和关键字参数（`lambda x, y=0: x + y` 对 `m3(3, y=4)` 算出 `7`，`side_effect_function_receives_args_sum=7`）。

autospec=True 强烈建议日常开启：普通 `Mock` 完全不检查调用签名，传 `'wrong'` 位置参数加 extra=123 多余关键字参数也一声不吭（`plain_mock_accepts_arbitrary_args=true`）——这意味着将来你把被测函数改名叫 `user_id` 而测试还在传 uid=1，测试照样绿灯假通过。开了 autospec=True 后，mock 严格按原函数 `add_pair(a, b=10)` 签名检查：合法调用拿到 `return_value`（`autospec_correct_call_uses_return_value=true`），多传位置参数立刻抛 `TypeError`（`autospec_wrong_args_rejected_exception=TypeError`）。最后调用记录检查也很方便：两次调用后 `call_count` 为 2，`call_args_list[0]` 转成字符串是清晰的 `call('first', k=1)`（`mock_call_args_list_first_str=call('first', k=1)`），断言时直接用 `mc.assert_called_with(...)` 或 `mc.assert_called_once_with(...)` 即可。


## 常见报错与排查对照

使用 `unittest.mock` 写测试时最常见的假通过或意外报错场景：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `with patch("pkg.api.requests.get")` 后测试里还是发起了真实 HTTP 请求 | 被测模块写的是 `import requests` 但具体导入别名或模块路径不匹配，或写成 `from requests import get` | 打开被测源文件看它的 import 语句：是 `from requests import get` 就 patch `被测模块.get` |
| `side_effect=[1, 2]` 只调了两次想再确认一下第三次，结果测试因 StopIteration 崩掉 | `side_effect` 列表迭代耗尽后默认抛出 `StopIteration` | 根据预期精确设置列表长度，或改用函数型 `side_effect` 自己控制返回/耗尽逻辑 |
| 被测代码重构改了函数参数名，单测传旧关键字参数居然一直没红 | 普通 `Mock()` 接收任意参数不做签名校验 | 给 `patch` / `patch.object` 统一加 `autospec=True` 让 mock 按真实函数签名拦截错误调用 |
| 测试 patch 了 `time.time`，同进程另一个没用完的测试并发跑时时间也乱了 | 全局 patch 修改的是模块属性对象，进程内并行执行测试会互相污染 | 不要在多线程并发测试里全局 patch 同一目标；用 pytest-xdist 多进程隔离或依赖注入替代 |
| 在异步函数 `async def` 上用 `patch` 返回普通 Mock，await 结果报 TypeError | 被 patch 的原对象是协程函数，普通 `Mock` 返回值不可 await | Python 3.8+ 对异步目标 `patch` 会自动使用 `AsyncMock`（或显式传 `new_callable=AsyncMock`） |

## 进阶实战：patch.dict 环境隔离、patch.multiple 注入规则与 MagicMock/PropertyMock 边界

进阶脚本验证 `patch.dict` 对普通 dict、`os.environ` 和 `clear=True` 的修改与还原；深入 `patch.multiple` 装饰器在 Python 3.13 的参数注入方式；测试 `MagicMock` 与 `Mock` 在 `len`/`bool`/迭代上的默认差异、`PropertyMock` 使用位置以及断言辅助和装饰器堆叠顺序。

```python
import os
import sys
from pathlib import Path
from unittest import mock
from unittest.mock import DEFAULT, MagicMock, PropertyMock, call, patch

LAB = Path.cwd() / 'adv_mock_lab'
LAB.mkdir()
(LAB / 'multi_mod.py').write_text(
    "def fn_a(x):\n"
    "    return 'real_a_' + str(x)\n"
    "\n"
    "def fn_b(x):\n"
    "    return 'real_b_' + str(x)\n",
    encoding='utf-8',
)
sys.path.insert(0, str(LAB))
import multi_mod

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. patch.dict on dict and os.environ with clear=True
d = {'keep': 'yes', 'temp': 'old'}
with patch.dict(d, {'temp': 'new', 'added': '1'}):
    inside_kv = f"{d['keep']},{d['temp']},{d.get('added')}"
out('patch_dict_inside_values', inside_kv)
out('patch_dict_restores_added_key_removed', 'added' not in d and d['temp'] == 'old')

with patch.dict(d, {'only': 'x'}, clear=True):
    keys_inside_clear = sorted(d.keys())
out('patch_dict_clear_true_inside_keys', ','.join(keys_inside_clear))
out('patch_dict_clear_true_restores_original_keys', sorted(d.keys()))

os.environ['DT_MOCK_ENV_KEY'] = 'orig_val'
try:
    with patch.dict(os.environ, {'DT_MOCK_ENV_KEY': 'mocked', 'DT_MOCK_NEW': '1'}):
        inside_env = (os.environ['DT_MOCK_ENV_KEY'], os.environ.get('DT_MOCK_NEW'))
    after_env = (os.environ['DT_MOCK_ENV_KEY'], os.environ.get('DT_MOCK_NEW'))
    out('patch_dict_environ_inside_pair', ','.join(inside_env))
    out('patch_dict_environ_after_pair', ','.join(str(x) for x in after_env))
finally:
    os.environ.pop('DT_MOCK_ENV_KEY', None)

# 2. patch.multiple with DEFAULT injects mocks in sorted keyword-name order
with patch.multiple('multi_mod', fn_b=DEFAULT, fn_a=DEFAULT) as m_dict:
    # context manager form returns dict of mocks keyed by attribute name
    out('patch_multiple_context_manager_returns_dict_keys', ','.join(sorted(m_dict.keys())))

# Decorator form with DEFAULT -> inspect what Python 3.13 actually injects (args vs kwargs)
@patch.multiple('multi_mod', fn_b=DEFAULT, fn_a=DEFAULT)
def check_order(*args, **kwargs):
    pos_count = len(args)
    kw_keys = sorted(kwargs.keys())
    a_bound_to_arg_kw = ('fn_a' in kwargs and multi_mod.fn_a is kwargs['fn_a'])
    if 'fn_a' in kwargs:
        kwargs['fn_a'].return_value = 'KW_A_MOCK_RET'
        which_fn_returns_kw_mock = 'fn_a' if multi_mod.fn_a(1) == 'KW_A_MOCK_RET' else 'other'
    else:
        which_fn_returns_kw_mock = 'none'
    return pos_count, ','.join(kw_keys), a_bound_to_arg_kw, which_fn_returns_kw_mock

pos_c, kw_ks, a_bound, which_fn = check_order()
out('patch_multiple_decorator_positional_args_count', pos_c)
out('patch_multiple_decorator_kwargs_keys_sorted', kw_ks)
out('patch_multiple_decorator_kw_fn_a_is_module_mock', a_bound)
out('patch_multiple_decorator_kw_mock_return_value_takes_effect_on', which_fn)

# Explicit mock object value vs DEFAULT: explicit object is patched in place and NOT injected into kwargs
explicit_m = MagicMock(return_value='EXPLICIT_RET')
@patch.multiple('multi_mod', fn_b=explicit_m, fn_a=DEFAULT)
def check_explicit(*args, **kwargs):
    return len(args), sorted(kwargs.keys()), multi_mod.fn_b(99) == 'EXPLICIT_RET'

ec, ek, e_ok = check_explicit()
out('patch_multiple_explicit_mock_not_injected_into_kwargs_keys', ','.join(ek))
out('patch_multiple_explicit_mock_positional_args_count', ec)
out('patch_multiple_explicit_mock_used_directly_for_fn_b', e_ok)
out('patch_multiple_restores_both_functions', multi_mod.fn_a(1) == 'real_a_1' and multi_mod.fn_b(1) == 'real_b_1')

# 3. MagicMock default behaviors
m = MagicMock()
out('magicmock_default_len', len(m))
out('magicmock_default_bool', bool(m))
try:
    default_list_result = list(m)
    iter_err = f'no_exc_len_{len(default_list_result)}'
except Exception as e:
    iter_err = type(e).__name__
out('magicmock_unconfigured_list_result', iter_err)
plain_m = mock.Mock()
try:
    _ = list(plain_m)
    plain_iter_res = 'no_exc'
except Exception as e:
    plain_iter_res = type(e).__name__
out('plain_non_magic_Mock_iter_result', plain_iter_res)
m_iter = MagicMock()
m_iter.__iter__.return_value = [10, 20, 30]
l1 = list(m_iter)
l2 = list(m_iter)
out('magicmock_iter_return_list_is_reiterable_twice', l1 == l2 and l1 == [10, 20, 30])
child_same = (m() is m())
out('magicmock_repeated_calls_return_same_child_mock', child_same)

# 4. PropertyMock vs patching instance attribute on property
class Config:
    @property
    def url(self):
        return 'https://real.example'

c = Config()
with patch.object(Config, 'url', new_callable=PropertyMock, return_value='https://mock.example'):
    out('propertymock_on_class_overrides_property_read', c.url == 'https://mock.example')

# Patching instance attribute directly on data descriptor (property) -> AttributeError
try:
    with patch.object(c, 'url', 'https://inst.example'):
        out('patch_instance_property_value', c.url)
except Exception as e:
    out('patch_instance_property_error_type', type(e).__name__)

# 5. assert_called_once_with failure detection and any_order
mc = mock.Mock()
mc(1, a=2)
try:
    mc.assert_called_once_with(1, a=2)
    once_ok_first = True
except AssertionError:
    once_ok_first = False
mc(3)
try:
    mc.assert_called_once_with(1, a=2)
    once_after_two = True
except AssertionError:
    once_after_two = False
out('assert_called_once_passes_at_one_call', once_ok_first)
out('assert_called_once_raises_after_second_call', not once_after_two)

mc2 = mock.Mock()
mc2('b')
mc2('a')
try:
    mc2.assert_has_calls([call('a'), call('b')], any_order=True)
    any_order_ok = True
except AssertionError:
    any_order_ok = False
try:
    mc2.assert_has_calls([call('a'), call('b')], any_order=False)
    strict_order_ok = True
except AssertionError:
    strict_order_ok = False
out('assert_has_calls_any_order_true_passes', any_order_ok)
out('assert_has_calls_strict_order_fails_when_reversed', not strict_order_ok)

# 6. Nested patch decorators injection order (bottom decorator maps to first parameter)
(LAB / 'mod_top.py').write_text("def t():\n    return 'T'\n", encoding='utf-8')
(LAB / 'mod_bot.py').write_text("def b():\n    return 'B'\n", encoding='utf-8')
sys.path.insert(0, str(LAB))
import mod_top, mod_bot

@patch('mod_top.t')
@patch('mod_bot.b')
def nested(a1, a2):
    # bottom decorator is mod_bot.b, so a1 should be mock of mod_bot.b and a2 mock of mod_top.t
    return (mod_bot.b is a1, mod_top.t is a2, a1 is not a2)

n1, n2, n3 = nested()
out('stacked_patch_first_arg_is_bottom_decorator_target', n1 and n3)
out('stacked_patch_second_arg_is_top_decorator_target', n2)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
patch_dict_inside_values=yes,new,1
patch_dict_restores_added_key_removed=true
patch_dict_clear_true_inside_keys=only
patch_dict_clear_true_restores_original_keys=['keep', 'temp']
patch_dict_environ_inside_pair=mocked,1
patch_dict_environ_after_pair=orig_val,None
patch_multiple_context_manager_returns_dict_keys=fn_a,fn_b
patch_multiple_decorator_positional_args_count=0
patch_multiple_decorator_kwargs_keys_sorted=fn_a,fn_b
patch_multiple_decorator_kw_fn_a_is_module_mock=true
patch_multiple_decorator_kw_mock_return_value_takes_effect_on=fn_a
patch_multiple_explicit_mock_not_injected_into_kwargs_keys=fn_a
patch_multiple_explicit_mock_positional_args_count=0
patch_multiple_explicit_mock_used_directly_for_fn_b=true
patch_multiple_restores_both_functions=true
magicmock_default_len=0
magicmock_default_bool=true
magicmock_unconfigured_list_result=no_exc_len_0
plain_non_magic_Mock_iter_result=TypeError
magicmock_iter_return_list_is_reiterable_twice=true
magicmock_repeated_calls_return_same_child_mock=true
propertymock_on_class_overrides_property_read=true
patch_instance_property_error_type=AttributeError
assert_called_once_passes_at_one_call=true
assert_called_once_raises_after_second_call=true
assert_has_calls_any_order_true_passes=true
assert_has_calls_strict_order_fails_when_reversed=true
stacked_patch_first_arg_is_bottom_decorator_target=true
stacked_patch_second_arg_is_top_decorator_target=true
```


`patch.dict` 非常适合做环境变量和全局配置字典的临时隔离。对普通字典 `{'keep': 'yes', 'temp': 'old'}` patch 进新键和覆盖值后，块内键值是 `yes,new,1`（`patch_dict_inside_values=yes,new,1`），退出 `with` 后新增键 `added` 被自动移除、`temp` 恢复原值 `'old'`（`patch_dict_restores_added_key_removed=true`）。传 clear=True 时进入块内会先清空整个字典，所以块内键列表只剩 `only`（`patch_dict_clear_true_inside_keys=only`），退出后原字典完整还原成 `['keep', 'temp']`（`patch_dict_clear_true_restores_original_keys`）。直接对 `'os.environ'` 或 `os.environ` 对象做 `patch.dict` 同样生效且安全：块内目标环境变量变为 `mocked`、新变量值为 `1`，退出后原值恢复为 `orig_val` 且新加的键变成 `None`（不存在，`patch_dict_environ_after_pair=orig_val,None`）。这比手动 `os.environ['X'] = ...` 忘了在 `finally` 里恢复干净太多了！

`patch.multiple` 在 Python 3.13 下的行为有两个非常明确的实测结论，直接纠正网上流传的旧说法：
- **装饰器形式不是按位置参数传 mock**：`@patch.multiple('multi_mod', fn_b=DEFAULT, fn_a=DEFAULT)` 装饰的函数收到的**位置参数个数是 0**（`patch_multiple_decorator_positional_args_count=0`），所有 `DEFAULT` 项都通过**关键字参数**传进去，键名就是属性名（排序后 `'fn_a,fn_b'`，`patch_multiple_decorator_kwargs_keys_sorted=fn_a,fn_b`）。因为按名字传键，所以调用处写 `fn_b` 在前还是 `fn_a` 在前根本不影响对应关系——`kwargs['fn_a']` 正好就是模块里被替换后的 `fn_a` mock（`patch_multiple_decorator_kw_fn_a_is_module_mock=true`），给它设 `return_value` 后调用 `fn_a` 立即生效（`patch_multiple_decorator_kw_mock_return_value_takes_effect_on=fn_a`）。
- **`DEFAULT` 与显式 mock 对象的区别**：只有值写 `DEFAULT` 的属性才会「自动造一个 mock 并注入给被测函数参数」。如果你在 `patch.multiple` 里直接传了一个现成的 `explicit_m = MagicMock(...)`，它**不会**被当成额外参数注入函数（函数收到的关键字参数键只剩 `'fn_a'`，没有 `'fn_b'`，见 `patch_multiple_explicit_mock_not_injected_into_kwargs_keys=fn_a`），而是直接用这个 `explicit_m` 去替换模块里的 `fn_b` 并让返回值生效（`patch_multiple_explicit_mock_used_directly_for_fn_b=true`）。退出后两个函数都恢复原实现（`patch_multiple_restores_both_functions=true`）。

`MagicMock` 与 `Mock` 的默认魔法方法差异也很实用：
- `MagicMock` 预置了常见魔法方法的默认返回值：`len(m)` 返回整数 `0`（`magicmock_default_len=0`），`bool(m)` 返回 `True`（`magicmock_default_bool=true`），未配置时 `list(m)` **不会报错，而是返回空列表**（`magicmock_unconfigured_list_result=no_exc_len_0`）！而普通 `mock.Mock()` 没有预置迭代魔法方法，`list(plain_Mock())` 直接抛 **`TypeError`**（`plain_non_magic_Mock_iter_result=TypeError`）。所以测试里看到 `TypeError: object is not iterable`，多半是用了 `Mock()` 去替一个函数返回值/可迭代对象，换 `MagicMock()` 或配 `__iter__` 即可。
- 给 `m_iter.__iter__.return_value` 直接赋普通列表 `[10, 20, 30]` 后，连续调用 `list(m_iter)` 两次都能拿到完整列表（`magicmock_iter_return_list_is_reiterable_twice=true`）——MagicMock 对 `__iter__` 做了包装，每次迭代会重新调 `iter(列表)`，不像裸迭代器 `iter([1,2])` 用完一次就空了！
- 同一个 mock 每次被调用默认返回**同一个子 mock**（`m() is m()` 为 True：`magicmock_repeated_calls_return_same_child_mock=true`），方便链式调用断言，但也意味着不同测试间复用 mock 时子 mock 上的调用记录会累积，注意每次重置 `m.reset_mock()`。

属性、断言与装饰器堆叠最后四点：
1. 替换只读 `@property` 要用 `PropertyMock` 并打在**类**上：`patch.object(Config, 'url', new_callable=PropertyMock, return_value='https://mock.example')` 后实例 `c.url` 成功返回 mock 值（`propertymock_on_class_overrides_property_read=true`）；想直接 patch **实例**属性 `patch.object(c, 'url', '...')` 会撞 property 数据描述符的只读限制抛 `AttributeError`（`patch_instance_property_error_type=AttributeError`）。
2. 断言辅助诚实可靠：`assert_called_once_with` 在只调 1 次时通过，调了第 2 次后再断言会抛 `AssertionError`（`assert_called_once_raises_after_second_call=true`）；`assert_has_calls(..., any_order=True)` 允许乱序匹配通过，默认严格顺序在调用顺序颠倒时报错（`assert_has_calls_any_order_true_passes=true`、`assert_has_calls_strict_order_fails_when_reversed=true`）。
3. 嵌套 `@patch` 装饰器的参数顺序是**从下往上**注入的：上面写 `@patch('mod_top.t')`、下面写 `@patch('mod_bot.b')` 时，函数第一个参数 `a1` 对应的是最下面的 `mod_bot.b`（`stacked_patch_first_arg_is_bottom_decorator_target=true`），第二个参数 `a2` 才是上面的 `mod_top.t`（`stacked_patch_second_arg_is_top_decorator_target=true`）。堆叠超过两层时极易写反变量名让测试测错对象，这也是本文更推荐多用 `with patch(...)` 上下文管理器或 `patch.multiple` 按名称取值的原因。


## 注意事项与适用边界

- `patch` 默认创建的是 `MagicMock`，但 `patch` 一个类（class）时返回的是类的 mock，调用它实例化出来的实例又是另一个子 mock；对实例方法开 `autospec=True` 时注意 mock 实例上方法的第一个参数绑定差异。
- `patch.dict(os.environ, ..., clear=True)` 会临时清空进程所有环境变量（含 PATH、SystemRoot 等），块内若调用子进程或系统 API 可能因找不到 PATH 而异常失败——非必要只 patch 具体环境变量键，不要对 `os.environ` 用 `clear=True`。
- 对被装饰函数使用 `functools.wraps` 的第三方装饰器与 `patch` 嵌套组合时，签名内省（`autospec` 基于 `inspect.signature`）可能看到包装后签名；遇到签名解析问题可显式传 `spec=` 或单独包最内层函数。
- `MagicMock` 默认 `bool()` 为 `True`、`len()` 为 `0` 这类「看起来合理但不一定符合业务」的默认值有时会让 `if mock_obj:` 分支悄悄走错——对返回对象含义明确的 mock，建议显式设置 `spec=` 或明确配置 `return_value`。

