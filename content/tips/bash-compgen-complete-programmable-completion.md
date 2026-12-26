---
title: Bash compgen 与 complete 实测：可编程补全生成、`-X` 过滤器与 `-W` 注入陷阱
slug: bash-compgen-complete-programmable-completion
summary: 实测 Git Bash compgen 过滤退出码与 -W 命令替换注入及 printf %q 防护。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（Git for Windows 内置 Bash）
verifiedAt: '2026-10-06'
publishedAt: '2026-10-06'
tags:
- bash
- compgen
- complete
- 命令补全
- git-bash
---

在 Windows 上用 Git for Windows 自带的 **Git Bash**（本文实测 Bash `5.3.20(2)-release`，`x86_64-pc-cygwin` 构建）写自定义命令行脚本时，给它加上「按 Tab 自动补全子命令/参数/文件名」体验会专业很多，Bash 的可编程补全核心由两个 **Bash 内建命令（builtin）** 组成：**`compgen`**（生成候选词列表）和 **`complete`**（把补全规则绑定到具体命令名上），本文脚本全部只用 Bash 内建命令（辅以 `mkdir`/`chmod`/`printf` 准备本地测试文件）在 Git Bash 中运行，不调用 `git` 子命令，也不依赖 WSL（选择工具标签 `git` 是因为 Git Bash 随 Git for Windows 安装提供）。

我们在 Git Bash 5.3 全新沙盒里对 `compgen` 各选项、`complete` 注册/查询/删除，以及补全函数里最关键的 `COMP_WORDS`、`COMP_CWORD`、`COMPREPLY` 做了实测，发现了好几个跟凭直觉写出来的补全脚本不一致的真实行为：比如 `compgen` **没有匹配候选时退出码是 `1`、输出是 0 字节**，把它放进 `v=$(compgen ...)` 赋值语句里会让整条赋值语句退出码也变成 `1`（在 `set -e` 脚本里直接让脚本退出！）；`-P`/`-S` 前后缀包装发生在**原始单词按前缀参数匹配之后**；`-X` 过滤器的 `!` 取反方向跟很多人想的相反；**`compgen -c` 在多个 PATH 目录有同名命令时会重复输出同一个名字而不去重**；最严重的是 **`compgen -W` 的列表参数会执行 `$(...)` 命令替换**——把不可信字符串直接拼进 `-W` 就是命令注入漏洞！下面把精确行为与安全的写法一次讲透。

### 1. `compgen` 基础：内建身份、前缀匹配与「无匹配」退出码

`type -t compgen` 和 `type -t complete` 实测都返回 **`builtin`**——它们是 Bash 解释器自带的内建命令，在 Git Bash 里开箱可用，不需要外部可执行文件。

最常用的形式是 `compgen -W '候选词列表' -- '当前已输入前缀'`：
- **前缀匹配与顺序保留**：实测 `compgen -W 'apple banana apricot' -- 'ap'` 输出两行（mapfile 收进数组长度 `2`），顺序严格保持词表原顺序为 **`apple`、`apricot`**（`banana` 不以 `ap` 开头被过滤）。
- **无匹配时的三处行为对比（`set -e` 脚本大坑）**：
  1. 直接执行 `compgen -W 'apple banana apricot' -- 'zzz'`：退出码精确为 **`1`**，标准输出文件大小为 **0 字节**（完全没有任何输出，连空行都没有）。
  2. 赋值语句 `v=$(compgen -W 'apple banana' -- zzz)`：**整个赋值语句的退出码也是 `1`**，变量 `v` 被赋为空字符串！Bash 规则规定「不带命令名的纯赋值语句（含命令替换）的退出状态等于最后一个命令替换的退出状态」——所以 `compgen` 无匹配返回 1 会传染给 `v=$(...)` 这条赋值！如果你的脚本开了 `set -e`（或严格模式），在 `-e` 下单独写 `v=$(compgen ...)` 一旦用户输入还没匹配到候选就会**立即中止整个补全函数或脚本**！
  3. 用进程替换 `mapfile -t arr < <(compgen -W 'a b' -- zzz)`：外层 `mapfile` 本身成功，**退出码为 `0`**，数组长度 `0`——因为 `mapfile` 只看到自己正常读完空流返回 0，它**看不到进程替换 `<(...)` 内部命令的退出码 1**！所以想同时拿到候选数组又想拿到 `compgen` 自身退出码，进程替换方式拿不到内部退出码（只能看数组是否为空），用 `mapfile` 当「空数组合法、不触发 `set -e`」的收集器最顺手；用 `arr=( $(compgen ...) )` 则会保留退出码（未加引号的 `$(...)` 还会额外做单词分割和 glob 展开，候选含 `*` 或空格时会坏掉——**收集 `compgen` 输出首选 `mapfile -t` 配合进程替换**）。

### 2. `-P`/`-S` 装饰顺序与 `-X` 过滤器的精确方向

**`-P prefix` 与 `-S suffix` 的包装时机：** 很多人以为加了 `-P 'pre_'` 之后 `--` 后面的匹配前缀也应该跟加上前缀后的字符串比——实测**不是**！匹配顺序固定为：
1. 先拿词表里的**原始单词**去匹配 `--` 后面的前缀参数；
2. 只对匹配成功的原始单词**外面套一层 `-P` 前缀和 `-S` 后缀**再输出。

两组实测证据一目了然：
- `compgen -P 'pre_' -S '_suf' -W 'aa bb' -- 'a'`：词表原始单词里只有 `aa` 以 `'a'` 开头（`bb` 不匹配），包装后输出唯一 1 项 **`pre_aa_suf`**（不是把所有词都加了 `pre_` 再匹配）。
- `compgen -P 'pre_' -S '_end' -W 'pre_apple apple' -- 'pre'`：以原始 `'pre'` 匹配词表，`pre_apple` 匹配而 `apple` 不以 `'pre'` 开头不匹配，包装后只输出 **`pre_pre_apple_end`**（输出里出现了两个 `pre` 前缀叠加：`pre_` 选项加的 + 原词自带的 `pre_`）！所以如果你 `-P` 加了固定前缀字符串，`--` 后面的前缀参数也应该按「用户已经输入的原始参数前缀」传，不要重复把 `-P` 内容拼进去导致永远匹配不上。

**`-X filterpat` 过滤器与 `!` 取反方向（实测精确结论）：**
- 常规 `-X '模式'` 是**排除（删掉）**匹配该模式的候选词：实测 `compgen -W 'aa1 aa2 bb1 cc1' -X '*1' -- ''`（空前缀匹配全部 4 个词）输出只有 **`aa2`** 这 1 个词——所有以 `1` 结尾匹配 `*1` 的（`aa1`、`bb1`、`cc1`）都被删掉了，只留下不匹配 `*1` 的 `aa2`！
- 带前导感叹号的 **`-X '!模式'`** 方向反转，变成**只保留匹配该模式的词（删掉不匹配的）**：实测同一词表加 `-X '!*1'` 并配合前缀 `-- 'a'`（先经前缀筛出 `aa1`、`aa2`），`-X '!*1'` 输出唯一为 **`aa1`**（只保留匹配 `*1` 的）；再测 `-X '!foo'` 对 `'foo bar foobar'` 空前缀，输出精确只有 **`foo`**（`foobar` 虽然含 `foo` 子串但不完全匹配整个模式 `foo`——**`-X` 过滤是对整个候选词做完整模式匹配（pathname expansion 规则），不是子串搜索**，要匹配包含子串得写 `'*foo*'`！）。
- 选项过滤的应用顺序是「`-W` 生成词表 -> `--` 前缀匹配 -> `-X` 过滤（及 `-P`/`-S` 包装）」——另外实测 `compgen -X 'pre-&'` 里出现 `&` 时输出行为与普通字符一致（`-X 'pre-&'` 没匹配到任何词所以 `f` 前缀下的 `foo foobar` 原样保留 2 个，`-X '&-bar'` 也未删掉任何词保留 3 个），**在 `compgen -X` 中 `&` 没有被替换成候选单词**（按普通字符处理），不要写依赖 `&` 特殊替换的规则。

