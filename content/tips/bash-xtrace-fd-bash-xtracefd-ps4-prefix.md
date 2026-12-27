---
title: Bash 跟踪输出进阶实测：BASH_XTRACEFD 分流与 PS4 前缀
slug: bash-xtrace-fd-bash-xtracefd-ps4-prefix
summary: xtrace 跟踪可改投独立 fd，PS4 动态展开且非法 fd 会回退 stderr。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-03'
publishedAt: '2026-09-03'
tags:
- bash
- xtrace
- shell
- debugging
---

Bash 的执行跟踪不只有 set -x 一个开关，配合 BASH_XTRACEFD 跟踪文件描述符变量与 PS4 提示符模板，可以把调试轨迹从标准错误和标准输出里彻底拆出来单独归档并打上动态行号前缀。

默认情况下 set -x 把所有跟踪行写进标准错误流 fd 2，不污染标准输出里的业务数据。给特殊变量 BASH_XTRACEFD 赋一个已打开的文件描述符编号后，跟踪行就改投到该描述符指向的目标；取消变量则立即恢复写回 fd 2。反直觉的是：把变量指到 fd 1 会让 trace 直接混进标准输出；绑定的 fd 中途关闭时 Bash 会把跟踪回退到 stderr；赋未打开的 fd 或非法字符串时只打印一条非法跟踪描述符提示就继续执行后续语句。

PS4 的细节主要藏在引号里。默认前缀是加号加空格，改成静态字符串后每一行包括关闭跟踪的 set +x 都会换新前缀，而 set -x 自身反而不产 trace。PS4 每次输出前都重新展开求值：单引号保留字面行号变量时前缀行号严格递增，误用双引号赋值则会提前展开成固定数字，后面所有行号全一样。镜像选项状态的 SHELLOPTS 是只读变量，只能读它确认跟踪开关状态，直接赋值会报只读错误并中止子 shell。

本篇全部断言都在 Bash 5.3.20 下经运行器实测通过，并额外在 Git for Windows 自带的 Git Bash 5.2.26 上逐字节复核一致，既能服务 Linux CI 里的现代 Bash，也能直接用在 Windows 本机的 Git Bash 里。所有测试子 shell 的 stderr 都重定向进临时目录文件，主脚本绝不在未重定向状态下裸开跟踪，保证多轮运行输出严格为十行固定布尔键值，连 set -e 下的非致命赋值表现也做了单独对照验证。

## 操作与核心参数

下面这段代码先验证默认跟踪走 stderr 不污染标准输出，再打开 fd 19 并把跟踪变量指到它、设置静态 PS4 前缀，确认子 shell 的 stderr 为空且跟踪行全带新前缀；随后对比单双引号行号模板与取消变量后的恢复效果。trap 钩子统一清理变量、关闭描述符并删临时目录，输出六行固定 yes 结果。

```bash
set +e
set +x
PS4='+ '
unset BASH_XTRACEFD 2>/dev/null
tmp=$(mktemp -d)
trap 'set +x; unset BASH_XTRACEFD 2>/dev/null; PS4="+ "; exec 19>&- 2>/dev/null; rm -rf "$tmp"' EXIT

( set -x; printf 'BIZ_ONE\n'; set +x ) >"$tmp/o1" 2>"$tmp/e1"
o1_n=$(wc -l < "$tmp/o1" | tr -d ' ')
e1_has=$(grep -c 'BIZ_ONE' "$tmp/e1")
echo "default_stdout_clean=$([ "$o1_n" = "1" ] && [ "$e1_has" -ge 1 ] && echo yes || echo no)"

(
  exec 19>"$tmp/tr19.log"
  BASH_XTRACEFD=19
  PS4='XP> '
  set -x
  echo BIZ_TWO
  XVAR_A=1
  set +x
  unset BASH_XTRACEFD
  exec 19>&-
) >"$tmp/o2" 2>"$tmp/e2"
e2_b=$(wc -c < "$tmp/e2" | tr -d ' ')
t_tot=$(wc -l < "$tmp/tr19.log" | tr -d ' ')
t_pfx=$(grep -c '^XP> ' "$tmp/tr19.log")
echo "fd19_stderr_bytes_zero=$([ "$e2_b" = "0" ] && echo yes || echo no)"
echo "fd19_ps4_prefix_all_lines=$([ "$t_tot" -ge 2 ] && [ "$t_tot" = "$t_pfx" ] && echo yes || echo no)"

(
  PS4='$LINENO|'
  set -x
  echo L_A
  echo L_B
  set +x
) >"$tmp/os" 2>"$tmp/es"
( PS4="$LINENO|"; set -x; echo L_A; echo L_B; set +x ) >"$tmp/od" 2>"$tmp/ed"

n_s0=$(head -n 1 "$tmp/es" | cut -d'|' -f1)
n_s1=$(sed -n '2p' "$tmp/es" | cut -d'|' -f1)
n_d0=$(head -n 1 "$tmp/ed" | cut -d'|' -f1)
n_d1=$(sed -n '2p' "$tmp/ed" | cut -d'|' -f1)
echo "ps4_single_quote_lineno_inc=$([ "$n_s0" -lt "$n_s1" ] && echo yes || echo no)"
echo "ps4_double_quote_lineno_fixed=$([ "$n_d0" = "$n_d1" ] && echo yes || echo no)"

( unset BASH_XTRACEFD; set -x; : BACK_TO_STDERR; set +x ) >"$tmp/o3" 2>"$tmp/e3"
r3=$(grep -c 'BACK_TO_STDERR' "$tmp/e3")
echo "unset_xtracefd_restores_stderr=$([ "$r3" = "1" ] && echo yes || echo no)"
```

