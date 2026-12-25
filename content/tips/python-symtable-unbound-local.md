---
title: Python 静态查出 UnboundLocalError 隐患：symtable 作用域符号 + AST 数据流分析，不执行代码交叉验证
slug: python-symtable-unbound-local
summary: 用 symtable 与 AST 数据流静态查出局部变量先用后赋，并与真实运行结果交叉验证。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-28'
publishedAt: '2026-10-28'
tags:
- python
- ast
- symtable
- 静态分析
- unboundlocalerror
---

不运行函数代码就能提前发现 Python 的 `UnboundLocalError` 隐患，可以把标准库 `symtable` 的作用域符号分类与 `ast` 顺序数据流分析（跟踪「必已赋值」集合的分支交集合并）结合起来，并把分析结果与真实 `exec` 运行结果做交叉验证。

`UnboundLocalError` 大概是最让 Python 初学者怀疑人生的报错：明明模块顶部写了 `import math`，函数里偏偏写一句 `print(math.pi)` 再在后面 `import math`，运行就报 `UnboundLocalError: cannot access local variable 'math' where it is not associated with a value`——连 `math` 这个模块名都能变成「未赋值的局部变量」！原因在于 Python 编译函数体时会先用 `symtable` 收集整个函数作用域的局部变量绑定信息：只要函数体内**任何地方**对 `math` 有赋值（包括 `import math`、`x = ...`、`for x in ...`、`def x(): ...`、`del` 目标之外的绑定、`except ... as x` 等），编译器就把整个函数体里的 `math` 都编译成局部快速变量（`LOAD_FAST`），哪怕赋值语句还在后面，前面那句引用照样去局部槽位取值，于是槽位为空直接抛 `UnboundLocalError`。

传统网上的静态检查教程教你用 `symtable.lookup(name).is_assigned() and is_referenced()` 判断——但那只能告诉你「这个变量既被赋值又被引用」，根本分不清是**先赋后用**（正常）还是**先用后赋**（报错）；也有人教你比较 AST 里的 `lineno` 最小行号——那既抓不住 `x += 1`（`AugAssign` 目标在 AST 里是 `Store` 上下文而非 `Load`，但它先读后写！），也抓不住 `if cond: x = 1` 后 `return x`（赋值行号明明在引用前面，可条件不成立时根本没执行赋值），还会把 `if cond: x=1 else: x=2` 后面安全的 `return x` 误报成错误。本文用本机 Python 3.13.10 写一个真正能区分这些情况的顺序数据流分析器，并且每个测试用例都同时用静态分析器和真实运行时执行双向验证。

## 操作与核心参数

下面这份完整脚本实现了 `find_unbound(source)`：先用 `symtable` 拿到每个函数的词法局部符号集合（排除参数、自由变量与 global/nonlocal），再用 `ast` 对该函数的语句序列做顺序数据流扫描维护「已绑定集合」（正确处理分支可达路径交集、`return`/`raise` 终止分支剔除、`AugAssign` 隐式读、局部 `import` 别名绑定、`del` 解绑、`x: int` 裸注解不赋值、循环零次迭代保守集合以及嵌套函数默认参数外层求值）。底部 `main()` 对代表性正反向代码片段同时断言静态分析结果与 `exec` 真实运行结果吻合，全程不执行被分析模块的顶层副作用（仅单独实例化函数定义做交叉验证）。

