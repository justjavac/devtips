---
title: command_not_found_handle 参数与退出码拦截
slug: bash-command-not-found-handle-exit-status
summary: 未找到命令钩子在子 shell 运行、$1 为缺失命令名、返回值改写退出码；变量赋值不外泄而文件写入持久。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-22'
publishedAt: '2026-08-22'
tags:
- bash
- shell
- git
---

command_not_found_handle 是 Bash 专有的未找到命令拦截钩子，本文在 Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 双端实测它的参数移位、退出码改写与子 shell 隔离规律，帮你安全编写命令缺失兜底与诊断逻辑而不陷入死循环或污染数据流。

先说明适用边界：command_not_found_handle 是 Bash 特有的函数命名约定，脚本应当显式以 bash 解释器运行，不要假定它是 POSIX sh 通用特性。它的调用时机很精确：shell 按顺序查完别名、函数、内建命令并在 PATH 中找不到对应外部可执行文件时，才尝试调用这个函数；默认未定义它时，不存在的命令返回 127、标准输出为空、shell 自己往标准错误写一行 command not found 诊断。一旦定义了这个函数，Bash 会抑制自己那条默认的 127 报错文本，改由钩子函数的输出与返回值接管结果——实测只要钩子里不往 stderr 打印内容，命令的标准错误流字节数就是 0。另外说明与已有文章的分工：export -f 导出函数属性、unset -f 删除函数命名空间的通用规则已有专文，本文只在验证子 Bash 是否继承钩子时使用一次 export -f 与 export -nf，重点始终放在未找到命令拦截语义本身。

参数约定是新手写错的第一关。钩子收到的参数不是原封不动的命令参数列表，而是整体顺移一位：$1 是找不到的命令名本身，$2 才是第一个原始参数，$# 比原命令的参数个数多 1。比如调用不存在的命令带两个参数 alpha 和 beta，钩子里 $# 为 3、$1 是缺失命令名、$2 是 alpha、$3 是 beta。同时钩子内的 $0 仍是外层脚本的 $0（普通函数执行不会改变 $0），绝不是缺失命令名；外层脚本自身的位置参数 $1、$2、$# 也不会被失败命令的参数覆盖。钩子的返回值就是这条失败命令的退出码 $?：return 77 外层拿到 77，return 0 外层把「命令不存在」当成成功，return 1 会走 if 的 else 分支，而 return 127 保持与默认缺失行为一致的退出码。

最反直觉也最重要的工程事实是执行环境隔离：Bash 在子 shell 环境中执行钩子，函数体内对非 local 变量的普通赋值在钩子返回后不会保留到外层 shell，但钩子的标准输出会进入这条命令的标准输出流（所以能被命令替换捕获或被管道下游读走），写入文件的外部副作用也会持久保留。这直接决定了钩子的正确职责边界——适合做打印替代输出、写审计日志、执行确定存在的兜底程序并返回其退出码，而不适合给外层 shell 变量赋值缓存路径（想回传路径请打印到标准输出让外层用命令替换读回）。安全红线还有一条：钩子里绝不能不加保护地调用其他不存在的外部命令，否则会再次触发钩子形成无限递归；实测跨子 shell 与跨子 Bash 进程都可用的防递归手段是导出环境变量保护标记。

## 操作与核心参数

下面这段核心脚本在临时目录里完整走了一遍钩子的生命周期，全程只用内建 printf、return 与条件测试，所有故意失败命令的 stderr 都重定向进临时文件并在退出时由 trap 清理目录。演示顺序依次为：未定义钩子时的默认 127 基线、定义分支钩子后对特定假工具的模拟输出与普通未知命令返回自定义码 42、子 shell 变量赋值不外泄，以及卸载钩子后恢复默认行为。

输出共六行且跨轮次与跨 Bash 版本完全不变：第一行 default_missing 显示默认退出码 127、标准输出为空且错误文件非空；第二行 fallback_branch 显示被拦截的模拟命令返回 0 并给出模拟输出；第三行 custom_rc_branch 显示钩子的 return 42 精确成为外层 $?，同时 out 里能看到参数个数为 3（含命令名）、首个原始参数是 alpha；第四行 outer_var_still 保持 unchanged，证明钩子内部对同名变量的修改没有泄漏；第五行 command_dash_v 返回 1 且输出为空（说明探测命令不会触发钩子），第六行 unset 钩子后重新执行不存在的命令恢复 rc 为 127。

```bash
#!/usr/bin/env bash
set -u
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

out_def=$(dt_missing_base a b 2>"$tmp/err_def")
rc_def=$?
printf 'default_missing: rc=%s stdout_empty=%s stderr_nonempty=%s\n' "$rc_def" "$([[ -z "$out_def" ]] && printf yes || printf no)" "$([[ -s "$tmp/err_def" ]] && printf yes || printf no)"

command_not_found_handle() {
  if [[ "$1" == 'dt_fake_tool' ]]; then
    printf 'simulated:%s\n' "${2:-none}"
    return 0
  fi
  printf 'intercepted:%s params=%s first_arg=%s\n' "$1" "$#" "${2:-NONE}"
  return 42
}

out_fake=$(dt_fake_tool hello 2>"$tmp/err_fake")
rc_fake=$?
printf 'fallback_branch: rc=%s out=%s\n' "$rc_fake" "$out_fake"

out_rc=$(dt_unknown_xyz alpha beta 2>"$tmp/err_rc")
rc_rc=$?
printf 'custom_rc_branch: rc=%s out=%s\n' "$rc_rc" "$out_rc"

outer_keep='unchanged'
command_not_found_handle() {
  outer_keep='tried_to_change'
  return 0
}
dt_missing_vars >"$tmp/out_vars" 2>"$tmp/err_vars"
printf 'subshell_isolation: outer_var_still=%s\n' "$outer_keep"

command_not_found_handle() {
  printf 'simulated:%s\n' "${2:-none}"
  return 0
}
cv_out=$(command -v dt_fake_tool 2>"$tmp/err_cv")
cv_rc=$?
printf 'command_dash_v: rc=%s out_empty=%s (checks table only)\n' "$cv_rc" "$([[ -z "$cv_out" ]] && printf yes || printf no)"

unset -f command_not_found_handle
out_back=$(dt_missing_base 2>"$tmp/err_back")
rc_back=$?
printf 'after_unset: rc=%s out_empty=%s\n' "$rc_back" "$([[ -z "$out_back" ]] && printf yes || printf no)"
```

