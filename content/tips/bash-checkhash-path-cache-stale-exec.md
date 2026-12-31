---
title: Bash checkhash 缓存失效与 PATH 重赋值清空哈希实测
slug: bash-checkhash-path-cache-stale-exec
summary: Bash 哈希缓存存路径字符串，checkhash 决定旧路径消失后回退还是报 127
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-12-29'
publishedAt: '2026-12-29'
tags:
- bash
- checkhash
- git
- shell
---

本文实测 Bash 的 checkhash 选项如何决定命令哈希缓存指向的文件消失后是报错还是重搜 PATH，以及哪些看似无害的操作会悄悄清空缓存。

在交互终端或长生命周期脚本里，Bash 为了省去每次查找外部命令的开销，会把命令名对应到的可执行文件路径记进哈希表，后续直接拿缓存路径执行。默认情况下 checkhash 选项是关闭的（shopt -q checkhash 返回码为 1，shopt -p 打印关闭状态），此时 Bash 对缓存路径抱有绝对信任：一旦该路径上的文件被移走或改名，Shell 不会自动退回 PATH 重新搜索，而是直接尝试 exec 并报退出码 127。打开 checkhash（执行 shopt -s checkhash）后，Bash 在使用缓存路径前会先检查它是否可用；发现原文件不存在时会退回正常的 PATH 搜索，如果路径列表里还有其他同名可执行文件，就执行后者并成功返回。这里的边界必须说清楚：回退的前提是 PATH 里确实存在替代候选，若缓存命令只在被移走的目录里存在，即使开启 checkhash 也照样以 127 失败。另外本文所有工具都是临时目录下自制的可执行小脚本，绝不触碰系统命令，也不用任何手工向哈希表注入条目的手段，确保每次实验的起点都是真实查找产生的缓存。

实验准备阶段有三个比 checkhash 本身更容易翻车的 Bash 习惯。第一是自定义 PATH 时必须保留原始系统 PATH 变量，写成新目录加上原 PATH 的形式，否则 mv、chmod 等外部命令自己都找不到。第二是让 Bash 写入缓存的那一次执行必须在当前 shell 里直接运行并重定向标准输出到文件，不能放在命令替换里执行——命令替换在子 shell 中运行，子 shell 里产生的哈希更新随子 shell 退出而丢失，外层哈希表根本查不到记录。第三是在测哈希缓存期间绝对不要再给 PATH 赋值。实测发现，哪怕赋的值与原 PATH 字符串一字不差（包括只加 export 的同值赋值或简单加引号赋值），Bash 也会把哈希表整个清空；把目录顺序调换后重新赋值同样立即清空。相比之下，单纯切换当前工作目录并不会清空哈希表，开关 checkhash 本身也不会清空哈希表。这个「重赋值即清表」的机制解释了很多经验贴里改了 PATH 后旧缓存行为变化的根源，也是设计沙盒脚本时最容易毁掉测试前提的暗坑。

还有一个进阶层面最容易漏掉的细节：哈希缓存按进程和子 shell 隔离，更新哈希条目的结果保存在执行查找的那个 shell 进程里。实测开启 checkhash 后让缓存命令回退到第二个目录执行，如果在当前子 shell 里直接运行命令，执行结束后立刻用 hash -t 查看，条目已经指向第二个目录；如果把命令额外包在一层圆括号子 shell 里运行，虽然输出与退出码完全相同，但外层子 shell 再看 hash -t 时条目仍指向原来的失效路径，因为回退时的哈希更新只写进了内层子 shell 的私有副本。同理，普通 fork 出来的圆括号子 shell 会继承父 shell 的哈希表和 shopt 设置副本，子 shell 内的修改不污染父 shell；而通过 exec 新启动的外部 Bash 子进程既不继承父进程的哈希表，也不继承在会话里临时打开的 checkhash 选项，即使父进程变量 BASHOPTS 里已经能看到这个名字。本篇两个沙盒脚本除了在当前 Bash 5.3.20 下逐项断言外，还把这些核心场景放进 Git Bash 5.2.26 子进程独立运行，验证两边标准错误为空且关键结果逐字节一致。

## 操作与核心参数

下面这段核心代码在 Git Bash 5.2.26 与 Cygwin Bash 5.3.20 双端都能直接运行，开头固定 LC_ALL 为 C 保证错误文本语言稳定，保存原始 PATH 后用 mktemp -d 创建独立临时目录并注册退出清理。第一组检查默认选项状态：shopt -q checkhash 后立刻读取返回码打印为 1，确认本机默认未开启。第二组在独立子 shell 中给 d1 目录下的 toolx 建立缓存，随后执行同值 PATH 重赋值，打印重赋值前后 hash -t 的返回码从 0 变成 1，直观证明清表副作用。

第三组循环对照关闭与开启 checkhash 两种模式：每次都把自定义 PATH 设为 d1、d2 加原 PATH 后不再改动，先在当前 shell 直接执行 toolx 写入指向 d1 的缓存，再用 mv 把整个 d1 目录改名移走（注意不改 PATH），接着在当前子 shell 里直接执行 toolx 并捕获返回码、标准输出与哈希指向。关闭时输出 mode 为 off、rc 为 127、out 为空且 hash_dir 停在 d1；开启时输出 mode 为 on、rc 为 0、out 为 TOOL2 且 hash_dir 变为 d2。每个模式结束前把目录名改回原样供下一轮使用，最外层逐个检查所有子 shell 的错误捕获文件大小必须为 0，保证脚本 stderr 一滴不漏。

```bash
export LC_ALL=C
orig_path=$PATH
td=$(mktemp -d) || exit 1
trap 'rm -rf "$td"' EXIT
mkdir -p "$td/d1" "$td/d2"
printf '#!/bin/sh\nprintf "TOOL1\\n"\n' > "$td/d1/toolx"
printf '#!/bin/sh\nprintf "TOOL2\\n"\n' > "$td/d2/toolx"
chmod +x "$td/d1/toolx" "$td/d2/toolx"
shopt -q checkhash
printf 'default_checkhash_q_rc=%s\n' "$?"
(
  PATH="$td/d1:$orig_path"
  toolx > "$td/p_first.txt"
  hash -t toolx >/dev/null 2>&1
  rb=$?
  PATH="$PATH"
  hash -t toolx >/dev/null 2>&1
  ra=$?
  printf 'path_same_reassign before=%s after=%s\n' "$rb" "$ra"
) 2>"$td/outer_p.txt"
for mode in off on; do
  (
    if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
    PATH="$td/d1:$td/d2:$orig_path"
    toolx > "$td/first_$mode.txt"
    mv "$td/d1" "$td/away_$mode"
    toolx > "$td/out_$mode.txt" 2> "$td/err_$mode.txt"
    rc=$?
    out=$(<"$td/out_$mode.txt")
    h=$(hash -t toolx 2>/dev/null)
    hd=none
    case "$h" in "$td/d1"/*) hd=d1 ;; "$td/d2"/*) hd=d2 ;; esac
    printf 'mode=%s rc=%s out=%s hash_dir=%s\n' "$mode" "$rc" "$out" "$hd"
    mv "$td/away_$mode" "$td/d1"
  ) 2>"$td/outer_$mode.txt"
done
for f in "$td"/outer_*.txt; do
  [ ! -s "$f" ] || exit 2
done
```

| 选项 / 命令 / 操作 | 默认行为与作用 | 实测缓存与边界表现 |
|---|---|---|
| shopt 的 checkhash 开关 | 默认关闭；开启后执行缓存命令前检查路径是否有效，失效则退回 PATH 搜索 | 开关切换本身不清空已有哈希条目；只在路径查找缓存命令时影响是否重搜 PATH |
| PATH 环境变量重新赋值操作（包含同值重赋值） | 给 PATH 重新赋任何字符串值都会触发 Bash 内部哈希表清空 | 同值赋值、export 后同值赋值、调换目录顺序赋值全部让 hash -t 从 0 变 1；export 仅声明导出会触发赋值语义 |
| cd 内置命令切换当前工作目录后再执行工具 | 改变当前工作目录与 OLDPWD 等位置变量 | 在缓存建立后切换目录再切回，hash -t 返回码仍为 0，缓存路径条目保持不变 |
| 直接重定向标准输出执行与命令替换捕获输出两种方式 | 直接执行 tool 重定向到文件在当前 shell 写缓存；命令替换在子 shell 中执行 | 命令替换里建立的缓存随子 shell 退出消失；嵌套圆括号里回退更新的哈希也不会写回外层 |
| checkhash 关闭模式下缓存旧路径消失 | 信任缓存路径字符串直接尝试执行，不做存在性预检 | 退出码 127，标准输出为空，错误信息含 No such file，失败后 hash -t 仍返回旧路径 |
| checkhash 开启模式下缓存旧路径消失 | 检测到缓存路径不可用后重新按 PATH 顺序搜索可执行候选 | 有替代候选时执行成功并更新当前 shell 哈希；无候选时仍返回 127 且输出为空 |
| 哈希表的进程与圆括号子 shell 继承隔离边界 | 圆括号子 shell 继承父哈希表副本，外部新启动 bash 进程从环境冷启动 | 子 shell 内哈希修改不回流父 shell；外部 bash 子进程查不到父缓存，也不继承临时打开的 checkhash |

## 发布目录切换后定时任务执行旧路径排障

运维与部署脚本里常见的场景是蓝绿目录切换：一个工具同时存在于当前版本目录 d1 和候选版本目录 d2，PATH 先指向 d1 再指向 d2。某个长驻脚本或定时任务前一次跑过旧版本工具，Bash 已经把 d1 下的路径写进哈希表；发布后运维把 d1 目录整体改名归档，却没有重设 PATH。结果同样的命令名，有时候突然报 127 找不到文件，有时候又能自动跑起 d2 里的同名新版本，差异只在于当时会话有没有打开 checkhash。本篇 basic 脚本用纯临时目录复现这个过程：先在关闭模式下让工具输出第一版标记并确认 hash -t 精确指向 d1，随后只执行目录改名 mv（不重赋值 PATH），检查原路径文件已不存在后再运行命令。脚本同时验证开启模式下的完整分叉：同样前置条件下输出变成第二版标记、返回码为 0、标准错误为空，而且在当前子 shell 直接执行后哈希条目更新到了 d2。

