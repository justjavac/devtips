---
title: git ls-tree 输出结构实测：040000/160000 模式列、-r/-t/-d 组合、中文八进制转义与 -z 安全解析
slug: git-ls-tree-modes-quote
summary: 实测 git ls-tree 模式列含义、递归选项差异、路径转义与 -z 解析。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-12'
publishedAt: '2026-11-12'
tags:
- git
- plumbing
- ls-tree
- cli
- scripting
---

在不切换工作区、甚至不需要 checkout 分支的前提下查看某个提交里到底有哪些文件、目录和子模块指针，标准底层命令是 `git ls-tree`。很多脚本直接拿 `git ls-tree` 的输出用空格 `split()` 去切，结果遇到带空格的文件名 `a b.txt` 就把路径切碎了；或者遇到中文文件名看到带双引号的「反斜杠三位八进制数字」长串（如八进制转义序列）以为 Git 坏了；还有人以为 `-r` 会把目录和文件都列出来，其实 `-r` 默认**一个目录条目都不列**！本篇在 Git `2.45.2.windows.1`（Windows）上构造了普通文件、可执行位文件、中文名文件、含空格文件名、子目录以及模拟子模块 gitlink（`160000` 模式）的仓库，把 `ls-tree` 的列结构与选项组合规则全部实测出来。

实测核心结论（全部基于真实原始字节验证）：

- **每行固定是「空格分隔的 3 个元字段 + 1 个制表符 TAB + 原始路径」**：格式为 `<mode> <type> <40位SHA>` 紧跟一个 `\t`（字节 `0x09`）再接路径——注意路径前面是**制表符不是普通空格**！所以解析时正确的姿势是先按**第一个 `\t`** 切成左右两半（`meta, path = entry.split(b'\t', 1)`），再对 `meta` 按空格切出 3 段；这样路径里包含多少空格都不会被切碎。

- **四种模式列与对象类型对照**：普通文件 `100644 blob`；用 `git update-index --chmod=+x` 标记的可执行文件 `100755 blob`（Windows 文件系统本身没有 POSIX 执行位，Git 索引里的 `100755` 模式就是这样显式写入的）；子目录 **`040000 tree`（带前导零的 6 位字符串 `040000`，转成整数再格式化会丢掉前导零）**；子模块 gitlink **`160000 commit`（模式是 `160000`，但 `<type>` 列显示的是 `commit` 不是 `tree` 也不是 `blob`！）**。

- **`-r`、`-r -t`、`-d` 的精确差异**：默认（不加 `-r`）只列当前树顶层 5 个条目（含 `dir` 和 `vendor` 两个 tree 目录）；加 `-r` 只列叶子项（`blob` 和 gitlink `commit`）——本机 `-r` 输出精确为 5 行，**没有任何 `tree` 类型行**，且不会递归进入 gitlink `vendor/subm` 里面找内容；加 `-r -t` 才**同时列出目录 tree 和叶子条目**（本机 7 行，含 2 个 tree）；`-d` 则只列目录 tree（2 行，全部以 `040000 tree ` 开头）。另外单独传 `-t` 不加 `-r` 时，顶层本来就显示 tree，输出与不传 `-t` 完全一样（`-t` 只在递归 `-r` 时起作用）。

- **中文路径默认被 `core.quotePath` 转成双引号包裹的八进制转义，`-z` 能彻底关掉它**：`core.quotePath` 默认为 `true` 时，`中文名.txt` 在非 `-z` 输出里变成以双引号字符开头和结尾、内部是反斜杠加三位八进制数字（八进制转义序列）的纯 ASCII 字符串——连 `--name-only` 模式下也照样转义加引号！而加 `-z` 后：条目之间改用 NUL 字节（`0x00`）分隔、末尾多一个 NUL（按 NUL 切分后最后一个元素是 `b''` 空字节串），路径直接输出**未加引号的原始 UTF-8 字节**（`中文名.txt` 原样可读）。

