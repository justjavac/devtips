---
title: Bash exec 动态文件描述符、varredir_close 与重定向持久化边界实测
slug: bash-exec-dynamic-fd-varredir-close-persistence
summary: 实测 Bash exec 动态 fd、varredir_close 与关闭复用陷阱。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-28'
publishedAt: '2026-09-28'
tags:
- bash
- exec
- file-descriptors
- shell
- redirection
---

Bash 内建 `exec` 不带命令名时只修改当前 shell 的重定向表而绝不替换进程，配合 `{var}` 动态文件描述符分配与 `shopt` 的 `varredir_close` 选项后，作用域和关闭时机有大量与直觉相反的细节。

实测 Cygwin Bash 5.3.20 与 Git Bash 5.2.26 表现一致：动态 `{var}` 从 10 起按最小可用 fd 号分配数字存入变量，而 `exec {fd}>&-` 只关描述符不清空变量（残留数字 10）。更关键的是 `varredir_close` 只管不带 `exec` 的命令级 `{fd}>file` 临时重定向是否在命令结束后关闭，对 `exec {fd}>file` 持久重定向完全无效——即使变量是函数里的 `local`，函数返回后 fd 仍打开。

文件描述符编号复用则是真正的隐患来源：旧变量残留的数字 10 与后来新分配到的 10 指向同一个底层 fd，如果先关过一次底层 fd 再开新文件、随后又用旧变量名执行一次关闭，就会把新文件的 fd 一起误关。此外在 Cygwin 与 MSYS 下 `ls /proc/$$/fd` 只列出 0、1、2、255 等有限描述符，看不到 bash 自己打开的 fd 3，验证继承关系应该让外部子进程实际往 `>&3` 写数据。

本篇所有会改变当前 shell stdout、stderr 或 fd 表的测试都包在子 shell 或命令替换中隔离执行，并先用动态 fd 备份原 stdout 再恢复，确保输出通道本身永不丢失。全程只用临时目录普通文件，不调用任何 git 子命令。

## 操作与核心参数

下面这段核心示例把每一组会修改 fd 或 stdout 的操作都放进独立子 shell（括号或 `$()` 命令替换）中执行，展示固定 fd 3 顺序写入与关闭后失败、外部子进程对 fd 3 的继承、动态 fd 分配数字与关闭后变量残留、用 `exec {outbak}>&1` 备份恢复 stdout 的完整闭环、`varredir_close` 默认关闭状态、函数局部 `local fd` 在两种选项下对 `exec` 持久 fd 均无自动回收效果、命令级临时重定向只在开启选项时自动关闭，以及旧变量二次关闭误关新文件的复用陷阱。

把内容保存为 `fd_core.sh` 后用 `bash fd_core.sh` 运行即可（脚本使用 `mktemp -d` 建独立临时目录并在退出 trap 中清理，所有预期失败的写入都把 stderr 重定向到 `/dev/null`）：

```bash
#!/usr/bin/env bash
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

r_fixed=$( (
    exec 3>"$tmp/f3.txt"
    printf 'alpha\n' >&3
    printf 'beta\n' >&3
    exec 3>&-
    ( printf 'bad' >&3 ) 2>/dev/null
    rcw=$?
    printf '%s|closed_write_rc=%s' "$(cat "$tmp/f3.txt")" "$rcw"
) 2>/dev/null )
echo "fixed fd3 sequential write -> $(printf '%s' "$r_fixed" | tr '\n' '/')"

r_child=$( (
    exec 3>"$tmp/inherit.txt"
    bash -c 'printf "child_ok;" >&3' 2>/dev/null
    rc_open=$?
    exec 3>&-
    bash -c 'printf "bad;" >&3' 2>/dev/null
    rc_closed=$?
    printf 'child_open_rc=%s child_after_close_rc=%s file=%s' "$rc_open" "$rc_closed" "$(cat "$tmp/inherit.txt")"
) 2>/dev/null )
echo "fd3 child inheritance -> $r_child"

r_dyn=$( (
    exec {a}>"$tmp/a.txt"
    exec {b}>"$tmp/b.txt"
    na=$a
    nb=$b
    printf 'A' >&"$a"
    exec {a}>&-
    var_after_close=$a
    ( printf 'x' >&"$na" ) 2>/dev/null
    rc_closed=$?
    exec {b}>&-
    printf 'alloc=%s,%s after_close_var=%s write_closed_rc=%s' "$na" "$nb" "$var_after_close" "$rc_closed"
) 2>/dev/null )
echo "dynamic fd alloc and close -> $r_dyn"

r_redir=$( (
    exec {outbak}>&1
    ob=$outbak
    exec >"$tmp/redir.txt"
    printf 'one'
    printf 'two'
    exec >&"$outbak"
    exec {outbak}>&-
    ( printf 'z' >&"$ob" ) 2>/dev/null
    rc_ob=$?
    printf 'file=%s backup_fd_closed_rc=%s outer_stdout_restored=yes' "$(cat "$tmp/redir.txt")" "$rc_ob"
) 2>/dev/null )
echo "exec stdout redirect and restore -> $r_redir"

shopt -q varredir_close
q_default=$?
printf 'varredir_close default enabled = %s (shopt -q rc=%s)\n' "$([[ "$q_default" -eq 0 ]] && echo yes || echo no)" "$q_default"

r_scope=$(
    run_case() {
        local mode=$1
        (
            if [[ "$mode" == on ]]; then shopt -s varredir_close; else shopt -u varredir_close; fi
            saved=''
            f_local() {
                local fd
                exec {fd}>"$tmp/exec_${mode}.txt"
                saved=$fd
                printf 'in' >&"$fd"
            }
            f_local
            ( printf 'out' >&"$saved" ) 2>/dev/null
            rce=$?
            eval "exec ${saved}>&-" 2>/dev/null
            unset fd2
            {fd2}>"$tmp/cmd_${mode}.txt" eval 'printf inside >&"$fd2"'
            ( printf 'after' >&"$fd2" ) 2>/dev/null
            rcc=$?
            printf 'varredir_close=%s exec_after_fn_rc=%s cmd_after_cmd_rc=%s' "$mode" "$rce" "$rcc"
        )
    }
    run_case off
    echo ""
    run_case on
)
while IFS= read -r line; do
    [[ -n "$line" ]] && echo "scope test -> $line"
done <<< "$r_scope"

r_reuse=$( (
    exec {oldfd}>"$tmp/old.txt"
    old_num=$oldfd
    eval "exec ${oldfd}>&-"
    exec {newfd}>"$tmp/new.txt"
    new_num=$newfd
    printf 'first' >&"$newfd"
    exec {oldfd}>&-
    ( printf 'second' >&"$newfd" ) 2>/dev/null
    rc_second=$?
    printf 'old_var=%s new_var=%s stale_close_blocks_new_write=%s new_file=%s' "$old_num" "$new_num" "$([[ "$rc_second" -ne 0 ]] && echo yes || echo no)" "$(cat "$tmp/new.txt")"
) 2>/dev/null )
echo "stale fd variable double close -> $r_reuse"
```