为什么很多网上教程复现不出这套现象？最常见的反模式是环境准备写错。有人在准备两个测试目录后把整个 PATH 覆盖成只有测试目录的字符串，结果 mv 和 chmod 直接报命令不存在；有人用命令替换收集第一版输出，导致缓存写进了命令替换子 shell，主测试 shell 的哈希表从头到尾是空的。还有人为了清理现场每轮都重新赋一次 PATH，殊不知这一句赋值本身就清空了缓存，后面测的根本是冷启动查找而不是缓存命中。basic 脚本专门把这些容易混淆的变量拆成独立断言：单独测同值与异值 PATH 重赋值清缓存，单独测开关切换不动缓存，单独测原路径原地覆盖文件内容后缓存路径不变但新内容立即生效，再单独测圆括号嵌套子 shell 对外层哈希条目的隔离。这样可以清晰区分「文件路径没了」「文件内容变了」「哈希条目被清了」「哈希更新留在子 shell 了」四种完全不同的情况。

排查线上或本地脚本出现类似分叉时，建议按固定顺序执行。第一步查看开关状态：用 shopt -p checkhash 确认当前 shell 是开是关，并注意外部脚本子进程默认以关闭状态启动。第二步核对缓存指向与真实文件系统：用 hash -t 查看缓存路径，用文件存在性判断确认该路径是否还在，同时留意 command -v、type -P 在缓存陈旧时也会报旧路径，不能拿它们单独当「文件一定存在」的证明；想枚举 PATH 上所有同名候选可用 type -a。第三步查近期是否动过 PATH：只要代码里有任何形式的 PATH 赋值（包括 export PATH 加自身），哈希表就已经被清过一轮，后续行为不能按陈旧缓存推断。第四步检查作用域与调用形态：确认报错命令是在主 shell、命令替换、圆括号子 shell 还是函数里执行，确认命令名前面是否带了函数同名覆盖。若需要在部署切换目录后既保留哈希加速又避免陈旧路径，可以在长驻脚本里显式开启 checkhash；但要记住开启只解决缓存路径失效时的回退查找，不能替代正确的进程隔离与退出清理。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
export LC_ALL=C
orig_path=$PATH
td=$(mktemp -d) || exit 9
trap 'rm -rf "$td"' EXIT
GITBASH='C:/Program Files/Git/bin/bash.exe'

make_tool() {
  printf '#!/bin/sh\nprintf "%s\\n"\n' "$2" > "$1" || return 1
  chmod +x "$1"
}

fempty() {
  local c=''
  IFS= read -r -d '' c < "$1" 2>/dev/null || :
  [ "${#c}" -eq 0 ]
}

fnonempty() {
  local c=''
  IFS= read -r -d '' c < "$1" 2>/dev/null || :
  [ "${#c}" -ne 0 ]
}

fline() {
  local c=''
  IFS= read -r c < "$1" 2>/dev/null || :
  [ "$c" = "$2" ]
}

getline() {
  IFS= read -r "$1" < "$2" 2>/dev/null || :
}

check_default_and_same_path() {
  local d="$td/t1_dir"
  mkdir -p "$d"
  make_tool "$d/ptool" 'P1' || return 1
  shopt -q checkhash 2>"$td/q_err.txt"
  local qrc=$?
  local pout
  pout=$(shopt -p checkhash 2>"$td/p_err.txt")
  (
    shopt -u checkhash
    PATH="$d:$orig_path"
    ptool > "$td/pt_out.txt"
    hash -t ptool > "$td/pt_h_before.txt" 2>"$td/pt_ht_err.txt"
    local rb=$?
    PATH="$PATH"
    hash -t ptool > /dev/null 2>"$td/pt_ht_after_err.txt"
    local ra=$?
    printf '%s,%s' "$rb" "$ra" > "$td/t1_res.txt"
  ) > "$td/t1_sub_out.txt" 2> "$td/t1_sub_err.txt"
  local sub_rc=$? v=''
  getline v "$td/t1_res.txt"
  printf 'qrc=%s pout=%s sub_rc=%s res=%s' "$qrc" "$pout" "$sub_rc" "$v" > "$td/diag_k1.txt"
  [ "$qrc" -eq 1 ] && [ "$pout" = 'shopt -u checkhash' ] && [ "$sub_rc" -eq 0 ] && [ "$v" = '0,1' ] \
    && fline "$td/pt_out.txt" 'P1' && fempty "$td/t1_sub_err.txt" && fempty "$td/q_err.txt" && fempty "$td/p_err.txt"
}

check_diff_path_and_shopt_cache() {
  local d1="$td/q_d1" d2="$td/q_d2"
  mkdir -p "$d1" "$d2"
  make_tool "$d1/qt" 'Q1' || return 1
  make_tool "$d2/qt" 'Q2' || return 1
  (
    shopt -u checkhash
    PATH="$d1:$d2:$orig_path"
    qt > "$td/qt_first.txt"
    h1=$(hash -t qt 2>"$td/qt_ht1_err.txt")
    PATH="$d2:$d1:$orig_path"
    hash -t qt > /dev/null 2>"$td/qt_ht2_err.txt"
    ra=$?
    qt > "$td/qt_second.txt" 2>"$td/qt_second_err.txt"
    r2=$?
    h2=$(hash -t qt 2>"$td/qt_ht3_err.txt")
    shopt -s checkhash
    h3=$(hash -t qt 2>"$td/qt_ht4_err.txt")
    hs=$?
    printf '%s|%s|%s|%s|%s|%s|%s' "$h1" "$ra" "$r2" "$h2" "$h3" "$hs" > "$td/k2_res.txt"
  ) > "$td/k2_sub_out.txt" 2> "$td/k2_sub_err.txt"
  local sub_rc=$? h1 ra r2 h2 h3 hs
  IFS='|' read -r h1 ra r2 h2 h3 hs < "$td/k2_res.txt" || :
  printf 'h1=%s ra=%s r2=%s h2=%s h3=%s hs=%s sub_rc=%s\n' "$h1" "$ra" "$r2" "$h2" "$h3" "$hs" "$sub_rc" > "$td/diag_k2.txt"
  [ "$sub_rc" -eq 0 ] && [ "$h1" = "$d1/qt" ] && [ "$ra" -eq 1 ] && [ "$r2" -eq 0 ] \
    && [ "$h2" = "$d2/qt" ] && [ "$h3" = "$d2/qt" ] && [ "$hs" -eq 0 ] \
    && fline "$td/qt_second.txt" 'Q2' && fempty "$td/k2_sub_err.txt" && fempty "$td/qt_second_err.txt"
}

check_mode_off_stale_127() {
  local d1="$td/mo_d1" d2="$td/mo_d2"
  mkdir -p "$d1" "$d2"
  make_tool "$d1/mtool" 'TOOL1' || return 1
  make_tool "$d2/mtool" 'TOOL2' || return 1
  (
    shopt -u checkhash
    PATH="$d1:$d2:$orig_path"
    mtool > "$td/mo_first.txt"
    h0=$(hash -t mtool 2>"$td/mo_ht0_err.txt")
    mv "$d1" "${d1}_mv" 2>"$td/mo_mv_err.txt"
    [ -e "$d1/mtool" ]
    old_ex=$?
    ( mtool ) > "$td/mo_after.txt" 2> "$td/mo_err.txt"
    rc_after=$?
    h1=$(hash -t mtool 2>"$td/mo_ht1_err.txt")
    hrc=$?
    printf '%s|%s|%s|%s|%s' "$h0" "$old_ex" "$rc_after" "$h1" "$hrc" > "$td/k3_res.txt"
  ) > "$td/k3_sub_out.txt" 2> "$td/k3_sub_err.txt"
  local sub_rc=$? h0 old_ex rc_after h1 hrc
  IFS='|' read -r h0 old_ex rc_after h1 hrc < "$td/k3_res.txt" || :
  local nosuch=no
  case "$(<"$td/mo_err.txt")" in *'No such file'*) nosuch=yes ;; esac
  printf 'h0=%s old_ex=%s rc=%s h1=%s hrc=%s nosuch=%s\n' "$h0" "$old_ex" "$rc_after" "$h1" "$hrc" "$nosuch" > "$td/diag_k3.txt"
  [ "$sub_rc" -eq 0 ] && [ "$h0" = "$d1/mtool" ] && [ "$old_ex" -ne 0 ] && [ "$rc_after" -eq 127 ] \
    && [ "$h1" = "$d1/mtool" ] && [ "$hrc" -eq 0 ] && [ "$nosuch" = 'yes' ] \
    && fempty "$td/mo_after.txt" && fempty "$td/k3_sub_err.txt" && fempty "$td/mo_mv_err.txt"
}