| 双版本 Bash 实测行为与边界 | Bash 规则与默认语义 | 双版本 Bash 实测行为与边界 |
|---|---|---|
| 位置参数 $1 与 $2.. 的整体移位规则 | 原命令名占 $1，原始参数整体顺移到 $2 起，$# 为原参数个数加一 | 零原始参数时 $# 为 1 且 ${2:-} 取默认值；空命令名触发钩子时 $1 为空串 |
| 特殊参数 $0 含义与外层位置参数的隔离规则 | 函数执行不改变 $0；函数内部拥有独立的位置参数列表 | 钩子内 $0 等于脚本 $0 而非缺失命令名，外层 $# 与 $1 $2 原样保留 |
| 钩子 return 返回值改写命令退出码机制 | 钩子函数最后返回的退出状态成为整条未找到命令的退出码 $? | return 0 让命令在 set -e 下视为成功；return 42 在子 shell set -e 下退出码为 42 |
| 子 shell 执行环境与外层变量隔离机制 | 钩子在子 shell 环境执行，变量赋值不回流外层，标准输出与文件副作用外达 | 直接调用与命令替换里外层变量均不变；钩子写临时文件内容在结束后仍存在 |
| command 内建前缀与钩子的交互关系 | command 只跳过同名 shell 函数与别名查找，不跳过未找到命令处理流程 | command 调不存在的工具仍触发钩子；甚至能绕过已有同名函数从而触发钩子 |
| command -v 与 type -t 探测 | 只查询命令类型或位置而不执行目标命令，不进入未找到命令钩子分派 | 对缺失命令均返回 1、标准输出与错误流皆空；但陈旧哈希会让 command -v 误报 |
| export -f 与 unset -f 生命周期 | export -f 把函数通过环境传给子 bash；unset -f 从当前 shell 移除函数定义 | 未导出子 bash 不继承返回 127；export -nf 须在函数仍定义时执行再 unset |

## CI 脚本拦截缺失命令与探测容错实战

设想你的持续集成流水线里有一部分脚本默认调用某个可选的内部诊断命令行工具，希望本地开发者没安装这个工具时自动降级成轻量的内建模拟输出，或者把缺失事件写进审计日志而不让整个部署流程立刻崩溃；同时又不能让拼写错误的真实部署命令被静默吞掉。把 command_not_found_handle 定义在 CI 入口脚本里正好能做这种分级拦截：对确认要模拟的工具名（例如固定白名单中的名字）打印格式稳定的替代结果并 return 0；对其他所有不在白名单里的未知命令，只把诊断写到标准错误（重定向到日志文件）并 return 127 或专用非零码。

编写与接入时按四步操作最稳。第一步在脚本开头检查并确保钩子不会自我递归：函数体里只允许调用 printf、return、local、条件判断等内建命令，若确需调用外部程序完成兜底，必须先确认该程序在 PATH 中真实存在且使用绝对路径调用，同时设置保护标记防止钩子链路再次触发自身。第二步明确参数读取方式：命令名永远读 $1，原参数从 $2 开始，所有可选参数一律写成 ${2:-默认值} 的带默认展开形式，这样在调用方开启 set -u（nounset）时即使原命令没带任何参数也不会因 $2 未绑定而崩溃。第三步如果需要把钩子计算出的信息传回外层脚本变量，让钩子把它 printf 到标准输出，外层用 out=$(可能失败的命令) 捕获并检查 $?；如果只是写审计日志则直接由钩子追加写入日志文件，因为文件写入跨子 shell 持久有效。

第四步处理工具探测与子进程边界：脚本里判断某个工具是否可用请用 command -v 工具名（返回 0 或 1，不触发钩子也不产生 127 噪声），不要相信「钩子返回 0 后命令执行成功就等于工具已安装」这种推断——对 export -f 导出给子 Bash 的钩子，还要记得子 bash 是非交互新进程，不导出时默认不继承钩子（子脚本仍会收到真实的 127）。长期运行的会话里如果刚安装或卸载过命令行工具，记得执行 hash -r 清理命令路径哈希缓存，避免旧的哈希条目绕过钩子或直接干扰 command -v 的判断。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
set -u

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

fail() {
  printf 'ASSERT_FAIL: %s\n' "$1"
  exit 1
}

need_eq() {
  if [[ "$1" != "$2" ]]; then
    fail "$3 expected=[$2] actual=[$1]"
  fi
}

ok_keys=()

# 1. Default 127 baseline with stderr captured to file
unset -f command_not_found_handle 2>"$tmp/err_start_unset" || true
out_def=$(dt_definitely_missing_abc_123 x y 2>"$tmp/err_def")
rc_def=$?
need_eq "$rc_def" '127' 'baseline rc'
need_eq "$out_def" '' 'baseline stdout'
if [[ ! -s "$tmp/err_def" ]]; then
  fail 'baseline stderr file should be non-empty'
fi
ok_keys+=('baseline_missing_127_stderr_nonempty')

# 2. Handler positional args: $1 is command, $2.. are original args, $# = argc+1
command_not_found_handle() {
  printf 'c:%s n:%s a2:%s a3:%s\n' "$1" "$#" "${2:-NONE}" "${3:-NONE}"
  return 77
}
out_args=$(dt_missing_cmd_xyz alpha beta 2>"$tmp/err_args")
rc_args=$?
need_eq "$rc_args" '77' 'handler rc 77'
need_eq "$out_args" 'c:dt_missing_cmd_xyz n:3 a2:alpha a3:beta' 'handler shifted args'
if [[ -s "$tmp/err_args" ]]; then
  fail 'handled command should not emit default stderr'
fi
ok_keys+=('handler_args_shift_and_argc_plus_one')