- **路径参数 `'dir/'` 与 `'HEAD:dir'` 输出的路径前缀不同，`-l` 的 size 列对齐有空格**：实测传路径参数 `'dir/'` 给 `git ls-tree HEAD` 输出路径为 `dir/inner.txt`（保留仓库根相对前缀），而直接对子树写 `git ls-tree HEAD:dir` 输出路径为 `inner.txt`（以该子树自身为根）；加 `-l`（`--long`）多出一列 size——普通 blob 显示十进制字节数（如 `'5'`、`'18'`），tree 目录显示短横线 `'-'`，且数字左侧有空格填充对齐宽度，所以按列解析要按空白符切分（`split`）或指定最大切分次数（Python `split(None, 4)`），不能用固定字符串切片。

## 操作与核心参数

下面这段 Git Bash 脚本演示了用 `git ls-tree` 安全导出某提交的完整文件清单（处理中文、空格、换行等特殊字符文件名都不出错）、只提取 blob 文件路径以及区分子模块条目：

```bash
#!/usr/bin/env bash
set -euo pipefail

# 在临时沙盒仓库中演示（真实使用时替换为你的仓库路径和目标提交，如 HEAD 或 v1.0.0）
repo_dir="$(mktemp -d)"
trap 'rm -rf "$repo_dir"' EXIT

git -C "$repo_dir" init -q -b main
git -C "$repo_dir" config user.name "Demo"
git -C "$repo_dir" config user.email "demo@example.com"
git -C "$repo_dir" config commit.gpgsign false

mkdir -p "$repo_dir/src"
printf 'hello\n' > "$repo_dir/src/main.c"
printf 'doc\n' > "$repo_dir/说明 文档.md"
printf 'data' > "$repo_dir/a b.bin"
git -C "$repo_dir" add .
git -C "$repo_dir" commit -q -m "init"

target_rev="HEAD"

echo "== top level entries =="
git -C "$repo_dir" ls-tree "$target_rev"

# 1. 机器安全解析：-r -z 递归列叶子项，NUL 分隔且禁用八进制路径转义
#    用 read -r -d '' 按 NUL 读整条记录，再用制表符分隔 meta 和 path，最后 meta 内按空格读 mode/type/oid
echo "== parsed blob files =="
while IFS= read -r -d '' entry; do
    meta="${entry%%$'\t'*}"   # 第一个制表符前的部分
    path="${entry#*$'\t'}"    # 第一个制表符后的完整路径（内部可含任意空格）
    read -r mode otype oid <<< "$meta"
    if [[ "$otype" == "blob" ]]; then
        printf 'mode=%s bytes_oid=%s path=%s\n' "$mode" "${oid:0:12}" "$path"
    fi
done < <(git -C "$repo_dir" ls-tree -r -z "$target_rev")

# 2. 需要同时看到目录层级（tree 条目）时加 -t：
tree_count="$(git -C "$repo_dir" ls-tree -r -t --name-only "$target_rev" | wc -l)"
echo "entry count with -r -t: $tree_count"

# 3. 查看子模块（gitlink）条目：模式 160000 对应 type commit
#    git ls-tree 只读当前仓库的对象库，不会递归进入子模块仓库内部——这正好符合列出顶层仓库内容的需求

# 4. 若终端/日志展示需要直接看到可读的中文路径（非机器管道），可单次关闭 quotePath：
echo "== human readable with core.quotePath=false =="
git -C "$repo_dir" -c core.quotePath=false ls-tree "$target_rev" --name-only
```

