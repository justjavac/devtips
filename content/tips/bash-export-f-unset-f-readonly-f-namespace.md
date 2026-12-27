---
title: Bash 函数 export -f 环境编码与 unset 双命名空间只读实测
slug: bash-export-f-unset-f-readonly-f-namespace
summary: 函数导出依赖特殊环境键，反导出只断继承，只读不防导出与调用。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-14'
publishedAt: '2026-09-14'
tags:
- bash
- shell
- functions
- environment
---

在 Bash 脚本里给子进程传函数、让同名变量与函数并存、或者给关键函数加只读保护时，`export -f`、反导出、`unset` 与 `readonly -f` 的边界经常被混为一谈，结果环境键没了函数还在，或者只读保护在测试脚本里莫名失效。

`export -f` 不是把函数写进普通变量表。在 Bash 5.3.20 与 Git Bash 5.2.26 双端实测，导出函数后环境里出现的键名是带两个百分号的 `BASH_FUNC` 特殊格式，值编码了函数体。因键名含 `%` 不是合法标识符，`compgen -e` 查不到它，只有 `env` 或 `printenv` 能看到；但新起的子 `bash -c` 会自动把它还原成可调用函数。

反导出和删除函数是两条不同的路径。`export -n -f` 只去掉导出属性：当前函数照常存在和调用，只是之后新起的子 bash 不再继承。`unset -f` 则删除当前函数定义，并连带清掉环境里的函数导出编码。同名变量与函数更是两个独立命名空间：`unset` 不带 `-f` 只删变量，`unset -f` 只删函数，且重复删除不存在的函数返回码为 0。

`readonly -f` 锁住的是函数定义的删除与重定义，不是函数调用，也不是导出属性。实测只读函数仍可调用、仍可导出或反导出，但对它 `unset -f` 或重写函数体会非零报错。最坑的是 `set -e`：子 shell 内它会让失败的 `unset -f` 直接中止后续命令，可若外层把测试函数放在 `&&` 左侧调用，`set -e` 抑制会一路传进函数和子 shell，脚本反而继续往下执行。

## 操作与核心参数

下面代码在 `mktemp` 临时目录内隔离演示函数导出后子 bash 自动继承、`export -n -f` 反导出后当前保留而子进程断继承、同名变量与函数分别被 `unset` 独立删除，以及 `readonly -f` 在 `set -e` 子 shell 中拦截 `unset -f` 的行为，所有预期错误输出都重定向进临时文件检查，退出时用 `trap` 完整清理临时目录。

```bash
#!/usr/bin/env bash
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

(
    fnx() { printf 'FN=%s\n' "${1:-}"; }
    export -f fnx
    t=$("$BASH" -c 'type -t fnx' 2>"$TMPD/e1")
    o=$("$BASH" -c 'fnx arg1' 2>"$TMPD/e2")
    printf '%s,%s\n' "$t" "$o" >"$TMPD/r1"
    export -n -f fnx 2>"$TMPD/un.err"
    printf '%s,%s\n' "$(type -t fnx)" "$("$BASH" -c 'type -t fnx' 2>"$TMPD/ic.err")" >"$TMPD/r2"
) 2>"$TMPD/s1"
IFS=',' read -r t1 o1 <"$TMPD/r1"
IFS=',' read -r ct it <"$TMPD/r2"
if [[ "$t1" == "function" && "$o1" == "FN=arg1" ]]; then r_exp=true; else r_exp=false; fi
if [[ "$ct" == "function" && -z "$it" ]]; then r_unexp=true; else r_unexp=false; fi

(
    foo='V1'; foo() { printf 'FN\n'; }
    unset foo 2>"$TMPD/u1"
    declare -p foo >/dev/null 2>&1; drc=$?
    tu=$(type -t foo)
    foo='V2'; unset -f foo 2>"$TMPD/u2"
    printf '%s,%s,%s,%s\n' "$drc" "$tu" "$(type -t foo)" "$foo" >"$TMPD/r3"
) 2>"$TMPD/s3"
IFS=',' read -r drc tu tf v2 <"$TMPD/r3"
if [[ "$drc" -ne 0 && "$tu" == "function" && -z "$tf" && "$v2" == "V2" ]]; then r_ns=true; else r_ns=false; fi

(
    set -e
    rf() { printf 'RO\n'; }
    readonly -f rf
    unset -f rf 2>"$TMPD/ro_un.err"
    printf 'AFTER\n'
) >"$TMPD/ro_out" 2>"$TMPD/ro_outer.err"
rc4=$?
ro_cnt=$(grep -c readonly "$TMPD/ro_un.err" || true)
if [[ "$rc4" -ne 0 && ! -s "$TMPD/ro_out" && "$ro_cnt" -ge 1 ]]; then r_ro=true; else r_ro=false; fi

echo "export_f_child_inherits=$r_exp"
echo "unexport_keeps_local_blocks_child=$r_exp"
echo "dual_namespace_unset_independent=$r_ns"
echo "readonly_f_set_e_stops_subshell=$r_ro"
```

| 本机实测退出码与边界 | 作用对象与效果 | 本机实测退出码与边界 |
|---|---|---|
| `export -f` 函数导出开关说明 | 给指定函数打上导出标记，按 `BASH_FUNC` 加双百分号格式编码进子进程环境 | 环境键含 `%` 不进合法 shell 变量名表，`compgen -e` 查不到但 `env` 能列出 |
| `export -n -f` 反导出开关说明 | 去掉函数的导出标记，只影响后续子进程继承，不删除当前函数定义 | 当前 `type -t` 仍为函数；若函数本不存在则返回非零并报 not a function |
| `unset` 不带选项时的变量删除行为 | 默认删除同名变量绑定，不动函数命名空间里的同名函数定义 | 删除后 `declare -p` 查变量返回非零，而 `type -t` 函数类型仍在 |
| `unset -f` 函数定义删除行为边界 | 删除当前 shell 中的函数定义，连带移除该函数对应的环境导出编码 | 对不存在的函数重复执行幂等返回 0 且 stderr 为空 |
| `readonly -f` 只读函数锁定开关 | 把一个或多个函数标记为只读定义，禁止删除与重新定义函数体 | 可一次列多个名字；只读函数仍可调用，也可正常 `export -f` 或反导出 |
| `declare -F` 与 `declare -f` 查询 | 前者查询函数是否存在并输出函数名，后者输出完整函数定义文本 | 无扩展调试时 `declare -F` 输出单行函数名；函数删除后两者都查不到 |
| `type -t` 类型关键字查询输出说明 | 只输出被查询名字的类型关键字，函数时精确输出 `function` 字符串 | 变量与函数同名时因函数优先解析而显示 `function`，函数删后输出为空 |