# 3. Inside handler $0 matches outer script $0 and is not missing command name
command_not_found_handle() {
  local z_flag='0'
  if [[ "$0" == "${BASH_SOURCE[0]}" && "$0" != "$1" && "$1" == 'dt_miss_probe_z0' ]]; then
    z_flag='1'
  fi
  printf 'z0_ok:%s\n' "$z_flag"
  return 23
}
out_z=$(dt_miss_probe_z0 2>"$tmp/err_z")
rc_z=$?
need_eq "$rc_z" '23' 'z0 rc'
need_eq "$out_z" 'z0_ok:1' 'z0 value semantics'
ok_keys+=('handler_dollar0_is_script_not_command')

# 4. Handler return value rewrites $? and drives if/else branches
command_not_found_handle() { return 42; }
dt_ret42 >/dev/null 2>"$tmp/err_r42"
rc42=$?
need_eq "$rc42" '42' 'return 42 becomes rc'

command_not_found_handle() { return 0; }
if dt_ret0 2>"$tmp/err_r0"; then
  branch_kind='then_branch'
else
  branch_kind='else_branch'
fi
need_eq "$branch_kind" 'then_branch' 'return 0 takes then branch'

command_not_found_handle() { return 1; }
if dt_ret1 2>"$tmp/err_r1"; then
  branch_kind='then_branch'
else
  branch_kind='else_branch'
fi
need_eq "$branch_kind" 'else_branch' 'return 1 takes else branch'

command_not_found_handle() { return 127; }
dt_ret127 >/dev/null 2>"$tmp/err_r127"
rc127=$?
need_eq "$rc127" '127' 'explicit return 127'
ok_keys+=('return_code_controls_dollar_q_and_if')

# 5. Subshell environment: variable writes do not leak back to caller shell
hg_leak='outer_val'
command_not_found_handle() {
  hg_leak='changed_direct'
  local hl_direct='only_in_fn'
  plain_new_var='also_local_to_subshell'
  printf 'inside_hg:%s\n' "$hg_leak"
  return 9
}
dt_missing_direct_arg >"$tmp/out_direct" 2>"$tmp/err_direct"
rc_direct=$?
direct_out=$(<"$tmp/out_direct")
need_eq "$rc_direct" '9' 'direct handler rc'
need_eq "$direct_out" 'inside_hg:changed_direct' 'handler sees own assignment'
need_eq "$hg_leak" 'outer_val' 'outer variable unchanged after handler'
if [[ -n "${hl_direct+x}" || -n "${plain_new_var+x}" ]]; then
  fail 'handler-local or plain handler variables leaked to outer scope'
fi
ok_keys+=('subshell_variable_isolation_direct_call')

# 6. Handler stdout is command stdout; file side effects persist
command_not_found_handle() {
  printf 'subshell_ok\n'
  printf 'logged:%s\n' "${2:-none}" >> "$tmp/handler_log"
  return 5
}
out_sub=$(dt_missing_sub myarg 2>"$tmp/err_sub")
rc_sub=$?
log_body=$(<"$tmp/handler_log")
need_eq "$rc_sub" '5' 'substitution rc from handler'
need_eq "$out_sub" 'subshell_ok' 'stdout captured by substitution'
need_eq "$log_body" 'logged:myarg' 'file write side effect persisted'
need_eq "$hg_leak" 'outer_val' 'outer variable still unchanged'
ok_keys+=('stdout_captured_and_file_side_effect_persists')

# 7. Fallback branch vs pass-through 127 branch and diagnostic stream split
command_not_found_handle() {
  if [[ "$1" == 'dt_fake_tool' ]]; then
    printf 'fake-output:%s\n' "${2:-none}"
    return 0
  fi
  printf 'not-my-cmd\n'
  printf 'diag:%s\n' "$1" >&2
  return 127
}
out_f1=$(dt_fake_tool hello 2>"$tmp/err_fb1")
rc_f1=$?
out_f2=$(dt_other_missing a b 2>"$tmp/err_fb2")
rc_f2=$?
err_fb2=$(<"$tmp/err_fb2")
need_eq "$rc_f1" '0' 'fake tool rc'
need_eq "$out_f1" 'fake-output:hello' 'fake tool output'
need_eq "$rc_f2" '127' 'other cmd rc 127'
need_eq "$out_f2" 'not-my-cmd' 'stdout before return 127 still captured'
need_eq "$err_fb2" 'diag:dt_other_missing' 'handler stderr goes to command stderr'
ok_keys+=('fallback_branch_and_127_branch_diag_split')

# 8. command prefix triggers hook; command -v and type -t do not
command_not_found_handle() {
  if [[ "$1" == 'dt_fake_tool' ]]; then
    printf 'fake-output:%s\n' "${2:-none}"
    return 0
  fi
  return 127
}
out_c=$(command dt_fake_tool hello 2>"$tmp/err_c")
rc_c=$?
out_v=$(command -v dt_miss_probe_x 2>"$tmp/err_v")
rc_v=$?
out_b=$(command -v printf 2>"$tmp/err_b")
rc_b=$?
out_t=$(type -t dt_miss_probe_x 2>"$tmp/err_t")
rc_t=$?
need_eq "$rc_c" '0' 'command prefix triggers hook rc'
need_eq "$out_c" 'fake-output:hello' 'command prefix triggers hook output'
need_eq "$rc_v" '1' 'command -v missing rc'
need_eq "$out_v" '' 'command -v missing stdout empty'
need_eq "$rc_b" '0' 'command -v builtin rc'
if [[ -z "$out_b" ]]; then
  fail 'command -v builtin output should be non-empty'
fi
need_eq "$rc_t" '1' 'type -t missing rc'
need_eq "$out_t" '' 'type -t missing stdout empty'
for f in err_c err_v err_b err_t; do
  if [[ -s "$tmp/$f" ]]; then
    fail "unexpected stderr in $f"
  fi
done
ok_keys+=('command_prefix_vs_command_v_and_type_t')

# 9. export -f inheritance to child --norc bash and unset -f restore
command_not_found_handle() {
  if [[ "$1" == 'dt_fake_tool' ]]; then
    printf 'fake-output:%s\n' "${2:-none}"
    return 0
  fi
  return 127
}
out_ch1=$("$BASH" --norc -c 'dt_fake_tool hi' 2>"$tmp/err_ch1")
rc_ch1=$?
export -f command_not_found_handle
out_ch2=$("$BASH" --norc -c 'dt_fake_tool hi' 2>"$tmp/err_ch2")
rc_ch2=$?
export -nf command_not_found_handle 2>"$tmp/err_enf"
rc_enf=$?
out_ch3=$("$BASH" --norc -c 'dt_fake_tool hi' 2>"$tmp/err_ch3")
rc_ch3=$?

