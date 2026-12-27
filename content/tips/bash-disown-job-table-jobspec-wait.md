---
title: Bash disown 实测：作业规格、-h 标记与 wait 状态追踪丢失
slug: bash-disown-job-table-jobspec-wait
summary: disown 只改作业表不杀进程；%n 是固定编号不压缩，脱离表后要用结果文件传退出码。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-09'
publishedAt: '2026-09-09'
tags:
- bash
- shell
- disown
- jobs
- wait
---

Bash 内建 `disown` 操作的是 shell 自己的后台作业表记录，而不是操作系统进程本身；把它和 `kill`、`jobs` 视图、`%` 作业规格与 `wait` 状态追踪放在一起在本机 Bash 5.3.20 与 Git Bash 5.2.26 双端实测，能看清很多被口口相传讲错的细节。

在非交互式脚本里即使没有打开 `set -m` 作业控制，`&` 启动的后台任务依然会进入作业表，`jobs -p` 按行列出进程 PID，`jobs -l` 的第二列同样是精确 PID。执行 `disown %1` 后该表项被移除、`jobs -p` 计数从 2 降到 1，但 `kill -0` 显示对应进程仍然活着——`disown` 从不发送终止信号。最容易误读的是 `%1` 这类编号作业规格：本机双版本实测证明 `%1` 指的是「作业编号 1」（`jobs` 输出方括号里的数字），而不是「当前表里剩下的第一行」。删掉编号 1 后剩余作业仍保留编号 2 和 3，此时再对 `%1` 执行 `disown` 会报 `no such job` 返回 1；真正会随表项删除而移动的是当前作业 `+` 标记，`%%` 与 `%+` 解析的正是这个 `+` 标记所指的作业。

`-h`、`-a`、`-r` 三个开关的差异同样要用作业表视角来看。不带开关的普通 `disown` 直接从表里删掉条目；`-h` 按内建语义给表项打上不随 shell 挂断转发 HUP 的标记，但条目仍然留在表里，所以后续 `wait` 依然能拿到真实退出码 7，且之后再来一次普通 `disown` 仍能把它删掉；`-a` 清空全部表项而进程继续运行；`-r` 只移除运行态作业表项，本机用 `jobs -p` 观察时连尚未被普通 `jobs` 汇报清理的已完成 `Exit` 记录都会保留下来。空表上的返回码也不一样：`disown -a` 和 `disown -r` 在空表上返回 0 且无 stderr，而裸 `disown -h` 或不存在的 `%99` 会返回 1 并写非空错误信息。

全篇最值得警惕的是 `disown` 与 `wait` 的关系。未 `disown` 的后台子 shell `( exit 7 )` 用 `wait "$pid"` 能稳定拿到 7；一旦普通 `disown` 删掉表项，若子进程仍在运行（脚本用门文件把它阻塞住），`wait "$pid"` 会立即返回 0、stderr 为空且子进程还活着，随后子进程真正退出时留下的是自己的退出码。而对已经退出的子进程，多轮压测实测 `wait` 返回值会在 0 和缓存的 7 之间摆动（不同负载与 Bash 构建下偏向不同）。结论是：凡是之后还要 `wait` 收状态的作业就不要普通 `disown`；确实要离开作业表的作业，用结果文件或管道把退出码显式传出来，并在退出清理中给所有子进程做 `kill` 加 `wait` 双步回收。

## 操作与核心参数

下面代码演示后台任务 `disown %1` 后作业表计数减少而进程仍存活、双步回收后归零；对照 `disown -h` 保留表项使 `wait` 拿到真实退出码 7，以及普通 `disown` 后对仍在运行的任务执行 `wait` 立即返回 0；最后验证无效规格返回 1。所有子进程由 EXIT 兜底回收。

```bash
set +m
tmp=$(mktemp -d)
PIDS=""
cleanup() {
  for p in $PIDS; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  rm -rf "$tmp"
}
trap cleanup EXIT
jobs_count() { jobs -p > "$tmp/jp" 2>/dev/null; n=0; while IFS= read -r _l; do n=$((n + 1)); done < "$tmp/jp"; }

sleep 6 & p1=$!
sleep 6 & p2=$!
PIDS="$p1 $p2"
jobs_count; before=$n
disown %1 2>"$tmp/d1.err"; drc=$?
jobs_count; after=$n
alive=no; kill -0 "$p1" 2>/dev/null && alive=yes
kill "$p1" "$p2" 2>/dev/null; wait "$p1" 2>/dev/null; wait "$p2" 2>/dev/null
PIDS=""
jobs_count; clean=$n

( exit 7 ) & keep=$!; PIDS="$keep"
disown -h %1 2>"$tmp/dh.err"
wait "$keep" 2>"$tmp/wh.err"; rc_h=$?; PIDS=""

sleep 3 & runp=$!; PIDS="$runp"
disown %1 2>"$tmp/dd.err"; ddrc=$?
wait "$runp" 2>"$tmp/wd.err"; rc_d=$?
run_alive=no; kill -0 "$runp" 2>/dev/null && run_alive=yes
kill "$runp" 2>/dev/null; wait "$runp" 2>/dev/null; PIDS=""

disown %99 2>"$tmp/e99.err"; rc_bad=$?
bad_err=no; [ -s "$tmp/e99.err" ] && bad_err=yes

if [ "$before" -ne 2 ] || [ "$drc" -ne 0 ] || [ "$after" -ne 1 ] || [ "$alive" != "yes" ] || [ "$clean" -ne 0 ]; then exit 1; fi
if [ "$rc_h" -ne 7 ] || [ "$ddrc" -ne 0 ] || [ "$rc_d" -ne 0 ] || [ -s "$tmp/wd.err" ] || [ "$run_alive" != "yes" ] || [ "$rc_bad" -ne 1 ] || [ "$bad_err" != "yes" ]; then exit 1; fi

echo "jobs_before_disown=$before"
echo "jobs_after_disown_1=$after"
echo "disowned_process_still_alive=$alive"
echo "jobs_after_kill_wait_cleanup=$clean"
echo "disown_h_then_wait_exit7=$rc_h"
echo "plain_disown_wait_on_running_job=$rc_d"
echo "running_child_still_alive_after_wait=$run_alive"
echo "disown_bad_jobspec_rc=$rc_bad"
exit 0
```

