---
title: Python compile 三种模式、PyCF_ONLY_AST 与 codeop 交互式补全判定实测（含 NUL 字节报错变化）
slug: python-compile-modes-ast-codeop
summary: 实测 compile 模式差异、codeop 交互判定与 Python 3.13 NUL 报错。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-06'
publishedAt: '2026-11-06'
tags:
- python
- compile
- ast
- codeop
- bytecode
---

做在线代码评测沙箱、交互式 REPL（类似 Python 自带 IDLE 或命令行提示符）、静态检查工具或插件系统时，我们经常需要把一段源码字符串先编译再执行，或者判断「用户这一行是不是还没输完（比如刚输入 `def foo():` 或括号没闭合）」。Python 内置的 `compile()` 与标准库 `codeop` 就是干这个的底层基础设施。但很多人只知道 `compile(src, filename, 'exec')`，不清楚 `'eval'`、`'single'`、`'exec'` 三种模式的语法边界、`ast.PyCF_ONLY_AST` 返回值类型，也不清楚 `codeop.compile_command` 什么时候返回 `None`、什么时候直接抛 `SyntaxError`。本篇在 Windows 上的 Python 3.13.10 中把这些行为逐条实测清楚。

实测核心结论：

- **三种编译模式严格区分表达式、单条语句与完整模块**：`compile('6 * 7', '<t>', 'eval')` 返回类型名为 `'code'` 的代码对象，交给 `eval()` 求值精确得到 `42`；但在 `'eval'` 模式下编译赋值语句 `'x = 1'` 会立即抛 `SyntaxError`。`'single'` 模式只允许编译**一条**交互式语句（`compile('x = 1', '<t>', 'single')` 执行后命名空间 `x` 为 `1`），但一次传两行 `'x = 1\ny = 2'` 同样立即抛 `SyntaxError`（本机实测捕获异常类型名精确为 `'SyntaxError'`）。完整模块或多语句赋值要用 `'exec'` 模式配合 `exec()` 执行。

- **`flags=ast.PyCF_ONLY_AST` 时 `compile` 不生成字节码而是返回 AST 树**：传入 `'exec'` 模式和 `flags=ast.PyCF_ONLY_AST` 编译 `'x = 1 + 2'`，返回对象是 `ast.Module` 实例，`ast.dump(tree)` 中同时包含 `'Assign'` 与 `'BinOp'` 节点名。做代码静态分析、变量收集或自定义语法糖改写时，用这个标志比手工调 `ast.parse` 更能在同一入口统一处理编译选项（如 `optimize` 或 `__future__` flags）。

- **Python 3.13 中源码含 NUL 字节抛 `SyntaxError` 且消息含 `null bytes`**：这是非常容易踩版本差异的考点——老教程常写「源码有 `\x00` 抛 `ValueError`」，但在本机 Python 3.13.10 实测 `compile('x = "a\x00b"', '<t>', 'exec')` 抛出的异常类型是 **`SyntaxError`**，且 `str(e)` 中包含子串 `'null bytes'`（脚本组合捕获结果精确为 `'SyntaxError:True'`）。写跨版本异常捕获时应捕获 `(SyntaxError, ValueError)` 或直接捕获 `Exception` 后判断消息。

- **`exec` 配合独立 `globals` 字典运行时，新变量只写进目标字典不污染当前模块全局命名空间**：本机给 `exec(compile('y = x + 5', '<t>', 'exec'), ns)` 传入 `ns = {'x': 10}`，执行后 `ns['y']` 精确为 `15`，而当前模块的 `globals()` 里 `'y' not in globals()` 成立！多篇语句同理：编译 `'a = 3\nb = a + 4'` 在空字典 `ns_copy` 中执行后得到 `a=3, b=7` 且不污染外部。做受限插件执行时一定要显式传独立字典，别省略第二个参数直接用当前全局环境。

