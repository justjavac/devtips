---
title: pyclbr 静态索引 readmodule_ex 不执行代码与属性名边界实测
slug: python-pyclbr-static-index-readmodule-ex
summary: 用 pyclbr 纯 AST 扫描类与函数索引，避开顶层执行、缓存陈旧和属性名误区。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-14'
publishedAt: '2026-09-14'
tags:
- python
- pyclbr
- ast
- stdlib
---

在编辑器大纲、批量代码盘点或迁移评估工具里，经常只想知道一个 Python 文件里定义了哪些类和函数、各自在第几行、继承了谁，又不想为了拿到这些信息去真正 import 目标模块，pyclbr 就是标准库里专门干这件事的轻量静态索引器。

pyclbr 的核心机制是对源码调用 `ast.parse` 再交给内部访问器遍历，全程不执行目标模块的顶层语句。本次在 Python 3.13.10 实测，目标文件顶层同时写磁盘标记文件、抛 `SystemExit` 并引用未定义基类 `MissingBase`，`pyclbr.readmodule_ex` 依然正常返回索引字典，标记文件始终不存在。被扫描代码有危险初始化或直接退出逻辑也不会污染扫描进程，调用方无需先改 `sys.path`，直接把目录列表传给 `path` 参数即可。

真正容易踩坑的地方集中在属性细节和对象模型上。结束行属性叫 `end_lineno` 而不是 `endline`，`Function` 对象只有 `is_async`、`children` 等属性，没有 `methods` 或 `super`；`Class.methods` 的值是方法起始行号整数，而 `children` 的值是子对象实例，两者都是字典却不能混用。基类列表 `.super` 更是混合类型：同模块先定义过的基类是 `Class` 实例，未知名称和前向引用则是纯字符串。

本篇还会用实测纠正两个常见简化说法。第一，导入的名字并非一律不进顶层键：`import` 语句确实不写顶层字典，C 扩展里的 `from math import ...` 因拿不到 Python 源码也不写入，但从纯 Python 模块 `from` 导入的类或函数别名会被写进顶层结果。第二，pyclbr 内部按完整模块名维护私有缓存，同进程改了文件再扫会拿到旧字典，甚至首次语法错误留下的空字典也会被缓存，长期驻留的扫描工具必须对此有清醒认识。

## 操作与核心参数

下面代码在系统临时目录生成一个顶层会写标记文件并抛出 `SystemExit` 的目标模块，分别用 `readmodule_ex` 与只收类的 `readmodule` 扫描，打印排序后的键名、类行号区间、基类元素类型与方法名集合，并检查 `Function` 是否带 `methods` 属性，最后确认磁盘标记文件从未生成，直观验证纯 AST 静态扫描零副作用。

```python
import pyclbr
import tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as td:
    marker = Path(td) / 'ran_marker.txt'
    lines = [
        'from pathlib import Path',
        f"Path({marker.as_posix()!r}).write_text('executed')",
        'raise SystemExit(99)',
        'from math import sqrt as s',
        'class Base:',
        '    pass',
        'class Sub(Base, MissingBase):',
        '    def m1(self):',
        '        return 1',
        '    @staticmethod',
        '    def sm():',
        '        return 2',
        'def topf():',
        '    return 0',
    ]
    Path(td, 'demo_mod.py').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    ex = pyclbr.readmodule_ex('demo_mod', path=[td])
    only_cls = pyclbr.readmodule('demo_mod', path=[td])
    sub = ex['Sub']
    print('top_keys=' + ','.join(sorted(ex)))
    print('readmodule_keys=' + ','.join(sorted(only_cls)))
    print('top_level_not_executed=' + str(not marker.exists()).lower())
    print('sub_span=' + str(sub.lineno) + '-' + str(sub.end_lineno))
    print('super_types=' + ','.join(type(x).__name__ for x in sub.super))
    print('methods=' + ','.join(sorted(sub.methods)))
    print('function_lacks_methods_attr=' + str(not hasattr(ex['topf'], 'methods')).lower())
```

| 本机实测边界 | 作用与取值类型 | 本机实测边界 |
|---|---|---|
| `pyclbr.readmodule_ex(module, path)` | 解析模块源码并返回模块级类与函数的索引字典，键为模块内暴露的名字 | 不执行顶层语句；`path` 会拼在 `sys.path` 前面而非独占搜索路径 |
| `pyclbr.readmodule(module, path)` | 早期接口，只保留顶层字典里的 `Class` 对象，过滤掉函数 | 纯函数模块返回空 dict；包上的 `__path__` 列表也会被一并过滤掉 |
| `lineno` 与 `end_lineno` 属性 | 起止行号均为整数，取自 AST 节点的 `lineno` 与 `end_lineno` 字段 | 带装饰器的函数或类 `lineno` 指向 `def` 或 `class` 行，不含装饰器行；不存在 `endline` 属性 |
| `Class.methods` 字典属性 | 仅 `Class` 实例拥有的字典，映射直属方法名到该方法起始行号整数 | 不包含嵌套类名，也不包含方法体内局部 `def`；`Function` 对象没有此属性 |
| `children` 与 `parent` 归属 | `children` 映射词法子级名字到 `Function` 或 `Class` 实例，`parent` 反向指回所属对象 | 函数内部的局部函数和局部类进 `Function.children`；方法内局部函数的 `parent` 是该方法对象 |
| `Class.super` 基类列表字段 | 基类描述列表，元素可能是同模块或已加载模块的 `Class` 实例，也可能是字符串 | 前向引用基类或未知名字保留为 `str`；带点基类只有在对应模块已进入内部缓存时才解析成 `Class` |
| `Function.is_async` 与 `file` 字段 | `is_async` 布尔标记 `async def`，`file` 为定义所在源文件的绝对路径字符串 | 跨文件 `from` 导入别名的对象仍指向原文件与原模块，`.name` 也是原定义名而非别名 |

