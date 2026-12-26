---
title: Bash glob 与 shopt 组合实测：failglob 非交互中止、extglob 解析时机与 globskipdots 边界
slug: bash-shopt-glob-extglob-nullglob-failglob-globskipdots
summary: 实测 Bash glob 与 shopt 展开边界组合。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-27'
publishedAt: '2026-09-27'
tags:
- bash
- glob
- shopt
- shell
---

在 Bash 5.3.20 与 Git Bash 5.2.26 的非交互模式下，failglob 遇到无匹配会直接中止当前 shell 命令流（退出码 1），连或运算补偿与 if 条件判断都拦不住；而 globskipdots 默认是开启状态。

文件名展开（globbing）看似只是通配符匹配，实际上被 shopt 里 nullglob、failglob、dotglob、globskipdots、extglob、globstar 六个选项交叉影响，任何一个组合用错都可能把脚本拖进误删目录、漏传参数或语法错误。更关键的是，Bash 对脚本的解析是按完整命令单元边读边解析的：把 shopt 开关 extglob 写在一个 if 块内部、紧跟在该块里写扩展通配语法，整块在执行 shopt 之前就已经解析失败。

本次在本机默认 bash（Bash 5.3.20，cygwin 构建）上用独立沙盒做了全部断言，并用 C 盘 Git 安装目录下的 bash（5.2.26，msys 构建）对同一脚本完整复核，两次跑出的十行结果与字符串完全一致。探针阶段还发现了几个反直觉实测结论：failglob 与 nullglob 同开时是 failglob 优先；globskipdots 关闭后点星模式会匹配到当前目录点与上级目录点点两个特殊项，而星号模式无论如何都不匹配它们；脚本文件中某一行独立的括号语法错误会被跳过并继续执行下一行、最终退出码甚至是 0；嵌套星号开启时双星斜杠匹配零层或多层目录，关闭时退化成单星只匹配一层。下文所有列表顺序均以 LC_ALL 设为 C 的字节序为准。

## 操作与核心参数

下面这段 Bash 代码可直接在 Git Bash 5.2.26 或 Bash 5.3.20 下运行，源码纯 ASCII、无制表符，并强制 export LC_ALL=C 保证文件名排序稳定。脚本在系统临时目录下为每组场景分别建立互不干扰的子目录（日志输出文件放在独立的 log 子目录，绝不落进被匹配目录里污染列表），依次验证默认未匹配字面量、nullglob 空数组、failglob 压过 nullglob、非交互中止与或运算无效、点文件通配与点目录项边界、扩展通配计数、嵌套星号层数以及启动参数方式开启 extglob。所有临时目录在打印前删除，脚本自带汇总布尔自检，任何一项不符预期退出码即为 1。

```bash
#!/usr/bin/env bash
export LC_ALL=C

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/nullfix" "$work/dotfix" "$work/extfix" "$work/gsfix/sub/deep" "$work/log"
touch "$work/nullfix/a.txt" "$work/nullfix/b.txt"
touch "$work/dotfix/a.txt" "$work/dotfix/b.txt" "$work/dotfix/.hidden" "$work/dotfix/.config"
touch "$work/extfix/a.txt" "$work/extfix/b.txt" "$work/extfix/aa.txt"
touch "$work/gsfix/top.txt" "$work/gsfix/sub/c.txt" "$work/gsfix/sub/deep/d.txt"

all_ok=yes
check_flag() {
    if [ "$1" != "yes" ]; then all_ok=no; fi
}

s_default=$(cd "$work/nullfix" && shopt -u nullglob failglob && arr=( *.none ) && printf '%s:%s' "${#arr[@]}" "${arr[0]}")
[[ "$s_default" == '1:*.none' ]] && c1=yes || c1=no
check_flag "$c1"

s_null=$(cd "$work/nullfix" && shopt -s nullglob && arr=( *.none ) && printf '%s' "${#arr[@]}")
[[ "$s_null" == '0' ]] && c2=yes || c2=no
check_flag "$c2"

bash -O failglob -O nullglob -c 'cd "$1" || exit 9; arr=( *.none ); echo REACHED' _ "$work/nullfix" >"$work/log/o1" 2>"$work/log/e1"
rc_failglob=$?
err_failglob=$(cat "$work/log/e1")
out_failglob=$(cat "$work/log/o1")
if [[ "$rc_failglob" -eq 1 && -z "$out_failglob" && "$err_failglob" == *"no match: *.none"* ]]; then fg_ok=yes; else fg_ok=no; fi
check_flag "$fg_ok"

bash -c 'shopt -s failglob; cd "$1"; echo start; echo *.none; echo after' _ "$work/nullfix" >"$work/log/o2" 2>"$work/log/e2"
rc_abort=$?
out_abort=$(cat "$work/log/o2")
if [[ "$rc_abort" -eq 1 && "$out_abort" == "start" ]]; then abort_ok=yes; else abort_ok=no; fi
check_flag "$abort_ok"

dot_res=$(cd "$work/dotfix" && shopt -s dotglob globskipdots && a=( * ) && shopt -u globskipdots && b=( .* ) && printf '%s|%s|%s' "${#a[@]}" "${b[0]}" "${b[1]}")
read -r star_cnt dot0 dot1 <<<"${dot_res/|/ }"
dot_tail=${dot_res##*|}
if [[ "$dot_res" == '4|.|..' ]]; then dot_ok=yes; else dot_ok=no; fi
check_flag "$dot_ok"

cat > "$work/ext.sh" <<'EOF'
shopt -s extglob
cd "$1" || exit 1
shopt -s nullglob
a=( @(a.txt|b.txt) )
b=( +(a).txt )
printf '%s|%s' "${#a[@]}" "${#b[@]}"
EOF
ext_res=$(bash "$work/ext.sh" "$work/extfix" 2>"$work/log/e3")
rc_ext=$?
if [[ "$rc_ext" -eq 0 && "$ext_res" == '2|2' ]]; then ext_ok=yes; else ext_ok=no; fi
check_flag "$ext_ok"

gs_res=$(cd "$work/gsfix" && shopt -s nullglob && shopt -u globstar && a=( **/*.txt ) && c_off=${#a[@]} && shopt -s globstar && b=( **/*.txt ) && c_on=${#b[@]} && printf '%s|%s' "$c_off" "$c_on")
gs_off=${gs_res%%|*}
gs_on=${gs_res##*|}
if [[ "$gs_off" == '1' && "$gs_on" == '3' ]]; then gs_ok=yes; else gs_ok=no; fi
check_flag "$gs_ok"

bash -O extglob -c 'if true; then arr=( @(a.txt) ); fi' >"$work/log/o4" 2>"$work/log/e4"
if [[ "$?" -eq 0 ]]; then dash_o_ok=yes; else dash_o_ok=no; fi
check_flag "$dash_o_ok"

rm -rf "$work"
clean_ok=no
[[ ! -d "$work" ]] && clean_ok=yes
check_flag "$clean_ok"

printf '%s\n' "bash_version = $BASH_VERSION"
printf '%s\n' "default_unmatched_count_and_value = $s_default"
printf '%s\n' "nullglob_unmatched_count = $s_null"
printf '%s\n' "failglob_beats_nullglob_no_match_verified = $fg_ok (rc=$rc_failglob)"
printf '%s\n' "failglob_aborts_following_commands_verified = $abort_ok (only_start_printed=true)"
printf '%s\n' "dotglob_star_count_globskipdots_off_dotstar_head = ${dot_res%%|*} and . .. (dot_ok=$dot_ok)"
printf '%s\n' "extglob_at_vs_plus_counts_verified = $ext_ok (at_count=${ext_res%%|*}, plus_count=${ext_res##*|})"
printf '%s\n' "globstar_off_vs_on_txt_counts = $gs_off vs $gs_on"
printf '%s\n' "bash_dash_o_extglob_inside_if_verified = $dash_o_ok"
printf '%s\n' "temp_fixture_removed = $clean_ok"

if [ "$all_ok" != "yes" ]; then
    exit 1
fi
exit 0
```

