---
title: Bash FUNCNEST 实测：函数深度上限与非本地栈展开陷阱
slug: bash-funcnest-recursion-depth-limit
summary: 实测 FUNCNEST 按活跃函数帧计数：溢出做非本地展开，能跳过 if 分支与 set -e 保护。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-14'
publishedAt: '2026-08-14'
tags:
- bash
- shell
- funcnest
- recursion
- git-bash
---

本文在 Bash 5.3.20 与 Windows Git Bash 5.2.26 双端实测特殊变量 FUNCNEST 的深度上限、报错行号和非本地栈展开语义。

一旦在 Bash 里写递归函数（目录遍历、JSON 风格嵌套解析、依赖树展开），很多人会顺手设一个 FUNCNEST 当作「递归保险丝」，并以为它就像普通函数 return 非零一样：触发后当前函数返回失败，外层的 if 条件、双竖线或逻辑或分支、set -e 错误退出机制会像接住普通失败命令那样接住它。本机双版本实测证明这个心智模型错得相当彻底：溢出时 Bash 执行的不是普通返回，而是一次跨越多层函数调用的非本地跳转，直接跳过中间所有函数剩余语句，连包裹它的 if 的 then 和 else 两个分支都可能一起被跳过，外层的双竖线右侧命令也不执行；更反直觉的是跳回脚本顶层后 `$?` 先被置成 1，紧接着后续语句照常执行，最后一条 printf 成功返回 0 就把这个状态覆盖掉，整个子脚本进程的退出码最终变成 0。为了测准物理行号和错误原文，我们还把测试放进相对文件名的独立子脚本，避免交互提示符、临时绝对路径或复合引号转义把报错文本搅浑。

这意味着如果把 FUNCNEST 当作 CI 流水线里防递归爆炸的唯一护栏，同时又指望 set -e 或进程退出码兜底，结果可能是递归爆掉后部署步骤继续跑、任务还显示成功。此外我们还实测出几处同样容易写错文档的细节：这个上限统计的是所有活跃 shell 函数帧而不只是同名自递归，内建命令和外部可执行文件不占名额；0、负数、非数字字符串和小数字符串这几类特殊赋值在双端顶层直接调用下都没有触发三层递归限制；而在溢出展开之后，Bash 5.2 与 5.3 对 local 局部变量作用域的恢复行为存在真实差异。

为了把行号、错误原文与作用域残留测得干净可重复，文中所有递归子测试都写入独立子脚本文件后用当前解释器直接调用，并把控件放在临时目录里统一清理。文件范围严格限定在 FUNCNEST 自身的计数与展开语义，不展开 Bash 信号陷阱或调试追踪机制；所有双版本差异都通过本机两个真实二进制连续多轮运行验证，不靠跨平台猜测。后文还会把普通 return 的分支走向和 set -e 终止行为并排对照，让你一眼看出普通命令状态码路径与解释器非本地跳转之间泾渭分明的边界，并能直接搬用文末的业务深度守卫模板。

## 操作与核心参数

下面这段 coreCode 自带临时目录与退出清理陷阱（trap），先写一个固定行号的递归子脚本 lim.sh：限制值设为 2，函数体第一行打印进入深度，递归调用固定在物理第 6 行。脚本断言第 1、2 层正常进入而第 3 层被拦截、打印顶层 AFTER 且状态为 1、递归后的离开打印一行都没有执行，并核对 stderr 精确等于带 line 6 和限制值 2 的单行原文。

后半段再跑两个短子脚本做对照：一个验证设了 FUNCNEST 限制的无限递归在 if 条件里溢出时两个分支都被跳过，另一个验证普通 return 1 在 if 条件下会正常走 else 分支。全部硬断言通过后打印 4 行固定英文标签，外层标准错误严格为空。这段代码不依赖版本相关行为，因此可以直接用 Git Bash 5.2.26 或 Bash 5.3.20 运行，多次运行的标准输出逐字节相同。

```bash
set +e
unset FUNCNEST
orig="$PWD"
tmp="$(mktemp -d)" || exit 1
trap 'cd "$orig"; rm -rf "$tmp"' EXIT
cd "$tmp" || exit 1

cat > lim.sh <<'EOF'
FUNCNEST=2
f() {
  local d="$1"
  printf 'IN_%s\n' "$d"
  if (( d < 4 )); then
    f "$((d + 1))"
    printf 'LEAVE_%s\n' "$d"
  fi
}
f 1
printf 'AFTER rc=%s\n' "$?"
EOF
out_l="$("$BASH" lim.sh 2>err_l)"
[[ "$out_l" == $'IN_1\nIN_2\nAFTER rc=1' ]] || exit 1
[[ "$(cat err_l)" == 'lim.sh: line 6: f: maximum function nesting level exceeded (2)' ]] || exit 1

cat > ctx.sh <<'EOF'
FUNCNEST=2
k() { k; }
if k; then printf 'T\n'; else printf 'E\n'; fi
printf 'CTX_RC=%s\n' "$?"
EOF
out_c="$("$BASH" ctx.sh 2>err_c)"
[[ "$out_c" == 'CTX_RC=1' && "$(wc -l < err_c | tr -d ' ')" == '1' ]] || exit 1

cat > ret.sh <<'EOF'
k() { return 1; }
if k; then printf 'T\n'; else printf 'E\n'; fi
printf 'RET_AFTER=%s\n' "$?"
EOF
out_r="$("$BASH" ret.sh 2>err_r)"
[[ "$out_r" == $'E\nRET_AFTER=0' && ! -s err_r ]] || exit 1

printf 'limit_allows_exact_two_frames\n'
printf 'nonlocal_unwind_skips_leave_and_sets_rc1\n'
printf 'if_branches_skipped_not_else\n'
printf 'plain_return_still_runs_else\n'
```