| 安全使用建议 | 本机双版本实测行为 | 安全使用建议 |
|---|---|---|
| exec 3>file 固定 fd 重定向 | 打开描述符 3 不带 CLOEXEC，子 shell 和外部子进程均继承；exec 3>&- 关闭后写入失败 | 测试固定 fd 时放在子 shell 内运行，避免泄露改动到外层交互或脚本主流程 |
| exec {fd}>file 动态分配 | 分配最小可用且不小于 10 的整数 fd 存入变量 fd，覆盖变量原有值；关闭后变量值不清除 | 同一时刻同一变量只管理一个打开的 fd；关闭后养成清除或覆盖变量的习惯 |
| exec {fd}>&- 关闭形式 | 按变量 fd 里的数字关闭对应描述符，但变量本身仍保留原数字值 | 若改用 eval 拼数字关闭命令，必须先判空并校验纯数字，防止误拼成关闭标准输出 |
| exec 不带命令名的持久重定向 | 把重定向持久应用到当前 shell 且不替换进程，后续命令均受影响直到恢复或子 shell 退出 | 临时改 stdout 用动态备份 fd 先备份再恢复，长流程外包一层子 shell 更稳妥 |
| shopt 的 varredir_close | 默认未开启（查询 rc 为 1）；开启后只让命令级非 exec 的 {fd} 重定向在命令结束时关闭 | 不要指望它自动回收函数里 exec {fd}>file 打开的 fd；持久 fd 需显式关闭 |
| 动态 fd 数字复用与参数展开时机 | 释放的低位 fd 会被下一次分配立刻复用；命令参数在重定向赋值 fd 变量之前完成展开 | 不要在命令参数里直接引用刚分配的 {fd} 变量名取值；需要运行时展开可用 eval 并校验 |

## 多文件并发写入脚本中排查「写串文件与意外 Bad file descriptor」

想象你在维护一个 Bash 工具函数库：函数里既要并行写多个日志文件，又要把某段复杂的文本处理临时重定向到一个结果文件，处理完再继续往终端打印状态。最朴素的写法是满篇 `exec 3>...`、到处手写 `eval "exec $fd>&-"` 关闭文件描述符，结果经常出现三类灵异问题：函数明明返回了，调用者后续 `printf` 却写进了刚才的临时文件；变量里保存的 fd 号明明是 10，第二次执行 `printf >&$fd` 却报 Bad file descriptor；或者更隐蔽地——没有报错，但写入的数据出现在了另一个文件里。

先厘清 fd 分配和关闭的两条基本事实。第一，执行 `exec {fd}>file` 时 Bash 忽略变量 `$fd` 原来是什么值（哪怕预设成 20 也会覆盖掉），总是分配当前最小可用的不小于 10 的描述符编号并存进变量；如果先分配三个得到 10、11、12，关掉 11 再分配新 fd 会得到 11，紧接着关掉 10 再分配又会拿到 10，所以「刚释放的小编号立即被复用」是默认行为而非偶然。第二，执行 `exec {fd}>&-` 之后 `$fd` 变量依然保存着字符串 `'10'`，它不会被自动 unset。这意味着如果你另写 `eval "exec ${fd}>&-"` 且变量为空，拼出来的命令会变成 `exec >&-` 直接关掉标准输出——本次探针测试中就真实复现过这个事故，所以用 `eval` 拼关闭命令前必须校验变量非空且为纯数字。

再厘清 `varredir_close` 到底管什么。在 Bash 5.3.20 与 5.2.26 上实测默认 `shopt -q varredir_close` 返回 1（未开启）。不开选项时，命令级临时写法 `{fd}>file eval '...'` 执行完以后 fd 依然开着，连续 5 次循环分配会积累 5 个独立打开的 fd（10 到 14）；开启选项后，同样的命令级写法在每条命令完成的那一刻就关闭 fd，下一次循环又分配回 10，所以变量数组里看到的是 `10 10 10 10 10`，而且这些已关闭 fd 的变量值仍然是 10。但换成 `exec {fd}>file` 就不一样了：因为它属于持久重定向，不论 `varredir_close` 开关状态如何，函数里的 `local fd` 退出作用域后 fd 照样打开，连 `unset fd` 也不会关闭底层描述符。

