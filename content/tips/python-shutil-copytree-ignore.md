---
title: Python shutil 文件树复制与清理实测：ignore_patterns、dirs_exist_ok 合并、onexc 只读解锁与 move
  语义
slug: python-shutil-copytree-ignore
summary: 实测 shutil 复制元数据保留、目录忽略合并、只读文件清理与移动目标规则。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-21'
publishedAt: '2026-11-21'
tags:
- python
- shutil
- file-operations
- copytree
- rmtree
---

做目录同步、构建产物收集或临时工作区清理时，`shutil` 的 `copytree` 忽略规则、`dirs_exist_ok` 合并语义、`rmtree` 只读文件处理以及 `move` 目标判定，每一处都有容易踩反的细节。

最典型的几个坑：用 `copy2` 拷完文件后以为返回的是字符串路径，直接拿返回值和字符串比较得到 `False`（传入 `pathlib.Path` 时返回的是 `Path` 对象）；以为 `copytree` 默认会合并到已有目录，结果撞上 `FileExistsError`；在 Windows 上删除带只读属性的目录时 `rmtree` 抛 `PermissionError`，不知道用回调解锁重试；还有 `shutil.move(src, dst)` 的 `dst` 是已存在目录时会把文件移进目录里，是已存在文件时又会直接覆盖它——`dst` 是目录还是文件决定了完全不同的行为。

本文在 Python 3.13.10（Windows NTFS 文件系统）的沙盒临时目录中逐项实测了这些行为：精确到纳秒的 mtime 保留、通配忽略模式与自定义忽略回调、合并时保留已有额外文件并覆盖同名文件、只读文件默认报错与 `onexc` 解锁重试、缺失源目录与 `ignore_errors`、以及 `copyfileobj` 的 `length` 参数真实含义。全部测试文件在脚本结束时自动清理完毕。

**一句话总结**：`copytree` 默认目标必须不存在（合并加 `dirs_exist_ok=True`），`copy2`/`copytree` 返回值保持传入目标的路径类型；Windows 删只读文件用 `rmtree(..., onexc=回调改权限再重试)`；`shutil.move` 目标已存在为目录则移入其中，为文件则直接覆盖。

## 操作与核心参数

下面是可直接复用的安全复制、合并与强清理代码模板（所有路径都用 `pathlib.Path` 操作，回调中先做权限恢复再重试原函数）：

```python
import os
import shutil
import stat
from pathlib import Path


def robust_rmtree(path: str | Path) -> None:
    """Windows 下删除含只读文件目录的推荐写法：onexc 回调改可写权限后重试失败操作。"""
    def onexc(func, failed_path, exc_info):
        # 只读属性导致 PermissionError 时，恢复写权限后重试原函数（func 可能是 os.unlink / os.rmdir 等）
        os.chmod(failed_path, stat.S_IWRITE)
        func(failed_path)

    shutil.rmtree(path, onexc=onexc)


def sync_tree(src: str | Path, dst: str | Path) -> Path:
    """把 src 合并复制到 dst：跳过日志与临时文件，覆盖同名文件但保留目标已有额外文件，返回目标 Path。"""
    ret = shutil.copytree(
        src, dst,
        dirs_exist_ok=True,                       # 允许目标目录已存在（不加默认抛 FileExistsError）
        ignore=shutil.ignore_patterns('*.log', '*.tmp', '__pycache__'),
        copy_function=shutil.copy2,               # 默认就是 copy2：保留 mtime 等元数据
    )
    # 注意：传入 Path 时 copytree 返回的就是 Path（Windows 上是 WindowsPath），不是 str！
    return Path(ret)


# 1. 单文件复制三兄弟区别：
#    copyfile: 只复制原始字节，不建父目录，源==目标时抛 SameFileError，不复制权限/时间戳
#    copy:     复制内容 + 权限模式（mode），不复制 mtime
#    copy2:    复制内容 + 权限 + mtime 等元数据（最常用）
src_file = Path('example_src.txt')
dst_file = Path('example_dst.txt')
if src_file.exists():
    shutil.copy2(src_file, dst_file)
    # dst_file.stat().st_mtime_ns 与源文件一致（前提是文件系统时间戳精度支持）


# 2. 自定义 ignore 回调：签名为 (directory, names_list) -> 要忽略的 names 子集
def custom_ignore(directory, names):
    # 例如：忽略名为 .git / node_modules 的目录，以及大于 50MB 的文件
    ignored = set()
    for name in names:
        full = Path(directory) / name
        if name in ('.git', 'node_modules'):
            ignored.add(name)
        elif full.is_file() and full.stat().st_size > 50 * 1024 * 1024:
            ignored.add(name)
    return ignored  # 返回列表或集合都可以


# 3. shutil.move 的目标语义（与直觉相反的重点）：
#    - dst 是【已存在的目录】：把 src 移入该目录内部，最终位置为 dst/<src 名>
#    - dst 是【已存在的文件】：在 Windows 上直接覆盖该目标文件（dst 文件内容变成 src 内容，src 消失）！
#    如果绝不想覆盖已有文件，移动前先显式检查目标最终路径是否存在：
# moved_to = shutil.move(str(src_file), str(dst_dir_or_path))

# 4. 查找可执行文件（返回绝对路径字符串，找不到返回 None；不要拿它打印临时目录）：
python_exe = shutil.which('python')
missing_exe = shutil.which('definitely-not-installed-xyz')  # None
```

