---
title: ulimit 软硬限制与子 shell 隔离：Windows 生效矩阵实测
slug: bash-ulimit-soft-hard-resource-limits-subshell
summary: 实测 Bash ulimit 软硬限制、子 shell 隔离继承与 Windows 下各旋钮真实生效边界。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-12'
publishedAt: '2026-08-12'
tags:
- bash
- ulimit
- shell
- limits
- windows
---

本篇在本机两套 Bash（PATH 中的 Bash 5.3.20 与 Git Bash 5.2.26）上实测内建命令 ulimit 的软限制与硬限制读写、子 shell 隔离与子进程继承，以及六个常用资源旋钮在 Windows 下的真实生效情况。

把 Linux 服务器上的调优脚本原样搬到 Windows 的 Git Bash、MSYS 或 Cygwin 环境时，ulimit 最容易给人虚假安全感。在 Linux 上提高打开文件数上限的标配命令 ulimit -n 65535 深入人心，于是很多跨平台脚本里也照写 ulimit 设置，只看退出码为 0、终端没报错就以为上限调好了。本机实测却给出相反答案：这两套 Windows Bash 下 -n 属于返回成功却静默不生效的空操作。与此同时 -c 与 -s 能真实生效读回，-f、-t、-u 改软限制又直接以退出码 1 报错失败。三种行为并存，靠单一经验推断必然踩坑。

另一个常见误解是把软限制（soft limit）与硬限制（hard limit）当成同一个开关的两种显示。软限制是当前进程实际受到约束的阈值，硬限制是软限制允许调整到的上限天花板；用 -S 改软限制不会碰硬限制那一栏，而不加 -S 或 -H 时 ulimit 默认操作和显示的都是软限制。裸写 ulimit 不带选项查的也不是全部资源列表，而只是文件大小这一项软限制。再加上子 shell 的进程边界和 fork/exec 继承规则，包装脚本里多一对括号或少一对括号，结果可能是只保护了内层任务，也可能把修改泄漏给外层后续步骤。

本篇所有测试严格遵守安全底线：一切会修改限制的 ulimit 都放在子 shell 括号内或独立子脚本里执行，绝不写入硬限制数值、绝不跑任何真实内存耗尽、CPU 死循环或进程炸弹负载，被测命令的 stdout 与 stderr 全部重定向进临时文件读取比对。runner 的 basic、adv 与正文 coreCode 都在 Bash 5.3.20 与 Git Bash 5.2.26 双端连续多轮实测，退出码为 0、外层 stderr 严格为空且跨端输出逐字节一致。

## 操作与核心参数

核心代码演示生产包装脚本的安全限资源模型：在 mktemp -d 临时目录里工作并用 trap 在 EXIT 时清理，先把外层 shell 的文件数与 core 软限制记到变量里，随后把四组测试分别放进 `( ... )` 子 shell 中执行并把被测命令 stderr 重定向到临时文件。四组分别验证 core 软限制设 1024 与 0 的读回及子 shell 隔离、栈软限制设安全值 4096 KB 的读回、-n 设 512 返回 0 但读回未变的静默空操作，以及子 shell 里派生的新子 Bash 进程通过继承读到软 core 0。

每组条件全部满足才把对应布尔变量置为 true，结尾先检查四个布尔全为 true 且外层 shell 的限制与初始值完全一致，再一次性打印五行固定英文结果标签。全程不修改任何硬限制、不运行任何资源消耗负载，因此在 Bash 5.3.20 与 Git Bash 5.2.26 上都能得到相同输出。

```bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir"; rm -rf "$tmp"' EXIT
cd "$tmp" || exit 1
outer_sn="$(ulimit -Sn)"
outer_sc="$(ulimit -Sc)"
ok_core=false
(
  ulimit -Sc 1024 >/dev/null 2>e1
  r1=$?
  a1="$(ulimit -Sc)"
  ulimit -Sc 0 >/dev/null 2>e2
  r2=$?
  a2="$(ulimit -Sc)"
  [[ "$r1" -eq 0 && "$r2" -eq 0 && "$a1" == 1024 && "$a2" == 0 && ! -s e1 && ! -s e2 ]]
) && ok_core=true
ok_stack=false
(
  ulimit -Ss 4096 >/dev/null 2>es
  r=$?
  [[ "$r" -eq 0 && "$(ulimit -Ss)" == 4096 && ! -s es ]]
) && ok_stack=true
ok_noop=false
(
  b4="$(ulimit -Sn)"
  ulimit -Sn 512 >on 2>en
  r=$?
  af="$(ulimit -Sn)"
  [[ "$r" -eq 0 && "$af" == "$b4" && ! -s en ]]
) && ok_noop=true
ok_inherit=false
(
  printf "ulimit -Sc\n" > child.sh
  ulimit -Sc 0 >/dev/null 2>ei
  "$BASH" child.sh >oc 2>ec
  r=$?
  [[ "$r" -eq 0 && "$(<oc)" == 0 && ! -s ec && "$(ulimit -Sc)" == 0 ]]
) && ok_inherit=true
for v in "$ok_core" "$ok_stack" "$ok_noop" "$ok_inherit"; do
  [[ "$v" == true ]] || exit 1
done
[[ "$(ulimit -Sn)" == "$outer_sn" && "$(ulimit -Sc)" == "$outer_sc" ]] || exit 1
printf 'core_soft_set_isolated_ok\nstack_soft_4096_ok\nnofile_noop_readback_ok\nchild_bash_inherits_soft_ok\nouter_limits_untouched_ok\n'
```