## 并行子脚本间共享辅助函数与保护核心函数

假设你在 Git Bash 或 Linux Bash 下写一套并行测试调度脚本：父脚本定义了一批清理环境、格式化输出和生成测试参数的辅助函数，希望一批新起的子 `bash` 脚本不用逐个 `source` 公共库就能直接调用。最直接的办法是定义好函数后执行 `export -f` 导出。实测在子 `bash -c` 里用 `type -t` 查询能看到类型为函数，调用带参数函数能拿到父脚本定义的格式化结果。不过要清醒认识可移植性边界：本机 Git Bash 自带的 `sh` 实际是 bash 的 POSIX 模式，所以 `sh -c` 也能继承这些函数，而常见 Linux 发行版上 `sh` 若指向 `dash` 等非 bash 解释器，并不会识别 `BASH_FUNC` 编码格式，跨平台脚本不要拿 `sh` 继承函数当通用能力。此外导出环境在调用链里会逐代往下传，任何中间子进程如果没有主动反导出，它再拉起的孙进程也能拿到同名函数，排查环境泄漏时要沿着调用链一层层看，而不是只盯直接子进程。此外在多任务并发导出同名函数时，后导出的函数体会覆盖同名环境编码，调度器若给不同任务传同名辅助函数，最好在各自独立的子 shell 或子 bash 里分别导出，避免后一个任务改掉前一个任务子进程将要继承的函数逻辑。

当你改主意不想继续把某函数传给后续子进程时，用 `export -n -f` 而不是 `unset -f`：前者保留当前 shell 内函数照常运行，只切断对之后子进程的继承；如果连同父 shell 的函数定义也不需要了，再执行 `unset -f` 一次到位，函数定义和环境里的导出编码会一起消失。对于父脚本里名字相同的数据变量和函数，更要利用双命名空间独立的特点分别清理，删配置字符串用不带 `-f` 的 `unset`，删函数才加 `-f`，避免一刀切把另一半误删。观察状态时优先用 `type -t`、`declare -F` 和 `declare -f` 确认函数是否存在与定义内容，不要把 `compgen -e` 的输出当成函数导出与否的依据，因为带 `%` 的环境键根本不在普通 shell 变量名列表里。在自动化测试里写清理函数时，建议把每次关键步骤的 `type -t` 输出和 `env` 匹配行数记入临时日志文件，一旦测试失败可以直接回放哪一步环境编码变了、哪一步本地函数定义变了。这样也能避免把 Bash 特有的函数导入行为误当成通用环境变量行为写进跨平台文档，让其他维护者一眼分清哪些能力只在 bash 到 bash 的进程链上成立。

至于核心框架里不希望被测试用例覆盖或删掉的工具函数，可以在子 shell 隔离环境里用 `readonly -f` 加锁：锁住之后函数照常执行，别人尝试 `unset -f` 或重写函数体都会失败并收到含 `readonly` 的错误文本。在调度脚本里使用 `set -e` 时要特别小心 `unset -f` 失败的中止范围：独立子 shell 里它会让子 shell 立即以非零退出、后续标记打不出来；放进 `if` 条件判断里时 `set -e` 又被有意抑制，可以走 `else` 分支拿到失败码 1 并继续执行；而把封装了 `set -e` 逻辑的函数放到 `&&` 左边调用时，整个函数体内的 `set -e` 都会被外层条件上下文关闭。写自动化测试框架封装只读断言时，最稳的做法是让受测逻辑跑在独立子 shell 或子 bash 中，stderr 重定向到临时文件检查非空与关键字，脚本末尾统一用 `trap` 清理临时目录，既不会把预期的只读报错混进主输出流，也不会在并发重跑时残留临时目录干扰下一轮结果比对。对错误文本内容只断言非空字节数和稳定子串如只读或不能删除，不要把包含脚本路径和行号的整行报错或字节数写死，否则换一个临时目录前缀长度就会导致断言漂移。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

TMP_ROOT=$(mktemp -d)
trap 'rm -rf "$TMP_ROOT"' EXIT

out_lines=()

add_result() {
    local key="$1"
    local rc="$2"
    if [[ "$rc" -ne 0 ]]; then
        printf 'failed check: %s\n' "$key" >&2
        exit 1
    fi
    out_lines+=("${key}=true")
}

c_env_key_and_child_inherit() {
    (
        dtfn() { printf 'DT=%s\n' "${1:-none}"; }
        export -f dtfn
        cnt=$(env | LC_ALL=C grep -c '^BASH_FUNC_dtfn%%=' || true)
        val=$(printenv 'BASH_FUNC_dtfn%%' 2>"$TMP_ROOT/c1_pe.err")
        t1=$("$BASH" -c 'type -t dtfn' 2>"$TMP_ROOT/c1_t.err")
        o1=$("$BASH" -c 'dtfn childarg' 2>"$TMP_ROOT/c1_o.err")
        [[ "$cnt" == "1" && "$val" == "() {"* && "$t1" == "function" && "$o1" == "DT=childarg" ]]
    ) 2>"$TMP_ROOT/c1_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c1_sub.err" && ! -s "$TMP_ROOT/c1_pe.err" && ! -s "$TMP_ROOT/c1_t.err" && ! -s "$TMP_ROOT/c1_o.err" ]]
}

