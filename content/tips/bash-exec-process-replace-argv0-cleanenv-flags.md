---
title: Bash exec 进程替换：-a、-c、-l 标志与退出陷阱
slug: bash-exec-process-replace-argv0-cleanenv-flags
summary: 子脚本隔离实测 Bash exec 进程替换、三个专属标志、退出码与 execfail 开关行为。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-11'
publishedAt: '2026-08-11'
tags:
- bash
- shell
- exec
- process
- linux
---

通过隔离子脚本实测 Bash 内建 exec 携带命令时的进程替换语义，讲清三个专属选项 -a、-c、-l、失败退出码 127 与 126 的区别以及 execfail 开关的隐藏副作用。

写容器入口脚本、服务启动包装器或 CI 发布流水线时，exec 几乎是一个「写上就完事」的内建命令：大家习惯在脚本最后一行写 exec 加启动命令，以为只是少 fork 一个子进程。但只要你在 exec 前后加上 EXIT trap、环境变量或错误处理，它的行为就会和普通子命令执行拉开巨大差距。exec 带着命令执行时，当前 shell 的执行流就此终结：后续写在脚本里的语句一行都不会再跑，当前 shell 的 EXIT trap 也不会执行，最终进程退出码直接就是目标程序的退出码。

三个常被忽略的专属标志进一步改变目标程序的启动环境。-a 用来定制传给新程序的参数向量第 0 项（argv[0]），改的是进程显示名而不是实际加载的二进制路径；-c 在启动目标时把父 shell 导出的环境表清空（连命令前面的临时环境赋值也一并抹掉）；-l 让新启动的 bash 以登录 shell 模式运行。而 exec 一旦失败，默认非交互脚本会直接以 127（找不到命令）或 126（找到但不能执行）退出，报错文本格式和普通命令找不到并不相同。如果环境里打开了 shopt 的 execfail 选项，失败后的 shell 居然会继续往下执行后续语句，最后的成功收尾命令还会把退出码覆盖成 0。

本篇所有测试都在 Windows 上的两个 Bash 实现里反复核对过：runner 使用的 Cygwin 系 Bash 5.3.20，以及主进程流水线执行核心代码使用的 Git Bash 5.2.26（MSYS）。基础脚本、进阶脚本和正文核心代码在两端各连续运行多轮，均满足退出码为 0、标准错误完全为空、标准输出逐字节一致。安全纪律只有一条铁律：绝不把运行测试的外层脚本自己用 exec 替换掉，所有 exec 调用一律写进临时目录里独立的子 .sh 文件，由外层通过当前 bash 可执行文件路径启动子进程去跑，并重定向捕获其标准输出与标准错误。

## 操作与核心参数

下面这段核心代码自包含地演示六个最关键的行为切片：先建独立临时目录并挂 EXIT trap 负责结束后清理，然后用单行的 printf 把每个测试子脚本写进临时目录，统一通过当前 bash 路径变量 BASH 启动并隔离捕获标准错误。

六组检查依次覆盖 exec 替换内建 printf 后脚本后续行消失、PID 保持不变与 -a 定制 argv[0]、-c 清空导出环境、EXIT trap 在 exec 后被跳过而 trap 日志文件不生成、开启 execfail 后失败状态 127 被后续语句掩盖为最终退出码 0，以及 exec 目录目标返回 126 且报错含目录不可执行文本。全部通过后打印六行固定英文标签。

```bash
#!/usr/bin/env bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir" 2>/dev/null; rm -rf "$tmp" 2>/dev/null' EXIT
cd "$tmp" || exit 1

printf '%s\n' 'printf "BEFORE\n"' 'exec printf "VIA_EXEC\n"' 'printf "AFTER_UNREACHABLE\n"' > c_flow.sh
o_flow="$("$BASH" c_flow.sh 2>e_flow)"; rc_flow=$?
[[ "$o_flow" == $'BEFORE\nVIA_EXEC' && "$rc_flow" -eq 0 && ! -s e_flow ]] || { printf 'flow failed\n' >&2; exit 1; }

printf '%s\n' 'export ORIG_PID_CHECK=$$' 'exec -a "CORE_TAG" "$BASH" -c '\''[[ "$$" == "$ORIG_PID_CHECK" ]] && printf "pid_ok arg0=%s\n" "$0"'\''' > c_pid.sh
o_pid="$("$BASH" c_pid.sh 2>e_pid)"; rc_pid=$?
[[ "$o_pid" == 'pid_ok arg0=CORE_TAG' && "$rc_pid" -eq 0 && ! -s e_pid ]] || { printf 'pid failed\n' >&2; exit 1; }

printf '%s\n' 'export KEEP_ME=yes' 'exec -c "$BASH" -c '\''printf "clean=%s\n" "${KEEP_ME-unset}"'\''' > c_envc.sh
o_envc="$("$BASH" c_envc.sh 2>e_envc)"; rc_envc=$?
[[ "$o_envc" == 'clean=unset' && "$rc_envc" -eq 0 && ! -s e_envc ]] || { printf 'envc failed\n' >&2; exit 1; }

printf '%s\n' 'trap "printf trap_ran >> t_log" EXIT' 'exec "$BASH" -c "exit 0"' > c_trap.sh
"$BASH" c_trap.sh >o_trap 2>e_trap; rc_trap=$?
[[ ! -s t_log && "$rc_trap" -eq 0 && ! -s e_trap ]] || { printf 'trap failed\n' >&2; exit 1; }

printf '%s\n' 'shopt -s execfail' 'exec no_such_core_cmd_zz 2>e_inner' 'printf "after_exec_rc=%s\n" "$?"' > c_ef.sh
o_ef="$("$BASH" c_ef.sh 2>e_ef)"; rc_ef=$?
[[ "$o_ef" == 'after_exec_rc=127' && "$rc_ef" -eq 0 && ! -s e_ef ]] || { printf 'execfail failed\n' >&2; exit 1; }

printf '%s\n' 'exec .' > c_dir.sh
"$BASH" c_dir.sh >o_dir 2>e_dir; rc_dir=$?
[[ "$rc_dir" -eq 126 && ! -s o_dir && "$(<e_dir)" == *'cannot execute: Is a directory'* ]] || { printf 'dir failed\n' >&2; exit 1; }

printf 'flow_after_exec_absent: ok\n'
printf 'pid_kept_and_argv0_custom: ok\n'
printf 'dash_c_cleared_env: ok\n'
printf 'exit_trap_skipped_by_exec: ok\n'
printf 'execfail_rc127_final_rc0: ok\n'
printf 'exec_dir_target_rc126: ok\n'
```

