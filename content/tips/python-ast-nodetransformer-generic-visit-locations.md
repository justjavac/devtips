---
title: NodeTransformer 改写返回值与位置补齐实测坑
slug: python-ast-nodetransformer-generic-visit-locations
summary: NodeTransformer 只覆写 generic_visit；列表字段可拼接删除，新节点须补齐位置再编译。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-22'
publishedAt: '2026-08-22'
tags:
- python
- ast
- stdlib
---

本文用纯内存 ast.parse、NodeTransformer 子类与 compile 实测演示语法树节点替换、语句拼接与位置补齐的完整闭环，帮你避开改了没生效、编译抛 TypeError 与子树漏遍历这三类高频坑。

很多人以为 ast.NodeTransformer 重写了遍历入口 visit，实际上本机 Python 3.13.10 的类字典给出了反直觉答案：它的继承链是 NodeTransformer、NodeVisitor、object，类自身 __dict__ 里非 dunder 成员只有 generic_visit 一个，visit 方法与 NodeVisitor.visit 是同一个函数对象，generic_visit 才是被覆写的那个。这意味着分派规则完全沿用父类：visit 按节点类名拼出 visit_ 加类名的方法名去实例上查找，找不到就退回 self.generic_visit。真正的改写能力来自被覆写的 generic_visit——它遍历节点的 _fields，对单节点字段调用 self.visit 拿返回值做 setattr 替换，对列表字段则收集每个元素的 visit 返回值并重排整个列表。所以你在 visit_Call、visit_BinOp 里写 return 什么，最终是由上一层父节点的 generic_visit 消费并决定父字段装什么的。

把同样的改写逻辑放进 ast.NodeVisitor 子类是新手最常见的失效现场：NodeVisitor.visit 本身确实写着 return visitor(node)，直接对单个叶子调 v.visit(leaf) 甚至能拿到你返回的新节点；但 NodeVisitor.generic_visit 在循环里调用 self.visit(item) 后把结果直接丢弃，于是对整棵 Module 树调 visit 返回 None，原树纹丝不动。NodeTransformer 恰好反其道而行，而且返回值语义比「替换节点」更细：在列表字段（例如 Module.body、If.body）里返回 None 表示把这条语句从列表剔除，返回列表表示在原地展开拼接多条语句，底层用 old_value[:] = new_values 做切片赋值，连 body 列表对象本身的身份都保持不变；而在单节点字段（例如 Assign.value）里返回 None 执行的却是 delattr(node, field)——直接把 value 属性删掉，不是把它设为 None，后续 compile 因此抛 TypeError 而非 ValueError。

位置信息是另一道必须跨过的门槛：ast.parse 解析出来的节点自带 lineno、col_offset、end_lineno、end_col_offset 四个属性，但用 ast.Constant、ast.BinOp 构造器手工 new 出来的节点默认一个都没有，直接 compile 会抛 TypeError；ast.unparse 却不需要行号也能反解出源码，这常让人误以为树已经可以直接编译。ast.copy_location 负责把模板节点的四个位置字段精确拷到新节点（列号原样保留），ast.fix_missing_locations 则只补齐仍缺位置的节点、不覆盖已有列号，并返回同一个根节点。工程上的稳妥顺序固定为：新建或替换节点时先用 copy_location 对齐被替换节点位置，整棵树的结构改写全部结束后、compile 之前最后调用一次 fix_missing_locations 兜底。本文聚焦源码树纯内存改写与位置语义，与已有讲 compile 执行模式或 sys.settrace 行号追踪的文章边界分开。

## 操作与核心参数

下面这段核心代码在同一份源码文本上同时演示了表达式字段替换与语句列表一换多拼接。DemoTransform 的 visit_BinOp 先把子节点遍历一遍，再把加法节点换成左操作数不变、右操作数换成常量 10 的乘法 BinOp：外层新 BinOp 故意不拷位置以便观察报错，右子节点则用 ast.copy_location 对齐原右操作数（col_offset 12）。visit_Expr 对 append 调用语句返回由两条语句组成的列表，触发列表字段原地拼接。

读输出时按顺序对照六行即可看清因果：第一行 unparse 已经能看到 total = 2 * 10 与展开的 items.append(1)、items.append(2)，说明反解析不需要位置属性；第二行 compile_before_fix 打出 TypeError，是因为外层新 BinOp 还缺 lineno；调用 fix_missing_locations 后 outer_lineno_after_fix 变为 1，而此前已用 copy_location 设置过的 copied_right_col 仍是 12 没被覆盖；最后 exec_total 为 20（2 乘 10）、exec_items 为 [1, 2]，证明编译执行结果与 AST 结构改写完全一致。

```python
import ast

SOURCE = 'total = 2 + 3\nitems = []\nitems.append(1)\n'

class DemoTransform(ast.NodeTransformer):
    def visit_BinOp(self, node):
        self.generic_visit(node)
        new_right = ast.copy_location(ast.Constant(value=10), node.right)
        return ast.BinOp(left=node.left, op=ast.Mult(), right=new_right)

    def visit_Expr(self, node):
        self.generic_visit(node)
        call = node.value
        if isinstance(call, ast.Call) and getattr(call.func, 'attr', '') == 'append':
            extra = ast.parse('items.append(2)').body[0]
            return [node, extra]
        return node

tree = ast.parse(SOURCE)
rewritten = DemoTransform().visit(tree)
print('unparse:', ast.unparse(rewritten).replace('\n', ' | '))

try:
    compile(rewritten, '<demo>', 'exec')
    raise SystemExit('expected TypeError before fixing locations')
except TypeError as exc:
    print('compile_before_fix:', type(exc).__name__)

ast.fix_missing_locations(rewritten)
body_node = rewritten.body[0].value
print('outer_lineno_after_fix:', body_node.lineno)
print('copied_right_col:', body_node.right.col_offset)
ns = {}
exec(compile(rewritten, '<demo>', 'exec'), ns)
print('exec_total:', ns['total'])
print('exec_items:', ns['items'])
```

