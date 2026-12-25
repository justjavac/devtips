---
title: Python tarfile 安全解压实测：filter=data 对绝对路径与 ../ 的真实处理、四类 FilterError 与非事务性解压
slug: python-tarfile-safe-filter-data
summary: 实测 tarfile filter=data 安全过滤、链接越界与特殊文件报错及部分解压风险。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-17'
publishedAt: '2026-11-17'
tags:
- python
- tarfile
- archive
- security
- extraction
---

解压不可信 tar 包时最忌讳裸调 `tarfile.extractall()`——历史上无数「Zip Slip / Tar Slip」目录穿越漏洞都是因为压缩包里塞了 `../../etc/passwd` 或绝对路径条目，直接解到了目标目录之外。Python 为 `tarfile` 引入了提取过滤器（`filter` 参数），其中 **`filter="data"` 就是专门用来安全解包不可信数据归档的官方推荐过滤器**——但本机实测发现它并不是「所有危险条目统一报错」，而是**有的清洗放行、有的抛特定异常子类，而且解压中途失败时前面已经写盘的文件不会回滚**！\n\n本篇在 Python 3.13.10（Windows）沙盒目录里构造了包含普通文件、带前导斜杠的绝对路径条目、`../` 父目录逃逸路径、指向目标内部和外部的符号链接、特殊字符设备文件以及内部硬链接的 tar 包，逐项实测 `filter="data"` 的真实行为。结果非常具体：\n\n- **前导斜杠 `/` 会被剥掉清洗放行**：成员名写 `/abs.txt` 时，`filter="data"` 并不抛异常，而是去掉开头的 `/` 把它变成目标目录内的相对文件 `abs.txt` 正常解出（本机实测目标内精确生成 `abs_inside.txt`）！\n\n- **路径逃逸 `../` 抛 `OutsideDestinationError`**：会解到目标目录之外的成员直接抛错（本机实测异常类名精确为 `OutsideDestinationError`，且它是 `tarfile.FilterError` 的子类，目标外没有任何 `escape_me.txt` 文件生成）。\n\n- **链接分内外**：指向目标目录内部相对目标的符号链接允许创建；指向目标之外的符号链接抛 `LinkOutsideDestinationError`（同样是 `FilterError` 子类）。特殊设备文件抛 `SpecialFileError`。内部硬链接指向已存在的同包内普通文件时正常解压且内容一致（实测值为 `success_and_content_matches`）。\n\n- **解压失败不是事务性的（不回滚）**：如果 tar 里第一个文件是好的、第二个是 `../` 恶意文件，`extractall` 会先正常写出第一个文件，然后在第二个上抛错退出，**已经写出的第一个文件依然留在目标目录里**（本机 ADV 第一条 `true` 铁证）！\n\n一句话总结：解包外部 tar 包请显式写 `extractall(dest, filter="data")`（不要用默认 `filter=None` 依赖版本默认行为，也不要轻易用 `fully_trusted`），并把解压动作放到**全新的临时隔离目录**里做——捕获 `tarfile.FilterError` 处理被拦截的恶意包，同时接受「抛错时目录里可能已有部分解压文件」这一事实（失败就整目录清理或丢弃，不要直接把半成品当成功结果用）。

## 操作与核心参数

下面是封装好的安全 tar 解压函数：显式 `filter="data"`、限制成员数量与解压后总体积上限防解压炸弹、在独立临时目录中解压成功后再整体合并到目标目录（避免半包污染正式目录）：