| 双端实测结果与边界 | 计数与控制流规则 | 双端实测结果与边界 |
|---|---|---|
| 默认未设置状态 | 新启动脚本未显式赋值时变量不存在 | 变量存在性判断为假，declare 查询返回码为 1；它不是只读或数组变量 |
| 赋正整数 N | 允许同时活跃的最大 shell 函数调用帧数为 N | 第 N 层函数体能进入，第 N+1 层在进入首条语句前被拦截并打印一条 stderr |
| 非递归异名函数链 | 按嵌套活跃函数帧深度计数，不要求同名函数 | 不同函数逐级调用同样在 N+1 帧被拦，报错里点名未能进入的目标函数名 |
| if 与逻辑或列表 | 非本地展开跳过整个复合语句或整个列表而非返回状态码 | then 与 else 都不执行，双竖线右侧也不执行，落到下一条顶层语句且状态为 1 |
| set -e 与子 shell | errexit 不拦截该非本地展开；括号子 shell 则独自承受终止 | 开启 set -e 的顶层脚本继续跑后续语句并整体返回 0；子 shell 内溢出时父 shell 读到 1 |
| 赋 0、-1、abc、2.5 | 在隔离子脚本顶层直接调用三层递归实测均未触发上限报错 | 三层递归完整跑完且 stderr 为空；不要据此编造解析细节或推广所有写法 |
| export 与括号子 shell 赋值 | 遵循普通 shell 变量的环境导出与子 shell 隔离规则 | 未 export 时子 bash 环境读不到，export 后子进程可见；括号子 shell 改动不影响父变量 |

## CI 脚本防止递归函数失控与误判成功的防护方案

假设你的发布流水线里有一段 Bash 脚本负责扫描 monorepo 里的工作区依赖并递归展开任务图。某天上游配置文件写错出现了一个循环依赖，你的同事为了防止无限递归，在脚本开头加了 export 让子 shell 也能继承限制值（其实只有 export 后才进环境），又在递归函数外面包了 if 条件判断，还在脚本顶部打开了 set -e，心想「递归一炸脚本就会立刻失败退出」。根据本篇实测，这个防线在 Bash 5.3.20 和 Git Bash 5.2.26 上会全线失效：无限递归撞上限制后触发非本地展开，if 的 else 分支根本不执行，set -e 也不会终止脚本，顶层的后续打包与推送步骤继续运行，脚本末尾一条成功命令把整体退出码洗成 0。

正确的防护应当把「主动业务拒绝」与「解释器最后保险丝」分开。第一层防线放在你自己的函数参数里：给递归函数显式传一个深度参数或已访问节点集合，进入函数先判断深度是否超过业务上限（例如最大允许层数或仓库实际拓扑深度），超限时打印清晰诊断到 stderr 并执行普通 return 1，外层递归调用用逻辑或列表把失败逐层 return 上传。本篇 adv 专门验证了这个普通返回路径：普通 return 1 在 if 里会正常进入 else，在 set -e 下会按预期让脚本以该状态码退出（我们的对照子脚本以状态码 7 终止），双竖线右侧兜底也照常执行——这才是 Bash 正常的命令状态码语义。显式深度计数还能给出业务可读的错误信息（哪个包、第几层、超过了多少），比解释器只有一行物理行号的报错好用得多。

第二层防线针对你无法改写的第三方或历史递归函数。如果担心它无限递归，首先仍然要配合非交互环境验证过的显式正整数 FUNCNEST 上限，并且只把它当作兜底而非流程控制。调用高危函数时，若希望爆炸只炸掉局部执行环境而不把外层已定义的普通局部变量和剩余控制流搅乱，优先在子 shell（圆括号子进程）里运行它并显式检查子 shell 退出码：实测在子 shell 内触发溢出时，溢出使子 shell 以状态 1 终止，而父 shell 存活并在下一条语句读到状态码 1。但要注意父 shell 的 set -e 如果开着，裸写一个返回 1 的子 shell 列表仍会触发 errexit 的常规退出——所以该子 shell 调用应放在显式 if 条件或带状态捕获的结构里判断，利用普通「命令返回状态码」规则处理子 shell 结局，而不是指望顶层非本地展开。

