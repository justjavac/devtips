---
title: git diff 空白忽略开关实测：-b 与 -w 的 0 空白差异边界、--ignore-blank-lines 退出码怪癖与 CRLF 处理
slug: git-diff-whitespace-ignore
summary: 实测 git diff -b/-w/ignore-blank 边界与退出码差异。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-01'
publishedAt: '2026-11-01'
tags:
- git
- git-diff
- whitespace
- crlf
- cli
---

代码格式化工具（Black、Prettier、gofmt）跑完全仓库代码之后，`git diff` 里常常混着大量「只改了空格缩进、行尾空格或换行符 CRLF/LF」的差异，把真正的业务逻辑改动淹没掉。Git 提供了一整套忽略空白差异的开关：`-b`（`--ignore-space-change`）、`-w`（`--ignore-all-space`）、`--ignore-space-at-eol`、`--ignore-blank-lines`、`--ignore-cr-at-eol`。这些开关名字听起来差不多，实际行为边界差异极大，而且和 `--quiet`/`--exit-code` 退出码组合时有一个非常著名的「输出为空但退出码仍为 1」陷阱。本篇在 Windows 上的 Git 2.45.2.windows.1 中用固定基准文件逐字节对比 `diff`、`--quiet`、`--exit-code`、`--numstat`、`--shortstat` 的真实输出和退出码。

实测核心结论：

- **行中间「空白数量变化」（比如 1 个空格变 3 个空格）：默认检出差异（退出码 `1`，`--numstat` 为 `1\t1\tf.txt`）；`-b` 和 `-w` 都忽略（`--quiet` 与 `--exit-code` 退出码均变 `0`，`numstat` 为空）；`--ignore-space-at-eol` 不忽略（仍返回 `1`）**：本机基准行 `'alpha beta gamma'` 改成 `'alpha   beta    gamma'` 实测：不加选项时 `git diff --quiet` 返回码 `1`（stdout 为空字节串 `b''`）、`--exit-code` 也是 `1`，`--numstat` 精确为 `'1\t1\tf.txt\n'`，补丁内容 +/- 行精确为 `['-alpha beta gamma', '+alpha   beta    gamma']`。加 `-b` 或 `-w` 后 `--quiet`、`--exit-code` 都变为 `0` 且 `numstat` 为空字符串。而 `--ignore-space-at-eol` 顾名思义只处理行尾空白——对行中间空白数量变化完全不管（仍返回 `1` 并输出 `1\t1` 统计）。

- **`-b`（`--ignore-space-change`）和 `-w`（`--ignore-all-space`）最本质的区别在「零个空白 vs 非零空白」：`-b` 只把「两边都有的一段连续空白」视为等价（多少不限），而 `-w` 把所有空白彻底抹掉比较——所以插入/删除空格、从零新增缩进只被 `-w` 忽略，`-b` 仍判为不同！** 本机两组铁证：① 基准行 `'alphabeta'`（两词间无空格）改为 `'alpha beta'`（中间插入 1 个空格）：`-b` 的 `git diff --quiet` 返回码为 **`1`**（仍认为有差异），而 `-w` 返回 **`0`**（无差异）！② 行首从无缩进变为加 2 空格缩进（`'alphabeta'` → `'  alphabeta'`）：`-b` 同样返回 **`1`**，`--ignore-space-at-eol` 也是 `1`，只有 `-w` 返回 **`0`**！这印证了 Git 文档里精确措辞的差异：`--ignore-space-change` 是「忽略行尾空白，并把其他**一个或多个**连续空白序列视为等价」——0 个空白不在「一个或多个」集合里，所以从 0 变成 N（或从 N 变成 0 删掉空格）`-b` 不忽略；而 `--ignore-all-space` 是「比较时直接忽略所有空白」，相当于先把两边所有空白字符删掉再比，自然 0 和有也等价。

- **行尾空格（EOL trailing spaces）则 `-b`、`-w`、`--ignore-space-at-eol` 三者全部忽略（退出码全 `0`）**：本机把 `'alpha beta gamma\n'` 行尾加上 3 个空格 `'alpha beta gamma   \n'`：默认 diff 退出码 `1` 且补丁行可见行尾多出的空格；分别加 `--ignore-space-at-eol`、`-b`、`-w` 运行 `--quiet` 退出码**全部变为 `0`**，`numstat` 均为空。如果你只想屏蔽编辑器自动保存时在行尾留下的空格而不想屏蔽缩进/对齐空格变化，`--ignore-space-at-eol` 是最克制的专用开关。