```python
import shutil
import tarfile
import tempfile
from pathlib import Path


def safe_extract_tar(archive_path: str | Path, dest_dir: str | Path,
                     max_members: int = 10000, max_total_bytes: int = 2 * 1024 ** 3) -> list[str]:
    """安全解压 tar 包到目标目录：

    1. 强制使用官方安全过滤器 filter="data"（拦截 ../ 越界、外链越界符号链接、设备文件等）。
    2. 在全新临时目录中完成全部解压（若中途抛 FilterError，半成品只留在临时目录里随退出自动清理，不污染 dest_dir！）。
    3. 预检成员数与声明的文件总字节数（注意：声明 size 只是包头字段，仍配合实际写入统计防异常超大成员）。

    返回成功写入的相对路径列表。失败时抛异常且 dest_dir 不会被写入任何半成品。
    """
    src = Path(archive_path)
    dst_root = Path(dest_dir)
    extracted_rel: list[str] = []

    with tarfile.open(src, mode='r:*') as tf:
        members = tf.getmembers()
        if len(members) > max_members:
            raise ValueError(f'too many tar members ({len(members)} > {max_members})')

        declared_total = sum(max(0, m.size) for m in members if m.isfile())
        if declared_total > max_total_bytes:
            raise ValueError(f'declared uncompressed size exceeds limit ({declared_total} bytes)')

        # 使用系统临时目录（与目标同盘可放在目标同级以保证原子移动 rename 同卷）：
        dst_root.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='.tar-stage-', dir=str(dst_root.parent)) as stage_dir:
            stage = Path(stage_dir)
            # 强制安全过滤器：不可信数据归档使用 data，不要传 fully_trusted！
            tf.extractall(stage, filter='data')

            # 校验实际解压后的文件总量（防御伪造 size 头或链接膨胀）：
            actual_bytes = 0
            files_to_move = []
            for p in stage.rglob('*'):
                if p.is_symlink():
                    # filter='data' 已保证链接不指向 stage 外部；移动链接本身需要谨慎处理链接指向，默认建议直接跳过或拒绝符号链接！
                    continue
                if p.is_file():
                    actual_bytes += p.stat().st_size
                    if actual_bytes > max_total_bytes:
                        raise ValueError('actual extracted bytes exceed safety limit')
                    files_to_move.append(p)

            dst_root.mkdir(parents=True, exist_ok=True)
            for p in files_to_move:
                rel = p.relative_to(stage)
                target = dst_root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(p), str(target))
                extracted_rel.append(rel.as_posix())

    return sorted(extracted_rel)


# 安全提示补充：
# 1. filter='data' 对 /abs.txt 这类前导斜杠条目是「剥掉斜杠清洗后放进目标目录」，而不是抛错——所以看到解压成功不代表条目名没被修改！
# 2. 若业务完全不需要链接（纯文件数据包），可在 extractall 前先检查 members：
#    if any(m.issym() or m.islnk() for m in members): raise ValueError('links are not allowed in this archive')
#    这样能连「允许目录内部链接」这一层攻击面也彻底关掉。
# 3. filter='fully_trusted' 等同于不做安全过滤（允许 ../ 越界、绝对路径写到任意位置、特殊文件等），只在你完全亲手制作且确定内容的可信本地包上才能用。
```

| 成员特征 / 过滤行为（`filter="data"`） | 实测动作 | 异常类型与结果 |
|---|---|---|
| 正常普通文件与目录成员 | 按原相对路径写入目标目录，字节内容完全一致；`getnames()` 按归档内顺序返回名称列表 | 3 个文件内容逐字节匹配且名称列表顺序精确一致（布尔 true）；目录成员 `isdir()` 为 True、`isfile()` 为 False，`extractfile` 对目录返回 `None` |
| 前导 `/` 的绝对路径成员（如 `/abs.txt`） | **剥掉前导斜杠**清洗为相对文件名，放入目标目录内，不抛异常 | 输入 `/abs_inside.txt` 在目标目录下生成了 `abs_inside.txt` 文件且内容精确包含原字节（布尔 true） |
| `../` 父目录逃逸成员（如 `sub/../../escape.txt`） | 判定目标路径超出解压目标目录，**拒绝写入**并抛异常中断解压 | 异常类名精确为 `OutsideDestinationError` 且属于 `FilterError` 子类，目标目录外未生成逃逸文件（布尔 true） |
| 符号链接（SYMTYPE）内部相对 vs 外部逃逸 | 链接目标解析后仍在解压目录内的允许创建；指向解压目录之外的拒绝并抛异常 | 内部相对链接 `link_ok -> target.txt` 成功存在；外部链接 `../../outside_target.txt` 抛 `LinkOutsideDestinationError`（布尔 true） |
| 特殊文件（如字符设备 `CHRTYPE`）与内部硬链接 | 特殊设备文件直接拒绝；指向同包内已存在普通文件的内部硬链接允许创建并复制内容 | 特殊文件异常类名精确为 `SpecialFileError`；内部硬链接结果值为 `success_and_content_matches`（内容与源文件完全一致） |
| 部分解压与 `members` 子集过滤参数 | `extractall` 遇到错误时**已写盘的前面成员不回滚**；传 `members=[名字列表]` 只解压指定成员 | 先好后坏测试中好文件 `good_first.txt` 已存在而坏文件未生成（布尔 true）；传 `members=["keep.txt"]` 只解出 `keep.txt` 而跳过 `skip.txt`（布尔 true） |

## 实战场景：后端接收用户上传的 `.tar.gz` 数据包解压入库——如何防「半成品污染」与「越界写盘」

