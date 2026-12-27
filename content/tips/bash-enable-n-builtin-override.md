---
title: Bash enable -n 与 builtin 覆盖关系及内建禁用链实测
slug: bash-enable-n-builtin-override
summary: builtin 只调已启用内建；内建被禁用后 builtin 报错而 command 落外部。
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-29'
publishedAt: '2026-08-29'
tags:
- bash
- shell
- builtin
- enable
- command-lookup
---

enable -n 只是翻转 shell 内建命令的启用开关而不删除内建本身，builtin 只能调用当前处于启用状态的内建命令，当内建被禁用后 builtin 会报错返回 1 而 command 会继续落到 PATH 外部程序——本篇把这条解析链每一环都在本机跑给你看。

在写部署脚本、环境初始化脚本或者调试「为什么我明明定义了同名函数却没生效」「为什么 shell 行为和手册不一样」这类问题时，Bash 的命令解析顺序必须搞得一清二楚。在非交互、别名未展开的默认环境下，不带路径的普通命令名按「shell 关键字 → shell 函数 → 已启用的 shell 内建 → PATH 上的外部可执行文件」这个顺序解析。`enable` 内建负责查看和翻转内建那一格的启用状态（`enable -n 名字` 禁用、`enable 名字` 恢复），而 `builtin` 内建与 `command` 内建虽然都能绕过同名 shell 函数，它俩绕过函数之后的行为却天差地别。本文所有实验都在 Bash 5.3.20 Cygwin（本机 runner 实际执行的解释器）和 Git Bash 5.2.26 MSYS 两个环境下分别实跑，输出逐字节一致、退出码为 0、stderr 完全为空，并且所有改动内建状态或函数定义的操作全部包在子 shell 中隔离执行。

先看绕过同名函数这一层。脚本在子 shell 里定义一个故意返回 7 的 `true` 函数，真内建 `true` 和外部 `true` 固定返回 0，因此退出码一眼就能看出执行到了哪一层：直接运行 `true` 退出码是 7，证明普通调用优先命中了函数；执行 `builtin true` 和 `command true` 退出码都变成 0，说明这两者都能跳过函数直达后面的层。此时用 `type -t true` 查询得到字符串 `'function'`，用 `unset -f` 删掉函数后再查就变成 `'builtin'`。如果给 `echo` 定义打印自定义文本的函数，普通 `echo` 输出函数自定义文本，而 `builtin echo` 和 `command echo` 都输出内建的真实结果——在「同名函数覆盖」这一场景下，`builtin` 与 `command` 看起来表现一致，很多人会因此把它们当成可以互换的写法。

真正的分水岭出现在 `enable -n` 把内建禁用之后。子 shell 里执行 `enable -n echo`（返回码 0）再查 `type -t echo`，结果不是空字符串而是 `'file'`：因为 Bash 不会把内建代码抹掉，只是把名字解析时内建那一格的启用标记关掉，于是查找顺位自动滑到了 PATH 上真实存在的 `/usr/bin/echo` 外部文件。此时再执行 `builtin echo DT_B`，退出码精确为 1、标准输出为空、错误流有报错内容——`builtin` 并不能像它名字暗示的那样「无论如何都能强行调出内建」，它只允许调用当前已启用的内建，遇到被禁用的内建就直接报错且绝不回落到外部命令。同一禁用状态下执行 `command echo DT_C` 却返回码 0 并输出 `'DT_C'`：因为 `command` 抑制函数查找后仍然沿着「已启用内建 → PATH 外部文件」的常规链往下走，内建被禁用后它顺势落到了外部 `echo` 上。另外还有三个高频认知误区会在实测中被逐一击破。一是以为无参 `builtin` 会列出内建清单——实测无参 `builtin` 退出码 0 但标准输出完全为空，列内建启用与禁用状态是 `enable` 的职责。二是拿 `compgen -b` 当「当前可用内建列表」——实测禁用 `echo` 前后 `compgen -b` 里都照样有 `echo` 这一行、总行数一条不少，因为 `compgen -b` 列出的是所有内建定义名（包含已禁用的），而真正反映启用过滤的是无参 `enable` 列表和无参 `enable -n` 列表。三是以为 `type -t` 对查不到的内建只会返回非零：对于像 `cd` 这样禁用后 PATH 上没有外部同名程序的内建，`type -t cd` 会返回空字符串加退出码 1（而外部 `command -v cd` 也是空输出加退出码 1），跟 `echo` 落到 `'file'` 完全不同。把这套分层模型装进脑子，写脚本判断命令来源时就不会再靠猜。

## 操作与核心参数

下面这段核心代码把改动全部放进子 shell 隔离执行，先演示同名 `true` 函数返回 7 而 `builtin true` 与 `command true` 返回 0，再演示禁用 `echo` 后 `type -t` 变为 `'file'`、`builtin echo` 失败而 `command echo` 落到外部文件成功。

代码同时核对禁用期间 `compgen -b` 仍含 `echo` 行、`enable -n` 无参出现禁用行、恢复后类型回到 `'builtin'`，以及无参 `builtin` 退出码为 0 且输出为空。所有预期失败的 stderr 都重定向到临时目录文件检查，结尾确认父 shell 内建状态未变。

```bash
set +e
set +u
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

out1=$( (
  true() { return 7; }
  true; r1=$?
  builtin true 2>"$tmp/b1_err"; r2=$?
  command true 2>"$tmp/c1_err"; r3=$?
  tf=$(type -t true)
  unset -f true
  ta=$(type -t true)
  printf 'override_plain_rc=%s\n' "$r1"
  printf 'override_builtin_rc=%s command_rc=%s\n' "$r2" "$r3"
  printf 'type_with_fn=%s after_unset=%s\n' "$tf" "$ta"
) 2>"$tmp/s1_err" )

out2=$( (
  enable -n echo 2>"$tmp/dis_err"
  td=$(type -t echo)
  builtin echo DT_B >"$tmp/bo" 2>"$tmp/be"; rb=$?
  co=$(command echo DT_C 2>"$tmp/ce"); rc=$?
  cg=no; dl=no
  if compgen -b | grep -qx 'echo'; then cg=yes; fi
  if enable -n | grep -qx 'enable -n echo'; then dl=yes; fi
  enable echo 2>"$tmp/re"
  tr=$(type -t echo)
  printf 'disabled_type=%s builtin_rc=%s\n' "$td" "$rb"
  printf 'command_rc=%s out=%s compgen_echo=%s enable_n_line=%s\n' "$rc" "$co" "$cg" "$dl"
  printf 'restored_type=%s\n' "$tr"
) 2>"$tmp/s2_err" )

bn=$(builtin 2>"$tmp/bn_err")
bnrc=$?
if [ ! -s "$tmp/be" ] || [ -s "$tmp/b1_err" ] || [ -s "$tmp/s1_err" ] || [ -s "$tmp/s2_err" ] || [ -s "$tmp/ce" ] || [ -s "$tmp/bn_err" ]; then exit 1; fi
printf '%s\n' "$out1"
printf '%s\n' "$out2"
printf 'builtin_noarg rc=%s out_len=%s\n' "$bnrc" "${#bn}"
printf 'parent_final type_echo=%s type_true=%s\n' "$(type -t echo)" "$(type -t true)"
if [ "$(type -t echo)" != "builtin" ] || [ "$(type -t true)" != "builtin" ] || [ "$bnrc" -ne 0 ]; then exit 1; fi
exit 0
```