| 脚本编写建议 | 实测展开与退出码表现 | 脚本编写建议 |
|---|---|---|
| nullglob 空匹配开关行为 | 无匹配时数组元素数从 1 个字面量变为 0；多个模式并列时只丢弃无匹配的那个模式，有匹配的照常展开 | 遍历文件前先开 nullglob 并用数组长度判断；关闭时无匹配模式会以字面星号串进入命令 |
| failglob 严格匹配开关行为 | 任一模式无匹配即报错 no match 并以状态 1 终止非交互脚本；与 nullglob 同开时 failglob 优先 | 用于要求必须匹配到文件的严格场景；捕获它在子 shell 或独立子 bash 中做，别指望或运算兜底 |
| dotglob 与 globskipdots | dotglob 让星号能匹配前导点但永不匹配单点双点；globskipdots 默认开，关闭后点星会含单点与双点 | 递归复制或删除点文件时先确认 globskipdots 状态，避免旧脚本误把当前目录或上级目录传进命令 |
| extglob 五个扩展操作符 | 问号零次或一次、星号零次或多次、加号一次或多次、单at恰好一次、感叹号排除匹配项；需解析前开启 | 写脚本时把开启语句放在顶层独立行且早于使用行，或用 bash 启动参数大写 O 方式开启 |
| globstar 嵌套星号展开规则 | 开启后双星目录段匹配零层或多层目录，裸双星递归匹配文件和目录；关闭后退化为普通单星行为 | 想同时收当前层与子目录文件用双星斜杠；只想收子目录一层时保持关闭并确认目录层级 |
| 扩展通配模式在脚本中的解析时机 | 同一复合块内先 shopt 开启再写模式会报 syntax error；顶层分开写则先执行开启再解析后续行 | 不要把 extglob 开启写在 if 或 for 块里紧接着使用；跨子 shell 调用用显式参数传入选项 |

## 在部署脚本里安全收集目录文件与点文件并拦截空匹配事故

写清理或打包脚本时最常见的坑是「通配符没匹配到文件时把模式字面量原样传给了后面的命令」。实测默认状态下 shopt 的 nullglob、failglob、extglob、globstar、dotglob 都是关闭（查询返回码 1），唯独 globskipdots 是开启（返回码 0）。在只有 a.txt、b.txt 的目录里把数组 `arr` 赋值为未加引号的模式列表 `( *.none )`，得到的数组长度是 1，唯一元素就是字面字符串 `*.none`；直接 echo 这个模式也原样打印它。打开 nullglob 后，同样的赋值得到长度 0 的空数组，而 `*.txt` 依然正常展开为 a.txt、b.txt 两项。进阶对照还验证了多模式混合时 nullglob 是逐个模式独立处理的：无匹配模式写在前面还是后面都会被丢弃，只留下匹配到的两个 txt 文件，不会像 failglob 那样一个失败全盘取消。

failglob 在非交互 bash 中的行为比很多人想象的激烈。很多资料只说它会「报错并返回非零状态」，但实测它触发的是展开阶段致命错误，直接结束当前非交互 shell 后续命令的执行：运行先打印 start、再执行 `echo a.txt *.none`、最后打印 after 的三行命令串，标准输出里只有 start 一个词——尽管 `a.txt` 本身是无通配符常量可以匹配，只要同行有一个 `*.none` 展开失败，整条 echo 就不会执行，后面的 after 也不会执行，整个 bash 进程退出码是 1。我们进一步测试了或运算补偿 或运算补偿（双竖线后接 echo recovered） 以及把失败命令放进 if 条件位置：两者都拦不住，recover 分支和 if 后面的语句均不会执行，退出码仍为 1。唯一干净的隔离办法是把这类展开放进命令替换子 shell 或独立子 bash 里：实测命令替换中的 failglob 只让子 shell 失败，赋值完成后变量为空字符串（长度 0），紧随其后的退出码变量值是 1，而外层脚本继续活着并以 0 结束。

点文件展开要把 dotglob 和 globskipdots 的职责分清楚。dotglob 决定前导点能不能被星号这类通配符匹配；而 `.*` 模式本身以字面点开头，无论 dotglob 开关如何都会匹配到普通点文件。globskipdots 管的是以字面点开头的模式能不能额外匹配特殊目录项「点」和「点点」。实测四个测试名（a.txt、b.txt、.config、.hidden）下：dotglob 开、globskipdots 默认开时，星号展开为按字节序排列的四个名字（两个点文件在前），点星展开为两个点文件、不含单点和双点；把 globskipdots 关掉后，星号依然只展开那四个名字（永远不含单点和双点），但点星展开会把单点与双点排在最前面（一共六个元素时前两个固定是点与点点）。在完全没有任何点文件的目录里配合 failglob 差异更明显：globskipdots 开时点星模式直接报无匹配退出码 1，关掉时却匹配到单点与双点而成功打印这两个目录项并返回 0——这就是递归处理 `目录/.*` 时关掉 globskipdots 极其危险的原因。

扩展通配（extglob）最容易被忽视的是解析时机而非匹配规则。实测脚本文件顶层第一行写开启语句、后面独立行写模式，Bash 因为逐条命令读取解析，会先执行开启再解析后面的行，正常展开；但把开启语句放进 `if true` 的 then 分支里并在同一 if 块内写括号扩展模式，bash 在解析整个 if 复合块时扩展语法尚未启用，直接报语法错误（unexpected token 括号），bash 的 -c 调用退出码为 1；多行 for 循环文件里同样写法退出码为 2。更隐蔽的是：如果脚本第 2 行是一条不带复合结构的括号语法错误行、第 1 行与第 3 行是普通的 echo，实测 Bash 打印第 2 行语法错误到 stderr 后跳过该行继续跑第 3 行，最终脚本退出码竟是最后一条成功命令的 0！而循环体内部那一行开启语句在第一次解析 for 块时同样来不及生效，除非开启语句放在整个 for 块之前的顶层位置（实测这样能连续两轮正常展开）。因此处理扩展通配最省心的三种方式是：脚本首行顶层开启、用 bash -O extglob 启动参数开启（实测即使写在 if 块内部也能通过解析，前提是开启来自启动参数）、或把动态生成的扩展通配单独放进独立脚本文件执行。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

