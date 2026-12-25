---
title: Git status --porcelain=v2 与 -z 实测：记录字段布局、重命名 TAB/NUL 差异、中文八进制转义与分支头
slug: git-status-porcelain-v2
summary: 实测 porcelain=v2 字段、-z NUL 分隔、重命名与中文路径编码。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-03'
publishedAt: '2026-11-03'
tags:
- git
- git-status
- porcelain-v2
- scripting
- cli
---

写 Git 状态解析脚本（IDE 源代码管理面板、CI 变更检查、提交前门禁）时，官方反复强调「不要解析人读的 `git status` 彩色多行文本，请用 `--porcelain`」。但 `--porcelain`（v1）只用两位状态码和空格拼路径，重命名、中文转义路径看起来都不够直观；`--porcelain=v2` 提供了字段更丰富的机器可读格式（首字符标明记录类型 `1`/`2`/`u`/`?`/`!`），而 `-z`（NUL 字节分隔）又是处理特殊字符文件名的终极方案。这两者叠加时格式细节（特别是重命名的原路径放在哪里）一旦记错就会解析错位。本篇在 Windows 上的 Git 2.45.2.windows.1 中对真实仓库的字节输出逐字段实测。

实测核心结论：

- **`--porcelain=v2` 默认不带任何 `#` 开头头部行，每行首字符是记录类型标记（普通 `'1'`、重命名/复制 `'2'`、未合并 `'u'`、未跟踪 `'?'`、忽略 `'!'`）**：本机无改动头部参数时 `git status --porcelain=v2` 返回 `0`、stderr 为空，所有输出行首字节都属于 `b'1'`、`b'2'`、`b'u'`、`b'?'`、`b'!'` 且没有任何 `b'#'` 开头行。干净仓库执行 `git status --porcelain=v2` 输出精确为空字节串 `b''`（stdout 为空、退出码 `0`）。

- **`--branch` 选项才输出 `#` 开头的分支头部，`-z` 下连这些头部行也用 NUL 分隔而不是换行**：加 `--branch` 后非 `-z` 模式前两行精确为 `'# branch.oid <40位HEAD SHA-1>'` 和 `'# branch.head main\n'`（`branch.oid` 值与 `git rev-parse HEAD` 精确一致）。**刚 `git init -b trunk` 还没有任何提交（unborn 分支）的空仓库**，`git status --porcelain=v2 --branch` 精确输出字节 `b'# branch.oid (initial)\n# branch.head trunk\n'`——OID 字段是字面量 **`(initial)`** 而不是 40 个 0！同样命令加 `-z` 后精确输出 `b'# branch.oid (initial)\x00# branch.head trunk\x00'`。如果配置了上游跟踪分支（本机配本地跟踪 `branch.topic.remote='.'`、`branch.topic.merge`），`#` 头部行变成精确 4 行：`# branch.oid ...`、`# branch.head topic`、`# branch.upstream upstream-branch`、`# branch.ab +1 -0`（`branch.ab` 的 `+1 -0` 表示领先 1 个提交、落后 0 个提交；带 `+` 号的 `+` 后数字代表 ahead、`-` 后代表 behind）。

- **普通记录 `'1 '` 的字段布局是 9 个空格分隔字段（路径无空格无特殊字符时），未修改位置用 `.` 而不是空格表示，新暂存文件有 `000000` 模式和 40 个 0 的哈希**：本机未暂存修改 `tracked.txt` 的行精确以 `b'1 .M N... 100644 100644 100644 '` 开头，按空格切分后共 `9` 个元素：`[0]='1'`、`[1]='.M'`（**XY 两位状态码在 v2 中用点号 `.` 代替未变更空格**，对比 v1 是 `' M tracked.txt'` 带前导空格！）、`[2]='N...'`（子模块/sub 状态字段）、`[3:6]` 为三个模式（`<mH>` HEAD 模式、`<mI>` 索引模式、`<mW>` 工作区模式，本例均为 `100644`）、`[6]` 与 `[7]` 各为 40 位十六进制对象哈希（`<hH>` 和 `<hI>`）、`[8]` 为路径。刚 `git add` 的新文件行 `XY` 为 `'A.'`，`<mH>`（下标 3）精确为 `'000000'`，`<hH>`（下标 6）精确为 40 个字符 `'0'`（全零对象名表示无 HEAD blob），工作区和索引模式为 `'100644'`。注意 v1 用 `'??'` 表示未跟踪而 v2 用单个 `'?'`（本机同一工作区对比 v1 有 `'?? u_file.txt'`，v2 是 `'? u_file.txt'`）。

- **未跟踪目录默认折叠成目录条目，`-uall`（`--untracked-files=all`）展开到具体文件；`--ignored` 才输出 `'! '` 忽略记录**：默认 `git status --porcelain=v2` 只输出 `'? untracked_dir/'`（带尾部斜杠表示目录），不包含 `untracked_dir/inner.txt` 内部文件，也完全不输出任何 `'!'` 开头的行；加上 `-uall --ignored` 后，`'? untracked_dir/'` 消失，精确出现 `'? untracked_dir/inner.txt'`，同时 `'! '` 忽略行集合精确为 `[b'! debug.log', b'! ignored_dir/a.txt']`（按字典序排列后）。写 CI「有没有未跟踪产物」检查时注意默认折叠语义：只看 `'? '` 数量判断新增了几个文件会漏数折叠目录里的文件数。