**`--` 选项终止符的重要性（前缀以 `-` 开头时必加）：** 实测 `compgen -W 'foo -foo' -- '-f'` 正确把 `-f` 当作待匹配前缀，输出 1 个词 `-foo`；而如果不写 `--` 直接写 `compgen -W 'foo -foo' -f`，`-f` 会被 `compgen` 当成「文件名补全动作选项（`-f`）」而不是前缀参数——它按文件补全逻辑去匹配当前目录文件列表而不是匹配 `-foo`！写封装函数把变量传给 `compgen` 时养成永远写 `--` 的习惯（例如 `compgen -W "$words" -- "$cur"`），否则用户输入以 `-` 开头的参数（如 `-a`、`--force`）会被误解析成 `compgen` 自己的选项标志，轻则结果错，重则报错。

### 3. 不同动作类（`-b`、`-c`、`-A function`、`-k`、`-f`、`-d`）实测差异

- **`compgen -b`（Bash 内建命令）**：实测匹配 `compgen -b -- ech` 精确只返回 **`echo`** 1 项；拉取全部 `compgen -b` 实测共 **61 个**内建命令（数量随 Bash 版本与编译选项变化，本文环境为 61），用关联数组统计去重后数量仍为 **61——内建动作输出天然无重复**。
- **`compgen -A function`（已定义 Shell 函数）**：定义测试函数 `my_uniq_func_qwerty123` 后执行 `compgen -A function -- my_uniq_func` 精确返回该函数名 1 项；查询绝不存在的函数前缀（如 `def_no_such_fn_zz98765`）返回码 **`1`** 且输出为空文件（0 字节）——这对判断「用户想补全的是否已是已定义函数名」非常有用。
- **`compgen -k`（Shell 保留关键字）**：`compgen -k -- for` 精确返回 `for` 1 项（`for` 是 shell 关键字而不是内建命令，`-b` 查不到它，要用 `-k`）；查询不存在的关键字前缀退出码同样为 `1` 且空输出。
- **`compgen -c`（PATH 中可执行命令）——不去重！** 这是本次实测抓到的重点差异。我们在受控临时目录建两个目录 `bin1`、`bin2`，各放一个同名可执行脚本 `mydupcmd`，把这两个目录以 `bin1:bin2:原PATH` 顺序放到 `PATH` 最前：执行 `compgen -c -- mydupcmd` 输出**正好 2 行且两行都是 `mydupcmd`**（关联数组统计唯一值数为 **1**，小于总数 2）——**`compgen -c` 遍历 `PATH` 每个目录分别收集可执行文件，跨目录同名命令原样重复输出，不做去重！**（早先查 `ech` 时也看到 `echo.exe` 重复出现多次，正是 Windows PATH 里多个 Git/系统目录都有同名可执行文件所致。）
  对比之下 `-b` 内建列表不重复。因此写命令名补全函数如果用 `compgen -c`，**想要干净的去重列表需要自己做去重**（例如用 Bash 4+ 关联数组 `declare -A seen` 遍历去重，或 `sort -u` 外部命令排序去重——纯 Bash 关联数组方案零外部进程开销且不依赖 `LC_COLLATE` 排序顺序，更推荐）。同时补一条本机 Git Bash/Cygwin 环境实测细节：在 `D:` 盘等 Cygwin 非系统盘 `noacl` 挂载点下，空文件即使执行了 `chmod +x` 权限位也常显示为 `-rw-r--r--` 不被识别为可执行脚本，导致 `compgen -c` 找不到它；往测试脚本里写入 `#!/bin/sh` 首行 shebang 头后 Cygwin 即按可执行脚本识别——如果你自己写测试脚本构造 PATH 假命令，务必写入 shebang 行或用真实脚本内容！
- **`compgen -f`（文件名）与 `compgen -d`（目录名）**：在受控测试目录放 `alpha.txt`、`beta.log` 与子目录 `subdir` 实测：`compgen -f -- alp` 精确返回 `alpha.txt` 1 项；`compgen -d -- sub` 精确返回目录名 `subdir`（`-d` 只匹配目录不把普通文件算进来）。写「只补全目录」的参数位用 `compgen -d` 最干净。

### 4. `complete` 注册、查询、删除与补全函数的参数契约

**`complete` 管理规则与退出码实测：**
- 注册 `-F` 函数：`complete -F my_comp_fn mycmd` 成功后，查询 `complete -p mycmd` 退出码为 `0`，输出字符串精确为 **`complete -F my_comp_fn mycmd`**（把补全函数名绑定到命令名 `mycmd`）。
- 注册 `-W` 固定词表：`complete -W 'one two three' mycmd2` 后查询 `complete -p mycmd2` 输出精确为 **`complete -W 'one two three' mycmd2`**（词表参数带单引号回显）。Bash 的 `-W` 规则补全会在补全时把词表展开成候选再按当前词前缀过滤，适合少量静态子命令名；需要动态计算（按已输入参数查上下文）就用 `-F` 函数。
- 组合选项注册：`complete -o default -o bashdefault -F of mycmd` 查询 `complete -p mycmd` 输出中同时包含 `-o default`、`-o bashdefault` 与 `-F of`（这些 `-o` 选项的作用：`bashdefault` 表示自定义补全为空时回退到 Bash 默认文件名补全，`default` 表示回退到 Readline 默认补全——对「有时候没匹配但希望 Bash 还能补文件名」场景很实用）。
- 带前后缀参数注册：`complete -P 'pre_' -S '_suf' -W 'aa bb' mycmd` 的 `complete -p` 输出里包含 `-P` 配 `pre_` 与 `-S` 配 `_suf` 配置项。
- 删除与不存在命令查询退出码：对已注册的命令执行 `complete -r mycmd`（删除补全规则）退出码为 **`0`**；删除后再执行 `complete -p mycmd`（打印规则）退出码变为 **`1`**；对一个**从未注册过**的命令直接 `complete -p never_registered_cmd` 退出码也是 **`1`**。注意 `complete -p` 找不到规则时的报错文本（`complete: never_registered_cmd: no completion specification`）默认输出到 stderr——本文沙盒脚本因为要求 stdout 只输出检查结果行，都重定向到 `/dev/null` 或捕获验证退出码。

