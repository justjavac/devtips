---
title: Bash CDPATH 与目录栈实测：pushd、dirs 旋转边界
slug: bash-cdpath-pushd-popd-dirs-stack-rotation
summary: 实测 CDPATH 查找回显、pushd -n 插入位置、目录栈旋转与空栈 popd 报错差异。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-15'
publishedAt: '2026-09-15'
tags:
- bash
- shell
- pushd
- cdpath
---

Bash 的 CDPATH 搜索路径和内建目录栈 pushd、popd、dirs 在脚本里能省去反复拼路径的麻烦，但 CDPATH 带来的额外回显、pushd -n 的真实插入位置与空栈返回码在非交互脚本里全是暗坑。

先厘清本篇的运行环境：所有结论都在本机 Windows 上的两套 MSYS Bash 里交叉实测过——runner 默认调起的 Bash 5.3.20 与主流程测代码块用的 Git Bash 5.2.26（C 盘 Program Files 下 Git 目录里的 bash.exe），两套二进制跑同一脚本得到的输出行和退出码逐字节一致。注意 Bash 的 pushd、popd 和 cmd.exe 的同名命令虽然名字一样，目录栈却是 Bash 自己的内部栈，和 cmd 完全不是一回事；尤其空栈或只剩栈底一项时，cmd.exe 实测不往输出流写报错文本，而 Bash 会明确以退出码 1 失败并往 stderr 写英文错误消息。先看 CDPATH：很多人以为只有进入找不到的目录才会去 CDPATH 里找，实际上当当前目录下确实存在同名子目录 sub、同时 CDPATH 列表里的某个目录下也有 sub 时，实测 CDPATH 里的条目优先于当前目录——设置 CDPATH 为两个测试目录拼接后执行 cd sub，shell 直接跳进了第一个 CDPATH 目录下的 sub，而不是当前目录下的 sub。更关键的是 cd 的副作用：只要 cd 是通过 CDPATH 列表项找到目标的，它会往标准输出多打印一行目标目录的绝对路径（子 shell 里先 cd sub 再 pwd 会看到两行路径，且最后一行才是真实 pwd），而平时普通 cd 成功是不打印任何东西的。这直接导致把 cd 放进命令替换或管道里写自动化脚本时，标准输出凭空多出一行把解析逻辑搞乱。反过来，有几种写法可以让它回到当前目录并完全静默：用临时环境变量前缀 CDPATH= cd sub（只在这一个命令里临时把 CDPATH 置空，执行完当前 shell 的 CDPATH 变量依然保留原值不变），或者写带显式斜杠的 cd ./sub（跳过 CDPATH 查找，同样零标准输出），或者让 CDPATH 列表里包含空元素（如以冒号开头的 CDPATH 字符串，空元素等价于当前目录点号，实测也不触发路径打印）。找不到目录时 cd 返回非零退出码、标准输出为空、错误信息全部写到 stderr。

再看目录栈结构，最容易理解错的是「栈顶」和「当前目录」的关系。先用 dirs -c 清空栈，在 HOME 指向测试目录的隔离环境里依次 pushd 进 a 和 b（用绝对路径，避免进 a 之后再用相对 b 找不到目录）：此时当前 PWD 是 b，dirs -p -l 逐行列出的完整路径从上到下依次是 b、a、起始 HOME 共三项。观察索引进制就会发现：索引 0 那一项永远是当前 PWD，栈底最后一项保留着最初所在目录——Bash 的目录栈不是一个脱离当前工作目录的外部记事本，它的栈顶直接映射当前工作位置。另外几条输出格式细节也很实用：不带选项的 dirs 会把位于 HOME 下的路径缩写为波浪号形式（例如直接得到 ~ 或 ~/a 这样带波浪号的一行），而 dirs -l 打印不带波浪号的完整绝对路径，但默认把所有路径挤在同一行里用空格分隔；想要一行一个路径方便读进数组（例如用 mapfile 读入），要组合 dirs -p -l（-p 表示每行一个，-l 表示完整路径），dirs -v -l 则额外在每行前面带上从 0 开始的数字索引。真正最反直觉的是 pushd -n（推栈但不切换目录选项）的实测位置：在一个从栈顶到底为 b、a、HOME 的栈上执行 pushd -n 把外部目录 d2 压栈，当前 PWD 确实还留在 b，但 dirs 列出的顺序并不是很多人以为的「d2、b、a、HOME」，而是 b、d2、a、HOME——新目录被插到了索引 1，也就是当前目录项的正下方！这样「索引 0 恒等于 PWD」的不变量在 pushd -n 后依然成立；它直接决定了下一步操作的结果：紧接着执行普通 popd 会弹掉索引 0 的 b，并把当前目录切进刚刚插入的 d2，而不是回到 a。

旋转与弹出参数也有一套精确可数的几何规则，用四个名字互不相同的目录搭出栈顶到栈底依次为 d、c、b、a（当前目录 d）的干净栈实测，全部规律一目了然。pushd 带数字参数做的是循环旋转并切到新栈顶：加号形式从栈顶往下数，pushd +1 把索引 1 的 c 提到栈顶并左旋一位，栈变成 c、b、a、d（PWD 变为 c）；pushd +2 把 b 提到顶得到 b、a、d、c。减号形式从栈底倒数（且 -0 指最栈底那一项），pushd -0 把栈底的 a 提到顶，得到 a、d、c、b；pushd -1 把倒数第二项 b 提到顶，得到 b、a、d、c——概括成一句话，pushd -N 等价于向右循环旋转 N 加 1 位（在 4 项栈上 -3 恰好转满一圈回到原样）。popd 的数字参数语义则和 pushd 的「旋转+切换」完全不同：popd 是「移除指定位置那一项」，只有移除栈顶项时才会连带切换目录，移除其他位置时 PWD 纹丝不动！实测 popd +1 移除索引 1 的 c 后栈变 d、b、a 而 PWD 还是 d；popd -0 移除栈底 a 后栈变 d、c、b 而 PWD 仍是 d；不带数字的 popd -n（不切换目录标志）在本机实测移除的也是索引 1（PWD 下方紧邻项），栈变 d、b、a 且 PWD 不变，而 pushd -n 和 popd -n 只要不加输出重定向照样会往 stdout 打印目录栈。无参 pushd 在非空栈上是交换栈顶两项并切到新栈顶（b、a、HOME 执行后变成 a、b、HOME 且 PWD 为 a），但如果栈里只剩栈底一项（dirs -c 之后），无参 pushd 返回码是 1，stderr 报错是 no other directory，和 popd 在同样只剩一项时报的 directory stack empty 根本不是同一句话！空栈（ dirs -c 后的单条栈 ）执行 popd 在子 shell 里返回码也是 1、stdout 为 0 字节、stderr 含 popd: directory stack empty。此外子 shell 括号里的 pushd 与 cd 完全不会泄漏到父 shell，dirs -c 只清栈不改当前 PWD 且不打印任何输出，cd - 切回 OLD_PWD 时也会向 stdout 打印一行目标路径并同步更新 OLDPWD 变量。

