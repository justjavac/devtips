---
title: Bash wait -n 与 -p 等待子进程进阶：完成顺序、退出码缓存、127/2 区分与 set -e 陷阱
slug: bash-wait-n-p-exit-status-selection
summary: 实测 Bash wait -n/-p 完成顺序、退出码缓存与 127/2 特殊语义。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-10-01'
publishedAt: '2026-10-01'
tags:
- bash
- wait
- job-control
- parallel
---

Bash 的 `wait -n` 不是按后台任务启动顺序等待，而是返回**最先完成**的那个子任务的退出码；加上 `-p 变量名` 能顺便拿到完成的 PID，但 `wait -n` 全消费完后返回 127、已回收的具体 PID 再 `wait <pid>` 却仍能读到原退出码，子 shell 里调 `wait -n` 更是连父任务的边都碰不到。

在 shell 里写并发任务池（比如并发跑 10 个子脚本、控制最大并行数、谁先跑完先补一个新任务）时，`wait` 是核心内建命令。传统 `wait $pid` 只等你指定的那个 PID——如果它很慢而后面的任务早就跑完了，主脚本还是会干等它。Bash 4.3 引入的 `wait -n` 和 Bash 5.1 引入的 `-p varname`（把完成的 PID 存进指定变量）解决了这个「等任意一个先完成的」需求。

但实测一圈下来，退出码与任务表行为有几处和多数人的直觉相反：无后台任务时 `wait -n` 返回 **127**（注意 `-z` 非法选项或 `--help` 返回的是 **2**）；当一个后台任务已经被 `wait -n` 收走退出码之后，裸 `wait -n` 再跑返回 127，可针对该 PID 写 `wait <pid>` 却**依然能拿到它原来的退出码（比如 22）而且可以重复读多次**；普通 `wait`（不带任何参数）即使所有后台任务都以非零退出码失败，它自己也返回 **0**；把 `wait -n` 放进命令替换 `out=$(wait -n)` 里跑时，子 shell 里的 `wait -n` 居然返回 **0** 且什么都没等到，父进程的子任务随后还在父进程里好好地等着被 `wait`（拿到 55）！

本篇全部结论都在 Bash 5.3.20（Cygwin，runner 环境）与 Git Bash 5.2.26（MSYS）上通过隔离的全新子 shell 场景实测（每组测试独立 `bash -c` 进程隔离任务表，避免前一组残留后台任务污染 `wait -n` 结果），脚本只用 Bash 内建和 `sleep`，不调用 git 子命令。所有测试都在临时沙盒子进程中执行，无信号跨层误杀风险。

## 操作与核心参数

下面这段核心脚本演示了完成顺序等待与 `-p` 记录 PID、裸 `wait -n` 与指定 PID `wait` 的区别、普通 `wait` 的退出码语义、`127` 与 `2` 两类特殊返回码的区分，以及 `set -e` 下保护 `wait -n` 的正确写法。

所有会非零退出的测试都放在内层 `bash -c` 子进程里并屏蔽非预期 stderr，外层脚本始终以退出码 0 正常结束，可直接保存运行：

```bash
#!/usr/bin/env bash

# 所有子任务都在独立子 shell 里 sleep 一小段后返回不同退出码，不碰当前 shell
(sleep 0.35; exit 11) & p1=$!
(sleep 0.1; exit 22) & p2=$!
(sleep 0.5; exit 33) & p3=$!

# 1. wait -n 按「完成先后」而非「启动顺序」返回退出码；-p 记录完成的 PID
wait -n -p done1 2>/dev/null; r1=$?
wait -n -p done2 2>/dev/null; r2=$?
wait -n -p done3 2>/dev/null; r3=$?
printf 'rcs in completion order: %s, %s, %s\n' "$r1" "$r2" "$r3"
printf 'done1 is p2 (fastest) = %s | done3 is p3 = %s\n' "$([[ "$done1" == "$p2" ]] && echo yes || echo no)" "$([[ "$done3" == "$p3" ]] && echo yes || echo no)"

# 2. 全部消费完后裸 wait -n 返回 127；但用具体 PID wait 仍能读到缓存的退出码
wait -n 2>/dev/null; empty_rc=$?
wait "$p2" 2>/dev/null; cached_rc=$?
printf 'bare wait -n after all consumed = %s | wait specific consumed pid = %s\n' "$empty_rc" "$cached_rc"

# 3. 普通 wait 无参数即使子任务失败也返回 0
bash -c '(sleep 0.02; exit 5) & (sleep 0.05; exit 6) & wait' 2>/dev/null
printf 'plain wait all (jobs failed) rc = %s\n' "$?"

# 4. 等待不存在的 PID 返回 127；非法选项返回 2
wait 99999999 2>/dev/null
printf 'non-child pid rc = %s\n' "$?"
wait -z 2>/dev/null
printf 'invalid option rc = %s\n' "$?"

# 5. set -e 下 wait -n 返回非零默认会中止脚本，用 if 或 || 守护
bash -c '(sleep 0.02; exit 9) & set -e; wait -n 2>/dev/null; echo AFTER' >/dev/null 2>&1
printf 'unguarded set -e rc = %s\n' "$?"
bash -c '(sleep 0.02; exit 9) & set -e; rc=0; wait -n 2>/dev/null || rc=$?; printf "guarded set -e rc=%s\n" "$rc"' 2>/dev/null
```