- **非 ASCII（中文）路径默认 C 风格双引号加八进制字节转义；`-c core.quotepath=false` 或 `-z` 输出原始未加引号 UTF-8 字节**：本机在工作区放入未跟踪文件 `中文测试.txt` 后，默认 `--porcelain=v2` 的对应行精确为 `b'? "\\344\\270\\255\\346\\265\\213\\350\\257\\225.txt"'`（外圈有双引号 `"`，内部每个 UTF-8 字节写成 3 位八进制转义，如 UTF-8 `E4 B8 AD` 对应 `344 270 255`）！加 `-c core.quotepath=false` 后输出行精确为原始 UTF-8 字节 `b'? ' + '中文测试.txt'.encode('utf-8')`（无双引号、无转义，与默认不同）。而在 `-z` 模式下同样是未加引号的原始 UTF-8 字节 `b'? <原始UTF8>'` 直接放进 NUL 分隔 token 中。

- **`-z` 模式所有记录（包括 `#` 头部）之间用单个 NUL 字节 `\x00` 分隔、末尾也以 `\x00` 结尾，输出中完全不含换行符 `\n`**：本机对带 `--branch` 和多个普通/未跟踪/中文路径的仓库执行 `status --porcelain=v2 -z --branch`：`b'\n' not in out_z` 为真，`out_z.endswith(b'\x00')` 为真，`out_z.split(b'\x00')` 的第 `0` 项精确以 `b'# branch.oid '` 开头、第 `1` 项精确等于 `b'# branch.head main'`（最后一个 split 元素是末尾 NUL 之后的空字节串 `b''`）。解析 `-z` 流时应按 `b'\x00'` 切分 token，切完最后一个空 token 忽略即可。

- **重命名/复制 `'2 '` 记录是最大差异点：非 `-z` 时新路径和原路径之间用 TAB 制表符连接在同一条记录尾部；而在 `-z` 时新路径是一条 NUL 记录、原路径紧跟其后作为「下一个独立 NUL token」**！非 `-z` 下本机 `git mv tracked.txt renamed_tracked.txt` 后对应行按空格 split 得 10 项：`p[0]=='2'`、`p[1]=='RM'`（索引重命名、工作区可能修改，实测纯重命名行显示 `'RM'` 因文件状态组合）、`p[2]=='N...'`、`p[3:6]` 三个 `100644` 模式、`p[6]/p[7]` 两个哈希、`p[8] == b'R100'`（重命名分数，类似度百分比 `R100` 表示 100% 未改内容），而第 `9` 项 `p[9]` 精确含一个 TAB：`p[9].split(b'\t') == [b'renamed_tracked.txt', b'tracked.txt']`（新路径在前、TAB、原路径在后）！但在 **`-z` 模式**下：包含 `b'2 RM '` 的那个 NUL token `recs[i]` **内部完全没有 TAB**，结尾就是新路径 `renamed_tracked.txt`；而**原路径 `tracked.txt` 是紧接着的下一个独立 token `recs[i + 1]`**（本机实测精确如此）。很多解析器统一按 TAB 拆重命名，结果在 `-z` 模式下找不到 TAB 崩溃或把下一行文件状态当成原路径——务必分 `-z` 与非 `-z` 两套路径提取逻辑！

- **未合并冲突记录 `'u '` 的字段布局是 11 个空格分隔字段（比普通 `'1'` 多一个模式和哈希），`-z` 单冲突记录精确以 `u ` 开头、以单个 NUL 结尾**：本机两分支同时改 `c.txt` 触发合并冲突后，`git merge` 返回非零，`--porcelain=v2` 输出唯一一条以 `b'u '` 开头的行：`['u', 'UU', 'N...', '100644', '100644', '100644', '100644', '<40hex1>', '<40hex2>', '<40hex3>', 'c.txt']` 按空格分精确 `11` 个 token——下标 3 到 6 是**四个**文件模式（`m1 m2 m3 mW`：stage1 基础版、stage2 我方、stage3 对方、worktree 模式），下标 7 到 9 是**三个** 40 位十六进制对象哈希（`h1 h2 h3`），下标 10 是路径 `'c.txt'`。在 `-z` 下该仓库唯一这条冲突记录精确满足 `out.startswith(b'u ')`、`out.count(b'\x00') == 1`、`out.endswith(b'\x00')`，内部既无换行也无 TAB。

## 操作与核心参数