check_mode_on_fallback_d2() {
  local d1="$td/mn_d1" d2="$td/mn_d2"
  mkdir -p "$d1" "$d2"
  make_tool "$d1/ntool" 'TOOL1' || return 1
  make_tool "$d2/ntool" 'TOOL2' || return 1
  (
    shopt -s checkhash
    PATH="$d1:$d2:$orig_path"
    ntool > "$td/mn_first.txt"
    h0=$(hash -t ntool 2>"$td/mn_ht0_err.txt")
    mv "$d1" "${d1}_mv" 2>"$td/mn_mv_err.txt"
    ntool > "$td/mn_after1.txt" 2> "$td/mn_err1.txt"
    rc1=$?
    h1=$(hash -t ntool 2>"$td/mn_ht1_err.txt")
    ntool > "$td/mn_after2.txt" 2> "$td/mn_err2.txt"
    rc2=$?
    h2=$(hash -t ntool 2>"$td/mn_ht2_err.txt")
    printf '%s|%s|%s|%s|%s' "$h0" "$rc1" "$h1" "$rc2" "$h2" > "$td/k4_res.txt"
  ) > "$td/k4_sub_out.txt" 2> "$td/k4_sub_err.txt"
  local sub_rc=$? h0 rc1 h1 rc2 h2
  IFS='|' read -r h0 rc1 h1 rc2 h2 < "$td/k4_res.txt" || :
  printf 'h0=%s rc1=%s h1=%s rc2=%s h2=%s\n' "$h0" "$rc1" "$h1" "$rc2" "$h2" > "$td/diag_k4.txt"
  [ "$sub_rc" -eq 0 ] && [ "$h0" = "$d1/ntool" ] && [ "$rc1" -eq 0 ] && [ "$h1" = "$d2/ntool" ] \
    && [ "$rc2" -eq 0 ] && [ "$h2" = "$d2/ntool" ] \
    && fline "$td/mn_after1.txt" 'TOOL2' && fline "$td/mn_after2.txt" 'TOOL2' \
    && fempty "$td/mn_err1.txt" && fempty "$td/mn_err2.txt" \
    && fempty "$td/k4_sub_err.txt" && fempty "$td/mn_mv_err.txt"
}

check_nested_vs_direct_hash_update() {
  local d1="$td/vn_d1" d2="$td/vn_d2"
  mkdir -p "$d1" "$d2"
  make_tool "$d1/vtool" 'V1' || return 1
  make_tool "$d2/vtool" 'V2' || return 1
  (
    shopt -s checkhash
    PATH="$d1:$d2:$orig_path"
    vtool > "$td/vn_first.txt"
    mv "$d1" "${d1}_away" 2>"$td/vn_mv_err.txt"
    ( vtool ) > "$td/vn_sub_out.txt" 2> "$td/vn_sub_err.txt"
    r1=$?
    h1=$(hash -t vtool 2>"$td/vn_ht1_err.txt")
    vtool > "$td/vn_dir_out.txt" 2> "$td/vn_dir_err.txt"
    r2=$?
    h2=$(hash -t vtool 2>"$td/vn_ht2_err.txt")
    printf '%s|%s' "$r1" "$h1" > "$td/k5_a.txt"
    printf '%s|%s' "$r2" "$h2" > "$td/k5_b.txt"
  ) > "$td/k5_outer_out.txt" 2> "$td/k5_outer_err.txt"
  local sub_rc=$? r1 h1 r2 h2
  IFS='|' read -r r1 h1 < "$td/k5_a.txt" || :
  IFS='|' read -r r2 h2 < "$td/k5_b.txt" || :
  printf 'r1=%s h1=%s r2=%s h2=%s\n' "$r1" "$h1" "$r2" "$h2" > "$td/diag_k5.txt"
  [ "$sub_rc" -eq 0 ] && [ "$r1" -eq 0 ] && [ "$h1" = "$d1/vtool" ] && [ "$r2" -eq 0 ] && [ "$h2" = "$d2/vtool" ] \
    && fline "$td/vn_sub_out.txt" 'V2' && fline "$td/vn_dir_out.txt" 'V2' \
    && fempty "$td/vn_sub_err.txt" && fempty "$td/vn_dir_err.txt" \
    && fempty "$td/k5_outer_err.txt" && fempty "$td/vn_mv_err.txt"
}

check_inplace_overwrite_both_modes() {
  local mode
  for mode in off on; do
    local d1="$td/ip_${mode}_1"
    mkdir -p "$d1"
    make_tool "$d1/itool" 'OLD' || return 1
    (
      if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
      PATH="$d1:$orig_path"
      itool > "$td/ip_first_${mode}.txt"
      printf '#!/bin/sh\nprintf "NEW\\n"\n' > "$d1/itool"
      h=$(hash -t itool 2>"$td/ip_ht_${mode}_err.txt")
      itool > "$td/ip_after_${mode}.txt" 2> "$td/ip_err_${mode}.txt"
      rc=$?
      printf '%s|%s' "$h" "$rc" > "$td/ip_res_${mode}.txt"
    ) > "$td/ip_sub_${mode}.txt" 2> "$td/ip_outer_${mode}.txt"
    [ "$?" -eq 0 ] || return 1
    local hh rr
    IFS='|' read -r hh rr < "$td/ip_res_${mode}.txt" || :
    [ "$hh" = "$d1/itool" ] && [ "$rr" -eq 0 ] || return 1
    fline "$td/ip_after_${mode}.txt" 'NEW' && fempty "$td/ip_err_${mode}.txt" && fempty "$td/ip_outer_${mode}.txt" || return 1
  done
  printf 'inplace_ok\n' > "$td/diag_k6.txt"
  return 0
}

check_command_prefix_and_dir_at_path() {
  local mode
  for mode in off on; do
    local a1="$td/cmd_${mode}_1" a2="$td/cmd_${mode}_2"
    mkdir -p "$a1" "$a2"
    make_tool "$a1/ctool" 'A1' || return 1
    make_tool "$a2/ctool" 'A2' || return 1
    (
      if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
      PATH="$a1:$a2:$orig_path"
      ctool > "$td/cmd_first_${mode}.txt"
      mv "$a1" "${a1}_mv" 2>"$td/cmd_mv_${mode}_err.txt"
      command ctool > "$td/cmd_after_${mode}.txt" 2> "$td/cmd_err_${mode}.txt"
      printf '%s' "$?" > "$td/cmd_rc_${mode}.txt"
    ) > "$td/cmd_sub_${mode}.txt" 2> "$td/cmd_outer_${mode}.txt"
    [ "$?" -eq 0 ] || return 1
    fempty "$td/cmd_outer_${mode}.txt" && fempty "$td/cmd_mv_${mode}_err.txt" || return 1
  done
  local r_off r_on off_r on_r on_o
  getline r_off "$td/cmd_rc_off.txt"; getline r_on "$td/cmd_rc_on.txt"
  for mode in off on; do
    local b1="$td/dir_${mode}_1" b2="$td/dir_${mode}_2"
    mkdir -p "$b1" "$b2"
    make_tool "$b1/dtool" 'D1' || return 1
    make_tool "$b2/dtool" 'D2' || return 1
    (
      if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
      PATH="$b1:$b2:$orig_path"
      dtool > "$td/dt_first_${mode}.txt"
      rm "$b1/dtool" 2>"$td/dt_rm_${mode}.txt"
      mkdir "$b1/dtool" 2>"$td/dt_mk_${mode}.txt"
      dtool > "$td/dt_out_${mode}.txt" 2> "$td/dt_err_${mode}.txt"
      printf '%s' "$?" > "$td/dt_rc_${mode}.txt"
    ) > "$td/dt_sub_${mode}.txt" 2> "$td/dt_outer_${mode}.txt"
    [ "$?" -eq 0 ] || return 1
    fempty "$td/dt_outer_${mode}.txt" && fempty "$td/dt_rm_${mode}.txt" && fempty "$td/dt_mk_${mode}.txt" || return 1
  done
  getline off_r "$td/dt_rc_off.txt"; getline on_r "$td/dt_rc_on.txt"
  getline on_o "$td/dt_out_on.txt"
  printf 'cmd=%s,%s dir=%s,%s\n' "$r_off" "$r_on" "$off_r" "$on_r" > "$td/diag_k7.txt"
  [ "$r_off" = '127' ] && [ "$r_on" = '0' ] && [ "$off_r" = '126' ] && [ "$on_r" = '0' ] \
    && fline "$td/cmd_after_on.txt" 'A2' && fline "$td/dt_out_on.txt" 'D2' \
    && fempty "$td/cmd_after_off.txt" && fempty "$td/dt_out_off.txt" \
    && fempty "$td/cmd_err_on.txt" && fnonempty "$td/dt_err_off.txt" && fempty "$td/dt_err_on.txt"
}

check_lookup_and_uncached_sibling() {
  (
    shopt -u checkhash
    a1="$td/lu_1"; a2="$td/lu_2"
    mkdir -p "$a1" "$a2"
    make_tool "$a1/ltool" 'L1'
    make_tool "$a2/ltool" 'L2'
    PATH="$a1:$a2:$orig_path"
    ltool > "$td/lu_first.txt"
    mv "$a1" "${a1}_mv" 2>"$td/lu_mv_err.txt"
    cv=$(command -v ltool 2>"$td/lu_cv_err.txt")
    tp=$(type -P ltool 2>"$td/lu_tp_err.txt")
    ht=$(hash -t ltool 2>"$td/lu_ht_err.txt")
    tt=$(type -t ltool 2>"$td/lu_tt_err.txt")
    ta=$(type -a ltool 2>"$td/lu_ta_err.txt")
    ta_d2=no; case "$ta" in *"$a2/ltool"*) ta_d2=yes ;; esac
    printf '%s|%s|%s|%s|%s' "$cv" "$tp" "$ht" "$tt" "$ta_d2" > "$td/k8_a.txt"
  ) > "$td/k8_sub1_out.txt" 2> "$td/k8_sub1_err.txt"
  local rc1=$? cv tp ht tt ta_d2
  IFS='|' read -r cv tp ht tt ta_d2 < "$td/k8_a.txt" || :

  (
    shopt -u checkhash
    g1="$td/gs_1"; g2="$td/gs_2"
    mkdir -p "$g1" "$g2"
    make_tool "$g1/bt_c" 'B1'
    make_tool "$g2/bt_c" 'B2'
    make_tool "$g2/bt_f" 'C2'
    PATH="$g1:$g2:$orig_path"
    bt_c > "$td/gs_first.txt"
    mv "$g1" "${g1}_mv" 2>"$td/gs_mv_err.txt"
    bt_c > "$td/gs_c_out.txt" 2> "$td/gs_c_err.txt"
    rc_c=$?
    bt_f > "$td/gs_f_out.txt" 2> "$td/gs_f_err.txt"
    rc_f=$?
    hf=$(hash -t bt_f 2>"$td/gs_hf_err.txt")
    printf '%s|%s|%s|%s' "$rc_c" "$rc_f" "$hf" > "$td/k8_b.txt"
  ) > "$td/k8_sub2_out.txt" 2> "$td/k8_sub2_err.txt"
  local rc2=$? rcc rcf hf
  IFS='|' read -r rcc rcf hf < "$td/k8_b.txt" || :
  printf 'cv=%s tp=%s ht=%s tt=%s ta=%s rcc=%s rcf=%s hf=%s\n' "$cv" "$tp" "$ht" "$tt" "$ta_d2" "$rcc" "$rcf" "$hf" > "$td/diag_k8.txt"
  [ "$rc1" -eq 0 ] && [ "$rc2" -eq 0 ] \
    && [ "$cv" = "$td/lu_1/ltool" ] && [ "$tp" = "$td/lu_1/ltool" ] && [ "$ht" = "$td/lu_1/ltool" ] \
    && [ "$tt" = 'file' ] && [ "$ta_d2" = 'yes' ] && [ "$rcc" -eq 127 ] && [ "$rcf" -eq 0 ] && [ "$hf" = "$td/gs_2/bt_f" ] \
    && fline "$td/gs_f_out.txt" 'C2' && fempty "$td/gs_f_err.txt" \
    && fempty "$td/k8_sub1_err.txt" && fempty "$td/k8_sub2_err.txt"
}