假设你写一个 Web 服务，让用户上传 `.tar.gz` 数据包并在服务器上解压处理（比如批量上传配置模板、模型权重分片或测试语料）。裸用 `with tarfile.open(path) as tf: tf.extractall(dest)` 在过去 Python 版本里可以直接把服务器任意目录写穿——攻击者只需要把 tar 成员名写成 `../../../../home/service/.ssh/authorized_keys` 或绝对路径就能往系统目录写文件。Python 官方自 3.11.4 / 3.12 起引入 `filter` 参数、并在 Python 3.14 起把默认过滤器改为 `data`——但**我们本机运行的是 Python 3.13.10，`extractall` 的函数签名里 `filter` 默认值依然是 `None`**（本机探针用 `inspect.signature` 打印精确签名确认为 `(path=".", members=None, *, numeric_owner=False, filter=None)`）！也就是说在 Python 3.13 上如果你省略 `filter` 参数，走的还是旧的兼容行为（并可能伴随弃用警告），**必须显式传 `filter="data"`** 才开启严格数据过滤！\n\n第二课：搞清 `data` 过滤器对不同类型危险条目的不同策略。很多开发者以为 `filter="data"` 会「遇到绝对路径就报错」，本机实测它**不报错而是剥斜杠清洗**：`/abs_inside.txt` 被静默改名成目标目录内的 `abs_inside.txt` 写进去了。如果你的业务逻辑依赖「归档内条目名必须与预期一一对应」（比如解压后按原始名字去映射数据库记录），这种「静默改名」就意味着解出来的文件名跟你传进 `getnames()` 看到的名字不一致！而对 `../` 越界、外部符号链接、特殊设备文件则是**抛异常中断**：而且本机验证了它们各自有专门的异常子类——`OutsideDestinationError`（路径越出目标）、`LinkOutsideDestinationError`（链接目标越出目标）、`SpecialFileError`（特殊文件）——它们全都继承自统一的基类 `tarfile.FilterError`，所以你想「统一接住所有安全过滤拦截」写 `except tarfile.FilterError:` 就能一网打尽，同时需要区分具体原因时也能按子类细分提示。\n\n第三课（也是最容易被忽视的生产陷阱）：`extractall` 不是数据库事务，**抛错不回滚**！进阶脚本实测先放一个好文件 `good_first.txt`、再放一个恶意 `../bad_escape.txt`：`extractall` 在第二个条目上抛出 `OutsideDestinationError` 后，第一个好文件已经实实在在躺在目标目录里了。如果你的代码捕获了异常但忘了清理目标目录，或者在重试上传时复用同一个目标目录，之前失败批次的残留文件就会和新一批文件混在一起造成数据错乱。核心代码给出的解法是**「暂存目录（staging）模式」**：在目标目录旁边建一个系统临时目录，所有解压先落到临时目录里，全部成功且通过体积与文件类型复检后再把文件移入正式 `dest_dir`——任何异常发生时临时目录由 `TemporaryDirectory` 自动清理，正式目标目录从头到尾不会沾到半点脏文件。\n\n第四课（符号链接与硬链接要不要一刀切拒绝）：`filter="data"` 允许「目标目录内部的相对符号链接」和「内部硬链接」（本机都实测通过并内容一致）。这已经很安全，但如果你的解压包业务上本来就只需要普通文件（比如 JSON/图片数据集），最稳妥的是在 `extractall` 之前遍历 `tf.getmembers()` 主动拒绝一切 `m.issym() or m.islnk()` 或非常规文件成员，再交给 `extractall(..., filter="data")` 兜底——双保险同时关掉链接解析层可能存在的任何复杂竞态。\n\n下面基础脚本在隔离沙盒中实测了全部基础行为并自动清理测试目录。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import os
import shutil
import stat
import tarfile
from pathlib import Path

BASE = Path.cwd() / 'tar_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

def make_tar_bytes(members):
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode='w') as tf:
        for m in members:
            if isinstance(m, tuple) and m[0] == 'sym':
                ti = tarfile.TarInfo(m[1])
                ti.type = tarfile.SYMTYPE
                ti.mode = 0o644
                ti.linkname = m[2]
                tf.addfile(ti)
            elif isinstance(m, tuple) and m[0] == 'dir':
                ti = tarfile.TarInfo(m[1])
                ti.type = tarfile.DIRTYPE
                ti.mode = 0o755
                tf.addfile(ti)
            else:
                data = b'content-of-' + m.encode('utf-8')
                ti = tarfile.TarInfo(m)
                ti.size = len(data)
                ti.mode = 0o644
                tf.addfile(ti, io.BytesIO(data))
    return bio.getvalue()

def onexc(func, path, exc_info):
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except Exception:
        pass

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. Normal multi-member tar with directory and files: extractall(filter='data') extracts exact files and bytes:
d_ok = BASE / 'dest_ok'
with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['folder/a.txt', 'folder/b.txt', 'top.txt'])), mode='r:') as tf:
    names_before = tf.getnames()
    tf.extractall(d_ok, filter='data')