| 本机 Windows Bash 实测结果 | 含义与默认口径 | 本机 Windows Bash 实测结果 |
|---|---|---|
| `-S` 与 `-H` 软/硬标志 | -S 指定软限制、-H 指定硬限制；都不写默认按软限制处理 | ulimit -S -c 0 分离写法与 ulimit -Sc 0 连写等效（均 rc 0 读回 0）；只读 -H 查询安全，切勿对 -H 写入新值 |
| 裸 `ulimit` 与 `-a` | 裸 ulimit 默认查文件大小软限制；-a 列全部限制项 | 裸 ulimit 输出与 ulimit -f 完全相等；ulimit -a 与 ulimit -Sa 逐字节相同，本机均为固定 9 行 |
| `-Sa` 与 `-Ha` 对照 | -Sa 列出软限制清单，-Ha 列出硬限制清单 | 子 shell 内设 ulimit -Sc 0 后，-Sa 的 core file size 行末数值为 0，-Ha 对应行末数值为 unlimited |
| `ulimit -c` 核心转储大小 | 单位 blocks，用 -Sc 查询、-Sc 加数值设置软值 | A 类真实生效：子 shell 内设 1024 读回 1024、设 0 读回 0，rc 均为 0 且 stderr 为空 |
| `ulimit -s` 栈大小软限制 | 单位 KB（千字节），用 -Ss 查询与设置软值 | A 类真实生效：子 shell 内设 4096 后读回精确为 4096，rc 为 0 且 stderr 为空 |
| `ulimit -n` 打开文件数软限制 | 用 -Sn 查询与设置软值；Linux 上常用于调大 fd 上限 | B 类静默空操作：设 512 或 unlimited 均 rc 0 且 stderr 为空，但读回值完全不变，必须读回验证才能识别 |
| `-f`、`-t`、`-u` 软限制设置 | 分别对应文件大小、CPU 秒数、最大用户进程数 | C 类失败：设 1024、30、200 均 rc 1 且原值不变，stderr 含 cannot modify limit |

## 给不可信子任务写跨平台资源包装器

你在维护一个 CI 任务包装脚本，需要对用户提交的构建或测试子任务施加资源限制：禁止生成超大 core 文件、限制栈规模，同时不改变 CI 外层代理进程自身的限制。典型做法是写子 shell 包装（括号内设好 ulimit 再 exec 目标任务）——子 shell 里把软 core 设好后，exec 的目标程序及后续派生子进程都会继承这套 OS 进程限制，而子 shell 退出后外层限制仍是原值。本 runner 的继承测试正是该模型的最小验证：子 shell 内把软 core 改成 1024 或 0 后运行 `$BASH` 子脚本，子 Bash 读到的软 core 与内层设置值完全一致。

但如果包装脚本还要跨平台跑到 Windows 开发机或 CI 节点，直接照搬 Linux 的 ulimit 清单就会出问题：加 ulimit 设置 `-n` 想防 Too many open files，在 Windows Bash 里返回 rc 0、stderr 空，实际值纹丝不动；加 `-f` 或 `-t` 想限产物大小与 CPU 时间，又直接返回 rc 1 并可能触发外层 `set -e` 让整个包装器中途退出——留下「以为限住了其实没限住」和「任务没跑先失败」两类故障。

稳妥的跨平台包装器分三步。第一，能力探测与设置都放在子 shell 里，优先用读回验证：设完读 `$(ulimit -Sc)` 确认真等于目标值；对 `-n` 这类已知静默空操作的旋钮，设后读回比对目标值，不符就明确记录「当前平台不支持调整 open files 软限制」并按业务约定降级或告警，绝不只看 `$?` 为 0 就写成功日志。第二，对允许特定平台失败的命令用条件判断保护（if 分支里调并给 stderr 重定向），比裸写 `|| true` 更明确——`|| true` 只能防 `set -e` 中止，不能让限制真正生效。第三，查询读回用内建命令配合临时文件完成，临时目录用 `mktemp -d` 并挂 trap 清理，绝不在包装器里写入 `-H` 硬限制。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir"; rm -rf "$tmp"' EXIT
cd "$tmp" || exit 1