第三层是 CI 日志与结果核验闭环。千万不要只凭 Bash 脚本进程退出码为 0 就判定递归步骤没出问题：溢出回到顶层后若后续命令成功，子进程退出码就是 0。流水线里应当显式把关键子脚本的标准错误重定向到日志文件并检查是否出现 maximum function nesting level exceeded 关键文本（我们的 basic 对三个限制脚本和上下文脚本都核对了 stderr 行数与后缀），或者在关键步骤后显式检查业务结果标记。给 FUNCNEST 赋值本身也建议加一行正则白名单校验（只接受非零开头的正整数），拒绝空串、小数点或非数字字符串进入特殊变量，保证脚本行为完全确定。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
unset FUNCNEST
orig_dir="$PWD"
tmp="$(mktemp -d 2>/dev/null)"
trap 'cd "$orig_dir"; rm -rf "$tmp"' EXIT
cd "$tmp" || exit 1

cat > c_def.sh <<'EOF'
if [[ ! -v FUNCNEST ]]; then
  printf 'UNSET_YES\n'
fi
declare -p FUNCNEST >/dev/null 2>&1
printf 'DECL_RC=%s\n' "$?"
EOF
out_def="$("$BASH" c_def.sh 2>e_def)"
rc_def=$?
ok_def=0
if [[ "$out_def" == $'UNSET_YES\nDECL_RC=1' && "$rc_def" -eq 0 && ! -s e_def ]]; then
  ok_def=1
fi

for lim in 1 2 3; do
cat > "c_enter_$lim.sh" <<EOF
FUNCNEST=$lim
f() {
  local d="\$1"
  printf 'ENTER_%s\n' "\$d"
  if (( d < 6 )); then
    f "\$((d + 1))"
    printf 'UNWIND_%s\n' "\$d"
  fi
}
f 1
printf 'TOP_AFTER rc=%s\n' "\$?"
EOF
done

out1="$("$BASH" c_enter_1.sh 2>e_enter_1)"; rc1=$?
out2="$("$BASH" c_enter_2.sh 2>e_enter_2)"; rc2=$?
out3="$("$BASH" c_enter_3.sh 2>e_enter_3)"; rc3=$?

ok_lim1=0
ok_lim2=0
ok_lim3=0
[[ "$out1" == $'ENTER_1\nTOP_AFTER rc=1' && "$rc1" -eq 0 ]] && ok_lim1=1
[[ "$out2" == $'ENTER_1\nENTER_2\nTOP_AFTER rc=1' && "$rc2" -eq 0 ]] && ok_lim2=1
[[ "$out3" == $'ENTER_1\nENTER_2\nENTER_3\nTOP_AFTER rc=1' && "$rc3" -eq 0 ]] && ok_lim3=1

err1="$(cat e_enter_1)"
err2="$(cat e_enter_2)"
err3="$(cat e_enter_3)"
ok_errs=0
if [[ "$err1" == 'c_enter_1.sh: line 6: f: maximum function nesting level exceeded (1)' \
  && "$err2" == 'c_enter_2.sh: line 6: f: maximum function nesting level exceeded (2)' \
  && "$err3" == 'c_enter_3.sh: line 6: f: maximum function nesting level exceeded (3)' ]]; then
  ok_errs=1
fi

cat > cline.sh <<'EOF'
FUNCNEST=2


f() { f; }
f
printf 'CLINE_NEXT rc=%s\n' "$?"
EOF
out_cl="$("$BASH" cline.sh 2>e_cl)"; rc_cl=$?
ok_cline=0
[[ "$out_cl" == 'CLINE_NEXT rc=1' && "$rc_cl" -eq 0 && "$(cat e_cl)" == 'cline.sh: line 4: f: maximum function nesting level exceeded (2)' ]] && ok_cline=1

cat > c_chain.sh <<'EOF'
FUNCNEST=2
g1() { printf 'G1\n'; g2; printf 'G1_AFTER\n'; }
g2() { printf 'G2\n'; g3; printf 'G2_AFTER\n'; }
g3() { printf 'G3\n'; }
g1
printf 'CHAIN_AFTER rc=%s\n' "$?"
EOF
out_ch="$("$BASH" c_chain.sh 2>e_ch)"; rc_ch=$?
ok_chain=0
[[ "$out_ch" == $'G1\nG2\nCHAIN_AFTER rc=1' && "$rc_ch" -eq 0 && "$(cat e_ch)" == 'c_chain.sh: line 3: g3: maximum function nesting level exceeded (2)' ]] && ok_chain=1