| 本机实测结果（Bash 5.3 / 5.2 一致） | 解析与执行语义 | 本机实测结果（Bash 5.3 / 5.2 一致） |
|---|---|---|
| 普通命令调用（无别名） | 按关键字、函数、已启用内建、PATH 外部文件顺序查找 | 定义 `true` 函数返回 7 时直接执行 `true` 退出码为 7，`type -t true` 输出 `function` |
| `builtin 名字` | 跳过函数，只执行当前已启用的 shell 内建，失败不回落外部 | `true` 禁用前 `builtin true` 返回 0；`echo` 禁用后 `builtin echo` 返回 1 且标准输出为空 |
| `command 名字` | 抑制函数查找，继续按已启用内建、PATH 外部文件链执行 | 函数存在时 `command true` 返回 0；`echo` 禁用后 `command echo DT_C` 输出 `DT_C` 返回 0 |
| `enable -n 名字` / `enable 名字` | 禁用或重新启用指定内建，只改内建开关不动函数和外部文件 | 禁用 `echo` 返回 0 且 stderr 为空；对不存在内建或非内建名 `ls` 返回 1 且 stderr 非空 |
| `type -t 名字` | 机器可读的命令解析类型探测，输出单个类别词或空 | 词汇有 `keyword`、`function`、`builtin`、`file`；查不到输出空且退出码 1 |
| `command -v 名字` | 查询命令解析位置字符串，不执行命令也不细分函数与内建 | 禁用 `cd` 后 `command -v cd` 输出为空且退出码 1；函数存在时 `command -v true` 只输出名字 `true` |
| 无参 `enable` 与无参 `enable -n` | 前者列出启用内建的 `enable 名字` 行，后者列出禁用内建的 `enable -n 名字` 行 | 禁用 `echo` 时前者去掉 `enable echo` 行（总数减 1），后者新增该行（总数加 1），恢复后还原 |
| `compgen -b` | 列出全部 shell 内建名，不随禁用状态过滤 | `enable -n echo` 禁用前、禁用中、恢复后都包含 `echo` 行，总行数保持不变 |

## 在部署脚本中安全处理内建覆盖与环境探测

设想你在维护一个跨多台 Linux 主机和 Windows Git Bash 环境执行的部署初始化脚本，脚本里经常用到 `echo`、`printf`、`cd`、`true` 这些名字，而有些历史遗留环境或内部封装脚本会定义同名 shell 函数（比如把 `echo` 包装成写日志文件的函数），还有的环境管理员出于安全策略用 `enable -n` 禁用了某些内建。如果你直接调用 `echo` 打印分隔线，可能把日志函数触发得到处是副作用文件；如果你写 `builtin echo` 以为万事大吉，一旦目标内建被禁用，`builtin echo` 直接以退出码 1 失败把开了 `set -e` 的脚本中断掉。想知道当前环境里这个名字到底是什么，用 `case` 分支匹配 `"$(type -t 名字)"` 的输出词汇比解析人类可读的 `type` 多行说明稳健得多。

一个安全的落地模式是把「判断解析类型 → 选择执行策略」写成小型辅助函数。例如先取 t=$(type -t "$cmd")（注意 `type -t` 查不到时返回退出码 1 且标准输出为空，所以脚本如果开了 `set -e`，要在赋值处加 || t="" 兜底，不能让它直接中止脚本），然后用 `case "$t"` 分支处理：是 `builtin` 时可以直接用内建；是 `function` 时如果你希望跳过函数用内建，要先确认该内建没有被禁用——最稳妥的办法是用 `enable` 无参输出核对是否存在 `enable <名字>` 精确行，或者直接在隔离的子 shell 中试跑并检查退出码；是 `file` 时说明当前命中的是 PATH 外部程序（可能本来就不是内建，比如外部脚本，也可能是内建被禁用后降级到了外部同名程序）。最后如果脚本本身必须用原生内建行为完成关键清理工作，优先把关键段落放进干净的子 shell 里运行，子 shell 内通过 `enable 名字` 显式恢复所需内建，退出子 shell 后父 shell 环境分毫不动。

还有一个非常实用的排障场景：审计当前 shell 会话到底被人禁用或覆盖了哪些内建。别用 `compgen -b` 配合名字过滤就下结论——实测 `compgen -b` 在禁用前后都把 `echo` 列出来，它只回答「Bash 编译时定义了哪些内建名」。正确的审计三件套是：无参 `enable` 看当前启用的内建（每行格式为 `enable <名字>`）、无参 `enable -n` 看当前已禁用的内建（每行格式为 `enable -n <名字>`）、`type -t <名字>` 看某个具体名字此刻实际解析到哪一层。本机实测禁用 `echo` 后，无参 `enable` 列表里 `enable echo` 这一行消失（`grep -qx` 退出码为 1）、总行数减 1；无参 `enable -n` 列表里多出精确行 `enable -n echo`、总行数加 1；而 `compgen -b` 里的 `echo` 行和总行数纹丝不动。要恢复某个内建时执行不带 `-n` 的 `enable <名字>` 即可（返回码 0），恢复后无参 `enable -n` 输出与初始快照完全相等，本机干净会话下恢复后该列表为空字符串。所有这类审计或实验脚本结束时再断言一次 `type -t echo` 与 `type -t true` 均为 `'builtin'`，就能保证脚本跑完没有给调用环境留下暗坑。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
set +u
set +o pipefail
export LC_ALL=C

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

results=()
record() {
  if [ "$2" = "yes" ]; then
    results+=("$1=true")
  else
    results+=("$1=false")
  fi
}

s1_out=$( (
  true() { return 7; }
  true
  r1=$?
  builtin true 2>"$tmp/s1_bt_err"
  r2=$?
  command true 2>"$tmp/s1_ct_err"
  r3=$?
  t_fn=$(type -t true)
  unset -f true
  t_after=$(type -t true)
  printf 'r1=%s r2=%s r3=%s t_fn=%s t_after=%s' "$r1" "$r2" "$r3" "$t_fn" "$t_after"
) 2>"$tmp/s1_sub_err" )
c1=no
if [ "$s1_out" = "r1=7 r2=0 r3=0 t_fn=function t_after=builtin" ] && [ ! -s "$tmp/s1_sub_err" ] && [ ! -s "$tmp/s1_bt_err" ] && [ ! -s "$tmp/s1_ct_err" ]; then c1=yes; fi
record s1_fn_override_bypass_ok "$c1"