## 批量迁移前离线盘点第三方代码的类与方法

假设团队要接手一批来源复杂的 Python 子项目，需要先生成一份类、方法、函数与基类的清单，评估哪些模块定义了同名类、哪些类继承链跨越了本地包。直接 `import` 这些模块风险很大：有的模块顶层会连接数据库或启动后台线程，有的写了平台兼容分支在 `if` 里动态定义函数，还有的历史维护脚本在导入末尾直接调用 `sys.exit`。把 `pyclbr.readmodule_ex` 包进一个离线扫描脚本，每个目标目录通过 `path` 参数传入目录列表，就能在完全不执行被扫描代码的前提下拿到结构清单，同时避开网络连接、文件锁和解释器提前退出带来的连环故障。扫描脚本本身只需要导入 `pyclbr` 与标准库路径模块，不需要把被扫描项目装进当前虚拟环境，也不需要安装它的第三方依赖。为了给后续增量核对留出对照基线，建议把每次扫描的外部文件修改时间一并记入报告元数据，但不要把修改时间变化当成 pyclbr 会自动重读的依据，因为索引器内部只看模块名是否已在缓存里。

实际操作时建议按四步落地。第一步先明确结果字典的键和值的含义：键可能是模块顶层定义名，也可能是纯 Python `from` 导入时使用的别名，因此不要直接把字典键当成类名写进报表，而要读取对象的 `.name` 与 `.module`；值则先用 `isinstance(v, pyclbr.Class)` 和 `isinstance(v, pyclbr.Function)` 分流，因为包索引里还可能混有值为列表的 `__path__` 键，直接对所有值取 `.lineno` 会在这里抛 `AttributeError`。第二步遍历类结构时，用 `.methods` 输出直属方法的行号映射，用 `.children` 递归展开嵌套类和方法内部的局部定义，并在节点上通过 `.parent` 回溯外层归属，不需要自己维护栈或手写缩进解析。若做编辑器大纲视图，可以把 `.lineno` 与 `.end_lineno` 配对换算成折叠区间，并把 `is_async` 为真的函数标注为异步接口。需要特别核对的是行号基准从 1 开始计数，与 Python 异常里的行号习惯一致，前端渲染编辑器行号时不需要额外加减偏移，拿不准时抽一个只有几行的固定样例文件比对行号即可快速校准。

第三步处理基类列时要做严格类型判断：元素是 `pyclbr.Class` 实例时，可以继续读取它的 `.file` 与 `.name` 追到原始定义位置，跨文件解析成功的基类 `.file` 会指向被继承模块的文件；元素是字符串时，原样记录为待人工核对的基类表达式，像同文件后定义的类形成的前向引用、跨文件未识别的外部类名都属于这一类，千万不要为了消掉字符串而调用 `eval`，否则又退回到执行不可信代码的老路上。第四步务必考虑进程模型：如果只是命令行跑一遍扫描，进程退出后内部缓存自然清空；如果是常驻服务要反复扫描被改动的文件，pyclbr 的模块名缓存会导致后一次读取返回旧结果，稳妥做法是为每次扫描或每个变更批次起独立短生命周期子进程执行解析，主进程只收集序列化后的纯文本字段，避免依赖下划线开头的私有缓存字典做刷新。同时还要把语法错误和普通空模块分开报告，前者捕获内置 `SyntaxError` 记录文件名与行号，后者正常归档为零定义模块；对于返回结果里出现空字典的情况，若采用长驻进程还要警惕它可能是首次语法失败留下的缓存残留，最稳妥的兜底仍然是让单文件解析失败只影响当前子进程并在下次重扫时换用干净解释器环境。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import pyclbr
import tempfile
from pathlib import Path


def write_mod(td, name, lines):
    src = '\n'.join(lines) + '\n'
    p = Path(td) / (name + '.py')
    p.write_text(src, encoding='utf-8', newline='\n')
    return src


def lineno_of(lines, needle, start=1):
    for idx in range(start - 1, len(lines)):
        if needle in lines[idx]:
            return idx + 1
    raise ValueError('needle not found')


def check_zero_exec_side_effect():
    try:
        with tempfile.TemporaryDirectory() as td:
            marker = Path(td) / 'marker_ran.txt'
            lines = [
                'from pathlib import Path',
                f"Path({marker.as_posix()!r}).write_text('ran')",
                'raise SystemExit(99)',
                'class Ghost:',
                '    pass',
            ]
            write_mod(td, 'bnoexec', lines)
            try:
                d = pyclbr.readmodule_ex('bnoexec', path=[td])
            except SystemExit:
                return False
            return 'Ghost' in d and not marker.exists()
    except Exception:
        return False


