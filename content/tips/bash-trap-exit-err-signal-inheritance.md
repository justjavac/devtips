---
title: Bash trap 信号与伪信号实战：EXIT/ERR/RETURN 触发边界、继承规则与 PID 陷阱
slug: bash-trap-exit-err-signal-inheritance
summary: 实测 Bash trap 退出码保留、ERR 双触发与信号继承边界。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-10-03'
publishedAt: '2026-10-03'
tags:
- bash
- trap
- shell-scripting
- signals
---

Bash trap 并不是「注册了就会在所有地方触发」：ERR trap 在条件语句和 `||`/`&&` 左侧一律静默、子 shell 里 `trap -p` 能看到 EXIT trap 却不会执行它，而异步后台子进程对 SIGINT 甚至会直接忽略已注册的 trap。

写清理临时目录、收尾容器句柄或统一错误上报的 shell 脚本时，几乎人人都会写 `trap 'rm -rf "$tmpdir"' EXIT` 或 `trap 'echo failed' ERR`。但一旦脚本里出现函数、命令替换 `$(...)`、子 shell `( ... )`、管道或后台任务 `&`，这些看似熟悉的规则就会出现意料之外的行为。

本机 Windows 环境同时提供了两套 Bash 实测环境：runner 默认调用的 Cygwin Bash 5.3.20 与 Git for Windows 内置 Git Bash 5.2.26（随 Git 一起安装，脚本本身只用 Bash 内建 trap、kill、printf 等能力，不依赖 git 子命令）。我们在两套 Bash 上对 EXIT、ERR、RETURN 三类伪信号以及 TERM、INT 两类真实信号做了交叉实测，结果完全一致。

下面这些反直觉结论全部来自真实执行与退出码核对：EXIT trap 内部运行 `false` 后脚本退出码仍是原来的值（除非 trap 里显式 exit）；`v=$(false)` 在 `set -E` 下会让 ERR trap 触发两次，第一次写 stdout 的内容还会被塞进变量 `v`；非交互 shell 用 `&` 放到后台的子进程，启动时 SIGINT 被置为忽略，POSIX 规定进入时已被忽略的信号连 trap 都不能捕获。

## 操作与核心参数

下面这份核心脚本把最常用的 5 组 trap 行为放进隔离的 `bash -c` 子进程里运行（不杀当前外层脚本、不留后台残留进程），末尾用 `trap` 清理自身临时目录并保证整体退出码为 0。

可以直接保存为 `trap_core.sh` 后在 Git Bash 或任意现代 Bash 终端中执行 `bash trap_core.sh`：

```bash
#!/usr/bin/env bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. EXIT trap：内部没有显式 exit 时保留原退出码，显式 exit 则覆盖
cat > "$tmp/keep.sh" <<'EOS'
trap 'printf "EXIT saw status=%s\n" "$?" >&2' EXIT
exit 3
EOS
bash "$tmp/keep.sh" 2>"$tmp/keep.err"
printf 'keep.sh final rc = %s | stderr = %s\n' "$?" "$(cat "$tmp/keep.err")"

bash -c 'trap "exit 7" EXIT; exit 3' >/dev/null 2>&1
printf 'override EXIT rc = %s\n' "$?"

# 2. ERR trap：默认不中止脚本；函数内继承需要 set -E（errtrace）
bash -c "trap 'printf E;' ERR; f() { false; printf IN; }; f; printf OUT" 2>/dev/null | { IFS= read -r line; printf 'without set -E: %s\n' "$line"; }
bash -c "set -E; trap 'printf E;' ERR; f() { false; printf IN; }; f; printf OUT" 2>/dev/null | { IFS= read -r line; printf 'with set -E: %s\n' "$line"; }

# 3. ERR trap 写 stdout 会被 $() 捕获污染变量；写 stderr 更干净
bash -c "trap 'echo CLEAN_ERR >&2' ERR; set -E; v=\$(false); printf 'captured v=[%s] outer_rc=%s\n' \"\$v\" \"\$?\"" 2>"$tmp/err.log"
printf 'stderr lines from two ERR firings = %s\n' "$(wc -l < "$tmp/err.log")"

# 4. 条件分支与 || / && / ! 中的失败不触发 ERR trap
bash -c "set -E; trap 'printf UNEXPECTED;' ERR; if false; then :; fi; false || true; ! false; printf 'conditional ERR quiet = ok\n'" 2>/dev/null

# 5. 查看与重置 trap 的标准格式
trap 'echo cleanup-hook' USR1
trap -p USR1
trap - USR1
```

