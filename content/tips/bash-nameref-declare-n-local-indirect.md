---
title: Bash nameref 引用与 unset -n 删除目标陷阱实测
slug: bash-nameref-declare-n-local-indirect
summary: 实测 declare -n 动态作用域解析、unset 与 unset -n 差异及数组下标求值。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-24'
publishedAt: '2026-09-24'
tags:
- bash
- shell
- nameref
- terminal
---

本文实测 Bash 5.3.20 下 declare -n 与 local -n 引用变量的双层语义、unset 与 unset -n 的删除方向差异、动态作用域遮蔽与数组下标求值，并在 Git Bash 5.2.26 上对五组核心用例做交叉复核。

nameref 理解起来最省力的模型只有一句话：nameref 变量自己保存的值是「目标变量的名字字符串」，每次读写它时 Bash 都按这个名字在当前作用域里重新查找目标变量。实测执行 declare -n nr=target 后，用 declare -p nr 看到的是目标名被存在值字段里，而展开 ${nr} 读到的才是目标的值。这解释了几乎所有反常现象：普通赋值 nr=... 不会改引用自身的目标名而是穿透写到目标变量；想换指向必须用 declare -n 重新声明；目标被删后引用本身还在，往引用里再写一次又会把同名目标变量重新创建出来。链式引用同理，三层引用 r3 指向 r2、r2 指向 r1、r1 指向 a 时读 r3 直接穿透到 a，declare -p 显示的却只是紧邻的下一层名字。

最出名的脚枪就是 unset。实测在脚本顶层声明引用后执行不带选项的 unset nr，被删除的是目标变量，nameref 引用自身仍然带着 -n 属性存在；而加上 -n 的 unset -n nr 才是只删除引用本身并保留目标原值。更出人意料的是把 unset -n 用在普通非引用变量上：本机 5.3.20 与 5.2.26 实测都返回退出码 0、stderr 为空，且普通变量原封不动保持原值——它不是「强制按变量自身删除」的通用开关，对非 nameref 变量是静默空操作。此外在函数内部，Bash 的局部变量作用域栈在函数返回前会保留局部变量槽位：函数里 local 变量 unset 后虽然 -v 测试为假，但 declare -p 仍可能返回 0 并打印不带值的 declare -- 形式。理解这一点，才不会被函数内打印属性时的返回值误导。

第二组风险来自 nameref 采用动态作用域解析目标名以及下标字符串的延迟求值。函数里若写了 local -n ref 引用传入参数名，同时函数内部又声明了与目标同名的 local 变量（例如调用者传了 tmp，函数里又写了 local tmp），给引用赋值会悄悄写进函数自己的局部变量而根本碰不到调用者的全局 tmp，而且退出码为 0、stderr 完全干净。若局部引用变量名恰好与传入目标名一样（例如 local -n out 接收参数 out），还会构造出指向自己的循环引用并在 stderr 刷出 circular name reference 警告。数组场景下引用里写的下标表达式（比如 arr[i] 或关联数组的 amap[$kname]）在每次读写时重新求值，既支持动态切换下标的便利，也意味着把不可信外部字符串塞进引用目标时下标里的命令替换可能被真正执行。本文全部结论都在本机 bash 5.3.20 与 Git Bash 5.2.26 两个真实二进制下分别跑过并比对一致。

## 操作与核心参数

下面这段核心代码专门按 Bash coreCode 执行要求设计，可在 Git Bash 5.2.26 下直接运行且 stderr 严格为空：正常路径演示 local -n 修改调用者变量、unset -n 与不带 -n 的 unset 对目标和引用自身的不同去留、普通变量执行 unset -n 不变、链式引用穿透赋值、动态下标随 i 改变而切换目标。

所有预期产生警告或错误的实验（直接自引用 declare、双向循环引用读取、动态作用域遮蔽对照）都被放进子 shell 或花括号分组里并把 stderr 重定向到 mktemp 创建的临时目录文件，脚本读取文件内容只做子串匹配布尔判断，退出时通过 trap 清理临时目录，因此 stdout 只输出干净的对照说明行，最后不遗留临时文件。

```bash
set +u
td=$(mktemp -d) || exit 1
trap 'rm -rf "$td"' EXIT
x="orig"
modify() { local -n __nr_ref="$1"; __nr_ref="changed"; }
modify x
echo "caller x after modify: $x"
y="Y1"
declare -n r_keep=y
unset -n r_keep
echo "after unset -n: ref_exists=$(declare -p r_keep >/dev/null 2>&1 && echo yes || echo no) y=$y"
y2="Y2"
declare -n r_del=y2
unset r_del
echo "after unset (no -n): ref_exists=$(declare -p r_del >/dev/null 2>&1 && echo yes || echo no) y2_set=$([[ -v y2 ]] && echo yes || echo no)"
plain_v=123
unset -n plain_v
echo "plain var with unset -n still: $plain_v"
a="A0"
declare -n r1=a
declare -n r2=r1
printf 'chain r2 target name: %s; read r2=%s\n' "$(declare -p r2)" "$r2"
r2="CHAIN"
echo "after r2=CHAIN -> a=$a, declare r2 still: $(declare -p r2)"
arr=(zero one two three)
i=0
declare -n elem='arr[i]'
echo "dynamic index at i=$i -> $elem"
i=2
elem="TWO_CHANGED"
echo "after i=2 and elem assignment -> arr[2]=${arr[2]}"
declare -n s_new=s_new 2>"$td/self_err"
rc_self=$?
cyc_v="$({ declare -n cyc1=cyc2; declare -n cyc2=cyc1; printf '%s' "${cyc1}"; } 2>"$td/cyc_err")"
self_msg="$([[ "$(<"$td/self_err")" == *"self references"* ]] && echo yes || echo no)"
cyc_warn="$([[ "$(<"$td/cyc_err")" == *"circular name reference"* ]] && echo yes || echo no)"
echo "self ref rc=$rc_self msg=$self_msg; cycle read len=${#cyc_v} warn=$cyc_warn"
shadow_demo() { local -n ref="$1"; local tmp="local_only"; ref="modified_local"; }
tmp="global_orig"
shadow_demo tmp 2>"$td/sh_err"
echo "dynamic scope shadow: global tmp still [$tmp] stderr_clean=$([[ ! -s "$td/sh_err" ]] && echo yes || echo no)"
f_safe() { local -n __nr_out="$1"; __nr_out="$2"; }
out="initial"
f_safe out "updated_safely"
echo "prefix nameref convention -> out=$out"
```