| 函数 / 参数 | 实际语义与返回值类型 | 本机实测结果 |
|---|---|---|
| `shutil.copy2(src, dst)` | 复制字节并保留权限、mtime 等元数据；目标 `dst` 为已存在目录时复制到目录内部并返回内部完整路径；返回值类型跟随 `dst` 路径类型 | 固定源文件 mtime 后 `copy2` 目标文件 mtime 精确一致；传 `Path` 对象时返回值等于该 `Path` 对象且类型是 Path（`isinstance(ret, Path)` 为 true） |
| `copytree(..., ignore=ignore_patterns(...))` | `ignore_patterns` 按通配符匹配目录项名称并排除；`copytree` 返回目标根路径（类型同样跟随传入 `dst`） | 忽略 `*.log` 和 `*.tmp` 后，目标中两个日志/临时文件均不存在，而嵌套子目录的 `d.txt`、普通 `a.txt` 与 `c.py` 全部保留 |
| `copytree` 目标已存在（`dirs_exist_ok`） | 默认 `dirs_exist_ok=False` 在目标已存在时抛 `FileExistsError`；设 `True` 后合并：同名文件覆盖、目标原有额外文件保留 | 默认报错类型精确为 `FileExistsError`；开启 `True` 后目标原有 `pre_existing.txt` 原封不动保留，同名 `a.txt` 被更新为新内容 `alpha-v2` |
| `shutil.rmtree` 只读文件与 `onexc` | Windows 只读属性文件会导致默认 `rmtree` 失败；`onexc(func, path, exc_info)` 回调中恢复权限并重新调用 `func(path)` | 默认抛 `PermissionError`；`onexc` 回调执行 `os.chmod(path, stat.S_IWRITE)` 并重试后整个目录彻底删除，断言 `not ro_dir.exists()` 通过 |
| `rmtree` 缺失目录（`ignore_errors`） | 默认删除不存在的路径抛 `FileNotFoundError`；`ignore_errors=True` 时静默跳过不存在的目录 | 默认抛 `FileNotFoundError`；`ignore_errors=True` 对同一缺失路径无任何异常正常返回 |
| `shutil.move(src, dst)` 目标判定 | `dst` 是已存在目录时移入目录内；`dst` 是已存在文件路径时覆盖目标文件（Windows 实测）；返回值是移动后的最终路径字符串 | 传入已存在目录时文件移入内部且源文件消失；传入已存在文件 `dst_b.txt` 时该文件内容变成源文件内容（`content=AAA`）且源文件被移除 |

## 实战场景：写发布打包脚本收集构建产物并安全清理旧的只读临时目录


假设你在写一个 Python 打包/发布脚本：从 `build/` 目录把编译产物复制到发布目录 `dist_bundle/`，跳过 `*.log`、`*.tmp` 和缓存目录，允许 `dist_bundle/` 里已经放着一份上次附带的 `README.txt` 不被删掉（合并而不是清空重来），同时同名文件用最新构建覆盖。另外打包前还要清理一个旧的缓存目录，里面部分文件被解压工具设成了只读。