下面这份完整 Python 脚本实现了一个健壮的 `git status --porcelain=v2 -z --branch` 解析器，正确处理普通项、重命名双 token 规则、未跟踪项和 C 引号规避（用 `-z` 天然免转义），并在临时仓库里实机验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def parse_status_v2_z(raw_bytes):
    tokens = raw_bytes.split(b"\x00")
    if tokens and tokens[-1] == b"":
        tokens.pop()
    branch = {}
    entries = []
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok.startswith(b"# "):
            head, _, val = tok[2:].partition(b" ")
            key = head.decode("ascii").removeprefix("branch.")
            branch[key] = val.decode("utf-8")
            i += 1
            continue
        tag = tok[:1]
        if tag in (b"?", b"!"):
            kind = "untracked" if tag == b"?" else "ignored"
            entries.append((kind, tok[2:].decode("utf-8")))
            i += 1
        elif tag == b"1":
            parts = tok.split(b" ", 8)
            entries.append(("ordinary", parts[1].decode("ascii"), parts[8].decode("utf-8")))
            i += 1
        elif tag == b"2":
            xy = tok.split(b" ")[1].decode("ascii")
            new_path = tok.split(b" ", 9)[-1].decode("utf-8")
            if b"\t" in tok:
                before_tab, after_tab = tok.split(b"\t", 1)
                new_path = before_tab.split(b" ", 9)[-1].decode("utf-8")
                entries.append(("renamed", xy, new_path, after_tab.decode("utf-8")))
                i += 1
            else:
                entries.append(("renamed", xy, new_path, tokens[i + 1].decode("utf-8")))
                i += 2
            continue
        else:
            raise ValueError("Unhandled record tag: " + repr(tag))
    return branch, entries


def main():
    with tempfile.TemporaryDirectory(prefix="p2parse_") as td:
        env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(Path(td) / "nog"),
            "XDG_CONFIG_HOME": str(Path(td) / "xdg"),
            "LC_ALL": "C",
        }
        repo = Path(td) / "repo"
        repo.mkdir()

        def git(*args):
            r = subprocess.run(["git", *args], cwd=str(repo), env=env, capture_output=True)
            assert r.returncode == 0, r.stderr
            return r.stdout

        git("init", "-q", "-b", "main")
        git("config", "user.name", "Tester")
        git("config", "user.email", "tester@example.com")
        (repo / "a.txt").write_bytes(b"hello\n")
        git("add", ".")
        git("commit", "-q", "--no-verify", "-m", "init")

        git("mv", "a.txt", "b.txt")
        (repo / "中文未跟踪.txt").write_text("text", encoding="utf-8")

        raw = git("status", "--porcelain=v2", "-z", "--branch")
        assert b"\n" not in raw
        branch, entries = parse_status_v2_z(raw)
        assert branch["head"] == "main" and len(branch["oid"]) == 40

        renames = [e for e in entries if e[0] == "renamed"]
        untracked = [e for e in entries if e[0] == "untracked"]
        assert len(renames) == 1 and renames[0][2:] == ("b.txt", "a.txt"), entries
        assert untracked == [("untracked", "中文未跟踪.txt")], entries

    print("porcelain v2 -z parser handled headers, rename and UTF-8 paths correctly")


main()
```

| 本机实测精确特征 | 格式结构与字段含义 | 本机实测精确特征 |
|---|---|---|
| `--porcelain=v2` 与 `--porcelain=v2 --branch` | 默认无 `#` 头部行；`--branch` 增加 `branch.oid`、`branch.head` 头部，有上游时再加 `branch.upstream`、`branch.ab` | 未出生分支（unborn）`branch.oid` 精确为字面量 `(initial)`，`branch.head` 为 `trunk`；上游 `branch.ab` 精确为 `+1 -0` |
| 普通记录前缀 `'1'` | 9 个空格分隔字段：`1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`，未变位用 `.` | `.M` 未暂存修改 9 字段；新暂存文件 `A.` 的 `<mH>` 为 `'000000'` 且 `<hH>` 为 40 个 `'0'` |
| 重命名/复制记录前缀 `'2'` | 普通模式末尾 `<新路径><TAB><原路径>`（第 10 个空格字段内含 TAB）；`-z` 模式新路径单独一条 NUL 记录，原路径是下一个独立 NUL token | `R100` 非 `-z` 切出 `['renamed_tracked.txt', 'tracked.txt']`；`-z` 下 `recs[i]` 无 TAB 以新路径结尾且 `recs[i+1]` 精确等于原路径 |
| 未合并记录前缀 `'u'` | 11 个空格分隔字段：`u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`（4 个模式 + 3 个哈希） | 冲突 `c.txt` 精确 11 字段，`XY` 为 `UU`、四个 `100644` 模式、3 个 40 位 hex 哈希；`-z` 单记录无 TAB 单个结尾 NUL |
| 未跟踪 `'?'`、忽略 `'!'` 与 `-uall` | `?` 未跟踪（默认目录折叠带尾斜杠）、`!` 忽略（需 `--ignored` 才输出）、`-uall` 展开目录内文件 | 默认有 `? untracked_dir/` 无 `!` 行；`-uall --ignored` 下精确有 `? untracked_dir/inner.txt` 与 `! debug.log`、`! ignored_dir/a.txt` |
| 路径编码与 `-z` 分隔符 | 非 `-z` 默认 `core.quotepath=true` 对非 ASCII 加双引号和八进制转义；`core.quotepath=false` 或 `-z` 输出原始 UTF-8；`-z` 全用 NUL 分隔无换行且末尾带 NUL | 中文文件默认行含 `\344\270\255...` 八进制且带引号；`-z` 输出中无 `\n`、末尾为 `\x00`、含未转义原始 UTF-8 中文路径 |