def check_ex_top_keys_only_defs():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'bkeys', [
                'import os',
                'import math as m_alias',
                'from math import sqrt as s',
                'CONST = 123',
                'class Base:',
                '    pass',
                'class Sub(Base):',
                '    pass',
                'def topf():',
                '    return 1',
            ])
            d = pyclbr.readmodule_ex('bkeys', path=[td])
            return sorted(d.keys()) == ['Base', 'Sub', 'topf'] and all(isinstance(v, (pyclbr.Class, pyclbr.Function)) for v in d.values())
    except Exception:
        return False


def check_readmodule_classes_only():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'bcls', ['class C1:', '    pass', 'def f1():', '    return 1'])
            write_mod(td, 'bfonly', ['def f1():', '    pass', 'def f2():', '    return 2'])
            r1 = pyclbr.readmodule('bcls', path=[td])
            r2 = pyclbr.readmodule('bfonly', path=[td])
            e2 = pyclbr.readmodule_ex('bfonly', path=[td])
            return sorted(r1.keys()) == ['C1'] and isinstance(r1['C1'], pyclbr.Class) and r2 == {} and sorted(e2.keys()) == ['f1', 'f2']
    except Exception:
        return False


def check_core_attrs_and_no_endline_attr():
    try:
        with tempfile.TemporaryDirectory() as td:
            lines = [
                'class Sub:',
                '    x = 1',
                '    def m(self):',
                '        return self.x',
                '',
                'def topf():',
                '    return 0',
            ]
            write_mod(td, 'battr', lines)
            d = pyclbr.readmodule_ex('battr', path=[td])
            sub = d['Sub']
            cls_ln = lineno_of(lines, 'class Sub:')
            fn_ln = lineno_of(lines, 'def topf():')
            return (
                sub.name == 'Sub'
                and sub.lineno == cls_ln
                and sub.end_lineno == 4
                and sub.file == str(Path(td) / 'battr.py')
                and sub.file.endswith('battr.py')
                and sub.module == 'battr'
                and sub.parent is None
                and d['topf'].parent is None
                and d['topf'].lineno == fn_ln
                and sub.end_lineno > sub.lineno
                and not hasattr(sub, 'endline')
                and not hasattr(d['topf'], 'endline')
            )
    except Exception:
        return False


def check_super_mixed_types():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'bsup', [
                'class Base:',
                '    pass',
                'class Sub(Base, MissingBase, math.sqrt):',
                '    pass',
            ])
            d = pyclbr.readmodule_ex('bsup', path=[td])
            sub = d['Sub']
            summary = [(type(x).__name__, getattr(x, 'name', x)) for x in sub.super]
            return (
                summary == [('Class', 'Base'), ('str', 'MissingBase'), ('str', 'math.sqrt')]
                and sub.super[0] is d['Base']
                and d['Base'].super == []
            )
    except Exception:
        return False


def check_methods_dict_vs_children():
    try:
        with tempfile.TemporaryDirectory() as td:
            lines = [
                'class Sub:',
                '    def m1(self, a):',
                '        return a',
                '    @staticmethod',
                '    def sm():',
                '        return 1',
                '    class Inner:',
                '        def im(self):',
                '            return 2',
                'def topf():',
                '    return 3',
            ]
            write_mod(td, 'bmth', lines)
            d = pyclbr.readmodule_ex('bmth', path=[td])
            sub = d['Sub']
            expected_methods = {'m1': lineno_of(lines, 'def m1('), 'sm': lineno_of(lines, 'def sm(')}
            return (
                isinstance(sub.methods, dict)
                and sub.methods == expected_methods
                and 'Inner' not in sub.methods
                and set(sub.children.keys()) == {'m1', 'sm', 'Inner'}
                and isinstance(sub.children['Inner'], pyclbr.Class)
                and isinstance(sub.children['m1'], pyclbr.Function)
                and not hasattr(d['topf'], 'methods')
                and not hasattr(d['topf'], 'super')
                and hasattr(sub, 'methods')
                and hasattr(sub, 'super')
            )
    except Exception:
        return False


def check_parent_and_local_children():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'bpar', [
                'class Sub:',
                '    def m1(self):',
                '        def nested_local():',
                '            return 1',
                '        return nested_local()',
                '    class Inner:',
                '        def im(self):',
                '            return 2',
            ])
            d = pyclbr.readmodule_ex('bpar', path=[td])
            sub = d['Sub']
            m1 = sub.children['m1']
            inner = sub.children['Inner']
            return (
                m1.parent is sub
                and set(m1.children.keys()) == {'nested_local'}
                and isinstance(m1.children['nested_local'], pyclbr.Function)
                and m1.children['nested_local'].parent is m1
                and inner.parent is sub
                and inner.children['im'].parent is inner
                and inner.children['im'].lineno == 7
            )
    except Exception:
        return False


def check_duplicate_class_last_wins():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'bdup', [
                'class A:',
                '    pass',
                'def f():',
                '    return 1',
                'class A:',
                '    pass',
            ])
            ex = pyclbr.readmodule_ex('bdup', path=[td])
            ro = pyclbr.readmodule('bdup', path=[td])
            return sorted(ex.keys()) == ['A', 'f'] and ex['A'].lineno == 5 and ex['A'].end_lineno == 6 and sorted(ro.keys()) == ['A'] and ro['A'].lineno == 5
    except Exception:
        return False