| 边界行为与版本一致性 | 实测作用与输出通道 | 边界行为与版本一致性 |
|---|---|---|
| `BASH_XTRACEFD` 特殊跟踪文件描述符变量 | 赋已打开 fd 整数编号后把 xtrace 输出改投该描述符 | 取消变量立即恢复 fd 2；指向 fd 1 会把 trace 混进标准输出 |
| `PS4` 跟踪提示符前缀格式化模板变量 | 默认值为加号加空格，每条跟踪输出前重新展开求值 | 单引号保留行号引用可逐行动态求值，双引号只在赋值时展开一次 |
| `set -x` 与 `set +x` 跟踪开关命令 | 开启与关闭当前 shell 的 xtrace 执行跟踪选项 | 开启那行自身不打 trace，关闭那行 set +x 自身仍会输出 trace |
| `SHELLOPTS` 只读选项镜像字符串 | 以英文冒号分隔记录当前生效的 set -o 选项名字 | 带只读属性不能直接赋值，匹配 xtrace 项时应两端包冒号再匹配 |
| `set -o xtrace` 选项方式开关 | 以长选项名形式开启跟踪并在 SHELLOPTS 中镜像状态 | 开启期间匹配带冒号项得到 yes，set 加 x 关闭后恢复为 no |
| `exec` 内建命令负责打开与关闭跟踪文件描述符 | 把指定 fd 绑定到文件或关闭指定 fd，配合变量实现分流 | 绑定后关闭对应 fd 会让 trace 回退到 stderr，重开同号 fd 则写新文件 |
| `trap` 退出与信号钩子兜底恢复现场状态 | 在脚本退出时统一清理跟踪开关、变量、fd 与临时目录 | 主脚本与示例都应显式退出码 0 且清理临时目录保持现场干净 |

## CI 流水线分离业务标准输出与调试跟踪日志

线上或 CI 里有一类很折磨人的脚本：它把构建产物清单、一行一个文件名写到标准输出，下游紧接着用管道读取并解析这些文件名；某天这个流水线偶发失败，你打开 set -x 想抓现场，结果要么调试 trace 和业务错误日志一起挤在 stderr 里难以归档比对，要么有人图省事把 trace 重定向到 stdout 直接把下游解析器搞崩。更麻烦的是脚本在 Git Bash 本地和 Linux CI 上跑行为还得一致，不能靠某个版本才有的实验特性。用 BASH_XTRACEFD 加 PS4 正好能同时解决「去向分离」和「可读定位」两个问题。

推荐的落地步骤如下。第一，先打开一个专用文件描述符指向独立的 trace 日志文件，例如用 exec 把 fd 19 重定向到构建产物目录外的日志路径；接着把 BASH_XTRACEFD 赋值为 19，此时后续所有跟踪输出都写入该文件，stderr 留给业务自身的警告和错误。第二，设置合适的 PS4：如果只是人工快速浏览，设成带方括号静态标签的字符串即可一眼区分归档日志；如果要定位长脚本里的偶发分支错误，用单引号把美元符号加 LINENO 的变量引用连同分隔标记一起存进 PS4（分隔符自选字母或冒号，避免和下游解析冲突的符号），这样每条 trace 行前面都会带上该命令在脚本里的真实行号。第三，把需要跟踪的代码段放进子 shell 或函数局部块里执行，子 shell 会自动继承 fd 和跟踪配置，退出后变量修改又不会外溢污染调用方。

收尾顺序一定要严格遵守：先执行 set +x 关掉跟踪（注意这一条 set +x 命令自身的 trace 仍会按当前 PS4 和当前目标 fd 写出去），再执行 unset BASH_XTRACEFD 让 Bash 的内部跟踪目标脱离该 fd，最后才用 exec 关闭 fd 19。顺序反了——比如 fd 还开着就关文件描述符、或者变量没取消就去重开同名 fd——虽然本机实测有回退 stderr 的容错保护不至于崩溃，但可能让残余 trace 落到不该去的地方。最外层再挂一个 EXIT trap 兜底执行这三步清理和关闭 fd，哪怕脚本中途因其他命令失败退出，也不会把 fd 泄漏给后续命令。用这套方法跑下来，业务 stdout 依旧只含纯净产物清单，stderr 依旧只剩业务错误，完整带行号的调试轨迹则安静地躺在单独归档文件里供 CI 收集。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
set +x
PS4='+ '
unset BASH_XTRACEFD 2>/dev/null

tmp=$(mktemp -d)
cleanup() {
  set +x
  unset BASH_XTRACEFD 2>/dev/null
  PS4='+ '
  exec 19>&- 2>/dev/null
  exec 20>&- 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

( set -x; printf 'NORMAL_OUT_1\n'; set +x ) >"$tmp/out1" 2>"$tmp/err1"
c1=no
o1_lines=$(wc -l < "$tmp/out1" | tr -d ' ')
e1_lines=$(wc -l < "$tmp/err1" | tr -d ' ')
o1_mark=$(grep -cx 'NORMAL_OUT_1' "$tmp/out1")
if [ "$o1_lines" = "1" ] && [ "$o1_mark" = "1" ] && [ "$e1_lines" -ge 2 ]; then c1=yes; fi

(
  exec 19>"$tmp/trace19.log"
  BASH_XTRACEFD=19
  set -x
  printf 'NORMAL_OUT_2\n'
  XVAR_DT=42
  set +x
  unset BASH_XTRACEFD
  exec 19>&-
) >"$tmp/out2" 2>"$tmp/err2"
c2=no
e2_bytes=$(wc -c < "$tmp/err2" | tr -d ' ')
m2_cnt=$(grep -cx 'NORMAL_OUT_2' "$tmp/out2")
t2_lines=$(wc -l < "$tmp/trace19.log" | tr -d ' ')
t2_var=$(grep -c 'XVAR_DT' "$tmp/trace19.log")
if [ "$e2_bytes" = "0" ] && [ "$m2_cnt" = "1" ] && [ "$t2_lines" -ge 2 ] && [ "$t2_var" -ge 1 ]; then c2=yes; fi

(
  PS4='XPFX> '
  set -x
  echo CMD_MARK_A >/dev/null
  XPFX_VAR=1
  set +x
) >"$tmp/out3" 2>"$tmp/err3"
c3=no
t3_tot=$(wc -l < "$tmp/err3" | tr -d ' ')
t3_pfx=$(grep -c '^XPFX> ' "$tmp/err3")
t3_mark=$(grep -c 'CMD_MARK_A' "$tmp/err3")
t3_first=$(head -n 1 "$tmp/err3")
c3_first=no
case "$t3_first" in
  XPFX\>\ *) c3_first=yes ;;
