---
title: Bash declare 整数大小写只读导出属性与不可撤销避坑
slug: bash-declare-flags-int-case-readonly-export
summary: 函数内 declare 默认局部，-i 赋值触发算术求值，-r 只读属性不能用 +r 撤销，-x 可用 +x 取消导出。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-19'
publishedAt: '2026-09-19'
tags:
- bash
- shell
- declare
- variables
---

Bash 内建命令 declare 不只是「声明一个变量」，而是给变量挂上持续生效的属性标志；它的函数内默认局部作用域、整数算术求值、自动大小写转换、只读不可撤销以及导出可逆性都有严格规则，理解这些规则能直接避开脚本里的静默变量归零与重入报错。

第一个反直觉点来自作用域。在脚本顶层执行 declare 声明的是全局变量，但把同一句 declare 写进函数体却不加 -g 选项时，它等价于 local，只在本次函数调用内生效，函数返回后变量即被销毁；想让函数内声明的变量写回全局作用域，必须显式加 -g。这与不少开发者「declare 就是声明全局变量」的印象正好相反，也是函数里明明 declare 了配置变量、外部读出来全是空字符串的常见根源。typeset 则是 declare 的同义命令，在顶层声明的普通字符串变量用 `declare -p` 打印时标志字段都是 `--`。另外要注意 local 在纯脚本顶层调用会报「只能在函数内使用」并返回非零状态，而在函数派生的子 shell 上下文里 local 仍被视为处于函数环境，所以验证顶层行为要在真正的非函数上下文里做。

第二类属性会在后续每次赋值时持续改变变量行为。挂上整数属性 -i 后，变量不再保存原始文本而是变成算术求值目标：赋入 `'iv + 5'` 会把当前数值加 5 算出结果，赋入十六进制字面量或进制表示法字符串会换算成十进制整数，赋入一个未定义的标识符字符串则把它当变量名解析、未定义变量按 0 参与运算后静默得到整数 0；一旦开启 set -u 严格模式，引用未绑定标识符会直接报 unbound variable 错误并以退出码 1 终止非交互式子 shell。属性修改时机也值得记住：对已存值的普通变量补加 `declare -i` 并不会立刻把旧字符串重算成数字，而是等下一次赋值才按算术规则求值。大小写属性 `-u`、`-l` 与词首大写属性 `-c` 同样持久作用于每次赋值，且都可以用对应的 `+` 号选项移除；唯独只读属性 `-r` 一旦挂上就无法用 `declare +r` 移除，也不能重新赋值或 unset。

第三类边界围绕导出、重放与版本一致性。导出属性 `-x` 与 export 等价，决定变量是否进入新启动子进程的环境块；`declare +x` 或 `export -n` 只取消导出属性而保留当前 shell 里的变量值，后续子进程读不到但本 shell 仍读得到，这与直接 unset 删除变量截然不同。`declare -p` 输出的不只是一段状态文本，而是一条完整的 Bash 赋值声明命令，可以用变量名替换配合 eval 重放复制数组和属性——但也正因为如此，它会把只读属性一并复制给新变量，且只应对可信的固定变量名使用 eval。本篇在 runner 使用的 Bash 5.3.20 与独立 Git Bash 5.2.26 两个版本上分别实测并做了六组核心用例交叉比对，确认文中结论在两个版本上完全一致。数组间接引用 nameref 属于另一个独立主题，本篇不展开。

## 操作与核心参数

下面这段脚本在 Git Bash 5.2.26 上直接执行（同样兼容 5.3.20），依次演示函数内 declare 与 -g 的作用域差异、整数属性算术求值、大小写转换值、子 shell 内只读加 +r 与 unset 的非零退出码、组合标志输出以及取消导出后的父子进程差异。所有预期报错的 stderr 都在内存里捕获，主进程标准错误保持全空。

```bash
#!/usr/bin/env bash

demo_scope() {
  declare local_v="inside"
  declare -g global_v="global_val"
}
demo_scope
echo "scope: local=${local_v:-NOT_SET} global=$global_v"

declare -i n=10
n='n + 5'; a1=$n
n='0x10'; a2=$n
n='unknown_ident_xyz'; a3=$n
echo "int_eval: after_inc=$a1 after_hex=$a2 unknown_str=$a3"

declare -u mode='dev'
mode='Prod'
declare -l lower_v='AbC'
declare -c cap='hELLO wORLD'
echo "case_flags: upper=$mode lower=$lower_v capcase='$cap'"

pr_msg=$( ( declare -r ro_val=42; declare +r ro_val ) 2>&1 >/dev/null )
pr_rc=$?
un_msg=$( ( declare -r ro_val=42; unset ro_val ) 2>&1 >/dev/null )
un_rc=$?
err_captured=$([[ -n "$pr_msg" && -n "$un_msg" ]] && echo yes || echo no)
echo "readonly_irrevocable: plus_r_rc=$pr_rc unset_rc=$un_rc stderr_captured=$err_captured"

declare -rx const_env='42'
echo "combined_declare_p: $(declare -p const_env)"

declare -x exp_v='keep_me'
declare +x exp_v
child_val=$(bash -c 'printf %s "${exp_v:-MISSING}"')
echo "export_reversible: parent=$exp_v child=$child_val"

arr=('a b' 20 30)
arr_copy=("${arr[@]}")
bad_copy=$arr
echo "array_copy: good_len=${#arr_copy[@]} bad_scalar=$bad_copy"

if declare -p definitely_not_declared_var >/dev/null 2>&1; then
  echo "unexpected_exists"
else
  echo "declare_p_missing_detected_rc=nonzero"
fi
exit 0
```