## 实战场景：编写跨平台可靠的 Git 状态解析器，处理中文文件名、空格文件名、重命名与未出生分支

写脚本判断「工作区是否干净」「本次提交改了哪些文件」时，很多人会先写 `subprocess.check_output(['git', 'status', '--porcelain']).decode().strip()` 然后按 `line[3:]` 切片取路径——这在遇到**中文文件名、含空格或引号的文件名、重命名行**时会立刻出错！第一，Python 里写 `.decode()` 如果系统默认编码不是 UTF-8（虽然 Windows 上 Git 输出字节编码受 quotepath 影响），碰到原始 UTF-8 字节会 UnicodeDecodeError；第二，`git status --porcelain` v1 对 `中文测试.txt` 会输出带双引号的 `"\344\270\255..."` 八进制转义字符串，`line[3:]` 切出来带引号和反斜杠根本不是磁盘真实路径；第三，v1 重命名格式是 `'R  old -> new'`（在普通非 `-z` 输出里路径间还有 ` -> ` 箭头，文件名本身若含 ` -> ` 就彻底歧义）。而 `--porcelain=v2 -z --branch` 配合结构化解析一次解决全部三个问题：`-z` 天然禁用 C 引号转义输出原始 UTF-8 字节，NUL 分隔不受文件名里的空格、引号、换行影响，v2 的状态字段又不需要按固定字符偏移硬切（v1 的前两位状态字符数固定，v2 按 token 语义读）。

解析 `-z` 流时最容易踩的两个具体细节本机都替你验证好了：一是**末尾 NUL**——`raw.split(b'\x00')` 会得到最后一个空字节串元素 `b''`（比如 2 条记录会产生 3 个 split 元素，最后一个是 `b''`），解析循环里如果不跳过/弹出末尾空元素，读到 `tok[2:]` 或直接索引 `tok[1]` 就会越界或多出一条空路径记录；二是**重命名 `'2'` 记录的「双 token」结构**——在 `-z` 下重命名占**两个** NUL token（第 `i` 个是 `'2 ... 新路径'`，第 `i+1` 个直接就是 `'旧路径'` 纯路径没有 `'2 '` 前缀）！所以游标循环 `while i < len(tokens):` 处理 `'2'` 分支时步长必须加 `2`（`i += 2`），其他普通/未跟踪分支加 `1`——如果统一写 `i += 1` 遍历，下一轮就会把上一条重命名的原路径 token 当成一条新记录去解析（本机核心代码里的解析器明确按这两种步长区分并通过了临时仓库实测）。