outer_sn="$(ulimit -Sn)"
outer_sc="$(ulimit -Sc)"
outer_hc="$(ulimit -Hc)"
outer_hn="$(ulimit -Hn)"

if (
  before_h="$(ulimit -Hc)"
  ulimit -Sc 1024 >/dev/null 2>e_c1
  r1=$?
  ulimit -Sc 0 >/dev/null 2>e_c2
  r2=$?
  s_now="$(ulimit -Sc)"
  h_now="$(ulimit -Hc)"
  [[ "$r1" -eq 0 && "$r2" -eq 0 && "$s_now" == 0 && "$h_now" == "$before_h" && ! -s e_c1 && ! -s e_c2 ]]
); then b1=true; else b1=false; fi

before_c="$(ulimit -Sc)"
before_s="$(ulimit -Ss)"
(
  ulimit -Sc 1024 >/dev/null 2>e_sub1
  r1=$?
  ulimit -Ss 4096 >/dev/null 2>e_sub2
  r2=$?
  [[ "$r1" -eq 0 && "$r2" -eq 0 && "$(ulimit -Sc)" == 1024 && "$(ulimit -Ss)" == 4096 && ! -s e_sub1 && ! -s e_sub2 ]]
)
rc_sub=$?
if [[ "$rc_sub" -eq 0 && "$(ulimit -Sc)" == "$before_c" && "$(ulimit -Ss)" == "$before_s" ]]; then b2=true; else b2=false; fi

if (
  ulimit -S -c 0 >/dev/null 2>e_sp
  r1=$?
  s1="$(ulimit -Sc)"
  ulimit -Sc 0 >/dev/null 2>e_co
  r2=$?
  s2="$(ulimit -Sc)"
  [[ "$r1" -eq 0 && "$r2" -eq 0 && "$s1" == 0 && "$s2" == 0 && ! -s e_sp && ! -s e_co ]]
); then b3=true; else b3=false; fi

ulimit >bare_o 2>bare_e
rc_bare=$?
ulimit -f >f_o 2>f_e
rc_f=$?
if [[ "$rc_bare" -eq 0 && "$rc_f" -eq 0 && -s bare_o && "$(<bare_o)" == "$(<f_o)" && ! -s bare_e && ! -s f_e ]]; then b4=true; else b4=false; fi

ulimit -a >u_a 2>e_ua
rc_ua=$?
ulimit -Sa >u_sa 2>e_usa
rc_usa=$?
mapfile -t uarr < u_a
if [[ "$rc_ua" -eq 0 && "$rc_usa" -eq 0 && "${#uarr[@]}" -eq 9 && "$(<u_a)" == "$(<u_sa)" && ! -s e_ua && ! -s e_usa ]]; then b5=true; else b5=false; fi

if (
  ulimit -Sc 0 >/dev/null 2>e_sh
  rc_c=$?
  ulimit -Sa >sa.txt 2>e_sa
  ulimit -Ha >ha.txt 2>e_ha
  s_line=""
  h_line=""
  while IFS= read -r ln; do
    [[ "$ln" == *'core file size'* ]] && s_line="$ln"
  done < sa.txt
  while IFS= read -r ln; do
    [[ "$ln" == *'core file size'* ]] && h_line="$ln"
  done < ha.txt
  s_tail="${s_line##* }"
  h_tail="${h_line##* }"
  [[ "$rc_c" -eq 0 && "$s_tail" == 0 && "$h_tail" == unlimited && "$s_line" != "$h_line" && ! -s e_sh && ! -s e_sa && ! -s e_ha ]]
); then b6=true; else b6=false; fi

if (
  printf 'ulimit -Sc\n' > child_c.sh
  ulimit -Sc 1024 >/dev/null 2>e_in1
  r1=$?
  p1="$(ulimit -Sc)"
  "$BASH" child_c.sh >ch_o1 2>ch_e1
  c_rc1=$?
  ch1="$(<ch_o1)"
  ulimit -Sc 0 >/dev/null 2>e_in2
  r2=$?
  p2="$(ulimit -Sc)"
  "$BASH" child_c.sh >ch_o2 2>ch_e2
  c_rc2=$?
  ch2="$(<ch_o2)"
  [[ "$r1" -eq 0 && "$r2" -eq 0 && "$c_rc1" -eq 0 && "$c_rc2" -eq 0 && "$p1" == 1024 && "$ch1" == "$p1" && "$p2" == 0 && "$ch2" == "$p2" && ! -s ch_e1 && ! -s ch_e2 ]]
); then b7=true; else b7=false; fi

ulimit -n -c >m_out 2>m_err
rc_m=$?
mapfile -t marr < m_out
if [[ "$rc_m" -eq 0 && "${#marr[@]}" -eq 2 && "${marr[0]}" == open\ files* && "${marr[1]}" == core\ file\ size* && ! -s m_err ]]; then b8=true; else b8=false; fi