def check_syntax_error_builtin_type():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'bbadsyn', ['def broken(:', '    pass'])
            try:
                pyclbr.readmodule_ex('bbadsyn', path=[td])
            except SyntaxError as e:
                return type(e) is SyntaxError and isinstance(e, SyntaxError) and e.lineno == 1
            return False
    except Exception:
        return False


def check_missing_module_error():
    try:
        with tempfile.TemporaryDirectory() as td:
            try:
                pyclbr.readmodule_ex('b_no_such_mod_9914', path=[td])
            except ModuleNotFoundError as e:
                return e.name == 'b_no_such_mod_9914' and 'no module named' in str(e)
            return False
    except Exception:
        return False


def main():
    checks = [
        ('basic_zero_exec_side_effect', check_zero_exec_side_effect),
        ('basic_ex_top_keys_only_defs', check_ex_top_keys_only_defs),
        ('basic_readmodule_only_classes', check_readmodule_classes_only),
        ('basic_core_attrs_and_no_endline', check_core_attrs_and_no_endline_attr),
        ('basic_super_mixed_class_and_str', check_super_mixed_types),
        ('basic_methods_dict_vs_children', check_methods_dict_vs_children),
        ('basic_parent_and_local_children', check_parent_and_local_children),
        ('basic_duplicate_class_last_wins', check_duplicate_class_last_wins),
        ('basic_syntax_error_builtin_type', check_syntax_error_builtin_type),
        ('basic_missing_module_error_name', check_missing_module_error),
    ]
    results = []
    for name, fn in checks:
        results.append((name, bool(fn())))
    assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
    for k, _ in results:
        print(f'{k}=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_zero_exec_side_effect=true
basic_ex_top_keys_only_defs=true
basic_readmodule_only_classes=true
basic_core_attrs_and_no_endline=true
basic_super_mixed_class_and_str=true
basic_methods_dict_vs_children=true
basic_parent_and_local_children=true
basic_duplicate_class_last_wins=true
basic_syntax_error_builtin_type=true
basic_missing_module_error_name=true
```

![pyclbr 静态索引 readmodule_ex 不执行代码与属性名边界实测 终端实测输出截图](/images/python-pyclbr-static-index-readmodule-ex-output.png)

先看零副作用与返回范围的前三组断言。`basic_zero_exec_side_effect=true` 证明目标文件里先写磁盘标记文件再 `raise SystemExit(99)` 的代码完全没有运行：pyclbr 只通过模块规格找到源文件并读取文本，然后调用 `ast.parse` 建树，从不调用 `exec` 或执行模块加载器，所以 `SystemExit` 不会抛出，磁盘标记也不会出现。`basic_ex_top_keys_only_defs=true` 确认只含 `import os`、`import math as m_alias`、常量赋值和类函数定义的模块，扫描结果键精确为 `Base`、`Sub`、`topf`，导入绑定名和常量赋值不会混进顶层键。`basic_readmodule_only_classes=true` 接着对比两个入口的分工：`readmodule` 内部只是把 `_readmodule` 结果里 `isinstance(value, Class)` 的项筛出来，因此混有函数的模块只返回类键 `C1`，纯函数模块返回空字典 `{}`，而 `readmodule_ex` 对同一个纯函数模块返回 `f1` 与 `f2` 两个函数键。理解这三条就能把 pyclbr 定位为一个安全的语法结构读取器，而不是轻量版 import 机制。

第四到第六组聚焦对象字段与字典结构差异。`basic_core_attrs_and_no_endline=true` 验证了最易写错的属性名：对象上确实存在带下划线的 `end_lineno`，并且 `end_lineno` 严格大于起始 `lineno`，但 `hasattr` 检查 `endline` 结果为否；`.file` 等于目标 `.py` 的完整路径字符串，`.module` 是模块名字符串，顶层类和顶层函数的 `.parent` 都是 `None`。`basic_super_mixed_class_and_str=true` 实测 `Sub(Base, MissingBase, math.sqrt)` 的 `super` 三项依次是 `Class` 类型的 `Base`、`str` 类型的 `MissingBase` 和 `str` 类型的 `math.sqrt`，且第一项与结果字典里的 `Base` 是同一个 `Class` 实例，无基类的 `Base` 自身 `super` 为空列表。`basic_methods_dict_vs_children=true` 说明 `Sub.methods` 精确等于 `m1` 与 `sm` 的名字到行号整数映射，嵌套类 `Inner` 不进 `methods` 而进 `children`；原因是 `Function` 初始化时只在父节点是 `Class` 实例时才把方法名写进 `parent.methods`，方法上方放 `@staticmethod` 也不会把 `lineno` 挪到装饰器行。`Function` 对象本身既没有 `methods` 也没有 `super`。

第七、八组深入归属链和重名覆盖规则。`basic_parent_and_local_children=true` 验证方法 `m1` 里的局部函数 `nested_local` 会被收录进 `m1.children`，且它的 `.parent` 就是 `m1` 这个 `Function` 实例；同一测试里嵌套类 `Inner` 的 `.parent` 是外层 `Sub`，`Inner` 内部方法 `im` 的 `.parent` 又指回 `Inner`，形成闭环的双向树结构。源码层面的原因很直接：公共基类 `_Object` 初始化时只要 `parent` 不为空就执行子级登记，所以无论嵌套发生在类体还是函数体，`children` 都会收录词法子级对象。`basic_duplicate_class_last_wins=true` 则确认同名定义的字典覆盖语义：样例文件第 1 行和第 5 行各有一个 `class A`，最终 `readmodule_ex` 返回的顶层键为 `A` 与 `f`，其中 `A` 的 `lineno` 精确等于后一次定义的 5、`end_lineno` 为 6，`readmodule` 筛选后的 `A` 行号同样是 5。对做代码审查或静态指标统计的人来说，这意味着同名重定义不会被工具报错拦截，而是悄悄以后者为准，盘点重定义代码气味时需要自行按 AST 额外计数。

最后两组断言划清异常类型的边界。`basic_syntax_error_builtin_type=true` 用残缺的 `def` 定义触发解析失败，捕获到的异常不仅 `isinstance(e, SyntaxError)` 为真，`type` 与 `SyntaxError` 直接相等也成立，说明抛出的就是内置原生 `SyntaxError` 而非 pyclbr 包装的子类，且异常自带的 `.lineno` 属性精确等于 1。查标准库源码可以看到 `pyclbr` 的 `__all__` 只导出 `readmodule`、`readmodule_ex`、`Class` 和 `Function` 四个名字，库本身并未定义公开的错误异常类，因此调用方用 `except SyntaxError` 就能准确接住源码语法错误，不需要去找不存在的自定义异常基类。`basic_missing_module_error_name=true` 针对完全不存在的模块名 `b_no_such_mod_9914` 验证另一类失败：抛出 `ModuleNotFoundError`，它的 `.name` 属性精确等于请求的完整模块名，字符串消息里含有 `no module named` 提示。把这两种异常分开处理非常实用：语法错误说明文件存在但内容不合法，应该记入代码质量清单；模块未找到则说明目录搜索路径或模块名参数不对，应该优先检查传给 `path` 的目录是否正确，而不必误改业务代码。

## 常见报错与排查对照

下面这张表汇总了在本机 Python 3.13.10 实测 `pyclbr` 时最容易遇到的几类异常、属性误用与索引结果偏差现象，按触发原因给出可直接落地的处理方式，覆盖从字段名拼写、成员字典混用到私有缓存陈旧等高频问题，方便在接入静态扫描或大纲工具前快速对照排障。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `AttributeError` 提示对象没有 endline 属性 | 把结束行号属性名记成了 `endline`，漏掉了中间的下划线 | 改用 `end_lineno` 读取结束行号，封装索引模型时用 `getattr` 并检查属性是否存在 |
| `AttributeError` 提示 Function 没有 methods | 把只有类才有的 `methods` 或 `super` 直接用在函数或方法对象上 | 先用 `isinstance` 区分 `Class` 与 `Function`，函数子级统一从 `children` 读取 |
| 修改磁盘源码后再次扫描仍返回旧类名 | pyclbr 按完整模块名命中内部私有缓存，未重新读取文件内容 | 每次变更批次放到新的 Python 子进程里解析，不要依赖私有缓存字典刷新 |
| 首次语法报错后第二次调用返回空字典 | 内部缓存条目在解析源码前已写入，语法失败留下空字典被后续直接返回 | 单文件解析放进隔离子进程，调用方把缓存命中空结果与正常模块分开处理 |
| 纯 Python from 导入别名意外出现在顶层键 | `visit_ImportFrom` 会把能解析到源码的纯 Python 模块符号写入别名键 | 输出报告时以对象 `.name`、`.module`、`.file` 作为真实定义来源，而非字典键 |
| 基类列表里同一基类有时为对象有时为字符串 | 基类按源码访问顺序匹配，前向引用或尚未加载模块的基类只能保留文本 | 消费 `super` 元素时先判断是否为 `Class` 实例，字符串元素按未解析名称处理 |
| 传了 `path` 目录却仍扫到别的同名模块 | `path` 会与 `sys.path` 拼接查找，且缓存命中时完全忽略 `path` 参数 | 为待扫描临时模块使用唯一模块名，并理解 `path` 只是优先搜索目录而非隔离沙盒 |

## 深入私有缓存、导入别名与 AST 作用域规则

基础用法只覆盖了常规类函数定义，真实项目里的编辑器和静态检查工具还会撞上文件热更新、`from` 再导出、`if` 条件定义、包 `__path__` 键以及多层装饰器等边界。进阶脚本围绕 CPython 3.13 标准库 `pyclbr.py` 的实际实现逐条设计实验，把文档字符串背后的细节跑成确定结论。

下面十项断言全部在独立临时目录里执行，模块名彼此错开或刻意复用，专门验证内部缓存键、导入解析分支与访问器栈行为。读结果时可以对照每一项布尔断言回溯到具体的源码分支。

```python
import os
import pyclbr
import tempfile
import time
from pathlib import Path


def write_mod(td, name, lines):
    src = '\n'.join(lines) + '\n'
    p = Path(td) / (name + '.py')
    p.write_text(src, encoding='utf-8', newline='\n')
    return src


def lineno_of(lines, needle):
    for idx, ln in enumerate(lines, 1):
        if needle in ln:
            return idx
    raise ValueError('needle missing')


def check_cache_stale_after_edit():
    try:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / 'acache.py'
            p.write_text('class FirstVer:\n    pass\n', encoding='utf-8', newline='\n')
            d1 = pyclbr.readmodule_ex('acache', path=[td])
            future = time.time() + 5
            p.write_text('class SecondVer:\n    pass\n', encoding='utf-8', newline='\n')
            os.utime(str(p), (future, future))
            d2 = pyclbr.readmodule_ex('acache', path=[td])
            p2 = Path(td) / 'acache_fresh.py'
            p2.write_text('class SecondVer:\n    pass\n', encoding='utf-8', newline='\n')
            d3 = pyclbr.readmodule_ex('acache_fresh', path=[td])
            return sorted(d1.keys()) == ['FirstVer'] and d1 is d2 and sorted(d2.keys()) == ['FirstVer'] and sorted(d3.keys()) == ['SecondVer']
    except Exception:
        return False


def check_syntax_error_partial_cache_and_missing_not_cached():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'abadcache', ['def before_err():', '    pass', 'def broken(:'])
            first_err = None
            try:
                pyclbr.readmodule_ex('abadcache', path=[td])
            except SyntaxError as e:
                first_err = e
            second = pyclbr.readmodule_ex('abadcache', path=[td])
            missing_raises_twice = 0
            for _ in range(2):
                try:
                    pyclbr.readmodule_ex('a_missing_never_cached_9914', path=[td])
                except ModuleNotFoundError:
                    missing_raises_twice += 1
            return first_err is not None and second == {} and 'before_err' not in second and missing_raises_twice == 2
    except Exception:
        return False