esac
if [ "$t3_tot" = "3" ] && [ "$t3_pfx" = "$t3_tot" ] && [ "$t3_mark" = "1" ] && [ "$c3_first" = "yes" ]; then c3=yes; fi

cat > "$tmp/t4s.sh" <<'EOF'
PS4='$LINENO|'
set -x
echo step_one
echo step_two
XA=7
set +x
EOF
bash "$tmp/t4s.sh" >"$tmp/t4s.out" 2>"$tmp/t4s.err"
c4=no
prev=0
idx=0
cnt4=0
pipe_ok=yes
num_ok=yes
inc_ok=yes
while IFS= read -r ln; do
  cnt4=$((cnt4 + 1))
  case "$ln" in
    *'|'*) ;;
    *) pipe_ok=no ;;
  esac
  p=${ln%%|*}
  case "$p" in
    ''|*[!0-9]*) num_ok=no ;;
  esac
  if [ "$idx" -gt 0 ]; then
    if [ "$p" -le "$prev" ] 2>/dev/null; then inc_ok=no; fi
  fi
  prev=$p
  idx=$((idx + 1))
done < "$tmp/t4s.err"
if [ "$cnt4" -ge 3 ] && [ "$pipe_ok" = "yes" ] && [ "$num_ok" = "yes" ] && [ "$inc_ok" = "yes" ]; then c4=yes; fi

cat > "$tmp/t4d.sh" <<'EOF'
PS4="$LINENO|"
set -x
echo step_one
echo step_two
XA=7
set +x
EOF
bash "$tmp/t4d.sh" >"$tmp/t4d.out" 2>"$tmp/t4d.err"
c5=no
eq_ok=yes
first_p=''
cnt5=0
while IFS= read -r ln; do
  p=${ln%%|*}
  if [ "$cnt5" = "0" ]; then
    first_p=$p
  else
    if [ "$p" != "$first_p" ]; then eq_ok=no; fi
  fi
  cnt5=$((cnt5 + 1))
done < "$tmp/t4d.err"
if [ "$cnt5" -ge 3 ] && [ "$eq_ok" = "yes" ] && [ "$first_p" -gt 0 ] 2>/dev/null; then c5=yes; fi

so_res=$(
  (
    during=no
    set -o xtrace
    case ":$SHELLOPTS:" in *:xtrace:*) during=yes ;; esac
    set +x
    after=no
    case ":$SHELLOPTS:" in *:xtrace:*) after=yes ;; esac
    printf '%s|%s\n' "$during" "$after"
  ) 2>"$tmp/so5.err"
)
c6=no
so_err_sz=$(wc -c < "$tmp/so5.err" | tr -d ' ')
if [ "$so_res" = "yes|no" ] && [ "$so_err_sz" -gt 0 ]; then c6=yes; fi

(
  exec 19>/dev/null
  BASH_XTRACEFD=19
  exec 19>&-
  set -x
  echo hi
  set +x
) >"$tmp/t6.out" 2>"$tmp/t6.err"
c7=no
t6_out=$(cat "$tmp/t6.out")
t6_plus_hi=$(grep -cx '+ echo hi' "$tmp/t6.err")
t6_err_sz=$(wc -c < "$tmp/t6.err" | tr -d ' ')
if [ "$t6_out" = "hi" ] && [ "$t6_plus_hi" = "1" ] && [ "$t6_err_sz" -gt 0 ]; then c7=yes; fi

(
  exec 19>/dev/null
  exec 19>&-
  BASH_XTRACEFD=19
  echo AFTER_BAD_ASSIGN
  printf 'FDVAL=%s\n' "${BASH_XTRACEFD-unset}"
) >"$tmp/t7.out" 2>"$tmp/t7.err"
c8=no
inv7=$(grep -ci 'invalid value' "$tmp/t7.err")
cont7=$(grep -c 'AFTER_BAD_ASSIGN' "$tmp/t7.out")
fd7=$(grep -cx 'FDVAL=19' "$tmp/t7.out")
if [ "$inv7" = "1" ] && [ "$cont7" = "1" ] && [ "$fd7" = "1" ]; then c8=yes; fi

(
  exec 19>"$tmp/t8_log.txt"
  BASH_XTRACEFD=19
  unset BASH_XTRACEFD
  set -x
  : MARK_RESTORE_STDERR
  set +x
  exec 19>&-
) >"$tmp/t8.out" 2>"$tmp/t8.err"
c9=no
r8=$(grep -c 'MARK_RESTORE_STDERR' "$tmp/t8.err")
t8_log_sz=$(wc -c < "$tmp/t8_log.txt" | tr -d ' ')
if [ "$r8" = "1" ] && [ "$t8_log_sz" = "0" ]; then c9=yes; fi

(
  set -e
  exec 19>/dev/null
  exec 19>&-
  BASH_XTRACEFD=19
  echo UNDER_SET_E_AFTER
) >"$tmp/t10.out" 2>"$tmp/t10.err"
rc10=$?
c10=no
m10=$(grep -c 'UNDER_SET_E_AFTER' "$tmp/t10.out")
inv10=$(grep -ci 'invalid value' "$tmp/t10.err")
if [ "$rc10" = "0" ] && [ "$m10" = "1" ] && [ "$inv10" = "1" ]; then c10=yes; fi