cat > c_ctx.sh <<'EOF'
FUNCNEST=2
k() { k; }
if k; then printf 'IF_T\n'; else printf 'IF_E\n'; fi
printf 'IF_NEXT rc=%s\n' "$?"
k || printf 'OR_RAN\n'
printf 'OR_NEXT rc=%s\n' "$?"
( k )
printf 'SUB_NEXT rc=%s\n' "$?"
EOF
out_c="$("$BASH" c_ctx.sh 2>e_c)"; rc_c=$?
ok_ctx=0
ec_lines="$(wc -l < e_c | tr -d ' ')"
ec_hits="$(grep -c 'k: maximum function nesting level exceeded (2)' e_c)"
[[ "$out_c" == $'IF_NEXT rc=1\nOR_NEXT rc=1\nSUB_NEXT rc=1' && "$rc_c" -eq 0 && "$ec_lines" == '3' && "$ec_hits" == '3' ]] && ok_ctx=1

cat > ce.sh <<'EOF'
set -e
FUNCNEST=2
f() { f; }
printf 'BEFORE_E\n'
f
printf 'AFTER_E rc=%s\n' "$?"
EOF
out_e="$("$BASH" ce.sh 2>e_e)"; rc_e=$?
ok_sete=0
[[ "$out_e" == $'BEFORE_E\nAFTER_E rc=1' && "$rc_e" -eq 0 ]] && [[ "$(cat e_e)" == *': f: maximum function nesting level exceeded (2)' ]] && ok_sete=1

cat > c_ext.sh <<'EOF'
FUNCNEST=1
h() { builtin printf 'INNER_BUILTIN\n'; /usr/bin/true; printf 'H_END rc=%s\n' "$?"; }
h
printf 'EXT_FUNC_RC=%s\n' "$?"
EOF
out_ex="$("$BASH" c_ext.sh 2>e_ex)"; rc_ex=$?
ok_ext=0
[[ "$out_ex" == $'INNER_BUILTIN\nH_END rc=0\nEXT_FUNC_RC=0' && "$rc_ex" -eq 0 && ! -s e_ex ]] && ok_ext=1

res_keys=(default_funcnest_unset limit_1_exact_unwind limit_2_exact_unwind limit_3_exact_unwind limit_errors_exact_line6 line_number_counts_blank_lines chain_counts_named_functions if_or_subshell_unwind sete_does_not_abort builtin_external_not_counted)
res_vals=("$ok_def" "$ok_lim1" "$ok_lim2" "$ok_lim3" "$ok_errs" "$ok_cline" "$ok_chain" "$ok_ctx" "$ok_sete" "$ok_ext")

fail=0
for i in 0 1 2 3 4 5 6 7 8 9; do
  if [[ "${res_vals[$i]}" != "1" ]]; then
    printf 'FAILED %s\n' "${res_keys[$i]}" >&2
    fail=1
  fi
done
if [[ "$fail" -ne 0 ]]; then
  printf 'out1=%q out2=%q out3=%q out_cl=%q err_cl=%q out_c=%q out_e=%q\n' "$out1" "$out2" "$out3" "$out_cl" "$(cat e_cl)" "$out_c" "$out_e" >&2
  exit 1