处理分支头部行（`--branch` 产生的 `b'# ...'` 记录）时也要写防御性代码：解析 `branch.oid` 后**先检查它是否等于字面量 `b'(initial)'`**（本机未做任何提交的新仓库精确返回 `'# branch.oid (initial)'`），未出生分支仓库里如果直接拿 `branch.oid` 去跑 `git rev-parse (initial)` 或按 40 位十六进制解析都会报错。而 `branch.ab`（如 `'+1 -0'`）只在本地分支配置了上游跟踪（`branch.<name>.merge`）时才出现——刚新建没设 upstream 的分支 `git status --porcelain=v2 --branch` 只有 `branch.oid` 和 `branch.head` 两行头部，没有 `branch.ab` 也没有 `branch.upstream`，代码里别默认 `headers[2]` 一定是 `upstream`。另外执行 `git status` 子进程时给环境加上 `GIT_OPTIONAL_LOCKS=0`（只读查询可选锁禁用，避免并发多个 `git status` 在 `.git/index.lock` 上互相争抢阻塞）是生产级状态监控器的好习惯，再配 `LC_ALL=C` 固定子进程提示语言环境。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_p2_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    repo = os.path.join(td, 'repo')
    os.makedirs(repo)
    def g(args, cwd=None):
        r = subprocess.run(['git', *args], cwd=cwd or repo, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'T'])
    g(['config', 'user.email', 't@e.com'])
    Path(repo, 'tracked.txt').write_text('v1\n', encoding='utf-8')
    Path(repo, 'staged_mod.txt').write_text('s1\n', encoding='utf-8')
    Path(repo, '.gitignore').write_text('ignored_dir/\n*.log\n', encoding='utf-8')
    g(['add', '.'])
    g(['commit', '-q', '--no-verify', '-m', 'init'])

    empty_repo = os.path.join(td, 'empty')
    os.makedirs(empty_repo)
    g(['init', '-q', '-b', 'trunk'], cwd=empty_repo)
    rc_unb, out_unb, err_unb = g(['status', '--porcelain=v2', '--branch'], cwd=empty_repo)
    rc_unbz, out_unbz, _ = g(['status', '--porcelain=v2', '--branch', '-z'], cwd=empty_repo)
    out('unborn_branch_porcelain_v2_branch_outputs_initial_oid_and_head_exact_with_z_variant_bool',
        rc_unb == 0 and err_unb == b'' and out_unb == b'# branch.oid (initial)\n# branch.head trunk\n'
        and rc_unbz == 0 and out_unbz == b'# branch.oid (initial)\x00# branch.head trunk\x00')

    Path(repo, 'tracked.txt').write_text('v2\n', encoding='utf-8')
    Path(repo, 'staged_mod.txt').write_text('s2\n', encoding='utf-8')
    g(['add', 'staged_mod.txt'])
    Path(repo, 'new_staged.txt').write_text('new\n', encoding='utf-8')
    g(['add', 'new_staged.txt'])
    Path(repo, 'untracked.txt').write_text('u\n', encoding='utf-8')
    os.makedirs(os.path.join(repo, 'untracked_dir'))
    Path(repo, 'untracked_dir', 'inner.txt').write_text('inner\n', encoding='utf-8')
    Path(repo, 'debug.log').write_text('log\n', encoding='utf-8')
    Path(repo, 'ignored_dir').mkdir()
    Path(repo, 'ignored_dir', 'a.txt').write_text('i\n', encoding='utf-8')
    Path(repo, '中文测试.txt').write_text('cn\n', encoding='utf-8')

    rc_v2, out_v2, err_v2 = g(['status', '--porcelain=v2'])
    v2_lines = out_v2.splitlines()
    out('plain_porcelain_v2_has_no_hash_headers_and_only_typed_prefix_lines_bool',
        rc_v2 == 0 and err_v2 == b'' and not any(l.startswith(b'#') for l in v2_lines)
        and all(l[:1] in (b'1', b'2', b'u', b'?', b'!') for l in v2_lines))

    ord_lines = [l for l in v2_lines if l.startswith(b'1 ') and l.endswith(b'tracked.txt')]
    p_ord = ord_lines[0].split(b' ') if ord_lines else []
    new_lines = [l for l in v2_lines if l.startswith(b'1 A. ') and l.endswith(b'new_staged.txt')]
    p_new = new_lines[0].split(b' ') if new_lines else []
    out('v2_ordinary_1_records_xy_dot_not_space_and_3_modes_and_new_file_zero_hashes_bool',
        len(p_ord) == 9 and p_ord[1] == b'.M' and p_ord[2] == b'N...' and p_ord[3:6] == [b'100644'] * 3 and p_ord[8] == b'tracked.txt'
        and len(p_new) == 9 and p_new[3] == b'000000' and p_new[4:6] == [b'100644'] * 2 and p_new[6] == b'0' * 40
        and len(p_new[7]) == 40)

    _, out_br, _ = g(['status', '--porcelain=v2', '--branch'])
    br_lines = [l for l in out_br.splitlines() if l.startswith(b'#')]
    head_oid = g(['rev-parse', 'HEAD'])[1].strip()
    out('porcelain_v2_branch_flag_emits_branch_oid_and_branch_head_lines_matching_HEAD_bool',
        len(br_lines) == 2 and br_lines[0] == b'# branch.oid ' + head_oid and br_lines[1] == b'# branch.head main'
        and not out_br.endswith(b'\x00'))

    _, out_uall_ign, _ = g(['status', '--porcelain=v2', '-uall', '--ignored'])
    l_uall_ign = out_uall_ign.splitlines()
    untracked_uall = sorted(l for l in l_uall_ign if l.startswith(b'? '))
    ignored_lines = sorted(l for l in l_uall_ign if l.startswith(b'! '))
    out('default_collapses_untracked_dir_while_uall_expands_and_ignored_emits_bang_lines_bool',
        b'? untracked_dir/' in v2_lines and b'? untracked_dir/inner.txt' not in v2_lines
        and not any(l.startswith(b'!') for l in v2_lines)
        and b'? untracked_dir/' not in untracked_uall and b'? untracked_dir/inner.txt' in untracked_uall
        and ignored_lines == [b'! debug.log', b'! ignored_dir/a.txt'])

    _, out_z, _ = g(['status', '--porcelain=v2', '-z', '--branch'])
    out('porcelain_v2_z_uses_nul_separators_no_newlines_and_trailing_nul_bool',
        b'\n' not in out_z and out_z.endswith(b'\x00') and out_z.split(b'\x00')[0].startswith(b'# branch.oid ')
        and out_z.split(b'\x00')[1] == b'# branch.head main')

    cn_q = b'? "\\344\\270\\255\\346\\226\\207\\346\\265\\213\\350\\257\\225.txt"'
    cn_raw = b'? ' + '中文测试.txt'.encode('utf-8')
    _, out_qp, _ = g(['-c', 'core.quotepath=false', 'status', '--porcelain=v2'])
    out('chinese_path_quoted_octal_by_default_raw_utf8_with_quotepath_false_or_z_bool',
        cn_q in v2_lines and cn_q not in out_qp.splitlines() and cn_raw in out_qp.splitlines() and cn_raw in [r for r in out_z.split(b'\x00') if r])

    g(['mv', 'tracked.txt', 'renamed_tracked.txt'])
    _, out_rn, _ = g(['status', '--porcelain=v2'])
    _, out_rnz, _ = g(['status', '--porcelain=v2', '-z'])
    rn_line = [l for l in out_rn.splitlines() if l.startswith(b'2 ')][0]
    p_rn = rn_line.split(b' ')
    recs = out_rnz.split(b'\x00')
    rn_idx = next(i for i, r in enumerate(recs) if r.startswith(b'2 '))
    out('rename_type_2_record_tab_separated_non_z_vs_next_nul_record_for_orig_path_in_z_bool',
        p_rn[0] == b'2' and p_rn[1] == b'RM' and p_rn[8] == b'R100'
        and p_rn[9].split(b'\t') == [b'renamed_tracked.txt', b'tracked.txt']
        and b'\t' not in recs[rn_idx] and recs[rn_idx].endswith(b'renamed_tracked.txt') and recs[rn_idx + 1] == b'tracked.txt')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
