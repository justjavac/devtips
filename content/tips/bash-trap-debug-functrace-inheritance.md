---
title: Bash trap DEBUG 继承矩阵与 functrace 触发计数实测
slug: bash-trap-debug-functrace-inheritance
summary: Bash DEBUG trap 在 functrace 前后的触发计数与热插拔恢复实测。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-28'
publishedAt: '2026-08-28'
tags:
- bash
- trap
- debug-trap
- functrace
- shell
---

本篇专门聚焦 Bash 的 `DEBUG` 伪信号陷阱（`trap ... DEBUG`）在每条命令执行前的触发边界，以及 `functrace` 开关（`set -T`）如何决定它是否继承进函数、命令替换和子 shell。

Bash 里常见的几类 trap 分工不同：`EXIT` 在 shell 退出时跑一次，`ERR` 在简单命令失败（非零返回）时按条件触发，而 `DEBUG` 是在**简单命令执行之前**（外加少数函数调用入口、复合命令边界）触发的伪信号钩子，最适合拿来做命令级执行轨迹采集、临时插桩或轻量执行审计。全篇只围绕 `DEBUG` 的触发与继承展开，不把 `EXIT`、`ERR` 或外部信号处理拉进来。理解 `DEBUG` 的第一条纪律是：**Bash 为每个信号名或伪信号名只保存一个当前处理命令字符串**——它不是回调监听器列表，对同一个 `DEBUG` 再次执行 `trap` 就是替换而不是叠加。第二条纪律是：默认不开 `functrace` 时，`DEBUG` 不会自动追进函数体内部或子 shell 内部；打开 `set -T`（长选项等价写法 `set -o functrace`）后继承链才被接通，同一段命令的 trace 行数随之显著变化。

为了把「trace 次数为什么是这个数字」讲到可复现、不靠猜，本篇所有计数测试遵循一套严格的隔离骨架：外层父 shell 自始至终**绝不安装 `DEBUG` trap**（只装一个用于清理临时目录 `mktemp -d` 的 `EXIT` trap），测试辅助函数 `f_pair() { true; true; }` 在装 trap 之前定义好；每个被测场景放进独立的内层子 shell `( ... )` 中，先执行 `set +T` 或 `set -T`，再 `trap 'printf "T\n" >> "$tf"' DEBUG` 安装 trap，接着跑固定裸命令序列，末尾在子 shell 内执行 `trap - DEBUG` 卸载；统计行数的 `wc -l` 和 `grep -c` 全部放在子 shell 外面执行，stderr 一律重定向到临时目录下的 `err` 文件并断言文件字节数为 0。特别提醒一个实测踩过的坑：**在 trap 生效区间里不要套 `case` 分支**，因为 `case` 复合命令本身也会触发一次 `DEBUG`（此时 `$BASH_COMMAND` 是 `case ...` 字符串），会让计数凭空多出 1 行；分支选择应当全部放在安装 trap 之前完成。

按这套骨架测出来的结果在 **Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 两端连续多轮逐字节一致**：固定裸序列 `true; f_pair; sub_res=$(true); trap - DEBUG` 在 `set +T` 下精确写 **`4`** 行，在 `set -T` 下精确写 **`8`** 行（恰好翻倍）；单独一条子 shell 命令 `( true )` 下分别是 **`1`** 行和 **`2`** 行——更细致地用 `$BASH_COMMAND` 记录日志后还能看到，无 `functrace` 时那唯一的 1 行根本不是 `true`，而是随后执行的 `trap - DEBUG` 命令自己在被移除前触发留下的！本篇会把 `4/8` 和 `1/2` 拆解到每一条具体命令，同时给出安全的 `trap` 热插拔与恢复原处理器的完整范式，让你在已有 trap 的环境里插桩也不破坏现场。

## 操作与核心参数

下面这段 Bash 核心代码用 `mktemp -d` 建临时目录并只在外层挂 `EXIT` 清理 trap，然后在互不干扰的内层子 shell 里分别测试 `set +T` 与 `set -T` 下的固定裸序列、单独子 shell `( true )`、连续两次安装 `DEBUG` trap 的覆盖结果，以及 `trap -p` 非空查询与 `trap - DEBUG` 清空。所有 `wc -l`、`grep` 统计都在子 shell 外执行，子 shell 的 stderr 全部重定向到临时 `err` 文件并在最后断言全部为空。

脚本自带精确整数断言（`4`、`8`、`1`、`2`、`1`、`3`），全部成立才打印 8 行固定的 `键=数字` 纯 ASCII 结果并 `exit 0`；在 Git Bash 5.2.26 与 Bash 5.3.20 下输出完全相同。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
f_pair() { true; true; }

tf="$tmp/no_t.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_no"
n_no=$(wc -l < "$tmp/no_t.log" | tr -d ' ')

tf="$tmp/with_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_t"
n_t=$(wc -l < "$tmp/with_t.log" | tr -d ' ')