s4_out=$( (
  t_if=$(type -t if)
  t_for=$(type -t for)
  mkf() { :; }
  t_fn=$(type -t mkf)
  unset -f mkf
  dt_v=1
  type -t dt_v >"$tmp/s4_var_out" 2>"$tmp/s4_var_err"
  r_var=$?
  unset dt_v
  t_miss=$(type -t dt_definitely_missing_cmd_zz 2>"$tmp/s4_miss_err")
  r_miss=$?
  printf 'if=%s for=%s fn=%s var_rc=%s miss_rc=%s miss_len=%s' "$t_if" "$t_for" "$t_fn" "$r_var" "$r_miss" "${#t_miss}"
) 2>"$tmp/s4_sub_err" )
c2=no
if [ "$s4_out" = "if=keyword for=keyword fn=function var_rc=1 miss_rc=1 miss_len=0" ] && [ ! -s "$tmp/s4_sub_err" ] && [ ! -s "$tmp/s4_var_err" ] && [ ! -s "$tmp/s4_miss_err" ] && [ ! -s "$tmp/s4_var_out" ]; then c2=yes; fi
record type_t_matrix_vocab_ok "$c2"

s3_out=$( (
  t0=$(type -t echo)
  enable -n echo 2>"$tmp/b_dis_en_err"
  r_dis=$?
  t_dis=$(type -t echo)
  enable 2>"$tmp/b_en_list_err" | grep -qx 'enable echo'
  en_has_rc=$?
  enable echo 2>"$tmp/b_re_en_err"
  printf 't0=%s r_dis=%s t_dis=%s en_has_rc=%s' "$t0" "$r_dis" "$t_dis" "$en_has_rc"
) 2>"$tmp/s3_sub_err" )
c3=no
if [ "$s3_out" = "t0=builtin r_dis=0 t_dis=file en_has_rc=1" ] && [ ! -s "$tmp/s3_sub_err" ] && [ ! -s "$tmp/b_dis_en_err" ] && [ ! -s "$tmp/b_en_list_err" ] && [ ! -s "$tmp/b_re_en_err" ]; then c3=yes; fi
record disable_echo_type_becomes_file "$c3"

c4=no
s2b_out=$( (
  enable -n echo 2>"$tmp/b4_dis_err"
  bo=$(builtin echo DT_B 2>"$tmp/bo_err")
  bo_rc=$?
  enable echo 2>"$tmp/b4_re_err"
  printf 'bo_rc=%s bo_len=%s' "$bo_rc" "${#bo}"
) 2>"$tmp/s2b_sub_err" )
if [ "$s2b_out" = "bo_rc=1 bo_len=0" ] && [ -s "$tmp/bo_err" ] && [ ! -s "$tmp/b4_dis_err" ] && [ ! -s "$tmp/b4_re_err" ] && [ ! -s "$tmp/s2b_sub_err" ]; then c4=yes; fi
record disabled_builtin_cmd_fails_rc1 "$c4"

c5=no
s2c_out=$( (
  enable -n echo 2>"$tmp/b5_dis_err"
  co=$(command echo DT_C 2>"$tmp/co_err")
  co_rc=$?
  po=$(echo DT_P 2>"$tmp/po_err")
  po_rc=$?
  enable echo 2>"$tmp/b5_re_err"
  printf 'co_rc=%s co=%s po_rc=%s po=%s' "$co_rc" "$co" "$po_rc" "$po"
) 2>"$tmp/s2c_sub_err" )
if [ "$s2c_out" = "co_rc=0 co=DT_C po_rc=0 po=DT_P" ] && [ ! -s "$tmp/co_err" ] && [ ! -s "$tmp/po_err" ] && [ ! -s "$tmp/b5_dis_err" ] && [ ! -s "$tmp/b5_re_err" ]; then c5=yes; fi
record command_echo_falls_back_file_rc0 "$c5"

c6=no
s2r_out=$( (
  d_before=$(enable -n)
  en_before=$(enable)
  enable -n echo 2>"$tmp/re_dis_err"
  r_dis=$?
  enable echo 2>"$tmp/re_en_err"
  r_en=$?
  t_re=$(type -t echo)
  d_after=$(enable -n)
  en_after=$(enable)
  same=no
  if [ "$d_after" = "$d_before" ] && [ "$en_after" = "$en_before" ]; then same=yes; fi
  printf 'r_dis=%s r_en=%s t_re=%s same=%s' "$r_dis" "$r_en" "$t_re" "$same"
) 2>"$tmp/s2r_sub_err" )
if [ "$s2r_out" = "r_dis=0 r_en=0 t_re=builtin same=yes" ] && [ "$(type -t echo)" = "builtin" ] && [ "$(type -t true)" = "builtin" ] && [ ! -s "$tmp/re_dis_err" ] && [ ! -s "$tmp/re_en_err" ] && [ ! -s "$tmp/s2r_sub_err" ]; then c6=yes; fi
record enable_echo_reenables_builtin "$c6"

bn_out=$(builtin 2>"$tmp/bn_err")
bn_rc=$?
c7=no
if [ "$bn_rc" -eq 0 ] && [ -z "$bn_out" ] && [ ! -s "$tmp/bn_err" ]; then c7=yes; fi
record builtin_noarg_prints_nothing "$c7"

c8=no
s8_out=$( (
  builtin dt_no_such_builtin_zz99 2>"$tmp/bad_bi_err"
  r_bi=$?
  enable -n dt_no_such_builtin_zz99 2>"$tmp/bad_en_err"
  r_en=$?
  enable -n ls 2>"$tmp/bad_ls_err"
  r_ls=$?
  printf 'bi=%s en=%s ls=%s' "$r_bi" "$r_en" "$r_ls"
) 2>"$tmp/s8_sub_err" )
if [ "$s8_out" = "bi=1 en=1 ls=1" ] && [ -s "$tmp/bad_bi_err" ] && [ -s "$tmp/bad_en_err" ] && [ -s "$tmp/bad_ls_err" ] && [ ! -s "$tmp/s8_sub_err" ]; then c8=yes; fi
record invalid_names_rejected_rc1 "$c8"