## 操作与核心参数

下面这段核心 Bash 脚本在 mktemp -d 创建的一次性目录里构造测试子目录并导出独立 HOME，通过 trap 在退出时先切回原工作目录再删除临时目录。脚本分四组子 shell 演示：CDPATH 优先命中与 stdout 回显行数、临时置空前缀跳回当前目录子目录且不破坏外层 CDPATH、连续 pushd 后的栈顺序与 pushd -n 插入位置，以及无参 pushd 交换栈顶两项的结果。

后半段用四个不同名字的目录搭出干净栈演示 pushd +1 的左旋结果，最后在子 shell 里对只有栈底一项的目录栈执行 popd，捕获它的非零返回码并检查 stderr 是否包含预期英文错误短语。所有打印出来的栈序列都只输出 a、b、c、d 等短目录名（不含随机临时路径），在 Bash 5.2.26 与 5.3.20 上多轮运行输出逐字节一致。

```bash
#!/usr/bin/env bash
ORIG_PWD="$PWD"
TMPD="$(mktemp -d)"
trap 'cd "$ORIG_PWD" 2>/dev/null || cd /; rm -rf "$TMPD"' EXIT
mkdir -p "$TMPD/d1/sub" "$TMPD/sub" "$TMPD/home/a" "$TMPD/home/b" "$TMPD/home/c" "$TMPD/home/d" "$TMPD/d2"

stack_names() { dirs -p -l | while IFS= read -r p; do basename "$p"; done | tr '\n' ' ' | sed 's/ $//'; }

(
    cd "$TMPD" || exit 1
    CDPATH="$TMPD/d1:$TMPD/d2"
    cd sub >"$TMPD/cd_o" 2>"$TMPD/cd_e"
    where="other"; [[ "$PWD" == "$TMPD/d1/sub" ]] && where="d1/sub"
    echo "cdpath cd sub -> $where, cd stdout lines=$(wc -l <"$TMPD/cd_o")"
    cd "$TMPD" || exit 1
    CDPATH= cd sub >"$TMPD/cd_o2" 2>"$TMPD/cd_e2"
    [[ "$PWD" == "$TMPD/sub" ]] && same_sub=1 || same_sub=0
    [[ "$CDPATH" == "$TMPD/d1:$TMPD/d2" ]] && kept=yes || kept=no
    echo "CDPATH= cd sub -> in current sub=$same_sub, stdout bytes=$(wc -c <"$TMPD/cd_o2"), CDPATH kept=$kept"
)
(
    cd "$TMPD/home" || exit 1
    dirs -c; pushd "$TMPD/home/a" >/dev/null; pushd "$TMPD/home/b" >/dev/null
    echo "stack after push a,b (top->bottom): $(stack_names)"
    pushd -n "$TMPD/d2" >/dev/null
    [[ "$PWD" == "$TMPD/home/b" ]] && keep_b=yes || keep_b=no
    echo "pushd -n d2: PWD still b=$keep_b, stack=$(stack_names)"
    pushd >/dev/null
    echo "after no-arg pushd swap: PWD=$(basename "$PWD"), stack=$(stack_names)"
)
(
    cd "$TMPD/home/a" || exit 1
    dirs -c
    pushd "$TMPD/home/b" >/dev/null
    pushd "$TMPD/home/c" >/dev/null
    pushd "$TMPD/home/d" >/dev/null
    pushd +1 >/dev/null
    echo "pushd +1 -> PWD=$(basename "$PWD"), stack=$(stack_names)"
)
(
    cd "$TMPD/home"; dirs -c
    ( popd ) >"$TMPD/pe_o" 2>"$TMPD/pe_e"
    rc=$?
    has_msg=0; grep -q 'directory stack empty' "$TMPD/pe_e" && has_msg=1
    echo "empty popd rc=$rc has_dir_stack_empty_msg=$has_msg"
)
echo 'demo finished cleanly'
```

| 本机实测栈、PWD 与输出行为 | 参数作用与执行语义 | 本机实测栈、PWD 与输出行为 |
|---|---|---|
| CDPATH 环境变量候选目录搜索列表参数 | 冒号分隔的候选目录字符串供相对路径优先查找 | 优先命中 CDPATH 中的子目录且 cd 向 stdout 多打印一行绝对目标路径 |
| 单命令 CDPATH 临时置空的环境前缀 | 仅在单条 cd 命令执行期间把 CDPATH 视为空字符串 | 直接进当前目录的子目录且 stdout 零字节，事后 shell 变量不被清空 |
| pushd 目录路径参数与不带参数调用方式 | 压栈并切换目录；无参时交换栈顶前两项位置 | 无参交换时 PWD 切到原第二项；仅一项时报 no other directory 且返回码 1 |
| pushd 命令加 -n 只动栈不切换选项 | 只调整目录栈结构而不改变当前工作目录位置 | 把新目录插到索引 1 而非索引 0，PWD 不变且索引 0 仍等于 PWD |
| pushd 命令的正负号数字位置索引参数说明 | 按指定索引位置循环旋转目录栈并切到新栈顶 | 加 N 左旋 N 位，减 N 把倒数第 N 加 1 项提到顶（减 0 提栈底项） |
| popd 命令及其 -n 选项与位置参数用法 | 从栈里移除指定位置的项并按需决定是否切目录 | 默认弹索引 0 并切到新栈顶；带位置参数或 -n 时移除项保留 PWD 不变 |
| dirs 命令显示格式化与 -c 清栈选项 | 按格式查看目录栈内容或用 -c 清空历史栈项 | 默认对 HOME 用波浪号缩写，-l 完整路径单行，-p -l 逐行，-c 只留 PWD |

## 多仓库批量巡检脚本的路径导航防坑实战