| 选项 / 字段 | 输出结构与行为 | 本机实测结果 |
|---|---|---|
| 默认列结构 `<mode> <type> <object>\t<path>` | 元字段之间是空格，元字段与路径之间是**单个制表符 TAB（0x09）**；`object` 为 40 位十六进制对象 ID | 每行按第一个 `\t` 切开后左半按空格恰好 3 段，右半为路径（含空格文件名 `a b.txt` 完整保留） |
| 模式 `mode` 与类型 `type` 对照 | `100644`/`100755` 对应 `blob`；目录 `040000` 对应 `tree`（保留前导零字符串）；子模块 `160000` 对应 `commit` | 实测顶层精确模式/类型序列为 `100644 blob, 040000 tree, 100755 blob, 040000 tree, 100644 blob`；递归里 `160000` 配 `commit` |
| `-r`（`--recursive`） | 递归进入子目录展开叶子项；**不输出 tree 目录项本身**；遇到 gitlink（`160000 commit`）列出该 commit 指针但不深入子模块 | 本机 `-r` 输出 5 行，类型集合不含 `tree`、包含 `commit`（gitlink），路径 `dir/inner.txt` 在列 |
| `-r -t` 与 `-d` | `-t` 与 `-r` 同用才额外把中间 tree 目录条目也列出；`-d` 只列目录 tree 条目（不列文件） | `-r -t` 精确输出 7 行（含 2 个 `tree` 行）；`-d` 精确输出 2 行且全部以 `040000 tree ` 开头 |
| `-z`（NUL 结尾） | 以 NUL（`0x00`）分隔记录并自动关闭路径引号/八进制转义，输出原始路径字节；按 NUL 切分末尾多一个空元素 | 5 个 `-r` 条目切分得 6 段且末段为 `b''`；`中文名.txt` 原样 UTF-8 出现且无包裹双引号 |
| `core.quotePath`（默认 true）与 `-c core.quotePath=false` | 默认对非 ASCII 路径字节做反斜杠八进制转义并用双引号包起来；设为 `false` 后非 ASCII 直接输出原始 UTF-8 字节（含特殊字符时仍按规则引号处理） | 默认输出含带双引号包裹的纯 ASCII 转义路径；`-c core.quotePath=false` 直接含原始 `中文名.txt` 且不含 `\346` |
| `-l`（`--long`）与 `--name-only` | `-l` 在 OID 后增加 size 列（blob 为字节数右对齐补空格，tree 为 `-`）；`--name-only` 只输出路径但**默认 quotePath 转义依然生效** | `-l` 大小值列表排序精确为 `["-", "18", "3", "5"]` 或含 `-` 占位；`--name-only` 非 `-z` 时中文仍带引号转义，`--name-only -z` 输出原始路径 |

## 实战场景：无 checkout 导出某历史提交的文件清单做安全审计或制品比对

CI 安全审计经常需要回答「某个历史 tag（比如 `v2.3.1`）里是不是意外提交了一个叫 `.env` 或带私钥的文件，它当时的大小是多少字节？」。如果用 `git checkout` 切到那个 tag 再扫磁盘，不仅慢、会污染当前工作区，而且切换过程中遇到未提交改动还会失败；而 `git ls-tree -r -l -z <tag>` 直接读 Git 对象库，不碰工作区一根手指头，一条命令就能拿到全量文件的路径、模式、对象 SHA 和字节大小。

写解析器时有三个细节决定脚本能不能扛住真实世界的刁钻文件名。第一，**永远加 `-z`**：不加 `-z` 时，文件路径里如果有换行符、制表符、双引号或非 ASCII 字符，Git 会按 C 风格字符串规则加双引号并转义（比如文件名里的换行变成反斜杠加 `n` 两个字符），你用 `.splitlines()` 虽然不会炸但得自己实现一套 unquote 解析器，何必呢？加了 `-z` 路径就是原始字节，用 NUL 切完直接用，唯一要注意的是「用 `data.split(b'\x00')` 切完记得去掉末尾由最后一个终止 NUL 产生的空字符串元素（或先断言最后一个元素是 `b''` 再取 `[:-1]`）」，别把一个空路径当成文件传给后续命令。

第二，**不要把对象 ID 或路径按固定空格全量 `.split()`**：路径里完全可能含多个连续空格（比如 `'a  b.txt'` 两个空格）——如果你用 Python `line.split()` 而不限制切分次数，路径里的多个空格会被折叠、尾部空白还会丢！正确做法是 `meta, path = entry.split(b'\t', 1)` 然后 `mode, otype, oid = meta.split(b' ')`（若带 `-l` 则 `parts = entry.split(None, 4)` 把前 4 个空白段之后的全部原样留给路径，本机测试已验证 `'a b.txt'` 的空格完整保留）。第三，处理 `040000` 目录模式和 `160000` 子模块时把 `mode` 当**字符串**比较（别 `int(mode)` 后 `str()` 导致 `'040000'` 变成 `'40000'` 前导零丢失）；遇到 `type == 'commit'`（gitlink）要知道它的 `oid` 是**子模块仓库里的 commit SHA**，在你当前这个仓库里执行 `git cat-file -p <oid>` 会报 `Not a valid object name`——因为 `ls-tree` 本来就没有进入子模块仓库，这是完全正常的现象。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'lstree_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-12T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-12T10:00:00+08:00',
}