tf="$tmp/sub_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_sno"
s_no=$(wc -l < "$tmp/sub_no.log" | tr -d ' ')

tf="$tmp/sub_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_st"
s_t=$(wc -l < "$tmp/sub_t.log" | tr -d ' ')

tf_rep="$tmp/rep.log"
: > "$tf_rep"
( trap 'printf "A\n" >> "$tf_rep"' DEBUG; trap 'printf "B\n" >> "$tf_rep"' DEBUG; true; true; trap - DEBUG ) 2>"$tmp/err_rep"
ca=$(grep -c -x 'A' "$tf_rep")
cb=$(grep -c -x 'B' "$tf_rep")

ok_p=0
( trap 'printf "X\n" >> "'"$tmp"'/x.log"' DEBUG; [ -n "$(trap -p DEBUG)" ] || exit 1; trap - DEBUG; [ -z "$(trap -p DEBUG)" ] ) 2>"$tmp/err_p" && ok_p=1
ok_parent=0
[ -z "$(trap -p DEBUG)" ] && ok_parent=1

if [ "$n_no" -ne 4 ] || [ "$n_t" -ne 8 ] || [ "$s_no" -ne 1 ] || [ "$s_t" -ne 2 ]; then exit 1; fi
if [ "$ca" -ne 1 ] || [ "$cb" -ne 3 ] || [ "$ok_p" -ne 1 ] || [ "$ok_parent" -ne 1 ]; then exit 1; fi
for ef in "$tmp"/err_*; do if [ -s "$ef" ]; then exit 1; fi; done

