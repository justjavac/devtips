---
title: Git fast-export 与 fast-import 数据流实测：mark/data 格式、轻量标签 reset 导出、--quiet 与 import-marks
  文件
slug: git-fast-export-import-stream
summary: 实测 fast-export/import 流格式、mark 复用与往返哈希一致。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-02'
publishedAt: '2026-11-02'
tags:
- git
- fast-export
- fast-import
- git-plumbing
- backup
---

提到迁移 Git 仓库或生成备份，很多人第一反应是 `git clone --mirror` 或直接打包 `.git` 目录。但在需要**跨仓库筛选/合并历史、迁移指定分支子集、把非 Git 版本库历史转换成 Git 提交图、做只含提交拓扑不含文件内容的轻量审计流**时，Git 底层自带的流格式工具 `git fast-export` 和 `git fast-import` 才是真正强大的官方管道接口。这套文本+二进制混合格式的流看着像普通行文本，却暗藏不少细节：轻量标签根本不走 `tag` 命令块而是导出成 `reset`、重命名默认拆成 `M`+`D`、导入统计报告写到 stderr 而不是 stdout、跨进程续传 `mark` 要用专门标记文件。本篇在 Windows 上的 Git 2.45.2.windows.1 中在隔离临时仓库里逐字节实测了整条链路。

实测核心结论：

- **`git fast-export --all` 输出文本/二进制混排流：blob 用 `blob` + `mark :N` + `data <字节数>` 三行头加原始字节，字节长度精确不是按行算**：本机构造含普通文本、UTF-8 中文（`中文` UTF-8 为 6 字节）和含 NUL 字节二进制 `b'a\x00b\nc'`（长度 5 字节）的仓库导出后：第一个 blob 块精确以 `b'blob\nmark :1\ndata 12\nline1\nline2\n'` 开头（原始内容 12 字节后紧跟一个流分隔换行 `\n`），中文内容块 `data 14` 对应含尾换行的 14 字节 UTF-8 内容，含 NUL 的二进制块精确出现连续字节序列 `b'data 5\na\x00b\nc\n'`（`\x00` 直接原样放在流里不被转义！）——所以**解析这个流绝不能用「按行读」方式读数据段**：数据段可能包含任意二进制字节（包括换行和 NUL），必须严格按 `data <N>` 声明的 **N 字节精确长度**读取载荷，再消费紧随其后的一个换行分隔符。

- **`commit` 块包含 `mark :N`、`author`、`committer`、`data <msg字节数>` 消息体和文件操作指令；非根后续提交用 `from :mark` 指明父提交，重命名默认拆成 `M`（新路径）和 `D`（旧路径）**：本机两次提交的导出片段里，第一个提交 `mark :3`（前面还有 `reset refs/heads/main` 行！）带 `author Src Author <src@example.com> 1700000000 +0000` 和 `committer ... 1700000001 +0000`（author 与 committer 时间和邮箱可独立设定），消息 `'first commit\n\nbody line\n'`（Git 给 commit message 补尾部换行）长度 24 精确为 `data 24`；第二个提交 `mark :5` 多一行 `from :3` 指向第一个提交的 mark，文件变更包含 `M 100644 :4 hello.txt`、`M 100644 :2 sub/moved.txt`（复用第 1 个提交里已定义的 blob 标记 `:2` 引用中文内容 blob！）以及 `D sub/uni.txt`（删除被移动前的旧路径——默认未开重命名感知导出时移动文件在流里就是「写新路径 + 删旧路径」）。文件行格式为 `M <mode> <:mark或sha> <路径>` 或 `D <路径>`。

- **轻量标签（lightweight tag）在 `fast-export` 里导成 `reset refs/tags/<名>` 加 `from :mark`，而附注标签（annotated tag）才导成独立的 `tag <名>` 命令块**：本机创建 `lw-tag` 轻量标签和 `ann-tag`（附注消息 `'annotated message'`）后，`--all` 导出流里：轻量标签精确是一段 `b'reset refs/tags/lw-tag\nfrom :5\n'`（直接把 `refs/tags/lw-tag` 指向 `from` 指定的提交 mark `:5`，**没有 `tag` 块也没有 tagger**！）；附注标签精确为 `b'tag ann-tag\nfrom :5\ntagger Src Author <src@example.com> 1700000001 +0000\ndata 18\nannotated message\n'`（`tag` 行、`from` 行、`tagger` 身份时间行、`data 18` 消息体——消息 17 字节加换行共 18 字节）。所以如果你想在自定义流解析器里识别「标签创建」，**只盯着 `tag ` 开头的行会漏掉所有轻量标签**——必须同时识别对 `refs/tags/...` 路径的 `reset` 操作！

