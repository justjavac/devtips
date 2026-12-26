---
title: Path.walk 实测：路径对象遍历、原地 dirnames 剪枝、bottom-up 顺序与静默吞掉根目录错误的坑
slug: python-pathlib-path-walk-pruning
summary: 实测 Path.walk 产出结构、原地剪枝语义、bottom-up 顺序与 on_error 行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-16'
publishedAt: '2026-10-16'
tags:
- python
- pathlib
- 文件遍历
- 目录遍历
- pathlib-walk
---

从 Python 3.12 起 `pathlib.Path` 原生提供了实例方法 `Path.walk()`（我们验证环境为 Python 3.13.10），它用三元组 `(dirpath, dirnames, filenames)` 产出目录树内容，但与老牌 `os.walk` 最大的使用体验区别是：`dirpath` 直接就是 `Path` 对象而不是字符串，可以紧接着写 `p / filename`、`p.relative_to(root)` 或 `.read_text()`。

我们在临时目录构造了多层真实目录与文件，把 `Path.walk` 的遍历结构、剪枝方式、遍历方向与错误回调逐项实机跑了一遍，得到几条必须写进代码习惯的实测结论：第一，剪枝**必须原地修改 `dirnames` 列表本身**（用切片赋值 `dirs[:] = [...]` 或 `dirs.remove(...)`），写成局部变量重新赋值 `dirs = []` 完全不会剪掉子目录；而且 `top_down` 默认 True 时剪枝有效，传 `top_down=False` 改成自底向上遍历时，修改 `dirnames` **没有任何剪枝效果**（实测清空 `dirs[:]` 后照样走遍全部 4 个目录）。

第二，最反直觉也最容易让脚本「悄悄啥也没干」的一点：`Path.walk()` 返回的是**惰性生成器**，调用 `.walk()` 那一刻并不读目录；而对一个不存在的根目录直接遍历（默认 `on_error` 为 `None`）**既不抛 `FileNotFoundError` 也不报错，而是静默产出 0 条记录直接结束**（`list()` 结果是 `[]`，手动 `next` 得到 `StopIteration`）！即使把根目录传成一个普通文件路径，默认也是静默返回 `[]`。只有显式传了 `on_error` 回调函数，根目录不存在时才会收到 1 个 `FileNotFoundError` 实例（根路径是普通文件时收到 `NotADirectoryError`）——如果你的脚本路径配置错了却毫无报错地结束，根因就在这里。

本文全部结论都来自真实临时目录夹具的运行输出，覆盖普通/剪枝遍历、自底向上、空目录、隐藏点开头的目录名与带方括号空格目录名、多生成器独立迭代以及错误回调重抛。

## 操作与核心参数

核心示例对比普通遍历、原地切片剪枝、局部重赋值（无效剪枝）与 `on_error` 对不存在根目录的处理差异：

```python
import tempfile
from pathlib import Path

with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    (root / 'keep' / 'deep').mkdir(parents=True)
    (root / 'skip').mkdir()
    (root / 'keep' / 'a.txt').write_text('A', encoding='utf-8')
    (root / 'keep' / 'deep' / 'b.txt').write_text('B', encoding='utf-8')
    (root / 'skip' / 'c.txt').write_text('C', encoding='utf-8')

    all_files = []
    for p, dirs, files in root.walk():
        print('dir:', p.relative_to(root), 'subdirs:', dirs, 'files:', files)
        for fn in files:
            all_files.append((p / fn).relative_to(root).as_posix())
    print('all files:', sorted(all_files))

    pruned = []
    for p, dirs, files in root.walk():
        dirs[:] = [d for d in dirs if d != 'skip']
        for fn in files:
            pruned.append((p / fn).relative_to(root).as_posix())
    print('pruned files (no skip/c.txt):', sorted(pruned))

    bottom_last = None
    for p, dirs, files in root.walk(top_down=False):
        bottom_last = p
    print('bottom-up last yielded is root:', bottom_last == root)

    miss = root / 'not_existing_dir'
    print('missing root default list:', list(miss.walk()))
    errs = []
    print('missing root with on_error list:', list(miss.walk(on_error=errs.append)), 'err type:', type(errs[0]).__name__)
```

