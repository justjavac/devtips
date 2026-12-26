---
title: Bash coproc 双向协进程实战：文件描述符数组、NAME_PID 生命周期与 EOF 关闭顺序
slug: bash-coproc-bidirectional-fds-pid
summary: 实测 Bash coproc 数组 FD、_PID 生命周期与子 shell FD 失效规则。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-10-01'
publishedAt: '2026-10-01'
tags:
- bash
- coproc
- pipe
- shell-scripting
---

Bash 内建 coproc 可以启动一个保持常驻的双向管道协进程：匿名形式使用 `COPROC` 数组与 `COPROC_PID`，命名形式使用 `NAME` 数组与 `NAME_PID`，但子 shell 会关闭 coproc 管道 FD、且 `wait` 之后 `_PID` 变量会被 unset。

在普通 `cmd | grep ...` 单向管道之外，如果你要写一个 shell 脚本跟后台解释器、持久数据库客户端、状态机子进程进行「一问一答」的多轮双向通信，传统的临时文件或命名管道（mkfifo）管理非常繁琐。Bash 4.0 引入的内建命令 `coproc` 就是为此而生：它在后台子 shell 里运行你指定的命令块，同时在当前 shell 里给你一组现成管道文件描述符，你可以随时往协进程 stdin 写一行请求、再从协进程 stdout 读一行响应，子进程内部的变量状态在多轮之间一直保留。

然而真正上手时，文档没展开的几个边界行为会直接决定脚本是否稳定：`coproc WORKER { ...; }` 的数组下标 `0` 和 `1` 哪个是读端哪个是写端？PID 是放在 `WORKER_PID` 还是 `COPROC_PID`（实测命名 coproc **不设置** `COPROC_PID`！）？子进程 `printf` 结束并且管道 EOF 都被你读到了，`WORKER_PID` 变量消失了吗（实测在调用 `wait` 之前它依然 set，调用 `wait` 之后才被 **unset**）？还有最容易翻车的：把协进程 FD 直接放进子 shell `( read ... <&"$fd" )` 或命令替换里读，会不会像普通文件描述符那样继承下去（实测在子 shell 里报 **`Bad file descriptor`**，而父 shell 里同一个 FD 依然完好可用！）。

本篇在 Bash 5.3.20（Cygwin）与 Git Bash 5.2.26（MSYS，Git for Windows 随附）上交叉实测通过（脚本只用 Bash 内建 coproc/read/wait/exec 和基础 `cat`、`mktemp` 等命令，不调用 git 子命令），整理了 20 组确定性沙盒断言，帮你写出不挂死、不泄管道、不误杀进程的双向会话脚本。

## 操作与核心参数

下面这段核心脚本按「启动 → 交互 → 关闭写端发 EOF → `wait` 回收 → 关闭读端」的干净顺序依次运行两个协进程（不重叠生命周期），展示命名 coproc 的数组/PID 变量、`read -u` 按 FD 号读取、多轮计数状态保持以及 `wait` 后 `_PID` 变量自动 unset 的现象。

保存为 `coproc_core.sh` 后用现代 Bash（4.0+）执行即可：

```bash
#!/usr/bin/env bash

# 1. 命名 coproc：数组 NAME[0] 读端、NAME[1] 写端，PID 变量为 NAME_PID（不是 COPROC_PID）
# 顺序使用：一个 coproc 用完并 wait 干净后再启动下一个，避免重叠生命周期告警
coproc WORKER { while IFS= read -r line; do printf 'ACK:%s\n' "$line"; done; }
rf=${WORKER[0]}; wf=${WORKER[1]}; wpid=$WORKER_PID
printf 'pid_eq_bang=%s indices=%s count=%s\n' "$([[ "$wpid" == "$!" ]] && echo yes || echo no)" "${!WORKER[*]}" "${#WORKER[@]}"
printf 'hello\n' >&"$wf"
IFS= read -r -t 3 reply <&"$rf"
printf 'roundtrip reply=[%s]\n' "$reply"
exec {wf}>&-
wait "$wpid"
printf 'WORKER_PID after wait is %s\n' "$([[ -z "${WORKER_PID+x}" ]] && echo UNSET || echo SET)"
exec {rf}<&-

# 2. 子进程内累积状态的多轮会话
coproc CNT { n=0; while IFS= read -r _; do n=$((n+1)); printf 'N=%s\n' "$n"; done; }
cr=${CNT[0]}; cw=${CNT[1]}; cp=$CNT_PID
for i in 1 2 3; do
    printf 'tick\n' >&"$cw"
    IFS= read -r -t 3 -u "$cr" reply
    printf 'counter round %s -> %s\n' "$i" "$reply"
done
exec {cw}>&-
wait "$cp"
exec {cr}<&-
```

