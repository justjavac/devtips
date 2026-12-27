---
title: ripgrep 替换预览与安全落盘：rg -r 陷阱、-U 跨行匹配与 --pcre2 环视
slug: ripgrep-replace-preview-multiline-pcre2
summary: -r 只预览不改文件，同名重定向会清空文件；批量改写用 -l 配合临时文件写回，跨行与环视用 -U 和 -P。
category: dev-basics
tools:
- ripgrep
toolVersion: ripgrep 15.1.0 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- ripgrep
- regex
- cli
- bash
- python
---

在终端里搜索代码只是 `rg` 的一半本领，`rg -r`（`--replace`）加上 `-U` 和 `-P` 以后经常被人拿来当批量重构工具用。但这里藏着三个很容易酿成事故的误解：以为 `rg -r` 会直接把文件改掉；以为用 `>` 把结果写回就能「安全落盘」；以及把跨行匹配、捕获组引用和普通文本替换混为一谈。

本篇全部基于本机 Windows 上的 `ripgrep 15.1.0` 实测（其中 PCRE2 小节在运行前先确认了本机 ripgrep 编译时启用了 `+pcre2` 特性，实测 `--pcre2` 可用）。所有修改文件的操作都在 Python `tempfile` 临时目录内完成并核对前后文件字节与 SHA-256，演示结束后临时目录清理，仓库文件不受影响。

## -r 只是替换预览，不改文件，而且只打印命中行

先用一个只有 `5` 行、`62` 字节的 `notes.txt` 做实验，文件内容逐行是 `name=alpha`、一行不含 `name=` 的 `plain line keep me`、`name=beta`、`name=gamma` 和一行 `other text`（全部 LF 换行，原始字节串为 `b'name=alpha\nplain line keep me\nname=beta\nname=gamma\nother text\n'`，SHA-256 为 `c46cb37cbb36d4b635f3cad440a9f30e8783c0d8fc6e0cdc50263ec1384546d5`）。

对它执行替换预览命令：
```bash
rg -r 'user_$1' 'name=(\w+)' notes.txt
```

真实 stdout 只有三行：
```text
user_alpha
user_beta
user_gamma
```

返回码为 `0`。跑完之后我们再读 `notes.txt` 的原始字节并算哈希：文件字节数仍然是 `62`，SHA-256 仍然是 `c46cb37cbb36d4b635f3cad440a9f30e8783c0d8fc6e0cdc50263ec1384546d5`（前后哈希完全相同，`file_unchanged=True`）。`rg -r` 的语义从设计上就是**预览替换后的匹配内容并输出到标准输出**，它连打开文件写入的动作都没有。

这段真实输出同时揭示了第二个关键事实：`rg -r` 打印出来的**不是替换后的完整文件内容**，而只是**命中了正则的那些行**经替换后的样子！原文件有 `5` 行，预览输出只有 `3` 行——第 `2` 行 `plain line keep me` 和第 `5` 行 `other text` 因为没有匹配 `name=(\w+)`，连出现在预览里的资格都没有。加上 `-n` 行号再看，这一点更直观：行号会从 `1` 跳到 `3` 再跳到 `4`。这个「只输出命中行」的特性平时用来快速看替换效果非常爽，但下面会看到，一旦跟重定向 `>` 混在一起就是数据丢失的放大器。

第三个细节是关于 `$` 与反斜杠在替换模板里的语法。很多从 sed、awk 或 Python `re.sub` 转过来的人随手写 `-r 'user_\1'`，结果本机实测输出是下面这样（字面原样输出）：
```text
user_\1
user_\1
user_\1
```

`rg` 的替换模板里**不认反斜杠 `\1` 当捕获组**，反斜杠被当成普通字符原样输出；捕获组引用必须写美元符号 `$1` 或 `${1}`（`$0` 则表示整个正则匹配到的完整文本，实测 `-r '<$0>' '\d+'` 把 `item12` 变成了 `item<12>`）。反过来，在**正则模式参数**里做反向引用匹配（如匹配重复词 `\b(\w+)\s+\1\b`）是模式语法，和替换模板语法是两套规则，别因为替换写 `$1` 就把模式里的反向引用也写错（默认正则引擎对模式内 `\1` 的处理见后面 `--pcre2` 部分）。

## 为什么重定向同名文件会清空数据，绕到临时文件再 mv 也照样丢行

### 直接 `>` 覆盖原文件：在 rg 读取前文件已被截成 0 字节

既然 `-r` 只往 stdout 打，很多人第一反应就是写：
```bash
rg -r 'user_$1' 'name=(\w+)' notes.txt > notes.txt
```

千万不要在真数据上试这条命令。我在本机 Git Bash（GNU bash 5.3）里拿一份复制出来的牺牲文件 `sacrifice.txt` 实测了这条重定向（先复制同样 `62` 字节的内容）：执行前 `sacrifice.txt` 是 **`62` 字节**，执行后文件大小变成了 **`0` 字节**，`rg` 内层退出码为 `1`、stderr 无任何报错。

原因不在 `rg`，而在 **shell 对 `>` 的处理时机**：当 bash 解析到 `> sacrifice.txt` 时，它会在启动子进程 `rg` **之前**就用写模式和截断标志（`O_TRUNC`）打开目标文件，这一刻磁盘上的 `sacrifice.txt` 已经被清零了。随后 `rg` 启动去读 `sacrifice.txt` 这个输入文件时，读到的已经是一个 `0` 字节空文件，自然搜不到任何匹配（所以 `rg` 按无匹配返回退出码 `1`）。你的数据不是被「替换坏了」，而是在 `rg` 还没开始干活之前就被 shell 的重定向亲手清空了。Windows 下不管是 Git Bash 还是 PowerShell / CMD 的 `>` 重定向，都遵循先截断目标再执行命令的语义，千万不要拿「管道流式处理」当理由去直接覆盖同名输入。

### 先重定向到临时文件再 mv 回去：躲过了清零，却丢了所有未命中行