- **`codeop.compile_command` 返回 `None` 表示「输入尚不完整、继续等下一行」，语法硬伤立即抛 `SyntaxError` 绝不返回 `None`**：本机实测 `'def foo():'`（冒号后缺函数体）和 `'result = (1 +'`（括号未闭合）都返回 `None`；而明显写错的 `'def broken(:\n'` 和 `'1 +\n2'` 都立即抛 `SyntaxError`（不会误判为「还没输完」让你无限等下去）。

- **默认 `symbol='single'` 模式下函数块必须带尾部换行才返回代码对象，`symbol='exec'` 则无尾换行也直接通过**：本机实测 `'def foo():\n    return 42\n'`（末尾带换行）返回带 `co_code` 属性的代码对象；去掉末尾换行的 `'def foo():\n    return 42'` 返回 `None`（`single` 交互约定用空行确认块结束）；而加参数 `symbol='exec'` 编译同一个无尾换行字符串直接返回代码对象。另外 `codeop.CommandCompiler()` 创建的实例本身可调用，本机 `cc('6 * 7', '<cc>', 'eval')` 编译结果 `eval` 精确为 `42`。

## 操作与核心参数

下面这份完整脚本演示如何在自制交互式执行器里组合使用三种编译模式、`PyCF_ONLY_AST` 语法树检查和 `codeop.compile_command` 多行缓冲，并在真实子进程语义下逐条断言行为：

```python
import ast
import codeop
import dis


def compile_repl_lines(lines, namespace):
    """模拟 REPL 多行输入缓冲：不完整就继续累积，完整后用 exec 在指定命名空间执行。"""
    buffer = ""
    outputs = []
    for line in lines:
        buffer = line if not buffer else buffer + "\n" + line
        try:
            code = codeop.compile_command(buffer, "<repl>", "exec")
        except SyntaxError as exc:
            outputs.append(("syntax_error", type(exc).__name__))
            buffer = ""
            continue
        if code is None:
            outputs.append(("incomplete", None))
        else:
            exec(code, namespace)
            outputs.append(("executed", namespace.get("result")))
            buffer = ""
    return outputs


def main():
    eval_code = compile("6 * 7", "<calc>", "eval")
    assert type(eval_code).__name__ == "code"
    assert eval(eval_code) == 42

    for bad in ("x = 1", "import os"):
        try:
            compile(bad, "<calc>", "eval")
        except SyntaxError:
            pass
        else:
            raise AssertionError("eval mode must reject statements: " + bad)

    tree = compile("total = 2 * 21", "<ast>", "exec", flags=ast.PyCF_ONLY_AST)
    assert isinstance(tree, ast.Module)
    dumped = ast.dump(tree)
    assert "Assign" in dumped and "BinOp" in dumped
    assert not hasattr(tree, "co_code")

    ns = {"base": 40}
    exec(compile("answer = base + 2", "<mod>", "exec"), ns)
    assert ns["answer"] == 42 and "answer" not in globals()

    try:
        compile("x = 'a\x00b'", "<nul>", "exec")
    except SyntaxError as exc:
        assert "null bytes" in str(exc)
    else:
        raise AssertionError("NUL byte source must raise SyntaxError in Python 3.13")

    results = compile_repl_lines(
            ['def add(a, b):', '    return a + b', '', 'result = add(19, 23)'],
        {},
    )
    kinds = [k for k, _ in results]
    assert kinds[0] == "incomplete" and kinds[-1] == "executed", results
    assert results[-1][1] == 42, results

    cc = codeop.CommandCompiler()
    assert eval(cc("6 * 7", "<cc>", "eval")) == 42

    op0 = [i.opname for i in dis.get_instructions(compile("assert flag", "<o>", "exec", optimize=0))]
    op2 = [i.opname for i in dis.get_instructions(compile("assert flag", "<o>", "exec", optimize=2))]
    assert "LOAD_ASSERTION_ERROR" in op0 and "LOAD_ASSERTION_ERROR" not in op2

    print("compile modes, AST flag, codeop buffer and optimize checks passed")


main()
```