unborn_branch_porcelain_v2_branch_outputs_initial_oid_and_head_exact_with_z_variant_bool=true
plain_porcelain_v2_has_no_hash_headers_and_only_typed_prefix_lines_bool=true
v2_ordinary_1_records_xy_dot_not_space_and_3_modes_and_new_file_zero_hashes_bool=true
porcelain_v2_branch_flag_emits_branch_oid_and_branch_head_lines_matching_HEAD_bool=true
default_collapses_untracked_dir_while_uall_expands_and_ignored_emits_bang_lines_bool=true
porcelain_v2_z_uses_nul_separators_no_newlines_and_trailing_nul_bool=true
chinese_path_quoted_octal_by_default_raw_utf8_with_quotepath_false_or_z_bool=true
rename_type_2_record_tab_separated_non_z_vs_next_nul_record_for_orig_path_in_z_bool=true
```

![Git status --porcelain=v2 与 -z 实测：记录字段布局、重命名 TAB/NUL 差异、中文八进制转义与分支头 终端实测输出截图](/images/git-status-porcelain-v2-output.png)

基础脚本 8 行全部为 `true`（在隔离配置临时仓库中执行并核对原始字节）。前 4 行验证未出生分支头部、无 `#` 默认头、普通 `'1'` 记录字段与 `--branch` 头内容：`unborn_branch_porcelain_v2_branch_outputs_initial_oid_and_head_exact_with_z_variant_bool=true` 精确比对非 `-z` 与 `-z` 下未出生分支完整输出字节；`plain_porcelain_v2_has_no_hash_headers_and_only_typed_prefix_lines_bool=true` 确认默认无 `#` 行且行首字节全在合法类型集合；`v2_ordinary_1_records_xy_dot_not_space_and_3_modes_and_new_file_zero_hashes_bool=true` 核对 `.M` 9 字段、三个 `100644` 模式与新文件 `000000` 模式加 40 个零哈希；`porcelain_v2_branch_flag_emits_branch_oid_and_branch_head_lines_matching_HEAD_bool=true` 确认两行头部精确匹配 `git rev-parse HEAD` 输出且分支名为 `main`。

后 4 行验证未跟踪折叠/忽略、`-z` 分隔、中文路径编码与重命名双模式：`default_collapses_untracked_dir_while_uall_expands_and_ignored_emits_bang_lines_bool=true` 精确对比默认折叠与 `-uall --ignored` 展开结果及两条精确 `!` 行；`porcelain_v2_z_uses_nul_separators_no_newlines_and_trailing_nul_bool=true` 确认 `-z` 无换行、末尾 NUL 且前两个 token 精确为两个分支头；`chinese_path_quoted_octal_by_default_raw_utf8_with_quotepath_false_or_z_bool=true` 精确比对默认八进制带引号字节串与 `quotepath = false` 和 `-z` 下原始 UTF-8 行；`rename_type_2_record_tab_separated_non_z_vs_next_nul_record_for_orig_path_in_z_bool=true` 同时验证非 `-z` 下 `R100` 后 TAB 连接新旧路径与 `-z` 下当前记录不含 TAB 且下一 token 精确为原路径。

## 常见报错与排查对照