那改成先输出到另一个临时文件再覆盖原文件呢，比如：
```bash
rg -r 'user_$1' 'name=(\w+)' notes.txt > out.tmp && mv -f out.tmp copy_result.txt
```

我在 Git Bash 里对同一份 `notes.txt` 实测了这条命令序列，`mv` 成功执行（`mv_rc=0`），但得到的 `copy_result.txt` 文件大小只有 **`32` 字节**（原文件是 `62` 字节），完整内容只有那三行：
```text
user_alpha
user_beta
user_gamma
```

第 `2` 行和第 `5` 行未命中的普通文本**永久消失了**。因为 `rg` 的 stdout 本来就不包含未命中行，你把它重定向到任何文件再覆盖回去，结果都是把原文件替换成一份「只含命中行且已替换」的残缺文件。跨行匹配（`-U`）下输出结构更不适合当文件还原：实测 `rg -U '(start|tail)\(\s*' ml.txt`（不加 `-n`）打印了 4 行连续文本，前两行来自第一处多行匹配、后两行来自另外两处多行匹配拼在一起，块与块之间**没有 `--` 分隔线**——靠肉眼或脚本都无法从这段 stdout 准确还原原文件块边界。这就是为什么任何「用 `rg -r` 的 stdout 直接重建原文件」的思路都行不通。

## 安全落盘的正确姿势：Python 原子替换脚本与 Git Bash 循环

要真正修改文件，核心原则是反过来做：**先用 `rg` 找出哪些文件里有匹配（只拿文件名，不要替换后的文本），再逐个读入文件的完整原始内容、在内存里对完整内容做正则替换、最后安全写回磁盘**。这样未命中行自然原样保留，也不会出现「边读边写同一个文件」的自残。

写回这一步还有两个工程细节值得做对：

- 用临时文件写完整内容后通过原子替换（Python `os.replace`，POSIX 与 Windows 同卷内都是原子重命名语义）替换目标文件，而不是直接 `open(path, 'wb')` 截断原文件。如果直接截断原文件写到一半时进程崩溃或断电，磁盘上就只剩半截损坏文件；先写临时文件再 `os.replace`，任何时刻磁盘上要么还是完整的旧文件，要么已经是完整的新文件。写临时文件放在目标文件同一目录下，避免跨文件系统（或跨 Windows 盘符）移动导致 `os.replace` 失败。
- 按**字节**读入和写出，不用默认文本模式的 `open(path)`。Python 文本模式在 Windows 上读文件时会把 `\r\n` 自动转换成 `\n`、写回时再做换行转换，遇到混合换行符或非 UTF-8 字节就可能改动匹配范围之外的内容；按二进制 `bytes` 读写并用正则编译后的字节模式替换，保证只动匹配到的字节段，CRLF 文件的 `\r\n` 一个都不会丢。

### 推荐的跨平台 Python 脚本（含精确 rg 替换模板语义）