if [ "$c1" != "yes" ] || [ "$c2" != "yes" ] || [ "$c3" != "yes" ] || [ "$c4" != "yes" ] || [ "$c5" != "yes" ] || [ "$c6" != "yes" ] || [ "$c7" != "yes" ] || [ "$c8" != "yes" ] || [ "$c9" != "yes" ] || [ "$c10" != "yes" ]; then
  printf 'BASIC_FAIL flags=%s,%s,%s,%s,%s,%s,%s,%s,%s,%s\n' "$c1" "$c2" "$c3" "$c4" "$c5" "$c6" "$c7" "$c8" "$c9" "$c10" >&2
  exit 1
fi

printf '%s=true\n' \
  default_xtrace_uses_stderr_keeps_stdout_clean \
  xtracefd_19_routes_trace_to_fd_file \
  ps4_static_prefix_applied_to_all_lines \
  ps4_single_quote_lineno_strictly_increases \
  ps4_double_quote_lineno_stays_constant \
  shellopts_tracks_xtrace_state_in_subshell \
  closed_trace_fd_falls_back_to_stderr \
  invalid_closed_fd_assignment_continues \
  unset_xtracefd_restores_default_stderr \
  xtracefd_invalid_assign_under_errexit_continues
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_xtrace_uses_stderr_keeps_stdout_clean=true
xtracefd_19_routes_trace_to_fd_file=true
ps4_static_prefix_applied_to_all_lines=true
ps4_single_quote_lineno_strictly_increases=true
ps4_double_quote_lineno_stays_constant=true
shellopts_tracks_xtrace_state_in_subshell=true
closed_trace_fd_falls_back_to_stderr=true
invalid_closed_fd_assignment_continues=true
unset_xtracefd_restores_default_stderr=true
xtracefd_invalid_assign_under_errexit_continues=true
```

![Bash 跟踪输出进阶实测：BASH_XTRACEFD 分流与 PS4 前缀 终端实测输出截图](/images/bash-xtrace-fd-bash-xtracefd-ps4-prefix-output.png)

第一组两行断言解决「trace 到底写到哪条流」的根本问题：`default_xtrace_uses_stderr_keeps_stdout_clean=true` 在未设置 `BASH_XTRACEFD` 的干净状态下，于子 shell 里打开跟踪并输出一行业务标记再关跟踪，结果标准输出文件行数精确为 1 且整行精确等于业务标记，stderr 文件行数不少于 2。这说明默认 xtrace 完全走 stderr 通道，直接对脚本 stdout 接管道处理数据不会被加号开头的 trace 行污染。接着 `xtracefd_19_routes_trace_to_fd_file=true` 演示分流：先在子 shell 里用 `exec` 把 fd 19 打开指向临时日志文件，再给 `BASH_XTRACEFD` 赋整数值 19，随后在跟踪里跑一行标准输出命令和一个变量赋值；实测该子 shell 捕获到的 stderr 文件字节数精确为 0——原本该去 stderr 的 trace 一行都没漏过去；stdout 里业务标记仍精确出现 1 次；fd 19 对应的日志文件非空行数不少于 2，而且能找到变量赋值那条命令的 trace 内容。注意连变量赋值语句都会被跟踪打印，这也是后面理解 PS4 与切换 fd 行前缀的关键前提。这两项在 Bash 5.3.20 和 Git Bash 5.2.26 下结果完全一致。

第二组三行断言围绕 `PS4` 提示符的前缀替换与动态展开：`ps4_static_prefix_applied_to_all_lines=true` 在子 shell 里把 `PS4` 赋为静态字符串 XPFX 加尖括号再带空格，跟踪执行三条命令后，stderr 跟踪文件总行数精确为 3（两条业务命令加最后一条 set +x），其中以 XPFX 加尖括号开头的行数也精确等于 3，首行同样以该前缀开头，业务命令标记计数为 1。这里有个重要细节被行数 3 证实了：**set -x 开启跟踪的那一行自己不产生 trace 行**（跟踪是在该命令执行完后才生效的），而 **set +x 关闭跟踪的那一行自己会被跟踪**（打印 trace 后才关跟踪），连它用的都是刚设的新 PS4 前缀。另外两行验证动态行号：`ps4_single_quote_lineno_strictly_increases=true` 用单引号给 `PS4` 赋入字面美元符号 LINENO 加竖线分隔（赋值时保留未展开文本），跑一个小脚本后逐行解析分隔符前缀：总行数不少于 3、每行都含分隔符、切出的前缀全部纯数字，而且检查的是**所有相邻两行前缀数字严格递增**，不只是首尾增大；`ps4_double_quote_lineno_stays_constant=true` 换成双引号赋同一个表达式，由于双引号在赋值那一瞬就把变量展开成固定行号字符串，后续所有 trace 行的数字前缀全部相等。工程提醒：`PS4` 每次打 trace 都会重新展开，所以切勿在 `PS4` 里写带副作用的命令替换，否则每条被跟踪的命令都会额外触发一次命令替换执行。

第三组结果聚焦 `SHELLOPTS` 状态镜像与文件描述符失效时的容错表现：`shellopts_tracks_xtrace_state_in_subshell=true` 在重定向了 stderr 的子 shell 里先用长选项形式打开 xtrace，检查两端包上冒号的 `SHELLOPTS` 字符串是否匹配冒号分隔的 xtrace 项——开启期间结果为 yes，`set +x` 关闭后再查结果变为 no（两端包冒号是为了按完整选项名精确匹配，避免和别的选项名做子串误配）；同时该子 shell 重定向出来的 stderr 文件字节数大于 0，证明子 shell 开启跟踪期间产生的 trace 确实被关进了临时文件，主脚本 stderr 一点没被污染。`closed_trace_fd_falls_back_to_stderr=true` 测的是先把 fd 19 绑给 `BASH_XTRACEFD`、随后立刻用 `exec` 把 fd 19 关闭、再打开跟踪的场景：子 shell 没有崩溃中止，echo 命令照常向 stdout 输出 hi（读回内容精确为 hi），而且 stderr 里出现了精确整行 `+ echo hi`（整行匹配计数为 1）——证明当绑定的跟踪 fd 失效关闭时，Bash 会把后续跟踪**回退输出到默认 stderr fd 2** 而不是丢弃或退出。`invalid_closed_fd_assignment_continues=true` 则测另一种情况：先打开再关闭 fd 19（确保赋值时它已关闭），然后直接把 `BASH_XTRACEFD` 赋值为 19：stderr 文件里包含 invalid value 关键字的行数精确为 1（完整提示尾部为 invalid value for trace file descriptor），但子 shell 并未退出，紧接着的 echo 业务标记照样输出（计数为 1），而且随后打印变量值发现 `BASH_XTRACEFD` 里存的值确实还是 19。

最后一组两行断言澄清「取消变量」与「严格模式」两个容易想当然的点：`unset_xtracefd_restores_default_stderr=true` 设计了一个很严谨的实验——先把 fd 19 打开到日志文件并赋给 `BASH_XTRACEFD`，然后立即取消这个变量，接着保持 fd 19 依然处于打开状态的情况下开启跟踪跑标记命令再关跟踪，最后才关闭 fd 19。结果 stderr 文件里目标标记出现 1 次（trace 重新回到 stderr），而 fd 19 日志文件字节数精确为 0——证明取消变量后 Bash 内部记录跟踪目标的状态被彻底清回默认 fd 2，不会因为 fd 19 还开着就继续往那写。最后 `xtracefd_invalid_assign_under_errexit_continues=true` 测的是很多运维脚本默认开启的 `set -e` 严格模式：在开了 `set -e` 的子 shell 里执行刚才那个对已关闭 fd 的非法 `BASH_XTRACEFD` 赋值，子 shell 最终退出码精确为 0，非法赋值后面那一行 echo 命令依然执行并输出了标记（标记计数 1），stderr 里 invalid value 提示依然只有 1 条。这个实测结论在 Git Bash 5.2.26 与 Bash 5.3.20 上一致：这条提示走的是非致命警告/错误打印路径，不会触发 `set -e` 中止，所以脚本里判断 trace 分流有没有配好，不能靠退出码或 set -e 兜底，必须在配置前自己确认 fd 已正确打开。

## 常见报错与排查对照

下面这张排查表整理了在 Bash 与 Git Bash 里配置执行跟踪时最常见的七类反常现象，涵盖 trace 污染管道数据、行号前缀全部相同、主脚本 stderr 泄漏、误改只读选项变量、fd 关闭后 trace 改道以及非法赋值不中断脚本等问题，给出对应的修正操作。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 开了 set -x 后下游管道解析报错 | 误把 trace 导到 stdout 或 fd 1 与业务数据混流 | 跟踪保持走默认 stderr 或指向独立打开的 fd 19 文件 |
| 双引号赋值 PS4 后行号全部相同 | 双引号在赋值当行就把行号变量提前展开成固定数字 | 改用单引号包裹含美元符号行号变量的表达式保留字面引用 |
| 主脚本开启跟踪后 stderr 混入调试行 | 直接在主 shell 裸开 set -x 未把 stderr 重定向走 | 一律放进子 shell 执行并把子 shell stderr 重定向到文件 |
| 给 SHELLOPTS 赋值直接报只读错误 | SHELLOPTS 带只读属性只是选项状态的镜像输出 | 改用 set 加减 x 或 set 加减 o xtrace 切换跟踪开关 |
| 跟踪 fd 被关闭后 trace 跑到 stderr | BASH_XTRACEFD 目标 fd 失效时 Bash 容错回退默认流 | 保持 fd 在整个跟踪期间打开并在最后按序关闭 |
| 赋无效 fd 后期望脚本报错中止却继续 | 该赋值提示为非致命错误不触发退出也不触发 set -e | 配置前自行检查描述符可用性不要依赖退出码兜底 |
| 切换变量后变量值仍显示旧 fd 编号 | 关闭 fd 只让输出回退 stderr 不改变量字符串内容 | 判断真实去向看日志文件与 stderr 内容而非只看变量值 |

## 跟踪描述符继承切换与动态前缀深层机制

进阶脚本深入测试 xtrace 通道在复杂 shell 结构里的行为：把 `BASH_XTRACEFD` 故意指到 fd 1 看污染效果、赋非数字字符串看变量存储与回退、验证子 shell 对跟踪配置的继承与反向隔离、只读 `SHELLOPTS` 拒写，以及跟踪途中改换目标 fd、重开同号 fd 文件和按精确脚本行号核对 `PS4` 展开。

```bash
set +e
set +x
PS4='+ '
unset BASH_XTRACEFD 2>/dev/null