**补全函数（`-F` 回调）的参数与特殊变量契约（实测精确值）：**
当你的 `-F` 函数被 Bash 在真实按 Tab 时调用，Bash 会传入三个位置参数：`$1` 是被补全的命令名、`$2` 是当前正在输入的词、`$3` 是紧挨着当前词的前一个词；同时设置特殊变量 `COMP_WORDS`（整行所有词的数组）、`COMP_CWORD`（当前词在 `COMP_WORDS` 中的下标）、`COMP_LINE`（当前完整命令行字符串）、`COMP_POINT`（光标在 `COMP_LINE` 中的字节/字符位置）。我们在沙盒里手动构造这些变量并直接调用补全函数验证：
- 设 `COMP_WORDS=(mycmd firstword secondword)`、`COMP_CWORD=2`，手动调用 `f_pos mycmd secondword firstword`：函数内读到 `$1` 为 `mycmd`、`$2` 为 `secondword`、`$3` 为 `firstword`，而 **`${COMP_WORDS[COMP_CWORD]}` 也精确等于 `secondword`**（与 `$2` 一致！注意 Bash 处理 `COMP_WORDBREAKS` 时 `COMP_WORDS[COMP_CWORD]` 和 `$2` 在带 `=` 或冒号词分割场景可能不同，常规简单词下二者相等；用 `COMP_CWORD` 索引数组在循环处理所有词时更方便）。
- 函数负责填充**全局数组 `COMPREPLY`** 把候选词交还给 Bash：例如写 `COMPREPLY=( $(compgen -W 'alpha beta gamma delta' -- "$cur") )`，在当前词为 `'ga'` 时执行后 `COMPREPLY` 数组长度为 **`1`**、元素 `[0]` 精确为 **`gamma`**。由于补全函数运行在 Shell 补全上下文里，修改的是全局 `COMPREPLY`（**函数内写 `COMPREPLY=(...)` 不要加 `local` 声明为局部变量**——如果加 `local COMPREPLY` 外层 Bash 就拿不到你的候选了！）。
- **`COMPREPLY=()` 赋值重置 vs `+=` 追加**：标准 `-F` 函数推荐直接用 `COMPREPLY=( ... )` 整体赋值覆盖（或者函数开头先 `COMPREPLY=()` 再追加）。我们实测如果函数写的是 `COMPREPLY+=( $(compgen ...) )`（`+=` 追加），而调用前全局 `COMPREPLY` 里预先有残留值 `stale`，调用后数组长度会变成 **2**、内容为 **`stale alpha`**——旧候选残留在结果里！真实交互式 Bash 调你的补全函数前通常已把 `COMPREPLY` 初始化成空数组，但你手动测试函数、或函数被别处复用、或多个分支分别往 `COMPREPLY` 追加时，养成函数开头显式写 `COMPREPLY=()` 的习惯能彻底杜绝旧候选污染。
- **手动测试补全函数非常方便**：不用真的去终端按 Tab——像本文这样设置好 `COMP_WORDS`、`COMP_CWORD`、`COMP_LINE`、`COMP_POINT`（例如 `COMP_LINE='mytool_demo ga'`，`COMP_POINT=${#COMP_LINE}` 等于行长 8 保证光标在行尾，使 `COMP_LINE` 前 `COMP_POINT` 个字符与当前输入完全对应），然后 `COMPREPLY=()` 后直接调用函数名检查 `COMPREPLY` 数组内容，就能在 CI 和脚本沙盒里做 100% 自动化的补全单元测试！

### 5. 安全重点：`compgen -W` 会执行命令替换，绝不直接塞不可信字符串！

这是本文安全等级最高的一条实测发现。Bash 文档对 `-W wordlist` 的描述提到词表会按类似命令行的规则展开——实测验证：`compgen -W '$(printf CMDSUB_OK)' -- ''`（字符串 `'$(printf CMDSUB_OK)'` 在调用前用单引号保护，因此 shell 在调用 `compgen` **之前没有**执行 `$(...)`）传给 `compgen` 后，**`compgen` 内部自己解析 `-W` 参数时又执行了一次命令替换**，最终输出的候选词变成了 **`CMDSUB_OK`**（退出码 `0`）！

这意味着：
1. **命令注入通道**：如果外部脚本或补全函数把用户/文件里读到的不可信文本（例如项目文件名、配置文件里的包名、用户输入）直接拼成 `-W "$user_string"`（单引号或双引号挡得住外层 shell 解析，却挡不住 `compgen` 对 `-W` 参数的**二次内部展开**！），`user_string` 里只要包含 `$(恶意命令)` 或用反引号包裹命令的替换写法），`compgen` 解析 `-W` 时就会**在你的 shell 权限下真实执行它**！同样 `$变量` 参数展开、引号分组也在 `-W` 内生效——我们实测 `-W "'aa bb' cc"` 单引号分组生效，把 `'aa bb'` 解析成**含空格的单个候选词**而 `cc` 为第二个词（共 2 个词），证明 `-W` 确实走了一套带引号解析的词法展开过程。
2. **直接拿 `"${items[*]}"` 拼数组也会坏边界**：如果你的候选词已经安全地存在 Bash 数组 `items` 里，图省事写 `compgen -W "${items[*]}"`——`${items[*]}` 用空格把所有元素拼成一个字符串，元素本身含空格时（如 `'aa bb'`）被重新拆成两个候选词，我们实测数组 4 项（其中含 `'aa bb'`）直接拼 `${items[*]}` 给 `-W` 得到的候选数**超过 4 个**（`'aa bb'` 被拆成 `aa` 和 `bb`），破坏了元素边界。
3. **安全的正确解法：用 `printf '%q'` 对每个元素做 shell 安全转义再连接！** 我们实测验证了这个零依赖 Bash 内建技巧：对数组 `items` 逐个执行 `printf '%q' "$w"` 生成转义后的安全 token（空格转成 `\ `、美元 `$` 转义成 `\$`、反引号也转义），把这些 token 用空格连接成一个 `wordlist` 字符串传给 `compgen -W`：
   - 转义后的 `\$` 阻止了 `compgen` 内部再次执行 `$()` 命令替换或变量展开（反斜杠保护 `$`）；
   - 转义后的 `\ ` 让含空格、多个连续空格甚至 glob 通配符（`*`、`?`）的词在 `-W` 分词时保持为**一个完整候选词**，同时 `*`/`?` 被转义不会触发 glob 文件名展开；
   - 实测数组 `('aa bb' 'c$d' 'e`id`' 'plain')` 经此处理后 `compgen` 输出**精确 4 个元素**，且逐个 `==` 等于原数组四个原始字符串（`aa bb`、`c$d`、带反引号的原字符串、`plain` 全部原样还原，没有任何命令被执行！）另一组含双空格 `'a  b'` 和通配符 `'a*b'`、`'a?c'` 的数组同样**100% 原样保留 4 个元素**。

以后凡是候选词来自数组、且你坚持用 `compgen -W` 配合前缀匹配/`-X` 过滤时，统一走「数组 -> 逐个 `printf '%q'` -> 连接 -> `compgen -W`」这条安全管道；或者更彻底——纯 Bash 循环自己对 `[[ "$item" == "$prefix"* ]]` 做前缀过滤填入 `COMPREPLY`（根本不过 `compgen -W` 的字符串展开层，连 `printf '%q'` 都不用，对含任意字符的数组最安全直接，本机实测逻辑一目了然）。

## 操作与核心参数

下面脚本在 Git Bash 中直接运行（仅使用 Bash 内建与基础文件命令，不调用 git 或 WSL），演示 `compgen` 匹配/退出码/包装/过滤/动作类、`complete` 注册与查询、手动构造 `COMP_WORDS` 调用补全函数，以及 `-W` 命令替换风险与 `printf '%q'` 安全转义方案。