check_subshell_and_child_isolation() {
  (
    shopt -u checkhash
    s1="$td/iso_1"; s2="$td/iso_2"
    mkdir -p "$s1" "$s2"
    make_tool "$s1/stool" 'S1'
    make_tool "$s2/stool" 'S2'
    PATH="$s1:$s2:$orig_path"
    stool > "$td/iso_first.txt"
    sub_inherit=no
    ( hash -t stool >/dev/null 2>"$td/iso_inh_err.txt" ) && sub_inherit=yes
    (
      shopt -s checkhash
      mv "$s1" "${s1}_mv" 2>"$td/iso_mv_err.txt"
      stool > "$td/iso_sub_run.txt" 2>"$td/iso_sub_run_err.txt"
    ) > "$td/iso_in2_out.txt" 2> "$td/iso_in2_err.txt"
    sub_rc=$?
    h_par=$(hash -t stool 2>"$td/iso_hpar_err.txt")
    shopt -q checkhash 2>"$td/iso_q_err.txt"
    pq_rc=$?
    x1="$td/iso_x"
    mkdir -p "$x1"
    make_tool "$x1/xtool" 'X1'
    PATH="$x1:$orig_path"
    xtool > "$td/iso_x_run.txt"
    hrc_par=0; hash -t xtool >/dev/null 2>"$td/iso_hp_err.txt" || hrc_par=$?
    hrc_ch=$("$BASH" -c 'hash -t xtool >/dev/null 2>&1; printf "%s" "$?"' 2>"$td/iso_ch_err.txt")
    printf '%s|%s|%s|%s|%s|%s|%s' "$sub_inherit" "$sub_rc" "$h_par" "$pq_rc" "$hrc_par" "$hrc_ch" > "$td/k9_res.txt"
  ) > "$td/k9_sub_out.txt" 2> "$td/k9_sub_err.txt"
  local rc_outer=$? si src hp pq hpp hpc
  IFS='|' read -r si src hp pq hpp hpc < "$td/k9_res.txt" || :
  printf 'si=%s src=%s hp=%s pq=%s hpp=%s hpc=%s\n' "$si" "$src" "$hp" "$pq" "$hpp" "$hpc" > "$td/diag_k9.txt"
  [ "$rc_outer" -eq 0 ] && [ "$si" = 'yes' ] && [ "$src" -eq 0 ] && [ "$hp" = "$td/iso_1/stool" ] && [ "$pq" -eq 1 ] \
    && [ "$hpp" -eq 0 ] && [ "$hpc" = '1' ] && fline "$td/iso_sub_run.txt" 'S2' \
    && fempty "$td/iso_sub_run_err.txt" && fempty "$td/iso_ch_err.txt" \
    && fempty "$td/k9_sub_err.txt" && fempty "$td/iso_in2_err.txt"
}