def check_pure_python_from_import_alias():
    try:
        with tempfile.TemporaryDirectory() as td:
            lib_lines = ['class OriginCls:', '    pass', 'def origin_fn():', '    return 7']
            write_mod(td, 'amodlib', lib_lines)
            write_mod(td, 'aimportm', [
                'import amodlib as am',
                'from amodlib import OriginCls as Renamed',
                'from amodlib import origin_fn',
                'from math import sqrt as sqrt_alias',
                'class LocalOnly:',
                '    pass',
            ])
            d = pyclbr.readmodule_ex('aimportm', path=[td])
            alias = d['Renamed']
            return (
                sorted(d.keys()) == ['LocalOnly', 'Renamed', 'origin_fn']
                and isinstance(alias, pyclbr.Class)
                and alias.name == 'OriginCls'
                and alias.module == 'amodlib'
                and alias.file.endswith('amodlib.py')
                and alias.lineno == lineno_of(lib_lines, 'class OriginCls:')
                and alias is pyclbr._modules['amodlib']['OriginCls']
                and isinstance(d['origin_fn'], pyclbr.Function)
                and d['origin_fn'].module == 'amodlib'
            )
    except Exception:
        return False


def check_super_dotted_and_forward_ref():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'amodlib2', ['class ExtB:', '    pass'])
            write_mod(td, 'asup2', [
                'import amodlib2',
                'class Early(Later):',
                '    pass',
                'class Later:',
                '    pass',
                'class Cross(amodlib2.ExtB):',
                '    pass',
            ])
            d = pyclbr.readmodule_ex('asup2', path=[td])
            early_s = d['Early'].super
            cross_s = d['Cross'].super
            return (
                early_s == ['Later']
                and isinstance(early_s[0], str)
                and len(cross_s) == 1
                and isinstance(cross_s[0], pyclbr.Class)
                and cross_s[0].name == 'ExtB'
                and cross_s[0].module == 'amodlib2'
            )
    except Exception:
        return False