if (
  ulimit -Sc 1024 >/dev/null 2>e_k1
  r1=$?
  v1="$(ulimit -Sc)"
  ulimit -Sc 0 >/dev/null 2>e_k2
  r2=$?
  v2="$(ulimit -Sc)"
  [[ "$r1" -eq 0 && "$r2" -eq 0 && "$v1" == 1024 && "$v2" == 0 && ! -s e_k1 && ! -s e_k2 ]]
); then b9=true; else b9=false; fi

if (
  ulimit -Ss 4096 >/dev/null 2>e_ss
  r1=$?
  v1="$(ulimit -Ss)"
  [[ "$r1" -eq 0 && "$v1" == 4096 && ! -s e_ss ]]
); then stack_ok=true; else stack_ok=false; fi
if [[ "$stack_ok" == true && "$(ulimit -Sn)" == "$outer_sn" && "$(ulimit -Sc)" == "$outer_sc" && "$(ulimit -Hc)" == "$outer_hc" && "$(ulimit -Hn)" == "$outer_hn" ]]; then b10=true; else b10=false; fi

names=(soft_only_keeps_hard_ok subshell_isolation_parent_ok split_dash_s_equivalent_ok bare_ulimit_is_dash_f_ok dash_a_defaults_soft_9_ok sa_ha_core_lines_differ_ok child_bash_inherits_soft_ok multi_query_two_lines_ok core_knob_readback_ok stack_knob_and_outer_clean_ok)
vals=("$b1" "$b2" "$b3" "$b4" "$b5" "$b6" "$b7" "$b8" "$b9" "$b10")
for i in 0 1 2 3 4 5 6 7 8 9; do
  if [[ "${vals[$i]}" != true ]]; then
    printf 'CHECK_FAILED %s\n' "${names[$i]}" >&2
    exit 1
  fi
done
for n in "${names[@]}"; do
  printf '%s=true\n' "$n"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