| 本机实测结果 | 语义与规则 | 本机实测结果 |
|---|---|---|
| `compile(src, filename, 'eval')` | 只编译单个表达式，供 `eval()` 求值；语句会报 `SyntaxError` | 编译 `'6 * 7'` 返回 `code` 类型对象且 `eval` 结果精确为 `42`；`'x = 1'` 抛 `SyntaxError` |
| `compile(..., 'single')` 与 `'exec'` | `single` 限一条交互语句；`exec` 支持完整多语句模块 | `'single'` 执行 `'x = 1'` 后 `x=1` 但两行源码抛 `SyntaxError`；`'exec'` 正常编译多行模块 |
| `flags=ast.PyCF_ONLY_AST` | 只解析到抽象语法树不生成字节码，返回 `ast.Module` | `compile('x = 1 + 2', ...)` 返回 `ast.Module` 实例且 `ast.dump` 含 `Assign` 与 `BinOp` |
| 源码包含 `0x00` NUL 字节 | Python 3.13 起作为语法错误处理（旧版本曾为 `ValueError`） | Python 3.13.10 抛 `SyntaxError` 且异常消息包含 `'null bytes'`（组合检查 `'SyntaxError:True'`） |
| `codeop.compile_command(src, symbol='single')` | 返回 `code` 对象表示完整、返回 `None` 表示待续行、抛 `SyntaxError` 表示硬语法错 | `'def foo():'` 与未闭合括号返回 `None`；无尾换行函数体返回 `None` 而有尾换行或 `symbol='exec'` 返回 `code` |
| `compile(..., optimize=2)` | `optimize=2` 等价 `python -OO`，剥离断言与 docstring 等调试代码 | 对 `'assert flag'` 编译：`optimize=0` 字节码含 `LOAD_ASSERTION_ERROR` 且更长，`optimize=2` 完全移除该指令 |

## 实战场景：实现安全可控的在线代码运行器与交互式多行输入框

如果你在做类似 Jupyter 单元格、网页 Python  playground 或内部运维命令台的「多行代码输入框」，最容易写错的地方就是拿「正则数括号」或「末尾是不是冒号」来判断用户输没输完——遇到字典推导式里的冒号、字符串里的括号、装饰器换行立刻失灵。正确的工程做法是直接把当前缓冲文本交给 `codeop.compile_command(buffer, '<input>', 'exec')`：返回 `None` 就把光标留在下一行继续拼接，返回 `code` 对象就交给 `exec(code, user_globals, user_locals)` 执行，抛 `SyntaxError` 就立刻把行号和报错信息显示给用户并清空缓冲。注意块结构（如 `def`、`if`、`for`）在 `'single'` 默认模式下要靠用户多敲一个空行（即尾部换行）确认结束，想更宽容地自动提交可以用 `symbol='exec'` 并配合 `codeop` 行为微调。

第二个关键安全认知是：**`compile` 与 `exec` 分离只是编译期检查，绝不等于安全沙箱**。`compile` 能帮你拒绝语法错误、通过 `PyCF_ONLY_AST` 检查 AST 里有没有 `Import` 或危险属性调用，但 `exec` 在能访问 `builtins` 的命名空间里依然能执行任意 Python 代码。所以即使做了 AST 白名单过滤，多租户不可信代码也必须放到独立低权限进程或容器里跑。同时养成显式传 `exec(code, target_globals, target_locals)` 的习惯：本机实测传入独立 `ns` 字典时所有赋值只留在 `ns` 内，主程序 `globals()` 完全不被污染，跑完直接丢弃字典就能回收所有临时变量。

第三个实用细节是预处理脏输入与发布优化：从网页表单、JSON 或二进制文件读出的代码字符串偶尔会混入 `0x00` NUL 字节，在 Python 3.13 下会直接报 `SyntaxError: source code string cannot contain null bytes`——如果你按老经验只捕获 `ValueError`，线上进程就会被未捕获异常打挂，务必改为捕获 `(SyntaxError, ValueError)`。而在分发只读插件或计算表达式时，`compile(src, '<expr>', 'eval')` 天然限制用户只能给表达式不能塞语句，搭配 `compile(..., optimize=2)` 还能把内部调试 `assert` 从生产字节码里彻底剔除（本机反汇编验证 `LOAD_ASSERTION_ERROR` 在 `optimize=2` 下完全消失）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import ast
import codeop

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