def check_conditional_top_level_defs_parent_none():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'acond', [
                'if True:',
                '    def inside_if():',
                '        return 1',
                '    class CondCls:',
                '        pass',
                'try:',
                '    def inside_try():',
                '        return 2',
                'except Exception:',
                '    pass',
            ])
            d = pyclbr.readmodule_ex('acond', path=[td])
            return (
                {'inside_if', 'CondCls', 'inside_try'} <= set(d.keys())
                and d['inside_if'].parent is None
                and d['CondCls'].parent is None
                and d['inside_try'].parent is None
            )
    except Exception:
        return False


def check_async_is_async_flag():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'aasync', ['async def af():', '    return 1', 'def sf():', '    return 2'])
            d = pyclbr.readmodule_ex('aasync', path=[td])
            return (
                sorted(d.keys()) == ['af', 'sf']
                and isinstance(d['af'], pyclbr.Function)
                and d['af'].is_async is True
                and d['sf'].is_async is False
                and pyclbr.readmodule('aasync', path=[td]) == {}
            )
    except Exception:
        return False


def check_function_local_class_tree():
    try:
        with tempfile.TemporaryDirectory() as td:
            write_mod(td, 'anest', [
                'def outer():',
                '    def inner_f():',
                '        return 1',
                '    class LocalC:',
                '        def lc_method(self):',
                '            return 2',
                '    return LocalC',
            ])
            d = pyclbr.readmodule_ex('anest', path=[td])
            outer = d['outer']
            lc = outer.children['LocalC']
            return (
                list(d.keys()) == ['outer']
                and set(outer.children.keys()) == {'inner_f', 'LocalC'}
                and isinstance(lc, pyclbr.Class)
                and lc.parent is outer
                and isinstance(outer.children['inner_f'], pyclbr.Function)
                and lc.methods == {'lc_method': 5}
                and lc.children['lc_method'].parent is lc
            )
    except Exception:
        return False