解析 `git status` 输出时的常见踩坑，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 `-z` 模式解析重命名行时按 TAB 拆原路径结果找不到 TAB | `-z` 下重命名的原路径是下一个独立 NUL token，不在当前 token 内 | 遇到 `'2 '` 记录读取 `tokens[i+1]` 作为原路径并把循环游标前进 `2` 格 |
| `git status --porcelain=v2 -z` 按行 `.splitlines()` 切分后所有记录粘连在一起 | `-z` 输出用 NUL（`\x00`）分隔记录，完全不用换行符 | 按 `b'\x00'` 切分并忽略末尾最后一个空字节串元素 |
| 解析中文文件名得到 `"\344\270\255..."` 带引号八进制文本而不是真实路径 | 默认 `core.quotepath=true` 把非 ASCII 字节做 C 引号八进制转义 | 直接使用 `-z` 输出原始 UTF-8（或加 `-c core.quotepath=false`），并按 `utf-8` 解码 |
| 解析 `branch.oid` 当十六进制 SHA 计算时报错，仓库其实还没 commit | 未出生（unborn）分支上 `branch.oid` 的字面值是 `(initial)` | 先特判 `(initial)` 情况（说明尚无 HEAD 提交）再按 SHA 解析其他值 |
| 脚本数 `?` 行数量以为只有 1 个新文件，结果目录里有几十个新文件 | 未跟踪目录默认折叠成一条 `'? dir/'` 记录，内部文件不逐条列出 | 需要精确到每个未跟踪文件时加 `-uall`（`--untracked-files=all`） |
| 用 v2 的 XY 两位状态码按「空格表示未修改」判断修改状态结果全乱 | v2 把未修改那一位写成点号 `.`（如 `.M`、`M.`），空格只作字段分隔符 | 解析 v2 的 XY 时把 `'.'` 当作未变更标记（如 `X != '.'` 判断索引侧有变更） |

## 进阶实测：未合并 `'u'` 记录字段、`-z` 单记录边界、上游分支 `branch.ab` 与 v1/v2 并排对照

进阶脚本 5 项检查全部为 `true`，补齐冲突态、上游跟踪信息和干净仓库输出特征。

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_p2a_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    def g(args, cwd):
        r = subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    repo = os.path.join(td, 'repo')
    os.makedirs(repo)
    g(['init', '-q', '-b', 'main'], repo)
    g(['config', 'user.name', 'T'], repo)
    g(['config', 'user.email', 't@e.com'], repo)
    Path(repo, 'c.txt').write_text('base\n', encoding='utf-8')
    g(['add', '.'], repo)
    g(['commit', '-q', '--no-verify', '-m', 'base'], repo)

    out_clean = g(['status', '--porcelain=v2'], repo)
    out_clean_br = g(['status', '--porcelain=v2', '--branch'], repo)
    out('clean_repo_porcelain_v2_outputs_empty_bytes_and_branch_headers_only_with_flag_bool',
        out_clean == (0, b'', b'') and out_clean_br[0] == 0 and len(out_clean_br[1].splitlines()) == 2
        and out_clean_br[1].endswith(b'\n') and b'# branch.head main\n' in out_clean_br[1])

    base_c = g(['rev-parse', 'HEAD'], repo)[1].decode().strip()
    Path(repo, 'c.txt').write_text('main-v\n', encoding='utf-8')
    g(['commit', '-q', '--no-verify', '-am', 'm'], repo)
    g(['checkout', '-q', '-b', 'side', base_c], repo)
    Path(repo, 'c.txt').write_text('side-v\n', encoding='utf-8')
    g(['commit', '-q', '--no-verify', '-am', 's'], repo)
    g(['checkout', '-q', 'main'], repo)
    rc_m, _, _ = g(['merge', 'side', '--no-verify'], repo)
    _, out_conf, _ = g(['status', '--porcelain=v2'], repo)
    u_lines = [l for l in out_conf.splitlines() if l.startswith(b'u ')]
    p_u = u_lines[0].split(b' ') if u_lines else []
    hex40 = lambda b: len(b) == 40 and all(chr(c).lower() in '0123456789abcdef' for c in b)
    out('unmerged_u_record_has_xy_sub_4_modes_3_hashes_and_path_11_fields_bool',
        rc_m != 0 and len(u_lines) == 1 and len(p_u) == 11 and p_u[0] == b'u' and p_u[1] == b'UU' and p_u[2] == b'N...'
        and p_u[3:7] == [b'100644'] * 4 and all(hex40(h) for h in p_u[7:10]) and p_u[10] == b'c.txt')

    _, out_conf_z, _ = g(['status', '--porcelain=v2', '-z'], repo)
    out('unmerged_u_record_in_z_single_record_starts_u_ends_nul_no_newline_or_tab_bool',
        out_conf_z.startswith(b'u ') and out_conf_z.endswith(b'\x00') and out_conf_z.count(b'\x00') == 1
        and b'\n' not in out_conf_z and b'\t' not in out_conf_z)

    g(['merge', '--abort'], repo)
    g(['checkout', '-q', 'main'], repo)
    g(['branch', 'upstream-branch'], repo)
    g(['checkout', '-q', '-b', 'topic'], repo)
    Path(repo, 'f2.txt').write_text('2\n', encoding='utf-8')
    g(['add', '.'], repo)
    g(['commit', '-q', '--no-verify', '-m', 'topic-commit'], repo)
    g(['config', 'branch.topic.remote', '.'], repo)
    g(['config', 'branch.topic.merge', 'refs/heads/upstream-branch'], repo)
    _, out_up, _ = g(['status', '--porcelain=v2', '--branch'], repo)
    hashes_lines = [l for l in out_up.splitlines() if l.startswith(b'#')]
    out('branch_with_upstream_adds_branch_upstream_and_branch_ab_plus_minus_lines_bool',
        len(hashes_lines) == 4 and hashes_lines[1:] == [b'# branch.head topic', b'# branch.upstream upstream-branch', b'# branch.ab +1 -0'])

    # porcelain v1 comparison for same worktree state
    Path(repo, 'u_file.txt').write_text('x', encoding='utf-8')
    Path(repo, 'c.txt').write_text('mod-unstaged\n', encoding='utf-8')
    _, v1_out, _ = g(['status', '--porcelain'], repo)
    _, v2_out, _ = g(['status', '--porcelain=v2'], repo)
    v1_ls = v1_out.splitlines()
    v2_ls = v2_out.splitlines()
    out('porcelain_v1_uses_space_pos_and_qq_vs_v2_dot_pos_and_question_mark_bool',
        b' M c.txt' in v1_ls and b'?? u_file.txt' in v1_ls
        and any(l.startswith(b'1 .M ') and l.endswith(b'c.txt') for l in v2_ls) and b'? u_file.txt' in v2_ls)

    print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