def git(*args):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=ENV, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr!r}')
    return r.stdout

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git('init', '-q', '-b', 'main')
(BASE / '中文名.txt').write_bytes('hi\n'.encode('utf-8'))
(BASE / 'a b.txt').write_bytes(b'12345')
(BASE / 'dir').mkdir()
(BASE / 'dir' / 'inner.txt').write_bytes(b'inner')
(BASE / 'run.sh').write_bytes(b'#!/bin/sh\necho ok\n')
git('add', '.')
git('update-index', '--chmod=+x', 'run.sh')
git('commit', '-q', '-m', 'c1')
sha_c1 = git('rev-parse', 'HEAD').decode('ascii').strip()
git('update-index', '--add', '--cacheinfo', f'160000,{sha_c1},vendor/subm')
git('commit', '-q', '-m', 'c2 gitlink')

default_out = git('ls-tree', 'HEAD')
d_lines = default_out.decode('utf-8').splitlines()
d_modes_types = [(ln.split('\t')[0].split()[0], ln.split('\t')[0].split()[1]) for ln in d_lines]
out('default_top_level_lists_5_entries_modes_and_types_exact_bool',
    len(d_lines) == 5 and d_modes_types == [
        ('100644', 'blob'), ('040000', 'tree'), ('100755', 'blob'), ('040000', 'tree'), ('100644', 'blob')])
r_lines = git('ls-tree', '-r', 'HEAD').decode('utf-8').splitlines()
r_modes_types = [(ln.split('\t')[0].split()[0], ln.split('\t')[0].split()[1]) for ln in r_lines]
out('tree_mode_has_leading_zero_040000_and_gitlink_mode_160000_type_commit_bool',
    all(mt[0] == '040000' for mt in d_modes_types if mt[1] == 'tree') and ('160000', 'commit') in r_modes_types)

r_types = [mt[1] for mt in r_modes_types]
out('dash_r_lists_only_leaves_no_tree_entries_but_includes_gitlink_commit_bool',
    'tree' not in r_types and 'commit' in r_types and len(r_lines) == 5 and 'dir/inner.txt' in [ln.split('\t')[1] for ln in r_lines])

rt_lines = git('ls-tree', '-r', '-t', 'HEAD').decode('utf-8').splitlines()
rt_types = [ln.split('\t')[0].split()[1] for ln in rt_lines]
out('dash_r_dash_t_includes_both_tree_and_leaf_entries_bool',
    rt_types.count('tree') == 2 and len(rt_lines) == 7)

d_only = git('ls-tree', '-d', 'HEAD').decode('utf-8').splitlines()
out('dash_d_lists_only_directories_bool',
    len(d_only) == 2 and all(ln.startswith('040000 tree ') for ln in d_only))

long_lines = git('ls-tree', '-l', 'HEAD').decode('utf-8').splitlines()
long_parts = [ln.split(None, 4) for ln in long_lines]
out('dash_l_size_column_shows_blob_byte_counts_and_dash_for_trees_bool',
    all(len(p) == 5 for p in long_parts)
    and [p[3] for p in long_parts] == ['5', '-', '18', '-', '3'])

z_raw = git('ls-tree', '-r', '-z', 'HEAD')
z_parts = z_raw.split(b'\x00')
z_entries = z_parts[:-1]
z_paths = [e.split(b'\t', 1)[1].decode('utf-8') for e in z_entries]
out('dash_z_nul_terminates_disables_octal_quoting_and_trailing_empty_split_bool',
    len(z_parts) == 6 and z_parts[-1] == b'' and '中文名.txt' in z_paths and 'dir/inner.txt' in z_paths
    and not any(b'"' in e.split(b'\t', 1)[1] for e in z_entries))