| 本机双端实测行为 | 作用与参数要求 | 本机双端实测行为 |
|---|---|---|
| `exec` 带命令的进程替换 | 语法为 `exec [选项] 命令 [参数...]`，在当前 shell 进程上下文中直接启动目标命令。 | 命令执行后当前脚本不再往下走；目标退出码直接成为外层等待到的进程退出码。 |
| `exec -a name` 定制参数零 | `-a` 后必须紧跟一个字符串作为新进程的 `argv[0]`，随后才是可执行程序路径。 | 实测内层 bash 的 `$0` 精确等于自定义字符串；不加 `-a` 时 `$0` 含可执行文件名 bash。 |
| `exec -c` 清空初始环境 | 开关选项，启动目标程序时不继承当前 shell 导出到环境表里的变量。 | 自定义导出变量在内层读为未设置；普通 exec 则原样继承；命令前缀临时赋值也被清掉。 |
| `exec -l` 登录方式启动 | 开关选项，在传给目标的 `argv[0]` 开头加 `-` 前缀使 bash 进入登录 shell 模式。 | 内层 `shopt -q login_shell` 返回开，等价于给目标 bash 直接传 `-l` 参数；普通 exec 为关。 |
| `exec --` 选项结束标记 | `--` 告诉 exec 内建选项解析到此为止，后面的参数一律视为要执行的命令及其参数。 | 实测 `exec --` 启动当前 bash 执行短命令正常返回，适合命令名可能以短横线开头的场景。 |
| `shopt -s execfail` 开关 | 开启后非交互 shell 遇到 exec 失败时**不退出当前 shell**，继续执行后面的脚本行。 | 失败后下一行立即读 `$?` 仍是 127，但若后续命令成功执行，脚本最终退出码会变成 0。 |
| `shopt -q execfail` 查询 | 静默查询 execfail 开关状态：开启返回 0，关闭返回非零状态码 1。 | 默认状态下本机与两端 bash 实测均为关闭；脚本里可显式 `shopt -u execfail` 确保默认行为。 |
| `exec` 不带命令时的重定向边界说明 | 当 exec 后面不跟任何命令而只跟重定向时，含义是修改当前 shell 自身的重定向。 | 属于文件描述符持久化重定向专题范畴，本篇不展开测试；这里专注带命令的进程替换。 |

## 容器入口与服务包装脚本中的 exec 选型

你在维护一个微服务的容器启动脚本，职责是启动前校验配置文件存在、设置几个环境变量、创建一个运行锁文件或临时工作目录，然后启动真正的 Java 或 Go 业务进程。运维反馈两个现象：一是容器平台发出停止信号后业务进程经常没能优雅退出，最后总是被平台超时强杀；二是有一次启动脚本里业务二进制路径写错，容器平台却显示任务正常退出。检查脚本后发现，第一版脚本最后一行是直接写二进制路径没用 exec，锁文件清理靠 shell 的 EXIT trap；有人改成 exec 后，锁文件又开始残留在临时目录里导致下次启动报已有实例在运行。

把本篇实测机制对进去，两个现象的原因一目了然。没加 exec 时，外层 bash 进程自己占着被平台监管的主 PID，业务进程是它的子进程，停止信号发给外层 bash 后如果脚本没做信号转发，业务进程根本收不到停止通知；加上 exec 后，业务进程直接接管当前进程的 PID 继续运行（我们实测替换前后 PID 数值完全一致），信号就能直接送达业务进程本身，退出码也是业务程序自己的退出码。但 exec 的代价同样明确：bash 的进程映像被替换后，EXIT trap 定义已经随旧程序内存一起消失，之后新程序退出时没有任何 bash 代码来执行 trap——所以 EXIT trap 日志文件在我们的实测里根本没被创建。

工程上正确的做法是二选一，不要在同一个脚本里混着要两种好处。如果业务程序自身能管理锁文件与临时目录，或者外层有 systemd、Kubernetes 这类 supervisor 负责回收，那就保留 exec 拿信号直达与退出码透传，同时把环境准备好再 exec（比如需要干净环境时用 -c 并显式传必要变量，或先用 unset 清理敏感变量）。如果确实依赖 shell 的 EXIT trap 清理锁文件，就不要 exec，改用普通子进程运行目标并保存退出码再退出，牺牲信号直达换取确定性清理；另外务必检查部署环境里有没有误开 execfail，否则 exec 失败还继续跑后面的健康检查上报步骤，会把故障伪装成成功。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir" 2>/dev/null; rm -rf "$tmp" 2>/dev/null' EXIT
cd "$tmp" || exit 1

results=()
add_res() { results+=("$1=$2"); }