echo "no_t_trace_lines=$n_no"
echo "with_t_trace_lines=$n_t"
echo "subshell_no_t_lines=$s_no"
echo "subshell_with_t_lines=$s_t"
echo "overwrite_a_lines=$ca"
echo "overwrite_b_lines=$cb"
echo "trap_p_set_and_clear_ok=$ok_p"
echo "parent_shell_trap_clean=$ok_parent"
exit 0
```

| 双端实测行为与边界 | 作用与语义 | 双端实测行为与边界 |
|---|---|---|
| trap "动作" DEBUG | 在每个简单命令执行前运行动作；同一伪信号只保留一个处理器字符串 | 重复安装直接覆盖旧定义不叠加；执行 trap 定义语句自身若旧 trap 尚在也会触发旧 trap 一次 |
| trap - DEBUG | 移除当前 shell 的 DEBUG trap（恢复默认不处理） | 删除命令执行前仍会触发当前 DEBUG trap 一次，随后才解除；之后 `trap -p DEBUG` 输出为空串 |
| trap -p DEBUG | 以可重新 eval 的 `trap -- ... DEBUG` 形式打印当前 DEBUG trap 定义 | 未设置时输出空字符串；已设置时非空且包含 trap 与 DEBUG 字样；子 shell 内查询不影响父 shell |
| set -T 与 set -o functrace | 开启 functrace 选项，让 DEBUG（及 RETURN）trap 继承进函数、命令替换与子 shell | 长选项 `set -o functrace` 与 `set -T` 实测产生完全相同的 trace 行数 8 |
| set +T 与 set +o functrace | 关闭 functrace 选项，恢复不继承的默认行为 | 若在装 trap 前执行则固定序列计数为 4；若装 trap 后才执行 set +T，该语句自身先触发 1 次 |
| shell 函数体继承边界 | 函数定义放在装 trap 前；函数体内部命令是否触发取决于 functrace | f_pair 含两条 true：无 functrace 时 f_pair 段只贡献 2 次（外层调用加删除行），开启后贡献 5 次 |
| 命令替换 $(...) 继承边界 | 赋值 `sub_res=$(true)` 外层是简单赋值命令，内层 true 在子环境中运行 | 无 functrace 时该段贡献 2 次（赋值与 trap - DEBUG），开启后贡献 3 次（多出内层 true 一次） |
| 子 shell ( ... ) 继承边界 | 子 shell 默认重置捕获型 trap；开启 functrace 后内部继承 DEBUG | 单独 `( true )` 段无 functrace 总计 1 行（仅 trap - DEBUG 触发），开启后 2 行（多内层 true） |

## 部署脚本临时插桩且不破坏原 trap

假设你接手一个线上部署 Bash 脚本，偶发在某一步执行了意料之外的子命令或参数顺序不对。你想在不改乱脚本主体结构的前提下，临时在关键代码段前后插桩记录每条即将执行的命令，同时又知道这个脚本本身（或被它 source 的公共库）可能已经安装了某个 `DEBUG` trap 来做别的事。这时最糟糕的做法有两种：一是直接在主脚本顶层 `trap ... DEBUG` 然后不恢复，导致后续所有命令（包括你的清理逻辑和日志汇总）都在不停触发插桩；二是不保存旧定义直接覆盖，把原有插桩静默冲掉。

稳妥的操作流程分三步走。第一步把临时目录准备好：`tmp=$(mktemp -d)`，只在外层挂一个 `trap 'rm -rf "$tmp"' EXIT` 负责最后删目录，外层本身不装 `DEBUG` trap。第二步把追踪范围收窄到内层子 shell `( ... )` 里：进入子 shell 后先执行 `saved=$(trap -p DEBUG)` 把当前环境里已有的 `DEBUG` trap 定义字符串完整存下来（若原本没设置，命令替换会去掉尾换行，`$saved` 就是空字符串），接着设置你自己的临时 `trap 'printf "%s\n" "$BASH_COMMAND" >> "$tf"' DEBUG` 跑被测命令。注意 `$tf` 必须在安装 trap **之前**就赋好绝对路径值，trap 字符串用单引号让 `$tf` 和 `$BASH_COMMAND` 在每次触发执行时才展开——如果先 `trap` 再写 `tf=...` 赋值，给 `tf` 赋值这条简单命令本身就会触发一次 trap，而此时 `$tf` 还是空字符串，`>> "$tf"` 会直接报重定向目标错误！

第三步是在插桩代码结束后、子 shell 退出前恢复原状态并卸载：标准恢复逻辑写为 `if [ -n "$saved" ]; then eval "$saved"; else trap - DEBUG; fi`——原 trap 非空就用 `eval` 重放 `trap -p` 生成的可执行定义字符串原样恢复，原本为空就执行 `trap - DEBUG` 确保不留残渣。本篇在子 shell 中实测了两种情况：恢复后立刻执行 `[ "$(trap -p DEBUG)" = "$saved" ]` 字符串精确相等为真（非空场景）；原本为空时恢复后 `[ -z "$(trap -p DEBUG)" ]` 为真（空场景）。最后再在子 shell 外执行 `wc -l`、`grep -c` 统计 trace 文件行数，这些统计命令因为在没有 `DEBUG` trap 的外层 shell 中运行，绝不会污染统计结果本身。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
f_pair() { true; true; }
log_cmd='printf "%s\n" "$BASH_COMMAND" >> "$tf"'

# All measured scenarios: flat command lists inside subshells, trap removed before subshell exit,
# counts computed by wc -l outside the subshells, outer shell never has a DEBUG trap.
tf="$tmp/full_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_full_no"
n_full_no=$(wc -l < "$tmp/full_no.log" | tr -d ' ')

tf="$tmp/full_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_full_t"
n_full_t=$(wc -l < "$tmp/full_t.log" | tr -d ' ')

tf="$tmp/sub_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_sub_no"
n_sub_no=$(wc -l < "$tmp/sub_no.log" | tr -d ' ')

tf="$tmp/sub_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_sub_t"
n_sub_t=$(wc -l < "$tmp/sub_t.log" | tr -d ' ')

tf="$tmp/pair_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; f_pair; trap - DEBUG ) 2>"$tmp/err_pair_no"
n_pair_no=$(wc -l < "$tmp/pair_no.log" | tr -d ' ')

tf="$tmp/pair_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; f_pair; trap - DEBUG ) 2>"$tmp/err_pair_t"
n_pair_t=$(wc -l < "$tmp/pair_t.log" | tr -d ' ')

tf="$tmp/one_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; true; trap - DEBUG ) 2>"$tmp/err_one_no"
n_one_no=$(wc -l < "$tmp/one_no.log" | tr -d ' ')

tf="$tmp/one_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; true; trap - DEBUG ) 2>"$tmp/err_one_t"
n_one_t=$(wc -l < "$tmp/one_t.log" | tr -d ' ')

tf="$tmp/cs_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_cs_no"
n_cs_no=$(wc -l < "$tmp/cs_no.log" | tr -d ' ')

tf="$tmp/cs_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_cs_t"
n_cs_t=$(wc -l < "$tmp/cs_t.log" | tr -d ' ')

err_clean=1
for ef in "$tmp"/err_*; do
  if [ -s "$ef" ]; then err_clean=0; fi
done

o1=0; [ "$n_full_no" -eq 4 ] && o1=1
o2=0; [ "$n_full_t" -eq 8 ] && o2=1
o3=0; [ "$n_full_t" -eq "$((2 * n_full_no))" ] && [ "$n_full_t" -gt "$n_full_no" ] && o3=1
o4=0; [ "$n_sub_no" -eq 1 ] && o4=1
o5=0; [ "$n_sub_t" -eq 2 ] && o5=1
o6=0; [ "$n_sub_t" -eq "$((n_sub_no + 1))" ] && o6=1
o7=0; [ "$n_pair_no" -eq 2 ] && o7=1
o8=0; [ "$n_pair_t" -eq 5 ] && o8=1
o9=0; [ "$n_one_no" -eq 2 ] && [ "$n_one_t" -eq 2 ] && o9=1
o10=0
if [ "$err_clean" -eq 1 ] && [ -z "$(trap -p DEBUG)" ]; then o10=1; fi

if [ "$o1$o2$o3$o4$o5$o6$o7$o8$o9$o10" != "1111111111" ]; then
  exit 1
fi

printf '%s\n' \
  'no_t_trace_lines_eq_4=true' \
  'with_t_trace_lines_eq_8=true' \
  'functrace_doubles_trace_count=true' \
  'subshell_no_t_eq_1=true' \
  'subshell_with_t_eq_2=true' \
  'subshell_inheritance_delta_exact=true' \
  'func_pair_default_two_lines=true' \
  'func_pair_functrace_five_lines=true' \
  'trap_delete_boundary_triggers_once=true' \
  'all_scenarios_stderr_empty_and_outer_clean=true'
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
no_t_trace_lines_eq_4=true
with_t_trace_lines_eq_8=true
functrace_doubles_trace_count=true
subshell_no_t_eq_1=true
subshell_with_t_eq_2=true
subshell_inheritance_delta_exact=true
func_pair_default_two_lines=true
func_pair_functrace_five_lines=true
trap_delete_boundary_triggers_once=true
all_scenarios_stderr_empty_and_outer_clean=true
```