declare -F command_not_found_handle >/dev/null
has_fn_before=$?
unset -f command_not_found_handle
declare -F command_not_found_handle >/dev/null
has_fn_after=$?

out_after_unset=$(dt_fake_tool hi 2>"$tmp/err_unset_127")
rc_after_unset=$?

need_eq "$rc_ch1" '127' 'non-exported child rc'
need_eq "$out_ch1" '' 'non-exported child stdout'
if [[ ! -s "$tmp/err_ch1" ]]; then
  fail 'non-exported child default stderr expected'
fi
need_eq "$rc_ch2" '0' 'exported child rc'
need_eq "$out_ch2" 'fake-output:hi' 'exported child stdout'
if [[ -s "$tmp/err_ch2" ]]; then
  fail 'exported child stderr should be empty'
fi
need_eq "$rc_enf" '0' 'export -nf on defined function rc'
need_eq "$rc_ch3" '127' 'after export -nf child rc'
need_eq "$out_ch3" '' 'after export -nf child stdout'
need_eq "$has_fn_before" '0' 'declare -F before unset'
if [[ "$has_fn_after" -eq 0 ]]; then
  fail 'declare -F after unset should be non-zero'
fi
need_eq "$rc_after_unset" '127' 'after unset direct rc 127'
need_eq "$out_after_unset" '' 'after unset direct stdout'
if [[ ! -s "$tmp/err_unset_127" ]]; then
  fail 'after unset default stderr expected'
fi
ok_keys+=('export_f_child_inheritance_and_unset_restore')

# 10. Outer positional parameters are isolated from failed command args
set -- keep1 keep2
command_not_found_handle() { return 0; }
dt_missing_pos argA argB >"$tmp/out_pos" 2>"$tmp/err_pos"
rc_pos=$?
need_eq "$rc_pos" '0' 'pos handler rc'
need_eq "$#" '2' 'outer $# preserved'
need_eq "$1" 'keep1' 'outer $1 preserved'
need_eq "$2" 'keep2' 'outer $2 preserved'
need_eq "$(<"$tmp/out_pos")" '' 'pos handler produced no stdout'
need_eq "$(<"$tmp/err_pos")" '' 'pos handler produced no stderr'
unset -f command_not_found_handle
ok_keys+=('positional_parameters_preserved')

if [[ "${#ok_keys[@]}" -ne 10 ]]; then
  fail "expected 10 keys, got ${#ok_keys[@]}"