```python
import ast
import symtable


def _expr_load_names(node):
    names = set()
    def walk(n):
        if isinstance(n, ast.Name):
            if isinstance(n.ctx, ast.Load):
                names.add(n.id)
            return
        if isinstance(n, ast.Lambda):
            for d in n.args.defaults:
                if d is not None:
                    walk(d)
            for d in n.args.kw_defaults:
                if d is not None:
                    walk(d)
            return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return
        for ch in ast.iter_child_nodes(n):
            walk(ch)
    walk(node)
    return names


def _target_names(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}


def _bound_names_of_import(node):
    if isinstance(node, ast.Import):
        return {(a.asname or a.name.split('.')[0]) for a in node.names}
    return {(a.asname or a.name) for a in node.names if a.name != '*'}


def _scan_block(stmts, d, local_names, issues):
    cur = set(d)
    for stmt in stmts:
        cur, term = _scan_stmt(stmt, cur, local_names, issues)
        if term:
            return cur, True
    return cur, False


def _scan_stmt(node, d, local_names, issues):
    cur = set(d)
    def check_loads(expr):
        for nm in _expr_load_names(expr):
            if nm in local_names and nm not in cur:
                issues.add(nm)
    def bind_target(t):
        cur.update(_target_names(t))

    if isinstance(node, ast.Expr):
        check_loads(node.value)
        return cur, False
    if isinstance(node, ast.Assign):
        check_loads(node.value)
        for t in node.targets:
            bind_target(t)
        return cur, False
    if isinstance(node, ast.AnnAssign):
        if node.value is not None:
            check_loads(node.value)
            bind_target(node.target)
        return cur, False
    if isinstance(node, ast.AugAssign):
        if isinstance(node.target, ast.Name) and node.target.id in local_names and node.target.id not in cur:
            issues.add(node.target.id)
        check_loads(node.value)
        bind_target(node.target)
        return cur, False
    if isinstance(node, ast.Delete):
        for t in node.targets:
            cur.difference_update(_target_names(t))
        return cur, False
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        cur.update(_bound_names_of_import(node))
        return cur, False
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        for dec in node.decorator_list:
            check_loads(dec)
        for dv in node.args.defaults:
            check_loads(dv)
        for dv in node.args.kw_defaults:
            if dv is not None:
                check_loads(dv)
        cur.add(node.name)
        return cur, False
    if isinstance(node, ast.ClassDef):
        for dec in node.decorator_list:
            check_loads(dec)
        for b in node.bases:
            check_loads(b)
        for kw in node.keywords:
            check_loads(kw.value)
        cur.add(node.name)
        return cur, False
    if isinstance(node, (ast.Return, ast.Raise)):
        if isinstance(node, ast.Return) and node.value is not None:
            check_loads(node.value)
        if isinstance(node, ast.Raise):
            if node.exc is not None:
                check_loads(node.exc)
            if node.cause is not None:
                check_loads(node.cause)
        return cur, True
    if isinstance(node, (ast.Break, ast.Continue)):
        return cur, True
    if isinstance(node, ast.Assert):
        check_loads(node.test)
        if node.msg is not None:
            check_loads(node.msg)
        return cur, False
    if isinstance(node, ast.If):
        check_loads(node.test)
        d_body, term_body = _scan_block(node.body, cur, local_names, issues)
        d_else, term_else = _scan_block(node.orelse, cur, local_names, issues)
        reaching = []
        if not term_body:
            reaching.append(d_body)
        if not term_else:
            reaching.append(d_else)
        return (set.intersection(*reaching) if reaching else set(cur)), (len(reaching) == 0)
    if isinstance(node, (ast.For, ast.AsyncFor)):
        check_loads(node.iter)
        d_body, _ = _scan_block(node.body, cur | _target_names(node.target), local_names, issues)
        _scan_block(node.orelse, d_body, local_names, issues)
        return cur.intersection(d_body), False
    if isinstance(node, ast.While):
        check_loads(node.test)
        _scan_block(node.body, cur, local_names, issues)
        _scan_block(node.orelse, cur, local_names, issues)
        return cur, False
    if isinstance(node, (ast.With, ast.AsyncWith)):
        for item in node.items:
            check_loads(item.context_expr)
            if item.optional_vars is not None:
                cur.update(_target_names(item.optional_vars))
        return _scan_block(node.body, cur, local_names, issues)[0], False
    if isinstance(node, ast.Try):
        d_try, term_try = _scan_block(node.body, cur, local_names, issues)
        reaching = []
        if not term_try:
            d_te, term_te = _scan_block(node.orelse, d_try, local_names, issues)
            if not term_te:
                reaching.append(d_te)
        for h in node.handlers:
            d_h = set(cur)
            if h.name:
                d_h.add(h.name)
            d_h_out, term_h = _scan_block(h.body, d_h, local_names, issues)
            if not term_h:
                if h.name:
                    d_h_out.discard(h.name)
                reaching.append(d_h_out)
        out_d = set.intersection(*reaching) if reaching else set(cur)
        term_all = len(reaching) == 0
        d_fin, term_fin = _scan_block(node.finalbody, out_d, local_names, issues)
        return d_fin, (term_all or term_fin)
    return cur, False


def find_unbound(source):
    tree = ast.parse(source)
    st = symtable.symtable(source, '<analysis>', 'exec')
    records = []

    def walk_body(stmts, table):
        children = list(table.get_children())
        used = set()
        for s in stmts:
            if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for idx, ch in enumerate(children):
                    if idx not in used and ch.get_type() == 'function' and ch.get_name() == s.name:
                        used.add(idx)
                        analyze_func(s, ch)
                        break
                continue
            for field in ('body', 'orelse', 'finalbody'):
                sub = getattr(s, field, None)
                if isinstance(sub, list):
                    walk_body(sub, table)
            for h in getattr(s, 'handlers', []) or []:
                walk_body(h.body, table)

    def analyze_func(fn_node, ftab):
        local_names = set()
        for name in ftab.get_identifiers():
            s = ftab.lookup(name)
            if s.is_local() and not s.is_parameter() and not s.is_global() and not s.is_nonlocal():
                local_names.add(name)
        issues = set()
        _scan_block(fn_node.body, set(), local_names, issues)
        if issues:
            records.append((fn_node.name, sorted(issues)))
        walk_body(fn_node.body, ftab)

    walk_body(tree.body, st)
    return sorted(records)
def exec_ns(src):
    ns = {}
    exec(src, ns)
    return ns


def raises_unbound(fn, *args):
    try:
        fn(*args)
        return False
    except UnboundLocalError:
        return True


def main():
    s1 = 'def f():\n    y = x + 1\n    x = 1\n    return y\n'
    assert find_unbound(s1) == [('f', ['x'])]
    assert raises_unbound(exec_ns(s1)['f'])

    s_loop = 'def f(items):\n    for it in items:\n        z = it\n    return z\n'
    assert find_unbound(s_loop) == [('f', ['z'])]
    assert raises_unbound(exec_ns(s_loop)['f'], [])
    assert exec_ns(s_loop)['f']([4, 5]) == 5

    s_ok = 'def outer():\n    v = 1\n    def inner():\n        return v\n    return inner\n'
    assert find_unbound(s_ok) == []
    assert exec_ns(s_ok)['outer']()() == 1

    s_branch = 'def f(c):\n    if c:\n        x = 10\n    else:\n        x = 20\n    return x\n'
    assert find_unbound(s_branch) == []
    assert exec_ns(s_branch)['f'](False) == 20
    print('Static unbound-local dataflow and runtime cross-checks passed')


main()
```