设想你在 Windows 的 Git Bash 环境里写一个批量巡检脚本：脚本从工作区根目录出发，要依次进入十几个仓库子目录执行只读检查，再回到原目录汇总结果。很多人的第一直觉是在循环里写 cd 到子目录、跑完再 cd .. 退回来，但一旦中间某步嵌套调用提前 return 或子目录层级算错，循环跑完后就不知道漂到哪一层目录去了；还有些人习惯先 export 一个 CDPATH 方便手敲短目录名，结果脚本里的 cd 突然往标准输出里多吐了一行绝对路径，把后面解析 pwd 或采集输出的管道逻辑彻底打乱。用目录栈来组织这种脚本时，最稳的骨架是：脚本开头记录初始目录 ORIG_PWD 并用 mktemp -d 建一个独立临时目录放中间产物，设置 EXIT trap 先 cd 回初始目录再 rm -rf 临时目录（在 Windows MSYS 下必须先把工作目录移出待删目录，否则删除当前所在目录容易失败或留下残留）。每次要临时进入目标目录做事，直接用子 shell 括号把整段包起来——子 shell 里随便 pushd、popd、cd 甚至临时改 CDPATH 和 HOME，父 shell 的 PWD 和目录栈都完全不受影响，实测括号子 shell 里连跳两层目录后父 shell 的 PWD 与 dirs 输出与进入前逐字相同。

如果你更习惯在同一 shell 进程里用栈管理多个热点目录（比如交互式排查或在长时间运行的运维会话里来回切换），pushd -n 和 popd -n 这对「只动栈不挪人」的参数非常有用，但必须按它们的真实位置语义来安排。比如你现在在目录 b 干活（栈是 b、a、起始目录），希望处理完手头这批文件后下一步跳进 d2，但又不想立刻切过去——这时执行 pushd -n d2 会把 d2 塞到栈的索引 1（b 的下面），当前工作目录仍然是 b，接着干完活只需执行一次普通 popd，就会弹掉 b 并自动落到 d2。反过来，如果你脑子里把 pushd -n 理解成「把 d2 放到 dirs 的第一行」，那你在 popd 前打印 dirs 发现首行还是 b 时就会误以为 pushd -n 失败了——实际上它完全符合设计：只要没移动当前目录，索引 0 就必须等于当前 PWD。同理，popd 带位置参数（如 popd +1 删索引 1）适合用来清理栈中间积压已久的无用历史目录而不打断当前手头工作，用完后当前 PWD 保持不变。而需要换一批视角排序浏览目录时，pushd +1 或 pushd -0 会连同当前目录一起旋转切换，用之前想清楚自己是想「转当前位置」还是只想「整理栈顺序」。

写可重复运行的 CI 或自动化脚本时，空栈报错与 cd 回显这两件事必须显式处理，不能靠肉眼假设。第一，任何 popd 之前先确认栈里真的还有可弹出的历史目录——dirs -c 之后栈里并不是 0 行而是还剩 1 行（就是当前 PWD），此时 popd 会返回退出码 1 并往 stderr 打印 directory stack empty；如果代码开头开了 set -e，这一条 popd 会直接让整个脚本中途退出。稳妥做法是先判栈行数大于等于 2 再弹栈，或者把弹栈放进带错误处理的子 shell 并显式接住非零返回码。同样，无参 pushd 在一项栈上失败时 stderr 写的是 no other directory 而不是 directory stack empty，所以日志监控规则不要把两个错误文案混为一谈，统一按返回码非零加具体内置命令名分类最可靠。第二，脚本里所有非故意回显的 cd、pushd、popd 调用都加上标准输出重定向（例如导向空设备或临时文件），只有明确想展示目录变化时才保留输出；遇到依赖 CDPATH 又必须精确进当前目录子目录的地方，优先写 cd 接显式斜杠路径或单命令临时清空 CDPATH 前缀，既避开回显又保留用户原有的环境变量配置。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
ORIG_PWD="$PWD"
TMPD="$(mktemp -d)"
if [[ -z "$TMPD" || ! -d "$TMPD" ]]; then
    exit 1
fi

cleanup_all() {
    cd "$ORIG_PWD" 2>/dev/null || cd /
    if [[ -n "$TMPD" && -d "$TMPD" ]]; then
        rm -rf "$TMPD"
    fi
}
trap cleanup_all EXIT

mkdir -p "$TMPD/d1/sub" "$TMPD/d2/sub" "$TMPD/sub" "$TMPD/home/a" "$TMPD/home/b" "$TMPD/home/c" "$TMPD/home/d"
export HOME="$TMPD/home"
unset CDPATH

check_01() (
    local d="$TMPD/io/c1"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    CDPATH="$TMPD/d1:$TMPD/d2"
    cd sub >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 ]] || exit 1
    [[ "$PWD" == "$TMPD/d1/sub" ]] || exit 1
    [[ "$(wc -l <"$d/o")" -eq 1 ]] || exit 1
    [[ "$(cat "$d/o")" == "$TMPD/d1/sub" ]] || exit 1
    [[ ! -s "$d/e" ]] || exit 1
    exit 0
)

check_02() (
    local d="$TMPD/io/c2"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    CDPATH="$TMPD/d1:$TMPD/d2"
    CDPATH= cd sub >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 ]] || exit 1
    [[ "$PWD" == "$TMPD/sub" ]] || exit 1
    [[ ! -s "$d/o" ]] || exit 1
    [[ "$CDPATH" == "$TMPD/d1:$TMPD/d2" ]] || exit 1
    [[ ! -s "$d/e" ]] || exit 1
    exit 0
)

check_03() (
    local d="$TMPD/io/c3"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    CDPATH="$TMPD/d1"
    cd ./sub >"$d/o1" 2>"$d/e1"
    local rc1=$?
    [[ "$rc1" -eq 0 && "$PWD" == "$TMPD/sub" && ! -s "$d/o1" ]] || exit 1
    cd "$TMPD" || exit 1
    CDPATH=":$TMPD/d1"
    cd sub >"$d/o2" 2>"$d/e2"
    local rc2=$?
    [[ "$rc2" -eq 0 && "$PWD" == "$TMPD/sub" && ! -s "$d/o2" ]] || exit 1
    exit 0
)

check_04() (
    local d="$TMPD/io/c4"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    CDPATH="$TMPD/d1:$TMPD/d2"
    cd no_such_xyz >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -ne 0 ]] || exit 1
    [[ "$PWD" == "$TMPD" ]] || exit 1
    [[ ! -s "$d/o" ]] || exit 1
    [[ -s "$d/e" ]] || exit 1
    exit 0
)