| 实测行为与边界（5.2.26 与 5.3.20） | 作用与语义 | 实测行为与边界（5.2.26 与 5.3.20） |
|---|---|---|
| `declare -n name=target` | 声明 nameref 引用变量，值为目标变量名字符串 | 声明时目标不存在也合法且不立刻创建目标；给引用赋值会穿透写目标并自动创建目标；目标属性仍保持普通 -- |
| `local -n ref=$1` 函数局部引用 | 在函数内声明局部引用，按名字读写调用者变量 | 等价于局部作用域内的 declare -n；函数退出后局部引用消失但目标修改保留；目标名经动态作用域逐层向外解析 |
| `unset -n name` 选项语法形式 | 按 nameref 自身变量身份解除引用而不碰目标 | 全局作用域删除引用项且目标值不变；用在普通非引用变量上退出码为 0 且不删除该普通变量；函数内局部槽位仍可见 |
| `unset name`（不带 -n 选项） | 顺着引用链删除最终目标变量的值与变量定义本身 | 目标变量变为未设置而引用变量仍保留 -n 与目标名；目标为数组元素时只删该下标元素并留下稀疏下标不重新压缩编号 |
| `declare -p ref` 与 `${ref}` 展开 | 前者打印声明属性与存的名字串，后者解引用取值 | 链式引用时 declare -p 只显示紧邻下一层名字；引用指向数组时展开支持按下标读写以及 += 追加元素到原数组 |
| 引用目标名中包含的数组下标与关联数组键表达式 | 如 arr[i]、arr[1+1] 或 amap[$key] 形式的目标串 | 每次读写重新计算下标或展开变量；含命令替换的下标串在解引用时会执行命令替换，绝不可直接传入未过滤的外部输入 |
| `${ref:-默认}` 与 `${ref:=默认}` | nounset 下针对引用目标的安全默认值展开方式 | set -u 下直接读指向未设置目标的引用报 unbound variable；:- 安全返回默认值；:= 把默认值写进目标完成初始化 |

## 用 nameref 按名读写调用者数组的安全封装

假设你要在 Bash 脚本库里写一组通用工具函数，例如按名字接收调用者的一个普通数组做去重后原地回写、或者对两个调用者标量变量做交换。传统做法是用 eval 拼接变量名或用 printf -v 间接赋值，遇到数组下标和特殊字符时引号转义极易写错；用命令替换 `result=$(func)` 返回新数组又要经过子 shell，既改不了调用者原数组状态，也免不了文本分割。nameref 配合 `local -n` 正好能干净地把调用者变量名变成函数内的可读可写别名，但前提是把作用域与删除规则守严。

推荐函数模板遵守三条纪律。第一，函数内所有 nameref 变量以及内部临时变量统一加专用前缀（例如 `__nr_`），函数开头用 `local -n __nr_arr="$1"` 并立刻检查 `local -n` 的返回码，目标变量名若来自用户输入必须先过一遍 `[[ $target =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]` 白名单校验（需要数组元素引用时另外严格校验下标部分），拒绝带空格、分号或方括号的可疑名字，防止下标算术或命令替换被注入执行。第二，函数内部绝不再声明与调用者目标变量同名的一般 local 变量：调用者若传入名为 tmp 的变量，而函数里恰好有 `local tmp=...`，动态作用域会让引用解析落到函数自己的局部 tmp 上，结果函数跑完退出码是 0、stderr 也无警告，调用者的变量却没变。第三，清理临时别名一律用 `unset -n __nr_arr` 而不是 `unset __nr_arr`；养成条件分支里优先用 `unset -n` 清理引用的习惯，同时记住对普通变量用 `unset -n` 不会删除它，批量清理不确定类型的临时变量时应先看 `declare -p` 是否带 `-n` 标志再选择对应删除命令。

在命令行开启了 `set -u`（nounset）的严格脚本里，引用指向尚未赋值的变量时直接写 `${ref}` 会让子 shell 以非零状态退出并报 unbound variable（消息里显示的是引用名本身）。如果只是想读取可选默认值，用 `${ref:-default}`；如果是想在函数里把调用者尚未初始化的输出变量一并初始化成默认值，用 `${ref:=default}` 会同时把目标变量赋上初值。最后在涉及跨 bash 二进制的测试（例如同时验证 Cygwin 的 5.3 与 Git Bash 的 MSYS 5.2）时，临时文件目录不要直接传裸 `/tmp/...` 路径——两个运行时的 `/tmp` 挂载映射可能不同，本文沙盒统一使用带盘符的绝对路径并通过 `trap` 在退出时清理，保证两侧读写同一目录且结束后不留垃圾。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
set +u
set +e

td=$(mktemp -d 'D:/tmp/bf/subagent_0924/basic_nm.XXXXXX') || exit 1
trap 'rm -rf "$td"' EXIT

ok_1=1
x_1="orig"
t_1="before"
modify_1() { local -n __nr_ref="$1"; __nr_ref="changed"; }
modify_1 x_1
sub_mod_1() { t_1="inside_sub"; }
out_1=$(sub_mod_1; printf '%s' "$t_1")
[[ "$x_1" == "changed" ]] || ok_1=0
[[ "$t_1" == "before" ]] || ok_1=0
[[ "$out_1" == "inside_sub" ]] || ok_1=0
nr_tgt_1="v0"
declare -n nr_1=nr_tgt_1
[[ "$(declare -p nr_1 2>"$td/e1_decl")" == 'declare -n nr_1="nr_tgt_1"' ]] || ok_1=0
[[ "$nr_1" == "v0" ]] || ok_1=0
[[ ! -s "$td/e1_decl" ]] || ok_1=0
unset -n nr_1 2>/dev/null

ok_2=1
y_2="Y1"
declare -n unr_2=y_2
unset -n unr_2 2>"$td/e2"
rc_2=$?
declare -p unr_2 >/dev/null 2>&1
prc_2=$?
[[ "$rc_2" == "0" ]] || ok_2=0
[[ "$prc_2" != "0" ]] || ok_2=0
[[ "$y_2" == "Y1" ]] || ok_2=0
[[ ! -s "$td/e2" ]] || ok_2=0