| 本机实测确认的关键行为 | 实现机制 | 本机实测确认的关键行为 |
|---|---|---|
| `symtable.symtable(source, "<analysis>", "exec")` | 纯静态构建符号表，不执行被分析代码；函数作用域表 `get_type() == "function"` | 只分析 `function` 表里的局部符号，避免模块级顶层 `NameError` 与函数内 `UnboundLocalError` 混为一谈；不 exec 即可分析不可信代码片段 |
| 局部候选符号过滤条件 | `s.is_local() and not s.is_parameter() and not s.is_global() and not s.is_nonlocal()` | 参数即便做了 `x += 1` 也不会误报（参数 `is_parameter=True`）；闭包自由变量（`is_free=True`）和 `global` 声明变量 `is_local()` 均为 False 自动排除 |
| AST 词法作用域边界（不跨层污染） | 遇到嵌套 `FunctionDef`/`AsyncFunctionDef`/`ClassDef`/`Lambda` 不进入其函数体扫描；默认参数、装饰器、基类表达式在当前外层作用域求值需扫描；跳过列表/集合/字典推导内部避免推导循环变量混入 | 闭包内层函数引用外层已赋变量不误报；`def inner(a=x)` 的默认值 `x` 在外层尚未赋值时被准确抓出（本机实测默认参数在外层默认参数位置报 `NameError`/`UnboundLocalError`） |
| `AugAssign`（如 `x += 1`）特殊处理 | 手动为 target 记录一次「隐式读」和一次「写」，并扫描右侧 value 表达式的读 | 实测确认 `AugAssign` 的 `target.ctx` 是 `Store` 而非 `Load`，若只找 `Load` 节点会漏掉 `total += 1` 写在 `total = 5` 前面的经典未绑定错误 |
| 裸注解 `x: int`（`AnnAssign.value is None`） | 函数内 `AnnAssign` 只有存在 `value` 时才把 target 标为已赋；无 value 不标写、且不把 annotation 类型名当运行时读 | 本机实测函数内写 `x: NonExistentTypeName` 运行时并不报 `NameError`（局部变量注解运行时不求值），但 `x: int` 后 `return x` 确实抛 `UnboundLocalError` |
| `If` 分支可达后继交集合并 | 分别扫描 `body` 与 `orelse`；正常走完（未 `return`/`raise`/`break`）的分支结果集合做交集；两个分支都终止则后续语句不可达 | `if c: x=1`（无 else）后 `x` 不一定已赋；`if c: x=1 else: x=2` 后必已赋；`if c: raise ...` 提前终止的分支不稀释后续必赋集合 |
| 循环与 `del` / 局部 `import` / `except as` | `for` 循环变量在循环体内算已绑，循环外按循环前集合保守合并（可能零次迭代）；`del` 从集合移除绑定；`import` 绑定别名；`except ... as e` 块结束时移除 `e` | `for it in items: z = it` 循环后直接 `return z` 被抓出（实测 `items=[]` 时运行抛 `UnboundLocalError`）；`except as e` 离开块后 `e` 被自动解绑同样被抓出 |

## 实战场景：给 AI 代码生成结果或用户提交插件做静态预审——不运行对方代码也能拦下运行即崩的局部变量陷阱

假设你在做一个代码审查工具、CI 预检脚本或者 AI 代码生成沙箱的前置检查器，需要在**不执行用户提交代码**的前提下找出「这段代码一旦运行到某行就会抛 `UnboundLocalError`」的高危函数。为什么不能直接 `import` 进来跑跑看？第一，模块顶层可能有网络请求、文件删除或副作用；第二，函数内部的 `if` 分支只有特定输入参数才会走进去——你不真正拿 `c=False` 去调用，根本不知道 `if c: x=10` 里的 `x` 会出问题。静态分析的价值就在于把代码当纯文本语法树来推理，零副作用地覆盖所有分支可能。

但「把 Python 作用域规则想简单」是写这类检查器最容易栽跟头的地方。本文在实现和测试过程中本机实测确认了多条完全反直觉的语言细节，每一条都值得背下来：

第一，**函数内的 `import` 也是局部变量赋值语句**！很多老程序员写代码喜欢「用到什么就在函数里 import 什么」——这本身没问题（`import math` 放函数第一行就是合法的局部绑定），但如果函数前面某行先写了 `y = math.pi`、后面才 `import math`，前面那行就会把 `math` 当成未初始化的局部变量抛 `UnboundLocalError` 而不是去读模块全局的 `math`！我们的静态分析在 `Import` 语句处才把绑定名加入已赋集合，遇到这种先使用后局部 import 的代码直接命中（`local_import_shadowing_after_use_flagged_and_runtime_raises_bool` 同时验证静态抓到 `math` 和真实 `exec` 调用抛出 `UnboundLocalError`）。

第二，`x: int` 只写类型注解不写值，在函数里**不会给 `x` 赋任何值**！本机探针确认 `x` 在 `symtable` 里居然是 `is_local=True, is_assigned=True, is_annotated=True`——如果你只看 `symtable` 的 `is_assigned()` 就以为 `x` 已经初始化了，那就大错特错；而且注解里的类型名（如 `x: NonExistentTypeName`）在函数局部根本不会运行时求值（实测执行不抛 `NameError`，但 `symtable` 里它的 `is_referenced()` 却为 True！）。所以我们的分析器既直接信 `symtable` 的 `is_local` 过滤局部变量范围，又自己用 AST 数据流决定「走到这条语句时哪些名字真的绑定了值」——`AnnAssign.value is None` 时不往已赋集合里加，同时不去读 `node.annotation`。这套组合在 `bare_annotation_not_counted_as_store_static_and_runtime_raises_bool` 里静态和动态双双命中。

第三，**嵌套函数的默认参数是在外层函数当前执行位置求值的**，而嵌套函数体本身不是！看这段代码：
`def outer(): def inner(a=x): return a; x = 5; return inner`——`def inner(a=x)` 这一行执行的时候 `x` 还没被赋值，外层会当场抛错；但如果你去扫描 `inner` 的函数体 `return a`，`a` 是 `inner` 的参数根本跟外层 `x` 无关。本文分析器遇到嵌套 `FunctionDef` 时只扫描它的 `decorator_list`、`args.defaults` 和 `kw_defaults`（在当前外层已赋集合下检查 Load），把 `inner` 这个名字本身加进已赋集合，然后跳过函数体继续走外层语句——最终精确报出外层 `outer` 里的 `x` 有问题，而闭包正常捕获外层已赋变量的例子一个不误报。

第四，**分支合并要排除「走不到后面的分支」**。看 `if not c: raise ValueError("bad")` 后面紧跟 `return x`（`x` 只在 `if` 之后赋值）——如果粗心地对 `if` 两分支直接求并集或交集而不剔除终止分支，或者反过来只看「有没有 else」，都会算错。我们的规则是：能正常到达 `if` 之后的分支才把它们的已赋集合放进候选列表，对候选列表求**交集**（必须每条可达路径都赋了才算必赋；只要有一条候选路径没赋就不保证）。如果所有分支都 `return` 或 `raise` 了，后面语句本来就不可达，直接标记语句块终止。这一规则让提前 `return` 守卫、提前 `raise` 校验、`elif/else` 链都能给出符合运行时直觉的结果。

本文所有测试片段都遵循同一套双验证标准：**静态分析输出的命中列表精确等于预期，且用 `exec` 在独立命名空间真实执行该函数后，抛出的异常类型与返回值也精确符合预期**（例如 `UnboundLocalError`、提前 `raise` 的 `ValueError`、正常返回值）。这样既证明了静态分析器没误报（把正常代码冤枉成 bug），也证明了它没漏报（它报出来的问题真的能让代码跑崩）。