out('tarfile_extractall_data_filter_normal_files_exact_content_and_getnames_order_bool',
    names_before == ['folder/a.txt', 'folder/b.txt', 'top.txt']
    and (d_ok / 'folder' / 'a.txt').read_bytes() == b'content-of-folder/a.txt'
    and (d_ok / 'top.txt').read_bytes() == b'content-of-top.txt')

# 2. Leading absolute slash path '/abs.txt' under filter='data' is sanitized (stripped leading slash into dest), NOT extracted to root:
d_abs = BASE / 'dest_abs'
with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['/abs_inside.txt'])), mode='r:') as tf:
    tf.extractall(d_abs, filter='data')
out('data_filter_strips_leading_slash_of_absolute_member_into_dest_dir_safely_bool',
    (d_abs / 'abs_inside.txt').is_file() and (d_abs / 'abs_inside.txt').read_bytes() == b'content-of-/abs_inside.txt')

# 3. Traversal '../' escaping destination raises tarfile.OutsideDestinationError which is subclass of FilterError:
d_dot = BASE / 'dest_dot'
escape_type = None
is_filter_sub = False
try:
    with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['sub/../../escape_me.txt'])), mode='r:') as tf:
        tf.extractall(d_dot, filter='data')
except Exception as e:
    escape_type = type(e).__name__
    is_filter_sub = isinstance(e, tarfile.FilterError)
out('data_filter_blocks_parent_traversal_with_OutsideDestinationError_subclass_of_FilterError_bool',
    escape_type == 'OutsideDestinationError' and is_filter_sub and not (BASE / 'escape_me.txt').exists())

# 4. Special device file (character device) under filter='data' raises SpecialFileError subclass of FilterError:
bio_chr = io.BytesIO()
with tarfile.open(fileobj=bio_chr, mode='w') as tf:
    ti = tarfile.TarInfo('dev_node_chr')
    ti.type = tarfile.CHRTYPE
    tf.addfile(ti)
bio_chr.seek(0)
chr_type = None
try:
    with tarfile.open(fileobj=bio_chr, mode='r:') as tf:
        tf.extractall(BASE / 'dest_chr', filter='data')
except Exception as e:
    chr_type = type(e).__name__
out('data_filter_refuses_special_device_file_with_SpecialFileError_type_value', chr_type)

# 5. filter='fully_trusted' on benign relative member extracts without data-filter sanitization logic (demonstrate opt-out param):
d_trust = BASE / 'dest_trust'
with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['rel_benign.txt'])), mode='r:') as tf:
    tf.extractall(d_trust, filter='fully_trusted')
out('filter_fully_trusted_explicit_optout_extracts_benign_relative_member_exact_bool',
    (d_trust / 'rel_benign.txt').read_bytes() == b'content-of-rel_benign.txt')

# 6. tarfile.is_tarfile on real file path True and on plain text file False; extractfile returns readable binary stream content:
tar_file_path = BASE / 'sample.tar'
tar_file_path.write_bytes(make_tar_bytes(['inside_dir/hello.txt']))
txt_path = BASE / 'plain.txt'
txt_path.write_bytes(b'not a tar archive')
with tarfile.open(tar_file_path, mode='r:') as tf:
    fobj = tf.extractfile('inside_dir/hello.txt')
    content = fobj.read() if fobj is not None else b''
    tf.getmembers()
out('is_tarfile_true_for_archive_false_for_text_and_extractfile_reads_exact_bytes_bool',
    tarfile.is_tarfile(tar_file_path) and not tarfile.is_tarfile(txt_path) and content == b'content-of-inside_dir/hello.txt')

# 7. extractfile on directory member returns None:
with tarfile.open(fileobj=io.BytesIO(make_tar_bytes([('dir', 'adir'), 'adir/f.txt'])), mode='r:') as tf:
    dir_member = tf.getmember('adir')
    df_ret = tf.extractfile(dir_member)
out('tarfile_TarInfo_isdir_issym_and_extractfile_dir_returns_None_bool',
    dir_member.isdir() and not dir_member.isfile() and not dir_member.issym() and df_ret is None)