def check_package_path_and_dotted_and_builtin():
    try:
        with tempfile.TemporaryDirectory() as td:
            pkg = Path(td) / 'apkg'
            pkg.mkdir()
            (pkg / '__init__.py').write_text('class PC:\n    pass\n', encoding='utf-8', newline='\n')
            (pkg / 'mod.py').write_text('def mf():\n    return 1\n', encoding='utf-8', newline='\n')
            dp = pyclbr.readmodule_ex('apkg', path=[td])
            rp = pyclbr.readmodule('apkg', path=[td])
            ds = pyclbr.readmodule_ex('apkg.mod', path=[td])
            db = pyclbr.readmodule_ex('sys', path=[td])
            return (
                'PC' in dp and '__path__' in dp
                and isinstance(dp['__path__'], list)
                and len(dp['__path__']) >= 1
                and isinstance(dp['PC'], pyclbr.Class)
                and sorted(rp.keys()) == ['PC']
                and ds['mf'].module == 'apkg.mod'
                and db == {}
            )
    except Exception:
        return False


def check_decorator_lineno_is_def_line():
    try:
        with tempfile.TemporaryDirectory() as td:
            lines = [
                '@deco_one',
                '@deco_two(10)',
                'def df(a):',
                '    return a',
                '',
                '@deco_one',
                'class DC:',
                '    pass',
            ]
            write_mod(td, 'adeco', lines)
            d = pyclbr.readmodule_ex('adeco', path=[td])
            fn_ln = lineno_of(lines, 'def df(')
            cls_ln = lineno_of(lines, 'class DC:')
            return (
                d['df'].lineno == fn_ln
                and d['df'].end_lineno == fn_ln + 1
                and d['DC'].lineno == cls_ln
                and d['DC'].end_lineno == cls_ln + 1
            )
    except Exception:
        return False


def check_path_order_sys_path_fallback_and_cache():
    try:
        with tempfile.TemporaryDirectory() as td:
            d1 = Path(td) / 'dir1'
            d2 = Path(td) / 'dir2'
            d1.mkdir()
            d2.mkdir()
            (d1 / 'aord1.py').write_text('class FromOne:\n    pass\n', encoding='utf-8', newline='\n')
            (d2 / 'aord1.py').write_text('class FromTwo:\n    pass\n', encoding='utf-8', newline='\n')
            (d1 / 'aord2.py').write_text('class FromOne:\n    pass\n', encoding='utf-8', newline='\n')
            (d2 / 'aord2.py').write_text('class FromTwo:\n    pass\n', encoding='utf-8', newline='\n')
            first = pyclbr.readmodule_ex('aord1', path=[str(d2), str(d1)])
            second = pyclbr.readmodule_ex('aord2', path=[str(d1), str(d2)])
            again_reversed = pyclbr.readmodule_ex('aord1', path=[str(d1), str(d2)])
            fallback_stdlib = pyclbr.readmodule_ex('json', path=[str(d1)])
            return (
                'FromTwo' in first and 'FromOne' not in first
                and 'FromOne' in second
                and 'FromTwo' in again_reversed and 'FromOne' not in again_reversed
                and isinstance(fallback_stdlib, dict) and len(fallback_stdlib) > 0
            )
    except Exception:
        return False