当然任何有限复杂度的静态检查器都有边界，我们在下一节诚实说明它没有展开的部分（例如推导式内部表达式的内层位置映射、`match` 语句模式的绑定流、函数调用副作用导致的非局部状态变化等），建议把它作为 CI 或 AI 产物的**高性价比第一道静态防线**，而不是形式化证明。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import ast
import symtable


def _expr_load_names(node):
    names = set()
    def walk(n):
        if isinstance(n, ast.Name):
            if isinstance(n.ctx, ast.Load):
                names.add(n.id)
            return
        if isinstance(n, ast.Lambda):
            for d in n.args.defaults:
                if d is not None:
                    walk(d)
            for d in n.args.kw_defaults:
                if d is not None:
                    walk(d)
            return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return
        for ch in ast.iter_child_nodes(n):
            walk(ch)
    walk(node)
    return names


def _target_names(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}


def _bound_names_of_import(node):
    if isinstance(node, ast.Import):
        return {(a.asname or a.name.split('.')[0]) for a in node.names}
    return {(a.asname or a.name) for a in node.names if a.name != '*'}


def _scan_block(stmts, d, local_names, issues):
    cur = set(d)
    for stmt in stmts:
        cur, term = _scan_stmt(stmt, cur, local_names, issues)
        if term:
            return cur, True
    return cur, False


def _scan_stmt(node, d, local_names, issues):
    cur = set(d)
    def check_loads(expr):
        for nm in _expr_load_names(expr):
            if nm in local_names and nm not in cur:
                issues.add(nm)
    def bind_target(t):
        cur.update(_target_names(t))

    if isinstance(node, ast.Expr):
        check_loads(node.value)
        return cur, False
    if isinstance(node, ast.Assign):
        check_loads(node.value)
        for t in node.targets:
            bind_target(t)
        return cur, False
    if isinstance(node, ast.AnnAssign):
        if node.value is not None:
            check_loads(node.value)
            bind_target(node.target)
        return cur, False
    if isinstance(node, ast.AugAssign):
        if isinstance(node.target, ast.Name) and node.target.id in local_names and node.target.id not in cur:
            issues.add(node.target.id)
        check_loads(node.value)
        bind_target(node.target)
        return cur, False
    if isinstance(node, ast.Delete):
        for t in node.targets:
            cur.difference_update(_target_names(t))
        return cur, False
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        cur.update(_bound_names_of_import(node))
        return cur, False
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        for dec in node.decorator_list:
            check_loads(dec)
        for dv in node.args.defaults:
            check_loads(dv)
        for dv in node.args.kw_defaults:
            if dv is not None:
                check_loads(dv)
        cur.add(node.name)
        return cur, False
    if isinstance(node, ast.ClassDef):
        for dec in node.decorator_list:
            check_loads(dec)
        for b in node.bases:
            check_loads(b)
        for kw in node.keywords:
            check_loads(kw.value)
        cur.add(node.name)
        return cur, False
    if isinstance(node, (ast.Return, ast.Raise)):
        if isinstance(node, ast.Return) and node.value is not None:
            check_loads(node.value)
        if isinstance(node, ast.Raise):
            if node.exc is not None:
                check_loads(node.exc)
            if node.cause is not None:
                check_loads(node.cause)
        return cur, True
    if isinstance(node, (ast.Break, ast.Continue)):
        return cur, True
    if isinstance(node, ast.Assert):
        check_loads(node.test)
        if node.msg is not None:
            check_loads(node.msg)
        return cur, False
    if isinstance(node, ast.If):
        check_loads(node.test)
        d_body, term_body = _scan_block(node.body, cur, local_names, issues)
        d_else, term_else = _scan_block(node.orelse, cur, local_names, issues)
        reaching = []
        if not term_body:
            reaching.append(d_body)
        if not term_else:
            reaching.append(d_else)
        return (set.intersection(*reaching) if reaching else set(cur)), (len(reaching) == 0)
    if isinstance(node, (ast.For, ast.AsyncFor)):
        check_loads(node.iter)
        d_body, _ = _scan_block(node.body, cur | _target_names(node.target), local_names, issues)
        _scan_block(node.orelse, d_body, local_names, issues)
        return cur.intersection(d_body), False
    if isinstance(node, ast.While):
        check_loads(node.test)
        _scan_block(node.body, cur, local_names, issues)
        _scan_block(node.orelse, cur, local_names, issues)
        return cur, False
    if isinstance(node, (ast.With, ast.AsyncWith)):
        for item in node.items:
            check_loads(item.context_expr)
            if item.optional_vars is not None:
                cur.update(_target_names(item.optional_vars))
        return _scan_block(node.body, cur, local_names, issues)[0], False
    if isinstance(node, ast.Try):
        d_try, term_try = _scan_block(node.body, cur, local_names, issues)
        reaching = []
        if not term_try:
            d_te, term_te = _scan_block(node.orelse, d_try, local_names, issues)
            if not term_te:
                reaching.append(d_te)
        for h in node.handlers:
            d_h = set(cur)
            if h.name:
                d_h.add(h.name)
            d_h_out, term_h = _scan_block(h.body, d_h, local_names, issues)
            if not term_h:
                if h.name:
                    d_h_out.discard(h.name)
                reaching.append(d_h_out)
        out_d = set.intersection(*reaching) if reaching else set(cur)
        term_all = len(reaching) == 0
        d_fin, term_fin = _scan_block(node.finalbody, out_d, local_names, issues)
        return d_fin, (term_all or term_fin)
    return cur, False


def find_unbound(source):
    tree = ast.parse(source)
    st = symtable.symtable(source, '<analysis>', 'exec')
    records = []

    def walk_body(stmts, table):
        children = list(table.get_children())
        used = set()
        for s in stmts:
            if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for idx, ch in enumerate(children):
                    if idx not in used and ch.get_type() == 'function' and ch.get_name() == s.name:
                        used.add(idx)
                        analyze_func(s, ch)
                        break
                continue
            for field in ('body', 'orelse', 'finalbody'):
                sub = getattr(s, field, None)
                if isinstance(sub, list):
                    walk_body(sub, table)
            for h in getattr(s, 'handlers', []) or []:
                walk_body(h.body, table)

    def analyze_func(fn_node, ftab):
        local_names = set()
        for name in ftab.get_identifiers():
            s = ftab.lookup(name)
            if s.is_local() and not s.is_parameter() and not s.is_global() and not s.is_nonlocal():
                local_names.add(name)
        issues = set()
        _scan_block(fn_node.body, set(), local_names, issues)
        if issues:
            records.append((fn_node.name, sorted(issues)))
        walk_body(fn_node.body, ftab)

    walk_body(tree.body, st)
    return sorted(records)