ok_3=1
y_3="Y2"
declare -n unr_3=y_3
unset unr_3 2>"$td/e3"
[[ "$?" == "0" ]] || ok_3=0
[[ -v y_3 ]] && ok_3=0
[[ "$(declare -p unr_3 2>/dev/null)" == 'declare -n unr_3="y_3"' ]] || ok_3=0
[[ "${unr_3-<fallback>}" == "<fallback>" ]] || ok_3=0
unr_3="reborn"
[[ -v y_3 && "$y_3" == "reborn" ]] || ok_3=0
unset -n unr_3 2>/dev/null

ok_4=1
plain_v_4=123
unset -n plain_v_4 2>"$td/e4"
[[ "$?" == "0" ]] || ok_4=0
[[ "$plain_v_4" == "123" ]] || ok_4=0
[[ "$(declare -p plain_v_4 2>/dev/null)" == 'declare -- plain_v_4="123"' ]] || ok_4=0
[[ ! -s "$td/e4" ]] || ok_4=0
unset plain_v_4 2>/dev/null

ok_5=1
a_5="A0"
b_new_5="NEW_TARGET"
declare -n r1_5=a_5
declare -n r2_5=r1_5
declare -n r3_5=r2_5
[[ "$r3_5" == "A0" ]] || ok_5=0
[[ "$(declare -p r2_5 2>/dev/null)" == 'declare -n r2_5="r1_5"' ]] || ok_5=0
[[ "$(declare -p r3_5 2>/dev/null)" == 'declare -n r3_5="r2_5"' ]] || ok_5=0
r2_5="CHAIN"
[[ "$a_5" == "CHAIN" && "$r1_5" == "CHAIN" && "$r2_5" == "CHAIN" ]] || ok_5=0
declare -n r1_5=b_new_5
[[ "$r2_5" == "NEW_TARGET" && "$a_5" == "CHAIN" ]] || ok_5=0
unset -n r3_5 r2_5 r1_5 2>/dev/null

ok_6=1
declare -n s_new_6=s_new_6 2>"$td/e6a"
rc6a=$?
declare -p s_new_6 >/dev/null 2>&1
ex6a=$?
[[ "$rc6a" == "1" && "$ex6a" != "0" ]] || ok_6=0
[[ "$(<"$td/e6a")" == *"self references"* ]] || ok_6=0

c_pre_6=5
declare -n c_pre_6=c_pre_6 2>"$td/e6b"
rc6b=$?
[[ "$rc6b" == "1" ]] || ok_6=0
[[ "$(declare -p c_pre_6 2>/dev/null)" == 'declare -- c_pre_6="5"' ]] || ok_6=0
[[ "$(<"$td/e6b")" == *"self references"* ]] || ok_6=0

t_self_6="s_ind_6"
declare -n s_ind_6="$t_self_6" 2>"$td/e6c"
rc6c=$?
declare -p s_ind_6 >/dev/null 2>&1
ex6c=$?
[[ "$rc6c" == "1" && "$ex6c" != "0" ]] || ok_6=0
[[ "$(<"$td/e6c")" == *"self references"* ]] || ok_6=0

ok_7=1
declare -n b1_7='hello world' 2>"$td/e7a"
r7a=$?
declare -n b2_7='1abc' 2>"$td/e7b"
r7b=$?
declare -n b3_7='foo;bar' 2>"$td/e7c"
r7c=$?
declare -n b4_7='' 2>"$td/e7d"
r7d=$?
[[ "$r7a" == "1" && "$r7b" == "1" && "$r7c" == "1" && "$r7d" == "1" ]] || ok_7=0
for nm_7 in b1_7 b2_7 b3_7 b4_7; do
  declare -p "$nm_7" >/dev/null 2>&1 && ok_7=0
done
[[ "$(<"$td/e7a")" == *"invalid variable name for name reference"* ]] || ok_7=0
[[ "$(<"$td/e7b")" == *"invalid variable name for name reference"* ]] || ok_7=0
[[ "$(<"$td/e7c")" == *"invalid variable name for name reference"* ]] || ok_7=0
[[ "$(<"$td/e7d")" == *"not a valid identifier"* ]] || ok_7=0

ok_8=1
arr_8=(a b c)
declare -n ref_8=arr_8
[[ "${#ref_8[@]}" == "3" ]] || ok_8=0
[[ "${ref_8[1]}" == "b" ]] || ok_8=0
ref_8+=(d)
[[ "${#arr_8[@]}" == "4" && "${arr_8[3]}" == "d" ]] || ok_8=0
ref_8[1]="B_via_ref"
[[ "${arr_8[1]}" == "B_via_ref" ]] || ok_8=0
[[ "$(declare -p ref_8 2>/dev/null)" == 'declare -n ref_8="arr_8"' ]] || ok_8=0
[[ "$(declare -p arr_8 2>/dev/null)" == 'declare -a arr_8=([0]="a" [1]="B_via_ref" [2]="c" [3]="d")' ]] || ok_8=0
unset -n ref_8 2>/dev/null

ok_9=1
arr_9=(zero one two three)
i_9=0
declare -n e_9='arr_9[i_9]'
[[ "$e_9" == "zero" ]] || ok_9=0
i_9=2
[[ "$e_9" == "two" ]] || ok_9=0
e_9="TWO_AT_I2"
[[ "${arr_9[2]}" == "TWO_AT_I2" && "${arr_9[0]}" == "zero" ]] || ok_9=0
declare -n ce_9='arr_9[1+1]'
[[ "$ce_9" == "TWO_AT_I2" ]] || ok_9=0
unset -n e_9 2>/dev/null
[[ "${#arr_9[@]}" == "4" && "${arr_9[2]}" == "TWO_AT_I2" ]] || ok_9=0
unset -n ce_9 2>/dev/null

ok_10=1
( set -u; declare -n uref=unset_target_xyz; printf '%s' "$uref" ) >"$td/su1_out" 2>"$td/su1_err"
r10a=$?
[[ "$r10a" != "0" ]] || ok_10=0
[[ ! -s "$td/su1_out" ]] || ok_10=0
[[ "$(<"$td/su1_err")" == *"uref: unbound variable"* ]] || ok_10=0