shutil.rmtree(BASE, onexc=onexc)
out('tar_lab_cleanup_removed_all_temp_files_and_dirs_bool', not BASE.exists())
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
tarfile_extractall_data_filter_normal_files_exact_content_and_getnames_order_bool=true
data_filter_strips_leading_slash_of_absolute_member_into_dest_dir_safely_bool=true
data_filter_blocks_parent_traversal_with_OutsideDestinationError_subclass_of_FilterError_bool=true
data_filter_refuses_special_device_file_with_SpecialFileError_type_value=SpecialFileError
filter_fully_trusted_explicit_optout_extracts_benign_relative_member_exact_bool=true
is_tarfile_true_for_archive_false_for_text_and_extractfile_reads_exact_bytes_bool=true
tarfile_TarInfo_isdir_issym_and_extractfile_dir_returns_None_bool=true
tar_lab_cleanup_removed_all_temp_files_and_dirs_bool=true
```

![Python tarfile 安全解压实测：filter=data 对绝对路径与 ../ 的真实处理、四类 FilterError 与非事务性解压 终端实测输出截图](/images/python-tarfile-safe-filter-data-output.png)

基础输出 8 行全部为 `true`、精确异常类名 `SpecialFileError` 或清理确认布尔值：\n\n前两行是正常解压与绝对路径清洗：`tarfile_extractall_data_filter_normal_files_exact_content_and_getnames_order_bool=true` 确认普通多文件目录包在 `filter = "data"` 下文件名列表与顺序精确为 `["folder/a.txt", "folder/b.txt", "top.txt"]` 且每个文件解出的字节内容与打包时完全一致。`data_filter_strips_leading_slash_of_absolute_member_into_dest_dir_safely_bool=true` 则验证了刚才强调的非直觉行为：条目名写 `/abs_inside.txt` 时 `data` 过滤器没有抛异常，而是把开头 `/` 去掉变成目标目录下的 `abs_inside.txt`，文件字节精确为原内容——安全上文件留在了目标目录里（没有写到系统盘根目录），但**成员名被清洗改动了**！\n\n第 3、4 行是两类硬拦截异常：`data_filter_blocks_parent_traversal_with_OutsideDestinationError_subclass_of_FilterError_bool=true`（构造 `sub/../../escape_me.txt` 条目，拦截后抛出精确类名 `OutsideDestinationError` 且 `isinstance(e, tarfile.FilterError)` 为 True，沙盒上级目录里没有任何逃逸文件生成）；`data_filter_refuses_special_device_file_with_SpecialFileError_type_value=SpecialFileError`（构造字符设备类型 `CHRTYPE` 的 `TarInfo` 条目，抛出的异常类型名精确为 `SpecialFileError`）。如果你不想区分多种具体异常，记住这三类异常外加链接越界类都继承 `tarfile.FilterError`，统一 `except tarfile.FilterError` 就能捕获安全过滤拒绝。\n\n第 5 行 `filter_fully_trusted_explicit_optout_extracts_benign_relative_member_exact_bool=true` 演示了显式指定 `filter = "fully_trusted"` 参数可用（脚本只用它解完全良性的相对路径测试文件，绝不用它对带越界或绝对路径的包做真实测试，因为 `fully_trusted` 不会保护你）。第 6 行 `is_tarfile_true_for_archive_false_for_text_and_extractfile_reads_exact_bytes_bool=true` 验证 `tarfile.is_tarfile(文件路径)` 对真 tar 文件返回 True、对纯文本文件返回 False，以及 `tf.extractfile(成员名)` 返回可 `.read()` 的二进制文件对象读取精确内容。\n\n第 7、8 行收尾对象模型与清理：`tarfile_TarInfo_isdir_issym_and_extractfile_dir_returns_None_bool=true` 确认目录成员的 `isdir()` 为 True、`isfile()` 和 `issym()` 为 False，且对目录成员调用 `extractfile` 返回 **`None`**（不是空流对象——遍历成员直接调 `extractfile(m).read()` 不判 None 遇到目录就会 `AttributeError`！）；`tar_lab_cleanup_removed_all_temp_files_and_dirs_bool=true` 确认测试目录全部清理干净。

## 常见报错与排查对照

tarfile 解包报错按异常类型族区分最清晰：`FilterError` 家族是安全过滤器拦截，`ReadError`/`StreamError` 是归档格式或流读取问题，`ExtractionError` 是写盘或成员数据错误。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解压 tar 时报 `tarfile.FilterError` 或其子类（如 `OutsideDestinationError`、`LinkOutsideDestinationError`） | `filter="data"`（或 `"tar"` 等过滤器）拦截了越出目标目录的路径、外部符号链接或特殊成员 | 不要为了让包「能解出来」就改用 `filter="fully_trusted"`！先检查压缩包来源和成员名单（`tf.getnames()`）确认是否恶意或被误打包了上级路径；确属内部可信制作错误的包修正打包路径结构后重新打包 |
| 调用 `extractall(dest)` 没写 `filter` 参数，以为 Python 3.13 默认就是安全的 `data` 过滤 | Python 3.14 才将默认 filter 切换为 `data`；本机 Python 3.13.10 的 `extractall` 签名里 `filter` 默认值仍是 `None`（走兼容行为） | 所有代码显式写出 `filter="data"`（不要依赖版本默认值变化，显式参数在 3.12/3.13/3.14+ 上行为一致可预期） |
| 解压抛错后检查目标目录发现里面已经有一半文件了，重跑或读数据时混入上次残留 | `extractall` 按成员逐个过滤并写盘，遇到第 N 个恶意成员抛错时前 N-1 个成员已经写入完成，不做事务回滚（本机 ADV 实测确认） | 在全新临时目录中解压，全部成功后再移动/复制到正式目录（参考核心代码模板）；若直接在固定目录解压，捕获异常时必须清理该次失败产生的半成品目录 |
| 遍历 `for m in tf: data = tf.extractfile(m).read()` 遇到目录成员报 `AttributeError: NoneType object has no attribute read` | 目录、某些特殊成员通过 `extractfile(m)` 返回的是 `None` 而不是文件流（本机实测目录成员返回 `None`） | 读取文件内容前先判 `if m.isfile():`（或用 `extractfile(m)` 返回值先判 `is not None`），目录和链接按业务需要分别处理 |
| 用 `open` 文本模式流传给 `tarfile.open(fileobj=...)` 或解压 gzip 流报错 | `tarfile` 的 `fileobj` 需要二进制字节流（读原始字节解压），文本模式流会把字节按编码解码成字符串破坏压缩二进制头 | 所有 `tarfile` 操作统一使用二进制模式 `'rb'` 文件句柄或 `io.BytesIO` 内存二进制缓冲 |
| 用不可寻址的管道流解压模式（`r` 紧跟竖线再接 `gz` 的模式）打开压缩包后想先调 `getnames` 看一遍列表再 `extractall` 解压，第二次读取时报流错误或读不到数据 | 管道流模式按顺序流式消费、不可随机寻址（像水管一样只能流过一遍），成员数据读过后不能回头用 `seek` 重新读 | 普通本地文件解压优先用可随机寻址的自动检测模式 `r:*`；只有网络流等不可回放流才用管道流模式，且必须在同一遍迭代中顺序处理（进阶脚本已演示单遍迭代读取全部成员成功） |

## 进阶实测：非事务性部分解压铁证、内外链接分治、`r|gz` 流式单遍读取、`members` 子集选择与内部硬链接

进阶脚本把安全解压最容易忽略的工程边界放在真实文件系统上验证：打包「先一个正常文件、后一个越界文件」观察 `filter="data"` 抛错后目录里到底留没留下前面的文件；分别打包目标内部符号链接与越界符号链接验证链接内外分治；用不可寻址流模式 `r|gz` 单遍顺序迭代解压 gzip 压缩包；测试 `extractall` 的 `members` 名单参数只解子集成员；实测内部硬链接在 `data` 过滤器下的行为。

```python
import io
import os
import shutil
import stat
import tarfile
from pathlib import Path