下面这个 Python 脚本实现了完整的安全落盘流程。它不仅用 `rg --files-with-matches --null`（`-l` 的完整写法加 `--null`）拿文件列表，还专门实现了与 `rg -r` 一致的 `$` 替换模板词法（后一节有逐项对照证明）：`$$` 转成字面 `$`，`${1}`、`$1` 转成对应捕获组，`$0` 取整个匹配，`$name` 取命名组；对于正则里不存在的组引用，和 `rg` 一样展开为空字节而不报错。文件改写使用同一目录下的临时文件加 `os.replace` 原子替换，并保留原文件权限位（`shutil.copymode`）。
```python
import os
import re
import shutil
import subprocess
import sys
import tempfile

TOKEN_RE = re.compile(rb"\$\$|\$\{([^}]+)\}|\$([A-Za-z0-9_]+)")


def make_repl_func(template_bytes, rx):
    def lookup(m, raw_key):
        if raw_key.isdigit():
            idx = int(raw_key)
            if 0 <= idx <= rx.groups:
                val = m.group(idx)
                return val if val is not None else b""
            return b""
        if raw_key.decode("ascii", errors="ignore") in rx.groupindex:
            val = m.group(raw_key.decode("ascii"))
            return val if val is not None else b""
        return b""

    def repl(m):
        out = bytearray()
        pos = 0
        for tok in TOKEN_RE.finditer(template_bytes):
            out += template_bytes[pos:tok.start()]
            whole = tok.group(0)
            if whole == b"$$":
                out += b"$"
            elif tok.group(1) is not None:
                out += lookup(m, tok.group(1))
            else:
                out += lookup(m, tok.group(2))
            pos = tok.end()
        out += template_bytes[pos:]
        return bytes(out)

    return repl


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", newline="\n")

    pattern, template = sys.argv[1], sys.argv[2]
    roots = sys.argv[3:] or ["."]
    rx = re.compile(pattern.encode("utf-8"))
    repl_func = make_repl_func(template.encode("utf-8"), rx)

    p = subprocess.run(
        ["rg", "--files-with-matches", "--null", "--color=never", "-e", pattern] + roots,
        capture_output=True,
    )
    if p.returncode >= 2:
        sys.stderr.buffer.write(p.stderr)
        return p.returncode
    if p.returncode == 1:
        print("changed_files=0 replacements=0")
        return 0

    names = sorted(n for n in p.stdout.split(b"\x00") if n)
    changed_files = 0
    total_repl = 0
    for raw_name in names:
        path = os.fsdecode(raw_name)
        with open(path, "rb") as f:
            before = f.read()
        after, n = rx.subn(repl_func, before)
        if n == 0 or after == before:
            continue
        dname = os.path.dirname(os.path.abspath(path))
        fd, tmp_path = tempfile.mkstemp(dir=dname, prefix=".rg-repl-")
        try:
            with os.fdopen(fd, "wb") as tf:
                tf.write(after)
            try:
                shutil.copymode(path, tmp_path)
            except OSError:
                pass
            os.replace(tmp_path, path)
        finally:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        changed_files += 1
        total_repl += n
        print(f"updated {path.replace(os.sep, '/')} replacements={n}")
    print(f"changed_files={changed_files} replacements={total_repl}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

### 脚本实测运行：含空格路径、CRLF 文件与幂等复跑

把上面脚本保存为当前目录下的 `./inplace_replace.py`，准备下面四个测试文件（内容都是精确字节，其中两个文件名带空格或放在带空格目录下，特意用来检验路径分隔处理）：

- `tree/a.txt`（`50` 字节）：`old_api(1)\nno call here\nold_api(2) and old_api(3)\n`；
- `tree/sub/b space.txt`（`30` 字节）：`old_api(10)\nplain\nold_api(20)\n`；
- `tree/win_crlf.txt`（`40` 字节，Windows CRLF 换行）：字节串 `b'old_api(7)\r\nkeep_crlf_line\r\nold_api(8)\r\n'`，含 `3` 个 `\r\n`；
- `tree/keep.txt`（`29` 字节）：`new_api(99) already migrated\n`，本来就不含 `old_api`，不应被改动。

在 Git Bash 中运行下面这条命令（注意正则模式和替换模板都用单引号包住，防止 shell 把 `\` 或 `$1` 吃掉）：
```bash
python -X utf8 ./inplace_replace.py 'old_api\((\d+)\)' 'new_api(${1})' tree
```

返回码 `0`，stderr 为空，stdout 真实输出如下：
```text
updated tree/a.txt replacements=3
updated tree/sub/b space.txt replacements=2
updated tree/win_crlf.txt replacements=2
changed_files=3 replacements=7
```

脚本正确找出并修改了 `3` 个文件（含 `tree/sub/b space.txt` 这个路径中间有空格的文件，没有因为空格把路径切碎），总替换次数为 `7`（`tree/a.txt` 里 3 处、`b space.txt` 里 2 处、`win_crlf.txt` 里 2 处，`1 + 1 + 2 = 4` 行未命中的文本一行不少地留了下来）。`tree/keep.txt` 不在 `rg` 给出的有匹配文件清单里，前后 SHA-256 都是 `5db9fca6448db91f87ed2905009e533ad1ba4abb0093fc2750a698127f404e27`，一个字节都没变。四个文件替换后的字节对照如下（`repr` 字符串展示，里面 `\r\n` 就是字面的回车加换行转义表示）：

| 文件（相对路径） | 替换前字节数 | 替换后字节数 | 替换后字节内容 repr（便于看清换行符） |
| --- | --- | --- | --- |
| `tree/a.txt` | 50 | 50 | `b'new_api(1)\nno call here\nnew_api(2) and new_api(3)\n'` |
| `tree/sub/b space.txt` | 30 | 30 | `b'new_api(10)\nplain\nnew_api(20)\n'` |
| `tree/win_crlf.txt` | 40 | 40 | `b'new_api(7)\r\nkeep_crlf_line\r\nnew_api(8)\r\n'` |
| `tree/keep.txt` | 29 | 29 | `b'new_api(99) already migrated\n'` |

特别检查 `tree/win_crlf.txt`：替换前含 `3` 个 `\r\n`，替换后仍然含 `3` 个 `\r\n`（换行计数实测 `[3, 3]`），而目标文本 `old_api(` 全部变成了 `new_api(`——这证明按字节读写加 `re.sub` 的方案确实做到了「只改匹配字节，不动周围换行与编码」。紧接着把**同一条命令原样再跑第二次**（检验重复执行安全性与无匹配分支）：返回码依然是 `0`，stdout 变成一行 `changed_files=0 replacements=0`，所有文件保持不变。原因是第二次运行时 `rg --files-with-matches` 找不到含 `old_api(...)` 的文件返回了 `1`，脚本把 `returncode == 1` 当作「没有待改文件」的正常情况处理，打印 `0` 后直接退出 `0`；如果 `rg` 本身报错（退出码 `>=2`），脚本会把 `rg` 的 stderr 原样转发并返回非零退出码。

路径处理上还用了 `subprocess.run(..., capture_output=True)` 拿字节输出再按 `b"\x00"` 切分。`--null`（`-0`）让 `rg` 在文件名之间输出 NUL 字节分隔符而不是换行符：这样即使文件名里有空格、制表符甚至换行符，也不会被按行切坏；同时按字节拿 stdout 再交给 `os.fsdecode` 转成系统路径字符串，避免了中文 Windows 路径编码转换的麻烦。`sorted(names)` 排序只是为了让打印出来的处理顺序稳定可预期，不影响替换正确性。

需要注意这个脚本里调用 `rg` 时使用的是默认文件过滤：也就是说，如果你的目标文件被 `.gitignore` 忽略或者是隐藏文件，`rg --files-with-matches` 默认不会把它们列出来（这跟你在终端里直接跑 `rg pattern` 看到的范围一致）。如果你明确想批量替换被 git 忽略目录里的文件或隐藏文件，在脚本里给那条 `rg` 命令的列表参数对应位置加上 `--hidden`、`-u` 等参数即可——在批量改写前先用完全相同的参数跑一遍 `rg --files-with-matches 模式 目录` 看看文件清单，是非常值得推荐的习惯。

### Git Bash 下的两种 Shell 落盘写法及平台差异

如果你确定自己在 Git Bash 或 Linux/macOS 的 Unix 风格 shell 里工作，也可以用 shell 循环配合 sed。关键在于**每个文件都先写进独立的临时文件、成功后 `mv` 覆盖**，并且用 `rg -l -0` 配 `while IFS= read -r -d ''` 按 NUL 字节安全读路径。下面这条循环本机实测通过：
```bash
rg -l -0 'old_api\(' . | while IFS= read -r -d '' f; do
  tmp="${f}.rg-tmp"
  sed 's/old_api(/new_api(/g' "$f" > "$tmp" && mv -f "$tmp" "$f"
done
```

我在含 `src/a.txt`（3 行含两处 `old_api` 与一行 `plain`）、带空格的目录与文件名 `dir with space/b c.txt`、中文文件名 `中文文件.txt` 以及一个不含旧模式的 `untouched.txt` 的目录树里实测运行了这段循环：执行后没有任何残留的 `.rg-tmp` 临时文件（残留检查列表为空），`src/a.txt` 变为 `old_api` 全替换且 `plain` 保留，`dir with space/b c.txt` 和 `中文文件.txt` 里的目标内容也都被正确替换（例如 `中文文件.txt` 变成 `前缀 new_api(5) 后缀`），而 `untouched.txt` 内容保持 `new_api(0)` 原样未动。循环里 `&& mv -f` 的作用是保证只有 `sed` 成功生成完整临时文件后才替换原文件（不过 sed 的 `s` 简单替换出错概率低，真正复杂正则建议用 Python 先编译校验好正则再落盘，避免 sed 语法错误半路中断）。

另一种更短的写法是用 `xargs` 配 GNU sed 的 `-i` 原地编辑：
```bash
rg -l -0 'old_api' . | xargs -0 -r sed -i 's/old_api/new_api/g'
```

本机 Git Bash 自带的工具版本是 `xargs (GNU findutils) 4.11.0` 和 `sed (GNU sed) 4.9`。实测在一个带空格目录 `sub dir/x.txt`（原始字节内容 `old_api(1)\nkeep\nold_api(2)\n`，大小 `27` 字节）上执行这条管道：执行后文件内容变为 `new_api(1)\nkeep\nnew_api(2)\n`（大小仍为 `27` 字节，因为 `old_api` 和 `new_api` 都是 7 个字符），未命中行 `keep` 完整保留，未匹配的 `untouched.txt` 也未被触碰，内层退出码为 `0`。`sed -i` 内部也是自己创建临时文件处理完再改名覆盖，所以不会犯直接 `>` 截断同名文件的错误；`xargs` 的 `-0` 对应 `rg` 的 `-0` 按 NUL 分隔文件名，`-r`（GNU xargs 参数，`--no-run-if-empty`）保证搜不到文件时不拿空参数去调 sed。跨到 macOS 上时要留意系统自带 BSD 工具差异：BSD sed 的 `-i` 要求紧跟一个备份后缀参数（不备份写 `sed -i ''`），BSD xargs 对 `-r` 选项的支持也不同，所以如果你写的脚本要在 Windows、Linux、macOS 混合团队里分发，用上面的 Python 脚本会比维护一套 shell 兼容分支省心得多。

## 捕获组引用：$1、${1}、$10 歧义与 $$ 转义的精确词法

前面说过 `rg` 替换模板用 `$` 而不是 `\`，但 `$` 家族比看上去更容易写错。本节在含 `abc-def` 的文件和含 `abcdefghijkl`（12 个字母）的文件上做了一系列 `-r` 预览测试，每一行输出都真实可复核。

先记住从测试中归纳出的唯一一条核心词法规则（实测每条都符合它）：

> 在替换模板里，遇到 `$` 时按三种形式之一解析：连续两个美元 `$$` 是一个转义单元，代表字面量的一个 `$` 字符；`${...}` 取花括号里的完整内容作为捕获组引用名；其余以 `$` 开头后接 `[A-Za-z0-9_]` 的情况，**会一口气吃掉后面连续所有的字母、数字和下划线**作为一个整体引用名（纯数字则视为组编号，否则视为命名组的组名）。反斜杠 `\` 在替换模板里没有特殊含义，原样输出。

下面这张表里的「`rg -r` 实测输出行」全部来自本机直接运行 `rg -r 模板 模式 文件` 的真实 stdout 去掉换行后的内容（只取单行测试行所以不会跨行拼接）；「Python 脚本落盘后对应行」列则是把**同一个替换模板交给本文上面的 Python 脚本**去处理同一行后得到的文件行内容——两组在全部 `14` 个用例上**完全一致**（脚本里的 `TOKEN_RE` 就是按上面那条词法规则写的，并用替换函数从真实 `re.Match` 里按组名/组号取值，所以天然避免了 Python `re.sub` 模板转义带来的二次歧义）：

| 正则模式 | 替换模板 | 测试输入行 | rg -r 实测输出行 | 本文 Python 脚本落盘后对应行 |
| --- | --- | --- | --- | --- |
| `([a-z]+)-([a-z]+)` | `$2-$1` | `abc-def` | `def-abc` | `def-abc` |
| `([a-z]+)-([a-z]+)` | `$10` | `abc-def` | 空字符串（空白行） | 空字符串（空白行） |
| `([a-z]+)-([a-z]+)` | `${1}0` | `abc-def` | `abc0` | `abc0` |
| `([a-z]+)-([a-z]+)` | `x${10}y` | `abc-def` | `xy` | `xy` |
| `([a-z]+)-([a-z]+)` | `x$10y` | `abc-def` | `x` | `x` |
| `([a-z]+)-([a-z]+)` | `$1y` | `abc-def` | 空字符串（空白行） | 空字符串（空白行） |
| `([a-z]+)-([a-z]+)` | `${1}y` | `abc-def` | `abcy` | `abcy` |
| `([a-z]+)-([a-z]+)` | `$$1` | `abc-def` | `$1` | `$1` |
| `([a-z]+)-([a-z]+)` | `$$$1` | `abc-def` | `$abc` | `$abc` |
| `([a-z]+)-([a-z]+)` | `\1` | `abc-def` | `\1` | `\1` |
| `(?P<w>[a-z]+)-([a-z]+)` | `$ws` | `abc-def` | 空字符串（空白行） | 空字符串（空白行） |
| `(?P<w>[a-z]+)-([a-z]+)` | `${w}s` | `abc-def` | `abcs` | `abcs` |
| `(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)(l)` | `$10` | `abcdefghijkl` | `j` | `j` |
| `(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)(l)` | `$1$10` | `abcdefghijkl` | `aj` | `aj` |

把这张表读透，`$1` 和 `${1}` 的消歧就再不会出错：

1. `$10` 到底指第 10 组还是「第 1 组后面加个 0」？答案是**它永远优先解析成组编号 10**。证据看两行对比：在只有两个捕获组的 `([a-z]+)-([a-z]+)` 上执行 `-r '$10'`，输出是**空字符串**（组 10 不存在，`rg` 静默展开为空，退出码照样是 `0`，不给任何警告）；而在有 12 个捕获组的 `(a)(b)...(l)` 上对输入 `abcdefghijkl` 执行 `-r '$10'`，输出是 **`j`**（第 10 个字母，即第 10 组），不是 `a0`！同样 `$1$10` 在 12 组上输出 `aj`（第 1 组 `a` 拼接第 10 组 `j`）。
2. 那想表达「第 1 组紧跟一个字面数字 0」怎么办？写 `${1}0`——花括号明确告诉解析器引用名就是 `1`，花括号外的 `0` 是普通字符，实测输出 `abc0`。写 `x${10}y` 是 `x` 拼接第 10 组（2 组时为空）再拼接 `y`，结果是 `xy`。
3. 比 `$10` 更阴的是 `$10y` 和 `$1y`！按上面的词法规则，`$` 后面紧跟的 `10y` 或 `1y` 因为包含字母 `y`，整体被当成一个「引用名」解析——也就是寻找名字叫做 `10y` 或 `1y` 的**命名捕获组**。没有这种命名组时就展开成空字符串：实测 `x$10y` 在 `abc-def` 上只输出了 **`x`**（后面的 `10y` 整体没了，`y` 也被吞进引用名里了），而 `$1y` 输出的是**空白行**，`$1_2` 同样因为 `1_2` 含下划线被当成组名整体吞掉输出空行。想让 `$1` 后面跟字母 `y` 或下划线 `_`，**唯一稳妥写法就是 `${1}y`**（实测输出 `abcy`），命名组同理写 `${w}s` 得到 `abcs`，而裸写 `$ws` 会去找叫 `ws` 的组然后变空行。
4. `$$` 是转义美元符号，而且也是「先吃掉两个 `$` 再往后看」：`$$1` 解析成字面 `$` 加上剩下的普通字符 `1`，结果是 `$1`；`$$$1` 则是前两个 `$$` 变成字面 `$`、第三个 `$1` 是第 1 组 `abc`，结果输出 `$abc`。如果你想在替换结果里输出正则捕获内容前面加一个美元符号，写 `$$$1` 才对，写 `$$1` 反而把组引用吃掉变成了字面字符 `1`。
5. 不存在的组引用一律静默变空字符串、退出码仍为 `0`，不报错也不写 stderr。这一条在批量改写里特别危险：假设你原本想写 `${1}` 手滑写成了 `$1y`，`rg` 不会提醒你写错了，只会高高兴兴地把所有匹配替换成空串，批量脚本跑完才发现数据被吞掉一段。所以用正则捕获模板改写前，**先用 `-n -r` 预览几条输出检查有没有异常变空或粘连**，再执行落盘。

## -U 跨行匹配：换行输入边界、dotall 与锚点

默认情况下 `rg` 是逐行搜索的：它把输入按行切开，每次只把一行内容交给正则引擎。因此即使你的正则里写了 `\s*` 或 `\n`（比如想匹配函数名和参数列表括号后换行再写参数），默认也跨不过行边界。本机测试文件 `ml.txt` 共 `10` 行（LF 换行），内容如下：
```text
fn start(
    alpha: i32,
    beta: i32,
) -> i32 {
    alpha + beta
}
let other = start(1);
tail(
    beta
);
```

围绕这个文件，我把 `-U`（`--multiline`）、`(?m)`、`(?s)` 和 `--multiline-dotall` 的组合在 Python `subprocess` 下逐条实测，汇总如下（参数列省略了统一的前缀 `rg` 和文件参数 `ml.txt`，个别含 `|` 的多行选择测试另以文字说明）：

| 测试说明 | 实际运行的 rg 参数要点 | 退出码 | 输出行数 | 输出内容概要 |
| --- | --- | --- | --- | --- |
| 无 -U，只写正则里的换行空白匹配 | `-n start\(\s*alpha ml.txt` | 1 | 0 | stdout 为空（无匹配） |
| 只写 (?m) 不加 -U | `-n (?m)start\(\s*alpha ml.txt` | 1 | 0 | stdout 为空（无匹配） |
| 只写 (?s) 不加 -U | `-n (?s)start\(.*beta ml.txt` | 1 | 0 | stdout 为空（无匹配） |
| -U 配合 start\(\s*alpha | `-n -U start\(\s*alpha ml.txt` | 0 | 2 | 共 2 行，见下方原文或说明 |
| -U 但只用默认 . 跨行 | `-n -U start\(.*beta ml.txt` | 1 | 0 | stdout 为空（无匹配） |
| 只给 --multiline-dotall 不给 -U | `-n --multiline-dotall start\( ml.txt` | 0 | 2 | 共 2 行，见下方原文或说明 |
| --multiline-dotall 模式但不加 -U 测 start\(.*?\) | `-n --multiline-dotall start\(.*?\) ml.txt` | 0 | 1 | 共 1 行，见下方原文或说明 |
| 同时加 -U 与 --multiline-dotall 非贪婪 | `-n -U --multiline-dotall start\(.*?\) ml.txt` | 0 | 5 | 共 5 行，见下方原文或说明 |
| -U 加 (?s) 贪婪 .* | `-n -U (?s)start\(.*\) ml.txt` | 0 | 10 | 共 10 行，见下方原文或说明 |
| -U 默认行锚点匹配 ^    beta | `-n -U ^    beta ml.txt` | 0 | 2 | 共 2 行，见下方原文或说明 |
| -U 加 (?-m) 关闭行锚点测 ^    beta | `-n -U (?-m)^    beta ml.txt` | 1 | 0 | stdout 为空（无匹配） |
| -U 加 (?-m)^fn 只锚文本块开头 | `-n -U (?-m)^fn ml.txt` | 0 | 1 | 共 1 行，见下方原文或说明 |

下面挑出最能澄清误区几组真实输出原文来看（`-n` 时格式为 `行号:内容`，跨多行匹配会把匹配覆盖到的每一行都打印出来）：

执行 `rg -n -U 'start\(\s*alpha' ml.txt`（`-U` 打开跨行搜索，`\s*` 里的 `\s` 包含换行符，所以能跨过第 1 行末尾的换行连到第 2 行的 `alpha`），退出码 `0`：
```text
1:fn start(
2:    alpha: i32,
```

而同样想跨行匹配，只给正则加 `(?m)` 或 `(?s)` 修饰符但不给 `-U`，实测三条（`(?m)start\(\s*alpha`、`(?s)start\(.*beta` 以及无修饰符 `start\(\s*alpha`）退出码全部是 `1`、stdout 全为空。这里要把两层机制分清楚：**`(?m)` 和 `(?s)` 只是正则引擎内部的标志位（分别控制 `^`/`$` 锚点语义和 `.` 是否匹配换行符），它们改不了 ripgrep 在引擎之外按行切分输入的行为**。不给 `-U` 时正则引擎根本看不到下一行的内容，所以就算开了 `(?s)` 让 `.` 理论上能匹配换行，也匹配不到实际不在输入里的换行符；反过来 `-U` 改变的是 ripgrep 向正则引擎提交文本块的方式，允许多行内容一起参与匹配。因此跨行匹配永远先加 `-U`。

第二个常见困惑是「为什么加了 `-U`，`.*` 还是跨不过行？」看表里 `rg -n -U 'start\(.*beta' ml.txt` 返回码是 `1`：`rg -U` 默认只是把多行文本交给引擎，正则本身的默认语义里 `.` 依然**不匹配换行符 `\n`**。想让它跨行，必须同时打开「点号匹配换行」——要么写内联标志 `(?s)`，要么加 `--multiline-dotall` 参数。而且实测 `--multiline-dotall` **不会自动开启 `-U`**：只运行 `rg -n --multiline-dotall 'start\(.*?\)' ml.txt`（不加 `-U`）时，它仍然按行搜索，只在单行内能找到完整 `start(...)` 的第 `7` 行命中（输出只有 `7:let other = start(1);`），多行的第 1 到 4 行函数签名反而匹配不到。加上 `-U` 再配 `--multiline-dotall`（即 `rg -n -U --multiline-dotall 'start\(.*?\)' ml.txt`）才得到下面这个真实输出：

1:fn start(
2:    alpha: i32,
3:    beta: i32,
4:) -> i32 {
7:let other = start(1);


这里同时出现了「非贪婪 `.*?`」的价值和「贪婪 `.*`」的风险。上面非贪婪版本只匹配到函数签名结束的第一个右括号 `)`（在第 4 行 `) -> i32 {` 里），所以第 1 处匹配只含第 1 到第 4 行；然后正则引擎继续往后找，又在第 7 行 `let other = start(1);` 里匹配了一个行内的 `start(1)`（第 7 行那行输出也是合法匹配结果，见下面为什么它挨着打印没分隔线）。而如果把非贪婪去掉、用贪婪的 `rg -n -U '(?s)start\(.*\)' ml.txt`，贪婪 `.*` 会从第 1 行 `start(` 一路吞到最后一个可能的 `)`——也就是本测试文件第 10 行的 `);`——结果把第 1 到第 10 行**全部 10 行**打成一个超长匹配块，中间的 `let other = ...` 全被吞进了匹配范围。跨行匹配里用 `.*` 一定要掂量贪婪边界，能用 `.*?` 加明确的结束标记（或者更精确的非右括号字符类 `[^)]*`）就别裸用贪婪 `.*`。

再说两个在多行替换或输出解析里很要紧的现象：

- 不相交的多个多行匹配连续输出时，行与行之间**没有 `--` 分隔线**。实测 `rg -U '(start|tail)\(\s*' ml.txt`（不加 `-n`）输出了下面连续 `5` 行文本，这几行来自多处不相交匹配，块与块之间没有任何 `--` 分隔标记行而是直接首尾相接：
```text
fn start(
    alpha: i32,
let other = start(1);
tail(
    beta
```
  单看这段拼接后的文本，不借助行号跳跃（加 `-n` 也只能看到行号跳变）或额外上下文，无法稳定还原原文件的匹配块边界。这就是前面反复强调「绝对不要拿 `rg -U -r` 的 stdout 重定向回文件做批量修改」的又一铁证：跨行替换要改文件，请把完整文件内容读进 Python 用带 `re.S`（对应 `(?s)`）的字节正则处理，或者在本篇脚本模式上把正则编译参数加上 `re.S` 扩展后再落盘。
- `^` 和 `$` 锚点在 `-U` 下的默认行为：`-U` 模式下 ripgrep 默认启用多行锚点语义，所以 `^    beta` 能匹配到第 3 行和第 9 行行首（实测输出 `3:    beta: i32,` 和 `9:    beta`）；如果你在 `-U` 下加 `(?-m)` 把行锚点关掉，`^` 就变成只认「整个文本块的开头」——实测 `rg -n -U '(?-m)^    beta' ml.txt` 返回码 `1` 零输出（因为带缩进的 `beta` 不在文件第 1 字节），而 `rg -n -U '(?-m)^fn' ml.txt` 只匹配第 `1` 行的 `fn start(`（输出仅一行 `1:fn start(`）。反过来不开 `-U` 时 `^` 本来就是按每一行行首生效的，不需要额外加 `(?m)`。

## --pcre2 环视与后行断言：支持检测、零宽替换与后行长度限制

先确认本机 ripgrep 构建是否支持 PCRE2。本机运行 `rg --pcre2 --version` 的输出如下（原样贴出）：
```text
ripgrep 15.1.0 (rev af60c2de9d)

features:+pcre2
simd(compile):+SSE2,-SSSE3,-AVX2
simd(runtime):+SSE2,+SSSE3,+AVX2

PCRE2 10.45 is available (JIT is available)
```

关键看 `features:+pcre2`（`+` 表示编译进这个二进制了，`-pcre2` 才是不支持）和 `PCRE2 10.45 is available (JIT is available)`。再跑一个最简单的功能验证 `rg -P 'test' p.txt`（`p.txt` 里写了一行 `test`），本机返回码为 `0`、stdout 输出 `test`。`-P` 是 `--pcre2` 的短参数名，两者完全等价。如果换到别的机器上 `features` 里是 `-pcre2` 或者执行报 PCRE2 不可用，那就跳过 `-P` 语法，只用默认正则引擎能支持的写法（含 `-U` 跨行），或者用 Python 的 `re` 模块处理后行断言与环视需求。

### 为什么默认引擎遇到环视和反向引用直接报退出码 2

ripgrep 默认的正则引擎基于自动机匹配，保证线性时间复杂度（不会像回溯引擎那样指数级卡死），代价是它不支持**环视（lookahead / lookbehind，也叫先行断言、后行断言）**和**正则模式内的反向引用 `\1`**。不加 `-P` 强行写这两类语法，得到的不是无匹配（退出码 `1`），而是正则编译失败（**退出码 `2`**），stderr 里 ripgrep 甚至会主动提示你加 `--pcre2`。

在本机测试文件 `tokens.txt`（内容为下面四行）上实测：
```text
foobar fooqux foo
$100 and $200, plain 300
hello hello hello world
aaa
```

执行 `rg -n 'foo(?=bar)' tokens.txt` 返回码 `2`，完整 stderr 原文为：
```text
rg: regex parse error:
    (?:foo(?=bar))
          ^^^
error: look-around, including look-ahead and look-behind, is not supported

Consider enabling PCRE2 with the --pcre2 flag, which can handle backreferences
and look-around.
```

执行反向引用匹配 `rg -n '\b(\w+)\s+\1\b' tokens.txt` 同样返回码 `2`，完整 stderr 原文为：
```text
rg: regex parse error:
    (?:\b(\w+)\s+\1\b)
                 ^^
error: backreferences are not supported

Consider enabling PCRE2 with the --pcre2 flag, which can handle backreferences
and look-around.
```

### 环视的核心价值：零宽度匹配让替换只动目标部分

理解了「环视断言只检查条件、不把检查部分的字符算进匹配长度」这句话，才能明白它在 `rg -r` 替换里有多好用。下面每条都在上面的 `tokens.txt` 上真实跑过（`-o` 表示 `--only-matching` 只打印匹配到的文本片段本身，方便看清匹配边界到底是哪几个字符）：

1. 正向先行断言 `foo(?=bar)`（含义：匹配 `foo`，但它后面必须紧跟着 `bar`）：
   - 用 `-o` 只看匹配文本：`rg -n -o -P 'foo(?=bar)' tokens.txt` 输出 `1:foo`——只匹配到了 `foo` 三个字母，后面的 `bar` 被断言检查到了但没有被吃进匹配范围。第 1 行 `foobar fooqux foo` 里的 `fooqux` 和末尾单独的 `foo` 因为后面不是 `bar` 都没匹配。
   - 替换预览对比（最能体现差异）：
     - 不用环视直接匹配 `foobar` 替换为 `X`：`rg -n -r 'X' 'foobar' tokens.txt` 输出 `1:X fooqux foo`——`foobar` 六个字母全被替换成 `X`，`bar` 没了。
     - 用环视匹配 `foo` 替换为 `X`：`rg -n -r 'X' -P 'foo(?=bar)' tokens.txt` 输出 `1:Xbar fooqux foo`——只把 `foobar` 里的 `foo` 换成了 `X`，`bar` 因为没被匹配而原样保留。
   - 在 `-P` 模式下，捕获组引用在替换模板里照常有效：例如 `rg -n -P -r '[$1]' '(foo)bar' tokens.txt` 实测输出 `1:[foo] fooqux foo`——`$1` 捕获组、`-r` 模板替换和 PCRE2 匹配一起工作没有问题，替换展开本身仍由 ripgrep 的统一模板逻辑处理。
2. 负向先行断言 `foo(?!bar)`（含义：匹配 `foo`，且它后面**不能**是 `bar`）：执行 `rg -n -o -P 'foo(?!bar)' tokens.txt`，真实输出为连续两行：
   ```text
   1:foo
   1:foo
   ```
   别被两个一样的 `1:foo` 弄糊涂了：它们都来自第 1 行 `foobar fooqux foo`！第一处是 `fooqux` 里的 `foo`（后面是 `qux` 不是 `bar`），第二处是行末独立的 `foo`；`-o` 对每个非重叠匹配各输出一行并重复标上行号 `1`，所以同一行命中两次就会打印两行 `1:foo`。
3. 正向后行断言 `(?<=\$)\d+`（含义：匹配数字 `\d+`，且它紧前面必须是一个美元符号 `$`）：针对第 2 行 `$100 and $200, plain 300`：
   - 用 `-o` 查看只匹配到了什么：`rg -n -o -P '(?<=\$)\d+' tokens.txt` 输出两行 `2:100` 和 `2:200`——`plain 300` 前面的 `300` 没被选中（前面是空格不是 `$`），而选中的 `100` 和 `200` 里**不包含 `$` 本身**。
   - 用 `-r '999'` 替换：`rg -n -r '999' -P '(?<=\$)\d+' tokens.txt` 输出 `2:$999 and $999, plain 300`。看这两个效果：`$` 被完整保留（因为后行断言没消费 `$`），金额数字被改成了 `999`，不带 `$` 的普通数字 `300` 完全没动。对比不用后行断言直接写 `rg -n -r '999' '\d+' tokens.txt`，输出则是 `2:$999 and $999, plain 999`——普通数字 `300` 也被误改成了 `999`。凡是「只改某种前缀/后缀旁边的内容，但前缀/后缀本身要保留」的改写需求（比如改 `user_id=` 后的值但不动键名、改引号内内容等），用 `-P` 环视往往比用捕获组拼接前缀省事得多，因为不用担心前缀组没写进模板而漏掉原文。

### 后行断言的长度限制、反向引用匹配与回溯上限

PCRE2 的环视虽然强大，但也有明确的边界条件，本机在这套 `PCRE2 10.45` 上实测出四条值得写下来的边界：

- 后行断言（lookbehind，`(?<=...)` / `(?<!...)`）的长度必须是**有限可计算上限的**。无界重复写进去会编译报错：执行 `rg -n -P '(?<=\$+)\d+' tokens.txt` 返回码 **`2`**，stderr 原文只有一行：

  ```text
  rg: PCRE2: error compiling pattern at offset 3: length of lookbehind assertion is not limited
  ```

  但**有上限的变长后行**在这个版本里是可以通过的：执行 `rg -n -o -P '(?<=\${1,3})\d+' tokens.txt` 返回码 `0`，正常输出 `2:100` 和 `2:200`（因为 `{1,3}` 把长度限定在了 `1` 到 `3` 个 `$` 的范围内，而样例行里是单个 `$` 满足条件）。所以不要凭老经验以为后行断言只能写死固定长度 `{n}` 或纯字符串——PCRE2 10.45 支持带明确上限区间的变长后行，唯独不接受 `+`、`*` 这种无上界写法。
- 正则模式内的反向引用在 `-P` 下正常工作：`rg -n -o -P '\b(\w+)\s+\1\b' tokens.txt` 对第 3 行 `hello hello hello world` 输出 `3:hello hello`。为什么只有一行而不是把三个 `hello` 全报了？因为 `\b(\w+)\s+\1\b` 匹配「一个单词 + 空白 + 同一个单词」的整体跨度：第一个 `hello` 和第二个 `hello` 组成第一次非重叠匹配（文本 `hello hello`），匹配指针已经前进到了第三个 `hello` 的起点；从第三个 `hello` 再往后找，后面跟的是 `world` 不是 `hello`，所以不再构成重复词匹配。这类「找出紧挨着重复的单词」用默认引擎写不出来，用 `-P` 一行就能定位。
- `-P` 与 `-U` 可以同时使用，让 PCRE2 环视跨过换行工作。实测在 `ml.txt` 上执行 `rg -n -U -P '(?<=start\()\s*alpha' ml.txt`，返回码为 `0`，输出：

  ```text
  1:fn start(
  2:    alpha: i32,
  ```

  这里用 PCRE2 后行断言确认当前位置前面是 `start(`，再用 `\s*` 跨过换行与空格去匹配下一行的 `alpha`（注意 `\s*` 被匹配消耗了换行和缩进，所以匹配区间覆盖到了第 2 行——这也解释了为什么加 `-r` 替换时如果不把 `\s*` 放到断言里、输出预览里连第 1 行都会受影响；用 `-U -P` 做跨行改写预览时务必细看匹配范围包含了哪些空白字符）。
- `-P` 切换的是**回溯引擎**，性能特征和默认线性引擎不同。默认 ripgrep 正则引擎对任意正则都保证线性时间匹配；而 PCRE2 遇到嵌套量词回溯（经典例子如 `^(a+)+$`）在无法匹配时可能尝试海量分支组合。本机用一个只有 `33` 字节（`32` 个 `a` 紧跟一个 `b` 加换行）的小文件做实测，执行 `rg -P '^(a+)+$' bt.txt`：本机一次在约 `40` 毫秒量级的时间内结束（耗时随机器负载浮动，这里只作量级参考），返回码不是 `0` 也不是无匹配的 `1`，而是 **`2`**，stderr 报 `rg: bt.txt: PCRE2: error matching: match limit exceeded`——PCRE2 触发了内部回溯匹配步数上限保护，按「匹配过程发生错误」处理。因此在工作流里用 `-P` 时要记住两点：只在你确实需要环视、后行断言或反向引用这些默认引擎做不到的能力时才加 `-P`；同时错误处理必须把退出码 `2` 当错误上抛，不能当成「无匹配」跳过（尤其脚本配合 `-q` 静默模式时，更不要只看「stdout 为空」判断）。

## 边界条件与落盘前检查清单

- `rg -r` 永远只是向 stdout 输出预览（只打印命中行），从不修改磁盘文件；`rg ... > 同名文件` 会被 shell 在启动 `rg` 前把目标文件截断成 `0` 字节（实测 `62` 字节变 `0` 字节）；改成输出到临时文件再 `mv` 回去虽然躲过了截断，但预览里缺少未命中行，实测 `62` 字节的 5 行文件会变成只有 3 行 `32` 字节的残缺文件，跨行 `-U` 输出块之间还没有分隔线。
- 真正改文件请走「`rg -l -0`（`--files-with-matches --null`）拿文件名列表 -> 逐文件读完整字节内容 -> 内存中 `re` 替换 -> 同目录临时文件写完 `os.replace` 原子覆盖」这条路，脚本同时核对 `rg` 的退出码（`1` 代表没有匹配文件直接正常返回，`>=2` 原样报错退出）。改前先跑一遍同样的 `rg` 文件列表命令确认涉及范围。
- 替换模板只认 `$` 不认 `\1`：`$` 后紧跟的连续字母数字下划线会整体被当成组名或组编号，`$10` 在组数不足 10 时静默变空字符串、在 12 组时取第 10 组；跟数字 0、字母或下划线拼接时一律写 `${1}0`、`${1}y`；字面美元用 `$$`，不确定时先用 `-n -r` 在单文件小样例上预览核对。
- `-U` 才允许匹配跨行，且单独 `-U` 下 `.` 仍不匹配换行（要再加 `(?s)` 或 `--multiline-dotall`，后者单独使用不等于 `-U`）；`--pcre2` 使用前先通过 `rg --pcre2 --version` 的 `+pcre2` 或 `rg -P 'test'` 实测确认构建支持，后行断言长度必须有上限（`{1,3}` 可行、`+` 报错），并把退出码 `2`（编译错误、IO 错误或 `match limit exceeded` 回溯超限）与退出码 `1`（无匹配）严格区分。
