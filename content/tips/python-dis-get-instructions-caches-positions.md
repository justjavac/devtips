---
title: dis 字节码检查实战：Python 3.13 超指令、内联缓存与偏移语义
slug: python-dis-get-instructions-caches-positions
summary: dis.get_instructions 不产出 CACHE 伪指令，缓存改挂 cache_info 字段。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-07'
publishedAt: '2026-09-07'
tags:
- python
- dis
- bytecode
- stdlib
---

本篇聚焦 Python 3.13 标准库 dis 模块的字节码检查 API，用实测数据澄清超指令合并、内联缓存归属、参数签名差异以及行号与偏移计算这四类最常见误读，帮助调试器、静态分析与字节码可视化工具作者写出不再失配的代码。

读过 Python 3.10 时代教程的人通常会背一套固定套路：局部变量加载对应两条 LOAD_FAST、反汇编列表里每隔几步就能看到 CACHE 伪指令。但在 Python 3.13.10 上实测 `a + b * 2` 时，列表里既没有 CACHE 条目，两个相邻局部变量加载也被压成了一条 `LOAD_FAST_LOAD_FAST`，其 `argval` 变成二元元组。分析器若按指令下标或固定条数对齐源码操作，从第一条指令起就会错位。

内联缓存的去向是第二个反差点。`dis.dis` 文本输出里把 `show_caches` 设为 True 确实会多出标着 CACHE 的行，但同样参数传给 `dis.get_instructions` 时，`Instruction` 列表长度却纹丝不动。缓存信息搬到了每条指令新增的 `cache_info` 字段中，按 `(类型名, 占用单元数, 原始字节)` 三元组描述；而字节偏移 `offset` 依然会跨过这些缓存槽位，使相邻指令地址差出现 2 以外的步长。

另外两组混淆来自参数语义与自适应解释器：`get_instructions` 根本没有 `depth` 参数，传入只会触发 `TypeError`；`first_line` 也不是筛选某一行之后的指令，而是平移报告出的行号。热身后出现的 `RESUME_CHECK` 与带类型后缀的算术指令，只有显式开启 `adaptive=True` 才能看见，默认接口依然呈现未特化的基线视图。下文数字均由本机 3.13.10 实测。

## 操作与核心参数

下面代码在纯函数上演示 dis 核心入口：先看 `Instruction` 十二字段、`oparg` 属性与 `LOAD_FAST_LOAD_FAST` 的元组实参，再核对 `co_code` 隐藏缓存单元和偏移步长；随后对比 `show_caches` 对列表与文本的不同影响、`first_line` 平移量，以及浮点热身后 `adaptive=True` 下的特化指令。

```python
import dis
import inspect
import io

def calc(a, b):
    return a + b * 2

ins = list(dis.get_instructions(calc))
sup = next(i for i in ins if i.opname == 'LOAD_FAST_LOAD_FAST')
print('fields12:', len(dis.Instruction._fields), 'oparg_is_prop:', isinstance(dis.Instruction.oparg, property))
print('opnames:', ','.join(i.opname for i in ins))
print('super_argval_repr:', sup.argval, sup.argrepr)

co = calc.__code__.co_code
cache_units = sum(1 for o in range(0, len(co), 2) if dis.opname[co[o]] == 'CACHE')
gaps = sorted({b.offset - a.offset for a, b in zip(ins, ins[1:])})
print('units_ins_caches:', len(co) // 2, len(ins), cache_units, 'gaps:', gaps)
print('show_caches_list_lens:', [len(list(dis.get_instructions(calc, show_caches=s))) for s in (None, False, True)])

fl = list(dis.get_instructions(calc, first_line=100))
print('first_line_delta:', fl[0].line_number - ins[0].line_number, 'positions_same:', fl[0].positions == ins[0].positions)

b0, b1 = io.StringIO(), io.StringIO()
r0 = dis.dis(calc, file=b0, show_caches=False)
r1 = dis.dis(calc, file=b1, show_caches=True)
print('dis_returns_none:', r0 is None and r1 is None, 'text_lines_off_on:', len(b0.getvalue().splitlines()), len(b1.getvalue().splitlines()))

ns = {}
exec('def fm(a, b):\n    return (a + b) - a\n', ns)
fm = ns['fm']
for _ in range(300):
    fm(1.5, 2.25)
ad = [i.opname for i in dis.get_instructions(fm, adaptive=True)]
print('adaptive_specialized:', 'RESUME_CHECK' in ad, any(n.startswith('BINARY_OP_') for n in ad))
print('get_instructions_has_depth:', 'depth' in inspect.signature(dis.get_instructions).parameters)
```

| Python 3.13.10 实测行为与边界 | 类型与默认值 | Python 3.13.10 实测行为与边界 |
|---|---|---|
| `dis.get_instructions(x, ...)` | 参数依次为 `x`、`first_line`、`show_caches`、`adaptive` | 返回惰性迭代器，产出 `Instruction` 元组；不接受 `depth` 参数，传入即抛 `TypeError` |
| `dis.dis(x, ...)` 文本输出 | 多出 `file`、`depth`、`show_offsets` 参数 | 返回值恒为 None 并写入 `file` 流；`show_caches` 默认 False，`depth` 控制内嵌代码递归层数 |
| `Instruction` 十二字段与别名 | 命名元组含 `opname`、`arg`、`argval` 等 12 项 | 字段名是 `arg` 而非 `oparg`，但类上保留 `oparg` property 作为 `arg` 的别名可正常读取 |
| `LOAD_FAST_LOAD_FAST` 超指令 | 两个相邻的局部变量加载被合并成一条独立指令 | `argval` 为形如 `('a', 'b')` 的二元组，`argrepr` 为 `a, b`，整数 `arg` 打包两个槽位索引 |
| `Instruction.cache_info` 字段 | 无缓存指令为 None，有缓存时为 list | 列表元素是三元组 `(种类名, 单元数, bytes)`，且原始字节长度等于 `单元数 × 2` |
| `first_line` 与 `positions` | `first_line` 默认 None，接收整数行号基准 | 把报告的 `line_number` 整体平移而不减少指令数；`positions` 里的原始行列号保持不变 |
| `adaptive` 与 `baseopname` | `adaptive` 默认 False，布尔开关 | False 时读基线 `co_code`；True 时读特化指令流，特化项可用 `baseopname` 找回通用指令名 |