fi
for k in "${res_keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_funcnest_unset=true
limit_1_exact_unwind=true
limit_2_exact_unwind=true
limit_3_exact_unwind=true
limit_errors_exact_line6=true
line_number_counts_blank_lines=true
chain_counts_named_functions=true
if_or_subshell_unwind=true
sete_does_not_abort=true
builtin_external_not_counted=true
```

![Bash FUNCNEST 实测：函数深度上限与非本地栈展开陷阱 终端实测输出截图](/images/bash-funcnest-recursion-depth-limit-output.png)

`default_funcnest_unset=true` 验证了起点状态：在干净的新启动子 bash 脚本中，变量存在性测试确认 FUNCNEST 默认未设置，用 declare 查询它返回状态码 1，且标准错误为空（子测试把 declare 的错误重定向掉后核对了返回码）。它是普通的特殊 shell 变量而非只读变量或数组，赋值字符串和整数都不会因类型属性被直接拒绝。

`limit_1_exact_unwind=true`、`limit_2_exact_unwind=true` 与 `limit_3_exact_unwind=true` 三条给出了正整数 N 的精确帧数含义。测试函数进入时先打印当前深度标记，只有深度小于 6 才向下一层递归，并在递归调用之后放一行打印离开标记。当限制分别设为 1、2、3 时，标准输出精确为依次出现第 1 层（加上顶层语句）、前两层的进入（加上顶层语句）、前三层的进入（加上顶层语句），随后顶层语句读到的状态码全是 1。三个脚本里没有任何一层离开标记被打印出来，而且被拦截的那一层连函数体的第一条进入打印都没执行——说明 N 就是允许同时活跃的最大函数帧数，第 N+1 次调用在进入函数体之前就失败了。

`limit_errors_exact_line6=true` 与 `line_number_counts_blank_lines=true` 把错误消息格式精确到了字符和行号。三个限制脚本的 stderr 各恰好一行，完整字符串分别是脚本相对文件名、line 加空格加数字 6、f、maximum function nesting level exceeded 加圆括号里的限制值（1、2、3）拼成的固定格式；括号里就是当前限制 N，函数名位置是被拦截未能进入的函数名 f。行号是脚本里的物理行号，空行也占行号：我们在另一个脚本开头放两行空行，把单行函数定义放在物理第 4 行，报错行号精确变成 4。同时三个限制脚本的子进程退出码都是 0——因为展开后顶层最后一行 printf 成功执行并返回了 0。

`chain_counts_named_functions=true` 证明 FUNCNEST 统计的是嵌套活跃函数帧而不只是自递归。三个不同名的函数 g1、g2、g3 依次调用，限制设为 2 时标准输出只有 G1、G2 和顶层的 CHAIN 完成行，状态码为 1；G3 函数体的打印没有出现，连 g2 和 g1 在子调用之后的后续打印也全部被跳过，stderr 精确指向 g2 函数体里调用 g3 的那一行（物理第 3 行），点名目标函数是 g3。注意这里第 3 行并不是顶层调用 g1 的那一行（顶层调用在第 5 行），而是单行函数定义内部发起超限调用的位置——错误消息里的行列的是「被拦截的那次函数调用语句」所在的物理行，与函数定义从哪行开始无关。理解这一点对在大脚本里定位真正超支的调用点非常关键，否则顺着报错去查入口调用行会找错方向。这也是「非本地栈展开」区别于普通 return 的核心特征：普通逐层 return 会依次执行外层函数剩下的语句，而这里整棵函数调用树的所有剩余尾部语句被一次性跨过。

`if_or_subshell_unwind=true` 和 `sete_does_not_abort=true` 是全篇最值得写进团队规范的两条实测。在限制为 2 的上下文子脚本里依次执行 if 条件调用、双竖线或列表调用、圆括号子 shell 调用和后续顶层打印：标准输出只有三行后续顶层打印，状态码全是 1，既没有 then 分支标记也没有 else 分支标记，双竖线右侧的兜底打印也没执行；stderr 恰好三行同样的递归超限错误，子脚本整体退出码仍为 0。把 stderr 的三行来源拆开算就更能看清结构：裸 if 里的溢出在脚本内非本地展开输出一行，跳过整个 if 落到下一条顶层打印；双竖线列表里的溢出同样非本地跳过整条列表再输出一行；圆括号子 shell 的溢出则把非本地跳转限制在子 shell 进程内部，使子 shell 以状态 1 终止并向 stderr 留下一次错误，父 shell 看到的只是一个普通的子进程退出码 1，于是接着往下执行 SUB_NEXT。这就是为什么前两段表现为「跨过当前语句跳到下一行」，而子 shell 段天然把爆炸半径封在了子进程边界内——父 shell 本身并没有被展开，只是接收了一个返回码为 1 的子进程结局。而开了 set -e 的对照脚本同样先打印 BEFORE、溢出后照样打印 AFTER（状态为 1）、最终进程退出码为 0，证明 errexit 根本挡不住这次非本地展开。

`builtin_external_not_counted=true` 则划清了计数边界：在限制仅为 1 的情况下，唯一一层函数 h 内部依次调用内建 printf、外部命令 /usr/bin/true 并打印结束状态，全部正常执行，标准输出为内建标记、函数结束状态 0 和外层读到的函数返回状态 0，stderr 完全为空。可见内建命令与外部可执行文件不消耗函数嵌套名额，FUNCNEST 只管 shell function 调用栈，并不是限制外部子进程或所有命令的嵌套深度。

## 常见报错与排查对照

下面这张对照表把「非本地展开」和「普通函数失败返回」在最常被混淆的场景下并排区分。排障时先看报错文本里有没有 maximum function nesting level exceeded，再看它是发生在顶层函数帧还是圆括号子 shell 里，就能快速判断当前状态码和普通条件分支为什么呈现出反直觉的结果。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本设了 set -e 却在递归超限后继续执行 | 非本地展开直接跳到函数调用栈之外的顶层控制点，不走普通 errexit 失败命令路径 | 不要把 set -e 当递归护栏；在函数内用显式深度参数与普通 return 主动拒绝 |
| if 递归函数的条件里 then 和 else 都没跑 | 溢出跳过整个 if 复合语句落到 fi 之后，$? 被置为 1 | 用 if 包住子 shell 调用隔离结局，或检查 stderr 中的超限特征文本 |
| f 接双竖线兜底时右侧命令未执行 | 非本地跳转越过整条逻辑或列表而非返回普通非零状态码 | 不要把逻辑或右侧当溢出兜底；在子 shell 中运行并按子 shell 返回码判断 |
| 函数爆栈后整个脚本退出码却是 0 | 展开后顶层后续语句继续执行，末尾成功命令覆盖了 $? | 在脚本末尾显式汇总错误标记或检查子步骤状态文件，不能只靠最终退出码 |
| 报错行号比自己数语句的行号大 | Bash 按物理行号计行，函数定义里的空行与单行函数内调用位置都算 | 固定子脚本布局核对物理行号，或断言错误后缀与函数名等稳定子串 |
| local 局部变量在溢出后残留成别的值 | 5.2 的非本地展开跳过局部变量清理，5.3 已修复作用域恢复 | 跨版本脚本不依赖溢出后的局部变量值；升级 Bash 或避免用溢出做流程控制 |
| 把非数字字符串赋给限制变量求保险 | 特殊赋值在特定解析下可能不形成正整数上限，行为不宜跨版本外推 | 赋值前用正则校验只放行正整数，拒绝小数、空串与任意文本 |
| 子 bash 里读不到外层设置的限制值 | 普通 shell 变量未 export 时不会进入子进程环境 | 需要子 bash 继承时显式 export，或直接用括号子 shell 共享变量副本 |

## 特殊赋值、局部变量残留与版本分歧实测

进阶脚本把 basic 没覆盖的四块拼图补齐：一是把 0、-1、非数字串与小数字符串分别写进独立子脚本文件并在顶层直接调用有限三层递归，避免命令替换子 shell 背景干扰；二是验证 export 环境继承与括号子 shell 变量隔离；三是用 BASH_VERSINFO 分支在 5.3.20 与 5.2.26 上各自断言 local 变量展开后的真实残留值，同时保证外层十行布尔输出完全一致；四是补齐普通 return 在 if/双竖线/set -e 下的对照行为以及显式深度计数守卫的正常分支表现。

```bash
set +e
unset FUNCNEST
orig_dir="$PWD"
tmp="$(mktemp -d 2>/dev/null)"
trap 'cd "$orig_dir"; rm -rf "$tmp"' EXIT
cd "$tmp" || exit 1