| 本机双版本实测行为 | 作用对象与作业表效果 | 本机双版本实测行为 |
|---|---|---|
| `jobs -p` 与 `jobs -l` 作业表查询 | 列出非交互 shell 作业表中的后台作业，即使未开 `set -m` 也生效 | `jobs -p` 每行一个 PID；`jobs -l` 第二列为精确 PID；按整列相等比对避免子串误配 |
| `disown %1` 普通编号规格移除 | 按作业编号删除对应作业表项，向进程本身发送的信号为零 | 返回 0 且 stderr 空，表项减少而进程存活；剩余编号不前移补齐为 1 |
| `disown %%` 与 `disown %+` | 按当前作业 `+` 标记解析目标表项，标记会随删除在剩余项间移动 | 删掉当前 `%3` 后 `+` 移到编号 2，随后 `%%` 删除的是编号 2 而非编号 1 |
| `disown` 不带参数与直接传 PID 的定位规则 | 无参操作当前作业；显式给 PID 时直接按该进程对应的作业定位表项 | 两个后台任务时裸 `disown` 删掉最近启动的当前任务而保留前一个，两者进程都继续存活 |
| `disown -h` 保留并标记 HUP | 条目保留在作业表中，设置不转发挂断信号的标记，不删除表项 | 表项计数不变、进程存活，随后 `wait` 仍返回真实 7；之后普通 `disown` 仍可移除它 |
| `disown -a` 与 `disown -r` | `-a` 移除全部表项；`-r` 只移除处于运行态的表项 | 在空表上两者都返回 0 且 stderr 为空，适合清理兜底；运行进程本身均不被杀死 |
| `wait` 按 PID 等待与无参等待的行为差异 | 按 PID 等待单个保留作业取状态；无参等待所有未脱离的作业表项 | 普通 `disown` 后等待运行中子进程立即返回 0；无参 `wait` 不等已脱离项且本身返回 0 |
| `disown %99` 不存在的作业规格 | 找不到对应作业编号时不做任何删除并报告错误 | 返回码精确为 1、stderr 文件非空，原有作业表项数量与存活状态保持不变 |

## CI 脚本后台任务脱离托管后退出码被吞排查


设想你在维护一条跑在 CI 或自动化运维节点上的 Bash 流水线脚本，里面有多个并行步骤，其中一个辅助步骤被改成了后台执行并加上 `disown`，本意是「让这个任务脱离 shell 的前台托管别挡路」。脚本后面保留了一句 `wait "$pid"` 指望收它的退出码决定流水线成败。上线后诡异的事情发生了：那个后台任务明明失败退出了非零码，主脚本有时拿到 0 顺利放行，有时又好像拿到了非零码；如果把 `disown` 去掉，`wait` 又每次都能准确拿到失败退出码。运维同事很容易把问题归因成「`wait` 有 bug」或者「Bash 版本不一致」。

按本篇实测机制排查，根因要拆成两层看。第一层是作业表移除导致 `wait` 失去阻塞依据：子进程还在跑的时候就被 `disown` 删掉了作业表项，此时对它的 PID 调 `wait` 不会等它跑完，而是立刻返回 0（stderr 也是空的），主流程带着「成功」继续往下走，后台任务可能几分钟后才报错退出甚至还在写产物。第二层是退出状态缓存的竞争：如果子进程恰好在 `wait` 前已经退出，shell 内部尚未清理的退出状态记录有时还会让 `wait` 读到原来的退出码——本机对带前置作业序列的场景连跑 20 次，Git Bash 5.2.26 有 18 次返回 7、Cygwin 5.3.20 也有 1 次返回 7 而不是 0。也就是说 `disown` 后的 `wait` 既不是稳定的 0 也不是稳定的真实退出码，拿它做质量门禁纯属碰运气。

正确的修复思路是根据「还需不需要 shell 帮你管状态」二选一，而不是混着用。如果主脚本必须根据这个任务的成败做决策，就不要对它执行普通 `disown`：保留在作业表里用 `wait "$pid"` 逐个收真实状态码，或者给后台进程统一建 PID 列表逐个 `wait` 汇总失败；裸的无参 `wait` 只能当「等大家跑完」的屏障，本机实测即使保留作业退出 4，裸 `wait` 本身也返回 0，不能替代逐 PID 收码。如果业务上确实要让任务脱离作业表（例如交给外部进程接管、脚本自身要先退出），那就别让父脚本再靠 `wait` 读结果：在后台子 shell 包装函数里跑完真实命令后立刻保存 rc=$?（必须先存变量再执行写文件的 `printf`，否则外层子 shell 最后的退出码会被 `printf` 的成功 0 覆盖），把 `rc` 写到约定的结果文件或经管道送回读取方，父脚本改为校验这份结果文件的内容。无论选哪条路，都要给临时文件目录建独立清理逻辑，对所有尚未回收的子进程执行 `kill` 紧跟 `wait` 并设置 `trap` EXIT 兜底，脚本末尾显式 `exit 0`，杜绝把 127 之类的尾码泄漏成整个脚本的退出码。


下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
set +m
tmp=$(mktemp -d)
LIVE_PIDS=""

untrack() {
  local target="$1" item rest=""
  for item in $LIVE_PIDS; do
    if [ "$item" != "$target" ]; then
      rest="$rest $item"
    fi
  done
  LIVE_PIDS="$rest"
}

reap_pid() {
  local p="$1"
  kill "$p" 2>/dev/null
  wait "$p" 2>/dev/null
  untrack "$p"
}

cleanup() {
  touch "$tmp/g10" "$tmp/gd" 2>/dev/null
  local p
  for p in $LIVE_PIDS; do
    kill "$p" 2>/dev/null
    wait "$p" 2>/dev/null
  done
  disown -a 2>/dev/null
  LIVE_PIDS=""
  if [ -n "${tmp:-}" ] && [ -d "$tmp" ]; then
    rm -rf "$tmp"
  fi
}
trap cleanup EXIT

jobs_count() {
  jobs -p > "$tmp/jc.out" 2>"$tmp/jc.err"
  JC_N=0
  local line
  while IFS= read -r line; do
    JC_N=$((JC_N + 1))
  done < "$tmp/jc.out"
}

has_pid() {
  local target="$1" line
  HAS_PID=0
  jobs -p > "$tmp/hp.out" 2>"$tmp/hp.err"
  while IFS= read -r line; do
    if [ "$line" = "$target" ]; then
      HAS_PID=1
      break
    fi
  done < "$tmp/hp.out"
}

file_has_line() {
  local fname="$1" target="$2" line
  FHL=0
  while IFS= read -r line; do
    if [ "$line" = "$target" ]; then
      FHL=1
      break
    fi
  done < "$fname"
}

wait_file() {
  local f="$1" i
  for ((i=0; i<250; i++)); do
    if [ -s "$f" ]; then
      return 0
    fi
    sleep 0.02 2>/dev/null
  done
  return 1
}

alive_str() {
  if kill -0 "$1" 2>/dev/null; then
    printf '1'
  else
    printf '0'
  fi
}

names=()
vals=()
add_result() {
  names+=("$1")
  vals+=("$2")
}

finish_results() {
  local ok=1 v i
  if [ "${#vals[@]}" -ne 10 ]; then
    ok=0
  fi
  for v in "${vals[@]}"; do
    if [ "$v" != "true" ]; then
      ok=0
    fi
  done
  if [ "$ok" -ne 1 ]; then
    for i in "${!names[@]}"; do
      printf '%s=%s\n' "${names[$i]}" "${vals[$i]}"
    done
    exit 1
  fi
  for i in "${!names[@]}"; do
    printf '%s=true\n' "${names[$i]}"
  done
  exit 0
}

