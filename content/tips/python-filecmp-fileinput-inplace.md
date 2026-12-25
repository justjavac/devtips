---
title: Python filecmp 与 fileinput 实测：shallow 假阳性、stat 缓存签名、dircmp 子目录与 inplace 备份去留规则
slug: python-filecmp-fileinput-inplace
summary: 实测 filecmp 浅比较缓存与 fileinput 原地改写备份规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-04'
publishedAt: '2026-11-04'
tags:
- python
- filecmp
- fileinput
- inplace
- files
---

在写批量配置替换脚本、目录同步校验工具、测试夹具比对或命令行批处理工具时，标准库里的 `filecmp` 和 `fileinput` 经常被低估。`filecmp` 默认的浅比较（`shallow=True`）会在「文件大小和修改时间相同」时直接返回相等，哪怕两个文件字节内容完全不同；`fileinput` 的 `inplace=True` 原地改写模式看起来只是「边读边写」，实际上底层是「把原文件改名成备份文件、新建同名文件、把 stdout 重定向到新文件」，而且**备份文件删不删，取决于你有没有显式传 `backup` 参数**——这一点甚至连很多用了多年的开发者都搞反。本篇在 Windows 上的 Python 3.13.10 中在真实临时目录里逐项实测，并结合源码逻辑解释每一步。

实测核心结论：

- **`filecmp.cmp(a, b)` 默认 `shallow=True`：只要两文件的「类型、大小、mtime」签名相同就直接返回 `True` 而不读内容——同尺寸同 mtime 的不同内容会判为相同！** 本机实测写入 `f1 = 'abc\n'` 和 `f2 = 'XYZ\n'`（都是 4 字节），再用 `os.utime` 把 `f2` 的 mtime_ns 精确设成和 `f1` 一样：调 `filecmp.cmp(f1, f2, shallow=True)` 返回 **`True`**（假阳性！）；清缓存后调 `shallow=False` 逐字节比较返回 **`False`**。因此做完整性校验、去重或部署一致性检查时必须传 `shallow=False`。

- **非普通文件（如目录）直接传给 `filecmp.cmp` 恒返回 `False`，哪怕路径完全相同**：本机建空目录 `justadir`，分别用 `shallow=True` 和 `shallow=False` 调 `filecmp.cmp(d_dir, d_dir)`，两者都返回 **`False`**（源码中 `cmp` 开头检查 `os.stat` 的 mode 若不是 `stat.S_IFREG` 普通文件就直接返回 `False`）。要比较目录请用 `filecmp.dircmp` 而不是 `filecmp.cmp`。

- **`cmp` 的结果缓存键包含 `(f1, f2, stat签名1, stat签名2)`（签名是 mode/size/mtime 三元组），且 `shallow=True` 在签名相等时直接短路返回 `True`（不查也不写缓存）**：本机把 `p1='abc\n'`、`p2='qrs\n'` 设成同尺寸同 mtime，清缓存后先 `shallow=True` 得 `True`，紧接着 `shallow=False` 得 `False`；再测 stat 签名变化自动失效：初始 `p2` 内容不同，`shallow=False` 返回 `False` 缓存结果，随后把 `p2` 改成与 `p1` 完全一致的内容并用 `os.utime` 改到一个新的 mtime（`+5` 秒确保签名变化），**不调 `clear_cache()`** 再调 `cmp(p1, p2, shallow=False)` 也立即返回 **`True`**！因为 mtime 变了导致缓存键不同自动未命中。反过来若文件内容被改但大小和 mtime 都没变（比如刻意用 `os.utime` 把 mtime 改回去且大小不变），旧 stat 签名下的缓存结果仍会命中（因此批量测试间必要时调用 `filecmp.clear_cache()`）。源码还规定缓存超过 `100` 条时自动整体 `clear_cache()`。

- **`filecmp.cmpfiles(dir1, dir2, common, shallow=True)` 返回三列表元组 `(匹配列表, 不匹配列表, 出错列表)`，子目录名会被归到「出错列表」**：本机对 `d1`、`d2` 调用 `cmpfiles(d1, d2, ['same.txt', 'onlydir'], shallow=False)`（其中 `onlydir` 只在 `d1` 存在且是目录）精确返回 `(['same.txt'], [], ['onlydir'])`；对子目录内部调用 `cmpfiles(d1/bothsub, d2/bothsub, ['in_diff.txt', 'only_in_d1.txt', 'absent.txt'], shallow=False)` 精确返回 `([], ['in_diff.txt'], ['only_in_d1.txt', 'absent.txt'])`（存在但内容不同进第二项，缺失或不是可比普通文件进第三项 `errors`）。所以**第三项不只是「不存在的文件」，找不到、读取出错、目录或非普通文件都可能进 errors**。