这里有四个要点直接决定脚本能不能一次跑对：
1. 用 `copytree(src, dst, dirs_exist_ok=True, ignore=...)`，而不是先 `rmtree(dst)` 再复制——先删再拷不仅多此一举，还会把你想保留的 `README.txt` 一起删掉；而且默认不加 `dirs_exist_ok=True` 时目录已存在会直接报错退出。
2. 清理只读目录时用 `rmtree(path, onexc=...)` 而不是 `ignore_errors=True`——`ignore_errors=True` 遇到只读文件会**把错误吞掉然后静默留下删不掉的文件**，你以为缓存清干净了，其实还在原地！只有 `onexc` 里 `chmod` 恢复可写权限再重试 `func(path)` 才能真正删干净。
3. 检查目标文件是否被覆盖时先确认 `dst` 语义：`shutil.move` 不像 `os.replace` 那样总是指向文件本身——`dst` 若是目录，结果会多出或进入一层子目录。
4. 记录返回值做日志或后续拼接时，注意 `copy2`/`copytree` 返回的对象类型与传入的 `dst` 一致（传 `Path` 返回 `Path`），不要混着和 `str` 做 `==` 比较。

下面基础脚本在沙盒中把以上场景完整跑了一遍并自动清理测试目录。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import shutil
import stat
from pathlib import Path

BASE = Path.cwd() / 'shutil_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

src = BASE / 'src'
(src / 'keep').mkdir(parents=True)
(src / 'nested' / 'deep').mkdir(parents=True)
(src / 'keep' / 'a.txt').write_bytes(b'alpha-content')
(src / 'keep' / 'b.log').write_bytes(b'log-a')
(src / 'keep' / 'c.py').write_bytes(b'print(1)\n')
(src / 'root.tmp').write_bytes(b'tmp-data')
(src / 'nested' / 'deep' / 'd.txt').write_bytes(b'delta')
fixed_ts_ns = 1700000000_123456700
os.utime(src / 'keep' / 'a.txt', ns=(fixed_ts_ns, fixed_ts_ns))

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. copy2 preserves content and mtime metadata and returns destination path string:
dst_file = BASE / 'copied_a.txt'
ret_copy2 = shutil.copy2(src / 'keep' / 'a.txt', dst_file)
out('copy2_copies_exact_bytes_and_preserves_source_mtime_ns_and_returns_Path_object',
    dst_file.read_bytes() == b'alpha-content' and os.stat(dst_file).st_mtime_ns == fixed_ts_ns and ret_copy2 == dst_file and isinstance(ret_copy2, Path))

# 2. copytree with ignore_patterns skips *.log and *.tmp and returns str root path:
dst_tree = BASE / 'tree1'
ret_ct = shutil.copytree(src, dst_tree, ignore=shutil.ignore_patterns('*.log', '*.tmp'))
out('copytree_ignore_patterns_excludes_log_and_tmp_and_returns_Path_root_path',
    not (dst_tree / 'keep' / 'b.log').exists() and not (dst_tree / 'root.tmp').exists()
    and (dst_tree / 'keep' / 'a.txt').read_bytes() == b'alpha-content'
    and (dst_tree / 'nested' / 'deep' / 'd.txt').read_bytes() == b'delta'
    and (dst_tree / 'keep' / 'c.py').exists() and ret_ct == dst_tree and isinstance(ret_ct, Path))

# 3. copytree onto existing non-empty dest: default raises FileExistsError; dirs_exist_ok=True merges and overwrites:
(dst_tree / 'pre_existing.txt').write_bytes(b'keep-me')
(src / 'keep' / 'a.txt').write_bytes(b'alpha-v2')
try:
    shutil.copytree(src, dst_tree)
    default_err = 'no_error'
except Exception as e:
    default_err = type(e).__name__
shutil.copytree(src, dst_tree, dirs_exist_ok=True, ignore=shutil.ignore_patterns('*.log', '*.tmp'))
out('copytree_without_dirs_exist_ok_on_existing_dir_error_type_then_merge_preserves_extra_and_overwrites',
    default_err == 'FileExistsError' and (dst_tree / 'pre_existing.txt').read_bytes() == b'keep-me'
    and (dst_tree / 'keep' / 'a.txt').read_bytes() == b'alpha-v2')

# 4. rmtree on directory with read-only file fails PermissionError by default on Windows, succeeds with onexc chmod retry:
ro_dir = BASE / 'ro_dir'
ro_dir.mkdir()
ro_file = ro_dir / 'locked_readonly.txt'
ro_file.write_bytes(b'ro')
os.chmod(ro_file, stat.S_IREAD)
try:
    shutil.rmtree(ro_dir)
    rmtree_plain = 'no_error'