| 编写建议 | 本机实测触发规则 | 编写建议 |
|---|---|---|
| trap ACTION EXIT（0 同义） | 显式 exit、出错退出或自然到 EOF 都会触发；trap 内不显式 exit 时保留原退出码 | 清理逻辑用 EXIT trap 注册一次，别在每个分支手动重复清理 |
| trap ACTION ERR | 简单命令非零时触发且不自动退出脚本；条件分支、逻辑或与逻辑与列表、取反上下文中的失败不触发 | 要「失败即停」配 `set -e`；只想记录日志时日志写 stderr 防止污染 stdout |
| set -E（errtrace） | 让 ERR trap 继承进函数、命令替换与子 shell；不开时函数内部普通失败命令不触发 | 写函数库需要 ERR 日志时显式 `set -E`，并评估好子进程重复触发 |
| trap ACTION RETURN | 默认只在 source/`.` 等场景按规则触发；函数返回时触发需要 `set -T`（functrace）配合 | 实测顶层注册未开 `set -T` 时普通函数返回不触发；用了 `set -T` 别忘用完关回 |
| trap -p [SIG...] / trap - SIG... | 输出规范化为 `trap -- '...' SIGNAME`；重置用 `trap - NAME`；查不存在信号名返回码 1 | 持久化 trap 列表用 `trap -p` 输出可直接再 eval 回灌 |
| kill -l 与信号编号 | `kill -l TERM` 输出 `15`，`kill -l 143` 输出 `TERM`，`kill -l 9` 输出 `KILL` | 退出码 128+信号号（如 128+15=143）可换算回具体信号名便于定位 |

## 清理脚本与错误上报为什么总是「多跑、漏跑或报错码不对」

先看退出码被覆盖的经典事故。你写了清理 trap：`trap 'cleanup_tmp_dir; do_something' EXIT`，脚本主体明明 `exit 3` 失败了，结果 CI 拿到的最终退出码却是 0（成功了）！什么情况下会发生？实测规律是：如果 EXIT trap 里**没有显式调用 exit**，脚本最终退出码保持进入 EXIT trap 前的原码——哪怕 trap 里最后一条命令是 `false`（返回 1）也一样，我们实测 `trap 'false; printf X' EXIT; exit 42` 最终退出码仍是 **42**（stdout 为 `X`）。只有当你在 trap 里写了显式 `exit 7`，退出码才会被改成 7。那为什么还有人遇到清理后退出码变 0？常见原因是他们在 trap 里写了 `exit $?`，却在 `$?` 展开前先执行了别的命令把 `$?` 刷成了 0！正确写法是在 trap 第一行立刻把 `$?` 存进局部变量 `rc=$?`，最后 `exit "$rc"`。

再看 ERR trap 的「漏跑」。同事写了 `set -E; trap 'report_error' ERR`，以为所有失败都会上报，结果下面三个全静默：`if grep -q pattern file; then ...`（`if` 条件里的非零退出是正常分支逻辑）、`grep foo file || fallback`（`||` 左侧失败被列表吞掉）、`! some_cmd`（取反语境）。这不是 bug，而是 Bash 手册明确规定的 ERR trap 抑制条件——实测 `if false`、`false || true`、`false && true`、`! false` 在 `set -E` 下触发次数全部是 **0**。

最后是信号发送对象的坑。在非交互 shell 里执行 `sleep 10 &` 再 `kill -INT $!`，很多脚本作者发现 INT trap 根本没跑，以为是 trap 写法错了，其实是 POSIX 规定「作业控制关闭时异步后台启动的子进程，SIGINT 与 SIGQUIT 启动即设为 SIG_IGN，而进入时已忽略的信号不能再被 trap 捕获」。同样给正在跑 `sleep` 的子 shell 发 `kill -TERM "$cpid"` 时，Bash 会先把前台等待的子命令处理完再执行 trap，表现为 trap 回调在 sleep 结束后才执行且脚本正常继续走完后续语句（本机实测子进程最终退出码为 0、输出为 `RTA`）。另外子 shell 里 `$$` 仍是父 shell 的 PID——想在信号脚本里按 PID 自杀或自检时，子 shell 里用 `$$` 会误杀外层父 shell，请用 `$BASHPID` 获取当前（子）shell 自己的进程号。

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