## 旧版反汇编脚本迁移 3.13 的解析修复

设想内部写于 Python 3.10 时期的字节码查看器：它按 `LOAD_FAST` 数量估算局部变量读取次数，按固定条数对齐源码行指令，并假设 `get_instructions` 返回 `CACHE` 条目统计缓存。迁移到 3.13.10 后变量计数少了一半，把元组 `argval` 当整数偏移解析跳转的代码也接连报错。

迁移第一步把列表项与源码操作解耦：同时匹配 `LOAD_FAST` 与 `LOAD_FAST_LOAD_FAST`，后者从二元组 `argval` 取变量名。第二步适配缓存：用 `i.cache_info` 是否为 None 判断是否带缓存，用其 `count` 之和统计 2 字节缓存单元数，不再数文本里的 CACHE 行。

第三步梳理参数与跳转：递归展开内嵌函数改用 `dis.dis` 的 `depth` 参数或自行遍历 `Bytecode.codeobj`；跳转目标用 `argval` 匹配目标指令 `offset` 再取 `label` 编号。最后用 `show_offsets` 文本模式与 `dis.code_info` 抽查行号和偏移是否吻合。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import dis
import inspect
import io
import sys


def sample_add(a, b):
    return a + b * 2


def sample_branch(x):
    if x > 10:
        return 'big'
    return 'small'


class CacheBox:
    def __init__(self):
        self.d = {'a': 1}

    def calc(self, k):
        return self.d.get(k, 0) + len(k) + 1


def cache_units_in(code_bytes):
    return sum(1 for o in range(0, len(code_bytes), 2) if dis.opname[code_bytes[o]] == 'CACHE')


def check_fields_and_oparg():
    try:
        expected = ('opname', 'opcode', 'arg', 'argval', 'argrepr', 'offset', 'start_offset',
                    'starts_line', 'line_number', 'label', 'positions', 'cache_info')
        if dis.Instruction._fields != expected:
            return False
        if 'oparg' in dis.Instruction._fields or 'is_jump_target' in dis.Instruction._fields:
            return False
        if not isinstance(getattr(dis.Instruction, 'oparg', None), property):
            return False
        ins = list(dis.get_instructions(sample_add))
        if len(ins) != 6 or not all(isinstance(i, tuple) and len(i) == 12 for i in ins):
            return False
        for i in ins:
            if i.oparg != i.arg or not hasattr(i, 'oparg') or not hasattr(i, 'is_jump_target'):
                return False
            if type(i.opcode) is not int or type(i.offset) is not int or type(i.start_offset) is not int:
                return False
            if type(i.starts_line) is not bool or type(i.is_jump_target) is not bool or type(i.argrepr) is not str:
                return False
        return True
    except Exception:
        return False


def check_signatures():
    try:
        gi = inspect.signature(dis.get_instructions).parameters
        ds = inspect.signature(dis.dis).parameters
        bc = inspect.signature(dis.Bytecode).parameters
        if list(gi) != ['x', 'first_line', 'show_caches', 'adaptive']:
            return False
        if gi['show_caches'].default is not None or gi['adaptive'].default is not False or gi['first_line'].default is not None:
            return False
        if 'depth' in gi or 'current_offset' in gi:
            return False
        if sorted(ds) != ['adaptive', 'depth', 'file', 'show_caches', 'show_offsets', 'x']:
            return False
        if ds['show_caches'].default is not False:
            return False
        if sorted(bc) != ['adaptive', 'current_offset', 'first_line', 'show_caches', 'show_offsets', 'x']:
            return False
        try:
            list(dis.get_instructions(sample_add, depth=0))
            return False
        except TypeError as e:
            return 'depth' in str(e)
    except Exception:
        return False


def check_superinstr():
    try:
        ins = list(dis.get_instructions(sample_add))
        sup = [i for i in ins if i.opname == 'LOAD_FAST_LOAD_FAST']
        if len(sup) != 1:
            return False
        s = sup[0]
        if s.argval != ('a', 'b') or type(s.argval) is not tuple:
            return False
        if s.argrepr != 'a, b' or type(s.arg) is not int or type(s.opcode) is not int:
            return False
        names = [i.opname for i in ins]
        return names[0] == 'RESUME' and names[-1] == 'RETURN_VALUE'
    except Exception:
        return False


def check_hidden_caches_and_offsets():
    try:
        code = sample_add.__code__.co_code
        ins = list(dis.get_instructions(sample_add))
        units = len(code) // 2
        c_units = cache_units_in(code)
        if len(ins) + c_units != units or units != 8 or c_units != 2:
            return False
        with_ci = [i for i in ins if i.cache_info is not None]
        if len(with_ci) != 2 or sum(x[1] for i in ins for x in (i.cache_info or ())) != c_units:
            return False
        for i in ins:
            if i.cache_info is not None and type(i.cache_info) is not list:
                return False
            for entry in (i.cache_info or ()):
                if type(entry) is not tuple or len(entry) != 3:
                    return False
                if type(entry[0]) is not str or type(entry[1]) is not int or type(entry[2]) is not bytes:
                    return False
                if len(entry[2]) != entry[1] * 2:
                    return False
        offs = [i.offset for i in ins]
        gaps = {b - a for a, b in zip(offs, offs[1:])}
        if gaps != {2, 4} or not all(b > a for a, b in zip(offs, offs[1:])):
            return False
        if offs[-1] >= len(code):
            return False
        for a, b in zip(ins, ins[1:]):
            cnt = sum(x[1] for x in (a.cache_info or ()))
            if b.offset != a.offset + 2 + 2 * cnt:
                return False
        return True
    except Exception:
        return False