cat > c_exec.sh <<'BSH_EOF'
printf 'BEFORE_EXEC\n'
exec printf 'EXEC_BUILTIN_OUT\n'
printf 'AFTER_EXEC_UNREACHABLE\n'
BSH_EOF
o_exec="$("$BASH" c_exec.sh 2>e_exec)"; rc_exec=$?
[[ "$o_exec" == $'BEFORE_EXEC\nEXEC_BUILTIN_OUT' && "$rc_exec" -eq 0 && ! -s e_exec ]] && v=true || v=false
add_res exec_builtin_stops_script "$v"

cat > c_noexec.sh <<'BSH_EOF'
printf 'BEFORE_SUB\n'
printf 'SUB_PRINTF_OK\n'
printf 'AFTER_SUB_CONTINUES\n'
BSH_EOF
o_noexec="$("$BASH" c_noexec.sh 2>e_noexec)"; rc_noexec=$?
[[ "$o_noexec" == $'BEFORE_SUB\nSUB_PRINTF_OK\nAFTER_SUB_CONTINUES' && "$rc_noexec" -eq 0 && ! -s e_noexec ]] && v=true || v=false
add_res no_exec_control_continues "$v"

cat > c_pid.sh <<'BSH_EOF'
export ORIG_PID_FOR_CHECK=$$
exec "$BASH" -c 'if [[ "$$" == "$ORIG_PID_FOR_CHECK" ]]; then printf "PID_PRESERVED=true\n"; else printf "PID_PRESERVED=false\n"; fi'
BSH_EOF
o_pid="$("$BASH" c_pid.sh 2>e_pid)"; rc_pid=$?
[[ "$o_pid" == 'PID_PRESERVED=true' && "$rc_pid" -eq 0 && ! -s e_pid ]] && v=true || v=false
add_res exec_preserves_pid "$v"

cat > c_argva.sh <<'BSH_EOF'
exec -a 'MY_ARGV0_TAG' "$BASH" -c 'printf "ARGV0_VAL=%s\n" "$0"'
BSH_EOF
cat > c_noav.sh <<'BSH_EOF'
exec "$BASH" -c 'if [[ "$0" == *bash* ]]; then printf "DEFAULT_ARGV0_HAS_BASH=true\n"; else printf "DEFAULT_ARGV0_HAS_BASH=false\n"; fi'
BSH_EOF
o_av="$("$BASH" c_argva.sh 2>e_av)"; rc_av=$?
o_noav="$("$BASH" c_noav.sh 2>e_noav)"; rc_noav=$?
[[ "$o_av" == 'ARGV0_VAL=MY_ARGV0_TAG' && "$rc_av" -eq 0 && ! -s e_av ]] && [[ "$o_noav" == 'DEFAULT_ARGV0_HAS_BASH=true' && "$rc_noav" -eq 0 && ! -s e_noav ]] && v=true || v=false
add_res exec_dash_a_sets_argv0 "$v"

cat > c_envc.sh <<'BSH_EOF'
export MY_EXPORT_TAG='VISIBLE_INHERIT'
exec -c "$BASH" -c 'printf "CLEAN_ENV_TAG=%s\n" "${MY_EXPORT_TAG-unset}"'
BSH_EOF
cat > c_envkeep.sh <<'BSH_EOF'
export MY_EXPORT_TAG='VISIBLE_INHERIT'
exec "$BASH" -c 'printf "KEEP_ENV_TAG=%s\n" "${MY_EXPORT_TAG-unset}"'
BSH_EOF
o_envc="$("$BASH" c_envc.sh 2>e_envc)"; rc_envc=$?
o_envk="$("$BASH" c_envkeep.sh 2>e_envk)"; rc_envk=$?
[[ "$o_envc" == 'CLEAN_ENV_TAG=unset' && "$rc_envc" -eq 0 && ! -s e_envc ]] && [[ "$o_envk" == 'KEEP_ENV_TAG=VISIBLE_INHERIT' && "$rc_envk" -eq 0 && ! -s e_envk ]] && v=true || v=false
add_res exec_dash_c_clears_env "$v"

cat > c_login_l.sh <<'BSH_EOF'
exec -l "$BASH" -c 'if shopt -q login_shell; then printf "LOGIN_SHOPT=on\n"; else printf "LOGIN_SHOPT=off\n"; fi'
BSH_EOF
cat > c_login_plain.sh <<'BSH_EOF'
exec "$BASH" -c 'if shopt -q login_shell; then printf "LOGIN_SHOPT=on\n"; else printf "LOGIN_SHOPT=off\n"; fi'
BSH_EOF
cat > c_login_arg.sh <<'BSH_EOF'
exec "$BASH" -l -c 'if shopt -q login_shell; then printf "LOGIN_SHOPT=on\n"; else printf "LOGIN_SHOPT=off\n"; fi'
BSH_EOF
o_ll="$("$BASH" c_login_l.sh 2>e_ll)"
o_lp="$("$BASH" c_login_plain.sh 2>e_lp)"
o_la="$("$BASH" c_login_arg.sh 2>e_la)"
[[ "$o_ll" == 'LOGIN_SHOPT=on' && "$o_la" == 'LOGIN_SHOPT=on' && "$o_lp" == 'LOGIN_SHOPT=off' && ! -s e_ll && ! -s e_lp && ! -s e_la ]] && v=true || v=false
add_res exec_dash_l_login_shell "$v"

cat > c_exit42.sh <<'BSH_EOF'
exec "$BASH" -c 'exit 42'
BSH_EOF
"$BASH" c_exit42.sh >o_42 2>e_42; rc_42=$?
[[ "$rc_42" -eq 42 && ! -s o_42 && ! -s e_42 ]] && v=true || v=false
add_res exec_exit_code_42 "$v"