c9=no
s9_out=$( (
  c1=no
  if compgen -b | grep -qx 'echo'; then c1=yes; fi
  cnt_b4=$(compgen -b | wc -l)
  enable -n echo 2>"$tmp/cg_dis_err"
  c2=no
  if compgen -b | grep -qx 'echo'; then c2=yes; fi
  cnt_dur=$(compgen -b | wc -l)
  enable echo 2>"$tmp/cg_re_err"
  c3=no
  if compgen -b | grep -qx 'echo'; then c3=yes; fi
  cnt_same=no
  if [ "$cnt_b4" -eq "$cnt_dur" ]; then cnt_same=yes; fi
  printf 'seq=%s,%s,%s cnt_same=%s' "$c1" "$c2" "$c3" "$cnt_same"
) 2>"$tmp/s9_sub_err" )
if [ "$s9_out" = "seq=yes,yes,yes cnt_same=yes" ] && [ ! -s "$tmp/cg_dis_err" ] && [ ! -s "$tmp/cg_re_err" ] && [ ! -s "$tmp/s9_sub_err" ]; then c9=yes; fi
record compgen_b_keeps_disabled_builtin "$c9"

c10=no
s10_out=$( (
  d_before=$(enable -n)
  b4_has=no
  if printf '%s\n' "$d_before" | grep -qx 'enable -n echo'; then b4_has=yes; fi
  enable -n echo 2>"$tmp/l10_dis_err"
  dis_has=no
  if enable -n | grep -qx 'enable -n echo'; then dis_has=yes; fi
  enable echo 2>"$tmp/l10_re_err"
  d_after=$(enable -n)
  restored=no
  if [ "$d_after" = "$d_before" ]; then restored=yes; fi
  printf 'b4_has=%s dis_has=%s restored=%s' "$b4_has" "$dis_has" "$restored"
) 2>"$tmp/s10_sub_err" )
if [ "$s10_out" = "b4_has=no dis_has=yes restored=yes" ] && [ "$(type -t echo)" = "builtin" ] && [ ! -s "$tmp/l10_dis_err" ] && [ ! -s "$tmp/l10_re_err" ] && [ ! -s "$tmp/s10_sub_err" ]; then c10=yes; fi
record enable_n_lists_disabled_lines "$c10"

printf '%s\n' "${results[@]}"
for ln in "${results[@]}"; do
  case "$ln" in
    *=true) ;;
    *) exit 1 ;;
  esac
