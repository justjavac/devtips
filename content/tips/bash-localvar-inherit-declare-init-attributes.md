---
title: Bash localvar_inherit：local 继承与 91 拼接坑
slug: bash-localvar-inherit-declare-init-attributes
summary: 实测 localvar_inherit 属性继承与 local 退出码掩盖规则。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-19'
publishedAt: '2026-08-19'
tags:
- bash
- shell
- shopt
- variables
---

实测 Bash `local` 与 `shopt` 选项 `localvar_inherit` 组合下的初值遮蔽、动态作用域继承、属性继承和失败退出码掩盖规律。

Bash 函数里写局部变量最常用的形式是 `local x` 或 `local x=0`，很多人默认这两种写法的行为只取决于函数内部，和外层有什么全局变量无关。事实并非如此。当外层存在同名全局变量时，开关 `localvar_inherit` 会改变裸 `local x` 是否把外层的值和属性一起继承到局部作用域；更微妙的是，即便你写了 `local x=9` 显式给了初值，`localvar_inherit` 仍会影响外层变量的属性（比如整数属性 `-i`）是否被继承下来。属性继承与否直接决定随后的 `x+=1` 到底是数学加法算出 10，还是字符串拼接拼出 91——这就是本篇标题里那个反直觉数字的来历。

先划清内容边界：`declare` 各个标志位的基础速查已有专门文章讲解，nameref 间接引用别名也另有专文，本篇脚本和正文都不使用间接引用别名写法，也不罗列全标志表。`declare -p` 在本篇只充当一个观测镜头：在函数内部打印单个变量的当前声明状态字符串，用精确的字符串相等比较判断 `-i`、`-x`、`-a`、`-l`、`-u`、`-r` 这些属性到底有没有被继承到局部变量上。所有测试脚本第一行有效配置都是 `export LC_ALL=C`，确保错误消息固定为英文短语，从而能在不同语言环境的机器上稳定做包含匹配。

除了初值与属性，本篇还用同样篇幅把 `local` 的两类硬失败和一类静默失败测清楚：在非函数环境（包括顶层的圆括号子 shell，因为子 shell 并不是函数）里执行 `local` 返回码为 1；在函数内试图声明与全局只读变量同名的局部变量无论开关状态如何都返回 1；而 `local v=$(命令)` 会把命令替换内部的非零退出码掩盖成 `local` 内建自身的 0。这些失败后面一旦紧跟 `printf` 或 `echo`，整体 `$?` 立刻被刷成 0，外层调用者完全察觉不到出错。本篇所有结论都在 Bash 5.3.20（Cygwin 版）和 Git Bash 5.2.26（MSYS 版）上双端实跑，退出码为 0、外层标准错误为空且两端标准输出逐字节一致。

## 操作与核心参数

下面这段核心代码在 41 行内演示三组最核心的对照：同名全局 `gv` 在 `localvar_inherit` 关与开时裸 `local gv` 的值差异（未设置与继承 `GLOB`），以及 `local gv=$gv` 右值先展开在两种开关下都拿到 `GLOB`；整数全局变量 `g_i9` 下 `local g_i9=9` 后接 `+=1` 在关继承时拼出 91、开继承时算出 10，而显式写 `local -i cnt=9` 在两种开关下都算出 10；最后验证顶层子 shell 中 `local` 返回码为 1 且标准错误含英文固定短语，以及 `local v=$(false)` 把内部失败码掩盖成 0。

代码里所有预期失败的标准错误都重定向到了 `mktemp -d` 创建的临时目录文件里，脚本退出前用 `trap` 统一清理临时目录并把 `localvar_inherit` 复位为关闭。只有全部 `[[ ... ]]` 断言通过才会打印四行纯 ASCII 摘要；你可以分别在 Git Bash 和 Cygwin Bash 下直接执行，看到的四行文字完全相同。

```bash
#!/usr/bin/env bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'shopt -u localvar_inherit; rm -rf -- "$tmp"' EXIT

gv='GLOB'
f_bare() { local gv; printf '%s' "${gv-UNSET}"; }
f_self() { local gv=$gv; printf '%s' "${gv-UNSET}"; }
declare -i g_i9=7
f_i9() { local g_i9=9; g_i9+=1; declare -p g_i9; }
f_explicit_i() { local -i cnt=9; cnt+=1; declare -p cnt; }

shopt -u localvar_inherit
b_off=$(f_bare)
s_off=$(f_self)
i9_off=$(f_i9)
e_off=$(f_explicit_i)
shopt -s localvar_inherit
b_on=$(f_bare)
s_on=$(f_self)
i9_on=$(f_i9)
e_on=$(f_explicit_i)
shopt -u localvar_inherit

( local out_v='x' ) >"$tmp/top_o" 2>"$tmp/top_e"
top_rc=$?
f_mask() { local v=$(false); lrc=$?; printf '%s' "$lrc"; }
mask_lrc=$(f_mask 2>"$tmp/m_e")
top_err=$(<"$tmp/top_e")

[[ "$b_off" == 'UNSET' && "$b_on" == 'GLOB' ]] || exit 1
[[ "$s_off" == 'GLOB' && "$s_on" == 'GLOB' ]] || exit 1
[[ "$i9_off" == 'declare -- g_i9="91"' && "$i9_on" == 'declare -i g_i9="10"' ]] || exit 1
[[ "$e_off" == 'declare -i cnt="10"' && "$e_on" == 'declare -i cnt="10"' ]] || exit 1
[[ "$top_rc" == 1 && "$top_err" == *'local: can only be used in a function'* ]] || exit 1
[[ "$mask_lrc" == '0' && ! -s "$tmp/m_e" ]] || exit 1

printf 'bare off=%s on=%s self off=%s on=%s\n' "$b_off" "$b_on" "$s_off" "$s_on"
printf 'i9_off=[%s] i9_on=[%s]\n' "$i9_off" "$i9_on"
printf 'explicit_i_off=[%s] explicit_i_on=[%s]\n' "$e_off" "$e_on"
printf 'outside_fn_rc=%s cmdsub_mask_lrc=%s\n' "$top_rc" "$mask_lrc"
```