except Exception as e:
    rmtree_plain = type(e).__name__
if not ro_file.exists():
    ro_dir.mkdir(exist_ok=True)
    ro_file.write_bytes(b'ro')
os.chmod(ro_file, stat.S_IREAD)

def onexc_handler(func, path, exc_info):
    os.chmod(path, stat.S_IWRITE)
    func(path)

shutil.rmtree(ro_dir, onexc=onexc_handler)
out('rmtree_readonly_file_default_error_type_and_onexc_chmod_retry_removes_dir_completely',
    rmtree_plain == 'PermissionError' and not ro_dir.exists())

# 5. rmtree on nonexistent dir: default raises FileNotFoundError, ignore_errors=True silently succeeds:
try:
    shutil.rmtree(BASE / 'never_existed_xyz')
    rmtree_missing = 'no_error'
except Exception as e:
    rmtree_missing = type(e).__name__
shutil.rmtree(BASE / 'never_existed_xyz', ignore_errors=True)
out('rmtree_missing_dir_default_error_type_and_ignore_errors_true_no_exception',
    rmtree_missing == 'FileNotFoundError')

# 6. shutil.which missing command returns None vs python found (print bool only, no paths):
out('shutil_which_known_python_found_and_missing_command_xyz_returns_None',
    shutil.which('python') is not None and shutil.which('nonexistent-cmd-abc-987654') is None)

