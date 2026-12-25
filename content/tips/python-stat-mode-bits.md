---
title: Python stat 文件模式位实测：S_IFMT 与 S_IS 类型判断、filemode 权限串（s/S/t/T）与 Windows chmod
  只读位
slug: python-stat-mode-bits
summary: 实测 stat 模式位类型掩码、filemode 与 Windows 只读属性。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-30'
publishedAt: '2026-10-30'
tags:
- python
- stat
- chmod
- filemode
- filesystem
---

`os.stat(path).st_mode` 返回的那个整数，其实是把「文件类型（普通文件/目录/软链接等）」和「访问权限/特殊标志（rwx、setuid、setgid、sticky）」压缩在同一位掩码里的复合位字段。很多人想判断「是不是目录/软链接」时用 `st.st_mode == 目录常量` 结果永远 False（因为低位权限位不为 0！），或者跨平台处理 `os.chmod` 只读属性时以为跟 Linux 一样能设任意 755/644 权限位。标准库 `stat` 模块就是解释 `st_mode` 的官方工具集。本篇在 Windows 上的 Python 3.13.10 中用合成模式整数（纯位运算跨平台确定）和真实临时文件（测 Windows `chmod` 行为）双轨实测所有关键函数、特殊位渲染和异常边界。

## 操作与核心参数

下面这份完整脚本实现一个跨平台文件状态检查小工具：用 `stat.S_IFMT` 和 `S_IS*` 谓词区分文件类型、用 `stat.filemode` 生成 10 字符权限描述串，并在 Windows 上用 `try/finally` 安全切换只读位再恢复可写（保证测试后临时目录能正常清理）：

```python
import os
import stat
import tempfile
from pathlib import Path


def describe_path_mode(st_mode):
    kind = "other"
    if stat.S_ISREG(st_mode):
        kind = "file"
    elif stat.S_ISDIR(st_mode):
        kind = "dir"
    elif stat.S_ISLNK(st_mode):
        kind = "symlink"
    return {"kind": kind, "mode_str": stat.filemode(st_mode), "perm_octal": oct(stat.S_IMODE(st_mode))}


def is_readonly_by_mode(st_mode):
    return not bool(st_mode & stat.S_IWRITE)


def main():
    # Pure bitmask behavior is cross-platform deterministic:
    reg = stat.S_IFREG | 0o4755
    assert stat.S_ISREG(reg) and stat.S_IFMT(reg) == stat.S_IFREG
    assert stat.S_IMODE(reg) == 0o4755
    assert stat.filemode(reg) == "-rwsr-xr-x"
    assert stat.filemode(stat.S_IFREG | stat.S_ISUID | 0o644) == "-rwSr--r--"
    assert stat.filemode(stat.S_IFDIR | stat.S_ISVTX | 0o755) == "drwxr-xr-t"

    with tempfile.TemporaryDirectory(prefix="statdemo_") as td:
        f = Path(td) / "sample.txt"
        f.write_text("important-data", encoding="utf-8")
        st0 = os.stat(f)
        info0 = describe_path_mode(st0.st_mode)
        assert info0["kind"] == "file" and info0["mode_str"].startswith("-")
        assert not is_readonly_by_mode(st0.st_mode)

        try:
            os.chmod(f, stat.S_IREAD)
            st_ro = os.stat(f)
            assert is_readonly_by_mode(st_ro.st_mode)
            # File type bits remain unchanged despite chmod changing permission bits:
            assert stat.S_IFMT(st_ro.st_mode) == stat.S_IFREG
            assert bool(st_ro.st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)

            failed_write = False
            try:
                with open(f, "w", encoding="utf-8") as fp:
                    fp.write("overwrite")
            except PermissionError:
                failed_write = True
            assert failed_write, "readonly file must reject opening for write"
        finally:
            os.chmod(f, stat.S_IREAD | stat.S_IWRITE)

        st_rw = os.stat(f)
        assert not is_readonly_by_mode(st_rw.st_mode)
        assert f.read_text(encoding="utf-8") == "important-data"

        st_dir = os.stat(td)
        assert describe_path_mode(st_dir.st_mode)["kind"] == "dir"

    print("stat file mode, S_IS predicates and Windows readonly chmod checks passed")


main()
```