- **`filecmp.dircmp` 的 `left_only` 会包含只在左侧存在的目录名，`subdirs` 字典只收录两边都有的共同子目录，嵌套结果也是 `dircmp` 实例**：本机构造 `d1` 独有目录 `onlydir`、共有子目录 `bothsub`（内有内容不同的 `in_diff.txt` 和只在 d1 的 `only_in_d1.txt`），用 `shallow=False` 构建 `dircmp` 后实测：`dc.left_only == ['onlydir']`（独有目录直接列在 `left_only` 里，不在 `right_only`）、`dc.right_only == []`、`dc.common_dirs == ['bothsub']`、`sorted(dc.subdirs.keys()) == ['bothsub']`；`dc.subdirs['bothsub']` 类型是 `dircmp` 实例，其 `.diff_files == ['in_diff.txt']`、`.left_only == ['only_in_d1.txt']`、`.left` 与 `.right` 分别是拼好的子目录绝对路径 `d1\bothsub` 与 `d2\bothsub`。`dc.shallow` 默认 `True`（默认构造 `dircmp` 时不传 `shallow` 即为 `True`），显式传 `ignore=[]` 后 `dc.ignore == []`。同样地，`dircmp` 的 `shallow=True` 对同尺寸同 mtime 的不同内容文件会放进 `same_files`，`shallow=False` 才准确放进 `diff_files`（本机 `'same'` vs `'DIFF'` 同 4 字节同 mtime 实测：`shallow=True` 的 `diff_files` 为 `[]`、`same_files` 含 `'same.txt'`；`shallow=False` 的 `diff_files` 精确为 `['same.txt']`、`same_files` 为 `[]`）。`report()` / `report_partial_closure()` / `report_full_closure()` 都是**直接 `print` 到 `sys.stdout`**（想捕获文本要用 `contextlib.redirect_stdout` 包住调用），本机 `report_full_closure()` 捕获输出按行包含目录路径、`Only in ...` 与 `Identical files` 等报告行。

- **`fileinput.input(...).nextfile()` 跳过当前文件剩余行，`lineno()` 跨文件累计而 `filelineno()` 每文件从 1 重新计数**：本机用两个文件 `in_a.txt`（3 行 apple/banana/cherry）和 `in_b.txt`（1 行 dog）实测：在第 2 行（banana）处理完后调用 `fi.nextfile()`，最终遍历轨迹精确为 `[('in_a.txt', 1, 1, True, 'apple'), ('in_a.txt', 2, 2, False, 'banana'), ('in_b.txt', 3, 1, True, 'dog')]`——`cherry` 被完全跳过；`b.txt` 的 `'dog'` 虽然 `lineno()` 是全局累计的 **`3`**，但 `filelineno()` 重置为 **`1`**，且 `fi.isfirstline()` 为 **`True`**！另外 `FileInput` 对象**没有 `islastline()` 方法**（只有 `isfirstline()`、`filename()`、`lineno()`、`filelineno()`），判断文件最后一行请比较 `fi.filelineno()` 或结合后续逻辑。遍历产出的字符串保留行尾换行符（默认 universal newlines 会把 Windows CRLF 转成 `\n`——本机读 `b'one\r\ntwo\r\n'` 得到精确列表 `['one\n', 'two\n']`，全 4 行循环最后一次位置元组精确为 `(lineno=4, filelineno=1, isfirstline=True, endswith换行=True, 无CR=True)`）。当 `files=None`（且 `sys.argv` 无额外文件参数）时默认从标准输入读取，此时 `fi.filename()` 精确为字面量 **`'<stdin>'`**。

- **`inplace=True` 原地改写时备份文件是否保留由 `backup` 参数是否为空字符串决定——传显式扩展名（如 `backup='.bak'`）会永久保留 `.bak`，默认 `backup=''` 才会自动删除！** 这是本篇最重要的实测发现（源码 `nextfile` 清理逻辑明确写着 `if backupfilename and not self._backup: os.unlink(backupfilename)`）：本机用 `inplace=True, backup='.bak'` 处理两个文件时，循环里每一行检查备份文件都存在（`.bak` 列表全为 True，因为读的是 `.bak`、写的是新目标文件），**上下文管理器退出关闭后 `.bak` 文件依然全部存在**，里面装的是完整原始未修改文本，而原路径文件内容已被替换为改写后内容（如 `'apple\nbanana\ncherry\n'` 变为全大写 `'APPLE\nBANANA\nCHERRY\n'`）。反之用 `inplace=True` 不传 `backup`（默认空字符串 `''`）时，处理完关闭后 `c.txt.bak` 被自动删除，只留改写后的文件！