c_compgen_hides_percent_key() {
    (
        dtfn2() { printf 'D2\n'; }
        export -f dtfn2
        p_comp=$(compgen -e | LC_ALL=C grep -c '^BASH_FUNC_dtfn2' || true)
        p_env=$(env | LC_ALL=C grep -c '^BASH_FUNC_dtfn2%%=' || true)
        printenv 'BASH_FUNC_dtfn2%%' >/dev/null 2>&1
        p_pe=$?
        c_sum=$("$BASH" -c 'c=$(compgen -e | grep -c "^BASH_FUNC_dtfn2" || true); e=$(env | grep -c "^BASH_FUNC_dtfn2%%=" || true); t=$(type -t dtfn2); declare -F dtfn2 >/dev/null 2>&1; d=$?; printf "%s|%s|%s|%s" "$c" "$e" "$t" "$d"' 2>"$TMP_ROOT/c2_child.err")
        [[ "$p_comp" == "0" && "$p_env" == "1" && "$p_pe" -eq 0 && "$c_sum" == "0|1|function|0" ]]
    ) 2>"$TMP_ROOT/c2_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c2_sub.err" && ! -s "$TMP_ROOT/c2_child.err" ]]
}

c_export_n_f_keeps_local() {
    (
        dtfn3() { printf 'DT3\n'; }
        export -f dtfn3
        before=$("$BASH" -c 'type -t dtfn3' 2>"$TMP_ROOT/c3_b.err")
        export -n -f dtfn3 2>"$TMP_ROOT/c3_n.err"
        nrc=$?
        after_env=$(env | LC_ALL=C grep -c '^BASH_FUNC_dtfn3%%=' || true)
        cur_t=$(type -t dtfn3)
        cur_o=$(dtfn3)
        child_t=$("$BASH" -c 'type -t dtfn3' 2>"$TMP_ROOT/c3_ct.err")
        child_d=$("$BASH" -c 'declare -F dtfn3 >/dev/null 2>&1; printf "%s" "$?"' 2>"$TMP_ROOT/c3_cd.err")
        [[ "$before" == "function" && "$nrc" -eq 0 && "$after_env" == "0" && "$cur_t" == "function" && "$cur_o" == "DT3" && -z "$child_t" && "$child_d" == "1" ]]
    ) 2>"$TMP_ROOT/c3_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c3_sub.err" && ! -s "$TMP_ROOT/c3_n.err" ]]
}

c_unset_f_also_unexports() {
    (
        dtfn4() { printf 'DT4\n'; }
        export -f dtfn4
        pre_cnt=$(env | LC_ALL=C grep -c '^BASH_FUNC_dtfn4%%=' || true)
        unset -f dtfn4 2>"$TMP_ROOT/c4_u.err"
        urc=$?
        post_cnt=$(env | LC_ALL=C grep -c '^BASH_FUNC_dtfn4%%=' || true)
        cur_t=$(type -t dtfn4)
        child_t=$("$BASH" -c 'type -t dtfn4' 2>"$TMP_ROOT/c4_ct.err")
        [[ "$pre_cnt" == "1" && "$urc" -eq 0 && "$post_cnt" == "0" && -z "$cur_t" && -z "$child_t" ]]
    ) 2>"$TMP_ROOT/c4_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c4_sub.err" && ! -s "$TMP_ROOT/c4_u.err" ]]
}

c_var_and_fn_coexist() {
    (
        foo='V1'
        foo() { printf 'FN\n'; }
        dp=$(declare -p foo 2>"$TMP_ROOT/c5_dp.err")
        drc=$?
        tt=$(type -t foo)
        co=$(foo)
        declare -F foo >/dev/null 2>"$TMP_ROOT/c5_df.err"
        frc=$?
        [[ "$drc" -eq 0 && "$dp" == 'declare -- foo="V1"' && "$tt" == "function" && "$co" == "FN" && "$frc" -eq 0 ]]
    ) 2>"$TMP_ROOT/c5_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c5_sub.err" && ! -s "$TMP_ROOT/c5_dp.err" ]]
}

c_unset_targets_one_namespace() {
    (
        foo='V1'
        foo() { printf 'FN\n'; }
        unset foo 2>"$TMP_ROOT/c6_u1.err"
        u1=$?
        declare -p foo >/dev/null 2>&1
        dp1=$?
        t_after_u=$(type -t foo)
        c_after_u=$(foo)
        foo='V2'
        unset -f foo 2>"$TMP_ROOT/c6_u2.err"
        u2=$?
        t_after_uf=$(type -t foo)
        dp2=$(declare -p foo 2>"$TMP_ROOT/c6_dp2.err")
        [[ "$u1" -eq 0 && "$dp1" -ne 0 && "$t_after_u" == "function" && "$c_after_u" == "FN" && "$u2" -eq 0 && -z "$t_after_uf" && "$dp2" == 'declare -- foo="V2"' ]]
    ) 2>"$TMP_ROOT/c6_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c6_sub.err" && ! -s "$TMP_ROOT/c6_u1.err" && ! -s "$TMP_ROOT/c6_u2.err" ]]
}

c_unset_f_repeat_rc0() {
    (
        unset -f no_such_func_abc_9914 2>"$TMP_ROOT/c7_e1"
        r1=$?
        f_once() { printf 'X\n'; }
        unset -f f_once 2>"$TMP_ROOT/c7_e2"
        r2=$?
        unset -f f_once 2>"$TMP_ROOT/c7_e3"
        r3=$?
        tt=$(type -t f_once)
        [[ "$r1" -eq 0 && "$r2" -eq 0 && "$r3" -eq 0 && -z "$tt" && ! -s "$TMP_ROOT/c7_e1" && ! -s "$TMP_ROOT/c7_e2" && ! -s "$TMP_ROOT/c7_e3" ]]
    ) 2>"$TMP_ROOT/c7_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c7_sub.err" ]]
}