| 开关开启时的实测行为 | 开关关闭时的行为 | 开关开启时的实测行为 |
|---|---|---|
| 裸 `local gv`（无赋值表达式） | 新建未设置状态的局部变量遮蔽全局，`${gv-UNSET}` 得 `UNSET` | 继承最近外层动态作用域同名变量的值，本例得 `GLOB` |
| 自引用初值 `local gv=$gv` | 右值在局部变量创建前先展开，`$gv` 读外层值得 `GLOB` | 右值同样先展开，输出仍是 `GLOB`，不受开关影响 |
| 显式值 `local gv=EXP` 与属性继承 | 初值取显式给定的文本，但局部属性不继承外层标志 | 初值仍取显式文本，但会继承外层 `-i` 等属性标志 |
| 整数属性 `+=` 运算 `iv+=1` | 无 `-i` 时按字符串尾部拼接，`9` 加 `1` 得到文本 `91` | 若外层有 `-i` 被继承则做算术加法得到 `10`；外层无 `-i` 仍拼成 91 |
| 显式声明标志如 `local -i` / `local -l` | 显式给出的属性直接生效，例如 `plainloc` 声明后 `declare -i` | 同样直接生效，结果与关闭开关完全一致 |
| 非函数上下文执行 `local` | 返回码 1，标准错误含 `local: can only be used in a function` | 与开关无关仍返回 1；后续紧跟 `printf` 会把子 shell 整体码刷成 0 |
| 函数内 `local` 同名只读全局变量 | `local` 返回码 1，局部变量未建成，仍读到全局原值 | 返回码同为 1 且同样读到全局原值，`localvar_inherit` 帮不上忙 |

## 函数库计数器受外层全局变量污染排查

设想你维护一个 Bash 工具函数库，其中有个循环统计函数里写着 `local cnt=0`，循环体用 `cnt+=1` 累加计数。在本地交互终端里跑测试一切正常，结果合入同事的部署脚本后，输出日志里计数突然变成了 `"01"`、`"02"` 这种字符串拼接结果，而同事环境里同一段库代码在另一个 `shopt` 设置下又输出正常的 `1`、`2`。排查半天发现：同事的部署脚本在全局作用域碰巧定义了一个同名整数变量 `declare -i cnt=100`，同时开启了 `shopt -s localvar_inherit`；你的函数里虽然写了 `local cnt=0`，显式初值 `0` 本身没有被外层 100 覆盖，但是外层的 `-i` 属性跟着继承下来了——而你自己单独运行库脚本时 `localvar_inherit` 默认是关闭的，没有 `-i` 时 `cnt` 初值是字符串 `'0'`，`cnt+=1` 执行字符串拼接就变成 `'01'`。

本篇进阶脚本里 `caller_local_int_attr_concat_vs_add` 用例更极端地证明了这一点：即使全局 `cntg` 是普通字符串变量，只要调用者函数的 `local -i cntg` 带有整数属性，被调用函数里的 `local cntg=2` 在开启继承时就能从调用者的局部变量继承 `-i`，结果算出 `declare -i cntg="3"`；关闭继承时同一函数却输出 `declare -- cntg="21"`。也就是说一个函数里 `local cnt=...` 的实际数值语义可能被调用链上游任意一层的同名变量和全局 `shopt` 开关共同改变。修复规范非常简单粗暴且有效：凡是计数器、索引、循环次数，一律显式写 `local -i cnt=0` 或 `local -i cntg=2`，在 `local` 命令行里直接声明需要的属性，绝不依赖外层变量属性继承；需要导出属性就写 `local -x`，需要小写转换就写 `local -l`。

场景中的第二类隐患来自退出码误判。假设函数里有 `local tmp=$(some_cmd)` 做初始化，作者随后用 `if ! some_init_fn; then ...` 或检查 `$?` 判断初始化是否成功。由于 `local` 是内建命令，`local` 执行成功自身返回 0，命令替换里 `some_cmd` 返回非零码就被吞掉了，外层看到的是一片祥和的 0，甚至 `some_cmd` 本身完全静默连一行标准错误都不输出。排查这类问题时，第一步先把 `local` 声明与赋值拆开写成 `local tmp` 和 “tmp=$(some_cmd)” 两行，第二步确保读取 `$?` 的语句紧挨着被测命令放在下一行（先存进 “lrc=$?”），不要让后面的 `printf` 把真实返回码覆盖掉。脚本中所有需要切换 `localvar_inherit` 的地方也应在局部保存原开关状态并在退出前恢复，避免测试完把全局 shell 选项留在打开状态污染后续函数。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'shopt -u localvar_inherit; rm -rf -- "$tmp"' EXIT

r1=0; r2=0; r3=0; r4=0; r5=0; r6=0; r7=0; r8=0; r9=0; r10=0

gv='GLOB'
f_bare() { local gv; printf '%s' "${gv-UNSET}"; }
f_explicit() { local gv='EXP'; printf '%s' "$gv"; }
f_empty_dash() { local gv=''; printf '%s' "${gv-UNSET}"; }
f_empty_colon() { local gv=''; printf '%s' "${gv:-UNSET}"; }

shopt -u localvar_inherit
if shopt -q localvar_inherit; then q_off=0; else q_off=1; fi
b_off=$(f_bare 2>"$tmp/k1_b_off")
e_off=$(f_explicit 2>"$tmp/k1_e_off")
shopt -s localvar_inherit
if shopt -q localvar_inherit; then q_on=0; else q_on=1; fi
b_on=$(f_bare 2>"$tmp/k1_b_on")
e_on=$(f_explicit 2>"$tmp/k1_e_on")
shopt -u localvar_inherit
e_dash=$(f_empty_dash)
e_colon=$(f_empty_colon)

if [[ "$q_off" == 1 && "$q_on" == 0 && "$b_off" == 'UNSET' && "$b_on" == 'GLOB' \
   && "$e_off" == 'EXP' && "$e_on" == 'EXP' && -z "$e_dash" && "$e_colon" == 'UNSET' \
   && ! -s "$tmp/k1_b_off" && ! -s "$tmp/k1_b_on" ]]; then
    r1=1
fi

f_selfrhs() { local gv=$gv; printf '%s' "${gv-UNSET}"; }
shopt -u localvar_inherit
s_off=$(f_selfrhs 2>"$tmp/k2_off")
shopt -s localvar_inherit
s_on=$(f_selfrhs 2>"$tmp/k2_on")
shopt -u localvar_inherit
if [[ "$s_off" == 'GLOB' && "$s_on" == 'GLOB' && ! -s "$tmp/k2_off" && ! -s "$tmp/k2_on" ]]; then
    r2=1