done
exit 0
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
s1_fn_override_bypass_ok=true
type_t_matrix_vocab_ok=true
disable_echo_type_becomes_file=true
disabled_builtin_cmd_fails_rc1=true
command_echo_falls_back_file_rc0=true
enable_echo_reenables_builtin=true
builtin_noarg_prints_nothing=true
invalid_names_rejected_rc1=true
compgen_b_keeps_disabled_builtin=true
enable_n_lists_disabled_lines=true
```

![Bash enable -n 与 builtin 覆盖关系及内建禁用链实测 终端实测输出截图](/images/bash-enable-n-builtin-override-output.png)

basic 脚本在 `set +e`、`set +o pipefail`、LC_ALL=C 环境下运行，所有改变内建启用状态或函数定义的测试全部放进 `( ... )` 子 shell 中，预期失败的 stderr 一律重定向到 `"$tmp/..."` 临时文件并断言文件大小符合预期，因此脚本自身退出码为 0 且 stderr 严格为空。前两条 `s1_fn_override_bypass_ok=true` 与 `type_t_matrix_vocab_ok=true` 先把函数覆盖和 `type -t` 基础词汇表钉死。第一条在子 shell 中定义返回 7 的 `true` 函数：直接执行 `true` 返回码为 7，`builtin true` 返回码为 0，`command true` 返回码为 0，函数存在时 `type -t true` 为 `'function'`，`unset -f true` 之后 `type -t true` 变回 `'builtin'`。这三个退出码连起来证明函数优先级高于内建，而 `builtin` 和 `command` 都能越过函数这一层。第二条覆盖 `type -t` 的四类边界：关键字 `if` 与 `for` 查询结果都是 `'keyword'`；临时函数 `mkf` 查询结果为 `'function'`（测完 `unset -f` 清理）；普通 shell 变量名 `dt_v` 赋值 1 后执行 `type -t dt_v` 退出码为 1 且标准输出文件为空（随后 `unset dt_v`）——`type -t` 只回答「作为命令执行时解析成什么」，不回答变量类型；完全不存在的命令名 `dt_definitely_missing_cmd_zz` 查询结果同样是退出码 1、标准输出长度 0，而且这三处 `type -t` 的 stderr 文件实测全部为空（返回码非零但不向 stderr 打印噪声，对脚本捕获极其友好）。

接下来四行集中解剖 `enable -n echo` 禁用到恢复的完整生命周期。`disable_echo_type_becomes_file=true` 记录初始 `type -t echo` 为 `'builtin'`，执行 `enable -n echo` 退出码为 0，禁用后再查 `type -t echo` 变成 `'file'`，同时无参 `enable` 列表里精确行 `'enable echo'` 用 `grep -qx` 匹配返回码为 1（即该行已从启用列表中消失），恢复 `enable echo` 的 stderr 也为空。为什么变成 `'file'` 而不是空？因为 `echo` 内建被关掉后命令解析链继续向下找到了 PATH 中的外部可执行文件 `/usr/bin/echo`。

`disabled_builtin_cmd_fails_rc1=true` 验证本文最大的反直觉铁律：在 `echo` 已禁用的子 shell 里执行 `builtin echo DT_B`，捕获到的返回码 `bo_rc` 精确为 1、`bo` 字符串长度为 0（空输出），而 stderr 重定向文件非空（断言 `-s` 为真）。也就是说 `builtin` 并不是「强制绕过一切状态直达内建代码」，它只能调用已启用的内建；内建一旦被 `enable -n` 禁用，`builtin` 与它之间就断开了。

与上一条形成鲜明对照的是 `command_echo_falls_back_file_rc0=true`：在同样禁用 `echo` 的子 shell 里，`command echo DT_C` 返回码为 0、标准输出变量精确等于 `'DT_C'`、stderr 文件大小为 0；普通调用 `echo DT_P` 同样返回码为 0、输出精确为 `'DT_P'`、stderr 为空。这说明外部 `echo` 程序不仅真实存在，而且能被正常执行。`command` 在内建被禁用后能正常工作，而 `builtin` 报错退出，根本原因在于两者的规范职责不同：`command` 的官方作用是「抑制 shell 函数查找，按普通命令链执行」，内建可用就用内建，内建不可用就查 PATH 外部程序；`builtin` 的官方作用则是「直接执行 shell 内建命令」，查找范围被严格限定在内建这一层。

随后 `enable_echo_reenables_builtin=true` 验证恢复动作：重新执行 `enable echo` 后返回码为 0，`type -t echo` 恢复为 `'builtin'`，禁用前的无参 `enable -n` 快照与无参 `enable` 快照在恢复后分别与禁用后恢复的快照字符串完全相等（same=yes）；父 shell 里 `type -t echo` 和 `type -t true` 也始终是 `'builtin'`，证明子 shell 改动没有外溢。

后四条覆盖无参行为、无效名字、`compgen -b` 与 `enable -n` 列表分工。`builtin_noarg_prints_nothing=true` 断言不带任何参数调用 `builtin` 时退出码为 0、stdout 变量为空字符串、stderr 文件大小为 0——它不会像某些列表型内建那样打印帮助或内建清单。`invalid_names_rejected_rc1=true` 一口气验证三种「叫错名字」的情况都返回退出码 1 且 stderr 非空：`builtin` 调一个根本不存在的内建名 `dt_no_such_builtin_zz99`、试图用 `enable -n` 禁用这个不存在的内建名、以及用 `enable -n ls` 禁用一个 PATH 外部命令名（`ls` 不是 shell 内建）。`enable -n` 只认识真实的内建名，不会因为你传了一个字符串就创建一条「禁用规则」。最后两项 

`compgen_b_keeps_disabled_builtin=true` 与 `enable_n_lists_disabled_lines=true` 揭示列表命令的真相：前一项在子 shell 中采集禁用前、禁用中、恢复后三个时间点 `compgen -b` 是否含精确行 `'echo'`，序列精确为 `'yes,yes,yes'`，且禁用前后 `compgen -b | wc -l` 统计的总行数相等——`compgen -b` 是内建「定义名册」而不是「启用名册」。后一项则确认无参 `enable -n` 列表的互补行为：禁用前列表里没有 `'enable -n echo'` 行，禁用后精确出现该行，执行 `enable echo` 恢复后无参 `enable -n` 输出与初始 `d_before` 完全相等（restored=yes），父 shell 的 `type -t echo` 仍为 `'builtin'`。审计禁用内建认准 `enable -n` 无参输出，判断单个名字能否按内建执行认准 `type -t`，这两个工具各归各位就不会出错。

## 常见报错与排查对照

下表汇总 `enable -n`、`builtin`、`command` 与 `type -t` 混用时最容易遇到的异常现象、真实原因与稳妥修复方式，特别覆盖了禁用内建后调用失败和审计列表误判两类问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `builtin echo` 在禁用内建后退出码 1 且输出为空 | `builtin` 只能执行已启用内建，禁用状态不回落外部文件 | 临时恢复用 `enable echo`，或改用会落到外部文件的 `command echo` |
| 用 `compgen -b` 判断内建是否启用误判为可用 | `compgen -b` 列出全部内建定义名，包含被 `enable -n` 禁用的项 | 判断单个名字当前是否内建改用 `type -t` 结果是否等于 `builtin` |
| 期待无参 `builtin` 打印内建列表结果一片空白 | 无参 `builtin` 本就不输出列表，实测退出码 0 且 stdout 为空 | 列启用内建用无参 `enable`，列已禁用内建用无参 `enable -n` |
| 用 `enable -n ls` 或乱编名字禁用报 rc 1 | `enable -n` 只接受真实存在的 shell 内建名，拒绝外部命令与未知名 | 先用 `type -t` 确认目标确实是内建，或检查 `enable -n` 返回码再决定分支 |
| 禁用 `echo` 后 `type -t` 返回 `file` 以为没禁成 | 内建开关关闭后解析链落到 PATH 外部 `/usr/bin/echo` 是正常行为 | 结合无参 `enable -n` 列表是否含禁用行与 `type -t` 结果综合判断 |
| 禁用 `cd` 后 `type -t` 与 `command -v` 输出为空 | `cd` 无外部同名可执行文件，禁用后解析链上没有后续提供者 | 不要依赖 `type -t` 必有非空输出，判断类型时同时检查退出码或空串 |
| 在父 shell 直接试禁用导致后续脚本逻辑异常 | `enable -n` 修改当前 shell 进程内建表，未隔离会影响后续所有命令 | 实验与探测全部包在子 shell `( ... )` 内，或用后立刻 `enable` 恢复 |

## 函数遮蔽禁用内建与审计列表计数实测

adv 脚本深入函数与禁用内建交叉状态：同名函数存在且内建被禁用后，`type -t`、普通调用、`builtin` 与 `command` 各自落到哪一层；以及像 `cd` 这样没有外部替代品的内建禁用后的空输出表现。

随后对比 `printf` 禁用链、列表行数增减、失败 `enable -n` 的零副作用、`type -t` 四类词汇汇总，以及子 shell 退出后不恢复而父 shell 完全不受影响的隔离保证。

```bash
set +e
set +u
set +o pipefail
export LC_ALL=C

orig_pwd=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

results=()
record() {
  if [ "$2" = "yes" ]; then
    results+=("$1=true")
  else
    results+=("$1=false")
  fi
}

a1_out=$( (
  echo() { printf 'FN_ECHO\n'; }
  p_out=$(echo hello)
  b_out=$(builtin echo hello 2>"$tmp/a1_bi_err")
  c_out=$(command echo hello 2>"$tmp/a1_co_err")
  t_fn=$(type -t echo)
  unset -f echo
  t_end=$(type -t echo)
  printf 't_fn=%s p=%s b=%s c=%s t_end=%s' "$t_fn" "$p_out" "$b_out" "$c_out" "$t_end"
) 2>"$tmp/a1_sub_err" )
ok1=no
if [ "$a1_out" = "t_fn=function p=FN_ECHO b=hello c=hello t_end=builtin" ] && [ ! -s "$tmp/a1_sub_err" ] && [ ! -s "$tmp/a1_bi_err" ] && [ ! -s "$tmp/a1_co_err" ]; then ok1=yes; fi
record echo_fn_override_builtin_vs_command "$ok1"

a2_out=$( (
  true() { return 7; }
  cv=$(command -v true)
  t1=$(type -t true)
  enable -n true 2>"$tmp/a2_en_err"
  t2=$(type -t true)
  true
  r_plain=$?
  builtin true 2>"$tmp/a2_bi_err"
  r_bi=$?
  command true 2>"$tmp/a2_co_err"
  r_co=$?
  unset -f true
  t3=$(type -t true)
  enable true 2>"$tmp/a2_re_en"
  t4=$(type -t true)
  printf 'cv=%s t1=%s t2=%s plain=%s bi=%s co=%s t3=%s t4=%s' "$cv" "$t1" "$t2" "$r_plain" "$r_bi" "$r_co" "$t3" "$t4"
) 2>"$tmp/a2_sub_err" )
ok2=no
if [ "$a2_out" = "cv=true t1=function t2=function plain=7 bi=1 co=0 t3=file t4=builtin" ] && [ ! -s "$tmp/a2_en_err" ] && [ -s "$tmp/a2_bi_err" ] && [ ! -s "$tmp/a2_co_err" ] && [ ! -s "$tmp/a2_re_en" ] && [ ! -s "$tmp/a2_sub_err" ]; then ok2=yes; fi
record fn_shadows_disabled_builtin_command_external "$ok2"