check_05() (
    local d="$TMPD/io/c5"
    mkdir -p "$d"
    cd "$HOME" || exit 1
    dirs -c
    pushd "$HOME/a" >/dev/null 2>"$d/e1" || exit 1
    pushd "$HOME/b" >/dev/null 2>"$d/e2" || exit 1
    [[ "$PWD" == "$HOME/b" ]] || exit 1
    local -a lines
    mapfile -t lines < <(dirs -p -l)
    [[ "${#lines[@]}" -eq 3 ]] || exit 1
    [[ "${lines[0]}" == "$HOME/b" && "${lines[1]}" == "$HOME/a" && "${lines[2]}" == "$HOME" ]] || exit 1
    [[ "$(dirs -p -l | head -n 1)" == "$PWD" ]] || exit 1
    [[ "$(dirs)" == '~/b ~/a ~' ]] || exit 1
    exit 0
)

check_06() (
    local d="$TMPD/io/c6"
    mkdir -p "$d"
    cd "$HOME" || exit 1
    dirs -c
    pushd "$HOME/a" >/dev/null 2>&1
    pushd "$HOME/b" >/dev/null 2>&1
    pushd -n "$TMPD/d2" >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 ]] || exit 1
    [[ "$PWD" == "$HOME/b" ]] || exit 1
    local -a lines
    mapfile -t lines < <(dirs -p -l)
    [[ "${#lines[@]}" -eq 4 ]] || exit 1
    [[ "${lines[0]}" == "$PWD" && "${lines[0]}" == "$HOME/b" ]] || exit 1
    [[ "${lines[1]}" == "$TMPD/d2" && "${lines[2]}" == "$HOME/a" && "${lines[3]}" == "$HOME" ]] || exit 1
    [[ -s "$d/o" && ! -s "$d/e" ]] || exit 1
    exit 0
)

check_07() (
    local d="$TMPD/io/c7"
    mkdir -p "$d"
    cd "$HOME" || exit 1
    dirs -c
    pushd "$HOME/a" >/dev/null 2>&1
    pushd "$HOME/b" >/dev/null 2>&1
    popd >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 && "$PWD" == "$HOME/a" ]] || exit 1
    local -a lines
    mapfile -t lines < <(dirs -p -l)
    [[ "${#lines[@]}" -eq 2 ]] || exit 1
    [[ "${lines[0]}" == "$HOME/a" && "${lines[1]}" == "$HOME" ]] || exit 1
    [[ -s "$d/o" && ! -s "$d/e" ]] || exit 1
    exit 0
)

check_08() (
    local d="$TMPD/io/c8"
    mkdir -p "$d"
    cd "$HOME" || exit 1
    dirs -c
    pushd "$HOME/a" >/dev/null 2>&1
    pushd "$HOME/b" >/dev/null 2>&1
    pushd >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 && "$PWD" == "$HOME/a" ]] || exit 1
    local -a lines
    mapfile -t lines < <(dirs -p -l)
    [[ "${#lines[@]}" -eq 3 ]] || exit 1
    [[ "${lines[0]}" == "$HOME/a" && "${lines[1]}" == "$HOME/b" && "${lines[2]}" == "$HOME" ]] || exit 1
    exit 0
)

check_09() (
    local d="$TMPD/io/c9"
    mkdir -p "$d"
    cd "$HOME/a" || exit 1
    dirs -c
    pushd "$HOME/b" >/dev/null 2>&1
    local before_pwd="$PWD"
    local before_dirs
    before_dirs="$(dirs -l)"
    ( pushd "$HOME/c" >/dev/null 2>&1; cd "$TMPD/d1" ) >"$d/o" 2>"$d/e" || exit 1
    [[ "$PWD" == "$before_pwd" ]] || exit 1
    [[ "$(dirs -l)" == "$before_dirs" ]] || exit 1
    [[ "$(dirs -p -l | head -n 1)" == "$before_pwd" ]] || exit 1
    exit 0
)

check_10() (
    local d="$TMPD/io/c10"
    mkdir -p "$d"
    cd "$HOME/a" || exit 1
    pushd "$HOME/b" >/dev/null 2>&1
    local before_pwd="$PWD"
    dirs -c >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 ]] || exit 1
    [[ "$PWD" == "$before_pwd" && "$PWD" == "$HOME/b" ]] || exit 1
    [[ ! -s "$d/o" && ! -s "$d/e" ]] || exit 1
    local -a lines
    mapfile -t lines < <(dirs -p -l)
    [[ "${#lines[@]}" -eq 1 && "${lines[0]}" == "$PWD" ]] || exit 1
    exit 0
)

ok01=0; check_01 && ok01=1
ok02=0; check_02 && ok02=1
ok03=0; check_03 && ok03=1
ok04=0; check_04 && ok04=1
ok05=0; check_05 && ok05=1
ok06=0; check_06 && ok06=1
ok07=0; check_07 && ok07=1
ok08=0; check_08 && ok08=1
ok09=0; check_09 && ok09=1
ok10=0; check_10 && ok10=1

cleanup_all
trap - EXIT
clean_gone=0
[[ ! -e "$TMPD" ]] && clean_gone=1

if [[ "$ok01" != "1" || "$ok02" != "1" || "$ok03" != "1" || "$ok04" != "1" || "$ok05" != "1" || "$ok06" != "1" || "$ok07" != "1" || "$ok08" != "1" || "$ok09" != "1" || "$ok10" != "1" || "$clean_gone" != "1" ]]; then
    printf 'BASH_BASIC_FAIL %s%s%s%s%s%s%s%s%s%s clean=%s\n' "$ok01" "$ok02" "$ok03" "$ok04" "$ok05" "$ok06" "$ok07" "$ok08" "$ok09" "$ok10" "$clean_gone" >&2
    exit 1
fi

printf '%s\n' \
    'cdpath_prefers_first_match_and_echoes=true' \
    'cdpath_temp_assign_bypasses_and_restores=true' \
    'cd_dot_slash_and_empty_cdpath_entry=true' \
    'cd_missing_target_fails_with_stderr=true' \
    'pushd_stack_index0_and_home_tilde=true' \
    'pushd_dash_n_inserts_below_pwd=true' \
    'popd_pops_top_and_changes_pwd=true' \
    'pushd_noarg_swaps_top_two=true' \
    'subshell_stack_and_cd_isolated=true' \
    'dirs_c_clears_stack_keeps_pwd=true'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