fi
printf '%s=true\n' "${ok_keys[@]}"
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
baseline_missing_127_stderr_nonempty=true
handler_args_shift_and_argc_plus_one=true
handler_dollar0_is_script_not_command=true
return_code_controls_dollar_q_and_if=true
subshell_variable_isolation_direct_call=true
stdout_captured_and_file_side_effect_persists=true
fallback_branch_and_127_branch_diag_split=true
command_prefix_vs_command_v_and_type_t=true
export_f_child_inheritance_and_unset_restore=true
positional_parameters_preserved=true
```

![command_not_found_handle 参数与退出码拦截 终端实测输出截图](/images/bash-command-not-found-handle-exit-status-output.png)

第 1 行 `baseline_missing_127_stderr_nonempty=true` 建立未装钩子时的基线：执行不存在的命令并把 stderr 导入临时文件，退出码精确为 127、标准输出为空串、错误文件大小大于 0。第 2 行 `handler_args_shift_and_argc_plus_one=true` 定义打印参数的钩子后运行带两个参数的失败命令，捕获输出精确是命令名加计数 3 再加 alpha 与 beta——证明 $1 是缺失命令名、$# 比原参数多 1、原始第一个参数在 $2；同时钩子返回 77 让外层拿到 77，且错误文件大小为 0，证实 Bash 在有钩子且钩子不写 stderr 时不再输出默认的 command not found 文本。第 3 行 `handler_dollar0_is_script_not_command=true` 检查钩子内 $0 与 ${BASH_SOURCE[0]} 相等且不等于缺失命令名、$1 才是预期缺失名，标志位为 1、返回码 23。

第 4 行 `return_code_controls_dollar_q_and_if=true` 验证返回值对退出码和控制流的双重改写：钩子 return 42 时外层 $? 精确为 42；return 0 时命令在 if 条件中判真走进 then 分支；return 1 时判假走进 else 分支；显式 return 127 时 $? 回到 127。第 5 行 `subshell_variable_isolation_direct_call=true` 是反直觉重点：外层先把共享变量设为 outer_val，钩子里对它做普通赋值改成另一个值，同时声明 local 变量和另一个普通变量，然后直接在主 shell 调用失败命令（不在命令替换里），结果命令退出码是钩子返回的 9、重定向文件里捕获到钩子自己看到的修改后值，但外层那个共享变量仍然是 outer_val，而且钩子里的 local 变量和普通新变量在外层全部处于未设置状态（加 x 检查为空）——因为整个钩子都在 fork 出的子 shell 环境里跑。第 6 行 `stdout_captured_and_file_side_effect_persists=true` 对照说明什么能穿过子 shell 边界：钩子的 printf 进标准输出，所以 out=$(...) 精确拿到 subshell_ok；而钩子里向临时日志文件追加写的内容在命令结束后文件里真实存在；外层变量依旧保持原值。

第 7 行 `fallback_branch_and_127_branch_diag_split=true` 演示白名单分支与 127 透传分支的差异：白名单内的假工具输出模拟结果并返回 0，另一个未知命令走 else 分支，先 printf 一行文本到标准输出、再 printf 诊断到标准错误（>&2）、最后 return 127。实测退出码为 127 的那次调用，out 变量里依然完整捕获到了那行输出文本！这说明只要钩子往 stdout 写过东西，哪怕最终 return 127，那些 stdout 字节也已经进了调用方的数据流；而不写 stderr 的钩子里如果误把诊断 echo 到 stdout，调用方不看 $? 就会吃到脏数据。第 8 行 `command_prefix_vs_command_v_and_type_t=true` 对比三个命令包装器：加 command 前缀执行不存在的工具仍然触发钩子并拿到模拟输出（rc 为 0），因为 command 只抑制函数别名查找、抑制不了「PATH 找不到外部程序」后的钩子分派；而 command -v 查询缺失命令返回 1 且标准输出为空、不触发钩子，command -v 查内建 printf 返回 0 且有输出，type -t 查缺失命令也安静返回 1 无输出，四项调用 stderr 文件全空。

第 9 行 `export_f_child_inheritance_and_unset_restore=true` 走完了继承与卸载的闭环：只定义不导出时，用 $BASH 加 --norc 起的子 bash 找不到钩子，执行模拟工具得到 127、空标准输出和非空标准错误（子 bash 自己报了默认缺失错误）；export -f 之后同一个子 bash 命令继承到钩子，退出码变 0 且精确输出模拟结果；接着在函数仍处于定义状态时执行 export -nf 取消导出属性（返回 0 无错误），子 bash 立刻又恢复不继承（127）。卸载检查方面，unset -f 前 declare -F 返回 0，unset -f 后 declare -F 返回非零，再次运行缺失工具恢复 127、空标准输出与非空默认错误。第 10 行 `positional_parameters_preserved=true` 先用 set 设置外层两个位置参数再调用带参数的失败命令，钩子返回 0 后外层 $# 依然是 2、$1 与 $2 依然是原值——函数自己的参数作用域把调用实参隔离开了，外层脚本的位置参数毫发无损。

## 常见报错与排查对照

下表汇总了使用 command_not_found_handle 时最常见的七类异常现象与踩坑现场，三列依次对应现象或错误表现、常见触发原因与可操作的解决办法。表中所有退出码、输出捕获特征和 stderr 行为均来自 Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 双端实测，两端在这些用例上的标准输出逐字节一致且外层标准错误为空，可直接用于排查 CI 包装脚本与开发者环境引导脚本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 钩子内修改变量后外层读不到新值 | 钩子运行在 fork 出的子 shell 环境，普通变量赋值不会写回父进程 shell | 把要回传的值 printf 到标准输出，外层用命令替换捕获或读回变量 |
| 未知命令在钩子下仍返回 127 但 stdout 有字 | 钩子先往标准输出打印了内容，随后才 return 127 | 错误诊断一律打到 stderr（>&2）或写日志文件，stdout 只放正常业务数据 |
| 钩子内调用命令导致卡死或递归失控 | 钩子函数体里又调用了另一个不存在的外部命令，反复重入钩子自身 | 钩子内只用内建命令或确定存在的绝对路径程序，并加导出保护变量防递归 |
| 脚本开启 set -u 后调用钩子报未绑定变量 | 钩子里直接引用 $2 而原命令没有传参数，nounset 在 return 前终止函数 | 所有位置参数写成 ${2:-默认值} 形式，注意此时外层拿到的退出码会变成 1 |
| 子 bash 脚本里钩子不生效返回 127 | 只定义了函数没有执行 export -f，非交互子 bash 环境里没有函数定义 | 对确需继承的钩子执行 export -f；并在测完用 export -nf 再 unset -f 清理 |
| command -v 返回 0 但执行该命令却报不存在 | 命令哈希表残留了已删除文件的路径，command -v 查了哈希未查实时磁盘 | 安装卸载工具后执行 hash -r 刷新缓存；钩子此时不接管哈希命中后的执行失败 |
| 执行 export -nf 报 not a function 且返回 1 | 在函数已被 unset -f 删除后才调用 export -nf 去取消导出 | 严格按先 export -nf（函数仍在定义）后 unset -f 的顺序操作并检查返回码 |

## 管道状态、哈希缓存与跨进程递归防护

进阶脚本把基础钩子之外最容易在真实 Shell 工程里引发线上事故的组合场景逐一做双端实测：钩子与管道 PIPESTATUS、set -o pipefail、set -e、set -u 四套经典 shell 选项叠加时的精确退出码表现；哪些特殊命令形态根本不会进入钩子（包含斜杠的路径命令、命中了陈旧哈希条目的命令）以及空命令名的特殊触发；command 内建与已有同名 shell 函数组合时的意外触发，以及跨外部子 Bash 进程递归时为什么保护变量必须 export 才能生效。

所有涉及失败命令的 stderr 都被重定向到临时目录下的独立文件中读回断言，绝不让一个字节漏到外层 stderr；涉及递归防护的测试在设计上就被保护变量严格限制在两层以内，实测耗时极短、进程全部正常退出，且双端输出逐字节一致。

```bash
#!/usr/bin/env bash
set -u

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

fail() {
  printf 'ASSERT_FAIL: %s\n' "$1"
  exit 1
}

need_eq() {
  if [[ "$1" != "$2" ]]; then
    fail "$3 expected=[$2] actual=[$1]"
  fi
}

ok_keys=()

# 1. Zero user arguments vs many arguments: $# and ${2:-} defaults
command_not_found_handle() {
  printf 'argc:%s second:%s last:%s\n' "$#" "${2:-NONE}" "${!#}"
  return 12
}
out_zero=$(dt_zero_arg_cmd 2>"$tmp/err_z0")
rc_zero=$?
need_eq "$rc_zero" '12' 'zero arg rc'
# When $# is 1, ${!#} is $1 (command name itself)
need_eq "$out_zero" 'argc:1 second:NONE last:dt_zero_arg_cmd' 'zero arg handler params'
out_many=$(dt_many_args a1 a2 a3 a4 a5 2>"$tmp/err_many")
rc_many=$?
need_eq "$rc_many" '12' 'many arg rc'
need_eq "$out_many" 'argc:6 second:a1 last:a5' 'many arg handler params'
ok_keys+=('zero_user_args_and_indirect_last_param')