cat > c_trap_exec.sh <<'BSH_EOF'
trap 'printf "EXIT_TRAP_RAN\n" >> trap_out.txt' EXIT
exec "$BASH" -c 'exit 0'
BSH_EOF
cat > c_trap_norm.sh <<'BSH_EOF'
trap 'printf "EXIT_TRAP_RAN\n" >> trap_norm_out.txt' EXIT
exit 0
BSH_EOF
"$BASH" c_trap_exec.sh >o_te 2>e_te; rc_te=$?
"$BASH" c_trap_norm.sh >o_tn 2>e_tn; rc_tn=$?
trap_absent=0; [[ ! -s trap_out.txt ]] && trap_absent=1
trap_present=0; [[ -s trap_norm_out.txt ]] && trap_present=1
[[ "$trap_absent" -eq 1 && "$trap_present" -eq 1 && "$rc_te" -eq 0 && "$rc_tn" -eq 0 && ! -s e_te && ! -s e_tn ]] && v=true || v=false
add_res exec_skips_exit_trap "$v"

cat > c_nf.sh <<'BSH_EOF'
printf 'BEFORE_NF\n'
exec nonexistent_cmd_zz_888777
printf 'AFTER_NF_UNREACHABLE\n'
BSH_EOF
"$BASH" c_nf.sh >o_nf 2>e_nf; rc_nf=$?
o_nf="$(<o_nf)"; e_nf="$(<e_nf)"
[[ "$rc_nf" -eq 127 && "$o_nf" == 'BEFORE_NF' ]] && [[ "$e_nf" == *'exec: nonexistent_cmd_zz_888777: not found'* && "$e_nf" != *'command not found'* ]] && v=true || v=false
add_res exec_not_found_127_text "$v"

cat > c_dir_target.sh <<'BSH_EOF'
exec .
printf 'AFTER_DIR_EXEC\n'
BSH_EOF
"$BASH" c_dir_target.sh >o_dt 2>e_dt; rc_dt=$?
o_dt="$(<o_dt)"; e_dt="$(<e_dt)"
[[ "$rc_dt" -eq 126 && -z "$o_dt" ]] && [[ "$e_dt" == *'exec: .: cannot execute: Is a directory'* ]] && v=true || v=false
add_res exec_dir_target_126_text "$v"

all_ok=1
for entry in "${results[@]}"; do
    if [[ "$entry" != *=true ]]; then
        printf 'FAILED %s\n' "$entry" >&2
        all_ok=0
    fi
done
if [[ "$all_ok" -ne 1 || "${#results[@]}" -ne 10 ]]; then
    exit 1