fi

arrg=('a' 'b')
f_scalar() { local gv; gv='LOCAL'; printf '%s' "$gv"; }
f_mut_arr() { local arrg; arrg[0]='MUT'; printf '%s' "${arrg[0]}"; }
shopt -s localvar_inherit
fn_s=$(f_scalar 2>"$tmp/k3_s")
fn_a=$(f_mut_arr 2>"$tmp/k3_a")
shopt -u localvar_inherit
if [[ "$fn_s" == 'LOCAL' && "$gv" == 'GLOB' && "$fn_a" == 'MUT' \
   && "${arrg[0]}" == 'a' && "${arrg[1]}" == 'b' && "${#arrg[@]}" == 2 \
   && ! -s "$tmp/k3_s" && ! -s "$tmp/k3_a" ]]; then
    r3=1
fi

declare -i iv=5
f_dp_iv() { local iv; iv+=3; declare -p iv; }
f_dp_off_iv() { local iv; declare -p iv; }
shopt -s localvar_inherit
dp_iv=$(f_dp_iv 2>"$tmp/k4_on")
shopt -u localvar_inherit
dp_iv_off=$(f_dp_off_iv 2>"$tmp/k4_off")
if [[ "$dp_iv" == 'declare -i iv="8"' && "$dp_iv_off" == 'declare -- iv' \
   && ! -s "$tmp/k4_on" && ! -s "$tmp/k4_off" ]]; then
    r4=1
fi

declare -x xv='EXP_VAL'
f_dp_xv() { local xv; declare -p xv; }
f_child_xv() { local xv; ( printf '%s' "${xv-UNSET_IN_SUB}" ); }
shopt -s localvar_inherit
dp_xv=$(f_dp_xv 2>"$tmp/k5_on")
c_on=$(f_child_xv 2>"$tmp/k5_c_on")
shopt -u localvar_inherit
c_off=$(f_child_xv 2>"$tmp/k5_c_off")
if [[ "$dp_xv" == 'declare -x xv="EXP_VAL"' && "$c_off" == 'UNSET_IN_SUB' && "$c_on" == 'EXP_VAL' \
   && ! -s "$tmp/k5_on" && ! -s "$tmp/k5_c_on" && ! -s "$tmp/k5_c_off" ]]; then
    r5=1
fi

declare -a av=('x' 'y')
declare -l lv='LOW'
declare -u uv='low'
f_dp_av() { local av; av[1]='z'; declare -p av; }
f_dp_lv() { local lv; lv='AbCd'; declare -p lv; }
f_dp_uv() { local uv; uv='aBcD'; declare -p uv; }
shopt -s localvar_inherit
dp_av=$(f_dp_av 2>"$tmp/k6_av")
dp_lv=$(f_dp_lv 2>"$tmp/k6_lv")
dp_uv=$(f_dp_uv 2>"$tmp/k6_uv")
shopt -u localvar_inherit
dp_uv_off=$(f_dp_uv 2>"$tmp/k6_uv_off")
if [[ "$dp_av" == 'declare -a av=([0]="x" [1]="z")' \
   && "$dp_lv" == 'declare -l lv="abcd"' \
   && "$dp_uv" == 'declare -u uv="ABCD"' \
   && "$dp_uv_off" == 'declare -- uv="aBcD"' \
   && ! -s "$tmp/k6_av" && ! -s "$tmp/k6_lv" && ! -s "$tmp/k6_uv" ]]; then
    r6=1
fi

declare -i g_i9=7
s_var='7'
f_i9() { local g_i9=9; g_i9+=1; declare -p g_i9; }
f_iv_a() { local iv=9; iv+=1; declare -p iv; }
f_svar() { local s_var=9; s_var+=1; declare -p s_var; }
shopt -u localvar_inherit
i9_off=$(f_i9 2>"$tmp/k7_off")
shopt -s localvar_inherit
i9_on=$(f_i9 2>"$tmp/k7_on")
iv_on=$(f_iv_a 2>"$tmp/k7_iva")
sv_on=$(f_svar 2>"$tmp/k7_sv")
shopt -u localvar_inherit
if [[ "$i9_off" == 'declare -- g_i9="91"' && "$i9_on" == 'declare -i g_i9="10"' \
   && "$iv_on" == 'declare -i iv="10"' && "$sv_on" == 'declare -- s_var="91"' \
   && ! -s "$tmp/k7_off" && ! -s "$tmp/k7_on" && ! -s "$tmp/k7_iva" ]]; then
    r7=1
fi

f_plain_i() { local -i plainloc=5; plainloc+=2; declare -p plainloc; }
f_plain_l() { local -l plainl='AbC'; declare -p plainl; }
shopt -u localvar_inherit
pi_off=$(f_plain_i 2>"$tmp/k8_pi_off")
pl_off=$(f_plain_l 2>"$tmp/k8_pl_off")
shopt -s localvar_inherit
pi_on=$(f_plain_i 2>"$tmp/k8_pi_on")
shopt -u localvar_inherit
if [[ "$pi_off" == 'declare -i plainloc="7"' && "$pi_on" == 'declare -i plainloc="7"' \
   && "$pl_off" == 'declare -l plainl="abc"' \
   && ! -s "$tmp/k8_pi_off" && ! -s "$tmp/k8_pi_on" && ! -s "$tmp/k8_pl_off" ]]; then
    r8=1
fi

( local top_v='x'; lrc=$?; printf '%s' "$lrc" ) >"$tmp/k9_top_o" 2>"$tmp/k9_top_e"
masked_rc=$?
( local top_v2='x' ) >"$tmp/k9_top_o2" 2>"$tmp/k9_top_e2"
direct_rc=$?
top_out=$(<"$tmp/k9_top_o")
top_err=$(<"$tmp/k9_top_e")
top_err2=$(<"$tmp/k9_top_e2")
if [[ "$masked_rc" == 0 && "$direct_rc" == 1 && "$top_out" == '1' \
   && "$top_err" == *"local: can only be used in a function"* \
   && "$top_err2" == *"local: can only be used in a function"* ]]; then
    r9=1
fi