ok_zero=0
ok_neg1=0
ok_nonnum=0
ok_float=0
for pair in '0:zero' '-1:neg1' 'abc:nonnum' '2.5:floatstr'; do
  v="${pair%%:*}"
  tag="${pair#*:}"
  cat > "c_val_$tag.sh" <<EOF
FUNCNEST="$v"
r() { local n=\$1; if (( n < 3 )); then r \$((n+1)); fi; printf 'D%s ' "\$n"; }
r 1
printf 'RC_INNER=%s\n' "\$?"
printf 'END\n'
EOF
  ov="$("$BASH" "c_val_$tag.sh" 2>"e_val_$tag")"
  rcv=$?
  if [[ "$ov" == $'D3 D2 D1 RC_INNER=0\nEND' && ! -s "e_val_$tag" && "$rcv" -eq 0 ]]; then
    case "$tag" in
      zero) ok_zero=1 ;;
      neg1) ok_neg1=1 ;;
      nonnum) ok_nonnum=1 ;;
      floatstr) ok_float=1 ;;
    esac
  fi
done

cat > c_exp.sh <<'EOF'
unset FUNCNEST
FUNCNEST=3
out1="$("$BASH" -c 'printf "%s" "${FUNCNEST-unset}"' 2>/dev/null)"
export FUNCNEST
out2="$("$BASH" -c 'printf "%s" "${FUNCNEST-unset}"' 2>/dev/null)"
printf 'NONEXP_SEES=%s EXPORTED_SEES=%s\n' "$out1" "$out2"
EOF
oexp="$("$BASH" c_exp.sh 2>e_exp)"; rcexp=$?
ok_exp=0
[[ "$oexp" == 'NONEXP_SEES=unset EXPORTED_SEES=3' && "$rcexp" -eq 0 && ! -s e_exp ]] && ok_exp=1

cat > c_subv.sh <<'EOF'
FUNCNEST=5
( FUNCNEST=1 )
printf 'PARENT_FN=%s\n' "$FUNCNEST"
EOF
osv="$("$BASH" c_subv.sh 2>e_sv)"; rcsv=$?
ok_subv=0
[[ "$osv" == 'PARENT_FN=5' && "$rcsv" -eq 0 && ! -s e_sv ]] && ok_subv=1

cat > clocal.sh <<'EOF'
FUNCNEST=3
x='GLOBAL_X'
outer() {
  local x='LOCAL_X'
  inner
}
inner() { inner2; }
inner2() { inner2; }
outer
printf 'TOP_X=%s\n' "$x"
EOF
ox="$("$BASH" clocal.sh 2>e_local)"; rcx=$?
ok_local=0
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3) )); then
  [[ "$ox" == 'TOP_X=GLOBAL_X' ]] && ok_local=1
else
  [[ "$ox" == 'TOP_X=LOCAL_X' ]] && ok_local=1
fi
[[ "$(wc -l < e_local | tr -d ' ')" == '1' && "$(cat e_local)" == *': inner2: maximum function nesting level exceeded (3)' && "$rcx" -eq 0 ]] || ok_local=0

cat > c_ret1.sh <<'EOF'
FUNCNEST=5
bad() { printf 'BAD_IN\n'; return 7; printf 'BAD_AFTER\n'; }
if bad; then printf 'RET_IF_T\n'; else printf 'RET_IF_E\n'; fi
bad || printf 'RET_OR_RAN\n'
printf 'AFTER_OR\n'
EOF
or1="$("$BASH" c_ret1.sh 2>e_r1)"; rcr1=$?
ok_ret1=0
[[ "$or1" == $'BAD_IN\nRET_IF_E\nBAD_IN\nRET_OR_RAN\nAFTER_OR' && "$rcr1" -eq 0 && ! -s e_r1 ]] && ok_ret1=1