a3_out=$( (
  pwd_b=$(pwd)
  enable -n cd 2>"$tmp/cd_dis_err"
  r_dis=$?
  t_out=$(type -t cd 2>"$tmp/cd_t_err")
  t_rc=$?
  cv_out=$(command -v cd 2>"$tmp/cd_cv_err")
  cv_rc=$?
  builtin cd /dt_no_such_dir_zz 2>"$tmp/cd_bi_err"
  bo_rc=$?
  enable cd 2>"$tmp/cd_re_err"
  t_after=$(type -t cd)
  pwd_a=$(pwd)
  cwd_same=no
  if [ "$pwd_b" = "$pwd_a" ]; then cwd_same=yes; fi
  printf 'dis=%s t_rc=%s t_len=%s cv_rc=%s cv_len=%s bi_rc=%s t_after=%s cwd_same=%s' "$r_dis" "$t_rc" "${#t_out}" "$cv_rc" "${#cv_out}" "$bo_rc" "$t_after" "$cwd_same"
) 2>"$tmp/a3_sub_err" )
ok3=no
if [ "$a3_out" = "dis=0 t_rc=1 t_len=0 cv_rc=1 cv_len=0 bi_rc=1 t_after=builtin cwd_same=yes" ] && [ -s "$tmp/cd_bi_err" ] && [ ! -s "$tmp/cd_dis_err" ] && [ ! -s "$tmp/cd_re_err" ] && [ ! -s "$tmp/a3_sub_err" ]; then ok3=yes; fi
record disable_cd_without_file_empty_type "$ok3"

a4_out=$( (
  enable -n printf 2>"$tmp/pf_dis_err"
  t_d=$(type -t printf)
  bo=$(builtin printf 'X\n' 2>"$tmp/pf_bi_err")
  bo_rc=$?
  co=$(command printf 'DT_P2\n' 2>"$tmp/pf_co_err")
  co_rc=$?
  enable printf 2>"$tmp/pf_re_err"
  t_a=$(type -t printf)
  printf 't_d=%s bo_rc=%s bo_len=%s co_rc=%s co=%s t_a=%s' "$t_d" "$bo_rc" "${#bo}" "$co_rc" "$co" "$t_a"
) 2>"$tmp/a4_sub_err" )
ok4=no
if [ "$a4_out" = "t_d=file bo_rc=1 bo_len=0 co_rc=0 co=DT_P2 t_a=builtin" ] && [ -s "$tmp/pf_bi_err" ] && [ ! -s "$tmp/pf_co_err" ] && [ ! -s "$tmp/pf_dis_err" ] && [ ! -s "$tmp/pf_re_err" ] && [ ! -s "$tmp/a4_sub_err" ]; then ok4=yes; fi
record printf_disable_type_file_command_ok "$ok4"

a5_out=$( (
  cg_b=$(compgen -b | wc -l)
  en_b=$(enable | wc -l)
  enable -n echo 2>"$tmp/lc_dis_err"
  cg_d=$(compgen -b | wc -l)
  en_d=$(enable | wc -l)
  enable echo 2>"$tmp/lc_re_err"
  en_a=$(enable | wc -l)
  ok_cg=no
  ok_en=no
  if [ "$cg_d" -eq "$cg_b" ]; then ok_cg=yes; fi
  if [ "$en_d" -eq "$((en_b - 1))" ] && [ "$en_a" -eq "$en_b" ]; then ok_en=yes; fi
  printf 'cg_same=%s en_delta_minus1=%s' "$ok_cg" "$ok_en"
) 2>"$tmp/a5_sub_err" )
ok5=no
if [ "$a5_out" = "cg_same=yes en_delta_minus1=yes" ] && [ ! -s "$tmp/lc_dis_err" ] && [ ! -s "$tmp/lc_re_err" ] && [ ! -s "$tmp/a5_sub_err" ]; then ok5=yes; fi
record compgen_vs_enable_line_counts "$ok5"

a6_out=$( (
  cnt_b=$(enable -n | wc -l)
  d_b=$(enable -n)
  enable -n echo 2>"$tmp/aud_dis_err"
  cnt_d=$(enable -n | wc -l)
  has_line=no
  if enable -n | grep -qx 'enable -n echo'; then has_line=yes; fi
  enable echo 2>"$tmp/aud_re_err"
  cnt_a=$(enable -n | wc -l)
  d_a=$(enable -n)
  eq_b=no
  if [ "$d_a" = "$d_b" ]; then eq_b=yes; fi
  printf 'cnt_d=%s has=%s cnt_restored=%s empty_restored=%s eq_b=%s' "$((cnt_d - cnt_b))" "$has_line" "$([ "$cnt_a" -eq "$cnt_b" ] && printf yes || printf no)" "$([ -z "$d_a" ] && printf yes || printf no)" "$eq_b"
) 2>"$tmp/a6_sub_err" )
ok6=no
if [ "$a6_out" = "cnt_d=1 has=yes cnt_restored=yes empty_restored=yes eq_b=yes" ] && [ ! -s "$tmp/aud_dis_err" ] && [ ! -s "$tmp/aud_re_err" ] && [ ! -s "$tmp/a6_sub_err" ]; then ok6=yes; fi
record enable_n_audit_line_delta_and_restore "$ok6"

a7_out=$( (
  d_b=$(enable -n)
  en_b=$(enable)
  enable -n no_such_builtin_abc_zz 2>"$tmp/ef1_err"
  r1=$?
  enable -n ls 2>"$tmp/ef2_err"
  r2=$?
  d_a=$(enable -n)
  en_a=$(enable)
  same=no
  if [ "$d_a" = "$d_b" ] && [ "$en_a" = "$en_b" ]; then same=yes; fi
  printf 'r1=%s r2=%s state_same=%s' "$r1" "$r2" "$same"
) 2>"$tmp/a7_sub_err" )
ok7=no
if [ "$a7_out" = "r1=1 r2=1 state_same=yes" ] && [ -s "$tmp/ef1_err" ] && [ -s "$tmp/ef2_err" ] && [ ! -s "$tmp/a7_sub_err" ]; then ok7=yes; fi
record failed_enable_n_leaves_table_intact "$ok7"