tmp=$(mktemp -d)
cleanup() {
  set +x
  unset BASH_XTRACEFD 2>/dev/null
  PS4='+ '
  exec 19>&- 2>/dev/null
  exec 20>&- 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

(
  BASH_XTRACEFD=1
  set -x
  echo STDOUT_BIZ
  set +x
) >"$tmp/a1.out" 2>"$tmp/a1.err"
c1=no
a1_err_sz=$(wc -c < "$tmp/a1.err" | tr -d ' ')
a1_tr_in_out=$(grep -c '^+ ' "$tmp/a1.out")
a1_biz=$(grep -cx 'STDOUT_BIZ' "$tmp/a1.out")
if [ "$a1_err_sz" = "0" ] && [ "$a1_tr_in_out" = "2" ] && [ "$a1_biz" = "1" ]; then c1=yes; fi

(
  BASH_XTRACEFD=abc
  printf 'AFTER_ABC=%s\n' "$BASH_XTRACEFD"
  set -x
  echo TRACE_AFTER_ABC
  set +x
) >"$tmp/a2.out" 2>"$tmp/a2.err"
c2=no
a2_inv=$(grep -ci 'invalid value' "$tmp/a2.err")
a2_var=$(grep -cx 'AFTER_ABC=abc' "$tmp/a2.out")
a2_plus=$(grep -c '^+ ' "$tmp/a2.err")
a2_biz=$(grep -cx 'TRACE_AFTER_ABC' "$tmp/a2.out")
if [ "$a2_inv" = "1" ] && [ "$a2_var" = "1" ] && [ "$a2_plus" = "2" ] && [ "$a2_biz" = "1" ]; then c2=yes; fi

(
  exec 19>"$tmp/adv_inherit.log"
  BASH_XTRACEFD=19
  ( set -x; printf 'IN_NESTED_SUB\n'; set +x ) >"$tmp/inner1.out" 2>"$tmp/inner1.err"
  ( set -x; printf 'IN_SECOND_SUB\n'; set +x ) >"$tmp/inner2.out" 2>"$tmp/inner2.err"
  unset BASH_XTRACEFD
  exec 19>&-
) >"$tmp/a3.out" 2>"$tmp/a3.err"
c3=no
a3_outer_err=$(wc -c < "$tmp/a3.err" | tr -d ' ')
a3_i1_err=$(wc -c < "$tmp/inner1.err" | tr -d ' ')
a3_i2_err=$(wc -c < "$tmp/inner2.err" | tr -d ' ')
a3_g1=$(grep -c 'IN_NESTED_SUB' "$tmp/adv_inherit.log")
a3_g2=$(grep -c 'IN_SECOND_SUB' "$tmp/adv_inherit.log")
if [ "$a3_outer_err" = "0" ] && [ "$a3_i1_err" = "0" ] && [ "$a3_i2_err" = "0" ] && [ "$a3_g1" = "1" ] && [ "$a3_g2" = "1" ]; then c3=yes; fi

(
  exec 19>"$tmp/sub_bx.log"
  PS4='SUB_P> '
  BASH_XTRACEFD=19
  set -x
  echo SUBCMD_MARK
  set +x
  unset BASH_XTRACEFD
  exec 19>&-
) >"$tmp/a4.out" 2>"$tmp/a4.err"
c4=no
a4_pfx_lines=$(grep -c '^SUB_P> ' "$tmp/sub_bx.log")
a4_tot=$(wc -l < "$tmp/sub_bx.log" | tr -d ' ')
a4_mark=$(grep -c 'SUBCMD_MARK' "$tmp/sub_bx.log")
a4_err_sz=$(wc -c < "$tmp/a4.err" | tr -d ' ')
a4_parent_unset=no
if [ -z "${BASH_XTRACEFD+x}" ]; then a4_parent_unset=yes; fi
if [ "$PS4" = "+ " ] && [ "$a4_parent_unset" = "yes" ] && [ "$a4_err_sz" = "0" ] && [ "$a4_pfx_lines" -ge 2 ] && [ "$a4_pfx_lines" = "$a4_tot" ] && [ "$a4_mark" -ge 1 ]; then c4=yes; fi

(
  SHELLOPTS=xtrace
  echo AFTER_SO_ASSIGN
) >"$tmp/a5.out" 2>"$tmp/a5.err"
rc5=$?
c5=no
a5_after=$(grep -c 'AFTER_SO_ASSIGN' "$tmp/a5.out")
a5_err_sz=$(wc -c < "$tmp/a5.err" | tr -d ' ')
so_decl=$(declare -p SHELLOPTS 2>/dev/null)
so_ro=no
case "$so_decl" in
  "declare -r "*) so_ro=yes ;;
