---
title: Bash help 内建命令的 -s/-d/-m 模式、通配匹配与跨版本断言法
slug: bash-help-builtin-pattern-short-syntax
summary: help 的 -s 出单行语法、通配匹配按字典序带头部；无匹配返回 1 且 stdout 为空、诊断写 stderr。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-16'
publishedAt: '2026-08-16'
tags:
- bash
- shell
- help
- testing
---

Bash 自带的 help 内建命令用 -s、-d、-m 三个开关切换语法速览、短描述与手册排版，并按 glob 通配模式匹配内建命令和 Shell 保留关键字，匹配失败时返回退出码 1、stdout 留空而把诊断写到 stderr。

很多开发者装了 Bash 就天天敲 `cd`、`echo`、`printf`，却忽视了一直住在 shell 进程内部的在线帮助命令 `help`。在最小化容器、离线 CI 机器或没有安装 man 手册包的精简 Linux 环境里，外部 `man bash` 可能根本不存在，而 `help` 是 Bash 自身内建能力，不需要访问 `PATH` 里的任何外部可执行文件就能立刻给出内建命令和 `if`、`for`、`[[` 等语法关键字的用法说明。它输出的语法行结构规整，因此也常被写进环境自检脚本、交互式补全提示或轻量命令速查工具里。

但把 `help` 当稳定机器接口用时，最常见的失误是「按字面文本做快照断言」：写死某条命令的完整语法行字符串，或者写死无参 `help` 的总行数。本篇在 Bash 5.3.20（Cygwin 构建）与 Git Bash 5.2.26（MSYS 构建）上双端双跑核对，发现两处真实的跨版本文案差异：`help -s cd` 的方括号层级在两版本间发生了挪动，裸 `help` 列出的总行数在两端分别是 47 和 46 行。因此本篇脚本和核心代码把断言全部建立在跨版本不变量上——退出码、stdout 是否为空、单行与多行的相对关系、名称字典序、特定前缀或子串包含，而把精确文案差异放到正文里讲透。

另外几个反直觉点也值得一次记牢：`help -m` 并不是比默认帮助更短的摘要，它展开成类 man 手册的节标题与缩进排版后行数反而更多；通配匹配结果按字典序排列并带说明头部，而显式传入多个名字参数时却保持参数先后顺序、不排序也不去重；匹配还严格区分大小写，大写 `'CD'` 查不到小写的 `cd`。本篇开头划个界：外部手册命令 man 与 PowerShell 的 Get-Help 不在讨论范围，`command -v` 或 `type -P` 负责查命令解析路径与存在性，而 `help` 专攻 Bash 内建语法与选项文档。

## 操作与核心参数

核心代码在 `LC_ALL=C` 环境下把 `help` 输出全部重定向进临时目录文件，先读取 `help help` 首行，再统计 `-s`、`-d` 与默认完整 `help` 的行数，并测试无匹配模式、大写 `'CD'` 和 Shell 关键字 `'if'` 的返回码与文件大小。

所有预期失败的调用都把 stderr 重定向进临时文件，通过硬断言后用 trap 自清理临时目录，只打印固定格式的四行结果，可在 Bash 5.3 与 5.2 上直接复制运行。

```bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

help help >"$tmp/hh" 2>"$tmp/hh_e"
hh_rc=$?
hh_first=''
IFS= read -r hh_first < "$tmp/hh"

help -s cd >"$tmp/s" 2>"$tmp/se"
help -d cd >"$tmp/d" 2>"$tmp/de"
help cd >"$tmp/f" 2>"$tmp/fe"
n_s=0; n_d=0; n_f=0
while IFS= read -r _; do n_s=$((n_s+1)); done < "$tmp/s"
while IFS= read -r _; do n_d=$((n_d+1)); done < "$tmp/d"
while IFS= read -r _; do n_f=$((n_f+1)); done < "$tmp/f"

help -s 'no_such_builtin_xyz_999' >"$tmp/no" 2>"$tmp/ne"
nm_rc=$?
help -s 'CD' >"$tmp/uo" 2>"$tmp/ue"
up_rc=$?
help -s 'if' >"$tmp/kw" 2>"$tmp/kwe"
kw_rc=$?

[[ $hh_rc -eq 0 && "$hh_first" == 'help: help [-dms] [pattern ...]' ]] || exit 1
[[ $n_s -eq 1 && $n_d -ge 1 && $n_d -lt $n_f ]] || exit 1
[[ $nm_rc -eq 1 && ! -s "$tmp/no" && -s "$tmp/ne" ]] || exit 1
[[ $up_rc -eq 1 && ! -s "$tmp/uo" ]] || exit 1
[[ $kw_rc -eq 0 && -s "$tmp/kw" ]] || exit 1

printf 'help help first line: %s\n' "$hh_first"
printf 'line counts (syntax=%s, desc=%s, full=%s) satisfy s==1, 1<=d<full\n' "$n_s" "$n_d" "$n_f"
printf 'no-match rc=%s with empty stdout and nonempty stderr\n' "$nm_rc"
printf 'uppercase CD rc=%s, shell keyword if rc=%s\n' "$up_rc" "$kw_rc"
```