# 2. Empty command name triggers hook with empty $1; slash paths bypass hook
command_not_found_handle() {
  if [[ -z "$1" ]]; then
    printf 'empty_name_hook\n'
    return 44
  fi
  printf 'named_hook:%s\n' "$1"
  return 45
}
out_e=$( '' 2>"$tmp/err_empty_name")
rc_e=$?
out_s1=$( ./dt_no_such_path 2>"$tmp/err_slash1")
rc_s1=$?
out_s2=$( sub/dir_missing 2>"$tmp/err_slash2")
rc_s2=$?
need_eq "$rc_e" '44' 'empty command name enters hook'
need_eq "$out_e" 'empty_name_hook' 'empty command name hook stdout'
need_eq "$rc_s1" '127' 'dot-slash path bypasses hook rc'
need_eq "$out_s1" '' 'dot-slash path hook not called'
need_eq "$rc_s2" '127' 'relative slash path bypasses hook rc'
need_eq "$out_s2" '' 'relative slash path hook not called'
if [[ -s "$tmp/err_empty_name" ]]; then
  fail 'hook-handled empty command should not write default stderr'
fi
for f in err_slash1 err_slash2; do
  if [[ ! -s "$tmp/$f" ]]; then
    fail "expected stderr in $f"
  fi
done
# Verify slash-path stderr is OS/bash exec error, not hook named_hook text
if [[ "$(<"$tmp/err_slash1")" == *named_hook* ]]; then
  fail 'slash path stderr should not contain hook output'
fi
unset -f command_not_found_handle
ok_keys+=('empty_name_triggers_but_slash_paths_bypass')

# 3. Pipeline PIPESTATUS array captures hook return code on stage 0
command_not_found_handle() {
  printf 'pipe-h\n'
  return 33
}
dt_pipe_miss 2>"$tmp/err_pipe" | { IFS= read -r line || true; printf 'read=%s\n' "${line:-NONE}"; } >"$tmp/pipe_sink"
stages=("${PIPESTATUS[@]}")
need_eq "${#stages[@]}" '2' 'pipeline has two stages'
need_eq "${stages[0]}" '33' 'stage 0 rc is hook return code'
need_eq "${stages[1]}" '0' 'stage 1 rc is consumer code'
need_eq "$(<"$tmp/pipe_sink")" 'read=pipe-h' 'hook stdout flowed through pipe'
unset -f command_not_found_handle
ok_keys+=('pipeline_pipestatus_captures_handler_status')

# 4. pipefail propagates hook failure status even when consumer succeeds
command_not_found_handle() {
  printf 'pipe-h\n'
  return 33
}
( set -o pipefail; dt_pipe_miss 2>"$tmp/err_pf" | while IFS= read -r l; do printf 'L:%s\n' "$l"; done ) >"$tmp/out_pf"
rc_pf=$?
need_eq "$rc_pf" '33' 'pipefail pipeline rc equals hook code'
need_eq "$(<"$tmp/out_pf")" 'L:pipe-h' 'pipefail consumer still received stdout'
unset -f command_not_found_handle
ok_keys+=('pipefail_propagates_handler_exit_status')

# 5. set -e in subshell aborts on nonzero handler return, passes on zero, if exempts
( set -e; command_not_found_handle() { return 42; }; dt_e_miss; printf 'after-e-miss\n' ) >"$tmp/o_e1" 2>"$tmp/e_e1"
rc_e1=$?
( set -e; command_not_found_handle() { return 0; }; dt_e_ok; printf 'after-e-ok\n' ) >"$tmp/o_e2" 2>"$tmp/e_e2"
rc_e2=$?
( set -e; command_not_found_handle() { return 42; }; if dt_e_if; then printf 'then-branch\n'; else printf 'else-branch\n'; fi ) >"$tmp/o_e3" 2>"$tmp/e_e3"
rc_e3=$?
need_eq "$rc_e1" '42' 'set -e subshell exits with handler rc 42'
need_eq "$(<"$tmp/o_e1")" '' 'set -e skipped statement after failure'
need_eq "$rc_e2" '0' 'set -e continues when handler returns 0'
need_eq "$(<"$tmp/o_e2")" 'after-e-ok' 'set -e next statement ran on handler 0'
need_eq "$rc_e3" '0' 'if condition exempts from set -e'
need_eq "$(<"$tmp/o_e3")" 'else-branch' 'if condition took else branch'
ok_keys+=('errexit_uses_handler_status_with_if_exemption')

# 6. set -u bare $2 aborts handler with rc 1 vs safe default expansion
( set -u; command_not_found_handle() { printf '%s\n' "$2"; return 0; }; dt_zero_args ) >"$tmp/o_u" 2>"$tmp/e_u"
rc_u=$?
( set -u; command_not_found_handle() { printf '%s\n' "${2:-DEF}"; return 0; }; dt_zero_args ) >"$tmp/o_u2" 2>"$tmp/e_u2"
rc_u2=$?
need_eq "$rc_u" '1' 'bare $2 under nounset aborts with rc 1'
need_eq "$(<"$tmp/o_u")" '' 'bare $2 under nounset no stdout'
if [[ "$(<"$tmp/e_u")" != *unbound* ]]; then
  fail 'expected unbound variable diagnostic in stderr file'
fi
need_eq "$rc_u2" '0' 'default expansion safe under nounset'
need_eq "$(<"$tmp/o_u2")" 'DEF' 'default expansion output'
need_eq "$(<"$tmp/e_u2")" '' 'default expansion stderr empty'
ok_keys+=('nounset_safe_default_parameter_expansion')

# 7. command prefix bypasses existing function and therefore hits hook
dt_real_fn() { printf 'real-fn-ran\n'; return 5; }
command_not_found_handle() { printf 'hook-called:%s\n' "$1"; return 0; }
out_fn=$(dt_real_fn 2>"$tmp/e_fn")
rc_fn=$?
out_cmd=$(command dt_real_fn 2>"$tmp/e_cmd")
rc_cmd=$?
need_eq "$rc_fn" '5' 'direct function call rc'
need_eq "$out_fn" 'real-fn-ran' 'direct function ran body'
need_eq "$rc_cmd" '0' 'command prefix rc from hook'
need_eq "$out_cmd" 'hook-called:dt_real_fn' 'command prefix bypassed function and triggered hook'
need_eq "$(<"$tmp/e_fn")" '' 'function direct stderr empty'
need_eq "$(<"$tmp/e_cmd")" '' 'command prefix stderr empty'
unset -f command_not_found_handle dt_real_fn
ok_keys+=('command_builtin_bypasses_function_triggers_hook')