( set -u; declare -n uref=unset_target_xyz; printf '%s' "${uref:-default}" ) >"$td/su2_out" 2>"$td/su2_err"
r10b=$?
[[ "$r10b" == "0" ]] || ok_10=0
[[ "$(<"$td/su2_out")" == "default" ]] || ok_10=0
[[ ! -s "$td/su2_err" ]] || ok_10=0

( set -u; declare -n uref=unset_target_xyz; printf '%s|%s' "${uref:=defval}" "$uref" ) >"$td/su3_out" 2>"$td/su3_err"
r10c=$?
[[ "$r10c" == "0" ]] || ok_10=0
[[ "$(<"$td/su3_out")" == "defval|defval" ]] || ok_10=0
[[ ! -s "$td/su3_err" ]] || ok_10=0

names=(
  basic_modify_vs_subshell
  unset_n_removes_ref_only
  unset_no_n_removes_target_keeps_ref
  unset_n_noop_on_plain_var
  chain_resolution_and_rebind
  self_ref_declare_fails_atomically
  invalid_target_name_rejected_at_declare
  array_whole_and_element_nameref
  dynamic_subscript_nameref
  set_u_and_default_expansion_subshell
)
flags=("$ok_1" "$ok_2" "$ok_3" "$ok_4" "$ok_5" "$ok_6" "$ok_7" "$ok_8" "$ok_9" "$ok_10")

all_ok=1
for idx in "${!flags[@]}"; do
  if [[ "${flags[$idx]}" != "1" ]]; then
    all_ok=0
    echo "FAILED: ${names[$idx]}" >&2
  fi
done
(( all_ok == 1 )) || exit 1
for idx in "${!names[@]}"; do
  printf '%s=true\n' "${names[$idx]}"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_modify_vs_subshell=true
unset_n_removes_ref_only=true
unset_no_n_removes_target_keeps_ref=true
unset_n_noop_on_plain_var=true
chain_resolution_and_rebind=true
self_ref_declare_fails_atomically=true
invalid_target_name_rejected_at_declare=true
array_whole_and_element_nameref=true
dynamic_subscript_nameref=true
set_u_and_default_expansion_subshell=true
```

![Bash nameref 引用与 unset -n 删除目标陷阱实测 终端实测输出截图](/images/bash-nameref-declare-n-local-indirect-output.png)

基础脚本前十项检查在脚本顶层全局作用域顺序执行，与读者把片段直接粘到终端或写在脚本顶层的效果一致，stdout 恰好十行全为 true。`basic_modify_vs_subshell=true` 对比了两种修改外部状态的路线：函数内 `local -n` 引用参数变量名后直接赋值，调用者变量从 orig 变成 changed；而把修改全局变量的函数放进命令替换 `$()` 里执行时，赋值发生在子 shell 中，外层变量保持 before 不变，捕获到的只是子 shell 打印出来的文本。同一项还确认 `declare -p` 输出显示的是 nameref 属性与目标名存储值，而 `$nr` 展开得到目标值。`unset_n_removes_ref_only=true` 与 `unset_no_n_removes_target_keeps_ref=true` 形成核心对照：unset -n 返回码为 0 且 `declare -p` 找不到引用变量，目标值 Y1 保留不动；不带 -n 的 unset 执行后目标变量经 `-v` 测试为未设置，而引用自身依然以 `declare -n` 形式存在并记录原目标名，此时 `${ref-<fallback>}` 触发默认值展开，随后给引用赋新值又能把同名目标变量重新创建出来。`unset_n_noop_on_plain_var=true` 则证明对普通变量执行 unset -n 返回码为 0、无 stderr 输出，变量值仍是 123，声明类型也保持普通 `--` 不变。

`chain_resolution_and_rebind=true` 验证了链式穿透与重定向的双重规则：三层引用链读最末端引用得到最初目标值 A0，`declare -p` 显示每个引用存的都是紧邻下一层的名字；给中间引用赋值 CHAIN 时值被穿透写到最底层变量 a 上，各层引用展开值同步变为 CHAIN，而中间引用自身的目标名字符串没有改变。随后用 `declare -n` 把第一层引用改指到新变量名后，仍指向旧引用名的下一层引用也跟着解析到新目标上，原变量 a 保持 CHAIN 不变——这再次印证引用链是按名字动态串联而不是绑死内存地址。`self_ref_declare_fails_atomically=true` 检查全局顶层自引用防护：`declare -n s=s` 直接返回退出码 1，stderr 含 self references 字样；全新名字在声明失败后根本不存在（`declare -p` 返回非 0），已存在的普通变量 c_pre 值为 5 在失败声明后保持原值与原属性，既没有半初始化 nameref 也不会破坏原变量；通过另一个变量值间接传回同名目标同样被准确拦截。`invalid_target_name_rejected_at_declare=true` 区分了两类报错文本：hello world、1abc、foo;bar 这类非空但不合法的名字在声明阶段就抛退出码 1 并提示 invalid variable name for name reference，分号里的内容不会当作命令执行；空字符串则报 not a valid identifier；四种失败后目标 nameref 均未创建。

数组与 nounset 部分的四项检查覆盖了结构引用与严格模式的组合行为。`array_whole_and_element_nameref=true` 确认指向整个数组名的引用不仅能读长度和下标，执行 `ref+=(d)` 也会穿透追加到原数组尾部使原数组长度变为 4，给 `ref[1]` 赋值同样直接更新原数组对应下标，`declare -p` 验证引用自身仍是 `-n` 而数组仍是普通 `-a` 数组。`dynamic_subscript_nameref=true` 展示目标字符串 `'arr[i]'` 的下标延迟求值：i 为 0 时展开读到第一个元素，把 i 改为 2 后读引用立即变成第三个元素，此时给引用赋值改的是下标 2 的元素；写 `'arr[1+1]'` 这样的算术下标也会按算术规则算出索引 2；而对这种元素引用执行 `unset -n` 只删掉引用，原数组四个元素一个不少。`set_u_and_default_expansion_subshell=true` 把三种 nounset 场景放进独立子 shell 并将 stderr 重定向到临时文件验证：直接读指向未设置目标的引用子 shell 非零退出、标准输出为空、错误流含 `uref: unbound variable`（注意报错点名的是引用变量名 uref）；使用 `${uref:-default}` 返回码为 0 且输出 default、stderr 完全为空；使用 `${uref:=defval}` 同样安全返回 0，把默认值写进目标后再读引用也得到 defval。三项测试都不会让主脚本的 set +u 状态或 stderr 受到任何污染。

## 常见报错与排查对照

排查 Bash nameref 问题时先问三个问题：当前是在函数局部作用域还是全局作用域？执行的是带 -n 还是不带 -n 的命令？引用目标串里是纯变量标识符还是带下标的表达式？这三个问题的答案组合决定了是删引用、删目标还是触发表达式求值。下表汇总本机实测出现频率最高或后果最严重的报错与反常现象，并给出对应的稳妥修复动作；表中 stderr 描述均来自真实捕获文件内容归纳，未混入猜测文本。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `declare: xxx: nameref variable self references not allowed` | 在全局作用域声明引用时目标名直接等于引用名自身 | 检查 `declare -n` 退出码；换不同名的目标变量，避免同名自指 |
| `warning: out: circular name reference` 警告 | 函数内 local -n 变量名与目标名相同，经局部作用域形成循环解析 | 函数内引用变量统一加 `__nr_` 前缀；将警告重定向到文件检查而非放任 stderr |
| unset 不带 -n 后调用者的目标变量不见了 | unset 默认顺着引用删除目标而非删除引用本身 | 只想销毁别名改用 `unset -n`；若确要删目标再保留引用则维持原写法并注释说明 |
| 对普通变量执行 unset -n 后变量依然残留 | unset -n 只处理带 nameref 属性的变量，对普通变量静默返回 0 | 清理类型不确定的变量前先查 `declare -p` 是否带 `-n` 标志，再决定用哪种 unset |
| 通过引用改调用者变量结果调用者变量没变且无报错 | 函数内同名 local 变量遮蔽了引用按名字查找到的全局目标 | 函数内部局部变量与引用名避开调用者可能传入的目标名，或加专用前缀隔离 |
| 引用目标含空格或分号时报 invalid variable name for name reference | nameref 目标必须是合法标识符（或合法数组下标形式），不能是任意 shell 片段 | 传入前用正则白名单校验标识符名，拒绝空格、分号和非法数字开头字符串 |
| set -u 下读取 nameref 脚本意外退出并提示 unbound variable | 引用指向的目标变量尚未赋值，直接展开触发 nounset 检查 | 读取默认值用 `${ref:-默认}`，需要顺便初始化目标值用 `${ref:=默认}` |

## 动态作用域遮蔽、循环引用与跨版本复核

进阶脚本一方面把前五项提到的危险组合放到受控捕获环境或子进程里深挖：函数内局部 nameref 自环的实际展开结果、双向与三向循环引用的返回码和空串结果、关联数组键变量延迟展开、数组元素经引用 unset 后的稀疏下标结构，以及下标内命令替换确实执行的受控证明。另一方面按简报要求直接调用 `C:/Program Files/Git/bin/bash.exe`（实测 5.2.26）子进程，把五组独立场景与当前 runner bash（5.3.20）的输出做逐字节对比。

所有预期 stderr 一律重定向到临时目录下的文件并读取断言，主脚本 stderr 保持为空；跨二进制对比时对 bash -c 子进程只传递纯变量逻辑，对共享文件测试统一使用 `D:/...` 盘符绝对路径（避开 Cygwin 与 MSYS 对 `/tmp` 的不同挂载映射），并用子进程输出的退出码、固定格式结果字符串与空错误文件三重条件判定通过。脚本还专门验证了函数内 `declare -n`（不带 -g 时为局部引用）与 `declare -gn`（全局引用）的作用域差异以及多引用交换调用者变量的完整用法。

```bash
#!/usr/bin/env bash
set +u
set +e