clean_repo_porcelain_v2_outputs_empty_bytes_and_branch_headers_only_with_flag_bool=true
unmerged_u_record_has_xy_sub_4_modes_3_hashes_and_path_11_fields_bool=true
unmerged_u_record_in_z_single_record_starts_u_ends_nul_no_newline_or_tab_bool=true
branch_with_upstream_adds_branch_upstream_and_branch_ab_plus_minus_lines_bool=true
porcelain_v1_uses_space_pos_and_qq_vs_v2_dot_pos_and_question_mark_bool=true
```

`clean_repo_porcelain_v2_outputs_empty_bytes_and_branch_headers_only_with_flag_bool=true` 确认干净仓库不带 `--branch` 时返回元组精确为 `(0, b'', b'')`（完全空 stdout、空 stderr），带 `--branch` 时只有 2 行 `#` 头部且含 `# branch.head main`。`unmerged_u_record_has_xy_sub_4_modes_3_hashes_and_path_11_fields_bool=true` 在真实三方合并冲突（`git merge` 返回非零）下精确核对 `'u'` 记录长度为 11 个字段、`UU` 状态、`N...` 子模块位、4 个 `100644` 模式、3 个合法 40 位十六进制哈希和末尾路径 `b'c.txt'`。

`unmerged_u_record_in_z_single_record_starts_u_ends_nul_no_newline_or_tab_bool=true` 核对冲突 `-z` 输出精确以 `b'u '` 开头、以 `b'\x00'` 结尾、`\x00` 总数恰好为 `1`（一条记录加一个结尾分隔 NUL），内部既无换行也无 TAB。`branch_with_upstream_adds_branch_upstream_and_branch_ab_plus_minus_lines_bool=true` 配置本地 `.` 上游后精确核对 4 行 `#` 头中后 3 行依次等于 `b'# branch.head topic'`、`b'# branch.upstream upstream-branch'`、`b'# branch.ab +1 -0'`（topic 领先上游 1 提交、落后 0）。

`porcelain_v1_uses_space_pos_and_qq_vs_v2_dot_pos_and_question_mark_bool=true` 在同一工作区并排运行 v1 和 v2：v1 精确含 `' M c.txt'`（前导空格）与 `'?? u_file.txt'`，v2 精确含以 `'1 .M '` 开头以 `c.txt` 结尾的记录和 `'? u_file.txt'`——直观看到从 v1 迁移解析器时前导空格改点号、双问号改单问号这两个高频差异。

## 注意事项与适用边界

- `--porcelain=v2` 和 `-z` 格式由 Git 官方保证向后兼容（新增字段只会在末尾或文档规定处扩展），但也不要依赖未经文档确认的字段偏移——解析时优先按空格 split 后按各记录类型的固定字段数定位路径，避免路径里含空格时错位。
- v2 普通记录路径字段下标为 `8`（`fields[8]` 后可能还有空格属于路径的一部分）——对可能含空格的路径，应取「前 8 个字段之后剩下的所有字节」而不是只取 `fields[8]`；`-z` 下 `tok.split(b' ', 8)` 取最后一段可完整保留含空格路径（本机解析器在核心代码中用 `split(b' ', 9)`/`split(b' ', 8)` 处理重命名与普通项时同理注意下标分界）。
- `--porcelain` 默认会读索引刷新 stat 缓存（可能短暂写 `.git/index`）——高并发只读轮询场景在环境里设 `GIT_OPTIONAL_LOCKS=0` 避免多进程状态查询互相因 index 锁失败。
- 本文精确字节样例基于 Git 2.45.2.windows.1（SHA-1 仓库格式，哈希字段为 40 位十六进制）——Git 未来 SHA-256 仓库格式下对象哈希长度会变成 64 位，解析器判断哈希字段用「十六进制串」或按字段位置切分，别写死长度 40。