| 本机实测行为与使用边界 | 规范机制与返回值处理 | 本机实测行为与使用边界 |
|---|---|---|
| generic_visit(node) 遍历 | 遍历 _fields：列表字段过滤 None 并拼接非 AST 返回值，单字段用返回值替换 | 子类覆写 visit_X 处理内部节点时须显式调用它，否则当前节点的子字段不会被遍历 |
| visit_X(node) 返回值处理规则 | 返回 AST 替换当前位置；列表字段中 None 删除元素、列表返回值原地拼接 | 单字段返回 None 执行 delattr 删属性；返回列表会把 list 直接塞进字段并在 compile 报错 |
| NodeVisitor 与 visit 分派 | visit 按类名找 visit_ 前缀方法，缺失则退回 generic_visit；visit 返回被调方法结果 | NodeVisitor.generic_visit 忽略子 visit 返回值，整树 visit 返回 None 且不改写原树 |
| copy_location(new, old) | 把 old 的四个行列位置字段精确复制到 new，返回值为 new 节点本身 | 只复制当前节点不递归子树，且已有位置后续不会被 fix_missing_locations 覆盖 |
| fix_missing_locations(node) | 递归遍历并只为缺失位置属性的节点补齐父级位置，返回同一个 node 对象 | 必须在所有新建节点完成后调用；先 fix 再塞入的新节点依旧缺 lineno 导致编译失败 |
| body 列表字段与 value 单字段对比 | body、orelse 等为语句或表达式列表；value、test、left 等为单个 AST 字段 | 返回多节点拼接只对列表字段有效；对表达式字段返回列表或删属性都会在编译期暴露 |
| compile 与 unparse 差异 | unparse 将 AST 反解为源码文本；compile 将带完整位置与字段的 AST 编译为代码对象 | unparse 不检查位置属性，缺 lineno 的改写树能 unparse 却在 compile 抛 TypeError |

## 批量改写模板代码时的遍历与位置实战

设想你在维护一套内部配置生成器：模板文件里写着占位常量、基础算术表达式和成组的初始化调用语句，构建阶段要把某些常量放大替换、把某些初始化语句展开成两条具体操作、或者批量剔除调试用的 assert 语句。这类需求用字符串正则替换极易误伤注释和相似文本，而 AST 改写器可以精确命中节点类型。落地时第一步用 ast.parse 把模板字符串解析成 Module 树，所有实验都在内存中进行，不要直接改写磁盘源文件，先拿 ast.unparse 输出人工核对语句顺序是否符合预期。

第二步编写 NodeTransformer 子类时按节点是否含子树分两类处理：Constant、Name 这类叶子节点在 visit_Constant 里按值返回新节点或原节点即可；Call、BinOp、FunctionDef、If 这类内部节点若希望规则继续作用于参数、左值或函数体，第一行就写 self.generic_visit(node)，处理完子树后再构造替换结果或修改当前节点返回。若要把一条语句扩成多条，就在列表字段对应的 visit_Expr 或 visit_Assign 中返回新语句列表；若要删除语句则返回 None。构造新语句最省事且自带合法位置的方式是用 ast.parse 解析一小段固定模板字符串后取其 body 元素，再按需求填充字段，这样新语句的各层子节点天然具备位置属性。

第三步是统一收尾而不是边改边编译：整棵树的所有 visit 变换完成后，先检查是否还有手动新建未走 copy_location 的节点，紧接着在根节点上调用一次 ast.fix_missing_locations(tree)，确认返回值与 tree 是同一对象，然后再 compile(tree, 文件名标记, 模式)。预期在 exec 模式下编译通过并执行得到断言中的数值；如果在这时看到 TypeError，优先排查三类原因——某条 visit 在 fix 之后又返回了未补齐的新节点、非列表字段被塞进了 list、或者某必填字段被 delattr 删掉了（比如对表达式返回了 None）。定位时用 ast.dump 打印出错语句节点的字段名与类型，比在源码文本里盲找要快得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import ast
import inspect


def check_transformer_only_overrides_generic_visit():
    assert issubclass(ast.NodeTransformer, ast.NodeVisitor) is True
    mro_names = [c.__name__ for c in ast.NodeTransformer.__mro__]
    assert mro_names == ['NodeTransformer', 'NodeVisitor', 'object'], mro_names
    own_keys = sorted(k for k in ast.NodeTransformer.__dict__ if not k.startswith('__'))
    assert own_keys == ['generic_visit'], own_keys
    assert (ast.NodeTransformer.visit is ast.NodeVisitor.visit) is True
    assert (ast.NodeTransformer.generic_visit is ast.NodeVisitor.generic_visit) is False
    assert str(inspect.signature(ast.NodeTransformer.generic_visit)) == '(self, node)'
    return True


def check_transformer_mutates_root_and_dfs_order():
    class MulTwo(ast.NodeTransformer):
        def __init__(self):
            self.seen = []

        def visit_Constant(self, node):
            self.seen.append(node.value)
            if isinstance(node.value, int) and node.value == 1:
                return ast.Constant(value=10)
            return node

    src = 'x = foo(1, 2)\ny = 3\n'
    t1 = ast.parse(src)
    tr = MulTwo()
    t2 = tr.visit(t1)
    assert t2 is t1
    assert tr.seen == [1, 2, 3], tr.seen
    got = ast.unparse(t2).replace('\n', ' | ')
    assert got == 'x = foo(10, 2) | y = 3', got
    return True