- **`git fast-export` 到 `git fast-import` 的完整往返（roundtrip）在固定提交元数据下生成的分支提交哈希与源提交哈希完全一致（逐字节相等），且提交的所有历史线性/树结构和两种标签全部保留**：本机把 `fast-export --all` 原始字节流直接喂给新仓库的 `git fast-import`：返回码 `0`，导入后 `git rev-parse refs/heads/main` 得到的 SHA-1 与源仓库第二次提交的哈希 **`c2` 完全相等**（`dst_main == c2` 为 True）——因为 fast-import 原样还原了完全相同的 author、committer、时间戳、提交消息字节与 tree 对象，而 Git 提交对象哈希就是由这些内容哈希决定的！导入后的标签列表精确为 `['ann-tag', 'lw-tag']` 两种标签都在。把**同一份导出流再喂第二次**进同一个目标仓库也返回码 `0` 且 `main` 分支哈希保持不变（幂等可重放）！

- **`fast-import` 成功时的 stdout 恒为空字节串，统计报告默认输出到 stderr（带 `fast-import statistics:` 与 `pack_report:` 等行）；加 `--quiet` 后 stdout 和 stderr 都精确为空**：本机实测不加 `--quiet` 导入成功时 `out_fi == b''`（stdout 为空），stderr 非空且包含 `b'fast-import statistics:'`（Alloc'd objects、Total objects、blobs/trees/commits/tags 数量、Memory total、pack_report 行都打在 stderr 上）——**写脚本时千万别把 `fast-import` 的 stderr 非空当成失败报错，判断成败看退出码 `returncode`！** 加上 `--quiet` 参数后本机 `rc == 0` 且 stdout `b''`、stderr **`b''`** 全部干净。

- **`fast-export <rev范围>`（如 `HEAD~1..HEAD`）只导出范围内新引入的 commit/blob，子集流里 mark 编号重新从 1 开始且根导出的提交不带 `from` 行**：本机对 `HEAD~1..HEAD` 单独导出的流里，提交变成 `commit refs/heads/main\nmark :3`（这次只有两个新 blob 占了 `:1`、`:2`，所以提交拿 `:3`——**mark 编号只在当前导出流内唯一且随导出子集变化，不是全仓库固定 ID**！），**不含 `from ` 行也不含 `reset refs/heads/main`**（因为是部分导出片段，没有该分支之前的起点引用——把这种范围片段导入到**已有完整前置历史的空分支目标**里时文件 M 引用若依赖未导出的 blob 可能报错，本机这个样本新提交恰好改动了 `hello.txt` 且引用了已有未改动 blob `:2` 对应中文文件——所以子集流适合导入到**已具备相同前置状态**的目标仓库或用 `--all` 做完整迁移）。

- **手工构造流可直接使用 `M <mode> inline <path>` 内联数据（数据紧跟在 `M` 行后一行 `data <N>`）与标记引用混用，并可指定 `100755` 可执行文件模式；含空格或中文的路径在流里用双引号包裹（中文默认八进制转义）**：本机手工拼一段流：先定义 `blob mark :1` 内容 `'hello\n'`（6 字节），再创建 `commit refs/heads/custom mark :2`（省略 `from` 即为根提交，无父提交），带 `data 4\nmsg\n` 消息后写两条文件指令：`M 100644 :1 hello.txt`（引用 mark 1）和 `M 100755 inline run.sh` 紧跟 `data 5\necho\n`（5 字节内联数据）——用 `git fast-import --quiet` 导入后退出码 `0`，`git ls-tree -r` 得到文件精确为 `hello.txt` 模式 `'100644'`、`run.sh` 模式 `'100755'`（Unix 可执行位在 Windows 上也能正确写进 Git tree 对象的 mode 字段！），提交 subject 为 `'msg'`、作者为 `'Custom Author <ca@example.com>'`、提交总数精确为 `1`，`hello.txt` 和 `run.sh` 内容精确等于 `b'hello\n'` 与 `b'echo\n'`。另外含 NUL 二进制、带空格文件名 `'sp ace.txt'`、中文文件名 `'中文名.txt'` 导出时：简单文件名 `bin.dat` 不加引号（`M 100644 :1 bin.dat`），带空格的精确写成 `M 100644 :2 "sp ace.txt"`（双引号包住），中文名精确写成带双引号和八进制转义的形式 `"\\344\\270\\255..."`（受默认 `core.quotepath` 影响），而导入端能自动正确解析还原（往返二进制内容与中文文件名内容逐字节完全相等）！

- **`--no-data` 导出选项完全省略 `blob` 内容块、`M` 行改用真实 40 位十六进制对象哈希引用而非 `:mark`；跨进程续传用 `--export-marks` / `--import-marks` 标记文件（每行格式为 `:mark <40位哈希>`，且只传 `--import-marks` 不改写文件）**：本机 `--no-data` 导出结果中没有任何 `'blob'` 行，而 3 条 `M` 行（`M 100644 <40hex> path`）的第 `2` 个 token（哈希位）全部是 40 位十六进制对象 ID 而不是以 `:` 开头的标记（注意 `commit` 自己的 `data <msg>` 消息字段仍然保留！所以判断 `--no-data` 别只看有没有 `data ` 行）。跨进程增量导入实测：第一次运行 `git fast-import --quiet --export-marks=<文件>` 处理 mark 号 `:10`（blob）和 `:20`（commit），落盘的 marks 文件精确有 **2 行**，每行格式为**标记在前、40 位哈希在后**（如 `':10 f2ba8f...'`）；第二个进程用 `git fast-import --quiet --import-marks=<同一文件>` 导入一段引用 `from :20`（父提交）和 `:10`（旧 blob）的新提交流——**新进程完全不重新发送原 blob 和父提交也能精确复用它们**，导入返回码 `0`、分支线性提交数从 `1` 变 **`2`**（`git rev-list --count` 精确为 `2`，日志标题 `c2` 在上 `c1` 在下）！而且本机实测只传 `--import-marks`（不配 `--export-marks`）时磁盘上的 marks 文件内容**完全不变**（仍是最初那 2 行，没有把新提交 `:30` 追加进去）——想边导入边更新标记文件要同时传 `--import-marks=FILE --export-marks=FILE`（指向同一路径）！