soft_only_keeps_hard_ok=true
subshell_isolation_parent_ok=true
split_dash_s_equivalent_ok=true
bare_ulimit_is_dash_f_ok=true
dash_a_defaults_soft_9_ok=true
sa_ha_core_lines_differ_ok=true
child_bash_inherits_soft_ok=true
multi_query_two_lines_ok=true
core_knob_readback_ok=true
stack_knob_and_outer_clean_ok=true
```

![ulimit 软硬限制与子 shell 隔离：Windows 生效矩阵实测 终端实测输出截图](/images/bash-ulimit-soft-hard-resource-limits-subshell-output.png)

前两行验证软限制独立性、子 shell 隔离与硬限制不受写入影响。`soft_only_keeps_hard_ok=true` 在独立子 shell 里先读硬 core 值，依次执行 `ulimit -Sc 1024` 和 `ulimit -Sc 0`，两个返回码都为 0、stderr 临时文件均为空，读回软值精确等于 0，而 `ulimit -Hc` 硬值仍等于进入子 shell 前的硬值（本机为 unlimited）——软限制与硬限制是两个独立存储的槽位，带 `-S` 的设置只写软槽位。`subshell_isolation_parent_ok=true` 把外层初始软 core 与软栈值先记下来，在子 shell 内把软 core 改成 1024、软栈改成 4096（内层读回确认精确为 1024 与 4096 且 rc 全 0、stderr 空），子 shell 结束后外层再读这两个软值仍与初始记录完全相等。注意这里特意在子 shell 内设成与初值不同的数值（Bash 5.3.20 初始软 core 是 0 而 Git Bash 5.2.26 初始软 core 是 unlimited，初值本身两端不同），内层读回确实改变、外层完全不变，才构成对子 shell 进程边界真正有力的证明。

接下来三行澄清查询命令的默认口径与输出结构。`split_dash_s_equivalent_ok=true` 在同一子 shell 先后跑 `ulimit -S -c 0`（选项字母分开写）与 `ulimit -Sc 0`（合并短选项），两次返回码都为 0、stderr 为空且 `ulimit -Sc` 都读回 0，符合 Bash getopts 风格短选项组合规则。`bare_ulimit_is_dash_f_ok=true` 用输出文件内容直接比对证明不带任何选项的裸 `ulimit` 与 `ulimit -f` 标准输出逐字节相同且非空（返回码均 0、stderr 均空）——所以脚本里随手敲无参 ulimit 看到的不是资源总表，而只是文件大小这一项限制值，想拿全部列表必须加 `-a`。`dash_a_defaults_soft_9_ok=true` 进一步确认默认 `ulimit -a` 与 `ulimit -Sa` 的文件内容完全相等（rc 均为 0、stderr 均空），并用内建 mapfile 读入行数组验证元素个数精确为 9（本机两套 Windows Bash 的 ulimit -a 都固定 9 行：core、data seg、file size、open files、pipe size、stack、cpu time、max user processes、virtual memory 九项）——不带 `-S` 或 `-H` 时 `-a` 默认打印的就是软限制列表。

`sa_ha_core_lines_differ_ok=true` 把同一资源在软列表与硬列表中的差异并排展示：在子 shell 里先把软 core 设为 0，再分别从 `ulimit -Sa` 与 `ulimit -Ha` 的重定向文件里用内建 while read 循环挑出含 `core file size` 字样的那一行，取行末最后一个空格后的字段，软行尾值精确是 `'0'`、硬行尾值精确是 `'unlimited'`，两行字符串本身不相等（软行括号里标的是 `blocks, -c`，硬行该项显示不同列格式）。这组对照让 `-S` 与 `-H` 的分工一目了然：读硬上限用 `ulimit -Ha` 或单项 `ulimit -Hc`，读当前生效阈值用 `ulimit -Sa` 或 `ulimit -Sc`。`multi_query_two_lines_ok=true` 验证一次传多个查询选项 `ulimit -n -c`：返回码为 0、stderr 文件为空，输出文件经 mapfile 切分恰好 2 行，且第 0 行以 `open files` 开头、第 1 行以 `core file size` 开头——同时查询多项关心的资源不需要写多次 ulimit，按给定选项顺序各占一行输出，写脚本解析时按行首资源名匹配最稳。

最后三行验证真实生效类旋钮、派生继承与外层零污染收尾。`core_knob_readback_ok=true` 在独立子 shell 里先 `ulimit -Sc 1024` 读回精确为 1024，再 `ulimit -Sc 0` 读回精确为 0，两次 rc 均为 0 且 stderr 为空——core 大小属于本篇能力矩阵里的 A 类（真实生效并立即可读回）。`child_bash_inherits_soft_ok=true` 把继承链做实：在子 shell 内写入只含一行 ulimit 查询的子脚本，先把软 core 设为 1024 并运行 `"$BASH"` 执行该子脚本（不是裸 `-c` 多行串），子 Bash 退出码 0、stderr 空且读回值精确为 1024；再把软 core 改为 0 重跑一次，子 Bash 读回值变为 0——内层父进程的每次修改都通过 fork/exec 原样传给了新派生的子 Bash。原理是 ulimit 修改的是进程级 OS 资源限制属性，POSIX 派生规则让子进程继承创建时刻父进程的限制值，这正是包装器「内层设限制再 exec 任务、外层不受影响」模型的机制基础。`stack_knob_and_outer_clean_ok=true` 验证第二个 A 类旋钮：子 shell 内 `ulimit -Ss 4096` 返回 0、stderr 空且 `ulimit -Ss` 读回精确为 `'4096'`（单位 KB，安全温和值，不做内存压测）；同时在外层检查 `ulimit -Sn`、`ulimit -Sc`、`ulimit -Hc`、`ulimit -Hn` 四项在跑完前面全部子 shell 测试后仍严格等于脚本开头记录的快照——整套 runner 没有向外层 shell 泄漏任何资源限制修改，之后 `trap` 清理临时目录恢复工作目录。

## 常见报错与排查对照

下表汇总了在 Windows 两套 Bash 与跨平台 CI 脚本里使用 ulimit 时最常见的假成功、退出码误读、set -e 中止和参数错误现象，按现象与错误文本给出可落地的排查处理办法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ulimit -n 512 返回 0 但限制没变大 | -n 在 Windows 两套 Bash 下是静默空操作，rc 0 且 stderr 为空但值未变 | 设置后立即执行 `ulimit -Sn` 读回比对目标值；不支持时输出告警并按业务降级，别信 `$?` |
| ulimit -f 1024 导致 CI 脚本直接退出 | 该命令在本平台返回 rc 1，外层若开启 set -e 会在失败行中止后续命令 | 包装器放子 shell 运行；外层用 if 条件判断保护失败分支，并做设置后读回验证 |
| 把 ulimit -n abc 当成系统错误 | 传入非数字参数时返回码是 1 且 stderr 含 `ulimit: abc: invalid number` | 核对参数是否为十进制数字或 unlimited；自动化匹配 stderr 用子串 `invalid number` |
| `ulimit -Z` 退出码与数值错误不同 | ulimit -Z 返回码是 2 而非 1，表示选项语法或用法错误并附 usage | 分别监控 rc 1（数值/修改失败）与 rc 2（用法错误）；按当前构建 usage 核对支持的字母 |
| `ulimit -Sn` 超硬上限被拒绝 | ulimit -Sn 设成硬 open files 加 100 返回 rc 1，软值未变，含 cannot modify limit | 先读 `ulimit -Hn` 确认硬上限范围；跨平台匹配 `cannot modify limit` 而非只匹配英文特定短语 |
| 把裸 ulimit 输出当成全部限制表 | 不带选项的 ulimit 默认只等价于 ulimit -f 输出单行文件大小值 | 查全部列表用 `ulimit -a`（软）或 `ulimit -Ha`（硬），解析单项优先用对应单选项 |
| 测试脚本把外层 shell 限制改小 | 在顶层 shell 直接执行 ulimit 修改会让后续同 shell 命令继承新限制 | 所有修改放进 `( ... )` 子 shell 或独立子脚本，跑完比对父 shell 限制快照不变 |

## 假成功矩阵与退出码分层对照实验

进阶脚本把重点放在 Windows Bash 特有的「B 类静默空操作」与「C 类明确失败」两类陷阱上：逐一实测 -n 设 512 与 unlimited 的假成功，核对 -f、-t、-u 失败时的 rc 1、原值保持和具体资源错误后缀，再把非法数值 rc 1、非法选项 rc 2 与 usage 行数、软限制超硬限制、set -e 下不同旋钮的命运分叉以及 help ulimit 支持字母表串成完整闭环。

所有断言都按「先设值、立即读回、比对 rc 与 stderr 文件」的四步法执行，每个被测修改都放在子 shell 内且 stderr 落盘到临时目录文件，避免预期报错文本进入外层 stderr。测试里还写入两个独立 `set -e` 子脚本来实证失败中止行为，所有临时脚本在 trap 里随临时目录一并删除。

```bash
set +e
orig_dir="$PWD"
tmp="$(mktemp -d)"
trap 'cd "$orig_dir"; rm -rf "$tmp"' EXIT
cd "$tmp" || exit 1