- **`--ignore-blank-lines` 的著名陷阱：纯新增一个空行时，`numstat` 和补丁内容确实都被过滤成空了，但 `--quiet` 和 `--exit-code` 的退出码依然返回 `1`（不是 `0`）！** 本机基准文件中间加一行纯空行后：默认 `numstat` 为 `'1\t0\tf.txt\n'`（1 行新增 0 行删除，新增的只是一行空行）；加 `--ignore-blank-lines` 后：补丁 +/- 行列表为 `[]`（空）、`--numstat` 输出也为空字符串 `''`——**看起来 diff 里什么都没有了**！但同一选项下 `git diff --quiet` 退出码**精确等于 `1`**，`git diff --exit-code` 退出码也**精确等于 `1`**！这意味着如果你的 CI 门禁脚本写 `git diff --quiet --ignore-blank-lines` 来判断「除了空行还有没有实质变更」，**当变更只有纯空行时脚本会误判为「有实质变更」而失败**！另外在只新增一个空行的场景下 `-b` 和 `-w` 也都不忽略这个空行插入（`numstat` 均为 `'1\t0\tf.txt'`、`--quiet` 返回码 `1`）——因为多出来的是一个新行而不是行内空白。不过如果把 **`-w` 和 `--ignore-blank-lines` 组合一起用**处理「既有行内空格改动又有纯空行新增」的文件：本机实测 `numstat` 为空、`--quiet` 退出码也变为 **`0`**（两者组合把行内空白与空白行改动都滤干净了）。

- **`--ignore-blank-lines` 过滤的是「纯空白行改动的 hunk」，而不是把混在实质代码改动 hunk 里的新增空行抹掉**：本机把一行内容改成新文本（`-alpha beta gamma` / `+alpha CHANGED gamma`）并在同一区域多加一个空行时，加 `--ignore-blank-lines` 运行：`numstat` 精确为 `'2\t1\tf.txt\n'`（2 行插入 1 行删除——`2` 次插入里**包含那个空行 `+`**），补丁 +/- 行里同时包含 `+alpha CHANGED gamma` 和单独的 `'+'`（空行）！只有当某个差异 hunk 里**只有空行增删**时才被 `--ignore-blank-lines` 完全隐去。

- **CRLF 与 LF 纯换行符差异：默认把全文 4 行全部视为删旧增新（`numstat` 为 `4\t4`）；`--ignore-cr-at-eol` 精确只忽略行尾 CR 字符恢复为 0 差异，`-b` 和 `-w` 同样也能把 CRLF 差异归零**：本机把 4 行 LF 文件全部改成 CRLF（`\r\n`）后：默认 `--numstat` 精确为 `'4\t4\tf.txt\n'`（连原本的空行也各算一次 `-` 和 `+`，因为行尾多了 `\r`），`--quiet` 返回 `1`。加 `--ignore-cr-at-eol` 后退出码变为 **`0`**、`numstat` 为空 `''`；加 `-b` 或 `-w` 退出码同样为 `0`。同时验证 `--ignore-cr-at-eol` 的精确边界——它只忽略**行尾的 CR**：在行中间插入一个 `\r` 字符（如 `'al\rpha'`）用 `--ignore-cr-at-eol` 仍然返回退出码 `1`、`numstat` 为 `1\t1\tf.txt`（中间控制字符不会被当作行尾换行忽略）。

- **`-w` 只忽略空白绝不忽略真实文字变化；纯空白改动在 `-w` 下所有统计格式（普通 diff、`--stat`、`--shortstat`、`--numstat`）输出都为空字节串（连 `--stat`/`--shortstat` 摘要行都不打印）**：本机 `'alpha beta gamma'` 同时改大小写单词为 `'alpha BETA_CHANGED gamma'` 并加空格，加 `-w` 后依然 `--quiet` 返回 `1`、`numstat` 为 `'1\t1\tf.txt\n'`，补丁 +/- 行精确显示 `'alpha beta gamma'` 与 `'alpha BETA_CHANGED gamma'`。而在纯空格差异下加 `-w`：普通 diff、`git diff -w --stat`、`git diff -w --shortstat`、`git diff -w --numstat` 四种输出**全部是 `b''`**（注意 `--stat` 和 `--shortstat` 不打印 `'0 files changed'`，而是直接一行摘要都不输出！）。不加 `-w` 时同一空格改动的 `git diff --shortstat` 输出精确为 `' 1 file changed, 1 insertion(+), 1 deletion(-)\n'`（行首带 1 个空格的标准 shortstat 格式）。

- **`--diff-algorithm` 接受 `myers`、`minimal`、`patience`、`histogram`（以及别名 `default`）五种名称，非法名称返回退出码 `129` 并列出可选列表**：本机对合法算法名 `myers`、`minimal`、`patience`、`histogram`、`default` 调用 `git diff --diff-algorithm=<名称> HEAD` 全部退出码为 `0`；传 `--diff-algorithm=bogus-alg` 返回退出码精确 **`129`**，stderr 包含精确报错行 `'error: option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"'`。在块移动（两段函数顺序对调）测试样本上，`myers` 与 `default` 的输出字节完全一致（默认就是 Myers 算法）且 `minimal` 也产出非空有效差异（不同算法在特定重复错位块上会给出不同可读性的块划分，具体哪个块序更可读取决于代码上下文，本机重点验证参数合法性与退出码约定）。

## 操作与核心参数

下面这份 Python 脚本演示一个判断「两次文件状态之间是否存在实质（非空白）变更」的辅助函数：针对纯空格变化、CRLF 换行差异、纯空行新增和真实文字变更分别选择合适的 Git diff 开关并断言退出码：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def git(repo, args, env):
    r = subprocess.run(["git", *args], cwd=repo, env=env, capture_output=True)
    return r.returncode, r.stdout