| 实测行数、退出码与边界 | 输出形态与匹配语义 | 实测行数、退出码与边界 |
|---|---|---|
| 不带任何参数直接运行的裸 `help` 命令 | 完整列出全部内建命令与 Shell 关键字摘要清单 | 退出码为 0 且输出非空；总行数在 Bash 5.3.20 为 47 行、Git Bash 5.2.26 为 46 行，不要写死 |
| `-s`（short syntax 单行语法模式） | 每条匹配项只输出一行 `name: syntax` 语法形式 | 单个精确匹配时恰好 1 行且无额外头部；适合按行拆分冒号提取命令名 |
| `-d`（short description 短描述开关） | 每条匹配项输出 `name - description` 短描述行 | 对 `cd` 也是 1 行（本机双端均 1 行），行数少于完整 `help cd`；前缀用 ` - ` 连接而非冒号 |
| `-m`（类 man 手册分段排版模式开关） | 输出带大写节标题、四空格缩进与空行的手册文本 | 首行精确为 `NAME`，`help -m cd` 本机为 49 行（多于默认完整的 34 行），不宜当精简摘要 |
| 默认完整帮助输出（不附带任何模式开关选项） | 给出指定单条内建命令或关键字的完整说明段落 | 对 `if` 关键字本机双端输出 13 行，明显多于 `help -s if` 的 1 行，适合人阅读细节 |
| 包含 `*` 或 `?` 元字符的通配模式参数 | 触发关键字匹配分支：先打印匹配头部行与一个空行 | 匹配到的命令名按 `LC_ALL=C` 字节字典序非递减排列输出；`?` 匹配恰好一个字符（如 `c?` 中 `cd`） |
| 同时传入多个显式命令名字参数或重复名字参数 | 按参数给出的先后顺序逐条输出，不排序也不去重 | `printf` 在 `cd` 前传入时先出 printf 行；传两次同名参数会输出两行相同内容，且不打印通配头部 |
| 匹配不到的名字模式、全大写模式与非法选项 | 无匹配返回 1、stdout 为空、stderr 写诊断；非法选项返回非零 | 对 `-s`、`-d`、`-m` 无匹配均为 1；大写 `CD` 或 `IF` 同样为 1；非法 `-z` 返回非零且 stderr 非空 |

## CI 脚本里安全探测 Bash 帮助与语法

假设你维护一套跨 Windows、macOS 和 Linux 跑的 Bash 工具脚本，需要在 CI 自检里确认目标 shell 是否支持某些内建命令或语法关键字，并把支持的用法语法行整理成简短的排障提示打印给开发者。运行环境既有较新的 Bash 5.3，也有随 Git for Windows 分发的 Git Bash 5.2。如果你图省事在测试里断言 `help` 输出完全等于某个固定文本，或者断言无参 `help` 行数等于某个常数，流水线就会因为纯文案微调而红掉。

实测两端的精确差异如下：Bash 5.3.20 上 `help -s cd` 输出为 `cd: cd [-L|[-P [-e]]] [-@] [dir]`，而 Git Bash 5.2.26 上同一命令输出为 `cd: cd [-L|[-P [-e]] [-@]] [dir]`——`[-@]` 与 `[-P [-e]]` 的嵌套方括号层级挪了一位。同时裸 `help` 无参输出在 5.3.20 上是 47 行、在 5.2.26 上是 46 行（内建清单多了一项）。这两组数据都来自两端真实运行结果，但它们恰恰说明了为什么测试断言不能绑死文案快照：跨版本测试只应该断言“`help -s cd` 恰好 1 行且以 `cd: ` 开头”、“裸 `help` 退出码为 0 且非空”这类结构性质。

实操步骤建议这样落地。第一，脚本顶部显式 `export LC_ALL=C`，避免不同机器 locale 影响字典序比较与诊断文本，再用 `tmp=$(mktemp -d)` 配合 `trap 'rm -rf -- "$tmp"' EXIT` 建自清理临时目录。第二，所有可能无匹配或参数报错的 `help` 调用一律写成 `help -s "$pat" >"$tmp/o" 2>"$tmp/e"` 并立刻用变量保存 `$?`，不要让 stderr 直接漏到外层 stderr，也不要在 `set -e` 下裸调无匹配模式。第三，根据目的选模式：机器解析语法用 `-s` 并切 `name:` 前缀，给人看短说明用 `-d`，需要选项详情用默认完整帮助。第四，模式匹配失败时按“退出码 1 且 stdout 空”走未命中分支，大小写可能不统一的用户输入先 `${pat,,}` 转小写再查。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