readonly rog='RO_FIXED'
f_ro_bare() { local rog; lrc=$?; printf '%s|%s' "$lrc" "${rog-UNSET}"; }
shopt -s localvar_inherit
ro_on=$(f_ro_bare 2>"$tmp/k10_on_e")
shopt -u localvar_inherit
ro_off=$(f_ro_bare 2>"$tmp/k10_off_e")
f_mask() { local rog; printf 'after local\n'; }
f_nomask() { local rog; lrc=$?; return "$lrc"; }
f_mask >"$tmp/k10_mask_o" 2>"$tmp/k10_mask_e"
mrc=$?
f_nomask >"$tmp/k10_nomask_o" 2>"$tmp/k10_nomask_e"
nrc=$?
ro_on_e=$(<"$tmp/k10_on_e")
ro_off_e=$(<"$tmp/k10_off_e")
mask_e=$(<"$tmp/k10_mask_e")
nomask_e=$(<"$tmp/k10_nomask_e")
if [[ "$ro_off" == '1|RO_FIXED' && "$ro_on" == '1|RO_FIXED' \
   && "$mrc" == 0 && "$nrc" == 1 \
   && "$ro_on_e" == *readonly* && "$ro_off_e" == *readonly* \
   && "$mask_e" == *readonly* && "$nomask_e" == *readonly* ]]; then
    r10=1
fi

if [[ "$r1$r2$r3$r4$r5$r6$r7$r8$r9$r10" != '1111111111' ]]; then
    exit 1
fi

shopt -u localvar_inherit
printf '%s\n' \
    'bare_local_shopt_switch_value=true' \
    'self_rhs_pre_expansion_both_modes=true' \
    'local_copy_isolates_global=true' \
    'attr_int_bare_local_inherit=true' \
    'attr_export_and_subshell_view=true' \
    'attr_array_and_case_inherit=true' \
    'explicit_init_attr_inherit_91_vs_10=true' \
    'explicit_local_flags_ignore_shopt=true' \
    'outside_function_local_rc_and_mask=true' \
    'readonly_global_local_fail_both_modes=true'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