def check_nodevisitor_drops_tree_rewrite():
    class VisMul(ast.NodeVisitor):
        def visit_Constant(self, node):
            if isinstance(node.value, int) and node.value == 1:
                return ast.Constant(value=999)
            return node

    t3 = ast.parse('x = foo(1, 2)\ny = 3\n')
    v = VisMul()
    ret_mod = v.visit(t3)
    assert ret_mod is None, type(ret_mod).__name__
    assert ast.unparse(t3).replace('\n', ' | ') == 'x = foo(1, 2) | y = 3'
    leaf = t3.body[0].value.args[0]
    leaf_ret = v.visit(leaf)
    assert isinstance(leaf_ret, ast.Constant) and leaf_ret.value == 999
    assert leaf.value == 1
    return True


def check_skipping_generic_visit_leaves_args_unvisited():
    class NoGen(ast.NodeTransformer):
        def visit_Call(self, node):
            node.func = ast.Name(id='bar', ctx=ast.Load())
            return node

    t_no = NoGen().visit(ast.parse('x = foo(1, 2)\ny = 3\n'))
    got_no = ast.unparse(t_no).replace('\n', ' | ')
    assert got_no == 'x = bar(1, 2) | y = 3', got_no
    err_name = ''
    try:
        compile(t_no, '<dt>', 'exec')
    except Exception as exc:
        err_name = type(exc).__name__
    assert err_name == 'TypeError', err_name

    class WithGen(ast.NodeTransformer):
        def visit_Call(self, node):
            self.generic_visit(node)
            node.func = ast.Name(id='bar', ctx=ast.Load())
            return node

        def visit_Constant(self, node):
            if isinstance(node.value, int) and node.value == 1:
                return ast.Constant(value=10)
            return node

    t_ok = ast.fix_missing_locations(WithGen().visit(ast.parse('x = foo(1, 2)\n')))
    got_ok = ast.unparse(t_ok).replace('\n', ' | ')
    assert got_ok == 'x = bar(10, 2)', got_ok
    ns_ok = {'bar': lambda a, b: a + b}
    exec(compile(t_ok, '<dt>', 'exec'), ns_ok)
    assert ns_ok['x'] == 12, ns_ok
    return True


def check_manual_ast_nodes_lack_location_typeerror():
    class ReplBin(ast.NodeTransformer):
        def visit_BinOp(self, node):
            self.generic_visit(node)
            return ast.BinOp(left=node.left, op=ast.Mult(), right=ast.Constant(value=5))

    t = ReplBin().visit(ast.parse('z = 1 + 2\n'))
    new_b = t.body[0].value
    assert isinstance(new_b, ast.BinOp)
    assert hasattr(new_b, 'lineno') is False
    assert hasattr(new_b.right, 'lineno') is False
    assert hasattr(new_b.left, 'lineno') is True
    err_name = ''
    try:
        compile(t, '<dt>', 'exec')
    except Exception as exc:
        err_name = type(exc).__name__
    assert err_name == 'TypeError', err_name
    return True


def check_fix_locations_fills_only_missing_spans():
    class ReplBin(ast.NodeTransformer):
        def visit_BinOp(self, node):
            self.generic_visit(node)
            return ast.BinOp(left=node.left, op=ast.Mult(), right=ast.Constant(value=5))

    t = ReplBin().visit(ast.parse('z = 1 + 2\n'))
    new_b = t.body[0].value
    ret = ast.fix_missing_locations(t)
    assert ret is t
    pos = lambda n: (n.lineno, n.col_offset, n.end_lineno, n.end_col_offset)
    assert pos(new_b) == (1, 0, 1, 9), pos(new_b)
    assert pos(new_b.right) == (1, 0, 1, 9), pos(new_b.right)
    assert pos(new_b.left) == (1, 4, 1, 5), pos(new_b.left)
    assert new_b.lineno == new_b.right.lineno == 1
    assert new_b.col_offset <= new_b.right.col_offset
    assert new_b.end_col_offset >= new_b.right.end_col_offset
    ns = {}
    exec(compile(t, '<dt>', 'exec'), ns)
    assert ns['z'] == 5, ns
    assert str(inspect.signature(ast.fix_missing_locations)) == '(node)'
    return True


def check_copy_location_preserves_exact_columns():
    t6 = ast.parse('val = 40 + 2\n')
    orig_add = t6.body[0].value
    new_right = ast.Constant(value=99)
    ret = ast.copy_location(new_right, orig_add.right)
    assert ret is new_right
    pos = lambda n: (n.lineno, n.col_offset, n.end_lineno, n.end_col_offset)
    assert pos(new_right) == pos(orig_add.right)
    assert pos(new_right) == (1, 11, 1, 12), pos(new_right)
    t6.body[0].value.right = new_right
    ast.fix_missing_locations(t6)
    assert pos(new_right) == (1, 11, 1, 12), pos(new_right)
    ns = {}
    exec(compile(t6, '<dt>', 'exec'), ns)
    assert ns['val'] == 139, ns
    return True