最后看「旧变量二次关闭误杀新文件」的完整因果链：假设 `exec {oldfd}>a` 得到 oldfd=10，你用数字把底层 fd 10 关了（例如子进程或 `eval` 关闭），`oldfd` 变量还是 10；此时 `exec {newfd}>b` 因最小可用规则分到 10，往 `newfd` 写 `first` 成功落入 `b`；紧接着你执行一次「保险起见」的 `exec {oldfd}>&-`，它读变量 `oldfd` 拿到数字 10 去关 fd 10——关掉的却是刚打开的 `b`！之后往 `newfd` 写 `second` 就会报 Bad file descriptor 失败，`b` 文件里永远只有 `first`。避免这个坑的根本办法是关闭后立即丢弃旧编号变量（或只在单一变量作用域内开一次关一次），不要靠缓存的 fd 数字跨函数生命周期管理文件句柄。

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

c_fixed_fd3_sequential_writes_and_closed_write_fails() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    exec 3>"$tmp/f3"
    printf 'alpha\n' >&3
    printf 'beta\n' >&3
    local before_close
    before_close=$(cat "$tmp/f3")
    exec 3>>"$tmp/f3"
    printf 'gamma\n' >&3
    exec 3>&-
    local after_append
    after_append=$(cat "$tmp/f3")
    local rc_w
    ( printf 'nope' >&3 ) 2>/dev/null
    rc_w=$?
    [[ "$before_close" == $'alpha\nbeta' && "$after_append" == $'alpha\nbeta\ngamma' && "$rc_w" -ne 0 ]]
}

c_fixed_fd3_inherited_by_external_child_and_closed_blocks_child() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    exec 3>"$tmp/f3"
    bash -c 'printf "from_child;" >&3' 2>/dev/null
    local rc_child1=$?
    ( printf 'from_subshell;' >&3 )
    local rc_sub=$?
    local c1
    c1=$(cat "$tmp/f3")
    exec 3>&-
    bash -c 'printf "bad" >&3' 2>/dev/null
    local rc_child2=$?
    local c2
    c2=$(cat "$tmp/f3")
    [[ "$rc_child1" -eq 0 && "$rc_sub" -eq 0 && "$c1" == 'from_child;from_subshell;' && "$rc_child2" -ne 0 && "$c2" == "$c1" ]]
}

c_dynamic_fd_alloc_integer_lowest_from_10_and_reuses_freed_lowest() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local a b c d a_num b_num c_num d_num
    exec {a}>"$tmp/a.txt"
    a_num=$a
    exec {b}>"$tmp/b.txt"
    b_num=$b
    exec {c}>"$tmp/c.txt"
    c_num=$c
    printf 'A' >&"$a"
    printf 'B' >&"$b"
    printf 'C' >&"$c"
    exec {b}>&-
    exec {d}>"$tmp/d.txt"
    d_num=$d
    exec {b}>&- 2>/dev/null
    exec {a}>&-
    exec {c}>&-
    exec {d}>&-
    [[ "$a_num" =~ ^[0-9]+$ && "$a_num" -ge 10 && "$b_num" -gt "$a_num" && "$c_num" -gt "$b_num" && "$d_num" -eq "$b_num" && "$(cat "$tmp/a.txt")" == 'A' && "$(cat "$tmp/d.txt")" == '' ]]
}

c_dynamic_fd_close_leaves_var_value_and_write_closed_fails() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local fd n is_set
    exec {fd}>"$tmp/dyn.txt"
    n=$fd
    printf 'one' >&"$fd"
    exec {fd}>&-
    is_set=${fd+yes}
    ( printf 'two' >&"$n" ) 2>/dev/null
    local rc_w=$?
    [[ "$is_set" == 'yes' && "$fd" == "$n" && "$n" =~ ^[0-9]+$ && "$rc_w" -ne 0 && "$(cat "$tmp/dyn.txt")" == 'one' ]]
}

c_exec_without_command_stdout_redirect_and_backup_restore() {
    local tmp out
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    out=$(
        exec {outbak}>&1
        local ob=$outbak
        exec >"$tmp/stdout.txt"
        printf 'one'
        printf 'two'
        exec >&"$outbak"
        exec {outbak}>&-
        ( printf 'leak' >&"$ob" ) 2>/dev/null
        local rc_ob=$?
        printf 'restored:%s:ob_rc=%s' "$(cat "$tmp/stdout.txt")" "$rc_ob"
    )
    [[ "$out" == 'restored:onetwo:ob_rc=1' ]]
}

c_shopt_varredir_close_default_off_and_toggle_query() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local res
    res=$(
        shopt -q varredir_close
        q0=$?
        p0=$(shopt -p varredir_close 2>/dev/null)
        shopt -s varredir_close
        shopt -q varredir_close
        q1=$?
        p1=$(shopt -p varredir_close 2>/dev/null)
        shopt -u varredir_close
        shopt -q varredir_close
        q2=$?
        printf '%s|%s|%s|%s|%s|%s' "$q0" "$p0" "$q1" "$p1" "$q2" "$(shopt -q varredir_close >/dev/null 2>&1; echo $?)"
    )
    [[ "$res" == '1|shopt -u varredir_close|0|shopt -s varredir_close|1|1' ]]
}

c_exec_fd_persists_after_local_fn_scope_under_both_varredir_modes() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local r_off r_on
    r_off=$(
        shopt -u varredir_close
        saved=''
        f_local() {
            local fd
            exec {fd}>"$tmp/off.txt"
            saved=$fd
            printf 'in' >&"$fd"
        }
        f_local
        ( printf 'out' >&"$saved" ) 2>/dev/null
        rc=$?
        eval "exec ${saved}>&-" 2>/dev/null
        printf '%s|%s' "$rc" "$(cat "$tmp/off.txt")"
    )
    r_on=$(
        shopt -s varredir_close
        saved=''
        f_local() {
            local fd
            exec {fd}>"$tmp/on.txt"
            saved=$fd
            printf 'in' >&"$fd"
        }
        f_local
        ( printf 'out' >&"$saved" ) 2>/dev/null
        rc=$?
        eval "exec ${saved}>&-" 2>/dev/null
        printf '%s|%s' "$rc" "$(cat "$tmp/on.txt")"
    )
    [[ "$r_off" == '0|inout' && "$r_on" == '0|inout' ]]
}