| Python 3.13.10 实测精确结果 | 标准写法 | Python 3.13.10 实测精确结果 |
|---|---|---|
| 返回对象与惰性求值 | `g = root.walk()` 后迭代消费 | 调用 `.walk()` 返回对象的类型名精确为 `'generator'`（Python 生成器），调用当下不执行目录扫描；对不存在的根目录调用 `.walk()` 本身也不抛错；可多次独立调用 `.walk()` 得到互不干扰的独立生成器（两个生成器交错 `next` 取出相同顺序序列） |
| 每次产出的三元组结构 | `for p, dirs, files in root.walk(): ...` | 每项是 3 元组：`p` 满足 `isinstance(p, Path)` 为 True 的真实路径对象，`dirs` 与 `files` 的 `type` 精确为 `list`；`dirs` 和 `files` 元素都是**当前目录直属下一层的纯名字字符串**（不含父路径前缀），例如根目录的 `dirs` 含 `'a_dir'` 而 `files` 只含直属文件 `'root_top.cfg'`，不包含孙子目录里的 `'x.txt'` |
| 目录与文件默认遍历范围 | 默认 `top_down=True` | 测试树（根下 `a_dir`、`b_dir`，`a_dir/deep`，文件 `a_dir/x.txt`、`a_dir/deep/y.txt`、`b_dir/z.log`）共访问 **4 个目录**（含根目录自身，相对根 `relative_to(root)` 为 `Path('.')`）和 **3 个文件**；根目录自身也是第一个产出的项（`next` 第一次得到的 `p` 等于 `root`） |
| 用 `dirnames` 原地剪枝（仅自顶向下有效） | 在循环体内执行 `dirs[:] = [d for d in dirs if 条件]` 或 `if name in dirs: dirs.remove(name)` | 用切片赋值 `dirs[:] = [d for d in dirs if d != 'deep']` 后，遍历只访问根、`a_dir`、`b_dir` 共 **3 个目录**，`a_dir/deep` 和其内 `y.txt` 完全不被访问；用原地方法 `dirs.remove('drop_d')` 同样把 `drop_d` 整棵子树（含孙目录与文件）全部剪掉。注意：**必须原地改原列表对象**，写成 `dirs = []` 只是给循环局部变量重新绑定了一个新空列表，`os.scandir` 驱动内部持有的原列表根本没变，实测子目录照样被访问！ |
| 自底向上 `top_down=False` | `root.walk(top_down=False)` | 后序遍历：子孙目录先于父目录产出，根目录自身**最后一个**产出（`b_list[-1] == '.'`），满足 `'a_dir/deep'` 下标小于 `'a_dir'` 下标、且两者都小于根下标；此时对 `dirnames` 做任何原地修改（如 `dirs[:] = []`）对剪枝**毫无作用**，实测清空后仍访问完整 4 个目录（因为子目录在产出父目录前就已经遍历过了） |
| 空目录的产出 | 对一个没有子目录也没有文件的目录调用 `.walk()` | `list()` 结果长度精确为 **1**，只产出 1 个三元组：首项等于该目录 `Path` 本身，后两项分别都是空列表 `[]` |
| 不存在的根目录（默认无 `on_error`） | 默认 `on_error=None` | 这是 `Path.walk`（沿袭 `os.walk`）最容易坑人的设计：对不存在的根目录，`list(root.walk())` 结果是 `[]`，直接 `next()` 抛出的是 **`StopIteration`** 而不是 `FileNotFoundError`——`scandir` 抛出的 `FileNotFoundError` 被生成器内部默认忽略掉了！同理，把一个**普通文件路径**当根目录传入时，`scandir` 的 `NotADirectoryError` 也被默认吞掉，产出 `[]` |
| 显式 `on_error` 回调与异常重抛 | 传 `on_error=收集函数` 或让回调里重新 `raise` | 根目录不存在且传了 `on_error`：遍历结果仍为 `[]` 不抛错，回调被调用**恰好 1 次**且参数 `type(e).__name__` 精确为 `FileNotFoundError`；把普通文件当根目录传 `on_error`：回调收到 **1 个 `NotADirectoryError`**（也是 `OSError` 子类）。如果 `on_error` 回调内部执行 `raise e` 把异常抛出去，异常会**直接穿透生成器传播给调用方**（实测外部捕获到 `FileNotFoundError`）——生产脚本要「路径不存在必须报错退出」时就用 `def _raise(e): raise e` 作为 `on_error`！ |
| 特殊目录名与普通文本读取 | 直接按字符串名字比较，不经过 shell 通配符展开 | 以点开头的隐藏风格目录 `.hidden`（在 Windows/posix `os.scandir` 视角下就是普通目录名）会被正常列入 `dirnames`；带空格与方括号的目录名（如 `'dir [1] x'`）和带空格文件名（如 `'space file.txt'`）都原样返回字符串，不经 glob 匹配规则解释，原样用 `p / fn` 拼接即可 `.is_file()` 和 `.read_text(encoding='utf-8')` 读取 |