outer_sn="$(ulimit -Sn)"
outer_sc="$(ulimit -Sc)"
outer_hc="$(ulimit -Hc)"
outer_hn="$(ulimit -Hn)"

if (
  b4="$(ulimit -Sn)"
  ulimit -Sn 512 >o_n1 2>e_n1
  rc=$?
  af="$(ulimit -Sn)"
  [[ "$rc" -eq 0 && "$af" == "$b4" && ! -s e_n1 ]]
); then b1=true; else b1=false; fi

if (
  b4="$(ulimit -Sn)"
  ulimit -Sn unlimited >o_n2 2>e_n2
  rc=$?
  af="$(ulimit -Sn)"
  [[ "$rc" -eq 0 && "$af" == "$b4" && ! -s e_n2 ]]
); then b2=true; else b2=false; fi

if (
  b4="$(ulimit -Sf)"
  ulimit -Sf 1024 >o_f 2>e_f
  rc=$?
  af="$(ulimit -Sf)"
  et="$(<e_f)"
  [[ "$rc" -eq 1 && "$af" == "$b4" && "$et" == *'file size: cannot modify limit: Invalid argument'* ]]
); then b3=true; else b3=false; fi

if (
  b4="$(ulimit -St)"
  ulimit -St 30 >o_t 2>e_t
  rc=$?
  af="$(ulimit -St)"
  et="$(<e_t)"
  [[ "$rc" -eq 1 && "$af" == "$b4" && "$et" == *'cpu time: cannot modify limit: Invalid argument'* ]]
); then b4=true; else b4=false; fi

if (
  b4="$(ulimit -Su)"
  ulimit -Su 200 >o_u 2>e_u
  rc=$?
  af="$(ulimit -Su)"
  et="$(<e_u)"
  [[ "$rc" -eq 1 && "$af" == "$b4" && "$et" == *'max user processes: cannot modify limit: Invalid argument'* ]]
); then b5=true; else b5=false; fi

if (
  b4="$(ulimit -Sn)"
  ulimit -n abc >o_abc 2>e_abc
  rc=$?
  af="$(ulimit -Sn)"
  et="$(<e_abc)"
  [[ "$rc" -eq 1 && "$af" == "$b4" && ! -s o_abc && "$et" == *'ulimit: abc: invalid number'* ]]
); then b6=true; else b6=false; fi

if (
  ulimit -Z >o_z 2>e_z
  rc=$?
  [[ "$rc" -eq 2 && ! -s o_z ]] || exit 1
  mapfile -t zarr < e_z
  [[ "${#zarr[@]}" -eq 2 ]] || exit 1
  et="$(<e_z)"
  [[ "$et" == *'ulimit: -Z: invalid option'* && "$et" == *'ulimit: usage: ulimit [-SHabcdefiklmnpqrstuvxPRT] [limit]'* ]]
); then b7=true; else b7=false; fi

h_n="$(ulimit -Hn)"
if [[ "$h_n" =~ ^[0-9]+$ ]] && (
  b4="$(ulimit -Sn)"
  ulimit -Sn $((h_n + 100)) >o_ov 2>e_ov
  rc=$?
  af="$(ulimit -Sn)"
  et="$(<e_ov)"
  [[ "$rc" -eq 1 && "$af" == "$b4" && "$et" == *'cannot modify limit'* && "$et" == *'open files'* ]]
); then b8=true; else b8=false; fi