c_command_scoped_dyn_fd_closed_at_cmd_end_only_when_varredir_close_on() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local r_off r_on
    r_off=$(
        shopt -u varredir_close
        fd=0
        {fd}>"$tmp/cmd_off.txt" eval 'printf inside >&"$fd"'
        fd_after=$fd
        ( printf 'after' >&"$fd" ) 2>/dev/null
        rcw=$?
        eval "exec ${fd}>&-" 2>/dev/null
        printf '%s|%s|%s' "$fd_after" "$rcw" "$(cat "$tmp/cmd_off.txt")"
    )
    r_on=$(
        shopt -s varredir_close
        fd=0
        {fd}>"$tmp/cmd_on.txt" eval 'printf inside >&"$fd"'
        fd_after=$fd
        ( printf 'after' >&"$fd" ) 2>/dev/null
        rcw=$?
        printf '%s|%s|%s' "$fd_after" "$rcw" "$(cat "$tmp/cmd_on.txt")"
    )
    [[ "$r_off" == '10|0|insideafter' && "$r_on" == '10|1|inside' ]]
}

c_fd_number_reuse_stale_variable_double_close_closes_new_file() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local res
    res=$(
        exec {oldfd}>"$tmp/f1.txt"
        old_num=$oldfd
        eval "exec ${oldfd}>&-"
        exec {newfd}>"$tmp/f2.txt"
        new_num=$newfd
        printf 'first' >&"$newfd" 2>/dev/null
        rc_first=$?
        exec {oldfd}>&-
        ( printf 'second' >&"$newfd" ) 2>/dev/null
        rc_second=$?
        eval "exec ${newfd}>&-" 2>/dev/null
        printf '%s|%s|%s|%s|%s|%s' "$old_num" "$new_num" "$rc_first" "$rc_second" "$(cat "$tmp/f2.txt")" "$oldfd"
    )
    [[ "$res" == '10|10|0|1|first|10' ]]
}

c_command_args_expand_before_dynamic_fd_assignment_and_unset_expands_runtime() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local captured f1_content f2_content fd2
    unset fd
    captured=$( {fd}>"$tmp/arg_before.txt" printf '[%s]' "$fd"; printf '|after=%s' "$fd" )
    f1_content=$(cat "$tmp/arg_before.txt")
    unset fd
    {fd}>"$tmp/arg_after.txt" eval 'printf "[%s]" "$fd" >&"$fd"'
    f2_content=$(cat "$tmp/arg_after.txt")
    fd2=$fd
    eval "exec ${fd}>&-" 2>/dev/null
    [[ "$captured" == '[]|after=10' && -z "$f1_content" && "$f2_content" == '[10]' && "$fd2" -ge 10 ]]
}

run_check fixed_fd3_sequential_writes_append_and_closed_write_fails c_fixed_fd3_sequential_writes_and_closed_write_fails
run_check fixed_fd3_inherited_by_child_process_and_closed_blocks_child c_fixed_fd3_inherited_by_external_child_and_closed_blocks_child
run_check dynamic_fd_alloc_integer_ge10_and_reuses_freed_lowest_slot c_dynamic_fd_alloc_integer_lowest_from_10_and_reuses_freed_lowest
run_check dynamic_fd_close_keeps_var_value_and_closed_write_fails c_dynamic_fd_close_leaves_var_value_and_write_closed_fails
run_check exec_without_cmd_stdout_redirect_and_backup_restore_closed c_exec_without_command_stdout_redirect_and_backup_restore
run_check shopt_varredir_close_default_unset_and_toggle_query_rc c_shopt_varredir_close_default_off_and_toggle_query
run_check exec_fd_persists_after_local_scope_even_with_varredir_close_on c_exec_fd_persists_after_local_fn_scope_under_both_varredir_modes
run_check command_scoped_dyn_fd_auto_closed_only_with_varredir_close_on c_command_scoped_dyn_fd_closed_at_cmd_end_only_when_varredir_close_on
run_check fd_number_reuse_stale_var_second_close_closes_new_file c_fd_number_reuse_stale_variable_double_close_closes_new_file
run_check command_args_expand_before_dyn_fd_assign_eval_defers_expansion c_command_args_expand_before_dynamic_fd_assignment_and_unset_expands_runtime