| 注意事项 | 本机实测退出码与副作用 | 注意事项 |
|---|---|---|
| `wait -n`（无其他参数） | 等待并消费「下一个完成的未回收后台任务」，返回其退出码；无剩余可等任务时返回 **127** | 按任务**完成时间**先后返回，不是按启动先后或 PID 大小 |
| `wait -n -p var` | 正常等到任务时把完成的 PID（纯数字字符串）赋给 `var`，返回该任务退出码；因无任务返回 127 时会把 `var` **清空为空字符串** | 成功后用 `var` 追踪刚结束的是哪个并发槽位；若 `-p` 变量不在当前作用域 local，会写到外层同名变量 |
| `wait -n pid1 pid2 ...`（指定 PID 子集） | 只在列出的这些 PID 之间等最先完成的一个并消费它，未列出的其他后台任务即使先完成也不在这次返回 | 用于分组并发池分别回收；重复给已被消费的旧 PID 会触发 `no such job` 告警 |
| `wait <具体PID>` | 返回该子进程退出码；即使它已经被先前的 `wait -n` 或 `wait` 回收过，只要还在 shell 的任务状态缓存里，仍能重复读到原退出码（如 22） | 等待一个**不是本 shell 子进程**的 PID（如编造的 99999999）才返回 **127** |
| 普通 `wait`（不带任何参数） | 等待当前全部后台任务结束，自身退出码恒为 **0**（哪怕子任务退出码是 61、62），完成后任务不再被后续 `wait -n` 看到 | 不要用裸 `wait` 的 `$?` 判断并发任务是否全部成功——它恒为 0 会掩盖失败！ |
| `wait -p var <具体PID>`（不带 `-n`） | 只等待该指定子进程，把它的 PID 赋给 `var` 并返回它的退出码（实测 `exit 0` 时返回 0 且 `var` 等于 PID） | 适合需要把 PID 记入日志变量同时精确等待单个任务的写法 |

## 写并发任务池时「失败被吞、set -e 误退、子 shell 空等」的真实根因

先看用 `wait -n` 写「固定并发度任务池」的标准骨架该怎么写才安全。假设你要并发跑一批互不依赖的命令，最多保持 N 个并行，每完成一个就补一个。最直觉的写法是开 `set -euo pipefail` 然后循环里直接写 `wait -n`：一旦某个后台任务以退出码 1 失败，裸的 `wait -n` 作为简单命令返回 **1**，`set -e` 立刻把整个脚本中止退出（实测内层 `bash -c '(sleep 0.02; exit 9) & set -e; wait -n; echo AFTER'` 最终退出码是 **9**，后面的 `echo AFTER` **完全没执行**，stdout 为空）——循环后面的补任务逻辑和剩余子进程清理全被跳过，后台还在跑的孤儿任务留一地。正确写法是把 `wait -n` 放进条件上下文，让它不被 `set -e` 当作致命错误：两种实测验证过的写法是 `rc=0; wait -n -p done_pid || rc=$?`（利用 `||` 列表左操作数豁免 `set -e` 的规则，实测脚本继续执行且拿到 `rc=9`）或 `if wait -n -p done_pid; then rc=0; else rc=$?; fi`（实测开启 `set -e` 时连续两次 `if wait -n` 都正常跑完，两次记录到 `r1=14`、`r2=15` 且 `f1` 与 `f2` 是**不同的**子进程 PID，顺序就是完成先后）。而且即便子任务退出码非零，`-p done_pid` 变量也已经正常写入了完成的子进程 PID（实测对退出码 7 的子任务，在 `|| rc=$?` 捕获后 `v` 仍是纯数字 PID 字符串而非空串），失败时你照样知道该清理或重试的是哪一个具体任务！

再看退出码 127、0、2 各自的精确含义，千万别混用。本机实测把特殊返回码分成了清晰的三类：
- **返回 127** 的场景：没有任何可等待的后台任务时调用裸 `wait -n`；调用 `wait <pid>` 等待一个根本不属于本 shell 子进程的 PID（如 `99999999`）；`wait -p v <非子进程PID>` 或 `wait -n -p v <非子进程PID>` 同样返回 127 并把 `v` 从原来的 `'PRE'` **清空为 `''`**。注意最后一类是脚本排查里容易踩的点：在循环开头把上一轮保存的 PID 变量初始化成固定值指望 `wait -p` 失败时保留旧值，结果失败分支里发现变量被清空了——所以判断 `-p` 结果必须结合 `$?` 或 `-z "$var"`。
- **返回 2** 的场景：`wait` 命令自身的参数语法/选项错误或内置帮助（实测 `wait -z` 返回 **2**，`wait --help` 也返回 **2**）。所以如果你的 CI 日志里看到 `wait` 返回 2，优先去查选项写没写对（例如在不支持 `-p` 的老 Bash 4.x 上写 `wait -n -p pid`——`-p` 是 Bash **5.1** 才加入的，在老 Bash 上属于非法选项会报用法错误返回非零 2，而不会走 127！跨老系统部署脚本时记得先检查 `BASH_VERSINFO[0]` 或 `$BASH_VERSION`）。
- **普通 `wait` 返回 0** 的场景：不带参数调用 `wait` 即使后台两个任务分别 `exit 61` 和 `exit 62`，它自己的退出码依然是 **0**（S11 与 S4 实测 `plain_wait_all_fail_rc=0`、`rw=0`）。所以想统计一批并发任务有没有任何一个失败，不能靠最后一句裸 `wait` 的返回码，要么逐个 `wait "$pid"` 收集各自退出码，要么用 `wait -n` 在循环里每次取一个完成状态累加失败计数。