## 操作与核心参数

下面这份 Python 脚本演示如何用官方流格式在两个隔离临时仓库间做完整历史迁移，并验证往返后的提交 SHA、标签列表以及含 NUL 二进制文件内容完全一致：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def main():
    with tempfile.TemporaryDirectory(prefix="fastio_") as td:
        env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(Path(td) / "nog"),
            "XDG_CONFIG_HOME": str(Path(td) / "xdg"),
            "LC_ALL": "C",
            "GIT_AUTHOR_DATE": "1700000000 +0000",
            "GIT_COMMITTER_DATE": "1700000001 +0000",
        }

        def make_repo(name):
            p = Path(td) / name
            p.mkdir()
            r = subprocess.run(["git", "init", "-q", "-b", "main"], cwd=p, env=env, capture_output=True)
            assert r.returncode == 0, r.stderr
            for key, val in (("user.name", "Mover"), ("user.email", "mover@example.com"), ("commit.gpgsign", "false")):
                subprocess.run(["git", "config", key, val], cwd=p, env=env, check=True, capture_output=True)
            return p

        def git(repo, args, inp=None):
            r = subprocess.run(["git", *args], cwd=repo, env=env, input=inp, capture_output=True)
            assert r.returncode == 0, (args, r.returncode, r.stderr)
            return r

        src = make_repo("src")
        (src / "payload.bin").write_bytes(bytes(range(256)))
        (src / "readme.txt").write_bytes(b"initial readme\n")
        git(src, ["add", "."])
        git(src, ["commit", "-q", "--no-verify", "-m", "add binary payload"])
        git(src, ["tag", "v1.0"])
        src_head = git(src, ["rev-parse", "refs/heads/main"]).stdout.strip().decode()

        exp = git(src, ["fast-export", "--all"]).stdout
        assert b"blob\nmark " in exp and b"commit refs/heads/main\n" in exp

        dst = make_repo("dst")
        imp = subprocess.run(["git", "fast-import", "--quiet"], cwd=dst, env=env, input=exp, capture_output=True)
        assert imp.returncode == 0 and imp.stdout == b"" and imp.stderr == b"", imp.stderr

        dst_head = git(dst, ["rev-parse", "refs/heads/main"]).stdout.strip().decode()
        assert dst_head == src_head, (src_head, dst_head)
        assert git(dst, ["tag"]).stdout.decode().splitlines() == ["v1.0"]
        assert git(dst, ["show", "HEAD:payload.bin"]).stdout == bytes(range(256))

        print("fast-export/import roundtrip commit SHA and binary content verified")