def check_return_list_splices_statement_lists():
    class ExpandAppend(ast.NodeTransformer):
        def visit_Expr(self, node):
            self.generic_visit(node)
            v = node.value
            if isinstance(v, ast.Call) and getattr(v.func, 'attr', '') == 'append':
                return [
                    ast.parse('acc.append(100)').body[0],
                    ast.parse('acc.append(200)').body[0],
                ]
            return node

    st2 = ast.parse('acc = []\nacc.append(1)\nacc.append(2)\n')
    orig_body = st2.body
    ExpandAppend().visit(st2)
    assert st2.body is orig_body
    assert len(st2.body) == 5, len(st2.body)
    got_u = ast.unparse(st2).replace('\n', ' ; ')
    want_u = 'acc = [] ; acc.append(100) ; acc.append(200) ; acc.append(100) ; acc.append(200)'
    assert got_u == want_u, got_u
    ast.fix_missing_locations(st2)
    ns2 = {}
    exec(compile(st2, '<dt>', 'exec'), ns2)
    assert ns2['acc'] == [100, 200, 100, 200], ns2
    return True


def check_return_none_deletes_list_statements():
    class DelAssign(ast.NodeTransformer):
        def visit_Assign(self, node):
            if isinstance(node.targets[0], ast.Name) and node.targets[0].id == 'a':
                return None
            return self.generic_visit(node)

    td = DelAssign().visit(ast.parse('a = 1\nb = 2\na = 3\n'))
    assert len(td.body) == 1, len(td.body)
    assert ast.unparse(td) == 'b = 2', ast.unparse(td)

    class ExpandInner(ast.NodeTransformer):
        def visit_Assign(self, node):
            if isinstance(node.targets[0], ast.Name) and node.targets[0].id == 'y':
                return [ast.parse('y = 10').body[0], ast.parse('y = 20').body[0]]
            return self.generic_visit(node)

    ti = ExpandInner().visit(ast.parse('if flag:\n    y = 1\n'))
    assert ast.unparse(ti) == 'if flag:\n    y = 10\n    y = 20', ast.unparse(ti)
    ast.fix_missing_locations(ti)
    ns = {'flag': True}
    exec(compile(ti, '<dt>', 'exec'), ns)
    assert ns['y'] == 20, ns
    return True


def check_generic_visit_pre_post_dfs_order():
    order = []

    class Trace(ast.NodeTransformer):
        def generic_visit(self, node):
            order.append('pre:' + type(node).__name__)
            r = super().generic_visit(node)
            order.append('post:' + type(node).__name__)
            return r

    Trace().visit(ast.parse('foo(1, 2 + 3)'))
    keep = {'Call', 'Name', 'BinOp', 'Constant'}
    filtered = [x for x in order if x.split(':', 1)[1] in keep]
    want = [
        'pre:Call', 'pre:Name', 'post:Name',
        'pre:Constant', 'post:Constant',
        'pre:BinOp', 'pre:Constant', 'post:Constant',
        'pre:Constant', 'post:Constant',
        'post:BinOp', 'post:Call',
    ]
    assert filtered == want, filtered
    return True