cdpath_prefers_first_match_and_echoes=true
cdpath_temp_assign_bypasses_and_restores=true
cd_dot_slash_and_empty_cdpath_entry=true
cd_missing_target_fails_with_stderr=true
pushd_stack_index0_and_home_tilde=true
pushd_dash_n_inserts_below_pwd=true
popd_pops_top_and_changes_pwd=true
pushd_noarg_swaps_top_two=true
subshell_stack_and_cd_isolated=true
dirs_c_clears_stack_keeps_pwd=true
```

![Bash CDPATH 与目录栈实测：pushd、dirs 旋转边界 终端实测输出截图](/images/bash-cdpath-pushd-popd-dirs-stack-rotation-output.png)

前四条断言把 CDPATH 的查找优先级、回显副作用和静默替代写法拆开验证。`cdpath_prefers_first_match_and_echoes=true` 在当前目录同样存在 sub 子目录的情况下设好两个条目的 CDPATH 后执行 cd sub：cd 本身返回码为 0，shell 进入的是第一个 CDPATH 目录下的 sub 而非当前目录的 sub，且 cd 自己往 stdout 写出的文件恰好只有 1 行、该行内容就是目标绝对路径，stderr 为 0 字节——这证明回显不是测试脚本里别的命令打的，正是 cd 内建命令在命中 CDPATH 时的固有输出（coreCode 在子进程里把 cd 和 pwd 连起来执行也得到 2 行输出）。`cdpath_temp_assign_bypasses_and_restores=true` 验证临时环境变量前缀：在同一条子 shell 里保持 CDPATH 非空，执行 CDPATH= cd sub 后 PWD 精确等于当前目录下的 sub、cd 的 stdout 文件为 0 字节，而且紧接着检查当前 shell 变量 CDPATH，它仍然等于原来的两条路径字符串——临时前缀只在该命令执行期内生效，不像 unset 那样把当前 shell 的变量永久抹掉。`cd_dot_slash_and_empty_cdpath_entry=true` 再验证两种静默绕过方式：CDPATH 非空时写带显式斜杠的相对路径 cd ./sub 直接进入当前目录的 sub 且 stdout 为空；把 CDPATH 设成以冒号开头的「空元素在前」形式时，空元素代表当前目录，cd sub 同样进入当前目录的 sub 且 stdout 为 0 字节。`cd_missing_target_fails_with_stderr=true` 则确认当 CDPATH 各条目与当前目录下都找不到目标时，cd 返回非零退出码、PWD 保持原位不动、stdout 为空而 stderr 文件非空。

第五、六条揭示栈索引与 HOME 显示格式以及 pushd -n 的真实插入位置。`pushd_stack_index0_and_home_tilde=true` 在独立 HOME 下先 dirs -c 再用绝对路径依次 pushd 进 a、b：当前 PWD 是 b，用 dirs -p -l 读进数组恰好 3 个元素，依次是 b、a、HOME 的完整路径，且栈的第一行与 PWD 字符串完全相等；同时不带 -l 的 dirs 默认输出精确等于波浪号缩写的三项组合（目录位于 HOME 内所以 HOME 前缀被替换成 ~，不再含完整 HOME 绝对路径字符串），证明 -l 选项不仅控制完整路径，配合 -p 才把多路径拆成一行一个。`pushd_dash_n_inserts_below_pwd=true` 是这个脚本里最容易和直觉打架却最重要的断言：在上述 b、a、HOME 栈上执行 pushd -n 压入另一个目录 d2，返回码为 0 且 PWD 依然是 b，随后读出的 4 个栈项精确依次为 b、d2、a、HOME——索引 0 仍然是 PWD（b），新压入的 d2 排在索引 1！同时该命令默认的栈打印 stdout 文件非空（只是测试里重定向掉了），证明 pushd -n 虽然不 cd 但并不抑制栈列表回显。理解了「新项插在当前目录下面」这一点，后面进阶里 pushd -n 后接 popd 会跳进 d2 就不再神秘。

第七、八、九条覆盖普通弹栈、无参交换与子 shell 隔离。`popd_pops_top_and_changes_pwd=true` 在同样的栈上执行普通 popd：返回码为 0，PWD 从 b 切到 a，栈项数减为 2（依次是 a 和 HOME），同时 popd 默认往 stdout 打印了新栈内容（输出文件非空）而 stderr 为空。`pushd_noarg_swaps_top_two=true` 验证不带任何参数与目录名的 pushd：返回码为 0，栈没有增减层数（仍是 3 项），但前两项交换了位置，PWD 变为 a，栈顺序变成 a、b、HOME——这在交互式命令行里是「在刚才两个目录之间来回横跳」最省按键的用法，写成脚本时也可以用它做确定的双目录切换。`subshell_stack_and_cd_isolated=true` 在父 shell 先切到 a 并压入 b 记录好 PWD 和 dirs 快照，然后让一个括号子 shell 里面先 pushd 到 c 再 cd 到别处：子 shell 正常执行成功，但回到父 shell 后 PWD 与之前的快照一致，完整 dirs 字符串也与之前完全相同，栈顶依然等于父 PWD——因为子 shell 拥有独立的工作目录和目录栈副本，内部对它们的修改随子进程结束一起消失，不会污染父进程状态。

第十条 `dirs_c_clears_stack_keeps_pwd=true` 专门把 dirs -c 的行为测清楚：脚本先压入 b 让栈有两项且 PWD 在 b，然后执行 dirs -c 并把它的标准输出和标准错误分别重定向到文件。实测返回码为 0，stdout 文件是 0 字节（dirs -c 静默执行，不像普通 pushd 或 popd 那样打印栈列表），执行后的 PWD 与执行前的 PWD 完全相等，用逐行模式读取栈后行数恰好是 1 且唯一的一行就是当前 PWD 本身。这说明 dirs -c 清除的是「历史压栈记录」，把栈收缩到只装当前目录这一根桩，而不是把 shell 弹出到某个初始目录或把目录栈变成零元素空壳。另外整个 basic 脚本在打印十行结果之前，统一执行了清理函数（先切回脚本启动时的原始工作目录再递归删除随机临时目录）并显式断言临时目录路径在磁盘上已经不存在，只有十条检查与目录清理全部通过才会输出十行 true——这既保证了脚本退出后不留垃圾目录，也保证了 stdout 里绝不会混入随机的临时目录名，多次在不同临时目录运行输出逐字节一致。

## 常见报错与排查对照

下表整理在 Bash 脚本与交互终端中使用 CDPATH 和目录栈内建命令时最常见的异常现象、根因与处理办法。判断栈问题时建议先用 dirs -v -l 打印带索引的完整路径，一眼看清当前 PWD 落在索引几上。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本里 cd 后 stdout 多出一行路径 | 命中了 CDPATH 非空条目触发 cd 的路径回显行为 | 对 cd 重定向 stdout，或用临时置空 CDPATH 前缀或显式斜杠路径 |
| cd sub 跳进了非预期的同名目录 | 当前目录下虽有 sub，但 CDPATH 条目查找顺序更靠前 | 检查并清空 CDPATH，或改用带斜杠的相对与绝对路径跳转 |
| pushd -n 后 dirs 首项不是刚推的目录 | -n 保持当前 PWD 不变，新项被插在索引 1 而非索引 0 | 先确认索引 0 恒为当前 PWD；想进新目录需随后 popd 一次 |
| popd 报错 directory stack empty | 栈只剩栈底当前目录一项时拒绝继续弹出 | 弹栈前用 dirs -p -l 行数判断是否大于等于 2，勿对单栈盲弹 |
| 无参 pushd 报 no other directory | 只剩栈底一项时没有第二个目录可与栈顶交换 | 先压入至少一个目标目录再使用无参 pushd 做来回切换 |
| 误用 dirs -l 读数组只剩一行 | dirs -l 默认单行空格分隔所有完整路径而非逐行 | 改用 dirs -p -l 逐行输出完整路径再配合 mapfile 读数组 |
| 清理删除临时目录报忙或目录删不掉失败 | 脚本或子进程仍停留在待删除的临时目录里面 | 清理前先 cd 离开临时目录回到初始目录再执行 rm -rf |
| set -e 脚本在弹栈处突然中断退出 | popd 在只剩一项栈时返回非零退出码触发 errexit | 弹栈逻辑用条件判断包裹或在子 shell 显式处理非零返回码 |

## CDPATH 压栈联动、旋转公式与空栈报错对照

进阶脚本围绕十条更细的内建行为做交叉验证：测试 pushd 是否同样搜索 CDPATH、加减号位置参数在四项独立栈上的精确旋转序列，以及 popd 的位置参数与 -n 选项在移除元素和保持 PWD 之间的组合规则。

后半部分对比空栈 popd 与空栈无参 pushd 两条不同的 stderr 报错文案、目标目录不存在时栈保持不动、cd - 切换与 OLD_PWD 更新关系，以及 pushd -n 与 popd 组合后跳入预插目录的实际效果。所有断言同时通过 Bash 5.3.20 与 Git Bash 5.2.26 验证。

```bash
#!/usr/bin/env bash
ORIG_PWD="$PWD"
TMPD="$(mktemp -d)"
if [[ -z "$TMPD" || ! -d "$TMPD" ]]; then
    exit 1