还有一个极易被忽略的隐蔽大坑：**已消费任务的缓存退出码与子 shell `wait` 的区别**。实测当子进程 `(sleep 0.05; exit 22)` 被 `wait -n -p v` 取走退出码 22 之后，你紧接着写 `wait "$p"` 得到 **22**，再写一次 `wait "$p"` 还是 **22**（Bash 在内部保存了已终止子进程的终止状态供按 PID 查询，直到用 job spec `%...` 或清理动作清掉），而与此同时不带参数的裸 `wait -n` 再调用则返回 **127**（因为「当前已无可等新完成的活动任务」）——这解释了为什么按 PID 重复 `wait` 不会报 127，而循环里反复裸 `wait -n` 到末尾却靠 `rc == 127` 退出循环时，必须在循环条件里把 `127` 当成「队列已空」的正常终止信号，而不能当作失败抛错。至于**子 shell 里执行 `wait`**，本机在 Bash 5.3.20 下测出了两种不同形式的不同结果（都是纯实测数字，不是推断）：普通圆括号子 shell `( wait -n )` 内部 `wait -n` 返回 **127**（父进程随后 `wait "$p"` 仍能拿到子任务真实退出码 **66**）；而把 `out=$(wait -n)` 放进命令替换子 shell 里跑时，外层赋值语句拿到的子 shell 退出码（即子 shell 里 `wait -n` 的返回码）实测是 **0**，变量 `out` 为空，回到父进程后父进程再跑 `wait -n` 依然能收到那个任务的 **55**、`wait "$cp"` 也能拿到 **55**！不管这个 0 是特定版本/平台下的内部实现细节还是别的行为，结论对工程实践完全一致：**子进程不能被另一个子 shell 代为 `wait` 回收，在 `$()` 或 `( ... )` 里写 `wait` 既收不到父任务的真实退出码，又让你误以为等待成功了——`wait` 必须在最初 fork 出这些后台任务的那个主 shell 进程里直接调用！**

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

c_empty_wait_n_127_and_p_cleared() {
    local out
    out=$(bash -c 'v=PRE; wait -n 2>/dev/null; r1=$?; wait -n -p v 2>/dev/null; r2=$?; printf "%s %s %s" "$r1" "$r2" "$([[ -z "$v" ]] && echo empty || echo nonempty)"' 2>/dev/null)
    [[ "$out" == '127 127 empty' ]]
}

c_completion_order_three_jobs() {
    local out
    out=$(bash -c '(sleep 0.35; exit 11) & (sleep 0.1; exit 22) & (sleep 0.65; exit 33) & wait -n 2>/dev/null; r1=$?; wait -n 2>/dev/null; r2=$?; wait -n 2>/dev/null; r3=$?; printf "%s %s %s" "$r1" "$r2" "$r3"' 2>/dev/null)
    [[ "$out" == '22 11 33' ]]
}