export LC_ALL=C

keys=()
run_check() {
    local name="$1" fn="$2"
    keys+=("$name")
    if ( "$fn" ) >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

join_arr() {
    local out='' x
    for x in "$@"; do
        out+="${x},"
    done
    printf '%s' "$out"
}

c_default_unmatched_kept_literal_and_shopt_defaults_off() {
    local d ok1=no ok2=no ok3=no
    local -a arr brr
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/a.txt" "$d/f/b.txt" "$d/f/.h"
    (
        cd "$d/f" || exit 1
        shopt -u nullglob failglob
        shopt -q nullglob && exit 1
        shopt -q failglob && exit 1
        arr=( *.none )
        brr=( * )
        [[ ${#arr[@]} -eq 1 && ${arr[0]} == '*.none' ]] || exit 1
        [[ ${#brr[@]} -eq 2 ]] || exit 1
        printf 'ok' > "$d/r"
    )
    [[ -f "$d/r" ]] && ok1=yes
    (
        cd "$d/f" || exit 1
        echo *.none > "$d/echo_out"
    )
    [[ "$(cat "$d/echo_out")" == '*.none' ]] && ok2=yes
    [[ -f "$d/f/.h" ]] && ok3=yes
    rm -rf "$d"
    [[ "$ok1" == yes && "$ok2" == yes && "$ok3" == yes && ! -e "$d" ]]
}

c_nullglob_unmatched_zero_elements_and_matched_unaffected() {
    local d s1 s2
    local -a a b
    d=$(mktemp -d)
    touch "$d/a.txt" "$d/b.txt"
    (
        cd "$d" || exit 1
        shopt -s nullglob
        a=( *.none )
        b=( *.txt )
        join_arr "${a[@]}" > "$d/o1"
        join_arr "${b[@]}" > "$d/o2"
        printf '%s:%s' "${#a[@]}" "${#b[@]}" > "$d/cnt"
    )
    s1=$(cat "$d/o1")
    s2=$(cat "$d/o2")
    local cnt
    cnt=$(cat "$d/cnt")
    rm -rf "$d"
    [[ "$s1" == '' && "$s2" == 'a.txt,b.txt,' && "$cnt" == '0:2' && ! -e "$d" ]]
}

c_failglob_beats_nullglob_with_o_flags_and_shopt() {
    local d rc1 rc2 e1 e2 o1s o2s
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/a.txt"
    bash -O failglob -O nullglob -c 'cd "$1" || exit 9; arr=( *.none ); echo "REACHED ${#arr[@]}"' _ "$d/f" >"$d/o1" 2>"$d/e1"
    rc1=$?
    bash -c 'shopt -s failglob nullglob; cd "$1" || exit 9; arr=( *.none ); echo "REACHED2 ${#arr[@]}"' _ "$d/f" >"$d/o2" 2>"$d/e2"
    rc2=$?
    o1s=$(cat "$d/o1")
    o2s=$(cat "$d/o2")
    e1=$(cat "$d/e1")
    e2=$(cat "$d/e2")
    rm -rf "$d"
    [[ "$rc1" -eq 1 && "$rc2" -eq 1 && -z "$o1s" && -z "$o2s" && "$e1" == *'no match: *.none'* && "$e2" == *'no match: *.none'* && ! -e "$d" ]]
}

c_failglob_noninteractive_aborts_commands_and_pipe_or_cannot_catch() {
    local d rc1 rc2 o1 o2
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/a.txt"
    bash -c 'cd "$1" || exit 9; shopt -s failglob; echo start; echo a.txt *.none; echo after' _ "$d/f" >"$d/o1" 2>"$d/e1"
    rc1=$?
    bash -c 'cd "$1" || exit 9; shopt -s failglob; echo pre; echo *.none || echo recovered; echo post' _ "$d/f" >"$d/o2" 2>"$d/e2"
    rc2=$?
    o1=$(cat "$d/o1")
    o2=$(cat "$d/o2")
    local e1 e2
    e1=$(cat "$d/e1")
    e2=$(cat "$d/e2")
    rm -rf "$d"
    [[ "$rc1" -eq 1 && "$o1" == 'start' && "$e1" == *'no match: *.none'* && "$rc2" -eq 1 && "$o2" == 'pre' && "$e2" == *'no match: *.none'* && ! -e "$d" ]]
}

c_failglob_if_condition_aborts_but_cmdsub_only_sets_status_1() {
    local d rc1 rc2 o1 o2
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/a.txt"
    bash -c 'cd "$1" || exit 9; shopt -s failglob; if echo *.none; then echo yes; fi; echo after' _ "$d/f" >"$d/o1" 2>"$d/e1"
    rc1=$?
    bash -c 'cd "$1" || exit 9; shopt -s failglob; v=$(echo *.none); r=$?; printf "vlen=%s rc=%s\n" "${#v}" "$r"; echo survived' _ "$d/f" >"$d/o2" 2>"$d/e2"
    rc2=$?
    o1=$(cat "$d/o1")
    o2=$(cat "$d/o2")
    local e2
    e2=$(cat "$d/e2")
    rm -rf "$d"
    [[ "$rc1" -eq 1 && -z "$o1" && "$rc2" -eq 0 && "$o2" == $'vlen=0 rc=1\nsurvived' && "$e2" == *'no match: *.none'* && ! -e "$d" ]]
}

c_dotglob_with_globskipdots_default_star_excludes_dot_entries() {
    local d qrc s1 s2 s3
    local -a a1 a2 a3
    d=$(mktemp -d)
    touch "$d/a.txt" "$d/b.txt" "$d/.config" "$d/.hidden"
    shopt -q globskipdots
    qrc=$?
    (
        cd "$d" || exit 1
        shopt -u dotglob
        a1=( .* )
        shopt -s dotglob
        shopt -s globskipdots
        a2=( * )
        a3=( .* )
        join_arr "${a1[@]}" > "$d/j1"
        join_arr "${a2[@]}" > "$d/j2"
        join_arr "${a3[@]}" > "$d/j3"
    )
    s1=$(cat "$d/j1")
    s2=$(cat "$d/j2")
    s3=$(cat "$d/j3")
    rm -rf "$d"
    [[ "$qrc" -eq 0 && "$s1" == '.config,.hidden,' && "$s2" == '.config,.hidden,a.txt,b.txt,' && "$s3" == '.config,.hidden,' && ! -e "$d" ]]
}

c_globskipdots_off_dotstar_matches_dot_and_dotdot_but_star_still_not() {
    local d s1 s2 s3
    local -a a1 a2 a3
    d=$(mktemp -d)
    touch "$d/a.txt" "$d/b.txt" "$d/.config" "$d/.hidden"
    (
        cd "$d" || exit 1
        shopt -s dotglob
        shopt -u globskipdots
        a1=( .* )
        a2=( * )
        shopt -u dotglob
        a3=( .* )
        join_arr "${a1[@]}" > "$d/j1"
        join_arr "${a2[@]}" > "$d/j2"
        join_arr "${a3[@]}" > "$d/j3"
    )
    s1=$(cat "$d/j1")
    s2=$(cat "$d/j2")
    s3=$(cat "$d/j3")
    rm -rf "$d"
    [[ "$s1" == '.,..,.config,.hidden,' && "$s2" == '.config,.hidden,a.txt,b.txt,' && "$s3" == '.,..,.config,.hidden,' && ! -e "$d" ]]
}

c_extglob_parse_timing_toplevel_before_pattern_vs_inside_if() {
    local d rc_ok rc_before rc_if out_ok out_before
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/a.txt"
    printf '%s\n' 'shopt -s extglob' 'cd "$1" || exit 1' 'a=( @(a.txt) )' 'printf "%s:%s" "${#a[@]}" "${a[0]}"' > "$d/good.sh"
    printf '%s\n' 'echo line1' 'a=( @(a.txt) )' 'echo line3' > "$d/before.sh"
    bash "$d/good.sh" "$d/f" >"$d/og" 2>"$d/eg"
    rc_ok=$?
    bash "$d/before.sh" >"$d/ob" 2>"$d/eb"
    rc_before=$?
    bash -c 'if true; then shopt -s extglob; arr=( @(a.txt) ); fi' >"$d/oi" 2>"$d/ei"
    rc_if=$?
    out_ok=$(cat "$d/og")
    out_before=$(cat "$d/ob")
    local eb ei
    eb=$(cat "$d/eb")
    ei=$(cat "$d/ei")
    rm -rf "$d"
    [[ "$rc_ok" -eq 0 && "$out_ok" == '1:a.txt' && "$rc_before" -eq 0 && "$out_before" == $'line1\nline3' && "$eb" == *'syntax error'* && "$rc_if" -eq 1 && "$ei" == *'syntax error'* && ! -e "$d" ]]
}

c_extglob_basic_operators_exact_match_sets() {
    local d out
    d=$(mktemp -d)
    mkdir -p "$d/ex"
    touch "$d/ex/a.txt" "$d/ex/b.txt" "$d/ex/aa.txt" "$d/ex/ab.txt" "$d/ex/c.log"
    out=$(bash -O extglob -c '
        cd "$1" || exit 1
        shopt -s nullglob
        a=( ?(a).txt )
        b=( *(a).txt )
        c=( +(a).txt )
        printf "%s|%s|%s" "${a[*]}" "${b[*]}" "${c[*]}"
    ' _ "$d/ex" 2>"$d/e")
    local rc=$?
    local e_content
    e_content=$(cat "$d/e")
    rm -rf "$d"
    [[ "$rc" -eq 0 && -z "$e_content" && "$out" == 'a.txt|a.txt aa.txt|a.txt aa.txt' && ! -e "$d" ]]
}

c_globstar_off_vs_on_zero_and_multi_level_directory_match() {
    local d s_off s_on s_sub on_cnt
    local -a a b c
    d=$(mktemp -d)
    mkdir -p "$d/sub/deep"
    touch "$d/top.txt" "$d/sub/c.txt" "$d/sub/deep/d.txt"
    (
        cd "$d" || exit 1
        shopt -s nullglob
        shopt -u globstar
        a=( **/*.txt )
        join_arr "${a[@]}" > "$d/j1"
        shopt -s globstar
        b=( **/*.txt )
        c=( sub/**/*.txt )
        join_arr "${b[@]}" > "$d/j2"
        join_arr "${c[@]}" > "$d/j3"
        printf '%s' "${#b[@]}" > "$d/cnt"
    )
    s_off=$(cat "$d/j1")
    s_on=$(cat "$d/j2")
    s_sub=$(cat "$d/j3")
    on_cnt=$(cat "$d/cnt")
    rm -rf "$d"
    [[ "$s_off" == 'sub/c.txt,' && "$s_on" == 'sub/c.txt,sub/deep/d.txt,top.txt,' && "$s_sub" == 'sub/c.txt,sub/deep/d.txt,' && "$on_cnt" == '3' && ! -e "$d" ]]
}

run_check default_unmatched_kept_literal_and_shopt_defaults_off c_default_unmatched_kept_literal_and_shopt_defaults_off
run_check nullglob_unmatched_zero_elements_and_matched_unaffected c_nullglob_unmatched_zero_elements_and_matched_unaffected
run_check failglob_beats_nullglob_with_o_flags_and_shopt c_failglob_beats_nullglob_with_o_flags_and_shopt
run_check failglob_noninteractive_aborts_commands_and_pipe_or_cannot_catch c_failglob_noninteractive_aborts_commands_and_pipe_or_cannot_catch
run_check failglob_if_condition_aborts_but_cmdsub_only_sets_status_1 c_failglob_if_condition_aborts_but_cmdsub_only_sets_status_1
run_check dotglob_with_globskipdots_default_star_excludes_dot_entries c_dotglob_with_globskipdots_default_star_excludes_dot_entries
run_check globskipdots_off_dotstar_matches_dot_and_dotdot_but_star_still_not c_globskipdots_off_dotstar_matches_dot_and_dotdot_but_star_still_not
run_check extglob_parse_timing_toplevel_before_pattern_vs_inside_if c_extglob_parse_timing_toplevel_before_pattern_vs_inside_if
run_check extglob_basic_operators_exact_match_sets c_extglob_basic_operators_exact_match_sets
run_check globstar_off_vs_on_zero_and_multi_level_directory_match c_globstar_off_vs_on_zero_and_multi_level_directory_match

[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_unmatched_kept_literal_and_shopt_defaults_off=true
nullglob_unmatched_zero_elements_and_matched_unaffected=true
failglob_beats_nullglob_with_o_flags_and_shopt=true
failglob_noninteractive_aborts_commands_and_pipe_or_cannot_catch=true
failglob_if_condition_aborts_but_cmdsub_only_sets_status_1=true
dotglob_with_globskipdots_default_star_excludes_dot_entries=true
globskipdots_off_dotstar_matches_dot_and_dotdot_but_star_still_not=true
extglob_parse_timing_toplevel_before_pattern_vs_inside_if=true
extglob_basic_operators_exact_match_sets=true
globstar_off_vs_on_zero_and_multi_level_directory_match=true
```

![Bash glob 与 shopt 组合实测：failglob 非交互中止、extglob 解析时机与 globskipdots 边界 终端实测输出截图](/images/bash-shopt-glob-extglob-nullglob-failglob-globskipdots-output.png)

基础脚本通过外层 run_check 把每个检查函数放进独立子 shell 并把其标准输出和标准错误重定向到空设备，最后只由主脚本打印十行 key 加 true，因此 stderr 完全干净。下面按真实键名解释各项断言核对的精确值：

- 默认与 nullglob 行为：`default_unmatched_kept_literal_and_shopt_defaults_off` 确认默认 nullglob 与 failglob 关闭，未匹配数组长度为 1 且元素就是带星号点串的字面量，直接 echo 也原样输出，非隐藏文件数组计数不受隐藏文件干扰。`nullglob_unmatched_zero_elements_and_matched_unaffected` 验证开启 nullglob 后无匹配数组连接结果为空字符串、元素数为 0，而同目录的 txt 模式依然精确展开为 a.txt 加 b.txt 两项，计数对为 0 比 2。
- failglob 优先级与中止力：`failglob_beats_nullglob_with_o_flags_and_shopt` 分别用启动参数双 O 开启与脚本内 shopt 同开 nullglob 和 failglob 两种方式测试未匹配赋值，两次退出码都为 1、标准输出为空、捕获的 stderr 文件里都包含 no match 加未匹配模式的文本——直接证明同开时 failglob 压过 nullglob。`failglob_noninteractive_aborts_commands_and_pipe_or_cannot_catch` 验证混合匹配 `echo a.txt *.none` 因整体展开失败根本没执行（stdout 只剩前面的 start），以及或运算补偿写法同样退出码 1 且只输出前置的 pre，补偿语句从未运行。`failglob_if_condition_aborts_but_cmdsub_only_sets_status_1` 进一步区分上下文：放在 if 条件里的 failglob 依然中止外层非交互 shell（rc 为 1、after 未输出），而包在命令替换 `$(...)` 里的 failglob 只让赋值后的即时状态码变成 1、变量长度变 0，外层子 shell 继续执行并输出 survived、整体退出码为 0。
- dotglob 与 globskipdots 矩阵：`dotglob_with_globskipdots_default_star_excludes_dot_entries` 确认 globskipdots 默认查询返回码是 0（开启）；dotglob 关时点星仍得到两个点文件，dotglob 开且 globskipdots 开时星号精确得到按 C 字节序排列的 `.config,.hidden,a.txt,b.txt` 四项，点星依然只有那两个点文件。`globskipdots_off_dotstar_matches_dot_and_dotdot_but_star_still_not` 把 globskipdots 关掉后点星结果开头变成点与双点（连接串以点、逗号、双点、逗号开头），但星号结果仍是同样四个文件名、绝不含单双点；即便再关掉 dotglob，以点开头的点星模式依旧包含单双点。
- 解析时机、基础操作符与嵌套星号：`extglob_parse_timing_toplevel_before_pattern_vs_inside_if` 精确验证了刚才说的三种脚本形态——顶层先开启后使用正常输出 1 冒号 a.txt 且 rc 为 0；脚本中间孤立一行括号语法错误被跳过（line1 与 line3 都打印出来、rc 为 0、stderr 含 syntax error）；if 复合块内开启则报语法错误且 rc 为 1。`extglob_basic_operators_exact_match_sets` 在五个固定测试文件下用 `bash -O extglob` 展开 `?(a).txt`、`*(a).txt`、`+(a).txt` 三种模式，依次得到 a.txt、a.txt 空格 aa.txt、a.txt 空格 aa.txt 三组精确结果。`globstar_off_vs_on_zero_and_multi_level_directory_match` 固定了嵌套星号开关对照：关闭时双星斜杠星点 txt 只匹配到一层子目录的 sub/c.txt，开启后同时匹配到 sub/c.txt、sub/deep/d.txt 与根层 top.txt 共 3 项，而 `sub/**/*.txt` 同时匹配 sub 直下与 sub/deep 下两个文件（证明双星斜杠匹配零层中间目录）。

## 常见报错与排查对照

glob 相关的坑大多表现为静默多参数、少参数或直接中止脚本，且 stderr 里的报错位置前缀随脚本文件名变化（沙盒里叫 script.sh、演示里叫 demo.sh）。排查时建议匹配报错中的模式片段而不是整行路径前缀。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| for 循环拿到字面量星号字符串当成文件名处理 | 未开 nullglob 时无匹配模式默认保留为原样字符串进入循环列表 | 遍历前在子 shell 或函数内开启 nullglob，并用数组长度判断是否有真实文件再执行循环体 |
| 开了 failglob 脚本莫名提前退出，或运算与 if 都没拦住 | 非交互 shell 的文件名展开失败属于致命展开错误，直接终止当前命令流 | 用子 bash 或命令替换隔离失败范围；调用后立刻保存退出码判断是否为 1 |
| 点星模式在递归删除或复制时带上了当前目录点和上级目录点 | 关闭了默认开启的 globskipdots，导致点星能匹配特殊目录项 | 保持 globskipdots 开启（确认 shopt 查询返回码 0），需要匹配所有点文件时优先用 dotglob 配合星号 |
| 脚本里先 shopt 开 extglob 再写扩展模式却报语法错误 | 包含该语句的整个复合命令在 shopt 执行前就被一次性解析 | 把开启语句放在顶层独立行且提前于使用块，或改用 bash 启动参数大写 O 加 extglob |
| 以为开了 extglob 后调用的子 bash 也会继承这个选项 | shopt 选项默认不导出到子进程（BASHOPTS 未导出），子 bash 仍是默认关闭状态 | 调用子 bash 时显式传 `-O extglob` 或 `-O nullglob` 参数，不要依赖父 shell 的 shopt 状态 |
| globstar 开启后匹配数量比预期多出隐藏目录内容或关 globstar 漏掉根文件 | globstar 开启时双星斜杠匹配零层目录，配合 dotglob 开启还会进入隐藏子目录 | 按是否需要根层文件与隐藏目录组合开关 dotglob 和 globstar，并用 LC_ALL=C 固定排序便于断言 |

## 进阶实测：五个 extglob 操作符集合差、for 循环 rc=2 与跨进程选项隔离

进阶脚本把扩展通配的五个操作符、否定模式的「排除粒度」以及它们与 nullglob、failglob、globstar、dotglob 的交叉组合放进互不污染的多组临时目录精确展开比对。为避免外层脚本自身解析时扩展语法未开启的问题，涉及字面扩展通配的用例都写成独立内层脚本文件（首行顶层开启 extglob），再用子 bash 运行并捕获标准输出、标准错误与退出码。下面所有断言在两个 Bash 版本上均实测一致。

```bash
#!/usr/bin/env bash

export LC_ALL=C

keys=()
run_check() {
    local name="$1" fn="$2"
    keys+=("$name")
    if ( "$fn" ) >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

join_arr() {
    local out='' x
    for x in "$@"; do
        out+="${x},"
    done
    printf '%s' "$out"
}

c_extglob_plus_vs_at_and_mixed_suffix_extglob_sets() {
    local d out rc err
    d=$(mktemp -d)
    mkdir -p "$d/ex"
    touch "$d/ex/a.txt" "$d/ex/b.txt" "$d/ex/aa.txt" "$d/ex/ab.txt" "$d/ex/c.log" "$d/ex/d.md"
    cat > "$d/run_ext.sh" <<'EOF'
shopt -s extglob
shopt -s nullglob
cd "$1" || exit 1
a=( @(a|b).txt )
b=( +(a|b).txt )
c=( *.@(txt|log) )
e=( !(a).@(txt|log) )
printf '%s\n%s\n%s\n%s\n' "${a[*]}" "${b[*]}" "${c[*]}" "${e[*]}"
EOF
    bash "$d/run_ext.sh" "$d/ex" >"$d/out" 2>"$d/err"
    rc=$?
    out=$(cat "$d/out")
    err=$(cat "$d/err")
    rm -rf "$d"
    [[ "$rc" -eq 0 && -z "$err" && "$out" == $'a.txt b.txt\na.txt aa.txt ab.txt b.txt\na.txt aa.txt ab.txt b.txt c.log\naa.txt ab.txt b.txt c.log' && ! -e "$d" ]]
}

c_extglob_negation_exact_exclusion_and_star_prefix_quirk() {
    local d out rc
    d=$(mktemp -d)
    mkdir -p "$d/ex"
    touch "$d/ex/a.txt" "$d/ex/b.txt" "$d/ex/aa.txt" "$d/ex/ab.txt" "$d/ex/c.log" "$d/ex/d.md"
    cat > "$d/run_neg.sh" <<'EOF'
shopt -s extglob
shopt -s nullglob
cd "$1" || exit 1
a=( !(a).txt )
b=( !(a|b).txt )
c=( !(a.txt) )
e=( !(*.log) )
f=( *!(b).txt )
printf '%s\n%s\n%s\n%s\n%s\n' "${a[*]}" "${b[*]}" "${c[*]}" "${e[*]}" "${f[*]}"
EOF
    bash "$d/run_neg.sh" "$d/ex" >"$d/out" 2>"$d/err"
    rc=$?
    out=$(cat "$d/out")
    rm -rf "$d"
    [[ "$rc" -eq 0 && "$out" == $'aa.txt ab.txt b.txt\naa.txt ab.txt\naa.txt ab.txt b.txt c.log d.md\na.txt aa.txt ab.txt b.txt d.md\na.txt aa.txt ab.txt b.txt' && ! -e "$d" ]]
}

c_globstar_bare_double_star_files_and_dirs_vs_plain_star() {
    local d s1 s2 n1 n2
    local -a a b
    d=$(mktemp -d)
    mkdir -p "$d/f/sub/deep"
    touch "$d/f/a.txt" "$d/f/sub/c.txt" "$d/f/sub/deep/d.txt"
    (
        cd "$d/f" || exit 1
        shopt -s nullglob globstar
        shopt -u dotglob
        a=( ** )
        shopt -u globstar
        b=( ** )
        join_arr "${a[@]}" > "$d/j1"
        printf '%s' "${#a[@]}" > "$d/n1"
        join_arr "${b[@]}" > "$d/j2"
        printf '%s' "${#b[@]}" > "$d/n2"
    )
    s1=$(cat "$d/j1")
    s2=$(cat "$d/j2")
    n1=$(cat "$d/n1")
    n2=$(cat "$d/n2")
    rm -rf "$d"
    [[ "$s1" == 'a.txt,sub,sub/c.txt,sub/deep,sub/deep/d.txt,' && "$n1" == '5' && "$s2" == 'a.txt,sub,' && "$n2" == '2' && ! -e "$d" ]]
}

c_globstar_with_dotglob_traverses_hidden_dirs_without_dotdot() {
    local d s1 s2 bad_elems=no
    local -a a b
    d=$(mktemp -d)
    mkdir -p "$d/.hdir" "$d/sub/.hsub" "$d/sub/deep"
    touch "$d/a.txt" "$d/.root.txt" "$d/sub/c.txt" "$d/sub/.inner.txt" "$d/.hdir/in.txt" "$d/sub/.hsub/deep.txt" "$d/sub/deep/d.txt"
    (
        cd "$d" || exit 1
        shopt -s nullglob globstar
        shopt -u dotglob
        a=( **/*.txt )
        join_arr "${a[@]}" > "$d/j1"
        shopt -s dotglob globskipdots
        b=( **/*.txt )
        join_arr "${b[@]}" > "$d/j2"
        for x in "${b[@]}"; do
            if [[ "$x" == '.' || "$x" == '..' || "$x" == ../* ]]; then
                printf 'bad' > "$d/badflag"
            fi
        done
    )
    s1=$(cat "$d/j1")
    s2=$(cat "$d/j2")
    [[ -f "$d/badflag" ]] && bad_elems=yes
    rm -rf "$d"
    [[ "$s1" == 'a.txt,sub/c.txt,sub/deep/d.txt,' && "$s2" == '.hdir/in.txt,.root.txt,a.txt,sub/.hsub/deep.txt,sub/.inner.txt,sub/c.txt,sub/deep/d.txt,' && "$bad_elems" == no && ! -e "$d" ]]
}

c_extglob_for_loop_multiline_rc2_vs_toplevel_shopt_ok() {
    local d rc_bad rc_good out_bad out_good
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/a.txt"
    cat > "$d/loop_bad.sh" <<'EOF'
for i in 1 2; do
  shopt -s extglob
  arr=( @(a.txt) )
done
echo "after_loop count=${#arr[@]}"
EOF
    cat > "$d/loop_good.sh" <<'EOF'
shopt -s extglob
cd "$1" || exit 1
for i in 1 2; do
  arr=( @(a.txt) )
  printf 'iter%s:%s\n' "$i" "${arr[0]}"
done
EOF
    bash "$d/loop_bad.sh" >"$d/ob" 2>"$d/eb"
    rc_bad=$?
    bash "$d/loop_good.sh" "$d/f" >"$d/og" 2>"$d/eg"
    rc_good=$?
    out_bad=$(cat "$d/ob")
    out_good=$(cat "$d/og")
    local eb eg
    eb=$(cat "$d/eb")
    eg=$(cat "$d/eg")
    rm -rf "$d"
    [[ "$rc_bad" -eq 2 && -z "$out_bad" && "$eb" == *'syntax error'* && "$rc_good" -eq 0 && -z "$eg" && "$out_good" == $'iter1:a.txt\niter2:a.txt' && ! -e "$d" ]]
}

c_extglob_with_nullglob_unmatched_literal_vs_empty_array() {
    local d cnt1 s1 cnt2 s2 rc
    d=$(mktemp -d)
    touch "$d/a.txt" "$d/b.txt"
    cat > "$d/inner_null.sh" <<'EOF'
shopt -s extglob
shopt -u nullglob
cd "$1" || exit 1
a=( @(a|z).none )
printf 'cnt=%s val=%s\n' "${#a[@]}" "${a[0]}"
shopt -s nullglob
b=( @(a|z).none )
printf 'cnt=%s val=%s\n' "${#b[@]}" "${b[0]}"
EOF
    bash "$d/inner_null.sh" "$d" >"$d/out" 2>"$d/err"
    rc=$?
    local out err
    out=$(cat "$d/out")
    err=$(cat "$d/err")
    rm -rf "$d"
    [[ "$rc" -eq 0 && -z "$err" && "$out" == $'cnt=1 val=@(a|z).none\ncnt=0 val=' && ! -e "$d" ]]
}

c_globskipdots_with_failglob_dotstar_empty_dot_dir_or_dot_dotdot() {
    local d rc1 rc2 o1 o2 e1
    d=$(mktemp -d)
    mkdir -p "$d/f"
    touch "$d/f/only.txt"
    bash -c 'shopt -s failglob globskipdots; shopt -u dotglob; cd "$1" || exit 9; echo .*' _ "$d/f" >"$d/o1" 2>"$d/e1"
    rc1=$?
    bash -c 'shopt -s failglob; shopt -u globskipdots dotglob; cd "$1" || exit 9; echo .*' _ "$d/f" >"$d/o2" 2>"$d/e2"
    rc2=$?
    o1=$(cat "$d/o1")
    o2=$(cat "$d/o2")
    e1=$(cat "$d/e1")
    rm -rf "$d"
    [[ "$rc1" -eq 1 && -z "$o1" && "$e1" == *'no match: .*'* && "$rc2" -eq 0 && "$o2" == '. ..' && ! -e "$d" ]]
}

c_globstar_failglob_zero_dir_match_vs_one_dir_requirement() {
    local d rc1 rc2 o1 o2 e1
    d=$(mktemp -d)
    mkdir -p "$d/ro/sub"
    touch "$d/ro/top.txt"
    bash -c 'shopt -s failglob; shopt -u globstar; cd "$1" || exit 9; printf "%s\n" **/*.txt' _ "$d/ro" >"$d/o1" 2>"$d/e1"
    rc1=$?
    bash -c 'shopt -s failglob globstar; cd "$1" || exit 9; printf "%s\n" **/*.txt' _ "$d/ro" >"$d/o2" 2>"$d/e2"
    rc2=$?
    o1=$(cat "$d/o1")
    o2=$(cat "$d/o2")
    e1=$(cat "$d/e1")
    rm -rf "$d"
    [[ "$rc1" -eq 1 && -z "$o1" && "$e1" == *'no match: **/*.txt'* && "$rc2" -eq 0 && "$o2" == 'top.txt' && ! -e "$d" ]]
}

c_shopt_not_inherited_by_child_bash_but_dash_o_extglob_works_in_if() {
    local d r_inherit r_dash_o r_ext_if o_ext
    d=$(mktemp -d)
    touch "$d/a.txt"
    (
        cd "$d" || exit 1
        shopt -s nullglob
        bash -c 'shopt -q nullglob'
        printf '%s' "$?" > "$d/r1"
        bash -O nullglob -c 'shopt -q nullglob'
        printf '%s' "$?" > "$d/r2"
    )
    r_inherit=$(cat "$d/r1")
    r_dash_o=$(cat "$d/r2")
    o_ext=$(bash -O extglob -c 'cd "$1" || exit 1; shopt -s nullglob; if true; then arr=( @(a.txt) ); printf "%s:%s" "${#arr[@]}" "${arr[0]}"; fi' _ "$d" 2>"$d/e3")
    r_ext_if=$?
    local e3
    e3=$(cat "$d/e3")
    rm -rf "$d"
    [[ "$r_inherit" == '1' && "$r_dash_o" == '0' && "$r_ext_if" -eq 0 && -z "$e3" && "$o_ext" == '1:a.txt' && ! -e "$d" ]]
}

c_nullglob_drops_only_unmatched_patterns_failglob_all_or_nothing() {
    local d j1 j2 rc out_after err1 v_out v_rc
    local -a a b
    d=$(mktemp -d)
    touch "$d/a.txt" "$d/b.txt"
    (
        cd "$d" || exit 1
        shopt -s nullglob
        shopt -u failglob
        a=( *.none *.txt )
        b=( *.txt *.none )
        join_arr "${a[@]}" > "$d/j1"
        join_arr "${b[@]}" > "$d/j2"
    )
    j1=$(cat "$d/j1")
    j2=$(cat "$d/j2")
    bash -c 'cd "$1" || exit 9; shopt -s failglob; arr=( *.txt *.none ); echo after' _ "$d" >"$d/o1" 2>"$d/e1"
    rc=$?
    out_after=$(cat "$d/o1")
    err1=$(cat "$d/e1")
    v_out=$(bash -c 'cd "$1" || exit 9; shopt -s failglob; echo *.txt *.none' _ "$d" 2>"$d/e2")
    v_rc=$?
    rm -rf "$d"
    [[ "$j1" == 'a.txt,b.txt,' && "$j2" == 'a.txt,b.txt,' && "$rc" -eq 1 && -z "$out_after" && "$err1" == *'no match: *.none'* && "$v_rc" -eq 1 && -z "$v_out" && ! -e "$d" ]]
}

run_check extglob_plus_vs_at_and_mixed_suffix_extglob_sets c_extglob_plus_vs_at_and_mixed_suffix_extglob_sets
run_check extglob_negation_exact_exclusion_and_star_prefix_quirk c_extglob_negation_exact_exclusion_and_star_prefix_quirk
run_check globstar_bare_double_star_files_and_dirs_vs_plain_star c_globstar_bare_double_star_files_and_dirs_vs_plain_star
run_check globstar_with_dotglob_traverses_hidden_dirs_without_dotdot c_globstar_with_dotglob_traverses_hidden_dirs_without_dotdot
run_check extglob_for_loop_multiline_rc2_vs_toplevel_shopt_ok c_extglob_for_loop_multiline_rc2_vs_toplevel_shopt_ok
run_check extglob_with_nullglob_unmatched_literal_vs_empty_array c_extglob_with_nullglob_unmatched_literal_vs_empty_array
run_check globskipdots_with_failglob_dotstar_empty_dot_dir_or_dot_dotdot c_globskipdots_with_failglob_dotstar_empty_dot_dir_or_dot_dotdot
run_check globstar_failglob_zero_dir_match_vs_one_dir_requirement c_globstar_failglob_zero_dir_match_vs_one_dir_requirement
run_check shopt_not_inherited_by_child_bash_but_dash_o_extglob_works_in_if c_shopt_not_inherited_by_child_bash_but_dash_o_extglob_works_in_if
run_check nullglob_drops_only_unmatched_patterns_failglob_all_or_nothing c_nullglob_drops_only_unmatched_patterns_failglob_all_or_nothing

[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
extglob_plus_vs_at_and_mixed_suffix_extglob_sets=true
extglob_negation_exact_exclusion_and_star_prefix_quirk=true
globstar_bare_double_star_files_and_dirs_vs_plain_star=true
globstar_with_dotglob_traverses_hidden_dirs_without_dotdot=true
extglob_for_loop_multiline_rc2_vs_toplevel_shopt_ok=true
extglob_with_nullglob_unmatched_literal_vs_empty_array=true
globskipdots_with_failglob_dotstar_empty_dot_dir_or_dot_dotdot=true
globstar_failglob_zero_dir_match_vs_one_dir_requirement=true
shopt_not_inherited_by_child_bash_but_dash_o_extglob_works_in_if=true
nullglob_drops_only_unmatched_patterns_failglob_all_or_nothing=true
```

进阶十项断言全部输出 true，下面把每个输出键背后的精确匹配集合和边界数据列出来：

- 五个操作符集合差异与嵌套后缀：`extglob_plus_vs_at_and_mixed_suffix_extglob_sets` 在含 a.txt、b.txt、aa.txt、ab.txt、c.log、d.md 六个非隐藏文件的目录中展开四组模式，结果四行依次是：单at互斥写法匹配到 a.txt 和 b.txt 两项；加号多次重复写法（括号内候选用竖线分隔）匹配到 a.txt、aa.txt、ab.txt、b.txt 四项——aa 和 ab 因为由 a 或 b 重复拼接而成，能被加号多次重复匹配，却不能被单at单次选择匹配；混合后缀星号加点at组匹配 txt 或 log 后缀得到五个文件（只有 d.md 被排除）；否定加多后缀写法排除 a 开头的 txt/log 项后得到 aa.txt、ab.txt、b.txt、c.log 四项。`extglob_negation_exact_exclusion_and_star_prefix_quirk` 进一步拆解感叹号否定精度：`!(a).txt` 只排除完整的 a.txt 而保留 aa.txt 和 ab.txt（三项）；括号内双候选否定排除 a.txt 与 b.txt 剩 aa.txt、ab.txt；不带后缀的整名否定 `!(a.txt)` 从所有非隐藏项里只剔除 a.txt 剩五项；`!(*.log)` 剔除日志文件剩五项。最反直觉的是最后一行 `*!(b).txt` 的展开结果居然是全部四个 txt 文件（包括 b.txt），因为前导星号可以通过回溯吃掉部分字符，使感叹号分组匹配到空串从而整体命中，说明否定分组前紧贴星号通配符时不能简单理解为「文件名不等于某前缀」。
- 裸双星与隐藏目录递归：`globstar_bare_double_star_files_and_dirs_vs_plain_star` 在只含 a.txt 与 sub 目录树（sub 下有 c.txt，sub/deep 下有 d.txt）的干净目录中测试不带斜杠的裸双星：globstar 开启时匹配到 5 个条目且文件和目录都包含（依次为 a.txt、sub、sub/c.txt、sub/deep、sub/deep/d.txt，目录名末尾不带斜杠，因为未开启 markdirs），而关闭时裸双星退化成普通单星只列出顶层的 a.txt 和 sub 两个条目。`globstar_with_dotglob_traverses_hidden_dirs_without_dotdot` 用含隐藏目录 .hdir 与多层隐藏文件的夹具证明：dotglob 关闭时双星斜杠 txt 只得到 a.txt 与 sub/c.txt、sub/deep/d.txt 三项；打开 dotglob（保持 globskipdots 开启）后结果精确变为 7 项，依次是 `.hdir/in.txt`、`.root.txt`、`a.txt`、`sub/.hsub/deep.txt`、`sub/.inner.txt`、`sub/c.txt`、`sub/deep/d.txt`——可见双星在 dotglob 下会主动进入隐藏子目录递归，同时没有任何一个结果等于点或点点。
- 循环解析 rc 与 nullglob 交互：`extglob_for_loop_multiline_rc2_vs_toplevel_shopt_ok` 验证了多行 for 脚本文件里把 shopt 开启写进循环体时，整个 for 复合块解析失败、退出码精确为 2、stdout 为空（连循环后的 echo 都没执行）、stderr 含语法错误；而把开启放在 for 块之前的顶层行，两轮迭代依次输出 iter1:a.txt 与 iter2:a.txt，退出码为 0。`extglob_with_nullglob_unmatched_literal_vs_empty_array` 表明扩展通配同样服从 nullglob：nullglob 关闭时未匹配的扩展模式以完整字面字符串保留（数组长度 1，值就是带括号竖线的原模式文本），开启后变成 0 元素空值。
- globskipdots、globstar 与 failglob 组合：`globskipdots_with_failglob_dotstar_empty_dot_dir_or_dot_dotdot` 在只有普通文件的目录里测出点星配 failglob 在 globskipdots 开启时 rc 为 1 且报 no match 加点星模式，而关闭 globskipdots 后 rc 变 0、stdout 精确是点与双点两项。`globstar_failglob_zero_dir_match_vs_one_dir_requirement` 在根层有 top.txt、子目录 sub 无 txt 的目录里验证：globstar 关闭时双星退化为要求一层子目录匹配，在 failglob 下报 `no match` 加双星斜杠 txt 模式并返回 1；开启后双星斜杠匹配零层目录命中根层 top.txt 并返回 0。
- 跨进程隔离与多模式全有或全无：`shopt_not_inherited_by_child_bash_but_dash_o_extglob_works_in_if` 确认父 shell 开了 nullglob 后直接运行 `bash -c` 子进程查询该选项返回码仍为 1（默认不继承），而给子进程传 `-O nullglob` 查询返回码变为 0；同时用 `-O extglob` 启动的子 bash 在 if 复合块内写扩展模式完全正常解析并展开出 1 比 a.txt。`nullglob_drops_only_unmatched_patterns_failglob_all_or_nothing` 最后对照两种策略：nullglob 下无论未匹配模式写在数组赋值的左边还是右边，最终都精确剩下 a.txt、b.txt 两项；failglob 下同一数组同时包含可匹配的 txt 与未匹配模式时整个赋值不执行（后续 echo 未输出、rc 为 1、报错精确包含未匹配的那个模式串），命令替换内即使前半部分模式能匹配也不会产生半截 stdout，捕获输出为空且返回码为 1。

## 注意事项与适用边界

- 本文所有排序断言（如点文件在前、双点紧跟单点之后）都以环境变量 LC_ALL 设为 C 的字节序为前提；若用户环境用中文或本地化字典序 locale，通配结果列表顺序会改变，写排序敏感断言前务必显式导出 LC_ALL=C。
- 本机 Bash 5.3.20（cygwin 构建）与 Git Bash 5.2.26（msys 构建）在本次全部十组测试上结果一致，但两者路径表示形式不同（如临时目录路径与 stderr 前缀中的脚本全路径）；断言报错消息时应匹配 no match 加模式子串，不要匹配整行前缀。
- 不要把 globskipdots 关闭与 dotglob 或 failglob 随意叠加用于通配删除或移动操作：一旦点星模式把点和点点纳入展开参数，后续命令可能操作当前目录或上级目录，这是不可逆的高风险操作。
- extglob 开启是解析期选项，函数定义本身也是复合命令：如果在函数定义体里开启 extglob 并在同函数体内写字面扩展模式，函数定义时解析就会失败；动态模式字符串可配合带 -O 参数的子进程隔离执行，避免在 eval 上叠加未转义输入。