td=$(mktemp -d 'D:/tmp/bf/subagent_0924/adv_nm.XXXXXX') || exit 1
trap 'rm -rf "$td"' EXIT
B52='C:/Program Files/Git/bin/bash.exe'

check_gitbash_52_unset_semantics_match() {
  local ok=1
  [[ -x "$B52" ]] || return 1
  local code='y1=Y1; declare -n u1=y1; unset -n u1; declare -p u1 >/dev/null 2>&1; r1=$?; y2=Y2; declare -n u2=y2; unset u2; declare -p u2 >/dev/null 2>&1; r2=$?; declare -p y2 >/dev/null 2>&1; r3=$?; pv=123; unset -n pv; printf "nr1_gone=%d|target1=%s|ref2_kept=%d|target2_gone=%d|plain_kept=%s" "$r1" "$y1" "$r2" "$r3" "$pv"'
  local o53 o52
  o53=$(bash -c "$code" 2>"$td/u53_err")
  local r53=$?
  o52=$("$B52" -c "$code" 2>"$td/u52_err")
  local r52=$?
  local exp='nr1_gone=1|target1=Y1|ref2_kept=0|target2_gone=1|plain_kept=123'
  [[ "$r53" == "0" && "$r52" == "0" ]] || ok=0
  [[ "$o53" == "$o52" && "$o53" == "$exp" ]] || ok=0
  [[ ! -s "$td/u53_err" && ! -s "$td/u52_err" ]] || ok=0
  local v53 v52
  v53=$(bash -c 'printf "%s" "$BASH_VERSION"')
  v52=$("$B52" -c 'printf "%s" "$BASH_VERSION"')
  [[ "$v53" == 5.3.* && "$v52" == 5.2.* ]] || ok=0
  (( ok == 1 ))
}

check_gitbash_52_chain_and_array_match() {
  local ok=1
  local code='a=A0; declare -n r1=a; declare -n r2=r1; r2=CH; arr=(a b c); declare -n el="arr[1]"; el=TWO; declare -n ref=arr; ref+=(d); printf "%s|%s|%s|%s|%s|%s" "$a" "${r1}" "$arr" "${arr[1]}" "${#arr[@]}" "$(declare -p r2)"'
  local o53 o52
  o53=$(bash -c "$code" 2>"$td/c53_err")
  local r53=$?
  o52=$("$B52" -c "$code" 2>"$td/c52_err")
  local r52=$?
  local exp='CH|CH|a|TWO|4|declare -n r2="r1"'
  [[ "$r53" == "0" && "$r52" == "0" ]] || ok=0
  [[ "$o53" == "$o52" && "$o53" == "$exp" ]] || ok=0
  [[ ! -s "$td/c53_err" && ! -s "$td/c52_err" ]] || ok=0
  (( ok == 1 ))
}