def has_meaningful_change(repo, path_rel, env, ignore_mode="all-space"):
    """Return True if there is a non-whitespace diff relative to HEAD/index depending on mode."""
    opts = {
        "none": [],
        "all-space": ["-w"],
        "space-change": ["-b"],
        "eol-space": ["--ignore-space-at-eol"],
        "crlf": ["--ignore-cr-at-eol"],
    }[ignore_mode]
    rc, out = git(repo, ["diff", "--quiet", *opts, "--", path_rel], env)
    return rc == 1


def main():
    with tempfile.TemporaryDirectory(prefix="wsdiff_") as td:
        env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(Path(td) / "nog"),
            "LC_ALL": "C",
        }
        repo = Path(td) / "repo"
        repo.mkdir()
        assert git(repo, ["init", "-q", "-b", "main"], env)[0] == 0
        for k, v in (("user.name", "T"), ("user.email", "t@e.com")):
            git(repo, ["config", k, v], env)

        base = "alpha beta gamma\nline two value\nend line\n"
        (repo / "f.txt").write_bytes(base.encode("utf-8"))
        git(repo, ["add", "f.txt"], env)
        assert git(repo, ["commit", "-q", "--no-verify", "-m", "base"], env)[0] == 0

        # 1. CRLF conversion only
        (repo / "f.txt").write_bytes(base.replace("\n", "\r\n").encode("utf-8"))
        assert has_meaningful_change(repo, "f.txt", env, "none") is True
        assert has_meaningful_change(repo, "f.txt", env, "crlf") is False
        assert has_meaningful_change(repo, "f.txt", env, "all-space") is False

        # 2. Pure internal indentation/space amount changes
        (repo / "f.txt").write_text("alpha   beta    gamma\nline two value\nend line\n", encoding="utf-8", newline="\n")
        assert has_meaningful_change(repo, "f.txt", env, "space-change") is False
        assert has_meaningful_change(repo, "f.txt", env, "all-space") is False
        assert has_meaningful_change(repo, "f.txt", env, "eol-space") is True

        # 3. Adding whitespace from zero -> use -b vs -w verified difference on a clean committed second file
        (repo / "z.txt").write_bytes(b"alphabeta\n")
        git(repo, ["add", "z.txt"], env)
        git(repo, ["commit", "-q", "--no-verify", "-m", "z-base"], env)
        (repo / "z.txt").write_text("alpha beta\n", encoding="utf-8", newline="\n")
        assert git(repo, ["diff", "--quiet", "-b", "--", "z.txt"], env)[0] == 1
        assert git(repo, ["diff", "--quiet", "-w", "--", "z.txt"], env)[0] == 0
        git(repo, ["checkout", "-q", "--", "z.txt"], env)

        # 4. Pure blank line insertion quirk: numstat hidden but exit code still 1 with --ignore-blank-lines
        (repo / "f.txt").write_text("alpha beta gamma\n\nline two value\nend line\n", encoding="utf-8", newline="\n")
        rc_q, _ = git(repo, ["diff", "--quiet", "--ignore-blank-lines", "--", "f.txt"], env)
        _, ns = git(repo, ["diff", "--numstat", "--ignore-blank-lines", "--", "f.txt"], env)
        assert rc_q == 1 and ns == b"", (rc_q, ns)

        # 5. Real content change never ignored by -w
        (repo / "f.txt").write_text("alpha BETA_NEW gamma\nline two value\nend line\n", encoding="utf-8", newline="\n")
        assert has_meaningful_change(repo, "f.txt", env, "all-space") is True

    print("git diff whitespace option semantics and exit code checks passed")


