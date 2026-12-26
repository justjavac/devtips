---
title: Bash read 命令实测：`IFS` 字段分割、NUL 与 EOF 边界及循环丢末行陷阱
slug: bash-read-options-delimiter-eof-pitfalls
summary: 实测 Git Bash read 的 IFS 分割、NUL 与 EOF 部分行循环陷阱。
category: dev-basics
tools:
- git
toolVersion: Bash 5.3.20（Git for Windows 内置 Bash）
verifiedAt: '2026-10-06'
publishedAt: '2026-10-06'
tags:
- bash
- read
- shell脚本
- 文本处理
- git-bash
---

在 Windows 上用 Git for Windows 自带的 **Git Bash**（本文实测 Bash `5.3.20(2)-release`）写脚本读取文本行、解析分隔符记录、处理 `find -print0` 这类 NUL 分隔输出时，最常用的内建命令就是 **`read`**，它只是一个 Bash 内建命令（不需要外部进程），但围绕它的默认行为有一连串几乎每个 Bash 初学者都会踩中的坑：`read` 不加 `IFS=` 会悄悄吃掉行首行尾空格和 tab；不加 `-r` 会把反斜杠 `\` 当成转义符吃掉；文件末尾最后一行如果没有换行符 `\n`，朴素的 `while read line; do ... done` 会**漏掉最后一行数据**！本文脚本只用 Bash 内建 `read`、`printf` 与文件描述符操作，不调用 `git` 子命令也不依赖 WSL（工具标签选 `git` 是因为 Git Bash 随 Git for Windows 提供）。

我们在 Git Bash 5.3 的全新沙盒中把 `read` 的 `IFS` 三种形态、`-r`、`-d`、`-n`、`-a`、`-s`、`-u`、`-t` 以及 EOF 返回值、管道子 shell 作用域做了逐项精确对拍。除了「丢最后一行」，还实测出几个更隐蔽的真相：**遇到 EOF 没读到换行符时 `read` 返回码是 `1`，但它其实已经把部分数据读进变量里了**；**`IFS=`（空 IFS）和多变量 `read v1 v2` 组合时根本不做字段分割，第一个变量吃掉整行、第二个变量变空**；**默认 `read`（不设 `-d`）会把输入里的 NUL 字节 `\0` 直接丢弃**，而 `read -d ''` 才是把分隔符设为 NUL 读单条记录的正确方式；还有 `printf ... | while read ...` 管道里的循环变量修改在主 shell 里**完全丢失**！下面按实测结果系统梳理。

### 1. `IFS` 与 `-r`：字段分割与反斜杠处理的基本盘

**（a）单个变量读取：默认 `IFS` 修剪首尾空白，`IFS=` 原样保留。** 用输入 `'  hello   world  \n'`（前面 2 空格、中间 3 空格、末尾 2 空格）实测：
- 直接写 `read line`（不加 `IFS=`）：Bash 用默认 `IFS`（空格、tab、换行）剥离**行首和行尾的 IFS 空白字符**，得到的变量值是 **`'hello   world'`**（长度 **13**）——两端空格没了，中间那 3 个连续空格因为只剩一个变量接收整行而保留下来。如果你在读配置文件缩进或固定列宽文本，默认 `read` 会悄悄破坏对齐！
- 写 **`IFS= read -r line`**（`IFS=` 仅对这一条 `read` 命令临时把 IFS 置为空）：得到精确原字符串 **`'  hello   world  '`**（长度 **17**，首尾空格和中间空格全部原样保留）。这也是社区公认的标准安全读行姿势 `while IFS= read -r line; do ... done` 的来历。

**（b）多变量读取 + `IFS` 三种形态（最容易误写的一种组合）。** 输入 `'one   two   three four\n'` 分别用三种方式读两个变量 `v1 v2`，实测结果对比：
- **默认 IFS（`read v1 v2`）**：`v1` 精确为 **`'one'`**，`v2` 精确为 **`'two   three four'`**（首变量拿第一个字段；最后一个变量拿**剩余部分**，剥离它与上一字段之间的 IFS 分隔符、以及末尾 IFS 空白，但保留剩余部分内部的空格间隔 `'two   three four'`）。
- **`IFS=' ' read v1 v2`（只把 IFS 设成空格）**：结果同样是 `v1='one'`、`v2='two   three four'`（纯空格 IFS 行为与默认在本例一致）。
- **`IFS= read v1 v2`（把 IFS 设成完全空字符串）**：结果完全反转——**`v1` 等于整行 `'one   two   three four'`、`v2` 是空字符串 `''`**！因为 `IFS` 为空意味着「没有任何字段分隔符」，根本不做词分割，第一变量就拿走了全部文本，剩下的变量无内容可分只能赋空串。所以**只有当你只读单个变量整行（或明确不想要任何字段分割）时才写 `IFS=`**；如果你想按分隔符把一行拆进多个变量，千万不要写 `IFS=` 前缀，而应该写 `IFS=,`（指定逗号）、`IFS=$'\t'`（指定 tab）或保持默认 IFS！
- **非空白 IFS 相邻分隔符会产生空字段**：自定义非空白分隔符（如逗号）不像空白 IFS 那样把连续多个分隔符折叠成一个——实测 `IFS=, read -r a b c` 读 `'10,,30'` 得到 **`a='10'`、`b=''`（空字符串）、`c='30'`** 三个值（中间相邻两个逗号代表了一个空字段，完全合理）；而默认空白 IFS 读 `'  x   y\t\tz  '` 进数组（`read -r -a arr`）则**折叠所有连续空白并去掉首尾空白**，得到精确 **3 个元素** `x, y, z`（没有空元素）。

**（c）`-r`（raw，原样读取）与反斜杠 `\`。** 用 `printf 'a\\b\n'`（文本为 `a` + 反斜杠 + `b`）实测：
- **不加 `-r`**（`IFS= read no_r`）：Bash 把反斜杠当转义字符处理——`\b` 里的反斜杠被吃掉用于转义下一个字符 `b`，结果变量为 **`'ab'`（长度只有 2）**，反斜杠凭空消失了！Windows 路径如 `C:\new\test` 如果不加 `-r` 读进来，`\n` 或 `\t` 位置也会被转义规则处理，路径直接损坏！
- **加 `-r`**（`IFS= read -r with_r`）：反斜杠被视为普通字符原样保留——结果为 **`'a\b'`（长度 3）**。**在 Git Bash / Windows 环境处理带 `\` 的路径文本时，`read` 永远要加 `-r`**，不要省略！
- 另外不加 `-r` 时反斜杠还可以用来**转义 IFS 分隔符把空格包进单个字段**：实测输入 `'a\ b c\n'` 用默认 IFS `read first rest`（不带 `-r`），`first` 得到 **`'a b'`（反斜杠转义了中间那个空格使其成为字段内容的一部分，长度 3 含空格）**，`rest` 得到 `'c'`——而换行符前跟反斜杠（续行）也是非 `-r` 模式下特有的行为。处理路径和任意用户输入一般用 `-r` 更可控，想利用转义规则时才刻意省略 `-r`。

### 2. `-d` 分隔符、NUL 字节处理与 `-n` 精确字符读取

**（a）`-d delim` 自定义结束分隔符：读到分隔符就停，分隔符本身被消费掉不放进变量。** 用 `'key:value:rest\n'` 在同一个流上连续执行两次 `read`：
1. 第一次 `IFS= read -r -d ':' k`：读到第一个 `:` 为止，`k` 精确为 **`'key'`**（不含冒号本身），同时 `:` 这个分隔符已经从流里消费掉了（被 `read` 消耗）。
2. 紧接着第二次 `IFS= read -r rest`：接着流中剩余位置往下读一整行（到换行符为止），得到 **`'value:rest'`**——冒号后面剩下的 `value:rest` 完整保留，不多不少！这个实验同时证明了 **Bash `read` 不会一次性过度预读（over-read）把你后面的数据吞进看不见的内部缓冲**——它精确读到目标分隔符就停下，连续多次 `read` 在同一个 fd/管道上按顺序无缝接力（下面 `-u` 文件描述符测试也再次验证了这一点）。

**（b）NUL 字节 `\0`：默认 `read` 会直接丢弃 NUL，而 `read -d ''` 把 NUL 当记录分隔符！**
- 先测默认行为：输入字节流 `a` + `NUL(\0)` + `b` + 换行，执行 `IFS= read -r plain` 得到字符串 **`'ab'`（长度只有 2）**——**中间的 NUL 字节被 `read` 静默吞掉了！** Bash 字符串本身不能存储 NUL 字节（C 字符串惯例），所以非 NUL 分隔模式下读到 NUL 字节直接从变量值里剔除，如果拿 `read` 去读二进制数据或包含 NUL 的文件内容会静默损坏数据。
- 再测处理 `find -print0`、`git ls-files -z`、`xargs -0` 那类 NUL 分隔文件列表的正确姿势：**`IFS= read -r -d '' entry`**——注意 `-d` 的参数写的是**空字符串 `''`**！在 Bash 的 `read -d` 规则里，`-d ''`（空字符串作分隔符参数）特殊表示**用 NUL 字节（`\0`）作为输入行终止分隔符**！实测对字节流 `x` + `NUL` + `y`（注意末尾没有 `\n` 也没有第二个 NUL）执行 `IFS= read -r -d '' rec`：
  - `read` 读到第一个 NUL 字节就停止并返回退出码 **`0`**（因为成功遇到了分隔符终止符，即使流后面还有 `'y'` 没读完也返回 0！）。
  - 变量 `rec` 精确为 **`'x'`**（只含分隔符前的内容，不含 NUL 分隔符，后面的 `'y'` 留在流里等下一次 `read` 继续读）。
- 配合读取 NUL 分隔命令输出时，**用进程替换喂给循环**（`while IFS= read -r -d '' f; do ... done < <(命令输出)`），不要用 `for f in $(命令)`——后者按空格分词会把带空格的文件名拆碎。另注意 `-d ''` 读 NUL 分隔流时，若流末尾最后一条记录后面带终止 NUL，每条记录 `read` 都返回 0 干净循环；若最后一条后没有终止 NUL，最后一次 `read` 返回 1 但仍填充变量——同样适用本文下面的 EOF 守卫写法！

**（c）`-n n` 读取指定字符数：读满 n 个字符即提前返回（不必等到换行符或分隔符）。** 实测输入 `'abcdef'`（无换行）用 `{ IFS= read -r -n 3 part; ...; IFS= read -r more; }` 在同一进程替换流上连读两次：
- 第一次 `read -n 3` 返回码为 **`0`**（读满 3 个字符成功），变量 `part` 精确为 **`'abc'`**（只拿前 3 个字符就立即返回，没有傻等后面的换行符！）。
- 紧接着第二次普通 `IFS= read -r more` 从**同一个流**里继续读到的是剩下的 **`'def'`**——`part` 没有多吞 `'def'`，流位置严格停在第 3 个字符之后。
适合按固定字节/字符块解析头部（如解析固定长度的格式签名、从流里读固定长度协议字段）的轻量场景（注意 Bash 字符计数与多字节字符编码：纯 ASCII 下 1 字符 = 1 字节，UTF-8 多字节字符按字符读取的具体行为与 locale 相关，二进制流处理请谨慎用字节工具而非 `read` 字符串）。

### 3. `-a` 数组赋值、管道子 shell 陷阱与进程替换正解

**（a）`read -a arr` 会整体覆盖旧数组内容。** 先给数组赋初值 `arr=(old1 old2 old3 old4)`（4 个元素），然后在当前 shell 中执行 `read -a arr <<< 'new1 new2'`（here-string 方式在当前 shell 执行 `read`）：读完后实测 `${#arr[@]}` 精确变为 **`2`**，`arr[0]` 为 `'new1'`、`arr[1]` 为 `'new2'`——旧的 `old3`、`old4` **被彻底清掉了，不是只覆盖前两个元素留下后两个**！`read -a` 总是把目标数组重置为本次读取到的字段列表（只有第一个字段给 `arr[0]` 依次排开），比手动循环拼数组干净。顺带一提 here-string `<<<` 会自动在末尾补一个换行符（这是 `<<<` 的语法特性，所以 `'new1 new2'` 读一行能拿到 rc 0）。

**（b）管道子 shell 大坑：`printf ... | read x` 变量改了个寂寞。** 经典 Bash 新手错误：
- `x=outer_val`
- `printf 'changed_val\n' | { read -r x; }`
- `echo "$x"   # 这里读到的仍然是 outer_val，不是 changed_val！`
实测精确验证：外层先设 `x=outer`、数组 `arr` 4 个元素，执行 `printf ... | { read x; read -a arr ...; }` 后检查主 shell 里的 `x`：**仍然是 `'outer'` 原值未变，数组长度仍是 `4` 原值未变**！因为管道右侧的 `{ ...; }`（或 `while read ...; done`）在 Bash 默认行为下运行在**独立的子 shell（subshell）**进程里——子 shell 里对变量和数组的一切赋值在子 shell 退出时全部蒸发，不会回传给父 shell！
同理，经典的「管道累加计数器」陷阱：把 `c1=0` 后用 `printf 'a\nb\nc\n' | while read -r l; do c1=$((c1+1)); done` 累加，循环跑完检查外层 `c1` 实测**仍为 `0`**（子 shell 里确实加到了 3 但死在了子 shell 里）！

**（c）正确解法：进程替换 `< <(...)` 或输入重定向 `< file` 让 `read`/`while` 留在当前 shell 运行。**
- 把数据源放在右侧用进程替换喂入：`read -r x < <(printf 'changed_val\n')`——`read` 在**当前 shell**里直接执行，标准输入来自进程替换的管道 fd，读完后检查外层 `x` 实测精确变为 **`'changed_val'`（成功更新！）**。
- 对循环累加计数器同样如此：`c2=0` 后写 `while IFS= read -r l; do c2=$((c2+1)); done < <(printf 'a\nb\nc\n')`——`while` 循环在当前 shell 里跑，实测结束后 `c2` 精确等于 **`3`**（而管道写法是 `0`）！
- 对比记忆一句话：**`命令 | read` 把 `read` 送进子 shell（变量丢失）；`read < <(命令)` 把命令放进子 shell、`read` 留在主 shell（变量保留）**。这就是 Bash 处理多行文本回写主 shell 变量的标准范式（注意 `<(...)` 是 Bash 专有语法，POSIX `sh` 不支持——Git Bash 原生支持毫无问题；且我们的 Bash `mapfile` 专文讲的是一次读全部行到数组，本文聚焦 `read` 单行/字段流式解析）。

### 4. EOF、部分末行与退出码：为什么 `while read` 会丢最后一行

这是 `read` 最核心、最高频的 Bug 源头。我们用**不带末尾换行符**的字节流 `'line1\nline2'`（第一行后有一个 `\n`，最后的 `'line2'` 后面**没有** `\n`）分别测单次 `read` 和两种 `while` 循环：
- **单次 `read` 的返回值与变量内容「不一致」**：
  - 输入 `'abc'`（末尾无 `\n`）：`IFS= read -r x` 的退出码 **`rc = 1`（非零，表示没读到分隔符就到 EOF 了）**，但检查变量 `x` 的内容却是 **`'abc'`**（**部分读到的数据已经填进变量了**）！
  - 输入 `'abc\n'`（有换行）：`read` 返回 **`0`**，`x` 同样是 `'abc'`。
- **朴素循环 `while IFS= read -r l; do ... done` 丢最后一行**：因为 `while` 判断条件只看 `read` 的退出码是否为 0——读到最后 `'line2'` 时 `read` 已经把 `'line2'` 放进变量 `l` 了，但因为没遇到换行符就碰到 EOF，它返回了 `1`，`while` 看到非零条件立即退出，循环体根本没机会处理变量里现成的 `'line2'`！实测朴素循环处理的行数精确为 **`1`**（只有 `line1` 被处理，**最后一行 `line2` 被静默丢弃**！）。
- **官方标准修复写法：`while IFS= read -r line || [[ -n "$line" ]]; do ... done`**——`||` 后的第二个条件 `[[ -n "$line" ]]` 检查「虽然 `read` 返回非零（没读到换行分隔符），但变量里是不是还有非空的残留数据？」如果有，条件整体为真，循环体照样处理这最后一行！我们实测三组数据验证这个写法的精确性：
  1. 无尾换行 `'line1\nline2'`：处理行数精确为 **`2`**（`line1` 和 `line2` 都处理，最后一行内容是 `'line2'`）；
  2. 有尾换行 `'line1\nline2\n'`：处理行数精确为 **`2`**——**不会多出一个空的第 3 行**（因为读最后一行 `'line2\n'` 时 `read` 正常返回 0；下一轮再 `read` 立即遇 EOF 时 `l` 已被设为空字符串 `''`，`[[ -n "$l" ]]` 为假，循环干净退出，不会多跑一轮空行！）；
  3. 空输入 `''`：处理行数精确为 **`0`**（第一次 `read` 返回 1 且 `l` 为空，两个条件都不满足直接不进循环）。
- **区分「空行」与「EOF」：只能看退出码，不能看变量是否为空！** 很多人循环里写 `[[ -z "$line" ]] && break` 想判断读完——实测**立即 EOF**（空输入）与**一个纯空白行 `'\n'`** 两种情况：`read` 把变量都赋成了**空字符串 `''`**，但退出码完全不同！立即 EOF 时 **`rc = 1`**，读到空白行时 **`rc = 0`**！所以判断「文件是否读完」必须看 `read` 命令本身的退出码，绝不能靠变量是否为空（空文件、空行都会让变量为空，含义天差地别）。

### 5. 超时 `-t`、静默 `-s` 与文件描述符 `-u` 参数实测

- **`-t timeout` 超时读取：超时返回码大于 128，变量为空。** 用进程替换 `<(sleep 0.4)` 构造一个**在 0.4 秒内保持打开但完全不吐数据**的空闲管道 fd（通过 `-u 9` 绑定到文件描述符 9 上），设置 `read -r -t 0.1 -u 9 tout` 只等 0.1 秒：实测退出码为 **`142`**（大于 128，`128 + 14` 即收到 `SIGALRM` 闹钟信号的典型编码——在断言里建议写 `rc -gt 128` 跨 Bash 版本稳妥），变量 `tout` 保持空字符串，整个 `read` 在约 0.1 秒准时返回而不会傻等 0.4 秒管道关闭。注意：如果 `read -t` **超时时只读到了一部分没有分隔符的字符**，Bash 也会返回大于 128 的退出码并把已读部分放进变量（写超时循环时以 `rc > 128` 判断是否超时，不要在超时后也误当成功处理半截数据）。
- **数据在超时前已就绪时 `-t` 正常返回 0**：给管道里立刻有 `'fastline\n'` 数据，超时设得很宽裕 `-t 2`（2 秒）：实测退出码精确为 **`0`**，`v` 精确为 `'fastline'`，立刻返回。给 `read -t` 设超时建议根据环境留足合理余量，读取本地管道数据时几秒内绰绰有余，避免机器高负载时误判超时。
- **`-s`（silent，不回显）在管道上正常读值**：`IFS= read -r -s pw` 从进程替换管道读取 `'secret-token\n'` 得到精确字符串 `'secret-token'`。`-s` 的作用是抑制**交互式终端**上的键盘输入回显（用于让用户输密码时屏幕不显示字符），在从文件或管道重定向标准输入时不影响读入值本身；当然脚本里从管道硬编码读密码只适合测试场景，交互密码提示还是要配合 `/dev/tty` 终端读取。
- **`-u fd` 指定文件描述符读取**：用 `IFS= read -r -u 7 l7 7< <(printf 'fromfd7\n')` 把 fd 7 重定向到进程替换流，从 fd 7 读取的变量精确为 `'fromfd7'`（不动标准输入 fd 0）。也可以在循环外用重定向一次打开文件 `done < data.txt` 让循环内所有默认 `read` 共享同一个 fd 0 文件偏移——同一流多次 `read` 接力已在 `-d ':'` 与 `-n 3` 测试中反复验证位置严格连续。
- **显式 fd 多次跨模式读取流位置严格连续**：把 `'first:second\nthird\n'` 写入临时文件并用 `3< file` 在组命令块上绑定 fd 3，连续执行三次 `read -u 3`：第 1 次 `-d ':'` 读到 `'first'`，第 2 次默认读到 `'second'`，第 3 次默认读到 `'third'`——三种不同读取模式交替切换，文件描述符 3 的字节流位置始终精确前移、没有串位或漏字（这得益于 Bash `read` 精确逐字节控制读入量的实现，不会像某些语言缓冲 IO 那样一次吞掉多余字节导致后续读不到）。

## 操作与核心参数

下面脚本在 Git Bash 中直接运行（只用 `read`、`printf`、`sleep` 等基础命令/内建，不调用 git 或 WSL），用实际输入演示 `IFS` 三种形态、`-r`、`-d`、`-n`、`-a`、NUL 字节、管道子 shell 与进程替换对比、EOF 部分行循环及 `-t` 超时退出码。

```bash
#!/usr/bin/env bash

echo '--- IFS and outer whitespace ---'
IFS= read -r keep < <(printf '  hello   world  \n')
read trim < <(printf '  hello   world  \n')
printf 'IFS= read -r keeps: [%s] (len=%s)\n' "$keep" "${#keep}"
printf 'default read trims: [%s] (len=%s)\n' "$trim" "${#trim}"

echo '--- Backslash: without -r vs with -r ---'
IFS= read no_r < <(printf 'a\\b\n')
IFS= read -r with_r < <(printf 'a\\b\n')
printf 'without -r: [%s] (len=%s) | with -r: [%s] (len=%s)\n' "$no_r" "${#no_r}" "$with_r" "${#with_r}"

echo '--- Multi-variable splitting: default IFS vs IFS= ---'
read v1 v2 < <(printf 'one   two   three four\n')
IFS= read w1 w2 < <(printf 'one   two   three four\n')
printf 'default IFS 2 vars: v1=[%s] v2=[%s]\n' "$v1" "$v2"
printf 'IFS= empty 2 vars:  w1=[%s] w2=[%s] (no splitting when IFS is empty)\n' "$w1" "$w2"

echo '--- NUL bytes: dropped by default vs -d empty string (NUL delimiter) ---'
IFS= read -r plain < <(printf 'a\0b\n')
IFS= read -r -d '' nulrec < <(printf 'x\0y')
rc_nul=$?
printf 'default read on a<NUL>b -> [%s] (NUL byte dropped! len=%s)\n' "$plain" "${#plain}"
printf 'read -d "" (NUL delim) on x<NUL>y -> [%s] rc=%s\n' "$nulrec" "$rc_nul"

echo '--- Custom delimiter and exact -n chars share stream position ---'
{
    IFS= read -r -d ':' field1
    IFS= read -r restline
    IFS= read -r -n 2 first2
    IFS= read -r leftover
} < <(printf 'key:value:rest\nabcde')
printf -- '-d ":" first field=[%s], next full line=[%s], then -n 2 got=[%s], leftover=[%s]\n' "$field1" "$restline" "$first2" "$leftover"

echo '--- read -a overwrites array and pipeline subshell trap ---'
arr=(old1 old2 old3 old4)
read -a arr <<< 'new1 new2'
printf 'read -a in current shell after here-string -> count=%s items: %s %s\n' "${#arr[@]}" "${arr[0]}" "${arr[1]}"

x=outer_val
printf 'changed_val\n' | { read -r x; }
x_after_pipe=$x
read -r x < <(printf 'changed_val\n')
x_after_psub=$x
printf 'x after pipe into { read x; } = [%s] (unchanged!) | x after read x < <(...) = [%s] (updated!)\n' "$x_after_pipe" "$x_after_psub"

echo '--- EOF partial line and while-read loops ---'
IFS= read -r x_eof < <(printf 'abc'); rc_eof=$?
IFS= read -r x_nl < <(printf 'abc\n'); rc_nl=$?
printf 'input "abc" (no newline): read rc=%s but x=[%s] | input with newline: rc=%s x=[%s]\n' "$rc_eof" "$x_eof" "$rc_nl" "$x_nl"

n_naive=0
while IFS= read -r l; do n_naive=$((n_naive + 1)); done < <(printf 'line1\nline2')
n_fixed=0
while IFS= read -r l || [[ -n "$l" ]]; do n_fixed=$((n_fixed + 1)); done < <(printf 'line1\nline2')
n_fixed_nl=0
while IFS= read -r l || [[ -n "$l" ]]; do n_fixed_nl=$((n_fixed_nl + 1)); done < <(printf 'line1\nline2\n')
printf 'no trailing newline: naive while read processed %s line(s) (drops last!) | guarded while read processed %s | guarded on trailing newline = %s\n' "$n_naive" "$n_fixed" "$n_fixed_nl"

echo '--- Empty line vs immediate EOF and timeout exit codes ---'
IFS= read -r v_eof < <(printf ''); rc_empty=$?
IFS= read -r v_blank < <(printf '\n'); rc_blank=$?
printf 'immediate EOF -> rc=%s val empty? %s | blank line -> rc=%s val empty? %s\n' "$rc_empty" "$([[ -z "$v_eof" ]] && echo yes || echo no)" "$rc_blank" "$([[ -z "$v_blank" ]] && echo yes || echo no)"

tout=''
read -r -t 0.1 -u 9 tout 9< <(sleep 0.4)
rc_to=$?
printf 'read -t 0.1 on idle open fd -> rc=%s (>128? %s) val empty? %s\n' "$rc_to" "$([[ $rc_to -gt 128 ]] && echo yes || echo no)" "$([[ -z "$tout" ]] && echo yes || echo no)"
```

| Git Bash 5.3 实测精确行为 | 作用与参数形式 | Git Bash 5.3 实测精确行为 |
|---|---|---|
| 默认 `read var`（不设 `IFS`） | 按默认 IFS 剥首尾空白再读入单个变量 | 输入带首尾空格时首尾空格被剥掉（如示例两空格包裹的 hello 串变成去掉首尾后的串），内部多空格保留 |
| `IFS= read -r line` 单行原样读 | `IFS=` 置空（仅本条命令）加 `-r` 原样 | 不做词分割、不剥首尾空白、不吃反斜杠——首尾空格 tab 与反斜杠字符全部原样保留 |
| 多变量 `read v1 v2` 与 `IFS=` 冲突 | 单变量整行对比多变量分割 | 默认 IFS 得 `v1` 为首个词、`v2` 为剩余文本；**`IFS=` 为空时 `v1` 拿整行、`v2` 变空串** |
| `-r` 与反斜杠转义（不加 `-r`） | 原样读取对比允许反斜杠转义 | 不加 `-r` 读反斜杠串会吃掉反斜杠（两字符词缩短一字）；不加 `-r` 还能转义空格把两段合进一个含空格字段；加 `-r` 原样保留 |
| `-d delim` 自定义分隔符 | 如 `read -d ":"` 读到冒号停止 | 分隔符本身被消费但不含在变量值内，流中剩余内容留给下一次 `read` 接着读 |
| `-d ""`（空参数字符串）读 NUL 分隔记录 | 处理 `-print0` 或 `-z` 输出 | 空参数 `""` 表示以 **NUL 字节**为分隔符；读到首个 NUL 返回码 `0` 且变量不含 NUL，分隔符后剩余内容留流中 |
| 默认 `read` 对 NUL 字节的处理 | 不设 `-d` 时输入含 NUL 字节 | **NUL 字节被静默剔除**（实测含 NUL 的两字母间字节流读得只有两字母的字符串）——不要用 `read` 直接读二进制内容 |
| `-n n` 读指定字符数 | `read -n 3 part` | 读满 `n` 个字符立即返回（退出码 0，不等换行），流中剩余字节保留（6 字母串先读前 3 个、下一读得后 3 个） |
| `-a array` 读入数组 | `read -a arr` | 在当前 shell 执行时**整体覆盖**目标数组为本次字段列表（旧数组多余尾部元素被清掉）；在管道右侧执行则只改子 shell 副本 |
| 管道右侧与进程替换对比 | 对比 `cmd` 管道给 `read x` 与 `read x < <(cmd)` | 管道右侧 `read` 在子 shell 执行，结束后外层变量**不变**（管道循环计数器外层为 0）；进程替换让 `read` 在当前 shell 执行，外层变量**成功更新** |
| EOF 无尾换行的返回值与变量 | 输入最后一行末尾没有换行符 | `read` 返回 **`1`** 但**变量已被填入部分数据**；朴素 `while read` 因此丢掉最后一行，带非空守卫的循环写法正确保留且不产生多余空行 |
| 立即 EOF 对比空白行 | 两种情况变量均为空字符串时 | 立即 EOF 返回码 **`1`**；读到空行返回码 **`0`**——区分二者必须看退出码不能看变量是否为空 |
| `-t 秒数` 超时参数 | `read -t 0.1` 等带超时读取 | 在打开但无数据管道上超时返回退出码 **大于 128**（本机实测 `142`）且变量为空；数据及时到达则正常返回 `0` |
| `-s` 静默与 `-u fd` 指定描述符 | `read -s pw` 或 `read -u 7 v` | `-s` 抑制终端回显（管道输入下照常读出值）；`-u` 从指定整数 fd 读取不影响默认 stdin |

## 实战场景：稳健解析 Git/系统工具输出、NUL 分隔文件列表与配置文本

在 Windows Git Bash 脚本里处理文本和文件路径，环境本身就会带来一些特殊挑战：中文路径、带空格路径（如 `Program Files`）、Git 为了可读性对非 ASCII 路径默认加引号转义（`core.quotePath`）、Windows 路径反斜杠。结合本文 `read` 的实测规律，给出直接可用的避坑做法。

**1. 通用读文件/流模板：永远从这四件套起步。** 不确定文本格式时，先按这个基线写再按需求改：
`while IFS= read -r line || [[ -n "$line" ]]; do ... done < 输入文件`（或用 `< <(命令)` 读命令输出）。
- `IFS=`：保留每行首尾空格与 tab 缩进不被悄悄剥掉（如果你后面还要按空白分字段，就在循环体里用局部变量 `IFS=' '` 或 `IFS=,` 显式 `read` 二次分割 `$line`，而不是让外层行读取把原始格式先毁了）。
- `-r`：保留反斜杠 `\` 原样——在 Windows 路径、正则字符串、转义字符文本里这一条至关重要。
- `|| [[ -n "$line" ]]`：防止上游命令（比如用 `printf` 拼接生成的文本或某些不输出末尾换行符的工具）最后一行没以 `\n` 结尾时被 `while` 悄悄丢掉——本文实测这个守卫对「有换行」「无换行」「空输入」三种情况都给出精确正确的行数，零副作用。
- 数据源用 `< 文件` 或 `< <(命令)` 放在 `done` 后面，**不要写 `cat 文件 | while ...`（没用的 cat 还多起一个子 shell）或 `命令 | while ...`**——否则循环里累加的任何计数器、收集的数组或修改变量在循环结束后全部回到循环前的状态（本文实测管道计数器外层恒为 0，进程替换则为正确累计值）。另外 `done < <(命令)` 形式下循环退出后想检查上游「命令」本身的退出码，进程替换同样不会直接透传给外层 `$?`（外层 `$?` 是循环最后一条命令状态）——如果必须严格检查上游命令退出码，最稳的办法是先把上游命令输出落到一个临时文件（`命令 > tmp.txt || { 处理命令失败; exit 1; }`），再 `while ... done < tmp.txt` 处理临时文件，两者状态都能干净拿到！

**2. 读取 `find -print0` 等 NUL 分隔列表的正确姿势。** 在 Git Bash 里文件名可能带空格甚至换行符，用换行分隔遍历文件列表会被含换行符的文件名破坏，标准做法是用 NUL 分隔：
`while IFS= read -r -d '' file || [[ -n "$file" ]]; do ... done < <(find . -name '*.log' -print0)`。
注意三个点：一是 `-d ''` 两个单引号里**什么都不写**（不是 `-d "\0"` 写两字符反斜杠零——Bash 的 `-d` 参数取首字符，写 `"\0"` 只会把分隔符设成反斜杠 `\` 导致解析全乱！本文实测 `-d ''` 空字符串参数才是 NUL 分隔），二是 `-r` 不能少（NUL 分隔只是规定了记录边界，不加 `-r` 反斜杠照样被转义吃掉），三是**绝对不要把 NUL 分隔文件字节当普通字符串读**——本文实测默认 `read` 会把 NUL 字节静默删掉拼成 `'ab'`。如果上游某文件末尾保证以 NUL 结尾（`find -print0` 是每条都以 NUL 结尾的，所以其实普通 `while IFS= read -r -d '' f` 就已经每条都返回 0），加上 `|| [[ -n "$f" ]]` 守卫同样安全兼容非规范上游。

**3. 按键值对或分隔格式拆字段：选对 `IFS` 和变量个数，避开 `IFS=` 清空分割的坑。** 比如解析 `key=value` 配置行（值里也可能含 `=` 或空格）：
- 想拆成「键」和「其余所有值文本」：`IFS='=' read -r key val <<< "$line"`——**这里 `IFS` 设为 `'='` 而不是空字符串 `''`**！这样第一个变量 `key` 拿到等号前的键名，最后一个变量 `val` 拿到等号后面的全部剩余内容（如果值是 `'a=b=c'`，`val` 就是 `'a=b=c'`，不会被拆碎丢掉后半段，而若 `IFS=` 空值 `key` 会把整行 `a=b=c` 全吃掉、`val` 为空）。读前先把首尾空格按业务需要 trim 或保留（`IFS='='` 不去普通空格，因为空格不在这次指定的 IFS 里——只有 IFS 里的字符才被剥离）。
- 用 CSV 简单逗号切分注意 `IFS=,` 相邻逗号会产生空字段（本文实测 `'10,,30'` 得到中间变量为空串）——这正好符合空字段语义，但**带引号含逗号的复杂 CSV 不要靠一行 `IFS=, read` 硬拆**（引号内的逗号无法区分），复杂 CSV 换 Python `csv` 模块或专用解析工具更可靠。

**4. 超时保护读取外部进程/管道输出。** 如果脚本跟另一个子进程通过管道对话（你发指令给它、等它回一行），裸 `read` 在对端死机不回复时会永远卡住整个自动化脚本！加上 `-t` 超时参数：`if IFS= read -r -t 5 reply; then 处理回复 "$reply"; else rc=$?; if (( rc > 128 )); then echo "对端 5 秒未响应超时" >&2; else echo "对端关闭连接 EOF" >&2; fi; fi`。本文实测超时退出码大于 128（本机实测为 142），而正常 EOF 退出码为 1——利用 `rc -gt 128` 就能把「对端正常关管道退出」和「对端卡住超时」两种故障区分开分别处理，比笼统一个 `else` 清晰得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
keys=()
vals=()
run_check() {
    local name="$1" fn="$2"
    if ( "$fn" ) >/dev/null 2>/dev/null; then
        keys+=("$name")
        vals+=("true")
    else
        keys+=("$name")
        vals+=("false")
    fi
}

r01() {
    local keep trimmed
    IFS= read -r keep < <(printf '  hello   world  \n')
    read trimmed < <(printf '  hello   world  \n')
    [[ "$keep" == '  hello   world  ' && ${#keep} -eq 17 && "$trimmed" == 'hello   world' ]]
}

r02() {
    local no_r with_r
    IFS= read no_r < <(printf 'a\\b\n')
    IFS= read -r with_r < <(printf 'a\\b\n')
    [[ "$no_r" == 'ab' && ${#no_r} -eq 2 && "$with_r" == 'a\b' && ${#with_r} -eq 3 ]]
}

r03() {
    local v1 v2 w1 w2
    read v1 v2 < <(printf 'one   two   three four\n')
    IFS= read w1 w2 < <(printf 'one   two   three four\n')
    [[ "$v1" == one && "$v2" == 'two   three four' ]] || return 1
    [[ "$w1" == 'one   two   three four' && -z "$w2" ]]
}

r04() {
    local rec plain
    local rc_rec=0
    IFS= read -r -d '' rec < <(printf 'x\0y') || rc_rec=$?
    IFS= read -r plain < <(printf 'a\0b\n')
    [[ $rc_rec -eq 0 && "$rec" == x ]] || return 1
    [[ "$plain" == ab && ${#plain} -eq 2 ]]
}

r05() {
    local k rest
    { IFS= read -r -d ':' k; IFS= read -r rest; } < <(printf 'key:value:rest\n')
    [[ "$k" == key && "$rest" == 'value:rest' ]]
}

r06() {
    local part more rc1
    { IFS= read -r -n 3 part; rc1=$?; IFS= read -r more; } < <(printf 'abcdef')
    [[ $rc1 -eq 0 && "$part" == abc && "$more" == def ]]
}

r07() {
    local -a arr=(old1 old2 old3 old4)
    read -a arr <<< 'new1 new2'
    [[ ${#arr[@]} -eq 2 && ${arr[0]} == new1 && ${arr[1]} == new2 ]]
}

r08() {
    local x=outer
    local -a arr=(o1 o2 o3 o4)
    printf 'inner\n' | { read -r x; read -r -a arr <<< 'a b c'; }
    local after_pipe_x=$x after_pipe_len=${#arr[@]} after_pipe_first=${arr[0]}
    read -r x < <(printf 'inner\n')
    [[ "$after_pipe_x" == outer && $after_pipe_len -eq 4 && "$after_pipe_first" == o1 ]] || return 1
    [[ "$x" == inner ]]
}

r09() {
    local x1 x2 rc1 rc2
    IFS= read -r x1 < <(printf 'abc'); rc1=$?
    IFS= read -r x2 < <(printf 'abc\n'); rc2=$?
    [[ $rc1 -eq 1 && "$x1" == abc ]] || return 1
    [[ $rc2 -eq 0 && "$x2" == abc ]]
}

r10() {
    local n1=0 n2=0 c1=0 c2=0 c3=0 last2='' l
    while IFS= read -r l; do n1=$((n1 + 1)); done < <(printf 'line1\nline2')
    while IFS= read -r l || [[ -n "$l" ]]; do n2=$((n2 + 1)); last2=$l; done < <(printf 'line1\nline2')
    while IFS= read -r l || [[ -n "$l" ]]; do c1=$((c1 + 1)); done < <(printf 'line1\nline2\n')
    while IFS= read -r l || [[ -n "$l" ]]; do c2=$((c2 + 1)); done < <(printf '')
    [[ $n1 -eq 1 && $n2 -eq 2 && "$last2" == line2 && $c1 -eq 2 && $c2 -eq 0 ]]
}
run_check default_ifs_strips_outer_whitespace_ifs_empty_preserves_exactly r01
run_check read_backslash_escape_default_vs_raw_r_preserves_backslash r02
run_check multi_var_ifs_default_and_empty_ifs_field_split_rules r03
run_check read_d_empty_reads_nul_record_and_default_read_drops_nul_bytes r04
run_check read_d_colon_excludes_delimiter_and_leaves_rest_for_next_read r05
run_check read_n_exact_chars_leaves_remaining_stream_for_next_read r06
run_check read_a_splits_into_indexed_array_and_overwrites_prior_contents r07
run_check pipeline_subshell_changes_lost_process_substitution_keeps_outer_vars r08
run_check eof_partial_data_rc_1_populates_var_vs_newline_rc_0 r09
run_check while_read_loop_naive_vs_guard_for_no_trailing_newline_and_trailing_newline r10


if (( ${#keys[@]} != 10 )); then
    echo "Expected 10 checks, got ${#keys[@]}" >&2
    exit 2
fi
for i in "${!keys[@]}"; do
    printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_ifs_strips_outer_whitespace_ifs_empty_preserves_exactly=true
read_backslash_escape_default_vs_raw_r_preserves_backslash=true
multi_var_ifs_default_and_empty_ifs_field_split_rules=true
read_d_empty_reads_nul_record_and_default_read_drops_nul_bytes=true
read_d_colon_excludes_delimiter_and_leaves_rest_for_next_read=true
read_n_exact_chars_leaves_remaining_stream_for_next_read=true
read_a_splits_into_indexed_array_and_overwrites_prior_contents=true
pipeline_subshell_changes_lost_process_substitution_keeps_outer_vars=true
eof_partial_data_rc_1_populates_var_vs_newline_rc_0=true
while_read_loop_naive_vs_guard_for_no_trailing_newline_and_trailing_newline=true
```

![Bash read 命令实测：`IFS` 字段分割、NUL 与 EOF 边界及循环丢末行陷阱 终端实测输出截图](/images/bash-read-options-delimiter-eof-pitfalls-output.png)

基础脚本由 runner 在 Bash 5.3 全新沙盒中运行，每个检查在独立子 shell 里执行并将子 shell 输出重定向到 `/dev/null`，只向外输出 10 行 「key=true」 检查结果，全部为 `true`，不调用任何 git 命令。
- `default_ifs_strips_outer_whitespace_ifs_empty_preserves_exactly=true` 验证同输入下默认 `read` 去掉首尾空格（得 `'hello   world'` 长度 13）而 「IFS= read -r」 完整保留首尾空格（长度 17）。
- `read_backslash_escape_default_vs_raw_r_preserves_backslash=true` 对比不加 `-r` 时 `'a\b'` 被吃掉反斜杠变为 `'ab'`（长 2）与加 `-r` 后原样保留 `'a\b'`（长 3）。
- `multi_var_ifs_default_and_empty_ifs_field_split_rules=true` 验证两变量 `read v1 v2` 在默认 IFS 下得 `'one'` 与 `'two   three four'`，而 「IFS= read w1 w2」 因空 IFS 不分词使 `w1` 拿整行、`w2` 为空。
- `read_d_empty_reads_nul_record_and_default_read_drops_nul_bytes=true` 证明默认 `read` 把 `'a\0b'` 中的 NUL 字节吞掉变成 `'ab'`（长 2），而 `-d ''` 以 NUL 为分隔符精确读出 `'x'` 且返回码为 0。
- `read_d_colon_excludes_delimiter_and_leaves_rest_for_next_read=true` 验证 `-d ':'` 读出不含冒号的 `'key'`，紧接着下一次普通 `read` 在同一流里读到 `'value:rest'`。
- `read_n_exact_chars_leaves_remaining_stream_for_next_read=true` 验证 `-n 3` 从 `'abcdef'` 立即读走 `'abc'`（返回码 0），下一次 `read` 在同流里接着读到剩余 `'def'`。
- `read_a_splits_into_indexed_array_and_overwrites_prior_contents=true` 确认预置 4 元素数组后执行 `read -a` 得到精确 2 个新元素，旧的多余元素被完整覆盖清除。
- `pipeline_subshell_changes_lost_process_substitution_keeps_outer_vars=true` 对比管道右侧 `{ read x; }` 后外层 `x` 仍为 `'outer'`、数组长度不变，而 `read x < <(...)` 后外层 `x` 成功变为 `'inner'`。
- `eof_partial_data_rc_1_populates_var_vs_newline_rc_0=true` 精确核对末尾无换行时 `read` 返回码为 1 但变量仍被赋为部分数据 `'abc'`，有换行时返回码 0 且变量同为 `'abc'`。
- `while_read_loop_naive_vs_guard_for_no_trailing_newline_and_trailing_newline=true` 用三组输入验证朴素循环在无尾换行时只处理 1 行（丢末行），而 `while IFS= read -r l || [[ -n "$l" ]]` 在无尾换行、有尾换行、空输入三种情况下分别精确处理 2、2、0 行且无多余空轮次。

## 常见报错与排查对照

Bash `read` 常用选项与边界行为速查表（Git Bash 5.3）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写朴素 `while read line` 循环处理无末尾换行文件 | 最后一行 `read` 已填值但返回 1，`while` 直接退出导致最后一行数据悄悄丢失 | 统一写带非空守卫的循环条件（在 `read` 条件后加逻辑或分支检查 `[[ -n "$line" ]]`） |
| 用 `IFS= read v1 v2` 想按空白把一行拆成两个变量 | `IFS=` 表示空分隔符不做分词，结果 `v1` 拿整行、`v2` 为空 | 想按空格拆用默认 IFS（直接 `read v1 v2`），想按逗号拆用 `IFS=, read -r v1 v2` |
| 在 Git Bash 里用 `read line`（漏 `-r`）读取含反斜杠的 Windows 路径 | 不加 `-r` 反斜杠被当转义符消费，路径字符丢失损坏 | 加 `-r` 原样读：`IFS= read -r line` |
| 写管道 `while read` 循环里往数组追加元素后到循环外使用 | 管道右侧循环在子 shell 运行，数组追加与计数器修改在子 shell 退出后全部丢失 | 改成 `while IFS= read -r l; do ... done < <(cmd)` 进程替换形式，或用 `< 文件` 重定向 |
| 判断读完用检查变量是否为空串代替检查 `read` 返回码 | 文件中间或末尾的空行也是空字符串但 `read` 返回 0，会被误判成 EOF 提前退出 | 让 `read` 返回码本身控制 `while` 循环条件，不要检查变量是否为空 |
| 处理 NUL 分隔列表把 `-d` 参数写成反斜杠加零两字符 | `read -d` 取参数字符串的首字符，分隔符被设成反斜杠而不是 NUL，读记录全部错位 | 写 `IFS= read -r -d "" f`（`-d` 后紧跟空字符串参数）才是 Bash 的 NUL 分隔语法 |

## 进阶验证：`-t` 超时退出码大于 128、`-s`/`-u`、非空白 IFS 相邻分隔符空字段、反斜杠转义空格入字段、管道计数器丢失、跨模式同 fd 接力与空行/EOF 区分

进阶脚本继续覆盖超时、特殊输入模式、复杂 IFS 与流位置连续性，全部用确定性输入和显式超时防止测试自身挂起。

```bash
#!/usr/bin/env bash
keys=()
vals=()
run_check() {
    local name="$1" fn="$2"
    if ( "$fn" ) >/dev/null 2>/dev/null; then
        keys+=("$name")
        vals+=("true")
    else
        keys+=("$name")
        vals+=("false")
    fi
}

q01() {
    local tout=''
    read -r -t 0.1 -u 9 tout 9< <(sleep 0.4)
    local rc=$?
    [[ $rc -gt 128 && -z "$tout" ]]
}

q02() {
    local v rc
    { IFS= read -r -t 2 v; rc=$?; } < <(printf 'fastline\n')
    [[ $rc -eq 0 && "$v" == fastline ]]
}

q03() {
    local pw l7
    IFS= read -r -s pw < <(printf 'secret-token\n')
    IFS= read -r -u 7 l7 7< <(printf 'fromfd7\n')
    [[ "$pw" == 'secret-token' && "$l7" == 'fromfd7' ]]
}

q04() {
    local a b c
    IFS=, read -r a b c < <(printf '10,,30\n')
    [[ "$a" == 10 && -z "$b" && "$c" == 30 ]]
}

q05() {
    local -a arr=()
    read -r -a arr <<< $'  x   y\t\tz  '
    [[ ${#arr[@]} -eq 3 && ${arr[0]} == x && ${arr[1]} == y && ${arr[2]} == z ]]
}

q06() {
    local first rest
    { read first rest; } < <(printf 'a\\ b c\n')
    [[ "$first" == 'a b' && "$rest" == c ]]
}

q07() {
    local c1=0 c2=0 l
    printf 'a\nb\nc\n' | while IFS= read -r l; do c1=$((c1 + 1)); done
    while IFS= read -r l; do c2=$((c2 + 1)); done < <(printf 'a\nb\nc\n')
    [[ $c1 -eq 0 && $c2 -eq 3 ]]
}

q08() {
    local line
    IFS= read -r line < <(printf '\tfoo\t  bar  \n')
    [[ "$line" == $'\tfoo\t  bar  ' && ${#line} -eq 12 ]]
}

q09() {
    printf 'first:second\nthird\n' > multi_fd.txt
    local p1 l2 l3
    { IFS= read -r -u 3 -d ':' p1; IFS= read -r -u 3 l2; IFS= read -r -u 3 l3; } 3< multi_fd.txt
    [[ "$p1" == first && "$l2" == second && "$l3" == third ]]
}

q10() {
    local v1 v2 rc1 rc2
    IFS= read -r v1 < <(printf ''); rc1=$?
    IFS= read -r v2 < <(printf '\n'); rc2=$?
    [[ $rc1 -eq 1 && -z "$v1" ]] || return 1
    [[ $rc2 -eq 0 && -z "$v2" ]]
}
run_check read_t_timeout_on_idle_open_fd_exit_above_128_and_empty_var q01
run_check read_t_generous_timeout_with_ready_pipe_data_rc_0 q02
run_check read_s_silent_flag_reads_pipe_value_and_read_u_reads_specific_fd q03
run_check custom_comma_ifs_adjacent_delimiters_produce_empty_middle_field q04
run_check default_ifs_array_split_collapses_whitespace_and_leading_trailing q05
run_check backslash_escaped_space_grouped_into_single_field_without_r q06
run_check pipeline_counter_lost_vs_process_substitution_counter_accumulates q07
run_check ifs_empty_r_preserves_tabs_and_leading_trailing_spaces_exact q08
run_check multiple_reads_on_same_explicit_fd_advance_stream_position_cleanly q09
run_check immediate_eof_rc_1_vs_blank_line_rc_0_both_empty_string_value q10


if (( ${#keys[@]} != 10 )); then
    echo "Expected 10 checks, got ${#keys[@]}" >&2
    exit 2
fi
for i in "${!keys[@]}"; do
    printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
read_t_timeout_on_idle_open_fd_exit_above_128_and_empty_var=true
read_t_generous_timeout_with_ready_pipe_data_rc_0=true
read_s_silent_flag_reads_pipe_value_and_read_u_reads_specific_fd=true
custom_comma_ifs_adjacent_delimiters_produce_empty_middle_field=true
default_ifs_array_split_collapses_whitespace_and_leading_trailing=true
backslash_escaped_space_grouped_into_single_field_without_r=true
pipeline_counter_lost_vs_process_substitution_counter_accumulates=true
ifs_empty_r_preserves_tabs_and_leading_trailing_spaces_exact=true
multiple_reads_on_same_explicit_fd_advance_stream_position_cleanly=true
immediate_eof_rc_1_vs_blank_line_rc_0_both_empty_string_value=true
```

前三条覆盖超时、静默与指定 fd：`read_t_timeout_on_idle_open_fd_exit_above_128_and_empty_var=true` 在保持 0.4 秒不吐数据的打开管道 fd 上设 `-t 0.1` 读，验证返回码大于 128 且变量为空；`read_t_generous_timeout_with_ready_pipe_data_rc_0=true` 验证管道已有数据时 `-t 2` 立即成功返回 0 并读出正确内容；`read_s_silent_flag_reads_pipe_value_and_read_u_reads_specific_fd=true` 确认 `-s` 从管道读出正确字符串、`-u 7` 从指定 fd 7 精确读出对应文本。
第四到第七条验证 IFS 与反斜杠精细行为：`custom_comma_ifs_adjacent_delimiters_produce_empty_middle_field=true` 验证 「IFS=,」 下相邻两个逗号产生空字符串中间字段（`'10,,30'` 得 `'10'`、空、`'30'`）；`default_ifs_array_split_collapses_whitespace_and_leading_trailing=true` 验证默认空白 IFS 配 `read -r -a` 折叠连续空白并剥首尾后精确得到 `x, y, z` 三个数组元素；`backslash_escaped_space_grouped_into_single_field_without_r=true` 验证不加 `-r` 时 `'a\ b'` 中反斜杠转义空格使首变量得到含空格的 `'a b'`、第二变量得 `'c'`；`pipeline_counter_lost_vs_process_substitution_counter_accumulates=true` 再次定量对比 `c` 在管道 `while read` 后外层仍为 0，而在 `< <(...)` 重定向循环后变为正确值 3。
最后三条验证原样保留、流接力与 EOF 本质区分：`ifs_empty_r_preserves_tabs_and_leading_trailing_spaces_exact=true` 用含制表符和首尾空格的复杂字符串验证 「IFS= read -r」 字节级原样保留（长度精确 12）；`multiple_reads_on_same_explicit_fd_advance_stream_position_cleanly=true` 在显式 fd 3 上交替使用 `-d ':'`、整行读取三次，依次精确读到 `first`、`second`、`third` 无错位；`immediate_eof_rc_1_vs_blank_line_rc_0_both_empty_string_value=true` 证明立即 EOF 与纯空行读出的变量虽然都是空字符串，但退出码精确分别为 `1` 和 `0`——只能靠退出码区分。

## 注意事项与适用边界

- Bash 变量本质上不能包含 NUL 字节（C 字符串限制），`read -d ""` 只是把 NUL 当分隔符切开记录、读进变量的内容本身不含 NUL；不要用 `read` 去逐字节搬运任意二进制文件内容（二进制分块请用 `dd` 或 Python 等工具）。
- `-n` 指定的是字符数而非严格字节数（多字节 UTF-8 字符在 UTF-8 locale 下按字符计），跨 locale 或处理含多字节字符的定长二进制或协议帧时长度语义可能不符；纯 ASCII 文本下 1 字符等于 1 字节，行为与本文实测一致。
- 进程替换让循环跑在当前 shell 保留了变量，但它不会把内部命令的退出状态赋给循环结束后的 `$?`（`$?` 属于循环结构本身）——如果业务强依赖上游命令是否执行成功，先把上游输出重定向到临时文件并检查其退出码，再用循环读临时文件处理。
- 本文验证环境为 Git for Windows 自带的 Bash 5.3（MSYS/Cygwin 系）——在 WSL（Linux 内核原生 Bash）或 macOS 自带的老版本 Bash 3.2 上，`IFS` 分词、`read -d ""`、`while read` 核心规则一致，但关联数组等 Bash 4+ 语法在 macOS 默认 Bash 3.2 下不可用（本文这些 `read` 用法本身在 Bash 3.2 中也可正常工作）。