esac
if [ "$rc5" -ne 0 ] && [ "$a5_after" = "0" ] && [ "$a5_err_sz" -gt 0 ] && [ "$so_ro" = "yes" ]; then c5=yes; fi

(
  DT_STAGE='alpha'
  PS4='[$DT_STAGE] '
  set -x
  echo STAGE_ONE
  DT_STAGE='beta'
  echo STAGE_TWO
  set +x
) >"$tmp/a6.out" 2>"$tmp/a6.err"
c6=no
a6_tot=$(wc -l < "$tmp/a6.err" | tr -d ' ')
a6_alpha=$(grep -c '^\[alpha\] ' "$tmp/a6.err")
a6_beta=$(grep -c '^\[beta\] ' "$tmp/a6.err")
a6_l2=$(sed -n '2p' "$tmp/a6.err")
a6_last=$(tail -n 1 "$tmp/a6.err")
if [ "$a6_tot" = "4" ] && [ "$a6_alpha" = "2" ] && [ "$a6_beta" = "2" ] && [ "$a6_l2" = '[alpha] DT_STAGE=beta' ] && [ "$a6_last" = '[beta] set +x' ]; then c6=yes; fi

(
  exec 19>"$tmp/t19a.log"
  exec 20>"$tmp/t20b.log"
  BASH_XTRACEFD=19
  set -x
  : TO_FILE_A
  BASH_XTRACEFD=20
  : TO_FILE_B
  set +x
  unset BASH_XTRACEFD
  exec 19>&-
  exec 20>&-
) >"$tmp/a7.out" 2>"$tmp/a7.err"
c7=no
a7_err_sz=$(wc -c < "$tmp/a7.err" | tr -d ' ')
a7_f19_A=$(grep -c 'TO_FILE_A' "$tmp/t19a.log")
a7_f20_B=$(grep -c 'TO_FILE_B' "$tmp/t20b.log")
a7_sw_old=$(grep -c 'BASH_XTRACEFD=20' "$tmp/t19a.log")
a7_sw_new=$(grep -c 'BASH_XTRACEFD=20' "$tmp/t20b.log")
if [ "$a7_err_sz" = "0" ] && [ "$a7_f19_A" = "1" ] && [ "$a7_f20_B" = "1" ] && [ "$a7_sw_old" = "1" ] && [ "$a7_sw_new" = "0" ]; then c7=yes; fi