| 实测结果与可撤销边界 | 作用与属性持久性 | 实测结果与可撤销边界 |
|---|---|---|
| 函数内 `declare` 与 `-g` 选项 | 函数内默认只声明当前函数局部变量，加 `-g` 才写全局作用域 | 函数返回后局部变量在外部不可见；`-g` 变量在函数外可直接读取，脚本顶层 `declare` 即全局 |
| 整数属性 `-i` 与 `+i` 属性增删 | 赋值时按 Bash 算术表达式求值并存十进制结果；`+i` 移除整数属性 | 支持十六进制与进制换算；未知标识符无 nounset 时算为 0；已有值加 `-i` 当次不重算 |
| 大小写属性 `-u`、`-l`、`-c` | 每次赋值分别转全大写、全小写、各词首字母大写其余小写 | 初始赋值与后续每次赋值都转换；`-u` 与 `-l` 后设者生效；`+u`、`+l`、`+c` 均可移除 |
| 只读属性 `-r` 与 `readonly` | 锁定变量值与只读属性，禁止重新赋值与删除变量 | 赋值、`unset`、`declare +r` 均返回退出码 1；属性保留到当前 shell 或子 shell 进程退出 |
| 导出属性 `-x` 与 `export -n` | 将变量放入新子进程环境块；`declare +x` 与 `export -n` 取消导出 | 取消导出后本 shell 值不变但新子进程环境无此变量；`unset` 则把当前值也一起删除 |
| 声明重放打印命令 `declare -p` | 打印完整声明命令（含标志字母、变量名与转义后的值） | 标志按固定顺序排列如 `-rx`、`-ix`；查询不存在变量返回退出码 1；重放会连只读属性一起复制 |
| 索引数组 `-a` 与关联数组 `-A` 声明 | 分别声明索引数组与关联数组并保留元素边界 | `declare -p` 标志分别为 `-a`、`-A`；普通标量复制数组只拿第一个元素，正确复制用双引号加 `@` 下标展开 |

## 编写可重复 source 的常量与模式配置脚本

团队写共享环境初始化脚本时，经常把公共常量、运行模式字符串和环境导出参数集中放在一个被多次 source 的文件里。如果用全局 `declare -r` 定义路径常量，第二次 source 同一个文件时就会因为重复给只读变量赋值而报错；稳妥做法是用 `declare -p` 先判断变量是否已声明，未声明时再声明只读常量，实现幂等加载。函数内部需要临时只读局部变量时用 `local -r` 即可，函数返回后自动销毁，连续多次调用同一函数也不会冲突。

配置枚举值比如运行环境名、部署模式这类字段适合声明成 `declare -u` 大写属性变量，业务代码无论写入小写还是混合大小写，读出来统一是大写规范值，便于后续查表比较。而接收外部输入的文本字段千万不要图省事加 `-i`，否则一个普通英文单词会被当未定义变量静默算成 0，特殊算术表达式还会执行求值。需要传给子进程的配置统一用 `declare -x` 导出，临时不想传给后续子进程时用 `declare +x` 取消导出而不是直接 unset 删掉本进程还要用的值。下面的完整沙盒脚本把这些模式逐一跑通并做双版本核对。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash

TMP=$(mktemp -d D:/tmp/bf_decl_b_0919_XXXXXX) || exit 1
trap 'rm -rf "$TMP"' EXIT
mkdir -p "D:/tmp/bf/subagent_0919/debug"

r1=$(
  (
    f_scope() { declare local_decl_v="inside_local"; declare -g global_decl_v="inside_global"; }
    f_scope
    [[ "${local_decl_v:-NOT_SET}" == "NOT_SET" ]] || exit 1
    [[ "${global_decl_v:-NOT_SET}" == "inside_global" ]] || exit 1
    declare top_v=1
    typeset tv='tval'
    [[ "$(declare -p top_v)" == 'declare -- top_v="1"' ]] || exit 1
    [[ "$(declare -p tv)" == 'declare -- tv="tval"' ]] || exit 1
    ( local out_v=1 ) >/dev/null 2>"$TMP/local_outer.err"
    rc=$?
    [[ $rc -eq 1 ]] || exit 1
    grep -q 'can only be used in a function' "$TMP/local_outer.err" || exit 1
    exit 0
  ) >"$TMP/c1.out" 2>"$TMP/c1.err"
  echo $?
)

r2=$(
  (
    declare -i iv=10
    iv='iv + 5'
    r1v=$iv
    iv='3 * 4'
    r2v=$iv
    iv='0x10'
    r3v=$iv
    iv='2#1010'
    r4v=$iv
    iv='2 ** 3'
    r5v=$iv
    [[ "$r1v,$r2v,$r3v,$r4v,$r5v" == "15,12,16,10,8" ]] || exit 1
    [[ "$(declare -p iv)" == 'declare -i iv="8"' ]] || exit 1
    iv=10
    iv+=2
    [[ "$iv" == "12" ]] || exit 1
    exit 0
  ) >"$TMP/c2.out" 2>"$TMP/c2.err"
  echo $?
)

r3=$(
  (
    declare -i iv=10
    iv='abc_nonexistent_var'
    [[ "$iv" == "0" ]] || exit 1
    ( set -u; declare -i uiv=1; uiv='abc_unbound_zz' ) >"$TMP/nu.out" 2>"$TMP/nu.err"
    rc=$?
    [[ $rc -eq 1 ]] || exit 1
    [[ ! -s "$TMP/nu.out" ]] || exit 1
    grep -q 'unbound variable' "$TMP/nu.err" || exit 1
    exit 0
  ) >"$TMP/c3.out" 2>"$TMP/c3.err"
  echo $?
)