fi
printf '%s\n' "${results[@]}"
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exec_builtin_stops_script=true
no_exec_control_continues=true
exec_preserves_pid=true
exec_dash_a_sets_argv0=true
exec_dash_c_clears_env=true
exec_dash_l_login_shell=true
exec_exit_code_42=true
exec_skips_exit_trap=true
exec_not_found_127_text=true
exec_dir_target_126_text=true
```

![Bash exec 进程替换：-a、-c、-l 标志与退出陷阱 终端实测输出截图](/images/bash-exec-process-replace-argv0-cleanenv-flags-output.png)

基础脚本十项检查全部在独立子脚本里执行，外层 shell 自身从不执行 exec，因此外层能稳定收集每一项子进程的退出码和输出文件。先看 `exec_builtin_stops_script=true` 与 `no_exec_control_continues=true` 这组正反对照。第一组的子脚本写三行：先打印 `BEFORE_EXEC`，再执行 `exec printf` 打印一行内置输出文本，最后写一行本不应出现的 `AFTER` 标记；结果子进程退出码为 0、stderr 为空文件，stdout 精确只有两行（换行分隔、末尾无多余空行）`BEFORE_EXEC` 与 `EXEC_BUILTIN_OUT`，第三行完全没执行。这里特意选的是 `printf` 这个 **Bash 内建命令**——连内建命令加在 exec 后面都不会把控制权交还给后续脚本循环，足见 exec 终结当前执行流的语义不是「外部程序专属」。对照组不加 exec 连续打印三行普通语句，stdout 精确是完整的三行文本，证明普通子命令执行完控制权一定交回 shell。

`exec_preserves_pid=true` 验证了进程号不变这一核心性质。子脚本先把自己的进程号导出到环境变量 `ORIG_PID_FOR_CHECK` 里，然后执行 exec 启动新的当前 bash 进程去比较内层新进程的 `$$` 与该环境变量；内层打印出的结果精确是 「PID_PRESERVED=true」，且 stderr 为空。这说明新程序接手了原 shell 的进程号而不是分配新 PID——在类 Unix 系统上这就是 exec 系统调用在原进程内原地替换映像的表现，在 Windows 的 Cygwin/MSYS Bash 运行时下同样呈现出替换前后进程号不变的精确可观测结果。用环境变量传原 PID 也避免了在引号字符串里硬拼数字导致的转义错误，写类似探针时可以直接复用这个技巧。

`exec_exit_code_42=true` 与退出码透传相关：子脚本内容只有一行 exec 启动当前 bash 并让它立即 `exit 42`，外层等待到的子进程退出码精确就是 **42**，且 stdout 与 stderr 文件都是 0 字节。因为原 shell 已经不存在了，不存在 bash 再把自己的状态码加一层包装的问题，外层 supervisor 或 CI 调度器看到的就是目标程序本身的退出码。

两个选项检查 `exec_dash_a_sets_argv0=true` 和 `exec_dash_c_clears_env=true` 把参数向量与环境表分开验证。`-a` 测试里执行 `exec -a` 加自定义名字 `MY_ARGV0_TAG` 再启动当前 bash，内层 `-c` 模式下特殊变量 `$0` 打印出来精确是自定义字符串 `MY_ARGV0_TAG`；而不加 `-a` 的对照脚本里 `$0` 包含 `bash` 字样。这证明 `-a` 精确修改的是传给程序的 `argv[0]`（在进程列表命令列里显示的参数零），并没有把实际执行的程序换成别的东西。环境测试先 `export` 一个自定义变量 `MY_EXPORT_TAG`：执行 `exec -c` 时内层读取该变量得到未设置标记 `unset`，输出 「CLEAN_ENV_TAG=unset」；普通 exec 不加 `-c` 时内层原样读到导出值 `VISIBLE_INHERIT`。注意 `-c` 清的是传给新进程的初始环境表，内层 bash 启动后自己初始化生成的默认 shell 变量另当别论，所以精确表述是「父进程导出的自定义环境变量不再传给目标」。

登录 shell 检查 `exec_dash_l_login_shell=true` 用 `shopt -q login_shell` 这个不依赖任何 profile 文件内容的内建开关做判定，三组结果同时吻合：`exec -l` 启动的内层 bash 打印 「LOGIN_SHOPT=on」，普通 `exec` 启动的打印 「LOGIN_SHOPT=off」，而不用 `-l` 选项直接把 `-l` 作为参数传给目标 bash 程序的写法同样打印 「LOGIN_SHOPT=on」。三条输出一起说明 `exec -l` 的语义与给 bash 传 `-l` 启动参数等价，而普通非登录 shell 脚本启动的 bash 默认 `login_shell` 状态是关闭的，不会被外层 shell 模式意外带偏。

`exec_skips_exit_trap=true` 是运维清理脚本的血泪测试。两个子脚本都注册了 `EXIT` trap，往各自独立的日志文件追加一行标记：执行 exec 的子脚本运行结束后 rc 为 0，但 `trap_out.txt` 不存在或为空（未写入任何内容）；不用 exec 而普通 `exit 0` 结束的对照脚本，对应 `trap_norm_out.txt` 文件存在且非空。结论很直接：EXIT trap 是 bash 解释器自身退出流程里的回调，一旦 bash 进程映像被替换，退出时已经没有 bash 解释器去执行这段回调了。

最后两项区分两种失败码与报错原文。`exec_not_found_127_text=true` 测裸命令名 `exec nonexistent_cmd_zz_888777`：子进程退出码精确为 **127**，stdout 只有 exec 之前打印的那行 `BEFORE_NF`（exec 后的行未执行），stderr 文件内容包含精确片段 `exec: nonexistent_cmd_zz_888777: not found`，并且**不包含** `command not found` 这个常见词组！`exec_dir_target_126_text=true` 用当前目录 `.` 当目标执行 `exec .`：退出码精确为 **126**，stdout 为空（脚本没打印前置行或只在 exec 后留了语句），stderr 包含精确片段 `exec: .: cannot execute: Is a directory`。记忆法很清晰：127 是找不到（not found），126 是找到了但不能执行（cannot execute）；而 `exec` 内建的报错前面带 `exec:` 字样、末尾是 `not found`，用 grep 搜普通命令的 `command not found` 搜不到 exec 失败原因。

## 常见报错与排查对照

exec 失败后的现象经常被误判为普通命令找不到、或者把脚本行为差异归咎于权限问题。下表结合本机实测的退出码与 stderr 精确片段整理八类高频场景，帮助你在 CI 日志里一眼定位根因。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 退出码 127 报 `exec: 名: not found` | PATH 中找不到该裸命令名，非交互 shell 默认把 exec 失败当致命错误终止。 | 核对命令拼写与 PATH 设置；检索日志时搜 `not found` 而非 `command not found`。 |
| 退出码 127 报 No such file or directory | exec 目标写成带斜杠的显式路径（如 `./no_such_dir/prog`）且路径不存在。 | 此时 stderr 走系统错误文本而非 `exec:` 前缀格式；排查脚本目录相对路径是否正确。 |
| 退出码 126 报 cannot execute | 目标路径存在但不可执行，例如目标是目录（本机实测目录报 Is a directory）。 | 确认目标是可执行文件而非目录，并检查权限位与 shebang 解释器行格式。 |
| EXIT trap 未跑导致锁文件残留 | 脚本末尾用 exec 替换了 bash 进程，原 shell 的退出回调随映像消失。 | 改用外部 supervisor 回收，或不用 exec 改为子进程运行后显式保存退出码再退出。 |
| execfail 开启后 CI 误报成功 | shopt 打开了 execfail，exec 失败后脚本继续跑，后续成功命令把 `$?` 覆盖成 0。 | 在脚本开头显式 `shopt -u execfail`，或在 exec 失败分支立刻 `exit` 非零码终止。 |
| `-c` 把临时环境赋值也清掉 | 以为写在 exec 前面的临时环境赋值能绕过 `exec -c` 的环境清空。 | 实测 `exec -c` 同样清掉前缀临时赋值；需要保留的必要变量改为启动后显式传入参数。 |
| `-l` 与 `-a` 叠加时 `$0` 多前导横线 | 同时使用 `exec -l` 和 `exec -a` 时，`-l` 会在 `-a` 给的字符串前面再加一个 `-`。 | 理解 `-l` 正是靠 `argv[0]` 前导 `-` 让 bash 识别登录 shell，自定义 `$0` 时计入这一前缀。 |
| 外层测试脚本把自己 exec 掉 | 直接在主测试脚本顶层写 exec，导致后面的断言和结果打印全部不再执行。 | 所有 exec 用例写进独立子 `.sh` 文件，用 `"$BASH"` 子进程运行并捕获输出与 stderr。 |

## 进阶深挖：execfail 退出码掩盖与选项组合细节

进阶脚本围绕失败处理与标志组合深入验证十个方向：execfail 关闭与开启时的完整输出和最终退出码、失败后显式保存 `$?` 再 exit 的恢复手段、`-c` 与 `-a` 或 `-l` 的多标志组合行为、`-l` 给自定义 `argv[0]` 加前导横线的直接证据，以及命令前缀环境赋值、未导出 shell 变量、带斜杠不存在路径的 stderr 差异。

所有子测试的 stderr 都先重定向到临时文件，再用 Bash 内建的文件读取方式读入变量做包含匹配，不向 runner 自身的 stderr 泄漏一个字节，并在 Bash 5.3.20 与 Git Bash 5.2.26 两端各连跑验证输出逐字节一致。

```bash
#!/usr/bin/env bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir" 2>/dev/null; rm -rf "$tmp" 2>/dev/null' EXIT
cd "$tmp" || exit 1