(
  exec 19>"$tmp/f1.log"
  BASH_XTRACEFD=19
  set -x
  echo R1
  exec 19>"$tmp/f2.log"
  echo R2
  set +x
  unset BASH_XTRACEFD
  exec 19>&-
) >"$tmp/a8.out" 2>"$tmp/a8.err"
c8=no
a8_err_sz=$(wc -c < "$tmp/a8.err" | tr -d ' ')
a8_f1_R1=$(grep -c 'echo R1' "$tmp/f1.log")
a8_f2_R2=$(grep -c 'echo R2' "$tmp/f2.log")
a8_f1_R2=$(grep -c 'echo R2' "$tmp/f1.log")
if [ "$a8_err_sz" = "0" ] && [ "$a8_f1_R1" = "1" ] && [ "$a8_f2_R2" = "1" ] && [ "$a8_f1_R2" = "0" ]; then c8=yes; fi

cat > "$tmp/ln.sh" <<'EOF'
PS4='$LINENO:'
set -x
echo AT_LINE_3
echo AT_LINE_4
set +x
EOF
bash "$tmp/ln.sh" >"$tmp/ln.out" 2>"$tmp/ln.err"
c9=no
ln_tot=$(wc -l < "$tmp/ln.err" | tr -d ' ')
ln_l3=$(grep -cx '3:echo AT_LINE_3' "$tmp/ln.err")
ln_l4=$(grep -cx '4:echo AT_LINE_4' "$tmp/ln.err")
ln_l5=$(grep -cx '5:set +x' "$tmp/ln.err")
if [ "$ln_tot" = "3" ] && [ "$ln_l3" = "1" ] && [ "$ln_l4" = "1" ] && [ "$ln_l5" = "1" ]; then c9=yes; fi

c10=no
unset_line_in_main=no
PS4_clean=no
fd19_closed_clean=yes
if [ -z "${BASH_XTRACEFD+x}" ]; then unset_line_in_main=yes; fi
if [ "$PS4" = "+ " ]; then PS4_clean=yes; fi
if ( : >&19 ) 2>/dev/null; then fd19_closed_clean=no; fi
if [ "$unset_line_in_main" = "yes" ] && [ "$PS4_clean" = "yes" ] && [ "$fd19_closed_clean" = "yes" ]; then c10=yes; fi

if [ "$c1" != "yes" ] || [ "$c2" != "yes" ] || [ "$c3" != "yes" ] || [ "$c4" != "yes" ] || [ "$c5" != "yes" ] || [ "$c6" != "yes" ] || [ "$c7" != "yes" ] || [ "$c8" != "yes" ] || [ "$c9" != "yes" ] || [ "$c10" != "yes" ]; then
  printf 'ADV_FAIL flags=%s,%s,%s,%s,%s,%s,%s,%s,%s,%s\n' "$c1" "$c2" "$c3" "$c4" "$c5" "$c6" "$c7" "$c8" "$c9" "$c10" >&2
  exit 1
fi