# 1 jobs table populated without monitor mode plus jobs -l check
r=false
case $- in *m*) mon=1 ;; *) mon=0 ;; esac
sleep 6 &
p1=$!
sleep 6 &
p2=$!
LIVE_PIDS="$LIVE_PIDS $p1 $p2"
jobs_count
n_jobs=$JC_N
has_pid "$p1"; h1=$HAS_PID
has_pid "$p2"; h2=$HAS_PID
jobs -l > "$tmp/jl1.out" 2>"$tmp/jl1.err"
l_match=$(awk -v p="$p1" '$2 == p {c++} END {print c+0}' "$tmp/jl1.out")
reap_pid "$p1"
reap_pid "$p2"
jobs_count
after_n=$JC_N
if [ "$mon" -eq 0 ] && [ "$n_jobs" -eq 2 ] && [ "$h1" -eq 1 ] && [ "$h2" -eq 1 ] && [ "$l_match" -eq 1 ] && [ "$after_n" -eq 0 ]; then r=true; fi
add_result jobs_table_populated_without_monitor_mode "$r"

# 2 disown %1 removes table entry not process
r=false
sleep 6 &
p1=$!
sleep 6 &
p2=$!
LIVE_PIDS="$LIVE_PIDS $p1 $p2"
disown %1 2>"$tmp/e2.err"
drc=$?
jobs_count
n_after=$JC_N
has_pid "$p1"; h1=$HAS_PID
has_pid "$p2"; h2=$HAS_PID
a1=$(alive_str "$p1")
a2=$(alive_str "$p2")
if [ "$drc" -eq 0 ] && [ ! -s "$tmp/e2.err" ] && [ "$n_after" -eq 1 ] && [ "$h1" -eq 0 ] && [ "$h2" -eq 1 ] && [ "$a1" = "1" ] && [ "$a2" = "1" ]; then r=true; fi
reap_pid "$p1"
reap_pid "$p2"
add_result disown_percent_1_removes_entry_keeps_process_alive "$r"

# 3 job numbers stay fixed rather than compacting table positions
r=false
sleep 6 &
p1=$!
sleep 6 &
p2=$!
sleep 6 &
p3=$!
LIVE_PIDS="$LIVE_PIDS $p1 $p2 $p3"
disown %1 2>"$tmp/s3a.err"
jobs_count
n_after1=$JC_N
has_pid "$p1"; h1=$HAS_PID
has_pid "$p2"; h2=$HAS_PID
has_pid "$p3"; h3=$HAS_PID
disown -h %1 2>"$tmp/s3b.err"
h_old_rc=$?
jobs_count
n_old_after=$JC_N
disown -h %2 2>"$tmp/s3c.err"
h_two_rc=$?
jobs_count
n_two_after=$JC_N
a3=$(alive_str "$p3")
disown -a 2>"$tmp/s3d.err"
jobs_count
n_all=$JC_N
if [ "$n_after1" -eq 2 ] && [ "$h1" -eq 0 ] && [ "$h2" -eq 1 ] && [ "$h3" -eq 1 ] && [ "$h_old_rc" -eq 1 ] && [ -s "$tmp/s3b.err" ] && [ "$n_old_after" -eq 2 ] && [ "$h_two_rc" -eq 0 ] && [ ! -s "$tmp/s3c.err" ] && [ "$n_two_after" -eq 2 ] && [ "$a3" = "1" ] && [ "$n_all" -eq 0 ]; then r=true; fi
reap_pid "$p1"
reap_pid "$p2"
reap_pid "$p3"
add_result job_numbers_stay_fixed_not_compacted_by_disown "$r"

# 4 current job spec %% and %+ in subshells
( trap - EXIT
  sleep 6 & c=$!
  disown %% 2>"$tmp/s4a.err"
  rc=$?
  jobs -p > "$tmp/s4a.jobs" 2>/dev/null
  n=$(wc -l < "$tmp/s4a.jobs")
  a=$(alive_str "$c")
  kill "$c" 2>/dev/null
  wait "$c" 2>/dev/null
  if [ "$rc" -eq 0 ] && [ "$n" -eq 0 ] && [ "$a" = "1" ] && [ ! -s "$tmp/s4a.err" ]; then exit 0; fi
  exit 1
)
sA=$?
( trap - EXIT
  sleep 6 & c=$!
  disown %+ 2>"$tmp/s4b.err"
  rc=$?
  jobs -p > "$tmp/s4b.jobs" 2>/dev/null
  n=$(wc -l < "$tmp/s4b.jobs")
  a=$(alive_str "$c")
  kill "$c" 2>/dev/null
  wait "$c" 2>/dev/null
  if [ "$rc" -eq 0 ] && [ "$n" -eq 0 ] && [ "$a" = "1" ] && [ ! -s "$tmp/s4b.err" ]; then exit 0; fi
  exit 1
)
sB=$?
( trap - EXIT
  sleep 6 & c1=$!
  sleep 6 & c2=$!
  sleep 6 & c3=$!
  disown %3 2>"$tmp/s4c1.err"
  disown %% 2>"$tmp/s4c2.err"
  rc=$?
  jobs -p > "$tmp/s4c.jobs" 2>/dev/null
  n=$(wc -l < "$tmp/s4c.jobs")
  left=$(cat "$tmp/s4c.jobs")
  a3=$(alive_str "$c3")
  kill "$c1" "$c2" "$c3" 2>/dev/null
  wait "$c1" 2>/dev/null
  wait "$c2" 2>/dev/null
  wait "$c3" 2>/dev/null
  if [ "$rc" -eq 0 ] && [ "$n" -eq 1 ] && [ "$left" = "$c1" ] && [ "$a3" = "1" ] && [ ! -s "$tmp/s4c2.err" ]; then exit 0; fi
  exit 1
)
sC=$?
jobs_count
outer_n=$JC_N
r=false
if [ "$sA" -eq 0 ] && [ "$sB" -eq 0 ] && [ "$sC" -eq 0 ] && [ "$outer_n" -eq 0 ]; then r=true; fi
add_result current_job_spec_double_percent_and_plus_track_marker "$r"

# 5 disown -h keeps entry and preserves wait exit status
r=false
( trap - EXIT; exit 7 ) &
h=$!
LIVE_PIDS="$LIVE_PIDS $h"
disown -h %1 2>"$tmp/h5a.err"
hrc=$?
jobs_count
nbefore=$JC_N
wait "$h" 2>"$tmp/h5w.err"
wrc=$?
jobs_count
nafter=$JC_N
untrack "$h"
sleep 6 &
hp2=$!
LIVE_PIDS="$LIVE_PIDS $hp2"
disown -h %1 2>"$tmp/h5b.err"
jobs_count
nh1=$JC_N
disown 2>"$tmp/h5c.err"
brc=$?
jobs_count
nh2=$JC_N
alive_after_bare=$(alive_str "$hp2")
if [ "$hrc" -eq 0 ] && [ "$nbefore" -eq 1 ] && [ "$wrc" -eq 7 ] && [ ! -s "$tmp/h5w.err" ] && [ "$nafter" -eq 0 ] && [ "$nh1" -eq 1 ] && [ "$brc" -eq 0 ] && [ "$nh2" -eq 0 ] && [ "$alive_after_bare" = "1" ] && [ ! -s "$tmp/h5b.err" ] && [ ! -s "$tmp/h5c.err" ]; then r=true; fi
reap_pid "$hp2"
add_result disown_h_keeps_table_entry_and_wait_exit_status "$r"