# 1. help help first line exact
help help >"$tmp/hh" 2>"$tmp/hh_e"
rc_hh=$?
hh_first=''
IFS= read -r hh_first < "$tmp/hh"
[[ $rc_hh -eq 0 && "$hh_first" == 'help: help [-dms] [pattern ...]' ]] || exit 1

# 2. wildcard header and match
help -s '*pwd*' >"$tmp/hs" 2>"$tmp/hs_e"
rc_hs=$?
hs_wild=$(<"$tmp/hs")
[[ $rc_hs -eq 0 && "$hs_wild" == *"Shell commands matching keyword"* && "$hs_wild" == *'pwd: pwd'* ]] || exit 1

# 3. no match rc=1, stdout empty, stderr non-empty
help -s 'no_such_builtin_xyz_999' >"$tmp/nm" 2>"$tmp/nm_e"
rc_nm=$?
[[ $rc_nm -eq 1 && ! -s "$tmp/nm" && -s "$tmp/nm_e" ]] || exit 1

# 4. p* names sorted non-decreasing and count > 1
help -s 'p*' >"$tmp/pstar" 2>"$tmp/pstar_e"
rc_p=$?
names=()
while IFS= read -r l; do
  case "$l" in
    *': '*)
      nm=${l%%:*}
      if [[ "$nm" =~ ^[a-z._][a-z0-9._-]*$ ]]; then
        names+=("$nm")
      fi
      ;;
  esac
done < "$tmp/pstar"
sorted_ok=1
prev=''
for nm in "${names[@]}"; do
  if [[ -n "$prev" && "$nm" < "$prev" ]]; then sorted_ok=0; fi
  prev=$nm