shutil.rmtree(BASE, onexc=onexc_handler)
out('shutil_lab_cleanup_leaves_zero_test_directory_behind', not BASE.exists())
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
copy2_copies_exact_bytes_and_preserves_source_mtime_ns_and_returns_Path_object=true
copytree_ignore_patterns_excludes_log_and_tmp_and_returns_Path_root_path=true
copytree_without_dirs_exist_ok_on_existing_dir_error_type_then_merge_preserves_extra_and_overwrites=true
rmtree_readonly_file_default_error_type_and_onexc_chmod_retry_removes_dir_completely=true
rmtree_missing_dir_default_error_type_and_ignore_errors_true_no_exception=true
shutil_which_known_python_found_and_missing_command_xyz_returns_None=true
shutil_lab_cleanup_leaves_zero_test_directory_behind=true
```

![Python shutil 文件树复制与清理实测：ignore_patterns、dirs_exist_ok 合并、onexc 只读解锁与 move 语义 终端实测输出截图](/images/python-shutil-copytree-ignore-output.png)


基础输出 7 行全部为 `true`（最后一行确认测试目录已彻底清理干净）。

第 1 行 `copy2_copies_exact_bytes_and_preserves_source_mtime_ns_and_returns_Path_object=true` 对应两处细节验证：源文件被 `os.utime` 设为固定纳秒时间戳后，`copy2` 目标文件的 `st_mtime_ns` 精确等于该值（内容也一致）；同时传入 `Path` 对象时返回值 `ret == dst_file` 且 `isinstance(ret, Path)` 成立。如果传字符串 `dst` 则返回字符串——这也是为什么不要写死 `ret == str(dst)` 去断言的原因。

第 2 行 `copytree_ignore_patterns_excludes_log_and_tmp_and_returns_Path_root_path=true` 证明 `ignore_patterns('*.log', '*.tmp')` 只排除匹配项，不会误伤同名子目录外的嵌套文件 `nested/deep/d.txt`（忽略回调会对每个被访问的子目录分别调用，匹配当前目录下的名称列表）。

第 3 行 `copytree_without_dirs_exist_ok_on_existing_dir_error_type_then_merge_preserves_extra_and_overwrites=true` 一次性验证三件事：默认合并报错类型是 `FileExistsError`、开启 `dirs_exist_ok = True` 后目标预先放的额外文件 `pre_existing.txt` 保留、同名文件 `a.txt` 被新内容覆盖。

第 4、5 行对比 `rmtree` 的两种清理策略：`rmtree_readonly_file_default_error_type_and_onexc_chmod_retry_removes_dir_completely=true` 确认不带回调时只读文件抛 `PermissionError`，而带 `onexc`（改 `S_IWRITE` 再调用原函数）后目录真实消失；`rmtree_missing_dir_default_error_type_and_ignore_errors_true_no_exception=true` 确认 `ignore_errors = True` 只对「路径不存在」或错误静默不抛，但注意它同样会掩盖只读文件删除失败（见注意事项）。

最后 `shutil_which_known_python_found_and_missing_command_xyz_returns_None=true` 与 `shutil_lab_cleanup_leaves_zero_test_directory_behind=true` 确认可执行文件查找行为与测试目录零残留清理。


## 常见报错与排查对照


`shutil` 的报错信息通常很短（一个 `PermissionError` 或 `FileExistsError`），定位时要结合「目标当前是否存在、是文件还是目录、权限属性是什么」三点来看。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `shutil.copytree(src, dst)` 报 `FileExistsError: [WinError 183] 当文件已存在时，无法创建该文件` | 目标目录 `dst` 已经存在，而 `dirs_exist_ok` 默认为 `False` | 明确想要「合并进已有目录并覆盖同名文件」时加 `dirs_exist_ok=True`；想要「全新干净目录」时先确认 `dst` 内无重要数据再用 `rmtree` 清理后重拷，或用带随机后缀的新目录 |
| `shutil.rmtree` 报 `PermissionError: [WinError 5] 拒绝访问`，常见于 Windows 临时目录或解压缓存 | 目录内文件带只读属性（Windows 的 `FILE_ATTRIBUTE_READONLY`），`os.unlink` 对只读文件拒绝删除 | 使用 Python 3.12+ 的 `onexc` 回调（示例见核心代码），在回调里 `os.chmod(path, stat.S_IWRITE)` 后重新调用 `func(path)`；不要用 `ignore_errors=True` 把失败悄悄吞掉 |
| 执行 `shutil.move(a, b)` 后文件出现在 `b/a` 而不是预期的 `b` 文件名位置 | 参数 `b` 是一个**已经存在的目录**，`shutil.move` 按「移入目录」语义把源文件放进了 `b` 目录内部 | 如果目标是文件路径，确保该路径名尚未作为目录存在；或者先拼好最终目标完整文件路径再调用 `shutil.move(src, final_file_path)` |
| 执行 `shutil.move(src, dst_file)` 后原来的 `dst_file` 内容不见了，被源文件内容替换 | `dst` 是已存在的**文件**路径时，`shutil.move` 底层走 `os.rename`/覆盖逻辑直接替换目标文件 | 业务上不允许覆盖已有文件时，移动前先显式构造最终目标路径并检查 `Path(dst).exists()`（或使用独占创建模式先占位，再决定报错还是改名） |
| 调用 `shutil.copyfile(src, dst)` 报 `FileNotFoundError`，但源文件明明存在 | 报错里的「文件不存在」指的是**目标路径的父目录不存在**——`copyfile`/`copy2` 都不会自动创建目标父目录 | 复制单文件前先 `Path(dst).parent.mkdir(parents=True, exist_ok=True)`（`copytree` 则会自动创建目标根目录，两者行为不同） |
| 想限制复制/流拷贝大小，给 `shutil.copyfileobj(fsrc, fdst, length=...)` 传了小数值，结果还是拷完了整个文件 | `copyfileobj` 的 `length` 是**每次读写的缓冲区大小（块大小）**，不是「最多复制的字节数上限」 | 见进阶实测：`length=4` 只表示每次读 4 字节循环到 EOF，依然完整复制全部 16 字节且返回 `None`；如需限量复制请自己写循环按剩余字节数截取读取 |

## 进阶实测：`SameFileError`、`shutil.move` 覆盖文件实测、自定义 `ignore` 回调调用序列与 `copyfileobj` 块大小


进阶脚本进一步测试了单文件底层函数的边界异常、`shutil.move` 目标是目录与目标是文件时的精确返回值差异、自定义 `ignore` 回调收到的目录访问顺序，以及 `copyfileobj` 的 `length` 参数和 `copy2` 传入已存在目录时的行为。


```python
import io
import os
import shutil
import stat
from pathlib import Path

BASE = Path.cwd() / 'shutil_adv_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def onexc_handler(func, path, exc_info):
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except Exception:
        pass

# 1. copyfile raises SameFileError when src and dst are same path (checked via os.path.samefile):
f1 = BASE / 'same.txt'
f1.write_bytes(b'data')
try:
    shutil.copyfile(f1, f1)
    same_err = 'no_error'