c_readonly_f_survives_unset() {
    (
        rfn() { printf 'ro1\n'; }
        readonly -f rfn 2>"$TMP_ROOT/c8_ro.err"
        unset -f rfn 2>"$TMP_ROOT/c8_un.err"
        urc=$?
        tt=$(type -t rfn)
        co=$(rfn)
        has_ro=$(grep -c 'readonly' "$TMP_ROOT/c8_un.err" || true)
        has_cu=$(grep -c 'cannot unset' "$TMP_ROOT/c8_un.err" || true)
        esz=$(wc -c <"$TMP_ROOT/c8_un.err" | tr -d ' ')
        [[ "$urc" -eq 1 && "$tt" == "function" && "$co" == "ro1" && "$has_ro" -ge 1 && "$has_cu" -ge 1 && "$esz" -gt 0 ]]
    ) 2>"$TMP_ROOT/c8_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c8_sub.err" && ! -s "$TMP_ROOT/c8_ro.err" ]]
}

c_readonly_f_redefine_rejected() {
    (
        rfn2() { printf 'old\n'; }
        readonly -f rfn2 2>"$TMP_ROOT/c9_ro.err"
        { rfn2() { printf 'new\n'; }; } 2>"$TMP_ROOT/c9_re.err"
        rrc=$?
        still=$(rfn2)
        has_ro=$(grep -c 'readonly' "$TMP_ROOT/c9_re.err" || true)
        lst=$(readonly -f 2>"$TMP_ROOT/c9_ls.err")
        [[ "$rrc" -ne 0 && "$still" == "old" && "$has_ro" -ge 1 && "$lst" == *rfn2* ]]
    ) 2>"$TMP_ROOT/c9_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/c9_sub.err" ]]
}

c_readonly_f_set_e_stops() {
    (
        set -e
        rfn3() { printf 'ro3\n'; }
        readonly -f rfn3
        unset -f rfn3 2>"$TMP_ROOT/c10_un.err"
        printf 'AFTER_UNSET_MARKER\n'
    ) >"$TMP_ROOT/c10_out" 2>"$TMP_ROOT/c10_outer.err"
    local rc=$?
    local out_sz err_sz ro_cnt
    out_sz=$(wc -c <"$TMP_ROOT/c10_out" | tr -d ' ')
    err_sz=$(wc -c <"$TMP_ROOT/c10_outer.err" | tr -d ' ')
    ro_cnt=$(grep -c 'readonly' "$TMP_ROOT/c10_un.err" || true)
    [[ "$rc" -ne 0 && "$out_sz" == "0" && "$err_sz" == "0" && "$ro_cnt" -ge 1 ]]
}

c_env_key_and_child_inherit; add_result bash_export_f_child_inherits $?
c_compgen_hides_percent_key; add_result bash_env_key_not_in_compgen $?
c_export_n_f_keeps_local; add_result bash_unexport_keeps_current_fn $?
c_unset_f_also_unexports; add_result bash_unset_f_also_unexports $?
c_var_and_fn_coexist; add_result bash_var_and_fn_coexist $?
c_unset_targets_one_namespace; add_result bash_unset_targets_one_namespace $?
c_unset_f_repeat_rc0; add_result bash_unset_f_repeat_rc0 $?
c_readonly_f_survives_unset; add_result bash_readonly_f_survives_unset $?
c_readonly_f_redefine_rejected; add_result bash_readonly_f_redefine_rejected $?
c_readonly_f_set_e_stops; add_result bash_readonly_f_set_e_stops $?

if [[ "${#out_lines[@]}" -ne 10 ]]; then
    exit 1