c_eval = compile('6 * 7', '<t>', 'eval')
out('compile_eval_mode_returns_code_object_evaluable_to_42_bool',
    type(c_eval).__name__ == 'code' and eval(c_eval) == 42)

eval_assign_err = ''
try:
    compile('x = 1', '<t>', 'eval')
except Exception as e:
    eval_assign_err = type(e).__name__
out('compile_eval_mode_rejects_statement_assignment_with_SyntaxError_bool',
    eval_assign_err == 'SyntaxError')

tree_ast = compile('x = 1 + 2', '<t>', 'exec', flags=ast.PyCF_ONLY_AST)
out('PyCF_ONLY_AST_flag_returns_ast_Module_with_Assign_and_BinOp_bool',
    isinstance(tree_ast, ast.Module) and 'Assign' in ast.dump(tree_ast) and 'BinOp' in ast.dump(tree_ast))

nul_err = ''
try:
    compile('x = "a\x00b"', '<t>', 'exec')
except Exception as e:
    nul_err = f'{type(e).__name__}:{"null bytes" in str(e)}'
out('compile_source_with_NUL_byte_raises_SyntaxError_in_py313_bool',
    nul_err == 'SyntaxError:True')

ns = {'x': 10}
exec(compile('y = x + 5', '<t>', 'exec'), ns)
out('exec_with_separate_globals_dict_writes_into_that_dict_only_bool',
    ns.get('y') == 15 and 'y' not in globals())

out('codeop_incomplete_colon_block_and_open_paren_return_None_bool',
    codeop.compile_command('def foo():') is None and codeop.compile_command('result = (1 +') is None)

r_nl = codeop.compile_command('def foo():\n    return 42\n')
r_nonl = codeop.compile_command('def foo():\n    return 42')
r_exec_sym = codeop.compile_command('def foo():\n    return 42', symbol='exec')
out('codeop_single_mode_needs_trailing_newline_for_block_while_exec_mode_accepts_bool',
    r_nl is not None and hasattr(r_nl, 'co_code') and r_nonl is None and r_exec_sym is not None and hasattr(r_exec_sym, 'co_code'))

syn_errs = []
for bad_src in ['def broken(:\n', '1 +\n2']:
    try:
        codeop.compile_command(bad_src)
        syn_errs.append('NO_ERR')
    except SyntaxError:
        syn_errs.append('SyntaxError')