except Exception as e:
    same_err = type(e).__name__
out('copyfile_same_source_and_destination_raises_SameFileError_exception_type', same_err)

# 2. copyfile does NOT create missing parent directories (raises FileNotFoundError):
try:
    shutil.copyfile(f1, BASE / 'no_such_parent' / 'sub' / 'out.txt')
    parent_err = 'no_error'
except Exception as e:
    parent_err = type(e).__name__
out('copyfile_into_nonexistent_parent_directory_error_type_no_auto_mkdir', parent_err)

# 3. shutil.move(src_file, existing_dir) moves file INSIDE dir and returns path inside dir:
mv_src = BASE / 'move_me.txt'
mv_src.write_bytes(b'moved-payload')
mv_dest_dir = BASE / 'existing_dest_dir'
mv_dest_dir.mkdir()
ret_move = shutil.move(str(mv_src), str(mv_dest_dir))
out('shutil_move_file_to_existing_directory_moves_inside_and_returns_inner_path_string',
    not mv_src.exists() and (mv_dest_dir / 'move_me.txt').read_bytes() == b'moved-payload'
    and Path(ret_move).name == 'move_me.txt' and Path(ret_move).parent.resolve() == mv_dest_dir.resolve())

# 4. shutil.move onto existing FILE path on Windows: record exact result or exception type:
src_a = BASE / 'src_a.txt'
src_b = BASE / 'dst_b.txt'
src_a.write_bytes(b'AAA')
src_b.write_bytes(b'BBB')
try:
    ret_over = shutil.move(str(src_a), str(src_b))
    move_over_res = 'ok:name=' + Path(ret_over).name + ':content=' + src_b.read_text(encoding='utf-8') + ':src_exists=' + str(src_a.exists()).lower()
except Exception as e:
    move_over_res = 'err:' + type(e).__name__
out('shutil_move_onto_existing_file_path_result_or_exception_recorded_value', move_over_res)

# 5. copytree custom ignore callable receives (directory, names_list) and returns list of names to exclude:
call_dirs = []
def custom_ignore(directory, names):
    call_dirs.append(Path(directory).name)
    return [n for n in names if n == 'skip_dir' or n.endswith('.tmp')]

csrc = BASE / 'csrc'
(csrc / 'skip_dir').mkdir(parents=True)
(csrc / 'keep_dir').mkdir(parents=True)
(csrc / 'skip_dir' / 'inner.txt').write_bytes(b'x')
(csrc / 'keep_dir' / 'ok.txt').write_bytes(b'y')
(csrc / 'a.tmp').write_bytes(b't')
(csrc / 'b.txt').write_bytes(b'b')
cdst = BASE / 'cdst'
shutil.copytree(csrc, cdst, ignore=custom_ignore)
out('copytree_custom_ignore_callable_skips_directories_and_files_via_names_list',
    not (cdst / 'skip_dir').exists() and not (cdst / 'a.tmp').exists()
    and (cdst / 'keep_dir' / 'ok.txt').exists() and (cdst / 'b.txt').exists() and call_dirs == ['csrc', 'keep_dir'])

# 6. copyfileobj length parameter is chunk BUFFER SIZE (not max byte cap) and returns None:
in_stream = io.BytesIO(b'0123456789ABCDEF')
out_stream = io.BytesIO()
ret_cfo = shutil.copyfileobj(in_stream, out_stream, length=4)
out('copyfileobj_length_is_chunk_buffer_size_not_max_bytes_cap_and_returns_None',
    ret_cfo is None and out_stream.getvalue() == b'0123456789ABCDEF')

# 7. copy2 to existing destination DIRECTORY path places file inside directory (like move):
d2_dir = BASE / 'copy2_dest_dir'
d2_dir.mkdir()
ret_c2_dir = shutil.copy2(str(f1), str(d2_dir))
out('copy2_when_dst_is_existing_dir_copies_file_inside_that_dir_and_returns_inner_path',
    (d2_dir / 'same.txt').read_bytes() == b'data' and Path(ret_c2_dir).name == 'same.txt')