bare_local_shopt_switch_value=true
self_rhs_pre_expansion_both_modes=true
local_copy_isolates_global=true
attr_int_bare_local_inherit=true
attr_export_and_subshell_view=true
attr_array_and_case_inherit=true
explicit_init_attr_inherit_91_vs_10=true
explicit_local_flags_ignore_shopt=true
outside_function_local_rc_and_mask=true
readonly_global_local_fail_both_modes=true
```

![Bash localvar_inherit：local 继承与 91 拼接坑 终端实测输出截图](/images/bash-localvar-inherit-declare-init-attributes-output.png)

第一行 `bare_local_shopt_switch_value=true` 把裸 `local` 的值与“未设置状态”讲透。脚本先用 `shopt -u localvar_inherit` 关闭开关并验证 `shopt -q localvar_inherit` 返回 1（`shopt -q` 本身不打印文字，只用退出码 0 表示开、1 表示关），此时调用 `f_bare` 里的裸 `local gv` 使 `${gv-UNSET}` 输出 `'UNSET'`；开启开关后 `shopt -q` 返回 0，裸 `local gv` 继承全局 “gv='GLOB'” 输出 `'GLOB'`。为什么必须用不带冒号的 `${gv-UNSET}` 来测？因为脚本同时对比了空字符串初值的情况：`local gv=''` 后 `${gv-UNSET}` 展开为空串（长度为 0），而 `${gv:-UNSET}` 才会输出 `'UNSET'`。这证明开关关闭时裸 `local gv` 创建的是一个真正处于“未赋值（unset）”状态的局部变量，而不是赋了一个空字符串。显式赋值 `local gv='EXP'` 在开关关、开两种状态下输出都是 `'EXP'`，说明显式值永远优先于继承初值。第二行 `self_rhs_pre_expansion_both_modes=true` 验证 `local gv=$gv` 在关、开下都得 `'GLOB'`：Bash 在执行 `local` 内建之前先对整条命令的参数做展开，右侧 `$gv` 在那一刻解析的还是外层作用域的全局值，随后才把字符串 `'GLOB'` 赋给刚创建的局部变量，与 `localvar_inherit` 是否继承初值无关。

第三行 `local_copy_isolates_global=true` 验证继承得到的是独立副本而不是别名引用：开启继承后函数内 `local gv` 拿到 `'GLOB'` 再改成 `'LOCAL'`，函数返回后外层 `gv` 仍是 `'GLOB'`；全局数组 “arrg=('a' 'b')” 在函数内 `local arrg` 后把第 0 个元素改为 `'MUT'`，函数内打印是 `'MUT'`，但函数外的 `${arrg[0]}` 仍为 `'a'`、`${arrg[1]}` 仍为 `'b'` 且数组长度仍为 2。这与间接引用别名机制指向同一变量的行为完全相反，本篇不展开别名写法，只要记住 `local` 继承的是值拷贝。第四行 `attr_int_bare_local_inherit=true` 开始看属性继承：全局 `declare -i iv=5`，开启继承时函数内裸 `local iv; iv+=3; declare -p iv` 输出精确字符串 `declare -i iv="8"`；关闭继承时裸 `local iv` 的 `declare -p iv` 输出精确为 `declare -- iv`——注意 `declare --` 后面只有变量名，既没有 `-i` 标志也没有 `="..."` 赋值部分，因为该局部变量尚未被赋值。第五行 `attr_export_and_subshell_view=true` 验证导出属性：全局 `declare -x xv='EXP_VAL'`，开启继承时局部 `declare -p xv` 精确输出 `declare -x xv="EXP_VAL"`；而在函数里声明 `local xv` 后再起圆括号子 shell 读取 `${xv-UNSET_IN_SUB}`，关闭继承输出 `'UNSET_IN_SUB'`、开启继承输出 `'EXP_VAL'`。原因是子 shell 通过 fork 继承的是当前进程此刻的动态变量视图：关闭继承时函数里的 `local xv` 已经把 `xv` 遮蔽成未设置局部变量，子 shell 自然也看不到全局值。

第六行 `attr_array_and_case_inherit=true` 一次核对了数组与大小写转换三种属性的精确继承字符串：`declare -a av=('x' 'y')` 下函数内 `local av; av[1]='z'` 得到 `declare -a av=([0]="x" [1]="z")`（`-a` 属性连同数组元素结构一起继承）；`declare -l lv='LOW'` 下 `local lv; lv='AbCd'` 得到 `declare -l lv="abcd"`（继承来的 `-l` 属性在后续赋值 `'AbCd'` 时把内容转成了小写）；`declare -u uv='low'` 下开启继承 `local uv; uv='aBcD'` 得到 `declare -u uv="ABCD"`，而关闭继承同一赋值得到 `declare -- uv="aBcD"`（没继承 `-u`，所以混合大小写原样保留且声明标志变回普通 `--`）。第七行 `explicit_init_attr_inherit_91_vs_10=true` 是全篇最有代表性的反差：全局 `declare -i g_i9=7` 时函数写 `local g_i9=9; g_i9+=1`，关继承输出 `declare -- g_i9="91"`（显式给了初值 9，但没继承 `-i`，`+=1` 走字符串拼接），开继承输出 `declare -i g_i9="10"`（继承 `-i` 后做 9+1 算术加法）。脚本还对比了 “iv=9” 在开继承下输出 `declare -i iv="10"`，以及普通字符串全局 “s_var='7'” 即使开继承，`local s_var=9; s_var+=1` 依然输出 `declare -- s_var="91"`——因为继承只能继承外层已有的属性，外层自己没有 `-i`，开开关也变不出 `-i`。

第八行 `explicit_local_flags_ignore_shopt=true` 给出稳妥解法的证据：显式写 `local -i plainloc=5; plainloc+=2; declare -p plainloc` 在开关关、开时都精确得到 `declare -i plainloc="7"`，显式 `local -l plainl='AbC'` 在关继承时也精确得到 `declare -l plainl="abc"`。只要属性写在 `local` 自己的选项里，就完全不受 `localvar_inherit` 和外层同名变量属性的摆布。最后两行处理失败返回码与掩盖：第九行 `outside_function_local_rc_and_mask=true` 在顶层圆括号子 shell 里执行 `local top_v='x'`，紧跟 “lrc=$?” 保存后 `lrc` 为 `1`，写入临时文件的标准错误匹配通配模式包含英文短语 `local: can only be used in a function`；但因为这个子 shell 最后一条命令是 `printf`，子 shell 整体退出码 `$?` 实测是 `0`（`masked_rc`），而直接跑不含尾部 `printf` 的 `( local top_v2='x' )` 得到的退出码就是 `1`（`direct_rc`）。同一对子 shell 对比直观地演示了“命令本身失败了，但后续成功命令把外层看到的退出码洗成 0”。第十行 `readonly_global_local_fail_both_modes=true` 验证全局 `readonly rog='RO_FIXED'` 的冲突：函数 `f_ro_bare` 里 `local rog` 在开关开、关下捕获到的 `lrc` 都是 `1`，函数内随后读 `${rog-UNSET}` 仍得到全局值 `'RO_FIXED'`（两组输出均为文本 `1|RO_FIXED`），标准错误文件非空且都包含 `readonly` 字样；函数里 `local` 失败后紧跟 `printf` 的 `f_mask` 整体返回码是 `0`（`mrc`），而把 `lrc` 用 `return "$lrc"` 显式返回的 `f_nomask` 整体返回码是 `1`（`nrc`）。脚本对标准错误只做短语包含匹配和非空判断而不比对固定字节数，是因为标准错误前面带有脚本路径和行号，换目录或插行后字节数必然变化，包含短语才是稳健断言。

## 常见报错与排查对照

Bash `local` 相关问题大多不抛 shell 级致命异常而是返回码 1 或被后续命令掩盖，还有些表现为静默的值类型变化。下面按现象列出原因与处理手段。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数内 `local` 报 `can only be used in a function` | 在脚本顶层或顶层 `( ... )` 子 shell 里调用 `local`，子 shell 不是函数 | 把局部变量逻辑封装进真正的函数体，或顶层改用普通变量赋值 |
| 计数器 `+=1` 算出 `91` 或 `01` 字符串 | 局部变量未继承 `-i` 属性，普通字符串变量上 `+=` 执行尾部拼接 | 计数器显式声明为 `local -i count=0`，不依赖外层属性继承 |
| 开启 `localvar_inherit` 后函数行为随调用者改变 | 继承来源是最近外层动态作用域，调用者同名局部变量会被当作来源 | 函数局部变量显式赋初值与属性，避免依赖环境里的同名变量 |
| `local rog` 返回 1 但函数整体退出码为 0 | `local` 因全局只读同名失败，后续 `printf` 等命令返回 0 覆盖了 `$?` | 紧跟 `local` 下一行执行 `lrc=$?` 保存并在失败时 `return "$lrc"` |
| `local v=$(false)` 静默通过且无报错文字 | `local` 内建自身成功返回 0 掩盖了 `$()` 的 1，且 `false` 本就不输出错误 | 拆成 `local v` 与 `v=$(false)` 两行，或先执行命令再 `local v=$out` |
| `shopt -s` 写在函数里导致后续函数行为变了 | `shopt` 选项是 shell 全局状态，不随函数返回自动复位 | 在函数内记录原状态后恢复，或放进 `( ... )` 子 shell 隔离执行 |
| 标准错误日志跨机器整行比对失败 | 标准错误前缀包含脚本绝对路径与行号，不同运行目录内容不同 | 设 `LC_ALL=C` 后用 `[[ "$err" == *短语* ]]` 包含匹配并检查非空 |

## 动态作用域继承与命令替换退出码矩阵

进阶脚本跳出“只看全局变量”的视角，直接测试 Bash 动态作用域下 `localvar_inherit` 到底从哪一层继承：当调用者函数自己声明了同名局部变量（包括带 `-i` 属性的整数局部变量）时，被调用函数的裸 `local` 和自引用右值 `$gv` 会读到谁。脚本随后验证外层变量未设置时的行为、命令替换与 `local` 组合的四种退出码结果、`shopt` 选项泄漏与恢复惯用写法、局部只读 `local -r` 的执行限制，以及 `+=` 在标量和数组上的组合矩阵。

全部 10 组用例都在 Bash 5.3.20 与 Git Bash 5.2.26 两端跑通且输出逐字节相同，标准错误始终通过重定向文件干净收集，没有任何预期报错漏到脚本外部。下面分四段对照十行 `=true` 输出展开原理。

```bash
#!/usr/bin/env bash
export LC_ALL=C
tmp=$(mktemp -d)
trap 'shopt -u localvar_inherit; rm -rf -- "$tmp"' EXIT

r1=0; r2=0; r3=0; r4=0; r5=0; r6=0; r7=0; r8=0; r9=0; r10=0