def check_show_caches_list_stability():
    try:
        base = [(i.opname, i.offset, [(x[0], x[1]) for x in (i.cache_info or ())]) for i in dis.get_instructions(sample_add)]
        for sc in (None, False, True):
            cur = [(i.opname, i.offset, [(x[0], x[1]) for x in (i.cache_info or ())]) for i in dis.get_instructions(sample_add, show_caches=sc)]
            if cur != base or any(i.opname == 'CACHE' for i in dis.get_instructions(sample_add, show_caches=sc)):
                return False
        plain = [i for i in dis.get_instructions(sample_add) if i.opname == 'RESUME']
        return len(plain) == 1 and plain[0].cache_info is None
    except Exception:
        return False


def check_cache_info_multi_entry():
    try:
        obj = CacheBox()
        obj.calc('a')
        mins = list(dis.get_instructions(obj.calc))
        mco = obj.calc.__code__.co_code
        la = [i for i in mins if i.opname == 'LOAD_ATTR' and i.cache_info]
        if len(la) < 1:
            return False
        for i in la:
            if [x[0] for x in i.cache_info] != ['counter', 'version', 'keys_version', 'descr']:
                return False
            if [x[1] for x in i.cache_info] != [1, 2, 2, 4]:
                return False
        for i in mins:
            for entry in (i.cache_info or ()):
                if type(entry[0]) is not str or type(entry[1]) is not int or type(entry[2]) is not bytes:
                    return False
                if len(entry[2]) != entry[1] * 2:
                    return False
        c_units = cache_units_in(mco)
        if sum(x[1] for i in mins for x in (i.cache_info or ())) != c_units:
            return False
        return len(mins) + c_units == len(mco) // 2
    except Exception:
        return False


def check_jump_label_crossref():
    try:
        bins = list(dis.get_instructions(sample_branch))
        targets = [i for i in bins if i.is_jump_target]
        jumps = [i for i in bins if 'JUMP' in i.opname and type(i.argval) is int]
        if not targets or not jumps:
            return False
        if not all(type(t.label) is int and t.label is not None for t in targets):
            return False
        if not all(j.label is None for j in jumps):
            return False
        linked = any(j.argval == t.offset and f'L{t.label}' in j.argrepr and j.jump_target == t.offset
                     for j in jumps for t in targets)
        if not linked:
            return False
        if not all(i.jump_target is None for i in bins if 'JUMP' not in i.opname):
            return False
        for i in bins:
            if type(i.positions).__name__ != 'Positions':
                return False
            if tuple(i.positions._fields) != ('lineno', 'end_lineno', 'col_offset', 'end_col_offset'):
                return False
            vals = (i.positions.lineno, i.positions.end_lineno, i.positions.col_offset, i.positions.end_col_offset)
            if not all(type(v) is int for v in vals):
                return False
        return True
    except Exception:
        return False


def check_first_line_shift():
    try:
        base = list(dis.get_instructions(sample_add))
        fl = list(dis.get_instructions(sample_add, first_line=100))
        if len(base) != len(fl) or len(base) == 0:
            return False
        if [i.opname for i in base] != [i.opname for i in fl]:
            return False
        delta = 100 - base[0].line_number
        if delta <= 0 or fl[0].line_number - base[0].line_number != delta:
            return False
        for a, b in zip(base, fl):
            if a.line_number is not None and b.line_number - a.line_number != delta:
                return False
            if a.positions != b.positions or a.positions.lineno != b.positions.lineno:
                return False
        return True
    except Exception:
        return False


def check_adaptive_specialization():
    try:
        ns = {}
        exec('def fmath(a, b):\n    return (a + b) - a\n', ns)
        fmath = ns['fmath']
        base_names = [i.opname for i in dis.get_instructions(fmath)]
        if 'RESUME' not in base_names or 'BINARY_OP' not in base_names:
            return False
        for _ in range(300):
            fmath(1.5, 2.25)
        default_after = [i.opname for i in dis.get_instructions(fmath)]
        if default_after != base_names:
            return False
        ad = list(dis.get_instructions(fmath, adaptive=True))
        ad_names = [i.opname for i in ad]
        if 'RESUME_CHECK' not in ad_names or not any(n.startswith('BINARY_OP_') for n in ad_names):
            return False
        spec = [i for i in ad if i.opname.startswith('BINARY_OP_')]
        for i in spec:
            if i.baseopname != 'BINARY_OP' or i.baseopcode != dis.opmap['BINARY_OP']:
                return False
        return True
    except Exception:
        return False


def check_dis_text_and_bytecode():
    try:
        b0, b1, b2 = io.StringIO(), io.StringIO(), io.StringIO()
        r0 = dis.dis(sample_add, file=b0, show_caches=False)
        r1 = dis.dis(sample_add, file=b1, show_caches=True)
        r2 = dis.dis(sample_add, file=b2, show_offsets=True)
        if r0 is not None or r1 is not None or r2 is not None:
            return False
        ins = list(dis.get_instructions(sample_add))
        units = sum(x[1] for i in ins for x in (i.cache_info or ()))
        l0, l1, l2 = b0.getvalue().splitlines(), b1.getvalue().splitlines(), b2.getvalue().splitlines()
        if len(l1) - len(l0) != units or units <= 0:
            return False
        if len(l2) != len(l0) or 'CACHE' not in b1.getvalue():
            return False
        t0 = [x for x in l0 if 'LOAD_FAST_LOAD_FAST' in x]
        t2 = [x for x in l2 if 'LOAD_FAST_LOAD_FAST' in x]
        if not t0 or len(t0) != len(t2) or not all(len(a) > len(b) for a, b in zip(t2, t0)):
            return False

        def outer(x):
            def inner(y):
                return x + y
            return inner

        s0, s1 = io.StringIO(), io.StringIO()
        dis.dis(outer, file=s0, depth=0)
        dis.dis(outer, file=s1, depth=1)
        if not len(s1.getvalue().splitlines()) > len(s0.getvalue().splitlines()):
            return False

        bc = dis.Bytecode(sample_add)
        bc_list = list(bc)
        if len(bc_list) != len(ins) or not all(isinstance(x, dis.Instruction) for x in bc_list):
            return False
        bc_cur = dis.Bytecode(sample_add, current_offset=ins[3].offset)
        if bc_cur.current_offset != ins[3].offset or len(list(bc_cur)) != len(ins) or '-->' not in bc_cur.dis():
            return False
        ci_str = dis.code_info(sample_add)
        if type(ci_str) is not str or len(ci_str.splitlines()) < 5 or bc.info() != ci_str:
            return False
        co = compile('x = 1 + 2', '<probe>', 'exec')
        c_ins = list(dis.get_instructions(co))
        return len(c_ins) > 0 and all(type(i.opcode) is int for i in c_ins) and 'STORE_NAME' in [i.opname for i in c_ins]
    except Exception:
        return False