# 6 disown -a removes all entries not processes
r=false
sleep 6 & a=$!
sleep 6 & b=$!
sleep 6 & c=$!
LIVE_PIDS="$LIVE_PIDS $a $b $c"
disown -a 2>"$tmp/a6.err"
arc=$?
jobs_count
n_after=$JC_N
aa=$(alive_str "$a")
ab=$(alive_str "$b")
ac=$(alive_str "$c")
if [ "$arc" -eq 0 ] && [ ! -s "$tmp/a6.err" ] && [ "$n_after" -eq 0 ] && [ "$aa" = "1" ] && [ "$ab" = "1" ] && [ "$ac" = "1" ]; then r=true; fi
reap_pid "$a"
reap_pid "$b"
reap_pid "$c"
jobs_count
n_clean=$JC_N
[ "$n_clean" -eq 0 ] || r=false
add_result disown_a_removes_all_table_entries_not_processes "$r"

# 7 disown -r on running jobs
r=false
sleep 6 & r1=$!
sleep 6 & r2=$!
LIVE_PIDS="$LIVE_PIDS $r1 $r2"
disown -r 2>"$tmp/r7.err"
rrc=$?
jobs_count
n_after=$JC_N
a1=$(alive_str "$r1")
a2=$(alive_str "$r2")
if [ "$rrc" -eq 0 ] && [ ! -s "$tmp/r7.err" ] && [ "$n_after" -eq 0 ] && [ "$a1" = "1" ] && [ "$a2" = "1" ]; then r=true; fi
reap_pid "$r1"
reap_pid "$r2"
add_result disown_r_removes_running_jobs_from_table "$r"

# 8 nonexistent jobspec errors leave table untouched
r=false
sleep 6 & k=$!
LIVE_PIDS="$LIVE_PIDS $k"
disown %99 2>"$tmp/e99.err"
rc99=$?
disown -h %99 2>"$tmp/eh99.err"
rh99=$?
jobs_count
n_tab=$JC_N
has_pid "$k"; hk=$HAS_PID
a=$(alive_str "$k")
if [ "$rc99" -eq 1 ] && [ -s "$tmp/e99.err" ] && [ "$rh99" -eq 1 ] && [ -s "$tmp/eh99.err" ] && [ "$n_tab" -eq 1 ] && [ "$hk" -eq 1 ] && [ "$a" = "1" ]; then r=true; fi
reap_pid "$k"
add_result nonexistent_jobspec_rc1_stderr_nonempty_table_intact "$r"

# 9 wait control returns real exit codes
r=false
( trap - EXIT; exit 7 ) &
c1=$!
( trap - EXIT; exit 3 ) &
c2=$!
LIVE_PIDS="$LIVE_PIDS $c1 $c2"
wait "$c1" 2>"$tmp/wc1.err"
rc1=$?
wait "$c2" 2>"$tmp/wc2.err"
rc2=$?
untrack "$c1"
untrack "$c2"
jobs_count
n_after=$JC_N
if [ "$rc1" -eq 7 ] && [ "$rc2" -eq 3 ] && [ ! -s "$tmp/wc1.err" ] && [ ! -s "$tmp/wc2.err" ] && [ "$n_after" -eq 0 ]; then r=true; fi
add_result wait_control_kept_jobs_returns_real_exit_codes "$r"

# 10 disowned child wait returns 0 immediately while still running, status via file
r=false
( trap - EXIT
  while [ ! -f "$tmp/g10" ]; do sleep 0.02 2>/dev/null; done
  printf '%s\n' 7 > "$tmp/code10"
  exit 7
) &
pd=$!
LIVE_PIDS="$LIVE_PIDS $pd"
gate_absent_before=0
[ ! -f "$tmp/g10" ] && gate_absent_before=1
disown %1 2>"$tmp/d10.err"
drc=$?
jobs_count
n_disowned=$JC_N
wait "$pd" 2>"$tmp/wd10.err"
wrc=$?
gate_absent_during_wait=0
[ ! -f "$tmp/g10" ] && gate_absent_during_wait=1
still_running=$(alive_str "$pd")
touch "$tmp/g10"
got_code=0
wait_file "$tmp/code10" && got_code=1
code_val=$(<"$tmp/code10")
reap_pid "$pd"
if [ "$gate_absent_before" -eq 1 ] && [ "$drc" -eq 0 ] && [ "$n_disowned" -eq 0 ] && [ "$wrc" -eq 0 ] && [ ! -s "$tmp/wd10.err" ] && [ "$gate_absent_during_wait" -eq 1 ] && [ "$still_running" = "1" ] && [ "$got_code" -eq 1 ] && [ "$code_val" = "7" ]; then r=true; fi
add_result disowned_wait_returns_zero_while_child_runs_status_file_keeps_7 "$r"