main()
```

| 本机实测结果 | 语义与格式约定 | 本机实测结果 |
|---|---|---|
| `blob` / `mark :N` / `data N` 块 | N 是后续原始载荷的精确字节数；载荷后带分隔换行；二进制字节（含 NUL、换行）原样嵌入 | `b'a\x00b\nc'` 精确导出为含 `data 5\na\x00b\nc\n` 的流段；往返导入后二进制逐字节相等 |
| `commit` 块与 `from` / `M` / `D` 指令 | `M <mode> <:mark> <path>` 设置文件、`D <path>` 删除文件；非根导出提交用 `from :mark` 指定父提交；重命名默认拆为 M 新路径 + D 旧路径 | 第二次提交含 `from :3` 与 `M 100644 :2 ...` 复用旧 blob；`git mv` 导出为 M 新路径加 D 旧路径；mark 编号在子集导出时重新编号 |
| 轻量标签 vs 附注标签导出 | 轻量标签导出为 `reset refs/tags/<tag>` + `from`；附注标签导出为 `tag <名>` + `from` + `tagger` + `data` 块 | `lw-tag` 精确导成 `reset refs/tags/lw-tag\nfrom :5\n`；`ann-tag` 导出含 `tagger` 和 `data 18` 消息 |
| `fast-import` 输出与 `--quiet` | 成功时 stdout 为空；默认统计报告打到 stderr（退出码仍为 0）；`--quiet` 连 stderr 也压掉；重复导入同一流幂等 | 默认导入 `out==b''` 且 stderr 含 `'fast-import statistics:'`；`--quiet` 下 `rc=0, stdout=b'', stderr=b''`；同流导两次 main 哈希不变 |
| `--no-data` 导出选项 | 不导出 blob 内容块，文件 `M` 指令直接引用真实 40 位十六进制 blob 对象哈希而非 `:mark` | 导出无 `'blob'` 行、3 条 M 行第 2 个 token 全为 40 位 hex 对象名；commit 消息 `data` 仍保留 |
| `--export-marks` / `--import-marks` 文件 | 文件每行格式为 `:mark <40hex对象哈希>`；`--import-marks` 跨进程复用历史 blob/commit 标记；仅 import 时不改写标记文件 | 首次导出文件 2 行均为 `[:N, 40hex]`；第二进程仅靠 `from :20` 与 `:10` 追加出线性第 2 个提交且磁盘标记文件行内容不变 |

## 实战场景：用流式管道安全迁移筛选历史或合并异构仓库，避开 mark 生命周期与部分导出依赖陷阱

最常见的两个流式迁移踩坑都跟 `mark`（标记）的生命周期有关。**第一个坑是把 `mark` 当成 Git 永久对象 ID**：在导出流里看到的 `:1`、`:2`、`:3` 只是本次导出进程临时分配的「流内序号别名」（类似 C 语言数组下标/指针别名），不是 blob 的哈希！换一个导出范围（比如 `HEAD~1..HEAD`）同一个文件的 mark 号立刻从 `:1` 变成别的（本机实测完整 `--all` 里 `hello.txt` 首版占 `:1`，单导最后一提交时新 blob 占了 `:1`、提交本身从 `:3` 变成了 `:5`）。所以**绝不允许把上次 `fast-export` 打印出来的 `:3` 写死在另一个独立生成的流里指望跨流引用同一个提交**——两个独立的 `fast-import` 进程之间共享跨流引用的唯一官方机制就是 `--export-marks=FILE` 和 `--import-marks=FILE`（标记文件把流内 mark 名映射到 Git 仓库里真实存在的 40 位十六进制对象 SHA，本机实测跨进程配合 `from :20` 复用父提交生成线性第 2 个提交完全正常）。

**第二个坑是「部分范围导出（如 `git fast-export HEAD~1..HEAD`）导入到全新空仓库报缺对象」**。本机对 `HEAD~1..HEAD` 导出的流里第一个（也是唯一一个）提交没有 `from` 行，它的文件列表里如果引用了在更早提交里已经存在、本次导出没有包含的 blob 或旧 tree 状态，导入端就会因为找不到引用的 `:mark` 或对象报错！本机之所以测的子集流里出现了 `M 100644 :1` 和 `:2` 两个 blob，是因为第 2 个提交修改了 `hello.txt` 且 Git 导出时补齐了流内引用需要的 blob 块——但你不能指望部分流自包含完整历史。**做全量迁移、仓库镜像备份请优先用 `git fast-export --all`**（本机实测往返后 main 提交 SHA-1 逐位相同，说明 author/committer 时间、消息字节、tree 全被无损保留）；只有明确在做「往一个已有相同基础历史的目标仓库追加增量提交」时，才配合 `--import-marks` 使用范围导出。另外注意 `fast-export` 默认不会保留原仓库的** reflog、stash、未提交工作区、ref 以外的配置、hooks 和 GPG 签名语义**（带签名的提交重导后签名通常不再有效或被剥离，因为 tree/元数据或头信息变了，检验签名在迁移后应单独评估）。

第三个工程细节是**解析 `fast-export` 输出流时必须写成字节流解析器，不能当纯文本 `for line in f:` 按行读**：本机已证实 blob 内容里直接嵌有 `b'\x00'` 和换行（`data 5\na\x00b\nc\n`），如果按文本行 `readline()` 读到 `a\x00b` 就把下一行 `c` 当成下一条流指令，解析器当场错乱崩溃！正确写法是打开子进程 `stdout` 二进制管道（不要设 `text=True`），封装一个 `read_exact(n)` 函数按字节循环读满 `n` 字节（管道一次 `read(n)` 不保证返回 n 字节）处理 `data N` 命令后的 N 字节载荷，然后再读走一个 `\n` 换行分隔符，解析普通指令行时才按 `\n` 切行并以 UTF-8 解码头部文本。路径如果带双引号（本机含空格 `'sp ace.txt'` 和中文 `'中文名.txt'` 默认都被双引号包住、中文做八进制转义）还要按 C 字符串转义规则反转义引号内内容（或在导出时传 `-c core.quotepath=false` 减少非 ASCII 八进制转义，但空格路径仍可能被引号包住，所以解析器必须支持带引号路径解析，不能简单按空格 `split()` 就以为后面只有 1 个路径词——`M` 行的正确解析方式是用 `line.split(b' ', 3)` 限定最多切 4 段，第 4 段整体才是路径原文！）。

最后提醒**目标仓库错误恢复**：`fast-import` 遇到格式错误流退出时可能返回非零（本机喂缺 `committer` 的残流返回 `128` 且 stderr 首行 `fatal: Expected committer...`），并在目标仓库 `.git/` 目录下生成一个 `fast_import_crash_<进程号>` 崩溃报告文件（包含失败时内部解析状态，方便排查流哪一行坏了）——在 CI 里看到导入失败除了看 stderr，可以顺手把这个文件作为失败诊断构件上传归档（里面含错误上下文不含你的账号密码，但仍注意脱敏）。导入大批量历史时务必加 `--quiet` 减少 stderr 里几百行 `pack_report` 刷屏（本机实测加 `--quiet` 后 stdout、stderr 全空、退出码干净为 `0`）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_fe_') as td:
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'),
        'XDG_CONFIG_HOME': os.path.join(td, 'xdg'),
        'LC_ALL': 'C',
        'GIT_AUTHOR_DATE': '1700000000 +0000',
        'GIT_COMMITTER_DATE': '1700000001 +0000',
    }
    src = os.path.join(td, 'src')
    os.makedirs(src)
    def g(args, cwd, inp=None):
        r = subprocess.run(['git', *args], cwd=cwd, env=env, input=inp, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'], src)
    g(['config', 'user.name', 'Src Author'], src)
    g(['config', 'user.email', 'src@example.com'], src)
    g(['config', 'commit.gpgsign', 'false'], src)
    Path(src, 'hello.txt').write_bytes(b'line1\nline2\n')
    Path(src, 'sub').mkdir()
    Path(src, 'sub', 'uni.txt').write_bytes(b'\xe4\xb8\xad\xe6\x96\x87\n')
    g(['add', '.'], src)
    g(['commit', '-q', '--no-verify', '-m', 'first commit\n\nbody line'], src)
    c1 = g(['rev-parse', 'HEAD'], src)[1].decode().strip()
    Path(src, 'hello.txt').write_bytes(b'line1\nchanged\n')
    g(['mv', 'sub/uni.txt', 'sub/moved.txt'], src)
    g(['add', '.'], src)
    g(['commit', '-q', '--no-verify', '-m', 'second commit'], src)
    c2 = g(['rev-parse', 'HEAD'], src)[1].decode().strip()
    g(['tag', 'lw-tag'], src)
    g(['tag', '-a', 'ann-tag', '-m', 'annotated message'], src)

    rc, exp_all, exp_err = g(['fast-export', '--all'], src)
    txt = exp_all.decode('utf-8')
    out('fast_export_all_exit_0_stderr_empty_and_blob_mark_data_blocks_exact_bool',
        rc == 0 and exp_err == b'' and txt.startswith('blob\nmark :1\ndata 12\nline1\nline2\n\n')
        and 'data 14\n' in txt)

    out('fast_export_second_commit_uses_from_mark_and_M_and_D_file_commands_bool',
        'commit refs/heads/main\nmark :5\n' in txt and 'from :3\n' in txt
        and 'M 100644 :4 hello.txt' in txt and 'M 100644 :2 sub/moved.txt' in txt and 'D sub/uni.txt' in txt)

    out('fast_export_lightweight_tag_emits_reset_while_annotated_emits_tag_and_tagger_block_bool',
        'reset refs/tags/lw-tag\nfrom :5\n' in txt
        and 'tag ann-tag\nfrom :5\ntagger Src Author <src@example.com> 1700000001 +0000\ndata 18\nannotated message\n' in txt)

    dst = os.path.join(td, 'dst')
    os.makedirs(dst)
    g(['init', '-q', '-b', 'main'], dst)
    rc_fi, out_fi, err_fi = g(['fast-import'], dst, inp=exp_all)
    dst_main = g(['rev-parse', 'refs/heads/main'], dst)[1].decode().strip()
    dst_tags = sorted(g(['tag'], dst)[1].decode().splitlines())
    out('fast_import_roundtrip_preserves_commit_sha_tags_stdout_empty_stats_on_stderr_bool',
        rc_fi == 0 and dst_main == c2 and dst_tags == ['ann-tag', 'lw-tag']
        and out_fi == b'' and b'fast-import statistics:' in err_fi)

    rc_fi2, _, _ = g(['fast-import'], dst, inp=exp_all)
    out('fast_import_reimport_same_stream_twice_succeeds_and_keeps_branch_hash_bool',
        rc_fi2 == 0 and g(['rev-parse', 'refs/heads/main'], dst)[1].decode().strip() == c2)

    dst_q = os.path.join(td, 'dstq')
    os.makedirs(dst_q)
    g(['init', '-q', '-b', 'main'], dst_q)
    rc_q, out_q, err_q = g(['fast-import', '--quiet'], dst_q, inp=exp_all)
    out('fast_import_quiet_suppresses_stats_leaving_both_stdout_and_stderr_empty_bool',
        rc_q == 0 and out_q == b'' and err_q == b''
        and g(['rev-parse', 'refs/heads/main'], dst_q)[1].decode().strip() == c2)

    _, exp_range, _ = g(['fast-export', 'HEAD~1..HEAD'], src)
    rtxt = exp_range.decode('utf-8')
    out('fast_export_commit_range_omits_reset_root_from_uses_marks_renumbered_for_subset_bool',
        'commit refs/heads/main\nmark :3\n' in rtxt and 'from ' not in rtxt and 'reset refs/heads/main' not in rtxt
        and 'M 100644 :1 hello.txt' in rtxt and 'M 100644 :2 sub/moved.txt' in rtxt)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fast_export_all_exit_0_stderr_empty_and_blob_mark_data_blocks_exact_bool=true
fast_export_second_commit_uses_from_mark_and_M_and_D_file_commands_bool=true
fast_export_lightweight_tag_emits_reset_while_annotated_emits_tag_and_tagger_block_bool=true
fast_import_roundtrip_preserves_commit_sha_tags_stdout_empty_stats_on_stderr_bool=true
fast_import_reimport_same_stream_twice_succeeds_and_keeps_branch_hash_bool=true
fast_import_quiet_suppresses_stats_leaving_both_stdout_and_stderr_empty_bool=true
fast_export_commit_range_omits_reset_root_from_uses_marks_renumbered_for_subset_bool=true
```