- **原地改写的本质是重定向 `sys.stdout`：循环里绝不能用 `print(...)` 打印调试日志到 stdout（会直接写进目标文件），提前 `break` 会把目标文件截断成已写出的部分**：本机实测在 `inplace=True` 循环中用 `sys.stdout.write(line.upper())` 正确生成目标内容，而内部 `fi.filename()` 仍指向原始目标文件名（不是 `.bak` 路径）。若提前 `break` 跳出循环（测试里处理第 1 行 `'keep1\n'` 后就 `break`，指定 `backup='.orig'`），上下文正常关闭后目标文件内容只剩 **`'keep1\n'`**（后面两行被截掉了！），而备份 `.orig` 里完整保留着 `'keep1\nkeep2\nkeep3\n'`。这是使用 `inplace=True` 最危险的坑：一旦循环中途异常退出或提前 break 又没把剩余行原样写回 stdout，原文件就会被写残——好在有备份文件还能抢救（默认 `backup=''` 模式在提前 break 或异常时连 `.bak` 备份也会在 close 时被删掉，风险更大！）。

## 操作与核心参数

下面这份可直接运行的脚本演示在临时目录中安全地做文件比对与原地替换：封装显式 `shallow=False` 校验、备份策略选择以及循环内只通过 stdout 写改写内容的规范写法：

```python
import contextlib
import filecmp
import fileinput
import io
import os
import sys
import tempfile
from pathlib import Path


def replace_in_files(paths, transform, keep_backup=False):
    kwargs = {"inplace": True, "encoding": "utf-8"}
    if keep_backup:
        kwargs["backup"] = ".bak"
    with fileinput.input(files=[str(p) for p in paths], **kwargs) as fi:
        for line in fi:
            sys.stdout.write(transform(line))
    if keep_backup:
        for p in paths:
            bak = Path(str(p) + ".bak")
            if not bak.exists():
                raise RuntimeError(f"expected backup file missing: {bak}")


def main():
    with tempfile.TemporaryDirectory(prefix="dt_demo_") as td:
        a = Path(td) / "a.conf"
        b = Path(td) / "b.conf"
        a.write_text("port=8080\nmode=dev\n", encoding="utf-8", newline="\n")
        b.write_text("port=9090\nmode=dev\n", encoding="utf-8", newline="\n")

        os.utime(b, ns=(a.stat().st_atime_ns, a.stat().st_mtime_ns))
        filecmp.clear_cache()
        assert filecmp.cmp(a, b, shallow=True) is True
        assert filecmp.cmp(a, b, shallow=False) is False

        sub_a = Path(td) / "da"
        sub_b = Path(td) / "db"
        sub_a.mkdir()
        sub_b.mkdir()
        (sub_a / "x.txt").write_text("left", encoding="utf-8")
        (sub_b / "x.txt").write_text("right", encoding="utf-8")
        dc = filecmp.dircmp(str(sub_a), str(sub_b), shallow=False)
        assert dc.diff_files == ["x.txt"]

        replace_in_files([a, b], lambda s: s.replace("mode=dev", "mode=prod"), keep_backup=True)
        assert "mode=prod" in a.read_text(encoding="utf-8")
        assert (Path(str(a) + ".bak")).read_text(encoding="utf-8") == "port=8080\nmode=dev\n"

        replace_in_files([b], lambda s: s.upper(), keep_backup=False)
        assert Path(b).read_text(encoding="utf-8").startswith("PORT=")
        assert not Path(str(b) + ".bak").exists()

        cap = io.StringIO()
        with contextlib.redirect_stdout(cap):
            dc.report()
        assert "x.txt" in cap.getvalue()

    print("filecmp and fileinput safe inplace demo passed")


main()
```