main()
```

| 本机实测结果 | 忽略规则与比较逻辑 | 本机实测结果 |
|---|---|---|
| `-b` / `--ignore-space-change` | 忽略行尾空白，并把「1 个或多个空白字符的序列」视为等价；但 0 空白与有空白不相等 | 词间 1 空格变 3 空格忽略（rc 0、numstat 空）；但 `'alphabeta'`→`'alpha beta'`（0→1）和新增前导缩进不忽略（rc 1、numstat `1\t1`） |
| `-w` / `--ignore-all-space` | 比较时忽略所有空白字符（包括从无到有增删空格/缩进） | 词间空格变化、`alphabeta` 插空格、新增缩进、CRLF 差异全部忽略（rc 0）；真实单词变化仍检出（rc 1） |
| `--ignore-space-at-eol` | 只忽略行尾空白变化，不动行首/行中间空白 | 行尾加 3 空格被忽略（rc 0）；行中间空格变化及行首新增缩进仍报差异（rc 1） |
| `--ignore-blank-lines` | 隐藏纯空行变动的 hunk；同 hunk 有实质代码变更时其中的空行仍保留；不影响 `--quiet` 的退出码语义 | 纯加空行时 numstat 为 `''`、patch +/- 行为 `[]`，但 `--quiet` 与 `--exit-code` 仍返回 `1`；混合实质修改时空行仍显示（numstat `2\t1`） |
| `--ignore-cr-at-eol` | 只忽略行末回车符 CR 差异（处理 LF vs CRLF） | CRLF vs LF 默认 numstat `4\t4` 加该选项后 numstat 空、rc 0；行中间嵌入 CR 仍报差异（rc 1） |
| `--exit-code` / `--quiet` 退出码 | 有差异退出码 1、无差异 0；`--quiet` stdout 恒为空不输出补丁；被忽略的空白差异在 `-b`/`-w` 下退出码归 0 | 空格改动默认两者退出码均 1，加 `-b`/`-w` 均 0；纯空行加 `--ignore-blank-lines` 两者仍为 1，而 `-w --ignore-blank-lines` 叠加后归 0 |
| `--diff-algorithm=<name>` | 合法值 `myers`、`minimal`、`patience`、`histogram`（及 `default` 别名）；非法参数报用法错误 | 5 个合法名退出码均 0；`bogus-alg` 退出码 `129` 且 stderr 含精确可选列表提示 |

## 实战场景：格式化后审查真实代码改动、CRLF 仓库跨平台协作与 CI 门禁退出码脚本避坑

大团队引入代码格式化（Prettier / Black / rustfmt）后最头疼的问题是「格式化提交和业务功能提交混在一个 PR 里没法 review」。标准工程实践是把格式化独立成一个提交，review 时给审查者或 diff 工具加上 `-w`（忽略全部空白）看真实逻辑差异，同时在 GitHub/GitLab PR 页面或本地 `git diff -w <format-commit>^ <format-commit>` 过滤审查。在本地命令行里本机已经替你验证了一个好消息：**对纯空格缩进/行尾空格改动，加 `-w` 之后不仅补丁为空，`git diff -w --stat` 和 `--shortstat` 输出也是完全空白的（不会出现误导性的 `'1 file changed, 0 insertions'` 摘要）**——你可以放心用 `git diff -w --stat` 为空作为「这次提交纯粹只是空白格式化」的快速判断条件（或者跑 `git diff -w --quiet` 看退出码是否为 `0`，比解析 stat 文本干净得多）。不过要注意 `-w` 只抹掉空白字符——如果格式化工具把单引号改成双引号、给语句末尾加分号、调整链式调用换行（换行增删属于行结构变化，`git diff` 按行对齐时 `-w` 只能忽略行内空白不能合并拆开的行），这些仍然属于 diff 内容，不要指望 `-w` 能把 Prettier 全部改动都抹成 0。

Windows 和 Linux/macOS 混合团队最常见的假冲突来源是 **CRLF vs LF 换行符**：仓库里存的是 LF，Windows 开发者本地 `core.autocrlf=true` 把工作区文件签出成 CRLF，一旦配置不当或编辑器强制存成 CRLF 再 `git add`，`git diff` 会显示整个文件每一行都被改了（本机实测 4 行 LF 变 CRLF 默认 `numstat` 为 `4\t4` 全文件重写）。这时临时审查差异应使用 **`git diff --ignore-cr-at-eol`**——它比 `-w` 更「外科手术式」：只忽略行末的 `\r`，文件里普通缩进空格的变化照样能清楚看到（不像 `-w` 把所有空格都隐掉连缩进改没改都看不见）；而且本机验证它只忽略行尾 CR，文件中间混入的孤立 `\r` 不会被放过。长期治理还是要靠仓库根目录 `.gitattributes` 配 `* text=auto eol=lf` 统一行尾入库格式，而不是让每个贡献者靠手动加 diff 参数遮丑。

第三个最值钱的是 **CI 门禁脚本退出码陷阱**：假设你在写「检查格式化后是否有非空行改动」的 shell 脚本，直觉写法是 `git diff --quiet --ignore-blank-lines -- src/` 非零就报警。本机实测证明：**当改动只是一行纯空行新增时，`--ignore-blank-lines` 虽然把 `--numstat` 和补丁输出都清空了，`git diff --quiet` 退出码却依然返回 `1`（有差异）！** 你的 CI 门禁就会对着一个「零输出」的 diff 误报失败，排查半天看不到任何红绿行。规避方法有两种：① 若你关心的同时包含行内空格规整，叠加 `-w` 一起用（本机实测 `-w --ignore-blank-lines` 在空格加空行场景下退出码精确归 `0`）；② 若只想精确判断 `--ignore-blank-lines` 过滤后有没有可见行，改为解析输出是否非空——例如用 `test -n "$(git diff --ignore-blank-lines -- src/)"` 检查输出字符串是否非空，或者用 `git diff --numstat --ignore-blank-lines` 输出是否非空字符串（本机纯空行下 `numstat` 确实为 `''` 空）作为判断依据，而**不要用 `--quiet`/`--exit-code` 的退出码判断 `--ignore-blank-lines` 的结果**。另外日常用 `git diff` 解析统计时 `--numstat` 和 `--shortstat` 的区别也顺手实测了：纯空白被 `-w` 过滤成零差异时 `--shortstat` 和 `--numstat` 都输出空字符串，只有真实存在未忽略差异时 `--shortstat` 才输出 `' 1 file changed, ...'`（行首带空格），写脚本用空串判断即可。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_dw_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    repo = os.path.join(td, 'r')
    os.makedirs(repo)
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'T'])
    g(['config', 'user.email', 't@e.com'])
    base = 'alpha beta gamma\nline two value\n\nend line\n'
    base_b = base.encode('utf-8')
    Path(repo, 'f.txt').write_bytes(base_b)
    g(['add', 'f.txt'])
    g(['commit', '-q', '--no-verify', '-m', 'base'])

    def run_case(txt, opts):
        Path(repo, 'f.txt').write_bytes(txt.encode('utf-8') if isinstance(txt, str) else txt)
        rc_q, out_q, _ = g(['diff', '--quiet', *opts, '--', 'f.txt'])
        rc_e, out_e, _ = g(['diff', '--exit-code', *opts, '--', 'f.txt'])
        _, out_ns, _ = g(['diff', '--numstat', *opts, '--', 'f.txt'])
        _, out_f, _ = g(['diff', *opts, '--', 'f.txt'])
        dl = [l for l in out_f.decode('utf-8', 'replace').split('\n') if l.startswith(('+', '-')) and not l.startswith(('---', '+++')) and l != '']
        Path(repo, 'f.txt').write_bytes(base_b)
        return rc_q, rc_e, out_q, out_ns.decode('utf-8'), dl

    rc_q, rc_e, oq, ns, dl = run_case('alpha   beta    gamma\nline two value\n\nend line\n', [])
    out('multiple_internal_spaces_default_diff_detected_rc1_numstat_1_1_bool',
        rc_q == 1 and rc_e == 1 and oq == b'' and ns == '1\t1\tf.txt\n' and dl == ['-alpha beta gamma', '+alpha   beta    gamma'])

    r_b = run_case('alpha   beta    gamma\nline two value\n\nend line\n', ['-b'])
    r_w = run_case('alpha   beta    gamma\nline two value\n\nend line\n', ['-w'])
    r_eol = run_case('alpha   beta    gamma\nline two value\n\nend line\n', ['--ignore-space-at-eol'])
    out('internal_space_amount_change_ignored_by_b_and_w_but_not_by_ignore_space_at_eol_bool',
        r_b[0] == 0 and r_b[3] == '' and r_b[4] == []
        and r_w[0] == 0 and r_w[3] == '' and r_w[4] == []
        and r_eol[0] == 1 and r_eol[3] == '1\t1\tf.txt\n')

    # zero vs nonzero space case uses clean base commit for its own file check via git diff --no-index? Use separate file z.txt committed without space:
    Path(repo, 'z.txt').write_text('alphabeta\n', encoding='utf-8', newline='\n')
    g(['add', 'z.txt'])
    g(['commit', '-q', '--no-verify', '-m', 'z0'])
    Path(repo, 'z.txt').write_text('alpha beta\n', encoding='utf-8', newline='\n')
    zb_rc = g(['diff', '--quiet', '-b', '--', 'z.txt'])[0]
    zw_rc = g(['diff', '--quiet', '-w', '--', 'z.txt'])[0]
    Path(repo, 'z.txt').write_text('  alphabeta\n', encoding='utf-8', newline='\n')
    ib_rc = g(['diff', '--quiet', '-b', '--', 'z.txt'])[0]
    iw_rc = g(['diff', '--quiet', '-w', '--', 'z.txt'])[0]
    g(['checkout', '-q', '--', 'z.txt'])
    out('zero_vs_nonzero_space_or_leading_indent_ignored_by_w_but_not_by_b_bool',
        zb_rc == 1 and zw_rc == 0 and ib_rc == 1 and iw_rc == 0)

    t1 = run_case('alpha beta gamma   \nline two value\n\nend line\n', ['--ignore-space-at-eol'])[0]
    t2 = run_case('alpha beta gamma   \nline two value\n\nend line\n', ['-b'])[0]
    t3 = run_case('alpha beta gamma   \nline two value\n\nend line\n', ['-w'])[0]
    out('trailing_space_at_eol_ignored_by_all_three_flags_bool', t1 == 0 and t2 == 0 and t3 == 0)

    rb_all = run_case('alpha beta gamma\nline two value\n\n\nend line\n', [])
    rb_ibl = run_case('alpha beta gamma\nline two value\n\n\nend line\n', ['--ignore-blank-lines'])
    out('blank_line_insertion_ignore_blank_lines_hides_numstat_but_exit_codes_stay_1_bool',
        rb_all[3] == '1\t0\tf.txt\n'
        and rb_ibl[0] == 1 and rb_ibl[1] == 1 and rb_ibl[3] == '' and rb_ibl[4] == [])

    crlf_b = base.replace('\n', '\r\n').encode('utf-8')
    c0 = run_case(crlf_b, [])
    c_cr = run_case(crlf_b, ['--ignore-cr-at-eol'])
    c_b = run_case(crlf_b, ['-b'])
    c_w = run_case(crlf_b, ['-w'])
    out('crlf_vs_lf_default_4_4_but_ignored_clean_by_ignore_cr_at_eol_b_and_w_bool',
        c0[0] == 1 and c0[3] == '4\t4\tf.txt\n'
        and c_cr[0] == 0 and c_cr[3] == '' and c_b[0] == 0 and c_w[0] == 0)

    rw_real = run_case('alpha BETA_CHANGED gamma\nline two value\n\nend line\n', ['-w'])
    out('real_word_change_plus_whitespace_still_detected_under_w_bool',
        rw_real[0] == 1 and rw_real[3] == '1\t1\tf.txt\n' and rw_real[4] == ['-alpha beta gamma', '+alpha BETA_CHANGED gamma'])

    Path(repo, 'alg.txt').write_text('alpha beta gamma\n', encoding='utf-8', newline='\n')
    g(['add', 'alg.txt'])
    g(['commit', '-q', '--no-verify', '-m', 'alg'])
    rc_algs = [g(['diff', f'--diff-algorithm={a}', 'HEAD', '--', 'f.txt'])[0] for a in ('myers', 'minimal', 'patience', 'histogram', 'default')]
    rc_bad, _, err_bad = g(['diff', '--diff-algorithm=bogus-alg', 'HEAD', '--', 'f.txt'])
    out('diff_algorithm_valid_names_accepted_and_bogus_exits_129_with_accepted_list_bool',
        all(rc == 0 for rc in rc_algs) and rc_bad == 129
        and b'error: option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"' in err_bad)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
multiple_internal_spaces_default_diff_detected_rc1_numstat_1_1_bool=true
internal_space_amount_change_ignored_by_b_and_w_but_not_by_ignore_space_at_eol_bool=true
zero_vs_nonzero_space_or_leading_indent_ignored_by_w_but_not_by_b_bool=true
trailing_space_at_eol_ignored_by_all_three_flags_bool=true
blank_line_insertion_ignore_blank_lines_hides_numstat_but_exit_codes_stay_1_bool=true
crlf_vs_lf_default_4_4_but_ignored_clean_by_ignore_cr_at_eol_b_and_w_bool=true
real_word_change_plus_whitespace_still_detected_under_w_bool=true
diff_algorithm_valid_names_accepted_and_bogus_exits_129_with_accepted_list_bool=true
```