## 实测场景：写一个只扫描指定业务子目录、跳过缓存与大目录并汇总文件内容的批量处理脚本

假设你要写一个批处理工具扫描项目工作区，把用户指定的源码或数据子目录里的特定后缀文件找出来批量处理。目录树里通常有 `.git`、`node_modules`、`.venv`、`__pycache__` 或构建产物目录——这些目录可能有几万个文件，你**绝对不希望递归进去**；同时用户传错根目录路径时你希望立刻报错提醒，而不是工具显示「成功处理 0 个文件」。

**1. 用 `Path.walk` + 原地黑名单剪枝是跳过 `node_modules` 的最简写法。** 用 `os.walk` 时你需要先用 `os.path.join(dirpath, d)` 拼出完整路径再判断；用 `Path.walk` 时 `dirnames` 里已经是纯名字字符串，而当前目录 `p` 是 `Path` 对象，两层信息随手可用：

- 如果排除规则只看目录名（例如跳过固定名字集合 `{'.git', 'node_modules', '.venv', '__pycache__'}`），直接在循环开头写原地过滤：`dirs[:] = [d for d in dirs if d not in SKIP_DIR_NAMES]`。因为 `dirs` 列表被原地改小了，底层遍历驱动接下来只会对留下的目录继续递归，被删名字对应的目录**根本不会被 `scandir` 打开**——这是真正的 I/O 级跳过，不是「先全部遍历再过滤文件」那种事后丢弃（事后过滤文件对 `node_modules` 依然会把几万个文件全读一遍目录项，省不了遍历成本！）。
- 如果排除规则要看**相对路径**（例如只排除根下的 `build/output` 而保留其他地方的 `output`），利用 `p / d` 拼出子目录 `Path` 再算 `(p / d).relative_to(root).as_posix()` 或直接用 `.relative_to(...)` 比较后做 `dirs[:]` 过滤即可，因为在自顶向下模式下父目录永远先于子目录访问，你可以在还没进入子目录前精准掐断分支。

**2. 绝不写这三句「看起来能剪枝」的代码。** 实测踩坑榜第一就是写 `dirs = [d for d in dirs if d != 'skip']`（没有 `:` 切片）：这行语法完全合法、IDE 也不报错，但变量名 `dirs` 只是循环体局部变量，重新绑定后指向了新列表，而生成器内部继续按**原来那个列表**里的子目录往下走——结果完全没剪掉。必须写 `dirs[:] = ...` 或 `dirs.remove(...)` / `dirs.clear()` 这种原地修改原列表的操作。第二句是「在 `top_down=False` 时试图剪枝」：自底向上是先把所有子目录爬完才轮到父目录，等父目录产出来时子目录早就访问完了，所以改 `dirnames` 无济于事。如果你需要「跳过某些子树」的效果，请保持默认 `top_down=True`；只有当你必须先收集子目录结果再汇总父目录（例如计算每个目录的总大小再自底向上合并）时才用 `top_down=False`。

**3. 给所有自动化遍历加上「失败即抛」的 `on_error`，杜绝静默零结果。** 由于默认 `on_error=None` 会把 `FileNotFoundError`（根路径写错、路径被中途删掉）和 `NotADirectoryError`（用户把文件路径传成了目录参数）静默吞成空列表，生产脚本很容易「跑成功了但什么都没做」，CI 或批处理任务拿到退出码 0 误以为执行完毕。最稳的习惯是：**在脚本入口先校验根目录**（`if not root.is_dir(): raise SystemExit(f'目录不存在或不是目录: {root}')`），**并且给 `.walk(on_error=...)` 传一个日志或重抛回调**。如果遍历过程中权限或文件被占用导致子目录打不开，你可以让 `on_error` 收集异常并最后汇总报告哪些子目录被跳过了（`errors.append(e)` 后返回，生成器跳过该子目录继续走其他分支——`on_error` 被调用后本次出错分支自然返回，不会再深入该目录）；如果是严格任务就直接在回调里 `raise` 让它立刻中止。注意回调里抛出的异常实测会原样传出 `Path.walk` 不会被吞掉，可放心重抛。