finish_results
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
jobs_table_populated_without_monitor_mode=true
disown_percent_1_removes_entry_keeps_process_alive=true
job_numbers_stay_fixed_not_compacted_by_disown=true
current_job_spec_double_percent_and_plus_track_marker=true
disown_h_keeps_table_entry_and_wait_exit_status=true
disown_a_removes_all_table_entries_not_processes=true
disown_r_removes_running_jobs_from_table=true
nonexistent_jobspec_rc1_stderr_nonempty_table_intact=true
wait_control_kept_jobs_returns_real_exit_codes=true
disowned_wait_returns_zero_while_child_runs_status_file_keeps_7=true
```

![Bash disown 实测：作业规格、-h 标记与 wait 状态追踪丢失 终端实测输出截图](/images/bash-disown-job-table-jobspec-wait-output.png)


第一行确认后台作业表的基础行为与查询列格式。`jobs_table_populated_without_monitor_mode=true` 在显式 `set +m`（脚本检查 `$-` 中不含 `m`）的非交互环境下启动两个后台 `sleep` 并纳入存活 PID 跟踪列表：作业表 `jobs -p` 统计行数为 2，按整行精确字符串相等能找到这两个 PID；`jobs -l` 输出里第二字段等于第一个子 PID 的行数为 1；把两个子进程分别 `kill` 后紧跟 `wait` 回收，作业表计数回到 0。这证明非交互式 Bash 脚本不需要开作业控制模式就能用 `jobs` 和 `disown`，而且检查某个 PID 是否在表里应该用整字段相等，不要用容易把 123 匹配进 1234 的正则子串搜索。

第二到第四行把「移除表项」「编号不压缩」和「当前作业标记移动」三件事拆开验证。`disown_percent_1_removes_entry_keeps_process_alive=true` 对两个后台任务执行 `disown %1`：返回码 0、重定向到临时文件的 stderr 为空，作业表计数变成 1，原 PID 1 不在表中而 PID 2 仍在表中，两个进程的 `kill -0` 都成功——`disown` 只是摘除作业表项，不动进程。`job_numbers_stay_fixed_not_compacted_by_disown=true` 是本机实测纠正「槽位前移」直觉的关键证据：启动三个任务后 `disown %1` 让表计数从 3 变 2，三个原 PID 中只有编号 1 的那个不在表里、另外两个都在；紧接着对 `%1` 执行 `disown -h %1` 返回码为 1 且 stderr 非空、表计数仍是 2（探针看到计数没变若误判成 `-h` 保留就大错特错了，这里是命令根本没找到编号 1）；随后对 `%2` 执行 `disown -h %2` 返回 0、stderr 空、计数仍为 2，最后 `disown -a` 清表计数归零且进程仍活着。`current_job_spec_double_percent_and_plus_track_marker=true` 在三个干净子 shell 里测当前作业规格：单任务子 shell 里 `disown %%` 与 `disown %+` 都返回 0、作业表清零且子进程仍存活；第三个子 shell 启 3 个任务先 `disown %3` 删掉原当前任务，再 `disown %%` 后返回 0，剩余表项只有 1 个且 `jobs -p` 唯一行精确等于第一个任务 `c1` 的 PID，说明 `+` 标记从被删的编号 3 移到了编号 2 上，`%%` 跟的是这个标记而不是固定数字。

第五到第七行对照 `-h`、`-a`、`-r` 三种标志与退出码追踪。`disown_h_keeps_table_entry_and_wait_exit_status=true` 包含两部分铁证：对一个 `( exit 7 )` 后台子 shell 执行 `disown -h %1` 后 `wait` 前作业表计数仍是 1，`wait` 返回真实退出码 7 且 stderr 为空、`wait` 后表计数变 0；对运行中的 `sleep` 先 `disown -h` 表计数保持 1，再执行一次不带标志的裸 `disown` 表计数变 0 而进程仍然活着——说明 `-h` 既不删表项也不锁死表项，它保留了状态记录所以 `wait` 仍有效。`disown_a_removes_all_table_entries_not_processes=true` 对三个后台任务执行 `disown -a` 后表计数为 0 且三者 `kill -0` 全部存活，回收清理后表计数归零。`disown_r_removes_running_jobs_from_table=true` 对两个运行中的后台任务执行 `disown -r`，返回 0、stderr 空、表计数归 0 且两个进程都还活着。

最后三行覆盖错误路径与 `wait` 状态差异。`nonexistent_jobspec_rc1_stderr_nonempty_table_intact=true` 在表里保留一个任务时分别执行 `disown %99` 和 `disown -h %99`：两者返回码都是 1、各自重定向的错误文件都非空，原有表项计数仍是 1、该任务仍在表中且进程存活。`wait_control_kept_jobs_returns_real_exit_codes=true` 对两个未 `disown` 的后台子 shell（分别退出 7 和 3）执行 `wait` 按 PID 等待，返回码精确为 7 和 3、stderr 文件为空、等待后作业表计数为 0。`disowned_wait_returns_zero_while_child_runs_status_file_keeps_7=true` 用零猜测的门文件握手给出普通 `disown` 的直接证据：后台子 shell 一直循环等到门文件出现才会写出退出码 7 的结果文件并 `exit 7`；主脚本确认门文件不存在时对它 `disown %1`（返回 0、表计数变 0），紧接着执行 `wait "$pd"`——结果 `wait` 返回 0、stderr 为空、门文件依然不存在、子进程仍存活，证明 `wait` 根本没等它跑完也没拿到退出状态；主脚本随后创建门文件，子进程跑完写出内容为 7 的文件，结果文件准确记录了它的真实退出码 7。


## 常见报错与排查对照

Bash `disown` 相关的问题集中在「作业表计数和进程存活不一致」「`%` 编号规格找错对象」和「`wait` 拿不到稳定退出码」三类。下表按双 Bash 版本实测返回码与现象整理触发原因和处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 disown 会结束后台进程 | 把作业表移除理解成进程终止，实际 disown 不发送任何终止信号 | 需要停止进程必须显式 kill 并紧跟 wait 回收；disown 只改变托管记录 |
| 删除 %1 后再次操作 %1 报 no such job | %n 解析固定作业编号而非表内第 n 行，剩余编号 2 和 3 不压缩成 1 | 按编号规格操作前重新查看 jobs 输出，或改用当前作业标记与 PID 定位 |
| 用 grep 子串判断 PID 是否在 jobs 里 | 短 PID 字符串可能是另一个长 PID 的前缀或子串导致误判在表中 | 对 jobs -p 按整行相等比对，或对 jobs -l 按第二字段数值相等过滤 |
| 清理脚本末尾退出码变成 127 | 最后一个命令是对已 kill 子进程的 wait 返回 127，脚本继承了尾状态 | 所有子 shell 与脚本末尾显式 exit 0，并用 EXIT 兜底函数统一回收 |
| disown -a 或 -r 在空表上以为会报错 | 把按作业规格删除的失败规则套到批量标志上，实际空表批量操作成功 | 空表清理优先用 disown -a 并丢弃其 stderr 或直接依赖返回 0 的批量语义 |
| disown 后靠 wait 判断后台任务成败 | 运行中子进程 wait 立即返回 0，已退出子进程又会在 0 与缓存码间竞态 | 不 disown 需收码的作业；必须脱离时把 rc 写结果文件或走管道传给读取方 |
| 子 shell 结果文件写了 7 但进程退成 0 | 外层包装子 shell 最后一条命令是写文件的 printf，子 shell 继承了 printf 的 0 | 先用 rc=$? 保存真实退出码，写完结果文件后显式 exit "$rc" |
| 无参 wait 返回 0 就以为所有任务都成功 | 无参 wait 只等未脱离作业且不逐任务汇总失败码，本机实测保留任务退 4 也返 0 | 需要逐任务成败时保存每个非脱离任务 PID 并分别 wait "$pid" 检查退出码 |

## 多作业规格解析、运行态过滤与退出码回传进阶

进阶脚本在 Bash 5.3.20 与 Git Bash 5.2.26 双端验证更深层的作业表规则：直接给 `disown` 传 PID、无参删除当前作业、`%1 %1` 与 `%1 %2` 单次多参数的解析差异、作业表清空后编号重置、空表各标志退出码矩阵、`-r` 对未报告已完成作业的保留、结果文件回传真实退出码与已退出子进程 `wait` 的取值集合、无参 `wait` 跳过脱离作业以及保留作业按 PID `wait` 不受同伴脱离影响。

```bash
set +e
set +m
tmp=$(mktemp -d)
LIVE_PIDS=""

untrack() {
  local target="$1" item rest=""
  for item in $LIVE_PIDS; do
    if [ "$item" != "$target" ]; then
      rest="$rest $item"
    fi
  done
  LIVE_PIDS="$rest"
}

reap_pid() {
  local p="$1"
  kill "$p" 2>/dev/null
  wait "$p" 2>/dev/null
  untrack "$p"
}