![Bash trap DEBUG 继承矩阵与 functrace 触发计数实测 终端实测输出截图](/images/bash-trap-debug-functrace-inheritance-output.png)

basic 的四行核心数字把 `functrace` 开关的作用直接量化出来。`no_t_trace_lines_eq_4=true` 表示在内层子 shell 显式 `set +T`（关闭 functrace）后执行固定裸序列 `true; f_pair; sub_res=$(true); trap - DEBUG`，trace 文件行数精确等于 `4`；`with_t_trace_lines_eq_8=true` 表示把第一行换成 `set -T` 开启 functrace 后，同一序列行数精确变成 `8`；`functrace_doubles_trace_count=true` 额外断言了 `n_full_t` 精确等于 `2 * n_full_no` 且大于 `n_full_no`。这 4 行在无 functrace 时的来源非常具体：解析器在安装完 trap 后依次准备执行 4 个简单命令——`true`、`f_pair`（函数调用作为一条简单命令在调用点触发一次）、`sub_res = $(true)`（赋值语句本身是简单命令触发一次）和 `trap - DEBUG`（删除 trap 的命令在执行删除**之前**也会触发一次），合计 4 次。开启 `-T` 后多出来的 4 次全部来自子环境内部：函数 `f_pair` 贡献了 3 次内部触发、命令替换 `$(...)` 贡献了 1 次内部触发。

子 shell 单独测试的两行是最干净的「子环境隔离」铁证。`subshell_no_t_eq_1=true` 显示把测试序列只换成 `( true )`（即 `( set +T; trap ... DEBUG; ( true ); trap - DEBUG )`）时，trace 文件行数精确为 **`1`**；`subshell_with_t_eq_2=true` 显示开启 `-T` 后变成 **`2`**；`subshell_inheritance_delta_exact=true` 验证 `n_sub_t` 精确等于 `n_sub_no + 1`。那无 functrace 时唯一的 1 行到底是谁？进阶脚本里用 `$BASH_COMMAND` 日志做了直接鉴定：日志文件里 `true` 行数为 **0**，`trap - DEBUG` 行数为 **1**！也就是说在没有 `functrace` 时，复合子 shell `( true )` 本身在外层没有触发 `DEBUG`，而内层 `true` 运行在子 shell 环境中，子 shell 把未忽略的捕获型 trap 重置为从父 shell 继承来的未捕获状态，所以里面的 `true` 根本不在 DEBUG trap 视野内；唯一被记录的是子 shell 末尾那条 `trap - DEBUG` 在解除前触发的最后一次。开启 `set -T` 后子环境继承了 DEBUG trap，内层 `true` 才多出那 1 次。

函数与边界命令的细分计数进一步解释了 `8` 的构成。`func_pair_default_two_lines=true` 表示单独执行 `f_pair; trap - DEBUG` 时无 functrace 计数为 `2`（函数调用点 1 次加 `trap - DEBUG` 1 次，函数体里的两条 `true` 各贡献 **0** 次）；`func_pair_functrace_five_lines=true` 显示开启 `set -T` 后变成 **`5`**——进阶脚本里的 `$BASH_COMMAND` 逐行日志把它精确打成了固定序列 `f_pair,f_pair,true,true,trap - DEBUG`：第 1 个 `f_pair` 是外层调用点，第 2 个 `f_pair` 是进入函数执行上下文时的额外边界触发（此时 `$BASH_COMMAND` 尚未推进到函数体第一条语句，仍显示 `f_pair`，结合 `${FUNCNAME[1]}` 探针可区分此时已处于函数调用栈内），后面两个 `true` 是函数体两条简单命令各触发一次，最后 `trap - DEBUG` 一次。这正好解释了为什么 `4` 变成 `8` 不是简单加 `2+1`（那是 `7`），而是函数内部多出的 `1` 次函数入口边界加上 `2` 条函数体命令（`+3`）再加上命令替换内部的 `1` 条命令（`+1`），`4 + 3 + 1 = 8` 严丝合缝。