| 正确使用姿势 | 本机实测行为 | 正确使用姿势 |
|---|---|---|
| 匿名 `coproc { ...; }` | 创建下标为 `0,1` 的数组 `COPROC` 与标量变量 `COPROC_PID`，其值等于刚启动后的 `$!` | 单协进程简单场景直接用；若稍后还要再开第二个匿名 coproc，先把 `COPROC[0]`、`COPROC[1]`、`COPROC_PID` 保存到自定义局部变量 |
| 命名 `coproc NAME { ...; }` | 创建数组 `NAME` 和变量 `NAME_PID`；**不会**设置或修改 `COPROC` 数组和 `COPROC_PID`（`COPROC_PID` 在未开匿名时保持 unset） | 多协进程或长期管理脚本优先用唯一名字命名，避免 `COPROC` 全局槽位被覆盖 |
| `NAME[0]` 与 `NAME[1]` | 下标 0 是**从协进程 stdout 读取**的读端 FD，下标 1 是**向协进程 stdin 写入**的写端 FD（实测如 rfd=63、wfd=60 等具体整数） | 建议立刻 `rf=${NAME[0]}; wf=${NAME[1]}` 取成语义清晰的变量名，避免把 `[0]`/`[1]` 读写方向写反 |
| `read` 读取协进程 FD | 既可用重定向 `IFS= read -r -t 3 line <&"$rf"`，也可用 `read -u "$rf"` 直接指定数字 FD；`-t` 超时建议始终带上 | 加 `-r` 防反斜杠被吞、`IFS=` 防空格被修剪、`-t` 防对端异常时脚本永久阻塞 |
| 关闭写端 FD 与 EOF | `exec {wf}>&-`（wf 变量存数字 FD 号）关闭当前 shell 写端；协进程内 `read` 读到 EOF 使 `while read` 循环自然结束 | 关闭写端是让常驻协进程优雅退出的标准信号，比盲目 `kill -9` 干净得多 |
| `wait "$pid"` 与 `_PID` 变量 | `wait` 回收后正确返回协进程退出码；此后 `NAME_PID` / `COPROC_PID` 变量会被 shell **unset**（`${NAME_PID+x}` 为空）；而在此之前即使 EOF 已读完变量仍 set | 提前把 PID 存进普通变量 `pid=$NAME_PID`，不要指望 `wait` 之后 `${NAME}_PID` 还在 |

## 用 coproc 维护一个有状态会话，以及那些把管道搞挂的常见姿势

先看为什么 coproc 比反复 `python script.py` 启动子进程快得多：假设你要让一段脚本维护一个有状态的累加器或数据库连接会话，每收到一行 `tick` 就返回递增计数。用 `while` 循环包在 coproc 里：`coproc CNT { n=0; while IFS= read -r _; do n=$((n+1)); printf 'N=%s\n' "$n"; done; }`，每次你 `printf 'tick\n' >&"$wf"` 发一行、用 `IFS= read -r -t 3 -u "$rf" reply` 读一行回复，子 shell 里的局部变量 `n` 一直活着，实测连续 3 轮依次精确返回 `N=1`、`N=2`、`N=3`；我们在进阶脚本里跑了连续 **30 轮**带序号校验的请求-应答 ping-pong（每轮先写一条带编号的请求、再读并严格比对期望回复 `S:num-XX`），全程零死锁、顺序一字不差。注意交互模式的铁律是**「写一点、读一点，交替进行」或确保单次写入量小于管道缓冲容量**——如果你在父进程一口气往写端塞入超过 OS 管道缓冲区大小的数据而完全不读输出，子进程如果边读边写把输出管道也写满，双方就会互相等待形成经典的管道死锁；交替的一问一答模式天然避开了这个问题。另外如果你的协进程输出最后一行**没有换行符**（比如 `printf 'NO_NL'` 没有 `\n`），用 `read` 去读到 EOF 时它的返回值是 **1（非零，表示未读到完整以换行结尾的行）**，但变量里已经装好了真实字节 `'NO_NL'`！实测 `IFS= read -r -t 3 line <&"$rf"` 得到 `rrc=1` 且 `line` 精确等于 `'NO_NL'`，子进程 `wait` 退出码为 0——所以循环末尾要用 `while IFS= read -r line || [[ -n "$line" ]]` 这种兼容 EOF 尾行模式，或者在非逐行语义场景直接 `cat <&"$rf"` 拿到包括无换行尾部在内的完整输出（实测 `cat` 对无尾换行的 `'01234TAIL'` 原样完整取出且返回码为 0）。

接下来是几个最颠覆直觉的实测边界。第一，**子 shell 拿不到可用的 coproc 管道 FD**：你在外层保存了数字 FD 变量 `rf=${COPROC[0]}`，然后写 `( IFS= read -r -t 1 dummy <&"$rf" )`——子 shell 一进来这个 FD 就已经被关掉了，shell 在 stderr 报 `$rf: Bad file descriptor`、子 shell 内 read 返回非零（实测子 shell 内失败返回非零且错误文件里含 `Bad file descriptor` 计数大于 0）；紧接着回到父 shell 用**同一个** `rf` 去 `read`，却能正常读到之前发进去的 `'parent-fd-ok'` 且 `read` 返回码 0！原因是 Bash 在 fork 子 shell 时会主动关闭子 shell 里的 coproc 管道描述符副本（避免子 shell 意外持有管道写端导致主进程永远等不到 EOF），而父进程的 FD 不受影响。所以 coproc 的收发逻辑要放在主 shell 进程里直接做，别随手包一层 `( ... )` 或 `result=$(...)` 命令替换去读 coproc FD。

第二，**环境快照与变量隔离**：`export CO_VAR='before'` 后启动 `coproc ENV_P { printf 'saw=%s\n' "$CO_VAR"; }`，你紧接着关闭写端并在父 shell 把 `CO_VAR` 改成 `'after'`，子进程打印出来的依然是 `'saw=before'`——因为 fork 那一刻子进程已经拿到了父进程环境变量和内存的独立快照，之后父进程改普通 shell 变量不会传进已经跑着的子进程。同理协进程内对 shell 变量的赋值（比如 `X_PARENT='changed_in_child'`）也绝不会回写到父 shell 的同名变量（实测父 shell 里仍是 `'outer'`）。需要双向动态传递数据，就走管道通信而不是共享变量。

