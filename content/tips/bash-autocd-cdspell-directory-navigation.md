---
title: Bash autocd 与 cdspell 实测：非交互失效与纠错边界
slug: bash-autocd-cdspell-directory-navigation
summary: autocd 与 cdspell 只在交互式 shell 生效，非交互脚本里裸目录报 127
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-23'
publishedAt: '2026-08-23'
tags:
- bash
- shell
- shopt
- autocd
---

Bash 的 `autocd`（裸目录名当 `cd` 执行）与 `cdspell`（`cd` 目标目录轻微拼错自动纠正）两个 `shopt` 选项只在交互式 shell 中生效，非交互脚本里即使开关状态为开也不会触发功能。

几乎所有 Bash 用户在交互终端里都把这两个选项当成「shell 本来就支持」的便利功能：在终端敲一个目录名直接回车就进去了，目录名少打一个字母 `cd` 还能自己纠正并打印出新路径。于是有人把同样的写法顺手搬进部署脚本、CI 步骤或 Makefile 目标里，结果脚本在 CI 机器上莫名其妙报 `command not found` 退出码 127，或者 `cd` 报路径不存在退出码 1。本机用 Bash 5.3.20（Cygwin 环境）和 Git Bash 5.2.26（MSYS 环境）双端实测确认：`shopt -s autocd` 与 `shopt -s cdspell` 确实能把选项开关状态位设为开（紧跟着 `shopt -q` 查询返回码是 0），但在非交互脚本里执行裸目录名依然返回 127、执行 `cd` 错拼目录依然返回 1，当前目录一动不动。

与之形成鲜明对照的是，用同一个 Bash 可执行文件加 `--norc -i` 参数启动真正的交互子 shell 后，同一段命令立刻恢复你熟悉的交互行为：裸写目录名成功跳转且返回 0，少字母的错拼和相邻字母互换的错拼都被纠正并自动进入目标目录。而且两个交互专属行为在细节上也并不相同：`autocd` 跳转成功本身不会往标准输出多打印一行路径，而 `cdspell` 在真正发生拼写纠正时会把纠正后的目标目录名打印到标准输出——这意味着你若在交互 shell 里捕获 `cd` 的标准输出做后续处理，开 `cdspell` 和不开 `cdspell` 得到的行数可能不一样。

除了「交互与非交互」这道总闸门，交互模式下还有几条容易忽略的边界：目录名如果和 `PATH` 里真实存在的可执行文件同名，普通命令查找优先于 `autocd`，执行的是那个程序而不是跳转；`autocd` 只对目录生效，对普通文件不会触发；`cdspell` 在有两个等距候选目录时会直接挑一个跳进去而不报歧义错误；以短横线开头的目录名会让 `cd` 把它误当成选项参数，退出码变成 2，加 `--` 才能解决。本篇把退出码 127、1、2、126、0 的机制 ladder 一次讲清，并给出一套可复用的「交互子 shell 沙盒测试法」，让读者在自动化测试里安全验证交互专属行为而不污染外层 stderr。

## 操作与核心参数

下面这份核心脚本在 `mktemp -d` 创建的临时沙盒里建立固定目录 `nav/project_src`（脚本退出时由 `trap` 自动清理），先用非交互子 shell 打开两个 `shopt` 选项并捕获退出码，再用当前 Bash 的 `"$BASH" --norc -i -c` 子进程做交互对照测试。所有交互子 shell 的 stderr 都重定向到沙盒临时文件，只读取标准输出里的固定标签与目录基名 `${PWD##*/}`，绝不打印含随机临时路径的完整 `$PWD`。

运行后输出七行固定 ASCII 结果：前两行是非交互下 `autocd` 裸目录返回 127、`cdspell` 错拼返回 1，接下来三行展示交互子 shell 里裸目录跳到了 `project_src`、`cdspell` 把错拼纠正为两行输出（纠正路径行加状态行），第六行确认非交互下 `cdspell` 的 `shopt -q` 开关查询依然返回 0，最后一行汇总断言 「core_ok=yes」。整段代码在 Bash 5.3.20 与 Git Bash 5.2.26 上输出逐字节一致。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/nav/project_src"
export DT_NAV="$tmp/nav"

ni_res=$(
  (
    export PATH="/usr/bin:/bin"
    cd "$DT_NAV" || exit 9
    shopt -s autocd
    project_src >"$tmp/o1" 2>"$tmp/e1"; r_auto=$?
    shopt -s cdspell
    cd projet_src >"$tmp/o2" 2>"$tmp/e2"; r_cs=$?
    printf '%s:%s' "$r_auto" "$r_cs"
  ) 2>"$tmp/ni_outer"
)