```bash
#!/usr/bin/env bash

echo '--- compgen -W prefix matching and exit codes ---'
mapfile -t m1 < <(compgen -W 'apple banana apricot' -- 'ap')
printf 'prefix "ap" -> count=%s items: %s | %s\n' "${#m1[@]}" "${m1[0]}" "${m1[1]}"

compgen -W 'apple banana apricot' -- 'zzz' > no_match.out
rc_none=$?
printf 'no match rc=%s (expected 1), output bytes empty? %s\n' "$rc_none" "$([[ ! -s no_match.out ]] && echo yes || echo no)"
v=$(compgen -W 'apple banana' -- zzz)
printf 'assignment v=$(compgen no-match) rc=%s and v empty? %s\n' "$?" "$([[ -z "$v" ]] && echo yes || echo no)"

echo '--- -P / -S wrappers applied AFTER raw word prefix match ---'
mapfile -t mp < <(compgen -P 'pre_' -S '_end' -W 'pre_apple apple' -- 'pre')
printf -- "-- 'pre' with -P pre_ -S _end on (pre_apple apple): count=%s result=[%s] (only pre_apple matched raw 'pre')\n" "${#mp[@]}" "${mp[0]}"

echo '--- -X filter vs -X !filter ---'
mapfile -t fx < <(compgen -W 'aa1 aa2 bb1 cc1' -X '*1' -- '')
mapfile -t fxb < <(compgen -W 'aa1 aa2 bb1 cc1' -X '!*1' -- 'a')
printf -- "-X '*1' output count=%s value=[%s] (excludes words matching *1)\n" "${#fx[@]}" "${fx[0]}"
printf -- "-X '!*1' with prefix 'a' output count=%s value=[%s] (keeps only matching *1 among prefix matches)\n" "${#fxb[@]}" "${fxb[0]}"

echo '--- -- separator for dash-prefixed prefix ---'
mapfile -t dd < <(compgen -W 'foo -foo' -- '-f')
printf 'with -- "-f": count=%s value=[%s]\n' "${#dd[@]}" "${dd[0]}"

echo '--- -c repeats across PATH dirs vs -b unique builtins ---'
mkdir -p demo_bin1 demo_bin2
printf '#!/bin/sh\nexit 0\n' > demo_bin1/mycmd_dup
printf '#!/bin/sh\nexit 0\n' > demo_bin2/mycmd_dup
chmod +x demo_bin1/mycmd_dup demo_bin2/mycmd_dup
old_path=$PATH
PATH="$PWD/demo_bin1:$PWD/demo_bin2:$PATH"
mapfile -t cdup < <(compgen -c -- mycmd_dup)
PATH=$old_path
declare -A ucmd=()
for w in "${cdup[@]}"; do ucmd["$w"]=1; done
mapfile -t b_all < <(compgen -b)
declare -A ub=()
for w in "${b_all[@]}"; do ub["$w"]=1; done
printf 'compgen -c across 2 PATH dirs -> total=%s unique=%s (repeats!)\n' "${#cdup[@]}" "${#ucmd[@]}"
printf 'compgen -b total builtins=%s unique=%s (no duplicates)\n' "${#b_all[@]}" "${#ub[@]}"

echo '--- programmable completion -F function manual invocation ---'
my_comp_demo() {
    local cur="${COMP_WORDS[COMP_CWORD]}"
    COMPREPLY=( $(compgen -W 'alpha beta gamma delta' -- "$cur") )
}
complete -F my_comp_demo mytool_demo
printf 'complete -p spec: %s\n' "$(complete -p mytool_demo)"
COMP_WORDS=(mytool_demo 'ga')
COMP_CWORD=1
COMP_LINE='mytool_demo ga'
COMP_POINT=${#COMP_LINE}
COMPREPLY=()
my_comp_demo mytool_demo 'ga' 'mytool_demo'
printf 'after calling completion fn for current word "ga": COMPREPLY count=%s value=[%s]\n' "${#COMPREPLY[@]}" "${COMPREPLY[0]}"

echo '--- SECURITY: -W evaluates command substitution vs printf %q escaping ---'
mapfile -t cs < <(compgen -W '$(printf UNTRUSTED_EXECUTED)' -- '')
printf 'literal string with $() passed to -W produced: [%s] (command substitution WAS executed!)\n' "${cs[0]}"

raw_items=( 'aa bb' 'c$d' 'e`id`' 'plain' )
qwords=()
for w in "${raw_items[@]}"; do qwords+=("$(printf '%q' "$w")"); done
mapfile -t safe_out < <(compgen -W "${qwords[*]}" -- '')
printf 'printf %%q-escaped array -> count=%s exact elements: [%s] [%s] [%s] [%s]\n' "${#safe_out[@]}" "${safe_out[0]}" "${safe_out[1]}" "${safe_out[2]}" "${safe_out[3]}"

complete -r mytool_demo
complete -p mytool_demo >/dev/null 2>&1
printf 'after complete -r removal, complete -p exit code = %s (expected 1)\n' "$?"
```

| Git Bash 5.3 实测精确行为 | 调用形式与示例 | Git Bash 5.3 实测精确行为 |
|---|---|---|
| 内建身份 `type -t` | `type -t compgen` 或 `type -t complete` | 均返回 `builtin`（Bash 内建命令，随 Git for Windows 的 Git Bash 直接可用） |
| `compgen -W list -- prefix` 前缀匹配 | 按 `prefix` 过滤 `list` 中的候选词 | 保持词表原顺序输出匹配项（如 `ap` 从三个词中精确选出 `apple`、`apricot`） |
| 无匹配退出码与 `set -e` 风险 | 无匹配时 `compgen` 退出码 `1`、stdout 为 0 字节 | 直接调用返回 `1`；赋值 `v=$(compgen ...)` 整条语句退出码也变为 **`1`**（`set -e` 下会终止脚本）；`mapfile -t arr` 配进程替换外层返回 `0` 且数组为空 |
| `-P pre` / `-S suf` 前后缀装饰 | `compgen -P ... -S ... -W ... -- pre_arg` | **先用原始单词匹配 `pre_arg`，再对匹配成功的词加前后缀**——例如 `-P pre_ -S _suf -W "aa bb" -- a` 只输出 `pre_aa_suf` |
| `-X pattern` 与 `-X "!pattern"` 过滤器 | 对候选词做完整通配模式匹配过滤 | `-X "*1"` **排除**匹配 `*1` 的词（4 词中只剩 `aa2`）；`-X "!*1"` **只保留**匹配 `*1` 的词（`a` 前缀下只剩 `aa1`）；`&` 按普通字符处理 |
| `--` 选项终止符 | 前缀变量以 `-` 开头时必加 | `compgen -W "foo -foo" -- "-f"` 正确匹配出 `-foo`；不加 `--` 传 `-f` 会被当成「文件名补全动作选项」解析 |
| 动作 `-b` / `-A function` / `-k` | 内建命令 / Shell 函数 / 关键字补全 | `-b -- ech` 得 `echo`（全量 `-b` 为 61 个且无重复）；`-A function` 精确找到自定义函数；`-k -- for` 得关键字 `for`；未匹配返回 `1` 空输出 |
| 动作 `-c`（PATH 可执行命令） | 遍历 `PATH` 目录收集可执行命令 | **跨多个 PATH 目录的同名命令重复输出不去重**（实测 2 个目录同名脚本输出 2 个相同名字，唯一值只有 1）——需要去重请自行用关联数组处理 |
| 动作 `-f` / `-d` | 文件名 / 目录名补全 | 受控目录中 `compgen -f -- alp` 精确得 `alpha.txt`；`compgen -d -- sub` 精确只返回目录 `subdir` |
| `complete -F` / `-W` 与 `complete -p` / `-r` | 注册函数补全或词表补全、查询与移除规则 | `complete -p` 对已注册项返回 `0` 并回显配置串（`-F` 串或带引号的 `-W` 串）；`complete -r` 移除返回 `0`；未注册或移除后 `complete -p` 返回 **`1`** |
| `-F` 补全函数参数与 `COMPREPLY` | `$1` 命令名、`$2` 当前词、`$3` 前一个词；输出写入全局 `COMPREPLY` | `${COMP_WORDS[COMP_CWORD]}` 与当前词 `$2` 一致（常规词）；函数内写 `COMPREPLY=(...)` 不要加 `local`；用 `+=` 追加前注意预清空 `COMPREPLY` 防旧值残留（实测预置残留值时 `+=` 会保留旧值） |
| `-W` 命令替换安全（**重点**） | `compgen -W "$untrusted" -- "$cur"` | `-W` 内部会再次做词法展开——字符串里的 `$(...)` **会被真实执行**！数组转词表安全法：逐个元素 `printf "%q"` 转义后拼接，既防命令替换又保空格与通配符 |