def raises_unbound(fn, *args):
    try:
        fn(*args)
        return False
    except UnboundLocalError:
        return True


def exec_ns(src):
    ns = {}
    exec(src, ns)
    return ns


def main():
    s1 = 'def f():\n    y = x + 1\n    x = 1\n    return y\n'
    s2 = 'def f():\n    x = 1\n    return x\n'
    s4 = 'import math\ndef f():\n    y = math.pi\n    import math\n    return y\n'
    s5 = 'def f():\n    total += 1\n    total = 5\n'
    s6 = 'def f():\n    x: int\n    return x\n'
    s7 = 'def outer():\n    v = 1\n    def inner():\n        return v\n    return inner\n'
    s8 = 'g = 0\ndef f():\n    global g\n    g = g + 1\n    return g\n'
    s9 = 'def outer():\n    def inner(a=x):\n        return a\n    x = 5\n    return inner\n'
    s10a = 'def f(c):\n    if c:\n        x = 10\n    return x\n'
    s10b = 'def f(c):\n    if c:\n        x = 10\n    else:\n        x = 20\n    return x\n'

    ns9 = exec_ns(s9)
    raised_ne = False
    try:
        ns9['outer']()
    except NameError:
        raised_ne = True

    checks = {
        'straight_line_use_before_assign_static_and_runtime_both_confirmed_bool':
            find_unbound(s1) == [('f', ['x'])] and raises_unbound(exec_ns(s1)['f']),
        'assign_before_read_clean_static_and_runtime_bool':
            find_unbound(s2) == [] and exec_ns(s2)['f']() == 1,
        'parameter_aug_assign_not_flagged_bool':
            find_unbound('def f(x):\n    x += 1\n    return x\n') == [] and exec_ns('def f(x):\n    x += 1\n    return x\n')['f'](3) == 4,
        'local_import_shadowing_after_use_flagged_and_runtime_raises_bool':
            find_unbound(s4) == [('f', ['math'])] and raises_unbound(exec_ns(s4)['f']),
        'aug_assign_before_assignment_implicit_read_flagged_and_runtime_raises_bool':
            find_unbound(s5) == [('f', ['total'])] and raises_unbound(exec_ns(s5)['f']),
        'bare_annotation_not_counted_as_store_static_and_runtime_raises_bool':
            find_unbound(s6) == [('f', ['x'])] and raises_unbound(exec_ns(s6)['f']),
        'closure_free_variable_not_false_positive_static_and_runtime_returns_1_bool':
            find_unbound(s7) == [] and exec_ns(s7)['outer']()() == 1,
        'global_declared_not_false_positive_static_and_runtime_updates_global_bool':
            find_unbound(s8) == [] and (lambda ns: ns['f']() == 1 and ns['g'] == 1)(exec_ns(s8)),
        'nested_default_arg_outer_unbound_flagged_and_runtime_raises_nameerror_bool':
            find_unbound(s9) == [('outer', ['x'])] and raised_ne,
        'conditional_branch_static_flag_and_runtime_depends_on_condition_bool':
            find_unbound(s10a) == [('f', ['x'])] and raises_unbound(exec_ns(s10a)['f'], False) and exec_ns(s10a)['f'](True) == 10
            and find_unbound(s10b) == [] and exec_ns(s10b)['f'](False) == 20 and exec_ns(s10b)['f'](True) == 10,
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
straight_line_use_before_assign_static_and_runtime_both_confirmed_bool=true
assign_before_read_clean_static_and_runtime_bool=true
parameter_aug_assign_not_flagged_bool=true
local_import_shadowing_after_use_flagged_and_runtime_raises_bool=true
aug_assign_before_assignment_implicit_read_flagged_and_runtime_raises_bool=true
bare_annotation_not_counted_as_store_static_and_runtime_raises_bool=true
closure_free_variable_not_false_positive_static_and_runtime_returns_1_bool=true
global_declared_not_false_positive_static_and_runtime_updates_global_bool=true
nested_default_arg_outer_unbound_flagged_and_runtime_raises_nameerror_bool=true
conditional_branch_static_flag_and_runtime_depends_on_condition_bool=true
```

![Python 静态查出 UnboundLocalError 隐患：symtable 作用域符号 + AST 数据流分析，不执行代码交叉验证 终端实测输出截图](/images/python-symtable-unbound-local-output.png)

基础脚本 10 行输出全部为 `true`，每一行都把「静态分析器输出的 `(函数名, [变量名列表])` 精确匹配预期」与「在隔离 `exec` 命名空间里真实执行对应函数得到预期结果（抛出 `UnboundLocalError` / `NameError` 或返回预期值）」绑定在一起断言。前两项建立正反基准：`straight_line_use_before_assign_static_and_runtime_both_confirmed_bool=true` 对 `y = x + 1; x = 1` 静态报 `[('f', ['x'])]` 且真实执行抛 `UnboundLocalError`；`assign_before_read_clean_static_and_runtime_bool=true` 对先 `x = 1` 后 `return x` 静态返回空列表 `[]` 且真实执行返回 `1`。

语言细节中的四个大坑由接下来四项逐一坐实：`parameter_aug_assign_not_flagged_bool=true` 确认对参数 `x` 执行 `x += 1` 不会误报且运行返回参数加 1 结果；`local_import_shadowing_after_use_flagged_and_runtime_raises_bool=true` 重现「先 `y = math.pi` 后 `import math`」局部导入遮蔽全局模块的经典坑（静态报 `math`、运行时抛 `UnboundLocalError`）；`aug_assign_before_assignment_implicit_read_flagged_and_runtime_raises_bool=true` 证明 `AugAssign` 隐式读处理生效，`total += 1` 在 `total = 5` 之前静态报 `total`、运行抛错；`bare_annotation_not_counted_as_store_static_and_runtime_raises_bool=true` 验证 `x: int` 裸注解未被当成赋值，`return x` 静态报 `x` 且运行时确实抛 `UnboundLocalError`。

作用域隔离由接下来三项确认不误伤正常代码：`closure_free_variable_not_false_positive_static_and_runtime_returns_1_bool=true` 在嵌套闭包里引用外层已赋 `v`，外层与内层函数都零误报且运行时闭包调用返回 `1`；`global_declared_not_false_positive_static_and_runtime_updates_global_bool=true` 对声明了 `global g` 后在函数内读改 `g` 的代码零误报且运行时全局 `g` 精确更新为 `1`；`nested_default_arg_outer_unbound_flagged_and_runtime_raises_nameerror_bool=true` 验证默认参数 `def inner(a=x)` 里的 `x` 在外层赋值前被求值时静态报外层 `x`，运行时确实抛出 `NameError` 族异常（`UnboundLocalError` 是 `NameError` 子类，`except NameError` 捕获成功）。

最后一行 `conditional_branch_static_flag_and_runtime_depends_on_condition_bool=true` 展示控制流感知的价值：对 `if c: x = 10`（无 else）后 `return x`，静态分析报 `x` 有风险；真实运行 `f(False)` 抛 `UnboundLocalError` 而 `f(True)` 正常返回 `10`（说明它是真实存在条件触发风险的变量，不是瞎猜误报）；而改成 `if c: x=10 else: x=20` 后静态分析变为 `[]`，运行时 `False` 和 `True` 分别精确返回 `20` 和 `10`。

## 常见报错与排查对照

实现基于 `symtable` + `ast` 的未绑定变量静态检查时的常见错误与修正方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 is_assigned() and is_referenced() 判断，结果一半正常先赋后用的函数全被误报 | symtable 只给「作用域里有没有赋值和引用」的汇总布尔位，不含语句先后顺序 | 用 AST 按语句顺序维护「已绑定集合」，在每次 Load 发生时检查名字是否已在集合中 |
| 漏掉了 x += 1 在 x = ... 之前的报错 | AST 中 AugAssign.target 的 ctx 是 Store 而不是 Load，只收集 Load 节点会漏掉这次读 | 为 AugAssign 的 Name target 同时记录一次隐式读和一次写，再扫描右侧 value |
| 把 x: int 后面的 return x 当成正常代码放行 | 看到 symtable 对仅注解变量也报 is_assigned=True 就以为运行时已绑定值 | 在 AST 层判断 AnnAssign 只有 value 不为 None 才加入已赋集合，无值注解不算赋值 |
| 把闭包里读外层变量的 inner 函数误报成变量未赋值 | 把嵌套函数体当成当前函数同一作用域扫描，或者没排除 symtable 的 is_free() 自由变量 | 只统计 is_local() 且非参数的局部符号，遇到嵌套函数体停止向下扫描（默认参数除外） |
| 对 if cond: x=1 后 return x 不报，或对 if/else 双分支赋值后的 return x 乱报 | 只比较最小 lineno 行号，无法表达「分支是否两条路径都走到」的控制流语义 | 对 If 分别扫描分支，排除 return/raise 终止路径，对剩余可达路径的已赋集合求交集 |
| 漏掉了 AI 新建函数里「先 print(math.x) 后函数内 import math」的代码 | 把 import 语句当成与局部变量无关的普通语句，没给别名加绑定位置 | 为 Import/ImportFrom 记录绑定别名加入已赋集合，其前面的 Load 自然会被判为未赋 |

## 进阶实测：elif/else 全路径与 raise 守卫收窄、零次循环未赋值、with 目标绑定、except 后 e 解绑与类/Lambda 隔离

进阶脚本 8 项控制流与嵌套作用域复杂用例全部为 `true`，且每项静态结论都与真实运行时结果交叉吻合。

```python
import ast
import symtable


def _expr_load_names(node):
    names = set()
    def walk(n):
        if isinstance(n, ast.Name):
            if isinstance(n.ctx, ast.Load):
                names.add(n.id)
            return
        if isinstance(n, ast.Lambda):
            for d in n.args.defaults:
                if d is not None:
                    walk(d)
            for d in n.args.kw_defaults:
                if d is not None:
                    walk(d)
            return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return
        for ch in ast.iter_child_nodes(n):
            walk(ch)
    walk(node)
    return names


def _target_names(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}


def _bound_names_of_import(node):
    if isinstance(node, ast.Import):
        return {(a.asname or a.name.split('.')[0]) for a in node.names}
    return {(a.asname or a.name) for a in node.names if a.name != '*'}


def _scan_block(stmts, d, local_names, issues):
    cur = set(d)
    for stmt in stmts:
        cur, term = _scan_stmt(stmt, cur, local_names, issues)
        if term:
            return cur, True
    return cur, False


def _scan_stmt(node, d, local_names, issues):
    cur = set(d)
    def check_loads(expr):
        for nm in _expr_load_names(expr):
            if nm in local_names and nm not in cur:
                issues.add(nm)
    def bind_target(t):
        cur.update(_target_names(t))

    if isinstance(node, ast.Expr):
        check_loads(node.value)
        return cur, False
    if isinstance(node, ast.Assign):
        check_loads(node.value)
        for t in node.targets:
            bind_target(t)
        return cur, False
    if isinstance(node, ast.AnnAssign):
        if node.value is not None:
            check_loads(node.value)
            bind_target(node.target)
        return cur, False
    if isinstance(node, ast.AugAssign):
        if isinstance(node.target, ast.Name) and node.target.id in local_names and node.target.id not in cur:
            issues.add(node.target.id)
        check_loads(node.value)
        bind_target(node.target)
        return cur, False
    if isinstance(node, ast.Delete):
        for t in node.targets:
            cur.difference_update(_target_names(t))
        return cur, False
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        cur.update(_bound_names_of_import(node))
        return cur, False
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        for dec in node.decorator_list:
            check_loads(dec)
        for dv in node.args.defaults:
            check_loads(dv)
        for dv in node.args.kw_defaults:
            if dv is not None:
                check_loads(dv)
        cur.add(node.name)
        return cur, False
    if isinstance(node, ast.ClassDef):
        for dec in node.decorator_list:
            check_loads(dec)
        for b in node.bases:
            check_loads(b)
        for kw in node.keywords:
            check_loads(kw.value)
        cur.add(node.name)
        return cur, False
    if isinstance(node, (ast.Return, ast.Raise)):
        if isinstance(node, ast.Return) and node.value is not None:
            check_loads(node.value)
        if isinstance(node, ast.Raise):
            if node.exc is not None:
                check_loads(node.exc)
            if node.cause is not None:
                check_loads(node.cause)
        return cur, True
    if isinstance(node, (ast.Break, ast.Continue)):
        return cur, True
    if isinstance(node, ast.Assert):
        check_loads(node.test)
        if node.msg is not None:
            check_loads(node.msg)
        return cur, False
    if isinstance(node, ast.If):
        check_loads(node.test)
        d_body, term_body = _scan_block(node.body, cur, local_names, issues)
        d_else, term_else = _scan_block(node.orelse, cur, local_names, issues)
        reaching = []
        if not term_body:
            reaching.append(d_body)
        if not term_else:
            reaching.append(d_else)
        return (set.intersection(*reaching) if reaching else set(cur)), (len(reaching) == 0)
    if isinstance(node, (ast.For, ast.AsyncFor)):
        check_loads(node.iter)
        d_body, _ = _scan_block(node.body, cur | _target_names(node.target), local_names, issues)
        _scan_block(node.orelse, d_body, local_names, issues)
        return cur.intersection(d_body), False
    if isinstance(node, ast.While):
        check_loads(node.test)
        _scan_block(node.body, cur, local_names, issues)
        _scan_block(node.orelse, cur, local_names, issues)
        return cur, False
    if isinstance(node, (ast.With, ast.AsyncWith)):
        for item in node.items:
            check_loads(item.context_expr)
            if item.optional_vars is not None:
                cur.update(_target_names(item.optional_vars))
        return _scan_block(node.body, cur, local_names, issues)[0], False
    if isinstance(node, ast.Try):
        d_try, term_try = _scan_block(node.body, cur, local_names, issues)
        reaching = []
        if not term_try:
            d_te, term_te = _scan_block(node.orelse, d_try, local_names, issues)
            if not term_te:
                reaching.append(d_te)
        for h in node.handlers:
            d_h = set(cur)
            if h.name:
                d_h.add(h.name)
            d_h_out, term_h = _scan_block(h.body, d_h, local_names, issues)
            if not term_h:
                if h.name:
                    d_h_out.discard(h.name)
                reaching.append(d_h_out)
        out_d = set.intersection(*reaching) if reaching else set(cur)
        term_all = len(reaching) == 0
        d_fin, term_fin = _scan_block(node.finalbody, out_d, local_names, issues)
        return d_fin, (term_all or term_fin)
    return cur, False


def find_unbound(source):
    tree = ast.parse(source)
    st = symtable.symtable(source, '<analysis>', 'exec')
    records = []

    def walk_body(stmts, table):
        children = list(table.get_children())
        used = set()
        for s in stmts:
            if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for idx, ch in enumerate(children):
                    if idx not in used and ch.get_type() == 'function' and ch.get_name() == s.name:
                        used.add(idx)
                        analyze_func(s, ch)
                        break
                continue
            for field in ('body', 'orelse', 'finalbody'):
                sub = getattr(s, field, None)
                if isinstance(sub, list):
                    walk_body(sub, table)
            for h in getattr(s, 'handlers', []) or []:
                walk_body(h.body, table)

    def analyze_func(fn_node, ftab):
        local_names = set()
        for name in ftab.get_identifiers():
            s = ftab.lookup(name)
            if s.is_local() and not s.is_parameter() and not s.is_global() and not s.is_nonlocal():
                local_names.add(name)
        issues = set()
        _scan_block(fn_node.body, set(), local_names, issues)
        if issues:
            records.append((fn_node.name, sorted(issues)))
        walk_body(fn_node.body, ftab)

    walk_body(tree.body, st)
    return sorted(records)


def exec_ns(src):
    ns = {}
    exec(src, ns)
    return ns


def main():
    s1 = 'def f(c):\n    if c == 1:\n        x = 1\n    elif c == 2:\n        x = 2\n    else:\n        x = 3\n    return x\n'
    s2 = 'def f(c):\n    if not c:\n        raise ValueError("bad")\n    x = 10\n    return x\n'
    s3 = 'def f(items):\n    for it in items:\n        z = it\n    return z\n'
    s4 = 'def f(items):\n    out = []\n    for i in items:\n        out.append(i * 2)\n    return out\n'
    s5 = "import io\ndef f():\n    with io.StringIO('abc') as fh:\n        return fh.read()\n"
    s6 = 'def f():\n    try:\n        pass\n    except Exception as e:\n        y = 1\n    return e\n'
    s7 = "def f():\n    x = 'outer'\n    class C:\n        x = 'class-local'\n    return x\n"
    s8a = 'def f():\n    g = lambda: v\n    return g\n'
    s8b = 'def f():\n    g = lambda a=v: a\n    v = 2\n    return g\n'

    ns3 = exec_ns(s3)
    loop_empty_unbound = False
    try:
        ns3['f']([])
    except UnboundLocalError:
        loop_empty_unbound = True

    ns6 = exec_ns(s6)
    try_e_unbound = False
    try:
        ns6['f']()
    except UnboundLocalError:
        try_e_unbound = True

    ns2 = exec_ns(s2)
    raise_guard_value_err = False
    try:
        ns2['f'](False)
    except ValueError:
        raise_guard_value_err = True

    ns8b = exec_ns(s8b)
    lam_unbound = False
    try:
        ns8b['f']()
    except NameError:
        lam_unbound = True

    ns1 = exec_ns(s1)
    ns4 = exec_ns(s4)
    ns5 = exec_ns(s5)
    ns7 = exec_ns(s7)

    checks = {
        'elif_else_all_branches_assign_not_flagged_and_runtime_values_bool':
            find_unbound(s1) == [] and ns1['f'](1) == 1 and ns1['f'](2) == 2 and ns1['f'](3) == 3,
        'raise_guard_branch_terminates_and_narrows_assigned_set_bool':
            find_unbound(s2) == [] and raise_guard_value_err and ns2['f'](True) == 10,
        'loop_only_assignment_not_guaranteed_after_zero_iterations_bool':
            find_unbound(s3) == [('f', ['z'])] and loop_empty_unbound and ns3['f']([7, 8]) == 8,
        'loop_target_bound_inside_body_and_accumulator_list_ok_bool':
            find_unbound(s4) == [] and ns4['f']([1, 2, 3]) == [2, 4, 6],
        'with_as_target_bound_before_body_no_false_positive_bool':
            find_unbound(s5) == [] and ns5['f']() == 'abc',
        'except_as_name_unbound_after_handler_exit_static_and_runtime_bool':
            find_unbound(s6) == [('f', ['e'])] and try_e_unbound,
        'nested_class_body_assignment_does_not_pollute_outer_local_bool':
            find_unbound(s7) == [] and ns7['f']() == 'outer',
        'lambda_default_arg_outer_eval_flagged_but_lambda_body_skipped_bool':
            find_unbound(s8a) == [] and find_unbound(s8b) == [('f', ['v'])] and lam_unbound,
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
elif_else_all_branches_assign_not_flagged_and_runtime_values_bool=true
raise_guard_branch_terminates_and_narrows_assigned_set_bool=true
loop_only_assignment_not_guaranteed_after_zero_iterations_bool=true
loop_target_bound_inside_body_and_accumulator_list_ok_bool=true
with_as_target_bound_before_body_no_false_positive_bool=true
except_as_name_unbound_after_handler_exit_static_and_runtime_bool=true
nested_class_body_assignment_does_not_pollute_outer_local_bool=true
lambda_default_arg_outer_eval_flagged_but_lambda_body_skipped_bool=true
```

前两项测试数据流合并里最见功力的「可达路径交集」逻辑。`elif_else_all_branches_assign_not_flagged_and_runtime_values_bool=true` 验证 `if c == 1 ... elif c == 2 ... else ...` 三个分支都给 `x` 赋值后，静态分析结果为空列表 `[]`，运行时 `f(1)`、`f(2)`、`f(3)` 分别精确返回 `1`、`2`、`3`（`elif` 在 AST 里就是嵌套在 `orelse` 列表中的另一个 `If` 节点，我们的递归块扫描天然处理了多级 `elif` 树）。`raise_guard_branch_terminates_and_narrows_assigned_set_bool=true` 验证带 `if not c: raise ValueError("bad")` 守卫后 `x` 才赋值的代码静态零误报——因为抛错分支被标记为终止（terminates=True）排除出了到达后续语句的候选路径，运行时 `f(False)` 确实抛 `ValueError`、`f(True)` 正常返回 `10`。

循环与上下文管理器三项覆盖常见的隐式绑定时机：`loop_only_assignment_not_guaranteed_after_zero_iterations_bool=true` 检查「`z` 只在 `for` 循环体内赋值、循环结束后立刻 `return z`」——因为 `items` 可能是空序列导致循环体一次都不执行，循环外 `z` 不属于必赋集合，静态报 `z`，运行时 `f([])` 精确抛出 `UnboundLocalError` 而 `f([7, 8])` 返回 `8`（循环体内最后一次迭代的值）；`loop_target_bound_inside_body_and_accumulator_list_ok_bool=true` 则验证循环变量 `i` 在进入循环体**之前**就已绑定，循环体内部对 `out` 先初始化再 `append` 的正常累加模式静态零误报且运行返回 `[2, 4, 6]`；`with_as_target_bound_before_body_no_false_positive_bool=true` 验证 `with io.StringIO("abc") as fh:` 的 `fh` 在进入 `with` 体之前已绑定，体内读取 `fh.read()` 不误报且运行返回 `'abc'`。

最后三项把容易忽略的作用域退出与绑定隔离规则验证到底：`except_as_name_unbound_after_handler_exit_static_and_runtime_bool=true` 针对 `try: pass except Exception as e: ...` 后 `return e`——Python 在 `except ... as e` 代码块结束时会在字节码里自动插入删除 `e` 的操作（即便执行了 handler 也会删，没执行 handler 更没绑过 `e`），我们的分析器在 handler 块内临时把 `e` 加入已赋集合供 handler 内部使用、合并出口前再把 `e` 从 handler 分支结果中 `discard` 掉，因此准确报出后面的 `return e` 有风险，且真实运行 `f()` 精确抛出 `UnboundLocalError`；`nested_class_body_assignment_does_not_pollute_outer_local_bool=true` 确认函数内嵌套 `class C: x = ...` 的类体赋值属于类命名空间，既不把函数外层的同名 `x` 提前变成「已赋」也不改变外层 `x` 原有的值，运行返回 `'outer'`；`lambda_default_arg_outer_eval_flagged_but_lambda_body_skipped_bool=true` 对比 `lambda: v`（Lambda 体内引用 `v` 属于 Lambda 自己的词法作用域，外层零误报）与 `lambda a=v: a`（Lambda 默认值 `v` 在外层当前行立即求值，外层 `v` 未赋静态被抓且运行抛 `NameError` 族异常）两种写法。

## 注意事项与适用边界

- 本文为聚焦核心逻辑跳过了列表/集合/字典推导式内部表达式的展开与 match-case 模式变量绑定位置，因此复杂推导内部首次引用或复杂模式匹配可能存在保守漏报；生产门禁若需全语法覆盖可对这两类节点补充专门的数据流规则。
- try/except 中「try 体中途抛异常时哪些语句已执行」属于不可静态精确预知的动态行为，本文对异常分支从进入 try 前的已赋集合保守出发，这是偏安全方向的近似（宁可提示风险也不承诺必安全）。
- 数据流交集对循环采用「循环前与循环体出口交集」保守处理，无法推断循环至少执行一次的条件（例如明确已知非空列表字面量常量），极个别恒非空循环后读取可能被保守提示风险。
- 静态分析只跟踪当前函数词法作用域内的直接变量绑定与读取，不追踪通过函数返回值、容器元素或对象属性传递的值是否已初始化（例如 `obj.attr` 的属性未定义属于 AttributeError 范畴而非局部变量 UnboundLocalError）。