最后两行确认「删除边界行为」与测试干净度。`trap_delete_boundary_triggers_once=true` 断言单独跑 `true; trap - DEBUG`（无函数、无命令替换、无子 shell）在 `set +T` 和 `set -T` 下计数**都等于 2**：一次来自 `true` 执行前，一次来自 `trap - DEBUG` 这条命令执行前——无论你怎么写 `trap - DEBUG` 卸载，它的「最后一次触发」一定发生在卸载动作生效之前。因此只要你把 `trap - DEBUG` 算在统计窗口里，它本身就固定贡献 1 行；如果不想把卸载命令算进去，正确的计数口径是在子 shell 内先把 trap 临时置空或接受这固定 1 行边界开销并写进模型（本脚本采用后者，固定裸序列精确稳定）。`all_scenarios_stderr_empty_and_outer_clean=true` 则检查所有场景重定向出的 `err_*` 文件全部大小为 0（没有任何警告或报错漏出），且外层父 shell 此刻 `trap -p DEBUG` 为空字符串——子 shell 里的反复安装与删除完全没有污染外层环境。

## 常见报错与排查对照

写 trap DEBUG 插桩或审计脚本时，绝大多数问题不是 trap 没触发，而是触发位置与次数跟预期差一截，或者把别人的 trap 覆盖掉后没恢复。下表列出 7 类常见现象、触发原因与对应的修正方法，全部对应本机双端实测结论。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 函数体内部命令完全没有写进 trace 文件 | 默认未开启 functrace，DEBUG trap 不继承进入函数体逐条命令 | 在作用域内显式 set -T（或 set -o functrace）开启继承，结束后 set +T 或销毁子 shell |
| 开启 set -T 后 trace 行数远超预估条数 | functrace 使函数内部、命令替换子环境与嵌套子 shell 全部继承 trap | 先用小样本测算放大系数；收窄 trap 安装子 shell 范围，或用 case 按 $BASH_COMMAND 过滤目标命令 |
| 刚装 trap 就给变量赋值导致重定向报错或计数多 1 | 给 trap 里引用的文件变量做赋值的简单命令本身也会触发刚装好的 trap | 在 trap 安装之前赋好文件绝对路径变量，trap 字符串用单引号延迟展开变量 |
| 两个 trap 写同一文件做「叠加监听」，结果只有后一个生效 | Bash trap 表每个信号键只存一个处理字符串，后一次 trap 覆盖前一次 | 不要当成多监听器模型；需要组合逻辑时把多段动作合并进同一个 trap 字符串或函数 |
| 在外层 shell 做 wc -l 统计后行数自己一直增长 | 把统计命令也放在了装有 DEBUG trap 的同一 shell 里，统计命令触发 trap 追加 | 统计 wc 与 grep 放到 trap 作用域之外，并确保外层父 shell 从不安装 DEBUG trap |
| 用 case 包装测试序列后发现比预期多出 1 行 trace | case 复合命令本身在 trace 钩子处触发一次 DEBUG（BASH_COMMAND 为 case 文本） | 统计窗口内保持固定简单命令序列，把 set 模式选择等分支放在安装 trap 之前完成 |
| 插桩结束后原有 trap 丢失或函数行为变化 | 直接 trap 覆盖后只执行 trap - DEBUG，没有恢复原来的 trap 定义 | 开始前保存 saved=$(trap -p DEBUG)，结束按非空 eval 恢复、空则 trap - 删除 |

## 覆盖计数真相、热插拔恢复与自触发时序

进阶脚本在继承矩阵之外，专门验证 trap 的覆盖语义（含为什么 `'A'` 仍会出现一次）、显式先删再装的对照、`trap -p` 生命周期、`saved` 非空与空两种热插拔恢复范式、`functrace` 长选项等价性、安装后 `set +T` 的自触发次数以及 `$BASH_COMMAND` 精确序列日志。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
f_pair() { true; true; }
log_cmd='printf "%s\n" "$BASH_COMMAND" >> "$tf"'

# All measured scenarios: flat command lists inside subshells, trap removed before subshell exit,
# counts computed by wc -l outside the subshells, outer shell never has a DEBUG trap.
tf="$tmp/full_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_full_no"
n_full_no=$(wc -l < "$tmp/full_no.log" | tr -d ' ')

tf="$tmp/full_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_full_t"
n_full_t=$(wc -l < "$tmp/full_t.log" | tr -d ' ')

tf="$tmp/sub_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_sub_no"
n_sub_no=$(wc -l < "$tmp/sub_no.log" | tr -d ' ')

tf="$tmp/sub_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_sub_t"
n_sub_t=$(wc -l < "$tmp/sub_t.log" | tr -d ' ')

tf="$tmp/pair_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; f_pair; trap - DEBUG ) 2>"$tmp/err_pair_no"
n_pair_no=$(wc -l < "$tmp/pair_no.log" | tr -d ' ')