c_exit_preserve_vs_override() {
    local d rc1 rc2
    d=$(mktemp -d) || return 1
    cat > "$d/a.sh" <<'EOS'
trap "true" EXIT
exit 3
EOS
    cat > "$d/b.sh" <<'EOS'
trap "exit 7" EXIT
exit 3
EOS
    bash "$d/a.sh" >/dev/null 2>&1
    rc1=$?
    bash "$d/b.sh" >/dev/null 2>&1
    rc2=$?
    rm -rf "$d"
    [[ "$rc1" -eq 3 && "$rc2" -eq 7 ]]
}

c_exit_first_status_and_false_inside_trap_preserve_rc() {
    local d out rc
    d=$(mktemp -d) || return 1
    cat > "$d/a.sh" <<'EOS'
trap 'r1=$?; false; printf "first=%s after_false=%s" "$r1" "$?"' EXIT
exit 23
EOS
    out=$(bash "$d/a.sh" 2>/dev/null)
    rc=$?
    rm -rf "$d"
    [[ "$out" == "first=23 after_false=1" && "$rc" -eq 23 ]]
}

c_natural_eof_runs_exit_trap() {
    local out rc
    out=$(bash -c "trap 'printf EOF_TRAP' EXIT; printf BODY;" 2>/dev/null)
    rc=$?
    [[ "$out" == "BODYEOF_TRAP" && "$rc" -eq 0 ]]
}

c_term_trap_self_signal_caught_continues() {
    local out
    out=$(bash -c "trap 'printf TERM_CAUGHT' TERM; kill -TERM \$\$; printf AFTER" 2>/dev/null)
    [[ "$out" == "TERM_CAUGHTAFTER" ]]
}

c_untrapped_term_self_signal_rc_143() {
    local rc
    bash -c 'kill -TERM $$' >/dev/null 2>&1
    rc=$?
    [[ "$rc" -eq 143 ]]
}

c_err_func_inheritance_needs_errtrace() {
    local a b
    a=$(bash -c "trap 'printf E;' ERR; f() { false; printf IN; }; f; printf OUT" 2>/dev/null)
    b=$(bash -c "set -E; trap 'printf E;' ERR; f() { false; printf IN; }; f; printf OUT" 2>/dev/null)
    [[ "$a" == "INOUT" && "$b" == "EINOUT" ]]
}

c_err_suppressed_in_conditionals_lists_negation() {
    local out
    out=$(bash -c "set -E; trap 'printf E;' ERR; if false; then :; fi; false || true; false && true; ! false; while false; do :; done; until true; do :; done; printf END" 2>/dev/null)
    [[ "$out" == "END" ]]
}

c_err_stdout_pollutes_cmdsubst_stderr_clean() {
    local d a b err_txt
    d=$(mktemp -d) || return 1
    cat > "$d/a.sh" <<'EOS'
trap 'echo SUB_ERR' ERR
set -E
v=$(false)
printf 'VAL=[%s]' "$v"
EOS
    cat > "$d/b.sh" <<'EOS'
trap 'echo CLEAN_LOG >&2' ERR
set -E
v=$(false)
printf 'V=[%s]' "$v"
EOS
    a=$(bash "$d/a.sh" 2>/dev/null)
    b=$(bash "$d/b.sh" 2>"$d/err.txt")
    err_txt=$(cat "$d/err.txt")
    rm -rf "$d"
    [[ "$a" == $'SUB_ERR\nVAL=[SUB_ERR]' && "$b" == "V=[]" && "$err_txt" == $'CLEAN_LOG\nCLEAN_LOG' ]]
}