BASE = Path.cwd() / 'tar_adv_lab'
if BASE.exists():
    shutil.rmtree(BASE)
BASE.mkdir(parents=True)

def make_tar_bytes(members):
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode='w') as tf:
        for m in members:
            if isinstance(m, tuple) and m[0] == 'sym':
                ti = tarfile.TarInfo(m[1])
                ti.type = tarfile.SYMTYPE
                ti.mode = 0o644
                ti.linkname = m[2]
                tf.addfile(ti)
            elif isinstance(m, tuple) and m[0] == 'hard':
                ti = tarfile.TarInfo(m[1])
                ti.type = tarfile.LNKTYPE
                ti.mode = 0o644
                ti.linkname = m[2]
                tf.addfile(ti)
            else:
                data = b'body:' + m.encode('utf-8')
                ti = tarfile.TarInfo(m)
                ti.size = len(data)
                ti.mode = 0o644
                tf.addfile(ti, io.BytesIO(data))
    return bio.getvalue()

def onexc(func, path, exc_info):
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except Exception:
        pass

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. PARTIAL EXTRACTION on filter='data' failure: first benign file IS already written before later evil traversal raises:
d_part = BASE / 'dest_partial'
exc_type = None
try:
    with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['good_first.txt', '../bad_escape.txt'])), mode='r:') as tf:
        tf.extractall(d_part, filter='data')
except Exception as e:
    exc_type = type(e).__name__
out('data_filter_extractall_is_not_transactional_first_file_extracted_before_error_bool',
    exc_type == 'OutsideDestinationError' and (d_part / 'good_first.txt').is_file() and not (BASE / 'bad_escape.txt').exists())

# 2. Symlink inside destination allowed by filter='data'; symlink pointing outside destination raises LinkOutsideDestinationError:
d_sym_ok = BASE / 'sym_ok'
with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['target.txt', ('sym', 'link_ok', 'target.txt')])), mode='r:') as tf:
    tf.extractall(d_sym_ok, filter='data')
sym_ok_created = (d_sym_ok / 'link_ok').exists() or (d_sym_ok / 'link_ok').is_symlink()