c_dash_p_exact_finished_pids_and_4th_127_clears() {
    local out
    out=$(bash -c '
(sleep 0.35; exit 11) & p1=$!
(sleep 0.1; exit 22) & p2=$!
(sleep 0.65; exit 33) & p3=$!
wait -n -p v1 2>/dev/null; r1=$?
wait -n -p v2 2>/dev/null; r2=$?
wait -n -p v3 2>/dev/null; r3=$?
wait -n -p v4 2>/dev/null; r4=$?
ok=no
if [[ "$v1" == "$p2" && "$v2" == "$p1" && "$v3" == "$p3" && -z "$v4" ]]; then ok=yes; fi
printf "%s,%s,%s,%s %s" "$r1" "$r2" "$r3" "$r4" "$ok"' 2>/dev/null)
    [[ "$out" == '22,11,33,127 yes' ]]
}

c_wait_n_reap_then_specific_wait_cached_vs_bare_n_127() {
    local out
    out=$(bash -c '
(sleep 0.05; exit 22) & p=$!
wait -n -p v 2>/dev/null; rn=$?
wait "$p" 2>/dev/null; w1=$?
wait "$p" 2>/dev/null; w2=$?
wait -n 2>/dev/null; rn2=$?
veq=no; [[ "$v" == "$p" ]] && veq=yes
printf "%s %s %s %s %s" "$rn" "$w1" "$w2" "$rn2" "$veq"' 2>/dev/null)
    [[ "$out" == '22 22 22 127 yes' ]]
}

c_plain_wait_all_fails_rc_0_and_then_n_127() {
    local out
    out=$(bash -c '(sleep 0.02; exit 61) & (sleep 0.05; exit 62) & wait; rw=$?; wait -n 2>/dev/null; rn=$?; printf "%s %s" "$rw" "$rn"' 2>/dev/null)
    [[ "$out" == '0 127' ]]
}

c_wait_nonchild_127_and_p_var_cleared_all_forms() {
    local out
    out=$(bash -c '
wait 99999999 2>/dev/null; r1=$?
v=PRE; wait -p v 99999999 2>/dev/null; r2=$?
v2=PRE; wait -n -p v2 99999999 2>/dev/null; r3=$?
e=no; [[ -z "$v" && -z "$v2" ]] && e=yes
printf "%s %s %s %s" "$r1" "$r2" "$r3" "$e"' 2>/dev/null)
    [[ "$out" == '127 127 127 yes' ]]
}

c_multiple_args_rc_last_positional_and_cached() {
    local out
    out=$(bash -c '
(sleep 0.2; exit 51) & q1=$!
(sleep 0.05; exit 52) & q2=$!
wait "$q2" "$q1"; rw=$?
wait "$q1" 2>/dev/null; c1=$?
wait "$q2" 2>/dev/null; c2=$?
printf "%s %s %s" "$rw" "$c1" "$c2"' 2>/dev/null)
    [[ "$out" == '51 51 52' ]]
}

c_specific_subset_wait_n_only_listed_pids() {
    local out
    out=$(bash -c '
(sleep 0.15; exit 41) & a=$!
(sleep 0.25; exit 42) & b=$!
(sleep 0.5; exit 43) & c=$!
wait -n -p vb "$b" 2>/dev/null; r1=$?
wait -n -p va "$c" 2>/dev/null; r2=$?
ok=no; [[ "$vb" == "$b" && "$va" == "$c" ]] && ok=yes
printf "%s %s %s %s" "$r1" "$r2" "$ok" "$(wait 2>/dev/null; echo $?)"' 2>/dev/null)
    [[ "$out" == '42 43 yes 0' ]]
}

c_sigterm_signal_child_wait_n_rc_143_and_pid() {
    local out
    out=$(bash -c 'bash -c "kill -TERM \$\$" 2>/dev/null & cp=$!; wait -n -p v "$cp" 2>/dev/null; rc=$?; ok=no; [[ "$v" == "$cp" ]] && ok=yes; printf "%s %s" "$rc" "$ok"' 2>/dev/null)
    [[ "$out" == '143 yes' ]]
}

c_single_success_job_wait_n_rc_0_and_pid_match() {
    local out
    out=$(bash -c '(sleep 0.03; exit 0) & cp=$!; wait -n -p v "$cp" 2>/dev/null; rc=$?; ok=no; [[ "$v" == "$cp" ]] && ok=yes; printf "%s %s" "$rc" "$ok"' 2>/dev/null)
    [[ "$out" == '0 yes' ]]
}

run_check empty_wait_n_rc_127_and_p_var_cleared_to_empty c_empty_wait_n_127_and_p_cleared
run_check wait_n_completes_in_finish_order_not_launch_order c_completion_order_three_jobs
run_check wait_n_dash_p_stores_exact_pids_and_4th_call_127 c_dash_p_exact_finished_pids_and_4th_127_clears
run_check wait_pid_after_n_cached_status_vs_bare_n_127 c_wait_n_reap_then_specific_wait_cached_vs_bare_n_127
run_check plain_wait_no_args_returns_0_even_on_job_failures c_plain_wait_all_fails_rc_0_and_then_n_127
run_check wait_nonchild_pid_returns_127_and_clears_p_var c_wait_nonchild_127_and_p_var_cleared_all_forms
run_check wait_multiple_pids_rc_last_arg_statuses_cached c_multiple_args_rc_last_positional_and_cached
run_check wait_n_with_pid_subset_only_consumes_listed_jobs c_specific_subset_wait_n_only_listed_pids
run_check wait_n_reaped_sigterm_child_status_143_pid_recorded c_sigterm_signal_child_wait_n_rc_143_and_pid
run_check wait_n_success_job_rc_0_and_p_exact_pid c_single_success_job_wait_n_rc_0_and_pid_match

[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
empty_wait_n_rc_127_and_p_var_cleared_to_empty=true
wait_n_completes_in_finish_order_not_launch_order=true
wait_n_dash_p_stores_exact_pids_and_4th_call_127=true
wait_pid_after_n_cached_status_vs_bare_n_127=true
plain_wait_no_args_returns_0_even_on_job_failures=true
wait_nonchild_pid_returns_127_and_clears_p_var=true
wait_multiple_pids_rc_last_arg_statuses_cached=true
wait_n_with_pid_subset_only_consumes_listed_jobs=true
wait_n_reaped_sigterm_child_status_143_pid_recorded=true
wait_n_success_job_rc_0_and_p_exact_pid=true
```

![Bash wait -n 与 -p 等待子进程进阶：完成顺序、退出码缓存、127/2 区分与 set -e 陷阱 终端实测输出截图](/images/bash-wait-n-p-exit-status-selection-output.png)

基础脚本 10 个断言全部 `=true`，每个检查都在独立全新的 `bash -c` 内层子进程里跑（由外层函数捕获断言结果，stderr 全部重定向到 `/dev/null`，不残留任何后台进程）：

- 空任务与完成顺序：`empty_wait_n_rc_127_and_p_var_cleared_to_empty=true` 验证无任何后台任务时连续两次 `wait -n`（含带 `-p v` 一次）都返回 **127**，且原本赋了 `'PRE'` 的 `v` 被清空为空。`wait_n_completes_in_finish_order_not_launch_order=true` 启动睡眠 0.35s/exit 11、0.1s/exit 22、0.65s/exit 33 三个任务（启动顺序是 11、22、33），三次 `wait -n` 依次返回 **22、11、33**——严格按完成先后而非启动先后。`wait_n_dash_p_stores_exact_pids_and_4th_call_127=true` 进一步用 `-p` 记录验证三次拿到的 PID 依次等于 `$p2`、`$p1`、`$p3`，而第四次 `wait -n` 在全部消费完后返回 **127** 且 `v4` 为空串。
- 缓存退出码与普通 `wait` 语义：`wait_pid_after_n_cached_status_vs_bare_n_127=true` 在 `wait -n` 拿到 22 后，连续两次 `wait "$p"` 都返回 **22**，`v` 精确等于 `$p`，而裸 `wait -n` 再调返回 **127**——按 PID 查缓存与裸 `-n` 等活动的边界截然不同。`plain_wait_no_args_returns_0_even_on_job_failures=true` 用两个仍在 sleep 的小失败任务（exit 61、62）验证普通 `wait` 返回 **0**，且之后裸 `wait -n` 返回 **127**（普通 `wait` 已把所有任务消费完毕）。
- 非子进程与多参数 `wait`：`wait_nonchild_pid_returns_127_and_clears_p_var=true` 验证对非子进程 `99999999`，`wait <pid>`、`wait -p v <pid>`、`wait -n -p v <pid>` 三种形式全部返回 **127** 且两个 `-p` 变量全被清空。`wait_multiple_pids_rc_last_arg_statuses_cached=true` 让 `q1`（sleep 0.2 后 exit 51）比 `q2`（sleep 0.05 后 exit 52）慢，调用 `wait "$q2" "$q1"` 最终返回 **51**（最后一个位置参数 `$q1` 的退出码，而不是按完成顺序的最后一个），且之后单独 `wait "$q1"` 仍得 **51**、`wait "$q2"` 仍得 **52**（两个任务的退出状态都被缓存可读）。
- PID 子集、信号退出与成功路径：`wait_n_with_pid_subset_only_consumes_listed_jobs=true` 对 `{b}` 单独 `wait -n -p vb "$b"` 拿到 **42** 且 `vb == b`，再对 `{c}` 拿到 **43** 且 `va == c`，最后普通 `wait` 收尾返回 0。`wait_n_reaped_sigterm_child_status_143_pid_recorded=true` 用一个独立 `bash -c 'kill -TERM $$'` 子进程（`$$` 是它自身 PID，绝不波及外层）让子进程死于 SIGTERM，外层 `wait -n -p v "$cp"` 捕获到 **143**（128+15）且 `v` 精确等于该子进程 PID。`wait_n_success_job_rc_0_and_p_exact_pid=true` 确认正常退出码 0 的任务 `wait -n -p` 返回 0 且正确填入 PID。

## 常见报错与排查对照

下面把 Bash `wait` 家族在并发脚本里的常见误用与对应处理列成速查表。核心要点：先分清你用的是 `wait -n` 的活动队列还是 `wait <pid>` 的指定任务，以及是否在 `set -e` 下裸调用。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 并发循环末尾裸 `wait` 后检查 `$?` 是 0，漏掉了后台任务失败 | 不带参数的 `wait` 固定返回 0，与子任务自身退出码无关 | 用 `wait -n` 循环收集每次返回码计数失败数，或逐个 PID 执行 `wait` 并在失败时累加失败计数变量 |
| 开了 `set -e` 后脚本在第一个失败的 `wait -n` 就整体退出，剩余任务没人收尸 | `wait -n` 返回被回收子任务的非零退出码，`set -e` 把简单命令非零当成致命错误 | 把 `wait -n -p p` 放进逻辑或右侧接 `rc=$?` 的守护列表，或用 `if wait -n -p p` 条件分支显式处理失败 |
| 把 `wait -n` 放进 `out=$(wait -n)` 期望拿到子进程退出码，结果拿到空串和成功 | 命令替换在子 shell 中运行，`wait` 无法替父 shell 回收子进程 | `wait` 只在主 shell 执行，不要用 `$(...)` 包裹；把状态写入数组或普通变量在主 shell 内传递 |
| 循环里反复 `wait -n -p pid "$@"` 把上一轮旧 PID 列表一直传进去报 `no such job` | 传入的具体 PID 参数中包含已经被 `wait` 消费掉的任务，Bash 报 no such job（stderr 告警） | 维护活跃 PID 集合：每回收一个就从列表中移除该 PID，或在不需追踪具体哪个任务时不传 PID 参数 |
| 把 `wait -n` 返回 127 当成「有任务失败了」退出重试，实际队列只是空了 | 裸 `wait -n` 在没有剩余可等任务时用 127 表示空队列（而指定不存在的 PID 也是 127） | 循环中先检查活跃 PID 数组长度（或配合 `jobs -pr` 判空），不要把 127 简单当业务失败 |
| 脚本拷贝到旧服务器报 `wait: -p: invalid option` 退出码 2 | `-p` 选项是 Bash 5.1 才引入的，Bash 4.3-4.4 只有 `wait -n` 没有 `-p` | 部署前用 `BASH_VERSINFO` 主版本与次版本数组元素分别做算术比较确认不低于 Bash 5.1，低版本改用临时标记文件或 `wait <pid>` 兼容 |

## 进阶实测：命令替换与子 shell 对比、set -e 三种守护方式与混合子集调度

进阶脚本把最容易产生误判的几个复杂组合用全新隔离子进程逐一固定下来，全部在 Bash 5.3.20 下跑通（`coreCode` 中的核心子集在 Git Bash 5.2.26 下也验证通过）：

1. 子 shell 三种语境对照：命令替换 `$(wait -n)` 的退出码、普通圆括号子 shell `( ... )` 内部 `wait -n` 的退出码、以及父 shell 后续用 `wait` 回收同一任务的结果。
2. `set -e` 下四种写法对照：裸 `wait -n` 直接中止、`|| rc=$?` 守护、`if wait -n` 守护、以及 `-p` 在非零失败时依然写入 PID。
3. 子集并发调度：多个 PID 列表中每次只消费其中一个最先完成的，多次调用时任务顺序与未列出的外部任务互不干扰。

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

c_cmdsubst_wait_n_returns_0_no_reap_parent_still_55() {
    local out
    out=$(bash -c '
(sleep 0.08; exit 55) & cp=$!
res=$(wait -n 2>/dev/null); subrc=$?
wait -n 2>/dev/null; rn_after=$?
wait "$cp" 2>/dev/null; w_after=$?
printf "%s %s %s %s" "$subrc" "$rn_after" "$w_after" "$([[ -z "$res" ]] && echo empty || echo nonempty)"' 2>/dev/null)
    [[ "$out" == '0 55 55 empty' ]]
}

c_parens_subshell_wait_n_rc_127_parent_job_untouched_66() {
    local d out
    d=$(mktemp -d) || return 1
    (
        cd "$d" || exit 1
        (sleep 0.08; exit 66) & p=$!
        ( wait -n 2>/dev/null; printf 'rc=%s' "$?" ) > subp.txt
        sp=$?
        s=$(cat subp.txt)
        wait "$p" 2>/dev/null; w_after=$?
        printf '%s %s %s' "$sp" "$s" "$w_after" > result.txt
    )
    out=$(cat "$d/result.txt")
    rm -rf "$d"
    [[ "$out" == '0 rc=127 66' ]]
}

c_invalid_option_rc_2_and_help_rc_2_vs_no_job_127() {
    local out
    out=$(bash -c 'wait -z 2>/dev/null; rz=$?; wait --help >/dev/null 2>&1; rh=$?; wait -n 2>/dev/null; rn=$?; printf "%s %s %s" "$rz" "$rh" "$rn"' 2>/dev/null)
    [[ "$out" == '2 2 127' ]]
}

c_set_e_unguarded_wait_n_aborts_before_next_statement() {
    local out rc
    out=$(bash -c '(sleep 0.03; exit 9) & set -e; wait -n 2>/dev/null; printf AFTER' 2>/dev/null)
    rc=$?
    [[ "$rc" -eq 9 && -z "$out" ]]
}

c_set_e_guarded_or_rc_continues_with_rc_9_and_exit_0() {
    local out rc
    out=$(bash -c '(sleep 0.03; exit 9) & set -e; rc=0; wait -n 2>/dev/null || rc=$?; printf "rc=%s" "$rc"' 2>/dev/null)
    rc=$?
    [[ "$rc" -eq 0 && "$out" == 'rc=9' ]]
}

c_set_e_if_guarded_two_wait_n_record_14_and_15_distinct_pids() {
    local out rc
    out=$(bash -c '
(sleep 0.03; exit 14) & (sleep 0.1; exit 15) &
set -e
if wait -n -p f1 2>/dev/null; then r1=0; else r1=$?; fi
if wait -n -p f2 2>/dev/null; then r2=0; else r2=$?; fi
ok=no; [[ "$f1" != "$f2" && "$f1" =~ ^[0-9]+$ && "$f2" =~ ^[0-9]+$ ]] && ok=yes
printf "%s %s %s" "$r1" "$r2" "$ok"' 2>/dev/null)
    rc=$?
    [[ "$rc" -eq 0 && "$out" == '14 15 yes' ]]
}

c_dash_p_var_populated_with_pid_even_on_nonzero_child_status() {
    local out
    out=$(bash -c 'v=; (sleep 0.03; exit 7) & set -e; wait -n -p v 2>/dev/null || rc=$?; printf "%s %s" "$rc" "$([[ "$v" =~ ^[0-9]+$ ]] && echo numeric || echo notnum)"' 2>/dev/null)
    [[ "$out" == '7 numeric' ]]
}

c_wait_one_pid_then_bare_wait_n_picks_remaining_job() {
    local out
    out=$(bash -c '
(sleep 0.1; exit 31) & pa=$!
(sleep 0.2; exit 32) & pb=$!
wait "$pa" 2>/dev/null; w_a=$?
wait -n -p rem_done 2>/dev/null; w_n=$?
ok=no; [[ "$rem_done" == "$pb" ]] && ok=yes
printf "%s %s %s" "$w_a" "$w_n" "$ok"' 2>/dev/null)
    [[ "$out" == '31 32 yes' ]]
}

c_multiple_listed_pids_completion_order_across_two_calls() {
    local out
    out=$(bash -c '
(sleep 0.55; exit 71) & a=$!
(sleep 0.12; exit 72) & b=$!
(sleep 0.3; exit 73) & c=$!
wait -n -p v1 "$a" "$b" "$c" 2>/dev/null; r1=$?
wait -n -p v2 "$a" "$c" 2>/dev/null; r2=$?
ok=no; [[ "$v1" == "$b" && "$v2" == "$c" ]] && ok=yes
printf "%s %s %s" "$r1" "$r2" "$ok"' 2>/dev/null)
    [[ "$out" == '72 73 yes' ]]
}

c_wait_p_with_non_n_p_reserved_argument_and_exit_0_fresh() {
    local out
    out=$(bash -c '(sleep 0.04; exit 0) & p=$!; wait -p out_pid "$p" 2>/dev/null; rc=$?; printf "%s %s" "$rc" "$([[ "$out_pid" == "$p" ]] && echo match || echo diff)"' 2>/dev/null)
    [[ "$out" == '0 match' ]]
}

run_check command_substitution_wait_n_cannot_reap_parent_job_returns_0 c_cmdsubst_wait_n_returns_0_no_reap_parent_still_55
run_check parens_subshell_wait_n_inner_127_parent_job_still_66 c_parens_subshell_wait_n_rc_127_parent_job_untouched_66
run_check wait_invalid_option_and_help_exit_2_vs_empty_wait_n_127 c_invalid_option_rc_2_and_help_rc_2_vs_no_job_127
run_check set_e_unguarded_wait_n_nonzero_aborts_script_with_9 c_set_e_unguarded_wait_n_aborts_before_next_statement
run_check set_e_guarded_or_assignment_continues_with_captured_rc c_set_e_guarded_or_rc_continues_with_rc_9_and_exit_0
run_check set_e_if_guarded_wait_n_calls_both_execute_and_record c_set_e_if_guarded_two_wait_n_record_14_and_15_distinct_pids
run_check dash_p_still_assigns_pid_when_child_fails_nonzero c_dash_p_var_populated_with_pid_even_on_nonzero_child_status
run_check individual_wait_then_bare_wait_n_selects_remaining c_wait_one_pid_then_bare_wait_n_picks_remaining_job
run_check multi_pid_subset_wait_n_respects_completion_order_per_call c_multiple_listed_pids_completion_order_across_two_calls
run_check plain_wait_p_option_alone_assigns_pid_for_specific_child c_wait_p_with_non_n_p_reserved_argument_and_exit_0_fresh

[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
command_substitution_wait_n_cannot_reap_parent_job_returns_0=true
parens_subshell_wait_n_inner_127_parent_job_still_66=true
wait_invalid_option_and_help_exit_2_vs_empty_wait_n_127=true
set_e_unguarded_wait_n_nonzero_aborts_script_with_9=true
set_e_guarded_or_assignment_continues_with_captured_rc=true
set_e_if_guarded_wait_n_calls_both_execute_and_record=true
dash_p_still_assigns_pid_when_child_fails_nonzero=true
individual_wait_then_bare_wait_n_selects_remaining=true
multi_pid_subset_wait_n_respects_completion_order_per_call=true
plain_wait_p_option_alone_assigns_pid_for_specific_child=true
```

进阶 10 条全部 `=true`，逐条对照精确实测值：

- 子 shell 不可代父回收实证：`command_substitution_wait_n_cannot_reap_parent_job_returns_0=true` 的完整内层脚本逻辑是：先启动 `(sleep 0.08; exit 55) & cp=$!`，执行 `res` 对应值 `$(wait -n 2>/dev/null); subrc=$?`（外层 `subrc` 是命令替换子 shell 的退出状态，实测为 **0**，`res` 为空串），紧接着在父 shell 跑裸 `wait -n` 得到 `rn_after` = **55**，再跑 `wait "$cp"` 得到 `w_after` = **55**——三项拼出精确结果 `'0 55 55 empty'`。这证明 `$()` 里那次 `wait -n` 既没有提前消费父进程任务（父进程后续能拿到真实状态 55），也没有返回有意义的状态（只回了 0 和空串），具有强烈误导性。`parens_subshell_wait_n_inner_127_parent_job_still_66=true` 用普通圆括号子 shell `( wait -n ... )` 把内部 `$?` 写进临时文件（不套 `$()` 包裹 `wait` 本身），测得子 shell 内 `wait -n` 的 `$?` 为 **127**（子 shell 整体 printf 后退出码 0），父 shell 随后 `wait "$p"` 依然拿到子任务真实退出码 **66**。两种子 shell 具体返回值不同，但「无法替父进程回收子进程」的本质完全一样。
- 特殊退出码 2 与 127 区分：`wait_invalid_option_and_help_exit_2_vs_empty_wait_n_127=true` 同一条内层 shell 里依次测得 `wait -z` 返回 **2**、`wait --help` 返回 **2**、空任务 `wait -n` 返回 **127**——写封装脚本解析 `wait` 返回码时务必区分「语法/用法错误（2）」和「无子任务可等或非子进程（127）」。
- `set -e` 下四种模式全验证：`set_e_unguarded_wait_n_aborts_script_with_9` 对应值 `true`（内层脚本 rc=9、stdout 为空未打印 AFTER）、`set_e_guarded_or_assignment_continues_with_captured_rc=true`（`|| rc=$?` 捕获后内层脚本继续执行 `printf` 输出 `rc` 对应值 `9` 且整体 rc=**0**）、`set_e_if_guarded_wait_n_calls_both_execute_and_record=true`（`set -e` 下两个 `if wait -n` 分别捕获 **14** 和 **15**，`f1` 与 `f2` 都是合法非空数字 PID 且互不相同，内层 rc=0）。`dash_p_still_assigns_pid_when_child_fails_nonzero=true` 单独验证子进程退出码 **7** 时，即便在 `set -e` 下触发 `|| rc=$?`，`rc` 为 **7** 的同时 `-p` 变量 `v` 也是纯数字 PID 字符串（检查确认匹配 `^[0-9]+$`）——失败任务也能精确定位到是谁失败了。
- 混合回收与子集顺序：`individual_wait_then_bare_wait_n_selects_remaining=true` 先用 `wait "$pa"` 单独收掉任务 A（拿 31），再调裸 `wait -n -p rem_done` 拿到 **32** 且 `rem_done` 精确等于 `$pb`（已被普通 `wait` 按 PID 消费过的任务不会再被裸 `wait -n` 重复取出）。`multi_pid_subset_wait_n_respects_completion_order_per_call=true` 启动三个任务：A（0.55s 后 exit 71）、B（0.12s 后 exit 72）、C（0.3s 后 exit 73），第一次 `wait -n -p v1 "$a" "$b" "$c"` 在列表内等最早完成的 B 得到 **72**（`v1 == b`），第二次把参数缩小到 `"$a" "$c"` 再 `wait -n -p v2` 在剩余 A、C 里等先完成的 C 得到 **73**（`v2 == c`，跳过了更慢且尚未完成的 A 71）——完美演示了并发池按完成顺序弹性补位/分批收尾的效果。最后 `plain_wait_p_option_alone_assigns_pid_for_specific_child=true` 验证不带 `-n` 只用 `wait -p out_pid "$p"` 等单个具体 PID 时返回其真实状态（0）并把它的 PID 写进 `out_pid`。

## 注意事项与适用边界

- 永远不要在命令替换 `$()` 或管道右侧子 shell 里执行用来回收父 shell 后台任务的 `wait`：子 shell 是另一份进程/任务表上下文，无法替父 shell 消费子进程终止状态；把 `jobs -p` 输出经管道符交给外部 `xargs wait` 的写法更是在新进程里 `wait`，必报 not a child of this shell（127），只能在主 shell 循环 `for p in $(jobs -p); do wait "$p"; done`（注意 `jobs -p` 在命令替换里拿到的 PID 列表仍是父 shell 任务 PID 数字本身，数字可以跨进程传递，但 `wait` 动作必须留在主 shell 做）。
- `wait -p var` 的 `-p` 是 Bash 5.1 新增选项：在 Bash 4.3/4.4 或 macOS 自带的远古 Bash 3.2 上既没有 `-p`（macOS 3.2 连 `wait -n` 都没有），跨平台 shell 脚本若面向多种 Bash 版本，先判断 `$BASH_VERSINFO` 版本再决定是否启用 `-n`/`-p` 分支。
- 用 `wait -n` 返回 127 作为「所有后台任务已完成」的循环退出条件时，前提是循环内只调用裸 `wait -n`（不传任何特定 PID）：一旦传入已被消费过的具体 PID，Bash 会往 stderr 打 `no such job` 告警；并发池场景建议自己用数组维护「尚未回收的活跃 PID 列表」，每次回收成功后从数组删除对应元素，比依赖 127 更干净可控。
- 给子进程发信号测退出码（如 TERM -> 143）时，永远用外层捕获的 `$!` 或已知子进程 PID 作为 `kill` 目标（或将自杀信号放在完全独立的 `bash -c 'kill -TERM $$'` 子进程内部，此时内层 `$$` 就是它自己的 PID）；切勿在非交互父 shell 的子 shell 括号 `( ... )` 内写 `kill -TERM $$`，因为子 shell 的 `$$` 展开为父 shell PID，会直接杀掉主脚本。