c_subshell_dollar_dollar_same_bashpid_differs() {
    local out
    out=$(bash -c 'printf "%s %s " "$$" "$BASHPID"; ( printf "%s %s" "$$" "$BASHPID" )' 2>/dev/null)
    set -- $out
    [[ $# -eq 4 && "$1" == "$2" && "$1" == "$3" && "$2" != "$4" ]]
}

c_trap_p_format_reset_and_invalid_signal_rc() {
    local p1 after_invalid rc
    trap 'echo h' HUP
    p1=$(trap -p HUP)
    trap - HUP
    after_invalid=$(trap -p HUP)
    trap -p INVALID_SIG_XYZ >/dev/null 2>&1
    rc=$?
    [[ "$p1" == "trap -- 'echo h' SIGHUP" && -z "$after_invalid" && "$rc" -eq 1 ]]
}

run_check exit_trap_no_exit_keeps_rc_and_explicit_exit_overrides c_exit_preserve_vs_override
run_check exit_trap_first_dollar_q_and_last_false_keep_original_rc c_exit_first_status_and_false_inside_trap_preserve_rc
run_check natural_eof_runs_exit_trap_after_body c_natural_eof_runs_exit_trap
run_check term_trap_self_signal_caught_and_script_continues c_term_trap_self_signal_caught_continues
run_check untrapped_term_self_signal_exits_with_143 c_untrapped_term_self_signal_rc_143
run_check err_trap_function_inheritance_requires_errtrace_set_E c_err_func_inheritance_needs_errtrace
run_check err_trap_suppressed_in_if_or_and_while_negation_lists c_err_suppressed_in_conditionals_lists_negation
run_check err_trap_v_cmdsubst_double_trigger_stdout_vs_stderr c_err_stdout_pollutes_cmdsubst_stderr_clean
run_check subshell_dollar_dollar_unchanged_bashpid_is_child_pid c_subshell_dollar_dollar_same_bashpid_differs
run_check trap_p_canonical_format_reset_and_invalid_signal_rc_1 c_trap_p_format_reset_and_invalid_signal_rc

[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exit_trap_no_exit_keeps_rc_and_explicit_exit_overrides=true
exit_trap_first_dollar_q_and_last_false_keep_original_rc=true
natural_eof_runs_exit_trap_after_body=true
term_trap_self_signal_caught_and_script_continues=true
untrapped_term_self_signal_exits_with_143=true
err_trap_function_inheritance_requires_errtrace_set_E=true
err_trap_suppressed_in_if_or_and_while_negation_lists=true
err_trap_v_cmdsubst_double_trigger_stdout_vs_stderr=true
subshell_dollar_dollar_unchanged_bashpid_is_child_pid=true
trap_p_canonical_format_reset_and_invalid_signal_rc_1=true
```

![Bash trap 信号与伪信号实战：EXIT/ERR/RETURN 触发边界、继承规则与 PID 陷阱 终端实测输出截图](/images/bash-trap-exit-err-signal-inheritance-output.png)

基础脚本 10 个断言全部输出 `=true`，每一行对应的具体实测值如下：

- EXIT 退出码保持与覆盖：`exit_trap_no_exit_keeps_rc_and_explicit_exit_overrides=true` 验证 `trap "true" EXIT; exit 3` 最终 rc 为 **3**，而 `trap "exit 7" EXIT; exit 3` 最终 rc 为 **7**。`exit_trap_first_dollar_q_and_last_false_keep_original_rc=true` 里 trap 第一行读 `$?` 得到 23，随后执行 `false` 再读 `$?` 变成 1，打印 `first` 对应值 `23 after_false=1`，而整个脚本最终退出码依然保持 **23**。`natural_eof_runs_exit_trap_after_body=true` 确认不调用 exit 自然走到脚本末尾同样执行 EXIT trap（输出 `BODYEOF_TRAP`）。
- TERM 自信号与退出码：`term_trap_self_signal_caught_and_script_continues=true` 在子进程 `bash -c` 里注册 TERM trap 后向自身 `kill -TERM $$`，trap 执行后正常继续打印 AFTER，合并输出 `TERM_CAUGHTAFTER`、退出码 0。`untrapped_term_self_signal_exits_with_143=true` 对照未注册 trap 时同一命令被信号杀死，退出码精确为 **143**（128 + 15）。
- ERR 继承与抑制：`err_trap_function_inheritance_requires_errtrace_set_E=true` 对比函数 `f() { false; printf IN; }` 的输出：不开 `set -E` 输出 `INOUT`（`false` 没触发 ERR，且 printf IN 让函数返回 0），开 `set -E` 输出 `EINOUT`（触发 E 但 ERR 不中止脚本，继续跑完 IN 和 OUT）。`err_trap_suppressed_in_if_or_and_while_negation_lists=true` 确认所有条件与列表位置输出纯 `END` 无 E。
- 命令替换双触发：`err_trap_v_cmdsubst_double_trigger_stdout_vs_stderr=true` 是本篇最值得记住的一条。内层脚本 `trap 'echo SUB_ERR' ERR; set -E; v=$(false); printf 'VAL=[%s]' "$v"` 的最终外层 stdout 实测是**两行**：`SUB_ERR` 换行后接 `VAL` 对应值 `[SUB_ERR]`！原因是 `$(false)` 子 shell 继承 ERR trap 打印了一次 `SUB_ERR`（被 `$()` 捕获进 `v`，所以 `v` 的值是 `SUB_ERR`），紧接着简单赋值 `v` 对应值 `...` 整体退出码为 1，外层 shell 又触发了一次 ERR trap 把第二个 `SUB_ERR` 打到外层 stdout。把 trap 里的 echo 改成写 `>&2` 后，变量 `v` 恢复为 `[]`（空），stderr 文件里正好收到 **2 行** `CLEAN_LOG`。所以 ERR trap 日志务必写 stderr。
- 子 shell PID 与 trap -p：`subshell_dollar_dollar_unchanged_bashpid_is_child_pid=true` 中 4 个数字满足 `$$`（第 1、3 个）相等且等于子进程主 PID、子 shell 的 `BASHPID`（第 4 个）不同。`trap_p_canonical_format_reset_and_invalid_signal_rc_1=true` 验证 `trap 'echo h' HUP` 的 `trap -p` 输出是规范形式 `trap -- 'echo h' SIGHUP`，`trap - HUP` 重置后查询为空字符串，查询非法信号名返回码为 **1**。

## 常见报错与排查对照

把 trap 使用中的「看起来像 bug」现象按真实原因归类，排查时先看自己处在哪种上下文（条件测试、子 shell、命令替换还是异步后台任务）。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ERR trap 在函数里没触发，但顶层命令能触发 | 没有开启 `set -E`（errtrace），函数调用上下文默认不继承 ERR trap | 在脚本顶部按需 `set -E`；同时注意函数作为 `if f` 条件调用时整个函数体内的 ERR 也会被抑制 |
| `v=$(false)` 后变量 v 里混进了错误日志文本 | ERR trap 里 echo 写到了 stdout，被命令替换 `$()` 捕获进变量 | trap 里的日志一律重定向到 stderr（`echo ... >&2`）或写日志文件 |
| 同一个失败命令 ERR trap 打印了两次 | `set -E` 下命令替换子 shell 内部触发一次，外层赋值返回非零又触发一次 | 接受双层语义或只在顶层检查退出码，不在子 shell 里重复注册同一日志上报 |
| 子 shell `( ... )` 里 `trap -p EXIT` 有输出但没执行清理 | 子 shell 内部 `trap -p` 仍能看到父进程 trap 表字符串，但子 shell 退出时默认不执行继承来的 EXIT trap | 子 shell 需要清理时显式注册自己的 EXIT trap（实测自己的 trap 会执行且保留退出码） |
| 后台 `bash -c ... &` 发 SIGINT 没反应 | 非交互无作业控制 shell 启动的后台任务 SIGINT 启动即忽略，trap 无法覆盖 | 需要响应中断的后台任务改用 SIGTERM/SIGUSR1 等信号，或显式通过能重置信号掩码的启动方式拉起 |
| 子 shell 里 `kill -TERM $$` 误伤了外层脚本 | Bash 子 shell 中 `$$` 展开为父 shell PID，`BASHPID` 才是当前子 shell 自身 PID | 信号测试先确认目标 PID 属于独立子进程，优先用外部捕获的 `$!` 向明确子进程发信号 |

## 进阶实测：信号投递时机、functrace 与多信号注册细节

进阶脚本进一步把真实信号投递与伪信号继承组合起来验证：子 shell 与父进程的 ERR trap 双触发时 BASHPID 是否不同、RETURN trap 与 `set -T` 的精确组合、后台任务忽略 SIGINT 与睡眠中收到 SIGTERM 的对照、多个信号共用一个处理函数时 `trap -p` 的逐信号输出，以及 `trap -p` 全量列表计数。

测试脚本里所有发信号的代码都只向本测试显式创建的子进程 PID（`$!`）发送信号，并且每个后台子进程都有有限的 `sleep` 上限（0.4 到 0.5 秒）和 `wait` 回收，不会遗留孤儿进程：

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

c_subshell_parent_exit_visible_in_trapp_but_not_executed() {
    local d out rc
    d=$(mktemp -d) || return 1
    cat > "$d/a.sh" <<'EOS'
trap 'printf PARENT_BYE' EXIT
sub_out=$( ( trap -p EXIT > tp.txt; exit 5 ) )
rc=$?
trap - EXIT
printf 'rc=%s tp=%s sub_out=[%s]' "$rc" "$([ -s tp.txt ] && printf yes)" "$sub_out"
EOS
    out=$(bash "$d/a.sh" 2>/dev/null)
    rc=$?
    rm -rf "$d"
    [[ "$out" == "rc=5 tp=yes sub_out=[]" && "$rc" -eq 0 ]]
}

c_subshell_own_exit_trap_runs_and_rc_6() {
    local out
    out=$(bash -c "( trap 'printf SUB_EXIT' EXIT; exit 6 ); printf 'rc=%s' \$?" 2>/dev/null)
    [[ "$out" == "SUB_EXITrc=6" ]]
}

c_errtrace_subshell_err_trap_fires_child_and_parent_distinct_pids() {
    local d n uniq_n
    d=$(mktemp -d) || return 1
    cat > "$d/a.sh" <<'EOS'
set -E
trap 'printf "%s\n" "$BASHPID" >> log.txt' ERR
( false ) >/dev/null 2>&1
EOS
    ( cd "$d" && bash a.sh >/dev/null 2>&1 )
    n=$(wc -l < "$d/log.txt")
    uniq_n=$(sort -u "$d/log.txt" | wc -l)
    rm -rf "$d"
    [[ "$n" -eq 2 && "$uniq_n" -eq 2 ]]
}

c_return_trap_requires_functrace_set_T() {
    local a b
    a=$(bash -c "trap 'printf R' RETURN; f() { printf BODY; }; f" 2>/dev/null)
    b=$(bash -c "set -T; trap 'printf R' RETURN; f() { printf BODY; }; f" 2>/dev/null)
    [[ "$a" == "BODY" && "$b" == "BODYR" ]]
}

c_async_background_child_ignores_sigint_even_with_trap() {
    local d cpid wrc out
    d=$(mktemp -d) || return 1
    cat > "$d/child.sh" <<'EOS'
trap 'printf INT_TRAP_RAN' INT
printf READY > s_rdy.txt
sleep 0.5
printf INT_END
EOS
    cd "$d" || return 1
    bash child.sh > s_out.txt 2> s_err.txt &
    cpid=$!
    for i in $(seq 1 100); do
        [ -s s_rdy.txt ] && break
        sleep 0.02
    done
    kill -INT "$cpid" 2>/dev/null
    wait "$cpid"
    wrc=$?
    out=$(cat s_out.txt)
    cd / || return 1
    rm -rf "$d"
    [[ "$wrc" -eq 0 && "$out" == "INT_END" ]]
}

c_sigterm_to_child_in_sleep_traps_and_finishes_rc_0() {
    local d cpid wrc content err_s
    d=$(mktemp -d) || return 1
    cat > "$d/child.sh" <<'EOS'
trap 'printf T' TERM
printf R
sleep 0.4
printf A
EOS
    cd "$d" || return 1
    bash child.sh > c_out.txt 2> c_err.txt &
    cpid=$!
    for i in $(seq 1 100); do
        grep -q R c_out.txt 2>/dev/null && break
        sleep 0.02
    done
    kill -TERM "$cpid" 2>/dev/null
    wait "$cpid"
    wrc=$?
    content=$(cat c_out.txt)
    err_s=$(cat c_err.txt)
    cd / || return 1
    rm -rf "$d"
    [[ "$wrc" -eq 0 && "$content" == "RTA" && -z "$err_s" ]]
}

c_kill_l_names_and_multi_signal_trap_entries() {
    local a b
    a=$(bash -c "printf '%s %s %s %s' \"\$(kill -l TERM)\" \"\$(kill -l INT)\" \"\$(kill -l 143)\" \"\$(kill -l 9)\"" 2>/dev/null)
    b=$(bash -c "trap 'printf X' USR1 USR2; trap -p USR1; trap -p USR2" 2>/dev/null)
    [[ "$a" == "15 2 TERM KILL" && "$b" == "trap -- 'printf X' SIGUSR1"$'\n'"trap -- 'printf X' SIGUSR2" ]]
}

c_exit_trap_last_false_preserves_and_exit_zero_overrides_99() {
    local d a_rc b_rc
    d=$(mktemp -d) || return 1
    cat > "$d/a.sh" <<'EOS'
trap 'false; printf X' EXIT
exit 42
EOS
    cat > "$d/b.sh" <<'EOS'
trap 'exit 0' EXIT
exit 99
EOS
    bash "$d/a.sh" >/dev/null 2>&1
    a_rc=$?
    bash "$d/b.sh" >/dev/null 2>&1
    b_rc=$?
    rm -rf "$d"
    [[ "$a_rc" -eq 42 && "$b_rc" -eq 0 ]]
}

c_assignment_with_failing_cmdsubst_triggers_err_under_setE() {
    local out
    out=$(bash -c "set -E; trap 'printf E;' ERR; v=\$(false); printf 'RC=%s' \$?" 2>/dev/null)
    [[ "$out" == "ERC=1" ]]
}

c_trap_list_exact_two_entries_and_reset_all_with_dash_dash() {
    local out
    out=$(bash -c "trap 'printf a' USR1; trap 'printf b' USR2; n=\$(trap -p | wc -l); trap - USR1 USR2; m=\$(trap -p | wc -l); printf '%s:%s' \$n \$m" 2>/dev/null)
    [[ "$out" == "2:0" ]]
}

run_check subshell_sees_parent_exit_trapp_but_does_not_run_it c_subshell_parent_exit_visible_in_trapp_but_not_executed
run_check subshell_own_exit_trap_runs_with_status_6 c_subshell_own_exit_trap_runs_and_rc_6
run_check errtrace_subshell_err_trap_runs_twice_child_and_parent_pids c_errtrace_subshell_err_trap_fires_child_and_parent_distinct_pids
run_check return_trap_needs_functrace_set_T c_return_trap_requires_functrace_set_T
run_check async_background_job_ignores_sigint_despite_trap c_async_background_child_ignores_sigint_even_with_trap
run_check sigterm_to_sleeping_child_runs_trap_then_finishes_clean c_sigterm_to_child_in_sleep_traps_and_finishes_rc_0
run_check kill_l_signal_mapping_and_multi_signal_trap_p_entries c_kill_l_names_and_multi_signal_trap_entries
run_check exit_trap_nonexit_last_cmd_preserves_rc_and_exit_0_overrides c_exit_trap_last_false_preserves_and_exit_zero_overrides_99
run_check cmdsubst_assignment_failure_triggers_err_and_sets_status_1 c_assignment_with_failing_cmdsubst_triggers_err_under_setE
run_check trap_p_lists_registered_traps_and_reset_clears_them c_trap_list_exact_two_entries_and_reset_all_with_dash_dash

[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
subshell_sees_parent_exit_trapp_but_does_not_run_it=true
subshell_own_exit_trap_runs_with_status_6=true
errtrace_subshell_err_trap_runs_twice_child_and_parent_pids=true
return_trap_needs_functrace_set_T=true
async_background_job_ignores_sigint_despite_trap=true
sigterm_to_sleeping_child_runs_trap_then_finishes_clean=true
kill_l_signal_mapping_and_multi_signal_trap_p_entries=true
exit_trap_nonexit_last_cmd_preserves_rc_and_exit_0_overrides=true
cmdsubst_assignment_failure_triggers_err_and_sets_status_1=true
trap_p_lists_registered_traps_and_reset_clears_them=true
```

进阶 10 条输出同样全部 `=true`，逐组展开实测细节：

- 子 shell 与 EXIT trap：`subshell_sees_parent_exit_trapp_but_does_not_run_it=true` 里父 shell 注册了打印 `PARENT_BYE` 的 EXIT trap，子 shell 中 `( trap -p EXIT > tp.txt; exit 5 )` 把 trap 字符串写进了非空文件 tp.txt，但捕获子 shell stdout 的变量为空（没有 `PARENT_BYE`），子 shell 退出码为 **5**，随后父 shell 用 `trap - EXIT` 清掉 trap 后干净结束。`subshell_own_exit_trap_runs_with_status_6=true` 对照子 shell 自己注册的 `trap 'printf SUB_EXIT' EXIT` 正常执行，并与外层打印拼出 `SUB_EXITrc` 对应值 `6`。
- ERR 双进程触发与赋值状态码：`errtrace_subshell_err_trap_runs_twice_child_and_parent_pids=true` 在 `set -E` 下执行 `( false )` 并把每次 trap 的 `$BASHPID` 追加到日志文件，结果文件正好 **2 行且两个 PID 互不相同**（子 shell 一次、父 shell 对 `( false )` 非零状态再一次）。`cmdsubst_assignment_failure_triggers_err_and_sets_status_1=true` 验证 `v` 对应值 `$(false)` 后 `$?` 是 **1**，外层 `ERR` 回调触发并继续执行后续 printf（输出 `ERC` 对应值 `1`）。
- RETURN 与 functrace：`return_trap_needs_functrace_set_T=true` 实测未开 `set -T` 时输出纯 `BODY`，开启 `set -T` 后 `trap 'printf R' RETURN` 在函数 f 返回时执行，输出变为 `BODYR`。
- 两类信号真实投递：`async_background_job_ignores_sigint_despite_trap=true` 对 `&` 启动的子脚本（已注册 INT trap）发送 SIGINT，子进程 `wait` 退出码为 **0**、输出只有 `INT_END`（trap 完全没跑）。`sigterm_to_sleeping_child_runs_trap_then_finishes_clean=true` 对正在 `sleep 0.4` 的子进程发 SIGTERM，trap 输出 `T` 被夹在 `R` 和 `A` 之间形成 `RTA`（没有 sleep 后提前退出，rc=0，stderr 为空）——说明非交互 Bash 在等前台子命令期间收到 TERM 会先完成当前前台等待再处理 trap。
- 查询、映射与清理：`kill_l_signal_mapping_and_multi_signal_trap_p_entries=true` 确认 `kill -l` 输出依次为 `15 2 TERM KILL`，而一条 `trap 'printf X' USR1 USR2` 查询 `USR1` 和 `USR2` 分别得到两行 `trap -- 'printf X' SIGUSR1` 与 `trap -- 'printf X' SIGUSR2`。`exit_trap_nonexit_last_cmd_preserves_rc_and_exit_0_overrides=true` 与 `trap_p_lists_registered_traps_and_reset_clears_them=true` 再次核对 EXIT 原码保持 42、`exit 0` 覆盖为 0、以及 `trap - USR1 USR2` 后 `trap -p` 行数从 2 归 0。

## 注意事项与适用边界

- 不要在 trap 动作字符串末尾靠分号输出字面分号字符：`trap 'printf X;' TERM` 里的分号会被 Bash 当成命令结束符解析，实际只输出 `X`；要输出标点请把标点放进引号格式串里如 `printf "X;"`。
- 子 shell 中 `$$` 不等于当前子 shell PID（`$BASHPID` 才是），向 `$$` 发 TERM/KILL 会直接杀掉外层 shell 进程；编写信号测试脚本时只在完全独立的子进程里操作，并由外部用 `$!` 记录真实子进程 PID。
- ERR trap 与 `set -e` 是两套独立机制：ERR trap 执行完不会中止脚本（本机实测 `false` 后脚本继续执行并自然退出码 0），需要遇错即停时必须显式开 `set -e`，或自己在 ERR trap 末尾加 `exit`（并注意子 shell 与父进程的退出传播）。
- EXIT trap 中的 `rm -rf` 务必先判断变量非空且路径在预期目录（如先 `[[ -n "${tmp:-}" && -d "$tmp" ]] && rm -rf -- "$tmp"`），避免脚本中途 `cd` 或变量意外被清空时把不该删的目录删掉。