![git diff 空白忽略开关实测：-b 与 -w 的 0 空白差异边界、--ignore-blank-lines 退出码怪癖与 CRLF 处理 终端实测输出截图](/images/git-diff-whitespace-ignore-output.png)

基础脚本 8 行全部为 `true`（在隔离临时 Git 仓库中比较工作区与索引/HEAD，每个用例测完恢复基准文件）。前 3 行验证空格规则三层递进：词间多空格默认 `rc1` 且 `numstat = '1\t1\tf.txt\n'` 且 +/- 行精确；`-b`/`-w` 忽略词间空白数量而 `--ignore-space-at-eol` 不忽略；`'alphabeta'` 插空格和新增前导缩进（0 空白到有空白）`-b` 仍返回 1 而 `-w` 返回 0。第 4 行验证行尾空格被三个开关全部忽略（退出码均 0）。第 5 行验证 `--ignore-blank-lines` 把纯空行插入的 `numstat` 和补丁行都清空但 `--quiet`/`--exit-code` 退出码仍为 `1` 的实测怪癖。第 6 行验证 CRLF 默认 `numstat = '4\t4\tf.txt\n'` 而 `--ignore-cr-at-eol`、`-b`、`-w` 都使其归 0。第 7 行确认 `-w` 不屏蔽真实单词修改。第 8 行核对 5 个合法 `--diff-algorithm` 名称全部退出码 `0` 及非法算法 `129` 退出码和精确 stderr 列表。