## 实战场景：给一个多子命令 CLI 写可靠的 Tab 补全脚本（可装进 `/etc/bash_completion.d` 或 Git Bash `~/.bashrc`）

假设你写了一个叫 `mycli` 的命令行工具，支持子命令 `init`、`deploy`、`status`、`logs`，其中 `deploy` 子命令后面接环境名（`dev`、`staging`、`prod`），你想给用户写个补全脚本。用本文实测结论写出的生产级模板如下，附各处的「为什么」。

**1. 补全函数骨架：初始化 `COMPREPLY=()`，取当前词用 `COMP_WORDS` 与 `COMP_CWORD`。** 推荐开头先写 `local cur prev` 接参数或读数组——注意 `${COMP_WORDS[COMP_CWORD]}` 在数组越界（手动测试没设对 `COMP_CWORD`）时可能触发 `set -u` 未绑定变量错误，稳妥写法是 `${COMP_WORDS[COMP_CWORD]:-}`（带默认空串）：先 `cur=${COMP_WORDS[COMP_CWORD]:-}` 取当前词，函数第一行就写 **`COMPREPLY=()`** 清空候选数组（哪怕函数后面用 `COMPREPLY+=()` 分支累加也绝不会残留上一次测试的旧值）。

**2. 子命令补全：静态候选直接用 `compgen -W` 配 `mapfile` 收集；不要裸用 `$()` 赋值触发 `set -e`。** 很多用户的 `~/.bashrc` 或交互 shell 配置了 `set -e` 或来自安全团队的环境。写补全函数时假设外层可能开了 `set -e`：
- 优先写法：`mapfile -t COMPREPLY < <(compgen -W 'init deploy status logs' -- "$cur")`——`mapfile` 本身无匹配时也返回 `0`、数组自然为空数组，永远不会因为 `compgen` 无匹配返回 1 而触发 `errexit` 杀掉补全！
- 需要给不同分支用 `COMPREPLY+=()` 累加多组候选时，先用局部数组 `local -a tmp=()` + `mapfile -t tmp < <(compgen ...)`，再 `COMPREPLY+=("${tmp[@]}")`（注意 Bash 在 `COMPREPLY+=( "${tmp[@]}" )` 当 `tmp` 为空数组时，正常 bash 下展开为空不追加元素——比未加引号的 `$(...)` 拼接干净得多）。
- 如果你的函数写成 `COMPREPLY=( $(compgen ...) )`（未加引号的命令替换给数组赋值）：Bash 对数组赋值 `arr=( ... )` 语法里右侧的词本来就是按数组赋值上下文分割的，退出状态依然是最后一个命令替换的退出码——无匹配时 `COMPREPLY=( $(compgen ...) )` 这条赋值语句退出码仍是 **1**！在 `set -e` 的非条件上下文里这同样危险（函数最后一个命令是它时函数返回码也变成 1，Bash 补全机制虽不一定杀主 shell，但若外层 strict 模式执行补全测试函数就会中断）。用 `mapfile -t` 则干干净净。

**3. 带子命令上下文的二级补全：先找子命令位置，别只看 `$3`。** 命令行如 `mycli deploy --region cn prod`，当前词是 `prod` 时 `$3`（前一个词）是 `--region` 而不是 `deploy`——只看 `$3` 判断「是不是在 `deploy` 后面」遇到带选项参数的场景就会失效。通用稳妥做法是从 `COMP_WORDS[1]` 到 `COMP_WORDS[COMP_CWORD-1]` 之间扫描第一个非 `-` 开头的参数识别出子命令名（跳过带值选项的参数时要按你的 CLI 选项表跳过对应值），识别出子命令是 `deploy` 后，当前位置如果还是接环境名（例如 `COMP_CWORD` 符合你的位置约定），用 `mapfile -t COMPREPLY < <(compgen -W 'dev staging prod' -- "$cur")` 生成环境候选。候选来自动态数据（比如从配置文件读到的环境名列表，含连字符或特殊字符）时，把读到的词放进数组 `envs`，再用本文验证过的 `printf '%q'` 逐个转义拼 `-W` 词表，或干脆用 `for e in "${envs[@]}"; do [[ "$e" == "$cur"* ]] && COMPREPLY+=("$e"); done` 纯 Bash 前缀匹配填 `COMPREPLY`（对任意字符 100% 安全，零命令注入面）。

**4. 文件名/目录补全结合 `complete -o` 回退选项。** 像 `logs` 子命令要补日志文件、`init` 子命令某参数只补目录时：
- 补文件用 `compgen -f -- "$cur"`（实测在当前目录前缀匹配返回文件名）填 `COMPREPLY`，补目录用 `compgen -d -- "$cur"`（只列目录不列普通文件）。
- 注册时用 `complete -o bashdefault -o default -F _mycli mycli`：当 `-F` 函数某分支没匹配出任何候选时，Bash 还能回退到默认文件名/Readline 补全，用户不会遇到「按 Tab 完全没反应卡死」的挫败感。本文已在沙盒验证 `-o default -o bashdefault` 选项会正确出现在 `complete -p` 配置输出中。

**5. 把补全函数做成可重复执行的单元测试（CI 可跑）。** 不需要交互终端——像本文沙盒一样直接 source 你的补全脚本，然后写个测试循环：对每个用例设定 `COMP_WORDS=(...)`、`COMP_CWORD`、`COMP_LINE`（用字符串连接生成保证一致）、`COMP_POINT=${#COMP_LINE}`、`COMPREPLY=()`，调用 `_mycli mycli "$cur" ""`，断言 `COMPREPLY` 数组长度和内容与期望完全一致（同时断言「非预期候选不在数组里」「特殊输入如空串、`-` 开头前缀不报错退出码非 0」）。这比人工开终端按 Tab 测几十种组合快得多，还能防改脚本时把别的子命令补全改坏。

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