results=()
add_res() { results+=("$1=$2"); }

cat > c_ef_off.sh <<'BSH_EOF'
shopt -u execfail
if shopt -q execfail; then exit 9; fi
printf 'EF_OFF_BEFORE\n'
exec nonexistent_cmd_zz_111222
printf 'EF_OFF_AFTER\n'
BSH_EOF
"$BASH" c_ef_off.sh >o_ef_off 2>e_ef_off; rc_ef_off=$?
o_ef_off="$(<o_ef_off)"; e_ef_off="$(<e_ef_off)"
[[ "$rc_ef_off" -eq 127 && "$o_ef_off" == 'EF_OFF_BEFORE' ]] && [[ "$e_ef_off" == *'exec: nonexistent_cmd_zz_111222: not found'* ]] && v=true || v=false
add_res execfail_default_exits_127 "$v"

cat > c_ef_on.sh <<'BSH_EOF'
shopt -s execfail
printf 'EF_ON_BEFORE\n'
exec nonexistent_cmd_zz_111222
printf 'EF_ON_AFTER rc=%s\n' "$?"
BSH_EOF
"$BASH" c_ef_on.sh >o_ef_on 2>e_ef_on; rc_ef_on=$?
o_ef_on="$(<o_ef_on)"; e_ef_on="$(<e_ef_on)"
[[ "$o_ef_on" == $'EF_ON_BEFORE\nEF_ON_AFTER rc=127' && "$rc_ef_on" -eq 0 ]] && [[ "$e_ef_on" == *'not found'* ]] && v=true || v=false
add_res execfail_on_masks_rc_to_0 "$v"

cat > c_ef_explicit.sh <<'BSH_EOF'
shopt -s execfail
exec nonexistent_zz_555 2>e_inner_ef
rc=$?
exit "$rc"
BSH_EOF
"$BASH" c_ef_explicit.sh >o_ef_exp 2>e_ef_exp; rc_ef_exp=$?
[[ "$rc_ef_exp" -eq 127 && ! -s o_ef_exp && ! -s e_ef_exp && -s e_inner_ef ]] && v=true || v=false
add_res execfail_explicit_exit_127 "$v"

cat > c_both_flags.sh <<'BSH_EOF'
export COMBO_VAR='SHOULD_VANISH'
exec -c -a 'COMBO_ARGV0' "$BASH" -c 'printf "COMBO arg0=%s env=%s\n" "$0" "${COMBO_VAR-unset}"'
BSH_EOF
o_combo="$("$BASH" c_both_flags.sh 2>e_combo)"; rc_combo=$?
[[ "$o_combo" == 'COMBO arg0=COMBO_ARGV0 env=unset' && "$rc_combo" -eq 0 && ! -s e_combo ]] && v=true || v=false
add_res exec_combined_dash_c_dash_a "$v"

cat > c_l_a.sh <<'BSH_EOF'
exec -l -a 'CUSTOM_LOGIN_ARG0' "$BASH" -c 'if shopt -q login_shell; then l=on; else l=off; fi; printf "LA login=%s arg0=%s\n" "$l" "$0"'
BSH_EOF
o_la="$("$BASH" c_l_a.sh 2>e_la)"; rc_la=$?
[[ "$o_la" == 'LA login=on arg0=-CUSTOM_LOGIN_ARG0' && "$rc_la" -eq 0 && ! -s e_la ]] && v=true || v=false
add_res exec_l_prepends_dash_argv0 "$v"

cat > c_c_l.sh <<'BSH_EOF'
export CL_TAG='SHOULD_GO'
exec -c -l "$BASH" -c 'if shopt -q login_shell; then l=on; else l=off; fi; printf "CL login=%s tag=%s\n" "$l" "${CL_TAG-unset}"'
BSH_EOF
o_cl="$("$BASH" c_c_l.sh 2>e_cl)"; rc_cl=$?
[[ "$o_cl" == 'CL login=on tag=unset' && "$rc_cl" -eq 0 && ! -s e_cl ]] && v=true || v=false
add_res exec_combined_dash_c_dash_l "$v"

cat > c_envprefix.sh <<'BSH_EOF'
FOO_INLINE=123 exec "$BASH" -c 'printf "INLINE=%s\n" "${FOO_INLINE-unset}"'
BSH_EOF
cat > c_envprefix_c.sh <<'BSH_EOF'
FOO_INLINE=123 exec -c "$BASH" -c 'printf "INLINE_C=%s\n" "${FOO_INLINE-unset}"'
BSH_EOF
o_ep="$("$BASH" c_envprefix.sh 2>e_ep)"; rc_ep=$?
o_epc="$("$BASH" c_envprefix_c.sh 2>e_epc)"; rc_epc=$?
[[ "$o_ep" == 'INLINE=123' && "$rc_ep" -eq 0 && ! -s e_ep ]] && [[ "$o_epc" == 'INLINE_C=unset' && "$rc_epc" -eq 0 && ! -s e_epc ]] && v=true || v=false
add_res exec_inline_env_vs_dash_c "$v"