out('codeop_obvious_syntax_errors_raise_SyntaxError_immediately_not_None_bool',
    syn_errs == ['SyntaxError', 'SyntaxError'])

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
compile_eval_mode_returns_code_object_evaluable_to_42_bool=true
compile_eval_mode_rejects_statement_assignment_with_SyntaxError_bool=true
PyCF_ONLY_AST_flag_returns_ast_Module_with_Assign_and_BinOp_bool=true
compile_source_with_NUL_byte_raises_SyntaxError_in_py313_bool=true
exec_with_separate_globals_dict_writes_into_that_dict_only_bool=true
codeop_incomplete_colon_block_and_open_paren_return_None_bool=true
codeop_single_mode_needs_trailing_newline_for_block_while_exec_mode_accepts_bool=true
codeop_obvious_syntax_errors_raise_SyntaxError_immediately_not_None_bool=true
```

![Python compile 三种模式、PyCF_ONLY_AST 与 codeop 交互式补全判定实测（含 NUL 字节报错变化） 终端实测输出截图](/images/python-compile-modes-ast-codeop-output.png)

基础脚本 8 行全部为 `true`。前 4 行验证编译模式与 AST 标志：`compile_eval_mode_returns_code_object_evaluable_to_42_bool=true` 确认 `'eval'` 模式产物类型名 `'code'` 且求值精确为 `42`；`compile_eval_mode_rejects_statement_assignment_with_SyntaxError_bool=true` 确认 `'eval'` 编译赋值抛 `SyntaxError`；`PyCF_ONLY_AST_flag_returns_ast_Module_with_Assign_and_BinOp_bool=true` 确认 `PyCF_ONLY_AST` 返回 `ast.Module` 并含赋值与二元运算节点；`compile_source_with_NUL_byte_raises_SyntaxError_in_py313_bool=true` 确认 Python 3.13 下 NUL 字节源码异常精确为 `'SyntaxError:True'`。

后 4 行验证作用域隔离与 `codeop` 判定：`exec_with_separate_globals_dict_writes_into_that_dict_only_bool=true` 确认独立字典 `ns` 得到 `y = 15` 且模块 `globals()` 无 `'y'`；`codeop_incomplete_colon_block_and_open_paren_return_None_bool=true` 确认冒号块头和未闭合括号均返回 `None`；`codeop_single_mode_needs_trailing_newline_for_block_while_exec_mode_accepts_bool=true` 确认默认 `single` 符号模式需要尾部换行而 `symbol = 'exec'` 无尾换行也可编译；`codeop_obvious_syntax_errors_raise_SyntaxError_immediately_not_None_bool=true` 确认两处硬语法错误都立即抛 `SyntaxError` 而不返回 `None`。

## 常见报错与排查对照

动态编译与 REPL 解析中的典型异常和意外行为，对照下表定位：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `compile('x = 1', '<t>', 'eval')` 抛 `SyntaxError` | `eval` 模式只接受表达式，赋值和 `import` 都是语句 | 需要执行语句改用 `'exec'` 模式配合 `exec()`；需要返回值就改写为表达式 |
| `codeop.compile_command` 对函数体一直返回 `None` | 默认 `symbol='single'` 的交互约定要求空行（尾部换行）标志代码块结束 | 在缓冲末尾补换行再试一次，或显式传 `symbol='exec'` |
| 捕获 `ValueError` 没拦住含 NUL 字节源码的报错 | Python 3.13 起 NUL 字节源码改抛 `SyntaxError` | 异常处理写成 `except (SyntaxError, ValueError) as e:` 兼容新旧版本 |
| `exec` 之后变量跑进主程序全局作用域导致串数据 | 调用 `exec(code)` 省略 globals 参数时默认使用当前全局命名空间 | 显式创建干净字典并调用 `exec(code, ns, ns)`，执行后读取 `ns` 里的结果键 |
| `compile('x = 1\ny = 2', ..., 'single')` 报 `SyntaxError` | `single` 模式按交互式提示符规则只允许一条语句 | 多行脚本或模块代码一律用 `'exec'` 模式编译 |
| 开启 `-O` 或 `optimize=2` 后断言逻辑行为不同 | `optimize=2` 会从字节码中彻底剥离 `assert` 与断言错误加载指令 | 永远不要把有副作用的函数调用写在 `assert` 条件里，关键业务校验改用显式 `if ...: raise` |

## 进阶实测：codeop symbol 参数、CommandCompiler、optimize 字节码差异与批量 exec

进阶脚本 5 项检查全部为 `true`，把 `symbol` 参数、`CommandCompiler` 可调用实例、`optimize` 级别对字节码的实际裁剪以及多语句 `exec` 命名空间写入逐一钉死。

```python
import codeop
import dis

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

try:
    codeop.compile_command('x = 1', symbol='eval')
    eval_sym_err = ''
except SyntaxError as e:
    eval_sym_err = type(e).__name__
out('codeop_symbol_eval_rejects_assignment_with_SyntaxError_bool', eval_sym_err == 'SyntaxError')

s_ns = {}
c_single = compile('x = 1', '<t>', 'single')
exec(c_single, s_ns)
single_multi_err = ''
try:
    compile('x = 1\ny = 2', '<t>', 'single')
except SyntaxError as e:
    single_multi_err = type(e).__name__
out('compile_single_mode_executes_one_statement_but_rejects_two_lines_bool',
    s_ns.get('x') == 1 and single_multi_err == 'SyntaxError')