gv='GLOBAL_V'
inner_bare() { local gv; printf '%s' "${gv-UNSET}"; }
caller_fn() { local gv='CALLER_V'; inner_bare; }
shopt -u localvar_inherit
off_res=$(caller_fn 2>"$tmp/k1_off")
shopt -s localvar_inherit
on_res=$(caller_fn 2>"$tmp/k1_on")
shopt -u localvar_inherit
if [[ "$off_res" == 'UNSET' && "$on_res" == 'CALLER_V' && "$gv" == 'GLOBAL_V' \
   && ! -s "$tmp/k1_off" && ! -s "$tmp/k1_on" ]]; then
    r1=1
fi

g_chain='G0'
l3_bare() { local g_chain; printf '%s' "${g_chain-UNSET}"; }
l3_self() { local g_chain=$g_chain; printf '%s' "${g_chain-UNSET}"; }
l2_fn() { local g_chain='L2'; printf '%s|%s' "$(l3_bare)" "$(l3_self)"; }
l1_fn() { local g_chain='L1'; l2_fn; }
shopt -u localvar_inherit
ch_off=$(l1_fn 2>"$tmp/k2_off")
shopt -s localvar_inherit
ch_on=$(l1_fn 2>"$tmp/k2_on")
shopt -u localvar_inherit
if [[ "$ch_off" == 'UNSET|L2' && "$ch_on" == 'L2|L2' && "$g_chain" == 'G0' \
   && ! -s "$tmp/k2_off" && ! -s "$tmp/k2_on" ]]; then
    r2=1
fi

cntg=100
inner_cnt() { local cntg=2; cntg+=1; declare -p cntg; }
inner_exp() { local -i cntg=2; cntg+=1; declare -p cntg; }
caller_int() { local -i cntg=5; inner_cnt; }
caller_exp() { local -i cntg=5; inner_exp; }
shopt -u localvar_inherit
ci_off=$(caller_int 2>"$tmp/k3_off")
ce_off=$(caller_exp 2>"$tmp/k3_ceo")
shopt -s localvar_inherit
ci_on=$(caller_int 2>"$tmp/k3_on")
shopt -u localvar_inherit
if [[ "$ci_off" == 'declare -- cntg="21"' && "$ci_on" == 'declare -i cntg="3"' \
   && "$ce_off" == 'declare -i cntg="3"' \
   && ! -s "$tmp/k3_off" && ! -s "$tmp/k3_on" && ! -s "$tmp/k3_ceo" ]]; then
    r3=1
fi

unset -v un_g
f_un() { local un_g; printf '%s' "${un_g-UNSET}"; }
f_un_colon() { local un_g; printf '%s' "${un_g:-DEFAULT}"; }
f_un_dp() { local un_g; declare -p un_g; }
shopt -s localvar_inherit
u_val=$(f_un 2>"$tmp/k4_u")
u_colon=$(f_un_colon 2>"$tmp/k4_uc")
u_dp=$(f_un_dp 2>"$tmp/k4_ud")
shopt -u localvar_inherit
if [[ "$u_val" == 'UNSET' && "$u_colon" == 'DEFAULT' && "$u_dp" == 'declare -- un_g' \
   && ! -s "$tmp/k4_u" && ! -s "$tmp/k4_uc" && ! -s "$tmp/k4_ud" ]]; then
    r4=1
fi

f_rc7() { printf 'payload'; return 7; }
out_v=$(f_rc7 2>"$tmp/k5_plain_e")
plain_rc=$?
f_in_local() { local v=$(f_rc7); lrc=$?; printf '%s|%s' "$lrc" "$v"; }
f_split() { local v; v=$(f_rc7); lrc=$?; printf '%s|%s' "$lrc" "$v"; }
in_res=$(f_in_local 2>"$tmp/k5_in_e")
split_res=$(f_split 2>"$tmp/k5_split_e")
if [[ "$plain_rc" == 7 && "$out_v" == 'payload' && "$in_res" == '0|payload' \
   && "$split_res" == '7|payload' \
   && ! -s "$tmp/k5_plain_e" && ! -s "$tmp/k5_in_e" && ! -s "$tmp/k5_split_e" ]]; then
    r5=1
fi

f_m1() { local v=$(false); lrc=$?; printf '%s|%s' "$lrc" "${#v}"; }
f_m2() { local v; v=$(false); lrc=$?; printf '%s|%s' "$lrc" "${#v}"; }
m1_res=$(f_m1 2>"$tmp/k6_m1_e")
m2_res=$(f_m2 2>"$tmp/k6_m2_e")
if [[ "$m1_res" == '0|0' && "$m2_res" == '1|0' \
   && ! -s "$tmp/k6_m1_e" && ! -s "$tmp/k6_m2_e" ]]; then
    r6=1
fi

shopt -u localvar_inherit
f_leak() { shopt -s localvar_inherit; }
f_leak 2>"$tmp/k7_leak_e"
if shopt -q localvar_inherit; then leaked=1; else leaked=0; fi
shopt -u localvar_inherit
( shopt -s localvar_inherit ) 2>"$tmp/k7_sub_e"
if shopt -q localvar_inherit; then sub_leak=1; else sub_leak=0; fi

gv='GLOB'
f_bare_local_probe() { local gv; printf '%s' "${gv-UNSET}"; }
with_inherit_fn() {
    local was_on=0
    if shopt -q localvar_inherit; then was_on=1; fi
    shopt -s localvar_inherit
    local res
    res=$(f_bare_local_probe 2>"$tmp/k7_in_probe_e")
    if [ "$was_on" -eq 1 ]; then shopt -s localvar_inherit; else shopt -u localvar_inherit; fi
    printf '%s' "$res"
}
shopt -u localvar_inherit
wi_from_off=$(with_inherit_fn)
if shopt -q localvar_inherit; then after_off_still_on=1; else after_off_still_on=0; fi
shopt -s localvar_inherit
wi_from_on=$(with_inherit_fn)
if shopt -q localvar_inherit; then after_on_still_on=1; else after_on_still_on=0; fi
shopt -u localvar_inherit
if [[ "$leaked" == 1 && "$sub_leak" == 0 && "$wi_from_off" == 'GLOB' && "$wi_from_on" == 'GLOB' \
   && "$after_off_still_on" == 0 && "$after_on_still_on" == 1 ]]; then
    r7=1
fi