fi
printf '%s\n' "${out_lines[@]}"
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bash_export_f_child_inherits=true
bash_env_key_not_in_compgen=true
bash_unexport_keeps_current_fn=true
bash_unset_f_also_unexports=true
bash_var_and_fn_coexist=true
bash_unset_targets_one_namespace=true
bash_unset_f_repeat_rc0=true
bash_readonly_f_survives_unset=true
bash_readonly_f_redefine_rejected=true
bash_readonly_f_set_e_stops=true
```

![Bash 函数 export -f 环境编码与 unset 双命名空间只读实测 终端实测输出截图](/images/bash-export-f-unset-f-readonly-f-namespace-output.png)

第一、二组先把 `export -f` 的环境编码机制看穿。`bash_export_f_child_inherits=true` 在子 shell 里定义函数 `dtfn` 并导出后，`env` 里以 `BASH_FUNC_dtfn%%` 环境键开头的行数精确为 1，`printenv` 按完整键名取值非空且以函数体起始字符开头；新起的子 `"$BASH" -c` 里 `type -t dtfn` 输出 `function`，带参数调用 `childarg` 精确返回带参数拼接的格式化文本，所有子进程 stderr 文件大小都是 0。`bash_env_key_not_in_compgen=true` 揭示了为什么用变量列表查不到它：父 shell 里 `compgen -e` 匹配该键的数量是 0，而 `env` 匹配是 1、`printenv` 返回码是 0；子 bash 里同样 `compgen -e` 计数为 0、`env` 计数为 1，同时 `type -t` 为函数且 `declare -F` 返回码 0。原因是 `%` 不是合法标识符字符，Bash 启动时专门拦截这种环境编码项转成函数，不把它放进普通变量表。

第三到第七组对比反导出、删函数和双命名空间。`bash_unexport_keeps_current_fn=true` 先确认导出时子 bash 能看到函数，执行 `export -n -f` 返回码为 0 后，环境里对应编码行数变成 0，当前 shell 的 `type -t` 仍是函数且调用输出不变，但新起子 bash 的 `type -t` 输出为空字符串、`declare -F` 返回码为 1。`bash_unset_f_also_unexports=true` 则验证 `unset -f` 的连带清理：导出状态下环境编码行数为 1，执行一次 `unset -f` 返回码 0 后，环境编码行数直接变 0，当前和子 bash 的函数类型查询都为空，无需先反导出。

`bash_var_and_fn_coexist=true` 证明同名变量 `foo` 和同名函数可以同时存在：`declare -p foo` 输出精确为变量声明格式而 `type -t foo` 输出函数、`foo` 执行的是函数体，`declare -F` 返回 0。`bash_unset_targets_one_namespace=true` 把它们拆开验证：先 `unset foo` 后 `declare -p foo` 返回非零但函数仍可调用输出 `FN`；再赋回同名变量 `V2` 后执行 `unset -f foo`，函数类型查询变空串而 `declare -p` 读回变量值 `V2` 完好无损。`bash_unset_f_repeat_rc0=true` 确认对不存在的名字执行 `unset -f` 返回码 0 且 stderr 为 0 字节，删除已存在函数后再删一次同样返回 0，清理脚本可以放心重复调用。

最后三组验证 `readonly -f` 的保护范围与 `set -e` 交互。`bash_readonly_f_survives_unset=true` 把只读函数加锁后执行 `unset -f`，返回码精确为 1，stderr 重定向进临时文件后非空、同时包含 `readonly` 与 `cannot unset` 子串；失败后子 shell 继续执行，函数类型仍是函数且调用仍输出原结果。`bash_readonly_f_redefine_rejected=true` 把重新定义包在命令组里重定向 stderr 后，返回码非零，原函数体依旧生效，且 `readonly -f` 不带参数列出只读函数时输出里能查到该函数名。`bash_readonly_f_set_e_stops=true` 在 `set -e` 子 shell 中执行失败的 `unset -f`：子 shell 非零退出，后面的 `AFTER` 标记完全没有写进 stdout 文件，stdout 文件大小为 0，重定向到内部文件的 stderr 里仍能看到 `readonly` 报错，而外层子 shell 重定向文件保持 0 字节。这里测试脚本特意用独立命令调用检查函数而不用 `&&` 串联，正是为了防止外层条件上下文把 `set -e` 抑制带进子 shell。

## 常见报错与排查对照

下面这张表汇总了在 Bash 5.2 与 5.3 实测函数导出、反导出、删除和只读保护时最容易碰到的现象与常见误解，按触发原因给出对应的退出码特征、stderr 关键字特征以及稳妥的处理办法，方便在写并行调度或函数清理脚本时对照排障。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `compgen -e` 查不到已导出函数的环境键 | 导出名含两个百分号，不是合法 shell 变量标识符，不进入普通变量名枚举 | 改用 `env` 匹配前缀或 `printenv` 加完整键名验证导出编码是否存在 |
| 反导出后当前 shell 调用函数以为会报找不到 | `export -n -f` 只取消导出属性，不会删除当前 shell 的函数定义 | 预期它只影响后续子进程；若要连同本地定义一起删，使用 `unset -f` |
| 删除同名变量后函数也跟着不见了 | 误用了带 `-f` 的 `unset` 或在子 shell 外变量函数混写检查命令 | 删变量用 `unset 名字`，删函数用 `unset -f 名字`，并用 `type -t` 与 `declare -p` 分别核对 |
| 重复清理不存在的函数导致脚本中断 | 脚本开启了 `set -e`，把本可幂等的清理命令放在无保护位置 | `unset -f` 本身对缺失函数返回 0；若是 `export -n -f` 对缺失函数返回非零，需加条件或容忍处理 |
| 只读函数执行 `unset -f` 后测试主进程退出 | 在未隔离的子 shell 或未捕获返回码的 `set -e` 主脚本里直接测试只读约束 | 放进 `( ... )` 子 shell 并保存返回码，stderr 重定向到临时文件断言非空和关键字 |
| 只读函数仍然能被子进程继承，以为加锁阻止导出 | `readonly -f` 只锁定义删除和重定义，不限制导出属性与函数执行 | 不想被继承应配合 `export -n -f` 反导出，而不是依赖 `readonly -f` |
| 子 shell 里开 `set -e` 后失败命令却继续往下跑 | 封装函数被放在 `&&` 左侧或 `if` 条件里调用，Bash 将 `set -e` 抑制传入内部 | 独立语句调用被测函数再读 `$?`，或改在 `if` 条件内显式处理非零返回 |
| 在非 bash 的 `sh` 下指望继承导出函数 | Linux 上 `sh` 常链接到 dash 等非 bash shell，不认 bash 函数编码格式 | 子脚本显式用 `bash -c` 调用，或改为导出普通环境变量传参并 `source` 函数库 |

## 跨代继承链、条件抑制规则与导出只读组合

基础部分分别看了单个命令的直接效果，进阶把视线放到跨越多代子进程的继承链、同名变量与函数同时导出到环境、只读函数的导出属性变化，以及 `set -e` 在不同调用上下文里何时被抑制。

进阶脚本所有子 shell 都把标准错误重定向进 `mktemp -d` 临时目录里的文件，临时目录通过 `trap` 在脚本退出时兜底删除，全程不往主脚本 stderr 漏一个字节，所有检查输出统一汇总为十行布尔断言结果。

```bash
#!/usr/bin/env bash

TMP_ROOT=$(mktemp -d)
trap 'rm -rf "$TMP_ROOT"' EXIT

out_lines=()

add_result() {
    local key="$1"
    local rc="$2"
    if [[ "$rc" -ne 0 ]]; then
        printf 'failed check: %s\n' "$key" >&2
        exit 1
    fi
    out_lines+=("${key}=true")
}

c_sh_posix_inherits() {
    (
        dtsh() { printf 'DTSH=%s\n' "${1:-}"; }
        export -f dtsh
        sh_t=$(sh -c 'type -t dtsh' 2>"$TMP_ROOT/a1_st.err")
        sh_o=$(sh -c 'dtsh ok' 2>"$TMP_ROOT/a1_so.err")
        sh_b=$(sh -c 'printf "%s" "${BASH_VERSION:+bash}"' 2>"$TMP_ROOT/a1_sb.err")
        [[ "$sh_t" == "function" && "$sh_o" == "DTSH=ok" && "$sh_b" == "bash" ]]
    ) 2>"$TMP_ROOT/a1_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a1_sub.err" && ! -s "$TMP_ROOT/a1_st.err" && ! -s "$TMP_ROOT/a1_so.err" ]]
}