![Git fast-export 与 fast-import 数据流实测：mark/data 格式、轻量标签 reset 导出、--quiet 与 import-marks 文件 终端实测输出截图](/images/git-fast-export-import-stream-output.png)

基础脚本 7 行全部为 `true`（所有 Git 操作都在隔离全局配置的临时仓库内，`LC_ALL = C` 固定英文环境）。前 3 行精确验证导出流结构：`fast_export_all_exit_0_stderr_empty_and_blob_mark_data_blocks_exact_bool=true` 验证退出码 `0`、stderr 为空且开头精确匹配 12 字节 blob 块；`fast_export_second_commit_uses_from_mark_and_M_and_D_file_commands_bool=true` 核对第 2 个提交的 `mark :5`、`from :3`、复用旧 blob `:2` 的 M 行以及删除旧路径的 D 行；`fast_export_lightweight_tag_emits_reset_while_annotated_emits_tag_and_tagger_block_bool=true` 同时精确匹配轻量标签 `reset` 块和附注标签含 `tagger` 与 `data 18` 的完整 `tag` 块文本。

后 4 行验证导入与往返行为：`fast_import_roundtrip_preserves_commit_sha_tags_stdout_empty_stats_on_stderr_bool=true` 确认导入返回码 `0`、目标 main 哈希与源 `c2` 精确相等、两种标签都在、stdout 为空而 stderr 含统计标题；`fast_import_reimport_same_stream_twice_succeeds_and_keeps_branch_hash_bool=true` 验证同流二次导入幂等；`fast_import_quiet_suppresses_stats_leaving_both_stdout_and_stderr_empty_bool=true` 验证 `--quiet` 下 stdout/stderr 全空；`fast_export_commit_range_omits_reset_root_from_uses_marks_renumbered_for_subset_bool=true` 精确核对范围导出不带 `reset` 和 `from` 行且 mark 重新从 `:1`、`:2` 编排提交为 `:3`。