printf '%s\n' 'set -e' 'ulimit -Sc 0 >/dev/null 2>e_inner' 'printf "AFTER\n"' > se_core.sh
"$BASH" se_core.sh >se_core_out 2>se_core_err
rc_se_c=$?
printf '%s\n' 'set -e' 'ulimit -Sf 1024' 'printf "AFTER\n"' > se_f.sh
"$BASH" se_f.sh >se_f_out 2>se_f_err
rc_se_f=$?
se_f_et="$(<se_f_err)"
if [[ "$rc_se_c" -eq 0 && "$(<se_core_out)" == 'AFTER' && ! -s se_core_err && "$rc_se_f" -eq 1 && ! -s se_f_out && "$se_f_et" == *'cannot modify limit'* ]]; then b9=true; else b9=false; fi

if [[ "$(ulimit -Sn)" == "$outer_sn" && "$(ulimit -Sc)" == "$outer_sc" && "$(ulimit -Hc)" == "$outer_hc" && "$(ulimit -Hn)" == "$outer_hn" ]]; then
  help ulimit >help_o 2>help_e
  rc_h=$?
  if [[ "$rc_h" -eq 0 && ! -s help_e && "$(<help_o)" == *'ulimit [-SHabcdefiklmnpqrstuvxPRT]'* ]]; then b10=true; else b10=false; fi
else
  b10=false
fi

names=(nofile_512_silent_noop_ok nofile_unlimited_silent_noop_ok fsize_1024_fails_rc1_ok cputime_30_fails_rc1_ok maxuser_200_fails_rc1_ok invalid_number_abc_rc1_ok invalid_opt_z_rc2_usage_ok soft_over_hard_rejected_ok set_e_abort_differs_core_ok outer_limits_untouched_help_ok)
vals=("$b1" "$b2" "$b3" "$b4" "$b5" "$b6" "$b7" "$b8" "$b9" "$b10")
for i in 0 1 2 3 4 5 6 7 8 9; do
  if [[ "${vals[$i]}" != true ]]; then
    printf 'CHECK_FAILED %s\n' "${names[$i]}" >&2
    exit 1
  fi
done
for n in "${names[@]}"; do
  printf '%s=true\n' "$n"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nofile_512_silent_noop_ok=true