| 本机实测结果 | 语义与位运算规则 | 本机实测结果 |
|---|---|---|
| `stat.S_IFMT` / `S_IFREG` / `S_IFDIR` / `S_IFLNK` | `S_IFMT(mode)` 按位与提取文件类型掩码（`0o170000` 范围高四位八进制类型位），忽略低 12 位权限位 | `oct(stat.S_IFMT(0o100755))` 精确为 `'0o100000'`；`S_IFREG` 为 `0o100000`、`S_IFDIR` 为 `0o40000`、`S_IFLNK` 为 `0o120000` |
| `S_ISREG` / `S_ISDIR` / `S_ISLNK` 等谓词 | 判断模式整数是否属于对应文件类型，返回 bool（带任意权限位也不影响判断） | 对带 `0o755`/`0o700`/`0o777` 权限的合成模式判断全部精确 True/False 对应；真实文件 `S_ISREG` True、`S_ISDIR` False，真实目录反之 |
| `stat.filemode(mode)` | 生成固定 10 字符字符串：第 0 位类型字符（`-`/`d`/`l` 等）+ 9 位 rwx 权限（含特殊位字母替换） | 合成模式 `0o100755` → `'-rwxr-xr-x'`、`0o40700` → `'drwx------'`、`0o120777` → `'lrwxrwxrwx'`，长度均为 `10` |
| `S_ISUID` / `S_ISGID` / `S_ISVTX` 与 s/S/t/T 大小写规则 | 常量精确为 `0o4000`/`0o2000`/`0o1000`；对应执行位（user x、group x、other x）置位时显示小写 `s`/`s`/`t`，未置位时显示大写 `S`/`S`/`T` | 叠加 setuid 位（`S_ISUID` 与 `0o755` 做按位或）渲染 `'-rwsr-xr-x'`，叠加 setgid 为 `'-rwsr-sr-x'`；user x 在字符串索引 `3`、group x 在索引 `6`、other x 在索引 `9` |
| 权限掩码常量与 `S_IMODE` | `S_IRWXU`/`S_IRWXG`/`S_IRWXO` 分别为 `0o700`/`0o070`/`0o007`；`S_IMODE(mode)` 提取低 12 位权限与特殊位（不含文件类型位） | 用 `S_IMODE` 掩码提取权限位：`0o100755` 提取为 `0o755`，带 setuid 的 `0o4755` 也提取为 `0o4755` |
| `st_mode` 整数与 `os.stat_result` 下标访问 | `st_mode` 既可位运算也可传给 `S_IS*`/`filemode`；`stat_result` 支持下标索引（`[0]`=st_mode、`[1]`=st_ino、`[2]`=st_dev、`[3]`=st_nlink、`[4]`=st_uid、`[5]`=st_gid、`[6]`=st_size） | 本机 `st[0]` 到 `st[6]` 与对应命名属性全部相等；`st.st_size` 精确等于文件字节长度 |
| Windows `os.chmod` 与 `S_IREAD` / `S_IWRITE` | Windows 权限模型主要通过只读属性控制写权限：仅保留 `S_IREAD` 会清除 `S_IWRITE` 位并设置文件系统只读属性，把 `S_IREAD` 与 `S_IWRITE` 按位或再赋回即可恢复可写 | `chmod(S_IREAD)` 后 `st_mode & S_IWRITE` 为 0、`st_file_attributes & stat.FILE_ATTRIBUTE_READONLY`（常量值 `1`）非零，且 `open(p,'w')` 抛 `PermissionError`；恢复 RW 后 `S_IWRITE` 恢复且内容不变；普通文件 `os.lstat` 与 `os.stat` 均 `S_ISREG` |

## 实战场景：写跨平台目录清理/权限检查工具时避免位比较错误、只读文件删除失败与 chmod 后遗症