cat > c_path_nf.sh <<'BSH_EOF'
exec ./no_such_subdir_zz/prog_xyz
BSH_EOF
"$BASH" c_path_nf.sh >o_pnf 2>e_pnf; rc_pnf=$?
e_pnf="$(<e_pnf)"
[[ "$rc_pnf" -eq 127 && ! -s o_pnf ]] && [[ "$e_pnf" == *'No such file or directory'* && "$e_pnf" != *': exec: '* && "$e_pnf" != *'not found'* ]] && v=true || v=false
add_res exec_slash_path_nf_stderr "$v"

cat > c_unexp.sh <<'BSH_EOF'
SHELL_LOCAL_VAR='only_shell'
export EXPORTED_VAR='yes_export'
exec "$BASH" -c 'printf "plain local=%s exp=%s\n" "${SHELL_LOCAL_VAR-unset}" "${EXPORTED_VAR-unset}"'
BSH_EOF
cat > c_unexp_c.sh <<'BSH_EOF'
SHELL_LOCAL_VAR='only_shell'
export EXPORTED_VAR='yes_export'
exec -c "$BASH" -c 'printf "clean local=%s exp=%s\n" "${SHELL_LOCAL_VAR-unset}" "${EXPORTED_VAR-unset}"'
BSH_EOF
o_un="$("$BASH" c_unexp.sh 2>e_un)"; rc_un=$?
o_unc="$("$BASH" c_unexp_c.sh 2>e_unc)"; rc_unc=$?
[[ "$o_un" == 'plain local=unset exp=yes_export' && "$rc_un" -eq 0 && ! -s e_un ]] && [[ "$o_unc" == 'clean local=unset exp=unset' && "$rc_unc" -eq 0 && ! -s e_unc ]] && v=true || v=false
add_res exec_unexported_vs_exported_env "$v"

cat > c_redir.sh <<'BSH_EOF'
exec "$BASH" -c 'printf "TO_INNER_OUT\n"; printf "TO_INNER_ERR\n" >&2' > inner_out.txt 2> inner_err.txt
printf 'AFTER_REDIR_UNREACHABLE\n'
BSH_EOF
"$BASH" c_redir.sh > outer_o.txt 2> outer_e.txt; rc_redir=$?
io_txt="$(<inner_out.txt)"; ie_txt="$(<inner_err.txt)"
[[ "$rc_redir" -eq 0 && ! -s outer_o.txt && ! -s outer_e.txt ]] && [[ "$io_txt" == 'TO_INNER_OUT' && "$ie_txt" == 'TO_INNER_ERR' ]] && v=true || v=false
add_res exec_preserves_redirections "$v"

all_ok=1
for entry in "${results[@]}"; do
    if [[ "$entry" != *=true ]]; then
        printf 'FAILED %s\n' "$entry" >&2
        all_ok=0
    fi
done
if [[ "$all_ok" -ne 1 || "${#results[@]}" -ne 10 ]]; then
    exit 1