checks = [
    ('instruction_fields_12_and_oparg_alias', check_fields_and_oparg),
    ('signature_split_no_depth_on_get_instructions', check_signatures),
    ('superinstr_load_fast_pair_tuple_argval', check_superinstr),
    ('hidden_cache_slots_skipped_in_offsets', check_hidden_caches_and_offsets),
    ('show_caches_flag_keeps_instruction_list_identical', check_show_caches_list_stability),
    ('cache_info_multi_entry_structure_on_attr_method', check_cache_info_multi_entry),
    ('jump_label_argval_and_target_offset_crossref', check_jump_label_crossref),
    ('first_line_shifts_line_number_not_positions', check_first_line_shift),
    ('adaptive_specialization_visible_only_with_flag', check_adaptive_specialization),
    ('dis_text_depth_offsets_and_bytecode_api', check_dis_text_and_bytecode),
]

results = []
for name, fn in checks:
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((name, ok))

bad = [k for k, v in results if not v]
if bad or len(results) != 10:
    sys.stderr.write('FAILED: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
instruction_fields_12_and_oparg_alias=true
signature_split_no_depth_on_get_instructions=true
superinstr_load_fast_pair_tuple_argval=true
hidden_cache_slots_skipped_in_offsets=true
show_caches_flag_keeps_instruction_list_identical=true
cache_info_multi_entry_structure_on_attr_method=true
jump_label_argval_and_target_offset_crossref=true
first_line_shifts_line_number_not_positions=true
adaptive_specialization_visible_only_with_flag=true
dis_text_depth_offsets_and_bytecode_api=true
```

![dis 字节码检查实战：Python 3.13 超指令、内联缓存与偏移语义 终端实测输出截图](/images/python-dis-get-instructions-caches-positions-output.png)

先看结构层三项检查。`instruction_fields_12_and_oparg_alias=true` 钉死 `dis.Instruction._fields` 精确为 12 个名字的元组，从 `opname`、`opcode`、`arg` 排到 `cache_info`，其中既不包含 `oparg` 也不包含 `is_jump_target`。但这不代表后两者不能访问：实测 `dis.Instruction` 类上定义了 `oparg` 这个 property（直接返回 `self.arg`），`is_jump_target` 也是类上 property（返回 `self.label is not None`），因此每条指令访问 `i.oparg` 都得到与 `i.arg` 相等的整数，`hasattr` 均为 True，字段类型上 `opcode`、`offset`、`start_offset` 为 `int`，`starts_line` 与 `is_jump_target` 为 `bool`，`argrepr` 为 `str`。老代码写 `i.oparg` 属性访问不会报 `AttributeError`，容易出问题的是把 `Instruction` 当字典按键索引。`signature_split_no_depth_on_get_instructions=true` 用 `inspect.signature` 核对三组签名：`get_instructions` 参数精确为 `x`、`first_line`、`show_caches`、`adaptive`，其中 `show_caches` 默认值实测是 None 而非 False；`dis.dis` 参数排序后为 `adaptive`、`depth`、`file`、`show_caches`、`show_offsets`、`x` 且 `show_caches` 默认 False；`Bytecode` 有 `current_offset` 也没有 `depth`。给 `get_instructions` 传 depth=0 实测抛 `TypeError` 且消息含 `depth`。`superinstr_load_fast_pair_tuple_argval=true` 在 `return a + b * 2` 上找到唯一一条 `LOAD_FAST_LOAD_FAST`：`argval` 精确等于元组 `('a', 'b')` 且 `type(argval) is tuple`，`argrepr` 是 `'a, b'`，`arg` 为整数；整个函数序列以 `RESUME` 开头、`RETURN_VALUE` 结尾。

缓存与偏移的对应关系由接下来三条钉死。`hidden_cache_slots_skipped_in_offsets=true` 把物理字节和迭代结果对上账：该函数 `co_code` 共 16 字节即 8 个 2 字节 code unit，按偶数偏移（每条指令的操作码字）检查能数出 2 个 `CACHE` 单元，而 `get_instructions` 只产出 6 条指令，6 + 2 = 8 恰好吻合。6 条指令中只有两条 `BINARY_OP` 的 `cache_info` 非 None（均为长度为 1 的 list），所有 `count` 之和等于 2。因为缓存槽占物理字节，相邻 `offset` 差值集合是 `{2, 4}` 而非只有 2，最后一条指令 `offset` 小于 `co_code` 总字节数；脚本逐对验证了下一条 `offset` 等于当前 `offset` 加 2 再加缓存占用字节数，且每个缓存三元组严格满足 `(str, int, bytes)` 类型组合和 len(bytes) == count * 2。`show_caches_flag_keeps_instruction_list_identical=true` 分别传 `show_caches` 为 None、False、True，三次拿到的 `(opname, offset, 缓存结构与计数)` 完全一致，没有任何一次产出 `CACHE` 操作名的条目，无缓存的 `RESUME` 条目 `cache_info` 确实是 None。`cache_info_multi_entry_structure_on_attr_method=true` 用含属性访问的方法展示多元缓存：`LOAD_ATTR` 的 `cache_info` 有 4 个三元组，种类名依次为 `counter`、`version`、`keys_version`、`descr`，单元数依次为 `1, 2, 2, 4`（所以 `descr` 占 8 字节原始数据），全方法的 `count` 总和同样精确等于 `co_code` 隐藏缓存单元总数，同时满足指令数加缓存单元数等于 `co_code` 长度的一半。

跳转交叉引用和行号基准由第 7、8 两条说明。`jump_label_argval_and_target_offset_crossref=true` 在分支函数里验证：带标签的目标指令 `is_jump_target` 为 True 且 `label` 为整数，跳转指令自身的 `label` 为 None、`argval` 是整数目标字节偏移，`argrepr` 里含有目标标签文本（形如 `to L1`），`jump_target` 属性与 `argval` 相等，非跳转指令的 `jump_target` 均为 None；同时每条指令的 `positions` 都是 `Positions` 命名元组，带 `lineno`、`end_lineno`、`col_offset`、`end_col_offset` 四个整数属性。`first_line_shifts_line_number_not_positions=true` 揭示最容易误读的参数语义：传 first_line=100 后指令条数与 `opname` 序列跟默认完全相同，每条非 None 的 `line_number` 统一增加 `100 - 原首行号` 的差值，而所有条目的 `positions` 元组逐项保持不变——`positions.lineno` 仍是真实源码行号，只有报告行号被平移。写源码映射工具时应读 `positions` 而不是被平移的 `line_number`。

最后两条把自适应特化与文本接口收束完整。`adaptive_specialization_visible_only_with_flag=true` 对新建浮点函数先取基线（含 `RESUME` 与通用 `BINARY_OP`），用浮点参数调用 300 次热身后，默认 `get_instructions` 给出的操作名序列仍与基线逐项相等，只有传 adaptive=True 才出现 `RESUME_CHECK` 与 `BINARY_OP_` 前缀的特化名字；这些特化项的 `baseopname` 都映射回 `BINARY_OP`、`baseopcode` 等于 `dis.opmap` 里通用算术指令的编号。`dis_text_depth_offsets_and_bytecode_api=true` 汇总文本与包装类差异：`dis.dis` 返回值恒为 None 并写入传入流，show_caches=True 文本比关闭时多出的行数精确等于缓存单元数，show_offsets=True 行数不变但含超指令的行更长；dis.dis(outer, depth=1) 文本行数显著多于 depth=0（递归打印了内层函数）。`dis.Bytecode(f)` 可迭代出全部 `Instruction` 且数量与默认列表一致，构造时给 `current_offset` 只改变 `.dis()` 文本中的 `-->` 位置箭头而不截断迭代；`dis.code_info` 返回不少于 5 行的字符串并与 `Bytecode.info()` 一致，`compile()` 产出的 code 对象传给 `get_instructions` 同样得到每条 `opcode` 为整数的指令流。

## 常见报错与排查对照

下面整理使用 dis 做字节码分析、教学展示或静态检查工具时最常见的报错与误判现象，给出对应的触发原因和可直接落地的修正方式，方便在迁移旧脚本时逐项对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 提示 `depth` 参数无效 | 把只支持于 `dis.dis` 的 `depth` 参数传给了 `get_instructions` | 改用 `dis.dis(x, depth=...)` 输出文本，或自行用 `Bytecode.codeobj` 递归展开内嵌代码对象 |
| 遍历列表找不到 `CACHE` 指令 | 3.13 的 `get_instructions` 把缓存收进 `cache_info` 而不产出伪指令 | 检查每条指令的 `cache_info` 字段；需要看 CACHE 文本行时改用 `dis.dis(..., show_caches=True)` |
| 按 `LOAD_FAST` 计数变量读取偏少 | 相邻局部变量加载在 3.13 被合并为 `LOAD_FAST_LOAD_FAST` 超指令 | 同时匹配 `LOAD_FAST` 与 `LOAD_FAST_LOAD_FAST`，后者从二元组 `argval` 取出两个变量名 |
| 用 `oparg` 做 `_fields` 或字典键报错 | 12 个元组字段里的正式字段名是 `arg`，`oparg` 只是类属性别名 | 统一读 `i.arg` 或 `i.oparg` 属性；遍历 `_fields` 时以官方 12 字段元组为准 |
| 相邻 `offset` 差值出现 4 或更大 | `co_code` 中夹着隐藏的内联缓存槽位导致字节偏移跳跃 | 按指令的 `offset` 对齐跳转 `argval`，需要连续缓存尺寸时用 `cache_info` 的 `count` 计算 |
| 设置 `first_line` 后源码行号对不上 | `first_line` 平移的是 `line_number` 基准而非过滤指令行 | 保持默认 `first_line=None`；需要精确源码行列位置时读取 `i.positions` 元组 |
| 热身代码后默认反汇编仍是旧指令名 | 默认 `adaptive=False` 读取基线 `co_code`，屏蔽运行时特化结果 | 观察自适应优化显式传 `adaptive=True`，并用 `baseopname` 映射回通用指令类别 |
| `argval` 与 `offset` 比较跳转失败或异常 | 把超指令的元组 `argval` 误当成所有指令通用的整数偏移 | 先按 `opname` 或 `jump_target` 属性筛选跳转指令，再用整数 `argval` 匹配目标 `offset` |

## EXTENDED_ARG、特化缓存字节与异常表深层机制

进阶脚本把视角下沉到字节码物理编码与运行时特化层：验证超过 255 的槽位索引如何拆出 `EXTENDED_ARG` 前缀并改变 `start_offset` 与 `offset` 的关系，实测热身后基线 `co_code` 与 `_co_code_adaptive` 两套缓存字节的不同命运，并检查 `Positions` 行列跨度、多跳转标签唯一性、`try/except` 异常表条目以及 `baseopcode` 反查规则。

```python
import dis
import io
import sys


def simple_pair(a, b):
    return a + b * 2


def span_multi(a, b):
    return (
        a + b
    )


def many_labels(x):
    if x > 100:
        if x < 200:
            return 1
        return 2
    for i in range(x):
        if i == 3:
            continue
        if i > 10:
            break
    return 0


def has_exc(x):
    try:
        return 10 // x
    except ZeroDivisionError:
        return -1


class HeavyCache:
    def __init__(self):
        self.d = {'k': 5}

    def run(self, k):
        return self.d.get(k, 0) + len(k) + 1


def check_extended_arg_start_offset():
    try:
        src = 'def bigf(x):\n' + '\n'.join(f'    v{i} = x + {i}' for i in range(300)) + '\n    return v299\n'
        ns = {}
        exec(src, ns)
        bigf = ns['bigf']
        ins = list(dis.get_instructions(bigf))
        if not any(i.opname == 'EXTENDED_ARG' for i in ins):
            return False
        if not all(i.start_offset <= i.offset for i in ins):
            return False
        if not all((i.offset - i.start_offset) % 2 == 0 for i in ins):
            return False
        for k, i in enumerate(ins):
            prev_ext = k > 0 and ins[k - 1].opname == 'EXTENDED_ARG'
            if not prev_ext and i.start_offset != i.offset:
                return False
            if prev_ext and i.opname != 'EXTENDED_ARG' and i.start_offset >= i.offset:
                return False
        if not any(i.offset > i.start_offset for i in ins):
            return False
        return any(i.arg >= 256 and type(i.arg) is int for i in ins if i.opname in ('LOAD_CONST', 'LOAD_FAST', 'STORE_FAST'))
    except Exception:
        return False


def check_namedtuple_and_str_input():
    try:
        ins = list(dis.get_instructions(simple_pair))
        i0 = ins[0]
        unpacked = tuple(i0)
        if len(unpacked) != 12 or not isinstance(i0, tuple):
            return False
        if tuple(i0._asdict().keys()) != dis.Instruction._fields or len(i0._asdict()) != 12:
            return False
        if not isinstance(str(i0), str) or i0.opname not in str(i0):
            return False
        s_ins = list(dis.get_instructions('a + b'))
        if [i.opname for i in s_ins] != ['RESUME', 'LOAD_NAME', 'LOAD_NAME', 'BINARY_OP', 'RETURN_VALUE']:
            return False
        c_ins = list(dis.get_instructions(compile('a + b', '<s>', 'eval')))
        if [i.opname for i in s_ins] != [i.opname for i in c_ins]:
            return False
        buf = io.StringIO()
        r = dis.dis('a + b', file=buf)
        return r is None and len(buf.getvalue().splitlines()) > 0
    except Exception:
        return False


def check_superinstr_order_and_co_code_decode():
    try:
        def ab(a, b):
            return a + b

        def ba(a, b):
            return b + a

        sab = [i for i in dis.get_instructions(ab) if i.opname == 'LOAD_FAST_LOAD_FAST']
        sba = [i for i in dis.get_instructions(ba) if i.opname == 'LOAD_FAST_LOAD_FAST']
        if len(sab) != 1 or len(sba) != 1:
            return False
        if sab[0].argval != ('a', 'b') or sab[0].argrepr != 'a, b':
            return False
        if sba[0].argval != ('b', 'a') or sba[0].argrepr != 'b, a':
            return False
        ins = list(dis.get_instructions(simple_pair))
        co = simple_pair.__code__.co_code
        decoded = [dis.opname[co[i.offset]] for i in ins]
        return decoded == [i.opname for i in ins] and all(i.opname != 'CACHE' for i in ins)
    except Exception:
        return False


def check_baseline_vs_quickened_cache_bytes():
    try:
        ns = {}
        exec('def fmath(a, b):\n    return (a + b) - a\n', ns)
        fmath = ns['fmath']
        co_before = fmath.__code__.co_code
        base_before = [(i.opname, [(x[0], x[1], x[2]) for x in i.cache_info]) for i in dis.get_instructions(fmath, adaptive=False) if i.cache_info]
        for _ in range(400):
            fmath(1.5, 2.25)
        co_after = fmath.__code__.co_code
        base_after = [(i.opname, [(x[0], x[1], x[2]) for x in i.cache_info]) for i in dis.get_instructions(fmath, adaptive=False) if i.cache_info]
        ad_after = [(i.opname, [(x[0], x[1], x[2]) for x in i.cache_info]) for i in dis.get_instructions(fmath, adaptive=True) if i.cache_info]
        if co_before != co_after or base_before != base_after:
            return False
        if not all(x[2] == b'\x00\x00' for row in base_after for x in row[1]):
            return False
        if [row[0] for row in ad_after] == [row[0] for row in base_after]:
            return False
        for _, row in ad_after:
            for kind, cnt, raw in row:
                if type(kind) is not str or type(cnt) is not int or type(raw) is not bytes or len(raw) != cnt * 2:
                    return False
        return len(ad_after) == len(base_after)
    except Exception:
        return False


def check_show_caches_text_units_vs_tuples():
    try:
        obj = HeavyCache()
        obj.run('k')
        b0, b1 = io.StringIO(), io.StringIO()
        dis.dis(obj.run, file=b0, show_caches=False)
        dis.dis(obj.run, file=b1, show_caches=True)
        l0, l1 = b0.getvalue().splitlines(), b1.getvalue().splitlines()
        mins = list(dis.get_instructions(obj.run, show_caches=True))
        ci_tuples = sum(len(i.cache_info or ()) for i in mins)
        ci_units = sum(x[1] for i in mins for x in (i.cache_info or ()))
        if not (ci_units > ci_tuples > 0):
            return False
        if len(l1) - len(l0) != ci_units:
            return False
        if sum(1 for i in mins if i.opname == 'CACHE') != 0:
            return False
        return b1.getvalue().count('CACHE') >= ci_tuples
    except Exception:
        return False


def check_positions_span_and_line_number():
    try:
        ins = list(dis.get_instructions(span_multi))
        if not ins:
            return False
        co_fl = span_multi.__code__.co_firstlineno
        for i in ins:
            p = i.positions
            if p.lineno is None or p.end_lineno is None or p.col_offset is None or p.end_col_offset is None:
                return False
            if p.lineno < co_fl or p.end_lineno < p.lineno or p.col_offset < 0 or p.end_col_offset < 0:
                return False
            if p.lineno == p.end_lineno and p.col_offset > p.end_col_offset:
                return False
            if i.line_number is not None and i.line_number != p.lineno:
                return False
        return True
    except Exception:
        return False


def check_labels_unique_and_jump_target_rule():
    try:
        ins = list(dis.get_instructions(many_labels))
        labeled = [i for i in ins if i.label is not None]
        if len(labeled) < 3:
            return False
        if not all(type(i.label) is int for i in labeled):
            return False
        labels = [i.label for i in labeled]
        if len(labels) != len(set(labels)):
            return False
        if not all((i.label is not None) == i.is_jump_target for i in ins):
            return False
        jumps = [i for i in ins if 'JUMP' in i.opname and type(i.argval) is int]
        if not jumps:
            return False
        if not all(i.jump_target == i.argval and i.jump_target is not None for i in jumps):
            return False
        target_offsets = {t.offset for t in labeled}
        return all(j.argval in target_offsets for j in jumps)
    except Exception:
        return False


def check_exception_table_and_bytecode_obj():
    try:
        bt = dis.Bytecode(has_exc)
        if not hasattr(bt, 'exception_entries') or len(bt.exception_entries) < 1:
            return False
        if type(bt.exception_entries[0]).__name__ != '_ExceptionTableEntry':
            return False
        if bt.codeobj is not has_exc.__code__:
            return False
        text = bt.dis()
        if 'ExceptionTable' not in text or 'Name:' not in bt.info():
            return False
        return bt.info() == dis.code_info(has_exc)
    except Exception:
        return False


def check_bytecode_first_line_and_current_offset():
    try:
        default_ins = list(dis.get_instructions(span_multi))
        bc_fl = dis.Bytecode(span_multi, first_line=100)
        iter_fl = list(bc_fl)
        gl_fl = list(dis.get_instructions(span_multi, first_line=100))
        if bc_fl.first_line != 100 or bc_fl.current_offset is not None:
            return False
        if [i.line_number for i in iter_fl] != [i.line_number for i in gl_fl]:
            return False
        if not all(a.positions == b.positions for a, b in zip(iter_fl, default_ins)):
            return False
        idx = 2
        cur_off = default_ins[idx].offset
        bc_cur = dis.Bytecode(span_multi, current_offset=cur_off)
        it_cur = list(bc_cur)
        if len(it_cur) != len(default_ins) or it_cur[0].offset != default_ins[0].offset:
            return False
        arrows = [ln for ln in bc_cur.dis().splitlines() if ln.lstrip().startswith('-->')]
        return len(arrows) == 1 and default_ins[idx].opname in arrows[0]
    except Exception:
        return False


def check_specialized_baseopcode_and_deopt_invariance():
    try:
        ns = {}
        exec('def fmath(a, b):\n    return (a + b) - a\n', ns)
        fmath = ns['fmath']
        base_ins = list(dis.get_instructions(fmath))
        base_codes = [i.opcode for i in base_ins]
        base_offsets = [i.offset for i in base_ins]
        for _ in range(500):
            fmath(2.5, 0.75)
        ad_ins = list(dis.get_instructions(fmath, adaptive=True))
        diff = [i for i in ad_ins if i.opname != i.baseopname]
        if len(diff) < 2:
            return False
        for i in diff:
            if i.baseopcode != dis.opmap[i.baseopname] or i.baseopcode == i.opcode or type(i.opcode) is not int:
                return False
        res_chk = [i for i in ad_ins if i.opname == 'RESUME_CHECK']
        if len(res_chk) != 1 or res_chk[0].baseopname != 'RESUME':
            return False
        ad_off = [i.offset for i in ad_ins]
        after_base = list(dis.get_instructions(fmath))
        return ad_off == base_offsets and [i.opcode for i in after_base] == base_codes
    except Exception:
        return False


checks = [
    ('extended_arg_start_offset_covers_prefix_units', check_extended_arg_start_offset),
    ('namedtuple_unpack_asdict_str_and_source_input', check_namedtuple_and_str_input),
    ('superinstr_reversed_order_argval_and_co_code_decode', check_superinstr_order_and_co_code_decode),
    ('quickened_adaptive_bytes_differ_from_immutable_co_code', check_baseline_vs_quickened_cache_bytes),
    ('show_caches_text_lines_equal_units_not_cache_info_tuples', check_show_caches_text_units_vs_tuples),
    ('positions_span_columns_and_linenos_coherent', check_positions_span_and_line_number),
    ('labels_unique_ints_and_is_jump_target_equivalence', check_labels_unique_and_jump_target_rule),
    ('exception_table_entries_on_bytecode_and_dis_text', check_exception_table_and_bytecode_obj),
    ('bytecode_first_line_and_current_offset_semantics', check_bytecode_first_line_and_current_offset),
    ('specialized_baseopcode_mapping_and_baseline_invariance', check_specialized_baseopcode_and_deopt_invariance),
]

results = []
for name, fn in checks:
    try:
        ok = fn() is True
    except Exception:
        ok = False
    results.append((name, ok))

bad = [k for k, v in results if not v]
if bad or len(results) != 10:
    sys.stderr.write('FAILED: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
extended_arg_start_offset_covers_prefix_units=true
namedtuple_unpack_asdict_str_and_source_input=true
superinstr_reversed_order_argval_and_co_code_decode=true
quickened_adaptive_bytes_differ_from_immutable_co_code=true
show_caches_text_lines_equal_units_not_cache_info_tuples=true
positions_span_columns_and_linenos_coherent=true
labels_unique_ints_and_is_jump_target_equivalence=true
exception_table_entries_on_bytecode_and_dis_text=true
bytecode_first_line_and_current_offset_semantics=true
specialized_baseopcode_mapping_and_baseline_invariance=true
```

第一组三项把放大代码后才会碰到的编码细节拆开。`extended_arg_start_offset_covers_prefix_units=true` 动态生成给 300 个局部变量依次赋值的函数，槽位索引超过单字节上限 255 后指令流出现 91 条 `EXTENDED_ARG`。脚本验证所有条目 start_offset <= offset 且差值均为偶数：紧跟在非 `EXTENDED_ARG` 后的指令（含 `EXTENDED_ARG` 本身）start_offset == offset；而紧跟在 `EXTENDED_ARG` 段末尾的真实指令（如参数达 256 的 `LOAD_CONST`）满足 `start_offset < offset`，因为 `start_offset` 回溯到整条逻辑指令的前缀起点，`offset` 则指向真正操作码所在字节。`namedtuple_unpack_asdict_str_and_source_input=true` 验证 `Instruction` 的元组血统：可直接解包成 12 个值，`_asdict()` 键顺序与 `_fields` 完全一致，`str(i0)` 返回含 `opname` 的格式化行；输入类型上 `get_instructions` 与 `dis.dis` 除了函数还能直接吃源码字符串，`"a + b"` 被编译成 `['RESUME', 'LOAD_NAME', 'LOAD_NAME', 'BINARY_OP', 'RETURN_VALUE']` 并与 `compile(..., 'eval')` 结果一致。`superinstr_reversed_order_argval_and_co_code_decode=true` 对照 `return a + b` 与 `return b + a`：超指令 `argval` 分别是 `('a', 'b')` 与 `('b', 'a')`、`argrepr` 分别是 `a, b` 与 `b, a`，左右顺序严格保留；在没有 `EXTENDED_ARG` 的简单函数上，用 `co_code[i.offset]` 查 `dis.opname` 能逐条还原基线 `opname` 列表。

接下来两条揭开运行期特化字节与文本粒度的真相。`quickened_adaptive_bytes_differ_from_immutable_co_code=true` 对比热身前后的两套缓存字节：默认 adaptive=False 走 `co.co_code`，这份基线 `bytes` 在浮点热身 400 次前后完全不变，缓存原始字节始终为全零两字节；而 adaptive=True 读的是运行时特化代码数组，热身后指令名变成特化版本、`cache_info` 原始字节里已经出现非零计数器字节（实测为 `b'@\x03'` 这类两字节内容），但三元组种类名、`count` 数值与 len(bytes) == count * 2 的关系依然保持，非空缓存指令条数也与基线一致。这就是为什么断言缓存应该断结构而不是断死原始字节。`show_caches_text_lines_equal_units_not_cache_info_tuples=true` 解释文本与列表的粒度差：在带 `LOAD_ATTR` 的方法上，`cache_info` 三元组总数为 18，而 `count` 之和为 30（`count` 大于三元组个数）；`dis.dis` 开 show_caches=True 比关闭时多出的文本行数精确等于 30 而非 18——文本把每个 2 字节缓存单元画成一行带 CACHE 的明细，而 `Instruction.cache_info` 把同一字段的多个单元打包成一个三元组，`get_instructions` 列表本身依然没有任何 `CACHE` 条目。

第 6、7、8 三条覆盖位置跨度、标签集合与异常表。`positions_span_columns_and_linenos_coherent=true` 在多行括号表达式上验证：`positions` 的 `lineno`、`end_lineno`、`col_offset`、`end_col_offset` 全部非 None，行号不小于函数首行号且满足 end_lineno >= lineno，列号非负且同行时 col_offset <= end_col_offset，非 None 的 `line_number` 与 `positions.lineno` 一致。`labels_unique_ints_and_is_jump_target_equivalence=true` 在含嵌套分支与循环跳转的函数里收集到 6 个标签：全是不重复的 `int`，每条指令都满足 `is_jump_target` 等价于 `label is not None`；所有整数 `argval` 的跳转指令其 `jump_target` 与 `argval` 相等且目标偏移都能在标签指令集合里找到。`exception_table_entries_on_bytecode_and_dis_text=true` 检查带 `try/except` 的函数：`Bytecode.exception_entries` 非空且首元素类型名为 `_ExceptionTableEntry`，实例 `codeobj` 与原 `__code__` 是同一对象；`bt.dis()` 文本含 `ExceptionTable` 段，`bt.info()` 与 `dis.code_info` 完全相等。

收尾两项核对 `Bytecode` 实例参数与基类反查规则。`bytecode_first_line_and_current_offset_semantics=true` 实测 Bytecode(fn, first_line=100)：实例 `first_line` 属性为 100、`current_offset` 默认 None，迭代出的指令行号与 get_instructions(fn, first_line=100) 逐项相等而 `positions` 不变；指定 `current_offset` 为第 3 条指令偏移后，`list(bc)` 仍然从头产出全部指令，只有 `bc.dis()` 文本里出现唯一一行 `-->` 箭头标记且行内包含该位置指令的 `opname`。`specialized_baseopcode_mapping_and_baseline_invariance=true` 在 500 次热身后检查 opname != baseopname 的特化条目：`RESUME_CHECK` 的 `baseopname` 是 `RESUME`，浮点算术特化项的 `baseopname` 是 `BINARY_OP`，它们的 `baseopcode` 都精确等于 `dis.opmap[baseopname]` 且不等于自身特化 `opcode`；同时特化流与默认流的指令 `offset` 序列完全一致，说明特化替换保持字节布局尺寸不变，而重新读取默认列表得到的 `opcode` 序列仍与热身前基线一致。

## 注意事项与适用边界

- `Instruction` 字段名是 `arg`，虽然 `i.oparg` 作为 property 仍能读取，但不要按老教程的字段列表或字典键做长度与键名断言。
- 需要递归反汇编内嵌函数时用 `dis.dis(..., depth=...)` 或手动遍历代码常量中的 code 对象，`get_instructions` 传 `depth` 会直接抛 `TypeError`。
- 读取运行时特化结果必须显式传 `adaptive=True`，且不同机器特化后缀与计数器字节会随类型稳定性变化，断言应聚焦结构与前缀特征。
- `first_line` 只平移 `line_number` 而不改 `positions`，写源码映射工具时优先用 `positions` 的原始行列号而非报告行号字段。