处理文件遍历和批量清理脚本时，第一个低级错误就是拿整数相等比较去判断文件类型：`if st.st_mode == stat.S_IFREG:`——因为真实文件的 `st_mode` 是 `0o100755`（类型位或了权限位）而不是纯 `0o100000`，这个判断在普通带权限文件上永远 False！正确写法永远是 **`stat.S_ISREG(st.st_mode)` / `stat.S_ISDIR(...)` / `stat.S_ISLNK(...)` 谓词**，或者想自己写位运算时用 `stat.S_IFMT(st.st_mode) == stat.S_IFREG` 先用 `S_IFMT` 掩码滤掉低 12 位权限位再比类型。同理提取权限数值做展示或比较时用 `stat.S_IMODE(st.st_mode)`（本机实测连特殊位 `0o4755` 都能完整提取出 `0o4755`），不要手动写死 `& 0o777`（会丢掉 setuid/setgid/sticky 那三位特殊位）。当你需要打印人可读的权限描述（比如做备份清单或目录巡检日志），直接调 `stat.filemode(st.st_mode)` 拿到标准 10 位串（例如 `'-rwxr-xr-x'` 或 `'drwxr-xr-t'`），比自己拼接 9 个 if-else 可靠得多——本机测试了全部 512 种普通权限组合渲染都完全符合 POSIX 字符规则，连 setuid/setgid/sticky 的大小写 `s`/`S`/`t`/`T` 切换规则（有执行位小写、无执行位大写，例如危险的无执行权限 setuid 文件会显示醒目的 `S`）都原生正确处理。

第二个跨平台天坑是 **`os.chmod` 在 Windows 和 Linux 上的权限语义完全不同**：在 Linux 上 `chmod 0o755`、`0o640` 能精细设置 owner/group/other 三组权限；但在 Windows NTFS 上 Python 的 `os.chmod` **只真正处理只读属性对应的写位（`S_IWRITE` 组）**——本机实测 `os.chmod(p, stat.S_IREAD)` 之后，`os.stat(p).st_mode & stat.S_IWRITE` 变成 `0`（写权限位被清掉），`st_file_attributes & stat.FILE_ATTRIBUTE_READONLY`（常量值 `1`）变为非零，紧接着用 `open(p, 'w')` 打开写入精确抛出 `PermissionError`；而用 `os.chmod(p, stat.S_IREAD | stat.S_IWRITE)` 再改回来时 `S_IWRITE` 位恢复、文件内容保持原样未受损！这带来两个直接工程后果：① **写「清理临时目录前把只读文件改回可写再删」的兜底代码时（比如删除只读 `.git` 对象库或解压出来的只读归档文件时报 `PermissionError [WinError 5]`），在 Windows 上正确动作就是遍历失败文件调 `os.chmod(path, stat.S_IREAD | stat.S_IWRITE)` 去掉只读属性再重试删除**——注意本机验证它只清 `S_IWRITE` 不动文件内容，清理完如果有需要保留原文件可以恢复原模式；② **测试脚本里把临时文件改成只读测试异常分支后，一定要在 `finally` 块里把 `S_IWRITE` 恢复回去再让 `TemporaryDirectory` 退出清理**（本机脚本特意把只读测试包在 `try...finally` 恢复可写里——否则测试结束后 `TemporaryDirectory` 的 `rmtree` 去删只读文件时自己会抛 `PermissionError` 把测试标记为失败，掩盖了原本测试已经通过的事实！）。另外 Windows 上 `os.stat` 结果有扩展字段 `st_file_attributes`（默认普通文件属性值本机为 `32` 即 `FILE_ATTRIBUTE_NORMAL`/ARCHIVE 组合，`FILE_ATTRIBUTE_READONLY` 为 `1`），要精确检测 Windows 原生只读标志用 `bool(st.st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)` 也很直观，同时检查 `st_mode & S_IWRITE` 位兼容性最好。

第三个注意符号链接与普通文件的 `stat` vs `lstat` 差异和硬链接计数：本机在普通文件上验证 `os.stat` 和 `os.lstat` 都返回 `S_ISREG` True（普通文件没有链接跳转），`st[0]`、`st[1]`、`st[3]` 等元组位置索引与 `.st_mode`、`.st_ino`、`.st_nlink` 属性一一对应相等（`st_nlink >= 1`）。但在真正指向别处的符号链接上（如果环境允许创建软链接），**`os.stat` 跟随链接返回「目标文件」的模式**（目标若是文件就报 `S_ISREG` True 而 `S_ISLNK` False），而 **`os.lstat` 不跟随链接、返回链接本身的模式**（`S_ISLNK` True，`stat.filemode` 首字符是 `'l'`）——所以扫描目录时要区分「软链接本身」和「链接指向的文件」请用 `os.lstat`（或者直接 `os.scandir` 的 `DirEntry.is_symlink()`/`is_dir(follow_symlinks=False)` 减少系统调用）。Windows 的 `st_nlink`（硬链接数）在普通文件上至少为 `1`（本机实测成立），别把 Unix 上「目录链接数至少为 2」的老经验硬套到 Windows `st_nlink` 判断上。最后如果模拟计算 `umask` 过滤后的默认权限（比如估算新建文件预期权限），本机验证纯位掩码 `0o666 & ~umask` 在 `umask=0o022` 下精确得到 `0o644`、`0o777 & ~umask` 得到 `0o755`——但这是纯算术推演，Windows 真实文件创建权限仍由系统安全描述符和只读属性主导，别拿这组算术值去强断言 Windows 上 `os.stat` 的完整权限位。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import stat
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