def main():
    checks = [
        ('adv_private_cache_stale_after_edit', check_cache_stale_after_edit),
        ('adv_syntax_error_partial_cache', check_syntax_error_partial_cache_and_missing_not_cached),
        ('adv_pure_python_from_import_alias', check_pure_python_from_import_alias),
        ('adv_super_dotted_and_forward_ref', check_super_dotted_and_forward_ref),
        ('adv_conditional_defs_parent_none', check_conditional_top_level_defs_parent_none),
        ('adv_async_is_async_flag', check_async_is_async_flag),
        ('adv_function_local_class_tree', check_function_local_class_tree),
        ('adv_package_path_and_dotted_builtin', check_package_path_and_dotted_and_builtin),
        ('adv_decorator_lineno_is_def_line', check_decorator_lineno_is_def_line),
        ('adv_path_order_fallback_and_cache', check_path_order_sys_path_fallback_and_cache),
    ]
    results = [(name, bool(fn())) for name, fn in checks]
    assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if not v]
    for k, _ in results:
        print(f'{k}=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_private_cache_stale_after_edit=true
adv_syntax_error_partial_cache=true
adv_pure_python_from_import_alias=true
adv_super_dotted_and_forward_ref=true
adv_conditional_defs_parent_none=true
adv_async_is_async_flag=true
adv_function_local_class_tree=true
adv_package_path_and_dotted_builtin=true
adv_decorator_lineno_is_def_line=true
adv_path_order_fallback_and_cache=true
```

前两项直接验证内部字典 `_modules` 的缓存语义。`adv_private_cache_stale_after_edit=true` 中先把 `acache.py` 写成只含 `FirstVer` 再扫描，随后改写文件并人为调大 mtime 再扫，返回的仍是同一个字典对象且键还是 `FirstVer`，而把同样内容放到新模块名 `acache_fresh.py` 立刻读到 `SecondVer`。原因是 `_readmodule` 第一件事就是查全模块名是否在 `_modules` 里，命中后直接返回，根本不走文件查找。`adv_syntax_error_partial_cache=true` 揭示了更隐蔽的一半：源码第 169 行先把空 `tree` 放进 `_modules`，第 271 行才执行 `ast.parse(source)` 并调用访问器，因此语法错误在访问器运行前就抛出，字典里连报错前的 `before_err` 都没来得及写入；第一次抛 `SyntaxError` 后，第二次同名调用直接命中缓存返回空 dict，而缺失模块的 `ModuleNotFoundError` 在第 168 行就抛出、尚未写缓存，所以连续两次都照常抛异常。

第三、四项纠正导入和基类解析的直觉。`adv_pure_python_from_import_alias=true` 中 `from amodlib import OriginCls as Renamed` 让结果顶层键出现了 `Renamed`，其 `.name` 仍是 `OriginCls`、`.module` 为 `amodlib`、`.lineno` 指向库文件里的类定义行，且与原模块树里的 `Class` 是同一实例。源码 `visit_ImportFrom` 在目标模块树里找到该名字时就把原对象按别名键写入当前 `tree`；而 `from math import sqrt as s` 没出现，只是因为 `math` 是 C 扩展、`get_source` 不可用导致其模块树为空，`import amodlib as am` 没出现则是 `visit_Import` 本来就不写当前 `tree`。`adv_super_dotted_and_forward_ref=true` 接着展示 `Early(Later)` 因为 `Later` 尚未进入当前 `tree` 而得到字符串 `Later`，`Cross(amodlib2.ExtB)` 则因点号拆分出的模块名已在 `_modules` 里而解析出 `amodlib2` 模块的 `ExtB` 实例。

第五到第七项讲清访问器 `stack` 只记录类与函数作用域的设计。`adv_conditional_defs_parent_none=true` 显示写在顶层 `if` 和 `try` 块里的函数与类虽然源码有缩进，却因为 `stack` 为空而进入顶层结果字典且 `parent` 为 `None`，做代码大纲工具时这点非常实用，不会漏掉平台或版本兼容分支里的定义。`adv_async_is_async_flag=true` 确认 `async def` 和 `def` 都生成 `Function` 实例，仅靠布尔属性 `is_async` 区分，而 `readmodule` 依然把它们全部过滤为空。`adv_function_local_class_tree=true` 显示函数 `outer` 内部的局部函数和局部类只挂在 `outer.children` 下不进顶层键，`LocalC` 虽然是函数里的局部类，但它的方法仍会进入 `LocalC.methods`，因为它的 `parent` 是 `Class` 实例，正好呼应 `Function.__init__` 里只有父节点是 `Class` 才登记 `methods` 的条件。

最后三项覆盖包结构、装饰器行号和 `path` 查找顺序。`adv_package_path_and_dotted_builtin=true` 验证包模块结果多出值为列表的 `__path__` 键，而 `readmodule` 会把它过滤掉只剩类键；点号模块名 `apkg.mod` 可正常索引且函数 `.module` 为 `apkg.mod`，内置模块 `sys` 因位于 `sys.builtin_module_names` 而直接返回空字典。`adv_decorator_lineno_is_def_line=true` 证明两行装饰器之后的函数 `lineno` 精确等于 `def` 所在行、类同理，跳转定义时不会落在装饰器上。`adv_path_order_fallback_and_cache=true` 把三件事一次验证：路径列表前一个目录优先命中；同名模块换反顺序再查仍因缓存返回第一次结果；只传不含标准库的临时目录给 `path` 依然能索引到 `json`，说明非包模块的实际搜索序列是传入 `path` 与 `sys.path` 的拼接。

## 注意事项与适用边界

- pyclbr 是围绕 AST 构建的静态索引器，只索引 `def`、`class` 和词法嵌套结构，动态 `setattr`、元类编程或运行时条件拼装出的属性不会出现在结果里，不要把索引当成运行时对象快照。
- 内部缓存字典 `_modules` 以完整模块名为键且属于下划线私有实现，同进程重复读取同名模块不会重读磁盘；热更新场景优先用短生命周期子进程隔离，而不是在生产工具里依赖修改私有字典清缓存。
- `path` 参数在顶层模块查找时会拼在 `sys.path` 前面，并不是封闭隔离环境；若目标目录里找不到同名文件，仍可能命中标准库或环境里的同名模块，固定使用唯一测试模块名并核对对象 `.file` 路径最稳妥。
- 本文结论基于 Windows 上的 Python 3.13.10 实测，`end_lineno` 与 `is_async` 已逐项验证；跨 Python 大版本接入工具链前请重跑断言，避免把旧版本字段差异带进生产工具。