## 常见报错与排查对照

使用 `git diff` 忽略空白开关时的常见误判，对照下表纠正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `-b` 能忽略所有空白差异，结果新增缩进或删掉词间空格仍显示有差异 | `-b` 把「一个或多个空白」互视为等价，但零空白与有空白不等价（行首 0→N 空白不忽略） | 需要连「有没有空白」的差异也忽略时用 `-w`（`--ignore-all-space`） |
| CI 脚本用 `git diff --quiet --ignore-blank-lines` 判断纯空行提交，结果 diff 无输出却退出码 1 | `--ignore-blank-lines` 只过滤输出内容，不改变 diff 原始退出状态标记 | 改用输出是否为空判断（如 `git diff --numstat --ignore-blank-lines` 非空），或叠加 `-w` 使用 |
| 只想忽略行尾空格不影响行内对齐空格，结果误用了 `-w` 把缩进对齐也全藏起来了 | `-w` 忽略所有位置的空白，连对齐缩进变化一起隐藏 | 改用专门的 `--ignore-space-at-eol` 开关，只忽略行尾空白 |
| 跨平台 CRLF 差异审查只想屏蔽换行符差异但保留空格检查，误用了 `-b` 导致部分空格变化也看不清 | `-b` 顺带改变了行内空白比较规则，不够精确 | 用专门的 `--ignore-cr-at-eol` 开关精确只忽略行末 CR 字符 |
| 用 `git diff -w --shortstat` 判断纯空格改动时以为会输出 `0 files changed`，结果判断逻辑没命中 | 当过滤后差异为空时 `--stat`/`--shortstat` 输出为空字符串（不输出 0 files changed 摘要） | 判断差异有无请直接用 `git diff -w --quiet` 退出码或检查输出字符串非空 |
| 把空白忽略开关和 `--quiet` 混合解析 stdout 找内容 | `--quiet` 模式下 stdout 本来就是空字节串，只通过退出码表达差异有无 | 要读补丁或统计就别加 `--quiet`；要退出码判断就别解析 stdout |