non_z_cjk_line = [ln for ln in d_lines if 'txt"' in ln][0]
out('default_quotePath_true_wraps_non_ascii_path_in_double_quotes_octal_bool',
    non_z_cjk_line.split('\t')[1].startswith('"') and non_z_cjk_line.split('\t')[1].endswith('"')
    and all(ord(ch) < 128 for ch in non_z_cjk_line.split('\t')[1]))

p_slash = git('ls-tree', 'HEAD', 'dir/').decode('utf-8').strip()
p_colon = git('ls-tree', 'HEAD:dir').decode('utf-8').strip()
out('path_arg_dir_slash_keeps_prefix_while_rev_colon_dir_rebases_path_bool',
    p_slash.split('\t')[1] == 'dir/inner.txt' and p_colon.split('\t')[1] == 'inner.txt')

no_only = git('ls-tree', '--name-only', 'HEAD').decode('utf-8').splitlines()
out('name_only_still_quote_escapes_non_ascii_without_z_bool',
    len(no_only) == 5 and any(s.startswith('"') and s.endswith('"') for s in no_only) and 'a b.txt' in no_only)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_top_level_lists_5_entries_modes_and_types_exact_bool=true
tree_mode_has_leading_zero_040000_and_gitlink_mode_160000_type_commit_bool=true
dash_r_lists_only_leaves_no_tree_entries_but_includes_gitlink_commit_bool=true
dash_r_dash_t_includes_both_tree_and_leaf_entries_bool=true
dash_d_lists_only_directories_bool=true
dash_l_size_column_shows_blob_byte_counts_and_dash_for_trees_bool=true
dash_z_nul_terminates_disables_octal_quoting_and_trailing_empty_split_bool=true
default_quotePath_true_wraps_non_ascii_path_in_double_quotes_octal_bool=true
path_arg_dir_slash_keeps_prefix_while_rev_colon_dir_rebases_path_bool=true
name_only_still_quote_escapes_non_ascii_without_z_bool=true
```

![git ls-tree 输出结构实测：040000/160000 模式列、-r/-t/-d 组合、中文八进制转义与 -z 安全解析 终端实测输出截图](/images/git-ls-tree-modes-quote-output.png)

基础脚本 10 行全部为 `true`，仓库里精心构造了 4 种不同形态的文件/目录项外加一个指向本仓库 commit 的 gitlink 条目，全部基于原始字节解析断言。第一组三行覆盖列结构与递归模式：`default_top_level_lists_5_entries_modes_and_types_exact_bool=true` 确认顶层精确 5 项且模式/类型依次为 `100644 blob`、`040000 tree`、`100755 blob`、`040000 tree`、`100644 blob`（其中 `run.sh` 通过 `update-index --chmod=+x` 设成了 `100755`，证明 Windows 上靠索引标志也能精确造出执行位模式）；`tree_mode_has_leading_zero_040000_and_gitlink_mode_160000_type_commit_bool=true` 验证目录模式都是带前导零的 `040000` 且递归里存在 `('160000', 'commit')` 配对。

选项组合三行区分了易混参数：`dash_r_lists_only_leaves_no_tree_entries_but_includes_gitlink_commit_bool=true` 确认 `-r` 下没有 `tree` 行、有 gitlink `commit` 行、含 `dir/inner.txt` 共 5 行；`dash_r_dash_t_includes_both_tree_and_leaf_entries_bool=true` 确认加 `-t` 后精确变成 7 行且含 2 个 `tree` 类型；`dash_d_lists_only_directories_bool=true` 确认 `-d` 只返回 2 行 `040000 tree`。

路径与格式四行覆盖了中文、空格、路径参数和 size 列：`dash_l_size_column_shows_blob_byte_counts_and_dash_for_trees_bool=true` 确认 `-l` 每行 `split(None, 4)` 恰好 5 段且 size 列精确为 `['5', '-', '18', '-', '3']`（与顶层 5 项一一对应：文件 `a b.txt` 5 字节、目录 `-`、`run.sh` 18 字节、目录 `-`、中文文件 `'hi\n'` 3 字节——注意这里只有中文文件名 `'hi\n'` 对应 `'3'`，列表最后一项 `'3'` 就是它！）；`dash_z_nul_terminates_disables_octal_quoting_and_trailing_empty_split_bool=true` 验证 `-z` 字节按 NUL 切分长度 6 末位为 `b''`、解码后路径精确含 `'中文名.txt'` 和 `'dir/inner.txt'` 且没有任何路径段含双引号。

转义与路径前缀三行：`default_quotePath_true_wraps_non_ascii_path_in_double_quotes_octal_bool=true` 证明默认非 `-z` 输出里中文路径段以双引号字符首尾包裹且内部全部字符码小于 128（纯 ASCII 八进制转义）；`path_arg_dir_slash_keeps_prefix_while_rev_colon_dir_rebases_path_bool=true` 对比了传 `'dir/'` 路径参数输出 `'dir/inner.txt'` 与传 `HEAD:dir` 树对象输出 `'inner.txt'` 的差异；`name_only_still_quote_escapes_non_ascii_without_z_bool=true` 强调 `--name-only` **不会**自动关掉 `quotePath` 转义（5 行里仍有带双引号的转义路径，同时空格文件名 `a b.txt` 原样列出）。

## 常见报错与排查对照

脚本解析 `git ls-tree` 时的 bug 基本都出在分隔符假设、前导零丢失和子模块对象查找上，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析出的文件路径缺前几个字符或中间空格被吞掉 | 整行直接按空格 `.split()`，把 size 填充空格和文件名内部的空格一起切碎 | 非 `-z` 按第一个 TAB `\t` 先分元数据与路径；`-l` 格式用 Python `line.split(None, 4)` 限制最多切 4 刀保留完整路径 |
| 子目录模式打印出来变成了 `40000` 导致字符串比较 `== "040000"` 失败 | 把模式列先转成了十进制整数 `int("040000")` 再转回字符串，前导零被抹掉 | `mode` 保持原始字符串 `str` 处理（如判断 `mode == "040000"` 或 `otype == "tree"`），需要转整数时补 `zfill(6)` |
| 中文文件名解析出来是一串 `"\344\270\255..."` 的带引号文本，拿去打开文件报 FileNotFoundError | Git 默认 `core.quotePath=true` 对非 ASCII 字节做了 C 风格八进制引号转义，`--name-only` 也不例外 | 机器解析一律加 `-z` 按 NUL 分隔直接拿原始 UTF-8 路径；临时手工查看可加 `git -c core.quotePath=false ls-tree ...` |
| 按 `-z` 输出切分后处理到最后一个元素报「文件不存在」（空路径） | `git ls-tree -z` 输出**以 NUL 结尾**，Python `bytes.split(b'\0')` 在最后一个终止 NUL 后会多产出一个 `b''` 空元素 | 先断言 `raw.endswith(b"\0")` 后用 `raw[:-1].split(b"\0")`（或 `split` 后明确去掉末尾空元素），不要拿空字节串当路径 |
| 递归 `-r` 的结果里想统计有几个子目录，结果目录数为 0 | `ls-tree -r` 只列出非 tree 的叶子项（blob 与 gitlink commit），刻意省略了 tree 目录节点 | 统计目录树层级加 `-t`（`-r -t`）同时输出 tree 节点，或用 `-d` 单独列目录 |
| 拿到 gitlink 行的 40 位 SHA 后在当前仓库 `cat-file` 报 `Not a valid object name` | gitlink（`160000 commit`）指向的是**子模块仓库**里的提交对象，该提交对象不在父仓库的 `.git/objects` 里 | 识别 `mode == "160000"`（`type == "commit"`）后按子模块特殊处理（查 `.gitmodules` 找到子模块路径再进子模块仓库查对象），不要当普通 blob 读取 |

## 进阶实测：quotePath=false、树 OID 直读、字节序排序、多 pathspec 过滤与 `-l` 精确解析

进阶脚本进一步验证了工程脚本里直接操控底层树对象的能力：关闭 `core.quotePath` 的原始 UTF-8 输出、直接把 `rev-parse` 解析出的裸 tree 对象 OID 传给 `ls-tree`（返回路径自动相对于该子树）、`ls-tree` 对象列与 `rev-parse <rev>:<path>` 的一致性、`-z` 记录的严格字段 schema 校验、`--name-only -z` 的输出排序规则，以及多 pathspec 路径过滤和 `-l` 含空格文件名解析。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'lstree_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
    'GIT_AUTHOR_DATE': '2026-11-12T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-12T10:00:00+08:00',
}

def git(*args):
    r = subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@e.com', '-c', 'commit.gpgsign=false', *args],
                       cwd=str(BASE), env=ENV, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr!r}')
    return r.stdout

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git('init', '-q', '-b', 'main')
(BASE / '中文名.txt').write_bytes('hi\n'.encode('utf-8'))
(BASE / 'a b.txt').write_bytes(b'12345')
(BASE / 'dir').mkdir()
(BASE / 'dir' / 'inner.txt').write_bytes(b'inner')
(BASE / 'run.sh').write_bytes(b'#!/bin/sh\necho ok\n')
git('add', '.')
git('commit', '-q', '-m', 'c1')

qp_false = git('-c', 'core.quotePath=false', 'ls-tree', 'HEAD').decode('utf-8')
out('core_quotePath_false_outputs_raw_utf8_non_ascii_path_without_quotes_bool',
    '中文名.txt' in qp_false and '\\346' not in qp_false and 'a b.txt' in qp_false)

tree_oid = git('rev-parse', 'HEAD:dir').decode('ascii').strip()
by_tree_oid = git('ls-tree', tree_oid).decode('utf-8').splitlines()
out('passing_raw_tree_oid_lists_its_entries_relative_to_that_tree_bool',
    len(by_tree_oid) == 1 and by_tree_oid[0].startswith('100644 blob ') and by_tree_oid[0].split('\t')[1] == 'inner.txt')

dir_entry = [ln for ln in git('ls-tree', 'HEAD').decode('utf-8').splitlines() if ln.split('\t')[1] == 'dir'][0]
dir_oid_in_line = dir_entry.split('\t')[0].split()[2]
out('ls_tree_object_id_matches_rev_parse_rev_colon_path_tree_oid_bool',
    dir_oid_in_line == tree_oid and len(dir_oid_in_line) == 40)

z_entries = git('ls-tree', '-r', '-z', 'HEAD').split(b'\x00')[:-1]
parsed = []
struct_ok = True
for e in z_entries:
    if b'\t' not in e:
        struct_ok = False
        continue
    meta, path = e.split(b'\t', 1)
    f = meta.decode('ascii').split(' ')
    if len(f) != 3 or len(f[2]) != 40 or f[0] not in ('100644', '100755', '160000') or f[1] not in ('blob', 'commit'):
        struct_ok = False
    parsed.append((f[0], f[1], path.decode('utf-8')))
out('recursive_z_entries_parse_into_mode_type_oid_tab_path_exact_schema_bool',
    struct_ok and len(parsed) == 4 and ('040000', 'tree', 'dir') not in parsed)

no_name_z = git('ls-tree', '--name-only', '-z', 'HEAD').split(b'\x00')[:-1]
out('name_only_z_outputs_raw_paths_in_git_tree_byte_order_bool',
    [p.decode('utf-8') for p in no_name_z] == ['a b.txt', 'dir', 'run.sh', '中文名.txt'])

filtered = git('ls-tree', '-r', '--name-only', 'HEAD', '--', 'dir', 'run.sh').decode('utf-8').splitlines()
out('multiple_pathspecs_filter_only_matching_tree_paths_bool',
    sorted(filtered) == ['dir/inner.txt', 'run.sh'])

long_pairs = []
for ln in git('ls-tree', '-l', 'HEAD').decode('utf-8').splitlines():
    parts = ln.split(None, 4)
    long_pairs.append((parts[3], parts[4]))
out('long_format_split_maxsplit4_preserves_spaces_inside_filename_bool',
    ('5', 'a b.txt') in long_pairs and sorted(sz for sz, _ in long_pairs) == ['-', '18', '3', '5'])

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
core_quotePath_false_outputs_raw_utf8_non_ascii_path_without_quotes_bool=true
passing_raw_tree_oid_lists_its_entries_relative_to_that_tree_bool=true
ls_tree_object_id_matches_rev_parse_rev_colon_path_tree_oid_bool=true
recursive_z_entries_parse_into_mode_type_oid_tab_path_exact_schema_bool=true
name_only_z_outputs_raw_paths_in_git_tree_byte_order_bool=true
multiple_pathspecs_filter_only_matching_tree_paths_bool=true
long_format_split_maxsplit4_preserves_spaces_inside_filename_bool=true
```