tf="$tmp/pair_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; f_pair; trap - DEBUG ) 2>"$tmp/err_pair_t"
n_pair_t=$(wc -l < "$tmp/pair_t.log" | tr -d ' ')

tf="$tmp/one_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; true; trap - DEBUG ) 2>"$tmp/err_one_no"
n_one_no=$(wc -l < "$tmp/one_no.log" | tr -d ' ')

tf="$tmp/one_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; true; trap - DEBUG ) 2>"$tmp/err_one_t"
n_one_t=$(wc -l < "$tmp/one_t.log" | tr -d ' ')

tf="$tmp/cs_no.log"
: > "$tf"
( set +T; trap 'printf "T\n" >> "$tf"' DEBUG; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_cs_no"
n_cs_no=$(wc -l < "$tmp/cs_no.log" | tr -d ' ')

tf="$tmp/cs_t.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_cs_t"
n_cs_t=$(wc -l < "$tmp/cs_t.log" | tr -d ' ')

err_clean=1
for ef in "$tmp"/err_*; do
  if [ -s "$ef" ]; then err_clean=0; fi
done

tf_rep1="$tmp/rep1.log"
: > "$tf_rep1"
( trap 'printf "A\n" >> "$tf_rep1"' DEBUG; trap 'printf "B\n" >> "$tf_rep1"' DEBUG; true; true; trap - DEBUG ) 2>"$tmp/err_rep1"
ca1=$(grep -c -x 'A' "$tf_rep1")
cb1=$(grep -c -x 'B' "$tf_rep1")
tot1=$(wc -l < "$tf_rep1" | tr -d ' ')

tf_rep2="$tmp/rep2.log"
: > "$tf_rep2"
( trap 'printf "A\n" >> "$tf_rep2"' DEBUG; trap - DEBUG; trap 'printf "B\n" >> "$tf_rep2"' DEBUG; true; true; trap - DEBUG ) 2>"$tmp/err_rep2"
ca2=$(grep -c -x 'A' "$tf_rep2")
cb2=$(grep -c -x 'B' "$tf_rep2")

qp_out=$(
  ok=0
  before_empty=0
  if [ -z "$(trap -p DEBUG)" ]; then before_empty=1; fi
  tf_q="$tmp/q.log"
  : > "$tf_q"
  trap 'printf "Q\n" >> "$tf_q"' DEBUG
  p_set=$(trap -p DEBUG)
  mid_nonempty=0
  case "$p_set" in trap*DEBUG*) mid_nonempty=1 ;; esac
  trap - DEBUG
  after_empty=0
  if [ -z "$(trap -p DEBUG)" ]; then after_empty=1; fi
  if [ "$before_empty" = 1 ] && [ "$mid_nonempty" = 1 ] && [ "$after_empty" = 1 ]; then ok=1; fi
  printf '%s' "$ok"
) 2>"$tmp/err_qp"

td_out=$(
  tf_td="$tmp/td.log"
  : > "$tf_td"
  trap 'printf "D\n" >> "$tf_td"' DEBUG
  trap - DEBUG
  ok=0
  if [ -z "$(trap -p DEBUG)" ]; then ok=1; fi
  printf '%s' "$ok"
) 2>"$tmp/err_td"

r1_out=$(
  ok=0
  tf_o1="$tmp/o1.log"
  : > "$tf_o1"
  trap 'printf "ORIG\n" >> "$tf_o1"' DEBUG
  saved=$(trap -p DEBUG)
  trap 'printf "TMP\n" >> "$tf_o1"' DEBUG
  true
  if [ -n "$saved" ]; then eval "$saved"; else trap - DEBUG; fi
  after=$(trap -p DEBUG)
  trap - DEBUG
  after_clear=$(trap -p DEBUG)
  if [ -n "$saved" ] && [ "$after" = "$saved" ] && [ -z "$after_clear" ]; then ok=1; fi
  printf '%s' "$ok"
) 2>"$tmp/err_r1"

r2_out=$(
  ok=0
  pre_empty=0
  if [ -z "$(trap -p DEBUG)" ]; then pre_empty=1; fi
  saved=$(trap -p DEBUG)
  tf_o2="$tmp/o2.log"
  : > "$tf_o2"
  trap 'printf "TMP\n" >> "$tf_o2"' DEBUG
  true
  if [ -n "$saved" ]; then eval "$saved"; else trap - DEBUG; fi
  after=$(trap -p DEBUG)
  trap - DEBUG
  if [ "$pre_empty" = 1 ] && [ -z "$saved" ] && [ -z "$after" ]; then ok=1; fi
  printf '%s' "$ok"
) 2>"$tmp/err_r2"