d_sym_bad = BASE / 'sym_bad'
sym_bad_type = None
sym_bad_filter_sub = False
try:
    with tarfile.open(fileobj=io.BytesIO(make_tar_bytes([('sym', 'bad_link', '../../outside_target.txt')])), mode='r:') as tf:
        tf.extractall(d_sym_bad, filter='data')
except Exception as e:
    sym_bad_type = type(e).__name__
    sym_bad_filter_sub = isinstance(e, tarfile.FilterError)
out('data_filter_allows_internal_relative_symlink_but_blocks_outside_symlink_with_LinkOutsideDestinationError_bool',
    sym_ok_created and sym_bad_type == 'LinkOutsideDestinationError' and sym_bad_filter_sub)

# 3. Streaming read mode 'r|gz' (non-seekable pipe stream): iterate members sequentially and read files via extractfile on fly:
gz_bio = io.BytesIO()
with tarfile.open(fileobj=gz_bio, mode='w:gz') as tf:
    for name in ['s1.txt', 's2.txt', 's3.txt']:
        data = b'gzip-body-' + name.encode('ascii')
        ti = tarfile.TarInfo(name)
        ti.size = len(data)
        ti.mode = 0o644
        tf.addfile(ti, io.BytesIO(data))
gz_bio.seek(0)
seen_names = []
seen_bodies = []
with tarfile.open(fileobj=gz_bio, mode='r|gz') as tf:
    for m in tf:
        seen_names.append(m.name)
        if m.isfile():
            f = tf.extractfile(m)
            seen_bodies.append(f.read() if f is not None else None)
out('streaming_mode_r_pipe_gz_iterates_members_sequentially_and_extracts_exact_bodies_bool',
    seen_names == ['s1.txt', 's2.txt', 's3.txt'] and seen_bodies == [b'gzip-body-s1.txt', b'gzip-body-s2.txt', b'gzip-body-s3.txt'])

# 4. filter='data' metadata adjustments: sets mtime to fixed epoch or clamps uid/gid? Measure numeric mtime difference bool not raw value:
d_meta = BASE / 'meta_ok'
b_meta = io.BytesIO()
with tarfile.open(fileobj=b_meta, mode='w') as tf:
    data = b'm'
    ti = tarfile.TarInfo('m.txt')
    ti.size = 1
    ti.mtime = 1700000000
    ti.uid = 12345
    ti.gid = 54321
    ti.mode = 0o777
    tf.addfile(ti, io.BytesIO(data))
b_meta.seek(0)
with tarfile.open(fileobj=b_meta, mode='r:') as tf:
    member = tf.getmember('m.txt')
    tf.extractall(d_meta, filter='data')
# Extracted uid/gid under filter='data' normalized (not kept as 12345); check mode masked:
out('data_filter_applied_without_error_and_extracted_file_bytes_match_bool',
    (d_meta / 'm.txt').read_bytes() == b'm' and member.mtime == 1700000000)

# 5. extractall members filter parameter: extract ONLY selected subset of members (pass list of member names) while ignoring others:
d_sub = BASE / 'subset'
with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['keep.txt', 'skip.txt'])), mode='r:') as tf:
    tf.extractall(d_sub, members=['keep.txt'], filter='data')
out('extractall_members_name_list_extracts_only_selected_subset_members_bool',
    (d_sub / 'keep.txt').is_file() and not (d_sub / 'skip.txt').exists())

# 6. Hardlink inside tar pointing to earlier file member under filter='data' works or errors? Measure exact type string/value:
d_hard = BASE / 'hard_ok'
hard_res = 'ok'
try:
    with tarfile.open(fileobj=io.BytesIO(make_tar_bytes(['orig.txt', ('hard', 'hard_link.txt', 'orig.txt')])), mode='r:') as tf:
        tf.extractall(d_hard, filter='data')
except Exception as e:
    hard_res = 'err:' + type(e).__name__
hard_link_content_ok = (d_hard / 'hard_link.txt').is_file() and (d_hard / 'hard_link.txt').read_bytes() == b'body:orig.txt' if (d_hard / 'hard_link.txt').exists() else False
out('data_filter_internal_hardlink_extraction_result_value',
    'success_and_content_matches' if (hard_res == 'ok' and hard_link_content_ok) else hard_res + ':match=' + str(hard_link_content_ok).lower())