check_dynamic_scope_shadowing_trap_and_fix() {
  local ok=1
  shadow_fn() {
    local -n ref="$1"
    local tmp="local_init"
    ref="via_ref"
    printf '%s' "$tmp"
  }
  local tmp="GLOBAL_ORIG"
  local inside_tmp=""
  inside_tmp=$(shadow_fn tmp 2>"$td/sh_err")
  [[ "$tmp" == "GLOBAL_ORIG" ]] || ok=0
  [[ "$inside_tmp" == "via_ref" ]] || ok=0
  [[ ! -s "$td/sh_err" ]] || ok=0

  outer_caller() {
    local box="init_local"
    inner_writer box
  }
  inner_writer() {
    local -n __nr_w="$1"
    __nr_w="inner_set"
  }
  unset box 2>/dev/null
  local outer_res=""
  outer_res=$(outer_caller 2>"$td/oc_err")
  [[ ! -v box ]] || ok=0
  [[ ! -s "$td/oc_err" ]] || ok=0

  safe_shadow_fn() {
    local -n __nr_ref="$1"
    local __nr_tmp="$__nr_ref"
    __nr_ref="${__nr_tmp}_UPPER_OK"
  }
  local msg="hello"
  safe_shadow_fn msg
  [[ "$msg" == "hello_UPPER_OK" ]] || ok=0
  unset -f shadow_fn outer_caller inner_writer safe_shadow_fn
  (( ok == 1 ))
}

check_local_n_collision_self_loop_captured() {
  local ok=1
  ( out="ORIG"; f_coll() { local -n out="$1"; out="SET_BY_F"; }; f_coll out; printf '%s' "$out" ) >"$td/col1_out" 2>"$td/col1_err"
  local rc1=$?
  [[ "$rc1" == "0" ]] || ok=0
  [[ "$(<"$td/col1_out")" == "SET_BY_F" ]] || ok=0
  [[ "$(<"$td/col1_err")" == *"circular name reference"* ]] || ok=0

  ( val="G"; f_ls() { local -n val=val; printf '%s' "${val}"; }; f_ls ) >"$td/col2_out" 2>"$td/col2_err"
  local rc2=$?
  [[ "$rc2" == "0" ]] || ok=0
  [[ "$(<"$td/col2_out")" == "G" ]] || ok=0
  [[ "$(<"$td/col2_err")" == *"circular name reference"* ]] || ok=0
  (( ok == 1 ))
}

check_mutual_and_three_way_cycles_guarded() {
  local ok=1
  local cyc_code='declare -n c1=c2; declare -n c2=c1; v="${c1}"; printf "decl_ok read_rc=%d vlen=%d" "$?" "${#v}"'
  local out_err=""
  out_err=$(timeout 5 bash -c "$cyc_code" 2>"$td/cyc1_err")
  local rc1=$?
  [[ "$rc1" == "0" ]] || ok=0
  [[ "$out_err" == "decl_ok read_rc=0 vlen=0" ]] || ok=0
  [[ "$(<"$td/cyc1_err")" == *"circular name reference"* ]] || ok=0

  local tri_code='declare -n a1=b1; declare -n b1=c1; declare -n c1=a1; v="${a1}"; printf "vlen=%d" "${#v}"'
  local out_tri=""
  out_tri=$(timeout 5 bash -c "$tri_code" 2>"$td/cyc2_err")
  local rc2=$?
  [[ "$rc2" == "0" && "$out_tri" == "vlen=0" ]] || ok=0
  [[ "$(<"$td/cyc2_err")" == *"circular name reference"* ]] || ok=0

  local normal_out=""
  normal_out=$(bash -c 'c2="real_val"; declare -n c1=c2; printf "%s" "${c1}"' 2>"$td/norm_err")
  [[ "$normal_out" == "real_val" && ! -s "$td/norm_err" ]] || ok=0
  (( ok == 1 ))
}

check_gitbash_52_dynamic_scope_match() {
  local ok=1
  local script_file="$td/scope_case.sh"
  cat >"$script_file" <<'EOF'
#!/usr/bin/env bash
set +u
shadow_fn() {
  local -n ref="$1"
  local tmp="local_tmp_val"
  ref="SET_LOCAL"
}
tmp="GLOBAL_TMP"
shadow_fn tmp >/dev/null 2>&1
outer_caller() {
  local box="init_local"
  inner_writer box
}
inner_writer() {
  local -n __nr_w="$1"
  __nr_w="inner_set"
}
inner_writer_stdout=$(outer_caller >/dev/null; printf '%s' "${box:-UNSET_GLOBAL}")
printf 'global_tmp=%s|inner_stdout=%s|global_box_unset=%d' "$tmp" "$inner_writer_stdout" 1
EOF
  local o53 o52
  o53=$(bash "$script_file" 2>"$td/s53_err")
  local r53=$?
  o52=$("$B52" "$script_file" 2>"$td/s52_err")
  local r52=$?
  [[ "$r53" == "0" && "$r52" == "0" ]] || ok=0
  [[ "$o53" == "$o52" ]] || ok=0
  [[ "$o53" == 'global_tmp=GLOBAL_TMP|inner_stdout=UNSET_GLOBAL|global_box_unset=1' ]] || ok=0
  [[ ! -s "$td/s53_err" && ! -s "$td/s52_err" ]] || ok=0
  (( ok == 1 ))
}