r4=$(
  (
    v='3+4'
    declare -i v
    after_flag=$v
    v='8 + 1'
    after_assign=$v
    declare +i v
    v='3 * 4'
    after_rem=$v
    decl_after=$(declare -p v)
    [[ "$after_flag" == '3+4' ]] || exit 1
    [[ "$after_assign" == '9' ]] || exit 1
    [[ "$after_rem" == '3 * 4' ]] || exit 1
    [[ "$decl_after" == 'declare -- v="3 * 4"' ]] || exit 1
    exit 0
  ) >"$TMP/c4.out" 2>"$TMP/c4.err"
  echo $?
)

r5=$(
  (
    declare -u uv='hello_world'
    u0=$uv
    uv='NeW_Value'
    u1=$uv
    declare -l lv='ABC_Def'
    l0=$lv
    lv='MiXeD'
    l1=$lv
    declare +u uv
    uv='MiXeD'
    u2=$uv
    declare +l lv
    lv='MiXeD'
    l2=$lv
    [[ "$u0|$u1|$l0|$l1|$u2|$l2" == 'HELLO_WORLD|NEW_VALUE|abc_def|mixed|MiXeD|MiXeD' ]] || exit 1
    exit 0
  ) >"$TMP/c5.out" 2>"$TMP/c5.err"
  echo $?
)

r6=$(
  (
    declare -c cv='hello world'
    declare -c cv2='hELLO wORLD'
    declare -c cv3='foo-bar baz_qux'
    [[ "$cv" == 'Hello world' ]] || exit 1
    [[ "$cv2" == 'Hello world' ]] || exit 1
    [[ "$cv3" == 'Foo-bar baz_qux' ]] || exit 1
    [[ "$(declare -p cv | cut -d' ' -f2)" == '-c' ]] || exit 1
    declare +c cv2
    cv2='hELLO wORLD'
    [[ "$cv2" == 'hELLO wORLD' ]] || exit 1
    exit 0
  ) >"$TMP/c6.out" 2>"$TMP/c6.err"
  echo $?
)

r7=$(
  (
    declare -u u1='ab'
    declare -l u1
    u1='AbC'
    f1=$(declare -p u1 | cut -d' ' -f2)
    declare -l l1='AbC'
    declare -u l1
    l1='AbC'
    f2=$(declare -p l1 | cut -d' ' -f2)
    [[ "$u1|$f1|$l1|$f2" == 'abc|-l|ABC|-u' ]] || exit 1
    exit 0
  ) >"$TMP/c7.out" 2>"$TMP/c7.err"
  echo $?
)

r8=$(
  (
    ( declare -r rv=5; unset rv ) >/dev/null 2>"$TMP/u.err"
    ur=$?
    ( declare -r rv=5; rv=6 ) >/dev/null 2>"$TMP/a.err"
    ar=$?
    ( declare -r rv=5; declare +r rv ) >/dev/null 2>"$TMP/pr.err"
    prr=$?
    [[ "$ur,$ar,$prr" == '1,1,1' ]] || exit 1
    grep -q 'readonly' "$TMP/pr.err" || exit 1
    (
      declare -r rv2=5
      ( declare +r rv2 ) >/dev/null 2>&1
      inner_rc=$?
      [[ $inner_rc -eq 1 && "$(declare -p rv2)" == 'declare -r rv2="5"' ]]
    ) || exit 1
    exit 0
  ) >"$TMP/c8.out" 2>"$TMP/c8.err"
  echo $?
)

r9=$(
  (
    declare -x ev='exp_val_123'
    before_child=$(bash -c 'printf %s "${ev:-MISSING}"')
    declare +x ev
    after_child=$(bash -c 'printf %s "${ev:-MISSING}"')
    parent_val=$ev
    decl_ev=$(declare -p ev)
    [[ "$before_child|$after_child|$parent_val" == 'exp_val_123|MISSING|exp_val_123' ]] || exit 1
    [[ "$decl_ev" == 'declare -- ev="exp_val_123"' ]] || exit 1
    declare -x ev2='v2_val'
    export -n ev2
    c2=$(bash -c 'printf %s "${ev2:-MISSING}"')
    [[ "$c2" == 'MISSING' && "$ev2" == 'v2_val' ]] || exit 1
    unset ev
    declare -p ev >/dev/null 2>&1
    p_rc=$?
    [[ $p_rc -ne 0 ]] || exit 1
    exit 0
  ) >"$TMP/c9.out" 2>"$TMP/c9.err"
  echo $?
)

r10=$(
  (
    declare -rx rix='42'
    declare -xr xri='43'
    declare -xi xii='7'
    [[ "$(declare -p rix)" == 'declare -rx rix="42"' ]] || exit 1
    [[ "$(declare -p xri)" == 'declare -rx xri="43"' ]] || exit 1
    [[ "$(declare -p xii)" == 'declare -ix xii="7"' ]] || exit 1
    declare -p no_such_var_zzz >/dev/null 2>&1
    m_rc=$?
    declare -p rix >/dev/null 2>&1
    h_rc=$?
    [[ $m_rc -eq 1 && $h_rc -eq 0 ]] || exit 1
    exit 0
  ) >"$TMP/c10.out" 2>"$TMP/c10.err"
  echo $?
)

keys=(func_decl_local_vs_g_global int_arithmetic_eval_formats int_unknown_ident_zero_and_nounset int_flag_deferred_and_removable upper_lower_flags_persistent capcase_words_and_removable case_flag_last_set_wins readonly_irrevocable_in_subshells export_minus_x_keeps_value_drops_env combined_flags_order_and_declare_p_rc)
vals=("$r1" "$r2" "$r3" "$r4" "$r5" "$r6" "$r7" "$r8" "$r9" "$r10")

failed=()
for i in "${!keys[@]}"; do
  if [[ "${vals[$i]}" != "0" ]]; then
    failed+=("${keys[$i]}:rc=${vals[$i]}")
  fi
done