fi
printf '%s\n' "${results[@]}"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
execfail_default_exits_127=true
execfail_on_masks_rc_to_0=true
execfail_explicit_exit_127=true
exec_combined_dash_c_dash_a=true
exec_l_prepends_dash_argv0=true
exec_combined_dash_c_dash_l=true
exec_inline_env_vs_dash_c=true
exec_slash_path_nf_stderr=true
exec_unexported_vs_exported_env=true
exec_preserves_redirections=true
```

前三项专门解剖 `execfail` 这个最容易望文生义读反的选项——它不是「让 exec 不失败」，而是「exec 失败（fail）后允许当前 shell 继续存活（不退出）」。`execfail_default_exits_127=true` 先在子脚本里显式执行 `shopt -u execfail` 并用 `shopt -q execfail` 确认开关处于关闭状态（若意外开着就立即报错退出），随后执行不存在的命令：子进程最终退出码精确为 **127**，stdout 里只有 exec 之前的 `EF_OFF_BEFORE` 一行，后面的 `EF_OFF_AFTER` 完全没有执行，stderr 则包含 `exec:` 开头的 not found 报错。这就是非交互脚本默认的安全保护。

`execfail_on_masks_rc_to_0=true` 在子脚本里执行 `shopt -s execfail` 后重复同样的失败 exec，随后一行用 printf 打印 `$?`：stdout 精确是两行（第一行 `EF_ON_BEFORE`，第二行打印出上一条失败 exec 留下的状态码 **127** 的固定文本），stderr 里同样有报错文本，**但子脚本进程最终返回给外层的退出码竟然是 0**！原因链条非常清晰：exec 本身失败留下的 `$?` 确实是 127，但 execfail 让脚本没有当场死掉；紧接着那条 printf 自身执行成功返回状态码 0，而脚本最后一条命令的退出码就成了整个脚本的退出码，于是 CI 调度器看到 rc 0 便判定部署成功。

`execfail_explicit_exit_127=true` 给出了在这种环境下必须写防御代码时的标准解法：子脚本开启 execfail 执行失败的 exec（把这次 exec 自己的 stderr 重定向到子目录里的内部错误文件），紧接着下一行先用赋值 「rc=$?」 把上一条命令的退出码存进变量，然后执行 `exit "$rc"` 主动以该状态码退出。实测外层拿到的最终退出码精确是 **127**，外层捕获的 stdout 为空、外层 stderr 也为空（exec 的报错被内部重定向干净接住并确认内部错误文件非空）。这里的关键细节是 `$?` 必须在 exec 失败后的**第一条**命令里读取——一旦中间插入别的成功命令（哪怕只是打印日志），`$?` 就被覆盖成新命令的状态了。

接下来三项验证选项组合的精确语义。`exec_combined_dash_c_dash_a=true` 先 export 一个自定义变量再执行 `exec -c -a`（加自定义名 `COMBO_ARGV0`）启动内层 bash：内层打印的参数零精确是 `COMBO_ARGV0`、环境变量读取结果是 `unset`，拼成的单行输出精确等于预期字符串。说明多个 exec 选项可以同时组合使用，参数结构遵循 `exec [-cl] [-a name] [command ...]`，只要 `-a` 后面紧跟名字、选项区放在命令路径之前即可。

`exec_l_prepends_dash_argv0=true` 把 `-l` 的实现机制直接照到了明面上。执行 `exec -l -a` 加自定义名 `CUSTOM_LOGIN_ARG0` 再让内层 bash 同时打印 login_shell 开关状态和自己的 `$0`，结果精确输出 「login=on」 且 `arg0` 的值是 **`-CUSTOM_LOGIN_ARG0`**（自定义名字前面多了一个 `-`）！这直接证明了 `-l` 并不是给 bash 偷偷塞一个隐藏参数，而是字面上在最终传给目标程序的 `argv[0]` 最前面拼接一个短横线前缀；bash 启动时看到自己的 `$0` 以 `-` 开头，就按类 Unix 传统进入登录 shell 模式。理解了这一点，以后看到进程列表里命令名前带 `-` 的 shell 进程就不会觉得奇怪了。

`exec_combined_dash_c_dash_l=true` 验证 `-c` 与 `-l` 这两个无参开关组合：子脚本先导出 `CL_TAG` 变量，再执行 `exec -c -l` 启动内层检查，输出精确为 「login=on」 且变量值为 `unset` 的固定文本——同一次替换里登录模式被打开、父进程自定义导出环境被清空，两个开关互不干扰各自生效。

`exec_inline_env_vs_dash_c=true` 测试 Bash 里常见的「命令前缀临时环境赋值」写法与 `-c` 的互动。子脚本分别写 「FOO_INLINE=123 exec ...」 和 「FOO_INLINE=123 exec -c ...」：普通 exec（不加 `-c`）下内层读到该变量值精确为 `123`（说明命令前的临时环境赋值会进入 exec 新程序的环境表并覆盖同名变量），而加上 `-c` 后内层读到的是 `unset`。也就是说 `exec -c` 清的是整个初始环境表，并不会给命令行上的前缀赋值留特殊豁免通道；要清空环境又传特定配置，必须在 `-c` 清完之后再给新程序自身传参或写启动配置。

`exec_slash_path_nf_stderr=true` 补上了 127 退出码下极易被忽略的第二类 stderr 格式。前面基础脚本测的是**不带斜杠的裸命令名**，stderr 是带 `exec:` 前缀和 `not found` 后缀的格式；这里子脚本执行 `exec ./no_such_subdir_zz/prog_xyz`（带目录斜杠的显式相对路径），结果退出码同样是 **127**，但 stderr 内容包含的是 `No such file or directory` 这段系统错误文本，**不包含** `: exec: ` 片段，也不包含小写 `not found` 子串！这说明当目标是显式路径时，bash 报错走的是「路径无法打开/不存在」的文件系统错误格式，而不是「命令搜索失败」的 `exec: ...: not found` 格式。写跨平台日志分析器或告警规则时，两类 127 文本都得覆盖，只 grep `exec:` 会漏掉显式路径写错的情况。

`exec_unexported_vs_exported_env=true` 把普通 shell 变量与导出环境变量的区别放进 exec 环境传递矩阵里。子脚本先设置一个不 export 的普通 shell 变量 `SHELL_LOCAL_VAR` 和一个 export 的变量 `EXPORTED_VAR`，然后普通 exec 启动的内层输出精确为「本地变量 unset、导出变量 yes_export」格式文本；而加 `-c` 后内层两个变量都变成 `unset`。这再次印证普通 shell 变量本来就只活在当前 shell 内存里、不进入任何子进程或新程序的环境表，exec 进程替换同样遵守这一边界。

最后一项 `exec_preserves_redirections=true` 验证文件描述符重定向在替换前后的连续性。子脚本在 exec 这一行同时给目标设置了标准输出和标准错误的重定向文件（分别写进 `inner_out.txt` 和 `inner_err.txt`），exec 后面故意放了一行不可达打印；运行结束后外层捕获到的子脚本原始 stdout 和 stderr 文件都是 **0 字节**，退出码为 0，而 `inner_out.txt` 里精确是目标输出的标准行文本、`inner_err.txt` 里精确是目标写到 stderr 的那行文本。说明在 exec 上直接挂的 `>file` 和 `2>file` 重定向会在新程序启动前就挂好文件描述符，并原样由新程序继承使用，而外层 shell 自己的标准输出完全不会被污染——这也是为什么在入口脚本里可以用 exec 把服务日志直接导向指定文件而不用担心混入 shell 提示符。

## 注意事项与适用边界

- 所有 `exec` 用例必须放进临时目录里的独立子脚本由 `"$BASH"` 启动；直接在外层测试脚本顶层执行 `exec` 会把测试进程自己替换掉导致后续断言失效。
- `exec` 跳过当前 shell 的 `EXIT` trap；锁文件与临时目录清理要么交给外部 supervisor 或目标程序自身，要么放弃 `exec` 改用普通子进程保留退出码。
- 默认非交互 shell 下 `exec` 失败即终止；一旦环境打开 `execfail`，失败后 `$?` 虽为 127，后续任何成功命令都会把最终退出码覆盖成 0。
- 127 有两类报错：裸命令名报 not found，带斜杠路径报 No such file or directory；目录目标返回 126。