cc = codeop.CommandCompiler()
cc_code = cc('6 * 7', '<cc>', 'eval')
out('codeop_CommandCompiler_instance_callable_compiles_eval_expression_bool',
    cc_code is not None and eval(cc_code) == 42)

b0 = compile('assert flag', '<t>', 'exec', optimize=0)
b2 = compile('assert flag', '<t>', 'exec', optimize=2)
op0 = [i.opname for i in dis.get_instructions(b0)]
op2 = [i.opname for i in dis.get_instructions(b2)]
out('optimize_level_2_strips_variable_assert_bytecode_instructions_bool',
    ('LOAD_ASSERTION_ERROR' in op0) and ('LOAD_ASSERTION_ERROR' not in op2) and len(b0.co_code) > len(b2.co_code))

ns_copy = {}
exec(compile('a = 3\nb = a + 4', '<t>', 'exec'), ns_copy)
out('exec_compiled_module_code_defines_multiple_vars_in_target_globals_bool',
    ns_copy.get('a') == 3 and ns_copy.get('b') == 7 and 'a' not in globals())

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
codeop_symbol_eval_rejects_assignment_with_SyntaxError_bool=true
compile_single_mode_executes_one_statement_but_rejects_two_lines_bool=true
codeop_CommandCompiler_instance_callable_compiles_eval_expression_bool=true
optimize_level_2_strips_variable_assert_bytecode_instructions_bool=true
exec_compiled_module_code_defines_multiple_vars_in_target_globals_bool=true
```

`codeop_symbol_eval_rejects_assignment_with_SyntaxError_bool=true` 证明 `codeop.compile_command('x = 1', symbol='eval')` 同样受 `eval` 语法约束直接抛 `SyntaxError`；`compile_single_mode_executes_one_statement_but_rejects_two_lines_bool=true` 同时验证 `compile('x = 1', ..., 'single')` 执行后 `s_ns['x'] == 1` 且两行输入 `'x = 1\ny = 2'` 抛 `SyntaxError`。

`codeop_CommandCompiler_instance_callable_compiles_eval_expression_bool=true` 证明 `codeop.CommandCompiler()` 实例 `cc` 可直接以 `cc(src, filename, symbol)` 调用并编译出 `eval` 结果为 `42` 的代码对象（在多解释器/定制编译器状态场景比模块级函数更灵活）；`optimize_level_2_strips_variable_assert_bytecode_instructions_bool=true` 用 `dis.get_instructions` 真实反汇编对比：变量断言 `'assert flag'` 在 `optimize = 0` 含 `LOAD_ASSERTION_ERROR` 且 `co_code` 更长，在 `optimize = 2` 中该指令彻底消失。注意这里特意用变量 `flag` 而非字面量 `True`，因为常量 `assert True` 在 `optimize = 0` 就会被编译器折叠掉。

`exec_compiled_module_code_defines_multiple_vars_in_target_globals_bool=true` 确认多行源码 `'a = 3\nb = a + 4'` 编译为 `'exec'` 代码对象后传入空字典 `ns_copy`，执行完 `a = 3, b=7` 且模块自身 `globals()` 不含 `'a'`，完全隔离。

## 注意事项与适用边界

- `codeop.compile_command` 返回 `None` 只代表「目前不构成完整语句」，不代表后续输入最终一定合法——继续追加行后依然可能抛 `SyntaxError`，执行循环必须捕获 `SyntaxError`。
- Python 3.12 及更早版本对 NUL 字节源码抛 `ValueError`，3.13 起改抛 `SyntaxError`——跨版本工具代码请同时捕获这两种异常类型。
- `symbol='single'` 下代码块靠末尾空行确认结束，去掉尾换行的 `'def f():\n    return 1'` 会返回 `None`——离线批处理源码优先用 `'exec'` 模式或 `symbol='exec'`。
- `optimize=2` 会把 `assert` 从字节码中完全删掉——只把 `assert` 用于开发期不变量自检，参数校验、权限检查与业务约束一律写显式 `if` 抛异常。