配置与树对象定位三行非常实用：`core_quotePath_false_outputs_raw_utf8_non_ascii_path_without_quotes_bool=true` 证明单次传 `-c core.quotePath=false`（放在子命令 `ls-tree` 之前）后，非 `-z` 普通输出里 `中文名.txt` 直接以原始 UTF-8 可读形式出现且不含八进制转义（含空格 `a b.txt` 仍正常列出）；`passing_raw_tree_oid_lists_its_entries_relative_to_that_tree_bool=true` 确认先通过 `git rev-parse HEAD:dir` 拿到 `dir` 子树的裸 40 位 tree OID 再执行 `git ls-tree <tree_oid>`，返回的唯一条目路径精确为 `inner.txt`（相对于这棵子树根，不带 `dir/` 前缀）；`ls_tree_object_id_matches_rev_parse_rev_colon_path_tree_oid_bool=true` 验证顶层 `dir` 行第 3 个元字段（40 位十六进制 ID）与 `git rev-parse HEAD:dir` 输出逐字相等——`ls-tree` 列出的目录对象 ID 就是子树 tree 对象的哈希。

机器格式契约两行给解析器提供了硬保证：`recursive_z_entries_parse_into_mode_type_oid_tab_path_exact_schema_bool=true` 对 `-r -z` 全部记录逐条验证了含 TAB 分隔、TAB 前严格是 3 个空格分隔字段（mode 属于 `100644/100755/160000` 之一、type 属于 `blob/commit` 之一、OID 恰好 40 字符），共 4 条叶子记录且不含 `dir` 目录节点；`name_only_z_outputs_raw_paths_in_git_tree_byte_order_bool=true` 确认 `--name-only -z` 输出的路径顺序精确为 `['a b.txt', 'dir', 'run.sh', '中文名.txt']`——这正是 **Git 树对象内部条目按文件名字节值排序**的规则（ASCII `'a' < 'd' < 'r' < 'v'`，而中文 UTF-8 首字节 `0xE4` 大于所有 ASCII 字母所以排在最后），不是依赖操作系统的目录枚举顺序！