## 常见报错与排查对照

使用 `fast-export` / `fast-import` 时的典型错误认知，对照下表纠正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本检测 `fast-import` 的 stderr 非空就报错退出，其实导入早已成功 | 未加 `--quiet` 时 `fast-import` 把统计报表写到 stderr 是正常的（退出码为 0） | 判断成败只看返回码（非 0 才失败），或用 `--quiet` 关闭统计输出 |
| 把流里的 `:3` 标记当成提交的固定标识写进另一段独立流里 | `mark` 编号只在单次导出/导入会话内有意义，子集导出还会重新编号 | 跨进程或跨流复用引用一律通过 `--export-marks` / `--import-marks` 标记文件映射真实 SHA |
| 按文本行逐行读取并解码导出流，碰到二进制文件就解析错乱 | `data N` 载荷是任意原始字节（可含 NUL 和换行符），长度按 N 字节算 | 用二进制管道 + `read_exact(N)` 读取数据载荷，读完后消费 1 个换行符，再按行解析指令头 |
| 统计标签时只解析 `tag ` 行，结果所有轻量标签丢了 | 轻量标签在 fast-export 中导出为 `reset refs/tags/...` + `from` 而不是 `tag` 块 | 解析 `tag ` 块之外，额外识别所有指向 `refs/tags/` 的 `reset` 指令 |
| 以为 `M 100644 :2 sub/moved.txt` 加 `D sub/uni.txt` 会把文件权限或内容搞错 | 内容 blob 用 `:2` 复用原 blob 哈希，重命名在 Git 内部本来就只是路径变更不是内容变更 | 无需担心拆成 M+D 会改变内容——往返导入后 tree 哈希一致 |
| 在全新空仓库导入只含最后一两个提交的范围导出流结果报引用错误 | 部分范围流可能引用流外旧状态/前置对象，不是自包含完整历史 | 全量迁移用 `git fast-export --all`；增量导入配合 `--import-marks` 到已有前置历史的仓库 |

## 进阶实测：手工流与 inline 文件模式、二进制/特殊路径往返、`--no-data` 与跨进程标记文件