a8_out=$( (
  v_kw=$(type -t if)
  fn_adv_x() { :; }
  v_fn=$(type -t fn_adv_x)
  unset -f fn_adv_x
  v_bi=$(type -t echo)
  v_file=$(type -t ls)
  enable -n cd 2>"$tmp/a8_cd_dis"
  v_none=$(type -t cd 2>"$tmp/a8_cd_t")
  r_none=$?
  enable cd 2>"$tmp/a8_cd_re"
  printf 'kw=%s fn=%s bi=%s file=%s none_len=%s none_rc=%s' "$v_kw" "$v_fn" "$v_bi" "$v_file" "${#v_none}" "$r_none"
) 2>"$tmp/a8_sub_err" )
ok8=no
if [ "$a8_out" = "kw=keyword fn=function bi=builtin file=file none_len=0 none_rc=1" ] && [ ! -s "$tmp/a8_cd_dis" ] && [ ! -s "$tmp/a8_cd_re" ] && [ ! -s "$tmp/a8_sub_err" ]; then ok8=yes; fi
record type_t_four_vocab_words_plus_empty "$ok8"

en_p=$(enable 2>"$tmp/iso_en0_err")
dis_p=$(enable -n 2>"$tmp/iso_dis0_err")
iso_out=$( (
  enable -n echo 2>"$tmp/iso1_err"
  enable -n true 2>"$tmp/iso2_err"
  enable -n printf 2>"$tmp/iso3_err"
  te=$(type -t echo)
  tt=$(type -t true)
  tp=$(type -t printf)
  printf 'sub_echo=%s sub_true=%s sub_printf=%s' "$te" "$tt" "$tp"
) 2>"$tmp/iso_sub_err" )
en_p_after=$(enable 2>"$tmp/iso_en1_err")
dis_p_after=$(enable -n 2>"$tmp/iso_dis1_err")
ok9=no
if [ "$iso_out" = "sub_echo=file sub_true=file sub_printf=file" ] && [ "$en_p_after" = "$en_p" ] && [ "$dis_p_after" = "$dis_p" ] && [ "$(type -t echo)" = "builtin" ] && [ "$(type -t true)" = "builtin" ] && [ "$(type -t printf)" = "builtin" ] && [ ! -s "$tmp/iso_sub_err" ] && [ ! -s "$tmp/iso1_err" ] && [ ! -s "$tmp/iso2_err" ] && [ ! -s "$tmp/iso3_err" ]; then ok9=yes; fi
record subshell_disable_leaves_parent_untouched "$ok9"

final_bo=$(builtin echo FINAL_OK 2>"$tmp/final_bo_err")
c10a=no
if [ "$final_bo" = "FINAL_OK" ] && [ ! -s "$tmp/final_bo_err" ] && [ ! -s "$tmp/iso_en0_err" ] && [ ! -s "$tmp/iso_dis0_err" ] && [ ! -s "$tmp/iso_en1_err" ] && [ ! -s "$tmp/iso_dis1_err" ]; then c10a=yes; fi
c10b=no
if [ "$(type -t echo)" = "builtin" ] && [ "$(type -t true)" = "builtin" ] && [ "$(type -t printf)" = "builtin" ] && [ "$(type -t cd)" = "builtin" ] && [ "$(pwd)" = "$orig_pwd" ]; then c10b=yes; fi
ok10=no
if [ "$c10a" = "yes" ] && [ "$c10b" = "yes" ]; then ok10=yes; fi
record parent_final_builtins_and_cwd_clean "$ok10"

printf '%s\n' "${results[@]}"
for ln in "${results[@]}"; do
  case "$ln" in
    *=true) ;;
    *) exit 1 ;;
  esac