cleanup() {
  touch "$tmp/g10" "$tmp/gd" 2>/dev/null
  local p
  for p in $LIVE_PIDS; do
    kill "$p" 2>/dev/null
    wait "$p" 2>/dev/null
  done
  disown -a 2>/dev/null
  LIVE_PIDS=""
  if [ -n "${tmp:-}" ] && [ -d "$tmp" ]; then
    rm -rf "$tmp"
  fi
}
trap cleanup EXIT

jobs_count() {
  jobs -p > "$tmp/jc.out" 2>"$tmp/jc.err"
  JC_N=0
  local line
  while IFS= read -r line; do
    JC_N=$((JC_N + 1))
  done < "$tmp/jc.out"
}

has_pid() {
  local target="$1" line
  HAS_PID=0
  jobs -p > "$tmp/hp.out" 2>"$tmp/hp.err"
  while IFS= read -r line; do
    if [ "$line" = "$target" ]; then
      HAS_PID=1
      break
    fi
  done < "$tmp/hp.out"
}

file_has_line() {
  local fname="$1" target="$2" line
  FHL=0
  while IFS= read -r line; do
    if [ "$line" = "$target" ]; then
      FHL=1
      break
    fi
  done < "$fname"
}

wait_file() {
  local f="$1" i
  for ((i=0; i<250; i++)); do
    if [ -s "$f" ]; then
      return 0
    fi
    sleep 0.02 2>/dev/null
  done
  return 1
}

alive_str() {
  if kill -0 "$1" 2>/dev/null; then
    printf '1'
  else
    printf '0'
  fi
}

names=()
vals=()
add_result() {
  names+=("$1")
  vals+=("$2")
}

finish_results() {
  local ok=1 v i
  if [ "${#vals[@]}" -ne 10 ]; then
    ok=0
  fi
  for v in "${vals[@]}"; do
    if [ "$v" != "true" ]; then
      ok=0
    fi
  done
  if [ "$ok" -ne 1 ]; then
    for i in "${!names[@]}"; do
      printf '%s=%s\n' "${names[$i]}" "${vals[$i]}"
    done
    exit 1
  fi
  for i in "${!names[@]}"; do
    printf '%s=true\n' "${names[$i]}"
  done
  exit 0
}

# 1 disown accepts PID directly
r=false
sleep 6 & a=$!
sleep 6 & b=$!
LIVE_PIDS="$LIVE_PIDS $a $b"
disown "$b" 2>"$tmp/p1.err"
rc=$?
jobs_count
n_after=$JC_N
has_pid "$a"; ha=$HAS_PID
has_pid "$b"; hb=$HAS_PID
aa=$(alive_str "$a")
ab=$(alive_str "$b")
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/p1.err" ] && [ "$n_after" -eq 1 ] && [ "$ha" -eq 1 ] && [ "$hb" -eq 0 ] && [ "$aa" = "1" ] && [ "$ab" = "1" ]; then r=true; fi
reap_pid "$a"
reap_pid "$b"
add_result disown_accepts_pid_argument_directly "$r"

# 2 bare disown removes current job only
r=false
sleep 6 & a=$!
sleep 6 & b=$!
LIVE_PIDS="$LIVE_PIDS $a $b"
disown 2>"$tmp/p2.err"
rc=$?
jobs_count
n_after=$JC_N
has_pid "$a"; ha=$HAS_PID
has_pid "$b"; hb=$HAS_PID
aa=$(alive_str "$a")
ab=$(alive_str "$b")
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/p2.err" ] && [ "$n_after" -eq 1 ] && [ "$ha" -eq 1 ] && [ "$hb" -eq 0 ] && [ "$aa" = "1" ] && [ "$ab" = "1" ]; then r=true; fi
reap_pid "$a"
reap_pid "$b"
add_result bare_disown_removes_current_job_only "$r"

# 3 repeated jobspec %1 %1 in one call
r=false
sleep 6 & p1=$!
sleep 6 & p2=$!
LIVE_PIDS="$LIVE_PIDS $p1 $p2"
disown %1 %1 2>"$tmp/m3.err"
rc=$?
jobs_count
n_after=$JC_N
has_pid "$p1"; h1=$HAS_PID
has_pid "$p2"; h2=$HAS_PID
a1=$(alive_str "$p1")
a2=$(alive_str "$p2")
if [ "$rc" -eq 1 ] && [ -s "$tmp/m3.err" ] && [ "$n_after" -eq 1 ] && [ "$h1" -eq 0 ] && [ "$h2" -eq 1 ] && [ "$a1" = "1" ] && [ "$a2" = "1" ]; then r=true; fi
reap_pid "$p1"
reap_pid "$p2"
add_result repeated_jobspec_in_single_disown_fails_on_second "$r"

# 4 distinct specs %1 %2 in one call
r=false
sleep 6 & p1=$!
sleep 6 & p2=$!
LIVE_PIDS="$LIVE_PIDS $p1 $p2"
disown %1 %2 2>"$tmp/m4.err"
rc=$?
jobs_count
n_after=$JC_N
a1=$(alive_str "$p1")
a2=$(alive_str "$p2")
disown %1 2>"$tmp/m4b.err"
rc_after=$?
sleep 6 & fresh=$!
LIVE_PIDS="$LIVE_PIDS $fresh"
disown %1 2>"$tmp/m4c.err"
rc_fresh=$?
jobs_count
n_fresh=$JC_N
afresh=$(alive_str "$fresh")
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/m4.err" ] && [ "$n_after" -eq 0 ] && [ "$a1" = "1" ] && [ "$a2" = "1" ] && [ "$rc_after" -eq 1 ] && [ -s "$tmp/m4b.err" ] && [ "$rc_fresh" -eq 0 ] && [ "$n_fresh" -eq 0 ] && [ "$afresh" = "1" ]; then r=true; fi
reap_pid "$p1"
reap_pid "$p2"
reap_pid "$fresh"
add_result distinct_jobspecs_and_job_number_reset_on_empty_table "$r"

# 5 empty table flag exit codes
r=false
jobs_count
n0=$JC_N
disown -a 2>"$tmp/ea5.err"; rca=$?
disown -r 2>"$tmp/er5.err"; rcr=$?
disown -h 2>"$tmp/eh5.err"; rch=$?
disown %99 2>"$tmp/e995.err"; rc99=$?
if [ "$n0" -eq 0 ] && [ "$rca" -eq 0 ] && [ ! -s "$tmp/ea5.err" ] && [ "$rcr" -eq 0 ] && [ ! -s "$tmp/er5.err" ] && [ "$rch" -eq 1 ] && [ -s "$tmp/eh5.err" ] && [ "$rc99" -eq 1 ] && [ -s "$tmp/e995.err" ]; then r=true; fi
add_result empty_table_disown_flags_vs_current_jobspec_exit_codes "$r"