c_multiline_env_format() {
    (
        multi_fn() {
            local x='a b'
            printf 'line1:%s\n' "$x"
            printf 'line2:%s\n' "${1-}"
        }
        export -f multi_fn
        v=$(printenv 'BASH_FUNC_multi_fn%%' 2>"$TMP_ROOT/a2_pe.err")
        out=$("$BASH" -c 'multi_fn ZZ' 2>"$TMP_ROOT/a2_ch.err")
        exp=$'line1:a b\nline2:ZZ'
        [[ "$v" == "() {"* && "$v" == *$'\n'* && "$v" == *printf* && "$out" == "$exp" ]]
    ) 2>"$TMP_ROOT/a2_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a2_sub.err" && ! -s "$TMP_ROOT/a2_ch.err" ]]
}

c_unexport_missing_vs_unset_missing() {
    (
        export -n -f no_such_unexport_zz 2>"$TMP_ROOT/a3_en.err"
        erc=$?
        unset -f no_such_unexport_zz 2>"$TMP_ROOT/a3_un.err"
        urc=$?
        cnt_nf=$(grep -c 'not a function' "$TMP_ROOT/a3_en.err" || true)
        esz=$(wc -c <"$TMP_ROOT/a3_en.err" | tr -d ' ')
        [[ "$erc" -ne 0 && "$cnt_nf" -ge 1 && "$esz" -gt 0 && "$urc" -eq 0 && ! -s "$TMP_ROOT/a3_un.err" ]]
    ) 2>"$TMP_ROOT/a3_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a3_sub.err" ]]
}

c_var_and_fn_separate_env_entries() {
    (
        foo='V1'
        foo() { printf 'FN\n'; }
        export foo
        export -f foo
        ev=$(env | LC_ALL=C grep -c '^foo=V1$' || true)
        ef=$(env | LC_ALL=C grep -c '^BASH_FUNC_foo%%=' || true)
        before=$("$BASH" -c 'printf "%s|%s|%s" "$foo" "$(type -t foo)" "$(foo)"' 2>"$TMP_ROOT/a4_cb.err")
        unset foo 2>"$TMP_ROOT/a4_u.err"
        ef_after=$(env | LC_ALL=C grep -c '^BASH_FUNC_foo%%=' || true)
        after=$("$BASH" -c 'printf "%s|%s|%s" "${foo-unset}" "$(type -t foo)" "$(foo)"' 2>"$TMP_ROOT/a4_ca.err")
        [[ "$ev" == "1" && "$ef" == "1" && "$before" == "V1|function|FN" && "$ef_after" == "1" && "$after" == "unset|function|FN" ]]
    ) 2>"$TMP_ROOT/a4_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a4_sub.err" && ! -s "$TMP_ROOT/a4_cb.err" && ! -s "$TMP_ROOT/a4_ca.err" ]]
}

c_readonly_fn_export_unexport_allowed() {
    (
        rf() { printf 'rf_out\n'; }
        readonly -f rf
        export -f rf 2>"$TMP_ROOT/a5_e1.err"
        r1=$?
        child_yes=$("$BASH" -c 'type -t rf' 2>"$TMP_ROOT/a5_c1.err")
        export -n -f rf 2>"$TMP_ROOT/a5_e2.err"
        r2=$?
        child_no=$("$BASH" -c 'type -t rf' 2>"$TMP_ROOT/a5_c2.err")
        local_t=$(type -t rf)
        local_o=$(rf)
        [[ "$r1" -eq 0 && "$child_yes" == "function" && "$r2" -eq 0 && -z "$child_no" && "$local_t" == "function" && "$local_o" == "rf_out" ]]
    ) 2>"$TMP_ROOT/a5_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a5_sub.err" && ! -s "$TMP_ROOT/a5_e1.err" && ! -s "$TMP_ROOT/a5_e2.err" ]]
}

c_no_set_e_continues_after_failed_unset() {
    (
        r7() { printf 'ro7\n'; }
        readonly -f r7
        printf 'BEFORE_UNSET\n'
        unset -f r7 2>"$TMP_ROOT/a6_un.err"
        urc=$?
        printf 'AFTER_UNSET:%s\n' "$urc"
        printf 'CALL:%s\n' "$(r7)"
    ) >"$TMP_ROOT/a6_out" 2>"$TMP_ROOT/a6_outer.err"
    local rc=$?
    local has_before has_after has_call
    has_before=$(grep -c '^BEFORE_UNSET$' "$TMP_ROOT/a6_out" || true)
    has_after=$(grep -c '^AFTER_UNSET:1$' "$TMP_ROOT/a6_out" || true)
    has_call=$(grep -c '^CALL:ro7$' "$TMP_ROOT/a6_out" || true)
    [[ "$rc" -eq 0 && "$has_before" == "1" && "$has_after" == "1" && "$has_call" == "1" && ! -s "$TMP_ROOT/a6_outer.err" ]]
}