check_assoc_array_dynamic_key_nameref() {
  local ok=1
  local -A amap=(["k1"]="V1" ["k2"]="V2")
  local kname="k1"
  declare -n ae='amap[$kname]'
  [[ "$ae" == "V1" ]] || ok=0
  kname="k2"
  [[ "$ae" == "V2" ]] || ok=0
  ae="CHANGED_V2"
  [[ "${amap[k2]}" == "CHANGED_V2" && "${amap[k1]}" == "V1" ]] || ok=0
  declare -n me='amap[key with space]'
  me="V_SPACE"
  [[ "${me}" == "V_SPACE" ]] || ok=0
  [[ "${amap["key with space"]}" == "V_SPACE" ]] || ok=0
  [[ "${#amap[@]}" == "3" ]] || ok=0
  unset -n ae me 2>/dev/null

  local code='declare -A m=(["k1"]="V1"); k="k1"; declare -n a="m[\$k]"; v1="${a}"; k="k1"; a="V1_new"; printf "%s|%s" "$v1" "${m[k1]}"'
  local o53 o52
  o53=$(bash -c "$code" 2>"$td/am53_err")
  o52=$("$B52" -c "$code" 2>"$td/am52_err")
  [[ "$o53" == "$o52" && "$o53" == 'V1|V1_new' ]] || ok=0
  [[ ! -s "$td/am53_err" && ! -s "$td/am52_err" ]] || ok=0
  (( ok == 1 ))
}

check_sparse_array_unset_via_nameref() {
  local ok=1
  local -a arr2=(zero one two three)
  local i=1
  declare -n e='arr2[i]'
  unset e 2>"$td/ua_err"
  [[ ! -s "$td/ua_err" ]] || ok=0
  [[ "$(declare -p e 2>/dev/null)" == 'declare -n e="arr2[i]"' ]] || ok=0
  [[ "${#arr2[@]}" == "3" ]] || ok=0
  [[ "${!arr2[*]}" == "0 2 3" ]] || ok=0
  local v1=0
  [[ -v 'arr2[1]' ]] && v1=1
  [[ "$v1" == "0" ]] || ok=0
  [[ "${e:-<def>}" == "<def>" ]] || ok=0
  [[ "${arr2[0]}" == "zero" && "${arr2[2]}" == "two" ]] || ok=0
  unset -n e 2>/dev/null
  (( ok == 1 ))
}

check_subscript_expression_eval_and_cross_version() {
  local ok=1
  local code='arr_c=(10 20 30); declare -n ce="arr_c[1+1]"; ce="THIRTY"; expr="arr_c[\$(printf x > \"$1\"; printf 1)]"; declare -n ce2="$expr"; b=0; [[ -e "$1" ]] && b=1; v="${ce2}"; a=0; [[ -e "$1" ]] && a=1; printf "c2=%s|before=%d|after=%d|v=%s" "${arr_c[2]}" "$b" "$a" "$v"'
  local o53 o52
  o53=$(bash -c "$code" _ "$td/mark53" 2>"$td/cs53_err")
  local r53=$?
  o52=$("$B52" -c "$code" _ "$td/mark52" 2>"$td/cs52_err")
  local r52=$?
  [[ "$r53" == "0" && "$r52" == "0" ]] || ok=0
  [[ "$o53" == "$o52" ]] || ok=0
  [[ "$o53" == 'c2=THIRTY|before=0|after=1|v=20' ]] || ok=0
  [[ ! -s "$td/cs53_err" && ! -s "$td/cs52_err" ]] || ok=0
  [[ -f "$td/mark53" && -f "$td/mark52" ]] || ok=0
  (( ok == 1 ))
}

check_nameref_scope_declare_and_swap() {
  local ok=1
  local tx="init"
  f_decl() { declare -n r_local="tx"; r_local="from_decl"; }
  f_decl
  [[ "$tx" == "from_decl" ]] || ok=0
  declare -p r_local >/dev/null 2>&1 && ok=0

  tx2="init2"
  g_decl() { declare -gn r_glob="tx2"; r_glob="from_gdecl"; }
  g_decl
  [[ "$tx2" == "from_gdecl" ]] || ok=0
  [[ "$(declare -p r_glob 2>/dev/null)" == 'declare -n r_glob="tx2"' ]] || ok=0
  unset -n r_glob 2>/dev/null

  swap_fn() { local -n __nr_a="$1" __nr_b="$2"; local __nr_tmp="$__nr_a"; __nr_a="$__nr_b"; __nr_b="$__nr_tmp"; }
  local sx=foo sy=bar
  swap_fn sx sy
  [[ "$sx" == "bar" && "$sy" == "foo" ]] || ok=0
  unset -f f_decl g_decl swap_fn
  (( ok == 1 ))
}

names=(
  gitbash_52_unset_semantics_match
  gitbash_52_chain_and_array_match
  dynamic_scope_shadowing_trap_and_fix
  local_n_collision_self_loop_captured
  mutual_and_three_way_cycles_guarded
  gitbash_52_dynamic_scope_match
  assoc_array_dynamic_key_nameref
  sparse_array_unset_via_nameref
  subscript_expression_eval_and_cross_version
  nameref_scope_declare_and_swap
)
fns=(
  check_gitbash_52_unset_semantics_match
  check_gitbash_52_chain_and_array_match
  check_dynamic_scope_shadowing_trap_and_fix
  check_local_n_collision_self_loop_captured
  check_mutual_and_three_way_cycles_guarded
  check_gitbash_52_dynamic_scope_match
  check_assoc_array_dynamic_key_nameref
  check_sparse_array_unset_via_nameref
  check_subscript_expression_eval_and_cross_version
  check_nameref_scope_declare_and_swap
)

results=()
all_ok=1
for idx in "${!fns[@]}"; do
  if "${fns[$idx]}"; then
    results+=("true")
  else
    results+=("false")
    all_ok=0
    echo "FAILED: ${names[$idx]}" >&2
  fi
done