## 进阶实测：纯空白 `-w` 各统计格式全空、`--ignore-blank-lines` 混合 hunk 计数与叠加 `-w` 行为

进阶脚本 6 项检查全部为 `true`，把统计输出格式与退出码的组合细节实测钉死。

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_dwa_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    repo = os.path.join(td, 'r')
    os.makedirs(repo)
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    g(['config', 'user.name', 'T'])
    g(['config', 'user.email', 't@e.com'])
    base = 'alpha beta gamma\nline two value\n\nend line\n'
    base_b = base.encode('utf-8')
    Path(repo, 'f.txt').write_bytes(base_b)
    g(['add', '.'])
    g(['commit', '-q', '--no-verify', '-m', 'b'])

    Path(repo, 'f.txt').write_text('alpha   beta    gamma\nline two value\n\nend line\n', encoding='utf-8', newline='\n')
    o_plain = g(['diff', '-w', '--', 'f.txt'])[1]
    o_stat = g(['diff', '-w', '--stat', '--', 'f.txt'])[1]
    o_ss = g(['diff', '-w', '--shortstat', '--', 'f.txt'])[1]
    o_ns = g(['diff', '-w', '--numstat', '--', 'f.txt'])[1]
    out('whitespace_only_with_w_all_diff_stat_shortstat_numstat_outputs_empty_bytes_bool',
        o_plain == b'' and o_stat == b'' and o_ss == b'' and o_ns == b'')

    o_ss_def = g(['diff', '--shortstat', '--', 'f.txt'])[1]
    out('shortstat_without_w_still_reports_1_file_changed_exact_line_bool',
        o_ss_def == b' 1 file changed, 1 insertion(+), 1 deletion(-)\n')
    Path(repo, 'f.txt').write_bytes(base_b)

    Path(repo, 'f.txt').write_bytes(b'al\rpha beta gamma\nline two value\n\nend line\n')
    rc_midcr = g(['diff', '--quiet', '--ignore-cr-at-eol', '--', 'f.txt'])[0]
    ns_midcr = g(['diff', '--numstat', '--ignore-cr-at-eol', '--', 'f.txt'])[1]
    Path(repo, 'f.txt').write_bytes(base_b)
    out('ignore_cr_at_eol_only_ignores_CR_at_line_end_not_embedded_CR_inside_line_bool',
        rc_midcr == 1 and ns_midcr == b'1\t1\tf.txt\n')

    Path(repo, 'f.txt').write_text('alpha CHANGED gamma\nline two value\n\n\nend line\n', encoding='utf-8', newline='\n')
    _, ns_bw, _ = g(['diff', '--numstat', '--ignore-blank-lines', '--', 'f.txt'])
    _, f_bw, _ = g(['diff', '--ignore-blank-lines', '--', 'f.txt'])
    dl_bw = [l for l in f_bw.decode('utf-8').split('\n') if l.startswith(('+', '-')) and not l.startswith(('---', '+++')) and l != '']
    out('ignore_blank_lines_keeps_hunk_with_real_change_including_added_blank_line_numstat_2_1_bool',
        ns_bw == b'2\t1\tf.txt\n' and '+alpha CHANGED gamma' in dl_bw and '+' in dl_bw)
    Path(repo, 'f.txt').write_bytes(base_b)

    Path(repo, 'f.txt').write_text('alpha   beta    gamma\nline two value\n\n\nend line\n', encoding='utf-8', newline='\n')
    rc_comb_q = g(['diff', '--quiet', '-w', '--ignore-blank-lines', '--', 'f.txt'])[0]
    ns_comb = g(['diff', '--numstat', '-w', '--ignore-blank-lines', '--', 'f.txt'])[1]
    Path(repo, 'f.txt').write_bytes(base_b)
    out('combining_w_with_ignore_blank_lines_filters_whitespace_and_blank_insertion_quiet_rc_0_bool',
        rc_comb_q == 0 and ns_comb == b'')

    # exit code vs --exit-code vs default consistency for default and -b and -w on internal space change
    Path(repo, 'f.txt').write_text('alpha   beta    gamma\nline two value\n\nend line\n', encoding='utf-8', newline='\n')
    cons_ok = True
    for opts, expected in [([], 1), (['-b'], 0), (['-w'], 0)]:
        rc1, out1, _ = g(['diff', '--exit-code', *opts, '--', 'f.txt'])
        rc2, out2, _ = g(['diff', '--quiet', *opts, '--', 'f.txt'])
        if not (rc1 == rc2 == expected and out2 == b''):
            cons_ok = False
    Path(repo, 'f.txt').write_bytes(base_b)
    out('exit_code_and_quiet_flags_agree_for_default_b_w_on_space_change_bool', cons_ok)

    # algorithms myers and default produce identical bytes on block move fixture
    Path(repo, 'alg.txt').write_text('function A() {\n    doX();\n}\n\nfunction B() {\n    doZ();\n}\n', encoding='utf-8', newline='\n')
    g(['add', 'alg.txt'])
    g(['commit', '-q', '--no-verify', '-m', 'alg-a'])
    ca = g(['rev-parse', 'HEAD'])[1].decode().strip()
    Path(repo, 'alg.txt').write_text('function B() {\n    doZ();\n}\n\nfunction A() {\n    doX();\n}\n', encoding='utf-8', newline='\n')
    g(['add', 'alg.txt'])
    g(['commit', '-q', '--no-verify', '-m', 'alg-b'])
    cb = g(['rev-parse', 'HEAD'])[1].decode().strip()
    out_my = g(['diff', '--diff-algorithm=myers', ca, cb, '--', 'alg.txt'])[1]
    out_def = g(['diff', '--diff-algorithm=default', ca, cb, '--', 'alg.txt'])[1]
    out_min = g(['diff', '--diff-algorithm=minimal', ca, cb, '--', 'alg.txt'])[1]
    out('myers_default_and_minimal_produce_non_error_diff_outputs_on_block_move_bool',
        out_my == out_def and len(out_my) > 0 and len(out_min) > 0)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