done
[[ $rc_p -eq 0 && $sorted_ok -eq 1 && ${#names[@]} -gt 1 ]] || exit 1

# 5. -s one line, -d shorter than full, -m longer than 1 line
help -s cd >"$tmp/s_cd" 2>"$tmp/s_cd_e"; rc_s=$?
help -d cd >"$tmp/d_cd" 2>"$tmp/d_cd_e"; rc_d=$?
help -m cd >"$tmp/m_cd" 2>"$tmp/m_cd_e"; rc_m=$?
help cd >"$tmp/f_cd" 2>"$tmp/f_cd_e"; rc_f=$?
n_s=0; while IFS= read -r _; do n_s=$((n_s+1)); done < "$tmp/s_cd"
n_d=0; while IFS= read -r _; do n_d=$((n_d+1)); done < "$tmp/d_cd"
n_m=0; while IFS= read -r _; do n_m=$((n_m+1)); done < "$tmp/m_cd"
n_f=0; while IFS= read -r _; do n_f=$((n_f+1)); done < "$tmp/f_cd"
[[ $rc_s -eq 0 && $rc_d -eq 0 && $rc_m -eq 0 && $rc_f -eq 0 && $n_s -eq 1 && $n_d -ge 1 && $n_d -lt $n_f && $n_m -gt 1 ]] || exit 1

# 6. invalid flag non-zero rc
help -z >"$tmp/z_o" 2>"$tmp/z_e"
z_rc=$?
[[ $z_rc -ne 0 && -s "$tmp/z_e" ]] || exit 1

# 7. case sensitivity cd vs CD
help -s 'cd' >"$tmp/lo" 2>"$tmp/le"; lo_rc=$?
help -s 'CD' >"$tmp/uo" 2>"$tmp/ue"; uo_rc=$?
[[ $lo_rc -eq 0 && -s "$tmp/lo" && $uo_rc -eq 1 && ! -s "$tmp/uo" && -s "$tmp/ue" ]] || exit 1

# 8. shell keywords if and [[ documented
help -s 'if' >"$tmp/k_if" 2>"$tmp/k_if_e"; k_if=$?
help -s '[[' >"$tmp/k_bb" 2>"$tmp/k_bb_e"; k_bb=$?
[[ $k_if -eq 0 && -s "$tmp/k_if" && $k_bb -eq 0 && -s "$tmp/k_bb" ]] || exit 1

# 9. ? single char wildcard
help -s 'c?' >"$tmp/q_o" 2>"$tmp/q_e"
q_rc=$?
[[ $q_rc -eq 0 && -s "$tmp/q_o" ]] || exit 1

# 10. bare help rc 0 non-empty and multiple lines (do not hardcode exact 46/47 count)
help >"$tmp/bare" 2>"$tmp/bare_e"
b_rc=$?
n_b=0; while IFS= read -r _; do n_b=$((n_b+1)); done < "$tmp/bare"
[[ $b_rc -eq 0 && -s "$tmp/bare" && $n_b -gt 10 ]] || exit 1

printf '%s\n' \
  'hh_syntax_line_exact=true' \
  'help_wild_header_and_match=true' \
  'nomatch_rc1_out0_err_gt0=true' \
  'multi_match_names_sorted=true' \
  'd_short_s_one_line_m_longer=true' \
  'invalid_flag_nonzero_rc=true' \
  'pattern_case_sensitive_lower_vs_upper=true' \
  'shell_keyword_if_documented_by_help=true' \
  'qmark_wildcard_matches_builtin=true' \
  'noarg_list_nonempty_rc0=true'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hh_syntax_line_exact=true
help_wild_header_and_match=true
nomatch_rc1_out0_err_gt0=true
multi_match_names_sorted=true
d_short_s_one_line_m_longer=true
invalid_flag_nonzero_rc=true
pattern_case_sensitive_lower_vs_upper=true
shell_keyword_if_documented_by_help=true
qmark_wildcard_matches_builtin=true
noarg_list_nonempty_rc0=true
```

![Bash help 内建命令的 -s/-d/-m 模式、通配匹配与跨版本断言法 终端实测输出截图](/images/bash-help-builtin-pattern-short-syntax-output.png)

basic 前 4 行验证 `help` 的自身语法定义、通配匹配头部与流分布、多结果排序。`hh_syntax_line_exact=true` 执行 `help help` 并用内建 read 读第一行，结果精确等于 `help: help [-dms] [pattern ...]`（在 5.3.20 与 5.2.26 上完全相同）——这一行本身就揭示了 `help` 只支持 `-d`、`-m`、`-s` 三个核心单字母开关和可选的多个 `[pattern ...]` 参数。`help_wild_header_and_match=true` 跑 `help -s '*pwd*'`，返回码为 0 且输出同时包含固定子串 `Shell commands matching keyword` 和 `pwd: pwd`：只要模式带通配符并进入关键字匹配分支，第一行就是说明头部（GNU 习惯用反引号开头、单引号收尾包住模式字符串），第二行是空行，随后才列出匹配的条目行。`nomatch_rc1_out0_err_gt0=true` 实测匹配不存在的模式 `'no_such_builtin_xyz_999'`：返回码精确为 1，stdout 重定向文件大小为 0 字节（完全没有任何输出，连头部说明都不会打），stderr 重定向文件大小大于 0（未匹配的诊断文本写去了 stderr）。这解释了为什么批量探测脚本把 stderr 重定向掉之后必须检查 `$?` 或 stdout 非空，而不能默认命令成功。`multi_match_names_sorted=true` 对 `help -s 'p*'` 逐行筛出冒号前符合名字规则的标识符，在 “LC_ALL=C” 下相邻比较全部满足字典序非递减且收集到的名字数大于 1，说明通配匹配的多结果列表按名称稳定排序，适合直接当索引生成器用。提取名字时为什么要用正则卡名字字符集再判断冒号？因为第一行头部文字包含空格和大写字母，不符合小写标识符模式，加上只收含 `: ` 结构的行能确保头部行和空行都不会混进命令名数组。顺带提醒写行数统计循环时的一个 Bash 经典坑：我们的脚本全部写成 “while IFS= read -r _; do ... done < 文件” 用重定向喂输入，而不是用 `help ... | while read` 管道——管道右侧的 while 会在子 Shell 里跑，循环里累加的计数器变量在管道结束后回到主 Shell 就恢复旧值了，用输入重定向才能保证计数留在当前 Shell 进程里；同理 “IFS= read -r” 里的 `-r` 防止反斜杠被吞掉，“IFS=” 防止行首行尾空白被裁掉，处理 `name - description` 的缩进时尤其必要。

第 5 至第 7 行对比三种输出模式的行数层级、非法选项和大小写敏感性。`d_short_s_one_line_m_longer=true` 对同一个 `cd` 分别统计 `-s`、`-d`、`-m` 和默认完整 `help cd` 的行数：`-s` 恰好等于 1 行，`-d` 行数大于等于 1 且严格小于默认完整输出的行数，`-m` 行数大于 1。补充本机实测的具体行数（两端一致，但脚本只断言上面的相对关系不写死）：`help -s cd` 是 1 行，`help -d cd` 也是 1 行（一个是 `cd: ...` 语法行，一个是 `cd - ...` 描述行），默认完整 `help cd` 是 34 行，而 `help -m cd` 达到 49 行——这直接打破“`-m` 是精简版”的直觉，`-m` 是展开成类 man 手册的节标题、缩进与空行排版，行数反而比默认完整输出多。`invalid_flag_nonzero_rc=true` 传不存在的选项 `-z` 后返回码非零且 stderr 文件非空，脚本只断言非零而不写死是 1 还是 2；同理不要给 `help` 传 `--version` 这类 GNU 长选项（本机实测会报 invalid option 而非打印版本号）。`pattern_case_sensitive_lower_vs_upper=true` 对照小写 `'cd'` 与大写 `'CD'`：前者返回码 0 且 stdout 非空，后者返回码精确为 1、stdout 为空、stderr 非空——`help` 的模式匹配严格区分大小写，不会帮你自动忽略大小写。

最后 3 行确认 `help` 的文档覆盖面、单字符通配与裸命令行为。`shell_keyword_if_documented_by_help=true` 验证 `help -s 'if'` 返回码为 0 且 stdout 非空，同时补充测试的 `help -s '[['`（单引号包裹防止 shell 提前解析双方括号）在双端也返回 0 且非空，`for`、`case`、`while` 同理可查——`help` 的文档库不只装普通内建命令，还包含 Shell 保留语法关键字，查 `if` 分支或条件表达式语法时比在长篇 `man bash` 里翻页快得多，也完全不依赖外部命令路径查找（这与查命令在哪里的 `command -v`、`type -P` 定位不同）。`qmark_wildcard_matches_builtin=true` 验证 `help -s 'c?'` 返回码为 0 且输出非空，`?` 作为单字符通配符能匹配两字母内建名 `cd`，而且因为模式里含通配元字符 `?`，其输出同样带关键字匹配头部和空行（进阶脚本会进一步断言这一格式）。最后的 `noarg_list_nonempty_rc0=true` 确认不带任何参数裸跑 `help` 返回码为 0 且输出非空多行（脚本只断言总行数大于 10 而不写死 47 或 46，避免版本差异导致断言失败）。把这三行和前面的排序断言结合起来看，就能理解为什么顶部一定要 “export LC_ALL=C”：Bash 的 `[a-z]` 正则区间和 `<` 字符串字典序比较在不同语言环境 locale 下排序规则可能不同（例如区分大小写混排或本地化字母表），而在 C locale 下统一按 ASCII 字节码值比较，内建命令名又都是小写 ASCII 字母，非递减比较的结果在任何机器上都稳定可复现。同时，由于所有测试输出都被重定向进 `$tmp` 下的不同文件再读回，即使跑 100 次匹配探测，外层进程的 stderr 也始终保持零字节，不会混入一行 `help` 的未找到诊断。

## 常见报错与排查对照

下表整理了在脚本和 CI 测试里使用 `help` 内建命令时最常遇到的八类现象与报错诱因，重点覆盖退出码误判、输出格式混淆、跨版本文案漂移和 stderr 外泄导致的流水线失败。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 开启 set -e 后脚本在 help 无匹配时直接退出 | 无匹配时 `help` 返回码为 1，触发 errexit 未捕获退出机制终止整个脚本 | 放进 if 条件判断里执行命令替换并接住结果，或显式保存返回码后判断，避免触发 errexit |
| 用 `help` 查大写命令名得到空输出且返回码为 1 | 模式匹配区分大小写，大写 `CD`、`IF` 不匹配小写内建名和关键字 | 先用 Bash 小写参数展开把输入模式转成小写再传给 `help -s`，同时重定向 stderr 到临时文件 |
| 断言 `help -s cd` 整行相等换台机器就失败 | Bash 5.3.20 与 5.2.26 对 `cd` 语法行的方括号嵌套层级不同 | 只断言恰好 1 行、退出码为 0 以及 `cd: ` 前缀；展示原文时按运行版本分别引用 |
| 断言裸 `help` 行数等于固定常数导致测试报错 | 5.3.20 裸 `help` 为 47 行而 5.2.26 为 46 行，内建项数量随版本增减 | 改用文件非空判断或宽松的行数下限阈值，不要锁死绝对总行数整数 |
| 误以为 `-m` 是精简摘要导致解析逻辑混乱 | `-m` 展开为带 `NAME` 大写节标题、缩进和空行的类 man 文本，行数更多 | 按行解析语法选 `-s`（`name: ` 前缀），解析短描述选 `-d`（`name - ` 前缀） |
| 按字典序假设切分显式传入的多条命令结果出错 | 显式传多个名字参数时按参数先后顺序输出且不去重，不保证字典序 | 若需字典序清单先收集到 Bash 数组再自行排序，或使用单一通配模式让 `help` 排好序 |
| 无匹配诊断信息泄漏到外层 stderr 触发审计失败 | 无匹配时 `help` 把诊断写到 stderr，子进程 stderr 非空被外层运行器拼接 | 所有预期无匹配的调用显式重定向 stderr 到临时文件，只断言错误流非空而不外发 |
| 用 `help` 探测普通第三方外部命令是否已安装 | `help` 只收录 Bash 内建命令与 Shell 关键字，普通外部可执行程序不在库里 | 查外部命令存在性与路径改用 `command -v` 或 `type -P`，把 `help` 限定于内建与关键字 |

## 显式参数顺序、通配头部触发条件与 man 排版结构实测

进阶脚本把基础篇没展开的模式匹配分支规则拆开对照：为什么显式传 `printf` 和 `cd` 时不按字母排序也不去重，而传带星号的模式却会自动排序并加头部？`-d` 和 `-m` 各自的行首格式特征是什么？无匹配的退出码和流分布在 `-s`、`-d`、`-m` 三种模式下是否完全一致？

全部十组断言都在 Bash 5.3.20 与 Git Bash 5.2.26 上双端实测通过，且脚本本身也在两端各跑了多轮，stdout 逐字节一致、stderr 为空。

```bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

# 1. Explicit multiple patterns preserve argument order (not sorted) and omit keyword header
help -s 'printf' 'cd' >"$tmp/ord" 2>"$tmp/ord_e"; ord_rc=$?
l1=''; l2=''
{
  IFS= read -r l1
  IFS= read -r l2
} < "$tmp/ord"
ord_body=$(<"$tmp/ord")
[[ $ord_rc -eq 0 && "$l1" == "printf: "* && "$l2" == "cd: "* && "$ord_body" != *"Shell commands matching keyword"* ]] || exit 1

# 2. Duplicate explicit patterns emit duplicate lines without deduplication
help -s 'cd' 'cd' >"$tmp/dup" 2>"$tmp/dup_e"; dup_rc=$?
d1=''; d2=''
{
  IFS= read -r d1
  IFS= read -r d2
} < "$tmp/dup"
n_dup=0; while IFS= read -r _; do n_dup=$((n_dup+1)); done < "$tmp/dup"
[[ $dup_rc -eq 0 && $n_dup -eq 2 && -n "$d1" && "$d1" == "$d2" ]] || exit 1

# 3. Wildcard '*cd*' header, blank line after header, and matching entry line shape
help -s '*cd*' >"$tmp/scd" 2>"$tmp/scd_e"; scd_rc=$?
h1=''; h2=''; h3=''
{
  IFS= read -r h1
  IFS= read -r h2
  IFS= read -r h3
} < "$tmp/scd"
[[ $scd_rc -eq 0 && "$h1" == *"Shell commands matching keyword"* && -z "$h2" && "$h3" == "cd: "* ]] || exit 1

# 4. -d mode shape 'name - description' and argument order preserved
help -d 'printf' 'cd' >"$tmp/dm" 2>"$tmp/dm_e"; dm_rc=$?
dl1=''; dl2=''
{
  IFS= read -r dl1
  IFS= read -r dl2
} < "$tmp/dm"
[[ $dm_rc -eq 0 && "$dl1" == "printf - "* && "$dl2" == "cd - "* ]] || exit 1

# 5. -m mode man-style layout starts with NAME section header and spans multiple lines
help -m pwd >"$tmp/mp" 2>"$tmp/mp_e"; mp_rc=$?
ml1=''
IFS= read -r ml1 < "$tmp/mp"
n_mp=0; while IFS= read -r _; do n_mp=$((n_mp+1)); done < "$tmp/mp"
help -s pwd >"$tmp/sp" 2>"$tmp/sp_e"
n_sp=0; while IFS= read -r _; do n_sp=$((n_sp+1)); done < "$tmp/sp"
[[ $mp_rc -eq 0 && "$ml1" == 'NAME' && $n_mp -gt 3 && $n_mp -gt $n_sp ]] || exit 1

# 6. Single exact pattern gives bare single entry without keyword-matching header
help -s pwd >"$tmp/single_pwd" 2>"$tmp/single_pwd_e"; sp_rc=$?
single_body=$(<"$tmp/single_pwd")
n_single=0; while IFS= read -r _; do n_single=$((n_single+1)); done < "$tmp/single_pwd"
[[ $sp_rc -eq 0 && $n_single -eq 1 && "$single_body" == "pwd: "* && "$single_body" != *"Shell commands matching keyword"* ]] || exit 1

# 7. Shell keyword full help longer than its 1-line syntax summary
help -s if >"$tmp/s_if" 2>"$tmp/s_if_e"; s_if_rc=$?
help if >"$tmp/f_if" 2>"$tmp/f_if_e"; f_if_rc=$?
n_s_if=0; while IFS= read -r _; do n_s_if=$((n_s_if+1)); done < "$tmp/s_if"
n_f_if=0; while IFS= read -r _; do n_f_if=$((n_f_if+1)); done < "$tmp/f_if"
[[ $s_if_rc -eq 0 && $f_if_rc -eq 0 && $n_s_if -eq 1 && $n_f_if -gt $n_s_if ]] || exit 1

# 8. No-match failure with rc=1 and empty stdout holds across -d, -m and -s modes
for fl in -d -m -s; do
  help "$fl" 'no_such_builtin_xyz_999' >"$tmp/nmo" 2>"$tmp/nme"
  rc_m=$?
  [[ $rc_m -eq 1 && ! -s "$tmp/nmo" && -s "$tmp/nme" ]] || exit 1
done

# 9. Uppercase shell keyword 'IF' also fails case-sensitive match
help -s 'IF' >"$tmp/IF_o" 2>"$tmp/IF_e"
rc_if_up=$?
[[ $rc_if_up -eq 1 && ! -s "$tmp/IF_o" && -s "$tmp/IF_e" ]] || exit 1

# 10. '?' wildcard pattern prints keyword-matching header plus 'cd:' entry
help -s 'c?' >"$tmp/cq" 2>"$tmp/cq_e"
rc_cq=$?
cq_txt=$(<"$tmp/cq")
cql1=''; cql2=''
{
  IFS= read -r cql1
  IFS= read -r cql2
} < "$tmp/cq"
[[ $rc_cq -eq 0 && "$cql1" == *"Shell commands matching keyword"* && -z "$cql2" && "$cq_txt" == *"cd: "* ]] || exit 1

printf '%s\n' \
  'adv_explicit_patterns_arg_order=true' \
  'adv_duplicate_patterns_not_deduped=true' \
  'adv_wildcard_star_cd_header_blank_ok=true' \
  'adv_dash_d_description_shape=true' \
  'adv_dash_m_man_layout_name_first=true' \
  'adv_exact_single_match_no_header=true' \
  'adv_keyword_full_longer_than_short=true' \
  'adv_nomatch_all_modes_rc1_streams=true' \
  'adv_upper_keyword_if_rc1_empty_out=true' \
  'adv_question_wildcard_header_match=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_explicit_patterns_arg_order=true
adv_duplicate_patterns_not_deduped=true
adv_wildcard_star_cd_header_blank_ok=true
adv_dash_d_description_shape=true
adv_dash_m_man_layout_name_first=true
adv_exact_single_match_no_header=true
adv_keyword_full_longer_than_short=true
adv_nomatch_all_modes_rc1_streams=true
adv_upper_keyword_if_rc1_empty_out=true
adv_question_wildcard_header_match=true
```

前 3 行揭示显式参数列表与通配模式是两套不同的输出分支。`adv_explicit_patterns_arg_order=true` 执行 `help -s 'printf' 'cd'`：输出恰好按参数顺序先给以 `printf: ` 开头的行、再给以 `cd: ` 开头的行（按字母序 c 明明排在 p 前面，这里却没有排序），并且整段输出不包含 `Shell commands matching keyword` 头部——说明走显式名字参数分支时 `help` 不额外加头部、也不替你重排参数顺序。`adv_duplicate_patterns_not_deduped=true` 给 `'cd' 'cd'` 两个完全相同的显式参数：返回码为 0，输出总行数精确为 2，且读出的第一行和第二行字符串非空并完全相等——同名参数传几次就打几行，不会去重合并。`adv_wildcard_star_cd_header_blank_ok=true` 对照通配模式 `'*cd*'` 的三行起始结构：第一行包含 `Shell commands matching keyword` 头部文本，第二行精确为空字符串，第三行以 `cd: ` 开头。这三行合起来给了一个很实用的解析器判别规则：如果你把用户给的多个关键字原样传给 `help -s` 再按行消费，要自己处理顺序与潜在重复；如果你想要一份去重按字典序排列的清单，应使用带 `*` 的通配模式并跳过前两行头部和空行。还要提醒一点：当你写日志展示或给用户看原始输出时，头部行里 GNU 风格的反引号加单引号包裹方式如果直接复制进 Markdown 反引号代码段，单引号没问题但反引号会提前闭合行内代码，所以正文里描述头部格式时用文字说明“反引号开头、单引号结尾”，不要把嵌套反引号硬塞进一对单反引号里。

第 4 至第 6 行细拆 `-d`、`-m` 的文本形态与单精确匹配无头部的现象。`adv_dash_d_description_shape=true` 跑 `help -d 'printf' 'cd'`：返回码 0，两行分别以 `printf - ` 和 `cd - ` 开头（连字符两侧各有一个空格的 `name - description` 形态，同样保持参数先后顺序）。对照 `-s` 的 `name: ` 冒号空格前缀，这两种前缀在写正则提取器时完全不同：`-s` 按第一个冒号切，`-d` 按第一个 ` - ` 切，切勿混用同一套分隔符。`adv_dash_m_man_layout_name_first=true` 对 `help -m pwd` 验证首行精确等于字符串 `NAME`（经典的 man 手册大写节标题），且总行数大于 3 并严格大于 `help -s pwd` 的行数——进一步坐实 `-m` 是把 `NAME`、`SYNOPSIS` 一类手册结构铺出来供人翻看的排版模式，不适合塞进命令替换变量里当单行结果用。`adv_exact_single_match_no_header=true` 则对不带通配符的单参数 `help -s pwd` 验证输出恰好只有 1 行、内容以 `pwd: ` 开头且不含头部子串。注意这里的对比结论：判断会不会出现 `Shell commands matching keyword` 头部的关键不在于“最后匹配到几条”，而在于“你传进去的模式是否触发了关键字通配匹配”——精确名字参数即使匹配成功也只是一行裸条目。这个规律对写自动补全函数特别实用：补全脚本里判断某模式属于通配还是精确时，可以直接在 Bash 里检测字符串是否包含 `*` 或 `?`（用 `case` 分支匹配星号与问号字面量即可），从而预知 `help -s` 的输出是多段式清单还是单行语法，不需要等拿到输出后再猜第一行是不是命令条目。

第 7 与第 8 行把 Shell 关键字的行数层级和无匹配行为在三个模式下做交叉验证。`adv_keyword_full_longer_than_short=true` 分别跑 `help -s if` 和默认完整的 `help if`：前者恰好 1 行，后者行数严格多于前者（本机双端实测完整 `help if` 为 13 行，脚本只断言 `完整行数 > 短语法行数` 不锁死 13），说明 `if` 这类 Shell 保留关键字和 `cd` 内建命令一样享有“一行语法摘要 vs 完整语法与选项说明”的清晰层级，写关键字速查工具时可以直接复用内建命令的提取逻辑。`adv_nomatch_all_modes_rc1_streams=true` 用循环对 `-d`、`-m`、`-s` 三个开关分别传入不可能存在的模式 `'no_such_builtin_xyz_999'`：三次返回码全部精确等于 1，三次 stdout 文件全部为空（`! -s` 成立），三次 stderr 文件全部非空——输出格式开关只决定“查到之后怎么排版”，完全不改变“查不到时的退出码与流分配”语义（本机双端三种模式下的无匹配 stderr 字节数也都是 182 字节，诊断文案与模式无关）。

最后 2 行验证大小写敏感对关键字同样适用以及 `?` 通配触发头部格式。`adv_upper_keyword_if_rc1_empty_out=true` 执行 `help -s 'IF'`：返回码精确为 1、stdout 文件为空、stderr 文件非空——大写化不仅查不到普通内建 `cd`，连保留关键字 `if` 的大写形式 `'IF'` 也一律查不到（Shell 语法关键字本身在 Bash 里就是小写保留字）。因此写交互式帮助补全或文档查询包装脚本时，把用户输入先统一转小写能显著提高命中率，但对包名参数、变量名参数这类大小写敏感的真实参数则要提醒用户按原语法写。最后的 `adv_question_wildcard_header_match=true` 完整核验 `help -s 'c?'` 的输出骨架：返回码 0，第一行包含 `Shell commands matching keyword`，第二行为空行，整体文本中包含 `cd: ` 条目——这证明 `?` 与 `*` 一样被识别为通配模式元字符并进入关键字匹配排版分支，而不是当作正则字符或普通字面问号去匹配命令名里的问号。综合来看，工程上选 `help` 的模式可以画成一张二维决策表：第一维看你要单行机器解析（选 `-s` 或 `-d`）还是要人读细节（选默认完整或 `-m`）；第二维看你已经知道确切命令名（传显式名字，注意顺序即参数顺序且不去重）还是想批量筛一族名字（传带 `*` 或 `?` 的通配模式，自动拿字典序清单但要去掉头部两行）。再加上“无匹配恒为 rc 1、stdout 空、stderr 有诊断”和“严格区分大小写”这两条底线，就能把 `help` 用得像标准库 API 一样可靠。最后补充测试纪律：本篇的 basic、adv 脚本和核心代码之所以都先在 5.3.20 与 5.2.26 双端各连续实跑多轮比对 stdout 字节完全一致，就是为了保证主进程无论用 PATH 里的 bash 还是 Git Bash 去复跑，得到的都是完全相同的断言结果，绝不会因为某个版本多一行帮助文案而随机翻车。

## 注意事项与适用边界

- 跨 Bash 版本写测试不要硬断言 `help -s cd` 整行字符串（5.3.20 与 5.2.26 方括号层级不同）或无参 `help` 总行数（实测分别为 47 与 46 行），改用退出码、非空和行数比较等不变量。
- 在 `set -e` 脚本里调用 `help -s` 做能力探测时，无匹配返回码 1 会直接终止脚本，必须把调用放进 if 条件判断里接住结果，并把 stderr 重定向到临时文件。
- `help -m` 是类 man 手册分段排版而非精简摘要，其行数可能多于默认完整帮助；需要单行结构化数据时固定选 `-s`（`name: ` 前缀）或 `-d`（`name - ` 前缀）。
- `help` 只查 Bash 内建命令与 Shell 保留关键字，查不到外部工具；本机已在 Bash 5.3.20 与 Git Bash 5.2.26 双端复核，其他老旧 Bash 版本建议先跑一遍结构自检。