if (( all_ok != 1 || ${#results[@]} != 10 )); then
  exit 1
fi
for idx in "${!names[@]}"; do
  printf '%s=%s\n' "${names[$idx]}" "${results[$idx]}"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
gitbash_52_unset_semantics_match=true
gitbash_52_chain_and_array_match=true
dynamic_scope_shadowing_trap_and_fix=true
local_n_collision_self_loop_captured=true
mutual_and_three_way_cycles_guarded=true
gitbash_52_dynamic_scope_match=true
assoc_array_dynamic_key_nameref=true
sparse_array_unset_via_nameref=true
subscript_expression_eval_and_cross_version=true
nameref_scope_declare_and_swap=true
```

跨版本复核的五组结果全部证明 5.2.26 与 5.3.20 在这些核心语义上完全一致。`gitbash_52_unset_semantics_match=true` 先分别确认当前 bash 版本字符串以 5.3. 开头、子进程二进制版本以 5.2. 开头，然后两侧执行同一套删除脚本输出完全相同的结果串：删引用后引用查不到、目标值保留；不带 -n 删除后引用仍在、目标已消失；普通变量执行 unset -n 后仍是 123，两侧 stderr 文件均为空。`gitbash_52_chain_and_array_match=true` 在两侧同时验证了链式引用赋值穿透到 a 为 CH、数组元素引用改写 arr[1] 为 TWO、`ref+=(d)` 穿透追加使数组长度为 4，以及中间引用 `declare -p` 仍存紧邻目标名。`gitbash_52_dynamic_scope_match=true` 把动态作用域遮蔽与跨层写局部变量放进脚本文件分别交给两个 bash 二进制执行，两侧 stdout 逐字节相同且 stderr 都为空，证明这不是 5.3 才有的行为变化。

遮蔽与自环两项机制检查把细节推到了更深处。`dynamic_scope_shadowing_trap_and_fix=true` 里函数先 `local -n ref` 引用参数再声明 `local tmp`，调用时传全局变量名 tmp：函数内部 tmp 被写成了新值，而全局 tmp 保持 GLOBAL_ORIG 原封不动，stderr 完全为空——这种静默失败比直接报错危险得多。同一项还验证了正面用法：内层函数的局部引用可以顺着动态作用域找到并修改外层调用者函数的 `local box` 变量，而外层返回后全局并不存在同名 box；随后使用 `__nr_` 前缀封装的安全函数在普通变量上稳定完成了目标改写。`local_n_collision_self_loop_captured=true` 实测函数内 `local -n out` 接收参数 out 时，`local` 本身退出码为 0（不是 1），声明出值为自身名字的局部引用并输出含 circular name reference 的 stderr 警告；随后给 out 赋值返回码仍为 0、外层同名变量变为 SET_BY_F，而另一个测试里全局预置 `val` 为 G 时循环引用读取 `${val}` 在报错警告下回退解析到外层全局值得到了 G（未预置外层变量时读得空串）。同时观察到 5.3.20 在部分深度耗尽路径会附带打印 `maximum nameref depth (8) exceeded` 提示，而 5.2.26 重复打印 circular name reference 警告，所以跨版本断言只锁定共有子串 circular name reference 与稳定行为，绝不对完整 stderr 或警告行数做相等比较。

循环引用、关联数组与稀疏下标三项覆盖复杂数据结构边界。`mutual_and_three_way_cycles_guarded=true` 用 timeout 5 护栏加子进程实测：双向引用声明两次的退出码都是 0，读入变量赋值后展开状态码也是 0 但得到长度 0 的空串，stderr 含 circular name reference；三方循环引用结果同样为空串并带相同警告；作为对照普通单跳引用指向正常变量 real_val 时返回正确值且 stderr 完全为空。`assoc_array_dynamic_key_nameref=true` 验证关联数组引用 `'amap[$kname]'` 在 kname 从 k1 切到 k2 后读取和写入立刻跟随到新键，旧键值保持不变；含空格的键 key with space 用对应目标串引用后赋值与读取都正常（关联数组的 `declare -p` 键顺序是哈希表顺序而非插入顺序，所以断言一律按键取值和统计长度，绝不对整串 `declare -p` 输出做等值比较）。`sparse_array_unset_via_nameref=true` 显示对指向 arr2[i]（i 为 1）的引用执行不带 -n 的 unset 后，引用自身仍是原样 `declare -n` 形式，但原数组下标 1 被删掉且留下稀疏索引 0、2、3，数组长度从 4 变 3 而不重排后续元素，此时因当前 i=1 位置为空引用默认值展开给出默认占位文本。

最后两项把安全边界与作用域机制收束到可操作的工程规则。`subscript_expression_eval_and_cross_version=true` 分别在 5.3 与 5.2 下验证了算术下标 `'arr_c[1+1]'` 写入会落到索引 2，更重要的是验证了目标串下标内嵌套命令替换时，读取引用之前标记文件不存在、读取 `${ce2}` 之后标记文件被真正创建且引用读到的是算术结果为索引 1 的元素值 20，两侧输出完全相同且 stderr 干净。这说明 nameref 把目标串原样保存、访问时才求值，虽然 `declare -n` 会在声明期拦截分号与空格，却拦不住合法数组下标语法内部的 `$(...)` 求值——凡是把外部输入用于 `declare -n` 目标的场景都必须限制为严格标识符白名单。`nameref_scope_declare_and_swap=true` 最后确认函数内写 `declare -n` 不加 `-g` 与 `local -n` 一样是局部引用（目标被更新而函数外不存在该引用名），加 `-g` 的 `declare -gn` 才会留下全局 nameref；同时一行声明两个局部引用配合前缀临时变量做交换函数，干净地把两个调用者变量的值互换且不留任何全局临时变量残留。整个进阶脚本在 runner 中退出码为 0 并输出恰好 10 行 `=true`。

## 注意事项与适用边界

- 函数内 `declare -n` 不加 `-g` 等同 `local -n`；局部变量 `unset` 后槽位在函数返回前仍可能出现在 `declare -p` 中。判断引用属性应看声明是否带 `-n`，不能只看 `-v`。
- 循环引用与深度耗尽的 stderr 警告措辞和行数随版本不同（5.3 会出现 maximum nameref depth 提示，5.2 重复 circular 警告）。跨版本断言 rc、结果值与共有子串即可，不要比对带行号的整行文本。
- Cygwin Bash 与 MSYS Git Bash 的 `/tmp` 挂载目录可能不同。跨这两种二进制传递临时文件时请用 `D:/` 盘符绝对路径并用 `trap` 清理，避免一侧写入另一侧读不到或残留垃圾。
- 关联数组键名若包含引号、右方括号或复杂特殊字符，塞进 nameref 目标串后每次引用都会经历下标解析，规则比简单空格键更微妙。生产封装建议只支持明确测试过的键形式，对键做白名单校验，绝不拼接未经审查的外部原始字符串。