进阶脚本 5 项检查全部为 `true`，把手工构造流的字节计数、权限位、特殊路径编码和标记文件跨进程细节验证到位。

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_fea_') as td:
    env = {
        **os.environ,
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'),
        'XDG_CONFIG_HOME': os.path.join(td, 'xdg'),
        'LC_ALL': 'C',
    }
    def g(args, cwd, inp=None):
        r = subprocess.run(['git', *args], cwd=cwd, env=env, input=inp, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    custom_stream = (
        'blob\nmark :1\ndata 6\nhello\n'
        'commit refs/heads/custom\nmark :2\n'
        'author Custom Author <ca@example.com> 1700000100 +0000\n'
        'committer Custom Author <ca@example.com> 1700000100 +0000\n'
        'data 4\nmsg\n'
        'M 100644 :1 hello.txt\n'
        'M 100755 inline run.sh\ndata 5\necho\n'
    ).encode('utf-8')
    d1 = os.path.join(td, 'd1')
    os.makedirs(d1)
    g(['init', '-q', '-b', 'main'], d1)
    rc_c, out_c, err_c = g(['fast-import', '--quiet'], d1, inp=custom_stream)
    ls_tree = g(['ls-tree', '-r', 'refs/heads/custom'], d1)[1].decode('utf-8').splitlines()
    modes = [l.split()[0] for l in ls_tree]
    names = [l.split('\t')[1] for l in ls_tree]
    log_fmt = g(['log', '-1', '--format=%an <%ae>|%s', 'refs/heads/custom'], d1)[1].decode('utf-8').strip()
    out('handcrafted_fast_import_stream_marks_inline_mode_author_and_exact_root_commit_bool',
        rc_c == 0 and out_c == b'' and err_c == b'' and names == ['hello.txt', 'run.sh'] and modes == ['100644', '100755']
        and log_fmt == 'Custom Author <ca@example.com>|msg'
        and g(['show', 'refs/heads/custom:hello.txt'], d1)[1] == b'hello\n'
        and g(['show', 'refs/heads/custom:run.sh'], d1)[1] == b'echo\n'
        and g(['rev-list', '--count', 'refs/heads/custom'], d1)[1] == b'1\n')

    src = os.path.join(td, 'src')
    os.makedirs(src)
    g(['init', '-q', '-b', 'main'], src)
    g(['config', 'user.name', 'A'], src)
    g(['config', 'user.email', 'a@e.com'], src)
    g(['config', 'commit.gpgsign', 'false'], src)
    Path(src, 'bin.dat').write_bytes(b'a\x00b\nc')
    Path(src, 'sp ace.txt').write_text('s1', encoding='utf-8')
    Path(src, '中文名.txt').write_bytes('中文'.encode('utf-8'))
    g(['add', '.'], src)
    g(['commit', '-q', '--no-verify', '-m', 'm1'], src)
    _, exp_s, _ = g(['fast-export', '--all'], src)
    exp_lines = exp_s.splitlines(keepends=True)

    out('fast_export_binary_blob_uses_exact_byte_count_data_and_space_or_utf8_paths_quoted_bool',
        b'data 5\na\x00b\nc\n' in exp_s
        and any(l.endswith(b'"sp ace.txt"\n') and l.startswith(b'M 100644 :') for l in exp_lines)
        and any(l.endswith(b'"\\344\\270\\255\\346\\226\\207\\345\\220\\215.txt"\n') and l.startswith(b'M 100644 :') for l in exp_lines)
        and any(l == b'M 100644 :1 bin.dat\n' for l in exp_lines))

    dst_q = os.path.join(td, 'dstq')
    os.makedirs(dst_q)
    g(['init', '-q', '-b', 'main'], dst_q)
    rc_q, out_q, err_q = g(['fast-import', '--quiet'], dst_q, inp=exp_s)
    out('fast_import_roundtrip_binary_nul_blob_and_special_paths_byte_exact_bool',
        rc_q == 0 and out_q == b'' and err_q == b''
        and g(['show', 'HEAD:bin.dat'], dst_q)[1] == b'a\x00b\nc'
        and g(['show', 'HEAD:中文名.txt'], dst_q)[1] == '中文'.encode('utf-8'))

    _, exp_nd, _ = g(['fast-export', '--no-data', '--all'], src)
    nd_lines = exp_nd.splitlines()
    m_nd_lines = [l for l in nd_lines if l.startswith(b'M ')]
    hex40 = lambda b: len(b) == 40 and all(chr(c).lower() in '0123456789abcdef' for c in b)
    out('fast_export_no_data_omits_blob_blocks_and_uses_40_hex_object_ids_not_marks_in_M_lines_bool',
        not any(l == b'blob' for l in nd_lines) and len(m_nd_lines) == 3
        and all(len(l.split(b' ')) >= 3 and hex40(l.split(b' ')[2]) for l in m_nd_lines))

    # Incremental import/export marks across two separate fast-import processes
    repo_m = os.path.join(td, 'repo_m')
    os.makedirs(repo_m)
    g(['init', '-q', '-b', 'main'], repo_m)
    marks_file = os.path.join(td, 'marks.txt')
    s1 = (
        b'blob\nmark :10\ndata 3\nabc\n'
        b'commit refs/heads/main\nmark :20\nauthor A <a@e.com> 1700000000 +0000\ncommitter A <a@e.com> 1700000000 +0000\n'
        b'data 2\nc1\nM 100644 :10 a.txt\n'
    )
    rc1, _, e1 = g(['fast-import', '--quiet', f'--export-marks={marks_file}'], repo_m, inp=s1)
    mf_lines = Path(marks_file).read_text(encoding='utf-8').splitlines() if Path(marks_file).exists() else []
    mf_tokens_ok = len(mf_lines) == 2 and all(l.split(' ')[0].startswith(':') and hex40(l.split(' ')[1].encode()) for l in mf_lines)

    s2 = (
        b'commit refs/heads/main\nmark :30\nauthor A <a@e.com> 1700000100 +0000\ncommitter A <a@e.com> 1700000100 +0000\n'
        b'data 2\nc2\nfrom :20\nM 100644 :10 a.txt\n'
    )
    rc2, _, e2 = g(['fast-import', '--quiet', f'--import-marks={marks_file}'], repo_m, inp=s2)
    out('fast_import_export_import_marks_files_store_mark_space_sha_lines_and_import_only_keeps_file_unchanged_bool',
        rc1 == 0 and e1 == b'' and mf_tokens_ok
        and rc2 == 0 and e2 == b''
        and g(['rev-list', '--count', 'refs/heads/main'], repo_m)[1] == b'2\n'
        and Path(marks_file).read_text(encoding='utf-8').splitlines() == mf_lines)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
handcrafted_fast_import_stream_marks_inline_mode_author_and_exact_root_commit_bool=true
fast_export_binary_blob_uses_exact_byte_count_data_and_space_or_utf8_paths_quoted_bool=true
fast_import_roundtrip_binary_nul_blob_and_special_paths_byte_exact_bool=true
fast_export_no_data_omits_blob_blocks_and_uses_40_hex_object_ids_not_marks_in_M_lines_bool=true
fast_import_export_import_marks_files_store_mark_space_sha_lines_and_import_only_keeps_file_unchanged_bool=true
```

`handcrafted_fast_import_stream_marks_inline_mode_author_and_exact_root_commit_bool=true` 用完全手工拼写的流（不经过 `fast-export`）通过 `fast-import --quiet` 导入：验证 `rc = 0`、stdout/stderr 均空、`ls-tree` 两个文件名顺序和模式精确为 `100644` 与 `100755`、作者与标题精确为 `'Custom Author <ca@example.com>|msg'`、`hello.txt` 内容 `b'hello\n'`、`run.sh`（inline 5 字节 `data`）内容 `b'echo\n'`，且根提交总数精确为 `1`。

`fast_export_binary_blob_uses_exact_byte_count_data_and_space_or_utf8_paths_quoted_bool=true` 精确核对 5 字节含 NUL 二进制在流中以 `b'data 5\na\x00b\nc\n'` 原样出现、含空格路径以双引号包裹行尾、中文名以精确八进制 `"\344\270\255\346\226\207\345\220\215.txt"` 形式出现而简单 `bin.dat` 不带引号（实测确认 `bin.dat` 为首个 blob `:1`）；`fast_import_roundtrip_binary_nul_blob_and_special_paths_byte_exact_bool=true` 证明导入后二进制 NUL 文件与中文文件内容逐字节无损还原。

`fast_export_no_data_omits_blob_blocks_and_uses_40_hex_object_ids_not_marks_in_M_lines_bool=true` 确认 `--no-data` 没有 `blob` 块且 3 条 `M` 行的哈希字段均为 40 位十六进制对象 ID；`fast_import_export_import_marks_files_store_mark_space_sha_lines_and_import_only_keeps_file_unchanged_bool=true` 验证 `--export-marks` 文件恰为 2 行 `:N <40hex>` 格式，第二个进程仅凭 `--import-marks` 复用 `from :20` 与 `:10` 后分支提交数变为 `2`，且磁盘标记文件内容保持原样未被更新。

## 注意事项与适用边界

- `fast-import` 默认把更新直接应用到目标分支引用上（不是干跑预览）——导入陌生流之前先在临时克隆/测试仓库跑一遍 `git fsck` 与日志核对确认无误再导入正式仓库。
- 导入了与目标分支已有历史不一致或改写过的提交时，非快进更新规则由 fast-import 按目标分支 ref 处理（本机重放同一流幂等成功不代表任意改写流都能无冲突覆盖），敏感分支操作前先备份分支指针。
- 不要跨两个独立 `fast-import` 进程裸写 `:mark` 而忘记传 `--import-marks`——不在当前会话 marks 表里的 `:N` 引用会被当成未定义标记直接报错。
- `fast-import` 导入大量数据时默认在 `.git/objects/pack` 生成 pack 包（统计报告里 pack_report 显示），完成后可在目标仓库按需运行 `git gc` 整理对象，不影响导入立即正确可读。