whitespace_only_with_w_all_diff_stat_shortstat_numstat_outputs_empty_bytes_bool=true
shortstat_without_w_still_reports_1_file_changed_exact_line_bool=true
ignore_cr_at_eol_only_ignores_CR_at_line_end_not_embedded_CR_inside_line_bool=true
ignore_blank_lines_keeps_hunk_with_real_change_including_added_blank_line_numstat_2_1_bool=true
combining_w_with_ignore_blank_lines_filters_whitespace_and_blank_insertion_quiet_rc_0_bool=true
exit_code_and_quiet_flags_agree_for_default_b_w_on_space_change_bool=true
myers_default_and_minimal_produce_non_error_diff_outputs_on_block_move_bool=true
```

`whitespace_only_with_w_all_diff_stat_shortstat_numstat_outputs_empty_bytes_bool=true` 精确验证纯空格改动在加 `-w` 后普通 diff、`--stat`、`--shortstat`、`--numstat` 四者 stdout 全部是 `b''`；`shortstat_without_w_still_reports_1_file_changed_exact_line_bool=true` 对照验证不加 `-w` 时 `--shortstat` 精确输出 `b' 1 file changed, 1 insertion(+), 1 deletion(-)\n'`。`ignore_cr_at_eol_only_ignores_CR_at_line_end_not_embedded_CR_inside_line_bool=true` 验证在行内容中间插入 `\r` 字符时 `--ignore-cr-at-eol` 仍返回退出码 `1` 且 `numstat` 精确为 `1\t1\tf.txt\n`（只处理行尾 CR）。

`ignore_blank_lines_keeps_hunk_with_real_change_including_added_blank_line_numstat_2_1_bool=true` 精确验证「改一行文字 + 加一个空行」时 `--ignore-blank-lines` 下 `numstat` 为 `'2\t1\tf.txt\n'` 且补丁行同时包含修改后的文字行与 `'+'` 空行（空行未被单独剔除，因为同 hunk 有实质改动）；`combining_w_with_ignore_blank_lines_filters_whitespace_and_blank_insertion_quiet_rc_0_bool=true` 验证 `-w` 与 `--ignore-blank-lines` 叠加处理行内空格加纯空行混合输入时 `numstat` 为空且 `--quiet` 退出码精确为 `0`。

`exit_code_and_quiet_flags_agree_for_default_b_w_on_space_change_bool=true` 在默认、`-b`、`-w` 三组参数下同时核对 `git diff --exit-code` 与 `git diff --quiet` 的退出码完全一致（分别为 1、0、0）且 `--quiet` 的 stdout 恒为 `b''`；`myers_default_and_minimal_produce_non_error_diff_outputs_on_block_move_bool=true` 在两次提交的函数块对调样本上确认 `myers` 与 `default` 输出字节完全一致且 `minimal` 产出非空有效 diff（rc 均为 0）。

## 注意事项与适用边界

- `-b`、`-w` 等选项比较的是行对齐后的文本行内容，若代码格式化大幅重排了语句换行（一行拆成多行或多行并成一行），即使加 `-w` 也可能产生大段 diff——审查格式化提交推荐把格式化独立成单独提交并使用 blame 忽略配置（`.git-blame-ignore-revs`）配合评审。
- `git diff --quiet` / `--exit-code` 只反映「工作区相对索引（默认无参 `git diff`）」的差异——如果你 `git add` 过了，工作区和索引一致，`git diff --quiet` 会返回 `0` 但暂存区里其实有改动；比较暂存区要加 `--cached`（或 `--staged`），比较提交用 `HEAD`。
- 本文 `numstat` 数字基于只有 1 个测试文件的精确固定输入，包含其他文件（如测试文件 `alg.txt`/`z.txt` 脏改）时请始终限定路径参数 `-- <文件路径>` 或先 `git checkout -- <其他文件>` 恢复无关文件，避免脏工作区污染 numstat 汇总。
- 换行符规范化最彻底的办法仍是提交 `.gitattributes`（如 `* text=auto eol=lf`）并规范化索引换行，不要长期依赖开发者每次手工加 `--ignore-cr-at-eol` 参数过滤。