fi

cleanup_all() {
    cd "$ORIG_PWD" 2>/dev/null || cd /
    if [[ -n "$TMPD" && -d "$TMPD" ]]; then
        rm -rf "$TMPD"
    fi
}
trap cleanup_all EXIT

mkdir -p "$TMPD/d1/sub" "$TMPD/d2/sub" "$TMPD/sub" "$TMPD/home/a" "$TMPD/home/b" "$TMPD/home/c" "$TMPD/home/d" "$TMPD/a" "$TMPD/b" "$TMPD/c" "$TMPD/d"
export HOME="$TMPD/home"
unset CDPATH

build_four_stack() {
    cd "$TMPD/a" || return 1
    dirs -c
    pushd "$TMPD/b" >/dev/null 2>&1 || return 1
    pushd "$TMPD/c" >/dev/null 2>&1 || return 1
    pushd "$TMPD/d" >/dev/null 2>&1 || return 1
    return 0
}

stack_basenames_csv() {
    local s
    s="$(dirs -p -l | while IFS= read -r p; do basename "$p"; done | tr '\n' ',')"
    printf '%s' "${s%,}"
}

check_01() (
    local d="$TMPD/io/a1"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    dirs -c
    CDPATH="$TMPD/d1"
    pushd sub >"$d/o" 2>"$d/e"
    local rc1=$?
    [[ "$rc1" -eq 0 && "$PWD" == "$TMPD/d1/sub" ]] || exit 1
    [[ "$(dirs -p -l | head -n 1)" == "$PWD" ]] || exit 1
    cd "$TMPD" || exit 1
    dirs -c
    unset CDPATH
    pushd sub >"$d/o2" 2>"$d/e2"
    local rc2=$?
    [[ "$rc2" -eq 0 && "$PWD" == "$TMPD/sub" ]] || exit 1
    exit 0
)

check_02() (
    local d="$TMPD/io/a2"
    mkdir -p "$d"
    build_four_stack || exit 1
    [[ "$(stack_basenames_csv)" == 'd,c,b,a' ]] || exit 1
    pushd +1 >"$d/o1" 2>"$d/e1" || exit 1
    [[ "$(basename "$PWD")" == 'c' && "$(stack_basenames_csv)" == 'c,b,a,d' ]] || exit 1
    build_four_stack || exit 1
    pushd +2 >"$d/o2" 2>"$d/e2" || exit 1
    [[ "$(basename "$PWD")" == 'b' && "$(stack_basenames_csv)" == 'b,a,d,c' ]] || exit 1
    exit 0
)

check_03() (
    local d="$TMPD/io/a3"
    mkdir -p "$d"
    build_four_stack || exit 1
    pushd -0 >"$d/o1" 2>"$d/e1" || exit 1
    [[ "$(basename "$PWD")" == 'a' && "$(stack_basenames_csv)" == 'a,d,c,b' ]] || exit 1
    build_four_stack || exit 1
    pushd -1 >"$d/o2" 2>"$d/e2" || exit 1
    [[ "$(basename "$PWD")" == 'b' && "$(stack_basenames_csv)" == 'b,a,d,c' ]] || exit 1
    exit 0
)

check_04() (
    local d="$TMPD/io/a4"
    mkdir -p "$d"
    build_four_stack || exit 1
    popd +1 >"$d/o1" 2>"$d/e1" || exit 1
    [[ "$(basename "$PWD")" == 'd' && "$(stack_basenames_csv)" == 'd,b,a' ]] || exit 1
    build_four_stack || exit 1
    popd -0 >"$d/o2" 2>"$d/e2" || exit 1
    [[ "$(basename "$PWD")" == 'd' && "$(stack_basenames_csv)" == 'd,c,b' ]] || exit 1
    exit 0
)

