---
title: ripgrep 忽略规则与覆盖顺序实测：.gitignore、--hidden、-g 与显式路径
slug: ripgrep-gitignore-hidden-glob-precedence
summary: rg 默认受隐藏、忽略规则与二进制检测约束，-g 和显式文件路径可覆盖规则，目录搜索要防 stdin 陷阱。
category: dev-basics
tools:
- ripgrep
toolVersion: ripgrep 15.1.0 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- ripgrep
- search
- gitignore
- cli
- bash
---

在代码仓库里跑 `rg foo`，结果经常让人觉得「它是不是漏了文件」：日志文件明明在硬盘上却搜不到、`.env` 文件没出现、构建目录 `build/` 里的报错信息搜不出来，加了 `-g '*.log'` 以后本以为只搜日志却又冒出别的行为。还有两种更隐蔽的情况：测试脚本在临时目录里写好了 `.gitignore` 却发现完全没生效，或者在 Python `subprocess` 里跑 `rg pattern` 不传路径参数时静默返回零结果。

这些问题几乎都来自 ripgrep 在「默认智能过滤」之上叠加的多层规则优先级。下面基于本机 Windows 上的 `ripgrep 15.1.0 (rev af60c2de9d)` 实测，把隐藏过滤、VCS 忽略文件、`.ignore`、二进制检测、`-g` 通配、`-u` 系列开关以及显式路径参数的覆盖关系逐一跑给你看。所有实验都在 Python `tempfile` 创建的临时目录中完成并自动清理，没有运行任何 `git` 命令；执行 `rg` 时以临时目录作为工作目录、参数里只写相对路径，因此下文所有输出块都是干净的相对路径结果。Windows 下 `rg` 输出路径使用反斜杠 `\`（显式传 `.` 时输出带 `.\` 前缀），代码块里保留真实输出格式，正文叙述里为阅读方便有时用 `/` 指代同一相对路径。

## 默认搜索到底过滤了什么

不传特殊参数时，`rg` 递归遍历目录树会同时启用三类过滤，外加一层内容层面的二进制检测：

1. 隐藏文件与隐藏目录过滤。凡是路径段以 `.` 开头的文件或目录（如 `.env`、`.hidden.txt`、`.hidden_dir/`），默认不进入遍历。注意 `.gitignore`、`.ignore`、`.git` 本身也都是以点开头的名字，所以在 `--files` 输出里默认看不到 `.gitignore` 文件本身。
2. 忽略文件规则过滤。这包括仓库里的 `.gitignore`、嵌套子目录里更深的 `.gitignore`、`.git/info/exclude`、用户全局 git ignore 文件，以及 ripgrep 自己的 `.ignore` 文件。它们之间有明确的优先级高低，后面的 `.gitignore` 白名单 `!` 规则还能把被前面规则排除的文件捞回来。
3. `.git` 仓库检测前提。默认情况下，`.gitignore` 和 `.git/info/exclude` 只有在 ripgrep 判定当前位于 git 工作树内时才会被读取；`.ignore` 和 `-g` 通配不受这个前提限制。这一点在不在 git 仓库里的临时测试目录里尤其容易让人误判。
4. 二进制文件内容检测。即便某个文件通过了上述文件名层面的过滤（例如 `binary.dat` 没有被任何 `.gitignore` 规则排除），在**内容搜索**时 ripgrep 还会读取内容查找 NUL 字节 `\0`，一旦判定为二进制文件，默认跳过它的内容匹配或只给出简短提示而不把二进制内容刷到屏幕上。要注意区分 `--files` 和内容搜索：`--files` 只负责列出通过过滤的文件名，根本不做二进制内容嗅探；`-l`（`--files-with-matches`）则是搜完内容后列出有匹配的文件名。

先把第 1、2、4 点在同一棵目录树上的表现差异量出来。下面这张表里的文件个数全部是本机真实输出逐行计数得到的：

| 命令（均在测试树根目录执行） | 退出码 | 输出项数 | 关键特征说明 |
| --- | --- | --- | --- |
| `rg --files` | 0 | 6 | 列出 `keep.log`、`sub\trace.log` 等白名单捞回文件，含 `binary.dat` |
| `rg --files --hidden` | 0 | 13 | 多出 `.env`、`.gitignore`、`.ignore` 和 `.git\info\exclude` 等隐藏项，仍无 `debug.log` |
| `rg --files --no-ignore-vcs` | 0 | 13 | 忽略 `.gitignore` 和 info exclude，但 `.ignore` 里的 `notes.md` 仍被排除 |
| `rg --files --no-ignore`（等同 `-u`） | 0 | 14 | `.gitignore` 与 `.ignore` 都失效，`notes.md` 出现，隐藏文件仍不出现 |
| `rg --files -uu` | 0 | 21 | 不忽略且包含隐藏文件，列出测试树全部 21 个普通文件 |
| `rg --files -uuu` | 0 | 21 | `--files` 下文件列表与 `-uu` 完全相同，也是 21 个 |
| `rg -l needle .` | 0 | 5 | 默认内容搜索只返回 5 个含 `needle` 的文本文件，不含 `binary.dat` |
| `rg -l --hidden needle .` | 0 | 8 | 返回 8 个文件，多出 `.env`、`.hidden.txt`、`.hidden_dir` 里的文件 |
| `rg -l -uu needle .` | 0 | 16 | 返回 16 个文件，仍然不含二进制的 `binary.dat` |
| `rg -l -uuu needle .` | 0 | 17 | 返回 17 个文件，比 `-uu` 多出的正是 `.\binary.dat` |

## 构造可复现测试树：规则、否定与嵌套覆盖

测试树特意设计了多层规则交叉，便于把「哪条规则起了作用」看清楚。根目录 `.gitignore` 原文如下（`text` 代码块原样展示，换行为 LF）：
```text
# root ignore rules
*.log
build/
/root_only.tmp
sub/secret.txt
!keep.log
```

子目录 `sub/.gitignore` 原文：
```text
scratch_*.tmp
!trace.log
```

另外 `.git/info/exclude` 里只有一行 `excluded_by_info.txt`，而 ripgrep 专用的 `.ignore` 文件里只有一行：
```text
notes.md
```

从规则设计上可以先推导出几个预期，再用实测验证推得对不对：

- `*.log` 排除了 `debug.log` 和 `error.log`，但 `!keep.log` 是反向包含（白名单）规则，会把根目录的 `keep.log` 重新捞回来。
- `sub/trace.log` 同样命中了根目录的 `*.log`，但 `sub/.gitignore` 更深一层，里面的 `!trace.log` 优先级高于父目录 `.gitignore` 里的普通排除规则，因此 `sub/trace.log` 也应该被保留。
- `/root_only.tmp` 开头的斜杠把它锚定在 `.gitignore` 所在目录（搜索根），所以只忽略根目录的 `root_only.tmp`，不应该忽略 `sub/root_only.tmp`。
- `build/` 末尾带斜杠表示只匹配目录，导致整个 `build/` 目录默认不被递归遍历。
- `notes.md` 没有被任何 `.gitignore` 排除，却被 `.ignore` 排除——用来区分 `--no-ignore` 与 `--no-ignore-vcs` 最方便。

下面这段 Python 脚本就是本机实测用来建树的原样代码。你可以把它保存到本地运行（例如放进一个 `tempfile` 临时目录后调用 `build_demo_tree(目录)`，用完让临时目录自动清理），不需要 `git init`，脚本只是创建了 `.git` 目录结构（包括 `.git/info/exclude`）来提供仓库标记：
```python
import os