**4. 处理特殊文件名与文件自身变动的小建议。** `dirnames` 和 `filenames` 给出的是纯名字字符串，不要用 `if 'a/b' in dirs` 或按路径分隔符去拆它们（元素里没有分隔符，全是 `str` 类型）；拼完整路径统一写 `child = p / name`（`/` 运算符返回新 `Path`），需要跨平台记录或做集合去重时可用 `.as_posix()` 或 `resolve()`（若无需解析符号链接保留原路径更好）。另外遍历时如果文件被其他进程删改，生成器是在进入每个目录时调用一次 `scandir` 获取该层目录项列表——本层列表已经取出后，某个文件稍后被删除不影响它出现在 `filenames` 里，所以读文件前若要严格处理并发删除，读文件的 `open`/`read_text` 处仍需 `try/except OSError` 兜底。本文未在 Windows 上创建符号链接（创建目录符号链接在 Windows 通常需要开发者模式或管理员权限），`follow_symlinks` 参数行为请以目标部署环境实测为准。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import tempfile
from pathlib import Path


def rel_of(p, root):
    s = p.relative_to(root).as_posix()
    return '.' if s == '.' or str(p) == str(root) else s


def make_tree(root):
    (root / 'a_dir' / 'deep').mkdir(parents=True)
    (root / 'b_dir').mkdir()
    (root / 'a_dir' / 'x.txt').write_text('x', encoding='ascii')
    (root / 'a_dir' / 'deep' / 'y.txt').write_text('y', encoding='ascii')
    (root / 'b_dir' / 'z.log').write_text('z', encoding='ascii')


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        make_tree(root)

        types_ok = True
        all_dirs, all_files = [], []
        for p, dirs, files in root.walk():
            if not (isinstance(p, Path) and type(dirs) is list and type(files) is list):
                types_ok = False
            all_dirs.append(rel_of(p, root))
            for fn in files:
                all_files.append(rel_of(p, root) + '/' + fn)
        checks['walk_yields_path_and_two_lists_three_tuple_shape_bool'] = types_ok
        checks['default_walk_visits_4_dirs_and_3_expected_files_bool'] = (
            sorted(all_dirs) == ['.', 'a_dir', 'a_dir/deep', 'b_dir']
            and sorted(all_files) == ['a_dir/deep/y.txt', 'a_dir/x.txt', 'b_dir/z.log']
        )

        file_paths = []
        for p, dirs, files in root.walk():
            for fn in files:
                file_paths.append(p / fn)
        checks['yielded_dirpath_is_real_path_supporting_join_and_is_file_bool'] = (
            len(file_paths) == 3 and all((q / '').is_file() for q in file_paths)
        )

        pd, pf = [], []
        for p, dirs, files in root.walk():
            pd.append(rel_of(p, root))
            dirs[:] = [d for d in dirs if d != 'deep']
            for fn in files:
                pf.append(rel_of(p, root) + '/' + fn)
        checks['inplace_slice_pruning_dirnames_skips_deep_subtree_bool'] = (
            sorted(pd) == ['.', 'a_dir', 'b_dir'] and not any(x.endswith('y.txt') for x in pf)
        )

        rd = []
        for p, dirs, files in root.walk():
            rd.append(rel_of(p, root))
            dirs = []
        checks['local_rebinding_dirnames_variable_does_not_prune_bool'] = 'a_dir/deep' in rd

        b_list = []
        for p, dirs, files in root.walk(top_down=False):
            b_list.append(rel_of(p, root))
        checks['bottom_up_walk_yields_descendants_before_ancestors_and_root_last_bool'] = (
            b_list[-1] == '.'
            and b_list.index('a_dir/deep') < b_list.index('a_dir') < b_list.index('.')
            and b_list.index('b_dir') < b_list.index('.')
        )

        bp_list = []
        for p, dirs, files in root.walk(top_down=False):
            dirs[:] = []
            bp_list.append(rel_of(p, root))
        checks['bottom_up_dirnames_clear_has_no_pruning_effect_bool'] = (
            sorted(bp_list) == sorted(all_dirs) and len(bp_list) == 4
        )

        miss = root / 'no_such_dir_xyz'
        gen_obj = miss.walk()
        lazy_ok = type(gen_obj).__name__ == 'generator'
        next_err = ''
        try:
            next(gen_obj)
        except Exception as exc:
            next_err = type(exc).__name__
        checks['walk_call_returns_lazy_generator_and_missing_root_next_stops_iteration_bool'] = (
            lazy_ok and next_err == 'StopIteration'
        )
        checks['nonexistent_root_default_on_error_none_yields_empty_without_raising_bool'] = (
            list(miss.walk()) == []
        )

        errs = []
        items = list(miss.walk(on_error=errs.append))
        checks['nonexistent_root_with_on_error_receives_one_filenotfounderror_and_no_items_bool'] = (
            items == [] and len(errs) == 1 and type(errs[0]).__name__ == 'FileNotFoundError'
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
walk_yields_path_and_two_lists_three_tuple_shape_bool=true
default_walk_visits_4_dirs_and_3_expected_files_bool=true
yielded_dirpath_is_real_path_supporting_join_and_is_file_bool=true
inplace_slice_pruning_dirnames_skips_deep_subtree_bool=true
local_rebinding_dirnames_variable_does_not_prune_bool=true
bottom_up_walk_yields_descendants_before_ancestors_and_root_last_bool=true
bottom_up_dirnames_clear_has_no_pruning_effect_bool=true
walk_call_returns_lazy_generator_and_missing_root_next_stops_iteration_bool=true
nonexistent_root_default_on_error_none_yields_empty_without_raising_bool=true
nonexistent_root_with_on_error_receives_one_filenotfounderror_and_no_items_bool=true
```

![Path.walk 实测：路径对象遍历、原地 dirnames 剪枝、bottom-up 顺序与静默吞掉根目录错误的坑 终端实测输出截图](/images/python-pathlib-path-walk-pruning-output.png)

基础脚本共 10 个检查键，全部在临时目录真实文件树上跑通并自动清理临时目录，输出全部为 `true`。

前三条锁定三元组类型与基本覆盖：`walk_yields_path_and_two_lists_three_tuple_shape_bool=true` 确认 `p` 为 `Path`、`dirs` 和 `files` 都是 `list`；`default_walk_visits_4_dirs_and_3_expected_files_bool=true` 核对相对目录集合 `['.', 'a_dir', 'a_dir/deep', 'b_dir']` 和 3 个精确相对文件路径；`yielded_dirpath_is_real_path_supporting_join_and_is_file_bool=true` 验证 `p / fn` 得到的每个路径 `.is_file()` 均为 True。

第四、五条对比「真剪枝」与「假剪枝」：`inplace_slice_pruning_dirnames_skips_deep_subtree_bool=true` 用 `dirs[:] = [...]` 原地过滤后只访问 3 个目录且 `y.txt` 不再出现；`local_rebinding_dirnames_variable_does_not_prune_bool=true` 证明写 `dirs = []` 时 `'a_dir/deep'` 依然在访问列表里。

第六、七条验证 `top_down` 设为 `False` 后序规则：`bottom_up_walk_yields_descendants_before_ancestors_and_root_last_bool=true` 确认 `'a_dir/deep'` 在 `'a_dir'` 之前、`'.'` 根在最后（最后一个元素精确为 `'.'`）；`bottom_up_dirnames_clear_has_no_pruning_effect_bool=true` 证明自底向上清空 `dirs[:]` 后访问目录集合仍与原集合完全相同（长度 4）。

最后三条覆盖惰性生成器与根目录错误：`walk_call_returns_lazy_generator_and_missing_root_next_stops_iteration_bool=true` 确认 `.walk()` 返回类型名为 `'generator'` 且对不存在根目录首次 `next` 抛的是 `StopIteration`；`nonexistent_root_default_on_error_none_yields_empty_without_raising_bool=true` 确认默认 `on_error` 设为 `None` 静默返回 `[]`；`nonexistent_root_with_on_error_receives_one_filenotfounderror_and_no_items_bool=true` 确认传回调后产出列表仍为 `[]` 且回调列表里恰好有 1 个 `FileNotFoundError` 实例。

## 常见报错与排查对照

使用 `Path.walk` 替换 `os.walk` 或写目录扫描工具时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `dirs = [d for d in dirs if ...]` 想剪枝 | 只重新绑定了循环局部变量名，生成器内部仍遍历原列表，结果完全没剪枝 | 写 `dirs[:] = [...]`（切片赋值）或 `dirs.remove(name)` / `dirs.clear()`，保证修改的是同一个列表对象 |
| 把根目录路径拼错后看到 `for` 循环 0 次执行就以为目录是空的 | 默认 `on_error=None` 把根路径不存在的 `FileNotFoundError` 静默吞掉并正常结束生成器 | 脚本开头先用 `root.is_dir()` 校验入口路径，并传 `on_error` 回调记录或 `raise` 异常；严格任务直接在回调里重抛 |
| 传一个普通文件路径给 `.walk()` 期望处理该文件本身 | `.walk()` 只对目录调用 `scandir`；传文件根路径触发 `NotADirectoryError` 被默认忽略，产出 `[]` | 若入口允许单文件，先 `if root.is_file(): 直接处理 [root]` 再对目录分支调 `.walk()`；调试时配 `on_error` 打印异常看原因 |
| 在 `top_down=False` 循环里修改 `dirnames` 指望剪掉子树 | 自底向上遍历时子目录在父目录之前已全部产出，`dirnames` 改动不影响已发生的遍历 | 剪枝逻辑一律用默认 `top_down=True`；需要自底向上汇总结果时先自顶向下确定允许访问的子集或用其他树结构 |
| 把 `dirnames` 元素当成完整路径写 `dirs.remove(p / "sub")` | `dirnames` 元素是纯字符串名字（如 `'sub'`），传 `Path` 对象或带路径分隔符字符串匹配不上 `list.remove` 会抛 `ValueError` | 写 `if d_name in dirs: dirs.remove(d_name)`（`d_name` 用字符串名字），或者用 `dirs[:] = [d for d in dirs if ...]` 过滤 |
| 指望先 `.walk()` 遍历完再过滤文件来避免 `node_modules` 开销 | 只要没有提前从 `dirnames` 中移除该目录，底层就已经把整个 `node_modules` 目录树递归扫了一遍 | 必须在**父目录那一轮**就从 `dirnames` 原地移除大目录名，让生成器根本不进入该子目录 |

## 进阶验证：回调重抛、普通文件当根目录的 `NotADirectoryError`、特殊名字字面量、生成器独立性与关闭语义

进阶脚本通过 10 个独立布尔断言把遍历器的生命周期、异常传递与边界输入行为测透，所有目录夹具都在系统临时目录内创建并在 `with tempfile.TemporaryDirectory()` 结束时自动清理。10 行输出全部为 `true`。

```python
import tempfile
from pathlib import Path


def rel_of(p, root):
    s = p.relative_to(root).as_posix()
    return '.' if s == '.' or str(p) == str(root) else s


def main():
    checks = {}
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / '.hidden').mkdir()
        (root / '.hidden' / 'inside.txt').write_text('h', encoding='utf-8')
        (root / 'dir [1] x').mkdir()
        (root / 'dir [1] x' / 'space file.txt').write_text('s', encoding='utf-8')
        (root / 'empty_d').mkdir()
        (root / 'root_top.cfg').write_text('r', encoding='utf-8')
        (root / 'a_dir' / 'deep').mkdir(parents=True)
        (root / 'a_dir' / 'x.txt').write_text('xx', encoding='utf-8')
        (root / 'a_dir' / 'deep' / 'y.txt').write_text('yy', encoding='utf-8')
        (root / 'f_only.txt').write_text('only', encoding='utf-8')

        miss = root / 'missing_adv_xyz'

        def reraise_cb(e):
            raise e

        rr_err = ''
        try:
            list(miss.walk(on_error=reraise_cb))
        except Exception as exc:
            rr_err = type(exc).__name__
        checks['on_error_callback_reraising_exception_propagates_out_of_walk_bool'] = (
            rr_err == 'FileNotFoundError'
        )

        fpath = root / 'f_only.txt'
        f_default = list(fpath.walk())
        ferrs = []
        f_with_cb = list(fpath.walk(on_error=ferrs.append))
        checks['regular_file_as_root_yields_nothing_and_on_error_gets_notadirectoryerror_bool'] = (
            f_default == [] and f_with_cb == []
            and len(ferrs) == 1 and type(ferrs[0]).__name__ == 'NotADirectoryError'
        )

        e_items = list((root / 'empty_d').walk())
        checks['empty_directory_yields_exactly_one_three_tuple_with_empty_lists_bool'] = (
            len(e_items) == 1 and e_items[0][0] == root / 'empty_d'
            and e_items[0][1] == [] and e_items[0][2] == []
        )

        root_dirs = None
        all_rel_files = []
        for p, d, f in root.walk():
            if p == root and root_dirs is None:
                root_dirs = d
            for fn in f:
                all_rel_files.append(rel_of(p, root) + '/' + fn if p != root else fn)
        checks['dot_hidden_dir_and_bracket_space_dirnames_walked_as_literal_names_bool'] = (
            root_dirs is not None
            and '.hidden' in root_dirs and 'dir [1] x' in root_dirs
            and '.hidden/inside.txt' in all_rel_files and 'dir [1] x/space file.txt' in all_rel_files
        )

        g1 = root.walk()
        g2 = root.walk()
        f1 = next(g1)
        f2 = next(g2)
        s1 = next(g1)
        s2 = next(g2)
        g1.close()
        g2.close()
        checks['two_independent_walk_generators_interleaved_produce_identical_sequences_bool'] = (
            g1 is not g2 and f1[0] == root and f2[0] == root and f1[1:] == f2[1:]
            and s1 == s2
        )

        for p, d, f in root.walk():
            if p == root:
                root_first_d, root_first_f = d, f
                break
        bs = chr(92)
        checks['dirnames_and_filenames_contain_only_immediate_basename_strings_bool'] = (
            all(type(x) is str and '/' not in x and bs not in x for x in root_first_d + root_first_f)
            and 'a_dir' in root_first_d and 'f_only.txt' in root_first_f
            and 'x.txt' not in root_first_f
        )

        keep_root = Path(td) / 'prune2'
        (keep_root / 'keep_d').mkdir(parents=True)
        (keep_root / 'drop_d' / 'inner').mkdir(parents=True)
        (keep_root / 'drop_d' / 'inner' / 'gone.txt').write_text('g', encoding='ascii')
        (keep_root / 'keep_d' / 'kept.txt').write_text('k', encoding='ascii')
        p2_dirs, p2_files = [], []
        for p, d, f in keep_root.walk():
            p2_dirs.append(rel_of(p, keep_root))
            if 'drop_d' in d:
                d.remove('drop_d')
            for fn in f:
                p2_files.append(rel_of(p, keep_root) + '/' + fn)
        checks['inplace_list_remove_prunes_drop_branch_including_nested_descendants_bool'] = (
            sorted(p2_dirs) == ['.', 'keep_d'] and p2_files == ['keep_d/kept.txt']
        )

        sub_root = Path(td) / 'filter_txt'
        (sub_root / 'sub').mkdir(parents=True)
        (sub_root / 'top.txt').write_text('A', encoding='utf-8')
        (sub_root / 'sub' / 'inner.txt').write_text('B', encoding='utf-8')
        (sub_root / 'sub' / 'inner.log').write_text('C', encoding='utf-8')
        txts = set()
        for p, d, f in sub_root.walk():
            for fn in f:
                if (p / fn).suffix == '.txt':
                    txts.add((p / fn).relative_to(sub_root).as_posix())
        checks['walk_filtered_suffix_path_objects_collected_to_exact_relative_set_bool'] = (
            txts == {'top.txt', 'sub/inner.txt'}
        )

        content_map = {}
        for p, d, f in sub_root.walk():
            for fn in f:
                content_map[(p / fn).relative_to(sub_root).as_posix()] = (p / fn).read_text(encoding='utf-8')
        checks['read_text_on_joined_walk_paths_yields_expected_contents_mapping_bool'] = (
            content_map == {'top.txt': 'A', 'sub/inner.txt': 'B', 'sub/inner.log': 'C'}
        )

        g_part = root.walk()
        _ = next(g_part)
        g_part.close()
        closed_stop = ''
        try:
            next(g_part)
        except StopIteration:
            closed_stop = 'StopIteration'
        fresh_again = list(root.walk())
        checks['partially_consumed_walk_generator_closed_then_fresh_walk_unaffected_bool'] = (
            closed_stop == 'StopIteration' and len(fresh_again) > 3
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
on_error_callback_reraising_exception_propagates_out_of_walk_bool=true
regular_file_as_root_yields_nothing_and_on_error_gets_notadirectoryerror_bool=true
empty_directory_yields_exactly_one_three_tuple_with_empty_lists_bool=true
dot_hidden_dir_and_bracket_space_dirnames_walked_as_literal_names_bool=true
two_independent_walk_generators_interleaved_produce_identical_sequences_bool=true
dirnames_and_filenames_contain_only_immediate_basename_strings_bool=true
inplace_list_remove_prunes_drop_branch_including_nested_descendants_bool=true
walk_filtered_suffix_path_objects_collected_to_exact_relative_set_bool=true
read_text_on_joined_walk_paths_yields_expected_contents_mapping_bool=true
partially_consumed_walk_generator_closed_then_fresh_walk_unaffected_bool=true
```

前三条聚焦特殊根路径与错误回调：`on_error_callback_reraising_exception_propagates_out_of_walk_bool=true` 验证当 `on_error` 回调函数内部执行 `raise e` 时，外部 `try` 精确捕获到 `FileNotFoundError`（不会被遍历器二次吞掉）；`regular_file_as_root_yields_nothing_and_on_error_gets_notadirectoryerror_bool=true` 验证把普通文件路径当根传入时，默认产出 `[]`，传 `on_error` 时也产出 `[]` 且回调收到恰好 1 个 `NotADirectoryError`；`empty_directory_yields_exactly_one_three_tuple_with_empty_lists_bool=true` 验证真空目录只产出 1 个元组、目录对象等于自身且两个列表均为 `[]`。

第四、五条检查名字字面量与多生成器独立性：`dot_hidden_dir_and_bracket_space_dirnames_walked_as_literal_names_bool=true` 验证 `.hidden` 目录和 `'dir [1] x'`（含空格方括号）目录都出现在根 `dirnames` 中，内部文件相对路径精确出现在产出文件列表中；`two_independent_walk_generators_interleaved_produce_identical_sequences_bool=true` 同时创建 `g1`、`g2` 两个生成器（`g1 is not g2`），交错各取两项，比较三元组（目录、列表、列表）内容完全相等——证明每次 `.walk()` 维护独立的遍历栈状态。

第六到第八条验证列表元素性质、原地 `remove` 剪枝与后缀过滤：`dirnames_and_filenames_contain_only_immediate_basename_strings_bool=true` 检查两个列表所有元素都是不含 `/` 也不含反斜杠（用 `chr(92)` 判断）的纯名字 `str`，且根 `files` 含直属文件而不含深层文件；`inplace_list_remove_prunes_drop_branch_including_nested_descendants_bool=true` 用 `d.remove('drop_d')` 原地移除方法同样精确只剩根和 `keep_d` 两个目录、只产出 `keep_d/kept.txt`；`walk_filtered_suffix_path_objects_collected_to_exact_relative_set_bool=true` 用 `(p / fn).suffix == '.txt'` 过滤后相对路径集合精确等于 `{'top.txt', 'sub/inner.txt'}`。

最后两条看路径读写与生成器关闭：`read_text_on_joined_walk_paths_yields_expected_contents_mapping_bool=true` 对所有产出文件用 `(p / fn).read_text(encoding='utf-8')` 读出的内容字典与写入时内容逐字一致；`partially_consumed_walk_generator_closed_then_fresh_walk_unaffected_bool=true` 把只消费了一次的生成器 `.close()` 后再次 `next` 抛 `StopIteration`（已关闭），而之后重新调 `root.walk()` 产出的完整目录列表项数不受任何影响。

## 注意事项与适用边界

- `Path.walk` 是 Python 3.12 新增方法，如果代码还需要兼容 Python 3.11 或更早版本，需使用 `os.walk(str(root), ...)` 并把字符串路径包回 `Path`；跨版本库建议先检测 `hasattr(Path, "walk")`。
- 遍历过程中如果其他进程正在删除或重命名目录，已取出的 `dirnames`/`filenames` 列表不会自动同步删除项；处理并发变动文件系统时，对具体文件的读写仍要捕获 `OSError`（如 `FileNotFoundError`）。
- Windows 下目录联接（junction）与符号链接（symlink）行为依赖 `follow_symlinks` 参数和底层 `os.scandir` 判定；本文测试未创建符号链接，涉及跨目录链接成环风险的生产目录树请显式测试链接场景并设置合理的访问深度或已访问目录集合防环。
- 不要在一个共享的生成器对象 `g = root.walk()` 上让多个线程同时调 `next(g)`（生成器本身非线程安全，并发 `next` 会抛 `ValueError: generator already executing`）；多线程消费请改成主线程产出任务投递到队列。