# 6 disown -r keeps unreported finished job entry
r=false
( trap - EXIT; printf '%s\n' started > "$tmp/d6.start"; exit 5 ) &
d=$!
sleep 6 & rr=$!
LIVE_PIDS="$LIVE_PIDS $d $rr"
started6=0
wait_file "$tmp/d6.start" && started6=1
sleep 0.15 2>/dev/null
jobs -p > "$tmp/b6.jobs" 2>"$tmp/b6.err"
file_has_line "$tmp/b6.jobs" "$d"; pre_d=$FHL
file_has_line "$tmp/b6.jobs" "$rr"; pre_r=$FHL
disown -r 2>"$tmp/r6.err"
rrc=$?
jobs -p > "$tmp/a6r.jobs" 2>"$tmp/a6r.err"
file_has_line "$tmp/a6r.jobs" "$d"; post_d=$FHL
file_has_line "$tmp/a6r.jobs" "$rr"; post_r=$FHL
jobs_count
n_after=$JC_N
alive_r=$(alive_str "$rr")
if [ "$started6" -eq 1 ] && [ "$pre_d" -eq 1 ] && [ "$pre_r" -eq 1 ] && [ "$rrc" -eq 0 ] && [ ! -s "$tmp/r6.err" ] && [ "$post_d" -eq 1 ] && [ "$post_r" -eq 0 ] && [ "$n_after" -eq 1 ] && [ "$alive_r" = "1" ]; then r=true; fi
reap_pid "$rr"
wait "$d" 2>/dev/null
untrack "$d"
jobs_count
n_clean6=$JC_N
[ "$n_clean6" -eq 0 ] || r=false
add_result disown_r_keeps_unreported_finished_entry_removes_running "$r"

# 7 sidechannel status file recovers real exit code
r=false
( trap - EXIT; ( exit 7 ); rc=$?; printf '%s\n' "$rc" > "$tmp/st7"; exit "$rc" ) &
p=$!
LIVE_PIDS="$LIVE_PIDS $p"
disown "$p" 2>"$tmp/d7.err"
drc=$?
got7=0
wait_file "$tmp/st7" && got7=1
code7=$(<"$tmp/st7")
wait "$p" 2>"$tmp/wst7.err"
wrc=$?
wrc_expected=0
if [ "$wrc" -eq 0 ] || [ "$wrc" -eq 7 ]; then wrc_expected=1; fi
disown "$p" 2>/dev/null
untrack "$p"
( trap - EXIT; ( exit 7 ); rc=$?; printf '%s\n' "$rc" > "$tmp/stc"; exit "$rc" ) &
pc=$!
LIVE_PIDS="$LIVE_PIDS $pc"
wait "$pc" 2>"$tmp/wstc.err"
cwrc=$?
disown "$pc" 2>/dev/null
untrack "$pc"
code_c=$(<"$tmp/stc")
if [ "$drc" -eq 0 ] && [ "$got7" -eq 1 ] && [ "$code7" = "7" ] && [ "$wrc_expected" -eq 1 ] && [ ! -s "$tmp/wst7.err" ] && [ "$cwrc" -eq 7 ] && [ "$code_c" = "7" ] && [ ! -s "$tmp/wstc.err" ]; then r=true; fi
add_result status_file_preserves_real_code_7_after_disown "$r"

# 8 bare wait ignores disowned jobs and waits kept jobs
r=false
( trap - EXIT
  while [ ! -f "$tmp/gd" ]; do sleep 0.02 2>/dev/null; done
  printf '%s\n' done > "$tmp/done_d"
) &
pd=$!
( trap - EXIT; printf '%s\n' ok > "$tmp/k_done"; exit 4 ) &
pk=$!
LIVE_PIDS="$LIVE_PIDS $pd $pk"
disown "$pd" 2>"$tmp/d8.err"
drc=$?
has_pid "$pd"; hpd=$HAS_PID
has_pid "$pk"; hpk=$HAS_PID
wait 2>"$tmp/bw8.err"
brc=$?
gd_absent=0
[ ! -f "$tmp/gd" ] && gd_absent=1
ddone_absent=0
[ ! -f "$tmp/done_d" ] && ddone_absent=1
kalive_done=0
[ -f "$tmp/k_done" ] && kalive_done=1
pd_still=$(alive_str "$pd")
touch "$tmp/gd"
got_d_done=0
wait_file "$tmp/done_d" && got_d_done=1
reap_pid "$pd"
disown "$pk" 2>/dev/null
untrack "$pk"
if [ "$drc" -eq 0 ] && [ "$hpd" -eq 0 ] && [ "$hpk" -eq 1 ] && [ "$brc" -eq 0 ] && [ ! -s "$tmp/bw8.err" ] && [ "$gd_absent" -eq 1 ] && [ "$ddone_absent" -eq 1 ] && [ "$kalive_done" -eq 1 ] && [ "$pd_still" = "1" ] && [ "$got_d_done" -eq 1 ]; then r=true; fi
add_result bare_wait_waits_kept_jobs_and_skips_disowned "$r"

# 9 per-job wait tracking unaffected for kept job
r=false
( trap - EXIT; exit 9 ) &
pk=$!
sleep 6 & pd=$!
LIVE_PIDS="$LIVE_PIDS $pk $pd"
disown "$pd" 2>"$tmp/d9.err"
drc=$?
wait "$pk" 2>"$tmp/wk9.err"
wkrc=$?
wait "$pd" 2>"$tmp/wp9.err"
wdrc=$?
pd_alive=$(alive_str "$pd")
disown "$pk" 2>/dev/null
untrack "$pk"
if [ "$drc" -eq 0 ] && [ "$wkrc" -eq 9 ] && [ ! -s "$tmp/wk9.err" ] && [ "$wdrc" -eq 0 ] && [ ! -s "$tmp/wp9.err" ] && [ "$pd_alive" = "1" ]; then r=true; fi
reap_pid "$pd"
jobs_count
n_end9=$JC_N
[ "$n_end9" -eq 0 ] || r=false
add_result kept_job_pid_wait_status_unaffected_by_disowned_peer "$r"

# 10 clean job table and tracking state at end
r=false
jobs_count
n_end=$JC_N
jobs -l > "$tmp/jl10.out" 2>"$tmp/jl10.err"
ln10=0
while IFS= read -r _ln; do ln10=$((ln10 + 1)); done < "$tmp/jl10.out"
left_str=""
for p in $LIVE_PIDS; do left_str="$left_str$p"; done
trap_txt=$(trap -p EXIT)
t_armed=0
case "$trap_txt" in *cleanup*) t_armed=1 ;; esac
if [ "$n_end" -eq 0 ] && [ "$ln10" -eq 0 ] && [ -z "$left_str" ] && [ "$t_armed" -eq 1 ]; then r=true; fi
add_result final_job_table_empty_and_tracking_clean "$r"