def write_file(path, content):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(content)


def build_demo_tree(root):
    # 建立 .git 目录标记（无需执行任何 git 命令，仅让 rg 识别这是 git 工作树）
    os.makedirs(os.path.join(root, ".git", "info"), exist_ok=True)
    write_file(os.path.join(root, ".git", "info", "exclude"), "excluded_by_info.txt\n")
    write_file(
        os.path.join(root, ".gitignore"),
        "# root ignore rules\n*.log\nbuild/\n/root_only.tmp\nsub/secret.txt\n!keep.log\n",
    )
    write_file(os.path.join(root, "sub", ".gitignore"), "scratch_*.tmp\n!trace.log\n")
    write_file(os.path.join(root, ".ignore"), "notes.md\n")

    files = {
        "src/app.py": "print('needle app')\n",
        "README.md": "docs needle readme\n",
        "notes.md": "notes needle text\n",
        "debug.log": "needle debug log line\n",
        "error.log": "needle error log line\n",
        "keep.log": "needle keep log line\n",
        ".hidden.txt": "needle hidden file\n",
        ".env": "TOKEN=needle_env_secret\n",
        ".hidden_dir/config.txt": "needle hidden dir file\n",
        "build/out.txt": "needle build output\n",
        "root_only.tmp": "needle root tmp\n",
        "sub/root_only.tmp": "needle sub root tmp\n",
        "sub/secret.txt": "needle sub secret\n",
        "sub/trace.log": "needle sub trace\n",
        "sub/scratch_1.tmp": "needle scratch tmp\n",
        "excluded_by_info.txt": "needle info exclude\n",
    }
    for rel, content in files.items():
        write_file(os.path.join(root, rel), content)
    with open(os.path.join(root, "binary.dat"), "wb") as f:
        f.write(b"\x00\x01\x02binary needle payload\n")