nofile_unlimited_silent_noop_ok=true
fsize_1024_fails_rc1_ok=true
cputime_30_fails_rc1_ok=true
maxuser_200_fails_rc1_ok=true
invalid_number_abc_rc1_ok=true
invalid_opt_z_rc2_usage_ok=true
soft_over_hard_rejected_ok=true
set_e_abort_differs_core_ok=true
outer_limits_untouched_help_ok=true
```

前两行把最容易误导运维的「假成功」钉在实测数据上。`nofile_512_silent_noop_ok=true` 在子 shell 里先记下软 open files 的设置前原值，执行 `ulimit -Sn 512` 后返回码精确等于 0、stderr 临时文件大小为空（`! -s` 判定为真），再读 `ulimit -Sn` 得到的设置后值与设置前原值完全相等——命令宣称成功、没有任何错误输出，实际打开文件数限制根本没动（设更小的 512 也没有把它调小）。`nofile_unlimited_silent_noop_ok=true` 再换成设 unlimited 做对称测试：同样 rc 为 0、stderr 为空、读回值保持原值不变。两条放在一起排除了「只是因为新值比旧值小才没生效」的猜测——不管往大设还是往小设，Windows 这两套 Bash 的 `-n` 软限制设置都是静默吞掉请求。工程上这意味着从 Linux 抄来的 `ulimit -n 65535` 调优段在 Windows CI 里会打印成功但毫无作用，唯一可靠的验收标准就是 read-back：设完立刻读回并与期望值比对，不相等就必须显式报告「平台不支持」。

接下来三行覆盖 C 类明确失败家族（顺带补齐四个旋钮拼齐 `-f`、`-t`、`-u` 三兄弟）。`fsize_1024_fails_rc1_ok=true` 测 `ulimit -Sf 1024`：返回码精确为 1，设置后读回软文件大小值与设置前原值相等（原值保持未变），stderr 非空且包含完整子串 `file size: cannot modify limit: Invalid argument`。`cputime_30_fails_rc1_ok=true` 测 `ulimit -St 30`：同样 rc 1、值未变，stderr 包含 `cpu time: cannot modify limit: Invalid argument`（30 秒只是传给内建设置的值，脚本里只跑瞬间结束的 ulimit 本身，绝不运行任何消耗 CPU 的循环负载）。`maxuser_200_fails_rc1_ok=true` 测 `ulimit -Su 200`：rc 1、值未变（本机原值 256 保持不变），stderr 包含 `max user processes: cannot modify limit: Invalid argument`。把这三行与 basic 的 `-c`、`-s`、adv 前两行的 `-n` 合起来，就是一张完整的六旋钮 Windows 实测矩阵：`-c` 与 `-s` 是 A 类真生效，`-n` 是 B 类假成功空操作，`-f`、`-t`、`-u` 是 C 类 rc 1 明确报错。这也解释了为什么跨平台脚本不能假设 ulimit 的语义一致性——Cygwin/MSYS 兼容层对底层 Windows 资源限制的映射覆盖各不相同。

第 6 到第 8 行把「参数写错」「选项写错」「超出硬上限」三类失败在返回码和文本上分开。`invalid_number_abc_rc1_ok=true` 跑 `ulimit -n abc`（不带 `-S` 默认也是设软值，但在进入修改前就被数值校验拦下）：返回码为 1、软 `-Sn` 值前后不变、stdout 文件为空，stderr 包含子串 `ulimit: abc: invalid number`（关键字 `invalid number`；整行前面带脚本路径和 `line 行号:` 前缀，跨脚本匹配时绝不要硬编码行号，只匹配尾部消息段）。`invalid_opt_z_rc2_usage_ok=true` 跑 `ulimit -Z`：返回码精确为 2（比非法数值的 1 高一档，专门表示选项语法/用法错误），stdout 为空，stderr 用 mapfile 切分非空行数精确为 2，全文同时包含 `ulimit: -Z: invalid option` 与 `ulimit: usage: ulimit [-SHabcdefiklmnpqrstuvxPRT] [limit]`。这条 usage 方括号里的 `SHabcdefiklmnpqrstuvxPRT` 字母串就是当前这套 Bash 构建编译支持的全部短选项集合，不同平台构建能支持哪些资源类型不一样——不要照搬另一台机器的选项清单，必要时以本机 `help ulimit` 或 usage 输出为准。`soft_over_hard_rejected_ok=true` 先读 `ulimit -Hn` 确认硬上限 `h_n` 是纯数字（正则 `^[0-9]+$` 校验通过才执行），在子 shell 里设 `ulimit -Sn $((h_n + 100))` 让软限制试图超过硬上限：返回码精确为 1、软限制读回值仍等于设置前原值、stderr 同时含 `open files` 与 `cannot modify limit`（具体尾部同样是 cannot modify limit 后接 Invalid argument）。这里有个很实用的跨平台文案差异：Linux 上非特权进程超硬限制常报 `Operation not permitted`，而本机 Windows 构建报 `Invalid argument`——跨平台 stderr 匹配请用更通用的 `cannot modify limit` 子串，别把某一种 errno 文案写死。

最后两行验证 `set -e` 放大效应与全脚本零副作用收尾。`set_e_abort_differs_core_ok=true` 用两个真实独立子脚本跑 `"$BASH"`：第一个子脚本写 `set -e` 后执行 `ulimit -Sc 0`（stdout 重定向丢弃、stderr 进子临时文件）再打印 AFTER，实测子脚本 rc 为 0、stdout 内容精确是 AFTER、stderr 为空——A 类生效命令在 `set -e` 下顺利通过并执行到后续语句；第二个子脚本写 `set -e` 后执行 `ulimit -Sf 1024` 再打印 AFTER（不重定向内部错误，交由外层捕获 stderr 到文件），实测子脚本 rc 精确为 1、stdout 文件为空（AFTER 根本没有执行）、stderr 包含 `cannot modify limit`。这就是 set -e 场景下的残酷现实：同样一句 ulimit 调优，在支持的平台上无害通过，在不支持的平台会直接杀死整个脚本，所以跨平台调优段必须放在条件判断里或子 shell 保护内。收尾的 `outer_limits_untouched_help_ok=true` 检查外层 `ulimit -Sn`、`-Sc`、`-Hc`、`-Hn` 四项与脚本开头记录完全一致（证明全部改软限制的测试都被子 shell 边界严密隔离，外层零泄漏），再验证内建 `help ulimit` 返回码为 0、stderr 为空且 stdout 包含方括号选项串 `ulimit [-SHabcdefiklmnpqrstuvxPRT]`（其首行精确是 ulimit: 后跟该 usage 格式，纯 ASCII 固定文本）。

## 注意事项与适用边界

- ulimit 修改必须放在 `( ... )` 子 shell 或独立子脚本里并给 stderr 重定向文件；绝不要对 `-H` 硬限制写入新值，普通进程调低硬限制不可逆。
- 在 Windows Bash 上 `ulimit -n` 是 rc 0 的静默空操作，绝不能凭退出码判断生效；唯一可靠办法是设置后立即用对应 -S 选项读回并与目标值比对。
- 不要为了验证限制去跑真实资源耗尽负载（压内存、跑满 CPU 循环、fork 大量进程或写超大文件）；设置温和数值后仅用内建 ulimit 读回即可。
- 跨平台 stderr 匹配用 `cannot modify limit` 或 `invalid number` 等通用子串，别硬编码路径行号或 Linux 特有文案；初值差异靠先设值规避。