if [[ ${#failed[@]} -gt 0 ]]; then
  {
    printf '%s\n' "${failed[@]}"
    for i in $(seq 1 10); do
      if [[ -s "$TMP/c${i}.err" ]]; then
        printf 'err_%s: %s\n' "$i" "$(cat "$TMP/c${i}.err")"
      fi
    done
  } > "D:/tmp/bf/subagent_0919/debug/bash_basic_fail.txt"
  exit 1
fi

for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
func_decl_local_vs_g_global=true
int_arithmetic_eval_formats=true
int_unknown_ident_zero_and_nounset=true
int_flag_deferred_and_removable=true
upper_lower_flags_persistent=true
capcase_words_and_removable=true
case_flag_last_set_wins=true
readonly_irrevocable_in_subshells=true
export_minus_x_keeps_value_drops_env=true
combined_flags_order_and_declare_p_rc=true
```

![Bash declare 整数大小写只读导出属性与不可撤销避坑 终端实测输出截图](/images/bash-declare-flags-int-case-readonly-export-output.png)

先看作用域与整数属性四组结果。`func_decl_local_vs_g_global=true` 把函数内声明的两条路径放在一起：函数里 `declare local_decl_v` 赋值后，函数外通过 `${local_decl_v:-NOT_SET}` 读到的是兜底文本 `NOT_SET`，说明函数内不带 `-g` 的 declare 确实是局部变量；同一函数里用 `declare -g` 声明的变量在函数外读到的正是写入的全局值。脚本同时核对顶层 `declare` 和 `typeset` 的 `declare -p` 输出都是 `--` 普通属性、在非函数顶层上下文调用 `local` 返回退出码 1 且错误文本含「只能在函数内使用」。`int_arithmetic_eval_formats=true` 验证整数属性的算术求值：初值 10 后赋 `'iv + 5'` 得 15、赋 `'3 * 4'` 得 12、赋 `'0x10'` 得 16、赋进制写法 `'2#1010'` 得十进制 10、赋 `'2 ** 3'` 得 8，用复合赋值 `iv+=2` 也得到正确数值累加，`declare -p` 的标志字段为 `-i`。`int_unknown_ident_zero_and_nounset=true` 揭示这个特性最危险的静默面：给整数变量赋一个未定义标识符字符串，没有 set -u 时算术引擎把标识符当变量名求值、未定义变量值按 0 算，结果变量静默变成 0，没有任何警告；而把 set -u 放进子 shell 再执行同样赋值，子 shell 退出码变成 1、标准输出为空、错误输出里明确有 unbound variable 字样。

`int_flag_deferred_and_removable=true` 回答一个很容易凭想象答错的时机问题：先有一个普通字符串变量值 `'3+4'`，再执行 `declare -i` 加属性后**立刻**读取，读到的仍然是字符串 `'3+4'` 而不是数字 7——属性添加本身不回头重算已有字符串值；直到下一次真正发生赋值 `'8 + 1'`，才按算术规则算出 9。随后执行 `declare +i` 移除整数属性，再赋 `'3 * 4'` 就原样保留带空格的字符串 `'3 * 4'`，`declare -p` 输出也退回 `declare --` 普通变量格式。这正好与后面只读属性不可移除形成鲜明对照。

第 5 到第 7 个键专注大小写转换三兄弟。`upper_lower_flags_persistent=true` 确认 `-u` 和 `-l` 不仅在初始化时转换，后续每次赋值也照样转换：初始 `'hello_world'` 变成全大写，之后赋 `'NeW_Value'` 变成全大写 `'NEW_VALUE'`；小写属性把 `'ABC_Def'` 与后续 `'MiXeD'` 分别转成 `'abc_def'` 和 `'mixed'`。执行 `declare +u` 与 `declare +l` 去掉属性后再赋 `'MiXeD'`，两个变量都原样保留混合大小写不再自动转换。`capcase_words_and_removable=true` 把 `-c`（capcase）的精确规则测了出来：`'hello world'` 得到 `'Hello world'`；更关键的是混合大小写输入 `'hELLO wORLD'` 得到的也是 `'Hello world'`，说明它把每个词首字母大写的同时**把词内其余字母全部小写化**，而不是只动首字母其余照抄；`'foo-bar baz_qux'` 则得到 `'Foo-bar baz_qux'`，证明分词边界是空格而不是连字符或下划线。该属性在 Bash 5.3.20 和 Git Bash 5.2.26 上均支持，且 `declare +c` 同样能移除。

最后三组覆盖标志冲突、只读铁律、导出可逆与标志排序。`case_flag_last_set_wins=true` 验证同一变量先加 `-u` 再加 `-l` 时，两个标志不会叠加成 `-lu`，而是 `declare -l` 清掉冲突属性使 `declare -p` 只显示 `-l`，赋 `'AbC'` 得到小写 `'abc'`；反过来先 `-l` 后 `-u` 则显示 `-u`、值为 `'ABC'`，即后设的大小写规则覆盖先前的规则。`readonly_irrevocable_in_subshells=true` 在三层隔离子 shell 中分别验证：对只读变量执行 `unset` 返回退出码 1、重新赋值返回 1、`declare +r` 也返回 1 且错误文本含 readonly；子 shell 内尝试 `+r` 失败后立刻读取 `declare -p`，标志仍然是 `declare -r` 没有半分松动，只能随子 shell 进程退出而销毁。`export_minus_x_keeps_value_drops_env=true` 展示 `-x` 的可逆性：声明导出后子进程读到导出值，`declare +x` 之后子进程读到兜底 `MISSING`、本 shell 里变量值依然是原值且标志退回 `--`，`export -n` 效果完全一致；只有 `unset` 才会把当前变量连同声明一起删掉。`combined_flags_order_and_declare_p_rc=true` 确认 `declare -rx` 与倒序声明 `-xr` 打印出的标志都是规范排序的 `declare -rx`、`-xi` 打印为 `declare -ix`，且 `declare -p` 查询不存在的变量返回退出码 1、存在的变量返回 0。

## 常见报错与排查对照

下面这张对照表整理了 declare 各标志在实际脚本中最容易踩出的静默错误与报错现象。左列给出典型现象或错误特征，中列解释 Bash 内建的属性处理机制，右列给出对应的改写或规避办法，尤其适合在排查函数变量为空、常量重复定义报错和子进程环境缺失时直接查阅。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数内 declare 的变量外部为空 | 函数内默认创建局部变量，未加 `-g` 不写入全局作用域 | 确实需要写全局时显式加 `-g`，或改用函数返回值传出结果 |
| 普通文本字段被悄悄求值变成数字 0 | 变量带 `-i` 属性，未知英文单词被当未定义标识符求值为 0 | 普通文本字段不要加 `-i`；已加错的属性用 `declare +i` 移除 |
| 开启 set -u 后整数赋值直接退出 | nounset 模式下 `-i` 算术引用了未绑定的标识符变量名 | 输入算术前先校验字符合法性，避免把不可信字符串交给整数变量 |
| declare +r 报 readonly 失败 | 只读属性一经设置即不可撤销，不能用 `+r` 移除 | 需要可配置变量不要加 `-r`；临时隔离测试放进子 shell 执行 |
| 重复 source 脚本第二次报只读错 | 全局只读常量随 shell 会话保留，再次 source 重复赋值冲突 | 用 `declare -p` 检查未声明后再定义只读常量，实现幂等 source |
| 函数里 local 同名变量报 readonly | 全局只读变量不能被同名 `local` 遮蔽（实测返回 1） | 函数内局部变量换不同名字，或把只读常量放进专用命名前缀 |
| `+x` 后子进程读不到但本进程有值 | `+x` 只取消导出属性不删除变量，环境块只在新进程启动时复制 | 若希望连当前 shell 也不用该值，显式执行 `unset` 删除变量 |
| 直接用标量赋值复制数组只剩首元素值 | `copy=$arr` 不带下标只展开索引 0 元素并赋给标量 | 改用 `arr_copy=("${arr[@]}")` 逐元素复制以保留空格与空串 |

## 只读遮蔽冲突、算术副作用与重放陷阱

进阶脚本继续往系统边界推进：局部只读变量与全局只读常量被重复加载时的表现差异、同名 `local` 遮蔽全局只读为何直接失败、`-i` 算术求值中自增表达式的变量副作用、`declare -p` 重放对只读数组属性的连带复制、特殊字符值的转义重放，以及用同一份测试脚本在 runner Bash 5.3.20 与独立 Git Bash 5.2.26 两个进程中跑出的逐字节一致结果。下面 10 行布尔输出均对应真实跨进程或子 shell 断言。

```bash
#!/usr/bin/env bash

TMP=$(mktemp -d D:/tmp/bf_decl_a_0919_XXXXXX) || exit 1
trap 'rm -rf "$TMP"' EXIT
mkdir -p "D:/tmp/bf/subagent_0919/debug"

r1=$(
  (
    cat >"$TMP/re_src.sh" <<'EOS'
declare -r src_ro=42
EOS
    cat >"$TMP/re_guard.sh" <<'EOS'
if ! declare -p src_ro >/dev/null 2>&1; then declare -r src_ro=42; fi
EOS
    f_ro_local() { local -r lrv=1; }
    ( f_ro_local; r1c=$?; f_ro_local; r2c=$?; [[ $r1c -eq 0 && $r2c -eq 0 ]] ) 2>"$TMP/lro.err" || exit 1
    [[ ! -s "$TMP/lro.err" ]] || exit 1
    ( source "$TMP/re_src.sh" ) >/dev/null 2>"$TMP/s1.err"
    s1=$?
    ( source "$TMP/re_src.sh"; source "$TMP/re_src.sh" ) >/dev/null 2>"$TMP/s2.err"
    s2=$?
    [[ $s1 -eq 0 && $s2 -eq 1 ]] || exit 1
    grep -q 'readonly' "$TMP/s2.err" || exit 1
    ( source "$TMP/re_guard.sh"; source "$TMP/re_guard.sh" ) >/dev/null 2>"$TMP/sg.err"
    sg=$?
    [[ $sg -eq 0 && ! -s "$TMP/sg.err" ]] || exit 1
    exit 0
  ) >"$TMP/c1.out" 2>"$TMP/c1.err"
  echo $?
)

r2=$(
  (
    declare -r x_ro=1
    f1() { local x_ro=2; }
    f1 >/dev/null 2>"$TMP/ls1.err"
    rc1=$?
    f2() { local x_ro; }
    f2 >/dev/null 2>"$TMP/ls2.err"
    rc2=$?
    [[ $rc1 -eq 1 && $rc2 -eq 1 ]] || exit 1
    grep -q 'readonly variable' "$TMP/ls1.err" || exit 1
    grep -q 'readonly variable' "$TMP/ls2.err" || exit 1
    out=$(f3() { local x_ro=2; printf '%s' "$x_ro"; }; f3 2>/dev/null)
    [[ "$out" == '1' ]] || exit 1
    exit 0
  ) >"$TMP/c2.out" 2>"$TMP/c2.err"
  echo $?
)

r3=$(
  (
    arr=('a b' 20 'c d')
    bad_copy=$arr
    good_copy=("${arr[@]}")
    [[ "$bad_copy" == 'a b' ]] || exit 1
    [[ "$(declare -p bad_copy | cut -d' ' -f2)" == '--' ]] || exit 1
    [[ ${#good_copy[@]} -eq 3 && ${#arr[@]} -eq 3 ]] || exit 1
    [[ "${good_copy[0]}" == 'a b' && "${good_copy[2]}" == 'c d' ]] || exit 1
    decl_str=$(declare -p arr)
    [[ "$decl_str" == declare\ -a\ arr=* ]] || exit 1
    replay=${decl_str/declare -a arr=/declare -a arr_copy=}
    eval "$replay"
    [[ ${#arr_copy[@]} -eq 3 && "${arr_copy[0]}" == 'a b' && "${arr_copy[2]}" == 'c d' ]] || exit 1
    [[ ${#arr[@]} -eq 3 ]] || exit 1
    exit 0
  ) >"$TMP/c3.out" 2>"$TMP/c3.err"
  echo $?
)

r4=$(
  (
    declare -ar rarr=(1 2)
    rstr=$(declare -p rarr)
    eval "${rstr/declare -ar rarr=/declare -ar rarr_copy=}"
    rdecl=$(declare -p rarr_copy | cut -d' ' -f2)
    ( rarr_copy=(3 4) ) >/dev/null 2>"$TMP/rc.err"
    rmod=$?
    [[ "$rdecl" == '-ar' && $rmod -eq 1 ]] || exit 1
    v_copy=("${rarr[@]}")
    v_copy=(3 4)
    [[ $? -eq 0 && ${v_copy[0]} -eq 3 && ${#v_copy[@]} -eq 2 ]] || exit 1
    [[ "$(declare -p v_copy | cut -d' ' -f2)" == '-a' ]] || exit 1
    exit 0
  ) >"$TMP/c4.out" 2>"$TMP/c4.err"
  echo $?
)

r5=$(
  (
    x=7
    declare -i iv=0
    iv='x * 3'
    a=$iv
    x=5
    iv='x++'
    b=$iv
    c=$x
    iv='(3 + 4) * 2'
    d=$iv
    iv='10 % 3'
    e=$iv
    [[ "$a,$b,$c,$d,$e" == '21,5,6,14,1' ]] || exit 1
    exit 0
  ) >"$TMP/c5.out" 2>"$TMP/c5.err"
  echo $?
)

r6=$(
  (
    [[ $- != *u* ]] || exit 1
    ( set -u; declare -i v=1; v='definitely_unbound_var_q' ) >"$TMP/u6.out" 2>"$TMP/u6.err"
    rc=$?
    [[ $rc -ne 0 && ! -s "$TMP/u6.out" ]] || exit 1
    [[ $- != *u* ]] || exit 1
    fb=$( set -u; printf '%s' "${unset_ok_var_q:-fallback}" )
    [[ "$fb" == 'fallback' ]] || exit 1
    declare -i after_u=5
    after_u='after_u+1'
    [[ $after_u -eq 6 ]] || exit 1
    exit 0
  ) >"$TMP/c6.out" 2>"$TMP/c6.err"
  echo $?
)

r7=$(
  (
    declare -a ia=(1 2)
    declare -A aa=( [k1]=v1 [k2]=v2 )
    [[ "$(declare -p ia | cut -d' ' -f2)" == '-a' ]] || exit 1
    [[ "$(declare -p aa | cut -d' ' -f2)" == '-A' ]] || exit 1
    [[ ${#ia[@]} -eq 2 && ${#aa[@]} -eq 2 && "${aa[k1]}" == 'v1' ]] || exit 1
    typeset -i tiv=3
    tiv='tiv + 4'
    [[ $tiv -eq 7 ]] || exit 1
    exit 0
  ) >"$TMP/c7.out" 2>"$TMP/c7.err"
  echo $?
)

r8=$(
  (
    declare -x ev='v1'
    c1=$(env | grep -c '^ev=v1$' || true)
    ev='v2'
    c2=$(bash -c 'printf %s "$ev"')
    bash -c 'ev="changed_in_child"' >/dev/null 2>&1
    p_after_child=$ev
    declare +x ev
    n_env=$(env | grep -c '^ev=' || true)
    [[ "$c1,$c2,$p_after_child,$n_env" == '1,v2,v2,0' ]] || exit 1
    exit 0
  ) >"$TMP/c8.out" 2>"$TMP/c8.err"
  echo $?
)

r9=$(
  (
    v='a "b" $HOME c'
    d=$(declare -p v)
    v2replay=${d/declare -- v=/declare -- v2=}
    eval "$v2replay"
    [[ "$v2" == "$v" ]] || exit 1
    [[ "$v2" == *'$HOME'* ]] || exit 1
    arr=('' 'a b' '')
    arr_copy=("${arr[@]}")
    [[ ${#arr_copy[@]} -eq 3 && -z ${arr_copy[0]} && ${arr_copy[1]} == 'a b' && -z ${arr_copy[2]} ]] || exit 1
    exit 0
  ) >"$TMP/c9.out" 2>"$TMP/c9.err"
  echo $?
)

r10=$(
  (
    cat >"$TMP/parity.sh" <<'EOS'
f1() { declare -i iv=10; iv='iv+5'; a=$iv; iv='3*4'; b=$iv; iv='0x10'; c=$iv; iv='missing_id_parity'; d=$iv; printf '%s,%s,%s,%s' "$a" "$b" "$c" "$d"; }
r1=$(f1)
u1() { declare -u uv='AbC'; uv=$uv; declare -l lv='AbC'; lv=$lv; declare -c cv='hELLO wORLD'; printf '%s,%s,%s' "$uv" "$lv" "$cv"; }
r2=$(u1)
r3=$(
  ( declare -r r=5; declare +r r ) >/dev/null 2>&1; p1=$?
  ( declare -r r=5; unset r ) >/dev/null 2>&1; p2=$?
  ( declare -r r=5; r=6 ) >/dev/null 2>&1; p3=$?
  printf '%s,%s,%s' "$p1" "$p2" "$p3"
)
f_scope() { declare fl='loc'; declare -g fg='glob'; }
r4=$(f_scope; printf '%s,%s' "${fl:-NOT_SET}" "$fg")
r5=$(
  declare -x evp='exp_val_123'
  declare +x evp
  cmiss=$(bash -c 'printf %s "${evp:-MISSING}"')
  printf '%s,%s' "$evp" "$cmiss"
)
declare -rx rix='42'
decl_rix=$(declare -p rix)
printf '%s|%s|%s|%s|%s|%s\n' "$r1" "$r2" "$r3" "$r4" "$r5" "$decl_rix"
EOS
    GITBASH="C:/Program Files/Git/bin/bash.exe"
    [[ -x "$GITBASH" ]] || exit 1
    v52=$("$GITBASH" -c 'printf %s "$BASH_VERSION"')
    [[ "$v52" == 5.2.* ]] || exit 1
    out_cur=$("$BASH" "$TMP/parity.sh" 2>"$TMP/parity_cur.err")
    rc_cur=$?
    out_52=$("$GITBASH" "$TMP/parity.sh" 2>"$TMP/parity_52.err")
    rc_52=$?
    expected='15,12,16,0|ABC,abc,Hello world|1,1,1|NOT_SET,glob|exp_val_123,MISSING|declare -rx rix="42"'
    [[ $rc_cur -eq 0 && $rc_52 -eq 0 ]] || exit 1
    [[ ! -s "$TMP/parity_cur.err" && ! -s "$TMP/parity_52.err" ]] || exit 1
    [[ "$out_cur" == "$expected" && "$out_52" == "$expected" && "$out_cur" == "$out_52" ]] || exit 1
    exit 0
  ) >"$TMP/c10.out" 2>"$TMP/c10.err"
  echo $?
)

keys=(adv_local_r_recallable_global_r_resource_fails adv_local_cannot_shadow_global_readonly adv_array_copy_element_vs_declare_p adv_declare_p_replay_copies_readonly_attr adv_int_arithmetic_injection_and_operators adv_nounset_subshell_isolation adv_declare_types_array_assoc_flags adv_export_child_env_snapshot_immutable adv_declare_p_quoting_roundtrip_spaces adv_git_bash_52_core_parity)
vals=("$r1" "$r2" "$r3" "$r4" "$r5" "$r6" "$r7" "$r8" "$r9" "$r10")

failed=()
for i in "${!keys[@]}"; do
  if [[ "${vals[$i]}" != "0" ]]; then
    failed+=("${keys[$i]}:rc=${vals[$i]}")
  fi
done

if [[ ${#failed[@]} -gt 0 ]]; then
  {
    printf '%s\n' "${failed[@]}"
    for i in $(seq 1 10); do
      if [[ -s "$TMP/c${i}.err" ]]; then
        printf 'err_%s: %s\n' "$i" "$(cat "$TMP/c${i}.err")"
      fi
    done
  } > "D:/tmp/bf/subagent_0919/debug/bash_adv_fail.txt"
  exit 1
fi

for k in "${keys[@]}"; do
  printf '%s=true\n' "$k"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_local_r_recallable_global_r_resource_fails=true
adv_local_cannot_shadow_global_readonly=true
adv_array_copy_element_vs_declare_p=true
adv_declare_p_replay_copies_readonly_attr=true
adv_int_arithmetic_injection_and_operators=true
adv_nounset_subshell_isolation=true
adv_declare_types_array_assoc_flags=true
adv_export_child_env_snapshot_immutable=true
adv_declare_p_quoting_roundtrip_spaces=true
adv_git_bash_52_core_parity=true
```

前两组结果专门拆只读变量在函数与重复加载场景下的雷区。`adv_local_r_recallable_global_r_resource_fails=true` 对比三种写法：函数里用 `local -r` 声明局部只读变量，在同一子 shell 里连续调用这个函数两次，两次退出码都是 0、标准错误零字节——因为函数返回时局部变量连同只读属性一起销毁，下次调用是全新创建互不冲突；而磁盘文件里写全局 `declare -r` 常量时，单次 source 正常（退出码 0），在同一 shell 里连续 source 两次则第二次退出码变成 1 且错误输出含 readonly，原因是全局只读变量一直活在这个 shell 会话里，第二次重复执行带赋值的声明撞到只读保护。脚本随即验证了幂等守卫写法：先用 `declare -p` 判断变量不存在才执行 `declare -r`，同一文件连续 source 两次后整体退出码为 0 且标准错误零字节。`adv_local_cannot_shadow_global_readonly=true` 给出更冷门的一条 Bash 铁律：脚本顶层先声明全局 `declare -r x_ro=1`，函数内执行 `local x_ro=2` 并不是把全局只读变量遮住改成本地值，而是 `local` 内建本身就失败并返回退出码 1，错误文本是 `local: x_ro: readonly variable`；连不带赋值的 `local x_ro` 也照样返回 1。若函数没开 `set -e` 继续往下执行 `printf` 读取 `$x_ro`，读到的仍是外层全局只读值 `1`（脚本捕获输出精确等于 `'1'`）。因此在 Bash 里不要指望用 `local` 遮蔽全局只读常量，局部变量换个名字最稳妥。

接着两组围绕 `-i` 算术求值的能力与安全边界。`adv_int_arithmetic_injection_and_operators=true` 把整数变量赋值当成算术表达式执行的威力展示完整：外部先设普通变量 x 为 7，整数变量赋 `'x * 3'` 结果为 21，证明算术求值会动态查找当前 shell 变量值；随后把 x 设为 5 再对整数变量赋 `'x++'`，整数变量本身得到后置自增表达式的值 5，而**外部普通变量 x 的值也被副作用改成了 6**！再加上括号四则混合运算得 14、取模运算得 1，充分说明 `-i` 赋值走的是完整的 Bash 算术引擎而不只是简单类型转换。生产脚本里若把用户输入、外部文件行或接口返回串直接赋给 `-i` 变量，等于把不可信字符串送进了算术求值器（里面除了标识符解析还能含运算符与副作用表达式），所以普通文本输入绝不要挂 `-i`，必须做数值校验后再转换。`adv_nounset_subshell_isolation=true` 则从选项隔离角度验证：主脚本本身未开启 nounset（`$-` 不含 u），子 shell 内开启 `set -u` 后执行 `-i` 未绑定标识符赋值，子 shell 非零退出且没有正常业务输出；回到外层 shell 后检查 `$-` 依然不含 u，选项没有被子 shell 污染。子 shell 内用 `${var:-fallback}` 默认值展开在 nounset 下安全输出兜底文本，后续主脚本再声明整数变量继续正常自增运算。

中间三组处理数组复制、属性快照重放和导出环境快照。`adv_array_copy_element_vs_declare_p=true` 先复现经典错误：给 `arr` 赋含空格与数字的三个元素数组后直接写 `bad_copy` 等于 `$arr` 的不带下标形式，变量得到的是纯标量 `'a b'`（`declare -p` 标志为 `--`），其余两个元素全部丢失；正确的值复制给 `arr_copy` 使用双引号加 `${arr[@]}` 展开，保留 3 个元素且 `'a b'` 与 `'c d'` 不被词拆分，原数组长度也不受影响。同时演示快照重放法：`declare -p arr` 的输出形如带索引键值的 `declare -a` 赋值命令，用 Bash 参数替换把变量名前缀换成新名字再 `eval` 执行，得到的新数组长度和元素值完全一致，原数组保持不变。`adv_declare_p_replay_copies_readonly_attr=true` 紧接着指出重放法的隐藏代价：对一个带 `declare -ar` 的只读数组做 `declare -p` 改名重放，新变量标志字段实测也是 `-ar`——只读属性被原封不动复制过去了！在子 shell 里尝试给重放出的目标数组重新赋值立刻得到退出码 1；反观给 `v_copy` 用双引号展开 `${rarr[@]}` 做的纯值复制，得到的是普通可写的 `-a` 数组，重新赋值后元素立即更新成功。结论很清楚：复制业务数据优先用双引号展开 `@` 的值复制，只有确实要连属性一起备份还原时才用 `declare -p` 重放，并且 `eval` 只作用于可信固定变量名，绝不可拼接外部不可信字符串。

最后三组覆盖类型标志、导出环境块快照与跨版本一致性。`adv_declare_types_array_assoc_flags=true` 验证索引数组 `-a` 与关联数组 `-A` 的标志字段和长度读取，关联数组键查找正常；同时确认 `typeset -i` 与 `declare -i` 效果相同（赋算术表达式后按整数计算）。`adv_export_child_env_snapshot_immutable=true` 借助外部 `env` 命令本身查看真实环境块：变量处于 `-x` 状态时 `env` 输出里能精确匹配到对应行，改成 `-i` 无关的普通重赋值（保持 `-x`）后新子进程读到新值；子进程内部修改同名变量不会影响父进程值，而执行 `declare +x` 之后外部 `env` 输出中以该变量名开头的行数变为 **0**——这直接证明导出与否体现在传给新进程的环境块里，且已启动的子进程拿到的是环境副本，父进程后续改值或取消导出都不会 retroactively 改变正在运行的子进程环境。`adv_declare_p_quoting_roundtrip_spaces=true` 验证 `declare -p` 对特殊字符值的转义能力：变量值里同时含空格、双引号与字面量 `$HOME` 时，重放命令对引号和美元符号做了转义，`eval` 还原后的新变量与原值逐字符相等、里面的 `$HOME` 仍是四个普通字符而没有被展开成路径；含两个空字符串元素的数组用双引号 `"${arr[@]}"` 复制后长度仍为 3 且首尾空串位置完整保留。压轴的 `adv_git_bash_52_core_parity=true` 完成本篇硬要求的双版本交叉复核。脚本在共享 Windows 路径临时目录写入一份独立的纯 ASCII 检查脚本，分别用当前 runner 的 Bash（`$BASH` 指向 5.3.20）和 `C:/Program Files/Git/bin/bash.exe`（先读取 `$BASH_VERSION` 确认匹配 `5.2.` 前缀，实测为 5.2.26）作为子进程执行。两边各自执行退出码均为 0，捕获到文件的两份 stderr 字节数都为 0，输出字符串不仅彼此逐字节相等，还与预先核定的期望串完全一致——该期望串涵盖 `-i` 自增与未知串归零、`-u`/`-l`/`-c` 三种大小写转换、只读 `+r`/`unset`/重新赋值三项退出码、函数内 `declare` 局部与 `-g` 全局、`-x`/`+x` 导出可逆以及 `declare -rx` 规范排序共六组核心结果，证明本文全部核心结论在 5.2 与 5.3 上行为一致。

## 注意事项与适用边界

- 不要把不可信外部字符串赋给 `declare -i` 变量：算术求值不仅会把未知英文标识符静默算成 0，还可能执行自增等副作用表达式或变量引用，先用正则或数值校验过滤输入。
- 全局 `declare -r` 一旦设置便不能用 `+r` 或 `unset` 撤销；重复 source 的脚本给全局常量加 `declare -p` 守卫，函数内改用 `local -r`。
- 全局只读变量不能被函数内同名 `local` 遮蔽（实测 `local` 返回退出码 1 并报 readonly variable）；在函数里声明局部临时变量时避开与全局只读常量同名的标识符。
- `declare -p` 重放或 `eval` 复制变量只应用于自己已知的固定变量名，绝不把外部传入的不可信字符串拼进 `eval`；纯数组值复制优先用 `copy=("${arr[@]}")` 以避开只读属性连带复制。