check_05() (
    local d="$TMPD/io/a5"
    mkdir -p "$d"
    build_four_stack || exit 1
    popd -n >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 ]] || exit 1
    [[ "$(basename "$PWD")" == 'd' && "$PWD" == "$TMPD/d" ]] || exit 1
    [[ "$(stack_basenames_csv)" == 'd,b,a' ]] || exit 1
    [[ -s "$d/o" && ! -s "$d/e" ]] || exit 1
    exit 0
)

check_06() (
    local d="$TMPD/io/a6"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    dirs -c
    ( popd ) >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 1 ]] || exit 1
    [[ ! -s "$d/o" ]] || exit 1
    grep -q 'popd: directory stack empty' "$d/e" 2>/dev/null || exit 1
    [[ "$PWD" == "$TMPD" ]] || exit 1
    exit 0
)

check_07() (
    local d="$TMPD/io/a7"
    mkdir -p "$d"
    cd "$TMPD" || exit 1
    dirs -c
    ( pushd ) >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 1 ]] || exit 1
    [[ ! -s "$d/o" ]] || exit 1
    grep -q 'pushd: no other directory' "$d/e" 2>/dev/null || exit 1
    ! grep -q 'directory stack empty' "$d/e" 2>/dev/null || exit 1
    exit 0
)

check_08() (
    local d="$TMPD/io/a8"
    mkdir -p "$d"
    cd "$HOME" || exit 1
    dirs -c
    pushd "$HOME/a" >/dev/null 2>&1
    local before_dirs
    before_dirs="$(dirs -l)"
    local before_pwd="$PWD"
    ( pushd "$TMPD/no_such_push_dir" ) >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 1 ]] || exit 1
    [[ ! -s "$d/o" ]] || exit 1
    grep -q 'No such file or directory' "$d/e" 2>/dev/null || exit 1
    [[ "$PWD" == "$before_pwd" && "$(dirs -l)" == "$before_dirs" ]] || exit 1
    exit 0
)

check_09() (
    local d="$TMPD/io/a9"
    mkdir -p "$d"
    cd "$TMPD/d1/sub" || exit 1
    cd "$TMPD/d2/sub" || exit 1
    cd - >"$d/o" 2>"$d/e"
    local rc=$?
    [[ "$rc" -eq 0 ]] || exit 1
    [[ "$PWD" == "$TMPD/d1/sub" ]] || exit 1
    [[ "$(cat "$d/o")" == "$TMPD/d1/sub" && "$(wc -l <"$d/o")" -eq 1 ]] || exit 1
    [[ "$OLDPWD" == "$TMPD/d2/sub" ]] || exit 1
    [[ ! -s "$d/e" ]] || exit 1
    exit 0
)

check_10() (
    local d="$TMPD/io/a10"
    mkdir -p "$d"
    cd "$HOME/a" || exit 1
    dirs -c
    pushd "$HOME/b" >/dev/null 2>&1
    pushd -n "$TMPD/d2" >/dev/null 2>&1 || exit 1
    [[ "$PWD" == "$HOME/b" && "$(stack_basenames_csv)" == 'b,d2,a' ]] || exit 1
    popd >"$d/o" 2>"$d/e" || exit 1
    [[ "$PWD" == "$TMPD/d2" ]] || exit 1
    local -a lines
    mapfile -t lines < <(dirs -p -l)
    [[ "${#lines[@]}" -eq 2 ]] || exit 1
    [[ "${lines[0]}" == "$TMPD/d2" && "${lines[1]}" == "$HOME/a" ]] || exit 1
    exit 0
)

ok01=0; check_01 && ok01=1
ok02=0; check_02 && ok02=1
ok03=0; check_03 && ok03=1
ok04=0; check_04 && ok04=1
ok05=0; check_05 && ok05=1
ok06=0; check_06 && ok06=1
ok07=0; check_07 && ok07=1
ok08=0; check_08 && ok08=1
ok09=0; check_09 && ok09=1
ok10=0; check_10 && ok10=1

cleanup_all
trap - EXIT
clean_gone=0
[[ ! -e "$TMPD" ]] && clean_gone=1

if [[ "$ok01" != "1" || "$ok02" != "1" || "$ok03" != "1" || "$ok04" != "1" || "$ok05" != "1" || "$ok06" != "1" || "$ok07" != "1" || "$ok08" != "1" || "$ok09" != "1" || "$ok10" != "1" || "$clean_gone" != "1" ]]; then
    printf 'BASH_ADV_FAIL %s%s%s%s%s%s%s%s%s%s clean=%s\n' "$ok01" "$ok02" "$ok03" "$ok04" "$ok05" "$ok06" "$ok07" "$ok08" "$ok09" "$ok10" "$clean_gone" >&2
    exit 1
fi

printf '%s\n' \
    'adv_pushd_also_searches_cdpath=true' \
    'adv_pushd_plus_rotation_exact_order=true' \
    'adv_pushd_minus_rotation_exact_order=true' \
    'adv_popd_positional_removes_entry_keeps_pwd=true' \
    'adv_popd_dash_n_removes_below_top=true' \
    'adv_empty_stack_popd_rc1_stderr_msg=true' \
    'adv_empty_stack_noarg_pushd_diff_msg=true' \
    'adv_pushd_missing_dir_leaves_stack_unchanged=true' \
    'adv_cd_dash_switches_oldpwd_and_prints=true' \
    'adv_pushd_n_then_popd_enters_inserted_dir=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_pushd_also_searches_cdpath=true