# 8. Stale hash entry: command -v lies, hook bypassed on exec, hash -r clears
mkdir -p "$tmp/bin"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/dt_htool"
chmod +x "$tmp/bin/dt_htool"
old_path="$PATH"
PATH="$tmp/bin:$PATH"
hash -r
dt_htool
rc_first=$?
rm -f "$tmp/bin/dt_htool"
cv_stale=$(command -v dt_htool 2>"$tmp/e_cv1")
rc_cv_stale=$?
out_h=$(dt_htool 2>"$tmp/e_h")
rc_h=$?
command_not_found_handle() { printf 'hook-hash:%s\n' "$1"; return 55; }
out_h2=$(dt_htool 2>"$tmp/e_h2")
rc_h2=$?
hash -r
cv_after_hr=$(command -v dt_htool 2>"$tmp/e_cv2")
rc_cv_hr=$?
PATH="$old_path"
hash -r
unset -f command_not_found_handle

need_eq "$rc_first" '0' 'fresh temp executable ran'
need_eq "$rc_cv_stale" '0' 'command -v on stale hash still rc 0'
if [[ -z "$cv_stale" ]]; then
  fail 'command -v on stale hash expected path output'
fi
need_eq "$rc_h" '127' 'stale hash exec without hook rc 127'
need_eq "$out_h" '' 'stale hash exec without hook stdout'
need_eq "$rc_h2" '127' 'stale hash exec with hook still rc 127 (hook bypassed)'
need_eq "$out_h2" '' 'stale hash exec with hook did not call hook'
err_h_body=$(<"$tmp/e_h")
err_h2_body=$(<"$tmp/e_h2")
if [[ "$err_h_body" != *dt_htool* || "$err_h2_body" != *dt_htool* ]]; then
  fail 'stale hash stderr should reference cached tool path'
fi
if [[ "$err_h_body" != *"No such file"* || "$err_h2_body" != *"No such file"* ]]; then
  fail 'stale hash stderr should report missing file'
fi
if [[ "$err_h_body" == *hook-hash* || "$err_h2_body" == *hook-hash* ]]; then
  fail 'stale hash stderr should not contain hook text'
fi
need_eq "$rc_cv_hr" '1' 'after hash -r command -v rc 1'
need_eq "$cv_after_hr" '' 'after hash -r command -v stdout empty'
ok_keys+=('stale_hash_bypasses_hook_and_confuses_command_v')

# 9. Exported guard variable stops cross-process child bash recursion cleanly
command_not_found_handle() {
  if [[ "${DT_XGUARD:-}" == '1' ]]; then
    printf 'guard-stop:%s\n' "$1"
    return 91
  fi
  if [[ "$1" == 'dt_l1' ]]; then
    export DT_XGUARD=1
    export -f command_not_found_handle
    child_out=$("$BASH" --norc -c 'dt_l2_child' 2>"$tmp/child_err")
    child_rc=$?
    printf 'l1-got child_rc:%s child_out:%s\n' "$child_rc" "$child_out"
    return 7
  fi
  printf 'unguarded:%s\n' "$1"
  return 1
}
out_top=$(dt_l1 2>"$tmp/top_err")
rc_top=$?
export -nf command_not_found_handle 2>"$tmp/err_nf9"
unset -f command_not_found_handle
need_eq "$rc_top" '7' 'outer guard demo rc 7'
need_eq "$out_top" 'l1-got child_rc:91 child_out:guard-stop:dt_l2_child' 'guard stopped child bash recursion'
need_eq "${DT_XGUARD:-UNSET}" 'UNSET' 'guard export did not leak to outer shell'
need_eq "$(<"$tmp/top_err")" '' 'top stderr empty'
need_eq "$(<"$tmp/child_err")" '' 'child stderr empty'
ok_keys+=('exported_guard_variable_stops_cross_process_recursion')

# 10. Plain non-exported guard works for subshell forks but not visible via env
command_not_found_handle() {
  if [[ "${plain_guard:-0}" == '1' ]]; then
    printf 'pg-stop\n'
    return 88
  fi
  plain_guard=1
  dt_inner_plain 2>"$tmp/ein" >"$tmp/oin"
  prc=$?
  printf 'pg-outer-inner-rc:%s\n' "$prc"
  return 4
}
plain_guard=0
o_pg=$(dt_outer_plain 2>"$tmp/eout")
r_pg=$?
need_eq "$r_pg" '4' 'plain guard outer rc'
need_eq "$o_pg" 'pg-outer-inner-rc:88' 'outer handler stdout contains summary'
need_eq "$(<"$tmp/oin")" 'pg-stop' 'inner guard-stop stdout captured into inner file'
need_eq "$plain_guard" '0' 'plain guard assignment did not leak out'
need_eq "$(<"$tmp/eout")" '' 'plain guard outer stderr empty'
need_eq "$(<"$tmp/ein")" '' 'plain guard inner stderr empty'
unset -f command_not_found_handle
ok_keys+=('plain_guard_inherited_by_subshell_forks_only')

if [[ "${#ok_keys[@]}" -ne 10 ]]; then
  fail "expected 10 keys, got ${#ok_keys[@]}"