def main():
    checks = [
        ('transformer_only_overrides_generic_visit', check_transformer_only_overrides_generic_visit),
        ('transformer_mutates_root_and_dfs_order', check_transformer_mutates_root_and_dfs_order),
        ('nodevisitor_drops_tree_rewrite', check_nodevisitor_drops_tree_rewrite),
        ('skipping_generic_visit_leaves_args_unvisited', check_skipping_generic_visit_leaves_args_unvisited),
        ('manual_ast_nodes_lack_location_typeerror', check_manual_ast_nodes_lack_location_typeerror),
        ('fix_locations_fills_only_missing_spans', check_fix_locations_fills_only_missing_spans),
        ('copy_location_preserves_exact_columns', check_copy_location_preserves_exact_columns),
        ('return_list_splices_statement_lists', check_return_list_splices_statement_lists),
        ('return_none_deletes_list_statements', check_return_none_deletes_list_statements),
        ('generic_visit_pre_post_dfs_order', check_generic_visit_pre_post_dfs_order),
    ]
    assert len(checks) == 10
    assert len({k for k, _ in checks}) == 10
    for key, fn in checks:
        ok = fn()
        assert ok is True, key
    for key, _ in checks:
        print(f'{key}=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
transformer_only_overrides_generic_visit=true
transformer_mutates_root_and_dfs_order=true
nodevisitor_drops_tree_rewrite=true
skipping_generic_visit_leaves_args_unvisited=true
manual_ast_nodes_lack_location_typeerror=true
fix_locations_fills_only_missing_spans=true
copy_location_preserves_exact_columns=true
return_list_splices_statement_lists=true
return_none_deletes_list_statements=true
generic_visit_pre_post_dfs_order=true
```

![NodeTransformer 改写返回值与位置补齐实测坑 终端实测输出截图](/images/python-ast-nodetransformer-generic-visit-locations-output.png)

basic 脚本前十行断言全部成立，第一组 `transformer_only_overrides_generic_visit=true` 直接核对了继承与方法归属：NodeTransformer 确实是 NodeVisitor 的子类，自身只覆写 generic_visit，visit 与 NodeVisitor.visit 引用相等。`transformer_mutates_root_and_dfs_order=true` 说明调用 tr.visit(t1) 返回的就是原根对象 t1（原地修改而非深拷贝），而且在 x = foo(1, 2) 与 y = 3 上收集到的常量顺序是 [1, 2, 3]——visit 顺着 Module.body、Assign.value、Call.args 做深度优先遍历，先把第一个参数 1 换成 10，随后记录 2，最后才走到第二句的 3，所以 unparse 得到精确的 x = foo(10, 2) | y = 3。第三行 `nodevisitor_drops_tree_rewrite=true` 把误区钉死：同样返回新 Constant 的逻辑放到 NodeVisitor 子类里，整树 visit 返回 None、原树保持 x = foo(1, 2) 不变，但直接对叶子 Constant 调 v.visit(leaf) 却能返回值为 999 的新节点——因为 visit 只是返回 visitor 的结果，丢弃返回值的是 NodeVisitor.generic_visit。

第四行 `skipping_generic_visit_leaves_args_unvisited=true` 对比了调不调用 generic_visit 的差别。NoGen 的 visit_Call 只把 func 改成新 Name(bar)，没有调用 self.generic_visit(node)，父节点 Assign 的 generic_visit 收到了这个 Call 并把它替换进 Assign.value，但 Call 的 args 字段从未被外层遍历流程继续下钻（Call 自身是直接 return node 的），于是参数里的 1 原封不动，unparse 精确为 x = bar(1, 2) | y = 3。同时这里新塞进去的 Name(bar) 是手工构造的，没有 lineno，所以不经 fix 直接 compile 也会抛 TypeError。对照组 WithGen 先调 self.generic_visit(node) 并额外覆写 visit_Constant 把 1 改成 10，fix 后得到 x = bar(10, 2)，交给接收两个参数的函数执行结果为 12。第 5 行 `manual_ast_nodes_lack_location_typeerror=true` 进一步确认：替换加法后返回的新 BinOp 与其 right 子节点在 fix 前 hasattr 检查 lineno 均为 False，而复用的 left 原本就有 lineno，直接 compile 抛出的正是 TypeError。

第 6、7 行 `fix_locations_fills_only_missing_spans=true` 与 `copy_location_preserves_exact_columns=true` 展示了位置语义的精细差异。在 z = 1 + 2 把 BinOp 换成新 BinOp 的例子中，fix_missing_locations 返回同一个根节点；新 BinOp 的四元组位置变成 (1, 0, 1, 9)，它继承的是父节点 Assign 的位置（语句从第 1 行第 0 列开始），新建右子节点 Constant(5) 又从父 BinOp 继承同一组 (1, 0, 1, 9)；而原有左子节点 left 因为本来就有完整位置，保持 (1, 4, 1, 5) 完全不动。也就是说父位置兜底是「就近复制父节点的框」，所以断言时只需验证子节点被父范围包住，不能强求左右子节点坐标相等。另一组 copy_location 在 val = 40 + 2 上把值为 99 的新 Constant 放到原右操作数 2 的位置，拷到的四元组精确为 (1, 11, 1, 12)，并且随后再调 fix_missing_locations 也依然是 (1, 11, 1, 12)——已有位置绝不覆盖，exec 得到 val 为 139（40 加 99），这让异常栈与报错行号仍能指向原始表达式。

最后三行 `return_list_splices_statement_lists=true`、`return_none_deletes_list_statements=true` 和 `generic_visit_pre_post_dfs_order=true` 验证列表拼接、删除与先序轨迹。展开 append 后 len(st2.body) 为 5 且 body 列表对象引用未变，unparse 连起来是 acc = [] ; acc.append(100) ; acc.append(200) ; acc.append(100) ; acc.append(200)，exec 后 acc 精确等于 [100, 200, 100, 200]。删除组对目标名为 a 的赋值返回 None 后，剩余 body 长度为 1 且 unparse 恰为 b = 2；把 y = 1 在 If 的 body 列表里扩成 y = 10 与 y = 20 两条语句同样合法，flag 为真执行后 y 为 20。第 10 行用前后打点记录的 pre/post 序列（筛出 Call、Name、BinOp、Constant）与十二项期望列表逐项相等：先 pre:Call 再进入 func 的 pre:Name 与 post:Name，随后第一个参数 pre:Constant/post:Constant，再进入加法 BinOp 及其左右常量，最后 post:BinOp 与 post:Call——清楚印证了 generic_visit 是标准的深度优先先序进入、后序离开遍历。

## 常见报错与排查对照

下面这张常见报错与排查对照表汇总了本机在 Python 3.13.10 上实测复现的七类失败现象，表头依次对应现象或报错信息、常见触发原因与可直接执行的处理方法。覆盖范围包括 compile 阶段的类型与必填字段校验异常、NodeVisitor 与 NodeTransformer 混用导致的静默不改写、漏调 generic_visit 的子树遗漏、递归写法引发的死循环以及原地改写遇到中途异常后的现场污染，方便你在构建流水线或自定义代码生成器里快速对号入座。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| compile 抛 TypeError（缺位置） | 用构造器手工新建 Constant 或 BinOp 等节点后未补齐 lineno 就直接编译 | 新建节点先 copy_location 对齐旧节点，收尾统一 fix_missing_locations 后编译 |
| ValueError（required field 为空） | 手动把 Assign.value 等必填字段直接赋值为 None，字段值类型不合法 | 想删整条语句应在列表字段返回 None；表达式位置请返回合法 AST 节点替代 |
| TypeError（字段拿到 list） | 对 Assign.value、If.test 等单表达式字段返回列表被 setattr 写入 | 只在 Module.body 或 If.body 等列表字段返回列表，表达式字段返回单节点 |
| 调用 visit 后源码完全没变化 | 用 NodeVisitor 子类做替换，其 generic_visit 不把子 visit 结果写回字段 | 改用 ast.NodeTransformer 子类，或在 visit_X 内显式给节点字段重新赋值 |
| 外层节点已替换但内部子参数未改写 | 覆写 visit_Call 或 visit_BinOp 时漏写 self.generic_visit(node) 调用 | 内部节点方法开头先调 self.generic_visit(node) 递归处理完子字段再返回 |
| visit_X 自调用导致无限递归 | 写成 return self.visit(self.generic_visit(node)) 对同节点反复重新分派 | 改为先执行 self.generic_visit(node) 再直接 return node 或返回新节点 |
| 变换中途抛异常后原树被部分改写污染 | NodeTransformer 原地改写字段且没有事务回滚机制，异常前修改已生效 | 需要在失败时保留原树时先用 copy.deepcopy 深拷贝，再对副本执行变换 |

## 深入单字段 delattr 与树变换非事务语义

基础脚本验证了标准路径，进阶脚本则专挑 Python 3.13.10 源码里最容易被忽略的实现细节做压力验证：当 visit_Constant 在表达式位置返回 None 时，generic_visit 究竟把字段设成 None 还是直接 delattr；列表返回值进入非列表字段后是在遍历时立刻拦截，还是拖到 compile 阶段才报错；以及 fix_missing_locations 调用顺序颠倒、共享子树重复引用、异常中途退出后的部分写入分别会造成什么后果。

此外进阶部分还覆盖了工程改写里常见的真实变换：在函数体内批量剥离 assert 语句、区分 _fields 与位置 _attributes 的边界、把共享节点换成 deepcopy 独立子树、验证 Module 与 ast.Expression 在不同 compile 模式下的兼容性，以及把多趟独立变换串成流水线并只在最后做一次位置兜底是否可靠。全部用例都在内存中构造并实跑断言，结果跨轮次逐字节一致。

```python
import ast
import copy


def check_single_field_none_delattr_vs_explicit_none():
    class DropConst(ast.NodeTransformer):
        def visit_Constant(self, node):
            return None

    t_del = DropConst().visit(ast.parse('x = 1\n'))
    assign_del = t_del.body[0]
    assert isinstance(assign_del, ast.Assign)
    assert hasattr(assign_del, 'value') is False
    assert 'value' not in ast.dump(assign_del)
    err_del = ''
    try:
        compile(ast.fix_missing_locations(t_del), '<dt>', 'exec')
    except Exception as exc:
        err_del = type(exc).__name__
    assert err_del == 'TypeError', err_del

    t_none = ast.parse('x = 1\n')
    t_none.body[0].value = None
    err_none = ''
    try:
        compile(ast.fix_missing_locations(t_none), '<dt>', 'exec')
    except Exception as exc:
        err_none = type(exc).__name__
    assert err_none == 'ValueError', err_none
    return True


def check_list_return_in_expr_field_typeerror_at_compile():
    class RetList(ast.NodeTransformer):
        def visit_Constant(self, node):
            return [ast.Constant(value=1), ast.Constant(value=2)]

    t1 = RetList().visit(ast.parse('x = 1\n'))
    assert type(t1.body[0].value).__name__ == 'list'
    assert len(t1.body[0].value) == 2
    err1 = ''
    try:
        compile(ast.fix_missing_locations(t1), '<dt>', 'exec')
    except Exception as exc:
        err1 = type(exc).__name__
    assert err1 == 'TypeError', err1

    t2 = RetList().visit(ast.parse('if 1:\n    y = 2\n'))
    assert type(t2.body[0].test).__name__ == 'list'
    err2 = ''
    try:
        compile(ast.fix_missing_locations(t2), '<dt>', 'exec')
    except Exception as exc:
        err2 = type(exc).__name__
    assert err2 == 'TypeError', err2
    return True


def check_fix_then_create_new_still_missing_location():
    t = ast.parse('a = 1\n')
    ast.fix_missing_locations(t)
    fresh = ast.Constant(value=77)
    t.body[0].value = fresh
    assert hasattr(fresh, 'lineno') is False
    err = ''
    try:
        compile(t, '<dt>', 'exec')
    except Exception as exc:
        err = type(exc).__name__
    assert err == 'TypeError', err
    ast.fix_missing_locations(t)
    ns = {}
    exec(compile(t, '<dt>', 'exec'), ns)
    assert ns['a'] == 77
    return True


def check_strip_assert_in_function_body():
    src = 'def f(v):\n    assert v > 0\n    return v\n'

    class StripAssert(ast.NodeTransformer):
        def visit_Assert(self, node):
            return None

    t_orig = ast.parse(src)
    ns_orig = {}
    exec(compile(t_orig, '<dt>', 'exec'), ns_orig)
    assert ns_orig['f'](5) == 5
    raised = False
    try:
        ns_orig['f'](-3)
    except AssertionError:
        raised = True
    assert raised is True

    t_mod = StripAssert().visit(ast.parse(src))
    fn_def = t_mod.body[0]
    assert isinstance(fn_def, ast.FunctionDef)
    assert len(fn_def.body) == 1
    ast.fix_missing_locations(t_mod)
    ns_mod = {}
    exec(compile(t_mod, '<dt>', 'exec'), ns_mod)
    assert ns_mod['f'](-3) == -3
    return True


def check_non_ast_fields_and_attributes_distinction():
    assert ast.Assign._fields == ('targets', 'value', 'type_comment')
    assert ast.Assign._attributes == ('lineno', 'col_offset', 'end_lineno', 'end_col_offset')
    assert ast.Module._fields == ('body', 'type_ignores')

    class CollectNames(ast.NodeVisitor):
        def __init__(self):
            self.names = []
            self.ctxs = []

        def visit_Name(self, node):
            self.names.append(node.id)
            self.ctxs.append(type(node.ctx).__name__)
            self.generic_visit(node)

    tree = ast.parse('a = b + 3\n')
    cn = CollectNames()
    ret = cn.visit(tree)
    assert ret is None
    assert cn.names == ['a', 'b'], cn.names
    assert cn.ctxs == ['Store', 'Load'], cn.ctxs
    assert ast.unparse(tree) == 'a = b + 3'
    return True


def check_shared_node_visited_per_reference_and_deepcopy():
    m2 = ast.parse('x = 1\ny = 0\n')
    shared = m2.body[0].value
    m2.body[1].value = shared
    assert m2.body[0].value is m2.body[1].value

    class CountC(ast.NodeVisitor):
        def __init__(self):
            self.count = 0

        def visit_Constant(self, node):
            self.count += 1

    cc = CountC()
    cc.visit(m2)
    assert cc.count == 2, cc.count

    dc = copy.deepcopy(ast.Constant(value=5))
    assert dc.value == 5 and hasattr(dc, 'lineno') is False
    parsed_c = ast.parse('9\n', mode='eval').body
    dcp = copy.deepcopy(parsed_c)
    assert hasattr(dcp, 'lineno') is True and dcp.lineno == parsed_c.lineno
    return True


def check_compile_modes_module_vs_expression():
    mod = ast.parse('z = 3 * 7\n')
    ast.fix_missing_locations(mod)
    err = ''
    try:
        compile(mod, '<dt>', 'eval')
    except Exception as exc:
        err = type(exc).__name__
    assert err == 'TypeError', err

    expr = ast.Expression(body=ast.BinOp(
        left=ast.Constant(value=3),
        op=ast.Mult(),
        right=ast.Constant(value=7),
    ))
    ast.fix_missing_locations(expr)
    code = compile(expr, '<dt>', 'eval')
    assert eval(code) == 21
    return True


def check_composed_transforms_share_one_final_fix():
    class FirstPass(ast.NodeTransformer):
        def visit_Constant(self, node):
            if isinstance(node.value, int) and node.value == 2:
                return ast.Constant(value=20)
            return node

    class SecondPass(ast.NodeTransformer):
        def visit_BinOp(self, node):
            self.generic_visit(node)
            return ast.BinOp(left=node.left, op=node.op, right=node.right)

    t = ast.parse('total = 2 + 2\n')
    t = FirstPass().visit(t)
    t = SecondPass().visit(t)
    new_b = t.body[0].value
    assert isinstance(new_b, ast.BinOp)
    assert hasattr(new_b, 'lineno') is False
    ret = ast.fix_missing_locations(t)
    assert ret is t
    ns = {}
    exec(compile(t, '<dt>', 'exec'), ns)
    assert ns['total'] == 40, ns
    return True


def check_transformer_error_leaves_partial_in_place_edits():
    class BoomOnTwo(ast.NodeTransformer):
        def visit_Constant(self, node):
            if isinstance(node.value, int) and node.value == 2:
                raise RuntimeError('stop at two')
            if isinstance(node.value, int) and node.value == 1:
                return ast.Constant(value=10)
            return node

    tree = ast.parse('a = 1\nb = 2\nc = 3\n')
    caught = False
    try:
        BoomOnTwo().visit(tree)
    except RuntimeError as exc:
        caught = ('stop at two' in str(exc))
    assert caught is True
    got = ast.unparse(tree).replace('\n', ' | ')
    assert got == 'a = 10 | b = 2 | c = 3', got
    return True


def check_deepcopy_subtrees_isolate_independent_branches():
    t_alias = ast.parse('pair = a + b\n')
    left_name = t_alias.body[0].value.left
    t_alias.body[0].value.right = left_name
    assert t_alias.body[0].value.left is t_alias.body[0].value.right
    t_alias.body[0].value.right.id = 'changed'
    got_alias = ast.unparse(t_alias)
    assert got_alias == 'pair = changed + changed', got_alias

    t_copy = ast.parse('pair = a + b\n')
    left_c = t_copy.body[0].value.left
    right_copy = copy.deepcopy(left_c)
    t_copy.body[0].value.right = right_copy
    assert t_copy.body[0].value.left is not t_copy.body[0].value.right
    assert right_copy.col_offset == left_c.col_offset and right_copy.lineno == left_c.lineno
    right_copy.id = 'right_side'
    got_copy = ast.unparse(t_copy)
    assert got_copy == 'pair = a + right_side', got_copy
    return True


def main():
    checks = [
        ('single_field_none_delattr_vs_explicit_none', check_single_field_none_delattr_vs_explicit_none),
        ('list_return_in_expr_field_typeerror_at_compile', check_list_return_in_expr_field_typeerror_at_compile),
        ('fix_then_create_new_still_missing_location', check_fix_then_create_new_still_missing_location),
        ('strip_assert_in_function_body', check_strip_assert_in_function_body),
        ('non_ast_fields_and_attributes_distinction', check_non_ast_fields_and_attributes_distinction),
        ('shared_node_visited_per_reference_and_deepcopy', check_shared_node_visited_per_reference_and_deepcopy),
        ('compile_modes_module_vs_expression', check_compile_modes_module_vs_expression),
        ('composed_transforms_share_one_final_fix', check_composed_transforms_share_one_final_fix),
        ('transformer_error_leaves_partial_in_place_edits', check_transformer_error_leaves_partial_in_place_edits),
        ('deepcopy_subtrees_isolate_independent_branches', check_deepcopy_subtrees_isolate_independent_branches),
    ]
    assert len(checks) == 10
    assert len({k for k, _ in checks}) == 10
    for key, fn in checks:
        ok = fn()
        assert ok is True, key
    for key, _ in checks:
        print(f'{key}=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
single_field_none_delattr_vs_explicit_none=true
list_return_in_expr_field_typeerror_at_compile=true
fix_then_create_new_still_missing_location=true
strip_assert_in_function_body=true
non_ast_fields_and_attributes_distinction=true
shared_node_visited_per_reference_and_deepcopy=true
compile_modes_module_vs_expression=true
composed_transforms_share_one_final_fix=true
transformer_error_leaves_partial_in_place_edits=true
deepcopy_subtrees_isolate_independent_branches=true
```

第一行 `single_field_none_delattr_vs_explicit_none=true` 揭示了一对极易混淆的编译异常。让 visit_Constant 对 x = 1 的常量 1 返回 None 时，NodeTransformer.generic_visit 源码在单节点字段分支执行的是 delattr(node, field)，实测改写后的 Assign 节点 hasattr(node, value) 为 False，ast.dump 只剩 targets 列表而看不到 value 字段；这棵树即便经过 fix_missing_locations 再 compile 依然抛 TypeError（因为必填属性根本不存在）。相反，如果手动写 tree.body[0].value = None 把属性保留下来只把值设为 None，fix 后 compile 抛的却是 ValueError（必填字段非空约束被违反）。第二行 `list_return_in_expr_field_typeerror_at_compile=true` 则说明「列表拼接」有严格的字段类型前提：让 visit_Constant 返回两个常量组成的列表时，对 x = 1 和 if 1 测试条件这类非列表字段，generic_visit 走的是 setattr 分支，会把 Assign.value 或 If.test 原样变成一个 Python list 对象；遍历本身不报错，fix_missing_locations 也不会把 list 拆开，直到 compile 才抛 TypeError。

第三、四行 `fix_then_create_new_still_missing_location=true` 和 `strip_assert_in_function_body=true` 分别针对顺序与删除实战。先在原始树上调用 fix_missing_locations 再往里塞一个新的 Constant(77)，这个新节点依然没有 lineno，直接 compile 照样抛 TypeError；只有之后再调一次 fix_missing_locations 才能编译执行得到 77——所以位置修复必须安排在整条变换链的最末端。第四行把一个函数体 def f(v) 中的 assert v > 0 通过 visit_Assert 返回 None 删除：原树编译出的函数传入负数会抛 AssertionError，改写后的函数体只剩一条 return 语句（len 为 1），编译执行后 f(-3) 直接返回 -3，证明列表字段返回 None 删除语句在函数体里同样干净利落。第 5 行 `non_ast_fields_and_attributes_distinction=true` 补充了字段元数据边界：Assign._fields 精确为 (targets, value, type_comment)，而 lineno、col_offset、end_lineno、end_col_offset 在 _attributes 元组里而不在 _fields 里，Module._fields 则是 body 与 type_ignores。因此 generic_visit 不会把位置字段当子树遍历，但 Name 这类语法节点连 Store 上下文也会出现在遍历里——对 a = b + 3 收集 Name 得到的名字序列是 [a, b]（赋值左边的 a 也是 Name 节点），上下文类型依次是 Store 和 Load。

第 6、7、8 行 `shared_node_visited_per_reference_and_deepcopy=true`、`compile_modes_module_vs_expression=true` 与 `composed_transforms_share_one_final_fix=true` 回答了三个工程组合问题。第一个把同一个 Constant 对象同时挂到 x 与 y 的 value 字段上，两处的 value is 关系为 True，但访问器按引用路径遍历，CountC 统计出的访问次数是 2 而不是 1；copy.deepcopy 一个无位置的构造器 Constant 后仍无 lineno，而 deepcopy 已解析节点则会连同 lineno 一起复制。第七行验证 compile 的模式匹配：Module 根节点即便补齐位置，以 eval 模式 compile 仍抛 TypeError；手工构造 ast.Expression 包住 3 乘 7 的 BinOp、fix 后用 eval 模式编译并执行则精确得到 21。第八行把第一趟常量替换（2 改成 20）和第二趟重建 BinOp 串行执行，中间不做位置修复，最后一次性 fix_missing_locations 后编译执行，total 等于 40——说明多趟 NodeTransformer 流水线可以共享一次末尾 fix，而不必每趟都打断做一次位置扫描。

最后两行 `transformer_error_leaves_partial_in_place_edits=true` 与 `deepcopy_subtrees_isolate_independent_branches=true` 强调了「原地、非事务、引用共享」这三个底层性质。第 9 行的变换器把语句 a = 1 里的 1 换成 10 后，遇到常量 2 主动抛出 RuntimeError；异常从 visit 原样传播出来（NodeVisitor 与 NodeTransformer 都不吞业务异常），捕获后检查原树发现 unparse 已经是 a = 10 | b = 2 | c = 3——排在前面的修改已经写入原树且不会回滚，如果这段树还要重试或复用，务必事先深拷贝。第 10 行展示了共享子树别名风险：把 pair = a + b 的 right 直接指向 left 同一个 Name 对象后，把 right.id 改成 changed，unparse 会变成 pair = changed + changed（改一个动两个）；而改用 copy.deepcopy(left) 赋给 right 时，左右两边不再是同一对象（is 为 False），且 deepcopy 已把原 left 的 col_offset 与 lineno 一并复制过来，随后单独改 right.id 得到精确的 pair = a + right_side。这正是「复用旧子树请深拷贝、新建子树配 copy_location、收尾统一 fix」三条纪律的理论根基。

## 注意事项与适用边界

- 别写 return self.visit(self.generic_visit(node))：它会对同一节点反复重入 visit_X 死循环，应先调 generic_visit 再 return node。
- 位置修复必须在全部树变换结束后、compile 之前执行；ast.unparse 不需要 lineno 也能输出看似正常的源码，因此「能反解析」绝不能当作「能编译执行」的判据。
- 在列表字段里返回 None 是删除该语句，在表达式字段返回 None 却会把字段属性 delattr 删掉；若希望表达式位置空着又不报错，应返回合法占位表达式节点而非 None。
- NodeTransformer 直接原地修改传入树且不自动深拷贝子节点；多处复用同一子树对象会产生别名联动，多趟变换或需要失败回滚时请先用 copy.deepcopy 隔离副本。