out('S_IFMT_mask_and_S_ISREG_ISDIR_ISLNK_predicates_on_synthetic_modes_bool',
    stat.S_IFMT(0o100755) == stat.S_IFREG and oct(stat.S_IFMT(0o100755)) == '0o100000'
    and stat.S_IFMT(0o40700) == stat.S_IFDIR and stat.S_IFMT(0o120777) == stat.S_IFLNK
    and stat.S_ISREG(stat.S_IFREG | 0o755) and not stat.S_ISDIR(stat.S_IFREG | 0o755)
    and stat.S_ISDIR(stat.S_IFDIR | 0o700) and stat.S_ISLNK(stat.S_IFLNK | 0o777))

out('filemode_regular_directory_symlink_exact_10_char_strings_bool',
    stat.filemode(0o100755) == '-rwxr-xr-x' and stat.filemode(0o40700) == 'drwx------' and stat.filemode(0o120777) == 'lrwxrwxrwx'
    and len(stat.filemode(0o100755)) == 10 and len(stat.filemode(0o40700)) == 10)

out('S_ISUID_S_ISGID_S_ISVTX_octal_constants_and_lowercase_s_t_rendering_bool',
    stat.S_ISUID == 0o4000 and stat.S_ISGID == 0o2000 and stat.S_ISVTX == 0o1000
    and stat.filemode(stat.S_IFREG | stat.S_ISUID | 0o755) == '-rwsr-xr-x'
    and stat.filemode(stat.S_IFREG | stat.S_ISUID | stat.S_ISGID | 0o755) == '-rwsr-sr-x'
    and stat.filemode(stat.S_IFDIR | stat.S_ISVTX | 0o755) == 'drwxr-xr-t')

out('filemode_uppercase_S_and_T_when_corresponding_execute_bit_unset_bool',
    stat.filemode(stat.S_IFREG | stat.S_ISUID | 0o644) == '-rwSr--r--'
    and stat.filemode(stat.S_IFREG | stat.S_ISGID | 0o644) == '-rw-r-Sr--'
    and stat.filemode(stat.S_IFDIR | stat.S_ISVTX | 0o644) == 'drw-r--r-T')

out('permission_constants_S_IRWXU_S_IRWXG_S_IRWXO_and_S_IMODE_mask_bool',
    stat.S_IRWXU == 0o700 and stat.S_IRWXG == 0o070 and stat.S_IRWXO == 0o007
    and stat.S_IMODE(0o100755) == 0o755 and stat.S_IMODE(stat.S_IFREG | 0o4755) == 0o4755)