过滤与尺寸解析最后两行：`multiple_pathspecs_filter_only_matching_tree_paths_bool=true` 验证在 `git ls-tree -r --name-only HEAD -- dir run.sh` 同时传多个路径规格后，输出精确过滤为 `dir/inner.txt` 和 `run.sh` 两项（排序后与预期列表相等）——传入 `--` 分隔符还能防止以短横线开头的文件名被误当命令行选项；`long_format_split_maxsplit4_preserves_spaces_inside_filename_bool=true` 证明对 `-l` 输出用 `ln.split(None, 4)` 切分后既能精确拿到大小 `'5'` 对应原始含空格路径 `'a b.txt'`，又能把所有条目的尺寸列排序为 `['-', '18', '3', '5']`（含 1 个目录占位符 `'-'` 和三个文件精确字节数 `18`、`3`、`5`），没有任何字段错位。

## 注意事项与适用边界

- `git ls-tree` 元字段与路径之间是**制表符 TAB**（`0x09`）分隔；解析先按第一个 TAB 切开元数据与路径，别对整行无限制按空格 `.split()`（路径含空格会被切碎）。
- 机器解析必加 `-z` 关闭 `core.quotePath` 八进制引号转义（`--name-only` 单独用不会关转义），同时记得去掉末尾终止 NUL 多切出的 `b''` 空元素。
- `mode` 列按字符串处理（目录是 `'040000'` 带前导零）；`-r` 不列 `tree` 目录节点，要目录加 `-r -t`；`160000` 子模块 `type` 是 `commit` 且其对象不在父仓库里。
- `git ls-tree HEAD 'dir/'` 输出保留 `'dir/'` 前缀，而 `git ls-tree HEAD:dir` 或传裸 tree OID 输出路径以该子树为根；路径过滤参数建议放在 `--` 之后防选项注入。