c_set_e_if_condition_suppresses_abort() {
    (
        set -e
        rfo() { printf 'rfo\n'; }
        readonly -f rfo
        if unset -f rfo 2>"$TMP_ROOT/a7_if.err"; then
            printf 'UNEXPECTED_THEN\n'
        else
            printf 'IN_ELSE_RC=%s\n' "$?"
        fi
        printf 'STILL_ALIVE:%s\n' "$(rfo)"
    ) >"$TMP_ROOT/a7_out" 2>"$TMP_ROOT/a7_outer.err"
    local rc=$?
    local c_else c_alive c_bad
    c_else=$(grep -c '^IN_ELSE_RC=1$' "$TMP_ROOT/a7_out" || true)
    c_alive=$(grep -c '^STILL_ALIVE:rfo$' "$TMP_ROOT/a7_out" || true)
    c_bad=$(grep -c 'UNEXPECTED_THEN' "$TMP_ROOT/a7_out" || true)

    local inner_helper
    inner_helper() {
        (
            set -e
            unset -f r7_ctx 2>"$TMP_ROOT/a7_ctx_un.err"
            printf 'CTX_MARKER\n'
        )
    }
    (
        r7_ctx() { printf 'x\n'; }
        readonly -f r7_ctx
        inner_helper >"$TMP_ROOT/a7_plain.out" 2>"$TMP_ROOT/a7_plain.err"
        printf '%s' "$?" >"$TMP_ROOT/a7_plain.rc"
        inner_helper >"$TMP_ROOT/a7_and.out" 2>"$TMP_ROOT/a7_and.err" && :
        printf '%s' "$?" >"$TMP_ROOT/a7_and.rc"
    ) 2>"$TMP_ROOT/a7_wrap.err"
    local plain_rc and_rc plain_sz and_marker_cnt
    plain_rc=$(cat "$TMP_ROOT/a7_plain.rc")
    and_rc=$(cat "$TMP_ROOT/a7_and.rc")
    plain_sz=$(wc -c <"$TMP_ROOT/a7_plain.out" | tr -d ' ')
    and_marker_cnt=$(grep -c '^CTX_MARKER$' "$TMP_ROOT/a7_and.out" || true)
    [[ "$rc" -eq 0 && "$c_else" == "1" && "$c_alive" == "1" && "$c_bad" == "0" && ! -s "$TMP_ROOT/a7_outer.err" ]]
    [[ "$plain_rc" -ne 0 && "$plain_sz" == "0" && "$and_rc" -eq 0 && "$and_marker_cnt" == "1" && ! -s "$TMP_ROOT/a7_wrap.err" ]]
}

c_chain_cut_at_unexport() {
    local child_script="$TMP_ROOT/chain_child.sh"
    cat >"$child_script" <<'EOF'
#!/usr/bin/env bash
t1=$(type -t chain_fn)
c1=$(chain_fn from_child1)
g1=$("$BASH" -c 'type -t chain_fn' 2>/dev/null)
export -n -f chain_fn
t2=$(type -t chain_fn)
g2=$("$BASH" -c 'type -t chain_fn' 2>/dev/null)
printf '%s|%s|%s|%s|%s' "$t1" "$c1" "$g1" "$t2" "$g2"
EOF
    (
        chain_fn() { printf 'CF=%s\n' "${1:-}"; }
        export -f chain_fn
        summary=$("$BASH" "$child_script" 2>"$TMP_ROOT/a8_ch.err")
        local_t=$(type -t chain_fn)
        [[ "$summary" == "function|CF=from_child1|function|function|" && "$local_t" == "function" ]]
    ) 2>"$TMP_ROOT/a8_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a8_sub.err" && ! -s "$TMP_ROOT/a8_ch.err" ]]
}

c_declare_f_vs_capf_type_t() {
    (
        dfn='VAR_KEEP'
        dfn() { printf 'body_token_xyz\n'; }
        outF=$(declare -F dfn 2>"$TMP_ROOT/a9_f1.err")
        rf1=$?
        decl=$(declare -f dfn 2>"$TMP_ROOT/a9_f2.err")
        rf2=$?
        tt=$(type -t dfn)
        lines_n=$(printf '%s\n' "$decl" | wc -l | tr -d ' ')
        unset -f dfn
        decl_gone=$(declare -f dfn 2>"$TMP_ROOT/a9_f3.err")
        rf3=$?
        [[ "$rf1" -eq 0 && "$outF" == "dfn" && "$rf2" -eq 0 && "$tt" == "function" && "$decl" == dfn\ \(\)* && "$decl" == *body_token_xyz* && "$lines_n" -gt 2 && "$rf3" -ne 0 && -z "$decl_gone" && "$dfn" == "VAR_KEEP" ]]
    ) 2>"$TMP_ROOT/a9_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a9_sub.err" ]]
}

c_multi_readonly_both_protected() {
    (
        fa() { printf 'A\n'; }
        fb() { printf 'B\n'; }
        readonly -f fa fb 2>"$TMP_ROOT/a10_ro.err"
        rrc=$?
        unset -f fa 2>"$TMP_ROOT/a10_ua.err"
        ura=$?
        { fb() { printf 'B2\n'; }; } 2>"$TMP_ROOT/a10_rb.err"
        rrb=$?
        lst=$(readonly -f 2>"$TMP_ROOT/a10_ls.err")
        [[ "$rrc" -eq 0 && "$ura" -ne 0 && "$rrb" -ne 0 && "$(fa)" == "A" && "$(fb)" == "B" && "$lst" == *fa* && "$lst" == *fb* ]]
    ) 2>"$TMP_ROOT/a10_sub.err"
    local rc=$?
    [[ "$rc" -eq 0 && ! -s "$TMP_ROOT/a10_sub.err" && ! -s "$TMP_ROOT/a10_ro.err" ]]
}

c_sh_posix_inherits; add_result adv_sh_posix_mode_inherits_fn $?
c_multiline_env_format; add_result adv_env_value_multiline_format $?
c_unexport_missing_vs_unset_missing; add_result adv_unexport_missing_rc_differs $?
c_var_and_fn_separate_env_entries; add_result adv_dual_namespace_env_entries $?
c_readonly_fn_export_unexport_allowed; add_result adv_readonly_fn_export_still_allowed $?
c_no_set_e_continues_after_failed_unset; add_result adv_no_set_e_continues_after_error $?
c_set_e_if_condition_suppresses_abort; add_result adv_set_e_context_suppression $?
c_chain_cut_at_unexport; add_result adv_inherit_chain_cut_at_unexport $?
c_declare_f_vs_capf_type_t; add_result adv_declare_f_capf_type_t_roles $?
c_multi_readonly_both_protected; add_result adv_multi_readonly_both_protected $?