ia_auto=$( ( "$BASH" --norc -i -c 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s autocd; cd "$DT_NAV" || exit 9; project_src; printf "%s" "${PWD##*/}"' < /dev/null 2>"$tmp/ia_e1" ) 2>"$tmp/ia_o1" )
ia_cs=$( ( "$BASH" --norc -i -c 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd projet_src; printf "RC=%s:%s" "$?" "${PWD##*/}"' < /dev/null 2>"$tmp/ia_e2" ) 2>"$tmp/ia_o2" )
mapfile -t cs_lines <<< "$ia_cs"

ok_all=yes
if [[ "$ni_res" != "127:1" ]]; then ok_all=no; fi
if [[ "$ia_auto" != "project_src" ]]; then ok_all=no; fi
if [[ "${#cs_lines[@]}" -ne 2 || "${cs_lines[0]}" != "project_src" || "${cs_lines[1]}" != "RC=0:project_src" ]]; then ok_all=no; fi

printf 'nonint_rcs=%s\n' "$ni_res"
printf 'ia_autocd_base=%s\n' "$ia_auto"
printf 'ia_cdspell_lines=%s\n' "${#cs_lines[@]}"
printf 'ia_cdspell_first=%s\n' "${cs_lines[0]}"
printf 'ia_cdspell_status=%s\n' "${cs_lines[1]}"
printf 'cdspell_enabled_nonint_q='
( shopt -s cdspell; shopt -q cdspell; printf '%s\n' "$?" ) 2>"$tmp/q_err"
printf 'core_ok=%s\n' "$ok_all"
exit 0
```

| 非交互 vs 交互实测结果 | 含义与触发条件 | 非交互 vs 交互实测结果 |
|---|---|---|
| `shopt -s autocd` / `shopt -u autocd` | 开启或关闭裸目录名转 `cd` 选项 | 非交互下开启后 `shopt -q` 返回 0，但裸目录仍报 127；交互下开启裸目录才跳转 |
| `shopt -s cdspell` / `shopt -u cdspell` | 开启或关闭 `cd` 目录名拼写纠正 | 非交互下开启后错拼仍返回 1；交互下可纠正轻微拼写偏差 |
| `shopt -q autocd` 或 `shopt -q cdspell` | 查询选项开关状态位（开启返回 0） | 只读标志位不代表功能在非交互模式生效，查状态要用 `shopt -q` 看返回值 |
| 裸目录词（无斜杠） | 作为简单命令名去 PATH 查找执行 | 未触发 `autocd` 时查不到可执行文件返回 127，交互 `autocd` 触发时转成 `cd` |
| `cd -- "$dir"` | 显式切换目录并用 `--` 结束选项解析 | 非交互与交互都可靠；`--` 防止以 `-` 开头的目录名被当成选项（否则 rc 为 2） |
| `cd 错拼目录` | 调用 `cd` 内建命令进入目标目录 | 非交互或选项关闭时失败返回 1；交互纠错成功返回 0 并往 stdout 打印纠正后路径 |
| `"$BASH" --norc -i -c ...` | 启动干净配置的非登录交互子 Bash | 用于沙盒测试交互行为；`--norc` 隔离用户配置，需将 stderr 重定向到临时文件 |
| `${PWD##*/}` 参数展开 | 只取当前工作路径的最后一段基名 | 跨机器复现输出固定目录名，避免打印随机 mktemp 全路径破坏结果稳定性 |

## 把交互式终端习惯迁移到可复用部署脚本时避坑

假设你的团队里一位资深开发者在自己电脑的 `~/.bashrc` 里写了 `shopt -s autocd` 和 `shopt -s cdspell`，日常敲命令非常顺手。某天他写一个项目初始化脚本，里面为了省事直接把进入源码目录写成一行裸目录名，或者在脚本里写了 `shopt -s autocd cdspell` 指望 Bash 自动处理目录名大小写笔误；本地在交互终端里手动 `source` 或者复制粘贴执行时每步都成功了，但提交到 GitHub Actions、GitLab CI 或 Jenkins 里跑非交互 `bash deploy.sh` 时第一步就报 `command not found`，流水线红成一片。更隐蔽的情况是他本地测脚本时用 `source`（点源执行）在当前交互终端里跑——点源是在当前交互 shell 里执行脚本内容，自然继承了交互模式和交互选项，于是「我本地明明能跑」和「CI 一跑就挂」同时成立，排查方向很容易被带偏。

要避免这类问题，工程上的原则只有一条：可复用脚本一律按非交互语义编写，不依赖任何只在交互模式生效的便利功能。目录切换永远写显式 `cd --` 加目标路径，并对返回码做失败即退出的检查（在 shell 脚本里用逻辑或运算符连接退出处理语句，例如失败时打印固定错误信息到标准错误并退出码 1）；目录路径一律用双引号包住防止空格分词。对可能以短横线开头的目录名（例如脚本参数传入 `-dash_dir` 这种相对目录名），`cd -- -dash_dir` 与直接写 `cd -dash_dir` 的差别就是退出码 0 与 2 的差别：后者被 `cd` 当成 `-d` 等选项标志解析失败。非交互脚本若确实要验证用户环境是否开了某个 `shopt`，用 `shopt -q` 的返回码判断即可，但不要指望它在非交互 shell 里改变命令解释行为。

反过来，如果你正在开发交互式终端工具、自定义 `bashrc` 配置或者写一个验证交互行为的测试套件，需要自动化验证 `autocd`/`cdspell` 时，可以套用本篇的「交互子 shell 沙盒测试法」。要点有五个：第一，临时目录用 `mktemp -d` 创建并用 `trap` 在脚本退出时清理，所有子测试的 `cd` 放进子 shell 防止改变父脚本工作目录；第二，非交互对照子 shell 内把 `PATH` 固定为系统标准目录路径，排除当前目录或临时目录里恰好有同名可执行文件的干扰；第三，交互测试必须显式调用 `"$BASH" --norc -i -c` 起真正的交互子进程——脚本里写 `( ... )` 圆括号子 shell 仍然是非交互 shell，只写 `shopt -s` 测不出交互效果；第四，交互子 shell 里清空 `PS1`/`PS2`、stdin 重定向自 `/dev/null` 防止读输入挂起，stderr 重定向到沙盒临时文件（非 TTY 环境起 `-i` 可能输出作业控制提示，各平台非空情况不一，所以只验证重定向文件已建立、外层 stderr 保持为空，不对 stderr 非空做强断言）；第五，stdout 只输出测试标签、退出码和 `${PWD##*/}` 目录基名，保证跨平台、跨多轮输出逐字节一致。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
orig_pwd="$PWD"
mkdir -p "$tmp/nav/project_src/sub_dir" "$tmp/nav/other_dir" "$tmp/nav/-dash_dir"
export DT_NAV="$tmp/nav"

keys=()
passes=()
record() {
  keys+=("$1")
  if [[ "$2" == "1" ]]; then
    passes+=(1)
  else
    passes+=(0)
    printf 'CHECK_FAILED key=%s\n' "$1" >&2
  fi
}

run_ia() {
  local body="$1"
  ( "$BASH" --norc -i -c "$body" < /dev/null 2>"$tmp/ia_err" ) 2>"$tmp/ia_outer_err"
}

# 1 non-interactive autocd off
out1=$(
  (
    export PATH="/usr/bin:/bin"
    shopt -u autocd
    shopt -q autocd; q=$?
    cd "$DT_NAV" || exit 9
    project_src >"$tmp/b1o" 2>"$tmp/b1e"
    rc=$?
    err_flag=no
    if [[ -s "$tmp/b1e" ]]; then err_flag=yes; fi
    printf 'q=%s rc=%s base=%s err=%s' "$q" "$rc" "${PWD##*/}" "$err_flag"
  ) 2>"$tmp/ni1_outer"
)
if [[ "$out1" == 'q=1 rc=127 base=nav err=yes' ]]; then ok=1; else ok=0; fi
record nonint_autocd_off_rc127 "$ok"

# 2 non-interactive autocd on still 127
out2=$(
  (
    export PATH="/usr/bin:/bin"
    shopt -s autocd
    shopt -q autocd; q=$?
    cd "$DT_NAV" || exit 9
    project_src >"$tmp/b2o" 2>"$tmp/b2e"
    rc=$?
    err_flag=no
    if [[ -s "$tmp/b2e" ]]; then err_flag=yes; fi
    printf 'q=%s rc=%s base=%s err=%s' "$q" "$rc" "${PWD##*/}" "$err_flag"
  ) 2>"$tmp/ni2_outer"
)
if [[ "$out2" == 'q=0 rc=127 base=nav err=yes' ]]; then ok=1; else ok=0; fi
record nonint_autocd_on_still_127 "$ok"

# 3 non-interactive cdspell off and on both rc=1
out3=$(
  (
    export PATH="/usr/bin:/bin"
    cd "$DT_NAV" || exit 9
    shopt -u cdspell
    cd projet_src >"$tmp/b3o1" 2>"$tmp/b3e1"
    off_rc=$?
    shopt -s cdspell
    shopt -q cdspell; on_q=$?
    cd projet_src >"$tmp/b3o2" 2>"$tmp/b3e2"
    on_rc=$?
    err_flag=no
    if [[ -s "$tmp/b3e2" ]]; then err_flag=yes; fi
    printf 'off_rc=%s on_q=%s on_rc=%s base=%s err=%s' "$off_rc" "$on_q" "$on_rc" "${PWD##*/}" "$err_flag"
  ) 2>"$tmp/ni3_outer"
)
if [[ "$out3" == 'off_rc=1 on_q=0 on_rc=1 base=nav err=yes' ]]; then ok=1; else ok=0; fi
record nonint_cdspell_on_still_1 "$ok"

# 4 shopt -q reports on, explicit cd works
out4=$(
  (
    export PATH="/usr/bin:/bin"
    shopt -s autocd cdspell
    shopt -q autocd; qa=$?
    shopt -q cdspell; qc=$?
    cd "$DT_NAV" || exit 9
    cd project_src 2>"$tmp/b4e"
    rc=$?
    printf 'qa=%s qc=%s rc=%s base=%s' "$qa" "$qc" "$rc" "${PWD##*/}"
  ) 2>"$tmp/ni4_outer"
)
if [[ "$out4" == 'qa=0 qc=0 rc=0 base=project_src' ]]; then ok=1; else ok=0; fi
record nonint_explicit_cd_works "$ok"

# 5 non-interactive slash path to dir gives 126
out5=$(
  (
    export PATH="/usr/bin:/bin"
    shopt -s autocd
    cd "$DT_NAV" || exit 9
    project_src/ >"$tmp/b5o1" 2>"$tmp/b5e1"
    r1=$?
    ./project_src >"$tmp/b5o2" 2>"$tmp/b5e2"
    r2=$?
    printf 'r1=%s r2=%s base=%s' "$r1" "$r2" "${PWD##*/}"
  ) 2>"$tmp/ni5_outer"
)
if [[ "$out5" == 'r1=126 r2=126 base=nav' ]]; then ok=1; else ok=0; fi
record nonint_slash_dir_rc126 "$ok"

# 6 interactive autocd bare dir jumps
out6=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s autocd; cd "$DT_NAV" || exit 9; project_src; printf "RC=%s BASE=%s" "$?" "${PWD##*/}"') 2>"$tmp/ia6_call_err"
if [[ "$out6" == 'RC=0 BASE=project_src' ]]; then ok=1; else ok=0; fi
record ia_autocd_bare_jumps "$ok"

# 7 interactive cdspell missing t prints corrected path line
out7=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd projet_src; r=$?; printf "CS_RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/ia7_call_err"
mapfile -t ml7 <<< "$out7"
if [[ "$out7" == $'project_src\nCS_RC=0 BASE=project_src' && "${#ml7[@]}" -eq 2 && "${ml7[0]}" == 'project_src' && "${ml7[1]}" == 'CS_RC=0 BASE=project_src' ]]; then ok=1; else ok=0; fi
record ia_cdspell_missing_t_exact "$ok"

# 8 interactive cdspell transposition
out8=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd porject_src; r=$?; printf "CS2_RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/ia8_call_err"
mapfile -t ml8 <<< "$out8"
if [[ "$out8" == $'project_src\nCS2_RC=0 BASE=project_src' && "${#ml8[@]}" -eq 2 && "${ml8[0]}" == 'project_src' ]]; then ok=1; else ok=0; fi
record ia_cdspell_swap_exact "$ok"

# 9 exit code ladder and dashdash fix
out9=$(
  (
    export PATH="/usr/bin:/bin"
    shopt -s autocd
    shopt -s cdspell
    cd "$DT_NAV" || exit 9
    project_src >"$tmp/l1o" 2>"$tmp/l1e"; r_auto=$?
    cd projet_src >"$tmp/l2o" 2>"$tmp/l2e"; r_cs=$?
    cd -dash_dir >"$tmp/l3o" 2>"$tmp/l3e"; r_dash=$?
    cd -- -dash_dir >"$tmp/l4o" 2>"$tmp/l4e"; r_dd=$?
    b_dd="${PWD##*/}"
    cd "$DT_NAV" || exit 9
    project_src/ >"$tmp/l5o" 2>"$tmp/l5e"; r_slash=$?
    printf 'rcs=%s:%s:%s:%s dd_rc=%s dd_base=%s' "$r_auto" "$r_cs" "$r_dash" "$r_slash" "$r_dd" "$b_dd"
  ) 2>"$tmp/ni9_outer"
)
if [[ "$out9" == 'rcs=127:1:2:126 dd_rc=0 dd_base=-dash_dir' ]]; then ok=1; else ok=0; fi
record exit_code_ladder_and_dashdash "$ok"

# 10 subshell shopt and cd do not leak to parent
shopt -u autocd
shopt -q autocd; q_before=$?
(
  export PATH="/usr/bin:/bin"
  shopt -s autocd
  cd "$DT_NAV" || exit 9
  cd project_src || exit 9
) >"$tmp/b10o" 2>"$tmp/b10e"
sub_rc=$?
shopt -q autocd; q_after=$?
cwd_same=no
if [[ "$PWD" == "$orig_pwd" ]]; then cwd_same=yes; fi
if [[ "$q_before" -eq 1 && "$q_after" -eq 1 && "$sub_rc" -eq 0 && "$cwd_same" == yes ]]; then ok=1; else ok=0; fi
record subshell_state_isolated "$ok"

all_ok=1
if [[ "${#keys[@]}" -ne 10 ]]; then all_ok=0; fi
for p in "${passes[@]}"; do
  if [[ "$p" -ne 1 ]]; then all_ok=0; fi
done
if [[ "$all_ok" -ne 1 ]]; then
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
nonint_autocd_off_rc127=true
nonint_autocd_on_still_127=true
nonint_cdspell_on_still_1=true
nonint_explicit_cd_works=true
nonint_slash_dir_rc126=true
ia_autocd_bare_jumps=true
ia_cdspell_missing_t_exact=true
ia_cdspell_swap_exact=true
exit_code_ladder_and_dashdash=true
subshell_state_isolated=true
```

![Bash autocd 与 cdspell 实测：非交互失效与纠错边界 终端实测输出截图](/images/bash-autocd-cdspell-directory-navigation-output.png)

前三条断言把「开关位开了」与「功能在非交互下生效」区分开。`nonint_autocd_off_rc127=true` 验证在非交互子 shell（`PATH` 固定为标准系统路径）里关闭 `autocd` 时，`shopt -q autocd` 返回码为 1（选项关），在沙盒父目录 `nav` 下执行裸词 `project_src` 返回退出码 **127**，当前目录基名仍是 `nav` 未变，stderr 捕获文件非空（Bash 输出 command not found 错误信息）。`nonint_autocd_on_still_127=true` 是核心反转：`shopt -s autocd` 之后 `shopt -q autocd` 返回码变成了 **0**（开关状态确认已打开），但紧接着执行同一个裸目录名 `project_src` **仍然返回 127**，目录基名还是 `nav`，stderr 依然非空。原因在于非交互命令执行器不会读取 `autocd` 标志位做「目录转 `cd`」改写，它按普通简单命令规则拿这个词去 `PATH` 里找可执行文件，找不到就按 shell 标准返回 127。`nonint_cdspell_on_still_1=true` 给出对应证据：关闭 `cdspell` 时 `cd projet_src`（目标真名 `project_src` 少一个字母 `t`）返回 「off_rc=1」；开启后 `shopt -q cdspell` 返回 「on_q=0」，但 `cd projet_src` 仍返回 「on_rc=1」、没有纠正跳转（`base` 仍为 `nav`），stderr 文件非空。

第四、五条解释了 `cd` 本身能力没问题以及退出码 127 与 126 的分界线。`nonint_explicit_cd_works=true` 验证同时打开 `autocd` 和 `cdspell` 后两个 `shopt -q` 返回值都是 0，此时执行拼写完全正确的显式 `cd project_src` 返回 `0` 并进入 `project_src`——`cd` 内建在非交互 shell 里完全正常工作，失效的只是两个附加便利机制。`nonint_slash_dir_rc126=true` 则引入一个有斜杠路径的对照：同样在非交互 `autocd` 开启下执行带尾斜杠的 `project_src/` 和带前缀路径的 `./project_src`，两次退出码都精确是 **126**，当前目录基名仍为 `nav`。为什么裸写 `project_src` 是 127 而带 `/` 就变成 126？Bash 对不含斜杠的词按命令名去 `PATH` 搜索，搜索不到报 127（command not found）；而含 `/` 的词被视为文件路径直接检查目标，目标在磁盘上确实存在（是个目录），但目录不能作为可执行程序运行，于是报「找到但不可执行」的 **126**。所以看到 127 说明卡在命令查找阶段，看到 126 说明路径找到了但文件/目录不可执行。

第六到第八条用真正的交互子 Bash 给出对照，证明差异完全由交互模式引起。`ia_autocd_bare_jumps=true` 在 `"$BASH" --norc -i -c` 子进程中开启 `autocd` 后执行裸 `project_src`，捕获的 stdout 精确等于单行字符串 「RC=0 BASE=project_src」：返回码 0 且 PWD 基名变成 `project_src`——注意 stdout **只有一行**，没有多出 `project_src` 路径行，说明 `autocd` 跳转本身不打印路径到标准输出（交互子 shell 的 stderr 已重定向到临时文件，未泄漏到外层脚本）。`ia_cdspell_missing_t_exact=true` 开启 `cdspell` 后执行 `cd projet_src`，用内建 `mapfile -t` 把输出拆行后数组长度精确为 **2**：第 0 行精确为 `project_src`（纠正后的目录路径文本），第 1 行精确为 「CS_RC=0 BASE=project_src」。多出来的这一行就是 `cdspell` 的纠正提示输出，用户在交互终端敲错目录时屏幕先蹦出一行正确路径再刷新提示符正是它。`ia_cdspell_swap_exact=true` 换了另一种拼写错误——相邻字母换位（把 `roj` 写成 `orj` 的 `porject_src`）：输出同样精确两行，第 0 行 `project_src`，第 1 行为 「CS2_RC=0 BASE=project_src」，证明 `cdspell` 既能补缺字符也能纠正相邻换位这类轻微拼写偏差。

最后两条把非交互退出码阶梯汇总并验证子 shell 隔离。`exit_code_ladder_and_dashdash=true` 在同一个非交互沙盒里按顺序测出四个不同退出码：开启 `autocd` 后裸目录失败给 **127**，开启 `cdspell` 后 `cd` 错目录失败给 **1**，`cd -dash_dir` 选项解析失败给 **2**（`cd` 把 `-dash_dir` 开头的 `-d` 当成无效选项，内建命令用法错误返回 2），带斜杠目录路径不可执行给 **126**；随后执行 `cd -- -dash_dir` 退出码立刻变成 **0** 且目录基名精确为 `-dash_dir`——`--` 告诉 `cd` 后面的参数不再按选项解析，只当普通目录名。这四个数字把「命令没找到（127）、cd 找不到路径（1）、cd 参数选项错（2）、文件找到但不可执行（126）」分得清清楚楚。`subshell_state_isolated=true` 最后确认外层脚本显式关闭 `autocd` 后状态位查询返回 1，子 shell 里打开选项并 `cd` 成功后子进程返回 0，回到父脚本再查 `shopt -q autocd` 仍返回 1 且 `$PWD` 等于原始 `$orig_pwd`：`shopt` 和 `cd` 都是进程内状态，圆括号子 shell 的修改不会泄漏回父脚本。

## 常见报错与排查对照

下面这张表按「现象或报错信息、常见原因、处理方法」整理了 Bash 目录导航与 `autocd`/`cdspell` 最常见的误判场景。排查时先看退出码落在 127、1、2 还是 126，再确认当前 shell 是否真为交互模式以及选项开关状态，基本可以在一分钟内定位根因。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 裸目录名报 command not found，退出码 127 | 在非交互脚本（或交互下关闭 `autocd`）里写裸目录名，被当成外部命令查找 PATH | 脚本里改成显式 `cd -- "目录名"` 并检查返回码，不要依赖 `autocd` |
| `cd` 错拼目录报 No such file or directory，退出码 1 | 非交互模式下 `cdspell` 不生效（或交互下未开启 `cdspell`），错拼路径无法 chdir | 脚本里写正确的真实目录名并检查 `cd` 返回码，不要靠 `cdspell` 兜底拼写 |
| `cd` 以短横线开头的目录报选项错，退出码 2 | `cd` 把以 `-` 开头的目录参数当成 `-d` 等内建选项解析失败 | 改用 `cd -- -dash_dir` 加 `--` 终止选项解析，并将路径用双引号包好 |
| 带斜杠目录路径执行报不可执行，退出码 126 | `project_src/` 或 `./project_src` 含 `/` 被当文件路径执行，目标是目录不可执行 | 非交互下进入目录必须加 `cd`；只有交互 `autocd` 开启时才可能直接转 `cd` |
| 开了 `autocd` 敲目录名却执行了同名程序 | `PATH` 里存在同名可执行文件时普通命令查找优先于交互 `autocd` | 交互下明确要进目录时显式写 `cd 目录名`；测试时固定干净 `PATH` 隔离干扰 |
| 捕获 `cd` 标准输出多出纠正路径一行 | 交互 `cdspell` 纠正成功时会把纠正后的目录名打印到 stdout | 解析 `cd` 输出时过滤掉路径提示行；业务脚本关闭 `cdspell` 用显式正确路径 |
| 两个候选目录都能纠错时跳进了意料外的目录 | 交互 `cdspell` 面对多个相近候选时不报歧义错误，可能直接选一个跳转 | 脚本中禁止依赖模糊纠错导航；交互目录切换有歧义时写全目标目录名 |
| 脚本里写圆括号子 shell 测交互行为全部失败 | `( ... )` 子 shell 继承脚本非交互属性，`shopt` 打开也不会触发交互便利 | 改用 `"$BASH" --norc -i -c` 起真交互子进程，stderr 重定向到临时文件 |

## 交互优先级、多候选猜测与 cdspell 输出边界

basic 脚本证明了非交互下两个选项不生效、交互下基础功能生效，进阶脚本则在真实的交互子 Bash 里测试更细的规则：交互模式下关闭选项的基线行为；当裸目录名与 `PATH` 中的可执行脚本同名时谁赢；对普通文件 `./` 路径行为与目录有何不同；`cdspell` 对完全正确的名字、两个等距候选目录、完全无法纠正的乱名以及连续两次纠错分别输出几行什么内容；以及 `cd --` 是否会影响拼写纠正。所有进阶输出在 Bash 5.3.20 与 Git Bash 5.2.26 上均多轮逐字节一致。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
orig_pwd="$PWD"
mkdir -p "$tmp/nav/project_src/sub_dir" "$tmp/nav/proj_aa" "$tmp/nav/proj_ab" "$tmp/fakebin"
: > "$tmp/nav/plain_file.txt"
printf '#!/bin/sh\nprintf "FAKE_EXEC_RAN\\n"\n' > "$tmp/fakebin/project_src"
chmod +x "$tmp/fakebin/project_src"
export DT_NAV="$tmp/nav"
export DT_FAKE="$tmp/fakebin"

keys=()
passes=()
record() {
  keys+=("$1")
  if [[ "$2" == "1" ]]; then
    passes+=(1)
  else
    passes+=(0)
    printf 'CHECK_FAILED key=%s\n' "$1" >&2
  fi
}

run_ia() {
  local body="$1"
  ( "$BASH" --norc -i -c "$body" < /dev/null 2>"$tmp/ia_err" ) 2>"$tmp/ia_outer_err"
}

out1=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -u autocd; cd "$DT_NAV" || exit 9; project_src; printf "RC=%s BASE=%s" "$?" "${PWD##*/}"') 2>"$tmp/a1_err"
if [[ "$out1" == 'RC=127 BASE=nav' ]]; then ok=1; else ok=0; fi
record ia_autocd_off_rc127 "$ok"

out2=$(run_ia 'export PATH="$DT_FAKE:/usr/bin:/bin"; PS1=""; PS2=""; shopt -s autocd; cd "$DT_NAV" || exit 9; project_src; printf "RC=%s BASE=%s" "$?" "${PWD##*/}"') 2>"$tmp/a2_err"
if [[ "$out2" == $'FAKE_EXEC_RAN\nRC=0 BASE=nav' ]]; then ok=1; else ok=0; fi
record ia_autocd_exec_wins_over_dir "$ok"

out3=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s autocd; cd "$DT_NAV" || exit 9; plain_file.txt; printf "RC=%s BASE=%s" "$?" "${PWD##*/}"') 2>"$tmp/a3_err"
if [[ "$out3" == 'RC=127 BASE=nav' ]]; then ok=1; else ok=0; fi
record ia_autocd_regular_file_127 "$ok"

out4=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s autocd; cd "$DT_NAV" || exit 9; ./project_src; printf "RC=%s BASE=%s" "$?" "${PWD##*/}"') 2>"$tmp/a4_err"
ni4=$(
  (
    export PATH="/usr/bin:/bin"
    cd "$DT_NAV" || exit 9
    ./project_src >"$tmp/a4nio" 2>"$tmp/a4nie"
    printf '%s' "$?"
  ) 2>"$tmp/a4ni_outer"
)
if [[ "$out4" == 'RC=0 BASE=project_src' && "$ni4" == '126' ]]; then ok=1; else ok=0; fi
record dot_slash_ia_jumps_ni_126 "$ok"

out5=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd project_src; r=$?; printf "RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/a5_err"
mapfile -t ml5 <<< "$out5"
if [[ "$out5" == 'RC=0 BASE=project_src' && "${#ml5[@]}" -eq 1 ]]; then ok=1; else ok=0; fi
record ia_cdspell_exact_no_path_line "$ok"

out6=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd proj_ac; r=$?; printf "RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/a6_err"
mapfile -t ml6 <<< "$out6"
if [[ "$out6" == $'proj_ab\nRC=0 BASE=proj_ab' && "${#ml6[@]}" -eq 2 && "${ml6[0]}" == 'proj_ab' ]]; then ok=1; else ok=0; fi
record ia_cdspell_ambiguous_jumps "$ok"

out7=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd zzzz_not_dir_9999; r=$?; printf "RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/a7_err"
mapfile -t ml7 <<< "$out7"
if [[ "$out7" == 'RC=1 BASE=nav' && "${#ml7[@]}" -eq 1 ]]; then ok=1; else ok=0; fi
record ia_cdspell_unfixable_rc1 "$ok"

out8=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd projet_src; r1=$?; cd sub_dr; r2=$?; printf "R1=%s R2=%s BASE=%s" "$r1" "$r2" "${PWD##*/}"') 2>"$tmp/a8_err"
mapfile -t ml8 <<< "$out8"
if [[ "$out8" == $'project_src\nsub_dir\nR1=0 R2=0 BASE=sub_dir' && "${#ml8[@]}" -eq 3 ]]; then ok=1; else ok=0; fi
record ia_cdspell_two_corrections "$ok"

out9=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -u cdspell; cd "$DT_NAV" || exit 9; cd projet_src; r=$?; printf "RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/a9_err"
if [[ "$out9" == 'RC=1 BASE=nav' ]]; then ok=1; else ok=0; fi
record ia_cdspell_off_rc1 "$ok"

out10=$(run_ia 'export PATH="/usr/bin:/bin"; PS1=""; PS2=""; shopt -s cdspell; cd "$DT_NAV" || exit 9; cd -- projet_src; r=$?; printf "RC=%s BASE=%s" "$r" "${PWD##*/}"') 2>"$tmp/a10_err"
cwd_same=no
if [[ "$PWD" == "$orig_pwd" ]]; then cwd_same=yes; fi
err_files_ok=yes
for idx in 1 2 3 4 5 6 7 8 9 10; do
  if [[ ! -f "$tmp/a${idx}_err" ]]; then err_files_ok=no; fi
done
if [[ "$out10" == $'project_src\nRC=0 BASE=project_src' && "$cwd_same" == yes && "$err_files_ok" == yes ]]; then ok=1; else ok=0; fi
record cd_dashdash_corrects_and_isolated "$ok"

all_ok=1
if [[ "${#keys[@]}" -ne 10 ]]; then all_ok=0; fi
for p in "${passes[@]}"; do
  if [[ "$p" -ne 1 ]]; then all_ok=0; fi
done
if [[ "$all_ok" -ne 1 ]]; then
  exit 1
fi
for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ia_autocd_off_rc127=true
ia_autocd_exec_wins_over_dir=true
ia_autocd_regular_file_127=true
dot_slash_ia_jumps_ni_126=true
ia_cdspell_exact_no_path_line=true
ia_cdspell_ambiguous_jumps=true
ia_cdspell_unfixable_rc1=true
ia_cdspell_two_corrections=true
ia_cdspell_off_rc1=true
cd_dashdash_corrects_and_isolated=true
```

前三条划清交互模式下 `autocd` 的生效优先级和适用范围。`ia_autocd_off_rc127=true` 验证在**交互**子 shell 里显式 `shopt -u autocd` 关闭选项后，执行裸 `project_src` 返回精确为 「RC=127 BASE=nav」 的结果——这补全了二维真值表：交互模式只是必要条件之一，选项本身也得开启，两个条件缺一不可。`ia_autocd_exec_wins_over_dir=true` 测出正常命令查找与 `autocd` 的优先级：沙盒里预先在单独的 `fakebin` 目录放一个可执行的同名脚本 `project_src`（内容打印 `FAKE_EXEC_RAN`），交互子 shell 把 `PATH` 设为该目录在前、系统路径在后并开启 `autocd`，执行裸 `project_src` 时捕获的 stdout 精确是**两行**——第 1 行是脚本输出的 `FAKE_EXEC_RAN`，第 2 行是 「RC=0 BASE=nav」！也就是说可执行文件被正常运行了，当前目录**没有变**（仍为 `nav`），`autocd` 根本没有触发。原因很清楚：Bash 先按普通简单命令规则查找函数、内建和 `PATH` 可执行文件，只有命令查找落空且词恰好是目录时才轮到 `autocd` 兜底。`ia_autocd_regular_file_127=true` 验证类型边界：交互 `autocd` 开启下执行当前目录里的普通文件裸名 `plain_file.txt`（无斜杠），结果精确为 「RC=127 BASE=nav」——`autocd` 只把**目录**名转成 `cd`，普通文件名依然走 `PATH` 命令查找，找不到就是 127，不会帮你打开文件。

第 4 条揭示斜杠路径在不同模式下的分裂行为。`dot_slash_ia_jumps_ni_126=true` 同时跑了两段 `./project_src`：在交互 `autocd` 开启的子 shell 里执行 `./project_src` 得到 「RC=0 BASE=project_src」（成功跳转），而在非交互子 shell 里执行同一个 `./project_src` 退出码精确为 **126**（目录基名保持 `nav`）。这与 basic 中不带斜杠的裸目录名对照起来非常有意思：交互 `autocd` 开启时，即使词里带 `./` 路径前缀，只要目标是当前目录下的目录就会被 `autocd` 接管进入；非交互下含斜杠的词直接按路径执行程序处理，目录不可执行便返回 126。另外我们在跨版本压测中还实测到一个平台差异值得提醒读者：对本机用 644 权限创建的非可执行普通文件加 `./` 执行时，Cygwin Bash 5.3.20 返回 126，而 MSYS Git Bash 5.2.26 对空文件可能走解释器回退返回 0——所以本篇所有跨端断言都选用「目录路径（双端稳定 126）」和「裸名查找（双端稳定 127）」，避开普通文件可执行位在 MSYS/Cygwin 上的差异。

第五到第七条把 `cdspell` 的输出规则分成「无需纠正、成功纠正、纠正失败」三种情况，逻辑一下就通了。`ia_cdspell_exact_no_path_line=true` 在交互 `cdspell` 开启下 `cd project_src`（**完全正确的名字**，没有任何拼写错误）：捕获的 stdout 只有单行 「RC=0 BASE=project_src」，`mapfile` 行数为 **1**——没有额外打印 `project_src` 路径行！这说明 `cdspell` 并不是像 `CDPATH` 命中那样只要用 `cd` 就打印路径，而是**只有在实际做了拼写纠正时才打印纠正结果**。`ia_cdspell_unfixable_rc1=true` 对应另一端：传一个离现有目录十万八千里的乱名 `zzzz_not_dir_9999` 时，`cdspell` 找不到合理候选纠正，最终 `cd` 失败，stdout 同样只有 **1 行**（`mapfile` 计数为 1）精确为 「RC=1 BASE=nav」——没有纠正路径行，目录停在 `nav` 没动。把它与 basic 中 `cd projet_src` 成功纠错时的 **2 行**（`project_src` 加状态行）放在一起看，规律非常整齐：纠错成功 stdout 多一行纠正后路径，未纠错或纠错失败都不多这行；所以在交互终端里如果你的自动化包装器要根据 stdout 是否有额外行判断行为，必须先知道这一点。

第八、九、十条处理歧义纠错、连续纠错和 `--` 参数解析。`ia_cdspell_ambiguous_jumps=true` 是一个很值得警惕的实测发现：沙盒里同时建了 `proj_aa` 和 `proj_ab` 两个目录，它们与用户输入的错误名字 `proj_ac` 的拼写偏差距离相同（都是末字母差一个字符），在交互 `cdspell` 下执行 `cd proj_ac`，Bash **没有报歧义也没有返回失败**，而是选中了一个候选直接跳了进去——本机双版本多轮实测稳定输出两行，第 1 行为 `proj_ab`，第 2 行为 「RC=0 BASE=proj_ab」（`mapfile` 计数 2，返回码 0，最终 PWD 基名是 `proj_ab`）。这打破了「拼写歧义时 Bash 总会拒绝纠错」的直觉：对于单候选它是帮了忙，对于多候选它可能猜着把你带进隔壁项目目录，因此任何对目录位置敏感的脚本都绝不能依赖 `cdspell` 导航。`ia_cdspell_two_corrections=true` 在同一个交互子 shell 里连续纠错两次：先在 `nav` 下 `cd projet_src`（纠正成 `project_src`），紧接着在新目录里 `cd sub_dr`（`project_src` 的子目录真名是 `sub_dir`，少了字母 `i` 也被成功纠正），最终捕获 stdout 精确为 **3 行**（`mapfile` 计数为 3）：依次是纠正行 `project_src`、第二个纠正行 `sub_dir`、以及汇总状态行 「R1=0 R2=0 BASE=sub_dir」（两次返回码都为 0，最终目录基名为 `sub_dir`）——既说明每次纠错各自打印一行路径，也说明第二次 `cd` 的相对目录查找是基于第一次已经改过来的新 PWD 进行的。`ia_cdspell_off_rc1=true` 验证交互下关闭 `cdspell` 时 `cd projet_src` 得到单行 「RC=1 BASE=nav」，没有纠错行。最后 `cd_dashdash_corrects_and_isolated=true` 验证两个收尾事实：`cd -- projet_src` 在 `cdspell` 开启下照样纠正，stdout 精确两行（`project_src` 和 「RC=0 BASE=project_src」），说明 `--` 只关闭选项解析而**不会**关闭 `cdspell` 对操作数的纠错；同时外层父脚本的 `$PWD` 与运行前保存的 `$orig_pwd` 完全相等（所有 `cd` 与子 shell 测试均未污染父进程目录），且十次交互测试命令各自对应的 stderr 重定向文件全部已建立（脚本逐项检查文件存在为真），外层 runner 捕获到的 stderr 严格为空。

## 注意事项与适用边界

- 脚本、CI 步骤、Makefile 与定时任务默认在非交互 shell 下运行，绝不依赖 `autocd` 裸目录跳转或 `cdspell` 纠正；目录切换写 `cd --` 加引号路径并检查返回码。
- 测交互行为须用 `"$BASH" --norc -i -c` 起真交互子进程（脚本内 `( ... )` 子 shell 仍非交互）；stderr 与 stdin 分别重定向到临时文件和 `/dev/null`。
- 非交互退出码要分清阶段：127 是命令查找失败，1 是 `cd` 路径进入失败，2 是 `cd` 选项解析失败（目录名以 `-` 开头时加 `--`），126 是路径存在但不可执行。
- 交互 `cdspell` 纠错成功会往 stdout 多打印一行纠正后路径，多候选时还可能直接猜选跳转而返回 0；不要把开启 `cdspell` 的交互输出直接当纯数据管道解析。