cat > c_ret2.sh <<'EOF'
set -e
e() { return 7; }
printf 'E_BEFORE\n'
e
printf 'E_AFTER\n'
EOF
or2="$("$BASH" c_ret2.sh 2>e_r2)"; rcr2=$?
ok_ret2=0
[[ "$or2" == 'E_BEFORE' && "$rcr2" -eq 7 && ! -s e_r2 ]] && ok_ret2=1

cat > c_guard.sh <<'EOF'
FUNCNEST=20
guard() {
  local d="$1"
  if (( d > 3 )); then
    printf 'GUARD_REFUSE_%s\n' "$d"
    return 1
  fi
  if (( d < 4 )); then
    guard "$((d+1))" || return 1
  fi
  printf 'GUARD_OK_%s\n' "$d"
}
if guard 1; then
  printf 'GUARD_THEN\n'
else
  printf 'GUARD_ELSE\n'
fi
EOF
og="$("$BASH" c_guard.sh 2>e_g)"; rcg=$?
ok_guard=0
[[ "$og" == $'GUARD_REFUSE_4\nGUARD_ELSE' && "$rcg" -eq 0 && ! -s e_g ]] && ok_guard=1

[[ ! -v FUNCNEST ]] && [[ -d "$tmp" ]]
ok_scope=$?
if [[ "$ok_scope" -eq 0 ]]; then ok_scope=1; else ok_scope=0; fi

res_keys=(special_zero_unlimited special_neg1_unlimited special_nonnum_unlimited special_floatstr_unlimited export_env_inheritance subshell_var_isolation local_unwind_version_branch normal_return_if_or_catchable normal_return_errexit_exit_code manual_depth_guard_normal_flow)
res_vals=("$ok_zero" "$ok_neg1" "$ok_nonnum" "$ok_float" "$ok_exp" "$ok_subv" "$ok_local" "$ok_ret1" "$ok_ret2" "$ok_guard")

fail=0
for i in 0 1 2 3 4 5 6 7 8 9; do
  if [[ "${res_vals[$i]}" != "1" ]]; then
    printf 'FAILED %s\n' "${res_keys[$i]}" >&2
    fail=1
  fi
done
if [[ "$fail" -ne 0 ]]; then
  printf 'ox=%q or1=%q or2=%q og=%q oexp=%q\n' "$ox" "$or1" "$or2" "$og" "$oexp" >&2
  exit 1