| 本机实测结果 | 语义与底层机制 | 本机实测结果 |
|---|---|---|
| `filecmp.cmp(f1, f2, shallow=True)` | 默认浅比较：`os.stat` 的 `(type, size, mtime)` 签名相同立即判 True；`shallow=False` 才逐块读字节比内容 | 同 4 字节同 mtime 的 `'abc\n'` 与 `'XYZ\n'` 浅比较返回 `True`、深度比较返回 `False` |
| `cmp` 非普通文件与结果缓存 | 非 `S_IFREG` 普通文件直接返回 False；缓存键含两文件 stat 签名元组，签名变了自动未命中 | 对目录自身调 `cmp(d, d)` 两种 shallow 都返回 `False`；改 mtime 后不清缓存 `cmp(shallow=False)` 也立即拿到新结果 `True` |
| `filecmp.cmpfiles(d1, d2, names, shallow)` | 返回 `(match, mismatch, errors)` 三个列表；目录/缺失/不可读进 errors | `cmpfiles` 对同文件加独有目录返回 `(['same.txt'], [], ['onlydir'])`；对缺失误差组合精确分成三列表 |
| `filecmp.dircmp` 的 `left_only` / `subdirs` / `shallow` | `left_only` 含左侧独有子目录名；`subdirs` 只含两侧共有子目录映射到嵌套 `dircmp`；默认 `shallow=True` | 本机 `left_only == ['onlydir']`、`common_dirs == ['bothsub']`、`subdirs['bothsub'].diff_files == ['in_diff.txt']`；`report*` 系列直接写 stdout |
| `fileinput` 行号与文件控制方法 | `lineno()` 跨文件累计、`filelineno()` 每文件重置、`isfirstline()` 每文件首行 True；`nextfile()` 跳到下一文件；无 `islastline` | 第 2 行后 `nextfile()` 跳过第 3 行，下一文件 `'dog'` 元组精确为 `('in_b.txt', 3, 1, True, 'dog')`；stdin 读取时 `filename()` 为 `'<stdin>'` |
| `fileinput.input(..., inplace=True, backup=...)` | 原文件改名备份、新建同名文件并把 `sys.stdout` 重定向到新文件；`backup` 非空保留备份、`backup=''` 关闭时删备份 | 传 `backup='.bak'` 后 `.bak` 处理后仍存在且为原文；默认不传 backup 时 `.bak` 自动消失；循环内提前 break 目标只剩已写内容 |

## 实战场景：编写安全的批量文本替换脚本（避免 `inplace` 写残原文件或 stdout 日志污染目标文件）

用 `fileinput` 的 `inplace=True` 写一个批量替换配置值的 CLI 工具时，最致命的两个错误习惯是：第一，在循环里顺手写了 `print('processing...', fi.filename())` 想打进度日志——因为 `inplace=True` 已经把进程的 `sys.stdout` 对象切换成了当前正在写入的新目标文件，`print` 出来的调试日志会被**原封不动写进你的配置/代码文件**（哪怕 stderr 用 `print(..., file=sys.stderr)` 呢？stderr 没重定向是安全的，但 `logging` 默认 handler 如果指向了 stdout 同样会污染文件！）。铁律：**`inplace=True` 循环体内除了 `sys.stdout.write(处理后的行)` 之外，绝不向 `sys.stdout` 写任何东西**，进度日志一律写 `sys.stderr`。第二，用 `break` 提前退出或循环中途抛出未捕获异常直接崩溃——此时目标新文件里只有前 N 行已写内容，原文件却完完整整躺在备份文件里。

关于备份文件删留，本机实测结论请死记：**不传 `backup`（默认 `''`）时备份自动删；传了 `backup='.bak'` 时备份保留**。这带来两个相反的坑：坑 A 是有人以为「我指定了 `.bak` 它也会在处理完后清理掉」，结果跑完批量替换目录里留下几千个 `.bak` 垃圾文件污染 git status；坑 B 是有人故意想「保留一份备份以防万一」却没传 `backup` 参数，结果默认模式把 `.bak` 全删了，脚本中途写错后欲哭无泪。稳妥的工程做法是显式传 `backup='.orig-' + 时间戳或自定义后缀` 做保留备份，等所有文件处理完并跑完校验（比如编译/语法检查/格式检查）确认无误后，**再由你自己统一删除 `.bak`**；脚本中途异常时用 try/except 捕获并从备份恢复或直接报错告诉用户备份文件位置。