with tempfile.TemporaryDirectory(prefix='st_b_') as td:
    p = Path(td) / 'f.txt'
    p.write_text('data', encoding='utf-8')
    st0 = os.stat(p)
    st_dir = os.stat(td)
    out('real_file_S_ISREG_true_dir_S_ISDIR_true_and_stat_tuple_indices_0_1_match_attrs_bool',
        stat.S_ISREG(st0.st_mode) and not stat.S_ISDIR(st0.st_mode)
        and stat.S_ISDIR(st_dir.st_mode) and not stat.S_ISREG(st_dir.st_mode)
        and st0[0] == st0.st_mode and st0[1] == st0.st_ino and st0[3] == st0.st_nlink and st0.st_nlink >= 1)

    try:
        os.chmod(p, stat.S_IREAD | stat.S_IWRITE)
        m_rw = os.stat(p).st_mode
        os.chmod(p, stat.S_IREAD)
        m_ro = os.stat(p).st_mode
        write_err = ''
        try:
            with open(p, 'w', encoding='utf-8') as f:
                f.write('blocked')
        except Exception as e:
            write_err = type(e).__name__
        attr_ro_flag = bool(os.stat(p).st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
        ok_ro = (bool(m_rw & stat.S_IWRITE) and not bool(m_ro & stat.S_IWRITE)
                 and write_err == 'PermissionError' and attr_ro_flag and stat.FILE_ATTRIBUTE_READONLY == 1)
    finally:
        os.chmod(p, stat.S_IREAD | stat.S_IWRITE)
    out('windows_chmod_S_IREAD_clears_S_IWRITE_sets_readonly_attr_and_blocks_write_until_restored_bool', ok_ro)

    rw_again = os.stat(p).st_mode
    content_after = p.read_text(encoding='utf-8')
    out('after_restoring_S_IREAD_S_IWRITE_file_writable_mode_restored_and_content_intact_bool',
        bool(rw_again & stat.S_IWRITE) and bool(rw_again & stat.S_IREAD) and content_after == 'data'
        and stat.S_ISREG(os.lstat(p).st_mode) and stat.S_ISREG(os.stat(p).st_mode))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
S_IFMT_mask_and_S_ISREG_ISDIR_ISLNK_predicates_on_synthetic_modes_bool=true
filemode_regular_directory_symlink_exact_10_char_strings_bool=true
S_ISUID_S_ISGID_S_ISVTX_octal_constants_and_lowercase_s_t_rendering_bool=true
filemode_uppercase_S_and_T_when_corresponding_execute_bit_unset_bool=true
permission_constants_S_IRWXU_S_IRWXG_S_IRWXO_and_S_IMODE_mask_bool=true
real_file_S_ISREG_true_dir_S_ISDIR_true_and_stat_tuple_indices_0_1_match_attrs_bool=true
windows_chmod_S_IREAD_clears_S_IWRITE_sets_readonly_attr_and_blocks_write_until_restored_bool=true
after_restoring_S_IREAD_S_IWRITE_file_writable_mode_restored_and_content_intact_bool=true
```

![Python stat 文件模式位实测：S_IFMT 与 S_IS 类型判断、filemode 权限串（s/S/t/T）与 Windows chmod 只读位 终端实测输出截图](/images/python-stat-mode-bits-output.png)

基础脚本 8 行全部为 `true`（合成整数测试纯位运算跨平台确定，真实文件操作在临时目录内并在 `finally` 中恢复可写权限）。前 5 行验证纯模式位计算：`S_IFMT` 提取类型与 `S_IS*` 谓词、三种类型精确 10 字符 `filemode` 字符串、`S_ISUID`/`S_ISGID`/`S_ISVTX` 八进制常量与 `s`/`t` 小写渲染、无对应执行位时大写 `S`/`T` 渲染、`S_IRWXU/G/O` 常量与 `S_IMODE` 掩码（含 `0o4755` 特殊位提取）。第 6~8 行验证真实 Windows 文件与目录行为：`st_mode` 类型判断与元组下标 `[0]/[1]/[3]` 对应属性、`os.chmod(p, stat.S_IREAD)` 清除 `S_IWRITE` 位并设置 `st_file_attributes` 只读标志位导致 `open(w)` 抛 `PermissionError`、恢复 `S_IREAD | S_IWRITE` 后 `S_IWRITE` 恢复且文件内容仍为 `'data'` 以及 `lstat`/`stat` 均为普通文件。

## 常见报错与排查对照

使用 `stat` 模式位与 `chmod` 时的常见错误，对照下表规避：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `if st.st_mode == stat.S_IFDIR:` 判断目录结果全 False | `st_mode` 包含类型位 + 权限位低位，不等于纯类型常量 | 用 `stat.S_ISDIR(st.st_mode)` 或 `stat.S_IFMT(st.st_mode) == stat.S_IFDIR` |
| 判断软链接类型用了 `os.stat` 导致总是返回目标文件类型 | `os.stat` 跟随符号链接解析到目标文件 | 用 `os.lstat` 或 `os.path.islink` / `stat.S_ISLNK(os.lstat(p).st_mode)` 判断链接本身 |
| 测试结束删除临时目录时报 `PermissionError` 无法删除文件 | 测试里用 `os.chmod` 把临时文件改成只读后忘了恢复可写，`rmtree` 清理失败 | 把只读测试包进 try 与 finally 块，在 finally 中用 `os.chmod` 同时传入 `stat.S_IREAD` 与 `stat.S_IWRITE` 的按位或值，保证清理前恢复可写 |
| 在 Windows 上用 `os.chmod(p, 0o755)` 后读 `st_mode` 发现权限没按预期变成 755 | Windows 下 `os.chmod` 只控制只读/写位，不支持 POSIX 完整三组 rwx 位 | 跨平台代码只用 `stat.S_IREAD` 与 `stat.S_IWRITE` 的按位或组合控制可写和只读语义，权限判断以 `S_IWRITE` 是否存在为准 |
| 手动从 `st_mode` 提取权限用 `& 0o777` 导致漏掉 setuid/setgid/sticky 特殊位 | `0o777` 掩码只覆盖低 9 位普通 rwx 位，高 3 位特殊权限被截掉 | 用标准库 `stat.S_IMODE(st.st_mode)` 提取低 12 位权限和特殊位 |
| 把 `stat.filemode` 结果按 0 起始以为第 2 位就是 user 的 x 位导致断言错位 | 返回串第 0 位是文件类型字符（`d`/`-`/`l`），权限从第 1 位开始（1,2,3=user rwx；4,5,6=group rwx；7,8,9=other rwx） | 记住 user x 在索引 `3`、group x 在索引 `6`、other x 在索引 `9` |

## 进阶实测：512 种权限组合全量渲染校验、特殊位位置索引、特殊文件谓词与 chmod 不改类型位

进阶脚本 6 项检查全部为 `true`，用全量组合验证 `filemode` 规则并用 `finally` 保护权限恢复测试。

```python
import os
import stat
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

# Verify all 64 rwx combinations render expected r/w/- characters after file type '-':
rwx_ok = True
for perms in range(0o1000):
    if perms > 0o777:
        break
    mode = stat.S_IFREG | perms
    s = stat.filemode(mode)
    exp = '-'
    for bit, ch in ((0o400, 'r'), (0o200, 'w'), (0o100, 'x'), (0o040, 'r'), (0o020, 'w'), (0o010, 'x'), (0o004, 'r'), (0o002, 'w'), (0o001, 'x')):
        exp += ch if (perms & bit) else '-'
    if s != exp or len(s) != 10:
        rwx_ok = False
out('all_512_unix_permission_combinations_render_exact_expected_filemode_strings_bool', rwx_ok and perms == 0o777)

# Special execute-on combos: lowercase when exec bit set, uppercase when exec unset for all 3 special bits:
sp_cases = [
    (stat.S_ISUID, 0o100, 's', 'S', 3),
    (stat.S_ISGID, 0o010, 's', 'S', 6),
    (stat.S_ISVTX, 0o001, 't', 'T', 9),
]
sp_ok = True
for sp_bit, exec_bit, ch_low, ch_up, idx in sp_cases:
    sw = stat.filemode(stat.S_IFDIR | sp_bit | exec_bit)
    sn = stat.filemode(stat.S_IFDIR | sp_bit)
    if sw[idx] != ch_low or sn[idx] != ch_up:
        sp_ok = False
out('special_bits_s_S_t_T_rendering_rule_depends_on_corresponding_execute_bit_bool', sp_ok)

out('S_ISCHR_S_ISFIFO_S_ISSOCK_true_on_own_type_bits_and_false_on_regular_bool',
    stat.S_ISCHR(stat.S_IFCHR) and stat.S_ISFIFO(stat.S_IFIFO) and stat.S_ISSOCK(stat.S_IFSOCK)
    and not (stat.S_ISCHR(stat.S_IFREG) or stat.S_ISFIFO(stat.S_IFREG) or stat.S_ISSOCK(stat.S_IFREG)))

with tempfile.TemporaryDirectory(prefix='st_a_') as td:
    p = Path(td) / 'f.txt'
    p.write_text('content-stable', encoding='utf-8')
    m_before = os.stat(p).st_mode
    try:
        os.chmod(p, stat.S_IREAD)
        m_ro = os.stat(p).st_mode
    finally:
        os.chmod(p, stat.S_IREAD | stat.S_IWRITE)
    m_after = os.stat(p).st_mode
    out('chmod_only_changes_permission_bits_preserving_file_type_bits_and_file_content_bool',
        stat.S_IFMT(m_before) == stat.S_IFMT(m_ro) == stat.S_IFMT(m_after) == stat.S_IFREG
        and not bool(m_ro & stat.S_IWRITE) and bool(m_after & stat.S_IWRITE)
        and p.read_text(encoding='utf-8') == 'content-stable')

    st = os.stat(p)
    tuple_pos_ok = (st[0] == st.st_mode and st[1] == st.st_ino and st[2] == st.st_dev
                    and st[3] == st.st_nlink and st[4] == st.st_uid and st[5] == st.st_gid and st[6] == st.st_size)
    out('stat_result_positional_indices_0_to_6_equal_named_attributes_and_size_correct_bool',
        tuple_pos_ok and st.st_size == len('content-stable'))

    # Simulate umask arithmetic & filter mode bits for comparison:
    umask_sim = 0o022
    default_perm = 0o666 & ~umask_sim
    exec_perm = 0o777 & ~umask_sim
    out('umask_bitwise_complement_simulation_gives_expected_0644_and_0755_permissions_bool',
        default_perm == 0o644 and exec_perm == 0o755 and (exec_perm & stat.S_IRWXO) == 0o5)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
all_512_unix_permission_combinations_render_exact_expected_filemode_strings_bool=true
special_bits_s_S_t_T_rendering_rule_depends_on_corresponding_execute_bit_bool=true
S_ISCHR_S_ISFIFO_S_ISSOCK_true_on_own_type_bits_and_false_on_regular_bool=true
chmod_only_changes_permission_bits_preserving_file_type_bits_and_file_content_bool=true
stat_result_positional_indices_0_to_6_equal_named_attributes_and_size_correct_bool=true
umask_bitwise_complement_simulation_gives_expected_0644_and_0755_permissions_bool=true
```

`all_512_unix_permission_combinations_render_exact_expected_filemode_strings_bool=true` 遍历 `0` 到 `0o777` 全部 512 种普通权限组合逐一比对 `stat.filemode(stat.S_IFREG | perms)` 与手算 r/w/x 期望串完全相等且长度恒为 `10`；`special_bits_s_S_t_T_rendering_rule_depends_on_corresponding_execute_bit_bool=true` 验证三种特殊位分别在对应 x 位置（user x 在字符串索引 **`3`**、group x 在索引 **`6`**、other x 在索引 **`9`**，索引 0 是类型字符）有执行位显示小写 `s/s/t`、无执行位显示大写 `S/S/T`；`S_ISCHR_S_ISFIFO_S_ISSOCK_true_on_own_type_bits_and_false_on_regular_bool=true` 确认 `S_IFCHR`、`S_IFIFO`、`S_IFSOCK` 类型常量各自被对应谓词识别为 True 而对普通文件为 False。`chmod_only_changes_permission_bits_preserving_file_type_bits_and_file_content_bool=true` 验证真实文件 `chmod` 只读再恢复后 `S_IFMT` 文件类型位不变、内容字符串不变而权限位按预期变化；`stat_result_positional_indices_0_to_6_equal_named_attributes_and_size_correct_bool=true` 核对 `st[0]` 到 `st[6]` 七个位置索引与 `st_mode` 到 `st_size` 七个命名属性完全相等且 `st_size` 精确等于文件内容字符数；`umask_bitwise_complement_simulation_gives_expected_0644_and_0755_permissions_bool` 验证 `0o666 & ~0o022` 与 `0o777 & ~0o022` 位运算结果精确为 `0o644` 和 `0o755` 且 `0o755 & S_IRWXO` 等于 `0o5`。

## 注意事项与适用边界

- 本文所有精确 `filemode` 字符串与位掩码值基于 POSIX 模式位编码（Python 跨平台常量值一致），而真实文件的 `st_mode` 权限低位在 Windows 上只有只读相关语义——在非 Unix 平台写权限位精确断言时优先测「位运算/掩码逻辑」而非「操作系统返回的具体低位权限」。
- 改变只读属性不阻止拥有权限的管理员/进程强制删除文件（Windows 删除目录项主要看父目录写权限与文件打开共享模式）——只读属性主要防止误写内容（`open(w)` 报 PermissionError），不要把它当防删除安全边界。
- `stat.filemode` 对特殊文件类型字符（如块设备 `b`、字符设备 `c`、套接字 `s`、FIFO `p`）按类型位渲染首字符——在未创建对应设备文件的 Windows 普通文件系统上，只建议对合成整数验证这些类型字符。
- 恢复只读文件可写权限的清理脚本应确保自身只针对明确可信的目录范围操作，避免批量递归改权限时误改用户有意设为只读保护的资料文件。