adv_pushd_plus_rotation_exact_order=true
adv_pushd_minus_rotation_exact_order=true
adv_popd_positional_removes_entry_keeps_pwd=true
adv_popd_dash_n_removes_below_top=true
adv_empty_stack_popd_rc1_stderr_msg=true
adv_empty_stack_noarg_pushd_diff_msg=true
adv_pushd_missing_dir_leaves_stack_unchanged=true
adv_cd_dash_switches_oldpwd_and_prints=true
adv_pushd_n_then_popd_enters_inserted_dir=true
```

前三条把 CDPATH 对 pushd 的影响和 pushd 正负索引旋转精确钉死。`adv_pushd_also_searches_cdpath=true` 在同一个测试目录下做两次 pushd sub 对比：当 CDPATH 指向存有 sub 的 d1 目录时，pushd 同样遵循 CDPATH 搜索顺序跳进了 d1/sub（PWD 等于该路径且栈顶第一行就是它）；而当取消 CDPATH 设置后再次压栈，进入的则是当前目录下的 sub。所以给脚本设了 CDPATH 后受影响的不只是 cd，pushd 这种内部走同一套目录解析的内建命令也会跟着跑偏。`adv_pushd_plus_rotation_exact_order=true` 先在干净四项栈 d、c、b、a（PWD 为 d）上核对初始顺序，然后分别在独立子 shell 里执行 pushd +1 和 pushd +2：前者让栈变成 c、b、a、d 且当前目录变为 c，后者变成 b、a、d、c 且当前目录为 b，两者都是把索引 N 的元素提到最前、前面的项依次后移、原栈顶绕到末尾的左旋规则。`adv_pushd_minus_rotation_exact_order=true` 验证减号负数索引：pushd -0 把栈底的 a 提到栈顶，栈顺序变为 a、d、c、b 且 PWD 为 a；pushd -1 把倒数第二项 b 提到栈顶，栈变为 b、a、d、c 且 PWD 为 b——也就是说 -0 指的是栈底那一项而不是「不动」，这正是很多人按「负 0 等于正 0」直觉理解时最容易翻车的地方（在四项栈上 -3 才等价于回到原位）。

第四、五两条聚焦 popd 家族的位置移除与保持当前目录语义。`adv_popd_positional_removes_entry_keeps_pwd=true` 在 d、c、b、a 栈上分别测试 popd +1 和 popd -0：popd +1 把索引 1 的 c 从栈里删掉，剩余栈变成 d、b、a，但当前 PWD 仍然是 d（目录名部分验证为 d 未变）；popd -0 删掉栈底最末项 a，剩余栈变成 d、c、b，PWD 同样留在 d。这清楚展示了 popd 和 pushd 带参数的本质区别：pushd 带位置参数是旋转并重定位当前目录，popd 带位置参数是外科手术式删除指定位置的历史项，删的不是当前项时你的工作目录原地不动。`adv_popd_dash_n_removes_below_top=true` 专门验证无数字参数的 popd -n：在同样的 d、c、b、a 栈上执行 popd -n，返回码为 0，当前 PWD 仍等于 d（目录部分与完整路径都核对），栈却从四项变成三项 d、b、a——被移除的正是索引 1 的 c，而不是索引 0 的 d！同时由于加了 -n 只是不改目录，命令默认的栈列表回显依然输出到了 stdout（测试里验证 stdout 文件非空，stderr 为空）。所以如果你只写了重定向 stdout 以为 popd -n 像 popd 一样弹掉「旧栈顶」，实际发生的是把当前位置下方紧邻的历史项弹掉了。

第六、七、八条集中对照三类失败返回码与错误文本（全部在子 shell 里执行并把 stderr 重定向进临时文件读取，保证主脚本 stderr 干净）。`adv_empty_stack_popd_rc1_stderr_msg=true` 在 dirs -c 后的栈上跑子 shell popd：进程返回码精确等于 1（不是其他错误码），stdout 文件为 0 字节，stderr 内容包含 popd: directory stack empty 这段英文错误消息，失败后外层 PWD 依然留在原处。`adv_empty_stack_noarg_pushd_diff_msg=true` 同样在只剩一项的栈上跑子 shell 无参 pushd：返回码也是 1，stdout 为 0 字节，stderr 包含 pushd: no other directory，并且明确断言 stderr 里不包含 directory stack empty——这组互斥断言把「空栈时 pushd 和 popd 报同一句话」的误解彻底否掉，写自动化排障或日志关键字匹配时要分别匹配两个短语或统一判断非零退出码。对比本机实测的 cmd.exe 空栈 popd 行为，cmd 在空栈时不向 stdout 或 stderr 写任何报错文本，而 Bash 的这两个内建都明确往 stderr 报错并返回码 1，移植批处理到 Bash 时不能照搬「静默忽略 popd」的假设。`adv_pushd_missing_dir_leaves_stack_unchanged=true` 验证 pushd 目标目录不存在时：子 shell 返回码为 1、stdout 为 0 字节、stderr 包含 No such file or directory，父 shell 的 PWD 和完整栈字符串与执行前完全一致——失败的压栈不会留下半截栈项，原子性在栈操作上是有保证的。

最后两条把 cd - 和「预插栈再弹出」两个组合技巧闭环。`adv_cd_dash_switches_oldpwd_and_prints=true` 先从测试目录链的第一站切到第二站，再执行 cd -：返回码为 0，当前 PWD 精确回到第一站路径，cd - 自己向 stdout 输出了恰好 1 行且该行正是第一站的目标路径（所以把 cd - 放进命令替换时拿到的字符串既是路径又混着打印，需留意 stdout 行数），同时 Bash 自动维护的 OLD_PWD 变量被更新为刚刚离开的第二站路径——这意味着连续交替执行 cd - 可以在两个目录间稳定往返，但它每次都会往 stdout 打一行路径，脚本里只想静默往返时应重定向输出或显式 cd 绝对路径。`adv_pushd_n_then_popd_enters_inserted_dir=true` 把基础第六条的插入规律落成完整动作序列：先在只有 a 底部与 b 顶部的两项栈上确认起点为 b，执行 pushd -n 压入外部目录 d2 后立刻核对当前 PWD 仍是 b 且栈顺序为 b、d2、a，随后执行一次普通 popd——结果 PWD 精确变成了外部目录 d2，弹栈后栈里剩下两项且栈顶就是 d2、第二项是 a。这个流程在交互运维里非常实用：临时发现一个后续要去的目录，先插到当前位置下面继续手头活，等下一步 popd 时自动落过去。同样地，进阶脚本在打印十行 true 之前已经完成全部临时目录删除与存在性检查，保证输出在多轮运行中逐字节确定、磁盘无测试残留。

## 注意事项与适用边界

- 本机测试覆盖 Bash 5.3.20 与 Git Bash 5.2.26，在 MSYS 环境下临时目录路径为 POSIX 形式；不要把带反斜杠的 Windows 盘符路径直接拼进 CDPATH，容易因冒号分隔符产生解析歧义。
- 在脚本里设置 CDPATH 不仅影响交互式 cd，也会让非交互 cd 和 pushd 查找顺序改变并向 stdout 回显路径；批处理脚本建议在开头显式 unset CDPATH 或局部作用域内隔离使用。
- 记住 dirs 索引 0 恒等于当前 PWD 这条主线：pushd -n 是把目标插到索引 1，popd -n 实测移除索引 1，只有理解了索引 0 与 PWD 的绑定关系，正负号旋转和位置删除才不会算错。
- 本机实测 cmd.exe 空栈 popd 不输出错误文本而 Bash 的 popd 在单栈项时返回码 1 且写 stderr；从 cmd 批处理迁移脚本到 Bash 时务必检查返回码并处理 set -e 中断风险。