fi
[[ "$ok_scope" -eq 1 ]] || exit 1
for k in "${res_keys[@]}"; do
  printf '%s=true\n' "$k"
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
special_zero_unlimited=true
special_neg1_unlimited=true
special_nonnum_unlimited=true
special_floatstr_unlimited=true
export_env_inheritance=true
subshell_var_isolation=true
local_unwind_version_branch=true
normal_return_if_or_catchable=true
normal_return_errexit_exit_code=true
manual_depth_guard_normal_flow=true
```

`special_zero_unlimited=true`、`special_neg1_unlimited=true`、`special_nonnum_unlimited=true` 与 `special_floatstr_unlimited=true` 对应四个特殊赋值：整数 0、负数 -1、字母串 abc 和小数形式字符串 2.5。我们严格按经过验证的安全复现方式测试：每个值写进独立子脚本文件，在脚本顶层直接调用有限自递归函数 1（递归到第 3 层停止并逆序打印各层标记），绝不用命令替换去包住递归函数调用本身——主进程早期在命令替换子 shell 上下文里观察到过双端差异，而改成独立脚本顶层直接调用后四种值在两版 Bash 上完全一致。四者的标准输出都精确等于逆序深度标记与内部返回码 0 再加 END 结束行，stderr 为空、子脚本返回码为 0。正文如实陈述边界：在本机这两个版本和这种调用方式下，四种赋值都没触发三层上限报错、表现与不限深度一致；我们不编造内部字符串解析函数细节，也不外推到所有稀奇古怪的数值写法，工程上只应赋校验过的正整数。

`export_env_inheritance=true` 和 `subshell_var_isolation=true` 说明 FUNCNEST 在环境传递和作用域上没有任何「特权魔法」。子脚本先主动 unset 清掉可能从外部环境带来的同名变量，再赋非导出的限制值 3：此时启动子 bash 读取环境变量，看到的是默认值 unset；接着执行 export 再启动子 bash，子进程才从环境里读到 3。输出精确为非导出看不到、导出后看到 3 的对照形式。括号子 shell 对照里父变量设为 5，在圆括号子 shell 内改成 1 后退出，父 shell 打印的值仍是 5——完全符合普通 shell 变量的 fork 作用域规则。

`local_unwind_version_branch=true` 是两版 Bash 唯一真实行为分歧点的双端兼容断言，也是进阶部分最有含金量的发现。测试场景构造三层嵌套函数帧：全局变量先设为全局标记字符串，外层函数 outer 声明同名 local 变量为局部标记字符串后调用中间函数 inner，inner 调用自递归函数 inner2；限制设为 3，正好允许 outer、inner、inner2 三帧活跃，inner2 尝试第 4 次自我调用时被拦截（限制 3）。顶层溢出语句执行完后回到脚本末尾打印全局变量名对应的值。实测在 Bash 5.3.20 上读到的是全局标记 GLOBAL_X——随 outer 帧展开，local 作用域被正确清理，全局绑定恢复可见；而在 Git Bash 5.2.26 上读到的却是局部标记 LOCAL_X——非本地跳转跨过了 local 变量的清理步骤，导致局部值泄漏到了外层可见位置。

由于这个值在两个目标运行环境上本来就不同，进阶脚本没有硬编码单一字符串去逼另一边失败，而是用运行当前脚本解释器的版本数组判断主次版本号：5.3 及以上断言全局标记，更低版本断言局部标记。子脚本又是用当前解释器路径变量指向的同一路径二进制启动的，所以内外版本严格一致；两个分支最终都把同一个检查项记为通过，保证 5.3.20 与 5.2.26 跑出来的外层 stdout 逐字节相同。stderr 侧则断言恰好一行且以目标函数 inner2 的超限后缀结尾。这里顺带说清 Windows 上 Python 测试代码调 Bash 的路径纪律：如果在 Python 里写裸命令名调 bash，PATH 搜索可能命中系统目录下指向 WSL 的启动程序，导致路径命名空间与子进程 PID 环境完全错位；稳妥做法是解析实际 PATH 命中的 Bash 绝对路径或显式用 Git Bash 绝对路径，并把脚本文件路径作为参数传入，不要把多行脚本塞进命令字符串参数里执行。

把 5.2 的局部变量残留放回真实业务脚本里看，危害往往不是立刻报错，而是安静地用错变量。想象外层脚本全局变量保存的是生产配置目录，某段外层包装函数内声明了同名局部变量指向临时缓存目录，函数链在内部触发溢出被跳回顶层后，脚本没有退出，后面一段清理或同步语句再去读这个同名变量，在 5.2 上读到的可能是已经失效的临时缓存目录而不是生产目录。因为此时没有任何非零退出码或新报错提示（顶层后续命令一旦成功还会把上次状态洗成 0），排查时很难联想到问题源头是几百行之前一次被忽略的递归保护触发。这就是 5.3 修复展开清理的价值，也是为什么跨版本脚本绝不能依赖溢出后的变量状态或把溢出当正常控制流。

`normal_return_if_or_catchable=true` 和 `normal_return_errexit_exit_code=true` 用普通 return 构造了完美的镜像对照。第一段里返回码为 7 的函数在 if 条件下正常执行了 else 分支（没有 then 标记，函数内 return 之后的打印也没执行），随后接双竖线时正常执行了右侧兜底打印，最后一行顶层语句照常打印，stderr 完全为空、脚本退出码为 0——和溢出时 else 与双竖线右侧都被跳过形成鲜明对比。第二段在 set -e 下调用一个普通 return 7 的函数：脚本打印了调用前的 BEFORE 行后直接以状态码 7 终止，调用后的 AFTER 行根本没机会执行，stderr 为空；对比 basic 里 set -e 加 FUNCNEST 溢出后 AFTER 照跑且退出码为 0，两者差异一目了然。`manual_depth_guard_normal_flow=true` 最后验证了推荐的业务深度守卫写法：把解释器限制放宽到 20 不介入，用函数参数深度超过 3 时主动打印拒绝标记并 return 1，递归传递处用逻辑或显式把失败 return 上传，结果只在第 4 层打印一次拒绝标记，随后顶层 if 正常进入 else 打印分支标记，stderr 为空。这条路径每一步都是正常函数返回，因此条件分支、调用方传播与错误处理机制全部按教科书方式工作。

## 注意事项与适用边界

- 不要用 if 条件或逻辑或列表包裹递归调用来「兜住」FUNCNEST 溢出：实测非本地展开会跳过整个 if 的两个分支和或运算右侧，只有圆括号子 shell 能把终止限制在子进程内。
- CI 里开了 set -e 也不代表递归超限会让任务失败：溢出后顶层后续语句照常执行，最后一条成功命令会把脚本退出码变成 0；必须额外检查错误日志或显式状态标记。
- Bash 5.2 在 FUNCNEST 非本地展开后可能让 local 变量值残留到外层作用域（5.3 已修复）；跨版本脚本绝不能依赖溢出后的变量值，更不能靠溢出返回业务结果。
- 测试特殊赋值时务必写进独立子脚本在顶层直接调用递归函数，别用命令替换包住递归函数再读状态；同时避免把非正整数字符串赋给 FUNCNEST 当生产配置。