printf '%s=true\n' \
  adv_xtracefd_equals_one_pollutes_stdout \
  adv_xtracefd_nonnumeric_value_warns_and_falls_back \
  adv_xtracefd_inherited_by_nested_subshells \
  adv_subshell_scope_isolates_ps4_and_xtracefd \
  adv_shellopts_is_readonly_assignment_rejected \
  adv_ps4_variable_reference_reevaluated_per_line \
  adv_switch_xtracefd_mid_trace_goes_to_new_fd \
  adv_reopen_trace_fd_number_redirects_to_new_file \
  adv_ps4_lineno_matches_exact_script_lines \
  adv_final_shell_options_and_fds_clean
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_xtracefd_equals_one_pollutes_stdout=true
adv_xtracefd_nonnumeric_value_warns_and_falls_back=true
adv_xtracefd_inherited_by_nested_subshells=true
adv_subshell_scope_isolates_ps4_and_xtracefd=true
adv_shellopts_is_readonly_assignment_rejected=true
adv_ps4_variable_reference_reevaluated_per_line=true
adv_switch_xtracefd_mid_trace_goes_to_new_fd=true
adv_reopen_trace_fd_number_redirects_to_new_file=true
adv_ps4_lineno_matches_exact_script_lines=true
adv_final_shell_options_and_fds_clean=true
```

第一组结果把两类错误用法的后果量化出来，比单纯口头告诫有力得多。先看 `adv_xtracefd_equals_one_pollutes_stdout=true`：在子 shell 里把 `BASH_XTRACEFD` 设为 1（标准输出描述符）再开启跟踪跑一条 echo 业务命令，结果 stderr 文件字节数为 0，stdout 里以加号空格开头的 trace 行精确为 2 行（分别是 echo 业务命令本身和最后的 set +x），同时业务行 `STDOUT_BIZ` 在 stdout 里恰好出现 1 次。这说明当跟踪 fd 指向 stdout 时，业务输出和调试 trace 完全混在同一个流里——如果下游程序在按行解析 stdout，这两行 trace 就是致命脏数据。再看 `adv_xtracefd_nonnumeric_value_warns_and_falls_back=true`：直接给 `BASH_XTRACEFD` 赋非数字字符串 abc，随后打印变量值发现它原样保存成了字符串 abc（输出里整行确认该值精确为 abc），赋值时 stderr 多出 1 行包含 invalid value 的错误提示；接着开启跟踪后，业务 echo 的原文输出依然进入 stdout（整行匹配 1 次），而 stderr 里出现了精确 2 行以加号开头的 trace（echo 和 set +x 两条）——也就是说变量值本身并不做强类型整数约束，存什么字符串都可以写进去，但在启用跟踪写输出时 Bash 发现它不是有效打开的 fd，就一边给出非法值提示、一边把 trace 回退到 stderr 继续跑。

第二组结果解释跟踪配置在父子与子 shell 之间的传播方向，对把跟踪封装成函数或代码块的场景非常关键：`adv_xtracefd_inherited_by_nested_subshells=true` 在外层子 shell 里打开 fd 19 指向汇总日志并把 `BASH_XTRACEFD` 设为 19，随后在外层子 shell 内部再连续开两个嵌套内层子 shell 各自开启 `set -x` 打印不同标记。实测两个内层子 shell 捕获到的 stderr 文件字节数全为 0，外层子 shell 自身的 stderr 也是 0 字节，而外层 fd 19 指向的那份汇总日志里两个不同标记各精确出现 1 次。这证明子 shell（fork 出来的子环境）会**继承**父 shell 里的 `BASH_XTRACEFD` 变量值和已经打开的文件描述符——你可以在最外层开一次跟踪 fd，让所有内层子 shell 的 trace 自动汇聚到同一个文件里，无需层层重新配置。反向再看 `adv_subshell_scope_isolates_ps4_and_xtracefd=true`：在主 shell 保持 `PS4` 为默认加号空格、`BASH_XTRACEFD` 未设置的条件下，让一个子 shell 内部改自己的 `PS4` 为 SUB_P 加尖括号前缀并设置自己的 fd 19 跟踪；子 shell 退出后，主 shell 的 `PS4` 依然是默认的加号空格，主 shell 的 `BASH_XTRACEFD` 依然处于未设置状态，而子 shell 写进 fd 19 日志的跟踪行不少于 2 行且每一行都带它自己的新前缀，子 shell stderr 字节数为 0。一正一反合起来就是完整的 shell 作用域规则：向子进程继承是单向的，子 shell 内部改动不会逆流回父 shell——这正好支持把临时跟踪安全地封装进子 shell 里而不打扰外层环境。

第三组结果验证只读状态变量与 `PS4` 逐行重算的精确时机：`adv_shellopts_is_readonly_assignment_rejected=true` 先用 `declare -p` 查看 `SHELLOPTS` 的属性声明，确认声明前缀带只读标记（只读属性位），随后在子 shell 里尝试给 `SHELLOPTS` 赋值来打开跟踪：子 shell 退出码非 0，紧跟在赋值语句后面的 echo 标记**一次都没有执行**（输出文件计数为 0），stderr 文件非空。这和前面 `BASH_XTRACEFD` 赋非法值「打印提示但继续往下跑」形成鲜明对比——只读变量赋值失败会终止当前非交互子 shell，所以永远不要把 `SHELLOPTS` 当成开关入口，它只负责告诉你当前状态，改状态要用 `set -o xtrace` 或 `set +x`。接着 `adv_ps4_variable_reference_reevaluated_per_line=true` 用普通变量引用测试 `PS4` 的重算时机：把 `PS4` 设为单引号的方括号包裹美元符号 DT_STAGE 模板，先把阶段变量设为 alpha 开跟踪，跑一条命令后把阶段变量改成 beta 再跑一条命令再关跟踪。跟踪文件精确只有 4 行（set -x 行自身不占行）：alpha 前缀 2 行、beta 前缀 2 行，第 2 行精确是「[alpha] DT_STAGE=beta」，最后一行精确是「[beta] set +x」。第 2 行那个赋值语句明明把变量改成了 beta，为什么它的 trace 前缀还是旧的 alpha？因为 Bash 是在**命令执行之前**打印该命令的 trace 行的，打印那一刻变量值还是旧值，赋值生效后下一条命令才读到新前缀！

最后一组四个结果把「何时换目标」的时机问题推到底，并验证最终环境完全还原：`adv_switch_xtracefd_mid_trace_goes_to_new_fd=true` 同时打开 fd 19 和 fd 20 分别指向两个日志文件，先绑 19 开跟踪执行标记 A，再在**保持跟踪开启不关闭**的状态下直接把 `BASH_XTRACEFD` 改成 20 并执行标记 B。结果 stderr 0 字节，标记 A 在 19 号文件里计数 1，标记 B 在 20 号文件里计数 1；而中间那条「把变量从 19 改成 20」的赋值命令自身的 trace 行落在了**旧的 19 号文件**里（旧文件里该行计数 1，新 20 号文件里该行计数 0）——原因和上面的变量赋值前缀一模一样：赋值命令执行前就先输出了 trace，所以它记录的还是切换前的旧 fd。`adv_reopen_trace_fd_number_redirects_to_new_file=true` 证明 Bash 每次写 trace 都是按 fd 编号查找当前打开的文件描述：`BASH_XTRACEFD` 保持绑在 fd 19 不动，跟踪中执行 `exec` 把 fd 19 重新指向第二个新文件后，第一条命令 `echo R1` 的 trace 留在第一个文件（计数 1），第二条命令 `echo R2` 的 trace 进了第二个文件（计数 1）且第一个文件里 R2 计数为 0，stderr 保持 0 字节。`adv_ps4_lineno_matches_exact_script_lines=true` 用一个五行小脚本把行号钉到绝对精确：第 1 行设 `PS4` 为行号引用加冒号，第 2 行 set -x，第 3、4 行分别 echo 两个固定标记，第 5 行 set +x——生成的跟踪文件总行数精确为 3，整行精确匹配「3:echo AT_LINE_3」「4:echo AT_LINE_4」「5:set +x」各出现 1 次，既证明行号前缀就是源码文件里的真实行号，也再次坐实第 2 行的 set -x 自身不产 trace。最后 `adv_final_shell_options_and_fds_clean=true` 确认主 shell 的 `BASH_XTRACEFD` 未被设置、`PS4` 已恢复默认加号空格、fd 19 已处于关闭状态（在屏蔽 stderr 的子 shell 里尝试向 fd 19 写入按预期失败），全部清理到位后脚本显式以退出码 0 结束。

## 注意事项与适用边界

- `BASH_XTRACEFD` 请指向专门打开的独立文件描述符（如 fd 19）；指向 fd 1 会把跟踪行直接混进 stdout 污染业务数据流。
- 动态行号提示符里的行号变量引用必须用单引号赋值保留字面文本；`PS4` 内避免放有副作用的命令替换以免每条命令额外执行。
- 收尾按先 `set +x`、再 `unset BASH_XTRACEFD`、最后关闭文件描述符的顺序操作，并配 `trap` 兜底防止异常退出遗留打开 fd。
- 给 `BASH_XTRACEFD` 赋无效 fd 或非法字符串只产生提示并回退 stderr（`set -e` 下也不中止），不要靠退出码判断跟踪是否落盘成功。