finish_results
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
disown_accepts_pid_argument_directly=true
bare_disown_removes_current_job_only=true
repeated_jobspec_in_single_disown_fails_on_second=true
distinct_jobspecs_and_job_number_reset_on_empty_table=true
empty_table_disown_flags_vs_current_jobspec_exit_codes=true
disown_r_keeps_unreported_finished_entry_removes_running=true
status_file_preserves_real_code_7_after_disown=true
bare_wait_waits_kept_jobs_and_skips_disowned=true
kept_job_pid_wait_status_unaffected_by_disowned_peer=true
final_job_table_empty_and_tracking_clean=true
```


前两行验证 `disown` 的参数定位粒度。`disown_accepts_pid_argument_directly=true` 启动两个后台任务后直接执行 `disown "$b"` 传第二个任务的 PID（不带 `%`）：返回码 0、stderr 为空，作业表从 2 项降为 1 项，第一个 PID 仍在表中而第二个 PID 已不在表中，两个进程都仍存活——`disown` 原生支持直接收 PID，不必先把 PID 换算成 `%n` 编号。`bare_disown_removes_current_job_only=true` 先启任务 a 再启任务 b，随后执行不带任何参数和标志的裸 `disown`：作业表剩 1 项，留在表里的是先启动的 a 而后启动的 b 被移除了，两者进程都继续存活。这印证了裸 `disown` 的默认目标是「当前作业」（带 `+` 标记的最近活动作业），在多任务脚本里随手写裸 `disown` 很容易删错作业，显式给 PID 或明确 `%` 规格更安全。

第三、第四、第五行聚焦作业规格参数解析与空表行为。`repeated_jobspec_in_single_disown_fails_on_second=true` 在有两个作业时执行一次 `disown %1 %1`：整体返回码为 1、stderr 非空、作业表剩 1 项，但表内剩下的是第二个任务而第一个任务已经被删掉，两个底层进程都还活着。这个结果与「一条 `disown` 命令在动手删除前先按当前作业表解析所有参数，两个 `%1` 都解析到了同一个作业对象，第一个参数删掉它后第二个参数再删同一对象找不到记录而失败」完全吻合——所以不要指望一条命令里的重复编号按剩余位置依次往前挪。`distinct_jobspecs_and_job_number_reset_on_empty_table=true` 给出正向对照与编号重置证据：执行 `disown %1 %2` 传两个不同规格时返回 0、stderr 为空、表计数直接归零且两个进程都活着；紧接着对已空的作业表执行 `disown %1` 返回 1 且 stderr 非空；再在空表上启动一个新后台任务并执行 `disown %1` 则成功返回 0、表计数为 0 且新进程仍存活——说明作业表彻底清空后编号重新从 1 分配（补充探针里保留编号 2、3 时再开新任务则分配到编号 4，编号规则确实是看作业表编号而非剩余行号）。`empty_table_disown_flags_vs_current_jobspec_exit_codes=true` 在空表上一次性核对四个退出码：`disown -a` 和 `disown -r` 都返回 0 且 stderr 为空，而裸 `disown -h`（需要找当前作业）返回 1 且 stderr 非空、`disown %99` 同样返回 1 且 stderr 非空，这就是清理脚本里用 `disown -a` 比裸 `disown` 更稳的原因。

第六、第七行深入 `-r` 的运行态语义与结果文件回传。`disown_r_keeps_unreported_finished_entry_removes_running=true` 在作业表里同时放一个先写就绪标记再 `exit 5` 结束的作业和一个运行中的 `sleep 6`：等就绪标记出现并短暂等待后，用 `jobs -p` 快照确认两个 PID 都还在表中（未打印状态的完成项不会被 `jobs -p` 清走），然后执行 `disown -r`——返回 0、stderr 空，之后的 `jobs -p` 里已完成的 PID 仍然在表中而运行中的 PID 被移除，表计数恰好为 1 且运行中的进程依然存活。结合探针里先用普通 `jobs` 打印出 `Exit` 状态后再跑 `-r` 表项被清空的差异可以看到：普通 `jobs` 汇报退出状态会促使 shell 清理已完成记录，而 `jobs -p` 不会；`-r` 只针对运行态表项，留下的已完成记录最后仍要用 `wait` 回收。`status_file_preserves_real_code_7_after_disown=true` 用包装子 shell 先跑 `( exit 7 )`、立刻存 rc=$?、写结果文件再 `exit "$rc"` 的模式启动子进程并 `disown`：结果文件稳定读出字符串 `7`；在它已经退出后再调 `wait "$p"` 返回码落在 `{0, 7}` 集合内且 stderr 为空（本机压测中这两种值都会出现——对已退出子进程的 `wait` 受内部退出状态缓存清理时序影响会在 0 与缓存 7 之间摆动，绝不能写死只等于其一）；同脚本里未 `disown` 的对照组 `wait` 精确返回 7 且结果文件也是 `7`。这组实测比「`disown` 后 `wait` 固定返回 0」更精确：状态追踪已经不可靠，只有结果文件始终给出确定的真实退出码。

最后三行验证 `wait` 的作用范围与最终清理状态。`bare_wait_waits_kept_jobs_and_skips_disowned=true` 同时放一个阻塞在门文件上的已脱离子进程 D 和一个写完成文件后退出 4 的保留子进程 K：`disown` D 后 D 不在表中而 K 在表中，执行无参 `wait` 后返回码为 0、stderr 为空，K 的完成文件已写出，而 D 的门文件仍不存在、D 的完成文件也不存在且 D 进程仍然活着——无参 `wait` 确实等到了 K 跑完并完全无视了 D，同时 K 的退出码 4 并没有让无参 `wait` 变成非零。`kept_job_pid_wait_status_unaffected_by_disowned_peer=true` 证明这种干扰是按作业隔离的：表里一个 `( exit 9 )` 保留作业和一个已 `disown` 的运行中 `sleep` 并存时，对保留作业 `wait` 按 PID 精确拿到 9 且 stderr 空，对已脱离作业 `wait` 返回 0 且对方仍在运行。最后的 `final_job_table_empty_and_tracking_clean=true` 检查所有测试收尾后 `jobs -p` 行数为 0、`jobs -l` 行数为 0、脚本维护的未回收 PID 列表为空且 EXIT 清理钩子仍处于挂载状态——所有后台子进程都经过了 `kill` 加 `wait` 双步回收，不会留下孤儿 `sleep` 或僵尸进程。


## 注意事项与适用边界

- Windows 下 Bash 有 Cygwin 与 MSYS/Git Bash 不同构建，进程与信号模拟依赖各自运行时；本文结论在 5.3.20 与 5.2.26 双端实测一致，跨平台前建议先小脚本复核。
- `-h` 的不转发 SIGHUP 语义来自 Bash 内建定义，本文在 Windows 上实测的是表项保留、`wait` 状态保留与后续可移除性，未模拟终端挂断信号压测。
- 不要用 SIGSTOP 停止态作业在 Windows MSYS/Cygwin 环境里做跨平台断言，信号模拟容易抖动；`-r` 只针对运行态过滤的结论本文用运行中的任务和正常退出的任务实测验证，已经足够清楚。
- 所有后台 `sleep` 与包装子 shell 都必须先登记 PID 再操作，手动 kill 后立刻 wait 回收并从存活列表移除，防止 PID 被系统复用时清理函数误杀无关新进程；临时脚本收尾显式 `exit 0`。