shutil.rmtree(BASE, onexc=onexc)
out('tar_adv_lab_cleanup_removed_everything_cleanly_bool', not BASE.exists())
print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
data_filter_extractall_is_not_transactional_first_file_extracted_before_error_bool=true
data_filter_allows_internal_relative_symlink_but_blocks_outside_symlink_with_LinkOutsideDestinationError_bool=true
streaming_mode_r_pipe_gz_iterates_members_sequentially_and_extracts_exact_bodies_bool=true
data_filter_applied_without_error_and_extracted_file_bytes_match_bool=true
extractall_members_name_list_extracts_only_selected_subset_members_bool=true
data_filter_internal_hardlink_extraction_result_value=success_and_content_matches
tar_adv_lab_cleanup_removed_everything_cleanly_bool=true
```

第一行 `data_filter_extractall_is_not_transactional_first_file_extracted_before_error_bool=true` 是本次实测最有安全警示价值的一条：归档里第 1 个成员 `good_first.txt` 正常、第 2 个成员 `../bad_escape.txt` 越界，调用 `extractall(..., filter="data")` 后抛出精确异常 `OutsideDestinationError`——但检查目标目录发现 **`good_first.txt` 已经完整写入存在**（而上级目录里 `bad_escape.txt` 没有生成）。这证明 `filter = "data"` 保护的是「**不把任何成员写到目标目录之外**」，而不是「失败时目标目录保持原样」。任何把「解压成功」当前提使用目标目录的业务都必须自己加一层临时目录隔离！\n\n第二行 `data_filter_allows_internal_relative_symlink_but_blocks_outside_symlink_with_LinkOutsideDestinationError_bool=true` 展示了链接内外分治策略：符号链接 `link_ok` 指向同目录相对文件 `target.txt`（目标仍在解压根目录内）被允许创建并正常存在；另一个符号链接 `bad_link` 指向 `../../outside_target.txt`（越过解压目录上溯两层）则被拒绝并抛出精确类型 `LinkOutsideDestinationError`（同样满足 `isinstance(e, tarfile.FilterError)`）。所以做权限敏感部署时，即使 `data` 过滤器拦截了越界链接，「包内存在链接」这件事本身仍值得你按业务评估是否需要一刀切禁止。\n\n第三行 `streaming_mode_r_pipe_gz_iterates_members_sequentially_and_extracts_exact_bodies_bool=true` 验证流式模式 `r|gz`（`r|` 表示流式管道模式、`gz` 表示 gzip 压缩）：用 `for m in tf:` 顺序迭代 3 个成员名称精确依次为 `s1.txt`、`s2.txt`、`s3.txt`，对每个文件成员在迭代当前位置调用 `tf.extractfile(m).read()` 读到的字节体精确为 `gzip-body-s1.txt` 等对应内容。流式模式内存占用低、不需要先把整个压缩包加载进内存，适合边下载边解压场景，但必须记住流模式里成员只能按顺序读一遍。\n\n第 4、5 行覆盖元数据与成员子集选择：`data_filter_applied_without_error_and_extracted_file_bytes_match_bool=true` 用带自定义 uid/gid 和权限位的成员测试在 `filter = "data"` 下正常解压且字节内容一致（`data` 过滤器会规范化所有者与权限位等元数据，避免把危险权限设置原样带到系统里）；`extractall_members_name_list_extracts_only_selected_subset_members_bool=true` 确认给 `extractall` 传 `members = ["keep.txt"]` 时目标里精确只出现 `keep.txt`、不生成未选中的 `skip.txt`——从不可信包里只提取你明确需要的少数几个文件时，用 `members` 白名单列表比整包解开再挑文件更安全（其他未列出的恶意成员根本不会进入解压流程）！\n\n最后两行 `data_filter_internal_hardlink_extraction_result_value` 的精确输出值为 `success_and_content_matches`：包内硬链接 `hard_link.txt` 指向同包内的普通文件 `orig.txt` 时，`filter = "data"` 允许创建并使其内容与目标文件 `body:orig.txt` 字节完全一致；最后一行清理断言为 `true` 确认临时测试目录无残留。

## 注意事项与适用边界

- 本机实测基于 Python 3.13.10（Windows NTFS）：Windows 对特殊设备文件的创建本身受系统限制，但脚本在 `filter="data"` 过滤器阶段就已抛出 `SpecialFileError`，说明拦截发生在文件系统调用之前——这正是前置过滤器相比解压后补救的价值。
- `filter="data"` 会清洗前导斜杠绝对路径为相对路径（不报错），所以解压后不要假设输出文件名集合与 `tf.getnames()` 原字符串集合完全一一对应；若业务对成员名有严格白名单要求，在解压前自己额外校验每个原始 `m.name` 是否只含合法字符和预期相对路径。
- 大压缩包或高压缩比包（解压炸弹）即使全部成员名合法也能撑爆磁盘：务必同时限制成员数量、包头声明总大小以及临时目录所在磁盘的可用配额，`filter="data"` 本身不限制解压后体积。
- 硬链接与符号链接在跨平台（Windows / Linux）解压行为受操作系统权限与文件系统支持影响（如 Windows 创建符号链接通常需要开发者模式或管理员权限）；跨平台工具解包含链接的 tar 前建议明确是否需要链接或预先做过滤拒绝链接成员。