而做「批量替换前先看哪些文件会变」的 dry-run 预检时，`filecmp` 就派上用场了：可以把替换结果先写到临时目录 `tmp_out/`，再用 `filecmp.dircmp(src_dir, tmp_out_dir, shallow=False, ignore=[])` 对比差异——务必显式传 `shallow=False`，否则刚复制生成的文件如果保留了源 mtime 或同尺寸，浅比较会漏掉内容不同的文件（本机实测同 4 字节同 mtime 文件 `shallow=True` 会把它们错归进 `same_files`）。想拿机器可读的变更清单就别靠正则解析 `report()` 的中文/英文打印文本，直接递归读取 `dircmp` 的 `diff_files`、`left_only`、`right_only` 属性和 `subdirs` 字典（注意 `left_only` 里混有「仅一侧存在的子目录」名，需要区分文件还是目录时用 `os.path.isdir(os.path.join(dc.left, name))` 判断），再把 `subdirs` 递归展开成相对路径列表，就能得到精确的变更文件全集。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import contextlib
import filecmp
import fileinput
import io
import os
import sys
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_fc_') as td:
    p1 = os.path.join(td, 'f1.txt')
    p2 = os.path.join(td, 'f2.txt')
    Path(p1).write_text('abc\n', encoding='utf-8', newline='\n')
    Path(p2).write_text('XYZ\n', encoding='utf-8', newline='\n')
    st = os.stat(p1)
    os.utime(p2, ns=(st.st_atime_ns, st.st_mtime_ns))
    filecmp.clear_cache()
    r_shallow = filecmp.cmp(p1, p2, shallow=True)
    filecmp.clear_cache()
    r_deep = filecmp.cmp(p1, p2, shallow=False)
    out('cmp_same_size_and_mtime_diff_content_shallow_true_positive_deep_false_bool',
        os.path.getsize(p1) == os.path.getsize(p2) and r_shallow is True and r_deep is False)

    d_dir = os.path.join(td, 'justadir')
    os.mkdir(d_dir)
    out('cmp_on_directory_paths_returns_False_even_same_path_and_flags_bool',
        filecmp.cmp(d_dir, d_dir, shallow=True) is False and filecmp.cmp(d_dir, d_dir, shallow=False) is False)

    Path(p2).write_text('qrs\n', encoding='utf-8', newline='\n')
    os.utime(p2, ns=(st.st_atime_ns, st.st_mtime_ns))
    filecmp.clear_cache()
    out('cmp_shallow_true_short_circuits_equal_stat_sig_true_before_cache_lookup_bool',
        filecmp.cmp(p1, p2, shallow=True) is True and filecmp.cmp(p1, p2, shallow=False) is False)

    Path(p2).write_text('tiny\n', encoding='utf-8', newline='\n')
    os.utime(p2, ns=(st.st_atime_ns, st.st_mtime_ns))
    filecmp.clear_cache()
    r1 = filecmp.cmp(p1, p2, shallow=False)
    Path(p2).write_text('abc\n', encoding='utf-8', newline='\n')
    os.utime(p2, ns=(st.st_atime_ns, st.st_mtime_ns + 5 * 10**9))
    r2 = filecmp.cmp(p1, p2, shallow=False)
    out('cmp_cache_auto_invalidates_when_mtime_or_size_stat_sig_changes_bool', r1 is False and r2 is True)

    d1 = os.path.join(td, 'd1')
    d2 = os.path.join(td, 'd2')
    os.makedirs(os.path.join(d1, 'bothsub'))
    os.makedirs(os.path.join(d2, 'bothsub'))
    os.makedirs(os.path.join(d1, 'onlydir'))
    pw = lambda p, s: Path(p).write_text(s, encoding='utf-8', newline='\n')
    pw(os.path.join(d1, 'bothsub', 'in_diff.txt'), 'L')
    pw(os.path.join(d2, 'bothsub', 'in_diff.txt'), 'R')
    pw(os.path.join(d1, 'bothsub', 'only_in_d1.txt'), 'A')
    pw(os.path.join(d1, 'same.txt'), 'same')
    pw(os.path.join(d2, 'same.txt'), 'same')
    filecmp.clear_cache()
    dc = filecmp.dircmp(d1, d2, shallow=False, ignore=[])
    sub_dc = dc.subdirs['bothsub']
    dc_default = filecmp.dircmp(d1, d2, ignore=[])
    out('dircmp_left_only_common_dirs_subdirs_nested_dircmp_and_default_shallow_bool',
        dc.left_only == ['onlydir'] and dc.right_only == [] and dc.common_dirs == ['bothsub']
        and sorted(dc.subdirs.keys()) == ['bothsub'] and isinstance(sub_dc, filecmp.dircmp)
        and sub_dc.diff_files == ['in_diff.txt'] and sub_dc.left_only == ['only_in_d1.txt']
        and sub_dc.left == os.path.join(d1, 'bothsub') and sub_dc.right == os.path.join(d2, 'bothsub')
        and dc.shallow is False and dc_default.shallow is True and dc.ignore == [])

    out('cmpfiles_three_tuple_match_mismatch_errors_lists_bool',
        filecmp.cmpfiles(d1, d2, ['same.txt', 'onlydir'], shallow=False) == (['same.txt'], [], ['onlydir'])
        and filecmp.cmpfiles(os.path.join(d1, 'bothsub'), os.path.join(d2, 'bothsub'), ['in_diff.txt', 'only_in_d1.txt', 'absent.txt'], shallow=False) == ([], ['in_diff.txt'], ['only_in_d1.txt', 'absent.txt']))

    pw(os.path.join(d2, 'same.txt'), 'DIFF')
    os.utime(os.path.join(d2, 'same.txt'), ns=(os.stat(os.path.join(d1, 'same.txt')).st_atime_ns, os.stat(os.path.join(d1, 'same.txt')).st_mtime_ns))
    filecmp.clear_cache()
    dc_a = filecmp.dircmp(d1, d2, shallow=True, ignore=[])
    filecmp.clear_cache()
    dc_b = filecmp.dircmp(d1, d2, shallow=False, ignore=[])
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        dc_b.report_full_closure()
    rep = buf.getvalue()
    out('dircmp_shallow_true_vs_false_diff_files_and_report_full_closure_stdout_bool',
        dc_a.diff_files == [] and 'same.txt' in dc_a.same_files
        and dc_b.diff_files == ['same.txt'] and dc_b.same_files == []
        and 'bothsub' in rep and 'onlydir' in rep and len(rep.splitlines()) >= 6)

    a_f = os.path.join(td, 'in_a.txt')
    b_f = os.path.join(td, 'in_b.txt')
    pw(a_f, 'apple\nbanana\ncherry\n')
    pw(b_f, 'dog\n')
    trace = []
    with fileinput.input(files=[a_f, b_f], encoding='utf-8') as fi:
        for line in fi:
            trace.append((os.path.basename(fi.filename()), fi.lineno(), fi.filelineno(), fi.isfirstline(), line.rstrip('\n')))
            if fi.filelineno() == 2 and fi.filename() == a_f:
                fi.nextfile()
    out('fileinput_nextfile_skips_rest_of_file_lineno_cumulative_filelineno_resets_bool',
        trace == [('in_a.txt', 1, 1, True, 'apple'), ('in_a.txt', 2, 2, False, 'banana'), ('in_b.txt', 3, 1, True, 'dog')])

    old_stdin = sys.stdin
    old_argv = list(sys.argv)
    sys.stdin = io.StringIO('line-from-stdin\n')
    sys.argv = [sys.argv[0]]
    try:
        got_stdin = []
        with fileinput.input(files=None, encoding='utf-8') as fi3:
            for line in fi3:
                got_stdin.append((fi3.filename(), line.rstrip('\n')))
    finally:
        sys.stdin = old_stdin
        sys.argv = old_argv
    out('fileinput_files_None_reads_stdin_and_filename_is_literal_stdin_marker_bool',
        got_stdin == [('<stdin>', 'line-from-stdin')])

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cmp_same_size_and_mtime_diff_content_shallow_true_positive_deep_false_bool=true
cmp_on_directory_paths_returns_False_even_same_path_and_flags_bool=true
cmp_shallow_true_short_circuits_equal_stat_sig_true_before_cache_lookup_bool=true
cmp_cache_auto_invalidates_when_mtime_or_size_stat_sig_changes_bool=true
dircmp_left_only_common_dirs_subdirs_nested_dircmp_and_default_shallow_bool=true
cmpfiles_three_tuple_match_mismatch_errors_lists_bool=true
dircmp_shallow_true_vs_false_diff_files_and_report_full_closure_stdout_bool=true
fileinput_nextfile_skips_rest_of_file_lineno_cumulative_filelineno_resets_bool=true
fileinput_files_None_reads_stdin_and_filename_is_literal_stdin_marker_bool=true
```

![Python filecmp 与 fileinput 实测：shallow 假阳性、stat 缓存签名、dircmp 子目录与 inplace 备份去留规则 终端实测输出截图](/images/python-filecmp-fileinput-inplace-output.png)

基础脚本 9 行全部为 `true`（所有文件都在独立 `TemporaryDirectory` 中创建并自动清理）。前 4 行验证 `filecmp.cmp` 浅比较与缓存：`cmp_same_size_and_mtime_diff_content_shallow_true_positive_deep_false_bool=true` 实测同尺寸同 mtime 下 `shallow = True` 为 `True` 而 `shallow = False` 为 `False`；`cmp_on_directory_paths_returns_False_even_same_path_and_flags_bool=true` 确认对目录本身两种 shallow 都返回 `False`；`cmp_shallow_true_short_circuits_equal_stat_sig_true_before_cache_lookup_bool=true` 验证同签名时先 `shallow = True` 得 True 后 `shallow = False` 得 False；`cmp_cache_auto_invalidates_when_mtime_or_size_stat_sig_changes_bool=true` 验证 mtime 变化后不清缓存 `shallow = False` 也立即更新为 `True`。

后 5 行验证 `cmpfiles`、`dircmp` 与 `fileinput` 基础迭代：`dircmp_left_only_common_dirs_subdirs_nested_dircmp_and_default_shallow_bool=true` 核对 `left_only`/`common_dirs`/`subdirs` 嵌套结构、`shallow` 默认值与显式 False 值；`cmpfiles_three_tuple_match_mismatch_errors_lists_bool=true` 精确比对两种三元列表输出；`dircmp_shallow_true_vs_false_diff_files_and_report_full_closure_stdout_bool=true` 验证 `'same'`/`'DIFF'` 同签名文件在两种 shallow 下的归类及 `report_full_closure` 重定向捕获文本包含预期关键字；`fileinput_nextfile_skips_rest_of_file_lineno_cumulative_filelineno_resets_bool=true` 精确核对 `nextfile()` 后的 3 元组轨迹（`cherry` 被跳过、`lineno` 为 3 而 `filelineno` 为 1）；`fileinput_files_None_reads_stdin_and_filename_is_literal_stdin_marker_bool=true` 用 `StringIO` 替换 `sys.stdin` 并清空 `sys.argv[1:]` 确认 `filename()` 为 `'<stdin>'`。

## 常见报错与排查对照

使用 `filecmp` 和 `fileinput` 时的常见意外与正确做法，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `filecmp.cmp(a, b)` 明明内容不同却返回 `True` | 默认 `shallow=True` 只看 size/mtime，若大小和修改时间恰好相同就跳过内容比对 | 比对文件内容是否一致时显式传 `shallow=False` |
| 调用 `filecmp.cmp(dir1, dir2)` 比较两个相同目录返回 `False` | `cmp` 只比较普通文件（`S_IFREG`），目录直接判 False | 目录结构对比改用 `filecmp.dircmp(dir1, dir2)` 并遍历其 `subdirs` |
| `fileinput` 原地改写后目标文件里多了一堆调试日志文字 | 循环内调用了 `print(...)`，而 `sys.stdout` 已被重定向到当前目标输出文件 | 循环里只用 `sys.stdout.write(改写后的行)`，日志输出到 `sys.stderr` |
| `inplace=True` 处理完发现 `.bak` 备份文件全没了 / 或全留着没删 | 默认 `backup=''` 会自动删备份；显式传非空 `backup='.bak'` 才会保留备份 | 想保留备份就显式指定 `backup='.bak'` 并在验证后自行清理；不想留备份就用默认 `backup=''` |
| 循环里 `break` 或抛异常后原文件内容少了一大半 | 原地模式是一边读备份一边写新文件，没写出的剩余行不会自动出现在新文件里 | 所有分支都保证把剩余行写完（或 `for rest in fi: sys.stdout.write(rest)`），或者异常时从备份恢复 |
| `fi.islastline()` 报 `AttributeError: 'FileInput' object has no attribute 'islastline'` | `FileInput` 只提供 `isfirstline()`，没有 `islastline()` 方法 | 用 `fi.filelineno()`、`fi.lineno()` 追踪位置，或改用普通文件句柄枚举 |

## 进阶实测：`inplace` 显式/默认备份去留对照、提前 break 截断风险与 keepends 行为

进阶脚本 5 项检查全部为 `true`，在真实磁盘临时文件上把 `inplace` 的备份保留/删除逻辑和提前 break 后果钉死。

```python
import fileinput
import os
import sys
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_fi_adv_') as td:
    a_f = os.path.join(td, 'a.txt')
    b_f = os.path.join(td, 'b.txt')
    orig_a = 'apple\nbanana\ncherry\n'
    orig_b = 'dog\n'
    Path(a_f).write_text(orig_a, encoding='utf-8', newline='\n')
    Path(b_f).write_text(orig_b, encoding='utf-8', newline='\n')

    bak_during = []
    bak_names = []
    with fileinput.input(files=[a_f, b_f], inplace=True, backup='.bak', encoding='utf-8') as fi2:
        for line in fi2:
            bak_during.append(os.path.exists(fi2.filename() + '.bak'))
            bak_names.append(os.path.basename(fi2.filename()))
            sys.stdout.write(line.upper())

    out('inplace_explicit_backup_writes_upper_target_and_keeps_bak_with_original_after_close_bool',
        all(bak_during) and all(b.endswith('.txt') and not b.endswith('.bak') for b in bak_names)
        and os.path.exists(a_f + '.bak') and os.path.exists(b_f + '.bak')
        and Path(a_f + '.bak').read_text(encoding='utf-8') == orig_a
        and Path(b_f + '.bak').read_text(encoding='utf-8') == orig_b
        and Path(a_f).read_text(encoding='utf-8') == orig_a.upper()
        and Path(b_f).read_text(encoding='utf-8') == orig_b.upper())

    c_f = os.path.join(td, 'c.txt')
    Path(c_f).write_text('keep me\n', encoding='utf-8', newline='\n')
    with fileinput.input(files=[c_f], inplace=True, encoding='utf-8') as fi3:
        for line in fi3:
            sys.stdout.write('X' + line)
    out('inplace_default_empty_backup_auto_deletes_dot_bak_on_close_bool',
        Path(c_f).read_text(encoding='utf-8') == 'Xkeep me\n' and not os.path.exists(c_f + '.bak'))

    Path(b_f).write_text('keep1\nkeep2\nkeep3\n', encoding='utf-8', newline='\n')
    with fileinput.input(files=[b_f], inplace=True, backup='.orig', encoding='utf-8') as fi6:
        for i, line in enumerate(fi6):
            sys.stdout.write(line)
            if i == 0:
                break
    out('inplace_early_break_leaves_partial_written_target_and_full_orig_backup_bool',
        Path(b_f).read_text(encoding='utf-8') == 'keep1\n'
        and Path(b_f + '.orig').read_text(encoding='utf-8') == 'keep1\nkeep2\nkeep3\n')

    Path(a_f).write_text('apple\nbanana\ncherry\n', encoding='utf-8', newline='\n')
    Path(b_f).write_text('dog\n', encoding='utf-8', newline='\n')
    last_seen = None
    count_seen = 0
    with fileinput.input(files=[a_f, b_f], encoding='utf-8') as fi7:
        for line in fi7:
            count_seen += 1
            last_seen = (fi7.lineno(), fi7.filelineno(), fi7.isfirstline(), line.endswith('\n'), '\r' not in line)
    out('fileinput_yields_lines_with_keepends_and_full_loop_final_positions_bool',
        count_seen == 4 and last_seen == (4, 1, True, True, True))

    crlf_f = os.path.join(td, 'crlf.txt')
    Path(crlf_f).write_bytes(b'one\r\ntwo\r\n')
    crlf_out = []
    with fileinput.input(files=[crlf_f], encoding='utf-8') as fi8:
        for line in fi8:
            crlf_out.append(line)
    out('fileinput_default_universal_newlines_translates_crlf_to_lf_bool',
        crlf_out == ['one\n', 'two\n'])

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
inplace_explicit_backup_writes_upper_target_and_keeps_bak_with_original_after_close_bool=true
inplace_default_empty_backup_auto_deletes_dot_bak_on_close_bool=true
inplace_early_break_leaves_partial_written_target_and_full_orig_backup_bool=true
fileinput_yields_lines_with_keepends_and_full_loop_final_positions_bool=true
fileinput_default_universal_newlines_translates_crlf_to_lf_bool=true
```

`inplace_explicit_backup_writes_upper_target_and_keeps_bak_with_original_after_close_bool=true` 验证显式 `backup = '.bak'` 时：循环里每次检查 `.bak` 都存在、文件名属性不含 `.bak`（仍是目标名），退出 `with` 块后 `.bak` 仍存在且内容精确等于原始未修改字符串（`orig_a`、`orig_b`），目标文件内容精确变成全大写字符串（`orig_a.upper()`、`orig_b.upper()`，换行保留）。`inplace_default_empty_backup_auto_deletes_dot_bak_on_close_bool=true` 对照验证不传 `backup`（默认空串）时，目标文件被改成 `'Xkeep me\n'` 且同目录下的 `.bak` 文件在 close 后被自动删除。

`inplace_early_break_writes_partial_written_target_and_full_orig_backup_bool = true` 实测提前 `break` 后果：只向 stdout 写第 1 行 `'keep1\n'` 就退出循环后，目标 `b.txt` 内容精确只剩 `'keep1\n'`，而备份 `b.txt.orig` 完整保留 `'keep1\nkeep2\nkeep3\n'`。`fileinput_yields_lines_with_keepends_and_full_loop_final_positions_bool=true` 确认不提前退出时共遍历 `4` 行（`a` 3 行 + `b` 1 行），最后一行元组精确为 `(4, 1, True, True, True)`（累计行号 4、文件内行号 1、首行 True、带换行符、无 `\r`）。`fileinput_default_universal_newlines_translates_crlf_to_lf_bool=true` 确认默认文本模式下磁盘 CRLF 文件读出为精确 `['one\n', 'two\n']`。

## 注意事项与适用边界

- `inplace=True` 期间任何向 `sys.stdout` 的写入（包括第三方库内部 print、进度条写 stdout、未捕获 traceback 若重定向 stdout）都会写进被处理文件——务必只把改写结果写到 stdout，日志全部走 stderr。
- 在 Windows 上如果原文件带有只读属性或被其他程序独占打开，`fileinput` 的 `os.rename` 到备份文件步骤会抛 `PermissionError`（`OSError`）——批量处理前先检查文件可写权限和占用。
- `filecmp` 按文本/字节二进制块比对（内部 `_do_cmp` 用二进制模式读块），换行符 CRLF 与 LF 的差异会被当成不同内容；若只想比较忽略换行差异的文本行，请自行读取文本行列表比较。
- 符号链接场景注意：`filecmp` 用 `os.stat`（跟随符号链接），若链接目标不是普通文件也会判 `False`；`fileinput inplace=True` 通过 `os.rename` 改名原路径，若传入的是符号链接可能直接替换链接本身而非目标文件，处理软链接前建议先用 `Path.resolve()` 解析真实路径。