check_gitbash_522_match() {
  local snippet expected out53 out52 rc53 rc52
  snippet='export LC_ALL=C
orig_path=$PATH
td=$(mktemp -d) || exit 9
trap '\''rm -rf "$td"'\'' EXIT
shopt -q checkhash
qrc=$?
printf "default_q_rc=%s\n" "$qrc"
mkdir -p "$td/a1" "$td/a2"
printf "#!/bin/sh\nprintf \"TOOL1\\n\"\n" > "$td/a1/tool"
printf "#!/bin/sh\nprintf \"TOOL2\\n\"\n" > "$td/a2/tool"
chmod +x "$td/a1/tool" "$td/a2/tool"
(
  PATH="$td/a1:$td/a2:$orig_path"
  tool > "$td/o0.txt"
  hash -t tool >/dev/null 2>&1
  rb=$?
  PATH="$PATH"
  hash -t tool >/dev/null 2>&1
  ra=$?
  printf "path_same rb=%s ra=%s\n" "$rb" "$ra"
) 2>"$td/e0.txt"
[ ! -s "$td/e0.txt" ] || exit 3
for mode in off on; do
  (
    if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
    PATH="$td/a1:$td/a2:$orig_path"
    tool > "$td/first_$mode.txt"
    mv "$td/a1" "$td/away_$mode"
    tool > "$td/after_$mode.txt" 2> "$td/err_$mode.txt"
    rc=$?
    out=$(<"$td/after_$mode.txt")
    errsz=0; [ -s "$td/err_$mode.txt" ] && errsz=1
    h=$(hash -t tool 2>/dev/null)
    hdir=other; case "$h" in "$td/a1"/*) hdir=a1 ;; "$td/a2"/*) hdir=a2 ;; esac
    printf "mode=%s rc=%s out=%s hdir=%s err=%s\n" "$mode" "$rc" "$out" "$hdir" "$errsz"
  ) 2>"$td/outer_$mode.txt"
  [ ! -s "$td/outer_$mode.txt" ] || exit 4
  mv "$td/away_$mode" "$td/a1"
done
printf "done\n"
'
  expected='default_q_rc=1
path_same rb=0 ra=1
mode=off rc=127 out= hdir=a1 err=1
mode=on rc=0 out=TOOL2 hdir=a2 err=0
done'
  out53=$("$BASH" -c "$snippet" 2>"$td/g53_err.txt")
  rc53=$?
  out52=$("$GITBASH" -c "$snippet" 2>"$td/g52_err.txt")
  rc52=$?
  printf 'rc53=%s rc52=%s\n---53---\n%s\n---52---\n%s\n' "$rc53" "$rc52" "$out53" "$out52" > "$td/diag_k10.txt"
  [ "$rc53" -eq 0 ] && [ "$rc52" -eq 0 ] && fempty "$td/g53_err.txt" && fempty "$td/g52_err.txt" \
    && [ "$out53" = "$expected" ] && [ "$out52" = "$expected" ] && [ "$out53" = "$out52" ]
}

main() {
  PATH="$orig_path"
  local keys=(
    checkhash_default_off_and_same_path
    path_reassign_different_and_shopt_cache
    mode_off_stale_path_exec_127
    mode_on_direct_fallback_updates_hash
    nested_vs_direct_hash_update_isolation
    inplace_overwrite_keeps_cached_path
    command_prefix_and_dir_at_cached_path
    lookup_tools_stale_and_uncached_sibling
    subshell_inherit_and_external_isolation
    gitbash_522_basic_scenarios_match
  )
  local fns=(
    check_default_and_same_path
    check_diff_path_and_shopt_cache
    check_mode_off_stale_127
    check_mode_on_fallback_d2
    check_nested_vs_direct_hash_update
    check_inplace_overwrite_both_modes
    check_command_prefix_and_dir_at_path
    check_lookup_and_uncached_sibling
    check_subshell_and_child_isolation
    check_gitbash_522_match
  )
  local all_ok=1 i
  local out_lines=()
  for i in "${!keys[@]}"; do
    if "${fns[$i]}"; then
      out_lines+=("${keys[$i]}=true")
    else
      all_ok=0
      printf 'FAIL %s: ' "${keys[$i]}" >&2
      [ -f "$td/diag_k$((i+1)).txt" ] && cat "$td/diag_k$((i+1)).txt" >&2
      printf '\n' >&2
    fi
  done
  if [ "$all_ok" -ne 1 ] || [ "${#out_lines[@]}" -ne 10 ]; then
    exit 1
  fi
  printf '%s\n' "${out_lines[@]}"
}

main
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
checkhash_default_off_and_same_path=true
path_reassign_different_and_shopt_cache=true
mode_off_stale_path_exec_127=true
mode_on_direct_fallback_updates_hash=true
nested_vs_direct_hash_update_isolation=true
inplace_overwrite_keeps_cached_path=true
command_prefix_and_dir_at_cached_path=true
lookup_tools_stale_and_uncached_sibling=true
subshell_inherit_and_external_isolation=true
gitbash_522_basic_scenarios_match=true
```

![Bash checkhash 缓存失效与 PATH 重赋值清空哈希实测 终端实测输出截图](/images/bash-checkhash-path-cache-stale-exec-output.png)

前两条说明默认值与 PATH 清表：`checkhash_default_off_and_same_path=true` 断言默认 shopt -q checkhash 返回码 1、shopt -p 输出关闭文本，子 shell 先跑通工具建立指向 d1 的缓存（hash -t 返回码 0）再做一次完全相同的 PATH 重赋值后，hash -t 返回码立即变 1。`path_reassign_different_and_shopt_cache=true` 进一步测交换两个目录顺序的赋值同样让 hash -t 变 1，随后直接执行工具输出 Q2（第二个目录版本）并重新缓存到 d2 路径；紧接着打开 checkhash 后 hash -t 仍指向该条目，证明开关切换不清哈希表。两条所有外层捕获错误文件均为 0 字节。

中间三条进入核心实验：`mode_off_stale_path_exec_127=true` 在关闭 checkhash 下确认缓存先指向 d1，目录 mv 走之后原路径已不存在，再执行工具返回码精确为 127、标准输出为空、错误捕获含 No such file，而且失败之后 hash -t 仍返回 0 且指向 d1 旧路径，证明失败不会自动清除坏条目。`mode_on_direct_fallback_updates_hash=true` 在开启模式下直接执行两次工具：第一次就回退到 d2 输出 TOOL2、返回码 0、错误文件为空，且执行后 hash -t 已经更新为 d2 路径，第二次同样输出 TOOL2 且哈希保持 d2。`nested_vs_direct_hash_update_isolation=true` 把「直接执行更新哈希」与「子 shell 内执行隔离哈希」放在同一组前后对照：先在内层圆括号里执行得到 V2 且外层哈希仍指 d1，再在当前子 shell 直接执行得到 V2 且外层哈希变为 d2。

`inplace_overwrite_keeps_cached_path=true` 分别对两种开关模式把缓存文件原地覆盖写入新内容而不改路径：hash -t 保持原路径不变，两种模式下执行都输出 NEW，证明哈希表缓存的是路径字符串而非文件内容。`command_prefix_and_dir_at_cached_path=true` 包含两组跨形态验证：加 command 前缀执行与直接执行一致，关闭时返回码 127、开启时返回码 0 且输出 A2；把缓存可执行文件删掉并在同名位置建目录后，关闭模式直接执行返回码 126 且标准输出为空、错误非空，开启模式回退到 d2 输出 D2、返回码 0 且错误为空。这组 126 与回退差异说明 checkhash 检查的不只是路径字符串非空，目录占位在关闭时走 exec 失败，开启时按候选失效处理重搜 PATH。

最后三条覆盖查找命令、作用域与跨版本：`lookup_tools_stale_and_uncached_sibling=true` 中缓存失效后 command -v、type -P、hash -t 三者全部仍返回 d1 旧路径，type -t 为 file 而 type -a 列表里包含 d2 的候选；另一子 shell 中缓存的 bt_c 在 d1 移走后报 127，从未缓存过的 bt_f 仍按 PATH 在 d2 找到输出 C2 且随后缓存指向 d2。`subshell_inherit_and_external_isolation=true` 验证圆括号子 shell 继承哈希（内部 hash -t 返回码 0），内层开启 checkhash 并移动目录跑出 S2 后外层哈希仍指原 d1 且外层 checkhash 仍为关；而外部启动的 bash 子进程对同一已缓存命令 hash -t 返回 1，父进程自身为 0。`gitbash_522_basic_scenarios_match=true` 把默认关闭、同值 PATH 清缓存、关闭报 127、开启回退并更新哈希四段场景打包成同一段代码分别在当前 bash 与 Git Bash 5.2.26 下跑，两个子进程返回码均为 0、错误文件均 0 字节，标准输出逐字节相同且与预设五行文本完全一致。

## 常见报错与排查对照

下面把 checkhash 实验与日常脚本里最常见的失效假象、错误返回码和意外清缓存原因列成对照表，覆盖缓存指向已删除路径、PATH 被整体覆盖、命令替换丢缓存、跨进程 shopt 未继承等典型场景，方便按现象区分是缓存陈旧、作用域隔离还是测试环境准备失误。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 返回码 127 且提示 No such file | checkhash 关闭且哈希缓存指向的目录已被改名或移走 | 在长驻脚本中开启 checkhash，或确保部署切换目录后使用全新 shell 会话 |
| 命令文件明明存在却执行返回 127 | PATH 里已不含该目录，或缓存指向的目录路径字符串已不存在 | 用 hash -t 核对缓存路径，检查脚本里是否意外覆盖丢失了系统 PATH |
| hash -t 在测试一开始就查不到 | 准备阶段用命令替换执行了被测工具，缓存只写进子 shell | 改为当前 shell 直接执行工具并重定向输出到文件，再用文件读回结果 |
| 刚缓存好的命令立刻变成未缓存状态 | 准备测试环境时给 PATH 重新赋值（哪怕值与原字符串完全相同） | 在进入缓存测试前先设好 PATH，测试期间改用 mv 改目录名不改 PATH |
| 开启 checkhash 后仍然返回 127 | PATH 的所有目录中都没有该命令的其他同名可执行候选 | 确认 PATH 后续目录确实放了同名工具，并保留原系统 PATH 不被覆盖 |
| 父 shell 开了 checkhash 子脚本没生效 | shopt 选项不通过未导出的变量传给新 exec 启动的 bash 进程 | 在子脚本开头显式 shopt -s checkhash，或通过命令行选项显式传入 |
| 回退成功后外层 hash -t 仍指旧路径 | 命令被包在额外圆括号子 shell 里运行，哈希更新未写回外层 shell | 若需要持久更新当前 shell 缓存，去掉多余内层圆括号直接执行命令 |

## 三层哈希副本链、BASHOPTS 导出与内容置换

进阶脚本在 bash 5.3.20 主流程与 Git Bash 5.2.26 子进程两侧共同验证十个更细的边界问题，全部使用零外部 wc 命令的内建文件读取断言，单轮运行只需数秒。第一组区分「改变变量值」与「改变环境状态」的不同副作用：export 加同值 PATH 赋值与 cd 切目录的缓存保留对比，以及 shopt 打开 checkhash 后子 shell 继承、BASHOPTS 字符串包含选项但外部 bash 子进程仍为关闭的原因。第二组把进程与作用域模型推深：外层、中层、最内层三层子 shell 的哈希表副本传递链，缓存位置变成目录或整个 PATH 无候选时两种模式的差异，以及通过目录改名把另一个目录内容换进原缓存路径时的表现。

第三组验证名称解析优先级与哈希表结构视图：命令名含斜杠时的直接相对路径执行不写哈希表，Shell 函数定义与外部同名命令缓存的遮蔽及取消函数后的回退；同一 shell 里多个缓存条目各自独立的命中与失效；以及 hash -l、无参数 hash 列表对缓存名称与路径的呈现。最后两项分别做 Git Bash 与 Cygwin Bash 双端高级场景矩阵逐字节比对，以及全局卫生检查（所有场景外层错误文件为 0 字节、主 shell PATH 与 checkhash 默认状态未被测试改动、退出清理 trap 已注册）。这些内容解释了为什么在函数封装或子进程池里做性能缓存排查时，仅仅盯住命令本身往往看不到完整真相。

```bash
export LC_ALL=C
orig_path=$PATH
td=$(mktemp -d) || exit 9
trap 'rm -rf "$td"' EXIT
GITBASH='C:/Program Files/Git/bin/bash.exe'
shopt -q checkhash 2>"$td/init_q_err.txt"
script_q_rc=$?

make_tool() {
  printf '#!/bin/sh\nprintf "%s\\n"\n' "$2" > "$1" || return 1
  chmod +x "$1"
}

fempty() {
  local c=''
  IFS= read -r -d '' c < "$1" 2>/dev/null || :
  [ "${#c}" -eq 0 ]
}

fnonempty() {
  local c=''
  IFS= read -r -d '' c < "$1" 2>/dev/null || :
  [ "${#c}" -ne 0 ]
}

fline() {
  local c=''
  IFS= read -r c < "$1" 2>/dev/null || :
  [ "$c" = "$2" ]
}

getline() {
  IFS= read -r "$1" < "$2" 2>/dev/null || :
}

check_path_export_cd_contrast() {
  local d1="$td/pe_1"
  mkdir -p "$d1" "$td/pe_cwd"
  make_tool "$d1/etool" 'E1' || return 1
  (
    shopt -u checkhash
    PATH="$d1:$orig_path"
    etool > "$td/pe_o1.txt"
    hash -t etool >/dev/null 2>"$td/pe_h0e.txt"
    h0=$?
    cd "$td/pe_cwd"
    hash -t etool >/dev/null 2>"$td/pe_hcde.txt"
    hcd=$?
    cd "$td"
    export PATH="$PATH"
    hash -t etool >/dev/null 2>"$td/pe_hexpe.txt"
    hexp=$?
    etool > "$td/pe_o2.txt"
    PATH="$PATH"
    hash -t etool >/dev/null 2>"$td/pe_hre.txt"
    hre=$?
    printf '%s|%s|%s|%s|%s' "$h0" "$hcd" "$hexp" "$hre" "$PATH" > "$td/r1.txt"
  ) > "$td/outer_out_1.txt" 2> "$td/outer_1.txt"
  local src=$? h0 hcd hexp hre pnow
  IFS='|' read -r h0 hcd hexp hre pnow < "$td/r1.txt" || :
  printf 'h0=%s hcd=%s hexp=%s hre=%s\n' "$h0" "$hcd" "$hexp" "$hre" > "$td/diag_k1.txt"
  [ "$src" -eq 0 ] && [ "$h0" -eq 0 ] && [ "$hcd" -eq 0 ] && [ "$hexp" -eq 1 ] && [ "$hre" -eq 1 ] \
    && [ "$pnow" = "$d1:$orig_path" ] && fline "$td/pe_o1.txt" 'E1' && fline "$td/pe_o2.txt" 'E1' \
    && fempty "$td/outer_1.txt"
}

check_shopt_bashopts_child_inheritance() {
  (
    shopt -s checkhash
    shopt -q checkhash 2>"$td/bs_pq_err.txt"
    pq=$?
    ( shopt -q checkhash >/dev/null 2>"$td/bs_sq_err.txt" )
    sq=$?
    case ":$BASHOPTS:" in *':checkhash:'*) bopt=yes ;; *) bopt=no ;; esac
    ep=$(export -p 2>"$td/bs_ep_err.txt")
    case "$ep" in *BASHOPTS*) bexp=yes ;; *) bexp=no ;; esac
    c_cyg=$("$BASH" -c 'shopt -q checkhash >/dev/null 2>&1; printf "%s" "$?"' 2>"$td/bs_cc_err.txt")
    c_git=$("$GITBASH" -c 'shopt -q checkhash >/dev/null 2>&1; printf "%s" "$?"' 2>"$td/bs_cg_err.txt")
    printf '%s|%s|%s|%s|%s|%s' "$pq" "$sq" "$bopt" "$bexp" "$c_cyg" "$c_git" > "$td/r2.txt"
  ) > "$td/outer_out_2.txt" 2> "$td/outer_2.txt"
  local src=$? pq sq bopt bexp ccyg cgit
  IFS='|' read -r pq sq bopt bexp ccyg cgit < "$td/r2.txt" || :
  printf 'pq=%s sq=%s bopt=%s bexp=%s ccyg=%s cgit=%s\n' "$pq" "$sq" "$bopt" "$bexp" "$ccyg" "$cgit" > "$td/diag_k2.txt"
  [ "$src" -eq 0 ] && [ "$pq" -eq 0 ] && [ "$sq" -eq 0 ] && [ "$bopt" = 'yes' ] && [ "$bexp" = 'no' ] \
    && [ "$ccyg" = '1' ] && [ "$cgit" = '1' ] \
    && fempty "$td/bs_cc_err.txt" && fempty "$td/bs_cg_err.txt" && fempty "$td/bs_ep_err.txt" && fempty "$td/outer_2.txt"
}

check_three_level_hash_copy_chain() {
  local s1="$td/tl_1" s2="$td/tl_2"
  mkdir -p "$s1" "$s2"
  make_tool "$s1/zt" 'Z1' || return 1
  make_tool "$s2/zt" 'Z2' || return 1
  (
    shopt -u checkhash
    PATH="$s1:$s2:$orig_path"
    zt > "$td/tl_first.txt"
    (
      shopt -s checkhash
      mv "$s1" "${s1}_away" 2>"$td/tl_mv_err.txt"
      zt > "$td/tl_mid_run.txt" 2>"$td/tl_mid_err.txt"
      rmrc=$?
      hmid=$(hash -t zt 2>"$td/tl_hmid_err.txt")
      inner_sees=no
      ( h_in=$(hash -t zt 2>"$td/tl_hin_err.txt") && [ "$h_in" = "$s2/zt" ] ) 2>"$td/tl_sub_err.txt" && inner_sees=yes
      printf '%s|%s|%s' "$rmrc" "$hmid" "$inner_sees" > "$td/r3_mid.txt"
    ) > "$td/outer_out_3_mid.txt" 2> "$td/outer_3_mid.txt"
    mid_rc=$?
    hpar=$(hash -t zt 2>"$td/tl_hpar_err.txt")
    shopt -q checkhash 2>"$td/tl_pq_err.txt"
    pq=$?
    printf '%s|%s|%s|%s' "$mid_rc" "$hpar" "$pq" "$(<"$td/r3_mid.txt")" > "$td/r3.txt"
  ) > "$td/outer_out_3.txt" 2> "$td/outer_3.txt"
  local src=$? midrc hpar pq allraw rmid hmid innersees
  getline allraw "$td/r3.txt"
  IFS='|' read -r midrc hpar pq rmid <<< "$allraw"
  IFS='|' read -r rmid hmid innersees <<< "$rmid"
  printf 'midrc=%s hpar=%s pq=%s rmid=%s hmid=%s is=%s\n' "$midrc" "$hpar" "$pq" "$rmid" "$hmid" "$innersees" > "$td/diag_k3.txt"
  [ "$src" -eq 0 ] && [ "$midrc" -eq 0 ] && [ "$rmid" -eq 0 ] && [ "$innersees" = 'yes' ] \
    && [ "$hmid" = "$s2/zt" ] && [ "$hpar" = "$s1/zt" ] && [ "$pq" -eq 1 ] \
    && fline "$td/tl_mid_run.txt" 'Z2' && fempty "$td/outer_3_mid.txt" \
    && fempty "$td/tl_mid_err.txt" && fempty "$td/outer_3.txt"
}

check_dir_cached_and_no_candidate() {
  local mode
  for mode in off on; do
    local d1="$td/dc_${mode}_1" d2="$td/dc_${mode}_2"
    mkdir -p "$d1" "$d2"
    make_tool "$d1/dt" 'D1' || return 1
    make_tool "$d2/dt" 'D2' || return 1
    (
      if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
      PATH="$d1:$d2:$orig_path"
      dt > "$td/dc_first_${mode}.txt"
      rm "$d1/dt" 2>"$td/dc_rm_${mode}.txt"
      mkdir "$d1/dt" 2>"$td/dc_mk_${mode}.txt"
      dt > "$td/dc_out_${mode}.txt" 2> "$td/dc_err_${mode}.txt"
      rc=$?
      h=$(hash -t dt 2>"$td/dc_h_${mode}_err.txt")
      printf '%s|%s' "$rc" "$h" > "$td/dc_res_${mode}.txt"
    ) > "$td/outer_out_4_${mode}.txt" 2> "$td/outer_4_${mode}.txt"
    [ "$?" -eq 0 ] || return 1
  done
  local roff ron hoff hon
  IFS='|' read -r roff hoff < "$td/dc_res_off.txt" || :
  IFS='|' read -r ron hon < "$td/dc_res_on.txt" || :

  local n1="$td/nc_1" n2="$td/nc_2"
  mkdir -p "$n1" "$n2"
  make_tool "$n1/onlyd1" 'ONLY1' || return 1
  (
    shopt -s checkhash
    PATH="$n1:$n2:$orig_path"
    onlyd1 > "$td/nc_first.txt"
    mv "$n1" "${n1}_away" 2>"$td/nc_mv_err.txt"
    onlyd1 > "$td/nc_out.txt" 2> "$td/nc_err.txt"
    rnc=$?
    printf '%s|%s' "$rnc" "$PATH" > "$td/nc_res.txt"
  ) > "$td/outer_out_4c.txt" 2> "$td/outer_4.txt"
  local src=$? rnc pnc
  IFS='|' read -r rnc pnc < "$td/nc_res.txt" || :

  printf 'roff=%s ron=%s hon=%s rnc=%s\n' "$roff" "$ron" "$hon" "$rnc" > "$td/diag_k4.txt"
  [ "$src" -eq 0 ] && [ "$roff" = '126' ] && [ "$ron" = '0' ] && [ "$hon" = "$td/dc_on_2/dt" ] \
    && [ "$rnc" -eq 127 ] && [ "$pnc" = "$n1:$n2:$orig_path" ] \
    && fline "$td/dc_out_on.txt" 'D2' && fempty "$td/dc_out_off.txt" && fempty "$td/nc_out.txt" \
    && fempty "$td/dc_err_on.txt" && fnonempty "$td/dc_err_off.txt" && fnonempty "$td/nc_err.txt" \
    && fempty "$td/outer_4_off.txt" && fempty "$td/outer_4_on.txt" && fempty "$td/outer_4.txt"
}

check_path_swap_into_cached_dirname() {
  local mode
  for mode in off on; do
    local d1="$td/sw_${mode}_1" d2="$td/sw_${mode}_2"
    mkdir -p "$d1" "$d2"
    make_tool "$d1/sw" 'OLD_D1' || return 1
    make_tool "$d2/sw" 'NEW_D2' || return 1
    (
      if [ "$mode" = off ]; then shopt -u checkhash; else shopt -s checkhash; fi
      PATH="$d1:$d2:$orig_path"
      sw > "$td/sw_first_${mode}.txt"
      h0=$(hash -t sw 2>"$td/sw_h0_${mode}_err.txt")
      mv "$d1" "${d1}_tmp" 2>"$td/sw_mv1_${mode}_err.txt"
      mv "$d2" "$d1" 2>"$td/sw_mv2_${mode}_err.txt"
      sw > "$td/sw_after_${mode}.txt" 2> "$td/sw_err_${mode}.txt"
      rc=$?
      h1=$(hash -t sw 2>"$td/sw_h1_${mode}_err.txt")
      printf '%s|%s|%s' "$h0" "$rc" "$h1" > "$td/sw_res_${mode}.txt"
    ) > "$td/outer_out_5_${mode}.txt" 2> "$td/outer_5_${mode}.txt"
    [ "$?" -eq 0 ] || return 1
    fempty "$td/outer_5_${mode}.txt" || return 1
  done
  local h0off r_off h1off h0on r_on h1on
  IFS='|' read -r h0off r_off h1off < "$td/sw_res_off.txt" || :
  IFS='|' read -r h0on r_on h1on < "$td/sw_res_on.txt" || :
  printf 'off=%s,%s,%s on=%s,%s,%s\n' "$h0off" "$r_off" "$h1off" "$h0on" "$r_on" "$h1on" > "$td/diag_k5.txt"
  [ "$h0off" = "$td/sw_off_1/sw" ] && [ "$r_off" -eq 0 ] && [ "$h1off" = "$td/sw_off_1/sw" ] \
    && [ "$h0on" = "$td/sw_on_1/sw" ] && [ "$r_on" -eq 0 ] && [ "$h1on" = "$td/sw_on_1/sw" ] \
    && fline "$td/sw_after_off.txt" 'NEW_D2' && fline "$td/sw_after_on.txt" 'NEW_D2' \
    && fempty "$td/sw_err_off.txt" && fempty "$td/sw_err_on.txt"
}

check_slash_and_function_shadow() {
  (
    PATH="$orig_path"
    rel="$td/sl_rel"
    mkdir -p "$rel"
    make_tool "$rel/rel_tool" 'SLASH'
    ( cd "$rel" && ./rel_tool > "$td/sl_out.txt" 2> "$td/sl_err.txt" )
    rrc=$?
    hrc1=0; hash -t ./rel_tool >/dev/null 2>"$td/sl_ht1_err.txt" || hrc1=$?
    hrc2=0; hash -t rel_tool >/dev/null 2>"$td/sl_ht2_err.txt" || hrc2=$?

    u1="$td/fn_u1"; u2="$td/fn_u2"
    mkdir -p "$u1" "$u2"
    make_tool "$u1/utool" 'EXT1'
    make_tool "$u2/utool" 'EXT2'
    shopt -u checkhash
    PATH="$u1:$u2:$orig_path"
    utool > "$td/fn_first.txt"
    utool() { printf 'FUNC\n'; }
    utool > "$td/fn_fout.txt"
    hfn=$(hash -t utool 2>"$td/fn_hfn_err.txt")
    unset -f utool 2>"$td/fn_unset_err.txt"
    mv "$u1" "${u1}_away" 2>"$td/fn_mv_err.txt"
    utool > "$td/fn_off_o.txt" 2> "$td/fn_off_e.txt"
    roff=$?
    shopt -s checkhash
    utool > "$td/fn_on_o.txt" 2> "$td/fn_on_e.txt"
    ron=$?
    hon=$(hash -t utool 2>"$td/fn_hon_err.txt")
    printf '%s|%s|%s|%s|%s|%s|%s' "$rrc" "$hrc1" "$hrc2" "$hfn" "$roff" "$ron" "$hon" > "$td/r6.txt"
  ) > "$td/outer_out_6.txt" 2> "$td/outer_6.txt"
  local src=$? rrc h1 h2 hfn roff ron hon
  IFS='|' read -r rrc h1 h2 hfn roff ron hon < "$td/r6.txt" || :
  printf 'rrc=%s h1=%s h2=%s roff=%s ron=%s\n' "$rrc" "$h1" "$h2" "$roff" "$ron" > "$td/diag_k6.txt"
  [ "$src" -eq 0 ] && [ "$rrc" -eq 0 ] && [ "$h1" -eq 1 ] && [ "$h2" -eq 1 ] \
    && [ "$hfn" = "$td/fn_u1/utool" ] && [ "$roff" -eq 127 ] && [ "$ron" -eq 0 ] && [ "$hon" = "$td/fn_u2/utool" ] \
    && fline "$td/sl_out.txt" 'SLASH' && fline "$td/fn_fout.txt" 'FUNC' && fline "$td/fn_on_o.txt" 'EXT2' \
    && fempty "$td/sl_err.txt" && fempty "$td/fn_on_e.txt" && fempty "$td/fn_unset_err.txt" \
    && fnonempty "$td/fn_off_e.txt" && fempty "$td/outer_6.txt"
}

check_per_entry_cache_independence() {
  local d1="$td/pi_1" d2="$td/pi_2"
  mkdir -p "$d1" "$d2"
  make_tool "$d1/tb" 'B1' || return 1
  make_tool "$d2/tb" 'B2' || return 1
  make_tool "$d1/to" 'O1' || return 1
  (
    shopt -u checkhash
    PATH="$d1:$d2:$orig_path"
    tb > "$td/pi_b0.txt"
    to > "$td/pi_o0.txt"
    hb0=$(hash -t tb 2>"$td/pi_hb0_err.txt")
    ho0=$(hash -t to 2>"$td/pi_ho0_err.txt")
    mv "$d1" "${d1}_away" 2>"$td/pi_mv_err.txt"
    tb > "$td/pi_b_off.txt" 2> "$td/pi_be_off.txt"
    rb_off=$?
    to > "$td/pi_o_off.txt" 2> "$td/pi_oe_off.txt"
    ro_off=$?
    shopt -s checkhash
    tb > "$td/pi_b_on.txt" 2> "$td/pi_be_on.txt"
    rb_on=$?
    hb_on=$(hash -t tb 2>"$td/pi_hb_on_err.txt")
    to > "$td/pi_o_on.txt" 2> "$td/pi_oe_on.txt"
    ro_on=$?
    printf '%s|%s|%s|%s|%s|%s|%s' "$hb0" "$ho0" "$rb_off" "$ro_off" "$rb_on" "$hb_on" "$ro_on" > "$td/r7.txt"
  ) > "$td/outer_out_7.txt" 2> "$td/outer_7.txt"
  local src=$? hb0 ho0 rboff rooff rbon hbon roon
  IFS='|' read -r hb0 ho0 rboff rooff rbon hbon roon < "$td/r7.txt" || :
  printf 'off=%s,%s on=%s,%s,%s,%s\n' "$rboff" "$rooff" "$rbon" "$hbon" "$roon" > "$td/diag_k7.txt"
  [ "$src" -eq 0 ] && [ "$hb0" = "$d1/tb" ] && [ "$ho0" = "$d1/to" ] \
    && [ "$rboff" -eq 127 ] && [ "$rooff" -eq 127 ] && [ "$rbon" -eq 0 ] && [ "$hbon" = "$d2/tb" ] && [ "$roon" -eq 127 ] \
    && fline "$td/pi_b_on.txt" 'B2' && fempty "$td/pi_be_on.txt" \
    && fnonempty "$td/pi_be_off.txt" && fnonempty "$td/pi_oe_on.txt" && fempty "$td/outer_7.txt"
}

check_hash_listing_views() {
  (
    PATH="$orig_path"
    d1="$td/hv_1"; d2="$td/hv_2"
    mkdir -p "$d1" "$d2"
    make_tool "$d1/ha_tool" 'HA1'
    make_tool "$d1/hb_tool" 'HB1'
    PATH="$d1:$d2:$orig_path"
    ha_tool > "$td/hv_a1.txt"
    hb_tool > "$td/hv_b1.txt"
    mv "$d1" "${d1}_mv" 2>"$td/hv_mv_err.txt"
    hash -t ha_tool > "$td/hv_ht.txt" 2>"$td/hv_ht_err.txt"
    htrc=$?
    hash -l > "$td/hv_hl.txt" 2>"$td/hv_hl_err.txt"
    hlrc=$?
    hash > "$td/hv_hall.txt" 2>"$td/hv_hall_err.txt"
    harc=$?
    hash -t never_cached_tool_xyz > /dev/null 2>"$td/hv_miss_err.txt"
    mrc=$?
    hl=''
    IFS= read -r -d '' hl < "$td/hv_hl.txt" 2>/dev/null || :
    hall=''
    IFS= read -r -d '' hall < "$td/hv_hall.txt" 2>/dev/null || :
    n1=no; n2=no; p1=no; p2=no; ha=no
    case "$hl" in *ha_tool*) n1=yes ;; esac
    case "$hl" in *hb_tool*) n2=yes ;; esac
    case "$hl" in *"$d1/ha_tool"*) p1=yes ;; esac
    case "$hl" in *"$d1/hb_tool"*) p2=yes ;; esac
    case "$hall" in *"$d1/ha_tool"*) ha=yes ;; esac
    printf '%s|%s|%s|%s|%s|%s|%s|%s|%s' "$htrc" "$hlrc" "$harc" "$mrc" "$n1" "$n2" "$p1" "$p2" "$ha" > "$td/r8.txt"
  ) > "$td/outer_out_8.txt" 2> "$td/outer_8.txt"
  local src=$? htrc hlrc harc mrc n1 n2 p1 p2 ha
  IFS='|' read -r htrc hlrc harc mrc n1 n2 p1 p2 ha < "$td/r8.txt" || :
  printf 'rcs=%s,%s,%s,%s flags=%s%s%s%s%s\n' "$htrc" "$hlrc" "$harc" "$mrc" "$n1" "$n2" "$p1" "$p2" "$ha" > "$td/diag_k8.txt"
  [ "$src" -eq 0 ] && [ "$htrc" -eq 0 ] && [ "$hlrc" -eq 0 ] && [ "$harc" -eq 0 ] && [ "$mrc" -ne 0 ] \
    && [ "$n1" = 'yes' ] && [ "$n2" = 'yes' ] && [ "$p1" = 'yes' ] && [ "$p2" = 'yes' ] && [ "$ha" = 'yes' ] \
    && fline "$td/hv_ht.txt" "$td/hv_1/ha_tool" && fempty "$td/hv_hl_err.txt" && fempty "$td/hv_hall_err.txt" && fempty "$td/outer_8.txt"
}

check_gitbash_522_adv_matrix() {
  local snippet expected out53 out52 rc53 rc52
  snippet='export LC_ALL=C
orig_path=$PATH
td=$(mktemp -d) || exit 9
trap '\''rm -rf "$td"'\'' EXIT
mkdir -p "$td/d1" "$td/d2"
printf "#!/bin/sh\nprintf \"M1\\n\"\n" > "$td/d1/mx"
printf "#!/bin/sh\nprintf \"M2\\n\"\n" > "$td/d2/mx"
chmod +x "$td/d1/mx" "$td/d2/mx"
(
  shopt -u checkhash
  PATH="$td/d1:$orig_path"
  mx > "$td/e0.txt"
  cd /tmp 2>/dev/null || cd "$td"
  hash -t mx >/dev/null 2>/dev/null; hcd=$?
  cd "$td"
  export PATH="$PATH"
  hash -t mx >/dev/null 2>/dev/null; hexp=$?
  printf "cd_kept=%s export_flush=%s\n" "$hcd" "$hexp"
) 2>"$td/oe0.txt"
for kind in direct nested; do
  (
    shopt -s checkhash
    PATH="$td/d1:$td/d2:$orig_path"
    mx > "$td/first_$kind.txt"
    mv "$td/d1" "$td/away_$kind"
    if [ "$kind" = direct ]; then
      mx > "$td/o_$kind.txt" 2> "$td/e_$kind.txt"
    else
      ( mx ) > "$td/o_$kind.txt" 2> "$td/e_$kind.txt"
    fi
    rc=$?
    h=$(hash -t mx 2>/dev/null)
    hd=none; case "$h" in "$td/d1"/*) hd=d1 ;; "$td/d2"/*) hd=d2 ;; esac
    printf "%s rc=%s out=%s hdir=%s\n" "$kind" "$rc" "$(<"$td/o_$kind.txt")" "$hd"
  ) 2>"$td/outer_$kind.txt"
  mv "$td/away_$kind" "$td/d1"
done
for f in "$td"/oe0.txt "$td"/outer_*.txt; do
  [ ! -s "$f" ] || exit 5
done
'
  expected='cd_kept=0 export_flush=1
direct rc=0 out=M2 hdir=d2
nested rc=0 out=M2 hdir=d1'
  out53=$("$BASH" -c "$snippet" 2>"$td/gm53_err.txt")
  rc53=$?
  out52=$("$GITBASH" -c "$snippet" 2>"$td/gm52_err.txt")
  rc52=$?
  printf 'rc53=%s rc52=%s\n---53---\n%s\n---52---\n%s\n' "$rc53" "$rc52" "$out53" "$out52" > "$td/diag_k9.txt"
  [ "$rc53" -eq 0 ] && [ "$rc52" -eq 0 ] && fempty "$td/gm53_err.txt" && fempty "$td/gm52_err.txt" \
    && [ "$out53" = "$expected" ] && [ "$out52" = "$expected" ] && [ "$out53" = "$out52" ]
}

check_global_hygiene_and_outer_stderr() {
  local ok=1 f
  local files=(
    outer_1.txt outer_2.txt outer_3.txt outer_3_mid.txt
    outer_4.txt outer_4_off.txt outer_4_on.txt
    outer_5_off.txt outer_5_on.txt
    outer_6.txt outer_7.txt outer_8.txt gm53_err.txt gm52_err.txt
  )
  for f in "${files[@]}"; do
    [ -f "$td/$f" ] && fempty "$td/$f" || ok=0
  done
  [ "$PATH" = "$orig_path" ] || ok=0
  shopt -q checkhash 2>"$td/end_q_err.txt"
  local eq=$?
  [ "$eq" -eq "$script_q_rc" ] || ok=0
  fempty "$td/init_q_err.txt" && fempty "$td/end_q_err.txt" || ok=0
  trap -p EXIT > "$td/tr_file.txt" 2>"$td/tr_err.txt"
  fnonempty "$td/tr_file.txt" && fempty "$td/tr_err.txt" || ok=0
  printf 'ok=%s eq=%s src=%s\n' "$ok" "$eq" "$script_q_rc" > "$td/diag_k10.txt"
  [ "$ok" -eq 1 ]
}

main() {
  PATH="$orig_path"
  local keys=(
    path_export_reassign_and_cd_contrast
    shopt_bashopts_child_not_inherited
    three_level_subshell_hash_copy_chain
    dir_at_cached_and_no_candidate_127
    path_swap_into_cached_dirname
    slash_exec_and_function_shadowing
    per_entry_cache_independence_mixed
    hash_listing_views_cached_paths
    gitbash_522_adv_matrix_match
    global_hygiene_outer_stderr_clean
  )
  local fns=(
    check_path_export_cd_contrast
    check_shopt_bashopts_child_inheritance
    check_three_level_hash_copy_chain
    check_dir_cached_and_no_candidate
    check_path_swap_into_cached_dirname
    check_slash_and_function_shadow
    check_per_entry_cache_independence
    check_hash_listing_views
    check_gitbash_522_adv_matrix
    check_global_hygiene_and_outer_stderr
  )
  local all_ok=1 i
  local out_lines=()
  for i in "${!keys[@]}"; do
    if "${fns[$i]}"; then
      out_lines+=("${keys[$i]}=true")
    else
      all_ok=0
      printf 'FAIL %s: ' "${keys[$i]}" >&2
      [ -f "$td/diag_k$((i+1)).txt" ] && cat "$td/diag_k$((i+1)).txt" >&2
      printf '\n' >&2
    fi
  done
  if [ "$all_ok" -ne 1 ] || [ "${#out_lines[@]}" -ne 10 ]; then
    exit 1
  fi
  printf '%s\n' "${out_lines[@]}"
}

main
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
path_export_reassign_and_cd_contrast=true
shopt_bashopts_child_not_inherited=true
three_level_subshell_hash_copy_chain=true
dir_at_cached_and_no_candidate_127=true
path_swap_into_cached_dirname=true
slash_exec_and_function_shadowing=true
per_entry_cache_independence_mixed=true
hash_listing_views_cached_paths=true
gitbash_522_adv_matrix_match=true
global_hygiene_outer_stderr_clean=true
```

前两条区分变量赋值、选项继承与进程导出：`path_export_reassign_and_cd_contrast=true` 中先建立缓存（hash -t 返回码 0），cd 到另一个子目录后 hash -t 返回码仍为 0（切目录不清表）；随后执行 export 形式的同值 PATH 赋值让 hash -t 变 1，重新跑工具建缓存后再做普通同值赋值又变 1，证明清表条件是「给 PATH 变量赋值」而不是只有 export。`shopt_bashopts_child_not_inherited=true` 里父 shell 打开 checkhash 后自身与 fork 圆括号子 shell 的 shopt -q 返回码都为 0，BASHOPTS 字符串里也包含 checkhash；但 export -p 输出中并不包含 BASHOPTS（默认未导出到环境），所以外部新启动的当前 bash 与 Git Bash 子进程执行 shopt -q 返回码都是 1。这精确区分了「内存里 fork 子 shell 继承」与「exec 新进程按环境变量初始化」两种机制，也提醒部署脚本不能假设父会话的 shopt 设置自动传给子脚本。

接下来两条看多层副本与候选边界：`three_level_subshell_hash_copy_chain=true` 的最外层子 shell 缓存 zt 到第一目录并关闭 checkhash；中层子 shell 打开 checkhash、移走第一目录并直接执行 zt 得到 Z2，此时中层哈希已更新到第二目录；在中层更新之后创建的最内层子 shell 里查 hash -t 精确看到第二目录路径（证明继承的是中层更新后的副本），而中层退出后最外层哈希仍停在第一目录、开关仍是关闭。`dir_at_cached_and_no_candidate_127=true` 再次确认目录占位时关闭模式 126、开启模式回退成功并更新哈希到 d2；另一场景里被测工具只存在于第一目录，开启 checkhash 把第一目录移走后依然返回 127、标准输出为空、错误非空，证明开启选项只做有效路径预检与重搜，不会凭空变出候选。`path_swap_into_cached_dirname=true` 做了一个很巧妙的对照：缓存 d1 路径后，通过连续 mv 把 d1 改名暂存再把 d2 改名成 d1 的原名，使缓存路径字符串本身重新指向了新内容文件。结果两种模式下都直接执行原缓存路径并输出 NEW_D2、哈希保持原 d1 路径不变——只要缓存路径自身仍然存在且可执行，checkhash 开启也不会去搜索 PATH 里后面的目录。

`slash_exec_and_function_shadowing=true` 前半段在目录里用 ./ 加相对文件名执行脚本返回码 0、输出 SLASH，随后 hash -t 无论是带斜杠全名还是纯命令名返回码都为 1，说明含斜杠路径查找不进入 PATH 命令哈希表。后半段先缓存外部工具到 u1，再定义同名 Shell 函数，调用输出函数内的 FUNC 而 hash -t 仍保留原外部路径；取消函数定义并把 u1 移走后，关闭模式执行报 127，开启模式回退输出 u2 的 EXT2 并把哈希更新到 u2。这体现了 Bash 命令查找顺序里函数先于外部路径哈希，而函数本身不占外部命令哈希槽位。`per_entry_cache_independence_mixed=true` 把两个命令缓存于同一目录：tb 在两个目录都有版本而 to 只在第一目录有，移走第一目录后关闭模式下两者都报 127（tb 明明第二目录有也被陈旧缓存挡住）；切到开启后 tb 回退输出 B2 并更新哈希到第二目录，而 to 依然 127，证明 checkhash 是按每个条目在每次执行时独立判断的。`hash_listing_views_cached_paths=true` 确认缓存存在时 hash -t、hash -l 与无参数 hash 列表都返回码 0 且列表里能看到缓存的工具名与缓存路径，而查询从未缓存过的名字返回非零码；所有这些调用都重定向了 stderr，外层标准错误文件保持 0 字节。

最后两条把双端一致性与全局卫生做成硬断言：`gitbash_522_adv_matrix_match=true` 将同值 export PATH 清表、cd 保留缓存、直接执行回退后哈希变 d2、嵌套子 shell 回退后外层哈希仍停 d1 四个场景合成固定脚本，在当前 bash 与 Git Bash 5.2.26 下分别运行，两个子进程返回码均为 0、stderr 捕获文件均为 0 字节，标准输出完全相同且精确等于三行期望文本（cd_kept=0、export_flush 为 1，direct 的 hdir 为 d2、nested 的 hdir 为 d1）。`global_hygiene_outer_stderr_clean=true` 汇总检查进阶脚本所有场景写出的外层 stderr 捕获文件全部存在且字节数为 0（包括各模式独立捕获文件与跨版本子进程错误文件），同时确认主脚本进程的 PATH 仍等于最初保存的原 PATH 字符串、收尾时 shopt -q checkhash 返回码与脚本启动时记录的返回值完全相等，且把内建 trap -p 直接重定向到文件而非放进命令替换后内容非空。这里额外提一个实测小坑：Bash 的 EXIT trap 在命令替换创建的子 shell 环境里会被重置，若在命令替换里执行 trap -p 去检查会拿到空输出；脚本改用内建命令直接重定向输出到临时文件就能真实读到当前 shell 的清理 trap 注册信息。

## 注意事项与适用边界

- 自定义 PATH 必须始终拼接原始系统 PATH，且测缓存期间绝不再给 PATH 赋值，同值赋值也会清空哈希表导致实验前提失效。
- 让 Bash 写缓存的命令要在当前 shell 直接重定向到文件执行，不要放进命令替换；同样注意额外圆括号子 shell 会隔离哈希更新。
- 权限位测试存在平台差异：实测 chmod 改非可执行后，Cygwin 关闭模式返回 126、开启回退成功，而 Git Bash MSYS 仍执行脚本返回 0。
- 判断预期失败优先看退出码与标准输出长度，错误文本仅在固定 LC_ALL 为 C 时检查固定英文子串；所有临时目录必须通过 trap 回收。