done
exit 0
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
echo_fn_override_builtin_vs_command=true
fn_shadows_disabled_builtin_command_external=true
disable_cd_without_file_empty_type=true
printf_disable_type_file_command_ok=true
compgen_vs_enable_line_counts=true
enable_n_audit_line_delta_and_restore=true
failed_enable_n_leaves_table_intact=true
type_t_four_vocab_words_plus_empty=true
subshell_disable_leaves_parent_untouched=true
parent_final_builtins_and_cwd_clean=true
```

前两项 `echo_fn_override_builtin_vs_command=true` 与 `fn_shadows_disabled_builtin_command_external=true` 构成了理解 Bash 命令解析最精彩的一组对照实验。第一项给 `echo` 定义函数体为 `printf 'FN_ECHO\n'` 的函数：普通 `echo hello` 输出 `FN_ECHO`，`type -t echo` 为 `'function'`，而 `builtin echo hello` 与 `command echo hello` 都输出 `'hello'`（跳过函数调用内建 `echo`），`unset -f echo` 后 `type -t echo` 回到 `'builtin'`。第二项把函数覆盖与内建禁用叠加在一起：子 shell 先定义返回 7 的 `true` 函数，此时 `command -v true` 输出的字符串是 `'true'`（`command -v` 只给出命令名形式的解析结果，不像 `type -t` 直接告诉你是 `function` 还是 `builtin`），`type -t true` 为 `'function'`。接着在内建 `true` 仍处于函数遮蔽的情况下执行 `enable -n true` 禁用内建 `true`：再查 `type -t true` 结果依然是 `'function'`（变量 `t2` 与 `t1` 一致），普通调用 `true` 依然执行函数并返回 `r_plain` 等于 7！

继续在同一子 shell 里往下走，后续四个状态切换精确展示了独立开关的解耦关系。当内建 `true` 被禁用而函数 `true` 还在时，执行 `builtin true` 退出码 `r_bi` 为 1 且 stderr 文件非空（内建 `true` 已被禁用，`builtin` 调不到它），执行 `command true` 退出码 `r_co` 却为 0 且 stderr 为空——`command` 跳过函数 `true` 后发现内建 `true` 被禁用，继续沿 PATH 找到了外部 `/usr/bin/true` 并执行成功。接着 `unset -f true` 删掉函数，内建仍处于禁用态，此时 `t3` 即 `type -t true` 变成 `'file'`（外部 `true` 接管）。最后执行 `enable true` 重新启用内建，`t4` 变回 `'builtin'`。整条状态迁移序列 `'function' →（禁内建）'function' →（删函数）'file' →（恢复内建）'builtin'` 在 Bash 5.3.20 与 5.2.26 上完全相同，把所有子 shell  stderr 捕获文件和内部错误文件大小检查合在一起断言。这充分说明：函数定义表、内建启用开关、PATH 外部文件是三套独立的提供者，禁用内建不会禁用同名函数，定义函数也不会改变内建启用开关本身。

`disable_cd_without_file_empty_type=true` 与 `printf_disable_type_file_command_ok=true` 用两个方向补齐「内建禁用后落到哪一层」的完整边界。先看 `cd`：在子 shell 里 `enable -n cd` 返回码 `r_dis` 为 0（说明内建 `cd` 确实可以被 `enable -n` 禁用，别以为特殊内建禁不了），但禁用后 `type -t cd` 的退出码 `t_rc` 为 1、输出长度 `t_len` 为 0（空字符串）；外部查询 `command -v cd` 退出码 `cv_rc` 为 1、输出长度也是 0；执行 `builtin cd` 加参数退出码 `bo_rc` 为 1 且 stderr 非空。最后执行 `enable cd` 恢复后 `type -t cd` 回到 `'builtin'`，并且整个子 shell 里记录的 `pwd` 前后完全相等（cwd_same=yes，当前工作目录从未被改变）。`cd` 禁用后为什么不像 `echo` 那样变成 `'file'`？因为 `cd` 改变的是当前 shell 进程自己的工作目录，外部可执行程序作为子进程根本无法替父 shell 改目录，所以系统 PATH 里不存在外部 `/usr/bin/cd` 替代品——内建开关一关，这条名字下面就没有任何可执行提供者了，`type -t` 只能返回空加非零退出码。这也解释了为什么不能用「输出为空」直接断定名字不存在而不看退出码。另一边的 `printf` 则与 `echo` 行为同构：禁用 `printf` 后 `type -t printf` 为 `'file'`（外部 `/usr/bin/printf` 存在），`builtin printf` 返回码 1、输出为空、stderr 非空，`command printf` 返回码 0 并精确输出 `'DT_P2'`，恢复 `enable printf` 后 `type -t printf` 回到 `'builtin'`。两条样本一起证明：有外部对应文件的内建禁用后降级到 `'file'`，无外部对应文件的内建禁用后解析落空。

接下来三项 `compgen_vs_enable_line_counts=true`、`enable_n_audit_line_delta_and_restore=true` 与 `failed_enable_n_leaves_table_intact=true` 从数量变化和状态一致性角度把列表审计钉得更细。第一项直接统计行数：在子 shell 中分别取禁用前 `compgen -b | wc -l` 与 `enable | wc -l`，禁用 `echo` 后核对 `compgen -b` 行数保持不变（ok_cg=yes），而无参 `enable` 列表行数精确减少 1（脚本用算术展开 `$((en_b - 1))` 比较，验证 `en_d` 恰好等于基线减 1）；恢复 `enable echo` 后无参 `enable` 行数又回到原始 `en_b`（ok_en=yes）。

第二项专门检查无参 `enable -n` 禁用清单的变化量：禁用 `echo` 前后 `enable -n` 行数差精确为 1（脚本计算并输出 `cnt_d` 等于 1），禁用期间 `enable -n` 列表包含精确行 `'enable -n echo'`（has=yes）；恢复后行数回到初始（cnt_restored=yes）、字符串与初始快照完全相等（eq_b=yes），并且在本机干净运行环境中恢复后的无参 `enable -n` 输出为空字符串（empty_restored=yes——脚本用 `[ -z "$d_a" ]` 断言成立，说明干净会话初始没有任何已禁用内建）。写跨环境可移植代码时建议像 basic 那样优先断言「恢复后等于初始快照」而不是写死初始为空，这样即使宿主环境启动脚本预先禁用了一两个内建也不会误报；而本机 runner 环境干净初始确实为空。

第三项 `failed_enable_n_leaves_table_intact=true` 验证了失败操作的原子性：在子 shell 中先保存 `enable -n` 和 `enable` 两份快照，依次执行 `enable -n no_such_builtin_abc_zz`（退出码 `r1` 为 1、stderr 文件非空）和 `enable -n ls`（退出码 `r2` 为 1、stderr 文件非空），再取操作后的两份快照，比较结果 state_same=yes——失败返回的 `enable -n` 不会在禁用表里留下半截垃圾条目，也不会误伤启用列表。

随后 `type_t_four_vocab_words_plus_empty=true` 把非别名场景下 `type -t` 的核心词汇表一次测齐：关键字 `if` 返回 `'keyword'`，函数 `fn_adv_x` 返回 `'function'`，已启用内建 `echo` 返回 `'builtin'`，外部命令 `ls` 返回 `'file'`，而在禁用 `cd` 后 `type -t cd` 返回长度 0 的空串且退出码为 1（清理恢复 `enable cd` 后退出子 shell）。在交互式 shell 启用别名时 `type -t` 还可能返回 `'alias'`（本篇聚焦非交互脚本环境不测别名展开），写部署脚本分类分支时至少覆盖上述四个非空词汇加空值兜底分支即可，不必正则匹配 `type` 输出里的自然语言句子。

最后两项 `subshell_disable_leaves_parent_untouched=true` 和 `parent_final_builtins_and_cwd_clean=true` 从脚本工程安全角度证明隔离彻底有效。倒数第二项先在父 shell 采集完整的 `enable` 列表和无参 `enable -n` 列表作为基线，然后启动一个子 shell 在里面连续禁用 `echo`、`true`、`printf` 三个内建，并且在子 shell 退出前**故意不做恢复**——子 shell 内部确认这三个名字的 `type -t` 都变成了 `'file'`（脚本精确匹配输出 sub_echo=file sub_true=file sub_printf=file，证明禁用动作在子 shell 内真实生效了，而不是没执行成功才显得父 shell 干净）。子 shell 退出后回到父 shell 重新采集两份 `enable` 列表，与基线字符串逐字节相等，父 shell 的 `type -t echo`、`type -t true`、`type -t printf` 也全部仍是 `'builtin'`，且所有 `enable` 命令的 stderr 文件均为空。这是因为子 shell（圆括号子 shell）是复制父 shell 内存状态创建的独立进程上下文，里面的内建开关修改只写自己的副本，进程退出即销毁。最后一项在脚本末尾检查父 shell 里 `builtin echo FINAL_OK` 正常输出 `'FINAL_OK'`（stderr 为空），`echo`、`true`、`printf`、`cd` 四个内建的 `type -t` 全为 `'builtin'`，并且当前工作目录 `pwd` 与脚本开头记录的 `orig_pwd` 完全一致——环境零污染，可放心重复运行。

## 注意事项与适用边界

- `builtin` 只能调用已启用内建：内建被 `enable -n` 禁用后连 `builtin echo` 都会报 rc 1，只有 `command` 会在内建不可用时继续落到 PATH 外部同名程序。
- 不要指望 `compgen -b` 判断内建当前是否可用，也不要指望无参 `builtin` 列清单；查启用列表用无参 `enable`，查禁用列表用无参 `enable -n`。
- `enable -n` 与函数定义只影响当前 shell 进程；实验务必放在圆括号子 shell 内执行，生产脚本切勿随意禁用 `enable`、`builtin`、`set` 等关键内建以免自断恢复路径。
- 内建禁用后 `type -t` 是否变 `file` 取决于 PATH 上有没有同名外部文件（`echo` 变 `file`，而 `cd` 无外部替代品变空输出加退出码 1），跨最小化容器环境断言时要考虑这一差异。