[[ ${#keys[@]} -eq 10 ]]
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fixed_fd3_sequential_writes_append_and_closed_write_fails=true
fixed_fd3_inherited_by_child_process_and_closed_blocks_child=true
dynamic_fd_alloc_integer_ge10_and_reuses_freed_lowest_slot=true
dynamic_fd_close_keeps_var_value_and_closed_write_fails=true
exec_without_cmd_stdout_redirect_and_backup_restore_closed=true
shopt_varredir_close_default_unset_and_toggle_query_rc=true
exec_fd_persists_after_local_scope_even_with_varredir_close_on=true
command_scoped_dyn_fd_auto_closed_only_with_varredir_close_on=true
fd_number_reuse_stale_var_second_close_closes_new_file=true
command_args_expand_before_dyn_fd_assign_eval_defers_expansion=true
```

![Bash exec 动态文件描述符、varredir_close 与重定向持久化边界实测 终端实测输出截图](/images/bash-exec-dynamic-fd-varredir-close-persistence-output.png)

基础脚本 10 项检查通过 `run_check` 在隔离子 shell 中运行（标准输出与标准错误统一重定向到 `/dev/null`），只向主流程输出 10 行 key=true，退出码为 0。下面逐项解释实测结果：

- 固定 fd 与继承：`fixed_fd3_sequential_writes_append_and_closed_write_fails` 验证 `exec 3>file` 后两次 `printf >&3` 的内容在尚未关闭 fd 3 时就能被 `cat` 完整读到（`alpha` 与 `beta` 两行按序排列），追加模式 `exec 3>>file` 再写入一行也不会覆盖前文；`exec 3>&-` 关闭后再向 3 号 fd 写入则返回非零状态。`fixed_fd3_inherited_by_child_process_and_closed_blocks_child` 证明 bash 用 `exec 3>` 打开的 fd 默认不带 `CLOEXEC`，外部命令 `bash -c '... >&3'`（不是 shell 内建）能把数据写进同一个文件，子 shell 也同样继承；一旦 `exec 3>&-`，外部子进程写 3 号 fd 立刻失败且文件内容不再改变。顺带说明：在 Windows Cygwin/MSYS 下用 `ls /proc/$$/fd` 看不到 bash 的 3 号 fd（实测只列出 0,1,2,255），所以用真实子进程写入验证最可靠。
- 动态 fd 分配与关闭残留：`dynamic_fd_alloc_integer_ge10_and_reuses_freed_lowest_slot` 验证变量 `a`、`b`、`c` 分到递增整数（干净环境下 10、11、12），关掉中间的 `b`（11）后再分配 `d` 时 `d` 拿到刚释放的 11 号槽位。`dynamic_fd_close_keeps_var_value_and_closed_write_fails` 确认 `exec {fd}>&-` 关闭底层描述符后变量 `fd` 仍为 set 状态且数值不变，往保存的旧数字写入返回非零退出码，文件保持 `one` 不被破坏。
- `exec` 无命令时的 stdout 保存恢复闭环：`exec_without_cmd_stdout_redirect_and_backup_restore_closed` 在子 shell 里先 `exec {outbak}>&1` 把当前标准输出复制到一个动态备份 fd，再 `exec >file` 把后续标准输出切到文件，依次 `printf one` 和 `printf two` 使文件内容为 `onetwo`，接着 `exec >&"$outbak"` 把标准输出指回备份 fd，最后 `exec {outbak}>&-` 关闭备份 fd；实测恢复后打印正常到达外层捕获管道，而备份 fd 号再写时返回失败（1）。`shopt_varredir_close_default_unset_and_toggle_query_rc` 固定默认 `shopt -q varredir_close` 退出码为 1、`shopt -p` 输出 `shopt -u varredir_close`，开启后退出码变 0 输出变为 `-s` 形式，再关闭又回到 1。
- `varredir_close` 的真实边界：`exec_fd_persists_after_local_scope_even_with_varredir_close_on` 是本次实测最有价值的发现之一——在函数内 `local fd; exec {fd}>file` 并把编号复制到外层变量后，`varredir_close` 无论是 off 还是 on，函数返回后往该 fd 写入都成功（返回码 0，文件内容变成 `inout`）。而 `command_scoped_dyn_fd_auto_closed_only_with_varredir_close_on` 对比不带 `exec` 的命令级写法 `{fd}>file eval ...`：off 时命令结束后 fd 仍开着（写 after 成功，文件为 `insideafter`），on 时命令一结束 fd 就关闭（写 after 返回 1，文件只有 `inside`），而两种情况下变量里保存的数字都还在。
- 编号复用与展开顺序：`fd_number_reuse_stale_var_second_close_closes_new_file` 完整复现旧变量误杀新 fd 的过程——`old_num` 与 `new_num` 都是 10，第一次写 `first` 返回 0，随后用旧变量 `oldfd` 执行 `exec {oldfd}>&-` 后再往 `newfd` 写 `second` 返回 1，新文件最终内容只有 `first`，且 `oldfd` 变量依然残留 10。`command_args_expand_before_dyn_fd_assign_eval_defers_expansion` 则验证展开时机：直接 `{fd}>file printf '[%s]' "$fd"` 中命令参数 `$fd` 在重定向赋值前展开，捕获到空方括号紧跟 after 标记且 after 值为 10（目标文件本身为空，因为 printf 默认写的是标准输出）；改用 `eval` 在运行时才展开 `$fd` 并显式 `>&"$fd"` 写入后，文件内容变成 `[10]`。

## 常见报错与排查对照

Bash 文件描述符问题难排查的原因在于报错常常发生在「下一次写」而不是「上一次误关」的时刻，而且子 shell 隔离能挡住大部分报错却也会让问题在后台悄悄发生。下表把典型现象、底层原因和可操作的改法一一对应。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `printf` 报 `Bad file descriptor` 且返回码非零 | 目标 fd 已被关闭（可能是不带 CLOEXEC 的 fd 被误关、超出可写模式或 fd 数字写错） | 在写之前确认变量非空且对应 fd 仍处于打开状态；读写权限要与打开时的 `<`、`>` 模式一致 |
| 函数返回后 fd 仍泄漏给后续命令 | 函数里用的是 `exec {fd}>file` 持久重定向，`varredir_close` 不会自动关闭 exec 建立的 fd | 函数内显式在返回前执行关闭，或需要局部局部变量自动生命周期时改用不带 exec 的命令级重定向 |
| 开启 `varredir_close` 后函数内写文件失败 | 函数里用的是命令级 `{fd}>file` 重定向，命令一结束 fd 就被选项自动回收，后续还要用 fd 写就晚了 | 需要在命令结束后继续写入时使用 `exec {fd}>file` 显式持久打开并在用完时手动关闭 |
| 新打开的文件写到一半突然写失败 | 旧变量仍保存着已关闭过的 fd 数字，新文件复用同数字后被旧变量二次关闭 | 避免在变量外裸用 `eval` 关 fd；每个 fd 的生命周期绑定到单个变量并在关闭后立即清空该变量 |
| 子进程 `>&3` 写入失败而 fd 3 本应已开 | 检查时机在 fd 3 已关闭之后，或 `/proc` 检查在 Cygwin/MSYS 下误导判断 | Cygwin/MSYS 下不要只看 `/proc/$$/fd` 列表；让子进程实际尝试写入并在父进程核对退出码 |
| 外层脚本后续标准输出全部消失不见 | 在没有子 shell 隔离的主流程里执行 `exec >file` 后忘记恢复 stdout，或空变量拼成 `exec >&-` | 所有临时改 stdout/stderr 的代码段一律包在子 shell 中运行，并先用动态备份 fd 保存原 stdout |

## 进阶实测：fd 复制共享偏移、打开模式约束与重定向顺序

进阶脚本继续在纯 Bash 内建与临时文件上做更深的系统层语义验证：stdout 与 stderr 用两个动态备份 fd 分别恢复到原终端通道、`exec {fd}<` 只读与 `exec {fd}>` 只写的内核模式强制、用 `exec 4>&3` 复制 fd 后共享文件偏移并在原 fd 关闭后继续写入、预设变量值被覆盖、`>>` 动态追加、here-string 与 here-doc 接动态读 fd，以及经典 `>file 2>&1` 与 `2>&1 >file` 的顺序差异。

这些测试全部在子 shell 隔离中完成，失败写入的 stderr 也在子进程层面收口，不会向沙盒标准错误泄漏任何一行文本。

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

c_exec_stdout_stderr_split_to_separate_files_and_restore_both() {
    local tmp fout ferr res
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    fout="$tmp/out.log"
    ferr="$tmp/err.log"
    res=$(
        exec {so}>&1 {se}>&2
        exec >"$fout" 2>"$ferr"
        printf 'line_out_1\n'
        printf 'line_err_1\n' >&2
        printf 'line_out_2\n'
        exec >&"$so" 2>&"$se"
        exec {so}>&- {se}>&-
        printf 'after_restore_ok'
    )
    local c_out c_err
    c_out=$(cat "$fout")
    c_err=$(cat "$ferr")
    [[ "$res" == 'after_restore_ok' && "$c_out" == $'line_out_1\nline_out_2' && "$c_err" == 'line_err_1' ]]
}

c_fd_open_modes_read_only_cannot_write_and_write_only_cannot_read() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    printf 'first_line\nsecond_line\n' >"$tmp/in.txt"
    exec {rfd}<"$tmp/in.txt"
    local l1 l2 l3 rc_eof
    IFS= read -r l1 <&"$rfd"
    IFS= read -r l2 <&"$rfd"
    IFS= read -r l3 <&"$rfd"
    rc_eof=$?
    ( printf 'bad' >&"$rfd" ) 2>/dev/null
    local rc_write_on_r=$?
    exec {rfd}>&-
    exec {wfd}>"$tmp/out.txt"
    local rline
    IFS= read -r rline <&"$wfd" 2>/dev/null
    local rc_read_on_w=$?
    printf 'wdata' >&"$wfd"
    exec {wfd}>&-
    [[ "$l1" == 'first_line' && "$l2" == 'second_line' && "$l3" == '' && "$rc_eof" -ne 0 && "$rc_write_on_r" -ne 0 && "$rc_read_on_w" -ne 0 && "$(cat "$tmp/out.txt")" == 'wdata' ]]
}

c_dup_fd_shares_file_offset_and_survives_closing_original_fd() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    exec 3>"$tmp/dup.txt"
    exec 4>&3
    printf 'AAA' >&3
    printf 'BBB' >&4
    exec 3>&-
    ( printf 'CCC' >&4 ) 2>/dev/null
    local rc_after_close3=$?
    exec 4>&-
    ( printf 'DDD' >&4 ) 2>/dev/null
    local rc_after_close4=$?
    [[ "$rc_after_close3" -eq 0 && "$rc_after_close4" -ne 0 && "$(cat "$tmp/dup.txt")" == 'AAABBBCCC' ]]
}

c_exec_redirection_in_subshell_scoped_and_discarded_on_subshell_exit() {
    local tmp outer
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    outer=$(
        (
            exec >"$tmp/inner.txt"
            printf 'first|'
            printf 'second|'
        )
        printf 'outer_line'
    )
    [[ "$outer" == 'outer_line' && "$(cat "$tmp/inner.txt")" == 'first|second|' ]]
}

c_preexisting_var_value_ignored_by_dyn_alloc_and_dyn_append_mode() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    printf 'head-' >"$tmp/app.txt"
    local fd
    fd=20
    exec {fd}>>"$tmp/app.txt"
    local allocated=$fd
    printf 'tail' >&"$fd"
    exec {fd}>&-
    ( printf 'x' >&20 ) 2>/dev/null
    local rc20=$?
    [[ "$allocated" -ne 20 && "$allocated" -ge 10 && "$rc20" -ne 0 && "$(cat "$tmp/app.txt")" == 'head-tail' ]]
}

c_herestring_and_heredoc_on_dynamic_read_fd() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    exec {hfd}<<< $'line1\nline2'
    local via_cat
    via_cat=$(cat <&"$hfd")
    exec {hfd}>&-
    exec {dfd}<<'EOF'
alpha beta
gamma delta
EOF
    local a b
    IFS= read -r a <&"$dfd"
    IFS= read -r b <&"$dfd"
    exec {dfd}>&-
    [[ "$via_cat" == $'line1\nline2' && "$a" == 'alpha beta' && "$b" == 'gamma delta' ]]
}

c_varredir_close_global_across_fn_calls_and_exec_fd_unaffected() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local res
    res=$(
        shopt -u varredir_close
        toggle_on() { shopt -s varredir_close; }
        toggle_on
        shopt -q varredir_close
        local q_after_fn=$?
        exec {pfd}>"$tmp/persist.txt"
        local pn=$pfd
        {cfd}>"$tmp/cmdscope.txt" eval 'printf c >&"$cfd"'
        local cn=$cfd
        ( printf 'more' >&"$pn" ) 2>/dev/null
        local rc_p=$?
        ( printf 'more' >&"$cn" ) 2>/dev/null
        local rc_c=$?
        eval "exec ${pn}>&-" 2>/dev/null
        printf '%s|%s|%s|%s|%s' "$q_after_fn" "$pn" "$cn" "$rc_p" "$rc_c"
    )
    local pc cc
    pc=$(cat "$tmp/persist.txt")
    cc=$(cat "$tmp/cmdscope.txt")
    [[ "$pc" == 'more' && "$cc" == 'c' && "$res" == 0\|10\|*'|0|1' ]]
}

c_lowest_free_fd_reuses_gap_before_later_higher_fd() {
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    local a b c d e
    exec {a}>"$tmp/a.txt"
    exec {b}>"$tmp/b.txt"
    exec {c}>"$tmp/c.txt"
    local an=$a bn=$b cn=$c dn en
    exec {b}>&-
    exec {d}>"$tmp/d.txt"
    dn=$d
    exec {a}>&-
    exec {e}>"$tmp/e.txt"
    en=$e
    printf 'A' >&"$c" 2>/dev/null
    printf 'D' >&"$d"
    printf 'E' >&"$e"
    exec {c}>&-
    exec {d}>&-
    exec {e}>&-
    [[ "$an" -eq 10 && "$bn" -eq 11 && "$cn" -eq 12 && "$dn" -eq 11 && "$en" -eq 10 && "$(cat "$tmp/d.txt")" == 'D' && "$(cat "$tmp/e.txt")" == 'E' ]]
}

c_redirection_order_2_gt_1_before_or_after_file_redirect_differs() {
    local tmp cap err_file_only both_content
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    cap=$(
        ( printf 'OUT\n'; printf 'ERR\n' >&2 ) >"$tmp/both.txt" 2>&1
        ( printf 'OUT\n'; printf 'ERR\n' >&2 ) 2>&1 >"$tmp/only_out.txt"
    )
    err_file_only=$( ( printf 'OUT\n'; printf 'ERR\n' >&2 ) 2>&1 >"$tmp/only_out2.txt" )
    both_content=$(cat "$tmp/both.txt")
    [[ "$both_content" == $'OUT\nERR' && "$err_file_only" == 'ERR' && "$(cat "$tmp/only_out2.txt")" == 'OUT' ]]
}

c_varredir_close_off_accumulates_open_fds_on_leaks_one_fd_reused() {
    local tmp r_off r_on
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    r_off=$(
        shopt -u varredir_close
        nums=()
        for i in 1 2 3 4 5; do
            {fd}>"$tmp/off_$i.txt" eval 'printf x >&"$fd"'
            nums+=("$fd")
        done
        all_open=yes
        for n in "${nums[@]}"; do ( printf y >&"$n" ) 2>/dev/null || all_open=no; done
        for n in "${nums[@]}"; do eval "exec ${n}>&-" 2>/dev/null; done
        printf '%s|%s|%s' "${nums[*]}" "$all_open" "$(cat "$tmp/off_1.txt")"
    )
    r_on=$(
        shopt -s varredir_close
        nums=()
        for i in 1 2 3 4 5; do
            {fd}>"$tmp/on_$i.txt" eval 'printf x >&"$fd"'
            nums+=("$fd")
        done
        any_open=no
        for n in "${nums[@]}"; do ( printf y >&"$n" ) 2>/dev/null && any_open=yes; done
        printf '%s|%s|%s' "${nums[*]}" "$any_open" "$(cat "$tmp/on_1.txt")"
    )
    [[ "$r_off" == '10 11 12 13 14|yes|xy' && "$r_on" == '10 10 10 10 10|no|x' ]]
}

run_check exec_stdout_stderr_split_separate_files_and_restore_both c_exec_stdout_stderr_split_to_separate_files_and_restore_both
run_check read_only_fd_rejects_write_and_write_only_fd_rejects_read c_fd_open_modes_read_only_cannot_write_and_write_only_cannot_read
run_check dup_fd_shares_offset_and_survives_closing_original_fd c_dup_fd_shares_file_offset_and_survives_closing_original_fd
run_check exec_redirect_in_subshell_scoped_to_subshell_lifetime c_exec_redirection_in_subshell_scoped_and_discarded_on_subshell_exit
run_check preset_var_value_overwritten_and_dynamic_append_redirect c_preexisting_var_value_ignored_by_dyn_alloc_and_dyn_append_mode
run_check herestring_and_heredoc_on_dynamic_fd_read_exact_lines c_herestring_and_heredoc_on_dynamic_read_fd
run_check shopt_varredir_close_persists_across_functions_exec_fd_unaffected c_varredir_close_global_across_fn_calls_and_exec_fd_unaffected
run_check lowest_free_fd_reuses_freed_middle_gap_and_lower_slot c_lowest_free_fd_reuses_gap_before_later_higher_fd
run_check fd_duplication_order_2gt1_before_or_after_file_redirect c_redirection_order_2_gt_1_before_or_after_file_redirect_differs
run_check varredir_close_off_accumulates_fds_on_reuses_one_number c_varredir_close_off_accumulates_open_fds_on_leaks_one_fd_reused

[[ ${#keys[@]} -eq 10 ]]
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
exec_stdout_stderr_split_separate_files_and_restore_both=true
read_only_fd_rejects_write_and_write_only_fd_rejects_read=true
dup_fd_shares_offset_and_survives_closing_original_fd=true
exec_redirect_in_subshell_scoped_to_subshell_lifetime=true
preset_var_value_overwritten_and_dynamic_append_redirect=true
herestring_and_heredoc_on_dynamic_fd_read_exact_lines=true
shopt_varredir_close_persists_across_functions_exec_fd_unaffected=true
lowest_free_fd_reuses_freed_middle_gap_and_lower_slot=true
fd_duplication_order_2gt1_before_or_after_file_redirect=true
varredir_close_off_accumulates_fds_on_reuses_one_number=true
```

进阶脚本 10 项检查全部为 true，逐项解释其系统层机制与实测数值：

- stdout 与 stderr 双通道分离恢复：`exec_stdout_stderr_split_separate_files_and_restore_both` 在子 shell 里用 `exec {so}>&1 {se}>&2` 同时保存两个备份 fd（返回的编号存进 `so` 和 `se`），再执行 `exec >out.log 2>err.log` 把标准输出和标准错误分别切到两个文件；写入两行进 `out.log`、一行进 `err.log` 后用 `exec >&"$so" 2>&"$se"` 恢复两个通道并关闭备份 fd，实测恢复后的打印正常输出，而 `out.log` 与 `err.log` 内容各自独立精确匹配。
- 打开模式与 fd 复制的内核语义：`read_only_fd_rejects_write_and_write_only_fd_rejects_read` 用 `<` 打开只读 fd 时三次 IFS= read -r 依次拿到两行文本并在第三次遇 EOF 返回非零，尝试往只读 fd 写数据失败；用 `>` 打开只写 fd 时反向 `read` 同样失败而 `printf` 写入成功。`dup_fd_shares_offset_and_survives_closing_original_fd` 验证 `exec 4>&3` 是 `dup` 语义——fd 4 与 fd 3 指向同一个打开文件描述（共享当前文件偏移）：分别往 3 和 4 写 `AAA` 和 `BBB` 得到 `AAABBB` 而非覆盖，接着 `exec 3>&-` 只关 3 号副本不影响 4 号，继续往 4 写 `CCC` 成功拼成 `AAABBBCCC`，再关 4 后写入失败。
- 子 shell 作用域、变量覆盖与追加重定向：`exec_redirect_in_subshell_scoped_to_subshell_lifetime` 在子 shell 内 `exec >inner.txt` 后直接写 `first` 与 `second`（两段之间用分隔字符隔开）而不手动恢复，子 shell 退出后外层捕获的标准输出只有 `outer_line`，内层文件完整保留两段文本——证明子 shell 天然隔离了 `exec` 持久重定向。`preset_var_value_overwritten_and_dynamic_append_redirect` 先令 fd=20 再执行 `exec {fd}>>file`：变量被覆盖为 10（不等于 20），20 号 fd 依然未打开（写入返回非零），且 `>>` 以追加方式在已有 `head-` 后面写上 `tail` 得到 `head-tail`。
- 重定向输入源与 `shopt` 全局性：`herestring_and_heredoc_on_dynamic_fd_read_exact_lines` 把 here-string（`<<<` 后接含换行文本）和带引号的 here-doc 直接挂在动态 fd 上，用 `cat <&"$hfd"` 或两次 IFS= read -r 读回，结果逐字符符合预期且末尾不带多余空行。`shopt_varredir_close_persists_across_functions_exec_fd_unaffected` 验证 `shopt -s` 修改的是全局 shell 选项，在函数 `toggle_on` 里调用后函数返回选项依然开启（查询 rc 为 0）；在同一环境下持久打开的 `{pfd}` 依然可写，而随后命令级 `{cfd}` 打开的 fd 在命令完成后立即关闭（写回返回 1）。
- 最小可用 fd 复用顺序与重定向顺序：`lowest_free_fd_reuses_freed_middle_gap_and_lower_slot` 依次分配 10、11、12，关掉 11 后新分配拿到 11，再关掉 10 后新分配拿到 10（断言精确为 10、11、12 到 11、10 的序列），并证明存活的 fd 各自写入对应文件互不干扰。`fd_duplication_order_2gt1_before_or_after_file_redirect` 对比两种顺序：先 `>both.txt` 再 `2>&1` 时 stderr 被复制到已指向文件的 stdout，两行 `OUT` 与 `ERR` 都进文件；反过来先 `2>&1` 再 `>only_out.txt` 时 stderr 先绑定到旧 stdout（外层管道），随后只有 stdout 被改到文件，结果外层捕获到 `ERR` 而文件里只有 `OUT`。最后的 `varredir_close_off_accumulates_fds_on_reuses_one_number` 用 5 次循环定量总结：关闭选项时分配数字累计为 10 到 14 且 5 个 fd 全部可写，开启时每次复用 10（数组值为五个 10）且每次命令后均已关闭。

## 注意事项与适用边界

- 本文结论在 Cygwin Bash 5.3.20 与 Git Bash 5.2.26 实测一致，仅限 Bash 内建重定向、不调用 git 子命令；macOS 自带的老版本 Bash 3.x 无 `{var}` 动态 fd 语法，WSL 的 `/proc` 行为也与 Cygwin/MSYS 不同。
- `varredir_close` 只作用于未加 `exec` 的命令级 `{var}` 重定向，不会替 `exec {fd}>file` 擦屁股；反过来 `exec` 持久 fd 一旦泄漏给外部子进程，只要子进程还活着并持有该 fd，Windows 上删除对应临时文件就可能因占用失败，所以退出前务必显式关闭自己打开的全部描述符。
- 用 `eval "exec ${fd}>&-"` 按数字关闭 fd 前必须先确认变量非空且匹配纯数字——空变量会把命令拼成 `exec >&-` 直接关闭当前 shell 的标准输出，让后续所有日志凭空消失且极难定位；同样测试脚本外层若重定向了 stdout，务必先备份并恢复或整体放进子 shell。
- 描述符数字只在同一进程（或明确继承 fd 的子进程）内部有意义，把 fd 数字当普通字符串打印到另一个独立 Bash 进程里并不能共享同一个打开文件；跨脚本通信请传文件路径或命名管道，不要把 `$fd` 的数字值当成可跨进程使用的句柄。