if [[ "${#out_lines[@]}" -ne 10 ]]; then
    exit 1
fi
printf '%s\n' "${out_lines[@]}"
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_sh_posix_mode_inherits_fn=true
adv_env_value_multiline_format=true
adv_unexport_missing_rc_differs=true
adv_dual_namespace_env_entries=true
adv_readonly_fn_export_still_allowed=true
adv_no_set_e_continues_after_error=true
adv_set_e_context_suppression=true
adv_inherit_chain_cut_at_unexport=true
adv_declare_f_capf_type_t_roles=true
adv_multi_readonly_both_protected=true
```

前三项从解释器身份、环境值格式和失败退出码差异三个角度补齐基础认知。`adv_sh_posix_mode_inherits_fn=true` 在本机实测 `sh -c` 能看到导出函数的 `type -t` 为函数并正确调用返回格式化参数，同时检查 `BASH_VERSION` 非空确认这台机器上的 `sh` 确实是 bash 的 POSIX 模式；这只是本机 Git Bash 与 bash 环境事实，换到 `sh` 指向 `dash` 的系统上结论不成立。`adv_env_value_multiline_format=true` 定义含 `local` 变量和两行 `printf` 的多行函数并导出，`printenv` 取出的值以 `() {` 开头、包含真实换行字符与函数体里的 `printf` 命令，子 bash 调用后返回的两行文本与预期逐字符一致，说明环境变量里编码的就是完整多行函数定义文本。`adv_unexport_missing_rc_differs=true` 对同一个不存在的名字先跑 `export -n -f` 再跑 `unset -f`：前者返回码非零、stderr 非空且含 `not a function`；后者返回码精确为 0 且 stderr 为空。同样是对缺失名字清理，两条命令的退出码契约截然不同。

第四、五项揭示双命名空间在环境层的并存与只读函数的可导出性。`adv_dual_namespace_env_entries=true` 给同名变量 `foo` 同时执行普通 `export` 和 `export -f`：环境里既有一行普通变量赋值，又有一行 `BASH_FUNC` 函数编码，两个键互不覆盖，子 bash 里同时读到变量值 `V1`、函数类型和函数调用输出。随后在当前子 shell 执行 `unset foo` 删掉变量，环境里函数编码行数依然是 1，新子 bash 里变量已查不到而函数仍可正常调用。`adv_readonly_fn_export_still_allowed=true` 对 `readonly -f` 函数先执行 `export -f` 返回码 0、子进程能继承，再执行 `export -n -f` 也返回码 0、子进程不再继承，而当前函数本身依然可调用并返回原输出。这清楚说明只读锁锁的是函数定义体而非导出标志位。

第六、七项把 `set -e` 的中止与豁免规则做成对照实验。`adv_no_set_e_continues_after_error=true` 在不加 `set -e` 的子 shell 里，失败的 `unset -f` 返回码被当场捕获为 1，子 shell 没有中止，随后照常打印后置标记与只读函数调用结果，整个子 shell 最终退出码为 0、外层 stderr 文件为 0 字节。`adv_set_e_context_suppression=true` 同时验证两种 `set -e` 豁免机制：其一是在 `set -e` 子 shell 内把失败的 `unset -f` 放进 `if` 条件，子 shell 不走中止而走 `else` 分支拿到条件返回码 1，随后打印存活标记，子 shell 退出码为 0；其二是定义内部带 `set -e` 和 `unset -f` 的辅助函数，单独作为普通语句调用时内部 `set -e` 生效、子 shell 非零退出且标记未打印，而把同一函数放到 `&&` 左侧调用时，内部 `set -e` 被抑制，子 shell 继续执行打印了标记并返回 0。Bash 手册里关于条件列表抑制 `errexit` 的抽象条款，在这里变成了可直接复现的实测结果。

最后三项看跨代继承、观察命令分工与批量只读。`adv_inherit_chain_cut_at_unexport=true` 在父层导出函数后把调用链交给子 bash 脚本文件：子 bash 自己类型为函数、调用拿到父定义格式，且在反导出之前它再起的孙 bash 也能继承到该函数，说明从环境导入的函数默认带着导出属性；一旦子 bash 执行 `export -n -f`，子 bash 自己仍有函数而孙 bash 的类型查询变成空，继承链恰好在反导出节点被剪断，父层函数不受子层反导出影响。`adv_declare_f_capf_type_t_roles=true` 对比三个观察命令：无扩展调试选项时 `declare -F` 标准输出精确只有一行函数名，`type -t` 输出函数类型关键字，`declare -f` 输出以函数名加括号起始的完整多行函数体并包含函数体标记文本；删除函数后 `declare -f` 返回非零且输出为空，同名变量仍原样保留。`adv_multi_readonly_both_protected=true` 一次给两个函数加只读锁后，`readonly -f` 列表同时含两者名字，删其中一个失败、重定义另一个也失败，两个原函数体照常输出原结果，对应 stderr 文件均捕获了错误且没有外漏。

## 注意事项与适用边界

- 本文在 Bash 5.3.20 与 Git Bash 5.2.26 双端实测一致；`BASH_FUNC` 环境格式属于 bash 私有约定，不能指望 dash 等其它 shell 按 bash 语义解释。
- 把敏感值拼进导出函数体再 `export -f` 会让它以明文进入子进程环境，同权限进程可通过环境接口枚举读取；秘密信息请改用受限权限文件描述符或专用密钥管理通道传递，并在用后及时反导出清理。
- 在 `set -e` 主脚本里测试只读失败时，不仅要放进子 shell 隔离，还要避免把封装函数直接放在 `&&` 左侧或 `if` 条件中调用，否则条件上下文会抑制内部 `set -e` 造成假通过。
- `readonly -f` 只在当前 shell 会话及其子 shell 内保护函数定义不被改删，不会阻止你显式关闭当前会话再开新 shell；跨脚本真正需要防篡改应靠文件权限和版本校验，而非只读锁。