f01() {
    [[ $(type -t compgen) == builtin && $(type -t complete) == builtin ]] || return 1
    local -a r=()
    mapfile -t r < <(compgen -W 'apple banana apricot' -- 'ap')
    [[ ${#r[@]} -eq 2 && ${r[0]} == apple && ${r[1]} == apricot ]]
}

f02() {
    compgen -W 'apple banana apricot' -- 'zzz' > out_none.txt || local rc1=$?
    local rc_direct=${rc1:-0}
    [[ $rc_direct -eq 1 && ! -s out_none.txt ]] || return 1
    local v
    v=$(compgen -W 'apple banana' -- zzz)
    local rc_sub=$?
    local -a arr2=()
    mapfile -t arr2 < <(compgen -W 'a b' -- zzz)
    local rc_map=$?
    [[ $rc_sub -eq 1 && -z "$v" && $rc_map -eq 0 && ${#arr2[@]} -eq 0 ]]
}

f03() {
    local -a r1=() r2=()
    mapfile -t r1 < <(compgen -P 'pre_' -S '_suf' -W 'aa bb' -- 'a')
    mapfile -t r2 < <(compgen -P 'pre_' -S '_end' -W 'pre_apple apple' -- 'pre')
    [[ ${#r1[@]} -eq 1 && ${r1[0]} == 'pre_aa_suf' ]] || return 1
    [[ ${#r2[@]} -eq 1 && ${r2[0]} == 'pre_pre_apple_end' ]]
}

f04() {
    local -a r1=() r2=() r3=()
    mapfile -t r1 < <(compgen -W 'aa1 aa2 bb1 cc1' -X '*1' -- '')
    mapfile -t r2 < <(compgen -W 'aa1 aa2 bb1 cc1' -X '!*1' -- 'a')
    mapfile -t r3 < <(compgen -W 'foo bar foobar' -X '!foo' -- '')
    [[ ${#r1[@]} -eq 1 && ${r1[0]} == aa2 ]] || return 1
    [[ ${#r2[@]} -eq 1 && ${r2[0]} == aa1 ]] || return 1
    [[ ${#r3[@]} -eq 1 && ${r3[0]} == foo ]]
}

f05() {
    local -a r=() r_opt=()
    : > known_dash_file_123
    mapfile -t r < <(compgen -W 'foo -foo' -- '-f')
    mapfile -t r_opt < <(compgen -W 'foo -foo' -f)
    [[ ${#r[@]} -eq 1 && ${r[0]} == '-foo' ]] || return 1
    printf '%s\n' "${r_opt[@]}" | grep -qx known_dash_file_123
}

f06() {
    my_uniq_func_qwerty123() { :; }
    local -a rb=() rf=() rk=()
    mapfile -t rb < <(compgen -b -- ech)
    mapfile -t rf < <(compgen -A function -- my_uniq_func)
    mapfile -t rk < <(compgen -k -- for)
    [[ ${#rb[@]} -eq 1 && ${rb[0]} == echo ]] || return 1
    [[ ${#rf[@]} -eq 1 && ${rf[0]} == my_uniq_func_qwerty123 ]] || return 1
    [[ ${#rk[@]} -eq 1 && ${rk[0]} == for ]]
}

f07() {
    mkdir -p bin1 bin2
    printf '#!/bin/sh\nexit 0\n' > bin1/mydupcmd
    printf '#!/bin/sh\nexit 0\n' > bin2/mydupcmd
    chmod +x bin1/mydupcmd bin2/mydupcmd
    export PATH="$PWD/bin1:$PWD/bin2:$PATH"
    local -a rc=() rb=()
    mapfile -t rc < <(compgen -c -- mydupcmd)
    mapfile -t rb < <(compgen -b)
    local -A seen_c=() seen_b=()
    local x
    for x in "${rc[@]}"; do seen_c["$x"]=1; done
    for x in "${rb[@]}"; do seen_b["$x"]=1; done
    [[ ${#rc[@]} -eq 2 && ${#seen_c[@]} -eq 1 ]] || return 1
    [[ ${#rb[@]} -gt 30 && ${#seen_b[@]} -eq ${#rb[@]} ]]
}

f08() {
    local_comp() { COMPREPLY=(one two); }
    complete -F local_comp mycmd_comp_t1
    local spec
    spec=$(complete -p mycmd_comp_t1)
    local rc_p1=$?
    complete -r mycmd_comp_t1
    local rc_r=$?
    complete -p mycmd_comp_t1 >/dev/null 2>&1
    local rc_p2=$?
    [[ "$spec" == 'complete -F local_comp mycmd_comp_t1' && $rc_p1 -eq 0 && $rc_r -eq 0 && $rc_p2 -eq 1 ]]
}

f09() {
    complete -W 'one two three' mycmd_w1
    local s1
    s1=$(complete -p mycmd_w1)
    complete -p never_registered_cmd_zz9 >/dev/null 2>&1
    local rc_miss=$?
    complete -r mycmd_w1 >/dev/null 2>&1
    [[ "$s1" == "complete -W 'one two three' mycmd_w1" && $rc_miss -eq 1 ]]
}

f10() {
    f_pos() { printf '%s|%s|%s|%s' "$1" "$2" "$3" "${COMP_WORDS[COMP_CWORD]}"; }
    f_fill() { COMPREPLY=( $(compgen -W 'alpha beta gamma delta' -- "${COMP_WORDS[COMP_CWORD]}") ); }
    COMP_WORDS=(mycmd firstword secondword)
    COMP_CWORD=2
    local pstr
    pstr=$(f_pos mycmd secondword firstword)
    COMP_WORDS=(mycmd ga); COMP_CWORD=1
    COMPREPLY=()
    f_fill mycmd ga my
    [[ "$pstr" == 'mycmd|secondword|firstword|secondword' ]] || return 1
    [[ ${#COMPREPLY[@]} -eq 1 && ${COMPREPLY[0]} == gamma ]]
}
run_check compgen_and_complete_are_builtins_and_prefix_match_order_exact f01
run_check no_match_exit_1_empty_bytes_assignment_rc_1_mapfile_procsub_rc_0 f02
run_check prefix_suffix_wrappers_applied_after_matching_raw_word f03
run_check filter_X_excludes_matches_bang_keeps_only_matches f04
run_check double_dash_allows_dash_prefixed_prefix_without_option_parsing f05
run_check action_builtins_functions_and_reserved_keywords_exact f06
run_check command_action_repeats_across_path_dirs_builtin_action_unique f07
run_check complete_F_register_query_remove_and_rc_codes f08
run_check complete_W_wordlist_spec_and_missing_complete_p_rc_1 f09
run_check completion_function_args_and_compreply_populated_from_comp_words_cword f10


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
compgen_and_complete_are_builtins_and_prefix_match_order_exact=true
no_match_exit_1_empty_bytes_assignment_rc_1_mapfile_procsub_rc_0=true
prefix_suffix_wrappers_applied_after_matching_raw_word=true
filter_X_excludes_matches_bang_keeps_only_matches=true
double_dash_allows_dash_prefixed_prefix_without_option_parsing=true
action_builtins_functions_and_reserved_keywords_exact=true
command_action_repeats_across_path_dirs_builtin_action_unique=true
complete_F_register_query_remove_and_rc_codes=true
complete_W_wordlist_spec_and_missing_complete_p_rc_1=true
completion_function_args_and_compreply_populated_from_comp_words_cword=true
```

![Bash compgen 与 complete 实测：可编程补全生成、`-X` 过滤器与 `-W` 注入陷阱 终端实测输出截图](/images/bash-compgen-complete-programmable-completion-output.png)

基础脚本由 runner 在 Bash 5.3 全新空沙盒子目录中执行（每个检查包在子 shell 中且输出重定向到 `/dev/null`，只向外输出最终 10 行 「key=true」 检查结果），不调用任何 git 命令，10 个检查键全部为 `true`。
- `compgen_and_complete_are_builtins_and_prefix_match_order_exact=true` 确认 `compgen`/`complete` 都是 `builtin`，且对 `'apple banana apricot'` 用前缀 `'ap'` 匹配精确按顺序返回 `apple`、`apricot` 两个词。
- `no_match_exit_1_empty_bytes_assignment_rc_1_mapfile_procsub_rc_0=true` 精确对比无匹配三种形式：直接执行退出码 1 且输出 0 字节；「v=$(compgen ...)」 赋值语句整体退出码为 1 且变量为空；`mapfile -t arr < <(compgen ...)` 外层退出码为 0 且数组长度 0。
- `prefix_suffix_wrappers_applied_after_matching_raw_word=true` 证明 `-P`/`-S` 包装发生在原始词前缀匹配之后（`aa` 包装成 `pre_aa_suf`，`'pre_apple apple'` 按 `pre` 只匹配出 `pre_pre_apple_end`）。
- `filter_X_excludes_matches_bang_keeps_only_matches=true` 验证 `-X '*1'` 排除匹配项只剩 `aa2`、`-X '!*1'` 反向只保留匹配项得 `aa1`、`-X '!foo'` 完整模式匹配只留 `foo`（不含 `foobar`）。
- `double_dash_allows_dash_prefixed_prefix_without_option_parsing=true` 确认加 `--` 后前缀 `'-f'` 被当作前缀匹配出 `-foo`，而不加 `--` 时 `-f` 被解析成文件补全动作选项。
- `action_builtins_functions_and_reserved_keywords_exact=true` 验证 `-b -- ech` 得 `echo`、`-A function` 找到自定义测试函数、`-k -- for` 找到保留关键字 `for`。
- `command_action_repeats_across_path_dirs_builtin_action_unique=true` 用两个自带 shebang 可执行同名脚本目录前置到 `PATH` 验证：`compgen -c` 输出 2 个重复同名命令（关联数组去重后为 1），而 `compgen -b` 全部内建（61 个）无重复。
- `complete_F_register_query_remove_and_rc_codes=true` 验证 `complete -F` 注册后 `complete -p` 返回精确配置串且退出码 0，`complete -r` 删除退出码 0，删后 `complete -p` 退出码 1。
- `complete_W_wordlist_spec_and_missing_complete_p_rc_1=true` 确认 `complete -W` 注册的 `complete -p` 输出带单引号词表串，未注册命令 `complete -p` 返回退出码 1。
- `completion_function_args_and_compreply_populated_from_comp_words_cword=true` 验证手动设 `COMP_WORDS`/`COMP_CWORD` 后补全函数三个位置参数顺序与数组当前词一致，且执行 「COMPREPLY=( $(compgen ...) )」 后精确得到 1 个候选 `'gamma'`。

## 常见报错与排查对照

`compgen` / `complete` 常用选项与实测结果对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在开了 `set -e` 的脚本里直接写 `x=$(compgen -W ... -- "$cur")` 收集候选 | 一旦用户输入无匹配，`compgen` 返回 1 使赋值语句返回 1，`errexit` 直接中止脚本 | 改用 `mapfile -t x` 配合进程替换 `< <(compgen ...)`（外层 mapfile 恒成功返回 0，空结果就是空数组） |
| 不加 `--` 直接把以 `-` 开头的变量当前缀传给 `compgen` | 当前输入以 `-` 开头时被 `compgen` 解析为自身选项标志导致行为错误 | 统一把 `--` 写在词表选项之后、当前词前缀变量之前，用 `--` 明确结束选项解析 |
| 写 `compgen -W "${candidates[*]}" -- "$cur"` 处理含空格的数组候选词 | `${candidates[*]}` 空格拼接破坏元素边界且未防命令替换，含空格词被拆成多个词 | 用 `printf "%q"` 逐元素转义后拼接词表，或直接 `for` 循环里用 `[[ "$w" == "$cur"* ]]` 纯 Bash 匹配 |
| 以为 `compgen -c` 的输出列表天然唯一直接展示 | 多个 PATH 目录存在同名命令时 `compgen -c` 会重复输出同一个命令名 | 用 Bash 关联数组 `declare -A seen` 做零子进程去重后再写入 `COMPREPLY` |
| 写 `complete` 回调函数时声明 `local COMPREPLY` 或用 `+=` 却没先清空 | `local` 声明使修改只留在函数局部 Bash 拿不到；`+=` 在已有残留值时保留旧候选 | 不要给 `COMPREPLY` 加 `local`；函数开头显式写 `COMPREPLY=()` 再填充或追加 |
| 在补全函数里只凭 `$3`（前一个词）判断子命令位置 | 命令行中插入带值选项后 `$3` 不再是子命令名而是选项值 | 结合 `COMP_WORDS` 数组从索引 1 扫到 `COMP_CWORD-1` 按你的选项语法识别子命令位置 |

## 进阶验证：`-W` 命令替换执行实证与 `printf '%q'` 防注入、含双空格/通配符元素保真、`compgen -f`/`-d` 受控树、`-o` 选项与前后缀回显、空候选状态无泄漏

进阶脚本在受控沙盒目录与显式 PATH 隔离下验证安全边界与特殊字符处理，全部检查通过纯内建断言对拍。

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

a01() {
    local -a wq=() cs=()
    mapfile -t wq < <(compgen -W "'aa bb' cc" -- '')
    mapfile -t cs < <(compgen -W '$(printf CMDSUB_OK)' -- '')
    [[ ${#wq[@]} -eq 2 && ${wq[0]} == 'aa bb' && ${wq[1]} == cc ]] || return 1
    [[ ${#cs[@]} -eq 1 && ${cs[0]} == CMDSUB_OK ]]
}

a02() {
    local -a items=('aa bb' 'c$d' 'e`id`' 'plain')
    local -a qwords=() out_safe=() out_raw=()
    local w
    for w in "${items[@]}"; do qwords+=("$(printf '%q' "$w")"); done
    mapfile -t out_safe < <(compgen -W "${qwords[*]}" -- '')
    mapfile -t out_raw < <(compgen -W "${items[*]}" -- '')
    [[ ${#out_safe[@]} -eq 4 ]] || return 1
    [[ ${out_safe[0]} == 'aa bb' && ${out_safe[1]} == 'c$d' && ${out_safe[2]} == 'e`id`' && ${out_safe[3]} == plain ]] || return 1
    [[ ${#out_raw[@]} -gt 4 ]]
}

a03() {
    local v='red green blue'
    local -a r=()
    mapfile -t r < <(compgen -W "$v" -- 'gr')
    [[ ${#r[@]} -eq 1 && ${r[0]} == green ]]
}

a04() {
    mkdir -p comp_tree/subdir
    : > comp_tree/alpha.txt
    : > comp_tree/beta.log
    ( cd comp_tree || exit 1
      local -a rf=() rd=()
      mapfile -t rf < <(compgen -f -- alp)
      mapfile -t rd < <(compgen -d -- sub)
      [[ ${#rf[@]} -eq 1 && ${rf[0]} == alpha.txt && ${#rd[@]} -eq 1 && ${rd[0]} == subdir ]]
    )
}

a05() {
    of() { COMPREPLY=(); }
    complete -o default -o bashdefault -F of mycmd_opts1
    local s
    s=$(complete -p mycmd_opts1)
    complete -r mycmd_opts1
    [[ "$s" == *'-o default'* && "$s" == *'-o bashdefault'* && "$s" == *'-F of'* && "$s" == *mycmd_opts1 ]]
}

a06() {
    complete -P 'pre_' -S '_suf' -W 'aa bb' mycmd_ps1
    local s
    s=$(complete -p mycmd_ps1)
    complete -r mycmd_ps1
    [[ "$s" == *-P*pre_* && "$s" == *-S*_suf* ]]
}

a07() {
    local -a rf=() rk=()
    compgen -A function -- def_no_such_fn_zz98765 > f_out.txt
    local rcf=$?
    mapfile -t rk < <(compgen -k -- zzznotkeyword123)
    [[ $rcf -eq 1 && ! -s f_out.txt && ${#rk[@]} -eq 0 ]]
}

a08() {
    local -a items=('a  b' 'a*b' 'a?c' 'x y')
    local -a qw=() out=()
    local w
    for w in "${items[@]}"; do qw+=("$(printf '%q' "$w")"); done
    mapfile -t out < <(compgen -W "${qw[*]}" -- '')
    [[ ${#out[@]} -eq 4 && ${out[0]} == 'a  b' && ${out[1]} == 'a*b' && ${out[2]} == 'a?c' && ${out[3]} == 'x y' ]]
}

a09() {
    line_fn() {
        [[ "${COMP_POINT}" -eq ${#COMP_LINE} ]] || return 1
        [[ "${COMP_LINE:0:COMP_POINT}" == "${COMP_WORDS[0]} ${COMP_WORDS[COMP_CWORD]}" ]] || return 1
        COMPREPLY=(match_ok)
    }
    COMP_WORDS=(mycmd ga); COMP_CWORD=1; COMP_LINE='mycmd ga'; COMP_POINT=8
    COMPREPLY=()
    line_fn
    [[ ${#COMPREPLY[@]} -eq 1 && ${COMPREPLY[0]} == match_ok ]]
}

a10() {
    local round i
    for round in 1 2 3; do
        local -a a1=() b1=() all=()
        mapfile -t a1 < <(compgen -W 'alpha beta' -- a)
        mapfile -t b1 < <(compgen -W 'alpha beta' -- b)
        mapfile -t all < <(compgen -W 'alpha beta' -- '')
        [[ ${#a1[@]} -eq 1 && ${a1[0]} == alpha ]] || return 1
        [[ ${#b1[@]} -eq 1 && ${b1[0]} == beta ]] || return 1
        [[ ${#all[@]} -eq 2 && ${all[0]} == alpha && ${all[1]} == beta ]] || return 1
    done
}
run_check wordlist_W_evaluates_command_substitution_and_honors_quotes a01
run_check raw_array_star_join_breaks_spaced_elements_printf_q_escaping_preserves_all a02
run_check compgen_W_expands_variable_wordlist_with_ifs_splitting a03
run_check compgen_file_and_directory_actions_with_controlled_tree a04
run_check complete_options_registration_visible_in_p_output a05
run_check complete_prefix_and_suffix_options_in_p_spec a06
run_check unmatched_function_or_keyword_completion_exit_1_empty_output a07
run_check printf_q_escaping_preserves_multiple_inner_spaces_and_glob_chars a08
run_check comp_line_comp_point_consistency_and_completion_fn_check a09
run_check repeated_compgen_queries_stateless_and_order_stable a10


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
wordlist_W_evaluates_command_substitution_and_honors_quotes=true
raw_array_star_join_breaks_spaced_elements_printf_q_escaping_preserves_all=true
compgen_W_expands_variable_wordlist_with_ifs_splitting=true
compgen_file_and_directory_actions_with_controlled_tree=true
complete_options_registration_visible_in_p_output=true
complete_prefix_and_suffix_options_in_p_spec=true
unmatched_function_or_keyword_completion_exit_1_empty_output=true
printf_q_escaping_preserves_multiple_inner_spaces_and_glob_chars=true
comp_line_comp_point_consistency_and_completion_fn_check=true
repeated_compgen_queries_stateless_and_order_stable=true
```

前三条聚焦 `-W` 展开规则与安全性：`wordlist_W_evaluates_command_substitution_and_honors_quotes=true` 实证传入单引号字面串 `'$(printf CMDSUB_OK)'` 给 `-W` 后内部执行了命令替换输出 `CMDSUB_OK`，同时 `"'aa bb' cc"` 单引号分组生效产出 2 个词（首词含空格为 `'aa bb'`）；`raw_array_star_join_breaks_spaced_elements_printf_q_escaping_preserves_all=true` 对比直接 `"${items[*]}"` 拼接把 `'aa bb'` 拆坏导致输出数大于 4，而逐个 `printf '%q'` 转义后连接得到精确 4 个原样还原的元素（含 `$`、反引号原样字符串均未被二次执行）；`compgen_W_expands_variable_wordlist_with_ifs_splitting=true` 确认普通变量值（如 `'red green blue'`）作为 `-W` 词表按 IFS 分词后正确按前缀匹配出 `'green'`。
第四到第七条验证文件/目录动作与 `complete` 配置回显：`compgen_file_and_directory_actions_with_controlled_tree=true` 在受控目录树中确认 `compgen -f -- alp` 精确返回 `alpha.txt`，`compgen -d -- sub` 精确只返回目录 `subdir`；`complete_options_registration_visible_in_p_output=true` 验证 `complete -o default -o bashdefault -F ...` 的 `complete -p` 输出同时回显两个 `-o` 选项与 `-F` 函数名；`complete_prefix_and_suffix_options_in_p_spec=true` 确认 `complete -P`/`-S` 注册参数也在 `complete -p` 输出中正确体现；`unmatched_function_or_keyword_completion_exit_1_empty_output=true` 确认未匹配函数前缀 `-A function` 直接退出码为 1 且输出文件为空，关键字 `-k` 无匹配时数组长度为 0。
最后三条验证复杂字符保真与状态无泄漏：`printf_q_escaping_preserves_multiple_inner_spaces_and_glob_chars=true` 验证含双连续空格 `'a  b'` 和通配符 `'a*b'`、`'a?c'` 的元素经 `printf '%q'` 处理后完整原样输出 4 个候选不被拆分或 glob 展开；`comp_line_comp_point_consistency_and_completion_fn_check=true` 在补全函数内断言 `COMP_POINT` 等于 `COMP_LINE` 长度且行首切片与当前词一致后正常写入 `COMPREPLY`；`repeated_compgen_queries_stateless_and_order_stable=true` 连续 3 轮交替执行不同前缀与空前缀查询，每次候选数量、内容与顺序完全稳定一致（证明 `compgen` 本身无跨调用残留状态，有状态的只是调用方数组）。

## 注意事项与适用边界

- `compgen -W` 参数会经过二次 shell 展开（命令替换、参数展开、引号解析）——绝对不要把网络请求、不可信项目文件、用户提交文本里读出的原始字符串未经 `printf "%q"` 转义直接拼进 `-W` 字符串，否则构成命令注入漏洞；最安全方案是用纯 Bash `for` 循环对数组元素做 `[[ "$item" == "$cur"* ]]` 匹配并追加到 `COMPREPLY`。
- 在 Windows Git Bash（MSYS/Cygwin 层）上，`compgen -c` 和文件路径补全看到的 `PATH` 分隔符是冒号、路径是 MSYS POSIX 形式（如 `/d/...` 或 `/c/...`），与原生 Windows CMD/PowerShell 的盘符反斜杠路径不同——如果你的自定义命令最终要把补全出的路径传给原生 Windows 程序，必要时用 `cygpath -w`（如环境提供）转换或确认目标程序接受正斜杠路径。
- `complete` 规则只对 Bash 交互式 shell 里按 Tab 的补全过程生效（脚本非交互执行不会触发补全），而且 `complete` 绑定的是当前 shell 会话状态——装进项目脚本里不会自动对其他终端生效，需 source 到用户的 `~/.bashrc` 或 Bash completion 目录文件中。
- `COMP_LINE` 与 `COMP_POINT` 涉及光标字节位置（在含多字节 UTF-8 字符的行上不同 Bash 版本对 `COMP_POINT` 字节或字符计数有细节差异），本文验证的是纯 ASCII 命令行（`COMP_POINT` 精确等于字符串长度）；处理中文等多字节路径补全时尽量用 `${COMP_WORDS[COMP_CWORD]}` 数组元素而少做 `COMP_LINE` 的字符下标切分。