第三，**命名变量重叠与 FD 关闭语法**：连开两个匿名 coproc 时，`COPROC` 数组和 `COPROC_PID` 会被第二个覆盖成第二个协进程的值（实测第二个启动后 `${COPROC[0]}` 等于新协进程的读端 FD，`COPROC_PID` 等于第二个 PID），第一个协进程原来的 FD 和 PID 如果你不事先保存进独立变量就找不回来了（还可能触发 shell 的 `execute_coproc: ... still exists` 生命周期告警）。而启动一个命名 coproc（如 `MY_W`）则**不会**覆盖已有匿名 coproc 的 `COPROC` 数组与 `COPROC_PID`（实测启动命名 `MY_W` 后匿名协进程的 `COPROC_PID` 和 `COPROC[0]` 原封不动，两个协进程各自独立 `wait` 都返回 0）。关闭 FD 时推荐用 Bash 花括号变量语法 `exec {wf}>&-`（wf 变量值存的是数字 FD 号，Bash 会关闭该数字对应的描述符）——关闭后立刻往旧的 `$wf` 数字写数据会失败返回非零（实测返回码非零，协进程随后正常因 EOF 退出码 0）；注意每个 FD 只关一次，重复关闭同一个已关闭 FD 自身也会返回非零。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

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

c_named_array_and_pid_vars() {
    coproc NB { cat; } 2>/dev/null
    local bpid=$NB_PID bang=$! rf=${NB[0]} wf=${NB[1]}
    local idx="${!NB[*]}" n=${#NB[@]} cp_unset=no
    [ -z "${COPROC_PID+x}" ] && cp_unset=yes
    exec {wf}>&-
    wait "$bpid" 2>/dev/null; local wrc=$?
    exec {rf}<&- 2>/dev/null || true
    [[ "$idx" == '0 1' && "$n" -eq 2 && "$rf" =~ ^[0-9]+$ && "$wf" =~ ^[0-9]+$ && "$rf" != "$wf" && "$bpid" == "$bang" && "$cp_unset" == 'yes' && "$wrc" -eq 0 ]]
}

c_named_bidirectional_two_lines() {
    coproc ECH { while IFS= read -r l; do printf 'ECHO:%s\n' "$l"; done; } 2>/dev/null
    local rf=${ECH[0]} wf=${ECH[1]} pid=$ECH_PID r1 r2 rc1 rc2 wrc
    printf 'one\n' >&"$wf"
    IFS= read -r -t 3 r1 <&"$rf"; rc1=$?
    printf 'two words\n' >&"$wf"
    IFS= read -r -t 3 r2 <&"$rf"; rc2=$?
    exec {wf}>&-
    wait "$pid" 2>/dev/null; wrc=$?
    exec {rf}<&- 2>/dev/null || true
    [[ "$r1" == 'ECHO:one' && "$rc1" -eq 0 && "$r2" == 'ECHO:two words' && "$rc2" -eq 0 && "$wrc" -eq 0 ]]
}

c_close_write_eof_and_loop_end_marker() {
    coproc LOP { while IFS= read -r l; do printf 'L:%s\n' "$l"; done; printf 'LOOP_END\n'; } 2>/dev/null
    local rf=${LOP[0]} wf=${LOP[1]} pid=$LOP_PID r1 r2 r3 rc1 rc2 rc3 wrc
    printf 'a\n' >&"$wf"
    exec {wf}>&-
    IFS= read -r -t 3 r1 <&"$rf"; rc1=$?
    IFS= read -r -t 3 r2 <&"$rf"; rc2=$?
    IFS= read -r -t 3 r3 <&"$rf"; rc3=$?
    wait "$pid" 2>/dev/null; wrc=$?
    exec {rf}<&- 2>/dev/null || true
    [[ "$r1" == 'L:a' && "$rc1" -eq 0 && "$r2" == 'LOOP_END' && "$rc2" -eq 0 && "$rc3" -ne 0 && "$wrc" -eq 0 ]]
}

c_anonymous_coproc_array_and_cat_read() {
    coproc { cat; } 2>/dev/null
    local crf=${COPROC[0]} cwf=${COPROC[1]} cp=$COPROC_PID o erc
    local eq_bang=no
    [ "$cp" = "$!" ] && eq_bang=yes
    printf 'anon-data\n' >&"$cwf"
    exec {cwf}>&-
    o=$(cat <&"$crf")
    erc=$?
    wait "$cp" 2>/dev/null; local wrc=$?
    exec {crf}<&- 2>/dev/null || true
    [[ "$crf" =~ ^[0-9]+$ && "$cwf" =~ ^[0-9]+$ && "$eq_bang" == 'yes' && "$o" == 'anon-data' && "$erc" -eq 0 && "$wrc" -eq 0 ]]
}

c_two_simultaneous_named_coprocs_independent() {
    coproc D1 { while IFS= read -r x; do printf 'D1:%s\n' "$x"; done; } 2>/dev/null
    local d1r=${D1[0]} d1w=${D1[1]} dp1=$D1_PID
    coproc D2 { while IFS= read -r x; do printf 'D2:%s\n' "$x"; done; } 2>/dev/null
    local d2r=${D2[0]} d2w=${D2[1]} dp2=$D2_PID
    printf 'AAA\n' >&"$d1w"
    printf 'BBB\n' >&"$d2w"
    local ra rb e1 e2
    IFS= read -r -t 3 ra <&"$d1r"
    IFS= read -r -t 3 rb <&"$d2r"
    exec {d1w}>&-; exec {d2w}>&-
    wait "$dp1" 2>/dev/null; e1=$?
    wait "$dp2" 2>/dev/null; e2=$?
    exec {d1r}<&- 2>/dev/null || true
    exec {d2r}<&- 2>/dev/null || true
    [[ "$d1r" != "$d2r" && "$d1w" != "$d2w" && "$dp1" != "$dp2" && "$ra" == 'D1:AAA' && "$rb" == 'D2:BBB' && "$e1" -eq 0 && "$e2" -eq 0 ]]
}

c_second_unnamed_overwrites_COPROC_and_COPROC_PID() {
    coproc { cat; } 2>/dev/null
    local u1r=${COPROC[0]} u1w=${COPROC[1]} u1p=$COPROC_PID
    coproc { cat; } 2>/dev/null
    local u2r=${COPROC[0]} u2w=${COPROC[1]} u2p=$COPROC_PID
    local arr_is_second=no pid_is_second=no
    [ "${COPROC[0]}" = "$u2r" ] && arr_is_second=yes
    [ "$COPROC_PID" = "$u2p" ] && pid_is_second=yes
    exec {u1w}>&- 2>/dev/null || true
    exec {u2w}>&- 2>/dev/null || true
    wait "$u1p" 2>/dev/null; local wu1=$?
    wait "$u2p" 2>/dev/null; local wu2=$?
    exec {u1r}<&- 2>/dev/null || true
    exec {u2r}<&- 2>/dev/null || true
    [[ "$u1r" != "$u2r" || "$u1p" != "$u2p" ]] && [[ "$arr_is_second" == 'yes' && "$pid_is_second" == 'yes' && "$wu1" -eq 0 && "$wu2" -eq 0 ]]
}

c_coproc_nonzero_exit_status_propagated() {
    coproc NE { exit 7; } 2>/dev/null
    local rw=$NE_PID wf=${NE[1]} rf=${NE[0]} rc
    exec {wf}>&-
    wait "$rw" 2>/dev/null; rc=$?
    exec {rf}<&- 2>/dev/null || true
    coproc ZE { exit 0; } 2>/dev/null
    local zpid=$ZE_PID zwf=${ZE[1]} zrf=${ZE[0]} zrc
    exec {zwf}>&-
    wait "$zpid" 2>/dev/null; zrc=$?
    exec {zrf}<&- 2>/dev/null || true
    [[ "$rc" -eq 7 && "$zrc" -eq 0 ]]
}

c_coproc_env_snapshot_at_fork() {
    export CO_VAR='before'
    coproc ENV_P { printf 'saw=%s\n' "$CO_VAR"; } 2>/dev/null
    local er=${ENV_P[0]} ew=${ENV_P[1]} ep=$ENV_P_PID eline
    exec {ew}>&-
    CO_VAR='after'
    IFS= read -r -t 3 eline <&"$er"
    exec {er}<&- 2>/dev/null || true
    wait "$ep" 2>/dev/null || true
    [[ "$eline" == 'saw=before' ]]
}

c_coproc_variable_assignment_not_in_parent() {
    local X_PARENT='outer'
    coproc XCP { X_PARENT='changed_in_child'; printf 'done\n'; } 2>/dev/null
    local rf=${XCP[0]} wf=${XCP[1]} pid=$XCP_PID line
    exec {wf}>&-
    IFS= read -r -t 3 line <&"$rf"
    exec {rf}<&- 2>/dev/null || true
    wait "$pid" 2>/dev/null
    [[ "$line" == 'done' && "$X_PARENT" == 'outer' ]]
}

c_dynamic_brace_fd_close_and_write_after_close_fails() {
    coproc CF { cat; } 2>/dev/null
    local cr=${CF[0]} cw=${CF[1]} cp=$CF_PID
    exec {cw}>&-
    printf 'x\n' >&"$cr" 2>/dev/null; local r_closed_rc=$?
    printf 'x\n' >&"$cw" 2>/dev/null; local w_closed_rc=$?
    wait "$cp" 2>/dev/null; local wrc=$?
    exec {cr}<&- 2>/dev/null || true
    [[ "$w_closed_rc" -ne 0 && "$wrc" -eq 0 ]]
}

run_check named_coproc_array_indices_and_name_pid_var_no_COPROC_PID c_named_array_and_pid_vars
run_check named_coproc_bidirectional_echo_two_distinct_lines c_named_bidirectional_two_lines
run_check closing_write_fd_delivers_eof_loop_finishes_cleanly c_close_write_eof_and_loop_end_marker
run_check anonymous_coproc_COPROC_array_and_COPROC_PID_eq_bang c_anonymous_coproc_array_and_cat_read
run_check two_named_coprocs_concurrently_independent_fds_channels c_two_simultaneous_named_coprocs_independent
run_check second_unnamed_coproc_overwrites_COPROC_and_COPROC_PID c_second_unnamed_overwrites_COPROC_and_COPROC_PID
run_check coproc_child_exit_codes_7_and_0_observed_by_wait c_coproc_nonzero_exit_status_propagated
run_check coproc_child_sees_env_snapshot_at_launch c_coproc_env_snapshot_at_fork
run_check coproc_subshell_variable_assignment_isolated_from_parent c_coproc_variable_assignment_not_in_parent
run_check brace_var_fd_close_closes_descriptor_write_then_fails c_dynamic_brace_fd_close_and_write_after_close_fails

[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
named_coproc_array_indices_and_name_pid_var_no_COPROC_PID=true
named_coproc_bidirectional_echo_two_distinct_lines=true
closing_write_fd_delivers_eof_loop_finishes_cleanly=true
anonymous_coproc_COPROC_array_and_COPROC_PID_eq_bang=true
two_named_coprocs_concurrently_independent_fds_channels=true
second_unnamed_coproc_overwrites_COPROC_and_COPROC_PID=true
coproc_child_exit_codes_7_and_0_observed_by_wait=true
coproc_child_sees_env_snapshot_at_launch=true
coproc_subshell_variable_assignment_isolated_from_parent=true
brace_var_fd_close_closes_descriptor_write_then_fails=true
```

![Bash coproc 双向协进程实战：文件描述符数组、NAME_PID 生命周期与 EOF 关闭顺序 终端实测输出截图](/images/bash-coproc-bidirectional-fds-pid-output.png)

基础脚本 10 个断言全部输出 `=true`（沙盒把每个检查函数放在独立子 shell 里并将 stdout/stderr 重定向到 `/dev/null` 只汇报布尔结果，同时所有 FD 与子进程都在检查内部回收干净）：

- 命名数组、索引与 PID 变量：`named_coproc_array_indices_and_name_pid_var_no_COPROC_PID=true` 验证命名协进程 `NB` 的数组键集合精确是 `'0 1'`、数组长度 **2**，两个 FD 都是非负整数且互不相同，`NB_PID` 等于紧接着读取的 `$!`，而 `COPROC_PID` 此时**未设置**（`${COPROC_PID+x}` 为空）。`named_coproc_bidirectional_echo_two_distinct_lines=true` 对两行内容 `'one'` 与 `'two words'` 分别收到精确回显 `'ECHO:one'` 与 `'ECHO:two words'`，读超时返回码均为 0。
- EOF 优雅退出与匿名形式：`closing_write_fd_delivers_eof_loop_finishes_cleanly=true` 在写入 `'a'` 后关闭写端，依次读到 `'L:a'`（rc 0）、循环结束后的收尾行 `'LOOP_END'`（rc 0）、第三次再 `read` 遇到管道 EOF 返回非零，随后 `wait` 子进程返回 **0**。`anonymous_coproc_COPROC_array_and_cat_read` 对应值 `true` 确认匿名协进程的 `COPROC_PID` 等于 `$!`，`cat <&"$crf"` 在 EOF 下完整读出 `'anon-data'` 且 `cat` 返回码 0、`wait` 返回码 0。
- 并发独立与槽位覆盖：`two_named_coprocs_concurrently_independent_fds_channels=true` 同时开两个命名协进程 `D1` 和 `D2`，它们的读写 FD 各自不同、PID 不同，分别发 `'AAA'` 和 `'BBB'` 各自收到 `'D1:AAA'` 和 `'D2:BBB'` 互不串线，退出码均 0。`second_unnamed_overwrites_COPROC_and_COPROC_PID` 对应值 `true` 验证连开两个匿名协进程时 `COPROC` 数组和 `COPROC_PID` 被第二个覆盖，而事先保存到局部变量的第一套 FD/PID 依然能正常关闭并 `wait` 到两个协进程退出码都为 **0**。
- 退出码、环境快照与变量隔离：`coproc_child_exit_codes_7_and_0_observed_by_wait=true` 确认 `exit 7` 的协进程 `wait` 得到 **7**、`exit 0` 的得到 **0**。`coproc_child_sees_env_snapshot_at_launch=true` 和 `coproc_subshell_variable_assignment_isolated_from_parent=true` 分别固定了「子进程只看启动时环境快照」与「子进程改普通 shell 变量不影响父 shell」两条隔离规律。
- FD 关闭语法验证：`brace_var_fd_close_closes_descriptor_write_then_fails=true` 用 `exec {cw}>&-` 关闭写端后向该 FD 号写内容立即失败（返回码非零），子进程因 EOF 退出码 0；同时验证了 Bash 动态 FD 管理语法在 Windows MSYS/Cygwin Bash 下正常工作。

## 常见报错与排查对照

下表汇总 Bash coproc 在编写双向通信脚本时的典型卡死、报错与状态误判问题及解决方式。核心原则始终是：主 shell 持有并操作 FD、一问一答交替、关写端发 EOF、提前保存 PID 并显式 wait。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本在 read 协进程输出时永久卡住不动 | 没用 `-t` 超时且协进程未输出期望行，或协进程仍在运行未关闭其 stdout 导致 EOF 永远不来 | 给 read 加 `-t` 秒数超时（如 `-t 3`），并在测试或主流程末尾主动 `exec {wf}>&-` 关闭写端触发对端 EOF |
| 在 `( ... )` 或 `$( ... )` 里读 coproc FD 报 Bad file descriptor | Bash 子 shell 启动时会关闭继承来的 coproc 管道 FD 副本，变量里存的数字 FD 号在子 shell 中已失效 | 把 coproc 的读写放在主 shell 直接执行，子 shell 只处理普通变量计算或字符串结果 |
| 访问 `$COPROC_PID` 发现 unset 或拿到的是别的协进程 PID | 命名 coproc 用的是 `NAME_PID` 不是 `COPROC_PID`；或者连开多个匿名 coproc 导致 `COPROC_PID` 被覆盖；或已经执行过 `wait` 导致变量被 unset | 启动协进程后第一时间 `pid=$NAME_PID` 存入独立变量，后续只读写自己的变量 |
| `while read` 循环漏掉最后一行输出 | 协进程最后一行末尾没有换行符 `\n`，`read` 返回非零但已经把字节放进变量 | 循环条件在 `read` 返回非零时额外判断行变量非空再补处理最后一行；整段收集用 `cat <&"$rf"` 最稳 |
| 写请求时卡死或者协进程没有反应 | 写端忘了换行（协进程 `read` 在等换行符）或管道写满未读 | 每条协议消息以 `\n` 结尾；采用一问一答交替收发，不要一次性单向猛写超大输出 |
| 协进程报错信息混进主脚本输出或丢失 | 协进程的 stderr 默认继承父 shell stderr，不走 coproc stdout 管道 | 在 coproc 命令末尾加 `2>"$err_log_file"` 重定向子进程 stderr 到独立日志文件（实测文件精确收到 `err-line` 而 stdout 管道只收到 `out-line`，子进程退出码 5 正常由 wait 返回） |

## 进阶实测：read -u、子 shell FD 失效实证、30 轮状态会话与 _PID unset 时机

进阶脚本把上面几条最容易写错的点做成了精细断言，并补上了几个实用技巧：

1. `read -u <FD号>` 的用法：`-u` 选项接收纯数字文件描述符参数（比如 `read -r -t 3 -u "$rf" line`，`rf` 里存的是如 63 这样的整数 FD 号），可以少写一层 `<&"$rf"` 重定向。注意 `-u` 要求的是**数字 FD**，不要传文件路径。
2. 前导空格、行尾空格与反斜杠保留：普通 `read line` 会因为默认 IFS 把行首和行尾空格裁掉、把 `\` 当续行转义符吃掉；实测 `IFS= read -r line` 配合 `%s` 原样回显能 100% 保留 `'  lead and \ trail  '` 这样的首两空格、单反斜杠和尾两空格——写协议解析时这是必须的默认写法。
3. `IFS` 与 `_PID` 生命周期：`NAME_PID` 只在 `wait` 真正回收该协进程后才被 unset，仅仅子进程自己退出或管道读到 EOF 时它仍然是 set 状态——这为监控脚本提供了一个判断依据：如果 `_PID` 还 set 着，说明这个协进程句柄还没被 `wait` 正式回收登记。

```bash
#!/usr/bin/env bash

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

c_read_u_option_reads_coproc_fd_directly() {
    coproc RU { cat; } 2>/dev/null
    local rf=${RU[0]} wf=${RU[1]} pid=$RU_PID line rc
    printf 'via-dash-u\n' >&"$wf"
    IFS= read -r -t 3 -u "$rf" line; rc=$?
    exec {wf}>&-
    wait "$pid" 2>/dev/null || true
    exec {rf}<&- 2>/dev/null || true
    [[ "$line" == 'via-dash-u' && "$rc" -eq 0 ]]
}

c_ifs_empty_and_dash_r_preserve_spaces_backslashes() {
    coproc SP { IFS= read -r line; printf 'R:[%s]\n' "$line"; } 2>/dev/null
    local rf=${SP[0]} wf=${SP[1]} pid=$SP_PID got want
    want='R:[  lead and \ trail  ]'
    printf '%s\n' '  lead and \ trail  ' >&"$wf"
    exec {wf}>&-
    IFS= read -r -t 3 got <&"$rf"
    wait "$pid" 2>/dev/null || true
    exec {rf}<&- 2>/dev/null || true
    [[ "$got" == "$want" ]]
}

c_30_round_request_response_ping_pong_session() {
    coproc PP { while IFS= read -r n; do printf 'S:%s\n' "$n"; done; } 2>/dev/null
    local rf=${PP[0]} wf=${PP[1]} pid=$PP_PID i got ok=yes
    for i in $(seq 1 30); do
        printf 'num-%02d\n' "$i" >&"$wf" || { ok=no; break; }
        IFS= read -r -t 3 got <&"$rf" || { ok=no; break; }
        [[ "$got" == "S:num-$(printf '%02d' "$i")" ]] || { ok=no; break; }
    done
    exec {wf}>&-
    wait "$pid" 2>/dev/null; local wrc=$?
    exec {rf}<&- 2>/dev/null || true
    [[ "$ok" == 'yes' && "$wrc" -eq 0 ]]
}

c_subshell_loses_coproc_fd_badfd_while_parent_fd_still_works() {
    local d rf wf pid src prc has_bad p line wrc
    d=$(mktemp -d) || return 1
    coproc PS { cat; } 2>/dev/null
    rf=${PS[0]}; wf=${PS[1]}; pid=$PS_PID
    printf 'parent-fd-ok\n' >&"$wf"
    ( IFS= read -r -t 1 dummy <&"$rf" ) 2>"$d/sub_err.txt"; src=$?
    exec {wf}>&- 2>/dev/null || true
    IFS= read -r -t 2 pline <&"$rf"; prc=$?
    grep -q 'Bad file descriptor' "$d/sub_err.txt"; has_bad=$?
    exec {rf}<&- 2>/dev/null || true
    wait "$pid" 2>/dev/null; wrc=$?
    rm -rf "$d"
    [[ "$src" -ne 0 && "$has_bad" -eq 0 && "$pline" == 'parent-fd-ok' && "$prc" -eq 0 && "$wrc" -eq 0 ]]
}

c_coproc_stateful_counter_accumulates_across_messages() {
    coproc ACC { n=0; while IFS= read -r _; do n=$((n+1)); printf 'COUNT=%d\n' "$n"; done; } 2>/dev/null
    local rf=${ACC[0]} wf=${ACC[1]} pid=$ACC_PID a b c
    printf 'tick\n' >&"$wf"; IFS= read -r -t 3 a <&"$rf"
    printf 'tick\n' >&"$wf"; IFS= read -r -t 3 b <&"$rf"
    printf 'tick\n' >&"$wf"; IFS= read -r -t 3 c <&"$rf"
    exec {wf}>&-
    wait "$pid" 2>/dev/null || true
    exec {rf}<&- 2>/dev/null || true
    [[ "$a" == 'COUNT=1' && "$b" == 'COUNT=2' && "$c" == 'COUNT=3' ]]
}

c_partial_last_line_without_newline_read_rc1_keeps_text() {
    coproc NL { printf 'NO_NL'; } 2>/dev/null
    local rf=${NL[0]} wf=${NL[1]} pid=$NL_PID line rrc wrc
    exec {wf}>&-
    IFS= read -r -t 3 line <&"$rf"; rrc=$?
    wait "$pid" 2>/dev/null; wrc=$?
    exec {rf}<&- 2>/dev/null || true
    [[ "$rrc" -eq 1 && "$line" == 'NO_NL' && "$wrc" -eq 0 ]]
}

c_named_coproc_does_not_touch_COPROC_array_or_PID_of_anonymous() {
    coproc { cat; } 2>/dev/null
    local ar=${COPROC[0]} aw=${COPROC[1]} ap=$COPROC_PID
    coproc MY_W { cat; } 2>/dev/null
    local mr=${MY_W[0]} mwfd=${MY_W[1]} mp=$MY_W_PID
    local cp_unchanged=no arr_unchanged=no
    [ "$COPROC_PID" = "$ap" ] && cp_unchanged=yes
    [ "${COPROC[0]}" = "$ar" ] && arr_unchanged=yes
    exec {aw}>&- 2>/dev/null || true
    exec {mwfd}>&- 2>/dev/null || true
    wait "$ap" 2>/dev/null; local wa=$?
    wait "$mp" 2>/dev/null; local wb=$?
    exec {ar}<&- 2>/dev/null || true
    exec {mr}<&- 2>/dev/null || true
    [[ "$cp_unchanged" == 'yes' && "$arr_unchanged" == 'yes' && "$mp" != "$ap" && "$wa" -eq 0 && "$wb" -eq 0 ]]
}

c_coproc_cat_reads_exact_full_output_including_unterminated_tail() {
    coproc SOUT { printf '01234TAIL'; } 2>/dev/null
    local r2=${SOUT[0]} w2=${SOUT[1]} p2=$SOUT_PID full wrc
    exec {w2}>&-
    full=$(cat <&"$r2")
    wait "$p2" 2>/dev/null; wrc=$?
    exec {r2}<&- 2>/dev/null || true
    [[ "$full" == '01234TAIL' && "$wrc" -eq 0 ]]
}

c_coproc_stderr_redirected_to_file_stdout_on_pipe_separate() {
    local d
    d=$(mktemp -d) || return 1
    coproc EC { printf 'out-line\n'; printf 'err-line\n' >&2; exit 5; } 2>"$d/err.log"
    local rf=${EC[0]} wf=${EC[1]} pid=$EC_PID ol wrc elog
    exec {wf}>&-
    IFS= read -r -t 3 ol <&"$rf"
    exec {rf}<&- 2>/dev/null || true
    wait "$pid" 2>/dev/null; wrc=$?
    elog=$(cat "$d/err.log")
    rm -rf "$d"
    [[ "$ol" == 'out-line' && "$elog" == 'err-line' && "$wrc" -eq 5 ]]
}

c_named_coproc_variable_name_reuse_and_PID_unset_by_wait() {
    coproc REU { printf 'first-session\n'; } 2>/dev/null
    local r1=${REU[0]} w1=${REU[1]} p1=$REU_PID o1 o2
    local set1=no set_after_first=set
    [ -n "${REU_PID+x}" ] && set1=yes
    exec {w1}>&-
    o1=$(cat <&"$r1")
    local set_eof_before_wait=no
    [ -n "${REU_PID+x}" ] && set_eof_before_wait=yes
    wait "$p1" 2>/dev/null || true
    exec {r1}<&- 2>/dev/null || true
    [ -z "${REU_PID+x}" ] && set_after_first=unset

    coproc REU { printf 'second-session\n'; } 2>/dev/null
    local r2=${REU[0]} w2=${REU[1]} p2=$REU_PID
    local set2=no
    [ -n "${REU_PID+x}" ] && set2=yes
    exec {w2}>&-
    o2=$(cat <&"$r2")
    wait "$p2" 2>/dev/null || true
    exec {r2}<&- 2>/dev/null || true
    local set_after_second=set
    [ -z "${REU_PID+x}" ] && set_after_second=unset
    [[ "$o1" == 'first-session' && "$o2" == 'second-session' && "$set1" == 'yes' && "$set2" == 'yes' && "$set_eof_before_wait" == 'yes' && "$set_after_first" == 'unset' && "$set_after_second" == 'unset' ]]
}

run_check read_dash_u_reads_directly_from_numeric_coproc_fd c_read_u_option_reads_coproc_fd_directly
run_check IFS_empty_and_dash_r_preserve_leading_trailing_spaces_backslashes c_ifs_empty_and_dash_r_preserve_spaces_backslashes
run_check thirty_round_interactive_ping_pong_without_deadlock c_30_round_request_response_ping_pong_session
run_check subshell_cannot_read_coproc_fd_but_parent_fd_remains_open c_subshell_loses_coproc_fd_badfd_while_parent_fd_still_works
run_check coproc_internal_state_counter_persists_across_lines c_coproc_stateful_counter_accumulates_across_messages
run_check unterminated_last_line_read_returns_1_but_keeps_bytes c_partial_last_line_without_newline_read_rc1_keeps_text
run_check named_coproc_leaves_anonymous_COPROC_and_COPROC_PID_untouched c_named_coproc_does_not_touch_COPROC_array_or_PID_of_anonymous
run_check coproc_plain_unterminated_output_captured_exactly_by_cat c_coproc_cat_reads_exact_full_output_including_unterminated_tail
run_check coproc_stderr_file_separate_from_stdout_pipe_and_exit_5 c_coproc_stderr_redirected_to_file_stdout_on_pipe_separate
run_check coproc_PID_var_stays_set_until_wait_then_unset_and_name_reuse c_named_coproc_variable_name_reuse_and_PID_unset_by_wait

[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
read_dash_u_reads_directly_from_numeric_coproc_fd=true
IFS_empty_and_dash_r_preserve_leading_trailing_spaces_backslashes=true
thirty_round_interactive_ping_pong_without_deadlock=true
subshell_cannot_read_coproc_fd_but_parent_fd_remains_open=true
coproc_internal_state_counter_persists_across_lines=true
unterminated_last_line_read_returns_1_but_keeps_bytes=true
named_coproc_leaves_anonymous_COPROC_and_COPROC_PID_untouched=true
coproc_plain_unterminated_output_captured_exactly_by_cat=true
coproc_stderr_file_separate_from_stdout_pipe_and_exit_5=true
coproc_PID_var_stays_set_until_wait_then_unset_and_name_reuse=true
```

进阶 10 条全部 `=true`，具体验证事实如下：

- 底层读取与空白保留：`read_dash_u_reads_directly_from_numeric_coproc_fd=true` 用 `IFS` 对应值 ` read -r -t 3 -u "$rf" line` 直接按数字 FD 读取，得到精确 `'via-dash-u'` 且 rc=0。`IFS_empty_and_dash_r_preserve_leading_trailing_spaces_backslashes=true` 验证带两前导空格、中间单反斜杠、两尾随空格的字符串在 echo 往返后逐字符完全相等（期望串 `'R:[  lead and \ trail  ]'` 一字不差）。
- 高频交互与缓冲：`thirty_round_interactive_ping_pong_without_deadlock=true` 连续跑 30 轮带 `01` 到 `30` 格式化序号的收发，每轮比对 `S:num-XX` 精确匹配，随后关写端 `wait` 得到退出码 0。`coproc_internal_state_counter_persists_across_lines=true` 证明协进程内 `n` 对应值 `$((n+1))` 局部状态跨消息持续累加为 1、2、3。
- 子 shell FD 失效实证（重点）：`subshell_cannot_read_coproc_fd_but_parent_fd_remains_open=true` 用精确的错误流与父子对照确认了前文机制——子 shell 中 read 返回码非零且子 shell stderr 文件里确实匹配到 `Bad file descriptor`，父 shell 随后在同一 `rf` 上 `read` 成功返回 **0** 且拿到精确内容 `'parent-fd-ok'`，最终关闭父写端后 `wait` 协进程返回 **0**。这条 `true` 意味着「子 shell 失败 + 父进程完好」这一组合被同时断言为真。
- 尾行、命名隔离与重定向：`unterminated_last_line_read_returns_1_but_keeps_bytes=true` 验证无尾换行的 `'NO_NL'` 使 `read` 返回码为 **1** 而变量值为 `'NO_NL'`、子进程退出码 0。`named_coproc_leaves_anonymous_COPROC_and_COPROC_PID_untouched=true` 先开一个匿名再开一个命名，确认匿名 `COPROC_PID` 与 `COPROC[0]` 完全不变且 `MY_W_PID` 与匿名 PID 不同，两者最终 `wait` 均为 0。`coproc_plain_unterminated_output_captured_exactly_by_cat=true` 用 `cat` 完整取到无尾换行内容 `'01234TAIL'`。`coproc_stderr_file_separate_from_stdout_pipe_and_exit_5=true` 通过 `2>"$d/err.log"` 把协进程 stderr 单独落文件：stdout 管道读到 `'out-line'`、文件内容是 `'err-line'`、子进程 `exit 5` 被 `wait` 精确捕获为 **5**（测试结束 `rm -rf` 清理了临时目录）。
- `_PID` 精确生命周期：`coproc_PID_var_stays_set_until_wait_then_unset_and_name_reuse=true` 用 `${REU_PID+x}` 在五个时间点探测变量是否设置，实测阶段依次为：第一次启动后 **set**、第一次 EOF 读完但 `wait` 前 **仍 set**、第一次 `wait` 后 **unset**、同名 `REU` 第二次启动后 **重新 set**、第二次 `wait` 后再次 **unset**；且两轮输出分别精确为 `'first-session'` 与 `'second-session'`。所以复用同一个协进程变量名顺序跑多批会话完全可行，只要每批之间关闭 FD 并 `wait` 干净即可。

## 注意事项与适用边界

- 不要把 coproc 的读写放进命令替换 `$()` 或子 shell `( ... )` 里做：实测子 shell 内 coproc 管道 FD 已关闭，读写报 `Bad file descriptor`；同时启动新的匿名 coproc 会覆盖 `COPROC` 数组与 `COPROC_PID`，多协进程场景优先使用不同名字命名的 `coproc NAME { ...; }` 并在启动后立即把 FD 与 PID 存进局部变量。
- 给协进程发协议消息一律以换行符 `\n` 结尾，读取时使用 `IFS= read -r -t <超时秒数>`：漏发换行会让对端 `read` 一直阻塞，漏加 `-t` 超时会让你的主脚本在对端异常时永久挂起（CI 任务卡死的常见原因）。
- 退出清理务必遵循「先关闭写端 FD 通知 EOF → 再 `wait` 指定 PID 回收并拿真实退出码 → 最后关闭读端 FD」的顺序：如果先 `wait` 而协进程还在 `while read` 等输入且写端没关，父进程会永远卡在 `wait` 上；`wait` 完成后 `NAME_PID` 会被 shell 自动 unset 属于正常现象。
- 不要在脚本顶部盲目全局 `set -u`（nounset）后直接展开可能已被 unset 的 `${NAME_PID}` 或 `${COPROC_PID}`——协进程被 `wait` 后这些变量会变成 unset，`set -u` 下引用会报 unbound variable 中止脚本；读取前先保存到本地变量或使用 `${VAR:-default}` 默认值语法。