```

每个文件里都写入了带标签的 `needle` 文本（例如 `debug.log` 内容是 `needle debug log line`，`notes.md` 内容是 `notes needle text`），唯一特殊的是 `binary.dat`：它的前三个字节是 `0x00`、`0x01`、`0x02`，后面跟着 `binary needle payload\n`，所以同时包含 NUL 字节和字符串 `needle`，专门用来测试二进制检测。

## 逐项对照：--files、--hidden、-u 与内容搜索的真实输出

先看默认的 `rg --files`（只列文件名）和默认内容搜索 `rg -l needle .`（显式传 `.` 搜索当前目录）的原始输出：
```bash
rg --files
```

（返回码 `0`，stdout 原样输出如下。）
```text
keep.log
binary.dat
README.md
src\app.py
sub\trace.log
sub\root_only.tmp
```
```bash
rg -l needle .
```

（返回码 `0`，stdout 原样输出如下。）
```text
.\keep.log
.\README.md
.\src\app.py
.\sub\root_only.tmp
.\sub\trace.log
```

两张列表一对照，前面说的 `--files` 与内容搜索的差别立刻具象化了：`--files` 有 `6` 项，其中包含 `binary.dat`；而 `rg -l needle .` 只返回 `5` 个文件，每个文件恰好有 `1` 行匹配（用 `rg -c needle .` 和 `rg --count-matches needle .` 验证也都是这 5 行 `:1`）。少的那个正是 `binary.dat`——它虽然没被 `.gitignore` 排除、也出现在了文件清单里，但内容含 NUL 字节，默认内容搜索把它过滤掉了。同时也验证了规则推导：`keep.log`、`sub\trace.log`、`sub\root_only.tmp` 都在默认结果里，而 `debug.log`、`root_only.tmp`、`sub\secret.txt`、`notes.md` 都不在。

接着看 `--hidden`、两种忽略开关和 `-u` 家族。原始输出如下：
```bash
rg --files --hidden
```

（返回码 `0`，stdout 原样输出如下。）
```text
sub\trace.log
sub\root_only.tmp
sub\.gitignore
.hidden_dir\config.txt
.hidden.txt
.gitignore
.env
.ignore
keep.log
binary.dat
README.md
src\app.py
.git\info\exclude
```

`rg --files --hidden` 输出 `13` 项，比默认的 `6` 项多了 `7` 个隐藏路径：`.env`、`.git\info\exclude`、`.gitignore`、`.hidden.txt`、`.hidden_dir\config.txt`、`.ignore` 和 `sub\.gitignore`。这里有两个非常值得注意的细节：

- `.gitignore` 依然生效！`debug.log`、`build\out.txt`、`root_only.tmp` 并没有因为加了 `--hidden` 而出现。`--hidden` 只管「点开头」这一件事，不管 `.gitignore`。
- `.git` 目录本身也是点开头，所以 `--hidden` 之后 `.git` 目录不再被当作隐藏目录跳过，里面的 `.git\info\exclude` 都被 `--files` 列了出来。不要想当然地以为「开了 `--hidden` ripgrep 也会永远屏蔽 `.git` 内部文件」；不想看 `.git` 内容就不要对 `.git` 显式传路径，或者配合 `-g '!.git'` 排除。

再对照 `--no-ignore-vcs` 和 `--no-ignore`：
```bash
rg --files --no-ignore-vcs
```

（返回码 `0`，stdout 原样输出如下。）
```text
excluded_by_info.txt
error.log
debug.log
build\out.txt
binary.dat
README.md
keep.log
root_only.tmp
sub\trace.log
sub\secret.txt
sub\scratch_1.tmp
sub\root_only.tmp
src\app.py
```
```bash
rg --files --no-ignore
```

（返回码 `0`，stdout 原样输出如下。）
```text
excluded_by_info.txt
error.log
debug.log
sub\trace.log
sub\secret.txt
sub\scratch_1.tmp
sub\root_only.tmp
notes.md
keep.log
README.md
root_only.tmp
binary.dat
build\out.txt
src\app.py
```

两个结果分别是 `13` 项和 `14` 项，相差的那一个文件恰好是 `notes.md`。原因是 `--no-ignore-vcs` 只关闭版本控制相关的忽略来源（`.gitignore`、`.git/info/exclude` 等 VCS ignore），仍然尊重 ripgrep 自己的 `.ignore`；而 `--no-ignore`（也就是单个 `-u`）把 `.ignore` 也一并关闭了。所以当你只想绕过 `.gitignore` 看看被 git 忽略的文件、却不想碰项目里刻意用 `.ignore` 做的搜索排除时，应该用 `--no-ignore-vcs` 而不是粗暴的 `-u`。

再看 `-uu` 和 `-uuu`（为节省篇幅，下面直接说明关键差异，完整命令已实测）：`rg --files -uu` 和 `rg --files -uuu` 列出的文件数都是 `21`，文件集合也完全一致——测试目录树里一共就这 21 个普通文件，所以两个命令都把整棵树的文件名全部列了出来。为什么 `-uuu` 在 `--files` 下没多列出文件，却在 `rg -l` 内容搜索里从 `16` 变成了 `17`？查 `rg --help` 对 `-u` 的说明就能对上机制：

- `-u` 一次等价于 `--no-ignore`（减少忽略过滤）。
- `-uu` 两次等价于 `--no-ignore` 加 `--hidden`（忽略规则关闭，隐藏文件也进来）。
- `-uuu` 三次在前两者的基础上再加 `--binary`（允许搜索二进制文件内容）。

`--binary` 只影响**内容搜索**遇到二进制文件时的行为，不影响 `--files` 列文件名。用内容搜索验证（`-uu` 找到 `16` 个文件、`-uuu` 找到 `17` 个文件）：
```bash
rg -l -uu needle .
```

（返回码 `0`，stdout 原样输出如下。）
```text
.\.env
.\.hidden.txt
.\build\out.txt
.\error.log
.\debug.log
.\excluded_by_info.txt
.\keep.log
.\notes.md
.\README.md
.\root_only.tmp
.\sub\root_only.tmp
.\src\app.py
.\sub\scratch_1.tmp
.\sub\secret.txt
.\sub\trace.log
.\.hidden_dir\config.txt
```
```bash
rg -l -uuu needle .
```

（返回码 `0`，stdout 原样输出如下。）
```text
.\.env
.\binary.dat
.\.hidden.txt
.\.hidden_dir\config.txt
.\debug.log
.\build\out.txt
.\error.log
.\excluded_by_info.txt
.\keep.log
.\root_only.tmp
.\README.md
.\notes.md
.\sub\root_only.tmp
.\sub\scratch_1.tmp
.\src\app.py
.\sub\secret.txt
.\sub\trace.log
```

`-uuu` 结果里多出来的正是 `.\binary.dat`。还可以直接把 `rg -l -uu --binary needle .` 跑一遍，得到的文件列表与 `-uuu` 完全相同，证明第三个 `u` 带来的增量就是 `--binary`。另外官方帮助里明确提到，`-uuu` 下仍然保留的过滤只有「跳过符号链接」（要用 `-L`/`--follow` 跟随）和「不直接打印二进制匹配内容」（只给出 `binary file matches` 提示；要把二进制当普通文本强行逐行打印，加 `-a` 即 `--text`）。所以日常想找被忽略的日志或构建产物用 `-u`，想找隐藏配置再加上隐藏开关用 `-uu`，连二进制内容也一起翻才上 `-uuu`，没必要一上来就 `-uuu` 把所有 `.git` 内部对象和缓存都扫一遍。

## -g 通配优先级、多条 -g 顺序与路径锚定

`-g`（`--glob`）是很多人用来「对抗 `.gitignore`」的常用手段，实测它的优先级确实高于 `.gitignore`：正向 `-g`（不带 `!`）既是一个包含过滤器，又是一条例外白名单规则，能把 `.gitignore` 排除的文件放进来；负向 `-g '!...'` 则能压过 `.gitignore` 里的白名单 `!` 规则。

先看 `rg --files -g '*.log'` 和 `rg --files -g '!*.log'`：
```bash
rg --files -g '*.log'
```

（返回码 `0`，stdout 原样输出如下。）
```text
error.log
debug.log
keep.log
sub\trace.log
```
```bash
rg --files -g '!*.log'
```

（返回码 `0`，stdout 原样输出如下。）
```text
binary.dat
README.md
src\app.py
sub\root_only.tmp
```

第一条 `-g '*.log'` 输出了 `4` 个文件，包含了被 `.gitignore` 用 `*.log` 明确忽略的 `debug.log` 和 `error.log`——证明 `-g` 白名单通配压过了 `.gitignore` 排除规则。与此同时，原本默认列出的 `README.md`、`src\app.py`、`binary.dat` 反而全部消失了，因为正向 `-g '*.log'` 只放匹配 `*.log` 的文件进来（`build\` 目录下的 `out.txt` 不符合 `*.log` 也没出现）。

第二条 `-g '!*.log'` 更值得品味：它输出 `4` 个非 `.log` 文件，而 `keep.log` 和 `sub\trace.log` 都不见了！要知道这两个文件之所以能出现在默认 `rg --files` 里，是因为 `.gitignore` 里专门写了 `!keep.log` 和嵌套 `!trace.log` 把它们列入了白名单。结果 `-g '!*.log'` 仍然把它们排掉了——**`-g` 通配规则整体优先于 `.gitignore` 规则**（包括 `.gitignore` 的白名单规则）。把它用到内容搜索 `rg -l -g '*.log' needle .` 上，同样能搜到那 4 个 `.log` 文件（含被 git 忽略的 `debug.log`、`error.log`）：
```bash
rg -l -g '*.log' needle .
```

（返回码 `0`，stdout 原样输出如下。）
```text
.\debug.log
.\error.log
.\keep.log
.\sub\trace.log
```

多个 `-g` 连用时，顺序非常重要：**后出现的匹配规则覆盖先出现的规则**。对比下面两组只差 `-g` 先后顺序的命令（先收拢看效果再贴原始输出）：
```bash
rg --files -g '*.log' -g '!debug.log'
```

（返回码 `0`，stdout 原样输出如下。）
```text
sub\trace.log
keep.log
error.log
```
```bash
rg --files -g '!debug.log' -g '*.log'
```

（返回码 `0`，stdout 原样输出如下。）
```text
error.log
keep.log
debug.log
sub\trace.log
```

第一条 `rg --files -g '*.log' -g '!debug.log'` 先放行全部日志再排除 `debug.log`，输出 `3` 项；第二条反过来先写 `!debug.log` 再写 `*.log`，后面的 `*.log` 又把 `debug.log` 匹配并包含回来了，输出变成 `4` 项。在 `rg` 里这跟 `.gitignore` 内部「后面的规则覆盖前面的规则」是同一套直觉，但 `-g` 的规则列表排在 `.gitignore` 之后生效，所以 `-g` 会盖过文件里的 ignore 规则。例如 `rg -l -g '*.log' -g '!keep.log' needle .` 实测只搜到 `3` 个文件，输出里的路径分别是 `debug.log`、`error.log` 和 `sub` 目录下的 `trace.log`（Windows 实际输出每行带 `.\` 前缀、内部用 `\` 分隔），`keep.log` 被后面的 `-g '!keep.log'` 去掉了。

再提醒一个只在 Windows Git Bash 里才会踩到的路径转换坑。`-g` 规则如果以 `/` 开头，比如 `-g '/root_only.tmp'` 想锚定搜索根目录的某个文件，在 Python `subprocess.run(['rg', '--files', '-g', '/root_only.tmp'])` 列表传参时实测正常返回 `root_only.tmp`；但在 Git Bash 里直接敲下面这条不加环境变量前缀的命令，实测返回码却是 `1`、stdout 为空：
```bash
rg --files -g /root_only.tmp
```

返回码 `1`，stdout 为空（无匹配或无文件列出）。

原因是 Git Bash（MSYS/Cygwin 运行环境）在启动原生 Windows 程序 `rg.exe` 时，会自动把看起来像 Unix 绝对路径的以 `/` 开头的参数改写成 Windows 盘符路径（把 `/root_only.tmp` 变成了类似当前盘根目录下的绝对路径），导致传给 `-g` 的通配串已经不是你以为的那个相对规则。单引号只控制 shell 是否去掉引号，**挡不住 MSYS 的参数路径转换**。实测在前面加 `MSYS2_ARG_CONV_EXCL='*'` 禁止这类参数转换后，命令立刻恢复正常（返回码 `0`，输出 `root_only.tmp`）：
```bash
MSYS2_ARG_CONV_EXCL='*' rg --files -g '/root_only.tmp'
```

返回码 `0`，stdout 输出：
```text
root_only.tmp
```

如果你不想记这个环境变量，写 Python 脚本用列表传参是最干净的跨 shell 方案；或者在 Git Bash 里把通配模式写成不会被当成绝对路径的形式（例如用 `./*.log` 或在规则里写不带前导斜杠的名字通配，视你的匹配意图而定）。

## 显式路径参数与 -g 的边界：为什么显式传文件总能搜到

现在验证一个非常实用、很多人凭直觉答错的问题：文件已经被 `.gitignore` 忽略时，在命令末尾显式写上它的文件名，还搜不搜得到？本机实测答案非常干脆——能搜到，而且连 `-g` 排除通配也拦不住它：
```bash
rg needle debug.log
```

（返回码 `0`，stdout 原样输出如下。）
```text
needle debug log line
```
```bash
rg -l needle debug.log error.log
```

（返回码 `0`，stdout 原样输出如下。）
```text
debug.log
error.log
```

再看把 `-g '!*.log'` 加上以后，对「显式文件参数」和「遍历目录」分别会发生什么：
```bash
rg --files -g '!*.log' debug.log
```

（返回码 `0`，stdout 原样输出如下。）
```text
debug.log
```
```bash
rg -g '!*.log' needle debug.log
```

（返回码 `0`，stdout 原样输出如下。）
```text
needle debug log line
```

`debug.log` 被 `.gitignore` 忽略、被 `-g '!*.log'` 排除，但只要它作为**文件路径参数**被点名传给 `rg`，两种情况下都照样被搜索并返回匹配内容（返回码都是 `0`）。用 `--debug` 对比默认遍历和显式传文件时的内部决策日志，原因看得更清楚。下面几行是 `rg --debug --files` 的真实 stderr 日志（只筛出了与测试文件决策有关的行，行号前缀原样保留）：
```text
rg: DEBUG|ignore::gitignore|crates\ignore\src\gitignore.rs:398: opened gitignore file: ./.ignore
rg: DEBUG|ignore::walk|crates\ignore\src\walk.rs:1942: ignoring ./debug.log: Ignore(IgnoreMatch(Gitignore(Glob { from: Some("./.gitignore"), original: "*.log", actual: "**/*.log", is_whitelist: false, is_only_dir: false })))
rg: DEBUG|ignore::walk|crates\ignore\src\walk.rs:1945: whitelisting ./keep.log: Whitelist(IgnoreMatch(Gitignore(Glob { from: Some("./.gitignore"), original: "!keep.log", actual: "**/keep.log", is_whitelist: true, is_only_dir: false })))
rg: DEBUG|ignore::walk|crates\ignore\src\walk.rs:1942: ignoring ./notes.md: Ignore(IgnoreMatch(Gitignore(Glob { from: Some("./.ignore"), original: "notes.md", actual: "**/notes.md", is_whitelist: false, is_only_dir: false })))
rg: DEBUG|ignore::walk|crates\ignore\src\walk.rs:1945: whitelisting ./sub\trace.log: Whitelist(IgnoreMatch(Gitignore(Glob { from: Some("./sub\\.gitignore"), original: "!trace.log", actual: "**/trace.log", is_whitelist: true, is_only_dir: false })))
```

日志里写得明明白白：`./debug.log` 被 `.gitignore` 里的 `original: "*.log"`（展开为 `**/*.log`，`is_whitelist: false`）判为 `ignoring`（忽略）；`./keep.log` 被 `original: "!keep.log"`（`is_whitelist: true`）判为 `whitelisting`（白名单保留）；`./notes.md` 的排除来源文件是 `./.ignore` 而非 `.gitignore`；`./sub\trace.log` 的白名单来源文件是 `./sub\.gitignore`。而对显式指定的 `rg --debug needle debug.log` 跑调试日志时，stderr 里没有任何针对 `debug.log` 的 gitignore 匹配忽略记录，直接输出匹配行 `needle debug log line`。这说明显式给出的**文件路径根**跳过了那套遍历用的忽略过滤器——ripgrep 的设计逻辑很朴素：用户已经在命令行明确点名要搜这个文件了，就不该替用户决定「这个文件不该看」。排查线上被误提交的日志、 `.gitignore` 里临时排除的配置文件时，直接 `rg 关键词 文件名` 就能搜，不需要先 `-u` 把整个目录翻个底朝天。

不过「显式路径豁免」在**目录参数**上有一条非常细的边界，不能简单记成「传了目录名目录里的一切规则都失效」。我用 `build/` 目录（被 `.gitignore` 的 `build/` 规则忽略）做了一个连续小实验：先在 `build/` 里只有 `out.txt` 时跑 `rg --files build`，然后往 `build/` 里新写一个同样含 `needle` 的 `extra.log`，再跑几条对照命令。下面每段都是该命令的真实 stdout：
```bash
rg --files build
```

返回码 `0`，stdout 输出：
```text
build\out.txt
```
```bash
rg --files build
```

返回码 `0`，stdout 输出：
```text
build\out.txt
```

往 `build` 里加了 `extra.log` 之后，`rg --files build` 依然只列出 `build\out.txt`——因为显式传入的 `build` 目录豁免了 `build/` 这条目录级忽略规则得以进入遍历，但遍历到里面的子文件 `extra.log` 时，子文件本身又命中了 `.gitignore` 的 `*.log` 文件规则，所以被过滤掉了。再看 `-g` 对目录内子文件的作用：
```bash
rg --files -g '!*.log' build
```

返回码 `0`，stdout 输出：
```text
build\out.txt
```
```bash
rg --files -g '*.log' build
```

返回码 `0`，stdout 输出：
```text
build\extra.log
```

`rg --files -g '!*.log' build` 只列出 `build\out.txt`，`extra.log` 被 `-g` 排掉了；换成正向 `rg --files -g '*.log' build` 则只列出 `build\extra.log`。也就是说：**目录参数只让目录根本身进入遍历，目录内部子项仍然照常走 `.gitignore` 和 `-g` 过滤**。但如果同时把 `build` 目录和 `build/extra.log` 这个文件分别显式写在参数里，那个被显式点名的文件又会绕过 `-g` 出现（注意下面这条同时输出带 `/` 的显式文件路径 `build/extra.log` 和遍历产生的带 `\` 的 `build\out.txt`，分隔符差异正是参数来源不同造成的）：
```bash
rg -g '!*.log' needle build build/extra.log
```

返回码 `0`，stdout 输出：
```text
build/extra.log:needle extra log in build
build\out.txt:needle build output
```

隐藏文件和隐藏目录在显式传参时遵循完全一样的逻辑。不加 `--hidden` 直接执行 `rg needle .hidden_dir` 或 `rg needle .hidden.txt` 都能搜到（输出分别是 `.hidden_dir\config.txt:needle hidden dir file` 和 `needle hidden file`），`rg --files .git` 也直接列出 `.git\info\exclude`。所以日常一句话记准：**想让忽略规则对你闭嘴，最精准的办法是把具体文件路径点名传给 `rg`，而不是对整个目录加 `-uu` 把无关的缓存、`.git` 内部文件和构建产物全放出来**。

二进制文件在显式传参时也略有不同。默认遍历时含 NUL 的 `binary.dat` 被跳过，但显式运行 `rg needle binary.dat` 时返回码是 `0`，stdout 只有一行提示：
```text
binary file matches (found "\0" byte around offset 0)
```

`rg` 找到了匹配，但检测到 `\0` 字节后拒绝把原始二进制内容直接刷到屏幕上（保护终端不被控制字符搞乱），只打印 `binary file matches` 说明命中位置和附近的偏移。如果确定要按文本处理打印出来，加 `--text`（短参数 `-a`）：实测 `rg --text needle binary.dat` 返回码 `0`，输出字节用 Python `repr` 表示为 `b'\x00\x01\x02binary needle payload\n'`（前三个控制字节原样包含在输出里）。这也解释了为什么前面 `rg -l -uuu needle .` 能把 `binary.dat` 列进 `-l` 文件名单——`-l` 只需要知道「匹配存在」，不需要打印二进制行内容。

## 两个高频排查重点：没有 .git 时不读 .gitignore，以及 stdin 管道陷阱

### 测试目录不在 git 仓库里时，.gitignore 默认不生效

这一条几乎贡献了「我写好了 `.gitignore` 为什么 `rg` 不遵守」问题的一半。ripgrep 默认只在确认搜索位置处于 git 工作树（发现 `.git` 目录或 `.git` 文件标记）时才加载 `.gitignore`；而 `.ignore` 是 ripgrep 自带的规则文件，不要求存在 git 仓库。

我在另一个独立的 `tempfile` 临时目录里只放了 `.gitignore`（内容 `*.log`）、`.ignore`（内容 `b.txt`）和三个文本文件 `a.log`、`b.txt`、`c.txt`，全部不建 `.git`，实测结果：
```bash
rg --files
```

（返回码 `0`，stdout 原样输出如下。）
```text
c.txt
a.log
```

注意这里既没有 `.git` 目录也没有 `.git` 文件：`a.log` **照样被列出了**（`.gitignore` 没生效），而 `b.txt` **没有列出**（`.ignore` 不需要 git 仓库就生效了，注意 `.gitignore` 和 `.ignore` 两个文件本身因为是点开头的隐藏文件也没被列出）。接着加 `--no-require-git`：
```bash
rg --no-require-git --files
```

（返回码 `0`，stdout 原样输出如下。）
```text
c.txt
```

加上 `--no-require-git` 后 `.gitignore` 立即生效，`a.log` 被过滤掉，只剩 `c.txt`。反过来，只要往这个目录里放一个**普通的空文件**命名为 `.git`（不是目录，模拟 git worktree 或 submodule 里的 `.git` 文本文件指针场景），不做任何其他改动，再跑默认 `rg --files` 也只输出 `c.txt` 了（实测退出码 `0`、stdout 为 `c.txt`）。如果你在 CI、解压源码包目录或临时脚本里测试 `.gitignore` 规则，一定要意识到：没有 `.git` 标记时默认就是这套行为，要么补仓库标记，要么在测试命令上加 `--no-require-git`。

### 脚本里 `rg pattern` 不传路径却搜不到文件：它在读 stdin

这是本篇最值得写进团队备忘的坑。在交互式终端里敲 `rg foo`，它会搜当前目录 `./`；但在 Python `subprocess`、CI 步骤、后台脚本里敲同样的 `rg -l needle`（不给路径参数），有时返回码是 `1`、零输出，明明当前目录下好几个文件都含 `needle`。前面我们第一次跑 `rg -l needle` 就撞上了这个现象，用 `--debug` 才看清真正原因——它根本就没去搜当前目录，而是去读标准输入（stdin）了。

ripgrep 在命令行**没有收到任何文件/目录路径参数**时，会做 stdin 启发式判断：检查 stdin 是不是可读的管道（Windows 上表现为 `is_disk=false and is_pipe=true`，Linux/macOS 上是 stdin 非 TTY 终端）。如果是可读管道，它就认为你想用类似 `grep` 的管道用法（如 `cat file | rg pattern`），于是搜索 stdin；只有当 stdin 是交互式终端或不可读，或者你**显式传了路径参数**时，才去遍历当前目录。而在自动化脚本里，父进程经常用管道连接子进程的 stdin 或给了一个已关闭的空管道，于是 `rg` 读到 EOF 什么也没搜到，按「无匹配」返回退出码 `1`——静默失败，没有任何报错文字提示你去检查路径。

下面三个实验在 Git Bash 中用显式管道喂 stdin 实测（命令、返回码和 stdout 完全可控复现）：
```bash
printf '' | rg needle
```

返回码 `1`，stdout 为空（无匹配或无文件列出）。
```bash
printf 'needle from stdin pipe\n' | rg needle
```

返回码 `0`，stdout 输出：
```text
needle from stdin pipe
```
```bash
printf 'needle from stdin pipe\n' | rg needle .
```

返回码 `0`，stdout 输出：
```text
.\keep.log:needle keep log line
.\README.md:docs needle readme
.\src\app.py:print('needle app')
.\sub\trace.log:needle sub trace
.\sub\root_only.tmp:needle sub root tmp
```

第一条 `printf '' | rg needle`：stdin 是管道且为空，搜 stdin 找不到，返回码 `1`、零输出。第二条往同一个管道里喂了 `needle from stdin pipe`：`rg needle` 立刻返回 `0` 并把管道里那行打印出来——铁证如山，它搜的是 stdin 而不是磁盘！第三条管道里仍然喂一模一样的字符串，只是把命令改成 `rg needle .`（显式多传一个 `.`）：它完全无视 stdin 里的内容，老老实实去搜当前目录磁盘上的 5 个文件并逐行打印 `.\` 开头的相对路径匹配行。`--debug` 在第一、二种情况下的 stderr 里明确打出了这几行判断日志：
```text
rg: DEBUG|rg::flags::hiargs|crates\core\flags\hiargs.rs:1092: number of paths given to search: 0
rg: DEBUG|grep_cli|crates\cli\src\lib.rs:235: for heuristic stdin detection on Windows, found that is_disk=false and is_pipe=true, and thus concluded that is_stdin_readable=true
rg: DEBUG|rg::flags::hiargs|crates\core\flags\hiargs.rs:1130: heuristic chose to search stdin
```

工作流迁移建议：凡是写进 Python 脚本、Makefile、CI 配置、定时任务里的 `rg` 目录搜索，**永远显式传 `.` 或明确的相对目录/文件参数**，例如写 `rg pattern .`、`rg --files .`、`subprocess.run(['rg', '-l', pattern, '.'])`，不要用裸的 `rg pattern` 去赌当前环境的 stdin 是不是终端。如果确实想从 stdin 搜索，就明确用管道或把路径留空并自己提供输入；如果想明确禁止 stdin 干扰，显式传路径是最直观也最符合可读性的做法。同时记住传 `.` 后输出路径前缀会变成 `.\`（Windows）或 `./`（类 Unix），下游做精确字符串匹配路径时要么统一规范化路径，要么搜索具体目录名（如 `rg pattern src` 输出前缀就是 `src/...`）。

## 边界条件与速查建议

- 覆盖顺序主线记为：显式给出的**文件路径**优先于一切隐藏、忽略与 `-g` 过滤；`-g` 通配规则（尤其是多条 `-g` 时靠后的规则）优先于 `.gitignore` / `.ignore`；深层目录的 `.gitignore` 优先于上层 `.gitignore`；`--hidden` 只放行隐藏项，`--no-ignore-vcs` 只关 VCS 忽略而保留 `.ignore`，`--no-ignore`（`-u`）才全部忽略规则一起关。
- 目录参数只豁免目录根的忽略过滤，内部子文件仍受 `.gitignore` 和 `-g` 过滤；`--files` 只按名字列文件不做二进制嗅探，内容搜索 `-l` 才会跳过二进制，`-uuu` 等价于加 `--binary` 能把二进制文件也纳入匹配名单但默认仍不直接打印二进制内容。
- 在 Windows Git Bash 里写以 `/` 开头的 `-g` 规则（如 `-g '/foo.tmp'`）会被 MSYS 路径转换改写参数导致搜不到，加引号无效；用 `MSYS2_ARG_CONV_EXCL='*'` 前缀规避，或在 Python 里用列表参数调 `rg`。
- 无 `.git` 目录或 `.git` 文件标记时 `.gitignore` 默认不读取（`.ignore` 仍生效），测试非 git 目录时加 `--no-require-git`；脚本与管道环境里调用 `rg` 做目录搜索务必显式传 `.`，避免无路径参数时被 stdin 启发式切去搜标准输入而静默返回退出码 `1`。