fi
printf '%s=true\n' "${ok_keys[@]}"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
zero_user_args_and_indirect_last_param=true
empty_name_triggers_but_slash_paths_bypass=true
pipeline_pipestatus_captures_handler_status=true
pipefail_propagates_handler_exit_status=true
errexit_uses_handler_status_with_if_exemption=true
nounset_safe_default_parameter_expansion=true
command_builtin_bypasses_function_triggers_hook=true
stale_hash_bypasses_hook_and_confuses_command_v=true
exported_guard_variable_stops_cross_process_recursion=true
plain_guard_inherited_by_subshell_forks_only=true
```

第 1 行 `zero_user_args_and_indirect_last_param=true` 验证参数个数极端值：当命令不带任何原始参数调用时，钩子里 $# 为 1、${2:-NONE} 取默认值 NONE，而间接展开 ${!#}（取编号为 $# 的位置参数，即最后一个位置参数）正好回落到 $1 也就是命令名本身；当原命令带五个参数调用时，钩子里 $# 为 6、第二个位置是原始首参、${!#} 精确是最后一个原始参数。第 2 行 `empty_name_triggers_but_slash_paths_bypass=true` 给出了钩子触发边界的清晰分界：执行空字符串命令名时钩子仍然被调用（$1 是空串，钩子返回 44 外层即得 44，且默认 stderr 被抑制所以错误文件为空）；但只要命令字词里含有斜杠（例如当前目录下的相对路径或带目录前缀的相对路径），Bash 直接按路径去 exec 文件，文件不存在时返回 127、写自己的错误诊断到 stderr，完全不调用钩子！这说明钩子只接管「PATH 搜索失败的无斜杠命令名」这一类未找到场景。

第 3、4 行 `pipeline_pipestatus_captures_handler_status=true` 与 `pipefail_propagates_handler_exit_status=true` 处理管道状态。把钩子返回 33 的缺失命令放进管道左侧，右侧用内建 read 读入并打印消费标记：管道跑完后在紧接着的下一条语句里用数组一次性复制 PIPESTATUS，得到两个元素——第 0 段状态是 33（钩子的返回值原样成为该段进程的退出码），第 1 段状态是消费端自己的 0。由于默认管道整体 $? 取最后一段状态，不开启 pipefail 时整条管道看起来是成功的（0）；而在子 shell 里 set -o pipefail 后，即使右侧消费循环依然正常读完并打印了内容，整条管道退出码也变成 33——钩子返回码通过 pipefail 向上传递。注意复制 PIPESTATUS 必须在管道结束后立刻用一条数组赋值整体完成，中间不要插入其他命令。

第 5、6 行 `errexit_uses_handler_status_with_if_exemption=true` 和 `nounset_safe_default_parameter_expansion=true` 聚焦严格模式交互。在开启 set -e 的子 shell 中：钩子返回 42 时，子 shell 在执行到下一行之前就立即退出，且退出码精确是 42（不是 1 也不是 127），后续打印语句根本没执行；钩子返回 0 时子 shell 把这条不存在的命令当成成功命令继续往下走，后续语句正常执行——这警示我们「兜底失败也 return 0」的钩子会废掉部署脚本里的 set -e 保护！而把该命令放进 if 条件里时，bash 的 errexit 豁免规则照常生效，走 else 分支且子 shell 退出码为 0。第 6 行在 set -u 子 shell 里对比：钩子内直接写裸 $2 时，因为原命令零参数而触发未绑定变量错误，钩子在执行到 return 0 之前就被中断，整条命令退出码变成 1（stderr 文件里含 unbound 诊断）；改用 ${2:-DEF} 带默认展开后则顺利输出 DEF、退出码 0、stderr 为空。这意味着下游若用「退出码等于 127」来特判命令缺失，一个因 nounset 崩掉的钩子会返回 1 让你的特判完全失效。 接着看内建命令与缓存层的交互。第 7 行 `command_builtin_bypasses_function_triggers_hook=true` 给出了 command 与函数的三角关系：当 dt_real_fn 本身就是当前 shell 里定义的函数时，直接调用走函数体（返回函数自己的 5、打印函数输出，不触发钩子）；但加上 command 前缀调用同名名字时，command 跳过了函数查找去 PATH 找外部可执行文件，外部找不到反而触发了钩子（钩子打印拦截标记并返回 0）——所以「用 command 绕开钩子」是错误直觉，它只能绕开函数和别名，绕不开钩子本身。第 8 行 `stale_hash_bypasses_hook_and_confuses_command_v=true` 实测了哈希表缓存效应：先在临时目录造一个可执行脚本并执行一次让 bash 记住它的哈希路径，随后删掉这个文件：此时 command -v 依然返回 0 并打印旧路径（它查的是哈希表不是实时磁盘）；直接执行它返回 127 并报文件不存在；即便此时已经定义了钩子，执行结果仍然是 127、空标准输出且完全没有调用钩子（stderr 不含钩子标记）——因为 bash 在哈希表里查到了路径，直接尝试 exec 那个失效路径，根本没走「PATH 搜索找不到」的钩子分支；只有执行 hash -r 清掉哈希后，command -v 才恢复返回 1 与空输出。

最后两行 `exported_guard_variable_stops_cross_process_recursion=true` 和 `plain_guard_inherited_by_subshell_forks_only=true` 把防递归保护变量的继承规律讲透并给出安全实证。第 10 行（基础子 shell 层级）展示：钩子里给未 export 的普通变量赋值 1 后再调用内层缺失命令，内层钩子通过继承的子 shell 内存看得到这个 1 并立刻走保护分支返回 88；外层钩子拿到内层返回码 88，自己返回 4，而外层 shell 里该普通变量仍是原来的 0——说明普通变量赋值能沿 fork 子 shell 链向下继承，但不会向上回流。第 9 行升级到跨外部 bash 进程（真实 exec 新解释器，只能靠环境变量传递）：外层触发第一层钩子时先 export 保护变量和 export -f 导出钩子本身，再在钩子里调用 $BASH --norc 起一个全新子 bash 执行第二层未知命令；子 bash 同时继承了钩子函数和保护变量值，第二层钩子一上来就命中保护分支打印停止标记并返回 91，完全没有继续派生第三层进程；第一层钩子捕获到子 bash 的退出码 91 与停止文本后自己返回 7。最外层实测总退出码 7、输出精确匹配两层摘要、顶层与子进程 stderr 文件全空，且外层 shell 里的保护变量仍是未设置（UNSET）——因为 export 也发生在子 shell 钩子里。这就是导出保护变量既能跨进程阻断无限递归、又不污染外层环境的完整闭环。

## 注意事项与适用边界

- 钩子函数体内严禁直接调用未确认存在的外部命令，否则会再次触发 command_not_found_handle 无限递归直至进程崩溃；优先只用内建 printf 与 return 做兜底。
- 钩子把错误诊断写到 stdout 时，即使最后 return 127 这些文字也会进入调用方捕获的数据流；诊断信息务必重定向到 stderr 或日志文件。
- 用 export -nf 取消函数导出属性时函数必须仍处于定义状态：若先执行了 unset -f 再执行 export -nf，bash 会报 not a function 并返回非零码 1。
- Python 辅助测试脚本里调用 bash 应使用 shutil.which 解析出的绝对路径或 Git Bash 固定路径并传脚本文件路径，避免裸写 bash 命令名命中 WSL 解释器。