f_lr_decl() { local -r lr='X1'; declare -p lr; }
shopt -u localvar_inherit
lr_dp_off=$(f_lr_decl 2>"$tmp/k8_lr_off")
shopt -s localvar_inherit
lr_dp_on=$(f_lr_decl 2>"$tmp/k8_lr_on")
shopt -u localvar_inherit
f_lr_mut() { local -r lr='X1'; lr='X2'; }
( f_lr_mut ) >"$tmp/k8_mut_o" 2>"$tmp/k8_mut_e"
lr_rc=$?
lr_err=$(<"$tmp/k8_mut_e")
if [[ "$lr_dp_off" == 'declare -r lr="X1"' && "$lr_dp_on" == 'declare -r lr="X1"' \
   && "$lr_rc" == 1 && ! -s "$tmp/k8_mut_o" && "$lr_err" == *readonly* ]]; then
    r8=1
fi

declare -i gi=4
gs='4'
f_gi_on() { local gi; gi+=3; declare -p gi; }
f_gi_off() { local gi=4; gi+=3; declare -p gi; }
f_gs_on() { local gs=4; gs+=3; declare -p gs; }
f_explicit_i() { local -i ei=4; ei+=3; declare -p ei; }
shopt -s localvar_inherit
gi_on=$(f_gi_on 2>"$tmp/k9_a")
gs_on=$(f_gs_on 2>"$tmp/k9_b")
shopt -u localvar_inherit
gi_off=$(f_gi_off 2>"$tmp/k9_c")
ei_off=$(f_explicit_i 2>"$tmp/k9_d")
if [[ "$gi_on" == 'declare -i gi="7"' && "$gi_off" == 'declare -- gi="43"' \
   && "$gs_on" == 'declare -- gs="43"' && "$ei_off" == 'declare -i ei="7"' \
   && ! -s "$tmp/k9_a" && ! -s "$tmp/k9_b" && ! -s "$tmp/k9_c" && ! -s "$tmp/k9_d" ]]; then
    r9=1
fi

declare -a av=('a')
f_av_app() { local av; av+=('b'); declare -p av; }
f_av_mod() { local av; av[0]='Z'; printf '%s' "${av[0]}"; }
shopt -s localvar_inherit
av_app=$(f_av_app 2>"$tmp/k10_app")
av_mod=$(f_av_mod 2>"$tmp/k10_mod")
shopt -u localvar_inherit
if [[ "$av_app" == 'declare -a av=([0]="a" [1]="b")' && "$av_mod" == 'Z' \
   && "${av[0]}" == 'a' && "${#av[@]}" == 1 \
   && ! -s "$tmp/k10_app" && ! -s "$tmp/k10_mod" ]]; then
    r10=1
fi

if [[ "$r1$r2$r3$r4$r5$r6$r7$r8$r9$r10" != '1111111111' ]]; then
    exit 1
fi

shopt -u localvar_inherit
printf '%s\n' \
    'dyn_scope_inherit_nearest_caller_local=true' \
    'self_rhs_dynamic_lookup_chain=true' \
    'caller_local_int_attr_concat_vs_add=true' \
    'unset_outer_var_with_inherit_on=true' \
    'cmdsub_and_local_exit_status_matrix=true' \
    'local_masks_false_with_zero_stderr=true' \
    'shopt_leak_subshell_isolation_and_restore=true' \
    'local_r_flag_readonly_enforced_locally=true' \
    'plus_equals_scalar_context_matrix=true' \
    'plus_equals_array_append_with_inherit=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