shutil.rmtree(BASE, onexc=onexc_handler)
out('shutil_adv_lab_cleanup_removed_all_files_and_dirs', not BASE.exists())
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
copyfile_same_source_and_destination_raises_SameFileError_exception_type=SameFileError
copyfile_into_nonexistent_parent_directory_error_type_no_auto_mkdir=FileNotFoundError
shutil_move_file_to_existing_directory_moves_inside_and_returns_inner_path_string=true
shutil_move_onto_existing_file_path_result_or_exception_recorded_value=ok:name=dst_b.txt:content=AAA:src_exists=false
copytree_custom_ignore_callable_skips_directories_and_files_via_names_list=true
copyfileobj_length_is_chunk_buffer_size_not_max_bytes_cap_and_returns_None=true
copy2_when_dst_is_existing_dir_copies_file_inside_that_dir_and_returns_inner_path=true
shutil_adv_lab_cleanup_removed_all_files_and_dirs=true
```


前两条给出异常类型的精确字符串：`copyfile_same_source_and_destination_raises_SameFileError_exception_type=SameFileError` 说明源与目标指向同一文件时 `copyfile` 会提前检测 `os.path.samefile` 并抛 `shutil.SameFileError`（避免把自己截断成 0 字节！这是一个非常有用的自我保护机制——`copy2` 内部同样先调 `copyfile` 因此也受保护）；`copyfile_into_nonexistent_parent_directory_error_type_no_auto_mkdir=FileNotFoundError` 确认目标父目录不存在时报 `FileNotFoundError`。

第 3、4 行把 `shutil.move` 的双面性钉死：目标为已存在目录时 `shutil_move_file_to_existing_directory_moves_inside_and_returns_inner_path_string=true`（返回路径的文件名部分是被移动文件的文件名，父目录就是目标目录，源位置文件消失）；目标为已存在文件路径时 `shutil_move_onto_existing_file_path_result_or_exception_recorded_value=ok:name=dst_b.txt:content=AAA:src_exists=false`——返回 `dst_b.txt` 路径、目标内容变成源内容 `AAA`、源文件 `src_a.txt` 已不存在（被直接覆盖搬走）。

第 5 行 `copytree_custom_ignore_callable_skips_directories_and_files_via_names_list=true` 同时验证了返回列表形式的忽略回调有效、被忽略的 `skip_dir` **不会被继续递归访问**：自定义回调记录的访问目录 basename 列表精确等于 `['csrc', 'keep_dir']`——`skip_dir` 根本没进 `call_dirs`！这在大型仓库里忽略 `node_modules`、`.git` 时能省下大量无用的目录遍历 IO。

最后三行：`copyfileobj_length_is_chunk_buffer_size_not_max_bytes_cap_and_returns_None=true` 证明 `length = 4` 只是 4 字节块缓冲、完整复制全部 16 字节且函数返回 `None`；`copy2_when_dst_is_existing_dir_copies_file_inside_that_dir_and_returns_inner_path=true` 再次验证 `copy2` 和 `move` 一样支持目标传目录（复制到目录内并返回内部路径）；`shutil_adv_lab_cleanup_removed_all_files_and_dirs=true` 收尾零残留。


## 注意事项与适用边界

- `ignore_errors=True` 与 `onexc` 解决的是完全不同的问题：`ignore_errors=True` 会把所有错误（包括权限不足、文件被占用、只读文件删不掉）静默忽略并可能留下半删目录；生产清理缓存若必须删干净，请用 `onexc` 处理只读属性并对其他错误继续抛出或记录日志。
- `onexc` 参数是 Python 3.12 新增的 `rmtree` 回调形式（签名 `(func, path, exc_info)`），替代旧的 `onerror`（签名 `(func, path, exc_info)` 但参数语义细节不同）；若在 Python 3.8~3.11 老环境运行需改用 `onerror` 写法（Python 3.12+ 用 `onerror` 会触发弃用警告）。
- `shutil.copytree` 默认 `symlinks=False` 会把符号链接指向的目标内容复制过来（而不是复制链接本身），可能把符号链接指向的外部大目录也整个拷进来；需要保留链接本身或跳过链接时请显式设置 `symlinks=True` 或在 `ignore` 回调中排除链接项。
- `dirs_exist_ok=True` 只是「合并覆盖同名项」，**不会删除目标目录里多出来的旧文件**——如果源目录删了某个旧文件，目标里那份仍会残留；需要严格镜像同步（让目标与源完全一致）时，`shutil` 没有内置参数，请自行先对比文件清单删除多余项或使用 robocopy `/MIR`（但务必评估误删风险）。