tf="$tmp/long_on.log"
: > "$tf"
( set -o functrace; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_long_on"
n_long_on=$(wc -l < "$tmp/long_on.log" | tr -d ' ')

tf="$tmp/long_off.log"
: > "$tf"
( set +o functrace; trap 'printf "T\n" >> "$tf"' DEBUG; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_long_off"
n_long_off=$(wc -l < "$tmp/long_off.log" | tr -d ' ')

tf="$tmp/toggle.log"
: > "$tf"
( set -T; trap 'printf "T\n" >> "$tf"' DEBUG; set +T; true; f_pair; sub_res=$(true); trap - DEBUG ) 2>"$tmp/err_toggle"
n_toggle=$(wc -l < "$tmp/toggle.log" | tr -d ' ')

tf="$tmp/lp.log"
: > "$tf"
( set -T; trap "$log_cmd" DEBUG; f_pair; trap - DEBUG ) 2>"$tmp/err_lp"
lp_seq=$(paste -sd, "$tmp/lp.log")

tf="$tmp/lsn.log"
: > "$tf"
( set +T; trap "$log_cmd" DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_lsn"
lsn_seq=$(paste -sd, "$tmp/lsn.log")

tf="$tmp/lst.log"
: > "$tf"
( set -T; trap "$log_cmd" DEBUG; ( true ); trap - DEBUG ) 2>"$tmp/err_lst"
lst_seq=$(paste -sd, "$tmp/lst.log")

err_clean=1
for ef in "$tmp"/err_*; do
  if [ -s "$ef" ]; then err_clean=0; fi
done

o1=0; [ "$ca1" -eq 1 ] && [ "$cb1" -eq 3 ] && [ "$tot1" -eq 4 ] && o1=1
o2=0; [ "$ca2" -eq 1 ] && [ "$cb2" -eq 3 ] && o2=1
o3=0; [ "$qp_out" = "1" ] && o3=1
o4=0; [ "$td_out" = "1" ] && o4=1
o5=0; [ "$r1_out" = "1" ] && o5=1
o6=0; [ "$r2_out" = "1" ] && o6=1
o7=0; [ "$n_long_on" -eq 8 ] && [ "$n_long_off" -eq 4 ] && o7=1
o8=0; [ "$n_toggle" -eq 5 ] && o8=1
o9=0; [ "$n_cs_no" -eq 2 ] && [ "$n_cs_t" -eq 3 ] && o9=1
o10=0
if [ "$lp_seq" = "f_pair,f_pair,true,true,trap - DEBUG" ] && [ "$lsn_seq" = "trap - DEBUG" ] && [ "$lst_seq" = "true,trap - DEBUG" ] && [ "$err_clean" -eq 1 ] && [ -z "$(trap -p DEBUG)" ]; then o10=1; fi

if [ "$o1$o2$o3$o4$o5$o6$o7$o8$o9$o10" != "1111111111" ]; then
  exit 1
fi

printf '%s\n' \
  'replace_second_trap_a_once_b_three=true' \
  'unset_between_replace_same_counts=true' \
  'trap_dash_p_query_state_ok=true' \
  'trap_delete_leaves_empty_p=true' \
  'orig_trap_restore_exact=true' \
  'empty_orig_restore_stays_clean=true' \
  'functrace_long_option_equivalent=true' \
  'set_plus_t_after_trap_counts_five=true' \
  'command_substitution_inner_inherit=true' \
  'command_trace_log_and_parent_clean=true'
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
replace_second_trap_a_once_b_three=true
unset_between_replace_same_counts=true
trap_dash_p_query_state_ok=true
trap_delete_leaves_empty_p=true
orig_trap_restore_exact=true
empty_orig_restore_stays_clean=true
functrace_long_option_equivalent=true
set_plus_t_after_trap_counts_five=true
command_substitution_inner_inherit=true
command_trace_log_and_parent_clean=true
```

前两行是全文最容易被想当然写错的数字，值得重点精读。脚本先安装 `trap 'printf "A\n" ...' DEBUG`，不删除直接装第二个 `trap 'printf "B\n" ...' DEBUG`，然后执行 `true; true` 和 `trap - DEBUG`。直觉上大家会猜「后一个覆盖前一个，所以 A 出现 0 次（`ca = 0`）」，但本机双端实测结果是 `replace_second_trap_a_once_b_three=true` 锁定的 **`ca = 1`、`cb = 3`、文件总行数 `4`**！原因就在 DEBUG trap「命令执行前触发」的定义：第二条 `trap '...B...' DEBUG` 本身就是一条简单命令，在它开始执行、把 trap 表里键值改成 B **之前**，当前生效的处理器仍然是 A，于是 A 被调用了 1 次写进一个 `'A'`；紧接着处理器被替换成 B，之后执行 `true`、`true` 和 `trap - DEBUG` 三条命令各触发一次 B，共 3 行 `'B'`，加在一起正好 4 行。这也直接解释了参考探针里 `A_lines = 1` 的由来——`1` 不是残留叠加监听，而是旧处理器在「替换它的那条 trap 命令」上最后一次履职。

那如果先显式 `trap - DEBUG` 再装 B 呢？`unset_between_replace_same_counts=true` 实测得到完全相同的 **`ca2 = 1`、`cb2 = 3`**！道理同理：显式写的 `trap - DEBUG` 也是一条简单命令，在它执行删除动作之前 A 还在岗，所以 A 依然先触发 1 次；随后 A 被真正移除，装 B 的那条 `trap` 命令执行时 trap 表里已经是空的（DEBUG 不再触发），因此 B 不会在「安装 B」这一步被多触发，只在外层后续 `true; true; trap - DEBUG` 三条命令上触发 3 次。两种写法殊途同归得到 `1 + 3 = 4` 行，把这两条对照放在一起看，「trap 永远在目标命令执行之前运行，包括针对 trap 自身的管理命令」这条核心机制就彻底刻进脑子里了。与事件回调数组模型不同，Bash 的 `trap` 表是按信号键存单个字符串，绝不存在两个监听器并行触发的情况。

第三至第六行讲 `trap -p` 查询与安全热插拔恢复的四块基石。`trap_dash_p_query_state_ok=true` 在子 shell 里依次验证了初始未设置时 `trap -p DEBUG` 输出为空串、安装后 `trap -p DEBUG` 非空且符合 `trap*DEBUG*` 模式、执行 `trap - DEBUG` 后输出再次回到空串；`trap_delete_leaves_empty_p=true` 用独立子 shell 再次确认只要 `trap - DEBUG` 执行完，`trap -p` 就是干净的空字符串。`orig_trap_restore_exact=true` 模拟「环境中原本已有 `ORIG` trap」的现场：保存 `saved = $(trap -p DEBUG)`（`trap -p` 输出可重放定义串，`$(...)` 去掉末尾换行后两边对称），换成 `TMP` trap 并执行一次 `true`（这条 `true` 会触发临时 trap 写入日志文件），随后按 `[ -n "$saved" ]` 分支 `eval "$saved"` 恢复，实测 `after` 查询串与 `$saved` **逐字符相等**，再 `trap - DEBUG` 后确认无残留。`empty_orig_restore_stays_clean=true` 则覆盖初始为空的环境：`saved` 为空串时走 `else trap - DEBUG` 分支，恢复后 `trap -p` 依然为空。整个保存-替换-恢复过程全部在子 shell 内闭环，还附带了 `eval` 重放安全性说明：只对可信来源的本 shell `trap -p` 输出使用 `eval`，不要 eval 外部不可信输入。

最后四行把 `functrace` 选项形式与命令级日志证据补齐。`functrace_long_option_equivalent=true` 确认 `set -o functrace` 下完整裸序列行数为 `8`、`set +o functrace` 下为 `4`——`functrace` 是 `set -o` 管的 shell 选项（不是 `shopt` 设置项），短写 `-T`/`+T` 与长写 `-o functrace`/`+o functrace` 完全等价。`set_plus_t_after_trap_counts_five=true` 展示了一个精妙的时序证据：如果先 `set -T` 再装 trap，装完 trap 后第一条先执行 `set +T`（关闭继承）再跑同样的 `true; f_pair; sub_res=$(true); trap - DEBUG`，结果行数是 **`5`** 而不是 `4`——因为 `set +T` 这条命令执行前，`functrace` 仍处于开启状态，它作为简单命令先触发了 1 次 trap，随后才把继承关掉，后面 4 条命令按无继承模式各触发 1 次，`1 + 4 = 5`。`command_substitution_inner_inherit=true` 验证命令替换单独测试段 `sub_res = $(true); trap - DEBUG` 在无 functrace 时为 `2`、有 functrace 时为 `3`（内层 `true` 恰好贡献那额外 1 次）。最后的 `command_trace_log_and_parent_clean=true` 用 `paste -sd,` 汇总三段 `$BASH_COMMAND` 日志文件，确认精确拼接分别为 `f_pair,f_pair,true,true,trap - DEBUG`（5 行）、`trap - DEBUG`（1 行，其中 `true` 计数为 0）和 `true,trap - DEBUG`（2 行），同时全部 stderr 捕获文件为空、外层父 shell `trap -p DEBUG` 为空，证明本篇所有断言在 Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 双端完全一致。

## 注意事项与适用边界

- 外层父 shell 只挂 EXIT 清理 trap 不挂 DEBUG；被测 trap 装在独立内层子 shell 内并在退出前执行 trap - DEBUG，wc 统计放在子 shell 外。
- trap 动作引用的路径变量须在装 trap 前赋好绝对路径，trap 串用单引号延迟展开，否则路径赋值语句自身会触发一次空路径报错。
- 统计窗口内保持简单命令裸序列：case 复合命令本身会触发 DEBUG，trap - DEBUG 与装后 set +T 在生效前也会各触发一次当前 trap。
- 精确计数 4/8 与 1/2 在 Bash 5.3.20 与 Git Bash 5.2.26 实测一致；套入含循环或复杂函数的脚本前请先跑最小样本确认触发数。