dyn_scope_inherit_nearest_caller_local=true
self_rhs_dynamic_lookup_chain=true
caller_local_int_attr_concat_vs_add=true
unset_outer_var_with_inherit_on=true
cmdsub_and_local_exit_status_matrix=true
local_masks_false_with_zero_stderr=true
shopt_leak_subshell_isolation_and_restore=true
local_r_flag_readonly_enforced_locally=true
plus_equals_scalar_context_matrix=true
plus_equals_array_append_with_inherit=true
```

前三行 `dyn_scope_inherit_nearest_caller_local=true`、`self_rhs_dynamic_lookup_chain=true`、`caller_local_int_attr_concat_vs_add=true` 共同揭示 Bash 的动态作用域（dynamic scoping）本质：函数里的局部变量不仅对函数本身可见，对函数内部调用的其他函数也可见。第一个实验里全局 `gv` 是 `'GLOBAL_V'`，调用者 `caller_fn` 声明了 `local gv='CALLER_V'` 后调用 `inner_bare`（内部裸 `local gv`）：关闭 `localvar_inherit` 时 `inner_bare` 得到 `'UNSET'`（新局部变量未设置），开启时得到的不是全局 `'GLOBAL_V'`，而是调用者刚定义的局部值 `'CALLER_V'`——证明 `localvar_inherit` 继承的来源是“最近的外层动态作用域”，不限于全局作用域；测试后外层全局 `gv` 仍保持 `'GLOBAL_V'` 未受影响。第二行把链条拉成三层：全局 “g_chain='G0'”、`l1_fn` 局部 `'L1'`、`l2_fn` 局部 `'L2'`，`l3` 同时测裸 `local` 和 `local g_chain=$g_chain`，关闭继承时组合输出精确为 `'UNSET|L2'`，开启时为 `'L2|L2'`——无论开关状态如何，自引用右值 `$g_chain` 读到的都是最近的调用者局部 `'L2'` 而非全局 `'G0'`，而开继承的裸 `local` 也正好从这一层继承。第三行把属性继承也放进调用者局部作用域测试：全局 “cntg=100” 本身没有 `-i` 属性，调用者 `caller_int` 里有 `local -i cntg=5`，被调用的 `inner_cnt` 执行 `local cntg=2; cntg+=1; declare -p cntg`，关闭继承得到 `declare -- cntg="21"`，开启继承得到 `declare -i cntg="3"`——注意算出来是 `3` 而不是 `5 + 2 = 7` 或 `5 + 5`，因为局部变量显式初值 `2` 优先，继承的只是 `-i` 属性标志；同样在这个调用者里写显式 `local -i cntg=2`，关闭开关也算出 `declare -i cntg="3"`。这一组实验足以解释为什么库函数里的同名局部变量行为会被上游调用者“隔空改命”。

第 4 行 `unset_outer_var_with_inherit_on=true` 检查没有继承来源时的边界：把外层 `un_g` 用 `unset -v` 删除后开启 `localvar_inherit`，裸 `local un_g` 仍保持未设置状态（`${un_g-UNSET}` 为 `'UNSET'`），带冒号默认值展开 `${un_g:-DEFAULT}` 给出 `'DEFAULT'`，`declare -p un_g` 精确输出 `declare -- un_g`——外层没有值也没有属性可继承时，开关不会凭空创造内容。第 5、6 行 `cmdsub_and_local_exit_status_matrix=true` 与 `local_masks_false_with_zero_stderr=true` 把退出码矩阵测到最细。定义 `f_rc7` 先打印 `payload` 再 `return 7`：在函数外用普通赋值 “out_v=$(f_rc7)” 接住输出，赋值语句整体返回码 `plain_rc` 是 **7**、`out_v` 是 `'payload'`（普通赋值语句的退出状态取命令替换的退出状态）；在函数内执行 `local v=$(f_rc7); lrc=$?` 再读，组合结果精确为 `'0|payload'`——输出照样拿到 `payload`，但 `$?` 变成了 `local` 内建自己的成功码 `0`；改成拆成两句 `local v` 然后 “v=$(f_rc7)”，组合结果立刻变回 `'7|payload'`。第 6 行用完全不产生任何标准错误的 `false` 命令进一步证明危险的静默性：`local v=$(false)` 得到 `'0|0'`（`lrc` 为 0，`v` 的长度 `${#v}` 也是 0），拆开后 `local v; v=$(false)` 得到 `'1|0'`，而两次的标准错误临时文件字节数都是 0（脚本断言 `! -s` 为空文件）。也就是说 `local v=$(...)` 掩盖失败时，标准输出里变量是空的、标准错误文件也是空的、退出码还是 0——三个常规排错线索全部失效，唯一可靠的修法就是分开写声明和赋值。

第 7 行 `shopt_leak_subshell_isolation_and_restore=true` 处理 shell 选项的作用域陷阱。`shopt` 选项属于当前 shell 进程的全局状态，不会因为写在一个函数里就变成函数局部状态：脚本定义 `f_leak` 内部只跑一句 `shopt -s localvar_inherit`，调用返回后用 `shopt -q` 检测确认开关仍然开着（`leaked` 为 1）。相反把 `shopt -s localvar_inherit` 放进 `( ... )` 圆括号子 shell 中执行，子 shell 退出后父 shell 的 `shopt -q` 仍为关闭状态（`sub_leak` 为 0）。脚本接着实现了一个规范的保存恢复包装函数 `with_inherit_fn`：进入函数先 `local was_on=0` 并用 `shopt -q` 记录调用者当前开关状态，然后强制开启开关执行需要继承的探测逻辑，结束前按 `was_on` 恢复成原来的开或关。实测调用者初始为关时，函数内部探测输出继承值 `'GLOB'`（`wi_from_off`）而返回后调用者开关仍是关（`after_off_still_on` 为 0）；调用者初始为开时，函数内部同样输出 `'GLOB'` 而返回后开关仍是开（`after_on_still_on` 为 1）。第 8 行 `local_r_flag_readonly_enforced_locally=true` 测试 `local -r` 局部只读属性：`local -r lr='X1'` 在开关关、开下 `declare -p lr` 都精确输出 `declare -r lr="X1"`（显式 `-r` 不受继承开关影响）；随后在真实函数 `f_lr_mut` 内执行 `local -r lr='X1'` 后再给 `lr` 赋 `'X2'`，放进子 shell 调用后返回码 `lr_rc` 为 `1`、标准输出文件为空、标准错误包含 `readonly` 字样。这里特意让 `local -r` 包在函数体内再调用，是因为如果直接把 `local -r` 写在脚本顶层圆括号里，会先触发“非函数环境不能用 `local`”的错误，根本走不到只读检查那一步——这也是本机调试时实测确认的两层报错先后次序。

最后两行 `plus_equals_scalar_context_matrix=true` 与 `plus_equals_array_append_with_inherit=true` 汇总 `+=` 在不同属性上下文里的真值表。标量矩阵同时测了四格：全局整数 `declare -i gi=4` 在开继承下裸 `local gi` 后执行 `gi+=3` 得到 `declare -i gi="7"`（有 `-i` 属性走算术加法 4+3=7）；关继承下 `local gi=4; gi+=3` 得到 `declare -- gi="43"`（无 `-i` 属性走字符串拼接 `'4'` 接 `'3'`）；普通字符串全局 “gs='4'” 即使开继承执行 `local gs=4; gs+=3` 仍得到 `declare -- gs="43"`（外层无 `-i` 可继承）；关继承下显式 `local -i ei=4; ei+=3` 则得到 `declare -i ei="7"`（显式 `-i` 永远可靠）。数组组验证 `declare -a av=('a')` 在开继承下 `local av; av+=('b')` 得到精确声明串 `declare -a av=([0]="a" [1]="b")`（`-a` 属性与数组 `+=` 追加语义一并继承），而 `local av; av[0]='Z'` 修改局部副本得到 `'Z'` 时，外层全局 `av[0]` 仍为 `'a'` 且长度仍为 1。把四格标量矩阵和数组追加放在一起看，结论非常统一：`+=` 本身没有固定的“加”含义，它的行为完全由赋值那一刻变量身上有没有 `-i` 或 `-a` 等属性决定，而 `localvar_inherit` 只是众多决定“属性从哪来”的途径之一；要写出行为可预期的脚本，最可靠的方式永远是在 `local` 命令上把需要的属性写明白，并在声明和命令替换赋值之间保持清晰的分步。

## 注意事项与适用边界

- 跨机器自动化里调用 Bash 解析路径要留意 PATH 顺序，Windows Python 直接用未解析的裸名称可能命中 WSL 启动器；本机用解析后的绝对路径分别在 5.3.20 与 5.2.26 双端复核一致。
- `shopt` 选项不属于函数局部作用域，在函数内切换 `localvar_inherit` 后若不及时恢复会污染同一进程后续调用的所有函数，建议显式保存原状态或放子 shell 执行。
- 脚本测试标准错误短语前务必 `export LC_ALL=C`，并用通配包含匹配代替整行相等比较；不要硬编码标准错误字节数，前缀含脚本路径与行号会随环境变化。
- 不要把 `local var=$(cmd)` 当作能传导 `cmd` 失败状态的初始化写法；对依赖命令成败的逻辑，先单独执行命令并检查 `$?`，或先声明局部变量再分行赋值。

